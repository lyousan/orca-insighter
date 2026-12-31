/**
 * Per-request cursor-paginated query engine and Session summary query engine.
 * Ensures zero `undefined` own keys on every returned DTO.
 */
import { resolveDateRangeWindow } from './activity'
import { resolveNormalizedParentId } from './join'
import {
  deriveTurnsFromRequests,
  matchesScopeSelection,
  normalizeWorktreePath,
  resolveSessionStatus,
  STEP_DELTA_CAP_MS,
  type PricingEvalContext,
  type ScopeSelection,
} from './metrics'
import {
  estimateRequestCost,
  getBuiltinPricingIndex,
  matchModelPricing,
  type PricingMatchResult,
} from './pricing'
import type { AgentProvider, DispatchNode, LinkConfidence, ParsedSessionFile, SessionStatus } from './model'
import { resolveSessionSignals } from './retro-signals'
import type {
  LinkCoverageDto,
  RequestRowDto,
  RequestsPageResponse,
  RequestsQuery,
  RequestsSort,
  SessionContextPoint,
  SessionLinkState,
  SessionsListResponse,
  SessionsQuery,
  SessionsSort,
  SessionSummaryDto,
} from '../protocol'

const DEFAULT_PAGE_LIMIT = 50
const MAX_PAGE_LIMIT = 100
const MAX_DELTA_ITEMS = 100
const DEFAULT_SESSIONS_LIMIT = 60
const MAX_SESSION_CURVE_POINTS = 24

export type RequestsDeltaHint =
  | { kind: 'unchanged' }
  | { kind: 'reset' }
  | { kind: 'delta'; fileStartIndices: ReadonlyMap<string, number> }

export interface SessionLinkMeta {
  dispatchId: string | null
  taskId: string | null
  runId: string | null
  confidence: LinkConfidence
  linkSource: DispatchNode['linkSource'] | 'session_only'
  reworkCount?: number
  followUpCount?: number
  retryCount?: number
  maxChainDepth?: number
  linkState?: SessionLinkState
  linkReason?: string | null
  agentRole?: string | null
  runIds?: string[]
}

export interface RequestsQueryMeta {
  historyDays: number
  activeWorkspacePath: string | null
  selectedWorkspacePath?: string | null
  projectRootPaths?: readonly string[]
  excludeRootPaths?: readonly string[]
  childWorktreePaths?: readonly string[]
  sessionLinks?: ReadonlyMap<string, SessionLinkMeta>
  linkCoverage?: LinkCoverageDto
  sessionLiveStatuses?: ReadonlyMap<string, { state: string; updatedAt: number }>
  pricing?: PricingEvalContext
  revision?: number
  delta?: RequestsDeltaHint
}

const VALID_PROVIDERS = new Set<AgentProvider>(['codex', 'pi', 'agy'])
const VALID_STATUSES = new Set<SessionStatus>(['active', 'waiting', 'completed', 'error'])
const VALID_CONFS = new Set<LinkConfidence>(['exact', 'inferred', 'unlinked'])

function buildFilterSet<T extends string>(
  arr: readonly T[] | undefined,
  single: T | 'all' | undefined,
  valid: ReadonlySet<T>
): Set<T> | null {
  if (Array.isArray(arr)) {
    const clean = arr.filter((v): v is T => valid.has(v))
    if (clean.length > 0) return new Set(clean)
  }
  if (single && single !== 'all' && valid.has(single)) {
    return new Set([single])
  }
  return null
}

function isChronological(reqs: readonly { timestamp: number }[]): boolean {
  for (let i = 1; i < reqs.length; i++) {
    if (reqs[i].timestamp < reqs[i - 1].timestamp) return false
  }
  return true
}

export function encodeCursor(offset: number): string {
  const safe = Math.max(0, Math.floor(offset))
  return Buffer.from(JSON.stringify({ o: safe }), 'utf8').toString('base64url')
}

