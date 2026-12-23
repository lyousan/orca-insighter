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

    let statusBarPayload: unknown = null
    const host = mockHost({
      settings: { historyDays: 14, pricingOverridesJson: '{}' },
      results: {
        'workspace.list': () => ({ workspaces: [], truncated: false }),
        'workspace.readContext': () => null,
        'statusBar.update': (params: unknown) => {
          statusBarPayload = params
          return { ok: true }
        },
      },
    })

    const mockCli = new OrcaCliCollector(async (args) => {
      if (args[1] === 'run-list') return { ok: true, result: { runs: [{ id: 'run_t1', objective: 'Test Run' }], nextCursor: null } }
      if (args[1] === 'worker-list') {
        return {
          ok: true,
          result: {
            workers: [{ dispatchId: 'ctx_t1', taskId: 'task_t1', runId: 'run_t1', agentTerminalHandle: 't1', workerState: 'settled', projection: { workspace: { id: 'p::/workspace/demo-repo' }, provider: { id: 'codex' } } }],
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
    }
    const serializedBytes = Buffer.byteLength(JSON.stringify(overview), 'utf8')
    assert.ok(serializedBytes < 1_048_576, `overview payload too large: ${serializedBytes}`)
    assert.equal(overview.kpis.sessionCount, 3)
    assert.equal(overview.kpis.requestCount, 6)
    assert.ok(overview.kpis.totalTokens > 0)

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

    const runsRes = (await worker.request('insight.runs')) as { runs: Array<{ runId: string; exactCount: number }> }
    assert.equal(runsRes.runs.length, 1)
    assert.equal(runsRes.runs[0].exactCount, 1)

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
    }
    assert.equal(spaceDisk.diskBytes, 2048 * 1024)

    const statusWithRss = (await worker.request('insight.status')) as { rssMb: number }
    assert.ok(statusWithRss.rssMb > 0)

    const ovCurve = (await worker.request('insight.overview', { scope: 'all' })) as { contextCurve: unknown[] }
    assert.ok(Array.isArray(ovCurve.contextCurve))

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
