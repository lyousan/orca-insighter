/**
 * Async worktree space collector with git diff stats, workspace disk usage (`du -sk`),
 * bounded in-flight deduplication, and per-workspace disk/change history ring buffer.
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import type {
  ChangeCategoryKey,
  ChangeCategoryStatsDto,
  ChangeSpaceNodeDto,
  DiskSpaceNodeDto,
  RetroCodeOutputDto,
  WorktreeSpacePoint,
  WorktreeSpaceResponse,
} from '../../protocol'

const execFileAsync = promisify(execFile)

const DIFF_CACHE_TTL_MS = 30_000
export const GIT_TIMEOUT_MS = 3_000
const DU_TIMEOUT_MS = 15_000

export const READ_ONLY_GIT_ENV_OVERRIDES = {
  GIT_OPTIONAL_LOCKS: '0',
  GIT_NO_LAZY_FETCH: '1',
  GIT_TERMINAL_PROMPT: '0',
} as const

export function buildReadOnlyGitEnv(
  baseEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    ...READ_ONLY_GIT_ENV_OVERRIDES,
  }
}
const MAX_HISTORY_POINTS = 48
const MAX_HISTORY_PATHS = 20
const DEFAULT_POLL_INTERVAL_SEC = 60
const MAX_UNTRACKED_LINE_SCAN = 60
const UNTRACKED_SCAN_CONCURRENCY = 16
const MAX_UNTRACKED_FILE_BYTES = 256 * 1024
const MAX_CHANGE_GROUPS = 12
const MAX_CHANGE_FILES_PER_GROUP = 10
const MAX_LINKED_WORKTREES_PER_REPO = 12

function normalizeCleanPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '/') return '/'
  return trimmed.replace(/\/+$/, '')
}

async function realpathSafe(targetPath: string): Promise<string> {
  const clean = normalizeCleanPath(targetPath)
  if (!clean) return clean
  try {
    const resolved = await fs.realpath(clean)
    return normalizeCleanPath(resolved)
  } catch {
    return clean
  }
}

export function parseGitWorktreeListPorcelain(stdout: string): string[] {
  if (!stdout) return []
  const out: string[] = []
  const seen = new Set<string>()
  let currentPath: string | null = null
  let isBare = false
  let isPrunable = false

  const flush = () => {
    if (currentPath && !isBare && !isPrunable) {
      const clean = normalizeCleanPath(currentPath)
      if (clean && !seen.has(clean)) {
        seen.add(clean)
        out.push(clean)
      }
    }
    currentPath = null
    isBare = false
    isPrunable = false
  }

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) {
      flush()
      continue
    }
    if (line.startsWith('worktree ')) {
      flush()
      currentPath = line.slice('worktree '.length).trim()
      continue
    }
    if (line === 'bare' || line.startsWith('bare ')) {
      isBare = true
      continue
    }
    if (line === 'prunable' || line.startsWith('prunable ')) {
      isPrunable = true
      continue
    }
  }
  flush()
  return out
}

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
        env: buildReadOnlyGitEnv(),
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

const TEST_DIR_RE =
  /(^|\/)(test|tests|__tests__|spec|specs|e2e|integration-tests|unit-tests|__mocks__|__snapshots__|testdata|fixtures)(\/|$)/i
const TEST_FILE_EXT_RE = /[._-](test|spec|e2e|stories)\.[a-z0-9]+$/i
const TEST_FILE_PREFIX_RE = /^test_[^/]+\.[a-z0-9]+$/i
const TEST_FILE_SUFFIX_RE = /Tests?\.(java|kt|scala|cs|swift|php|rb|py|ts|tsx|js|jsx)$/i
const DOC_DIR_RE = /(^|\/)(doc|docs|documentation|wiki|guides|adr|adrs|rfcs)(\/|$)/i
const DOC_EXT_RE = /\.(md|mdx|markdown|rst|adoc|asciidoc|txt|org|tex|pdf|docx?)$/i
const DOC_BASENAME_RE =
  /^(readme|changelog|changes|history|contributing|code_of_conduct|security|license|copying|notice|authors|install|todo|roadmap|glossary)(\.[a-z0-9]+)?$/i

export function normalizeGitDiffPath(raw: string): string {
  let s = raw.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1)
  }
  s = s.replace(/\\/g, '/').replace(/^\.\//, '')
  s = s.replace(/\{[^{}]*?\s*=>\s*([^{}]*?)\}/g, '$1')
  const arrowIdx = s.lastIndexOf(' => ')
  if (arrowIdx >= 0) {
    s = s.slice(arrowIdx + 4).trim()
  } else {
    const shortArrowIdx = s.lastIndexOf(' -> ')
    if (shortArrowIdx >= 0) {
      s = s.slice(shortArrowIdx + 4).trim()
    }
  }
  s = s.replace(/\/+/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  return s
}

export function classifyChangedFile(rawPath: string): ChangeCategoryKey {
  const norm = normalizeGitDiffPath(rawPath)
  const lower = norm.toLowerCase()
  const slash = lower.lastIndexOf('/')
  const base = slash >= 0 ? lower.slice(slash + 1) : lower

  if (
    TEST_DIR_RE.test(lower) ||
    TEST_FILE_EXT_RE.test(base) ||
    TEST_FILE_PREFIX_RE.test(base) ||
    TEST_FILE_SUFFIX_RE.test(base)
  ) {
    return 'test'
  }
  if (DOC_DIR_RE.test(lower) || DOC_EXT_RE.test(base) || DOC_BASENAME_RE.test(base)) {
    return 'doc'
  }
  return 'source'
}

export function parseGitNumstat(
  stdout: string
): Array<{ path: string; insertions: number; deletions: number }> {
  const out: Array<{ path: string; insertions: number; deletions: number }> = []
  for (const line of stdout.split('\n')) {
    if (!line) continue
    const m = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/)
    if (!m) continue
    const ins = m[1] === '-' ? 0 : Number(m[1])
    const del = m[2] === '-' ? 0 : Number(m[2])
    const filePath = normalizeGitDiffPath(m[3])
    if (!filePath) continue
    out.push({
      path: filePath,
      insertions: Number.isFinite(ins) ? ins : 0,
      deletions: Number.isFinite(del) ? del : 0,
    })
  }
  return out
}

export function buildChangeBreakdown(
  fileLineMap: ReadonlyMap<string, { insertions: number; deletions: number }>,
  extraPaths: readonly string[],
  untrackedLineMap?: ReadonlyMap<string, number>
): ChangeCategoryStatsDto[] {
  const allPaths = new Set<string>()
  const normLineMap = new Map<string, { insertions: number; deletions: number }>()
  for (const [k, v] of fileLineMap.entries()) {
    const norm = normalizeGitDiffPath(k)
    if (!norm) continue
    allPaths.add(norm)
    const prev = normLineMap.get(norm)
    if (prev) {
      prev.insertions += v.insertions
      prev.deletions += v.deletions
    } else {
      normLineMap.set(norm, { insertions: v.insertions, deletions: v.deletions })
    }
  }
  for (const p of extraPaths) {
    const norm = normalizeGitDiffPath(p)
    if (norm) allPaths.add(norm)
  }
  if (allPaths.size === 0) return []

  const normUntrackedLines = new Map<string, number>()
  if (untrackedLineMap) {
    for (const [k, v] of untrackedLineMap.entries()) {
      const norm = normalizeGitDiffPath(k)
      if (norm && Number.isFinite(v) && v >= 0) {
        normUntrackedLines.set(norm, (normUntrackedLines.get(norm) ?? 0) + v)
      }
    }
  }

  const acc: Record<ChangeCategoryKey, { files: number; insertions: number; deletions: number; lines: number }> = {
    source: { files: 0, insertions: 0, deletions: 0, lines: 0 },
    test: { files: 0, insertions: 0, deletions: 0, lines: 0 },
    doc: { files: 0, insertions: 0, deletions: 0, lines: 0 },
  }

  let totalLines = 0
  let totalFiles = 0
  for (const p of allPaths) {
    const cat = classifyChangedFile(p)
    const lines = normLineMap.get(p)
    const ins = (lines?.insertions ?? 0) + (normUntrackedLines.get(p) ?? 0)
    const del = lines?.deletions ?? 0
    acc[cat].files++
    acc[cat].insertions += ins
    acc[cat].deletions += del
    acc[cat].lines += ins + del
    totalFiles++
    totalLines += ins + del
  }
  if (totalFiles === 0 && totalLines === 0) return []

  const order: ChangeCategoryKey[] = ['source', 'test', 'doc']
  return order.map((key) => {
    const c = acc[key]
    const denom = totalLines > 0 ? totalLines : totalFiles
    const num = totalLines > 0 ? c.lines : c.files
    const sharePct = denom > 0 ? Math.round((num / denom) * 1000) / 10 : 0
    return {
      key,
      files: c.files,
      insertions: c.insertions,
      deletions: c.deletions,
      lines: c.lines,
      sharePct,
    }
  })
}

function cloneChangeBreakdown(items: readonly ChangeCategoryStatsDto[]): ChangeCategoryStatsDto[] {
  return items.map((c) => ({
    key: c.key,
    files: c.files,
    insertions: c.insertions,
    deletions: c.deletions,
    lines: c.lines,
    sharePct: c.sharePct,
  }))
}

function cloneChangeNodes(nodes: readonly ChangeSpaceNodeDto[]): ChangeSpaceNodeDto[] {
  return nodes.map((n) => ({
    name: n.name,
    relPath: n.relPath,
    files: n.files,
    insertions: n.insertions,
    deletions: n.deletions,
    lines: n.lines,
    sharePct: n.sharePct,
    kind: n.kind,
    category: n.category,
    untracked: n.untracked,
    children: cloneChangeNodes(n.children),
  }))
}

function mergeChangeCategory(items: ReadonlyArray<{ category: ChangeCategoryKey | 'mixed' }>): ChangeCategoryKey | 'mixed' {
  if (items.length === 0) return 'mixed'
  const first = items[0].category
  if (first === 'mixed') return 'mixed'
  for (let i = 1; i < items.length; i++) {
    if (items[i].category !== first) return 'mixed'
  }
  return first
}

async function measureUntrackedLines(
  rootPath: string,
  untrackedPaths: readonly string[]
): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  const targets = untrackedPaths.slice(0, MAX_UNTRACKED_LINE_SCAN)
  for (let i = 0; i < targets.length; i += UNTRACKED_SCAN_CONCURRENCY) {
    const chunk = targets.slice(i, i + UNTRACKED_SCAN_CONCURRENCY)
    await Promise.all(
      chunk.map(async (rawRel) => {
        const rel = normalizeGitDiffPath(rawRel)
        if (!rel) return
        try {
          const full = path.join(rootPath, rel)
          const st = await fs.lstat(full)
          if (!st.isFile() || st.size <= 0 || st.size > MAX_UNTRACKED_FILE_BYTES) return
          const buf = await fs.readFile(full)
          if (buf.length === 0) return
          const probeLen = Math.min(buf.length, 4096)
          for (let j = 0; j < probeLen; j++) {
            if (buf[j] === 0x00) return
          }
          let lines = 0
          for (let j = 0; j < buf.length; j++) {
            if (buf[j] === 0x0a) lines++
          }
          if (buf[buf.length - 1] !== 0x0a) lines++
          out.set(rel, lines)
        } catch {
          // Ignore unreachable or non-existent paths (e.g. unit test mocks)
        }
      })
    )
  }
  return out
}

export function buildChangeTree(
  fileLineMap: ReadonlyMap<string, { insertions: number; deletions: number }>,
  trackedChangedPaths: readonly string[],
  untrackedPaths: readonly string[],
  untrackedLineMap?: ReadonlyMap<string, number>,
  untrackedDirPaths?: ReadonlySet<string>
): ChangeSpaceNodeDto[] {
  const trackedSet = new Set<string>()
  const normLineMap = new Map<string, { insertions: number; deletions: number }>()
  for (const [k, v] of fileLineMap.entries()) {
    const norm = normalizeGitDiffPath(k)
    if (!norm) continue
    trackedSet.add(norm)
    const cur = normLineMap.get(norm)
    if (cur) {
      cur.insertions += v.insertions
      cur.deletions += v.deletions
    } else {
      normLineMap.set(norm, { insertions: v.insertions, deletions: v.deletions })
    }
  }
  for (const p of trackedChangedPaths) {
    const norm = normalizeGitDiffPath(p)
    if (norm) trackedSet.add(norm)
  }

  const allPaths = new Set<string>(trackedSet)
  for (const p of untrackedPaths) {
    const norm = normalizeGitDiffPath(p)
    if (norm) allPaths.add(norm)
  }
  if (allPaths.size === 0) return []

  const normUntrackedLines = new Map<string, number>()
  if (untrackedLineMap) {
    for (const [k, v] of untrackedLineMap.entries()) {
      const norm = normalizeGitDiffPath(k)
      if (norm && Number.isFinite(v) && v >= 0) {
        normUntrackedLines.set(norm, (normUntrackedLines.get(norm) ?? 0) + v)
      }
    }
  }

  const dirSet = new Set<string>()
  if (untrackedDirPaths) {
    for (const d of untrackedDirPaths) {
      const norm = normalizeGitDiffPath(d)
      if (norm) dirSet.add(norm)
    }
  }

  interface FileStat {
    relPath: string
    insertions: number
    deletions: number
    lines: number
    kind: 'dir' | 'file'
    category: ChangeCategoryKey
    untracked: boolean
  }

  const fileStats: FileStat[] = []
  let totalLines = 0
  for (const p of allPaths) {
    const isTracked = trackedSet.has(p)
    const trackedLines = isTracked ? normLineMap.get(p) : undefined
    const insertions = (trackedLines?.insertions ?? 0) + (normUntrackedLines.get(p) ?? 0)
    const deletions = trackedLines?.deletions ?? 0
    const lines = insertions + deletions
    totalLines += lines
    fileStats.push({
      relPath: p,
      insertions,
      deletions,
      lines,
      kind: !isTracked && dirSet.has(p) ? 'dir' : 'file',
      category: classifyChangedFile(p),
      untracked: !isTracked,
    })
  }

  const totalFiles = fileStats.length
  if (totalFiles === 0) return []
  const useLines = totalLines > 0
  const denom = Math.max(1, useLines ? totalLines : totalFiles)
  const share = (lines: number, files: number) => Math.round(((useLines ? lines : files) / denom) * 1000) / 10
  const sortNodes = <T extends { lines: number; files: number; relPath: string }>(arr: T[]) => {
    arr.sort((a, b) => (useLines ? b.lines - a.lines : 0) || b.files - a.files || a.relPath.localeCompare(b.relPath))
  }
  const mergeTailNodes = (tail: readonly ChangeSpaceNodeDto[], name: string, relPath: string): ChangeSpaceNodeDto => {
    let remFiles = 0
    let remIns = 0
    let remDel = 0
    let remLines = 0
    for (const item of tail) {
      remFiles += item.files
      remIns += item.insertions
      remDel += item.deletions
      remLines += item.lines
    }
    return {
      name,
      relPath,
      files: remFiles,
      insertions: remIns,
      deletions: remDel,
      lines: remLines,
      sharePct: share(remLines, remFiles),
      kind: 'other',
      category: mergeChangeCategory(tail),
      untracked: tail.every((item) => item.untracked),
      children: [],
    }
  }

  const topEntries: ChangeSpaceNodeDto[] = []
  const grouped = new Map<string, Array<{ leafName: string; stat: FileStat }>>()

  for (const stat of fileStats) {
    const parts = stat.relPath.split('/').filter(Boolean)
    if (parts.length <= 1) {
      topEntries.push({
        name: stat.relPath,
        relPath: stat.relPath,
        files: 1,
        insertions: stat.insertions,
        deletions: stat.deletions,
        lines: stat.lines,
        sharePct: share(stat.lines, 1),
        kind: stat.kind,
        category: stat.category,
        untracked: stat.untracked,
        children: [],
      })
    } else {
      const dirParts = parts.slice(0, -1)
      const groupPath = dirParts.slice(0, 2).join('/')
      const leafName = parts.slice(Math.min(dirParts.length, 2)).join('/')
      let arr = grouped.get(groupPath)
      if (!arr) {
        arr = []
        grouped.set(groupPath, arr)
      }
      arr.push({ leafName, stat })
    }
  }

  for (const [groupPath, entries] of grouped.entries()) {
    const allChildren: ChangeSpaceNodeDto[] = entries.map(({ leafName, stat }) => ({
      name: leafName,
      relPath: stat.relPath,
      files: 1,
      insertions: stat.insertions,
      deletions: stat.deletions,
      lines: stat.lines,
      sharePct: share(stat.lines, 1),
      kind: stat.kind,
      category: stat.category,
      untracked: stat.untracked,
      children: [],
    }))
    sortNodes(allChildren)

    let groupIns = 0
    let groupDel = 0
    let groupLines = 0
    for (const ch of allChildren) {
      groupIns += ch.insertions
      groupDel += ch.deletions
      groupLines += ch.lines
    }

    const keptChildren = allChildren.slice(0, MAX_CHANGE_FILES_PER_GROUP)
    if (allChildren.length > MAX_CHANGE_FILES_PER_GROUP) {
      keptChildren.push(
        mergeTailNodes(allChildren.slice(MAX_CHANGE_FILES_PER_GROUP), '其他文件', `${groupPath}/(other)`)
      )
    }

    topEntries.push({
      name: groupPath,
      relPath: groupPath,
      files: allChildren.length,
      insertions: groupIns,
      deletions: groupDel,
      lines: groupLines,
      sharePct: share(groupLines, allChildren.length),
      kind: 'dir',
      category: mergeChangeCategory(allChildren),
      untracked: allChildren.every((item) => item.untracked),
      children: keptChildren,
    })
  }

  sortNodes(topEntries)
  const keptTop = topEntries.slice(0, MAX_CHANGE_GROUPS)
  if (topEntries.length > MAX_CHANGE_GROUPS) {
    keptTop.push(mergeTailNodes(topEntries.slice(MAX_CHANGE_GROUPS), '其他', '(other)'))
  }
  return keptTop
}

export function parseDuSkBytes(stdout: string): number | null {
  const m = stdout.trim().match(/^(\d+)\s+/)
  if (!m) return null
  const kb = Number(m[1])
  return Number.isFinite(kb) && kb >= 0 ? kb * 1024 : null
}

function trimTrailingSlashes(p: string): string {
  const clean = p.replace(/\/+$/, '')
  return clean || p
}

export function parseDuDepthOutput(
  stdout: string,
  rootPath: string
): { totalBytes: number | null; dirBytesByRel: Map<string, number> } {
  const normRoot = trimTrailingSlashes(rootPath.trim())
  const dirBytesByRel = new Map<string, number>()
  let totalBytes: number | null = null
  const lines = stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)

  for (const line of lines) {
    const tabIdx = line.indexOf('\t')
    if (tabIdx <= 0) continue
    const kb = Number(line.slice(0, tabIdx).trim())
    if (!Number.isFinite(kb) || kb < 0) continue
    const bytes = kb * 1024
    const itemPath = trimTrailingSlashes(line.slice(tabIdx + 1).trim())
    if (itemPath === normRoot) {
      totalBytes = bytes
    } else if (itemPath.startsWith(normRoot + '/')) {
      const rel = itemPath.slice(normRoot.length + 1)
      const parts = rel.split('/').filter(Boolean)
      if (parts.length >= 1 && parts.length <= 2) {
        dirBytesByRel.set(parts.join('/'), bytes)
      }
    }
  }

  if (totalBytes === null && lines.length === 1) {
    totalBytes = parseDuSkBytes(lines[0])
  }
  return { totalBytes, dirBytesByRel }
}

function cloneDiskNodes(nodes: readonly DiskSpaceNodeDto[]): DiskSpaceNodeDto[] {
  return nodes.map((n) => ({
    name: n.name,
    relPath: n.relPath,
    bytes: n.bytes,
    sharePct: n.sharePct,
    kind: n.kind,
    children: cloneDiskNodes(n.children),
  }))
}

async function buildDiskBreakdown(
  rootPath: string,
  totalBytes: number,
  dirBytesByRel: ReadonlyMap<string, number>
): Promise<DiskSpaceNodeDto[]> {
  const denom = Math.max(1, totalBytes)
  const share = (bytes: number) => Math.round((bytes / denom) * 1000) / 10

  const topEntries: DiskSpaceNodeDto[] = []
  const depth2ByParent = new Map<string, Array<{ name: string; relPath: string; bytes: number }>>()

  for (const [rel, bytes] of dirBytesByRel.entries()) {
    if (bytes <= 0) continue
    const slash = rel.indexOf('/')
    if (slash < 0) {
      topEntries.push({
        name: rel,
        relPath: rel,
        bytes,
        sharePct: share(bytes),
        kind: 'dir',
        children: [],
      })
    } else {
      const parent = rel.slice(0, slash)
      const childName = rel.slice(slash + 1)
      let arr = depth2ByParent.get(parent)
      if (!arr) {
        arr = []
        depth2ByParent.set(parent, arr)
      }
      arr.push({ name: childName, relPath: rel, bytes })
    }
  }

  // Attach depth-2 child directories and direct-files remainder to each depth-1 directory
  for (const entry of topEntries) {
    const kids = depth2ByParent.get(entry.relPath)
    if (!kids || kids.length === 0) continue
    kids.sort((a, b) => b.bytes - a.bytes)
    const kidSum = kids.reduce((acc, k) => acc + k.bytes, 0)
    const kept = kids.slice(0, 8).map((k): DiskSpaceNodeDto => ({
      name: k.name,
      relPath: k.relPath,
      bytes: k.bytes,
      sharePct: share(k.bytes),
      kind: 'dir',
      children: [],
    }))
    if (kids.length > 8) {
      const rem = kids.slice(8).reduce((acc, k) => acc + k.bytes, 0)
      if (rem > 0) {
        kept.push({
          name: '其他子目录',
          relPath: `${entry.relPath}/(other)`,
          bytes: rem,
          sharePct: share(rem),
          kind: 'other',
          children: [],
        })
      }
    }
    const directFilesBytes = Math.max(0, entry.bytes - kidSum)
    if (directFilesBytes >= Math.max(4096, Math.round(entry.bytes * 0.05))) {
      kept.push({
        name: '直接文件',
        relPath: `${entry.relPath}/(files)`,
        bytes: directFilesBytes,
        sharePct: share(directFilesBytes),
        kind: 'file',
        children: [],
      })
    }
    entry.children = kept
  }

  // Include top-level regular files via fs.promises (gracefully skipped for non-existent mock paths)
  try {
    const ents = await fs.readdir(rootPath, { withFileTypes: true })
    const fileStats = await Promise.all(
      ents
        .filter((e) => e.isFile())
        .slice(0, 120)
        .map(async (e) => {
          try {
            const st = await fs.lstat(path.join(rootPath, e.name))
            return st.size > 0 ? { name: e.name, bytes: st.size } : null
          } catch {
            return null
          }
        })
    )
    for (const f of fileStats) {
      if (!f) continue
      topEntries.push({
        name: f.name,
        relPath: f.name,
        bytes: f.bytes,
        sharePct: share(f.bytes),
        kind: 'file',
        children: [],
      })
    }
  } catch {
    // ignore unreachable paths (e.g. unit test mocks)
  }

  topEntries.sort((a, b) => b.bytes - a.bytes)
  const keptTop = topEntries.slice(0, 12)
  if (topEntries.length > 12) {
    const rem = topEntries.slice(12).reduce((acc, e) => acc + e.bytes, 0)
    if (rem > 0) {
      keptTop.push({
        name: '其他',
        relPath: '(other)',
        bytes: rem,
        sharePct: share(rem),
        kind: 'other',
        children: [],
      })
    }
  }
  return keptTop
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

  removePath(targetPath: string): boolean {
    const clean = targetPath.trim().replace(/\/+$/, '')
    const c1 = this.cache.delete(clean)
    const c2 = this.cache.delete(targetPath)
    const h1 = this.historyByPath.delete(clean)
    const h2 = this.historyByPath.delete(targetPath)
    let wRemoved = false
    for (const k of [...this.windowCache.keys()]) {
      if ((clean && k.includes(clean)) || (targetPath && k.includes(targetPath))) {
        this.windowCache.delete(k)
        wRemoved = true
      }
    }
    let wtRemoved = false
    for (const [k, entry] of [...this.worktreeListCache.entries()]) {
      if (
        (clean && (k === clean || entry.paths.includes(clean))) ||
        (targetPath && (k === targetPath || entry.paths.includes(targetPath)))
      ) {
        this.worktreeListCache.delete(k)
        wtRemoved = true
      }
    }
    return c1 || c2 || h1 || h2 || wRemoved || wtRemoved
  }

  pruneHistoryBefore(cutoffMs: number): number {
    let removed = 0
    for (const [k, pts] of [...this.historyByPath.entries()]) {
      const kept = pts.filter((p) => p.timestamp >= cutoffMs)
      if (kept.length !== pts.length) {
        removed += pts.length - kept.length
        if (kept.length === 0) this.historyByPath.delete(k)
        else this.historyByPath.set(k, kept)
      }
    }
    return removed
  }

  clearHistory(): void {
    this.cache.clear()
    this.historyByPath.clear()
    this.windowCache.clear()
    this.worktreeListCache.clear()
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
        changeBreakdown: [],
        changeTree: [],
        diskBytes: null,
        diskDeltaBytes: null,
        diskSessionDeltaBytes: null,
        diskMeasuredAt: null,
        diskBreakdown: [],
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
        changeBreakdown: cloneChangeBreakdown(prev.data.changeBreakdown ?? []),
        changeTree: cloneChangeNodes(prev.data.changeTree ?? []),
        diskBreakdown: cloneDiskNodes(prev.data.diskBreakdown ?? []),
        history: existingHistory.map((p) => ({ ...p })),
        pollIntervalSec,
      }
    } else {
      const [branchRes, unstagedRes, stagedRes, statusRes] = await Promise.all([
        this.runner('git', ['-C', cleanPath, 'rev-parse', '--abbrev-ref', 'HEAD'], GIT_TIMEOUT_MS),
        this.runner('git', ['-C', cleanPath, '-c', 'core.quotePath=false', 'diff', '--numstat', '--shortstat'], GIT_TIMEOUT_MS),
        this.runner('git', ['-C', cleanPath, '-c', 'core.quotePath=false', 'diff', '--cached', '--numstat', '--shortstat'], GIT_TIMEOUT_MS),
        this.runner('git', ['-C', cleanPath, '-c', 'core.quotePath=false', 'status', '--porcelain', '--untracked-files=normal'], GIT_TIMEOUT_MS),
      ])

      const isGitRepo = branchRes.ok || statusRes.ok
      const unstaged = unstagedRes.ok ? parseGitShortstat(unstagedRes.stdout) : { files: 0, insertions: 0, deletions: 0 }
      const staged = stagedRes.ok ? parseGitShortstat(stagedRes.stdout) : { files: 0, insertions: 0, deletions: 0 }

      const fileLineMap = new Map<string, { insertions: number; deletions: number }>()
      const mergeNumstat = (stdout: string) => {
        for (const row of parseGitNumstat(stdout)) {
          const cur = fileLineMap.get(row.path)
          if (cur) {
            cur.insertions += row.insertions
            cur.deletions += row.deletions
          } else {
            fileLineMap.set(row.path, { insertions: row.insertions, deletions: row.deletions })
          }
        }
      }
      if (unstagedRes.ok) mergeNumstat(unstagedRes.stdout)
      if (stagedRes.ok) mergeNumstat(stagedRes.stdout)

      let untrackedFiles = 0
      const trackedChangedPaths = new Set<string>()
      const untrackedPaths: string[] = []
      const untrackedDirPaths = new Set<string>()
      if (statusRes.ok) {
        for (const line of statusRes.stdout.split('\n')) {
          if (!line) continue
          if (line.startsWith('?? ')) {
            untrackedFiles++
            const rawEntry = line.slice(3).trim().replace(/^["']|["']$/g, '')
            const isDir = rawEntry.endsWith('/')
            const norm = normalizeGitDiffPath(line.slice(3))
            if (norm) {
              untrackedPaths.push(norm)
              if (isDir) untrackedDirPaths.add(norm)
            }
          } else if (line.length > 3) {
            const norm = normalizeGitDiffPath(line.slice(3))
            if (norm) trackedChangedPaths.add(norm)
          }
        }
      }

      const filesChanged = Math.max(trackedChangedPaths.size, unstaged.files, staged.files)
      const insertions = unstaged.insertions + staged.insertions
      const deletions = unstaged.deletions + staged.deletions
      const untrackedFilePaths = untrackedPaths.filter((p) => !untrackedDirPaths.has(p))
      const untrackedLineMap =
        isGitRepo && untrackedFilePaths.length > 0
          ? await measureUntrackedLines(cleanPath, untrackedFilePaths)
          : new Map<string, number>()
      const changeBreakdown = isGitRepo
        ? buildChangeBreakdown(fileLineMap, [...trackedChangedPaths, ...untrackedPaths], untrackedLineMap)
        : []
      const changeTree = isGitRepo
        ? buildChangeTree(fileLineMap, [...trackedChangedPaths], untrackedPaths, untrackedLineMap, untrackedDirPaths)
        : []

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
        changeBreakdown,
        changeTree,
        diskBytes,
        diskDeltaBytes,
        diskSessionDeltaBytes,
        diskMeasuredAt,
        diskBreakdown: cloneDiskNodes(prev?.data.diskBreakdown ?? []),
        history: existingHistory.map((p) => ({ ...p })),
        pollIntervalSec,
        checkedAt: now,
        warning: isGitRepo ? null : '当前目录不是 Git 仓库或无法读取 git 状态',
      }
    }

    if (includeDisk) {
      let duRes = await this.runner('du', ['-d', '2', '-k', cleanPath], DU_TIMEOUT_MS)
      if (!duRes.ok) {
        duRes = await this.runner('du', ['-sk', cleanPath], DU_TIMEOUT_MS)
      }
      if (duRes.ok) {
        const parsed = parseDuDepthOutput(duRes.stdout, cleanPath)
        const bytes = parsed.totalBytes
        if (bytes !== null) {
          const breakdown = await buildDiskBreakdown(cleanPath, bytes, parsed.dirBytesByRel)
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
          base.diskBreakdown = breakdown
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
    return {
      ...base,
      changeBreakdown: cloneChangeBreakdown(base.changeBreakdown),
      changeTree: cloneChangeNodes(base.changeTree),
      diskBreakdown: cloneDiskNodes(base.diskBreakdown),
      history: base.history.map((p) => ({ ...p })),
    }
  }

  private readonly windowCache = new Map<string, { at: number; data: RetroCodeOutputDto }>()
  private readonly worktreeListCache = new Map<string, { at: number; paths: string[] }>()

  private async listActiveWorktreesForRepo(
    wsPath: string,
    commonDir: string | null,
    now: number,
    force: boolean
  ): Promise<string[]> {
    const cacheKey = commonDir ?? wsPath
    const cached = this.worktreeListCache.get(cacheKey)
    if (!force && cached && now - cached.at < DIFF_CACHE_TTL_MS) {
      return cached.paths
    }
    const wtRes = await this.runner(
      'git',
      ['-C', wsPath, 'worktree', 'list', '--porcelain'],
      GIT_TIMEOUT_MS
    )
    const parsed = wtRes.ok ? parseGitWorktreeListPorcelain(wtRes.stdout) : []
    this.worktreeListCache.set(cacheKey, { at: now, paths: parsed })
    while (this.worktreeListCache.size > MAX_HISTORY_PATHS * 2) {
      const oldest = this.worktreeListCache.keys().next().value
      if (oldest === undefined) break
      this.worktreeListCache.delete(oldest)
    }
    return parsed
  }

  async measureWindowChanges(
    workspacePaths: readonly string[],
    opts: {
      sinceMs: number | null
      untilMs: number | null
      includeUncommitted: boolean
      attributionHint: 'exact_worktree' | 'worktree_window'
      maxPaths?: number
      force?: boolean
    }
  ): Promise<RetroCodeOutputDto> {
    const maxPaths = Math.max(1, opts.maxPaths ?? 6)
    const uniquePaths: string[] = []
    const seen = new Set<string>()
    for (const raw of workspacePaths) {
      if (!raw || typeof raw !== 'string') continue
      const clean = raw.trim().replace(/\/+$/, '')
      if (!clean || seen.has(clean)) continue
      seen.add(clean)
      uniquePaths.push(clean)
      if (uniquePaths.length >= maxPaths) break
    }

    if (uniquePaths.length === 0) {
      return {
        attribution: 'unavailable',
        workspacesChecked: 0,
        commitsCount: 0,
        filesChanged: 0,
        insertions: 0,
        deletions: 0,
        untrackedFiles: 0,
        includesUncommitted: false,
        changeBreakdown: [],
        costPer100LinesUsd: null,
        tokensPer100Lines: null,
        note: null,
      }
    }

    const sinceBucket = opts.sinceMs !== null ? Math.floor(opts.sinceMs / 60_000) : 'none'
    const untilBucket = opts.untilMs !== null ? Math.floor(opts.untilMs / 60_000) : 'none'
    const cacheKey = `${uniquePaths.join('|')}::${sinceBucket}::${untilBucket}::${opts.includeUncommitted ? 1 : 0}::${opts.attributionHint}`
    const now = Date.now()
    const cached = this.windowCache.get(cacheKey)
    if (!opts.force && cached && now - cached.at < DIFF_CACHE_TTL_MS) {
      return {
        ...cached.data,
        changeBreakdown: cloneChangeBreakdown(cached.data.changeBreakdown),
      }
    }

    // Phase 1: Single rev-parse per input path to validate git repo, extract common-dir & top-level worktree root
    const checkedInputs = await Promise.all(
      uniquePaths.map(async (wsPath) => {
        const gitCheck = await this.runner(
          'git',
          ['-C', wsPath, 'rev-parse', '--is-inside-work-tree', '--git-common-dir', '--show-toplevel'],
          GIT_TIMEOUT_MS
        )
        if (!gitCheck.ok) return null
        const lines = gitCheck.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
        if (lines[0] !== 'true') return null
        const commonDir =
          lines.length >= 2 && lines[1]
            ? await realpathSafe(path.resolve(wsPath, lines[1]))
            : null
        const topLevel =
          lines.length >= 3 && lines[2]
            ? await realpathSafe(path.resolve(wsPath, lines[2]))
            : wsPath
        return { wsPath, commonDir, topLevel }
      })
    )

    const validInputs = checkedInputs.filter(
      (item): item is { wsPath: string; commonDir: string | null; topLevel: string } => item !== null
    )

    if (validInputs.length === 0) {
      const empty: RetroCodeOutputDto = {
        attribution: 'unavailable',
        workspacesChecked: uniquePaths.length,
        commitsCount: 0,
        filesChanged: 0,
        insertions: 0,
        deletions: 0,
        untrackedFiles: 0,
        includesUncommitted: false,
        changeBreakdown: [],
        costPer100LinesUsd: null,
        tokensPer100Lines: null,
        note: null,
        diffMode: 'unavailable',
      }
      this.windowCache.set(cacheKey, { at: now, data: empty })
      return empty
    }

    // Phase 2: Expand active linked worktrees per repository (deduplicated within this call by commonDir)
    const force = Boolean(opts.force)
    const listPromisesByKey = new Map<string, Promise<string[]>>()
    const expandedGroups = await Promise.all(
      validInputs.map(async (input) => {
        const listKey = input.commonDir ?? input.topLevel
        let listPromise = listPromisesByKey.get(listKey)
        if (!listPromise) {
          listPromise = this.listActiveWorktreesForRepo(input.topLevel, input.commonDir, now, force)
          listPromisesByKey.set(listKey, listPromise)
        }
        const discoveredWorktrees = await listPromise
        const wsCanonical = await realpathSafe(input.topLevel)
        const candidates: Array<{
          wtPath: string
          canonicalPath: string
          repoKey: string
          commonDir: string | null
        }> = [
          {
            wtPath: input.topLevel,
            canonicalPath: wsCanonical,
            repoKey: input.commonDir ?? normalizeCleanPath(input.topLevel),
            commonDir: input.commonDir,
          },
        ]
        if (discoveredWorktrees.length > 0) {
          const seenInRepo = new Set<string>([wsCanonical])
          let addedLinked = 0
          for (const rawWt of discoveredWorktrees) {
            if (addedLinked >= MAX_LINKED_WORKTREES_PER_REPO) break
            const wtCanonical = await realpathSafe(rawWt)
            if (seenInRepo.has(wtCanonical)) continue
            seenInRepo.add(wtCanonical)
            candidates.push({
              wtPath: rawWt,
              canonicalPath: wtCanonical,
              repoKey: input.commonDir ?? normalizeCleanPath(rawWt),
              commonDir: input.commonDir,
            })
            addedLinked++
          }
        }
        return candidates
      })
    )

    // Phase 3: Deduplicate expanded physical worktrees across all inputs
    const expandedTargets: Array<{ wtPath: string; repoKey: string; commonDir: string | null }> = []
    const seenPhysicalWorktrees = new Set<string>()
    for (const group of expandedGroups) {
      for (const item of group) {
        if (seenPhysicalWorktrees.has(item.canonicalPath)) continue
        seenPhysicalWorktrees.add(item.canonicalPath)
        expandedTargets.push({
          wtPath: item.wtPath,
          repoKey: item.repoKey,
          commonDir: item.commonDir,
        })
      }
    }

    // Phase 4: Assign wsPrefix grouped by repository identity (commonDir when available)
    const uniqueRepoKeys: string[] = []
    const repoRepPath = new Map<string, string>()
    for (const t of expandedTargets) {
      if (!repoRepPath.has(t.repoKey)) {
        uniqueRepoKeys.push(t.repoKey)
        repoRepPath.set(t.repoKey, t.wtPath)
      }
    }

    const wsPrefixByRepoKey = new Map<string, string>()
    if (uniqueRepoKeys.length > 1) {
      const baseCounts = new Map<string, number>()
      for (const rk of uniqueRepoKeys) {
        const rep = repoRepPath.get(rk) ?? rk
        const b = path.basename(rep)
        baseCounts.set(b, (baseCounts.get(b) ?? 0) + 1)
      }
      const usedPrefixes = new Set<string>()
      uniqueRepoKeys.forEach((rk, idx) => {
        const rep = repoRepPath.get(rk) ?? rk
        const base = path.basename(rep)
        let prefix =
          (baseCounts.get(base) ?? 0) > 1
            ? `${path.basename(path.dirname(rep))}/${base}`
            : base
        if (usedPrefixes.has(prefix)) prefix = `${idx}_${prefix}`
        usedPrefixes.add(prefix)
        wsPrefixByRepoKey.set(rk, `${prefix}/`)
      })
    }

    let validRepos = 0
    let commitsCount = 0
    let deduplicatedCommits = 0
    let untrackedFiles = 0
    let includesUncommitted = false
    const fileLineMap = new Map<string, { insertions: number; deletions: number }>()
    const committedFileMap = new Map<string, { insertions: number; deletions: number }>()
    const uncommittedFileMap = new Map<string, { insertions: number; deletions: number }>()
    const extraPaths: string[] = []
    const untrackedLineMap = new Map<string, number>()
    const seenCommitShas = new Set<string>()

    const addLinesTo = (
      target: Map<string, { insertions: number; deletions: number }>,
      relKey: string,
      ins: number,
      del: number
    ) => {
      const prev = target.get(relKey)
      if (prev) {
        prev.insertions += ins
        prev.deletions += del
      } else {
        target.set(relKey, { insertions: ins, deletions: del })
      }
    }

    // Phase 5: Collect window commits & optional uncommitted changes across all expanded worktrees
    const wsResults = await Promise.all(
      expandedTargets.map(async ({ wtPath, repoKey, commonDir }) => {
        const wsPrefix = wsPrefixByRepoKey.get(repoKey) ?? ''
        const commitEntries: Array<{ sha: string; lines: Array<{ key: string; ins: number; del: number }> }> = []
        const uncommittedLines: Array<{ key: string; ins: number; del: number }> = []
        const wsExtraPaths: string[] = []
        const wsUntrackedLines: Array<{ key: string; lines: number }> = []
        let wsUntrackedCount = 0
        let wsHasUncommitted = false

        const logArgs = [
          '-C',
          wtPath,
          '-c',
          'core.quotepath=false',
          'log',
          '--no-merges',
          '--numstat',
          '--format=COMMIT:%H',
          '-n',
          '200',
        ]
        if (opts.sinceMs !== null && Number.isFinite(opts.sinceMs)) {
          logArgs.push(`--since=${new Date(opts.sinceMs).toISOString()}`)
        }
        if (opts.untilMs !== null && Number.isFinite(opts.untilMs)) {
          logArgs.push(`--until=${new Date(opts.untilMs).toISOString()}`)
        }
        const logRes = await this.runner('git', logArgs, GIT_TIMEOUT_MS)
        if (logRes.ok && logRes.stdout) {
          let currentCommit: { sha: string; lines: Array<{ key: string; ins: number; del: number }> } | null = null
          for (const line of logRes.stdout.split('\n')) {
            if (!line) continue
            if (line.startsWith('COMMIT:')) {
              const sha = line.slice(7).trim()
              currentCommit = { sha, lines: [] }
              commitEntries.push(currentCommit)
              continue
            }
            const m = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/)
            if (!m) continue
            const ins = m[1] === '-' ? 0 : Number(m[1])
            const del = m[2] === '-' ? 0 : Number(m[2])
            const norm = normalizeGitDiffPath(m[3])
            if (!norm) continue
            const item = {
              key: `${wsPrefix}${norm}`,
              ins: Number.isFinite(ins) ? ins : 0,
              del: Number.isFinite(del) ? del : 0,
            }
            if (currentCommit) {
              currentCommit.lines.push(item)
            } else {
              // Fallback if output lacked COMMIT header
              commitEntries.push({ sha: '', lines: [item] })
            }
          }
        }

        if (opts.includeUncommitted) {
          const [unstagedRes, stagedRes, statusRes] = await Promise.all([
            this.runner('git', ['-C', wtPath, '-c', 'core.quotepath=false', 'diff', '--numstat'], GIT_TIMEOUT_MS),
            this.runner('git', ['-C', wtPath, '-c', 'core.quotepath=false', 'diff', '--cached', '--numstat'], GIT_TIMEOUT_MS),
            this.runner('git', ['-C', wtPath, '-c', 'core.quotepath=false', 'status', '--porcelain'], GIT_TIMEOUT_MS),
          ])
          for (const res of [unstagedRes, stagedRes]) {
            if (!res.ok || !res.stdout) continue
            for (const entry of parseGitNumstat(res.stdout)) {
              uncommittedLines.push({ key: `${wsPrefix}${entry.path}`, ins: entry.insertions, del: entry.deletions })
              wsHasUncommitted = true
            }
          }
          const wsUntracked: string[] = []
          if (statusRes.ok && statusRes.stdout) {
            for (const line of statusRes.stdout.split('\n')) {
              if (!line) continue
              if (line.startsWith('?? ')) {
                wsUntrackedCount++
                wsHasUncommitted = true
                const rawEntry = line.slice(3).trim().replace(/^["']|["']$/g, '')
                const isDir = rawEntry.endsWith('/')
                const norm = normalizeGitDiffPath(line.slice(3))
                if (norm) {
                  wsExtraPaths.push(`${wsPrefix}${norm}`)
                  if (!isDir) wsUntracked.push(norm)
                }
              }
            }
          }
          if (wsUntracked.length > 0) {
            const lineCounts = await measureUntrackedLines(wtPath, wsUntracked)
            for (const [k, v] of lineCounts.entries()) {
              wsUntrackedLines.push({ key: `${wsPrefix}${k}`, lines: v })
            }
          }
        }
        return { commonDir, commitEntries, uncommittedLines, wsUntrackedCount, wsHasUncommitted, wsExtraPaths, wsUntrackedLines }
      })
    )

    for (const r of wsResults) {
      validRepos++
      // Deduplicate commits shared across multiple worktrees of the same Git repository by (commonDir, sha) (I-09 / R1)
      for (const c of r.commitEntries) {
        if (c.sha) {
          const dedupKey = r.commonDir ? `${r.commonDir}::${c.sha}` : c.sha
          if (seenCommitShas.has(dedupKey)) {
            deduplicatedCommits++
            continue
          }
          seenCommitShas.add(dedupKey)
        }
        commitsCount++
        for (const l of c.lines) {
          addLinesTo(fileLineMap, l.key, l.ins, l.del)
          addLinesTo(committedFileMap, l.key, l.ins, l.del)
        }
      }
      untrackedFiles += r.wsUntrackedCount
      if (r.wsHasUncommitted) includesUncommitted = true
      for (const l of r.uncommittedLines) {
        addLinesTo(fileLineMap, l.key, l.ins, l.del)
        addLinesTo(uncommittedFileMap, l.key, l.ins, l.del)
      }
      extraPaths.push(...r.wsExtraPaths)
      for (const u of r.wsUntrackedLines) {
        untrackedLineMap.set(u.key, (untrackedLineMap.get(u.key) ?? 0) + u.lines)
      }
    }

    const changeBreakdown = buildChangeBreakdown(fileLineMap, extraPaths, untrackedLineMap)
    const filesChanged = changeBreakdown.reduce((acc, c) => acc + c.files, 0)
    const insertions = changeBreakdown.reduce((acc, c) => acc + c.insertions, 0)
    const deletions = changeBreakdown.reduce((acc, c) => acc + c.deletions, 0)

    const committedBreakdown = buildChangeBreakdown(committedFileMap, [], new Map())
    const committedStats = {
      commitsCount,
      filesChanged: committedBreakdown.reduce((acc, c) => acc + c.files, 0),
      insertions: committedBreakdown.reduce((acc, c) => acc + c.insertions, 0),
      deletions: committedBreakdown.reduce((acc, c) => acc + c.deletions, 0),
    }
    const uncommittedBreakdown = buildChangeBreakdown(uncommittedFileMap, extraPaths, untrackedLineMap)
    const uncommittedStats = {
      filesChanged: uncommittedBreakdown.reduce((acc, c) => acc + c.files, 0),
      insertions: uncommittedBreakdown.reduce((acc, c) => acc + c.insertions, 0),
      deletions: uncommittedBreakdown.reduce((acc, c) => acc + c.deletions, 0),
      untrackedFiles,
    }

    const attribution: RetroCodeOutputDto['attribution'] =
      commitsCount === 0 && includesUncommitted && filesChanged > 0
        ? 'uncommitted_only'
        : opts.attributionHint
    const diffMode: RetroCodeOutputDto['diffMode'] =
      attribution === 'uncommitted_only' ? 'working_tree_only' : 'cumulative_commits_plus_working_tree'
    const noteParts: string[] = []
    if (attribution === 'worktree_window') {
      noteParts.push('Changes approximated from worktree git history window (cumulative per-commit numstat + working tree)')
    } else if (attribution === 'uncommitted_only') {
      noteParts.push('Only uncommitted working-tree changes found in window')
    } else {
      noteParts.push('Cumulative per-commit numstat plus working-tree diff in matched worktree')
    }
    if (deduplicatedCommits > 0) {
      noteParts.push(`deduplicated ${deduplicatedCommits} shared commit(s) across worktrees`)
    }
    const note = noteParts.length > 0 ? noteParts.join('; ') : null

    const out: RetroCodeOutputDto = {
      attribution,
      workspacesChecked: validRepos,
      commitsCount,
      filesChanged,
      insertions,
      deletions,
      untrackedFiles,
      includesUncommitted,
      changeBreakdown,
      costPer100LinesUsd: null,
      tokensPer100Lines: null,
      note,
      committed: committedStats,
      uncommitted: uncommittedStats,
      diffMode,
      deduplicatedCommits,
    }
    this.windowCache.set(cacheKey, { at: now, data: out })
    while (this.windowCache.size > MAX_HISTORY_PATHS) {
      const oldest = this.windowCache.keys().next().value
      if (oldest === undefined) break
      this.windowCache.delete(oldest)
    }
    return {
      ...out,
      changeBreakdown: cloneChangeBreakdown(out.changeBreakdown),
    }
  }
}