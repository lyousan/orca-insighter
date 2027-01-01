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
import { querySessions } from '../src/domain/requests'
import { resolveSessionLinks } from '../src/domain/session-links'
import type { ParsedSessionFile } from '../src/domain/model'
import { OrcaCliCollector } from '../src/worker/collectors/orca-cli'
import { classifyOrcaSourceStatus, RuntimeLinkResolver } from '../src/worker/link-resolver'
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
    mtimeMs: overrides.mtimeMs ?? baseTs + 600_000,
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
    ...(overrides.turns ? { turns: overrides.turns } : {}),
    ...(overrides.skillCalls ? { skillCalls: overrides.skillCalls } : {}),
    ...(overrides.mcpCalls ? { mcpCalls: overrides.mcpCalls } : {}),
    ...(overrides.flowEvents ? { flowEvents: overrides.flowEvents } : {}),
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

test('a persisted run with unchanged updated_at picks up new tasks without losing or double-counting sessions', async () => {
  const run = { id: 'run_live', updated_at: '2026-12-23T05:30:00Z' }
  const task = (id: string) => ({ id, run_id: run.id, status: 'completed' })
  let tasks = [task('archived'), task('shared')]
  let offline = false
  const calls: string[] = []
  const createCollector = () => new OrcaCliCollector(async (args) => {
    calls.push(args[1])
    if (args[1] === 'run-list') return { ok: true, result: { runs: [run] } }
    if (args[1] === 'run-show') return { ok: true, result: { run } }
    if (args[1] === 'task-list') {
      assert.deepEqual(args, ['orchestration', 'task-list', '--run', run.id, '--full'])
      if (offline) throw new Error('offline')
      return { ok: true, result: { tasks } }
    }
    if (args[1] === 'worker-list') {
      const workers = tasks.map(({ id }) => ({ dispatchId: 'ctx_' + id, taskId: id, runId: run.id, workerState: 'settled' }))
      return { ok: true, result: { workers } }
    }
    if (args[1] === 'dispatch-show') {
      const id = args[3]
      return { ok: true, result: { dispatch: {
        id: 'ctx_' + id, task_id: id, run_id: run.id, assignee_orca_session_id: id === 'follow' ? 'shared' : id,
      } } }
    }
    return { ok: true, result: {} }
  })
  const first = createCollector()
  await first.getRunSnapshot(run.id)
  const restored = createCollector()
  assert.equal(restored.importCompletedSnapshots(JSON.parse(JSON.stringify(first.exportCompletedSnapshots()))), 1)
  tasks = [task('shared'), task('follow'), task('fresh'), task('fresh')]
  calls.length = 0
  const files = ['archived', 'shared', 'fresh'].map(sessionId => makeSessionFile({ sessionId, provider: 'codex' }))
  const resolved = await new RuntimeLinkResolver(restored).resolve({ files, bindings: new RuntimeTracker().snapshot() })
  const graph = resolved.graphsByRunId.get(run.id)!
  assert.equal(graph.summary.exactCount, 4)
  assert.equal(graph.summary.tokens, 3 * 5200)
  assert.equal(resolved.links.size, 3)
  assert.equal(calls.filter(c => c === 'task-list').length, 1)
  assert.equal(calls.filter(c => c === 'dispatch-show').length, 2)
  const saved = restored.exportCompletedSnapshots()
  assert.equal(saved.entries[0].snapshot.workers.length, 4)
  assert.equal(saved.entries[0].snapshot.tasks.length, 4)
  const opts = { expectedUpdatedAt: run.updated_at }
  calls.length = 0
  await Promise.all([restored.getRunSnapshot(run.id, false, opts), restored.getRunSnapshot(run.id, false, opts)])
  assert.deepEqual(calls, ['task-list'])
  assert.equal(restored.snapshotCacheVersion, 1)
  tasks = [{ ...task('fresh'), status: 'failed' }, task('next')]
  const changed = await restored.getRunSnapshot(run.id, false, opts)
  assert.equal(changed.tasks.find(t => t.id === 'fresh')?.status, 'failed')
  assert.ok(changed.workers.some(w => w.taskId === 'next'))
  const before = restored.exportCompletedSnapshots()
  offline = true
  for (const force of [false, true]) {
    const fallback = await restored.getRunSnapshot(run.id, force, opts)
    assert.deepEqual(fallback.tasks, changed.tasks)
    assert.ok(fallback.warnings.some(w => w.includes('task-list')))
    assert.deepEqual(restored.exportCompletedSnapshots(), before)
  }
})

for (const fault of ['dispatch-show', 'worker-show', 'limit']) {
  test(`incomplete ${fault} enrichment must not persist over a usable run snapshot`, async () => {
    const run = { id: 'run_fixed', updated_at: 42 }
    const opts = { expectedUpdatedAt: 42 }
    let ids = ['a']
    let failing = false
    const dispatchCalls: string[] = []
    const collector = () => new OrcaCliCollector(async (args) => {
      const id = args[3]
      if (args[1] === 'run-show') return { ok: true, result: { run } }
      if (args[1] === 'task-list') {
        return { ok: true, result: { tasks: ids.map(id => ({ id, run_id: run.id, status: 'completed' })) } }
      }
      if (args[1] === 'worker-list') {
        const workers = fault === 'worker-show' && ids.includes('b')
          ? [{ runId: run.id, taskId: 'b', dispatchId: 'ctx_b', workerState: 'failed' }] : []
        return { ok: true, result: { workers } }
      }
      if (args[1] === 'worker-show') {
        if (failing) throw new Error('temporary')
        return { ok: true, result: { lastError: 'recovered' } }
      }
      if (args[1] === 'dispatch-show') {
        dispatchCalls.push(id)
        if (failing && fault === 'dispatch-show' && id === 'b') return { ok: false, error: 'temporary' }
        const dispatch = id === 'none' ? null : {
          id: 'ctx_' + id, task_id: id, run_id: run.id, assignee_orca_session_id: 'sess_' + id,
        }
        return { ok: true, result: { dispatch } }
      }
      return { ok: true, result: {} }
    })
    const cli = collector()
    await cli.getRunSnapshot(run.id, false, opts)
    const usable = cli.exportCompletedSnapshots()
    failing = true
    if (fault === 'limit') ids.push(...Array.from({ length: 120 }, (_, i) => 'bulk_' + i))
    ids.push('b')
    dispatchCalls.length = 0
    const partial = await cli.getRunSnapshot(run.id, false, opts)
    assert.ok(partial.tasks.some(t => t.id === 'b'))
    assert.equal(dispatchCalls.length, fault === 'limit' ? 120 : 1)
    const restored = collector()
    assert.equal(restored.importCompletedSnapshots(cli.exportCompletedSnapshots()), 1)
    failing = false
    ids = ['a', 'b', 'none']
    const recovered = await restored.getRunSnapshot(run.id, false, opts)
    assert.equal(recovered.dispatchesByTask.get('b')?.assignee_orca_session_id, 'sess_b')
    if (fault === 'worker-show') assert.equal(recovered.workerDetailsByDispatch.get('ctx_b')?.lastError, 'recovered')
    assert.deepEqual(recovered.warnings, [])
    assert.deepEqual(cli.exportCompletedSnapshots(), usable)
    assert.ok(partial.warnings.some(w => w.includes(fault === 'limit' ? '上限' : fault)))
    assert.equal(classifyOrcaSourceStatus(partial.warnings), 'partial')
    dispatchCalls.length = 0
    await restored.getRunSnapshot(run.id, false, opts)
    assert.deepEqual(dispatchCalls, [], 'a successful null dispatch is cacheable')
  })
}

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
  assert.equal(graph.summary.tokens, 5200 * 3) // worker + coordinator own + coordinator subagent (each unique session counted once)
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

