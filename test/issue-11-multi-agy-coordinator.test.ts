import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { InsighterService } from '../src/cli/runtime'
import { allocateRequestsAcrossRuns } from '../src/domain/allocation'
import {
  buildRunGraph,
  buildSessionRunSummaries,
  collectOrcaBoundSessionIds,
} from '../src/domain/join'
import type { AgentProvider, ParsedSessionFile, RequestRecord, TurnTimingRecord } from '../src/domain/model'
import { buildRetroReport } from '../src/domain/retro'
import { resolveSessionLinks } from '../src/domain/session-links'
import type { RunGraphResponse } from '../src/protocol'
import { OrcaCliCollector, type OrcaCliRunner, type RunSnapshot } from '../src/worker/collectors/orca-cli'
import { PricingCatalogManager } from '../src/worker/collectors/pricing-catalog'
import { WorktreeSpaceCollector } from '../src/worker/collectors/worktree-space'
import { createWorkerRuntime } from '../src/worker/index'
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
    // In-window multi-Run coordinatedRunIds root qualifies
    startMs: winStart + 70_000,
    endMs: winStart + 100_000,
    requests: [makeReq({ id: 'r_exp', sessionId: 'agy_explicit_this_and_other', ts: winStart + 80_000, inputTokens: 1_000, outputTokens: 200 })],
  })
  const explicitOutOfWinCoord = makeSessionFile({
    sessionId: 'agy_explicit_out_of_win',
    orcaSessionId: agyHash,
    coordinatedRunIds: [runId, 'run_other'],
    // Strict P08 (R2): out-of-window AGY root is excluded even with synthetic coordinatedRunIds
    startMs: winEnd + 20_000,
    endMs: winEnd + 30_000,
    requests: [makeReq({ id: 'r_exp_oow', sessionId: 'agy_explicit_out_of_win', ts: winEnd + 25_000, inputTokens: 1_000, outputTokens: 200 })],
  })
  const explicitChildSubagent = makeSessionFile({
    sessionId: 'agy_explicit_child_sub',
    orcaSessionId: agyHash,
    parentSessionId: 'agy_valid_in_win',
    coordinatedRunIds: [runId],
    startMs: winStart + 18_000,
    endMs: winStart + 35_000,
    requests: [makeReq({ id: 'r_exp_sub', sessionId: 'agy_explicit_child_sub', ts: winStart + 22_000, inputTokens: 400, outputTokens: 100 })],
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
    explicitOutOfWinCoord,
    explicitChildSubagent,
    explicitMultiRunCoord,
    validCoord,
  ]

  const graph = buildRunGraph(snap, allFiles, bindings, 'all', nowMs)
  assert.deepEqual(
    graph.run.coordinatorLinks?.map((c) => c.sessionId),
    ['agy_valid_in_win', 'agy_explicit_this_and_other']
  )

  // AGY subagents excluded from coordinatorLinks[] and attached ONCE under parent root coordinator
  const coordSubNodes = graph.tree.children.filter((c) => c.kind === 'subagent')
  assert.equal(coordSubNodes.length, 2)
  assert.deepEqual(
    coordSubNodes.map((n) => n.sessionId).sort(),
    ['agy_coord_subagent', 'agy_explicit_child_sub']
  )
  assert.equal(graph.summary.subagentCount, 2)
  // Tokens: validCoord (2500) + explicitMultiRunCoord (1200) + samePaneSubagent (1000) + explicitChildSubagent (500) + inRunWorkerClaimed (3300) = 8500 (never explicitOutOfWinCoord 1200!)
  assert.equal(graph.summary.tokens, 2_500 + 1_200 + 1_000 + 500 + 3_300)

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

test('P08: pane with ONLY excluded sessions returns missing (never falls back to bystander), plus zero-length instant, open Run, and untimed Run boundaries', async () => {
  const t0 = 1_700_820_000_000
  const winStart = t0
  const winEnd = t0 + 100_000
  const nowMs = t0 + 400_000
  const creatorOrcaId = 'orca_agy_pane_p08_edge'
  const agyHash = `sha256_32:${sha32(creatorOrcaId)}`
  const paneKey = `structured-agent-session-${creatorOrcaId}:main`

  // 1. Pane containing ONLY excluded sessions -> status === 'missing', coordinatorLinks === undefined
  //    Even when an unrelated different-hash AGY worker in the same workspace + creatorAgent metadata exist (R4)!
  const onlyExcludedSnap = makeBaseRunSnapshot({
    runId: 'run_p08_all_excluded',
    creatorOrcaId,
    creatorPaneKey: paneKey,
    startMs: winStart,
    endMs: winEnd,
    includeCreatorAgent: true,
  })
  const bystanderWorker = makeSessionFile({
    sessionId: 'bystander_other_hash_worker',
    orcaSessionId: `sha256_32:${sha32('orca_unrelated_worker_pane')}`,
    startMs: winStart + 10_000,
    endMs: winStart + 20_000,
    requests: [makeReq({ id: 'r_bystander_w', sessionId: 'bystander_other_hash_worker', ts: winStart + 15_000, inputTokens: 1_000, outputTokens: 200 })],
  })
  const bystanderUnbound = makeSessionFile({
    sessionId: 'bystander_other_hash_free',
    orcaSessionId: `sha256_32:${sha32('orca_unrelated_free_pane')}`,
    startMs: winStart + 25_000,
    endMs: winStart + 35_000,
    requests: [makeReq({ id: 'r_bystander_f', sessionId: 'bystander_other_hash_free', ts: winStart + 30_000, inputTokens: 1_000, outputTokens: 200 })],
  })
  const excludedOnlyFiles = [
    makeSessionFile({ sessionId: 'excl_hist', orcaSessionId: agyHash, startMs: winStart - 30_000, endMs: winStart }),
    makeSessionFile({ sessionId: 'excl_post', orcaSessionId: agyHash, startMs: winEnd, endMs: winEnd + 30_000 }),
    makeSessionFile({ sessionId: 'excl_other_run', orcaSessionId: agyHash, coordinatedRunIds: ['run_someone_else'], startMs: winStart + 10_000, endMs: winStart + 50_000 }),
    makeSessionFile({ sessionId: 'excl_sub', orcaSessionId: agyHash, parentSessionId: 'excl_hist', startMs: winStart + 10_000, endMs: winStart + 50_000 }),
    bystanderWorker,
    bystanderUnbound,
  ]
  const excludedBindings = makeBindings({
    paneToSession: new Map([[paneKey, 'excl_post']]),
    dispatchToSession: new Map([
      [
        'ctx_other_run_persisted_worker',
        {
          dispatchId: 'ctx_other_run_persisted_worker',
          sessionId: 'bystander_other_hash_worker',
          terminalId: null,
          boundAt: winStart + 10_000,
          source: 'hook_prompt',
        },
      ],
    ]),
  })
  const gExcluded = buildRunGraph(onlyExcludedSnap, excludedOnlyFiles, excludedBindings, 'all', nowMs)
  assert.equal(gExcluded.run.coordinatorLink?.status, 'missing')
  assert.equal(gExcluded.run.coordinatorLink?.sessionId, null)
  assert.equal(gExcluded.run.coordinatorLinks, undefined)

  // R4: verify zero target Run link history on bystanders and zero Retro usage
  const resolvedExcluded = resolveSessionLinks({
    snapshots: [onlyExcludedSnap],
    files: excludedOnlyFiles,
    bindings: excludedBindings,
    orcaSourceStatus: 'available',
    checkedScope: 'all_runs',
    nowMs,
  })
  for (const sid of ['bystander_other_hash_worker', 'bystander_other_hash_free']) {
    const link = resolvedExcluded.links.get(sid)
    assert.notEqual(link?.runId, 'run_p08_all_excluded')
    assert.ok(!(link?.runLinks ?? []).some((rl) => rl.runId === 'run_p08_all_excluded'))
  }
  const retroExcluded = await executeRetroQuery(
    { subjectType: 'run', runId: 'run_p08_all_excluded', locale: 'en' },
    {
      allFiles: excludedOnlyFiles,
      pricing: {},
      sessionLinks: resolvedExcluded.links,
      siblingRunGraphs: resolvedExcluded.graphsByRunId,
      trackerSnapshot: excludedBindings,
      worktreeSpace: new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '', stderr: '' })),
      defaultWorkspacePath: '/workspace/multi-agy',
      defaultHistoryDays: 14,
      indexedDays: 14,
      defaultLocale: 'en',
      getRunGraph: async () => gExcluded,
      resolveScopeMeta: () => ({
        scope: 'all',
        selectedProjectId: null,
        selectedWorkspacePath: null,
        childWorktrees: [],
        projectRootPaths: [],
        excludeRootPaths: [],
      }),
      sampleContexts: async () => [],
      shortWorkspaceLabel: (p) => p,
    }
  )
  assert.equal(retroExcluded.facts.totalTokens, 0)
  assert.equal(retroExcluded.facts.requestCount, 0)

  // R4 single-bystander counterexample: [0,60] with single rejected hash root [70,80] + single different-hash workspace worker with persisted dispatch binding -> must be missing (never inferred!)
  const singleBystanderSnap = makeBaseRunSnapshot({
    runId: 'run_p08_r4_single_bystander',
    creatorOrcaId,
    creatorPaneKey: paneKey,
    startMs: winStart,
    endMs: winEnd,
    includeCreatorAgent: true,
  })
  const singleBystanderFiles = [
    makeSessionFile({ sessionId: 'excl_post_single', orcaSessionId: agyHash, startMs: winEnd + 10_000, endMs: winEnd + 20_000 }),
    bystanderWorker,
  ]
  const gSingleBystander = buildRunGraph(singleBystanderSnap, singleBystanderFiles, excludedBindings, 'all', nowMs)
  assert.equal(gSingleBystander.run.coordinatorLink?.status, 'missing')
  assert.equal(gSingleBystander.run.coordinatorLink?.sessionId, null)
  assert.equal(gSingleBystander.run.coordinatorLinks, undefined)

  // R4: without byAgyHash evidence, historical metadata fallback STILL skips workerHookClaimedSids and externalWorkerClaimedSessionIds
  const noHashCreatorSnap = makeBaseRunSnapshot({
    runId: 'run_p08_no_hash_fallback',
    creatorOrcaId: 'orca_no_hash_creator',
    startMs: winStart,
    endMs: winEnd,
    includeCreatorAgent: true,
  })
  const gNoHashHookExcl = buildRunGraph(
    noHashCreatorSnap,
    [bystanderWorker],
    excludedBindings,
    'all',
    nowMs
  )
  assert.equal(gNoHashHookExcl.run.coordinatorLink?.status, 'missing')
  const gNoHashExtExcl = buildRunGraph(
    noHashCreatorSnap,
    [bystanderUnbound],
    makeBindings(),
    'all',
    nowMs,
    { externalWorkerClaimedSessionIds: new Set(['bystander_other_hash_free']) }
  )
  assert.equal(gNoHashExtExcl.run.coordinatorLink?.status, 'missing')
  const gNoHashLegit = buildRunGraph(noHashCreatorSnap, [bystanderUnbound], makeBindings(), 'all', nowMs)
  assert.equal(gNoHashLegit.run.coordinatorLink?.status, 'inferred')
  assert.equal(gNoHashLegit.run.coordinatorLink?.sessionId, 'bystander_other_hash_free')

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

