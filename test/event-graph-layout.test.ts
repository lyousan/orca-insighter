import fs from 'node:fs'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { buildRunGraph, buildSessionSubagentGraph } from '../src/domain/join'
import type { ParsedSessionFile } from '../src/domain/model'
import {
  computeEventGraphLayout,
  mapSelectionForLoopMode,
  resolveProjectedNodeId,
  type EventGraphLayoutNode,
  type EventGraphLayoutPill,
  type EventGraphLayoutResult,
} from '../src/panel/event-graph-layout'
import type { EventGraphDto, EventNodeDto } from '../src/protocol'
import type { RunSnapshot } from '../src/worker/collectors/orca-cli'
import { RuntimeTracker } from '../src/worker/store/runtime-tracker'

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

function pillRect(p: EventGraphLayoutPill): Rect {
  return { x: p.x - p.w / 2, y: p.y - p.h / 2, w: p.w, h: p.h }
}

function rectsOverlap(a: Rect, b: Rect, eps = 0.01): boolean {
  return a.x < b.x + b.w - eps && a.x + a.w > b.x + eps && a.y < b.y + b.h - eps && a.y + a.h > b.y + eps
}

function assertLayoutInvariants(layout: EventGraphLayoutResult, label: string): void {
  const nodeIds = new Set(layout.nodes.map((n) => n.id))
  assert.equal(nodeIds.size, layout.nodes.length, `[${label}] duplicate node IDs`)

  // 1. Node-node zero overlap
  for (let i = 0; i < layout.nodes.length; i++) {
    const a = layout.nodes[i]
    assert.ok(Number.isFinite(a.x) && Number.isFinite(a.y) && a.w > 0 && a.h > 0, `[${label}] invalid box for ${a.id}`)
    assert.ok(a.x >= 0 && a.y >= 0, `[${label}] negative coords for ${a.id}`)
    assert.ok(a.x + a.w <= layout.stageWidth + 1, `[${label}] node ${a.id} overflows stageWidth`)
    assert.ok(a.y + a.h <= layout.stageHeight + 1, `[${label}] node ${a.id} overflows stageHeight`)
    for (let j = i + 1; j < layout.nodes.length; j++) {
      const b = layout.nodes[j]
      assert.ok(
        !rectsOverlap(a, b),
        `[${label}] node overlap: ${a.id}(${a.x},${a.y},${a.w},${a.h}) vs ${b.id}(${b.x},${b.y},${b.w},${b.h})`
      )
    }
  }

  // 2. Pill-node and pill-pill zero overlap
  for (let i = 0; i < layout.pills.length; i++) {
    const p = layout.pills[i]
    const pr = pillRect(p)
    assert.ok(nodeIds.has(p.targetNodeId), `[${label}] pill ${p.id} invalid target ${p.targetNodeId}`)
    for (const n of layout.nodes) {
      assert.ok(
        !rectsOverlap(pr, n),
        `[${label}] pill ${p.id}("${p.text}") overlaps node ${n.id}: pill=(${pr.x.toFixed(1)},${pr.y.toFixed(1)},${pr.w},${pr.h}) node=(${n.x},${n.y},${n.w},${n.h})`
      )
    }
    for (let j = i + 1; j < layout.pills.length; j++) {
      const q = layout.pills[j]
      const qr = pillRect(q)
      assert.ok(
        !rectsOverlap(pr, qr),
        `[${label}] pill overlap: ${p.id}("${p.text}") vs ${q.id}("${q.text}")`
      )
    }
  }

  // 3. Monotonic vertical time: a.ts < b.ts => a.y <= b.y
  for (const a of layout.nodes) {
    for (const b of layout.nodes) {
      if (a.ts < b.ts) {
        assert.ok(
          a.y <= b.y + 0.01,
          `[${label}] time monotonicity violated: ${a.id}(ts=${a.ts},y=${a.y}) below ${b.id}(ts=${b.ts},y=${b.y})`
        )
      }
    }
  }

  // 4. Valid edge endpoints & self-loop consistency
  for (const e of layout.edges) {
    assert.ok(nodeIds.has(e.from), `[${label}] edge ${e.id} missing from=${e.from}`)
    assert.ok(nodeIds.has(e.to), `[${label}] edge ${e.id} missing to=${e.to}`)
    assert.ok(e.d.startsWith('M '), `[${label}] edge ${e.id} invalid SVG path`)
    if (e.from === e.to) {
      assert.equal(e.isSelfLoop, true, `[${label}] edge ${e.id} is self-edge without isSelfLoop=true`)
    } else {
      assert.equal(e.isSelfLoop, false, `[${label}] edge ${e.id} has isSelfLoop=true for distinct endpoints`)
    }
  }
}

