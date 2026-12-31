/**
 * Universal Retrospective Engine (deterministic diagnostics & improvement hints).
 * Covers three subject layers (`run` | `session` | `scope`), five diagnostic
 * dimensions, dynamic breakdowns, and bilingual `zh`/`en` copy.
 * Strictly emits JSON-clean DTOs with zero `undefined` property values.
 */
import type {
  AgentProvider,
  LinkConfidence,
  ParsedSessionFile,
  SemanticMeta,
} from './model'
import {
  deriveTurnsFromRequests,
  formatTokensCompact,
  normalizeWorktreePath,
  resolveSessionStatus,
  STEP_DELTA_CAP_MS,
  type PricingEvalContext,
} from './metrics'
import {
  estimateRequestCost,
  formatUsdCompact,
  getBuiltinPricingIndex,
  matchModelPricing,
  type PricingMatchResult,
} from './pricing'
import { dedupeSessionFilesBySession, getGraphCoordinatorLinks, isSessionRunId, resolveNormalizedParentId } from './join'
export { dedupeSessionFilesBySession }
import { summarizeEventGraph } from './event-graph'
import { renderRetroMarkdown } from './retro-markdown'
import { resolveSessionSignals, RETRO_THRESHOLDS } from './retro-signals'
import { normalizeSemanticRole } from './semantic-meta'
import { computeParallelism, mergeIntervals, subtractIntervals, sumIntervalsMs, type TimeInterval } from './time-utils'
import type {
  CoordinatorLinkDto,
  CostAllocationBasis,
  DateRangePreset,
  LinkCoverageDto,
  OverviewScope,
  PricingCoverageStatus,
  RetroAllocationSummaryDto,
  RetroBreakdownKey,
  RetroBreakdownRowDto,
  RetroBreakdownsDto,
  RetroCodeOutputDto,
  RetroContextSampleDto,
  RetroDetailLevel,
  RetroEvidenceRef,
  RetroFactsDto,
  RetroFindingDimension,
  RetroFindingDto,
  RetroFindingSeverity,
  RetroReportDto,
  RetroSubjectDto,
  RetroSubjectType,
  RunGraphResponse,
  SessionContextBreakdownResponse,
  TreeNodeDto,
  WaitBreakdownDto,
} from '../protocol'

const MAX_BREAKDOWN_ROWS = 12
const MAX_MATRIX_ROWS = 20

const SEVERITY_ORDER: Record<RetroFindingSeverity, number> = {
  critical: 0,
  warn: 1,
  info: 2,
}

const DIM_ORDER: Record<RetroFindingDimension, number> = {
  rework_errors: 0,
  time_parallelism: 1,
  cost_cache: 2,
  context_health: 3,
  output_roi: 4,
}

export interface BuildRetroInput {
  subjectType: RetroSubjectType
  subjectId: string
  subjectLabel: string
  subjectSubtitle?: string | null
  scope?: OverviewScope | null
  dateRange?: DateRangePreset | null
  workspacePaths?: readonly string[]
  startedAt?: number | null
  endedAt?: number | null
  files: readonly ParsedSessionFile[]
  graph?: RunGraphResponse | null
  linkCounts?: { exact: number; inferred: number; unlinked: number; failedPreflight?: number }
  linkUnit?: 'session' | 'dispatch'
  linkCoverage?: LinkCoverageDto
  allocation?: RetroAllocationSummaryDto
  allocationBasis?: CostAllocationBasis
  coordinatorLink?: CoordinatorLinkDto
  coordinatorLinks?: CoordinatorLinkDto[]
  sessionMetaById?: ReadonlyMap<string, SemanticMeta>
  sessionLiveStatuses?: ReadonlyMap<string, { state: string; updatedAt: number }>
  extraRework?: { followUpCount: number; retryCount: number; gateCount: number; taskCount?: number; dispatchCount?: number; subagentCount?: number; maxChainDepth?: number }
  pricing?: PricingEvalContext
  codeOutput?: RetroCodeOutputDto | null
  contextAnalyses?: readonly SessionContextBreakdownResponse[]
  warnings?: readonly string[]
  locale?: 'zh' | 'en'
  detail?: RetroDetailLevel
  includeMarkdown?: boolean
  includeAgentPrompt?: boolean
  nowMs?: number
}

interface BreakdownAcc {
  key: string
  label: string
  sublabel: string | null
  provider: AgentProvider | null
  nodeId: string | null
  sessionId: string | null
  count: number
  dispatches: number
  reworkCount: number
  tokens: number
  costUsd: number
  hasMatchedCost: boolean
  activeMs: number
  wallMs: number
  waitMs: number
}

function makeAcc(
  key: string,
  label: string,
  opts?: Partial<Omit<BreakdownAcc, 'key' | 'label' | 'count' | 'dispatches' | 'reworkCount' | 'tokens' | 'costUsd' | 'hasMatchedCost' | 'activeMs' | 'wallMs' | 'waitMs'>>
): BreakdownAcc {
  return {
    key,
    label,
    sublabel: opts?.sublabel ?? null,
    provider: opts?.provider ?? null,
    nodeId: opts?.nodeId ?? null,
    sessionId: opts?.sessionId ?? null,
    count: 0,
    dispatches: 0,
    reworkCount: 0,
    tokens: 0,
    costUsd: 0,
    hasMatchedCost: false,
    activeMs: 0,
    wallMs: 0,
    waitMs: 0,
  }
}

function round1(v: number): number {
  return Math.round(v * 10) / 10
}

function round2(v: number): number {
  return Math.round(v * 100) / 100
}

