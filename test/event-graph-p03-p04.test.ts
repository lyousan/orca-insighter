import { assert, test } from 'orca/testing'
import { buildRunGraph, buildSessionSubagentGraph } from '../src/domain/join'
import type { ParsedSessionFile } from '../src/domain/model'
import { buildRetroReport } from '../src/domain/retro'
import type { RunSnapshot } from '../src/worker/collectors/orca-cli'
import { RuntimeTracker } from '../src/worker/store/runtime-tracker'

function assertNoUndefined(value: unknown, p = 'root'): void {
  if (value === undefined) assert.fail(`Unexpected undefined at ${p}`)
  if (!value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoUndefined(v, `${p}[${i}]`))
    return
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    assertNoUndefined(v, `${p}.${k}`)
  }
}

function makeFile(opts: {
  sessionId: string
  provider?: 'codex' | 'pi' | 'agy'
  schemaVersion?: number
  parentSessionId?: string | null
  cwd?: string
  title?: string
  orcaSessionId?: string | null
  agentRole?: string | null
  startMs: number
  endMs: number
  requests?: ParsedSessionFile['requests']
  signals?: ParsedSessionFile['session']['signals']
  sessionEvents?: ParsedSessionFile['sessionEvents']
  flowEvents?: ParsedSessionFile['flowEvents']
  skillCalls?: ParsedSessionFile['skillCalls']
  mcpCalls?: ParsedSessionFile['mcpCalls']
}): ParsedSessionFile {
  const provider = opts.provider ?? 'codex'
  const model = provider === 'pi' ? 'model-a' : provider === 'agy' ? 'gemini-3-pro' : 'gpt-5'
  const requests = opts.requests ?? [
    {
      requestId: `${opts.sessionId}:1`,
      provider,
      sessionId: opts.sessionId,
      timestamp: opts.startMs + Math.round((opts.endMs - opts.startMs) / 2),
      model,
      inputTokens: 5_000,
      outputTokens: 500,
      cacheReadTokens: 15_000,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      durationMs: Math.max(1000, Math.round((opts.endMs - opts.startMs) / 2)),
      durationKind: 'reported',
      contextUsed: 20_000,
      summary: `${provider}:step`,
    },
  ]
  return {
    schemaVersion: opts.schemaVersion ?? 7,
    filePath: `/tmp/${provider}-${opts.sessionId}.jsonl`,
    provider,
    mtimeMs: opts.endMs,
    size: 4096,
    byteOffset: 4096,
    parseErrors: 0,
    session: {
      provider,
      sessionId: opts.sessionId,
      parentSessionId: opts.parentSessionId ?? null,
      orcaSessionId: opts.orcaSessionId ?? null,
      cwd: opts.cwd ?? '/repo/demo',
      branch: 'main',
      title: opts.title ?? opts.sessionId,
      models: [model],
      contextWindow: 200_000,
      peakContextUsed: Math.max(0, ...requests.map((r) => r.contextUsed ?? 0)) || 20_000,
      transcriptBytes: 4096,
      artifactsBytes: 0,
      startedAt: opts.startMs,
      endedAt: opts.endMs,
      lastStatus: 'completed',
      ...(opts.agentRole ? { agentRole: opts.agentRole } : {}),
      ...(opts.signals ? { signals: opts.signals } : {}),
    },
    requests,
    turns: [
      {
        startedAt: opts.startMs,
        endedAt: opts.endMs,
        llmMs: Math.round((opts.endMs - opts.startMs) * 0.6),
        toolMs: Math.round((opts.endMs - opts.startMs) * 0.3),
        inTurnWaitMs: Math.round((opts.endMs - opts.startMs) * 0.1),
        models: [model],
      },
    ],
    ...(opts.flowEvents ? { flowEvents: opts.flowEvents } : {}),
    ...(opts.sessionEvents ? { sessionEvents: opts.sessionEvents } : {}),
    ...(opts.skillCalls ? { skillCalls: opts.skillCalls } : {}),
    ...(opts.mcpCalls ? { mcpCalls: opts.mcpCalls } : {}),
  }
}

