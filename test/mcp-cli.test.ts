import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { assert, test } from 'orca/testing'
import { runCli } from '../src/cli/cli'
import { InsighterService } from '../src/cli/runtime'
import { createMcpDispatcher, MCP_TOOLS, startStdioMcpServer, type JsonRpcResponse } from '../src/mcp/server'
import { OrcaCliCollector } from '../src/worker/collectors/orca-cli'
import { WorktreeSpaceCollector } from '../src/worker/collectors/worktree-space'

const FIXTURES = path.resolve(process.cwd(), 'test/fixtures')

function assertNoUndefined(value: unknown, p = 'root'): void {
  if (value === undefined) assert.fail(`Unexpected undefined at ${p}`)
  if (!value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoUndefined(v, `${p}[${i}]`))
    return
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    assertNoUndefined(v, `${p}.${k}`)
  }
}

function makeFixtureService(tmp: string): InsighterService {
  const codexDir = path.join(tmp, 'codex')
  const piDir = path.join(tmp, 'pi')
  const agyDir = path.join(tmp, 'agy', 'hash1', 'brain', 'conv1', '.system_generated', 'logs')
  fs.mkdirSync(codexDir, { recursive: true })
  fs.mkdirSync(piDir, { recursive: true })
  fs.mkdirSync(agyDir, { recursive: true })
  fs.copyFileSync(path.join(FIXTURES, 'codex-session.jsonl'), path.join(codexDir, 'c1.jsonl'))
  fs.copyFileSync(path.join(FIXTURES, 'pi-session.jsonl'), path.join(piDir, 'p1.jsonl'))
  fs.copyFileSync(path.join(FIXTURES, 'agy-transcript.jsonl'), path.join(agyDir, 'transcript.jsonl'))

  const mockCli = new OrcaCliCollector(async (args) => {
    if (args[0] === 'worktree' && args[1] === 'list') {
      return {
        ok: true,
        result: {
          worktrees: [
            { id: 'p::/workspace/demo-repo', path: '/workspace/demo-repo', displayName: 'demo-repo', branch: 'main' },
          ],
        },
      }
    }
    if (args[1] === 'run-list') {
      return {
        ok: true,
        result: { runs: [{ id: 'run_m1', objective: '[W4][#1160] MCP Demo Run' }], nextCursor: null },
      }
    }
    if (args[1] === 'worker-list') {
      return {
        ok: true,
        result: {
          workers: [
            {
              dispatchId: 'ctx_m1',
              taskId: 'task_m1',
              runId: 'run_m1',
              workerState: 'settled',
              projection: { workspace: { id: 'p::/workspace/demo-repo' }, provider: { id: 'codex' } },
            },
          ],
          page: { hasMore: false, nextCursor: null },
        },
      }
    }
    if (args[1] === 'run-show') {
      return { ok: true, result: { run: { id: 'run_m1', objective: '[W4][#1160] MCP Demo Run' } } }
    }
    if (args[1] === 'task-list') {
      return {
        ok: true,
        result: {
          tasks: [
            {
              id: 'task_m1',
              run_id: 'run_m1',
              task_title: '[W4][#1160][Implementer] Core',
              status: 'completed',
              created_at: '2026-12-23 05:00:00',
              completed_at: '2026-12-23 05:05:00',
            },
          ],
        },
      }
    }
    if (args[1] === 'dispatch-show') {
      return {
        ok: true,
        result: {
          dispatch: {
            id: 'ctx_m1',
            task_id: 'task_m1',
            run_id: 'run_m1',
            dispatched_at: '2026-12-23 05:00:00',
            completed_at: '2026-12-23 05:05:00',
          },
        },
      }
    }
    if (args[1] === 'gate-list') return { ok: true, result: { gates: [] } }
    return { ok: true, result: {} }
  })

  const mockSpace = new WorktreeSpaceCollector(async (cmd, args) => {
    if (cmd === 'du' && args.includes('-d')) {
      return {
        ok: true,
        stdout: '400\t/workspace/demo-repo/src\n1000\t/workspace/demo-repo\n',
      }
    }
    if (args.includes('rev-parse')) return { ok: true, stdout: 'main\n' }
    if (args.includes('--shortstat')) return { ok: true, stdout: ' 1 file changed, 5 insertions(+), 1 deletion(-)\n' }
    if (args.includes('--porcelain')) return { ok: true, stdout: ' M src/a.ts\n' }
    return { ok: false, stdout: '' }
  })

  return new InsighterService({
    roots: {
      codexDir,
      piDir,
      agyOrcaDir: path.join(tmp, 'agy'),
      agyGeminiDir: path.join(tmp, 'missing-gem'),
    },
    cli: mockCli,
    worktreeSpace: mockSpace,
    defaultWorkspacePath: '/workspace/demo-repo',
    refreshTtlMs: 60_000,
  })
}

