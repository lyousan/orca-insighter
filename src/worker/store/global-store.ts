/**
 * Global persistent archive store (`~/.orca-insighter/`).
 * Stores stripped ParsedSessionFile snapshots (gzipped JSON) and an Orca
 * Project/Workspace registry so Project/Workspace Overviews survive worktree
 * removal and log rotation unless the user opts into auto-cleanup or runs
 * manual cleanup from Settings.
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { gunzip as gunzipCb, gzip as gzipCb } from 'node:zlib'
import { matchesPathOrSubdir, normalizeWorktreePath } from '../../domain/metrics'
import type { ParsedSessionFile } from '../../domain/model'
import type { StorageCleanupMode, StorageStatsResponse } from '../../protocol'

const gzip = promisify(gzipCb)
const gunzip = promisify(gunzipCb)

const ARCHIVE_FILE = 'archive.v1.json.gz'
const REGISTRY_FILE = 'registry.v1.json'
const RUN_SNAPSHOTS_FILE = 'run-snapshots.v1.json.gz'
const DEFAULT_PERSIST_DEBOUNCE_MS = 4_000
const DAY_MS = 86_400_000

export function defaultGlobalDataDir(): string {
  return path.join(os.homedir(), '.orca-insighter')
}

export interface ArchivedProjectRecord {
  id: string
  name: string
  kind: 'git' | 'folder'
  path: string | null
  hidden: boolean
  lastSeenAt: number
  removedAt: number | null
}

export interface ArchivedWorkspaceRecord {
  id: string
  path: string
  name: string
  branch: string | null
  projectId: string
  projectName: string
  kind: 'worktree' | 'folder'
  lastSeenAt: number
  removedAt: number | null
}

interface PersistedArchivePayload {
  version: 1
  savedAt: number
  minRetainedTs: number | null
  purgedWorkspacePaths: string[]
  files: ParsedSessionFile[]
}

interface PersistedRegistryPayload {
  version: 1
  savedAt: number
  projects: ArchivedProjectRecord[]
  workspaces: ArchivedWorkspaceRecord[]
}

function stripCarry(file: ParsedSessionFile): ParsedSessionFile {
  const { codexCarry: _c, piCarry: _p, agyCarry: _a, ...rest } = file
  return rest
}

async function atomicWriteFile(targetPath: string, data: Buffer | string): Promise<void> {
  const dir = path.dirname(targetPath)
  await fs.mkdir(dir, { recursive: true })
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`
  await fs.writeFile(tmpPath, data)
  await fs.rename(tmpPath, targetPath)
}

async function safeFileSize(filePath: string | null): Promise<number> {
  if (!filePath) return 0
  try {
    const st = await fs.stat(filePath)
    return st.isFile() ? st.size : 0
  } catch {
    return 0
  }
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

export class GlobalArchiveStore {
  private readonly dataDir: string | null
  private readonly archivePath: string | null
  private readonly registryPath: string | null
  private readonly runSnapshotsPath: string | null
  private readonly persistDebounceMs: number

  private readonly archivedByPath = new Map<string, ParsedSessionFile>()
  private readonly projects = new Map<string, ArchivedProjectRecord>()
  private readonly workspacesByPath = new Map<string, ArchivedWorkspaceRecord>()
  private readonly purgedWorkspacePaths = new Set<string>()
  private minRetainedTs: number | null = null
  private runSnapshotsPayload: unknown = null

  private archiveDirty = false
  private registryDirty = false
  private runSnapshotsDirty = false
  private persistTimer: ReturnType<typeof setTimeout> | null = null
  private flushTail: Promise<void> = Promise.resolve()

  constructor(dataDir: string | null = defaultGlobalDataDir(), opts?: { persistDebounceMs?: number }) {
    this.dataDir = dataDir
    this.archivePath = dataDir ? path.join(dataDir, ARCHIVE_FILE) : null
    this.registryPath = dataDir ? path.join(dataDir, REGISTRY_FILE) : null
    this.runSnapshotsPath = dataDir ? path.join(dataDir, RUN_SNAPSHOTS_FILE) : null
    this.persistDebounceMs = opts?.persistDebounceMs ?? DEFAULT_PERSIST_DEBOUNCE_MS
  }

  get dir(): string | null {
    return this.dataDir
  }

  get retainedAfterTs(): number | null {
    return this.minRetainedTs
  }

  dispose(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
  }

  async load(): Promise<void> {
    if (this.archivePath) {
      try {
        const raw = await fs.readFile(this.archivePath)
        const jsonBuf = await gunzip(raw)
        const parsed = JSON.parse(jsonBuf.toString('utf8')) as Partial<PersistedArchivePayload>
        if (parsed && parsed.version === 1) {
          this.minRetainedTs =
            typeof parsed.minRetainedTs === 'number' && Number.isFinite(parsed.minRetainedTs)
              ? parsed.minRetainedTs
              : null
          if (Array.isArray(parsed.purgedWorkspacePaths)) {
            for (const p of parsed.purgedWorkspacePaths) {
              const norm = normalizeWorktreePath(typeof p === 'string' ? p : null)
              if (norm) this.purgedWorkspacePaths.add(norm)
            }
          }
          if (Array.isArray(parsed.files)) {
            for (const f of parsed.files) {
              if (f && typeof f.filePath === 'string' && f.session && Array.isArray(f.requests)) {
                this.archivedByPath.set(f.filePath, stripCarry(f))
              }
            }
          }
        }
      } catch {
        // Ignore missing or corrupt archive file
      }
    }

    if (this.registryPath) {
      try {
        const text = await fs.readFile(this.registryPath, 'utf8')
        const parsed = JSON.parse(text) as Partial<PersistedRegistryPayload>
        if (parsed && parsed.version === 1) {
          if (Array.isArray(parsed.projects)) {
            for (const p of parsed.projects) {
              if (p && typeof p.id === 'string' && typeof p.name === 'string') {
                this.projects.set(p.id, {
                  id: p.id,
                  name: p.name,
                  kind: p.kind === 'folder' ? 'folder' : 'git',
                  path: normalizeWorktreePath(p.path),
                  hidden: Boolean(p.hidden),
                  lastSeenAt: typeof p.lastSeenAt === 'number' ? p.lastSeenAt : 0,
                  removedAt: typeof p.removedAt === 'number' ? p.removedAt : null,
                })
              }
            }
          }
          if (Array.isArray(parsed.workspaces)) {
            for (const w of parsed.workspaces) {
              const norm = normalizeWorktreePath(w?.path)
              if (w && norm && typeof w.id === 'string') {
                this.workspacesByPath.set(norm, {
                  id: w.id,
                  path: norm,
                  name: typeof w.name === 'string' ? w.name : norm,
                  branch: typeof w.branch === 'string' ? w.branch : null,
                  projectId: typeof w.projectId === 'string' ? w.projectId : '__other__',
                  projectName: typeof w.projectName === 'string' ? w.projectName : 'Other',
                  kind: w.kind === 'folder' ? 'folder' : 'worktree',
                  lastSeenAt: typeof w.lastSeenAt === 'number' ? w.lastSeenAt : 0,
                  removedAt: typeof w.removedAt === 'number' ? w.removedAt : null,
                })
              }
            }
          }
        }
      } catch {
        // Ignore missing or corrupt registry file
      }
    }
  }

  private schedulePersist(): void {
    if (!this.dataDir || this.persistTimer) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      void this.flushNow().catch(() => {
        // Non-fatal background write error
      })
    }, this.persistDebounceMs)
    if (typeof this.persistTimer.unref === 'function') this.persistTimer.unref()
  }

  getArchivedFiles(): readonly ParsedSessionFile[] {
    return [...this.archivedByPath.values()]
  }

  async loadRunSnapshots(): Promise<unknown | null> {
    if (!this.runSnapshotsPath) return null
    try {
      const raw = await fs.readFile(this.runSnapshotsPath)
      const jsonBuf = await gunzip(raw)
      return JSON.parse(jsonBuf.toString('utf8')) as unknown
    } catch {
      return null
    }
  }

  saveRunSnapshots(payload: unknown): void {
    if (!this.dataDir) return
    this.runSnapshotsPayload = payload
    this.runSnapshotsDirty = true
    this.schedulePersist()
  }

  async flushNow(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    if (!this.dataDir) {
      this.archiveDirty = false
      this.registryDirty = false
      this.runSnapshotsDirty = false
      return
    }
    const task = this.flushTail.then(async () => {
      if (this.archiveDirty && this.archivePath) {
        this.archiveDirty = false
        const payload: PersistedArchivePayload = {
          version: 1,
          savedAt: Date.now(),
          minRetainedTs: this.minRetainedTs,
          purgedWorkspacePaths: [...this.purgedWorkspacePaths],
          files: [...this.archivedByPath.values()],
        }
        const gz = await gzip(Buffer.from(JSON.stringify(payload), 'utf8'))
        await atomicWriteFile(this.archivePath, gz)
      }
      if (this.registryDirty && this.registryPath) {
        this.registryDirty = false
        const payload: PersistedRegistryPayload = {
          version: 1,
          savedAt: Date.now(),
          projects: [...this.projects.values()],
          workspaces: [...this.workspacesByPath.values()],
        }
        await atomicWriteFile(this.registryPath, JSON.stringify(payload))
      }
      if (this.runSnapshotsDirty && this.runSnapshotsPath) {
        this.runSnapshotsDirty = false
        const gz = await gzip(Buffer.from(JSON.stringify(this.runSnapshotsPayload), 'utf8'))
        await atomicWriteFile(this.runSnapshotsPath, gz)
      }
    })
    this.flushTail = task.then(
      () => undefined,
      () => undefined
    )
    return task
  }

  isSuppressed(file: ParsedSessionFile): boolean {
    const fileEnd = file.session.endedAt ?? file.mtimeMs
    if (this.minRetainedTs !== null && fileEnd < this.minRetainedTs) return true
    const cwd = normalizeWorktreePath(file.session.cwd)
    if (cwd) {
      for (const purged of this.purgedWorkspacePaths) {
        if (matchesPathOrSubdir(cwd, purged)) return true
      }
    }
    return false
  }

  ingestLiveFiles(files: readonly ParsedSessionFile[], enabled: boolean): boolean {
    if (!enabled) return false
    let changed = false
    for (const file of files) {
      if (this.isSuppressed(file)) continue
      const prev = this.archivedByPath.get(file.filePath)
      if (
        !prev ||
        prev.mtimeMs !== file.mtimeMs ||
        prev.size !== file.size ||
        prev.requests.length !== file.requests.length ||
        (prev.schemaVersion ?? 1) !== (file.schemaVersion ?? 1)
      ) {
        this.archivedByPath.set(file.filePath, stripCarry(file))
        changed = true
      }
    }
    if (changed) {
      this.archiveDirty = true
      this.schedulePersist()
    }
    return changed
  }

  getMergedFiles(liveFiles: readonly ParsedSessionFile[], enabled: boolean): ParsedSessionFile[] {
    const liveFiltered = liveFiles.filter((f) => !this.isSuppressed(f))
    if (!enabled) return liveFiltered

    const seenPaths = new Set<string>()
    const seenSessionKeys = new Set<string>()
    const out: ParsedSessionFile[] = []
    for (const f of liveFiltered) {
      seenPaths.add(f.filePath)
      seenSessionKeys.add(`${f.provider}:${f.session.sessionId}`)
      out.push(f)
    }
    for (const f of this.archivedByPath.values()) {
      if (this.isSuppressed(f)) continue
      if (seenPaths.has(f.filePath)) continue
      const sKey = `${f.provider}:${f.session.sessionId}`
      if (seenSessionKeys.has(sKey)) continue
      seenPaths.add(f.filePath)
      seenSessionKeys.add(sKey)
      out.push(f)
    }
    return out
  }

  syncRegistry(
    liveProjects: readonly { id: string; name: string; kind: 'git' | 'folder'; path: string | null; hidden: boolean }[],
    liveWorkspaces: readonly {
      id: string
      path: string
      name: string
      branch: string | null
      projectId: string
      projectName: string
      kind: 'worktree' | 'folder'
    }[],
    opts?: { projectListAuthoritative?: boolean; cleanupOnRemove?: boolean }
  ): { removedProjectIds: string[]; purgedPaths: string[] } {
    const now = Date.now()
    const liveProjectIds = new Set<string>()
    const liveWsPaths = new Set<string>()
    let dirty = false

    for (const p of liveProjects) {
      liveProjectIds.add(p.id)
      const normPath = normalizeWorktreePath(p.path)
      const prev = this.projects.get(p.id)
      if (
        !prev ||
        prev.name !== p.name ||
        prev.kind !== p.kind ||
        prev.path !== normPath ||
        prev.hidden !== Boolean(p.hidden) ||
        prev.removedAt !== null
      ) {
        this.projects.set(p.id, {
          id: p.id,
          name: p.name,
          kind: p.kind,
          path: normPath,
          hidden: Boolean(p.hidden),
          lastSeenAt: now,
          removedAt: null,
        })
        dirty = true
      } else {
        prev.lastSeenAt = now
      }
    }

    for (const w of liveWorkspaces) {
      const norm = normalizeWorktreePath(w.path)
      if (!norm) continue
      liveWsPaths.add(norm)
      if (this.purgedWorkspacePaths.delete(norm)) {
        this.archiveDirty = true
      }
      const prev = this.workspacesByPath.get(norm)
      if (
        !prev ||
        prev.id !== w.id ||
        prev.name !== w.name ||
        prev.branch !== w.branch ||
        prev.projectId !== w.projectId ||
        prev.projectName !== w.projectName ||
        prev.kind !== w.kind ||
        prev.removedAt !== null
      ) {
        this.workspacesByPath.set(norm, {
          id: w.id,
          path: norm,
          name: w.name,
          branch: w.branch,
          projectId: w.projectId,
          projectName: w.projectName,
          kind: w.kind,
          lastSeenAt: now,
          removedAt: null,
        })
        dirty = true
      } else {
        prev.lastSeenAt = now
      }
    }

    const removedProjectIds: string[] = []
    const purgedPaths: string[] = []

    if (opts?.projectListAuthoritative) {
      for (const proj of [...this.projects.values()]) {
        if (liveProjectIds.has(proj.id) || proj.removedAt !== null) continue
        removedProjectIds.push(proj.id)
        if (opts.cleanupOnRemove) {
          const res = this.purgeProject(proj.id, true)
          purgedPaths.push(...res.purgedPaths)
        } else {
          proj.removedAt = now
          dirty = true
        }
      }
    }

    if (opts?.projectListAuthoritative) {
      for (const ws of [...this.workspacesByPath.values()]) {
        if (liveWsPaths.has(ws.path) || ws.removedAt !== null) continue
        if (opts.cleanupOnRemove) {
          this.purgeWorkspacePath(ws.path, true)
          purgedPaths.push(ws.path)
        } else {
          ws.removedAt = now
          dirty = true
        }
      }
    }

    if (dirty) {
      this.registryDirty = true
      this.schedulePersist()
    }
    return { removedProjectIds, purgedPaths }
  }

  markWorkspaceRemoved(wsPath: string | null): void {
    const norm = normalizeWorktreePath(wsPath)
    if (!norm) return
    const ws = this.workspacesByPath.get(norm)
    if (ws && ws.removedAt === null) {
      ws.removedAt = Date.now()
      this.registryDirty = true
      this.schedulePersist()
    }
  }

  unpurgeWorkspacePath(wsPath: string | null): void {
    const norm = normalizeWorktreePath(wsPath)
    if (!norm) return
    if (this.purgedWorkspacePaths.delete(norm)) {
      this.archiveDirty = true
      this.schedulePersist()
    }
  }

  purgeWorkspacePath(wsPath: string | null, suppress = true): { removedSessions: number; removedWorkspaces: number } {
    const norm = normalizeWorktreePath(wsPath)
    if (!norm) return { removedSessions: 0, removedWorkspaces: 0 }

    let removedSessions = 0
    for (const [fp, f] of [...this.archivedByPath.entries()]) {
      const cwd = normalizeWorktreePath(f.session.cwd)
      if (matchesPathOrSubdir(cwd, norm)) {
        this.archivedByPath.delete(fp)
        removedSessions++
      }
    }
    let removedWorkspaces = 0
    for (const [wp] of [...this.workspacesByPath.entries()]) {
      if (matchesPathOrSubdir(wp, norm)) {
        this.workspacesByPath.delete(wp)
        removedWorkspaces++
      }
    }
    if (suppress) {
      this.purgedWorkspacePaths.add(norm)
    }
    this.archiveDirty = true
    this.registryDirty = true
    this.schedulePersist()
    return { removedSessions, removedWorkspaces }
  }

  purgeProject(
    projectId: string,
    suppress = true
  ): { removedSessions: number; removedWorkspaces: number; purgedPaths: string[] } {
    const paths = new Set<string>()
    const proj = this.projects.get(projectId)
    if (proj?.path) paths.add(proj.path)
    for (const ws of this.workspacesByPath.values()) {
      if (ws.projectId === projectId) paths.add(ws.path)
    }

    let removedSessions = 0
    let removedWorkspaces = 0
    for (const p of paths) {
      const res = this.purgeWorkspacePath(p, suppress)
      removedSessions += res.removedSessions
      removedWorkspaces += res.removedWorkspaces
    }
    if (this.projects.delete(projectId)) {
      this.registryDirty = true
    }
    this.schedulePersist()
    return { removedSessions, removedWorkspaces, purgedPaths: [...paths] }
  }

  getRegisteredProjects(): ArchivedProjectRecord[] {
    return [...this.projects.values()]
  }

  getRegisteredWorkspaces(): ArchivedWorkspaceRecord[] {
    return [...this.workspacesByPath.values()]
  }

  getRegisteredWorkspacePathsForProject(projectId: string): string[] {
    const out = new Set<string>()
    const proj = this.projects.get(projectId)
    if (proj?.path) out.add(proj.path)
    for (const ws of this.workspacesByPath.values()) {
      if (ws.projectId === projectId) out.add(ws.path)
    }
    return [...out]
  }

  clearSuppressionOnRebuild(): void {
    let changed = false
    if (this.minRetainedTs !== null) {
      this.minRetainedTs = null
      changed = true
    }
    if (this.purgedWorkspacePaths.size > 0) {
      this.purgedWorkspacePaths.clear()
      changed = true
    }
    if (changed) {
      this.archiveDirty = true
      this.schedulePersist()
    }
  }

  async getMissingWorkspaceSummary(liveWorkspacePaths: ReadonlySet<string>): Promise<{
    missingPaths: string[]
    missingSessions: number
  }> {
    const candidatePaths = new Set<string>()
    for (const f of this.archivedByPath.values()) {
      const cwd = normalizeWorktreePath(f.session.cwd)
      if (cwd && !liveWorkspacePaths.has(cwd)) candidatePaths.add(cwd)
    }
    for (const w of this.workspacesByPath.values()) {
      if (!liveWorkspacePaths.has(w.path)) candidatePaths.add(w.path)
    }

    const missingSet = new Set<string>()
    await Promise.all(
      [...candidatePaths].map(async (p) => {
        if (!(await pathExists(p))) missingSet.add(p)
      })
    )

    let missingSessions = 0
    if (missingSet.size > 0) {
      for (const f of this.archivedByPath.values()) {
        const cwd = normalizeWorktreePath(f.session.cwd)
        if (cwd && missingSet.has(cwd)) missingSessions++
      }
    }
    return { missingPaths: [...missingSet], missingSessions }
  }

  async getStats(opts: {
    globalStorageEnabled: boolean
    cleanupOnRemove: boolean
    cacheBytes: number
    liveWorkspacePaths: ReadonlySet<string>
  }): Promise<StorageStatsResponse> {
    let archiveBytes = await safeFileSize(this.archivePath)
    let registryBytes = await safeFileSize(this.registryPath)

    if ((archiveBytes === 0 && this.archivedByPath.size > 0) || !this.archivePath) {
      if (this.archivedByPath.size > 0) {
        archiveBytes = Buffer.byteLength(
          JSON.stringify({
            version: 1,
            files: [...this.archivedByPath.values()],
          }),
          'utf8'
        )
      }
    }
    if ((registryBytes === 0 && (this.projects.size > 0 || this.workspacesByPath.size > 0)) || !this.registryPath) {
      if (this.projects.size > 0 || this.workspacesByPath.size > 0) {
        registryBytes = Buffer.byteLength(
          JSON.stringify({
            version: 1,
            projects: [...this.projects.values()],
            workspaces: [...this.workspacesByPath.values()],
          }),
          'utf8'
        )
      }
    }

    let archivedRequests = 0
    for (const f of this.archivedByPath.values()) {
      archivedRequests += f.requests.length
    }
    const missing = await this.getMissingWorkspaceSummary(opts.liveWorkspacePaths)
    const runSnapshotsBytes = await safeFileSize(this.runSnapshotsPath)
    const cacheBytes = Math.max(0, Math.round(opts.cacheBytes)) + runSnapshotsBytes

    return {
      generatedAt: Date.now(),
      globalStorageEnabled: opts.globalStorageEnabled,
      cleanupOnRemove: opts.cleanupOnRemove,
      dataDir: this.dataDir,
      totalBytes: archiveBytes + registryBytes + cacheBytes,
      archiveBytes,
      registryBytes,
      cacheBytes,
      archivedSessions: this.archivedByPath.size,
      archivedRequests,
      missingWorkspaceCount: missing.missingPaths.length,
      missingWorkspaceSessions: missing.missingSessions,
      registeredProjects: this.projects.size,
      registeredWorkspaces: this.workspacesByPath.size,
      minRetainedTs: this.minRetainedTs,
    }
  }

  async cleanup(
    mode: StorageCleanupMode,
    opts: { liveWorkspacePaths: ReadonlySet<string>; nowMs?: number }
  ): Promise<{ removedSessions: number; removedWorkspaces: number; removedPaths: string[] }> {
    const now = opts.nowMs ?? Date.now()
    let removedSessions = 0
    let removedWorkspaces = 0
    const removedPaths: string[] = []

    if (mode === 'all') {
      removedSessions = this.archivedByPath.size
      this.archivedByPath.clear()
      for (const [wp, w] of [...this.workspacesByPath.entries()]) {
        if (w.removedAt !== null) {
          this.workspacesByPath.delete(wp)
          removedWorkspaces++
          removedPaths.push(wp)
        }
      }
      for (const [pid, p] of [...this.projects.entries()]) {
        if (p.removedAt !== null) this.projects.delete(pid)
      }
      this.minRetainedTs = now
      this.purgedWorkspacePaths.clear()
      this.runSnapshotsPayload = null
      this.runSnapshotsDirty = false
      if (this.runSnapshotsPath) {
        await fs.unlink(this.runSnapshotsPath).catch(() => {})
      }
      this.archiveDirty = true
      this.registryDirty = true
    } else if (mode === 'older_than_7d' || mode === 'older_than_30d') {
      const days = mode === 'older_than_7d' ? 7 : 30
      const cutoff = now - days * DAY_MS
      for (const [fp, f] of [...this.archivedByPath.entries()]) {
        const ts = f.session.endedAt ?? f.mtimeMs
        if (ts < cutoff) {
          this.archivedByPath.delete(fp)
          removedSessions++
        }
      }
      for (const [wp, w] of [...this.workspacesByPath.entries()]) {
        if (w.removedAt !== null && w.lastSeenAt < cutoff) {
          this.workspacesByPath.delete(wp)
          removedWorkspaces++
          removedPaths.push(wp)
        }
      }
      this.minRetainedTs = this.minRetainedTs === null ? cutoff : Math.max(this.minRetainedTs, cutoff)
      this.archiveDirty = true
      this.registryDirty = true
    } else if (mode === 'missing_workspaces') {
      const missing = await this.getMissingWorkspaceSummary(opts.liveWorkspacePaths)
      for (const p of missing.missingPaths) {
        const res = this.purgeWorkspacePath(p, true)
        removedSessions += res.removedSessions
        removedWorkspaces += res.removedWorkspaces
        removedPaths.push(p)
      }
    }

    await this.flushNow()
    return { removedSessions, removedWorkspaces, removedPaths }
  }
}
