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
import { discoverExternalRepoPaths } from '../src/worker/collectors/external-repos'
import { OrcaCliCollector, type RunSnapshot } from '../src/worker/collectors/orca-cli'
import {
  parseGitWorktreeListPorcelain,
  WorktreeSpaceCollector,
} from '../src/worker/collectors/worktree-space'
import { executeRetroQuery } from '../src/worker/retro-runner'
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
