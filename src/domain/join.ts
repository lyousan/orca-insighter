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
import { normalizeWorktreePath, resolveSessionStatus, STEP_DELTA_CAP_MS } from './metrics'
import type {
  AgentProvider,
  DispatchNode,
  LinkConfidence,
  ParsedSessionFile,
  RelationEdge,
  SemanticMeta,
} from './model'
import { resolveSemanticMeta } from './semantic-meta'
import type {
  GateDto,
  RunGraphResponse,
  RunSource,
  RunSummary,
  TimelineLane,
  TimelineSegment,
  TreeNodeDto,
} from '../protocol'
import type { RawRun, RawWorker, RunSnapshot } from '../worker/collectors/orca-cli'
import { parseTimestampMs } from '../worker/collectors/parsers/jsonl-stream'
import { normalizePiParentSessionId } from '../worker/collectors/parsers/pi'
import type { RuntimeBindingsSnapshot, StatusInterval } from '../worker/store/runtime-tracker'

const WINDOW_PAD_MS = 300_000 // ±5 min overlap slack for heuristic matching
const MAX_SEGMENTS_PER_LANE = 40
const GAP_MERGE_MS = 60_000
export const SESSION_RUN_PREFIX = 'session:'

export function isSessionRunId(runId: string): boolean {
  return runId.startsWith(SESSION_RUN_PREFIX) && runId.length > SESSION_RUN_PREFIX.length
}

