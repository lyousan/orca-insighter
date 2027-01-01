import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { OrcaCliCollector } from '../src/worker/collectors/orca-cli'
import { PricingCatalogManager } from '../src/worker/collectors/pricing-catalog'
import { WorktreeSpaceCollector } from '../src/worker/collectors/worktree-space'
import { createWorkerRuntime } from '../src/worker/index'
import { matchWatchedLogTarget } from '../src/worker/store/log-watcher'
import { IndexStore } from '../src/worker/store/index-store'

const FIXTURES = path.resolve(process.cwd(), 'test/fixtures')

test('worker runtime serves overview/status DTOs under 1 MiB and passes hooks untouched', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-worker-test-'))
  try {
    const codexDir = path.join(tmp, 'codex')
    const piDir = path.join(tmp, 'pi')
    const agyOrcaDir = path.join(tmp, 'agy', 'hash1', 'brain', 'conv1', '.system_generated', 'logs')
    fs.mkdirSync(codexDir, { recursive: true })
    fs.mkdirSync(piDir, { recursive: true })
    fs.mkdirSync(agyOrcaDir, { recursive: true })
    fs.copyFileSync(path.join(FIXTURES, 'codex-session.jsonl'), path.join(codexDir, 'c1.jsonl'))
    fs.copyFileSync(path.join(FIXTURES, 'pi-session.jsonl'), path.join(piDir, 'p1.jsonl'))
    fs.copyFileSync(path.join(FIXTURES, 'agy-transcript.jsonl'), path.join(agyOrcaDir, 'transcript.jsonl'))

    let currentCtx: { workspaceId?: string; branch: string; displayName: string; terminals: [] } | null = {
      workspaceId: 'p::/workspace/demo-repo',
      branch: 'main',
      displayName: 'demo-repo',
      terminals: [],
    }
    let statusBarPayload: unknown = null
    const host = mockHost({
      settings: { historyDays: 14, spacePollIntervalSec: 60 },
      results: {
        'workspace.list': () => ({
          workspaces: [
            { id: 'p::/workspace/demo-repo', kind: 'worktree', name: 'demo-repo', path: '/workspace/demo-repo', branch: 'main', hostId: 'local' },
            { id: 'p::/workspace/other-repo', kind: 'worktree', name: 'other-repo', path: '/workspace/other-repo', branch: 'feat/other', hostId: 'local' },
          ],
          truncated: false,
        }),
        'workspace.readContext': () => currentCtx,
        'statusBar.update': (params: unknown) => {
          statusBarPayload = params
          return { ok: true }
        },
      },
    })

    const mockCli = new OrcaCliCollector(async (args) => {
      if (args[0] === 'worktree' && args[1] === 'list') {
        return {
          ok: true,
          result: {
            worktrees: [
              { id: 'p::/workspace/demo-repo', instanceId: 'inst_demo', path: '/workspace/demo-repo', displayName: 'demo-repo', branch: 'refs/heads/main', childWorktreeIds: ['p::/workspace/demo-child'] },
              { id: 'p::/workspace/demo-child', instanceId: 'inst_child', path: '/workspace/demo-child', displayName: 'demo-child', branch: 'refs/heads/feat/child', parentWorktreeId: 'p::/workspace/demo-repo' },
              { id: 'p::/workspace/other-repo', instanceId: 'inst_other', path: '/workspace/other-repo', displayName: 'other-repo', branch: 'refs/heads/feat/other' },
            ],
          },
        }
      }
      if (args[1] === 'run-list') {
        return {
          ok: true,
          result: {
            runs: [
              { id: 'run_t1', objective: 'Test Run' },
              { id: 'run_other', objective: 'Other Repo Run' },
            ],
            nextCursor: null,
          },
        }
      }
      if (args[1] === 'worker-list') {
        return {
          ok: true,
          result: {
            workers: [
              { dispatchId: 'ctx_t1', taskId: 'task_t1', runId: 'run_t1', agentTerminalHandle: 't1', workerState: 'settled', projection: { workspace: { id: 'p::/workspace/demo-repo' }, provider: { id: 'codex' } } },
              { dispatchId: 'ctx_other', taskId: 'task_other', runId: 'run_other', agentTerminalHandle: 't_other', workerState: 'settled', projection: { workspace: { id: 'p::/workspace/other-repo' }, provider: { id: 'codex' } } },
            ],
            page: { hasMore: false, nextCursor: null },
          },
        }
      }
      if (args[1] === 'run-show') return { ok: true, result: { run: { id: 'run_t1', objective: 'Test Run' } } }
      if (args[1] === 'task-list') return { ok: true, result: { tasks: [{ id: 'task_t1', run_id: 'run_t1', parent_id: null, deps: '[]', task_title: 'T1', status: 'completed', created_at: '2026-12-23 05:00:00' }] } }
      if (args[1] === 'dispatch-show') return { ok: true, result: { dispatch: { id: 'ctx_t1', task_id: 'task_t1', run_id: 'run_t1', dispatched_at: '2026-12-23 05:00:00' } } }
      if (args[1] === 'gate-list') return { ok: true, result: { gates: [] } }
      return { ok: true, result: {} }
    })

    const mockSpace = new WorktreeSpaceCollector(async (cmd, args) => {
      if (cmd === 'du') return { ok: true, stdout: '2048\t/workspace/demo-repo\n' }
      if (args.includes('rev-parse')) return { ok: true, stdout: 'main\n' }
      if (args.includes('--shortstat')) return { ok: true, stdout: ' 2 files changed, 10 insertions(+), 3 deletions(-)\n' }
      if (args.includes('--porcelain')) return { ok: true, stdout: ' M a.ts\n?? b.ts\n' }
      return { ok: false, stdout: '' }
    })

    let disposeRuntime: (() => void) | null = null
    const worker = await mountWorker(
      {
        default(orca) {
          const runtime = createWorkerRuntime(orca, {
            roots: {
              codexDir,
              piDir,
              agyOrcaDir: path.join(tmp, 'agy'),
              agyGeminiDir: path.join(tmp, 'missing-gem'),
            },
            cli: mockCli,
            worktreeSpace: mockSpace,
            disableTimer: true,
          })
          disposeRuntime = () => runtime.dispose()
        },
        deactivate() {
          disposeRuntime?.()
        },
      },
      { host }
    )

    const overview = (await worker.request('insight.overview', { scope: 'all' })) as {
      kpis: { sessionCount: number; requestCount: number; totalTokens: number }
      filterOptions: { worktreeMode: string; worktreeOptions: Array<{ path: string; kind: string }> }
    }
    const serializedBytes = Buffer.byteLength(JSON.stringify(overview), 'utf8')
    assert.ok(serializedBytes < 1_048_576, `overview payload too large: ${serializedBytes}`)
    assert.equal(overview.kpis.sessionCount, 3)
    assert.equal(overview.kpis.requestCount, 6)
    assert.ok(overview.kpis.totalTokens > 0)
    assert.equal(overview.filterOptions.worktreeMode, 'all')

    const wsOverview = (await worker.request('insight.overview', { scope: 'workspace' })) as {
      filterOptions: { worktreeMode: string; worktreeOptions: Array<{ path: string; kind: string }> }
    }
    assert.equal(wsOverview.filterOptions.worktreeMode, 'children')
    assert.deepEqual(
      wsOverview.filterOptions.worktreeOptions.map((o) => [o.kind, o.path]),
      [
        ['self', '__self__'],
        ['child_worktree', '/workspace/demo-child'],
      ]
    )

    const status = (await worker.request('insight.status')) as {
      indexedFiles: number
      indexedSessions: number
      parseErrors: number
    }
    assert.equal(status.indexedFiles, 3)
    assert.equal(status.indexedSessions, 3)
    assert.equal(status.parseErrors, 0)
    assert.ok(statusBarPayload !== null)

    const launchEvt = { agent: 'codex', workspaceId: null, workspaceKind: null, terminalId: 't1', command: 'codex', env: { A: '1' } }
    const launchRes = await worker.hooks.fire('agent.launch.before', launchEvt)
    assert.equal(launchRes.kind, 'continue')
    if (launchRes.kind === 'continue') {
      assert.equal(launchRes.event.env.A, '1')
      assert.ok(launchRes.event.env.INSIGHTER_TRACE_ID?.startsWith('ins_'))
    }

    const promptEvt = { agent: 'codex', terminalId: 't1', prompt: 'Run run_t1 Task task_t1 Dispatch ctx_t1', inputKind: 'orchestration' as const }
    const promptRes = await worker.hooks.fire('agent.prompt.before', promptEvt)
    assert.deepEqual(promptRes, { kind: 'continue', event: promptEvt })

    await worker.emit('agent.status.changed', {
      workspaceId: null,
      paneKey: 'p1',
      terminalId: 't1',
      state: 'working',
      receivedAt: Date.now(),
      sessionId: 'sess_codex_001',
    })

    const runsRes = (await worker.request('insight.runs', { scope: 'workspace' })) as {
      scope: string
      totalRunsCount: number
      runs: Array<{ runId: string; exactCount: number }>
    }
    assert.equal(runsRes.scope, 'workspace')
    assert.equal(runsRes.totalRunsCount, 2)
    assert.equal(runsRes.runs.length, 1)
    assert.equal(runsRes.runs[0].runId, 'run_t1')
    assert.equal(runsRes.runs[0].exactCount, 1)

    // Switching workspace via instanceId resolves accurately and scopes insight.runs to the new workspace
    currentCtx = { workspaceId: 'inst_other', branch: 'feat/other', displayName: 'other-repo', terminals: [] }
    const syncRes = (await worker.request('insight.syncWorkspace', {
      context: { workspaceId: 'inst_other', branch: 'feat/other', displayName: 'other-repo' },
    })) as { activeWorkspacePath: string | null; activeWorkspaceBranch: string | null; changed: boolean }
    assert.equal(syncRes.changed, true)
    assert.equal(syncRes.activeWorkspacePath, '/workspace/other-repo')
    assert.equal(syncRes.activeWorkspaceBranch, 'feat/other')

    const otherRuns = (await worker.request('insight.runs', { scope: 'workspace' })) as {
      runs: Array<{ runId: string }>
    }
    assert.equal(otherRuns.runs.length, 1)
    assert.equal(otherRuns.runs[0].runId, 'run_other')

    // Also verify repoId::/path fallback resolution when switching back
    currentCtx = { workspaceId: 'customrepo::/workspace/demo-repo', branch: 'main', displayName: 'demo-repo', terminals: [] }
    const syncBack = (await worker.request('insight.syncWorkspace', {
      context: currentCtx,
    })) as { activeWorkspacePath: string | null; changed: boolean }
    assert.equal(syncBack.changed, true)
    assert.equal(syncBack.activeWorkspacePath, '/workspace/demo-repo')

    const graphRes = (await worker.request('insight.runGraph', { runId: 'run_t1' })) as {
      summary: { exactCount: number; tokens: number }
      run: { runId: string }
    }
    assert.equal(graphRes.summary.exactCount, 1)
    assert.ok(graphRes.summary.tokens > 0)
    assert.equal('presetId' in graphRes, false)
    assert.equal('retrospective' in graphRes, false)

    const retroRunRes = (await worker.request('insight.retro', {
      subjectType: 'run',
      runId: 'run_t1',
      includeMarkdown: true,
      locale: 'en',
    })) as { subject: { type: string; id: string }; findings: unknown[]; markdown?: string }
    assert.equal(retroRunRes.subject.type, 'run')
    assert.equal(retroRunRes.subject.id, 'run_t1')
    assert.ok(Array.isArray(retroRunRes.findings))
    assert.ok(retroRunRes.markdown && retroRunRes.markdown.includes('Retrospective Report'))

    const retroSessRes = (await worker.request('insight.retro', {
      subjectType: 'session',
      sessionId: 'sess_codex_001',
    })) as { subject: { type: string; id: string } }
    assert.equal(retroSessRes.subject.type, 'session')
    assert.equal(retroSessRes.subject.id, 'sess_codex_001')

    const retroScopeRes = (await worker.request('insight.retro', {
      subjectType: 'scope',
      scope: 'all',
      dateRange: 'all',
    })) as { subject: { type: string } }
    assert.equal(retroScopeRes.subject.type, 'scope')

    const reqRes = (await worker.request('insight.requests', { scope: 'all', sessionIds: ['sess_codex_001'], limit: 10 })) as {
      items: Array<{ sessionId: string; runId: string | null; confidence: string }>
      totalMatched: number
    }
    assert.equal(reqRes.totalMatched, 2)
    assert.equal(reqRes.items[0].sessionId, 'sess_codex_001')
    assert.equal(reqRes.items[0].runId, 'run_t1')
    assert.equal(reqRes.items[0].confidence, 'exact')

    const spaceDiff = (await worker.request('insight.worktreeSpace', { workspacePath: '/workspace/demo-repo', includeDisk: false })) as {
      isGitRepo: boolean
      filesChanged: number
      diskBytes: number | null
    }
    assert.equal(spaceDiff.isGitRepo, true)
    assert.ok(spaceDiff.filesChanged >= 1)
    assert.equal(spaceDiff.diskBytes, null)

    const spaceDisk = (await worker.request('insight.worktreeSpace', { workspacePath: '/workspace/demo-repo', includeDisk: true })) as {
      diskBytes: number | null
      pollIntervalSec: number
      history: unknown[]
    }
    assert.equal(spaceDisk.diskBytes, 2048 * 1024)
    assert.equal('volumeUsedPct' in spaceDisk, false)
    assert.equal(spaceDisk.pollIntervalSec, 60)
    assert.equal(spaceDisk.history.length, 1)

    const statusWithRss = (await worker.request('insight.status')) as { rssMb: number }
    assert.ok(statusWithRss.rssMb > 0)

    const sessList = (await worker.request('insight.sessions', { scope: 'all' })) as {
      totalMatched: number
      statusCounts: { active: number; waiting: number; completed: number; error: number }
      confidenceCounts: { exact: number; inferred: number; unlinked: number }
      items: Array<{ sessionId: string; status: string; peakContextUsed: number | null; contextCurve: unknown[] }>
    }
    assert.ok(Buffer.byteLength(JSON.stringify(sessList), 'utf8') < 1_048_576)
    assert.equal(sessList.totalMatched, 3)
    assert.ok(Array.isArray(sessList.items[0].contextCurve))
    const codexSess = sessList.items.find((s) => s.sessionId === 'sess_codex_001')
    assert.equal(codexSess?.status, 'active')
    assert.equal(sessList.statusCounts.active >= 1, true)
    assert.equal(sessList.confidenceCounts.exact, 1)

    const ctxBreak = (await worker.request('insight.sessionContext', { sessionId: 'sess_codex_001', provider: 'codex' })) as {
      sessionId: string
      provider: string
      categories: Array<{ key: string; tokens: number; sharePct: number; children: unknown[] }>
      totalEstimatedTokens: number
    }
    assert.ok(Buffer.byteLength(JSON.stringify(ctxBreak), 'utf8') < 1_048_576)
    assert.equal(ctxBreak.sessionId, 'sess_codex_001')
    assert.equal(ctxBreak.provider, 'codex')
    assert.ok(ctxBreak.totalEstimatedTokens > 0)
    assert.ok(ctxBreak.categories.length > 0)
    assert.ok(Array.isArray(ctxBreak.categories[0].children))

    const ovMulti = (await worker.request('insight.overview', { scope: 'all', agents: ['codex', 'pi'] })) as {
      kpis: { sessionCount: number }
    }
    assert.equal(ovMulti.kpis.sessionCount, 2)

    const graphMulti = (await worker.request('insight.runGraph', { runId: 'run_t1', confidences: ['exact', 'inferred'] })) as {
      summary: { exactCount: number }
    }
    assert.equal(graphMulti.summary.exactCount, 1)

    const ovBySession = (await worker.request('insight.overview', { scope: 'all', sessionId: 'sess_codex_001' })) as {
      kpis: { sessionCount: number; requestCount: number }
      filters: { sessionId: string | null }
    }
    assert.equal(ovBySession.filters.sessionId, 'sess_codex_001')
    assert.equal(ovBySession.kpis.sessionCount, 1)
    assert.equal(ovBySession.kpis.requestCount, 2)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('worker runtime follows locale and language setting for status bar tooltip', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-lang-test-'))
  try {
    const codexDir = path.join(tmp, 'codex')
    fs.mkdirSync(codexDir, { recursive: true })
    fs.copyFileSync(path.join(FIXTURES, 'codex-session.jsonl'), path.join(codexDir, 'c1.jsonl'))

    const mockSettings: Record<string, unknown> = { historyDays: 14, spacePollIntervalSec: 60, language: 'auto' }
    let statusBarPayload: { tooltip?: string } | null = null
    const host = mockHost({
      settings: { historyDays: 14, spacePollIntervalSec: 60, language: 'auto' },
      results: {
        'settings.get': () => ({ settings: { ...mockSettings } }),
        'workspace.list': () => ({ workspaces: [], truncated: false }),
        'workspace.readContext': () => null,
        'statusBar.update': (params: unknown) => {
          statusBarPayload = params as { tooltip?: string }
          return { ok: true }
        },
      },
    })
    const emptyCli = new OrcaCliCollector(async () => ({ ok: true, result: { worktrees: [], runs: [], workers: [] } }))
    const emptySpace = new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '' }))

    let disposeRuntime: (() => void) | null = null
    const worker = await mountWorker(
      {
        default(orca) {
          const runtime = createWorkerRuntime(orca, {
            roots: {
              codexDir,
              piDir: path.join(tmp, 'missing-pi'),
              agyOrcaDir: path.join(tmp, 'missing-agy'),
              agyGeminiDir: path.join(tmp, 'missing-gem'),
            },
            cli: emptyCli,
            worktreeSpace: emptySpace,
            disableTimer: true,
          })
          disposeRuntime = () => runtime.dispose()
        },
        deactivate() {
          disposeRuntime?.()
        },
      },
      { host }
    )

    await worker.request('insight.syncWorkspace', { locale: 'en-US' })
    await new Promise((r) => setTimeout(r, 15))
    assert.ok(statusBarPayload?.tooltip?.includes('Cache hit rate:'), `expected EN tooltip, got: ${statusBarPayload?.tooltip}`)

    await worker.request('insight.syncWorkspace', { locale: 'zh-CN' })
    await new Promise((r) => setTimeout(r, 15))
    assert.ok(statusBarPayload?.tooltip?.includes('缓存命中率:'), `expected ZH tooltip, got: ${statusBarPayload?.tooltip}`)

    mockSettings.language = 'en'
    await worker.request('insight.refresh', { force: true })
    assert.ok(statusBarPayload?.tooltip?.includes('Cache hit rate:'), `expected forced EN tooltip, got: ${statusBarPayload?.tooltip}`)

    mockSettings.language = 'zh'
    await worker.request('insight.refresh', { force: true })
    assert.ok(statusBarPayload?.tooltip?.includes('缓存命中率:'), `expected forced ZH tooltip, got: ${statusBarPayload?.tooltip}`)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

async function waitForPost(
  worker: { posts: readonly { event: string; payload?: unknown }[] },
  predicate: (post: { event: string; payload?: unknown }) => boolean,
  timeoutMs = 2_000
): Promise<{ event: string; payload?: unknown }> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const found = worker.posts.find(predicate)
    if (found) return found
    await new Promise((r) => setTimeout(r, 25))
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for expected worker post`)
}

test('matchWatchedLogTarget strictly filters watched log paths across codex, pi, agyOrca, and agyGemini', () => {
  assert.deepEqual(matchWatchedLogTarget('codex', '/codex', '2026/12/23/rollout.jsonl'), {
    filePath: '/codex/2026/12/23/rollout.jsonl',
    provider: 'codex',
  })
  assert.equal(matchWatchedLogTarget('codex', '/codex', 'node_modules/foo.jsonl'), null)
  assert.equal(matchWatchedLogTarget('codex', '/codex', '../escape.jsonl'), null)
  assert.equal(matchWatchedLogTarget('codex', '/codex', 'notes.txt'), null)

  assert.deepEqual(matchWatchedLogTarget('pi', '/pi', 'proj/sess.jsonl'), {
    filePath: '/pi/proj/sess.jsonl',
    provider: 'pi',
  })
  assert.equal(matchWatchedLogTarget('pi', '/pi', '.git/tmp.jsonl'), null)

  assert.deepEqual(matchWatchedLogTarget('agyOrca', '/agy', 'h1/brain/c1/.system_generated/logs/transcript.jsonl'), {
    filePath: '/agy/h1/brain/c1/.system_generated/logs/transcript.jsonl',
    provider: 'agy',
  })
  assert.deepEqual(matchWatchedLogTarget('agyOrca', '/agy', 'h1/brain/c1/.system_generated/logs'), {
    filePath: '/agy/h1/brain/c1/.system_generated/logs/transcript.jsonl',
    provider: 'agy',
  })
  assert.equal(matchWatchedLogTarget('agyOrca', '/agy', 'h1/brain/c1/.system_generated/logs/transcript_full.jsonl'), null)
  assert.equal(matchWatchedLogTarget('agyOrca', '/agy', 'h1/brain/c1/.system_generated/steps/1.json'), null)
  assert.equal(matchWatchedLogTarget('agyOrca', '/agy', 'h1/brain/c1/scratch/tmp.jsonl'), null)
  assert.equal(matchWatchedLogTarget('agyOrca', '/agy', 'h1/conversation_summaries.db-wal'), null)

  assert.deepEqual(matchWatchedLogTarget('agyGemini', '/gem', 'c1/.system_generated/logs/transcript.jsonl'), {
    filePath: '/gem/c1/.system_generated/logs/transcript.jsonl',
    provider: 'agy',
  })
  assert.deepEqual(matchWatchedLogTarget('agyGemini', '/gem', 'c1/.system_generated/logs'), {
    filePath: '/gem/c1/.system_generated/logs/transcript.jsonl',
    provider: 'agy',
  })
  assert.equal(matchWatchedLogTarget('agyGemini', '/gem', 'c1/.system_generated/logs/transcript_full.jsonl'), null)
  assert.equal(matchWatchedLogTarget('agyGemini', '/gem', null), null)
})

test('worker runtime pushes incremental Requests deltas on fs.watch and agent.status.changed events', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-watch-test-'))
  try {
    const codexDir = path.join(tmp, 'codex')
    const piDir = path.join(tmp, 'pi')
    const agyOrcaDir = path.join(tmp, 'agy')
    const agyGeminiDir = path.join(tmp, 'gem')
    fs.mkdirSync(codexDir, { recursive: true })
    fs.mkdirSync(piDir, { recursive: true })
    fs.mkdirSync(agyOrcaDir, { recursive: true })
    fs.mkdirSync(agyGeminiDir, { recursive: true })
    const c1Path = path.join(codexDir, 'c1.jsonl')
    fs.copyFileSync(path.join(FIXTURES, 'codex-session.jsonl'), c1Path)

    const host = mockHost({
      settings: { historyDays: 14, spacePollIntervalSec: 60 },
      results: {
        'workspace.list': () => ({ workspaces: [], truncated: false }),
        'workspace.readContext': () => null,
        'statusBar.update': () => ({ ok: true }),
      },
    })
    const emptyCli = new OrcaCliCollector(async () => ({ ok: true, result: { worktrees: [], runs: [], workers: [] } }))
    const emptySpace = new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '' }))

    let disposeRuntime: (() => void) | null = null
    const worker = await mountWorker(
      {
        default(orca) {
          const runtime = createWorkerRuntime(orca, {
            roots: { codexDir, piDir, agyOrcaDir, agyGeminiDir },
            cli: emptyCli,
            worktreeSpace: emptySpace,
            disableTimer: true,
            disableWatcher: false,
            watchDebounceMs: 40,
            watchMaxWaitMs: 120,
          })
          disposeRuntime = () => runtime.dispose()
        },
        deactivate() {
          disposeRuntime?.()
        },
      },
      { host }
    )

    const init = (await worker.request('insight.requests', { scope: 'all', limit: 50 })) as {
      revision: number
      totalMatched: number
      mode: string
      unchanged: boolean
    }
    assert.equal(init.mode, 'full')
    assert.equal(init.unchanged, false)
    assert.equal(init.totalMatched, 2)

    // Append a new Codex token_count request line -> fs.watch triggers incremental delta
    const reqLine1 =
      JSON.stringify({
        timestamp: '2026-12-23T05:00:25.000Z',
        ordinal: 6,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 34000,
              cached_input_tokens: 15000,
              cache_write_input_tokens: 0,
              output_tokens: 1100,
              reasoning_output_tokens: 200,
              total_tokens: 35100,
            },
            last_token_usage: {
              input_tokens: 10000,
              cached_input_tokens: 5000,
              cache_write_input_tokens: 0,
              output_tokens: 400,
              reasoning_output_tokens: 50,
              total_tokens: 10400,
            },
            model_context_window: 200000,
          },
        },
      }) + '\n'
    fs.appendFileSync(c1Path, reqLine1)

    await waitForPost(worker, (p) => {
      if (p.event !== 'insight.updated') return false
      const payload = p.payload as { reason?: string; requestsChanged?: boolean; revision?: number } | undefined
      return payload?.reason === 'watch' && payload.requestsChanged === true && (payload.revision ?? 0) > init.revision
    })

    const delta1 = (await worker.request('insight.requests', {
      scope: 'all',
      knownRevision: init.revision,
      sort: 'time_desc',
      limit: 50,
    })) as {
      revision: number
      mode: string
      unchanged: boolean
      totalMatched: number
      items: Array<{ contextDelta: number | null }>
    }
    assert.equal(delta1.mode, 'delta')
    assert.equal(delta1.unchanged, false)
    assert.equal(delta1.totalMatched, init.totalMatched + 1)
    assert.equal(delta1.items.length, 1)
    assert.equal(delta1.items[0].contextDelta, -4000)

    const same = (await worker.request('insight.requests', {
      scope: 'all',
      knownRevision: delta1.revision,
      sort: 'time_desc',
      limit: 50,
    })) as { unchanged: boolean; items: unknown[] }
    assert.equal(same.unchanged, true)
    assert.deepEqual(same.items, [])

    // Append a non-request user_message line -> requestsChanged stays false and knownRevision stays unchanged
    const nonReqLine =
      JSON.stringify({
        timestamp: '2026-12-23T05:00:26.000Z',
        ordinal: 7,
        type: 'event_msg',
        payload: { type: 'user_message', message: 'non-request note' },
      }) + '\n'
    fs.appendFileSync(c1Path, nonReqLine)

    await waitForPost(worker, (p) => {
      if (p.event !== 'insight.updated') return false
      const payload = p.payload as { reason?: string; requestsChanged?: boolean; revision?: number } | undefined
      return payload?.reason === 'watch' && payload.requestsChanged === false && payload.revision === delta1.revision
    })

    const stillSame = (await worker.request('insight.requests', {
      scope: 'all',
      knownRevision: delta1.revision,
      sort: 'time_desc',
      limit: 50,
    })) as { unchanged: boolean; items: unknown[] }
    assert.equal(stillSame.unchanged, true)
    assert.deepEqual(stillSame.items, [])

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()

    // Now test agent.status.changed targeted single-file refresh with watcher disabled
    let disposeAgentRuntime: (() => void) | null = null
    const agentWorker = await mountWorker(
      {
        default(orca) {
          const runtime = createWorkerRuntime(orca, {
            roots: { codexDir, piDir, agyOrcaDir, agyGeminiDir },
            cli: emptyCli,
            worktreeSpace: emptySpace,
            disableTimer: true,
            disableWatcher: true,
            watchDebounceMs: 30,
            watchMaxWaitMs: 90,
          })
          disposeAgentRuntime = () => runtime.dispose()
        },
        deactivate() {
          disposeAgentRuntime?.()
        },
      },
      { host }
    )

    const initAgent = (await agentWorker.request('insight.requests', { scope: 'all', limit: 50 })) as {
      revision: number
      totalMatched: number
    }
    const reqLine2 =
      JSON.stringify({
        timestamp: '2026-12-23T05:00:35.000Z',
        ordinal: 8,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 48000,
              cached_input_tokens: 20000,
              cache_write_input_tokens: 0,
              output_tokens: 1600,
              reasoning_output_tokens: 250,
              total_tokens: 49600,
            },
            last_token_usage: {
              input_tokens: 14000,
              cached_input_tokens: 5000,
              cache_write_input_tokens: 0,
              output_tokens: 500,
              reasoning_output_tokens: 50,
              total_tokens: 14500,
            },
            model_context_window: 200000,
          },
        },
      }) + '\n'
    fs.appendFileSync(c1Path, reqLine2)

    await agentWorker.emit('agent.status.changed', {
      workspaceId: null,
      paneKey: 'p1',
      terminalId: 't1',
      state: 'done',
      receivedAt: Date.now(),
      sessionId: 'sess_codex_001',
    })

    await waitForPost(agentWorker, (p) => {
      if (p.event !== 'insight.updated') return false
      const payload = p.payload as { reason?: string; requestsChanged?: boolean; revision?: number } | undefined
      return payload?.reason === 'watch' && payload.requestsChanged === true && (payload.revision ?? 0) > initAgent.revision
    })

    const delta2 = (await agentWorker.request('insight.requests', {
      scope: 'all',
      knownRevision: initAgent.revision,
      sort: 'time_desc',
      limit: 50,
    })) as {
      mode: string
      unchanged: boolean
      totalMatched: number
      items: Array<{ contextDelta: number | null }>
    }
    assert.equal(delta2.mode, 'delta')
    assert.equal(delta2.unchanged, false)
    assert.equal(delta2.totalMatched, initAgent.totalMatched + 1)
    assert.equal(delta2.items.length, 1)
    assert.equal(delta2.items[0].contextDelta, 4000)

    assert.deepEqual(agentWorker.refusals, [])
    await agentWorker.deactivate()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('worker overview reflects live agent.status.changed without stale overviewCache', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-ov-status-test-'))
  try {
    const codexDir = path.join(tmp, 'codex')
    fs.mkdirSync(codexDir, { recursive: true })
    fs.copyFileSync(path.join(FIXTURES, 'codex-session.jsonl'), path.join(codexDir, 'c1.jsonl'))

    const host = mockHost({
      settings: { historyDays: 14, spacePollIntervalSec: 60 },
      results: {
        'workspace.list': () => ({ workspaces: [], truncated: false }),
        'workspace.readContext': () => null,
        'statusBar.update': () => ({ ok: true }),
      },
    })
    const emptyCli = new OrcaCliCollector(async () => ({ ok: true, result: { worktrees: [], runs: [], workers: [] } }))
    const emptySpace = new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '' }))

    let disposeRuntime: (() => void) | null = null
    const worker = await mountWorker(
      {
        default(orca) {
          const runtime = createWorkerRuntime(orca, {
            roots: {
              codexDir,
              piDir: path.join(tmp, 'missing-pi'),
              agyOrcaDir: path.join(tmp, 'missing-agy'),
              agyGeminiDir: path.join(tmp, 'missing-gem'),
            },
            cli: emptyCli,
            worktreeSpace: emptySpace,
            disableTimer: true,
          })
          disposeRuntime = () => runtime.dispose()
        },
        deactivate() {
          disposeRuntime?.()
        },
      },
      { host }
    )

    await worker.emit('agent.status.changed', {
      workspaceId: null,
      paneKey: 'p1',
      terminalId: 't1',
      state: 'working',
      receivedAt: Date.now(),
      sessionId: 'sess_codex_001',
    })
    const ovWorking = (await worker.request('insight.overview', { scope: 'all' })) as {
      filterOptions: { sessions: Array<{ sessionId: string; status: string }> }
    }
    assert.equal(ovWorking.filterOptions.sessions[0]?.sessionId, 'sess_codex_001')
    assert.equal(ovWorking.filterOptions.sessions[0]?.status, 'active')

    await worker.emit('agent.status.changed', {
      workspaceId: null,
      paneKey: 'p1',
      terminalId: 't1',
      state: 'done',
      receivedAt: Date.now(),
      sessionId: 'sess_codex_001',
    })
    const ovDone = (await worker.request('insight.overview', { scope: 'all' })) as {
      filterOptions: { sessions: Array<{ sessionId: string; status: string }> }
    }
    assert.equal(ovDone.filterOptions.sessions[0]?.sessionId, 'sess_codex_001')
    assert.equal(ovDone.filterOptions.sessions[0]?.status, 'completed')

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('worker runtime serves standalone session subagent runs alongside Orca runs without mutating link confidence', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-session-run-test-'))
  try {
    const codexDir = path.join(tmp, 'codex')
    fs.mkdirSync(codexDir, { recursive: true })
    const now = Date.now()
    const writeCodex = (fileName: string, id: string, cwd: string, parentId: string | null, title: string, offsetMs: number) => {
      const ts1 = new Date(now - offsetMs).toISOString()
      const ts2 = new Date(now - offsetMs + 10_000).toISOString()
      const metaPayload: Record<string, unknown> = { id, cwd, title }
      if (parentId) metaPayload.parent_thread_id = parentId
      const lines = [
        JSON.stringify({ timestamp: ts1, type: 'session_meta', payload: metaPayload }),
        JSON.stringify({ timestamp: ts1, type: 'turn_context', payload: { model: 'gpt-5', cwd } }),
        JSON.stringify({
          timestamp: ts2,
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 200, total_tokens: 1200 },
              last_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 200, total_tokens: 1200 },
              model_context_window: 200000,
            },
          },
        }),
      ]
      fs.writeFileSync(path.join(codexDir, fileName), lines.join('\n') + '\n', 'utf8')
    }

    writeCodex('solo-root.jsonl', 'sess_solo_root', '/workspace/demo-repo', null, 'Standalone Root', 120_000)
    writeCodex('solo-child.jsonl', 'sess_solo_child', '/workspace/demo-repo', 'sess_solo_root', 'Standalone Child', 100_000)
    writeCodex('orca-root.jsonl', 'sess_orca_root', '/workspace/demo-repo', null, 'Orca Root', 90_000)
    writeCodex('orca-child.jsonl', 'sess_orca_child', '/workspace/demo-repo', 'sess_orca_root', 'Orca Child', 80_000)
    writeCodex('other-root.jsonl', 'sess_other_root', '/workspace/other-repo', null, 'Other Root', 70_000)
    writeCodex('other-child.jsonl', 'sess_other_child', '/workspace/other-repo', 'sess_other_root', 'Other Child', 60_000)

    let runShowCalls = 0
    const host = mockHost({
      settings: { historyDays: 14, spacePollIntervalSec: 60 },
      results: {
        'workspace.list': () => ({
          workspaces: [{ id: 'p::/workspace/demo-repo', kind: 'worktree', name: 'demo-repo', path: '/workspace/demo-repo', branch: 'main', hostId: 'local' }],
          truncated: false,
        }),
        'workspace.readContext': () => ({ workspaceId: 'p::/workspace/demo-repo', branch: 'main', displayName: 'demo-repo', terminals: [] }),
        'statusBar.update': () => ({ ok: true }),
      },
    })
    const cli = new OrcaCliCollector(async (args) => {
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { ok: true, result: { worktrees: [{ id: 'p::/workspace/demo-repo', path: '/workspace/demo-repo', displayName: 'demo-repo', branch: 'main' }] } }
      }
      if (args[1] === 'run-list') return { ok: true, result: { runs: [{ id: 'run_w1', objective: 'Orca Run', created_at: new Date(now - 95_000).toISOString(), updated_at: new Date(now - 75_000).toISOString() }], nextCursor: null } }
      if (args[1] === 'worker-list') {
        return {
          ok: true,
          result: {
            workers: [{ dispatchId: 'ctx_w1', taskId: 'task_w1', runId: 'run_w1', agentTerminalHandle: 't_w1', workerState: 'settled', projection: { workspace: { id: 'p::/workspace/demo-repo' }, provider: { id: 'codex' } } }],
            page: { hasMore: false, nextCursor: null },
          },
        }
      }
      if (args[1] === 'run-show') {
        runShowCalls++
        return { ok: false, error: 'run-show must not be called for session:* runs' }
      }
      return { ok: true, result: {} }
    })
    const emptySpace = new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '' }))

    let disposeRuntime: (() => void) | null = null
    const worker = await mountWorker(
      {
        default(orca) {
          const runtime = createWorkerRuntime(orca, {
            roots: {
              codexDir,
              piDir: path.join(tmp, 'missing-pi'),
              agyOrcaDir: path.join(tmp, 'missing-agy'),
              agyGeminiDir: path.join(tmp, 'missing-gem'),
            },
            cli,
            worktreeSpace: emptySpace,
            disableTimer: true,
          })
          disposeRuntime = () => runtime.dispose()
        },
        deactivate() {
          disposeRuntime?.()
        },
      },
      { host }
    )

    // Bind sess_orca_root to Orca run_w1 via hooks
    await worker.hooks.fire('agent.prompt.before', { agent: 'codex', terminalId: 't_w1', prompt: 'run_w1 task_w1 ctx_w1', inputKind: 'orchestration' as const })
    await worker.emit('agent.status.changed', { workspaceId: null, paneKey: 'p_w1', terminalId: 't_w1', state: 'done', receivedAt: now, sessionId: 'sess_orca_root' })

    const wsRuns = (await worker.request('insight.runs', { scope: 'workspace' })) as {
      totalRunsCount: number
      runs: Array<{ runId: string; source?: string; subagentCount?: number }>
    }
    assert.equal(wsRuns.totalRunsCount, 3) // run_w1 + session:sess_solo_root + session:sess_other_root (orca_root excluded)
    assert.deepEqual(
      wsRuns.runs.map((r) => [r.runId, r.source]).sort(),
      [
        ['run_w1', 'orca'],
        ['session:sess_solo_root', 'session'],
      ]
    )

    const sessionGraph = (await worker.request('insight.runGraph', { runId: 'session:sess_solo_root' })) as {
      run: { runId: string; source?: string; provider?: string }
      summary: { subagentCount: number; tokens: number }
      timeline: { lanes: Array<{ nodeId: string; kind: string; depth?: number; parentLaneId?: string | null }> }
    }
    assert.equal(runShowCalls, 0)
    assert.equal(sessionGraph.run.runId, 'session:sess_solo_root')
    assert.equal(sessionGraph.run.source, 'session')
    assert.equal(sessionGraph.run.provider, 'codex')
    assert.equal('presetId' in sessionGraph, false)
    assert.equal('retrospective' in sessionGraph, false)
    assert.equal(sessionGraph.summary.subagentCount, 1)
    assert.equal(sessionGraph.timeline.lanes.length, 2)
    assert.ok(sessionGraph.timeline.lanes.some((l) => l.nodeId === 'sub:codex:sess_solo_child' && l.depth === 1 && l.parentLaneId === 'run:session:sess_solo_root'))

    // Standalone sessions MUST remain unlinked in insight.sessions after opening their runGraph
    const sessList = (await worker.request('insight.sessions', { scope: 'workspace' })) as {
      items: Array<{ sessionId: string; confidence: string }>
    }
    const solo = sessList.items.find((s) => s.sessionId === 'sess_solo_root')
    assert.ok(solo)
    assert.equal(solo!.confidence, 'unlinked')

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('worker runtime serves insight.pricing, insight.refreshPricing, and live pricingOverridesJson updates', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-pricing-worker-'))
  try {
    const codexDir = path.join(tmp, 'codex')
    fs.mkdirSync(codexDir, { recursive: true })
    fs.copyFileSync(path.join(FIXTURES, 'codex-session.jsonl'), path.join(codexDir, 'c1.jsonl'))

    const mockSettings: Record<string, unknown> = {
      historyDays: 14,
      spacePollIntervalSec: 60,
      pricingAutoSync: true,
      pricingOverridesJson: '{}',
    }
    const host = mockHost({
      settings: mockSettings,
      results: {
        'settings.get': () => ({ settings: { ...mockSettings } }),
        'settings.set': (p: unknown) => {
          const rec = p as { key: string; value: unknown }
          mockSettings[rec.key] = rec.value
          return { ok: true }
        },
        'workspace.list': () => ({ workspaces: [], truncated: false }),
        'workspace.readContext': () => null,
        'statusBar.update': () => ({ ok: true }),
      },
    })

    const mockCatalog = new PricingCatalogManager({
      fetchImpl: (async (url: string | URL | Request) => {
        if (String(url).includes('models.dev')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              openai: {
                models: {
                  'demo-gpt': { cost: { input: 10, output: 50, cache_read: 1 } },
                },
              },
            }),
          } as unknown as Response
        }
        return { ok: false, status: 503, json: async () => ({}) } as unknown as Response
      }) as typeof fetch,
    })

    let disposeRuntime: (() => void) | null = null
    const worker = await mountWorker(
      {
        default(orca) {
          const runtime = createWorkerRuntime(orca, {
            roots: {
              codexDir,
              piDir: path.join(tmp, 'missing-pi'),
              agyOrcaDir: path.join(tmp, 'missing-agy'),
              agyGeminiDir: path.join(tmp, 'missing-gem'),
            },
            cli: new OrcaCliCollector(async () => ({ ok: true, result: { worktrees: [], runs: [], workers: [] } })),
            worktreeSpace: new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '' })),
            pricingCatalog: mockCatalog,
            disableTimer: true,
            disablePricingSync: true,
          })
          disposeRuntime = () => runtime.dispose()
        },
        deactivate() {
          disposeRuntime?.()
        },
      },
      { host }
    )

    const before = (await worker.request('insight.pricing')) as {
      unmatchedCount: number
      detectedModels: Array<{ model: string; matchKind: string; estimatedCostUsd: number | null }>
    }
    assert.equal(before.unmatchedCount, 1)
    assert.equal(before.detectedModels[0].model, 'demo-gpt-high')
    assert.equal(before.detectedModels[0].matchKind, 'unmatched')

    const refreshed = (await worker.request('insight.refreshPricing', { force: true })) as {
      unmatchedCount: number
      sources: string[]
      detectedModels: Array<{ model: string; matchKind: string; estimatedCostUsd: number | null }>
    }
    assert.equal(refreshed.unmatchedCount, 0)
    assert.ok(refreshed.sources.includes('models.dev'))
    assert.ok(typeof refreshed.detectedModels[0].estimatedCostUsd === 'number' && refreshed.detectedModels[0].estimatedCostUsd > 0)

    mockSettings.pricingOverridesJson = JSON.stringify({ 'demo-gpt-high': { input: 100, output: 200 } })
    await worker.request('insight.refresh', { force: false })
    const afterOv = (await worker.request('insight.pricing')) as {
      detectedModels: Array<{ model: string; matchKind: string; inputRate: number | null }>
    }
    assert.equal(afterOv.detectedModels[0].matchKind, 'override_exact')
    assert.equal(afterOv.detectedModels[0].inputRate, 100)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('worker runtime serves project/workspace catalog, project scope, tokenActivity, date ranges, and preserves IndexStore cache on expansion', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-catalog-test-'))
  try {
    const codexDir = path.join(tmp, 'codex')
    fs.mkdirSync(codexDir, { recursive: true })
    const now = Date.now()
    const yday = now - 24 * 3_600_000
    const d20 = now - 20 * 86_400_000
    const mkLine = (ts: number, cwd: string, sid: string, inp: number, out: number) =>
      [
        JSON.stringify({
          timestamp: new Date(ts).toISOString(),
          type: 'session_meta',
          payload: { id: sid, cwd, branch: 'main' },
        }),
        JSON.stringify({
          timestamp: new Date(ts + 1000).toISOString(),
          type: 'turn_context',
          payload: { model: 'gpt-5' },
        }),
        JSON.stringify({
          timestamp: new Date(ts + 2000).toISOString(),
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: inp, cached_input_tokens: 0, output_tokens: out, total_tokens: inp + out },
              last_token_usage: { input_tokens: inp, cached_input_tokens: 0, output_tokens: out, total_tokens: inp + out },
            },
          },
        }),
      ].join('\n') + '\n'

    const f1 = path.join(codexDir, 'ws-a.jsonl')
    const f2 = path.join(codexDir, 'ws-b.jsonl')
    const f3 = path.join(codexDir, 'ws-old.jsonl')
    fs.writeFileSync(f1, mkLine(now - 60_000, '/projects/alpha/main', 's_alpha_1', 1000, 100))
    fs.writeFileSync(f2, mkLine(yday, '/projects/alpha/feat', 's_alpha_2', 2000, 200))
    fs.writeFileSync(f3, mkLine(d20, '/projects/beta/main', 's_beta_old', 3000, 300))
    fs.utimesSync(f3, d20 / 1000, d20 / 1000)

    // Verify IndexStore preserves cache entries on history window expansion
    const directStore = new IndexStore({
      codexDir,
      piDir: path.join(tmp, 'missing-pi'),
      agyOrcaDir: path.join(tmp, 'missing-agy'),
      agyGeminiDir: path.join(tmp, 'missing-gem'),
    })
    const scan14 = await directStore.refresh(14)
    assert.equal(scan14.fileCount, 2)
    const scan30 = await directStore.refresh(30)
    assert.equal(scan30.fileCount, 3)
    assert.equal(scan30.cacheHits, 2, 'Expected 2 warm entries to stay cached when expanding 14d -> 30d')
    assert.equal(directStore.indexedDays, 30)

    const host = mockHost({
      settings: { historyDays: 14, language: 'en' },
      results: {
        'workspace.readContext': () => ({
          workspaceId: 'ws_alpha_main',
          branch: 'main',
          displayName: 'alpha-main',
          terminals: [],
        }),
        'project.list': () => ({
          projects: [
            { id: 'proj_alpha', name: 'Alpha', kind: 'git', hostId: 'local', path: '/projects/alpha' },
            { id: 'proj_beta', name: 'Beta', kind: 'git', hostId: 'local', path: '/projects/beta' },
          ],
          truncated: false,
        }),
        'workspace.list': () => ({
          workspaces: [
            {
              id: 'ws_alpha_main',
              kind: 'worktree',
              name: 'alpha-main',
              projectId: 'proj_alpha',
              project: 'Alpha',
              path: '/projects/alpha/main',
              branch: 'main',
              hostId: 'local',
              status: { state: 'working', unread: false, terminalCount: 2, lastActivityAt: now },
            },
            {
              id: 'ws_alpha_feat',
              kind: 'worktree',
              name: 'alpha-feat',
              projectId: 'proj_alpha',
              project: 'Alpha',
              path: '/projects/alpha/feat',
              branch: 'feat/ui',
              hostId: 'local',
              status: { state: 'done', unread: false, terminalCount: 1, lastActivityAt: yday },
            },
            {
              id: 'ws_beta_main',
              kind: 'worktree',
              name: 'beta-main',
              projectId: 'proj_beta',
              project: 'Beta',
              path: '/projects/beta/main',
              branch: 'main',
              hostId: 'local',
            },
          ],
          truncated: false,
        }),
        'statusBar.update': () => ({ ok: true }),
      },
    })

    let disposeRuntime: (() => void) | null = null
    const worker = await mountWorker(
      {
        default(orca) {
          const runtime = createWorkerRuntime(orca, {
            roots: {
              codexDir,
              piDir: path.join(tmp, 'missing-pi'),
              agyOrcaDir: path.join(tmp, 'missing-agy'),
              agyGeminiDir: path.join(tmp, 'missing-gem'),
            },
            cli: new OrcaCliCollector(async () => ({ ok: true, result: { worktrees: [], runs: [], workers: [] } })),
            worktreeSpace: new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '' })),
            disableTimer: true,
            disablePricingSync: true,
          })
          disposeRuntime = () => runtime.dispose()
        },
        deactivate() {
          disposeRuntime?.()
        },
      },
      { host }
    )

    const cat = (await worker.request('insight.catalog')) as {
      activeProjectId: string | null
      activeWorkspacePath: string | null
      projects: Array<{ id: string; workspaceCount: number; activeCount: number }>
      workspaces: Array<{ id: string; projectId: string; statusState: string | null; isActive: boolean }>
    }
    assert.equal(cat.activeProjectId, 'proj_alpha')
    assert.equal(cat.activeWorkspacePath, '/projects/alpha/main')
    const alphaProj = cat.projects.find((p) => p.id === 'proj_alpha')
    assert.ok(alphaProj && alphaProj.workspaceCount === 2 && alphaProj.activeCount === 1)
    assert.ok(cat.workspaces.find((w) => w.id === 'ws_alpha_main')?.isActive)
    assert.equal(cat.workspaces.find((w) => w.id === 'ws_alpha_main')?.statusState, 'working')

    const ovProj = (await worker.request('insight.overview', {
      scope: 'project',
      projectId: 'proj_alpha',
      dateRange: '7d',
      tzOffsetMin: 0,
    })) as { scope: string; kpis: { totalTokens: number; requestCount: number }; activity?: { totalTokens: number } }
    assert.equal(ovProj.scope, 'project')
    assert.equal(ovProj.kpis.totalTokens, 3300)
    assert.equal(ovProj.kpis.requestCount, 2)
    assert.equal(ovProj.activity?.totalTokens, 3300)

    const ovExplicitWs = (await worker.request('insight.overview', {
      scope: 'workspace',
      workspacePath: '/projects/alpha/feat',
      dateRange: '7d',
      tzOffsetMin: 0,
    })) as { kpis: { totalTokens: number; requestCount: number } }
    assert.equal(ovExplicitWs.kpis.totalTokens, 2200)
    assert.equal(ovExplicitWs.kpis.requestCount, 1)

    const act30 = (await worker.request('insight.tokenActivity', {
      scope: 'all',
      range: '30d',
      tzOffsetMin: 0,
    })) as { totalTokens: number; totalRequests: number; expandingHistory: boolean; indexedDays: number }
    assert.equal(act30.expandingHistory, false)
    assert.ok(act30.indexedDays >= 31)
    assert.equal(act30.totalTokens, 6600)
    assert.equal(act30.totalRequests, 3)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('worker runtime retains removed workspace data in Project Overview by default and supports auto-clean and manual cleanupStorage', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-global-worker-'))
  try {
    const codexDir = path.join(tmp, 'codex')
    const dataDir = path.join(tmp, 'global-data')
    const wsMain = path.join(tmp, 'proj-alpha', 'main')
    const wsGone = path.join(tmp, 'proj-alpha', 'gone')
    fs.mkdirSync(codexDir, { recursive: true })
    fs.mkdirSync(wsMain, { recursive: true })
    const now = Date.now()
    const d12 = now - 12 * 86_400_000
    const mkLine = (ts: number, cwd: string, sid: string, inp: number, out: number) =>
      [
        JSON.stringify({ timestamp: new Date(ts).toISOString(), type: 'session_meta', payload: { id: sid, cwd, branch: 'main' } }),
        JSON.stringify({ timestamp: new Date(ts + 1000).toISOString(), type: 'turn_context', payload: { model: 'gpt-5' } }),
        JSON.stringify({
          timestamp: new Date(ts + 2000).toISOString(),
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: inp, cached_input_tokens: 0, output_tokens: out, total_tokens: inp + out },
              last_token_usage: { input_tokens: inp, cached_input_tokens: 0, output_tokens: out, total_tokens: inp + out },
            },
          },
        }),
      ].join('\n') + '\n'

    fs.writeFileSync(path.join(codexDir, 'main.jsonl'), mkLine(now - 60_000, wsMain, 's_main', 1000, 100))
    const goneFile = path.join(codexDir, 'gone.jsonl')
    fs.writeFileSync(goneFile, mkLine(now - 120_000, wsGone, 's_gone', 2000, 200))
    const oldFile = path.join(codexDir, 'old.jsonl')
    fs.writeFileSync(oldFile, mkLine(d12, wsMain, 's_old', 3000, 300))
    fs.utimesSync(oldFile, d12 / 1000, d12 / 1000)

    const liveWorkspaces = [
      {
        id: 'ws_main',
        kind: 'worktree' as const,
        name: 'main',
        projectId: 'proj_a',
        project: 'Alpha',
        path: wsMain,
        branch: 'main',
        hostId: 'local',
      },
      {
        id: 'ws_gone',
        kind: 'worktree' as const,
        name: 'gone',
        projectId: 'proj_a',
        project: 'Alpha',
        path: wsGone,
        branch: 'feat/gone',
        hostId: 'local',
      },
    ]

    const host = mockHost({
      settings: { historyDays: 14, language: 'en', globalStorageEnabled: true, cleanupOnRemove: false },
      results: {
        'workspace.readContext': () => ({ workspaceId: 'ws_main', branch: 'main', displayName: 'main', terminals: [] }),
        'project.list': () => ({
          projects: [{ id: 'proj_a', name: 'Alpha', kind: 'git', hostId: 'local', path: path.join(tmp, 'proj-alpha') }],
          truncated: false,
        }),
        'workspace.list': () => ({ workspaces: liveWorkspaces, truncated: false }),
        'statusBar.update': () => ({ ok: true }),
      },
    })

    let disposeRuntime: (() => void) | null = null
    const worker = await mountWorker(
      {
        default(orca) {
          const runtime = createWorkerRuntime(orca, {
            roots: {
              codexDir,
              piDir: path.join(tmp, 'missing-pi'),
              agyOrcaDir: path.join(tmp, 'missing-agy'),
              agyGeminiDir: path.join(tmp, 'missing-gem'),
            },
            dataDir,
            cli: new OrcaCliCollector(async () => ({ ok: true, result: { worktrees: [], runs: [], workers: [] } })),
            worktreeSpace: new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '' })),
            disableTimer: true,
            disablePricingSync: true,
          })
          disposeRuntime = () => runtime.dispose()
        },
        deactivate() {
          disposeRuntime?.()
        },
      },
      { host }
    )

    // Initial stats show all 3 archived sessions; wsGone is still in liveWorkspaces so missingWorkspaceCount is 0
    const st0 = (await worker.request('insight.storage')) as {
      globalStorageEnabled: boolean
      cleanupOnRemove: boolean
      archivedSessions: number
      missingWorkspaceCount: number
      totalBytes: number
    }
    assert.equal(st0.globalStorageEnabled, true)
    assert.equal(st0.cleanupOnRemove, false)
    assert.equal(st0.archivedSessions, 3)
    assert.equal(st0.missingWorkspaceCount, 0)
    assert.ok(st0.totalBytes > 0)

    // Remove wsGone from live list & emit workspace.removed with cleanupOnRemove=false
    liveWorkspaces.splice(1, 1)
    fs.rmSync(goneFile, { force: true })
    await worker.emit('workspace.removed', { workspaceId: 'ws_gone', kind: 'worktree', path: wsGone })

    const stAfterRm = (await worker.request('insight.storage')) as { missingWorkspaceCount: number; archivedSessions: number }
    assert.equal(stAfterRm.archivedSessions, 3)
    assert.equal(stAfterRm.missingWorkspaceCount, 1)

    // Project Overview MUST retain deleted worktree's 2200 tokens!
    const ovRetained = (await worker.request('insight.overview', {
      scope: 'project',
      projectId: 'proj_a',
      dateRange: '30d',
      tzOffsetMin: 0,
    })) as { kpis: { totalTokens: number } }
    assert.equal(ovRetained.kpis.totalTokens, 1100 + 2200 + 3300)

    // Clean missing workspaces manually
    const cMiss = (await worker.request('insight.cleanupStorage', { mode: 'missing_workspaces' })) as {
      removedSessions: number
      stats: { archivedSessions: number; missingWorkspaceCount: number }
    }
    assert.equal(cMiss.removedSessions, 1)
    assert.equal(cMiss.stats.archivedSessions, 2)
    assert.equal(cMiss.stats.missingWorkspaceCount, 0)

    // Clean older than 7d removes s_old (12d old)
    const c7 = (await worker.request('insight.cleanupStorage', { mode: 'older_than_7d' })) as {
      removedSessions: number
      stats: { archivedSessions: number }
    }
    assert.equal(c7.removedSessions, 1)
    assert.equal(c7.stats.archivedSessions, 1)

    // Clean all clears remaining s_main
    const cAll = (await worker.request('insight.cleanupStorage', { mode: 'all' })) as {
      removedSessions: number
      stats: { archivedSessions: number }
    }
    assert.equal(cAll.removedSessions, 1)
    assert.equal(cAll.stats.archivedSessions, 0)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('OrcaCliCollector validates completed snapshot cache by updated_at and roundtrips persisted snapshots', async () => {
  let runShowCalls = 0
  let serverUpdatedAt = '2026-12-30T10:00:00Z'
  const collector1 = new OrcaCliCollector(async (args) => {
    if (args[0] === 'orchestration' && args[1] === 'run-show') {
      runShowCalls++
      return {
        ok: true,
        result: { run: { id: 'run_done', objective: 'Done Run', updated_at: serverUpdatedAt } },
      }
    }
    if (args[0] === 'orchestration' && args[1] === 'task-list') {
      return { ok: true, result: { tasks: [] } }
    }
    if (args[0] === 'orchestration' && args[1] === 'gate-list') {
      return { ok: true, result: { gates: [] } }
    }
    if (args[0] === 'orchestration' && args[1] === 'worker-list') {
      return { ok: true, result: { workers: [], page: { hasMore: false, nextCursor: null } } }
    }
    if (args[0] === 'orchestration' && args[1] === 'inbox') {
      return { ok: true, result: { messages: [] } }
    }
    return { ok: true, result: {} }
  })

  await collector1.getRunSnapshot('run_done', false, { expectedUpdatedAt: serverUpdatedAt })
  assert.equal(runShowCalls, 1)

  // Matching updated_at only probes task-list, skipping run-show.
  await collector1.getRunSnapshot('run_done', false, { expectedUpdatedAt: serverUpdatedAt })
  assert.equal(runShowCalls, 1)

  // Export and import into a fresh collector (at=0 forces updated_at validation)
  const exported = collector1.exportCompletedSnapshots()
  assert.equal(exported.entries.length, 1)
  const collector2 = new OrcaCliCollector(async (args) => {
    if (args[0] === 'orchestration' && args[1] === 'run-show') {
      runShowCalls++
      return {
        ok: true,
        result: { run: { id: 'run_done', objective: 'Updated Run', updated_at: serverUpdatedAt } },
      }
    }
    if (args[0] === 'orchestration' && args[1] === 'task-list') return { ok: true, result: { tasks: [] } }
    if (args[0] === 'orchestration' && args[1] === 'gate-list') return { ok: true, result: { gates: [] } }
    if (args[0] === 'orchestration' && args[1] === 'worker-list') {
      return { ok: true, result: { workers: [], page: { hasMore: false, nextCursor: null } } }
    }
    if (args[0] === 'orchestration' && args[1] === 'inbox') return { ok: true, result: { messages: [] } }
    return { ok: true, result: {} }
  })
  assert.equal(collector2.importCompletedSnapshots(exported), 1)

  // A disk-imported snapshot with unchanged live tasks also skips run-show.
  const hitSnap = await collector2.getRunSnapshot('run_done', false, { expectedUpdatedAt: serverUpdatedAt })
  assert.equal(hitSnap.run.objective, 'Done Run')
  assert.equal(runShowCalls, 1)

  // Changed updated_at invalidates snapshot and refetches
  serverUpdatedAt = '2026-12-30T11:00:00Z'
  const freshSnap = await collector2.getRunSnapshot('run_done', false, { expectedUpdatedAt: serverUpdatedAt })
  assert.equal(freshSnap.run.objective, 'Updated Run')
  assert.equal(runShowCalls, 2)
})

test('IndexStore.seedFromArchive skips unchanged files and safely full-reparses when seeded file grows without carry', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-seed-'))
  try {
    const codexDir = path.join(tmp, 'codex')
    const missing = path.join(tmp, 'missing')
    fs.mkdirSync(codexDir, { recursive: true })
    const cPath = path.join(codexDir, 'c1.jsonl')
    const nowIso = new Date().toISOString()
    const baseLines = [
      JSON.stringify({ timestamp: nowIso, type: 'session_meta', payload: { id: 'seed_s1', cwd: '/workspace/s', git: { branch: 'main' } } }),
      JSON.stringify({ timestamp: nowIso, type: 'turn_context', payload: { model: 'gpt-5', cwd: '/workspace/s' } }),
      JSON.stringify({
        timestamp: nowIso,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 0, total_tokens: 1100 },
            last_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 0, total_tokens: 1100 },
          },
        },
      }),
    ]
    fs.writeFileSync(cPath, baseLines.join('\n') + '\n', 'utf8')

    const s1 = new IndexStore({ codexDir, piDir: missing, agyOrcaDir: missing, agyGeminiDir: missing })
    await s1.refresh(14)
    const parsed = s1.getFiles()[0]
    assert.ok(parsed)
    const { codexCarry: _drop, ...stripped } = parsed

    // Seed a fresh store with stripped archive entry -> refresh hits cache (0 reparsed)
    const s2 = new IndexStore({ codexDir, piDir: missing, agyOrcaDir: missing, agyGeminiDir: missing })
    assert.equal(s2.seedFromArchive([stripped]), 1)
    const rHit = await s2.refresh(14)
    assert.equal(rHit.cacheHits, 1)
    assert.equal(rHit.reparsedFiles, 0)
    assert.equal(rHit.appendedFiles, 0)

    // Grow file on disk -> lacks carry, so store must full-reparse cleanly and mark reset
    const extraLine = JSON.stringify({
      timestamp: new Date(Date.now() + 1000).toISOString(),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 2500, cached_input_tokens: 0, output_tokens: 300, reasoning_output_tokens: 0, total_tokens: 2800 },
          last_token_usage: { input_tokens: 1500, cached_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 0, total_tokens: 1700 },
        },
      },
    })
    fs.appendFileSync(cPath, extraLine + '\n', 'utf8')
    const rGrow = await s2.refresh(14)
    assert.equal(rGrow.appendedFiles, 0)
    assert.equal(rGrow.reparsedFiles, 1)
    assert.equal(s2.getFiles()[0].requests.length, 2)
    assert.ok(s2.getFiles()[0].codexCarry)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('insight.sessions returns quickly on slow cold link resolution and emits insight.updated(links) when resolved', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-sess-fast-'))
  try {
    const codexDir = path.join(tmp, 'codex')
    const missing = path.join(tmp, 'missing')
    fs.mkdirSync(codexDir, { recursive: true })
    const nowMs = Date.now()
    const iso = new Date(nowMs - 60_000).toISOString()
    fs.writeFileSync(
      path.join(codexDir, 'c1.jsonl'),
      [
        JSON.stringify({ timestamp: iso, type: 'session_meta', payload: { id: 'fast_s1', cwd: '/workspace/fast', git: { branch: 'main' } } }),
        JSON.stringify({ timestamp: iso, type: 'turn_context', payload: { model: 'gpt-5', cwd: '/workspace/fast' } }),
        JSON.stringify({
          timestamp: iso,
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 0, total_tokens: 1100 },
              last_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 0, total_tokens: 1100 },
            },
          },
        }),
      ].join('\n') + '\n',
      'utf8'
    )

    let releaseCli: (() => void) | null = null
    const slowGate = new Promise<void>((resolve) => {
      releaseCli = resolve
    })
    const slowCli = new OrcaCliCollector(async (args) => {
      if (args[0] === 'orchestration' && args[1] === 'run-list') {
        await slowGate
        return {
          ok: true,
          result: { runs: [{ id: 'run_slow', objective: 'Slow', updated_at: iso }], nextCursor: null },
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'run-show') {
        return { ok: true, result: { run: { id: 'run_slow', objective: 'Slow', updated_at: iso } } }
      }
      if (args[0] === 'orchestration' && args[1] === 'task-list') {
        return { ok: true, result: { tasks: [{ id: 't_s', run_id: 'run_slow', task_title: 'T', status: 'completed', created_at: iso }] } }
      }
      if (args[0] === 'orchestration' && args[1] === 'dispatch-show') {
        return { ok: true, result: { dispatch: { id: 'ctx_s', task_id: 't_s', run_id: 'run_slow', assignee_orca_session_id: 'fast_s1', dispatched_at: iso } } }
      }
      if (args[0] === 'orchestration' && args[1] === 'gate-list') return { ok: true, result: { gates: [] } }
      if (args[0] === 'orchestration' && args[1] === 'worker-list') return { ok: true, result: { workers: [], page: { hasMore: false, nextCursor: null } } }
      if (args[0] === 'orchestration' && args[1] === 'inbox') return { ok: true, result: { messages: [] } }
      return { ok: true, result: { worktrees: [] } }
    })

    const host = mockHost({
      'workspace.list': { workspaces: [] },
      'workspace.readContext': { workspaceId: 'w::/workspace/fast', branch: 'main', displayName: 'fast' },
    })
    let disposeRuntime: (() => void) | null = null
    const worker = await mountWorker(
      {
        default(orca) {
          const runtime = createWorkerRuntime(orca, {
            roots: { codexDir, piDir: missing, agyOrcaDir: missing, agyGeminiDir: missing },
            dataDir: null,
            cli: slowCli,
            worktreeSpace: new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '' })),
            disableTimer: true,
            disablePricingSync: true,
          })
          disposeRuntime = () => runtime.dispose()
        },
        deactivate() {
          disposeRuntime?.()
        },
      },
      { host }
    )

    const t0 = Date.now()
    const prov = (await worker.request('insight.sessions', { scope: 'all', dateRange: '7d' })) as {
      items: Array<{ sessionId: string; confidence: string }>
    }
    const elapsed = Date.now() - t0
    assert.ok(elapsed < 1000, `Expected non-blocking sessions fast path, took ${elapsed}ms`)
    assert.equal(prov.items.length, 1)
    assert.equal(prov.items[0].confidence, 'unlinked')

    releaseCli!()
    await waitForPost(worker, (p) => {
      if (p.event !== 'insight.updated') return false
      const payload = p.payload as { reason?: string; requestsChanged?: boolean } | undefined
      return payload?.reason === 'links' && payload.requestsChanged === false
    })

    const warm = (await worker.request('insight.sessions', { scope: 'all', dateRange: '7d' })) as {
      items: Array<{ sessionId: string; confidence: string }>
    }
    assert.equal(warm.items[0].confidence, 'exact')

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
