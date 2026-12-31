/**
 * Aggregation & formatting engine for Overview KPIs, dimension rankings, and StatusBarItem.
 */
import type { AgentProvider, ParsedSessionFile, RequestRecord, SessionStatus, TurnTimingRecord } from './model'
import {
  estimateRequestCost,
  formatUsdCompact,
  getBuiltinPricingIndex,
  matchModelPricing,
  type PricingCatalogIndex,
  type PricingMatchResult,
  type PricingOverrideRule,
} from './pricing'
import { computeParallelism, LLM_STEP_CAP_MS, TURN_IDLE_SPLIT_MS, type TimeInterval } from './time-utils'
import type {
  McpServerStatDto,
  McpToolStatDto,
  OverviewInvocationsDto,
  OverviewQuery,
  OverviewResponse,
  OverviewScope,
  RankingDimension,
  RankingRow,
  SessionFilterOption,
  SkillInvocationStatDto,
  WorkspaceFilterOption,
} from '../protocol'
import { computeTokenActivity, resolveDateRangeWindow } from './activity'

export function deriveTurnsFromRequests(requests: readonly RequestRecord[]): TurnTimingRecord[] {
  if (requests.length === 0) return []
  const ordered = requests.every((r, i) => i === 0 || r.timestamp >= requests[i - 1].timestamp)
    ? requests
    : [...requests].sort((a, b) => a.timestamp - b.timestamp)
  const out: TurnTimingRecord[] = []
  let group: RequestRecord[] = [ordered[0]]

  const flush = () => {
    const first = group[0]
    const last = group[group.length - 1]
    let llmMs = 0
    const models: string[] = []
    for (const r of group) {
      if (typeof r.durationMs === 'number' && r.durationMs > 0) {
        const cap = r.durationKind === 'step_delta' ? Math.min(r.durationMs, STEP_DELTA_CAP_MS) : Math.min(r.durationMs, LLM_STEP_CAP_MS)
        llmMs += cap
      }
      if (r.model && !models.includes(r.model)) models.push(r.model)
    }
    const firstDur =
      typeof first.durationMs === 'number' && first.durationMs > 0
        ? first.durationKind === 'step_delta'
          ? Math.min(first.durationMs, STEP_DELTA_CAP_MS)
          : Math.min(first.durationMs, LLM_STEP_CAP_MS)
        : 0
    const startedAt = Math.max(0, first.timestamp - firstDur)
    const span = Math.max(0, last.timestamp - startedAt)
    const turnTotalMs = Math.max(span, llmMs)
    const inTurnWaitMs = Math.max(0, turnTotalMs - llmMs)
    out.push({
      startedAt,
      endedAt: Math.max(last.timestamp, startedAt + turnTotalMs),
      llmMs: Math.round(llmMs),
      toolMs: 0,
      inTurnWaitMs: Math.round(inTurnWaitMs),
      models,
    })
  }

  for (let i = 1; i < ordered.length; i++) {
    const cur = ordered[i]
    const prev = ordered[i - 1]
    if (cur.timestamp - prev.timestamp > TURN_IDLE_SPLIT_MS) {
      flush()
      group = [cur]
    } else {
      group.push(cur)
    }
  }
  flush()
  return out
}

export const STEP_DELTA_CAP_MS = 120_000
export const SELF_WORKTREE_SENTINEL = '__self__'
const MAX_RANKING_ROWS = 30
const MAX_FILTER_OPTIONS = 60
const MAX_SESSION_FILTER_OPTIONS = 100

