/**
 * In-memory incremental index store backed by `mtimeMs + byteOffset` streaming parses.
 * Prunes files older than `historyDays` BEFORE opening them (critical for Pi's 5k+ files).
 */
import type { Dirent } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { PARSER_SCHEMA_VERSION, type AgentProvider, type ParsedSessionFile } from '../../domain/model'
import type { RefreshResult } from '../../protocol'
import { getAgyDbPathForTranscript, getAgyDbVersionKey, parseAgyFile } from '../collectors/parsers/agy'
import { parseCodexFile } from '../collectors/parsers/codex'
import { parsePiFile } from '../collectors/parsers/pi'

const SKIP_DIRS = new Set(['.system_generated', 'steps', 'scratch', 'node_modules', '.git'])
const MAX_DISCOVER_CONCURRENCY = 16
const MAX_PARSE_CONCURRENCY = 6
const MAX_DELTA_LOG_ENTRIES = 64

export interface RefreshFileTarget {
  filePath: string
  provider: AgentProvider
}

export interface IncrementalRefreshResult extends RefreshResult {
  changed: boolean
  requestsChanged: boolean
  addedRequests: number
  evictedFiles: number
}

export type RequestsDeltaSince =
  | { kind: 'unchanged' }
  | { kind: 'reset' }
  | { kind: 'delta'; fileStartIndices: Map<string, number> }

export interface IndexRoots {
  codexDir: string
  piDir: string
  agyOrcaDir: string
  agyGeminiDir: string
}

export function defaultIndexRoots(): IndexRoots {
  const home = os.homedir()
  return {
    codexDir: path.join(home, '.codex', 'sessions'),
    piDir: path.join(home, '.pi', 'agent', 'sessions'),
    agyOrcaDir: path.join(home, 'Library', 'Application Support', 'orca', 'agy-sessions'),
    agyGeminiDir: path.join(home, '.gemini', 'antigravity', 'brain'),
  }
}

interface DiscoveredFile {
  filePath: string
  provider: AgentProvider
  mtimeMs: number
  size: number
}

async function runPool<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return
  let nextIdx = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = nextIdx++
      if (idx >= items.length) return
      await fn(items[idx])
    }
  })
  await Promise.all(workers)
}

async function statTranscriptIfRecent(
  filePath: string,
  provider: AgentProvider,
  cutoffMs: number,
  out: DiscoveredFile[]
): Promise<void> {
  try {
    const st = await fs.stat(filePath)
    if (st.isFile() && st.mtimeMs >= cutoffMs) {
      out.push({ filePath, provider, mtimeMs: st.mtimeMs, size: st.size })
    }
  } catch {
    // ignore missing or disappearing files
  }
}

