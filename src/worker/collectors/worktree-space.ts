/**
 * On-demand async worktree space collector (Phase 3).
 * - Git diff stats are lightweight and cached (30s TTL).
 * - Directory disk volume (`du -sk`) runs ONLY when explicitly requested (`includeDisk: true`)
 *   so `node_modules` is never scanned automatically.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { WorktreeSpaceResponse } from '../../protocol'

const execFileAsync = promisify(execFile)

const DIFF_CACHE_TTL_MS = 30_000
const GIT_TIMEOUT_MS = 3_000
const DU_TIMEOUT_MS = 10_000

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

  constructor(runner: ShellRunner = defaultShellRunner()) {
    this.runner = runner
  }

  async measure(
    workspacePath: string | null,
    opts?: { includeDisk?: boolean; force?: boolean }
  ): Promise<WorktreeSpaceResponse> {
    const now = Date.now()
    const cleanPath = workspacePath?.trim() || null
    if (!cleanPath) {
      return {
        workspacePath: null,
        isGitRepo: false,
        branch: null,
        filesChanged: 0,
        insertions: 0,
        deletions: 0,
        untrackedFiles: 0,
        diskBytes: null,
        diskMeasuredAt: null,
        checkedAt: now,
        warning: null,
      }
    }

    const prev = this.cache.get(cleanPath)
    const includeDisk = Boolean(opts?.includeDisk)
    const diffFresh = Boolean(prev && !opts?.force && now - prev.diffAt < DIFF_CACHE_TTL_MS)

    let base: WorktreeSpaceResponse
    if (diffFresh && prev) {
      base = { ...prev.data }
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

      base = {
        workspacePath: cleanPath,
        isGitRepo,
        branch: branchRes.ok ? branchRes.stdout.trim() || null : null,
        filesChanged: Math.max(trackedChangedPaths.size, unstaged.files, staged.files),
        insertions: unstaged.insertions + staged.insertions,
        deletions: unstaged.deletions + staged.deletions,
        untrackedFiles,
        diskBytes: prev?.data.diskBytes ?? null,
        diskMeasuredAt: prev?.data.diskMeasuredAt ?? null,
        checkedAt: now,
        warning: isGitRepo ? null : '当前目录不是 Git 仓库或无法读取 git 状态',
      }
    }

    if (includeDisk) {
      const duRes = await this.runner('du', ['-sk', cleanPath], DU_TIMEOUT_MS)
      if (duRes.ok) {
        const bytes = parseDuSkBytes(duRes.stdout)
        if (bytes !== null) {
          base.diskBytes = bytes
          base.diskMeasuredAt = Date.now()
        } else {
          base.warning = base.warning ?? '目录体积输出解析失败'
        }
      } else {
        base.warning = base.warning ?? `目录体积计算失败或超时: ${duRes.error ?? 'unknown'}`
      }
    }

    this.cache.set(cleanPath, { diffAt: diffFresh && prev ? prev.diffAt : now, data: base })
    return base
  }
}