// ============================================================================
// R1–R3 Production-Entrypoint Regressions (from W2 #11 R1 review)
// ============================================================================

test('R1: active Run uses one consistent active end time across AGY matching, Retro allocation, and #12 humanGateMs (updated_at = 0 and +10s)', async () => {
  const t0 = 1_700_860_000_000
  const nowMs = t0 + 120_000
  const ws = '/workspace/r1-active'
  const creatorOrcaId = 'orca_agy_pane_r1_active'
  const agyHash = `sha256_32:${sha32(creatorOrcaId)}`

  const root1 = makeSessionFile({
    sessionId: 'agy_r1_root_1',
    orcaSessionId: agyHash,
    cwd: ws,
    startMs: t0 + 1_000,
    endMs: t0 + 4_000,
    requests: [makeReq({ id: 'r_r1_1', sessionId: 'agy_r1_root_1', ts: t0 + 1_000, inputTokens: 1_000, outputTokens: 200 })],
  })
  const root2 = makeSessionFile({
    sessionId: 'agy_r1_root_2',
    orcaSessionId: agyHash,
    cwd: ws,
    startMs: t0 + 20_000,
    endMs: t0 + 40_000,
    requests: [makeReq({ id: 'r_r1_2', sessionId: 'agy_r1_root_2', ts: t0 + 20_000, inputTokens: 1_000, outputTokens: 200 })],
    turns: [
      {
        startedAt: t0 + 20_000,
        endedAt: t0 + 40_000,
        llmMs: 5_000,
        toolMs: 5_000,
        inTurnWaitMs: 0,
        humanGateMs: 10_000,
        humanGateIntervals: [{ startMs: t0 + 25_000, endMs: t0 + 35_000 }],
        models: ['gemini-2.5-pro'],
      },
    ],
  })
  const files = [root2, root1]
  const bindings = makeBindings()

  for (const updatedOffsetMs of [0, 10_000, null] as Array<number | null>) {
    const runId = `run_r1_active_${updatedOffsetMs ?? 'null'}`
    const snap: RunSnapshot = {
      run: {
        id: runId,
        objective: `Active Run offset ${updatedOffsetMs ?? 'null'}`,
        created_at: t0,
        updated_at: updatedOffsetMs === null ? null : t0 + updatedOffsetMs,
      },
      tasks: [
        {
          id: `t_${runId}`,
          run_id: runId,
          task_title: 'Running task',
          status: 'running',
          created_at: t0,
          completed_at: null,
        },
      ],
      workers: [],
      dispatchesByTask: new Map([
        [
          `t_${runId}`,
          {
            id: `ctx_${runId}`,
            task_id: `t_${runId}`,
            run_id: runId,
            creator_orca_session_id: creatorOrcaId,
            dispatched_at: t0,
            completed_at: null,
          },
        ],
      ]),
      workerDetailsByDispatch: new Map(),
      gates: [],
      warnings: [],
    }

    const graph = buildRunGraph(snap, files, bindings, 'all', nowMs)
    assert.equal(graph.run.endedAt, nowMs, `updatedOffsetMs=${updatedOffsetMs}: published endedAt must extend to nowMs`)
    assert.deepEqual(
      graph.run.coordinatorLinks?.map((c) => c.sessionId),
      ['agy_r1_root_1', 'agy_r1_root_2'],
      `updatedOffsetMs=${updatedOffsetMs}: both active roots must match`
    )
    assert.equal(graph.summary.tokens, 2_400)
    assert.equal(graph.summary.waitBreakdown?.humanGateMs, 10_000)

    const resolved = resolveSessionLinks({
      snapshots: [snap],
      files,
      bindings,
      orcaSourceStatus: 'available',
      checkedScope: 'all_runs',
      nowMs,
    })
    const retro = await executeRetroQuery(
      { subjectType: 'run', runId, locale: 'en' },
      {
        allFiles: files,
        pricing: {},
        sessionLinks: resolved.links,
        siblingRunGraphs: resolved.graphsByRunId,
        trackerSnapshot: bindings,
        worktreeSpace: new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '', stderr: '' })),
        defaultWorkspacePath: ws,
        defaultHistoryDays: 14,
        indexedDays: 14,
        defaultLocale: 'en',
        getRunGraph: async () => graph,
        resolveScopeMeta: () => ({
          scope: 'all',
          selectedProjectId: null,
          selectedWorkspacePath: null,
          childWorktrees: [],
          projectRootPaths: [],
          excludeRootPaths: [],
        }),
        sampleContexts: async () => [],
        shortWorkspaceLabel: (p) => p,
      }
    )
    assert.deepEqual(
      retro.subject.coordinatorLinks?.map((c) => c.sessionId),
      ['agy_r1_root_1', 'agy_r1_root_2']
    )
    assert.equal(retro.facts.requestCount, 2, `updatedOffsetMs=${updatedOffsetMs}: retro must retain both requests`)
    assert.equal(retro.facts.totalTokens, 2_400, `updatedOffsetMs=${updatedOffsetMs}: retro must retain 2400 tokens`)
    assert.equal(retro.facts.allocation?.otherActivityTokens ?? 0, 0)
    assert.equal(retro.facts.waitBreakdown?.humanGateMs, 10_000)
  }

  // Completed instantaneous [t0, t0] Run MUST preserve endedAt === t0 and NEVER extend with nowMs
  const instantCompletedSnap: RunSnapshot = {
    run: { id: 'run_r1_instant_done', objective: 'Instant done', created_at: t0, updated_at: t0 },
    tasks: [
      { id: 't_inst', run_id: 'run_r1_instant_done', task_title: 'Done', status: 'completed', created_at: t0, completed_at: t0 },
    ],
    workers: [],
    dispatchesByTask: new Map([
      ['t_inst', { id: 'ctx_inst', task_id: 't_inst', run_id: 'run_r1_instant_done', creator_orca_session_id: creatorOrcaId, dispatched_at: t0, completed_at: t0 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  const gInstantDone = buildRunGraph(instantCompletedSnap, files, bindings, 'all', nowMs)
  assert.equal(gInstantDone.run.endedAt, t0)
  assert.equal(gInstantDone.run.coordinatorLinks, undefined)
  assert.equal(gInstantDone.run.coordinatorLink?.status, 'missing')
})

test('R2: real RuntimeTracker.recordStatusChanged, worker.coordinatedFrom, and byCoordinatedRunId obey AGY exclusions and chronological order', () => {
  const t0 = 1_700_870_000_000
  const runId = 'run_r2_runtime'
  const creatorOrcaId = 'orca_agy_pane_r2'
  const agyHash = `sha256_32:${sha32(creatorOrcaId)}`
  const paneKey = `structured-agent-session-${creatorOrcaId}:main`

  const first = makeSessionFile({
    sessionId: 'agy_r2_first',
    orcaSessionId: agyHash,
    startMs: t0 + 1_000,
    endMs: t0 + 4_000,
    requests: [makeReq({ id: 'r_r2_1', sessionId: 'agy_r2_first', ts: t0 + 2_000, inputTokens: 1_000, outputTokens: 200 })],
  })
  const second = makeSessionFile({
    sessionId: 'agy_r2_second',
    orcaSessionId: agyHash,
    startMs: t0 + 20_000,
    endMs: t0 + 40_000,
    requests: [makeReq({ id: 'r_r2_2', sessionId: 'agy_r2_second', ts: t0 + 25_000, inputTokens: 1_000, outputTokens: 200 })],
  })
  const stale = makeSessionFile({
    sessionId: 'agy_r2_stale',
    orcaSessionId: agyHash,
    startMs: t0 + 70_000,
    endMs: t0 + 80_000,
    requests: [makeReq({ id: 'r_r2_stale', sessionId: 'agy_r2_stale', ts: t0 + 75_000, inputTokens: 1_000, outputTokens: 200 })],
  })
  const child = makeSessionFile({
    sessionId: 'agy_r2_child',
    orcaSessionId: agyHash,
    parentSessionId: 'agy_r2_first',
    startMs: t0 + 2_000,
    endMs: t0 + 3_500,
    requests: [makeReq({ id: 'r_r2_child', sessionId: 'agy_r2_child', ts: t0 + 2_500, inputTokens: 500, outputTokens: 100 })],
  })
  const files = [stale, second, child, first]

  const makeSnapWithHandle = (opts: { coordHandle?: string | null; workerCoordFrom?: string | null }): RunSnapshot => {
    const snap = makeBaseRunSnapshot({
      runId,
      creatorOrcaId,
      creatorPaneKey: paneKey,
      startMs: t0,
      endMs: t0 + 60_000,
    })
    if (opts.coordHandle) snap.run.coordinator_handle = opts.coordHandle
    if (opts.workerCoordFrom) snap.workers[0].coordinatedFrom = opts.workerCoordFrom
    return snap
  }

  // 1. Real recordStatusChanged binding terminal 'term' + creator pane to stale [70,80] root -> excluded!
  const trackerStale = new RuntimeTracker()
  trackerStale.recordStatusChanged({
    terminalId: 'term',
    paneKey,
    state: 'done',
    receivedAt: t0 + 70_000,
    sessionId: 'agy_r2_stale',
  })
  const gStale = buildRunGraph(makeSnapWithHandle({ coordHandle: 'term' }), files, trackerStale.snapshot(), 'all', t0 + 120_000)
  assert.deepEqual(
    gStale.run.coordinatorLinks?.map((c) => c.sessionId),
    ['agy_r2_first', 'agy_r2_second']
  )
  assert.equal(gStale.summary.tokens, 2_400 + 600)

  // 2. Real recordStatusChanged binding terminal 'term' + creator pane to 'second' -> chronological [first, second], preserving hook_prompt on second!
  const trackerSecond = new RuntimeTracker()
  trackerSecond.recordStatusChanged({
    terminalId: 'term',
    paneKey,
    state: 'working',
    receivedAt: t0 + 25_000,
    sessionId: 'agy_r2_second',
  })
  const gSecond = buildRunGraph(makeSnapWithHandle({ coordHandle: 'term' }), files, trackerSecond.snapshot(), 'all', t0 + 120_000)
  assert.deepEqual(
    gSecond.run.coordinatorLinks?.map((c) => c.sessionId),
    ['agy_r2_first', 'agy_r2_second']
  )
  assert.equal(gSecond.run.coordinatorLink?.sessionId, 'agy_r2_first')
  assert.equal(gSecond.run.coordinatorLinks?.[1].linkSource, 'hook_prompt')
  assert.equal(gSecond.run.coordinatorLinks?.[1].handle, 'term')

  // 3. Real recordStatusChanged binding terminal 'term' + creator pane to child subagent -> child excluded from coordinatorLinks!
  const trackerChild = new RuntimeTracker()
  trackerChild.recordStatusChanged({
    terminalId: 'term',
    paneKey,
    state: 'working',
    receivedAt: t0 + 2_500,
    sessionId: 'agy_r2_child',
  })
  const gChild = buildRunGraph(makeSnapWithHandle({ coordHandle: 'term' }), files, trackerChild.snapshot(), 'all', t0 + 120_000)
  assert.deepEqual(
    gChild.run.coordinatorLinks?.map((c) => c.sessionId),
    ['agy_r2_first', 'agy_r2_second']
  )
  assert.equal(gChild.summary.subagentCount, 1)

  // 4. Setting only worker.coordinatedFrom = 'term' bound to stale -> never appends stale!
  const gCoordFrom = buildRunGraph(
    makeSnapWithHandle({ coordHandle: null, workerCoordFrom: 'term' }),
    files,
    trackerStale.snapshot(),
    'all',
    t0 + 120_000
  )
  assert.deepEqual(
    gCoordFrom.run.coordinatorLinks?.map((c) => c.sessionId),
    ['agy_r2_first', 'agy_r2_second']
  )
  assert.equal(gCoordFrom.summary.tokens, 2_400 + 600)

  // 4b. Setting worker.coordinatedFrom = 'term' bound to 'second' preserves chronological [first, second] and upgrades evidence on second
  const gCoordFromSecond = buildRunGraph(
    makeSnapWithHandle({ coordHandle: null, workerCoordFrom: 'term' }),
    files,
    trackerSecond.snapshot(),
    'all',
    t0 + 120_000
  )
  assert.deepEqual(
    gCoordFromSecond.run.coordinatorLinks?.map((c) => c.sessionId),
    ['agy_r2_first', 'agy_r2_second']
  )
  assert.equal(gCoordFromSecond.run.coordinatorLinks?.[1].linkSource, 'hook_prompt')
  assert.equal(gCoordFromSecond.run.coordinatorLinks?.[1].handle, 'term')

  // 5. Synthetic out-of-window AGY root with coordinatedRunIds: [runId] -> excluded from both hash and command paths!
  const oowExplicit = makeSessionFile({
    sessionId: 'agy_r2_oow_explicit',
    orcaSessionId: agyHash,
    coordinatedRunIds: [runId],
    startMs: t0 + 70_000,
    endMs: t0 + 80_000,
    requests: [makeReq({ id: 'r_r2_oow_exp', sessionId: 'agy_r2_oow_explicit', ts: t0 + 75_000, inputTokens: 1_000, outputTokens: 200 })],
  })
  const gOowExp = buildRunGraph(
    makeSnapWithHandle({ coordHandle: null }),
    [...files, oowExplicit],
    makeBindings(),
    'all',
    t0 + 120_000
  )
  assert.deepEqual(
    gOowExp.run.coordinatorLinks?.map((c) => c.sessionId),
    ['agy_r2_first', 'agy_r2_second']
  )
  assert.equal(gOowExp.summary.tokens, 2_400 + 600)
})

test('R3: cold sibling AGY dispatch claim excludes worker from other Run coordinatorLinks and Retro in both snapshot orders', async () => {
  const t0 = 1_700_880_000_000
  const nowMs = t0 + 120_000
  const ws = '/workspace/r3-cold-sibling'
  const sharedOrcaId = 'orca_agy_shared_C'
  const sharedHash = `sha256_32:${sha32(sharedOrcaId)}`
  const runA = 'run_r3_A'
  const runB = 'run_r3_B'

  const first = makeSessionFile({
    sessionId: 'agy_r3_first',
    orcaSessionId: sharedHash,
    cwd: ws,
    startMs: t0 + 1_000,
    endMs: t0 + 4_000,
    requests: [makeReq({ id: 'r_r3_first', sessionId: 'agy_r3_first', ts: t0 + 2_000, inputTokens: 1_000, outputTokens: 200 })],
  })
  const second = makeSessionFile({
    sessionId: 'agy_r3_second',
    orcaSessionId: sharedHash,
    cwd: ws,
    startMs: t0 + 20_000,
    endMs: t0 + 40_000,
    requests: [makeReq({ id: 'r_r3_second', sessionId: 'agy_r3_second', ts: t0 + 25_000, inputTokens: 1_000, outputTokens: 200 })],
  })
  const files = [second, first]
  const emptyBindings = makeBindings()

  // Run A [0, 60]: creator = C, no matching worker file
  const snapA = makeBaseRunSnapshot({
    runId: runA,
    creatorOrcaId: sharedOrcaId,
    workerOrcaId: 'orca_worker_other_A',
    startMs: t0,
    endMs: t0 + 60_000,
    ws,
  })
  // Run B [10, 50]: another creator, AGY dispatch at +15 with assignee_orca_session_id = C
  const snapB: RunSnapshot = {
    run: { id: runB, objective: 'Run B cold AGY worker', created_at: t0 + 10_000, updated_at: t0 + 50_000 },
    tasks: [
      { id: 't_r3_b', run_id: runB, task_title: '[Implementer] Cold AGY worker', status: 'completed', created_at: t0 + 15_000, completed_at: t0 + 45_000 },
    ],
    workers: [
      {
        dispatchId: 'ctx_r3_b',
        taskId: 't_r3_b',
        runId: runB,
        projection: { provider: { id: 'agy', model: 'gemini-2.5-pro' }, workspace: { id: `repo::${ws}` } },
      },
    ],
    dispatchesByTask: new Map([
      [
        't_r3_b',
        {
          id: 'ctx_r3_b',
          task_id: 't_r3_b',
          run_id: runB,
          creator_orca_session_id: 'orca_other_creator_B',
          assignee_orca_session_id: sharedOrcaId,
          dispatched_at: t0 + 15_000,
          completed_at: t0 + 45_000,
        },
      ],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  const snapsById = new Map([
    [runA, snapA],
    [runB, snapB],
  ])

  for (const order of [
    [snapA, snapB],
    [snapB, snapA],
  ]) {
    const resolved = resolveSessionLinks({
      snapshots: order,
      files,
      bindings: emptyBindings,
      orcaSourceStatus: 'available',
      checkedScope: 'all_runs',
      nowMs,
    })

    const gA = resolved.graphsByRunId.get(runA)!
    const gB = resolved.graphsByRunId.get(runB)!
    assert.deepEqual(
      gA.run.coordinatorLinks?.map((c) => c.sessionId),
      ['agy_r3_first']
    )
    const dispB = gB.tree.children[0]?.children[0]
    assert.equal(dispB?.confidence, 'exact')
    assert.equal(dispB?.sessionId, 'agy_r3_second')

    assert.equal(resolved.links.get('agy_r3_first')?.runId, runA)
    assert.equal(resolved.links.get('agy_r3_first')?.agentRole, 'coordinator')
    assert.equal(resolved.links.get('agy_r3_second')?.runId, runB)
    assert.notEqual(resolved.links.get('agy_r3_second')?.agentRole, 'coordinator')

    // Execute Retro for BOTH Run A and Run B (rebuilding target graph with opts passed by retro-runner, simulating CLI/worker!)
    const retroDeps = {
      allFiles: files,
      pricing: {},
      sessionLinks: resolved.links,
      siblingRunGraphs: resolved.graphsByRunId,
      trackerSnapshot: emptyBindings,
      worktreeSpace: new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '', stderr: '' })),
      defaultWorkspacePath: ws,
      defaultHistoryDays: 14,
      indexedDays: 14,
      defaultLocale: 'en' as const,
      getRunGraph: async (
        id: string,
        confFilter: ('exact' | 'inferred' | 'unlinked')[],
        _force: boolean,
        opts?: { externalWorkerClaimedSessionIds?: ReadonlySet<string> }
      ) =>
        buildRunGraph(snapsById.get(id)!, files, emptyBindings, confFilter, nowMs, {
          ...(opts?.externalWorkerClaimedSessionIds
            ? { externalWorkerClaimedSessionIds: opts.externalWorkerClaimedSessionIds }
            : {}),
        }),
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

    const retroA = await executeRetroQuery({ subjectType: 'run', runId: runA, locale: 'en' }, retroDeps)
    assert.deepEqual(
      retroA.subject.coordinatorLinks?.map((c) => c.sessionId),
      ['agy_r3_first']
    )
    assert.equal(retroA.facts.requestCount, 1)
    assert.equal(retroA.facts.totalTokens, 1_200)
    assert.equal(retroA.facts.allocation?.unallocatedTokens ?? 0, 0)

    const retroB = await executeRetroQuery({ subjectType: 'run', runId: runB, locale: 'en' }, retroDeps)
    assert.equal(retroB.facts.requestCount, 1)
    assert.equal(retroB.facts.totalTokens, 1_200)
    assert.equal(retroB.facts.allocation?.unallocatedTokens ?? 0, 0)

    // Defense-in-depth: even if a legacy 3-arg getRunGraph rebuilds Run A without forwarding opts, retro-runner still honors sibling exact worker ownership
    const retroALegacy = await executeRetroQuery(
      { subjectType: 'run', runId: runA, locale: 'en' },
      {
        ...retroDeps,
        getRunGraph: async (id, confFilter) => buildRunGraph(snapsById.get(id)!, files, emptyBindings, confFilter, nowMs),
      }
    )
    assert.equal(retroALegacy.facts.requestCount, 1)
    assert.equal(retroALegacy.facts.totalTokens, 1_200)
    assert.equal(retroALegacy.facts.allocation?.unallocatedTokens ?? 0, 0)
  }

  // Cold endpoint-only variant: Run B worker carries resource.endpointIncarnation without assignee_orca_session_id
  const snapBEndpoint: RunSnapshot = {
    run: { id: 'run_r3_B_ep', objective: 'Run B cold endpoint worker', created_at: t0 + 10_000, updated_at: t0 + 50_000 },
    tasks: [
      { id: 't_r3_bep', run_id: 'run_r3_B_ep', task_title: '[Implementer] Cold endpoint worker', status: 'completed', created_at: t0 + 15_000, completed_at: t0 + 45_000 },
    ],
    workers: [
      {
        dispatchId: 'ctx_r3_bep',
        taskId: 't_r3_bep',
        runId: 'run_r3_B_ep',
        resource: { endpointIncarnation: `structured:${sharedOrcaId}` },
        projection: { provider: { id: 'agy', model: 'gemini-2.5-pro' }, workspace: { id: `repo::${ws}` } },
      },
    ],
    dispatchesByTask: new Map([
      [
        't_r3_bep',
        {
          id: 'ctx_r3_bep',
          task_id: 't_r3_bep',
          run_id: 'run_r3_B_ep',
          creator_orca_session_id: 'orca_other_creator_B',
          dispatched_at: t0 + 15_000,
          completed_at: t0 + 45_000,
        },
      ],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  const resolvedEndpoint = resolveSessionLinks({
    snapshots: [snapBEndpoint, snapA],
    files,
    bindings: emptyBindings,
    orcaSourceStatus: 'available',
    checkedScope: 'all_runs',
    nowMs,
  })
  assert.deepEqual(
    resolvedEndpoint.graphsByRunId.get(runA)?.run.coordinatorLinks?.map((c) => c.sessionId),
    ['agy_r3_first']
  )
  assert.equal(resolvedEndpoint.graphsByRunId.get('run_r3_B_ep')?.tree.children[0]?.children[0]?.sessionId, 'agy_r3_second')
})

// ============================================================================
// R3 Closure Regression Tests (11-A Shared Invariants: R1, R2, R3, R6)
// ============================================================================

function writeAgyTranscriptSteps(
  baseDir: string,
  orcaSessionId: string,
  convId: string,
  cwd: string,
  steps: Array<{
    ts: number
    inputTokens?: number
    outputTokens?: number
    kind?: 'user' | 'model'
  }>
): string {
  const hashDir = sha32(orcaSessionId)
  const filePath = path.join(baseDir, hashDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl')
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const lines = steps.map((s, idx) =>
    s.kind === 'user'
      ? JSON.stringify({
          step_index: idx,
          source: 'user',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: new Date(s.ts).toISOString(),
          content: `Working in ${cwd}`,
        })
      : JSON.stringify({
          step_index: idx,
          source: 'model',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(s.ts).toISOString(),
          model: 'gemini-2.5-pro',
          input_tokens: s.inputTokens ?? 1_000,
          cache_read_tokens: 0,
          output_tokens: s.outputTokens ?? 200,
          thinking: '',
          tool_calls: [],
        })
  )
  fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8')
  return filePath
}

function makeMockOrcaWorkerApi() {
  const panelHandlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>()
  const storage = new Map<string, unknown>()
  const noopDispose = { dispose() {} }
  const orca = {
    log: () => {},
    settings: {
      get: async () => ({ historyDays: 14, spacePollIntervalSec: 60 }),
      set: async () => {},
      onDidChange: () => noopDispose,
    },
    storage: {
      get: async (k: string) => storage.get(k),
      set: async (k: string, v: unknown) => {
        storage.set(k, v)
      },
      delete: async (k: string) => {
        storage.delete(k)
      },
      keys: async () => [...storage.keys()],
      onDidChange: () => noopDispose,
    },
    host: {
      has: () => false,
      call: async () => ({}),
    },
    hooks: {
      on: () => noopDispose,
    },
    events: {
      on: () => noopDispose,
    },
    commands: {
      register: () => noopDispose,
    },
    panels: {
      handle: (name: string, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
        panelHandlers.set(name, handler)
        return noopDispose
      },
      post: () => {},
    },
  }
  return {
    orca: orca as unknown as Parameters<typeof createWorkerRuntime>[0],
    request: async <T = unknown>(name: string, input?: unknown): Promise<T> => {
      const h = panelHandlers.get(name)
      if (!h) throw new Error(`Panel handler not registered: ${name}`)
      return (await h(input, {})) as T
    },
  }
}

test('R1 (11-A): warm active sibling cache shares one observation clock after same-SID append within 60s TTL', async () => {
  const realDateNow = Date.now
  const baseNow = realDateNow()
  const t0 = baseNow - 120_000
  const ws = '/workspace/r1-warm-active'
  const creatorOrcaId = 'orca_creator_r1_warm'
  const agyHash = `sha256_32:${sha32(creatorOrcaId)}`

  // 1) Production InsighterService.getRetro warm cache -> append +40 (2200 tokens) -> query A & B at +50
  for (const updatedVariant of ['start', 'start+10', 'null'] as const) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-r1-warm-'))
    let fakeNow = t0 + 30_000
    try {
      Date.now = () => fakeNow
      const codexDir = path.join(tmp, 'codex')
      const piDir = path.join(tmp, 'pi')
      const agyOrcaDir = path.join(tmp, 'agy-sessions')
      const agyGemDir = path.join(tmp, 'agy-gem')
      fs.mkdirSync(codexDir, { recursive: true })
      fs.mkdirSync(piDir, { recursive: true })
      fs.mkdirSync(agyGemDir, { recursive: true })

      writeAgyTranscriptSteps(agyOrcaDir, creatorOrcaId, 'agy_r1w_first', ws, [
        { kind: 'user', ts: t0 + 1_000 },
        { kind: 'model', ts: t0 + 1_000, inputTokens: 1_000, outputTokens: 200 },
        { kind: 'user', ts: t0 + 4_000 },
      ])
      const secondPath = writeAgyTranscriptSteps(agyOrcaDir, creatorOrcaId, 'agy_r1w_second', ws, [
        { kind: 'user', ts: t0 + 20_000 },
        { kind: 'model', ts: t0 + 20_000, inputTokens: 1_000, outputTokens: 200 },
        { kind: 'user', ts: t0 + 30_000 },
      ])

      const runAId = `run_r1w_A_${updatedVariant}`
      const runBId = `run_r1w_B_${updatedVariant}`
      const updatedFor = (startMs: number): string | null =>
        updatedVariant === 'null'
          ? null
          : updatedVariant === 'start'
            ? new Date(startMs).toISOString()
            : new Date(startMs + 10_000).toISOString()

      let runListCalls = 0
      const runner: OrcaCliRunner = async (args) => {
        if (args[0] === 'worktree' && args[1] === 'list') {
          return { ok: true, result: { worktrees: [] } }
        }
        if (args[0] === 'orchestration' && args[1] === 'run-list') {
          runListCalls++
          return {
            ok: true,
            result: {
              runs: [
                { id: runAId, objective: 'Active A', created_at: new Date(t0).toISOString(), updated_at: updatedFor(t0) },
                { id: runBId, objective: 'Active B', created_at: new Date(t0 + 10_000).toISOString(), updated_at: updatedFor(t0 + 10_000) },
              ],
              nextCursor: null,
            },
          }
        }
        if (args[0] === 'orchestration' && args[1] === 'run-show') {
          const rid = args[args.indexOf('--id') + 1]
          const start = rid === runAId ? t0 : t0 + 10_000
          return {
            ok: true,
            result: {
              run: { id: rid, objective: rid, created_at: new Date(start).toISOString(), updated_at: updatedFor(start) },
            },
          }
        }
        if (args[0] === 'orchestration' && args[1] === 'task-list') {
          const rid = args[args.indexOf('--run') + 1]
          const start = rid === runAId ? t0 : t0 + 10_000
          return {
            ok: true,
            result: {
              tasks: [
                { id: `t_${rid}`, run_id: rid, task_title: 'Running task', status: 'running', created_at: new Date(start).toISOString(), completed_at: null },
              ],
            },
          }
        }
        if (args[0] === 'orchestration' && args[1] === 'worker-list') {
          return { ok: true, result: { workers: [], page: { hasMore: false, nextCursor: null } } }
        }
        if (args[0] === 'orchestration' && args[1] === 'dispatch-show') {
          const tid = args[args.indexOf('--task') + 1]
          const rid = tid.slice(2)
          const start = rid === runAId ? t0 : t0 + 10_000
          return {
            ok: true,
            result: {
              dispatch: {
                id: `ctx_${rid}`,
                task_id: tid,
                run_id: rid,
                creator_orca_session_id: creatorOrcaId,
                dispatched_at: new Date(start).toISOString(),
                completed_at: null,
              },
            },
          }
        }
        if (args[0] === 'orchestration' && args[1] === 'gate-list') {
          return { ok: true, result: { gates: [] } }
        }
        return { ok: true, result: {} }
      }

      const svc = new InsighterService({
        roots: { codexDir, piDir, agyOrcaDir, agyGeminiDir: agyGemDir },
        cli: new OrcaCliCollector(runner),
        worktreeSpace: new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '', stderr: '' })),
        pricingCatalog: new PricingCatalogManager({ diskCachePath: null }),
        defaultWorkspacePath: ws,
        globalDataDir: null,
        refreshTtlMs: 0,
      })

      // Warm cache at +30
      const warmA = await svc.getRetro({ subjectType: 'run', runId: runAId, locale: 'en' })
      assert.equal(warmA.facts.totalTokens, 1_200, `${updatedVariant}: warm A at +30`)
      assert.equal(warmA.facts.allocation?.unallocatedTokens, 1_200, `${updatedVariant}: warm overlap at +30`)
      assert.equal(runListCalls, 1)

      // Append +40 request (2200 tokens) & extend second to +42 inside 60s LinkResolver TTL
      fs.appendFileSync(
        secondPath,
        [
          JSON.stringify({
            step_index: 3,
            source: 'model',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: new Date(t0 + 40_000).toISOString(),
            model: 'gemini-2.5-pro',
            input_tokens: 2_000,
            cache_read_tokens: 0,
            output_tokens: 200,
            thinking: '',
            tool_calls: [],
          }),
          JSON.stringify({
            step_index: 4,
            source: 'user',
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: new Date(t0 + 42_000).toISOString(),
            content: 'follow up',
          }),
        ].join('\n') + '\n',
        'utf8'
      )

      // Advance clock to +50 (20s after warm -> still inside 60s TTL!)
      fakeNow = t0 + 50_000
      const retroA50 = await svc.getRetro({ subjectType: 'run', runId: runAId, locale: 'en' })
      const retroB50 = await svc.getRetro({ subjectType: 'run', runId: runBId, locale: 'en' })

      assert.equal(runListCalls, 1, `${updatedVariant}: must NOT re-invoke Orca CLI inside 60s TTL`)
      assert.equal(retroA50.facts.totalTokens, 1_200, `${updatedVariant}: A allocated must be 1200`)
      assert.equal(retroB50.facts.totalTokens, 0, `${updatedVariant}: B allocated must be 0`)
      assert.equal(retroA50.facts.allocation?.unallocatedTokens, 3_400, `${updatedVariant}: A overlap must be 3400`)
      assert.equal(retroB50.facts.allocation?.unallocatedTokens, 3_400, `${updatedVariant}: B overlap must be 3400`)
      assert.equal(retroA50.facts.totalTokens + retroB50.facts.totalTokens, 1_200, 'zero double counting')
    } finally {
      Date.now = realDateNow
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  }

  // 2) Defense-in-depth: direct executeRetroQuery with stale cached active sibling graph (+30) vs target (+50)
  const emptyBindings = makeBindings()
  const firstFile = makeSessionFile({
    sessionId: 'agy_r1d_first',
    orcaSessionId: agyHash,
    cwd: ws,
    startMs: t0 + 1_000,
    endMs: t0 + 4_000,
    requests: [makeReq({ id: 'r1d_1', sessionId: 'agy_r1d_first', ts: t0 + 1_000, inputTokens: 1_000, outputTokens: 200 })],
  })
  const secondAt30 = makeSessionFile({
    sessionId: 'agy_r1d_second',
    orcaSessionId: agyHash,
    cwd: ws,
    startMs: t0 + 20_000,
    endMs: t0 + 30_000,
    requests: [makeReq({ id: 'r1d_2', sessionId: 'agy_r1d_second', ts: t0 + 20_000, inputTokens: 1_000, outputTokens: 200 })],
  })
  const secondAt50 = makeSessionFile({
    sessionId: 'agy_r1d_second',
    orcaSessionId: agyHash,
    cwd: ws,
    startMs: t0 + 20_000,
    endMs: t0 + 42_000,
    requests: [
      makeReq({ id: 'r1d_2', sessionId: 'agy_r1d_second', ts: t0 + 20_000, inputTokens: 1_000, outputTokens: 200 }),
      makeReq({ id: 'r1d_3', sessionId: 'agy_r1d_second', ts: t0 + 40_000, inputTokens: 2_000, outputTokens: 200 }),
    ],
  })
  const snapA = makeBaseRunSnapshot({ runId: 'run_r1d_A', creatorOrcaId, startMs: t0, endMs: t0 + 10_000, taskStatus: 'running', ws })
  const snapB = makeBaseRunSnapshot({ runId: 'run_r1d_B', creatorOrcaId, startMs: t0 + 10_000, endMs: t0 + 20_000, taskStatus: 'running', ws })
  const staleGraphsAt30 = new Map<string, RunGraphResponse>([
    ['run_r1d_A', buildRunGraph(snapA, [firstFile, secondAt30], emptyBindings, 'all', t0 + 30_000)],
    ['run_r1d_B', buildRunGraph(snapB, [firstFile, secondAt30], emptyBindings, 'all', t0 + 30_000)],
  ])
  const filesAt50 = [firstFile, secondAt50]
  const snapsMap = new Map([['run_r1d_A', snapA], ['run_r1d_B', snapB]])
  const directDeps = {
    allFiles: filesAt50,
    pricing: {},
    sessionLinks: new Map(),
    siblingRunGraphs: staleGraphsAt30,
    trackerSnapshot: emptyBindings,
    worktreeSpace: new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '', stderr: '' })),
    defaultWorkspacePath: ws,
    defaultHistoryDays: 14,
    indexedDays: 14,
    defaultLocale: 'en' as const,
    getRunGraph: async (id: string, confFilter: ('exact' | 'inferred' | 'unlinked')[]) =>
      buildRunGraph(snapsMap.get(id)!, filesAt50, emptyBindings, confFilter, t0 + 50_000),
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
  const directA = await executeRetroQuery({ subjectType: 'run', runId: 'run_r1d_A', locale: 'en' }, directDeps)
  const directB = await executeRetroQuery({ subjectType: 'run', runId: 'run_r1d_B', locale: 'en' }, directDeps)
  assert.equal(directA.facts.totalTokens, 1_200)
  assert.equal(directB.facts.totalTokens, 0)
  assert.equal(directA.facts.allocation?.unallocatedTokens, 3_400)
  assert.equal(directB.facts.allocation?.unallocatedTokens, 3_400)
})

test('R2 (11-A): duplicate terminal+pane Codex hit preserves non-AGY pane precedence and excludes historical Codex session', () => {
  const t0 = 1_700_875_000_000
  const runId = 'run_r2_codex_dup'
  const creatorOrcaId = 'orca_codex_creator_r2'
  const paneKey = `codex-pane-${creatorOrcaId}`
  const ws = '/workspace/r2-codex'

  const liveCodex = makeSessionFile({
    sessionId: 'codex_r2_live',
    provider: 'codex',
    orcaSessionId: creatorOrcaId,
    cwd: ws,
    startMs: t0 + 1_000,
    endMs: t0 + 4_000,
    requests: [makeReq({ id: 'r_c_live', provider: 'codex', sessionId: 'codex_r2_live', ts: t0 + 2_000, inputTokens: 1_000, outputTokens: 200 })],
  })
  const oldCodex = makeSessionFile({
    sessionId: 'codex_r2_old',
    provider: 'codex',
    orcaSessionId: creatorOrcaId,
    coordinatedRunIds: ['run_other_historical'],
    cwd: ws,
    startMs: t0 - 90_000,
    endMs: t0 - 20_000,
    requests: [
      makeReq({ id: 'r_c_old_1', provider: 'codex', sessionId: 'codex_r2_old', ts: t0 - 80_000, inputTokens: 1_000, outputTokens: 200 }),
      makeReq({ id: 'r_c_old_2', provider: 'codex', sessionId: 'codex_r2_old', ts: t0 - 30_000, inputTokens: 1_000, outputTokens: 200 }),
    ],
  })

  const snap = makeBaseRunSnapshot({
    runId,
    creatorOrcaId,
    creatorPaneKey: paneKey,
    startMs: t0,
    endMs: t0 + 60_000,
    ws,
  })
  snap.run.coordinator_handle = 'term'
  snap.workers = [
    {
      dispatchId: `ctx_${runId}_1`,
      taskId: `t_${runId}_1`,
      runId,
      projection: { provider: { id: 'pi', model: 'claude-3.7' }, workspace: { id: `repo::${ws}` } },
    },
  ]

  const tracker = new RuntimeTracker()
  tracker.recordStatusChanged({
    terminalId: 'term',
    paneKey,
    sessionId: 'codex_r2_live',
    state: 'working',
    receivedAt: t0 + 25_000,
  })
  const bindings = tracker.snapshot()

  for (const orderedFiles of [
    [liveCodex, oldCodex],
    [oldCodex, liveCodex],
  ]) {
    const graph = buildRunGraph(snap, orderedFiles, bindings, 'all', t0 + 120_000)
    assert.deepEqual(
      graph.run.coordinatorLinks?.map((c) => c.sessionId),
      ['codex_r2_live']
    )
    assert.equal(graph.run.coordinatorLink?.sessionId, 'codex_r2_live')
    assert.equal(graph.run.coordinatorLink?.linkSource, 'hook_prompt')
    assert.equal(graph.summary.tokens, 1_200)

    const resolved = resolveSessionLinks({
      snapshots: [snap],
      files: orderedFiles,
      bindings,
      orcaSourceStatus: 'available',
      checkedScope: 'all_runs',
      nowMs: t0 + 120_000,
    })
    assert.equal(resolved.links.get('codex_r2_live')?.runId, runId)
    assert.equal(resolved.links.get('codex_r2_live')?.agentRole, 'coordinator')
    assert.notEqual(resolved.links.get('codex_r2_old')?.runId, runId)
    assert.equal(
      resolved.links.get('codex_r2_old')?.runIds?.includes(runId) ?? false,
      false,
      'historical Codex session must have no history entry for this Run'
    )
  }
})

test('R3 (11-A): cold InsighterService, panel insight.runGraph during startup warmup, and stale prebuiltGraphs replay enforce sibling worker ownership', async () => {
  const baseNow = Date.now()
  const t0 = baseNow - 180_000
  const nowMs = t0 + 120_000
  const ws = '/workspace/r3-cold'
  const sharedOrcaId = 'orca_shared_r3_cold'
  const agyHash = `sha256_32:${sha32(sharedOrcaId)}`
  const runA = 'run_r3c_A'
  const runB = 'run_r3c_B'

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-r3-cold-'))
  try {
    const codexDir = path.join(tmp, 'codex')
    const piDir = path.join(tmp, 'pi')
    const agyOrcaDir = path.join(tmp, 'agy-sessions')
    const agyGemDir = path.join(tmp, 'agy-gem')
    fs.mkdirSync(codexDir, { recursive: true })
    fs.mkdirSync(piDir, { recursive: true })
    fs.mkdirSync(agyGemDir, { recursive: true })

    writeAgyTranscriptSteps(agyOrcaDir, sharedOrcaId, 'agy_r3c_first', ws, [
      { kind: 'user', ts: t0 + 1_000 },
      { kind: 'model', ts: t0 + 2_000, inputTokens: 1_000, outputTokens: 200 },
      { kind: 'user', ts: t0 + 4_000 },
    ])
    writeAgyTranscriptSteps(agyOrcaDir, sharedOrcaId, 'agy_r3c_second', ws, [
      { kind: 'user', ts: t0 + 20_000 },
      { kind: 'model', ts: t0 + 25_000, inputTokens: 1_000, outputTokens: 200 },
      { kind: 'user', ts: t0 + 40_000 },
    ])

    const makeCliRunner = (opts: { reverseRunOrder?: boolean; gateRunList?: Promise<void>; onRunList?: () => void }): OrcaCliRunner => async (args) => {
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { ok: true, result: { worktrees: [] } }
      }
      if (args[0] === 'orchestration' && args[1] === 'run-list') {
        opts.onRunList?.()
        if (opts.gateRunList) await opts.gateRunList
        const runs = [
          { id: runA, objective: 'Run A', created_at: new Date(t0).toISOString(), updated_at: new Date(t0 + 60_000).toISOString() },
          { id: runB, objective: 'Run B', created_at: new Date(t0 + 10_000).toISOString(), updated_at: new Date(t0 + 50_000).toISOString() },
        ]
        if (opts.reverseRunOrder) runs.reverse()
        return { ok: true, result: { runs, nextCursor: null } }
      }
      if (args[0] === 'orchestration' && args[1] === 'run-show') {
        const rid = args[args.indexOf('--id') + 1]
        const start = rid === runA ? t0 : t0 + 10_000
        const end = rid === runA ? t0 + 60_000 : t0 + 50_000
        return { ok: true, result: { run: { id: rid, objective: rid, created_at: new Date(start).toISOString(), updated_at: new Date(end).toISOString() } } }
      }
      if (args[0] === 'orchestration' && args[1] === 'task-list') {
        const rid = args[args.indexOf('--run') + 1]
        if (rid === runA) {
          return { ok: true, result: { tasks: [{ id: 't_r3c_a', run_id: runA, task_title: 'Worker A', status: 'completed', created_at: new Date(t0 + 5_000).toISOString(), completed_at: new Date(t0 + 55_000).toISOString() }] } }
        }
        return { ok: true, result: { tasks: [{ id: 't_r3c_b', run_id: runB, task_title: 'Worker B', status: 'completed', created_at: new Date(t0 + 15_000).toISOString(), completed_at: new Date(t0 + 45_000).toISOString() }] } }
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-list') {
        const runFlagIdx = args.indexOf('--run')
        const rid = runFlagIdx >= 0 ? args[runFlagIdx + 1] : null
        const workers = [
          { dispatchId: 'ctx_r3c_a', taskId: 't_r3c_a', runId: runA, projection: { provider: { id: 'codex', model: 'gpt-5' }, workspace: { id: `repo::${ws}` } } },
          { dispatchId: 'ctx_r3c_b', taskId: 't_r3c_b', runId: runB, projection: { provider: { id: 'agy', model: 'gemini-2.5-pro' }, workspace: { id: `repo::${ws}` } } },
        ].filter((w) => !rid || w.runId === rid)
        return { ok: true, result: { workers, page: { hasMore: false, nextCursor: null } } }
      }
      if (args[0] === 'orchestration' && args[1] === 'dispatch-show') {
        const tid = args[args.indexOf('--task') + 1]
        if (tid === 't_r3c_a') {
          return { ok: true, result: { dispatch: { id: 'ctx_r3c_a', task_id: 't_r3c_a', run_id: runA, creator_orca_session_id: sharedOrcaId, assignee_orca_session_id: 'orca_other_worker_a', dispatched_at: new Date(t0 + 5_000).toISOString(), completed_at: new Date(t0 + 55_000).toISOString() } } }
        }
        return { ok: true, result: { dispatch: { id: 'ctx_r3c_b', task_id: 't_r3c_b', run_id: runB, creator_orca_session_id: 'orca_other_creator_b', assignee_orca_session_id: sharedOrcaId, dispatched_at: new Date(t0 + 15_000).toISOString(), completed_at: new Date(t0 + 45_000).toISOString() } } }
      }
      if (args[0] === 'orchestration' && args[1] === 'gate-list') {
        return { ok: true, result: { gates: [] } }
      }
      return { ok: true, result: {} }
    }

    // 1) Cold InsighterService.getRunDetail(A) and getRunGraph(A) in both run orders
    for (const reverseRunOrder of [false, true]) {
      const svcDetail = new InsighterService({
        roots: { codexDir, piDir, agyOrcaDir, agyGeminiDir: agyGemDir },
        cli: new OrcaCliCollector(makeCliRunner({ reverseRunOrder })),
        worktreeSpace: new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '', stderr: '' })),
        pricingCatalog: new PricingCatalogManager({ diskCachePath: null }),
        defaultWorkspacePath: ws,
        globalDataDir: null,
      })
      const detailA = await svcDetail.getRunDetail({ runId: runA })
      assert.deepEqual(
        detailA.run.coordinatorLinks?.map((c) => c.sessionId),
        ['agy_r3c_first'],
        `cold getRunDetail(A) reverse=${reverseRunOrder}`
      )
      assert.equal(detailA.summary.tokens, 1_200, `cold getRunDetail(A) tokens reverse=${reverseRunOrder}`)

      const svcGraph = new InsighterService({
        roots: { codexDir, piDir, agyOrcaDir, agyGeminiDir: agyGemDir },
        cli: new OrcaCliCollector(makeCliRunner({ reverseRunOrder })),
        worktreeSpace: new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '', stderr: '' })),
        pricingCatalog: new PricingCatalogManager({ diskCachePath: null }),
        defaultWorkspacePath: ws,
        globalDataDir: null,
      })
      const graphA = (await svcGraph.getRunGraph({ runId: runA })) as RunGraphResponse
      assert.deepEqual(
        graphA.run.coordinatorLinks?.map((c) => c.sessionId),
        ['agy_r3c_first'],
        `cold getRunGraph(A) reverse=${reverseRunOrder}`
      )
      assert.equal(graphA.summary.tokens, 1_200, `cold getRunGraph(A) tokens reverse=${reverseRunOrder}`)
    }

    // 2) Panel createWorkerRuntime insight.runGraph while startup listRuns is still pending
    let releaseRunList!: () => void
    const runListGate = new Promise<void>((resolve) => {
      releaseRunList = resolve
    })
    let warmupStartedResolve!: () => void
    const warmupStarted = new Promise<void>((resolve) => {
      warmupStartedResolve = resolve
    })
    let panelRunListCalls = 0
    const mockApi = makeMockOrcaWorkerApi()
    const runtime = createWorkerRuntime(mockApi.orca, {
      roots: { codexDir, piDir, agyOrcaDir, agyGeminiDir: agyGemDir },
      dataDir: null,
      cli: new OrcaCliCollector(
        makeCliRunner({
          gateRunList: runListGate,
          onRunList: () => {
            panelRunListCalls++
            warmupStartedResolve()
          },
        })
      ),
      worktreeSpace: new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '', stderr: '' })),
      pricingCatalog: new PricingCatalogManager({ diskCachePath: null }),
      disableWatcher: true,
      disablePricingSync: true,
    })
    try {
      await warmupStarted
      const graphPromise = mockApi.request<RunGraphResponse>('insight.runGraph', { runId: runA })
      // Release startup listRuns while insight.runGraph is awaiting the shared in-flight warmup
      releaseRunList()
      const panelGraphA = await graphPromise
      assert.deepEqual(
        panelGraphA.run.coordinatorLinks?.map((c) => c.sessionId),
        ['agy_r3c_first'],
        'panel insight.runGraph must return only [first] on first call'
      )
      assert.equal(panelGraphA.summary.tokens, 1_200)
      assert.equal(panelRunListCalls, 1, 'insight.runGraph must share startup inFlight warmup without duplicate listRuns')
    } finally {
      await runtime.dispose()
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }

  // 3) Stale isolated prebuiltGraphs passed to resolveSessionLinks AND direct executeRetroQuery(B)
  const emptyBindings = makeBindings()
  const files = [
    makeSessionFile({
      sessionId: 'agy_r3p_first',
      orcaSessionId: agyHash,
      cwd: ws,
      startMs: t0 + 1_000,
      endMs: t0 + 4_000,
      requests: [makeReq({ id: 'r_r3p_1', sessionId: 'agy_r3p_first', ts: t0 + 2_000, inputTokens: 1_000, outputTokens: 200 })],
    }),
    makeSessionFile({
      sessionId: 'agy_r3p_second',
      orcaSessionId: agyHash,
      cwd: ws,
      startMs: t0 + 20_000,
      endMs: t0 + 40_000,
      requests: [makeReq({ id: 'r_r3p_2', sessionId: 'agy_r3p_second', ts: t0 + 25_000, inputTokens: 1_000, outputTokens: 200 })],
    }),
  ]
  const snapA = makeBaseRunSnapshot({ runId: runA, creatorOrcaId: sharedOrcaId, workerOrcaId: 'orca_other_a', startMs: t0, endMs: t0 + 60_000, ws })
  const snapB: RunSnapshot = {
    run: { id: runB, objective: 'Run B', created_at: t0 + 10_000, updated_at: t0 + 50_000 },
    tasks: [{ id: 't_r3p_b', run_id: runB, task_title: 'Worker B', status: 'completed', created_at: t0 + 15_000, completed_at: t0 + 45_000 }],
    workers: [
      { dispatchId: 'ctx_r3p_b', taskId: 't_r3p_b', runId: runB, projection: { provider: { id: 'agy', model: 'gemini-2.5-pro' }, workspace: { id: `repo::${ws}` } } },
    ],
    dispatchesByTask: new Map([
      ['t_r3p_b', { id: 'ctx_r3p_b', task_id: 't_r3p_b', run_id: runB, creator_orca_session_id: 'orca_other_b', assignee_orca_session_id: sharedOrcaId, dispatched_at: t0 + 15_000, completed_at: t0 + 45_000 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }

  // Build stale isolated Run A graph (contains BOTH [first, second])
  const staleIsolatedA = buildRunGraph(snapA, files, emptyBindings, 'all', nowMs)
  assert.deepEqual(staleIsolatedA.run.coordinatorLinks?.map((c) => c.sessionId), ['agy_r3p_first', 'agy_r3p_second'])
  const graphB = buildRunGraph(snapB, files, emptyBindings, 'all', nowMs)

  // 3a) resolveSessionLinks with snapshots + stale prebuiltGraphs must reject stale A and rebuild
  const resolvedWithSnaps = resolveSessionLinks({
    snapshots: [snapA, snapB],
    prebuiltGraphs: new Map([[runA, staleIsolatedA], [runB, graphB]]),
    files,
    bindings: emptyBindings,
    orcaSourceStatus: 'available',
    checkedScope: 'all_runs',
    nowMs,
  })
  assert.deepEqual(resolvedWithSnaps.graphsByRunId.get(runA)?.run.coordinatorLinks?.map((c) => c.sessionId), ['agy_r3p_first'])
  assert.equal(resolvedWithSnaps.links.get('agy_r3p_second')?.runId, runB)
  assert.equal(resolvedWithSnaps.links.get('agy_r3p_second')?.runIds?.includes(runA) ?? false, false)

  // 3b) resolveSessionLinks with stale A as snapshot-less extra prebuiltGraph must not leak A history onto second
  const resolvedExtraPrebuilt = resolveSessionLinks({
    snapshots: [snapB],
    prebuiltGraphs: new Map([[runA, staleIsolatedA]]),
    files,
    bindings: emptyBindings,
    orcaSourceStatus: 'available',
    checkedScope: 'all_runs',
    nowMs,
  })
  assert.equal(resolvedExtraPrebuilt.links.get('agy_r3p_second')?.runId, runB)
  assert.equal(resolvedExtraPrebuilt.links.get('agy_r3p_second')?.runIds?.includes(runA) ?? false, false)

  // 3c) Direct executeRetroQuery(B) and executeRetroQuery(A) with stale siblingRunGraphs
  const snapsById = new Map([[runA, snapA], [runB, snapB]])
  const staleSiblingMap = new Map<string, RunGraphResponse>([[runA, staleIsolatedA], [runB, graphB]])
  const retroReplayDeps = {
    allFiles: files,
    pricing: {},
    sessionLinks: new Map(),
    siblingRunGraphs: staleSiblingMap,
    trackerSnapshot: emptyBindings,
    worktreeSpace: new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '', stderr: '' })),
    defaultWorkspacePath: ws,
    defaultHistoryDays: 14,
    indexedDays: 14,
    defaultLocale: 'en' as const,
    getRunGraph: async (
      id: string,
      confFilter: ('exact' | 'inferred' | 'unlinked')[],
      _force: boolean,
      opts?: { externalWorkerClaimedSessionIds?: ReadonlySet<string> }
    ) =>
      buildRunGraph(snapsById.get(id)!, files, emptyBindings, confFilter, nowMs, {
        ...(opts?.externalWorkerClaimedSessionIds ? { externalWorkerClaimedSessionIds: opts.externalWorkerClaimedSessionIds } : {}),
      }),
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
  const retroBReplay = await executeRetroQuery({ subjectType: 'run', runId: runB, locale: 'en' }, retroReplayDeps)
  assert.equal(retroBReplay.facts.totalTokens, 1_200, 'B must retain second (1200 tokens)')
  assert.equal(retroBReplay.facts.allocation?.unallocatedTokens ?? 0, 0, 'B must have 0 ambiguous tokens')

  const retroAReplay = await executeRetroQuery({ subjectType: 'run', runId: runA, locale: 'en' }, retroReplayDeps)
  assert.deepEqual(retroAReplay.subject.coordinatorLinks?.map((c) => c.sessionId), ['agy_r3p_first'])
  assert.equal(retroAReplay.facts.totalTokens, 1_200, 'A must rebuild and retain only first (1200 tokens)')
  assert.equal(retroAReplay.facts.allocation?.unallocatedTokens ?? 0, 0)
})

