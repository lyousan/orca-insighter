/**
 * Deterministic, query-order-independent session-to-run link resolution shared across
 * CLI, MCP, and Panel Worker. Preserves many-to-many session-run history without
 * eviction caps, includes coordinator root bindings, and emits explicit coverage metadata.
 */
import type {
  LinkCoverageDto,
  RunGraphResponse,
  SessionLinkState,
  TreeNodeDto,
} from '../protocol'
import type { RunSnapshot } from '../worker/collectors/orca-cli'
import type { RuntimeBindingsSnapshot } from '../worker/store/runtime-tracker'
import {
  buildRunGraph,
  buildSessionLookup,
  collectExactWorkerSessionIdsFromSnapshots,
  getGraphCoordinatorLinks,
  graphHasExternallyClaimedAgyCoordinator,
  isSessionRunId,
  resolveNormalizedParentId,
} from './join'
import { normalizeWorktreePath, type PricingEvalContext } from './metrics'
import type { DispatchNode, LinkConfidence, ParsedSessionFile } from './model'
import type { SessionLinkMeta } from './requests'

export interface SessionLinkHistoryEntry {
  runId: string
  taskId: string | null
  dispatchId: string | null
  nodeId: string
  nodeKind: 'run' | 'dispatch' | 'subagent'
  confidence: LinkConfidence
  linkSource: DispatchNode['linkSource'] | 'session_only'
  reason: string
  missingReason: string | null
  candidateCount: number
  isFollowUp: boolean
  isRetry: boolean
  followUpOf: string | null
  retryOf: string | null
  chainDepth: number
  startedAt: number | null
  endedAt: number | null
  agentRole: string | null
}

export interface ResolvedSessionLinksResult {
  links: Map<string, SessionLinkMeta>
  coverage: LinkCoverageDto
  graphsByRunId: Map<string, RunGraphResponse>
}

export interface ResolveSessionLinksInput {
  snapshots: readonly RunSnapshot[]
  files: readonly ParsedSessionFile[]
  bindings: RuntimeBindingsSnapshot
  pricing?: PricingEvalContext
  orcaSourceStatus: 'available' | 'partial' | 'unavailable'
  checkedScope: LinkCoverageDto['checkedScope']
  warnings?: readonly string[]
  nowMs?: number
  /** Prebuilt graphs keyed by runId to avoid rebuilding when already available. */
  prebuiltGraphs?: ReadonlyMap<string, RunGraphResponse>
}

function confRank(c: LinkConfidence): number {
  if (c === 'exact') return 3
  if (c === 'inferred') return 2
  return 1
}

function parseTs(raw: string | number | null | undefined): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim()) {
    const n = Date.parse(raw)
    if (Number.isFinite(n)) return n
  }
  return null
}

function normalizeLinkSource(
  raw: DispatchNode['linkSource'] | 'derived'
): DispatchNode['linkSource'] | 'session_only' {
  if (raw === 'derived') return 'env_or_meta'
  return raw
}

function compareEntries(a: SessionLinkHistoryEntry, b: SessionLinkHistoryEntry): number {
  const cr = confRank(b.confidence) - confRank(a.confidence)
  if (cr !== 0) return cr
  // Non-empty runId always ranks ahead of orphan live bindings (runId: '')
  const aHasRun = a.runId ? 0 : 1
  const bHasRun = b.runId ? 0 : 1
  if (aHasRun !== bHasRun) return aHasRun - bHasRun
  const aStart = a.startedAt ?? Number.MAX_SAFE_INTEGER
  const bStart = b.startedAt ?? Number.MAX_SAFE_INTEGER
  if (aStart !== bStart) return aStart - bStart
  const runCmp = a.runId.localeCompare(b.runId)
  if (runCmp !== 0) return runCmp
  return a.nodeId.localeCompare(b.nodeId)
}

