/**
 * Single-source-of-truth Event Flow Graph builder (pure domain module).
 * Emits one chronological node stream with lightweight loop metadata,
 * causal vs inferred edge honesty, critical path DP, 4 shared-threshold
 * hard-fact suspicious rules, and IPC budget protection (< 1 MiB / < 10k objects).
 * Strictly zero `undefined` own keys and zero raw prose payloads.
 */
import type {
  CriticalPathSummaryDto,
  EventEdgeDto,
  EventGraphDto,
  EventGraphSummaryDto,
  EventL2Entry,
  EventNodeDto,
  EventNodeKind,
  EventSource,
  EventStrength,
  LoopClusterDto,
  RunGraphResponse,
  SuspiciousFlag,
  TreeNodeDto,
} from '../protocol'
import type { RawInboxMessage, RunSnapshot } from '../worker/collectors/orca-cli'
import { parseTimestampMs } from '../worker/collectors/parsers/jsonl-stream'
import type { PricingEvalContext } from './metrics'
import type { ParsedSessionFile, RequestRecord } from './model'
import {
  estimateRequestCost,
  getBuiltinPricingIndex,
  matchModelPricing,
  type PricingMatchResult,
} from './pricing'
import { RETRO_THRESHOLDS, sanitizeSingleLine } from './retro-signals'

export const EVENT_GRAPH_IPC_MAX_BYTES = 1_048_576
export const EVENT_GRAPH_IPC_MAX_OBJECTS = 10_000
export const EVENT_GRAPH_DEFAULT_MAX_BYTES = 980_000
export const EVENT_GRAPH_DEFAULT_MAX_OBJECTS = 9_200

const NODE_KIND_ORDER: Record<EventNodeKind, number> = {
  milestone: 0,
  fork: 1,
  span: 2,
  handoff: 3,
  error_pulse: 4,
  wait_gap: 5,
  join: 6,
}

const SEVERITY_RANK: Record<SuspiciousFlag['severity'], number> = {
  critical: 0,
  warn: 1,
  info: 2,
}

function round1(v: number): number {
  return Math.round(v * 10) / 10
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000
}

function round6(v: number): number {
  return Math.round(v * 1_000_000) / 1_000_000
}

function nonNegInt(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.round(v)) : null
}

