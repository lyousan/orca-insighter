import { assert, test } from 'orca/testing'
import { computeOverview, formatStatusBarSummary, SELF_WORKTREE_SENTINEL, STEP_DELTA_CAP_MS } from '../src/domain/metrics'
import { computeParallelism } from '../src/domain/time-utils'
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

test('metrics handles zero cache denominator, caps step_delta at 120s, caps rankings at 30, computes cost/turns/parallelism, and bounds status bar text', () => {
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
  // Two requests separated by 600s (>300s idle split) form 2 distinct turns with 450s idle excluded
  assert.equal(zeroOverview.kpis.turnCount, 2)
  assert.equal(zeroOverview.kpis.turnTotalMs, STEP_DELTA_CAP_MS + 30_000)
  assert.equal(zeroOverview.kpis.wallMs, STEP_DELTA_CAP_MS + 30_000)
  assert.equal(zeroOverview.kpis.inTurnWaitMs, 0)
  assert.equal(zeroOverview.kpis.waitMs, 0)
  assert.equal(zeroOverview.kpis.idleMs, 450_000)
  assert.equal('peakContextUsed' in zeroOverview.kpis, false)
  assert.equal('transcriptBytes' in zeroOverview.kpis, false)
  assert.equal('artifactsBytes' in zeroOverview.kpis, false)
  assert.equal('contextCurve' in zeroOverview, false)
  assert.ok(typeof zeroOverview.kpis.estimatedCostUsd === 'number' && zeroOverview.kpis.estimatedCostUsd > 0)
  assert.ok(typeof zeroOverview.rankings.agent[0].estimatedCostUsd === 'number')
  assert.equal(zeroOverview.kpis.parallelismRatio, 1)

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
  assert.ok(sb.text.includes('$'), `expected cost in status bar text: ${sb.text}`)
  assert.ok(sb.tooltip.includes('API 估算费用'), `expected ZH cost tooltip: ${sb.tooltip}`)

  const sbEn = formatStatusBarSummary(zeroOverview, 'en')
  assert.ok(sbEn.tooltip.includes('Est. API cost:'), `expected EN cost tooltip: ${sbEn.tooltip}`)
  assert.ok(sbEn.tooltip.includes('Cache hit rate:'), `expected English tooltip: ${sbEn.tooltip}`)
  assert.ok(sbEn.tooltip.includes('sessions ·'), `expected English counts: ${sbEn.tooltip}`)
  assert.equal(/[\u4e00-\u9fff]/.test(sbEn.tooltip), false)
})

