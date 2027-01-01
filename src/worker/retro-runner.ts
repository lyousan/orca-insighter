/**
 * Shared orchestration runner for `insight.retro` (worker) and `InsighterService.getRetro` (CLI/MCP).
 * Centralizes subject dispatch (`run` | `session` | `scope`), date-range windowing,
 * Git window change collection, and Top-N context sampling so both paths stay identical.
 */
import { resolveDateRangeWindow } from '../domain/activity'
import {
  allocateRequestsAcrossRuns,
  buildAllocatedFilesForRun,
  buildRetroAllocationSummary,
  type RunAllocationWindow,
} from '../domain/allocation'
import {
  buildSessionSubagentGraph,
  collectExactWorkerSessionIdsFromGraphs,
  getGraphCoordinatorLinks,
  graphHasExternallyClaimedAgyCoordinator,
  isSessionRunId,
} from '../domain/join'
import {
  matchesScopeSelection,
  normalizeWorktreePath,
  type PricingEvalContext,
  type ScopeSelection,
} from '../domain/metrics'
import type {
  LinkConfidence,
  ParsedSessionFile,
  SemanticMeta,
} from '../domain/model'
import type { SessionLinkMeta } from '../domain/requests'
import {
  buildRetroReport,
  collectDescendantSessionFiles,
  dedupeSessionFilesBySession,
} from '../domain/retro'
import { resolveSemanticMeta } from '../domain/semantic-meta'
import type {
  DateRangePreset,
  LinkCoverageDto,
  OverviewScope,
  RetroQuery,
  RetroReportDto,
  RunGraphResponse,
  SessionContextBreakdownResponse,
  TreeNodeDto,
} from '../protocol'
import { buildSingleRunCoverage } from './link-resolver'
import { discoverExternalRepoPaths } from './collectors/external-repos'
import type { ShellRunner, WorktreeSpaceCollector } from './collectors/worktree-space'
import type { RuntimeBindingsSnapshot } from './store/runtime-tracker'

export interface RetroScopeMeta {
  scope: OverviewScope
  selectedProjectId: string | null
  selectedWorkspacePath: string | null
  childWorktrees: readonly { path: string }[]
  projectRootPaths: readonly string[]
  excludeRootPaths: readonly string[]
}

export interface RetroRunnerDeps {
  allFiles: readonly ParsedSessionFile[]
  pricing: PricingEvalContext
  sessionLinks: ReadonlyMap<string, SessionLinkMeta>
  linkCoverage?: LinkCoverageDto
  siblingRunGraphs?: ReadonlyMap<string, RunGraphResponse>
  trackerSnapshot: RuntimeBindingsSnapshot
  worktreeSpace: WorktreeSpaceCollector
  defaultWorkspacePath: string | null
  defaultHistoryDays: number
  indexedDays: number
  defaultLocale: 'zh' | 'en'
  getRunGraph: (
    runId: string,
    confFilter: LinkConfidence[],
    force: boolean,
    opts?: { externalWorkerClaimedSessionIds?: ReadonlySet<string> }
  ) => Promise<RunGraphResponse>
  resolveScopeMeta: (q: RetroQuery) => RetroScopeMeta
  sampleContexts: (files: readonly ParsedSessionFile[], maxCount: number) => Promise<SessionContextBreakdownResponse[]>
  shortWorkspaceLabel: (p: string) => string
  makeError?: (message: string, code: 'invalid_params' | 'not_found') => Error
}

function isGraphActiveRun(g: RunGraphResponse): boolean {
  return g.run.startedAt !== null && (g.run.isActive ?? g.run.endedAt === null)
}

function resolveAllocWindowEnd(g: RunGraphResponse, clockMs: number): number | null {
  if (isGraphActiveRun(g)) {
    return Math.max(g.run.endedAt ?? g.run.startedAt!, clockMs)
  }
  return g.run.endedAt
}