function fmtDurSec(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec}s`
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return s > 0 ? `${m}m${s}s` : `${m}m`
}

function sanitizeShort(raw: string | null | undefined, maxLen = 96): string {
  return sanitizeSingleLine(raw, maxLen) ?? ''
}

function providerSource(file: ParsedSessionFile | null | undefined): EventSource {
  if (!file) return 'orca_cli'
  if ((file.schemaVersion ?? 1) < 7) return 'derived'
  if (file.provider === 'codex') return 'codex_v7'
  if (file.provider === 'pi') return 'pi_v7'
  return 'agy_v7'
}

function makeBaseNode(params: {
  id: string
  ts: number
  durationMs: number
  kind: EventNodeKind
  source: EventSource
  confidence: 'exact' | 'inferred'
  title: string
  action?: string | null
  agent?: string | null
  provider?: 'codex' | 'pi' | 'agy' | null
  model?: string | null
  tokens?: number | null
  contextPct?: number | null
  timingSplit?: { llmMs: number; toolMs: number; waitMs: number }
  linkedNodeId?: string | null
  loopId?: string | null
  roundLabel?: string | null
  suspiciousFlags?: SuspiciousFlag[]
  l2Evidence?: EventL2Entry[]
  estimatedCostUsd?: number | null
  cacheHitRate?: number | null
  requestCount?: number | null
  turnCount?: number | null
  branch?: string | null
  toolErrorCount?: number | null
  compactionCount?: number | null
  humanGateMs?: number | null
  inputTokens?: number | null
  cacheReadTokens?: number | null
  cacheWriteTokens?: number | null
  outputTokens?: number | null
  reasoningTokens?: number | null
  skillsSummary?: string | null
  mcpCalls?: number | null
  mcpErrors?: number | null
}): EventNodeDto {
  return {
    id: params.id,
    ts: Math.round(params.ts),
    durationMs: Math.max(0, Math.round(params.durationMs)),
    kind: params.kind,
    source: params.source,
    confidence: params.confidence,
    title: sanitizeShort(params.title, 80) || params.id,
    action: params.action ? sanitizeShort(params.action, 64) : null,
    agent: params.agent ? sanitizeShort(params.agent, 48) : null,
    provider: params.provider ?? null,
    model: params.model ? sanitizeShort(params.model, 64) : null,
    tokens: typeof params.tokens === 'number' && Number.isFinite(params.tokens) ? Math.round(params.tokens) : null,
    contextPct:
      typeof params.contextPct === 'number' && Number.isFinite(params.contextPct) ? round1(params.contextPct) : null,
    timingSplit: params.timingSplit ?? { llmMs: 0, toolMs: 0, waitMs: 0 },
    linkedNodeId: params.linkedNodeId ?? null,
    loopId: params.loopId ?? null,
    roundLabel: params.roundLabel ?? null,
    suspiciousFlags: params.suspiciousFlags ? [...params.suspiciousFlags] : [],
    l2Evidence: params.l2Evidence ? [...params.l2Evidence] : [],
    estimatedCostUsd:
      typeof params.estimatedCostUsd === 'number' && Number.isFinite(params.estimatedCostUsd)
        ? round6(Math.max(0, params.estimatedCostUsd))
        : null,
    cacheHitRate:
      typeof params.cacheHitRate === 'number' && Number.isFinite(params.cacheHitRate)
        ? round3(Math.max(0, Math.min(1, params.cacheHitRate)))
        : null,
    requestCount: nonNegInt(params.requestCount),
    turnCount: nonNegInt(params.turnCount),
    branch: params.branch ? sanitizeShort(params.branch, 48) || null : null,
    toolErrorCount: nonNegInt(params.toolErrorCount),
    compactionCount: nonNegInt(params.compactionCount),
    humanGateMs: nonNegInt(params.humanGateMs),
    inputTokens: nonNegInt(params.inputTokens),
    cacheReadTokens: nonNegInt(params.cacheReadTokens),
    cacheWriteTokens: nonNegInt(params.cacheWriteTokens),
    outputTokens: nonNegInt(params.outputTokens),
    reasoningTokens: nonNegInt(params.reasoningTokens),
    skillsSummary: params.skillsSummary ? sanitizeShort(params.skillsSummary, 64) || null : null,
    mcpCalls: nonNegInt(params.mcpCalls),
    mcpErrors: nonNegInt(params.mcpErrors),
  }
}

function computeSpanTelemetry(
  file: ParsedSessionFile | null | undefined,
  tn: TreeNodeDto,
  getPricingMatch: (model: string | null | undefined) => PricingMatchResult
): {
  estimatedCostUsd: number | null
  cacheHitRate: number | null
  requestCount: number | null
  turnCount: number | null
  branch: string | null
  toolErrorCount: number | null
  compactionCount: number | null
  humanGateMs: number | null
  inputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  outputTokens: number | null
  reasoningTokens: number | null
  skillsSummary: string | null
  mcpCalls: number | null
  mcpErrors: number | null
} {
  const isRolledUp = tn.usageAttribution?.status === 'shared_session_rolled_up'
  const branch = file?.session.branch ?? null
  const compactionCount =
    typeof tn.compactionCount === 'number'
      ? tn.compactionCount
      : (file?.session.signals?.compactionCount ?? null)
  const toolErrorCount = file?.session.signals ? file.session.signals.toolErrorCount : null
  const turnCount = file?.turns ? file.turns.length : null
  let humanGateMs: number | null = null
  if (file?.turns && file.turns.length > 0) {
    let gateSum = 0
    for (const t of file.turns) {
      gateSum += Math.max(0, t.humanGateMs ?? 0)
    }
    if (gateSum > 0) humanGateMs = Math.round(gateSum)
  }
  let skillsSummary: string | null = null
  if (file?.skillCalls && file.skillCalls.length > 0) {
    const topSkills = [...file.skillCalls]
      .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name))
      .slice(0, 3)
      .map((s) => s.name)
      .filter(Boolean)
    if (topSkills.length > 0) skillsSummary = topSkills.join(', ')
  }
  let mcpCalls: number | null = null
  let mcpErrors: number | null = null
  if (file?.mcpCalls && file.mcpCalls.length > 0) {
    let calls = 0
    let errors = 0
    for (const m of file.mcpCalls) {
      calls += Math.max(0, m.calls)
      errors += Math.max(0, m.errors)
    }
    mcpCalls = calls
    mcpErrors = errors
  }

  if (isRolledUp) {
    return {
      estimatedCostUsd: null,
      cacheHitRate: null,
      requestCount: null,
      turnCount,
      branch,
      toolErrorCount,
      compactionCount,
      humanGateMs,
      inputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      skillsSummary,
      mcpCalls,
      mcpErrors,
    }
  }

  const requestCount = tn.requestCount > 0 ? tn.requestCount : (file ? file.requests.length : null)
  let inputTokens: number | null = null
  let cacheReadTokens: number | null = null
  let cacheWriteTokens: number | null = null
  let outputTokens: number | null = null
  let reasoningTokens: number | null = null
  let cacheHitRate: number | null = null
  let estimatedCostUsd: number | null = null

  if (file && file.requests.length > 0) {
    let sumIn = 0
    let sumCr = 0
    let sumCw = 0
    let sumOut = 0
    let sumReas = 0
    let costSum = 0
    let matchedCount = 0
    for (const r of file.requests) {
      sumIn += Math.max(0, r.inputTokens)
      sumCr += Math.max(0, r.cacheReadTokens)
      sumCw += Math.max(0, r.cacheWriteTokens)
      sumOut += Math.max(0, r.outputTokens)
      sumReas += Math.max(0, r.reasoningTokens)
      const c = estimateRequestCost(r, getPricingMatch(r.model)).totalUsd
      if (typeof c === 'number' && Number.isFinite(c)) {
        costSum += c
        matchedCount++
      }
    }
    inputTokens = sumIn
    cacheReadTokens = sumCr
    cacheWriteTokens = sumCw
    outputTokens = sumOut
    reasoningTokens = sumReas
    const denom = sumIn + sumCr + sumCw
    cacheHitRate = denom > 0 ? sumCr / denom : null
    estimatedCostUsd = matchedCount > 0 ? costSum : null
  }

  return {
    estimatedCostUsd,
    cacheHitRate,
    requestCount,
    turnCount,
    branch,
    toolErrorCount,
    compactionCount,
    humanGateMs,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    skillsSummary,
    mcpCalls,
    mcpErrors,
  }
}

function cacheHitPctOfRequest(r: RequestRecord): number | null {
  const denom = r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens
  if (denom <= 0) return null
  return (r.cacheReadTokens / denom) * 100
}

function computeFileTimingSplit(
  file: ParsedSessionFile | null | undefined,
  fallbackActiveMs: number,
  fallbackWaitMs: number
): { llmMs: number; toolMs: number; waitMs: number } {
  if (file?.turns && file.turns.length > 0) {
    let llmMs = 0
    let toolMs = 0
    let waitMs = 0
    for (const t of file.turns) {
      llmMs += Math.max(0, t.llmMs)
      toolMs += Math.max(0, t.toolMs)
      waitMs += Math.max(0, t.inTurnWaitMs)
    }
    return {
      llmMs: Math.round(llmMs),
      toolMs: Math.round(toolMs),
      waitMs: Math.round(Math.max(waitMs, fallbackWaitMs)),
    }
  }
  return {
    llmMs: Math.round(Math.max(0, fallbackActiveMs)),
    toolMs: 0,
    waitMs: Math.round(Math.max(0, fallbackWaitMs)),
  }
}

function isUnansweredQuestion(msg: RawInboxMessage): boolean {
  const type = (msg.type ?? '').toLowerCase()
  const qs = (msg.question_status ?? '').toLowerCase()
  if (qs === 'answered' || qs === 'closed') return false
  if (qs === 'pending') return true
  if (type === 'worker_question' || type === 'question') {
    return msg.handled !== true && msg.read !== 1
  }
  return false
}

function nodeLabel(node: TreeNodeDto): string {
  return sanitizeShort(node.meta?.role || node.title, 40) || node.id
}

function extractHandleKeys(raw: string | null | undefined): string[] {
  if (!raw) return []
  const t = raw.trim().toLowerCase()
  if (!t) return []
  const out = [t]
  if (t.startsWith('dispatch:')) out.push(t.slice('dispatch:'.length))
  if (t.startsWith('run:')) out.push(t.slice('run:'.length))
  return out
}

function computeCriticalPath(
  nodes: readonly EventNodeDto[],
  edges: readonly EventEdgeDto[],
  runWindowMs: number
): CriticalPathSummaryDto {
  if (nodes.length === 0) {
    return { nodeIds: [], edgeIds: [], totalDurationMs: 0, sharePct: null, hasInferredSegments: false }
  }
  const ordered = [...nodes].sort(
    (a, b) => a.ts - b.ts || NODE_KIND_ORDER[a.kind] - NODE_KIND_ORDER[b.kind] || a.id.localeCompare(b.id)
  )
  const orderIdx = new Map<string, number>()
  const nodeById = new Map<string, EventNodeDto>()
  ordered.forEach((n, i) => {
    orderIdx.set(n.id, i)
    nodeById.set(n.id, n)
  })

  const outgoing = new Map<string, EventEdgeDto[]>()
  for (const e of edges) {
    const fi = orderIdx.get(e.from)
    const ti = orderIdx.get(e.to)
    if (fi === undefined || ti === undefined || fi >= ti) continue
    let list = outgoing.get(e.from)
    if (!list) {
      list = []
      outgoing.set(e.from, list)
    }
    list.push(e)
  }

  const dp = new Map<string, number>()
  const prevNode = new Map<string, string | null>()
  const prevEdge = new Map<string, EventEdgeDto | null>()
  for (const n of ordered) {
    dp.set(n.id, n.durationMs)
    prevNode.set(n.id, null)
    prevEdge.set(n.id, null)
  }

  for (const n of ordered) {
    const curWeight = dp.get(n.id) ?? 0
    for (const e of outgoing.get(n.id) ?? []) {
      const target = nodeById.get(e.to)
      if (!target) continue
      const candidate = curWeight + target.durationMs
      if (candidate > (dp.get(target.id) ?? -1)) {
        dp.set(target.id, candidate)
        prevNode.set(target.id, n.id)
        prevEdge.set(target.id, e)
      }
    }
  }

  let bestNode = ordered[0]
  let bestWeight = dp.get(bestNode.id) ?? 0
  for (const n of ordered) {
    const w = dp.get(n.id) ?? 0
    if (w > bestWeight) {
      bestWeight = w
      bestNode = n
    }
  }

  const nodeIds: string[] = []
  const edgeIds: string[] = []
  let cur: string | null = bestNode.id
  while (cur) {
    nodeIds.push(cur)
    const e = prevEdge.get(cur)
    if (e) edgeIds.push(e.id)
    cur = prevNode.get(cur) ?? null
  }
  nodeIds.reverse()
  edgeIds.reverse()

  const edgeById = new Map(edges.map((e) => [e.id, e]))
  const hasInferredSegments =
    nodeIds.some((id) => nodeById.get(id)?.confidence === 'inferred') ||
    edgeIds.some((id) => edgeById.get(id)?.strength === 'inferred')
  const denom = Math.max(runWindowMs, bestWeight)
  const sharePct = denom > 0 ? Math.min(100, round1((bestWeight / denom) * 100)) : null

  return {
    nodeIds,
    edgeIds,
    totalDurationMs: Math.round(bestWeight),
    sharePct,
    hasInferredSegments,
  }
}

export function buildEventGraph(input: {
  graph: RunGraphResponse
  files: readonly ParsedSessionFile[]
  snapshot?: RunSnapshot | null
  nowMs?: number
  pricing?: PricingEvalContext
}): EventGraphDto {
  const { graph, files, snapshot } = input
  const nowMs = input.nowMs ?? graph.generatedAt ?? Date.now()
  const runId = graph.run.runId
  const baseTs = graph.run.startedAt ?? graph.timeline.minMs ?? nowMs
  const pricingIndex = input.pricing?.index ?? getBuiltinPricingIndex()
  const pricingOverrides = input.pricing?.overrides ?? []
  const pricingMatchCache = new Map<string, PricingMatchResult>()
  const getPricingMatch = (model: string | null | undefined): PricingMatchResult => {
    const key = model ?? ''
    let m = pricingMatchCache.get(key)
    if (!m) {
      m = matchModelPricing(model, pricingIndex, pricingOverrides)
      pricingMatchCache.set(key, m)
    }
    return m
  }

  const fileBySessionId = new Map<string, ParsedSessionFile>()
  for (const f of files) {
    const prev = fileBySessionId.get(f.session.sessionId)
    if (!prev || f.requests.length > prev.requests.length || f.mtimeMs > prev.mtimeMs) {
      fileBySessionId.set(f.session.sessionId, f)
    }
  }

  const nodes: EventNodeDto[] = []
  const edges: EventEdgeDto[] = []
  const loops: LoopClusterDto[] = []
  let edgeSeq = 0
  const edgeKeys = new Set<string>()
  const addEdge = (
    from: string,
    to: string,
    strength: EventStrength,
    kind: EventEdgeDto['kind'],
    label: string | null = null,
    loopId: string | null = null
  ): EventEdgeDto | null => {
    if (!from || !to || from === to) return null
    const key = `${from}|${to}|${kind}|${loopId ?? ''}`
    if (edgeKeys.has(key)) return null
    edgeKeys.add(key)
    const edge: EventEdgeDto = {
      id: `ee_${edgeSeq++}`,
      from,
      to,
      strength,
      kind,
      label: label ? sanitizeShort(label, 48) : null,
      loopId,
    }
    edges.push(edge)
    return edge
  }

  // Collect tree nodes
  const allTreeNodes: TreeNodeDto[] = []
  const treeNodeById = new Map<string, TreeNodeDto>()
  const taskNodeById = new Map<string, TreeNodeDto>()
  const walkTree = (n: TreeNodeDto) => {
    allTreeNodes.push(n)
    treeNodeById.set(n.id, n)
    if (n.kind === 'task') taskNodeById.set(n.id, n)
    for (const ch of n.children) walkTree(ch)
  }
  walkTree(graph.tree)

  const spanNodesToEmit: TreeNodeDto[] = []
  for (const n of allTreeNodes) {
    if (n.kind === 'dispatch' || n.kind === 'subagent') {
      spanNodesToEmit.push(n)
    } else if (n.kind === 'run' && (graph.run.source === 'session' || n.children.length === 0)) {
      spanNodesToEmit.push(n)
    } else if (n.kind === 'task' && n.children.length === 0 && (n.startedAt !== null || n.endedAt !== null)) {
      spanNodesToEmit.push(n)
    }
  }
  spanNodesToEmit.sort((a, b) => (a.startedAt ?? baseTs) - (b.startedAt ?? baseTs) || a.id.localeCompare(b.id))

  let hasLegacyV6Files = false
  const spanEventByTreeId = new Map<string, EventNodeDto>()
  const spanEventByTaskId = new Map<string, EventNodeDto[]>()
  const handleToSpanId = new Map<string, string>()

  const registerHandle = (raw: string | null | undefined, spanId: string, overwrite = false) => {
    for (const k of extractHandleKeys(raw)) {
      if (overwrite || !handleToSpanId.has(k)) handleToSpanId.set(k, spanId)
    }
  }

  // Build handle map from snapshot workers & dispatches
  const workerByDispatchId = new Map<string, NonNullable<RunSnapshot['workers']>[number]>()
  if (snapshot) {
    for (const w of snapshot.workers) {
      workerByDispatchId.set(w.dispatchId, w)
    }
  }

  // Map dispatch -> parent taskId
  const taskIdByDispatchTreeId = new Map<string, string>()
  for (const n of allTreeNodes) {
    if (n.kind === 'dispatch' && n.parentId?.startsWith('task:')) {
      taskIdByDispatchTreeId.set(n.id, n.parentId)
    }
  }

  let pulseSeq = 0
  let loopSeq = 0
  let waitSeq = 0
  let handoffSeq = 0
  let forkSeq = 0
  let joinSeq = 0

  const startMs = Math.min(
    baseTs,
    ...spanNodesToEmit.map((n) => n.startedAt ?? baseTs)
  )
  const endMs = Math.max(
    graph.run.endedAt ?? startMs,
    ...spanNodesToEmit.map((n) => n.endedAt ?? ((n.startedAt ?? startMs) + Math.max(n.wallMs, 0)))
  )

  const isSessionSource = graph.run.source === 'session'
  const primaryCoordSid = graph.tree.sessionId ?? graph.run.coordinatorLink?.sessionId ?? null
  const coordFile = primaryCoordSid ? fileBySessionId.get(primaryCoordSid) : undefined
  const coordProvider = graph.tree.provider ?? graph.run.coordinatorLink?.provider ?? graph.run.provider ?? null
  const coordModel =
    graph.tree.model ??
    (coordFile?.session.models && coordFile.session.models.length > 0
      ? coordFile.session.models[coordFile.session.models.length - 1]
      : null)
  const coordRole = graph.tree.meta?.role ?? coordFile?.session.agentRole ?? 'coordinator'
  const coordContextPct =
    typeof graph.tree.usedPct === 'number'
      ? graph.tree.usedPct
      : typeof graph.run.coordinatorLink?.usedPct === 'number'
        ? graph.run.coordinatorLink.usedPct
        : coordFile?.session.peakContextUsed &&
            coordFile.session.contextWindow &&
            coordFile.session.contextWindow > 0
          ? round1((coordFile.session.peakContextUsed / coordFile.session.contextWindow) * 100)
          : null
  const coordL2: EventL2Entry[] = []
  if (graph.run.coordinatorLinks && graph.run.coordinatorLinks.length > 1) {
    coordL2.push({
      ts: startMs,
      msg: `Coordinator relay across ${graph.run.coordinatorLinks.length} sessions`,
      durationMs: null,
      level: 'info',
    })
  }
  const coordTelemetry =
    !isSessionSource && coordFile
      ? computeSpanTelemetry(
          coordFile,
          { ...graph.tree, requestCount: coordFile.requests.length, usageAttribution: undefined },
          getPricingMatch
        )
      : null
  const coordOwnTokens =
    !isSessionSource && coordFile && coordFile.requests.length > 0
      ? coordFile.requests.reduce(
          (s, r) => s + r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens,
          0
        )
      : null

  const startNode = makeBaseNode({
    id: `ev_start:${runId}`,
    ts: startMs,
    durationMs: 0,
    kind: 'milestone',
    source: isSessionSource ? 'derived' : 'orca_cli',
    confidence: 'exact',
    title: sanitizeShort(graph.run.objective || runId, 64),
    action: 'start',
    agent: coordRole,
    provider: coordProvider,
    model: coordModel,
    tokens: coordOwnTokens,
    contextPct: coordContextPct,
    linkedNodeId: graph.tree.id,
    l2Evidence: coordL2,
    ...(coordTelemetry ?? {}),
  })
  nodes.push(startNode)

  for (const tn of spanNodesToEmit) {
    const file = tn.sessionId ? fileBySessionId.get(tn.sessionId) : undefined
    const isLegacyV6 = Boolean(file && (file.schemaVersion ?? 1) < 7)
    if (isLegacyV6) hasLegacyV6Files = true

    const evConfidence: 'exact' | 'inferred' = tn.confidence === 'inferred' ? 'inferred' : 'exact'
    const evSource = providerSource(file)
    const tnStart = tn.startedAt ?? baseTs
    const tnDur =
      tn.wallMs > 0
        ? tn.wallMs
        : tn.endedAt !== null && tn.endedAt > tnStart
          ? tn.endedAt - tnStart
          : 0
    const contextPct =
      typeof tn.usedPct === 'number'
        ? tn.usedPct
        : tn.peakContextUsed && tn.contextWindow && tn.contextWindow > 0
          ? round1((tn.peakContextUsed / tn.contextWindow) * 100)
          : null

    const l2: EventL2Entry[] = []
    const flags: SuspiciousFlag[] = []

    if (evConfidence === 'inferred') {
      l2.push({
        ts: tnStart,
        msg: `Inferred link: ${tn.linkEvidence?.identityEvidence.reason ?? 'heuristic_time_window'}`,
        durationMs: null,
        level: 'info',
      })
    }

    if (tn.failedPreflight) {
      const pfReason = tn.failureSummary?.preflightReason ?? tn.linkEvidence?.identityEvidence.missingReason ?? 'failed_preflight'
      flags.push({
        ruleId: 'time_parallelism.wait_or_preflight_block',
        severity: 'critical',
        threshold: 'preflight ok',
        observed: pfReason,
        reason: `Dispatch failed before agent start (${pfReason})`,
      })
      l2.push({
        ts: tnStart,
        msg: `Preflight failure: ${pfReason}${tn.failureSummary?.lastFailure ? ` — ${tn.failureSummary.lastFailure}` : ''}`,
        durationMs: null,
        level: 'err',
      })
    }

    const spanTelemetry = computeSpanTelemetry(file, tn, getPricingMatch)
    const spanNode = makeBaseNode({
      id: `ev_span:${tn.id}`,
      ts: tnStart,
      durationMs: tnDur,
      kind: 'span',
      source: evSource,
      confidence: evConfidence,
      title: tn.title,
      action: tn.currentAction ?? (tn.failedPreflight ? 'failed_preflight' : tn.status),
      agent: tn.meta?.role ?? (tn.provider ? tn.provider.toUpperCase() : null),
      provider: tn.provider ?? null,
      model: tn.model ?? null,
      tokens: tn.tokens,
      contextPct,
      timingSplit: computeFileTimingSplit(file, tn.activeMs, tn.waitMs),
      linkedNodeId: tn.id,
      suspiciousFlags: flags,
      l2Evidence: l2,
      ...spanTelemetry,
    })
    nodes.push(spanNode)
    spanEventByTreeId.set(tn.id, spanNode)

    // Register lookup aliases for inbox/flow mapping
    registerHandle(tn.id, spanNode.id, true)
    if (tn.kind === 'dispatch') {
      const did = tn.id.replace(/^disp:/, '')
      registerHandle(did, spanNode.id, true)
      const w = workerByDispatchId.get(did)
      if (w) {
        registerHandle(w.agentTerminalHandle, spanNode.id, true)
        registerHandle(w.resource?.terminalHandle, spanNode.id, true)
      }
      const tid = taskIdByDispatchTreeId.get(tn.id)
      if (tid) {
        let arr = spanEventByTaskId.get(tid)
        if (!arr) {
          arr = []
          spanEventByTaskId.set(tid, arr)
        }
        arr.push(spanNode)
      }
    }
    registerHandle(tn.meta?.role, spanNode.id, tn.kind !== 'task')
    registerHandle(file?.session.agentRole, spanNode.id, false)

    // Extract v7 micro-events (or v6 degraded signals)
    if (file) {
      const sessionEvs = file.sessionEvents ?? []
      let emittedStreakFromV7 = false
      let compactionCountObserved = 0
      const compactionEvs = sessionEvs.filter((e) => e.kind === 'compaction')
      compactionCountObserved = compactionEvs.length

      for (const se of sessionEvs) {
        if (se.kind === 'tool_error_streak' && (se.count ?? 0) >= RETRO_THRESHOLDS.TOOL_ERROR_STREAK_WARN) {
          emittedStreakFromV7 = true
          const count = se.count!
          const isCrit = count >= RETRO_THRESHOLDS.TOOL_ERROR_STREAK_CRIT
          const pulseId = `ev_err:${pulseSeq++}:${tn.id}`
          const pulseDur = se.endTs && se.endTs >= se.ts ? se.endTs - se.ts : 0
          const loopId = `loop_err_${loopSeq++}`
          const tool = se.toolName ?? 'tool'
          const sev: SuspiciousFlag['severity'] = isCrit ? 'critical' : 'warn'
          const thr = isCrit
            ? `>= ${RETRO_THRESHOLDS.TOOL_ERROR_STREAK_CRIT} consecutive`
            : `>= ${RETRO_THRESHOLDS.TOOL_ERROR_STREAK_WARN} consecutive`
          const pulseNode = makeBaseNode({
            id: pulseId,
            ts: se.ts,
            durationMs: pulseDur,
            kind: 'error_pulse',
            source: evSource,
            confidence: evConfidence,
            title: `${tool} error ×${count}`,
            action: 'error_streak',
            agent: spanNode.agent,
            provider: spanNode.provider,
            model: spanNode.model,
            linkedNodeId: tn.id,
            loopId,
            roundLabel: `${count}x`,
            suspiciousFlags: [
              {
                ruleId: 'rework_errors.tool_error_streak',
                severity: sev,
                threshold: thr,
                observed: `${count} consecutive failures`,
                reason: `Tool "${tool}" failed ${count} times consecutively`,
              },
            ],
            l2Evidence: [
              {
                ts: se.ts,
                msg: `${tool}: ${count} consecutive failures (${fmtDurSec(pulseDur)})`,
                durationMs: pulseDur > 0 ? pulseDur : null,
                level: 'err',
              },
            ],
          })
          nodes.push(pulseNode)
          addEdge(spanNode.id, pulseId, evConfidence === 'exact' ? 'causal' : 'inferred', 'dep', `${count}x err`, loopId)
          loops.push({
            id: loopId,
            kind: 'internal_error_streak',
            nodeIds: [pulseId],
            rounds: count,
            durationMs: pulseDur,
            tokens: 0,
            hasInferredEdge: evConfidence === 'inferred',
            summary: `${tool}: ${count} consecutive errors`,
          })
        } else if (se.kind === 'compaction') {
          const isCrit = compactionCountObserved >= RETRO_THRESHOLDS.COMPACTION_RUN_CRIT
          const alreadyFlagged = spanNode.suspiciousFlags.some(
            (fl) => fl.ruleId === 'context_health.compaction_or_cache_cliff' && fl.reason.includes('compaction')
          )
          if (!alreadyFlagged) {
            spanNode.suspiciousFlags.push({
              ruleId: 'context_health.compaction_or_cache_cliff',
              severity: isCrit ? 'critical' : 'warn',
              threshold: isCrit
                ? `>= ${RETRO_THRESHOLDS.COMPACTION_RUN_CRIT} compactions`
                : `>= 1 compaction`,
              observed: `${compactionCountObserved} compaction(s)`,
              reason: `Context compaction observed (${se.inferred ? 'inferred' : 'explicit'})`,
            })
          }
          spanNode.l2Evidence.push({
            ts: se.ts,
            msg: `Compaction (${se.inferred ? 'inferred' : 'explicit'})${se.detail ? ` ${se.detail}` : ''}`,
            durationMs: null,
            level: 'info',
          })
        } else if (se.kind === 'model_change' && file.provider === 'pi') {
          const sortedReqs = [...file.requests].sort((a, b) => a.timestamp - b.timestamp)
          let beforeReq: RequestRecord | null = null
          let afterReq: RequestRecord | null = null
          for (const r of sortedReqs) {
            if (r.timestamp < se.ts) beforeReq = r
            else if (!afterReq && r.timestamp >= se.ts) afterReq = r
          }
          const prevPct = beforeReq ? cacheHitPctOfRequest(beforeReq) : null
          const nextPct = afterReq ? cacheHitPctOfRequest(afterReq) : null
          if (prevPct !== null && nextPct !== null) {
            const drop = round1(prevPct - nextPct)
            if (drop >= RETRO_THRESHOLDS.CACHE_CLIFF_DROP_PCT) {
              const isCrit = drop >= RETRO_THRESHOLDS.CACHE_CLIFF_CRIT_PCT
              spanNode.suspiciousFlags.push({
                ruleId: 'context_health.compaction_or_cache_cliff',
                severity: isCrit ? 'critical' : 'warn',
                threshold: `cache drop >= ${RETRO_THRESHOLDS.CACHE_CLIFF_DROP_PCT}pp`,
                observed: `-${drop.toFixed(1)}pp (${prevPct.toFixed(1)}% -> ${nextPct.toFixed(1)}%)`,
                reason: `Pi model_change (${se.fromModel ?? '?'} -> ${se.toModel ?? '?'}) triggered cache hit cliff`,
              })
              spanNode.l2Evidence.push({
                ts: se.ts,
                msg: `model_change ${se.fromModel ?? '?'} -> ${se.toModel ?? '?'}: cache ${prevPct.toFixed(1)}% -> ${nextPct.toFixed(1)}% (-${drop.toFixed(1)}pp)`,
                durationMs: null,
                level: 'err',
              })
            }
          }
        } else if (se.kind === 'abort' || se.kind === 'error') {
          spanNode.l2Evidence.push({
            ts: se.ts,
            msg: `${se.kind}${se.detail ? `: ${se.detail}` : ''}`,
            durationMs: null,
            level: 'err',
          })
        } else if (se.kind === 'park' || se.kind === 'subagent_spawn') {
          spanNode.l2Evidence.push({
            ts: se.ts,
            msg: `${se.kind}${se.toolName ? ` (${se.toolName})` : ''}${se.detail ? ` ${se.detail}` : ''}`,
            durationMs: null,
            level: 'info',
          })
        }
      }

      // v6 degraded fallback when sessionEvents is absent
      if (isLegacyV6 && !emittedStreakFromV7) {
        const maxStreak = file.session.signals?.consecutiveToolErrorMax ?? 0
        if (maxStreak >= RETRO_THRESHOLDS.TOOL_ERROR_STREAK_WARN) {
          const isCrit = maxStreak >= RETRO_THRESHOLDS.TOOL_ERROR_STREAK_CRIT
          const pulseId = `ev_err:${pulseSeq++}:${tn.id}`
          const loopId = `loop_err_${loopSeq++}`
          nodes.push(
            makeBaseNode({
              id: pulseId,
              ts: tnStart,
              durationMs: 0,
              kind: 'error_pulse',
              source: 'derived',
              confidence: 'inferred',
              title: `tool error ×${maxStreak} (v6)`,
              action: 'error_streak',
              agent: spanNode.agent,
              provider: spanNode.provider,
              model: spanNode.model,
              linkedNodeId: tn.id,
              loopId,
              roundLabel: `${maxStreak}x`,
              suspiciousFlags: [
                {
                  ruleId: 'rework_errors.tool_error_streak',
                  severity: isCrit ? 'critical' : 'warn',
                  threshold: isCrit
                    ? `>= ${RETRO_THRESHOLDS.TOOL_ERROR_STREAK_CRIT} consecutive`
                    : `>= ${RETRO_THRESHOLDS.TOOL_ERROR_STREAK_WARN} consecutive`,
                  observed: `${maxStreak} consecutive failures (v6 legacy)`,
                  reason: `Legacy v6 aggregate recorded ${maxStreak} consecutive tool failures`,
                },
              ],
              l2Evidence: [
                {
                  ts: tnStart,
                  msg: `Legacy v6 aggregate signal: max streak ${maxStreak} (exact timestamps unavailable)`,
                  durationMs: null,
                  level: 'err',
                },
              ],
            })
          )
          addEdge(spanNode.id, pulseId, 'inferred', 'heuristic', `${maxStreak}x err`, loopId)
          loops.push({
            id: loopId,
            kind: 'internal_error_streak',
            nodeIds: [pulseId],
            rounds: maxStreak,
            durationMs: 0,
            tokens: 0,
            hasInferredEdge: true,
            summary: `Legacy v6: ${maxStreak} consecutive tool errors`,
          })
        }
        const v6Comp = file.session.signals?.compactionCount ?? 0
        if (v6Comp > 0 && compactionCountObserved === 0) {
          spanNode.suspiciousFlags.push({
            ruleId: 'context_health.compaction_or_cache_cliff',
            severity: v6Comp >= RETRO_THRESHOLDS.COMPACTION_RUN_CRIT ? 'critical' : 'warn',
            threshold: '>= 1 compaction',
            observed: `${v6Comp} compaction(s) (v6 legacy)`,
            reason: `Legacy v6 compaction count detected (${v6Comp})`,
          })
          spanNode.l2Evidence.push({
            ts: tnStart,
            msg: `Legacy v6 compaction count: ${v6Comp}`,
            durationMs: null,
            level: 'info',
          })
        }
      }
    }
  }

  // Register coordinator hub handles so worker <-> coordinator inbox messages always link
  const coordHubId =
    graph.run.source === 'session'
      ? (spanEventByTreeId.get(graph.tree.id)?.id ?? startNode.id)
      : startNode.id
  registerHandle('coordinator', coordHubId, false)
  registerHandle(runId, coordHubId, false)
  registerHandle(graph.tree.id, coordHubId, false)
  registerHandle(graph.run.coordinatorHandle, coordHubId, false)
  registerHandle(graph.run.coordinatorLink?.handle, coordHubId, false)
  for (const cl of graph.run.coordinatorLinks ?? []) {
    registerHandle(cl.handle, coordHubId, false)
  }
  if (snapshot) {
    for (const d of snapshot.dispatchesByTask.values()) {
      registerHandle(d.creator_handle, coordHubId, false)
    }
  }

  // Gates -> wait_gap nodes (open OR >= 120s)
  for (const g of graph.gates) {
    const isOpen = Boolean(g.isOpen || g.status === 'pending' || g.status === 'open')
    const gStart = g.createdAt ?? baseTs
    const durMs =
      typeof g.openDurationMs === 'number' && Number.isFinite(g.openDurationMs)
        ? g.openDurationMs
        : g.createdAt !== null
          ? Math.max(0, (g.resolvedAt ?? nowMs) - g.createdAt)
          : 0
    if (!isOpen && durMs < RETRO_THRESHOLDS.GATE_OR_INBOX_WAIT_MS) continue
    const isCrit = isOpen || durMs >= RETRO_THRESHOLDS.GATE_OR_INBOX_CRIT_MS
    const waitId = `ev_wait:gate_${waitSeq++}`
    const waitNode = makeBaseNode({
      id: waitId,
      ts: gStart,
      durationMs: durMs,
      kind: 'wait_gap',
      source: 'orca_cli',
      confidence: 'exact',
      title: `Gate: ${sanitizeShort(g.title || g.id, 48)}`,
      action: isOpen ? 'gate_open' : 'gate_wait',
      linkedNodeId: g.taskId ? `task:${g.taskId}` : null,
      suspiciousFlags: [
        {
          ruleId: 'time_parallelism.wait_or_preflight_block',
          severity: isCrit ? 'critical' : 'warn',
          threshold: `open or >= ${RETRO_THRESHOLDS.GATE_OR_INBOX_WAIT_MS / 1000}s`,
          observed: isOpen ? `open (${fmtDurSec(durMs)})` : fmtDurSec(durMs),
          reason: isOpen ? `Decision gate "${g.title || g.id}" is still open` : `Decision gate blocked for ${fmtDurSec(durMs)}`,
        },
      ],
      l2Evidence: [
        {
          ts: gStart,
          msg: `Gate ${g.id} (${g.status}) waited ${fmtDurSec(durMs)}`,
          durationMs: durMs,
          level: isCrit ? 'err' : 'info',
        },
      ],
    })
    nodes.push(waitNode)
    const hostSpans = g.taskId ? spanEventByTaskId.get(`task:${g.taskId}`) : undefined
    const parentId = hostSpans?.[0]?.id ?? startNode.id
    addEdge(parentId, waitId, 'causal', 'dep', isOpen ? 'open gate' : fmtDurSec(durMs))
  }

  // Inbox messages & flowEvents -> handoff nodes + unanswered question wait_gap nodes
  interface TransferRecord {
    fromSpanId: string
    toSpanId: string
    ts: number
    label: string
    source: EventSource
    strength: EventStrength
    actionKind: 'done' | 'question' | 'handoff' | 'inbox' | 'message'
    deliveryMs: number | null
  }
  const transfers: TransferRecord[] = []
  const transferKeys = new Set<string>()
  const pushTransfer = (tr: TransferRecord) => {
    if (tr.fromSpanId === tr.toSpanId) return
    const bucket = Math.round(tr.ts / 2_000)
    const key = `${tr.fromSpanId}|${tr.toSpanId}|${bucket}`
    if (transferKeys.has(key)) return
    transferKeys.add(key)
    transfers.push(tr)
  }

  const inboxAvailable = Boolean(snapshot?.inboxAvailable)
  const nodeByIdNow = () => new Map(nodes.map((n) => [n.id, n]))

  if (inboxAvailable && snapshot?.inboxMessages) {
    const tempById = nodeByIdNow()
    for (const msg of snapshot.inboxMessages) {
      const mTs = parseTimestampMs(msg.created_at) ?? baseTs
      if (isUnansweredQuestion(msg)) {
        const waitMs = Math.max(0, nowMs - mTs)
        if (waitMs >= RETRO_THRESHOLDS.GATE_OR_INBOX_WAIT_MS) {
          const isCrit = waitMs >= RETRO_THRESHOLDS.GATE_OR_INBOX_CRIT_MS
          const waitId = `ev_wait:inbox_${waitSeq++}`
          const fromSpan = extractHandleKeys(msg.from_handle).map((k) => handleToSpanId.get(k)).find(Boolean)
          nodes.push(
            makeBaseNode({
              id: waitId,
              ts: mTs,
              durationMs: waitMs,
              kind: 'wait_gap',
              source: 'orca_inbox',
              confidence: 'exact',
              title: `Unanswered: ${sanitizeShort(msg.subject || msg.id, 44)}`,
              action: 'unanswered_question',
              linkedNodeId: fromSpan ? (tempById.get(fromSpan)?.linkedNodeId ?? null) : null,
              suspiciousFlags: [
                {
                  ruleId: 'time_parallelism.wait_or_preflight_block',
                  severity: isCrit ? 'critical' : 'warn',
                  threshold: `>= ${RETRO_THRESHOLDS.GATE_OR_INBOX_WAIT_MS / 1000}s unanswered`,
                  observed: fmtDurSec(waitMs),
                  reason: `Inbox question ${msg.id} unanswered for ${fmtDurSec(waitMs)}`,
                },
              ],
              l2Evidence: [
                {
                  ts: mTs,
                  msg: `Inbox question ${msg.id} pending (${fmtDurSec(waitMs)})`,
                  durationMs: waitMs,
                  level: isCrit ? 'err' : 'info',
                },
              ],
            })
          )
          addEdge(fromSpan ?? startNode.id, waitId, 'causal', 'inbox', fmtDurSec(waitMs))
        }
        continue
      }

      const fromSpan = extractHandleKeys(msg.from_handle).map((k) => handleToSpanId.get(k)).find(Boolean)
      const toSpan = extractHandleKeys(msg.to_handle).map((k) => handleToSpanId.get(k)).find(Boolean)
      if (!fromSpan || !toSpan || fromSpan === toSpan) continue
      const fConf = tempById.get(fromSpan)?.confidence ?? 'exact'
      const tConf = tempById.get(toSpan)?.confidence ?? 'exact'
      const mType = (msg.type ?? '').toLowerCase()
      const outcome = typeof msg.payload?.outcome === 'string' ? msg.payload.outcome.toLowerCase() : ''
      const actionKind: TransferRecord['actionKind'] =
        mType === 'worker_done' || outcome === 'done'
          ? 'done'
          : mType === 'worker_question' || mType === 'question'
            ? 'question'
            : 'inbox'
      const deliveredTs = parseTimestampMs(msg.delivered_at)
      const deliveryMs = deliveredTs !== null && deliveredTs > mTs ? Math.round(deliveredTs - mTs) : null
      pushTransfer({
        fromSpanId: fromSpan,
        toSpanId: toSpan,
        ts: mTs,
        label: sanitizeShort(msg.subject || msg.type || 'inbox', 40),
        source: 'orca_inbox',
        strength: fConf === 'inferred' || tConf === 'inferred' ? 'inferred' : 'causal',
        actionKind,
        deliveryMs,
      })
    }
  }

  // Also include flowEvents (handoff/message) from v7/swarm sessions
  if (graph.flowEvents && graph.flowEvents.length > 0) {
    const tempById = nodeByIdNow()
    for (const fe of graph.flowEvents) {
      if (fe.kind !== 'handoff' && fe.kind !== 'message') continue
      const fromSpan = spanEventByTreeId.get(fe.fromNodeId)?.id ?? handleToSpanId.get(fe.fromNodeId.toLowerCase())
      const toSpan = spanEventByTreeId.get(fe.toNodeId)?.id ?? handleToSpanId.get(fe.toNodeId.toLowerCase())
      if (!fromSpan || !toSpan || fromSpan === toSpan) continue
      const fNode = tempById.get(fromSpan)
      const tNode = tempById.get(toSpan)
      const strength: EventStrength =
        fNode?.confidence === 'inferred' || tNode?.confidence === 'inferred' ? 'inferred' : 'causal'
      pushTransfer({
        fromSpanId: fromSpan,
        toSpanId: toSpan,
        ts: fe.ts,
        label: sanitizeShort(fe.summary || fe.kind, 40),
        source: fNode?.source ?? 'derived',
        strength,
        actionKind: fe.isDone ? 'done' : fe.kind === 'handoff' ? 'handoff' : 'message',
        deliveryMs: null,
      })
    }
  }

  transfers.sort((a, b) => a.ts - b.ts || a.fromSpanId.localeCompare(b.fromSpanId))
  const handoffNodesByPair = new Map<string, Array<{ node: EventNodeDto; tr: TransferRecord }>>()
  const allCurrentNodesById = nodeByIdNow()

  for (const tr of transfers) {
    const hId = `ev_ho:${handoffSeq++}`
    const fromNode = allCurrentNodesById.get(tr.fromSpanId)
    const toNode = allCurrentNodesById.get(tr.toSpanId)
    const fromTitle = fromNode?.agent || fromNode?.title || tr.fromSpanId
    const toTitle = toNode?.agent || toNode?.title || tr.toSpanId
    const hNode = makeBaseNode({
      id: hId,
      ts: tr.ts,
      durationMs: 0,
      kind: 'handoff',
      source: tr.source,
      confidence: tr.strength === 'causal' ? 'exact' : 'inferred',
      title: tr.label || 'handoff',
      action: tr.actionKind,
      agent: `${sanitizeShort(fromTitle, 20)} → ${sanitizeShort(toTitle, 20)}`,
      linkedNodeId: toNode?.linkedNodeId ?? null,
      l2Evidence: [
        {
          ts: tr.ts,
          msg: `${fromNode?.title ?? tr.fromSpanId} -> ${toNode?.title ?? tr.toSpanId}: ${tr.label}`,
          durationMs: tr.deliveryMs,
          level: tr.actionKind === 'done' ? 'ok' : 'info',
        },
      ],
    })
    nodes.push(hNode)
    const pairKey = [tr.fromSpanId, tr.toSpanId].sort().join('<=>')
    let arr = handoffNodesByPair.get(pairKey)
    if (!arr) {
      arr = []
      handoffNodesByPair.set(pairKey, arr)
    }
    arr.push({ node: hNode, tr })
  }

  // Detect cross-agent ping-pong loops (>= 2 completed round-trips in both directions)
  for (const [pairKey, items] of handoffNodesByPair.entries()) {
    const [a, b] = pairKey.split('<=>')
    const abCount = items.filter((i) => i.tr.fromSpanId === a && i.tr.toSpanId === b).length
    const baCount = items.filter((i) => i.tr.fromSpanId === b && i.tr.toSpanId === a).length
    const completedRounds = Math.min(abCount, baCount)
    const hasLoop = completedRounds >= RETRO_THRESHOLDS.PING_PONG_LOOP_WARN_ROUNDS
    const loopId = hasLoop ? `loop_pp_${loopSeq++}` : null
    if (hasLoop && loopId) {
      const isCrit = completedRounds >= RETRO_THRESHOLDS.PING_PONG_LOOP_CRIT_ROUNDS
      const sev: SuspiciousFlag['severity'] = isCrit ? 'critical' : 'warn'
      const firstTs = items[0].node.ts
      const lastTs = items[items.length - 1].node.ts
      items.forEach(({ node }, idx) => {
        node.loopId = loopId
        node.roundLabel = `R${Math.floor(idx / 2) + 1}`
        if (idx === items.length - 1 || idx === 0) {
          node.suspiciousFlags.push({
            ruleId: 'rework_errors.ping_pong_loop',
            severity: sev,
            threshold: `>= ${RETRO_THRESHOLDS.PING_PONG_LOOP_WARN_ROUNDS} rounds`,
            observed: `${completedRounds} rounds (${abCount}⇄${baCount})`,
            reason: `Bidirectional cross-agent rework loop detected (${abCount}⇄${baCount})`,
          })
        }
      })
      loops.push({
        id: loopId,
        kind: 'cross_agent_rework',
        nodeIds: items.map((i) => i.node.id),
        rounds: completedRounds,
        durationMs: Math.max(0, lastTs - firstTs),
        tokens: 0,
        hasInferredEdge: items.some((i) => i.tr.strength === 'inferred'),
        summary: `Cross-agent ping-pong loop: ${completedRounds} rounds (${abCount}⇄${baCount})`,
      })
    }
    for (const { node, tr } of items) {
      addEdge(tr.fromSpanId, node.id, tr.strength, 'inbox', tr.label, loopId)
      addEdge(node.id, tr.toSpanId, tr.strength, 'inbox', null, loopId)
    }
  }

  // Detect dispatch retry / follow-up rework chains (>= 2 rework hops = >= 3 dispatches)
  const dispatchTreeNodes = spanNodesToEmit.filter((n) => n.kind === 'dispatch')
  const chainParentById = new Map<string, string>()
  for (const d of dispatchTreeNodes) {
    const prev = d.retryOf ?? d.followUpOf
    if (prev && treeNodeById.has(prev)) chainParentById.set(d.id, prev)
  }
  const chainChildrenById = new Map<string, TreeNodeDto[]>()
  for (const [cid, pid] of chainParentById.entries()) {
    const child = treeNodeById.get(cid)!
    let arr = chainChildrenById.get(pid)
    if (!arr) {
      arr = []
      chainChildrenById.set(pid, arr)
    }
    arr.push(child)
  }
  const visitedChainRoots = new Set<string>()
  for (const d of dispatchTreeNodes) {
    if (chainParentById.has(d.id) || visitedChainRoots.has(d.id)) continue
    visitedChainRoots.add(d.id)
    const chain: TreeNodeDto[] = [d]
    const queue = [...(chainChildrenById.get(d.id) ?? [])]
    while (queue.length > 0) {
      const cur = queue.shift()!
      if (chain.some((x) => x.id === cur.id)) continue
      chain.push(cur)
      queue.push(...(chainChildrenById.get(cur.id) ?? []))
    }
    if (chain.length < 2) continue
    chain.sort((a, b) => (a.startedAt ?? baseTs) - (b.startedAt ?? baseTs) || a.id.localeCompare(b.id))
    const reworkHops = chain.length - 1
    const isLoop = reworkHops >= RETRO_THRESHOLDS.PING_PONG_LOOP_WARN_ROUNDS
    const loopId = isLoop ? `loop_rw_${loopSeq++}` : null
    if (isLoop && loopId) {
      const isCrit = reworkHops >= RETRO_THRESHOLDS.PING_PONG_LOOP_CRIT_ROUNDS
      const sev: SuspiciousFlag['severity'] = isCrit ? 'critical' : 'warn'
      const loopNodeIds: string[] = []
      let loopTokens = 0
      let hasInferred = false
      chain.forEach((cn, idx) => {
        const sn = spanEventByTreeId.get(cn.id)
        if (!sn) return
        sn.loopId = loopId
        sn.roundLabel = `R${idx + 1}`
        loopNodeIds.push(sn.id)
        loopTokens += cn.tokens
        if (sn.confidence === 'inferred') hasInferred = true
        if (idx >= 1) {
          sn.suspiciousFlags.push({
            ruleId: 'rework_errors.ping_pong_loop',
            severity: sev,
            threshold: `>= ${RETRO_THRESHOLDS.PING_PONG_LOOP_WARN_ROUNDS} rework rounds`,
            observed: `${reworkHops} rework hops (${chain.length} dispatches)`,
            reason: `Retry/follow-up chain reached ${reworkHops} rework rounds`,
          })
          sn.l2Evidence.push({
            ts: sn.ts,
            msg: `Rework round R${idx + 1} (${cn.isRetry ? 'retry' : 'follow_up'})`,
            durationMs: sn.durationMs > 0 ? sn.durationMs : null,
            level: isCrit ? 'err' : 'info',
          })
        }
      })
      const firstNode = spanEventByTreeId.get(chain[0].id)
      const lastNode = spanEventByTreeId.get(chain[chain.length - 1].id)
      loops.push({
        id: loopId,
        kind: 'cross_agent_rework',
        nodeIds: loopNodeIds,
        rounds: reworkHops,
        durationMs: firstNode && lastNode ? Math.max(0, lastNode.ts + lastNode.durationMs - firstNode.ts) : 0,
        tokens: loopTokens,
        hasInferredEdge: hasInferred,
        summary: `Rework chain: ${reworkHops} rounds across ${chain.length} dispatches`,
      })
    }
    for (const cn of chain.slice(1)) {
      const prevId = chainParentById.get(cn.id)
      const fromSn = prevId ? spanEventByTreeId.get(prevId) : undefined
      const toSn = spanEventByTreeId.get(cn.id)
      if (!fromSn || !toSn) continue
      const strength: EventStrength =
        fromSn.confidence === 'inferred' || toSn.confidence === 'inferred' ? 'inferred' : 'causal'
      addEdge(
        fromSn.id,
        toSn.id,
        strength,
        cn.isRetry ? 'retry' : 'follow_up',
        cn.isRetry ? 'retry' : 'follow-up',
        loopId
      )
    }
  }

  // Topology: task deps, parallel Fork/Join, and early-exit bypass
  const primarySpans =
    graph.run.source === 'session'
      ? spanNodesToEmit.filter((n) => n.kind === 'subagent' && n.parentId === graph.tree.id)
      : spanNodesToEmit.filter((n) => n.kind === 'dispatch' && !chainParentById.has(n.id))

  // Map explicit task deps -> span deps (insert join node for diamond targets with >= 2 predecessors)
  const depPredecessors = new Map<string, Set<string>>()
  const depSuccessors = new Map<string, Set<string>>()
  const allSpanById = new Map<string, EventNodeDto>()
  for (const sn of spanEventByTreeId.values()) allSpanById.set(sn.id, sn)

  for (const tn of primarySpans) {
    const tid = taskIdByDispatchTreeId.get(tn.id)
    const tNode = tid ? taskNodeById.get(tid) : undefined
    if (!tNode || tNode.deps.length === 0) continue
    for (const depTaskId of tNode.deps) {
      const depSpans = spanEventByTaskId.get(depTaskId) ?? []
      for (const depSn of depSpans) {
        const curSn = spanEventByTreeId.get(tn.id)
        if (!curSn || depSn.id === curSn.id) continue
        let preds = depPredecessors.get(curSn.id)
        if (!preds) {
          preds = new Set()
          depPredecessors.set(curSn.id, preds)
        }
        preds.add(depSn.id)
        let succs = depSuccessors.get(depSn.id)
        if (!succs) {
          succs = new Set()
          depSuccessors.set(depSn.id, succs)
        }
        succs.add(curSn.id)
      }
    }
  }

  for (const [targetId, preds] of depPredecessors.entries()) {
    const curSn = allSpanById.get(targetId)
    if (!curSn) continue
    if (preds.size >= 2) {
      const predNodes = [...preds]
        .map((pid) => allSpanById.get(pid))
        .filter((n): n is EventNodeDto => Boolean(n))
      const joinTs = Math.max(...predNodes.map((n) => n.ts + n.durationMs))
      const joinNode = makeBaseNode({
        id: `ev_join:${joinSeq++}`,
        ts: joinTs,
        durationMs: 0,
        kind: 'join',
        source: 'derived',
        confidence: predNodes.some((n) => n.confidence === 'inferred') ? 'inferred' : 'exact',
        title: `Join (${predNodes.length})`,
        action: 'join',
        linkedNodeId: curSn.linkedNodeId,
      })
      nodes.push(joinNode)
      for (const p of predNodes) {
        addEdge(p.id, joinNode.id, p.confidence === 'inferred' ? 'inferred' : 'causal', 'join', null)
      }
      addEdge(joinNode.id, curSn.id, curSn.confidence === 'inferred' ? 'inferred' : 'causal', 'dep', null)
    } else {
      for (const pid of preds) {
        const depSn = allSpanById.get(pid)
        if (!depSn) continue
        const strength: EventStrength =
          depSn.confidence === 'inferred' || curSn.confidence === 'inferred' ? 'inferred' : 'causal'
        addEdge(depSn.id, curSn.id, strength, 'dep', null)
      }
    }
  }

  // Group primary root spans with overlapping windows (>= 2 concurrent) behind a Fork node
  const rootPrimarySpans = primarySpans
    .map((tn) => spanEventByTreeId.get(tn.id)!)
    .filter((sn) => sn && !depPredecessors.has(sn.id))
    .sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id))

  const rootEntryId =
    graph.run.source === 'session'
      ? (spanEventByTreeId.get(graph.tree.id)?.id ?? startNode.id)
      : startNode.id
  if (graph.run.source === 'session' && rootEntryId !== startNode.id) {
    addEdge(startNode.id, rootEntryId, 'causal', 'dep', null)
  }

  const endNode = makeBaseNode({
    id: `ev_end:${runId}`,
    ts: Math.max(endMs, startMs),
    durationMs: 0,
    kind: 'milestone',
    source: graph.run.source === 'session' ? 'derived' : 'orca_cli',
    confidence: 'exact',
    title: 'End',
    action: 'end',
    linkedNodeId: graph.tree.id,
  })

  if (rootPrimarySpans.length >= 2) {
    const forkTs = Math.min(...rootPrimarySpans.map((s) => s.ts))
    const forkNode = makeBaseNode({
      id: `ev_fork:${forkSeq++}`,
      ts: forkTs,
      durationMs: 0,
      kind: 'fork',
      source: 'derived',
      confidence: 'exact',
      title: `Fork (${rootPrimarySpans.length})`,
      action: 'fork',
      linkedNodeId: graph.tree.id,
    })
    nodes.push(forkNode)
    addEdge(rootEntryId, forkNode.id, 'causal', 'fork', null)
    for (const s of rootPrimarySpans) {
      addEdge(forkNode.id, s.id, s.confidence === 'inferred' ? 'inferred' : 'causal', 'fork', null)
    }

    // Check which siblings exit early via explicit downstream deps (not all siblings share them)
    const joinMembers = rootPrimarySpans.filter((s) => {
      const succs = depSuccessors.get(s.id)
      if (!succs || succs.size === 0) return true
      // Keep in join only if downstream targets don't exist; exclusive bypass goes direct s -> next!
      return false
    })
    if (joinMembers.length >= 2) {
      const joinTs = Math.max(...joinMembers.map((s) => s.ts + s.durationMs))
      const joinNode = makeBaseNode({
        id: `ev_join:${joinSeq++}`,
        ts: joinTs,
        durationMs: 0,
        kind: 'join',
        source: 'derived',
        confidence: 'exact',
        title: `Join (${joinMembers.length})`,
        action: 'join',
        linkedNodeId: graph.tree.id,
      })
      nodes.push(joinNode)
      for (const s of joinMembers) {
        addEdge(s.id, joinNode.id, s.confidence === 'inferred' ? 'inferred' : 'causal', 'join', null)
      }
      addEdge(joinNode.id, endNode.id, 'causal', 'dep', null)
    } else {
      for (const s of joinMembers) {
        addEdge(s.id, endNode.id, s.confidence === 'inferred' ? 'inferred' : 'causal', 'dep', null)
      }
    }
  } else {
    for (const s of rootPrimarySpans) {
      addEdge(rootEntryId, s.id, s.confidence === 'inferred' ? 'inferred' : 'causal', 'dep', null)
    }
  }

  // Connect nested subagents (for Orca runs and depth >= 2 session subagents)
  for (const tn of spanNodesToEmit) {
    if (tn.kind !== 'subagent' || !tn.parentId) continue
    if (graph.run.source === 'session' && tn.parentId === graph.tree.id) continue
    const pSn = spanEventByTreeId.get(tn.parentId)
    const cSn = spanEventByTreeId.get(tn.id)
    if (pSn && cSn) {
      addEdge(pSn.id, cSn.id, cSn.confidence === 'inferred' ? 'inferred' : 'causal', 'dep', 'subagent')
    }
  }

  // Connect remaining terminal spans (those with no outgoing dep/join/fork/follow_up/retry) to end milestone
  const hasForwardOut = new Set<string>()
  for (const e of edges) {
    if (e.kind === 'dep' || e.kind === 'join' || e.kind === 'follow_up' || e.kind === 'retry' || e.kind === 'fork') {
      hasForwardOut.add(e.from)
    }
  }
  const hasSpanNodes = spanNodesToEmit.length > 0
  if (hasSpanNodes) {
    nodes.push(endNode)
    for (const sn of spanEventByTreeId.values()) {
      if (!hasForwardOut.has(sn.id)) {
        addEdge(sn.id, endNode.id, sn.confidence === 'inferred' ? 'inferred' : 'causal', 'dep', null)
      }
    }
  }

  nodes.sort((a, b) => a.ts - b.ts || NODE_KIND_ORDER[a.kind] - NODE_KIND_ORDER[b.kind] || a.id.localeCompare(b.id))

  const criticalPath = computeCriticalPath(nodes, edges, Math.max(0, endMs - startMs))

  // Top-3 issues
  const issueCandidates: Array<{
    sev: number
    kindRank: number
    item: EventGraphDto['topIssues'][number]
    dedupeKey: string
  }> = []
  for (const n of nodes) {
    for (const fl of n.suspiciousFlags) {
      const kind: EventGraphDto['topIssues'][number]['kind'] =
        fl.ruleId === 'rework_errors.tool_error_streak'
          ? 'error'
          : fl.ruleId === 'rework_errors.ping_pong_loop'
            ? 'loop'
            : fl.ruleId === 'context_health.compaction_or_cache_cliff'
              ? 'cache'
              : 'wait'
      const kindRank = kind === 'error' ? 0 : kind === 'loop' ? 1 : kind === 'wait' ? 2 : 3
      issueCandidates.push({
        sev: SEVERITY_RANK[fl.severity],
        kindRank,
        dedupeKey: n.loopId ?? `${n.id}:${kind}`,
        item: {
          nodeId: n.id,
          loopId: n.loopId,
          kind,
          label: sanitizeShort(`${nodeLabel(treeNodeById.get(n.linkedNodeId ?? '') ?? { id: n.id, title: n.title } as TreeNodeDto)}: ${fl.observed}`, 72),
        },
      })
    }
  }
  issueCandidates.sort((a, b) => a.sev - b.sev || a.kindRank - b.kindRank)
  const seenIssueKeys = new Set<string>()
  const topIssues: EventGraphDto['topIssues'] = []
  for (const cand of issueCandidates) {
    if (seenIssueKeys.has(cand.dedupeKey)) continue
    seenIssueKeys.add(cand.dedupeKey)
    topIssues.push(cand.item)
    if (topIssues.length >= 3) break
  }

  return enforceEventGraphBudget({
    subjectId: runId,
    nodes,
    edges,
    loops,
    criticalPath,
    topIssues,
    coverage: {
      inboxAvailable,
      hasLegacyV6Files,
      truncated: false,
    },
  })
}

export function summarizeEventGraph(eg: EventGraphDto): EventGraphSummaryDto {
  return {
    subjectId: eg.subjectId,
    nodeCount: eg.nodes.length,
    edgeCount: eg.edges.length,
    loopCount: eg.loops.length,
    flaggedNodeCount: eg.nodes.filter((n) => n.suspiciousFlags.length > 0).length,
    criticalPath: {
      nodeIds: [...eg.criticalPath.nodeIds],
      edgeIds: [...eg.criticalPath.edgeIds],
      totalDurationMs: eg.criticalPath.totalDurationMs,
      sharePct: eg.criticalPath.sharePct,
      hasInferredSegments: eg.criticalPath.hasInferredSegments,
    },
    topIssues: eg.topIssues.map((t) => ({ ...t })),
    coverage: { ...eg.coverage },
  }
}

export function countJsonObjects(value: unknown): number {
  let count = 0
  const stack: unknown[] = [value]
  while (stack.length > 0) {
    const cur = stack.pop()
    if (!cur || typeof cur !== 'object') continue
    count++
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) {
        const item = cur[i]
        if (item && typeof item === 'object') stack.push(item)
      }
    } else {
      for (const v of Object.values(cur as Record<string, unknown>)) {
        if (v && typeof v === 'object') stack.push(v)
      }
    }
  }
  return count
}

function fitsBudget(value: unknown, maxBytes: number, maxObjects: number): boolean {
  if (maxBytes <= 0 || maxObjects <= 0) return false
  if (countJsonObjects(value) >= maxObjects) return false
  return Buffer.byteLength(JSON.stringify(value), 'utf8') < maxBytes
}

function pruneGraphToNodes(
  base: EventGraphDto,
  keptNodes: EventNodeDto[],
  opts?: { dropFlags?: boolean; dropLoops?: boolean }
): EventGraphDto {
  const ordered = [...keptNodes].sort(
    (a, b) => a.ts - b.ts || NODE_KIND_ORDER[a.kind] - NODE_KIND_ORDER[b.kind] || a.id.localeCompare(b.id)
  )
  const keptSet = new Set(ordered.map((n) => n.id))
  const finalNodes = opts?.dropFlags
    ? ordered.map((n) => ({ ...n, suspiciousFlags: [], l2Evidence: [] }))
    : ordered
  const keptEdges = base.edges.filter((e) => keptSet.has(e.from) && keptSet.has(e.to))
  const keptEdgeSet = new Set(keptEdges.map((e) => e.id))
  const keptLoops = opts?.dropLoops
    ? []
    : base.loops
        .map((l) => ({ ...l, nodeIds: l.nodeIds.filter((id) => keptSet.has(id)) }))
        .filter((l) => l.nodeIds.length > 0)
  return {
    subjectId: base.subjectId,
    nodes: finalNodes,
    edges: keptEdges,
    loops: keptLoops,
    criticalPath: {
      ...base.criticalPath,
      nodeIds: base.criticalPath.nodeIds.filter((id) => keptSet.has(id)),
      edgeIds: base.criticalPath.edgeIds.filter((id) => keptEdgeSet.has(id)),
    },
    topIssues: base.topIssues.filter((t) => keptSet.has(t.nodeId)),
    coverage: { ...base.coverage, truncated: true },
  }
}

export function capEventGraphForResponse(basePayload: unknown, eg: EventGraphDto): EventGraphDto {
  const baseBytes = Buffer.byteLength(JSON.stringify(basePayload), 'utf8')
  const baseObjs = countJsonObjects(basePayload)
  const maxBytes = Math.max(0, EVENT_GRAPH_IPC_MAX_BYTES - baseBytes - 2_048)
  const maxObjects = Math.max(0, EVENT_GRAPH_IPC_MAX_OBJECTS - baseObjs - 32)
  return enforceEventGraphBudget(eg, { maxBytes, maxObjects })
}

export function enforceEventGraphBudget(
  eg: EventGraphDto,
  opts?: { maxBytes?: number; maxObjects?: number }
): EventGraphDto {
  const maxBytes = opts?.maxBytes ?? EVENT_GRAPH_DEFAULT_MAX_BYTES
  const maxObjects = opts?.maxObjects ?? EVENT_GRAPH_DEFAULT_MAX_OBJECTS
  if (fitsBudget(eg, maxBytes, maxObjects)) return eg

  const emptyShell: EventGraphDto = {
    subjectId: eg.subjectId,
    nodes: [],
    edges: [],
    loops: [],
    criticalPath: {
      nodeIds: [],
      edgeIds: [],
      totalDurationMs: eg.criticalPath.totalDurationMs,
      sharePct: eg.criticalPath.sharePct,
      hasInferredSegments: eg.criticalPath.hasInferredSegments,
    },
    topIssues: [],
    coverage: { ...eg.coverage, truncated: true },
  }
  if (maxBytes <= 0 || maxObjects <= 0) return emptyShell

  // Pass 1: trim l2Evidence first (keep max 1 concise entry on flagged/inferred nodes)
  const pass1: EventGraphDto = {
    ...eg,
    nodes: eg.nodes.map((n) => ({
      ...n,
      l2Evidence:
        n.suspiciousFlags.length > 0 || n.confidence === 'inferred'
          ? n.l2Evidence.slice(0, 1).map((e) => ({
              ...e,
              msg: sanitizeShort(e.msg, 80),
            }))
          : [],
    })),
    coverage: { ...eg.coverage, truncated: true },
  }
  if (fitsBudget(pass1, maxBytes, maxObjects)) return pass1

  // Pass 2: clear l2Evidence and bulky optional text across all nodes
  const pass2: EventGraphDto = {
    ...pass1,
    nodes: pass1.nodes.map((n) => ({ ...n, l2Evidence: [], skillsSummary: null, branch: null })),
    coverage: { ...eg.coverage, truncated: true },
  }
  if (fitsBudget(pass2, maxBytes, maxObjects)) return pass2

  // Pass 3+: prioritize milestones, criticalPath, topIssues, critical flags, loops, warn flags, then others
  const cpSet = new Set(eg.criticalPath.nodeIds)
  const topIssueSet = new Set(eg.topIssues.map((t) => t.nodeId))
  const loopNodeSet = new Set(eg.loops.flatMap((l) => l.nodeIds))
  const nodePriority = (n: EventNodeDto): number => {
    if (n.kind === 'milestone' || cpSet.has(n.id) || topIssueSet.has(n.id)) return 0
    if (n.suspiciousFlags.some((f) => f.severity === 'critical') || loopNodeSet.has(n.id)) return 1
    if (n.suspiciousFlags.length > 0) return 2
    return 3
  }
  const rankedNodes = [...pass2.nodes].sort(
    (a, b) => nodePriority(a) - nodePriority(b) || a.ts - b.ts || a.id.localeCompare(b.id)
  )

  for (const limit of [400, 200, 100, 50, 20, 10, 5, 2, 1]) {
    if (rankedNodes.length === 0) break
    const cand = pruneGraphToNodes(pass2, rankedNodes.slice(0, limit))
    if (fitsBudget(cand, maxBytes, maxObjects)) return cand
    const candNoLoops = pruneGraphToNodes(pass2, rankedNodes.slice(0, limit), { dropLoops: true })
    if (fitsBudget(candNoLoops, maxBytes, maxObjects)) return candNoLoops
    const candBare = pruneGraphToNodes(pass2, rankedNodes.slice(0, limit), { dropFlags: true, dropLoops: true })
    if (fitsBudget(candBare, maxBytes, maxObjects)) return candBare
  }

  return fitsBudget(emptyShell, maxBytes, maxObjects) ? emptyShell : emptyShell
}
