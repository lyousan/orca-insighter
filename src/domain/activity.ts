/**
 * Date range window resolution & Token activity aggregation engine
 * (GitHub-style heatmap + stacked bar chart buckets).
 * Pure domain module with zero `undefined` own keys on returned DTOs.
 */
import type { AgentProvider, ParsedSessionFile } from './model'
import {
  matchesScopeSelection,
  normalizeWorktreePath,
  type PricingEvalContext,
  type ScopeSelection,
} from './metrics'
import {
  estimateRequestCost,
  getBuiltinPricingIndex,
  matchModelPricing,
  type PricingMatchResult,
} from './pricing'
import type {
  DateRangePreset,
  OverviewScope,
  TokenActivityBucketDto,
  TokenActivityQuery,
  TokenActivityResponse,
} from '../protocol'

export const UNASSIGNED_PROJECT_ID = '__other__'

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
const VALID_PROVIDERS = new Set<AgentProvider>(['codex', 'pi', 'agy'])

export interface DateWindow {
  sinceMs: number
  untilMs: number | null
  effectiveUntilMs: number
  requiredDays: number
  range: DateRangePreset | null
  tzOffsetMin: number
}

export function normalizeDateRangePreset(raw: unknown): DateRangePreset | null {
  if (
    raw === 'today' ||
    raw === '24h' ||
    raw === 'yesterday' ||
    raw === '7d' ||
    raw === '30d' ||
    raw === 'all'
  ) {
    return raw
  }
  return null
}

export function startOfLocalDayUtc(utcMs: number, tzOffsetMin: number): number {
  const shifted = utcMs - tzOffsetMin * 60_000
  const d = new Date(shifted)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) + tzOffsetMin * 60_000
}

function floorToLocalHourUtc(utcMs: number, tzOffsetMin: number): number {
  const shifted = utcMs - tzOffsetMin * 60_000
  const floored = Math.floor(shifted / HOUR_MS) * HOUR_MS
  return floored + tzOffsetMin * 60_000
}

function localDateParts(utcMs: number, tzOffsetMin: number): {
  year: number
  month: number
  day: number
  hour: number
  weekdayMon0: number
} {
  const d = new Date(utcMs - tzOffsetMin * 60_000)
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    weekdayMon0: (d.getUTCDay() + 6) % 7,
  }
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

