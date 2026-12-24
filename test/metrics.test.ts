import { assert, test } from 'orca/testing'
import { computeOverview, formatStatusBarSummary, SELF_WORKTREE_SENTINEL, STEP_DELTA_CAP_MS } from '../src/domain/metrics'
import type { ParsedSessionFile } from '../src/domain/model'

function makeFile(overrides: {
  id: string
  provider?: 'codex' | 'pi' | 'agy'
  cwd: string
  model?: string
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  ts: number
}): ParsedSessionFile {
  const provider = overrides.provider ?? 'codex'
  const model = overrides.model ?? 'gpt-5'
  return {
    filePath: `/tmp/${overrides.id}.jsonl`,
    provider,
    mtimeMs: overrides.ts,
    size: 1024,
    byteOffset: 1024,
    parseErrors: 0,
    session: {
      provider,
      sessionId: overrides.id,
      parentSessionId: null,
      cwd: overrides.cwd,
      branch: 'main',
      models: [model],
      contextWindow: 100_000,
      peakContextUsed: 50_000,
      transcriptBytes: 1024,
      artifactsBytes: 0,
      startedAt: overrides.ts - 600_000,
      endedAt: overrides.ts,
    },
    requests: [
      {
        requestId: `r_${overrides.id}`,
        provider,
        sessionId: overrides.id,
        timestamp: overrides.ts,
        model,
        inputTokens: overrides.inputTokens ?? 1000,
        outputTokens: overrides.outputTokens ?? 200,
        cacheReadTokens: overrides.cacheReadTokens ?? 0,
        cacheWriteTokens: overrides.cacheWriteTokens ?? 0,
        reasoningTokens: 0,
        durationMs: 30_000,
        durationKind: 'reported',
        contextUsed: 50_000,
        summary: `${provider}:step`,
      },
    ],
  }
}

test('metrics handles zero cache denominator, caps step_delta at 120s, caps rankings at 30, removes cost fields, and bounds status bar text', () => {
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

  const zeroOverview = computeOverview(
    [zeroCacheFile],
    { scope: 'all' },
    {
      historyDays: 14,
      activeWorkspacePath: '/workspace/a-very-long-workspace-name-for-status-bar-overflow-testing',
      activeWorkspaceName: 'a-very-long-workspace-name-for-status-bar-overflow-testing',
      indexing: { inProgress: false, lastScanAt: now, lastScanMs: 5, fileCount: 1, cacheHits: 0 },
    },
    now
  )
  assert.equal(zeroOverview.kpis.cacheHitRate, null)
  assert.equal(zeroOverview.kpis.activeMs, STEP_DELTA_CAP_MS + 30_000)
  assert.equal(zeroOverview.kpis.wallMs, 600_000)
  assert.equal(zeroOverview.kpis.waitMs, 600_000 - (STEP_DELTA_CAP_MS + 30_000))
  assert.equal('peakContextUsed' in zeroOverview.kpis, false)
  assert.equal('transcriptBytes' in zeroOverview.kpis, false)
  assert.equal('artifactsBytes' in zeroOverview.kpis, false)
  assert.equal('contextCurve' in zeroOverview, false)
  assert.equal('totalCostUsd' in zeroOverview.kpis, false)
  assert.equal('costUsd' in zeroOverview.rankings.agent[0], false)

  const capped = computeOverview(
    manyModels,
    { scope: 'all' },
    {
      historyDays: 14,
      activeWorkspacePath: null,
      activeWorkspaceName: null,
      indexing: { inProgress: false, lastScanAt: now, lastScanMs: 5, fileCount: 35, cacheHits: 0 },
    },
    now
  )
  assert.equal(capped.rankings.model.length, 30)

  const sb = formatStatusBarSummary(zeroOverview)
  assert.ok(sb.text.length <= 64, `status bar text exceeded 64 chars: ${sb.text.length}`)
  assert.ok(sb.tooltip.length <= 256, `status bar tooltip exceeded 256 chars: ${sb.tooltip.length}`)
  assert.equal(sb.text.includes('$'), false)
  assert.equal(sb.tooltip.includes('费用'), false)

  const sbEn = formatStatusBarSummary(zeroOverview, 'en')
  assert.ok(sbEn.tooltip.includes('Cache hit rate:'), `expected English tooltip: ${sbEn.tooltip}`)
  assert.ok(sbEn.tooltip.includes('sessions ·'), `expected English counts: ${sbEn.tooltip}`)
  assert.equal(/[\u4e00-\u9fff]/.test(sbEn.tooltip), false)
})

