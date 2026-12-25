import crypto from 'node:crypto'
import { assert, test } from 'orca/testing'
import {
  buildRunGraph,
  buildRunSummaries,
  buildSessionRunSummaries,
  buildSessionSubagentGraph,
  collectOrcaBoundSessionIds,
  mergeRunSummaries,
  parseDepsField,
  parseSpecMeta,
} from '../src/domain/join'
import type { ParsedSessionFile } from '../src/domain/model'
import { OrcaCliCollector } from '../src/worker/collectors/orca-cli'
import { RuntimeTracker } from '../src/worker/store/runtime-tracker'

function assertNoUndefinedValues(value: unknown, path = 'root'): void {
  if (value === undefined) {
    assert.fail(`Found undefined value at ${path}`)
  }
  if (!value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoUndefinedValues(v, `${path}[${i}]`))
    return
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    assertNoUndefinedValues(v, `${path}.${k}`)
  }
}

function makeSessionFile(overrides: Partial<ParsedSessionFile> & { sessionId: string; provider: 'codex' | 'pi' | 'agy' }): ParsedSessionFile {
  const baseTs = Date.parse('2026-12-23T05:00:00Z')
  return {
    filePath: `/tmp/${overrides.provider}-${overrides.sessionId}.jsonl`,
    provider: overrides.provider,
    mtimeMs: baseTs + 600_000,
    size: 4096,
    byteOffset: 4096,
    parseErrors: 0,
    session: {
      provider: overrides.provider,
      sessionId: overrides.sessionId,
      parentSessionId: null,
      cwd: '/workspace/demo-repo',
      branch: 'feat/demo',
      models: ['gpt-5'],
      contextWindow: 200_000,
      peakContextUsed: 50_000,
      transcriptBytes: 4096,
      artifactsBytes: 0,
      startedAt: baseTs + 60_000,
      endedAt: baseTs + 300_000,
      ...overrides.session,
    },
    requests: overrides.requests ?? [
      {
        requestId: `${overrides.provider}:${overrides.sessionId}:1`,
        provider: overrides.provider,
        sessionId: overrides.sessionId,
        timestamp: baseTs + 120_000,
        model: 'gpt-5',
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 4000,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: 15_000,
        durationKind: 'reported',
        contextUsed: 5000,
        summary: 'step',
      },
    ],
  }
}

test('RuntimeTracker preserves env keys, promotes exact hook bindings, tracks intervals, and roundtrips storage', () => {
  const tracker = new RuntimeTracker()
  const nextEnv = tracker.recordLaunch({
    agent: 'codex',
    workspaceId: 'ws_1',
    terminalId: 'term_1',
    env: { EXISTING_FLAG: 'keep-me' },
  })
  assert.equal(nextEnv.EXISTING_FLAG, 'keep-me')
  assert.ok(typeof nextEnv.INSIGHTER_TRACE_ID === 'string' && nextEnv.INSIGHTER_TRACE_ID.startsWith('ins_'))

  tracker.recordPrompt({
    agent: 'codex',
    terminalId: 'term_1',
    inputKind: 'orchestration',
    prompt: '<!-- meta: {"wave":4,"issue":1160,"role":"implementer","round":1} -->\nRun run_abc123 Task task_def456 Dispatch ctx_ghi789',
  })
  const promoted = tracker.recordStatusChanged({
    terminalId: 'term_1',
    paneKey: 'pane_1',
    state: 'working',
    receivedAt: 1000,
    sessionId: 'sess_hook_1',
  })
  assert.equal(promoted, true)
  tracker.recordStatusChanged({
    terminalId: 'term_1',
    paneKey: 'pane_1',
    state: 'waiting',
    receivedAt: 5000,
    sessionId: 'sess_hook_1',
  })
  tracker.recordStatusChanged({
    terminalId: 'term_1',
    paneKey: 'pane_1',
    state: 'done',
    receivedAt: 9000,
    sessionId: 'sess_hook_1',
  })

  const snap = tracker.snapshot()
  assert.equal(snap.dispatchToSession.get('ctx_ghi789')?.sessionId, 'sess_hook_1')
  assert.equal(snap.intervalsByTerminal.get('term_1')?.length, 2)
  assert.deepEqual(snap.intervalsByTerminal.get('term_1')?.[0], { kind: 'active', startMs: 1000, endMs: 5000 })
  assert.deepEqual(snap.intervalsByTerminal.get('term_1')?.[1], { kind: 'wait', startMs: 5000, endMs: 9000 })

  const restored = new RuntimeTracker()
  restored.importPersistedBindings(tracker.exportPersistedBindings())
  assert.equal(restored.snapshot().dispatchToSession.get('ctx_ghi789')?.sessionId, 'sess_hook_1')
})

