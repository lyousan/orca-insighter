import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { allocateRequestsAcrossRuns } from '../src/domain/allocation'
import {
  buildRunGraph,
  buildSessionRunSummaries,
  collectOrcaBoundSessionIds,
} from '../src/domain/join'
import type { AgentProvider, ParsedSessionFile, RequestRecord, TurnTimingRecord } from '../src/domain/model'
import { buildRetroReport } from '../src/domain/retro'
import { resolveSessionLinks } from '../src/domain/session-links'
import type { RunSnapshot } from '../src/worker/collectors/orca-cli'
import { WorktreeSpaceCollector } from '../src/worker/collectors/worktree-space'
import { executeRetroQuery } from '../src/worker/retro-runner'
import { RuntimeTracker, type RuntimeBindingsSnapshot } from '../src/worker/store/runtime-tracker'

function sha32(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 32)
}

function makeReq(opts: {
  id: string
  provider?: AgentProvider
  sessionId: string
  ts: number
  model?: string | null
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  durationMs?: number | null
}): RequestRecord {
  return {
    requestId: opts.id,
    provider: opts.provider ?? 'agy',
    sessionId: opts.sessionId,
    timestamp: opts.ts,
    model: opts.model === undefined ? 'gemini-2.5-pro' : opts.model,
    inputTokens: opts.inputTokens ?? 1_000,
    outputTokens: opts.outputTokens ?? 200,
    cacheReadTokens: opts.cacheReadTokens ?? 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    durationMs: opts.durationMs === undefined ? 2_000 : opts.durationMs,
    durationKind: 'reported',
    contextUsed: 20_000,
    summary: 'turn',
  }
}

function makeSessionFile(opts: {
  sessionId: string
  provider?: AgentProvider
  filePath?: string
  parentSessionId?: string | null
  cwd?: string
  orcaSessionId?: string | null
  coordinatedRunIds?: string[]
  title?: string
  startMs: number | null
  endMs: number | null
  mtimeMs?: number
  requests?: RequestRecord[]
  turns?: TurnTimingRecord[]
  model?: string | null
}): ParsedSessionFile {
  const provider = opts.provider ?? 'agy'
  const fallbackTs = opts.startMs ?? opts.endMs ?? opts.mtimeMs ?? 1_700_800_000_000
  const reqs =
    opts.requests !== undefined
      ? opts.requests
      : [
          makeReq({
            id: `r_${opts.sessionId}_1`,
            provider,
            sessionId: opts.sessionId,
            ts: fallbackTs,
            model: opts.model,
          }),
        ]
  const models = [...new Set(reqs.map((r) => r.model).filter((m): m is string => Boolean(m)))]
  return {
    filePath: opts.filePath ?? `/tmp/fixtures/${provider}/${opts.sessionId}.jsonl`,
    provider,
    mtimeMs: opts.mtimeMs ?? opts.endMs ?? fallbackTs,
    size: 2048,
    offset: 2048,
    session: {
      provider,
      sessionId: opts.sessionId,
      parentSessionId: opts.parentSessionId ?? null,
      orcaSessionId: opts.orcaSessionId ?? null,
      ...(opts.coordinatedRunIds ? { coordinatedRunIds: opts.coordinatedRunIds } : {}),
      cwd: opts.cwd ?? '/workspace/multi-agy',
      gitBranch: 'main',
      title: opts.title ?? `Session ${opts.sessionId}`,
      startedAt: opts.startMs,
      endedAt: opts.endMs,
      models,
      contextWindow: 200_000,
    },
    requests: reqs,
    ...(opts.turns ? { turns: opts.turns } : {}),
  }
}

function makeBindings(overrides?: Partial<RuntimeBindingsSnapshot>): RuntimeBindingsSnapshot {
  const base = new RuntimeTracker().snapshot()
  return {
    ...base,
    ...overrides,
  }
}

