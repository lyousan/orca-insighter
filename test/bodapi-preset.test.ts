import { assert, test } from 'orca/testing'
import { buildRunGraph } from '../src/domain/join'
import type { ParsedSessionFile } from '../src/domain/model'
import type { RunSnapshot } from '../src/worker/collectors/orca-cli'
import { bodapiPreset, parseBodapiMeta } from '../src/worker/presets/bodapi'
import { defaultPreset } from '../src/worker/presets/default'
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

test('parseBodapiMeta handles layer3 meta, bodapi-implement comment, standard bracket titles, and Chinese titles', () => {
  const m1 = parseBodapiMeta(
    '<!-- meta: {"wave":4,"issue":1160,"ticket":1160,"role":"reviewer","round":2,"pr":1205} -->',
    'Generic title'
  )
  assert.equal(m1.meta?.wave, 4)
  assert.equal(m1.meta?.issue, 1160)
  assert.equal(m1.meta?.role, 'reviewer')
  assert.equal(m1.meta?.round, 2)
  assert.equal(m1.meta?.pr, 1205)
  assert.equal(m1.reviewKind, 'incremental')

  const m2 = parseBodapiMeta(
    '<!-- bodapi-implement wave=3 issue=1158 pr=1199 role=implementer -->\nUse bodapi-implement skill.',
    'Wave 3 #1158'
  )
  assert.equal(m2.hasBodapiMarker, true)
  assert.equal(m2.meta?.wave, 3)
  assert.equal(m2.meta?.issue, 1158)
  assert.equal(m2.meta?.pr, 1199)
  assert.equal(m2.meta?.role, 'implementer')

  const m3 = parseBodapiMeta('', '#1160 Wave 4 · 独立完整三轴审查')
  assert.equal(m3.meta?.role, 'reviewer')
  assert.equal(m3.meta?.wave, 4)
  assert.equal(m3.meta?.issue, 1160)
  assert.equal(m3.reviewKind, 'full')

  const m4 = parseBodapiMeta('', 'Reviewer · #1154 Wave 4 #1160 三审六项阻塞专项复核 PR #1210')
  assert.equal(m4.meta?.role, 'reviewer')
  assert.equal(m4.meta?.round, 3)
  assert.equal(m4.meta?.pr, 1210)
  assert.equal(m4.meta?.issue, 1154)
  assert.equal(m4.meta?.ticket, 1160)
  assert.equal(m4.reviewKind, 'incremental')

  const m5 = parseBodapiMeta('', '#1160 二审八项组合反例专项返修')
  assert.equal(m5.meta?.role, 'fixer')
  assert.equal(m5.meta?.round, 2)

  const m6 = parseBodapiMeta('', '[W2][#1182][Reviewer-R1] Audit')
  assert.equal(m6.meta?.wave, 2)
  assert.equal(m6.meta?.issue, 1182)
  assert.equal(m6.meta?.role, 'reviewer')
  assert.equal(m6.meta?.round, 1)
  assert.equal(m6.reviewKind, 'full')
})

