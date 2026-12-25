/**
 * Native recursive fs.watch log watcher with coalesced debounce/maxWait batching
 * and shared enqueuePath() for Orca agent.status.changed targeted refreshes.
 */
import fs, { type FSWatcher } from 'node:fs'
import path from 'node:path'
import type { AgentProvider } from '../../domain/model'
import type { IndexRoots } from './index-store'

export type WatchRootKey = 'codex' | 'pi' | 'agyOrca' | 'agyGemini'

export interface WatchTarget {
  filePath: string
  provider: AgentProvider
}

export interface LogWatcherOptions {
  debounceMs?: number
  maxWaitMs?: number
  onBatch: (targets: WatchTarget[]) => void
  onFallbackScan?: () => void
}

const SKIP_DIRS = new Set(['.system_generated', 'steps', 'scratch', 'node_modules', '.git'])
const MAX_PENDING_TARGETS = 64
const FALLBACK_COOLDOWN_MS = 3_000

export function matchWatchedLogTarget(
  rootKey: WatchRootKey,
  rootDir: string,
  rawFilename: string | Buffer | null
): WatchTarget | null {
  if (!rawFilename) return null
  const str = typeof rawFilename === 'string' ? rawFilename : rawFilename.toString('utf8')
  if (!str) return null
  const parts = str.replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts.length === 0 || parts.includes('..')) return null

  if (rootKey === 'codex' || rootKey === 'pi') {
    const fileName = parts[parts.length - 1]
    if (!fileName.endsWith('.jsonl')) return null
    for (let i = 0; i < parts.length - 1; i++) {
      if (SKIP_DIRS.has(parts[i])) return null
    }
    return { filePath: path.join(rootDir, ...parts), provider: rootKey }
  }

  if (rootKey === 'agyOrca') {
    if (
      parts.length === 6 &&
      parts[1] === 'brain' &&
      parts[3] === '.system_generated' &&
      parts[4] === 'logs' &&
      parts[5] === 'transcript.jsonl'
    ) {
      return { filePath: path.join(rootDir, ...parts), provider: 'agy' }
    }
    // macOS FSEvents directory-create coalesce before transcript.jsonl event arrives
    if (
      parts.length === 5 &&
      parts[1] === 'brain' &&
      parts[3] === '.system_generated' &&
      parts[4] === 'logs'
    ) {
      return { filePath: path.join(rootDir, ...parts, 'transcript.jsonl'), provider: 'agy' }
    }
    return null
  }

  // agyGemini
  if (
    parts.length === 4 &&
    parts[1] === '.system_generated' &&
    parts[2] === 'logs' &&
    parts[3] === 'transcript.jsonl'
  ) {
    return { filePath: path.join(rootDir, ...parts), provider: 'agy' }
  }
  if (
    parts.length === 3 &&
    parts[1] === '.system_generated' &&
    parts[2] === 'logs'
  ) {
    return { filePath: path.join(rootDir, ...parts, 'transcript.jsonl'), provider: 'agy' }
  }
  return null
}

function isAgySummaryDbEvent(rootKey: WatchRootKey, rawFilename: string | Buffer | null): boolean {
  if (!rawFilename || (rootKey !== 'agyOrca' && rootKey !== 'agyGemini')) return false
  const str = typeof rawFilename === 'string' ? rawFilename : rawFilename.toString('utf8')
  if (!str) return false
  const parts = str.replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts.length === 0 || parts.includes('..')) return false
  if (rootKey === 'agyOrca') {
    return parts.length === 2 && (parts[1] === 'conversation_summaries.db' || parts[1] === 'conversation_summaries.db-wal')
  }
  return parts.length === 1 && (parts[0] === 'conversation_summaries.db' || parts[0] === 'conversation_summaries.db-wal')
}