function makeBaseRunSnapshot(opts: {
  runId: string
  creatorOrcaId: string
  workerOrcaId?: string
  startMs: number | null
  endMs: number | null
  taskStatus?: string
  ws?: string
  creatorPaneKey?: string | null
  includeCreatorAgent?: boolean
  gates?: RunSnapshot['gates']
}): RunSnapshot {
  const ws = opts.ws ?? '/workspace/multi-agy'
  const workerOrcaId = opts.workerOrcaId ?? `orca_worker_${opts.runId}`
  const taskStart = opts.startMs !== null ? opts.startMs + 5_000 : null
  const taskEnd =
    opts.taskStatus && !/completed|succeeded|failed|cancelled|done|aborted|stopped/i.test(opts.taskStatus)
      ? null
      : opts.endMs !== null && opts.startMs !== null
        ? Math.max(opts.startMs, opts.endMs - 5_000)
        : opts.endMs
  const snap: RunSnapshot = {
    run: {
      id: opts.runId,
      objective: `Objective ${opts.runId}`,
      created_at: opts.startMs,
      updated_at: opts.endMs,
    },
    tasks: [
      {
        id: `t_${opts.runId}_1`,
        run_id: opts.runId,
        task_title: '[Implementer] Worker task',
        status: opts.taskStatus ?? 'completed',
        created_at: taskStart,
        completed_at: taskEnd,
      },
    ],
    workers: [
      {
        dispatchId: `ctx_${opts.runId}_1`,
        taskId: `t_${opts.runId}_1`,
        runId: opts.runId,
        projection: {
          provider: { id: 'codex', model: 'gpt-5' },
          workspace: { id: `repo::${ws}` },
        },
      },
    ],
    dispatchesByTask: new Map([
      [
        `t_${opts.runId}_1`,
        {
          id: `ctx_${opts.runId}_1`,
          task_id: `t_${opts.runId}_1`,
          run_id: opts.runId,
          creator_orca_session_id: opts.creatorOrcaId,
          ...(opts.creatorPaneKey ? { creator_pane_key: opts.creatorPaneKey } : {}),
          assignee_orca_session_id: workerOrcaId,
          dispatched_at: taskStart,
          completed_at: taskEnd,
        },
      ],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: opts.gates ?? [],
    warnings: [],
  }
  if (opts.includeCreatorAgent) {
    snap.creatorsByOrcaSessionId = new Map([
      [
        opts.creatorOrcaId,
        {
          orcaSessionId: opts.creatorOrcaId,
          agent: 'agy',
          worktreeId: `repo::${ws}`,
          paneKey: opts.creatorPaneKey ?? null,
          title: 'AGY Coordinator Pane',
          updatedAt: opts.endMs,
          state: 'done',
        },
      ],
    ])
  }
  return snap
}

// ============================================================================
// P07: Multi-session AGY coordinatorLinks per appDataDirHash
// ============================================================================

test('P07: multiple manual AGY root sessions sharing appDataDirHash all enter coordinatorLinks in chronological order and resolve cleanly', () => {
  const t0 = 1_700_800_000_000
  const runId = 'run_p07_multi_agy'
  const creatorOrcaId = 'orca_agy_pane_p07'
  const agyHash = `sha256_32:${sha32(creatorOrcaId)}`
  const workerOrcaId = 'orca_worker_p07'
  const paneKey = `structured-agent-session-${creatorOrcaId}:main`

  const coord1 = makeSessionFile({
    sessionId: 'agy_coord_1',
    orcaSessionId: agyHash,
    startMs: t0 + 1_000,
    endMs: t0 + 40_000,
    requests: [makeReq({ id: 'rc1', sessionId: 'agy_coord_1', ts: t0 + 10_000, inputTokens: 3_000, outputTokens: 500 })],
  })
  const coord2 = makeSessionFile({
    sessionId: 'agy_coord_2',
    orcaSessionId: agyHash,
    startMs: t0 + 45_000,
    endMs: t0 + 95_000,
    requests: [makeReq({ id: 'rc2', sessionId: 'agy_coord_2', ts: t0 + 60_000, inputTokens: 4_000, outputTokens: 600 })],
  })
  const coord3 = makeSessionFile({
    sessionId: 'agy_coord_3',
    orcaSessionId: agyHash,
    startMs: t0 + 100_000,
    endMs: t0 + 150_000,
    requests: [makeReq({ id: 'rc3', sessionId: 'agy_coord_3', ts: t0 + 115_000, inputTokens: 5_000, outputTokens: 700 })],
  })
  const worker = makeSessionFile({
    sessionId: 'codex_worker_p07',
    provider: 'codex',
    orcaSessionId: workerOrcaId,
    startMs: t0 + 5_000,
    endMs: t0 + 145_000,
    requests: [makeReq({ id: 'rw1', provider: 'codex', sessionId: 'codex_worker_p07', ts: t0 + 30_000, model: 'gpt-5', inputTokens: 2_000, outputTokens: 400 })],
  })
  const unrelatedStandalone = makeSessionFile({
    sessionId: 'standalone_other_pane',
    provider: 'agy',
    orcaSessionId: `sha256_32:${sha32('orca_unrelated_pane')}`,
    startMs: t0 + 10_000,
    endMs: t0 + 50_000,
  })

  const snap = makeBaseRunSnapshot({
    runId,
    creatorOrcaId,
    workerOrcaId,
    creatorPaneKey: paneKey,
    startMs: t0,
    endMs: t0 + 160_000,
  })

  // Feed in reverse chronological order without live pane bindings
  const reversedFiles = [unrelatedStandalone, coord3, coord2, worker, coord1]
  const emptyBindings = makeBindings()
  const graphNoHook = buildRunGraph(snap, reversedFiles, emptyBindings, 'all', t0 + 300_000)

  assert.equal(graphNoHook.run.coordinatorLink?.status, 'bound_exact')
  assert.equal(graphNoHook.run.coordinatorLink?.sessionId, 'agy_coord_1')
  assert.equal(graphNoHook.run.coordinatorLink?.linkSource, 'agy_sha256')
  assert.equal(graphNoHook.run.coordinatorLink?.candidateCount, 3)
  assert.deepEqual(
    graphNoHook.run.coordinatorLinks?.map((c) => ({
      sessionId: c.sessionId,
      status: c.status,
      linkSource: c.linkSource,
      reason: c.reason,
    })),
    [
      { sessionId: 'agy_coord_1', status: 'bound_exact', linkSource: 'agy_sha256', reason: 'coordinator_creator_agy_sha256' },
      { sessionId: 'agy_coord_2', status: 'bound_exact', linkSource: 'agy_sha256', reason: 'coordinator_creator_agy_sha256' },
      { sessionId: 'agy_coord_3', status: 'bound_exact', linkSource: 'agy_sha256', reason: 'coordinator_creator_agy_sha256' },
    ]
  )

  // Live paneSid on the 2nd session must NOT drop coord1 or coord3 and must preserve chronological order
  const livePaneBindings = makeBindings({
    paneToSession: new Map([[paneKey, 'agy_coord_2']]),
  })
  const graphWithPaneHook = buildRunGraph(snap, reversedFiles, livePaneBindings, 'all', t0 + 300_000)
  assert.deepEqual(
    graphWithPaneHook.run.coordinatorLinks?.map((c) => ({
      sessionId: c.sessionId,
      linkSource: c.linkSource,
      reason: c.reason,
    })),
    [
      { sessionId: 'agy_coord_1', linkSource: 'agy_sha256', reason: 'coordinator_creator_agy_sha256' },
      { sessionId: 'agy_coord_2', linkSource: 'hook_prompt', reason: 'coordinator_creator_pane_hook_binding' },
      { sessionId: 'agy_coord_3', linkSource: 'agy_sha256', reason: 'coordinator_creator_agy_sha256' },
    ]
  )

  // Live paneSid pointing to an eligible indexed file NOT in agyHashCands is also preserved in chronological order
  const coordNoHash = makeSessionFile({
    sessionId: 'agy_coord_2b_no_hash',
    orcaSessionId: null,
    startMs: t0 + 70_000,
    endMs: t0 + 80_000,
  })
  const livePaneNonHashBindings = makeBindings({
    paneToSession: new Map([[paneKey, 'agy_coord_2b_no_hash']]),
  })
  const graphWithNonHashPane = buildRunGraph(
    snap,
    [...reversedFiles, coordNoHash],
    livePaneNonHashBindings,
    'all',
    t0 + 300_000
  )
  assert.deepEqual(
    graphWithNonHashPane.run.coordinatorLinks?.map((c) => c.sessionId),
    ['agy_coord_1', 'agy_coord_2', 'agy_coord_2b_no_hash', 'agy_coord_3']
  )
  assert.equal(graphWithNonHashPane.run.coordinatorLinks?.[2].linkSource, 'hook_prompt')

  // resolveSessionLinks maps all 3 AGY coordinators to linked_exact + coordinator (never standalone_session)
  const resolved = resolveSessionLinks({
    snapshots: [snap],
    files: reversedFiles,
    bindings: livePaneBindings,
    orcaSourceStatus: 'available',
    checkedScope: 'all_runs',
    nowMs: t0 + 300_000,
  })
  for (const sid of ['agy_coord_1', 'agy_coord_2', 'agy_coord_3']) {
    const link = resolved.links.get(sid)
    assert.ok(link, `missing link for ${sid}`)
    assert.equal(link.runId, runId)
    assert.equal(link.linkState, 'linked_exact')
    assert.equal(link.confidence, 'exact')
    assert.equal(link.agentRole, 'coordinator')
  }
  assert.equal(resolved.links.get('standalone_other_pane')?.linkState, 'standalone_session')

  // collectOrcaBoundSessionIds with recordedLinks excludes all 3 coordinators from standalone session runs
  const boundSids = collectOrcaBoundSessionIds(snap.workers, livePaneBindings, resolved.links, {
    files: reversedFiles,
    runIds: new Set([runId]),
  })
  assert.ok(boundSids.has('agy_coord_1'))
  assert.ok(boundSids.has('agy_coord_2'))
  assert.ok(boundSids.has('agy_coord_3'))
  assert.ok(!boundSids.has('standalone_other_pane'))

  // With native subagent trees attached, buildSessionRunSummaries excludes bound coordinators and keeps standalone trees
  const coord2Sub = makeSessionFile({
    sessionId: 'agy_coord_2_sub',
    parentSessionId: 'agy_coord_2',
    startMs: t0 + 50_000,
    endMs: t0 + 80_000,
  })
  const standaloneSub = makeSessionFile({
    sessionId: 'standalone_other_pane_sub',
    parentSessionId: 'standalone_other_pane',
    startMs: t0 + 15_000,
    endMs: t0 + 40_000,
  })
  const filesWithSubTrees = [...reversedFiles, coord2Sub, standaloneSub]
  const unfilteredSessionRuns = buildSessionRunSummaries(filesWithSubTrees)
  assert.ok(unfilteredSessionRuns.some((r) => r.runId === 'session:agy_coord_2'))
  assert.ok(unfilteredSessionRuns.some((r) => r.runId === 'session:standalone_other_pane'))

  const standaloneRuns = buildSessionRunSummaries(filesWithSubTrees, { excludeSessionIds: boundSids })
  assert.deepEqual(
    standaloneRuns.map((r) => r.runId),
    ['session:standalone_other_pane']
  )
})

// ============================================================================
// P08: Strict exclusions & 0..N time-window / ownership / subagent boundaries
// ============================================================================

test('P08: strictly excludes out-of-window, boundary-touching, other-Run, worker-claimed, subagent, and stale paneSid sessions', () => {
  const t0 = 1_700_810_000_000
  const winStart = t0
  const winEnd = t0 + 120_000
  const nowMs = t0 + 600_000 // well after winEnd on a completed Run
  const runId = 'run_p08_strict'
  const creatorOrcaId = 'orca_agy_pane_p08'
  const agyHash = `sha256_32:${sha32(creatorOrcaId)}`
  const paneKey = `structured-agent-session-${creatorOrcaId}:main`

  // Included root sessions
  const validCoord = makeSessionFile({
    sessionId: 'agy_valid_in_win',
    orcaSessionId: agyHash,
    startMs: winStart + 10_000,
    endMs: winStart + 60_000,
    requests: [makeReq({ id: 'r_valid', sessionId: 'agy_valid_in_win', ts: winStart + 20_000, inputTokens: 2_000, outputTokens: 500 })],
  })
  const explicitMultiRunCoord = makeSessionFile({
    sessionId: 'agy_explicit_this_and_other',
    orcaSessionId: agyHash,
    coordinatedRunIds: [runId, 'run_other'],
    // Even if timestamps are outside window, explicit coordinatedRunIds including runId qualifies
    startMs: winEnd + 20_000,
    endMs: winEnd + 30_000,
    requests: [makeReq({ id: 'r_exp', sessionId: 'agy_explicit_this_and_other', ts: winEnd + 25_000, inputTokens: 1_000, outputTokens: 200 })],
  })

  // Excluded: historical before winStart & boundary fEnd === winStart (with fStart < winStart)
  const histBefore = makeSessionFile({
    sessionId: 'agy_hist_before',
    orcaSessionId: agyHash,
    startMs: winStart - 60_000,
    endMs: winStart - 10_000,
  })
  const histBoundary = makeSessionFile({
    sessionId: 'agy_hist_boundary',
    orcaSessionId: agyHash,
    startMs: winStart - 20_000,
    endMs: winStart,
    requests: [makeReq({ id: 'r_hb', sessionId: 'agy_hist_boundary', ts: winStart - 5_000 })],
  })

  // Excluded: post-run after winEnd (even within 5min WINDOW_PAD_MS and before nowMs!) & boundary fStart === winEnd
  const postRunAfter = makeSessionFile({
    sessionId: 'agy_post_after',
    orcaSessionId: agyHash,
    startMs: winEnd + 10_000,
    endMs: winEnd + 50_000,
  })
  const postRunBoundary = makeSessionFile({
    sessionId: 'agy_post_boundary',
    orcaSessionId: agyHash,
    startMs: winEnd,
    endMs: winEnd + 20_000,
    requests: [makeReq({ id: 'r_pb', sessionId: 'agy_post_boundary', ts: winEnd + 5_000 })],
  })

  // Excluded: explicit coordinatedRunIds belonging ONLY to another Run (even overlapping window!)
  const otherRunOnly = makeSessionFile({
    sessionId: 'agy_other_run_only',
    orcaSessionId: agyHash,
    coordinatedRunIds: ['run_other'],
    startMs: winStart + 15_000,
    endMs: winStart + 70_000,
  })

  // Excluded: claimed by in-Run worker dispatch (claimedSessions)
  const inRunWorkerClaimed = makeSessionFile({
    sessionId: 'agy_in_run_worker',
    orcaSessionId: agyHash,
    startMs: winStart + 20_000,
    endMs: winStart + 80_000,
    requests: [makeReq({ id: 'r_irw', sessionId: 'agy_in_run_worker', ts: winStart + 30_000, inputTokens: 3_000, outputTokens: 300 })],
  })

  // Excluded: claimed by cross-Run live hook (bindings.dispatchToSession)
  const crossRunHookClaimed = makeSessionFile({
    sessionId: 'agy_cross_run_hook_worker',
    orcaSessionId: agyHash,
    startMs: winStart + 25_000,
    endMs: winStart + 85_000,
  })

  // Excluded from coordinatorLinks[]: AGY subagent (parentSessionId set), must attach ONCE under parent root coordinator
  const samePaneSubagent = makeSessionFile({
    sessionId: 'agy_coord_subagent',
    orcaSessionId: agyHash,
    parentSessionId: 'agy_valid_in_win',
    startMs: winStart + 15_000,
    endMs: winStart + 45_000,
    requests: [makeReq({ id: 'r_sub', sessionId: 'agy_coord_subagent', ts: winStart + 25_000, inputTokens: 800, outputTokens: 200 })],
  })

  const snap = makeBaseRunSnapshot({
    runId,
    creatorOrcaId,
    workerOrcaId: 'orca_worker_p08',
    creatorPaneKey: paneKey,
    startMs: winStart,
    endMs: winEnd,
    includeCreatorAgent: true,
  })
  // Bind in-Run worker dispatch AND cross-Run worker dispatch AND stale post-run paneSid
  const bindings = makeBindings({
    dispatchToSession: new Map([
      [
        `ctx_${runId}_1`,
        {
          dispatchId: `ctx_${runId}_1`,
          sessionId: 'agy_in_run_worker',
          terminalId: null,
          boundAt: winStart + 20_000,
          source: 'hook_prompt',
        },
      ],
      [
        'ctx_other_run_live',
        {
          dispatchId: 'ctx_other_run_live',
          sessionId: 'agy_cross_run_hook_worker',
          terminalId: null,
          boundAt: winStart + 25_000,
          source: 'hook_prompt',
        },
      ],
    ]),
    // Stale live paneSid pointing to post-run session under same appDataDirHash must NOT be force-added!
    paneToSession: new Map([[paneKey, 'agy_post_after']]),
  })

  const allFiles = [
    postRunAfter,
    postRunBoundary,
    histBefore,
    histBoundary,
    otherRunOnly,
    inRunWorkerClaimed,
    crossRunHookClaimed,
    samePaneSubagent,
    explicitMultiRunCoord,
    validCoord,
  ]

  const graph = buildRunGraph(snap, allFiles, bindings, 'all', nowMs)
  assert.deepEqual(
    graph.run.coordinatorLinks?.map((c) => c.sessionId),
    ['agy_valid_in_win', 'agy_explicit_this_and_other']
  )

  // AGY subagent excluded from coordinatorLinks[] and attached ONCE under parent root coordinator
  const coordSubNodes = graph.tree.children.filter((c) => c.kind === 'subagent')
  assert.equal(coordSubNodes.length, 1)
  assert.equal(coordSubNodes[0].sessionId, 'agy_coord_subagent')
  assert.equal(graph.summary.subagentCount, 1)
  // Tokens: validCoord (2500) + explicitMultiRunCoord (1200) + samePaneSubagent (1000) + inRunWorkerClaimed (3300) = 8000
  assert.equal(graph.summary.tokens, 2_500 + 1_200 + 1_000 + 3_300)

  // Stale live paneSid pointing to other-Run session is also excluded
  const staleOtherRunBindings = makeBindings({
    dispatchToSession: bindings.dispatchToSession,
    paneToSession: new Map([[paneKey, 'agy_other_run_only']]),
  })
  const graphStaleOtherRun = buildRunGraph(snap, allFiles, staleOtherRunBindings, 'all', nowMs)
  assert.deepEqual(
    graphStaleOtherRun.run.coordinatorLinks?.map((c) => c.sessionId),
    ['agy_valid_in_win', 'agy_explicit_this_and_other']
  )
})

test('P08: pane with ONLY excluded sessions returns missing (never falls back to bystander), plus zero-length instant, open Run, and untimed Run boundaries', () => {
  const t0 = 1_700_820_000_000
  const winStart = t0
  const winEnd = t0 + 100_000
  const nowMs = t0 + 400_000
  const creatorOrcaId = 'orca_agy_pane_p08_edge'
  const agyHash = `sha256_32:${sha32(creatorOrcaId)}`
  const paneKey = `structured-agent-session-${creatorOrcaId}:main`

  // 1. Pane containing ONLY excluded sessions -> status === 'missing', coordinatorLinks === undefined
  const onlyExcludedSnap = makeBaseRunSnapshot({
    runId: 'run_p08_all_excluded',
    creatorOrcaId,
    creatorPaneKey: paneKey,
    startMs: winStart,
    endMs: winEnd,
    includeCreatorAgent: true, // Even with creatorAgent metadata present, rejected AGY bystanders must NOT leak via heuristic!
  })
  const excludedOnlyFiles = [
    makeSessionFile({ sessionId: 'excl_hist', orcaSessionId: agyHash, startMs: winStart - 30_000, endMs: winStart }),
    makeSessionFile({ sessionId: 'excl_post', orcaSessionId: agyHash, startMs: winEnd, endMs: winEnd + 30_000 }),
    makeSessionFile({ sessionId: 'excl_other_run', orcaSessionId: agyHash, coordinatedRunIds: ['run_someone_else'], startMs: winStart + 10_000, endMs: winStart + 50_000 }),
    makeSessionFile({ sessionId: 'excl_sub', orcaSessionId: agyHash, parentSessionId: 'excl_hist', startMs: winStart + 10_000, endMs: winStart + 50_000 }),
  ]
  const gExcluded = buildRunGraph(
    onlyExcludedSnap,
    excludedOnlyFiles,
    makeBindings({ paneToSession: new Map([[paneKey, 'excl_post']]) }),
    'all',
    nowMs
  )
  assert.equal(gExcluded.run.coordinatorLink?.status, 'missing')
  assert.equal(gExcluded.run.coordinatorLink?.sessionId, null)
  assert.equal(gExcluded.run.coordinatorLinks, undefined)

  // 2. Zero-length instant sessions at winStart and winEnd are included; outside by 1ms are excluded
  const instantAtStart = makeSessionFile({
    sessionId: 'inst_at_start',
    orcaSessionId: agyHash,
    startMs: winStart,
    endMs: winStart,
    mtimeMs: winStart,
    requests: [],
  })
  const instantAtEnd = makeSessionFile({
    sessionId: 'inst_at_end',
    orcaSessionId: agyHash,
    startMs: winEnd,
    endMs: winEnd,
    mtimeMs: winEnd,
    requests: [],
  })
  const instantBefore = makeSessionFile({
    sessionId: 'inst_before',
    orcaSessionId: agyHash,
    startMs: winStart - 1,
    endMs: winStart - 1,
    mtimeMs: winStart - 1,
    requests: [],
  })
  const instantAfter = makeSessionFile({
    sessionId: 'inst_after',
    orcaSessionId: agyHash,
    startMs: winEnd + 1,
    endMs: winEnd + 1,
    mtimeMs: winEnd + 1,
    requests: [],
  })
  const gInstants = buildRunGraph(
    onlyExcludedSnap,
    [instantAfter, instantAtEnd, instantBefore, instantAtStart],
    makeBindings(),
    'all',
    nowMs
  )
  assert.deepEqual(
    gInstants.run.coordinatorLinks?.map((c) => c.sessionId),
    ['inst_at_start', 'inst_at_end']
  )

  // 3. Open/active Run with endedAt === startedAt includes active coordinator session before nowMs
  const openSnap: RunSnapshot = {
    run: { id: 'run_p08_open', objective: 'Open run', created_at: winStart, updated_at: winStart },
    tasks: [
      { id: 't_open_1', run_id: 'run_p08_open', task_title: 'In progress', status: 'running', created_at: winStart, completed_at: null },
    ],
    workers: [],
    dispatchesByTask: new Map([
      ['t_open_1', { id: 'ctx_open_1', task_id: 't_open_1', run_id: 'run_p08_open', creator_orca_session_id: creatorOrcaId, dispatched_at: winStart }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  const activeCoord = makeSessionFile({
    sessionId: 'agy_active_open_run',
    orcaSessionId: agyHash,
    startMs: winStart + 15_000,
    endMs: winStart + 45_000,
  })
  const futureAfterNow = makeSessionFile({
    sessionId: 'agy_future_after_now',
    orcaSessionId: agyHash,
    startMs: nowMs + 10_000,
    endMs: nowMs + 30_000,
  })
  const gOpen = buildRunGraph(openSnap, [futureAfterNow, activeCoord], makeBindings(), 'all', nowMs)
  assert.deepEqual(
    gOpen.run.coordinatorLinks?.map((c) => c.sessionId),
    ['agy_active_open_run']
  )

  // 4. Completely untimed Run (startedAt === null, endedAt === null) keeps only pickPrimaryAgyFile(eligible)
  const untimedSnap: RunSnapshot = {
    run: { id: 'run_p08_untimed', objective: 'Untimed run', created_at: null, updated_at: null },
    tasks: [
      { id: 't_ut_1', run_id: 'run_p08_untimed', task_title: 'Untimed task', status: 'completed', created_at: null, completed_at: null },
    ],
    workers: [],
    dispatchesByTask: new Map([
      ['t_ut_1', { id: 'ctx_ut_1', task_id: 't_ut_1', run_id: 'run_p08_untimed', creator_orca_session_id: creatorOrcaId, dispatched_at: null }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  const untimedSmall = makeSessionFile({
    sessionId: 'agy_untimed_small',
    orcaSessionId: agyHash,
    startMs: t0,
    endMs: t0 + 10_000,
    requests: [makeReq({ id: 'ru_s1', sessionId: 'agy_untimed_small', ts: t0 + 5_000 })],
  })
  const untimedLarge = makeSessionFile({
    sessionId: 'agy_untimed_large',
    orcaSessionId: agyHash,
    startMs: t0 + 20_000,
    endMs: t0 + 50_000,
    requests: [
      makeReq({ id: 'ru_l1', sessionId: 'agy_untimed_large', ts: t0 + 25_000 }),
      makeReq({ id: 'ru_l2', sessionId: 'agy_untimed_large', ts: t0 + 35_000 }),
      makeReq({ id: 'ru_l3', sessionId: 'agy_untimed_large', ts: t0 + 45_000 }),
    ],
  })
  const gUntimed = buildRunGraph(untimedSnap, [untimedSmall, untimedLarge], makeBindings(), 'all', nowMs)
  assert.deepEqual(
    gUntimed.run.coordinatorLinks?.map((c) => c.sessionId),
    ['agy_untimed_large']
  )
})

// ============================================================================
// P09: Zero double-counting across graph, allocation, retro, and #12 humanGateMs
// ============================================================================

test('P09: multi-agy_sha256 coordinatorLinks produce zero double-counting across buildRunGraph, allocateRequestsAcrossRuns, executeRetroQuery, buildRetroReport, and #12 humanGateMs', async () => {
  const t0 = 1_700_850_000_000
  const ws = '/workspace/p09-reconcile'
  const creatorOrcaId = 'orca_agy_pane_p09'
  const agyHash = `sha256_32:${sha32(creatorOrcaId)}`

  // Target Run A: [t0, t0 + 120s]
  // Disjoint sibling Run B: [t0 + 140s, t0 + 220s] (shares coord2!)
  // Overlapping sibling Run C: [t0 + 80s, t0 + 130s] (overlaps Run A on [t0 + 80s, t0 + 120s] and shares coord2!)
  const runA = 'run_p09_target'
  const runB = 'run_p09_sib_disjoint'
  const runC = 'run_p09_sib_overlap'

  // coord1: active in Run A [t0 + 5s, t0 + 55s], with in-window human gate [+10s, +40s] & pre-run gate [-300s, -100s] (clipped!)
  const coord1Req = makeReq({
    id: 'r_c1_a',
    sessionId: 'agy_p09_coord_1',
    ts: t0 + 20_000,
    model: 'gemini-2.5-pro',
    inputTokens: 4_000,
    outputTokens: 1_000,
  })
  const coord1 = makeSessionFile({
    sessionId: 'agy_p09_coord_1',
    filePath: '/tmp/fixtures/agy/agy_p09_coord_1_primary.jsonl',
    orcaSessionId: agyHash,
    cwd: ws,
    startMs: t0 + 5_000,
    endMs: t0 + 55_000,
    requests: [coord1Req],
    turns: [
      {
        startedAt: t0 - 310_000,
        endedAt: t0 - 90_000,
        llmMs: 5_000,
        toolMs: 0,
        inTurnWaitMs: 0,
        humanGateMs: 200_000,
        humanGateIntervals: [{ startMs: t0 - 300_000, endMs: t0 - 100_000 }],
        models: ['gemini-2.5-pro'],
      },
      {
        startedAt: t0 + 5_000,
        endedAt: t0 + 55_000,
        llmMs: 10_000,
        toolMs: 10_000,
        inTurnWaitMs: 0,
        humanGateMs: 30_000,
        humanGateIntervals: [{ startMs: t0 + 10_000, endMs: t0 + 40_000 }],
        models: ['gemini-2.5-pro'],
      },
    ],
  })
  // Duplicate filePath copy of coord1 (must NEVER double-count!)
  const coord1DupCopy = makeSessionFile({
    sessionId: 'agy_p09_coord_1',
    filePath: '/tmp/fixtures/agy/agy_p09_coord_1_duplicate_copy.jsonl',
    orcaSessionId: agyHash,
    cwd: ws,
    startMs: t0 + 5_000,
    endMs: t0 + 55_000,
    requests: [{ ...coord1Req }],
    turns: coord1.turns,
  })

  // coord2: spans across Run A, Run C (overlap), Run B (disjoint), and an out-of-window tail
  // Also carries in-window human gate [+30s, +70s] (overlaps coord1's [+10s, +40s]!) and post-run gate [+200s, +300s] (clipped!)
  const coord2ReqAOnly = makeReq({
    id: 'r_c2_a_only',
    sessionId: 'agy_p09_coord_2',
    ts: t0 + 60_000, // strictly in Run A only (before Run C starts at +80s) -> 7,000 tok
    model: 'gemini-2.5-pro',
    inputTokens: 6_000,
    outputTokens: 1_000,
  })
  const coord2ReqOverlapAC = makeReq({
    id: 'r_c2_overlap_ac',
    sessionId: 'agy_p09_coord_2',
    ts: t0 + 95_000, // inside both Run A [0,120] and Run C [80,130] -> unallocated! -> 11,000 tok
    model: 'gemini-2.5-pro',
    inputTokens: 9_000,
    outputTokens: 2_000,
  })
  const coord2ReqBOnly = makeReq({
    id: 'r_c2_b_only',
    sessionId: 'agy_p09_coord_2',
    ts: t0 + 160_000, // strictly in Run B [140,220] -> byRun[runB]! -> 13,000 tok
    model: 'gemini-2.5-pro',
    inputTokens: 11_000,
    outputTokens: 2_000,
  })
  const coord2ReqOutOfAll = makeReq({
    id: 'r_c2_out_all',
    sessionId: 'agy_p09_coord_2',
    ts: t0 + 260_000, // outside all linked Runs -> otherActivity! -> 17,000 tok
    model: 'gemini-2.5-pro',
    inputTokens: 15_000,
    outputTokens: 2_000,
  })
  const coord2 = makeSessionFile({
    sessionId: 'agy_p09_coord_2',
    orcaSessionId: agyHash,
    cwd: ws,
    startMs: t0 + 30_000,
    endMs: t0 + 300_000,
    requests: [coord2ReqAOnly, coord2ReqOverlapAC, coord2ReqBOnly, coord2ReqOutOfAll],
    turns: [
      {
        startedAt: t0 + 30_000,
        endedAt: t0 + 100_000,
        llmMs: 12_000,
        toolMs: 8_000,
        inTurnWaitMs: 0,
        humanGateMs: 40_000,
        humanGateIntervals: [{ startMs: t0 + 30_000, endMs: t0 + 70_000 }],
        models: ['gemini-2.5-pro'],
      },
      {
        startedAt: t0 + 150_000,
        endedAt: t0 + 300_000,
        llmMs: 10_000,
        toolMs: 0,
        inTurnWaitMs: 0,
        humanGateMs: 100_000,
        humanGateIntervals: [{ startMs: t0 + 200_000, endMs: t0 + 300_000 }],
        models: ['gemini-2.5-pro'],
      },
    ],
  })

  const workerA = makeSessionFile({
    sessionId: 'codex_p09_worker_a',
    provider: 'codex',
    orcaSessionId: 'orca_p09_worker_a',
    cwd: ws,
    startMs: t0 + 15_000,
    endMs: t0 + 100_000,
    requests: [
      makeReq({
        id: 'r_wa',
        provider: 'codex',
        sessionId: 'codex_p09_worker_a',
        ts: t0 + 45_000, // 3,000 tok
        model: 'gpt-5',
        inputTokens: 2_500,
        outputTokens: 500,
      }),
    ],
  })

  const snapA = makeBaseRunSnapshot({
    runId: runA,
    creatorOrcaId,
    workerOrcaId: 'orca_p09_worker_a',
    startMs: t0,
    endMs: t0 + 120_000,
    ws,
    gates: [
      {
        id: 'gate_a_1',
        task_id: `t_${runA}_1`,
        status: 'approved',
        title: 'Mid-run review',
        // Overlaps coord2's [+30s, +70s] by 10s -> total union [+10s, +90s] = 80_000ms
        created_at: t0 + 60_000,
        resolved_at: t0 + 90_000,
      },
    ],
  })
  const snapB = makeBaseRunSnapshot({
    runId: runB,
    creatorOrcaId,
    workerOrcaId: 'orca_p09_worker_b',
    startMs: t0 + 140_000,
    endMs: t0 + 220_000,
    ws,
  })
  const snapC = makeBaseRunSnapshot({
    runId: runC,
    creatorOrcaId,
    workerOrcaId: 'orca_p09_worker_c',
    startMs: t0 + 80_000,
    endMs: t0 + 130_000,
    ws,
  })

  const allFiles = [coord2, coord1DupCopy, workerA, coord1]
  const bindings = makeBindings()
  const nowMs = t0 + 500_000

  const graphA = buildRunGraph(snapA, allFiles, bindings, 'all', nowMs)
  const graphB = buildRunGraph(snapB, allFiles, bindings, 'all', nowMs)
  const graphC = buildRunGraph(snapC, allFiles, bindings, 'all', nowMs)

  // 1. buildRunGraph: exact multi-AGY coordinatorLinks and zero double-counting of duplicate filePath
  assert.deepEqual(
    graphA.run.coordinatorLinks?.map((c) => c.sessionId),
    ['agy_p09_coord_1', 'agy_p09_coord_2']
  )
  assert.deepEqual(
    graphB.run.coordinatorLinks?.map((c) => c.sessionId),
    ['agy_p09_coord_2']
  )
  assert.deepEqual(
    graphC.run.coordinatorLinks?.map((c) => c.sessionId),
    ['agy_p09_coord_2']
  )

  const coord1WholeTok = 5_000
  const coord2WholeTok = 7_000 + 11_000 + 13_000 + 17_000 // 48,000
  const workerATok = 3_000
  const runALane = graphA.timeline.lanes.find((l) => l.nodeId === `run:${runA}`)
  assert.ok(runALane)
  assert.equal(runALane.tokens, coord1WholeTok + coord2WholeTok) // never double-counts coord1DupCopy!
  assert.equal(graphA.tree.usageAttribution?.sessionTotalTokens, coord1WholeTok + coord2WholeTok)
  assert.equal(graphA.summary.tokens, coord1WholeTok + coord2WholeTok + workerATok)

  // 2. #12 humanGateMs across multiple AGY coordinators + Orca gate: union([+10,+40], [+30,+70], [+60,+90]) = 80_000ms
  //    Pre-run [-300,-100] on coord1 and post-run [+200,+300] on coord2 strictly clipped!
  assert.equal(graphA.summary.waitBreakdown?.humanGateMs, 80_000)

  // 3. Direct allocateRequestsAcrossRuns reconciliation invariant across Run A, Run B, Run C
  const alloc = allocateRequestsAcrossRuns({
    files: allFiles,
    runs: [
      {
        runId: runA,
        startedAt: graphA.run.startedAt,
        endedAt: graphA.run.endedAt,
        sessionIds: new Set(['agy_p09_coord_1', 'agy_p09_coord_2', 'codex_p09_worker_a']),
      },
      {
        runId: runB,
        startedAt: graphB.run.startedAt,
        endedAt: graphB.run.endedAt,
        sessionIds: new Set(['agy_p09_coord_2']),
      },
      {
        runId: runC,
        startedAt: graphC.run.startedAt,
        endedAt: graphC.run.endedAt,
        sessionIds: new Set(['agy_p09_coord_2']),
      },
    ],
  })

  // Expected buckets:
  // - Run A: coord1 (5k) + coord2ReqAOnly (7k) + workerA (3k) = 15,000 tok (3 reqs)
  // - Run B: coord2ReqBOnly (13k) = 13,000 tok (1 req)
  // - Run C: 0 tok (0 reqs; overlap req goes to unallocated)
  // - unallocated: coord2ReqOverlapAC (11k) = 11,000 tok (1 req)
  // - otherActivity: coord2ReqOutOfAll (17k) = 17,000 tok (1 req)
  // - projectTotal: 56,000 tok (6 unique reqs; coord1DupCopy never double-counted!)
  assert.equal(alloc.byRun[runA].totalTokens, 15_000)
  assert.equal(alloc.byRun[runA].requestCount, 3)
  assert.equal(alloc.byRun[runB].totalTokens, 13_000)
  assert.equal(alloc.byRun[runB].requestCount, 1)
  assert.equal(alloc.byRun[runC].totalTokens, 0)
  assert.equal(alloc.unallocated.totalTokens, 11_000)
  assert.equal(alloc.otherActivity.totalTokens, 17_000)
  assert.equal(alloc.projectTotal.totalTokens, 56_000)
  assert.equal(alloc.projectTotal.requestCount, 6)

  // Exact reconciliation invariant: sum(byRun) + unallocated + otherActivity === projectTotal
  const sumByRun = (field: 'requestCount' | 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'outputTokens' | 'reasoningTokens' | 'totalTokens') =>
    Object.values(alloc.byRun).reduce((acc, b) => acc + b[field], 0)
  for (const field of [
    'requestCount',
    'inputTokens',
    'cacheReadTokens',
    'cacheWriteTokens',
    'outputTokens',
    'reasoningTokens',
    'totalTokens',
  ] as const) {
    assert.equal(
      sumByRun(field) + alloc.unallocated[field] + alloc.otherActivity[field],
      alloc.projectTotal[field],
      `reconciliation mismatch on ${field}`
    )
  }
  const sumCost =
    Object.values(alloc.byRun).reduce((acc, b) => acc + (b.estimatedCostUsd ?? 0), 0) +
    (alloc.unallocated.estimatedCostUsd ?? 0) +
    (alloc.otherActivity.estimatedCostUsd ?? 0)
  assert.ok(alloc.projectTotal.estimatedCostUsd !== null && alloc.projectTotal.estimatedCostUsd > 0)
  assert.ok(Math.abs(sumCost - alloc.projectTotal.estimatedCostUsd!) <= 1e-5)

  // 4. executeRetroQuery on Run A with siblingRunGraphs [runA, runB, runC]
  const resolvedLinks = resolveSessionLinks({
    snapshots: [snapA, snapB, snapC],
    files: allFiles,
    bindings,
    orcaSourceStatus: 'available',
    checkedScope: 'all_runs',
    nowMs,
  })
  const siblingRunGraphs = new Map([
    [runA, graphA],
    [runB, graphB],
    [runC, graphC],
  ])
  const retroDeps = {
    allFiles,
    pricing: {},
    sessionLinks: resolvedLinks.links,
    siblingRunGraphs,
    trackerSnapshot: bindings,
    worktreeSpace: new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '', stderr: '' })),
    defaultWorkspacePath: ws,
    defaultHistoryDays: 14,
    indexedDays: 14,
    defaultLocale: 'en' as const,
    getRunGraph: async (id: string) => siblingRunGraphs.get(id)!,
    resolveScopeMeta: () => ({
      scope: 'all' as const,
      selectedProjectId: null,
      selectedWorkspacePath: null,
      childWorktrees: [],
      projectRootPaths: [],
      excludeRootPaths: [],
    }),
    sampleContexts: async () => [],
    shortWorkspaceLabel: (p: string) => p,
  }

  const retroA = await executeRetroQuery({ subjectType: 'run', runId: runA, locale: 'en', includeMarkdown: true }, retroDeps)
  assert.deepEqual(
    retroA.subject.coordinatorLinks?.map((c) => c.sessionId),
    ['agy_p09_coord_1', 'agy_p09_coord_2']
  )
  // Target Run A gets ONLY its uniquely allocated tokens: coord1 (5k) + coord2ReqAOnly (7k) + workerA (3k) = 15,000
  assert.equal(retroA.facts.totalTokens, 15_000)
  assert.equal(retroA.facts.requestCount, 3)
  assert.equal(retroA.facts.sessionCount, 3)
  assert.equal(retroA.facts.allocation?.basis, 'time_window_estimated')
  assert.equal(retroA.facts.allocation?.unallocatedTokens, 11_000)
  assert.equal(retroA.facts.allocation?.otherActivityTokens, 17_000)
  assert.equal(retroA.facts.allocation?.overlappingRunsCount, 2)

  // Breakdown byRole['coordinator'] sums coord1 (5k) + coord2 allocated (7k) = 12,000 without double-counting
  const coordRoleRow = retroA.breakdowns.byRole.find((r) => r.key === 'coordinator')
  assert.ok(coordRoleRow, 'Expected coordinator role row in retro breakdown')
  assert.equal(coordRoleRow.tokens, 12_000)
  // Each unique session appears once in topSessions
  const topSids = retroA.breakdowns.topSessions.map((r) => r.sessionId)
  assert.equal(topSids.length, 3)
  assert.equal(new Set(topSids).size, 3)

  // 5. Direct buildRetroReport with duplicate filePath copies + multi-AGY coordinatorLinks has zero double-counting
  const directReport = buildRetroReport({
    subjectType: 'run',
    subjectId: runA,
    subjectLabel: 'Direct multi-AGY retro',
    files: [
      coord1,
      coord1DupCopy,
      { ...coord2, requests: [coord2ReqAOnly] },
      workerA,
    ],
    graph: graphA,
    locale: 'en',
  })
  assert.equal(directReport.facts.totalTokens, 15_000)
  assert.equal(directReport.facts.requestCount, 3)
  assert.equal(directReport.facts.estimatedCostUsd, retroA.facts.estimatedCostUsd)
})