export function decodeCursor(cursor: string | null | undefined): number {
  if (!cursor || typeof cursor !== 'string') return 0
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 0
    const off = (parsed as { o?: unknown }).o
    if (typeof off !== 'number' || !Number.isFinite(off) || off < 0) return 0
    return Math.floor(off)
  } catch {
    return 0
  }
}

function buildChildSessionsMap(
  files: readonly ParsedSessionFile[],
  byFilePath: ReadonlyMap<string, ParsedSessionFile>
): Map<string, string[]> {
  const map = new Map<string, string[]>()
  for (const f of files) {
    const pid = resolveNormalizedParentId(f, byFilePath)
    if (!pid) continue
    let list = map.get(pid)
    if (!list) {
      list = []
      map.set(pid, list)
    }
    if (!list.includes(f.session.sessionId)) list.push(f.session.sessionId)
  }
  return map
}

function normalizeSort(raw: RequestsSort | undefined): RequestsSort {
  if (raw === 'tokens_desc' || raw === 'cost_desc' || raw === 'duration_desc' || raw === 'context_spike') return raw
  return 'time_desc'
}

function normalizeSessionsSort(raw: SessionsSort | undefined): SessionsSort {
  if (raw === 'tokens_desc' || raw === 'cost_desc' || raw === 'context_peak' || raw === 'requests_desc') return raw
  return 'time_desc'
}

function makeMatchLookup(pricing?: PricingEvalContext): (model: string | null) => PricingMatchResult {
  const idx = pricing?.index ?? getBuiltinPricingIndex()
  const ov = pricing?.overrides ?? []
  const cache = new Map<string, PricingMatchResult>()
  return (model: string | null) => {
    const key = model ?? ''
    let hit = cache.get(key)
    if (!hit) {
      hit = matchModelPricing(model, idx, ov)
      cache.set(key, hit)
    }
    return hit
  }
}

function sampleContextCurve(
  orderedReqs: readonly { timestamp: number; contextUsed: number | null }[],
  ctxWin: number | null
): SessionContextPoint[] {
  const pts = orderedReqs.filter(
    (r): r is { timestamp: number; contextUsed: number } =>
      typeof r.contextUsed === 'number' && r.contextUsed > 0
  )
  if (pts.length === 0) return []
  const toPoint = (r: { timestamp: number; contextUsed: number }): SessionContextPoint => ({
    timestamp: r.timestamp,
    contextUsed: r.contextUsed,
    contextPct:
      ctxWin !== null && ctxWin > 0
        ? Math.min(100, Math.round((r.contextUsed / ctxWin) * 1000) / 10)
        : null,
  })
  if (pts.length <= MAX_SESSION_CURVE_POINTS) {
    return pts.map(toPoint)
  }
  const sampled: SessionContextPoint[] = []
  for (let i = 0; i < MAX_SESSION_CURVE_POINTS; i++) {
    const idx = Math.min(
      pts.length - 1,
      Math.round((i * (pts.length - 1)) / (MAX_SESSION_CURVE_POINTS - 1))
    )
    sampled.push(toPoint(pts[idx]))
  }
  return sampled
}

