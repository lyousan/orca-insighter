/**
 * Three-layer orchestration join engine & graph builder (Phase 2).
 *
 * Linking priority per Dispatch:
 *   1. exact (`hook_prompt`): Layer 1 `agent.prompt.before` + `agent.status.changed`.
 *   2. exact (`agy_sha256`):  Phase 0 discovery `sha256(assignee_orca_session_id).slice(0, 32)`.
 *   3. exact (`env_or_meta`): Direct `assignee_orca_session_id === session.sessionId`.
 *   4. inferred (`heuristic`): Workspace + provider (when known) + time window overlap.
 *   5. unlinked (`none`).
 *
 * Ensures zero `undefined` own keys on every DTO returned to Orca IPC.
 */
import crypto from 'node:crypto'
import { buildEventGraph } from './event-graph'
import { buildRoleBoard } from './role-board'
import { sanitizeSingleLine } from './retro-signals'
import { deriveTurnsFromRequests, normalizeWorktreePath, resolveSessionStatus, STEP_DELTA_CAP_MS, type PricingEvalContext } from './metrics'
import { getBuiltinPricingIndex, matchModelPricing, type PricingMatchResult } from './pricing'
import type {
  AgentProvider,
  DispatchNode,
  LinkConfidence,
  ParsedSessionFile,
  RelationEdge,
  SemanticMeta,
  TurnTimingRecord,
} from './model'
import { normalizeSemanticRole, resolveSemanticMeta } from './semantic-meta'
import {
  LLM_STEP_CAP_MS,
  mergeIntervals,
  subtractIntervals,
  sumIntervalsMs,
  type TimeInterval,
} from './time-utils'
import type {
  CoordinatorLinkDto,
  FailureSummaryDto,
  GateDto,
  IdentityLinkStatus,
  LinkEvidenceDto,
  NodeLiveState,
  PricingCoverageStatus,
  RunFlowEventDto,
  RunGraphResponse,
  RunSource,
  RunSummary,
  TimelineLane,
  TimelineSegment,
  TreeNodeDto,
  UsageAttributionDto,
  WaitBreakdownDto,
} from '../protocol'
import type { RawDispatchDetail, RawRun, RawWorker, RawWorkerDetail, RunSnapshot } from '../worker/collectors/orca-cli'
import { formatFriendlyAction } from '../worker/collectors/parsers/invocations'
import { mergeSessionEventLists } from '../worker/collectors/parsers/session-events'
import { parseTimestampMs } from '../worker/collectors/parsers/jsonl-stream'
import { normalizePiParentSessionId } from '../worker/collectors/parsers/pi'
import type { RuntimeBindingsSnapshot, StatusInterval } from '../worker/store/runtime-tracker'

const WINDOW_PAD_MS = 300_000 // ±5 min overlap slack for heuristic matching
const HEURISTIC_CONFLICT_DELTA_MS = 15_000 // Concurrent candidates starting within 15s are flagged ambiguous
const MAX_SEGMENTS_PER_LANE = 40
const SAME_KIND_TOUCH_MERGE_MS = 2_000
const MAX_RUN_FLOW_EVENTS = 40
const LIVE_WORKING_OPEN_TURN_WINDOW_MS = 120_000
const LIVE_STATUS_FRESH_MS = 300_000
const LIVE_PARKED_WINDOW_MS = 24 * 3_600_000
const ACTIVE_HANDOFF_RECENCY_MS = 90_000
export const SESSION_RUN_PREFIX = 'session:'

export function isSessionRunId(runId: string): boolean {
  return runId.startsWith(SESSION_RUN_PREFIX) && runId.length > SESSION_RUN_PREFIX.length
}

export function extractSessionIdFromRunId(runId: string): string | null {
  return isSessionRunId(runId) ? runId.slice(SESSION_RUN_PREFIX.length) : null
}

export function getGraphCoordinatorLinks(run: RunGraphResponse['run']): CoordinatorLinkDto[] {
  if (run.coordinatorLinks && run.coordinatorLinks.length > 0) return run.coordinatorLinks
  if (run.coordinatorLink?.sessionId) return [run.coordinatorLink]
  return []
}

export function parseSpecMeta(spec: string | null | undefined, title: string | null | undefined, nativeRole?: string | null): SemanticMeta | null {
  return resolveSemanticMeta({ spec, title, nativeRole })
}

function parseRunObjectiveMeta(objective: string | null | undefined): SemanticMeta | null {
  const meta = parseSpecMeta(null, objective)
  if (meta && meta.source === 'title_fallback' && meta.role) {
    const { role: _ignored, ...rest } = meta
    return Object.keys(rest).length > 1 ? rest : null
  }
  return meta
}

export function parseDepsField(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((x): x is string => typeof x === 'string' && x.length > 0)
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === 'string' && x.length > 0)
    } catch {
      return []
    }
  }
  return []
}

function extractSessionWatermark(file: ParsedSessionFile | null | undefined): {
  currentContextUsed: number | null
  peakContextUsed: number | null
  contextWindow: number | null
  usedPct: number | null
  compactionCount: number
  consecutiveToolErrorMax: number
} | null {
  if (!file) return null
  let currentContextUsed: number | null = null
  let maxReqCtx: number | null = null
  for (let i = file.requests.length - 1; i >= 0; i--) {
    const ctx = file.requests[i].contextUsed
    if (typeof ctx === 'number' && ctx > 0) {
      if (currentContextUsed === null) currentContextUsed = ctx
      if (maxReqCtx === null || ctx > maxReqCtx) maxReqCtx = ctx
    }
  }
  const peakContextUsed = file.session.peakContextUsed ?? maxReqCtx
  const contextWindow = file.session.contextWindow ?? null
  const usedPct =
    currentContextUsed !== null && contextWindow !== null && contextWindow > 0
      ? Math.min(100, Math.round((currentContextUsed / contextWindow) * 1000) / 10)
      : null
  return {
    currentContextUsed,
    peakContextUsed,
    contextWindow,
    usedPct,
    compactionCount: file.session.signals?.compactionCount ?? 0,
    consecutiveToolErrorMax: file.session.signals?.consecutiveToolErrorMax ?? 0,
  }
}

function normalizeProvider(raw: string | null | undefined): AgentProvider | null {
  if (!raw) return null
  const lower = raw.toLowerCase()
  if (lower === 'codex') return 'codex'
  if (lower === 'pi') return 'pi'
  if (lower === 'agy' || lower === 'antigravity') return 'agy'
  return null
}

function workspacePathFromProjection(wsId: string | null | undefined): string | null {
  if (!wsId) return null
  const parts = wsId.split('::')
  return normalizeWorktreePath(parts[parts.length - 1])
}

function shortWorkspaceLabel(p: string | null): string {
  if (!p) return '未知工作区'
  const parts = p.split('/').filter(Boolean)
  return parts.length <= 2 ? p : `${parts[parts.length - 2]}/${parts[parts.length - 1]}`
}

function sha256Prefix32(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, 32)
}

function friendlyProviderLabel(p: AgentProvider | undefined): string {
  if (p === 'codex') return 'Codex'
  if (p === 'agy') return 'Agy'
  if (p === 'pi') return 'Pi'
  return 'Agent'
}

function formatSubagentTitle(f: ParsedSessionFile): string {
  const title = f.session.title?.trim()
  if (title) return title
  return `子代理 · ${friendlyProviderLabel(f.provider)} (${f.session.sessionId.slice(0, 6)})`
}

function formatSessionRootTitle(f: ParsedSessionFile): string {
  const title = f.session.title?.trim()
  if (title) return title
  return `${friendlyProviderLabel(f.provider)} · ${f.session.sessionId.slice(0, 8)}`
}

interface LaneOwnData {
  segments: TimelineSegment[]
  agent: string
  worktree: string
  startedAt: number | null
  endedAt: number | null
  wallMs: number
  activeMs: number
  waitMs: number
  idleMs: number
  rawSpanMs: number
  tokens: number
}

interface NodeIntervals {
  active: TimeInterval[]
  wait: TimeInterval[]
}

function summarizeIntervals(
  activeInput: readonly TimeInterval[],
  waitInput: readonly TimeInterval[],
  startedAt: number | null,
  endedAt: number | null
): {
  active: TimeInterval[]
  wait: TimeInterval[]
  busy: TimeInterval[]
  activeMs: number
  waitMs: number
  wallMs: number
  rawSpanMs: number
  idleMs: number
} {
  const active = mergeIntervals(activeInput)
  const wait = subtractIntervals(mergeIntervals(waitInput), active)
  const busy = mergeIntervals([...active, ...wait])
  const activeMs = Math.round(sumIntervalsMs(active))
  const waitMs = Math.round(sumIntervalsMs(wait))
  const wallMs = activeMs + waitMs
  const rawSpanMs =
    startedAt !== null && endedAt !== null ? Math.max(0, Math.round(endedAt - startedAt)) : wallMs
  const idleMs = Math.max(0, rawSpanMs - wallMs)
  return { active, wait, busy, activeMs, waitMs, wallMs, rawSpanMs, idleMs }
}

function intervalsToTimelineSegments(
  active: readonly TimeInterval[],
  wait: readonly TimeInterval[]
): TimelineSegment[] {
  const raw: TimelineSegment[] = []
  for (const iv of active) {
    if (iv.endMs > iv.startMs) raw.push({ kind: 'active', startMs: iv.startMs, endMs: iv.endMs })
  }
  for (const iv of wait) {
    if (iv.endMs > iv.startMs) raw.push({ kind: 'wait', startMs: iv.startMs, endMs: iv.endMs })
  }
  if (raw.length === 0) return []
  raw.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
  const merged: TimelineSegment[] = []
  for (const seg of raw) {
    const prev = merged[merged.length - 1]
    if (prev && prev.kind === seg.kind && seg.startMs <= prev.endMs + SAME_KIND_TOUCH_MERGE_MS) {
      prev.endMs = Math.max(prev.endMs, seg.endMs)
    } else {
      merged.push({ kind: seg.kind, startMs: seg.startMs, endMs: Math.max(seg.startMs + 500, seg.endMs) })
    }
  }
  return capSegments(merged)
}

function parseConfidenceFilter(
  confidenceFilter: LinkConfidence | 'all' | readonly LinkConfidence[]
): Set<LinkConfidence> | null {
  if (Array.isArray(confidenceFilter)) {
    return confidenceFilter.length > 0 ? new Set(confidenceFilter) : null
  }
  return confidenceFilter === 'all' ? null : new Set([confidenceFilter])
}

function buildSessionSegments(
  file: ParsedSessionFile,
  m: SessionMetrics,
  bindings: RuntimeBindingsSnapshot,
  nowMs: number,
  fallbackEnd: number | null
): TimelineSegment[] {
  const rawRt = resolveUsableRuntimeSegments(
    bindings.intervalsBySession.get(file.session.sessionId),
    fallbackEnd ?? m.endedAt ?? nowMs,
    m.startedAt
  )
  return rawRt.length > 0 ? capSegments(rawRt) : m.segments
}

function buildSubagentSubtree(
  parentSessionId: string,
  parentNodeId: string,
  visited: Set<string>,
  depth: number,
  ctx: {
    lookup: SessionLookup
    bindings: RuntimeBindingsSnapshot
    nowMs: number
    getMetrics: (f: ParsedSessionFile) => SessionMetrics
    edges: RelationEdge[]
    laneOwnData: Map<string, LaneOwnData>
    nodeIntervals: Map<string, NodeIntervals>
    attributedSessionIds?: Set<string>
    primaryNodeBySessionId?: ReadonlyMap<string, string>
    onSubagent: () => void
  }
): TreeNodeDto[] {
  if (depth > 6) return []
  const children = ctx.lookup.childrenByParentId.get(parentSessionId) ?? []
  const nodes: TreeNodeDto[] = []
  for (const rawChild of children) {
    const sid = rawChild.session.sessionId
    if (visited.has(sid) || ctx.attributedSessionIds?.has(sid) || ctx.primaryNodeBySessionId?.has(sid)) continue
    const f = ctx.lookup.bySessionId.get(sid) ?? rawChild
    visited.add(sid)
    ctx.attributedSessionIds?.add(sid)
    ctx.onSubagent()
    const m = ctx.getMetrics(f)
    const nodeId = `sub:${f.provider}:${f.session.sessionId}`
    const wsNorm = normalizeWorktreePath(f.session.cwd)
    const ownSegs = buildSessionSegments(f, m, ctx.bindings, ctx.nowMs, m.endedAt)
    ctx.laneOwnData.set(nodeId, {
      segments: ownSegs,
      agent: f.provider.toUpperCase(),
      worktree: shortWorkspaceLabel(wsNorm),
      startedAt: m.startedAt,
      endedAt: m.endedAt,
      wallMs: m.wallMs,
      activeMs: m.activeMs,
      waitMs: m.waitMs,
      idleMs: m.idleMs,
      rawSpanMs: m.rawSpanMs,
      tokens: m.tokens,
    })
    ctx.edges.push({ from: parentNodeId, to: nodeId, type: 'subagent', confidence: 'exact' })
    const nested = buildSubagentSubtree(f.session.sessionId, nodeId, visited, depth + 1, ctx)
    const totalTokens = m.tokens + nested.reduce((a, c) => a + c.tokens, 0)
    const totalReqs = m.requestCount + nested.reduce((a, c) => a + c.requestCount, 0)
    const starts = nested.map((c) => c.startedAt).filter((x): x is number => x !== null)
    const ends = nested.map((c) => c.endedAt).filter((x): x is number => x !== null)
    const startedAt =
      m.startedAt !== null
        ? starts.length > 0
          ? Math.min(m.startedAt, ...starts)
          : m.startedAt
        : starts.length > 0
          ? Math.min(...starts)
          : null
    const endedAt =
      m.endedAt !== null
        ? ends.length > 0
          ? Math.max(m.endedAt, ...ends)
          : m.endedAt
        : ends.length > 0
          ? Math.max(...ends)
          : null
    const combinedActive: TimeInterval[] = [...m.activeIntervals]
    const combinedWait: TimeInterval[] = [...m.waitIntervals]
    for (const ch of nested) {
      const chIv = ctx.nodeIntervals.get(ch.id)
      if (chIv) {
        combinedActive.push(...chIv.active)
        combinedWait.push(...chIv.wait)
      }
    }
    const timing = summarizeIntervals(combinedActive, combinedWait, startedAt, endedAt)
    ctx.nodeIntervals.set(nodeId, { active: timing.active, wait: timing.wait })
    const node: TreeNodeDto = {
      id: nodeId,
      parentId: parentNodeId,
      kind: 'subagent',
      title: formatSubagentTitle(f),
      status: resolveSessionStatus(f, ctx.bindings.latestStatusBySession.get(f.session.sessionId), ctx.nowMs),
      provider: f.provider,
      confidence: 'exact',
      linkSource: 'env_or_meta',
      reworkCount: 0,
      isFollowUp: false,
      isRetry: false,
      followUpOf: null,
      retryOf: null,
      deps: [],
      startedAt,
      endedAt,
      wallMs: timing.wallMs,
      activeMs: timing.activeMs,
      waitMs: timing.waitMs,
      idleMs: timing.idleMs,
      rawSpanMs: timing.rawSpanMs,
      tokens: totalTokens,
      requestCount: totalReqs,
      sessionId: f.session.sessionId,
      workspacePath: wsNorm,
      waitingOnHuman: null,
      children: nested,
    }
    if (m.primaryModel) node.model = m.primaryModel
    const parentFile = ctx.lookup.bySessionId.get(parentSessionId)
    const subNativeRole = f.session.agentRole ?? parentFile?.session.subagentRoles?.[f.session.sessionId] ?? null
    const subMeta = resolveSemanticMeta({ title: node.title, nativeRole: subNativeRole })
    if (subMeta) node.meta = subMeta
    nodes.push(node)
  }
  return nodes
}

function collectTimelineLanes(
  filteredTree: TreeNodeDto,
  laneOwnData: ReadonlyMap<string, LaneOwnData>,
  resolveTitle: (node: TreeNodeDto) => string,
  fallbackStartMs: number
): { minMs: number; maxMs: number; lanes: TimelineLane[] } {
  const lanes: TimelineLane[] = []
  let minMs = Infinity
  let maxMs = -Infinity

  function walk(node: TreeNodeDto, enclosingLaneId: string | null, subDepth: number): void {
    const shouldEmit =
      (node.kind === 'run' && (node.children.length > 0 || Boolean(node.sessionId) || node.startedAt !== null)) ||
      node.kind === 'dispatch' ||
      node.kind === 'subagent' ||
      (node.kind === 'task' && node.children.length === 0)

    let nextEnclosing = enclosingLaneId
    let nextSubDepth = subDepth

    if (shouldEmit) {
      const own = laneOwnData.get(node.id)
      const startedAt = own ? own.startedAt : node.startedAt
      const endedAt = own ? own.endedAt : node.endedAt
      const wallMs = own ? own.wallMs : node.wallMs
      const activeMs = own ? own.activeMs : node.activeMs
      const waitMs = own ? own.waitMs : node.waitMs
      const idleMs = own ? own.idleMs : (node.idleMs ?? 0)
      const rawSpanMs = own ? own.rawSpanMs : (node.rawSpanMs ?? wallMs)
      const tokens = own ? own.tokens : node.tokens
      const segs = own ? own.segments : []
      const agent = own?.agent ?? (node.provider ? node.provider.toUpperCase() : 'TASK')
      const worktree = own?.worktree ?? shortWorkspaceLabel(node.workspacePath)

      for (const s of segs) {
        if (s.startMs < minMs) minMs = s.startMs
        if (s.endMs > maxMs) maxMs = s.endMs
      }
      if (startedAt !== null && startedAt < minMs) minMs = startedAt
      if (endedAt !== null && endedAt > maxMs) maxMs = endedAt

      const depth = node.kind === 'subagent' ? Math.max(1, subDepth) : 0
      const lane: TimelineLane = {
        nodeId: node.id,
        parentId: node.parentId,
        kind: node.kind,
        title: resolveTitle(node),
        groupAgent: agent,
        groupWorktree: worktree,
        status: node.status,
        confidence: node.confidence,
        reworkCount: node.reworkCount,
        isFollowUp: node.isFollowUp,
        isRetry: node.isRetry,
        startedAt,
        endedAt,
        wallMs,
        activeMs,
        waitMs,
        idleMs,
        rawSpanMs,
        tokens,
        segments: segs,
        deps: node.deps,
        followUpOf: node.followUpOf,
        retryOf: node.retryOf,
        depth,
        parentLaneId: node.kind === 'subagent' ? enclosingLaneId : null,
      }
      if (node.provider) lane.provider = node.provider
      if (node.model) lane.model = node.model
      if (node.meta) lane.meta = node.meta
      if (typeof node.chainDepth === 'number') lane.chainDepth = node.chainDepth
      if (node.usageAttribution) lane.usageAttribution = node.usageAttribution
      lanes.push(lane)

      nextEnclosing = node.id
      nextSubDepth = node.kind === 'subagent' ? depth + 1 : 1
    }

    for (const ch of node.children) walk(ch, nextEnclosing, nextSubDepth)
  }

  walk(filteredTree, null, 0)
  lanes.sort((a, b) => {
    if (a.kind === 'run' && b.kind !== 'run') return -1
    if (b.kind === 'run' && a.kind !== 'run') return 1
    return (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity)
  })

  if (!Number.isFinite(minMs) || !Number.isFinite(maxMs) || maxMs <= minMs) {
    minMs = fallbackStartMs
    maxMs = fallbackStartMs + 60_000
  }
  return { minMs, maxMs, lanes }
}

interface SessionMetrics {
  tokens: number
  requestCount: number
  activeMs: number
  wallMs: number
  waitMs: number
  idleMs: number
  rawSpanMs: number
  startedAt: number | null
  endedAt: number | null
  primaryModel: string | null
  activeIntervals: TimeInterval[]
  waitIntervals: TimeInterval[]
  segments: TimelineSegment[]
}