test('Flow excludes completely idle inter-turn gaps, preserves genuine in-turn wait, and counts overlapping subagent work', () => {
  const baseMs = Date.parse('2026-12-25T04:00:00.000Z')
  const MIN = 60_000
  const HOUR = 3_600_000

  // Scenario 1: Two turns separated by a 60-minute completely idle human break,
  // with genuine 30s in-turn wait inside Turn 1 (LLM 30s + Tool 30s + in-turn wait 30s = 90s turn)
  // and pure active work inside Turn 2 (LLM 40s + Tool 20s = 60s turn).
  const rootBreak = makeSessionFile({
    provider: 'codex',
    sessionId: 'root_idle_break',
    session: {
      title: 'Two-turn session with 60m owner break',
      startedAt: baseMs,
      endedAt: baseMs + 90_000 + HOUR + 60_000,
      cwd: '/workspace/demo-repo',
    } as ParsedSessionFile['session'],
    requests: [
      {
        requestId: 'r1',
        provider: 'codex',
        sessionId: 'root_idle_break',
        timestamp: baseMs + 15_000,
        model: 'gpt-5',
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: 15_000,
        durationKind: 'reported',
        contextUsed: 5000,
        summary: 't1-req1',
      },
      {
        requestId: 'r2',
        provider: 'codex',
        sessionId: 'root_idle_break',
        timestamp: baseMs + 90_000,
        model: 'gpt-5',
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: 15_000,
        durationKind: 'reported',
        contextUsed: 6000,
        summary: 't1-req2',
      },
      {
        requestId: 'r3',
        provider: 'codex',
        sessionId: 'root_idle_break',
        timestamp: baseMs + 90_000 + HOUR + 40_000,
        model: 'gpt-5',
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: 40_000,
        durationKind: 'reported',
        contextUsed: 7000,
        summary: 't2-req1',
      },
    ],
    turns: [
      {
        startedAt: baseMs,
        endedAt: baseMs + 90_000,
        llmMs: 30_000,
        toolMs: 30_000,
        inTurnWaitMs: 30_000,
        models: ['gpt-5'],
      },
      {
        startedAt: baseMs + 90_000 + HOUR,
        endedAt: baseMs + 90_000 + HOUR + 60_000,
        llmMs: 40_000,
        toolMs: 20_000,
        inTurnWaitMs: 0,
        models: ['gpt-5'],
      },
    ],
  })

  // Subagent runs ONLY during Turn 1 (completely idle during the 60m owner break)
  const subDuringT1 = makeSessionFile({
    provider: 'codex',
    sessionId: 'sub_t1_only',
    session: {
      parentSessionId: 'root_idle_break',
      startedAt: baseMs + 20_000,
      endedAt: baseMs + 50_000,
      cwd: '/workspace/demo-repo',
    } as ParsedSessionFile['session'],
    requests: [
      {
        requestId: 'sr1',
        provider: 'codex',
        sessionId: 'sub_t1_only',
        timestamp: baseMs + 50_000,
        model: 'gpt-5',
        inputTokens: 500,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: 30_000,
        durationKind: 'reported',
        contextUsed: 2000,
        summary: 'sub-work',
      },
    ],
    turns: [
      {
        startedAt: baseMs + 20_000,
        endedAt: baseMs + 50_000,
        llmMs: 30_000,
        toolMs: 0,
        inTurnWaitMs: 0,
        models: ['gpt-5'],
      },
    ],
  })

  const g1 = buildSessionSubagentGraph('root_idle_break', [rootBreak, subDuringT1], new RuntimeTracker().snapshot(), 'all', baseMs + 2 * HOUR)
  assert.ok(g1)
  assert.equal(g1!.summary.idleMs, HOUR, '60-minute completely idle break must be excluded as idleMs')
  assert.equal(g1!.summary.wallMs, 150_000, 'effective wallMs = 90s (Turn 1) + 60s (Turn 2) = 150s')
  // Root active is [0..45s]+[75..90s] (60s) + Turn 2 (60s), and subagent [20..50s] adds 5s active over [45..50s]
  assert.equal(g1!.summary.activeMs, 125_000, 'run activeMs = 65s (Turn 1 union with subagent) + 60s (Turn 2) = 125s')
  assert.equal(g1!.summary.waitMs, 25_000, 'only genuine 25s non-overlapping in-turn wait counts as run waitMs')
  assert.equal(g1!.summary.rawSpanMs, 150_000 + HOUR)

  // Verify NO segment spans the 60m completely idle gap, and root own lane keeps its exact 60s+60s active / 30s wait
  const rootLane = g1!.timeline.lanes.find((l) => l.nodeId === 'run:session:root_idle_break')!
  assert.equal(rootLane.idleMs, HOUR)
  assert.equal(rootLane.activeMs, 120_000)
  assert.equal(rootLane.waitMs, 30_000)
  const gapStart = baseMs + 90_000
  const gapEnd = baseMs + 90_000 + HOUR
  assert.ok(
    !rootLane.segments.some((s) => s.startMs < gapEnd && s.endMs > gapStart),
    'no segment should span the completely idle inter-turn gap'
  )
  assert.ok(
    rootLane.segments.some((s) => s.kind === 'wait' && s.startMs >= baseMs && s.endMs <= gapStart),
    'genuine in-turn wait inside Turn 1 must still emit a wait segment'
  )
  assertNoUndefinedValues(g1)

  // Scenario 2: Overlapping subagent running while root is between turns MUST NOT be treated as idle
  const rootWithOverlap = makeSessionFile({
    provider: 'codex',
    sessionId: 'root_overlap',
    session: {
      startedAt: baseMs,
      endedAt: baseMs + 10 * MIN,
      cwd: '/workspace/demo-repo',
    } as ParsedSessionFile['session'],
    requests: [
      {
        requestId: 'ro1',
        provider: 'codex',
        sessionId: 'root_overlap',
        timestamp: baseMs + 2 * MIN,
        model: 'gpt-5',
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: 2 * MIN,
        durationKind: 'reported',
        contextUsed: 4000,
        summary: 'turn1',
      },
      {
        requestId: 'ro2',
        provider: 'codex',
        sessionId: 'root_overlap',
        timestamp: baseMs + 10 * MIN,
        model: 'gpt-5',
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: 2 * MIN,
        durationKind: 'reported',
        contextUsed: 5000,
        summary: 'turn2',
      },
    ],
    turns: [
      { startedAt: baseMs, endedAt: baseMs + 2 * MIN, llmMs: 2 * MIN, toolMs: 0, inTurnWaitMs: 0, models: ['gpt-5'] },
      { startedAt: baseMs + 8 * MIN, endedAt: baseMs + 10 * MIN, llmMs: 2 * MIN, toolMs: 0, inTurnWaitMs: 0, models: ['gpt-5'] },
    ],
  })
  // Subagent actively works from 2m..7m (5m) while root is between turns; only 7m..8m (1m) is truly idle!
  const subOverlap = makeSessionFile({
    provider: 'codex',
    sessionId: 'sub_overlap',
    session: {
      parentSessionId: 'root_overlap',
      startedAt: baseMs + 2 * MIN,
      endedAt: baseMs + 7 * MIN,
      cwd: '/workspace/demo-repo',
    } as ParsedSessionFile['session'],
    requests: [
      {
        requestId: 'so1',
        provider: 'codex',
        sessionId: 'sub_overlap',
        timestamp: baseMs + 7 * MIN,
        model: 'gpt-5',
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: 5 * MIN,
        durationKind: 'reported',
        contextUsed: 3000,
        summary: 'sub-run',
      },
    ],
    turns: [
      { startedAt: baseMs + 2 * MIN, endedAt: baseMs + 7 * MIN, llmMs: 2 * MIN, toolMs: 3 * MIN, inTurnWaitMs: 0, models: ['gpt-5'] },
    ],
  })

  const g2 = buildSessionSubagentGraph('root_overlap', [rootWithOverlap, subOverlap], new RuntimeTracker().snapshot(), 'all', baseMs + 20 * MIN)
  assert.ok(g2)
  assert.equal(g2!.summary.activeMs, 9 * MIN, '2m root T1 + 5m overlapping subagent + 2m root T2 = 9m active')
  assert.equal(g2!.summary.waitMs, 0)
  assert.equal(g2!.summary.wallMs, 9 * MIN)
  assert.equal(g2!.summary.idleMs, 1 * MIN, 'only the 7m..8m truly empty gap is idleMs')
  assertNoUndefinedValues(g2)

  // Scenario 3 (Fix #2): Pure-LLM thinking turn whose request has durationMs: null (e.g. Codex first turn)
  // must allocate full reported llmMs as active, NOT miscount it as wait.
  const pureLlmNullDur = makeSessionFile({
    provider: 'codex',
    sessionId: 'codex_pure_llm_null_dur',
    session: {
      startedAt: baseMs,
      endedAt: baseMs + 25_000,
      cwd: '/workspace/demo-repo',
    } as ParsedSessionFile['session'],
    requests: [
      {
        requestId: 'pl1',
        provider: 'codex',
        sessionId: 'codex_pure_llm_null_dur',
        timestamp: baseMs + 25_000,
        model: 'gpt-5',
        inputTokens: 1000,
        outputTokens: 300,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: null,
        durationKind: 'wall_clock',
        contextUsed: 4000,
        summary: 'first-turn-thinking',
      },
    ],
    turns: [
      { startedAt: baseMs, endedAt: baseMs + 25_000, llmMs: 25_000, toolMs: 0, inTurnWaitMs: 0, models: ['gpt-5'] },
    ],
  })
  const g3 = buildSessionSubagentGraph('codex_pure_llm_null_dur', [pureLlmNullDur], new RuntimeTracker().snapshot(), 'all', baseMs + 60_000)
  assert.ok(g3)
  assert.equal(g3!.summary.activeMs, 25_000, 'pure-LLM turn with durationMs: null must be 100% active')
  assert.equal(g3!.summary.waitMs, 0, 'pure-LLM turn with inTurnWaitMs: 0 must have 0 waitMs')
  assert.equal(g3!.summary.wallMs, 25_000)
  assertNoUndefinedValues(g3)

  // Scenario 4 (Fix #3): Shared follow-up dispatch must NOT double-count RuntimeTracker intervals
  const trackerShared = new RuntimeTracker()
  trackerShared.recordPrompt({ agent: 'codex', terminalId: 't_shared', inputKind: 'orchestration', prompt: 'ctx_fu_1' })
  trackerShared.recordStatusChanged({ terminalId: 't_shared', paneKey: 'p_s', state: 'working', receivedAt: baseMs, sessionId: 'sess_shared_rt' })
  trackerShared.recordStatusChanged({ terminalId: 't_shared', paneKey: 'p_s', state: 'waiting', receivedAt: baseMs + 20_000, sessionId: 'sess_shared_rt' })
  trackerShared.recordStatusChanged({ terminalId: 't_shared', paneKey: 'p_s', state: 'done', receivedAt: baseMs + 80_000, sessionId: 'sess_shared_rt' })

  const sharedFile = makeSessionFile({
    provider: 'codex',
    sessionId: 'sess_shared_rt',
    session: { startedAt: baseMs, endedAt: baseMs + 20_000, cwd: '/workspace/demo-repo' } as ParsedSessionFile['session'],
    requests: [
      {
        requestId: 'sh1',
        provider: 'codex',
        sessionId: 'sess_shared_rt',
        timestamp: baseMs + 20_000,
        model: 'gpt-5',
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: 20_000,
        durationKind: 'reported',
        contextUsed: 4000,
        summary: 'step',
      },
    ],
    turns: [{ startedAt: baseMs, endedAt: baseMs + 20_000, llmMs: 20_000, toolMs: 0, inTurnWaitMs: 0, models: ['gpt-5'] }],
  })
  const isoBase = new Date(baseMs).toISOString()
  const isoEnd = new Date(baseMs + 80_000).toISOString()
  const g4 = buildRunGraph(
    {
      run: { id: 'run_shared_rt', objective: 'Shared follow-up RT test', created_at: isoBase, updated_at: isoEnd },
      tasks: [
        { id: 't1', run_id: 'run_shared_rt', parent_id: null, deps: '[]', task_title: 'T1', status: 'completed', created_at: isoBase, completed_at: isoEnd },
        { id: 't2', run_id: 'run_shared_rt', parent_id: null, deps: '[]', task_title: 'T2 Follow-up', status: 'completed', created_at: isoBase, completed_at: isoEnd },
      ],
      workers: [
        { dispatchId: 'ctx_fu_1', taskId: 't1', runId: 'run_shared_rt', agentTerminalHandle: 't_shared', workerState: 'settled', projection: { workspace: { id: 'p::/workspace/demo-repo' }, provider: { id: 'codex' } } },
        { dispatchId: 'ctx_fu_2', taskId: 't2', runId: 'run_shared_rt', agentTerminalHandle: 't_shared', workerState: 'settled', projection: { workspace: { id: 'p::/workspace/demo-repo' }, provider: { id: 'codex' } } },
      ],
      dispatchesByTask: new Map([
        ['t1', { id: 'ctx_fu_1', task_id: 't1', run_id: 'run_shared_rt', dispatched_at: isoBase, completed_at: isoEnd }],
        ['t2', { id: 'ctx_fu_2', task_id: 't2', run_id: 'run_shared_rt', follow_up_of_dispatch_id: 'ctx_fu_1', dispatched_at: isoBase, completed_at: isoEnd }],
      ]),
      workerDetailsByDispatch: new Map(),
      gates: [],
      warnings: [],
    },
    [sharedFile],
    trackerShared.snapshot(),
    'all',
    baseMs + 100_000
  )
  const fuLane = g4.timeline.lanes.find((l) => l.nodeId === 'disp:ctx_fu_2')
  assert.ok(fuLane, 'expected shared follow-up lane')
  assert.equal(fuLane!.segments.length, 0, 'shared follow-up dispatch must not copy RuntimeTracker segments')
  assert.equal(fuLane!.waitMs, 0, 'shared follow-up dispatch must not pollute waitMs from RuntimeTracker')
  assert.equal(g4.summary.waitMs, 0, 'run waitMs must not be polluted by shared follow-up RuntimeTracker waiting interval')
  assertNoUndefinedValues(g4)
})