test('OrcaCliCollector paginates worker-list via result.page.nextCursor, caches TTL, and survives failures', async () => {
  const calls: string[][] = []
  const collector = new OrcaCliCollector(async (args) => {
    calls.push(args)
    if (args[1] === 'worker-list') {
      if (!args.includes('--cursor')) {
        return {
          ok: true,
          result: {
            workers: [{ dispatchId: 'ctx_1', taskId: 'task_1', runId: 'run_1' }],
            page: { hasMore: true, nextCursor: 'cur_2' },
          },
        }
      }
      return {
        ok: true,
        result: {
          workers: [{ dispatchId: 'ctx_2', taskId: 'task_2', runId: 'run_1' }],
          page: { hasMore: false, nextCursor: null },
        },
      }
    }
    if (args[1] === 'run-show') return { ok: true, result: { run: { id: 'run_1', objective: 'Demo' } } }
    if (args[1] === 'task-list') return { ok: true, result: { tasks: [{ id: 'task_1', run_id: 'run_1', status: 'completed' }] } }
    if (args[1] === 'gate-list') return { ok: false, error: 'temporary' }
    if (args[1] === 'dispatch-show') return { ok: true, result: { dispatch: { id: 'ctx_1', task_id: 'task_1', run_id: 'run_1' } } }
    return { ok: false, error: 'unexpected' }
  })

  const w1 = await collector.listAllWorkers()
  assert.equal(w1.workers.length, 2)
  const w2 = await collector.listAllWorkers()
  assert.equal(w2.workers.length, 2)
  assert.equal(calls.filter((c) => c[1] === 'worker-list').length, 2) // cache hit on 2nd call

  const snap = await collector.getRunSnapshot('run_1')
  assert.equal(snap.dispatchesByTask.get('task_1')?.id, 'ctx_1')
  assert.ok(snap.warnings.some((w) => w.includes('gate-list')))
})