export function querySessions(
  files: readonly ParsedSessionFile[],
  query: SessionsQuery | undefined,
  meta: RequestsQueryMeta,
  nowMs = Date.now()
): SessionsListResponse {
  const window = resolveDateRangeWindow(
    {
      dateRange: query?.dateRange,
      days: query?.days,
      historyDays: meta.historyDays,
      tzOffsetMin: query?.tzOffsetMin,
    },
    nowMs
  )
  const cutoffMs = window.sinceMs
  const untilMs = window.untilMs
  const effectiveWsPath = normalizeWorktreePath(
    query?.workspacePath ?? meta.selectedWorkspacePath ?? meta.activeWorkspacePath
  )
  const requestedScope = query?.scope ?? (effectiveWsPath ? 'workspace' : 'all')
  const scope =
    requestedScope === 'workspace' && effectiveWsPath
      ? 'workspace'
      : requestedScope === 'project'
        ? 'project'
        : 'all'
  const wsFilter = scope === 'workspace' ? effectiveWsPath : null
  const childPaths = meta.childWorktreePaths ?? []
  const projectRootPaths = (meta.projectRootPaths ?? [])
    .map((p) => normalizeWorktreePath(p))
    .filter((p): p is string => Boolean(p))
  const excludeRootPaths = meta.excludeRootPaths
    ? meta.excludeRootPaths
        .map((p) => normalizeWorktreePath(p))
        .filter((p): p is string => Boolean(p))
    : undefined
  const scopeSel: ScopeSelection = {
    scope,
    workspacePath: wsFilter,
    childWorktreePaths: childPaths,
    projectRootPaths,
    excludeRootPaths,
    worktreeFilter: normalizeWorktreePath(query?.worktree),
  }
  const agentSet = buildFilterSet(query?.agents, query?.agent, VALID_PROVIDERS)
  const modelFilter = query?.model?.trim() || null
  const sort = normalizeSessionsSort(query?.sort)
  const limit = Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.round(query?.limit ?? DEFAULT_SESSIONS_LIMIT)))

  const byFilePath = new Map(files.map((f) => [f.filePath, f]))
  const childSessionsMap = buildChildSessionsMap(files, byFilePath)
  const getMatch = makeMatchLookup(meta.pricing)
  const statusSet = buildFilterSet(query?.statuses, query?.status, VALID_STATUSES)
  const confSet = buildFilterSet(query?.confidences, query?.confidence, VALID_CONFS)
  const statusCounts: Record<SessionStatus, number> = { active: 0, waiting: 0, completed: 0, error: 0 }
  const confidenceCounts: Record<LinkConfidence, number> = { exact: 0, inferred: 0, unlinked: 0 }
  const items: SessionSummaryDto[] = []

  for (const file of files) {
    if ((file.session.endedAt ?? file.mtimeMs) < cutoffMs) continue
    if (untilMs !== null && file.session.startedAt !== null && file.session.startedAt >= untilMs) continue
    const cwd = normalizeWorktreePath(file.session.cwd)
    if (!matchesScopeSelection(cwd, scopeSel)) continue
    if (agentSet && !agentSet.has(file.provider)) continue

    const filteredReqs = file.requests.filter(
      (r) =>
        r.timestamp >= cutoffMs &&
        (untilMs === null || r.timestamp < untilMs) &&
        (!modelFilter || r.model === modelFilter)
    )
    if (filteredReqs.length === 0) continue
    const orderedReqs = isChronological(filteredReqs)
      ? filteredReqs
      : [...filteredReqs].sort((a, b) => a.timestamp - b.timestamp)

    let inputTokens = 0
    let outputTokens = 0
    let cacheReadTokens = 0
    let cacheWriteTokens = 0
    let reasoningTokens = 0
    let costSum = 0
    let hasMatchedCost = false
    let peakContextUsed: number | null = null
    const modelCounts = new Map<string, number>()

    for (const r of orderedReqs) {
      inputTokens += r.inputTokens
      outputTokens += r.outputTokens
      cacheReadTokens += r.cacheReadTokens
      cacheWriteTokens += r.cacheWriteTokens
      reasoningTokens += r.reasoningTokens
      const c = estimateRequestCost(r, getMatch(r.model))
      if (c.totalUsd !== null) {
        costSum += c.totalUsd
        hasMatchedCost = true
      }
      if (typeof r.contextUsed === 'number' && r.contextUsed > 0) {
        if (peakContextUsed === null || r.contextUsed > peakContextUsed) peakContextUsed = r.contextUsed
      }
      if (r.model) modelCounts.set(r.model, (modelCounts.get(r.model) ?? 0) + 1)
    }

    const rawTurns = file.turns && file.turns.length > 0 ? file.turns : deriveTurnsFromRequests(orderedReqs)
    const filteredTurns = rawTurns.filter(
      (t) =>
        t.endedAt >= cutoffMs &&
        (untilMs === null || t.startedAt < untilMs) &&
        (!modelFilter || t.models.length === 0 || t.models.includes(modelFilter))
    )
    const effTurns = filteredTurns.length > 0 ? filteredTurns : deriveTurnsFromRequests(orderedReqs)
    let turnTotalMs = 0
    let llmMs = 0
    let toolMs = 0
    let inTurnWaitMs = 0
    for (const t of effTurns) {
      const tHumanGate = Math.max(0, t.humanGateMs ?? 0)
      const tTot = Math.max(0, t.endedAt - t.startedAt, t.llmMs + t.toolMs + t.inTurnWaitMs + tHumanGate)
      const tL = Math.max(0, t.llmMs)
      const tT = Math.max(0, t.toolMs)
      turnTotalMs += tTot
      llmMs += tL
      toolMs += tT
      inTurnWaitMs += Math.max(0, tTot - tL - tT - tHumanGate)
    }
    const activeMs = llmMs + toolMs

    let primaryModel: string | null = file.session.models[0] ?? null
    let bestCount = 0
    for (const [m, cnt] of modelCounts.entries()) {
      if (cnt > bestCount) {
        bestCount = cnt
        primaryModel = m
      }
    }

    const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens
    const cacheDenom = inputTokens + cacheReadTokens + cacheWriteTokens
    const cacheHitRate = cacheDenom > 0 ? Math.round((cacheReadTokens / cacheDenom) * 1000) / 1000 : null
    const ctxWin = file.session.contextWindow ?? null
    const peakContextPct =
      peakContextUsed !== null && ctxWin !== null && ctxWin > 0
        ? Math.min(100, Math.round((peakContextUsed / ctxWin) * 1000) / 10)
        : null
    const startedAt = orderedReqs[0].timestamp
    const endedAt = orderedReqs[orderedReqs.length - 1].timestamp
    const wallMs = turnTotalMs
    const estimatedCostUsd = hasMatchedCost ? Math.round(costSum * 1_000_000) / 1_000_000 : null
    const link = meta.sessionLinks?.get(file.session.sessionId) ?? null
    const confidence: LinkConfidence = link ? link.confidence : 'unlinked'
    const status = resolveSessionStatus(
      file,
      meta.sessionLiveStatuses?.get(file.session.sessionId),
      nowMs
    )
    statusCounts[status]++
    confidenceCounts[confidence]++
    if (statusSet && !statusSet.has(status)) continue
    if (confSet && !confSet.has(confidence)) continue

    const sig = resolveSessionSignals(file)
    items.push({
      sessionId: file.session.sessionId,
      provider: file.provider,
      title: file.session.title?.trim() || null,
      status,
      cwd,
      branch: file.session.branch ?? null,
      models: [...modelCounts.keys()],
      primaryModel,
      startedAt,
      endedAt,
      wallMs,
      activeMs,
      turnTotalMs,
      llmMs,
      toolMs,
      inTurnWaitMs,
      turnCount: effTurns.length,
      requestCount: orderedReqs.length,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      totalTokens,
      estimatedCostUsd,
      cacheHitRate,
      peakContextUsed,
      contextWindow: ctxWin,
      peakContextPct,
      contextCurve: sampleContextCurve(orderedReqs, ctxWin),
      parentSessionId: resolveNormalizedParentId(file, byFilePath),
      childSessionIds: childSessionsMap.get(file.session.sessionId) ?? [],
      confidence,
      linkSource: link ? link.linkSource : 'session_only',
      dispatchId: link ? link.dispatchId : null,
      taskId: link ? link.taskId : null,
      runId: link ? link.runId : null,
      agentRole: link?.agentRole ?? file.session.agentRole ?? (file.session.coordinatedRunIds?.length ? 'coordinator' : null),
      toolErrorCount: sig.toolErrorCount,
      consecutiveToolErrorMax: sig.consecutiveToolErrorMax,
      compactionCount: sig.compactionCount,
      abortedCount: sig.abortedCount,
      errorCount: sig.errorCount,
      reworkCount: link?.reworkCount ?? 0,
      followUpCount: link?.followUpCount ?? link?.reworkCount ?? 0,
      retryCount: link?.retryCount ?? 0,
      maxChainDepth: link?.maxChainDepth ?? 0,
      ...(link?.linkState ? { linkState: link.linkState } : {}),
      ...(link?.runIds ? { linkRunIds: link.runIds } : {}),
      ...(link?.linkReason !== undefined ? { linkReason: link.linkReason } : {}),
    })
  }

  items.sort((a, b) => {
    if (sort === 'tokens_desc') return b.totalTokens - a.totalTokens || (b.endedAt ?? 0) - (a.endedAt ?? 0)
    if (sort === 'cost_desc') return (b.estimatedCostUsd ?? -1) - (a.estimatedCostUsd ?? -1) || b.totalTokens - a.totalTokens
    if (sort === 'context_peak') return (b.peakContextUsed ?? -1) - (a.peakContextUsed ?? -1) || b.totalTokens - a.totalTokens
    if (sort === 'requests_desc') return b.requestCount - a.requestCount || b.totalTokens - a.totalTokens
    return (b.endedAt ?? 0) - (a.endedAt ?? 0) || b.totalTokens - a.totalTokens
  })

  return {
    generatedAt: nowMs,
    items: items.slice(0, limit),
    totalMatched: items.length,
    sort,
    statusCounts,
    confidenceCounts,
    ...(meta.linkCoverage ? { linkCoverage: meta.linkCoverage } : {}),
  }
}

