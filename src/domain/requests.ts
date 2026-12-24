/**
 * Per-request cursor-paginated query engine and Session summary query engine.
 * Ensures zero `undefined` own keys on every returned DTO.
 */
import { matchesWorkspaceScope, normalizeWorktreePath, STEP_DELTA_CAP_MS } from './metrics'
import type { AgentProvider, DispatchNode, LinkConfidence, ParsedSessionFile, SessionStatus } from './model'
import type {
  RequestRowDto,
  RequestsPageResponse,
  RequestsQuery,
  RequestsSort,
  SessionContextPoint,
  SessionsListResponse,
  SessionsQuery,
  SessionsSort,
  SessionSummaryDto,
} from '../protocol'

const DEFAULT_PAGE_LIMIT = 50
const MAX_PAGE_LIMIT = 100
const DEFAULT_SESSIONS_LIMIT = 60
const MAX_SESSION_CURVE_POINTS = 24

export interface SessionLinkMeta {
  dispatchId: string | null
  taskId: string | null
  runId: string | null
  confidence: LinkConfidence
  linkSource: DispatchNode['linkSource'] | 'session_only'
}

export interface RequestsQueryMeta {
  historyDays: number
  activeWorkspacePath: string | null
  childWorktreePaths?: readonly string[]
  sessionLinks?: ReadonlyMap<string, SessionLinkMeta>
  sessionLiveStatuses?: ReadonlyMap<string, { state: string; updatedAt: number }>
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

function resolveSessionStatus(
  file: ParsedSessionFile,
  liveStatus: { state: string; updatedAt: number } | undefined,
  nowMs: number
): SessionStatus {
  if (liveStatus && nowMs - liveStatus.updatedAt <= 300_000) {
    if (liveStatus.state === 'working') return 'active'
    if (liveStatus.state === 'waiting' || liveStatus.state === 'blocked') return 'waiting'
    if (liveStatus.state === 'done') return 'completed'
  }
  if (file.session.lastStatus === 'error') return 'error'
  if (file.session.lastStatus === 'active' && nowMs - file.mtimeMs <= 300_000) return 'active'
  if (file.session.lastStatus === 'completed') return 'completed'
  if (nowMs - file.mtimeMs <= 120_000) return 'active'
  return 'completed'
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

function buildChildSessionsMap(files: readonly ParsedSessionFile[]): Map<string, string[]> {
  const map = new Map<string, string[]>()
  for (const f of files) {
    const pid = f.session.parentSessionId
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
  if (raw === 'tokens_desc' || raw === 'duration_desc' || raw === 'context_spike') return raw
  return 'time_desc'
}

function normalizeSessionsSort(raw: SessionsSort | undefined): SessionsSort {
  if (raw === 'tokens_desc' || raw === 'context_peak' || raw === 'requests_desc') return raw
  return 'time_desc'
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
  const days = Math.max(1, Math.min(365, Math.round(query?.days ?? meta.historyDays)))
  const cutoffMs = nowMs - days * 86_400_000
  const requestedScope = query?.scope ?? (meta.activeWorkspacePath ? 'workspace' : 'all')
  const scope = requestedScope === 'workspace' && meta.activeWorkspacePath ? 'workspace' : 'all'
  const wsFilter = scope === 'workspace' ? normalizeWorktreePath(meta.activeWorkspacePath) : null
  const childPaths = meta.childWorktreePaths ?? []
  const agentSet = buildFilterSet(query?.agents, query?.agent, VALID_PROVIDERS)
  const modelFilter = query?.model?.trim() || null
  const worktreeFilter = normalizeWorktreePath(query?.worktree)
  const sort = normalizeSessionsSort(query?.sort)
  const limit = Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.round(query?.limit ?? DEFAULT_SESSIONS_LIMIT)))

  const childSessionsMap = buildChildSessionsMap(files)
  const statusSet = buildFilterSet(query?.statuses, query?.status, VALID_STATUSES)
  const confSet = buildFilterSet(query?.confidences, query?.confidence, VALID_CONFS)
  const statusCounts: Record<SessionStatus, number> = { active: 0, waiting: 0, completed: 0, error: 0 }
  const confidenceCounts: Record<LinkConfidence, number> = { exact: 0, inferred: 0, unlinked: 0 }
  const items: SessionSummaryDto[] = []

  for (const file of files) {
    if ((file.session.endedAt ?? file.mtimeMs) < cutoffMs) continue
    const cwd = normalizeWorktreePath(file.session.cwd)
    if (!matchesWorkspaceScope(cwd, scope, wsFilter, childPaths, worktreeFilter)) continue
    if (agentSet && !agentSet.has(file.provider)) continue

    const filteredReqs = file.requests.filter(
      (r) => r.timestamp >= cutoffMs && (!modelFilter || r.model === modelFilter)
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
    let activeMs = 0
    let peakContextUsed: number | null = null
    const modelCounts = new Map<string, number>()

    for (const r of orderedReqs) {
      inputTokens += r.inputTokens
      outputTokens += r.outputTokens
      cacheReadTokens += r.cacheReadTokens
      cacheWriteTokens += r.cacheWriteTokens
      reasoningTokens += r.reasoningTokens
      if (typeof r.durationMs === 'number' && r.durationMs > 0) {
        activeMs += r.durationKind === 'step_delta' ? Math.min(r.durationMs, STEP_DELTA_CAP_MS) : r.durationMs
      }
      if (typeof r.contextUsed === 'number' && r.contextUsed > 0) {
        if (peakContextUsed === null || r.contextUsed > peakContextUsed) peakContextUsed = r.contextUsed
      }
      if (r.model) modelCounts.set(r.model, (modelCounts.get(r.model) ?? 0) + 1)
    }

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
    const wallMs = Math.max(endedAt - startedAt, activeMs)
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
      requestCount: orderedReqs.length,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      totalTokens,
      cacheHitRate,
      peakContextUsed,
      contextWindow: ctxWin,
      peakContextPct,
      contextCurve: sampleContextCurve(orderedReqs, ctxWin),
      parentSessionId: file.session.parentSessionId ?? null,
      childSessionIds: childSessionsMap.get(file.session.sessionId) ?? [],
      confidence,
      linkSource: link ? link.linkSource : 'session_only',
      dispatchId: link ? link.dispatchId : null,
      taskId: link ? link.taskId : null,
      runId: link ? link.runId : null,
    })
  }

