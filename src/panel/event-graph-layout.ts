/**
 * Pure zero-DOM 2D vertical layout & loop-projection engine for Event Flow Graph.
 * Projects a single backend EventGraphDto into either:
 *   - 'cycle' (default): internal error streaks as self-loops + cross-agent rework as bidirectional cycle arcs
 *   - 'unrolled': flat chronological nodes + R1 -> R2 -> R3 alternating staircase
 * Guarantees: zero node/pill bbox overlap, monotonic ts -> y, valid edge endpoints.
 * Mirrored inside src/panel/index.html (BEGIN/END EVENT_GRAPH_LAYOUT) for self-contained rendering.
 */
import type {
  EventEdgeDto,
  EventGraphDto,
  EventL2Entry,
  EventNodeDto,
  EventNodeKind,
  LoopClusterDto,
  SuspiciousFlag,
} from '../protocol'

export type EventGraphLoopMode = 'cycle' | 'unrolled'

export interface EventGraphLayoutNode {
  id: string
  primaryNodeId: string
  sourceNodeIds: string[]
  kind: EventNodeKind
  ts: number
  durationMs: number
  x: number
  y: number
  w: number
  h: number
  row: number
  title: string
  action: string | null
  agent: string | null
  provider: EventNodeDto['provider']
  model: string | null
  tokens: number | null
  contextPct: number | null
  timingSplit: { llmMs: number; toolMs: number; waitMs: number }
  confidence: 'exact' | 'inferred'
  source: EventNodeDto['source']
  linkedNodeId: string | null
  loopId: string | null
  roundLabel: string | null
  isCycleAggregate: boolean
  hasSelfLoop: boolean
  suspiciousFlags: SuspiciousFlag[]
  l2Evidence: EventL2Entry[]
  inCriticalPath: boolean
  hasSuspicious: boolean
  hasWait: boolean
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
}

export interface EventGraphLayoutPill {
  id: string
  edgeId: string
  text: string
  tone: '' | 'crit' | 'warn' | 'good' | 'sub'
  targetNodeId: string
  x: number
  y: number
  w: number
  h: number
}

export interface EventGraphLayoutEdge {
  id: string
  from: string
  to: string
  d: string
  strength: 'causal' | 'inferred'
  kind: EventEdgeDto['kind']
  isCycle: boolean
  isSelfLoop: boolean
  isCritical: boolean
  isBypass: boolean
  loopId: string | null
  pill: EventGraphLayoutPill | null
}

export interface EventGraphLayoutRegion {
  id: string
  loopId: string
  kind: LoopClusterDto['kind']
  x: number
  y: number
  w: number
  h: number
  rounds: number
  durationMs: number
  tokens: number
  hasInferredEdge: boolean
  summary: string
  memberIds: string[]
  toggleTarget: EventGraphLoopMode
}

export interface EventGraphLayoutTick {
  y: number
  ts: number
  label: string
}

export interface EventGraphLayoutResult {
  mode: EventGraphLoopMode
  stageWidth: number
  stageHeight: number
  nodes: EventGraphLayoutNode[]
  edges: EventGraphLayoutEdge[]
  pills: EventGraphLayoutPill[]
  regions: EventGraphLayoutRegion[]
  timeTicks: EventGraphLayoutTick[]
  nodeIdMap: Record<string, string>
}

interface Box {
  x: number
  y: number
  w: number
  h: number
}

interface ProjectedEdge {
  id: string
  from: string
  to: string
  strength: 'causal' | 'inferred'
  kind: EventEdgeDto['kind']
  label: string | null
  loopId: string | null
  isCycle: boolean
  isSelfLoop: boolean
  isCritical: boolean
  arcDir: 'none' | 'top' | 'bottom' | 'self'
  pillTone: '' | 'crit' | 'warn' | 'good' | 'sub'
  pillTargetId: string | null
}

interface CyclePairSpec {
  loop: LoopClusterDto
  aId: string
  bId: string
  adjacent: boolean
}

interface StaircaseSpec {
  loop: LoopClusterDto
  memberIds: string[]
}

const NODE_KIND_ORDER: Record<EventNodeKind, number> = {
  milestone: 0,
  fork: 1,
  span: 2,
  handoff: 3,
  error_pulse: 4,
  wait_gap: 5,
  join: 6,
}

const NODE_SIZES: Record<EventNodeKind, { w: number; h: number }> = {
  milestone: { w: 268, h: 118 },
  fork: { w: 224, h: 86 },
  join: { w: 224, h: 86 },
  wait_gap: { w: 268, h: 118 },
  span: { w: 268, h: 136 },
  error_pulse: { w: 252, h: 112 },
  handoff: { w: 252, h: 112 },
}

const LEFT_GUTTER = 36
const RIGHT_PAD = 42
const TOP_PAD = 34
const BOTTOM_PAD = 46
const H_GAP = 36
const SELF_LOOP_GAP = 148
const CYCLE_PAIR_GAP = 176
const STAIRCASE_GAP = 156
const BASE_V_GAP = 56
const PILL_H = 20
const PILL_NODE_PAD = 6
const PILL_PILL_PAD = 5
const WAIT_BLOCK_RULE = 'time_parallelism.wait_or_preflight_block'
const TIME_RAIL_MIN_X = 20

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function clamp(lo: number, hi: number, v: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function pad2(n: number): string {
  return n < 10 ? '0' + String(n) : String(n)
}

function formatTickLabel(ts: number, showSec: boolean): string {
  const d = new Date(ts)
  const base = pad2(d.getHours()) + ':' + pad2(d.getMinutes())
  return showSec ? base + ':' + pad2(d.getSeconds()) : base
}

function estimatePillWidth(text: string): number {
  let w = 0
  for (let i = 0; i < text.length; i++) {
    w += text.charCodeAt(i) > 0x7f ? 10.6 : 6.2
  }
  return clamp(46, 214, Math.ceil(w) + 18)
}

function boxOverlaps(a: Box, b: Box, pad: number): boolean {
  return (
    a.x - pad < b.x + b.w &&
    a.x + a.w + pad > b.x &&
    a.y - pad < b.y + b.h &&
    a.y + a.h + pad > b.y
  )
}

function dedupeFlags(flags: readonly SuspiciousFlag[]): SuspiciousFlag[] {
  const seen = new Set<string>()
  const out: SuspiciousFlag[] = []
  for (let i = 0; i < flags.length; i++) {
    const f = flags[i]
    const key = f.ruleId + '|' + f.severity + '|' + f.observed
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      ruleId: f.ruleId,
      severity: f.severity,
      threshold: f.threshold,
      observed: f.observed,
      reason: f.reason,
    })
  }
  return out
}

function mergeL2(lists: readonly (readonly EventL2Entry[])[]): EventL2Entry[] {
  const seen = new Set<string>()
  const out: EventL2Entry[] = []
  for (let i = 0; i < lists.length; i++) {
    const list = lists[i]
    for (let j = 0; j < list.length; j++) {
      const item = list[j]
      const key = String(item.ts) + '|' + item.msg
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        ts: item.ts,
        msg: item.msg,
        durationMs: item.durationMs,
        level: item.level,
      })
    }
  }
  out.sort((a, b) => a.ts - b.ts || cmpStr(a.msg, b.msg))
  return out
}

function shortPillText(raw: string, maxLen: number): string {
  const s = raw.replace(/\s+/g, ' ').trim()
  if (s.length <= maxLen) return s
  return s.slice(0, Math.max(1, maxLen - 1)) + '…'
}

function bezierV(x1: number, y1: number, x2: number, y2: number): string {
  const dy = Math.max(24, Math.abs(y2 - y1) * 0.5)
  const r = (n: number) => Math.round(n * 10) / 10
  return `M ${r(x1)} ${r(y1)} C ${r(x1)} ${r(y1 + dy)}, ${r(x2)} ${r(y2 - dy)}, ${r(x2)} ${r(y2)}`
}

function bezierH(x1: number, y1: number, x2: number, y2: number): string {
  const mx = (x1 + x2) / 2
  const r = (n: number) => Math.round(n * 10) / 10
  return `M ${r(x1)} ${r(y1)} C ${r(mx)} ${r(y1)}, ${r(mx)} ${r(y2)}, ${r(x2)} ${r(y2)}`
}