function fmtDurShort(ms: number): string {
  if (ms <= 0) return '0s'
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m${sec % 60 ? `${sec % 60}s` : ''}`
  const hr = Math.floor(min / 60)
  return `${hr}h${min % 60 ? `${min % 60}m` : ''}`
}

function fmtPct(pct: number | null): string {
  return pct === null ? '—' : `${pct.toFixed(1)}%`
}

function finalizeRows(
  map: Map<string, BreakdownAcc>,
  totalTokens: number,
  maxRows = MAX_BREAKDOWN_ROWS,
  sortBy: 'tokens' | 'wall' = 'tokens'
): RetroBreakdownRowDto[] {
  const rows: RetroBreakdownRowDto[] = [...map.values()].map((a) => ({
    key: a.key,
    label: a.label,
    sublabel: a.sublabel,
    provider: a.provider,
    nodeId: a.nodeId,
    sessionId: a.sessionId,
    count: a.count,
    dispatches: a.dispatches,
    reworkCount: a.reworkCount,
    tokens: a.tokens,
    estimatedCostUsd: a.hasMatchedCost ? round2(a.costUsd) : null,
    activeMs: Math.round(a.activeMs),
    wallMs: Math.round(a.wallMs),
    waitMs: Math.round(a.waitMs),
    sharePct: totalTokens > 0 ? round1((a.tokens / totalTokens) * 100) : 0,
  }))
  rows.sort((a, b) => {
    if (sortBy === 'wall') {
      return b.wallMs - a.wallMs || b.waitMs - a.waitMs || b.tokens - a.tokens
    }
    return b.tokens - a.tokens || b.wallMs - a.wallMs || b.count - a.count
  })
  return rows.slice(0, maxRows)
}

function emptyCodeOutput(): RetroCodeOutputDto {
  return {
    attribution: 'unavailable',
    workspacesChecked: 0,
    commitsCount: 0,
    filesChanged: 0,
    insertions: 0,
    deletions: 0,
    untrackedFiles: 0,
    includesUncommitted: false,
    changeBreakdown: [],
    costPer100LinesUsd: null,
    tokensPer100Lines: null,
    note: null,
  }
}

interface SessionEval {
  file: ParsedSessionFile
  title: string
  tokens: number
  costUsd: number | null
  wallMs: number
  activeMs: number
  waitMs: number
  llmMs: number
  toolMs: number
  inTurnWaitMs: number
  peakContextUsed: number | null
  peakContextPct: number | null
  cacheHitRate: number | null
  compactionCount: number
  errorCount: number
  abortedCount: number
  toolErrorCount: number
  consecutiveToolErrorMax: number
  isErrorStatus: boolean
  meta: SemanticMeta | null
}

function collectGraphLeafNodes(tree: TreeNodeDto): {
  dispatches: TreeNodeDto[]
  tasks: TreeNodeDto[]
  subagents: TreeNodeDto[]
  metaBySessionId: Map<string, SemanticMeta>
  nodeIdBySessionId: Map<string, string>
} {
  const dispatches: TreeNodeDto[] = []
  const tasks: TreeNodeDto[] = []
  const subagents: TreeNodeDto[] = []
  const metaBySessionId = new Map<string, SemanticMeta>()
  const nodeIdBySessionId = new Map<string, string>()

  function walk(node: TreeNodeDto): void {
    if (node.kind === 'task') tasks.push(node)
    else if (node.kind === 'dispatch') {
      dispatches.push(node)
      if (node.sessionId) {
        if (!nodeIdBySessionId.has(node.sessionId)) nodeIdBySessionId.set(node.sessionId, node.id)
        if (node.meta && !metaBySessionId.has(node.sessionId)) metaBySessionId.set(node.sessionId, node.meta)
      }
    } else if (node.kind === 'subagent') {
      subagents.push(node)
      if (node.sessionId) {
        if (!nodeIdBySessionId.has(node.sessionId)) nodeIdBySessionId.set(node.sessionId, node.id)
        if (node.meta && !metaBySessionId.has(node.sessionId)) metaBySessionId.set(node.sessionId, node.meta)
      }
    } else if (node.kind === 'run' && node.sessionId) {
      if (!nodeIdBySessionId.has(node.sessionId)) nodeIdBySessionId.set(node.sessionId, node.id)
      if (node.meta && !metaBySessionId.has(node.sessionId)) metaBySessionId.set(node.sessionId, node.meta)
    }
    for (const ch of node.children) walk(ch)
  }

  walk(tree)
  return { dispatches, tasks, subagents, metaBySessionId, nodeIdBySessionId }
}

export function collectDescendantSessionFiles(
  rootSessionId: string,
  files: readonly ParsedSessionFile[]
): ParsedSessionFile[] {
  const byId = new Map<string, ParsedSessionFile>()
  const byFilePath = new Map<string, ParsedSessionFile>()
  const childrenByParent = new Map<string, ParsedSessionFile[]>()
  for (const f of files) {
    byFilePath.set(f.filePath, f)
    if (!byId.has(f.session.sessionId)) byId.set(f.session.sessionId, f)
  }
  for (const f of files) {
    const pid = resolveNormalizedParentId(f, byFilePath)
    if (pid) {
      let arr = childrenByParent.get(pid)
      if (!arr) {
        arr = []
        childrenByParent.set(pid, arr)
      }
      arr.push(f)
    }
  }
  const root = byId.get(rootSessionId)
  if (!root) return []
  const visited = new Set<string>([rootSessionId])
  const out: ParsedSessionFile[] = [root]
  const queue: string[] = [rootSessionId]
  while (queue.length > 0) {
    const cur = queue.shift()!
    for (const ch of childrenByParent.get(cur) ?? []) {
      const sid = ch.session.sessionId
      if (visited.has(sid)) continue
      visited.add(sid)
      out.push(ch)
      queue.push(sid)
    }
  }
  return out
}

export function selectTopContextCandidateFiles(
  files: readonly ParsedSessionFile[],
  maxCount: number
): ParsedSessionFile[] {
  if (files.length === 0 || maxCount <= 0) return []
  const scored = files.map((f) => {
    let tokens = 0
    for (const r of f.requests) {
      tokens += r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens + r.outputTokens
    }
    const peak = f.session.peakContextUsed ?? 0
    return { f, score: Math.max(tokens, peak * 2) }
  })
  scored.sort((a, b) => b.score - a.score)
  const seen = new Set<string>()
  const out: ParsedSessionFile[] = []
  for (const item of scored) {
    if (seen.has(item.f.session.sessionId)) continue
    seen.add(item.f.session.sessionId)
    out.push(item.f)
    if (out.length >= maxCount) break
  }
  return out
}

export function buildRetroReport(input: BuildRetroInput): RetroReportDto {
  const locale: 'zh' | 'en' = input.locale === 'en' ? 'en' : 'zh'
  const isZh = locale === 'zh'
  const detail: RetroDetailLevel = input.detail === 'full' ? 'full' : 'compact'
  const nowMs = input.nowMs ?? Date.now()
  const pricingIndex = input.pricing?.index ?? getBuiltinPricingIndex()
  const pricingOverrides = input.pricing?.overrides ?? []
  const matchCache = new Map<string, PricingMatchResult>()
  const getMatch = (provider: AgentProvider, model: string | null): PricingMatchResult => {
    const k = `${provider}::${model ?? ''}`
    let m = matchCache.get(k)
    if (!m) {
      m = matchModelPricing(model, pricingIndex, pricingOverrides)
      matchCache.set(k, m)
    }
    return m
  }

  // Deduplicate files by sessionId and merge unique requests so duplicate filePaths never double-bill
  const uniqueFiles = dedupeSessionFilesBySession(input.files)

  const coordinatorSessionIds = new Set<string>()
  if (input.coordinatorLink?.sessionId) coordinatorSessionIds.add(input.coordinatorLink.sessionId)
  for (const cl of input.coordinatorLinks ?? []) {
    if (cl.sessionId) coordinatorSessionIds.add(cl.sessionId)
  }
  if (input.graph && !isSessionRunId(input.graph.run.runId)) {
    for (const cl of getGraphCoordinatorLinks(input.graph.run)) {
      if (cl.sessionId) coordinatorSessionIds.add(cl.sessionId)
    }
  }

  const graphInfo = input.graph ? collectGraphLeafNodes(input.graph.tree) : null
  if (graphInfo && input.graph?.run.coordinatorLinks) {
    const runMeta = input.graph.tree.meta ?? input.graph.run.meta
    for (const cl of input.graph.run.coordinatorLinks) {
      if (!cl.sessionId) continue
      if (!graphInfo.nodeIdBySessionId.has(cl.sessionId)) {
        graphInfo.nodeIdBySessionId.set(cl.sessionId, input.graph.tree.id)
      }
      if (runMeta && !graphInfo.metaBySessionId.has(cl.sessionId)) {
        graphInfo.metaBySessionId.set(cl.sessionId, runMeta)
      }
    }
  }

  let inputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let outputTokens = 0
  let reasoningTokens = 0
  let requestCount = 0
  let costUsdTotal = 0
  let matchedCostRequests = 0
  let hasMatchedCost = false
  const unmatchedModels = new Set<string>()

  let llmMs = 0
  let toolMs = 0
  let inTurnWaitMs = 0
  let idleMs = 0
  let turnCount = 0
  const turnIntervals: TimeInterval[] = []
  const retroHumanGateIntervals: TimeInterval[] = []
  let retroFallbackHumanGateMs = 0

  let errorSessionCount = 0
  let abortedCount = 0
  let toolErrorCount = 0
  let consecutiveToolErrorMax = 0
  let compactionCount = 0
  let peakContextUsed: number | null = null
  let peakContextPct: number | null = null
  let minStart: number | null = input.startedAt ?? input.graph?.run.startedAt ?? null
  let maxEnd: number | null = input.endedAt ?? input.graph?.run.endedAt ?? null

  const wsSet = new Set<string>()
  for (const wp of input.workspacePaths ?? []) {
    const n = normalizeWorktreePath(wp)
    if (n) wsSet.add(n)
  }

  const byAgentMap = new Map<string, BreakdownAcc>()
  const byModelMap = new Map<string, BreakdownAcc>()
  const sessionEvals: SessionEval[] = []

  for (const f of uniqueFiles) {
    const ws = normalizeWorktreePath(f.session.cwd)
    if (ws) wsSet.add(ws)

    const sig = resolveSessionSignals(f)
    abortedCount += sig.abortedCount
    toolErrorCount += sig.toolErrorCount
    if (sig.consecutiveToolErrorMax > consecutiveToolErrorMax) {
      consecutiveToolErrorMax = sig.consecutiveToolErrorMax
    }
    compactionCount += sig.compactionCount

    const liveStatus = input.sessionLiveStatuses?.get(f.session.sessionId)
    const status = resolveSessionStatus(f, liveStatus, nowMs)
    const isErrorStatus = status === 'error'
    if (isErrorStatus) errorSessionCount++

    let sIn = 0
    let sCr = 0
    let sCw = 0
    let sOut = 0
    let sReas = 0
    let sCost = 0
    let sHasCost = false
    let sActive = 0
    let sPeak = f.session.peakContextUsed
    let sStart = f.session.startedAt
    let sEnd = f.session.endedAt

    const providerKey = f.provider
    let agAcc = byAgentMap.get(providerKey)
    if (!agAcc) {
      agAcc = makeAcc(providerKey, providerKey.toUpperCase(), { provider: f.provider })
      byAgentMap.set(providerKey, agAcc)
    }
    agAcc.count++

    for (const r of f.requests) {
      requestCount++
      sIn += r.inputTokens
      sCr += r.cacheReadTokens
      sCw += r.cacheWriteTokens
      sOut += r.outputTokens
      sReas += r.reasoningTokens
      const rTok = r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens + r.outputTokens
      if (r.durationMs !== null && r.durationMs > 0) {
        sActive += Math.min(r.durationMs, STEP_DELTA_CAP_MS)
      }
      if (r.contextUsed !== null && r.contextUsed > 0) {
        sPeak = sPeak === null ? r.contextUsed : Math.max(sPeak, r.contextUsed)
      }
      if (sStart === null || r.timestamp < sStart) sStart = r.timestamp
      if (sEnd === null || r.timestamp > sEnd) sEnd = r.timestamp

      const match = getMatch(r.provider, r.model)
      const cost = estimateRequestCost(r, match)
      let reqCostNum = 0
      if (cost.totalUsd !== null) {
        costUsdTotal += cost.totalUsd
        sCost += cost.totalUsd
        reqCostNum = cost.totalUsd
        sHasCost = true
        hasMatchedCost = true
        matchedCostRequests++
      } else {
        unmatchedModels.add(r.model || `${r.provider}:unknown`)
      }

      const mKey = r.model || 'unknown'
      let mAcc = byModelMap.get(mKey)
      if (!mAcc) {
        mAcc = makeAcc(mKey, r.model || (isZh ? '未知模型' : 'Unknown model'), {
          sublabel: r.provider.toUpperCase(),
          provider: r.provider,
        })
        byModelMap.set(mKey, mAcc)
      }
      mAcc.count++
      mAcc.tokens += rTok
      if (cost.totalUsd !== null) {
        mAcc.costUsd += reqCostNum
        mAcc.hasMatchedCost = true
      }
      if (r.durationMs !== null && r.durationMs > 0) {
        mAcc.activeMs += Math.min(r.durationMs, STEP_DELTA_CAP_MS)
      }
    }

    const sTurns = f.turns && f.turns.length > 0 ? f.turns : deriveTurnsFromRequests(f.requests)
    let sLlm = 0
    let sTool = 0
    let sInWait = 0
    let sHumanGate = 0
    let prevEnd: number | null = null
    for (const t of sTurns) {
      turnCount++
      const tHumanGate = Math.max(0, t.humanGateMs ?? 0)
      const tLlm = Math.max(0, t.llmMs)
      const tTool = Math.max(0, t.toolMs)
      const tRawSpan = Math.max(0, t.endedAt - t.startedAt)
      const tTotal = Math.max(tRawSpan, tLlm + tTool + Math.max(0, t.inTurnWaitMs) + tHumanGate)
      const tInWait = Math.min(Math.max(0, t.inTurnWaitMs), Math.max(0, tTotal - tLlm - tTool - tHumanGate))
      sLlm += tLlm
      sTool += tTool
      sInWait += tInWait
      sHumanGate += tHumanGate

      const tGateIvs: TimeInterval[] = []
      const tGateClampedIvs: TimeInterval[] = []
      if (t.humanGateIntervals && t.humanGateIntervals.length > 0) {
        for (const iv of t.humanGateIntervals) {
          if (!Number.isFinite(iv.startMs) || !Number.isFinite(iv.endMs) || iv.endMs <= iv.startMs) continue
          tGateIvs.push({ startMs: iv.startMs, endMs: iv.endMs })
          retroHumanGateIntervals.push({ startMs: iv.startMs, endMs: iv.endMs })
          if (t.endedAt > t.startedAt) {
            const s = Math.max(t.startedAt, iv.startMs)
            const e = Math.min(t.endedAt, iv.endMs)
            if (e > s) tGateClampedIvs.push({ startMs: s, endMs: e })
          }
        }
      }
      const coveredGateMs = tGateIvs.length > 0 ? sumIntervalsMs(mergeIntervals(tGateIvs)) : 0
      const residualGateMs = Math.max(0, tHumanGate - coveredGateMs)
      if (residualGateMs > 0) {
        retroFallbackHumanGateMs += residualGateMs
      }

      if (t.endedAt > t.startedAt) {
        let nonGateSegs: TimeInterval[] =
          tGateClampedIvs.length > 0
            ? subtractIntervals([{ startMs: t.startedAt, endMs: t.endedAt }], tGateClampedIvs)
            : [{ startMs: t.startedAt, endMs: t.endedAt }]
        const clampedCoveredMs =
          tGateClampedIvs.length > 0 ? sumIntervalsMs(mergeIntervals(tGateClampedIvs)) : 0
        const clampedResidualGateMs = Math.max(0, tHumanGate - clampedCoveredMs)
        if (clampedResidualGateMs > 0 && nonGateSegs.length > 0) {
          let toTrim = clampedResidualGateMs
          const trimmed: TimeInterval[] = []
          for (let i = nonGateSegs.length - 1; i >= 0; i--) {
            const seg = nonGateSegs[i]
            const len = seg.endMs - seg.startMs
            if (toTrim <= 0) {
              trimmed.push(seg)
            } else if (len <= toTrim) {
              toTrim -= len
            } else {
              trimmed.push({ startMs: seg.startMs, endMs: seg.endMs - toTrim })
              toTrim = 0
            }
          }
          trimmed.reverse()
          nonGateSegs = trimmed
        }
        if (nonGateSegs.length > 0) turnIntervals.push(...nonGateSegs)
      }
      if (prevEnd !== null && t.startedAt > prevEnd) idleMs += t.startedAt - prevEnd
      prevEnd = prevEnd === null ? t.endedAt : Math.max(prevEnd, t.endedAt)
    }
    llmMs += sLlm
    toolMs += sTool
    inTurnWaitMs += sInWait

    if (sStart !== null && (minStart === null || sStart < minStart)) minStart = sStart
    if (sEnd !== null && (maxEnd === null || sEnd > maxEnd)) maxEnd = sEnd

    const sTokens = sIn + sCr + sCw + sOut
    inputTokens += sIn
    cacheReadTokens += sCr
    cacheWriteTokens += sCw
    outputTokens += sOut
    reasoningTokens += sReas

    const sTurnTotal = sLlm + sTool + sInWait
    const sEffActive = Math.max(sLlm + sTool, sActive)
    const sRawSpan = sStart !== null && sEnd !== null ? Math.max(0, sEnd - sStart - sHumanGate) : 0
    const sWall =
      sTurnTotal > 0
        ? Math.max(sTurnTotal, sEffActive)
        : Math.max(sRawSpan, sEffActive)
    const sWait = Math.max(0, sWall - sEffActive)

    agAcc.tokens += sTokens
    agAcc.activeMs += sEffActive
    agAcc.wallMs += sWall
    agAcc.waitMs += sWait
    if (sHasCost) {
      agAcc.costUsd += sCost
      agAcc.hasMatchedCost = true
    }

    const sDenom = sIn + sCr + sCw
    const sCacheRate = sDenom > 0 ? sCr / sDenom : null
    const sPeakPct =
      sPeak !== null && f.session.contextWindow && f.session.contextWindow > 0
        ? round1((sPeak / f.session.contextWindow) * 100)
        : null
    if (sPeak !== null && (peakContextUsed === null || sPeak > peakContextUsed)) {
      peakContextUsed = sPeak
    }
    if (sPeakPct !== null && (peakContextPct === null || sPeakPct > peakContextPct)) {
      peakContextPct = sPeakPct
    }

    const normalizedRole = normalizeSemanticRole(f.session.agentRole)
    const baseMeta =
      input.sessionMetaById?.get(f.session.sessionId) ??
      graphInfo?.metaBySessionId.get(f.session.sessionId) ??
      (normalizedRole ? { source: 'native' as const, role: normalizedRole } : null)
    const isLinkedCoord =
      coordinatorSessionIds.has(f.session.sessionId) ||
      Boolean(f.session.coordinatedRunIds && f.session.coordinatedRunIds.length > 0)
    const meta: SemanticMeta | null =
      isLinkedCoord && baseMeta?.source !== 'meta_comment'
        ? { ...(baseMeta ?? {}), source: 'native', role: 'coordinator' }
        : baseMeta

    sessionEvals.push({
      file: f,
      title: f.session.title || `${f.provider.toUpperCase()} · ${f.session.sessionId.slice(0, 8)}`,
      tokens: sTokens,
      costUsd: sHasCost ? sCost : null,
      wallMs: sWall,
      activeMs: sEffActive,
      waitMs: sWait,
      llmMs: sLlm,
      toolMs: sTool,
      inTurnWaitMs: sInWait,
      peakContextUsed: sPeak,
      peakContextPct: sPeakPct,
      cacheHitRate: sCacheRate,
      compactionCount: sig.compactionCount,
      errorCount: sig.errorCount,
      abortedCount: sig.abortedCount,
      toolErrorCount: sig.toolErrorCount,
      consecutiveToolErrorMax: sig.consecutiveToolErrorMax,
      isErrorStatus,
      meta,
    })
  }

  const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens
  const cacheDenom = inputTokens + cacheReadTokens + cacheWriteTokens
  const cacheHitRate = cacheDenom > 0 ? cacheReadTokens / cacheDenom : null
  const costCoveragePct = requestCount > 0 ? round1((matchedCostRequests / requestCount) * 100) : null
  const estimatedCostUsd = hasMatchedCost ? round2(costUsdTotal) : null

  const para = computeParallelism(turnIntervals)
  const graphSummary = input.graph?.summary
  const useAllocatedTiming = Boolean(input.allocation)
  const sumTurnActive = llmMs + toolMs
  const sumSessionWall = sessionEvals.reduce((a, s) => a + s.wallMs, 0)
  const wallMs = !useAllocatedTiming && graphSummary && graphSummary.wallMs > 0
    ? graphSummary.wallMs
    : para.effectiveWallMs > 0
      ? Math.max(para.effectiveWallMs, sumTurnActive)
      : sumSessionWall
  const activeMs = !useAllocatedTiming && graphSummary && graphSummary.activeMs > 0
    ? Math.min(wallMs, graphSummary.activeMs)
    : sumTurnActive > 0
      ? Math.min(wallMs, sumTurnActive)
      : Math.min(wallMs, sessionEvals.reduce((a, s) => a + s.activeMs, 0))
  const waitMs = !useAllocatedTiming && graphSummary && typeof graphSummary.waitMs === 'number'
    ? Math.max(0, graphSummary.waitMs)
    : Math.max(0, wallMs - activeMs)
  const effectiveIdleMs = !useAllocatedTiming && graphSummary && typeof graphSummary.idleMs === 'number'
    ? Math.max(0, graphSummary.idleMs)
    : idleMs
  const waitRatioPct = wallMs > 0 ? round1((waitMs / wallMs) * 100) : null

  const followUpCount = (graphSummary?.followUpCount ?? 0) + (input.extraRework?.followUpCount ?? 0)
  const retryCount = (graphSummary?.retryCount ?? 0) + (input.extraRework?.retryCount ?? 0)
  const reworkTotal = followUpCount + retryCount
  const maxChainDepth = Math.max(graphSummary?.maxChainDepth ?? 0, input.extraRework?.maxChainDepth ?? 0)
  const pricingStatus: PricingCoverageStatus =
    requestCount === 0
      ? 'not_applicable'
      : matchedCostRequests === requestCount
        ? 'full'
        : matchedCostRequests > 0
          ? 'partial'
          : 'unavailable'
  const gateCount = (graphSummary?.gateCount ?? 0) + (input.extraRework?.gateCount ?? 0)
  const taskCount = graphSummary?.taskCount ?? input.extraRework?.taskCount ?? 0
  const dispatchCount = graphSummary?.dispatchCount ?? input.extraRework?.dispatchCount ?? 0
  const subagentCount = graphSummary?.subagentCount ?? input.extraRework?.subagentCount ?? 0

  let synthesizedWaitBreakdown: WaitBreakdownDto | undefined = graphSummary?.waitBreakdown
  if (!synthesizedWaitBreakdown) {
    const mergedGateIvs = mergeIntervals(retroHumanGateIntervals)
    const gateMs = Math.round(sumIntervalsMs(mergedGateIvs) + retroFallbackHumanGateMs)
    if (gateMs > 0) {
      const workerWaitMs = Math.round(waitMs)
      synthesizedWaitBreakdown = {
        humanGateMs: gateMs,
        workerWaitMs,
        unionWaitMs: gateMs + workerWaitMs,
        overlappingWaitMs: 0,
        openGateCount: 0,
        criticalPathKnown: true,
      }
    }
  }

  const facts: RetroFactsDto = {
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
    cacheHitRate,
    estimatedCostUsd,
    costCoveragePct,
    unmatchedModelCount: unmatchedModels.size,
    unmatchedModels: [...unmatchedModels].slice(0, 12),
    wallMs: Math.round(wallMs),
    activeMs: Math.round(activeMs),
    waitMs: Math.round(waitMs),
    llmMs: Math.round(llmMs),
    toolMs: Math.round(toolMs),
    inTurnWaitMs: Math.round(inTurnWaitMs),
    idleMs: Math.round(effectiveIdleMs),
    waitRatioPct,
    turnCount,
    agentWorkMs: Math.round(para.agentWorkMs),
    effectiveWallMs: Math.round(para.effectiveWallMs),
    parallelismRatio: para.parallelismRatio,
    timeSavedMs: Math.round(para.timeSavedMs),
    maxConcurrency: para.maxConcurrency,
    sessionCount: uniqueFiles.length,
    requestCount,
    taskCount,
    dispatchCount,
    subagentCount,
    gateCount,
    followUpCount,
    retryCount,
    reworkTotal,
    maxChainDepth,
    pricingStatus,
    ...(synthesizedWaitBreakdown ? { waitBreakdown: synthesizedWaitBreakdown } : {}),
    ...(input.allocation ? { allocation: input.allocation } : {}),
    errorSessionCount,
    abortedCount,
    toolErrorCount,
    consecutiveToolErrorMax,
    compactionCount,
    peakContextUsed,
    peakContextPct,
  }

  // Enrich codeOutput ROI ratios
  const rawCode = input.codeOutput ?? emptyCodeOutput()
  const totalChangedLines = rawCode.insertions + rawCode.deletions
  const codeOutput: RetroCodeOutputDto = {
    ...rawCode,
    changeBreakdown: rawCode.changeBreakdown.map((c) => ({ ...c })),
    costPer100LinesUsd:
      estimatedCostUsd !== null && totalChangedLines > 0
        ? round2((estimatedCostUsd / totalChangedLines) * 100)
        : null,
    tokensPer100Lines:
      totalTokens > 0 && totalChangedLines > 0
        ? Math.round((totalTokens / totalChangedLines) * 100)
        : null,
  }

  // Build Context Samples DTOs
  const evalBySid = new Map(sessionEvals.map((e) => [e.file.session.sessionId, e]))
  const contextSamples: RetroContextSampleDto[] = (input.contextAnalyses ?? []).map((ctx) => {
    const ev = evalBySid.get(ctx.sessionId)
    return {
      sessionId: ctx.sessionId,
      provider: ctx.provider,
      title: ev?.title ?? `${ctx.provider.toUpperCase()} · ${ctx.sessionId.slice(0, 8)}`,
      peakContextUsed: ctx.peakContextUsed,
      contextWindow: ctx.contextWindow,
      usedPct: ctx.usedPct,
      compactionCount: Math.max(ctx.compactionCount, ev?.compactionCount ?? 0),
      initialOverheadTokens: ctx.initialOverheadTokens,
      initialOverheadPct: ctx.initialOverheadPct,
      toolOutputSharePct: ctx.toolOutputSharePct,
      cacheHitRate: ctx.cacheHitRate,
      topTools: ctx.topTools.slice(0, 5).map((t) => ({ ...t })),
      loadedSkills: ctx.loadedSkills.slice(0, 8),
    }
  })

  // Build Breakdowns
  const bottleneckMap = new Map<string, BreakdownAcc>()
  const byRoleMap = new Map<string, BreakdownAcc>()
  const byStageMap = new Map<string, BreakdownAcc>()
  const byWorkItemMap = new Map<string, BreakdownAcc>()
  const byGroupMap = new Map<string, BreakdownAcc>()
  const roleModelMap = new Map<string, BreakdownAcc>()
  const topSessionMap = new Map<string, BreakdownAcc>()

  const addSemanticItem = (
    meta: SemanticMeta | null | undefined,
    item: {
      provider: AgentProvider | null
      model: string | null
      tokens: number
      costUsd: number | null
      activeMs: number
      wallMs: number
      waitMs: number
      reworkCount: number
      isDispatch: boolean
      nodeId: string | null
      sessionId: string | null
    }
  ) => {
    if (!meta) return
    const push = (map: Map<string, BreakdownAcc>, key: string, label: string, sublabel: string | null = null) => {
      let acc = map.get(key)
      if (!acc) {
        acc = makeAcc(key, label, { sublabel, provider: item.provider, nodeId: item.nodeId, sessionId: item.sessionId })
        map.set(key, acc)
      }
      acc.count++
      if (item.isDispatch) acc.dispatches++
      acc.reworkCount += item.reworkCount
      acc.tokens += item.tokens
      acc.activeMs += item.activeMs
      acc.wallMs += item.wallMs
      acc.waitMs += item.waitMs
      if (item.costUsd !== null) {
        acc.costUsd += item.costUsd
        acc.hasMatchedCost = true
      }
    }
    if (meta.role) {
      push(byRoleMap, meta.role, meta.role)
      const provLabel = item.provider ? item.provider.toUpperCase() : 'UNKNOWN'
      const modLabel = item.model || (isZh ? '未知模型' : 'Unknown')
      push(roleModelMap, `${meta.role}::${provLabel}::${modLabel}`, `${meta.role} · ${provLabel} / ${modLabel}`, modLabel)
    }
    if (meta.stage) push(byStageMap, meta.stage, meta.stage)
    if (meta.workItem) push(byWorkItemMap, meta.workItem, meta.workItem, meta.group ?? null)
    if (meta.group) push(byGroupMap, meta.group, meta.group)
  }

  for (const ev of sessionEvals) {
    const sid = ev.file.session.sessionId
    const primaryModel = ev.file.session.models[ev.file.session.models.length - 1] ?? null
    const linkedNodeId = graphInfo?.nodeIdBySessionId.get(sid) ?? null
    const sAcc = makeAcc(sid, ev.title, {
      sublabel: primaryModel ? `${ev.file.provider.toUpperCase()} · ${primaryModel}` : ev.file.provider.toUpperCase(),
      provider: ev.file.provider,
      nodeId: linkedNodeId,
      sessionId: sid,
    })
    sAcc.count = ev.file.requests.length
    sAcc.tokens = ev.tokens
    sAcc.activeMs = ev.activeMs
    sAcc.wallMs = ev.wallMs
    sAcc.waitMs = ev.waitMs
    sAcc.reworkCount = ev.toolErrorCount + ev.abortedCount
    if (ev.costUsd !== null) {
      sAcc.costUsd = ev.costUsd
      sAcc.hasMatchedCost = true
    }
    topSessionMap.set(sid, sAcc)
  }

  if (input.graph && graphInfo) {
    const primaryLanes = input.graph.timeline.lanes.filter((l) => l.kind !== 'subagent' && l.kind !== 'run')
    const nonRunLanes = input.graph.timeline.lanes.filter((l) => l.kind !== 'run')
    const laneSource =
      primaryLanes.length > 0 ? primaryLanes : nonRunLanes.length > 0 ? nonRunLanes : input.graph.timeline.lanes
    const sidByNodeId = new Map<string, string>()
    for (const [sid, nid] of graphInfo.nodeIdBySessionId.entries()) {
      if (!sidByNodeId.has(nid)) sidByNodeId.set(nid, sid)
    }
    const allocBilledLanes = new Set<string>()
    for (const lane of laneSource) {
      if (lane.status === 'failed_preflight') continue
      const laneSid = sidByNodeId.get(lane.nodeId) ?? null
      const allocEv = useAllocatedTiming && laneSid ? evalBySid.get(laneSid) : undefined
      const useAllocForLane = Boolean(allocEv && laneSid && !allocBilledLanes.has(laneSid))
      if (useAllocForLane && laneSid) allocBilledLanes.add(laneSid)
      const bAcc = makeAcc(lane.nodeId, lane.title, {
        sublabel: lane.meta?.role ?? (lane.model || lane.groupAgent),
        provider: lane.provider ?? null,
        nodeId: lane.nodeId,
        sessionId: laneSid,
      })
      bAcc.count = 1
      bAcc.dispatches = lane.kind === 'dispatch' ? 1 : 0
      bAcc.reworkCount = lane.reworkCount
      bAcc.tokens = useAllocForLane ? allocEv!.tokens : lane.tokens
      bAcc.activeMs = useAllocForLane ? allocEv!.activeMs : lane.activeMs
      bAcc.wallMs = useAllocForLane ? allocEv!.wallMs : lane.wallMs
      bAcc.waitMs = useAllocForLane ? allocEv!.waitMs : lane.waitMs
      if (useAllocForLane && allocEv!.costUsd !== null) {
        bAcc.costUsd = allocEv!.costUsd
        bAcc.hasMatchedCost = true
      }
      bottleneckMap.set(lane.nodeId, bAcc)
    }

    const billedSids = new Set<string>()
    for (const d of graphInfo.dispatches) {
      if (d.failedPreflight) continue
      const ev = d.sessionId ? evalBySid.get(d.sessionId) : undefined
      const canBill = Boolean(d.sessionId && ev && !billedSids.has(d.sessionId))
      const useAllocForDisp = Boolean(useAllocatedTiming && canBill && ev)
      let attrCost: number | null = null
      if (canBill && ev && ev.costUsd !== null && (useAllocatedTiming ? ev.tokens > 0 : d.tokens > 0)) {
        attrCost = ev.costUsd
        billedSids.add(d.sessionId!)
      } else if (useAllocForDisp && d.sessionId) {
        billedSids.add(d.sessionId)
      }
      addSemanticItem(d.meta ?? ev?.meta ?? null, {
        provider: d.provider ?? ev?.file.provider ?? null,
        model: d.model ?? (ev?.file.session.models[ev.file.session.models.length - 1] ?? null),
        tokens: useAllocForDisp ? ev!.tokens : d.tokens,
        costUsd: attrCost,
        activeMs: useAllocForDisp ? ev!.activeMs : d.activeMs,
        wallMs: useAllocForDisp ? ev!.wallMs : d.wallMs,
        waitMs: useAllocForDisp ? ev!.waitMs : d.waitMs,
        reworkCount: d.isFollowUp || d.isRetry ? 1 : 0,
        isDispatch: true,
        nodeId: d.id,
        sessionId: d.sessionId,
      })
    }
    // Also attach session-level semantic meta for standalone subagent runs with 0 dispatches
    // and for linked coordinator sessions that are not already represented by a dispatch node.
    const dispatchSessionIds = new Set(
      graphInfo.dispatches.map((d) => d.sessionId).filter((sid): sid is string => Boolean(sid))
    )
    for (const ev of sessionEvals) {
      const sid = ev.file.session.sessionId
      if (graphInfo.dispatches.length > 0 && (dispatchSessionIds.has(sid) || !coordinatorSessionIds.has(sid))) {
        continue
      }
      addSemanticItem(ev.meta, {
        provider: ev.file.provider,
        model: ev.file.session.models[ev.file.session.models.length - 1] ?? null,
        tokens: ev.tokens,
        costUsd: ev.costUsd,
        activeMs: ev.activeMs,
        wallMs: ev.wallMs,
        waitMs: ev.waitMs,
        reworkCount: 0,
        isDispatch: false,
        nodeId: graphInfo.nodeIdBySessionId.get(sid) ?? input.graph.tree.id,
        sessionId: sid,
      })
    }
  } else {
    for (const ev of sessionEvals) {
      const sid = ev.file.session.sessionId
      const primaryModel = ev.file.session.models[ev.file.session.models.length - 1] ?? null
      const bAcc = makeAcc(sid, ev.title, {
        sublabel: primaryModel ? `${ev.file.provider.toUpperCase()} · ${primaryModel}` : ev.file.provider.toUpperCase(),
        provider: ev.file.provider,
        nodeId: null,
        sessionId: sid,
      })
      bAcc.count = 1
      bAcc.tokens = ev.tokens
      bAcc.activeMs = ev.activeMs
      bAcc.wallMs = ev.wallMs
      bAcc.waitMs = ev.waitMs
      bAcc.reworkCount = ev.toolErrorCount + ev.abortedCount
      if (ev.costUsd !== null) {
        bAcc.costUsd = ev.costUsd
        bAcc.hasMatchedCost = true
      }
      bottleneckMap.set(sid, bAcc)

      addSemanticItem(ev.meta, {
        provider: ev.file.provider,
        model: primaryModel,
        tokens: ev.tokens,
        costUsd: ev.costUsd,
        activeMs: ev.activeMs,
        wallMs: ev.wallMs,
        waitMs: ev.waitMs,
        reworkCount: ev.abortedCount,
        isDispatch: false,
        nodeId: null,
        sessionId: sid,
      })
    }
  }

  const breakdowns: RetroBreakdownsDto = {
    bottlenecks: finalizeRows(bottleneckMap, totalTokens, 10, 'wall'),
    byAgent: finalizeRows(byAgentMap, totalTokens, 8, 'tokens'),
    byModel: finalizeRows(byModelMap, totalTokens, 12, 'tokens'),
    topSessions: finalizeRows(topSessionMap, totalTokens, 10, 'tokens'),
    roleModelMatrix: finalizeRows(roleModelMap, totalTokens, MAX_MATRIX_ROWS, 'tokens'),
    byRole: finalizeRows(byRoleMap, totalTokens, 10, 'tokens'),
    byStage: finalizeRows(byStageMap, totalTokens, 10, 'tokens'),
    byWorkItem: finalizeRows(byWorkItemMap, totalTokens, 15, 'tokens'),
    byGroup: finalizeRows(byGroupMap, totalTokens, 12, 'tokens'),
  }

  const availableDimensions: RetroBreakdownKey[] = []
  const order: RetroBreakdownKey[] = [
    'bottlenecks',
    'byAgent',
    'byModel',
    'topSessions',
    'roleModelMatrix',
    'byRole',
    'byStage',
    'byWorkItem',
    'byGroup',
  ]
  for (const k of order) {
    if (breakdowns[k].length > 0) availableDimensions.push(k)
  }

  // Link counts & confidence degradation note
  const linkCounts = input.linkCounts ?? (input.graph
    ? {
        exact: input.graph.summary.exactCount,
        inferred: input.graph.summary.inferredCount,
        unlinked: input.graph.summary.unlinkedCount,
        ...(input.graph.summary.failedPreflightCount ? { failedPreflight: input.graph.summary.failedPreflightCount } : {}),
      }
    : { exact: 0, inferred: 0, unlinked: uniqueFiles.length })

  const linkedTotal = linkCounts.exact + linkCounts.inferred
  const inferredRatio = linkedTotal > 0 ? linkCounts.inferred / linkedTotal : 0
  const confidenceNote =
    input.subjectType === 'run' && linkedTotal > 0 && inferredRatio >= 0.3
      ? isZh
        ? `当前 Run 有 ${Math.round(inferredRatio * 100)}% 关联来自启发式推断（inferred），归因诊断仅供参考。`
        : `${Math.round(inferredRatio * 100)}% of links in this Run are inferred heuristically; treat attribution findings as directional.`
      : null

  // Diagnostics (5 dimensions)
  const findings: RetroFindingDto[] = []
  const pushFinding = (f: RetroFindingDto) => findings.push(f)
  const topSessionEv = [...sessionEvals].sort((a, b) => b.tokens - a.tokens)[0] ?? null
  const topSessionRef = (ev: SessionEval): RetroEvidenceRef => ({
    kind: 'session',
    id: ev.file.session.sessionId,
    label: ev.title,
    sessionId: ev.file.session.sessionId,
    runId: input.graph?.run.runId ?? null,
    nodeId: graphInfo?.nodeIdBySessionId.get(ev.file.session.sessionId) ?? null,
  })

  // 1. cost_cache
  if (cacheDenom >= 50_000 && cacheHitRate !== null) {
    const pct = round1(cacheHitRate * 100)
    if (cacheHitRate < 0.2 || cacheHitRate < 0.4) {
      const crit = cacheHitRate < 0.2
      const threshold = crit ? 20 : 40
      const lowCacheSessions = sessionEvals
        .filter((e) => e.cacheHitRate !== null && e.cacheHitRate < (crit ? 0.25 : 0.45) && e.tokens >= 20_000)
        .sort((a, b) => b.tokens - a.tokens)
        .slice(0, 3)
        .map(topSessionRef)
      pushFinding({
        id: 'cost_cache.low_hit_rate',
        dimension: 'cost_cache',
        severity: crit ? 'critical' : 'warn',
        title: isZh ? '缓存命中率偏低' : 'Low prompt cache hit rate',
        detail: isZh
          ? `未命中输入 ${formatTokensCompact(inputTokens)} / 缓存读 ${formatTokensCompact(cacheReadTokens)}，整体命中率仅 ${pct}%（参考门槛 ${threshold}%）。`
          : `Uncached input ${formatTokensCompact(inputTokens)} vs cache read ${formatTokensCompact(cacheReadTokens)} (${pct}% hit rate, threshold ${threshold}%).`,
        impactText: `${pct}% vs ≥${threshold}%`,
        metricValue: pct,
        thresholdValue: threshold,
        suggestion: isZh
          ? '检查是否频繁切换模型/系统前缀或跨过缓存 TTL；长任务尽量复用同一会话前缀。'
          : 'Avoid frequent model or system-prefix churn and keep related turns inside the cache TTL.',
        evidence: lowCacheSessions.length > 0 ? lowCacheSessions : topSessionEv ? [topSessionRef(topSessionEv)] : [],
      })
    }
  }

  const hotspotSource = breakdowns.topSessions.length >= 3 ? breakdowns.topSessions : breakdowns.bottlenecks
  if (hotspotSource.length >= 3 && totalTokens >= 100_000) {
    const top = hotspotSource[0]
    if (top.sharePct >= 55) {
      const sev: RetroFindingSeverity = top.sharePct >= 70 ? 'warn' : 'info'
      const thr = sev === 'warn' ? 70 : 55
      pushFinding({
        id: 'cost_cache.hotspot',
        dimension: 'cost_cache',
        severity: sev,
        title: isZh ? '单节点消耗高度集中' : 'High spend concentration on one node',
        detail: isZh
          ? `「${top.label}」独占 ${top.sharePct}% 的 Token（${formatTokensCompact(top.tokens)}${top.estimatedCostUsd !== null ? ` · ${formatUsdCompact(top.estimatedCostUsd)}` : ''}）。`
          : `"${top.label}" accounts for ${top.sharePct}% of total tokens (${formatTokensCompact(top.tokens)}${top.estimatedCostUsd !== null ? ` · ${formatUsdCompact(top.estimatedCostUsd)}` : ''}).`,
        impactText: `${top.sharePct}% (${formatTokensCompact(top.tokens)})`,
        metricValue: top.sharePct,
        thresholdValue: thr,
        suggestion: isZh
          ? '核查该节点是否承担了过宽范围或反复重试；必要时拆分为更小任务或切换更轻量模型。'
          : 'Check whether this node handled an oversized scope or retry loop; split it or use a lighter model if appropriate.',
        evidence: [
          {
            kind: top.sessionId ? 'session' : 'dispatch',
            id: top.sessionId ?? top.key,
            label: top.label,
            sessionId: top.sessionId,
            runId: input.graph?.run.runId ?? null,
            nodeId: top.nodeId,
          },
        ],
      })
    }
  }

  if (unmatchedModels.size > 0) {
    pushFinding({
      id: 'cost_cache.unmatched_models',
      dimension: 'cost_cache',
      severity: 'info',
      title: isZh ? '存在未匹配单价的模型' : 'Models missing pricing rules',
      detail: isZh
        ? `共 ${unmatchedModels.size} 个模型未命中单价表（${[...unmatchedModels].slice(0, 4).join(', ')}），估算费用可能偏低。`
        : `${unmatchedModels.size} model(s) did not match pricing (${[...unmatchedModels].slice(0, 4).join(', ')}); estimated cost may under-report spend.`,
      impactText: `${unmatchedModels.size} ${isZh ? '个模型' : 'models'}`,
      metricValue: unmatchedModels.size,
      thresholdValue: 0,
      suggestion: isZh
        ? '在「设置 -> API 单价与模型覆盖」中更新单价或补充别名覆盖。'
        : 'Sync pricing or add model overrides in Settings -> API Pricing.',
      evidence: [],
    })
  }

  // 2. time_parallelism
  if (wallMs >= 60_000 && waitRatioPct !== null && waitRatioPct >= 45) {
    const crit = waitRatioPct >= 65
    const threshold = crit ? 65 : 45
    const topWait = [...breakdowns.bottlenecks].sort((a, b) => b.waitMs - a.waitMs)[0]
    pushFinding({
      id: 'time_parallelism.wait_ratio',
      dimension: 'time_parallelism',
      severity: crit ? 'critical' : 'warn',
      title: isZh ? '等待/阻塞占比过高' : 'High wait/blocked time ratio',
      detail: isZh
        ? `总耗时 ${fmtDurShort(wallMs)} 中等待占比 ${waitRatioPct}%（${fmtDurShort(waitMs)}，参考门槛 ${threshold}%）。`
        : `${waitRatioPct}% of wall time (${fmtDurShort(waitMs)} / ${fmtDurShort(wallMs)}) was wait/blocked (threshold ${threshold}%).`,
      impactText: `${waitRatioPct}% (${fmtDurShort(waitMs)})`,
      metricValue: waitRatioPct,
      thresholdValue: threshold,
      suggestion: isZh
        ? '排查排队、人工审批 Gate、或串行依赖阻塞；可提前准备验收条件并减少无谓等待。'
        : 'Inspect queueing, decision gates, and serial dependencies to remove avoidable wait windows.',
      evidence: topWait
        ? [
            {
              kind: topWait.sessionId ? 'session' : 'dispatch',
              id: topWait.sessionId ?? topWait.key,
              label: topWait.label,
              sessionId: topWait.sessionId,
              runId: input.graph?.run.runId ?? null,
              nodeId: topWait.nodeId,
            },
          ]
        : [],
    })
  }

  if (input.graph && input.graph.gates.length > 0) {
    const delayedGates = input.graph.gates.filter((g) => {
      if (g.status === 'pending' || g.status === 'open') return true
      if (g.createdAt !== null && g.resolvedAt !== null && g.resolvedAt - g.createdAt >= RETRO_THRESHOLDS.GATE_OR_INBOX_WAIT_MS) return true
      return false
    })
    if (delayedGates.length > 0) {
      const openCount = delayedGates.filter((g) => g.status === 'pending' || g.status === 'open').length
      const maxDur = Math.max(
        0,
        ...delayedGates.map((g) =>
          g.createdAt !== null && g.resolvedAt !== null ? g.resolvedAt - g.createdAt : 0
        )
      )
      const crit = openCount > 0 || maxDur >= RETRO_THRESHOLDS.GATE_OR_INBOX_CRIT_MS
      pushFinding({
        id: 'time_parallelism.gate_delay',
        dimension: 'time_parallelism',
        severity: crit ? 'warn' : 'info',
        title: isZh ? '决策门（Gate）阻塞明显' : 'Decision gate latency detected',
        detail: isZh
          ? `${delayedGates.length} 个 Gate 存在未决或长阻塞（未决 ${openCount} 个，最长 ${fmtDurShort(maxDur)}）。`
          : `${delayedGates.length} gate(s) remained open or delayed (${openCount} pending, longest ${fmtDurShort(maxDur)}).`,
        impactText: maxDur > 0 ? fmtDurShort(maxDur) : `${openCount} open`,
        metricValue: maxDur > 0 ? Math.round(maxDur / 1000) : openCount,
        thresholdValue: RETRO_THRESHOLDS.GATE_OR_INBOX_WAIT_MS / 1000,
        suggestion: isZh
          ? '批量收敛人工确认项，并在派工前尽量明确边界条件以减少中途挂起。'
          : 'Batch human approvals and clarify constraints up front to reduce mid-run gate pauses.',
        evidence: delayedGates.slice(0, 3).map((g) => ({
          kind: 'gate',
          id: g.id,
          label: g.title || g.id,
          sessionId: null,
          runId: input.graph!.run.runId,
          nodeId: g.taskId ? `task:${g.taskId}` : null,
        })),
      })
    }
  }

  const execMs = llmMs + toolMs
  if (execMs >= 60_000 && toolMs / execMs >= 0.65) {
    const toolPct = round1((toolMs / execMs) * 100)
    pushFinding({
      id: 'time_parallelism.tool_heavy',
      dimension: 'time_parallelism',
      severity: 'warn',
      title: isZh ? '工具执行耗时占比畸高' : 'Tool execution dominates active time',
      detail: isZh
        ? `Tool 执行耗时 ${fmtDurShort(toolMs)}，占有效执行时间（LLM+Tool）的 ${toolPct}%（参考门槛 65%）。`
        : `Tools took ${fmtDurShort(toolMs)}, representing ${toolPct}% of active LLM+Tool time (threshold 65%).`,
      impactText: `${toolPct}% (${fmtDurShort(toolMs)})`,
      metricValue: toolPct,
      thresholdValue: 65,
      suggestion: isZh
        ? '检查是否存在全量测试/构建重复执行或超时命令；改用定向过滤与并行检查。'
        : 'Look for repeated full test/build runs or slow commands; narrow filters and parallelize independent checks.',
      evidence: topSessionEv ? [topSessionRef(topSessionEv)] : [],
    })
  }

  if (
    input.subjectType === 'run' &&
    taskCount >= 3 &&
    para.parallelismRatio !== null &&
    para.parallelismRatio < 1.25 &&
    wallMs >= 120_000
  ) {
    pushFinding({
      id: 'time_parallelism.low_parallelism',
      dimension: 'time_parallelism',
      severity: 'info',
      title: isZh ? '多任务并行度偏低' : 'Low multi-agent parallelism',
      detail: isZh
        ? `该 Run 包含 ${taskCount} 个任务，但实测并行倍率为 ${para.parallelismRatio.toFixed(2)}×（参考门槛 1.25×）。`
        : `This Run had ${taskCount} tasks but only ${para.parallelismRatio.toFixed(2)}x effective parallelism (threshold 1.25x).`,
      impactText: `${para.parallelismRatio.toFixed(2)}x vs 1.25x`,
      metricValue: para.parallelismRatio,
      thresholdValue: 1.25,
      suggestion: isZh
        ? '复盘任务 --deps 依赖图，将彼此独立的读写或验证子任务改为并行派工。'
        : 'Review task --deps ordering and fan out independent subtasks in parallel.',
      evidence: [],
    })
  }

  if (breakdowns.bottlenecks.length >= 3 && wallMs >= 60_000) {
    const bn = breakdowns.bottlenecks[0]
    const bnPct = round1((bn.wallMs / wallMs) * 100)
    if (bn.wallMs / wallMs >= 0.5) {
      pushFinding({
        id: 'time_parallelism.dominant_bottleneck',
        dimension: 'time_parallelism',
        severity: 'info',
        title: isZh ? '存在明显关键路径瓶颈节点' : 'Single bottleneck dominates wall time',
        detail: isZh
          ? `「${bn.label}」耗时 ${fmtDurShort(bn.wallMs)}，占整体周期 ${bnPct}%。`
          : `"${bn.label}" spanned ${fmtDurShort(bn.wallMs)}, accounting for ${bnPct}% of total wall time.`,
        impactText: `${fmtDurShort(bn.wallMs)} (${bnPct}%)`,
        metricValue: bnPct,
        thresholdValue: 50,
        suggestion: isZh
          ? '优先拆分最长耗时节点，或将其前置到波次早期执行以缩短关键路径。'
          : 'Split or start this critical-path node earlier to shrink end-to-end latency.',
        evidence: [
          {
            kind: bn.sessionId ? 'session' : 'dispatch',
            id: bn.sessionId ?? bn.key,
            label: bn.label,
            sessionId: bn.sessionId,
            runId: input.graph?.run.runId ?? null,
            nodeId: bn.nodeId,
          },
        ],
      })
    }
  }

  // 3. context_health
  const compWarn = input.subjectType === 'scope' ? 5 : RETRO_THRESHOLDS.COMPACTION_RUN_WARN
  const compCrit = input.subjectType === 'scope' ? 10 : RETRO_THRESHOLDS.COMPACTION_RUN_CRIT
  if (compactionCount >= compWarn) {
    const crit = compactionCount >= compCrit
    const thr = crit ? compCrit : compWarn
    const compSessions = sessionEvals
      .filter((e) => e.compactionCount > 0)
      .sort((a, b) => b.compactionCount - a.compactionCount)
      .slice(0, 3)
      .map(topSessionRef)
    pushFinding({
      id: 'context_health.compactions',
      dimension: 'context_health',
      severity: crit ? 'critical' : 'warn',
      title: isZh ? '上下文压缩（Compaction）频繁' : 'Frequent context compactions',
      detail: isZh
        ? `累计检测到 ${compactionCount} 次上下文压缩（参考门槛 ${thr} 次），容易带来重复读取与信息丢失。`
        : `Detected ${compactionCount} context compaction(s) (threshold ${thr}), risking lost details and repeated reads.`,
      impactText: `${compactionCount}x vs <${thr}x`,
      metricValue: compactionCount,
      thresholdValue: thr,
      suggestion: isZh
        ? '在会话膨胀前及时拆分任务或开启新会话，并控制大体积工具输出。'
        : 'Split long-running tasks into fresher sessions and keep bulky tool outputs trimmed.',
      evidence: compSessions,
    })
  }

  const highPctEv =
    [...sessionEvals]
      .filter((e) => e.peakContextPct !== null && e.peakContextPct >= 80)
      .sort((a, b) => (b.peakContextPct ?? 0) - (a.peakContextPct ?? 0))[0] ?? null
  const highTokEv =
    [...sessionEvals]
      .filter((e) => e.peakContextUsed !== null && e.peakContextUsed >= 300_000)
      .sort((a, b) => (b.peakContextUsed ?? 0) - (a.peakContextUsed ?? 0))[0] ?? null
  const peakEv =
    highPctEv && (highPctEv.peakContextPct ?? 0) >= 90
      ? highPctEv
      : highTokEv && (highTokEv.peakContextUsed ?? 0) >= 500_000
        ? highTokEv
        : highPctEv ?? highTokEv
  if (peakEv) {
    const evPct = peakEv.peakContextPct
    const evTok = peakEv.peakContextUsed ?? 0
    const triggeredByPct = evPct !== null && evPct >= 80
    const crit = triggeredByPct ? evPct! >= 90 : evTok >= 500_000
    const impactStr = triggeredByPct
      ? `${evPct!.toFixed(1)}% (${formatTokensCompact(evTok)})`
      : evPct !== null
        ? `${formatTokensCompact(evTok)} (${evPct.toFixed(1)}%)`
        : formatTokensCompact(evTok)
    pushFinding({
      id: 'context_health.peak_pressure',
      dimension: 'context_health',
      severity: crit ? 'critical' : 'warn',
      title: isZh ? '上下文峰值逼近高水位' : 'High peak context pressure',
      detail: isZh
        ? `最高会话峰值达到 ${impactStr}，长上下文会拉高每次请求的缓存/输入成本与首字延迟。`
        : `Peak session context reached ${impactStr}, inflating per-request cost and latency.`,
      impactText: impactStr,
      metricValue: triggeredByPct ? evPct! : evTok,
      thresholdValue: triggeredByPct ? (crit ? 90 : 80) : crit ? 500_000 : 300_000,
      suggestion: isZh
        ? '对高水位会话使用范围读取和子代理隔离 noisy 探索，及时总结切换。'
        : 'Use ranged reads and delegate noisy exploration to subagents before hitting window limits.',
      evidence: [topSessionRef(peakEv)],
    })
  }

  for (const sample of contextSamples) {
    if (sample.initialOverheadPct !== null && sample.initialOverheadPct >= 25) {
      const crit = sample.initialOverheadPct >= 40
      const skillsTxt = sample.loadedSkills.length > 0 ? sample.loadedSkills.slice(0, 4).join(', ') : ''
      pushFinding({
        id: `context_health.initial_overhead.${sample.sessionId.slice(0, 8)}`,
        dimension: 'context_health',
        severity: crit ? 'critical' : 'warn',
        title: isZh ? '初始上下文开销偏高' : 'High initial context overhead',
        detail: isZh
          ? `「${sample.title}」初始系统/工具/规则开销达 ${sample.initialOverheadPct.toFixed(1)}%（${formatTokensCompact(sample.initialOverheadTokens)}）${skillsTxt ? `，已加载 Skills：${skillsTxt}` : ''}。`
          : `"${sample.title}" spent ${sample.initialOverheadPct.toFixed(1)}% (${formatTokensCompact(sample.initialOverheadTokens)}) on initial prompts/tools/rules${skillsTxt ? ` (skills: ${skillsTxt})` : ''}.`,
        impactText: `${sample.initialOverheadPct.toFixed(1)}%`,
        metricValue: sample.initialOverheadPct,
        thresholdValue: crit ? 40 : 25,
        suggestion: isZh
          ? '精简常驻 MCP 工具定义、规则文件与非必要 Skill 加载。'
          : 'Trim always-loaded MCP tool definitions, rules files, and unnecessary skills.',
        evidence: [
          {
            kind: 'session',
            id: sample.sessionId,
            label: sample.title,
            sessionId: sample.sessionId,
            runId: input.graph?.run.runId ?? null,
            nodeId: graphInfo?.nodeIdBySessionId.get(sample.sessionId) ?? null,
          },
        ],
      })
      break // keep top offender to prevent noise
    }
  }

  for (const sample of contextSamples) {
    if (sample.toolOutputSharePct !== null && sample.toolOutputSharePct >= 45) {
      const crit = sample.toolOutputSharePct >= 60
      const topToolNames = sample.topTools.slice(0, 3).map((t) => `${t.name}(${t.sharePct}%)`).join(', ')
      pushFinding({
        id: `context_health.tool_io.${sample.sessionId.slice(0, 8)}`,
        dimension: 'context_health',
        severity: crit ? 'critical' : 'warn',
        title: isZh ? 'Tool I/O 占满上下文' : 'Heavy tool output bloating context',
        detail: isZh
          ? `「${sample.title}」工具输入输出占比 ${sample.toolOutputSharePct.toFixed(1)}%${topToolNames ? `，主要来源：${topToolNames}` : ''}。`
          : `"${sample.title}" tool I/O accounts for ${sample.toolOutputSharePct.toFixed(1)}% of context${topToolNames ? ` (top: ${topToolNames})` : ''}.`,
        impactText: `${sample.toolOutputSharePct.toFixed(1)}%`,
        metricValue: sample.toolOutputSharePct,
        thresholdValue: crit ? 60 : 45,
        suggestion: isZh
          ? '限制命令输出长度（使用 compact 模式、定向 grep、分段读文件），避免整段日志灌入上下文。'
          : 'Limit command output verbosity (compact checks, targeted searches, ranged reads) to avoid flooding context.',
        evidence: [
          {
            kind: 'session',
            id: sample.sessionId,
            label: sample.title,
            sessionId: sample.sessionId,
            runId: input.graph?.run.runId ?? null,
            nodeId: graphInfo?.nodeIdBySessionId.get(sample.sessionId) ?? null,
          },
        ],
      })
      break
    }
  }

  // 4. rework_errors
  const reworkRatio = dispatchCount >= 3 ? reworkTotal / dispatchCount : 0
  if (reworkTotal >= 2 || reworkRatio >= 0.3) {
    const crit = reworkTotal >= 4 || reworkRatio >= 0.5
    const thr = crit ? 4 : 2
    const reworkLanes = input.graph
      ? input.graph.timeline.lanes
          .filter((l) => l.isFollowUp || l.isRetry || l.reworkCount > 0)
          .slice(0, 3)
          .map((l): RetroEvidenceRef => ({
            kind: 'dispatch',
            id: l.nodeId,
            label: l.title,
            sessionId: null,
            runId: input.graph!.run.runId,
            nodeId: l.nodeId,
          }))
      : []
    pushFinding({
      id: 'rework_errors.rework',
      dimension: 'rework_errors',
      severity: crit ? 'critical' : 'warn',
      title: isZh ? '续派与重试次数偏高' : 'Elevated follow-up and retry count',
      detail: isZh
        ? `续派 followUp ${followUpCount} 次 + 重试 retry ${retryCount} 次（共 ${reworkTotal} 次，最大链深 ${maxChainDepth}，参考门槛 <${thr} 次）。`
        : `${followUpCount} follow-up(s) and ${retryCount} retry/retries (${reworkTotal} total events, max chain depth ${maxChainDepth}, threshold <${thr}).`,
      impactText: `${reworkTotal}x`,
      metricValue: reworkTotal,
      thresholdValue: thr,
      suggestion: isZh
        ? '前置验收标准与审查清单，检查高频追问或重试节点是否因需求模糊、工具失败或上下文截断导致。'
        : 'Clarify acceptance criteria upfront and inspect high-follow-up or retry nodes for unclear specs, tool failures, or context limits.',
      evidence: reworkLanes,
    })
  }

  const totalToolErrWarn = input.subjectType === 'scope' ? 15 : 5
  if (consecutiveToolErrorMax >= RETRO_THRESHOLDS.TOOL_ERROR_STREAK_WARN || toolErrorCount >= totalToolErrWarn) {
    const crit = consecutiveToolErrorMax >= RETRO_THRESHOLDS.TOOL_ERROR_STREAK_CRIT
    const errSessions = sessionEvals
      .filter((e) => e.toolErrorCount > 0 || e.consecutiveToolErrorMax >= 2)
      .sort((a, b) => b.consecutiveToolErrorMax - a.consecutiveToolErrorMax || b.toolErrorCount - a.toolErrorCount)
      .slice(0, 3)
      .map(topSessionRef)
    pushFinding({
      id: 'rework_errors.tool_error_loop',
      dimension: 'rework_errors',
      severity: crit ? 'critical' : 'warn',
      title: isZh ? '检测到工具报错或重试循环' : 'Tool errors or retry loop detected',
      detail: isZh
        ? `工具报错共 ${toolErrorCount} 次，最大连续失败 ${consecutiveToolErrorMax} 次（连续门槛 ≥${RETRO_THRESHOLDS.TOOL_ERROR_STREAK_WARN} 次）。`
        : `${toolErrorCount} tool error(s) recorded, max consecutive streak ${consecutiveToolErrorMax} (threshold ≥${RETRO_THRESHOLDS.TOOL_ERROR_STREAK_WARN}).`,
      impactText: `${toolErrorCount} err / ${consecutiveToolErrorMax} streak`,
      metricValue: consecutiveToolErrorMax >= RETRO_THRESHOLDS.TOOL_ERROR_STREAK_WARN ? consecutiveToolErrorMax : toolErrorCount,
      thresholdValue:
        consecutiveToolErrorMax >= RETRO_THRESHOLDS.TOOL_ERROR_STREAK_WARN
          ? (crit ? RETRO_THRESHOLDS.TOOL_ERROR_STREAK_CRIT : RETRO_THRESHOLDS.TOOL_ERROR_STREAK_WARN)
          : totalToolErrWarn,
      suggestion: isZh
        ? '遇到连续 2 次相同报错应停下定位根因或检查环境约束，避免盲目重试烧 Token。'
        : 'Pause and diagnose root causes after 2 consecutive tool failures instead of burning tokens on retries.',
      evidence: errSessions,
    })
  }

  if (errorSessionCount >= 1 || abortedCount >= 2) {
    const crit = errorSessionCount >= 2
    const errSessions = sessionEvals
      .filter((e) => e.isErrorStatus || e.abortedCount > 0)
      .sort((a, b) => b.abortedCount - a.abortedCount)
      .slice(0, 3)
      .map(topSessionRef)
    pushFinding({
      id: 'rework_errors.aborted_sessions',
      dimension: 'rework_errors',
      severity: crit ? 'critical' : 'warn',
      title: isZh ? '存在异常终止或报错会话' : 'Errored or aborted sessions found',
      detail: isZh
        ? `${errorSessionCount} 个会话处于异常状态，累计异常中止 ${abortedCount} 次。`
        : `${errorSessionCount} session(s) ended in error status with ${abortedCount} abort event(s).`,
      impactText: `${errorSessionCount} err / ${abortedCount} abort`,
      metricValue: Math.max(errorSessionCount, abortedCount),
      thresholdValue: 1,
      suggestion: isZh
        ? '检查异常会话最后一步请求/环境日志，区分超时、权限拒绝与策略中断。'
        : 'Inspect the last request/event in errored sessions to distinguish timeouts, permissions, and manual aborts.',
      evidence: errSessions,
    })
  }

  // 5. output_roi
  if (codeOutput.attribution !== 'unavailable' && totalTokens >= 150_000 && codeOutput.filesChanged === 0) {
    pushFinding({
      id: 'output_roi.zero_changes',
      dimension: 'output_roi',
      severity: 'warn',
      title: isZh ? '高消耗但未检测到代码改动' : 'High spend with zero detected code changes',
      detail: isZh
        ? `当前窗口消耗 ${formatTokensCompact(totalTokens)} Token，但关联 Git 范围内改动文件为 0（归因口径：${codeOutput.attribution}）。`
        : `Spent ${formatTokensCompact(totalTokens)} tokens with 0 changed files detected (attribution: ${codeOutput.attribution}).`,
      impactText: `${formatTokensCompact(totalTokens)} / 0 files`,
      metricValue: 0,
      thresholdValue: 1,
      suggestion: isZh
        ? '若属纯调研/审查任务可忽略；否则需检查是否发生空转、未提交到关联工作区或方案反复推翻。'
        : 'Expected for pure research/review tasks; otherwise check for churn, wrong workspace, or uncommitted work elsewhere.',
      evidence: [],
    })
  }

  if (codeOutput.costPer100LinesUsd !== null && codeOutput.costPer100LinesUsd >= 5 && totalChangedLines >= 20) {
    pushFinding({
      id: 'output_roi.cost_per_100_lines',
      dimension: 'output_roi',
      severity: 'warn',
      title: isZh ? '单位代码改动成本偏高' : 'High cost per 100 changed lines',
      detail: isZh
        ? `每 100 行变更估算成本 ${formatUsdCompact(codeOutput.costPer100LinesUsd)}（总变更 ${totalChangedLines} 行，参考门槛 $5.00）。`
        : `Estimated ${formatUsdCompact(codeOutput.costPer100LinesUsd)} per 100 changed lines across ${totalChangedLines} lines (threshold $5.00).`,
      impactText: `${formatUsdCompact(codeOutput.costPer100LinesUsd)} / 100L`,
      metricValue: codeOutput.costPer100LinesUsd,
      thresholdValue: 5,
      suggestion: isZh
        ? '结合返工、缓存命中与上下文体积排查浪费点；小改动慎用重型多轮编排。'
        : 'Check rework, cache misses, and context size; avoid heavy multi-round orchestration for small edits.',
      evidence: [],
    })
  }

  const srcCat = codeOutput.changeBreakdown.find((c) => c.key === 'source')
  const testCat = codeOutput.changeBreakdown.find((c) => c.key === 'test')
  if (srcCat && srcCat.lines >= 150 && (!testCat || testCat.lines === 0)) {
    pushFinding({
      id: 'output_roi.no_test_changes',
      dimension: 'output_roi',
      severity: 'info',
      title: isZh ? '较大源码改动缺少测试变更' : 'Large source change without test updates',
      detail: isZh
        ? `源码变更 ${srcCat.lines} 行（${srcCat.files} 个文件），但未检测到测试文件改动。`
        : `${srcCat.lines} source lines changed across ${srcCat.files} file(s) with no test file changes detected.`,
      impactText: `${srcCat.lines}L src / 0L test`,
      metricValue: 0,
      thresholdValue: 1,
      suggestion: isZh
        ? '确认是否有覆盖现有行为的测试，或补齐最小定向验证以防止后续返修。'
        : 'Verify existing test coverage or add focused regression checks to prevent follow-up rework.',
      evidence: [],
    })
  }

  const eventGraph = input.graph?.eventGraph ?? null
  if (eventGraph) {
    const hasId = (id: string) => findings.some((f) => f.id === id)
    const pushMirroredFinding = (params: {
      id: string
      dimension: RetroFindingDimension
      nodes: typeof eventGraph.nodes
      matchFlag: (n: (typeof eventGraph.nodes)[number], fl: (typeof eventGraph.nodes)[number]['suspiciousFlags'][number]) => boolean
      title: string
      thresholdValue: number
      suggestion: string
    }) => {
      if (params.nodes.length === 0 || hasId(params.id)) return
      let topFlag: (typeof eventGraph.nodes)[number]['suspiciousFlags'][number] | null = null
      for (const n of params.nodes) {
        const hit = n.suspiciousFlags.find((fl) => params.matchFlag(n, fl))
        if (hit) {
          topFlag = hit
          break
        }
      }
      if (!topFlag) return
      pushFinding({
        id: params.id,
        dimension: params.dimension,
        severity: topFlag.severity,
        title: params.title,
        detail: `${topFlag.reason} (${topFlag.observed}, ${topFlag.threshold}).`,
        impactText: topFlag.observed,
        metricValue: null,
        thresholdValue: params.thresholdValue,
        suggestion: params.suggestion,
        evidence: params.nodes.slice(0, 3).map((n) => ({
          kind: 'dispatch',
          id: n.linkedNodeId ?? n.id,
          label: n.title,
          sessionId: null,
          runId: eventGraph.subjectId,
          nodeId: n.linkedNodeId ?? n.id,
        })),
      })
    }

    const isPingPong = (
      _n: (typeof eventGraph.nodes)[number],
      fl: (typeof eventGraph.nodes)[number]['suspiciousFlags'][number]
    ) => fl.ruleId === 'rework_errors.ping_pong_loop'
    pushMirroredFinding({
      id: 'rework_errors.ping_pong_loop',
      dimension: 'rework_errors',
      nodes: eventGraph.nodes.filter((n) => n.suspiciousFlags.some((fl) => isPingPong(n, fl))),
      matchFlag: isPingPong,
      title: isZh ? '检测到跨 Agent 返修乒乓循环' : 'Cross-agent rework ping-pong loop detected',
      thresholdValue: RETRO_THRESHOLDS.PING_PONG_LOOP_WARN_ROUNDS,
      suggestion: isZh
        ? '收敛验收边界后再派工返修，避免多轮往返重复消耗。'
        : 'Clarify acceptance criteria before re-dispatching to avoid multi-round rework ping-pong.',
    })

    const isPiCacheCliff = (
      n: (typeof eventGraph.nodes)[number],
      fl: (typeof eventGraph.nodes)[number]['suspiciousFlags'][number]
    ) => n.provider === 'pi' && fl.ruleId === 'context_health.compaction_or_cache_cliff' && fl.observed.includes('pp')
    pushMirroredFinding({
      id: 'context_health.cache_cliff',
      dimension: 'context_health',
      nodes: eventGraph.nodes.filter((n) => n.suspiciousFlags.some((fl) => isPiCacheCliff(n, fl))),
      matchFlag: isPiCacheCliff,
      title: isZh ? 'Pi 模型切换导致缓存命中率骤降' : 'Prompt cache cliff after Pi model switch',
      thresholdValue: RETRO_THRESHOLDS.CACHE_CLIFF_DROP_PCT,
      suggestion: isZh
        ? '长会话内尽量避免频繁切换模型/供应商以保住前缀缓存。'
        : 'Avoid switching models or providers mid-session to preserve prompt cache reuse.',
    })

    const isWaitOrPreflight = (
      n: (typeof eventGraph.nodes)[number],
      fl: (typeof eventGraph.nodes)[number]['suspiciousFlags'][number]
    ) =>
      fl.ruleId === 'time_parallelism.wait_or_preflight_block' &&
      ((n.kind === 'wait_gap' && n.action === 'unanswered_question') || n.action === 'failed_preflight')
    pushMirroredFinding({
      id: 'time_parallelism.wait_or_preflight_block',
      dimension: 'time_parallelism',
      nodes: eventGraph.nodes.filter((n) => n.suspiciousFlags.some((fl) => isWaitOrPreflight(n, fl))),
      matchFlag: isWaitOrPreflight,
      title: isZh ? '存在未答提问阻塞或启动前失败' : 'Unanswered inbox question or preflight failure',
      thresholdValue: RETRO_THRESHOLDS.GATE_OR_INBOX_WAIT_MS / 1000,
      suggestion: isZh
        ? '及时答复挂起提问并检查 failed_preflight 派工的启动环境与 preamble 投递。'
        : 'Respond promptly to pending questions and inspect preflight failures before re-dispatching.',
    })
  }

  findings.sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      DIM_ORDER[a.dimension] - DIM_ORDER[b.dimension]
  )

  const resolvedLinkUnit: 'session' | 'dispatch' =
    input.linkUnit ?? (input.subjectType === 'run' && input.graph ? 'dispatch' : 'session')
  const resolvedCoordLink = input.coordinatorLink ?? input.graph?.run.coordinatorLink
  const resolvedCoordLinks = input.coordinatorLinks ?? input.graph?.run.coordinatorLinks
  const resolvedAllocBasis = input.allocationBasis ?? input.allocation?.basis

  const subject: RetroSubjectDto = {
    type: input.subjectType,
    id: input.subjectId,
    label: input.subjectLabel,
    subtitle: input.subjectSubtitle ?? null,
    startedAt: minStart,
    endedAt: maxEnd,
    scope: input.scope ?? null,
    dateRange: input.dateRange ?? null,
    workspacePaths: [...wsSet],
    linkCounts: {
      exact: linkCounts.exact,
      inferred: linkCounts.inferred,
      unlinked: linkCounts.unlinked,
      ...(linkCounts.failedPreflight ? { failedPreflight: linkCounts.failedPreflight } : {}),
    },
    linkUnit: resolvedLinkUnit,
    ...(input.linkCoverage ? { linkCoverage: input.linkCoverage } : {}),
    ...(resolvedAllocBasis ? { allocationBasis: resolvedAllocBasis } : {}),
    ...(resolvedCoordLink ? { coordinatorLink: resolvedCoordLink } : {}),
    ...(resolvedCoordLinks && resolvedCoordLinks.length > 0 ? { coordinatorLinks: resolvedCoordLinks } : {}),
    confidenceNote,
  }

  const report: RetroReportDto = {
    generatedAt: nowMs,
    locale,
    detail,
    subject,
    facts,
    findings,
    availableDimensions,
    breakdowns,
    codeOutput,
    contextSamples,
    ...(eventGraph ? { eventGraphSummary: summarizeEventGraph(eventGraph) } : {}),
    warnings: [...(input.warnings ?? [])],
  }

  if (input.includeMarkdown) {
    report.markdown = renderRetroMarkdown(report, {
      detail,
      includeAgentPrompt: Boolean(input.includeAgentPrompt),
      locale,
    })
  }

  return report
}
