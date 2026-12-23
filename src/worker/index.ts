/**
 * Orca Insighter trusted-worker entrypoint (Phase 1).
 * MVP providers: Codex, Antigravity (agy), Pi.
 */
import type { OrcaWorkerApi } from 'orca/worker'
import { buildRunGraph, buildRunSummaries } from '../domain/join'
import { computeOverview, formatStatusBarSummary, normalizeWorktreePath } from '../domain/metrics'
import { buildPricingTable, parsePricingOverrides, type PricingTable } from '../domain/pricing'
import { queryRequests, type SessionLinkMeta } from '../domain/requests'
import type { OverviewQuery, OverviewResponse, RunsListResponse, StatusResponse, TreeNodeDto } from '../protocol'
import { OrcaCliCollector } from './collectors/orca-cli'
import { getAgySqliteMode, probeAgySqliteMode } from './collectors/parsers/agy'
import { WorktreeSpaceCollector } from './collectors/worktree-space'
import { bodapiPreset } from './presets/bodapi'
import { defaultPreset } from './presets/default'
import { IndexStore, type IndexRoots } from './store/index-store'
import { RuntimeTracker } from './store/runtime-tracker'

const VERSION = '0.1.0'
const REFRESH_INTERVAL_MS = 30_000
const BINDINGS_STORAGE_KEY = 'bindings:v1'
const PERSIST_DEBOUNCE_MS = 1_500

let activeDisposables: Array<{ dispose(): void }> = []

export interface WorkerRuntimeOptions {
  roots?: IndexRoots
  cli?: OrcaCliCollector
  worktreeSpace?: WorktreeSpaceCollector
  disableTimer?: boolean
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

  let historyDays = 14
  let pricingOverrideError: string | null = null
  let pricingTable: PricingTable = buildPricingTable({})
  let activeWorkspaceId: string | null = null
  let activeWorkspacePath: string | null = null
  let activeWorkspaceName: string | null = null
  let lastStatusText = 'Insight'

  const workspacePathById = new Map<string, { path: string; name: string }>()

  async function readSettings(): Promise<void> {
    try {
      const all = await orca.settings.get()
      const rawDays = all.historyDays
      if (typeof rawDays === 'number' && Number.isFinite(rawDays)) {
        historyDays = Math.max(1, Math.min(365, Math.round(rawDays)))
      }
      const rawOverrides = typeof all.pricingOverridesJson === 'string' ? all.pricingOverridesJson : '{}'
      const parsed = parsePricingOverrides(rawOverrides)
      pricingOverrideError = parsed.error
      pricingTable = buildPricingTable(parsed.overrides)
    } catch {
      // Keep safe defaults if settings service is temporarily unavailable
    }
  }

  async function refreshWorkspaceMap(): Promise<void> {
    if (!orca.host.has('workspace.list')) return
    try {
      const res = await orca.host.call('workspace.list', {})
      workspacePathById.clear()
      for (const ws of res.workspaces) {
        const norm = normalizeWorktreePath(ws.path)
        if (norm) workspacePathById.set(ws.id, { path: norm, name: ws.name })
      }
      if (activeWorkspaceId) {
        const found = workspacePathById.get(activeWorkspaceId)
        if (found) {
          activeWorkspacePath = found.path
          activeWorkspaceName = found.name
        }
      }
    } catch {
      // Ignore transient host errors
    }
  }

  async function syncActiveWorkspaceFromContext(
    context: { workspaceId?: string; displayName: string } | null
  ): Promise<boolean> {
    const nextId = context?.workspaceId ?? null
    const nextName = context?.displayName ?? null
    let nextPath: string | null = null
    if (nextId) {
      let mapped = workspacePathById.get(nextId)
      if (!mapped) {
        await refreshWorkspaceMap()
        mapped = workspacePathById.get(nextId)
      }
      nextPath = mapped?.path ?? null
    }
    const changed = nextId !== activeWorkspaceId || nextPath !== activeWorkspacePath
    activeWorkspaceId = nextId
    activeWorkspacePath = nextPath
    activeWorkspaceName = nextName ?? (nextId ? workspacePathById.get(nextId)?.name ?? null : null)
    return changed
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
    return computeOverview(store.getFiles(), query, pricingTable, {
      historyDays,
      activeWorkspacePath,
      activeWorkspaceName,
      pricingOverrideError,
      indexing: {
        inProgress: store.inProgress,
        lastScanAt: store.lastScanAt,
        lastScanMs: store.lastScanMs,
        fileCount: store.getFiles().length,
        cacheHits: store.lastCacheHits,
      },
    })
  }