async function discoverAgyOrca(rootDir: string, cutoffMs: number, out: DiscoveredFile[]): Promise<void> {
  let hashEnts: Dirent[]
  try {
    hashEnts = await fs.readdir(rootDir, { withFileTypes: true })
  } catch {
    return
  }
  const hashDirs = hashEnts.filter((e) => e.isDirectory()).map((e) => path.join(rootDir, e.name, 'brain'))
  const candidateTranscripts: string[] = []
  await runPool(hashDirs, MAX_DISCOVER_CONCURRENCY, async (brainDir) => {
    let convEnts: Dirent[]
    try {
      convEnts = await fs.readdir(brainDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const conv of convEnts) {
      if (conv.isDirectory()) {
        candidateTranscripts.push(path.join(brainDir, conv.name, '.system_generated', 'logs', 'transcript.jsonl'))
      }
    }
  })
  await runPool(candidateTranscripts, MAX_DISCOVER_CONCURRENCY, async (fp) => {
    await statTranscriptIfRecent(fp, 'agy', cutoffMs, out)
  })
}

async function discoverAgyGemini(rootDir: string, cutoffMs: number, out: DiscoveredFile[]): Promise<void> {
  let convEnts: Dirent[]
  try {
    convEnts = await fs.readdir(rootDir, { withFileTypes: true })
  } catch {
    return
  }
  const candidates = convEnts
    .filter((e) => e.isDirectory())
    .map((e) => path.join(rootDir, e.name, '.system_generated', 'logs', 'transcript.jsonl'))
  await runPool(candidates, MAX_DISCOVER_CONCURRENCY, async (fp) => {
    await statTranscriptIfRecent(fp, 'agy', cutoffMs, out)
  })
}

async function discoverGeneric(
  rootDir: string,
  provider: AgentProvider,
  matchFileName: (name: string) => boolean,
  cutoffMs: number,
  out: DiscoveredFile[],
  maxDepth = 10
): Promise<void> {
  const candidates: string[] = []
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }]

  while (queue.length > 0) {
    const batch = queue.splice(0, MAX_DISCOVER_CONCURRENCY)
    await runPool(batch, MAX_DISCOVER_CONCURRENCY, async ({ dir, depth }) => {
      if (depth > maxDepth) return
      let ents: Dirent[]
      try {
        ents = await fs.readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const ent of ents) {
        const full = path.join(dir, ent.name)
        if (ent.isDirectory()) {
          if (!SKIP_DIRS.has(ent.name)) queue.push({ dir: full, depth: depth + 1 })
        } else if (ent.isFile() && matchFileName(ent.name)) {
          candidates.push(full)
        }
      }
    })
  }

  await runPool(candidates, MAX_DISCOVER_CONCURRENCY, async (fp) => {
    await statTranscriptIfRecent(fp, provider, cutoffMs, out)
  })
}

function hasCarry(prev: ParsedSessionFile | undefined): boolean {
  if (!prev) return false
  if (prev.provider === 'codex') return Boolean(prev.codexCarry)
  if (prev.provider === 'pi') return Boolean(prev.piCarry)
  return Boolean(prev.agyCarry)
}

export class IndexStore {
  private readonly roots: IndexRoots
  private readonly entries = new Map<string, ParsedSessionFile>()
  private readonly agyDbVersionByFile = new Map<string, string | null>()
  private filesCache: readonly ParsedSessionFile[] | null = null
  private opTail: Promise<void> = Promise.resolve()
  private activeOps = 0
  private refreshInFlight: Promise<IncrementalRefreshResult> | null = null
  private lastHistoryDays = 14
  private indexedDaysHighWater = 0
  private readonly deltaLog: Array<{ revision: number; appendedByFile: Map<string, number> }> = []

  public revision = 0
  public requestsRevision = 0
  public lastResetRevision = 0
  public lastScanAt: number | null = null
  public lastScanMs = 0
  public lastCacheHits = 0
  public lastParseErrors = 0

  constructor(roots: IndexRoots = defaultIndexRoots()) {
    this.roots = roots
  }

  get inProgress(): boolean {
    return this.activeOps > 0
  }

  get indexedDays(): number {
    return this.indexedDaysHighWater
  }

  markRequestsReset(): void {
    this.requestsRevision++
    this.lastResetRevision = this.requestsRevision
    this.deltaLog.length = 0
  }

  getRequestsDeltaSince(sinceRevision: number): RequestsDeltaSince {
    if (!Number.isFinite(sinceRevision) || sinceRevision < 0) return { kind: 'reset' }
    if (sinceRevision >= this.requestsRevision) return { kind: 'unchanged' }
    if (sinceRevision < this.lastResetRevision) return { kind: 'reset' }
    if (this.deltaLog.length === 0 || this.deltaLog[0].revision > sinceRevision + 1) {
      return { kind: 'reset' }
    }
    const fileStartIndices = new Map<string, number>()
    for (const entry of this.deltaLog) {
      if (entry.revision <= sinceRevision) continue
      for (const [fp, startIdx] of entry.appendedByFile.entries()) {
        const existing = fileStartIndices.get(fp)
        fileStartIndices.set(fp, existing === undefined ? startIdx : Math.min(existing, startIdx))
      }
    }
    return { kind: 'delta', fileStartIndices }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    this.activeOps++
    const run = this.opTail.then(fn, fn)
    this.opTail = run.then(
      () => undefined,
      () => undefined
    )
    return run.finally(() => {
      this.activeOps = Math.max(0, this.activeOps - 1)
    })
  }

