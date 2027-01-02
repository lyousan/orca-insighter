/**
 * Pure domain builder for the Role-Centric Live Swarm Board (`RoleBoardDto`).
 * Aggregates individual runs/tasks/dispatches/subagents into one high-level
 * node per semantic role (with `worker` fallback), computes live status
 * rollups (`waiting > working > error > parked > done`), real observed
 * cross-role edges only, and a newest-first sanitized collaboration feed.
 * Strictly zero `undefined` own keys and zero raw prose payloads.
 */
import type {
  AgentProvider,
  LinkConfidence,
  NodeLiveState,
  RoleBoardDto,
  RoleBoardEdgeDto,
  RoleBoardEdgeKind,
  RoleBoardFeedItemDto,
  RoleBoardInstanceDto,
  RoleBoardNodeDto,
  RunGraphResponse,
  TreeNodeDto,
} from '../protocol'
import type { RunSnapshot } from '../worker/collectors/orca-cli'
import { parseTimestampMs } from '../worker/collectors/parsers/jsonl-stream'
import { sanitizeSingleLine } from './retro-signals'
import { normalizeSemanticRole } from './semantic-meta'

const SHARD_SUFFIX_RE =
  /^(coordinator|scout|implementer|reviewer|fixer|planner|tester|researcher|explorer|debugger|architect|writer|verifier|auditor|lead|coder)[-_]\d+$/i
const GENERIC_ROLE_KEYS = new Set(['default', 'worker', 'agent', 'subagent'])
const ACTIVE_EDGE_RECENCY_MS = 90_000
const MAX_EDGE_EVENTS = 20
const MAX_FEED_ITEMS = 40
const MAX_MODELS_PER_ROLE = 4
const DEDUP_BUCKET_MS = 2_000

const LIVE_STATE_PRIORITY: Record<NodeLiveState, number> = {
  waiting: 0,
  working: 1,
  error: 2,
  parked: 3,
  done: 4,
}

const EDGE_KIND_PRIORITY: Record<RoleBoardEdgeKind, number> = {
  rework: 0,
  retry: 1,
  handoff: 2,
  message: 3,
  dispatch: 4,
  subagent: 5,
}

const CANONICAL_DISPLAY_LABELS: Record<string, string> = {
  coordinator: 'Coordinator',
  scout: 'Scout',
  planner: 'Planner',
  architect: 'Architect',
  researcher: 'Researcher',
  explorer: 'Explorer',
  implementer: 'Implementer',
  coder: 'Coder',
  reviewer: 'Reviewer',
  auditor: 'Auditor',
  fixer: 'Fixer',
  debugger: 'Debugger',
  tester: 'Tester',
  verifier: 'Verifier',
  writer: 'Writer',
  lead: 'Lead',
  worker: 'Worker',
}

function sanitizeText(raw: string | null | undefined, maxLen = 80): string | null {
  const s = sanitizeSingleLine(raw, maxLen)
  return s && s.length > 0 ? s : null
}

function defaultRoleDisplayLabel(roleId: string, rawLabel?: string | null): string {
  const canonical = CANONICAL_DISPLAY_LABELS[roleId]
  if (canonical) return canonical
  const clean = sanitizeText(rawLabel, 32)
  if (clean) return clean
  return roleId.slice(0, 1).toUpperCase() + roleId.slice(1)
}

export function normalizeRoleKey(raw: string | null | undefined): {
  roleId: string
  label: string
  isFallbackWorker: boolean
} {
  if (!raw || typeof raw !== 'string') {
    return { roleId: 'worker', label: 'Worker', isFallbackWorker: true }
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    return { roleId: 'worker', label: 'Worker', isFallbackWorker: true }
  }
  const shardMatch = trimmed.match(SHARD_SUFFIX_RE)
  if (shardMatch) {
    const base = shardMatch[1].toLowerCase()
    return {
      roleId: base,
      label: defaultRoleDisplayLabel(base),
      isFallbackWorker: false,
    }
  }
  const normalized = normalizeSemanticRole(trimmed)
  if (!normalized) {
    return { roleId: 'worker', label: 'Worker', isFallbackWorker: true }
  }
  const lower = normalized.toLowerCase()
  const shardAfterNorm = lower.match(SHARD_SUFFIX_RE)
  if (shardAfterNorm) {
    const base = shardAfterNorm[1].toLowerCase()
    return {
      roleId: base,
      label: defaultRoleDisplayLabel(base),
      isFallbackWorker: false,
    }
  }
  if (GENERIC_ROLE_KEYS.has(lower)) {
    return { roleId: 'worker', label: 'Worker', isFallbackWorker: true }
  }
  return {
    roleId: lower,
    label: defaultRoleDisplayLabel(lower, normalized),
    isFallbackWorker: false,
  }
}

