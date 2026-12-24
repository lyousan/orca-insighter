/**
 * Aggregation & formatting engine for Overview KPIs, dimension rankings, and StatusBarItem.
 */
import type { AgentProvider, ParsedSessionFile } from './model'
import type {
  OverviewQuery,
  OverviewResponse,
  RankingDimension,
  RankingRow,
  SessionFilterOption,
  WorkspaceFilterOption,
} from '../protocol'

export const STEP_DELTA_CAP_MS = 120_000
export const SELF_WORKTREE_SENTINEL = '__self__'
const MAX_RANKING_ROWS = 30
const MAX_FILTER_OPTIONS = 60

export interface OverviewMeta {
  historyDays: number
  activeWorkspacePath: string | null
  activeWorkspaceName: string | null
  activeWorkspaceBranch?: string | null
  childWorktrees?: readonly { path: string; label: string }[]
  workspaceLabels?: ReadonlyMap<string, string>
  indexing: OverviewResponse['indexing']
}

interface BucketAcc {
  key: string
  label: string
  sublabel?: string
  hasPreferredLabel?: boolean
  provider?: AgentProvider
  tokens: number
  requests: number
  sessionIds: Set<string>
}

export function normalizeWorktreePath(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim().replace(/\/+$/, '')
  return trimmed || null
}

export function matchesPathOrSubdir(cwd: string | null, root: string): boolean {
  return Boolean(cwd && (cwd === root || cwd.startsWith(root + '/')))
}

export function matchesWorkspaceScope(
  sessionCwd: string | null,
  scope: 'workspace' | 'all',
  activeWorkspacePath: string | null,
  childWorktreePaths: readonly string[],
  worktreeFilter: string | null
): boolean {
  if (scope === 'workspace' && activeWorkspacePath) {
    const inActiveOrChild =
      matchesPathOrSubdir(sessionCwd, activeWorkspacePath) ||
      childWorktreePaths.some((cp) => matchesPathOrSubdir(sessionCwd, cp))
    if (!inActiveOrChild) return false
    if (worktreeFilter === SELF_WORKTREE_SENTINEL) {
      return sessionCwd === activeWorkspacePath
    }
    if (worktreeFilter) {
      return matchesPathOrSubdir(sessionCwd, worktreeFilter)
    }
    return true
  }
  if (worktreeFilter && worktreeFilter !== SELF_WORKTREE_SENTINEL) {
    return matchesPathOrSubdir(sessionCwd, worktreeFilter)
  }
  return true
}