test('join builds 3-layer DAG, agy_sha256 exact match, subagent tree, anti-double-count, and strict JSON DTO', () => {
  assert.deepEqual(parseDepsField('["task_a","task_b"]'), ['task_a', 'task_b'])
  const meta = parseSpecMeta('<!-- meta: {"wave":4,"issue":1160,"round":2} -->', '[W4][#1160][Reviewer-R2] Audit')
  assert.equal(meta?.role, 'reviewer')
  assert.equal(meta?.group, 'W4')
  assert.equal(meta?.workItem, '#1160')
  assert.equal(meta?.round, 2)

  const agyOrcaId = 'orca-sess-agy-001'
  const agyHash = crypto.createHash('sha256').update(agyOrcaId).digest('hex').slice(0, 32)

  const tracker = new RuntimeTracker()
  tracker.recordPrompt({ agent: 'codex', terminalId: 't_hook', inputKind: 'orchestration', prompt: 'ctx_impl' })
  tracker.recordStatusChanged({ terminalId: 't_hook', paneKey: 'p_h', state: 'working', receivedAt: 1000, sessionId: 'sess_codex_hook' })

  const files: ParsedSessionFile[] = [
    makeSessionFile({ provider: 'codex', sessionId: 'sess_codex_hook' }),
    makeSessionFile({
      provider: 'agy',
      sessionId: 'conv_agy_root',
      session: { orcaSessionId: `sha256_32:${agyHash}`, cwd: '/workspace/demo-repo' } as ParsedSessionFile['session'],
    }),
    makeSessionFile({
      provider: 'agy',
      sessionId: 'conv_agy_child',
      session: { parentSessionId: 'conv_agy_root', orcaSessionId: `sha256_32:${agyHash}`, cwd: '/workspace/demo-repo' } as ParsedSessionFile['session'],
    }),
    makeSessionFile({ provider: 'pi', sessionId: 'sess_pi_heur' }),
  ]

  const base = '2026-12-23 05:00:00'
  const graph = buildRunGraph(
    {
      run: { id: 'run_1', objective: '[W1][#100] Demo Run', created_at: base },
      tasks: [
        { id: 'task_root', run_id: 'run_1', parent_id: null, deps: '[]', task_title: '[W1][#100][Coordinator] Root', status: 'completed', created_at: base },
        { id: 'task_impl', run_id: 'run_1', parent_id: 'task_root', deps: '[]', task_title: '[W1][#100][Implementer] Impl', status: 'completed', created_at: base },
        { id: 'task_rev', run_id: 'run_1', parent_id: 'task_root', deps: '["task_impl"]', task_title: '[W1][#100][Reviewer-R1] Rev', status: 'completed', created_at: base },
        { id: 'task_heur', run_id: 'run_1', parent_id: 'task_root', deps: '[]', task_title: 'Heuristic task', status: 'completed', created_at: base },
        { id: 'task_unlk', run_id: 'run_1', parent_id: 'task_root', deps: '[]', task_title: 'Unlinked task', status: 'completed', created_at: base },
      ],
      workers: [
        { dispatchId: 'ctx_impl', taskId: 'task_impl', runId: 'run_1', agentTerminalHandle: 't_hook', workerState: 'settled', projection: { workspace: { id: 'p::/workspace/demo-repo' }, provider: { id: 'codex' } } },
        { dispatchId: 'ctx_rev', taskId: 'task_rev', runId: 'run_1', agentTerminalHandle: 'structworker_rev', workerState: 'settled', projection: { workspace: { id: 'p::/workspace/demo-repo' }, provider: { id: 'antigravity' } } },
        { dispatchId: 'ctx_heur', taskId: 'task_heur', runId: 'run_1', agentTerminalHandle: 't_pi', workerState: 'settled', projection: { workspace: { id: 'p::/workspace/demo-repo' }, provider: { id: 'pi' } } },
        { dispatchId: 'ctx_unlk', taskId: 'task_unlk', runId: 'run_1', agentTerminalHandle: 't_none', workerState: 'settled', projection: { workspace: { id: 'p::/workspace/other-repo' } } },
      ],
      dispatchesByTask: new Map([
        ['task_impl', { id: 'ctx_impl', task_id: 'task_impl', run_id: 'run_1', dispatched_at: base }],
        ['task_rev', { id: 'ctx_rev', task_id: 'task_rev', run_id: 'run_1', assignee_orca_session_id: agyOrcaId, follow_up_of_dispatch_id: 'ctx_impl', dispatched_at: base }],
        ['task_heur', { id: 'ctx_heur', task_id: 'task_heur', run_id: 'run_1', dispatched_at: base }],
        ['task_unlk', { id: 'ctx_unlk', task_id: 'task_unlk', run_id: 'run_1', dispatched_at: base }],
      ]),
      workerDetailsByDispatch: new Map(),
      gates: [],
      warnings: [],
    },
    files,
    tracker.snapshot()
  )

  assert.equal(graph.run.source, 'orca')
  assert.equal(graph.summary.exactCount, 2) // ctx_impl (hook_prompt) + ctx_rev (agy_sha256)
  assert.equal(graph.summary.inferredCount, 1) // ctx_heur (pi workspace+window)
  assert.equal(graph.summary.unlinkedCount, 1) // ctx_unlk (different workspace)
  assert.equal(graph.summary.subagentCount, 1) // conv_agy_child nested under conv_agy_root
  assert.equal(graph.summary.followUpCount, 1)
  assert.ok(graph.edges.some((e) => e.type === 'dep' && e.from === 'task:task_impl' && e.to === 'task:task_rev'))
  assert.ok(graph.edges.some((e) => e.type === 'subagent'))

  // Root Run lane is pinned first with resolved provider, and subagent lane keeps its own tokens
  const rootLane = graph.timeline.lanes[0]
  assert.equal(rootLane.kind, 'run')
  assert.equal(rootLane.nodeId, 'run:run_1')
  assert.equal(rootLane.depth, 0)
  assert.ok(rootLane.provider, 'Expected root Run lane to resolve agent provider')
  assert.ok(graph.run.provider, 'Expected run metadata to include resolved agent provider')
  const taskRoot = graph.tree.children.find((n) => n.id === 'task:task_root')
  const taskImpl = taskRoot?.children.find((n) => n.id === 'task:task_impl')
  assert.equal(taskImpl?.provider, 'codex', 'Expected task node to inherit primary dispatch provider')
  const revLane = graph.timeline.lanes.find((l) => l.nodeId === 'disp:ctx_rev')
  const subLane = graph.timeline.lanes.find((l) => l.nodeId === 'sub:agy:conv_agy_child')
  assert.ok(revLane && subLane)
  assert.equal(revLane!.tokens, 5200)
  assert.equal(subLane!.kind, 'subagent')
  assert.equal(subLane!.depth, 1)
  assert.equal(subLane!.parentLaneId, 'disp:ctx_rev')
  assert.equal(subLane!.tokens, 5200)
  assert.ok(subLane!.segments.length > 0)

  // Cross-task follow-up reusing the same Agy session must NOT double-count tokens
  assert.equal(graph.summary.tokens, 5200 * 4) // 4 unique session files (hook, agy root, agy child, pi heur)
  assertNoUndefinedValues(graph)
  assert.ok(Buffer.byteLength(JSON.stringify(graph), 'utf8') < 1_048_576)

  // Lanes are sorted chronologically
  for (let i = 1; i < graph.timeline.lanes.length; i++) {
    assert.ok((graph.timeline.lanes[i].startedAt ?? Infinity) >= (graph.timeline.lanes[i - 1].startedAt ?? Infinity))
  }

  // RunSummary excludes run_unbound and merges projection + lineageRunWorkspaces
  const lineageMap = new Map<string, readonly string[]>([['run_1', ['/workspace/lineage-child']]])
  const summaries = buildRunSummaries(
    [
      { id: 'run_unbound', objective: 'Mail from terminals in no Run' },
      { id: 'run_1', objective: 'Demo Run' },
    ],
    [{ dispatchId: 'ctx_impl', taskId: 'task_impl', runId: 'run_1', projection: { workspace: { id: 'p::/workspace/demo-repo/' } } }],
    files,
    tracker.snapshot(),
    lineageMap
  )
  assert.equal(summaries.length, 1)
  assert.equal(summaries[0].runId, 'run_1')
  assert.equal(summaries[0].source, 'orca')
  assert.deepEqual(summaries[0].workspacePaths, ['/workspace/lineage-child', '/workspace/demo-repo'])
})