function makeNode(overrides: Partial<EventNodeDto> & Pick<EventNodeDto, 'id' | 'ts' | 'kind' | 'title'>): EventNodeDto {
  return {
    durationMs: 0,
    source: 'codex_v7',
    confidence: 'exact',
    action: null,
    agent: null,
    provider: 'codex',
    model: 'gpt-5',
    tokens: null,
    contextPct: null,
    timingSplit: { llmMs: 0, toolMs: 0, waitMs: 0 },
    linkedNodeId: null,
    loopId: null,
    roundLabel: null,
    suspiciousFlags: [],
    l2Evidence: [],
    ...overrides,
  }
}

/**
 * Rich P06 fixture: 4-way parallel fork, early-exit bypass, Gate wait_gap,
 * internal_error_streak x5, and cross_agent_rework ping-pong (3 rounds, 1 inferred edge).
 */
function buildRichP06Fixture(): EventGraphDto {
  const t0 = Date.parse('2026-12-30T06:00:00Z')
  const nodes: EventNodeDto[] = [
    makeNode({ id: 'start', ts: t0, kind: 'milestone', source: 'orca_cli', provider: null, model: null, title: 'Run start', linkedNodeId: 'run:r1' }),
    makeNode({ id: 'fork1', ts: t0 + 2_000, kind: 'fork', source: 'derived', provider: null, model: null, title: 'Fork (4)', linkedNodeId: 'run:r1' }),
    makeNode({ id: 'w1', ts: t0 + 4_000, durationMs: 130_000, kind: 'span', title: 'impl-oauth', agent: 'impl-oauth', tokens: 62_000, contextPct: 54, timingSplit: { llmMs: 75_000, toolMs: 43_000, waitMs: 12_000 }, linkedNodeId: 'disp:d1' }),
    makeNode({ id: 'w2', ts: t0 + 4_000, durationMs: 108_000, kind: 'span', title: 'impl-refresh', agent: 'impl-refresh', tokens: 41_000, contextPct: 61, timingSplit: { llmMs: 33_000, toolMs: 69_000, waitMs: 6_000 }, linkedNodeId: 'disp:d2' }),
    makeNode({ id: 'w3', ts: t0 + 5_000, durationMs: 92_000, kind: 'span', provider: 'pi', model: 'sonnet-4', title: 'impl-tests', agent: 'impl-tests', source: 'pi_v7', tokens: 38_000, contextPct: 68, timingSplit: { llmMs: 66_000, toolMs: 22_000, waitMs: 4_000 }, linkedNodeId: 'disp:d3', suspiciousFlags: [{ ruleId: 'context_health.compaction_or_cache_cliff', severity: 'warn', threshold: 'cache drop >= 40pp', observed: '-65pp (84% -> 19%)', reason: 'Pi model_change cache cliff' }] }),
    makeNode({ id: 'w4', ts: t0 + 5_000, durationMs: 42_000, kind: 'span', provider: 'agy', model: 'gemini-3-flash', title: 'sub:schema-audit', agent: 'subagent', source: 'agy_v7', tokens: 14_000, contextPct: 22, timingSplit: { llmMs: 19_000, toolMs: 23_000, waitMs: 0 }, linkedNodeId: 'sub:s4' }),
    makeNode({ id: 'err1', ts: t0 + 29_000, durationMs: 40_000, kind: 'error_pulse', title: 'vitest error x5', agent: 'impl-refresh', linkedNodeId: 'disp:d2', loopId: 'loop_err_1', roundLabel: '5x', suspiciousFlags: [{ ruleId: 'rework_errors.tool_error_streak', severity: 'critical', threshold: '>= 5 consecutive', observed: '5 consecutive failures', reason: 'vitest failed 5 times' }], l2Evidence: [{ ts: t0 + 29_000, msg: 'vitest exit=1 (x5)', durationMs: 40_000, level: 'err' }] }),
    makeNode({ id: 'gate1', ts: t0 + 134_000, durationMs: 252_000, kind: 'wait_gap', source: 'orca_cli', provider: null, model: null, title: 'Gate: token compat', action: 'gate_wait', timingSplit: { llmMs: 0, toolMs: 0, waitMs: 252_000 }, linkedNodeId: 'task:t1', suspiciousFlags: [{ ruleId: 'time_parallelism.wait_or_preflight_block', severity: 'critical', threshold: 'open or >= 120s', observed: '4m12s', reason: 'Human gate waited 4m12s' }], l2Evidence: [{ ts: t0 + 134_000, msg: 'gate-create #g-04', durationMs: 252_000, level: 'err' }] }),
    makeNode({ id: 'rev', ts: t0 + 390_000, durationMs: 54_000, kind: 'span', title: 'Reviewer', agent: 'reviewer', tokens: 26_000, contextPct: 38, timingSplit: { llmMs: 38_000, toolMs: 16_000, waitMs: 0 }, linkedNodeId: 'disp:d_rev' }),
    makeNode({ id: 'imp', ts: t0 + 391_000, durationMs: 75_000, kind: 'span', title: 'impl-rework', agent: 'impl-refresh', confidence: 'inferred', tokens: 34_000, contextPct: 89, timingSplit: { llmMs: 47_000, toolMs: 28_000, waitMs: 0 }, linkedNodeId: 'disp:d_imp', l2Evidence: [{ ts: t0 + 391_000, msg: 'Inferred link: heuristic_time_window', durationMs: null, level: 'info' }] }),
    makeNode({ id: 'ho1', ts: t0 + 444_000, kind: 'handoff', source: 'orca_inbox', provider: null, model: null, title: 'Must Fix #1', loopId: 'loop_pp_1', roundLabel: 'R1', suspiciousFlags: [{ ruleId: 'rework_errors.ping_pong_loop', severity: 'warn', threshold: '>= 2 rounds', observed: '2 rounds (2⇄2)', reason: 'Bidirectional rework' }] }),
    makeNode({ id: 'ho2', ts: t0 + 470_000, kind: 'handoff', source: 'orca_inbox', provider: null, model: null, confidence: 'inferred', title: 'Fix #1', loopId: 'loop_pp_1', roundLabel: 'R1' }),
    makeNode({ id: 'ho3', ts: t0 + 500_000, kind: 'handoff', source: 'orca_inbox', provider: null, model: null, title: 'Must Fix #2', loopId: 'loop_pp_1', roundLabel: 'R2' }),
    makeNode({ id: 'ho4', ts: t0 + 530_000, kind: 'handoff', source: 'orca_inbox', provider: null, model: null, confidence: 'inferred', title: 'Fix #2', loopId: 'loop_pp_1', roundLabel: 'R2', suspiciousFlags: [{ ruleId: 'rework_errors.ping_pong_loop', severity: 'warn', threshold: '>= 2 rounds', observed: '2 rounds (2⇄2)', reason: 'Bidirectional rework' }] }),
    makeNode({ id: 'end', ts: t0 + 560_000, kind: 'milestone', source: 'orca_cli', provider: null, model: null, title: 'End', linkedNodeId: 'run:r1' }),
  ]

  return {
    subjectId: 'r1',
    nodes,
    edges: [
      { id: 'e0', from: 'start', to: 'fork1', strength: 'causal', kind: 'fork', label: 'Fork ×4', loopId: null },
      { id: 'e1', from: 'fork1', to: 'w1', strength: 'causal', kind: 'fork', label: null, loopId: null },
      { id: 'e2', from: 'fork1', to: 'w2', strength: 'causal', kind: 'fork', label: null, loopId: null },
      { id: 'e3', from: 'fork1', to: 'w3', strength: 'causal', kind: 'fork', label: null, loopId: null },
      { id: 'e4', from: 'fork1', to: 'w4', strength: 'causal', kind: 'fork', label: null, loopId: null },
      { id: 'e5', from: 'w2', to: 'err1', strength: 'causal', kind: 'dep', label: '5x err', loopId: 'loop_err_1' },
      { id: 'e6', from: 'w1', to: 'gate1', strength: 'causal', kind: 'dep', label: null, loopId: null },
      { id: 'e7', from: 'w2', to: 'gate1', strength: 'causal', kind: 'dep', label: null, loopId: null },
      { id: 'e8', from: 'w3', to: 'gate1', strength: 'causal', kind: 'dep', label: null, loopId: null },
      // Early-exit bypass straight from w4 to rev skipping gate1!
      { id: 'e9', from: 'w4', to: 'rev', strength: 'causal', kind: 'dep', label: 'early exit', loopId: null },
      { id: 'e10', from: 'gate1', to: 'rev', strength: 'causal', kind: 'dep', label: null, loopId: null },
      { id: 'e11', from: 'rev', to: 'ho1', strength: 'causal', kind: 'inbox', label: 'Must Fix #1', loopId: 'loop_pp_1' },
      { id: 'e12', from: 'ho1', to: 'imp', strength: 'causal', kind: 'inbox', label: null, loopId: 'loop_pp_1' },
      { id: 'e13', from: 'imp', to: 'ho2', strength: 'inferred', kind: 'inbox', label: 'Fix #1', loopId: 'loop_pp_1' },
      { id: 'e14', from: 'ho2', to: 'rev', strength: 'inferred', kind: 'inbox', label: null, loopId: 'loop_pp_1' },
      { id: 'e15', from: 'rev', to: 'ho3', strength: 'causal', kind: 'inbox', label: 'Must Fix #2', loopId: 'loop_pp_1' },
      { id: 'e16', from: 'ho3', to: 'imp', strength: 'causal', kind: 'inbox', label: null, loopId: 'loop_pp_1' },
      { id: 'e17', from: 'imp', to: 'ho4', strength: 'inferred', kind: 'inbox', label: 'Fix #2', loopId: 'loop_pp_1' },
      { id: 'e18', from: 'ho4', to: 'rev', strength: 'inferred', kind: 'inbox', label: null, loopId: 'loop_pp_1' },
      { id: 'e19', from: 'rev', to: 'end', strength: 'causal', kind: 'dep', label: 'Approve', loopId: null },
    ],
    loops: [
      { id: 'loop_err_1', kind: 'internal_error_streak', nodeIds: ['err1'], rounds: 5, durationMs: 40_000, tokens: 0, hasInferredEdge: false, summary: 'vitest: 5 consecutive errors' },
      { id: 'loop_pp_1', kind: 'cross_agent_rework', nodeIds: ['ho1', 'ho2', 'ho3', 'ho4'], rounds: 2, durationMs: 86_000, tokens: 0, hasInferredEdge: true, summary: 'Ping-pong: 2 rounds (2⇄2)' },
    ],
    criticalPath: {
      nodeIds: ['start', 'fork1', 'w1', 'gate1', 'rev', 'ho3', 'imp', 'end'],
      edgeIds: ['e0', 'e1', 'e6', 'e10', 'e15', 'e16', 'e19'],
      totalDurationMs: 511_000,
      sharePct: 91.2,
      hasInferredSegments: true,
    },
    topIssues: [
      { nodeId: 'err1', loopId: 'loop_err_1', kind: 'error', label: 'vitest x5' },
      { nodeId: 'ho4', loopId: 'loop_pp_1', kind: 'loop', label: 'Ping-pong 2r' },
      { nodeId: 'gate1', loopId: null, kind: 'wait', label: 'Gate 4m12s' },
    ],
    coverage: { inboxAvailable: true, hasLegacyV6Files: false, truncated: false },
  }
}

