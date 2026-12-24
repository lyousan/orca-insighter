/**
 * Orca Insighter trusted-worker entrypoint.
 * MVP providers: Codex, Antigravity (agy), Pi.
 */
import type { OrcaWorkerApi } from 'orca/worker'
import { buildRunGraph, buildRunSummaries } from '../domain/join'
import { computeOverview, formatStatusBarSummary, matchesWorkspaceScope, normalizeWorktreePath } from '../domain/metrics'
import { queryRequests, querySessions, type SessionLinkMeta } from '../domain/requests'
import { analyzeSessionContext } from '../domain/session-context'
import type {
  OverviewQuery,
  OverviewResponse,
  RunsListResponse,
  SessionContextBreakdownResponse,
  StatusResponse,
  SyncWorkspaceResponse,
  TreeNodeDto,
} from '../protocol'
import { OrcaCliCollector, type RawWorktreeInfo } from './collectors/orca-cli'
import { getAgySqliteMode, probeAgySqliteMode } from './collectors/parsers/agy'
import { WorktreeSpaceCollector } from './collectors/worktree-space'
import { bodapiPreset } from './presets/bodapi'
import { defaultPreset } from './presets/default'
import { IndexStore, type IndexRoots } from './store/index-store'
import { RuntimeTracker } from './store/runtime-tracker'

const VERSION = '0.2.0'
const REFRESH_INTERVAL_MS = 30_000
const BINDINGS_STORAGE_KEY = 'bindings:v1'
const SPACE_HISTORY_STORAGE_KEY = 'spaceHistory:v1'
const PERSIST_DEBOUNCE_MS = 1_500
const DEFAULT_SPACE_POLL_SEC = 60
const CONTEXT_CHECK_THROTTLE_MS = 500

let activeDisposables: Array<{ dispose(): void }> = []