function allocateTurnIntervals(
  turn: TurnTimingRecord,
  reqActive: readonly TimeInterval[]
): NodeIntervals {
  const tStart = turn.startedAt
  const tEnd = turn.endedAt
  if (!Number.isFinite(tStart) || !Number.isFinite(tEnd)) return { active: [], wait: [] }
  if (tEnd <= tStart) {
    const activeDur = Math.max(0, turn.llmMs) + Math.max(0, turn.toolMs)
    return activeDur > 0
      ? { active: [{ startMs: tStart, endMs: tStart + activeDur }], wait: [] }
      : { active: [], wait: [] }
  }

  // Extract clamped & merged human-gate intervals (e.g. AGY ask_question waits)
  // so they are excluded from both active work and worker in-turn wait.
  const clampedHumanGate: TimeInterval[] = []
  if (turn.humanGateIntervals && turn.humanGateIntervals.length > 0) {
    for (const iv of turn.humanGateIntervals) {
      if (!Number.isFinite(iv.startMs) || !Number.isFinite(iv.endMs)) continue
      if (iv.endMs <= tStart || iv.startMs >= tEnd) continue
      const s = Math.max(tStart, iv.startMs)
      const e = Math.min(tEnd, iv.endMs)
      if (e > s) clampedHumanGate.push({ startMs: s, endMs: e })
    }
  }
  const humanGateIvs = mergeIntervals(clampedHumanGate)
  const nonGateBase =
    humanGateIvs.length > 0
      ? subtractIntervals([{ startMs: tStart, endMs: tEnd }], humanGateIvs)
      : [{ startMs: tStart, endMs: tEnd }]
  const residualHumanGateMs = Math.max(0, Math.max(0, turn.humanGateMs ?? 0) - sumIntervalsMs(humanGateIvs))

  // When a turn has explicit LLM/tool work and zero in-turn wait, the entire non-gate turn span is active work.
  if ((turn.llmMs > 0 || turn.toolMs > 0) && turn.inTurnWaitMs <= 0 && residualHumanGateMs <= 0) {
    return { active: nonGateBase, wait: [] }
  }

  const clampedReq: TimeInterval[] = []
  for (const iv of reqActive) {
    if (iv.endMs <= tStart || iv.startMs >= tEnd) continue
    const s = Math.max(tStart, iv.startMs)
    const e = Math.min(tEnd, iv.endMs)
    if (e > s) clampedReq.push({ startMs: s, endMs: e })
  }

  const activeList: TimeInterval[] =
    humanGateIvs.length > 0
      ? subtractIntervals(mergeIntervals(clampedReq), humanGateIvs)
      : mergeIntervals(clampedReq)
  const reportedActiveTarget = Math.max(0, turn.llmMs) + Math.max(0, turn.toolMs)
  if (activeList.length === 0 && reportedActiveTarget > 0) {
    let rem = reportedActiveTarget
    for (const seg of nonGateBase) {
      if (rem <= 0) break
      const take = Math.min(seg.endMs - seg.startMs, rem)
      if (take > 0) {
        activeList.push({ startMs: seg.startMs, endMs: seg.startMs + take })
        rem -= take
      }
    }
  }

  const gaps = subtractIntervals(nonGateBase, activeList)
  const waitList: TimeInterval[] = []

  // Allocate reported LLM/tool execution budget across intra-turn gaps so active work isn't miscounted as wait.
  let extraActiveBudget = Math.max(0, reportedActiveTarget - sumIntervalsMs(activeList))
  let skipGateBudget = residualHumanGateMs
  for (const gap of gaps) {
    let curStart = gap.startMs
    const curEnd = gap.endMs
    if (extraActiveBudget > 0 && curEnd > curStart) {
      const take = Math.min(curEnd - curStart, extraActiveBudget)
      activeList.push({ startMs: curStart, endMs: curStart + take })
      curStart += take
      extraActiveBudget -= take
    }
    if (skipGateBudget > 0 && curEnd > curStart) {
      const skip = Math.min(curEnd - curStart, skipGateBudget)
      curStart += skip
      skipGateBudget -= skip
    }
    if (curEnd > curStart) {
      waitList.push({ startMs: curStart, endMs: curEnd })
    }
  }

  const mergedActive = mergeIntervals(activeList)
  const mergedWait = subtractIntervals(mergeIntervals(waitList), mergedActive)
  return { active: mergedActive, wait: mergedWait }
}

function computeSessionMetrics(file: ParsedSessionFile): SessionMetrics {
  let tokens = 0
  let startedAt = file.session.startedAt
  let endedAt = file.session.endedAt
  const modelCounts = new Map<string, number>()
  const reqActiveIntervals: TimeInterval[] = []

  const sortedReqs = [...file.requests].sort((a, b) => a.timestamp - b.timestamp)
  for (const r of sortedReqs) {
    tokens += r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens + r.outputTokens
    if (r.model) modelCounts.set(r.model, (modelCounts.get(r.model) ?? 0) + 1)
    const dur =
      typeof r.durationMs === 'number' && r.durationMs > 0
        ? r.durationKind === 'step_delta'
          ? Math.min(r.durationMs, STEP_DELTA_CAP_MS)
          : Math.min(r.durationMs, LLM_STEP_CAP_MS)
        : 1000
    const segStart = Math.max(0, r.timestamp - dur)
    const segEnd = Math.max(segStart + 500, r.timestamp)
    reqActiveIntervals.push({ startMs: segStart, endMs: segEnd })
    if (startedAt === null || segStart < startedAt) startedAt = segStart
    if (endedAt === null || segEnd > endedAt) endedAt = segEnd
  }

  let primaryModel: string | null = file.session.models[0] ?? null
  let bestModelCount = 0
  for (const [m, cnt] of modelCounts.entries()) {
    if (cnt > bestModelCount) {
      bestModelCount = cnt
      primaryModel = m
    }
  }

  const turns = file.turns && file.turns.length > 0 ? file.turns : deriveTurnsFromRequests(sortedReqs)
  const allActive: TimeInterval[] = []
  const allWait: TimeInterval[] = []
  for (const t of turns) {
    if (startedAt === null || t.startedAt < startedAt) startedAt = t.startedAt
    if (endedAt === null || t.endedAt > endedAt) endedAt = t.endedAt
    const alloc = allocateTurnIntervals(t, reqActiveIntervals)
    allActive.push(...alloc.active)
    allWait.push(...alloc.wait)
  }

  const timing = summarizeIntervals(allActive, allWait, startedAt, endedAt)
  return {
    tokens,
    requestCount: sortedReqs.length,
    activeMs: timing.activeMs,
    wallMs: timing.wallMs,
    waitMs: timing.waitMs,
    idleMs: timing.idleMs,
    rawSpanMs: timing.rawSpanMs,
    startedAt,
    endedAt,
    primaryModel,
    activeIntervals: timing.active,
    waitIntervals: timing.wait,
    segments: intervalsToTimelineSegments(timing.active, timing.wait),
  }
}

function capSegments(segs: TimelineSegment[]): TimelineSegment[] {
  if (segs.length <= MAX_SEGMENTS_PER_LANE) return segs
  // Preserve start/end envelope while merging closest adjacent pairs
  const out = segs.map((s) => ({ ...s }))
  while (out.length > MAX_SEGMENTS_PER_LANE) {
    let bestIdx = 0
    let bestSpan = Infinity
    for (let i = 0; i < out.length - 1; i++) {
      const span = out[i + 1].endMs - out[i].startMs
      if (span < bestSpan) {
        bestSpan = span
        bestIdx = i
      }
    }
    const a = out[bestIdx]
    const b = out[bestIdx + 1]
    out.splice(bestIdx, 2, {
      kind: a.endMs - a.startMs >= b.endMs - b.startMs ? a.kind : b.kind,
      startMs: a.startMs,
      endMs: b.endMs,
    })
  }
  return out
}

function expandRuntimeIntervals(
  intervals: readonly StatusInterval[],
  fallbackEnd: number
): TimelineSegment[] {
  return intervals
    .map((iv) => ({
      kind: iv.kind,
      startMs: iv.startMs,
      endMs: Math.max(iv.startMs + 500, iv.endMs ?? fallbackEnd),
    }))
    .filter((s) => s.endMs > s.startMs)
}

function resolveUsableRuntimeSegments(
  rtIntervals: readonly StatusInterval[] | undefined,
  fallbackEnd: number,
  refStart: number | null
): TimelineSegment[] {
  if (!rtIntervals || rtIntervals.length === 0) return []
  const raw = expandRuntimeIntervals(rtIntervals, fallbackEnd)
  if (raw.length === 0) return []
  // Guard against synthetic/epoch-offset runtime timestamps far outside the session's real bounds
  if (refStart !== null && Math.abs(raw[0].startMs - refStart) > 86_400_000) return []
  return raw
}

function buildReworkChainMap(
  links: Map<string, { followUpOf: string | null; retryOf: string | null }>
): Map<string, number> {
  const counts = new Map<string, number>()
  for (const id of links.keys()) {
    let hops = 0
    let cur: string | null = id
    const seen = new Set<string>()
    while (cur && !seen.has(cur) && hops < 20) {
      seen.add(cur)
      const entry = links.get(cur)
      const prev = entry?.followUpOf ?? entry?.retryOf ?? null
      if (!prev) break
      hops++
      cur = prev
    }
    counts.set(id, hops)
  }
  return counts
}

function rootChainId(
  id: string,
  links: Map<string, { followUpOf: string | null; retryOf: string | null }>
): string {
  let cur = id
  const seen = new Set<string>()
  while (!seen.has(cur)) {
    seen.add(cur)
    const prev = links.get(cur)?.followUpOf ?? links.get(cur)?.retryOf ?? null
    if (!prev || !links.has(prev)) break
    cur = prev
  }
  return cur
}

function confidenceRank(c: LinkConfidence): number {
  if (c === 'exact') return 3
  if (c === 'inferred') return 2
  return 1
}

function worstOrBestConfidence(children: readonly TreeNodeDto[]): LinkConfidence {
  if (children.length === 0) return 'unlinked'
  let best: LinkConfidence = 'unlinked'
  for (const ch of children) {
    if (confidenceRank(ch.confidence) > confidenceRank(best)) best = ch.confidence
  }
  return best
}

interface SessionLookup {
  bySessionId: Map<string, ParsedSessionFile>
  byOrcaSessionId: Map<string, ParsedSessionFile>
  byAgyHash: Map<string, ParsedSessionFile[]>
  byCoordinatedRunId: Map<string, ParsedSessionFile[]>
  childrenByParentId: Map<string, ParsedSessionFile[]>
  parentIdBySessionId: Map<string, string>
  allFiles: readonly ParsedSessionFile[]
}

function evaluateFilePricingStatus(
  file: ParsedSessionFile,
  pricing: PricingEvalContext | undefined,
  getMatch: (model: string | null) => PricingMatchResult
): PricingCoverageStatus {
  if (file.requests.length === 0) return 'not_applicable'
  void pricing
  let matched = 0
  for (const r of file.requests) {
    if (getMatch(r.model).entry) matched++
  }
  if (matched === file.requests.length) return 'full'
  if (matched > 0) return 'partial'
  return 'unavailable'
}

export function resolveNormalizedParentId(
  file: ParsedSessionFile,
  byFilePath?: ReadonlyMap<string, ParsedSessionFile>
): string | null {
  const raw = file.session.parentSessionId?.trim()
  if (!raw) return null
  const resolved = byFilePath?.get(raw)?.session.sessionId ?? normalizePiParentSessionId(raw) ?? raw
  return resolved && resolved !== file.session.sessionId ? resolved : null
}

export type { SessionLookup }

export function dedupeSessionFilesBySession(files: readonly ParsedSessionFile[]): ParsedSessionFile[] {
  const grouped = new Map<string, ParsedSessionFile[]>()
  for (const f of files) {
    const sid = f.session.sessionId
    let arr = grouped.get(sid)
    if (!arr) {
      arr = []
      grouped.set(sid, arr)
    }
    arr.push(f)
  }
  const out: ParsedSessionFile[] = []
  for (const group of grouped.values()) {
    if (group.length === 1) {
      out.push(group[0])
      continue
    }
    const orderedGroup = [...group].sort(
      (a, b) => b.requests.length - a.requests.length || b.mtimeMs - a.mtimeMs || a.filePath.localeCompare(b.filePath)
    )
    const primary = orderedGroup[0]
    const reqMap = new Map<string, ParsedSessionFile['requests'][number]>()
    // Visit primary first so equal-value requests keep primary's references and preserve primary.turns.
    for (const f of orderedGroup) {
      for (const r of f.requests) {
        const key = `${r.provider}::${r.sessionId}::${r.requestId}`
        const prev = reqMap.get(key)
        if (!prev) {
          reqMap.set(key, r)
        } else {
          const prevTok = prev.inputTokens + prev.cacheReadTokens + prev.cacheWriteTokens + prev.outputTokens
          const nextTok = r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens + r.outputTokens
          if (nextTok > prevTok || (nextTok === prevTok && r.timestamp > prev.timestamp)) {
            reqMap.set(key, r)
          }
        }
      }
    }
    const mergedReqs = [...reqMap.values()].sort(
      (a, b) => a.timestamp - b.timestamp || a.requestId.localeCompare(b.requestId)
    )
    const coordRunIds = new Set<string>()
    let orcaSessionId = primary.session.orcaSessionId
    let parentSessionId = primary.session.parentSessionId
    let cwd = primary.session.cwd
    let agentRole = primary.session.agentRole
    let startedAt = primary.session.startedAt
    let endedAt = primary.session.endedAt
    let peakContextUsed = primary.session.peakContextUsed
    for (const f of orderedGroup) {
      if (!orcaSessionId && f.session.orcaSessionId) orcaSessionId = f.session.orcaSessionId
      if (!parentSessionId && f.session.parentSessionId) parentSessionId = f.session.parentSessionId
      if (!cwd && f.session.cwd) cwd = f.session.cwd
      if (!agentRole && f.session.agentRole) agentRole = f.session.agentRole
      if (f.session.startedAt !== null && (startedAt === null || f.session.startedAt < startedAt)) {
        startedAt = f.session.startedAt
      }
      if (f.session.endedAt !== null && (endedAt === null || f.session.endedAt > endedAt)) {
        endedAt = f.session.endedAt
      }
      if (
        f.session.peakContextUsed !== null &&
        (peakContextUsed === null || f.session.peakContextUsed > peakContextUsed)
      ) {
        peakContextUsed = f.session.peakContextUsed
      }
      if (Array.isArray(f.session.coordinatedRunIds)) {
        for (const rid of f.session.coordinatedRunIds) {
          if (rid && rid !== 'run_unbound') coordRunIds.add(rid)
        }
      }
    }
    const models = [...new Set([
      ...primary.session.models,
      ...mergedReqs.map((r) => r.model).filter((m): m is string => Boolean(m)),
    ])]
    const mergedSession: ParsedSessionFile['session'] = {
      ...primary.session,
      orcaSessionId,
      parentSessionId,
      cwd,
      startedAt,
      endedAt,
      peakContextUsed,
      models,
      ...(agentRole ? { agentRole } : {}),
      ...(coordRunIds.size > 0 ? { coordinatedRunIds: [...coordRunIds] } : {}),
    }
    const mergedEvents = mergeSessionEventLists(orderedGroup.map((f) => f.sessionEvents))
    const maxSchemaVersion = Math.max(...orderedGroup.map((f) => f.schemaVersion ?? 1))
    const primaryReqs = new Set(primary.requests)
    const sameReqs =
      mergedReqs.length === primary.requests.length && mergedReqs.every((r) => primaryReqs.has(r))
    const baseOut = sameReqs
      ? { ...primary, session: mergedSession }
      : (() => {
          const { turns: _droppedTurns, ...rest } = primary
          return { ...rest, session: mergedSession, requests: mergedReqs }
        })()
    out.push({
      ...baseOut,
      schemaVersion: maxSchemaVersion,
      ...(mergedEvents ? { sessionEvents: mergedEvents } : {}),
    })
  }
  return out
}

export function buildSessionLookup(files: readonly ParsedSessionFile[]): SessionLookup {
  const canonicalFiles = dedupeSessionFilesBySession(files)
  const bySessionId = new Map<string, ParsedSessionFile>()
  const byOrcaSessionId = new Map<string, ParsedSessionFile>()
  const byFilePath = new Map<string, ParsedSessionFile>()
  const byAgyHash = new Map<string, ParsedSessionFile[]>()
  const byCoordinatedRunId = new Map<string, ParsedSessionFile[]>()
  const childrenByParentId = new Map<string, ParsedSessionFile[]>()
  const parentIdBySessionId = new Map<string, string>()

  for (const cf of canonicalFiles) {
    bySessionId.set(cf.session.sessionId, cf)
  }

  const agyHashSeen = new Map<string, Set<string>>()
  const coordRunSeen = new Map<string, Set<string>>()

  for (const f of files) {
    byFilePath.set(f.filePath, f)
    const canonical = bySessionId.get(f.session.sessionId) ?? f
    if (f.session.orcaSessionId && !f.session.orcaSessionId.startsWith('sha256_32:')) {
      const prevOrca = byOrcaSessionId.get(f.session.orcaSessionId)
      if (!prevOrca || canonical.requests.length > prevOrca.requests.length) {
        byOrcaSessionId.set(f.session.orcaSessionId, canonical)
      }
    }
    if (f.provider === 'agy' && f.session.orcaSessionId?.startsWith('sha256_32:')) {
      const hash = f.session.orcaSessionId.slice('sha256_32:'.length)
      let seen = agyHashSeen.get(hash)
      if (!seen) {
        seen = new Set<string>()
        agyHashSeen.set(hash, seen)
      }
      if (!seen.has(canonical.session.sessionId)) {
        seen.add(canonical.session.sessionId)
        let arr = byAgyHash.get(hash)
        if (!arr) {
          arr = []
          byAgyHash.set(hash, arr)
        }
        arr.push(canonical)
      }
    }
    if (Array.isArray(f.session.coordinatedRunIds) && f.session.coordinatedRunIds.length > 0) {
      for (const rid of f.session.coordinatedRunIds) {
        if (!rid || rid === 'run_unbound') continue
        let seen = coordRunSeen.get(rid)
        if (!seen) {
          seen = new Set<string>()
          coordRunSeen.set(rid, seen)
        }
        if (!seen.has(canonical.session.sessionId)) {
          seen.add(canonical.session.sessionId)
          let arr = byCoordinatedRunId.get(rid)
          if (!arr) {
            arr = []
            byCoordinatedRunId.set(rid, arr)
          }
          arr.push(canonical)
        }
      }
    }
  }

  const childSeenByParent = new Map<string, Set<string>>()
  for (const f of files) {
    const resolvedParentId = resolveNormalizedParentId(f, byFilePath)
    if (!resolvedParentId) continue
    const sid = f.session.sessionId
    const canonical = bySessionId.get(sid) ?? f
    parentIdBySessionId.set(sid, resolvedParentId)
    let seen = childSeenByParent.get(resolvedParentId)
    if (!seen) {
      seen = new Set<string>()
      childSeenByParent.set(resolvedParentId, seen)
    }
    if (!seen.has(sid)) {
      seen.add(sid)
      let arr = childrenByParentId.get(resolvedParentId)
      if (!arr) {
        arr = []
        childrenByParentId.set(resolvedParentId, arr)
      }
      arr.push(canonical)
    }
  }
  return { bySessionId, byOrcaSessionId, byAgyHash, byCoordinatedRunId, childrenByParentId, parentIdBySessionId, allFiles: canonicalFiles }
}

function extractOrcaSessionIdFromWorker(w: RawWorker): string | null {
  const inc = w.resource?.endpointIncarnation
  if (typeof inc !== 'string' || !inc.startsWith('structured:')) return null
  const sid = inc.slice('structured:'.length).trim()
  return sid ? sid : null
}

function findPaneSessionForOrcaId(
  bindings: RuntimeBindingsSnapshot,
  orcaSessionId: string,
  explicitPaneKey?: string | null
): string | null {
  if (explicitPaneKey) {
    const sid = bindings.paneToSession.get(explicitPaneKey)
    if (sid) return sid
  }
  const prefix = `structured-agent-session-${orcaSessionId}:`
  for (const [k, sid] of bindings.paneToSession.entries()) {
    if (k.startsWith(prefix) && sid) return sid
  }
  return null
}

function matchesCreatorTitle(agentTitle: string | null | undefined, sessionTitle: string | null | undefined): boolean {
  const norm = (s: string) => s.replace(/\s+/g, ' ').replace(/(?:…|\.\.\.)+$/g, '').trim().toLowerCase()
  if (!agentTitle || !sessionTitle) return false
  const a = norm(agentTitle)
  const s = norm(sessionTitle)
  if (!a || !s) return false
  if (a === s) return true
  const minLen = Math.min(a.length, s.length)
  if (minLen < 6) return false
  return s.startsWith(a) || a.startsWith(s)
}

function pickPrimaryAgyFile(
  files: ParsedSessionFile[],
  window?: { startedAt: number | null; endedAt: number | null }
): ParsedSessionFile {
  const hasWindow = window?.startedAt !== null && window?.startedAt !== undefined
  const wStart = hasWindow ? window!.startedAt! : 0
  const wEnd = hasWindow ? (window!.endedAt ?? wStart + 3_600_000) : 0
  return [...files].sort((a, b) => {
    const aRoot = a.session.parentSessionId ? 0 : 1
    const bRoot = b.session.parentSessionId ? 0 : 1
    if (aRoot !== bRoot) return bRoot - aRoot
    if (hasWindow) {
      const ab = fileTimeBounds(a)
      const bb = fileTimeBounds(b)
      const aStart = ab.start ?? a.mtimeMs
      const aEnd = ab.end ?? a.mtimeMs
      const bStart = bb.start ?? b.mtimeMs
      const bEnd = bb.end ?? b.mtimeMs
      const aOverlap = aEnd >= wStart - WINDOW_PAD_MS && aStart <= wEnd + WINDOW_PAD_MS ? 1 : 0
      const bOverlap = bEnd >= wStart - WINDOW_PAD_MS && bStart <= wEnd + WINDOW_PAD_MS ? 1 : 0
      if (aOverlap !== bOverlap) return bOverlap - aOverlap
      if (aOverlap === 1) {
        const aDist = Math.abs(aStart - wStart)
        const bDist = Math.abs(bStart - wStart)
        if (aDist !== bDist) return aDist - bDist
      }
    }
    return b.requests.length - a.requests.length
  })[0]
}

const PREFLIGHT_STAGE_DETAILS = new Set([
  'dispatch_input',
  'setup_wait',
  'preflight',
  'launch_failed',
  'preamble_failed',
  'preamble_undelivered',
])

export type PreflightFailureReason =
  | 'failed_preflight'
  | 'preamble_not_delivered'
  | 'setup_failed'
  | 'worker_stopped_before_start'