function collectNodesFromTree(
  runId: string,
  node: TreeNodeDto,
  parentTaskId: string | null,
  out: Map<string, Map<string, SessionLinkHistoryEntry>>,
  opts?: {
    runProvider?: string | null
    skipExternallyClaimedAgyCoordSids?: ReadonlySet<string>
  }
): void {
  const curTaskId = node.kind === 'task' ? node.id.replace(/^task:/, '') : parentTaskId
  if (
    (node.kind === 'run' || node.kind === 'dispatch' || node.kind === 'subagent') &&
    node.sessionId
  ) {
    const sid = node.sessionId
    const skipRunNode =
      node.kind === 'run' &&
      (node.provider ?? opts?.runProvider) === 'agy' &&
      Boolean(opts?.skipExternallyClaimedAgyCoordSids?.has(sid))
    if (!skipRunNode) {
      const dispatchId = node.kind === 'dispatch' ? node.id.replace(/^disp:/, '') : null
      const key = `${runId}::${node.id}`
      let byKey = out.get(sid)
      if (!byKey) {
        byKey = new Map<string, SessionLinkHistoryEntry>()
        out.set(sid, byKey)
      }
      const chainDepth = typeof node.chainDepth === 'number' ? node.chainDepth : node.reworkCount
      byKey.set(key, {
        runId,
        taskId: node.kind === 'run' ? null : curTaskId,
        dispatchId,
        nodeId: node.id,
        nodeKind: node.kind,
        confidence: node.confidence,
        linkSource: normalizeLinkSource(node.linkSource),
        reason: node.linkEvidence?.identityEvidence.reason ?? node.linkSource,
        missingReason: node.linkEvidence?.identityEvidence.missingReason ?? null,
        candidateCount: node.linkEvidence?.identityEvidence.candidateCount ?? (node.sessionId ? 1 : 0),
        isFollowUp: Boolean(node.isFollowUp),
        isRetry: Boolean(node.isRetry),
        followUpOf: node.followUpOf,
        retryOf: node.retryOf,
        chainDepth,
        startedAt: node.startedAt,
        endedAt: node.endedAt,
        agentRole: node.meta?.role ?? null,
      })
    }
  }
  for (const ch of node.children) {
    collectNodesFromTree(runId, ch, curTaskId, out, opts)
  }
}

function collectCoordinatorLinksFromGraph(
  graph: RunGraphResponse,
  out: Map<string, Map<string, SessionLinkHistoryEntry>>,
  skipExternallyClaimedAgyCoordSids?: ReadonlySet<string>
): void {
  const runId = graph.run.runId
  if (isSessionRunId(runId)) return
  const links = getGraphCoordinatorLinks(graph.run)
  if (links.length === 0) return
  const tree = graph.tree
  const agentRole =
    tree.meta?.source === 'meta_comment' && tree.meta?.role
      ? tree.meta.role
      : 'coordinator'
  for (const cl of links) {
    if (!cl.sessionId) continue
    if (
      (cl.provider ?? graph.run.provider) === 'agy' &&
      skipExternallyClaimedAgyCoordSids?.has(cl.sessionId)
    ) {
      continue
    }
    const key = `${runId}::${tree.id}`
    let byKey = out.get(cl.sessionId)
    if (!byKey) {
      byKey = new Map<string, SessionLinkHistoryEntry>()
      out.set(cl.sessionId, byKey)
    }
    const existing = byKey.get(key)
    if (existing) {
      existing.agentRole = agentRole
      continue
    }
    byKey.set(key, {
      runId,
      taskId: null,
      dispatchId: null,
      nodeId: tree.id,
      nodeKind: 'run',
      confidence: cl.confidence,
      linkSource: normalizeLinkSource(cl.linkSource),
      reason: cl.reason,
      missingReason: cl.missingReason,
      candidateCount: cl.candidateCount,
      isFollowUp: false,
      isRetry: false,
      followUpOf: null,
      retryOf: null,
      chainDepth: 0,
      startedAt: graph.run.startedAt ?? tree.startedAt,
      endedAt: graph.run.endedAt ?? tree.endedAt,
      agentRole,
    })
  }
}

