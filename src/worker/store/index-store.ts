/**
 * In-memory incremental index store backed by `mtimeMs + byteOffset` streaming parses.
 * Prunes files older than `historyDays` BEFORE opening them (critical for Pi's 5k+ files).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import type { AgentProvider, ParsedSessionFile } from '../../domain/model'
import type { RefreshResult } from '../../protocol'
import { parseAgyFile } from '../collectors/parsers/agy'
import { parseCodexFile } from '../collectors/parsers/codex'
import { parsePiFile } from '../collectors/parsers/pi'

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

function discoverFiles(
  rootDir: string,
  provider: AgentProvider,
  matchFileName: (name: string) => boolean,
  cutoffMs: number,
  out: DiscoveredFile[],
  maxDepth = 10
): void {
  function walk(dir: string, depth: number): void {
    if (depth > maxDepth) return
    let ents: fs.Dirent[]
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of ents) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        walk(full, depth + 1)
      } else if (ent.isFile() && matchFileName(ent.name)) {
        try {
          const st = fs.statSync(full)
          if (st.mtimeMs >= cutoffMs) {
            out.push({ filePath: full, provider, mtimeMs: st.mtimeMs, size: st.size })
          }
        } catch {
          // ignore disappearing files
        }
      }
    }
  }
  walk(rootDir, 0)
}

export class IndexStore {
  private readonly roots: IndexRoots
  private readonly entries = new Map<string, ParsedSessionFile>()
  private inFlight: Promise<RefreshResult> | null = null
  private lastHistoryDays = 14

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
    return [...this.entries.values()]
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

    if (resetCache) this.entries.clear()

    const discovered: DiscoveredFile[] = []
    discoverFiles(this.roots.codexDir, 'codex', (n) => n.endsWith('.jsonl'), cutoffMs, discovered)
    discoverFiles(this.roots.piDir, 'pi', (n) => n.endsWith('.jsonl'), cutoffMs, discovered)
    discoverFiles(this.roots.agyOrcaDir, 'agy', (n) => n === 'transcript.jsonl', cutoffMs, discovered)
    discoverFiles(this.roots.agyGeminiDir, 'agy', (n) => n === 'transcript.jsonl', cutoffMs, discovered)

    const seenPaths = new Set<string>()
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
    }

    // Evict entries that aged out or were removed from disk
    for (const key of [...this.entries.keys()]) {
      if (!seenPaths.has(key)) this.entries.delete(key)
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