/**
 * Rework dispatch chain fixture (loop_rw_*) with 3 dispatches in one chain.
 */
function buildReworkChainFixture(): EventGraphDto {
  const t0 = Date.parse('2026-12-30T07:00:00Z')
  return {
    subjectId: 'rw1',
    nodes: [
      makeNode({ id: 's', ts: t0, kind: 'milestone', source: 'orca_cli', provider: null, model: null, title: 'Start' }),
      makeNode({ id: 'd1', ts: t0 + 1_000, durationMs: 40_000, kind: 'span', title: 'Impl R1', agent: 'implementer', tokens: 20_000, linkedNodeId: 'disp:1', loopId: 'loop_rw_1', roundLabel: 'R1' }),
      makeNode({ id: 'd2', ts: t0 + 42_000, durationMs: 50_000, kind: 'span', title: 'Impl R2', agent: 'implementer', tokens: 25_000, confidence: 'inferred', linkedNodeId: 'disp:2', loopId: 'loop_rw_1', roundLabel: 'R2', suspiciousFlags: [{ ruleId: 'rework_errors.ping_pong_loop', severity: 'warn', threshold: '>= 2 rework rounds', observed: '2 rework hops', reason: 'Rework chain' }] }),
      makeNode({ id: 'd3', ts: t0 + 94_000, durationMs: 30_000, kind: 'span', title: 'Impl R3', agent: 'implementer', tokens: 18_000, linkedNodeId: 'disp:3', loopId: 'loop_rw_1', roundLabel: 'R3' }),
      makeNode({ id: 'e', ts: t0 + 130_000, kind: 'milestone', source: 'orca_cli', provider: null, model: null, title: 'End' }),
    ],
    edges: [
      { id: 're0', from: 's', to: 'd1', strength: 'causal', kind: 'dep', label: null, loopId: null },
      { id: 're1', from: 'd1', to: 'd2', strength: 'inferred', kind: 'follow_up', label: 'follow_up', loopId: 'loop_rw_1' },
      { id: 're2', from: 'd2', to: 'd3', strength: 'causal', kind: 'retry', label: 'retry', loopId: 'loop_rw_1' },
      { id: 're3', from: 'd3', to: 'e', strength: 'causal', kind: 'dep', label: null, loopId: null },
    ],
    loops: [
      { id: 'loop_rw_1', kind: 'cross_agent_rework', nodeIds: ['d1', 'd2', 'd3'], rounds: 2, durationMs: 123_000, tokens: 63_000, hasInferredEdge: true, summary: 'Rework chain: 2 rounds across 3 dispatches' },
    ],
    criticalPath: { nodeIds: ['s', 'd1', 'd2', 'd3', 'e'], edgeIds: ['re0', 're1', 're2', 're3'], totalDurationMs: 120_000, sharePct: 92.3, hasInferredSegments: true },
    topIssues: [{ nodeId: 'd2', loopId: 'loop_rw_1', kind: 'loop', label: 'Rework 2r' }],
    coverage: { inboxAvailable: true, hasLegacyV6Files: false, truncated: false },
  }
}

