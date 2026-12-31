/**
 * Bounded, strictly read-only, local external Git repository discovery.
 * Extracts candidate paths from workspace manifests (Cargo.toml, package.json, go.mod)
 * and structured JSONL session transcripts, then verifies Git roots using bounded
 * filesystem probes + read-only local git validation (never spawning git for non-git paths,
 * never recursively scanning disks, fail-open).
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeWorktreePath } from '../../domain/metrics'
import type { ParsedSessionFile } from '../../domain/model'
import {
  defaultShellRunner,
  GIT_TIMEOUT_MS,
  type ShellRunner,
} from './worktree-space'

const DEFAULT_MAX_DISCOVERED = 4
const MAX_BASE_WORKSPACES = 6
const MAX_EXCLUDE_PATHS = 16
const MAX_MANIFEST_BYTES = 256 * 1024
const MAX_CARGO_WORKSPACE_MEMBERS = 12
const MAX_SESSION_FILES = 6
const MAX_SESSION_FILE_PROBES = 64
const MAX_SESSION_BYTES = 512 * 1024
const MAX_CANDIDATE_PATHS = 64
const MAX_GIT_UPWARD_DEPTH = 4

const IGNORED_SYSTEM_PREFIXES = [
  '/usr',
  '/bin',
  '/sbin',
  '/etc',
  '/private/etc',
  '/System',
  '/Library',
  '/dev',
  '/proc',
  '/sys',
  '/Applications',
] as const

const IGNORED_BUILD_SEGMENTS = new Set(['node_modules', '.git', 'target', 'dist'])

export interface DiscoverExternalRepoPathsInput {
  baseWorkspacePaths: readonly string[]
  sessionFiles: readonly ParsedSessionFile[]
  maxDiscovered?: number
  maxBasePaths?: number
  excludePaths?: readonly string[]
  sinceMs?: number | null
  untilMs?: number | null
  gitRunner?: ShellRunner
}

interface GitRepoFsInfo {
  root: string
  commonDir: string
}

interface ProbePathResult {
  exists: boolean
  isDir: boolean
  dir: string | null
  realPath: string | null
}

async function realpathSafe(targetPath: string): Promise<string> {
  const fallback = normalizeWorktreePath(targetPath) ?? targetPath
  try {
    const resolved = await fs.realpath(targetPath)
    return normalizeWorktreePath(resolved) ?? resolved
  } catch {
    return fallback
  }
}

async function readFileBounded(
  filePath: string,
  maxBytes: number,
  sampleEnds = false
): Promise<string | null> {
  let fh: fs.FileHandle | null = null
  try {
    fh = await fs.open(filePath, 'r')
    const stat = await fh.stat()
    if (!stat.isFile()) return null
    if (stat.size <= 0) return ''
    if (stat.size <= maxBytes || !sampleEnds) {
      const toRead = Math.min(stat.size, maxBytes)
      const buf = Buffer.allocUnsafe(toRead)
      const { bytesRead } = await fh.read(buf, 0, toRead, 0)
      return buf.subarray(0, bytesRead).toString('utf8')
    }
    const headBytes = Math.floor(maxBytes / 2)
    const tailBytes = maxBytes - headBytes
    const headBuf = Buffer.allocUnsafe(headBytes)
    const tailBuf = Buffer.allocUnsafe(tailBytes)
    const headRes = await fh.read(headBuf, 0, headBytes, 0)
    const tailRes = await fh.read(tailBuf, 0, tailBytes, Math.max(0, stat.size - tailBytes))
    const headRaw = headBuf.subarray(0, headRes.bytesRead).toString('utf8')
    const tailRaw = tailBuf.subarray(0, tailRes.bytesRead).toString('utf8')
    const lastNl = headRaw.lastIndexOf('\n')
    const headClean = lastNl >= 0 ? headRaw.slice(0, lastNl) : ''
    const firstNl = tailRaw.indexOf('\n')
    const tailClean = firstNl >= 0 ? tailRaw.slice(firstNl + 1) : ''
    return headClean && tailClean ? `${headClean}\n${tailClean}` : (headClean || tailClean)
  } catch {
    return null
  } finally {
    if (fh) {
      try {
        await fh.close()
      } catch {
        // ignore close failure
      }
    }
  }
}

function shouldIgnoreCandidatePath(absPath: string): boolean {
  if (!absPath || !path.isAbsolute(absPath) || absPath === '/') return true
  for (const prefix of IGNORED_SYSTEM_PREFIXES) {
    if (absPath === prefix || absPath.startsWith(`${prefix}/`)) return true
  }
  const segments = absPath.split('/')
  for (const seg of segments) {
    if (seg && IGNORED_BUILD_SEGMENTS.has(seg)) return true
  }
  return false
}

function isSameOrInside(candidate: string, base: string): boolean {
  return candidate === base || candidate.startsWith(`${base}/`)
}

function stripTomlLineComment(line: string): string {
  let inSingle = false
  let inDouble = false
  let escaped = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (inDouble && ch === '\\') {
      escaped = true
      continue
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble
      continue
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle
      continue
    }
    if (!inSingle && !inDouble && ch === '#') {
      return line.slice(0, i)
    }
  }
  return line
}

function extractCargoTomlPaths(content: string, manifestDir: string): string[] {
  const cleaned = content
    .split(/\r?\n/)
    .map(stripTomlLineComment)
    .join('\n')
  const out: string[] = []
  const pathRe = /(?:^|[{,\s])path\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')/gm
  let m: RegExpExecArray | null
  while ((m = pathRe.exec(cleaned)) !== null) {
    const raw = (m[1] ?? m[2] ?? '').trim()
    if (!raw) continue
    out.push(path.resolve(manifestDir, raw))
  }
  return out
}

function extractCargoWorkspaceMembers(content: string): string[] {
  const cleaned = content
    .split(/\r?\n/)
    .map(stripTomlLineComment)
    .join('\n')
  const wsHeader = /^\s*\[workspace\]\s*$/m.exec(cleaned)
  if (!wsHeader) return []
  const afterHeader = cleaned.slice(wsHeader.index + wsHeader[0].length)
  const nextSection = /^\s*\[/m.exec(afterHeader)
  const wsBody = nextSection ? afterHeader.slice(0, nextSection.index) : afterHeader
  const membersMatch = /\bmembers\s*=\s*\[([\s\S]*?)\]/.exec(wsBody)
  if (!membersMatch) return []
  const rawList = membersMatch[1]
  const members: string[] = []
  const seen = new Set<string>()
  const strRe = /"([^"\r\n]+)"|'([^'\r\n]+)'/g
  let m: RegExpExecArray | null
  while ((m = strRe.exec(rawList)) !== null) {
    const rel = (m[1] ?? m[2] ?? '').trim()
    if (!rel || path.isAbsolute(rel)) continue
    // Strictly literal relative paths: skip globs
    if (/[*?\[\]{}]/.test(rel)) continue
    if (seen.has(rel)) continue
    seen.add(rel)
    members.push(rel)
    if (members.length >= MAX_CARGO_WORKSPACE_MEMBERS) break
  }
  return members
}

async function extractCargoCandidates(baseDir: string): Promise<string[]> {
  const rootManifest = path.join(baseDir, 'Cargo.toml')
  const rootContent = await readFileBounded(rootManifest, MAX_MANIFEST_BYTES)
  if (rootContent === null) return []
  const out = extractCargoTomlPaths(rootContent, baseDir)
  const members = extractCargoWorkspaceMembers(rootContent)
  if (members.length > 0) {
    const memberResults = await Promise.all(
      members.map(async (relMember) => {
        const memberDir = path.resolve(baseDir, relMember)
        const memberContent = await readFileBounded(
          path.join(memberDir, 'Cargo.toml'),
          MAX_MANIFEST_BYTES
        )
        if (memberContent === null) return []
        return extractCargoTomlPaths(memberContent, memberDir)
      })
    )
    for (const list of memberResults) out.push(...list)
  }
  return out
}

function collectPackageFileDeps(value: unknown, baseDir: string, out: string[], depth = 0): void {
  if (depth > 3 || !value) return
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed.startsWith('file:')) return
    let target = trimmed.slice(5).trim()
    if (!target) return
    if (target.startsWith('//')) {
      try {
        target = fileURLToPath(trimmed)
      } catch {
        target = target.replace(/^\/+/, '/')
      }
    }
    if (target) out.push(path.resolve(baseDir, target))
    return
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    for (const v of Object.values(value as Record<string, unknown>)) {
      collectPackageFileDeps(v, baseDir, out, depth + 1)
    }
  }
}

async function extractPackageJsonCandidates(baseDir: string): Promise<string[]> {
  const content = await readFileBounded(path.join(baseDir, 'package.json'), MAX_MANIFEST_BYTES)
  if (!content) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
  const obj = parsed as Record<string, unknown>
  const out: string[] = []
  const depKeys = [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
    'overrides',
    'resolutions',
  ]
  for (const k of depKeys) {
    if (obj[k]) collectPackageFileDeps(obj[k], baseDir, out, 0)
  }
  if (obj.pnpm && typeof obj.pnpm === 'object' && !Array.isArray(obj.pnpm)) {
    const pnpm = obj.pnpm as Record<string, unknown>
    if (pnpm.overrides) collectPackageFileDeps(pnpm.overrides, baseDir, out, 0)
  }
  return out
}

function parseGoReplaceTarget(rhs: string): string | null {
  const trimmed = rhs.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('"') || trimmed.startsWith('`')) {
    const quote = trimmed[0]
    const end = trimmed.indexOf(quote, 1)
    const unquoted = end > 1 ? trimmed.slice(1, end).trim() : trimmed.slice(1).trim()
    return unquoted.startsWith('.') || unquoted.startsWith('/') ? unquoted : null
  }
  const token = trimmed.split(/\s+/)[0] ?? ''
  return token.startsWith('.') || token.startsWith('/') ? token : null
}

async function extractGoModCandidates(baseDir: string): Promise<string[]> {
  const content = await readFileBounded(path.join(baseDir, 'go.mod'), MAX_MANIFEST_BYTES)
  if (!content) return []
  const out: string[] = []
  let inReplaceBlock = false
  for (const rawLine of content.split(/\r?\n/)) {
    const commentIdx = rawLine.indexOf('//')
    const line = (commentIdx >= 0 ? rawLine.slice(0, commentIdx) : rawLine).trim()
    if (!line) continue
    if (inReplaceBlock) {
      if (line.startsWith(')')) {
        inReplaceBlock = false
        continue
      }
      const arrowIdx = line.indexOf('=>')
      if (arrowIdx >= 0) {
        const target = parseGoReplaceTarget(line.slice(arrowIdx + 2))
        if (target) out.push(path.resolve(baseDir, target))
      }
      continue
    }
    if (/^replace\s*\(\s*$/.test(line)) {
      inReplaceBlock = true
      continue
    }
    if (/^replace\b/.test(line)) {
      const arrowIdx = line.indexOf('=>')
      if (arrowIdx >= 0) {
        const target = parseGoReplaceTarget(line.slice(arrowIdx + 2))
        if (target) out.push(path.resolve(baseDir, target))
      }
    }
  }
  return out
}

const PATH_ARG_KEYS = new Set([
  'cwd',
  'workdir',
  'working_directory',
  'worktree',
  'repo_path',
  'repopath',
  'directory',
  'dir',
  'path',
  'file_path',
  'filepath',
  'target_file',
  'targetfile',
  'absolutepath',
  'searchpath',
  'directorypath',
  'projectpath',
])

const CMD_ARG_KEYS = new Set(['commandline', 'command', 'cmd'])

function asObj(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null
}

function parseJsonObject(val: unknown): Record<string, unknown> | null {
  const obj = asObj(val)
  if (obj) return obj
  if (typeof val !== 'string') return null
  const trimmed = val.trim()
  if (!trimmed || trimmed[0] !== '{') return null
  try {
    return asObj(JSON.parse(trimmed))
  } catch {
    return null
  }
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw > 1e12) return raw
    if (raw > 1e9) return raw * 1000
    return null
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return parseTimestampMs(Number(trimmed))
    }
    const ms = Date.parse(trimmed)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

function extractRecordTimestampMs(record: Record<string, unknown>): number | null {
  const direct = parseTimestampMs(record.timestamp ?? record.created_at)
  if (direct !== null) return direct
  const payload = asObj(record.payload)
  if (payload) {
    const pTs = parseTimestampMs(payload.timestamp)
    if (pTs !== null) return pTs
  }
  const msg = asObj(record.message)
  if (msg) {
    const mTs = parseTimestampMs(msg.timestamp)
    if (mTs !== null) return mTs
  }
  return null
}

function isWithinWindow(
  recordTs: number | null,
  sinceMs: number | null,
  untilMs: number | null
): boolean {
  if (recordTs === null) return true
  if (sinceMs !== null && Number.isFinite(sinceMs) && recordTs < sinceMs) return false
  if (untilMs !== null && Number.isFinite(untilMs) && recordTs > untilMs) return false
  return true
}

function extractShellCommandPaths(
  command: string,
  push: (raw: string | undefined, trimPunctuation?: boolean) => void
): void {
  const gitCRe =
    /\bgit\s+-C\s+(?:"([^"\r\n]{2,320})"|'([^'\r\n]{2,320})'|(\/[^\s"'\\;|&<>()]{2,320}))/g
  let m: RegExpExecArray | null
  while ((m = gitCRe.exec(command)) !== null) {
    push(m[1] ?? m[2] ?? m[3], true)
  }

  const cdRe =
    /\bcd\s+(?:"([^"\r\n]{2,320})"|'([^'\r\n]{2,320})'|(\/[^\s"'\\;|&<>()]{2,320}))/g
  while ((m = cdRe.exec(command)) !== null) {
    push(m[1] ?? m[2] ?? m[3], true)
  }
}

function extractPathsFromStructuredArgs(
  value: unknown,
  push: (raw: string | undefined, trimPunctuation?: boolean) => void,
  depth = 0
): void {
  if (depth > 4 || !value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    const limit = Math.min(value.length, 32)
    for (let i = 0; i < limit; i++) {
      extractPathsFromStructuredArgs(value[i], push, depth + 1)
    }
    return
  }
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    const lowerKey = key.toLowerCase()
    if (PATH_ARG_KEYS.has(lowerKey)) {
      if (typeof val === 'string') {
        push(val, false)
      } else if (Array.isArray(val)) {
        for (const item of val.slice(0, 32)) {
          if (typeof item === 'string') push(item, false)
        }
      }
    } else if (lowerKey === 'paths' && Array.isArray(val)) {
      for (const item of val.slice(0, 32)) {
        if (typeof item === 'string') push(item, false)
      }
    } else if (CMD_ARG_KEYS.has(lowerKey) && typeof val === 'string') {
      extractShellCommandPaths(val, push)
    }
    if (val && typeof val === 'object') {
      extractPathsFromStructuredArgs(val, push, depth + 1)
    }
  }
}

function extractPathsFromTranscriptJsonl(
  text: string,
  windowOpts?: { sinceMs?: number | null; untilMs?: number | null }
): string[] {
  const sinceMs =
    typeof windowOpts?.sinceMs === 'number' && Number.isFinite(windowOpts.sinceMs)
      ? windowOpts.sinceMs
      : null
  const untilMs =
    typeof windowOpts?.untilMs === 'number' && Number.isFinite(windowOpts.untilMs)
      ? windowOpts.untilMs
      : null

  const out: string[] = []
  const seen = new Set<string>()
  const push = (raw: string | undefined, trimPunctuation = false) => {
    if (!raw) return
    const trimmed = raw.trim()
    const cleaned = trimPunctuation ? trimmed.replace(/[.,;:]+$/, '') : trimmed
    const norm = normalizeWorktreePath(cleaned)
    if (!norm || shouldIgnoreCandidatePath(norm) || seen.has(norm)) return
    seen.add(norm)
    out.push(norm)
  }

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line[0] !== '{') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    const o = asObj(parsed)
    if (!o) continue

    const recordTs = extractRecordTimestampMs(o)
    if (!isWithinWindow(recordTs, sinceMs, untilMs)) continue

    const type = typeof o.type === 'string' ? o.type : ''

    // AGY: PLANNER_RESPONSE -> tool_calls[].args (skip USER_INPUT, SYSTEM_MESSAGE, GENERIC, prose)
    if (type === 'PLANNER_RESPONSE') {
      if (Array.isArray(o.tool_calls)) {
        for (const tc of o.tool_calls) {
          const tcObj = asObj(tc)
          if (!tcObj) continue
          const argsObj = parseJsonObject(tcObj.args)
          if (argsObj) extractPathsFromStructuredArgs(argsObj, push, 0)
        }
      }
      continue
    }

    // Codex: session_meta / turn_context -> payload.cwd
    if (type === 'session_meta' || type === 'turn_context') {
      const payload = asObj(o.payload)
      if (payload && typeof payload.cwd === 'string') {
        push(payload.cwd, false)
      }
      continue
    }

    // Codex: response_item -> function_call / custom_tool_call -> payload.arguments
    // Skip message, function_call_output, custom_tool_call_output, reasoning.
    if (type === 'response_item') {
      const payload = asObj(o.payload)
      if (
        payload &&
        (payload.type === 'function_call' || payload.type === 'custom_tool_call')
      ) {
        const argsObj = parseJsonObject(payload.arguments)
        if (argsObj) extractPathsFromStructuredArgs(argsObj, push, 0)
      }
      continue
    }

    // Pi: session header cwd
    if (type === 'session') {
      if (typeof o.cwd === 'string') {
        push(o.cwd, false)
      }
      continue
    }

    // Pi: message (assistant only) -> content[] toolCall/tool_use -> arguments
    // Skip user, toolResult, and non-toolCall content blocks.
    if (type === 'message') {
      const msg = asObj(o.message)
      if (msg && msg.role === 'assistant' && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          const b = asObj(block)
          if (!b || (b.type !== 'toolCall' && b.type !== 'tool_use')) continue
          const argsObj = parseJsonObject(b.arguments ?? b.input)
          if (argsObj) extractPathsFromStructuredArgs(argsObj, push, 0)
        }
      }
      continue
    }
  }

  return out
}

async function probePath(cleanPath: string): Promise<ProbePathResult> {
  if (!cleanPath || !path.isAbsolute(cleanPath)) {
    return { exists: false, isDir: false, dir: null, realPath: null }
  }
  try {
    const lstat = await fs.lstat(cleanPath)
    const stat = lstat.isSymbolicLink() ? await fs.stat(cleanPath) : lstat
    const isDir = stat.isDirectory()
    if (!isDir && !stat.isFile()) {
      return { exists: true, isDir: false, dir: null, realPath: null }
    }
    const realPath = await realpathSafe(cleanPath)
    return {
      exists: true,
      isDir,
      dir: isDir ? cleanPath : path.dirname(cleanPath),
      realPath,
    }
  } catch {
    return { exists: false, isDir: false, dir: null, realPath: null }
  }
}

async function validateGitDir(
  dir: string,
  gitRunner: ShellRunner,
  validationCache: Map<string, Promise<GitRepoFsInfo | null>>
): Promise<GitRepoFsInfo | null> {
  const cacheKey = await realpathSafe(dir)
  let pending = validationCache.get(cacheKey)
  if (!pending) {
    pending = (async () => {
      const res = await gitRunner(
        'git',
        ['-C', dir, 'rev-parse', '--is-inside-work-tree', '--git-common-dir', '--show-toplevel'],
        GIT_TIMEOUT_MS
      )
      if (!res.ok) return null
      const lines = res.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
      if (lines[0] !== 'true' || !lines[1]) return null
      const commonDir = await realpathSafe(path.resolve(dir, lines[1]))
      const root = lines[2]
        ? await realpathSafe(path.resolve(dir, lines[2]))
        : cacheKey
      return { root, commonDir }
    })()
    validationCache.set(cacheKey, pending)
  }
  return await pending
}

async function findValidatedGitRepoFromDir(
  startDir: string | null,
  gitRunner: ShellRunner,
  validationCache: Map<string, Promise<GitRepoFsInfo | null>>
): Promise<GitRepoFsInfo | null> {
  if (!startDir || !path.isAbsolute(startDir)) return null
  let dir = startDir
  for (let depth = 0; depth <= MAX_GIT_UPWARD_DEPTH; depth++) {
    if (!dir || dir === '/') break
    const dotGit = path.join(dir, '.git')
    let hasDotGit = false
    try {
      await fs.lstat(dotGit)
      hasDotGit = true
    } catch {
      hasDotGit = false
    }
    if (hasDotGit) {
      return await validateGitDir(dir, gitRunner, validationCache)
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

export async function countDistinctLocalGitRepos(
  workspacePaths: readonly string[],
  opts?: { maxPaths?: number; gitRunner?: ShellRunner }
): Promise<number> {
  const maxPaths =
    typeof opts?.maxPaths === 'number' && Number.isFinite(opts.maxPaths)
      ? Math.max(0, Math.floor(opts.maxPaths))
      : MAX_BASE_WORKSPACES
  const uniquePaths: string[] = []
  const seen = new Set<string>()
  for (const raw of workspacePaths) {
    if (uniquePaths.length >= maxPaths) break
    const norm = normalizeWorktreePath(raw)
    if (!norm || seen.has(norm)) continue
    seen.add(norm)
    uniquePaths.push(norm)
  }
  if (uniquePaths.length < 2) return 0

  const gitRunner = opts?.gitRunner ?? defaultShellRunner()
  const validationCache = new Map<string, Promise<GitRepoFsInfo | null>>()
  const infos = await Promise.all(
    uniquePaths.map(async (p) => {
      const probed = await probePath(p)
      if (!probed.exists || !probed.dir) return null
      return await findValidatedGitRepoFromDir(probed.dir, gitRunner, validationCache)
    })
  )
  const commonDirs = new Set<string>()
  for (const info of infos) {
    if (info) commonDirs.add(info.commonDir)
  }
  return commonDirs.size
}

export async function discoverExternalRepoPaths(
  input: DiscoverExternalRepoPathsInput
): Promise<string[]> {
  const maxDiscovered =
    typeof input.maxDiscovered === 'number' && Number.isFinite(input.maxDiscovered)
      ? Math.max(0, Math.floor(input.maxDiscovered))
      : DEFAULT_MAX_DISCOVERED
  if (maxDiscovered === 0) return []

  const maxBasePaths =
    typeof input.maxBasePaths === 'number' && Number.isFinite(input.maxBasePaths)
      ? Math.max(0, Math.floor(input.maxBasePaths))
      : MAX_BASE_WORKSPACES

  const sinceMs =
    typeof input.sinceMs === 'number' && Number.isFinite(input.sinceMs) ? input.sinceMs : null
  const untilMs =
    typeof input.untilMs === 'number' && Number.isFinite(input.untilMs) ? input.untilMs : null

  const gitRunner = input.gitRunner ?? defaultShellRunner()
  const validationCache = new Map<string, Promise<GitRepoFsInfo | null>>()

  // Truncate deduplicated baseWorkspacePaths BEFORE any FS probes (R7)
  const normalizedBasePaths: string[] = []
  const baseSeen = new Set<string>()
  for (const raw of input.baseWorkspacePaths ?? []) {
    if (normalizedBasePaths.length >= maxBasePaths) break
    const norm = normalizeWorktreePath(raw)
    if (!norm || baseSeen.has(norm)) continue
    baseSeen.add(norm)
    normalizedBasePaths.push(norm)
  }

  const normalizedExcludePaths: string[] = []
  const excludeSeen = new Set<string>()
  for (const raw of input.excludePaths ?? []) {
    if (normalizedExcludePaths.length >= MAX_EXCLUDE_PATHS) break
    const norm = normalizeWorktreePath(raw)
    if (!norm || excludeSeen.has(norm) || baseSeen.has(norm)) continue
    excludeSeen.add(norm)
    normalizedExcludePaths.push(norm)
  }

  // Build excluded roots and commonDirs from bounded baseWorkspacePaths + excludePaths
  const excludedRoots = new Set<string>()
  const excludedCommonDirs = new Set<string>()
  const baseMatchers: string[] = []
  const existingBaseDirs: string[] = []

  const baseProbeResults = await Promise.all(
    normalizedBasePaths.map(async (p) => {
      excludedRoots.add(p)
      baseMatchers.push(p)
      const probed = await probePath(p)
      if (!probed.exists) return null
      if (probed.realPath) {
        excludedRoots.add(probed.realPath)
        if (probed.realPath !== p) baseMatchers.push(probed.realPath)
      }
      const info = await findValidatedGitRepoFromDir(probed.dir, gitRunner, validationCache)
      if (info) {
        excludedRoots.add(info.root)
        excludedCommonDirs.add(info.commonDir)
        baseMatchers.push(info.root)
      }
      return probed.isDir ? (probed.realPath ?? p) : null
    })
  )
  for (const dir of baseProbeResults) {
    if (dir) existingBaseDirs.push(dir)
  }

  await Promise.all(
    normalizedExcludePaths.map(async (p) => {
      excludedRoots.add(p)
      baseMatchers.push(p)
      const probed = await probePath(p)
      if (!probed.exists) return
      if (probed.realPath) {
        excludedRoots.add(probed.realPath)
        if (probed.realPath !== p) baseMatchers.push(probed.realPath)
      }
      const info = await findValidatedGitRepoFromDir(probed.dir, gitRunner, validationCache)
      if (info) {
        excludedRoots.add(info.root)
        excludedCommonDirs.add(info.commonDir)
        baseMatchers.push(info.root)
      }
    })
  )

  const uniqueBaseMatchers = [...new Set(baseMatchers)]
  const isInsideBase = (p: string): boolean =>
    uniqueBaseMatchers.some((b) => isSameOrInside(p, b))

  // 1. Collect manifest path clues from existing bounded baseWorkspacePaths
  const manifestResults = await Promise.all(
    existingBaseDirs.map(async (baseDir) => {
      const [cargo, pkg, goMod] = await Promise.all([
        extractCargoCandidates(baseDir),
        extractPackageJsonCandidates(baseDir),
        extractGoModCandidates(baseDir),
      ])
      return [...cargo, ...pkg, ...goMod]
    })
  )

  const externalManifestCandidates: string[] = []
  const nestedManifestCandidates: string[] = []
  for (const list of manifestResults) {
    for (const raw of list) {
      const norm = normalizeWorktreePath(raw)
      if (!norm || shouldIgnoreCandidatePath(norm)) continue
      if (isInsideBase(norm)) nestedManifestCandidates.push(norm)
      else externalManifestCandidates.push(norm)
    }
  }

  // 2. Collect session cwds + structured JSONL transcript path clues (bounded & window-filtered)
  const sessionCwdCandidates: string[] = []
  const transcriptCandidates: string[] = []
  const sessionFiles = input.sessionFiles ?? []
  const seenFilePaths = new Set<string>()
  let filesRead = 0
  let filesProbed = 0

  for (const f of sessionFiles) {
    const sStart =
      typeof f.session?.startedAt === 'number' && Number.isFinite(f.session.startedAt)
        ? f.session.startedAt
        : null
    const sEnd =
      typeof f.session?.endedAt === 'number' && Number.isFinite(f.session.endedAt)
        ? f.session.endedAt
        : null
    const outsideWindow =
      (sinceMs !== null && sEnd !== null && sEnd < sinceMs) ||
      (untilMs !== null && sStart !== null && sStart > untilMs)
    if (outsideWindow) continue
    const cwd = normalizeWorktreePath(f.session?.cwd)
    if (cwd && !shouldIgnoreCandidatePath(cwd) && !isInsideBase(cwd)) {
      sessionCwdCandidates.push(cwd)
    }
  }

  for (const f of sessionFiles) {
    if (filesRead >= MAX_SESSION_FILES || filesProbed >= MAX_SESSION_FILE_PROBES) break
    const fp = typeof f.filePath === 'string' ? f.filePath.trim() : ''
    if (!fp || seenFilePaths.has(fp)) continue
    seenFilePaths.add(fp)
    filesProbed++
    const text = await readFileBounded(fp, MAX_SESSION_BYTES, true)
    if (text === null) continue
    filesRead++
    for (const cand of extractPathsFromTranscriptJsonl(text, { sinceMs, untilMs })) {
      if (!isInsideBase(cand)) {
        transcriptCandidates.push(cand)
      }
    }
  }

  // Prioritize external manifest clues -> session cwds -> transcript paths -> nested manifest clues
  const orderedCandidates: string[] = []
  const seenCandidates = new Set<string>()
  const pushCandidate = (cand: string) => {
    if (orderedCandidates.length >= MAX_CANDIDATE_PATHS) return
    const norm = normalizeWorktreePath(cand)
    if (!norm || seenCandidates.has(norm) || shouldIgnoreCandidatePath(norm)) return
    seenCandidates.add(norm)
    orderedCandidates.push(norm)
  }

  for (const c of externalManifestCandidates) pushCandidate(c)
  for (const c of sessionCwdCandidates) pushCandidate(c)
  for (const c of transcriptCandidates) pushCandidate(c)
  for (const c of nestedManifestCandidates) pushCandidate(c)

  if (orderedCandidates.length === 0) return []

  // 3. Bounded local FS + read-only git validation (0 git spawns for non-git paths; invalid .git skipped)
  const discovered: string[] = []
  const seenExternalCommonDirs = new Set<string>()

  for (const cand of orderedCandidates) {
    if (discovered.length >= maxDiscovered) break
    const probed = await probePath(cand)
    if (!probed.exists || !probed.dir) continue
    const info = await findValidatedGitRepoFromDir(probed.dir, gitRunner, validationCache)
    if (!info) continue
    if (excludedCommonDirs.has(info.commonDir) || excludedRoots.has(info.root)) continue
    if (seenExternalCommonDirs.has(info.commonDir)) continue
    seenExternalCommonDirs.add(info.commonDir)
    discovered.push(info.root)
  }

  return discovered
}