function compareRequestRows(a: RequestRowDto, b: RequestRowDto, sort: RequestsSort): number {
  if (sort === 'tokens_desc') return b.totalTokens - a.totalTokens || b.timestamp - a.timestamp
  if (sort === 'cost_desc') return (b.estimatedCostUsd ?? -1) - (a.estimatedCostUsd ?? -1) || b.totalTokens - a.totalTokens
  if (sort === 'duration_desc') return (b.durationMs ?? -1) - (a.durationMs ?? -1) || b.totalTokens - a.totalTokens
  if (sort === 'context_spike') return (b.contextDelta ?? -Infinity) - (a.contextDelta ?? -Infinity) || b.timestamp - a.timestamp
  return b.timestamp - a.timestamp
}

function findChildSessionsFor(files: readonly ParsedSessionFile[], sessionId: string): string[] {
  const out: string[] = []
  for (const f of files) {
    if (f.session.parentSessionId !== sessionId) continue
    if (!out.includes(f.session.sessionId)) out.push(f.session.sessionId)
  }
  return out
}

function buildRequestRowDto(
  file: ParsedSessionFile,
  r: ParsedSessionFile['requests'][number],
  curCtx: number | null,
  delta: number | null,
  ctxWin: number | null,
  cwd: string | null,
  children: string[],
  link: SessionLinkMeta | null,
  match: PricingMatchResult
): RequestRowDto {
  const totalTokens = r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens + r.outputTokens
  const cacheDenom = r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens
  const cacheHitRate = cacheDenom > 0 ? Math.round((r.cacheReadTokens / cacheDenom) * 1000) / 1000 : null
  const contextPct =
    curCtx !== null && ctxWin !== null && ctxWin > 0
      ? Math.min(100, Math.round((curCtx / ctxWin) * 1000) / 10)
      : null

  const effDurMs =
    typeof r.durationMs === 'number' && r.durationMs > 0
      ? r.durationKind === 'step_delta'
        ? Math.min(r.durationMs, STEP_DELTA_CAP_MS)
        : r.durationMs
      : null
  const tokensPerSec =
    effDurMs !== null && r.outputTokens > 0
      ? Math.round((r.outputTokens / (effDurMs / 1000)) * 10) / 10
      : null

  const cost = estimateRequestCost(r, match)
  const estimatedCostUsd = cost.totalUsd !== null ? Math.round(cost.totalUsd * 1_000_000) / 1_000_000 : null

  return {
    requestId: r.requestId,
    provider: file.provider,
    sessionId: file.session.sessionId,
    timestamp: r.timestamp,
    model: r.model ?? null,
    inputTokens: r.inputTokens,
    cacheReadTokens: r.cacheReadTokens,
    cacheWriteTokens: r.cacheWriteTokens,
    outputTokens: r.outputTokens,
    reasoningTokens: r.reasoningTokens,
    totalTokens,
    estimatedCostUsd,
    costMatchKind: match.matchKind,
    costMatchedModel: match.matchedKey,
    reportedCostUsd: typeof r.reportedCostUsd === 'number' && Number.isFinite(r.reportedCostUsd) ? r.reportedCostUsd : null,
    cacheHitRate,
    durationMs: r.durationMs ?? null,
    durationKind: r.durationKind,
    tokensPerSec,
    contextUsed: curCtx,
    contextWindow: ctxWin,
    contextPct,
    contextDelta: delta,
    summary: r.summary,
    cwd,
    parentSessionId: file.session.parentSessionId ?? null,
    childSessionIds: children,
    confidence: link ? link.confidence : 'unlinked',
    linkSource: link ? link.linkSource : 'session_only',
    dispatchId: link ? link.dispatchId : null,
    taskId: link ? link.taskId : null,
    runId: link ? link.runId : null,
  }
}