test('Branch Graph computes liveState, currentAction, liveSummary, directed handoff/message edges, and flowEvents', () => {
  const now = Date.parse('2026-12-25T12:00:00.000Z')

  const coord = makeSessionFile({
    provider: 'agy',
    sessionId: 'swarm_coord',
    mtimeMs: now - 30_000,
    session: {
      title: 'Swarm Coordinator',
      agentRole: 'coordinator',
      startedAt: now - 600_000,
      endedAt: now - 30_000,
      cwd: '/workspace/demo-repo',
      isParked: true,
      hasOpenTurn: false,
      lastToolName: 'swarm_wait',
      subagentRoles: {
        swarm_backend: 'server-core',
        swarm_ui: 'standalone-ui',
        swarm_ver: 'verifier',
        swarm_err: 'flaky-check',
      },
    } as ParsedSessionFile['session'],
    flowEvents: [
      { ts: now - 500_000, targetName: 'server-core', kind: 'spawn', summary: 'Own backend changes' },
      { ts: now - 490_000, targetName: 'standalone-ui', kind: 'handoff', summary: 'Build UI cards' },
    ],
  })

  const backend = makeSessionFile({
    provider: 'agy',
    sessionId: 'swarm_backend',
    mtimeMs: now - 10_000,
    session: {
      parentSessionId: 'swarm_coord',
      title: 'Backend Worker',
      agentRole: 'server-core',
      startedAt: now - 500_000,
      endedAt: now - 10_000,
      cwd: '/workspace/demo-repo',
      isParked: false,
      hasOpenTurn: true,
      lastToolName: 'run_command',
    } as ParsedSessionFile['session'],
    flowEvents: [
      { ts: now - 300_000, targetName: 'standalone-ui', kind: 'message', summary: 'Confirmed RelationEdge uses type' },
      { ts: now - 120_000, targetName: 'verifier', kind: 'handoff', isDone: true, summary: '[done] Backend tests green' },
      { ts: now - 20_000, targetName: 'verifier', kind: 'handoff', isDone: true, summary: '[done] Re-verified after fix' },
    ],
  })

  const ui = makeSessionFile({
    provider: 'agy',
    sessionId: 'swarm_ui',
    mtimeMs: now - 40_000,
    session: {
      parentSessionId: 'swarm_coord',
      title: 'UI Worker',
      agentRole: 'standalone-ui',
      startedAt: now - 490_000,
      endedAt: now - 40_000,
      cwd: '/workspace/demo-repo',
      isParked: false,
      hasOpenTurn: false,
      lastToolName: 'edit_file',
    } as ParsedSessionFile['session'],
    flowEvents: [
      { ts: now - 45_000, targetName: 'verifier', kind: 'handoff', isDone: true, summary: '[done] UI panel ready' },
    ],
  })

  const verifier = makeSessionFile({
    provider: 'agy',
    sessionId: 'swarm_ver',
    mtimeMs: now - 15_000,
    session: {
      parentSessionId: 'swarm_coord',
      title: 'Verifier',
      agentRole: 'verifier',
      startedAt: now - 150_000,
      endedAt: now - 15_000,
      cwd: '/workspace/demo-repo',
      isParked: false,
      hasOpenTurn: false,
      lastToolName: 'read_board',
    } as ParsedSessionFile['session'],
  })

  const errWorker = makeSessionFile({
    provider: 'agy',
    sessionId: 'swarm_err',
    mtimeMs: now - 500_000,
    session: {
      parentSessionId: 'swarm_coord',
      title: 'Err Worker',
      agentRole: 'flaky-check',
      lastStatus: 'error',
      startedAt: now - 550_000,
      endedAt: now - 500_000,
      cwd: '/workspace/demo-repo',
    } as ParsedSessionFile['session'],
  })

  const tracker = new RuntimeTracker()
  tracker.recordStatusChanged({ paneKey: 'p_ver', state: 'waiting', receivedAt: now - 5_000, sessionId: 'swarm_ver' })

  const graph = buildSessionSubagentGraph(
    'swarm_coord',
    [coord, backend, ui, verifier, errWorker],
    tracker.snapshot(),
    'all',
    now
  )
  assert.ok(graph)

  // Live states on tree nodes
  assert.equal(graph!.tree.liveState, 'parked')
  assert.equal(graph!.tree.currentAction, 'Waiting on board')
  const bySid = new Map(graph!.tree.children.map((c) => [c.sessionId, c]))
  assert.equal(bySid.get('swarm_backend')?.liveState, 'working')
  assert.equal(bySid.get('swarm_backend')?.currentAction, 'Running command')
  assert.equal(bySid.get('swarm_ui')?.liveState, 'done')
  assert.equal(bySid.get('swarm_ver')?.liveState, 'waiting')
  assert.equal(bySid.get('swarm_err')?.liveState, 'error')

  // Live summary across the 5 agent nodes
  assert.deepEqual(graph!.liveSummary, {
    working: 1,
    waiting: 1,
    parked: 1,
    done: 1,
    error: 1,
  })

  // Aggregated directed handoff/message edges
  const backendToVer = graph!.edges.find(
    (e) => e.from === 'sub:agy:swarm_backend' && e.to === 'sub:agy:swarm_ver' && e.type === 'handoff'
  )
  assert.ok(backendToVer, 'expected aggregated server-core -> verifier handoff edge')
  assert.equal(backendToVer!.count, 2)
  assert.equal(backendToVer!.latestAt, now - 20_000)
  assert.ok(backendToVer!.latestSummary?.includes('Re-verified'))
  assert.equal(backendToVer!.active, true)

  const backendToUi = graph!.edges.find(
    (e) => e.from === 'sub:agy:swarm_backend' && e.to === 'sub:agy:swarm_ui' && e.type === 'message'
  )
  assert.ok(backendToUi, 'expected server-core -> standalone-ui message edge')
  assert.equal(backendToUi!.count, 1)

  // Chronological flowEvents
  assert.ok(Array.isArray(graph!.flowEvents))
  assert.equal(graph!.flowEvents!.length, 6)
  for (let i = 1; i < graph!.flowEvents!.length; i++) {
    assert.ok(graph!.flowEvents![i].ts >= graph!.flowEvents![i - 1].ts)
  }
  assert.equal(graph!.flowEvents![graph!.flowEvents!.length - 1].isDone, true)
  assertNoUndefinedValues(graph)
})

