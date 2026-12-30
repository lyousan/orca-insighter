import assert from 'node:assert/strict'
import test from 'node:test'
import { buildRunGraph, buildRunSummaries, detectPreflightFailure } from '../src/domain/join'
import type { ParsedSessionFile } from '../src/domain/model'
import { renderRetroMarkdown } from '../src/domain/retro-markdown'
import { buildRetroReport } from '../src/domain/retro'
import { resolveSessionLinks } from '../src/domain/session-links'
import { OrcaCliCollector, type RunSnapshot } from '../src/worker/collectors/orca-cli'
import { buildRunDetailResponse, buildSingleRunCoverage } from '../src/worker/link-resolver'
import { RuntimeTracker } from '../src/worker/store/runtime-tracker'

function assertNoUndefined(value: unknown, path = 'root'): void {
  if (value === undefined) {
    assert.fail(`Found undefined value at ${path}`)
  }
  if (!value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoUndefined(v, `${path}[${i}]`))
    return
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    assertNoUndefined(v, `${path}.${k}`)
  }
}

function makeSessionFile(overrides: {
  sessionId: string
  provider: 'codex' | 'pi' | 'agy'
  cwd: string
  startedAt: number
  endedAt: number
  orcaSessionId?: string | null
  tokens?: number
}): ParsedSessionFile {
  const tokens = overrides.tokens ?? 1200
  return {
    filePath: `/tmp/${overrides.provider}-${overrides.sessionId}.jsonl`,
    provider: overrides.provider,
    mtimeMs: overrides.endedAt,
    size: 2048,
    byteOffset: 2048,
    parseErrors: 0,
    session: {
      provider: overrides.provider,
      sessionId: overrides.sessionId,
      parentSessionId: null,
      orcaSessionId: overrides.orcaSessionId ?? null,
      cwd: overrides.cwd,
      title: `Session ${overrides.sessionId}`,
      models: [overrides.provider === 'codex' ? 'gpt-5' : 'gemini-2.5-pro'],
      startedAt: overrides.startedAt,
      endedAt: overrides.endedAt,
      lastStatus: 'completed',
      hasOpenTurn: false,
      isParked: false,
      totalTokens: tokens,
      inputTokens: Math.round(tokens * 0.6),
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: Math.round(tokens * 0.4),
      reasoningTokens: 0,
      requestCount: 2,
      toolCallCount: 1,
      toolErrorCount: 0,
      abortedCount: 0,
      compactionCount: 0,
      peakContextUsed: null,
      contextWindow: null,
    },
    requests: [
      {
        id: `${overrides.sessionId}-req-1`,
        provider: overrides.provider,
        sessionId: overrides.sessionId,
        timestamp: overrides.startedAt + Math.round((overrides.endedAt - overrides.startedAt) / 2),
        durationMs: Math.round((overrides.endedAt - overrides.startedAt) / 2),
        model: overrides.provider === 'codex' ? 'gpt-5' : 'gemini-2.5-pro',
        inputTokens: Math.round(tokens * 0.3),
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: Math.round(tokens * 0.2),
        reasoningTokens: 0,
        totalTokens: Math.round(tokens * 0.5),
        status: 'ok',
        toolCalls: 1,
        toolErrors: 0,
      },
      {
        id: `${overrides.sessionId}-req-2`,
        provider: overrides.provider,
        sessionId: overrides.sessionId,
        timestamp: overrides.endedAt,
        durationMs: overrides.endedAt - (overrides.startedAt + Math.round((overrides.endedAt - overrides.startedAt) / 2)),
        model: overrides.provider === 'codex' ? 'gpt-5' : 'gemini-2.5-pro',
        inputTokens: Math.round(tokens * 0.3),
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: Math.round(tokens * 0.2),
        reasoningTokens: 0,
        totalTokens: Math.round(tokens * 0.5),
        status: 'ok',
        toolCalls: 0,
        toolErrors: 0,
      },
    ],
    turns: [
      {
        turnIndex: 0,
        startedAt: overrides.startedAt,
        endedAt: overrides.endedAt,
        durationMs: overrides.endedAt - overrides.startedAt,
        activeMs: overrides.endedAt - overrides.startedAt,
        waitMs: 0,
        status: 'completed',
      },
    ],
    events: [],
  }
}