export function detectPreflightFailure(input: {
  worker?: RawWorker | null
  detail?: RawDispatchDetail | null
  workerDetail?: RawWorkerDetail | null
  hasExactSession: boolean
}): { isPreflight: boolean; reason: PreflightFailureReason | null } {
  const { worker, detail, workerDetail } = input
  const statusFields = [
    detail?.status,
    worker?.dispatchStatus,
    worker?.workerState,
    workerDetail?.state,
    workerDetail?.stage,
    worker?.projection?.stage?.dispatch,
    worker?.projection?.stage?.worker,
    worker?.projection?.stage?.detail,
    worker?.projection?.outcome,
    detail?.termination_reason,
  ]
  for (const field of statusFields) {
    if (typeof field === 'string' && /failed_preflight|preflight_failed|preflight_error/i.test(field)) {
      return { isPreflight: true, reason: 'failed_preflight' }
    }
  }

  const errorFields = [workerDetail?.lastError, detail?.last_failure, detail?.termination_reason]
  for (const text of errorFields) {
    if (typeof text !== 'string') continue
    if (/preamble was not delivered/i.test(text)) {
      return { isPreflight: true, reason: 'preamble_not_delivered' }
    }
    if (/setup did not finish before/i.test(text)) {
      return { isPreflight: true, reason: 'setup_failed' }
    }
    if (/failed_preflight|preflight[_\s-]?(?:fail(?:ed|ure)?|error|abort(?:ed)?|reject(?:ed)?)/i.test(text)) {
      return { isPreflight: true, reason: 'failed_preflight' }
    }
  }

  const failureStatusCandidates = [
    worker?.dispatchStatus,
    worker?.workerState,
    detail?.status,
    worker?.projection?.stage?.dispatch,
    worker?.projection?.stage?.worker,
    workerDetail?.state,
  ]
  const isFailedOrStopped = failureStatusCandidates.some(
    (s) => typeof s === 'string' && /^(?:failed|stopped|error)$/i.test(s.trim())
  )
  const stageDetail = (worker?.projection?.stage?.detail ?? workerDetail?.stage ?? '').trim().toLowerCase()
  if (isFailedOrStopped && PREFLIGHT_STAGE_DETAILS.has(stageDetail)) {
    return { isPreflight: true, reason: stageDetail === 'setup_wait' ? 'setup_failed' : 'preamble_not_delivered' }
  }

  if (!input.hasExactSession) {
    const dispatchStatus = (worker?.dispatchStatus ?? worker?.projection?.stage?.dispatch ?? detail?.status ?? '')
      .trim()
      .toLowerCase()
    const workerState = (worker?.workerState ?? worker?.projection?.stage?.worker ?? workerDetail?.state ?? '')
      .trim()
      .toLowerCase()
    const activity = (worker?.projection?.stage?.activity ?? '').trim().toLowerCase()
    if (
      dispatchStatus === 'failed' &&
      workerState === 'stopped' &&
      stageDetail === 'process_stopped' &&
      (!activity || activity === 'unknown') &&
      worker?.projection?.evidence?.lastObservedAt == null
    ) {
      return { isPreflight: true, reason: 'worker_stopped_before_start' }
    }
  }

  return { isPreflight: false, reason: null }
}

export function buildRunSummaries(
  runs: readonly RawRun[],
  workers: readonly RawWorker[],
  files: readonly ParsedSessionFile[],
  bindings: RuntimeBindingsSnapshot,
  lineageRunWorkspaces?: ReadonlyMap<string, readonly string[]>,
  resolvedGraphs?: ReadonlyMap<string, RunGraphResponse>
): RunSummary[] {
  const workersByRun = new Map<string, RawWorker[]>()
  for (const w of workers) {
    let arr = workersByRun.get(w.runId)
    if (!arr) {
      arr = []
      workersByRun.set(w.runId, arr)
    }
    arr.push(w)
  }

  const lookup = buildSessionLookup(files)

  return runs
    .filter((r) => r.id !== 'run_unbound')
    .map((r) => {
      const rWorkers = workersByRun.get(r.id) ?? []
      let exactCount = 0
      let inferredCount = 0
      let unlinkedCount = 0
      let failedPreflightCount = 0
      const startedAt = parseTimestampMs(r.created_at)
      let maxEndedAt = parseTimestampMs(r.updated_at)
      const bumpEndedAt = (ts: number | null | undefined) => {
        if (typeof ts === 'number' && Number.isFinite(ts) && (maxEndedAt === null || ts > maxEndedAt)) {
          maxEndedAt = ts
        }
      }
      const wsSet = new Set<string>()
      const addWs = (raw: string | null | undefined) => {
        const norm = normalizeWorktreePath(raw)
        if (norm && wsSet.size < 8) wsSet.add(norm)
      }
      const lineagePaths = lineageRunWorkspaces?.get(r.id)
      if (lineagePaths) {
        for (const lp of lineagePaths) addWs(lp)
      }
      const workerSessionIds = new Set<string>()
      for (const w of rWorkers) {
        bumpEndedAt(w.projection?.evidence?.lastObservedAt)
        bumpEndedAt(w.projection?.liveness?.observedAt)
        const wsPath =
          workspacePathFromProjection(w.projection?.workspace?.id) ??
          workspacePathFromProjection(w.resource?.worktreeId)
        addWs(wsPath)
        if (detectPreflightFailure({ worker: w, hasExactSession: true }).isPreflight) {
          failedPreflightCount++
          continue
        }
        const hookExact = bindings.dispatchToSession.get(w.dispatchId)
        const termSid = w.agentTerminalHandle ? bindings.terminalToSession.get(w.agentTerminalHandle) : undefined
        let matchedFile: ParsedSessionFile | null = null
        let matchedSid = hookExact?.sessionId ?? (termSid && lookup.bySessionId.has(termSid) ? termSid : undefined)
        if (matchedSid) {
          matchedFile = lookup.bySessionId.get(matchedSid) ?? null
        } else {
          const orcaSid = extractOrcaSessionIdFromWorker(w)
          if (orcaSid) {
            const agyCands = lookup.byAgyHash.get(sha256Prefix32(orcaSid))
            if (agyCands && agyCands.length > 0) {
              matchedFile = pickPrimaryAgyFile(agyCands, { startedAt, endedAt: maxEndedAt })
              matchedSid = matchedFile.session.sessionId
            } else {
              const direct = lookup.bySessionId.get(orcaSid) ?? lookup.byOrcaSessionId.get(orcaSid) ?? null
              if (direct) {
                matchedFile = direct
                matchedSid = direct.session.sessionId
              }
            }
          }
        }
        if (matchedSid) {
          workerSessionIds.add(matchedSid)
          if (matchedFile) {
            if (matchedFile.session.cwd) addWs(matchedFile.session.cwd)
            bumpEndedAt(fileTimeBounds(matchedFile).end)
          }
          exactCount++
          continue
        }
        if (detectPreflightFailure({ worker: w, hasExactSession: false }).isPreflight) {
          failedPreflightCount++
          continue
        }
        const prov = normalizeProvider(w.projection?.provider?.id)
        const hasCand = wsPath
          ? files.some((f) => {
              if (prov && f.provider !== prov) return false
              const cwd = normalizeWorktreePath(f.session.cwd)
              return Boolean(cwd && (cwd === wsPath || cwd.startsWith(wsPath + '/')))
            })
          : false
        if (hasCand) inferredCount++
        else unlinkedCount++
      }

      let coordProvider: AgentProvider | undefined
      const coordCandsBySid = new Map<string, ParsedSessionFile>()
      for (const rawCoord of lookup.byCoordinatedRunId.get(r.id) ?? []) {
        const sid = rawCoord.session.sessionId
        if (!coordCandsBySid.has(sid)) coordCandsBySid.set(sid, lookup.bySessionId.get(sid) ?? rawCoord)
      }
      const coordFiles = [...coordCandsBySid.values()].sort(
        (a, b) =>
          (workerSessionIds.has(a.session.sessionId) ? 1 : 0) - (workerSessionIds.has(b.session.sessionId) ? 1 : 0) ||
          (a.session.parentSessionId ? 1 : 0) - (b.session.parentSessionId ? 1 : 0) ||
          a.session.sessionId.localeCompare(b.session.sessionId)
      )
      for (const coordFile of coordFiles) {
        if (!coordProvider) coordProvider = coordFile.provider
        addWs(coordFile.session.cwd)
        const coordEnd = fileTimeBounds(coordFile).end
        if (coordEnd !== null && (startedAt === null || coordEnd >= startedAt)) {
          bumpEndedAt(coordEnd)
        }
      }

      let meta = parseRunObjectiveMeta(r.objective ?? null)
      let subagentCount: number | undefined
      const graph = resolvedGraphs?.get(r.id)
      if (graph) {
        exactCount = graph.summary.exactCount
        inferredCount = graph.summary.inferredCount
        unlinkedCount = graph.summary.unlinkedCount
        failedPreflightCount = graph.summary.failedPreflightCount ?? 0
        if (graph.summary.subagentCount > 0) subagentCount = graph.summary.subagentCount
        if (graph.run.provider) coordProvider = graph.run.provider
        bumpEndedAt(graph.run.endedAt)
        bumpEndedAt(graph.tree.endedAt)
        addWs(graph.tree.workspacePath)
        const treeStack = [...graph.tree.children]
        while (treeStack.length > 0) {
          const node = treeStack.pop()!
          if (node.workspacePath) addWs(node.workspacePath)
          if (node.children?.length) {
            for (const child of node.children) treeStack.push(child)
          }
        }
        for (const cl of graph.run.coordinatorLinks ?? []) {
          const cf = cl.sessionId ? lookup.bySessionId.get(cl.sessionId) : null
          if (cf) addWs(cf.session.cwd)
        }
        if (graph.run.meta) meta = graph.run.meta
      }

      const hasActiveWorker = rWorkers.some((w) => {
        const st = `${w.workerState ?? ''} ${w.dispatchStatus ?? ''} ${w.projection?.stage?.activity ?? ''}`.toLowerCase()
        return (
          st.includes('ready') ||
          st.includes('active') ||
          st.includes('working') ||
          st.includes('wait') ||
          st.includes('block') ||
          st.includes('dispatched')
        )
      })
      const isRunActive = Boolean(graph?.run.isActive) || hasActiveWorker || (maxEndedAt === null && startedAt !== null)

      const summary: RunSummary = {
        runId: r.id,
        source: 'orca',
        objective: r.objective || r.id,
        startedAt,
        endedAt: maxEndedAt,
        workerCount: rWorkers.length > 0 ? rWorkers.length : (graph?.summary.dispatchCount ?? 0),
        exactCount,
        inferredCount,
        unlinkedCount,
        workspacePaths: [...wsSet],
      }
      if (isRunActive) summary.isActive = true
      if (coordProvider) summary.provider = coordProvider
      if (subagentCount !== undefined) summary.subagentCount = subagentCount
      if (failedPreflightCount > 0) summary.failedPreflightCount = failedPreflightCount
      if (meta) summary.meta = meta
      return summary
    })
}

export function collectOrcaBoundSessionIds(
  workers: readonly RawWorker[],
  bindings: RuntimeBindingsSnapshot,
  recordedLinks?: ReadonlyMap<string, { runId: string | null }>,
  options?: { files?: readonly ParsedSessionFile[]; lookup?: SessionLookup; runIds?: ReadonlySet<string> }
): Set<string> {
  const out = new Set<string>()
  for (const b of bindings.dispatchToSession.values()) {
    if (b.sessionId) out.add(b.sessionId)
  }
  for (const w of workers) {
    if (w.runId === 'run_unbound' || !w.agentTerminalHandle) continue
    const sid = bindings.terminalToSession.get(w.agentTerminalHandle)
    if (sid) out.add(sid)
  }
  if (recordedLinks) {
    for (const [sid, link] of recordedLinks.entries()) {
      if (link.runId && !isSessionRunId(link.runId)) out.add(sid)
    }
  }
  const lookup = options?.lookup ?? (options?.files ? buildSessionLookup(options.files) : null)
  if (lookup) {
    for (const w of workers) {
      if (w.runId === 'run_unbound') continue
      const orcaSid = extractOrcaSessionIdFromWorker(w)
      if (!orcaSid) continue
      const agyCands = lookup.byAgyHash.get(sha256Prefix32(orcaSid))
      if (agyCands && agyCands.length > 0) {
        const picked = pickPrimaryAgyFile(agyCands)
        out.add(picked.session.sessionId)
        for (const f of agyCands) {
          if (!f.session.parentSessionId) out.add(f.session.sessionId)
        }
      }
      const direct = lookup.bySessionId.get(orcaSid) ?? lookup.byOrcaSessionId.get(orcaSid) ?? null
      if (direct) out.add(direct.session.sessionId)
    }
    if (options?.runIds) {
      for (const rid of options.runIds) {
        if (!rid || rid === 'run_unbound') continue
        const coords = lookup.byCoordinatedRunId.get(rid)
        if (!coords) continue
        for (const f of coords) {
          out.add(f.session.sessionId)
        }
      }
    }
  }
  return out
}

function fileTimeBounds(f: ParsedSessionFile): { start: number | null; end: number | null } {
  let start = f.session.startedAt
  let end = f.session.endedAt
  if (f.requests.length > 0) {
    for (const r of f.requests) {
      if (start === null || r.timestamp < start) start = r.timestamp
      if (end === null || r.timestamp > end) end = r.timestamp
    }
  }
  if (start === null) start = f.mtimeMs
  if (end === null) end = f.mtimeMs
  return { start, end }
}

export function buildSessionRunSummaries(
  files: readonly ParsedSessionFile[],
  options?: { excludeSessionIds?: ReadonlySet<string>; cutoffMs?: number }
): RunSummary[] {
  const lookup = buildSessionLookup(files)
  const summaries: RunSummary[] = []
  const exclude = options?.excludeSessionIds
  const cutoffMs = options?.cutoffMs

  for (const [sid, rootFile] of lookup.bySessionId.entries()) {
    if (exclude?.has(sid)) continue
    const pid = lookup.parentIdBySessionId.get(sid)
    if (pid && pid !== sid && lookup.bySessionId.has(pid)) continue

    const visited = new Set<string>([sid])
    const descendants: ParsedSessionFile[] = []
    const queue: Array<{ id: string; depth: number }> = [{ id: sid, depth: 0 }]
    while (queue.length > 0) {
      const cur = queue.shift()!
      if (cur.depth >= 6) continue
      const kids = lookup.childrenByParentId.get(cur.id) ?? []
      for (const k of kids) {
        const kSid = k.session.sessionId
        if (visited.has(kSid)) continue
        visited.add(kSid)
        const canonical = lookup.bySessionId.get(kSid) ?? k
        descendants.push(canonical)
        queue.push({ id: kSid, depth: cur.depth + 1 })
      }
    }
    if (descendants.length === 0) continue

    let startedAt: number | null = null
    let endedAt: number | null = null
    const wsSet = new Set<string>()
    for (const f of [rootFile, ...descendants]) {
      const b = fileTimeBounds(f)
      if (b.start !== null && (startedAt === null || b.start < startedAt)) startedAt = b.start
      if (b.end !== null && (endedAt === null || b.end > endedAt)) endedAt = b.end
      const norm = normalizeWorktreePath(f.session.cwd)
      if (norm && wsSet.size < 8) wsSet.add(norm)
    }
    if (cutoffMs !== undefined && (endedAt ?? rootFile.mtimeMs) < cutoffMs) continue

    const total = 1 + descendants.length
    const statusNow = Date.now()
    const isSessionActive = [rootFile, ...descendants].some((f) => {
      const st = resolveSessionStatus(f, undefined, statusNow)
      return st === 'active' || st === 'waiting'
    })
    const summary: RunSummary = {
      runId: `${SESSION_RUN_PREFIX}${sid}`,
      source: 'session',
      provider: rootFile.provider,
      objective: formatSessionRootTitle(rootFile),
      startedAt,
      endedAt,
      workerCount: total,
      subagentCount: descendants.length,
      exactCount: total,
      inferredCount: 0,
      unlinkedCount: 0,
      workspacePaths: [...wsSet],
    }
    if (isSessionActive) summary.isActive = true
    summaries.push(summary)
  }

  summaries.sort((a, b) => (b.endedAt ?? b.startedAt ?? 0) - (a.endedAt ?? a.startedAt ?? 0))
  return summaries
}

export function mergeRunSummaries(
  orcaRuns: readonly RunSummary[],
  sessionRuns: readonly RunSummary[]
): RunSummary[] {
  return [...orcaRuns, ...sessionRuns]
    .map((run, idx) => ({ run, idx }))
    .sort((a, b) => {
      const tDiff = (b.run.endedAt ?? b.run.startedAt ?? 0) - (a.run.endedAt ?? a.run.startedAt ?? 0)
      if (tDiff !== 0) return tDiff
      const aSess = a.run.source === 'session' ? 1 : 0
      const bSess = b.run.source === 'session' ? 1 : 0
      if (aSess !== bSess) return aSess - bSess
      return a.idx - b.idx
    })
    .map((entry) => entry.run)
}

export function collectExactWorkerSessionIdsFromSnapshots(
  snapshots: readonly RunSnapshot[],
  lookup: SessionLookup,
  bindings: RuntimeBindingsSnapshot
): Map<string, Set<string>> {
  const byRunId = new Map<string, Set<string>>()
  const sortedSnapshots = [...snapshots]
    .filter((s) => Boolean(s.run.id) && s.run.id !== 'run_unbound')
    .sort((a, b) => a.run.id.localeCompare(b.run.id))

  for (const snapshot of sortedSnapshots) {
    const runWorkerSids = new Set<string>()
    const workersByTask = new Map<string, RawWorker[]>()
    const workerByDispatch = new Map<string, RawWorker>()
    for (const w of snapshot.workers) {
      workerByDispatch.set(w.dispatchId, w)
      let arr = workersByTask.get(w.taskId)
      if (!arr) {
        arr = []
        workersByTask.set(w.taskId, arr)
      }
      arr.push(w)
    }

    const seenDispatchIds = new Set<string>()
    const resolveExactWorkerSid = (params: {
      dispatchId: string
      worker: RawWorker | null
      detail: import('../worker/collectors/orca-cli').RawDispatchDetail | null
      workerDetail: import('../worker/collectors/orca-cli').RawWorkerDetail | null
      startedAt: number | null
      endedAt: number | null
    }): string | null => {
      if (
        detectPreflightFailure({
          worker: params.worker,
          detail: params.detail,
          workerDetail: params.workerDetail,
          hasExactSession: true,
        }).isPreflight
      ) {
        return null
      }
      const exactBinding = bindings.dispatchToSession.get(params.dispatchId)
      if (exactBinding?.sessionId) return exactBinding.sessionId

      const terminalHandle = params.worker?.agentTerminalHandle ?? null
      const paneKey = params.detail?.assignee_pane_key ?? null
      const termSid =
        (terminalHandle ? bindings.terminalToSession.get(terminalHandle) : undefined) ??
        (paneKey ? bindings.paneToSession.get(paneKey) : undefined)
      if (termSid) return termSid

      const assigneeOrcaSessionId =
        params.detail?.assignee_orca_session_id ??
        (params.worker ? extractOrcaSessionIdFromWorker(params.worker) : null)
      if (assigneeOrcaSessionId) {
        const agyCands = lookup.byAgyHash.get(sha256Prefix32(assigneeOrcaSessionId))
        if (agyCands && agyCands.length > 0) {
          return pickPrimaryAgyFile(agyCands, { startedAt: params.startedAt, endedAt: params.endedAt }).session.sessionId
        }
        const direct = lookup.bySessionId.get(assigneeOrcaSessionId) ?? lookup.byOrcaSessionId.get(assigneeOrcaSessionId)
        if (direct) return direct.session.sessionId
      }
      return null
    }

    for (const task of snapshot.tasks) {
      const dDetail = snapshot.dispatchesByTask.get(task.id) ?? null
      const tWorkers = workersByTask.get(task.id) ?? []
      const taskCreatedMs = parseTimestampMs(task.created_at)
      const taskCompletedMs = parseTimestampMs(task.completed_at)
      const rawEntries: Array<{
        dispatchId: string
        worker: RawWorker | null
        detail: import('../worker/collectors/orca-cli').RawDispatchDetail | null
      }> = []
      if (dDetail) {
        rawEntries.push({
          dispatchId: dDetail.id,
          worker: workerByDispatch.get(dDetail.id) ?? tWorkers[0] ?? null,
          detail: dDetail,
        })
        for (const w of tWorkers) {
          if (w.dispatchId !== dDetail.id) {
            rawEntries.push({ dispatchId: w.dispatchId, worker: w, detail: null })
          }
        }
      } else {
        for (const w of tWorkers) {
          rawEntries.push({ dispatchId: w.dispatchId, worker: w, detail: null })
        }
      }
      for (const entry of rawEntries) {
        if (seenDispatchIds.has(entry.dispatchId)) continue
        seenDispatchIds.add(entry.dispatchId)
        const wd = snapshot.workerDetailsByDispatch.get(entry.dispatchId) ?? null
        const dStart = parseTimestampMs(entry.detail?.dispatched_at ?? entry.detail?.created_at) ?? taskCreatedMs
        const dEnd = parseTimestampMs(entry.detail?.completed_at) ?? taskCompletedMs ?? null
        const sid = resolveExactWorkerSid({
          dispatchId: entry.dispatchId,
          worker: entry.worker,
          detail: entry.detail,
          workerDetail: wd,
          startedAt: dStart,
          endedAt: dEnd,
        })
        if (sid) runWorkerSids.add(sid)
      }
    }

    const runStart = parseTimestampMs(snapshot.run.created_at)
    const runEnd = parseTimestampMs(snapshot.run.updated_at)
    for (const w of snapshot.workers) {
      if (seenDispatchIds.has(w.dispatchId)) continue
      seenDispatchIds.add(w.dispatchId)
      const sid = resolveExactWorkerSid({
        dispatchId: w.dispatchId,
        worker: w,
        detail: null,
        workerDetail: snapshot.workerDetailsByDispatch.get(w.dispatchId) ?? null,
        startedAt: runStart,
        endedAt: runEnd,
      })
      if (sid) runWorkerSids.add(sid)
    }

    byRunId.set(snapshot.run.id, runWorkerSids)
  }

  return byRunId
}

