/**
 * Standalone Orca Insighter query service shared by the MCP server and CLI.
 * Reuses the exact domain engines and collectors used by the trusted worker.
 * All query methods are strictly read-only; only CLI-only `cleanupStorage` mutates the archive.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  computeTokenActivity,
  normalizeDateRangePreset,
  resolveDateRangeWindow,
  UNASSIGNED_PROJECT_ID,
} from '../domain/activity'
import {
  buildRunGraph,
  buildSessionSubagentGraph,
  collectExactWorkerSessionIdsFromGraphs,
  extractSessionIdFromRunId,
  isSessionRunId,
} from '../domain/join'
import {
  computeOverview,
  matchesPathOrSubdir,
  matchesScopeSelection,
  normalizeWorktreePath,
  type ScopeSelection,
} from '../domain/metrics'
import type { AgentProvider, LinkConfidence, ParsedSessionFile } from '../domain/model'
import { buildPricingStatusResponse, parsePricingOverrides, type PricingOverrideRule } from '../domain/pricing'
import { queryRequests, querySessions, type SessionLinkMeta } from '../domain/requests'
import {
  executeRetroQuery,
  resolveBoundedWorkspacePaths,
} from '../worker/retro-runner'
import { countDistinctLocalGitRepos } from '../worker/collectors/external-repos'
import {
  buildFilteredRunsList,
  buildRunDetailResponse,
  RuntimeLinkResolver,
  sampleTopSessionContexts,
} from '../worker/link-resolver'
import { analyzeSessionContext } from '../domain/session-context'
import type {
  CatalogResponse,
  DateRangePreset,
  GateDto,
  OverviewQuery,
  OverviewResponse,
  OverviewScope,
  PricingStatusResponse,
  ProjectOptionDto,
  RefreshResult,
  RequestsPageResponse,
  RequestsQuery,
  RetroQuery,
  RetroReportDto,
  RunDetailResponse,
  RunGraphResponse,
  RunsListResponse,
  SessionContextBreakdownResponse,
  SessionsListResponse,
  SessionsQuery,
  StatusResponse,
  StorageCleanupMode,
  StorageCleanupResult,
  StorageStatsResponse,
  SyncWorkspaceInput,
  SyncWorkspaceResponse,
  TokenActivityQuery,
  TokenActivityResponse,
  TreeNodeDto,
  WebServerInfoResponse,
  WorkspaceCatalogItemDto,
  WorktreeSpaceResponse,
} from '../protocol'
import {
  extractOptionalRpcKey,
  extractRequiredRpcKey,
  extractRpcKeyValue,
  makeRpcError,
  type InsighterRpcDispatcher,
} from '../web/server'
import { OrcaCliCollector, type RawWorktreeInfo, type RunSnapshot } from '../worker/collectors/orca-cli'
import { getAgySqliteMode, probeAgySqliteMode } from '../worker/collectors/parsers/agy'
import { defaultPricingDiskCachePath, PricingCatalogManager } from '../worker/collectors/pricing-catalog'
import { WorktreeSpaceCollector } from '../worker/collectors/worktree-space'
import { defaultGlobalDataDir, GlobalArchiveStore } from '../worker/store/global-store'
import { IndexStore, type IndexRoots } from '../worker/store/index-store'
import { RuntimeTracker } from '../worker/store/runtime-tracker'

const VERSION = '0.10.0'
const PLUGIN_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const DEFAULT_HISTORY_DAYS = 14
const DEFAULT_REFRESH_TTL_MS = 15_000
const MAX_CTX_CACHE = 20
const MAX_ALL_HISTORY_FILES = 5_000

export interface InsighterServiceOptions {
  roots?: IndexRoots
  cli?: OrcaCliCollector
  worktreeSpace?: WorktreeSpaceCollector
  pricingCatalog?: PricingCatalogManager
  pricingOverridesJson?: string
  defaultWorkspacePath?: string | null
  defaultHistoryDays?: number
  refreshTtlMs?: number
  globalDataDir?: string | null
  globalStorageEnabled?: boolean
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

async function safeStatMtime(filePath: string | null): Promise<number> {
  if (!filePath) return 0
  try {
    const st = await fs.stat(filePath)
    return st.isFile() ? st.mtimeMs : 0
  } catch {
    return 0
  }
}

async function safeStatSize(filePath: string | null): Promise<number> {
  if (!filePath) return 0
  try {
    const st = await fs.stat(filePath)
    return st.isFile() ? st.size : 0
  } catch {
    return 0
  }
}

function resolveInitialGlobalDataDir(options?: InsighterServiceOptions): string | null {
  if (options && 'globalDataDir' in options) {
    return options.globalDataDir ?? null
  }
  if (options?.roots) {
    return null
  }
  const envDir = process.env.ORCA_INSIGHTER_GLOBAL_DATA_DIR?.trim()
  if (envDir) {
    return envDir === 'none' ? null : envDir
  }
  return defaultGlobalDataDir()
}

export class InsighterService {
  private readonly store: IndexStore
  private readonly cli: OrcaCliCollector
  private readonly linkResolver: RuntimeLinkResolver
  private readonly worktreeSpace: WorktreeSpaceCollector
  private readonly pricingCatalog: PricingCatalogManager
  private pricingOverrides: PricingOverrideRule[]
  private pricingOverridesJson: string
  private pricingOverridesError: string | null = null
  private pricingAutoSync = true
  private pricingCacheLoaded = false
  private readonly tracker = new RuntimeTracker()
  private defaultWorkspacePath: string | null
  private defaultHistoryDays: number
  private readonly refreshTtlMs: number
  private readonly globalDataDir: string | null
  private globalStorageEnabled: boolean
  private cleanupOnRemove = false
  private globalArchive: GlobalArchiveStore
  private archiveLoaded = false
  private archiveMtimeMs = 0
  private registryMtimeMs = 0
  private lastSavedSnapshotVer = 0
  private readonly sessionLinks = new Map<string, SessionLinkMeta>()
  private readonly sessionCtxCache = new Map<string, SessionContextBreakdownResponse>()
  private readonly workspaceLabels = new Map<string, string>()
  private readonly worktreeChildrenByPath = new Map<string, Array<{ path: string; label: string }>>()
  private readonly lineageRunWorkspaces = new Map<string, string[]>()
  private liveWorktrees: RawWorktreeInfo[] = []
  private worktreeHierarchyLoadedAt = 0
  private lastHistoryDays = DEFAULT_HISTORY_DAYS
  private webPrefsLoaded = false
  private webPrefsLoadPromise: Promise<void> | null = null
  private webPrefsWriteChain: Promise<void> = Promise.resolve()
  private webPrefsWriteSeq = 0
  private webSettings: Record<string, unknown>
  private readonly webStorage = new Map<string, unknown>()
  private readonly eventListeners = new Set<(event: string, payload: unknown) => void>()

  constructor(options?: InsighterServiceOptions) {
    this.store = new IndexStore(options?.roots)
    this.cli = options?.cli ?? new OrcaCliCollector()
    this.linkResolver = new RuntimeLinkResolver(this.cli)
    this.worktreeSpace = options?.worktreeSpace ?? new WorktreeSpaceCollector()
    this.pricingCatalog =
      options?.pricingCatalog ?? new PricingCatalogManager({ diskCachePath: defaultPricingDiskCachePath() })
    const rawOv = options?.pricingOverridesJson ?? process.env.ORCA_INSIGHTER_PRICING_OVERRIDES
    this.pricingOverridesJson = typeof rawOv === 'string' && rawOv.trim() ? rawOv : '{}'
    const parsedOv = parsePricingOverrides(this.pricingOverridesJson)
    this.pricingOverrides = parsedOv.rules
    this.pricingOverridesError = parsedOv.error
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
    this.globalDataDir = resolveInitialGlobalDataDir(options)
    this.globalStorageEnabled = options?.globalStorageEnabled ?? this.globalDataDir !== null
    this.globalArchive = new GlobalArchiveStore(this.globalDataDir, { persistDebounceMs: 0 })
    this.webSettings = {
      historyDays: this.defaultHistoryDays,
      spacePollIntervalSec: 60,
      language: 'auto',
      pricingAutoSync: this.pricingAutoSync,
      pricingOverridesJson: this.pricingOverridesJson,
      globalStorageEnabled: this.globalStorageEnabled,
      cleanupOnRemove: this.cleanupOnRemove,
    }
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

  private resolveTargetDays(days?: number, dateRange?: DateRangePreset | null, tzOffsetMin?: number): number {
    const normRange = normalizeDateRangePreset(dateRange)
    if (normRange) {
      const win = resolveDateRangeWindow({
        dateRange: normRange,
        historyDays: this.defaultHistoryDays,
        tzOffsetMin,
      })
      return typeof days === 'number' && Number.isFinite(days)
        ? Math.max(this.resolveDays(days), win.requiredDays)
        : win.requiredDays
    }
    return this.resolveDays(days)
  }

  private async ensureArchiveLoaded(force = false): Promise<void> {
    if (!this.globalDataDir) return
    const archivePath = path.join(this.globalDataDir, 'archive.v1.json.gz')
    const registryPath = path.join(this.globalDataDir, 'registry.v1.json')
    const [aMtime, rMtime] = await Promise.all([safeStatMtime(archivePath), safeStatMtime(registryPath)])
    if (!this.archiveLoaded || force || aMtime !== this.archiveMtimeMs || rMtime !== this.registryMtimeMs) {
      const next = new GlobalArchiveStore(this.globalDataDir, { persistDebounceMs: 0 })
      await next.load()
      this.globalArchive = next
      this.archiveLoaded = true
      this.archiveMtimeMs = aMtime
      this.registryMtimeMs = rMtime
      if (this.globalStorageEnabled && this.store.lastScanAt === null) {
        this.store.seedFromArchive(this.globalArchive.getArchivedFiles())
        const savedSnaps = await this.globalArchive.loadRunSnapshots()
        if (savedSnaps) this.cli.importCompletedSnapshots(savedSnaps)
      }
    }
  }

  private getEffectiveFiles() {
    return this.globalStorageEnabled
      ? this.globalArchive.getMergedFiles(this.store.getFiles(), true)
      : this.store.getFiles()
  }

  private getLiveWorkspacePathsSet(): Set<string> {
    const out = new Set<string>()
    for (const wt of this.liveWorktrees) {
      const norm = normalizeWorktreePath(wt.path)
      if (norm) out.add(norm)
    }
    return out
  }

  private findProjectIdByLongestPath(normPath: string | null): string | null {
    if (!normPath) return null
    let bestId: string | null = null
    let bestLen = -1
    for (const proj of this.globalArchive.getRegisteredProjects()) {
      if (!proj.path) continue
      if (matchesPathOrSubdir(normPath, proj.path) && proj.path.length > bestLen) {
        bestId = proj.id
        bestLen = proj.path.length
      }
    }
    return bestId
  }

  private resolveProjectId(rawProjectId?: string | null): string | null {
    const trimmed = rawProjectId?.trim() || ''
    if (!trimmed) return null
    if (trimmed === UNASSIGNED_PROJECT_ID) return UNASSIGNED_PROJECT_ID

    const regProjects = this.globalArchive.getRegisteredProjects()
    const regWorkspaces = this.globalArchive.getRegisteredWorkspaces()

    if (regProjects.some((p) => p.id === trimmed)) return trimmed
    if (regWorkspaces.some((w) => w.projectId === trimmed)) return trimmed
    if (this.liveWorktrees.some((wt) => wt.projectId === trimmed || wt.repoId === trimmed)) return trimmed

    const lower = trimmed.toLowerCase()
    const byProjName = regProjects.find((p) => p.name.toLowerCase() === lower)
    if (byProjName) return byProjName.id
    const byWsProjName = regWorkspaces.find((w) => w.projectName.toLowerCase() === lower)
    if (byWsProjName) return byWsProjName.projectId

    return trimmed
  }

  private inferProjectIdForWorkspace(wsPath: string | null): string | null {
    if (!wsPath) return null
    const regWs = this.globalArchive.getRegisteredWorkspaces().find((w) => w.path === wsPath)
    if (regWs?.projectId) return regWs.projectId
    const byProjPath = this.findProjectIdByLongestPath(wsPath)
    if (byProjPath) return byProjPath
    const wt = this.liveWorktrees.find((w) => normalizeWorktreePath(w.path) === wsPath)
    return wt?.projectId?.trim() || wt?.repoId?.trim() || null
  }

  private resolveScopeMeta(input?: {
    scope?: OverviewScope
    projectId?: string | null
    workspacePath?: string | null
  }): {
    scope: OverviewScope
    selectedProjectId: string | null
    selectedWorkspacePath: string | null
    childWorktrees: Array<{ path: string; label: string }>
    projectRootPaths: string[]
    excludeRootPaths?: string[]
  } {
    const requestedScope = input?.scope
    const hasExplicitProject = Boolean(input?.projectId?.trim())

    if (requestedScope === 'all') {
      return {
        scope: 'all',
        selectedProjectId: null,
        selectedWorkspacePath: null,
        childWorktrees: [],
        projectRootPaths: [],
      }
    }

    if (requestedScope === 'project' || (hasExplicitProject && requestedScope !== 'workspace')) {
      const wsForInference = this.resolveWorkspacePath(input?.workspacePath)
      const projId = this.resolveProjectId(input?.projectId) ?? this.inferProjectIdForWorkspace(wsForInference)

      if (projId === UNASSIGNED_PROJECT_ID) {
        const excludeSet = new Set<string>()
        for (const proj of this.globalArchive.getRegisteredProjects()) {
          if (proj.path) excludeSet.add(proj.path)
        }
        for (const ws of this.globalArchive.getRegisteredWorkspaces()) {
          excludeSet.add(ws.path)
        }
        for (const wt of this.liveWorktrees) {
          const norm = normalizeWorktreePath(wt.path)
          if (norm) excludeSet.add(norm)
        }
        return {
          scope: 'project',
          selectedProjectId: UNASSIGNED_PROJECT_ID,
          selectedWorkspacePath: null,
          childWorktrees: [],
          projectRootPaths: [],
          excludeRootPaths: [...excludeSet],
        }
      }

      const rootSet = new Set<string>()
      if (projId) {
        for (const p of this.globalArchive.getRegisteredWorkspacePathsForProject(projId)) {
          rootSet.add(p)
        }
        for (const ws of this.globalArchive.getRegisteredWorkspaces()) {
          if (ws.projectId !== projId) continue
          rootSet.add(ws.path)
          for (const ch of this.getChildWorktrees(ws.path)) rootSet.add(ch.path)
        }
        for (const wt of this.liveWorktrees) {
          if (wt.projectId !== projId && wt.repoId !== projId) continue
          const norm = normalizeWorktreePath(wt.path)
          if (!norm) continue
          rootSet.add(norm)
          for (const ch of this.getChildWorktrees(norm)) rootSet.add(ch.path)
        }
      }
      return {
        scope: 'project',
        selectedProjectId: projId,
        selectedWorkspacePath: null,
        childWorktrees: [],
        projectRootPaths: [...rootSet],
      }
    }

    const effectiveWsPath = this.resolveWorkspacePath(input?.workspacePath)
    if (effectiveWsPath) {
      return {
        scope: 'workspace',
        selectedProjectId: this.resolveProjectId(input?.projectId) ?? this.inferProjectIdForWorkspace(effectiveWsPath),
        selectedWorkspacePath: effectiveWsPath,
        childWorktrees: this.getChildWorktrees(effectiveWsPath),
        projectRootPaths: [],
      }
    }

    return {
      scope: 'all',
      selectedProjectId: null,
      selectedWorkspacePath: null,
      childWorktrees: [],
      projectRootPaths: [],
    }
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

  private async resolveSessionLinksForQueries(force = false, nowMs?: number, knownSnapshot?: RunSnapshot) {
    const resolved = await this.linkResolver.resolve({
      files: this.getEffectiveFiles(),
      bindings: this.tracker.snapshot(),
      pricing: { index: this.pricingCatalog.index, overrides: this.pricingOverrides },
      knownSnapshot,
      force,
      ...(nowMs !== undefined ? { nowMs } : {}),
    })
    if (this.globalStorageEnabled && this.cli.snapshotCacheVersion !== this.lastSavedSnapshotVer) {
      this.lastSavedSnapshotVer = this.cli.snapshotCacheVersion
      this.globalArchive.saveRunSnapshots(this.cli.exportCompletedSnapshots())
    }
    this.sessionLinks.clear()
    for (const [sid, meta] of resolved.links.entries()) {
      this.sessionLinks.set(sid, meta)
    }
    return resolved
  }

  async ensureIndexed(
    days?: number,
    force = false,
    dateRange?: DateRangePreset | null,
    tzOffsetMin?: number
  ): Promise<void> {
    if (!this.pricingCacheLoaded) {
      this.pricingCacheLoaded = true
      await this.pricingCatalog.loadDiskCache()
    }
    await this.ensureArchiveLoaded(force)
    const targetDays = this.resolveTargetDays(days, dateRange, tzOffsetMin)
    const now = Date.now()
    const stale =
      this.store.lastScanAt === null ||
      force ||
      targetDays > this.lastHistoryDays ||
      now - this.store.lastScanAt > this.refreshTtlMs
    if (!stale) return
    await probeAgySqliteMode()
    this.lastHistoryDays = Math.max(this.lastHistoryDays, targetDays)
    await this.store.refresh(targetDays, {
      force,
      maxFiles: targetDays >= 365 ? MAX_ALL_HISTORY_FILES : undefined,
    })
  }

  async ensureWorktreeHierarchy(force = false): Promise<void> {
    const now = Date.now()
    if (!force && this.worktreeHierarchyLoadedAt > 0 && now - this.worktreeHierarchyLoadedAt < 30_000) {
      return
    }
    try {
      const res = await this.cli.listWorktrees(force)
      this.worktreeHierarchyLoadedAt = Date.now()
      this.liveWorktrees = res.worktrees
      if (res.worktrees.length > 0) this.rebuildWorktreeHierarchy(res.worktrees)
    } catch {
      // Non-fatal: continue without hierarchy enrichment
    }
  }

  async getStatus(days?: number): Promise<StatusResponse> {
    const targetDays = this.resolveDays(days)
    await this.ensureIndexed(targetDays, false)
    const counts = this.store.getCounts()
    const files = this.getEffectiveFiles()
    const uniqueSessions = new Set<string>()
    let totalRequests = 0
    let effErrors = 0
    for (const f of files) {
      uniqueSessions.add(`${f.provider}:${f.session.sessionId}`)
      totalRequests += f.requests.length
      effErrors += f.parseErrors
    }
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
      indexedFiles: files.length,
      indexedSessions: uniqueSessions.size,
      indexedRequests: totalRequests,
      parseErrors: Math.max(counts.parseErrors, effErrors),
      inProgress: this.store.inProgress,
      rssMb: Math.round((process.memoryUsage().rss / 1_048_576) * 10) / 10,
      pluginDir: PLUGIN_ROOT_DIR,
    }
  }

  async getCatalog(input?: { force?: boolean; days?: number }): Promise<CatalogResponse> {
    await this.ensureIndexed(input?.days, Boolean(input?.force))
    await this.ensureWorktreeHierarchy(Boolean(input?.force))

    const fileCwds = new Map<string, { lastActivityAt: number; count: number }>()
    for (const f of this.getEffectiveFiles()) {
      const cwd = normalizeWorktreePath(f.session.cwd)
      if (!cwd) continue
      const ts = f.session.endedAt ?? f.mtimeMs
      const prev = fileCwds.get(cwd)
      if (!prev) fileCwds.set(cwd, { lastActivityAt: ts, count: 1 })
      else {
        prev.count++
        if (ts > prev.lastActivityAt) prev.lastActivityAt = ts
      }
    }

    const regProjects = this.globalArchive.getRegisteredProjects()
    const regWorkspaces = this.globalArchive.getRegisteredWorkspaces()
    const regProjById = new Map(regProjects.map((p) => [p.id, p]))
    const regWsByPath = new Map(regWorkspaces.map((w) => [w.path, w]))

    const wsPath = this.defaultWorkspacePath
    const activeProjId = this.inferProjectIdForWorkspace(wsPath)
    const activeWt = wsPath ? this.liveWorktrees.find((w) => normalizeWorktreePath(w.path) === wsPath) : undefined
    const activeRegWs = wsPath ? regWsByPath.get(wsPath) : undefined

    const projMeta = new Map<
      string,
      {
        id: string
        name: string
        kind: 'git' | 'folder' | 'other'
        path: string | null
        hidden: boolean
        wsCount: number
        activeCount: number
        hasActivity: boolean
      }
    >()

    for (const p of regProjects) {
      projMeta.set(p.id, {
        id: p.id,
        name: p.name,
        kind: p.kind,
        path: p.path,
        hidden: p.hidden,
        wsCount: 0,
        activeCount: 0,
        hasActivity: false,
      })
    }

    const ensureProj = (id: string, name: string, kind: 'git' | 'folder' | 'other' = 'other') => {
      let b = projMeta.get(id)
      if (!b) {
        const regP = regProjById.get(id)
        b = {
          id,
          name: regP?.name ?? name,
          kind: regP?.kind ?? kind,
          path: regP?.path ?? null,
          hidden: false,
          wsCount: 0,
          activeCount: 0,
          hasActivity: false,
        }
        projMeta.set(id, b)
      }
      return b
    }

    const wsItems: WorkspaceCatalogItemDto[] = []
    const seenPaths = new Set<string>()

    const addWorkspaceItem = (item: WorkspaceCatalogItemDto, hasActivity: boolean) => {
      if (seenPaths.has(item.path)) return
      seenPaths.add(item.path)
      wsItems.push(item)
      const pb = ensureProj(item.projectId, item.projectName, item.projectId === UNASSIGNED_PROJECT_ID ? 'other' : 'folder')
      pb.wsCount++
      if (hasActivity || item.isActive) pb.hasActivity = true
    }

    for (const wt of this.liveWorktrees) {
      const norm = normalizeWorktreePath(wt.path)
      if (!norm) continue
      const regWs = regWsByPath.get(norm)
      const projId =
        regWs?.projectId ??
        wt.projectId?.trim() ??
        wt.repoId?.trim() ??
        this.findProjectIdByLongestPath(norm) ??
        UNASSIGNED_PROJECT_ID
      const projName =
        regWs?.projectName ??
        regProjById.get(projId)?.name ??
        (projId === UNASSIGNED_PROJECT_ID ? 'Other' : projId)
      const fileInfo = fileCwds.get(norm)
      const isActive = Boolean(wsPath && norm === wsPath)
      addWorkspaceItem(
        {
          id: wt.id,
          projectId: projId,
          projectName: projName,
          name: wt.displayName?.trim() || regWs?.name || shortPathName(norm),
          kind: regWs?.kind ?? 'worktree',
          path: norm,
          branch: wt.branch?.trim() || regWs?.branch || null,
          isActive,
          statusState: null,
          terminalCount: 0,
          lastActivityAt: fileInfo?.lastActivityAt ?? (regWs && regWs.lastSeenAt > 0 ? regWs.lastSeenAt : null),
        },
        Boolean(fileInfo)
      )
    }

    for (const regWs of regWorkspaces) {
      const fileInfo = fileCwds.get(regWs.path)
      const isActive = Boolean(wsPath && regWs.path === wsPath)
      addWorkspaceItem(
        {
          id: regWs.id,
          projectId: regWs.projectId,
          projectName: regWs.projectName,
          name: regWs.name,
          kind: regWs.kind,
          path: regWs.path,
          branch: regWs.branch,
          isActive,
          statusState: null,
          terminalCount: 0,
          lastActivityAt: fileInfo?.lastActivityAt ?? (regWs.lastSeenAt > 0 ? regWs.lastSeenAt : null),
        },
        Boolean(fileInfo)
      )
    }

    for (const [cwd, info] of fileCwds.entries()) {
      const matchedProjId = this.findProjectIdByLongestPath(cwd)
      const projId = matchedProjId ?? UNASSIGNED_PROJECT_ID
      const projName = matchedProjId ? (regProjById.get(matchedProjId)?.name ?? 'Other') : 'Other'
      const isActive = Boolean(wsPath && cwd === wsPath)
      addWorkspaceItem(
        {
          id: `discovered:${cwd}`,
          projectId: projId,
          projectName: projName,
          name: this.workspaceLabels.get(cwd) ?? shortPathName(cwd),
          kind: 'discovered',
          path: cwd,
          branch: null,
          isActive,
          statusState: null,
          terminalCount: 0,
          lastActivityAt: info.lastActivityAt,
        },
        true
      )
    }

    wsItems.sort(
      (a, b) =>
        (a.isActive ? 0 : 1) - (b.isActive ? 0 : 1) ||
        (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) ||
        a.name.localeCompare(b.name)
    )

    const projects: ProjectOptionDto[] = []
    for (const p of projMeta.values()) {
      if (p.id === UNASSIGNED_PROJECT_ID && p.wsCount === 0) continue
      if (p.hidden && p.id !== activeProjId && !p.hasActivity) continue
      projects.push({
        id: p.id,
        name: p.name,
        kind: p.kind,
        path: p.path,
        hidden: p.hidden,
        workspaceCount: p.wsCount,
        activeCount: p.activeCount,
      })
    }
    projects.sort(
      (a, b) =>
        (a.id === activeProjId ? 0 : 1) - (b.id === activeProjId ? 0 : 1) ||
        (a.id === UNASSIGNED_PROJECT_ID ? 1 : 0) - (b.id === UNASSIGNED_PROJECT_ID ? 1 : 0) ||
        a.name.localeCompare(b.name)
    )

    return {
      generatedAt: Date.now(),
      activeProjectId: activeProjId,
      activeWorkspacePath: wsPath,
      activeWorkspaceName: wsPath
        ? (activeWt?.displayName?.trim() ?? activeRegWs?.name ?? this.workspaceLabels.get(wsPath) ?? shortPathName(wsPath))
        : null,
      activeWorkspaceBranch: activeWt?.branch?.trim() || activeRegWs?.branch || null,
      projects,
      workspaces: wsItems,
    }
  }

  async getOverview(query?: OverviewQuery & { workspacePath?: string | null }): Promise<OverviewResponse> {
    const effectiveRange = query?.dateRange ?? query?.activityRange ?? null
    const days = this.resolveTargetDays(query?.days, effectiveRange, query?.tzOffsetMin)
    await this.ensureIndexed(query?.days, false, effectiveRange, query?.tzOffsetMin)
    if (query?.scope !== 'all') await this.ensureWorktreeHierarchy(false)
    const scopeMeta = this.resolveScopeMeta(query)
    const effFiles = this.getEffectiveFiles()
    const wsPath = scopeMeta.selectedWorkspacePath ?? this.defaultWorkspacePath
    return computeOverview(
      effFiles,
      { ...query, scope: scopeMeta.scope },
      {
        historyDays: days,
        activeProjectId: this.inferProjectIdForWorkspace(this.defaultWorkspacePath),
        selectedProjectId: scopeMeta.selectedProjectId,
        selectedWorkspacePath: scopeMeta.selectedWorkspacePath,
        projectRootPaths: scopeMeta.projectRootPaths,
        excludeRootPaths: scopeMeta.excludeRootPaths,
        activeWorkspacePath: wsPath,
        activeWorkspaceName: wsPath ? (this.workspaceLabels.get(wsPath) ?? shortPathName(wsPath)) : null,
        activeWorkspaceBranch: null,
        childWorktrees: scopeMeta.childWorktrees,
        workspaceLabels: this.workspaceLabels,
        pricing: { index: this.pricingCatalog.index, overrides: this.pricingOverrides },
        expandingHistory: false,
        indexedDays: Math.max(days, this.store.indexedDays),
        indexing: {
          inProgress: this.store.inProgress,
          lastScanAt: this.store.lastScanAt,
          lastScanMs: this.store.lastScanMs,
          fileCount: effFiles.length,
          cacheHits: this.store.lastCacheHits,
        },
      }
    )
  }

  async getTokenActivity(query?: Partial<TokenActivityQuery> & { days?: number }): Promise<TokenActivityResponse> {
    const range: DateRangePreset = normalizeDateRangePreset(query?.range) ?? '7d'
    const days = this.resolveTargetDays(query?.days, range, query?.tzOffsetMin)
    await this.ensureIndexed(query?.days, false, range, query?.tzOffsetMin)
    if (query?.scope !== 'all') await this.ensureWorktreeHierarchy(false)
    const scopeMeta = this.resolveScopeMeta(query)
    return computeTokenActivity(
      this.getEffectiveFiles(),
      { ...query, scope: scopeMeta.scope, range },
      {
        historyDays: days,
        activeWorkspacePath: this.defaultWorkspacePath,
        selectedWorkspacePath: scopeMeta.selectedWorkspacePath,
        childWorktreePaths: scopeMeta.childWorktrees.map((c) => c.path),
        projectRootPaths: scopeMeta.projectRootPaths,
        excludeRootPaths: scopeMeta.excludeRootPaths,
        pricing: { index: this.pricingCatalog.index, overrides: this.pricingOverrides },
        expandingHistory: false,
        indexedDays: Math.max(days, this.store.indexedDays),
      }
    )
  }

  async getSessions(query?: SessionsQuery & { workspacePath?: string | null }): Promise<SessionsListResponse> {
    const days = this.resolveTargetDays(query?.days, query?.dateRange, query?.tzOffsetMin)
    await this.ensureIndexed(query?.days, false, query?.dateRange, query?.tzOffsetMin)
    if (query?.scope !== 'all') await this.ensureWorktreeHierarchy(false)
    const scopeMeta = this.resolveScopeMeta(query)
    const resolvedLinks = await this.resolveSessionLinksForQueries(false)
    return querySessions(
      this.getEffectiveFiles(),
      { ...query, scope: scopeMeta.scope },
      {
        historyDays: days,
        activeWorkspacePath: scopeMeta.selectedWorkspacePath ?? this.defaultWorkspacePath,
        selectedWorkspacePath: scopeMeta.selectedWorkspacePath,
        projectRootPaths: scopeMeta.projectRootPaths,
        excludeRootPaths: scopeMeta.excludeRootPaths,
        childWorktreePaths: scopeMeta.childWorktrees.map((c) => c.path),
        sessionLinks: resolvedLinks.links,
        linkCoverage: resolvedLinks.coverage,
        sessionLiveStatuses: this.tracker.snapshot().latestStatusBySession,
        pricing: { index: this.pricingCatalog.index, overrides: this.pricingOverrides },
      }
    )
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
    const file =
      this.store.findFileBySession(input.sessionId, input.provider) ??
      this.getEffectiveFiles().find(
        (f) => f.session.sessionId === input.sessionId && (!input.provider || f.provider === input.provider)
      )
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
    scope?: OverviewScope
    projectId?: string | null
    workspacePath?: string | null
    dateRange?: DateRangePreset
    tzOffsetMin?: number
    limit?: number
    force?: boolean
    days?: number
  }): Promise<RunsListResponse> {
    const days = this.resolveTargetDays(input?.days, input?.dateRange, input?.tzOffsetMin)
    await this.ensureIndexed(input?.days, false, input?.dateRange, input?.tzOffsetMin)
    await this.ensureWorktreeHierarchy(Boolean(input?.force))
    const scopeMeta = this.resolveScopeMeta(input)
    const wsPath = scopeMeta.selectedWorkspacePath ?? this.defaultWorkspacePath
    return buildFilteredRunsList({
      cli: this.cli,
      files: this.getEffectiveFiles(),
      bindings: this.tracker.snapshot(),
      sessionLinks: this.linkResolver.getCachedLinks(),
      lineageRunWorkspaces: this.lineageRunWorkspaces,
      resolvedGraphs: this.linkResolver.getCachedGraphs(),
      scope: scopeMeta.scope,
      selectedWorkspacePath: scopeMeta.selectedWorkspacePath,
      childWorktreePaths: scopeMeta.childWorktrees.map((c) => c.path),
      projectRootPaths: scopeMeta.projectRootPaths,
      excludeRootPaths: scopeMeta.excludeRootPaths,
      activeWorkspacePath: wsPath,
      activeWorkspaceName: wsPath ? (this.workspaceLabels.get(wsPath) ?? shortPathName(wsPath)) : null,
      dateRange: input?.dateRange,
      historyDays: days,
      tzOffsetMin: input?.tzOffsetMin,
      limit: input?.limit,
      force: input?.force,
    })
  }

  async getRunGraph(input: {
    runId: string
    confidence?: LinkConfidence | 'all'
    confidences?: LinkConfidence[]
    force?: boolean
    includeGraph?: boolean
    days?: number
    nowMs?: number
    externalWorkerClaimedSessionIds?: ReadonlySet<string>
  }): Promise<RunGraphResponse | { generatedAt: number; run: RunGraphResponse['run']; summary: RunGraphResponse['summary']; gates: GateDto[]; warnings: string[] }> {
    if (!input.runId || typeof input.runId !== 'string') {
      throw new Error('runId is required')
    }
    await this.ensureIndexed(input.days, false)
    const files = this.getEffectiveFiles()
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
    if (isSessionRunId(input.runId)) {
      const sid = extractSessionIdFromRunId(input.runId)!
      const sessionGraph = buildSessionSubagentGraph(sid, files, this.tracker.snapshot(), conf, Date.now(), {
        pricing: { index: this.pricingCatalog.index, overrides: this.pricingOverrides },
      })
      if (!sessionGraph) {
        throw new Error(`Session run not found: ${input.runId}`)
      }
      if (input.includeGraph === false) {
        return {
          generatedAt: sessionGraph.generatedAt,
          run: sessionGraph.run,
          summary: sessionGraph.summary,
          gates: sessionGraph.gates,
          warnings: sessionGraph.warnings,
        }
      }
      return sessionGraph
    }
    const snap = await this.cli.getRunSnapshot(input.runId, Boolean(input.force))
    const evalNowMs = input.nowMs ?? Date.now()
    let externalWorkerClaimedSessionIds = input.externalWorkerClaimedSessionIds
    if (!externalWorkerClaimedSessionIds) {
      if (!this.linkResolver.getCachedGraphs()) {
        try {
          await this.resolveSessionLinksForQueries(Boolean(input.force), evalNowMs, snap)
        } catch {
          // Fail-open if bounded listRuns / sibling snapshot resolution fails
        }
      }
      externalWorkerClaimedSessionIds = collectExactWorkerSessionIdsFromGraphs(
        this.linkResolver.getCachedGraphs(),
        input.runId
      )
    }
    const graph = buildRunGraph(snap, files, this.tracker.snapshot(), conf, evalNowMs, {
      pricing: { index: this.pricingCatalog.index, overrides: this.pricingOverrides },
      ...(externalWorkerClaimedSessionIds.size > 0 ? { externalWorkerClaimedSessionIds } : {}),
    })
    if (input.includeGraph === false) {
      return {
        generatedAt: graph.generatedAt,
        run: graph.run,
        summary: graph.summary,
        gates: graph.gates,
        warnings: graph.warnings,
      }
    }
    return graph
  }

  async getRunDetail(input: {
    runId: string
    detail?: 'compact' | 'full'
    includeDispatches?: boolean
    includeGates?: boolean
    includeTree?: boolean
    includeTimeline?: boolean
    includeEventGraph?: boolean
    confidences?: LinkConfidence[]
    extraRepoPaths?: string[]
    force?: boolean
    days?: number
  }): Promise<RunDetailResponse> {
    const graph = (await this.getRunGraph({
      runId: input.runId,
      confidences: input.confidences,
      force: input.force,
      includeGraph: true,
      days: input.days,
    })) as RunGraphResponse
    const baseWsPaths: string[] = []
    const walk = (node: TreeNodeDto) => {
      if (node.workspacePath) baseWsPaths.push(node.workspacePath)
      for (const ch of node.children) walk(ch)
    }
    walk(graph.tree)
    const resolvedWs = await resolveBoundedWorkspacePaths({
      baseWorkspacePaths: baseWsPaths,
      explicitExtraRepoPaths: input.extraRepoPaths,
      maxBasePaths: 8,
    })
    const distinctBaseGitRepos = resolvedWs.hasAdditionalRepos
      ? 0
      : await countDistinctLocalGitRepos(baseWsPaths, { maxPaths: 8 })
    let codeOutput: RunDetailResponse['codeOutput']
    if (resolvedWs.hasAdditionalRepos || distinctBaseGitRepos >= 2) {
      const mergedPaths = resolvedWs.workspacePaths
      const nowMs = Date.now()
      const endTs = graph.run.endedAt
      const measured = await this.worktreeSpace.measureWindowChanges(mergedPaths, {
        sinceMs: graph.run.startedAt,
        untilMs: endTs,
        includeUncommitted: endTs === null || nowMs - endTs <= 86_400_000,
        attributionHint: 'worktree_window',
        maxPaths: mergedPaths.length,
        force: Boolean(input.force),
      })
      const totalChangedLines = measured.insertions + measured.deletions
      codeOutput = {
        ...measured,
        tokensPer100Lines:
          graph.summary.tokens > 0 && totalChangedLines > 0
            ? Math.round((graph.summary.tokens / totalChangedLines) * 100)
            : null,
      }
    }
    return buildRunDetailResponse(graph, {
      detail: input.detail,
      includeDispatches: input.includeDispatches,
      includeGates: input.includeGates,
      includeTree: input.includeTree,
      includeTimeline: input.includeTimeline,
      includeEventGraph: input.includeEventGraph,
      codeOutput,
    })
  }

  private async sampleContextsForRetro(
    files: readonly ParsedSessionFile[],
    maxCount: number
  ): Promise<SessionContextBreakdownResponse[]> {
    return sampleTopSessionContexts(files, maxCount, this.sessionCtxCache, MAX_CTX_CACHE)
  }

  async getRetro(query?: RetroQuery): Promise<RetroReportDto> {
    const q = query ?? {}
    const subjectType = q.subjectType ?? (q.runId ? 'run' : q.sessionId ? 'session' : 'scope')
    await this.ensureIndexed(q.days, false, q.dateRange, q.tzOffsetMin)
    if (subjectType === 'scope' && q.scope !== 'all') {
      await this.ensureWorktreeHierarchy(false)
    }
    const queryNowMs = Date.now()
    const resolvedLinks =
      subjectType === 'scope' || subjectType === 'session' || Boolean(q.runId)
        ? await this.resolveSessionLinksForQueries(subjectType === 'scope' ? Boolean(q.force) : false, queryNowMs)
        : null
    return executeRetroQuery(q, {
      allFiles: this.getEffectiveFiles(),
      pricing: { index: this.pricingCatalog.index, overrides: this.pricingOverrides },
      sessionLinks: resolvedLinks?.links ?? this.sessionLinks,
      linkCoverage: resolvedLinks?.coverage,
      siblingRunGraphs: resolvedLinks?.graphsByRunId,
      trackerSnapshot: this.tracker.snapshot(),
      worktreeSpace: this.worktreeSpace,
      defaultWorkspacePath: this.defaultWorkspacePath,
      defaultHistoryDays: this.resolveTargetDays(q.days, q.dateRange, q.tzOffsetMin),
      indexedDays: this.store.indexedDays,
      defaultLocale: 'zh',
      resolveScopeMeta: (rq) => this.resolveScopeMeta(rq),
      shortWorkspaceLabel: (p) => shortPathName(p),
      sampleContexts: (files, maxCount) => this.sampleContextsForRetro(files, maxCount),
      getRunGraph: (runId, confFilter, force, opts) =>
        this.getRunGraph({
          runId,
          confidences: confFilter,
          force,
          includeGraph: true,
          days: q.days,
          nowMs: queryNowMs,
          externalWorkerClaimedSessionIds: opts?.externalWorkerClaimedSessionIds,
        }) as Promise<RunGraphResponse>,
    })
  }

  async getRequests(query?: RequestsQuery & { workspacePath?: string | null }): Promise<RequestsPageResponse> {
    const days = this.resolveTargetDays(query?.days, query?.dateRange, query?.tzOffsetMin)
    await this.ensureIndexed(query?.days, false, query?.dateRange, query?.tzOffsetMin)
    if (query?.scope !== 'all' && !query?.sessionId && !query?.sessionIds?.length) {
      await this.ensureWorktreeHierarchy(false)
    }
    const scopeMeta = this.resolveScopeMeta(query)
    const delta =
      typeof query?.knownRevision === 'number' && Number.isFinite(query.knownRevision)
        ? this.store.getRequestsDeltaSince(query.knownRevision)
        : undefined
    const linksForReq =
      delta?.kind === 'unchanged' && !query?.cursor
        ? this.linkResolver.getCachedLinks()
        : (await this.resolveSessionLinksForQueries(false)).links
    return queryRequests(
      this.getEffectiveFiles(),
      { ...query, scope: scopeMeta.scope },
      {
        historyDays: days,
        activeWorkspacePath: scopeMeta.selectedWorkspacePath ?? this.defaultWorkspacePath,
        selectedWorkspacePath: scopeMeta.selectedWorkspacePath,
        projectRootPaths: scopeMeta.projectRootPaths,
        excludeRootPaths: scopeMeta.excludeRootPaths,
        childWorktreePaths: scopeMeta.childWorktrees.map((c) => c.path),
        sessionLinks: linksForReq,
        pricing: { index: this.pricingCatalog.index, overrides: this.pricingOverrides },
        revision: this.store.requestsRevision,
        delta,
      }
    )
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

  async getStorageStats(input?: { force?: boolean }): Promise<StorageStatsResponse> {
    await this.ensureArchiveLoaded(Boolean(input?.force))
    await this.ensureWorktreeHierarchy(Boolean(input?.force))
    const cacheBytes = this.globalStorageEnabled ? await safeStatSize(defaultPricingDiskCachePath()) : 0
    return this.globalArchive.getStats({
      globalStorageEnabled: this.globalStorageEnabled,
      cleanupOnRemove: false,
      cacheBytes,
      liveWorkspacePaths: this.getLiveWorkspacePathsSet(),
    })
  }

  async cleanupStorage(mode: StorageCleanupMode): Promise<StorageCleanupResult> {
    await this.ensureArchiveLoaded(true)
    await this.ensureWorktreeHierarchy(false)
    const liveWorkspacePaths = this.getLiveWorkspacePathsSet()
    const cacheBytes = this.globalStorageEnabled ? await safeStatSize(defaultPricingDiskCachePath()) : 0
    const beforeStats = await this.globalArchive.getStats({
      globalStorageEnabled: this.globalStorageEnabled,
      cleanupOnRemove: false,
      cacheBytes,
      liveWorkspacePaths,
    })
    const cleaned = await this.globalArchive.cleanup(mode, { liveWorkspacePaths })
    if (this.globalDataDir) {
      const [aMtime, rMtime] = await Promise.all([
        safeStatMtime(path.join(this.globalDataDir, 'archive.v1.json.gz')),
        safeStatMtime(path.join(this.globalDataDir, 'registry.v1.json')),
      ])
      this.archiveMtimeMs = aMtime
      this.registryMtimeMs = rMtime
    }
    const afterStats = await this.globalArchive.getStats({
      globalStorageEnabled: this.globalStorageEnabled,
      cleanupOnRemove: this.cleanupOnRemove,
      cacheBytes,
      liveWorkspacePaths,
    })
    this.linkResolver.invalidate()
    this.store.markRequestsReset()
    this.emitInsightUpdated('settings', true)
    return {
      mode,
      removedSessions: cleaned.removedSessions,
      removedWorkspaces: cleaned.removedWorkspaces,
      freedBytes: Math.max(0, beforeStats.totalBytes - afterStats.totalBytes),
      stats: afterStats,
    }
  }

  subscribeEvents(listener: (event: string, payload: unknown) => void): () => void {
    this.eventListeners.add(listener)
    return () => {
      this.eventListeners.delete(listener)
    }
  }

  emitEvent(event: string, payload: unknown): void {
    for (const listener of this.eventListeners) {
      try {
        listener(event, payload)
      } catch {
        // Ignore individual subscriber failures
      }
    }
  }

  private emitInsightUpdated(
    reason: 'scan' | 'workspace' | 'settings' | 'space' | 'watch' | 'agent',
    requestsChanged = true
  ): void {
    this.emitEvent('insight.updated', {
      reason,
      timestamp: Date.now(),
      statusBarText: '',
      revision: this.store.requestsRevision,
      requestsChanged,
    })
  }

  private webPrefsPath(): string | null {
    if (!this.globalDataDir) return null
    return path.join(this.globalDataDir, 'web-prefs.json')
  }

  private applyWebSettingsLive(): void {
    const prevDays = this.defaultHistoryDays
    const prevOverrides = this.pricingOverridesJson
    const prevGlobalStorage = this.globalStorageEnabled

    const rawDays = this.webSettings.historyDays
    if (typeof rawDays === 'number' && Number.isFinite(rawDays)) {
      this.defaultHistoryDays = Math.max(1, Math.min(365, Math.round(rawDays)))
    }
    if (typeof this.webSettings.pricingAutoSync === 'boolean') {
      this.pricingAutoSync = this.webSettings.pricingAutoSync
    }
    if (typeof this.webSettings.pricingOverridesJson === 'string') {
      this.pricingOverridesJson = this.webSettings.pricingOverridesJson
      const parsed = parsePricingOverrides(this.pricingOverridesJson)
      this.pricingOverrides = parsed.rules
      this.pricingOverridesError = parsed.error
    }
    if (typeof this.webSettings.globalStorageEnabled === 'boolean' && this.globalDataDir !== null) {
      this.globalStorageEnabled = this.webSettings.globalStorageEnabled
    }
    if (typeof this.webSettings.cleanupOnRemove === 'boolean') {
      this.cleanupOnRemove = this.webSettings.cleanupOnRemove
    }
    if (
      this.defaultHistoryDays !== prevDays ||
      this.pricingOverridesJson !== prevOverrides ||
      this.globalStorageEnabled !== prevGlobalStorage
    ) {
      this.store.markRequestsReset()
    }
  }

  private async ensureWebPrefsLoaded(): Promise<void> {
    if (this.webPrefsLoaded) return
    if (this.webPrefsLoadPromise) {
      await this.webPrefsLoadPromise
      return
    }
    this.webPrefsLoadPromise = (async () => {
      const prefsPath = this.webPrefsPath()
      if (!prefsPath) {
        this.webPrefsLoaded = true
        return
      }
      try {
        const raw = await fs.readFile(prefsPath, 'utf8')
        const parsed = JSON.parse(raw) as { settings?: Record<string, unknown>; storage?: Record<string, unknown> }
        if (parsed && typeof parsed === 'object') {
          if (parsed.settings && typeof parsed.settings === 'object' && !Array.isArray(parsed.settings)) {
            this.webSettings = { ...this.webSettings, ...parsed.settings }
            this.applyWebSettingsLive()
          }
          if (parsed.storage && typeof parsed.storage === 'object' && !Array.isArray(parsed.storage)) {
            for (const [k, v] of Object.entries(parsed.storage)) {
              this.webStorage.set(k, v)
            }
          }
        }
      } catch {
        // Missing or unreadable prefs file; keep defaults
      } finally {
        this.webPrefsLoaded = true
        this.webPrefsLoadPromise = null
      }
    })()
    await this.webPrefsLoadPromise
  }

  private persistWebPrefs(): Promise<void> {
    const prefsPath = this.webPrefsPath()
    if (!prefsPath) return Promise.resolve()
    const run = async () => {
      try {
        await fs.mkdir(path.dirname(prefsPath), { recursive: true })
        const storageObj: Record<string, unknown> = {}
        for (const [k, v] of this.webStorage.entries()) {
          storageObj[k] = v
        }
        const payload = JSON.stringify({ settings: this.webSettings, storage: storageObj }, null, 2)
        const tmpPath = `${prefsPath}.${process.pid}.${++this.webPrefsWriteSeq}.tmp`
        await fs.writeFile(tmpPath, payload, 'utf8')
        await fs.rename(tmpPath, prefsPath)
      } catch {
        // Non-fatal persistence failure
      }
    }
    this.webPrefsWriteChain = this.webPrefsWriteChain.then(run, run)
    return this.webPrefsWriteChain
  }

  async getPricingStatus(): Promise<PricingStatusResponse> {
    await this.ensureWebPrefsLoaded()
    await this.ensureIndexed(this.defaultHistoryDays, false)
    return buildPricingStatusResponse({
      files: this.getEffectiveFiles(),
      historyDays: this.defaultHistoryDays,
      index: this.pricingCatalog.index,
      overrides: this.pricingOverrides,
      autoSync: this.pricingAutoSync,
      overridesJson: this.pricingOverridesJson,
      overridesError: this.pricingOverridesError,
      meta: this.pricingCatalog.getMeta(),
    })
  }

  async refreshPricing(input?: { force?: boolean }): Promise<PricingStatusResponse> {
    await this.ensureWebPrefsLoaded()
    await this.ensureIndexed(this.defaultHistoryDays, false)
    const force = input?.force !== false
    const updated = await this.pricingCatalog.sync({ force, autoSync: true })
    if (updated) {
      this.store.markRequestsReset()
      this.emitInsightUpdated('settings', true)
    }
    return this.getPricingStatus()
  }

  async refresh(input?: { force?: boolean }): Promise<RefreshResult> {
    const force = Boolean(input?.force)
    await this.ensureWebPrefsLoaded()
    await this.ensureArchiveLoaded(force)
    await this.ensureWorktreeHierarchy(force)
    await probeAgySqliteMode()
    const targetDays = Math.max(this.defaultHistoryDays, this.lastHistoryDays)
    const prevRev = this.store.revision
    const prevReqRev = this.store.requestsRevision
    if (force) this.linkResolver.invalidate()
    const res = await this.store.refresh(targetDays, {
      force,
      maxFiles: targetDays >= 365 ? MAX_ALL_HISTORY_FILES : undefined,
    })
    const changed = force || res.changed || this.store.revision !== prevRev
    const requestsChanged = force || res.requestsChanged || this.store.requestsRevision !== prevReqRev
    if (changed) {
      this.emitInsightUpdated('scan', requestsChanged)
    }
    return {
      lastScanAt: res.lastScanAt,
      lastScanMs: res.lastScanMs,
      fileCount: res.fileCount,
      reparsedFiles: res.reparsedFiles,
      appendedFiles: res.appendedFiles,
      cacheHits: res.cacheHits,
      parseErrors: res.parseErrors,
    }
  }

  async pollForUpdates(): Promise<boolean> {
    await this.ensureArchiveLoaded(false)
    await probeAgySqliteMode()
    const targetDays = Math.max(this.defaultHistoryDays, this.lastHistoryDays)
    const prevRev = this.store.revision
    const prevReqRev = this.store.requestsRevision
    const res = await this.store.refresh(targetDays, {
      force: false,
      maxFiles: targetDays >= 365 ? MAX_ALL_HISTORY_FILES : undefined,
    })
    const changed = res.changed || this.store.revision !== prevRev
    const requestsChanged = res.requestsChanged || this.store.requestsRevision !== prevReqRev
    if (changed) {
      this.emitInsightUpdated('scan', requestsChanged)
    }
    return changed
  }

  async syncWorkspace(input?: SyncWorkspaceInput): Promise<SyncWorkspaceResponse> {
    await this.ensureIndexed(this.defaultHistoryDays, false)
    await this.ensureWorktreeHierarchy(false)
    let changed = false
    if (input?.context?.workspaceId) {
      const nextPath = pathFromWorktreeId(input.context.workspaceId)
      if (nextPath && nextPath !== this.defaultWorkspacePath) {
        this.defaultWorkspacePath = nextPath
        changed = true
      }
    }
    const wsPath = this.defaultWorkspacePath
    const activeWt = wsPath
      ? this.liveWorktrees.find((w) => normalizeWorktreePath(w.path) === wsPath)
      : undefined
    const activeRegWs = wsPath
      ? this.globalArchive.getRegisteredWorkspaces().find((w) => w.path === wsPath)
      : undefined
    if (changed) {
      this.emitInsightUpdated('workspace', true)
    }
    return {
      activeProjectId: this.inferProjectIdForWorkspace(wsPath),
      activeWorkspacePath: wsPath,
      activeWorkspaceName: wsPath
        ? (activeWt?.displayName?.trim() ?? activeRegWs?.name ?? this.workspaceLabels.get(wsPath) ?? shortPathName(wsPath))
        : null,
      activeWorkspaceBranch: activeWt?.branch?.trim() || activeRegWs?.branch || null,
      changed,
    }
  }

  async dispatchRpc(
    name: string,
    input?: unknown,
    opts?: { getWebStatus?: () => WebServerInfoResponse }
  ): Promise<unknown> {
    await this.ensureWebPrefsLoaded()
    const defaultWebStatus = (): WebServerInfoResponse =>
      opts?.getWebStatus?.() ?? {
        running: false,
        url: null,
        port: null,
        startedAt: null,
        mode: 'cli',
      }

    switch (name) {
      case 'insight.status':
        return this.getStatus()
      case 'insight.catalog':
        return this.getCatalog((input as { force?: boolean } | undefined) ?? undefined)
      case 'insight.overview':
        return this.getOverview((input as OverviewQuery | undefined) ?? undefined)
      case 'insight.tokenActivity':
        return this.getTokenActivity((input as TokenActivityQuery | undefined) ?? undefined)
      case 'insight.sessions':
        return this.getSessions((input as SessionsQuery | undefined) ?? undefined)
      case 'insight.sessionContext': {
        const req = input as { sessionId?: unknown; provider?: AgentProvider } | undefined
        if (!req || typeof req.sessionId !== 'string' || !req.sessionId) {
          throw makeRpcError('invalid_params', 'sessionId is required')
        }
        try {
          return await this.getSessionContext({ sessionId: req.sessionId, provider: req.provider })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (msg.toLowerCase().includes('not found')) {
            throw makeRpcError('not_found', msg)
          }
          throw err
        }
      }
      case 'insight.runs':
        return this.getRuns(
          (input as {
            limit?: number
            force?: boolean
            scope?: OverviewScope
            projectId?: string | null
            workspacePath?: string | null
            dateRange?: DateRangePreset
            tzOffsetMin?: number
          } | undefined) ?? undefined
        )
      case 'insight.runGraph': {
        const req = input as {
          runId?: unknown
          confidence?: LinkConfidence | 'all'
          confidences?: LinkConfidence[]
          force?: boolean
        } | undefined
        if (!req || typeof req.runId !== 'string' || !req.runId) {
          throw makeRpcError('invalid_params', 'runId is required')
        }
        try {
          return await this.getRunGraph({
            runId: req.runId,
            confidence: req.confidence,
            confidences: req.confidences,
            force: req.force,
            includeGraph: true,
          })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (msg.toLowerCase().includes('not found')) {
            throw makeRpcError('not_found', msg)
          }
          throw err
        }
      }
      case 'insight.retro':
        return this.getRetro((input as RetroQuery | undefined) ?? undefined)
      case 'insight.requests':
        return this.getRequests((input as RequestsQuery | undefined) ?? undefined)
      case 'insight.worktreeSpace':
        return this.getWorktreeSpace(
          (input as { workspacePath?: string | null; includeDisk?: boolean; force?: boolean } | undefined) ?? undefined
        )
      case 'insight.storage':
        return this.getStorageStats()
      case 'insight.cleanupStorage': {
        const rawMode = (input as { mode?: StorageCleanupMode } | undefined)?.mode
        const mode: StorageCleanupMode =
          rawMode === 'all' ||
          rawMode === 'older_than_7d' ||
          rawMode === 'older_than_30d' ||
          rawMode === 'missing_workspaces'
            ? rawMode
            : 'missing_workspaces'
        return this.cleanupStorage(mode)
      }
      case 'insight.pricing':
        return this.getPricingStatus()
      case 'insight.refreshPricing':
        return this.refreshPricing((input as { force?: boolean } | undefined) ?? undefined)
      case 'insight.refresh':
        return this.refresh((input as { force?: boolean } | undefined) ?? undefined)
      case 'insight.syncWorkspace':
        return this.syncWorkspace((input as SyncWorkspaceInput | undefined) ?? undefined)
      case 'insight.webStatus':
      case 'insight.openWeb':
        return defaultWebStatus()
      case 'settings.get': {
        const key = extractOptionalRpcKey(input)
        if (key !== null) {
          const val = this.webSettings[key]
          return val === undefined ? null : val
        }
        return { ...this.webSettings }
      }
      case 'settings.set': {
        const { key, value } = extractRpcKeyValue(input)
        this.webSettings[key] = value
        this.applyWebSettingsLive()
        await this.persistWebPrefs()
        this.emitEvent('settings.changed', { key })
        this.emitInsightUpdated('settings', true)
        return { ok: true }
      }
      case 'storage.get': {
        const key = extractRequiredRpcKey(input)
        return this.webStorage.has(key) ? (this.webStorage.get(key) ?? null) : null
      }
      case 'storage.set': {
        const { key, value } = extractRpcKeyValue(input)
        this.webStorage.set(key, value)
        await this.persistWebPrefs()
        this.emitEvent('storage.changed', { key })
        return { ok: true }
      }
      case 'storage.delete': {
        const key = extractRequiredRpcKey(input)
        this.webStorage.delete(key)
        await this.persistWebPrefs()
        this.emitEvent('storage.changed', { key })
        return { ok: true }
      }
      case 'storage.keys':
        return [...this.webStorage.keys()]
      default:
        throw makeRpcError('unknown_method', `Unknown RPC method: ${name}`)
    }
  }

  createRpcDispatcher(opts?: { getWebStatus?: () => WebServerInfoResponse }): InsighterRpcDispatcher {
    return {
      dispatch: (name, input) => this.dispatchRpc(name, input, opts),
      subscribe: (listener) => this.subscribeEvents(listener),
    }
  }
}
