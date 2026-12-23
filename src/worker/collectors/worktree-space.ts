/**
 * Async worktree space collector with git diff stats, workspace disk usage (`du -sk`),
 * bounded in-flight deduplication, and per-workspace disk/change history ring buffer.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { WorktreeSpacePoint, WorktreeSpaceResponse } from '../../protocol'

const execFileAsync = promisify(execFile)

const DIFF_CACHE_TTL_MS = 30_000
const GIT_TIMEOUT_MS = 3_000
const DU_TIMEOUT_MS = 15_000
const MAX_HISTORY_POINTS = 48
const MAX_HISTORY_PATHS = 20
const DEFAULT_POLL_INTERVAL_SEC = 60

export type ShellRunner = (
  cmd: string,
  args: string[],
  timeoutMs: number
) => Promise<{ ok: boolean; stdout: string; error?: string }>

export function defaultShellRunner(): ShellRunner {
  return async (cmd, args, timeoutMs) => {
    try {
      const { stdout } = await execFileAsync(cmd, args, {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      })
      return { ok: true, stdout }
    } catch (err) {
      return {
        ok: false,
        stdout: '',
        error: err instanceof Error ? err.message.slice(0, 140) : String(err).slice(0, 140),
      }
    }
  }
}

export function parseGitShortstat(stdout: string): { files: number; insertions: number; deletions: number } {
  const filesM = stdout.match(/(\d+)\s+files?\s+changed/)
  const insM = stdout.match(/(\d+)\s+insertions?\(\+\)/)
  const delM = stdout.match(/(\d+)\s+deletions?\(-\)/)
  return {
    files: filesM ? Number(filesM[1]) : 0,
    insertions: insM ? Number(insM[1]) : 0,
    deletions: delM ? Number(delM[1]) : 0,
  }
}

export function parseDuSkBytes(stdout: string): number | null {
  const m = stdout.trim().match(/^(\d+)\s+/)
  if (!m) return null
  const kb = Number(m[1])
  return Number.isFinite(kb) && kb >= 0 ? kb * 1024 : null
}

interface CacheEntry {
  diffAt: number
  data: WorktreeSpaceResponse
}

export class WorktreeSpaceCollector {
  private readonly runner: ShellRunner
  private readonly cache = new Map<string, CacheEntry>()
  private readonly historyByPath = new Map<string, WorktreeSpacePoint[]>()
  private readonly inFlight = new Map<string, Promise<WorktreeSpaceResponse>>()

  constructor(runner: ShellRunner = defaultShellRunner()) {
    this.runner = runner
  }

  private getHistory(cleanPath: string): WorktreeSpacePoint[] {
    return this.historyByPath.get(cleanPath) ?? []
  }

  private pushHistoryPoint(cleanPath: string, pt: WorktreeSpacePoint): WorktreeSpacePoint[] {
    let arr = this.historyByPath.get(cleanPath)
    if (arr) {
      // Refresh LRU position
      this.historyByPath.delete(cleanPath)
    } else {
      arr = []
    }
    arr.push(pt)
    if (arr.length > MAX_HISTORY_POINTS) {
      arr = arr.slice(arr.length - MAX_HISTORY_POINTS)
    }
    this.historyByPath.set(cleanPath, arr)
    while (this.historyByPath.size > MAX_HISTORY_PATHS) {
      const oldest = this.historyByPath.keys().next().value
      if (oldest === undefined) break
      this.historyByPath.delete(oldest)
    }
    return arr
  }

  exportHistory(): Record<string, WorktreeSpacePoint[]> {
    const out: Record<string, WorktreeSpacePoint[]> = {}
    for (const [k, pts] of this.historyByPath.entries()) {
      out[k] = pts.map((p) => ({
        timestamp: p.timestamp,
        diskBytes: p.diskBytes,
        deltaBytes: p.deltaBytes,
        filesChanged: p.filesChanged,
        insertions: p.insertions,
        deletions: p.deletions,
        untrackedFiles: p.untrackedFiles,
      }))
    }
    return out
  }

  importHistory(raw: unknown): void {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!k || !Array.isArray(v)) continue
      const clean: WorktreeSpacePoint[] = []
      for (const item of v) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue
        const rec = item as Record<string, unknown>
        const ts = Number(rec.timestamp)
        const diskBytes = Number(rec.diskBytes)
        const deltaBytes = Number(rec.deltaBytes)
        const filesChanged = Number(rec.filesChanged)
        const insertions = Number(rec.insertions)
        const deletions = Number(rec.deletions)
        const untrackedFiles = Number(rec.untrackedFiles)
        if (!Number.isFinite(ts) || !Number.isFinite(diskBytes) || diskBytes < 0) continue
        clean.push({
          timestamp: ts,
          diskBytes,
          deltaBytes: Number.isFinite(deltaBytes) ? deltaBytes : 0,
          filesChanged: Number.isFinite(filesChanged) && filesChanged >= 0 ? filesChanged : 0,
          insertions: Number.isFinite(insertions) && insertions >= 0 ? insertions : 0,
          deletions: Number.isFinite(deletions) && deletions >= 0 ? deletions : 0,
          untrackedFiles: Number.isFinite(untrackedFiles) && untrackedFiles >= 0 ? untrackedFiles : 0,
        })
      }
      if (clean.length > 0) {
        this.historyByPath.set(k, clean.slice(-MAX_HISTORY_POINTS))
      }
    }
    while (this.historyByPath.size > MAX_HISTORY_PATHS) {
      const oldest = this.historyByPath.keys().next().value
      if (oldest === undefined) break
      this.historyByPath.delete(oldest)
    }
  }

  async measure(
    workspacePath: string | null,
    opts?: { includeDisk?: boolean; force?: boolean; pollIntervalSec?: number }
  ): Promise<WorktreeSpaceResponse> {
    const cleanPath = workspacePath?.trim() || null
    const pollIntervalSec =
      typeof opts?.pollIntervalSec === 'number' && Number.isFinite(opts.pollIntervalSec)
        ? Math.max(15, Math.min(3600, Math.round(opts.pollIntervalSec)))
        : DEFAULT_POLL_INTERVAL_SEC

    if (!cleanPath) {
      return {
        workspacePath: null,
        isGitRepo: false,
        branch: null,
        filesChanged: 0,
        insertions: 0,
        deletions: 0,
        untrackedFiles: 0,
        filesChangedDelta: null,
        linesDelta: null,
        diskBytes: null,
        diskDeltaBytes: null,
        diskSessionDeltaBytes: null,
        diskMeasuredAt: null,
        history: [],
        pollIntervalSec,
        checkedAt: Date.now(),
        warning: null,
      }
    }

    const includeDisk = Boolean(opts?.includeDisk)
    const flightKey = `${cleanPath}::${includeDisk ? '1' : '0'}`
    const existing = this.inFlight.get(flightKey)
    if (existing && !opts?.force) return existing

    const promise = this.doMeasure(cleanPath, includeDisk, Boolean(opts?.force), pollIntervalSec)
    this.inFlight.set(flightKey, promise)
    try {
      return await promise
    } finally {
      if (this.inFlight.get(flightKey) === promise) {
        this.inFlight.delete(flightKey)
      }
    }
  }

  private async doMeasure(
    cleanPath: string,
    includeDisk: boolean,
    force: boolean,
    pollIntervalSec: number
  ): Promise<WorktreeSpaceResponse> {
    const now = Date.now()
    const prev = this.cache.get(cleanPath)
    const existingHistory = this.getHistory(cleanPath)
    const lastHistPt = existingHistory.length > 0 ? existingHistory[existingHistory.length - 1] : null
    const diffFresh = Boolean(prev && !force && now - prev.diffAt < DIFF_CACHE_TTL_MS)

    let base: WorktreeSpaceResponse
    if (diffFresh && prev) {
      base = {
        ...prev.data,
        history: existingHistory.map((p) => ({ ...p })),
        pollIntervalSec,
      }
    } else {
      const [branchRes, unstagedRes, stagedRes, statusRes] = await Promise.all([
        this.runner('git', ['-C', cleanPath, 'rev-parse', '--abbrev-ref', 'HEAD'], GIT_TIMEOUT_MS),
        this.runner('git', ['-C', cleanPath, 'diff', '--shortstat'], GIT_TIMEOUT_MS),
        this.runner('git', ['-C', cleanPath, 'diff', '--cached', '--shortstat'], GIT_TIMEOUT_MS),
        this.runner('git', ['-C', cleanPath, 'status', '--porcelain', '--untracked-files=normal'], GIT_TIMEOUT_MS),
      ])

      const isGitRepo = branchRes.ok || statusRes.ok
      const unstaged = unstagedRes.ok ? parseGitShortstat(unstagedRes.stdout) : { files: 0, insertions: 0, deletions: 0 }
      const staged = stagedRes.ok ? parseGitShortstat(stagedRes.stdout) : { files: 0, insertions: 0, deletions: 0 }

      let untrackedFiles = 0
      const trackedChangedPaths = new Set<string>()
      if (statusRes.ok) {
        for (const line of statusRes.stdout.split('\n')) {
          if (!line) continue
          if (line.startsWith('?? ')) {
            untrackedFiles++
          } else if (line.length > 3) {
            trackedChangedPaths.add(line.slice(3))
          }
        }
      }

      const filesChanged = Math.max(trackedChangedPaths.size, unstaged.files, staged.files)
      const insertions = unstaged.insertions + staged.insertions
      const deletions = unstaged.deletions + staged.deletions

      const diskBytes = prev?.data.diskBytes ?? lastHistPt?.diskBytes ?? null
      const diskMeasuredAt = prev?.data.diskMeasuredAt ?? lastHistPt?.timestamp ?? null
      const diskDeltaBytes =
        prev?.data.diskDeltaBytes ??
        (existingHistory.length > 1 ? existingHistory[existingHistory.length - 1].deltaBytes : null)
      const diskSessionDeltaBytes =
        prev?.data.diskSessionDeltaBytes ??
        (existingHistory.length > 1 ? existingHistory[existingHistory.length - 1].diskBytes - existingHistory[0].diskBytes : existingHistory.length === 1 ? 0 : null)
      const filesChangedDelta = lastHistPt ? filesChanged - lastHistPt.filesChanged : prev?.data.filesChangedDelta ?? null
      const linesDelta = lastHistPt ? insertions + deletions - (lastHistPt.insertions + lastHistPt.deletions) : prev?.data.linesDelta ?? null

      base = {
        workspacePath: cleanPath,
        isGitRepo,
        branch: branchRes.ok ? branchRes.stdout.trim() || null : null,
        filesChanged,
        insertions,
        deletions,
        untrackedFiles,
        filesChangedDelta,
        linesDelta,
        diskBytes,
        diskDeltaBytes,
        diskSessionDeltaBytes,
        diskMeasuredAt,
        history: existingHistory.map((p) => ({ ...p })),
        pollIntervalSec,
        checkedAt: now,
        warning: isGitRepo ? null : '当前目录不是 Git 仓库或无法读取 git 状态',
      }
    }

    if (includeDisk) {
      const duRes = await this.runner('du', ['-sk', cleanPath], DU_TIMEOUT_MS)
      if (duRes.ok) {
        const bytes = parseDuSkBytes(duRes.stdout)
        if (bytes !== null) {
          const measuredAt = Date.now()
          const curHist = this.getHistory(cleanPath)
          const prevPt = curHist.length > 0 ? curHist[curHist.length - 1] : null
          const deltaBytes = prevPt ? bytes - prevPt.diskBytes : 0
          const filesChangedDelta = prevPt ? base.filesChanged - prevPt.filesChanged : null
          const linesDelta = prevPt
            ? base.insertions + base.deletions - (prevPt.insertions + prevPt.deletions)
            : null

          const updatedHist = this.pushHistoryPoint(cleanPath, {
            timestamp: measuredAt,
            diskBytes: bytes,
            deltaBytes,
            filesChanged: base.filesChanged,
            insertions: base.insertions,
            deletions: base.deletions,
            untrackedFiles: base.untrackedFiles,
          })

          base.diskBytes = bytes
          base.diskMeasuredAt = measuredAt
          base.diskDeltaBytes = prevPt ? deltaBytes : null
          base.diskSessionDeltaBytes =
            updatedHist.length > 1 ? bytes - updatedHist[0].diskBytes : 0
          base.filesChangedDelta = filesChangedDelta
          base.linesDelta = linesDelta
          base.history = updatedHist.map((p) => ({ ...p }))
        } else {
          base.warning = base.warning ?? '目录体积输出解析失败'
        }
      } else {
        base.warning = base.warning ?? `目录体积计算失败或超时: ${duRes.error ?? 'unknown'}`
      }
    }

    this.cache.set(cleanPath, { diffAt: diffFresh && prev ? prev.diffAt : now, data: base })
    return { ...base, history: base.history.map((p) => ({ ...p })) }
  }
}