/**
 * Real Wave 1 buildRunGraph + buildSessionSubagentGraph integration fixtures.
 */
function buildWave1IntegrationGraphs(): EventGraphDto[] {
  const t0 = Date.parse('2026-12-30T08:00:00Z')
  const ws = '/repo/layout-int'
  const mkFile = (sid: string, schemaVersion: number, startOffset: number, endOffset: number, extra?: Partial<ParsedSessionFile>): ParsedSessionFile => ({
    schemaVersion,
    filePath: `/tmp/${sid}.jsonl`,
    provider: 'codex',
    mtimeMs: t0 + endOffset,
    size: 2048,
    byteOffset: 2048,
    parseErrors: 0,
    session: {
      provider: 'codex',
      sessionId: sid,
      parentSessionId: null,
      orcaSessionId: `orca_${sid}`,
      cwd: ws,
      branch: 'main',
      title: sid,
      models: ['gpt-5'],
      contextWindow: 200_000,
      peakContextUsed: 32_000,
      transcriptBytes: 2048,
      artifactsBytes: 0,
      startedAt: t0 + startOffset,
      endedAt: t0 + endOffset,
      lastStatus: 'completed',
    },
    requests: [],
    turns: [{ startedAt: t0 + startOffset, endedAt: t0 + endOffset, llmMs: 10_000, toolMs: 5_000, inTurnWaitMs: 0, models: ['gpt-5'] }],
    ...extra,
  })

  const f1 = mkFile('s1', 7, 0, 60_000, {
    sessionEvents: [{ kind: 'tool_error_streak', ts: t0 + 10_000, endTs: t0 + 25_000, count: 4, toolName: 'bash' }],
  })
  const f2 = mkFile('s2', 6, 1_000, 90_000) // legacy v6!
  const snap: RunSnapshot = {
    run: { id: 'run_int', objective: 'Integration layout test', created_at: t0, updated_at: t0 + 120_000 },
    tasks: [
      { id: 't1', run_id: 'run_int', task_title: 'Task 1', deps: [], status: 'completed', created_at: t0, completed_at: t0 + 60_000 },
      { id: 't2', run_id: 'run_int', task_title: 'Task 2', deps: [], status: 'completed', created_at: t0 + 1_000, completed_at: t0 + 90_000 },
    ],
    workers: [
      { dispatchId: 'd1', taskId: 't1', runId: 'run_int', workerState: 'settled', projection: { provider: { id: 'codex' }, workspace: { id: ws } } },
      { dispatchId: 'd2', taskId: 't2', runId: 'run_int', workerState: 'settled', projection: { provider: { id: 'codex' }, workspace: { id: ws } } },
    ],
    dispatchesByTask: new Map([
      ['t1', { id: 'd1', task_id: 't1', run_id: 'run_int', assignee_orca_session_id: 'orca_s1', dispatched_at: t0, completed_at: t0 + 60_000 }],
      ['t2', { id: 'd2', task_id: 't2', run_id: 'run_int', assignee_orca_session_id: 'orca_s2', dispatched_at: t0 + 1_000, completed_at: t0 + 90_000 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [{ id: 'g1', task_id: 't1', status: 'resolved', title: 'Approve', created_at: t0 + 91_000, resolved_at: t0 + 250_000 }],
    warnings: [],
    inboxAvailable: true,
    inboxMessages: [],
  }
  const runGraph = buildRunGraph(snap, [f1, f2], new RuntimeTracker().snapshot(), 'all', t0 + 260_000)

  const root = mkFile('sw_root', 7, 0, 100_000)
  const subA = mkFile('sw_a', 7, 5_000, 60_000, { session: { ...root.session, sessionId: 'sw_a', parentSessionId: 'sw_root', orcaSessionId: null, startedAt: t0 + 5_000, endedAt: t0 + 60_000 } })
  const subB = mkFile('sw_b', 7, 6_000, 70_000, { session: { ...root.session, sessionId: 'sw_b', parentSessionId: 'sw_root', orcaSessionId: null, startedAt: t0 + 6_000, endedAt: t0 + 70_000 } })
  const swarmGraph = buildSessionSubagentGraph('sw_root', [root, subA, subB], new RuntimeTracker().snapshot(), 'all', t0 + 110_000)

  return [runGraph.eventGraph!, swarmGraph!.eventGraph!]
}

test('P06: cycle and unrolled projections satisfy zero overlap, monotonic time, and valid endpoints', () => {
  const rich = buildRichP06Fixture()
  const rw = buildReworkChainFixture()
  const nonAdjacentPp: EventGraphDto = {
    ...rich,
    subjectId: 'non_adj',
    nodes: [
      ...rich.nodes.slice(0, 9),
      // Insert an unrelated node strictly between rev (t0+390s) and imp (t0+420s)
      makeNode({ id: 'mid_x', ts: Date.parse('2026-12-30T06:06:40Z'), kind: 'milestone', source: 'orca_cli', provider: null, model: null, title: 'Mid checkpoint' }),
      { ...rich.nodes[9], ts: Date.parse('2026-12-30T06:07:00Z') },
      ...rich.nodes.slice(10),
    ],
  }
  const [intRun, intSwarm] = buildWave1IntegrationGraphs()

  for (const [name, graph] of [
    ['rich', rich],
    ['rework_chain', rw],
    ['non_adjacent_pp', nonAdjacentPp],
    ['wave1_run', intRun],
    ['wave1_swarm', intSwarm],
  ] as const) {
    const cycle = computeEventGraphLayout(graph, { loopMode: 'cycle' })
    const unrolled = computeEventGraphLayout(graph, { loopMode: 'unrolled' })
    assertLayoutInvariants(cycle, `${name}:cycle`)
    assertLayoutInvariants(unrolled, `${name}:unrolled`)
  }
})

test('P08: cycle mode renders self-loop & bidirectional cycle arcs; unrolled mode flattens staircase & preserves selection', () => {
  const rich = buildRichP06Fixture()
  const cycle = computeEventGraphLayout(rich, { loopMode: 'cycle', locale: 'en' })
  const cycleZh = computeEventGraphLayout(rich, { loopMode: 'cycle', locale: 'zh' })
  const unrolled = computeEventGraphLayout(rich, { loopMode: 'unrolled', locale: 'en' })

  // Locale option eliminates hardcoded Chinese in EN mode
  assert.ok(cycle.pills.every((p) => !/[\u4e00-\u9fff]/.test(p.text)), `Expected no Chinese characters in EN pills, got: ${cycle.pills.map((p) => p.text).join(', ')}`)
  assert.ok(cycleZh.pills.some((p) => p.text.includes('推断')), 'Expected ZH return pill to include 推断')

  // Cycle mode folds error_pulse into w2 as self-loop
  const selfLoop = cycle.edges.find((e) => e.isSelfLoop)
  assert.ok(selfLoop, 'Expected self-loop edge in cycle mode')
  assert.equal(selfLoop!.from, 'w2')
  assert.equal(resolveProjectedNodeId(cycle, 'err1'), 'w2')
  const w2Cycle = cycle.nodes.find((n) => n.id === 'w2')!
  assert.equal(w2Cycle.hasSelfLoop, true)
  assert.ok(w2Cycle.suspiciousFlags.some((f) => f.ruleId === 'rework_errors.tool_error_streak'))

  // Cycle mode renders bidirectional cycle arcs between rev and imp
  const revToImp = cycle.edges.find((e) => e.isCycle && e.from === 'rev' && e.to === 'imp')
  const impToRev = cycle.edges.find((e) => e.isCycle && e.from === 'imp' && e.to === 'rev')
  assert.ok(revToImp && impToRev, 'Expected bidirectional cycle edges between rev and imp')
  assert.equal(impToRev!.strength, 'inferred', 'Expected return cycle arc to preserve inferred strength')
  assert.equal(cycle.regions.length, 1)
  assert.equal(cycle.regions[0].toggleTarget, 'unrolled')

  // Unrolled mode keeps error_pulse & handoff nodes explicit and descending in staircase
  assert.ok(unrolled.nodes.some((n) => n.id === 'err1' && n.kind === 'error_pulse'))
  const staircaseNodes = ['ho1', 'ho2', 'ho3', 'ho4'].map((id) => unrolled.nodes.find((n) => n.id === id)!)
  assert.ok(staircaseNodes.every(Boolean))
  for (let i = 1; i < staircaseNodes.length; i++) {
    assert.ok(staircaseNodes[i].y > staircaseNodes[i - 1].y, `Expected staircase row ${i} strictly below row ${i - 1}`)
    assert.notEqual(
      Math.round(staircaseNodes[i].x),
      Math.round(staircaseNodes[i - 1].x),
      'Expected staircase nodes to alternate columns'
    )
    assert.ok(
      unrolled.edges.some((e) => e.from === staircaseNodes[i - 1].id && e.to === staircaseNodes[i].id),
      `Expected sequential staircase edge ${staircaseNodes[i - 1].id} -> ${staircaseNodes[i].id}`
    )
  }
  assert.ok(
    !unrolled.edges.some((e) => e.from === 'rev' && e.to === 'ho3'),
    'Expected repetitive middle ping-pong edge rev -> ho3 to be replaced by staircase ladder'
  )
  assert.equal(unrolled.regions.length, 1)
  assert.equal(unrolled.regions[0].toggleTarget, 'cycle')

  // Rework dispatch chain (loop_rw_*) aggregates into 2 nodes in cycle mode & preserves selection
  const rw = buildReworkChainFixture()
  const rwCycle = computeEventGraphLayout(rw, { loopMode: 'cycle' })
  const rwUnrolled = computeEventGraphLayout(rw, { loopMode: 'unrolled' })
  const rwAggs = rwCycle.nodes.filter((n: EventGraphLayoutNode) => n.isCycleAggregate)
  assert.equal(rwAggs.length, 2, 'Expected 2 aggregate cycle nodes for rework dispatch chain')
  assert.ok(rwCycle.edges.some((e) => e.isCycle && e.from === rwAggs[0].id && e.to === rwAggs[1].id))
  assert.ok(rwCycle.edges.some((e) => e.isCycle && e.from === rwAggs[1].id && e.to === rwAggs[0].id))

  const mappedToUnrolled = mapSelectionForLoopMode(rw, rwAggs[1].id, rwCycle, rwUnrolled)
  assert.ok(mappedToUnrolled === 'd2' || mappedToUnrolled === 'd3', `Unexpected unrolled selection: ${mappedToUnrolled}`)
  const mappedToCycle = mapSelectionForLoopMode(rw, 'd2', rwUnrolled, rwCycle)
  assert.equal(mappedToCycle, rwAggs[1].id)

  // Selection from folded error_pulse maps cleanly back and forth
  assert.equal(mapSelectionForLoopMode(rich, 'err1', unrolled, cycle), 'w2')
})

test('P06: empty graph, single node, disconnected nodes, and legacy v6 graph handle gracefully', () => {
  const empty: EventGraphDto = {
    subjectId: 'empty',
    nodes: [],
    edges: [],
    loops: [],
    criticalPath: { nodeIds: [], edgeIds: [], totalDurationMs: 0, sharePct: null, hasInferredSegments: false },
    topIssues: [],
    coverage: { inboxAvailable: false, hasLegacyV6Files: false, truncated: false },
  }
  const emptyRes = computeEventGraphLayout(empty, { loopMode: 'cycle' })
  assert.equal(emptyRes.nodes.length, 0)
  assert.equal(emptyRes.edges.length, 0)
  assert.ok(emptyRes.stageWidth > 0 && emptyRes.stageHeight > 0)

  const single: EventGraphDto = {
    ...empty,
    subjectId: 'single',
    nodes: [makeNode({ id: 'only', ts: 1000, durationMs: 500, kind: 'span', title: 'Only node' })],
  }
  const singleRes = computeEventGraphLayout(single, { loopMode: 'cycle' })
  assertLayoutInvariants(singleRes, 'single:cycle')
  assert.equal(singleRes.nodes.length, 1)

  const disconnected: EventGraphDto = {
    ...empty,
    subjectId: 'disc',
    nodes: [
      makeNode({ id: 'a', ts: 1000, kind: 'span', title: 'A' }),
      makeNode({ id: 'b', ts: 2000, kind: 'span', title: 'B' }),
      makeNode({ id: 'c', ts: 2000, kind: 'span', title: 'C' }),
    ],
  }
  assertLayoutInvariants(computeEventGraphLayout(disconnected, { loopMode: 'cycle' }), 'disc:cycle')
  assertLayoutInvariants(computeEventGraphLayout(disconnected, { loopMode: 'unrolled' }), 'disc:unrolled')
})

test('P06: inline HTML layout engine stays byte-accurate with src/panel/event-graph-layout.ts', () => {
  const html = fs.readFileSync(path.join(process.cwd(), 'src/panel/index.html'), 'utf8')
  const m = html.match(/\/\/ BEGIN EVENT_GRAPH_LAYOUT([\s\S]*?)\/\/ END EVENT_GRAPH_LAYOUT/)
  assert.ok(m, 'Expected BEGIN/END EVENT_GRAPH_LAYOUT markers in src/panel/index.html')
  const inlineMod = Function(`${m![1]}\nreturn { computeEventGraphLayout, resolveProjectedNodeId, mapSelectionForLoopMode };`)() as {
    computeEventGraphLayout: typeof computeEventGraphLayout
    resolveProjectedNodeId: typeof resolveProjectedNodeId
    mapSelectionForLoopMode: typeof mapSelectionForLoopMode
  }

  const fixtures = [
    buildRichP06Fixture(),
    buildReworkChainFixture(),
    ...buildWave1IntegrationGraphs(),
  ]
  for (const fx of fixtures) {
    for (const mode of ['cycle', 'unrolled'] as const) {
      for (const locale of ['en', 'zh'] as const) {
        const tsRes = computeEventGraphLayout(fx, { loopMode: mode, locale })
        const htmlRes = inlineMod.computeEventGraphLayout(fx, { loopMode: mode, locale })
        assert.deepEqual(htmlRes, tsRes, `Inline HTML layout drifted from TS module for ${fx.subjectId}:${mode}:${locale}`)
      }
    }
  }
})

test('P06: layout propagates and aggregates EventNodeDto telemetry fields cleanly', () => {
  const rw = buildReworkChainFixture()
  const enriched: EventGraphDto = {
    ...rw,
    nodes: rw.nodes.map((n) => {
      if (n.id === 'd1') {
        return { ...n, estimatedCostUsd: 0.12, requestCount: 3, inputTokens: 1000, cacheReadTokens: 3000, cacheWriteTokens: 0, outputTokens: 200, cacheHitRate: 0.75, branch: 'feat/a', skillsSummary: 'tdd, ponytail', toolErrorCount: 1, compactionCount: 0, mcpCalls: 2, mcpErrors: 0 }
      }
      if (n.id === 'd2') {
        return { ...n, estimatedCostUsd: 0.25, requestCount: 5, inputTokens: 2000, cacheReadTokens: 2000, cacheWriteTokens: 0, outputTokens: 300, cacheHitRate: 0.5, branch: 'feat/b', skillsSummary: 'ponytail, code-review, extra', toolErrorCount: 2, compactionCount: 1, mcpCalls: 4, mcpErrors: 1 }
      }
      if (n.id === 'd3') {
        return { ...n, estimatedCostUsd: 0.08, requestCount: 2, inputTokens: 500, cacheReadTokens: 500, cacheWriteTokens: 0, outputTokens: 100, cacheHitRate: 0.5, branch: 'feat/c', skillsSummary: 'extra, fourth', toolErrorCount: 0, compactionCount: 0, mcpCalls: 1, mcpErrors: 0 }
      }
      return n
    }),
  }
  const cycle = computeEventGraphLayout(enriched, { loopMode: 'cycle' })
  const aggB = cycle.nodes.find((n) => n.isCycleAggregate && n.sourceNodeIds.includes('d2'))!
  assert.ok(aggB, 'Expected aggregate cycle node containing d2 and d3')
  assert.equal(aggB.estimatedCostUsd, 0.33)
  assert.equal(aggB.requestCount, 7)
  assert.equal(aggB.inputTokens, 2500)
  assert.equal(aggB.cacheReadTokens, 2500)
  assert.equal(aggB.cacheHitRate, 0.5)
  assert.equal(aggB.toolErrorCount, 2)
  assert.equal(aggB.compactionCount, 1)
  assert.equal(aggB.mcpCalls, 5)
  assert.equal(aggB.mcpErrors, 1)
  assert.equal(aggB.branch, 'feat/b')
  assert.equal(aggB.skillsSummary, 'ponytail, code-review, extra')
  const unrolled = computeEventGraphLayout(enriched, { loopMode: 'unrolled' })
  const u1 = unrolled.nodes.find((n) => n.id === 'd1')!
  assert.equal(u1.estimatedCostUsd, 0.12)
  assert.equal(u1.branch, 'feat/a')
  assert.equal(u1.skillsSummary, 'tdd, ponytail')
})