export function collectExactWorkerSessionIdsFromGraphs(
  graphs: ReadonlyMap<string, RunGraphResponse> | undefined,
  excludeRunId?: string | null
): Set<string> {
  const out = new Set<string>()
  if (!graphs || graphs.size === 0) return out
  const walk = (node: TreeNodeDto): void => {
    if (node.kind === 'dispatch' && node.confidence === 'exact' && node.sessionId) {
      out.add(node.sessionId)
    }
    for (const ch of node.children) walk(ch)
  }
  for (const [rid, graph] of graphs.entries()) {
    if (!rid || rid === 'run_unbound' || isSessionRunId(rid)) continue
    if (excludeRunId && rid === excludeRunId) continue
    walk(graph.tree)
  }
  return out
}

export function graphHasExternallyClaimedAgyCoordinator(
  graph: RunGraphResponse,
  externalWorkerSids?: ReadonlySet<string>
): boolean {
  if (!externalWorkerSids || externalWorkerSids.size === 0 || isSessionRunId(graph.run.runId)) {
    return false
  }
  const ownDispatchSids = new Set<string>()
  const collectDispatches = (node: TreeNodeDto): void => {
    if (node.kind === 'dispatch' && node.sessionId) ownDispatchSids.add(node.sessionId)
    for (const ch of node.children) collectDispatches(ch)
  }
  collectDispatches(graph.tree)

  const isClaimedAgyCoord = (
    sid: string | null | undefined,
    provider: string | null | undefined
  ): boolean =>
    Boolean(sid && provider === 'agy' && externalWorkerSids.has(sid) && !ownDispatchSids.has(sid))

  if (isClaimedAgyCoord(graph.tree.sessionId, graph.tree.provider ?? graph.run.provider)) {
    return true
  }
  if (
    graph.run.coordinatorLink &&
    isClaimedAgyCoord(
      graph.run.coordinatorLink.sessionId,
      graph.run.coordinatorLink.provider ?? graph.run.provider
    )
  ) {
    return true
  }
  if (graph.run.coordinatorLinks) {
    for (const cl of graph.run.coordinatorLinks) {
      if (isClaimedAgyCoord(cl.sessionId, cl.provider ?? graph.run.provider)) return true
    }
  }
  return false
}

export interface BuildRunGraphOptions {
  pricing?: PricingEvalContext
  lookup?: SessionLookup
  skipEventGraph?: boolean
  externalWorkerClaimedSessionIds?: ReadonlySet<string>
}