export interface WorkerRuntimeOptions {
  roots?: IndexRoots
  cli?: OrcaCliCollector
  worktreeSpace?: WorktreeSpaceCollector
  disableTimer?: boolean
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

export function createWorkerRuntime(orca: OrcaWorkerApi, options?: WorkerRuntimeOptions): {
  dispose(): void
} {
  const store = new IndexStore(options?.roots)
  const tracker = new RuntimeTracker()
  const cli = options?.cli ?? new OrcaCliCollector()
  const worktreeSpace = options?.worktreeSpace ?? new WorktreeSpaceCollector()
  const sessionLinks = new Map<string, SessionLinkMeta>()
  const disposables: Array<{ dispose(): void }> = []
  let persistTimer: ReturnType<typeof setTimeout> | null = null
  let spacePersistTimer: ReturnType<typeof setTimeout> | null = null
  let spaceTimer: ReturnType<typeof setInterval> | null = null

  let historyDays = 14
  let spacePollIntervalSec = DEFAULT_SPACE_POLL_SEC
  let languagePref: 'auto' | 'zh' | 'en' = 'auto'
  let hostLocale = process.env.LC_ALL || process.env.LANG || 'en'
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
  const worktreeChildrenByPath = new Map<string, Array<{ path: string; label: string }>>()
  const lineageRunWorkspaces = new Map<string, string[]>()
  const overviewCache = new Map<string, OverviewResponse>()
  const sessionCtxCache = new Map<string, SessionContextBreakdownResponse>()
  let allWorkspaces: Array<{ id: string; path: string; name: string; branch: string | null }> = []
  let allWorktrees: RawWorktreeInfo[] = []

  function getActiveChildWorktrees(): Array<{ path: string; label: string }> {
    if (!activeWorkspacePath) return []
    return worktreeChildrenByPath.get(activeWorkspacePath) ?? []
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
    } catch {
      // Keep safe defaults if settings service is temporarily unavailable
    }
    if (spaceTimer && spacePollIntervalSec !== prevPollSec) {
      startOrRestartSpaceTimer()
    }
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

  async function refreshWorkspaceMap(forceCli = false): Promise<void> {
    workspacePathById.clear()
    workspaceLabels.clear()
    allWorkspaces = []

    if (orca.host.has('workspace.list')) {
      try {
        const res = await orca.host.call('workspace.list', {})
        for (const ws of res.workspaces) {
          const norm = normalizeWorktreePath(ws.path)
          if (norm) {
            const branch = normBranch(ws.branch)
            const name = ws.name?.trim() || shortPathName(norm)
            allWorkspaces.push({ id: ws.id, path: norm, name, branch })
            workspacePathById.set(ws.id, { path: norm, name, branch })
            if (ws.name?.trim()) workspaceLabels.set(norm, ws.name.trim())
          }
        }
      } catch {
        // Ignore transient host errors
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

    activeWorkspaceId = nextId
    activeWorkspacePath = nextPath
    activeWorkspaceName = nextName
    activeWorkspaceBranch = nextBranch
    if (changed) watchedSpacePath = activeWorkspacePath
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

  function recordSessionLinksFromTree(runId: string, node: TreeNodeDto, parentTaskId: string | null): void {
    const curTaskId = node.kind === 'task' ? node.id.replace(/^task:/, '') : parentTaskId
    if ((node.kind === 'dispatch' || node.kind === 'subagent') && node.sessionId) {
      const dispatchId = node.kind === 'dispatch' ? node.id.replace(/^disp:/, '') : null
      const source = node.linkSource === 'derived' ? 'env_or_meta' : node.linkSource
      sessionLinks.set(node.sessionId, {
        dispatchId,
        taskId: curTaskId,
        runId,
        confidence: node.confidence,
        linkSource: source,
      })
      while (sessionLinks.size > 1000) {
        const first = sessionLinks.keys().next().value
        if (first === undefined) break
        sessionLinks.delete(first)
      }
    }
    for (const ch of node.children) recordSessionLinksFromTree(runId, ch, curTaskId)
  }

  function mergedSessionLinks(): ReadonlyMap<string, SessionLinkMeta> {
    const snap = tracker.snapshot()
    if (snap.dispatchToSession.size === 0) return sessionLinks
    const merged = new Map<string, SessionLinkMeta>(sessionLinks)
    for (const binding of snap.dispatchToSession.values()) {
      const prev = merged.get(binding.sessionId)
      if (!prev || prev.confidence !== 'exact') {
        merged.set(binding.sessionId, {
          dispatchId: binding.dispatchId,
          taskId: prev?.taskId ?? null,
          runId: prev?.runId ?? null,
          confidence: 'exact',
          linkSource: 'hook_prompt',
        })
      }
    }
    return merged
  }

  function buildOverview(query?: OverviewQuery): OverviewResponse {
    const cacheKey = `${store.revision}|${historyDays}|${activeWorkspacePath ?? ''}|${activeWorkspaceName ?? ''}|${JSON.stringify(query ?? {})}`
    const cached = overviewCache.get(cacheKey)
    if (cached) {
      overviewCache.delete(cacheKey)
      overviewCache.set(cacheKey, cached)
      return cached
    }
    const res = computeOverview(store.getFiles(), query, {
      historyDays,
      activeWorkspacePath,
      activeWorkspaceName,
      activeWorkspaceBranch,
      childWorktrees: getActiveChildWorktrees(),
      workspaceLabels,
      indexing: {
        inProgress: store.inProgress,
        lastScanAt: store.lastScanAt,
        lastScanMs: store.lastScanMs,
        fileCount: store.getFiles().length,
        cacheHits: store.lastCacheHits,
      },
    })
    overviewCache.set(cacheKey, res)
    while (overviewCache.size > 8) {
      const oldest = overviewCache.keys().next().value
      if (oldest === undefined) break
      overviewCache.delete(oldest)
    }
    return res
  }

  async function updateStatusBar(): Promise<string> {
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

  function notifyPanels(reason: 'scan' | 'workspace' | 'settings' | 'space'): void {
    orca.panels.post('insight.updated', {
      reason,
      timestamp: Date.now(),
      statusBarText: lastStatusText,
    })
  }

  async function runRefresh(force = false, reason: 'scan' | 'settings' = 'scan') {
    const isFirstScan = store.lastScanAt === null
    const prevFiles = store.getFiles().length
    const prevRev = store.revision
    const res = await store.refresh(historyDays, { force })
    const changed = isFirstScan || force || reason === 'settings' || store.revision !== prevRev || res.fileCount !== prevFiles
    if (changed) {
      overviewCache.clear()
      await updateStatusBar()
      notifyPanels(reason)
    }
    return res
  }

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
    orca.events.on('workspace.created', async () => {
      await refreshWorkspaceMap(true)
    }),
    orca.events.on('workspace.removed', async () => {
      await refreshWorkspaceMap(true)
    }),
    orca.events.on('agent.status.changed', (payload) => {
      if (tracker.recordStatusChanged(payload)) {
        schedulePersistBindings()
      }
    })
  )

  disposables.push(
    orca.settings.onDidChange(async () => {
      await readSettings()
      await runRefresh(false, 'settings')
    })
  )

  disposables.push(
    orca.commands.register('open-panel', async () => {
      await updateStatusBar()
      return lastStatusText
    })
  )

  disposables.push(
    orca.panels.handle('insight.syncWorkspace', async (input): Promise<SyncWorkspaceResponse> => {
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
        activeWorkspacePath,
        activeWorkspaceName,
        activeWorkspaceBranch,
        changed,
      }
    }),
    orca.panels.handle('insight.overview', async (query) => {
      if (store.lastScanAt === null) {
        await startupReady
      }
      await ensureActiveWorkspaceFresh(false)
      return buildOverview(query)
    }),
    orca.panels.handle('insight.refresh', async (input) => {
      const force = Boolean(input?.force)
      await readSettings()
      await refreshWorkspaceMap(force)
      await ensureActiveWorkspaceFresh(false)
      return runRefresh(force, 'scan')
    }),
    orca.panels.handle('insight.status', async (): Promise<StatusResponse> => {
      await probeAgySqliteMode()
      const counts = store.getCounts()
      return {
        version: VERSION,
        workerNode: process.version,
        historyDays,
        sqliteMode: getAgySqliteMode(),
        activeWorkspacePath,
        activeWorkspaceName,
        lastScanAt: store.lastScanAt,
        lastScanMs: store.lastScanMs,
        indexedFiles: counts.files,
        indexedSessions: counts.sessions,
        indexedRequests: counts.requests,
        parseErrors: counts.parseErrors,
        inProgress: store.inProgress,
        rssMb: Math.round((process.memoryUsage().rss / 1_048_576) * 10) / 10,
      }
    }),
    orca.panels.handle('insight.runs', async (input): Promise<RunsListResponse> => {
      if (store.lastScanAt === null) {
        await startupReady
      }
      await ensureActiveWorkspaceFresh(false)
      const requestedScope = input?.scope ?? (activeWorkspacePath ? 'workspace' : 'all')
      const scope = requestedScope === 'workspace' && activeWorkspacePath ? 'workspace' : 'all'
      const rawLimit = Math.max(1, Math.min(50, Math.round(input?.limit ?? 30)))
      const fetchLimit = scope === 'workspace' ? Math.max(rawLimit, 50) : rawLimit
      const force = Boolean(input?.force)
      const [runsRes, workersRes] = await Promise.all([
        cli.listRuns(fetchLimit, force),
        cli.listAllWorkers(force),
      ])
      const allRuns = buildRunSummaries(
        runsRes.runs,
        workersRes.workers,
        store.getFiles(),
        tracker.snapshot(),
        lineageRunWorkspaces
      )
      const childPaths = getActiveChildWorktrees().map((c) => c.path)
      const filteredRuns =
        scope === 'workspace' && activeWorkspacePath
          ? allRuns.filter((r) =>
              r.workspacePaths.some((wp) =>
                matchesWorkspaceScope(wp, 'workspace', activeWorkspacePath, childPaths, null)
              )
            )
          : allRuns
      return {
        generatedAt: Date.now(),
        scope,
        activeWorkspacePath,
        activeWorkspaceName,
        totalRunsCount: allRuns.length,
        runs: filteredRuns.slice(0, rawLimit),
        totalWorkers: workersRes.workers.length,
        warnings: [...runsRes.warnings, ...workersRes.warnings],
      }
    }),
    orca.panels.handle('insight.runGraph', async (input) => {
      if (!input || typeof input.runId !== 'string' || !input.runId) {
        const err = new Error('runId is required') as Error & { code: string }
        err.code = 'invalid_params'
        throw err
      }
      if (store.lastScanAt === null) {
        await startupReady
      }
      const snap = await cli.getRunSnapshot(input.runId, Boolean(input.force))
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
      const graph = buildRunGraph(snap, store.getFiles(), tracker.snapshot(), conf)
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
      recordSessionLinksFromTree(enriched.run.runId, enriched.tree, null)
      return enriched
    }),
    orca.panels.handle('insight.requests', async (input) => {
      if (store.lastScanAt === null) {
        await startupReady
      }
      await ensureActiveWorkspaceFresh(false)
      return queryRequests(store.getFiles(), input, {
        historyDays,
        activeWorkspacePath,
        childWorktreePaths: getActiveChildWorktrees().map((c) => c.path),
        sessionLinks: mergedSessionLinks(),
      })
    }),
    orca.panels.handle('insight.sessions', async (input) => {
      if (store.lastScanAt === null) {
        await startupReady
      }
      await ensureActiveWorkspaceFresh(false)
      return querySessions(store.getFiles(), input, {
        historyDays,
        activeWorkspacePath,
        childWorktreePaths: getActiveChildWorktrees().map((c) => c.path),
        sessionLinks: mergedSessionLinks(),
        sessionLiveStatuses: tracker.snapshot().latestStatusBySession,
      })
    }),
    orca.panels.handle('insight.sessionContext', async (input) => {
      if (!input || typeof input.sessionId !== 'string' || !input.sessionId) {
        const err = new Error('sessionId is required') as Error & { code: string }
        err.code = 'invalid_params'
        throw err
      }
      if (store.lastScanAt === null) {
        await startupReady
      }
      const file = store.findFileBySession(input.sessionId, input.provider)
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
      while (sessionCtxCache.size > 20) {
        const oldest = sessionCtxCache.keys().next().value
        if (oldest === undefined) break
        sessionCtxCache.delete(oldest)
      }
      return res
    }),
    orca.panels.handle('insight.worktreeSpace', async (input) => {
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
    if (!options?.disableTimer && activeWorkspacePath) {
      void sampleWorktreeSpace(activeWorkspacePath, false)
    }
    orca.log(`Orca Insighter v${VERSION} ready (node=${process.version}, sqlite=${getAgySqliteMode()})`)
  })()

  let timer: ReturnType<typeof setInterval> | null = null
  if (!options?.disableTimer) {
    timer = setInterval(() => {
      void runRefresh(false, 'scan')
    }, REFRESH_INTERVAL_MS)
    if (typeof timer.unref === 'function') timer.unref()
    startOrRestartSpaceTimer()
  }

  return {
    dispose() {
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
      for (const d of disposables) {
        try {
          d.dispose()
        } catch {
          // ignore
        }
      }
      disposables.length = 0
    },
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const runtime = createWorkerRuntime(orca)
  activeDisposables = [{ dispose: () => runtime.dispose() }]
}

export function deactivate(): void {
  for (const d of activeDisposables) {
    try {
      d.dispose()
    } catch {
      // ignore
    }
  }
  activeDisposables = []
}
