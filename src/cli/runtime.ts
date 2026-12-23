/**
 * Standalone read-only Orca Insighter query service shared by the MCP server and CLI.
 * Reuses the exact domain engines and collectors used by the trusted worker.
 */
import { buildRunGraph, buildRunSummaries } from '../domain/join'
import { computeOverview, matchesWorkspaceScope, normalizeWorktreePath } from '../domain/metrics'
import type { AgentProvider, LinkConfidence, PresetMeta } from '../domain/model'
import { queryRequests, querySessions, type SessionLinkMeta } from '../domain/requests'
import { analyzeSessionContext } from '../domain/session-context'
import type {
  GateDto,
  OverviewQuery,
  OverviewResponse,
  PresetId,
  PresetMode,
  RequestsPageResponse,
  RequestsQuery,
  RunGraphResponse,
  RunsListResponse,
  SessionContextBreakdownResponse,
  SessionsListResponse,
  SessionsQuery,
  StatusResponse,
  TreeNodeDto,
  WaveRetrospectiveDto,
  WorktreeSpaceResponse,
} from '../protocol'
import { OrcaCliCollector, type RawWorktreeInfo } from '../worker/collectors/orca-cli'
import { getAgySqliteMode, probeAgySqliteMode } from '../worker/collectors/parsers/agy'
import { WorktreeSpaceCollector } from '../worker/collectors/worktree-space'
import { bodapiPreset } from '../worker/presets/bodapi'
import { defaultPreset } from '../worker/presets/default'
import { IndexStore, type IndexRoots } from '../worker/store/index-store'
import { RuntimeTracker } from '../worker/store/runtime-tracker'

const VERSION = '0.1.0'
const DEFAULT_HISTORY_DAYS = 14
const DEFAULT_REFRESH_TTL_MS = 15_000
const MAX_CTX_CACHE = 20

export interface InsighterServiceOptions {
  roots?: IndexRoots
  cli?: OrcaCliCollector
  worktreeSpace?: WorktreeSpaceCollector
  defaultWorkspacePath?: string | null
  defaultHistoryDays?: number
  refreshTtlMs?: number
}

export interface CompactRunRetroResponse {
  generatedAt: number
  presetId: PresetId
  run: RunGraphResponse['run']
  summary: RunGraphResponse['summary']
  retrospective: WaveRetrospectiveDto | null
  gates: GateDto[]
  warnings: string[]
}