export function buildRunGraph(
  snapshot: RunSnapshot,
  files: readonly ParsedSessionFile[],
  bindings: RuntimeBindingsSnapshot,
  confidenceFilter: LinkConfidence | 'all' | readonly LinkConfidence[] = 'all',
  nowMs = Date.now(),
  opts?: BuildRunGraphOptions
): RunGraphResponse {
  const lookup = opts?.lookup ?? buildSessionLookup(files)
  const pricingIndex = opts?.pricing?.index ?? getBuiltinPricingIndex()
  const pricingOverrides = opts?.pricing?.overrides ?? []
  const pricingMatchCache = new Map<string, PricingMatchResult>()
  const getPricingMatch = (model: string | null): PricingMatchResult => {
    const key = model ?? ''
    let m = pricingMatchCache.get(key)
    if (!m) {
      m = matchModelPricing(model, pricingIndex, pricingOverrides)
      pricingMatchCache.set(key, m)
    }
    return m
  }
  const edges: RelationEdge[] = []
  const warnings = [...snapshot.warnings]

  const workersByTask = new Map<string, RawWorker[]>()
  const workerByDispatch = new Map<string, RawWorker>()
  for (const w of snapshot.workers) {
    workerByDispatch.set(w.dispatchId, w)
    let arr = workersByTask.get(w.taskId)
    if (!arr) {
      arr = []
      workersByTask.set(w.taskId, arr)
    }
    arr.push(w)
  }

  // Collect all unique dispatch records across tasks and workers (deduped by dispatchId)
  // so multi-dispatch tasks (e.g. retries) are all included in chainLinks and never duplicated on replay.
  interface NormalizedDispatchSpec {
    taskId: string
    dispatchId: string
    worker: RawWorker | null
    detail: import('../worker/collectors/orca-cli').RawDispatchDetail | null
    workerDetail: import('../worker/collectors/orca-cli').RawWorkerDetail | null
    followUpOf: string | null
    retryOf: string | null
    startedAt: number | null
    endedAt: number | null
    wsPath: string | null
    providerHint: AgentProvider | null
  }

  const dispatchesByTaskId = new Map<string, NormalizedDispatchSpec[]>()
  const seenDispatchIds = new Set<string>()
  const allDispatchSpecs: NormalizedDispatchSpec[] = []

  for (const task of snapshot.tasks) {
    const dDetail = snapshot.dispatchesByTask.get(task.id) ?? null
    const tWorkers = workersByTask.get(task.id) ?? []
    const taskCreatedMs = parseTimestampMs(task.created_at)
    const taskCompletedMs = parseTimestampMs(task.completed_at)
    const rawEntries: Array<{
      dispatchId: string
      worker: RawWorker | null
      detail: import('../worker/collectors/orca-cli').RawDispatchDetail | null
    }> = []
    if (dDetail) {
      rawEntries.push({
        dispatchId: dDetail.id,
        worker: workerByDispatch.get(dDetail.id) ?? tWorkers[0] ?? null,
        detail: dDetail,
      })
      for (const w of tWorkers) {
        if (w.dispatchId !== dDetail.id) {
          rawEntries.push({ dispatchId: w.dispatchId, worker: w, detail: null })
        }
      }
    } else {
      for (const w of tWorkers) {
        rawEntries.push({ dispatchId: w.dispatchId, worker: w, detail: null })
      }
    }

    const specs: NormalizedDispatchSpec[] = []
    for (const entry of rawEntries) {
      if (seenDispatchIds.has(entry.dispatchId)) continue
      seenDispatchIds.add(entry.dispatchId)
      const wd = snapshot.workerDetailsByDispatch.get(entry.dispatchId) ?? null
      const followUpOf = entry.detail?.follow_up_of_dispatch_id ?? wd?.followUpOf ?? null
      const retryOf = entry.detail?.retry_of_dispatch_id ?? null
      const wsPath =
        workspacePathFromProjection(entry.worker?.projection?.workspace?.id) ??
        workspacePathFromProjection(entry.worker?.resource?.worktreeId) ??
        workspacePathFromProjection(wd?.workspace) ??
        null
      const providerHint = normalizeProvider(entry.worker?.projection?.provider?.id)
      const dStart = parseTimestampMs(entry.detail?.dispatched_at ?? entry.detail?.created_at) ?? taskCreatedMs
      const dEnd = parseTimestampMs(entry.detail?.completed_at) ?? taskCompletedMs ?? null
      const spec: NormalizedDispatchSpec = {
        taskId: task.id,
        dispatchId: entry.dispatchId,
        worker: entry.worker,
        detail: entry.detail,
        workerDetail: wd,
        followUpOf,
        retryOf,
        startedAt: dStart,
        endedAt: dEnd,
        wsPath,
        providerHint,
      }
      specs.push(spec)
      allDispatchSpecs.push(spec)
    }
    dispatchesByTaskId.set(task.id, specs)
  }

  // Build chain map across ALL unique dispatches
  const chainLinks = new Map<string, { followUpOf: string | null; retryOf: string | null }>()
  for (const spec of allDispatchSpecs) {
    chainLinks.set(spec.dispatchId, {
      followUpOf: spec.followUpOf,
      retryOf: spec.retryOf,
    })
  }
  const reworkCounts = buildReworkChainMap(chainLinks)

  // Map assignee_orca_session_id -> dispatchId for sibling creator edges when parent_id is null
  const dispatchByAssigneeOrca = new Map<string, string>()
  for (const d of snapshot.dispatchesByTask.values()) {
    if (d.assignee_orca_session_id) dispatchByAssigneeOrca.set(d.assignee_orca_session_id, d.id)
  }

  // Anti-double-count claim registries (keyed by sessionId so duplicate filePaths never double-bill):
  // - claimedSessions: sessionId -> rootChainId (for heuristic ownership)
  // - primaryNodeBySessionId: canonical primary node ID per sessionId (order-independent!)
  const claimedSessions = new Map<string, string>()
  const attributedSessionIds = new Set<string>()
  const primaryNodeBySessionId = new Map<string, string>()
  const metricsCache = new Map<string, SessionMetrics>()
  const getMetrics = (f: ParsedSessionFile): SessionMetrics => {
    const canonical = lookup.bySessionId.get(f.session.sessionId) ?? f
    let m = metricsCache.get(canonical.session.sessionId)
    if (!m) {
      m = computeSessionMetrics(canonical)
      metricsCache.set(canonical.session.sessionId, m)
    }
    return m
  }

  const gateDtos: GateDto[] = snapshot.gates.map((g, i) => {
    const status = g.status ?? 'unknown'
    const createdAt = parseTimestampMs(g.created_at)
    const resolvedAt = parseTimestampMs(g.resolved_at)
    const isOpen =
      resolvedAt === null && !/resolved|closed|approved|rejected|cancelled|done/i.test(status)
    const openDurationMs =
      createdAt !== null
        ? Math.max(0, Math.round((resolvedAt ?? nowMs) - createdAt))
        : null
    return {
      id: g.id ?? g.gate_id ?? `gate_${i}`,
      taskId: g.task_id ?? g.taskId ?? null,
      status,
      title: g.title ?? g.question ?? 'Decision Gate',
      createdAt,
      resolvedAt,
      openDurationMs,
      isOpen,
    }
  })

  let subagentCount = 0
  let followUpCount = 0
  let retryCount = 0
  let maxChainDepth = 0
  const dispatchCounts = { exact: 0, inferred: 0, unlinked: 0, failedPreflight: 0 }
  const laneOwnData = new Map<string, LaneOwnData>()
  const nodeIntervals = new Map<string, NodeIntervals>()
  const subagentCtx = {
    lookup,
    bindings,
    nowMs,
    getMetrics,
    edges,
    laneOwnData,
    nodeIntervals,
    attributedSessionIds,
    primaryNodeBySessionId,
    onSubagent: () => {
      subagentCount++
    },
  }

  interface LinkedSessionResult {
    file: ParsedSessionFile | null
    confidence: LinkConfidence
    linkSource: DispatchNode['linkSource']
    linkedSessionId: string | null
    status: IdentityLinkStatus
    reason: string
    missingReason: string | null
    candidateCount: number
    conflictCandidates?: string[]
    isPreflightFailed?: boolean
  }

  function makePreflightResult(reason: string | null): LinkedSessionResult {
    return {
      file: null,
      confidence: 'unlinked',
      linkSource: 'none',
      linkedSessionId: null,
      status: 'failed_preflight',
      reason: 'dispatch_failed_preflight',
      missingReason: reason,
      candidateCount: 0,
      isPreflightFailed: true,
    }
  }

  function linkDispatchSession(
    dispatchId: string,
    terminalHandle: string | null,
    paneKey: string | null,
    assigneeOrcaSessionId: string | null,
    wsPath: string | null,
    providerHint: AgentProvider | null,
    startedAt: number | null,
    endedAt: number | null,
    mode: 'exact' | 'heuristic'
  ): LinkedSessionResult | null {
    const chainRoot = rootChainId(dispatchId, chainLinks)
    const canClaim = (f: ParsedSessionFile) => {
      const owner = claimedSessions.get(f.session.sessionId)
      return !owner || owner === chainRoot
    }

    if (mode === 'exact') {
      // Layer 1: hook_prompt binding (dispatchId -> sessionId, then terminal/pane -> sessionId)
      const exactBinding = bindings.dispatchToSession.get(dispatchId)
      if (exactBinding) {
        const f = lookup.bySessionId.get(exactBinding.sessionId) ?? null
        if (f) claimedSessions.set(f.session.sessionId, chainRoot)
        return {
          file: f,
          confidence: 'exact',
          linkSource: 'hook_prompt',
          linkedSessionId: exactBinding.sessionId,
          status: 'bound_exact',
          reason: 'live_hook_dispatch_binding',
          missingReason: f ? null : 'bound_session_log_not_indexed',
          candidateCount: 1,
        }
      }
      const termSid =
        (terminalHandle ? bindings.terminalToSession.get(terminalHandle) : undefined) ??
        (paneKey ? bindings.paneToSession.get(paneKey) : undefined)
      if (termSid) {
        const f = lookup.bySessionId.get(termSid) ?? null
        if (f) claimedSessions.set(f.session.sessionId, chainRoot)
        return {
          file: f,
          confidence: 'exact',
          linkSource: 'hook_prompt',
          linkedSessionId: termSid,
          status: 'bound_exact',
          reason: terminalHandle && bindings.terminalToSession.has(terminalHandle)
            ? 'live_hook_terminal_binding'
            : 'live_hook_pane_binding',
          missingReason: f ? null : 'bound_session_log_not_indexed',
          candidateCount: 1,
        }
      }

      // Layer 1b (Phase 0 discovery): Agy directory hash === sha256(assignee_orca_session_id).slice(0, 32)
      if (assigneeOrcaSessionId) {
        const hash = sha256Prefix32(assigneeOrcaSessionId)
        const agyCands = lookup.byAgyHash.get(hash)
        if (agyCands && agyCands.length > 0) {
          const picked = pickPrimaryAgyFile(agyCands, { startedAt, endedAt })
          claimedSessions.set(picked.session.sessionId, chainRoot)
          return {
            file: picked,
            confidence: 'exact',
            linkSource: 'agy_sha256',
            linkedSessionId: picked.session.sessionId,
            status: 'bound_exact',
            reason: 'agy_sha256_assignee_session_hash',
            missingReason: null,
            candidateCount: agyCands.length,
          }
        }
        // Layer 1c: Direct sessionId or recorded orcaSessionId match (works for Codex/Pi/Agy when native log carries Orca ID)
        const direct = lookup.bySessionId.get(assigneeOrcaSessionId) ?? lookup.byOrcaSessionId.get(assigneeOrcaSessionId)
        if (direct) {
          claimedSessions.set(direct.session.sessionId, chainRoot)
          return {
            file: direct,
            confidence: 'exact',
            linkSource: 'env_or_meta',
            linkedSessionId: direct.session.sessionId,
            status: 'bound_exact',
            reason: lookup.bySessionId.has(assigneeOrcaSessionId)
              ? 'direct_assignee_session_id'
              : 'recorded_orca_session_id',
            missingReason: null,
            candidateCount: 1,
          }
        }
      }
      return null
    }

    // Layer 3 fallback (historical): workspace + provider (if known) + time window overlap
    // Note: title & semantic meta are NEVER used to bind identity; they only supply roleEvidence.
    if (wsPath) {
      const wStart = startedAt ?? null
      const wEnd = endedAt ?? (wStart !== null ? wStart + 3_600_000 : null)
      const candidates: Array<{ file: ParsedSessionFile; isRoot: boolean; dist: number }> = []
      for (const f of lookup.bySessionId.values()) {
        if (providerHint && f.provider !== providerHint) continue
        if (!canClaim(f)) continue
        const cwd = normalizeWorktreePath(f.session.cwd)
        if (!cwd || !(cwd === wsPath || cwd.startsWith(wsPath + '/'))) continue
        const isRoot = !f.session.parentSessionId
        const sStart = f.session.startedAt ?? f.mtimeMs
        const sEnd = f.session.endedAt ?? f.mtimeMs
        if (wStart !== null && wEnd !== null) {
          if (sEnd < wStart - WINDOW_PAD_MS || sStart > wEnd + WINDOW_PAD_MS) continue
          const dist = Math.abs(sStart - wStart)
          candidates.push({ file: f, isRoot, dist })
        } else {
          candidates.push({ file: f, isRoot, dist: 0 })
        }
      }
      if (candidates.length > 0) {
        candidates.sort(
          (a, b) =>
            (b.isRoot ? 1 : 0) - (a.isRoot ? 1 : 0) ||
            a.dist - b.dist ||
            a.file.session.sessionId.localeCompare(b.file.session.sessionId)
        )
        const best = candidates[0]
        const competing = candidates.filter(
          (c) =>
            c.file.session.sessionId !== best.file.session.sessionId &&
            c.isRoot === best.isRoot &&
            Math.abs(c.dist - best.dist) <= HEURISTIC_CONFLICT_DELTA_MS
        )
        const isAmbiguous = competing.length > 0
        claimedSessions.set(best.file.session.sessionId, chainRoot)
        const conflictIds = isAmbiguous
          ? [best.file.session.sessionId, ...competing.map((c) => c.file.session.sessionId)].slice(0, 6)
          : undefined
        if (isAmbiguous) {
          warnings.push(
            `Dispatch ${dispatchId}: ${competing.length + 1} concurrent ${providerHint ?? best.file.provider} session candidates matched in ${shortWorkspaceLabel(wsPath)}; identity remains ambiguous (${conflictIds!.join(', ')}).`
          )
        }
        return {
          file: best.file,
          confidence: 'inferred',
          linkSource: 'heuristic',
          linkedSessionId: best.file.session.sessionId,
          status: isAmbiguous ? 'ambiguous' : 'inferred',
          reason: isAmbiguous
            ? 'heuristic_multiple_concurrent_candidates'
            : 'heuristic_workspace_provider_time_window',
          missingReason:
            providerHint === 'codex'
              ? 'codex_historical_lacks_native_orca_session_id_binding'
              : 'no_live_hook_or_native_session_id_binding',
          candidateCount: candidates.length,
          ...(conflictIds ? { conflictCandidates: conflictIds } : {}),
        }
      }
    }

    const missingReason = !wsPath
      ? 'missing_workspace_and_session_binding'
      : providerHint === 'codex'
        ? 'codex_historical_no_matching_session_in_window'
        : 'no_matching_session_in_workspace_window'
    return {
      file: null,
      confidence: 'unlinked',
      linkSource: 'none',
      linkedSessionId: null,
      status: 'unlinked',
      reason: 'unlinked',
      missingReason,
      candidateCount: 0,
    }
  }

  // Deterministic pre-pass: sort all unique dispatches chronologically (startedAt asc, primary before follow-up/retry, dispatchId asc)
  // so session claiming and shared-session primary attribution NEVER depend on snapshot.tasks ordering!
  const chronologicalSpecs = [...allDispatchSpecs].sort((a, b) => {
    const aStart = a.startedAt ?? Number.MAX_SAFE_INTEGER
    const bStart = b.startedAt ?? Number.MAX_SAFE_INTEGER
    if (aStart !== bStart) return aStart - bStart
    const aIsFollow = a.followUpOf || a.retryOf ? 1 : 0
    const bIsFollow = b.followUpOf || b.retryOf ? 1 : 0
    if (aIsFollow !== bIsFollow) return aIsFollow - bIsFollow
    return a.dispatchId.localeCompare(b.dispatchId)
  })

  const linkedByDispatchId = new Map<string, LinkedSessionResult>()
  // Pre-pass: isolate hard preflight failures before Pass 1 so they never claim sessions.
  for (const spec of chronologicalSpecs) {
    const preflight = detectPreflightFailure({
      worker: spec.worker,
      detail: spec.detail,
      workerDetail: spec.workerDetail,
      hasExactSession: true,
    })
    if (preflight.isPreflight) {
      linkedByDispatchId.set(spec.dispatchId, makePreflightResult(preflight.reason))
    }
  }
  // Pass 1: Bind all exact matches first so a heuristic dispatch can never steal an exact dispatch's session.
  for (const spec of chronologicalSpecs) {
    if (linkedByDispatchId.has(spec.dispatchId)) continue
    const exact = linkDispatchSession(
      spec.dispatchId,
      spec.worker?.agentTerminalHandle ?? null,
      spec.detail?.assignee_pane_key ?? null,
      spec.detail?.assignee_orca_session_id ?? (spec.worker ? extractOrcaSessionIdFromWorker(spec.worker) : null),
      spec.wsPath,
      spec.providerHint,
      spec.startedAt,
      spec.endedAt,
      'exact'
    )
    if (!exact) continue
    linkedByDispatchId.set(spec.dispatchId, exact)
    if (exact.file && !primaryNodeBySessionId.has(exact.file.session.sessionId)) {
      primaryNodeBySessionId.set(exact.file.session.sessionId, `disp:${spec.dispatchId}`)
    }
  }
  // Pass 2: Fall back to heuristic matching only for remaining dispatches (after isolating soft preflight failures).
  for (const spec of chronologicalSpecs) {
    if (linkedByDispatchId.has(spec.dispatchId)) continue
    const softPreflight = detectPreflightFailure({
      worker: spec.worker,
      detail: spec.detail,
      workerDetail: spec.workerDetail,
      hasExactSession: false,
    })
    if (softPreflight.isPreflight) {
      linkedByDispatchId.set(spec.dispatchId, makePreflightResult(softPreflight.reason))
      continue
    }
    const linked = linkDispatchSession(
      spec.dispatchId,
      spec.worker?.agentTerminalHandle ?? null,
      spec.detail?.assignee_pane_key ?? null,
      spec.detail?.assignee_orca_session_id ?? null,
      spec.wsPath,
      spec.providerHint,
      spec.startedAt,
      spec.endedAt,
      'heuristic'
    )!
    linkedByDispatchId.set(spec.dispatchId, linked)
    if (linked.file && !primaryNodeBySessionId.has(linked.file.session.sessionId)) {
      primaryNodeBySessionId.set(linked.file.session.sessionId, `disp:${spec.dispatchId}`)
    }
  }

  // Build Task -> Dispatch nodes
  const taskNodeMap = new Map<string, TreeNodeDto>()
  const taskParentMap = new Map<string, string | null>()

  for (const task of snapshot.tasks) {
    const taskId = task.id
    const deps = parseDepsField(task.deps)
    const taskMeta = resolveSemanticMeta({
      spec: task.spec ?? null,
      title: task.task_title ?? task.display_name ?? null,
    })
    const taskCreatedMs = parseTimestampMs(task.created_at)
    const taskCompletedMs = parseTimestampMs(task.completed_at)
    const taskParentId = task.parent_id ?? null
    taskParentMap.set(taskId, taskParentId)

    for (const depId of deps) {
      edges.push({ from: `task:${depId}`, to: `task:${taskId}`, type: 'dep', confidence: 'exact' })
    }

    const dispatchSpecs = dispatchesByTaskId.get(taskId) ?? []
    const dispatchNodes: TreeNodeDto[] = []
    for (const spec of dispatchSpecs) {
      const did = spec.dispatchId
      const w = spec.worker
      const dDetail = spec.detail
      const wd = spec.workerDetail
      const followUpOf = spec.followUpOf
      const retryOf = spec.retryOf
      const chainDepth = reworkCounts.get(did) ?? 0
      if (chainDepth > maxChainDepth) maxChainDepth = chainDepth
      if (followUpOf) {
        followUpCount++
        edges.push({ from: `disp:${followUpOf}`, to: `disp:${did}`, type: 'follow_up', confidence: 'exact' })
      }
      if (retryOf) {
        retryCount++
        edges.push({ from: `disp:${retryOf}`, to: `disp:${did}`, type: 'retry', confidence: 'exact' })
      }
      if (dDetail?.creator_orca_session_id) {
        const parentDid = dispatchByAssigneeOrca.get(dDetail.creator_orca_session_id)
        if (parentDid && parentDid !== did) {
          edges.push({ from: `disp:${parentDid}`, to: `disp:${did}`, type: 'coordinated_from', confidence: 'exact' })
        }
      }

      const wsPath = spec.wsPath
      const providerHint = spec.providerHint
      const dStart = spec.startedAt
      const dEnd = spec.endedAt
      const linked = linkedByDispatchId.get(did)!
      if (linked.isPreflightFailed) dispatchCounts.failedPreflight++
      else dispatchCounts[linked.confidence]++

      const nodeId = `disp:${did}`
      if (linked.file) {
        edges.push({
          from: nodeId,
          to: `sess:${linked.file.provider}:${linked.file.session.sessionId}`,
          type: 'session_link',
          confidence: linked.confidence,
        })
      }

      const canonicalPrimaryId = linked.file ? (primaryNodeBySessionId.get(linked.file.session.sessionId) ?? nodeId) : null
      const isSharedFollowUp = Boolean(linked.file && canonicalPrimaryId !== nodeId)
      if (linked.file && !isSharedFollowUp) {
        attributedSessionIds.add(linked.file.session.sessionId)
      }

      const fullMetrics = linked.file ? getMetrics(linked.file) : null
      const m = linked.file && !isSharedFollowUp ? fullMetrics : null
      const subagents =
        linked.file && !isSharedFollowUp
          ? buildSubagentSubtree(linked.file.session.sessionId, nodeId, new Set([linked.file.session.sessionId]), 1, subagentCtx)
          : []

      const effStart = dStart ?? m?.startedAt ?? null
      const effEnd = dEnd ?? m?.endedAt ?? null
      const ownTokens = m?.tokens ?? 0

      const pricingStatus: PricingCoverageStatus = linked.file
        ? evaluateFilePricingStatus(linked.file, opts?.pricing, getPricingMatch)
        : 'not_applicable'
      const usageAttribution: UsageAttributionDto = linked.isPreflightFailed
        ? {
            status: 'failed_preflight',
            attributedToNodeId: null,
            scope: 'none',
            sessionTotalTokens: null,
            sessionRequestCount: null,
            pricingStatus: 'not_applicable',
          }
        : !linked.file
        ? {
            status: 'unlinked_no_session',
            attributedToNodeId: null,
            scope: 'none',
            sessionTotalTokens: null,
            sessionRequestCount: null,
            pricingStatus: 'not_applicable',
          }
        : isSharedFollowUp
          ? {
              status: 'shared_session_rolled_up',
              attributedToNodeId: canonicalPrimaryId,
              scope: 'whole_session',
              sessionTotalTokens: fullMetrics?.tokens ?? 0,
              sessionRequestCount: fullMetrics?.requestCount ?? 0,
              pricingStatus,
            }
          : (fullMetrics?.requestCount ?? 0) === 0 && (fullMetrics?.tokens ?? 0) === 0
            ? {
                status: 'zero_requests',
                attributedToNodeId: nodeId,
                scope: 'whole_session',
                sessionTotalTokens: 0,
                sessionRequestCount: 0,
                pricingStatus: 'not_applicable',
              }
            : pricingStatus === 'unavailable'
              ? {
                  status: 'pricing_unavailable',
                  attributedToNodeId: nodeId,
                  scope: 'whole_session',
                  sessionTotalTokens: fullMetrics?.tokens ?? 0,
                  sessionRequestCount: fullMetrics?.requestCount ?? 0,
                  pricingStatus,
                }
              : {
                  status: 'attributed',
                  attributedToNodeId: nodeId,
                  scope: 'whole_session',
                  sessionTotalTokens: fullMetrics?.tokens ?? 0,
                  sessionRequestCount: fullMetrics?.requestCount ?? 0,
                  pricingStatus,
                }

      // Prefer real runtime status intervals when plausibly aligned with dispatch/session timestamps.
      // Keep raw uncompressed intervals for timing totals; compress with capSegments() only for display.
      const rtIntervals =
        (w?.agentTerminalHandle ? bindings.intervalsByTerminal.get(w.agentTerminalHandle) : undefined) ??
        (linked.linkedSessionId ? bindings.intervalsBySession.get(linked.linkedSessionId) : undefined)
      const usableRawRtSegs = resolveUsableRuntimeSegments(rtIntervals, effEnd ?? nowMs, m?.startedAt ?? effStart)

      const subStarts = subagents.map((c) => c.startedAt).filter((x): x is number => x !== null)
      const subEnds = subagents.map((c) => c.endedAt).filter((x): x is number => x !== null)
      const nodeStart =
        effStart !== null
          ? subStarts.length > 0
            ? Math.min(effStart, ...subStarts)
            : effStart
          : subStarts.length > 0
            ? Math.min(...subStarts)
            : null
      const nodeEnd =
        effEnd !== null
          ? subEnds.length > 0
            ? Math.max(effEnd, ...subEnds)
            : effEnd
          : subEnds.length > 0
            ? Math.max(...subEnds)
            : null

      let ownActiveIvs: TimeInterval[] = []
      let ownWaitIvs: TimeInterval[] = []
      let ownTiming: ReturnType<typeof summarizeIntervals>
      let nodeTiming: ReturnType<typeof summarizeIntervals>
      let segs: TimelineLane['segments']
      if (linked.isPreflightFailed) {
        ownActiveIvs = []
        ownWaitIvs = []
        ownTiming = { active: [], wait: [], activeMs: 0, waitMs: 0, wallMs: 0, idleMs: 0, rawSpanMs: 0 }
        nodeTiming = ownTiming
        nodeIntervals.set(nodeId, { active: [], wait: [] })
        segs = []
      } else {
        if (!isSharedFollowUp && m) {
          ownActiveIvs = [...m.activeIntervals]
          ownWaitIvs = [...m.waitIntervals]
          if (wd?.waitingOnHuman && effStart !== null && effEnd !== null && effEnd > effStart) {
            ownWaitIvs.push({ startMs: effStart, endMs: effEnd })
          }
        } else if (!isSharedFollowUp && usableRawRtSegs.length > 0) {
          for (const s of usableRawRtSegs) {
            if (s.kind === 'active') ownActiveIvs.push({ startMs: s.startMs, endMs: s.endMs })
            else ownWaitIvs.push({ startMs: s.startMs, endMs: s.endMs })
          }
        } else if (!isSharedFollowUp && !linked.file && effStart !== null && effEnd !== null && effEnd > effStart) {
          // Unlinked dispatch with no session log: retain its dispatch window as wait visibility
          ownWaitIvs.push({ startMs: effStart, endMs: effEnd })
        }

        ownTiming = summarizeIntervals(ownActiveIvs, ownWaitIvs, effStart, effEnd)
        const combinedActive: TimeInterval[] = [...ownTiming.active]
        const combinedWait: TimeInterval[] = [...ownTiming.wait]
        for (const ch of subagents) {
          const chIv = nodeIntervals.get(ch.id)
          if (chIv) {
            combinedActive.push(...chIv.active)
            combinedWait.push(...chIv.wait)
          }
        }
        nodeTiming = summarizeIntervals(combinedActive, combinedWait, nodeStart, nodeEnd)
        nodeIntervals.set(nodeId, { active: nodeTiming.active, wait: nodeTiming.wait })

        segs =
          !isSharedFollowUp && usableRawRtSegs.length > 0
            ? capSegments(usableRawRtSegs)
            : intervalsToTimelineSegments(ownTiming.active, ownTiming.wait)
      }

      const resolvedProvider = linked.file?.provider ?? providerHint ?? undefined
      laneOwnData.set(nodeId, {
        segments: segs,
        agent: resolvedProvider ? resolvedProvider.toUpperCase() : 'UNKNOWN',
        worktree: shortWorkspaceLabel(wsPath ?? normalizeWorktreePath(linked.file?.session.cwd)),
        startedAt: effStart,
        endedAt: effEnd,
        wallMs: ownTiming.wallMs,
        activeMs: ownTiming.activeMs,
        waitMs: ownTiming.waitMs,
        idleMs: ownTiming.idleMs,
        rawSpanMs: ownTiming.rawSpanMs,
        tokens: ownTokens,
      })

      const tokens = ownTokens + subagents.reduce((a, c) => a + c.tokens, 0)
      const requestCount = (m?.requestCount ?? 0) + subagents.reduce((a, c) => a + c.requestCount, 0)
      const resolvedModel = (fullMetrics?.primaryModel ?? w?.projection?.provider?.model ?? null) as string | null
      const dTitle = resolvedProvider
        ? `${friendlyProviderLabel(resolvedProvider)}${resolvedModel ? ` · ${resolvedModel}` : ''}`
        : `执行 ${did.slice(4, 10)}`

      const rawNativeRole = linked.file?.session.agentRole ?? w?.projection?.role ?? null
      const effectiveNativeRole =
        taskMeta?.role && normalizeSemanticRole(rawNativeRole) === 'coordinator'
          ? null
          : rawNativeRole
      const dispMeta = resolveSemanticMeta({
        spec: task.spec ?? null,
        title: task.task_title ?? task.display_name ?? null,
        nativeRole: effectiveNativeRole,
      })

      const linkEvidence: LinkEvidenceDto = {
        identityEvidence: {
          status: linked.status,
          confidence: linked.confidence,
          linkSource: linked.linkSource,
          reason: linked.reason,
          missingReason: linked.missingReason,
          candidateCount: linked.candidateCount,
          ...(linked.conflictCandidates ? { conflictCandidates: linked.conflictCandidates } : {}),
        },
      }

      const lastFailure = sanitizeSingleLine(dDetail?.last_failure, 160)
      const terminationReason = sanitizeSingleLine(dDetail?.termination_reason, 160)
      const lastError = sanitizeSingleLine(wd?.lastError, 160)
      const preflightReason: FailureSummaryDto['preflightReason'] = linked.isPreflightFailed
        ? ((linked.missingReason as FailureSummaryDto['preflightReason']) ?? 'failed_preflight')
        : null
      const failureSummary: FailureSummaryDto | null =
        linked.isPreflightFailed || lastFailure || terminationReason || lastError
          ? {
              preflightReason,
              lastFailure,
              terminationReason,
              lastError,
            }
          : null

      const dNode: TreeNodeDto = {
        id: nodeId,
        parentId: `task:${taskId}`,
        kind: 'dispatch',
        title: dTitle,
        status: linked.isPreflightFailed
          ? 'failed_preflight'
          : (wd?.state ?? w?.dispatchStatus ?? dDetail?.status ?? w?.workerState ?? 'unknown'),
        ...(linked.isPreflightFailed ? { failedPreflight: true } : {}),
        ...(failureSummary ? { failureSummary } : {}),
        confidence: linked.confidence,
        linkSource: linked.linkSource,
        reworkCount: chainDepth,
        chainDepth,
        isFollowUp: Boolean(followUpOf),
        isRetry: Boolean(retryOf),
        followUpOf: followUpOf ? `disp:${followUpOf}` : null,
        retryOf: retryOf ? `disp:${retryOf}` : null,
        deps: [],
        startedAt: nodeStart,
        endedAt: nodeEnd,
        wallMs: nodeTiming.wallMs,
        activeMs: nodeTiming.activeMs,
        waitMs: nodeTiming.waitMs,
        idleMs: nodeTiming.idleMs,
        rawSpanMs: nodeTiming.rawSpanMs,
        tokens,
        requestCount,
        sessionId: linked.linkedSessionId,
        workspacePath: wsPath ?? normalizeWorktreePath(linked.file?.session.cwd),
        waitingOnHuman: wd?.waitingOnHuman ?? null,
        linkEvidence,
        usageAttribution,
        ...(extractSessionWatermark(linked.file) ?? {}),
        children: subagents,
      }
      if (isSharedFollowUp) {
        dNode.subtitle = `已计入共享会话 ${canonicalPrimaryId}（Tokens 已合计至首次执行，避免重复统计）`
      }
      if (resolvedProvider) dNode.provider = resolvedProvider
      if (resolvedModel) {
        dNode.model = resolvedModel
      }
      if (dispMeta) dNode.meta = dispMeta
      dispatchNodes.push(dNode)
      edges.push({ from: `task:${taskId}`, to: nodeId, type: 'contains', confidence: 'exact' })
    }

    const tNode: TreeNodeDto = {
      id: `task:${taskId}`,
      parentId: taskParentId ? `task:${taskParentId}` : `run:${snapshot.run.id}`,
      kind: 'task',
      title: task.display_name || task.task_title || taskId,
      status: task.status ?? 'unknown',
      confidence: worstOrBestConfidence(dispatchNodes),
      linkSource: 'derived',
      reworkCount: dispatchNodes.reduce((a, d) => Math.max(a, d.reworkCount), 0),
      isFollowUp: dispatchNodes.some((d) => d.isFollowUp),
      isRetry: dispatchNodes.some((d) => d.isRetry),
      followUpOf: null,
      retryOf: null,
      deps: deps.map((d) => `task:${d}`),
      startedAt: taskCreatedMs,
      endedAt: taskCompletedMs,
      wallMs: 0,
      activeMs: 0,
      waitMs: 0,
      tokens: 0,
      requestCount: 0,
      sessionId: null,
      workspacePath: dispatchNodes.find((d) => d.workspacePath)?.workspacePath ?? null,
      waitingOnHuman: dispatchNodes.find((d) => d.waitingOnHuman)?.waitingOnHuman ?? null,
      children: dispatchNodes,
    }
    const primaryDisp = dispatchNodes.find((d) => d.provider) ?? dispatchNodes[0]
    if (primaryDisp?.provider) tNode.provider = primaryDisp.provider
    if (primaryDisp?.model) tNode.model = primaryDisp.model
    if (taskMeta) {
      tNode.meta =
        !taskMeta.role && primaryDisp?.meta?.role ? { ...taskMeta, role: primaryDisp.meta.role } : taskMeta
    } else if (primaryDisp?.meta?.role) {
      tNode.meta = { source: primaryDisp.meta.source, role: primaryDisp.meta.role }
    }
    taskNodeMap.set(taskId, tNode)
  }

  // Nest tasks by parent_id when parent exists in this Run
  const rootChildren: TreeNodeDto[] = []
  for (const [taskId, tNode] of taskNodeMap.entries()) {
    const pid = taskParentMap.get(taskId) ?? null
    if (pid && taskNodeMap.has(pid) && pid !== taskId) {
      taskNodeMap.get(pid)!.children.push(tNode)
      edges.push({ from: `task:${pid}`, to: tNode.id, type: 'parent_task', confidence: 'exact' })
    } else {
      tNode.parentId = `run:${snapshot.run.id}`
      rootChildren.push(tNode)
      edges.push({ from: `run:${snapshot.run.id}`, to: tNode.id, type: 'contains', confidence: 'exact' })
    }
  }

  // Bottom-up rollup of task metrics and chronological child sorting
  function rollup(node: TreeNodeDto): void {
    for (const ch of node.children) rollup(ch)
    if (node.children.length > 1) {
      node.children.sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity))
    }
    if (node.kind === 'task' || node.kind === 'run') {
      const ch = node.children
      if (ch.length > 0) {
        const starts = ch.map((c) => c.startedAt).filter((x): x is number => x !== null)
        const ends = ch.map((c) => c.endedAt).filter((x): x is number => x !== null)
        if (starts.length > 0) {
          const minChildStart = Math.min(...starts)
          node.startedAt = node.startedAt === null ? minChildStart : Math.min(node.startedAt, minChildStart)
        }
        if (ends.length > 0) {
          const maxChildEnd = Math.max(...ends)
          node.endedAt = node.endedAt === null ? maxChildEnd : Math.max(node.endedAt, maxChildEnd)
        }
        node.tokens = ch.reduce((a, c) => a + c.tokens, 0)
        node.requestCount = ch.reduce((a, c) => a + c.requestCount, 0)
        const combinedActive: TimeInterval[] = []
        const combinedWait: TimeInterval[] = []
        for (const c of ch) {
          const cIv = nodeIntervals.get(c.id)
          if (cIv) {
            combinedActive.push(...cIv.active)
            combinedWait.push(...cIv.wait)
          }
        }
        const timing = summarizeIntervals(combinedActive, combinedWait, node.startedAt, node.endedAt)
        nodeIntervals.set(node.id, { active: timing.active, wait: timing.wait })
        node.activeMs = timing.activeMs
        node.waitMs = timing.waitMs
        node.wallMs = timing.wallMs
        node.idleMs = timing.idleMs
        node.rawSpanMs = timing.rawSpanMs
        if (node.kind === 'task') {
          node.confidence = worstOrBestConfidence(ch)
        }
      } else if (node.startedAt !== null && node.endedAt !== null) {
        const rawSpan = Math.max(0, Math.round(node.endedAt - node.startedAt))
        nodeIntervals.set(node.id, { active: [], wait: [] })
        node.activeMs = 0
        node.waitMs = 0
        node.wallMs = 0
        node.idleMs = rawSpan
        node.rawSpanMs = rawSpan
      } else {
        nodeIntervals.set(node.id, { active: [], wait: [] })
        node.idleMs = 0
        node.rawSpanMs = 0
      }
    }
  }

  const runMeta = parseRunObjectiveMeta(snapshot.run.objective ?? null)
  const runNode: TreeNodeDto = {
    id: `run:${snapshot.run.id}`,
    parentId: null,
    kind: 'run',
    title: snapshot.run.objective || snapshot.run.id,
    status: 'active',
    confidence: 'unlinked',
    linkSource: 'none',
    reworkCount: rootChildren.reduce((a, c) => Math.max(a, c.reworkCount), 0),
    chainDepth: maxChainDepth,
    isFollowUp: false,
    isRetry: false,
    followUpOf: null,
    retryOf: null,
    deps: [],
    startedAt: parseTimestampMs(snapshot.run.created_at),
    endedAt: parseTimestampMs(snapshot.run.updated_at),
    wallMs: 0,
    activeMs: 0,
    waitMs: 0,
    tokens: 0,
    requestCount: 0,
    sessionId: null,
    workspacePath: rootChildren.find((c) => c.workspacePath)?.workspacePath ?? null,
    waitingOnHuman: null,
    children: rootChildren,
  }
  if (runMeta) runNode.meta = runMeta
  rollup(runNode)
  const runWindowStart = runNode.startedAt
  const runWindowEnd = runNode.endedAt

  const workerHookClaimedSids = new Set<string>()
  for (const b of bindings.dispatchToSession.values()) {
    if (b.sessionId) workerHookClaimedSids.add(b.sessionId)
  }
  const externalWorkerClaimedSids = opts?.externalWorkerClaimedSessionIds
  const TERMINAL_WORK_STATUS_RE =
    /completed|succeeded|failed|cancelled|canceled|done|aborted|stopped|closed/i
  const isTaskOpenWork = (t: RunSnapshot['tasks'][number]): boolean => {
    if (parseTimestampMs(t.completed_at) !== null) return false
    const status = typeof t.status === 'string' ? t.status.trim() : ''
    if (status.length > 0) return !TERMINAL_WORK_STATUS_RE.test(status)
    const specs = dispatchesByTaskId.get(t.id)
    if (specs && specs.length > 0) {
      return specs.some((s) => {
        if (s.detail) {
          if (parseTimestampMs(s.detail.completed_at) !== null) return false
          const dStatus = typeof s.detail.status === 'string' ? s.detail.status.trim() : ''
          return dStatus.length === 0 || !TERMINAL_WORK_STATUS_RE.test(dStatus)
        }
        if (s.endedAt !== null) return false
        const wStatus = (s.worker?.dispatchStatus ?? s.worker?.workerState ?? '').trim()
        return wStatus.length === 0 || !TERMINAL_WORK_STATUS_RE.test(wStatus)
      })
    }
    return false
  }
  const runHasOpenWork = snapshot.tasks.some(isTaskOpenWork)
  const isActiveRun = runWindowStart !== null && (runHasOpenWork || runWindowEnd === null)
  // Single consistent active Run end time shared across AGY eligibility, published runOut.endedAt (Retro/allocation), and #12 gate clipping.
  const effectiveRunWindowEnd: number | null =
    runWindowStart === null
      ? runWindowEnd
      : isActiveRun
        ? Math.max(runWindowEnd ?? runWindowStart, nowMs)
        : Math.max(runWindowStart, runWindowEnd!)
  const excludedAgyCoordSids = new Set<string>()

  function compareAgyCreatorFiles(a: ParsedSessionFile, b: ParsedSessionFile): number {
    const ab = fileTimeBounds(a)
    const bb = fileTimeBounds(b)
    return (
      (ab.start ?? a.mtimeMs) - (bb.start ?? b.mtimeMs) ||
      (ab.end ?? a.mtimeMs) - (bb.end ?? b.mtimeMs) ||
      a.session.sessionId.localeCompare(b.session.sessionId)
    )
  }

  function classifyAgyCreatorCandidate(
    f: ParsedSessionFile,
    winStart: number | null,
    effectiveWinEnd: number | null
  ): 'exclude' | 'include' | 'untimed_eligible' {
    const sid = f.session.sessionId
    if (f.session.parentSessionId || lookup.parentIdBySessionId.has(sid)) return 'exclude'
    if (
      claimedSessions.has(sid) ||
      workerHookClaimedSids.has(sid) ||
      Boolean(externalWorkerClaimedSids?.has(sid))
    ) {
      return 'exclude'
    }
    const coordIds = (f.session.coordinatedRunIds ?? []).filter((id) => Boolean(id) && id !== 'run_unbound')
    if (coordIds.length > 0 && !coordIds.includes(snapshot.run.id)) {
      return 'exclude'
    }
    const bounds = fileTimeBounds(f)
    const fStart = bounds.start ?? f.mtimeMs
    const fEnd = bounds.end ?? f.mtimeMs
    if (winStart !== null && effectiveWinEnd !== null) {
      const overlaps =
        fEnd <= fStart || effectiveWinEnd <= winStart
          ? fEnd >= winStart && fStart <= effectiveWinEnd
          : fEnd > winStart && fStart < effectiveWinEnd
      return overlaps ? 'include' : 'exclude'
    }
    if (winStart !== null) {
      return fEnd >= winStart ? 'include' : 'exclude'
    }
    if (effectiveWinEnd !== null) {
      return fStart <= effectiveWinEnd ? 'include' : 'exclude'
    }
    return 'untimed_eligible'
  }

  // Resolve coordinator session(s) and handover history for root run node (I-02 / #11)
  function resolveCreatorSessions(
    creatorId: string,
    winStart: number | null,
    effectiveWinEnd: number | null
  ): {
    files: ParsedSessionFile[]
    linkSource: DispatchNode['linkSource']
    reason: string
    candidateCount: number
  } {
    const hash = sha256Prefix32(creatorId)
    const agyCands = lookup.byAgyHash.get(hash)
    if (agyCands && agyCands.length > 0) {
      const dedupedBySid = new Map<string, ParsedSessionFile>()
      for (const raw of agyCands) {
        const sid = raw.session.sessionId
        if (!dedupedBySid.has(sid)) {
          dedupedBySid.set(sid, lookup.bySessionId.get(sid) ?? raw)
        }
      }
      const matched: ParsedSessionFile[] = []
      const untimedEligible: ParsedSessionFile[] = []
      for (const f of dedupedBySid.values()) {
        const verdict = classifyAgyCreatorCandidate(f, winStart, effectiveWinEnd)
        if (verdict === 'include') matched.push(f)
        else if (verdict === 'untimed_eligible') untimedEligible.push(f)
        else excludedAgyCoordSids.add(f.session.sessionId)
      }
      if (matched.length === 0 && untimedEligible.length > 0) {
        matched.push(pickPrimaryAgyFile(untimedEligible))
      }
      if (matched.length === 0) {
        return {
          files: [],
          linkSource: 'none',
          reason: 'coordinator_creator_unresolved',
          candidateCount: 0,
        }
      }
      matched.sort(compareAgyCreatorFiles)
      return {
        files: matched,
        linkSource: 'agy_sha256',
        reason: 'coordinator_creator_agy_sha256',
        candidateCount: matched.length,
      }
    }
    const direct = lookup.bySessionId.get(creatorId) ?? lookup.byOrcaSessionId.get(creatorId) ?? null
    if (direct) {
      return {
        files: [direct],
        linkSource: 'env_or_meta',
        reason: lookup.bySessionId.has(creatorId)
          ? 'coordinator_creator_session_id'
          : 'coordinator_creator_orca_session_id',
        candidateCount: 1,
      }
    }
    return {
      files: [],
      linkSource: 'none',
      reason: 'coordinator_creator_unresolved',
      candidateCount: 0,
    }
  }

  function inferProviderFromHandle(handle: string | null): AgentProvider | null {
    if (!handle) return null
    if (/codex/i.test(handle)) return 'codex'
    if (/\bagy\b|antigravity/i.test(handle)) return 'agy'
    if (/\bpi\b/i.test(handle)) return 'pi'
    return null
  }

  const coordHandle = snapshot.run.coordinator_handle ?? null
  const creatorCounts = new Map<string, number>()
  const creatorPaneKeyByOrcaId = new Map<string, string>()
  for (const d of snapshot.dispatchesByTask.values()) {
    const cid = d.creator_orca_session_id
    if (cid && !dispatchByAssigneeOrca.has(cid)) {
      creatorCounts.set(cid, (creatorCounts.get(cid) ?? 0) + 1)
      if (d.creator_pane_key && !creatorPaneKeyByOrcaId.has(cid)) {
        creatorPaneKeyByOrcaId.set(cid, d.creator_pane_key)
      }
    }
  }
  const sortedCreators = [...creatorCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([cid]) => cid)
  const topCreator = sortedCreators[0] ?? null
  const creatorAgent = topCreator ? (snapshot.creatorsByOrcaSessionId?.get(topCreator) ?? null) : null
  const creatorProv = normalizeProvider(creatorAgent?.agent)
  const creatorWs = workspacePathFromProjection(creatorAgent?.worktreeId)

  // Authoritative coordinator resolution ladder (collects all exact relay coordinators, never heuristic bystanders):
  // 1. explicit handle -> 2. creator pane hook -> 3. creator agy_sha256/direct ->
  // 4. worker.coordinatedFrom handle -> 5. transcript coordinatedRunIds -> 6. creatorAgent heuristic fallback (single only)
  interface ResolvedExactCoord {
    file: ParsedSessionFile
    linkSource: DispatchNode['linkSource']
    reason: string
    handle: string | null
    candidateCount: number
  }
  const exactCoords: ResolvedExactCoord[] = []
  const exactCoordBySid = new Map<string, ResolvedExactCoord>()
  const exactCoordStrength = (linkSource: DispatchNode['linkSource']): number => {
    if (linkSource === 'hook_prompt') return 3
    if (linkSource === 'agy_sha256') return 2
    if (linkSource === 'env_or_meta') return 1
    return 0
  }
  const addExactCoord = (entry: ResolvedExactCoord): 'added' | 'merged' | 'rejected' => {
    const canonical = lookup.bySessionId.get(entry.file.session.sessionId) ?? entry.file
    const sid = canonical.session.sessionId
    if (canonical.provider === 'agy') {
      const verdict = classifyAgyCreatorCandidate(canonical, runWindowStart, effectiveRunWindowEnd)
      if (verdict === 'exclude') {
        excludedAgyCoordSids.add(sid)
        return 'rejected'
      }
    }
    const existing = exactCoordBySid.get(sid)
    if (existing) {
      if (exactCoordStrength(entry.linkSource) > exactCoordStrength(existing.linkSource)) {
        existing.linkSource = entry.linkSource
        existing.reason = entry.reason
      }
      if (!existing.handle && entry.handle) {
        existing.handle = entry.handle
      }
      existing.candidateCount = Math.max(existing.candidateCount, entry.candidateCount)
      return 'merged'
    }
    const normalized: ResolvedExactCoord = { ...entry, file: canonical }
    exactCoordBySid.set(sid, normalized)
    exactCoords.push(normalized)
    return 'added'
  }

  let coordFile: ParsedSessionFile | null = null
  let coordConfidence: LinkConfidence = 'unlinked'
  let coordStatus: IdentityLinkStatus = 'missing'
  let coordLinkSource: DispatchNode['linkSource'] = 'none'
  let coordReason = 'coordinator_unresolved'
  let coordMissingReason: string | null = null
  let coordCandidateCount = 0
  let coordConflictCandidates: string[] | undefined

  if (coordHandle) {
    const boundSid = bindings.terminalToSession.get(coordHandle)
    if (boundSid) {
      const f = lookup.bySessionId.get(boundSid) ?? null
      if (f) {
        addExactCoord({
          file: f,
          linkSource: 'hook_prompt',
          reason: 'coordinator_terminal_hook_binding',
          handle: coordHandle,
          candidateCount: 1,
        })
      } else {
        coordLinkSource = 'hook_prompt'
        coordReason = 'coordinator_terminal_hook_binding'
        coordCandidateCount = 1
        coordMissingReason = 'coordinator_bound_session_not_indexed'
      }
    }
  }
  let hadAgyCreatorHashEvidence = false
  for (const cid of sortedCreators) {
    const cAgent = snapshot.creatorsByOrcaSessionId?.get(cid) ?? null
    const paneSid = findPaneSessionForOrcaId(
      bindings,
      cid,
      cAgent?.paneKey ?? creatorPaneKeyByOrcaId.get(cid) ?? null
    )
    const agyHashCands = lookup.byAgyHash.get(sha256Prefix32(cid))
    if (agyHashCands && agyHashCands.length > 0) {
      hadAgyCreatorHashEvidence = true
      const res = resolveCreatorSessions(cid, runWindowStart, effectiveRunWindowEnd)
      for (const f of res.files) {
        addExactCoord({
          file: f,
          linkSource: res.linkSource,
          reason: res.reason,
          handle: null,
          candidateCount: res.candidateCount,
        })
      }
      if (paneSid) {
        const paneFile = lookup.bySessionId.get(paneSid) ?? null
        if (paneFile) {
          addExactCoord({
            file: paneFile,
            linkSource: 'hook_prompt',
            reason: 'coordinator_creator_pane_hook_binding',
            handle: null,
            candidateCount: 1,
          })
        }
      }
      continue
    }
    if (paneSid) {
      const f = lookup.bySessionId.get(paneSid) ?? null
      if (f) {
        const outcome = addExactCoord({
          file: f,
          linkSource: 'hook_prompt',
          reason: 'coordinator_creator_pane_hook_binding',
          handle: null,
          candidateCount: 1,
        })
        if (outcome !== 'rejected' && f.provider !== 'agy') continue
      }
    }
    const res = resolveCreatorSessions(cid, runWindowStart, effectiveRunWindowEnd)
    for (const f of res.files) {
      addExactCoord({
        file: f,
        linkSource: res.linkSource,
        reason: res.reason,
        handle: null,
        candidateCount: res.candidateCount,
      })
    }
  }
  for (const w of snapshot.workers) {
    if (!w.coordinatedFrom) continue
    const boundSid = bindings.terminalToSession.get(w.coordinatedFrom)
    if (!boundSid) continue
    const f = lookup.bySessionId.get(boundSid) ?? null
    if (f) {
      addExactCoord({
        file: f,
        linkSource: 'hook_prompt',
        reason: 'coordinator_from_terminal_hook_binding',
        handle: w.coordinatedFrom,
        candidateCount: 1,
      })
    }
  }
  // Deduplicate transcript command candidates by sessionId (preferring canonical file) WITHOUT dropping
  // dispatch-shared or external-parent sessions for non-AGY relays; AGY candidates obey strict eligibility in addExactCoord.
  const cmdCandBySid = new Map<string, ParsedSessionFile>()
  for (const rawCand of lookup.byCoordinatedRunId.get(snapshot.run.id) ?? []) {
    const sid = rawCand.session.sessionId
    if (!cmdCandBySid.has(sid)) {
      cmdCandBySid.set(sid, lookup.bySessionId.get(sid) ?? rawCand)
    }
  }
  const cmdCands = [...cmdCandBySid.values()]
  if (cmdCands.length > 0) {
    const scored = cmdCands
      .map((f) => {
        const unclaimed = claimedSessions.has(f.session.sessionId) ? 0 : 1
        const isRoot = !f.session.parentSessionId ? 1 : 0
        const provMatch = creatorProv ? (f.provider === creatorProv ? 1 : 0) : 0
        const cwd = normalizeWorktreePath(f.session.cwd)
        const wsMatch = creatorWs && cwd ? (cwd === creatorWs || cwd.startsWith(creatorWs + '/') ? 1 : 0) : 0
        const bounds = fileTimeBounds(f)
        const sStart = bounds.start ?? f.mtimeMs
        const sEnd = bounds.end ?? f.mtimeMs
        const overlaps =
          runWindowStart !== null
            ? sEnd >= runWindowStart - WINDOW_PAD_MS &&
              sStart <= (effectiveRunWindowEnd ?? runWindowStart + 3_600_000) + WINDOW_PAD_MS
              ? 1
              : 0
            : 0
        const dist = runWindowStart !== null ? Math.abs(sStart - runWindowStart) : 0
        return { file: f, unclaimed, isRoot, provMatch, wsMatch, overlaps, dist }
      })
      .sort(
        (a, b) =>
          b.unclaimed - a.unclaimed ||
          b.isRoot - a.isRoot ||
          b.provMatch - a.provMatch ||
          b.wsMatch - a.wsMatch ||
          b.overlaps - a.overlaps ||
          a.dist - b.dist ||
          a.file.session.sessionId.localeCompare(b.file.session.sessionId)
      )
    for (const cand of scored) {
      addExactCoord({
        file: cand.file,
        linkSource: 'env_or_meta',
        reason: 'coordinator_transcript_orchestration_cmd',
        handle: null,
        candidateCount: cmdCands.length,
      })
    }
  }
  // Sort surviving AGY roots chronologically before finalizing primary and coordinatorLinks order.
  const agyCoordIndices: number[] = []
  const agyCoordEntries: ResolvedExactCoord[] = []
  for (let i = 0; i < exactCoords.length; i++) {
    if (exactCoords[i].file.provider === 'agy') {
      agyCoordIndices.push(i)
      agyCoordEntries.push(exactCoords[i])
    }
  }
  if (agyCoordEntries.length > 1) {
    agyCoordEntries.sort((a, b) => compareAgyCreatorFiles(a.file, b.file))
    for (let k = 0; k < agyCoordIndices.length; k++) {
      exactCoords[agyCoordIndices[k]] = agyCoordEntries[k]
    }
  }
  if (exactCoords.length > 0) {
    const primary = exactCoords[0]
    coordFile = primary.file
    coordConfidence = 'exact'
    coordStatus = 'bound_exact'
    coordLinkSource = primary.linkSource
    coordReason = primary.reason
    coordCandidateCount = Math.max(primary.candidateCount, exactCoords.length)
  }
  if (!coordFile && !hadAgyCreatorHashEvidence && creatorAgent && creatorWs) {
    const metaCands: Array<{ file: ParsedSessionFile; titleMatch: number; updatedDist: number; startDist: number }> = []
    for (const f of lookup.bySessionId.values()) {
      const sid = f.session.sessionId
      if (
        claimedSessions.has(sid) ||
        workerHookClaimedSids.has(sid) ||
        Boolean(externalWorkerClaimedSids?.has(sid)) ||
        excludedAgyCoordSids.has(sid)
      ) {
        continue
      }
      if (f.session.parentSessionId || lookup.parentIdBySessionId.has(sid)) continue
      if (creatorProv && f.provider !== creatorProv) continue
      const cwd = normalizeWorktreePath(f.session.cwd)
      if (!cwd || !(cwd === creatorWs || cwd.startsWith(creatorWs + '/'))) continue
      const bounds = fileTimeBounds(f)
      const fStart = bounds.start ?? f.mtimeMs
      const fEnd = bounds.end ?? f.mtimeMs
      const wStart = runWindowStart
      const wEnd = effectiveRunWindowEnd ?? (wStart !== null ? wStart + 3_600_000 : null)
      const overlapsRun =
        wStart !== null && wEnd !== null
          ? fEnd >= wStart - WINDOW_PAD_MS && fStart <= wEnd + WINDOW_PAD_MS
          : false
      const nearUpdated =
        creatorAgent.updatedAt !== null && creatorAgent.updatedAt !== undefined
          ? Math.abs(fEnd - creatorAgent.updatedAt) <= 600_000
          : false
      if (wStart !== null && !overlapsRun && !nearUpdated) continue
      const titleMatch = matchesCreatorTitle(creatorAgent.title, f.session.title) ? 1 : 0
      const updatedDist =
        creatorAgent.updatedAt !== null && creatorAgent.updatedAt !== undefined
          ? Math.abs(fEnd - creatorAgent.updatedAt)
          : 0
      const startDist = wStart !== null ? Math.abs(fStart - wStart) : 0
      metaCands.push({ file: f, titleMatch, updatedDist, startDist })
    }
    if (metaCands.length > 0) {
      metaCands.sort(
        (a, b) =>
          b.titleMatch - a.titleMatch ||
          a.updatedDist - b.updatedDist ||
          a.startDist - b.startDist ||
          a.file.session.sessionId.localeCompare(b.file.session.sessionId)
      )
      const best = metaCands[0]
      const competing = metaCands.filter(
        (c) =>
          c.file.session.sessionId !== best.file.session.sessionId &&
          c.titleMatch === best.titleMatch &&
          Math.abs(c.updatedDist - best.updatedDist) <= HEURISTIC_CONFLICT_DELTA_MS
      )
      const isAmbiguous = competing.length > 0
      coordFile = best.file
      coordConfidence = 'inferred'
      coordStatus = isAmbiguous ? 'ambiguous' : 'inferred'
      coordLinkSource = 'heuristic'
      coordReason = isAmbiguous
        ? 'coordinator_orca_agent_metadata_ambiguous'
        : 'coordinator_orca_agent_metadata'
      coordCandidateCount = metaCands.length
      if (isAmbiguous) {
        coordConflictCandidates = [
          best.file.session.sessionId,
          ...competing.map((c) => c.file.session.sessionId),
        ].slice(0, 6)
      }
    }
  }

  const hasAnyCoordSignal =
    Boolean(coordHandle) ||
    Boolean(creatorAgent) ||
    Boolean(coordFile) ||
    allDispatchSpecs.some((s) =>
      Boolean(
        (s.detail?.creator_orca_session_id && !dispatchByAssigneeOrca.has(s.detail.creator_orca_session_id)) ||
          s.worker?.coordinatedFrom
      )
    )

  let resolvedRunProvider: AgentProvider | null =
    coordFile?.provider ?? creatorProv ?? inferProviderFromHandle(coordHandle)
  if (!resolvedRunProvider) {
    for (const w of snapshot.workers) {
      const p = inferProviderFromHandle(w.coordinatedFrom ?? null)
      if (p) {
        resolvedRunProvider = p
        break
      }
    }
  }
  if (!resolvedRunProvider) {
    const childProviders = new Set<AgentProvider>()
    let firstChildProv: AgentProvider | null = null
    for (const c of rootChildren) {
      if (c.provider) {
        childProviders.add(c.provider)
        if (!firstChildProv) firstChildProv = c.provider
      }
    }
    if (childProviders.size === 0) {
      for (const w of snapshot.workers) {
        const p = normalizeProvider(w.projection?.provider?.id)
        if (p) {
          childProviders.add(p)
          if (!firstChildProv) firstChildProv = p
        }
      }
    }
    if (firstChildProv) resolvedRunProvider = firstChildProv
  }

  if (!coordFile && !coordMissingReason) {
    if (!hasAnyCoordSignal) {
      coordMissingReason = 'no_coordinator_handle_or_creator_session'
    } else if (resolvedRunProvider === 'codex') {
      coordMissingReason = 'codex_coordinator_historical_no_terminal_binding'
    } else {
      coordMissingReason = 'coordinator_session_not_resolved_in_historical_replay'
    }
  }

  const coordWs = normalizeWorktreePath(coordFile?.session.cwd) ?? creatorWs
  if (coordWs) runNode.workspacePath = coordWs

  const coordinatorLinks: CoordinatorLinkDto[] | undefined =
    exactCoords.length > 0
      ? exactCoords.map((entry, idx) => ({
          status: 'bound_exact',
          confidence: 'exact',
          linkSource: entry.linkSource,
          sessionId: entry.file.session.sessionId,
          handle: idx === 0 ? (entry.handle ?? coordHandle) : entry.handle,
          provider: entry.file.provider,
          reason: entry.reason,
          missingReason: null,
          candidateCount: Math.max(entry.candidateCount, exactCoords.length),
          ...(extractSessionWatermark(entry.file) ?? {}),
        }))
      : undefined

  const coordinatorLink: CoordinatorLinkDto = coordinatorLinks
    ? coordinatorLinks[0]
    : {
        status: coordFile ? coordStatus : 'missing',
        confidence: coordFile ? coordConfidence : 'unlinked',
        linkSource: coordFile ? coordLinkSource : 'none',
        sessionId: coordFile?.session.sessionId ?? null,
        handle: coordHandle,
        provider: coordFile?.provider ?? resolvedRunProvider,
        reason: coordFile ? coordReason : 'coordinator_unresolved',
        missingReason: coordFile ? null : coordMissingReason,
        candidateCount: coordCandidateCount,
        ...(coordFile && coordConflictCandidates ? { conflictCandidates: coordConflictCandidates } : {}),
        ...(extractSessionWatermark(coordFile) ?? {}),
      }

  runNode.confidence = coordinatorLink.confidence
  runNode.linkSource = coordinatorLink.linkSource
  runNode.linkEvidence = {
    identityEvidence: {
      status: coordinatorLink.status,
      confidence: coordinatorLink.confidence,
      linkSource: coordinatorLink.linkSource,
      reason: coordinatorLink.reason,
      missingReason: coordinatorLink.missingReason,
      candidateCount: coordinatorLink.candidateCount,
      ...(coordinatorLink.conflictCandidates ? { conflictCandidates: coordinatorLink.conflictCandidates } : {}),
    },
  }

  const coordFilesToProcess: ParsedSessionFile[] =
    exactCoords.length > 0 ? exactCoords.map((e) => e.file) : coordFile ? [coordFile] : []
  const coordScopedSessionIds = new Set<string>(coordFilesToProcess.map((cf) => cf.session.sessionId))

  if (coordFilesToProcess.length > 0) {
    const primaryCoord = coordFilesToProcess[0]
    runNode.provider = primaryCoord.provider
    runNode.sessionId = primaryCoord.session.sessionId
    const coordWm = extractSessionWatermark(lookup.bySessionId.get(primaryCoord.session.sessionId) ?? primaryCoord)
    if (coordWm) Object.assign(runNode, coordWm)

    const attributedCoordFiles: ParsedSessionFile[] = []
    for (const cf of coordFilesToProcess) {
      const sid = cf.session.sessionId
      if (attributedSessionIds.has(sid)) continue
      attributedSessionIds.add(sid)
      attributedCoordFiles.push(lookup.bySessionId.get(sid) ?? cf)
    }

    if (attributedCoordFiles.length > 0) {
      let totalCoordTokens = 0
      let totalCoordRequests = 0
      const coordActiveIvs: TimeInterval[] = []
      const coordWaitIvs: TimeInterval[] = []
      const singleCoordDisplaySegs: TimelineSegment[] = []
      let minCoordStart: number | null = null
      let maxCoordEnd: number | null = null
      let pricingFull = 0
      let pricingPartial = 0
      let pricingUnavail = 0
      let firstMetrics: SessionMetrics | null = null
      let anyRuntimeSegs = false

      for (const cf of attributedCoordFiles) {
        const cm = getMetrics(cf)
        if (!firstMetrics) firstMetrics = cm
        const cp = evaluateFilePricingStatus(cf, opts?.pricing, getPricingMatch)
        if (cp === 'full') pricingFull++
        else if (cp === 'partial') pricingPartial++
        else if (cp === 'unavailable') pricingUnavail++
        if (!runNode.model && cm.primaryModel) runNode.model = cm.primaryModel
        totalCoordTokens += cm.tokens
        totalCoordRequests += cm.requestCount
        // Select uncompressed intervals per coordinator session first (raw runtime status vs log-derived);
        // capSegments() is applied strictly afterwards to display segments only so timing never inflates.
        const rawRtSegs = resolveUsableRuntimeSegments(
          bindings.intervalsBySession.get(cf.session.sessionId),
          cm.endedAt ?? nowMs,
          cm.startedAt
        )
        if (rawRtSegs.length > 0) {
          anyRuntimeSegs = true
          if (attributedCoordFiles.length === 1) singleCoordDisplaySegs.push(...capSegments(rawRtSegs))
          for (const s of rawRtSegs) {
            if (s.kind === 'active') coordActiveIvs.push({ startMs: s.startMs, endMs: s.endMs })
            else coordWaitIvs.push({ startMs: s.startMs, endMs: s.endMs })
            if (minCoordStart === null || s.startMs < minCoordStart) minCoordStart = s.startMs
            if (maxCoordEnd === null || s.endMs > maxCoordEnd) maxCoordEnd = s.endMs
          }
        } else {
          if (attributedCoordFiles.length === 1) singleCoordDisplaySegs.push(...cm.segments)
          coordActiveIvs.push(...cm.activeIntervals)
          coordWaitIvs.push(...cm.waitIntervals)
        }
        if (cm.startedAt !== null && (minCoordStart === null || cm.startedAt < minCoordStart)) {
          minCoordStart = cm.startedAt
        }
        if (cm.endedAt !== null && (maxCoordEnd === null || cm.endedAt > maxCoordEnd)) {
          maxCoordEnd = cm.endedAt
        }
      }

      const combinedCoordPricing: PricingCoverageStatus =
        totalCoordRequests === 0
          ? 'not_applicable'
          : pricingPartial > 0 || (pricingFull > 0 && pricingUnavail > 0)
            ? 'partial'
            : pricingFull > 0
              ? 'full'
              : 'unavailable'

      const cStart =
        minCoordStart !== null && runNode.startedAt !== null
          ? Math.min(minCoordStart, runNode.startedAt)
          : minCoordStart ?? runNode.startedAt
      const cEnd =
        maxCoordEnd !== null && runNode.endedAt !== null
          ? Math.max(maxCoordEnd, runNode.endedAt)
          : maxCoordEnd ?? runNode.endedAt

      const singleLogCoord = attributedCoordFiles.length === 1 && firstMetrics !== null && !anyRuntimeSegs
      const coordOwnTiming = singleLogCoord
        ? null
        : summarizeIntervals(coordActiveIvs, coordWaitIvs, minCoordStart, maxCoordEnd)
      const mergedCoordSegs: TimelineSegment[] =
        attributedCoordFiles.length === 1
          ? singleCoordDisplaySegs
          : intervalsToTimelineSegments(coordOwnTiming!.active, coordOwnTiming!.wait)

      laneOwnData.set(runNode.id, {
        segments: mergedCoordSegs,
        agent: primaryCoord.provider.toUpperCase(),
        worktree: shortWorkspaceLabel(normalizeWorktreePath(primaryCoord.session.cwd) ?? runNode.workspacePath),
        startedAt: minCoordStart ?? cStart,
        endedAt: maxCoordEnd ?? cEnd,
        wallMs: singleLogCoord ? firstMetrics!.wallMs : coordOwnTiming!.wallMs,
        activeMs: singleLogCoord ? firstMetrics!.activeMs : coordOwnTiming!.activeMs,
        waitMs: singleLogCoord ? firstMetrics!.waitMs : coordOwnTiming!.waitMs,
        idleMs: singleLogCoord ? firstMetrics!.idleMs : coordOwnTiming!.idleMs,
        rawSpanMs: singleLogCoord ? firstMetrics!.rawSpanMs : coordOwnTiming!.rawSpanMs,
        tokens: totalCoordTokens,
      })

      runNode.tokens += totalCoordTokens
      runNode.requestCount += totalCoordRequests

      runNode.usageAttribution = {
        status:
          totalCoordRequests === 0 && totalCoordTokens === 0
            ? 'zero_requests'
            : combinedCoordPricing === 'unavailable'
              ? 'pricing_unavailable'
              : 'attributed',
        attributedToNodeId: runNode.id,
        scope: 'whole_session',
        sessionTotalTokens: totalCoordTokens,
        sessionRequestCount: totalCoordRequests,
        pricingStatus: combinedCoordPricing,
      }

      const visitedSubagentSids = new Set<string>(coordFilesToProcess.map((cf) => cf.session.sessionId))
      const coordSubagents: TreeNodeDto[] = []
      for (const cf of attributedCoordFiles) {
        const subs = buildSubagentSubtree(cf.session.sessionId, runNode.id, visitedSubagentSids, 1, subagentCtx)
        if (subs.length > 0) coordSubagents.push(...subs)
      }
      const prevRunIvs = nodeIntervals.get(runNode.id) ?? { active: [], wait: [] }
      const mergedRunActive: TimeInterval[] = [...prevRunIvs.active, ...coordActiveIvs]
      const mergedRunWait: TimeInterval[] = [...prevRunIvs.wait, ...coordWaitIvs]
      if (coordSubagents.length > 0) {
        const collectCoordSubagentIds = (nodes: readonly TreeNodeDto[]): void => {
          for (const n of nodes) {
            if (n.sessionId) coordScopedSessionIds.add(n.sessionId)
            if (n.children.length > 0) collectCoordSubagentIds(n.children)
          }
        }
        collectCoordSubagentIds(coordSubagents)
        runNode.children.push(...coordSubagents)
        runNode.children.sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity))
        const subTokens = coordSubagents.reduce((a, c) => a + c.tokens, 0)
        const subReqs = coordSubagents.reduce((a, c) => a + c.requestCount, 0)
        const subStarts = coordSubagents.map((c) => c.startedAt).filter((x): x is number => x !== null)
        const subEnds = coordSubagents.map((c) => c.endedAt).filter((x): x is number => x !== null)
        if (subStarts.length > 0) {
          const minS = Math.min(...subStarts)
          runNode.startedAt = runNode.startedAt === null ? minS : Math.min(runNode.startedAt, minS)
        }
        if (subEnds.length > 0) {
          const maxE = Math.max(...subEnds)
          runNode.endedAt = runNode.endedAt === null ? maxE : Math.max(runNode.endedAt, maxE)
        }
        runNode.tokens += subTokens
        runNode.requestCount += subReqs
        for (const ch of coordSubagents) {
          const chIv = nodeIntervals.get(ch.id)
          if (chIv) {
            mergedRunActive.push(...chIv.active)
            mergedRunWait.push(...chIv.wait)
          }
        }
      }
      if (cStart !== null) runNode.startedAt = runNode.startedAt === null ? cStart : Math.min(runNode.startedAt, cStart)
      if (cEnd !== null) runNode.endedAt = runNode.endedAt === null ? cEnd : Math.max(runNode.endedAt, cEnd)
      const runTiming = summarizeIntervals(mergedRunActive, mergedRunWait, runNode.startedAt, runNode.endedAt)
      nodeIntervals.set(runNode.id, { active: runTiming.active, wait: runTiming.wait })
      runNode.activeMs = runTiming.activeMs
      runNode.waitMs = runTiming.waitMs
      runNode.wallMs = runTiming.wallMs
      runNode.idleMs = runTiming.idleMs
      runNode.rawSpanMs = runTiming.rawSpanMs
    } else {
      const coordPricing = evaluateFilePricingStatus(primaryCoord, opts?.pricing, getPricingMatch)
      const coordFullMetrics = getMetrics(primaryCoord)
      runNode.usageAttribution = {
        status: 'shared_session_rolled_up',
        attributedToNodeId: primaryNodeBySessionId.get(primaryCoord.session.sessionId) ?? null,
        scope: 'whole_session',
        sessionTotalTokens: coordFullMetrics.tokens,
        sessionRequestCount: coordFullMetrics.requestCount,
        pricingStatus: coordPricing,
      }
    }
  } else {
    if (resolvedRunProvider) runNode.provider = resolvedRunProvider
    runNode.usageAttribution = {
      status: 'unlinked_no_session',
      attributedToNodeId: null,
      scope: 'none',
      sessionTotalTokens: null,
      sessionRequestCount: null,
      pricingStatus: 'not_applicable',
    }
  }

  // Assign coordinator role to root Run node when coordinator session specifies a role or descendants carry semantic roles
  if (!runNode.meta?.role) {
    const coordRole = coordFile?.session.agentRole ?? null
    const hasDescendantRole = (n: TreeNodeDto): boolean =>
      n.children.some((ch) => Boolean(ch.meta?.role) || hasDescendantRole(ch))
    if (coordRole || hasDescendantRole(runNode)) {
      const nextRole = coordRole || 'coordinator'
      runNode.meta = runNode.meta ? { ...runNode.meta, role: nextRole } : { source: 'native', role: nextRole }
    }
  }

  if (!laneOwnData.has(runNode.id)) {
    // Synthetic non-idle envelope (never fills completely idle gaps as wait and never inflates active concurrency)
    const runIvs = nodeIntervals.get(runNode.id)
    const busyBlocks = runIvs ? mergeIntervals([...runIvs.active, ...runIvs.wait]) : []
    laneOwnData.set(runNode.id, {
      segments: capSegments(busyBlocks.map((b) => ({ kind: 'wait' as const, startMs: b.startMs, endMs: b.endMs }))),
      agent: runNode.provider ? runNode.provider.toUpperCase() : 'ORCA',
      worktree: shortWorkspaceLabel(runNode.workspacePath),
      startedAt: runNode.startedAt,
      endedAt: runNode.endedAt,
      wallMs: runNode.wallMs,
      activeMs: runNode.activeMs,
      waitMs: runNode.waitMs,
      idleMs: runNode.idleMs ?? 0,
      rawSpanMs: runNode.rawSpanMs ?? runNode.wallMs,
      tokens: runNode.tokens,
    })
  }

  // Apply confidence filter to Tree without mutating full summary stats
  const confSet = parseConfidenceFilter(confidenceFilter)
  function filterTree(node: TreeNodeDto): TreeNodeDto | null {
    if (!confSet) return node
    if (node.kind === 'dispatch' || node.kind === 'subagent') {
      return confSet.has(node.confidence) ? node : null
    }
    const kept = node.children.map(filterTree).filter((x): x is TreeNodeDto => x !== null)
    if (node.kind === 'run') return { ...node, children: kept }
    return kept.length > 0 ? { ...node, children: kept } : null
  }
  const filteredTree = filterTree(runNode) ?? { ...runNode, children: [] }

  // Build Timeline lanes in DFS order matching filtered Tree (including subagents with own metrics)
  const timeline = collectTimelineLanes(
    filteredTree,
    laneOwnData,
    (node) =>
      node.kind === 'dispatch' && node.parentId
        ? taskNodeMap.get(node.parentId.slice(5))?.title ?? node.title
        : node.title,
    runNode.startedAt ?? nowMs
  )

  const runOut: RunGraphResponse['run'] = {
    runId: snapshot.run.id,
    source: 'orca',
    objective: snapshot.run.objective || snapshot.run.id,
    startedAt: runWindowStart ?? runNode.startedAt,
    endedAt: effectiveRunWindowEnd ?? runNode.endedAt,
    isActive: isActiveRun,
    coordinatorHandle: snapshot.run.coordinator_handle ?? null,
    coordinatorLink,
    ...(coordinatorLinks ? { coordinatorLinks } : {}),
  }
  if (runNode.provider) runOut.provider = runNode.provider
  if (runNode.meta) runOut.meta = runNode.meta

  const liveEnrich = enrichGraphLiveAndFlow(filteredTree, edges, lookup, bindings, nowMs)

  // I-08 & #12: Wait union breakdown distinguishing human gates (Orca gates + AGY ask_question) vs worker wait intervals
  const gateIntervals: TimeInterval[] = []
  let openGateCount = 0
  for (const g of gateDtos) {
    if (g.isOpen) openGateCount++
    if (g.createdAt !== null) {
      const gEnd = g.resolvedAt ?? nowMs
      if (gEnd > g.createdAt) gateIntervals.push({ startMs: g.createdAt, endMs: gEnd })
    }
  }
  const runHumanGateSessionIds = new Set<string>(attributedSessionIds)
  for (const sid of coordScopedSessionIds) runHumanGateSessionIds.add(sid)
  const collectRunTreeSessionIds = (n: TreeNodeDto): void => {
    if (n.sessionId) runHumanGateSessionIds.add(n.sessionId)
    for (const ch of n.children) collectRunTreeSessionIds(ch)
  }
  collectRunTreeSessionIds(runNode)

  const snapRunStart = parseTimestampMs(snapshot.run.created_at)
  const snapRunEnd = parseTimestampMs(snapshot.run.updated_at)
  const coordWindowStart =
    runWindowStart !== null && snapRunStart !== null
      ? Math.min(runWindowStart, snapRunStart)
      : runWindowStart ?? snapRunStart
  const baseCoordWindowEnd = effectiveRunWindowEnd ?? runWindowEnd
  const coordWindowEnd =
    baseCoordWindowEnd !== null && snapRunEnd !== null
      ? Math.max(baseCoordWindowEnd, snapRunEnd)
      : baseCoordWindowEnd ?? snapRunEnd

  let residualHumanGateMs = 0
  for (const sid of runHumanGateSessionIds) {
    const sf = lookup.bySessionId.get(sid)
    if (!sf?.turns || sf.turns.length === 0) continue
    const clipToRunWindow =
      coordScopedSessionIds.has(sid) && (coordWindowStart !== null || coordWindowEnd !== null)
    const clipStart = clipToRunWindow && coordWindowStart !== null ? coordWindowStart : -Infinity
    const clipEnd = clipToRunWindow && coordWindowEnd !== null ? coordWindowEnd : Infinity
    for (const t of sf.turns) {
      const turnGateRaw: TimeInterval[] = []
      const turnGateClipped: TimeInterval[] = []
      if (t.humanGateIntervals && t.humanGateIntervals.length > 0) {
        for (const iv of t.humanGateIntervals) {
          if (!Number.isFinite(iv.startMs) || !Number.isFinite(iv.endMs) || iv.endMs <= iv.startMs) continue
          turnGateRaw.push({ startMs: iv.startMs, endMs: iv.endMs })
          const s = Math.max(iv.startMs, clipStart)
          const e = Math.min(iv.endMs, clipEnd)
          if (e > s) {
            turnGateClipped.push({ startMs: s, endMs: e })
            gateIntervals.push({ startMs: s, endMs: e })
          }
        }
      }
      const tHumanGateMs = Math.max(0, t.humanGateMs ?? 0)
      if (tHumanGateMs > 0) {
        const coveredRaw = turnGateRaw.length > 0 ? sumIntervalsMs(mergeIntervals(turnGateRaw)) : 0
        const residual = Math.max(0, tHumanGateMs - coveredRaw)
        if (residual > 0) {
          if (!clipToRunWindow) {
            residualHumanGateMs += residual
          } else {
            const tClipStart = Math.max(t.startedAt, clipStart)
            const tClipEnd = Math.min(t.endedAt, clipEnd)
            if (tClipEnd > tClipStart) {
              const coveredClipped =
                turnGateClipped.length > 0 ? sumIntervalsMs(mergeIntervals(turnGateClipped)) : 0
              const maxAvail = Math.max(0, tClipEnd - tClipStart - coveredClipped)
              residualHumanGateMs += Math.min(residual, maxAvail)
            }
          }
        }
      }
    }
  }
  const workerWaitIntervals = nodeIntervals.get(runNode.id)?.wait ?? []
  const humanGateMerged = mergeIntervals(gateIntervals)
  const workerWaitMerged = mergeIntervals(workerWaitIntervals)
  const unionWaitMerged = mergeIntervals([...humanGateMerged, ...workerWaitMerged])
  const humanGateMs = Math.round(sumIntervalsMs(humanGateMerged) + residualHumanGateMs)
  const workerWaitMs = Math.round(sumIntervalsMs(workerWaitMerged))
  const unionWaitMs = Math.round(sumIntervalsMs(unionWaitMerged) + residualHumanGateMs)
  const waitBreakdown: WaitBreakdownDto = {
    humanGateMs,
    workerWaitMs,
    unionWaitMs,
    overlappingWaitMs: Math.max(0, humanGateMs + workerWaitMs - unionWaitMs),
    openGateCount,
    criticalPathKnown: dispatchCounts.unlinked === 0 && (dispatchCounts.exact + dispatchCounts.inferred > 0),
  }

  const runGraphOut: RunGraphResponse = {
    generatedAt: nowMs,
    run: runOut,
    summary: {
      taskCount: snapshot.tasks.length,
      dispatchCount: dispatchCounts.exact + dispatchCounts.inferred + dispatchCounts.unlinked + dispatchCounts.failedPreflight,
      subagentCount,
      exactCount: dispatchCounts.exact,
      inferredCount: dispatchCounts.inferred,
      unlinkedCount: dispatchCounts.unlinked,
      failedPreflightCount: dispatchCounts.failedPreflight,
      followUpCount,
      retryCount,
      maxChainDepth,
      gateCount: gateDtos.length,
      tokens: runNode.tokens,
      wallMs: runNode.wallMs,
      activeMs: runNode.activeMs,
      waitMs: runNode.waitMs,
      idleMs: runNode.idleMs ?? 0,
      rawSpanMs: runNode.rawSpanMs ?? runNode.wallMs,
      waitBreakdown,
    },
    tree: filteredTree,
    timeline,
    edges,
    gates: gateDtos,
    warnings,
    flowEvents: liveEnrich.flowEvents,
    liveSummary: liveEnrich.liveSummary,
  }
  if (!opts?.skipEventGraph) {
    runGraphOut.eventGraph = buildEventGraph({ graph: runGraphOut, files, snapshot, nowMs, pricing: opts?.pricing })
    runGraphOut.roleBoard = buildRoleBoard({ terminalToSession: bindings.terminalToSession, graph: runGraphOut, snapshot, nowMs })
  }
  return runGraphOut
}

