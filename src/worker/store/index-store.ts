/**
 * In-memory incremental index store backed by `mtimeMs + byteOffset` streaming parses.
 * Prunes files older than `historyDays` BEFORE opening them (critical for Pi's 5k+ files).
 */
import type { Dirent } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import type { AgentProvider, ParsedSessionFile } from '../../domain/model'
import type { RefreshResult } from '../../protocol'
import { parseAgyFile } from '../collectors/parsers/agy'
import { parseCodexFile } from '../collectors/parsers/codex'
import { parsePiFile } from '../collectors/parsers/pi'

const SKIP_DIRS = new Set(['.system_generated', 'steps', 'scratch', 'node_modules', '.git'])
const MAX_DISCOVER_CONCURRENCY = 16
const MAX_PARSE_CONCURRENCY = 6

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

export class IndexStore {
  private readonly roots: IndexRoots
  private readonly entries = new Map<string, ParsedSessionFile>()
  private filesCache: readonly ParsedSessionFile[] | null = null
  private inFlight: Promise<RefreshResult> | null = null
  private lastHistoryDays = 14

  public revision = 0
  public lastScanAt: number | null = null
  public lastScanMs = 0
  public lastCacheHits = 0
  public lastParseErrors = 0

  constructor(roots: IndexRoots = defaultIndexRoots()) {
    this.roots = roots
  }

  get inProgress(): boolean {
    return this.inFlight !== null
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

  async refresh(historyDays: number, opts?: { force?: boolean }): Promise<RefreshResult> {
    if (this.inFlight && !opts?.force) return this.inFlight
    const run = this.doRefresh(historyDays, Boolean(opts?.force))
    this.inFlight = run
    try {
      return await run
    } finally {
      if (this.inFlight === run) this.inFlight = null
    }
  }

  private async doRefresh(historyDays: number, force: boolean): Promise<RefreshResult> {
    const t0 = performance.now()
    const days = Math.max(1, Math.min(365, Math.round(historyDays)))
    const cutoffMs = Date.now() - days * 86_400_000
    const resetCache = force || days > this.lastHistoryDays
    this.lastHistoryDays = days

    if (resetCache) {
      this.entries.clear()
      this.filesCache = null
    }

    const discovered: DiscoveredFile[] = []
    await Promise.all([
      discoverGeneric(this.roots.codexDir, 'codex', (n) => n.endsWith('.jsonl'), cutoffMs, discovered),
      discoverGeneric(this.roots.piDir, 'pi', (n) => n.endsWith('.jsonl'), cutoffMs, discovered),
      discoverAgyOrca(this.roots.agyOrcaDir, cutoffMs, discovered),
      discoverAgyGemini(this.roots.agyGeminiDir, cutoffMs, discovered),
    ])

    const seenPaths = new Set<string>()
    const toParse: Array<{ file: DiscoveredFile; prev: ParsedSessionFile | undefined; isAppend: boolean }> = []
    let reparsedFiles = 0
    let appendedFiles = 0
    let cacheHits = 0

    for (const file of discovered) {
      seenPaths.add(file.filePath)
      const prev = this.entries.get(file.filePath)
      if (prev && prev.mtimeMs === file.mtimeMs && prev.size === file.size) {
        cacheHits++
        continue
      }
      const isAppend = Boolean(prev && file.size > prev.size && file.size >= prev.byteOffset)
      toParse.push({ file, prev, isAppend })
    }

    await runPool(toParse, MAX_PARSE_CONCURRENCY, async ({ file, prev, isAppend }) => {
      try {
        let next: ParsedSessionFile
        if (file.provider === 'codex') {
          next = await parseCodexFile(file.filePath, { mtimeMs: file.mtimeMs, size: file.size }, isAppend ? prev : undefined)
        } else if (file.provider === 'pi') {
          next = await parsePiFile(file.filePath, { mtimeMs: file.mtimeMs, size: file.size }, isAppend ? prev : undefined)
        } else {
          next = await parseAgyFile(file.filePath, { mtimeMs: file.mtimeMs, size: file.size }, isAppend ? prev : undefined)
        }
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
        evictedCount++
      }
    }

    if (resetCache || reparsedFiles > 0 || appendedFiles > 0 || evictedCount > 0) {
      this.filesCache = null
      this.revision++
    }

    let parseErrors = 0
    for (const entry of this.entries.values()) {
      parseErrors += entry.parseErrors
    }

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
    }
  }
}
