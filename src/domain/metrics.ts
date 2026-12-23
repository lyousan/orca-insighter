/**
 * Aggregation & formatting engine for Overview KPIs, dimension rankings, and StatusBarItem.
 */
import type { AgentProvider, ParsedSessionFile } from './model'
import { resolveRequestCost, type PricingTable } from './pricing'
import { computeContextCurve } from './requests'
import type { OverviewQuery, OverviewResponse, RankingDimension, RankingRow } from '../protocol'

export const STEP_DELTA_CAP_MS = 120_000
const MAX_RANKING_ROWS = 30
const MAX_UNKNOWN_MODELS = 10
const MAX_FILTER_OPTIONS = 60

export interface OverviewMeta {
  historyDays: number
  activeWorkspacePath: string | null
  activeWorkspaceName: string | null
  pricingOverrideError: string | null
  indexing: OverviewResponse['indexing']
}

interface BucketAcc {
  key: string
  label: string
  sublabel?: string
  provider?: AgentProvider
  tokens: number
  costUsd: number
  reportedCount: number
  estimatedCount: number
  unknownCount: number
  requests: number
  sessionIds: Set<string>
}

export function normalizeWorktreePath(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim().replace(/\/+$/, '')
  return trimmed || null
}

function shortPathLabel(p: string): string {
  const parts = p.split('/').filter(Boolean)
  if (parts.length <= 2) return p
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`
}

function providerLabel(provider: AgentProvider): string {
  if (provider === 'codex') return 'Codex'
  if (provider === 'agy') return 'Antigravity (agy)'
  return 'Pi'
}

function toBucketCostKind(b: BucketAcc): RankingRow['costKind'] {
  const known = b.reportedCount + b.estimatedCount
  if (known === 0) return 'unknown'
  if (b.reportedCount > 0 && b.estimatedCount === 0 && b.unknownCount === 0) return 'reported'
  if (b.estimatedCount > 0 && b.reportedCount === 0 && b.unknownCount === 0) return 'estimated'
  return 'mixed'
}

function addToBucket(
  map: Map<string, BucketAcc>,
  key: string,
  label: string,
  opts: {
    sublabel?: string
    provider?: AgentProvider
    tokens: number
    costUsd: number | null
    costKind: 'reported' | 'estimated' | 'unknown'
    sessionId: string
  }
): void {
  let b = map.get(key)
  if (!b) {
    b = {
      key,
      label,
      sublabel: opts.sublabel,
      provider: opts.provider,
      tokens: 0,
      costUsd: 0,
      reportedCount: 0,
      estimatedCount: 0,
      unknownCount: 0,
      requests: 0,
      sessionIds: new Set<string>(),
    }
    map.set(key, b)
  }
  b.tokens += opts.tokens
  if (opts.costUsd !== null) b.costUsd += opts.costUsd
  if (opts.costKind === 'reported') b.reportedCount++
  else if (opts.costKind === 'estimated') b.estimatedCount++
  else b.unknownCount++
  b.requests++
  b.sessionIds.add(opts.sessionId)
}

function finalizeRanking(map: Map<string, BucketAcc>, totalTokens: number): RankingRow[] {
  return [...map.values()]
    .sort((a, b) => b.tokens - a.tokens || b.costUsd - a.costUsd)
    .slice(0, MAX_RANKING_ROWS)
    .map((b) => {
      const row: RankingRow = {
        key: b.key,
        label: b.label,
        tokens: b.tokens,
        costUsd: Number.isFinite(b.costUsd) ? b.costUsd : 0,
        costKind: toBucketCostKind(b),
        requests: b.requests,
        sessions: b.sessionIds.size,
        sharePct: totalTokens > 0 ? Math.round((b.tokens / totalTokens) * 1000) / 10 : 0,
      }
      if (b.sublabel !== undefined) row.sublabel = b.sublabel
      if (b.provider !== undefined) row.provider = b.provider
      return row
    })
}

export function computeOverview(
  files: readonly ParsedSessionFile[],
  query: OverviewQuery | undefined,
  pricingTable: PricingTable,
  meta: OverviewMeta,
  nowMs = Date.now()
): OverviewResponse {
  const days = Math.max(1, Math.min(365, Math.round(query?.days ?? meta.historyDays)))
  const cutoffMs = nowMs - days * 86_400_000
  const requestedScope = query?.scope ?? (meta.activeWorkspacePath ? 'workspace' : 'all')
  const scope = requestedScope === 'workspace' && meta.activeWorkspacePath ? 'workspace' : 'all'
  const wsFilter = scope === 'workspace' ? normalizeWorktreePath(meta.activeWorkspacePath) : null
  const agentFilter = query?.agent && query.agent !== 'all' ? query.agent : 'all'
  const modelFilter = query?.model?.trim() || null
  const worktreeFilter = normalizeWorktreePath(query?.worktree)

  const modelOptions = new Set<string>()
  const worktreeOptions = new Set<string>()

  let inputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let outputTokens = 0
  let reasoningTokens = 0
  let reportedCostUsd = 0
  let estimatedCostUsd = 0
  let unknownCostRequests = 0
  const unknownModelsSet = new Set<string>()

  let wallMs = 0
  let activeMs = 0
  let peakContextUsed: number | null = null
  let peakContextWindow: number | null = null
  let transcriptBytes = 0
  let artifactsBytes = 0
  let parseErrors = 0
  let requestCount = 0
  const matchedSessions = new Set<string>()

  const buckets: Record<RankingDimension, Map<string, BucketAcc>> = {
    agent: new Map(),
    model: new Map(),
    worktree: new Map(),
    session: new Map(),
  }

  for (const file of files) {
    parseErrors += file.parseErrors
    const sessionCwd = normalizeWorktreePath(file.session.cwd)
    if (sessionCwd) worktreeOptions.add(sessionCwd)

    // Collect model options from files within time window
    const sessionLastTs = file.session.endedAt ?? file.mtimeMs
    if (sessionLastTs < cutoffMs) continue
    for (const m of file.session.models) {
      if (m) modelOptions.add(m)
    }

    if (wsFilter && (!sessionCwd || !(sessionCwd === wsFilter || sessionCwd.startsWith(wsFilter + '/')))) {
      continue
    }
    if (agentFilter !== 'all' && file.provider !== agentFilter) continue
    if (worktreeFilter && (!sessionCwd || !(sessionCwd === worktreeFilter || sessionCwd.startsWith(worktreeFilter + '/')))) {
      continue
    }

    let sessionMatched = false
    let sessFirstTs: number | null = null
    let sessLastTs: number | null = null
    let sessActiveMs = 0

    for (const req of file.requests) {
      if (req.timestamp < cutoffMs) continue
      if (modelFilter && req.model !== modelFilter) continue

      sessionMatched = true
      requestCount++
      if (req.model) modelOptions.add(req.model)

      const reqTokens = req.inputTokens + req.cacheReadTokens + req.cacheWriteTokens + req.outputTokens
      inputTokens += req.inputTokens
      cacheReadTokens += req.cacheReadTokens
      cacheWriteTokens += req.cacheWriteTokens
      outputTokens += req.outputTokens
      reasoningTokens += req.reasoningTokens

      const { costUsd, costKind } = resolveRequestCost(req, pricingTable)
      if (costKind === 'reported' && costUsd !== null) reportedCostUsd += costUsd
      else if (costKind === 'estimated' && costUsd !== null) estimatedCostUsd += costUsd
      else {
        unknownCostRequests++
        if (req.model && unknownModelsSet.size < MAX_UNKNOWN_MODELS) unknownModelsSet.add(req.model)
      }

      if (sessFirstTs === null || req.timestamp < sessFirstTs) sessFirstTs = req.timestamp
      if (sessLastTs === null || req.timestamp > sessLastTs) sessLastTs = req.timestamp
      if (typeof req.durationMs === 'number' && req.durationMs > 0) {
        const bounded = req.durationKind === 'step_delta' ? Math.min(req.durationMs, STEP_DELTA_CAP_MS) : req.durationMs
        sessActiveMs += bounded
      }

      if (typeof req.contextUsed === 'number' && req.contextUsed > 0) {
        if (peakContextUsed === null || req.contextUsed > peakContextUsed) {
          peakContextUsed = req.contextUsed
          peakContextWindow = file.session.contextWindow ?? peakContextWindow
        }
      }

      const worktreeKey = sessionCwd ?? '(unknown)'
      const worktreeLbl = sessionCwd ? shortPathLabel(sessionCwd) : '未知工作区'
      const modelKey = req.model ?? '(unknown)'
      const sessionKey = `${file.provider}:${file.session.sessionId}`
      const shortSession = file.session.sessionId.slice(0, 12)

      addToBucket(buckets.agent, file.provider, providerLabel(file.provider), {
        provider: file.provider,
        tokens: reqTokens,
        costUsd,
        costKind,
        sessionId: sessionKey,
      })
      addToBucket(buckets.model, modelKey, req.model ?? '未知模型', {
        provider: file.provider,
        tokens: reqTokens,
        costUsd,
        costKind,
        sessionId: sessionKey,
      })
      addToBucket(buckets.worktree, worktreeKey, worktreeLbl, {
        sublabel: sessionCwd ?? undefined,
        tokens: reqTokens,
        costUsd,
        costKind,
        sessionId: sessionKey,
      })
      addToBucket(buckets.session, sessionKey, shortSession, {
        sublabel: `${providerLabel(file.provider)} · ${worktreeLbl}`,
        provider: file.provider,
        tokens: reqTokens,
        costUsd,
        costKind,
        sessionId: sessionKey,
      })
    }

    if (sessionMatched) {
      const sKey = `${file.provider}:${file.session.sessionId}`
      matchedSessions.add(sKey)
      transcriptBytes += file.session.transcriptBytes
      artifactsBytes += file.session.artifactsBytes
      const sWall = sessFirstTs !== null && sessLastTs !== null ? Math.max(0, sessLastTs - sessFirstTs) : 0
      wallMs += Math.max(sWall, sessActiveMs)
      activeMs += sessActiveMs
      if (file.session.contextWindow && (peakContextWindow === null || file.session.contextWindow > peakContextWindow)) {
        peakContextWindow = file.session.contextWindow
      }
    }
  }

  const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens
  const cacheDenom = inputTokens + cacheReadTokens + cacheWriteTokens
  const cacheHitRate = cacheDenom > 0 ? cacheReadTokens / cacheDenom : null
  const waitMs = Math.max(0, wallMs - activeMs)
  const peakContextPct =
    peakContextUsed !== null && peakContextWindow !== null && peakContextWindow > 0
      ? Math.min(100, Math.round((peakContextUsed / peakContextWindow) * 1000) / 10)
      : null

  const sortedWorktrees = [...worktreeOptions].sort()
  const truncatedWorktrees = sortedWorktrees.length > MAX_FILTER_OPTIONS

  return {
    generatedAt: nowMs,
    scope,
    historyDays: days,
    activeWorkspacePath: meta.activeWorkspacePath,
    activeWorkspaceName: meta.activeWorkspaceName,
    filters: {
      agent: agentFilter,
      model: modelFilter,
      worktree: worktreeFilter,
    },
    kpis: {
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens,
      totalTokens,
      cacheHitRate,
      totalCostUsd: reportedCostUsd + estimatedCostUsd,
      reportedCostUsd,
      estimatedCostUsd,
      unknownCostRequests,
      unknownModels: [...unknownModelsSet],
      wallMs,
      activeMs,
      waitMs,
      peakContextUsed,
      peakContextWindow,
      peakContextPct,
      transcriptBytes,
      artifactsBytes,
      sessionCount: matchedSessions.size,
      requestCount,
    },
    contextCurve: computeContextCurve(
      files,
      { scope, days, agent: agentFilter, model: modelFilter, worktree: worktreeFilter },
      { historyDays: days, activeWorkspacePath: meta.activeWorkspacePath },
      nowMs
    ),
    rankings: {
      agent: finalizeRanking(buckets.agent, totalTokens),
      model: finalizeRanking(buckets.model, totalTokens),
      worktree: finalizeRanking(buckets.worktree, totalTokens),
      session: finalizeRanking(buckets.session, totalTokens),
    },
    filterOptions: {
      models: [...modelOptions].sort().slice(0, MAX_FILTER_OPTIONS),
      worktrees: sortedWorktrees.slice(0, MAX_FILTER_OPTIONS),
    },
    warnings: {
      pricingOverrideError: meta.pricingOverrideError,
      parseErrors,
      truncatedWorktrees,
    },
    indexing: meta.indexing,
  }
}

export function formatTokensCompact(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(Math.round(n))
}

export function formatUsdCompact(usd: number): string {
  if (usd >= 100) return `$${usd.toFixed(0)}`
  if (usd >= 10) return `$${usd.toFixed(1)}`
  if (usd >= 0.01) return `$${usd.toFixed(2)}`
  if (usd > 0) return `<$0.01`
  return '$0.00'
}

export function formatStatusBarSummary(overview: OverviewResponse): { text: string; tooltip: string } {
  const { totalTokens, totalCostUsd, estimatedCostUsd, reportedCostUsd, sessionCount, requestCount } = overview.kpis
  const costPrefix = estimatedCostUsd > 0 ? '~' : ''
  const rawWsName = overview.activeWorkspaceName
    ? overview.activeWorkspaceName.split('/').filter(Boolean).pop() ?? overview.activeWorkspaceName
    : null
  const scopeTag = overview.scope === 'workspace' && rawWsName
    ? rawWsName.slice(0, 14)
    : `${overview.historyDays}d`
  const rawText = totalTokens > 0
    ? `${scopeTag} · ${formatTokensCompact(totalTokens)} · ${costPrefix}${formatUsdCompact(totalCostUsd)}`
    : `${scopeTag} · Insight`
  const text = rawText.length > 64 ? rawText.slice(0, 61) + '...' : rawText

  const parts = [
    `Orca Insighter (${overview.scope === 'workspace' ? '当前工作区' : `近 ${overview.historyDays} 天`})`,
    `Tokens: ${totalTokens.toLocaleString('en-US')}`,
    `费用: ${costPrefix}${formatUsdCompact(totalCostUsd)} (Pi ${formatUsdCompact(reportedCostUsd)} / 估算 ${formatUsdCompact(estimatedCostUsd)})`,
    `会话 ${sessionCount} · 请求 ${requestCount}`,
  ]
  const tooltipRaw = parts.join('\n')
  const tooltip = tooltipRaw.length > 256 ? tooltipRaw.slice(0, 253) + '...' : tooltipRaw
  return { text, tooltip }
}
