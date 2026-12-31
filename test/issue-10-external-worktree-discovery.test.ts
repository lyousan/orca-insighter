import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runCli } from '../src/cli/cli'
import { InsighterService } from '../src/cli/runtime'
import { buildRunGraph } from '../src/domain/join'
import type { ParsedSessionFile, RequestRecord } from '../src/domain/model'
import { createMcpDispatcher } from '../src/mcp/server'
import {
  countDistinctLocalGitRepos,
  discoverExternalRepoPaths,
} from '../src/worker/collectors/external-repos'
import { OrcaCliCollector, type RunSnapshot } from '../src/worker/collectors/orca-cli'
import {
  buildChangeBreakdown,
  buildChangeTree,
  buildReadOnlyGitEnv,
  parseGitWorktreeListPorcelain,
  READ_ONLY_GIT_ENV_OVERRIDES,
  type ShellRunner,
  WorktreeSpaceCollector,
} from '../src/worker/collectors/worktree-space'
import {
  executeRetroQuery,
  resolveBoundedWorkspacePaths,
} from '../src/worker/retro-runner'
import { RuntimeTracker } from '../src/worker/store/runtime-tracker'

function git(cwd: string, args: string[], env?: Record<string, string>): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      ...env,
    },
  }).trim()
}

function initGitRepo(dir: string, files: Record<string, string>, commitIso?: string): void {
  fs.mkdirSync(dir, { recursive: true })
  git(dir, ['init', '-b', 'main'])
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
  }
  git(dir, ['add', '.'])
  const env = commitIso
    ? { GIT_AUTHOR_DATE: commitIso, GIT_COMMITTER_DATE: commitIso }
    : undefined
  git(dir, ['commit', '-m', 'initial commit'], env)
}

function commitFiles(
  dir: string,
  files: Record<string, string>,
  message: string,
  commitIso?: string
): string {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
  }
  git(dir, ['add', '.'])
  const env = commitIso
    ? { GIT_AUTHOR_DATE: commitIso, GIT_COMMITTER_DATE: commitIso }
    : undefined
  git(dir, ['commit', '-m', message], env)
  return git(dir, ['rev-parse', 'HEAD'])
}

function makeSessionFile(
  sessionId: string,
  cwd: string,
  filePath: string,
  startMs: number,
  endMs: number
): ParsedSessionFile {
  const req: RequestRecord = {
    requestId: `req_${sessionId}_1`,
    provider: 'codex',
    sessionId,
    timestamp: startMs + 5_000,
    model: 'gpt-5',
    inputTokens: 80_000,
    outputTokens: 10_000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    durationMs: 2_000,
    durationKind: 'reported',
    contextUsed: 80_000,
    summary: 'external fork task',
  }
  return {
    filePath,
    provider: 'codex',
    mtimeMs: endMs,
    size: 2048,
    offset: 2048,
    session: {
      provider: 'codex',
      sessionId,
      parentSessionId: null,
      orcaSessionId: null,
      title: `Session ${sessionId}`,
      cwd,
      branch: 'main',
      models: ['gpt-5'],
      contextWindow: 200_000,
      peakContextUsed: 80_000,
      transcriptBytes: 2048,
      artifactsBytes: 0,
      startedAt: startMs,
      endedAt: endMs,
      agentRole: null,
    },
    requests: [req],
    parseErrors: 0,
  }
}