export class LogWatcher {
  private readonly roots: IndexRoots
  private readonly debounceMs: number
  private readonly maxWaitMs: number
  private readonly onBatch: (targets: WatchTarget[]) => void
  private readonly onFallbackScan?: () => void
  private readonly watchers = new Map<WatchRootKey, FSWatcher>()
  private readonly pending = new Map<string, AgentProvider>()
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private maxWaitTimer: ReturnType<typeof setTimeout> | null = null
  private lastFallbackAt = 0
  private disposed = false

  constructor(roots: IndexRoots, options: LogWatcherOptions) {
    this.roots = roots
    this.debounceMs = options.debounceMs ?? 250
    this.maxWaitMs = options.maxWaitMs ?? 1_000
    this.onBatch = options.onBatch
    this.onFallbackScan = options.onFallbackScan
  }

  get activeCount(): number {
    return this.watchers.size
  }

  start(): void {
    this.ensureWatchers()
  }

  ensureWatchers(): void {
    if (this.disposed) return
    const entries: Array<[WatchRootKey, string]> = [
      ['codex', this.roots.codexDir],
      ['pi', this.roots.piDir],
      ['agyOrca', this.roots.agyOrcaDir],
      ['agyGemini', this.roots.agyGeminiDir],
    ]
    for (const [key, dir] of entries) {
      if (this.watchers.has(key)) continue
      try {
        if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue
        const watcher = fs.watch(dir, { recursive: true }, (_eventType, rawFilename) => {
          if (this.disposed) return
          if (!rawFilename) {
            this.triggerFallbackScan()
            return
          }
          const target = matchWatchedLogTarget(key, dir, rawFilename)
          if (target) {
            this.enqueuePath(target.filePath, target.provider)
          } else if (isAgySummaryDbEvent(key, rawFilename)) {
            this.triggerFallbackScan()
          }
        })
        if (typeof watcher.unref === 'function') watcher.unref()
        watcher.on('error', () => this.closeOne(key))
        this.watchers.set(key, watcher)
      } catch {
        // Gracefully degrade to fallback polling (missing dir, unsupported platform, ENOSPC, EMFILE)
      }
    }
  }

  enqueuePath(filePath: string, provider: AgentProvider): void {
    if (this.disposed) return
    this.pending.set(filePath, provider)
    if (this.pending.size >= MAX_PENDING_TARGETS) {
      this.pending.clear()
      this.clearTimers()
      this.triggerFallbackScan()
      return
    }
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
    this.debounceTimer = setTimeout(() => {
      this.flush()
    }, this.debounceMs)
    if (typeof this.debounceTimer.unref === 'function') this.debounceTimer.unref()

    if (!this.maxWaitTimer) {
      this.maxWaitTimer = setTimeout(() => {
        this.flush()
      }, this.maxWaitMs)
      if (typeof this.maxWaitTimer.unref === 'function') this.maxWaitTimer.unref()
    }
  }

  flush(): void {
    this.clearTimers()
    if (this.disposed || this.pending.size === 0) {
      this.pending.clear()
      return
    }
    const batch: WatchTarget[] = []
    for (const [filePath, provider] of this.pending.entries()) {
      batch.push({ filePath, provider })
    }
    this.pending.clear()
    this.onBatch(batch)
  }

  dispose(): void {
    this.disposed = true
    this.clearTimers()
    this.pending.clear()
    for (const key of [...this.watchers.keys()]) {
      this.closeOne(key)
    }
  }

  private clearTimers(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    if (this.maxWaitTimer) {
      clearTimeout(this.maxWaitTimer)
      this.maxWaitTimer = null
    }
  }

  private closeOne(key: WatchRootKey): void {
    const w = this.watchers.get(key)
    if (!w) return
    this.watchers.delete(key)
    try {
      w.close()
    } catch {
      // ignore close errors
    }
  }

  private triggerFallbackScan(): void {
    if (this.disposed || !this.onFallbackScan) return
    const now = Date.now()
    if (now - this.lastFallbackAt < FALLBACK_COOLDOWN_MS) return
    this.lastFallbackAt = now
    this.onFallbackScan()
  }
}