test('heuristic matching prefers root session over closer subagent session', () => {
  const baseMs = Date.parse('2026-12-24T01:00:00.000Z')
  const baseIso = '2026-12-24 01:00:00'
  const rootFile = makeSessionFile({
    provider: 'codex',
    sessionId: 'codex_root',
    session: { startedAt: baseMs + 60_000, endedAt: baseMs + 180_000, cwd: '/workspace/demo-repo' } as ParsedSessionFile['session'],
  })
  const childFile = makeSessionFile({
    provider: 'codex',
    sessionId: 'codex_sub',
    session: {
      parentSessionId: 'codex_root',
      startedAt: baseMs + 1_000,
      endedAt: baseMs + 20_000,
      cwd: '/workspace/demo-repo',
    } as ParsedSessionFile['session'],
  })
  const graph = buildRunGraph(
    {
      run: { id: 'run_heur', objective: 'Heuristic Root Preference', created_at: baseIso },
      tasks: [{ id: 'task_1', run_id: 'run_heur', parent_id: null, deps: '[]', task_title: 'Task 1', status: 'completed', created_at: baseIso }],
      workers: [{ dispatchId: 'ctx_1', taskId: 'task_1', runId: 'run_heur', projection: { workspace: { id: 'p::/workspace/demo-repo' }, provider: { id: 'codex' } } }],
      dispatchesByTask: new Map([['task_1', { id: 'ctx_1', task_id: 'task_1', run_id: 'run_heur', dispatched_at: baseIso }]]),
      workerDetailsByDispatch: new Map(),
      gates: [],
      warnings: [],
    },
    [childFile, rootFile],
    new RuntimeTracker().snapshot()
  )
  assert.equal(graph.summary.inferredCount, 1)
  assert.equal(graph.summary.subagentCount, 1)
  assert.equal(graph.tree.children[0].children[0].sessionId, 'codex_root')
  assert.equal(graph.tree.children[0].children[0].children[0].sessionId, 'codex_sub')
})