test('P01: discovers external forks via Cargo.toml, package.json, go.mod and transcript paths with fail-open and bounds', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-issue10-p01-')))
  try {
    const nowMs = Date.now()
    const oldIso = new Date(nowMs - 3_600_000).toISOString()
    const winStartMs = nowMs - 120_000
    const commitIso = new Date(nowMs - 60_000).toISOString()
    const winEndMs = nowMs - 10_000

    const mainRepo = path.join(tmp, 'main-app')
    const cargoFork = path.join(tmp, 'cargo-fork')
    const memberFork = path.join(tmp, 'member-fork')
    const transcriptFork = path.join(tmp, 'transcript-fork')
    const nonGitDir = path.join(tmp, 'plain-dir')
    fs.mkdirSync(nonGitDir, { recursive: true })
    fs.writeFileSync(path.join(nonGitDir, 'notes.txt'), 'not a repo\n', 'utf8')

    // Init external forks with baseline commits before window, then commits inside window
    initGitRepo(cargoFork, { 'Cargo.toml': '[package]\nname = "cargo-fork"\nversion = "0.1.0"\n', 'src/lib.rs': 'pub fn a() {}\n' }, oldIso)
    commitFiles(
      cargoFork,
      { 'src/lib.rs': 'pub fn a() {}\npub fn b() -> i32 { 42 }\npub fn c() -> i32 { 99 }\n' },
      'feat: cargo fork changes',
      commitIso
    )

    initGitRepo(memberFork, { 'Cargo.toml': '[package]\nname = "member-fork"\nversion = "0.1.0"\n', 'src/lib.rs': 'pub fn m() {}\n' }, oldIso)
    commitFiles(
      memberFork,
      { 'src/lib.rs': 'pub fn m() {}\npub fn m2() -> bool { true }\n' },
      'feat: member fork change',
      commitIso
    )

    initGitRepo(transcriptFork, { 'src/index.ts': 'export const x = 1\n' }, oldIso)
    commitFiles(
      transcriptFork,
      { 'src/index.ts': 'export const x = 1\nexport const y = 2\nexport const z = 3\n' },
      'feat: transcript fork change',
      commitIso
    )

    // Init main repo referencing cargoFork via [patch] and memberFork via workspace member Cargo.toml
    initGitRepo(
      mainRepo,
      {
        'Cargo.toml': [
          '[workspace]',
          'members = ["crates/app", "crates/*"]',
          '',
          '[patch.crates-io]',
          'cargo-fork = { path = "../cargo-fork" }',
          '# commented-out = { path = "../missing-commented" }',
          'non-git = { path = "../plain-dir" }',
          'missing = { path = "../does-not-exist" }',
        ].join('\n'),
        'crates/app/Cargo.toml': [
          '[package]',
          'name = "app"',
          'version = "0.1.0"',
          '[dependencies]',
          'member-fork = { path = "../../../member-fork" }',
        ].join('\n'),
        'crates/app/src/main.rs': 'fn main() {}\n',
      },
      oldIso
    )

    // Also create a linked worktree of mainRepo — must NOT be discovered as an external repo
    const mainLinkedWt = path.join(tmp, 'main-linked-wt')
    git(mainRepo, ['worktree', 'add', '-b', 'feat/same-repo', mainLinkedWt])

    // Session transcript referencing transcriptFork, mainLinkedWt, non-git dir, system & build dirs
    const codexDir = path.join(tmp, 'codex')
    fs.mkdirSync(codexDir, { recursive: true })
    const transcriptFile = path.join(codexDir, 'sess_p01.jsonl')
    const startIso = new Date(winStartMs).toISOString()
    const endIso = new Date(winEndMs).toISOString()
    const logLines = [
      JSON.stringify({ timestamp: startIso, type: 'session_meta', payload: { id: 'sess_p01', cwd: mainRepo } }),
      JSON.stringify({
        timestamp: startIso,
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'exec_command',
          arguments: JSON.stringify({
            cmd: `git -C "${transcriptFork}" status && ls /usr/bin "${nonGitDir}" "${tmp}/nope"`,
            workdir: path.join(transcriptFork, 'src'),
            path: path.join(mainLinkedWt, 'crates/app/src/main.rs'),
            ignoredBuild: path.join(transcriptFork, 'node_modules/pkg/index.js'),
          }),
        },
      }),
      JSON.stringify({
        timestamp: endIso,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 200_000,
            total_token_usage: { input_tokens: 80_000, cached_input_tokens: 0, output_tokens: 10_000, reasoning_output_tokens: 0, total_tokens: 90_000 },
            last_token_usage: { input_tokens: 80_000, cached_input_tokens: 0, output_tokens: 10_000, reasoning_output_tokens: 0, total_tokens: 90_000 },
          },
        },
      }),
    ]
    fs.writeFileSync(transcriptFile, logLines.join('\n') + '\n', 'utf8')

    const sessFile = makeSessionFile('sess_p01', mainRepo, transcriptFile, winStartMs, winEndMs)

    // Direct discovery check
    const discovered = await discoverExternalRepoPaths({
      baseWorkspacePaths: [mainRepo],
      sessionFiles: [sessFile],
    })
    assert.deepEqual(discovered, [cargoFork, memberFork, transcriptFork])

    // Check maxDiscovered cap
    const capped = await discoverExternalRepoPaths({
      baseWorkspacePaths: [mainRepo],
      sessionFiles: [sessFile],
      maxDiscovered: 2,
    })
    assert.deepEqual(capped, [cargoFork, memberFork])
    assert.deepEqual(
      await discoverExternalRepoPaths({
        baseWorkspacePaths: [mainRepo],
        sessionFiles: [sessFile],
        maxDiscovered: 0,
      }),
      []
    )

    // Check executeRetroQuery without extraRepoPaths
    const trackerSnap = new RuntimeTracker().snapshot()
    const snap: RunSnapshot = {
      run: { id: 'run_p01', objective: 'Auto discover external forks', created_at: winStartMs, updated_at: winEndMs },
      tasks: [
        { id: 't_p01', run_id: 'run_p01', task_title: 'Patch forks', status: 'completed', created_at: winStartMs, completed_at: winEndMs },
      ],
      workers: [
        {
          dispatchId: 'ctx_p01',
          taskId: 't_p01',
          runId: 'run_p01',
          projection: { workspace: { id: `p::${mainRepo}` }, provider: { id: 'codex' } },
        },
      ],
      dispatchesByTask: new Map([
        [
          't_p01',
          {
            id: 'ctx_p01',
            task_id: 't_p01',
            run_id: 'run_p01',
            assignee_orca_session_id: 'sess_p01',
            dispatched_at: winStartMs,
            completed_at: winEndMs,
          },
        ],
      ]),
      workerDetailsByDispatch: new Map(),
      gates: [],
      warnings: [],
    }
    const graph = buildRunGraph(snap, [sessFile], trackerSnap, 'all', winEndMs + 5_000)
    const collector = new WorktreeSpaceCollector()

    const retro = await executeRetroQuery(
      { subjectType: 'run', runId: 'run_p01', locale: 'en', force: true },
      {
        allFiles: [sessFile],
        pricing: {},
        sessionLinks: new Map(),
        trackerSnapshot: trackerSnap,
        worktreeSpace: collector,
        defaultWorkspacePath: mainRepo,
        defaultHistoryDays: 14,
        indexedDays: 14,
        defaultLocale: 'en',
        getRunGraph: async () => graph,
        resolveScopeMeta: () => ({
          scope: 'workspace',
          selectedProjectId: null,
          selectedWorkspacePath: mainRepo,
          childWorktrees: [],
          projectRootPaths: [],
          excludeRootPaths: [],
        }),
        sampleContexts: async () => [],
        shortWorkspaceLabel: (p) => path.basename(p),
      }
    )

    assert.equal(retro.codeOutput.commitsCount, 3)
    assert.equal(retro.codeOutput.filesChanged, 3)
    assert.equal(retro.codeOutput.insertions, 5) // +2 cargoFork, +1 memberFork, +2 transcriptFork
    assert.equal(retro.codeOutput.attribution, 'worktree_window')
    assert.deepEqual(retro.subject.workspacePaths, [mainRepo, cargoFork, memberFork, transcriptFork])

    // Check InsighterService.getRunDetail without extraRepoPaths discovers external forks and attaches codeOutput
    const mockCli = new OrcaCliCollector(async (args) => {
      if (args[1] === 'run-show') {
        return { ok: true, result: { run: { id: 'run_p01', objective: 'Auto discover', created_at: startIso, updated_at: endIso } } }
      }
      if (args[1] === 'task-list') {
        return { ok: true, result: { tasks: [{ id: 't_p01', run_id: 'run_p01', task_title: 'Patch forks', status: 'completed', created_at: startIso, completed_at: endIso }] } }
      }
      if (args[1] === 'worker-list') {
        return {
          ok: true,
          result: {
            workers: [{ dispatchId: 'ctx_p01', taskId: 't_p01', runId: 'run_p01', projection: { workspace: { id: `p::${mainRepo}` }, provider: { id: 'codex' } } }],
            page: { hasMore: false, nextCursor: null },
          },
        }
      }
      if (args[1] === 'dispatch-show') {
        return { ok: true, result: { dispatch: { id: 'ctx_p01', task_id: 't_p01', run_id: 'run_p01', assignee_orca_session_id: 'sess_p01', dispatched_at: startIso, completed_at: endIso } } }
      }
      if (args[1] === 'gate-list') return { ok: true, result: { gates: [] } }
      return { ok: true, result: {} }
    })

    const svc = new InsighterService({
      roots: { codexDir, piDir: path.join(tmp, 'pi'), agyOrcaDir: path.join(tmp, 'agy'), agyGeminiDir: path.join(tmp, 'gem') },
      cli: mockCli,
      worktreeSpace: new WorktreeSpaceCollector(),
      defaultWorkspacePath: mainRepo,
      globalDataDir: null,
    })

    const detail = await svc.getRunDetail({ runId: 'run_p01', force: true })
    assert.ok(detail.codeOutput, 'Expected auto-discovered codeOutput on getRunDetail')
    assert.equal(detail.codeOutput.commitsCount, 3)
    assert.equal(detail.codeOutput.filesChanged, 3)
    assert.equal(detail.codeOutput.insertions, 5)
    assert.equal(detail.codeOutput.attribution, 'worktree_window')

    // Also test package.json file: and go.mod replace discovery + fail-open on missing/non-git
    const polyMain = path.join(tmp, 'poly-main')
    const npmFork = path.join(tmp, 'npm-fork')
    const goFork = path.join(tmp, 'go-fork')
    initGitRepo(npmFork, { 'package.json': '{"name":"npm-fork"}\n' }, oldIso)
    initGitRepo(goFork, { 'go.mod': 'module example.com/gofork\n' }, oldIso)
    initGitRepo(
      polyMain,
      {
        'package.json': JSON.stringify({
          name: 'poly-main',
          dependencies: { 'npm-fork': 'file:../npm-fork', missing: 'file:../missing-pkg' },
        }),
        'go.mod': [
          'module example.com/polymain',
          'replace (',
          '  example.com/gofork => ../go-fork',
          '  example.com/remote => example.com/other v1.2.3',
          ')',
        ].join('\n'),
      },
      oldIso
    )
    const polyDiscovered = await discoverExternalRepoPaths({
      baseWorkspacePaths: [polyMain, nonGitDir, path.join(tmp, 'nonexistent')],
      sessionFiles: [makeSessionFile('sess_missing', nonGitDir, path.join(tmp, 'missing.jsonl'), winStartMs, winEndMs)],
    })
    assert.deepEqual(polyDiscovered, [npmFork, goFork])
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('P02: WorktreeSpaceCollector.measureWindowChanges expands active linked worktrees and deduplicates commits and files', async () => {
  // Unit check for porcelain parser skipping bare & prunable worktrees
  const parsed = parseGitWorktreeListPorcelain(
    [
      'worktree /repo/bare.git/',
      'bare',
      '',
      'worktree /repo/main/',
      'HEAD 111111',
      'branch refs/heads/main',
      '',
      'worktree /repo/wt-active',
      'HEAD 222222',
      'branch refs/heads/feat',
      '',
      'worktree /repo/wt-gone',
      'HEAD 333333',
      'prunable gitdir file points to non-existent location',
      '',
    ].join('\n')
  )
  assert.deepEqual(parsed, ['/repo/main', '/repo/wt-active'])

  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-issue10-p02-')))
  try {
    const nowMs = Date.now()
    const oldIso = new Date(nowMs - 3_600_000).toISOString()
    const winStartMs = nowMs - 180_000
    const sharedCommitIso = new Date(nowMs - 120_000).toISOString()
    const wtCommitIso = new Date(nowMs - 60_000).toISOString()
    const winEndMs = nowMs - 10_000

    const mainRepo = path.join(tmp, 'repo-main')
    const linkedWt = path.join(tmp, 'repo-linked-wt')

    initGitRepo(
      mainRepo,
      {
        'src/shared.ts': 'export const base = 1\n',
        'src/keep.ts': 'export const keep = true\n',
      },
      oldIso
    )
    // Shared commit inside the window reachable from both mainRepo and linkedWt
    commitFiles(
      mainRepo,
      { 'src/shared.ts': 'export const base = 1\nexport const sharedLine = 2\n' },
      'feat: shared window commit',
      sharedCommitIso
    )

    // Create linked worktree; mainRepo stays on main while new commit + uncommitted edits happen in linkedWt
    git(mainRepo, ['worktree', 'add', '-b', 'feat/linked', linkedWt])

    commitFiles(
      linkedWt,
      {
        'src/shared.ts': 'export const base = 1\nexport const sharedLine = 2\nexport const wtLine = 3\n',
        'src/feature.ts': 'export function run() {\n  return 42\n}\n',
      },
      'feat: worktree-only commit',
      wtCommitIso
    )

    // Uncommitted tracked edit + untracked file inside linkedWt
    fs.writeFileSync(
      path.join(linkedWt, 'src/keep.ts'),
      'export const keep = true\nexport const wip = 1\nexport const wip2 = 2\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(linkedWt, 'src/untracked.ts'),
      'export const u1 = 1\nexport const u2 = 2\n',
      'utf8'
    )

    const collector = new WorktreeSpaceCollector()

    // Passing ONLY [mainRepo] automatically discovers linkedWt and captures its commits + uncommitted changes
    const fromMainOnly = await collector.measureWindowChanges([mainRepo], {
      sinceMs: winStartMs,
      untilMs: winEndMs,
      includeUncommitted: true,
      attributionHint: 'worktree_window',
      force: true,
    })

    assert.equal(fromMainOnly.workspacesChecked, 2)
    assert.equal(fromMainOnly.commitsCount, 2) // sharedCommit + wtCommit
    assert.equal(fromMainOnly.deduplicatedCommits, 1) // sharedCommit deduplicated across mainRepo & linkedWt
    assert.equal(fromMainOnly.includesUncommitted, true)
    assert.equal(fromMainOnly.untrackedFiles, 1)
    // Files: src/shared.ts (touched in both commits, counted once), src/feature.ts, src/keep.ts, src/untracked.ts => 4
    assert.equal(fromMainOnly.filesChanged, 4)
    // Insertions: shared(+1) + wtCommit(shared +1, feature +3) + uncommitted(keep +2) + untracked(+2) = 9
    assert.equal(fromMainOnly.insertions, 9)
    assert.equal(fromMainOnly.deletions, 0)

    // Passing BOTH [mainRepo, linkedWt] produces identical zero-double-count metrics
    const fromBoth = await collector.measureWindowChanges([mainRepo, linkedWt], {
      sinceMs: winStartMs,
      untilMs: winEndMs,
      includeUncommitted: true,
      attributionHint: 'worktree_window',
      force: true,
    })

    assert.equal(fromBoth.workspacesChecked, 2)
    assert.equal(fromBoth.commitsCount, fromMainOnly.commitsCount)
    assert.equal(fromBoth.deduplicatedCommits, fromMainOnly.deduplicatedCommits)
    assert.equal(fromBoth.filesChanged, fromMainOnly.filesChanged)
    assert.equal(fromBoth.insertions, fromMainOnly.insertions)
    assert.equal(fromBoth.deletions, fromMainOnly.deletions)
    assert.equal(fromBoth.untrackedFiles, fromMainOnly.untrackedFiles)

    // removePath and clearHistory clear worktree list cache safely
    assert.equal(collector.removePath(mainRepo), true)
    collector.clearHistory()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('P03: explicit extraRepoPaths keeps priority, deduplicates with auto-discovered repos, and preserves MCP compatibility', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-issue10-p03-')))
  try {
    const nowMs = Date.now()
    const oldIso = new Date(nowMs - 3_600_000).toISOString()
    const winStartMs = nowMs - 120_000
    const commitIso = new Date(nowMs - 60_000).toISOString()
    const winEndMs = nowMs - 10_000
    const startIso = new Date(winStartMs).toISOString()
    const endIso = new Date(winEndMs).toISOString()

    const mainRepo = path.join(tmp, 'main')
    const forkA = path.join(tmp, 'fork-a')
    const forkB = path.join(tmp, 'fork-b')
    const explicitOnlyFork = path.join(tmp, 'explicit-only-fork')

    initGitRepo(forkA, { 'Cargo.toml': '[package]\nname="a"\nversion="0.1.0"\n', 'src/a.rs': 'fn a() {}\n' }, oldIso)
    commitFiles(forkA, { 'src/a.rs': 'fn a() {}\nfn a2() {}\n' }, 'feat: a2', commitIso)

    initGitRepo(forkB, { 'Cargo.toml': '[package]\nname="b"\nversion="0.1.0"\n', 'src/b.rs': 'fn b() {}\n' }, oldIso)
    commitFiles(forkB, { 'src/b.rs': 'fn b() {}\nfn b2() {}\nfn b3() {}\n' }, 'feat: b2', commitIso)

    initGitRepo(explicitOnlyFork, { 'src/e.ts': 'export const e = 1\n' }, oldIso)
    commitFiles(explicitOnlyFork, { 'src/e.ts': 'export const e = 1\nexport const e2 = 2\n' }, 'feat: e2', commitIso)

    initGitRepo(
      mainRepo,
      {
        'Cargo.toml': [
          '[package]',
          'name = "main"',
          'version = "0.1.0"',
          '[patch.crates-io]',
          'a = { path = "../fork-a" }',
          'b = { path = "../fork-b" }',
        ].join('\n'),
      },
      oldIso
    )

    const codexDir = path.join(tmp, 'codex')
    fs.mkdirSync(codexDir, { recursive: true })
    const logLines = [
      JSON.stringify({ timestamp: startIso, type: 'session_meta', payload: { id: 'sess_p03', cwd: mainRepo } }),
      JSON.stringify({
        timestamp: endIso,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 200_000,
            total_token_usage: { input_tokens: 50_000, cached_input_tokens: 0, output_tokens: 5_000, reasoning_output_tokens: 0, total_tokens: 55_000 },
            last_token_usage: { input_tokens: 50_000, cached_input_tokens: 0, output_tokens: 5_000, reasoning_output_tokens: 0, total_tokens: 55_000 },
          },
        },
      }),
    ]
    fs.writeFileSync(path.join(codexDir, 'sess_p03.jsonl'), logLines.join('\n') + '\n', 'utf8')

    const mockCli = new OrcaCliCollector(async (args) => {
      if (args[1] === 'run-show') {
        return { ok: true, result: { run: { id: 'run_p03', objective: 'P03 compat', created_at: startIso, updated_at: endIso } } }
      }
      if (args[1] === 'task-list') {
        return { ok: true, result: { tasks: [{ id: 't_p03', run_id: 'run_p03', task_title: 'Task', status: 'completed', created_at: startIso, completed_at: endIso }] } }
      }
      if (args[1] === 'worker-list') {
        return {
          ok: true,
          result: {
            workers: [{ dispatchId: 'ctx_p03', taskId: 't_p03', runId: 'run_p03', projection: { workspace: { id: `p::${mainRepo}` }, provider: { id: 'codex' } } }],
            page: { hasMore: false, nextCursor: null },
          },
        }
      }
      if (args[1] === 'dispatch-show') {
        return { ok: true, result: { dispatch: { id: 'ctx_p03', task_id: 't_p03', run_id: 'run_p03', assignee_orca_session_id: 'sess_p03', dispatched_at: startIso, completed_at: endIso } } }
      }
      if (args[1] === 'gate-list') return { ok: true, result: { gates: [] } }
      return { ok: true, result: {} }
    })

    const svc = new InsighterService({
      roots: { codexDir, piDir: path.join(tmp, 'pi'), agyOrcaDir: path.join(tmp, 'agy'), agyGeminiDir: path.join(tmp, 'gem') },
      cli: mockCli,
      worktreeSpace: new WorktreeSpaceCollector(),
      defaultWorkspacePath: mainRepo,
      globalDataDir: null,
    })

    const mcp = createMcpDispatcher(svc)
    const callTool = async (name: string, args: Record<string, unknown>) => {
      const resp = await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      })
      const r = resp?.result as { content?: Array<{ text?: string }>; isError?: boolean }
      assert.ok(r && r.isError === false, `Expected success for ${name}: ${r?.content?.[0]?.text ?? ''}`)
      return JSON.parse(r.content![0].text!)
    }

    // Pass explicit [explicitOnlyFork, forkB/] — explicit order comes before auto-discovered forkA, forkB not duplicated
    const retroRes = await callTool('insight_retro', {
      subjectType: 'run',
      runId: 'run_p03',
      extraRepoPaths: [explicitOnlyFork, `${forkB}/`],
      locale: 'en',
      force: true,
    })
    assert.deepEqual(retroRes.subject.workspacePaths, [mainRepo, explicitOnlyFork, forkB, forkA])
    assert.equal(retroRes.codeOutput.commitsCount, 3)
    assert.equal(retroRes.codeOutput.filesChanged, 3)
    assert.equal(retroRes.codeOutput.insertions, 4) // +1 explicitOnlyFork, +2 forkB, +1 forkA

    // MCP insight_run with explicit extraRepoPaths merges with auto-discovered forkA without double counting
    const runRes = await callTool('insight_run', {
      runId: 'run_p03',
      extraRepoPaths: [explicitOnlyFork, forkB],
      force: true,
    })
    assert.ok(runRes.codeOutput)
    assert.equal(runRes.codeOutput.commitsCount, 3)
    assert.equal(runRes.codeOutput.filesChanged, 3)
    assert.equal(runRes.codeOutput.insertions, 4)

    // CLI --extra-repo and --extra-repos remain fully compatible and deduplicate with auto-discovery
    const cliRun = await runCli(
      ['run', 'run_p03', '--extra-repo', explicitOnlyFork, '--extra-repos', forkB, '--json', '--force'],
      { service: svc }
    )
    assert.equal(cliRun.exitCode, 0)
    const cliRunJson = JSON.parse(cliRun.stdout)
    assert.equal(cliRunJson.codeOutput.commitsCount, 3)
    assert.equal(cliRunJson.codeOutput.filesChanged, 3)
    assert.equal(cliRunJson.codeOutput.insertions, 4)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('R1: commit deduplication is scoped by commonDir (independent clones keep commits, linked worktrees deduplicate)', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-issue10-r1-')))
  try {
    const nowMs = Date.now()
    const oldIso = new Date(nowMs - 3_600_000).toISOString()
    const winStartMs = nowMs - 120_000
    const commitIso = new Date(nowMs - 60_000).toISOString()
    const winEndMs = nowMs - 10_000

    const cloneA = path.join(tmp, 'clone-a')
    const cloneB = path.join(tmp, 'clone-b')

    initGitRepo(cloneA, { 'a.ts': 'line1\nline2\n' }, oldIso)
    const shaA = commitFiles(
      cloneA,
      { 'a.ts': 'line1\nadd1\nadd2\nadd3\n' }, // +3 / -1
      'feat: shared sha commit',
      commitIso
    )

    // Independent clone of cloneA has the exact same commit SHA but a different .git commonDir
    git(tmp, ['clone', cloneA, cloneB])
    const shaB = git(cloneB, ['rev-parse', 'HEAD'])
    assert.equal(shaB, shaA)

    const collector = new WorktreeSpaceCollector()
    const twoClones = await collector.measureWindowChanges([cloneA, cloneB], {
      sinceMs: winStartMs,
      untilMs: winEndMs,
      includeUncommitted: false,
      attributionHint: 'worktree_window',
      force: true,
    })

    assert.equal(twoClones.workspacesChecked, 2)
    assert.equal(twoClones.commitsCount, 2)
    assert.equal(twoClones.filesChanged, 2)
    assert.equal(twoClones.insertions, 6)
    assert.equal(twoClones.deletions, 2)
    assert.equal(twoClones.deduplicatedCommits, 0)

    // Add a linked worktree to cloneA: same commonDir as cloneA deduplicates, cloneB still counts separately
    const cloneALinkedWt = path.join(tmp, 'clone-a-wt')
    git(cloneA, ['worktree', 'add', '-b', 'feat/wt', cloneALinkedWt])

    const withLinked = await collector.measureWindowChanges([cloneA, cloneB], {
      sinceMs: winStartMs,
      untilMs: winEndMs,
      includeUncommitted: false,
      attributionHint: 'worktree_window',
      force: true,
    })

    assert.equal(withLinked.workspacesChecked, 3)
    assert.equal(withLinked.commitsCount, 2)
    assert.equal(withLinked.filesChanged, 2)
    assert.equal(withLinked.insertions, 6)
    assert.equal(withLinked.deletions, 2)
    assert.equal(withLinked.deduplicatedCommits, 1)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('R2: subdirectory input resolves to repo topLevel without double counting or mis-rooting untracked files', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-issue10-r2-')))
  try {
    const nowMs = Date.now()
    const oldIso = new Date(nowMs - 3_600_000).toISOString()
    const winStartMs = nowMs - 120_000
    const commitIso = new Date(nowMs - 60_000).toISOString()
    const winEndMs = nowMs - 10_000

    const repo = path.join(tmp, 'repo')
    initGitRepo(repo, { 'src/app.ts': 'export const a = 1\nexport const old = 0\n' }, oldIso)
    commitFiles(
      repo,
      { 'src/app.ts': 'export const a = 1\nexport const b = 2\nexport const c = 3\n' }, // +2 / -1
      'feat: update app',
      commitIso
    )
    // Untracked file under src/ (relative to repo root: src/new-file.ts)
    fs.writeFileSync(
      path.join(repo, 'src/new-file.ts'),
      'export const u1 = 1\nexport const u2 = 2\nexport const u3 = 3\n',
      'utf8'
    )

    const collector = new WorktreeSpaceCollector()
    const fromRoot = await collector.measureWindowChanges([repo], {
      sinceMs: winStartMs,
      untilMs: winEndMs,
      includeUncommitted: true,
      attributionHint: 'worktree_window',
      force: true,
    })
    const fromSubdir = await collector.measureWindowChanges([path.join(repo, 'src')], {
      sinceMs: winStartMs,
      untilMs: winEndMs,
      includeUncommitted: true,
      attributionHint: 'worktree_window',
      force: true,
    })

    assert.equal(fromSubdir.workspacesChecked, 1)
    assert.equal(fromSubdir.workspacesChecked, fromRoot.workspacesChecked)
    assert.equal(fromSubdir.commitsCount, 1)
    assert.equal(fromSubdir.filesChanged, 2)
    assert.equal(fromSubdir.insertions, 5) // +2 committed + 3 untracked
    assert.equal(fromSubdir.deletions, 1)
    assert.equal(fromSubdir.untrackedFiles, 1)
    assert.equal(fromSubdir.uncommitted?.insertions, 3)
    assert.equal(fromSubdir.insertions, fromRoot.insertions)
    assert.equal(fromSubdir.deletions, fromRoot.deletions)
    assert.equal(fromSubdir.untrackedFiles, fromRoot.untrackedFiles)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('R3: same-repo same-path committed/tracked-diff + untracked lines accumulate without dropping untracked lines', async () => {
  // Direct unit check on buildChangeBreakdown and buildChangeTree consistency
  const breakdown = buildChangeBreakdown(
    new Map([['src/dual.ts', { insertions: 3, deletions: 1 }]]),
    ['src/dual.ts'],
    new Map([['src/dual.ts', 4]])
  )
  const srcCat = breakdown.find((c) => c.key === 'source')
  assert.ok(srcCat)
  assert.equal(srcCat.files, 1)
  assert.equal(srcCat.insertions, 7)
  assert.equal(srcCat.deletions, 1)

  const tree = buildChangeTree(
    new Map([['src/dual.ts', { insertions: 3, deletions: 1 }]]),
    ['src/dual.ts'],
    ['src/dual.ts'],
    new Map([['src/dual.ts', 4]])
  )
  assert.equal(tree.length, 1)
  assert.equal(tree[0].files, 1)
  assert.equal(tree[0].insertions, 7)
  assert.equal(tree[0].deletions, 1)

  // Integration check with two linked worktrees of the same repo
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-issue10-r3-')))
  try {
    const nowMs = Date.now()
    const oldIso = new Date(nowMs - 3_600_000).toISOString()
    const winStartMs = nowMs - 120_000
    const commitIso = new Date(nowMs - 60_000).toISOString()
    const winEndMs = nowMs - 10_000

    const mainRepo = path.join(tmp, 'repo-main')
    const linkedWt = path.join(tmp, 'repo-wt')

    initGitRepo(mainRepo, { 'src/keep.ts': 'export const keep = 1\n' }, oldIso)
    // Branch off BEFORE src/dual.ts exists in git history
    git(mainRepo, ['worktree', 'add', '-b', 'feat/old-base', linkedWt])

    // Commit src/dual.ts (+3 lines) on mainRepo inside window
    commitFiles(
      mainRepo,
      { 'src/dual.ts': 'a\nb\nc\n' },
      'feat: add dual.ts',
      commitIso
    )
    // Create untracked src/dual.ts (+4 lines) in linkedWt
    fs.mkdirSync(path.join(linkedWt, 'src'), { recursive: true })
    fs.writeFileSync(path.join(linkedWt, 'src/dual.ts'), 'u1\nu2\nu3\nu4\n', 'utf8')

    const collector = new WorktreeSpaceCollector()
    const committedPlusUntracked = await collector.measureWindowChanges([mainRepo], {
      sinceMs: winStartMs,
      untilMs: winEndMs,
      includeUncommitted: true,
      attributionHint: 'worktree_window',
      force: true,
    })

    assert.equal(committedPlusUntracked.filesChanged, 1)
    assert.equal(committedPlusUntracked.committed?.insertions, 3)
    assert.equal(committedPlusUntracked.uncommitted?.insertions, 4)
    assert.equal(committedPlusUntracked.untrackedFiles, 1)
    assert.equal(committedPlusUntracked.insertions, 7) // 3 committed + 4 untracked

    // Also add tracked uncommitted edit (+2 / -1) on mainRepo's src/dual.ts while linkedWt keeps untracked src/dual.ts (+4)
    fs.writeFileSync(path.join(mainRepo, 'src/dual.ts'), 'a\nb\nchanged1\nchanged2\n', 'utf8')

    const trackedDiffPlusUntracked = await collector.measureWindowChanges([mainRepo], {
      sinceMs: winStartMs,
      untilMs: winEndMs,
      includeUncommitted: true,
      attributionHint: 'worktree_window',
      force: true,
    })

    assert.equal(trackedDiffPlusUntracked.filesChanged, 1)
    assert.equal(trackedDiffPlusUntracked.committed?.insertions, 3)
    assert.equal(trackedDiffPlusUntracked.uncommitted?.filesChanged, 1)
    assert.equal(trackedDiffPlusUntracked.uncommitted?.insertions, 6) // +2 tracked diff + 4 untracked
    assert.equal(trackedDiffPlusUntracked.uncommitted?.deletions, 1)
    assert.equal(trackedDiffPlusUntracked.insertions, 9) // 3 committed + 2 tracked diff + 4 untracked
    assert.equal(trackedDiffPlusUntracked.deletions, 1)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('R4: getRunDetail and MCP insight_run attach codeOutput when graph.tree already spans >= 2 distinct real Git repos', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-issue10-r4-')))
  try {
    const nowMs = Date.now()
    const oldIso = new Date(nowMs - 3_600_000).toISOString()
    const winStartMs = nowMs - 120_000
    const commitIso = new Date(nowMs - 60_000).toISOString()
    const winEndMs = nowMs - 10_000
    const startIso = new Date(winStartMs).toISOString()
    const endIso = new Date(winEndMs).toISOString()

    const repoA = path.join(tmp, 'repo-a')
    const repoB = path.join(tmp, 'repo-b')
    initGitRepo(repoA, { 'src/a.ts': 'export const a = 1\n' }, oldIso)
    commitFiles(repoA, { 'src/a.ts': 'export const a = 1\nexport const a2 = 2\n' }, 'feat: repo A change', commitIso)

    initGitRepo(repoB, { 'src/b.ts': 'export const b = 1\nexport const old = 0\n' }, oldIso)
    commitFiles(repoB, { 'src/b.ts': 'export const b = 1\nexport const b2 = 2\nexport const b3 = 3\n' }, 'feat: repo B change', commitIso)

    // Verify countDistinctLocalGitRepos behavior (0 git calls for mock/single paths, 1 for linked worktree, 2 for distinct repos)
    let runnerCalls = 0
    const countingRunner: ShellRunner = async (cmd, args, timeoutMs) => {
      runnerCalls++
      return await (await import('../src/worker/collectors/worktree-space')).defaultShellRunner()(cmd, args, timeoutMs)
    }
    assert.equal(await countDistinctLocalGitRepos(['/nonexistent/mock-a'], { gitRunner: countingRunner }), 0)
    assert.equal(await countDistinctLocalGitRepos(['/nonexistent/mock-a', '/nonexistent/mock-b'], { gitRunner: countingRunner }), 0)
    assert.equal(runnerCalls, 0)
    assert.equal(await countDistinctLocalGitRepos([repoA, repoB]), 2)

    const repoALinked = path.join(tmp, 'repo-a-linked')
    git(repoA, ['worktree', 'add', '-b', 'feat/same', repoALinked])
    assert.equal(await countDistinctLocalGitRepos([repoA, repoALinked]), 1)

    const mockCli = new OrcaCliCollector(async (args) => {
      if (args[1] === 'run-show') {
        return { ok: true, result: { run: { id: 'run_r4', objective: 'Multi-repo graph', created_at: startIso, updated_at: endIso } } }
      }
      if (args[1] === 'task-list') {
        return {
          ok: true,
          result: {
            tasks: [
              { id: 't_a', run_id: 'run_r4', task_title: 'Repo A', status: 'completed', created_at: startIso, completed_at: endIso },
              { id: 't_b', run_id: 'run_r4', task_title: 'Repo B', status: 'completed', created_at: startIso, completed_at: endIso },
            ],
          },
        }
      }
      if (args[1] === 'worker-list') {
        return {
          ok: true,
          result: {
            workers: [
              { dispatchId: 'ctx_a', taskId: 't_a', runId: 'run_r4', projection: { workspace: { id: `p::${repoA}` }, provider: { id: 'codex' } } },
              { dispatchId: 'ctx_b', taskId: 't_b', runId: 'run_r4', projection: { workspace: { id: `p::${repoB}` }, provider: { id: 'codex' } } },
            ],
            page: { hasMore: false, nextCursor: null },
          },
        }
      }
      if (args[1] === 'dispatch-show') {
        const id = args[args.length - 1]
        const taskId = id === 'ctx_b' ? 't_b' : 't_a'
        return { ok: true, result: { dispatch: { id, task_id: taskId, run_id: 'run_r4', dispatched_at: startIso, completed_at: endIso } } }
      }
      if (args[1] === 'gate-list') return { ok: true, result: { gates: [] } }
      return { ok: true, result: {} }
    })

    const svc = new InsighterService({
      roots: { codexDir: path.join(tmp, 'codex'), piDir: path.join(tmp, 'pi'), agyOrcaDir: path.join(tmp, 'agy'), agyGeminiDir: path.join(tmp, 'gem') },
      cli: mockCli,
      worktreeSpace: new WorktreeSpaceCollector(),
      defaultWorkspacePath: repoA,
      globalDataDir: null,
    })

    // No extraRepoPaths passed, no manifests/transcripts linking repoA -> repoB
    const detail = await svc.getRunDetail({ runId: 'run_r4', force: true })
    assert.ok(detail.codeOutput, 'Expected codeOutput when graph.tree spans >= 2 distinct real Git repos')
    assert.equal(detail.codeOutput.commitsCount, 2)
    assert.equal(detail.codeOutput.filesChanged, 2)
    assert.equal(detail.codeOutput.insertions, 3) // +1 repoA, +2 repoB
    assert.equal(detail.codeOutput.deletions, 1) // -1 repoB

    const mcp = createMcpDispatcher(svc)
    const resp = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'insight_run', arguments: { runId: 'run_r4', force: true } },
    })
    const r = resp?.result as { content?: Array<{ text?: string }>; isError?: boolean }
    assert.equal(r?.isError, false)
    const mcpData = JSON.parse(r.content![0].text!)
    assert.ok(mcpData.codeOutput)
    assert.equal(mcpData.codeOutput.commitsCount, 2)
    assert.equal(mcpData.codeOutput.insertions, 3)
    assert.equal(mcpData.codeOutput.deletions, 1)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('R5: structured JSONL extraction ignores chat prose/outputs, captures real AGY/Codex/Pi tool calls, and respects [sinceMs, untilMs]', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-issue10-r5-')))
  try {
    const nowMs = Date.now()
    const oldIso = new Date(nowMs - 3_600_000).toISOString()
    const winStartMs = nowMs - 120_000
    const winEndMs = nowMs - 60_000
    const beforeWinIso = new Date(winStartMs - 30_000).toISOString()
    const inWinIso = new Date(winStartMs + 30_000).toISOString()
    const afterWinIso = new Date(winEndMs + 30_000).toISOString()

    const mainRepo = path.join(tmp, 'main')
    const proseRepo = path.join(tmp, 'prose-only-repo')
    const agyRepo = path.join(tmp, 'agy-tool-repo')
    const codexRepo = path.join(tmp, 'codex-tool-repo')
    const piRepo = path.join(tmp, 'pi-tool-repo')
    const outOfWindowBeforeRepo = path.join(tmp, 'out-of-window-before')
    const outOfWindowAfterRepo = path.join(tmp, 'out-of-window-after')

    for (const r of [mainRepo, proseRepo, agyRepo, codexRepo, piRepo, outOfWindowBeforeRepo, outOfWindowAfterRepo]) {
      initGitRepo(r, { 'README.md': 'ok\n' }, oldIso)
    }

    // 1. Prose-only messages across AGY, Codex, and Pi must NOT discover proseRepo
    const proseTranscript = path.join(tmp, 'prose.jsonl')
    fs.writeFileSync(
      proseTranscript,
      [
        // AGY USER_INPUT, SYSTEM_MESSAGE, GENERIC, PLANNER_RESPONSE content (no tool_calls)
        JSON.stringify({ type: 'USER_INPUT', created_at: inWinIso, content: `Do not run git -C "${proseRepo}" status or cd ${proseRepo}` }),
        JSON.stringify({ type: 'SYSTEM_MESSAGE', created_at: inWinIso, content: `{"path":"${proseRepo}/README.md"}` }),
        JSON.stringify({ type: 'GENERIC', created_at: inWinIso, output: `git -C "${proseRepo}" log` }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: inWinIso, content: `Never touch git -C "${proseRepo}"` }),
        // Codex message, function_call_output, reasoning
        JSON.stringify({ type: 'response_item', timestamp: inWinIso, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `Do not run git -C "${proseRepo}" status` }] } }),
        JSON.stringify({ type: 'response_item', timestamp: inWinIso, payload: { type: 'function_call_output', output: `git -C "${proseRepo}" status` } }),
        JSON.stringify({ type: 'response_item', timestamp: inWinIso, payload: { type: 'reasoning', summary: [`cd "${proseRepo}"`] } }),
        // Pi user, toolResult, assistant text block
        JSON.stringify({ type: 'message', timestamp: inWinIso, message: { role: 'user', content: [{ type: 'text', text: `Do not run git -C "${proseRepo}" status` }] } }),
        JSON.stringify({ type: 'message', timestamp: inWinIso, message: { role: 'toolResult', content: [{ type: 'text', text: `{"workdir":"${proseRepo}"}` }] } }),
        JSON.stringify({ type: 'message', timestamp: inWinIso, message: { role: 'assistant', content: [{ type: 'text', text: `Avoid git -C "${proseRepo}" status` }] } }),
      ].join('\n') + '\n',
      'utf8'
    )

    const proseDiscovered = await discoverExternalRepoPaths({
      baseWorkspacePaths: [mainRepo],
      sessionFiles: [makeSessionFile('sess_prose', mainRepo, proseTranscript, winStartMs, winEndMs)],
      sinceMs: winStartMs,
      untilMs: winEndMs,
    })
    assert.deepEqual(proseDiscovered, [])

    // 2. Real structured tool calls (AGY, Codex, Pi) + shared coordinator out-of-window calls
    const agyTranscript = path.join(tmp, 'agy.jsonl')
    fs.writeFileSync(
      agyTranscript,
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: beforeWinIso,
          tool_calls: [{ name: 'run_command', args: { CommandLine: `git -C "${outOfWindowBeforeRepo}" status` } }],
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: inWinIso,
          tool_calls: [{ name: 'run_command', args: { CommandLine: `git -C "${agyRepo}" status` } }],
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: afterWinIso,
          tool_calls: [{ name: 'read_file', args: { Path: path.join(outOfWindowAfterRepo, 'README.md') } }],
        }),
      ].join('\n') + '\n',
      'utf8'
    )

    const codexTranscript = path.join(tmp, 'codex.jsonl')
    fs.writeFileSync(
      codexTranscript,
      [
        JSON.stringify({
          type: 'response_item',
          timestamp: inWinIso,
          payload: {
            type: 'custom_tool_call',
            name: 'inspect',
            arguments: JSON.stringify({ workdir: codexRepo }),
          },
        }),
      ].join('\n') + '\n',
      'utf8'
    )

    const piTranscript = path.join(tmp, 'pi.jsonl')
    fs.writeFileSync(
      piTranscript,
      [
        JSON.stringify({
          type: 'message',
          timestamp: inWinIso,
          message: {
            role: 'assistant',
            content: [
              { type: 'toolCall', name: 'bash', arguments: { command: `cd "${piRepo}" && git status` } },
            ],
          },
        }),
      ].join('\n') + '\n',
      'utf8'
    )

    const structuredDiscovered = await discoverExternalRepoPaths({
      baseWorkspacePaths: [mainRepo],
      sessionFiles: [
        makeSessionFile('sess_agy', mainRepo, agyTranscript, winStartMs - 60_000, winEndMs + 60_000),
        makeSessionFile('sess_codex', mainRepo, codexTranscript, winStartMs, winEndMs),
        makeSessionFile('sess_pi', mainRepo, piTranscript, winStartMs, winEndMs),
      ],
      sinceMs: winStartMs,
      untilMs: winEndMs,
    })
    assert.deepEqual(structuredDiscovered, [agyRepo, codexRepo, piRepo])

    // 3. Large >512KB JSONL triggers head+tail sampling and cleanly discards truncated boundary lines
    const largeTranscript = path.join(tmp, 'large.jsonl')
    const headLine = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: inWinIso,
      tool_calls: [{ name: 'read_file', args: { Path: path.join(agyRepo, 'README.md') } }],
    })
    const fillerLine = JSON.stringify({
      type: 'GENERIC',
      created_at: inWinIso,
      output: 'x'.repeat(2048),
    })
    const tailLine = JSON.stringify({
      type: 'message',
      timestamp: inWinIso,
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', name: 'read', arguments: { path: path.join(piRepo, 'README.md') } }],
      },
    })
    const largeLines = [headLine, ...Array.from({ length: 300 }, () => fillerLine), tailLine]
    fs.writeFileSync(largeTranscript, largeLines.join('\n') + '\n', 'utf8')
    const largeDiscovered = await discoverExternalRepoPaths({
      baseWorkspacePaths: [mainRepo],
      sessionFiles: [makeSessionFile('sess_large', mainRepo, largeTranscript, winStartMs, winEndMs)],
      sinceMs: winStartMs,
      untilMs: winEndMs,
    })
    assert.deepEqual(largeDiscovered, [agyRepo, piRepo])
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('R6: invalid .git directories/gitfiles are skipped without consuming discovery slots, and non-git paths spawn zero git calls', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-issue10-r6-')))
  try {
    const oldIso = new Date(Date.now() - 3_600_000).toISOString()
    const mainRepo = path.join(tmp, 'main')
    const bad1 = path.join(tmp, 'bad-empty-dir')
    const bad2 = path.join(tmp, 'bad-corrupt-file')
    const bad3 = path.join(tmp, 'bad-dangling-gitdir')
    const bad4 = path.join(tmp, 'bad-empty-gitdir-target')
    const plainDir = path.join(tmp, 'no-dot-git')
    const validRepo = path.join(tmp, 'valid-fifth-repo')

    // Create 4 invalid .git artifacts + 1 plain non-git dir + 1 valid repo
    fs.mkdirSync(path.join(bad1, '.git'), { recursive: true })
    fs.mkdirSync(bad2, { recursive: true })
    fs.writeFileSync(path.join(bad2, '.git'), 'not a valid gitdir pointer\n', 'utf8')
    fs.mkdirSync(bad3, { recursive: true })
    fs.writeFileSync(path.join(bad3, '.git'), 'gitdir: ./missing-target\n', 'utf8')
    fs.mkdirSync(path.join(bad4, 'empty-target'), { recursive: true })
    fs.writeFileSync(path.join(bad4, '.git'), 'gitdir: ./empty-target\n', 'utf8')
    fs.mkdirSync(plainDir, { recursive: true })

    initGitRepo(validRepo, { 'src/ok.ts': 'export const ok = true\n' }, oldIso)
    initGitRepo(
      mainRepo,
      {
        'package.json': JSON.stringify({
          name: 'main',
          dependencies: {
            b1: 'file:../bad-empty-dir',
            b2: 'file:../bad-corrupt-file',
            b3: 'file:../bad-dangling-gitdir',
            b4: 'file:../bad-empty-gitdir-target',
            plain: 'file:../no-dot-git',
            good: 'file:../valid-fifth-repo',
          },
        }),
      },
      oldIso
    )

    const gitDirsProbed: string[] = []
    const realRunner = (await import('../src/worker/collectors/worktree-space')).defaultShellRunner()
    const spyRunner: ShellRunner = async (cmd, args, timeoutMs) => {
      const idx = args.indexOf('-C')
      if (idx >= 0 && args[idx + 1]) gitDirsProbed.push(args[idx + 1])
      return await realRunner(cmd, args, timeoutMs)
    }

    const discovered = await discoverExternalRepoPaths({
      baseWorkspacePaths: [mainRepo],
      sessionFiles: [],
      maxDiscovered: 4,
      gitRunner: spyRunner,
    })

    // 4 invalid .git candidates did NOT consume slots; the 5th valid repo is returned
    assert.deepEqual(discovered, [validRepo])
    // Non-git path without .git marker never spawned git
    assert.equal(gitDirsProbed.includes(plainDir), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('R7: bounded base probing (<= maxBasePaths) and 0..N explicit+auto extraRepoPaths cap at 6', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-issue10-r7-')))
  try {
    const oldIso = new Date(Date.now() - 3_600_000).toISOString()
    const mainRepo = path.join(tmp, 'main')

    const autoRepos = Array.from({ length: 5 }, (_, i) => path.join(tmp, `auto-${i + 1}`))
    const explicitRepos = Array.from({ length: 6 }, (_, i) => path.join(tmp, `explicit-${i + 1}`))
    for (const r of [...autoRepos, ...explicitRepos]) {
      initGitRepo(r, { 'index.ts': 'export const x = 1\n' }, oldIso)
    }

    const deps: Record<string, string> = {}
    autoRepos.forEach((r, i) => {
      deps[`auto${i + 1}`] = `file:../${path.basename(r)}`
    })
    initGitRepo(mainRepo, { 'package.json': JSON.stringify({ name: 'main', dependencies: deps }) }, oldIso)

    // Parameterized 0..N boundary table
    const cases: Array<{
      name: string
      explicitCount: number
      expectedAutoCount: number
      expectedTotalExtra: number
      expectZeroGitCalls?: boolean
    }> = [
      { name: '0 explicit + 5 candidates -> 4 auto', explicitCount: 0, expectedAutoCount: 4, expectedTotalExtra: 4 },
      { name: '4 explicit + 5 candidates -> 4 + 2 = 6', explicitCount: 4, expectedAutoCount: 2, expectedTotalExtra: 6 },
      { name: '6 explicit + 5 candidates -> 6 + 0 = 6 (discovery skipped)', explicitCount: 6, expectedAutoCount: 0, expectedTotalExtra: 6, expectZeroGitCalls: true },
    ]

    for (const c of cases) {
      let gitSpawns = 0
      const realRunner = (await import('../src/worker/collectors/worktree-space')).defaultShellRunner()
      const countingRunner: ShellRunner = async (cmd, args, timeoutMs) => {
        gitSpawns++
        return await realRunner(cmd, args, timeoutMs)
      }
      const res = await resolveBoundedWorkspacePaths({
        baseWorkspacePaths: [mainRepo],
        explicitExtraRepoPaths: explicitRepos.slice(0, c.explicitCount),
        sessionFiles: [],
        maxBasePaths: 6,
        gitRunner: countingRunner,
      })
      assert.equal(res.explicitExtraRepos.length, c.explicitCount, c.name)
      assert.equal(res.discoveredRepos.length, c.expectedAutoCount, c.name)
      assert.equal(res.combinedExtraRepos.length, c.expectedTotalExtra, c.name)
      assert.equal(res.workspacePaths.length, 1 + c.expectedTotalExtra, c.name)
      if (c.expectZeroGitCalls) {
        assert.equal(gitSpawns, 0, c.name)
      }
    }

    // 120 missing baseWorkspacePaths -> FS probes <= maxBasePaths (6)
    const missingBases = Array.from({ length: 120 }, (_, i) => path.join(tmp, `missing-base-${i + 1}`))
    const fsPromises = fs.promises
    const origLstat = fsPromises.lstat
    const origRealpath = fsPromises.realpath
    let missingProbes = 0
    fsPromises.lstat = (async (p: fs.PathLike, ...rest: unknown[]) => {
      if (String(p).includes('missing-base-')) missingProbes++
      return await (origLstat as (...a: unknown[]) => Promise<fs.Stats>).call(fsPromises, p, ...rest)
    }) as typeof fsPromises.lstat
    fsPromises.realpath = (async (p: fs.PathLike, ...rest: unknown[]) => {
      if (String(p).includes('missing-base-')) missingProbes++
      return await (origRealpath as (...a: unknown[]) => Promise<string>).call(fsPromises, p, ...rest)
    }) as typeof fsPromises.realpath
    try {
      const discovered = await discoverExternalRepoPaths({
        baseWorkspacePaths: missingBases,
        sessionFiles: [],
        maxBasePaths: 6,
      })
      assert.deepEqual(discovered, [])
      assert.ok(missingProbes <= 6, `Expected <= 6 FS probes for 120 missing bases, got ${missingProbes}`)
    } finally {
      fsPromises.lstat = origLstat
      fsPromises.realpath = origRealpath
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('R8: read-only local git env disables optional locks, lazy fetch, and terminal prompts and fails open per repo', async () => {
  assert.equal(READ_ONLY_GIT_ENV_OVERRIDES.GIT_OPTIONAL_LOCKS, '0')
  assert.equal(READ_ONLY_GIT_ENV_OVERRIDES.GIT_NO_LAZY_FETCH, '1')
  assert.equal(READ_ONLY_GIT_ENV_OVERRIDES.GIT_TERMINAL_PROMPT, '0')

  const built = buildReadOnlyGitEnv({
    PATH: '/usr/bin',
    GIT_OPTIONAL_LOCKS: '1',
    GIT_NO_LAZY_FETCH: '0',
    GIT_TERMINAL_PROMPT: '1',
  })
  assert.equal(built.PATH, '/usr/bin')
  assert.equal(built.GIT_OPTIONAL_LOCKS, '0')
  assert.equal(built.GIT_NO_LAZY_FETCH, '1')
  assert.equal(built.GIT_TERMINAL_PROMPT, '0')

  // Simulated partial-clone missing-object error under GIT_NO_LAZY_FETCH=1 fails open per repo
  const collector = new WorktreeSpaceCollector(async (_cmd, args) => {
    const idx = args.indexOf('-C')
    const ws = idx >= 0 ? args[idx + 1] : ''
    if (args.includes('rev-parse')) {
      return { ok: true, stdout: `true\n${ws}/.git\n${ws}\n` }
    }
    if (args.includes('worktree')) {
      return { ok: true, stdout: `worktree ${ws}\n` }
    }
    if (args.includes('log')) {
      if (ws === '/repo/partial-missing-obj') {
        return { ok: false, stdout: '', error: 'fatal: could not fetch promisor object (GIT_NO_LAZY_FETCH=1)' }
      }
      return { ok: true, stdout: 'COMMIT:healthy_sha\n4\t1\tsrc/ok.ts\n' }
    }
    return { ok: true, stdout: '' }
  })

  const measured = await collector.measureWindowChanges(
    ['/repo/partial-missing-obj', '/repo/healthy'],
    {
      sinceMs: Date.now() - 60_000,
      untilMs: Date.now(),
      includeUncommitted: false,
      attributionHint: 'worktree_window',
      force: true,
    }
  )
  assert.equal(measured.workspacesChecked, 2)
  assert.equal(measured.commitsCount, 1)
  assert.equal(measured.filesChanged, 1)
  assert.equal(measured.insertions, 4)
  assert.equal(measured.deletions, 1)
})