  private recordChangeSummary(
    resetCache: boolean,
    hadReset: boolean,
    evictedCount: number,
    changedFiles: number,
    addedRequests: number,
    appendedByFile: Map<string, number>
  ): { changed: boolean; requestsChanged: boolean } {
    const changed = resetCache || changedFiles > 0 || evictedCount > 0
    if (changed) {
      this.filesCache = null
      this.revision++
    }
    let requestsChanged = false
    if (resetCache || hadReset || evictedCount > 0) {
      this.markRequestsReset()
      requestsChanged = true
    } else if (addedRequests > 0) {
      this.requestsRevision++
      this.deltaLog.push({ revision: this.requestsRevision, appendedByFile })
      while (this.deltaLog.length > MAX_DELTA_LOG_ENTRIES) {
        this.deltaLog.shift()
      }
      requestsChanged = true
    }
    return { changed, requestsChanged }
  }

  private classifyParsedDelta(
    filePath: string,
    prev: ParsedSessionFile | undefined,
    next: ParsedSessionFile,
    isAppend: boolean,
    appendedByFile: Map<string, number>
  ): { added: number; hadReset: boolean } {
    if (prev && isAppend && next.requests.length >= prev.requests.length) {
      if (next.session.parentSessionId !== prev.session.parentSessionId) {
        return { added: next.requests.length - prev.requests.length, hadReset: true }
      }
      const added = next.requests.length - prev.requests.length
      if (added > 0) {
        const existing = appendedByFile.get(filePath)
        appendedByFile.set(filePath, existing === undefined ? prev.requests.length : Math.min(existing, prev.requests.length))
      }
      return { added, hadReset: false }
    }
    if (!prev) {
      const added = next.requests.length
      if (next.session.parentSessionId) {
        return { added, hadReset: true }
      }
      if (added > 0) {
        appendedByFile.set(filePath, 0)
      }
      return { added, hadReset: false }
    }
    return { added: next.requests.length, hadReset: true }
  }

  private recomputeParseErrors(): number {
    let parseErrors = 0
    for (const entry of this.entries.values()) {
      parseErrors += entry.parseErrors
    }
    return parseErrors
  }

  seedFromArchive(files: readonly ParsedSessionFile[]): number {
    let seeded = 0
    for (const f of files) {
      if ((f.schemaVersion ?? 1) !== PARSER_SCHEMA_VERSION) continue
      if (this.entries.has(f.filePath)) continue
      this.entries.set(f.filePath, f)
      seeded++
    }
    if (seeded > 0) {
      this.filesCache = null
    }
    return seeded
  }

  getFiles(): readonly ParsedSessionFile[] {
    if (!this.filesCache) {
      this.filesCache = [...this.entries.values()]
    }
    return this.filesCache
  }

  findFileBySession(sessionId: string, provider?: AgentProvider): ParsedSessionFile | null {
    let best: ParsedSessionFile | null = null
    for (const entry of this.entries.values()) {
      if (entry.session.sessionId !== sessionId) continue
      if (provider && entry.provider !== provider) continue
      if (!best || entry.mtimeMs > best.mtimeMs) best = entry
    }
    if (!best && provider) {
      return this.findFileBySession(sessionId)
    }
    return best
  }

  getCounts(): { files: number; sessions: number; requests: number; parseErrors: number } {
    let requests = 0
    let parseErrors = 0
    const sessions = new Set<string>()
    for (const entry of this.entries.values()) {
      requests += entry.requests.length
      parseErrors += entry.parseErrors
      sessions.add(`${entry.provider}:${entry.session.sessionId}`)
    }
    return { files: this.entries.size, sessions: sessions.size, requests, parseErrors }
  }

