import { assert, test } from 'orca/testing'
import { buildRunGraph } from '../src/domain/join'
import type { ParsedSessionFile, SemanticMeta } from '../src/domain/model'
import { buildRetroReport, collectDescendantSessionFiles } from '../src/domain/retro'
import { renderRetroMarkdown } from '../src/domain/retro-markdown'
import { resolveSessionSignals } from '../src/domain/retro-signals'
import { extractMetaComment, resolveSemanticMeta } from '../src/domain/semantic-meta'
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

function makeFile(overrides: Partial<ParsedSessionFile> & {
  sessionId: string
  provider?: 'codex' | 'pi' | 'agy'
  cwd?: string
  title?: string
  model?: string
  parentSessionId?: string | null
  agentRole?: string | null
  inputTokens?: number
  cacheReadTokens?: number
  outputTokens?: number
  durationMs?: number
  contextUsed?: number
  contextWindow?: number
  llmMs?: number
  toolMs?: number
  inTurnWaitMs?: number
  startMs?: number
  endMs?: number
  lastStatus?: 'active' | 'waiting' | 'completed' | 'error'
  signals?: ParsedSessionFile['session']['signals']
}): ParsedSessionFile {
  const provider = overrides.provider ?? 'codex'
  const startMs = overrides.startMs ?? 1_700_000_000_000
  const endMs = overrides.endMs ?? startMs + 120_000
  const model = overrides.model ?? 'gpt-5'
  const session: ParsedSessionFile['session'] = {
    provider,
    sessionId: overrides.sessionId,
    parentSessionId: overrides.parentSessionId ?? null,
    cwd: overrides.cwd ?? '/workspace/demo',
    branch: 'main',
    title: overrides.title ?? overrides.sessionId,
    models: [model],
    contextWindow: overrides.contextWindow ?? 200_000,
    peakContextUsed: overrides.contextUsed ?? 80_000,
    transcriptBytes: 4096,
    artifactsBytes: 0,
    startedAt: startMs,
    endedAt: endMs,
    lastStatus: overrides.lastStatus ?? 'completed',
  }
  if (overrides.agentRole !== undefined) session.agentRole = overrides.agentRole
  if (overrides.signals) session.signals = overrides.signals

  return {
    filePath: `/tmp/${provider}-${overrides.sessionId}.jsonl`,
    provider,
    mtimeMs: endMs,
    size: 4096,
    byteOffset: 4096,
    session,
    requests: overrides.requests ?? [
      {
        requestId: `${provider}:${overrides.sessionId}:1`,
        provider,
        sessionId: overrides.sessionId,
        timestamp: startMs + 10_000,
        model,
        inputTokens: overrides.inputTokens ?? 20_000,
        cacheReadTokens: overrides.cacheReadTokens ?? 40_000,
        cacheWriteTokens: 0,
        outputTokens: overrides.outputTokens ?? 2_000,
        reasoningTokens: 0,
        durationMs: overrides.durationMs ?? 10_000,
        durationKind: 'reported',
        contextUsed: overrides.contextUsed ?? 80_000,
        summary: 'test:step',
      },
    ],
    turns: overrides.turns ?? [
      {
        startedAt: startMs,
        endedAt: endMs,
        llmMs: overrides.llmMs ?? 15_000,
        toolMs: overrides.toolMs ?? 5_000,
        inTurnWaitMs: overrides.inTurnWaitMs ?? 0,
        models: [model],
      },
    ],
    parseErrors: 0,
  }
}