test('standalone session subagent runs merge cleanly and build multi-level timeline graphs', () => {
  const baseTs = Date.parse('2026-12-24T05:00:00.000Z')
  const makeAt = (
    provider: 'codex' | 'agy',
    sessionId: string,
    offsetMs: number,
    extra?: Partial<ParsedSessionFile['session']>
  ) =>
    makeSessionFile({
      provider,
      sessionId,
      session: {
        startedAt: baseTs + offsetMs,
        endedAt: baseTs + offsetMs + 60_000,
        cwd: '/workspace/demo-repo',
        ...extra,
      } as ParsedSessionFile['session'],
      requests: [
        {
          requestId: `${provider}:${sessionId}:1`,
          provider,
          sessionId,
          timestamp: baseTs + offsetMs + 30_000,
          model: 'gpt-5',
          inputTokens: 1000,
          outputTokens: 200,
          cacheReadTokens: 4000,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          durationMs: 15_000,
          durationKind: 'reported',
          contextUsed: 5000,
          summary: 'step',
        },
      ],
    })

  const rootA = makeAt('codex', 'root_a', 0, { title: 'Root Plan' })
  const subA1 = makeAt('codex', 'sub_a1', 10_000, { parentSessionId: 'root_a', title: 'Explorer Subagent', cwd: '/workspace/demo-child' })
  const subA2 = makeAt('codex', 'sub_a2', 20_000, { parentSessionId: 'sub_a1', cwd: '/workspace/demo-child' })
  const soloB = makeAt('codex', 'solo_b', 100_000)
  const rootOrca = makeAt('agy', 'root_orca', 50_000, { title: 'Orca Dispatched' })
  const subOrca = makeAt('agy', 'sub_orca', 55_000, { parentSessionId: 'root_orca' })

  const tracker = new RuntimeTracker()
  tracker.recordPrompt({ agent: 'agy', terminalId: 't_orca', inputKind: 'orchestration', prompt: 'ctx_o1' })
  tracker.recordStatusChanged({ terminalId: 't_orca', paneKey: 'p_o1', state: 'working', receivedAt: baseTs + 50_000, sessionId: 'root_orca' })

  const orcaBound = collectOrcaBoundSessionIds(
    [{ dispatchId: 'ctx_o1', taskId: 't_o1', runId: 'run_o1', agentTerminalHandle: 't_orca' }],
    tracker.snapshot(),
    new Map([['root_orca', { runId: 'run_o1' }]])
  )
  assert.ok(orcaBound.has('root_orca'))

  const sessionRuns = buildSessionRunSummaries([rootA, subA1, subA2, soloB, rootOrca, subOrca], {
    excludeSessionIds: orcaBound,
  })
  assert.equal(sessionRuns.length, 1)
  assert.equal(sessionRuns[0].runId, 'session:root_a')
  assert.equal(sessionRuns[0].source, 'session')
  assert.equal(sessionRuns[0].provider, 'codex')
  assert.equal(sessionRuns[0].objective, 'Root Plan')
  assert.equal(sessionRuns[0].workerCount, 3)
  assert.equal(sessionRuns[0].subagentCount, 2)
  assert.deepEqual(sessionRuns[0].workspacePaths, ['/workspace/demo-repo', '/workspace/demo-child'])
  assertNoUndefinedValues(sessionRuns)

  const merged = mergeRunSummaries(
    [
      {
        runId: 'run_tie',
        source: 'orca',
        objective: 'Orca tie',
        startedAt: sessionRuns[0].startedAt,
        endedAt: sessionRuns[0].endedAt,
        workerCount: 1,
        exactCount: 1,
        inferredCount: 0,
        unlinkedCount: 0,
        workspacePaths: ['/workspace/demo-repo'],
      },
    ],
    sessionRuns
  )
  assert.deepEqual(merged.map((r) => r.runId), ['run_tie', 'session:root_a'])

  const graph = buildSessionSubagentGraph('root_a', [rootA, subA1, subA2], tracker.snapshot(), 'all', baseTs + 200_000)
  assert.ok(graph)
  assert.equal(graph!.run.runId, 'session:root_a')
  assert.equal(graph!.run.source, 'session')
  assert.equal(graph!.run.provider, 'codex')
  assert.equal(graph!.summary.taskCount, 0)
  assert.equal(graph!.summary.subagentCount, 2)
  assert.equal(graph!.summary.tokens, 5200 * 3)
  assert.equal(graph!.timeline.lanes.length, 3)

  const lRoot = graph!.timeline.lanes.find((l) => l.nodeId === 'run:session:root_a')
  const lSub1 = graph!.timeline.lanes.find((l) => l.nodeId === 'sub:codex:sub_a1')
  const lSub2 = graph!.timeline.lanes.find((l) => l.nodeId === 'sub:codex:sub_a2')
  assert.ok(lRoot && lSub1 && lSub2)
  assert.equal(lRoot!.depth, 0)
  assert.equal(lRoot!.parentLaneId, null)
  assert.equal(lRoot!.title, 'Root Plan')
  assert.equal(lRoot!.tokens, 5200)
  assert.equal(lSub1!.depth, 1)
  assert.equal(lSub1!.parentLaneId, 'run:session:root_a')
  assert.equal(lSub1!.title, 'Explorer Subagent')
  assert.equal(lSub1!.tokens, 5200)
  assert.equal(lSub2!.depth, 2)
  assert.equal(lSub2!.parentLaneId, 'sub:codex:sub_a1')
  assert.ok(lSub2!.title.includes('子代理 · Codex (sub_a2)'))
  assert.equal(lSub2!.tokens, 5200)

  for (let i = 1; i < graph!.timeline.lanes.length; i++) {
    assert.ok((graph!.timeline.lanes[i].startedAt ?? Infinity) >= (graph!.timeline.lanes[i - 1].startedAt ?? Infinity))
  }
  assertNoUndefinedValues(graph)

  const filtered = buildSessionSubagentGraph('root_a', [rootA, subA1, subA2], tracker.snapshot(), 'unlinked', baseTs + 200_000)
  assert.ok(filtered)
  assert.equal(filtered!.timeline.lanes.length, 0)
  assert.equal(filtered!.tree.children.length, 0)

  assert.equal(buildSessionSubagentGraph('missing_id', [rootA], tracker.snapshot()), null)
})