test('overview workspace scope shows only child worktrees/subdirs and scopes model options', () => {
  const now = Date.parse('2026-12-23T06:00:00Z')
  const files = [
    makeFile({ id: 'parent', cwd: '/repo/main', model: 'model-parent', inputTokens: 100, ts: now }),
    makeFile({ id: 'child_wt', cwd: '/orca/wt/child-1', model: 'model-child', inputTokens: 200, ts: now }),
    makeFile({ id: 'subdir', cwd: '/repo/main/packages/ui', model: 'model-sub', inputTokens: 300, ts: now }),
    makeFile({ id: 'other', cwd: '/repo/unrelated', model: 'model-other', inputTokens: 9000, ts: now }),
  ]

  const meta = {
    historyDays: 14,
    activeWorkspacePath: '/repo/main',
    activeWorkspaceName: 'main',
    activeWorkspaceBranch: 'feat/main',
    childWorktrees: [{ path: '/orca/wt/child-1', label: 'child-1' }],
    workspaceLabels: new Map([
      ['/repo/main', 'Main Repo'],
      ['/orca/wt/child-1', 'child-1'],
      ['/repo/unrelated', 'Unrelated'],
    ]),
    indexing: { inProgress: false, lastScanAt: now, lastScanMs: 2, fileCount: 4, cacheHits: 4 },
  }

  // Scope: workspace (default includes parent + child worktrees + subdirs, excludes unrelated)
  const wsOv = computeOverview(files, { scope: 'workspace' }, meta, now)
  assert.equal(wsOv.activeWorkspaceBranch, 'feat/main')
  assert.equal(wsOv.filterOptions.worktreeMode, 'children')
  assert.equal(wsOv.kpis.sessionCount, 3)
  assert.deepEqual(
    wsOv.filterOptions.worktreeOptions.map((o) => [o.kind, o.path]),
    [
      ['self', SELF_WORKTREE_SENTINEL],
      ['child_worktree', '/orca/wt/child-1'],
      ['subdir', '/repo/main/packages/ui'],
    ]
  )
  assert.deepEqual(wsOv.filterOptions.models, ['model-child', 'model-parent', 'model-sub'])

  // Filter to __self__ isolates active workspace only
  const selfOv = computeOverview(files, { scope: 'workspace', worktree: SELF_WORKTREE_SENTINEL }, meta, now)
  assert.equal(selfOv.kpis.sessionCount, 1)
  assert.equal(selfOv.kpis.inputTokens, 100)

  // Filter to specific child worktree
  const childOv = computeOverview(files, { scope: 'workspace', worktree: '/orca/wt/child-1' }, meta, now)
  assert.equal(childOv.kpis.sessionCount, 1)
  assert.equal(childOv.kpis.inputTokens, 200)

  // Workspace with no children or subdirs -> empty worktreeOptions
  const noChildOv = computeOverview(
    [makeFile({ id: 'solo', cwd: '/repo/solo', model: 'm-solo', ts: now })],
    { scope: 'workspace' },
    {
      ...meta,
      activeWorkspacePath: '/repo/solo',
      activeWorkspaceName: 'solo',
      childWorktrees: [],
    },
    now
  )
  assert.equal(noChildOv.filterOptions.worktreeMode, 'children')
  assert.deepEqual(noChildOv.filterOptions.worktreeOptions, [])

  // Scope: all shows all workspaces & models & sessions
  const allOv = computeOverview(files, { scope: 'all' }, meta, now)
  assert.equal(allOv.filterOptions.worktreeMode, 'all')
  assert.equal(allOv.kpis.sessionCount, 4)
  assert.ok(allOv.filterOptions.models.includes('model-other'))
  assert.equal(allOv.filterOptions.worktreeOptions.length, 4)
  assert.equal(allOv.filterOptions.sessions.length, 4)

  // Session filter isolates a single session
  const sessOv = computeOverview(files, { scope: 'workspace', sessionId: 'child_wt' }, meta, now)
  assert.equal(sessOv.filters.sessionId, 'child_wt')
  assert.equal(sessOv.kpis.sessionCount, 1)
  assert.equal(sessOv.kpis.inputTokens, 200)
})

test('overview session rankings and filter options prefer resolved session title and fall back to short id', () => {
  const now = Date.parse('2026-12-23T06:00:00Z')
  const titled = makeFile({ id: 'sess_titled_123456', cwd: '/repo/main', inputTokens: 500, ts: now })
  titled.session.title = 'Refactor overview drag sort'
  const untitled = makeFile({ id: 'sess_untitled_987654', cwd: '/repo/main', inputTokens: 200, ts: now })

  const ov = computeOverview(
    [titled, untitled],
    { scope: 'all' },
    {
      historyDays: 14,
      activeWorkspacePath: null,
      activeWorkspaceName: null,
      indexing: { inProgress: false, lastScanAt: now, lastScanMs: 1, fileCount: 2, cacheHits: 0 },
    },
    now
  )

  const rowTitled = ov.rankings.session.find((r) => r.key.endsWith('sess_titled_123456'))
  const rowUntitled = ov.rankings.session.find((r) => r.key.endsWith('sess_untitled_987654'))
  assert.equal(rowTitled?.label, 'Refactor overview drag sort')
  assert.ok(rowTitled?.sublabel?.includes('sess_tit'))
  assert.equal(rowUntitled?.label, 'sess_untitle')

  const optTitled = ov.filterOptions.sessions.find((s) => s.sessionId === 'sess_titled_123456')
  const optUntitled = ov.filterOptions.sessions.find((s) => s.sessionId === 'sess_untitled_987654')
  assert.equal(optTitled?.label, 'Codex · Refactor overview drag sort')
  assert.ok(optUntitled?.label.includes('sess_unt'))
})