export function buildSessionSubagentGraph(
  rootSessionId: string,
  files: readonly ParsedSessionFile[],
  bindings: RuntimeBindingsSnapshot,
  confidenceFilter: LinkConfidence | 'all' | readonly LinkConfidence[] = 'all',
  nowMs = Date.now(),
  opts?: { pricing?: PricingEvalContext }
): RunGraphResponse | null {
  const lookup = buildSessionLookup(files)
  const rootFile = lookup.bySessionId.get(rootSessionId)
  if (!rootFile) return null

  const metricsCache = new Map<string, SessionMetrics>()
  const getMetrics = (f: ParsedSessionFile): SessionMetrics => {
    const canonical = lookup.bySessionId.get(f.session.sessionId) ?? f
    let m = metricsCache.get(canonical.session.sessionId)
    if (!m) {
      m = computeSessionMetrics(canonical)
      metricsCache.set(canonical.session.sessionId, m)
    }
    return m
  }

  const edges: RelationEdge[] = []
  const laneOwnData = new Map<string, LaneOwnData>()
  const nodeIntervals = new Map<string, NodeIntervals>()
  let subagentCount = 0

  const rootNodeId = `run:${SESSION_RUN_PREFIX}${rootSessionId}`
  const rootMetrics = getMetrics(rootFile)
  const rootWs = normalizeWorktreePath(rootFile.session.cwd)
  const rootSegs = buildSessionSegments(rootFile, rootMetrics, bindings, nowMs, rootMetrics.endedAt)
  laneOwnData.set(rootNodeId, {
    segments: rootSegs,
    agent: rootFile.provider.toUpperCase(),
    worktree: shortWorkspaceLabel(rootWs),
    startedAt: rootMetrics.startedAt,
    endedAt: rootMetrics.endedAt,
    wallMs: rootMetrics.wallMs,
    activeMs: rootMetrics.activeMs,
    waitMs: rootMetrics.waitMs,
    idleMs: rootMetrics.idleMs,
    rawSpanMs: rootMetrics.rawSpanMs,
    tokens: rootMetrics.tokens,
  })

  const subagents = buildSubagentSubtree(
    rootSessionId,
    rootNodeId,
    new Set([rootSessionId]),
    1,
    {
      lookup,
      bindings,
      nowMs,
      getMetrics,
      edges,
      laneOwnData,
      nodeIntervals,
      onSubagent: () => {
        subagentCount++
      },
    }
  )
  subagents.sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity))

  const childStarts = subagents.map((c) => c.startedAt).filter((x): x is number => x !== null)
  const childEnds = subagents.map((c) => c.endedAt).filter((x): x is number => x !== null)
  const startedAt =
    rootMetrics.startedAt !== null
      ? childStarts.length > 0
        ? Math.min(rootMetrics.startedAt, ...childStarts)
        : rootMetrics.startedAt
      : childStarts.length > 0
        ? Math.min(...childStarts)
        : null
  const endedAt =
    rootMetrics.endedAt !== null
      ? childEnds.length > 0
        ? Math.max(rootMetrics.endedAt, ...childEnds)
        : rootMetrics.endedAt
      : childEnds.length > 0
        ? Math.max(...childEnds)
        : null
  const totalTokens = rootMetrics.tokens + subagents.reduce((a, c) => a + c.tokens, 0)
  const totalReqs = rootMetrics.requestCount + subagents.reduce((a, c) => a + c.requestCount, 0)
  const combinedActive: TimeInterval[] = [...rootMetrics.activeIntervals]
  const combinedWait: TimeInterval[] = [...rootMetrics.waitIntervals]
  for (const ch of subagents) {
    const chIv = nodeIntervals.get(ch.id)
    if (chIv) {
      combinedActive.push(...chIv.active)
      combinedWait.push(...chIv.wait)
    }
  }
  const runTiming = summarizeIntervals(combinedActive, combinedWait, startedAt, endedAt)
  const rootTitle = formatSessionRootTitle(rootFile)

  const runNode: TreeNodeDto = {
    id: rootNodeId,
    parentId: null,
    kind: 'run',
    title: rootTitle,
    status: resolveSessionStatus(rootFile, bindings.latestStatusBySession.get(rootSessionId), nowMs),
    provider: rootFile.provider,
    confidence: 'exact',
    linkSource: 'env_or_meta',
    reworkCount: 0,
    isFollowUp: false,
    isRetry: false,
    followUpOf: null,
    retryOf: null,
    deps: [],
    startedAt,
    endedAt,
    wallMs: runTiming.wallMs,
    activeMs: runTiming.activeMs,
    waitMs: runTiming.waitMs,
    idleMs: runTiming.idleMs,
    rawSpanMs: runTiming.rawSpanMs,
    tokens: totalTokens,
    requestCount: totalReqs,
    sessionId: rootSessionId,
    workspacePath: rootWs,
    waitingOnHuman: null,
    children: subagents,
  }
  if (rootMetrics.primaryModel) runNode.model = rootMetrics.primaryModel
  const rootHasCoordSignal = Boolean(rootFile.session.coordinatedRunIds && rootFile.session.coordinatedRunIds.length > 0)
  const rootMeta = resolveSemanticMeta({
    title: rootTitle,
    nativeRole: rootFile.session.agentRole,
    isCoordinator: rootHasCoordSignal,
  })
  if (rootMeta) runNode.meta = rootMeta
  if (subagents.length > 0 && !runNode.meta?.role && subagents.some((s) => Boolean(s.meta?.role))) {
    runNode.meta = runNode.meta ? { ...runNode.meta, role: 'coordinator' } : { source: 'native', role: 'coordinator' }
  }

  const confSet = parseConfidenceFilter(confidenceFilter)
  const keepTree = !confSet || confSet.has('exact')
  const filteredTree = keepTree ? runNode : { ...runNode, children: [] }
  const fallbackBase = runNode.startedAt ?? nowMs
  const timeline = keepTree
    ? collectTimelineLanes(filteredTree, laneOwnData, (n) => n.title, fallbackBase)
    : { minMs: fallbackBase, maxMs: fallbackBase + 60_000, lanes: [] }

  const runOut: RunGraphResponse['run'] = {
    runId: `${SESSION_RUN_PREFIX}${rootSessionId}`,
    source: 'session' as RunSource,
    provider: rootFile.provider,
    objective: rootTitle,
    startedAt: runNode.startedAt,
    endedAt: runNode.endedAt,
    coordinatorHandle: null,
  }
  if (runNode.meta) runOut.meta = runNode.meta

  const finalEdges = keepTree ? edges : []
  const liveEnrich = enrichGraphLiveAndFlow(filteredTree, finalEdges, lookup, bindings, nowMs)

  const sessionHumanGateIntervals: TimeInterval[] = []
  let sessionResidualHumanGateMs = 0
  const seenSessionGateSids = new Set<string>()
  const collectSessionGateIntervals = (n: TreeNodeDto): void => {
    if (n.sessionId && !seenSessionGateSids.has(n.sessionId)) {
      seenSessionGateSids.add(n.sessionId)
      const sf = lookup.bySessionId.get(n.sessionId)
      if (sf?.turns) {
        for (const t of sf.turns) {
          const turnGateRaw: TimeInterval[] = []
          if (t.humanGateIntervals && t.humanGateIntervals.length > 0) {
            for (const iv of t.humanGateIntervals) {
              if (Number.isFinite(iv.startMs) && Number.isFinite(iv.endMs) && iv.endMs > iv.startMs) {
                turnGateRaw.push({ startMs: iv.startMs, endMs: iv.endMs })
                sessionHumanGateIntervals.push({ startMs: iv.startMs, endMs: iv.endMs })
              }
            }
          }
          const tHumanGateMs = Math.max(0, t.humanGateMs ?? 0)
          if (tHumanGateMs > 0) {
            const coveredRaw = turnGateRaw.length > 0 ? sumIntervalsMs(mergeIntervals(turnGateRaw)) : 0
            sessionResidualHumanGateMs += Math.max(0, tHumanGateMs - coveredRaw)
          }
        }
      }
    }
    for (const ch of n.children) collectSessionGateIntervals(ch)
  }
  collectSessionGateIntervals(runNode)
  const sessionHumanGateMerged = mergeIntervals(sessionHumanGateIntervals)
  const sessionHumanGateMs = Math.round(sumIntervalsMs(sessionHumanGateMerged) + sessionResidualHumanGateMs)
  let sessionWaitBreakdown: WaitBreakdownDto | undefined
  if (sessionHumanGateMs > 0) {
    const workerWaitMerged = mergeIntervals(runTiming.wait)
    const unionWaitMerged = mergeIntervals([...sessionHumanGateMerged, ...workerWaitMerged])
    const workerWaitMs = Math.round(sumIntervalsMs(workerWaitMerged))
    const unionWaitMs = Math.round(sumIntervalsMs(unionWaitMerged) + sessionResidualHumanGateMs)
    sessionWaitBreakdown = {
      humanGateMs: sessionHumanGateMs,
      workerWaitMs,
      unionWaitMs,
      overlappingWaitMs: Math.max(0, sessionHumanGateMs + workerWaitMs - unionWaitMs),
      openGateCount: 0,
      criticalPathKnown: true,
    }
  }

  const sessionGraphOut: RunGraphResponse = {
    generatedAt: nowMs,
    run: runOut,
    summary: {
      taskCount: 0,
      dispatchCount: 1,
      subagentCount,
      exactCount: 1 + subagentCount,
      inferredCount: 0,
      unlinkedCount: 0,
      failedPreflightCount: 0,
      followUpCount: 0,
      retryCount: 0,
      gateCount: 0,
      tokens: runNode.tokens,
      wallMs: runNode.wallMs,
      activeMs: runNode.activeMs,
      waitMs: runNode.waitMs,
      idleMs: runNode.idleMs ?? 0,
      rawSpanMs: runNode.rawSpanMs ?? runNode.wallMs,
      ...(sessionWaitBreakdown ? { waitBreakdown: sessionWaitBreakdown } : {}),
    },
    tree: filteredTree,
    timeline,
    edges: finalEdges,
    gates: [],
    warnings: [],
    flowEvents: liveEnrich.flowEvents,
    liveSummary: liveEnrich.liveSummary,
  }
  sessionGraphOut.eventGraph = buildEventGraph({
    graph: sessionGraphOut,
    files,
    snapshot: null,
    nowMs,
    pricing: opts?.pricing,
  })
  sessionGraphOut.roleBoard = buildRoleBoard({ terminalToSession: bindings.terminalToSession, graph: sessionGraphOut, snapshot: null, nowMs })
  return sessionGraphOut
}

