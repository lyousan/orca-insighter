import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { assert, test } from 'orca/testing'
import { runCli } from '../src/cli/cli'
import { InsighterService } from '../src/cli/runtime'
import { startOfLocalDayUtc } from '../src/domain/activity'
import type { ParsedSessionFile } from '../src/domain/model'
import { createMcpDispatcher, MCP_TOOLS, startStdioMcpServer, type JsonRpcResponse } from '../src/mcp/server'
import type { RunGraphResponse } from '../src/protocol'
import { OrcaCliCollector } from '../src/worker/collectors/orca-cli'
import { WorktreeSpaceCollector } from '../src/worker/collectors/worktree-space'
import { buildSingleRunCoverage } from '../src/worker/link-resolver'
import { GlobalArchiveStore } from '../src/worker/store/global-store'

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

function makeFixtureService(tmp: string, calls?: string[]): InsighterService {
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
    calls?.push(args[1])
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
    if (args.includes('--cached')) return { ok: true, stdout: '' }
    if (args.includes('--numstat') || args.includes('--shortstat')) {
      return { ok: true, stdout: '5\t1\tsrc/a.ts\n 1 file changed, 5 insertions(+), 1 deletion(-)\n' }
    }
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

test('a cold insight_run reuses the requested snapshot while resolving sibling runs', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-mcp-run-'))
  try {
    const calls: string[] = []
    const mcp = createMcpDispatcher(makeFixtureService(tmp, calls))
    const result = await mcp.handleMessage({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'insight_run', arguments: { runId: 'run_m1' } },
    })
    assert.equal((result?.result as { isError: boolean }).isError, false)
    assert.ok(calls.includes('run-list'))
    assert.equal(calls.filter(c => c === 'task-list').length, 1)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('MCP dispatcher serves initialize, tools/list, all 11 read-only tools, and error envelopes cleanly', async () => {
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
    assert.equal(tools.length, 11)
    for (const t of tools) {
      assert.ok(t.name.startsWith('insight_'))
      assert.equal(t.inputSchema.type, 'object')
      assert.ok(!/clean|delete|purge|remove/i.test(t.name), `MCP must stay strictly read-only, got ${t.name}`)
      assert.ok(!/bodapi|run_retro/i.test(t.name), `Legacy tool name must be removed, got ${t.name}`)
      assert.equal(t.annotations?.readOnlyHint, true, `Expected readOnlyHint=true for ${t.name}`)
      assert.equal(t.annotations?.destructiveHint, false, `Expected destructiveHint=false for ${t.name}`)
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

    const cat = await callTool('insight_catalog')
    assert.equal(cat.isError, false)
    const catData = JSON.parse(cat.content[0].text)
    assert.ok(Array.isArray(catData.projects))
    assert.ok(Array.isArray(catData.workspaces))
    assertNoUndefined(catData)

    const ov = await callTool('insight_overview', { scope: 'all', dateRange: 'all', agents: ['codex', 'pi'] })
    assert.equal(ov.isError, false)
    const ovData = JSON.parse(ov.content[0].text)
    assert.equal(ovData.kpis.sessionCount, 2)
    assertNoUndefined(ovData)

    const act = await callTool('insight_activity', { scope: 'all', range: '7d' })
    assert.equal(act.isError, false)
    const actData = JSON.parse(act.content[0].text)
    assert.equal(actData.range, '7d')
    assert.ok(Array.isArray(actData.heatmapBuckets))
    assertNoUndefined(actData)

    const ss = await callTool('insight_sessions', { scope: 'all', dateRange: 'all' })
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

    const runs = await callTool('insight_runs', { scope: 'all', dateRange: 'all' })
    assert.equal(runs.isError, false)
    const runsData = JSON.parse(runs.content[0].text)
    assert.equal(runsData.runs[0].runId, 'run_m1')
    assertNoUndefined(runsData)

    const runCompact = await callTool('insight_run', { runId: 'run_m1', detail: 'compact' })
    assert.equal(runCompact.isError, false)
    const runCompactData = JSON.parse(runCompact.content[0].text)
    assert.equal(runCompactData.run.runId, 'run_m1')
    assert.equal(runCompactData.detail, 'compact')
    assert.equal(runCompactData.tree, undefined)
    assert.ok(Array.isArray(runCompactData.dispatches))
    assert.ok(runCompactData.coverage && runCompactData.coverage.unit === 'dispatch')
    for (const d of runCompactData.dispatches) {
      for (const k of [
        'currentContextUsed',
        'peakContextUsed',
        'contextWindow',
        'usedPct',
        'compactionCount',
        'consecutiveToolErrorMax',
      ]) {
        assert.ok(k in d, `Expected watermark key ${k} on compact dispatch`)
        assert.ok(d[k] === null || typeof d[k] === 'number', `Expected ${k} to be number | null`)
      }
      if (d.sessionId === 'sess_codex_001') {
        assert.equal(d.contextWindow, 200000)
        assert.equal(d.peakContextUsed, 14000)
        assert.ok(typeof d.usedPct === 'number')
      }
    }
    if (runCompactData.run.coordinatorLink?.sessionId) {
      assert.ok('currentContextUsed' in runCompactData.run.coordinatorLink)
      assert.ok('compactionCount' in runCompactData.run.coordinatorLink)
    }
    assertNoUndefined(runCompactData)

    const runFull = await callTool('insight_run', { runId: 'run_m1', detail: 'full' })
    assert.equal(runFull.isError, false)
    const runFullData = JSON.parse(runFull.content[0].text)
    assert.ok(runFullData.tree && runFullData.timeline && Array.isArray(runFullData.edges))
    assertNoUndefined(runFullData)

    const retroRun = await callTool('insight_retro', { subjectType: 'run', runId: 'run_m1', locale: 'en' })
    assert.equal(retroRun.isError, false)
    const retroRunData = JSON.parse(retroRun.content[0].text)
    assert.equal(retroRunData.subject.type, 'run')
    assert.equal(retroRunData.subject.id, 'run_m1')
    assert.ok(Array.isArray(retroRunData.findings))
    assert.ok(Array.isArray(retroRunData.availableDimensions))
    assertNoUndefined(retroRunData)

    const retroSess = await callTool('insight_retro', { subjectType: 'session', sessionId: 'sess_codex_001', locale: 'zh' })
    assert.equal(retroSess.isError, false)
    const retroSessData = JSON.parse(retroSess.content[0].text)
    assert.equal(retroSessData.subject.type, 'session')
    assert.equal(retroSessData.subject.id, 'sess_codex_001')
    assertNoUndefined(retroSessData)

    const retroMd = await callTool('insight_retro', {
      subjectType: 'scope',
      scope: 'all',
      dateRange: 'all',
      format: 'markdown',
      detail: 'full',
      includeAgentPrompt: true,
      locale: 'en',
    })
    assert.equal(retroMd.isError, false)
    assert.ok(retroMd.content[0].text.includes('Retrospective Report'))
    assert.ok(retroMd.content[0].text.includes('Agent Deep-Dive Prompt'))

    const retroScopeJson = await callTool('insight_retro', {
      subjectType: 'scope',
      scope: 'all',
      dateRange: 'all',
    })
    assert.equal(retroScopeJson.isError, false)
    const retroScopeData = JSON.parse(retroScopeJson.content[0].text)
    assert.equal(retroScopeData.subject.type, 'scope')
    assert.ok(retroScopeData.facts.sessionCount >= 1, `Expected scope retro to match sessions, got ${retroScopeData.facts.sessionCount}`)
    assert.ok(retroScopeData.facts.totalTokens > 0, `Expected scope retro totalTokens > 0, got ${retroScopeData.facts.totalTokens}`)
    assert.ok(retroScopeData.subject.startedAt !== null && retroScopeData.subject.endedAt !== null)
    assertNoUndefined(retroScopeData)

    const reqs = await callTool('insight_requests', { scope: 'all', dateRange: 'all', limit: 5 })
    assert.equal(reqs.isError, false)
    assert.ok(JSON.parse(reqs.content[0].text).totalMatched >= 4)

    const sp = await callTool('insight_worktree_space', { includeDisk: true })
    assert.equal(sp.isError, false)
    const spData = JSON.parse(sp.content[0].text)
    assert.equal(spData.diskBytes, 1000 * 1024)
    assert.ok(spData.diskBreakdown.length >= 1)
    assert.ok(Array.isArray(spData.changeBreakdown) && spData.changeBreakdown.length >= 1)
    assert.equal(spData.changeBreakdown[0].key, 'source')
    assert.ok(Array.isArray(spData.changeTree) && spData.changeTree.length >= 1)
    assert.equal(spData.changeTree[0].relPath, 'src')
    assertNoUndefined(spData)

    const st = await callTool('insight_storage')
    assert.equal(st.isError, false)
    const stData = JSON.parse(st.content[0].text)
    assert.equal(stData.archivedSessions, 0)
    assertNoUndefined(stData)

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

test('runCli serves catalog, status, overview, activity, sessions, context, runs, run, requests, space, storage, prompt, and error exits', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-cli-test-'))
  try {
    const svc = makeFixtureService(tmp)

    const status = await runCli(['status', '--json'], { service: svc })
    assert.equal(status.exitCode, 0)
    assert.equal(JSON.parse(status.stdout).indexedFiles, 3)

    const cat = await runCli(['catalog', '--json'], { service: svc })
    assert.equal(cat.exitCode, 0)
    assert.ok(Array.isArray(JSON.parse(cat.stdout).workspaces))

    const ov = await runCli(['overview', '--scope=all', '--range', 'all', '--agents', 'codex,pi', '--json'], { service: svc })
    assert.equal(ov.exitCode, 0)
    assert.equal(JSON.parse(ov.stdout).kpis.sessionCount, 2)

    const ovTxt = await runCli(['overview', '--scope', 'all', '--range', 'all'], { service: svc })
    assert.equal(ovTxt.exitCode, 0)
    assert.ok(ovTxt.stdout.includes('Overview'))
    assert.ok(ovTxt.stdout.includes('Activity'))

    const act = await runCli(['activity', '--range', '7d', '--scope', 'all', '--json'], { service: svc })
    assert.equal(act.exitCode, 0)
    assert.equal(JSON.parse(act.stdout).range, '7d')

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
    const runCompactJson = JSON.parse(runCompact.stdout)
    assert.equal(runCompactJson.detail, 'compact')
    assert.equal('coverage' in runCompactJson, true)
    assert.equal('dispatches' in runCompactJson, true)
    assert.equal('tree' in runCompactJson, false)

    const runFull = await runCli(['run', 'run_m1', '--full', '--json'], { service: svc })
    assert.equal(runFull.exitCode, 0)
    const runFullJson = JSON.parse(runFull.stdout)
    assert.equal(runFullJson.detail, 'full')
    assert.equal('tree' in runFullJson, true)

    const runDetailFull = await runCli(['run', 'run_m1', '--detail', 'full', '--json'], { service: svc })
    assert.equal(runDetailFull.exitCode, 0)
    const runDetailFullJson = JSON.parse(runDetailFull.stdout)
    assert.equal(runDetailFullJson.detail, 'full')
    assert.equal('tree' in runDetailFullJson, true)

    const sessIds = (JSON.parse(sess.stdout).items as Array<{ sessionId: string }>).slice(0, 2).map((s) => s.sessionId)
    assert.equal(sessIds.length, 2)
    const reqsMulti = await runCli(['requests', '--sessions', sessIds.join(','), '--scope', 'all', '--json'], { service: svc })
    assert.equal(reqsMulti.exitCode, 0)
    const reqsMultiJson = JSON.parse(reqsMulti.stdout) as { items: Array<{ sessionId: string }>; totalMatched: number }
    assert.ok(reqsMultiJson.totalMatched >= 2)
    assert.ok(reqsMultiJson.items.every((r) => sessIds.includes(r.sessionId)))

    const sessTxt = await runCli(['sessions', '--scope', 'all'], { service: svc })
    assert.equal(sessTxt.exitCode, 0)
    assert.ok(sessTxt.stdout.includes('Sessions ('))

    const ctxTxt = await runCli(['context', 'sess_codex_001', '--provider', 'codex'], { service: svc })
    assert.equal(ctxTxt.exitCode, 0)
    assert.ok(ctxTxt.stdout.includes('Context ('))

    const runTxt = await runCli(['run', 'run_m1'], { service: svc })
    assert.equal(runTxt.exitCode, 0)
    assert.ok(runTxt.stdout.includes('links(dispatch):'))

    const retroTxt = await runCli(['retro', 'run_m1', '--lang', 'en'], { service: svc })
    assert.equal(retroTxt.exitCode, 0)
    assert.ok(retroTxt.stdout.includes('links(dispatch):'))
    assert.ok(retroTxt.stdout.includes('followUp='))

    const retroRunCli = await runCli(['retro', 'run_m1', '--json'], { service: svc })
    assert.equal(retroRunCli.exitCode, 0)
    assert.equal(JSON.parse(retroRunCli.stdout).subject.type, 'run')

    const retroSessCli = await runCli(['retro', 'sess_codex_001', '--json'], { service: svc })
    assert.equal(retroSessCli.exitCode, 0)
    assert.equal(JSON.parse(retroSessCli.stdout).subject.type, 'session')

    const retroScopeMd = await runCli(['retro', '--type', 'scope', '--scope', 'all', '--range', 'all', '--format', 'markdown', '--lang', 'en'], { service: svc })
    assert.equal(retroScopeMd.exitCode, 0)
    assert.ok(retroScopeMd.stdout.includes('# Retrospective Report'))

    const retroScopeCli = await runCli(['retro', '--type', 'scope', '--scope', 'all', '--range', 'all', '--json'], { service: svc })
    assert.equal(retroScopeCli.exitCode, 0)
    const retroScopeCliData = JSON.parse(retroScopeCli.stdout)
    assert.ok(retroScopeCliData.facts.sessionCount >= 1 && retroScopeCliData.facts.totalTokens > 0)
    assert.ok(retroScopeCliData.subject.startedAt !== null && retroScopeCliData.subject.endedAt !== null)

    const reqs = await runCli(['requests', '--scope', 'all', '--limit', '2', '--json'], { service: svc })
    assert.equal(reqs.exitCode, 0)
    assert.equal(JSON.parse(reqs.stdout).items.length, 2)

    const sp = await runCli(['space', '--disk', '--json'], { service: svc })
    assert.equal(sp.exitCode, 0)
    assert.equal(JSON.parse(sp.stdout).diskBytes, 1000 * 1024)

    const spTxt = await runCli(['space', '--disk'], { service: svc })
    assert.equal(spTxt.exitCode, 0)
    assert.ok(spTxt.stdout.includes('Changes:'))
    assert.ok(spTxt.stdout.includes('source'))

    const st = await runCli(['storage', '--json'], { service: svc })
    assert.equal(st.exitCode, 0)
    assert.equal(JSON.parse(st.stdout).archivedSessions, 0)

    const pr = await runCli(['prompt'], { service: svc })
    assert.equal(pr.exitCode, 0)
    assert.ok(pr.stdout.includes('orca-insighter'))
    assert.ok(pr.stdout.includes('<!-- meta:'))
    assert.ok(!pr.stdout.includes('Git diff face'))

    const badScope = await runCli(['overview', '--scope', 'invalid'], { service: svc })
    assert.equal(badScope.exitCode, 1)
    assert.ok(badScope.stderr.includes('Invalid --scope'))

    const badRange = await runCli(['activity', '--range', '999d'], { service: svc })
    assert.equal(badRange.exitCode, 1)
    assert.ok(badRange.stderr.includes('Invalid --range'))

    const badClean = await runCli(['storage', '--clean', 'nope'], { service: svc })
    assert.equal(badClean.exitCode, 1)
    assert.ok(badClean.stderr.includes('Invalid --clean'))

    const bad = await runCli(['unknown-cmd'], { service: svc })
    assert.equal(bad.exitCode, 1)
    assert.ok(bad.stderr.includes('Unknown command'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('InsighterService serves session subagent runs via getRuns and getRunGraph', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-cli-session-run-'))
  try {
    const codexDir = path.join(tmp, 'codex')
    fs.mkdirSync(codexDir, { recursive: true })
    const now = Date.now()
    const writeCodex = (fileName: string, id: string, parentId: string | null, title: string, offsetMs: number) => {
      const ts1 = new Date(now - offsetMs).toISOString()
      const ts2 = new Date(now - offsetMs + 10_000).toISOString()
      const meta: Record<string, unknown> = { id, cwd: '/workspace/demo-repo', title }
      if (parentId) meta.parent_thread_id = parentId
      fs.writeFileSync(
        path.join(codexDir, fileName),
        [
          JSON.stringify({ timestamp: ts1, type: 'session_meta', payload: meta }),
          JSON.stringify({ timestamp: ts1, type: 'turn_context', payload: { model: 'gpt-5', cwd: '/workspace/demo-repo' } }),
          JSON.stringify({
            timestamp: ts2,
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                total_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 150, total_tokens: 1150 },
                last_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 150, total_tokens: 1150 },
                model_context_window: 200000,
              },
            },
          }),
        ].join('\n') + '\n',
        'utf8'
      )
    }
    writeCodex('r.jsonl', 'cli_root', null, 'CLI Root', 90_000)
    writeCodex('c.jsonl', 'cli_child', 'cli_root', 'CLI Subagent', 70_000)

    const emptyCli = new OrcaCliCollector(async () => ({ ok: true, result: { worktrees: [], runs: [], workers: [] } }))
    const emptySpace = new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '' }))
    const svc = new InsighterService({
      roots: {
        codexDir,
        piDir: path.join(tmp, 'missing-pi'),
        agyOrcaDir: path.join(tmp, 'missing-agy'),
        agyGeminiDir: path.join(tmp, 'missing-gem'),
      },
      cli: emptyCli,
      worktreeSpace: emptySpace,
      defaultWorkspacePath: '/workspace/demo-repo',
    })

    const runs = await svc.getRuns({ scope: 'workspace' })
    assert.equal(runs.runs.length, 1)
    assert.equal(runs.runs[0].runId, 'session:cli_root')
    assert.equal(runs.runs[0].source, 'session')
    assertNoUndefined(runs)

    const compact = await svc.getRunGraph({ runId: 'session:cli_root', includeGraph: false })
    assert.equal('tree' in compact, false)
    assert.equal(compact.run.source, 'session')
    assert.equal(compact.summary.subagentCount, 1)
    assertNoUndefined(compact)

    const full = await svc.getRunGraph({ runId: 'session:cli_root', includeGraph: true })
    assert.equal('tree' in full, true)
    if ('timeline' in full) {
      assert.equal(full.timeline.lanes.length, 2)
      assert.ok(full.timeline.lanes.some((l) => l.nodeId === 'sub:codex:cli_child' && l.depth === 1))
    }
    assertNoUndefined(full)

    const sessionsByCost = await svc.getSessions({ scope: 'workspace', sort: 'cost_desc' })
    assert.equal(sessionsByCost.sort, 'cost_desc')
    assert.equal(sessionsByCost.items.length, 2)
    assert.ok(typeof sessionsByCost.items[0].estimatedCostUsd === 'number')
    assertNoUndefined(sessionsByCost)

    const reqsByCost = await svc.getRequests({ scope: 'workspace', sort: 'cost_desc' })
    assert.equal(reqsByCost.sort, 'cost_desc')
    assert.ok(reqsByCost.items.length >= 2)
    assert.ok(typeof reqsByCost.items[0].estimatedCostUsd === 'number')
    assertNoUndefined(reqsByCost)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('InsighterService, CLI, and MCP integrate GlobalArchiveStore, project scope, dateRange, and CLI-only cleanup', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-cli-archive-'))
  try {
    const globalDataDir = path.join(tmp, 'global-archive')
    const missingWsPath = '/workspace/arch-proj/wt-gone'
    const yesterdayTs = startOfLocalDayUtc(Date.now(), 0) - 3_600_000

    const archivedFile: ParsedSessionFile = {
      filePath: '/logs/arch_sess_1.jsonl',
      provider: 'codex',
      mtimeMs: yesterdayTs,
      size: 512,
      byteOffset: 512,
      parseErrors: 0,
      session: {
        provider: 'codex',
        sessionId: 'arch_sess_1',
        parentSessionId: null,
        cwd: missingWsPath,
        branch: 'feat/archive',
        models: ['gpt-5'],
        contextWindow: 100_000,
        peakContextUsed: 12_000,
        transcriptBytes: 512,
        artifactsBytes: 0,
        startedAt: yesterdayTs - 60_000,
        endedAt: yesterdayTs,
      },
      requests: [
        {
          requestId: 'arch_sess_1:r0',
          provider: 'codex',
          sessionId: 'arch_sess_1',
          timestamp: yesterdayTs - 1_000,
          model: 'gpt-5',
          inputTokens: 1_000,
          outputTokens: 200,
          cacheReadTokens: 100,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          durationMs: 1_000,
          durationKind: 'reported',
          contextUsed: 12_000,
          summary: 'codex:step',
        },
      ],
    }

    const seeder = new GlobalArchiveStore(globalDataDir, { persistDebounceMs: 60_000 })
    seeder.ingestLiveFiles([archivedFile], true)
    seeder.syncRegistry(
      [{ id: 'proj_arch', name: 'ArchiveProj', kind: 'git', path: '/workspace/arch-proj', hidden: false }],
      [
        {
          id: 'ws_gone',
          path: missingWsPath,
          name: 'wt-gone',
          branch: 'feat/archive',
          projectId: 'proj_arch',
          projectName: 'ArchiveProj',
          kind: 'worktree',
        },
      ]
    )
    await seeder.flushNow()
    seeder.dispose()

    const emptyCli = new OrcaCliCollector(async () => ({ ok: true, result: { worktrees: [], runs: [], workers: [] } }))
    const emptySpace = new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '' }))
    const svc = new InsighterService({
      roots: {
        codexDir: path.join(tmp, 'empty-codex'),
        piDir: path.join(tmp, 'empty-pi'),
        agyOrcaDir: path.join(tmp, 'empty-agy'),
        agyGeminiDir: path.join(tmp, 'empty-gem'),
      },
      cli: emptyCli,
      worktreeSpace: emptySpace,
      defaultWorkspacePath: null,
      globalDataDir,
      refreshTtlMs: 0,
    })

    const mcp = createMcpDispatcher(svc)
    const callTool = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      })
      const r = res?.result as { content: Array<{ type: string; text: string }>; isError: boolean }
      assert.equal(r.isError, false, `${name} failed: ${r.content[0]?.text}`)
      const data = JSON.parse(r.content[0].text)
      assertNoUndefined(data, name)
      return data
    }

    const cat = await callTool('insight_catalog')
    assert.ok(cat.projects.some((p: { id: string }) => p.id === 'proj_arch'))
    assert.ok(cat.workspaces.some((w: { id: string; path: string }) => w.id === 'ws_gone' && w.path === missingWsPath))

    const ovYesterday = await callTool('insight_overview', {
      scope: 'project',
      projectId: 'proj_arch',
      dateRange: 'yesterday',
      tzOffsetMin: 0,
    })
    assert.equal(ovYesterday.kpis.sessionCount, 1)

    const ovToday = await callTool('insight_overview', {
      scope: 'project',
      projectId: 'proj_arch',
      dateRange: 'today',
      tzOffsetMin: 0,
    })
    assert.equal(ovToday.kpis.sessionCount, 0)

    const actAll = await callTool('insight_activity', {
      scope: 'project',
      projectId: 'proj_arch',
      range: 'all',
      tzOffsetMin: 0,
    })
    assert.equal(actAll.totalRequests, 1)

    const sessAll = await callTool('insight_sessions', {
      scope: 'project',
      projectId: 'proj_arch',
      dateRange: 'all',
      tzOffsetMin: 0,
    })
    assert.equal(sessAll.totalMatched, 1)

    const reqAll = await callTool('insight_requests', {
      scope: 'project',
      projectId: 'proj_arch',
      dateRange: 'all',
      tzOffsetMin: 0,
    })
    assert.equal(reqAll.totalMatched, 1)

    await callTool('insight_runs', {
      scope: 'project',
      projectId: 'proj_arch',
      dateRange: 'all',
      tzOffsetMin: 0,
    })

    const stBefore = await callTool('insight_storage')
    assert.equal(stBefore.archivedSessions, 1)
    assert.equal(stBefore.missingWorkspaceCount, 1)
    assert.ok(stBefore.totalBytes > 0)

    const cleanedRes = await runCli(['storage', '--clean', 'missing_workspaces', '--json'], { service: svc })
    assert.equal(cleanedRes.exitCode, 0)
    const cleaned = JSON.parse(cleanedRes.stdout)
    assert.equal(cleaned.removedSessions, 1)
    assert.equal(cleaned.stats.archivedSessions, 0)
    assert.equal(cleaned.stats.missingWorkspaceCount, 0)
    assertNoUndefined(cleaned, 'storage_cleanup')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('CLI overview prints Skills & MCP invocation lines and MCP insight_overview exposes invocations', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-inv-cli-'))
  try {
    const codexDir = path.join(tmp, 'codex', 'sessions', '2026', '12', '25')
    fs.mkdirSync(codexDir, { recursive: true })
    const nowIso = new Date().toISOString()
    fs.writeFileSync(
      path.join(codexDir, 'rollout-inv.jsonl'),
      [
        { timestamp: nowIso, type: 'session_meta', payload: { id: 'sess_inv_cli', cwd: '/repo/demo' } },
        {
          timestamp: nowIso,
          type: 'response_item',
          payload: {
            type: 'function_call',
            call_id: 'c1',
            name: 'read_file',
            arguments: JSON.stringify({ path: '/repo/.agents/skills/tdd/SKILL.md' }),
          },
        },
        {
          timestamp: nowIso,
          type: 'response_item',
          payload: {
            type: 'function_call',
            call_id: 'c2',
            name: 'mcp__github__list_prs',
            arguments: JSON.stringify({ repo: 'demo' }),
          },
        },
        {
          timestamp: nowIso,
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 100 },
              last_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 100 },
            },
          },
        },
      ]
        .map((o) => JSON.stringify(o))
        .join('\n') + '\n'
    )

    const svc = new InsighterService({
      defaultWorkspacePath: '/repo/demo',
      roots: {
        codexDir: path.join(tmp, 'codex'),
        piDir: path.join(tmp, 'pi'),
        agyOrcaDir: path.join(tmp, 'agy-orca'),
        agyGeminiDir: path.join(tmp, 'agy-gemini'),
      },
      globalDataDir: null,
      cli: {
        listRuns: async () => ({ runs: [], warnings: [] }),
        listWorkers: async () => ({ workers: [], warnings: [] }),
        getRunSnapshot: async () => {
          throw new Error('no run')
        },
      } as unknown as OrcaCliCollector,
      worktreeSpace: {
        measure: async () => ({
          workspacePath: '/repo/demo',
          diskBytes: 0,
          diskBreakdown: [],
          changeBreakdown: [],
          changeTree: [],
          gitChangedFiles: 0,
          gitAdditions: 0,
          gitDeletions: 0,
          warnings: [],
        }),
      } as unknown as WorktreeSpaceCollector,
    })

    const textRes = await runCli(['overview', '--scope', 'all', '--range', 'all'], { service: svc })
    assert.equal(textRes.exitCode, 0)
    assert.ok(textRes.stdout.includes('Skills (1 calls, 1 unique): tdd(1)'), `unexpected stdout:\n${textRes.stdout}`)
    assert.ok(textRes.stdout.includes('MCP (1 calls, 1 servers, 1 tools): github(1)'), `unexpected stdout:\n${textRes.stdout}`)

    const mcp = createMcpDispatcher(svc)
    const ovResp = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'insight_overview', arguments: { scope: 'all', dateRange: 'all' } },
    })
    const resObj = ovResp?.result as { isError: boolean; content: Array<{ text: string }> }
    assert.equal(resObj.isError, false)
    const data = JSON.parse(resObj.content[0].text)
    assert.equal(data.invocations.totalSkillCalls, 1)
    assert.equal(data.invocations.totalMcpCalls, 1)
    assert.equal(data.invocations.mcpServers[0].server, 'github')
    assertNoUndefined(data, 'mcp_overview_invocations')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('buildSingleRunCoverage detects coordinator/tree session data and CLI run text prints open gates', async () => {
  const synthGraph: RunGraphResponse = {
    generatedAt: 1_700_000_120_000,
    run: {
      runId: 'run_coord_only',
      objective: 'Coordinator only run',
      startedAt: 1_700_000_000_000,
      endedAt: 1_700_000_120_000,
      coordinatorHandle: null,
      coordinatorLink: {
        status: 'bound_exact',
        confidence: 'exact',
        linkSource: 'hook_prompt',
        sessionId: 'sess_coord_1',
        handle: null,
        provider: 'codex',
        reason: 'coordinator_terminal_hook_binding',
        missingReason: null,
        candidateCount: 1,
      },
    },
    summary: {
      taskCount: 0,
      dispatchCount: 0,
      subagentCount: 0,
      exactCount: 0,
      inferredCount: 0,
      unlinkedCount: 0,
      followUpCount: 0,
      retryCount: 0,
      gateCount: 1,
      tokens: 100,
      wallMs: 120_000,
      activeMs: 30_000,
      waitMs: 90_000,
    },
    tree: {
      id: 'run:run_coord_only',
      parentId: null,
      kind: 'run',
      title: 'Coordinator only run',
      status: 'active',
      confidence: 'exact',
      linkSource: 'hook_prompt',
      reworkCount: 0,
      isFollowUp: false,
      isRetry: false,
      followUpOf: null,
      retryOf: null,
      deps: [],
      startedAt: 1_700_000_000_000,
      endedAt: 1_700_000_120_000,
      wallMs: 120_000,
      activeMs: 30_000,
      waitMs: 90_000,
      tokens: 100,
      requestCount: 1,
      sessionId: 'sess_coord_1',
      workspacePath: '/workspace/demo-repo',
      waitingOnHuman: null,
      children: [],
    },
    timeline: { minMs: 1_700_000_000_000, maxMs: 1_700_000_120_000, lanes: [] },
    edges: [],
    gates: [
      {
        id: 'gate_1',
        taskId: null,
        status: 'open',
        title: 'Approve deploy',
        createdAt: 1_700_000_030_000,
        resolvedAt: null,
        openDurationMs: 90_000,
        isOpen: true,
      },
    ],
    warnings: ['minor warning'],
  }

  const cov = buildSingleRunCoverage(synthGraph)
  assert.equal(cov.orcaSourceStatus, 'available')

  const mockSvc = {
    getRunDetail: async () => ({
      generatedAt: synthGraph.generatedAt,
      sampledAt: synthGraph.generatedAt,
      detail: 'compact' as const,
      run: synthGraph.run,
      summary: synthGraph.summary,
      coverage: cov,
      gates: synthGraph.gates,
      warnings: synthGraph.warnings,
    }),
  } as unknown as InsighterService

  const res = await runCli(['run', 'run_coord_only'], { service: mockSvc })
  assert.equal(res.exitCode, 0)
  assert.ok(res.stdout.includes('openGates (1): Approve deploy(1m30s)'), `unexpected stdout:\n${res.stdout}`)
  assert.ok(!res.stdout.includes('relay='), `single coordinator output should stay unchanged:\n${res.stdout}`)

  // Multi-relay coordinators print concise relay summary in CLI `run` output
  const multiRun = {
    ...synthGraph.run,
    coordinatorLinks: [
      synthGraph.run.coordinatorLink!,
      {
        ...synthGraph.run.coordinatorLink!,
        sessionId: 'sess_coord_2',
        linkSource: 'env_or_meta' as const,
        reason: 'coordinator_transcript_orchestration_cmd',
        candidateCount: 2,
      },
    ],
  }
  const mockRelaySvc = {
    getRunDetail: async () => ({
      generatedAt: synthGraph.generatedAt,
      sampledAt: synthGraph.generatedAt,
      detail: 'compact' as const,
      run: multiRun,
      summary: synthGraph.summary,
      coverage: cov,
      gates: synthGraph.gates,
      warnings: synthGraph.warnings,
    }),
  } as unknown as InsighterService
  const relayRes = await runCli(['run', 'run_coord_only'], { service: mockRelaySvc })
  assert.equal(relayRes.exitCode, 0)
  assert.ok(relayRes.stdout.includes('relay=2[sess_coord_1,sess_coord_2]'), `unexpected relay stdout:\n${relayRes.stdout}`)
})