test('buildRunGraph attaches coordinator-level native subagents under runNode and timeline lanes', () => {
  const baseMs = Date.parse('2026-12-24T05:00:00.000Z')
  const baseIso = '2026-12-24 05:00:00'
  const creatorOrcaId = 'orca_coord_session_1'
  const creatorHash = crypto.createHash('sha256').update(creatorOrcaId).digest('hex').slice(0, 32)
  const coordFile = makeSessionFile({
    provider: 'agy',
    sessionId: 'agy_coord_root',
    session: {
      orcaSessionId: `sha256_32:${creatorHash}`,
      startedAt: baseMs,
      endedAt: baseMs + 120_000,
      cwd: '/workspace/demo-repo',
    } as ParsedSessionFile['session'],
  })
  const coordSub = makeSessionFile({
    provider: 'agy',
    sessionId: 'agy_coord_sub',
    session: {
      parentSessionId: 'agy_coord_root',
      title: 'Coord Research Sub',
      startedAt: baseMs + 10_000,
      endedAt: baseMs + 60_000,
      cwd: '/workspace/demo-repo',
    } as ParsedSessionFile['session'],
  })
  const workerFile = makeSessionFile({
    provider: 'codex',
    sessionId: 'codex_worker_1',
    session: {
      startedAt: baseMs + 5_000,
      endedAt: baseMs + 90_000,
      cwd: '/workspace/demo-repo',
    } as ParsedSessionFile['session'],
  })
  const tracker = new RuntimeTracker()
  const graph = buildRunGraph(
    {
      run: { id: 'run_coord_sub', objective: 'Coordinator Subagents', created_at: baseIso, updated_at: '2026-12-24 05:02:00' },
      tasks: [{ id: 'task_w1', run_id: 'run_coord_sub', parent_id: null, deps: '[]', task_title: 'Worker Task', status: 'completed', created_at: baseIso }],
      workers: [{ dispatchId: 'ctx_w1', taskId: 'task_w1', runId: 'run_coord_sub', projection: { workspace: { id: 'p::/workspace/demo-repo' }, provider: { id: 'codex' } } }],
      dispatchesByTask: new Map([
        ['task_w1', { id: 'ctx_w1', task_id: 'task_w1', run_id: 'run_coord_sub', creator_orca_session_id: creatorOrcaId, dispatched_at: baseIso }],
      ]),
      workerDetailsByDispatch: new Map(),
      gates: [],
      warnings: [],
    },
    [coordFile, coordSub, workerFile],
    tracker.snapshot(),
    'all',
    baseMs + 200_000
  )

  assert.equal(graph.tree.sessionId, 'agy_coord_root')
  assert.equal(graph.summary.subagentCount, 1)
  assert.ok(graph.tree.children.some((c) => c.kind === 'subagent' && c.sessionId === 'agy_coord_sub'))
  const subLane = graph.timeline.lanes.find((l) => l.nodeId === 'sub:agy:agy_coord_sub')
  assert.ok(subLane, 'Expected coordinator subagent lane in timeline')
  assert.equal(subLane!.depth, 1)
  assert.equal(subLane!.parentLaneId, 'run:run_coord_sub')
  assert.equal(graph.summary.tokens, 5200 * 2) // worker + coordinator subagent (coordFile itself not double-added)
  assertNoUndefinedValues(graph)
})