  async function updateStatusBar(): Promise<string> {
    const overview = buildOverview({ scope: activeWorkspacePath ? 'workspace' : 'all' })
    const summary = formatStatusBarSummary(overview)
    lastStatusText = summary.text
    if (orca.host.has('statusBar.update')) {
      try {
        await orca.host.call('statusBar.update', {
          id: 'summary',
          text: summary.text,
          icon: 'gauge',
          tone: pricingOverrideError ? 'warning' : 'neutral',
          tooltip: summary.tooltip,
        })
      } catch {
        // Non-desktop / headless hosts may ignore status bar updates
      }
    }
    return summary.text
  }

  function notifyPanels(reason: 'scan' | 'workspace' | 'settings'): void {
    orca.panels.post('insight.updated', {
      reason,
      timestamp: Date.now(),
      statusBarText: lastStatusText,
    })
  }

  async function runRefresh(force = false, reason: 'scan' | 'settings' = 'scan') {
    const res = await store.refresh(historyDays, { force })
    await updateStatusBar()
    notifyPanels(reason)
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
      }
    }),
    orca.events.on('workspace.created', async () => {
      await refreshWorkspaceMap()
    }),
    orca.events.on('workspace.removed', async () => {
      await refreshWorkspaceMap()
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
    orca.panels.handle('insight.overview', async (query) => {
      if (store.lastScanAt === null) {
        await startupReady
      }
      return buildOverview(query)
    }),
    orca.panels.handle('insight.refresh', async (input) => {
      await readSettings()
      await refreshWorkspaceMap()
      return runRefresh(Boolean(input?.force), 'scan')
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
        pricingOverrideError,
        inProgress: store.inProgress,
        rssMb: Math.round((process.memoryUsage().rss / 1_048_576) * 10) / 10,
      }
    }),
    orca.panels.handle('insight.runs', async (input): Promise<RunsListResponse> => {
      if (store.lastScanAt === null) {
        await startupReady
      }
      const limit = Math.max(1, Math.min(50, Math.round(input?.limit ?? 25)))
      const force = Boolean(input?.force)
      const [runsRes, workersRes] = await Promise.all([
        cli.listRuns(limit, force),
        cli.listAllWorkers(force),
      ])
      const runs = buildRunSummaries(runsRes.runs, workersRes.workers, store.getFiles(), tracker.snapshot())
      return {
        generatedAt: Date.now(),
        runs,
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
      const conf =
        input.confidence === 'exact' || input.confidence === 'inferred' || input.confidence === 'unlinked'
          ? input.confidence
          : 'all'
      const graph = buildRunGraph(snap, store.getFiles(), tracker.snapshot(), pricingTable, conf)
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
      return queryRequests(store.getFiles(), input, pricingTable, {
        historyDays,
        activeWorkspacePath,
        sessionLinks: mergedSessionLinks(),
      })
    }),
    orca.panels.handle('insight.worktreeSpace', async (input) => {
      if (store.lastScanAt === null) {
        await startupReady
      }
      const targetPath = input?.workspacePath?.trim() || activeWorkspacePath
      return worktreeSpace.measure(targetPath, {
        includeDisk: Boolean(input?.includeDisk),
        force: Boolean(input?.force),
      })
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
    await refreshWorkspaceMap()
    if (orca.host.has('workspace.readContext')) {
      try {
        const ctx = await orca.host.call('workspace.readContext', {})
        await syncActiveWorkspaceFromContext(ctx)
      } catch {
        // Ignore when no workspace is focused
      }
    }
    await runRefresh(false, 'scan')
    orca.log(`Orca Insighter v${VERSION} ready (node=${process.version}, sqlite=${getAgySqliteMode()})`)
  })()

  let timer: ReturnType<typeof setInterval> | null = null
  if (!options?.disableTimer) {
    timer = setInterval(() => {
      void runRefresh(false, 'scan')
    }, REFRESH_INTERVAL_MS)
    if (typeof timer.unref === 'function') timer.unref()
  }

  return {
    dispose() {
      if (timer) {
        clearInterval(timer)
        timer = null
      }
      if (persistTimer) {
        clearTimeout(persistTimer)
        persistTimer = null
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
