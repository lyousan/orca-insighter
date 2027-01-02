/**
 * Async `orca orchestration ... --json` collector with bounded concurrency and 15s TTL cache.
 * Uses `execFile` (never `execFileSync`) so worker hooks never stall behind CLI calls.
 * Never invokes `orca orchestration brief` (caller-scoped / forbidden externally).
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual, promisify } from 'node:util'
import { sanitizeSingleLine } from '../../domain/retro-signals'

const execFileAsync = promisify(execFile)

const CACHE_TTL_MS = 15_000
const ACTIVE_CACHE_TTL_MS = 5_000
const WORKTREE_CACHE_TTL_MS = 30_000
const CLI_TIMEOUT_MS = 12_000
const MAX_BUFFER_BYTES = 15 * 1024 * 1024
const MAX_CONCURRENCY = 6
const MAX_WORKER_PAGES = 10
const MAX_DISPATCH_SHOW_TASKS = 120
const MAX_WORKER_SHOW_ACTIVE = 20
const MAX_WORKER_SHOW_FAILED = 10
const MAX_INBOX_MESSAGES = 200
const INBOX_PAYLOAD_SAFE_KEYS = new Set([
  'taskId',
  'dispatchId',
  'runId',
  'outcome',
  'status',
  'questionStatus',
  'askerTold',
  'reason',
])

export interface RawInboxMessage {
  id: string
  run_id: string | null
  from_handle: string | null
  to_handle: string | null
  type: string | null
  subject: string | null
  payload: Record<string, string | number | boolean> | null
  read: number | null
  handled: boolean | null
  thread_id: string | null
  sequence: number | null
  created_at: string | number | null
  delivered_at: string | number | null
  question_status: string | null
  asker_told: boolean | null
}

function sanitizeInboxText(raw: unknown, maxLen: number): string | null {
  return sanitizeSingleLine(raw, maxLen)
}

function sanitizeInboxPayload(raw: unknown): Record<string, string | number | boolean> | null {
  let obj: Record<string, unknown> | null = null
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>
  } else if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>
      }
    } catch {
      return null
    }
  }
  if (!obj) return null
  const out: Record<string, string | number | boolean> = {}
  let count = 0
  for (const [k, v] of Object.entries(obj)) {
    if (!INBOX_PAYLOAD_SAFE_KEYS.has(k)) continue
    if (typeof v === 'string') {
      const s = sanitizeInboxText(v, 64)
      if (s !== null) {
        out[k] = s
        count++
      }
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v
      count++
    } else if (typeof v === 'boolean') {
      out[k] = v
      count++
    }
  }
  return count > 0 ? out : null
}

function normalizeInboxMessage(raw: unknown, runId: string): RawInboxMessage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const id = sanitizeInboxText(rec.id, 96)
  if (!id) return null
  const payload = sanitizeInboxPayload(rec.payload)
  const fromHandle = sanitizeInboxText(rec.from_handle ?? rec.from, 96)
  const toHandle = sanitizeInboxText(rec.to_handle ?? rec.to, 96)
  const readVal =
    typeof rec.read === 'number' && Number.isFinite(rec.read)
      ? rec.read
      : typeof rec.handled === 'boolean'
        ? (rec.handled ? 1 : 0)
        : null
  const handledVal =
    typeof rec.handled === 'boolean'
      ? rec.handled
      : typeof rec.read === 'number' && Number.isFinite(rec.read)
        ? rec.read !== 0
        : null
  const qStatus = sanitizeInboxText(
    rec.question_status ?? rec.questionStatus ?? payload?.questionStatus,
    32
  )
  const askerTold =
    typeof rec.asker_told === 'boolean'
      ? rec.asker_told
      : typeof rec.askerTold === 'boolean'
        ? rec.askerTold
        : typeof payload?.askerTold === 'boolean'
          ? payload.askerTold
          : null
  return {
    id,
    run_id: sanitizeInboxText(rec.run_id, 96) ?? runId,
    from_handle: fromHandle,
    to_handle: toHandle,
    type: sanitizeInboxText(rec.type, 48),
    subject: sanitizeInboxText(rec.subject, 120),
    payload,
    read: readVal,
    handled: handledVal,
    thread_id: sanitizeInboxText(rec.thread_id ?? rec.threadId, 96),
    sequence: typeof rec.sequence === 'number' && Number.isFinite(rec.sequence) ? rec.sequence : null,
    created_at:
      typeof rec.created_at === 'string' || (typeof rec.created_at === 'number' && Number.isFinite(rec.created_at))
        ? rec.created_at
        : null,
    delivered_at:
      typeof rec.delivered_at === 'string' || (typeof rec.delivered_at === 'number' && Number.isFinite(rec.delivered_at))
        ? rec.delivered_at
        : null,
    question_status: qStatus,
    asker_told: askerTold,
  }
}

export type OrcaCliRunner = (args: string[]) => Promise<{ ok: boolean; result?: unknown; error?: string }>

export interface RawWorktreeInfo {
  id: string
  path: string
  displayName?: string | null
  branch?: string | null
  isMainWorktree?: boolean
  repoId?: string | null
  projectId?: string | null
  instanceId?: string | null
  identity?: { key?: string | null; instanceId?: string | null } | null
  parentWorktreeId?: string | null
  childWorktreeIds?: string[] | null
  lineage?: {
    orchestrationRunId?: string | null
    parentWorktreeId?: string | null
  } | null
}

export interface RawRun {
  id: string
  objective?: string
  coordinator_handle?: string | null
  created_at?: string | number | null
  updated_at?: string | number | null
}

export interface RawTask {
  id: string
  run_id: string
  parent_id?: string | null
  deps?: unknown
  task_title?: string | null
  display_name?: string | null
  spec?: string | null
  status?: string | null
  created_at?: string | number | null
  completed_at?: string | number | null
}

export interface RawWorker {
  dispatchId: string
  taskId: string
  runId: string
  workerState?: string | null
  dispatchStatus?: string | null
  agentTerminalHandle?: string | null
  terminalState?: string | null
  coordinatedFrom?: string | null
  resource?: {
    endpointIncarnation?: string | null
    worktreeId?: string | null
    terminalHandle?: string | null
  } | null
  projection?: {
    role?: string | null
    parent?: string | null
    provider?: { id?: string | null; model?: string | null } | null
    workspace?: { id?: string | null; kind?: string | null } | null
    stage?: { worker?: string | null; dispatch?: string | null; detail?: string | null; activity?: string | null } | null
    outcome?: string | null
    liveness?: { verdict?: string | null; observedAt?: number | null; source?: string | null; reason?: string | null; detail?: string | null } | null
    evidence?: { durable?: boolean; liveStatus?: string | null; lastObservedAt?: number | null } | null
  } | null
}

export interface RawDispatchDetail {
  id: string
  task_id: string
  run_id: string
  assignee_orca_session_id?: string | null
  creator_orca_session_id?: string | null
  creator_pane_key?: string | null
  creator_handle?: string | null
  assignee_pane_key?: string | null
  follow_up_of_dispatch_id?: string | null
  retry_of_dispatch_id?: string | null
  depth?: number | null
  status?: string | null
  dispatched_at?: string | number | null
  completed_at?: string | number | null
  created_at?: string | number | null
  last_failure?: string | null
  termination_reason?: string | null
  failure_count?: number | null
}

export interface RawWorkerDetail {
  dispatchId: string
  followUpOf?: string | null
  waitingOnHuman?: string | null
  state?: string | null
  stage?: string | null
  liveness?: string | null
  terminalState?: string | null
  workspace?: string | null
  lastError?: string | null
}

export interface RawGate {
  id?: string
  gate_id?: string
  task_id?: string | null
  taskId?: string | null
  status?: string | null
  title?: string | null
  question?: string | null
  created_at?: string | number | null
  resolved_at?: string | number | null
}

export interface RawCreatorAgentInfo {
  orcaSessionId: string
  agent?: string | null
  worktreeId?: string | null
  paneKey?: string | null
  title?: string | null
  updatedAt?: number | null
  state?: string | null
}

export interface RunSnapshot {
  run: RawRun
  tasks: RawTask[]
  workers: RawWorker[]
  dispatchesByTask: Map<string, RawDispatchDetail>
  workerDetailsByDispatch: Map<string, RawWorkerDetail>
  gates: RawGate[]
  warnings: string[]
  creatorsByOrcaSessionId?: ReadonlyMap<string, RawCreatorAgentInfo>
  inboxMessages?: RawInboxMessage[]
  inboxAvailable?: boolean
}

export interface OpenBrowserTabResult {
  ok: boolean
  reused?: boolean
  pageId?: string | null
  error?: string
}

export interface OpenPluginPanelResult {
  ok: boolean
  pluginKey: string | null
  panelId: string
  error?: string
}

function formatWorktreeSelector(worktree: string | null | undefined): string {
  const trimmed = typeof worktree === 'string' ? worktree.trim() : ''
  if (!trimmed) return 'active'
  if (
    trimmed === 'active' ||
    trimmed === 'current' ||
    /^(?:path|id|folder|name|branch|identity|issue):/i.test(trimmed)
  ) {
    return trimmed
  }
  return `path:${trimmed}`
}

function extractTabPageId(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  for (const key of ['browserPageId', 'pageId', 'id']) {
    if (typeof rec[key] === 'string' && rec[key]) return rec[key] as string
  }
  if (rec.tab && typeof rec.tab === 'object') {
    const tabRec = rec.tab as Record<string, unknown>
    for (const key of ['browserPageId', 'pageId', 'id']) {
      if (typeof tabRec[key] === 'string' && tabRec[key]) return tabRec[key] as string
    }
  }
  return null
}

function resolveOrcaCliBin(): string {
  const fromEnv = process.env.ORCA_CLI_COMMAND?.trim()
  if (fromEnv) return fromEnv
  const binDir = process.env.ORCA_CLI_BIN_DIR?.trim()
  if (binDir) {
    const candidate = path.join(binDir, process.platform === 'win32' ? 'orca.exe' : 'orca')
    if (fs.existsSync(candidate)) return candidate
  }
  if (process.platform === 'darwin') {
    const appBin = '/Applications/Orca.app/Contents/Resources/bin/orca'
    if (fs.existsSync(appBin)) return appBin
  }
  return 'orca'
}

function extractCliExecError(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as { stdout?: unknown; stderr?: unknown; message?: unknown; code?: unknown }
    if (typeof e.stdout === 'string' && e.stdout.trim()) {
      try {
        const parsed = JSON.parse(e.stdout) as { error?: { code?: string; message?: string } }
        if (parsed?.error?.message) {
          const codePrefix = parsed.error.code ? `[${parsed.error.code}] ` : ''
          return `${codePrefix}${parsed.error.message}`.slice(0, 240)
        }
      } catch {
        // Not JSON; fall through
      }
    }
    if (typeof e.stderr === 'string' && e.stderr.trim()) {
      return e.stderr.trim().slice(0, 240)
    }
    if (typeof e.stdout === 'string' && e.stdout.trim()) {
      return e.stdout.trim().slice(0, 240)
    }
    if (typeof e.message === 'string' && e.message.trim()) {
      return e.message.trim().slice(0, 240)
    }
  }
  return String(err).slice(0, 240)
}

export function defaultOrcaCliRunner(): OrcaCliRunner {
  return async (args: string[]) => {
    const bin = resolveOrcaCliBin()
    try {
      const { stdout } = await execFileAsync(bin, [...args, '--json'], {
        encoding: 'utf8',
        timeout: CLI_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER_BYTES,
      })
      const parsed = JSON.parse(stdout) as { ok?: boolean; result?: unknown; error?: { code?: string; message?: string } }
      if (parsed && parsed.ok === false) {
        const codePrefix = parsed.error?.code ? `[${parsed.error.code}] ` : ''
        return { ok: false, error: `${codePrefix}${parsed.error?.message || 'cli_returned_error'}` }
      }
      return { ok: true, result: parsed?.result }
    } catch (err) {
      return {
        ok: false,
        error: extractCliExecError(err),
      }
    }
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let nextIdx = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = nextIdx++
      if (idx >= items.length) return
      results[idx] = await fn(items[idx])
    }
  })
  await Promise.all(workers)
  return results
}

export class OrcaCliCollector {
  private readonly runner: OrcaCliRunner
  private runsCache: { at: number; data: { runs: RawRun[]; warnings: string[] } } | null = null
  private workersCache: { at: number; data: { workers: RawWorker[]; warnings: string[] } } | null = null
  private worktreesCache: { at: number; data: { worktrees: RawWorktreeInfo[]; warnings: string[] } } | null = null
  private inFlightRuns: Promise<{ runs: RawRun[]; warnings: string[] }> | null = null
  private inFlightWorkers: Promise<{ workers: RawWorker[]; warnings: string[] }> | null = null
  private readonly runWorkersCache = new Map<string, { at: number; ttlMs: number; data: { workers: RawWorker[]; warnings: string[] } }>()
  private readonly inFlightRunWorkers = new Map<string, Promise<{ workers: RawWorker[]; warnings: string[] }>>()
  private readonly snapshotCache = new Map<
    string,
    { at: number; ttlMs: number; hasActive: boolean; updatedAt: string | number | null; data: RunSnapshot }
  >()
  private readonly inFlightSnapshots = new Map<string, Promise<RunSnapshot>>()
  private readonly agentInfoCache = new Map<string, { at: number; data: RawCreatorAgentInfo | null }>()
  private readonly inFlightAgentInfo = new Map<string, Promise<RawCreatorAgentInfo | null>>()
  private cachedPluginKey: string | null = null
  public snapshotCacheVersion = 0

  constructor(runner: OrcaCliRunner = defaultOrcaCliRunner()) {
    this.runner = runner
  }

  async listWorktrees(force = false): Promise<{ worktrees: RawWorktreeInfo[]; warnings: string[] }> {
    const now = Date.now()
    if (!force && this.worktreesCache && now - this.worktreesCache.at < WORKTREE_CACHE_TTL_MS) {
      return this.worktreesCache.data
    }
    const res = await this.runner(['worktree', 'list'])
    if (!res.ok) {
      const data = { worktrees: [] as RawWorktreeInfo[], warnings: [`worktree list 失败: ${res.error ?? 'unknown'}`] }
      return data
    }
    const rec = (res.result ?? {}) as { worktrees?: RawWorktreeInfo[] }
    const worktrees = Array.isArray(rec.worktrees) ? rec.worktrees : []
    const data = { worktrees, warnings: [] as string[] }
    this.worktreesCache = { at: now, data }
    return data
  }

  async listRuns(limit = 30, force = false): Promise<{ runs: RawRun[]; warnings: string[] }> {
    const now = Date.now()
    if (!force && this.runsCache && now - this.runsCache.at < CACHE_TTL_MS) {
      return { runs: this.runsCache.data.runs.slice(0, limit), warnings: this.runsCache.data.warnings }
    }
    if (!force && this.inFlightRuns) {
      const data = await this.inFlightRuns
      return { runs: data.runs.slice(0, limit), warnings: data.warnings }
    }
    const fetchLimit = Math.max(limit, 50)
    const promise = (async () => {
      const runs: RawRun[] = []
      const warnings: string[] = []
      let cursor: string | null = null
      const maxPages = Math.max(1, Math.ceil(fetchLimit / 10))
      for (let i = 0; i < Math.min(5, maxPages); i++) {
        const args = ['orchestration', 'run-list', '--full']
        if (cursor) args.push('--cursor', cursor)
        const res = await this.runner(args)
        if (!res.ok) {
          warnings.push(`run-list 失败: ${res.error ?? 'unknown'}`)
          break
        }
        const rec = (res.result ?? {}) as { runs?: RawRun[]; nextCursor?: string | null }
        if (Array.isArray(rec.runs)) runs.push(...rec.runs)
        cursor = typeof rec.nextCursor === 'string' && rec.nextCursor ? rec.nextCursor : null
        if (!cursor || runs.length >= fetchLimit || !rec.runs?.length) break
      }
      const data = { runs, warnings }
      this.runsCache = { at: Date.now(), data }
      return data
    })()
    this.inFlightRuns = promise
    try {
      const data = await promise
      return { runs: data.runs.slice(0, limit), warnings: data.warnings }
    } finally {
      if (this.inFlightRuns === promise) this.inFlightRuns = null
    }
  }

  async listAllWorkers(force = false): Promise<{ workers: RawWorker[]; warnings: string[] }> {
    const now = Date.now()
    if (!force && this.workersCache && now - this.workersCache.at < CACHE_TTL_MS) {
      return this.workersCache.data
    }
    if (!force && this.inFlightWorkers) {
      return this.inFlightWorkers
    }
    const promise = (async () => {
      const workers: RawWorker[] = []
      const warnings: string[] = []
      let cursor: string | null = null
      for (let i = 0; i < MAX_WORKER_PAGES; i++) {
        const args = ['orchestration', 'worker-list', '--full']
        if (cursor) args.push('--cursor', cursor)
        const res = await this.runner(args)
        if (!res.ok) {
          warnings.push(`worker-list 第 ${i + 1} 页失败: ${res.error ?? 'unknown'}`)
          break
        }
        const rec = (res.result ?? {}) as {
          workers?: RawWorker[]
          page?: { hasMore?: boolean; nextCursor?: string | null }
        }
        if (Array.isArray(rec.workers)) workers.push(...rec.workers)
        const hasMore = Boolean(rec.page?.hasMore && rec.page?.nextCursor)
        cursor = hasMore ? (rec.page?.nextCursor ?? null) : null
        if (!cursor) break
      }
      const data = { workers, warnings }
      this.workersCache = { at: Date.now(), data }
      return data
    })()
    this.inFlightWorkers = promise
    try {
      return await promise
    } finally {
      if (this.inFlightWorkers === promise) this.inFlightWorkers = null
    }
  }

  async listRunWorkers(runId: string, force = false): Promise<{ workers: RawWorker[]; warnings: string[] }> {
    const now = Date.now()
    if (!force) {
      const cached = this.runWorkersCache.get(runId)
      if (cached && now - cached.at < cached.ttlMs) return cached.data
      const pending = this.inFlightRunWorkers.get(runId)
      if (pending) return pending
    }
    const promise = (async () => {
      const workers: RawWorker[] = []
      const warnings: string[] = []
      let cursor: string | null = null
      for (let i = 0; i < MAX_WORKER_PAGES; i++) {
        const args = ['orchestration', 'worker-list', '--run', runId, '--full']
        if (cursor) args.push('--cursor', cursor)
        const res = await this.runner(args)
        if (!res.ok) {
          warnings.push(`worker-list 第 ${i + 1} 页失败: ${res.error ?? 'unknown'}`)
          break
        }
        const rec = (res.result ?? {}) as {
          workers?: RawWorker[]
          page?: { hasMore?: boolean; nextCursor?: string | null }
        }
        if (Array.isArray(rec.workers)) workers.push(...rec.workers)
        const hasMore = Boolean(rec.page?.hasMore && rec.page?.nextCursor)
        cursor = hasMore ? (rec.page?.nextCursor ?? null) : null
        if (!cursor) break
      }
      const hasActive = workers.some((w) => {
        const st = `${w.workerState ?? ''} ${w.dispatchStatus ?? ''} ${w.projection?.stage?.activity ?? ''}`.toLowerCase()
        return st.includes('ready') || st.includes('active') || st.includes('working') || st.includes('wait') || st.includes('block') || st.includes('dispatched')
      })
      const data = { workers, warnings }
      this.runWorkersCache.set(runId, { at: Date.now(), ttlMs: hasActive ? ACTIVE_CACHE_TTL_MS : 120_000, data })
      return data
    })()
    this.inFlightRunWorkers.set(runId, promise)
    try {
      return await promise
    } finally {
      if (this.inFlightRunWorkers.get(runId) === promise) this.inFlightRunWorkers.delete(runId)
    }
  }

  async getAgentInfo(orcaSessionId: string, force = false): Promise<RawCreatorAgentInfo | null> {
    if (!orcaSessionId) return null
    const now = Date.now()
    if (!force) {
      const cached = this.agentInfoCache.get(orcaSessionId)
      if (cached && now - cached.at < WORKTREE_CACHE_TTL_MS) return cached.data
      const pending = this.inFlightAgentInfo.get(orcaSessionId)
      if (pending) return pending
    }
    const promise = (async (): Promise<RawCreatorAgentInfo | null> => {
      const res = await this.runner(['agent', 'show', orcaSessionId])
      if (!res.ok || !res.result || typeof res.result !== 'object') {
        this.agentInfoCache.set(orcaSessionId, { at: Date.now(), data: null })
        return null
      }
      const places = (res.result as { places?: unknown[] }).places
      if (!Array.isArray(places) || places.length === 0 || !places[0] || typeof places[0] !== 'object') {
        this.agentInfoCache.set(orcaSessionId, { at: Date.now(), data: null })
        return null
      }
      const p = places[0] as Record<string, unknown>
      const info: RawCreatorAgentInfo = {
        orcaSessionId,
        agent: typeof p.agent === 'string' ? p.agent : null,
        worktreeId: typeof p.worktreeId === 'string' ? p.worktreeId : null,
        paneKey: typeof p.paneKey === 'string' ? p.paneKey : null,
        title: typeof p.title === 'string' ? p.title : null,
        updatedAt: typeof p.updatedAt === 'number' && Number.isFinite(p.updatedAt) ? p.updatedAt : null,
        state: typeof p.state === 'string' ? p.state : null,
      }
      this.agentInfoCache.set(orcaSessionId, { at: Date.now(), data: info })
      return info
    })()
    this.inFlightAgentInfo.set(orcaSessionId, promise)
    try {
      return await promise
    } finally {
      if (this.inFlightAgentInfo.get(orcaSessionId) === promise) {
        this.inFlightAgentInfo.delete(orcaSessionId)
      }
    }
  }

  async getRunSnapshot(
    runId: string,
    force = false,
    opts?: { expectedUpdatedAt?: string | number | null }
  ): Promise<RunSnapshot> {
    const pending = this.inFlightSnapshots.get(runId)
    if (pending && !force) return pending
    const cached = this.snapshotCache.get(runId)
    const expected = opts?.expectedUpdatedAt
    const checkTime = expected != null && cached?.updatedAt != null
    const fresh = cached && !force && cached.data.warnings.length === 0 &&
      (!checkTime || String(expected) === String(cached.updatedAt)) &&
      ((checkTime && !cached.hasActive) || Date.now() - cached.at < cached.ttlMs)
    if (fresh && cached.hasActive) return cached.data

    const promise = this.fetchRunSnapshot(runId, force, cached?.data, Boolean(fresh))
    this.inFlightSnapshots.set(runId, promise)
    try {
      const snap = await promise
      if (this.inFlightSnapshots.get(runId) !== promise || snap === cached?.data) return snap
      if (cached && !cached.data.warnings.length && snap.warnings.length) return snap
      const hasActive = snap.workers.some((w) => {
        const st = `${w.workerState ?? ''} ${w.dispatchStatus ?? ''} ${w.projection?.stage?.activity ?? ''}`.toLowerCase()
        return st.includes('ready') || st.includes('active') || st.includes('working') || st.includes('wait') || st.includes('block') || st.includes('dispatched')
      })
      const updatedAt = snap.run.updated_at ?? opts?.expectedUpdatedAt ?? null
      this.snapshotCache.set(runId, {
        at: Date.now(),
        ttlMs: hasActive ? ACTIVE_CACHE_TTL_MS : 120_000,
        hasActive,
        updatedAt,
        data: snap,
      })
      if (!hasActive && snap.warnings.length === 0 && updatedAt !== null) {
        this.snapshotCacheVersion++
      }
      return snap
    } finally {
      if (this.inFlightSnapshots.get(runId) === promise) {
        this.inFlightSnapshots.delete(runId)
      }
    }
  }

  exportCompletedSnapshots(maxEntries = 60): {
    version: 1
    entries: Array<{
      runId: string
      updatedAt: string | number
      snapshot: {
        run: RawRun
        tasks: RawTask[]
        workers: RawWorker[]
        dispatchesByTask: Array<[string, RawDispatchDetail]>
        workerDetailsByDispatch: Array<[string, RawWorkerDetail]>
        gates: RawGate[]
        warnings: string[]
        creatorsByOrcaSessionId?: Array<[string, RawCreatorAgentInfo]>
        inboxMessages?: RawInboxMessage[]
        inboxAvailable?: boolean
      }
    }>
  } {
    const candidates: Array<{
      runId: string
      updatedAt: string | number
      sortTs: number
      data: RunSnapshot
    }> = []
    for (const [runId, entry] of this.snapshotCache.entries()) {
      if (entry.hasActive || entry.data.warnings.length > 0 || entry.updatedAt === null) continue
      const parsedTs =
        typeof entry.updatedAt === 'number'
          ? entry.updatedAt
          : Date.parse(String(entry.updatedAt))
      candidates.push({
        runId,
        updatedAt: entry.updatedAt,
        sortTs: Number.isFinite(parsedTs) ? parsedTs : 0,
        data: entry.data,
      })
    }
    candidates.sort((a, b) => b.sortTs - a.sortTs || a.runId.localeCompare(b.runId))
    return {
      version: 1,
      entries: candidates.slice(0, Math.max(1, maxEntries)).map((c) => ({
        runId: c.runId,
        updatedAt: c.updatedAt,
        snapshot: {
          run: c.data.run,
          tasks: c.data.tasks,
          workers: c.data.workers,
          dispatchesByTask: [...c.data.dispatchesByTask.entries()],
          workerDetailsByDispatch: [...c.data.workerDetailsByDispatch.entries()],
          gates: c.data.gates,
          warnings: c.data.warnings,
          ...(c.data.creatorsByOrcaSessionId
            ? { creatorsByOrcaSessionId: [...c.data.creatorsByOrcaSessionId.entries()] }
            : {}),
          ...(c.data.inboxMessages ? { inboxMessages: c.data.inboxMessages } : {}),
          ...(typeof c.data.inboxAvailable === 'boolean'
            ? { inboxAvailable: c.data.inboxAvailable }
            : {}),
        },
      })),
    }
  }

  importCompletedSnapshots(raw: unknown): number {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 0
    const rec = raw as { version?: unknown; entries?: unknown }
    if (rec.version !== 1 || !Array.isArray(rec.entries)) return 0
    const now = Date.now()
    let imported = 0
    for (const item of rec.entries) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const e = item as Record<string, unknown>
      const runId = typeof e.runId === 'string' && e.runId ? e.runId : null
      const updatedAt =
        typeof e.updatedAt === 'string' ||
        (typeof e.updatedAt === 'number' && Number.isFinite(e.updatedAt))
          ? e.updatedAt
          : null
      const s = e.snapshot as Record<string, unknown> | undefined
      if (!runId || updatedAt === null || !s || typeof s !== 'object') continue
      if (
        !s.run ||
        typeof s.run !== 'object' ||
        !Array.isArray(s.tasks) ||
        !Array.isArray(s.workers) ||
        !Array.isArray(s.dispatchesByTask) ||
        !Array.isArray(s.workerDetailsByDispatch) ||
        !Array.isArray(s.gates) ||
        !Array.isArray(s.warnings)
      ) {
        continue
      }
      const existing = this.snapshotCache.get(runId)
      if (existing && existing.at > 0 && now - existing.at < existing.ttlMs) continue
      const snap: RunSnapshot = {
        run: s.run as RawRun,
        tasks: s.tasks as RawTask[],
        workers: s.workers as RawWorker[],
        dispatchesByTask: new Map(s.dispatchesByTask as Array<[string, RawDispatchDetail]>),
        workerDetailsByDispatch: new Map(
          s.workerDetailsByDispatch as Array<[string, RawWorkerDetail]>
        ),
        gates: s.gates as RawGate[],
        warnings: s.warnings as string[],
        ...(Array.isArray(s.creatorsByOrcaSessionId)
          ? {
              creatorsByOrcaSessionId: new Map(
                s.creatorsByOrcaSessionId as Array<[string, RawCreatorAgentInfo]>
              ),
            }
          : {}),
        ...(Array.isArray(s.inboxMessages)
          ? { inboxMessages: s.inboxMessages as RawInboxMessage[] }
          : {}),
        ...(typeof s.inboxAvailable === 'boolean' ? { inboxAvailable: s.inboxAvailable } : {}),
      }
      this.snapshotCache.set(runId, {
        at: 0,
        ttlMs: 120_000,
        hasActive: false,
        updatedAt,
        data: snap,
      })
      imported++
    }
    return imported
  }

  private async fetchRunSnapshot(
    runId: string, force: boolean, previous?: RunSnapshot, validateTasks = false
  ): Promise<RunSnapshot> {
    const warnings: string[] = []
    const safeRun = async (args: string[]) => {
      try {
        return await this.runner(args)
      } catch (err) {
        return { ok: false as const, error: err instanceof Error ? err.message.slice(0, 240) : String(err).slice(0, 240) }
      }
    }
    const fetchDetails = () => Promise.all([
      safeRun(['orchestration', 'run-show', '--id', runId, '--full']),
      safeRun(['orchestration', 'gate-list', '--run', runId, '--full']),
      this.listRunWorkers(runId, force || Boolean(previous)),
      safeRun(['orchestration', 'inbox', '--run', runId, '--full']),
    ])
    const coldDetails = previous ? null : fetchDetails()
    // A stable run.updated_at does not imply a stable task list. Probe once and
    // reuse those rows on a miss, retaining tasks that have aged out of the CLI.
    const taskRes = await safeRun(['orchestration', 'task-list', '--run', runId, '--full'])
    const liveTasks = taskRes.ok ? (taskRes.result as { tasks?: RawTask[] } | null)?.tasks : null
    if (!Array.isArray(liveTasks)) {
      warnings.push(`task-list 失败: ${taskRes.error ?? 'invalid response'}`)
      if (previous) return { ...previous, warnings: [...previous.warnings, ...warnings] }
    }
    const byId = new Map(previous?.tasks.map(t => [t.id, t]))
    const current = new Map<string, RawTask>()
    for (const task of Array.isArray(liveTasks) ? liveTasks : []) {
      if (!task?.id || (task.run_id && task.run_id !== runId)) continue
      current.set(task.id, task)
    }
    const changed = [...current.values()].filter(task => !isDeepStrictEqual(byId.get(task.id), task))
    if (validateTasks && previous && !changed.length) return previous
    for (const task of changed) byId.set(task.id, task)
    const tasks = [...byId.values()]

    const [runRes, gateRes, runWorkersRes, inboxRes] = await (coldDetails ?? fetchDetails())

    let run: RawRun = previous?.run ?? { id: runId, objective: runId }
    if (runRes.ok && runRes.result && typeof runRes.result === 'object') {
      const r = (runRes.result as { run?: RawRun }).run
      if (r && typeof r.id === 'string') run = r
    } else if (!runRes.ok) {
      warnings.push(`run-show 失败: ${runRes.error ?? 'unknown'}`)
    }

    let gates: RawGate[] = previous?.gates ?? []
    if (gateRes.ok && gateRes.result && typeof gateRes.result === 'object') {
      const g = (gateRes.result as { gates?: RawGate[] }).gates
      if (Array.isArray(g)) gates = g
    } else if (!gateRes.ok) {
      warnings.push(`gate-list 失败: ${gateRes.error ?? 'unknown'}`)
    }

    let inboxAvailable = false
    let inboxMessages: RawInboxMessage[] = []
    if (!inboxRes.ok) {
      warnings.push(`inbox 失败: ${inboxRes.error ?? 'unknown'}`)
    } else if (inboxRes.result && typeof inboxRes.result === 'object') {
      const msgs = (inboxRes.result as { messages?: unknown }).messages
      if (Array.isArray(msgs)) {
        inboxAvailable = true
        const normalized: RawInboxMessage[] = []
        for (const item of msgs) {
          const m = normalizeInboxMessage(item, runId)
          if (m) normalized.push(m)
          if (normalized.length >= MAX_INBOX_MESSAGES) break
        }
        inboxMessages = normalized
      }
    }

    warnings.push(...runWorkersRes.warnings)
    const byDispatch = new Map(previous?.workers.map(w => [w.dispatchId, w]))
    for (const w of runWorkersRes.workers) {
      if (!w.runId || w.runId === runId) byDispatch.set(w.dispatchId, w)
    }
    const workers = [...byDispatch.values()]

    const toFetch = validateTasks ? changed : [...current.values()]
    const tasksForDispatch = toFetch.slice(0, MAX_DISPATCH_SHOW_TASKS)
    if (toFetch.length > MAX_DISPATCH_SHOW_TASKS) {
      warnings.push(`任务数 ${toFetch.length} 超过上限，仅采集前 ${MAX_DISPATCH_SHOW_TASKS} 条 dispatch-show`)
    }
    const dispatchResults = await mapWithConcurrency(tasksForDispatch, MAX_CONCURRENCY, async (t) => {
      const res = await safeRun(['orchestration', 'dispatch-show', '--task', t.id])
      // A successful lookup can legitimately have no dispatch. Only failures
      // must keep the new task from becoming a permanent completed cache hit.
      if (!res.ok) warnings.push(`dispatch-show 失败: ${t.id}`)
      if (!res.ok || !res.result || typeof res.result !== 'object') return null
      const d = (res.result as { dispatch?: RawDispatchDetail }).dispatch
      return d && typeof d.id === 'string' ? d : null
    })
    const dispatchesByTask = new Map(previous?.dispatchesByTask)
    for (const d of dispatchResults) {
      if (d) dispatchesByTask.set(d.task_id, d)
    }

    // Call worker-show for active/waiting dispatches first (bounded to 20), then fill
    // remaining slots (up to 10 additional) with failed workers so lastError/stage are populated.
    const activeWorkers = workers
      .filter((w) => {
        const st = `${w.workerState ?? ''} ${w.dispatchStatus ?? ''} ${w.projection?.stage?.activity ?? ''}`.toLowerCase()
        return st.includes('ready') || st.includes('active') || st.includes('working') || st.includes('wait') || st.includes('block') || st.includes('dispatched')
      })
      .slice(0, MAX_WORKER_SHOW_ACTIVE)
    const selectedDispatchIds = new Set(activeWorkers.map((w) => w.dispatchId))
    const remainingSlots = Math.min(MAX_WORKER_SHOW_FAILED, MAX_WORKER_SHOW_ACTIVE - activeWorkers.length)
    const failedWorkers = remainingSlots > 0
      ? workers
          .filter((w) => {
            if (selectedDispatchIds.has(w.dispatchId)) return false
            return (
              w.dispatchStatus === 'failed' ||
              w.workerState === 'failed' ||
              w.dispatchStatus === 'failed_preflight' ||
              w.workerState === 'failed_preflight'
            )
          })
          .slice(0, remainingSlots)
      : []
    const workersToShow = failedWorkers.length > 0 ? [...activeWorkers, ...failedWorkers] : activeWorkers

    const workerShowResults = await mapWithConcurrency(workersToShow, MAX_CONCURRENCY, async (w) => {
      const res = await safeRun(['orchestration', 'worker-show', '--dispatch', w.dispatchId])
      if (!res.ok) warnings.push(`worker-show 失败: ${w.dispatchId}`)
      if (!res.ok || !res.result || typeof res.result !== 'object') return null
      const rec = res.result as Record<string, unknown>
      return {
        dispatchId: w.dispatchId,
        followUpOf: typeof rec.followUpOf === 'string' ? rec.followUpOf : null,
        waitingOnHuman: typeof rec.waitingOnHuman === 'string' ? rec.waitingOnHuman : null,
        state: typeof rec.state === 'string' ? rec.state : null,
        stage: typeof rec.stage === 'string' ? rec.stage : null,
        liveness: typeof rec.liveness === 'string' ? rec.liveness : null,
        terminalState: typeof rec.terminalState === 'string' ? rec.terminalState : null,
        workspace: typeof rec.workspace === 'string' ? rec.workspace : null,
        lastError: typeof rec.lastError === 'string' ? rec.lastError : null,
      } satisfies RawWorkerDetail
    })
    const workerDetailsByDispatch = new Map(previous?.workerDetailsByDispatch)
    for (const wd of workerShowResults) {
      if (wd) workerDetailsByDispatch.set(wd.dispatchId, wd)
    }

    const assigneeIds = new Set<string>()
    for (const d of dispatchesByTask.values()) {
      if (d.assignee_orca_session_id) assigneeIds.add(d.assignee_orca_session_id)
    }
    const creatorIds: string[] = []
    for (const d of dispatchesByTask.values()) {
      const cid = d.creator_orca_session_id
      if (cid && !assigneeIds.has(cid) && !creatorIds.includes(cid)) {
        creatorIds.push(cid)
        if (creatorIds.length >= 4) break
      }
    }
    const creatorsByOrcaSessionId = new Map(previous?.creatorsByOrcaSessionId)
    if (creatorIds.length > 0) {
      const creatorResults = await mapWithConcurrency(creatorIds, MAX_CONCURRENCY, (cid) =>
        this.getAgentInfo(cid, force)
      )
      for (const info of creatorResults) {
        if (info) creatorsByOrcaSessionId.set(info.orcaSessionId, info)
      }
    }

    return {
      run,
      tasks,
      workers,
      dispatchesByTask,
      workerDetailsByDispatch,
      gates,
      warnings,
      inboxMessages,
      inboxAvailable,
      ...(creatorsByOrcaSessionId.size > 0 ? { creatorsByOrcaSessionId } : {}),
    }
  }

  async openBrowserTab(
    url: string,
    options?: { worktree?: string | null; originPrefix?: string }
  ): Promise<OpenBrowserTabResult> {
    try {
      const explicitSelector =
        typeof options?.worktree === 'string' && options.worktree.trim()
          ? formatWorktreeSelector(options.worktree)
          : null
      const candidateSelectors: Array<string | null> = []
      if (explicitSelector) candidateSelectors.push(explicitSelector)
      if (!candidateSelectors.includes('active')) candidateSelectors.push('active')
      candidateSelectors.push(null) // final fallback: omit --worktree completely

      let prefix = options?.originPrefix?.trim() || ''
      if (!prefix) {
        try {
          prefix = `${new URL(url).origin}/`
        } catch {
          prefix = url
        }
      }

      const withSelector = (base: string[], sel: string | null): string[] =>
        sel ? [...base, '--worktree', sel] : [...base]

      // 1. Best-effort check for an existing tab matching this standalone server origin.
      let preferredSelector: string | null = candidateSelectors[0] ?? null
      for (const sel of candidateSelectors) {
        const listRes = await this.runner(withSelector(['tab', 'list'], sel))
        if (!listRes.ok) continue
        preferredSelector = sel
        if (listRes.result && typeof listRes.result === 'object') {
          const tabs = (listRes.result as { tabs?: unknown[] }).tabs
          if (Array.isArray(tabs)) {
            const match = tabs.find((item) => {
              if (!item || typeof item !== 'object') return false
              const tabUrl = (item as { url?: unknown }).url
              return typeof tabUrl === 'string' && tabUrl.startsWith(prefix)
            }) as Record<string, unknown> | undefined

            if (match) {
              const pageId = extractTabPageId(match)
              const idx = typeof match.index === 'number' && Number.isFinite(match.index) ? match.index : null
              let switchRes: { ok: boolean; result?: unknown; error?: string } | null = null
              if (pageId) {
                switchRes = await this.runner([...withSelector(['tab', 'switch', '--page', pageId], sel), '--focus'])
              } else if (idx !== null) {
                switchRes = await this.runner([
                  ...withSelector(['tab', 'switch', '--index', String(idx)], sel),
                  '--focus',
                ])
              }
              if (switchRes?.ok) {
                return { ok: true, reused: true, pageId }
              }
            }
          }
        }
        break
      }

      // 2. Otherwise create and focus a new embedded browser tab in Orca, trying fallback selectors.
      const createSelectors: Array<string | null> = [
        preferredSelector,
        ...candidateSelectors.filter((s) => s !== preferredSelector),
      ]
      let lastError = 'orca tab create failed'
      for (const sel of createSelectors) {
        const createRes = await this.runner([...withSelector(['tab', 'create', '--url', url], sel), '--focus'])
        if (createRes.ok) {
          return {
            ok: true,
            reused: false,
            pageId: extractTabPageId(createRes.result),
          }
        }
        if (createRes.error) {
          lastError = createRes.error
        }
      }

      return { ok: false, error: lastError }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message.slice(0, 240) : String(err).slice(0, 240),
      }
    }
  }

  private async resolveOwnPluginKey(panelId: string, forceRefresh = false): Promise<string | null> {
    if (!forceRefresh && this.cachedPluginKey) {
      return this.cachedPluginKey
    }
    const listRes = await this.runner(['plugin', 'list'])
    if (!listRes.ok || !listRes.result || typeof listRes.result !== 'object') {
      return null
    }
    const rawPlugins = (listRes.result as { plugins?: unknown }).plugins
    if (!Array.isArray(rawPlugins)) {
      return null
    }

    type PluginCandidate = {
      pluginKey: string
      score: number
    }
    const liveStatuses = new Set(['running', 'idle', 'restarting'])
    const candidates: PluginCandidate[] = []

    for (const item of rawPlugins) {
      if (!item || typeof item !== 'object') continue
      const rec = item as {
        pluginKey?: unknown
        name?: unknown
        status?: unknown
        isDev?: unknown
        panels?: unknown
      }
      if (typeof rec.pluginKey !== 'string' || !rec.pluginKey.trim()) continue
      const pluginKey = rec.pluginKey.trim()
      const status = typeof rec.status === 'string' ? rec.status : ''
      if (!liveStatuses.has(status)) continue
      const panels = Array.isArray(rec.panels) ? rec.panels : []
      const hasPanel = panels.some(
        (p) => p && typeof p === 'object' && (p as { id?: unknown }).id === panelId
      )
      const isSelfIdentity = pluginKey.endsWith('.insighter') || rec.name === 'Insighter for Orca'
      if (!hasPanel && !isSelfIdentity) continue

      let score = 0
      if (hasPanel && isSelfIdentity) score += 100
      else if (hasPanel) score += 40
      else if (isSelfIdentity) score += 20
      if (status === 'running') score += 10
      if (rec.isDev === true) score += 2
      candidates.push({ pluginKey, score })
    }

    if (candidates.length === 0) return null
    candidates.sort((a, b) => b.score - a.score || a.pluginKey.localeCompare(b.pluginKey))
    this.cachedPluginKey = candidates[0].pluginKey
    return this.cachedPluginKey
  }

  async openPluginPanel(panelId = 'insight-page'): Promise<OpenPluginPanelResult> {
    const cleanPanelId = panelId.trim() || 'insight-page'
    try {
      const usedCache = this.cachedPluginKey !== null
      const pluginKey = await this.resolveOwnPluginKey(cleanPanelId, false)
      if (!pluginKey) {
        return {
          ok: false,
          pluginKey: null,
          panelId: cleanPanelId,
          error: 'Could not resolve Insighter pluginKey from orca plugin list',
        }
      }

      const firstRes = await this.runner(['plugin', 'open', pluginKey, '--panel', cleanPanelId])
      if (firstRes.ok) {
        return { ok: true, pluginKey, panelId: cleanPanelId }
      }

      if (usedCache) {
        this.cachedPluginKey = null
        const retryKey = await this.resolveOwnPluginKey(cleanPanelId, true)
        if (retryKey && retryKey !== pluginKey) {
          const retryRes = await this.runner(['plugin', 'open', retryKey, '--panel', cleanPanelId])
          if (retryRes.ok) {
            return { ok: true, pluginKey: retryKey, panelId: cleanPanelId }
          }
          return {
            ok: false,
            pluginKey: retryKey,
            panelId: cleanPanelId,
            error: retryRes.error ?? 'orca plugin open failed',
          }
        }
      }

      return {
        ok: false,
        pluginKey,
        panelId: cleanPanelId,
        error: firstRes.error ?? 'orca plugin open failed',
      }
    } catch (err) {
      return {
        ok: false,
        pluginKey: this.cachedPluginKey,
        panelId: cleanPanelId,
        error: err instanceof Error ? err.message.slice(0, 240) : String(err).slice(0, 240),
      }
    }
  }
}