test('semantic-meta merges universal meta comment, legacy mapping, native role, and title fallback with zero undefined', () => {
  const m1 = extractMetaComment('<!-- meta: {"role":"Verifier","stage":"test","workItem":"PROJ-42","group":"sprint-7","round":2,"tags":["api","api","ci"]} -->')
  assert.ok(m1)
  assert.equal(m1!.source, 'meta_comment')
  assert.equal(m1!.role, 'verifier')
  assert.equal(m1!.stage, 'test')
  assert.equal(m1!.workItem, 'PROJ-42')
  assert.equal(m1!.group, 'sprint-7')
  assert.equal(m1!.round, 2)
  assert.deepEqual(m1!.tags, ['api', 'ci'])
  assertNoUndefined(m1)

  // Silent backward mapping of legacy comment & keys
  const mLegacy = extractMetaComment('<!-- bodapi-implement wave=4 issue=1160 pr=1205 role=implementer -->')
  assert.ok(mLegacy)
  assert.equal(mLegacy!.group, 'W4')
  assert.equal(mLegacy!.workItem, '#1160')
  assert.equal(mLegacy!.role, 'implementer')
  assert.deepEqual(mLegacy!.tags, ['PR#1205'])
  assertNoUndefined(mLegacy)

  // Precedence: title_fallback < native < meta_comment
  const merged = resolveSemanticMeta({
    title: '[W3][#99][Implementer-R1] Add cache PR #200',
    nativeRole: 'reviewer',
    spec: '<!-- meta: {"stage":"review"} -->',
  })
  assert.ok(merged)
  assert.equal(merged!.source, 'meta_comment')
  assert.equal(merged!.role, 'reviewer')
  assert.equal(merged!.stage, 'review')
  assert.equal(merged!.workItem, '#99')
  assert.equal(merged!.group, 'W3')
  assert.equal(merged!.round, 1)
  assert.deepEqual(merged!.tags, ['PR#200'])
  assertNoUndefined(merged)

  // Non-bracketed prismitm-style roles, single-digit workItem, spec line-1 lead, and generic native 'worker' suppression
  const prismImpl = resolveSemanticMeta({
    title: 'prismitm #1 / Wave 0 / #2 · agy Implementer',
    spec: 'Implementer · agy · lyousan/prismitm #1 Wave 0 · 仅 T1 #2\nCoordinator 在主树协调及恢复子树外部技能。',
    nativeRole: 'worker',
  })
  assert.ok(prismImpl)
  assert.equal(prismImpl!.role, 'implementer')
  assert.equal(prismImpl!.group, 'W0')
  assert.equal(prismImpl!.workItem, '#2')
  assertNoUndefined(prismImpl)

  const prismRev = resolveSemanticMeta({
    title: 'prismitm #1 / Wave 0 / #2 · Codex Reviewer R1 c6b3f4c',
    spec: 'Reviewer · Codex · lyousan/prismitm #1 Wave 0 T1 #2 首轮完整三轴审查',
    nativeRole: 'worker',
  })
  assert.ok(prismRev)
  assert.equal(prismRev!.role, 'reviewer')
  assert.equal(prismRev!.round, 1)
  assert.equal(prismRev!.workItem, '#2')
  assertNoUndefined(prismRev)

  const prismFix = resolveSemanticMeta({
    title: 'prismitm #1 / Wave 0 / #2 · agy R1 返修 W0-01 至 W0-04',
    spec: 'Implementer · agy 续接 #1 Wave 0 #2 首审返修。\nCoordinator 在主树协调。',
    nativeRole: 'worker',
  })
  assert.ok(prismFix)
  assert.equal(prismFix!.role, 'implementer')
  assert.equal(prismFix!.round, 1)
  assertNoUndefined(prismFix)

  const plainWorker = resolveSemanticMeta({ title: 'Clean unused imports', nativeRole: 'worker' })
  assert.equal(plainWorker, null)
})