test('computeParallelism computes exact sweep-line union, speedup ratio, time saved, and peak concurrency', () => {
  assert.deepEqual(computeParallelism([]), {
    agentWorkMs: 0,
    effectiveWallMs: 0,
    parallelismRatio: null,
    timeSavedMs: 0,
    maxConcurrency: 0,
  })
  // Touching intervals: [0, 100], [100, 200] -> concurrency 1, ratio 1
  const seq = computeParallelism([
    { startMs: 0, endMs: 100 },
    { startMs: 100, endMs: 200 },
  ])
  assert.equal(seq.agentWorkMs, 200)
  assert.equal(seq.effectiveWallMs, 200)
  assert.equal(seq.parallelismRatio, 1)
  assert.equal(seq.maxConcurrency, 1)

  // Overlapping: [0, 100], [50, 150], [60, 90] -> work 230, wall 150, saved 80, peak 3
  const ov = computeParallelism([
    { startMs: 0, endMs: 100 },
    { startMs: 50, endMs: 150 },
    { startMs: 60, endMs: 90 },
  ])
  assert.equal(ov.agentWorkMs, 230)
  assert.equal(ov.effectiveWallMs, 150)
  assert.equal(ov.timeSavedMs, 80)
  assert.equal(ov.maxConcurrency, 3)
  assert.equal(ov.parallelismRatio, 1.53)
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

test('overview filterOptions.sessions pins active then waiting then completed sorted by lastActivityAt desc with no undefined fields', () => {
  const now = Date.parse('2026-12-23T06:00:00Z')
  const doneNewest = makeFile({ id: 'sess_done_new', cwd: '/repo/main', model: 'm-done', ts: now - 10_000 })
  doneNewest.session.lastStatus = 'completed'
  const waitOld = makeFile({ id: 'sess_wait_old', cwd: '/repo/main', model: 'm-wait', ts: now - 900_000 })
  waitOld.session.branch = 'feat/wait'
  const waitNew = makeFile({ id: 'sess_wait_new', cwd: '/repo/main', model: 'm-wait2', ts: now - 600_000 })
  const activeOld = makeFile({ id: 'sess_active_old', cwd: '/repo/main', model: 'm-act', ts: now - 1_200_000 })
  activeOld.session.branch = 'feat/active'
  const activeNew = makeFile({ id: 'sess_active_new', cwd: '/repo/main', model: 'm-act2', ts: now - 300_000 })
  const errNew = makeFile({ id: 'sess_err_new', cwd: '/repo/main', model: 'm-err', ts: now - 5_000 })
  errNew.session.lastStatus = 'error'

  const liveStatuses = new Map<string, { state: string; updatedAt: number }>([
    ['sess_wait_old', { state: 'waiting', updatedAt: now - 5_000 }],
    ['sess_wait_new', { state: 'blocked', updatedAt: now - 5_000 }],
    ['sess_active_old', { state: 'working', updatedAt: now - 5_000 }],
    ['sess_active_new', { state: 'working', updatedAt: now - 5_000 }],
  ])

  const ov = computeOverview(
    [doneNewest, waitOld, waitNew, activeOld, activeNew, errNew],
    { scope: 'all' },
    {
      historyDays: 14,
      activeWorkspacePath: null,
      activeWorkspaceName: null,
      sessionLiveStatuses: liveStatuses,
      indexing: { inProgress: false, lastScanAt: now, lastScanMs: 1, fileCount: 6, cacheHits: 0 },
    },
    now
  )

  assert.deepEqual(
    ov.filterOptions.sessions.map((s) => [s.sessionId, s.status]),
    [
      ['sess_active_new', 'active'],
      ['sess_active_old', 'active'],
      ['sess_wait_new', 'waiting'],
      ['sess_wait_old', 'waiting'],
      ['sess_err_new', 'error'],
      ['sess_done_new', 'completed'],
    ]
  )

  for (const s of ov.filterOptions.sessions) {
    assert.notEqual(s.status, undefined)
    assert.notEqual(s.lastActivityAt, undefined)
    assert.notEqual(s.model, undefined)
    assert.notEqual(s.branch, undefined)
  }
  assert.equal(ov.filterOptions.sessions[1].branch, 'feat/active')
  assert.equal(ov.filterOptions.sessions[0].lastActivityAt, now - 300_000)
})

test('overview aggregates Skill & MCP invocations with server nesting, sharePct, error counts, and scope/agent/session filtering', () => {
  const now = Date.parse('2026-12-25T10:00:00Z')
  const f1 = makeFile({ id: 's_agy_1', provider: 'agy', cwd: '/repo/main', model: 'claude-sonnet-4-5', ts: now - 30_000 })
  f1.skillCalls = [
    { name: 'tdd', calls: 3, lastUsedAt: now - 30_000 },
    { name: 'code-review', calls: 1, lastUsedAt: now - 40_000 },
  ]
  f1.mcpCalls = [
    { server: 'agy-fast', tool: 'fast_batch_search', calls: 6, errors: 0, lastUsedAt: now - 25_000 },
    { server: 'agy-fast', tool: 'fast_apply_edits', calls: 4, errors: 1, lastUsedAt: now - 20_000 },
  ]

  const f2 = makeFile({ id: 's_codex_1', provider: 'codex', cwd: '/repo/main', model: 'gpt-5', ts: now - 10_000 })
  f2.skillCalls = [{ name: 'tdd', calls: 2, lastUsedAt: now - 10_000 }]
  f2.mcpCalls = [{ server: 'linear', tool: 'list_issues', calls: 2, errors: 1, lastUsedAt: now - 10_000 }]

  const fOther = makeFile({ id: 's_other', provider: 'pi', cwd: '/repo/other', model: 'gpt-5', ts: now - 10_000 })
  fOther.skillCalls = [{ name: 'ignored-skill', calls: 10, lastUsedAt: now - 10_000 }]
  fOther.mcpCalls = [{ server: 'other-srv', tool: 'ping', calls: 10, errors: 0, lastUsedAt: now - 10_000 }]

  const meta = {
    historyDays: 14,
    activeWorkspacePath: '/repo/main',
    activeWorkspaceName: 'main',
    indexing: { inProgress: false, lastScanAt: now, lastScanMs: 1, fileCount: 3, cacheHits: 0 },
  }

  const wsOv = computeOverview([f1, f2, fOther], { scope: 'workspace' }, meta, now)
  const inv = wsOv.invocations
  assert.ok(inv, 'expected overview.invocations')
  assert.equal(inv!.totalSkillCalls, 6)
  assert.equal(inv!.uniqueSkills, 2)
  assert.equal(inv!.skills[0].name, 'tdd')
  assert.equal(inv!.skills[0].calls, 5)
  assert.equal(inv!.skills[0].sessions, 2)
  assert.equal(inv!.skills[0].sharePct, 83.3)

  assert.equal(inv!.totalMcpCalls, 12)
  assert.equal(inv!.totalMcpErrors, 2)
  assert.equal(inv!.uniqueMcpServers, 2)
  assert.equal(inv!.uniqueMcpTools, 3)
  assert.equal(inv!.mcpServers[0].server, 'agy-fast')
  assert.equal(inv!.mcpServers[0].calls, 10)
  assert.equal(inv!.mcpServers[0].errors, 1)
  assert.equal(inv!.mcpServers[0].toolCount, 2)
  assert.equal(inv!.mcpServers[0].tools[0].tool, 'fast_batch_search')
  assert.equal(inv!.mcpTools[0].key, 'agy-fast/fast_batch_search')

  // Agent filter isolates Codex only
  const codexOv = computeOverview([f1, f2, fOther], { scope: 'workspace', agent: 'codex' }, meta, now)
  assert.equal(codexOv.invocations?.totalSkillCalls, 2)
  assert.equal(codexOv.invocations?.totalMcpCalls, 2)
  assert.equal(codexOv.invocations?.mcpServers[0].server, 'linear')

  // Zero undefined own keys anywhere in invocations
  const checkNoUndefined = (obj: unknown, p = 'invocations'): void => {
    if (obj === null || typeof obj !== 'object') return
    if (Array.isArray(obj)) {
      obj.forEach((v, i) => checkNoUndefined(v, `${p}[${i}]`))
      return
    }
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      assert.notEqual(v, undefined, `undefined at ${p}.${k}`)
      checkNoUndefined(v, `${p}.${k}`)
    }
  }
  checkNoUndefined(inv)
})

test('overview yesterday window excludes skill/mcp invocations used today in a session started yesterday', () => {
  const now = Date.parse('2026-12-28T10:00:00Z')
  const yesterdayMid = Date.parse('2026-12-27T10:00:00Z')
  const f = makeFile({ id: 'span', cwd: '/repo/main', model: 'gpt-5', inputTokens: 100, ts: yesterdayMid })
  f.session.startedAt = yesterdayMid
  f.session.endedAt = now
  f.skillCalls = [
    { name: 'old-skill', calls: 1, lastUsedAt: yesterdayMid },
    { name: 'today-skill', calls: 1, lastUsedAt: now - 1000 },
  ]
  f.mcpCalls = [
    { server: 'srv', tool: 'old_tool', calls: 1, errors: 0, lastUsedAt: yesterdayMid },
    { server: 'srv', tool: 'today_tool', calls: 1, errors: 0, lastUsedAt: now - 1000 },
  ]
  const meta = {
    historyDays: 14,
    activeWorkspacePath: '/repo/main',
    activeWorkspaceName: 'main',
    activeWorkspaceBranch: 'main',
    childWorktrees: [],
    workspaceLabels: new Map([['/repo/main', 'Main']]),
    indexing: { inProgress: false, lastScanAt: now, lastScanMs: 1, fileCount: 1, cacheHits: 1 },
  }
  const yOv = computeOverview([f], { scope: 'workspace', dateRange: 'yesterday', tzOffsetMin: 0 }, meta, now)
  assert.deepEqual(
    (yOv.invocations?.skills ?? []).map((s) => s.name),
    ['old-skill']
  )
  assert.deepEqual(
    (yOv.invocations?.mcpTools ?? []).map((m) => m.tool),
    ['old_tool']
  )
})