export function extractSessionIdFromRunId(runId: string): string | null {
  return isSessionRunId(runId) ? runId.slice(SESSION_RUN_PREFIX.length) : null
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
  tokens: number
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
  fallbackStart: number | null,
  fallbackEnd: number | null
): TimelineSegment[] {
  const rtIntervals = bindings.intervalsBySession.get(file.session.sessionId)
  if (rtIntervals && rtIntervals.length > 0) {
    return intervalsToSegments(rtIntervals, fallbackEnd ?? m.endedAt ?? nowMs)
  }
  if (m.segments.length > 0) return m.segments
  if (fallbackStart !== null && fallbackEnd !== null && fallbackEnd > fallbackStart) {
    return [{ kind: 'wait', startMs: fallbackStart, endMs: fallbackEnd }]
  }
  return []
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
    onSubagent: () => void
  }
): TreeNodeDto[] {
  if (depth > 6) return []
  const children = ctx.lookup.childrenByParentId.get(parentSessionId) ?? []
  const nodes: TreeNodeDto[] = []
  for (const f of children) {
    if (visited.has(f.session.sessionId)) continue
    visited.add(f.session.sessionId)
    ctx.onSubagent()
    const m = ctx.getMetrics(f)
    const nodeId = `sub:${f.provider}:${f.session.sessionId}`
    const wsNorm = normalizeWorktreePath(f.session.cwd)
    const ownSegs = buildSessionSegments(f, m, ctx.bindings, ctx.nowMs, m.startedAt, m.endedAt)
    ctx.laneOwnData.set(nodeId, {
      segments: ownSegs,
      agent: f.provider.toUpperCase(),
      worktree: shortWorkspaceLabel(wsNorm),
      startedAt: m.startedAt,
      endedAt: m.endedAt,
      wallMs: m.wallMs,
      activeMs: m.activeMs,
      waitMs: m.waitMs,
      tokens: m.tokens,
    })
    ctx.edges.push({ from: parentNodeId, to: nodeId, type: 'subagent', confidence: 'exact' })
    const nested = buildSubagentSubtree(f.session.sessionId, nodeId, visited, depth + 1, ctx)
    const totalTokens = m.tokens + nested.reduce((a, c) => a + c.tokens, 0)
    const totalReqs = m.requestCount + nested.reduce((a, c) => a + c.requestCount, 0)
    const totalActiveMs = m.activeMs + nested.reduce((a, c) => a + c.activeMs, 0)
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
    const ownSpan = startedAt !== null && endedAt !== null ? Math.max(0, endedAt - startedAt) : 0
    const wallMs = Math.max(ownSpan, totalActiveMs, m.wallMs, nested.reduce((a, c) => Math.max(a, c.wallMs), 0))
    const waitMs = Math.max(0, wallMs - totalActiveMs)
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
      wallMs,
      activeMs: totalActiveMs,
      waitMs,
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
      const tokens = own ? own.tokens : node.tokens
      const segs =
        own?.segments ??
        (startedAt !== null && endedAt !== null && endedAt > startedAt
          ? [{ kind: 'wait' as const, startMs: startedAt, endMs: endedAt }]
          : [])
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
  startedAt: number | null
  endedAt: number | null
  primaryModel: string | null
  segments: TimelineSegment[]
}

function computeSessionMetrics(file: ParsedSessionFile): SessionMetrics {
  let tokens = 0
  let activeMs = 0
  let startedAt = file.session.startedAt
  let endedAt = file.session.endedAt
  const modelCounts = new Map<string, number>()
  const rawSegs: TimelineSegment[] = []

  const sortedReqs = [...file.requests].sort((a, b) => a.timestamp - b.timestamp)
  for (const r of sortedReqs) {
    tokens += r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens + r.outputTokens
    if (r.model) modelCounts.set(r.model, (modelCounts.get(r.model) ?? 0) + 1)
    const dur =
      typeof r.durationMs === 'number' && r.durationMs > 0
        ? r.durationKind === 'step_delta'
          ? Math.min(r.durationMs, STEP_DELTA_CAP_MS)
          : r.durationMs
        : 1000
    activeMs += r.durationMs && r.durationMs > 0 ? dur : 0
    const segStart = Math.max(0, r.timestamp - dur)
    const segEnd = Math.max(segStart + 500, r.timestamp)
    rawSegs.push({ kind: 'active', startMs: segStart, endMs: segEnd })
    if (startedAt === null || r.timestamp < startedAt) startedAt = r.timestamp
    if (endedAt === null || r.timestamp > endedAt) endedAt = r.timestamp
  }

  let primaryModel: string | null = file.session.models[0] ?? null
  let bestModelCount = 0
  for (const [m, cnt] of modelCounts.entries()) {
    if (cnt > bestModelCount) {
      bestModelCount = cnt
      primaryModel = m
    }
  }

  const wallMs = startedAt !== null && endedAt !== null ? Math.max(endedAt - startedAt, activeMs) : activeMs
  const waitMs = Math.max(0, wallMs - activeMs)
  return {
    tokens,
    requestCount: sortedReqs.length,
    activeMs,
    wallMs,
    waitMs,
    startedAt,
    endedAt,
    primaryModel,
    segments: mergeAndFillSegments(rawSegs, startedAt, endedAt),
  }
}

function mergeAndFillSegments(
  input: TimelineSegment[],
  boundsStart: number | null,
  boundsEnd: number | null
): TimelineSegment[] {
  if (input.length === 0) {
    if (boundsStart !== null && boundsEnd !== null && boundsEnd > boundsStart) {
      return [{ kind: 'wait', startMs: boundsStart, endMs: boundsEnd }]
    }
    return []
  }
  const sorted = [...input].sort((a, b) => a.startMs - b.startMs)
  const merged: TimelineSegment[] = []
  for (const seg of sorted) {
    const prev = merged[merged.length - 1]
    if (prev && prev.kind === seg.kind && seg.startMs <= prev.endMs + GAP_MERGE_MS) {
      prev.endMs = Math.max(prev.endMs, seg.endMs)
    } else {
      merged.push({ kind: seg.kind, startMs: seg.startMs, endMs: Math.max(seg.startMs + 500, seg.endMs) })
    }
  }
  const filled: TimelineSegment[] = []
  if (boundsStart !== null && boundsStart + GAP_MERGE_MS < merged[0].startMs) {
    filled.push({ kind: 'wait', startMs: boundsStart, endMs: merged[0].startMs })
  }
  for (let i = 0; i < merged.length; i++) {
    const cur = merged[i]
    if (i > 0) {
      const prev = merged[i - 1]
      if (cur.startMs > prev.endMs + GAP_MERGE_MS) {
        filled.push({ kind: 'wait', startMs: prev.endMs, endMs: cur.startMs })
      }
    }
    filled.push(cur)
  }
  if (boundsEnd !== null && boundsEnd > merged[merged.length - 1].endMs + GAP_MERGE_MS) {
    filled.push({ kind: 'wait', startMs: merged[merged.length - 1].endMs, endMs: boundsEnd })
  }
  return capSegments(filled)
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

function intervalsToSegments(intervals: readonly StatusInterval[], fallbackEnd: number): TimelineSegment[] {
  return capSegments(
    intervals
      .map((iv) => ({
        kind: iv.kind,
        startMs: iv.startMs,
        endMs: Math.max(iv.startMs + 500, iv.endMs ?? fallbackEnd),
      }))
      .filter((s) => s.endMs > s.startMs)
  )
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
  byAgyHash: Map<string, ParsedSessionFile[]>
  childrenByParentId: Map<string, ParsedSessionFile[]>
  parentIdBySessionId: Map<string, string>
  allFiles: readonly ParsedSessionFile[]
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

function buildSessionLookup(files: readonly ParsedSessionFile[]): SessionLookup {
  const bySessionId = new Map<string, ParsedSessionFile>()
  const byFilePath = new Map<string, ParsedSessionFile>()
  const byAgyHash = new Map<string, ParsedSessionFile[]>()
  const childrenByParentId = new Map<string, ParsedSessionFile[]>()
  const parentIdBySessionId = new Map<string, string>()

  for (const f of files) {
    byFilePath.set(f.filePath, f)
    const existing = bySessionId.get(f.session.sessionId)
    if (!existing || f.requests.length > existing.requests.length) {
      bySessionId.set(f.session.sessionId, f)
    }
    if (f.provider === 'agy' && f.session.orcaSessionId?.startsWith('sha256_32:')) {
      const hash = f.session.orcaSessionId.slice('sha256_32:'.length)
      let arr = byAgyHash.get(hash)
      if (!arr) {
        arr = []
        byAgyHash.set(hash, arr)
      }
      arr.push(f)
    }
  }

  for (const f of files) {
    const resolvedParentId = resolveNormalizedParentId(f, byFilePath)
    if (!resolvedParentId) continue
    parentIdBySessionId.set(f.session.sessionId, resolvedParentId)
    let arr = childrenByParentId.get(resolvedParentId)
    if (!arr) {
      arr = []
      childrenByParentId.set(resolvedParentId, arr)
    }
    arr.push(f)
  }
  return { bySessionId, byAgyHash, childrenByParentId, parentIdBySessionId, allFiles: files }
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

export function buildRunSummaries(
  runs: readonly RawRun[],
  workers: readonly RawWorker[],
  files: readonly ParsedSessionFile[],
  bindings: RuntimeBindingsSnapshot,
  lineageRunWorkspaces?: ReadonlyMap<string, readonly string[]>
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
      const wsSet = new Set<string>()
      const addWs = (raw: string | null | undefined) => {
        const norm = normalizeWorktreePath(raw)
        if (norm && wsSet.size < 8) wsSet.add(norm)
      }
      const lineagePaths = lineageRunWorkspaces?.get(r.id)
      if (lineagePaths) {
        for (const lp of lineagePaths) addWs(lp)
      }
      for (const w of rWorkers) {
        const wsPath = workspacePathFromProjection(w.projection?.workspace?.id)
        addWs(wsPath)
        const hookExact = bindings.dispatchToSession.get(w.dispatchId)
        const termSid = w.agentTerminalHandle ? bindings.terminalToSession.get(w.agentTerminalHandle) : undefined
        const matchedSid = hookExact?.sessionId ?? (termSid && lookup.bySessionId.has(termSid) ? termSid : undefined)
        if (matchedSid) {
          const matchedFile = lookup.bySessionId.get(matchedSid)
          if (matchedFile?.session.cwd) addWs(matchedFile.session.cwd)
          exactCount++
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
      const meta = parseRunObjectiveMeta(r.objective ?? null)
      const summary: RunSummary = {
        runId: r.id,
        source: 'orca',
        objective: r.objective || r.id,
        startedAt: parseTimestampMs(r.created_at),
        endedAt: parseTimestampMs(r.updated_at),
        workerCount: rWorkers.length,
        exactCount,
        inferredCount,
        unlinkedCount,
        workspacePaths: [...wsSet],
      }
      if (meta) summary.meta = meta
      return summary
    })
}

export function collectOrcaBoundSessionIds(
  workers: readonly RawWorker[],
  bindings: RuntimeBindingsSnapshot,
  recordedLinks?: ReadonlyMap<string, { runId: string | null }>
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
    summaries.push({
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
    })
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

export function buildRunGraph(
  snapshot: RunSnapshot,
  files: readonly ParsedSessionFile[],
  bindings: RuntimeBindingsSnapshot,
  confidenceFilter: LinkConfidence | 'all' | readonly LinkConfidence[] = 'all',
  nowMs = Date.now()
): RunGraphResponse {
  const lookup = buildSessionLookup(files)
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

  // Build chain map for rework counts & anti-double-count chain grouping
  const chainLinks = new Map<string, { followUpOf: string | null; retryOf: string | null }>()
  for (const task of snapshot.tasks) {
    const d = snapshot.dispatchesByTask.get(task.id)
    const tWorkers = workersByTask.get(task.id) ?? []
    const primaryW = tWorkers[0]
    const did = d?.id ?? primaryW?.dispatchId
    if (!did) continue
    const wd = snapshot.workerDetailsByDispatch.get(did)
    chainLinks.set(did, {
      followUpOf: d?.follow_up_of_dispatch_id ?? wd?.followUpOf ?? null,
      retryOf: d?.retry_of_dispatch_id ?? null,
    })
  }
  const reworkCounts = buildReworkChainMap(chainLinks)

  // Map assignee_orca_session_id -> dispatchId for sibling creator edges when parent_id is null
  const dispatchByAssigneeOrca = new Map<string, string>()
  for (const d of snapshot.dispatchesByTask.values()) {
    if (d.assignee_orca_session_id) dispatchByAssigneeOrca.set(d.assignee_orca_session_id, d.id)
  }

  // Anti-double-count claim registries:
  // - claimedSessions: sessionFilePath -> rootChainId (for heuristic ownership)
  // - attributedSessionFiles: Run-wide set so a session reused across follow-up tasks is only summed once
  const claimedSessions = new Map<string, string>()
  const attributedSessionFiles = new Set<string>()
  const metricsCache = new Map<string, SessionMetrics>()
  const getMetrics = (f: ParsedSessionFile): SessionMetrics => {
    let m = metricsCache.get(f.filePath)
    if (!m) {
      m = computeSessionMetrics(f)
      metricsCache.set(f.filePath, m)
    }
    return m
  }

  const gateDtos: GateDto[] = snapshot.gates.map((g, i) => ({
    id: g.id ?? g.gate_id ?? `gate_${i}`,
    taskId: g.task_id ?? g.taskId ?? null,
    status: g.status ?? 'unknown',
    title: g.title ?? g.question ?? 'Decision Gate',
    createdAt: parseTimestampMs(g.created_at),
    resolvedAt: parseTimestampMs(g.resolved_at),
  }))

  let subagentCount = 0
  let followUpCount = 0
  let retryCount = 0
  const dispatchCounts = { exact: 0, inferred: 0, unlinked: 0 }
  const laneOwnData = new Map<string, LaneOwnData>()
  const subagentCtx = {
    lookup,
    bindings,
    nowMs,
    getMetrics,
    edges,
    laneOwnData,
    onSubagent: () => {
      subagentCount++
    },
  }

  function linkDispatchSession(
    dispatchId: string,
    terminalHandle: string | null,
    paneKey: string | null,
    assigneeOrcaSessionId: string | null,
    wsPath: string | null,
    providerHint: AgentProvider | null,
    startedAt: number | null,
    endedAt: number | null
  ): {
    file: ParsedSessionFile | null
    confidence: LinkConfidence
    linkSource: DispatchNode['linkSource']
    linkedSessionId: string | null
  } {
    const chainRoot = rootChainId(dispatchId, chainLinks)
    const canClaim = (f: ParsedSessionFile) => {
      const owner = claimedSessions.get(f.filePath)
      return !owner || owner === chainRoot
    }

    // Layer 1: hook_prompt binding (dispatchId -> sessionId, then terminal/pane -> sessionId)
    const exactBinding = bindings.dispatchToSession.get(dispatchId)
    if (exactBinding) {
      const f = lookup.bySessionId.get(exactBinding.sessionId) ?? null
      if (f) claimedSessions.set(f.filePath, chainRoot)
      return { file: f, confidence: 'exact', linkSource: 'hook_prompt', linkedSessionId: exactBinding.sessionId }
    }
    const termSid =
      (terminalHandle ? bindings.terminalToSession.get(terminalHandle) : undefined) ??
      (paneKey ? bindings.paneToSession.get(paneKey) : undefined)
    if (termSid) {
      const f = lookup.bySessionId.get(termSid) ?? null
      if (f) claimedSessions.set(f.filePath, chainRoot)
      return { file: f, confidence: 'exact', linkSource: 'hook_prompt', linkedSessionId: termSid }
    }

    // Layer 1b (Phase 0 discovery): Agy directory hash === sha256(assignee_orca_session_id).slice(0, 32)
    if (assigneeOrcaSessionId) {
      const hash = sha256Prefix32(assigneeOrcaSessionId)
      const agyCands = lookup.byAgyHash.get(hash)
      if (agyCands && agyCands.length > 0) {
        const picked = pickPrimaryAgyFile(agyCands, { startedAt, endedAt })
        claimedSessions.set(picked.filePath, chainRoot)
        return {
          file: picked,
          confidence: 'exact',
          linkSource: 'agy_sha256',
          linkedSessionId: picked.session.sessionId,
        }
      }
      // Layer 1c: Direct sessionId match
      const direct = lookup.bySessionId.get(assigneeOrcaSessionId)
      if (direct) {
        claimedSessions.set(direct.filePath, chainRoot)
        return {
          file: direct,
          confidence: 'exact',
          linkSource: 'env_or_meta',
          linkedSessionId: direct.session.sessionId,
        }
      }
    }

    // Layer 3 fallback (historical): workspace + provider (if known) + time window overlap
    if (wsPath) {
      const wStart = startedAt ?? null
      const wEnd = endedAt ?? (wStart !== null ? wStart + 3_600_000 : null)
      let bestFile: ParsedSessionFile | null = null
      let bestIsRoot = false
      let bestDist = Infinity
      for (const f of lookup.allFiles) {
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
          if (
            bestFile === null ||
            (isRoot && !bestIsRoot) ||
            (isRoot === bestIsRoot && dist < bestDist)
          ) {
            bestFile = f
            bestIsRoot = isRoot
            bestDist = dist
          }
        } else if (bestFile === null || (isRoot && !bestIsRoot)) {
          bestFile = f
          bestIsRoot = isRoot
        }
      }
      if (bestFile) {
        claimedSessions.set(bestFile.filePath, chainRoot)
        return {
          file: bestFile,
          confidence: 'inferred',
          linkSource: 'heuristic',
          linkedSessionId: bestFile.session.sessionId,
        }
      }
    }

    return { file: null, confidence: 'unlinked', linkSource: 'none', linkedSessionId: null }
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

    const dDetail = snapshot.dispatchesByTask.get(taskId)
    const tWorkers = workersByTask.get(taskId) ?? []
    const dispatchEntries: Array<{ dispatchId: string; worker: RawWorker | null }> = []
    if (dDetail) {
      dispatchEntries.push({ dispatchId: dDetail.id, worker: workerByDispatch.get(dDetail.id) ?? tWorkers[0] ?? null })
      for (const w of tWorkers) {
        if (w.dispatchId !== dDetail.id) dispatchEntries.push({ dispatchId: w.dispatchId, worker: w })
      }
    } else {
      for (const w of tWorkers) dispatchEntries.push({ dispatchId: w.dispatchId, worker: w })
    }

    const dispatchNodes: TreeNodeDto[] = []
    for (const entry of dispatchEntries) {
      const did = entry.dispatchId
      const w = entry.worker
      const wd = snapshot.workerDetailsByDispatch.get(did)
      const followUpOf = dDetail?.follow_up_of_dispatch_id ?? wd?.followUpOf ?? null
      const retryOf = dDetail?.retry_of_dispatch_id ?? null
      const reworkCount = reworkCounts.get(did) ?? 0
      if (followUpOf) {
        followUpCount++
        edges.push({ from: `disp:${followUpOf}`, to: `disp:${did}`, type: 'follow_up', confidence: 'exact' })
      }
      if (retryOf) {
        retryCount++
        edges.push({ from: `disp:${retryOf}`, to: `disp:${did}`, type: 'follow_up', confidence: 'exact' })
      }
      if (dDetail?.creator_orca_session_id) {
        const parentDid = dispatchByAssigneeOrca.get(dDetail.creator_orca_session_id)
        if (parentDid && parentDid !== did) {
          edges.push({ from: `disp:${parentDid}`, to: `disp:${did}`, type: 'coordinated_from', confidence: 'exact' })
        }
      }

      const wsPath =
        workspacePathFromProjection(w?.projection?.workspace?.id) ??
        normalizeWorktreePath(wd?.workspace) ??
        null
      const providerHint = normalizeProvider(w?.projection?.provider?.id)
      const dStart = parseTimestampMs(dDetail?.dispatched_at ?? dDetail?.created_at) ?? taskCreatedMs
      const dEnd = parseTimestampMs(dDetail?.completed_at) ?? taskCompletedMs ?? null
      const linked = linkDispatchSession(
        did,
        w?.agentTerminalHandle ?? null,
        dDetail?.assignee_pane_key ?? null,
        dDetail?.assignee_orca_session_id ?? null,
        wsPath,
        providerHint,
        dStart,
        dEnd
      )
      dispatchCounts[linked.confidence]++

      const nodeId = `disp:${did}`
      if (linked.file) {
        edges.push({
          from: nodeId,
          to: `sess:${linked.file.provider}:${linked.file.session.sessionId}`,
          type: 'session_link',
          confidence: linked.confidence,
        })
      }

      const isSharedFollowUp = Boolean(linked.file && attributedSessionFiles.has(linked.file.filePath))
      if (linked.file && !isSharedFollowUp) {
        attributedSessionFiles.add(linked.file.filePath)
      }

      const m = linked.file && !isSharedFollowUp ? getMetrics(linked.file) : null
      const subagents =
        linked.file && !isSharedFollowUp
          ? buildSubagentSubtree(linked.file.session.sessionId, nodeId, new Set([linked.file.session.sessionId]), 1, subagentCtx)
          : []

      const effStart = dStart ?? m?.startedAt ?? null
      const effEnd = dEnd ?? m?.endedAt ?? null
      const ownTokens = m?.tokens ?? 0
      const ownActiveMs = m?.activeMs ?? 0
      const ownWallMs =
        effStart !== null && effEnd !== null
          ? Math.max(effEnd - effStart, ownActiveMs)
          : m?.wallMs ?? ownActiveMs
      const ownWaitMs = Math.max(0, ownWallMs - ownActiveMs)
      const activeMs = ownActiveMs + subagents.reduce((a, c) => a + c.activeMs, 0)
      const wallMs =
        effStart !== null && effEnd !== null
          ? Math.max(effEnd - effStart, activeMs)
          : m?.wallMs ?? activeMs
      const waitMs = Math.max(0, wallMs - activeMs)

      // Prefer real runtime status intervals over derived request bursts
      const rtIntervals =
        (w?.agentTerminalHandle ? bindings.intervalsByTerminal.get(w.agentTerminalHandle) : undefined) ??
        (linked.linkedSessionId ? bindings.intervalsBySession.get(linked.linkedSessionId) : undefined)
      const segs =
        rtIntervals && rtIntervals.length > 0
          ? intervalsToSegments(rtIntervals, effEnd ?? nowMs)
          : !isSharedFollowUp && m && m.segments.length > 0
            ? m.segments
            : effStart !== null && effEnd !== null && effEnd > effStart
              ? [{ kind: 'wait' as const, startMs: effStart, endMs: effEnd }]
              : []

      const resolvedProvider = linked.file?.provider ?? providerHint ?? undefined
      laneOwnData.set(nodeId, {
        segments: segs,
        agent: resolvedProvider ? resolvedProvider.toUpperCase() : 'UNKNOWN',
        worktree: shortWorkspaceLabel(wsPath ?? normalizeWorktreePath(linked.file?.session.cwd)),
        startedAt: effStart,
        endedAt: effEnd,
        wallMs: ownWallMs,
        activeMs: ownActiveMs,
        waitMs: ownWaitMs,
        tokens: ownTokens,
      })

      const tokens = ownTokens + subagents.reduce((a, c) => a + c.tokens, 0)
      const requestCount = (m?.requestCount ?? 0) + subagents.reduce((a, c) => a + c.requestCount, 0)
      const resolvedModel = (m?.primaryModel ?? w?.projection?.provider?.model ?? null) as string | null
      const dTitle = resolvedProvider
        ? `${friendlyProviderLabel(resolvedProvider)}${resolvedModel ? ` · ${resolvedModel}` : ''}`
        : `执行 ${did.slice(4, 10)}`
      const dNode: TreeNodeDto = {
        id: nodeId,
        parentId: `task:${taskId}`,
        kind: 'dispatch',
        title: dTitle,
        status: wd?.state ?? w?.dispatchStatus ?? dDetail?.status ?? w?.workerState ?? 'unknown',
        confidence: linked.confidence,
        linkSource: linked.linkSource,
        reworkCount,
        isFollowUp: Boolean(followUpOf),
        isRetry: Boolean(retryOf),
        followUpOf: followUpOf ? `disp:${followUpOf}` : null,
        retryOf: retryOf ? `disp:${retryOf}` : null,
        deps: [],
        startedAt: effStart,
        endedAt: effEnd,
        wallMs,
        activeMs,
        waitMs,
        tokens,
        requestCount,
        sessionId: linked.linkedSessionId,
        workspacePath: wsPath ?? normalizeWorktreePath(linked.file?.session.cwd),
        waitingOnHuman: wd?.waitingOnHuman ?? null,
        children: subagents,
      }
      if (isSharedFollowUp) dNode.subtitle = '复用同一会话（Tokens 已计入首次执行，避免重复统计）'
      if (resolvedProvider) dNode.provider = resolvedProvider
      if (resolvedModel) {
        dNode.model = resolvedModel
      }
      const dispMeta = resolveSemanticMeta({
        spec: task.spec ?? null,
        title: task.task_title ?? task.display_name ?? null,
        nativeRole: linked.file?.session.agentRole ?? w?.projection?.role ?? null,
      })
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
        node.activeMs = ch.reduce((a, c) => a + c.activeMs, 0)
        const ownWall =
          node.startedAt !== null && node.endedAt !== null ? Math.max(0, node.endedAt - node.startedAt) : 0
        node.wallMs = Math.max(ownWall, node.activeMs, ch.reduce((a, c) => Math.max(a, c.wallMs), 0))
        node.waitMs = Math.max(0, node.wallMs - node.activeMs)
        node.confidence = worstOrBestConfidence(ch)
      } else if (node.startedAt !== null && node.endedAt !== null) {
        node.wallMs = Math.max(0, node.endedAt - node.startedAt)
        node.waitMs = node.wallMs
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
    confidence: 'exact',
    linkSource: 'derived',
    reworkCount: rootChildren.reduce((a, c) => Math.max(a, c.reworkCount), 0),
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

  // Resolve coordinator session / provider for root run node so Tree/Graph/Feed/Gantt show agent info
  let coordFile: ParsedSessionFile | null = null
  const coordHandle = snapshot.run.coordinator_handle ?? null
  if (coordHandle) {
    const boundSid = bindings.terminalToSession.get(coordHandle)
    if (boundSid) coordFile = lookup.bySessionId.get(boundSid) ?? null
  }
  if (!coordFile) {
    const creatorCounts = new Map<string, number>()
    for (const d of snapshot.dispatchesByTask.values()) {
      const cid = d.creator_orca_session_id
      if (cid && !dispatchByAssigneeOrca.has(cid)) {
        creatorCounts.set(cid, (creatorCounts.get(cid) ?? 0) + 1)
      }
    }
    const topCreator = [...creatorCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
    if (topCreator) {
      const hash = sha256Prefix32(topCreator)
      const agyCands = lookup.byAgyHash.get(hash)
      if (agyCands && agyCands.length > 0) {
        coordFile = pickPrimaryAgyFile(agyCands, { startedAt: runNode.startedAt, endedAt: runNode.endedAt })
      } else {
        coordFile = lookup.bySessionId.get(topCreator) ?? null
      }
    }
  }
  if (!coordFile) {
    for (const w of snapshot.workers) {
      if (!w.coordinatedFrom) continue
      const boundSid = bindings.terminalToSession.get(w.coordinatedFrom)
      if (boundSid) {
        const f = lookup.bySessionId.get(boundSid) ?? null
        if (f) {
          coordFile = f
          break
        }
      }
    }
  }

  let resolvedRunProvider: AgentProvider | null = coordFile?.provider ?? null
  if (!resolvedRunProvider && coordHandle) {
    if (/codex/i.test(coordHandle)) resolvedRunProvider = 'codex'
    else if (/\bagy\b|antigravity/i.test(coordHandle)) resolvedRunProvider = 'agy'
    else if (/\bpi\b/i.test(coordHandle)) resolvedRunProvider = 'pi'
  }
  if (!resolvedRunProvider) {
    for (const w of snapshot.workers) {
      if (!w.coordinatedFrom) continue
      if (/codex/i.test(w.coordinatedFrom)) {
        resolvedRunProvider = 'codex'
        break
      }
      if (/\bagy\b|antigravity/i.test(w.coordinatedFrom)) {
        resolvedRunProvider = 'agy'
        break
      }
      if (/\bpi\b/i.test(w.coordinatedFrom)) {
        resolvedRunProvider = 'pi'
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

  if (coordFile) {
    runNode.provider = coordFile.provider
    runNode.sessionId = coordFile.session.sessionId
    if (!attributedSessionFiles.has(coordFile.filePath)) {
      const coordMetrics = getMetrics(coordFile)
      if (coordMetrics.primaryModel) runNode.model = coordMetrics.primaryModel
      const cStart =
        coordMetrics.startedAt !== null && runNode.startedAt !== null
          ? Math.min(coordMetrics.startedAt, runNode.startedAt)
          : coordMetrics.startedAt ?? runNode.startedAt
      const cEnd =
        coordMetrics.endedAt !== null && runNode.endedAt !== null
          ? Math.max(coordMetrics.endedAt, runNode.endedAt)
          : coordMetrics.endedAt ?? runNode.endedAt
      const coordSegs = buildSessionSegments(coordFile, coordMetrics, bindings, nowMs, coordMetrics.startedAt, coordMetrics.endedAt)
      laneOwnData.set(runNode.id, {
        segments: coordSegs,
        agent: coordFile.provider.toUpperCase(),
        worktree: shortWorkspaceLabel(normalizeWorktreePath(coordFile.session.cwd) ?? runNode.workspacePath),
        startedAt: cStart,
        endedAt: cEnd,
        wallMs: cStart !== null && cEnd !== null ? Math.max(0, cEnd - cStart) : Math.max(coordMetrics.wallMs, runNode.wallMs),
        activeMs: coordMetrics.activeMs,
        waitMs: cStart !== null && cEnd !== null ? Math.max(0, cEnd - cStart - coordMetrics.activeMs) : coordMetrics.waitMs,
        tokens: coordMetrics.tokens,
      })
      attributedSessionFiles.add(coordFile.filePath)
      const coordSubagents = buildSubagentSubtree(
        coordFile.session.sessionId,
        runNode.id,
        new Set([coordFile.session.sessionId]),
        1,
        subagentCtx
      )
      if (coordSubagents.length > 0) {
        runNode.children.push(...coordSubagents)
        runNode.children.sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity))
        const subTokens = coordSubagents.reduce((a, c) => a + c.tokens, 0)
        const subReqs = coordSubagents.reduce((a, c) => a + c.requestCount, 0)
        const subActive = coordSubagents.reduce((a, c) => a + c.activeMs, 0)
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
        runNode.activeMs += subActive
        const ownWall =
          runNode.startedAt !== null && runNode.endedAt !== null ? Math.max(0, runNode.endedAt - runNode.startedAt) : 0
        runNode.wallMs = Math.max(ownWall, runNode.wallMs, runNode.activeMs)
        runNode.waitMs = Math.max(0, runNode.wallMs - runNode.activeMs)
      }
    }
  } else if (resolvedRunProvider) {
    runNode.provider = resolvedRunProvider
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
    // Synthetic wait envelope so the root Run lane never inflates active concurrency
    laneOwnData.set(runNode.id, {
      segments:
        runNode.startedAt !== null && runNode.endedAt !== null && runNode.endedAt > runNode.startedAt
          ? [{ kind: 'wait', startMs: runNode.startedAt, endMs: runNode.endedAt }]
          : [],
      agent: runNode.provider ? runNode.provider.toUpperCase() : 'ORCA',
      worktree: shortWorkspaceLabel(runNode.workspacePath),
      startedAt: runNode.startedAt,
      endedAt: runNode.endedAt,
      wallMs: runNode.wallMs,
      activeMs: runNode.activeMs,
      waitMs: runNode.waitMs,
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
    startedAt: runNode.startedAt,
    endedAt: runNode.endedAt,
    coordinatorHandle: snapshot.run.coordinator_handle ?? null,
  }
  if (runNode.provider) runOut.provider = runNode.provider
  if (runNode.meta) runOut.meta = runNode.meta

  return {
    generatedAt: nowMs,
    run: runOut,
    summary: {
      taskCount: snapshot.tasks.length,
      dispatchCount: dispatchCounts.exact + dispatchCounts.inferred + dispatchCounts.unlinked,
      subagentCount,
      exactCount: dispatchCounts.exact,
      inferredCount: dispatchCounts.inferred,
      unlinkedCount: dispatchCounts.unlinked,
      followUpCount,
      retryCount,
      gateCount: gateDtos.length,
      tokens: runNode.tokens,
      wallMs: runNode.wallMs,
      activeMs: runNode.activeMs,
      waitMs: runNode.waitMs,
    },
    tree: filteredTree,
    timeline,
    edges,
    gates: gateDtos,
    warnings,
  }
}

export function buildSessionSubagentGraph(
  rootSessionId: string,
  files: readonly ParsedSessionFile[],
  bindings: RuntimeBindingsSnapshot,
  confidenceFilter: LinkConfidence | 'all' | readonly LinkConfidence[] = 'all',
  nowMs = Date.now()
): RunGraphResponse | null {
  const lookup = buildSessionLookup(files)
  const rootFile = lookup.bySessionId.get(rootSessionId)
  if (!rootFile) return null

  const metricsCache = new Map<string, SessionMetrics>()
  const getMetrics = (f: ParsedSessionFile): SessionMetrics => {
    let m = metricsCache.get(f.filePath)
    if (!m) {
      m = computeSessionMetrics(f)
      metricsCache.set(f.filePath, m)
    }
    return m
  }

  const edges: RelationEdge[] = []
  const laneOwnData = new Map<string, LaneOwnData>()
  let subagentCount = 0

  const rootNodeId = `run:${SESSION_RUN_PREFIX}${rootSessionId}`
  const rootMetrics = getMetrics(rootFile)
  const rootWs = normalizeWorktreePath(rootFile.session.cwd)
  const rootSegs = buildSessionSegments(rootFile, rootMetrics, bindings, nowMs, rootMetrics.startedAt, rootMetrics.endedAt)
  laneOwnData.set(rootNodeId, {
    segments: rootSegs,
    agent: rootFile.provider.toUpperCase(),
    worktree: shortWorkspaceLabel(rootWs),
    startedAt: rootMetrics.startedAt,
    endedAt: rootMetrics.endedAt,
    wallMs: rootMetrics.wallMs,
    activeMs: rootMetrics.activeMs,
    waitMs: rootMetrics.waitMs,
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
  const totalActiveMs = rootMetrics.activeMs + subagents.reduce((a, c) => a + c.activeMs, 0)
  const ownSpan = startedAt !== null && endedAt !== null ? Math.max(0, endedAt - startedAt) : 0
  const wallMs = Math.max(ownSpan, totalActiveMs, rootMetrics.wallMs, subagents.reduce((a, c) => Math.max(a, c.wallMs), 0))
  const waitMs = Math.max(0, wallMs - totalActiveMs)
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
    wallMs,
    activeMs: totalActiveMs,
    waitMs,
    tokens: totalTokens,
    requestCount: totalReqs,
    sessionId: rootSessionId,
    workspacePath: rootWs,
    waitingOnHuman: null,
    children: subagents,
  }
  if (rootMetrics.primaryModel) runNode.model = rootMetrics.primaryModel
  const rootMeta = resolveSemanticMeta({ title: rootTitle, nativeRole: rootFile.session.agentRole })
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

  return {
    generatedAt: nowMs,
    run: runOut,
    summary: {
      taskCount: 0,
      dispatchCount: 1,
      subagentCount,
      exactCount: 1 + subagentCount,
      inferredCount: 0,
      unlinkedCount: 0,
      followUpCount: 0,
      retryCount: 0,
      gateCount: 0,
      tokens: runNode.tokens,
      wallMs: runNode.wallMs,
      activeMs: runNode.activeMs,
      waitMs: runNode.waitMs,
    },
    tree: filteredTree,
    timeline,
    edges: keepTree ? edges : [],
    gates: [],
    warnings: [],
  }
}