function isErrorNodeStatus(status: string | null | undefined): boolean {
  if (!status) return false
  return /(?:^|[^a-z])(error|failed|fail|aborted|cancelled|canceled)(?:$|[^a-z])/i.test(status)
}

function isWorkingNodeStatus(status: string | null | undefined): boolean {
  if (!status) return false
  return /^(active|working|running|in_progress|dispatched)$/i.test(status.trim())
}

function isWaitingNodeStatus(status: string | null | undefined): boolean {
  if (!status) return false
  return /^(waiting|blocked|waiting_on_human|pending_gate)$/i.test(status.trim())
}

function resolveOwnLiveState(
  node: TreeNodeDto,
  file: ParsedSessionFile | null,
  bindings: RuntimeBindingsSnapshot,
  nowMs: number
): NodeLiveState {
  const live = node.sessionId ? bindings.latestStatusBySession.get(node.sessionId) : undefined
  const liveFresh = Boolean(live && nowMs - live.updatedAt <= LIVE_STATUS_FRESH_MS)
  const fileActivityTs = file ? (file.session.endedAt ?? file.mtimeMs) : null
  const isRecentlyActiveFile = fileActivityTs !== null && nowMs - fileActivityTs <= LIVE_WORKING_OPEN_TURN_WINDOW_MS
  const isParkedFile =
    Boolean(file?.session.isParked) && fileActivityTs !== null && nowMs - fileActivityTs <= LIVE_PARKED_WINDOW_MS

  if (liveFresh && live) {
    if (live.state === 'working') return 'working'
    if (live.state === 'waiting' || live.state === 'blocked') return 'waiting'
    if (live.state === 'done') return isParkedFile ? 'parked' : 'done'
  }

  if (isErrorNodeStatus(node.status) || file?.session.lastStatus === 'error') {
    return 'error'
  }
  if (node.waitingOnHuman || isWaitingNodeStatus(node.status)) {
    return 'waiting'
  }
  if (file?.session.hasOpenTurn && !file.session.isParked && isRecentlyActiveFile) {
    return 'working'
  }
  if (isParkedFile) {
    return 'parked'
  }
  if (
    isWorkingNodeStatus(node.status) &&
    !file?.session.isParked &&
    file?.session.hasOpenTurn !== false &&
    (fileActivityTs === null || nowMs - fileActivityTs <= LIVE_STATUS_FRESH_MS)
  ) {
    return 'working'
  }
  return 'done'
}