test('buildRetroReport handles untagged generic run (hiding empty semantic dims) and tagged run (showing dynamic dims)', () => {
  const f1 = makeFile({ sessionId: 's_plain', title: 'Simple fix', cwd: '/workspace/plain' })
  const snapPlain: RunSnapshot = {
    run: { id: 'run_plain', objective: 'Quick cleanup', created_at: 1_700_000_000_000, updated_at: 1_700_000_120_000 },
    tasks: [{ id: 't1', run_id: 'run_plain', task_title: 'Clean unused imports', status: 'completed', created_at: 1_700_000_000_000, completed_at: 1_700_000_120_000 }],
    workers: [{ dispatchId: 'ctx_p1', taskId: 't1', runId: 'run_plain', workerState: 'settled', projection: { workspace: { id: 'p::/workspace/plain' }, provider: { id: 'codex' } } }],
    dispatchesByTask: new Map([['t1', { id: 'ctx_p1', task_id: 't1', run_id: 'run_plain', assignee_orca_session_id: 's_plain', dispatched_at: 1_700_000_000_000, completed_at: 1_700_000_120_000 }]]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  const graphPlain = buildRunGraph(snapPlain, [f1], new RuntimeTracker().snapshot(), 'all', 1_700_000_200_000)
  const reportPlain = buildRetroReport({
    subjectType: 'run',
    subjectId: 'run_plain',
    subjectLabel: 'Quick cleanup',
    files: [f1],
    graph: graphPlain,
    locale: 'en',
    nowMs: 1_700_000_200_000,
  })
  assert.ok(reportPlain.availableDimensions.includes('bottlenecks'))
  assert.ok(!reportPlain.breakdowns.bottlenecks.some((r) => r.key.startsWith('run:')), 'Expected bottlenecks to exclude aggregate run lane')
  assert.ok(reportPlain.availableDimensions.includes('byAgent'))
  assert.ok(!reportPlain.availableDimensions.includes('byRole'))
  assert.ok(!reportPlain.availableDimensions.includes('byStage'))
  assert.ok(!reportPlain.availableDimensions.includes('byWorkItem'))
  assert.ok(!reportPlain.availableDimensions.includes('byGroup'))
  assert.ok(!reportPlain.availableDimensions.includes('roleModelMatrix'))
  assertNoUndefined(reportPlain)

  // Tagged run exposes populated semantic dimensions dynamically
  const metaMap = new Map<string, SemanticMeta>([
    ['s_tag', { source: 'meta_comment', role: 'implementer', stage: 'build', workItem: '#77', group: 'sprint-2' }],
  ])
  const fTag = makeFile({ sessionId: 's_tag', title: '[#77][Implementer] Core', cwd: '/workspace/tag' })
  const reportTagged = buildRetroReport({
    subjectType: 'scope',
    subjectId: 'scope:tag:7d',
    subjectLabel: 'tag · 7d',
    scope: 'workspace',
    dateRange: '7d',
    files: [fTag],
    sessionMetaById: metaMap,
    locale: 'zh',
    includeMarkdown: true,
    includeAgentPrompt: true,
    detail: 'full',
    nowMs: 1_700_000_200_000,
  })
  assert.ok(reportTagged.availableDimensions.includes('byRole'))
  assert.ok(reportTagged.availableDimensions.includes('byStage'))
  assert.ok(reportTagged.availableDimensions.includes('byWorkItem'))
  assert.ok(reportTagged.availableDimensions.includes('byGroup'))
  assert.ok(reportTagged.availableDimensions.includes('roleModelMatrix'))
  assert.ok(reportTagged.markdown && reportTagged.markdown.includes('Agent 深度复盘提示'))
  assertNoUndefined(reportTagged)
})

test('buildRetroReport triggers all 5 diagnostic dimensions, confidence warning, and renders compact/full markdown in zh/en', () => {
  const start = 1_700_000_000_000
  const root = makeFile({
    sessionId: 's_diag_root',
    title: 'Heavy run root',
    model: 'unpriced-custom-xyz',
    inputTokens: 160_000,
    cacheReadTokens: 10_000, // ~5.8% hit -> critical cost_cache
    outputTokens: 5_000,
    contextUsed: 185_000,
    contextWindow: 200_000, // 92.5% -> critical context_health
    llmMs: 10_000,
    toolMs: 80_000, // 88.9% tool -> warn time_parallelism
    startMs: start,
    endMs: start + 600_000,
    lastStatus: 'error',
    signals: {
      abortedCount: 2,
      errorCount: 3,
      toolErrorCount: 6,
      consecutiveToolErrorMax: 5, // critical rework_errors
      compactionCount: 4, // critical context_health
    },
  })
  const child = makeFile({
    sessionId: 's_diag_child',
    parentSessionId: 's_diag_root',
    title: 'Subagent helper',
    inputTokens: 10_000,
    cacheReadTokens: 20_000,
    outputTokens: 1_000,
    startMs: start + 20_000,
    endMs: start + 40_000,
  })
  const desc = collectDescendantSessionFiles('s_diag_root', [root, child])
  assert.equal(desc.length, 2)

  const report = buildRetroReport({
    subjectType: 'run',
    subjectId: 'run_diag',
    subjectLabel: 'Diagnostic Test Run',
    files: [root, child],
    linkCounts: { exact: 1, inferred: 2, unlinked: 0 }, // 67% inferred -> confidenceNote
    extraRework: { followUpCount: 2, retryCount: 2, gateCount: 1, taskCount: 3, dispatchCount: 4, subagentCount: 1 },
    codeOutput: {
      attribution: 'worktree_window',
      workspacesChecked: 1,
      commitsCount: 1,
      filesChanged: 0,
      insertions: 0,
      deletions: 0,
      untrackedFiles: 0,
      includesUncommitted: false,
      changeBreakdown: [],
      costPer100LinesUsd: null,
      tokensPer100Lines: null,
      note: 'Window approx',
    },
    contextAnalyses: [
      {
        sessionId: 's_diag_root',
        provider: 'codex',
        generatedAt: start + 600_000,
        referenceContextUsed: 185_000,
        peakContextUsed: 185_000,
        firstContextUsed: 50_000,
        contextWindow: 200_000,
        usedPct: 92.5,
        totalEstimatedTokens: 185_000,
        calibrationMode: 'anchored_to_reported_ctx',
        compactionCount: 4,
        initialOverheadTokens: 60_000,
        initialOverheadPct: 32.4,
        toolOutputSharePct: 58.2,
        cacheHitRate: 0.058,
        categories: [],
        topTools: [{ name: 'run_command', calls: 12, tokens: 80_000, sharePct: 43, isMcp: false }],
        loadedSkills: ['debug-skill'],
        toolDefCount: 20,
        note: '',
      },
    ],
    locale: 'en',
    detail: 'full',
    includeMarkdown: true,
    includeAgentPrompt: true,
    nowMs: start + 650_000,
  })

  assert.ok(report.subject.confidenceNote?.includes('inferred'))
  const dims = new Set(report.findings.map((f) => f.dimension))
  assert.ok(dims.has('cost_cache'))
  assert.ok(dims.has('time_parallelism'))
  assert.ok(dims.has('context_health'))
  assert.ok(dims.has('rework_errors'))
  assert.ok(dims.has('output_roi'))
  assert.ok(report.findings[0].severity === 'critical')
  assert.ok(report.findings.some((f) => f.evidence.length > 0))
  assert.ok(report.markdown?.includes('Agent Deep-Dive Prompt'))
  assert.ok(report.markdown?.includes('Top Session Context Samples'))
  assert.ok(report.markdown?.includes('**[Notice] '), 'EN markdown uses unified [Notice] tag')
  assert.ok(!report.markdown?.includes('[CRITICAL]'), 'EN markdown omits [CRITICAL] tag')
  assert.ok(!report.markdown?.includes('[WARN]'), 'EN markdown omits [WARN] tag')
  assert.ok(!report.markdown?.includes('[INFO]'), 'EN markdown omits [INFO] tag')
  assertNoUndefined(report)

  const compactZh = renderRetroMarkdown(report, { detail: 'compact', includeAgentPrompt: false, locale: 'zh' })
  assert.ok(compactZh.includes('复盘报告'))
  assert.ok(compactZh.includes('诊断与改进线索'))
  assert.ok(compactZh.includes('**[提醒] '), 'ZH markdown uses unified [提醒] tag')
  assert.ok(!compactZh.includes('[CRITICAL]') && !compactZh.includes('[WARN]'))
  assert.ok(!compactZh.includes('严重') && !compactZh.includes('高危') && !compactZh.includes('警告'))
  assert.ok(!compactZh.includes('Agent 深度复盘提示'))

  // Backward compatibility: archived file without session.signals falls back gracefully
  const legacyFile = makeFile({ sessionId: 's_legacy', lastStatus: 'error' })
  delete legacyFile.session.signals
  const sig = resolveSessionSignals(legacyFile)
  assert.equal(sig.errorCount, 1)
  assert.equal(sig.toolErrorCount, 0)
  assert.equal(sig.compactionCount, 0)
})

test('buildRetroReport avoids double-counting shared follow-up cost, keeps peak context metrics paired, normalizes fallback roles, and resolves legacy Pi paths', () => {
  const start = 1_700_000_000_000
  const sharedFile = makeFile({
    sessionId: 's_shared',
    provider: 'codex',
    model: 'gpt-5',
    inputTokens: 100_000,
    outputTokens: 10_000,
    contextUsed: 380_000,
    contextWindow: undefined,
    startMs: start,
    endMs: start + 60_000,
  })
  delete (sharedFile.session as { contextWindow?: number | null }).contextWindow
  sharedFile.session.contextWindow = null

  const otherFile = makeFile({
    sessionId: 's_other',
    provider: 'codex',
    model: 'gpt-5',
    inputTokens: 50_000,
    outputTokens: 5_000,
    contextUsed: 100_000,
    contextWindow: 800_000, // 12.5%
    startMs: start + 70_000,
    endMs: start + 120_000,
  })

  const snap: RunSnapshot = {
    run: { id: 'run_shared_cost', objective: 'Shared session cost test', created_at: start, updated_at: start + 120_000 },
    tasks: [
      { id: 't1', run_id: 'run_shared_cost', task_title: '[W0][#2][Implementer] Initial', status: 'completed', created_at: start, completed_at: start + 60_000 },
      { id: 't2', run_id: 'run_shared_cost', task_title: '[W0][#2][Implementer-R1] Follow-up', status: 'completed', created_at: start + 60_000, completed_at: start + 90_000 },
      { id: 't3', run_id: 'run_shared_cost', task_title: '[W0][#2][Reviewer] Check', status: 'completed', created_at: start + 70_000, completed_at: start + 120_000 },
    ],
    workers: [
      { dispatchId: 'ctx_1', taskId: 't1', runId: 'run_shared_cost', projection: { workspace: { id: 'p::/workspace/demo' }, provider: { id: 'codex' } } },
      { dispatchId: 'ctx_2', taskId: 't2', runId: 'run_shared_cost', projection: { workspace: { id: 'p::/workspace/demo' }, provider: { id: 'codex' } } },
      { dispatchId: 'ctx_3', taskId: 't3', runId: 'run_shared_cost', projection: { workspace: { id: 'p::/workspace/demo' }, provider: { id: 'codex' } } },
    ],
    dispatchesByTask: new Map([
      ['t1', { id: 'ctx_1', task_id: 't1', run_id: 'run_shared_cost', assignee_orca_session_id: 's_shared', dispatched_at: start, completed_at: start + 60_000 }],
      ['t2', { id: 'ctx_2', task_id: 't2', run_id: 'run_shared_cost', assignee_orca_session_id: 's_shared', follow_up_of_dispatch_id: 'ctx_1', dispatched_at: start + 60_000, completed_at: start + 90_000 }],
      ['t3', { id: 'ctx_3', task_id: 't3', run_id: 'run_shared_cost', assignee_orca_session_id: 's_other', dispatched_at: start + 70_000, completed_at: start + 120_000 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  const graph = buildRunGraph(snap, [sharedFile, otherFile], new RuntimeTracker().snapshot(), 'all', start + 200_000)
  const report = buildRetroReport({
    subjectType: 'run',
    subjectId: 'run_shared_cost',
    subjectLabel: 'Shared session cost test',
    files: [sharedFile, otherFile],
    graph,
    locale: 'en',
    nowMs: start + 200_000,
  })
  const implCost = report.breakdowns.byRole.find((r) => r.key === 'implementer')?.estimatedCostUsd ?? 0
  const revCost = report.breakdowns.byRole.find((r) => r.key === 'reviewer')?.estimatedCostUsd ?? 0
  assert.ok(report.facts.estimatedCostUsd !== null && report.facts.estimatedCostUsd > 0)
  assert.ok(Math.abs(implCost + revCost - report.facts.estimatedCostUsd!) <= 0.02, `Expected byRole cost (${implCost} + ${revCost}) to match total (${report.facts.estimatedCostUsd})`)

  const peakFinding = report.findings.find((f) => f.id === 'context_health.peak_pressure')
  assert.ok(peakFinding, 'Expected peak_pressure finding for 380K session')
  assert.equal(peakFinding!.metricValue, 380_000)
  assert.equal(peakFinding!.thresholdValue, 300_000)
  assert.ok(!peakFinding!.impactText.includes('12.5%'), `Expected peak finding not to mix another session pct, got: ${peakFinding!.impactText}`)

  // Legacy Pi path-shaped parentSessionId in collectDescendantSessionFiles + fallback role normalization
  const piParent = makeFile({ provider: 'pi', sessionId: '01a13021-cb63-74c5-8870-f1346baab220', agentRole: 'worker' })
  const piChild = makeFile({
    provider: 'pi',
    sessionId: '01a13022-f64c-7791-8384-64355dcfce4e',
    parentSessionId: '/Users/demo/.pi/agent/sessions/--repo--/2026-10-12T12-41-23-555Z_01a13021-cb63-74c5-8870-f1346baab220.jsonl',
    agentRole: 'Flow UI Layout Auditor',
  })
  const desc = collectDescendantSessionFiles(piParent.session.sessionId, [piParent, piChild])
  assert.equal(desc.length, 2)
  const scopeRep = buildRetroReport({
    subjectType: 'scope',
    subjectId: 'scope:test',
    subjectLabel: 'Scope Test',
    files: desc,
    locale: 'en',
    nowMs: start + 200_000,
  })
  assert.deepEqual(scopeRep.breakdowns.byRole.map((r) => r.key), ['Flow UI Layout Auditor'])
})

test('buildRetroReport excludes inter-turn idle gaps from waitRatioPct and omits false high-wait notices', () => {
  const start = 1_700_000_000_000
  const HOUR = 3_600_000
  const f = makeFile({
    sessionId: 's_idle_retro',
    title: 'Long human break session',
    startMs: start,
    endMs: start + 120_000 + HOUR,
    llmMs: 50_000,
    toolMs: 50_000,
    inTurnWaitMs: 20_000,
  })
  // Override turns with a 60-minute completely idle gap between Turn 1 (60s) and Turn 2 (60s)
  f.turns = [
    { startedAt: start, endedAt: start + 60_000, llmMs: 25_000, toolMs: 25_000, inTurnWaitMs: 10_000, models: ['gpt-5'] },
    { startedAt: start + 60_000 + HOUR, endedAt: start + 120_000 + HOUR, llmMs: 25_000, toolMs: 25_000, inTurnWaitMs: 10_000, models: ['gpt-5'] },
  ]

  const report = buildRetroReport({
    subjectType: 'session',
    subjectId: 's_idle_retro',
    subjectLabel: 'Long human break session',
    files: [f],
    locale: 'zh',
    includeMarkdown: true,
    nowMs: start + 2 * HOUR,
  })

  assert.equal(report.facts.idleMs, HOUR)
  assert.equal(report.facts.wallMs, 120_000)
  assert.equal(report.facts.waitMs, 20_000)
  assert.ok(report.facts.waitRatioPct !== null && report.facts.waitRatioPct < 20, `expected low waitRatioPct (<20%), got ${report.facts.waitRatioPct}`)
  assert.ok(!report.findings.some((x) => x.id === 'time_parallelism.high_wait'), '60m owner break must not trigger false high-wait notice')
  assert.ok(report.markdown?.includes('已剔除空置'), 'ZH markdown should mention excluded idle time')
  const mdEn = renderRetroMarkdown(report, { locale: 'en' })
  assert.ok(mdEn.includes('excl. idle'), 'EN markdown should mention excluded idle time')
})