function resolveNodeLiveState(node: TreeNodeDto): NodeLiveState {
  if (
    node.liveState === 'working' ||
    node.liveState === 'waiting' ||
    node.liveState === 'parked' ||
    node.liveState === 'done' ||
    node.liveState === 'error'
  ) {
    return node.liveState
  }
  const st = (node.status || '').toLowerCase()
  if (node.waitingOnHuman || /^(waiting|blocked|waiting_on_human|pending_gate)$/.test(st)) return 'waiting'
  if (/(?:^|[^a-z])(error|failed|fail|aborted|cancelled|canceled)(?:$|[^a-z])/.test(st)) return 'error'
  if (/^(active|working|running|in_progress|dispatched)$/.test(st)) return 'working'
  return 'done'
}

function isGateOpen(status: string, isOpen?: boolean): boolean {
  if (isOpen === true) return true
  if (isOpen === false) return false
  return /^(open|pending|waiting|awaiting_human|blocked)$/i.test((status || '').trim())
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

function pickPrimaryCount<T extends string>(counts: Map<T, number>): T | null {
  let bestKey: T | null = null
  let bestCount = -1
  for (const [k, v] of counts.entries()) {
    if (v > bestCount || (v === bestCount && bestKey !== null && k < bestKey)) {
      bestKey = k
      bestCount = v
    }
  }
  return bestKey
}

interface RawTransfer {
  ts: number
  fromRoleId: string
  toRoleId: string
  kind: RoleBoardEdgeKind
  strength: 'exact' | 'inferred'
  isDone: boolean
  summary: string
  fromNodeId: string | null
  toNodeId: string | null
}

interface RoleBucket {
  roleId: string
  label: string
  isFallbackWorker: boolean
  instances: RoleBoardInstanceDto[]
  openGateCount: number
  humanWaitText: string | null
  gateCoveredTasks: Set<string>
  hasGateCoveredNode: Set<string>
}

export function buildRoleBoard(input: {
  graph: RunGraphResponse
  snapshot?: RunSnapshot | null
  terminalToSession?: ReadonlyMap<string, string>
  nowMs?: number
}): RoleBoardDto {
  const { graph, snapshot } = input
  const nowMs = input.nowMs ?? graph.generatedAt ?? Date.now()
  const runId = graph.run.runId
  const isSessionSource = graph.run.source === 'session'
  const fallbackTs = graph.run.startedAt ?? graph.timeline.minMs ?? nowMs

  const nodeById = new Map<string, TreeNodeDto>()
  const parentById = new Map<string, TreeNodeDto | null>()
  const roleByNodeId = new Map<string, string>()
  const taskToLatestRole = new Map<string, { roleId: string; ts: number }>()
  const taskIdByDispatchNodeId = new Map<string, string>()
  const handleToRoleId = new Map<string, string>()
  const buckets = new Map<string, RoleBucket>()

  const getOrCreateBucket = (norm: {
    roleId: string
    label: string
    isFallbackWorker: boolean
  }): RoleBucket => {
    let b = buckets.get(norm.roleId)
    if (!b) {
      b = {
        roleId: norm.roleId,
        label: norm.label,
        isFallbackWorker: norm.isFallbackWorker,
        instances: [],
        openGateCount: 0,
        humanWaitText: null,
        gateCoveredTasks: new Set<string>(),
        hasGateCoveredNode: new Set<string>(),
      }
      buckets.set(norm.roleId, b)
    }
    return b
  }

  const registerHandle = (raw: string | null | undefined, roleId: string, overwrite = false) => {
    for (const k of extractHandleKeys(raw)) {
      if (overwrite || !handleToRoleId.has(k)) {
        handleToRoleId.set(k, roleId)
      }
    }
  }

  // First pass: collect tree nodes and resolve each node's semantic role.
  const allTreeNodes: Array<{ node: TreeNodeDto; parent: TreeNodeDto | null }> = []
  const walkTree = (node: TreeNodeDto, parent: TreeNodeDto | null) => {
    nodeById.set(node.id, node)
    parentById.set(node.id, parent)
    allTreeNodes.push({ node, parent })
    for (const ch of node.children) walkTree(ch, node)
  }
  walkTree(graph.tree, null)

  const resolveRoleForTreeNode = (
    node: TreeNodeDto,
    parent: TreeNodeDto | null
  ): { roleId: string; label: string; isFallbackWorker: boolean } => {
    if (node.kind === 'run') {
      const ownNorm = node.meta?.role ? normalizeRoleKey(node.meta.role) : null
      if (ownNorm && !ownNorm.isFallbackWorker) return ownNorm
      if (!isSessionSource || node.children.length > 0) {
        return { roleId: 'coordinator', label: 'Coordinator', isFallbackWorker: false }
      }
      return { roleId: 'worker', label: 'Worker', isFallbackWorker: true }
    }
    const ownNorm = node.meta?.role ? normalizeRoleKey(node.meta.role) : null
    if (ownNorm && !ownNorm.isFallbackWorker) return ownNorm
    if (node.kind === 'dispatch' && parent?.kind === 'task' && parent.meta?.role) {
      const inherited = normalizeRoleKey(parent.meta.role)
      if (!inherited.isFallbackWorker) return inherited
    }
    return { roleId: 'worker', label: 'Worker', isFallbackWorker: true }
  }

  const terminalBySession = new Map<string, string>()
  for (const [terminal, session] of input.terminalToSession ?? []) {
    terminalBySession.set(session, terminal)
  }
  const workerByDispatchId = new Map<string, NonNullable<RunSnapshot['workers']>[number]>()
  if (snapshot?.workers) {
    for (const w of snapshot.workers) {
      workerByDispatchId.set(w.dispatchId, w)
    }
  }

  // Assign role instances (never double-count wrapper task nodes with children).
  for (const { node, parent } of allTreeNodes) {
    const norm = resolveRoleForTreeNode(node, parent)
    roleByNodeId.set(node.id, norm.roleId)

    if (node.kind === 'dispatch' && parent?.kind === 'task') {
      taskIdByDispatchNodeId.set(node.id, parent.id)
      const rawTaskId = parent.id.replace(/^task:/, '')
      const ts = node.lastActiveAt ?? node.startedAt ?? 0
      const prev = taskToLatestRole.get(rawTaskId)
      if (!prev || ts >= prev.ts) {
        taskToLatestRole.set(rawTaskId, { roleId: norm.roleId, ts })
      }
      taskToLatestRole.set(parent.id, { roleId: norm.roleId, ts })
    }

    const isInstance =
      node.kind === 'run' ||
      node.kind === 'dispatch' ||
      node.kind === 'subagent' ||
      (node.kind === 'task' && node.children.length === 0)

    if (!isInstance) continue

    const bucket = getOrCreateBucket(norm)
    const liveState = resolveNodeLiveState(node)
    const usedPct =
      typeof node.usedPct === 'number' && Number.isFinite(node.usedPct)
        ? Math.min(100, Math.max(0, Math.round(node.usedPct * 10) / 10))
        : node.peakContextUsed && node.contextWindow && node.contextWindow > 0
          ? Math.min(100, Math.max(0, Math.round((node.peakContextUsed / node.contextWindow) * 1000) / 10))
          : null

    const worker = node.kind === 'dispatch' ? workerByDispatchId.get(node.id.replace(/^disp:/, '')) : null
    const coordinatorHandle = node.kind === 'run'
      ? snapshot?.run?.coordinator_handle || graph.run.coordinatorHandle || graph.run.coordinatorLink?.handle
      : null
    const inst: RoleBoardInstanceDto = {
      terminalId:
        worker?.agentTerminalHandle ||
        worker?.resource?.terminalHandle ||
        (node.sessionId && terminalBySession.get(node.sessionId)) ||
        coordinatorHandle ||
        null,
      nodeId: node.id,
      kind: node.kind,
      title: sanitizeText(node.title, 80) ?? node.id,
      status: sanitizeText(node.status, 32) ?? 'unknown',
      liveState,
      currentAction: sanitizeText(node.currentAction, 80),
      waitingOnHuman: sanitizeText(node.waitingOnHuman, 80),
      provider: node.provider ?? null,
      model: sanitizeText(node.model, 64),
      sessionId: node.sessionId ?? null,
      workspacePath: node.workspacePath ?? null,
      round: typeof node.meta?.round === 'number' && Number.isFinite(node.meta.round) ? Math.round(node.meta.round) : null,
      workItem: sanitizeText(node.meta?.workItem, 40),
      group: sanitizeText(node.meta?.group, 32),
      reworkCount: Math.max(0, Math.round(node.reworkCount || 0)),
      isRetry: Boolean(node.isRetry),
      isFollowUp: Boolean(node.isFollowUp),
      failedPreflight: Boolean(node.failedPreflight),
      confidence: node.confidence,
      startedAt: node.startedAt ?? null,
      endedAt: node.endedAt ?? null,
      lastActiveAt: node.lastActiveAt ?? node.endedAt ?? node.startedAt ?? null,
      wallMs: Math.max(0, Math.round(node.wallMs || 0)),
      activeMs: Math.max(0, Math.round(node.activeMs || 0)),
      waitMs: Math.max(0, Math.round(node.waitMs || 0)),
      tokens:
        node.usageAttribution?.status === 'shared_session_rolled_up'
          ? 0
          : Math.max(0, Math.round(node.tokens || 0)),
      requestCount:
        node.usageAttribution?.status === 'shared_session_rolled_up'
          ? 0
          : Math.max(0, Math.round(node.requestCount || 0)),
      usedPct,
    }
    bucket.instances.push(inst)

    // Register lookup handles for inbox & flow mapping
    registerHandle(node.id, norm.roleId, true)
    if (node.kind === 'dispatch') {
      const did = node.id.replace(/^disp:/, '')
      registerHandle(did, norm.roleId, true)
      const w = workerByDispatchId.get(did)
      if (w) {
        registerHandle(w.agentTerminalHandle, norm.roleId, true)
        registerHandle(w.resource?.terminalHandle, norm.roleId, true)
      }
    }
    if (node.meta?.role) registerHandle(node.meta.role, norm.roleId, false)
  }

  // Also ensure wrapper task nodes map to their latest dispatch's role when resolving edges/gates
  for (const { node } of allTreeNodes) {
    if (node.kind === 'task' && node.children.length > 0) {
      const mapped = taskToLatestRole.get(node.id)
      if (mapped) roleByNodeId.set(node.id, mapped.roleId)
    }
  }

  // Hub selection: coordinator > lead > root node roleId
  const rootRoleId = roleByNodeId.get(graph.tree.id) ?? (buckets.has('coordinator') ? 'coordinator' : [...buckets.keys()][0] ?? 'worker')
  const hubRoleId = buckets.has('coordinator')
    ? 'coordinator'
    : buckets.has('lead')
      ? 'lead'
      : rootRoleId

  registerHandle('coordinator', hubRoleId, false)
  registerHandle(runId, hubRoleId, false)
  registerHandle(`run:${runId}`, hubRoleId, false)
  if (graph.run.coordinatorHandle) {
    registerHandle(graph.run.coordinatorHandle, hubRoleId, true)
  }
  if (graph.run.coordinatorLink?.handle) {
    registerHandle(graph.run.coordinatorLink.handle, hubRoleId, true)
  }
  for (const cl of graph.run.coordinatorLinks ?? []) {
    registerHandle(cl.handle, hubRoleId, false)
  }

  // Map open gates to their target role bucket
  const openGateFeedItems: RawTransfer[] = []
  for (const g of graph.gates ?? []) {
    if (!isGateOpen(g.status, g.isOpen)) continue
    let targetRoleId = hubRoleId
    if (g.taskId) {
      const byTask =
        taskToLatestRole.get(g.taskId) ??
        taskToLatestRole.get(`task:${g.taskId}`)
      const byNode = roleByNodeId.get(`task:${g.taskId}`) ?? roleByNodeId.get(g.taskId)
      targetRoleId = byTask?.roleId ?? byNode ?? hubRoleId
    }
    const bucket = buckets.get(targetRoleId) ?? buckets.get(hubRoleId)
    if (!bucket) continue
    bucket.openGateCount++
    if (g.taskId) {
      bucket.gateCoveredTasks.add(g.taskId)
      bucket.gateCoveredTasks.add(`task:${g.taskId}`)
    }
    const gTitle = sanitizeText(g.title || g.id, 80) ?? 'Decision gate'
    if (!bucket.humanWaitText) bucket.humanWaitText = gTitle
    openGateFeedItems.push({
      ts: g.createdAt ?? nowMs,
      fromRoleId: bucket.roleId,
      toRoleId: bucket.roleId,
      kind: 'message',
      strength: 'exact',
      isDone: false,
      summary: gTitle,
      fromNodeId: null,
      toNodeId: g.taskId ? `task:${g.taskId}` : null,
    })
  }

  // Include waitingOnHuman on instances not already covered by an open gate
  for (const bucket of buckets.values()) {
    for (const inst of bucket.instances) {
      if (!inst.waitingOnHuman) continue
      const taskKey = taskIdByDispatchNodeId.get(inst.nodeId) ?? inst.nodeId
      const rawTaskKey = taskKey.replace(/^task:/, '')
      const alreadyCovered =
        bucket.gateCoveredTasks.has(taskKey) ||
        bucket.gateCoveredTasks.has(rawTaskKey) ||
        bucket.hasGateCoveredNode.has(inst.nodeId)
      if (!alreadyCovered) {
        bucket.openGateCount++
        bucket.hasGateCoveredNode.add(inst.nodeId)
      }
      if (!bucket.humanWaitText) bucket.humanWaitText = inst.waitingOnHuman
    }
  }

  // Build final RoleBoardNodeDto list
  const roleNodes: RoleBoardNodeDto[] = []
  let totalOpenGates = 0
  let totalInstances = 0
  const boardStateSummary = { working: 0, waiting: 0, parked: 0, done: 0, error: 0 }

  for (const bucket of buckets.values()) {
    bucket.instances.sort(
      (a, b) =>
        LIVE_STATE_PRIORITY[a.liveState] - LIVE_STATE_PRIORITY[b.liveState] ||
        (b.lastActiveAt ?? b.startedAt ?? 0) - (a.lastActiveAt ?? a.startedAt ?? 0) ||
        a.nodeId.localeCompare(b.nodeId)
    )

    const stateCounts = { working: 0, waiting: 0, parked: 0, done: 0, error: 0 }
    const providerCounts = new Map<AgentProvider, number>()
    const modelCounts = new Map<string, number>()
    const sessionIdSet = new Set<string>()
    let startedAt: number | null = null
    let endedAt: number | null = null
    let lastActiveAt: number | null = null
    let activeSinceMs: number | null = null
    let totalWallMs = 0
    let totalActiveMs = 0
    let totalWaitMs = 0
    let totalTokens = 0
    let totalRequests = 0
    let maxUsedPct: number | null = null
    let reworkTotal = 0

    for (const inst of bucket.instances) {
      stateCounts[inst.liveState]++
      boardStateSummary[inst.liveState]++
      totalInstances++
      if (inst.provider) {
        providerCounts.set(inst.provider, (providerCounts.get(inst.provider) ?? 0) + 1)
      }
      if (inst.model) {
        modelCounts.set(inst.model, (modelCounts.get(inst.model) ?? 0) + 1)
      }
      if (inst.sessionId) sessionIdSet.add(inst.sessionId)
      if (inst.startedAt !== null && (startedAt === null || inst.startedAt < startedAt)) {
        startedAt = inst.startedAt
      }
      if (inst.endedAt !== null && (endedAt === null || inst.endedAt > endedAt)) {
        endedAt = inst.endedAt
      }
      const actTs = inst.lastActiveAt ?? inst.endedAt ?? inst.startedAt
      if (actTs !== null && (lastActiveAt === null || actTs > lastActiveAt)) {
        lastActiveAt = actTs
      }
      if (inst.liveState === 'working' || inst.liveState === 'waiting') {
        const since = inst.startedAt ?? inst.lastActiveAt
        if (since !== null && (activeSinceMs === null || since < activeSinceMs)) {
          activeSinceMs = since
        }
      }
      totalWallMs += inst.wallMs
      totalActiveMs += inst.activeMs
      totalWaitMs += inst.waitMs
      totalTokens += inst.tokens
      totalRequests += inst.requestCount
      if (inst.usedPct !== null && (maxUsedPct === null || inst.usedPct > maxUsedPct)) {
        maxUsedPct = inst.usedPct
      }
      reworkTotal += inst.reworkCount + (inst.isRetry ? 1 : 0)
    }

    const liveState: NodeLiveState =
      stateCounts.waiting > 0 || bucket.openGateCount > 0
        ? 'waiting'
        : stateCounts.working > 0
          ? 'working'
          : stateCounts.error > 0
            ? 'error'
            : stateCounts.parked > 0
              ? 'parked'
              : 'done'

    totalOpenGates += bucket.openGateCount
    const topInst = bucket.instances[0] ?? null
    const currentAction =
      liveState === 'waiting'
        ? (bucket.humanWaitText ?? topInst?.currentAction ?? null)
        : (topInst?.currentAction ?? null)

    const sortedModels = [...modelCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map((e) => e[0])
      .slice(0, MAX_MODELS_PER_ROLE)

    const primaryProvider = topInst?.provider ?? pickPrimaryCount(providerCounts)
    const primaryModel = topInst?.model ?? sortedModels[0] ?? null

    roleNodes.push({
      roleId: bucket.roleId,
      label: bucket.label,
      isHub: bucket.roleId === hubRoleId,
      isFallbackWorker: bucket.isFallbackWorker,
      liveState,
      stateCounts,
      instanceCount: bucket.instances.length,
      activeCount: stateCounts.working + stateCounts.waiting,
      failedCount: stateCounts.error,
      openGateCount: bucket.openGateCount,
      humanWaitText: bucket.humanWaitText,
      currentAction: sanitizeText(currentAction, 80),
      primaryProvider,
      primaryModel,
      models: sortedModels,
      startedAt,
      endedAt,
      lastActiveAt,
      activeSinceMs: liveState === 'working' || liveState === 'waiting' ? activeSinceMs : null,
      totalWallMs,
      totalActiveMs,
      totalWaitMs,
      totalTokens,
      totalRequests,
      maxUsedPct,
      reworkTotal,
      sessionIds: [...sessionIdSet],
      instances: bucket.instances,
    })
  }

  roleNodes.sort((a, b) => {
    if (a.isHub !== b.isHub) return a.isHub ? -1 : 1
    if (a.isFallbackWorker !== b.isFallbackWorker) return a.isFallbackWorker ? 1 : -1
    const lp = LIVE_STATE_PRIORITY[a.liveState] - LIVE_STATE_PRIORITY[b.liveState]
    if (lp !== 0) return lp
    return a.roleId.localeCompare(b.roleId)
  })

  const roleNodeById = new Map<string, RoleBoardNodeDto>(roleNodes.map((n) => [n.roleId, n]))
  const roleLabelOf = (roleId: string) => roleNodeById.get(roleId)?.label ?? defaultRoleDisplayLabel(roleId)

  // ---------- Collect REAL observed transfers only ----------
  const rawTransfers: RawTransfer[] = [...openGateFeedItems]
  const dedupKeys = new Set<string>()
  const existingPairSet = new Set<string>()

  const pushTransfer = (tr: RawTransfer) => {
    if (!roleNodeById.has(tr.fromRoleId) || !roleNodeById.has(tr.toRoleId)) return
    const summary = sanitizeText(tr.summary, 80) ?? tr.kind
    const bucket = Math.round(tr.ts / DEDUP_BUCKET_MS)
    const key = `${tr.fromRoleId}|${tr.toRoleId}|${tr.kind}|${summary}|${bucket}`
    if (dedupKeys.has(key)) return
    dedupKeys.add(key)
    if (tr.fromRoleId !== tr.toRoleId) {
      existingPairSet.add(`${tr.fromRoleId}=>${tr.toRoleId}`)
    }
    rawTransfers.push({ ...tr, summary })
  }

  // 1. Flow events (handoff, message, spawn, retry, rework)
  for (const fe of graph.flowEvents ?? []) {
    const fromRoleId = roleByNodeId.get(fe.fromNodeId) ?? handleToRoleId.get(fe.fromNodeId.toLowerCase())
    const toRoleId = roleByNodeId.get(fe.toNodeId) ?? handleToRoleId.get(fe.toNodeId.toLowerCase())
    if (!fromRoleId || !toRoleId) continue
    const kind: RoleBoardEdgeKind =
      fe.kind === 'spawn' ? 'subagent' : fe.kind
    pushTransfer({
      ts: fe.ts,
      fromRoleId,
      toRoleId,
      kind,
      strength: 'exact',
      isDone: Boolean(fe.isDone),
      summary: sanitizeText(fe.summary, 80) ?? `${roleLabelOf(fromRoleId)} → ${roleLabelOf(toRoleId)}`,
      fromNodeId: fe.fromNodeId,
      toNodeId: fe.toNodeId,
    })
  }

  // 2. Orca inbox messages (when available) — strictly sanitized subject/type/outcome only
  if (snapshot?.inboxAvailable && snapshot.inboxMessages) {
    for (const msg of snapshot.inboxMessages) {
      const fromRoleId = extractHandleKeys(msg.from_handle).map((k) => handleToRoleId.get(k)).find(Boolean)
      const toRoleId = extractHandleKeys(msg.to_handle).map((k) => handleToRoleId.get(k)).find(Boolean)
      if (!fromRoleId || !toRoleId) continue
      const mType = (msg.type ?? '').toLowerCase()
      const outcome = typeof msg.payload?.outcome === 'string' ? msg.payload.outcome.toLowerCase() : ''
      const isDone = mType === 'worker_done' || outcome === 'done'
      const kind: RoleBoardEdgeKind =
        isDone || mType === 'handoff' ? 'handoff' : 'message'
      const ts = parseTimestampMs(msg.created_at) ?? fallbackTs
      const safeLabel = sanitizeText(msg.subject || msg.type || outcome || 'message', 80) ?? 'message'
      pushTransfer({
        ts,
        fromRoleId,
        toRoleId,
        kind,
        strength: 'exact',
        isDone,
        summary: safeLabel,
        fromNodeId: null,
        toNodeId: null,
      })
    }
  }

  // 3. Structural launches from graph.tree
  for (const { node, parent } of allTreeNodes) {
    const toRoleId = roleByNodeId.get(node.id)
    if (!toRoleId) continue
    const strength: 'exact' | 'inferred' = node.confidence === 'inferred' ? 'inferred' : 'exact'
    const ts = node.startedAt ?? node.lastActiveAt ?? fallbackTs

    if (node.kind === 'dispatch') {
      const predId = node.retryOf ?? node.followUpOf
      const predRoleId = predId ? roleByNodeId.get(predId) : undefined
      if (predId && predRoleId) {
        const kind: RoleBoardEdgeKind = node.isRetry || node.retryOf ? 'retry' : 'rework'
        pushTransfer({
          ts,
          fromRoleId: predRoleId,
          toRoleId,
          kind,
          strength,
          isDone: resolveNodeLiveState(node) === 'done',
          summary: sanitizeText(node.title, 80) ?? kind,
          fromNodeId: predId,
          toNodeId: node.id,
        })
      } else if (toRoleId !== hubRoleId) {
        pushTransfer({
          ts,
          fromRoleId: hubRoleId,
          toRoleId,
          kind: 'dispatch',
          strength,
          isDone: resolveNodeLiveState(node) === 'done',
          summary: sanitizeText(node.title, 80) ?? 'dispatch',
          fromNodeId: graph.tree.id,
          toNodeId: node.id,
        })
      }
    } else if (node.kind === 'subagent' && parent) {
      const parentRoleId = roleByNodeId.get(parent.id) ?? hubRoleId
      if (parentRoleId !== toRoleId) {
        pushTransfer({
          ts,
          fromRoleId: parentRoleId,
          toRoleId,
          kind: 'subagent',
          strength,
          isDone: resolveNodeLiveState(node) === 'done',
          summary: sanitizeText(node.title, 80) ?? 'subagent',
          fromNodeId: parent.id,
          toNodeId: node.id,
        })
      }
    }
  }

  // 4. Cross-role dependency edges when no transfer already exists for (roleA => roleB)
  for (const e of graph.edges ?? []) {
    if (e.type !== 'dep') continue
    const fromRoleId = roleByNodeId.get(e.from)
    const toRoleId = roleByNodeId.get(e.to)
    if (!fromRoleId || !toRoleId || fromRoleId === toRoleId) continue
    if (existingPairSet.has(`${fromRoleId}=>${toRoleId}`)) continue
    const targetNode = nodeById.get(e.to)
    const sourceNode = nodeById.get(e.from)
    pushTransfer({
      ts: e.latestAt ?? targetNode?.startedAt ?? sourceNode?.endedAt ?? fallbackTs,
      fromRoleId,
      toRoleId,
      kind: 'handoff',
      strength: e.confidence === 'inferred' ? 'inferred' : 'exact',
      isDone: Boolean(e.hasDone),
      summary: sanitizeText(e.latestSummary || targetNode?.title || 'handoff', 80) ?? 'handoff',
      fromNodeId: e.from,
      toNodeId: e.to,
    })
  }

  const isLive =
    Boolean(graph.run.isActive) ||
    roleNodes.some((n) => n.liveState === 'working' || n.liveState === 'waiting')

  // Build max incoming ts per target role (for cross-role edges only)
  const maxIncomingTsByTargetRole = new Map<string, number>()
  const edgeAggMap = new Map<string, RawTransfer[]>()

  for (const tr of rawTransfers) {
    if (tr.fromRoleId === tr.toRoleId) continue
    const key = `${tr.fromRoleId}=>${tr.toRoleId}`
    let list = edgeAggMap.get(key)
    if (!list) {
      list = []
      edgeAggMap.set(key, list)
    }
    list.push(tr)
    const prevMax = maxIncomingTsByTargetRole.get(tr.toRoleId) ?? -Infinity
    if (tr.ts > prevMax) maxIncomingTsByTargetRole.set(tr.toRoleId, tr.ts)
  }

  const toFeedItem = (tr: RawTransfer, idx: number, active: boolean): RoleBoardFeedItemDto => ({
    id: `rbf_${idx}_${tr.ts}`,
    ts: Math.round(tr.ts),
    fromRoleId: tr.fromRoleId,
    toRoleId: tr.toRoleId,
    fromLabel: roleLabelOf(tr.fromRoleId),
    toLabel: roleLabelOf(tr.toRoleId),
    kind: tr.kind,
    strength: tr.strength,
    isDone: tr.isDone,
    isActive: active,
    summary: tr.summary,
    fromNodeId: tr.fromNodeId,
    toNodeId: tr.toNodeId,
  })

  const edges: RoleBoardEdgeDto[] = []
  let edgeSeq = 0
  for (const [key, list] of edgeAggMap.entries()) {
    list.sort((a, b) => b.ts - a.ts || EDGE_KIND_PRIORITY[a.kind] - EDGE_KIND_PRIORITY[b.kind])
    const [fromRoleId, toRoleId] = key.split('=>')
    const latestAt = list[0]?.ts ?? 0
    let dominantKind: RoleBoardEdgeKind = list[0]?.kind ?? 'handoff'
    let hasExact = false
    let hasDone = false
    let reworkCount = 0
    for (const tr of list) {
      if (EDGE_KIND_PRIORITY[tr.kind] < EDGE_KIND_PRIORITY[dominantKind]) {
        dominantKind = tr.kind
      }
      if (tr.strength === 'exact') hasExact = true
      if (tr.isDone) hasDone = true
      if (tr.kind === 'rework' || tr.kind === 'retry') reworkCount++
    }
    const targetRole = roleNodeById.get(toRoleId)
    const isTargetBusy = targetRole?.liveState === 'working' || targetRole?.liveState === 'waiting'
    const isActive =
      isLive &&
      ((nowMs >= latestAt && nowMs - latestAt <= ACTIVE_EDGE_RECENCY_MS) ||
        (isTargetBusy && latestAt === maxIncomingTsByTargetRole.get(toRoleId)))

    const edgeEvents = list
      .slice(0, MAX_EDGE_EVENTS)
      .map((tr, i) => toFeedItem(tr, edgeSeq * 100 + i, isActive && i === 0))

    edges.push({
      id: `rbe_${fromRoleId}_${toRoleId}`,
      fromRoleId,
      toRoleId,
      kind: dominantKind,
      strength: hasExact ? 'exact' : 'inferred',
      count: list.length,
      reworkCount,
      isActive,
      hasDone,
      latestAt: Math.round(latestAt),
      latestSummary: list[0]?.summary ?? null,
      events: edgeEvents,
    })
    edgeSeq++
  }

  edges.sort((a, b) => {
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1
    if (b.latestAt !== a.latestAt) return b.latestAt - a.latestAt
    return a.id.localeCompare(b.id)
  })

  // Build newest-first collaboration feed (including self-role rework/retry & open gates)
  const edgeByPair = new Map<string, RoleBoardEdgeDto>(
    edges.map((e) => [`${e.fromRoleId}=>${e.toRoleId}`, e])
  )
  const sortedFeedRaw = [...rawTransfers].sort(
    (a, b) =>
      b.ts - a.ts ||
      EDGE_KIND_PRIORITY[a.kind] - EDGE_KIND_PRIORITY[b.kind] ||
      a.fromRoleId.localeCompare(b.fromRoleId) ||
      a.toRoleId.localeCompare(b.toRoleId)
  )
  const feed: RoleBoardFeedItemDto[] = sortedFeedRaw.slice(0, MAX_FEED_ITEMS).map((tr, i) => {
    const edgeObj = edgeByPair.get(`${tr.fromRoleId}=>${tr.toRoleId}`)
    const active =
      tr.fromRoleId === tr.toRoleId
        ? isLive && nowMs >= tr.ts && nowMs - tr.ts <= ACTIVE_EDGE_RECENCY_MS
        : Boolean(edgeObj?.isActive) && Math.round(tr.ts) === (edgeObj?.latestAt ?? -1)
    return toFeedItem(tr, i, active)
  })

  return {
    subjectId: runId,
    isLive,
    generatedAt: Math.round(nowMs),
    hubRoleId,
    nodes: roleNodes,
    edges,
    feed,
    summary: {
      roleCount: roleNodes.length,
      instanceCount: totalInstances,
      working: boardStateSummary.working,
      waiting: boardStateSummary.waiting,
      parked: boardStateSummary.parked,
      done: boardStateSummary.done,
      error: boardStateSummary.error,
      openGates: totalOpenGates,
    },
  }
}
