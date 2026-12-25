import { assert, test } from 'orca/testing'
import {
  assignIntensityLevels,
  computeTokenActivity,
  resolveDateRangeWindow,
  startOfLocalDayUtc,
  UNASSIGNED_PROJECT_ID,
} from '../src/domain/activity'
import { matchesScopeSelection } from '../src/domain/metrics'
import type { ParsedSessionFile } from '../src/domain/model'
import type { TokenActivityBucketDto } from '../src/protocol'

function makeSessionFile(opts: {
  id: string
  cwd: string
  provider?: 'codex' | 'pi' | 'agy'
  requests: Array<{ ts: number; inp?: number; out?: number; cr?: number; cw?: number; model?: string }>
}): ParsedSessionFile {
  const provider = opts.provider ?? 'codex'
  const sorted = [...opts.requests].sort((a, b) => a.ts - b.ts)
  return {
    filePath: `/tmp/${opts.id}.jsonl`,
    provider,
    mtimeMs: sorted[sorted.length - 1]?.ts ?? 0,
    size: 2048,
    byteOffset: 2048,
    parseErrors: 0,
    session: {
      provider,
      sessionId: opts.id,
      parentSessionId: null,
      cwd: opts.cwd,
      branch: 'main',
      models: [sorted[0]?.model ?? 'gpt-5'],
      contextWindow: 100_000,
      peakContextUsed: 20_000,
      transcriptBytes: 2048,
      artifactsBytes: 0,
      startedAt: sorted[0]?.ts ?? 0,
      endedAt: sorted[sorted.length - 1]?.ts ?? 0,
    },
    requests: sorted.map((r, i) => ({
      requestId: `${opts.id}_r${i}`,
      provider,
      sessionId: opts.id,
      timestamp: r.ts,
      model: r.model ?? 'gpt-5',
      inputTokens: r.inp ?? 100,
      outputTokens: r.out ?? 20,
      cacheReadTokens: r.cr ?? 50,
      cacheWriteTokens: r.cw ?? 0,
      reasoningTokens: 0,
      durationMs: 1_000,
      durationKind: 'reported',
      contextUsed: 20_000,
      summary: `${provider}:step`,
    })),
  }
}

test('resolveDateRangeWindow respects UTC+8 and UTC-5 local midnight and strict yesterday bounds', () => {
  // 2026-12-24T02:30:00Z -> UTC+8 is 2026-12-24 10:30, UTC-5 is 2026-12-23 21:30
  const now = Date.parse('2026-12-24T02:30:00Z')

  const shStart = startOfLocalDayUtc(now, -480)
  assert.equal(new Date(shStart).toISOString(), '2026-12-23T16:00:00.000Z')

  const nyStart = startOfLocalDayUtc(now, 300)
  assert.equal(new Date(nyStart).toISOString(), '2026-12-23T05:00:00.000Z')

  const todaySh = resolveDateRangeWindow({ dateRange: 'today', historyDays: 14, tzOffsetMin: -480 }, now)
  assert.equal(todaySh.sinceMs, shStart)
  assert.equal(todaySh.untilMs, null)

  const ydaySh = resolveDateRangeWindow({ dateRange: 'yesterday', historyDays: 14, tzOffsetMin: -480 }, now)
  assert.equal(ydaySh.sinceMs, shStart - 86_400_000)
  assert.equal(ydaySh.untilMs, shStart)

  const ydayNy = resolveDateRangeWindow({ dateRange: 'yesterday', historyDays: 14, tzOffsetMin: 300 }, now)
  assert.equal(ydayNy.sinceMs, nyStart - 86_400_000)
  assert.equal(ydayNy.untilMs, nyStart)

  const r24 = resolveDateRangeWindow({ dateRange: '24h', historyDays: 14, tzOffsetMin: -480 }, now)
  assert.equal(r24.sinceMs, now - 86_400_000)

  const r7 = resolveDateRangeWindow({ dateRange: '7d', historyDays: 14, tzOffsetMin: -480 }, now)
  assert.equal(r7.sinceMs, shStart - 6 * 86_400_000)

  const r30 = resolveDateRangeWindow({ dateRange: '30d', historyDays: 14, tzOffsetMin: -480 }, now)
  assert.equal(r30.sinceMs, shStart - 29 * 86_400_000)

  const rAll = resolveDateRangeWindow({ dateRange: 'all', historyDays: 14, tzOffsetMin: -480 }, now)
  assert.equal(rAll.sinceMs, 0)
  assert.equal(rAll.requiredDays, 365)
})