function toLayoutNode(
  n: EventNodeDto,
  cpNodeSet: Set<string>,
  override?: Partial<EventGraphLayoutNode>
): EventGraphLayoutNode {
  const sz = NODE_SIZES[n.kind]
  const flags = dedupeFlags(override?.suspiciousFlags ?? n.suspiciousFlags)
  const hasWait =
    n.kind === 'wait_gap' ||
    flags.some((f) => f.ruleId === WAIT_BLOCK_RULE)
  const hasSusp = flags.some((f) => f.ruleId !== WAIT_BLOCK_RULE)
  return {
    id: override?.id ?? n.id,
    primaryNodeId: override?.primaryNodeId ?? n.id,
    sourceNodeIds: override?.sourceNodeIds ?? [n.id],
    kind: n.kind,
    ts: override?.ts ?? n.ts,
    durationMs: override?.durationMs ?? n.durationMs,
    x: 0,
    y: 0,
    w: sz.w,
    h: sz.h,
    row: 0,
    title: override?.title ?? n.title,
    action: override?.action !== undefined ? override.action : n.action,
    agent: override?.agent !== undefined ? override.agent : n.agent,
    provider: override?.provider !== undefined ? override.provider : n.provider,
    model: override?.model !== undefined ? override.model : n.model,
    tokens: override?.tokens !== undefined ? override.tokens : n.tokens,
    contextPct: override?.contextPct !== undefined ? override.contextPct : n.contextPct,
    timingSplit: override?.timingSplit ?? {
      llmMs: n.timingSplit.llmMs,
      toolMs: n.timingSplit.toolMs,
      waitMs: n.timingSplit.waitMs,
    },
    confidence: override?.confidence ?? n.confidence,
    source: override?.source ?? n.source,
    linkedNodeId: override?.linkedNodeId !== undefined ? override.linkedNodeId : n.linkedNodeId,
    loopId: override?.loopId !== undefined ? override.loopId : n.loopId,
    roundLabel: override?.roundLabel !== undefined ? override.roundLabel : n.roundLabel,
    isCycleAggregate: Boolean(override?.isCycleAggregate),
    hasSelfLoop: Boolean(override?.hasSelfLoop),
    suspiciousFlags: flags,
    l2Evidence: override?.l2Evidence ?? mergeL2([n.l2Evidence]),
    inCriticalPath: Boolean(override?.inCriticalPath ?? cpNodeSet.has(n.id)),
    hasSuspicious: Boolean(override?.hasSuspicious ?? (hasSusp || n.kind === 'error_pulse')),
    hasWait: Boolean(override?.hasWait ?? hasWait),
    estimatedCostUsd: override?.estimatedCostUsd !== undefined ? override.estimatedCostUsd : (n.estimatedCostUsd ?? null),
    cacheHitRate: override?.cacheHitRate !== undefined ? override.cacheHitRate : (n.cacheHitRate ?? null),
    requestCount: override?.requestCount !== undefined ? override.requestCount : (n.requestCount ?? null),
    turnCount: override?.turnCount !== undefined ? override.turnCount : (n.turnCount ?? null),
    branch: override?.branch !== undefined ? override.branch : (n.branch ?? null),
    toolErrorCount: override?.toolErrorCount !== undefined ? override.toolErrorCount : (n.toolErrorCount ?? null),
    compactionCount: override?.compactionCount !== undefined ? override.compactionCount : (n.compactionCount ?? null),
    humanGateMs: override?.humanGateMs !== undefined ? override.humanGateMs : (n.humanGateMs ?? null),
    inputTokens: override?.inputTokens !== undefined ? override.inputTokens : (n.inputTokens ?? null),
    cacheReadTokens: override?.cacheReadTokens !== undefined ? override.cacheReadTokens : (n.cacheReadTokens ?? null),
    cacheWriteTokens: override?.cacheWriteTokens !== undefined ? override.cacheWriteTokens : (n.cacheWriteTokens ?? null),
    outputTokens: override?.outputTokens !== undefined ? override.outputTokens : (n.outputTokens ?? null),
    reasoningTokens: override?.reasoningTokens !== undefined ? override.reasoningTokens : (n.reasoningTokens ?? null),
    skillsSummary: override?.skillsSummary !== undefined ? override.skillsSummary : (n.skillsSummary ?? null),
    mcpCalls: override?.mcpCalls !== undefined ? override.mcpCalls : (n.mcpCalls ?? null),
    mcpErrors: override?.mcpErrors !== undefined ? override.mcpErrors : (n.mcpErrors ?? null),
  }
}

export function resolveProjectedNodeId(
  layout: EventGraphLayoutResult,
  rawOrProjectedId: string | null | undefined
): string | null {
  if (!rawOrProjectedId) return null
  if (layout.nodes.some((n) => n.id === rawOrProjectedId)) return rawOrProjectedId
  const mapped = layout.nodeIdMap[rawOrProjectedId]
  if (mapped && layout.nodes.some((n) => n.id === mapped)) return mapped
  for (let i = 0; i < layout.nodes.length; i++) {
    if (layout.nodes[i].sourceNodeIds.indexOf(rawOrProjectedId) >= 0) return layout.nodes[i].id
  }
  return null
}

export function mapSelectionForLoopMode(
  _graph: EventGraphDto,
  currentSelectedId: string | null,
  fromLayout: EventGraphLayoutResult | null,
  toLayout: EventGraphLayoutResult
): string | null {
  if (!currentSelectedId) return null
  if (!fromLayout) return resolveProjectedNodeId(toLayout, currentSelectedId)
  const direct = toLayout.nodes.find((n) => n.id === currentSelectedId)
  if (direct) return direct.id
  const prev = fromLayout.nodes.find((n) => n.id === currentSelectedId)
  const sourceIds = prev ? prev.sourceNodeIds : [currentSelectedId]
  const primaryId = prev ? prev.primaryNodeId : currentSelectedId
  const exactMapped = resolveProjectedNodeId(toLayout, primaryId)
  if (exactMapped) return exactMapped
  for (let i = 0; i < sourceIds.length; i++) {
    const m = resolveProjectedNodeId(toLayout, sourceIds[i])
    if (m) return m
  }
  return null
}