function shortPathLabel(p: string): string {
  const parts = p.split('/').filter(Boolean)
  if (parts.length <= 2) return p
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`
}

function shortModelLabel(m: string | null | undefined): string {
  if (!m) return ''
  const idx = m.lastIndexOf('/')
  return idx >= 0 ? m.slice(idx + 1) : m
}

function providerLabel(provider: AgentProvider): string {
  if (provider === 'codex') return 'Codex'
  if (provider === 'agy') return 'Antigravity (agy)'
  return 'Pi'
}

function providerShortLabel(provider: AgentProvider): string {
  if (provider === 'codex') return 'Codex'
  if (provider === 'agy') return 'Agy'
  return 'Pi'
}

function addToBucket(
  map: Map<string, BucketAcc>,
  key: string,
  label: string,
  opts: {
    sublabel?: string
    provider?: AgentProvider
    tokens: number
    sessionId: string
    preferLabel?: boolean
  }
): void {
  let b = map.get(key)
  if (!b) {
    b = {
      key,
      label,
      sublabel: opts.sublabel,
      hasPreferredLabel: Boolean(opts.preferLabel),
      provider: opts.provider,
      tokens: 0,
      requests: 0,
      sessionIds: new Set<string>(),
    }
    map.set(key, b)
  } else if (opts.preferLabel && !b.hasPreferredLabel) {
    b.label = label
    b.sublabel = opts.sublabel
    b.hasPreferredLabel = true
  }
  b.tokens += opts.tokens
  b.requests++
  b.sessionIds.add(opts.sessionId)
}

function finalizeRanking(map: Map<string, BucketAcc>, totalTokens: number): RankingRow[] {
  return [...map.values()]
    .sort((a, b) => b.tokens - a.tokens || b.requests - a.requests)
    .slice(0, MAX_RANKING_ROWS)
    .map((b) => {
      const row: RankingRow = {
        key: b.key,
        label: b.label,
        tokens: b.tokens,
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
  meta: OverviewMeta,
  nowMs = Date.now()
): OverviewResponse {
  const days = Math.max(1, Math.min(365, Math.round(query?.days ?? meta.historyDays)))
  const cutoffMs = nowMs - days * 86_400_000
  const requestedScope = query?.scope ?? (meta.activeWorkspacePath ? 'workspace' : 'all')
  const scope = requestedScope === 'workspace' && meta.activeWorkspacePath ? 'workspace' : 'all'
  const wsFilter = scope === 'workspace' ? normalizeWorktreePath(meta.activeWorkspacePath) : null
  const validProviders = new Set<AgentProvider>(['codex', 'pi', 'agy'])
  const multiAgents = Array.isArray(query?.agents)
    ? query!.agents!.filter((a): a is AgentProvider => validProviders.has(a))
    : []
  const agentSet: Set<AgentProvider> | null =
    multiAgents.length > 0
      ? new Set(multiAgents)
      : query?.agent && query.agent !== 'all' && validProviders.has(query.agent)
        ? new Set([query.agent])
        : null
  const agentFilter = agentSet && agentSet.size === 1 ? [...agentSet][0] : 'all'
  const modelFilter = query?.model?.trim() || null
  const worktreeFilter = normalizeWorktreePath(query?.worktree)
  const sessionFilter = query?.sessionId?.trim() || null

  const normalizedChildWorktrees: Array<{ path: string; label: string }> = []
  const seenChildPaths = new Set<string>()
  for (const ch of meta.childWorktrees ?? []) {
    const norm = normalizeWorktreePath(ch.path)
    if (!norm || norm === wsFilter || seenChildPaths.has(norm)) continue
    seenChildPaths.add(norm)
    normalizedChildWorktrees.push({ path: norm, label: ch.label || shortPathLabel(norm) })
  }
  const childWorktreePaths = normalizedChildWorktrees.map((c) => c.path)

  const modelOptions = new Set<string>()
  const allWorktreeOptions = new Set<string>()
  const sessionOptionMap = new Map<string, { ts: number; option: SessionFilterOption }>()
  const childOptionMap = new Map<string, WorkspaceFilterOption>()
  if (scope === 'workspace' && wsFilter) {
    for (const ch of normalizedChildWorktrees) {
      childOptionMap.set(ch.path, { path: ch.path, label: ch.label, kind: 'child_worktree' })
    }
  }

  let inputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let outputTokens = 0
  let reasoningTokens = 0

  let wallMs = 0
  let activeMs = 0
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
    const sessionLastTs = file.session.endedAt ?? file.mtimeMs
    if (sessionLastTs < cutoffMs) continue

    const sessionCwd = normalizeWorktreePath(file.session.cwd)
    if (scope === 'all' && sessionCwd) {
      allWorktreeOptions.add(sessionCwd)
    }
    if (scope === 'workspace' && wsFilter && sessionCwd && sessionCwd.startsWith(wsFilter + '/') && !childOptionMap.has(sessionCwd)) {
      childOptionMap.set(sessionCwd, {
        path: sessionCwd,
        label: sessionCwd.slice(wsFilter.length + 1),
        kind: 'subdir',
      })
    }

    const inTopScope = matchesWorkspaceScope(sessionCwd, scope, wsFilter, childWorktreePaths, null)
    if (!inTopScope) continue

    for (const m of file.session.models) {
      if (m) modelOptions.add(m)
    }

    const shortMod = shortModelLabel(file.session.models[0])
    const sessionTitle = file.session.title?.trim() || null
    const shortSession8 = file.session.sessionId.slice(0, 8)
    const optLabel = sessionTitle
      ? `${providerShortLabel(file.provider)} · ${sessionTitle}`
      : `${providerShortLabel(file.provider)} · ${shortSession8}${shortMod ? ' · ' + shortMod : ''}`
    const prevOpt = sessionOptionMap.get(file.session.sessionId)
    if (!prevOpt || sessionLastTs > prevOpt.ts) {
      sessionOptionMap.set(file.session.sessionId, {
        ts: sessionLastTs,
        option: {
          sessionId: file.session.sessionId,
          label: optLabel,
          provider: file.provider,
        },
      })
    }

    if (!matchesWorkspaceScope(sessionCwd, scope, wsFilter, childWorktreePaths, worktreeFilter)) continue
    if (agentSet && !agentSet.has(file.provider)) continue
    if (sessionFilter && file.session.sessionId !== sessionFilter) continue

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

      if (sessFirstTs === null || req.timestamp < sessFirstTs) sessFirstTs = req.timestamp
      if (sessLastTs === null || req.timestamp > sessLastTs) sessLastTs = req.timestamp
      if (typeof req.durationMs === 'number' && req.durationMs > 0) {
        const bounded = req.durationKind === 'step_delta' ? Math.min(req.durationMs, STEP_DELTA_CAP_MS) : req.durationMs
        sessActiveMs += bounded
      }

      const worktreeKey = sessionCwd ?? '(unknown)'
      const worktreeLbl = sessionCwd ? (meta.workspaceLabels?.get(sessionCwd) ?? shortPathLabel(sessionCwd)) : '未知工作区'
      const modelKey = req.model ?? '(unknown)'
      const sessionKey = `${file.provider}:${file.session.sessionId}`
      const shortSession = file.session.sessionId.slice(0, 12)

      addToBucket(buckets.agent, file.provider, providerLabel(file.provider), {
        provider: file.provider,
        tokens: reqTokens,
        sessionId: sessionKey,
      })
      addToBucket(buckets.model, modelKey, req.model ?? '未知模型', {
        provider: file.provider,
        tokens: reqTokens,
        sessionId: sessionKey,
      })
      addToBucket(buckets.worktree, worktreeKey, worktreeLbl, {
        sublabel: sessionCwd ?? undefined,
        tokens: reqTokens,
        sessionId: sessionKey,
      })
      addToBucket(buckets.session, sessionKey, sessionTitle ?? shortSession, {
        sublabel: sessionTitle
          ? `${providerLabel(file.provider)} · ${worktreeLbl} · ${shortSession8}`
          : `${providerLabel(file.provider)} · ${worktreeLbl}`,
        provider: file.provider,
        tokens: reqTokens,
        sessionId: sessionKey,
        preferLabel: Boolean(sessionTitle),
      })
    }

    if (sessionMatched) {
      const sKey = `${file.provider}:${file.session.sessionId}`
      matchedSessions.add(sKey)
      const sWall = sessFirstTs !== null && sessLastTs !== null ? Math.max(0, sessLastTs - sessFirstTs) : 0
      wallMs += Math.max(sWall, sessActiveMs)
      activeMs += sessActiveMs
    }
  }

  const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens
  const cacheDenom = inputTokens + cacheReadTokens + cacheWriteTokens
  const cacheHitRate = cacheDenom > 0 ? cacheReadTokens / cacheDenom : null
  const waitMs = Math.max(0, wallMs - activeMs)

  let worktreeMode: 'children' | 'all' = 'all'
  let worktrees: string[] = []
  let worktreeOptions: WorkspaceFilterOption[] = []
  let truncatedWorktrees = false

  if (scope === 'workspace' && wsFilter) {
    worktreeMode = 'children'
    const childEntries = [...childOptionMap.values()].sort((a, b) => a.label.localeCompare(b.label))
    truncatedWorktrees = childEntries.length > MAX_FILTER_OPTIONS
    const capped = childEntries.slice(0, MAX_FILTER_OPTIONS)
    worktrees = capped.map((c) => c.path)
    worktreeOptions =
      capped.length > 0
        ? [{ path: SELF_WORKTREE_SENTINEL, label: '仅当前工作区', kind: 'self' }, ...capped]
        : []
  } else {
    worktreeMode = 'all'
    const sortedWorktrees = [...allWorktreeOptions].sort()
    truncatedWorktrees = sortedWorktrees.length > MAX_FILTER_OPTIONS
    worktrees = sortedWorktrees.slice(0, MAX_FILTER_OPTIONS)
    worktreeOptions = worktrees.map((p) => ({
      path: p,
      label: meta.workspaceLabels?.get(p) ?? shortPathLabel(p),
      kind: 'workspace' as const,
    }))
  }

  const sessionOptions = [...sessionOptionMap.values()]
    .sort((a, b) => b.ts - a.ts)
    .slice(0, MAX_FILTER_OPTIONS)
    .map((e) => e.option)

  return {
    generatedAt: nowMs,
    scope,
    historyDays: days,
    activeWorkspacePath: meta.activeWorkspacePath,
    activeWorkspaceName: meta.activeWorkspaceName,
    activeWorkspaceBranch: meta.activeWorkspaceBranch ?? null,
    filters: {
      agent: agentFilter,
      model: modelFilter,
      worktree: worktreeFilter,
      sessionId: sessionFilter,
    },
    kpis: {
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens,
      totalTokens,
      cacheHitRate,
      wallMs,
      activeMs,
      waitMs,
      sessionCount: matchedSessions.size,
      requestCount,
    },
    rankings: {
      agent: finalizeRanking(buckets.agent, totalTokens),
      model: finalizeRanking(buckets.model, totalTokens),
      worktree: finalizeRanking(buckets.worktree, totalTokens),
      session: finalizeRanking(buckets.session, totalTokens),
    },
    filterOptions: {
      models: [...modelOptions].sort().slice(0, MAX_FILTER_OPTIONS),
      worktrees,
      worktreeOptions,
      worktreeMode,
      sessions: sessionOptions,
    },
    warnings: {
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

export function formatStatusBarSummary(
  overview: OverviewResponse,
  lang: 'zh' | 'en' = 'zh'
): { text: string; tooltip: string } {
  const { totalTokens, cacheHitRate, sessionCount, requestCount } = overview.kpis
  const rawWsName = overview.activeWorkspaceName
    ? overview.activeWorkspaceName.split('/').filter(Boolean).pop() ?? overview.activeWorkspaceName
    : null
  const scopeTag =
    overview.scope === 'workspace' && rawWsName ? rawWsName.slice(0, 14) : `${overview.historyDays}d`
  const cacheText = cacheHitRate !== null ? ` · ${(cacheHitRate * 100).toFixed(0)}% cache` : ''
  const rawText =
    totalTokens > 0 ? `${scopeTag} · ${formatTokensCompact(totalTokens)}${cacheText}` : `${scopeTag} · Insight`
  const text = rawText.length > 64 ? rawText.slice(0, 61) + '...' : rawText

  const parts =
    lang === 'en'
      ? [
          `Orca Insighter (${overview.scope === 'workspace' ? 'Current workspace' : `Last ${overview.historyDays}d`})`,
          `Tokens: ${totalTokens.toLocaleString('en-US')}`,
          cacheHitRate !== null ? `Cache hit rate: ${(cacheHitRate * 100).toFixed(1)}%` : 'Cache hit rate: —',
          `${sessionCount} sessions · ${requestCount} requests`,
        ]
      : [
          `Orca Insighter (${overview.scope === 'workspace' ? '当前工作区' : `近 ${overview.historyDays} 天`})`,
          `Tokens: ${totalTokens.toLocaleString('en-US')}`,
          cacheHitRate !== null ? `缓存命中率: ${(cacheHitRate * 100).toFixed(1)}%` : '缓存命中率: —',
          `会话 ${sessionCount} · 请求 ${requestCount}`,
        ]
  const tooltipRaw = parts.join('\n')
  const tooltip = tooltipRaw.length > 256 ? tooltipRaw.slice(0, 253) + '...' : tooltipRaw
  return { text, tooltip }
}