function collectCoordinatorSessionIds(
  graphs?: ReadonlyMap<string, RunGraphResponse>,
  extraGraph?: RunGraphResponse | null
): Set<string> {
  const out = new Set<string>()
  const addFrom = (
    g: RunGraphResponse | null | undefined,
    externalWorkerSids?: ReadonlySet<string>
  ) => {
    if (!g || isSessionRunId(g.run.runId)) return
    let ownDispatches: Set<string> | null = null
    if (externalWorkerSids && externalWorkerSids.size > 0) {
      ownDispatches = new Set<string>()
      const walkOwn = (n: TreeNodeDto) => {
        if (n.kind === 'dispatch' && n.sessionId) ownDispatches!.add(n.sessionId)
        for (const ch of n.children) walkOwn(ch)
      }
      walkOwn(g.tree)
    }
    for (const cl of getGraphCoordinatorLinks(g.run)) {
      if (!cl.sessionId) continue
      if (
        ownDispatches &&
        (cl.provider ?? g.run.provider) === 'agy' &&
        externalWorkerSids!.has(cl.sessionId) &&
        !ownDispatches.has(cl.sessionId)
      ) {
        continue
      }
      out.add(cl.sessionId)
    }
  }
  if (graphs) {
    for (const g of graphs.values()) {
      addFrom(g, collectExactWorkerSessionIdsFromGraphs(graphs, g.run.runId))
    }
  }
  if (extraGraph) {
    addFrom(extraGraph, collectExactWorkerSessionIdsFromGraphs(graphs, extraGraph.run.runId))
  }
  return out
}

function buildCoordinatorSessionMetaMap(
  files: readonly ParsedSessionFile[],
  siblingRunGraphs: ReadonlyMap<string, RunGraphResponse> | undefined,
  sessionLinks: ReadonlyMap<string, SessionLinkMeta>
): Map<string, SemanticMeta> {
  const coordSids = collectCoordinatorSessionIds(siblingRunGraphs)
  const sessionMetaById = new Map<string, SemanticMeta>()
  for (const f of files) {
    const sid = f.session.sessionId
    const link = sessionLinks.get(sid)
    const isCoord =
      coordSids.has(sid) ||
      Boolean(f.session.coordinatedRunIds && f.session.coordinatedRunIds.length > 0) ||
      Boolean(link && link.runId !== null && link.dispatchId === null && link.agentRole === 'coordinator')
    if (!isCoord) continue
    const resolved = resolveSemanticMeta({
      title: f.session.title,
      nativeRole: f.session.agentRole,
      isCoordinator: true,
    })
    if (resolved) sessionMetaById.set(sid, resolved)
  }
  return sessionMetaById
}

function defaultMakeError(message: string, code: 'invalid_params' | 'not_found'): Error {
  const err = new Error(message) as Error & { code: string }
  err.code = code
  return err
}

export const MAX_EXTRA_REPO_PATHS = 6
export const MAX_AUTO_DISCOVERED_REPOS = 4

export function normalizeExtraRepoPaths(raw?: readonly string[]): string[] {
  if (!Array.isArray(raw) || raw.length === 0) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const norm = normalizeWorktreePath(item)
    if (!norm || seen.has(norm)) continue
    seen.add(norm)
    out.push(norm)
    if (out.length >= MAX_EXTRA_REPO_PATHS) break
  }
  return out
}

export function mergeWorkspacePathsWithExtra(
  basePaths: readonly string[],
  extraRepoPaths: readonly string[],
  maxBasePaths?: number
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const baseCap = typeof maxBasePaths === 'number' && Number.isFinite(maxBasePaths)
    ? Math.max(0, Math.floor(maxBasePaths))
    : Number.POSITIVE_INFINITY

  for (const item of basePaths) {
    if (out.length >= baseCap) break
    const norm = normalizeWorktreePath(item)
    if (!norm || seen.has(norm)) continue
    seen.add(norm)
    out.push(norm)
  }
  for (const item of extraRepoPaths) {
    const norm = normalizeWorktreePath(item)
    if (!norm || seen.has(norm)) continue
    seen.add(norm)
    out.push(norm)
  }
  return out
}

export interface ResolveBoundedWorkspacePathsInput {
  baseWorkspacePaths: readonly string[]
  explicitExtraRepoPaths?: readonly string[]
  maxBasePaths: number
  gitRunner?: ShellRunner
}