function emptyBindings() {
  return new RuntimeTracker().snapshot()
}

test('explicit failed_preflight dispatch is isolated from wait breakdown, unlinked counts, and coverage', () => {
  const baseTs = Date.parse('2026-12-30T01:00:00Z')
  const ws = '/repo/preflight-test'
  const normalFile = makeSessionFile({
    sessionId: 'sess-normal-1',
    provider: 'codex',
    cwd: ws,
    startedAt: baseTs + 20 * 60_000,
    endedAt: baseTs + 21 * 60_000,
    orcaSessionId: 'orca-normal-1',
    tokens: 2000,
  })

  const snapshot: RunSnapshot = {
    run: {
      id: 'run_explicit_preflight',
      objective: 'Test explicit failed_preflight',
      created_at: new Date(baseTs).toISOString(),
      updated_at: new Date(baseTs + 21 * 60_000).toISOString(),
    },
    tasks: [
      {
        id: 'task_pf',
        task_title: 'Preflight failed task',
        status: 'failed',
        created_at: new Date(baseTs).toISOString(),
        completed_at: new Date(baseTs + 20 * 60_000).toISOString(),
      },
      {
        id: 'task_ok',
        task_title: 'Normal task',
        status: 'completed',
        created_at: new Date(baseTs + 20 * 60_000).toISOString(),
        completed_at: new Date(baseTs + 21 * 60_000).toISOString(),
      },
    ],
    workers: [
      {
        dispatchId: 'ctx_pf_1',
        taskId: 'task_pf',
        runId: 'run_explicit_preflight',
        workerState: 'stopped',
        dispatchStatus: 'failed_preflight',
        projection: {
          provider: { id: 'codex' },
          workspace: { id: ws },
          stage: { worker: 'stopped', dispatch: 'failed_preflight', detail: 'dispatch_input' },
        },
      },
      {
        dispatchId: 'ctx_ok_1',
        taskId: 'task_ok',
        runId: 'run_explicit_preflight',
        workerState: 'completed',
        dispatchStatus: 'completed',
        resource: { endpointIncarnation: 'structured:orca-normal-1' },
        projection: {
          provider: { id: 'codex' },
          workspace: { id: ws },
          stage: { worker: 'completed', dispatch: 'completed' },
        },
      },
    ],
    dispatchesByTask: new Map([
      [
        'task_pf',
        {
          id: 'ctx_pf_1',
          task_id: 'task_pf',
          run_id: 'run_explicit_preflight',
          status: 'failed_preflight',
          dispatched_at: new Date(baseTs).toISOString(),
          completed_at: new Date(baseTs + 20 * 60_000).toISOString(),
        },
      ],
      [
        'task_ok',
        {
          id: 'ctx_ok_1',
          task_id: 'task_ok',
          run_id: 'run_explicit_preflight',
          assignee_orca_session_id: 'orca-normal-1',
          status: 'completed',
          dispatched_at: new Date(baseTs + 20 * 60_000).toISOString(),
          completed_at: new Date(baseTs + 21 * 60_000).toISOString(),
        },
      ],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }

  const graph = buildRunGraph(snapshot, [normalFile], emptyBindings(), 'all', baseTs + 22 * 60_000)
  assertNoUndefined(graph)

  assert.equal(graph.summary.dispatchCount, 2)
  assert.equal(graph.summary.exactCount, 1)
  assert.equal(graph.summary.inferredCount, 0)
  assert.equal(graph.summary.unlinkedCount, 0)
  assert.equal(graph.summary.failedPreflightCount, 1)
  assert.equal(graph.summary.waitBreakdown?.workerWaitMs, 0)

  const pfTask = graph.tree.children.find((c) => c.id === 'task:task_pf')
  assert.ok(pfTask)
  const pfDisp = pfTask.children.find((c) => c.id === 'disp:ctx_pf_1')
  assert.ok(pfDisp)
  assert.equal(pfDisp.status, 'failed_preflight')
  assert.equal(pfDisp.failedPreflight, true)
  assert.equal(pfDisp.waitMs, 0)
  assert.equal(pfDisp.activeMs, 0)
  assert.equal(pfDisp.wallMs, 0)
  assert.equal(pfDisp.idleMs, 0)
  assert.equal(pfDisp.rawSpanMs, 0)
  assert.equal(pfDisp.linkEvidence?.identityEvidence.status, 'failed_preflight')
  assert.equal(pfDisp.usageAttribution?.status, 'failed_preflight')

  const okTask = graph.tree.children.find((c) => c.id === 'task:task_ok')
  const okDisp = okTask?.children.find((c) => c.id === 'disp:ctx_ok_1')
  assert.ok(okDisp)
  assert.equal(okDisp.failedPreflight, undefined)

  const coverage = buildSingleRunCoverage(graph)
  assertNoUndefined(coverage)
  assert.equal(coverage.stateCounts.checkedUnmatched, 0)
  assert.equal(coverage.stateCounts.failedPreflight, 1)

  const detail = buildRunDetailResponse(graph, { detail: 'compact' })
  assertNoUndefined(detail)
  const pfCompact = detail.dispatches?.find((d) => d.dispatchId === 'ctx_pf_1')
  const okCompact = detail.dispatches?.find((d) => d.dispatchId === 'ctx_ok_1')
  assert.equal(pfCompact?.failedPreflight, true)
  assert.ok(okCompact && !('failedPreflight' in okCompact))
})

test('run_e123efd846fb-shaped dispatch_input and process_stopped failures do not steal sessions or inflate wait', () => {
  const baseTs = Date.parse('2026-12-30T02:00:00Z')
  const ws = '/repo/e123'
  // Exact retry session overlaps in time/workspace with preflight failures to test non-stealing
  const retryFile = makeSessionFile({
    sessionId: 'sess-retry-exact',
    provider: 'codex',
    cwd: ws,
    startedAt: baseTs + 10_000,
    endedAt: baseTs + 70_000,
    orcaSessionId: 'orca-retry-exact',
    tokens: 3000,
  })
  // Unrelated standalone session in the same workspace & time window (must NOT be stolen via heuristic)
  const bystanderFile = makeSessionFile({
    sessionId: 'sess-bystander',
    provider: 'codex',
    cwd: ws,
    startedAt: baseTs + 20_000,
    endedAt: baseTs + 50_000,
    tokens: 900,
  })

  const snapshot: RunSnapshot = {
    run: {
      id: 'run_e123efd846fb',
      objective: 'Real shape preflight test',
      created_at: new Date(baseTs).toISOString(),
      updated_at: new Date(baseTs + 1_600_000).toISOString(),
    },
    tasks: [
      {
        id: 'task_a',
        task_title: 'Task A',
        status: 'failed',
        created_at: new Date(baseTs).toISOString(),
        completed_at: new Date(baseTs + 1_584_400).toISOString(),
      },
      {
        id: 'task_a_retry',
        task_title: 'Task A Retry',
        status: 'completed',
        created_at: new Date(baseTs + 10_000).toISOString(),
        completed_at: new Date(baseTs + 70_000).toISOString(),
      },
      {
        id: 'task_b',
        task_title: 'Task B',
        status: 'failed',
        created_at: new Date(baseTs).toISOString(),
        completed_at: new Date(baseTs + 1_584_400).toISOString(),
      },
    ],
    workers: [
      {
        dispatchId: 'ctx_a35fddf1fae5',
        taskId: 'task_a',
        runId: 'run_e123efd846fb',
        workerState: 'stopped',
        dispatchStatus: 'failed',
        projection: {
          provider: { id: 'codex' },
          workspace: { id: ws },
          stage: { worker: 'stopped', dispatch: 'failed', detail: 'process_stopped', activity: 'unknown' },
          evidence: { durable: true, liveStatus: null, lastObservedAt: null },
        },
      },
      {
        dispatchId: 'ctx_retry_ok',
        taskId: 'task_a_retry',
        runId: 'run_e123efd846fb',
        workerState: 'completed',
        dispatchStatus: 'completed',
        resource: { endpointIncarnation: 'structured:orca-retry-exact' },
        projection: {
          provider: { id: 'codex' },
          workspace: { id: ws },
          stage: { worker: 'completed', dispatch: 'completed', activity: 'idle' },
        },
      },
      {
        dispatchId: 'ctx_acaf65b97d37',
        taskId: 'task_b',
        runId: 'run_e123efd846fb',
        workerState: 'stopped',
        dispatchStatus: 'failed',
        projection: {
          provider: { id: 'codex' },
          workspace: { id: ws },
          stage: { worker: 'stopped', dispatch: 'failed', detail: 'dispatch_input' },
          evidence: { durable: true, liveStatus: null, lastObservedAt: null },
        },
      },
    ],
    dispatchesByTask: new Map([
      [
        'task_a',
        {
          id: 'ctx_a35fddf1fae5',
          task_id: 'task_a',
          run_id: 'run_e123efd846fb',
          status: 'failed',
          dispatched_at: new Date(baseTs).toISOString(),
          completed_at: new Date(baseTs + 1_584_400).toISOString(),
        },
      ],
      [
        'task_a_retry',
        {
          id: 'ctx_retry_ok',
          task_id: 'task_a_retry',
          run_id: 'run_e123efd846fb',
          assignee_orca_session_id: 'orca-retry-exact',
          retry_of_dispatch_id: 'ctx_a35fddf1fae5',
          status: 'completed',
          dispatched_at: new Date(baseTs + 10_000).toISOString(),
          completed_at: new Date(baseTs + 70_000).toISOString(),
        },
      ],
      [
        'task_b',
        {
          id: 'ctx_acaf65b97d37',
          task_id: 'task_b',
          run_id: 'run_e123efd846fb',
          status: 'failed',
          dispatched_at: new Date(baseTs).toISOString(),
          completed_at: new Date(baseTs + 1_584_400).toISOString(),
        },
      ],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }

  const graph = buildRunGraph(snapshot, [retryFile, bystanderFile], emptyBindings(), 'all', baseTs + 1_600_000)
  assertNoUndefined(graph)

  assert.equal(graph.summary.dispatchCount, 3)
  assert.equal(graph.summary.exactCount, 1)
  assert.equal(graph.summary.inferredCount, 0)
  assert.equal(graph.summary.unlinkedCount, 0)
  assert.equal(graph.summary.failedPreflightCount, 2)
  assert.equal(graph.summary.waitBreakdown?.workerWaitMs, 0)

  const coverage = buildSingleRunCoverage(graph)
  assert.equal(coverage.stateCounts.checkedUnmatched, 0)
  assert.equal(coverage.stateCounts.failedPreflight, 2)

  // Verify buildRunSummaries separates failedPreflightCount (both with and without resolvedGraphs)
  const rawSummaries = buildRunSummaries([snapshot.run], snapshot.workers, [retryFile, bystanderFile], emptyBindings())
  assertNoUndefined(rawSummaries)
  assert.equal(rawSummaries[0].exactCount, 1)
  assert.equal(rawSummaries[0].inferredCount, 0)
  assert.equal(rawSummaries[0].unlinkedCount, 0)
  assert.equal(rawSummaries[0].failedPreflightCount, 2)

  const cleanRun = { id: 'run_clean', objective: 'Clean', created_at: new Date(baseTs).toISOString() }
  const cleanSummary = buildRunSummaries([cleanRun], [], [], emptyBindings())[0]
  assertNoUndefined(cleanSummary)
  assert.ok(!('failedPreflightCount' in cleanSummary))
})

test('stopped worker that ran with an exact session stays exact and preserves tokens and timing', () => {
  const baseTs = Date.parse('2026-12-30T03:00:00Z')
  const ws = '/repo/stopped-after-work'
  const exactFile = makeSessionFile({
    sessionId: 'sess-ran-then-stopped',
    provider: 'codex',
    cwd: ws,
    startedAt: baseTs,
    endedAt: baseTs + 40_000,
    orcaSessionId: 'orca-ran-then-stopped',
    tokens: 5500,
  })

  const snapshot: RunSnapshot = {
    run: {
      id: 'run_stopped_after_work',
      objective: 'Worker ran then stopped',
      created_at: new Date(baseTs).toISOString(),
      updated_at: new Date(baseTs + 40_000).toISOString(),
    },
    tasks: [
      {
        id: 'task_stopped',
        task_title: 'Ran then stopped',
        status: 'failed',
        created_at: new Date(baseTs).toISOString(),
        completed_at: new Date(baseTs + 40_000).toISOString(),
      },
    ],
    workers: [
      {
        dispatchId: 'ctx_stopped_exact',
        taskId: 'task_stopped',
        runId: 'run_stopped_after_work',
        workerState: 'stopped',
        dispatchStatus: 'failed',
        resource: { endpointIncarnation: 'structured:orca-ran-then-stopped' },
        projection: {
          provider: { id: 'codex' },
          workspace: { id: ws },
          stage: { worker: 'stopped', dispatch: 'failed', detail: 'process_stopped', activity: 'unknown' },
          evidence: { durable: true, liveStatus: null, lastObservedAt: null },
        },
      },
    ],
    dispatchesByTask: new Map([
      [
        'task_stopped',
        {
          id: 'ctx_stopped_exact',
          task_id: 'task_stopped',
          run_id: 'run_stopped_after_work',
          assignee_orca_session_id: 'orca-ran-then-stopped',
          status: 'failed',
          dispatched_at: new Date(baseTs).toISOString(),
          completed_at: new Date(baseTs + 40_000).toISOString(),
        },
      ],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }

  const graph = buildRunGraph(snapshot, [exactFile], emptyBindings(), 'all', baseTs + 50_000)
  assertNoUndefined(graph)

  assert.equal(graph.summary.exactCount, 1)
  assert.equal(graph.summary.failedPreflightCount, 0)
  assert.equal(graph.summary.unlinkedCount, 0)
  assert.equal(graph.summary.tokens, 5500)
  const disp = graph.tree.children[0].children[0]
  assert.equal(disp.confidence, 'exact')
  assert.equal(disp.failedPreflight, undefined)
  assert.equal(disp.activeMs, 40_000)
  assert.equal(disp.tokens, 5500)
})

test('resolveSessionLinks keeps standalone sessions in failed_preflight workspaces as standalone_session', () => {
  const baseTs = Date.parse('2026-12-30T04:00:00Z')
  const wsPfOnly = '/repo/ws-pf-only'
  const wsPfMixed = '/repo/ws-pf-mixed'
  const wsRealUnlinked = '/repo/ws-real-unlinked'

  const soloPfOnly = makeSessionFile({
    sessionId: 'sess-solo-pf-only',
    provider: 'codex',
    cwd: wsPfOnly,
    startedAt: baseTs + 10 * 60_000,
    endedAt: baseTs + 11 * 60_000,
  })
  const soloPfMixed = makeSessionFile({
    sessionId: 'sess-solo-pf-mixed',
    provider: 'codex',
    cwd: wsPfMixed,
    startedAt: baseTs + 10 * 60_000,
    endedAt: baseTs + 11 * 60_000,
  })
  const soloRealUnlinked = makeSessionFile({
    sessionId: 'sess-solo-real-unlinked',
    provider: 'codex',
    cwd: wsRealUnlinked,
    startedAt: baseTs + 10 * 60_000,
    endedAt: baseTs + 11 * 60_000,
  })

  const snapPfOnly: RunSnapshot = {
    run: { id: 'run_pf_only', objective: 'Only preflight failed', created_at: new Date(baseTs).toISOString() },
    tasks: [{ id: 't1', task_title: 'PF', status: 'failed', created_at: new Date(baseTs).toISOString() }],
    workers: [
      {
        dispatchId: 'ctx_pf_only',
        taskId: 't1',
        runId: 'run_pf_only',
        workerState: 'stopped',
        dispatchStatus: 'failed_preflight',
        projection: { provider: { id: 'codex' }, workspace: { id: wsPfOnly }, stage: { dispatch: 'failed_preflight' } },
      },
    ],
    dispatchesByTask: new Map([
      ['t1', { id: 'ctx_pf_only', task_id: 't1', run_id: 'run_pf_only', status: 'failed_preflight', dispatched_at: new Date(baseTs).toISOString() }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }

  const snapMixed: RunSnapshot = {
    run: { id: 'run_pf_mixed', objective: 'Mixed preflight and unlinked', created_at: new Date(baseTs).toISOString() },
    tasks: [
      { id: 'tm1', task_title: 'PF', status: 'failed', created_at: new Date(baseTs).toISOString() },
      { id: 'tm2', task_title: 'Real unlinked', status: 'completed', created_at: new Date(baseTs).toISOString() },
    ],
    workers: [
      {
        dispatchId: 'ctx_mixed_pf',
        taskId: 'tm1',
        runId: 'run_pf_mixed',
        workerState: 'stopped',
        dispatchStatus: 'failed_preflight',
        projection: { provider: { id: 'codex' }, workspace: { id: wsPfMixed }, stage: { dispatch: 'failed_preflight' } },
      },
      {
        dispatchId: 'ctx_mixed_unlinked',
        taskId: 'tm2',
        runId: 'run_pf_mixed',
        workerState: 'completed',
        dispatchStatus: 'completed',
        projection: { provider: { id: 'codex' }, workspace: { id: wsRealUnlinked }, stage: { dispatch: 'completed' } },
      },
    ],
    dispatchesByTask: new Map([
      ['tm1', { id: 'ctx_mixed_pf', task_id: 'tm1', run_id: 'run_pf_mixed', status: 'failed_preflight', dispatched_at: new Date(baseTs).toISOString(), completed_at: new Date(baseTs + 60_000).toISOString() }],
      ['tm2', { id: 'ctx_mixed_unlinked', task_id: 'tm2', run_id: 'run_pf_mixed', status: 'completed', dispatched_at: new Date(baseTs).toISOString(), completed_at: new Date(baseTs + 60_000).toISOString() }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }

  const resolved = resolveSessionLinks({
    files: [soloPfOnly, soloPfMixed, soloRealUnlinked],
    snapshots: [snapPfOnly, snapMixed],
    bindings: emptyBindings(),
    orcaSourceStatus: 'available',
    checkedScope: 'all_runs',
  })

  assert.equal(resolved.links.get('sess-solo-pf-only')?.linkState, 'standalone_session')
  assert.equal(resolved.links.get('sess-solo-pf-mixed')?.linkState, 'standalone_session')
  assert.equal(resolved.links.get('sess-solo-real-unlinked')?.linkState, 'checked_unmatched')
})

test('buildRetroReport and renderRetroMarkdown report failedPreflight separately and omit it when zero', () => {
  const baseTs = Date.parse('2026-12-30T05:00:00Z')
  const ws = '/repo/retro-pf'
  const normalFile = makeSessionFile({
    sessionId: 'sess-retro-ok',
    provider: 'codex',
    cwd: ws,
    startedAt: baseTs + 10_000,
    endedAt: baseTs + 50_000,
    orcaSessionId: 'orca-retro-ok',
    tokens: 2400,
  })
  const pfSnapshot: RunSnapshot = {
    run: { id: 'run_retro_pf', objective: 'Retro with preflight failure', created_at: new Date(baseTs).toISOString() },
    tasks: [
      { id: 't_pf', task_title: 'Preamble rejected', status: 'failed', created_at: new Date(baseTs).toISOString() },
      { id: 't_ok', task_title: 'Completed task', status: 'completed', created_at: new Date(baseTs + 10_000).toISOString() },
    ],
    workers: [
      {
        dispatchId: 'ctx_preamble_rejected',
        taskId: 't_pf',
        runId: 'run_retro_pf',
        workerState: 'stopped',
        dispatchStatus: 'failed',
        projection: { provider: { id: 'codex' }, workspace: { id: ws }, stage: { dispatch: 'failed', worker: 'stopped' } },
      },
      {
        dispatchId: 'ctx_retro_ok',
        taskId: 't_ok',
        runId: 'run_retro_pf',
        workerState: 'completed',
        dispatchStatus: 'completed',
        resource: { endpointIncarnation: 'structured:orca-retro-ok' },
        projection: { provider: { id: 'codex' }, workspace: { id: ws }, stage: { dispatch: 'completed' } },
      },
    ],
    dispatchesByTask: new Map([
      ['t_pf', { id: 'ctx_preamble_rejected', task_id: 't_pf', run_id: 'run_retro_pf', assignee_orca_session_id: 'orca-retro-ok', status: 'failed', dispatched_at: new Date(baseTs).toISOString(), completed_at: new Date(baseTs + 50_000).toISOString() }],
      ['t_ok', { id: 'ctx_retro_ok', task_id: 't_ok', run_id: 'run_retro_pf', assignee_orca_session_id: 'orca-retro-ok', status: 'completed', dispatched_at: new Date(baseTs + 10_000).toISOString(), completed_at: new Date(baseTs + 50_000).toISOString() }],
    ]),
    workerDetailsByDispatch: new Map([
      ['ctx_preamble_rejected', { dispatchId: 'ctx_preamble_rejected', lastError: 'preamble was not delivered' }],
    ]),
    gates: [],
    warnings: [],
  }

  const pfGraph = buildRunGraph(pfSnapshot, [normalFile], emptyBindings(), 'all', baseTs + 60_000)
  assertNoUndefined(pfGraph)
  assert.equal(pfGraph.summary.failedPreflightCount, 1)
  assert.equal(pfGraph.summary.exactCount, 1)

  const pfReport = buildRetroReport({
    subjectType: 'run',
    subjectId: 'run_retro_pf',
    subjectLabel: 'Retro with preflight failure',
    files: [normalFile],
    graph: pfGraph,
    locale: 'en',
  })
  assertNoUndefined(pfReport)
  assert.deepEqual(pfReport.subject.linkCounts, { exact: 1, inferred: 0, unlinked: 0, failedPreflight: 1 })
  assert.ok(!pfReport.breakdowns.bottlenecks.some((b) => b.nodeId === 'disp:ctx_preamble_rejected'))
  const mdEn = renderRetroMarkdown(pfReport)
  assert.match(mdEn, /failedPreflight=1/)

  const pfReportZh = buildRetroReport({
    subjectType: 'run',
    subjectId: 'run_retro_pf',
    subjectLabel: 'Retro with preflight failure',
    files: [normalFile],
    graph: pfGraph,
    locale: 'zh',
  })
  const mdZh = renderRetroMarkdown(pfReportZh)
  assert.match(mdZh, /启动前失败=1/)

  const cleanReport = buildRetroReport({
    subjectType: 'scope',
    subjectId: 'scope:all',
    subjectLabel: 'Clean scope',
    files: [normalFile],
    linkCounts: { exact: 1, inferred: 0, unlinked: 0 },
    locale: 'en',
  })
  assertNoUndefined(cleanReport)
  assert.deepEqual(cleanReport.subject.linkCounts, { exact: 1, inferred: 0, unlinked: 0 })
  assert.ok(!('failedPreflight' in cleanReport.subject.linkCounts))
  assert.ok(!renderRetroMarkdown(cleanReport).includes('failedPreflight='))
})

test('OrcaCliCollector.getRunSnapshot fetches worker-show lastError on failed workers and classifies preflight failure', async () => {
  const baseTs = Date.parse('2026-12-30T06:00:00Z')
  const startIso = new Date(baseTs).toISOString()
  const endIso = new Date(baseTs + 30_000).toISOString()
  const workerShowIds: string[] = []

  const collector = new OrcaCliCollector(async (args) => {
    if (args[1] === 'run-show') {
      return { ok: true, result: { run: { id: 'run_ws_pf', objective: 'Worker-show failed error', created_at: startIso, updated_at: endIso } } }
    }
    if (args[1] === 'task-list') {
      return {
        ok: true,
        result: {
          tasks: [
            { id: 't_pf_show', task_title: 'Failed preamble', status: 'failed', created_at: startIso, completed_at: endIso },
            { id: 't_active', task_title: 'Active worker', status: 'in_progress', created_at: startIso },
          ],
        },
      }
    }
    if (args[1] === 'gate-list') return { ok: true, result: { gates: [] } }
    if (args[1] === 'worker-list') {
      return {
        ok: true,
        result: {
          workers: [
            {
              dispatchId: 'ctx_pf_show',
              taskId: 't_pf_show',
              runId: 'run_ws_pf',
              workerState: 'stopped',
              dispatchStatus: 'failed',
              projection: { provider: { id: 'codex' }, workspace: { id: '/repo/pf' }, stage: { dispatch: 'failed', worker: 'stopped' } },
            },
            {
              dispatchId: 'ctx_active',
              taskId: 't_active',
              runId: 'run_ws_pf',
              workerState: 'working',
              dispatchStatus: 'dispatched',
              projection: { provider: { id: 'codex' }, workspace: { id: '/repo/pf' }, stage: { dispatch: 'dispatched', worker: 'working', activity: 'working' } },
            },
          ],
          page: { hasMore: false, nextCursor: null },
        },
      }
    }
    if (args[1] === 'dispatch-show') {
      const taskId = args[args.indexOf('--task') + 1]
      const dispatchId = taskId === 't_pf_show' ? 'ctx_pf_show' : 'ctx_active'
      return {
        ok: true,
        result: {
          dispatch: {
            id: dispatchId,
            task_id: taskId,
            run_id: 'run_ws_pf',
            status: taskId === 't_pf_show' ? 'failed' : 'dispatched',
            dispatched_at: startIso,
            ...(taskId === 't_pf_show' ? { completed_at: endIso } : {}),
          },
        },
      }
    }
    if (args[1] === 'worker-show') {
      const dispatchId = args[args.indexOf('--dispatch') + 1]
      workerShowIds.push(dispatchId)
      if (dispatchId === 'ctx_pf_show') {
        return {
          ok: true,
          result: {
            state: 'stopped',
            stage: 'preamble',
            lastError: 'The dispatch preamble was not delivered to the worker session.',
          },
        }
      }
      return { ok: true, result: { state: 'working', stage: 'running', lastError: null } }
    }
    return { ok: true, result: {} }
  })

  const snap = await collector.getRunSnapshot('run_ws_pf', true)
  assert.deepEqual(workerShowIds, ['ctx_active', 'ctx_pf_show'])
  assert.equal(
    snap.workerDetailsByDispatch.get('ctx_pf_show')?.lastError,
    'The dispatch preamble was not delivered to the worker session.'
  )

  const graph = buildRunGraph(snap, [], emptyBindings(), 'all', baseTs + 40_000)
  assertNoUndefined(graph)
  assert.equal(graph.summary.failedPreflightCount, 1)
  const pfDisp = graph.tree.children.find((c) => c.id === 'task:t_pf_show')?.children[0]
  assert.ok(pfDisp)
  assert.equal(pfDisp.status, 'failed_preflight')
  assert.equal(pfDisp.failedPreflight, true)
  assert.equal(pfDisp.waitMs, 0)
})

test('detectPreflightFailure does not misclassify "preflight passed; build failed"', () => {
  const res = detectPreflightFailure({
    worker: {
      dispatchId: 'ctx_build_fail',
      taskId: 't_build_fail',
      runId: 'run_build_fail',
      workerState: 'stopped',
      dispatchStatus: 'failed',
      projection: { provider: { id: 'codex' }, workspace: { id: '/repo/bf' }, stage: { dispatch: 'failed', worker: 'stopped' } },
    },
    detail: {
      id: 'ctx_build_fail',
      task_id: 't_build_fail',
      run_id: 'run_build_fail',
      status: 'failed',
      last_failure: 'preflight passed; build failed',
    },
    workerDetail: {
      dispatchId: 'ctx_build_fail',
      lastError: 'preflight passed; build failed',
    },
    hasExactSession: false,
  })
  assert.deepEqual(res, { isPreflight: false, reason: null })
})
