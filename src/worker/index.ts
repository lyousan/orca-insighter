/**
 * Orca Insighter trusted-worker entrypoint.
 * MVP providers: Codex, Antigravity (agy), Pi.
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { JsonValue, OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import type { PluginRequestInput, PluginRequestOutput, PluginRequests } from 'orca'
import { capEventGraphForResponse } from '../domain/event-graph'
import {
  buildRunGraph,
  buildSessionSubagentGraph,
  collectExactWorkerSessionIdsFromGraphs,
  extractSessionIdFromRunId,
  isSessionRunId,
} from '../domain/join'
import {
  computeTokenActivity,
  resolveDateRangeWindow,
  UNASSIGNED_PROJECT_ID,
} from '../domain/activity'
import {
  computeOverview,
  formatStatusBarSummary,
  matchesPathOrSubdir,
  matchesScopeSelection,
  normalizeWorktreePath,
  type ScopeSelection,
} from '../domain/metrics'
import {
  buildPricingStatusResponse as buildPricingStatusDto,
  parsePricingOverrides,
  type PricingOverrideRule,
} from '../domain/pricing'
import { queryRequests, querySessions, type SessionLinkMeta } from '../domain/requests'
import type { LinkConfidence, ParsedSessionFile } from '../domain/model'
import { executeRetroQuery } from './retro-runner'
import {
  buildFilteredRunsList,
  RuntimeLinkResolver,
  sampleTopSessionContexts,
} from './link-resolver'
import { analyzeSessionContext } from '../domain/session-context'
import type {
  CatalogResponse,
  DateRangePreset,
  OverviewQuery,
  OverviewResponse,
  OverviewScope,
  OpenPageResponse,
  PanelInfoResponse,
  PageSync,
  FocusTargetInput,
  FocusTargetResponse,
  PricingStatusResponse,
  ProjectOptionDto,
  RunsListResponse,
  SessionContextBreakdownResponse,
  SessionsListResponse,
  StatusResponse,
  StorageCleanupMode,
  StorageCleanupResult,
  StorageStatsResponse,
  SyncWorkspaceResponse,
  TokenActivityQuery,
  TokenActivityResponse,
  WebServerInfoResponse,
  WorkspaceCatalogItemDto,
} from '../protocol'
import {
  extractOptionalRpcKey,
  extractRequiredRpcKey,
  extractRpcKeyValue,
  InsighterWebServer,
  makeRpcError,
  type InsighterRpcDispatcher,
} from '../web/server'
import { OrcaCliCollector, type RawWorktreeInfo, type RunSnapshot } from './collectors/orca-cli'
import { getAgySqliteMode, probeAgySqliteMode } from './collectors/parsers/agy'
import { PricingCatalogManager } from './collectors/pricing-catalog'
import { WorktreeSpaceCollector } from './collectors/worktree-space'
import { defaultGlobalDataDir, GlobalArchiveStore } from './store/global-store'
import { defaultIndexRoots, IndexStore, type IndexRoots } from './store/index-store'
import { LogWatcher, type WatchTarget } from './store/log-watcher'
import { RuntimeTracker } from './store/runtime-tracker'

const VERSION = '0.10.0'
const PLUGIN_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const REFRESH_INTERVAL_MS = 30_000
const BINDINGS_STORAGE_KEY = 'bindings:v1'
const SPACE_HISTORY_STORAGE_KEY = 'spaceHistory:v1'
const PRICING_CACHE_STORAGE_KEY = 'pricingCatalog:v1'
const PERSIST_DEBOUNCE_MS = 1_500
const DEFAULT_SPACE_POLL_SEC = 60
const CONTEXT_CHECK_THROTTLE_MS = 500
const SIDEBAR_PANEL_ID = 'insight'
const PAGE_PANEL_ID = 'insight-page'

let activeDisposables: Array<{ dispose(): void | Promise<void> }> = []

export interface WorkerRuntimeOptions {
  roots?: IndexRoots
  dataDir?: string | null
  cli?: OrcaCliCollector
  worktreeSpace?: WorktreeSpaceCollector
  pricingCatalog?: PricingCatalogManager
  disableTimer?: boolean
  disableWatcher?: boolean
  disablePricingSync?: boolean
  watchDebounceMs?: number
  watchMaxWaitMs?: number
  fallbackPollMs?: number
  statusBarThrottleMs?: number
  webPort?: number
}

function shortPathName(p: string): string {
  const parts = p.split('/').filter(Boolean)
  if (parts.length <= 2) return p
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`
}

function normBranch(b: string | null | undefined): string | null {
  if (!b) return null
  const trimmed = b.trim().replace(/^refs\/heads\//, '')
  return trimmed || null
}

function pathFromWorktreeId(rawId: string | null | undefined): string | null {
  if (!rawId) return null
  const idx = rawId.indexOf('::')
  if (idx < 0) return null
  const tail = rawId.slice(idx + 2)
  return tail.startsWith('/') ? normalizeWorktreePath(tail) : null
}

function normalizeLangPref(raw: unknown): 'auto' | 'zh' | 'en' {
  if (typeof raw !== 'string') return 'auto'
  const v = raw.trim().toLowerCase()
  if (v === 'zh' || v.startsWith('zh-') || v.startsWith('zh_')) return 'zh'
  if (v === 'en' || v.startsWith('en-') || v.startsWith('en_')) return 'en'
  return 'auto'
}

function resolveLocaleTag(tag: string | null | undefined): 'zh' | 'en' {
  if (!tag) return 'en'
  return tag.trim().toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

interface WorkspaceEntry {
  path: string
  name: string
  branch: string | null
}

interface ProjectEntry {
  id: string
  name: string
  kind: 'git' | 'folder'
  path: string | null
  hidden: boolean
}

interface CatalogWorkspaceEntry {
  id: string
  path: string
  name: string
  branch: string | null
  projectId: string | null
  projectName: string | null
  kind: 'worktree' | 'folder'
  statusState: 'working' | 'permission' | 'done' | 'active' | 'inactive' | null
  terminalCount: number
  lastActivityAt: number | null
}

const MAX_ALL_HISTORY_FILES = 6_000

export function createWorkerRuntime(orca: OrcaWorkerApi, options?: WorkerRuntimeOptions): {
  dispose(): Promise<void>
} {
  const roots = options?.roots ?? defaultIndexRoots()
  const effectiveDataDir =
    options?.dataDir !== undefined ? options.dataDir : options?.roots ? null : defaultGlobalDataDir()
  const store = new IndexStore(roots)
  const globalArchive = new GlobalArchiveStore(effectiveDataDir)
  const tracker = new RuntimeTracker()
  const cli = options?.cli ?? new OrcaCliCollector()
  const linkResolver = new RuntimeLinkResolver(cli)
  const worktreeSpace = options?.worktreeSpace ?? new WorktreeSpaceCollector()
  const pricingCatalog = options?.pricingCatalog ?? new PricingCatalogManager()
  const pricingSyncEnabled = !(options?.disablePricingSync ?? options?.disableTimer ?? false)
  const sessionLinks = new Map<string, SessionLinkMeta>()
  const disposables: Array<{ dispose(): void }> = []
  let persistTimer: ReturnType<typeof setTimeout> | null = null
  let spacePersistTimer: ReturnType<typeof setTimeout> | null = null
  let spaceTimer: ReturnType<typeof setInterval> | null = null
  let statusBarThrottleTimer: ReturnType<typeof setTimeout> | null = null
  let agentFallbackTimer: ReturnType<typeof setTimeout> | null = null
  let lastAgentFallbackAt = 0
  let liveStatusRev = 0
  let archiveRev = 0
  let linkRev = 0
  let lastSavedSnapshotVer = 0
  let disposed = false
  let linkNotifyPromise: Promise<unknown> | null = null
  let globalStorageEnabled = true
  let cleanupOnRemove = false
  let hasSeenProjectList = false
  let pricingRev = 0
  let pricingAutoSync = true
  let pricingOverridesJson = '{}'
  let parsedPricingOverrides: PricingOverrideRule[] = []
  let pricingOverridesError: string | null = null
  const statusBarThrottleMs = options?.statusBarThrottleMs ?? 3_000
  const watcherEnabled = !(options?.disableWatcher ?? options?.disableTimer ?? false)

  let historyDays = 14
  let desiredIndexDays = 14
  let expandInFlight: { targetDays: number; promise: Promise<void> } | null = null
  let spacePollIntervalSec = DEFAULT_SPACE_POLL_SEC
  let languagePref: 'auto' | 'zh' | 'en' = 'auto'
  let hostLocale = process.env.LC_ALL || process.env.LANG || 'en'
  let activeProjectId: string | null = null
  let activeWorkspaceId: string | null = null
  let activeWorkspacePath: string | null = null
  let activeWorkspaceName: string | null = null
  let activeWorkspaceBranch: string | null = null
  let watchedSpacePath: string | null = null
  let lastStatusText = 'Insight'

  function effectiveLang(): 'zh' | 'en' {
    return languagePref === 'auto' ? resolveLocaleTag(hostLocale) : languagePref
  }
  let lastContextCheckAt = 0
  let inFlightContextCheck: Promise<boolean> | null = null

  const workspacePathById = new Map<string, WorkspaceEntry>()
  const workspaceLabels = new Map<string, string>()
  const allProjects = new Map<string, ProjectEntry>()
  const worktreeChildrenByPath = new Map<string, Array<{ path: string; label: string }>>()
  const lineageRunWorkspaces = new Map<string, string[]>()
  const overviewCache = new Map<string, OverviewResponse>()
  const activityCache = new Map<string, TokenActivityResponse>()
  const sessionsCache = new Map<string, SessionsListResponse>()
  const sessionCtxCache = new Map<string, SessionContextBreakdownResponse>()
  let allWorkspaces: CatalogWorkspaceEntry[] = []
  let allWorktrees: RawWorktreeInfo[] = []
  let lastChildWorktreesKey = ''

  function getActiveChildWorktrees(): Array<{ path: string; label: string }> {
    if (!activeWorkspacePath) return []
    return worktreeChildrenByPath.get(activeWorkspacePath) ?? []
  }

  function syncActiveChildWorktreesReset(): void {
    const nextKey = getActiveChildWorktrees()
      .map((c) => c.path)
      .join('\n')
    if (nextKey !== lastChildWorktreesKey) {
      lastChildWorktreesKey = nextKey
      store.markRequestsReset()
    }
  }

  function startOrRestartSpaceTimer(): void {
    if (options?.disableTimer) return
    if (spaceTimer) {
      clearInterval(spaceTimer)
      spaceTimer = null
    }
    spaceTimer = setInterval(() => {
      const target = watchedSpacePath ?? activeWorkspacePath
      if (target) void sampleWorktreeSpace(target, true)
    }, spacePollIntervalSec * 1000)
    if (typeof spaceTimer.unref === 'function') spaceTimer.unref()
  }

  async function readSettings(): Promise<void> {
    const prevPollSec = spacePollIntervalSec
    const prevDays = historyDays
    const prevOverrides = pricingOverridesJson
    const prevAutoSync = pricingAutoSync
    const prevGlobalStorage = globalStorageEnabled
    try {
      const all = await orca.settings.get()
      const rawDays = all.historyDays
      if (typeof rawDays === 'number' && Number.isFinite(rawDays)) {
        historyDays = Math.max(1, Math.min(365, Math.round(rawDays)))
      }
      const rawPoll = all.spacePollIntervalSec
      if (typeof rawPoll === 'number' && Number.isFinite(rawPoll)) {
        spacePollIntervalSec = Math.max(15, Math.min(3600, Math.round(rawPoll)))
      }
      languagePref = normalizeLangPref(all.language)
      if (typeof all.pricingAutoSync === 'boolean') {
        pricingAutoSync = all.pricingAutoSync
      }
      if (typeof all.pricingOverridesJson === 'string') {
        pricingOverridesJson = all.pricingOverridesJson
      }
      if (typeof all.globalStorageEnabled === 'boolean') {
        globalStorageEnabled = all.globalStorageEnabled
      }
      if (typeof all.cleanupOnRemove === 'boolean') {
        cleanupOnRemove = all.cleanupOnRemove
      }
    } catch {
      // Keep safe defaults if settings service is temporarily unavailable
    }
    if (globalStorageEnabled !== prevGlobalStorage) {
      archiveRev++
      overviewCache.clear()
      activityCache.clear()
      sessionsCache.clear()
      store.markRequestsReset()
    }
    const parsedOv = parsePricingOverrides(pricingOverridesJson)
    parsedPricingOverrides = parsedOv.rules
    pricingOverridesError = parsedOv.error
    if (pricingOverridesJson !== prevOverrides || pricingAutoSync !== prevAutoSync) {
      pricingRev++
      overviewCache.clear()
      activityCache.clear()
      sessionsCache.clear()
      store.markRequestsReset()
    }
    if (historyDays !== prevDays) {
      desiredIndexDays = Math.max(desiredIndexDays, historyDays)
      overviewCache.clear()
      activityCache.clear()
      sessionsCache.clear()
      store.markRequestsReset()
    }
    if (spaceTimer && spacePollIntervalSec !== prevPollSec) {
      startOrRestartSpaceTimer()
    }
  }

  function getEffectiveFiles(): readonly ParsedSessionFile[] {
    return globalArchive.getMergedFiles(store.getFiles(), globalStorageEnabled)
  }

  function getLiveWorkspacePathSet(): Set<string> {
    const out = new Set<string>()
    for (const ws of allWorkspaces) out.add(ws.path)
    for (const wt of allWorktrees) {
      const norm = normalizeWorktreePath(wt.path)
      if (norm) out.add(norm)
    }
    return out
  }

  function computeCacheStorageBytes(): number {
    try {
      return (
        Buffer.byteLength(JSON.stringify(tracker.exportPersistedBindings()), 'utf8') +
        Buffer.byteLength(JSON.stringify(worktreeSpace.exportHistory()), 'utf8') +
        Buffer.byteLength(JSON.stringify(pricingCatalog.exportCache()), 'utf8')
      )
    } catch {
      return 0
    }
  }

  function getPricingEvalContext() {
    return { index: pricingCatalog.index, overrides: parsedPricingOverrides }
  }

  async function persistPricingCache(): Promise<void> {
    try {
      const payload = pricingCatalog.exportCache()
      await orca.storage.set(
        PRICING_CACHE_STORAGE_KEY,
        payload as unknown as Parameters<typeof orca.storage.set>[1]
      )
    } catch {
      // Non-fatal
    }
  }

  function buildPricingStatusResponse(): PricingStatusResponse {
    return buildPricingStatusDto({
      files: getEffectiveFiles(),
      historyDays,
      index: pricingCatalog.index,
      overrides: parsedPricingOverrides,
      autoSync: pricingAutoSync,
      overridesJson: pricingOverridesJson,
      overridesError: pricingOverridesError,
      meta: pricingCatalog.getMeta(),
    })
  }

  function registerWorkspaceId(id: string | null | undefined, entry: WorkspaceEntry): void {
    if (!id) return
    workspacePathById.set(id, entry)
  }

  function rebuildWorktreeHierarchy(worktrees: readonly RawWorktreeInfo[]): void {
    worktreeChildrenByPath.clear()
    lineageRunWorkspaces.clear()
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
      let arr = lineageRunWorkspaces.get(runId)
      if (!arr) {
        arr = []
        lineageRunWorkspaces.set(runId, arr)
      }
      if (!arr.includes(p)) arr.push(p)
    }

    for (const wt of worktrees) {
      byId.set(wt.id, wt)
      const norm = normalizeWorktreePath(wt.path)
      if (norm) {
        const display = wt.displayName?.trim() || workspaceLabels.get(norm) || shortPathName(norm)
        const branch = normBranch(wt.branch)
        if (wt.displayName?.trim()) workspaceLabels.set(norm, wt.displayName.trim())
        const entry: WorkspaceEntry = { path: norm, name: display, branch }
        registerWorkspaceId(wt.id, entry)
        registerWorkspaceId(wt.instanceId, entry)
        registerWorkspaceId(wt.identity?.key, entry)
        registerWorkspaceId(wt.identity?.instanceId, entry)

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
        worktreeChildrenByPath.set(rootPath, desc)
      }
    }
  }

  function findProjectIdByLongestPath(normPath: string | null): string | null {
    if (!normPath) return null
    let bestId: string | null = null
    let bestLen = -1
    for (const proj of allProjects.values()) {
      if (!proj.path) continue
      if (matchesPathOrSubdir(normPath, proj.path) && proj.path.length > bestLen) {
        bestId = proj.id
        bestLen = proj.path.length
      }
    }
    return bestId
  }

  function resolveProjectIdForWorkspace(
    rawProjectId: string | null | undefined,
    rawProjectName: string | null | undefined,
    normPath: string | null
  ): { projectId: string; projectName: string } {
    if (rawProjectId && allProjects.has(rawProjectId)) {
      return { projectId: rawProjectId, projectName: allProjects.get(rawProjectId)!.name }
    }
    const cleanName = rawProjectName?.trim() || ''
    if (cleanName) {
      const lower = cleanName.toLowerCase()
      for (const proj of allProjects.values()) {
        if (proj.name.toLowerCase() === lower) {
          return { projectId: proj.id, projectName: proj.name }
        }
      }
    }
    const byPath = findProjectIdByLongestPath(normPath)
    if (byPath) {
      return { projectId: byPath, projectName: allProjects.get(byPath)!.name }
    }
    if (cleanName) {
      return { projectId: `synthetic:${cleanName.toLowerCase()}`, projectName: cleanName }
    }
    return { projectId: UNASSIGNED_PROJECT_ID, projectName: 'Other' }
  }

  function recomputeActiveProjectId(): void {
    let nextProjId: string | null = null
    if (activeWorkspaceId) {
      const byId = allWorkspaces.find((w) => w.id === activeWorkspaceId)
      if (byId?.projectId) nextProjId = byId.projectId
    }
    if (!nextProjId && activeWorkspacePath) {
      const byPath = allWorkspaces.find((w) => w.path === activeWorkspacePath)
      if (byPath?.projectId) nextProjId = byPath.projectId
      else nextProjId = findProjectIdByLongestPath(activeWorkspacePath)
    }
    activeProjectId = nextProjId
  }

  function buildCatalogResponse(): CatalogResponse {
    const fileCwds = new Map<string, { lastActivityAt: number; count: number }>()
    for (const f of getEffectiveFiles()) {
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

    const wsItems: WorkspaceCatalogItemDto[] = []
    const seenPaths = new Set<string>()
    const projMeta = new Map<
      string,
      { id: string; name: string; kind: 'git' | 'folder' | 'other'; path: string | null; hidden: boolean; wsCount: number; activeCount: number; hasActivity: boolean }
    >()

    for (const proj of allProjects.values()) {
      projMeta.set(proj.id, {
        id: proj.id,
        name: proj.name,
        kind: proj.kind,
        path: proj.path,
        hidden: proj.hidden,
        wsCount: 0,
        activeCount: 0,
        hasActivity: false,
      })
    }

    const archivedWsByPath = new Map(
      globalStorageEnabled ? globalArchive.getRegisteredWorkspaces().map((w) => [w.path, w]) : []
    )
    const archivedProjById = new Map(
      globalStorageEnabled ? globalArchive.getRegisteredProjects().map((p) => [p.id, p]) : []
    )

    const ensureProjBucket = (id: string, name: string, kind: 'git' | 'folder' | 'other' = 'other') => {
      let b = projMeta.get(id)
      if (!b) {
        const archP = archivedProjById.get(id)
        b = {
          id,
          name: archP?.name ?? name,
          kind: archP?.kind ?? kind,
          path: archP?.path ?? null,
          hidden: false,
          wsCount: 0,
          activeCount: 0,
          hasActivity: false,
        }
        projMeta.set(id, b)
      }
      return b
    }

    for (const ws of allWorkspaces) {
      if (seenPaths.has(ws.path)) continue
      seenPaths.add(ws.path)
      const resolved = resolveProjectIdForWorkspace(ws.projectId, ws.projectName, ws.path)
      const isActive = Boolean(activeWorkspacePath && ws.path === activeWorkspacePath)
      const fileInfo = fileCwds.get(ws.path)
      const lastAct = Math.max(ws.lastActivityAt ?? 0, fileInfo?.lastActivityAt ?? 0) || null
      wsItems.push({
        id: ws.id,
        projectId: resolved.projectId,
        projectName: resolved.projectName,
        name: ws.name,
        kind: ws.kind,
        path: ws.path,
        branch: ws.branch,
        isActive,
        statusState: ws.statusState,
        terminalCount: ws.terminalCount,
        lastActivityAt: lastAct,
      })
      const pb = ensureProjBucket(resolved.projectId, resolved.projectName, resolved.projectId === UNASSIGNED_PROJECT_ID ? 'other' : 'folder')
      pb.wsCount++
      if (ws.statusState === 'working' || ws.statusState === 'permission') pb.activeCount++
      if (fileInfo || isActive) pb.hasActivity = true
    }

    for (const [cwd, info] of fileCwds.entries()) {
      if (seenPaths.has(cwd)) continue
      seenPaths.add(cwd)
      const archWs = archivedWsByPath.get(cwd)
      const matchedProjId = archWs?.projectId ?? findProjectIdByLongestPath(cwd)
      const projId = matchedProjId ?? UNASSIGNED_PROJECT_ID
      const projName =
        archWs?.projectName ??
        (matchedProjId
          ? allProjects.get(matchedProjId)?.name ?? archivedProjById.get(matchedProjId)?.name ?? 'Other'
          : 'Other')
      const isActive = Boolean(activeWorkspacePath && cwd === activeWorkspacePath)
      wsItems.push({
        id: archWs?.id ?? `discovered:${cwd}`,
        projectId: projId,
        projectName: projName,
        name: archWs?.name ?? workspaceLabels.get(cwd) ?? shortPathName(cwd),
        kind: archWs?.kind ?? 'discovered',
        path: cwd,
        branch: archWs?.branch ?? null,
        isActive,
        statusState: null,
        terminalCount: 0,
        lastActivityAt: info.lastActivityAt,
      })
      const pb = ensureProjBucket(projId, projName, projId === UNASSIGNED_PROJECT_ID ? 'other' : 'folder')
      pb.wsCount++
      pb.hasActivity = true
    }

    const statusRank = (s: WorkspaceCatalogItemDto['statusState']): number => {
      if (s === 'working') return 0
      if (s === 'permission') return 1
      if (s === 'active') return 2
      if (s === 'done') return 3
      return 4
    }
    wsItems.sort(
      (a, b) =>
        (a.isActive ? 0 : 1) - (b.isActive ? 0 : 1) ||
        statusRank(a.statusState) - statusRank(b.statusState) ||
        (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) ||
        a.name.localeCompare(b.name)
    )

    const projects: ProjectOptionDto[] = []
    for (const p of projMeta.values()) {
      if (p.id === UNASSIGNED_PROJECT_ID && p.wsCount === 0) continue
      if (p.hidden && p.id !== activeProjectId && !p.hasActivity) continue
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
        (a.id === activeProjectId ? 0 : 1) - (b.id === activeProjectId ? 0 : 1) ||
        (a.id === UNASSIGNED_PROJECT_ID ? 1 : 0) - (b.id === UNASSIGNED_PROJECT_ID ? 1 : 0) ||
        b.activeCount - a.activeCount ||
        a.name.localeCompare(b.name)
    )

    return {
      generatedAt: Date.now(),
      activeProjectId,
      activeWorkspacePath,
      activeWorkspaceName,
      activeWorkspaceBranch,
      projects,
      workspaces: wsItems,
    }
  }

  function resolveScopeMeta(input?: {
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
    const requestedWs = normalizeWorktreePath(input?.workspacePath)
    const requestedProjId = input?.projectId?.trim() || null
    const requestedScope = input?.scope

    if (requestedScope === 'all') {
      return {
        scope: 'all',
        selectedProjectId: null,
        selectedWorkspacePath: null,
        childWorktrees: [],
        projectRootPaths: [],
      }
    }

    if (requestedScope === 'project' && requestedProjId) {
      if (requestedProjId === UNASSIGNED_PROJECT_ID) {
        const excludeSet = new Set<string>()
        for (const proj of allProjects.values()) {
          if (proj.path) excludeSet.add(proj.path)
        }
        for (const ws of allWorkspaces) {
          if (ws.path) excludeSet.add(ws.path)
        }
        if (globalStorageEnabled) {
          for (const proj of globalArchive.getRegisteredProjects()) {
            if (proj.path) excludeSet.add(proj.path)
          }
          for (const ws of globalArchive.getRegisteredWorkspaces()) {
            if (ws.path) excludeSet.add(ws.path)
          }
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
      const proj = allProjects.get(requestedProjId)
      if (proj?.path) rootSet.add(proj.path)
      for (const ws of allWorkspaces) {
        const resolved = resolveProjectIdForWorkspace(ws.projectId, ws.projectName, ws.path)
        if (resolved.projectId !== requestedProjId) continue
        rootSet.add(ws.path)
        for (const ch of worktreeChildrenByPath.get(ws.path) ?? []) {
          rootSet.add(ch.path)
        }
      }
      if (globalStorageEnabled) {
        for (const p of globalArchive.getRegisteredWorkspacePathsForProject(requestedProjId)) {
          rootSet.add(p)
        }
      }
      if (rootSet.size === 0) {
        return {
          scope: 'project',
          selectedProjectId: requestedProjId,
          selectedWorkspacePath: null,
          childWorktrees: [],
          projectRootPaths: [],
        }
      }
      return {
        scope: 'project',
        selectedProjectId: requestedProjId,
        selectedWorkspacePath: null,
        childWorktrees: [],
        projectRootPaths: [...rootSet],
      }
    }

    const effectiveWsPath = requestedWs ?? activeWorkspacePath
    if (effectiveWsPath) {
      const wsEntry = allWorkspaces.find((w) => w.path === effectiveWsPath)
      const projId = wsEntry
        ? resolveProjectIdForWorkspace(wsEntry.projectId, wsEntry.projectName, wsEntry.path).projectId
        : findProjectIdByLongestPath(effectiveWsPath) ?? activeProjectId
      return {
        scope: 'workspace',
        selectedProjectId: requestedProjId ?? projId,
        selectedWorkspacePath: effectiveWsPath,
        childWorktrees: worktreeChildrenByPath.get(effectiveWsPath) ?? [],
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

  async function refreshWorkspaceMap(forceCli = false): Promise<void> {
    workspacePathById.clear()
    workspaceLabels.clear()
    allProjects.clear()
    allWorkspaces = []

    let projectListOk = false
    if (orca.host.has('project.list')) {
      try {
        const pRes = await orca.host.call('project.list', {})
        projectListOk = true
        for (const p of pRes.projects ?? []) {
          const norm = normalizeWorktreePath(p.path)
          allProjects.set(p.id, {
            id: p.id,
            name: p.name?.trim() || (norm ? shortPathName(norm) : p.id),
            kind: p.kind === 'folder' ? 'folder' : 'git',
            path: norm,
            hidden: Boolean(p.hidden),
          })
        }
      } catch {
        // Ignore transient host errors
      }
    }

    if (orca.host.has('workspace.list')) {
      let workspacesRaw: Array<{
        id: string
        kind?: 'worktree' | 'folder'
        name?: string
        project?: string | null
        projectId?: string | null
        path: string
        branch: string | null
        status?: {
          state: 'working' | 'permission' | 'done' | 'active' | 'inactive'
          unread: boolean
          terminalCount: number
          lastActivityAt: number | null
        }
      }> = []
      try {
        const res = await orca.host.call('workspace.list', { includeStatus: true })
        workspacesRaw = res.workspaces ?? []
      } catch {
        try {
          const res = await orca.host.call('workspace.list', {})
          workspacesRaw = res.workspaces ?? []
        } catch {
          // Ignore transient host errors
        }
      }
      for (const ws of workspacesRaw) {
        const norm = normalizeWorktreePath(ws.path)
        if (!norm) continue
        const branch = normBranch(ws.branch)
        const name = ws.name?.trim() || shortPathName(norm)
        const resolved = resolveProjectIdForWorkspace(ws.projectId, ws.project, norm)
        allWorkspaces.push({
          id: ws.id,
          path: norm,
          name,
          branch,
          projectId: resolved.projectId,
          projectName: resolved.projectName,
          kind: ws.kind === 'folder' ? 'folder' : 'worktree',
          statusState: ws.status?.state ?? null,
          terminalCount: ws.status?.terminalCount ?? 0,
          lastActivityAt: ws.status?.lastActivityAt ?? null,
        })
        workspacePathById.set(ws.id, { path: norm, name, branch })
        if (ws.name?.trim()) workspaceLabels.set(norm, ws.name.trim())
      }
    }

    try {
      const wtRes = await cli.listWorktrees(forceCli)
      allWorktrees = wtRes.worktrees
      if (wtRes.worktrees.length > 0) {
        rebuildWorktreeHierarchy(wtRes.worktrees)
      } else {
        worktreeChildrenByPath.clear()
        lineageRunWorkspaces.clear()
      }
    } catch {
      // Keep previous hierarchy on transient CLI errors
    }

    if (activeWorkspaceId) {
      const found = workspacePathById.get(activeWorkspaceId)
      if (found) {
        activeWorkspacePath = found.path
        activeWorkspaceName = found.name
        if (!activeWorkspaceBranch) activeWorkspaceBranch = found.branch
      }
    }
    if (projectListOk || allWorkspaces.length > 0) {
      const regRes = globalArchive.syncRegistry(
        [...allProjects.values()],
        allWorkspaces.map((w) => {
          const resolved = resolveProjectIdForWorkspace(w.projectId, w.projectName, w.path)
          return {
            id: w.id,
            path: w.path,
            name: w.name,
            branch: w.branch,
            projectId: resolved.projectId,
            projectName: resolved.projectName,
            kind: w.kind,
          }
        }),
        {
          projectListAuthoritative: projectListOk && (hasSeenProjectList || allProjects.size > 0),
          cleanupOnRemove,
        }
      )
      if (projectListOk) hasSeenProjectList = true
      if (regRes.purgedPaths.length > 0) {
        archiveRev++
        for (const p of regRes.purgedPaths) worktreeSpace.removePath(p)
        schedulePersistSpaceHistory()
        overviewCache.clear()
        activityCache.clear()
        sessionsCache.clear()
        store.markRequestsReset()
      }
    }

    recomputeActiveProjectId()
    syncActiveChildWorktreesReset()
  }

  function resolveFallbackEntry(branch: string | null, displayName: string | null): WorkspaceEntry | null {
    const candidates: WorkspaceEntry[] = []
    const seen = new Set<string>()
    const addCand = (p: string | null, name: string | null | undefined, br: string | null) => {
      if (!p || seen.has(p)) return
      seen.add(p)
      candidates.push({ path: p, name: name?.trim() || shortPathName(p), branch: br })
    }
    for (const ws of allWorkspaces) addCand(ws.path, ws.name, ws.branch)
    for (const wt of allWorktrees) addCand(normalizeWorktreePath(wt.path), wt.displayName, normBranch(wt.branch))

    if (branch && displayName) {
      const both = candidates.filter((c) => c.branch === branch && c.name === displayName)
      if (both.length === 1) return both[0]
    }
    if (branch && branch !== 'main' && branch !== 'master') {
      const byBranch = candidates.filter((c) => c.branch === branch)
      if (byBranch.length === 1) return byBranch[0]
    }
    if (displayName) {
      const byName = candidates.filter((c) => c.name === displayName)
      if (byName.length === 1) return byName[0]
    }
    return null
  }

  async function syncActiveWorkspaceFromContext(
    context: { workspaceId?: string; branch?: string; displayName?: string } | null
  ): Promise<boolean> {
    const nextId = context?.workspaceId?.trim() || null
    const ctxName = context?.displayName?.trim() || null
    const ctxBranch = normBranch(context?.branch)

    let nextPath: string | null = null
    let mapped: WorkspaceEntry | null = null

    if (context) {
      if (nextId) {
        mapped = workspacePathById.get(nextId) ?? null
        if (!mapped) {
          await refreshWorkspaceMap(false)
          mapped = workspacePathById.get(nextId) ?? null
        }
        if (mapped) nextPath = mapped.path
      }
      if (!nextPath && nextId) {
        nextPath = pathFromWorktreeId(nextId)
      }
      if (!nextPath) {
        const fb = resolveFallbackEntry(ctxBranch, ctxName)
        if (fb) {
          mapped = fb
          nextPath = fb.path
        }
      }
    }

    const nextName = context
      ? ctxName ?? mapped?.name ?? (nextPath ? workspaceLabels.get(nextPath) ?? shortPathName(nextPath) : null)
      : null
    const nextBranch = context ? ctxBranch ?? mapped?.branch ?? null : null

    const changed =
      nextId !== activeWorkspaceId ||
      nextPath !== activeWorkspacePath ||
      nextName !== activeWorkspaceName ||
      nextBranch !== activeWorkspaceBranch

    const prevPath = activeWorkspacePath
    activeWorkspaceId = nextId
    activeWorkspacePath = nextPath
    activeWorkspaceName = nextName
    activeWorkspaceBranch = nextBranch
    recomputeActiveProjectId()
    if (changed) watchedSpacePath = activeWorkspacePath
    if (nextPath !== prevPath) {
      lastChildWorktreesKey = getActiveChildWorktrees()
        .map((c) => c.path)
        .join('\n')
      store.markRequestsReset()
    }
    return changed
  }

  async function ensureActiveWorkspaceFresh(notifyOnChange = true): Promise<boolean> {
    if (!orca.host.has('workspace.readContext')) return false
    const now = Date.now()
    if (inFlightContextCheck) return inFlightContextCheck
    if (now - lastContextCheckAt < CONTEXT_CHECK_THROTTLE_MS) return false

    lastContextCheckAt = now
    const promise = (async () => {
      try {
        const ctx = await orca.host.call('workspace.readContext', {})
        const changed = await syncActiveWorkspaceFromContext(ctx)
        if (changed) {
          void updateStatusBar()
          if (notifyOnChange) notifyPanels('workspace')
          if (!options?.disableTimer && activeWorkspacePath) {
            void sampleWorktreeSpace(activeWorkspacePath, false)
          }
        }
        return changed
      } catch {
        return false
      } finally {
        if (inFlightContextCheck === promise) inFlightContextCheck = null
      }
    })()
    inFlightContextCheck = promise
    return promise
  }

  function persistCompletedRunSnapshotsIfChanged(): void {
    if (!globalStorageEnabled) return
    if (cli.snapshotCacheVersion === lastSavedSnapshotVer) return
    lastSavedSnapshotVer = cli.snapshotCacheVersion
    globalArchive.saveRunSnapshots(cli.exportCompletedSnapshots())
  }

  async function resolveWorkerSessionLinks(force = false, nowMs?: number, knownSnapshot?: RunSnapshot) {
    const prevLinkRev = linkResolver.revision
    const resolved = await linkResolver.resolve({
      files: getEffectiveFiles(),
      bindings: tracker.snapshot(),
      pricing: getPricingEvalContext(),
      knownSnapshot,
      force,
      ...(nowMs !== undefined ? { nowMs } : {}),
    })
    if (linkResolver.revision !== prevLinkRev) {
      linkRev++
      sessionsCache.clear()
    }
    persistCompletedRunSnapshotsIfChanged()
    sessionLinks.clear()
    for (const [sid, meta] of resolved.links.entries()) {
      sessionLinks.set(sid, meta)
    }
    return resolved
  }

  async function ensureHistoryForRange(
    range: DateRangePreset | undefined,
    awaitBudgetMs: number
  ): Promise<boolean> {
    const neededDays = range === 'all' ? 365 : range === '30d' ? 31 : 0
    if (neededDays === 0) return false
    if (neededDays <= Math.max(historyDays, store.indexedDays)) return false

    if (!expandInFlight || expandInFlight.targetDays < neededDays) {
      desiredIndexDays = Math.max(desiredIndexDays, neededDays)
      const targetDays = desiredIndexDays
      const maxFiles = targetDays >= 365 ? MAX_ALL_HISTORY_FILES : undefined
      const task = (async () => {
        try {
          const res = await store.refresh(targetDays, { force: false, maxFiles })
          if (res.changed) {
            overviewCache.clear()
            activityCache.clear()
            sessionsCache.clear()
            await updateStatusBar()
            notifyPanels('scan', { requestsChanged: res.requestsChanged })
          }
        } catch {
          // Non-fatal background expansion error
        }
      })()
      const tracked = { targetDays, promise: task }
      expandInFlight = tracked
      void task.finally(() => {
        if (expandInFlight === tracked) expandInFlight = null
      })
    }

    const active = expandInFlight
    if (active && awaitBudgetMs > 0) {
      let timer: ReturnType<typeof setTimeout> | null = null
      await Promise.race([
        active.promise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, awaitBudgetMs)
          if (typeof timer.unref === 'function') timer.unref()
        }),
      ])
      if (timer) clearTimeout(timer)
    }
    return Boolean(expandInFlight && expandInFlight.targetDays >= neededDays)
  }

  function buildOverview(query?: OverviewQuery, expandingHistory = false): OverviewResponse {
    const scopeMeta = resolveScopeMeta(query)
    const timeBucket = Math.floor(Date.now() / 30_000)
    const effFiles = getEffectiveFiles()
    const cacheKey = `${store.revision}|${archiveRev}|${liveStatusRev}|${pricingRev}|${pricingCatalog.revision}|${timeBucket}|${historyDays}|${store.indexedDays}|${expandingHistory ? 1 : 0}|${scopeMeta.scope}|${scopeMeta.selectedProjectId ?? ''}|${scopeMeta.selectedWorkspacePath ?? ''}|${scopeMeta.projectRootPaths.length}|${activeWorkspacePath ?? ''}|${JSON.stringify(query ?? {})}`
    const cached = overviewCache.get(cacheKey)
    if (cached) {
      overviewCache.delete(cacheKey)
      overviewCache.set(cacheKey, cached)
      return cached
    }
    const res = computeOverview(effFiles, query, {
      historyDays,
      activeProjectId,
      selectedProjectId: scopeMeta.selectedProjectId,
      selectedWorkspacePath: scopeMeta.selectedWorkspacePath,
      projectRootPaths: scopeMeta.projectRootPaths,
      excludeRootPaths: scopeMeta.excludeRootPaths,
      activeWorkspacePath,
      activeWorkspaceName,
      activeWorkspaceBranch,
      childWorktrees: scopeMeta.childWorktrees,
      workspaceLabels,
      sessionLiveStatuses: tracker.snapshot().latestStatusBySession,
      pricing: getPricingEvalContext(),
      expandingHistory,
      indexedDays: Math.max(historyDays, store.indexedDays),
      indexing: {
        inProgress: store.inProgress,
        lastScanAt: store.lastScanAt,
        lastScanMs: store.lastScanMs,
        fileCount: effFiles.length,
        cacheHits: store.lastCacheHits,
      },
    })
    overviewCache.set(cacheKey, res)
    while (overviewCache.size > 16) {
      const oldest = overviewCache.keys().next().value
      if (oldest === undefined) break
      overviewCache.delete(oldest)
    }
    return res
  }

  function buildTokenActivity(query?: TokenActivityQuery, expandingHistory = false): TokenActivityResponse {
    const scopeMeta = resolveScopeMeta(query)
    const timeBucket = Math.floor(Date.now() / 30_000)
    const cacheKey = `${store.revision}|${archiveRev}|${pricingRev}|${pricingCatalog.revision}|${timeBucket}|${historyDays}|${store.indexedDays}|${expandingHistory ? 1 : 0}|${scopeMeta.scope}|${scopeMeta.selectedProjectId ?? ''}|${scopeMeta.selectedWorkspacePath ?? ''}|${scopeMeta.projectRootPaths.length}|${JSON.stringify(query ?? {})}`
    const cached = activityCache.get(cacheKey)
    if (cached) {
      activityCache.delete(cacheKey)
      activityCache.set(cacheKey, cached)
      return cached
    }
    const res = computeTokenActivity(getEffectiveFiles(), query, {
      historyDays,
      activeWorkspacePath,
      selectedWorkspacePath: scopeMeta.selectedWorkspacePath,
      childWorktreePaths: scopeMeta.childWorktrees.map((c) => c.path),
      projectRootPaths: scopeMeta.projectRootPaths,
      excludeRootPaths: scopeMeta.excludeRootPaths,
      pricing: getPricingEvalContext(),
      expandingHistory,
      indexedDays: Math.max(historyDays, store.indexedDays),
    })
    activityCache.set(cacheKey, res)
    while (activityCache.size > 16) {
      const oldest = activityCache.keys().next().value
      if (oldest === undefined) break
      activityCache.delete(oldest)
    }
    return res
  }

  function clearStatusBarThrottleTimer(): void {
    if (statusBarThrottleTimer) {
      clearTimeout(statusBarThrottleTimer)
      statusBarThrottleTimer = null
    }
  }

  function scheduleThrottledStatusBarUpdate(): void {
    if (statusBarThrottleTimer) return
    statusBarThrottleTimer = setTimeout(() => {
      statusBarThrottleTimer = null
      void updateStatusBar()
    }, statusBarThrottleMs)
    if (typeof statusBarThrottleTimer.unref === 'function') statusBarThrottleTimer.unref()
  }

  function scheduleAgentFallbackScan(): void {
    if (agentFallbackTimer) return
    const elapsed = Date.now() - lastAgentFallbackAt
    const delay = elapsed >= 3_000 ? 400 : Math.max(400, 3_000 - elapsed)
    agentFallbackTimer = setTimeout(() => {
      agentFallbackTimer = null
      lastAgentFallbackAt = Date.now()
      void runRefresh(false, 'scan')
    }, delay)
    if (typeof agentFallbackTimer.unref === 'function') agentFallbackTimer.unref()
  }

  async function updateStatusBar(): Promise<string> {
    clearStatusBarThrottleTimer()
    const overview = buildOverview({ scope: activeWorkspacePath ? 'workspace' : 'all' })
    const summary = formatStatusBarSummary(overview, effectiveLang())
    lastStatusText = summary.text
    if (orca.host.has('statusBar.update')) {
      try {
        await orca.host.call('statusBar.update', {
          id: 'summary',
          text: summary.text,
          icon: 'gauge',
          tone: 'neutral',
          tooltip: summary.tooltip,
        })
      } catch {
        // Non-desktop / headless hosts may ignore status bar updates
      }
    }
    return summary.text
  }

  const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
  const webEventListeners = new Set<(event: string, payload: unknown) => void>()
  let webServer: InsighterWebServer | null = null

  function emitWebEvent(event: string, payload: unknown): void {
    for (const listener of webEventListeners) {
      try {
        listener(event, payload)
      } catch {
        // Ignore individual listener errors
      }
    }
  }

  function notifyPanels(
    reason: 'scan' | 'workspace' | 'settings' | 'space' | 'watch' | 'agent' | 'links',
    opts?: { requestsChanged?: boolean }
  ): void {
    const payload = {
      reason,
      timestamp: Date.now(),
      statusBarText: lastStatusText,
      revision: store.requestsRevision,
      requestsChanged: opts?.requestsChanged ?? (reason !== 'space' && reason !== 'links'),
    }
    orca.panels.post('insight.updated', payload)
    emitWebEvent('insight.updated', payload)
  }

  async function runIncrementalRefresh(targets: WatchTarget[], reason: 'watch' | 'agent') {
    const res = await store.refreshFiles(targets, Math.max(historyDays, desiredIndexDays))
    if (!res.changed) return res
    if (globalArchive.ingestLiveFiles(store.getFiles(), globalStorageEnabled)) {
      archiveRev++
    }
    overviewCache.clear()
    activityCache.clear()
    sessionsCache.clear()
    scheduleThrottledStatusBarUpdate()
    notifyPanels(reason, { requestsChanged: res.requestsChanged })
    return res
  }

  async function runRefresh(force = false, reason: 'scan' | 'settings' = 'scan') {
    const isFirstScan = store.lastScanAt === null
    const prevFiles = store.getFiles().length
    const prevRev = store.revision
    const prevReqRev = store.requestsRevision
    if (force) {
      desiredIndexDays = historyDays
      globalArchive.clearSuppressionOnRebuild()
      linkResolver.invalidate()
    }
    const scanDays = force ? historyDays : Math.max(historyDays, desiredIndexDays)
    const maxFiles = scanDays >= 365 ? MAX_ALL_HISTORY_FILES : undefined
    const res = await store.refresh(scanDays, { force, maxFiles })
    const ingested = globalArchive.ingestLiveFiles(store.getFiles(), globalStorageEnabled)
    if (ingested) archiveRev++
    const changed =
      isFirstScan || force || reason === 'settings' || ingested || store.revision !== prevRev || res.fileCount !== prevFiles
    const requestsChanged =
      isFirstScan || force || reason === 'settings' || ingested || store.requestsRevision !== prevReqRev || res.requestsChanged
    if (changed) {
      overviewCache.clear()
      activityCache.clear()
      sessionsCache.clear()
      clearStatusBarThrottleTimer()
      await updateStatusBar()
      notifyPanels(reason, { requestsChanged })
    }
    return res
  }

  const logWatcher = new LogWatcher(roots, {
    debounceMs: options?.watchDebounceMs,
    maxWaitMs: options?.watchMaxWaitMs,
    onBatch: (targets) => {
      void runIncrementalRefresh(targets, 'watch')
    },
    onFallbackScan: () => {
      void runRefresh(false, 'scan')
    },
  })

  function schedulePersistBindings(): void {
    if (persistTimer) return
    persistTimer = setTimeout(() => {
      persistTimer = null
      const payload = tracker.exportPersistedBindings()
      void orca.storage.set(BINDINGS_STORAGE_KEY, payload as unknown as Parameters<typeof orca.storage.set>[1]).catch(() => {
        // Non-fatal: bindings remain active in memory
      })
    }, PERSIST_DEBOUNCE_MS)
    if (typeof persistTimer.unref === 'function') persistTimer.unref()
  }

  function schedulePersistSpaceHistory(): void {
    if (spacePersistTimer) return
    spacePersistTimer = setTimeout(() => {
      spacePersistTimer = null
      const payload = worktreeSpace.exportHistory()
      void orca.storage.set(SPACE_HISTORY_STORAGE_KEY, payload as unknown as Parameters<typeof orca.storage.set>[1]).catch(() => {
        // Non-fatal: history remains active in memory
      })
    }, PERSIST_DEBOUNCE_MS)
    if (typeof spacePersistTimer.unref === 'function') spacePersistTimer.unref()
  }

  async function sampleWorktreeSpace(targetPath: string | null, force = true): Promise<void> {
    if (!targetPath) return
    try {
      await worktreeSpace.measure(targetPath, {
        includeDisk: true,
        force,
        pollIntervalSec: spacePollIntervalSec,
      })
      schedulePersistSpaceHistory()
      notifyPanels('space')
    } catch {
      // Non-fatal background sampling failure
    }
  }

  // Layer 1 hooks (<1ms, strictly non-blocking, onError: "pass").
  disposables.push(
    orca.hooks.on('agent.launch.before', (event, next) => {
      const nextEnv = tracker.recordLaunch(event)
      return next({ ...event, env: nextEnv })
    }),
    orca.hooks.on('agent.prompt.before', (event, next) => {
      if (tracker.recordPrompt(event)) {
        store.markRequestsReset()
        schedulePersistBindings()
      }
      return next(event)
    })
  )

  disposables.push(
    orca.events.on('workspace.changed', async ({ context }) => {
      const changed = await syncActiveWorkspaceFromContext(context)
      if (changed) {
        await updateStatusBar()
        notifyPanels('workspace')
        if (!options?.disableTimer && activeWorkspacePath) {
          void sampleWorktreeSpace(activeWorkspacePath, false)
        }
      }
    }),
    orca.events.on('workspace.created', async (payload) => {
      if (payload?.path) {
        globalArchive.unpurgeWorkspacePath(payload.path)
      }
      await refreshWorkspaceMap(true)
    }),
    orca.events.on('workspace.removed', async (payload) => {
      const removedPath = normalizeWorktreePath(payload?.path)
      if (removedPath) {
        if (cleanupOnRemove) {
          globalArchive.purgeWorkspacePath(removedPath, true)
          await globalArchive.flushNow()
          worktreeSpace.removePath(removedPath)
          schedulePersistSpaceHistory()
          archiveRev++
          overviewCache.clear()
          activityCache.clear()
          sessionsCache.clear()
          store.markRequestsReset()
        } else {
          globalArchive.markWorkspaceRemoved(removedPath)
        }
      }
      await refreshWorkspaceMap(true)
      notifyPanels('workspace')
    }),
    orca.events.on('agent.status.changed', (payload) => {
      liveStatusRev++
      const promoted = tracker.recordStatusChanged(payload)
      if (promoted) {
        store.markRequestsReset()
        schedulePersistBindings()
      }
      const knownFile = payload.sessionId ? store.findFileBySession(payload.sessionId) : null
      if (knownFile) {
        logWatcher.enqueuePath(knownFile.filePath, knownFile.provider)
      } else if (
        !(options?.disableTimer && (options?.disableWatcher ?? true)) &&
        (payload.state === 'done' || payload.state === 'waiting' || payload.state === 'blocked')
      ) {
        scheduleAgentFallbackScan()
      }
      notifyPanels('agent', { requestsChanged: promoted })
    })
  )

  disposables.push(
    orca.settings.onDidChange(async (change) => {
      emitWebEvent('settings.changed', change ?? { key: '' })
      await readSettings()
      await runRefresh(false, 'settings')
    })
  )

  if (typeof orca.storage?.onDidChange === 'function') {
    disposables.push(
      orca.storage.onDidChange((change) => {
        emitWebEvent('storage.changed', change ?? { key: '' })
      })
    )
  }

  disposables.push(
    orca.commands.register('open-panel', async () => {
      try {
        await cli.openPluginPanel(PAGE_PANEL_ID)
      } catch {
        // Best-effort in headless / test environments
      }
      await updateStatusBar()
      return lastStatusText
    })
  )

  function handlePanel<K extends keyof PluginRequests>(
    name: K,
    handler: (
      input: PluginRequestInput<K>,
      context: PanelRequestContext
    ) => PluginRequestOutput<K> | Promise<PluginRequestOutput<K>>
  ): { dispose(): void } {
    rpcHandlers.set(name, (input) =>
      Promise.resolve(
        handler(input as PluginRequestInput<K>, {
          panel: { id: 'standalone-web', surface: 'panel', contributionId: 'insight' },
          signal: new AbortController().signal,
        })
      )
    )
    return orca.panels.handle(name, handler)
  }

  const webDispatcher: InsighterRpcDispatcher = {
    async dispatch(name: string, input: unknown): Promise<unknown> {
      const handler = rpcHandlers.get(name)
      if (handler) {
        return await handler(input)
      }
      if (name === 'settings.get') {
        const key = extractOptionalRpcKey(input)
        if (key !== null) {
          const val = await orca.settings.get(key)
          return val === undefined ? null : val
        }
        return await orca.settings.get()
      }
      if (name === 'settings.set') {
        const { key, value } = extractRpcKeyValue<JsonValue>(input)
        await orca.settings.set(key, value)
        return { ok: true }
      }
      if (name === 'storage.get') {
        const key = extractRequiredRpcKey(input)
        return await orca.storage.get(key)
      }
      if (name === 'storage.set') {
        const { key, value } = extractRpcKeyValue<JsonValue>(input)
        await orca.storage.set(key, value)
        return { ok: true }
      }
      if (name === 'storage.delete') {
        const key = extractRequiredRpcKey(input)
        await orca.storage.delete(key)
        return { ok: true }
      }
      if (name === 'storage.keys') {
        return await orca.storage.keys()
      }
      throw makeRpcError('unknown_method', `Unknown RPC method: ${name}`)
    },
    subscribe(listener) {
      webEventListeners.add(listener)
      return () => {
        webEventListeners.delete(listener)
      }
    },
  }

  let pendingPageSync: { sync: PageSync; expiresAt: number } | null = null
  function panelCapabilities() {
    const writable = orca.grantedCapabilities.includes('workspace:write')
    return {
      canFocusTerminal: writable && orca.host.has('terminal.focus'),
      canOpenWorkspace: writable && orca.host.has('workspace.open'),
    }
  }

  async function focusTarget(input: FocusTargetInput): Promise<FocusTargetResponse> {
    const failed = (reason: string): FocusTargetResponse => ({ ok: false, mode: 'none', reason })
    if (!orca.grantedCapabilities.includes('workspace:write')) return failed('capability_denied')
    const { canFocusTerminal, canOpenWorkspace } = panelCapabilities()
    const sid = typeof input?.sessionId === 'string' ? input.sessionId.trim() : ''
    const path = typeof input?.workspacePath === 'string' ? normalizeWorktreePath(input.workspacePath) : null
    const candidates = new Set<string>()
    if (typeof input?.terminalId === 'string' && input.terminalId.trim()) candidates.add(input.terminalId.trim())
    if (sid) {
      for (const [terminal, session] of tracker.snapshot().terminalToSession) {
        if (session === sid) candidates.add(terminal)
      }
    }
    function denied(error: unknown) {
      const code = (error as { code?: string })?.code
      return code === 'capability_denied' || code === 'not_permitted' ? code : null
    }
    async function tryTerminal(terminalId: string): Promise<FocusTargetResponse | null> {
      try {
        const result = await orca.host.call('terminal.focus', { terminalId })
        if (result.focused) return { ok: true, mode: 'terminal', terminalId }
      } catch (error) {
        const reason = denied(error)
        if (reason) return failed(reason)
      }
      return null
    }
    try {
      if (canFocusTerminal) {
        for (const terminal of candidates) {
          const focused = await tryTerminal(terminal)
          if (focused) return focused
        }
      }
      let workspaceId: string | undefined
      if (path && orca.host.has('workspace.list')) {
        const { workspaces } = await orca.host.call('workspace.list', {})
        workspaceId = workspaces.find(w => normalizeWorktreePath(w.path) === path)?.id
      }
      if (sid && canFocusTerminal && orca.host.has('agents.list')) {
        try {
          const { agents } = await orca.host.call('agents.list', workspaceId ? { workspaceId } : {})
          for (const agent of agents) {
            if (agent.sessionId !== sid || agent.state === 'done' || !agent.terminalId || candidates.has(agent.terminalId)) continue
            const focused = await tryTerminal(agent.terminalId)
            if (focused) return focused
          }
        } catch (error) {
          const reason = denied(error)
          if (reason) return failed(reason)
        }
      }
      if (workspaceId && canOpenWorkspace) {
        const result = await orca.host.call('workspace.open', { workspaceId })
        if (result.opened) return { ok: true, mode: 'workspace', workspaceId, fallbackFromTerminal: true }
      }
      return failed('target_unavailable')
    } catch (error) {
      return failed(denied(error) ?? 'target_unavailable')
    }
  }

  disposables.push(
    orca.panels.handle('insight.focusTarget', focusTarget),
    handlePanel('insight.panelInfo', (_input, context): PanelInfoResponse => {
      const panelId = context.panel.contributionId || SIDEBAR_PANEL_ID
      const pending = panelId === PAGE_PANEL_ID ? pendingPageSync : null
      if (pending) pendingPageSync = null
      return {
        capabilities: panelCapabilities(),
        initialSync: pending && pending.expiresAt > Date.now() ? pending.sync : null,
        panelId,
        placement: panelId === PAGE_PANEL_ID ? 'page' : 'sidebar',
      }
    }),
    handlePanel('insight.openPage', async (input): Promise<OpenPageResponse> => {
      const panelId =
        typeof input?.panelId === 'string' && input.panelId.trim()
          ? input.panelId.trim()
          : PAGE_PANEL_ID
      const raw = panelId === PAGE_PANEL_ID ? input?.sync : null
      const sync: PageSync = {}
      if (raw) {
        if (raw.tab && ['overview', 'sessions', 'flow', 'requests', 'settings'].includes(raw.tab)) {
          sync.tab = raw.tab as PageSync['tab']
        }
        for (const key of ['workspacePath', 'projectId', 'rangeKey'] as const) {
          const value = raw[key]
          if (value === null || typeof value === 'string') sync[key] = value
        }
      }
      const pending = raw ? { sync, expiresAt: Date.now() + 15_000 } : null
      if (panelId === PAGE_PANEL_ID) pendingPageSync = pending
      const res = await cli.openPluginPanel(panelId)
      if (pending && pendingPageSync === pending) {
        if (res.ok) orca.panels.post('insight.pageSync', sync)
        else pendingPageSync = null
      }
      if (res.ok) {
        orca.log(`Insighter native panel opened (${res.pluginKey ?? 'unknown'}#${res.panelId})`)
      } else {
        orca.log(`Insighter native openPluginPanel failed: ${res.error ?? 'unknown error'}`)
      }
      return {
        opened: res.ok,
        pluginKey: res.pluginKey,
        panelId: res.panelId,
        error: res.ok ? null : (res.error ?? 'failed'),
      }
    }),
    handlePanel('insight.openWeb', async (input): Promise<WebServerInfoResponse> => {
      if (!webServer) {
        webServer = new InsighterWebServer({
          dispatcher: webDispatcher,
          mode: 'worker',
          version: VERSION,
          port: options?.webPort ?? 0,
          logger: (msg) => orca.log(msg),
        })
      }
      const info = await webServer.start()
      const target = input?.open === false || input?.target === 'none'
        ? 'none'
        : input?.target === 'external'
          ? 'external'
          : 'orca'

      if (target === 'none' || target === 'external' || !info.url || !info.port) {
        return {
          ...info,
          openedIn: 'none',
          openError: null,
        }
      }

      const openRes = await cli.openBrowserTab(info.url, {
        worktree: input?.worktree ?? activeWorkspacePath ?? null,
        originPrefix: `http://127.0.0.1:${info.port}/`,
      })
      if (openRes.ok) {
        orca.log(
          `Insighter standalone page opened in Orca browser tab (reused=${Boolean(openRes.reused)}, pageId=${openRes.pageId ?? 'unknown'})`
        )
      } else {
        orca.log(`Insighter standalone openBrowserTab failed: ${openRes.error ?? 'unknown error'}`)
      }
      return {
        ...info,
        openedIn: openRes.ok ? 'orca' : 'none',
        openError: openRes.ok ? null : (openRes.error ?? 'failed'),
      }
    }),
    handlePanel('insight.webStatus', async (): Promise<WebServerInfoResponse> => {
      if (!webServer) {
        return {
          running: false,
          url: null,
          port: null,
          startedAt: null,
          mode: 'worker',
        }
      }
      return webServer.getStatus()
    }),
    handlePanel('insight.syncWorkspace', async (input): Promise<SyncWorkspaceResponse> => {
      if (store.lastScanAt === null) {
        await startupReady
      }
      const prevLang = effectiveLang()
      if (typeof input?.locale === 'string' && input.locale.trim()) {
        hostLocale = input.locale.trim()
      }
      let changed = false
      if (input && 'context' in input) {
        changed = await syncActiveWorkspaceFromContext(input.context ?? null)
      } else if (orca.host.has('workspace.readContext')) {
        try {
          const ctx = await orca.host.call('workspace.readContext', {})
          changed = await syncActiveWorkspaceFromContext(ctx)
        } catch {
          changed = false
        }
      }
      lastContextCheckAt = Date.now()
      const langChanged = effectiveLang() !== prevLang
      if (changed || langChanged) {
        void updateStatusBar()
        if (changed && !options?.disableTimer && activeWorkspacePath) {
          void sampleWorktreeSpace(activeWorkspacePath, false)
        }
      }
      return {
        activeProjectId,
        activeWorkspacePath,
        activeWorkspaceName,
        activeWorkspaceBranch,
        changed,
      }
    }),
    handlePanel('insight.catalog', async (input): Promise<CatalogResponse> => {
      if (store.lastScanAt === null) {
        await startupReady
      }
      if (input?.force) {
        await refreshWorkspaceMap(true)
      }
      await ensureActiveWorkspaceFresh(false)
      return buildCatalogResponse()
    }),
    handlePanel('insight.overview', async (query) => {
      if (store.lastScanAt === null) {
        await startupReady
      }
      await ensureActiveWorkspaceFresh(false)
      const rangeNeed = query?.dateRange === 'all' || query?.activityRange === 'all'
        ? 'all'
        : query?.dateRange === '30d' || query?.activityRange === '30d'
          ? '30d'
          : undefined
      const expanding = rangeNeed
        ? await ensureHistoryForRange(rangeNeed, rangeNeed === 'all' ? 200 : 500)
        : false
      return buildOverview(query, expanding)
    }),
    handlePanel('insight.tokenActivity', async (query) => {
      if (store.lastScanAt === null) {
        await startupReady
      }
      await ensureActiveWorkspaceFresh(false)
      const range = query?.range ?? '7d'
      const expanding = await ensureHistoryForRange(range, range === 'all' ? 200 : 500)
      return buildTokenActivity(query, expanding)
    }),
    handlePanel('insight.refresh', async (input) => {
      const force = Boolean(input?.force)
      await readSettings()
      await refreshWorkspaceMap(force)
      await ensureActiveWorkspaceFresh(false)
      return runRefresh(force, 'scan')
    }),
    handlePanel('insight.pricing', async (): Promise<PricingStatusResponse> => {
      if (store.lastScanAt === null) {
        await startupReady
      }
      return buildPricingStatusResponse()
    }),
    handlePanel('insight.refreshPricing', async (input): Promise<PricingStatusResponse> => {
      if (store.lastScanAt === null) {
        await startupReady
      }
      const force = input?.force !== false
      const updated = await pricingCatalog.sync({ force, autoSync: true })
      if (updated) {
        pricingRev++
        overviewCache.clear()
        activityCache.clear()
        sessionsCache.clear()
        store.markRequestsReset()
        await persistPricingCache()
        await updateStatusBar()
        notifyPanels('settings', { requestsChanged: true })
      }
      return buildPricingStatusResponse()
    }),
    handlePanel('insight.status', async (): Promise<StatusResponse> => {
      await probeAgySqliteMode()
      const effFiles = getEffectiveFiles()
      const effSessions = new Set<string>()
      let effRequests = 0
      let effErrors = 0
      for (const f of effFiles) {
        effSessions.add(`${f.provider}:${f.session.sessionId}`)
        effRequests += f.requests.length
        effErrors += f.parseErrors
      }
      return {
        version: VERSION,
        workerNode: process.version,
        historyDays,
        sqliteMode: getAgySqliteMode(),
        activeWorkspacePath,
        activeWorkspaceName,
        lastScanAt: store.lastScanAt,
        lastScanMs: store.lastScanMs,
        indexedFiles: effFiles.length,
        indexedSessions: effSessions.size,
        indexedRequests: effRequests,
        parseErrors: effErrors,
        inProgress: store.inProgress,
        rssMb: Math.round((process.memoryUsage().rss / 1_048_576) * 10) / 10,
        pluginDir: PLUGIN_ROOT_DIR,
      }
    }),
    handlePanel('insight.storage', async (): Promise<StorageStatsResponse> => {
      if (store.lastScanAt === null) {
        await startupReady
      }
      return globalArchive.getStats({
        globalStorageEnabled,
        cleanupOnRemove,
        cacheBytes: computeCacheStorageBytes(),
        liveWorkspacePaths: getLiveWorkspacePathSet(),
      })
    }),
    handlePanel('insight.cleanupStorage', async (input): Promise<StorageCleanupResult> => {
      const mode: StorageCleanupMode =
        input?.mode === 'all' ||
        input?.mode === 'older_than_7d' ||
        input?.mode === 'older_than_30d' ||
        input?.mode === 'missing_workspaces'
          ? input.mode
          : 'missing_workspaces'
      if (store.lastScanAt === null) {
        await startupReady
      }
      const liveWorkspacePaths = getLiveWorkspacePathSet()
      const beforeStats = await globalArchive.getStats({
        globalStorageEnabled,
        cleanupOnRemove,
        cacheBytes: computeCacheStorageBytes(),
        liveWorkspacePaths,
      })
      const cleaned = await globalArchive.cleanup(mode, { liveWorkspacePaths })
      if (mode === 'all') {
        worktreeSpace.clearHistory()
        await orca.storage
          .set(SPACE_HISTORY_STORAGE_KEY, {})
          .catch(() => {})
        await orca.storage
          .set(BINDINGS_STORAGE_KEY, { version: 1, exactBindings: [], promptBindings: [] })
          .catch(() => {})
      } else if (mode === 'older_than_7d' || mode === 'older_than_30d') {
        const days = mode === 'older_than_7d' ? 7 : 30
        worktreeSpace.pruneHistoryBefore(Date.now() - days * 86_400_000)
        schedulePersistSpaceHistory()
      } else {
        for (const p of cleaned.removedPaths) {
          worktreeSpace.removePath(p)
        }
        schedulePersistSpaceHistory()
      }
      archiveRev++
      overviewCache.clear()
      activityCache.clear()
      sessionsCache.clear()
      linkResolver.invalidate()
      lastSavedSnapshotVer = cli.snapshotCacheVersion
      store.markRequestsReset()
      await updateStatusBar()
      notifyPanels('settings', { requestsChanged: true })
      const afterStats = await globalArchive.getStats({
        globalStorageEnabled,
        cleanupOnRemove,
        cacheBytes: computeCacheStorageBytes(),
        liveWorkspacePaths,
      })
      return {
        mode,
        removedSessions: cleaned.removedSessions,
        removedWorkspaces: cleaned.removedWorkspaces,
        freedBytes: Math.max(0, beforeStats.totalBytes - afterStats.totalBytes),
        stats: afterStats,
      }
    }),
    handlePanel('insight.runs', async (input): Promise<RunsListResponse> => {
      if (store.lastScanAt === null) {
        await startupReady
      }
      await ensureActiveWorkspaceFresh(false)
      const scopeMeta = resolveScopeMeta(input)
      return buildFilteredRunsList({
        cli,
        files: getEffectiveFiles(),
        bindings: tracker.snapshot(),
        sessionLinks: linkResolver.getCachedLinks(),
        lineageRunWorkspaces,
        resolvedGraphs: linkResolver.getCachedGraphs(),
        scope: scopeMeta.scope,
        selectedWorkspacePath: scopeMeta.selectedWorkspacePath,
        childWorktreePaths: scopeMeta.childWorktrees.map((c) => c.path),
        projectRootPaths: scopeMeta.projectRootPaths,
        excludeRootPaths: scopeMeta.excludeRootPaths,
        activeWorkspacePath,
        activeWorkspaceName,
        dateRange: input?.dateRange,
        historyDays,
        tzOffsetMin: input?.tzOffsetMin,
        limit: input?.limit,
        force: input?.force,
      })
    }),
    handlePanel('insight.runGraph', async (input) => {
      if (!input || typeof input.runId !== 'string' || !input.runId) {
        const err = new Error('runId is required') as Error & { code: string }
        err.code = 'invalid_params'
        throw err
      }
      if (store.lastScanAt === null) {
        await startupReady
      }
      const validConfs = Array.isArray(input.confidences)
        ? input.confidences.filter(
            (c): c is 'exact' | 'inferred' | 'unlinked' => c === 'exact' || c === 'inferred' || c === 'unlinked'
          )
        : []
      const conf =
        validConfs.length > 0
          ? validConfs
          : input.confidence === 'exact' || input.confidence === 'inferred' || input.confidence === 'unlinked'
            ? input.confidence
            : 'all'
      const capGraphIpc = (g: ReturnType<typeof buildRunGraph>) => {
        if (!g.eventGraph) return g
        const { eventGraph, ...rest } = g
        return { ...rest, eventGraph: capEventGraphForResponse(rest, eventGraph) }
      }
      if (isSessionRunId(input.runId)) {
        const sid = extractSessionIdFromRunId(input.runId)!
        const sessionGraph = buildSessionSubagentGraph(sid, getEffectiveFiles(), tracker.snapshot(), conf, Date.now(), {
          pricing: getPricingEvalContext(),
        })
        if (!sessionGraph) {
          const err = new Error(`Session run not found: ${input.runId}`) as Error & { code: string }
          err.code = 'not_found'
          throw err
        }
        return capGraphIpc(sessionGraph)
      }
      const snap = await cli.getRunSnapshot(input.runId, Boolean(input.force))
      if (!linkResolver.getCachedGraphs()) {
        try {
          await resolveWorkerSessionLinks(Boolean(input.force), undefined, snap)
        } catch {
          // Fail-open if bounded listRuns / sibling snapshot resolution fails
        }
      }
      const externalWorkerClaimedSessionIds = collectExactWorkerSessionIdsFromGraphs(
        linkResolver.getCachedGraphs(),
        input.runId
      )
      return capGraphIpc(
        buildRunGraph(snap, getEffectiveFiles(), tracker.snapshot(), conf, Date.now(), {
          pricing: getPricingEvalContext(),
          ...(externalWorkerClaimedSessionIds.size > 0 ? { externalWorkerClaimedSessionIds } : {}),
        })
      )
    }),
    handlePanel('insight.retro', async (input) => {
      if (store.lastScanAt === null) {
        await startupReady
      }
      await ensureActiveWorkspaceFresh(false)
      const q = input ?? {}
      const subjectType = q.subjectType ?? (q.runId ? 'run' : q.sessionId ? 'session' : 'scope')
      if (subjectType === 'scope' && (q.dateRange === '30d' || q.dateRange === 'all')) {
        await ensureHistoryForRange(q.dateRange, q.dateRange === 'all' ? 200 : 500)
      }
      const allFiles = getEffectiveFiles()
      const trackerSnapshot = tracker.snapshot()
      const queryNowMs = Date.now()
      const resolvedLinks =
        subjectType === 'scope' || subjectType === 'session' || Boolean(q.runId)
          ? await resolveWorkerSessionLinks(subjectType === 'scope' ? Boolean(q.force) : false, queryNowMs)
          : null
      return executeRetroQuery(q, {
        allFiles,
        pricing: getPricingEvalContext(),
        sessionLinks: resolvedLinks?.links ?? sessionLinks,
        linkCoverage: resolvedLinks?.coverage,
        siblingRunGraphs: resolvedLinks?.graphsByRunId,
        trackerSnapshot,
        worktreeSpace,
        defaultWorkspacePath: activeWorkspacePath,
        defaultHistoryDays: historyDays,
        indexedDays: store.indexedDays,
        defaultLocale: effectiveLang(),
        resolveScopeMeta: (rq) => resolveScopeMeta(rq),
        shortWorkspaceLabel: (p) => shortPathName(p),
        getRunGraph: async (runId, confFilter, force, opts) => {
          if (isSessionRunId(runId)) {
            const sid = extractSessionIdFromRunId(runId)!
            const graph = buildSessionSubagentGraph(sid, allFiles, trackerSnapshot, confFilter, queryNowMs, {
              pricing: getPricingEvalContext(),
            })
            if (!graph) {
              const err = new Error(`Session run not found: ${runId}`) as Error & { code: string }
              err.code = 'not_found'
              throw err
            }
            return graph
          }
          const snap = await cli.getRunSnapshot(runId, force)
          const externalWorkerClaimedSessionIds =
            opts?.externalWorkerClaimedSessionIds ??
            collectExactWorkerSessionIdsFromGraphs(
              resolvedLinks?.graphsByRunId ?? linkResolver.getCachedGraphs(),
              runId
            )
          return buildRunGraph(snap, allFiles, trackerSnapshot, confFilter, queryNowMs, {
            pricing: getPricingEvalContext(),
            ...(externalWorkerClaimedSessionIds.size > 0 ? { externalWorkerClaimedSessionIds } : {}),
          })
        },
        sampleContexts: (files, maxCount) =>
          sampleTopSessionContexts(files, maxCount, sessionCtxCache, 30),
      })
    }),
    handlePanel('insight.requests', async (input) => {
      if (store.lastScanAt === null) {
        await startupReady
      }
      await ensureActiveWorkspaceFresh(false)
      if (input?.dateRange === '30d' || input?.dateRange === 'all') {
        await ensureHistoryForRange(input.dateRange, input.dateRange === 'all' ? 200 : 500)
      }
      const scopeMeta = resolveScopeMeta(input)
      const delta =
        typeof input?.knownRevision === 'number' && Number.isFinite(input.knownRevision)
          ? store.getRequestsDeltaSince(input.knownRevision)
          : undefined
      const linksForReq =
        delta?.kind === 'unchanged' && !input?.cursor
          ? linkResolver.getCachedLinks()
          : (await resolveWorkerSessionLinks(false)).links
      return queryRequests(getEffectiveFiles(), input, {
        historyDays,
        activeWorkspacePath,
        selectedWorkspacePath: scopeMeta.selectedWorkspacePath,
        projectRootPaths: scopeMeta.projectRootPaths,
        excludeRootPaths: scopeMeta.excludeRootPaths,
        childWorktreePaths: scopeMeta.childWorktrees.map((c) => c.path),
        sessionLinks: linksForReq,
        pricing: getPricingEvalContext(),
        revision: store.requestsRevision,
        delta,
      })
    }),
    handlePanel('insight.sessions', async (input) => {
      if (store.lastScanAt === null) {
        await startupReady
      }
      await ensureActiveWorkspaceFresh(false)
      if (input?.dateRange === '30d' || input?.dateRange === 'all') {
        await ensureHistoryForRange(input.dateRange, input.dateRange === 'all' ? 200 : 500)
      }
      const scopeMeta = resolveScopeMeta(input)
      const effFiles = getEffectiveFiles()
      const trackerSnap = tracker.snapshot()
      const hasConfFilter =
        (Array.isArray(input?.confidences) && input.confidences.length > 0) ||
        Boolean(input?.confidence && input.confidence !== 'all')
      const timeBucket = Math.floor(Date.now() / 30_000)
      const cacheKey = `${store.revision}|${archiveRev}|${liveStatusRev}|${pricingRev}|${pricingCatalog.revision}|${linkRev}|${timeBucket}|${historyDays}|${store.indexedDays}|${scopeMeta.scope}|${scopeMeta.selectedProjectId ?? ''}|${scopeMeta.selectedWorkspacePath ?? ''}|${scopeMeta.projectRootPaths.length}|${activeWorkspacePath ?? ''}|${JSON.stringify(input ?? {})}`
      const cached = sessionsCache.get(cacheKey)
      if (cached) {
        sessionsCache.delete(cacheKey)
        sessionsCache.set(cacheKey, cached)
        return cached
      }

      const buildSessionsResponse = (
        links: ReadonlyMap<string, SessionLinkMeta>,
        coverage?: ReturnType<typeof linkResolver.getCachedLinks> extends never ? never : Parameters<typeof querySessions>[2]['linkCoverage']
      ): SessionsListResponse =>
        querySessions(effFiles, input, {
          historyDays,
          activeWorkspacePath,
          selectedWorkspacePath: scopeMeta.selectedWorkspacePath,
          projectRootPaths: scopeMeta.projectRootPaths,
          excludeRootPaths: scopeMeta.excludeRootPaths,
          childWorktreePaths: scopeMeta.childWorktrees.map((c) => c.path),
          sessionLinks: links,
          linkCoverage: coverage,
          sessionLiveStatuses: trackerSnap.latestStatusBySession,
          pricing: getPricingEvalContext(),
        })

      if (hasConfFilter || linkResolver.hasFreshCache(effFiles, trackerSnap)) {
        const resolvedLinks = await resolveWorkerSessionLinks(false)
        const res = buildSessionsResponse(resolvedLinks.links, resolvedLinks.coverage)
        sessionsCache.set(cacheKey, res)
        while (sessionsCache.size > 8) {
          const oldest = sessionsCache.keys().next().value
          if (oldest === undefined) break
          sessionsCache.delete(oldest)
        }
        return res
      }

      const resolvePromise = resolveWorkerSessionLinks(false)
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null
      const resolvedInBudget = await Promise.race([
        resolvePromise.then((resolved) => ({ ok: true as const, resolved })),
        new Promise<{ ok: false }>((resolve) => {
          timeoutTimer = setTimeout(() => resolve({ ok: false }), 150)
          if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref()
        }),
      ])
      if (timeoutTimer) clearTimeout(timeoutTimer)

      if (resolvedInBudget.ok) {
        const res = buildSessionsResponse(
          resolvedInBudget.resolved.links,
          resolvedInBudget.resolved.coverage
        )
        sessionsCache.set(cacheKey, res)
        while (sessionsCache.size > 8) {
          const oldest = sessionsCache.keys().next().value
          if (oldest === undefined) break
          sessionsCache.delete(oldest)
        }
        return res
      }

      if (linkNotifyPromise !== resolvePromise) {
        linkNotifyPromise = resolvePromise
        void resolvePromise
          .then(() => {
            if (!disposed) notifyPanels('links', { requestsChanged: false })
          })
          .catch(() => {
            // Non-fatal background link resolution failure
          })
          .finally(() => {
            if (linkNotifyPromise === resolvePromise) linkNotifyPromise = null
          })
      }
      return buildSessionsResponse(linkResolver.getCachedLinks())
    }),
    handlePanel('insight.sessionContext', async (input) => {
      if (!input || typeof input.sessionId !== 'string' || !input.sessionId) {
        const err = new Error('sessionId is required') as Error & { code: string }
        err.code = 'invalid_params'
        throw err
      }
      if (store.lastScanAt === null) {
        await startupReady
      }
      let file = store.findFileBySession(input.sessionId, input.provider)
      if (!file && globalStorageEnabled) {
        file =
          getEffectiveFiles().find(
            (f) => f.session.sessionId === input.sessionId && (!input.provider || f.provider === input.provider)
          ) ?? null
      }
      if (!file) {
        const err = new Error('Session not found') as Error & { code: string }
        err.code = 'not_found'
        throw err
      }
      const cacheKey = `${file.filePath}|${file.mtimeMs}|${file.size}`
      const cached = sessionCtxCache.get(cacheKey)
      if (cached) {
        sessionCtxCache.delete(cacheKey)
        sessionCtxCache.set(cacheKey, cached)
        return cached
      }
      const res = await analyzeSessionContext(file)
      sessionCtxCache.set(cacheKey, res)
      while (sessionCtxCache.size > 30) {
        const oldest = sessionCtxCache.keys().next().value
        if (oldest === undefined) break
        sessionCtxCache.delete(oldest)
      }
      return res
    }),
    handlePanel('insight.worktreeSpace', async (input) => {
      if (store.lastScanAt === null) {
        await startupReady
      }
      await ensureActiveWorkspaceFresh(false)
      const targetPath = input?.workspacePath?.trim() || activeWorkspacePath
      if (targetPath) watchedSpacePath = targetPath
      const res = await worktreeSpace.measure(targetPath, {
        includeDisk: Boolean(input?.includeDisk),
        force: Boolean(input?.force),
        pollIntervalSec: spacePollIntervalSec,
      })
      if (input?.includeDisk) schedulePersistSpaceHistory()
      return res
    })
  )

  // Non-blocking startup initialization (awaited lazily on first panel request)
  const startupReady = (async () => {
    await probeAgySqliteMode()
    await readSettings()
    await globalArchive.load()
    if (globalStorageEnabled) {
      store.seedFromArchive(globalArchive.getArchivedFiles())
      const savedSnaps = await globalArchive.loadRunSnapshots()
      if (savedSnaps) cli.importCompletedSnapshots(savedSnaps)
    }
    try {
      const savedBindings = await orca.storage.get(BINDINGS_STORAGE_KEY)
      if (savedBindings) tracker.importPersistedBindings(savedBindings)
    } catch {
      // Ignore corrupt or missing persisted bindings
    }
    try {
      const savedSpace = await orca.storage.get(SPACE_HISTORY_STORAGE_KEY)
      if (savedSpace) worktreeSpace.importHistory(savedSpace)
    } catch {
      // Ignore corrupt or missing persisted space history
    }
    try {
      const savedPricing = await orca.storage.get(PRICING_CACHE_STORAGE_KEY)
      if (savedPricing && pricingCatalog.importCache(savedPricing)) {
        pricingRev++
        overviewCache.clear()
        sessionsCache.clear()
        store.markRequestsReset()
      }
    } catch {
      // Ignore corrupt or missing persisted pricing catalog
    }
    await refreshWorkspaceMap(false)
    if (orca.host.has('workspace.readContext')) {
      try {
        const ctx = await orca.host.call('workspace.readContext', {})
        await syncActiveWorkspaceFromContext(ctx)
      } catch {
        // Ignore when no workspace is focused
      }
    }
    await runRefresh(false, 'scan')
    if (!options?.disableTimer && !disposed) {
      void resolveWorkerSessionLinks(false)
        .then(() => {
          if (!disposed) notifyPanels('links', { requestsChanged: false })
        })
        .catch(() => {
          // Non-fatal background link warmup error
        })
    }
    if (pricingSyncEnabled && pricingAutoSync) {
      void pricingCatalog
        .sync({ force: false, autoSync: pricingAutoSync })
        .then(async (updated) => {
          if (!updated) return
          pricingRev++
          overviewCache.clear()
          activityCache.clear()
          sessionsCache.clear()
          store.markRequestsReset()
          await persistPricingCache()
          await updateStatusBar()
          notifyPanels('settings', { requestsChanged: true })
        })
        .catch(() => {
          // Non-fatal background sync error
        })
    }
    if (!options?.disableTimer && activeWorkspacePath) {
      void sampleWorktreeSpace(activeWorkspacePath, false)
    }
    orca.log(`Orca Insighter v${VERSION} ready (node=${process.version}, sqlite=${getAgySqliteMode()})`)
  })()

  if (watcherEnabled) {
    logWatcher.start()
  }

  let timer: ReturnType<typeof setInterval> | null = null
  if (!options?.disableTimer) {
    const pollMs = options?.fallbackPollMs ?? (watcherEnabled && logWatcher.activeCount > 0 ? REFRESH_INTERVAL_MS : 15_000)
    timer = setInterval(() => {
      if (watcherEnabled) logWatcher.ensureWatchers()
      void runRefresh(false, 'scan')
    }, pollMs)
    if (typeof timer.unref === 'function') timer.unref()
    startOrRestartSpaceTimer()
  }

  return {
    async dispose() {
      disposed = true
      logWatcher.dispose()
      globalArchive.dispose()
      webEventListeners.clear()
      const activeWeb = webServer
      webServer = null
      if (timer) {
        clearInterval(timer)
        timer = null
      }
      if (spaceTimer) {
        clearInterval(spaceTimer)
        spaceTimer = null
      }
      if (persistTimer) {
        clearTimeout(persistTimer)
        persistTimer = null
      }
      if (spacePersistTimer) {
        clearTimeout(spacePersistTimer)
        spacePersistTimer = null
      }
      clearStatusBarThrottleTimer()
      if (agentFallbackTimer) {
        clearTimeout(agentFallbackTimer)
        agentFallbackTimer = null
      }
      for (const d of disposables) {
        try {
          d.dispose()
        } catch {
          // ignore
        }
      }
      disposables.length = 0
      if (activeWeb) {
        await activeWeb.stop()
      }
    },
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const runtime = createWorkerRuntime(orca)
  activeDisposables = [{ dispose: () => runtime.dispose() }]
}

export async function deactivate(): Promise<void> {
  const list = activeDisposables
  activeDisposables = []
  await Promise.all(
    list.map(async (d) => {
      try {
        await d.dispose()
      } catch {
        // ignore
      }
    })
  )
}