export function queryRequests(
  files: readonly ParsedSessionFile[],
  query: RequestsQuery | undefined,
  meta: RequestsQueryMeta,
  nowMs = Date.now()
): RequestsPageResponse {
  const revision = meta.revision ?? 0
  const hasKnownRev = typeof query?.knownRevision === 'number' && Number.isFinite(query.knownRevision)
  const sort = normalizeSort(query?.sort)
  const limit = Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.round(query?.limit ?? DEFAULT_PAGE_LIMIT)))

  // Fast path 1: nothing affecting Requests changed since client's knownRevision
  if (hasKnownRev && meta.delta?.kind === 'unchanged') {
    return {
      generatedAt: nowMs,
      revision,
      unchanged: true,
      mode: 'delta',
      items: [],
      totalMatched: 0,
      nextCursor: null,
      hasMore: false,
      sort,
      limit,
    }
  }

  const window = resolveDateRangeWindow(
    {
      dateRange: query?.dateRange,
      days: query?.days,
      historyDays: meta.historyDays,
      tzOffsetMin: query?.tzOffsetMin,
    },
    nowMs
  )
  const cutoffMs = window.sinceMs
  const untilMs = window.untilMs
  const sessionFilter =
    Array.isArray(query?.sessionIds) && query!.sessionIds!.length > 0
      ? new Set(query!.sessionIds!.filter((s): s is string => typeof s === 'string' && s.length > 0))
      : query?.sessionId?.trim()
        ? new Set([query.sessionId.trim()])
        : null
  const effectiveWsPath = normalizeWorktreePath(
    query?.workspacePath ?? meta.selectedWorkspacePath ?? meta.activeWorkspacePath
  )
  // When drilling down to explicit sessionId(s), skip active workspace filter so linked subagents/dispatches are never hidden.
  const requestedScope = sessionFilter ? 'all' : (query?.scope ?? (effectiveWsPath ? 'workspace' : 'all'))
  const scope =
    requestedScope === 'workspace' && effectiveWsPath
      ? 'workspace'
      : requestedScope === 'project'
        ? 'project'
        : 'all'
  const wsFilter = scope === 'workspace' ? effectiveWsPath : null
  const childPaths = meta.childWorktreePaths ?? []
  const projectRootPaths = (meta.projectRootPaths ?? [])
    .map((p) => normalizeWorktreePath(p))
    .filter((p): p is string => Boolean(p))
  const excludeRootPaths = meta.excludeRootPaths
    ? meta.excludeRootPaths
        .map((p) => normalizeWorktreePath(p))
        .filter((p): p is string => Boolean(p))
    : undefined
  const scopeSel: ScopeSelection = {
    scope,
    workspacePath: wsFilter,
    childWorktreePaths: childPaths,
    projectRootPaths,
    excludeRootPaths,
    worktreeFilter: normalizeWorktreePath(query?.worktree),
  }
  const agentSet = buildFilterSet(query?.agents, query?.agent, VALID_PROVIDERS)
  const modelFilter = query?.model?.trim() || null
  const getMatch = makeMatchLookup(meta.pricing)

  // Fast path 2: O(changed files) delta extraction when only append-only request additions occurred
  if (hasKnownRev && meta.delta?.kind === 'delta') {
    let totalMatched = 0
    const deltaRows: RequestRowDto[] = []
    let deltaOverflow = false

    for (const file of files) {
      if (!sessionFilter && (file.session.endedAt ?? file.mtimeMs) < cutoffMs) continue
      if (
        !sessionFilter &&
        untilMs !== null &&
        file.session.startedAt !== null &&
        file.session.startedAt >= untilMs
      ) {
        continue
      }
      if (sessionFilter && !sessionFilter.has(file.session.sessionId)) continue
      const cwd = normalizeWorktreePath(file.session.cwd)
      if (!sessionFilter && !matchesScopeSelection(cwd, scopeSel)) continue
      if (agentSet && !agentSet.has(file.provider)) continue

      if (
        !modelFilter &&
        (sessionFilter ||
          (file.session.startedAt !== null &&
            file.session.startedAt >= cutoffMs &&
            (untilMs === null || (file.session.endedAt ?? file.mtimeMs) < untilMs)))
      ) {
        totalMatched += file.requests.length
      } else {
        for (const r of file.requests) {
          if (!sessionFilter && r.timestamp < cutoffMs) continue
          if (!sessionFilter && untilMs !== null && r.timestamp >= untilMs) continue
          if (modelFilter && r.model !== modelFilter) continue
          totalMatched++
        }
      }

      const rawStart = meta.delta.fileStartIndices.get(file.filePath)
      if (rawStart === undefined) continue
      const startIndex = Math.max(0, Math.min(file.requests.length, rawStart))
      if (startIndex >= file.requests.length) continue

      const ctxWin = file.session.contextWindow ?? null
      const children = findChildSessionsFor(files, file.session.sessionId)
      const link = meta.sessionLinks?.get(file.session.sessionId) ?? null

      if (isChronological(file.requests)) {
        let prevCtx: number | null = null
        for (let i = startIndex - 1; i >= 0; i--) {
          const c = file.requests[i].contextUsed
          if (typeof c === 'number') {
            prevCtx = c
            break
          }
        }
        for (let i = startIndex; i < file.requests.length; i++) {
          const r = file.requests[i]
          const curCtx = typeof r.contextUsed === 'number' ? r.contextUsed : null
          const delta = curCtx !== null && prevCtx !== null ? curCtx - prevCtx : null
          if (curCtx !== null) prevCtx = curCtx
          if (!sessionFilter && r.timestamp < cutoffMs) continue
          if (!sessionFilter && untilMs !== null && r.timestamp >= untilMs) continue
          if (modelFilter && r.model !== modelFilter) continue
          deltaRows.push(buildRequestRowDto(file, r, curCtx, delta, ctxWin, cwd, children, link, getMatch(r.model)))
          if (deltaRows.length > MAX_DELTA_ITEMS) {
            deltaOverflow = true
            break
          }
        }
      } else {
        const indexed = file.requests
          .map((r, origIdx) => ({ r, origIdx }))
          .sort((a, b) => a.r.timestamp - b.r.timestamp)
        let prevCtx: number | null = null
        for (const { r, origIdx } of indexed) {
          const curCtx = typeof r.contextUsed === 'number' ? r.contextUsed : null
          const delta = curCtx !== null && prevCtx !== null ? curCtx - prevCtx : null
          if (curCtx !== null) prevCtx = curCtx
          if (origIdx < startIndex) continue
          if (!sessionFilter && r.timestamp < cutoffMs) continue
          if (!sessionFilter && untilMs !== null && r.timestamp >= untilMs) continue
          if (modelFilter && r.model !== modelFilter) continue
          deltaRows.push(buildRequestRowDto(file, r, curCtx, delta, ctxWin, cwd, children, link, getMatch(r.model)))
          if (deltaRows.length > MAX_DELTA_ITEMS) {
            deltaOverflow = true
            break
          }
        }
      }
      if (deltaOverflow) break
    }

    if (!deltaOverflow) {
      deltaRows.sort((a, b) => compareRequestRows(a, b, sort))
      return {
        generatedAt: nowMs,
        revision,
        unchanged: false,
        mode: 'delta',
        items: deltaRows,
        totalMatched,
        nextCursor: null,
        hasMore: totalMatched > 0,
        sort,
        limit,
      }
    }
  }

  const offset = query?.cursor
    ? decodeCursor(query.cursor)
    : typeof query?.offset === 'number' && Number.isFinite(query.offset) && query.offset >= 0
      ? Math.floor(query.offset)
      : 0

  const childSessionsMap = buildChildSessionsMap(files, new Map(files.map((f) => [f.filePath, f])))
  const rows: RequestRowDto[] = []

  for (const file of files) {
    if (!sessionFilter && (file.session.endedAt ?? file.mtimeMs) < cutoffMs) continue
    if (
      !sessionFilter &&
      untilMs !== null &&
      file.session.startedAt !== null &&
      file.session.startedAt >= untilMs
    ) {
      continue
    }
    if (sessionFilter && !sessionFilter.has(file.session.sessionId)) continue
    const cwd = normalizeWorktreePath(file.session.cwd)
    if (!sessionFilter && !matchesScopeSelection(cwd, scopeSel)) continue
    if (agentSet && !agentSet.has(file.provider)) continue

    const ctxWin = file.session.contextWindow ?? null
    const children = childSessionsMap.get(file.session.sessionId) ?? []
    const link = meta.sessionLinks?.get(file.session.sessionId) ?? null
    const orderedReqs = isChronological(file.requests)
      ? file.requests
      : [...file.requests].sort((a, b) => a.timestamp - b.timestamp)
    let prevCtx: number | null = null

    for (const r of orderedReqs) {
      const curCtx = typeof r.contextUsed === 'number' ? r.contextUsed : null
      const delta = curCtx !== null && prevCtx !== null ? curCtx - prevCtx : null
      if (curCtx !== null) prevCtx = curCtx

      if (!sessionFilter && r.timestamp < cutoffMs) continue
      if (!sessionFilter && untilMs !== null && r.timestamp >= untilMs) continue
      if (modelFilter && r.model !== modelFilter) continue

      rows.push(buildRequestRowDto(file, r, curCtx, delta, ctxWin, cwd, children, link, getMatch(r.model)))
    }
  }

  rows.sort((a, b) => compareRequestRows(a, b, sort))

  const totalMatched = rows.length
  const safeOffset = Math.min(offset, totalMatched)
  const items = rows.slice(safeOffset, safeOffset + limit)
  const nextOffset = safeOffset + items.length
  const hasMore = nextOffset < totalMatched

  return {
    generatedAt: nowMs,
    revision,
    unchanged: false,
    mode: 'full',
    items,
    totalMatched,
    nextCursor: hasMore ? encodeCursor(nextOffset) : null,
    hasMore,
    sort,
    limit,
  }
}