export function computeEventGraphLayout(
  graph: EventGraphDto,
  options?: { loopMode?: EventGraphLoopMode; stageMinWidth?: number; locale?: 'zh' | 'en' }
): EventGraphLayoutResult {
  const mode: EventGraphLoopMode = options?.loopMode === 'unrolled' ? 'unrolled' : 'cycle'
  const locale: 'zh' | 'en' = options?.locale === 'zh' ? 'zh' : 'en'
  const stageMinWidth = Math.max(320, Math.round(options?.stageMinWidth ?? 480))

  if (!graph.nodes || graph.nodes.length === 0) {
    return {
      mode,
      stageWidth: stageMinWidth,
      stageHeight: 240,
      nodes: [],
      edges: [],
      pills: [],
      regions: [],
      timeTicks: [],
      nodeIdMap: {},
    }
  }

  const rawById = new Map<string, EventNodeDto>()
  for (let i = 0; i < graph.nodes.length; i++) {
    rawById.set(graph.nodes[i].id, graph.nodes[i])
  }
  const validEdges = (graph.edges || []).filter((e) => rawById.has(e.from) && rawById.has(e.to))
  const cpNodeSet = new Set(graph.criticalPath?.nodeIds || [])
  const cpEdgeSet = new Set(graph.criticalPath?.edgeIds || [])

  // Precompute incoming spans for resolving error_pulse host spans
  const incomingByTo = new Map<string, EventEdgeDto[]>()
  const outgoingByFrom = new Map<string, EventEdgeDto[]>()
  for (let i = 0; i < validEdges.length; i++) {
    const e = validEdges[i]
    let inc = incomingByTo.get(e.to)
    if (!inc) {
      inc = []
      incomingByTo.set(e.to, inc)
    }
    inc.push(e)
    let out = outgoingByFrom.get(e.from)
    if (!out) {
      out = []
      outgoingByFrom.set(e.from, out)
    }
    out.push(e)
  }

  const findHostSpanId = (pulse: EventNodeDto): string | null => {
    const inc = incomingByTo.get(pulse.id) || []
    for (let i = 0; i < inc.length; i++) {
      const fromNode = rawById.get(inc[i].from)
      if (fromNode && fromNode.kind === 'span') return fromNode.id
    }
    if (pulse.linkedNodeId) {
      for (let i = 0; i < graph.nodes.length; i++) {
        const cand = graph.nodes[i]
        if (cand.kind === 'span' && cand.linkedNodeId === pulse.linkedNodeId) return cand.id
      }
    }
    return null
  }

  const nodeIdMap: Record<string, string> = {}
  const projNodes = new Map<string, EventGraphLayoutNode>()
  const hiddenRawIds = new Set<string>()
  const extraEdges: ProjectedEdge[] = []
  const cyclePairs: CyclePairSpec[] = []
  const staircases: StaircaseSpec[] = []
  const anchorHostByPulse = new Map<string, string>()
  let synthEdgeSeq = 0

  // ---------- Stage 1: Projection ----------
  if (mode === 'cycle') {
    // 1a. Fold internal_error_streak pulses into their host span as self-loops
    for (let i = 0; i < graph.loops.length; i++) {
      const loop = graph.loops[i]
      if (loop.kind !== 'internal_error_streak') continue
      for (let j = 0; j < loop.nodeIds.length; j++) {
        const pid = loop.nodeIds[j]
        const pulse = rawById.get(pid)
        if (!pulse) continue
        const hostId = findHostSpanId(pulse)
        if (!hostId) continue
        hiddenRawIds.add(pid)
        nodeIdMap[pid] = hostId
        const host = rawById.get(hostId)!
        let hostProj = projNodes.get(hostId)
        if (!hostProj) {
          hostProj = toLayoutNode(host, cpNodeSet)
          projNodes.set(hostId, hostProj)
        }
        hostProj.hasSelfLoop = true
        hostProj.hasSuspicious = true
        hostProj.sourceNodeIds = Array.from(new Set([...hostProj.sourceNodeIds, pid]))
        hostProj.suspiciousFlags = dedupeFlags([...hostProj.suspiciousFlags, ...pulse.suspiciousFlags])
        hostProj.l2Evidence = mergeL2([hostProj.l2Evidence, pulse.l2Evidence])
        hostProj.inCriticalPath = hostProj.inCriticalPath || cpNodeSet.has(pid)
        const rounds = Math.max(1, loop.rounds || 1)
        extraEdges.push({
          id: `proj_self_${synthEdgeSeq++}`,
          from: hostId,
          to: hostId,
          strength: pulse.confidence === 'inferred' || loop.hasInferredEdge ? 'inferred' : 'causal',
          kind: 'retry',
          label: `↻ ${shortPillText(pulse.title.replace(/\s*error\s*[x×]\d+/i, '').trim() || 'err', 14)} ×${rounds}`,
          loopId: loop.id,
          isCycle: true,
          isSelfLoop: true,
          isCritical: false,
          arcDir: 'self',
          pillTone: 'crit',
          pillTargetId: hostId,
        })
      }
    }

    // 1b. Cross-agent rework loops: Variant A (ping-pong handoffs) & Variant B (rework dispatch chains)
    for (let i = 0; i < graph.loops.length; i++) {
      const loop = graph.loops[i]
      if (loop.kind !== 'cross_agent_rework') continue
      const memberNodes = loop.nodeIds
        .map((id) => rawById.get(id))
        .filter((n): n is EventNodeDto => Boolean(n))
        .sort((a, b) => a.ts - b.ts || cmpStr(a.id, b.id))
      if (memberNodes.length === 0) continue

      const allHandoffs = memberNodes.every((n) => n.kind === 'handoff')
      if (allHandoffs) {
        // Variant A: ping-pong handoffs A -> ho -> B -> ho -> A
        const abPairs: Array<{ from: string; to: string; strength: 'causal' | 'inferred'; ho: EventNodeDto }> = []
        const spanCounter = new Map<string, number>()
        for (let j = 0; j < memberNodes.length; j++) {
          const ho = memberNodes[j]
          const inc = (incomingByTo.get(ho.id) || []).find((e) => {
            const fn = rawById.get(e.from)
            return fn && fn.kind === 'span'
          })
          const out = (outgoingByFrom.get(ho.id) || []).find((e) => {
            const tn = rawById.get(e.to)
            return tn && tn.kind === 'span'
          })
          if (inc && out && inc.from !== out.to) {
            const st: 'causal' | 'inferred' =
              inc.strength === 'inferred' || out.strength === 'inferred' || ho.confidence === 'inferred'
                ? 'inferred'
                : 'causal'
            abPairs.push({ from: inc.from, to: out.to, strength: st, ho })
            spanCounter.set(inc.from, (spanCounter.get(inc.from) ?? 0) + 1)
            spanCounter.set(out.to, (spanCounter.get(out.to) ?? 0) + 1)
          }
        }
        const topSpans = [...spanCounter.entries()]
          .sort((a, b) => b[1] - a[1] || (rawById.get(a[0])!.ts - rawById.get(b[0])!.ts) || cmpStr(a[0], b[0]))
          .slice(0, 2)
          .map((e) => e[0])
        if (topSpans.length === 2) {
          const aRaw = rawById.get(topSpans[0])!
          const bRaw = rawById.get(topSpans[1])!
          const ordered =
            aRaw.ts <= bRaw.ts ? [aRaw.id, bRaw.id] : [bRaw.id, aRaw.id]
          const aId = ordered[0]
          const bId = ordered[1]
          let aProj = projNodes.get(aId)
          if (!aProj) {
            aProj = toLayoutNode(rawById.get(aId)!, cpNodeSet)
            projNodes.set(aId, aProj)
          }
          let bProj = projNodes.get(bId)
          if (!bProj) {
            bProj = toLayoutNode(rawById.get(bId)!, cpNodeSet)
            projNodes.set(bId, bProj)
          }
          aProj.hasSuspicious = true
          bProj.hasSuspicious = true
          aProj.loopId = loop.id
          bProj.loopId = loop.id

          let abCount = 0
          let baCount = 0
          let abInferred = false
          let baInferred = false
          for (let j = 0; j < abPairs.length; j++) {
            const p = abPairs[j]
            hiddenRawIds.add(p.ho.id)
            const targetHost = p.from === aId ? aProj : bProj
            nodeIdMap[p.ho.id] = targetHost.id
            targetHost.sourceNodeIds = Array.from(new Set([...targetHost.sourceNodeIds, p.ho.id]))
            targetHost.suspiciousFlags = dedupeFlags([...targetHost.suspiciousFlags, ...p.ho.suspiciousFlags])
            targetHost.l2Evidence = mergeL2([targetHost.l2Evidence, p.ho.l2Evidence])
            targetHost.inCriticalPath = targetHost.inCriticalPath || cpNodeSet.has(p.ho.id)
            if (p.from === aId && p.to === bId) {
              abCount++
              if (p.strength === 'inferred') abInferred = true
            } else if (p.from === bId && p.to === aId) {
              baCount++
              if (p.strength === 'inferred') baInferred = true
            }
          }
          for (let j = 0; j < memberNodes.length; j++) {
            const ho = memberNodes[j]
            if (!hiddenRawIds.has(ho.id)) {
              hiddenRawIds.add(ho.id)
              nodeIdMap[ho.id] = aProj.id
            }
          }

          const infTag = locale === 'zh' ? '推断' : 'inferred'
          extraEdges.push({
            id: `proj_cyc_${synthEdgeSeq++}`,
            from: aId,
            to: bId,
            strength: abInferred ? 'inferred' : 'causal',
            kind: 'inbox',
            label: abInferred ? `→ ×${Math.max(1, abCount)} (${infTag})` : `→ ×${Math.max(1, abCount)}`,
            loopId: loop.id,
            isCycle: true,
            isSelfLoop: false,
            isCritical: aProj.inCriticalPath && bProj.inCriticalPath,
            arcDir: 'top',
            pillTone: abInferred ? 'warn' : 'crit',
            pillTargetId: aId,
          })
          extraEdges.push({
            id: `proj_cyc_${synthEdgeSeq++}`,
            from: bId,
            to: aId,
            strength: baInferred ? 'inferred' : 'causal',
            kind: 'follow_up',
            label: baInferred ? `↻ ×${Math.max(1, baCount)} (${infTag})` : `↻ ×${Math.max(1, baCount)}`,
            loopId: loop.id,
            isCycle: true,
            isSelfLoop: false,
            isCritical: aProj.inCriticalPath && bProj.inCriticalPath,
            arcDir: 'bottom',
            pillTone: baInferred ? 'warn' : 'crit',
            pillTargetId: bId,
          })
          cyclePairs.push({ loop, aId, bId, adjacent: true })
        }
      } else if (memberNodes.length >= 2) {
        // Variant B: rework dispatch chain -> 2 aggregate cycle nodes
        const distinctKeys: string[] = []
        for (let j = 0; j < memberNodes.length; j++) {
          const k = memberNodes[j].agent || memberNodes[j].provider || ''
          if (k && distinctKeys.indexOf(k) < 0) distinctKeys.push(k)
        }
        let groupA: EventNodeDto[] = []
        let groupB: EventNodeDto[] = []
        if (distinctKeys.length >= 2) {
          const firstKey = distinctKeys[0]
          for (let j = 0; j < memberNodes.length; j++) {
            const k = memberNodes[j].agent || memberNodes[j].provider || ''
            if (k === firstKey) groupA.push(memberNodes[j])
            else groupB.push(memberNodes[j])
          }
        }
        if (groupA.length === 0 || groupB.length === 0) {
          groupA = [memberNodes[0]]
          groupB = memberNodes.slice(1)
        }

        const makeAgg = (aggId: string, grp: EventNodeDto[], roleSuffix: string): EventGraphLayoutNode => {
          const first = grp[0]
          let totalDur = 0
          let totalTok = 0
          let hasTok = false
          let llmMs = 0
          let toolMs = 0
          let waitMs = 0
          let maxCtx: number | null = null
          let anyInf = false
          let anyCp = false
          let costSum = 0
          let hasCost = false
          let reqSum = 0
          let hasReq = false
          let turnSum = 0
          let hasTurn = false
          let toolErrSum = 0
          let hasToolErr = false
          let compSum = 0
          let hasComp = false
          let gateSum = 0
          let hasGate = false
          let inSum = 0
          let hasIn = false
          let crSum = 0
          let hasCr = false
          let cwSum = 0
          let hasCw = false
          let outSum = 0
          let hasOut = false
          let reasSum = 0
          let hasReas = false
          let mcpCallSum = 0
          let hasMcpCall = false
          let mcpErrSum = 0
          let hasMcpErr = false
          let cacheSum = 0
          let cacheCnt = 0
          let firstBranch: string | null = null
          const skillSet: string[] = []
          const flags: SuspiciousFlag[] = []
          const l2Lists: EventL2Entry[][] = []
          for (let j = 0; j < grp.length; j++) {
            const m = grp[j]
            hiddenRawIds.add(m.id)
            nodeIdMap[m.id] = aggId
            totalDur += m.durationMs
            if (typeof m.tokens === 'number') {
              totalTok += m.tokens
              hasTok = true
            }
            llmMs += m.timingSplit.llmMs
            toolMs += m.timingSplit.toolMs
            waitMs += m.timingSplit.waitMs
            if (typeof m.contextPct === 'number' && (maxCtx === null || m.contextPct > maxCtx)) {
              maxCtx = m.contextPct
            }
            if (typeof m.estimatedCostUsd === 'number') { costSum += m.estimatedCostUsd; hasCost = true }
            if (typeof m.requestCount === 'number') { reqSum += m.requestCount; hasReq = true }
            if (typeof m.turnCount === 'number') { turnSum += m.turnCount; hasTurn = true }
            if (typeof m.toolErrorCount === 'number') { toolErrSum += m.toolErrorCount; hasToolErr = true }
            if (typeof m.compactionCount === 'number') { compSum += m.compactionCount; hasComp = true }
            if (typeof m.humanGateMs === 'number') { gateSum += m.humanGateMs; hasGate = true }
            if (typeof m.inputTokens === 'number') { inSum += m.inputTokens; hasIn = true }
            if (typeof m.cacheReadTokens === 'number') { crSum += m.cacheReadTokens; hasCr = true }
            if (typeof m.cacheWriteTokens === 'number') { cwSum += m.cacheWriteTokens; hasCw = true }
            if (typeof m.outputTokens === 'number') { outSum += m.outputTokens; hasOut = true }
            if (typeof m.reasoningTokens === 'number') { reasSum += m.reasoningTokens; hasReas = true }
            if (typeof m.mcpCalls === 'number') { mcpCallSum += m.mcpCalls; hasMcpCall = true }
            if (typeof m.mcpErrors === 'number') { mcpErrSum += m.mcpErrors; hasMcpErr = true }
            if (typeof m.cacheHitRate === 'number') { cacheSum += m.cacheHitRate; cacheCnt++ }
            if (!firstBranch && m.branch) firstBranch = m.branch
            if (m.skillsSummary) {
              const parts = m.skillsSummary.split(',')
              for (let k = 0; k < parts.length; k++) {
                const sk = parts[k].trim()
                if (sk && skillSet.indexOf(sk) < 0 && skillSet.length < 3) skillSet.push(sk)
              }
            }
            if (m.confidence === 'inferred') anyInf = true
            if (cpNodeSet.has(m.id)) anyCp = true
            flags.push(...m.suspiciousFlags)
            l2Lists.push(m.l2Evidence)
          }
          const cacheDenom = inSum + crSum + cwSum
          const aggCacheHitRate =
            cacheDenom > 0
              ? Math.round((crSum / cacheDenom) * 1000) / 1000
              : cacheCnt > 0
                ? Math.round((cacheSum / cacheCnt) * 1000) / 1000
                : null
          return toLayoutNode(first, cpNodeSet, {
            id: aggId,
            primaryNodeId: first.id,
            sourceNodeIds: grp.map((m) => m.id),
            ts: Math.min(...grp.map((m) => m.ts)),
            durationMs: totalDur,
            title: grp.length > 1 ? `${shortPillText(first.title, 28)} (${roleSuffix})` : first.title,
            action: grp.length > 1 ? (locale === 'zh' ? `×${grp.length} 轮` : `×${grp.length} rounds`) : first.action,
            tokens: hasTok ? totalTok : null,
            contextPct: maxCtx,
            timingSplit: { llmMs, toolMs, waitMs },
            confidence: anyInf ? 'inferred' : 'exact',
            loopId: loop.id,
            roundLabel: grp.length > 1 ? `×${grp.length}` : first.roundLabel,
            isCycleAggregate: true,
            suspiciousFlags: dedupeFlags(flags),
            l2Evidence: mergeL2(l2Lists),
            inCriticalPath: anyCp,
            hasSuspicious: true,
            estimatedCostUsd: hasCost ? Math.round(costSum * 1_000_000) / 1_000_000 : null,
            cacheHitRate: aggCacheHitRate,
            requestCount: hasReq ? reqSum : null,
            turnCount: hasTurn ? turnSum : null,
            branch: firstBranch,
            toolErrorCount: hasToolErr ? toolErrSum : null,
            compactionCount: hasComp ? compSum : null,
            humanGateMs: hasGate ? gateSum : null,
            inputTokens: hasIn ? inSum : null,
            cacheReadTokens: hasCr ? crSum : null,
            cacheWriteTokens: hasCw ? cwSum : null,
            outputTokens: hasOut ? outSum : null,
            reasoningTokens: hasReas ? reasSum : null,
            skillsSummary: skillSet.length > 0 ? skillSet.join(', ') : null,
            mcpCalls: hasMcpCall ? mcpCallSum : null,
            mcpErrors: hasMcpErr ? mcpErrSum : null,
          })
        }

        const aggAId = `cycle:${loop.id}:a`
        const aggBId = `cycle:${loop.id}:b`
        const aggA = makeAgg(aggAId, groupA, `×${groupA.length}`)
        const aggB = makeAgg(aggBId, groupB, `×${groupB.length}`)
        if (aggB.ts < aggA.ts) aggB.ts = aggA.ts
        projNodes.set(aggAId, aggA)
        projNodes.set(aggBId, aggB)

        const retInferred = loop.hasInferredEdge || groupB.some((m) => m.confidence === 'inferred')
        extraEdges.push({
          id: `proj_cyc_${synthEdgeSeq++}`,
          from: aggAId,
          to: aggBId,
          strength: retInferred ? 'inferred' : 'causal',
          kind: 'follow_up',
          label: `↻ ×${loop.rounds}`,
          loopId: loop.id,
          isCycle: true,
          isSelfLoop: false,
          isCritical: aggA.inCriticalPath && aggB.inCriticalPath,
          arcDir: 'top',
          pillTone: retInferred ? 'warn' : 'crit',
          pillTargetId: aggBId,
        })
        extraEdges.push({
          id: `proj_cyc_${synthEdgeSeq++}`,
          from: aggBId,
          to: aggAId,
          strength: 'causal',
          kind: 'retry',
          label: `R1..R${memberNodes.length}`,
          loopId: loop.id,
          isCycle: true,
          isSelfLoop: false,
          isCritical: aggA.inCriticalPath && aggB.inCriticalPath,
          arcDir: 'bottom',
          pillTone: 'crit',
          pillTargetId: aggAId,
        })
        cyclePairs.push({ loop, aId: aggAId, bId: aggBId, adjacent: true })
      }
    }

    // 1c. Copy all remaining visible raw nodes
    for (let i = 0; i < graph.nodes.length; i++) {
      const n = graph.nodes[i]
      if (hiddenRawIds.has(n.id)) continue
      nodeIdMap[n.id] = n.id
      if (!projNodes.has(n.id)) {
        projNodes.set(n.id, toLayoutNode(n, cpNodeSet))
      }
    }
  } else {
    // 'unrolled' mode: emit all real nodes without collapsing
    for (let i = 0; i < graph.nodes.length; i++) {
      const n = graph.nodes[i]
      nodeIdMap[n.id] = n.id
      projNodes.set(n.id, toLayoutNode(n, cpNodeSet))
    }
    for (let i = 0; i < graph.loops.length; i++) {
      const loop = graph.loops[i]
      if (loop.kind === 'internal_error_streak') {
        for (let j = 0; j < loop.nodeIds.length; j++) {
          const pulse = rawById.get(loop.nodeIds[j])
          if (!pulse) continue
          const hostId = findHostSpanId(pulse)
          if (hostId) anchorHostByPulse.set(pulse.id, hostId)
        }
      } else if (loop.kind === 'cross_agent_rework') {
        const mIds = loop.nodeIds
          .filter((id) => projNodes.has(id))
          .sort((a, b) => projNodes.get(a)!.ts - projNodes.get(b)!.ts || cmpStr(a, b))
        if (mIds.length >= 2) {
          staircases.push({ loop, memberIds: mIds })
          const allHandoffs = mIds.every((id) => projNodes.get(id)!.kind === 'handoff')
          if (allHandoffs) {
            for (let j = 0; j < mIds.length - 1; j++) {
              const curNode = rawById.get(mIds[j])!
              const nextNode = rawById.get(mIds[j + 1])!
              const nextInc = incomingByTo.get(nextNode.id) || []
              const curOut = outgoingByFrom.get(curNode.id) || []
              const isInf =
                curNode.confidence === 'inferred' ||
                nextNode.confidence === 'inferred' ||
                nextInc.some((e) => e.strength === 'inferred') ||
                curOut.some((e) => e.strength === 'inferred')
              const stepLabel = nextNode.roundLabel
                ? `${nextNode.roundLabel} · ${shortPillText(nextNode.title, 18)}`
                : shortPillText(nextNode.title, 20)
              extraEdges.push({
                id: `proj_stair_${synthEdgeSeq++}`,
                from: mIds[j],
                to: mIds[j + 1],
                strength: isInf ? 'inferred' : 'causal',
                kind: 'inbox',
                label: stepLabel,
                loopId: loop.id,
                isCycle: false,
                isSelfLoop: false,
                isCritical: cpNodeSet.has(mIds[j]) && cpNodeSet.has(mIds[j + 1]),
                arcDir: 'none',
                pillTone: isInf ? 'warn' : 'crit',
                pillTargetId: mIds[j + 1],
              })
            }
          }
        }
      }
    }
  }

  // Remap real edges onto projected node IDs & dedupe
  const projEdges: ProjectedEdge[] = []
  const edgeDedup = new Set<string>()
  const pushEdge = (pe: ProjectedEdge) => {
    if (!projNodes.has(pe.from) || !projNodes.has(pe.to)) return
    if (pe.from === pe.to && !pe.isSelfLoop) return
    const key = pe.isSelfLoop
      ? `self|${pe.from}|${pe.loopId ?? ''}|${pe.id}`
      : `${pe.from}|${pe.to}|${pe.isCycle ? pe.arcDir : 'fwd'}`
    if (edgeDedup.has(key)) return
    edgeDedup.add(key)
    projEdges.push(pe)
  }

  // Build handoff staircase member lookup so unrolled mode replaces repetitive ping-pong return edges
  const unrolledHandoffStairIdx = new Map<string, { idx: number; lastIdx: number; loopId: string }>()
  if (mode === 'unrolled') {
    for (let i = 0; i < staircases.length; i++) {
      const st = staircases[i]
      if (!st.memberIds.every((id) => projNodes.get(id)?.kind === 'handoff')) continue
      for (let j = 0; j < st.memberIds.length; j++) {
        unrolledHandoffStairIdx.set(st.memberIds[j], { idx: j, lastIdx: st.memberIds.length - 1, loopId: st.loop.id })
      }
    }
  }

  for (let i = 0; i < validEdges.length; i++) {
    const e = validEdges[i]
    const from = nodeIdMap[e.from]
    const to = nodeIdMap[e.to]
    if (!from || !to || from === to) continue
    // In unrolled handoff staircase mode, keep entry into m[0] and exit from m[last] only (sequential ladder replaces middle ping-pong edges)
    if (mode === 'unrolled') {
      const toSt = unrolledHandoffStairIdx.get(to)
      const fromSt = unrolledHandoffStairIdx.get(from)
      if (toSt && toSt.idx > 0 && projNodes.get(from)?.kind === 'span') continue
      if (fromSt && fromSt.idx < fromSt.lastIdx && projNodes.get(to)?.kind === 'span') continue
    }
    // In cycle mode, skip raw loop-internal edges covered by synthesized bidirectional arcs
    if (mode === 'cycle' && e.loopId && cyclePairs.some((cp) => cp.loop.id === e.loopId)) {
      const pair = cyclePairs.find((cp) => cp.loop.id === e.loopId)!
      if (
        (from === pair.aId && to === pair.bId) ||
        (from === pair.bId && to === pair.aId)
      ) {
        continue
      }
    }
    const pillTone: ProjectedEdge['pillTone'] =
      e.strength === 'inferred'
        ? 'warn'
        : e.kind === 'retry' || e.kind === 'follow_up'
          ? 'crit'
          : e.label && /approve|✓|done/i.test(e.label)
            ? 'good'
            : e.label && /early|bypass|早退/i.test(e.label)
              ? 'sub'
              : ''
    pushEdge({
      id: e.id,
      from,
      to,
      strength: e.strength,
      kind: e.kind,
      label: e.label,
      loopId: e.loopId,
      isCycle: false,
      isSelfLoop: false,
      isCritical: cpEdgeSet.has(e.id),
      arcDir: 'none',
      pillTone,
      pillTargetId: to,
    })
  }
  for (let i = 0; i < extraEdges.length; i++) {
    pushEdge(extraEdges[i])
  }

  // Decide whether each cyclePair can share a single horizontal row without violating ts -> y monotonicity
  const allProjList = [...projNodes.values()]
  const cyclePairByMember = new Map<string, CyclePairSpec>()
  for (let i = 0; i < cyclePairs.length; i++) {
    const cp = cyclePairs[i]
    const a = projNodes.get(cp.aId)
    const b = projNodes.get(cp.bId)
    if (!a || !b) {
      cp.adjacent = false
      continue
    }
    const minTs = Math.min(a.ts, b.ts)
    const maxTs = Math.max(a.ts, b.ts)
    const hasStrictMiddle = allProjList.some(
      (n) => n.id !== cp.aId && n.id !== cp.bId && n.ts > minTs && n.ts < maxTs
    )
    // Variant A with intervening unrelated node stays chronological to guarantee a.ts < b.ts => a.y <= b.y
    cp.adjacent = !hasStrictMiddle
    cyclePairByMember.set(cp.aId, cp)
    cyclePairByMember.set(cp.bId, cp)
  }

  // Map staircase members -> column (0 = left, 1 = right)
  const staircaseColByNode = new Map<string, { spec: StaircaseSpec; col: number; idx: number }>()
  for (let i = 0; i < staircases.length; i++) {
    const st = staircases[i]
    for (let j = 0; j < st.memberIds.length; j++) {
      staircaseColByNode.set(st.memberIds[j], { spec: st, col: j % 2, idx: j })
    }
  }

  // ---------- Stage 2: Monotonic Vertical Row Assignment ----------
  const fwdIncoming = new Map<string, string[]>()
  const fwdOutgoing = new Map<string, string[]>()
  for (let i = 0; i < projEdges.length; i++) {
    const e = projEdges[i]
    if (e.isCycle || e.isSelfLoop) continue
    const fn = projNodes.get(e.from)!
    const tn = projNodes.get(e.to)!
    if (fn.ts > tn.ts) continue
    let out = fwdOutgoing.get(e.from)
    if (!out) {
      out = []
      fwdOutgoing.set(e.from, out)
    }
    out.push(e.to)
    let inc = fwdIncoming.get(e.to)
    if (!inc) {
      inc = []
      fwdIncoming.set(e.to, inc)
    }
    inc.push(e.from)
  }

  // Compute DAG topoRank via Kahn's algorithm on strictly forward edges
  const indeg = new Map<string, number>()
  const topoRank = new Map<string, number>()
  for (let i = 0; i < allProjList.length; i++) {
    const id = allProjList[i].id
    indeg.set(id, (fwdIncoming.get(id) || []).length)
    topoRank.set(id, 0)
  }
  const queue: string[] = []
  for (const [id, d] of indeg.entries()) {
    if (d === 0) queue.push(id)
  }
  while (queue.length > 0) {
    const u = queue.shift()!
    const ru = topoRank.get(u) ?? 0
    const nexts = fwdOutgoing.get(u) || []
    for (let i = 0; i < nexts.length; i++) {
      const v = nexts[i]
      if (ru + 1 > (topoRank.get(v) ?? 0)) topoRank.set(v, ru + 1)
      const nd = (indeg.get(v) ?? 1) - 1
      indeg.set(v, nd)
      if (nd === 0) queue.push(v)
    }
  }

  allProjList.sort(
    (a, b) =>
      a.ts - b.ts ||
      (topoRank.get(a.id) ?? 0) - (topoRank.get(b.id) ?? 0) ||
      NODE_KIND_ORDER[a.kind] - NODE_KIND_ORDER[b.kind] ||
      cmpStr(a.id, b.id)
  )

  const rows: EventGraphLayoutNode[][] = []
  const placedRowById = new Map<string, number>()
  const placedInRows = new Set<string>()

  const isDedicatedKind = (k: EventNodeKind): boolean =>
    k === 'milestone' || k === 'fork' || k === 'join' || k === 'wait_gap'

  for (let i = 0; i < allProjList.length; i++) {
    const n = allProjList[i]
    if (placedInRows.has(n.id)) continue

    // Adjacent cycle pair shares a single horizontal row
    const cp = cyclePairByMember.get(n.id)
    if (cp && cp.adjacent) {
      const a = projNodes.get(cp.aId)!
      const b = projNodes.get(cp.bId)!
      if (!placedInRows.has(a.id) && !placedInRows.has(b.id)) {
        const pairRow = [a, b]
        const rIdx = rows.length
        rows.push(pairRow)
        a.row = rIdx
        b.row = rIdx
        placedRowById.set(a.id, rIdx)
        placedRowById.set(b.id, rIdx)
        placedInRows.add(a.id)
        placedInRows.add(b.id)
        continue
      }
    }

    // Check whether n can join the last row without violating forward edges or grouping rules
    let canJoinPrev = false
    if (rows.length > 0) {
      const lastRowIdx = rows.length - 1
      const lastRow = rows[lastRowIdx]
      const lastSample = lastRow[0]
      const lastHasCyclePair = lastRow.some((m) => {
        const mcp = cyclePairByMember.get(m.id)
        return Boolean(mcp && mcp.adjacent)
      })
      const nInStaircase = staircaseColByNode.has(n.id)
      const lastInStaircase = lastRow.some((m) => staircaseColByNode.has(m.id))
      const nHasSameRowPred = (fwdIncoming.get(n.id) || []).some((pid) => placedRowById.get(pid) === lastRowIdx)
      const nAnchoredBelowSameRow =
        anchorHostByPulse.has(n.id) && placedRowById.get(anchorHostByPulse.get(n.id)!) === lastRowIdx

      const rowShareEligible =
        !lastHasCyclePair &&
        !nInStaircase &&
        !lastInStaircase &&
        !nHasSameRowPred &&
        !nAnchoredBelowSameRow &&
        lastRow.length < 4 &&
        !isDedicatedKind(n.kind) &&
        !isDedicatedKind(lastSample.kind)
      if (rowShareEligible) {
        const sameTsSameKind = n.ts === lastSample.ts && n.kind === lastSample.kind
        const parallelSpanSibling =
          n.kind === 'span' &&
          lastSample.kind === 'span' &&
          (topoRank.get(n.id) ?? 0) === (topoRank.get(lastSample.id) ?? 0) &&
          Math.abs(n.ts - lastSample.ts) <= 5_000
        canJoinPrev = sameTsSameKind || parallelSpanSibling
      }
    }

    if (canJoinPrev) {
      const rIdx = rows.length - 1
      rows[rIdx].push(n)
      n.row = rIdx
      placedRowById.set(n.id, rIdx)
    } else {
      const rIdx = rows.length
      rows.push([n])
      n.row = rIdx
      placedRowById.set(n.id, rIdx)
    }
    placedInRows.add(n.id)
  }

  // ---------- Stage 3: Width & Horizontal / Vertical Placement ----------
  const rowGapAfter = (rIdx: number): number => {
    let gap = BASE_V_GAP
    const row = rows[rIdx]
    if (row.some((n) => {
      const cp = cyclePairByMember.get(n.id)
      return Boolean(cp && cp.adjacent)
    })) {
      gap = Math.max(gap, 114)
    } else if (rIdx + 1 < rows.length && rows[rIdx + 1].some((n) => {
      const cp = cyclePairByMember.get(n.id)
      return Boolean(cp && cp.adjacent)
    })) {
      gap = Math.max(gap, 108)
    }
    if (row.some((n) => staircaseColByNode.has(n.id)) && rIdx + 1 < rows.length && rows[rIdx + 1].some((n) => staircaseColByNode.has(n.id))) {
      gap = Math.max(gap, 42)
    }
    return gap
  }

  const rowRequiredWidth = (row: EventGraphLayoutNode[]): number => {
    if (row.length === 1) {
      const n = row[0]
      if (staircaseColByNode.has(n.id)) {
        return n.w * 2 + STAIRCASE_GAP
      }
      return n.w + (n.hasSelfLoop ? SELF_LOOP_GAP : 0)
    }
    let total = 0
    for (let i = 0; i < row.length; i++) {
      total += row[i].w
      if (i < row.length - 1) {
        const cpA = cyclePairByMember.get(row[i].id)
        const cpB = cyclePairByMember.get(row[i + 1].id)
        if (cpA && cpB && cpA === cpB && cpA.adjacent) total += CYCLE_PAIR_GAP
        else if (row[i].hasSelfLoop) total += SELF_LOOP_GAP
        else total += H_GAP
      } else if (row[i].hasSelfLoop) {
        total += SELF_LOOP_GAP
      }
    }
    return total
  }

  let maxRowW = 0
  for (let i = 0; i < rows.length; i++) {
    const rw = rowRequiredWidth(rows[i])
    if (rw > maxRowW) maxRowW = rw
  }
  const hasNonAdjacentCycle = cyclePairs.some((cp) => !cp.adjacent)
  const extraFlank = hasNonAdjacentCycle ? 86 : 0
  let stageWidth = Math.max(stageMinWidth, LEFT_GUTTER + extraFlank + maxRowW + RIGHT_PAD + extraFlank)
  const centerX = LEFT_GUTTER + (stageWidth - LEFT_GUTTER - RIGHT_PAD) / 2

  let curY = TOP_PAD
  const rowTopY: number[] = []
  const rowHeights: number[] = []

  // Reserve extra top padding if row 0 holds an adjacent cycle pair (upper return arc)
  if (rows.length > 0 && rows[0].some((n) => {
    const cp = cyclePairByMember.get(n.id)
    return Boolean(cp && cp.adjacent)
  })) {
    curY += 54
  }

  for (let rIdx = 0; rIdx < rows.length; rIdx++) {
    const row = rows[rIdx]
    const rh = Math.max(...row.map((n) => n.h))
    rowTopY.push(curY)
    rowHeights.push(rh)

    if (row.length === 1) {
      const n = row[0]
      const stInfo = staircaseColByNode.get(n.id)
      if (stInfo) {
        const leftColX = centerX - STAIRCASE_GAP / 2 - n.w
        const rightColX = centerX + STAIRCASE_GAP / 2
        n.x = stInfo.col === 0 ? leftColX : rightColX
      } else if (anchorHostByPulse.has(n.id)) {
        const host = projNodes.get(anchorHostByPulse.get(n.id)!)!
        n.x = clamp(LEFT_GUTTER, stageWidth - RIGHT_PAD - n.w, host.x + host.w / 2 - n.w / 2)
      } else {
        const selfOffset = n.hasSelfLoop ? SELF_LOOP_GAP / 4 : 0
        n.x = clamp(LEFT_GUTTER, stageWidth - RIGHT_PAD - n.w, centerX - n.w / 2 - selfOffset)
      }
      n.y = curY
    } else {
      const rw = rowRequiredWidth(row)
      let cursorX = Math.max(LEFT_GUTTER + extraFlank, centerX - rw / 2)
      for (let j = 0; j < row.length; j++) {
        const n = row[j]
        n.x = cursorX
        n.y = curY
        if (j < row.length - 1) {
          const cpA = cyclePairByMember.get(n.id)
          const cpB = cyclePairByMember.get(row[j + 1].id)
          if (cpA && cpB && cpA === cpB && cpA.adjacent) cursorX += n.w + CYCLE_PAIR_GAP
          else if (n.hasSelfLoop) cursorX += n.w + SELF_LOOP_GAP
          else cursorX += n.w + H_GAP
        }
      }
    }

    curY += rh + (rIdx < rows.length - 1 ? rowGapAfter(rIdx) : 0)
  }

  let stageHeight = curY + BOTTOM_PAD
  if (rows.length > 0 && rows[rows.length - 1].some((n) => {
    const cp = cyclePairByMember.get(n.id)
    return Boolean(cp && cp.adjacent)
  })) {
    stageHeight += 48
  }

  // ---------- Stage 4: Regions ----------
  const regions: EventGraphLayoutRegion[] = []
  if (mode === 'cycle') {
    for (let i = 0; i < cyclePairs.length; i++) {
      const cp = cyclePairs[i]
      const a = projNodes.get(cp.aId)
      const b = projNodes.get(cp.bId)
      if (!a || !b) continue
      const minX = Math.min(a.x, b.x) - 26
      const maxX = Math.max(a.x + a.w, b.x + b.w) + 26
      const minY = Math.min(a.y, b.y) - 54
      const maxY = Math.max(a.y + a.h, b.y + b.h) + 52
      regions.push({
        id: `reg_${cp.loop.id}`,
        loopId: cp.loop.id,
        kind: cp.loop.kind,
        x: Math.max(LEFT_GUTTER - 6, minX),
        y: Math.max(12, minY),
        w: maxX - Math.max(LEFT_GUTTER - 6, minX),
        h: maxY - Math.max(12, minY),
        rounds: cp.loop.rounds,
        durationMs: cp.loop.durationMs,
        tokens: cp.loop.tokens,
        hasInferredEdge: cp.loop.hasInferredEdge,
        summary: cp.loop.summary,
        memberIds: [a.id, b.id],
        toggleTarget: 'unrolled',
      })
    }
  } else {
    for (let i = 0; i < staircases.length; i++) {
      const st = staircases[i]
      const members = st.memberIds.map((id) => projNodes.get(id)).filter((n): n is EventGraphLayoutNode => Boolean(n))
      if (members.length < 2) continue
      const minX = Math.min(...members.map((m) => m.x)) - 22
      const maxX = Math.max(...members.map((m) => m.x + m.w)) + 22
      const minY = Math.min(...members.map((m) => m.y)) - 30
      const maxY = Math.max(...members.map((m) => m.y + m.h)) + 20
      regions.push({
        id: `reg_${st.loop.id}`,
        loopId: st.loop.id,
        kind: st.loop.kind,
        x: Math.max(LEFT_GUTTER - 6, minX),
        y: Math.max(12, minY),
        w: maxX - Math.max(LEFT_GUTTER - 6, minX),
        h: maxY - Math.max(12, minY),
        rounds: st.loop.rounds,
        durationMs: st.loop.durationMs,
        tokens: st.loop.tokens,
        hasInferredEdge: st.loop.hasInferredEdge,
        summary: st.loop.summary,
        memberIds: st.memberIds,
        toggleTarget: 'cycle',
      })
    }
  }

  // ---------- Stage 5: SVG Edge Curves & Deterministic Zero-Overlap Pills ----------
  const nodeBoxes: Box[] = allProjList.map((n) => ({ x: n.x, y: n.y, w: n.w, h: n.h }))
  const placedPillBoxes: Box[] = []
  const layoutPills: EventGraphLayoutPill[] = []

  const isVerticalBlocked = (x1: number, y1: number, x2: number, y2: number, fromId: string, toId: string): boolean => {
    const minX = Math.min(x1, x2) - 8
    const maxX = Math.max(x1, x2) + 8
    const minY = Math.min(y1, y2) + 4
    const maxY = Math.max(y1, y2) - 4
    for (let i = 0; i < allProjList.length; i++) {
      const m = allProjList[i]
      if (m.id === fromId || m.id === toId) continue
      if (m.y + m.h > minY && m.y < maxY && m.x + m.w > minX && m.x < maxX) return true
    }
    return false
  }

  const placePill = (
    edgeId: string,
    text: string,
    tone: EventGraphLayoutPill['tone'],
    targetNodeId: string,
    anchorX: number,
    anchorY: number
  ): EventGraphLayoutPill => {
    const w = estimatePillWidth(text)
    const h = PILL_H
    const ok = (cx: number, cy: number): boolean => {
      if (cx - w / 2 < TIME_RAIL_MIN_X) return false
      if (cy - h / 2 < 6) return false
      const cand: Box = { x: cx - w / 2, y: cy - h / 2, w, h }
      for (let i = 0; i < nodeBoxes.length; i++) {
        if (boxOverlaps(cand, nodeBoxes[i], PILL_NODE_PAD)) return false
      }
      for (let i = 0; i < placedPillBoxes.length; i++) {
        if (boxOverlaps(cand, placedPillBoxes[i], PILL_PILL_PAD)) return false
      }
      return true
    }

    let bestX = Math.max(TIME_RAIL_MIN_X + w / 2, anchorX)
    let bestY = Math.max(h / 2 + 6, anchorY)
    let found = ok(bestX, bestY)

    if (!found) {
      const offsets: Array<[number, number]> = []
      for (let ring = 1; ring <= 14; ring++) {
        const d = ring * 18
        offsets.push(
          [0, -d],
          [0, d],
          [d, 0],
          [-d, 0],
          [d, -d],
          [-d, -d],
          [d, d],
          [-d, d]
        )
      }
      for (let i = 0; i < offsets.length; i++) {
        const cx = Math.max(TIME_RAIL_MIN_X + w / 2, anchorX + offsets[i][0])
        const cy = Math.max(h / 2 + 6, anchorY + offsets[i][1])
        if (ok(cx, cy)) {
          bestX = cx
          bestY = cy
          found = true
          break
        }
      }
    }

    if (!found) {
      // Deterministic right-flank fallback guaranteed free of all nodes & pills
      const rightEdge = Math.max(...nodeBoxes.map((b) => b.x + b.w)) + 20
      bestX = rightEdge + w / 2
      bestY = Math.max(h / 2 + 12, anchorY)
      while (!ok(bestX, bestY)) {
        bestY += h + PILL_PILL_PAD + 4
      }
    }

    const box: Box = { x: bestX - w / 2, y: bestY - h / 2, w, h }
    placedPillBoxes.push(box)
    if (box.x + box.w + 18 > stageWidth) stageWidth = Math.ceil(box.x + box.w + 18)
    if (box.y + box.h + 18 > stageHeight) stageHeight = Math.ceil(box.y + box.h + 18)

    const pill: EventGraphLayoutPill = {
      id: `pill_${edgeId}`,
      edgeId,
      text,
      tone,
      targetNodeId,
      x: Math.round(bestX * 10) / 10,
      y: Math.round(bestY * 10) / 10,
      w,
      h,
    }
    layoutPills.push(pill)
    return pill
  }

  let nonAdjFlankIdx = 0
  const layoutEdges: EventGraphLayoutEdge[] = []
  for (let i = 0; i < projEdges.length; i++) {
    const e = projEdges[i]
    const fromNode = projNodes.get(e.from)!
    const toNode = projNodes.get(e.to)!
    let d = ''
    let pillAnchorX = (fromNode.x + fromNode.w / 2 + toNode.x + toNode.w / 2) / 2
    let pillAnchorY = (fromNode.y + fromNode.h + toNode.y) / 2
    let isBypass = false

    if (e.isSelfLoop) {
      const rx = fromNode.x + fromNode.w
      const yTop = fromNode.y + fromNode.h * 0.28
      const yBot = fromNode.y + fromNode.h * 0.72
      const reach = 64
      d = `M ${rx} ${yTop} C ${rx + reach} ${yTop - 16}, ${rx + reach} ${yBot + 16}, ${rx + 2} ${yBot}`
      pillAnchorX = rx + 62
      pillAnchorY = fromNode.y + fromNode.h / 2
    } else if (e.isCycle && fromNode.row === toNode.row) {
      const left = fromNode.x <= toNode.x ? fromNode : toNode
      const right = fromNode.x <= toNode.x ? toNode : fromNode
      if (e.arcDir === 'top') {
        const y1 = left.y + 20
        const y2 = right.y + 20
        const ctrlY = Math.min(left.y, right.y) - 44
        const x1 = left.x + left.w
        const x2 = right.x
        d = fromNode.id === left.id
          ? `M ${x1} ${y1} C ${x1 + 42} ${ctrlY}, ${x2 - 42} ${ctrlY}, ${x2} ${y2}`
          : `M ${x2} ${y2} C ${x2 - 42} ${ctrlY}, ${x1 + 42} ${ctrlY}, ${x1} ${y1}`
        pillAnchorX = (x1 + x2) / 2
        pillAnchorY = ctrlY + 12
      } else {
        const y1 = left.y + left.h - 20
        const y2 = right.y + right.h - 20
        const ctrlY = Math.max(left.y + left.h, right.y + right.h) + 46
        const x1 = left.x + left.w
        const x2 = right.x
        d = fromNode.id === right.id
          ? `M ${x2} ${y2} C ${x2 - 42} ${ctrlY}, ${x1 + 42} ${ctrlY}, ${x1} ${y1}`
          : `M ${x1} ${y1} C ${x1 + 42} ${ctrlY}, ${x2 - 42} ${ctrlY}, ${x2} ${y2}`
        pillAnchorX = (x1 + x2) / 2
        pillAnchorY = ctrlY - 12
      }
    } else if (e.isCycle) {
      // Non-adjacent cycle pair (chronological rows preserved) -> outer flank arcs
      const useRight = e.arcDir === 'top'
      const flankPad = 48 + nonAdjFlankIdx * 18
      nonAdjFlankIdx++
      if (useRight) {
        const fx = Math.max(fromNode.x + fromNode.w, toNode.x + toNode.w) + flankPad
        const y1 = fromNode.y + fromNode.h / 2
        const y2 = toNode.y + toNode.h / 2
        d = `M ${fromNode.x + fromNode.w} ${y1} C ${fx} ${y1}, ${fx} ${y2}, ${toNode.x + toNode.w} ${y2}`
        pillAnchorX = fx
        pillAnchorY = (y1 + y2) / 2
      } else {
        const fx = Math.max(LEFT_GUTTER - 10, Math.min(fromNode.x, toNode.x) - flankPad)
        const y1 = fromNode.y + fromNode.h / 2
        const y2 = toNode.y + toNode.h / 2
        d = `M ${fromNode.x} ${y1} C ${fx} ${y1}, ${fx} ${y2}, ${toNode.x} ${y2}`
        pillAnchorX = fx
        pillAnchorY = (y1 + y2) / 2
      }
    } else if (staircaseColByNode.has(fromNode.id) && staircaseColByNode.has(toNode.id) && fromNode.row !== toNode.row) {
      const fCol = staircaseColByNode.get(fromNode.id)!.col
      const tCol = staircaseColByNode.get(toNode.id)!.col
      if (fCol !== tCol) {
        const x1 = fCol === 0 ? fromNode.x + fromNode.w : fromNode.x
        const y1 = fromNode.y + fromNode.h / 2
        const x2 = tCol === 0 ? toNode.x + toNode.w : toNode.x
        const y2 = toNode.y + toNode.h / 2
        d = bezierH(x1, y1, x2, y2)
        pillAnchorX = (x1 + x2) / 2
        pillAnchorY = (y1 + y2) / 2
      } else {
        const x1 = fromNode.x + fromNode.w / 2
        const y1 = fromNode.y + fromNode.h
        const x2 = toNode.x + toNode.w / 2
        const y2 = toNode.y
        d = bezierV(x1, y1, x2, y2)
      }
    } else {
      const x1 = fromNode.x + fromNode.w / 2
      const y1 = fromNode.y + fromNode.h
      const x2 = toNode.x + toNode.w / 2
      const y2 = toNode.y
      const rowSpan = toNode.row - fromNode.row
      if (rowSpan >= 2 && isVerticalBlocked(x1, y1, x2, y2, fromNode.id, toNode.id)) {
        isBypass = true
        const fromRight = fromNode.x + fromNode.w / 2 >= centerX
        if (fromRight) {
          const sx = fromNode.x + fromNode.w / 2
          const sy = fromNode.y + fromNode.h
          const ex = toNode.x + toNode.w
          const ey = toNode.y + toNode.h / 2
          const ctrlX = Math.max(sx, ex) + 34
          d = `M ${sx} ${sy} C ${ctrlX} ${sy + 54}, ${ctrlX} ${ey}, ${ex} ${ey}`
          pillAnchorX = Math.min(stageWidth - 60, (sx + ex) / 2 + 48)
          pillAnchorY = (sy + ey) / 2
        } else {
          const sx = fromNode.x + fromNode.w / 2
          const sy = fromNode.y + fromNode.h
          const ex = toNode.x
          const ey = toNode.y + toNode.h / 2
          const ctrlX = Math.max(TIME_RAIL_MIN_X + 6, Math.min(sx, ex) - 34)
          d = `M ${sx} ${sy} C ${ctrlX} ${sy + 54}, ${ctrlX} ${ey}, ${ex} ${ey}`
          pillAnchorX = Math.max(TIME_RAIL_MIN_X + 54, (sx + ex) / 2 - 48)
          pillAnchorY = (sy + ey) / 2
        }
      } else {
        d = bezierV(x1, y1, x2, y2)
        pillAnchorX = (x1 + x2) / 2
        pillAnchorY = (y1 + y2) / 2
      }
    }

    const pill = e.label
      ? placePill(
          e.id,
          shortPillText(e.label, 24),
          e.pillTone,
          e.pillTargetId ?? e.to,
          pillAnchorX,
          pillAnchorY
        )
      : null

    layoutEdges.push({
      id: e.id,
      from: e.from,
      to: e.to,
      d,
      strength: e.strength,
      kind: e.kind,
      isCycle: e.isCycle,
      isSelfLoop: e.isSelfLoop,
      isCritical: e.isCritical,
      isBypass,
      loopId: e.loopId,
      pill,
    })
  }

  // ---------- Stage 6: Chronological Time Ticks ----------
  const minTs = Math.min(...allProjList.map((n) => n.ts))
  const maxTs = Math.max(...allProjList.map((n) => n.ts))
  const showSec = maxTs - minTs < 120_000
  const timeTicks: EventGraphLayoutTick[] = []
  for (let rIdx = 0; rIdx < rows.length; rIdx++) {
    const ts = Math.min(...rows[rIdx].map((n) => n.ts))
    const cy = Math.round(rowTopY[rIdx] + rowHeights[rIdx] / 2)
    if (timeTicks.length > 0 && cy - timeTicks[timeTicks.length - 1].y < 28) continue
    timeTicks.push({ y: cy, ts, label: formatTickLabel(ts, showSec) })
  }

  return {
    mode,
    stageWidth: Math.ceil(stageWidth),
    stageHeight: Math.ceil(stageHeight),
    nodes: allProjList,
    edges: layoutEdges,
    pills: layoutPills,
    regions,
    timeTicks,
    nodeIdMap,
  }
}
