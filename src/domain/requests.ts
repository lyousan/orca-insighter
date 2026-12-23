/**
 * Per-request cursor-paginated query engine and Context inflation curve sampler (Phase 3).
 * Ensures zero `undefined` own keys on every returned DTO.
 */
import type { DispatchNode, LinkConfidence, ParsedSessionFile } from './model'
import { resolveRequestCost, type PricingTable } from './pricing'
import type {
  ContextCurvePoint,
  OverviewQuery,
  RequestRowDto,
  RequestsPageResponse,
  RequestsQuery,
  RequestsSort,
} from '../protocol'

const DEFAULT_PAGE_LIMIT = 50
const MAX_PAGE_LIMIT = 100
const MAX_CURVE_POINTS = 36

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
  sessionLinks?: ReadonlyMap<string, SessionLinkMeta>
}

function normalizePath(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim().replace(/\/+$/, '')
  return trimmed || null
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

export function computeContextCurve(
  files: readonly ParsedSessionFile[],
  query: Pick<OverviewQuery, 'scope' | 'days' | 'agent' | 'model' | 'worktree'> | undefined,
  meta: Pick<RequestsQueryMeta, 'historyDays' | 'activeWorkspacePath'>,
  nowMs = Date.now()
): ContextCurvePoint[] {
  const days = Math.max(1, Math.min(365, Math.round(query?.days ?? meta.historyDays)))
  const cutoffMs = nowMs - days * 86_400_000
  const requestedScope = query?.scope ?? (meta.activeWorkspacePath ? 'workspace' : 'all')
  const scope = requestedScope === 'workspace' && meta.activeWorkspacePath ? 'workspace' : 'all'
  const wsFilter = scope === 'workspace' ? normalizePath(meta.activeWorkspacePath) : null
  const agentFilter = query?.agent && query.agent !== 'all' ? query.agent : 'all'
  const modelFilter = query?.model?.trim() || null
  const worktreeFilter = normalizePath(query?.worktree)

  let bestFile: ParsedSessionFile | null = null
  let bestPeak = 0

  for (const file of files) {
    if ((file.session.endedAt ?? file.mtimeMs) < cutoffMs) continue
    const cwd = normalizePath(file.session.cwd)
    if (wsFilter && (!cwd || !(cwd === wsFilter || cwd.startsWith(wsFilter + '/')))) continue
    if (agentFilter !== 'all' && file.provider !== agentFilter) continue
    if (worktreeFilter && (!cwd || !(cwd === worktreeFilter || cwd.startsWith(worktreeFilter + '/')))) continue
    let peak = 0
    let matchedCount = 0
    for (const r of file.requests) {
      if (r.timestamp < cutoffMs) continue
      if (modelFilter && r.model !== modelFilter) continue
      matchedCount++
      if (typeof r.contextUsed === 'number' && r.contextUsed > peak) peak = r.contextUsed
    }
    if (matchedCount >= 2 && peak > bestPeak) {
      bestPeak = peak
      bestFile = file
    }
  }

  if (!bestFile) return []
  const ctxWin = bestFile.session.contextWindow
  const pts = bestFile.requests
    .filter((r) => r.timestamp >= cutoffMs && (!modelFilter || r.model === modelFilter) && typeof r.contextUsed === 'number' && r.contextUsed > 0)
    .sort((a, b) => a.timestamp - b.timestamp)

  if (pts.length === 0) return []
  const sampled: ContextCurvePoint[] = []
  if (pts.length <= MAX_CURVE_POINTS) {
    for (const r of pts) {
      const used = r.contextUsed as number
      sampled.push({
        timestamp: r.timestamp,
        contextUsed: used,
        contextPct: ctxWin && ctxWin > 0 ? Math.min(100, Math.round((used / ctxWin) * 1000) / 10) : null,
        provider: bestFile.provider,
        sessionId: bestFile.session.sessionId,
      })
    }
  } else {
    for (let i = 0; i < MAX_CURVE_POINTS; i++) {
      const idx = Math.min(pts.length - 1, Math.round((i * (pts.length - 1)) / (MAX_CURVE_POINTS - 1)))
      const r = pts[idx]
      const used = r.contextUsed as number
      sampled.push({
        timestamp: r.timestamp,
        contextUsed: used,
        contextPct: ctxWin && ctxWin > 0 ? Math.min(100, Math.round((used / ctxWin) * 1000) / 10) : null,
        provider: bestFile.provider,
        sessionId: bestFile.session.sessionId,
      })
    }
  }
  return sampled
}

function normalizeSort(raw: RequestsSort | undefined): RequestsSort {
  if (raw === 'tokens_desc' || raw === 'cost_desc' || raw === 'context_spike') return raw
  return 'time_desc'
}

export function queryRequests(
  files: readonly ParsedSessionFile[],
  query: RequestsQuery | undefined,
  pricingTable: PricingTable,
  meta: RequestsQueryMeta,
  nowMs = Date.now()
): RequestsPageResponse {
  const days = Math.max(1, Math.min(365, Math.round(query?.days ?? meta.historyDays)))
  const cutoffMs = nowMs - days * 86_400_000
  const sessionFilter =
    Array.isArray(query?.sessionIds) && query!.sessionIds!.length > 0
      ? new Set(query!.sessionIds!.filter((s): s is string => typeof s === 'string' && s.length > 0))
      : null
  // When drilling down to explicit sessionIds from Tree, skip active workspace filter so linked subagents/dispatches are never hidden.
  const requestedScope = sessionFilter ? 'all' : (query?.scope ?? (meta.activeWorkspacePath ? 'workspace' : 'all'))
  const scope = requestedScope === 'workspace' && meta.activeWorkspacePath ? 'workspace' : 'all'
  const wsFilter = scope === 'workspace' ? normalizePath(meta.activeWorkspacePath) : null
  const agentFilter = query?.agent && query.agent !== 'all' ? query.agent : 'all'
  const modelFilter = query?.model?.trim() || null
  const worktreeFilter = normalizePath(query?.worktree)
  const sort = normalizeSort(query?.sort)
  const limit = Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.round(query?.limit ?? DEFAULT_PAGE_LIMIT)))
  const offset = decodeCursor(query?.cursor)

  // Build parent -> child session ids index
  const childSessionsMap = new Map<string, string[]>()
  for (const f of files) {
    const pid = f.session.parentSessionId
    if (!pid) continue
    let list = childSessionsMap.get(pid)
    if (!list) {
      list = []
      childSessionsMap.set(pid, list)
    }
    if (!list.includes(f.session.sessionId)) list.push(f.session.sessionId)
  }

  const rows: RequestRowDto[] = []

  for (const file of files) {
    if (!sessionFilter && (file.session.endedAt ?? file.mtimeMs) < cutoffMs) continue
    if (sessionFilter && !sessionFilter.has(file.session.sessionId)) continue
    const cwd = normalizePath(file.session.cwd)
    if (wsFilter && (!cwd || !(cwd === wsFilter || cwd.startsWith(wsFilter + '/')))) continue
    if (agentFilter !== 'all' && file.provider !== agentFilter) continue
    if (worktreeFilter && (!cwd || !(cwd === worktreeFilter || cwd.startsWith(worktreeFilter + '/')))) continue

    const ctxWin = file.session.contextWindow ?? null
    const children = childSessionsMap.get(file.session.sessionId) ?? []
    const link = meta.sessionLinks?.get(file.session.sessionId) ?? null
    const orderedReqs = [...file.requests].sort((a, b) => a.timestamp - b.timestamp)
    let prevCtx: number | null = null

    for (const r of orderedReqs) {
      const curCtx = typeof r.contextUsed === 'number' ? r.contextUsed : null
      const delta = curCtx !== null && prevCtx !== null ? curCtx - prevCtx : null
      if (curCtx !== null) prevCtx = curCtx

      if (!sessionFilter && r.timestamp < cutoffMs) continue
      if (modelFilter && r.model !== modelFilter) continue

      const { costUsd, costKind } = resolveRequestCost(r, pricingTable)
      const totalTokens = r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens + r.outputTokens
      const contextPct =
        curCtx !== null && ctxWin !== null && ctxWin > 0
          ? Math.min(100, Math.round((curCtx / ctxWin) * 1000) / 10)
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
        costUsd,
        costKind,
        durationMs: r.durationMs ?? null,
        durationKind: r.durationKind,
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
    if (sort === 'cost_desc') return (b.costUsd ?? -1) - (a.costUsd ?? -1) || b.totalTokens - a.totalTokens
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
