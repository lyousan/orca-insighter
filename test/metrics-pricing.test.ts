import { assert, test } from 'orca/testing'
import { computeOverview, formatStatusBarSummary, STEP_DELTA_CAP_MS } from '../src/domain/metrics'
import type { ParsedSessionFile } from '../src/domain/model'
import { buildPricingTable, normalizeModelId, parsePricingOverrides, resolveRequestCost } from '../src/domain/pricing'

test('pricing normalizes prefixes, applies overrides safely, and preserves reported costs', () => {
  assert.equal(normalizeModelId('auto/GPT-5-Codex'), 'gpt-5-codex')
  assert.equal(normalizeModelId('magpie/deepseek-v4.1-flash'), 'deepseek-v4.1-flash')

  const bad = parsePricingOverrides('{broken json')
  assert.ok(bad.error)
  assert.deepEqual(bad.overrides, {})

  const good = parsePricingOverrides(JSON.stringify({ 'custom-x': { input: 2, output: 10, cacheRead: 0.5 } }))
  assert.equal(good.error, null)
  const table = buildPricingTable(good.overrides)

  // Reported cost wins over pricing table
  const reported = resolveRequestCost(
    { model: 'custom-x', inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.123, costKind: 'reported' },
    table
  )
  assert.equal(reported.costKind, 'reported')
  assert.equal(reported.costUsd, 0.123)

  // Estimated cost uses override table
  const est = resolveRequestCost(
    { model: 'auto/custom-x', inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 2_000_000, cacheWriteTokens: 0, costUsd: null, costKind: 'unknown' },
    table
  )
  assert.equal(est.costKind, 'estimated')
  assert.equal(est.costUsd, 8) // 2 + 5 + 1

  // Unknown model degrades cleanly
  const unk = resolveRequestCost(
    { model: 'mystery-model-999', inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null, costKind: 'unknown' },
    table
  )
  assert.equal(unk.costKind, 'unknown')
  assert.equal(unk.costUsd, null)
})

test('metrics handles zero cache denominator, caps step_delta at 120s, caps rankings at 30, and bounds status bar text', () => {
  const now = Date.parse('2026-12-23T06:00:00Z')
  const zeroCacheFile: ParsedSessionFile = {
    filePath: '/tmp/zero.jsonl',
    provider: 'codex',
    mtimeMs: now,
    size: 1024,
    byteOffset: 1024,
    parseErrors: 0,
    session: {
      provider: 'codex',
      sessionId: 'sess_zero',
      parentSessionId: null,
      cwd: '/workspace/alpha',
      branch: 'main',
      models: ['gpt-5'],
      contextWindow: 100_000,
      peakContextUsed: 50_000,
      transcriptBytes: 1024,
      artifactsBytes: 0,
      startedAt: now - 600_000,
      endedAt: now,
    },
    requests: [
      {
        requestId: 'r1',
        provider: 'codex',
        sessionId: 'sess_zero',
        timestamp: now - 600_000,
        model: 'gpt-5',
        inputTokens: 0,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: null,
        costKind: 'unknown',
        durationMs: 999_999,
        durationKind: 'step_delta',
        contextUsed: 50_000,
        summary: 'codex:token_count',
      },
      {
        requestId: 'r2',
        provider: 'codex',
        sessionId: 'sess_zero',
        timestamp: now,
        model: 'gpt-5',
        inputTokens: 0,
        outputTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: null,
        costKind: 'unknown',
        durationMs: 30_000,
        durationKind: 'reported',
        contextUsed: 50_000,
        summary: 'codex:token_count',
      },
    ],
  }

  const manyModels: ParsedSessionFile[] = Array.from({ length: 35 }, (_, i) => ({
    ...zeroCacheFile,
    filePath: `/tmp/m-${i}.jsonl`,
    session: { ...zeroCacheFile.session, sessionId: `sess_${i}`, models: [`gpt-5-v${i}`] },
    requests: [{ ...zeroCacheFile.requests[0], requestId: `rm_${i}`, sessionId: `sess_${i}`, model: `gpt-5-v${i}`, inputTokens: 100 + i }],
  }))

  const table = buildPricingTable({})
  const zeroOverview = computeOverview([zeroCacheFile], { scope: 'all' }, table, {
    historyDays: 14,
    activeWorkspacePath: '/workspace/a-very-long-workspace-name-for-status-bar-overflow-testing',
    activeWorkspaceName: 'a-very-long-workspace-name-for-status-bar-overflow-testing',
    pricingOverrideError: null,
    indexing: { inProgress: false, lastScanAt: now, lastScanMs: 5, fileCount: 1, cacheHits: 0 },
  }, now)
  assert.equal(zeroOverview.kpis.cacheHitRate, null)
  assert.equal(zeroOverview.kpis.activeMs, STEP_DELTA_CAP_MS + 30_000)
  assert.equal(zeroOverview.kpis.wallMs, 600_000)
  assert.equal(zeroOverview.kpis.waitMs, 600_000 - (STEP_DELTA_CAP_MS + 30_000))
  assert.equal(zeroOverview.kpis.peakContextPct, 50)

  const capped = computeOverview(manyModels, { scope: 'all' }, table, {
    historyDays: 14,
    activeWorkspacePath: null,
    activeWorkspaceName: null,
    pricingOverrideError: null,
    indexing: { inProgress: false, lastScanAt: now, lastScanMs: 5, fileCount: 35, cacheHits: 0 },
  }, now)
  assert.equal(capped.rankings.model.length, 30)

  const sb = formatStatusBarSummary(zeroOverview)
  assert.ok(sb.text.length <= 64, `status bar text exceeded 64 chars: ${sb.text.length}`)
  assert.ok(sb.tooltip.length <= 256, `status bar tooltip exceeded 256 chars: ${sb.tooltip.length}`)
})