  async refresh(
    historyDays: number,
    opts?: { force?: boolean; maxFiles?: number }
  ): Promise<IncrementalRefreshResult> {
    if (this.refreshInFlight && !opts?.force) return this.refreshInFlight
    const run = this.enqueue(() => this.doRefresh(historyDays, Boolean(opts?.force), opts?.maxFiles))
    this.refreshInFlight = run
    try {
      return await run
    } finally {
      if (this.refreshInFlight === run) this.refreshInFlight = null
    }
  }

  async refreshFiles(
    targets: readonly RefreshFileTarget[],
    historyDays: number
  ): Promise<IncrementalRefreshResult> {
    return this.enqueue(() => this.doRefreshFiles(targets, historyDays))
  }

  private async doRefresh(
    historyDays: number,
    force: boolean,
    maxFiles?: number
  ): Promise<IncrementalRefreshResult> {
    const t0 = performance.now()
    const days = Math.max(1, Math.min(365, Math.round(historyDays)))
    const cutoffMs = Date.now() - days * 86_400_000
    const resetCache = force
    const expanded = days > this.lastHistoryDays
    this.lastHistoryDays = days
    this.indexedDaysHighWater = force ? days : Math.max(this.indexedDaysHighWater, days)

    if (resetCache) {
      this.entries.clear()
      this.agyDbVersionByFile.clear()
      this.filesCache = null
    }

    const discoveredAll: DiscoveredFile[] = []
    await Promise.all([
      discoverGeneric(this.roots.codexDir, 'codex', (n) => n.endsWith('.jsonl'), cutoffMs, discoveredAll),
      discoverGeneric(this.roots.piDir, 'pi', (n) => n.endsWith('.jsonl'), cutoffMs, discoveredAll),
      discoverAgyOrca(this.roots.agyOrcaDir, cutoffMs, discoveredAll),
      discoverAgyGemini(this.roots.agyGeminiDir, cutoffMs, discoveredAll),
    ])

    let discovered = discoveredAll
    if (typeof maxFiles === 'number' && maxFiles > 0 && discoveredAll.length > maxFiles) {
      discovered = [...discoveredAll].sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, maxFiles)
    }

    const seenPaths = new Set<string>()
    const toParse: Array<{ file: DiscoveredFile; prev: ParsedSessionFile | undefined; isAppend: boolean; dbVer: string | null }> = []
    const dbVerCache = new Map<string, string | null>()
    const resolveAgyDbVer = async (filePath: string): Promise<string | null> => {
      const dbPath = getAgyDbPathForTranscript(filePath)
      if (!dbPath) return null
      if (dbVerCache.has(dbPath)) return dbVerCache.get(dbPath) ?? null
      const ver = await getAgyDbVersionKey(filePath)
      dbVerCache.set(dbPath, ver)
      return ver
    }
    const appendedByFile = new Map<string, number>()
    let reparsedFiles = 0
    let appendedFiles = 0
    let cacheHits = 0
    let addedRequests = 0
    let hadReset = false

    for (const file of discovered) {
      seenPaths.add(file.filePath)
      const prev = this.entries.get(file.filePath)
      const dbVer = file.provider === 'agy' ? await resolveAgyDbVer(file.filePath) : null
      const sameFile = Boolean(
        prev &&
          prev.mtimeMs === file.mtimeMs &&
          prev.size === file.size &&
          (prev.schemaVersion ?? 1) === PARSER_SCHEMA_VERSION
      )
      const sameAgyDb =
        file.provider !== 'agy' ||
        (this.agyDbVersionByFile.has(file.filePath) && this.agyDbVersionByFile.get(file.filePath) === dbVer)
      if (sameFile && sameAgyDb) {
        cacheHits++
        continue
      }
      const isAppend = Boolean(
        hasCarry(prev) &&
          (prev!.schemaVersion ?? 1) === PARSER_SCHEMA_VERSION &&
          ((file.size > prev!.size && file.size >= prev!.byteOffset) ||
            (file.provider === 'agy' && sameFile && !sameAgyDb && file.size >= prev!.byteOffset))
      )
      toParse.push({ file, prev, isAppend, dbVer })
    }