export function resolveSessionStatus(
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

function sessionStatusPriority(status: SessionStatus): number {
  if (status === 'active') return 0
  if (status === 'waiting') return 1
  return 2
}

export interface PricingEvalContext {
  index: PricingCatalogIndex
  overrides: readonly PricingOverrideRule[]
}

export interface OverviewMeta {
  historyDays: number
  activeProjectId?: string | null
  selectedProjectId?: string | null
  selectedWorkspacePath?: string | null
  projectRootPaths?: readonly string[]
  excludeRootPaths?: readonly string[]
  activeWorkspacePath: string | null
  activeWorkspaceName: string | null
  activeWorkspaceBranch?: string | null
  childWorktrees?: readonly { path: string; label: string }[]
  workspaceLabels?: ReadonlyMap<string, string>
  sessionLiveStatuses?: ReadonlyMap<string, { state: string; updatedAt: number }>
  pricing?: PricingEvalContext
  expandingHistory?: boolean
  indexedDays?: number
  indexing: OverviewResponse['indexing']
}

export interface ScopeSelection {
  scope: OverviewScope
  workspacePath: string | null
  childWorktreePaths: readonly string[]
  projectRootPaths: readonly string[]
  excludeRootPaths?: readonly string[]
  worktreeFilter: string | null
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
  costUsd: number
  hasMatchedCost: boolean
  activeMs: number
}

export function normalizeWorktreePath(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim().replace(/\/+$/, '')
  return trimmed || null
}

export function matchesPathOrSubdir(cwd: string | null, root: string): boolean {
  return Boolean(cwd && (cwd === root || cwd.startsWith(root + '/')))
}

export function matchesScopeSelection(sessionCwd: string | null, sel: ScopeSelection): boolean {
  if (sel.scope === 'workspace') {
    return matchesWorkspaceScope(
      sessionCwd,
      'workspace',
      sel.workspacePath,
      sel.childWorktreePaths,
      sel.worktreeFilter
    )
  }
  if (sel.scope === 'project') {
    const inProj = sel.excludeRootPaths
      ? !sel.excludeRootPaths.some((r) => matchesPathOrSubdir(sessionCwd, r))
      : sel.projectRootPaths.some((r) => matchesPathOrSubdir(sessionCwd, r))
    if (!inProj) return false
    if (sel.worktreeFilter && sel.worktreeFilter !== SELF_WORKTREE_SENTINEL) {
      return matchesPathOrSubdir(sessionCwd, sel.worktreeFilter)
    }
    return true
  }
  return matchesWorkspaceScope(sessionCwd, 'all', null, [], sel.worktreeFilter)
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
    costUsd?: number | null
    activeMs?: number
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
      costUsd: 0,
      hasMatchedCost: false,
      activeMs: 0,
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
  if (typeof opts.costUsd === 'number' && Number.isFinite(opts.costUsd)) {
    b.costUsd += opts.costUsd
    b.hasMatchedCost = true
  }
  if (typeof opts.activeMs === 'number' && opts.activeMs > 0) {
    b.activeMs += opts.activeMs
  }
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
        estimatedCostUsd: b.hasMatchedCost ? Math.round(b.costUsd * 1_000_000) / 1_000_000 : null,
        activeMs: Math.round(b.activeMs),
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
  const window = resolveDateRangeWindow(
    {
      dateRange: query?.dateRange,
      days: query?.days,
      historyDays: meta.historyDays,
      tzOffsetMin: query?.tzOffsetMin,
    },
    nowMs
  )
  const days = window.requiredDays
  const cutoffMs = window.sinceMs
  const untilMs = window.untilMs
  const effectiveWsPath = normalizeWorktreePath(
    query?.workspacePath ?? meta.selectedWorkspacePath ?? meta.activeWorkspacePath
  )
  const requestedScope: OverviewScope = query?.scope ?? (effectiveWsPath ? 'workspace' : 'all')
  const scope: OverviewScope =
    requestedScope === 'workspace' && effectiveWsPath
      ? 'workspace'
      : requestedScope === 'project'
        ? 'project'
        : 'all'
  const wsFilter = scope === 'workspace' ? effectiveWsPath : null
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
  const projectRootPaths = (meta.projectRootPaths ?? [])
    .map((p) => normalizeWorktreePath(p))
    .filter((p): p is string => Boolean(p))
  const excludeRootPaths = meta.excludeRootPaths
    ? meta.excludeRootPaths
        .map((p) => normalizeWorktreePath(p))
        .filter((p): p is string => Boolean(p))
    : undefined
  const topScopeSel: ScopeSelection = {
    scope,
    workspacePath: wsFilter,
    childWorktreePaths,
    projectRootPaths,
    excludeRootPaths,
    worktreeFilter: null,
  }
  const fullScopeSel: ScopeSelection = {
    ...topScopeSel,
    worktreeFilter,
  }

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

  let inputCostUsd = 0
  let cacheReadCostUsd = 0
  let cacheWriteCostUsd = 0
  let outputCostUsd = 0
  let matchedCostTokens = 0
  let hasAnyMatchedCost = false
  const unmatchedModelsSet = new Set<string>()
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

  let turnTotalMs = 0
  let llmMs = 0
  let toolMs = 0
  let inTurnWaitMs = 0
  let idleMs = 0
  let turnCount = 0
  const activeWorkIntervals: TimeInterval[] = []
  let parseErrors = 0
  let requestCount = 0
  const matchedSessions = new Set<string>()

  const buckets: Record<RankingDimension, Map<string, BucketAcc>> = {
    agent: new Map(),
    model: new Map(),
    worktree: new Map(),
    session: new Map(),
  }

  const skillAccMap = new Map<
    string,
    { name: string; calls: number; sessions: Set<string>; lastUsedAt: number | null }
  >()
  const mcpToolAccMap = new Map<
    string,
    {
      key: string
      server: string
      tool: string
      calls: number
      errors: number
      sessions: Set<string>
      lastUsedAt: number | null
    }
  >()
  const mcpServerAccMap = new Map<
    string,
    {
      server: string
      calls: number
      errors: number
      sessions: Set<string>
      lastUsedAt: number | null
    }
  >()

  for (const file of files) {
    parseErrors += file.parseErrors
    const sessionLastTs = file.session.endedAt ?? file.mtimeMs
    if (sessionLastTs < cutoffMs) continue
    if (untilMs !== null && file.session.startedAt !== null && file.session.startedAt >= untilMs) continue

    const sessionCwd = normalizeWorktreePath(file.session.cwd)
    const inTopScope = matchesScopeSelection(sessionCwd, topScopeSel)
    if ((scope === 'all' || (scope === 'project' && inTopScope)) && sessionCwd) {
      allWorktreeOptions.add(sessionCwd)
    }
    if (scope === 'workspace' && wsFilter && sessionCwd && sessionCwd.startsWith(wsFilter + '/') && !childOptionMap.has(sessionCwd)) {
      childOptionMap.set(sessionCwd, {
        path: sessionCwd,
        label: sessionCwd.slice(wsFilter.length + 1),
        kind: 'subdir',
      })
    }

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
    const sessionStatus = resolveSessionStatus(
      file,
      meta.sessionLiveStatuses?.get(file.session.sessionId),
      nowMs
    )
    const prevOpt = sessionOptionMap.get(file.session.sessionId)
    if (!prevOpt) {
      sessionOptionMap.set(file.session.sessionId, {
        ts: sessionLastTs,
        option: {
          sessionId: file.session.sessionId,
          label: optLabel,
          provider: file.provider,
          status: sessionStatus,
          lastActivityAt: sessionLastTs,
          model: file.session.models[0] ?? null,
          branch: file.session.branch ?? null,
        },
      })
    } else {
      const nextTs = Math.max(prevOpt.ts, sessionLastTs)
      const nextStatus =
        sessionStatusPriority(sessionStatus) < sessionStatusPriority(prevOpt.option.status)
          ? sessionStatus
          : prevOpt.option.status
      const useCur = sessionLastTs > prevOpt.ts
      sessionOptionMap.set(file.session.sessionId, {
        ts: nextTs,
        option: {
          sessionId: file.session.sessionId,
          label: useCur ? optLabel : prevOpt.option.label,
          provider: useCur ? file.provider : prevOpt.option.provider,
          status: nextStatus,
          lastActivityAt: nextTs,
          model: useCur ? (file.session.models[0] ?? prevOpt.option.model) : (prevOpt.option.model ?? file.session.models[0] ?? null),
          branch: useCur ? (file.session.branch ?? prevOpt.option.branch) : (prevOpt.option.branch ?? file.session.branch ?? null),
        },
      })
    }

    if (!matchesScopeSelection(sessionCwd, fullScopeSel)) continue
    if (agentSet && !agentSet.has(file.provider)) continue
    if (sessionFilter && file.session.sessionId !== sessionFilter) continue

    let sessionMatched = false
    let sessFirstTs: number | null = null
    let sessLastTs: number | null = null
    const matchedReqs: RequestRecord[] = []

    for (const req of file.requests) {
      if (req.timestamp < cutoffMs) continue
      if (untilMs !== null && req.timestamp >= untilMs) continue
      if (modelFilter && req.model !== modelFilter) continue

      sessionMatched = true
      matchedReqs.push(req)
      requestCount++
      if (req.model) modelOptions.add(req.model)

      const reqTokens = req.inputTokens + req.cacheReadTokens + req.cacheWriteTokens + req.outputTokens
      inputTokens += req.inputTokens
      cacheReadTokens += req.cacheReadTokens
      cacheWriteTokens += req.cacheWriteTokens
      outputTokens += req.outputTokens
      reasoningTokens += req.reasoningTokens

      const match = getMatch(req.model)
      const cost = estimateRequestCost(req, match)
      if (cost.totalUsd !== null) {
        hasAnyMatchedCost = true
        matchedCostTokens += reqTokens
        inputCostUsd += cost.inputUsd
        cacheReadCostUsd += cost.cacheReadUsd
        cacheWriteCostUsd += cost.cacheWriteUsd
        outputCostUsd += cost.outputUsd
      } else if (req.model && req.model.trim()) {
        unmatchedModelsSet.add(req.model.trim())
      }

      if (sessFirstTs === null || req.timestamp < sessFirstTs) sessFirstTs = req.timestamp
      if (sessLastTs === null || req.timestamp > sessLastTs) sessLastTs = req.timestamp
      const boundedReqMs =
        typeof req.durationMs === 'number' && req.durationMs > 0
          ? req.durationKind === 'step_delta'
            ? Math.min(req.durationMs, STEP_DELTA_CAP_MS)
            : req.durationMs
          : 0

      const worktreeKey = sessionCwd ?? '(unknown)'
      const worktreeLbl = sessionCwd ? (meta.workspaceLabels?.get(sessionCwd) ?? shortPathLabel(sessionCwd)) : '未知工作区'
      const modelKey = req.model ?? '(unknown)'
      const sessionKey = `${file.provider}:${file.session.sessionId}`
      const shortSession = file.session.sessionId.slice(0, 12)

      addToBucket(buckets.agent, file.provider, providerLabel(file.provider), {
        provider: file.provider,
        tokens: reqTokens,
        sessionId: sessionKey,
        costUsd: cost.totalUsd,
        activeMs: boundedReqMs,
      })
      addToBucket(buckets.model, modelKey, req.model ?? '未知模型', {
        provider: file.provider,
        tokens: reqTokens,
        sessionId: sessionKey,
        costUsd: cost.totalUsd,
        activeMs: boundedReqMs,
      })
      addToBucket(buckets.worktree, worktreeKey, worktreeLbl, {
        sublabel: sessionCwd ?? undefined,
        tokens: reqTokens,
        sessionId: sessionKey,
        costUsd: cost.totalUsd,
        activeMs: boundedReqMs,
      })
      addToBucket(buckets.session, sessionKey, sessionTitle ?? shortSession, {
        sublabel: sessionTitle
          ? `${providerLabel(file.provider)} · ${worktreeLbl} · ${shortSession8}`
          : `${providerLabel(file.provider)} · ${worktreeLbl}`,
        provider: file.provider,
        tokens: reqTokens,
        sessionId: sessionKey,
        preferLabel: Boolean(sessionTitle),
        costUsd: cost.totalUsd,
        activeMs: boundedReqMs,
      })
    }

    if (sessionMatched) {
      const sKey = `${file.provider}:${file.session.sessionId}`
      matchedSessions.add(sKey)
      const rawTurns = file.turns && file.turns.length > 0 ? file.turns : deriveTurnsFromRequests(matchedReqs)
      const filteredTurns = rawTurns.filter(
        (t) =>
          t.endedAt >= cutoffMs &&
          (untilMs === null || t.startedAt < untilMs) &&
          (!modelFilter || t.models.length === 0 || t.models.includes(modelFilter))
      )
      const effectiveTurns = filteredTurns.length > 0 ? filteredTurns : deriveTurnsFromRequests(matchedReqs)

      let sTurnTotal = 0
      for (const t of effectiveTurns) {
        const tHumanGate = Math.max(0, t.humanGateMs ?? 0)
        const tTotal = Math.max(0, t.endedAt - t.startedAt, t.llmMs + t.toolMs + t.inTurnWaitMs + tHumanGate)
        const tLlm = Math.max(0, t.llmMs)
        const tTool = Math.max(0, t.toolMs)
        const tWait = Math.max(0, tTotal - tLlm - tTool - tHumanGate)
        const tActive = tLlm + tTool
        turnCount++
        turnTotalMs += tTotal
        llmMs += tLlm
        toolMs += tTool
        inTurnWaitMs += tWait
        sTurnTotal += tTotal
        if (tActive > 0) {
          activeWorkIntervals.push({ startMs: t.startedAt, endMs: t.startedAt + tActive })
        }
      }

      const rawSpan =
        sessFirstTs !== null && sessLastTs !== null ? Math.max(0, sessLastTs - sessFirstTs) : 0
      idleMs += Math.max(0, Math.max(rawSpan, sTurnTotal) - sTurnTotal)
    }

    const includeInvocations =
      sessionMatched ||
      (!modelFilter &&
        file.requests.length === 0 &&
        sessionLastTs >= cutoffMs &&
        (untilMs === null || (file.session.startedAt ?? sessionLastTs) < untilMs))
    if (includeInvocations) {
      const invSessionKey = `${file.provider}:${file.session.sessionId}`
      if (file.skillCalls && file.skillCalls.length > 0) {
        for (const sc of file.skillCalls) {
          if (sc.calls <= 0) continue
          if (sc.lastUsedAt > 0 && sc.lastUsedAt < cutoffMs) continue
          if (untilMs !== null && sc.lastUsedAt >= untilMs) continue
          let acc = skillAccMap.get(sc.name)
          if (!acc) {
            acc = { name: sc.name, calls: 0, sessions: new Set(), lastUsedAt: null }
            skillAccMap.set(sc.name, acc)
          }
          acc.calls += sc.calls
          acc.sessions.add(invSessionKey)
          if (sc.lastUsedAt > 0 && (acc.lastUsedAt === null || sc.lastUsedAt > acc.lastUsedAt)) {
            acc.lastUsedAt = sc.lastUsedAt
          }
        }
      }
      if (file.mcpCalls && file.mcpCalls.length > 0) {
        for (const mc of file.mcpCalls) {
          if (mc.calls <= 0) continue
          if (mc.lastUsedAt > 0 && mc.lastUsedAt < cutoffMs) continue
          if (untilMs !== null && mc.lastUsedAt >= untilMs) continue
          const toolKey = `${mc.server}/${mc.tool}`
          let tAcc = mcpToolAccMap.get(toolKey)
          if (!tAcc) {
            tAcc = {
              key: toolKey,
              server: mc.server,
              tool: mc.tool,
              calls: 0,
              errors: 0,
              sessions: new Set(),
              lastUsedAt: null,
            }
            mcpToolAccMap.set(toolKey, tAcc)
          }
          tAcc.calls += mc.calls
          tAcc.errors += mc.errors
          tAcc.sessions.add(invSessionKey)
          if (mc.lastUsedAt > 0 && (tAcc.lastUsedAt === null || mc.lastUsedAt > tAcc.lastUsedAt)) {
            tAcc.lastUsedAt = mc.lastUsedAt
          }

          let sAcc = mcpServerAccMap.get(mc.server)
          if (!sAcc) {
            sAcc = {
              server: mc.server,
              calls: 0,
              errors: 0,
              sessions: new Set(),
              lastUsedAt: null,
            }
            mcpServerAccMap.set(mc.server, sAcc)
          }
          sAcc.calls += mc.calls
          sAcc.errors += mc.errors
          sAcc.sessions.add(invSessionKey)
          if (mc.lastUsedAt > 0 && (sAcc.lastUsedAt === null || mc.lastUsedAt > sAcc.lastUsedAt)) {
            sAcc.lastUsedAt = mc.lastUsedAt
          }
        }
      }
    }
  }

  const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens
  const cacheDenom = inputTokens + cacheReadTokens + cacheWriteTokens
  const cacheHitRate = cacheDenom > 0 ? cacheReadTokens / cacheDenom : null
  const parallelism = computeParallelism(activeWorkIntervals)
  const wallMs = turnTotalMs
  const activeMs = llmMs + toolMs
  const waitMs = inTurnWaitMs
  const totalCostRaw = inputCostUsd + cacheReadCostUsd + cacheWriteCostUsd + outputCostUsd
  const roundUsd = (v: number) => Math.round(v * 1_000_000) / 1_000_000
  const estimatedCostUsd = hasAnyMatchedCost ? roundUsd(totalCostRaw) : null
  const costCoveragePct = totalTokens > 0 ? Math.round((matchedCostTokens / totalTokens) * 1000) / 10 : null
  const allUnmatched = [...unmatchedModelsSet].sort()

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
    .sort(
      (a, b) =>
        sessionStatusPriority(a.option.status) - sessionStatusPriority(b.option.status) ||
        b.ts - a.ts
    )
    .slice(0, MAX_SESSION_FILTER_OPTIONS)
    .map((e) => e.option)

  const activityRange = query?.activityRange ?? query?.dateRange ?? '7d'
  const activity = computeTokenActivity(
    files,
    {
      scope,
      projectId: meta.selectedProjectId ?? undefined,
      workspacePath: effectiveWsPath ?? undefined,
      agents: multiAgents.length > 0 ? multiAgents : undefined,
      agent: multiAgents.length === 0 ? query?.agent : undefined,
      model: modelFilter,
      worktree: worktreeFilter,
      sessionId: sessionFilter,
      range: activityRange,
      tzOffsetMin: window.tzOffsetMin,
    },
    {
      historyDays: meta.historyDays,
      activeWorkspacePath: meta.activeWorkspacePath,
      selectedWorkspacePath: scope === 'workspace' ? effectiveWsPath : null,
      childWorktreePaths,
      projectRootPaths,
      excludeRootPaths,
      pricing: meta.pricing,
      expandingHistory: meta.expandingHistory,
      indexedDays: meta.indexedDays,
    },
    nowMs
  )

  let totalSkillCalls = 0
  for (const s of skillAccMap.values()) totalSkillCalls += s.calls
  const skills: SkillInvocationStatDto[] = [...skillAccMap.values()]
    .sort((a, b) => b.calls - a.calls || (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) || a.name.localeCompare(b.name))
    .slice(0, MAX_RANKING_ROWS)
    .map((s) => ({
      name: s.name,
      calls: s.calls,
      sessions: s.sessions.size,
      sharePct: totalSkillCalls > 0 ? Math.round((s.calls / totalSkillCalls) * 1000) / 10 : 0,
      lastUsedAt: s.lastUsedAt,
    }))

  let totalMcpCalls = 0
  let totalMcpErrors = 0
  for (const t of mcpToolAccMap.values()) {
    totalMcpCalls += t.calls
    totalMcpErrors += t.errors
  }
  const allMcpToolDtos: McpToolStatDto[] = [...mcpToolAccMap.values()]
    .sort((a, b) => b.calls - a.calls || (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) || a.key.localeCompare(b.key))
    .map((t) => ({
      key: t.key,
      server: t.server,
      tool: t.tool,
      calls: t.calls,
      errors: t.errors,
      sessions: t.sessions.size,
      sharePct: totalMcpCalls > 0 ? Math.round((t.calls / totalMcpCalls) * 1000) / 10 : 0,
      lastUsedAt: t.lastUsedAt,
    }))
  const toolsByServer = new Map<string, McpToolStatDto[]>()
  for (const t of allMcpToolDtos) {
    let arr = toolsByServer.get(t.server)
    if (!arr) {
      arr = []
      toolsByServer.set(t.server, arr)
    }
    arr.push(t)
  }
  const mcpServers: McpServerStatDto[] = [...mcpServerAccMap.values()]
    .sort((a, b) => b.calls - a.calls || (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) || a.server.localeCompare(b.server))
    .slice(0, 20)
    .map((s) => {
      const serverTools = toolsByServer.get(s.server) ?? []
      return {
        server: s.server,
        calls: s.calls,
        errors: s.errors,
        sessions: s.sessions.size,
        toolCount: serverTools.length,
        sharePct: totalMcpCalls > 0 ? Math.round((s.calls / totalMcpCalls) * 1000) / 10 : 0,
        lastUsedAt: s.lastUsedAt,
        tools: serverTools.slice(0, 20),
      }
    })
  const invocations: OverviewInvocationsDto = {
    totalSkillCalls,
    uniqueSkills: skillAccMap.size,
    totalMcpCalls,
    totalMcpErrors,
    uniqueMcpServers: mcpServerAccMap.size,
    uniqueMcpTools: mcpToolAccMap.size,
    skills,
    mcpServers,
    mcpTools: allMcpToolDtos.slice(0, 40),
  }

  const response: OverviewResponse = {
    generatedAt: nowMs,
    scope,
    historyDays: days,
    activeProjectId: meta.activeProjectId ?? null,
    selectedProjectId: meta.selectedProjectId ?? null,
    selectedWorkspacePath: scope === 'workspace' ? effectiveWsPath : null,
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
      turnTotalMs,
      llmMs,
      toolMs,
      inTurnWaitMs,
      idleMs,
      turnCount,
      agentWorkMs: parallelism.agentWorkMs,
      effectiveWallMs: parallelism.effectiveWallMs,
      parallelismRatio: parallelism.parallelismRatio,
      timeSavedMs: parallelism.timeSavedMs,
      maxConcurrency: parallelism.maxConcurrency,
      estimatedCostUsd,
      inputCostUsd: roundUsd(inputCostUsd),
      cacheReadCostUsd: roundUsd(cacheReadCostUsd),
      cacheWriteCostUsd: roundUsd(cacheWriteCostUsd),
      outputCostUsd: roundUsd(outputCostUsd),
      costCoveragePct,
      unmatchedModelCount: allUnmatched.length,
      unmatchedModels: allUnmatched.slice(0, 30),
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
    activity,
    invocations,
  }
  if (window.range !== null) response.dateRange = window.range
  return response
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
  const { totalTokens, cacheHitRate, sessionCount, requestCount, estimatedCostUsd } = overview.kpis
  const rawWsName = overview.activeWorkspaceName
    ? overview.activeWorkspaceName.split('/').filter(Boolean).pop() ?? overview.activeWorkspaceName
    : null
  const scopeTag =
    overview.scope === 'workspace' && rawWsName ? rawWsName.slice(0, 14) : `${overview.historyDays}d`
  const costText =
    estimatedCostUsd !== null && estimatedCostUsd > 0 ? ` · ~${formatUsdCompact(estimatedCostUsd)}` : ''
  const cacheText = cacheHitRate !== null ? ` · ${(cacheHitRate * 100).toFixed(0)}%` : ''
  const rawText =
    totalTokens > 0
      ? `${scopeTag} · ${formatTokensCompact(totalTokens)}${costText}${cacheText}`
      : `${scopeTag} · Insight`
  const text = rawText.length > 64 ? rawText.slice(0, 61) + '...' : rawText

  const parts =
    lang === 'en'
      ? [
          `Orca Insighter (${overview.scope === 'workspace' ? 'Current workspace' : `Last ${overview.historyDays}d`})`,
          `Tokens: ${totalTokens.toLocaleString('en-US')}`,
          estimatedCostUsd !== null && estimatedCostUsd > 0
            ? `Est. API cost: ~${formatUsdCompact(estimatedCostUsd)}`
            : 'Est. API cost: —',
          cacheHitRate !== null ? `Cache hit rate: ${(cacheHitRate * 100).toFixed(1)}%` : 'Cache hit rate: —',
          `${sessionCount} sessions · ${requestCount} requests`,
        ]
      : [
          `Orca Insighter (${overview.scope === 'workspace' ? '当前工作区' : `近 ${overview.historyDays} 天`})`,
          `Tokens: ${totalTokens.toLocaleString('en-US')}`,
          estimatedCostUsd !== null && estimatedCostUsd > 0
            ? `API 估算费用: ~${formatUsdCompact(estimatedCostUsd)}`
            : 'API 估算费用: —',
          cacheHitRate !== null ? `缓存命中率: ${(cacheHitRate * 100).toFixed(1)}%` : '缓存命中率: —',
          `会话 ${sessionCount} · 请求 ${requestCount}`,
        ]
  const tooltipRaw = parts.join('\n')
  const tooltip = tooltipRaw.length > 256 ? tooltipRaw.slice(0, 253) + '...' : tooltipRaw
  return { text, tooltip }
}