export function resolveSessionLinks(input: ResolveSessionLinksInput): ResolvedSessionLinksResult {
  const nowMs = input.nowMs ?? Date.now()
  const graphsByRunId = new Map<string, RunGraphResponse>()

  // Sort snapshots deterministically by (created_at asc, runId asc) so order NEVER affects results
  const sortedSnapshots = [...input.snapshots]
    .filter((s) => s.run.id && s.run.id !== 'run_unbound')
    .sort((a, b) => {
      const aTs = parseTs(a.run.created_at) ?? Number.MAX_SAFE_INTEGER
      const bTs = parseTs(b.run.created_at) ?? Number.MAX_SAFE_INTEGER
      if (aTs !== bTs) return aTs - bTs
      return a.run.id.localeCompare(b.run.id)
    })

  // Track which workspaces have unlinked dispatches in checked runs (helps distinguish checked_unmatched vs standalone_session)
  const workspacesWithUnlinkedDispatches = new Set<string>()
  const entriesBySession = new Map<string, Map<string, SessionLinkHistoryEntry>>()

  // Build session lookup once across all runs to avoid O(R * N) rebuilds
  const sharedLookup = buildSessionLookup(input.files)
  const exactWorkerSidsByRun = collectExactWorkerSessionIdsFromSnapshots(
    sortedSnapshots,
    sharedLookup,
    input.bindings
  )
  if (input.prebuiltGraphs) {
    for (const [rid, graph] of input.prebuiltGraphs.entries()) {
      if (!rid || rid === 'run_unbound' || isSessionRunId(rid)) continue
      const existing = exactWorkerSidsByRun.get(rid) ?? new Set<string>()
      const walkExact = (node: TreeNodeDto): void => {
        if (node.kind === 'dispatch' && node.confidence === 'exact' && node.sessionId) {
          existing.add(node.sessionId)
        }
        for (const ch of node.children) walkExact(ch)
      }
      walkExact(graph.tree)
      exactWorkerSidsByRun.set(rid, existing)
    }
  }
  const collectExternalWorkerSids = (runId: string): Set<string> | undefined => {
    let out: Set<string> | undefined
    for (const [otherRunId, sids] of exactWorkerSidsByRun.entries()) {
      if (otherRunId === runId || sids.size === 0) continue
      if (!out) out = new Set<string>()
      for (const sid of sids) out.add(sid)
    }
    return out
  }
  const buildOpts = { lookup: sharedLookup, pricing: input.pricing, skipEventGraph: true }

  for (const snap of sortedSnapshots) {
    const externalWorkerClaimedSessionIds = collectExternalWorkerSids(snap.run.id)
    const prebuilt = input.prebuiltGraphs?.get(snap.run.id)
    const canReusePrebuilt =
      Boolean(prebuilt) &&
      !graphHasExternallyClaimedAgyCoordinator(prebuilt!, externalWorkerClaimedSessionIds)
    const graph = canReusePrebuilt
      ? prebuilt!
      : buildRunGraph(snap, input.files, input.bindings, 'all', nowMs, {
          ...buildOpts,
          ...(externalWorkerClaimedSessionIds ? { externalWorkerClaimedSessionIds } : {}),
        })
    graphsByRunId.set(snap.run.id, graph)
    collectNodesFromTree(graph.run.runId, graph.tree, null, entriesBySession)
    collectCoordinatorLinksFromGraph(graph, entriesBySession)
    if (graph.summary.unlinkedCount > 0) {
      const walkUnlinked = (n: TreeNodeDto) => {
        if (n.failedPreflight) return
        if (n.kind === 'dispatch' && n.confidence === 'unlinked' && n.workspacePath) {
          const nw = normalizeWorktreePath(n.workspacePath)
          if (nw) workspacesWithUnlinkedDispatches.add(nw)
        }
        for (const ch of n.children) walkUnlinked(ch)
      }
      walkUnlinked(graph.tree)
    }
  }

  // Also include any prebuilt graphs whose snapshot wasn't passed explicitly
  if (input.prebuiltGraphs) {
    const extraRunIds = [...input.prebuiltGraphs.keys()]
      .filter((id) => !graphsByRunId.has(id) && !isSessionRunId(id))
      .sort()
    for (const runId of extraRunIds) {
      const graph = input.prebuiltGraphs.get(runId)!
      const externalWorkerClaimedSessionIds = collectExternalWorkerSids(runId)
      let skipAgyCoordSids: Set<string> | undefined
      if (externalWorkerClaimedSessionIds && externalWorkerClaimedSessionIds.size > 0) {
        const ownDispatchSids = new Set<string>()
        const walkOwn = (n: TreeNodeDto): void => {
          if (n.kind === 'dispatch' && n.sessionId) ownDispatchSids.add(n.sessionId)
          for (const ch of n.children) walkOwn(ch)
        }
        walkOwn(graph.tree)
        for (const sid of externalWorkerClaimedSessionIds) {
          if (!ownDispatchSids.has(sid)) {
            if (!skipAgyCoordSids) skipAgyCoordSids = new Set<string>()
            skipAgyCoordSids.add(sid)
          }
        }
      }
      graphsByRunId.set(runId, graph)
      collectNodesFromTree(graph.run.runId, graph.tree, null, entriesBySession, {
        runProvider: graph.run.provider ?? null,
        skipExternallyClaimedAgyCoordSids: skipAgyCoordSids,
      })
      collectCoordinatorLinksFromGraph(graph, entriesBySession, skipAgyCoordSids)
    }
  }

  // Track sessions whose exact binding comes ONLY from live runtime hooks (dispatch, terminal, or pane)
  const liveOnlySessions = new Set<string>()
  const markIfLiveOnly = (sid: string) => {
    const byKey = entriesBySession.get(sid)
    const hasNonHookExact =
      byKey !== undefined &&
      [...byKey.values()].some((e) => e.confidence === 'exact' && e.linkSource !== 'hook_prompt')
    if (!hasNonHookExact) liveOnlySessions.add(sid)
  }
  for (const binding of input.bindings.dispatchToSession.values()) {
    const sid = binding.sessionId
    if (!sid) continue
    let byKey = entriesBySession.get(sid)
    const alreadyHasThisDispatch =
      byKey !== undefined && [...byKey.values()].some((e) => e.dispatchId === binding.dispatchId)
    markIfLiveOnly(sid)
    if (!alreadyHasThisDispatch) {
      if (!byKey) {
        byKey = new Map<string, SessionLinkHistoryEntry>()
        entriesBySession.set(sid, byKey)
      }
      byKey.set(`live::disp:${binding.dispatchId}`, {
        runId: '',
        taskId: null,
        dispatchId: binding.dispatchId,
        nodeId: `disp:${binding.dispatchId}`,
        nodeKind: 'dispatch',
        confidence: 'exact',
        linkSource: 'hook_prompt',
        reason: 'live_runtime_hook_binding',
        missingReason: null,
        candidateCount: 1,
        isFollowUp: false,
        isRetry: false,
        followUpOf: null,
        retryOf: null,
        chainDepth: 0,
        startedAt: binding.boundAt,
        endedAt: null,
        agentRole: null,
      })
    }
  }
  for (const sid of input.bindings.terminalToSession.values()) {
    if (sid) markIfLiveOnly(sid)
  }
  for (const sid of input.bindings.paneToSession.values()) {
    if (sid) markIfLiveOnly(sid)
  }

  // Build parent/child map to identify native standalone subagent trees
  const byFilePath = new Map(input.files.map((f) => [f.filePath, f]))
  const hasNativeTree = new Set<string>()
  for (const f of input.files) {
    const pid = resolveNormalizedParentId(f, byFilePath)
    if (pid) {
      hasNativeTree.add(f.session.sessionId)
      hasNativeTree.add(pid)
    }
  }

  // Assemble deterministic per-session summaries & coverage counts
  const links = new Map<string, SessionLinkMeta>()

  const uniqueSessionFiles = new Map<string, ParsedSessionFile>()
  for (const f of input.files) {
    if (!uniqueSessionFiles.has(f.session.sessionId)) {
      uniqueSessionFiles.set(f.session.sessionId, f)
    }
  }

  const allSessionIds = new Set<string>([...uniqueSessionFiles.keys(), ...entriesBySession.keys()])
  const stateCounts = {
    linkedExact: 0,
    linkedInferred: 0,
    checkedUnmatched: 0,
    standaloneSession: 0,
    unresolvedSourceUnavailable: 0,
    notResolved: 0,
  }

  for (const sid of [...allSessionIds].sort()) {
    const rawMap = entriesBySession.get(sid)
    if (rawMap && rawMap.size > 0) {
      const sortedEntries = [...rawMap.values()].sort(compareEntries)
      const primary = sortedEntries[0]

      // Count UNIQUE follow-up and retry dispatch events (never chainDepth + 1, never capped at 1)
      const followUpDispatches = new Set<string>()
      const retryDispatches = new Set<string>()
      const runIdsSet = new Set<string>()
      let maxChainDepth = 0
      for (const e of sortedEntries) {
        if (e.runId) runIdsSet.add(e.runId)
        const eventKey = e.dispatchId ? `${e.runId}::${e.dispatchId}` : `${e.runId}::${e.nodeId}`
        if (e.isFollowUp) followUpDispatches.add(eventKey)
        if (e.isRetry) retryDispatches.add(eventKey)
        if (e.chainDepth > maxChainDepth) maxChainDepth = e.chainDepth
      }
      const followUpCount = followUpDispatches.size
      const retryCount = retryDispatches.size
      const runIds = [...runIdsSet].sort()
      const resolvedRole = primary.agentRole ?? sortedEntries.find((e) => e.agentRole)?.agentRole ?? null
      const linkState: SessionLinkState =
        primary.confidence === 'exact'
          ? 'linked_exact'
          : primary.confidence === 'inferred'
            ? 'linked_inferred'
            : 'checked_unmatched'

      if (uniqueSessionFiles.has(sid)) {
        if (linkState === 'linked_exact') stateCounts.linkedExact++
        else if (linkState === 'linked_inferred') stateCounts.linkedInferred++
        else stateCounts.checkedUnmatched++
      }

      links.set(sid, {
        dispatchId: primary.dispatchId,
        taskId: primary.taskId,
        runId: primary.runId || null,
        confidence: primary.confidence,
        linkSource: primary.linkSource,
        reworkCount: followUpCount,
        followUpCount,
        retryCount,
        maxChainDepth,
        linkState,
        linkReason: primary.reason,
        runIds,
        ...(resolvedRole ? { agentRole: resolvedRole } : {}),
      })
      continue
    }

    // Session not linked to any checked Run
    const file = uniqueSessionFiles.get(sid)
    let state: SessionLinkState
    let reason: string
    if (input.orcaSourceStatus === 'unavailable') {
      state = 'unresolved_source_unavailable'
      reason = 'orca_source_unavailable'
      stateCounts.unresolvedSourceUnavailable++
    } else if (input.checkedScope === 'none') {
      state = 'not_resolved'
      reason = 'not_resolved_yet'
      stateCounts.notResolved++
    } else if (hasNativeTree.has(sid)) {
      state = 'standalone_session'
      reason = 'standalone_native_session_tree'
      stateCounts.standaloneSession++
    } else {
      const ws = file ? normalizeWorktreePath(file.session.cwd) : null
      const wsHasUnlinked = ws !== null && workspacesWithUnlinkedDispatches.has(ws)
      if (input.orcaSourceStatus === 'partial' || wsHasUnlinked || input.checkedScope === 'scoped_runs') {
        state = 'checked_unmatched'
        reason = wsHasUnlinked
          ? 'workspace_has_unlinked_dispatches'
          : input.orcaSourceStatus === 'partial'
            ? 'orca_source_partial_unmatched'
            : 'checked_scoped_runs_unmatched'
        stateCounts.checkedUnmatched++
      } else {
        state = 'standalone_session'
        reason = 'checked_all_runs_no_match_standalone'
        stateCounts.standaloneSession++
      }
    }

    links.set(sid, {
      dispatchId: null,
      taskId: null,
      runId: null,
      confidence: 'unlinked',
      linkSource: 'session_only',
      reworkCount: 0,
      followUpCount: 0,
      retryCount: 0,
      maxChainDepth: 0,
      linkState: state,
      linkReason: reason,
      runIds: [],
    })
  }

  const notes: string[] = []
  if (input.orcaSourceStatus === 'unavailable') {
    notes.push('Orca orchestration data source was unavailable; session-to-run links could not be resolved.')
  } else if (input.orcaSourceStatus === 'partial') {
    notes.push('Orca orchestration data was partially loaded; some sessions may remain unmatched.')
  }
  if (liveOnlySessions.size > 0) {
    notes.push(
      `${liveOnlySessions.size} session(s) matched using live worker hook bindings unavailable in standalone CLI/historical replay.`
    )
  }
  if (input.warnings && input.warnings.length > 0) {
    for (const w of input.warnings.slice(0, 4)) {
      if (!notes.includes(w)) notes.push(w)
    }
  }

  const coverage: LinkCoverageDto = {
    unit: 'session',
    checkedScope: input.checkedScope,
    orcaSourceStatus: input.orcaSourceStatus,
    liveBindingsIncluded: liveOnlySessions.size > 0,
    liveOnlyCount: liveOnlySessions.size,
    runsChecked: graphsByRunId.size,
    stateCounts,
    notes,
  }

  return {
    links,
    coverage,
    graphsByRunId,
  }
}