export interface ResolveBoundedWorkspacePathsResult {
  workspacePaths: string[]
  explicitExtraRepos: string[]
  discoveredRepos: string[]
  combinedExtraRepos: string[]
  hasAdditionalRepos: boolean
}

export async function resolveBoundedWorkspacePaths(
  input: ResolveBoundedWorkspacePathsInput
): Promise<ResolveBoundedWorkspacePathsResult> {
  const explicitExtraRepos = normalizeExtraRepoPaths(input.explicitExtraRepoPaths)
  const remainingAutoSlots = Math.min(
    MAX_AUTO_DISCOVERED_REPOS,
    Math.max(0, MAX_EXTRA_REPO_PATHS - explicitExtraRepos.length)
  )
  const discoveredRepos =
    remainingAutoSlots > 0
      ? await discoverExternalRepoPaths({
          baseWorkspacePaths: input.baseWorkspacePaths,
          maxDiscovered: remainingAutoSlots,
          maxBasePaths: input.maxBasePaths,
          excludePaths: explicitExtraRepos,
          gitRunner: input.gitRunner,
        })
      : []
  const combinedExtraRepos = mergeWorkspacePathsWithExtra(
    explicitExtraRepos,
    discoveredRepos
  ).slice(0, MAX_EXTRA_REPO_PATHS)
  const workspacePaths = mergeWorkspacePathsWithExtra(
    input.baseWorkspacePaths,
    combinedExtraRepos,
    input.maxBasePaths
  )
  return {
    workspacePaths,
    explicitExtraRepos,
    discoveredRepos,
    combinedExtraRepos,
    hasAdditionalRepos: explicitExtraRepos.length > 0 || discoveredRepos.length > 0,
  }
}