function nodeShortFlowLabel(node: TreeNodeDto): string {
  const role = node.meta?.role?.trim()
  if (role) return role
  const title = node.title.trim()
  return title.length <= 32 ? title : title.slice(0, 31).trimEnd() + '…'
}

function extractRosterCandidates(raw: string | null | undefined): string[] {
  if (!raw) return []
  const out: string[] = []
  const trimmed = raw.trim().toLowerCase()
  if (/^[a-z0-9][a-z0-9_-]{0,23}$/.test(trimmed)) {
    out.push(trimmed)
  }
  const atMatch = trimmed.match(/@([a-z0-9][a-z0-9_-]{0,23})\b/)
  if (atMatch) out.push(atMatch[1])
  const parenMatch = trimmed.match(/\(([a-z0-9][a-z0-9_-]{0,23})\)/)
  if (parenMatch) out.push(parenMatch[1])
  return out
}

function enrichGraphLiveAndFlow(
  tree: TreeNodeDto,
  edges: RelationEdge[],
  lookup: SessionLookup,
  bindings: RuntimeBindingsSnapshot,
  nowMs: number
): {
  flowEvents: RunFlowEventDto[]
  liveSummary: { working: number; waiting: number; parked: number; done: number; error: number }
} {
  const nodeById = new Map<string, TreeNodeDto>()
  const nodeBySessionId = new Map<string, TreeNodeDto>()
  const fileByNodeId = new Map<string, ParsedSessionFile>()
  const allNodes: TreeNodeDto[] = []

  function collect(node: TreeNodeDto): void {
    nodeById.set(node.id, node)
    allNodes.push(node)
    if (node.sessionId) {
      if (!nodeBySessionId.has(node.sessionId) || node.kind === 'dispatch' || node.kind === 'subagent') {
        nodeBySessionId.set(node.sessionId, node)
      }
      const f = lookup.bySessionId.get(node.sessionId)
      if (f) fileByNodeId.set(node.id, f)
    }
    for (const ch of node.children) collect(ch)
  }
  collect(tree)

  // Step 1: Resolve liveState, currentAction, lastActiveAt bottom-up
  function annotate(node: TreeNodeDto): NodeLiveState {
    const childStates = node.children.map((ch) => annotate(ch))
    const file = fileByNodeId.get(node.id) ?? null
    const live = node.sessionId ? bindings.latestStatusBySession.get(node.sessionId) : undefined

    let state: NodeLiveState
    const isContainerWithoutSession = (node.kind === 'task' || node.kind === 'run') && !node.sessionId && childStates.length > 0
    if (isContainerWithoutSession) {
      if (childStates.includes('working')) state = 'working'
      else if (childStates.includes('waiting')) state = 'waiting'
      else if (childStates.includes('parked')) state = 'parked'
      else if (childStates.includes('error')) state = 'error'
      else state = resolveOwnLiveState(node, file, bindings, nowMs)
    } else {
      state = resolveOwnLiveState(node, file, bindings, nowMs)
    }

    const tsCandidates: number[] = []
    if (live && Number.isFinite(live.updatedAt)) tsCandidates.push(live.updatedAt)
    if (file?.session.endedAt !== null && file?.session.endedAt !== undefined) tsCandidates.push(file.session.endedAt)
    if (file && Number.isFinite(file.mtimeMs)) tsCandidates.push(file.mtimeMs)
    if (node.endedAt !== null) tsCandidates.push(node.endedAt)
    if (node.startedAt !== null) tsCandidates.push(node.startedAt)
    const lastActiveAt = tsCandidates.length > 0 ? Math.max(...tsCandidates) : null

    const lastFlowSummary =
      file?.flowEvents && file.flowEvents.length > 0 ? file.flowEvents[file.flowEvents.length - 1].summary : null
    const toolAction = formatFriendlyAction(file?.session.lastToolName)

    let currentAction: string | null = null
    if (node.waitingOnHuman) {
      currentAction = node.waitingOnHuman.slice(0, 80)
    } else if (state === 'working') {
      currentAction = toolAction ?? 'Working'
    } else if (state === 'waiting') {
      currentAction = 'Waiting for input'
    } else if (state === 'parked') {
      currentAction = 'Waiting on board'
    } else if (state === 'error') {
      currentAction = toolAction ?? lastFlowSummary ?? 'Error'
    } else {
      currentAction = lastFlowSummary ?? toolAction ?? null
    }

    node.liveState = state
    node.currentAction = currentAction
    node.lastActiveAt = lastActiveAt
    return state
  }
  annotate(tree)

  // Step 2: Compute liveSummary across actual agent/execution nodes (avoid double-counting task wrappers)
  const liveSummary = { working: 0, waiting: 0, parked: 0, done: 0, error: 0 }
  for (const node of allNodes) {
    const isAgentNode =
      node.kind === 'dispatch' ||
      node.kind === 'subagent' ||
      (node.kind === 'run' && (Boolean(node.sessionId) || node.children.length === 0)) ||
      (node.kind === 'task' && node.children.length === 0)
    if (!isAgentNode) continue
    const st = node.liveState ?? 'done'
    liveSummary[st]++
  }

  // Step 3: Build roster-name -> nodeId lookup (prefer concrete agent nodes over task wrappers)
  const nameToNodeId = new Map<string, string>()
  const registerName = (name: string | null | undefined, nodeId: string, overwrite = false) => {
    if (!name) return
    const key = name.trim().toLowerCase()
    if (!key) return
    if (overwrite || !nameToNodeId.has(key)) nameToNodeId.set(key, nodeId)
  }

  // Root run node is the default coordinator target
  registerName('coordinator', tree.id, false)

  const orderedForLookup = [
    ...allNodes.filter((n) => n.kind === 'run' || n.kind === 'dispatch' || n.kind === 'subagent'),
    ...allNodes.filter((n) => n.kind === 'task'),
  ]
  for (const node of orderedForLookup) {
    const file = fileByNodeId.get(node.id)
    registerName(node.meta?.role, node.id, node.kind !== 'task')
    registerName(file?.session.agentRole, node.id, node.kind !== 'task')
    for (const cand of extractRosterCandidates(node.title)) {
      registerName(cand, node.id, false)
    }
  }

  // Step 4: Resolve inter-agent flow events across all attached sessions
  const rawEvents: RunFlowEventDto[] = []
  const seenEventKeys = new Set<string>()
  let seq = 0

  for (const node of orderedForLookup) {
    const file = fileByNodeId.get(node.id)
    if (!file?.flowEvents || file.flowEvents.length === 0) continue
    for (const ev of file.flowEvents) {
      let toNodeId: string | undefined
      if (ev.targetSessionId) {
        toNodeId = nodeBySessionId.get(ev.targetSessionId)?.id
      }
      if (!toNodeId && ev.targetName) {
        toNodeId = nameToNodeId.get(ev.targetName.toLowerCase())
      }
      if (!toNodeId || toNodeId === node.id) continue
      const targetNode = nodeById.get(toNodeId)
      if (!targetNode) continue

      const dedupKey = `${node.id}|${toNodeId}|${ev.ts}|${ev.kind}|${ev.summary}`
      if (seenEventKeys.has(dedupKey)) continue
      seenEventKeys.add(dedupKey)

      const dto: RunFlowEventDto = {
        id: `flow_${seq++}_${ev.ts}`,
        ts: ev.ts,
        fromNodeId: node.id,
        toNodeId,
        fromLabel: nodeShortFlowLabel(node),
        toLabel: nodeShortFlowLabel(targetNode),
        kind: ev.kind,
        summary: ev.summary,
      }
      if (ev.isDone) dto.isDone = true
      rawEvents.push(dto)
    }
  }

  // Also include explicit retry/follow-up dispatches as flow events when timestamps exist
  for (const node of allNodes) {
    if (node.kind !== 'dispatch' || node.startedAt === null) continue
    const sourceId = node.retryOf ?? node.followUpOf
    if (!sourceId || sourceId === node.id) continue
    const sourceNode = nodeById.get(sourceId)
    if (!sourceNode) continue
    const kind = node.isRetry ? 'retry' : 'rework'
    const summary = node.isRetry ? `Retry ${nodeShortFlowLabel(node)}` : `Follow-up ${nodeShortFlowLabel(node)}`
    const dedupKey = `${sourceId}|${node.id}|${node.startedAt}|${kind}|${summary}`
    if (seenEventKeys.has(dedupKey)) continue
    seenEventKeys.add(dedupKey)
    rawEvents.push({
      id: `flow_${seq++}_${node.startedAt}`,
      ts: node.startedAt,
      fromNodeId: sourceId,
      toNodeId: node.id,
      fromLabel: nodeShortFlowLabel(sourceNode),
      toLabel: nodeShortFlowLabel(node),
      kind,
      summary,
    })
  }

  rawEvents.sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id))
  const flowEvents = rawEvents.length > MAX_RUN_FLOW_EVENTS ? rawEvents.slice(-MAX_RUN_FLOW_EVENTS) : rawEvents

  // Step 5: Aggregate directed handoff/message pairs into RelationEdges
  const pairAgg = new Map<
    string,
    {
      from: string
      to: string
      type: 'handoff' | 'message'
      count: number
      latestAt: number
      latestSummary: string
      hasDone: boolean
    }
  >()
  for (const ev of rawEvents) {
    if (ev.kind !== 'handoff' && ev.kind !== 'message') continue
    const key = `${ev.fromNodeId}=>${ev.toNodeId}`
    const existing = pairAgg.get(key)
    if (!existing) {
      pairAgg.set(key, {
        from: ev.fromNodeId,
        to: ev.toNodeId,
        type: ev.kind,
        count: 1,
        latestAt: ev.ts,
        latestSummary: ev.summary,
        hasDone: Boolean(ev.isDone),
      })
    } else {
      existing.count++
      if (ev.kind === 'handoff') existing.type = 'handoff'
      if (ev.isDone) existing.hasDone = true
      if (ev.ts >= existing.latestAt) {
        existing.latestAt = ev.ts
        existing.latestSummary = ev.summary
      }
    }
  }

  const aggList = [...pairAgg.values()].sort((a, b) => b.latestAt - a.latestAt)

  for (const item of aggList) {
    const targetNode = nodeById.get(item.to)
    const isActive =
      (nowMs >= item.latestAt && nowMs - item.latestAt <= ACTIVE_HANDOFF_RECENCY_MS) ||
      targetNode?.liveState === 'working'
    edges.push({
      from: item.from,
      to: item.to,
      type: item.type,
      confidence: 'exact',
      count: item.count,
      latestAt: item.latestAt,
      latestSummary: item.latestSummary,
      active: isActive,
      ...(item.hasDone ? { hasDone: true } : {}),
    })
  }

  return { flowEvents, liveSummary }
}
