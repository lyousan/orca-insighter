import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { OrcaCliCollector } from '../src/worker/collectors/orca-cli'
import { WorktreeSpaceCollector } from '../src/worker/collectors/worktree-space'
import { createWorkerRuntime } from '../src/worker/index'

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
      presetId: string
      retrospective: unknown
    }
    assert.equal(graphRes.summary.exactCount, 1)
    assert.ok(graphRes.summary.tokens > 0)
    assert.equal(graphRes.presetId, 'default')
    assert.equal(graphRes.retrospective, null)

    const bodapiGraph = (await worker.request('insight.runGraph', { runId: 'run_t1', presetMode: 'bodapi' })) as {
      presetId: string
      retrospective: { presetId: string } | null
    }
    assert.equal(bodapiGraph.presetId, 'bodapi')
    assert.equal(bodapiGraph.retrospective?.presetId, 'bodapi')

    const offGraph = (await worker.request('insight.runGraph', { runId: 'run_t1', presetMode: 'off' })) as {
      presetId: string
      retrospective: unknown
    }
    assert.equal(offGraph.presetId, 'default')
    assert.equal(offGraph.retrospective, null)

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