    await runPool(toParse, MAX_PARSE_CONCURRENCY, async ({ file, prev, isAppend, dbVer }) => {
      try {
        let next: ParsedSessionFile
        if (file.provider === 'codex') {
          next = await parseCodexFile(file.filePath, { mtimeMs: file.mtimeMs, size: file.size }, isAppend ? prev : undefined)
        } else if (file.provider === 'pi') {
          next = await parsePiFile(file.filePath, { mtimeMs: file.mtimeMs, size: file.size }, isAppend ? prev : undefined)
        } else {
          next = await parseAgyFile(file.filePath, { mtimeMs: file.mtimeMs, size: file.size }, isAppend ? prev : undefined)
          this.agyDbVersionByFile.set(file.filePath, dbVer)
        }
        const cls = this.classifyParsedDelta(file.filePath, prev, next, isAppend, appendedByFile)
        addedRequests += cls.added
        if (cls.hadReset) hadReset = true
        this.entries.set(file.filePath, next)
        if (isAppend) appendedFiles++
        else reparsedFiles++
      } catch {
        // Isolate single-file failures (e.g. transient deletion/permission error).
        if (!prev) {
          this.lastParseErrors++
        }
      }
    })

    // Evict entries that aged out or were removed from disk
    let evictedCount = 0
    for (const key of [...this.entries.keys()]) {
      if (!seenPaths.has(key)) {
        this.entries.delete(key)
        this.agyDbVersionByFile.delete(key)
        evictedCount++
      }
    }

    const summary = this.recordChangeSummary(
      resetCache,
      hadReset || (expanded && reparsedFiles + appendedFiles > 0),
      evictedCount,
      reparsedFiles + appendedFiles,
      addedRequests,
      appendedByFile
    )
    const parseErrors = this.recomputeParseErrors()

    const lastScanMs = Math.round((performance.now() - t0) * 10) / 10
    const lastScanAt = Date.now()
    this.lastScanAt = lastScanAt
    this.lastScanMs = lastScanMs
    this.lastCacheHits = cacheHits
    this.lastParseErrors = parseErrors