test('pickPrimaryAgyFile selects time-window-overlapping conversation over older high-request conversation in same hash dir', () => {
  const baseMs = Date.parse('2026-12-24T06:00:00.000Z')
  const baseIso = '2026-12-24 06:00:00'
  const assigneeId = 'orca_shared_agy_dir'
  const hash = crypto.createHash('sha256').update(assigneeId).digest('hex').slice(0, 32)
  const manyOldReqs = Array.from({ length: 12 }, (_, i) => ({
    requestId: `agy:old_conv:${i}`,
    provider: 'agy' as const,
    sessionId: 'old_conv',
    timestamp: baseMs - 86_400_000 + i * 1000,
    model: 'gemini-test',
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    durationMs: 1000,
    durationKind: 'step_delta' as const,
    contextUsed: 100,
    summary: 'step',
  }))
  const oldConv = makeSessionFile({
    provider: 'agy',
    sessionId: 'old_conv',
    session: {
      orcaSessionId: `sha256_32:${hash}`,
      startedAt: baseMs - 86_400_000,
      endedAt: baseMs - 86_300_000,
      cwd: '/workspace/demo-repo',
    } as ParsedSessionFile['session'],
    requests: manyOldReqs,
  })
  const curConv = makeSessionFile({
    provider: 'agy',
    sessionId: 'cur_conv',
    session: {
      orcaSessionId: `sha256_32:${hash}`,
      startedAt: baseMs + 5_000,
      endedAt: baseMs + 60_000,
      cwd: '/workspace/demo-repo',
    } as ParsedSessionFile['session'],
  })
  const curSub = makeSessionFile({
    provider: 'agy',
    sessionId: 'cur_sub',
    session: {
      parentSessionId: 'cur_conv',
      startedAt: baseMs + 10_000,
      endedAt: baseMs + 40_000,
      cwd: '/workspace/demo-repo',
    } as ParsedSessionFile['session'],
  })
  const tracker = new RuntimeTracker()
  const graph = buildRunGraph(
    {
      run: { id: 'run_agy_win', objective: 'Window Match', created_at: baseIso, updated_at: '2026-12-24 06:02:00' },
      tasks: [{ id: 'task_1', run_id: 'run_agy_win', parent_id: null, deps: '[]', task_title: 'Task 1', status: 'completed', created_at: baseIso }],
      workers: [{ dispatchId: 'ctx_1', taskId: 'task_1', runId: 'run_agy_win', projection: { workspace: { id: 'p::/workspace/demo-repo' }, provider: { id: 'agy' } } }],
      dispatchesByTask: new Map([
        ['task_1', { id: 'ctx_1', task_id: 'task_1', run_id: 'run_agy_win', assignee_orca_session_id: assigneeId, dispatched_at: baseIso, completed_at: '2026-12-24 06:02:00' }],
      ]),
      workerDetailsByDispatch: new Map(),
      gates: [],
      warnings: [],
    },
    [oldConv, curConv, curSub],
    tracker.snapshot(),
    'all',
    baseMs + 200_000
  )

  const dispNode = graph.tree.children[0].children[0]
  assert.equal(dispNode.sessionId, 'cur_conv')
  assert.equal(graph.summary.subagentCount, 1)
  assert.ok(dispNode.children.some((c) => c.sessionId === 'cur_sub'))
  assertNoUndefinedValues(graph)
})