test('P03: parallel Fork/Join, early-exit bypass, causal vs inferred honesty, zero undefined', () => {
  const t0 = Date.parse('2026-12-30T04:00:00Z')
  const ws = '/repo/p03'
  const fFast = makeFile({
    sessionId: 'sess_fast',
    provider: 'codex',
    orcaSessionId: 'orca_fast',
    cwd: ws,
    title: 'Fast worker',
    startMs: t0,
    endMs: t0 + 30_000,
  })
  // Slow worker matched heuristically (no orcaSessionId, same ws + time window)
  const fSlow = makeFile({
    sessionId: 'sess_slow',
    provider: 'codex',
    cwd: ws,
    title: 'Slow worker',
    startMs: t0 + 1_000,
    endMs: t0 + 180_000,
  })
  const fNext = makeFile({
    sessionId: 'sess_next',
    provider: 'codex',
    orcaSessionId: 'orca_next',
    cwd: ws,
    title: 'Early downstream',
    startMs: t0 + 32_000,
    endMs: t0 + 60_000,
  })

  const snap: RunSnapshot = {
    run: { id: 'run_p03', objective: 'Parallel bypass test', created_at: t0, updated_at: t0 + 180_000 },
    tasks: [
      { id: 't_fast', run_id: 'run_p03', task_title: 'Fast task', deps: [], status: 'completed', created_at: t0, completed_at: t0 + 30_000 },
      { id: 't_slow', run_id: 'run_p03', task_title: 'Slow task', deps: [], status: 'completed', created_at: t0, completed_at: t0 + 180_000 },
      { id: 't_next', run_id: 'run_p03', task_title: 'Downstream on fast only', deps: ['t_fast'], status: 'completed', created_at: t0 + 31_000, completed_at: t0 + 60_000 },
    ],
    workers: [
      { dispatchId: 'ctx_fast', taskId: 't_fast', runId: 'run_p03', workerState: 'settled', projection: { provider: { id: 'codex' }, workspace: { id: ws } } },
      { dispatchId: 'ctx_slow', taskId: 't_slow', runId: 'run_p03', workerState: 'settled', projection: { provider: { id: 'codex' }, workspace: { id: ws } } },
      { dispatchId: 'ctx_next', taskId: 't_next', runId: 'run_p03', workerState: 'settled', projection: { provider: { id: 'codex' }, workspace: { id: ws } } },
    ],
    dispatchesByTask: new Map([
      ['t_fast', { id: 'ctx_fast', task_id: 't_fast', run_id: 'run_p03', assignee_orca_session_id: 'orca_fast', dispatched_at: t0, completed_at: t0 + 30_000 }],
      ['t_slow', { id: 'ctx_slow', task_id: 't_slow', run_id: 'run_p03', dispatched_at: t0, completed_at: t0 + 180_000 }],
      ['t_next', { id: 'ctx_next', task_id: 't_next', run_id: 'run_p03', assignee_orca_session_id: 'orca_next', dispatched_at: t0 + 32_000, completed_at: t0 + 60_000 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
    inboxAvailable: true,
    inboxMessages: [],
  }

  const graph = buildRunGraph(snap, [fFast, fSlow, fNext], new RuntimeTracker().snapshot(), 'all', t0 + 200_000)
  const eg = graph.eventGraph
  assert.ok(eg, 'Expected EventGraphDto on RunGraphResponse')
  assertNoUndefined(eg)
  assert.equal(eg!.coverage.inboxAvailable, true)
  assert.equal(eg!.coverage.hasLegacyV6Files, false)

  // Fork node exists and fans out to both parallel branches
  const forkNode = eg!.nodes.find((n) => n.kind === 'fork')
  assert.ok(forkNode, 'Expected fork node for concurrent branches')
  const fastNode = eg!.nodes.find((n) => n.linkedNodeId === 'disp:ctx_fast')
  const slowNode = eg!.nodes.find((n) => n.linkedNodeId === 'disp:ctx_slow')
  const nextNode = eg!.nodes.find((n) => n.linkedNodeId === 'disp:ctx_next')
  assert.ok(fastNode && slowNode && nextNode)
  assert.ok(eg!.edges.some((e) => e.from === forkNode!.id && e.to === fastNode!.id && e.kind === 'fork'))
  assert.ok(eg!.edges.some((e) => e.from === forkNode!.id && e.to === slowNode!.id && e.kind === 'fork'))

  // Early-exit bypass: fast -> next directly (causal dep), NOT blocked behind slow
  assert.ok(
    eg!.edges.some((e) => e.from === fastNode!.id && e.to === nextNode!.id && e.strength === 'causal' && e.kind === 'dep'),
    'Expected direct causal early-exit bypass edge from fast to next'
  )

  // Slow worker is heuristic -> inferred confidence with L2 reason, and critical path goes through it
  assert.equal(slowNode!.confidence, 'inferred')
  assert.ok(slowNode!.l2Evidence.length > 0)
  assert.equal(eg!.criticalPath.hasInferredSegments, true)

  // Every edge references valid nodes; node IDs unique
  const nodeIds = new Set(eg!.nodes.map((n) => n.id))
  assert.equal(nodeIds.size, eg!.nodes.length)
  for (const e of eg!.edges) {
    assert.ok(nodeIds.has(e.from) && nodeIds.has(e.to), `Invalid edge ${e.from} -> ${e.to}`)
  }
})

test('P03: standalone session/swarm run builds EventGraphDto and legacy v6 file degrades honestly', () => {
  const t0 = Date.parse('2026-12-30T05:00:00Z')
  const root = makeFile({
    sessionId: 'swarm_root',
    provider: 'agy',
    schemaVersion: 6, // legacy v6!
    agentRole: 'coordinator',
    startMs: t0,
    endMs: t0 + 90_000,
    flowEvents: [{ ts: t0 + 20_000, targetName: 'worker-a', kind: 'handoff', summary: 'Start slice A' }],
  })
  const childA = makeFile({
    sessionId: 'swarm_a',
    provider: 'agy',
    parentSessionId: 'swarm_root',
    agentRole: 'worker-a',
    startMs: t0 + 5_000,
    endMs: t0 + 60_000,
  })
  const childB = makeFile({
    sessionId: 'swarm_b',
    provider: 'agy',
    parentSessionId: 'swarm_root',
    agentRole: 'worker-b',
    startMs: t0 + 6_000,
    endMs: t0 + 70_000,
  })
  const graph = buildSessionSubagentGraph('swarm_root', [root, childA, childB], new RuntimeTracker().snapshot(), 'all', t0 + 100_000)
  assert.ok(graph?.eventGraph)
  assertNoUndefined(graph!.eventGraph)
  assert.equal(graph!.eventGraph!.coverage.hasLegacyV6Files, true)
  const rootEv = graph!.eventGraph!.nodes.find((n) => n.linkedNodeId === 'run:session:swarm_root')
  assert.equal(rootEv?.source, 'derived')
  assert.ok(graph!.eventGraph!.nodes.some((n) => n.kind === 'fork'))
})

test('P04: loops[], 4 hard-fact rules positive triggers, critical path, and retro alignment', () => {
  const t0 = Date.parse('2026-12-30T06:00:00Z')
  const ws = '/repo/p04'
  const fImpl = makeFile({
    sessionId: 's_impl',
    provider: 'pi',
    orcaSessionId: 'orca_impl',
    cwd: ws,
    title: 'Implementer',
    agentRole: 'implementer',
    startMs: t0,
    endMs: t0 + 180_000,
    requests: [
      {
        requestId: 's_impl:1',
        provider: 'pi',
        sessionId: 's_impl',
        timestamp: t0 + 10_000,
        model: 'model-a',
        inputTokens: 10_000,
        outputTokens: 300,
        cacheReadTokens: 90_000, // 90% hit rate
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: 2000,
        durationKind: 'reported',
        contextUsed: 100_000,
        summary: 'pi:toolUse',
      },
      {
        requestId: 's_impl:2',
        provider: 'pi',
        sessionId: 's_impl',
        timestamp: t0 + 50_000,
        model: 'model-b',
        inputTokens: 80_000,
        outputTokens: 300,
        cacheReadTokens: 10_000, // 11.1% hit -> 78.9pp drop (critical!)
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: 2000,
        durationKind: 'reported',
        contextUsed: 90_000,
        summary: 'pi:stop',
      },
    ],
    sessionEvents: [
      { kind: 'tool_error_streak', ts: t0 + 12_000, endTs: t0 + 25_000, count: 5, toolName: 'bash' },
      { kind: 'model_change', ts: t0 + 40_000, fromModel: 'model-a', toModel: 'model-b' },
      { kind: 'compaction', ts: t0 + 60_000, inferred: false },
    ],
    signals: { abortedCount: 0, errorCount: 1, toolErrorCount: 5, consecutiveToolErrorMax: 5, compactionCount: 1 },
  })
  const fRev = makeFile({
    sessionId: 's_rev',
    provider: 'codex',
    orcaSessionId: 'orca_rev',
    cwd: ws,
    title: 'Reviewer',
    agentRole: 'reviewer',
    startMs: t0 + 20_000,
    endMs: t0 + 190_000,
  })

  const snap: RunSnapshot = {
    run: { id: 'run_p04', objective: 'All 4 rules', created_at: t0, updated_at: t0 + 200_000 },
    tasks: [
      { id: 't_impl', run_id: 'run_p04', task_title: 'Impl', deps: [], status: 'completed', created_at: t0, completed_at: t0 + 180_000 },
      { id: 't_rev', run_id: 'run_p04', task_title: 'Rev', deps: [], status: 'completed', created_at: t0 + 20_000, completed_at: t0 + 190_000 },
      { id: 't_pf', run_id: 'run_p04', task_title: 'PF', deps: [], status: 'failed', created_at: t0 + 5_000, completed_at: t0 + 6_000 },
    ],
    workers: [
      { dispatchId: 'ctx_impl', taskId: 't_impl', runId: 'run_p04', workerState: 'settled', agentTerminalHandle: 'h_impl', projection: { provider: { id: 'pi' }, workspace: { id: ws } } },
      { dispatchId: 'ctx_rev', taskId: 't_rev', runId: 'run_p04', workerState: 'settled', agentTerminalHandle: 'h_rev', projection: { provider: { id: 'codex' }, workspace: { id: ws } } },
      { dispatchId: 'ctx_pf', taskId: 't_pf', runId: 'run_p04', workerState: 'stopped', dispatchStatus: 'failed_preflight', projection: { provider: { id: 'codex' }, workspace: { id: ws }, stage: { dispatch: 'failed_preflight', worker: 'stopped' } } },
    ],
    dispatchesByTask: new Map([
      ['t_impl', { id: 'ctx_impl', task_id: 't_impl', run_id: 'run_p04', assignee_orca_session_id: 'orca_impl', dispatched_at: t0, completed_at: t0 + 180_000 }],
      ['t_rev', { id: 'ctx_rev', task_id: 't_rev', run_id: 'run_p04', assignee_orca_session_id: 'orca_rev', dispatched_at: t0 + 20_000, completed_at: t0 + 190_000 }],
      ['t_pf', { id: 'ctx_pf', task_id: 't_pf', run_id: 'run_p04', status: 'failed_preflight', last_failure: 'preamble was not delivered', dispatched_at: t0 + 5_000, completed_at: t0 + 6_000 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [{ id: 'g1', task_id: 't_impl', status: 'resolved', title: 'Approve', created_at: t0 + 10_000, resolved_at: t0 + 150_000 }],
    warnings: [],
    inboxAvailable: true,
    inboxMessages: [
      { id: 'm1', run_id: 'run_p04', from_handle: 'h_impl', to_handle: 'h_rev', type: 'message', subject: 'R1 review', payload: null, read: 1, handled: true, thread_id: null, sequence: 1, created_at: t0 + 22_000, delivered_at: t0 + 22_000, question_status: null, asker_told: null },
      { id: 'm2', run_id: 'run_p04', from_handle: 'h_rev', to_handle: 'h_impl', type: 'message', subject: 'R1 changes', payload: null, read: 1, handled: true, thread_id: null, sequence: 2, created_at: t0 + 35_000, delivered_at: t0 + 35_000, question_status: null, asker_told: null },
      { id: 'm3', run_id: 'run_p04', from_handle: 'h_impl', to_handle: 'h_rev', type: 'message', subject: 'R2 review', payload: null, read: 1, handled: true, thread_id: null, sequence: 3, created_at: t0 + 70_000, delivered_at: t0 + 70_000, question_status: null, asker_told: null },
      { id: 'm4', run_id: 'run_p04', from_handle: 'h_rev', to_handle: 'h_impl', type: 'message', subject: 'R2 ok', payload: null, read: 1, handled: true, thread_id: null, sequence: 4, created_at: t0 + 90_000, delivered_at: t0 + 90_000, question_status: null, asker_told: null },
      { id: 'q1', run_id: 'run_p04', from_handle: 'h_impl', to_handle: 'run:run_p04', type: 'worker_question', subject: 'Need API key?', payload: null, read: 0, handled: false, thread_id: null, sequence: 5, created_at: t0 + 10_000, delivered_at: t0 + 10_000, question_status: 'pending', asker_told: false },
    ],
  }

  const nowMs = t0 + 200_000
  const graph = buildRunGraph(snap, [fImpl, fRev], new RuntimeTracker().snapshot(), 'all', nowMs)
  const eg = graph.eventGraph!
  assertNoUndefined(eg)

  // No duplicated nodes: loops[] reference existing nodeIds only
  const nodeIds = new Set(eg.nodes.map((n) => n.id))
  assert.ok(eg.loops.some((l) => l.kind === 'internal_error_streak' && l.rounds === 5))
  assert.ok(eg.loops.some((l) => l.kind === 'cross_agent_rework' && l.rounds >= 2))
  for (const loop of eg.loops) {
    assert.ok(loop.nodeIds.length > 0)
    for (const id of loop.nodeIds) assert.ok(nodeIds.has(id), `Loop references missing node ${id}`)
  }

  // Pure causal critical path
  assert.equal(eg.criticalPath.hasInferredSegments, false)

  // All 4 rule IDs fire with non-empty threshold/observed/reason and l2Evidence
  const firedRules = new Set<string>()
  for (const n of eg.nodes) {
    for (const fl of n.suspiciousFlags) {
      firedRules.add(fl.ruleId)
      assert.ok(fl.threshold.length > 0 && fl.observed.length > 0 && fl.reason.length > 0)
      assert.ok(n.l2Evidence.length > 0, `Flagged node ${n.id} must have l2Evidence`)
    }
  }
  assert.ok(firedRules.has('rework_errors.tool_error_streak'))
  assert.ok(firedRules.has('rework_errors.ping_pong_loop'))
  assert.ok(firedRules.has('context_health.compaction_or_cache_cliff'))
  assert.ok(firedRules.has('time_parallelism.wait_or_preflight_block'))

  // Severity check: 5-streak is critical
  const errPulse = eg.nodes.find((n) => n.kind === 'error_pulse')
  assert.ok(errPulse?.suspiciousFlags.some((f) => f.ruleId === 'rework_errors.tool_error_streak' && f.severity === 'critical'))

  // TopIssues <= 3
  assert.ok(eg.topIssues.length >= 1 && eg.topIssues.length <= 3)

  // Retro attaches eventGraphSummary and mirrors EventGraph-unique findings
  const report = buildRetroReport({
    subjectType: 'run',
    subjectId: 'run_p04',
    subjectLabel: 'All 4 rules',
    files: [fImpl, fRev],
    graph,
    locale: 'en',
    nowMs,
  })
  assertNoUndefined(report)
  assert.ok(report.eventGraphSummary)
  assert.equal(report.eventGraphSummary!.loopCount, eg.loops.length)
  assert.ok(report.findings.some((f) => f.id === 'rework_errors.ping_pong_loop'))
  assert.ok(report.findings.some((f) => f.id === 'context_health.cache_cliff'))
  assert.ok(report.findings.some((f) => f.id === 'time_parallelism.wait_or_preflight_block'))
})

test('P04: negative control just below every threshold produces ZERO suspicious flags', () => {
  const t0 = Date.parse('2026-12-30T07:00:00Z')
  const ws = '/repo/p04-neg'
  const fA = makeFile({
    sessionId: 's_neg_a',
    provider: 'pi',
    orcaSessionId: 'orca_neg_a',
    cwd: ws,
    startMs: t0,
    endMs: t0 + 100_000,
    requests: [
      {
        requestId: 's_neg_a:1',
        provider: 'pi',
        sessionId: 's_neg_a',
        timestamp: t0 + 10_000,
        model: 'model-a',
        inputTokens: 20_000,
        outputTokens: 200,
        cacheReadTokens: 80_000, // 80%
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: 1000,
        durationKind: 'reported',
        contextUsed: 100_000,
        summary: 'pi:toolUse',
      },
      {
        requestId: 's_neg_a:2',
        provider: 'pi',
        sessionId: 's_neg_a',
        timestamp: t0 + 50_000,
        model: 'model-b',
        inputTokens: 45_000,
        outputTokens: 200,
        cacheReadTokens: 55_000, // 55% -> only 25pp drop (< 40pp)
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: 1000,
        durationKind: 'reported',
        contextUsed: 100_000,
        summary: 'pi:stop',
      },
    ],
    sessionEvents: [
      { kind: 'tool_error_streak', ts: t0 + 15_000, endTs: t0 + 20_000, count: 2, toolName: 'bash' },
      { kind: 'model_change', ts: t0 + 40_000, fromModel: 'model-a', toModel: 'model-b' },
    ],
    signals: { abortedCount: 0, errorCount: 0, toolErrorCount: 2, consecutiveToolErrorMax: 2, compactionCount: 0 },
  })
  const fB = makeFile({
    sessionId: 's_neg_b',
    provider: 'codex',
    orcaSessionId: 'orca_neg_b',
    cwd: ws,
    startMs: t0 + 20_000,
    endMs: t0 + 100_000,
  })

  const snap: RunSnapshot = {
    run: { id: 'run_p04_neg', objective: 'Negative control', created_at: t0, updated_at: t0 + 100_000 },
    tasks: [
      { id: 't_a', run_id: 'run_p04_neg', task_title: 'A', deps: [], status: 'completed', created_at: t0, completed_at: t0 + 100_000 },
      { id: 't_b', run_id: 'run_p04_neg', task_title: 'B', deps: ['t_a'], status: 'completed', created_at: t0 + 20_000, completed_at: t0 + 100_000 },
    ],
    workers: [
      { dispatchId: 'ctx_a', taskId: 't_a', runId: 'run_p04_neg', workerState: 'settled', agentTerminalHandle: 'ha', projection: { provider: { id: 'pi' }, workspace: { id: ws } } },
      { dispatchId: 'ctx_b', taskId: 't_b', runId: 'run_p04_neg', workerState: 'settled', agentTerminalHandle: 'hb', projection: { provider: { id: 'codex' }, workspace: { id: ws } } },
    ],
    dispatchesByTask: new Map([
      ['t_a', { id: 'ctx_a', task_id: 't_a', run_id: 'run_p04_neg', assignee_orca_session_id: 'orca_neg_a', dispatched_at: t0, completed_at: t0 + 100_000 }],
      ['t_b', { id: 'ctx_b', task_id: 't_b', run_id: 'run_p04_neg', assignee_orca_session_id: 'orca_neg_b', dispatched_at: t0 + 20_000, completed_at: t0 + 100_000 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [{ id: 'g_short', task_id: 't_a', status: 'resolved', title: 'Quick gate', created_at: t0 + 5_000, resolved_at: t0 + 95_000 }], // 90s < 120s
    warnings: [],
    inboxAvailable: true,
    inboxMessages: [
      { id: 'nm1', run_id: 'run_p04_neg', from_handle: 'ha', to_handle: 'hb', type: 'message', subject: 'One-way 1', payload: null, read: 1, handled: true, thread_id: null, sequence: 1, created_at: t0 + 25_000, delivered_at: t0 + 25_000, question_status: null, asker_told: null },
      { id: 'nm2', run_id: 'run_p04_neg', from_handle: 'hb', to_handle: 'ha', type: 'message', subject: 'Single reply', payload: null, read: 1, handled: true, thread_id: null, sequence: 2, created_at: t0 + 35_000, delivered_at: t0 + 35_000, question_status: null, asker_told: null },
      // Asymmetric 2->1 (3 handoffs, still only 1 completed round) MUST NOT trigger ping_pong_loop
      { id: 'nm3', run_id: 'run_p04_neg', from_handle: 'ha', to_handle: 'hb', type: 'message', subject: 'One-way 2', payload: null, read: 1, handled: true, thread_id: null, sequence: 3, created_at: t0 + 45_000, delivered_at: t0 + 45_000, question_status: null, asker_told: null },
      { id: 'nq1', run_id: 'run_p04_neg', from_handle: 'ha', to_handle: 'run:run_p04_neg', type: 'worker_question', subject: 'Recent Q', payload: null, read: 0, handled: false, thread_id: null, sequence: 4, created_at: t0 + 20_000, delivered_at: t0 + 20_000, question_status: 'pending', asker_told: false },
    ],
  }

  const graph = buildRunGraph(snap, [fA, fB], new RuntimeTracker().snapshot(), 'all', t0 + 110_000) // question open 90s < 120s
  const eg = graph.eventGraph!
  assert.equal(eg.loops.length, 0, `Expected 0 loops, got ${JSON.stringify(eg.loops)}`)
  const allFlags = eg.nodes.flatMap((n) => n.suspiciousFlags)
  assert.equal(allFlags.length, 0, `Expected 0 suspiciousFlags, got ${JSON.stringify(allFlags)}`)
  assert.equal(eg.topIssues.length, 0)
})

test('P03: standard diamond Fork -> {A, B} -> Join -> C emits both fork and join nodes feeding C', () => {
  const t0 = Date.parse('2026-12-30T07:30:00Z')
  const ws = '/repo/diamond'
  const fA = makeFile({ sessionId: 'sd_a', orcaSessionId: 'od_a', cwd: ws, startMs: t0, endMs: t0 + 30_000 })
  const fB = makeFile({ sessionId: 'sd_b', orcaSessionId: 'od_b', cwd: ws, startMs: t0 + 1_000, endMs: t0 + 40_000 })
  const fC = makeFile({ sessionId: 'sd_c', orcaSessionId: 'od_c', cwd: ws, startMs: t0 + 45_000, endMs: t0 + 60_000 })

  const snap: RunSnapshot = {
    run: { id: 'run_diamond', objective: 'Diamond wave', created_at: t0, updated_at: t0 + 60_000 },
    tasks: [
      { id: 't_a', run_id: 'run_diamond', task_title: 'A', deps: [], status: 'completed', created_at: t0, completed_at: t0 + 30_000 },
      { id: 't_b', run_id: 'run_diamond', task_title: 'B', deps: [], status: 'completed', created_at: t0, completed_at: t0 + 40_000 },
      { id: 't_c', run_id: 'run_diamond', task_title: 'C', deps: ['t_a', 't_b'], status: 'completed', created_at: t0 + 45_000, completed_at: t0 + 60_000 },
    ],
    workers: [
      { dispatchId: 'cd_a', taskId: 't_a', runId: 'run_diamond', workerState: 'settled', projection: { provider: { id: 'codex' }, workspace: { id: ws } } },
      { dispatchId: 'cd_b', taskId: 't_b', runId: 'run_diamond', workerState: 'settled', projection: { provider: { id: 'codex' }, workspace: { id: ws } } },
      { dispatchId: 'cd_c', taskId: 't_c', runId: 'run_diamond', workerState: 'settled', projection: { provider: { id: 'codex' }, workspace: { id: ws } } },
    ],
    dispatchesByTask: new Map([
      ['t_a', { id: 'cd_a', task_id: 't_a', run_id: 'run_diamond', assignee_orca_session_id: 'od_a', dispatched_at: t0, completed_at: t0 + 30_000 }],
      ['t_b', { id: 'cd_b', task_id: 't_b', run_id: 'run_diamond', assignee_orca_session_id: 'od_b', dispatched_at: t0 + 1_000, completed_at: t0 + 40_000 }],
      ['t_c', { id: 'cd_c', task_id: 't_c', run_id: 'run_diamond', assignee_orca_session_id: 'od_c', dispatched_at: t0 + 45_000, completed_at: t0 + 60_000 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
    inboxAvailable: true,
    inboxMessages: [],
  }

  const graph = buildRunGraph(snap, [fA, fB, fC], new RuntimeTracker().snapshot(), 'all', t0 + 70_000)
  const eg = graph.eventGraph!
  assertNoUndefined(eg)
  const nodeA = eg.nodes.find((n) => n.kind === 'span' && n.linkedNodeId === 'disp:cd_a')!
  const nodeB = eg.nodes.find((n) => n.kind === 'span' && n.linkedNodeId === 'disp:cd_b')!
  const nodeC = eg.nodes.find((n) => n.kind === 'span' && n.linkedNodeId === 'disp:cd_c')!
  const forkNode = eg.nodes.find((n) => n.kind === 'fork')!
  const joinNode = eg.nodes.find((n) => n.kind === 'join')!
  assert.ok(forkNode && joinNode, 'Expected both fork and join nodes in diamond')
  assert.ok(eg.edges.some((e) => e.from === forkNode.id && e.to === nodeA.id && e.kind === 'fork'))
  assert.ok(eg.edges.some((e) => e.from === forkNode.id && e.to === nodeB.id && e.kind === 'fork'))
  assert.ok(eg.edges.some((e) => e.from === nodeA.id && e.to === joinNode.id && e.kind === 'join'))
  assert.ok(eg.edges.some((e) => e.from === nodeB.id && e.to === joinNode.id && e.kind === 'join'))
  assert.ok(eg.edges.some((e) => e.from === joinNode.id && e.to === nodeC.id && e.kind === 'dep'))
})

test('EventGraph card telemetry populates span metrics, handoff agent direction, and omits rolled-up shared-session usage', () => {
  const t0 = Date.parse('2026-12-30T09:00:00Z')
  const ws = '/repo/telemetry'
  const f1 = makeFile({
    sessionId: 'st_1',
    provider: 'codex',
    orcaSessionId: 'ot_1',
    cwd: ws,
    agentRole: 'implementer',
    startMs: t0,
    endMs: t0 + 60_000,
    requests: [
      {
        requestId: 'st_1:1',
        provider: 'codex',
        sessionId: 'st_1',
        timestamp: t0 + 15_000,
        model: 'gpt-5',
        inputTokens: 10_000,
        outputTokens: 1_000,
        cacheReadTokens: 40_000,
        cacheWriteTokens: 0,
        reasoningTokens: 200,
        durationMs: 3_000,
        durationKind: 'reported',
        contextUsed: 50_000,
        summary: 'codex:step',
      },
      {
        requestId: 'st_1:2',
        provider: 'codex',
        sessionId: 'st_1',
        timestamp: t0 + 45_000,
        model: 'gpt-5',
        inputTokens: 20_000,
        outputTokens: 500,
        cacheReadTokens: 30_000,
        cacheWriteTokens: 0,
        reasoningTokens: 100,
        durationMs: 2_000,
        durationKind: 'reported',
        contextUsed: 50_000,
        summary: 'codex:step',
      },
    ],
    signals: { abortedCount: 0, errorCount: 0, toolErrorCount: 2, consecutiveToolErrorMax: 2, compactionCount: 1 },
    skillCalls: [
      { name: 'tdd', calls: 3, lastUsedAt: t0 + 20_000 },
      { name: 'ponytail', calls: 1, lastUsedAt: t0 + 10_000 },
      { name: 'code-review', calls: 2, lastUsedAt: t0 + 30_000 },
      { name: 'extra-skill', calls: 1, lastUsedAt: t0 + 5_000 },
    ],
    mcpCalls: [
      { server: 'srv1', tool: 'search', calls: 4, errors: 1, lastUsedAt: t0 + 25_000 },
      { server: 'srv2', tool: 'read', calls: 2, errors: 0, lastUsedAt: t0 + 35_000 },
    ],
  })
  const f2 = makeFile({
    sessionId: 'st_2',
    provider: 'codex',
    orcaSessionId: 'ot_2',
    cwd: ws,
    agentRole: 'reviewer',
    startMs: t0 + 61_000,
    endMs: t0 + 90_000,
  })
  const snap: RunSnapshot = {
    run: { id: 'run_tel', objective: 'Telemetry check', created_at: t0, updated_at: t0 + 100_000 },
    tasks: [
      { id: 't_1', run_id: 'run_tel', task_title: 'Impl', deps: [], status: 'completed', created_at: t0, completed_at: t0 + 60_000 },
      { id: 't_1b', run_id: 'run_tel', task_title: 'Follow-up shared', deps: [], status: 'completed', created_at: t0 + 61_000, completed_at: t0 + 70_000 },
      { id: 't_2', run_id: 'run_tel', task_title: 'Review', deps: [], status: 'completed', created_at: t0 + 61_000, completed_at: t0 + 90_000 },
    ],
    workers: [
      { dispatchId: 'ct_1', taskId: 't_1', runId: 'run_tel', workerState: 'settled', agentTerminalHandle: 'h_t1', projection: { provider: { id: 'codex' }, workspace: { id: ws } } },
      { dispatchId: 'ct_1b', taskId: 't_1b', runId: 'run_tel', workerState: 'settled', projection: { provider: { id: 'codex' }, workspace: { id: ws } } },
      { dispatchId: 'ct_2', taskId: 't_2', runId: 'run_tel', workerState: 'settled', agentTerminalHandle: 'h_t2', projection: { provider: { id: 'codex' }, workspace: { id: ws } } },
    ],
    dispatchesByTask: new Map([
      ['t_1', { id: 'ct_1', task_id: 't_1', run_id: 'run_tel', assignee_orca_session_id: 'ot_1', dispatched_at: t0, completed_at: t0 + 60_000 }],
      ['t_1b', { id: 'ct_1b', task_id: 't_1b', run_id: 'run_tel', assignee_orca_session_id: 'ot_1', follow_up_of_dispatch_id: 'ct_1', dispatched_at: t0 + 61_000, completed_at: t0 + 70_000 }],
      ['t_2', { id: 'ct_2', task_id: 't_2', run_id: 'run_tel', assignee_orca_session_id: 'ot_2', dispatched_at: t0 + 61_000, completed_at: t0 + 90_000 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
    inboxAvailable: true,
    inboxMessages: [
      { id: 'mt1', run_id: 'run_tel', from_handle: 'h_t1', to_handle: 'h_t2', type: 'message', subject: 'Ready for review', payload: null, read: 1, handled: true, thread_id: null, sequence: 1, created_at: t0 + 62_000, delivered_at: t0 + 62_000, question_status: null, asker_told: null },
    ],
  }

  const graph = buildRunGraph(snap, [f1, f2], new RuntimeTracker().snapshot(), 'all', t0 + 100_000)
  const eg = graph.eventGraph!
  assertNoUndefined(eg)

  const sp1 = eg.nodes.find((n) => n.kind === 'span' && n.linkedNodeId === 'disp:ct_1')!
  assert.equal(sp1.branch, 'main')
  assert.equal(sp1.turnCount, 1)
  assert.equal(sp1.requestCount, 2)
  assert.equal(sp1.toolErrorCount, 2)
  assert.equal(sp1.compactionCount, 1)
  assert.equal(sp1.inputTokens, 30_000)
  assert.equal(sp1.cacheReadTokens, 70_000)
  assert.equal(sp1.cacheWriteTokens, 0)
  assert.equal(sp1.outputTokens, 1_500)
  assert.equal(sp1.reasoningTokens, 300)
  assert.equal(sp1.cacheHitRate, 0.7)
  assert.ok(typeof sp1.estimatedCostUsd === 'number' && sp1.estimatedCostUsd > 0)
  assert.equal(sp1.skillsSummary, 'tdd, code-review, extra-skill')
  assert.equal(sp1.mcpCalls, 6)
  assert.equal(sp1.mcpErrors, 1)

  const sp1b = eg.nodes.find((n) => n.kind === 'span' && n.linkedNodeId === 'disp:ct_1b')!
  assert.equal(sp1b.estimatedCostUsd, null)
  assert.equal(sp1b.cacheHitRate, null)
  assert.equal(sp1b.requestCount, null)
  assert.equal(sp1b.inputTokens, null)
  assert.equal(sp1b.cacheReadTokens, null)
  assert.equal(sp1b.outputTokens, null)

  const ho = eg.nodes.find((n) => n.kind === 'handoff')!
  assert.equal(ho.durationMs, 0)
  assert.ok(ho.agent && ho.agent.includes('→'), `Expected handoff agent direction, got ${ho.agent}`)
})

test('EventGraph enriches Coordinator hub, routes coordinatorHandle/creator_handle inbox messages, and preserves handoff actionKind & deliveryMs', () => {
  const t0 = Date.parse('2026-12-30T10:00:00Z')
  const ws = '/repo/coord-flow'
  const fCoord = makeFile({
    sessionId: 'coord_s1',
    provider: 'codex',
    orcaSessionId: 'orca_coord',
    cwd: ws,
    agentRole: 'coordinator',
    startMs: t0,
    endMs: t0 + 90_000,
    requests: [
      {
        requestId: 'coord_s1:1',
        provider: 'codex',
        sessionId: 'coord_s1',
        timestamp: t0 + 5_000,
        model: 'gpt-5',
        inputTokens: 4_000,
        outputTokens: 300,
        cacheReadTokens: 16_000,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: 2_000,
        durationKind: 'reported',
        contextUsed: 20_000,
        summary: 'codex:step',
      },
    ],
  })
  const fW1 = makeFile({
    sessionId: 'w_s1',
    provider: 'pi',
    orcaSessionId: 'orca_w1',
    cwd: ws,
    agentRole: 'implementer',
    startMs: t0 + 10_000,
    endMs: t0 + 60_000,
  })
  const snap: RunSnapshot = {
    run: { id: 'run_cf', objective: 'Coord flow test', coordinator_handle: 'term_coord', created_at: t0, updated_at: t0 + 95_000 },
    tasks: [
      { id: 't_w1', run_id: 'run_cf', task_title: 'Worker task', deps: [], status: 'completed', created_at: t0 + 10_000, completed_at: t0 + 60_000 },
    ],
    workers: [
      { dispatchId: 'd_w1', taskId: 't_w1', runId: 'run_cf', workerState: 'settled', agentTerminalHandle: 'term_w1', projection: { provider: { id: 'pi' }, workspace: { id: ws } } },
    ],
    dispatchesByTask: new Map([
      ['t_w1', { id: 'd_w1', task_id: 't_w1', run_id: 'run_cf', assignee_orca_session_id: 'orca_w1', creator_orca_session_id: 'orca_coord', creator_handle: 'term_creator_alias', dispatched_at: t0 + 10_000, completed_at: t0 + 60_000 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
    inboxAvailable: true,
    inboxMessages: [
      { id: 'mc1', run_id: 'run_cf', from_handle: 'term_creator_alias', to_handle: 'term_w1', type: 'message', subject: 'Kickoff note', payload: null, read: 1, handled: true, thread_id: null, sequence: 1, created_at: t0 + 12_000, delivered_at: t0 + 15_000, question_status: null, asker_told: null },
      { id: 'mc2', run_id: 'run_cf', from_handle: 'term_w1', to_handle: 'term_coord', type: 'worker_done', payload: { outcome: 'done' }, subject: 'Finished task', read: 1, handled: true, thread_id: null, sequence: 2, created_at: t0 + 58_000, delivered_at: t0 + 60_000, question_status: null, asker_told: null },
      { id: 'mc3', run_id: 'run_cf', from_handle: 'term_w1', to_handle: 'term_coord', type: 'worker_question', payload: null, subject: 'Quick clarify', read: 1, handled: true, thread_id: null, sequence: 3, created_at: t0 + 25_000, delivered_at: t0 + 26_500, question_status: 'answered', asker_told: true },
    ],
  }

  const graph = buildRunGraph(snap, [fCoord, fW1], new RuntimeTracker().snapshot(), 'all', t0 + 100_000)
  const eg = graph.eventGraph!
  assertNoUndefined(eg)

  const startNode = eg.nodes.find((n) => n.kind === 'milestone' && n.action === 'start')!
  assert.equal(startNode.durationMs, 0)
  assert.equal(startNode.provider, 'codex')
  assert.equal(startNode.model, 'gpt-5')
  assert.equal(startNode.agent, 'coordinator')
  assert.equal(startNode.requestCount, 1)
  assert.equal(startNode.tokens, 20_300)
  assert.equal(startNode.cacheHitRate, 0.8)
  assert.ok(typeof startNode.estimatedCostUsd === 'number' && startNode.estimatedCostUsd > 0)

  const handoffs = eg.nodes.filter((n) => n.kind === 'handoff')
  assert.equal(handoffs.length, 3, `Expected 3 coordinator <-> worker handoffs, got ${handoffs.length}`)
  const hoInbox = handoffs.find((h) => h.title === 'Kickoff note')!
  assert.equal(hoInbox.action, 'inbox')
  assert.equal(hoInbox.l2Evidence[0].durationMs, 3_000)
  assert.equal(hoInbox.durationMs, 0)
  const hoDone = handoffs.find((h) => h.title === 'Finished task')!
  assert.equal(hoDone.action, 'done')
  assert.equal(hoDone.l2Evidence[0].level, 'ok')
  assert.equal(hoDone.l2Evidence[0].durationMs, 2_000)
  const hoQ = handoffs.find((h) => h.title === 'Quick clarify')!
  assert.equal(hoQ.action, 'question')
  assert.equal(hoQ.l2Evidence[0].durationMs, 1_500)
})
