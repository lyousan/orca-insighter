/**
 * Shared runtime session-link resolution & Run detail projector used identically
 * by CLI/MCP (`InsighterService`) and Panel Worker (`createWorkerRuntime`).
 *
 * Caching is strictly an acceleration layer keyed by file/binding fingerprint + TTL;
 * results are computed deterministically from Orca snapshots + session files + bindings,
 * never depending on which Run was viewed first or in what order.
 */
import { resolveDateRangeWindow } from '../domain/activity'
import { capEventGraphForResponse, summarizeEventGraph } from '../domain/event-graph'
import {
  buildRunSummaries,
  buildSessionLookup,
  buildSessionRunSummaries,
  collectOrcaBoundSessionIds,
  mergeRunSummaries,
} from '../domain/join'
import {
  matchesScopeSelection,
  normalizeWorktreePath,
  type PricingEvalContext,
  type ScopeSelection,
} from '../domain/metrics'
import type { ParsedSessionFile } from '../domain/model'
import { selectTopContextCandidateFiles } from '../domain/retro'
import type { SessionLinkMeta } from '../domain/requests'
import { analyzeSessionContext } from '../domain/session-context'
import { resolveSessionLinks, type ResolvedSessionLinksResult } from '../domain/session-links'
import type {
  DateRangePreset,
  LinkCoverageDto,
  OverviewScope,
  RetroCodeOutputDto,
  RunDetailCompactDispatchDto,
  RunDetailResponse,
  RunGraphResponse,
  RunsListResponse,
  SessionContextBreakdownResponse,
  TreeNodeDto,
} from '../protocol'
import type { OrcaCliCollector, RunSnapshot } from './collectors/orca-cli'
import type { RuntimeBindingsSnapshot } from './store/runtime-tracker'

const DEFAULT_CACHE_TTL_MS = 60_000
const DEFAULT_MAX_RUNS = 50
const SNAPSHOT_CONCURRENCY = 6
const EMPTY_LINKS: ReadonlyMap<string, SessionLinkMeta> = new Map()
const CLI_FAILURE_RE = /(?:run-show|task-list|gate-list|worker-list|dispatch-show|worker-show).*失败|超过上限.*dispatch-show|getRunSnapshot\(/

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return []
  const out = new Array<R>(items.length)
  let idx = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = idx++
      if (i >= items.length) return
      out[i] = await fn(items[i])
    }
  })
  await Promise.all(workers)
  return out
}