    return {
      lastScanAt,
      lastScanMs,
      fileCount: this.entries.size,
      reparsedFiles,
      appendedFiles,
      cacheHits,
      parseErrors,
      changed: summary.changed,
      requestsChanged: summary.requestsChanged,
      addedRequests,
      evictedFiles: evictedCount,
    }
  }

  private async doRefreshFiles(
    targets: readonly RefreshFileTarget[],
    historyDays: number
  ): Promise<IncrementalRefreshResult> {
    if (targets.length === 0) {
      return {
        lastScanAt: this.lastScanAt ?? Date.now(),
        lastScanMs: 0,
        fileCount: this.entries.size,
        reparsedFiles: 0,
        appendedFiles: 0,
        cacheHits: 0,
        parseErrors: this.lastParseErrors,
        changed: false,
        requestsChanged: false,
        addedRequests: 0,
        evictedFiles: 0,
      }
    }
    const t0 = performance.now()
    const days = Math.max(1, Math.min(365, Math.round(historyDays)))
    const cutoffMs = Date.now() - days * 86_400_000
    const dedup = new Map<string, AgentProvider>()
    for (const t of targets) {
      if (t && t.filePath) dedup.set(t.filePath, t.provider)
    }

    const uniqueTargets = [...dedup.entries()].map(([filePath, provider]) => ({ filePath, provider }))
    const dbVerCache = new Map<string, string | null>()
    const resolveAgyDbVer = async (filePath: string): Promise<string | null> => {
      const dbPath = getAgyDbPathForTranscript(filePath)
      if (!dbPath) return null
      if (dbVerCache.has(dbPath)) return dbVerCache.get(dbPath) ?? null
      const ver = await getAgyDbVersionKey(filePath)
      dbVerCache.set(dbPath, ver)
      return ver
    }
    const appendedByFile = new Map<string, number>()
    let reparsedFiles = 0
    let appendedFiles = 0
    let cacheHits = 0
    let addedRequests = 0
    let evictedCount = 0
    let hadReset = false

    await runPool(uniqueTargets, MAX_PARSE_CONCURRENCY, async ({ filePath, provider }) => {
      let st: { isFile(): boolean; mtimeMs: number; size: number }
      try {
        st = await fs.stat(filePath)
      } catch {
        if (this.entries.delete(filePath)) {
          this.agyDbVersionByFile.delete(filePath)
          evictedCount++
        }
        return
      }
      if (!st.isFile() || st.mtimeMs < cutoffMs) return

      const prev = this.entries.get(filePath)
      const dbVer = provider === 'agy' ? await resolveAgyDbVer(filePath) : null
      const sameFile = Boolean(
        prev &&
          prev.mtimeMs === st.mtimeMs &&
          prev.size === st.size &&
          (prev.schemaVersion ?? 1) === PARSER_SCHEMA_VERSION
      )
      const sameAgyDb =
        provider !== 'agy' ||
        (this.agyDbVersionByFile.has(filePath) && this.agyDbVersionByFile.get(filePath) === dbVer)
      if (sameFile && sameAgyDb) {
        cacheHits++
        return
      }

      const isAppend = Boolean(
        hasCarry(prev) &&
          (prev!.schemaVersion ?? 1) === PARSER_SCHEMA_VERSION &&
          ((st.size > prev!.size && st.size >= prev!.byteOffset) ||
            (provider === 'agy' && sameFile && !sameAgyDb && st.size >= prev!.byteOffset))
      )
      try {
        let next: ParsedSessionFile
        if (provider === 'codex') {
          next = await parseCodexFile(filePath, { mtimeMs: st.mtimeMs, size: st.size }, isAppend ? prev : undefined)
        } else if (provider === 'pi') {
          next = await parsePiFile(filePath, { mtimeMs: st.mtimeMs, size: st.size }, isAppend ? prev : undefined)
        } else {
          next = await parseAgyFile(filePath, { mtimeMs: st.mtimeMs, size: st.size }, isAppend ? prev : undefined)
          this.agyDbVersionByFile.set(filePath, dbVer)
        }
        const cls = this.classifyParsedDelta(filePath, prev, next, isAppend, appendedByFile)
        addedRequests += cls.added
        if (cls.hadReset) hadReset = true
        this.entries.set(filePath, next)
        if (isAppend) appendedFiles++
        else reparsedFiles++
      } catch {
        if (!prev) {
          this.lastParseErrors++
        }
      }
    })

    const summary = this.recordChangeSummary(
      false,
      hadReset,
      evictedCount,
      reparsedFiles + appendedFiles,
      addedRequests,
      appendedByFile
    )
    const parseErrors = this.recomputeParseErrors()
    const lastScanMs = Math.round((performance.now() - t0) * 10) / 10
    const lastScanAt = Date.now()
    this.lastScanAt = lastScanAt
    this.lastScanMs = lastScanMs
    this.lastParseErrors = parseErrors

    return {
      lastScanAt,
      lastScanMs,
      fileCount: this.entries.size,
      reparsedFiles,
      appendedFiles,
      cacheHits,
      parseErrors,
      changed: summary.changed,
      requestsChanged: summary.requestsChanged,
      addedRequests,
      evictedFiles: evictedCount,
    }
  }
}