test('cross-provider Codex coordinator + 3 Agy implementers preserves coordinator, implementer roles, summaries, and excludes bound sessions', () => {
  const baseMs = Date.parse('2026-12-28T06:09:47.000Z')
  const baseIso = '2026-12-28T06:09:47Z'
  const coordOrcaId = 'a0017e2f-1d6b-4b6b-8515-43c662b0590a'
  const agy1OrcaId = 'ccc382ff-f767-4114-8b75-e0dda96000ee'
  const agy2OrcaId = 'f64fb331-586f-46bd-b47e-19d61b3482a1'
  const agy3OrcaId = '28362ced-efa5-459d-97b1-b2144ec64e46'
  const h1 = crypto.createHash('sha256').update(agy1OrcaId).digest('hex').slice(0, 32)
  const h2 = crypto.createHash('sha256').update(agy2OrcaId).digest('hex').slice(0, 32)
  const h3 = crypto.createHash('sha256').update(agy3OrcaId).digest('hex').slice(0, 32)

  const coordFile = makeSessionFile({
    provider: 'codex',
    sessionId: '01a2bacb-b6c0-7ae1-9de9-d65fa5faa40c',
    session: {
      title: '$jsk-spec 按照jsk的方式调整issue#1238',
      cwd: '/workspace/bodapi/test-production-seo',
      startedAt: baseMs - 60_000,
      endedAt: baseMs + 1_200_000,
      coordinatedRunIds: ['run_27e86c4ba492'],
    } as ParsedSessionFile['session'],
  })
  const agy1File = makeSessionFile({
    provider: 'agy',
    sessionId: 'd9bda00b-965d-4420-8de9-8ab659a7fb7e',
    session: {
      title: 'Initialize Orca worker task_c3a63e4f630c',
      orcaSessionId: `sha256_32:${h1}`,
      cwd: '/workspace/bodapi/w1-1239-echo',
      agentRole: 'coordinator', // stamped by agy parser when invoking internal subagents
      startedAt: baseMs + 190_000,
      endedAt: baseMs + 1_100_000,
    } as ParsedSessionFile['session'],
    flowEvents: [
      { ts: baseMs + 500_000, targetSessionId: 'sub_aud_1', kind: 'spawn', summary: 'Audit public surface' },
    ],
  })
  const subAud1 = makeSessionFile({
    provider: 'agy',
    sessionId: 'sub_aud_1',
    session: {
      parentSessionId: 'd9bda00b-965d-4420-8de9-8ab659a7fb7e',
      title: 'Audit public surface',
      agentRole: 'Public Surface Auditor',
      cwd: '/workspace/bodapi/w1-1239-echo',
      startedAt: baseMs + 300_000,
      endedAt: baseMs + 600_000,
    } as ParsedSessionFile['session'],
    flowEvents: [
      { ts: baseMs + 580_000, targetSessionId: 'd9bda00b-965d-4420-8de9-8ab659a7fb7e', kind: 'message', summary: 'Audit done' },
    ],
  })
  const subAud2 = makeSessionFile({
    provider: 'agy',
    sessionId: 'sub_aud_2',
    session: {
      parentSessionId: 'd9bda00b-965d-4420-8de9-8ab659a7fb7e',
      title: 'Audit admin surface',
      agentRole: 'Admin Surface Auditor',
      cwd: '/workspace/bodapi/w1-1239-echo',
      startedAt: baseMs + 310_000,
      endedAt: baseMs + 620_000,
    } as ParsedSessionFile['session'],
  })
  const agy2File = makeSessionFile({
    provider: 'agy',
    sessionId: 'da7a4cdb-e438-45ee-b1bb-469a01a3a5cf',
    session: {
      title: 'Initialize Orca dispatched worker session',
      orcaSessionId: `sha256_32:${h2}`,
      cwd: '/workspace/bodapi/w1-1240-entitlements',
      startedAt: baseMs + 210_000,
      endedAt: baseMs + 1_150_000,
    } as ParsedSessionFile['session'],
  })
  const agy3File = makeSessionFile({
    provider: 'agy',
    sessionId: '6e512c69-3f91-4e6f-9f4b-80e863c7fa04',
    session: {
      title: 'Initialize Orca dispatched worker session',
      orcaSessionId: `sha256_32:${h3}`,
      cwd: '/workspace/bodapi/w1-1241-site-url',
      startedAt: baseMs + 300_000,
      endedAt: baseMs + 1_000_000,
    } as ParsedSessionFile['session'],
  })

  const allFiles = [coordFile, agy1File, subAud1, subAud2, agy2File, agy3File]
  const rawWorkers = [
    {
      dispatchId: 'ctx_8994f0be049f',
      taskId: 'task_c3a63e4f630c',
      runId: 'run_27e86c4ba492',
      workerState: 'ready',
      dispatchStatus: 'dispatched',
      resource: { endpointIncarnation: `structured:${agy1OrcaId}` },
      projection: {
        provider: { id: 'antigravity', model: 'gemini-4-neon' },
        workspace: { id: 'repo::/workspace/bodapi/w1-1239-echo' },
        liveness: { verdict: 'live', observedAt: baseMs + 1_120_000 },
        evidence: { durable: true, liveStatus: 'fresh', lastObservedAt: baseMs + 1_180_000 },
      },
    },
    {
      dispatchId: 'ctx_4f9fe8d30bc9',
      taskId: 'task_4d453b676bf6',
      runId: 'run_27e86c4ba492',
      workerState: 'ready',
      dispatchStatus: 'dispatched',
      resource: { endpointIncarnation: `structured:${agy2OrcaId}` },
      projection: {
        provider: { id: 'antigravity', model: 'gemini-4-neon' },
        workspace: { id: 'repo::/workspace/bodapi/w1-1240-entitlements' },
      },
    },
    {
      dispatchId: 'ctx_537549050913',
      taskId: 'task_89705d448038',
      runId: 'run_27e86c4ba492',
      workerState: 'succeeded',
      dispatchStatus: 'dispatched',
      resource: { endpointIncarnation: `structured:${agy3OrcaId}` },
      projection: {
        provider: { id: 'antigravity', model: 'gemini-4-neon' },
        workspace: { id: 'repo::/workspace/bodapi/w1-1241-site-url' },
      },
    },
  ]

  const snap = {
    run: {
      id: 'run_27e86c4ba492',
      objective: 'bodapi #1238 Wave 1',
      coordinator_handle: null,
      created_at: baseIso,
      updated_at: baseIso, // frozen at creation time just like Orca does
    },
    tasks: [
      { id: 'task_c3a63e4f630c', run_id: 'run_27e86c4ba492', task_title: 'jsk t01 · Implementer · #1239', status: 'dispatched', created_at: baseIso },
      { id: 'task_4d453b676bf6', run_id: 'run_27e86c4ba492', task_title: 'jsk t02 · Implementer · #1240', status: 'dispatched', created_at: baseIso },
      { id: 'task_89705d448038', run_id: 'run_27e86c4ba492', task_title: 'jsk t03 · Implementer · #1241', status: 'completed', created_at: baseIso },
    ],
    workers: rawWorkers,
    dispatchesByTask: new Map([
      ['task_c3a63e4f630c', { id: 'ctx_8994f0be049f', task_id: 'task_c3a63e4f630c', run_id: 'run_27e86c4ba492', creator_orca_session_id: coordOrcaId, assignee_orca_session_id: agy1OrcaId, dispatched_at: baseIso }],
      ['task_4d453b676bf6', { id: 'ctx_4f9fe8d30bc9', task_id: 'task_4d453b676bf6', run_id: 'run_27e86c4ba492', creator_orca_session_id: coordOrcaId, assignee_orca_session_id: agy2OrcaId, dispatched_at: baseIso }],
      ['task_89705d448038', { id: 'ctx_537549050913', task_id: 'task_89705d448038', run_id: 'run_27e86c4ba492', creator_orca_session_id: coordOrcaId, assignee_orca_session_id: agy3OrcaId, dispatched_at: baseIso }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
    creatorsByOrcaSessionId: new Map([
      [
        coordOrcaId,
        {
          orcaSessionId: coordOrcaId,
          agent: 'codex',
          worktreeId: 'repo::/workspace/bodapi/test-production-seo',
          paneKey: `structured-agent-session-${coordOrcaId}:pane-1`,
          title: '$jsk-spec 按照jsk的方式调整issue#1238',
          updatedAt: baseMs + 1_200_000,
          state: 'done',
        },
      ],
    ]),
  }

  const emptyBindings = new RuntimeTracker().snapshot()

  // 1. Cold-start exclusion: neither dispatched Agy worker nor coordinated Codex session may leak as standalone session run
  const bound = collectOrcaBoundSessionIds(rawWorkers, emptyBindings, undefined, {
    files: allFiles,
    runIds: new Set(['run_27e86c4ba492']),
  })
  assert.equal(bound.has('d9bda00b-965d-4420-8de9-8ab659a7fb7e'), true)
  assert.equal(bound.has('da7a4cdb-e438-45ee-b1bb-469a01a3a5cf'), true)
  assert.equal(bound.has('6e512c69-3f91-4e6f-9f4b-80e863c7fa04'), true)
  assert.equal(bound.has('01a2bacb-b6c0-7ae1-9de9-d65fa5faa40c'), true)
  const leakedSessionRuns = buildSessionRunSummaries(allFiles, { excludeSessionIds: bound })
  assert.equal(leakedSessionRuns.length, 0)

  // 2. buildRunSummaries resolves exactCount=3, coordinator workspace, provider=codex, and active endedAt
  const summaries = buildRunSummaries([snap.run], rawWorkers, allFiles, emptyBindings)
  assert.equal(summaries.length, 1)
  assert.equal(summaries[0].exactCount, 3)
  assert.equal(summaries[0].provider, 'codex')
  assert.ok((summaries[0].endedAt ?? 0) > (summaries[0].startedAt ?? 0))
  assert.ok(summaries[0].workspacePaths.includes('/workspace/bodapi/test-production-seo'))

  // 3. buildRunGraph binds Codex coordinator exact via coordinatedRunIds and keeps Agy dispatch role='implementer'
  const graph = buildRunGraph(snap, allFiles, emptyBindings, 'all', baseMs + 1_300_000)
  assert.equal(graph.run.provider, 'codex')
  assert.equal(graph.run.coordinatorLink?.status, 'bound_exact')
  assert.equal(graph.run.coordinatorLink?.sessionId, '01a2bacb-b6c0-7ae1-9de9-d65fa5faa40c')
  assert.equal(graph.tree.sessionId, '01a2bacb-b6c0-7ae1-9de9-d65fa5faa40c')
  assert.equal(graph.tree.provider, 'codex')
  assert.equal(graph.tree.workspacePath, '/workspace/bodapi/test-production-seo')
  assert.equal(graph.tree.meta?.role, 'coordinator')

  const dispNodes = graph.tree.children.flatMap((t) => (t.kind === 'task' ? t.children : []))
  assert.equal(dispNodes.length, 3)
  for (const d of dispNodes) {
    assert.equal(d.meta?.role, 'implementer', `Expected dispatch ${d.id} to retain role=implementer`)
  }
  const audFlow = graph.flowEvents?.find((e) => e.fromNodeId === 'sub:agy:sub_aud_1')
  assert.ok(audFlow)
  assert.equal(audFlow!.toLabel, 'implementer')
  assertNoUndefinedValues(graph)

  // 4. resolveSessionLinks + querySessions propagate resolved roles
  const resolved = resolveSessionLinks({
    snapshots: [snap],
    files: allFiles,
    bindings: emptyBindings,
    orcaSourceStatus: 'available',
    checkedScope: 'all_runs',
    nowMs: baseMs + 1_300_000,
  })
  const sessions = querySessions(
    allFiles,
    { scope: 'all', limit: 20 },
    {
      historyDays: 14,
      activeWorkspacePath: null,
      selectedWorkspacePath: null,
      projectRootPaths: [],
      childWorktreePaths: [],
      sessionLinks: resolved.links,
      nowMs: baseMs + 1_300_000,
    }
  )
  const roleBySid = new Map(sessions.items.map((s) => [s.sessionId, s.agentRole]))
  assert.equal(roleBySid.get('01a2bacb-b6c0-7ae1-9de9-d65fa5faa40c'), 'coordinator')
  assert.equal(roleBySid.get('d9bda00b-965d-4420-8de9-8ab659a7fb7e'), 'implementer')
  assert.equal(roleBySid.get('da7a4cdb-e438-45ee-b1bb-469a01a3a5cf'), 'implementer')
  assert.equal(roleBySid.get('6e512c69-3f91-4e6f-9f4b-80e863c7fa04'), 'implementer')
})

test('buildRunGraph resolves creator coordinator via pane hook, metadata fallback, and keeps codex provider when file missing', () => {
  const baseMs = Date.parse('2026-12-28T06:09:47.000Z')
  const baseIso = '2026-12-28T06:09:47Z'
  const coordOrcaId = 'orca_coord_meta_1'
  const paneKey = `structured-agent-session-${coordOrcaId}:pane-meta`
  const coordNoCmdFile = makeSessionFile({
    provider: 'codex',
    sessionId: 'codex_meta_match_1',
    session: {
      title: '$jsk-spec 调整issue#1238 的完整标题很长很长',
      cwd: '/workspace/bodapi/coord-ws',
      startedAt: baseMs - 30_000,
      endedAt: baseMs + 90_000,
    } as ParsedSessionFile['session'],
  })
  const agyWorker = makeSessionFile({
    provider: 'agy',
    sessionId: 'agy_w_only',
    session: { cwd: '/workspace/bodapi/worker-ws', startedAt: baseMs, endedAt: baseMs + 60_000 } as ParsedSessionFile['session'],
  })
  const creatorInfo = {
    orcaSessionId: coordOrcaId,
    agent: 'codex',
    worktreeId: 'repo::/workspace/bodapi/coord-ws',
    paneKey,
    title: '$jsk-spec 调整issue#1238…',
    updatedAt: baseMs + 95_000,
    state: 'done',
  }
  const baseSnap = {
    run: { id: 'run_meta', objective: 'Meta Coord', created_at: baseIso, updated_at: baseIso },
    tasks: [{ id: 't1', run_id: 'run_meta', task_title: '[Implementer] W1', status: 'completed', created_at: baseIso }],
    workers: [{ dispatchId: 'ctx_1', taskId: 't1', runId: 'run_meta', projection: { provider: { id: 'antigravity' }, workspace: { id: 'repo::/workspace/bodapi/worker-ws' } } }],
    dispatchesByTask: new Map([
      ['t1', { id: 'ctx_1', task_id: 't1', run_id: 'run_meta', creator_orca_session_id: coordOrcaId, dispatched_at: baseIso }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
    creatorsByOrcaSessionId: new Map([[coordOrcaId, creatorInfo]]),
  }

  // Case A: paneKey hook binding resolves exact
  const tracker = new RuntimeTracker()
  tracker.recordStatusChanged({ paneKey, state: 'working', receivedAt: baseMs, sessionId: 'codex_meta_match_1' })
  const gPane = buildRunGraph(baseSnap, [coordNoCmdFile, agyWorker], tracker.snapshot(), 'all', baseMs + 120_000)
  assert.equal(gPane.run.coordinatorLink?.status, 'bound_exact')
  assert.equal(gPane.run.coordinatorLink?.sessionId, 'codex_meta_match_1')
  assert.equal(gPane.run.provider, 'codex')

  // Case B: No hook and no coordinatedRunIds -> metadata fallback resolves inferred
  const gMeta = buildRunGraph(baseSnap, [coordNoCmdFile, agyWorker], new RuntimeTracker().snapshot(), 'all', baseMs + 120_000)
  assert.equal(gMeta.run.coordinatorLink?.confidence, 'inferred')
  assert.equal(gMeta.run.coordinatorLink?.sessionId, 'codex_meta_match_1')
  assert.equal(gMeta.run.provider, 'codex')

  // Case C: Coordinator transcript missing -> still reports provider=codex from creatorAgent.agent (not agy)
  const gMissing = buildRunGraph(baseSnap, [agyWorker], new RuntimeTracker().snapshot(), 'all', baseMs + 120_000)
  assert.equal(gMissing.run.coordinatorLink?.status, 'missing')
  assert.equal(gMissing.run.coordinatorLink?.sessionId, null)
  assert.equal(gMissing.run.provider, 'codex')
  assert.equal(gMissing.tree.workspacePath, '/workspace/bodapi/coord-ws')
})

test('OrcaCliCollector.getRunSnapshot enriches creatorsByOrcaSessionId via cached agent show and ignores failures silently', async () => {
  const calls: string[][] = []
  const collector = new OrcaCliCollector(async (args) => {
    calls.push(args)
    if (args[0] === 'orchestration' && args[1] === 'run-show') {
      return { ok: true, result: { run: { id: 'run_c1', objective: 'Obj' } } }
    }
    if (args[0] === 'orchestration' && args[1] === 'task-list') {
      return { ok: true, result: { tasks: [{ id: 't1', run_id: 'run_c1' }, { id: 't2', run_id: 'run_c1' }] } }
    }
    if (args[0] === 'orchestration' && args[1] === 'gate-list') {
      return { ok: true, result: { gates: [] } }
    }
    if (args[0] === 'orchestration' && args[1] === 'worker-list') {
      return { ok: true, result: { workers: [], page: { hasMore: false } } }
    }
    if (args[0] === 'orchestration' && args[1] === 'dispatch-show') {
      const taskId = args[3]
      return {
        ok: true,
        result: {
          dispatch: {
            id: taskId === 't1' ? 'ctx_1' : 'ctx_2',
            task_id: taskId,
            run_id: 'run_c1',
            creator_orca_session_id: taskId === 't1' ? 'creator_ok' : 'creator_missing',
            assignee_orca_session_id: taskId === 't1' ? 'assignee_1' : 'assignee_2',
          },
        },
      }
    }
    if (args[0] === 'agent' && args[1] === 'show') {
      if (args[2] === 'creator_ok') {
        return {
          ok: true,
          result: {
            orcaSessionId: 'creator_ok',
            places: [
              {
                agent: 'codex',
                worktreeId: 'repo::/workspace/coord',
                paneKey: 'structured-agent-session-creator_ok:p1',
                title: 'Coord Title',
                updatedAt: 1798439975326,
                state: 'done',
              },
            ],
          },
        }
      }
      return { ok: false, error: 'not found' }
    }
    if (args[0] === 'orchestration' && args[1] === 'inbox') {
      return { ok: true, result: { messages: [] } }
    }
    return { ok: false, error: 'unexpected' }
  })

  const snap = await collector.getRunSnapshot('run_c1')
  assert.deepEqual(snap.warnings, [])
  assert.equal(snap.creatorsByOrcaSessionId?.get('creator_ok')?.agent, 'codex')
  assert.equal(snap.creatorsByOrcaSessionId?.get('creator_ok')?.worktreeId, 'repo::/workspace/coord')
  assert.equal(snap.creatorsByOrcaSessionId?.has('creator_missing'), false)

  // Calling getAgentInfo again hits cache
  const cached = await collector.getAgentInfo('creator_ok')
  assert.equal(cached?.agent, 'codex')
  assert.equal(calls.filter((c) => c[0] === 'agent' && c[2] === 'creator_ok').length, 1)
})

test('OrcaCliCollector.getRunSnapshot queries worker-list with --run to avoid bound-run truncation', async () => {
  const collector = new OrcaCliCollector(async (args) => {
    if (args[0] === 'orchestration' && args[1] === 'run-show') {
      return { ok: true, result: { run: { id: 'run_target', objective: 'Target' } } }
    }
    if (args[0] === 'orchestration' && args[1] === 'task-list') {
      return { ok: true, result: { tasks: [{ id: 'task_t1', run_id: 'run_target', status: 'completed' }] } }
    }
    if (args[0] === 'orchestration' && args[1] === 'gate-list') {
      return { ok: true, result: { gates: [] } }
    }
    if (args[0] === 'orchestration' && args[1] === 'worker-list') {
      if (args.includes('--run') && args[args.indexOf('--run') + 1] === 'run_target') {
        return {
          ok: true,
          result: {
            workers: [{ dispatchId: 'ctx_t1', taskId: 'task_t1', runId: 'run_target', workerState: 'succeeded' }],
            page: { hasMore: false, nextCursor: null },
          },
        }
      }
      // Simulate terminal bound to another run when --run is omitted
      return {
        ok: true,
        result: {
          workers: [{ dispatchId: 'ctx_other', taskId: 'task_other', runId: 'run_bound_other', workerState: 'succeeded' }],
          page: { hasMore: false, nextCursor: null },
        },
      }
    }
    if (args[0] === 'orchestration' && args[1] === 'dispatch-show') {
      return { ok: true, result: { dispatch: { id: 'ctx_t1', task_id: 'task_t1', run_id: 'run_target' } } }
    }
    return { ok: false, error: 'unexpected' }
  })

  const snap = await collector.getRunSnapshot('run_target')
  assert.equal(snap.workers.length, 1)
  assert.equal(snap.workers[0].dispatchId, 'ctx_t1')
})

test('join links Codex workers via recorded_orca_session_id, strips worktreeId prefix for fallback, and backfills run summary from graph', () => {
  const baseIso = '2026-12-29 02:30:00'
  const codexExactOrcaId = '8ca650a2-1dfa-4b74-98bf-83db85da59ba'
  const codexExact = makeSessionFile({
    provider: 'codex',
    sessionId: '01a2bfa2-exact',
    session: { orcaSessionId: codexExactOrcaId, cwd: '/workspace/bodapi/w2-1240', startedAt: Date.parse('2026-12-29T02:30:05Z'), endedAt: Date.parse('2026-12-29T02:34:00Z') } as ParsedSessionFile['session'],
  })
  const codexFallback = makeSessionFile({
    provider: 'codex',
    sessionId: '01a2bfa2-fallback',
    session: { cwd: '/workspace/bodapi/w2-fallback', startedAt: Date.parse('2026-12-29T02:30:10Z'), endedAt: Date.parse('2026-12-29T02:33:00Z') } as ParsedSessionFile['session'],
  })
  const codexResource = makeSessionFile({
    provider: 'codex',
    sessionId: '01a2bfa2-resource',
    session: { cwd: '/workspace/bodapi/w2-resource', startedAt: Date.parse('2026-12-29T02:30:12Z'), endedAt: Date.parse('2026-12-29T02:32:00Z') } as ParsedSessionFile['session'],
  })

  const graph = buildRunGraph(
    {
      run: { id: 'run_codex_link', objective: 'Codex worker linkage', created_at: baseIso },
      tasks: [
        { id: 't_exact', run_id: 'run_codex_link', task_title: 'Exact Codex', status: 'completed', created_at: baseIso },
        { id: 't_fb', run_id: 'run_codex_link', task_title: 'Fallback Codex', status: 'completed', created_at: baseIso },
        { id: 't_res', run_id: 'run_codex_link', task_title: 'Resource Codex', status: 'completed', created_at: baseIso },
      ],
      workers: [
        { dispatchId: 'ctx_exact', taskId: 't_exact', runId: 'run_codex_link', workerState: 'succeeded' },
        { dispatchId: 'ctx_fb', taskId: 't_fb', runId: 'run_codex_link', workerState: 'succeeded' },
        {
          dispatchId: 'ctx_res',
          taskId: 't_res',
          runId: 'run_codex_link',
          workerState: 'succeeded',
          resource: { worktreeId: '44ca2c36::/workspace/bodapi/w2-resource' },
        },
      ],
      dispatchesByTask: new Map([
        ['t_exact', { id: 'ctx_exact', task_id: 't_exact', run_id: 'run_codex_link', assignee_orca_session_id: codexExactOrcaId, dispatched_at: baseIso }],
        ['t_fb', { id: 'ctx_fb', task_id: 't_fb', run_id: 'run_codex_link', dispatched_at: baseIso }],
        ['t_res', { id: 'ctx_res', task_id: 't_res', run_id: 'run_codex_link', dispatched_at: baseIso }],
      ]),
      workerDetailsByDispatch: new Map([
        ['ctx_fb', { dispatchId: 'ctx_fb', workspace: '44ca2c36::/workspace/bodapi/w2-fallback' }],
      ]),
      gates: [],
      warnings: [],
    },
    [codexExact, codexFallback, codexResource],
    new RuntimeTracker().snapshot()
  )

  assert.equal(graph.summary.exactCount, 1)
  assert.equal(graph.summary.inferredCount, 2)
  assert.equal(graph.summary.unlinkedCount, 0)
  const findNode = (id: string) => {
    const stack = [graph.tree]
    while (stack.length) {
      const cur = stack.pop()!
      if (cur.id === id) return cur
      stack.push(...cur.children)
    }
    return null
  }
  assert.equal(findNode('disp:ctx_exact')?.linkEvidence?.identityEvidence.reason, 'recorded_orca_session_id')
  assert.equal(findNode('disp:ctx_exact')?.sessionId, '01a2bfa2-exact')
  assert.equal(findNode('disp:ctx_fb')?.workspacePath, '/workspace/bodapi/w2-fallback')
  assert.equal(findNode('disp:ctx_fb')?.sessionId, '01a2bfa2-fallback')
  assert.equal(findNode('disp:ctx_res')?.workspacePath, '/workspace/bodapi/w2-resource')
  assert.equal(findNode('disp:ctx_res')?.sessionId, '01a2bfa2-resource')

  // buildRunSummaries backfills workerCount and workspacePaths when rWorkers is empty but resolvedGraphs has the graph
  const summaries = buildRunSummaries(
    [{ id: 'run_codex_link', objective: 'Codex worker linkage', created_at: baseIso }],
    [],
    [codexExact, codexFallback, codexResource],
    new RuntimeTracker().snapshot(),
    undefined,
    new Map([['run_codex_link', graph]])
  )
  assert.equal(summaries.length, 1)
  assert.equal(summaries[0].workerCount, 3)
  assert.ok(summaries[0].workspacePaths.includes('/workspace/bodapi/w2-1240'))
  assert.ok(summaries[0].workspacePaths.includes('/workspace/bodapi/w2-fallback'))
  assert.ok(summaries[0].workspacePaths.includes('/workspace/bodapi/w2-resource'))
})

test('handoff/message edges are active only for real-time recency or working target, and skipEventGraph omits eventGraph', () => {
  const now = 1_700_000_600_000
  const oldRoot = makeSessionFile({
    provider: 'agy',
    sessionId: 'hist_root',
    session: {
      provider: 'agy',
      sessionId: 'hist_root',
      parentSessionId: null,
      cwd: '/workspace/hist',
      branch: 'main',
      models: ['gemini-2.5-pro'],
      contextWindow: 200_000,
      peakContextUsed: 10_000,
      transcriptBytes: 500,
      artifactsBytes: 0,
      startedAt: now - 600_000,
      endedAt: now - 500_000,
      subagentRoles: { hist_child: 'hist-worker' },
    },
    flowEvents: [
      { ts: now - 520_000, targetName: 'hist-worker', kind: 'handoff', summary: 'old handoff' },
    ],
  })
  const oldChild = makeSessionFile({
    provider: 'agy',
    sessionId: 'hist_child',
    session: {
      provider: 'agy',
      sessionId: 'hist_child',
      parentSessionId: 'hist_root',
      cwd: '/workspace/hist',
      branch: 'main',
      models: ['gemini-2.5-pro'],
      contextWindow: 200_000,
      peakContextUsed: 10_000,
      transcriptBytes: 500,
      artifactsBytes: 0,
      startedAt: now - 520_000,
      endedAt: now - 480_000,
      lastStatus: 'completed',
      agentRole: 'hist-worker',
    },
  })
  const histGraph = buildSessionSubagentGraph('hist_root', [oldRoot, oldChild], new RuntimeTracker().snapshot(), 'all', now)
  assert.ok(histGraph)
  const histEdge = histGraph!.edges.find((e) => e.type === 'handoff')
  assert.ok(histEdge, 'expected historical handoff edge')
  assert.equal(histEdge!.active, false, 'historical completed handoff older than 90s must not be active')

  const liveRoot = makeSessionFile({
    provider: 'agy',
    sessionId: 'live_root',
    session: {
      provider: 'agy',
      sessionId: 'live_root',
      parentSessionId: null,
      cwd: '/workspace/live',
      branch: 'main',
      models: ['gemini-2.5-pro'],
      contextWindow: 200_000,
      peakContextUsed: 10_000,
      transcriptBytes: 500,
      artifactsBytes: 0,
      startedAt: now - 60_000,
      endedAt: now - 5_000,
      subagentRoles: { live_child: 'live-worker' },
    },
    flowEvents: [
      { ts: now - 15_000, targetName: 'live-worker', kind: 'handoff', summary: 'recent handoff' },
    ],
  })
  const liveChild = makeSessionFile({
    provider: 'agy',
    sessionId: 'live_child',
    session: {
      provider: 'agy',
      sessionId: 'live_child',
      parentSessionId: 'live_root',
      cwd: '/workspace/live',
      branch: 'main',
      models: ['gemini-2.5-pro'],
      contextWindow: 200_000,
      peakContextUsed: 10_000,
      transcriptBytes: 500,
      artifactsBytes: 0,
      startedAt: now - 15_000,
      endedAt: now - 2_000,
      lastStatus: 'completed',
      agentRole: 'live-worker',
    },
  })
  const liveGraph = buildSessionSubagentGraph('live_root', [liveRoot, liveChild], new RuntimeTracker().snapshot(), 'all', now)
  assert.ok(liveGraph)
  const liveEdge = liveGraph!.edges.find((e) => e.type === 'handoff')
  assert.ok(liveEdge, 'expected live handoff edge')
  assert.equal(liveEdge!.active, true, 'recent handoff within 90s must be active')

  const runSnap = {
    run: { id: 'run_skip_eg', objective: 'Skip event graph', created_at: now - 60_000 },
    tasks: [{ id: 't1', run_id: 'run_skip_eg', task_title: 'T1', status: 'completed', created_at: now - 60_000 }],
    workers: [{ dispatchId: 'ctx_1', taskId: 't1', runId: 'run_skip_eg', workerState: 'succeeded' }],
    dispatchesByTask: new Map([
      ['t1', { id: 'ctx_1', task_id: 't1', run_id: 'run_skip_eg', assignee_orca_session_id: 'live_root', dispatched_at: now - 60_000 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  const skipped = buildRunGraph(runSnap, [liveRoot], new RuntimeTracker().snapshot(), 'all', now, {
    skipEventGraph: true,
  })
  assert.equal(skipped.eventGraph, undefined)
  assert.equal(skipped.summary.taskCount, 1)
  assert.equal(skipped.tree.children.length, 1)
})