test('buildSessionRunSummaries links legacy path-shaped Pi parentSessionId values', () => {
  const baseMs = Date.parse('2026-12-24T07:00:00.000Z')
  const parent = makeSessionFile({
    provider: 'pi',
    sessionId: '01a13021-cb63-74c5-8870-f1346baab220',
    session: { startedAt: baseMs, endedAt: baseMs + 60_000, cwd: '/workspace/demo-repo' } as ParsedSessionFile['session'],
  })
  const child = makeSessionFile({
    provider: 'pi',
    sessionId: '01a13022-f64c-7791-8384-64355dcfce4e',
    session: {
      parentSessionId:
        '/Users/demo/.pi/agent/sessions/--repo--/2026-10-12T12-41-23-555Z_01a13021-cb63-74c5-8870-f1346baab220.jsonl',
      startedAt: baseMs + 10_000,
      endedAt: baseMs + 40_000,
      cwd: '/workspace/demo-repo',
    } as ParsedSessionFile['session'],
  })
  const runs = buildSessionRunSummaries([parent, child])
  assert.equal(runs.length, 1)
  assert.equal(runs[0].runId, 'session:01a13021-cb63-74c5-8870-f1346baab220')
  assert.equal(runs[0].subagentCount, 1)
})

test('buildSessionSubagentGraph propagates parent subagentRoles onto child nodes and marks parent coordinator', () => {
  const baseMs = Date.parse('2026-12-25T02:00:00.000Z')
  const parent = makeSessionFile({
    provider: 'agy',
    sessionId: 'agy_p_roles',
    session: {
      title: 'Parent Task',
      subagentRoles: { agy_c_role: 'Flow UI Auditor' },
      startedAt: baseMs,
      endedAt: baseMs + 60_000,
      cwd: '/workspace/demo-repo',
    } as ParsedSessionFile['session'],
  })
  const child = makeSessionFile({
    provider: 'agy',
    sessionId: 'agy_c_role',
    session: {
      parentSessionId: 'agy_p_roles',
      title: 'Check layout',
      startedAt: baseMs + 5_000,
      endedAt: baseMs + 30_000,
      cwd: '/workspace/demo-repo',
    } as ParsedSessionFile['session'],
  })
  const graph = buildSessionSubagentGraph('agy_p_roles', [parent, child], new RuntimeTracker().snapshot(), 'all', baseMs + 100_000)
  assert.ok(graph)
  assert.equal(graph!.tree.meta?.role, 'coordinator')
  assert.equal(graph!.tree.children[0].meta?.role, 'Flow UI Auditor')
  const subLane = graph!.timeline.lanes.find((l) => l.nodeId === 'sub:agy:agy_c_role')
  assert.equal(subLane?.meta?.role, 'Flow UI Auditor')
  assertNoUndefinedValues(graph)
})