test('bodapiPreset detects bodapi runs, computes Wave retrospective, and respects strict JSON rules', () => {
  const baseTs = Date.parse('2026-12-23T05:00:00Z')
  const mkFile = (sid: string, provider: 'codex' | 'agy', model: string, tokens: number): ParsedSessionFile => ({
    filePath: `/tmp/${sid}.jsonl`,
    provider,
    mtimeMs: baseTs + 300_000,
    size: 2048,
    byteOffset: 2048,
    parseErrors: 0,
    session: {
      provider,
      sessionId: sid,
      parentSessionId: null,
      cwd: '/workspace/bodapi-w4',
      branch: 'feat/w4',
      models: [model],
      contextWindow: 200_000,
      peakContextUsed: 50_000,
      transcriptBytes: 2048,
      artifactsBytes: 0,
      startedAt: baseTs,
      endedAt: baseTs + 120_000,
    },
    requests: [
      {
        requestId: `${sid}:1`,
        provider,
        sessionId: sid,
        timestamp: baseTs + 60_000,
        model,
        inputTokens: tokens,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: 30_000,
        durationKind: 'reported',
        contextUsed: 50_000,
        summary: 'step',
      },
    ],
  })

  const snapshot: RunSnapshot = {
    run: { id: 'run_w4', objective: '#1160 · Wave 4 Demo', created_at: '2026-12-23 05:00:00' },
    tasks: [
      {
        id: 't_impl',
        run_id: 'run_w4',
        task_title: '[W4][#1160][Implementer] Core',
        spec: '<!-- bodapi-implement wave=4 issue=1160 role=implementer -->',
        status: 'completed',
        created_at: '2026-12-23 05:00:00',
        completed_at: '2026-12-23 05:05:00',
      },
      {
        id: 't_rev1',
        run_id: 'run_w4',
        task_title: '#1160 Wave 4 · 独立完整三轴审查',
        status: 'completed',
        created_at: '2026-12-23 05:05:00',
        completed_at: '2026-12-23 05:08:00',
      },
      {
        id: 't_fix',
        run_id: 'run_w4',
        task_title: '#1160 原作者返修 W4-E1',
        status: 'completed',
        created_at: '2026-12-23 05:08:00',
        completed_at: '2026-12-23 05:10:00',
      },
      {
        id: 't_rev2',
        run_id: 'run_w4',
        task_title: '#1160 二审专项复核 PR #1299',
        status: 'completed',
        created_at: '2026-12-23 05:10:00',
        completed_at: '2026-12-23 05:12:00',
      },
    ],
    workers: [
      { dispatchId: 'ctx_1', taskId: 't_impl', runId: 'run_w4', workerState: 'settled', projection: { workspace: { id: 'p::/workspace/bodapi-w4' }, provider: { id: 'antigravity' } } },
      { dispatchId: 'ctx_2', taskId: 't_rev1', runId: 'run_w4', workerState: 'settled', projection: { workspace: { id: 'p::/workspace/bodapi-w4' }, provider: { id: 'codex' } } },
      { dispatchId: 'ctx_3', taskId: 't_fix', runId: 'run_w4', workerState: 'settled', projection: { workspace: { id: 'p::/workspace/bodapi-w4' }, provider: { id: 'antigravity' } } },
      { dispatchId: 'ctx_4', taskId: 't_rev2', runId: 'run_w4', workerState: 'settled', projection: { workspace: { id: 'p::/workspace/bodapi-w4' }, provider: { id: 'codex' } } },
    ],
    dispatchesByTask: new Map([
      ['t_impl', { id: 'ctx_1', task_id: 't_impl', run_id: 'run_w4', dispatched_at: '2026-12-23 05:00:00', completed_at: '2026-12-23 05:05:00' }],
      ['t_rev1', { id: 'ctx_2', task_id: 't_rev1', run_id: 'run_w4', dispatched_at: '2026-12-23 05:05:00', completed_at: '2026-12-23 05:08:00' }],
      ['t_fix', { id: 'ctx_3', task_id: 't_fix', run_id: 'run_w4', follow_up_of_dispatch_id: 'ctx_1', dispatched_at: '2026-12-23 05:08:00', completed_at: '2026-12-23 05:10:00' }],
      ['t_rev2', { id: 'ctx_4', task_id: 't_rev2', run_id: 'run_w4', dispatched_at: '2026-12-23 05:10:00', completed_at: '2026-12-23 05:12:00' }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }

  const subFile: ParsedSessionFile = {
    filePath: '/tmp/agy-s1-sub.jsonl',
    provider: 'agy',
    mtimeMs: Date.parse('2026-12-23T05:06:00Z'),
    size: 1024,
    byteOffset: 1024,
    parseErrors: 0,
    session: {
      provider: 'agy',
      sessionId: 's1_sub',
      parentSessionId: 's1',
      cwd: '/workspace/bodapi-w4',
      branch: 'main',
      models: ['gemini-4-neon-high'],
      contextWindow: 200_000,
      peakContextUsed: 10_000,
      transcriptBytes: 1024,
      artifactsBytes: 0,
      startedAt: Date.parse('2026-12-23T05:01:00Z'),
      endedAt: Date.parse('2026-12-23T05:04:00Z'),
      title: 'Subagent Helper',
    },
    requests: [
      {
        requestId: 'agy:s1_sub:1',
        provider: 'agy',
        sessionId: 's1_sub',
        timestamp: Date.parse('2026-12-23T05:02:00Z'),
        model: 'gemini-4-neon-high',
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: 20_000,
        durationKind: 'step_delta',
        contextUsed: 1000,
        summary: 'agy:planner',
      },
    ],
  }
  const files = [
    mkFile('s1', 'agy', 'gemini-4-neon-high', 100_000),
    subFile,
    mkFile('s2', 'codex', 'gpt-5', 50_000),
  ]

  const baseGraph = buildRunGraph(snapshot, files, new RuntimeTracker().snapshot())
  assert.equal(baseGraph.presetId, 'default')
  assert.equal(baseGraph.retrospective, null)

  assert.equal(bodapiPreset.detect(snapshot, baseGraph), true)
  const genericSnap: RunSnapshot = {
    run: { id: 'r_gen', objective: 'simple refactor' },
    tasks: [{ id: 't1', run_id: 'r_gen', task_title: 'Update README' }],
    workers: [],
    dispatchesByTask: new Map(),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  assert.equal(bodapiPreset.detect(genericSnap, { ...baseGraph, run: { ...baseGraph.run, objective: 'simple refactor' } }), false)

  const offGraph = defaultPreset.apply(baseGraph, snapshot)
  assert.equal(offGraph.presetId, 'default')
  assert.equal(offGraph.retrospective, null)

  const enriched = bodapiPreset.apply(baseGraph, snapshot)
  assert.equal(enriched.presetId, 'bodapi')
  const r = enriched.retrospective!
  assert.equal(r.matchedTasks, 4)
  assert.equal(r.bodapiMarkerCount, 1)
  assert.equal(r.fullReviewCount, 1)
  assert.equal(r.incrementalReviewCount, 1)
  assert.equal(r.fixerTaskCount, 1)
  assert.equal(r.followUpCount, 1)
  assert.equal(r.maxRound, 2)
  assert.deepEqual(r.waves, ['4'])
  assert.deepEqual(r.issues, [1160])
  assert.deepEqual(r.prs, [1299])
  assert.ok(r.waitRatioPct !== null && r.waitRatioPct >= 0 && r.waitRatioPct <= 100)
  assert.ok(r.roleBreakdown.length >= 3)
  assert.ok(r.roleAgentModelMatrix.length >= 3)
  assert.ok(r.ticketBreakdown.length >= 1)
  assert.ok(Array.isArray(r.bottlenecks) && r.bottlenecks.length >= 1)
  for (let i = 1; i < r.bottlenecks.length; i++) {
    assert.ok(r.bottlenecks[i - 1].wallMs >= r.bottlenecks[i].wallMs)
  }
  assert.ok(enriched.timeline.lanes.some((l) => Boolean(l.presetMeta?.role)))
  const subLane = enriched.timeline.lanes.find((l) => l.kind === 'subagent')
  assert.ok(subLane, 'Expected subagent lane in bodapi enriched timeline')
  assert.equal(subLane!.presetMeta, undefined)
  assert.ok(!r.bottlenecks.some((b) => b.nodeId === subLane!.nodeId), 'Expected bottlenecks to exclude subagent lanes')

  assertNoUndefined(enriched)
  assert.ok(Buffer.byteLength(JSON.stringify(enriched), 'utf8') < 1_048_576)
})