export async function executeRetroQuery(
  query: RetroQuery | undefined,
  deps: RetroRunnerDeps
): Promise<RetroReportDto> {
  const q = query ?? {}
  const extraRepos = normalizeExtraRepoPaths(q.extraRepoPaths)
  const locale: 'zh' | 'en' = q.locale === 'en' ? 'en' : q.locale === 'zh' ? 'zh' : deps.defaultLocale
  const detail = q.detail === 'full' ? 'full' : 'compact'
  const maxCtxSamples = detail === 'full' ? 5 : 3
  const subjectType = q.subjectType ?? (q.runId ? 'run' : q.sessionId ? 'session' : 'scope')
  const validConfs = Array.isArray(q.confidences)
    ? q.confidences.filter(
        (c): c is LinkConfidence => c === 'exact' || c === 'inferred' || c === 'unlinked'
      )
    : []
  const makeError = deps.makeError ?? defaultMakeError
  const nowMs = Date.now()
  const { allFiles, pricing, trackerSnapshot, worktreeSpace } = deps
  const sessionLiveStatuses = trackerSnapshot.latestStatusBySession

  if (subjectType === 'run') {
    const runId = q.runId?.trim()
    if (!runId) {
      throw makeError('runId is required for subjectType="run"', 'invalid_params')
    }
    const confFilter: LinkConfidence[] = validConfs.length > 0 ? validConfs : ['exact', 'inferred']
    const externalExactWorkerSids = !isSessionRunId(runId)
      ? collectExactWorkerSessionIdsFromGraphs(deps.siblingRunGraphs, runId)
      : undefined
    const cachedTargetGraph = deps.siblingRunGraphs?.get(runId)
    const canReuseGraph =
      !q.force &&
      !isSessionRunId(runId) &&
      validConfs.length === 0 &&
      Boolean(cachedTargetGraph?.eventGraph) &&
      !(cachedTargetGraph && isGraphActiveRun(cachedTargetGraph)) &&
      !(cachedTargetGraph && graphHasExternallyClaimedAgyCoordinator(cachedTargetGraph, externalExactWorkerSids))
    const graph = canReuseGraph
      ? cachedTargetGraph!
      : await deps.getRunGraph(
          runId,
          confFilter,
          Boolean(q.force),
          externalExactWorkerSids && externalExactWorkerSids.size > 0
            ? { externalWorkerClaimedSessionIds: externalExactWorkerSids }
            : undefined
        )
    const matchedSids = new Set<string>()
    const ownDispatchSids = new Set<string>()
    const metaBySid = new Map<string, SemanticMeta>()
    const wsSet = new Set<string>()
    const nodeWorkspaceBySid = new Map<string, string>()
    const collectOwnDispatches = (node: TreeNodeDto) => {
      if (node.kind === 'dispatch' && node.sessionId) ownDispatchSids.add(node.sessionId)
      for (const ch of node.children) collectOwnDispatches(ch)
    }
    collectOwnDispatches(graph.tree)
    const isExternallyClaimedAgyCoord = (sid: string, provider: string | null | undefined): boolean =>
      Boolean(
        provider === 'agy' &&
          externalExactWorkerSids?.has(sid) &&
          !ownDispatchSids.has(sid)
      )
    const walk = (node: TreeNodeDto) => {
      if (node.workspacePath) {
        const nw = normalizeWorktreePath(node.workspacePath)
        if (nw) {
          wsSet.add(nw)
          if (node.sessionId && !nodeWorkspaceBySid.has(node.sessionId)) {
            nodeWorkspaceBySid.set(node.sessionId, nw)
          }
        }
      }
      if (node.sessionId && !(node.kind === 'run' && isExternallyClaimedAgyCoord(node.sessionId, node.provider))) {
        matchedSids.add(node.sessionId)
        if (node.meta && !metaBySid.has(node.sessionId)) metaBySid.set(node.sessionId, node.meta)
      }
      for (const ch of node.children) walk(ch)
    }
    walk(graph.tree)
    const confSet = new Set(confFilter)
    const coordLinks = getGraphCoordinatorLinks(graph.run)
    const rawCoordMeta = graph.tree.meta ?? graph.run.meta
    for (const cl of coordLinks) {
      if (!cl.sessionId || !confSet.has(cl.confidence)) continue
      if (isExternallyClaimedAgyCoord(cl.sessionId, cl.provider)) continue
      matchedSids.add(cl.sessionId)
      const existing = metaBySid.get(cl.sessionId)
      if (!existing || (existing.source !== 'meta_comment' && existing.role !== 'coordinator')) {
        const coordMeta: SemanticMeta =
          rawCoordMeta?.source === 'meta_comment' && rawCoordMeta.role
            ? rawCoordMeta
            : { ...(existing ?? rawCoordMeta ?? {}), source: 'native', role: 'coordinator' }
        metaBySid.set(cl.sessionId, coordMeta)
      }
    }
    const matchedFiles = dedupeSessionFilesBySession(
      allFiles.filter((f) => matchedSids.has(f.session.sessionId))
    )
    const excludedCwdSids = new Set<string>()
    for (const f of matchedFiles) {
      if (nodeWorkspaceBySid.has(f.session.sessionId)) {
        excludedCwdSids.add(f.session.sessionId)
        continue
      }
      if (
        wsSet.size > 0 &&
        graph.run.startedAt !== null &&
        f.session.startedAt !== null &&
        f.session.startedAt < graph.run.startedAt
      ) {
        excludedCwdSids.add(f.session.sessionId)
        continue
      }
      const nw = normalizeWorktreePath(f.session.cwd)
      if (nw) wsSet.add(nw)
    }
    if (isSessionRunId(runId)) {
      const coordMetaById = buildCoordinatorSessionMetaMap(matchedFiles, deps.siblingRunGraphs, deps.sessionLinks)
      for (const [sid, coordMeta] of coordMetaById.entries()) {
        const existing = metaBySid.get(sid)
        if (!existing || !(existing.source === 'meta_comment' && existing.role)) {
          metaBySid.set(sid, existing ? { ...existing, ...coordMeta } : coordMeta)
        }
      }
    }

    // I-04: Request-level allocation across overlapping/sibling Runs sharing any session (e.g. Coordinator across waves)
    let retroFiles = matchedFiles
    let allocationSummary = undefined
    if (!isSessionRunId(runId) && matchedFiles.length > 0) {
      const collectGraphSessionIds = (
        g: RunGraphResponse,
        externalWorkerSids?: ReadonlySet<string>
      ): Set<string> => {
        const sids = new Set<string>()
        let ownDispatches: Set<string> | null = null
        if (externalWorkerSids && externalWorkerSids.size > 0) {
          ownDispatches = new Set<string>()
          const walkOwn = (n: TreeNodeDto) => {
            if (n.kind === 'dispatch' && n.sessionId) ownDispatches!.add(n.sessionId)
            for (const ch of n.children) walkOwn(ch)
          }
          walkOwn(g.tree)
        }
        const isExtClaimedAgy = (
          sid: string | null | undefined,
          provider: string | null | undefined
        ): boolean =>
          Boolean(
            sid &&
              ownDispatches &&
              provider === 'agy' &&
              externalWorkerSids!.has(sid) &&
              !ownDispatches.has(sid)
          )
        const w = (n: TreeNodeDto) => {
          if (
            n.sessionId &&
            !(n.kind === 'run' && isExtClaimedAgy(n.sessionId, n.provider ?? g.run.provider))
          ) {
            sids.add(n.sessionId)
          }
          for (const ch of n.children) w(ch)
        }
        w(g.tree)
        for (const cl of getGraphCoordinatorLinks(g.run)) {
          if (cl.sessionId && !isExtClaimedAgy(cl.sessionId, cl.provider ?? g.run.provider)) {
            sids.add(cl.sessionId)
          }
        }
        return sids
      }

      const combinedGraphs = new Map<string, RunGraphResponse>()
      if (deps.siblingRunGraphs) {
        for (const [rid, rg] of deps.siblingRunGraphs.entries()) {
          combinedGraphs.set(rid, rg)
        }
      }
      combinedGraphs.set(graph.run.runId, graph)

      let queryNowMs = graph.generatedAt
      if (deps.siblingRunGraphs) {
        for (const [otherId, otherGraph] of deps.siblingRunGraphs.entries()) {
          if (otherId === graph.run.runId || isSessionRunId(otherId)) continue
          if (isGraphActiveRun(otherGraph) && otherGraph.generatedAt > queryNowMs) {
            queryNowMs = otherGraph.generatedAt
          }
        }
      }

      const targetWindowEnd = resolveAllocWindowEnd(graph, queryNowMs)
      const targetWindow: RunAllocationWindow = {
        runId: graph.run.runId,
        startedAt: graph.run.startedAt,
        endedAt: targetWindowEnd,
        sessionIds: matchedSids,
      }
      const allocWindows: RunAllocationWindow[] = [targetWindow]
      if (deps.siblingRunGraphs) {
        for (const [otherId, otherGraph] of deps.siblingRunGraphs.entries()) {
          if (otherId === graph.run.runId || isSessionRunId(otherId)) continue
          const otherExternalWorkerSids = collectExactWorkerSessionIdsFromGraphs(combinedGraphs, otherId)
          const otherSids = collectGraphSessionIds(otherGraph, otherExternalWorkerSids)
          let overlapsSession = false
          for (const sid of matchedSids) {
            if (otherSids.has(sid)) {
              overlapsSession = true
              break
            }
          }
          if (!overlapsSession) continue
          allocWindows.push({
            runId: otherId,
            startedAt: otherGraph.run.startedAt,
            endedAt: resolveAllocWindowEnd(otherGraph, queryNowMs),
            sessionIds: otherSids,
          })
        }
      }

      const hasMultiRunShare = allocWindows.length > 1
      const hasOutOfWindowReqs =
        graph.run.startedAt !== null &&
        targetWindowEnd !== null &&
        matchedFiles.some((f) =>
          f.requests.some(
            (r) =>
              r.timestamp < graph.run.startedAt! ||
              r.timestamp > targetWindowEnd
          )
        )

      if (hasMultiRunShare || hasOutOfWindowReqs) {
        const allocResult = allocateRequestsAcrossRuns({
          files: matchedFiles,
          runs: allocWindows,
          pricing,
        })
        retroFiles = buildAllocatedFilesForRun(matchedFiles, allocResult, graph.run.runId)
        allocationSummary = buildRetroAllocationSummary(
          allocResult,
          graph.run.runId,
          Math.max(0, allocWindows.length - 1),
          locale
        )
      }
    }

    const baseWsPaths = [...wsSet]
    const endTs = graph.run.endedAt
    const resolvedWs = await resolveBoundedWorkspacePaths({
      baseWorkspacePaths: baseWsPaths,
      explicitExtraRepoPaths: extraRepos,
      maxBasePaths: 6,
    })
    const hasAdditionalRepos = resolvedWs.hasAdditionalRepos
    const wsPaths = resolvedWs.workspacePaths
    const codeOutput = await worktreeSpace.measureWindowChanges(wsPaths, {
      sinceMs: graph.run.startedAt,
      untilMs: endTs,
      includeUncommitted: endTs === null || nowMs - endTs <= 86_400_000,
      attributionHint: !hasAdditionalRepos && wsPaths.length === 1 && !isSessionRunId(runId) ? 'exact_worktree' : 'worktree_window',
      ...(hasAdditionalRepos ? { maxPaths: wsPaths.length } : {}),
      force: Boolean(q.force),
    })
    const contextAnalyses = await deps.sampleContexts(retroFiles, maxCtxSamples)
    const runCoverage = buildSingleRunCoverage(graph, { maxNotes: 4 })
    const reportFiles =
      excludedCwdSids.size > 0
        ? retroFiles.map((f) => {
            if (!excludedCwdSids.has(f.session.sessionId)) return f
            const authoritativeWs = nodeWorkspaceBySid.get(f.session.sessionId) ?? null
            if (f.session.cwd === authoritativeWs) return f
            return { ...f, session: { ...f.session, cwd: authoritativeWs } }
          })
        : retroFiles
    return buildRetroReport({
      subjectType: 'run',
      subjectId: graph.run.runId,
      subjectLabel: graph.run.objective || graph.run.runId,
      subjectSubtitle: isSessionRunId(runId)
        ? (locale === 'zh' ? '独立会话子代理树' : 'Standalone session tree')
        : null,
      workspacePaths: wsPaths,
      startedAt: graph.run.startedAt,
      endedAt: graph.run.endedAt,
      files: reportFiles,
      graph,
      linkUnit: 'dispatch',
      linkCoverage: runCoverage,
      allocation: allocationSummary,
      coordinatorLink: graph.run.coordinatorLink,
      coordinatorLinks: graph.run.coordinatorLinks,
      sessionMetaById: metaBySid,
      sessionLiveStatuses,
      pricing,
      codeOutput,
      contextAnalyses,
      warnings: graph.warnings,
      locale,
      detail,
      includeMarkdown: q.includeMarkdown,
      includeAgentPrompt: q.includeAgentPrompt,
      nowMs,
    })
  }

  if (subjectType === 'session') {
    const sessionId = q.sessionId?.trim()
    if (!sessionId) {
      throw makeError('sessionId is required for subjectType="session"', 'invalid_params')
    }
    const matchedFiles = collectDescendantSessionFiles(sessionId, allFiles)
    if (matchedFiles.length === 0) {
      throw makeError(`Session not found: ${sessionId}`, 'not_found')
    }
    const rootFile = matchedFiles[0]
    const sessionGraph = buildSessionSubagentGraph(
      sessionId,
      allFiles,
      trackerSnapshot,
      'all',
      nowMs,
      { pricing }
    )
    const wsSet = new Set<string>()
    let minStart: number | null = null
    let maxEnd: number | null = null
    for (const f of matchedFiles) {
      const nw = normalizeWorktreePath(f.session.cwd)
      if (nw) wsSet.add(nw)
      if (f.session.startedAt !== null && (minStart === null || f.session.startedAt < minStart)) {
        minStart = f.session.startedAt
      }
      if (f.session.endedAt !== null && (maxEnd === null || f.session.endedAt > maxEnd)) {
        maxEnd = f.session.endedAt
      }
    }
    const baseWsPaths = [...wsSet]
    const resolvedWs = await resolveBoundedWorkspacePaths({
      baseWorkspacePaths: baseWsPaths,
      explicitExtraRepoPaths: extraRepos,
      maxBasePaths: 6,
    })
    const hasAdditionalRepos = resolvedWs.hasAdditionalRepos
    const wsPaths = resolvedWs.workspacePaths
    const codeOutput = await worktreeSpace.measureWindowChanges(wsPaths, {
      sinceMs: minStart,
      untilMs: maxEnd,
      includeUncommitted: maxEnd === null || nowMs - maxEnd <= 86_400_000,
      attributionHint: 'worktree_window',
      ...(hasAdditionalRepos ? { maxPaths: wsPaths.length } : {}),
      force: Boolean(q.force),
    })
    const contextAnalyses = await deps.sampleContexts(matchedFiles, maxCtxSamples)
    const sessionMetaById = buildCoordinatorSessionMetaMap(
      matchedFiles,
      deps.siblingRunGraphs,
      deps.sessionLinks
    )
    return buildRetroReport({
      subjectType: 'session',
      subjectId: sessionId,
      subjectLabel: rootFile.session.title || `${rootFile.provider.toUpperCase()} · ${sessionId.slice(0, 8)}`,
      subjectSubtitle:
        matchedFiles.length > 1
          ? (locale === 'zh' ? `含 ${matchedFiles.length - 1} 个子代理` : `incl. ${matchedFiles.length - 1} subagent(s)`)
          : rootFile.provider.toUpperCase(),
      workspacePaths: wsPaths,
      startedAt: minStart,
      endedAt: maxEnd,
      files: matchedFiles,
      graph: sessionGraph,
      linkCounts: { exact: matchedFiles.length, inferred: 0, unlinked: 0 },
      sessionMetaById,
      sessionLiveStatuses,
      pricing,
      codeOutput,
      contextAnalyses,
      warnings: [],
      locale,
      detail,
      includeMarkdown: q.includeMarkdown,
      includeAgentPrompt: q.includeAgentPrompt,
      nowMs,
    })
  }

  // subjectType === 'scope'
  const scopeMeta = deps.resolveScopeMeta(q)
  const scopeSel: ScopeSelection = {
    scope: scopeMeta.scope,
    workspacePath: scopeMeta.selectedWorkspacePath ?? deps.defaultWorkspacePath,
    childWorktreePaths: scopeMeta.childWorktrees.map((c) => c.path),
    projectRootPaths: scopeMeta.projectRootPaths,
    excludeRootPaths: scopeMeta.excludeRootPaths,
    worktreeFilter: null,
  }
  const effectiveRange: DateRangePreset = q.dateRange ?? '7d'
  const win = resolveDateRangeWindow(
    {
      dateRange: effectiveRange,
      historyDays: Math.max(deps.defaultHistoryDays, deps.indexedDays),
      tzOffsetMin: q.tzOffsetMin,
    },
    nowMs
  )
  const winEnd = win.untilMs ?? win.effectiveUntilMs
  const agentSet = Array.isArray(q.agents) && q.agents.length > 0 ? new Set(q.agents) : null
  const confSet = validConfs.length > 0 ? new Set(validConfs) : null

  const filteredFiles: ParsedSessionFile[] = []
  let exactCount = 0
  let inferredCount = 0
  let unlinkedCount = 0
  const wsSet = new Set<string>()
  for (const f of allFiles) {
    if (agentSet && !agentSet.has(f.provider)) continue
    if (!matchesScopeSelection(normalizeWorktreePath(f.session.cwd), scopeSel)) continue
    const conf: LinkConfidence = deps.sessionLinks.get(f.session.sessionId)?.confidence ?? 'unlinked'
    if (confSet && !confSet.has(conf)) continue
    const reqsInWin = f.requests.filter(
      (r) => r.timestamp >= win.sinceMs && (win.untilMs === null || r.timestamp < win.untilMs)
    )
    if (reqsInWin.length === 0) continue
    filteredFiles.push(reqsInWin.length === f.requests.length ? f : { ...f, requests: reqsInWin })
    if (conf === 'exact') exactCount++
    else if (conf === 'inferred') inferredCount++
    else unlinkedCount++
    const nw = normalizeWorktreePath(f.session.cwd)
    if (nw) wsSet.add(nw)
  }

  const baseWsPaths =
    scopeMeta.scope === 'workspace' && scopeSel.workspacePath
      ? [scopeSel.workspacePath]
      : scopeMeta.scope === 'project' && scopeMeta.projectRootPaths.length > 0
        ? scopeMeta.projectRootPaths.slice(0, 6)
        : [...wsSet].slice(0, 6)
  const resolvedWs = await resolveBoundedWorkspacePaths({
    baseWorkspacePaths: baseWsPaths,
    explicitExtraRepoPaths: extraRepos,
    maxBasePaths: 6,
  })
  const hasAdditionalRepos = resolvedWs.hasAdditionalRepos
  const wsPaths = resolvedWs.workspacePaths
  const codeOutput = await worktreeSpace.measureWindowChanges(wsPaths, {
    sinceMs: win.sinceMs,
    untilMs: win.untilMs,
    includeUncommitted: nowMs - winEnd <= 86_400_000,
    attributionHint: !hasAdditionalRepos && scopeMeta.scope === 'workspace' && wsPaths.length === 1 ? 'exact_worktree' : 'worktree_window',
    ...(hasAdditionalRepos ? { maxPaths: wsPaths.length } : {}),
    force: Boolean(q.force),
  })
  const contextAnalyses = await deps.sampleContexts(filteredFiles, maxCtxSamples)
  const scopeLabel =
    scopeMeta.scope === 'workspace'
      ? (scopeSel.workspacePath
          ? deps.shortWorkspaceLabel(scopeSel.workspacePath)
          : (locale === 'zh' ? '当前工作区' : 'Workspace'))
      : scopeMeta.scope === 'project'
        ? (scopeMeta.selectedProjectId ?? (locale === 'zh' ? '当前项目' : 'Project'))
        : (locale === 'zh' ? '全部工作区' : 'All Workspaces')

  const scopeWarnings: string[] = []
  if (deps.linkCoverage?.orcaSourceStatus === 'unavailable') {
    scopeWarnings.push(
      locale === 'zh'
        ? 'Orca 编排数据源暂不可用，会话-Run 关联覆盖不足（无法区分未关联与独立会话）。'
        : 'Orca orchestration source was unavailable; session-to-run link coverage is incomplete.'
    )
  } else if (deps.linkCoverage?.orcaSourceStatus === 'partial') {
    scopeWarnings.push(
      locale === 'zh'
        ? 'Orca 编排数据仅部分加载，部分会话关联状态可能不完整。'
        : 'Orca orchestration source was partially available; some session links may be incomplete.'
    )
  }

  const sessionMetaById = buildCoordinatorSessionMetaMap(
    filteredFiles,
    deps.siblingRunGraphs,
    deps.sessionLinks
  )

  return buildRetroReport({
    subjectType: 'scope',
    subjectId: `${scopeMeta.scope}:${scopeMeta.selectedProjectId ?? scopeSel.workspacePath ?? 'all'}:${effectiveRange}`,
    subjectLabel: `${scopeLabel} · ${effectiveRange}`,
    subjectSubtitle: locale === 'zh' ? '周期聚合复盘' : 'Window Retrospective',
    scope: scopeMeta.scope,
    dateRange: effectiveRange,
    workspacePaths: wsPaths,
    startedAt: win.sinceMs,
    endedAt: winEnd,
    files: filteredFiles,
    linkCounts: { exact: exactCount, inferred: inferredCount, unlinked: unlinkedCount },
    linkUnit: 'session',
    linkCoverage: deps.linkCoverage,
    sessionMetaById,
    sessionLiveStatuses,
    pricing,
    codeOutput,
    contextAnalyses,
    warnings: scopeWarnings,
    locale,
    detail,
    includeMarkdown: q.includeMarkdown,
    includeAgentPrompt: q.includeAgentPrompt,
    nowMs,
  })
}