function shortPathName(p: string): string {
  const parts = p.split('/').filter(Boolean)
  if (parts.length <= 2) return p
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`
}

function pathFromWorktreeId(rawId: string | null | undefined): string | null {
  if (!rawId) return null
  const idx = rawId.indexOf('::')
  if (idx < 0) return null
  const tail = rawId.slice(idx + 2)
  return tail.startsWith('/') ? normalizeWorktreePath(tail) : null
}

export class InsighterService {
  private readonly store: IndexStore
  private readonly cli: OrcaCliCollector
  private readonly worktreeSpace: WorktreeSpaceCollector
  private readonly tracker = new RuntimeTracker()
  private readonly defaultWorkspacePath: string | null
  private readonly defaultHistoryDays: number
  private readonly refreshTtlMs: number
  private readonly sessionLinks = new Map<string, SessionLinkMeta>()
  private readonly sessionCtxCache = new Map<string, SessionContextBreakdownResponse>()
  private readonly workspaceLabels = new Map<string, string>()
  private readonly worktreeChildrenByPath = new Map<string, Array<{ path: string; label: string }>>()
  private readonly lineageRunWorkspaces = new Map<string, string[]>()
  private worktreeHierarchyLoadedAt = 0
  private lastHistoryDays = DEFAULT_HISTORY_DAYS

  constructor(options?: InsighterServiceOptions) {
    this.store = new IndexStore(options?.roots)
    this.cli = options?.cli ?? new OrcaCliCollector()
    this.worktreeSpace = options?.worktreeSpace ?? new WorktreeSpaceCollector()
    this.defaultWorkspacePath =
      options && 'defaultWorkspacePath' in options
        ? normalizeWorktreePath(options.defaultWorkspacePath)
        : normalizeWorktreePath(process.cwd())
    this.defaultHistoryDays = Math.max(
      1,
      Math.min(365, Math.round(options?.defaultHistoryDays ?? DEFAULT_HISTORY_DAYS))
    )
    this.lastHistoryDays = this.defaultHistoryDays
    this.refreshTtlMs = Math.max(0, options?.refreshTtlMs ?? DEFAULT_REFRESH_TTL_MS)
  }

  private resolveWorkspacePath(explicit?: string | null): string | null {
    if (explicit !== undefined) {
      return explicit ? normalizeWorktreePath(explicit) : null
    }
    return this.defaultWorkspacePath
  }

  private resolveDays(days?: number): number {
    if (typeof days === 'number' && Number.isFinite(days)) {
      return Math.max(1, Math.min(365, Math.round(days)))
    }
    return this.defaultHistoryDays
  }

  private getChildWorktrees(wsPath: string | null): Array<{ path: string; label: string }> {
    if (!wsPath) return []
    return this.worktreeChildrenByPath.get(wsPath) ?? []
  }

  private rebuildWorktreeHierarchy(worktrees: readonly RawWorktreeInfo[]): void {
    this.worktreeChildrenByPath.clear()
    this.lineageRunWorkspaces.clear()
    const byId = new Map<string, RawWorktreeInfo>()
    const adj = new Map<string, Set<string>>()

    const addEdge = (parentId: string, childId: string): void => {
      if (!parentId || !childId || parentId === childId) return
      let set = adj.get(parentId)
      if (!set) {
        set = new Set<string>()
        adj.set(parentId, set)
      }
      set.add(childId)
    }

    const addLineagePath = (runId: string, p: string | null): void => {
      if (!runId || !p) return
      let arr = this.lineageRunWorkspaces.get(runId)
      if (!arr) {
        arr = []
        this.lineageRunWorkspaces.set(runId, arr)
      }
      if (!arr.includes(p)) arr.push(p)
    }

    for (const wt of worktrees) {
      byId.set(wt.id, wt)
      const norm = normalizeWorktreePath(wt.path)
      if (norm) {
        if (wt.displayName?.trim()) this.workspaceLabels.set(norm, wt.displayName.trim())
        if (wt.lineage?.orchestrationRunId) {
          addLineagePath(wt.lineage.orchestrationRunId, norm)
          addLineagePath(wt.lineage.orchestrationRunId, pathFromWorktreeId(wt.lineage.parentWorktreeId))
        }
      }
      if (wt.parentWorktreeId) addEdge(wt.parentWorktreeId, wt.id)
      if (Array.isArray(wt.childWorktreeIds)) {
        for (const cid of wt.childWorktreeIds) addEdge(wt.id, cid)
      }
    }

    for (const wt of worktrees) {
      const rootPath = normalizeWorktreePath(wt.path)
      if (!rootPath) continue
      const direct = adj.get(wt.id)
      if (!direct || direct.size === 0) continue

      const visited = new Set<string>([wt.id])
      const queue = [...direct]
      const desc: Array<{ path: string; label: string }> = []
      const seenPaths = new Set<string>([rootPath])

      while (queue.length > 0) {
        const nextId = queue.shift()!
        if (visited.has(nextId)) continue
        visited.add(nextId)
        const node = byId.get(nextId)
        if (!node) continue
        const nPath = normalizeWorktreePath(node.path)
        if (nPath && !seenPaths.has(nPath)) {
          seenPaths.add(nPath)
          desc.push({
            path: nPath,
            label: node.displayName?.trim() || shortPathName(nPath),
          })
        }
        const kids = adj.get(nextId)
        if (kids) {
          for (const k of kids) {
            if (!visited.has(k)) queue.push(k)
          }
        }
      }

      if (desc.length > 0) {
        desc.sort((a, b) => a.label.localeCompare(b.label))
        this.worktreeChildrenByPath.set(rootPath, desc)
      }
    }
  }

  private recordSessionLinksFromTree(runId: string, node: TreeNodeDto, parentTaskId: string | null): void {
    const curTaskId = node.kind === 'task' ? node.id.replace(/^task:/, '') : parentTaskId
    if ((node.kind === 'dispatch' || node.kind === 'subagent') && node.sessionId) {
      const dispatchId = node.kind === 'dispatch' ? node.id.replace(/^disp:/, '') : null
      const source = node.linkSource === 'derived' ? 'env_or_meta' : node.linkSource
      this.sessionLinks.set(node.sessionId, {
        dispatchId,
        taskId: curTaskId,
        runId,
        confidence: node.confidence,
        linkSource: source,
      })
      while (this.sessionLinks.size > 1000) {
        const first = this.sessionLinks.keys().next().value
        if (first === undefined) break
        this.sessionLinks.delete(first)
      }
    }
    for (const ch of node.children) this.recordSessionLinksFromTree(runId, ch, curTaskId)
  }

  async ensureIndexed(days?: number, force = false): Promise<void> {
    const targetDays = this.resolveDays(days)
    const now = Date.now()
    const stale =
      this.store.lastScanAt === null ||
      force ||
      targetDays > this.lastHistoryDays ||
      now - this.store.lastScanAt > this.refreshTtlMs
    if (!stale) return
    await probeAgySqliteMode()
    this.lastHistoryDays = Math.max(this.lastHistoryDays, targetDays)
    await this.store.refresh(targetDays, { force })
  }

  async ensureWorktreeHierarchy(force = false): Promise<void> {
    const now = Date.now()
    if (!force && this.worktreeHierarchyLoadedAt > 0 && now - this.worktreeHierarchyLoadedAt < 30_000) {
      return
    }
    try {
      const res = await this.cli.listWorktrees(force)
      this.worktreeHierarchyLoadedAt = Date.now()
      if (res.worktrees.length > 0) this.rebuildWorktreeHierarchy(res.worktrees)
    } catch {
      // Non-fatal: continue without hierarchy enrichment
    }
  }

  async getStatus(days?: number): Promise<StatusResponse> {
    const targetDays = this.resolveDays(days)
    await this.ensureIndexed(targetDays, false)
    const counts = this.store.getCounts()
    const wsPath = this.defaultWorkspacePath
    return {
      version: VERSION,
      workerNode: process.version,
      historyDays: targetDays,
      sqliteMode: getAgySqliteMode(),
      activeWorkspacePath: wsPath,
      activeWorkspaceName: wsPath ? (this.workspaceLabels.get(wsPath) ?? shortPathName(wsPath)) : null,
      lastScanAt: this.store.lastScanAt,
      lastScanMs: this.store.lastScanMs,
      indexedFiles: counts.files,
      indexedSessions: counts.sessions,
      indexedRequests: counts.requests,
      parseErrors: counts.parseErrors,
      inProgress: this.store.inProgress,
      rssMb: Math.round((process.memoryUsage().rss / 1_048_576) * 10) / 10,
    }
  }

  async getOverview(query?: OverviewQuery & { workspacePath?: string | null }): Promise<OverviewResponse> {
    const days = this.resolveDays(query?.days)
    await this.ensureIndexed(days, false)
    const wsPath = this.resolveWorkspacePath(query?.workspacePath)
    if (query?.scope !== 'all' && wsPath) await this.ensureWorktreeHierarchy(false)
    return computeOverview(this.store.getFiles(), query, {
      historyDays: days,
      activeWorkspacePath: wsPath,
      activeWorkspaceName: wsPath ? (this.workspaceLabels.get(wsPath) ?? shortPathName(wsPath)) : null,
      activeWorkspaceBranch: null,
      childWorktrees: this.getChildWorktrees(wsPath),
      workspaceLabels: this.workspaceLabels,
      indexing: {
        inProgress: this.store.inProgress,
        lastScanAt: this.store.lastScanAt,
        lastScanMs: this.store.lastScanMs,
        fileCount: this.store.getFiles().length,
        cacheHits: this.store.lastCacheHits,
      },
    })
  }

  async getSessions(query?: SessionsQuery & { workspacePath?: string | null }): Promise<SessionsListResponse> {
    const days = this.resolveDays(query?.days)
    await this.ensureIndexed(days, false)
    const wsPath = this.resolveWorkspacePath(query?.workspacePath)
    if (query?.scope !== 'all' && wsPath) await this.ensureWorktreeHierarchy(false)
    return querySessions(this.store.getFiles(), query, {
      historyDays: days,
      activeWorkspacePath: wsPath,
      childWorktreePaths: this.getChildWorktrees(wsPath).map((c) => c.path),
      sessionLinks: this.sessionLinks,
      sessionLiveStatuses: this.tracker.snapshot().latestStatusBySession,
    })
  }

  async getSessionContext(input: {
    sessionId: string
    provider?: AgentProvider
    days?: number
  }): Promise<SessionContextBreakdownResponse> {
    if (!input.sessionId || typeof input.sessionId !== 'string') {
      throw new Error('sessionId is required')
    }
    await this.ensureIndexed(input.days, false)
    const file = this.store.findFileBySession(input.sessionId, input.provider)
    if (!file) {
      throw new Error(`Session not found: ${input.sessionId}`)
    }
    const cacheKey = `${file.filePath}|${file.mtimeMs}|${file.size}`
    const cached = this.sessionCtxCache.get(cacheKey)
    if (cached) {
      this.sessionCtxCache.delete(cacheKey)
      this.sessionCtxCache.set(cacheKey, cached)
      return cached
    }
    const res = await analyzeSessionContext(file)
    this.sessionCtxCache.set(cacheKey, res)
    while (this.sessionCtxCache.size > MAX_CTX_CACHE) {
      const oldest = this.sessionCtxCache.keys().next().value
      if (oldest === undefined) break
      this.sessionCtxCache.delete(oldest)
    }
    return res
  }

  async getRuns(input?: {
    scope?: 'workspace' | 'all'
    workspacePath?: string | null
    limit?: number
    force?: boolean
    days?: number
  }): Promise<RunsListResponse> {
    await this.ensureIndexed(input?.days, false)
    await this.ensureWorktreeHierarchy(Boolean(input?.force))
    const wsPath = this.resolveWorkspacePath(input?.workspacePath)
    const requestedScope = input?.scope ?? (wsPath ? 'workspace' : 'all')
    const scope = requestedScope === 'workspace' && wsPath ? 'workspace' : 'all'
    const rawLimit = Math.max(1, Math.min(50, Math.round(input?.limit ?? 30)))
    const fetchLimit = scope === 'workspace' ? Math.max(rawLimit, 50) : rawLimit
    const force = Boolean(input?.force)
    const [runsRes, workersRes] = await Promise.all([
      this.cli.listRuns(fetchLimit, force),
      this.cli.listAllWorkers(force),
    ])
    const allRuns = buildRunSummaries(
      runsRes.runs,
      workersRes.workers,
      this.store.getFiles(),
      this.tracker.snapshot(),
      this.lineageRunWorkspaces
    )
    const childPaths = this.getChildWorktrees(wsPath).map((c) => c.path)
    const filteredRuns =
      scope === 'workspace' && wsPath
        ? allRuns.filter((r) =>
            r.workspacePaths.some((wp) =>
              matchesWorkspaceScope(wp, 'workspace', wsPath, childPaths, null)
            )
          )
        : allRuns
    return {
      generatedAt: Date.now(),
      scope,
      activeWorkspacePath: wsPath,
      activeWorkspaceName: wsPath ? (this.workspaceLabels.get(wsPath) ?? shortPathName(wsPath)) : null,
      totalRunsCount: allRuns.length,
      runs: filteredRuns.slice(0, rawLimit),
      totalWorkers: workersRes.workers.length,
      warnings: [...runsRes.warnings, ...workersRes.warnings],
    }
  }

  async getRunGraph(input: {
    runId: string
    confidence?: LinkConfidence | 'all'
    confidences?: LinkConfidence[]
    presetMode?: PresetMode
    force?: boolean
    includeGraph?: boolean
    days?: number
  }): Promise<RunGraphResponse | CompactRunRetroResponse> {
    if (!input.runId || typeof input.runId !== 'string') {
      throw new Error('runId is required')
    }
    await this.ensureIndexed(input.days, false)
    const snap = await this.cli.getRunSnapshot(input.runId, Boolean(input.force))
    const validConfs = Array.isArray(input.confidences)
      ? input.confidences.filter(
          (c): c is LinkConfidence => c === 'exact' || c === 'inferred' || c === 'unlinked'
        )
      : []
    const conf =
      validConfs.length > 0
        ? validConfs
        : input.confidence === 'exact' || input.confidence === 'inferred' || input.confidence === 'unlinked'
          ? input.confidence
          : 'all'
    const graph = buildRunGraph(snap, this.store.getFiles(), this.tracker.snapshot(), conf)
    const mode = input.presetMode === 'bodapi' || input.presetMode === 'off' ? input.presetMode : 'auto'
    const preset =
      mode === 'off'
        ? defaultPreset
        : mode === 'bodapi'
          ? bodapiPreset
          : bodapiPreset.detect(snap, graph)
            ? bodapiPreset
            : defaultPreset
    const enriched = preset.apply(graph, snap)
    this.recordSessionLinksFromTree(enriched.run.runId, enriched.tree, null)
    if (input.includeGraph === false) {
      return {
        generatedAt: enriched.generatedAt,
        presetId: enriched.presetId,
        run: enriched.run,
        summary: enriched.summary,
        retrospective: enriched.retrospective,
        gates: enriched.gates,
        warnings: enriched.warnings,
      }
    }
    return enriched
  }

  async getRequests(query?: RequestsQuery & { workspacePath?: string | null }): Promise<RequestsPageResponse> {
    const days = this.resolveDays(query?.days)
    await this.ensureIndexed(days, false)
    const wsPath = this.resolveWorkspacePath(query?.workspacePath)
    if (query?.scope !== 'all' && wsPath && !query?.sessionId && !query?.sessionIds?.length) {
      await this.ensureWorktreeHierarchy(false)
    }
    return queryRequests(this.store.getFiles(), query, {
      historyDays: days,
      activeWorkspacePath: wsPath,
      childWorktreePaths: this.getChildWorktrees(wsPath).map((c) => c.path),
      sessionLinks: this.sessionLinks,
    })
  }

  async getWorktreeSpace(input?: {
    workspacePath?: string | null
    includeDisk?: boolean
    force?: boolean
  }): Promise<WorktreeSpaceResponse> {
    const targetPath = this.resolveWorkspacePath(input?.workspacePath)
    return this.worktreeSpace.measure(targetPath, {
      includeDisk: Boolean(input?.includeDisk),
      force: Boolean(input?.force),
    })
  }
}

export type { PresetMeta }