function hashStrFnv1a(h: number, s: string): number {
  let hash = h
  for (let i = 0; i < s.length; i++) {
    hash ^= s.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash
}

function fingerprintInputs(
  files: readonly ParsedSessionFile[],
  bindings: RuntimeBindingsSnapshot
): string {
  // Hash structural session identity only (never request counts or mtimes) so appending
  // tokens to active sessions does not bust the 50-run snapshot/graph cache.
  let h = 0x811c9dc5
  for (const f of files) {
    h = hashStrFnv1a(h, f.filePath)
    h = hashStrFnv1a(h, f.session.sessionId)
    h = hashStrFnv1a(h, f.session.orcaSessionId ?? '')
    h = hashStrFnv1a(h, f.session.coordinatedRunIds?.join(',') ?? '')
    h = hashStrFnv1a(h, f.session.parentSessionId ?? '')
    h = hashStrFnv1a(h, f.session.cwd ?? '')
  }
  return `${files.length}:${(h >>> 0).toString(36)}:${bindings.dispatchToSession.size}:${bindings.terminalToSession.size}:${bindings.paneToSession.size}`
}

export function classifyOrcaSourceStatus(
  warnings: readonly string[],
  hasRunData = true
): LinkCoverageDto['orcaSourceStatus'] {
  if (!hasRunData && warnings.length > 0) return 'unavailable'
  if (warnings.some((w) => CLI_FAILURE_RE.test(w))) return 'partial'
  return 'available'
}

export function buildSingleRunCoverage(
  graph: RunGraphResponse,
  opts?: {
    liveBindingsIncluded?: boolean
    orcaSourceStatus?: LinkCoverageDto['orcaSourceStatus']
    maxNotes?: number
  }
): LinkCoverageDto {
  let liveOnlyCount = 0
  const walk = (node: TreeNodeDto) => {
    if (node.kind === 'dispatch' && node.linkSource === 'hook_prompt') liveOnlyCount++
    for (const ch of node.children) walk(ch)
  }
  walk(graph.tree)
  const hasRunData =
    graph.summary.taskCount > 0 ||
    graph.summary.dispatchCount > 0 ||
    Boolean(
      graph.run.coordinatorLink?.sessionId ||
        graph.run.coordinatorLinks?.some((c) => Boolean(c.sessionId)) ||
        graph.tree.sessionId
    )
  return {
    unit: 'dispatch',
    checkedScope: 'single_run',
    orcaSourceStatus: opts?.orcaSourceStatus ?? classifyOrcaSourceStatus(graph.warnings, hasRunData),
    liveBindingsIncluded: opts?.liveBindingsIncluded ?? liveOnlyCount > 0,
    liveOnlyCount,
    runsChecked: 1,
    stateCounts: {
      linkedExact: graph.summary.exactCount,
      linkedInferred: graph.summary.inferredCount,
      checkedUnmatched: graph.summary.unlinkedCount,
      failedPreflight: graph.summary.failedPreflightCount ?? 0,
      standaloneSession: 0,
      unresolvedSourceUnavailable: 0,
      notResolved: 0,
    },
    notes: graph.warnings.slice(0, opts?.maxNotes ?? 6),
  }
}

export async function sampleTopSessionContexts(
  files: readonly ParsedSessionFile[],
  maxCount: number,
  cache: Map<string, SessionContextBreakdownResponse>,
  maxCacheSize = 20
): Promise<SessionContextBreakdownResponse[]> {
  const out: SessionContextBreakdownResponse[] = []
  for (const file of selectTopContextCandidateFiles(files, maxCount)) {
    const cacheKey = `${file.filePath}|${file.mtimeMs}|${file.size}`
    const cached = cache.get(cacheKey)
    if (cached) {
      cache.delete(cacheKey)
      cache.set(cacheKey, cached)
      out.push(cached)
      continue
    }
    try {
      const res = await analyzeSessionContext(file)
      cache.set(cacheKey, res)
      while (cache.size > maxCacheSize) {
        const oldest = cache.keys().next().value
        if (oldest === undefined) break
        cache.delete(oldest)
      }
      out.push(res)
    } catch {
      // Skip missing/rotated files gracefully
    }
  }
  return out
}

export async function buildFilteredRunsList(opts: {
  cli: OrcaCliCollector
  files: readonly ParsedSessionFile[]
  bindings: RuntimeBindingsSnapshot
  sessionLinks: ReadonlyMap<string, SessionLinkMeta>
  lineageRunWorkspaces: ReadonlyMap<string, readonly string[]>
  resolvedGraphs?: ReadonlyMap<string, RunGraphResponse>
  scope: OverviewScope
  selectedWorkspacePath: string | null
  childWorktreePaths: readonly string[]
  projectRootPaths: readonly string[]
  excludeRootPaths?: readonly string[]
  activeWorkspacePath: string | null
  activeWorkspaceName: string | null
  dateRange?: DateRangePreset
  historyDays: number
  tzOffsetMin?: number
  limit?: number
  force?: boolean
}): Promise<RunsListResponse> {
  const rawLimit = Math.max(1, Math.min(50, Math.round(opts.limit ?? 30)))
  const fetchLimit = opts.scope !== 'all' ? Math.max(rawLimit, 50) : rawLimit
  const force = Boolean(opts.force)
  const [runsRes, workersRes] = await Promise.all([
    opts.cli.listRuns(fetchLimit, force),
    opts.cli.listAllWorkers(force),
  ])
  const sharedLookup = buildSessionLookup(opts.files)
  const orcaRuns = buildRunSummaries(
    runsRes.runs,
    workersRes.workers,
    opts.files,
    opts.bindings,
    opts.lineageRunWorkspaces,
    opts.resolvedGraphs
  )
  const runIds = new Set(runsRes.runs.filter((r) => r.id && r.id !== 'run_unbound').map((r) => r.id))
  const orcaBound = collectOrcaBoundSessionIds(workersRes.workers, opts.bindings, opts.sessionLinks, {
    lookup: sharedLookup,
    runIds,
  })
  const sessionRuns = buildSessionRunSummaries(opts.files, { excludeSessionIds: orcaBound })
  const allRuns = mergeRunSummaries(orcaRuns, sessionRuns)
  const scopeSel: ScopeSelection = {
    scope: opts.scope,
    workspacePath: opts.selectedWorkspacePath,
    childWorktreePaths: opts.childWorktreePaths,
    projectRootPaths: opts.projectRootPaths,
    excludeRootPaths: opts.excludeRootPaths,
    worktreeFilter: null,
  }
  const win = opts.dateRange
    ? resolveDateRangeWindow({
        dateRange: opts.dateRange,
        historyDays: opts.historyDays,
        tzOffsetMin: opts.tzOffsetMin,
      })
    : null
  const filteredRuns = allRuns.filter((r) => {
    if (opts.scope !== 'all') {
      const hitWs = r.workspacePaths.some((wp) => matchesScopeSelection(normalizeWorktreePath(wp), scopeSel))
      if (!hitWs) return false
    }
    if (win && win.range !== 'all') {
      const rStart = r.startedAt ?? r.endedAt
      const rEnd = r.endedAt ?? r.startedAt
      if (rEnd !== null && rEnd < win.sinceMs) return false
      if (win.untilMs !== null && rStart !== null && rStart >= win.untilMs) return false
    }
    return true
  })
  return {
    generatedAt: Date.now(),
    scope: opts.scope,
    activeWorkspacePath: opts.activeWorkspacePath,
    activeWorkspaceName: opts.activeWorkspaceName,
    totalRunsCount: allRuns.length,
    runs: filteredRuns.slice(0, rawLimit),
    totalWorkers: workersRes.workers.length,
    warnings: [...runsRes.warnings, ...workersRes.warnings],
  }
}

function countTotalRequests(files: readonly ParsedSessionFile[]): number {
  let total = 0
  for (const f of files) total += f.requests.length
  return total
}

function hasAnyActiveRun(graphs: ReadonlyMap<string, RunGraphResponse>): boolean {
  for (const g of graphs.values()) {
    if (g.run.startedAt !== null && (g.run.isActive ?? g.run.endedAt === null)) {
      return true
    }
  }
  return false
}

export class RuntimeLinkResolver {
  private readonly cli: OrcaCliCollector
  private readonly ttlMs: number
  private cached: {
    at: number
    resultNowMs: number
    key: string
    snapshots: RunSnapshot[]
    orcaSourceStatus: LinkCoverageDto['orcaSourceStatus']
    checkedScope: LinkCoverageDto['checkedScope']
    warnings: string[]
    hasActiveRun: boolean
    fileRequestTotal: number
    result: ResolvedSessionLinksResult
  } | null = null
  private inFlight: { key: string; promise: Promise<ResolvedSessionLinksResult> } | null = null
  public revision = 0

  constructor(cli: OrcaCliCollector, ttlMs = DEFAULT_CACHE_TTL_MS) {
    this.cli = cli
    this.ttlMs = ttlMs
  }

  invalidate(): void {
    this.cached = null
  }

  hasCachedResult(): boolean {
    return this.cached !== null
  }

  hasFreshCache(
    files: readonly ParsedSessionFile[],
    bindings: RuntimeBindingsSnapshot,
    nowMs = Date.now(),
    maxRuns = DEFAULT_MAX_RUNS
  ): boolean {
    if (!this.cached) return false
    const key = `${fingerprintInputs(files, bindings)}:${maxRuns}`
    return this.cached.key === key && nowMs - this.cached.at < this.ttlMs
  }

  getCachedLinks(): ReadonlyMap<string, SessionLinkMeta> {
    return this.cached?.result.links ?? EMPTY_LINKS
  }

  getCachedGraphs(): ReadonlyMap<string, RunGraphResponse> | undefined {
    return this.cached?.result.graphsByRunId
  }

  private refreshActiveCacheInMemory(opts: {
    files: readonly ParsedSessionFile[]
    bindings: RuntimeBindingsSnapshot
    pricing?: PricingEvalContext
    nowMs: number
    fileRequestTotal: number
  }): ResolvedSessionLinksResult {
    const entry = this.cached!
    if (
      !entry.hasActiveRun ||
      (opts.nowMs <= entry.resultNowMs && opts.fileRequestTotal === entry.fileRequestTotal)
    ) {
      return entry.result
    }
    const refreshed = resolveSessionLinks({
      snapshots: entry.snapshots,
      files: opts.files,
      bindings: opts.bindings,
      pricing: opts.pricing,
      orcaSourceStatus: entry.orcaSourceStatus,
      checkedScope: entry.checkedScope,
      warnings: entry.warnings,
      nowMs: opts.nowMs,
    })
    entry.result = refreshed
    entry.resultNowMs = opts.nowMs
    entry.fileRequestTotal = opts.fileRequestTotal
    entry.hasActiveRun = hasAnyActiveRun(refreshed.graphsByRunId)
    this.revision++
    return refreshed
  }

  async resolve(opts: {
    files: readonly ParsedSessionFile[]
    bindings: RuntimeBindingsSnapshot
    pricing?: PricingEvalContext
    force?: boolean
    nowMs?: number
    maxRuns?: number
    knownSnapshot?: RunSnapshot
  }): Promise<ResolvedSessionLinksResult> {
    const nowMs = opts.nowMs ?? Date.now()
    const maxRuns = opts.maxRuns ?? DEFAULT_MAX_RUNS
    const key = `${fingerprintInputs(opts.files, opts.bindings)}:${maxRuns}`
    const fileRequestTotal = countTotalRequests(opts.files)

    if (!opts.force && this.cached && this.cached.key === key && nowMs - this.cached.at < this.ttlMs) {
      if (!this.cached.hasActiveRun) {
        return this.cached.result
      }
      return this.refreshActiveCacheInMemory({
        files: opts.files,
        bindings: opts.bindings,
        pricing: opts.pricing,
        nowMs,
        fileRequestTotal,
      })
    }
    if (!opts.force && this.inFlight && this.inFlight.key === key) {
      const resolved = await this.inFlight.promise
      if (this.cached && this.cached.key === key && this.cached.hasActiveRun) {
        return this.refreshActiveCacheInMemory({
          files: opts.files,
          bindings: opts.bindings,
          pricing: opts.pricing,
          nowMs,
          fileRequestTotal,
        })
      }
      return resolved
    }

    const promise = (async (): Promise<ResolvedSessionLinksResult> => {
      const runsRes = await this.cli.listRuns(maxRuns, Boolean(opts.force))
      const validRuns = runsRes.runs.filter((r) => r.id && r.id !== 'run_unbound')

      if (validRuns.length === 0 && runsRes.warnings.length > 0) {
        const result = resolveSessionLinks({
          snapshots: [],
          files: opts.files,
          bindings: opts.bindings,
          orcaSourceStatus: 'unavailable',
          checkedScope: 'none',
          warnings: runsRes.warnings,
          nowMs,
        })
        this.cached = {
          at: opts.nowMs ?? Date.now(),
          resultNowMs: nowMs,
          key,
          snapshots: [],
          orcaSourceStatus: 'unavailable',
          checkedScope: 'none',
          warnings: [...runsRes.warnings],
          hasActiveRun: false,
          fileRequestTotal,
          result,
        }
        this.revision++
        return result
      }

      const snapshots: RunSnapshot[] = []
      const warnings = [...runsRes.warnings]
      let partialFailures = runsRes.warnings.length > 0

      const fetched = await mapBounded(validRuns, SNAPSHOT_CONCURRENCY, async (r) => {
        if (opts.knownSnapshot?.run.id === r.id) return opts.knownSnapshot
        try {
          return await this.cli.getRunSnapshot(r.id, Boolean(opts.force), {
            expectedUpdatedAt: r.updated_at,
          })
        } catch (err) {
          partialFailures = true
          warnings.push(`getRunSnapshot(${r.id}) 失败: ${err instanceof Error ? err.message : String(err)}`)
          return null
        }
      })

      for (const snap of fetched) {
        if (!snap) continue
        snapshots.push(snap)
        if (classifyOrcaSourceStatus(snap.warnings, true) === 'partial') {
          partialFailures = true
        }
      }

      const orcaSourceStatus = partialFailures ? 'partial' : 'available'
      const checkedScope: LinkCoverageDto['checkedScope'] =
        validRuns.length >= maxRuns ? 'scoped_runs' : 'all_runs'

      const result = resolveSessionLinks({
        snapshots,
        files: opts.files,
        bindings: opts.bindings,
        pricing: opts.pricing,
        orcaSourceStatus,
        checkedScope,
        warnings,
        nowMs,
      })
      this.cached = {
        at: opts.nowMs ?? Date.now(),
        resultNowMs: nowMs,
        key,
        snapshots,
        orcaSourceStatus,
        checkedScope,
        warnings,
        hasActiveRun: hasAnyActiveRun(result.graphsByRunId),
        fileRequestTotal,
        result,
      }
      this.revision++
      return result
    })()

    this.inFlight = { key, promise }
    try {
      return await promise
    } finally {
      if (this.inFlight?.promise === promise) {
        this.inFlight = null
      }
    }
  }
}

export function buildRunDetailResponse(
  graph: RunGraphResponse,
  opts?: {
    detail?: 'compact' | 'full'
    includeDispatches?: boolean
    includeGates?: boolean
    includeTree?: boolean
    includeTimeline?: boolean
    includeEventGraph?: boolean
    liveBindingsIncluded?: boolean
    orcaSourceStatus?: 'available' | 'partial' | 'unavailable'
    codeOutput?: RetroCodeOutputDto
  }
): RunDetailResponse {
  const detail = opts?.detail === 'full' ? 'full' : 'compact'
  const includeDispatches = opts?.includeDispatches ?? true
  const includeGates = opts?.includeGates ?? true
  const includeTree = opts?.includeTree ?? detail === 'full'
  const includeTimeline = opts?.includeTimeline ?? detail === 'full'
  const includeEventGraph = opts?.includeEventGraph ?? detail === 'full'

  const dispatches: RunDetailCompactDispatchDto[] = []
  const walk = (node: TreeNodeDto, parentTaskId: string | null, parentTaskTitle: string) => {
    const curTaskId = node.kind === 'task' ? node.id.replace(/^task:/, '') : parentTaskId
    const curTaskTitle = node.kind === 'task' ? node.title : parentTaskTitle
    if (node.kind === 'dispatch') {
      dispatches.push({
        nodeId: node.id,
        dispatchId: node.id.replace(/^disp:/, ''),
        taskId: curTaskId,
        taskTitle: curTaskTitle,
        provider: node.provider ?? null,
        model: node.model ?? null,
        status: node.status,
        ...(node.failedPreflight ? { failedPreflight: true } : {}),
        ...(node.failureSummary ? { failureSummary: node.failureSummary } : {}),
        liveState: node.liveState ?? null,
        sessionId: node.sessionId,
        confidence: node.confidence,
        linkSource: node.linkSource,
        isFollowUp: node.isFollowUp,
        isRetry: node.isRetry,
        followUpOf: node.followUpOf,
        retryOf: node.retryOf,
        chainDepth: typeof node.chainDepth === 'number' ? node.chainDepth : node.reworkCount,
        tokens: node.tokens,
        requestCount: node.requestCount,
        wallMs: node.wallMs,
        activeMs: node.activeMs,
        waitMs: node.waitMs,
        startedAt: node.startedAt,
        endedAt: node.endedAt,
        waitingOnHuman: node.waitingOnHuman,
        currentContextUsed: node.currentContextUsed ?? null,
        peakContextUsed: node.peakContextUsed ?? null,
        contextWindow: node.contextWindow ?? null,
        usedPct: node.usedPct ?? null,
        compactionCount: node.compactionCount ?? null,
        consecutiveToolErrorMax: node.consecutiveToolErrorMax ?? null,
        ...(node.meta ? { meta: node.meta } : {}),
        ...(node.linkEvidence ? { linkEvidence: node.linkEvidence } : {}),
        ...(node.usageAttribution ? { usageAttribution: node.usageAttribution } : {}),
      })
    }
    for (const ch of node.children) walk(ch, curTaskId, curTaskTitle)
  }
  walk(graph.tree, null, graph.run.objective)

  const coverage = buildSingleRunCoverage(graph, {
    liveBindingsIncluded: opts?.liveBindingsIncluded,
    orcaSourceStatus: opts?.orcaSourceStatus,
    maxNotes: 6,
  })

  const out: RunDetailResponse = {
    generatedAt: graph.generatedAt,
    sampledAt: graph.generatedAt,
    detail,
    run: graph.run,
    summary: graph.summary,
    coverage,
    warnings: graph.warnings,
  }
  if (includeDispatches) out.dispatches = dispatches
  if (includeGates) out.gates = graph.gates
  if (graph.liveSummary) out.liveSummary = graph.liveSummary
  if (graph.flowEvents && graph.flowEvents.length > 0) {
    out.recentFlowEvents = graph.flowEvents.slice(-(detail === 'full' ? 40 : 10))
  }
  if (opts?.codeOutput) out.codeOutput = opts.codeOutput
  if (includeTree) out.tree = graph.tree
  if (includeTimeline) out.timeline = graph.timeline
  if (includeTree) out.edges = graph.edges
  if (graph.eventGraph) {
    let eg = graph.eventGraph
    if (includeEventGraph) {
      eg = capEventGraphForResponse(out, eg)
      out.eventGraph = eg
    }
    out.eventGraphSummary = summarizeEventGraph(eg)
  }
  return out
}