test('R6 (11-A): completed historical task with null or absent status preserves endedAt and excludes later AGY roots and gates', async () => {
  const t0 = 1_700_890_000_000
  const nowMs = t0 + 120_000
  const creatorOrcaId = 'orca_creator_r6_legacy'
  const agyHash = `sha256_32:${sha32(creatorOrcaId)}`
  const ws = '/workspace/r6-legacy'
  const bindings = makeBindings()

  const first = makeSessionFile({
    sessionId: 'agy_r6_first',
    orcaSessionId: agyHash,
    cwd: ws,
    startMs: t0 + 1_000,
    endMs: t0 + 4_000,
    requests: [makeReq({ id: 'r_r6_1', sessionId: 'agy_r6_first', ts: t0 + 2_000, inputTokens: 1_000, outputTokens: 200 })],
  })
  const second = makeSessionFile({
    sessionId: 'agy_r6_second',
    orcaSessionId: agyHash,
    cwd: ws,
    startMs: t0 + 20_000,
    endMs: t0 + 40_000,
    requests: [makeReq({ id: 'r_r6_2', sessionId: 'agy_r6_second', ts: t0 + 25_000, inputTokens: 1_000, outputTokens: 200 })],
  })
  const later = makeSessionFile({
    sessionId: 'agy_r6_later',
    orcaSessionId: agyHash,
    cwd: ws,
    startMs: t0 + 70_000,
    endMs: t0 + 80_000,
    requests: [makeReq({ id: 'r_r6_3', sessionId: 'agy_r6_later', ts: t0 + 75_000, inputTokens: 1_000, outputTokens: 200 })],
    turns: [
      {
        turnIndex: 0,
        startedAt: t0 + 70_000,
        endedAt: t0 + 80_000,
        durationMs: 10_000,
        humanGateMs: 5_000,
        humanGateIntervals: [{ startMs: t0 + 73_000, endMs: t0 + 78_000 }],
      },
    ],
  })
  const files = [first, second, later]

  for (const statusVariant of ['null', 'omitted'] as const) {
    const runId = `run_r6_${statusVariant}`
    const task: RunSnapshot['tasks'][number] = {
      id: `t_${runId}`,
      run_id: runId,
      task_title: 'Legacy completed task',
      created_at: t0 + 5_000,
      completed_at: t0 + 55_000,
      ...(statusVariant === 'null' ? { status: null } : {}),
    }
    const snap: RunSnapshot = {
      run: { id: runId, objective: 'Legacy completed Run', created_at: t0, updated_at: t0 + 60_000 },
      tasks: [task],
      workers: [],
      dispatchesByTask: new Map([
        [
          task.id,
          {
            id: `ctx_${runId}`,
            task_id: task.id,
            run_id: runId,
            creator_orca_session_id: creatorOrcaId,
            dispatched_at: t0 + 5_000,
            completed_at: t0 + 55_000,
          },
        ],
      ]),
      workerDetailsByDispatch: new Map(),
      gates: [],
      warnings: [],
    }

    const graph = buildRunGraph(snap, files, bindings, 'all', nowMs)
    assert.equal(graph.run.endedAt, t0 + 60_000, `status=${statusVariant}: endedAt must stay +60, never +120`)
    assert.equal(graph.run.isActive, false, `status=${statusVariant}: isActive must be false`)
    assert.deepEqual(
      graph.run.coordinatorLinks?.map((c) => c.sessionId),
      ['agy_r6_first', 'agy_r6_second']
    )
    assert.equal(graph.summary.tokens, 2_400)
    assert.equal(graph.summary.waitBreakdown?.humanGateMs ?? 0, 0)

    const resolved = resolveSessionLinks({
      snapshots: [snap],
      files,
      bindings,
      orcaSourceStatus: 'available',
      checkedScope: 'all_runs',
      nowMs,
    })
    const retro = await executeRetroQuery(
      { subjectType: 'run', runId, locale: 'en' },
      {
        allFiles: files,
        pricing: {},
        sessionLinks: resolved.links,
        siblingRunGraphs: resolved.graphsByRunId,
        trackerSnapshot: bindings,
        worktreeSpace: new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '', stderr: '' })),
        defaultWorkspacePath: ws,
        defaultHistoryDays: 14,
        indexedDays: 14,
        defaultLocale: 'en',
        getRunGraph: async () => graph,
        resolveScopeMeta: () => ({
          scope: 'all',
          selectedProjectId: null,
          selectedWorkspacePath: null,
          childWorktrees: [],
          projectRootPaths: [],
          excludeRootPaths: [],
        }),
        sampleContexts: async () => [],
        shortWorkspaceLabel: (p) => p,
      }
    )
    assert.equal(retro.facts.totalTokens, 2_400, `status=${statusVariant}: retro tokens must be 2400`)
    assert.equal(retro.facts.waitBreakdown?.humanGateMs ?? 0, 0, `status=${statusVariant}: gate must be 0 ms`)
  }

  // Null status + null task.completed_at falls back to dispatch completion: open dispatch -> active; completed dispatch -> closed
  const snapOpenDispatch: RunSnapshot = {
    run: { id: 'run_r6_open_disp', objective: 'Open dispatch', created_at: t0, updated_at: t0 + 10_000 },
    tasks: [{ id: 't_open', run_id: 'run_r6_open_disp', task_title: 'Open', status: null, created_at: t0 + 5_000, completed_at: null }],
    workers: [],
    dispatchesByTask: new Map([
      ['t_open', { id: 'ctx_open', task_id: 't_open', run_id: 'run_r6_open_disp', creator_orca_session_id: creatorOrcaId, dispatched_at: t0 + 5_000, completed_at: null }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  const gOpenDisp = buildRunGraph(snapOpenDispatch, files, bindings, 'all', nowMs)
  assert.equal(gOpenDisp.run.isActive, true)
  assert.equal(gOpenDisp.run.endedAt, nowMs)

  const snapClosedDispatch: RunSnapshot = {
    run: { id: 'run_r6_closed_disp', objective: 'Closed dispatch', created_at: t0, updated_at: t0 + 60_000 },
    tasks: [{ id: 't_closed', run_id: 'run_r6_closed_disp', task_title: 'Closed', status: null, created_at: t0 + 5_000, completed_at: null }],
    workers: [],
    dispatchesByTask: new Map([
      ['t_closed', { id: 'ctx_closed', task_id: 't_closed', run_id: 'run_r6_closed_disp', creator_orca_session_id: creatorOrcaId, dispatched_at: t0 + 5_000, completed_at: t0 + 55_000 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  const gClosedDisp = buildRunGraph(snapClosedDispatch, files, bindings, 'all', nowMs)
  assert.equal(gClosedDisp.run.isActive, false)
  assert.equal(gClosedDisp.run.endedAt, t0 + 60_000)

  // Instantaneous completed [t0, t0] Run with null status + completed_at = t0 stays [t0, t0]
  const snapInstantNull: RunSnapshot = {
    run: { id: 'run_r6_instant', objective: 'Instant', created_at: t0, updated_at: t0 },
    tasks: [{ id: 't_inst_r6', run_id: 'run_r6_instant', task_title: 'Done', status: null, created_at: t0, completed_at: t0 }],
    workers: [],
    dispatchesByTask: new Map([
      ['t_inst_r6', { id: 'ctx_inst_r6', task_id: 't_inst_r6', run_id: 'run_r6_instant', creator_orca_session_id: creatorOrcaId, dispatched_at: t0, completed_at: t0 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  const gInstantNull = buildRunGraph(snapInstantNull, files, bindings, 'all', nowMs)
  assert.equal(gInstantNull.run.isActive, false)
  assert.equal(gInstantNull.run.endedAt, t0)
})