  items.sort((a, b) => {
    if (sort === 'tokens_desc') return b.totalTokens - a.totalTokens || (b.endedAt ?? 0) - (a.endedAt ?? 0)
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
  }
}

export function queryRequests(
  files: readonly ParsedSessionFile[],
  query: RequestsQuery | undefined,
  meta: RequestsQueryMeta,
  nowMs = Date.now()
): RequestsPageResponse {
  const days = Math.max(1, Math.min(365, Math.round(query?.days ?? meta.historyDays)))
  const cutoffMs = nowMs - days * 86_400_000
  const sessionFilter =
    Array.isArray(query?.sessionIds) && query!.sessionIds!.length > 0
      ? new Set(query!.sessionIds!.filter((s): s is string => typeof s === 'string' && s.length > 0))
      : query?.sessionId?.trim()
        ? new Set([query.sessionId.trim()])
        : null
  // When drilling down to explicit sessionId(s), skip active workspace filter so linked subagents/dispatches are never hidden.
  const requestedScope = sessionFilter ? 'all' : (query?.scope ?? (meta.activeWorkspacePath ? 'workspace' : 'all'))
  const scope = requestedScope === 'workspace' && meta.activeWorkspacePath ? 'workspace' : 'all'
  const wsFilter = scope === 'workspace' ? normalizeWorktreePath(meta.activeWorkspacePath) : null
  const childPaths = meta.childWorktreePaths ?? []
  const agentSet = buildFilterSet(query?.agents, query?.agent, VALID_PROVIDERS)
  const modelFilter = query?.model?.trim() || null
  const worktreeFilter = normalizeWorktreePath(query?.worktree)
  const sort = normalizeSort(query?.sort)
  const limit = Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.round(query?.limit ?? DEFAULT_PAGE_LIMIT)))
  const offset = decodeCursor(query?.cursor)

  const childSessionsMap = buildChildSessionsMap(files)
  const rows: RequestRowDto[] = []

  for (const file of files) {
    if (!sessionFilter && (file.session.endedAt ?? file.mtimeMs) < cutoffMs) continue
    if (sessionFilter && !sessionFilter.has(file.session.sessionId)) continue
    const cwd = normalizeWorktreePath(file.session.cwd)
    if (!sessionFilter && !matchesWorkspaceScope(cwd, scope, wsFilter, childPaths, worktreeFilter)) continue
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
      if (modelFilter && r.model !== modelFilter) continue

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

      rows.push({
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
      })
    }
  }

  rows.sort((a, b) => {
    if (sort === 'tokens_desc') return b.totalTokens - a.totalTokens || b.timestamp - a.timestamp
    if (sort === 'duration_desc') return (b.durationMs ?? -1) - (a.durationMs ?? -1) || b.totalTokens - a.totalTokens
    if (sort === 'context_spike') return (b.contextDelta ?? -Infinity) - (a.contextDelta ?? -Infinity) || b.timestamp - a.timestamp
    return b.timestamp - a.timestamp
  })

  const totalMatched = rows.length
  const safeOffset = Math.min(offset, totalMatched)
  const items = rows.slice(safeOffset, safeOffset + limit)
  const nextOffset = safeOffset + items.length
  const hasMore = nextOffset < totalMatched

  return {
    generatedAt: nowMs,
    items,
    totalMatched,
    nextCursor: hasMore ? encodeCursor(nextOffset) : null,
    hasMore,
    sort,
    limit,
  }
}