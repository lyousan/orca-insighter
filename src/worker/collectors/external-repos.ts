/**
 * Bounded, strictly read-only, local external Git repository discovery.
 * Extracts candidate paths from workspace manifests (Cargo.toml, package.json, go.mod)
 * and bounded session transcripts, then verifies Git roots using pure filesystem checks
 * (never spawning git for non-git paths, never recursively scanning disks, fail-open).
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeWorktreePath } from '../../domain/metrics'
import type { ParsedSessionFile } from '../../domain/model'

const DEFAULT_MAX_DISCOVERED = 4
const MAX_BASE_WORKSPACES = 6
const MAX_MANIFEST_BYTES = 256 * 1024
const MAX_CARGO_WORKSPACE_MEMBERS = 12
const MAX_SESSION_FILES = 6
const MAX_SESSION_FILE_PROBES = 64
const MAX_SESSION_BYTES = 512 * 1024
const MAX_CANDIDATE_PATHS = 64
const MAX_GIT_UPWARD_DEPTH = 4
const MAX_GIT_FILE_BYTES = 4096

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
  excludePaths?: readonly string[]
}

interface GitRepoFsInfo {
  root: string
  commonDir: string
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
    return `${headBuf.subarray(0, headRes.bytesRead).toString('utf8')}\n${tailBuf.subarray(0, tailRes.bytesRead).toString('utf8')}`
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

function extractPathsFromTranscriptText(text: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (raw: string | undefined) => {
    if (!raw) return
    const cleaned = raw.trim().replace(/[.,;:]+$/, '')
    const norm = normalizeWorktreePath(cleaned)
    if (!norm || shouldIgnoreCandidatePath(norm) || seen.has(norm)) return
    seen.add(norm)
    out.push(norm)
  }

  // 1. JSON / escaped-JSON tool argument fields
  const fieldRe =
    /\\?"(?:cwd|workdir|working_directory|worktree|repo_path|repoPath|directory|dir|path|file_path|filePath|target_file|TargetFile|AbsolutePath|SearchPath|DirectoryPath)\\?"\s*:\s*\\?"(\/[^"\\\r\n]{2,320})/g
  let m: RegExpExecArray | null
  while ((m = fieldRe.exec(text)) !== null) {
    push(m[1])
  }

  // 2. `git -C <path>` invocations
  const gitCRe =
    /\bgit\s+-C\s+(?:\\?"(\/[^"\\\r\n]{2,320})\\?"|'(\/[^'\r\n]{2,320})'|(\/[^\s"'\\;|&<>()]{2,320}))/g
  while ((m = gitCRe.exec(text)) !== null) {
    push(m[1] ?? m[2] ?? m[3])
  }

  // 3. `cd <abs_path>` commands in shell invocations
  const cdRe =
    /\bcd\s+(?:\\?"(\/[^"\\\r\n]{2,320})\\?"|'(\/[^'\r\n]{2,320})'|(\/[^\s"'\\;|&<>()]{2,320}))/g
  while ((m = cdRe.exec(text)) !== null) {
    push(m[1] ?? m[2] ?? m[3])
  }

  return out
}

async function resolveGitCommonDirByFs(repoRoot: string, dotGitPath: string): Promise<string> {
  try {
    const lstat = await fs.lstat(dotGitPath)
    const stat = lstat.isSymbolicLink() ? await fs.stat(dotGitPath) : lstat
    if (stat.isDirectory()) {
      return await realpathSafe(dotGitPath)
    }
    if (stat.isFile()) {
      const content = await readFileBounded(dotGitPath, MAX_GIT_FILE_BYTES)
      const m = content?.match(/^\s*gitdir:\s*(.+)$/m)
      if (m && m[1]) {
        const gitDir = path.resolve(repoRoot, m[1].trim())
        const commonDirContent = await readFileBounded(
          path.join(gitDir, 'commondir'),
          MAX_GIT_FILE_BYTES
        )
        if (commonDirContent && commonDirContent.trim()) {
          return await realpathSafe(path.resolve(gitDir, commonDirContent.trim()))
        }
        return await realpathSafe(gitDir)
      }
    }
  } catch {
    // fail-open to normalized dotGitPath
  }
  return await realpathSafe(dotGitPath)
}

async function findGitRepoByFs(candidatePath: string): Promise<GitRepoFsInfo | null> {
  const clean = normalizeWorktreePath(candidatePath)
  if (!clean || !path.isAbsolute(clean)) return null
  let dir: string
  try {
    const lstat = await fs.lstat(clean)
    const stat = lstat.isSymbolicLink() ? await fs.stat(clean) : lstat
    if (stat.isDirectory()) {
      dir = clean
    } else if (stat.isFile()) {
      dir = path.dirname(clean)
    } else {
      return null
    }
  } catch {
    return null
  }

  for (let depth = 0; depth <= MAX_GIT_UPWARD_DEPTH; depth++) {
    if (!dir || dir === '/') break
    const dotGit = path.join(dir, '.git')
    try {
      await fs.lstat(dotGit)
      const root = await realpathSafe(dir)
      const commonDir = await resolveGitCommonDirByFs(root, dotGit)
      return { root, commonDir }
    } catch {
      // not a git root at this level
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

export async function discoverExternalRepoPaths(
  input: DiscoverExternalRepoPathsInput
): Promise<string[]> {
  const maxDiscovered =
    typeof input.maxDiscovered === 'number' && Number.isFinite(input.maxDiscovered)
      ? Math.max(0, Math.floor(input.maxDiscovered))
      : DEFAULT_MAX_DISCOVERED
  if (maxDiscovered === 0) return []

  const normalizedBasePaths: string[] = []
  const baseSeen = new Set<string>()
  for (const raw of input.baseWorkspacePaths ?? []) {
    const norm = normalizeWorktreePath(raw)
    if (!norm || baseSeen.has(norm)) continue
    baseSeen.add(norm)
    normalizedBasePaths.push(norm)
  }

  const normalizedExcludePaths: string[] = []
  for (const raw of input.excludePaths ?? []) {
    const norm = normalizeWorktreePath(raw)
    if (norm) normalizedExcludePaths.push(norm)
  }

  // Build excluded roots and commonDirs from baseWorkspacePaths + excludePaths
  const excludedRoots = new Set<string>()
  const excludedCommonDirs = new Set<string>()
  const baseMatchers: string[] = []

  const allExcludedInputs = [...normalizedBasePaths, ...normalizedExcludePaths]
  await Promise.all(
    allExcludedInputs.map(async (p) => {
      excludedRoots.add(p)
      baseMatchers.push(p)
      const real = await realpathSafe(p)
      excludedRoots.add(real)
      if (real !== p) baseMatchers.push(real)
      const info = await findGitRepoByFs(p)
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

  // 1. Collect manifest path clues from up to first 6 baseWorkspacePaths
  const manifestTargets = normalizedBasePaths.slice(0, MAX_BASE_WORKSPACES)
  const manifestResults = await Promise.all(
    manifestTargets.map(async (baseDir) => {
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

  // 2. Collect session cwds + bounded transcript path clues
  const sessionCwdCandidates: string[] = []
  const transcriptCandidates: string[] = []
  const sessionFiles = input.sessionFiles ?? []
  const seenFilePaths = new Set<string>()
  let filesRead = 0
  let filesProbed = 0

  for (const f of sessionFiles) {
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
    for (const cand of extractPathsFromTranscriptText(text)) {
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

  // 3. Fast local filesystem Git validation (strictly bounded, zero git spawns)
  const discovered: string[] = []
  const seenExternalCommonDirs = new Set<string>()

  for (const cand of orderedCandidates) {
    if (discovered.length >= maxDiscovered) break
    const info = await findGitRepoByFs(cand)
    if (!info) continue
    if (excludedCommonDirs.has(info.commonDir) || excludedRoots.has(info.root)) continue
    if (seenExternalCommonDirs.has(info.commonDir)) continue
    seenExternalCommonDirs.add(info.commonDir)
    discovered.push(info.root)
  }

  return discovered
}