test('MCP dispatcher serves initialize, tools/list, all 7 tools, and error envelopes cleanly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-mcp-test-'))
  try {
    const svc = makeFixtureService(tmp)
    const mcp = createMcpDispatcher(svc)

    const init = await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })
    assert.equal(init?.id, 1)
    assert.equal((init?.result as { protocolVersion: string }).protocolVersion, '2025-03-26')

    const notif = await mcp.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' })
    assert.equal(notif, null)

    const ping = await mcp.handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' })
    assert.deepEqual(ping?.result, {})

    const list = await mcp.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
    const tools = (list?.result as { tools: typeof MCP_TOOLS }).tools
    assert.equal(tools.length, 7)
    for (const t of tools) {
      assert.ok(t.name.startsWith('insight_'))
      assert.equal(t.inputSchema.type, 'object')
    }

    const callTool = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name, arguments: args },
      })
      const r = res?.result as { content: Array<{ type: string; text: string }>; isError: boolean }
      return r
    }

    const ov = await callTool('insight_overview', { scope: 'all', agents: ['codex', 'pi'] })
    assert.equal(ov.isError, false)
    const ovData = JSON.parse(ov.content[0].text)
    assert.equal(ovData.kpis.sessionCount, 2)
    assertNoUndefined(ovData)

    const ss = await callTool('insight_sessions', { scope: 'all' })
    assert.equal(ss.isError, false)
    const ssData = JSON.parse(ss.content[0].text)
    assert.equal(ssData.totalMatched, 3)
    assertNoUndefined(ssData)

    const ctx = await callTool('insight_session_context', { sessionId: 'sess_codex_001', provider: 'codex' })
    assert.equal(ctx.isError, false)
    const ctxData = JSON.parse(ctx.content[0].text)
    assert.ok(ctxData.totalEstimatedTokens > 0)
    assert.equal(ctxData.sessionId, 'sess_codex_001')
    assertNoUndefined(ctxData)

    const runs = await callTool('insight_runs', { scope: 'all' })
    assert.equal(runs.isError, false)
    const runsData = JSON.parse(runs.content[0].text)
    assert.equal(runsData.runs[0].runId, 'run_m1')
    assertNoUndefined(runsData)

    const retroCompact = await callTool('insight_run_retro', { runId: 'run_m1' })
    assert.equal(retroCompact.isError, false)
    const retroData = JSON.parse(retroCompact.content[0].text)
    assert.equal('tree' in retroData, false)
    assert.equal(retroData.presetId, 'bodapi')
    assertNoUndefined(retroData)

    const retroFull = await callTool('insight_run_retro', { runId: 'run_m1', includeGraph: true })
    assert.equal(retroFull.isError, false)
    assert.equal('tree' in JSON.parse(retroFull.content[0].text), true)

    const reqs = await callTool('insight_requests', { scope: 'all', limit: 5 })
    assert.equal(reqs.isError, false)
    assert.ok(JSON.parse(reqs.content[0].text).totalMatched >= 4)

    const sp = await callTool('insight_worktree_space', { includeDisk: true })
    assert.equal(sp.isError, false)
    const spData = JSON.parse(sp.content[0].text)
    assert.equal(spData.diskBytes, 1000 * 1024)
    assert.ok(spData.diskBreakdown.length >= 1)
    assertNoUndefined(spData)

    const missing = await callTool('insight_session_context', { sessionId: 'does_not_exist' })
    assert.equal(missing.isError, true)

    const badTool = await callTool('nope')
    assert.equal(badTool.isError, true)

    const unknownMethod = await mcp.handleMessage({ jsonrpc: '2.0', id: 99, method: 'unknown/method' })
    assert.equal(unknownMethod?.error?.code, -32601)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('MCP stdio transport supports both newline-delimited JSON and Content-Length framing', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-mcp-stdio-'))
  try {
    const svc = makeFixtureService(tmp)

    // 1. Newline-delimited JSON
    const in1 = new PassThrough()
    const out1 = new PassThrough()
    let raw1 = ''
    out1.on('data', (c) => { raw1 += c.toString('utf8') })
    const s1 = startStdioMcpServer(svc, { input: in1, output: out1 })
    in1.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n')
    in1.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
    in1.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n')
    await new Promise((r) => setTimeout(r, 30))
    s1.close()
    const lines = raw1.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as JsonRpcResponse)
    assert.equal(lines.length, 2)
    assert.equal(lines[0].id, 1)
    assert.equal(lines[1].id, 2)

    // 2. Content-Length LSP framing (split across chunks)
    const in2 = new PassThrough()
    const out2 = new PassThrough()
    let raw2 = ''
    out2.on('data', (c) => { raw2 += c.toString('utf8') })
    const s2 = startStdioMcpServer(svc, { input: in2, output: out2 })
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' }), 'utf8')
    const frame = Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body])
    in2.write(frame.subarray(0, 12))
    in2.write(frame.subarray(12))
    await new Promise((r) => setTimeout(r, 30))
    s2.close()
    assert.ok(raw2.startsWith('Content-Length: '))
    const sep = raw2.indexOf('\r\n\r\n')
    const parsed = JSON.parse(raw2.slice(sep + 4)) as JsonRpcResponse
    assert.equal(parsed.id, 7)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('runCli serves status, overview, sessions, context, runs, run, requests, space, prompt, and error exits', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-cli-test-'))
  try {
    const svc = makeFixtureService(tmp)

    const status = await runCli(['status', '--json'], { service: svc })
    assert.equal(status.exitCode, 0)
    assert.equal(JSON.parse(status.stdout).indexedFiles, 3)

    const ov = await runCli(['overview', '--scope=all', '--agents', 'codex,pi', '--json'], { service: svc })
    assert.equal(ov.exitCode, 0)
    assert.equal(JSON.parse(ov.stdout).kpis.sessionCount, 2)

    const ovTxt = await runCli(['overview', '--scope', 'all'], { service: svc })
    assert.equal(ovTxt.exitCode, 0)
    assert.ok(ovTxt.stdout.includes('Overview'))

    const sess = await runCli(['sessions', '--scope', 'all', '--json'], { service: svc })
    assert.equal(sess.exitCode, 0)
    assert.equal(JSON.parse(sess.stdout).totalMatched, 3)

    const ctx = await runCli(['context', 'sess_codex_001', '--provider', 'codex', '--json'], { service: svc })
    assert.equal(ctx.exitCode, 0)
    assert.equal(JSON.parse(ctx.stdout).sessionId, 'sess_codex_001')

    const runs = await runCli(['runs', '--scope', 'all', '--json'], { service: svc })
    assert.equal(runs.exitCode, 0)
    assert.equal(JSON.parse(runs.stdout).runs[0].runId, 'run_m1')

    const runCompact = await runCli(['run', 'run_m1', '--json'], { service: svc })
    assert.equal(runCompact.exitCode, 0)
    assert.equal('tree' in JSON.parse(runCompact.stdout), false)

    const runFull = await runCli(['run', 'run_m1', '--full', '--json'], { service: svc })
    assert.equal(runFull.exitCode, 0)
    assert.equal('tree' in JSON.parse(runFull.stdout), true)

    const reqs = await runCli(['requests', '--scope', 'all', '--limit', '2', '--json'], { service: svc })
    assert.equal(reqs.exitCode, 0)
    assert.equal(JSON.parse(reqs.stdout).items.length, 2)

    const sp = await runCli(['space', '--disk', '--json'], { service: svc })
    assert.equal(sp.exitCode, 0)
    assert.equal(JSON.parse(sp.stdout).diskBytes, 1000 * 1024)

    const pr = await runCli(['prompt'], { service: svc })
    assert.equal(pr.exitCode, 0)
    assert.ok(pr.stdout.includes('orca-insighter'))
    assert.ok(pr.stdout.includes('<!-- meta:'))

    const bad = await runCli(['unknown-cmd'], { service: svc })
    assert.equal(bad.exitCode, 1)
    assert.ok(bad.stderr.includes('Unknown command'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