test('computeTokenActivity builds exact hourly, 7d day_hour, 30d calendar, and all weekly buckets with zero undefined keys', () => {
  const tz = -480
  const now = Date.parse('2026-12-24T06:30:00Z') // 14:30 CST
  const todayStart = startOfLocalDayUtc(now, tz)

  const files = [
    makeSessionFile({
      id: 's_today',
      cwd: '/repo/app',
      requests: [
        { ts: todayStart + 10 * 3_600_000 + 60_000, inp: 500, out: 100, cr: 200 },
        { ts: todayStart + 14 * 3_600_000 + 60_000, inp: 1000, out: 200, cr: 500 },
      ],
    }),
    makeSessionFile({
      id: 's_yday',
      cwd: '/repo/app',
      requests: [
        { ts: todayStart - 86_400_000 + 9 * 3_600_000, inp: 300, out: 50, cr: 100 },
      ],
    }),
    makeSessionFile({
      id: 's_old',
      cwd: '/repo/app',
      requests: [
        { ts: todayStart - 90 * 86_400_000 + 8 * 3_600_000, inp: 2000, out: 400, cr: 1000 },
      ],
    }),
  ]
  const meta = { historyDays: 14, activeWorkspacePath: '/repo/app', indexedDays: 120 }

  const today = computeTokenActivity(files, { scope: 'workspace', range: 'today', tzOffsetMin: tz }, meta, now)
  assert.equal(today.heatmapGranularity, 'hour')
  assert.equal(today.barGranularity, 'hour')
  assert.equal(today.heatmapBuckets.length, 24)
  assert.equal(today.totalRequests, 2)
  assert.equal(today.totalTokens, 800 + 1700)

  const yday = computeTokenActivity(files, { scope: 'workspace', range: 'yesterday', tzOffsetMin: tz }, meta, now)
  assert.equal(yday.totalRequests, 1)
  assert.equal(yday.totalTokens, 450)
  assert.equal(yday.heatmapBuckets[9].totalTokens, 450)

  const r24 = computeTokenActivity(files, { scope: 'workspace', range: '24h', tzOffsetMin: tz }, meta, now)
  assert.equal(r24.barBuckets.length, 24)
  assert.equal(r24.totalRequests, 2) // yesterday 09:00 is > 24h before today 14:30

  const r7 = computeTokenActivity(files, { scope: 'workspace', range: '7d', tzOffsetMin: tz }, meta, now)
  assert.equal(r7.heatmapGranularity, 'day_hour')
  assert.equal(r7.barGranularity, 'day')
  assert.equal(r7.heatmapBuckets.length, 168)
  assert.equal(r7.barBuckets.length, 7)
  assert.equal(r7.totalRequests, 3)

  const r30 = computeTokenActivity(files, { scope: 'workspace', range: '30d', tzOffsetMin: tz }, meta, now)
  assert.equal(r30.heatmapGranularity, 'day')
  assert.equal(r30.barBuckets.length, 30)
  assert.ok(r30.heatmapBuckets.length >= 35 && r30.heatmapBuckets.length % 7 === 0)
  assert.equal(r30.totalRequests, 3)

  const rAll = computeTokenActivity(files, { scope: 'workspace', range: 'all', tzOffsetMin: tz }, meta, now)
  assert.equal(rAll.barGranularity, 'week')
  assert.ok(rAll.barBuckets.length >= 13 && rAll.barBuckets.length <= 53)
  assert.equal(rAll.heatmapBuckets.length % 7, 0)
  assert.equal(rAll.totalRequests, 4)

  // Verify zero undefined own keys on returned buckets
  for (const b of [...r7.heatmapBuckets, ...rAll.heatmapBuckets, ...rAll.barBuckets]) {
    for (const [k, v] of Object.entries(b)) {
      assert.notEqual(v, undefined, `Unexpected undefined key ${k} on bucket ${b.key}`)
    }
  }
})

test('assignIntensityLevels assigns quartile levels 0..4 and handles sparse buckets', () => {
  const mk = (tokens: number): TokenActivityBucketDto => ({
    key: String(tokens),
    startMs: 0,
    endMs: 1,
    label: '',
    inputTokens: tokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    totalTokens: tokens,
    requests: tokens > 0 ? 1 : 0,
    estimatedCostUsd: null,
    level: 0,
  })
  const sparse = [mk(0), mk(25), mk(100)]
  assignIntensityLevels(sparse)
  assert.deepEqual(sparse.map((b) => b.level), [0, 1, 4])

  const dense = [mk(0), mk(10), mk(20), mk(30), mk(40), mk(50), mk(60), mk(70), mk(80)]
  assignIntensityLevels(dense)
  assert.equal(dense[0].level, 0)
  assert.equal(dense[1].level, 1)
  assert.equal(dense[8].level, 4)
})

test('matchesScopeSelection handles workspace, multi-worktree project, unassigned project, and all', () => {
  assert.equal(
    matchesScopeSelection('/repo/app/wt-a', {
      scope: 'project',
      workspacePath: null,
      childWorktreePaths: [],
      projectRootPaths: ['/repo/app', '/repo/app-wt'],
      worktreeFilter: null,
    }),
    true
  )
  assert.equal(
    matchesScopeSelection('/repo/other', {
      scope: 'project',
      workspacePath: null,
      childWorktreePaths: [],
      projectRootPaths: ['/repo/app'],
      worktreeFilter: null,
    }),
    false
  )
  assert.equal(
    matchesScopeSelection('/repo/misc', {
      scope: 'project',
      workspacePath: null,
      childWorktreePaths: [],
      projectRootPaths: [],
      excludeRootPaths: ['/repo/app'],
      worktreeFilter: null,
    }),
    Boolean(UNASSIGNED_PROJECT_ID)
  )
  assert.equal(
    matchesScopeSelection('/repo/app/sub', {
      scope: 'project',
      workspacePath: null,
      childWorktreePaths: [],
      projectRootPaths: [],
      excludeRootPaths: ['/repo/app'],
      worktreeFilter: null,
    }),
    false
  )
  assert.equal(
    matchesScopeSelection('/anywhere', {
      scope: 'all',
      workspacePath: null,
      childWorktreePaths: [],
      projectRootPaths: [],
      worktreeFilter: null,
    }),
    true
  )
})