function fmtDayKey(utcMs: number, tzOffsetMin: number): string {
  const p = localDateParts(utcMs, tzOffsetMin)
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`
}

function fmtDayLabel(utcMs: number, tzOffsetMin: number): string {
  const p = localDateParts(utcMs, tzOffsetMin)
  return `${pad2(p.month)}/${pad2(p.day)}`
}

function fmtHourLabel(hour: number): string {
  return `${pad2(hour)}:00`
}

export function resolveDateRangeWindow(
  opts: {
    dateRange?: DateRangePreset | null
    days?: number
    historyDays: number
    tzOffsetMin?: number
  },
  nowMs = Date.now()
): DateWindow {
  const tzOffsetMin =
    typeof opts.tzOffsetMin === 'number' && Number.isFinite(opts.tzOffsetMin)
      ? Math.max(-840, Math.min(840, Math.round(opts.tzOffsetMin)))
      : new Date(nowMs).getTimezoneOffset()

  const range = normalizeDateRangePreset(opts.dateRange)
  if (!range) {
    const days = Math.max(1, Math.min(365, Math.round(opts.days ?? opts.historyDays)))
    return {
      sinceMs: nowMs - days * DAY_MS,
      untilMs: null,
      effectiveUntilMs: nowMs,
      requiredDays: days,
      range: null,
      tzOffsetMin,
    }
  }

  const todayStart = startOfLocalDayUtc(nowMs, tzOffsetMin)
  if (range === 'today') {
    return {
      sinceMs: todayStart,
      untilMs: null,
      effectiveUntilMs: nowMs,
      requiredDays: 2,
      range,
      tzOffsetMin,
    }
  }
  if (range === '24h') {
    return {
      sinceMs: nowMs - DAY_MS,
      untilMs: null,
      effectiveUntilMs: nowMs,
      requiredDays: 2,
      range,
      tzOffsetMin,
    }
  }
  if (range === 'yesterday') {
    return {
      sinceMs: todayStart - DAY_MS,
      untilMs: todayStart,
      effectiveUntilMs: todayStart,
      requiredDays: 3,
      range,
      tzOffsetMin,
    }
  }
  if (range === '7d') {
    return {
      sinceMs: todayStart - 6 * DAY_MS,
      untilMs: null,
      effectiveUntilMs: nowMs,
      requiredDays: 8,
      range,
      tzOffsetMin,
    }
  }
  if (range === '30d') {
    return {
      sinceMs: todayStart - 29 * DAY_MS,
      untilMs: null,
      effectiveUntilMs: nowMs,
      requiredDays: 31,
      range,
      tzOffsetMin,
    }
  }
  return {
    sinceMs: 0,
    untilMs: null,
    effectiveUntilMs: nowMs,
    requiredDays: 365,
    range: 'all',
    tzOffsetMin,
  }
}

export function assignIntensityLevels(buckets: TokenActivityBucketDto[]): void {
  const pos: number[] = []
  for (const b of buckets) {
    if (b.totalTokens > 0) pos.push(b.totalTokens)
  }
  if (pos.length === 0) {
    for (const b of buckets) b.level = 0
    return
  }
  pos.sort((a, b) => a - b)
  const max = pos[pos.length - 1]
  if (pos.length <= 3) {
    for (const b of buckets) {
      b.level =
        b.totalTokens <= 0
          ? 0
          : (Math.min(4, Math.max(1, Math.ceil((b.totalTokens / max) * 4))) as 1 | 2 | 3 | 4)
    }
    return
  }
  const n = pos.length
  const q1 = pos[Math.floor(n * 0.25)]
  const q2 = pos[Math.floor(n * 0.5)]
  const q3 = pos[Math.floor(n * 0.75)]
  for (const b of buckets) {
    const v = b.totalTokens
    if (v <= 0) b.level = 0
    else if (v <= q1) b.level = 1
    else if (v <= q2) b.level = 2
    else if (v <= q3) b.level = 3
    else b.level = 4
  }
}

interface BucketMut extends TokenActivityBucketDto {
  costSum: number
  hasCost: boolean
}

function makeBucket(
  key: string,
  startMs: number,
  endMs: number,
  label: string,
  extra?: { dayIndex?: number; hour?: number; weekday?: number; weekIndex?: number }
): BucketMut {
  const b: BucketMut = {
    key,
    startMs,
    endMs,
    label,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    requests: 0,
    estimatedCostUsd: null,
    level: 0,
    costSum: 0,
    hasCost: false,
  }
  if (extra?.dayIndex !== undefined) b.dayIndex = extra.dayIndex
  if (extra?.hour !== undefined) b.hour = extra.hour
  if (extra?.weekday !== undefined) b.weekday = extra.weekday
  if (extra?.weekIndex !== undefined) b.weekIndex = extra.weekIndex
  return b
}

function accumulateBucket(
  b: BucketMut,
  inputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
  outputTokens: number,
  costUsd: number | null
): void {
  b.inputTokens += inputTokens
  b.cacheReadTokens += cacheReadTokens
  b.cacheWriteTokens += cacheWriteTokens
  b.outputTokens += outputTokens
  b.totalTokens += inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens
  b.requests++
  if (typeof costUsd === 'number' && Number.isFinite(costUsd)) {
    b.costSum += costUsd
    b.hasCost = true
  }
}

function finalizeBuckets(list: BucketMut[]): {
  dtos: TokenActivityBucketDto[]
  peak: number
  active: number
} {
  let peak = 0
  let active = 0
  const dtos: TokenActivityBucketDto[] = list.map((m) => {
    if (m.totalTokens > peak) peak = m.totalTokens
    if (m.totalTokens > 0) active++
    const dto: TokenActivityBucketDto = {
      key: m.key,
      startMs: m.startMs,
      endMs: m.endMs,
      label: m.label,
      inputTokens: m.inputTokens,
      cacheReadTokens: m.cacheReadTokens,
      cacheWriteTokens: m.cacheWriteTokens,
      outputTokens: m.outputTokens,
      totalTokens: m.totalTokens,
      requests: m.requests,
      estimatedCostUsd: m.hasCost ? Math.round(m.costSum * 1_000_000) / 1_000_000 : null,
      level: 0,
    }
    if (m.dayIndex !== undefined) dto.dayIndex = m.dayIndex
    if (m.hour !== undefined) dto.hour = m.hour
    if (m.weekday !== undefined) dto.weekday = m.weekday
    if (m.weekIndex !== undefined) dto.weekIndex = m.weekIndex
    return dto
  })
  assignIntensityLevels(dtos)
  return { dtos, peak, active }
}

export interface TokenActivityMeta {
  historyDays: number
  activeWorkspacePath: string | null
  selectedWorkspacePath?: string | null
  childWorktreePaths?: readonly string[]
  projectRootPaths?: readonly string[]
  excludeRootPaths?: readonly string[]
  pricing?: PricingEvalContext
  expandingHistory?: boolean
  indexedDays?: number
}

interface MatchedReqRef {
  ts: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  costUsd: number | null
}

function buildCalendarGrid(
  gridStartMonday: number,
  gridEndExclusive: number,
  tzOffsetMin: number
): BucketMut[] {
  const out: BucketMut[] = []
  let idx = 0
  for (let ms = gridStartMonday; ms < gridEndExclusive; ms += DAY_MS) {
    const weekIndex = Math.floor(idx / 7)
    const weekday = idx % 7
    out.push(
      makeBucket(fmtDayKey(ms, tzOffsetMin), ms, ms + DAY_MS, fmtDayLabel(ms, tzOffsetMin), {
        weekday,
        weekIndex,
      })
    )
    idx++
  }
  return out
}

export function computeTokenActivity(
  files: readonly ParsedSessionFile[],
  query: TokenActivityQuery | undefined,
  meta: TokenActivityMeta,
  nowMs = Date.now()
): TokenActivityResponse {
  const range: DateRangePreset = normalizeDateRangePreset(query?.range) ?? '7d'
  const window = resolveDateRangeWindow(
    {
      dateRange: range,
      historyDays: meta.historyDays,
      tzOffsetMin: query?.tzOffsetMin,
    },
    nowMs
  )
  const tzOffsetMin = window.tzOffsetMin
  const todayStart = startOfLocalDayUtc(nowMs, tzOffsetMin)
  const todayWeekday = localDateParts(todayStart, tzOffsetMin).weekdayMon0
  const currentWeekSunEnd = todayStart + (7 - todayWeekday) * DAY_MS

  const requestedScope: OverviewScope =
    query?.scope ??
    (meta.selectedWorkspacePath || meta.activeWorkspacePath ? 'workspace' : 'all')
  const effectiveWsPath = normalizeWorktreePath(
    query?.workspacePath ?? meta.selectedWorkspacePath ?? meta.activeWorkspacePath
  )
  const scope: OverviewScope =
    requestedScope === 'workspace' && effectiveWsPath
      ? 'workspace'
      : requestedScope === 'project'
        ? 'project'
        : 'all'

  const sel: ScopeSelection = {
    scope,
    workspacePath: effectiveWsPath,
    childWorktreePaths: meta.childWorktreePaths ?? [],
    projectRootPaths: meta.projectRootPaths ?? [],
    excludeRootPaths: meta.excludeRootPaths,
    worktreeFilter: normalizeWorktreePath(query?.worktree),
  }

  const multiAgents = Array.isArray(query?.agents)
    ? query!.agents!.filter((a): a is AgentProvider => VALID_PROVIDERS.has(a))
    : []
  const agentSet: Set<AgentProvider> | null =
    multiAgents.length > 0
      ? new Set(multiAgents)
      : query?.agent && query.agent !== 'all' && VALID_PROVIDERS.has(query.agent)
        ? new Set([query.agent])
        : null
  const modelFilter = query?.model?.trim() || null
  const sessionFilter = query?.sessionId?.trim() || null

  const pricingIndex = meta.pricing?.index ?? getBuiltinPricingIndex()
  const pricingOverrides = meta.pricing?.overrides ?? []
  const matchCache = new Map<string, PricingMatchResult>()
  const getMatch = (m: string | null): PricingMatchResult => {
    const key = m ?? ''
    let hit = matchCache.get(key)
    if (!hit) {
      hit = matchModelPricing(m, pricingIndex, pricingOverrides)
      matchCache.set(key, hit)
    }
    return hit
  }

  let totalTokens = 0
  let totalRequests = 0
  let totalCostSum = 0
  let hasAnyCost = false

  // Direct accumulation for fixed-window ranges; collect refs only for 'all' where span depends on minTs.
  let heatmapGranularity: TokenActivityResponse['heatmapGranularity'] = 'day'
  let barGranularity: TokenActivityResponse['barGranularity'] = 'day'
  let hmBuckets: BucketMut[] = []
  let barBuckets: BucketMut[] = []
  let rollingStart = 0
  let weekStart7 = 0
  let barStart30 = 0
  let hmStart30 = 0
  const allRefs: MatchedReqRef[] = []
  let earliestTs: number | null = null

  if (range === 'today' || range === 'yesterday') {
    heatmapGranularity = 'hour'
    barGranularity = 'hour'
    const dayBase = range === 'today' ? todayStart : todayStart - DAY_MS
    const dayPrefix = fmtDayKey(dayBase, tzOffsetMin)
    for (let h = 0; h < 24; h++) {
      const s = dayBase + h * HOUR_MS
      hmBuckets.push(makeBucket(`${dayPrefix}T${pad2(h)}`, s, s + HOUR_MS, fmtHourLabel(h), { hour: h }))
    }
  } else if (range === '24h') {
    heatmapGranularity = 'hour'
    barGranularity = 'hour'
    const curHourStart = floorToLocalHourUtc(nowMs, tzOffsetMin)
    rollingStart = curHourStart - 23 * HOUR_MS
    for (let i = 0; i < 24; i++) {
      const s = rollingStart + i * HOUR_MS
      const p = localDateParts(s, tzOffsetMin)
      hmBuckets.push(
        makeBucket(
          `${p.year}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}`,
          s,
          s + HOUR_MS,
          `${pad2(p.month)}/${pad2(p.day)} ${fmtHourLabel(p.hour)}`,
          { hour: p.hour }
        )
      )
    }
  } else if (range === '7d') {
    heatmapGranularity = 'day_hour'
    barGranularity = 'day'
    weekStart7 = todayStart - 6 * DAY_MS
    for (let d = 0; d < 7; d++) {
      const ds = weekStart7 + d * DAY_MS
      const dk = fmtDayKey(ds, tzOffsetMin)
      const dl = fmtDayLabel(ds, tzOffsetMin)
      barBuckets.push(makeBucket(dk, ds, ds + DAY_MS, dl, { dayIndex: d }))
      for (let h = 0; h < 24; h++) {
        const hs = ds + h * HOUR_MS
        hmBuckets.push(
          makeBucket(`${dk}T${pad2(h)}`, hs, hs + HOUR_MS, `${dl} ${fmtHourLabel(h)}`, {
            dayIndex: d,
            hour: h,
          })
        )
      }
    }
  } else if (range === '30d') {
    heatmapGranularity = 'day'
    barGranularity = 'day'
    barStart30 = todayStart - 29 * DAY_MS
    for (let d = 0; d < 30; d++) {
      const ds = barStart30 + d * DAY_MS
      barBuckets.push(makeBucket(fmtDayKey(ds, tzOffsetMin), ds, ds + DAY_MS, fmtDayLabel(ds, tzOffsetMin)))
    }
    const startWd = localDateParts(barStart30, tzOffsetMin).weekdayMon0
    hmStart30 = barStart30 - startWd * DAY_MS
    hmBuckets = buildCalendarGrid(hmStart30, currentWeekSunEnd, tzOffsetMin)
  }

  for (const file of files) {
    const fileEnd = file.session.endedAt ?? file.mtimeMs
    if (fileEnd < window.sinceMs) continue
    if (window.untilMs !== null && file.session.startedAt !== null && file.session.startedAt >= window.untilMs) {
      continue
    }
    const sessionCwd = normalizeWorktreePath(file.session.cwd)
    if (!matchesScopeSelection(sessionCwd, sel)) continue
    if (agentSet && !agentSet.has(file.provider)) continue
    if (sessionFilter && file.session.sessionId !== sessionFilter) continue

    for (const req of file.requests) {
      const ts = req.timestamp
      if (ts < window.sinceMs) continue
      if (window.untilMs !== null && ts >= window.untilMs) continue
      if (modelFilter && req.model !== modelFilter) continue

      const reqTok = req.inputTokens + req.cacheReadTokens + req.cacheWriteTokens + req.outputTokens
      const cost = estimateRequestCost(req, getMatch(req.model))
      totalTokens += reqTok
      totalRequests++
      if (cost.totalUsd !== null) {
        totalCostSum += cost.totalUsd
        hasAnyCost = true
      }

      if (range === 'today' || range === 'yesterday') {
        const h = localDateParts(ts, tzOffsetMin).hour
        accumulateBucket(hmBuckets[h], req.inputTokens, req.cacheReadTokens, req.cacheWriteTokens, req.outputTokens, cost.totalUsd)
      } else if (range === '24h') {
        const idx = Math.max(0, Math.min(23, Math.floor((ts - rollingStart) / HOUR_MS)))
        accumulateBucket(hmBuckets[idx], req.inputTokens, req.cacheReadTokens, req.cacheWriteTokens, req.outputTokens, cost.totalUsd)
      } else if (range === '7d') {
        const dayIdx = Math.floor((ts - weekStart7) / DAY_MS)
        if (dayIdx >= 0 && dayIdx < 7) {
          accumulateBucket(barBuckets[dayIdx], req.inputTokens, req.cacheReadTokens, req.cacheWriteTokens, req.outputTokens, cost.totalUsd)
          const hour = localDateParts(ts, tzOffsetMin).hour
          accumulateBucket(hmBuckets[dayIdx * 24 + hour], req.inputTokens, req.cacheReadTokens, req.cacheWriteTokens, req.outputTokens, cost.totalUsd)
        }
      } else if (range === '30d') {
        const bIdx = Math.floor((ts - barStart30) / DAY_MS)
        if (bIdx >= 0 && bIdx < barBuckets.length) {
          accumulateBucket(barBuckets[bIdx], req.inputTokens, req.cacheReadTokens, req.cacheWriteTokens, req.outputTokens, cost.totalUsd)
        }
        const hIdx = Math.floor((ts - hmStart30) / DAY_MS)
        if (hIdx >= 0 && hIdx < hmBuckets.length) {
          accumulateBucket(hmBuckets[hIdx], req.inputTokens, req.cacheReadTokens, req.cacheWriteTokens, req.outputTokens, cost.totalUsd)
        }
      } else {
        if (earliestTs === null || ts < earliestTs) earliestTs = ts
        allRefs.push({
          ts,
          inputTokens: req.inputTokens,
          cacheReadTokens: req.cacheReadTokens,
          cacheWriteTokens: req.cacheWriteTokens,
          outputTokens: req.outputTokens,
          costUsd: cost.totalUsd,
        })
      }
    }
  }

  if (range === 'all') {
    const earliestDayRaw =
      earliestTs !== null ? startOfLocalDayUtc(earliestTs, tzOffsetMin) : todayStart - 83 * DAY_MS
    const minGridDay = todayStart - 364 * DAY_MS
    const defaultGridDay = todayStart - 83 * DAY_MS
    const clampedGridDay = Math.max(minGridDay, Math.min(defaultGridDay, earliestDayRaw))
    const gridStartMonday = clampedGridDay - localDateParts(clampedGridDay, tzOffsetMin).weekdayMon0 * DAY_MS
    hmBuckets = buildCalendarGrid(gridStartMonday, currentWeekSunEnd, tzOffsetMin)
    heatmapGranularity = 'day'

    const clampedBarDay = Math.max(minGridDay, Math.min(todayStart - 6 * DAY_MS, earliestDayRaw))
    const spanDays = Math.floor((todayStart - clampedBarDay) / DAY_MS) + 1
    if (spanDays <= 60) {
      barGranularity = 'day'
      for (let ms = clampedBarDay; ms <= todayStart; ms += DAY_MS) {
        barBuckets.push(makeBucket(fmtDayKey(ms, tzOffsetMin), ms, ms + DAY_MS, fmtDayLabel(ms, tzOffsetMin)))
      }
      for (const r of allRefs) {
        const bIdx = Math.floor((r.ts - clampedBarDay) / DAY_MS)
        if (bIdx >= 0 && bIdx < barBuckets.length) {
          accumulateBucket(barBuckets[bIdx], r.inputTokens, r.cacheReadTokens, r.cacheWriteTokens, r.outputTokens, r.costUsd)
        }
        const hIdx = Math.floor((r.ts - gridStartMonday) / DAY_MS)
        if (hIdx >= 0 && hIdx < hmBuckets.length) {
          accumulateBucket(hmBuckets[hIdx], r.inputTokens, r.cacheReadTokens, r.cacheWriteTokens, r.outputTokens, r.costUsd)
        }
      }
    } else {
      barGranularity = 'week'
      const barStartMonday = clampedBarDay - localDateParts(clampedBarDay, tzOffsetMin).weekdayMon0 * DAY_MS
      for (let ms = barStartMonday; ms < currentWeekSunEnd; ms += 7 * DAY_MS) {
        const label = `${fmtDayLabel(ms, tzOffsetMin)}–${fmtDayLabel(ms + 6 * DAY_MS, tzOffsetMin)}`
        barBuckets.push(makeBucket(fmtDayKey(ms, tzOffsetMin), ms, ms + 7 * DAY_MS, label))
      }
      for (const r of allRefs) {
        const bIdx = Math.floor((r.ts - barStartMonday) / (7 * DAY_MS))
        if (bIdx >= 0 && bIdx < barBuckets.length) {
          accumulateBucket(barBuckets[bIdx], r.inputTokens, r.cacheReadTokens, r.cacheWriteTokens, r.outputTokens, r.costUsd)
        }
        const hIdx = Math.floor((r.ts - gridStartMonday) / DAY_MS)
        if (hIdx >= 0 && hIdx < hmBuckets.length) {
          accumulateBucket(hmBuckets[hIdx], r.inputTokens, r.cacheReadTokens, r.cacheWriteTokens, r.outputTokens, r.costUsd)
        }
      }
    }
  }

  const hmFin = finalizeBuckets(hmBuckets)
  const isHourlyIdentical = range === 'today' || range === 'yesterday' || range === '24h'
  const barFin = isHourlyIdentical ? hmFin : finalizeBuckets(barBuckets)

  return {
    generatedAt: nowMs,
    range,
    sinceMs: window.sinceMs,
    untilMs: window.effectiveUntilMs,
    heatmapGranularity,
    barGranularity,
    heatmapBuckets: hmFin.dtos,
    barBuckets: barFin.dtos,
    totalTokens,
    peakBucketTokens: hmFin.peak,
    peakBarTokens: barFin.peak,
    activeBuckets: hmFin.active,
    totalRequests,
    estimatedCostUsd: hasAnyCost ? Math.round(totalCostSum * 1_000_000) / 1_000_000 : null,
    expandingHistory: Boolean(meta.expandingHistory),
    indexedDays: meta.indexedDays ?? meta.historyDays,
  }
}
