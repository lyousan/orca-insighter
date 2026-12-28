import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { allocateRequestsAcrossRuns } from '../src/domain/allocation'
import { BEST_PRACTICE_PROMPT } from '../src/domain/best-practice-prompt'
import { buildRunGraph } from '../src/domain/join'
import type { AgentProvider, ParsedSessionFile, RequestRecord, TurnTimingRecord } from '../src/domain/model'
import { querySessions } from '../src/domain/requests'
import { buildRetroReport } from '../src/domain/retro'
import { analyzeSessionContext } from '../src/domain/session-context'
import { resolveSessionLinks } from '../src/domain/session-links'
import { createMcpDispatcher, MCP_TOOLS } from '../src/mcp/server'
import { runCli } from '../src/cli/cli'
import { InsighterService } from '../src/cli/runtime'
import { OrcaCliCollector, type OrcaCliRunner, type RunSnapshot } from '../src/worker/collectors/orca-cli'
import { WorktreeSpaceCollector } from '../src/worker/collectors/worktree-space'
import { buildRunDetailResponse } from '../src/worker/link-resolver'
import { executeRetroQuery } from '../src/worker/retro-runner'
import { RuntimeTracker } from '../src/worker/store/runtime-tracker'

function sha32(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 32)
}

function makeReq(opts: {
  id: string
  provider: AgentProvider
  sessionId: string
  ts: number
  model?: string | null
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  durationMs?: number | null
  contextUsed?: number | null
}): RequestRecord {
  return {
    requestId: opts.id,
    provider: opts.provider,
    sessionId: opts.sessionId,
    timestamp: opts.ts,
    model: opts.model === undefined ? 'gpt-5' : opts.model,
    inputTokens: opts.inputTokens ?? 1000,
    outputTokens: opts.outputTokens ?? 200,
    cacheReadTokens: opts.cacheReadTokens ?? 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    durationMs: opts.durationMs === undefined ? 2_000 : opts.durationMs,
    durationKind: 'reported',
    contextUsed: opts.contextUsed === undefined ? 20_000 : opts.contextUsed,
    summary: 'turn',
  }
}

function makeSessionFile(opts: {
  sessionId: string
  provider: AgentProvider
  filePath?: string
  parentSessionId?: string | null
  cwd?: string
  orcaSessionId?: string | null
  coordinatedRunIds?: string[]
  title?: string
  startMs: number
  endMs: number
  requests?: RequestRecord[]
  turns?: TurnTimingRecord[]
  model?: string | null
  agentRole?: string | null
}): ParsedSessionFile {
  const reqs =
    opts.requests ?? [
      makeReq({
        id: `r_${opts.sessionId}_1`,
        provider: opts.provider,
        sessionId: opts.sessionId,
        ts: opts.startMs + 1_000,
        model: opts.model,
      }),
    ]
  const models = [...new Set(reqs.map((r) => r.model).filter((m): m is string => Boolean(m)))]
  return {
    filePath: opts.filePath ?? `/tmp/fixtures/${opts.provider}/${opts.sessionId}.jsonl`,
    provider: opts.provider,
    mtimeMs: opts.endMs,
    size: 2048,
    offset: 2048,
    session: {
      provider: opts.provider,
      sessionId: opts.sessionId,
      parentSessionId: opts.parentSessionId ?? null,
      orcaSessionId: opts.orcaSessionId ?? null,
      ...(opts.coordinatedRunIds ? { coordinatedRunIds: opts.coordinatedRunIds } : {}),
      title: opts.title ?? `Session ${opts.sessionId}`,
      cwd: opts.cwd ?? '/workspace/proj',
      branch: 'main',
      models,
      contextWindow: 200_000,
      peakContextUsed: reqs.reduce((m, r) => Math.max(m, r.contextUsed ?? 0), 0) || null,
      transcriptBytes: 2048,
      artifactsBytes: 0,
      startedAt: opts.startMs,
      endedAt: opts.endMs,
      agentRole: opts.agentRole ?? null,
    },
    requests: reqs,
    ...(opts.turns ? { turns: opts.turns } : {}),
    parseErrors: 0,
  }
}

function writeCodexJsonl(
  filePath: string,
  sessionId: string,
  cwd: string,
  isoStart: string,
  isoReq: string,
  inputTokens = 1000,
  outputTokens = 200
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const lines = [
    JSON.stringify({
      timestamp: isoStart,
      type: 'session_meta',
      payload: { id: sessionId, cwd, git: { branch: 'main' } },
    }),
    JSON.stringify({
      timestamp: isoReq,
      type: 'turn_context',
      payload: { model: 'gpt-5', cwd },
    }),
    JSON.stringify({
      timestamp: isoReq,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          model_context_window: 200_000,
          total_token_usage: {
            input_tokens: inputTokens,
            cached_input_tokens: 0,
            output_tokens: outputTokens,
            reasoning_output_tokens: 0,
            total_tokens: inputTokens + outputTokens,
          },
          last_token_usage: {
            input_tokens: inputTokens,
            cached_input_tokens: 0,
            output_tokens: outputTokens,
            reasoning_output_tokens: 0,
            total_tokens: inputTokens + outputTokens,
          },
        },
      },
    }),
  ]
  fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8')
}

function writeAgyTranscript(
  baseDir: string,
  orcaSessionId: string,
  convId: string,
  cwd: string,
  isoStart: string,
  isoEnd: string
): void {
  const hashDir = sha32(orcaSessionId)
  const filePath = path.join(baseDir, hashDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl')
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const lines = [
    JSON.stringify({
      step_index: 0,
      source: 'user',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: isoStart,
      content: `Working in ${cwd}`,
    }),
    JSON.stringify({
      step_index: 1,
      source: 'model',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: isoEnd,
      model: 'gemini-2.5-pro',
      input_tokens: 2000,
      cache_read_tokens: 500,
      output_tokens: 400,
      thinking: '',
      tool_calls: [],
    }),
  ]
  fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8')
}

// ============================================================================
// I-01: Query-order independence, cold start vs warm cache, source unavailable,
//       live-only bindings, confidence filtering, and >1,000 sessions no-eviction
// ============================================================================

test('I-01: scope retro & sessions are invariant to cold start, run view order, reverse order, restart, and >1000 sessions', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-i01-'))
  try {
    const codexDir = path.join(tmp, 'codex')
    const piDir = path.join(tmp, 'pi')
    const agyOrcaDir = path.join(tmp, 'agy-sessions')
    const agyGemDir = path.join(tmp, 'agy-gem')
    fs.mkdirSync(piDir, { recursive: true })
    fs.mkdirSync(agyGemDir, { recursive: true })

    const nowMs = Date.now()
    const t0 = nowMs - 3_600_000
    const t1 = nowMs - 1_800_000
    const ws = '/workspace/i01-proj'

    // 1. Exact Agy session (matched via agy_sha256)
    const agyOrcaId = 'orca_sess_agy_exact'
    writeAgyTranscript(
      agyOrcaDir,
      agyOrcaId,
      'conv_agy_exact',
      ws,
      new Date(t0).toISOString(),
      new Date(t0 + 60_000).toISOString()
    )
    // 2. Inferred Codex session (matched via heuristic)
    writeCodexJsonl(
      path.join(codexDir, '2026', '12', '26', 'rollout-codex-inf.jsonl'),
      'sess_codex_inferred',
      ws,
      new Date(t1).toISOString(),
      new Date(t1 + 30_000).toISOString()
    )
    // 3. Standalone Codex session (outside any Run window / different time)
    writeCodexJsonl(
      path.join(codexDir, '2026', '12', '26', 'rollout-standalone.jsonl'),
      'sess_standalone',
      ws,
      new Date(t0 - 7_200_000).toISOString(),
      new Date(t0 - 7_190_000).toISOString()
    )

    const makeMockRunner = (unavailable = false): OrcaCliRunner => async (args) => {
      if (unavailable) return { ok: false, error: 'orca daemon unavailable' }
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { ok: true, result: { worktrees: [{ id: 'wt1', path: ws, isMainWorktree: true, projectId: 'proj_i01' }] } }
      }
      if (args[0] === 'orchestration' && args[1] === 'run-list') {
        return {
          ok: true,
          result: {
            runs: [
              { id: 'run_a', objective: 'Wave A', created_at: new Date(t0).toISOString(), updated_at: new Date(t0 + 120_000).toISOString() },
              { id: 'run_b', objective: 'Wave B', created_at: new Date(t1).toISOString(), updated_at: new Date(t1 + 120_000).toISOString() },
            ],
            nextCursor: null,
          },
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-list') {
        return {
          ok: true,
          result: {
            workers: [
              { dispatchId: 'ctx_a1', taskId: 'task_a1', runId: 'run_a', projection: { provider: { id: 'agy' }, workspace: { id: `p::${ws}` } } },
              { dispatchId: 'ctx_b1', taskId: 'task_b1', runId: 'run_b', projection: { provider: { id: 'codex' }, workspace: { id: `p::${ws}` } } },
            ],
            page: { hasMore: false, nextCursor: null },
          },
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'run-show') {
        const id = args[args.indexOf('--id') + 1]
        const ts = id === 'run_a' ? t0 : t1
        return { ok: true, result: { run: { id, objective: id === 'run_a' ? 'Wave A' : 'Wave B', created_at: new Date(ts).toISOString(), updated_at: new Date(ts + 120_000).toISOString() } } }
      }
      if (args[0] === 'orchestration' && args[1] === 'task-list') {
        const runId = args[args.indexOf('--run') + 1]
        if (runId === 'run_a') {
          return { ok: true, result: { tasks: [{ id: 'task_a1', run_id: 'run_a', task_title: 'Impl A', status: 'completed', created_at: new Date(t0).toISOString(), completed_at: new Date(t0 + 90_000).toISOString() }] } }
        }
        return { ok: true, result: { tasks: [{ id: 'task_b1', run_id: 'run_b', task_title: 'Rev B', status: 'completed', created_at: new Date(t1).toISOString(), completed_at: new Date(t1 + 90_000).toISOString() }] } }
      }
      if (args[0] === 'orchestration' && args[1] === 'dispatch-show') {
        const tid = args[args.indexOf('--task') + 1]
        if (tid === 'task_a1') {
          return { ok: true, result: { dispatch: { id: 'ctx_a1', task_id: 'task_a1', run_id: 'run_a', assignee_orca_session_id: agyOrcaId, dispatched_at: new Date(t0).toISOString(), completed_at: new Date(t0 + 90_000).toISOString() } } }
        }
        return { ok: true, result: { dispatch: { id: 'ctx_b1', task_id: 'task_b1', run_id: 'run_b', dispatched_at: new Date(t1).toISOString(), completed_at: new Date(t1 + 90_000).toISOString() } } }
      }
      if (args[0] === 'orchestration' && args[1] === 'gate-list') {
        return { ok: true, result: { gates: [] } }
      }
      return { ok: true, result: {} }
    }

    const makeSvc = (unavailable = false) =>
      new InsighterService({
        roots: { codexDir, piDir, agyOrcaDir, agyGeminiDir: agyGemDir },
        cli: new OrcaCliCollector(makeMockRunner(unavailable)),
        worktreeSpace: new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '', stderr: 'not git' })),
        defaultWorkspacePath: ws,
        globalDataDir: null,
      })

    // 1) Cold-start direct scope retro & sessions (WITHOUT calling getRunGraph first!)
    const svcCold = makeSvc()
    const coldRetro = await svcCold.getRetro({ subjectType: 'scope', scope: 'all', dateRange: 'all' })
    const coldSessions = await svcCold.getSessions({ scope: 'all', dateRange: 'all' })

    // 2) Warm after getRunGraph(run_a) then getRunGraph(run_b)
    const svcWarmAB = makeSvc()
    await svcWarmAB.getRunGraph({ runId: 'run_a' })
    await svcWarmAB.getRunGraph({ runId: 'run_b' })
    const warmABRetro = await svcWarmAB.getRetro({ subjectType: 'scope', scope: 'all', dateRange: 'all' })
    const warmABSessions = await svcWarmAB.getSessions({ scope: 'all', dateRange: 'all' })

    // 3) Reverse order: getRunGraph(run_b) then getRunGraph(run_a)
    const svcWarmBA = makeSvc()
    await svcWarmBA.getRunGraph({ runId: 'run_b' })
    await svcWarmBA.getRunGraph({ runId: 'run_a' })
    const warmBARetro = await svcWarmBA.getRetro({ subjectType: 'scope', scope: 'all', dateRange: 'all' })

    // 4) Restart (fresh process / service instance)
    const svcRestart = makeSvc()
    const restartRetro = await svcRestart.getRetro({ subjectType: 'scope', scope: 'all', dateRange: 'all' })

    // 5) Same MCP process call-order invariance (retro before insight_run vs after insight_run in reverse order)
    const mcpSvc = makeSvc()
    const mcp = createMcpDispatcher(mcpSvc)
    const mcpBeforeRes = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'insight_retro', arguments: { subjectType: 'scope', scope: 'all', dateRange: 'all' } },
    })
    const mcpBefore = JSON.parse((mcpBeforeRes?.result as { content: Array<{ text: string }> }).content[0].text)
    await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'insight_run', arguments: { runId: 'run_b', detail: 'compact' } },
    })
    await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'insight_run', arguments: { runId: 'run_a', detail: 'compact' } },
    })
    const mcpAfterRes = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'insight_retro', arguments: { subjectType: 'scope', scope: 'all', dateRange: 'all' } },
    })
    const mcpAfter = JSON.parse((mcpAfterRes?.result as { content: Array<{ text: string }> }).content[0].text)

    // All 6 sequences must match identically: exact=1, inferred=1, unlinked=1
    for (const rep of [coldRetro, warmABRetro, warmBARetro, restartRetro, mcpBefore, mcpAfter]) {
      assert.deepEqual(rep.subject.linkCounts, { exact: 1, inferred: 1, unlinked: 1 })
      assert.equal(rep.subject.linkUnit, 'session')
      assert.equal(rep.subject.linkCoverage?.orcaSourceStatus, 'available')
      assert.equal(rep.subject.linkCoverage?.runsChecked, 2)
    }

    const simplify = (list: typeof coldSessions) =>
      list.items
        .map((s) => ({ id: s.sessionId, conf: s.confidence, state: s.linkState, runId: s.runId }))
        .sort((a, b) => a.id.localeCompare(b.id))
    assert.deepEqual(simplify(coldSessions), simplify(warmABSessions))
    assert.equal(coldSessions.items.find((s) => s.sessionId === 'sess_standalone')?.linkState, 'standalone_session')

    // Confidence filter on cold start
    const onlyExact = await makeSvc().getRetro({ subjectType: 'scope', scope: 'all', dateRange: 'all', confidences: ['exact'] })
    assert.deepEqual(onlyExact.subject.linkCounts, { exact: 1, inferred: 0, unlinked: 0 })

    // Orca source unavailable -> explicit coverage warning & unresolved_source_unavailable state
    const svcDown = makeSvc(true)
    const downRetro = await svcDown.getRetro({ subjectType: 'scope', scope: 'all', dateRange: 'all', locale: 'en' })
    const downSessions = await svcDown.getSessions({ scope: 'all', dateRange: 'all' })
    assert.equal(downRetro.subject.linkCoverage?.orcaSourceStatus, 'unavailable')
    assert.ok(downRetro.warnings.some((w) => w.includes('unavailable')))
    assert.ok(downSessions.items.every((s) => s.linkState === 'unresolved_source_unavailable'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }

  // >1,000 sessions stress test (no 1000-entry eviction & order-independent multi-run history)
  const base = 1_700_000_000_000
  const manyFiles: ParsedSessionFile[] = []
  const manyTasks: RunSnapshot['tasks'] = []
  const manyWorkers: RunSnapshot['workers'] = []
  const manyDispatches = new Map<string, NonNullable<ReturnType<RunSnapshot['dispatchesByTask']['get']>>>()
  for (let i = 0; i < 1_050; i++) {
    const sid = `sess_bulk_${String(i).padStart(4, '0')}`
    manyFiles.push(makeSessionFile({ sessionId: sid, provider: 'codex', startMs: base + i * 1000, endMs: base + i * 1000 + 500 }))
    manyTasks.push({ id: `t_${i}`, run_id: 'run_bulk', task_title: `Task ${i}`, status: 'completed', created_at: base + i * 1000 })
    manyWorkers.push({ dispatchId: `ctx_${i}`, taskId: `t_${i}`, runId: 'run_bulk', projection: { provider: { id: 'codex' }, workspace: { id: 'p::/workspace/proj' } } })
    manyDispatches.set(`t_${i}`, { id: `ctx_${i}`, task_id: `t_${i}`, run_id: 'run_bulk', assignee_orca_session_id: sid, dispatched_at: base + i * 1000 })
  }
  const bulkSnap: RunSnapshot = {
    run: { id: 'run_bulk', objective: 'Bulk', created_at: base, updated_at: base + 2_000_000 },
    tasks: manyTasks,
    workers: manyWorkers,
    dispatchesByTask: manyDispatches,
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  // Live-only binding test alongside bulk
  const tracker = new RuntimeTracker()
  tracker.recordPrompt({
    terminalId: 'term_live_1',
    agent: 'codex',
    inputKind: 'orchestration',
    prompt: 'run_live123 task_live123 ctx_live1234',
  })
  tracker.recordStatusChanged({
    terminalId: 'term_live_1',
    paneKey: 'pane_live_1',
    sessionId: 'sess_live_only',
    state: 'working',
    receivedAt: base + 1000,
  })
  const liveFile = makeSessionFile({ sessionId: 'sess_live_only', provider: 'codex', startMs: base, endMs: base + 1000 })

  const resolved = resolveSessionLinks({
    snapshots: [bulkSnap],
    files: [...manyFiles, liveFile],
    bindings: tracker.snapshot(),
    orcaSourceStatus: 'available',
    checkedScope: 'all_runs',
    nowMs: base + 3_000_000,
  })
  assert.equal(resolved.links.size, 1_051)
  assert.equal(resolved.links.get('sess_bulk_0000')?.confidence, 'exact')
  assert.equal(resolved.links.get('sess_bulk_1049')?.confidence, 'exact')
  assert.equal(resolved.coverage.liveBindingsIncluded, true)
  assert.equal(resolved.coverage.liveOnlyCount, 1)
})

// ============================================================================
// I-02: Codex Implementer / AGY Reviewer cross-samples, concurrent ambiguity,
//       Coordinator root binding (never false exact), and handover history
// ============================================================================

test('I-02: distinguishes run/role/identity evidence, flags concurrent worker conflicts, and tracks coordinator status & handover', () => {
  const base = 1_700_100_000_000
  const agyRevOrcaId = 'orca_agy_rev_1'
  const coord1OrcaId = 'orca_coord_1'
  const coord2OrcaId = 'orca_coord_2'

  // Cross-samples: Codex Implementer (no native orcaSessionId -> heuristic) + AGY Reviewer (exact via agy_sha256)
  // Plus a second concurrent Codex session in the exact same directory & time window -> conflict ambiguity!
  const codexImplA = makeSessionFile({
    sessionId: 'sess_codex_impl_a',
    provider: 'codex',
    cwd: '/workspace/cross',
    startMs: base + 10_000,
    endMs: base + 60_000,
  })
  const codexImplB = makeSessionFile({
    sessionId: 'sess_codex_impl_b',
    provider: 'codex',
    cwd: '/workspace/cross',
    startMs: base + 12_000, // within 15s concurrent conflict window!
    endMs: base + 65_000,
  })
  const agyReviewer = makeSessionFile({
    sessionId: 'conv_agy_rev',
    provider: 'agy',
    cwd: '/workspace/cross',
    orcaSessionId: `sha256_32:${sha32(agyRevOrcaId)}`,
    startMs: base + 70_000,
    endMs: base + 120_000,
  })
  const coord1File = makeSessionFile({
    sessionId: 'conv_coord_1',
    provider: 'agy',
    cwd: '/workspace/cross',
    orcaSessionId: `sha256_32:${sha32(coord1OrcaId)}`,
    startMs: base,
    endMs: base + 80_000,
  })
  const coord2File = makeSessionFile({
    sessionId: 'conv_coord_2',
    provider: 'agy',
    cwd: '/workspace/cross',
    orcaSessionId: `sha256_32:${sha32(coord2OrcaId)}`,
    startMs: base + 80_000,
    endMs: base + 150_000,
  })

  // Case A: Run WITHOUT bound coordinator -> root confidence MUST be 'unlinked' & status 'missing' (never 'exact'!)
  const snapNoCoord: RunSnapshot = {
    run: { id: 'run_no_coord', objective: 'Unbound coord test', coordinator_handle: 'codex-term-expired', created_at: base, updated_at: base + 150_000 },
    tasks: [
      { id: 't_ci1', run_id: 'run_no_coord', task_title: '[W0][Implementer] Codex Impl 1', spec: '<!-- meta: {"role":"implementer"} -->', status: 'completed', created_at: base + 10_000, completed_at: base + 60_000 },
      { id: 't_ci2', run_id: 'run_no_coord', task_title: '[W0][Implementer] Codex Impl 2', status: 'completed', created_at: base + 12_000, completed_at: base + 65_000 },
      { id: 't_ar1', run_id: 'run_no_coord', task_title: '[W0][Reviewer] AGY Review', status: 'completed', created_at: base + 70_000, completed_at: base + 120_000 },
    ],
    workers: [
      { dispatchId: 'ctx_ci1', taskId: 't_ci1', runId: 'run_no_coord', projection: { provider: { id: 'codex', model: 'gpt-5' }, workspace: { id: 'p::/workspace/cross' } } },
      { dispatchId: 'ctx_ci2', taskId: 't_ci2', runId: 'run_no_coord', projection: { provider: { id: 'codex', model: 'gpt-5' }, workspace: { id: 'p::/workspace/cross' } } },
      { dispatchId: 'ctx_ar1', taskId: 't_ar1', runId: 'run_no_coord', projection: { provider: { id: 'agy', model: 'gemini-2.5-pro' }, workspace: { id: 'p::/workspace/cross' } } },
    ],
    dispatchesByTask: new Map([
      ['t_ci1', { id: 'ctx_ci1', task_id: 't_ci1', run_id: 'run_no_coord', dispatched_at: base + 10_000, completed_at: base + 60_000 }],
      ['t_ci2', { id: 'ctx_ci2', task_id: 't_ci2', run_id: 'run_no_coord', dispatched_at: base + 12_000, completed_at: base + 65_000 }],
      ['t_ar1', { id: 'ctx_ar1', task_id: 't_ar1', run_id: 'run_no_coord', assignee_orca_session_id: agyRevOrcaId, dispatched_at: base + 70_000, completed_at: base + 120_000 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }

  const gNoCoord = buildRunGraph(snapNoCoord, [codexImplA, codexImplB, agyReviewer], new RuntimeTracker().snapshot(), 'all', base + 200_000)
  // Root MUST NOT claim exact when sessionId is null!
  assert.equal(gNoCoord.tree.sessionId, null)
  assert.equal(gNoCoord.tree.confidence, 'unlinked')
  assert.equal(gNoCoord.run.coordinatorLink?.status, 'missing')
  assert.ok(gNoCoord.run.coordinatorLink?.missingReason?.includes('codex'))

  // Concurrent Codex Implementer should surface ambiguity + candidateCount=2
  const allDispNodes = gNoCoord.tree.children.flatMap((t) => t.children)
  const ci1 = allDispNodes.find((d) => d.id === 'disp:ctx_ci1')!
  const ar1 = allDispNodes.find((d) => d.id === 'disp:ctx_ar1')!
  assert.equal(ci1.linkEvidence?.identityEvidence.status, 'ambiguous')
  assert.equal(ci1.linkEvidence?.identityEvidence.candidateCount, 2)
  assert.equal(ci1.linkEvidence?.identityEvidence.conflictCandidates?.length, 2)
  assert.ok(gNoCoord.warnings.some((w) => w.includes('ambiguous')))
  // AGY Reviewer is exact via agy_sha256 regardless of role
  assert.equal(ar1.meta?.role, 'reviewer')
  assert.equal(ar1.linkEvidence?.identityEvidence.status, 'bound_exact')
  assert.equal(ar1.linkSource, 'agy_sha256')

  // Case B: Coordinator handover (2 coordinators before & after handover)
  const snapHandover: RunSnapshot = {
    run: { id: 'run_handover', objective: 'Handover test', created_at: base, updated_at: base + 150_000 },
    tasks: [
      { id: 't_h1', run_id: 'run_handover', task_title: 'Part 1', status: 'completed', created_at: base + 10_000, completed_at: base + 60_000 },
      { id: 't_h2', run_id: 'run_handover', task_title: 'Part 2', status: 'completed', created_at: base + 90_000, completed_at: base + 140_000 },
    ],
    workers: [
      { dispatchId: 'ctx_h1', taskId: 't_h1', runId: 'run_handover', projection: { provider: { id: 'agy' }, workspace: { id: 'p::/workspace/cross' } } },
      { dispatchId: 'ctx_h2', taskId: 't_h2', runId: 'run_handover', projection: { provider: { id: 'agy' }, workspace: { id: 'p::/workspace/cross' } } },
    ],
    dispatchesByTask: new Map([
      ['t_h1', { id: 'ctx_h1', task_id: 't_h1', run_id: 'run_handover', creator_orca_session_id: coord1OrcaId, assignee_orca_session_id: agyRevOrcaId, dispatched_at: base + 10_000, completed_at: base + 60_000 }],
      ['t_h2', { id: 'ctx_h2', task_id: 't_h2', run_id: 'run_handover', creator_orca_session_id: coord2OrcaId, assignee_orca_session_id: agyRevOrcaId, dispatched_at: base + 90_000, completed_at: base + 140_000 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  const gHandover = buildRunGraph(
    snapHandover,
    [coord1File, coord2File, agyReviewer],
    new RuntimeTracker().snapshot(),
    'all',
    base + 200_000
  )
  assert.equal(gHandover.run.coordinatorLink?.status, 'bound_exact')
  assert.equal(gHandover.tree.confidence, 'exact')
  assert.deepEqual(
    gHandover.run.coordinatorLinks?.map((c) => c.sessionId),
    ['conv_coord_1', 'conv_coord_2']
  )

  // Bound coordinator sessions MUST all be recorded in resolveSessionLinks (nodeKind='run')
  const resolvedHandover = resolveSessionLinks({
    snapshots: [snapHandover],
    files: [coord1File, coord2File, agyReviewer],
    bindings: new RuntimeTracker().snapshot(),
    orcaSourceStatus: 'available',
    checkedScope: 'all_runs',
    nowMs: base + 200_000,
  })
  assert.equal(resolvedHandover.links.get('conv_coord_1')?.runId, 'run_handover')
  assert.equal(resolvedHandover.links.get('conv_coord_1')?.confidence, 'exact')
  assert.equal(resolvedHandover.links.get('conv_coord_2')?.runId, 'run_handover')
  assert.equal(resolvedHandover.links.get('conv_coord_2')?.confidence, 'exact')
})

// ============================================================================
// I-03: Shared session roll-up pointer, order invariance, real zero vs unknown price
// ============================================================================

test('I-03: distinguishes shared_session_rolled_up, zero_requests, unlinked, and pricing_unavailable with order-invariant totals', () => {
  const base = 1_700_200_000_000
  const sharedFile = makeSessionFile({
    sessionId: 'sess_shared_i03',
    provider: 'codex',
    startMs: base,
    endMs: base + 120_000,
    requests: [makeReq({ id: 'r1', provider: 'codex', sessionId: 'sess_shared_i03', ts: base + 5_000, inputTokens: 8000, outputTokens: 2000 })],
  })
  const zeroFile = makeSessionFile({
    sessionId: 'sess_zero_i03',
    provider: 'codex',
    startMs: base + 10_000,
    endMs: base + 20_000,
    requests: [],
  })
  const unknownPriceFile = makeSessionFile({
    sessionId: 'sess_unpriced_i03',
    provider: 'codex',
    startMs: base + 30_000,
    endMs: base + 40_000,
    requests: [makeReq({ id: 'ru1', provider: 'codex', sessionId: 'sess_unpriced_i03', ts: base + 35_000, model: 'custom-unpriced-model-xyz', inputTokens: 4000, outputTokens: 1000 })],
  })

  const tasksOrdered: RunSnapshot['tasks'] = [
    { id: 't_init', run_id: 'run_i03', task_title: 'Init', status: 'completed', created_at: base, completed_at: base + 30_000 },
    { id: 't_fu1', run_id: 'run_i03', task_title: 'FU 1', status: 'completed', created_at: base + 30_000, completed_at: base + 60_000 },
    { id: 't_fu2', run_id: 'run_i03', task_title: 'FU 2', status: 'completed', created_at: base + 60_000, completed_at: base + 90_000 },
    { id: 't_rt1', run_id: 'run_i03', task_title: 'Retry 1', status: 'completed', created_at: base + 90_000, completed_at: base + 120_000 },
    { id: 't_zero', run_id: 'run_i03', task_title: 'Zero Req', status: 'completed', created_at: base + 10_000, completed_at: base + 20_000 },
    { id: 't_unpriced', run_id: 'run_i03', task_title: 'Unpriced', status: 'completed', created_at: base + 30_000, completed_at: base + 40_000 },
  ]
  const dispatches = new Map<string, NonNullable<ReturnType<RunSnapshot['dispatchesByTask']['get']>>>([
    ['t_init', { id: 'ctx_init', task_id: 't_init', run_id: 'run_i03', assignee_orca_session_id: 'sess_shared_i03', dispatched_at: base, completed_at: base + 30_000 }],
    ['t_fu1', { id: 'ctx_fu1', task_id: 't_fu1', run_id: 'run_i03', assignee_orca_session_id: 'sess_shared_i03', follow_up_of_dispatch_id: 'ctx_init', dispatched_at: base + 30_000, completed_at: base + 60_000 }],
    ['t_fu2', { id: 'ctx_fu2', task_id: 't_fu2', run_id: 'run_i03', assignee_orca_session_id: 'sess_shared_i03', follow_up_of_dispatch_id: 'ctx_fu1', dispatched_at: base + 60_000, completed_at: base + 90_000 }],
    ['t_rt1', { id: 'ctx_rt1', task_id: 't_rt1', run_id: 'run_i03', assignee_orca_session_id: 'sess_shared_i03', retry_of_dispatch_id: 'ctx_fu2', dispatched_at: base + 90_000, completed_at: base + 120_000 }],
    ['t_zero', { id: 'ctx_zero', task_id: 't_zero', run_id: 'run_i03', assignee_orca_session_id: 'sess_zero_i03', dispatched_at: base + 10_000, completed_at: base + 20_000 }],
    ['t_unpriced', { id: 'ctx_unpriced', task_id: 't_unpriced', run_id: 'run_i03', assignee_orca_session_id: 'sess_unpriced_i03', dispatched_at: base + 30_000, completed_at: base + 40_000 }],
  ])

  const makeSnap = (tasks: RunSnapshot['tasks']): RunSnapshot => ({
    run: { id: 'run_i03', objective: 'Attribution test', created_at: base, updated_at: base + 120_000 },
    tasks,
    workers: [],
    dispatchesByTask: dispatches,
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  })

  const g1 = buildRunGraph(makeSnap(tasksOrdered), [sharedFile, zeroFile, unknownPriceFile], new RuntimeTracker().snapshot(), 'all', base + 200_000)
  const g2 = buildRunGraph(makeSnap([...tasksOrdered].reverse()), [sharedFile, zeroFile, unknownPriceFile], new RuntimeTracker().snapshot(), 'all', base + 200_000)

  // Total counted once & identical after reversing node order!
  assert.equal(g1.summary.tokens, 15_000)
  assert.equal(g2.summary.tokens, 15_000)

  const getDisp = (g: typeof g1, id: string) => g.tree.children.flatMap((t) => t.children).find((d) => d.id === id)!
  assert.equal(getDisp(g1, 'disp:ctx_init').tokens, 10_000)
  assert.equal(getDisp(g1, 'disp:ctx_init').usageAttribution?.status, 'attributed')
  for (const rolledId of ['disp:ctx_fu1', 'disp:ctx_fu2', 'disp:ctx_rt1']) {
    for (const g of [g1, g2]) {
      const n = getDisp(g, rolledId)
      assert.equal(n.tokens, 0)
      assert.equal(n.usageAttribution?.status, 'shared_session_rolled_up')
      assert.equal(n.usageAttribution?.attributedToNodeId, 'disp:ctx_init')
      assert.equal(n.usageAttribution?.sessionTotalTokens, 10_000)
    }
  }
  assert.equal(getDisp(g1, 'disp:ctx_zero').usageAttribution?.status, 'zero_requests')
  assert.equal(getDisp(g1, 'disp:ctx_unpriced').usageAttribution?.status, 'pricing_unavailable')

  const unpricedRetro = buildRetroReport({
    subjectType: 'session',
    subjectId: 'sess_unpriced_i03',
    subjectLabel: 'Unpriced',
    files: [unknownPriceFile],
    includeMarkdown: true,
    locale: 'en',
  })
  assert.equal(unpricedRetro.facts.estimatedCostUsd, null)
  assert.equal(unpricedRetro.facts.pricingStatus, 'unavailable')
  assert.ok(unpricedRetro.markdown?.includes('Price unknown'))
})

// ============================================================================
// I-04: Request-level allocation across overlapping Runs with exact reconciliation
// ============================================================================

test('I-04: allocates 5 requests (10,20,30,40,50) across overlapping Runs A & B with exact token/cost reconciliation and boundary safety', () => {
  const t0 = 1_700_300_000_000
  const sid = 'sess_coord_multi_wave'
  // Run A: [t0, t0+100), Run B: [t0+50, t0+150) -> overlap is [t0+50, t0+100)
  const r1 = makeReq({ id: 'req_1', provider: 'codex', sessionId: sid, ts: t0 + 10, inputTokens: 10, outputTokens: 0 }) // only A
  const r2 = makeReq({ id: 'req_2', provider: 'codex', sessionId: sid, ts: t0 + 60, inputTokens: 20, outputTokens: 0 }) // overlap + explicit B
  const r3 = makeReq({ id: 'req_3', provider: 'codex', sessionId: sid, ts: t0 + 70, inputTokens: 30, outputTokens: 0 }) // overlap + unbound -> unallocated
  const r4 = makeReq({ id: 'req_4', provider: 'codex', sessionId: sid, ts: t0 + 120, inputTokens: 40, outputTokens: 0 }) // only B
  const r5 = makeReq({ id: 'req_5', provider: 'codex', sessionId: sid, ts: t0 + 200, inputTokens: 50, outputTokens: 0 }) // outside both -> otherActivity

  const file = makeSessionFile({
    sessionId: sid,
    provider: 'codex',
    startMs: t0,
    endMs: t0 + 250,
    requests: [r1, r2, r3, r4, r5],
  })
  // Duplicate file copy to simulate duplicate collection/replay
  const dupFile = { ...file, filePath: '/tmp/dup/copy.jsonl', requests: [r2, r3] }

  const res = allocateRequestsAcrossRuns({
    files: [file, dupFile],
    runs: [
      { runId: 'run_A', startedAt: t0, endedAt: t0 + 100, sessionIds: new Set([sid]) },
      { runId: 'run_B', startedAt: t0 + 50, endedAt: t0 + 150, sessionIds: new Set([sid]) },
    ],
  })

  assert.equal(res.byRun.run_A.totalTokens, 10)
  assert.equal(res.byRun.run_B.totalTokens, 40)
  assert.equal(res.unallocated.totalTokens, 50) // r2 (20) + r3 (30) both overlap A & B
  assert.equal(res.otherActivity.totalTokens, 50)
  assert.equal(res.projectTotal.totalTokens, 150)

  // Request count & cost reconciliation
  assert.equal(
    res.byRun.run_A.requestCount + res.byRun.run_B.requestCount + res.unallocated.requestCount + res.otherActivity.requestCount,
    res.projectTotal.requestCount
  )
  assert.equal(res.projectTotal.requestCount, 5) // duplicates eliminated!
  const sumCost =
    (res.byRun.run_A.estimatedCostUsd ?? 0) +
    (res.byRun.run_B.estimatedCostUsd ?? 0) +
    (res.unallocated.estimatedCostUsd ?? 0) +
    (res.otherActivity.estimatedCostUsd ?? 0)
  assert.ok(Math.abs(sumCost - (res.projectTotal.estimatedCostUsd ?? 0)) < 1e-6)
  assert.equal(res.basisByRun.run_A, 'time_window_estimated')
  assert.equal(res.basisByRun.run_B, 'time_window_estimated')

  // Adjacent windows [t0, t0+100) and [t0+100, t0+200) at exact boundary t0+100 -> belongs ONLY to second window!
  const boundaryReq = makeReq({ id: 'req_b', provider: 'codex', sessionId: sid, ts: t0 + 100, inputTokens: 100, outputTokens: 0 })
  const adjRes = allocateRequestsAcrossRuns({
    files: [makeSessionFile({ sessionId: sid, provider: 'codex', startMs: t0, endMs: t0 + 200, requests: [boundaryReq] })],
    runs: [
      { runId: 'run_1', startedAt: t0, endedAt: t0 + 100, sessionIds: new Set([sid]) },
      { runId: 'run_2', startedAt: t0 + 100, endedAt: t0 + 200, sessionIds: new Set([sid]) },
    ],
  })
  assert.equal(adjRes.byRun.run_1.totalTokens, 0)
  assert.equal(adjRes.byRun.run_2.totalTokens, 100)
  assert.equal(adjRes.unallocated.totalTokens, 0)
  assert.equal(adjRes.basisByRun.run_1, 'none')

  // Final Run's request at ts === endedAt (no adjacent Run starting at endedAt) stays inside that Run!
  const finalEndRes = allocateRequestsAcrossRuns({
    files: [makeSessionFile({ sessionId: sid, provider: 'codex', startMs: t0, endMs: t0 + 100, requests: [boundaryReq] })],
    runs: [{ runId: 'run_only', startedAt: t0, endedAt: t0 + 100, sessionIds: new Set([sid]) }],
  })
  assert.equal(finalEndRes.byRun.run_only.totalTokens, 100)
  assert.equal(finalEndRes.otherActivity.totalTokens, 0)
})

test('I-04: executeRetroQuery splits shared Coordinator session across two Runs without double-counting', async () => {
  const t0 = 1_700_350_000_000
  const coordOrcaId = 'orca_coord_shared'
  const coordFile = makeSessionFile({
    sessionId: 'conv_coord_shared',
    provider: 'agy',
    orcaSessionId: `sha256_32:${sha32(coordOrcaId)}`,
    startMs: t0,
    endMs: t0 + 300_000,
    requests: [
      makeReq({ id: 'c1', provider: 'agy', sessionId: 'conv_coord_shared', ts: t0 + 20_000, inputTokens: 5000, outputTokens: 1000 }),
      makeReq({ id: 'c2', provider: 'agy', sessionId: 'conv_coord_shared', ts: t0 + 150_000, inputTokens: 7000, outputTokens: 2000 }),
    ],
  })
  const makeSnap = (runId: string, start: number, end: number): RunSnapshot => ({
    run: { id: runId, objective: runId, created_at: start, updated_at: end },
    tasks: [{ id: `t_${runId}`, run_id: runId, task_title: 'Task', status: 'completed', created_at: start, completed_at: end }],
    workers: [],
    dispatchesByTask: new Map([
      [`t_${runId}`, { id: `ctx_${runId}`, task_id: `t_${runId}`, run_id: runId, creator_orca_session_id: coordOrcaId, dispatched_at: start, completed_at: end }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  })
  const snapA = makeSnap('run_w0', t0, t0 + 100_000)
  const snapB = makeSnap('run_w1', t0 + 100_000, t0 + 200_000)
  const trackerSnap = new RuntimeTracker().snapshot()
  const graphA = buildRunGraph(snapA, [coordFile], trackerSnap, 'all', t0 + 400_000)
  const graphB = buildRunGraph(snapB, [coordFile], trackerSnap, 'all', t0 + 400_000)
  const siblingRunGraphs = new Map([['run_w0', graphA], ['run_w1', graphB]])

  const retroA = await executeRetroQuery(
    { subjectType: 'run', runId: 'run_w0', locale: 'en' },
    {
      allFiles: [coordFile],
      pricing: {},
      sessionLinks: new Map(),
      siblingRunGraphs,
      trackerSnapshot: trackerSnap,
      worktreeSpace: new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '', stderr: '' })),
      defaultWorkspacePath: '/workspace/proj',
      defaultHistoryDays: 14,
      indexedDays: 14,
      defaultLocale: 'en',
      getRunGraph: async () => graphA,
      resolveScopeMeta: () => ({ scope: 'all', selectedProjectId: null, selectedWorkspacePath: null, childWorktrees: [], projectRootPaths: [], excludeRootPaths: [] }),
      sampleContexts: async () => [],
      shortWorkspaceLabel: (p) => p,
    }
  )
  assert.equal(retroA.facts.totalTokens, 6_000) // Only c1 (5000+1000), NOT c2!
  assert.equal(retroA.facts.allocation?.sharedSessionsCount, 1)
  assert.equal(retroA.facts.allocation?.overlappingRunsCount, 1)
})

// ============================================================================
// I-05: Unified follow-up, retry, chain depth, branching, and rework reasons
// ============================================================================

test('I-05: chain A -> followUp B -> retry C -> retry D reports followUp=1, retry=2, maxChainDepth=3 consistently across graph, sessions, and retro', () => {
  const base = 1_700_400_000_000
  const sessFile = makeSessionFile({ sessionId: 'sess_chain', provider: 'codex', startMs: base, endMs: base + 120_000 })
  const crossRetryFile = makeSessionFile({ sessionId: 'sess_cross_retry', provider: 'codex', startMs: base + 90_000, endMs: base + 120_000 })

  const snap: RunSnapshot = {
    run: { id: 'run_chain', objective: 'Chain test', created_at: base, updated_at: base + 120_000 },
    tasks: [
      { id: 'tA', run_id: 'run_chain', task_title: 'A', status: 'completed', created_at: base, completed_at: base + 30_000 },
      { id: 'tB', run_id: 'run_chain', task_title: 'B', status: 'completed', created_at: base + 30_000, completed_at: base + 60_000 },
      { id: 'tC', run_id: 'run_chain', task_title: 'C', status: 'completed', created_at: base + 60_000, completed_at: base + 90_000 },
      { id: 'tD', run_id: 'run_chain', task_title: 'D', status: 'completed', created_at: base + 90_000, completed_at: base + 120_000 },
    ],
    workers: [
      { dispatchId: 'ctx_A', taskId: 'tA', runId: 'run_chain' },
      { dispatchId: 'ctx_B', taskId: 'tB', runId: 'run_chain' },
      { dispatchId: 'ctx_C', taskId: 'tC', runId: 'run_chain' },
      { dispatchId: 'ctx_D', taskId: 'tD', runId: 'run_chain' },
      // Duplicate replay of ctx_D must NOT inflate retry count!
      { dispatchId: 'ctx_D', taskId: 'tD', runId: 'run_chain' },
    ],
    dispatchesByTask: new Map([
      ['tA', { id: 'ctx_A', task_id: 'tA', run_id: 'run_chain', assignee_orca_session_id: 'sess_chain', dispatched_at: base, completed_at: base + 30_000 }],
      ['tB', { id: 'ctx_B', task_id: 'tB', run_id: 'run_chain', assignee_orca_session_id: 'sess_chain', follow_up_of_dispatch_id: 'ctx_A', dispatched_at: base + 30_000, completed_at: base + 60_000 }],
      ['tC', { id: 'ctx_C', task_id: 'tC', run_id: 'run_chain', assignee_orca_session_id: 'sess_chain', retry_of_dispatch_id: 'ctx_B', dispatched_at: base + 60_000, completed_at: base + 90_000 }],
      ['tD', { id: 'ctx_D', task_id: 'tD', run_id: 'run_chain', assignee_orca_session_id: 'sess_chain', retry_of_dispatch_id: 'ctx_C', dispatched_at: base + 90_000, completed_at: base + 120_000 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }

  const graph = buildRunGraph(snap, [sessFile, crossRetryFile], new RuntimeTracker().snapshot(), 'all', base + 200_000)
  assert.equal(graph.summary.followUpCount, 1)
  assert.equal(graph.summary.retryCount, 2)
  assert.equal(graph.summary.maxChainDepth, 3)

  // Edges distinguish follow_up vs retry
  assert.equal(graph.edges.filter((e) => e.type === 'follow_up').length, 1)
  assert.equal(graph.edges.filter((e) => e.type === 'retry').length, 2)

  // Session summary via shared resolveSessionLinks matches graph counts (NOT double-counted & NOT capped at 1!)
  const resolved = resolveSessionLinks({
    snapshots: [snap],
    files: [sessFile],
    bindings: new RuntimeTracker().snapshot(),
    orcaSourceStatus: 'available',
    checkedScope: 'all_runs',
    nowMs: base + 200_000,
  })
  const sessionsRes = querySessions([sessFile], { scope: 'all', dateRange: 'all' }, {
    historyDays: 365,
    activeWorkspacePath: null,
    sessionLinks: resolved.links,
    linkCoverage: resolved.coverage,
  }, base + 200_000)
  assert.equal(sessionsRes.items[0].followUpCount, 1)
  assert.equal(sessionsRes.items[0].retryCount, 2)
  assert.equal(sessionsRes.items[0].maxChainDepth, 3)

  // Retro reports exact follow-up/retry/chainDepth counts without caller-specific reason heuristics
  const retroChain = buildRetroReport({
    subjectType: 'run',
    subjectId: 'run_chain',
    subjectLabel: 'Chain',
    files: [sessFile],
    graph,
    locale: 'en',
  })
  assert.equal(retroChain.facts.followUpCount, 1)
  assert.equal(retroChain.facts.retryCount, 2)
  assert.equal(retroChain.facts.maxChainDepth, 3)

  // Generic semantic meta tags are preserved without caller-specific schema keys
  const snapWithMeta: RunSnapshot = {
    ...snap,
    tasks: [
      snap.tasks[0],
      {
        ...snap.tasks[1],
        spec: '<!-- meta: {"role":"reviewer","round":4,"tags":["independent","fast"]} -->',
      },
      snap.tasks[2],
      snap.tasks[3],
    ],
  }
  const graphWithMeta = buildRunGraph(snapWithMeta, [sessFile], new RuntimeTracker().snapshot(), 'all', base + 200_000)
  const nodeB = graphWithMeta.tree.children.flatMap((t) => t.children).find((d) => d.id === 'disp:ctx_B')!
  assert.equal(nodeB.meta?.role, 'reviewer')
  assert.equal(nodeB.meta?.round, 4)
  assert.deepEqual(nodeB.meta?.tags, ['independent', 'fast'])

  // Regression: recentFlowEvents returns the LATEST 10 events, not the oldest 10
  const flowEvents = Array.from({ length: 15 }, (_, idx) => ({
    id: `ev_${idx}`,
    ts: base + idx * 1000,
    fromNodeId: 'disp:ctx_A',
    toNodeId: 'disp:ctx_B',
    fromLabel: 'A',
    toLabel: 'B',
    kind: 'handoff' as const,
    summary: `step ${idx}`,
  }))
  const detailRes = buildRunDetailResponse({ ...graph, flowEvents }, { detail: 'compact' })
  assert.equal(detailRes.recentFlowEvents?.length, 10)
  assert.equal(detailRes.recentFlowEvents?.[0].id, 'ev_5')
  assert.equal(detailRes.recentFlowEvents?.[9].id, 'ev_14')

  // Regression: two-pass linking ensures a heuristic dispatch starting earlier never steals an exact dispatch's session
  const targetAgyOrca = 'orca_exact_target'
  const exactAgyFile = makeSessionFile({
    sessionId: 'conv_exact_agy',
    provider: 'agy',
    cwd: '/workspace/two-pass',
    orcaSessionId: `sha256_32:${sha32(targetAgyOrca)}`,
    startMs: base + 10_000,
    endMs: base + 60_000,
  })
  const twoPassSnap: RunSnapshot = {
    run: { id: 'run_twopass', objective: 'Two-pass', created_at: base, updated_at: base + 120_000 },
    tasks: [
      { id: 't_early_h', run_id: 'run_twopass', task_title: 'Heuristic Early', status: 'completed', created_at: base + 10_000 },
      { id: 't_late_e', run_id: 'run_twopass', task_title: 'Exact Late', status: 'completed', created_at: base + 15_000 },
    ],
    workers: [
      { dispatchId: 'ctx_early_h', taskId: 't_early_h', runId: 'run_twopass', projection: { provider: { id: 'agy' }, workspace: { id: 'p::/workspace/two-pass' } } },
      { dispatchId: 'ctx_late_e', taskId: 't_late_e', runId: 'run_twopass', projection: { provider: { id: 'agy' }, workspace: { id: 'p::/workspace/two-pass' } } },
    ],
    dispatchesByTask: new Map([
      ['t_early_h', { id: 'ctx_early_h', task_id: 't_early_h', run_id: 'run_twopass', dispatched_at: base + 10_000, completed_at: base + 50_000 }],
      ['t_late_e', { id: 'ctx_late_e', task_id: 't_late_e', run_id: 'run_twopass', assignee_orca_session_id: targetAgyOrca, dispatched_at: base + 15_000, completed_at: base + 60_000 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  const twoPassGraph = buildRunGraph(twoPassSnap, [exactAgyFile], new RuntimeTracker().snapshot(), 'all', base + 120_000)
  const tpNodes = twoPassGraph.tree.children.flatMap((t) => t.children)
  const earlyH = tpNodes.find((d) => d.id === 'disp:ctx_early_h')!
  const lateE = tpNodes.find((d) => d.id === 'disp:ctx_late_e')!
  assert.equal(lateE.confidence, 'exact')
  assert.equal(lateE.usageAttribution?.status, 'attributed')
  assert.equal(earlyH.confidence, 'unlinked')
})

// ============================================================================
// I-06: Prompt & Skill examples pass strict MCP tool schemas; no legacy target/100% Exact
// ============================================================================

test('I-06: BEST_PRACTICE_PROMPT and standalone SKILL.md stay schema-valid against MCP_TOOLS', () => {
  assert.ok(!BEST_PRACTICE_PROMPT.includes('100% Exact'), 'Should not overpromise 100% Exact linkage')
  assert.ok(!BEST_PRACTICE_PROMPT.includes('target: "session:'), 'Should not use invalid target parameter for insight_retro')

  const skillPath = path.resolve(process.cwd(), 'skills/orca-insighter/SKILL.md')
  assert.ok(fs.existsSync(skillPath), 'Expected standalone skills/orca-insighter/SKILL.md to exist')
  const skillText = fs.readFileSync(skillPath, 'utf8')
  assert.ok(skillText.includes('name: orca-insighter'))
  assert.ok(skillText.includes('insight_run'))
  assert.ok(skillText.includes('insight_retro'))
  for (const tool of MCP_TOOLS) {
    assert.ok(skillText.includes(tool.name), `Expected ${tool.name} in SKILL.md`)
  }
  assert.ok(skillText.includes('recentFlowEvents'), 'Expected recentFlowEvents in SKILL.md')
  assert.ok(!skillText.includes('`flowEvents`'), 'Expected stale `flowEvents` field name to be removed from SKILL.md')
  assert.ok(skillText.includes('npx skills add lyousan/orca-insighter'), 'Expected standard npx skills add command in SKILL.md')
  assert.ok(BEST_PRACTICE_PROMPT.includes('recentFlowEvents'), 'Expected recentFlowEvents in BEST_PRACTICE_PROMPT')
  assert.ok(!BEST_PRACTICE_PROMPT.includes('`flowEvents`'), 'Expected stale `flowEvents` field name to be removed from BEST_PRACTICE_PROMPT')

  // Validate JSON insight_retro examples in SKILL.md against insight_retro inputSchema
  const retroTool = MCP_TOOLS.find((t) => t.name === 'insight_retro')!
  const schemaProps = (retroTool.inputSchema as { properties: Record<string, { enum?: string[] }> }).properties
  const jsonBlocks = [...skillText.matchAll(/```json\n([\s\S]*?)\n[ \t]*```/g)].map(
    (m) => JSON.parse(m[1]) as Record<string, unknown>
  )
  const retroExamples = jsonBlocks.filter((b) => 'subjectType' in b)
  assert.ok(retroExamples.length >= 2, 'Expected at least 2 insight_retro JSON examples in SKILL.md')
  for (const ex of retroExamples) {
    for (const [k, v] of Object.entries(ex)) {
      assert.ok(k in schemaProps, `Invalid insight_retro property in SKILL.md example: ${k}`)
      if (schemaProps[k].enum) {
        assert.ok(schemaProps[k].enum!.includes(String(v)), `Invalid enum value for ${k}: ${v}`)
      }
    }
  }
})

// ============================================================================
// I-07, I-08, I-09 (P2): Context fields, open gate wait union, Git commit SHA dedup
// ============================================================================

test('I-07/I-08/I-09: exposes context compaction/truncation/coverage, open-gate wait union, and multi-worktree commit SHA deduplication', async () => {
  // I-08: Open gate duration & overlapping wait union
  const base = 1_700_500_000_000
  const nowMs = base + 120_000
  const snapGate: RunSnapshot = {
    run: { id: 'run_gate', objective: 'Gate wait union', created_at: base, updated_at: nowMs },
    tasks: [{ id: 'tg1', run_id: 'run_gate', task_title: 'Blocked', status: 'in_progress', created_at: base, completed_at: base + 60_000 }],
    workers: [],
    dispatchesByTask: new Map([
      ['tg1', { id: 'ctx_g1', task_id: 'tg1', run_id: 'run_gate', dispatched_at: base, completed_at: base + 60_000 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [
      { id: 'gate_open', task_id: 'tg1', status: 'open', title: 'Approve deploy', created_at: base + 30_000, resolved_at: null },
    ],
    warnings: [],
  }
  const gGate = buildRunGraph(snapGate, [], new RuntimeTracker().snapshot(), 'all', nowMs)
  assert.equal(gGate.gates[0].isOpen, true)
  assert.equal(gGate.gates[0].openDurationMs, 90_000)
  assert.equal(gGate.summary.waitBreakdown?.openGateCount, 1)
  assert.equal(gGate.summary.waitBreakdown?.humanGateMs, 90_000)
  assert.equal(gGate.summary.waitBreakdown?.workerWaitMs, 60_000)
  // [0, 60s] U [30s, 120s] = [0, 120s] -> union=120s, overlap=30s
  assert.equal(gGate.summary.waitBreakdown?.unionWaitMs, 120_000)
  assert.equal(gGate.summary.waitBreakdown?.overlappingWaitMs, 30_000)
  assert.equal(gGate.summary.waitBreakdown?.criticalPathKnown, false) // unlinked dispatch -> indeterminate critical path

  // I-09: Multi-worktree shared commit SHA deduplication + committed/uncommitted split
  const collector = new WorktreeSpaceCollector(async (_cmd, args) => {
    const joined = args.join(' ')
    if (joined.includes('rev-parse')) return { ok: true, stdout: 'true\n', stderr: '' }
    if (joined.includes('log')) {
      return {
        ok: true,
        stdout: 'COMMIT:abc123shared\n10\t2\tsrc/app.ts\n',
        stderr: '',
      }
    }
    if (joined.includes('diff --numstat')) {
      return { ok: true, stdout: '4\t1\tsrc/wip.ts\n', stderr: '' }
    }
    if (joined.includes('diff --cached')) return { ok: true, stdout: '', stderr: '' }
    if (joined.includes('status --porcelain')) return { ok: true, stdout: '', stderr: '' }
    return { ok: true, stdout: '', stderr: '' }
  })
  const gitRes = await collector.measureWindowChanges(['/repo/wt1', '/repo/wt2'], {
    sinceMs: base,
    untilMs: nowMs,
    includeUncommitted: true,
    attributionHint: 'worktree_window',
    force: true,
  })
  assert.equal(gitRes.commitsCount, 1)
  assert.equal(gitRes.deduplicatedCommits, 1)
  assert.equal(gitRes.committed?.insertions, 10)
  assert.equal(gitRes.committed?.deletions, 2)
  assert.equal(gitRes.uncommitted?.insertions, 8) // 4 in wt1 + 4 in wt2
  assert.equal(gitRes.diffMode, 'cumulative_commits_plus_working_tree')

  // I-07: Context breakdown distinguishes current vs peak vs cumulative input, compaction pre/post, Top-N truncation
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-i07-'))
  try {
    const filePath = path.join(tmp, 'codex-ctx.jsonl')
    const toolEvents: string[] = []
    for (let i = 1; i <= 8; i++) {
      toolEvents.push(
        JSON.stringify({
          timestamp: new Date(base + i * 1000).toISOString(),
          type: 'response_item',
          payload: { type: 'function_call', call_id: `c${i}`, name: `tool_${i}`, arguments: '{"q":"hello"}' },
        }),
        JSON.stringify({
          timestamp: new Date(base + i * 1000 + 200).toISOString(),
          type: 'response_item',
          payload: { type: 'function_call_output', call_id: `c${i}`, output: 'x'.repeat(200 * i) },
        })
      )
    }
    fs.writeFileSync(filePath, toolEvents.join('\n') + '\n', 'utf8')
    const ctxFile = makeSessionFile({
      sessionId: 'sess_i07_ctx',
      provider: 'codex',
      startMs: base,
      endMs: base + 20_000,
      requests: [
        makeReq({ id: 'r1', provider: 'codex', sessionId: 'sess_i07_ctx', ts: base + 1000, inputTokens: 20_000, cacheReadTokens: 20_000, contextUsed: 80_000 }),
        makeReq({ id: 'r2', provider: 'codex', sessionId: 'sess_i07_ctx', ts: base + 5000, inputTokens: 10_000, cacheReadTokens: 15_000, contextUsed: 35_000 }), // compaction drop!
      ],
    })
    ctxFile.filePath = filePath
    const breakdown = await analyzeSessionContext(ctxFile)
    assert.ok(typeof breakdown.sampledAt === 'number')
    assert.equal(breakdown.currentContextUsed, 35_000)
    assert.equal(breakdown.peakContextUsed, 80_000)
    assert.equal(breakdown.cumulativeInputTokens, 65_000)
    assert.equal(breakdown.preCompactionPeak, 80_000)
    assert.equal(breakdown.postCompactionLatest, 35_000)
    assert.equal(breakdown.topToolsTruncated, true)
    assert.equal(breakdown.totalToolsObserved, 8)
    assert.equal(breakdown.signalCoverage?.toolErrorsSupported, false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

// ============================================================================
// Multi-relay Coordinator attribution (`coordinatorLinks`)
// ============================================================================

test('multi-relay coordinators: attributes all exact coordinatedRunIds sessions into coordinatorLinks, timeline, links, and retro without double-counting or heuristic leakage', async () => {
  const t0 = 1_700_500_000_000
  const runId = 'run_relay_multi'
  const ws = '/workspace/relay-proj'

  const coord1 = makeSessionFile({
    sessionId: 'c1111111-relay-wave1',
    provider: 'codex',
    cwd: ws,
    coordinatedRunIds: [runId],
    startMs: t0,
    endMs: t0 + 60_000,
    requests: [
      makeReq({ id: 'rc1_1', provider: 'codex', sessionId: 'c1111111-relay-wave1', ts: t0 + 10_000, model: 'gpt-5', inputTokens: 5_000, outputTokens: 1_000 }),
    ],
  })
  const coord2 = makeSessionFile({
    sessionId: 'c2222222-relay-wave2',
    provider: 'codex',
    cwd: ws,
    coordinatedRunIds: [runId],
    startMs: t0 + 90_000,
    endMs: t0 + 320_000,
    requests: [
      makeReq({ id: 'rc2_in', provider: 'codex', sessionId: 'c2222222-relay-wave2', ts: t0 + 110_000, model: 'gpt-5', inputTokens: 7_000, outputTokens: 2_000 }),
      // Out-of-window later activity must be excluded by time_window_estimated allocation
      makeReq({ id: 'rc2_out', provider: 'codex', sessionId: 'c2222222-relay-wave2', ts: t0 + 300_000, model: 'gpt-5', inputTokens: 20_000, outputTokens: 5_000 }),
    ],
  })
  const workerOrcaId = 'orca_worker_relay_1'
  const worker1 = makeSessionFile({
    sessionId: 'w1111111-impl',
    provider: 'agy',
    cwd: ws,
    orcaSessionId: `sha256_32:${sha32(workerOrcaId)}`,
    startMs: t0 + 20_000,
    endMs: t0 + 150_000,
    requests: [
      makeReq({ id: 'rw1_1', provider: 'agy', sessionId: 'w1111111-impl', ts: t0 + 40_000, model: 'gpt-5', inputTokens: 4_000, outputTokens: 1_000 }),
    ],
  })
  // Unverified same-directory session without coordinatedRunIds or creator binding must NEVER be pulled in
  const bystander = makeSessionFile({
    sessionId: 'b9999999-unrelated',
    provider: 'codex',
    cwd: ws,
    startMs: t0 + 30_000,
    endMs: t0 + 120_000,
    requests: [
      makeReq({ id: 'rby_1', provider: 'codex', sessionId: 'b9999999-unrelated', ts: t0 + 50_000, model: 'gpt-5', inputTokens: 35_000, outputTokens: 5_000 }),
    ],
  })

  const snap: RunSnapshot = {
    run: { id: runId, objective: 'Multi-wave relay run', created_at: t0, updated_at: t0 + 160_000 },
    tasks: [
      { id: 't_w1', run_id: runId, task_title: '[Implementer] Wave 1 task', status: 'completed', created_at: t0 + 20_000, completed_at: t0 + 150_000 },
    ],
    workers: [
      { dispatchId: 'ctx_w1', taskId: 't_w1', runId, projection: { provider: { id: 'antigravity' }, workspace: { id: `repo::${ws}` } } },
    ],
    dispatchesByTask: new Map([
      ['t_w1', { id: 'ctx_w1', task_id: 't_w1', run_id: runId, assignee_orca_session_id: workerOrcaId, dispatched_at: t0 + 20_000, completed_at: t0 + 150_000 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }

  const allFiles = [bystander, coord2, worker1, coord1]
  const trackerSnap = new RuntimeTracker().snapshot()
  const graph = buildRunGraph(snap, allFiles, trackerSnap, 'all', t0 + 400_000)

  // 1. Both relay coordinators appear in coordinatorLinks; coordinatorLink stays backward-compatible; bystander excluded
  assert.equal(graph.run.coordinatorLink?.status, 'bound_exact')
  assert.equal(graph.run.coordinatorLink?.sessionId, 'c1111111-relay-wave1')
  assert.equal(graph.run.coordinatorLink?.reason, 'coordinator_transcript_orchestration_cmd')
  assert.equal(graph.run.coordinatorLink?.candidateCount, 2)
  assert.deepEqual(
    graph.run.coordinatorLinks?.map((c) => c.sessionId),
    ['c1111111-relay-wave1', 'c2222222-relay-wave2']
  )
  assert.ok(!graph.run.coordinatorLinks?.some((c) => c.sessionId === 'b9999999-unrelated'))

  // 2. Root Run lane & usageAttribution merge both relay coordinators' tokens and active timeline
  const runLane = graph.timeline.lanes.find((l) => l.nodeId === `run:${runId}`)
  assert.ok(runLane)
  assert.equal(runLane!.tokens, 6_000 + 34_000) // coord1 (6k) + coord2 whole session (9k+25k), never bystander (40k)
  assert.equal(graph.tree.usageAttribution?.sessionTotalTokens, 40_000)
  assert.equal(graph.tree.usageAttribution?.sessionRequestCount, 3)
  assert.ok(runLane!.segments.some((s) => s.startMs <= t0 + 12_000))
  assert.ok(runLane!.segments.some((s) => s.startMs >= t0 + 100_000))

  // 3. resolveSessionLinks binds both relay coordinators to the Run and leaves bystander unlinked
  const resolved = resolveSessionLinks({
    snapshots: [snap],
    files: allFiles,
    bindings: trackerSnap,
    orcaSourceStatus: 'available',
    checkedScope: 'all_runs',
    nowMs: t0 + 400_000,
  })
  assert.equal(resolved.links.get('c1111111-relay-wave1')?.runId, runId)
  assert.equal(resolved.links.get('c1111111-relay-wave1')?.confidence, 'exact')
  assert.equal(resolved.links.get('c2222222-relay-wave2')?.runId, runId)
  assert.equal(resolved.links.get('c2222222-relay-wave2')?.confidence, 'exact')
  assert.equal(resolved.links.get('c2222222-relay-wave2')?.agentRole, 'coordinator')
  assert.equal(resolved.links.get('b9999999-unrelated')?.runId, null)

  // 4. executeRetroQuery includes BOTH relay coordinators' in-window tokens & cost, excludes out-of-window & bystander
  const retroDeps = {
    allFiles,
    pricing: {},
    sessionLinks: resolved.links,
    siblingRunGraphs: new Map([[runId, graph]]),
    trackerSnapshot: trackerSnap,
    worktreeSpace: new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '', stderr: '' })),
    defaultWorkspacePath: ws,
    defaultHistoryDays: 14,
    indexedDays: 14,
    defaultLocale: 'en' as const,
    getRunGraph: async () => graph,
    resolveScopeMeta: () => ({ scope: 'all' as const, selectedProjectId: null, selectedWorkspacePath: null, childWorktrees: [], projectRootPaths: [], excludeRootPaths: [] }),
    sampleContexts: async () => [],
    shortWorkspaceLabel: (p: string) => p,
  }
  const retroEn = await executeRetroQuery({ subjectType: 'run', runId, locale: 'en', includeMarkdown: true }, retroDeps)
  const retroZh = await executeRetroQuery({ subjectType: 'run', runId, locale: 'zh', includeMarkdown: true }, retroDeps)

  assert.equal(retroEn.subject.coordinatorLink?.sessionId, 'c1111111-relay-wave1')
  assert.deepEqual(
    retroEn.subject.coordinatorLinks?.map((c) => c.sessionId),
    ['c1111111-relay-wave1', 'c2222222-relay-wave2']
  )
  // coord1 in-window (6k) + coord2 in-window (9k) + worker1 (5k) = 20k; rc2_out (25k) goes to otherActivity; bystander (40k) excluded
  assert.equal(retroEn.facts.totalTokens, 20_000)
  assert.equal(retroEn.facts.requestCount, 3)
  assert.equal(retroEn.facts.sessionCount, 3)
  assert.equal(retroEn.facts.allocation?.basis, 'time_window_estimated')
  assert.equal(retroEn.facts.allocation?.otherActivityTokens, 25_000)
  assert.ok(retroEn.facts.estimatedCostUsd !== null && retroEn.facts.estimatedCostUsd > 0)

  // Exact cost check: matches exact sum of in-window requests for coord1 + coord2_in + worker1 (no double-count, no out-of-window)
  const expectedCostRetro = buildRetroReport({
    subjectType: 'run',
    subjectId: runId,
    subjectLabel: 'Expected exact in-window',
    files: [
      coord1,
      { ...coord2, requests: [coord2.requests[0]] },
      worker1,
    ],
    locale: 'en',
  })
  assert.equal(retroEn.facts.estimatedCostUsd, expectedCostRetro.facts.estimatedCostUsd)
  const singleOnlyRetro = buildRetroReport({
    subjectType: 'run',
    subjectId: runId,
    subjectLabel: 'Single only',
    files: [coord1, worker1],
    locale: 'en',
  })
  assert.ok(retroEn.facts.estimatedCostUsd! > (singleOnlyRetro.facts.estimatedCostUsd ?? 0))

  const topSids = retroEn.breakdowns.topSessions.map((r) => r.sessionId)
  assert.ok(topSids.includes('c1111111-relay-wave1'))
  assert.ok(topSids.includes('c2222222-relay-wave2'))
  assert.ok(topSids.includes('w1111111-impl'))
  assert.ok(!topSids.includes('b9999999-unrelated'))

  // Markdown shows concise relay summary in both locales
  assert.ok(retroEn.markdown?.includes('2 relay sessions (`c1111111` → `c2222222`)'), `unexpected EN md:\n${retroEn.markdown}`)
  assert.ok(retroZh.markdown?.includes('接力 2 会话 (`c1111111` → `c2222222`)'), `unexpected ZH md:\n${retroZh.markdown}`)

  // 5. R1 + R2 + R3: Shared dispatch-coordinator retains identity in coordinatorLinks, avoids double-billing,
  //    and deduplicates same sessionId across multiple filePaths in both graph and retro
  const sharedRunId = 'run_relay_shared_disp'
  const sharedCoord1 = makeSessionFile({
    sessionId: 'cs111111',
    provider: 'codex',
    cwd: ws,
    coordinatedRunIds: [sharedRunId],
    startMs: t0,
    endMs: t0 + 60_000,
    requests: [makeReq({ id: 'rcs1', provider: 'codex', sessionId: 'cs111111', ts: t0 + 10_000, model: 'gpt-5', inputTokens: 5_000, outputTokens: 1_000 })],
  })
  const sharedCoord2AsDisp = makeSessionFile({
    sessionId: 'cs222222',
    provider: 'codex',
    filePath: '/tmp/fixtures/codex/cs222222-live.jsonl',
    cwd: ws,
    coordinatedRunIds: [sharedRunId],
    startMs: t0 + 20_000,
    endMs: t0 + 80_000,
    requests: [makeReq({ id: 'rcs2', provider: 'codex', sessionId: 'cs222222', ts: t0 + 30_000, model: 'gpt-5', inputTokens: 8_000, outputTokens: 2_000 })],
  })
  const sharedCoord2DupPath = makeSessionFile({
    sessionId: 'cs222222',
    provider: 'codex',
    filePath: '/tmp/fixtures/codex/cs222222-archive.jsonl',
    cwd: ws,
    coordinatedRunIds: [sharedRunId],
    startMs: t0 + 20_000,
    endMs: t0 + 80_000,
    requests: [makeReq({ id: 'rcs2', provider: 'codex', sessionId: 'cs222222', ts: t0 + 30_000, model: 'gpt-5', inputTokens: 8_000, outputTokens: 2_000 })],
  })
  const sharedSnap: RunSnapshot = {
    run: { id: sharedRunId, objective: 'Shared dispatch relay', created_at: t0, updated_at: t0 + 100_000 },
    tasks: [{ id: 't_sh', run_id: sharedRunId, task_title: 'Task', status: 'completed', created_at: t0 + 20_000, completed_at: t0 + 80_000 }],
    workers: [{ dispatchId: 'ctx_sh', taskId: 't_sh', runId: sharedRunId }],
    dispatchesByTask: new Map([
      ['t_sh', { id: 'ctx_sh', task_id: 't_sh', run_id: sharedRunId, creator_orca_session_id: 'cs222222', assignee_orca_session_id: 'cs222222', dispatched_at: t0 + 20_000, completed_at: t0 + 80_000 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  const sharedAllFiles = [sharedCoord1, sharedCoord2AsDisp, sharedCoord2DupPath]
  const gShared = buildRunGraph(sharedSnap, sharedAllFiles, trackerSnap, 'all', t0 + 200_000)
  // R1: Identity preserved for both cs111111 (primary, unclaimed) and cs222222 (shared with dispatch)
  assert.equal(gShared.run.coordinatorLink?.sessionId, 'cs111111')
  assert.deepEqual(
    gShared.run.coordinatorLinks?.map((c) => c.sessionId),
    ['cs111111', 'cs222222']
  )
  const sharedRunLane = gShared.timeline.lanes.find((l) => l.nodeId === `run:${sharedRunId}`)
  // R2 + R3: cs222222 is owned by disp:ctx_sh (10k), so runLane only attributes cs111111 (6k); summary = 16k (not 26k!)
  assert.equal(sharedRunLane?.tokens, 6_000)
  assert.equal(gShared.summary.tokens, 16_000)

  // R2: executeRetroQuery deduplicates same sessionId across multiple filePaths (6k + 10k = 16k, NOT 26k!)
  const sharedRetro = await executeRetroQuery(
    { subjectType: 'run', runId: sharedRunId, locale: 'en' },
    {
      ...retroDeps,
      allFiles: sharedAllFiles,
      sessionLinks: new Map(),
      siblingRunGraphs: new Map([[sharedRunId, gShared]]),
      getRunGraph: async () => gShared,
    }
  )
  assert.equal(sharedRetro.facts.totalTokens, 16_000)
  assert.equal(sharedRetro.facts.sessionCount, 2)
  assert.equal(sharedRetro.facts.requestCount, 2)
  const expectedSharedCost = buildRetroReport({
    subjectType: 'run',
    subjectId: sharedRunId,
    subjectLabel: 'Expected shared',
    files: [sharedCoord1, sharedCoord2AsDisp],
    locale: 'en',
  }).facts.estimatedCostUsd
  assert.equal(sharedRetro.facts.estimatedCostUsd, expectedSharedCost)

  // 6. R1 + R2: External-parent relay coordinator retained in coordinatorLinks AND dispatch-owned child session not double-mounted as subagent
  const extRunId = 'run_relay_ext_and_child'
  const coordExt1 = makeSessionFile({
    sessionId: 'ce111111',
    provider: 'codex',
    cwd: ws,
    coordinatedRunIds: [extRunId],
    startMs: t0,
    endMs: t0 + 40_000,
    requests: [makeReq({ id: 'rce1', provider: 'codex', sessionId: 'ce111111', ts: t0 + 10_000, inputTokens: 5_000, outputTokens: 1_000 })],
  })
  const coordExt2Forked = makeSessionFile({
    sessionId: 'ce222222',
    provider: 'codex',
    parentSessionId: 'external_parent_outside_run',
    cwd: ws,
    coordinatedRunIds: [extRunId],
    startMs: t0 + 50_000,
    endMs: t0 + 90_000,
    requests: [makeReq({ id: 'rce2', provider: 'codex', sessionId: 'ce222222', ts: t0 + 60_000, inputTokens: 8_000, outputTokens: 2_000 })],
  })
  const childOwnedByDisp = makeSessionFile({
    sessionId: 'ce_child_disp',
    provider: 'codex',
    parentSessionId: 'ce111111',
    cwd: ws,
    startMs: t0 + 15_000,
    endMs: t0 + 35_000,
    requests: [makeReq({ id: 'rcec', provider: 'codex', sessionId: 'ce_child_disp', ts: t0 + 20_000, inputTokens: 1_500, outputTokens: 500 })],
  })
  const extSnap: RunSnapshot = {
    run: { id: extRunId, objective: 'Ext parent & child disp', created_at: t0, updated_at: t0 + 100_000 },
    tasks: [{ id: 't_ec', run_id: extRunId, task_title: 'Child Disp Task', status: 'completed', created_at: t0 + 15_000, completed_at: t0 + 35_000 }],
    workers: [{ dispatchId: 'ctx_ec', taskId: 't_ec', runId: extRunId }],
    dispatchesByTask: new Map([
      ['t_ec', { id: 'ctx_ec', task_id: 't_ec', run_id: extRunId, assignee_orca_session_id: 'ce_child_disp', dispatched_at: t0 + 15_000, completed_at: t0 + 35_000 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  const gExt = buildRunGraph(extSnap, [coordExt1, coordExt2Forked, childOwnedByDisp], trackerSnap, 'all', t0 + 200_000)
  // R1: External-parent relay coordinator ce222222 is preserved in coordinatorLinks
  assert.deepEqual(
    gExt.run.coordinatorLinks?.map((c) => c.sessionId),
    ['ce111111', 'ce222222']
  )
  // R2: childOwnedByDisp (2k) is already owned by disp:ctx_ec so must NOT be re-mounted as coordinator subagent (no 4k double-count!)
  assert.equal(gExt.summary.subagentCount, 0)
  assert.equal(gExt.summary.tokens, 6_000 + 10_000 + 2_000)

  // 7. R3: Zero-child Run with 2 relay coordinators (6k + 10k = 16k) reports summary.tokens = 16k and CLI displays 16.0K
  const noChildRunId = 'run_relay_no_children'
  const nc1 = makeSessionFile({
    sessionId: 'nc111111',
    provider: 'codex',
    cwd: ws,
    coordinatedRunIds: [noChildRunId],
    startMs: t0,
    endMs: t0 + 30_000,
    requests: [makeReq({ id: 'rnc1', provider: 'codex', sessionId: 'nc111111', ts: t0 + 10_000, inputTokens: 5_000, outputTokens: 1_000 })],
  })
  const nc2 = makeSessionFile({
    sessionId: 'nc222222',
    provider: 'codex',
    cwd: ws,
    coordinatedRunIds: [noChildRunId],
    startMs: t0 + 40_000,
    endMs: t0 + 70_000,
    requests: [makeReq({ id: 'rnc2', provider: 'codex', sessionId: 'nc222222', ts: t0 + 50_000, inputTokens: 8_000, outputTokens: 2_000 })],
  })
  const noChildSnap: RunSnapshot = {
    run: { id: noChildRunId, objective: 'Coordinator-only relay run', created_at: t0, updated_at: t0 + 80_000 },
    tasks: [],
    workers: [],
    dispatchesByTask: new Map(),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  const gNoChild = buildRunGraph(noChildSnap, [nc1, nc2], trackerSnap, 'all', t0 + 200_000)
  assert.equal(gNoChild.summary.tokens, 16_000)
  assert.equal(gNoChild.tree.tokens, 16_000)
  assert.equal(gNoChild.tree.requestCount, 2)
  const noChildDetail = buildRunDetailResponse(gNoChild)
  const cliNoChild = await runCli(['run', noChildRunId], {
    service: { getRunDetail: async () => noChildDetail } as unknown as InsighterService,
  })
  assert.equal(cliNoChild.exitCode, 0)
  assert.ok(cliNoChild.stdout.includes('tokens=16.0K'), `Expected tokens=16.0K in CLI output:\n${cliNoChild.stdout}`)
  assert.ok(cliNoChild.stdout.includes('relay=2[nc111111,nc222222]'), `Expected relay=2 in CLI output:\n${cliNoChild.stdout}`)

  // 8. R4: Mixed log-derived coordinator + runtime-only coordinator preserves BOTH sessions' active segments in merged root timeline
  const mixedRunId = 'run_relay_mixed_segs'
  const coordLog = makeSessionFile({
    sessionId: 'mx_log_coord',
    provider: 'codex',
    cwd: ws,
    coordinatedRunIds: [mixedRunId],
    startMs: t0 + 10_000,
    endMs: t0 + 15_000,
    requests: [
      makeReq({ id: 'rmx1', provider: 'codex', sessionId: 'mx_log_coord', ts: t0 + 15_000, durationMs: 5_000, inputTokens: 3_000, outputTokens: 1_000 }),
    ],
  })
  const coordRtOnly = makeSessionFile({
    sessionId: 'mx_rt_coord',
    provider: 'codex',
    cwd: ws,
    coordinatedRunIds: [mixedRunId],
    startMs: t0 + 80_000,
    endMs: t0 + 110_000,
    requests: [],
  })
  const mixedTracker = new RuntimeTracker()
  mixedTracker.recordStatusChanged({ sessionId: 'mx_rt_coord', state: 'working', receivedAt: t0 + 80_000 })
  mixedTracker.recordStatusChanged({ sessionId: 'mx_rt_coord', state: 'done', receivedAt: t0 + 105_000 })
  const mixedSnap: RunSnapshot = {
    run: { id: mixedRunId, objective: 'Mixed log + runtime relay', created_at: t0, updated_at: t0 + 120_000 },
    tasks: [],
    workers: [],
    dispatchesByTask: new Map(),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  const gMixed = buildRunGraph(mixedSnap, [coordLog, coordRtOnly], mixedTracker.snapshot(), 'all', t0 + 200_000)
  const mixedRunLane = gMixed.timeline.lanes.find((l) => l.nodeId === `run:${mixedRunId}`)
  assert.ok(mixedRunLane)
  assert.ok(
    mixedRunLane!.segments.some((s) => s.kind === 'active' && s.startMs <= t0 + 15_000),
    `Expected log coordinator active segment in ${JSON.stringify(mixedRunLane!.segments)}`
  )
  assert.ok(
    mixedRunLane!.segments.some((s) => s.kind === 'active' && s.startMs >= t0 + 80_000 && s.endMs >= t0 + 105_000),
    `Expected runtime-only coordinator active segment in ${JSON.stringify(mixedRunLane!.segments)}`
  )
  assert.equal(mixedRunLane!.activeMs, 30_000)
  assert.equal(gMixed.summary.activeMs, 30_000)

  // 8b. R4 boundary: 5s log coordinator + runtime-only relay coordinator with 41 × 1s working intervals (1/min)
  //     must report exact 46s activeMs/wallMs in BOTH Run summary and Retro (NOT 105s inflated by capSegments),
  //     while keeping display segments capped at <= 40.
  const rt41RunId = 'run_relay_rt41_uncapped_timing'
  const log5s = makeSessionFile({
    sessionId: 'rt41_log_5s',
    provider: 'codex',
    cwd: ws,
    coordinatedRunIds: [rt41RunId],
    startMs: t0 + 10_000,
    endMs: t0 + 15_000,
    requests: [
      makeReq({ id: 'rrt41_log', provider: 'codex', sessionId: 'rt41_log_5s', ts: t0 + 15_000, durationMs: 5_000, inputTokens: 2_000, outputTokens: 500 }),
    ],
  })
  const rt41Coord = makeSessionFile({
    sessionId: 'rt41_runtime_only',
    provider: 'codex',
    cwd: ws,
    coordinatedRunIds: [rt41RunId],
    startMs: t0 + 60_000,
    endMs: t0 + 41 * 60_000 + 1_000,
    requests: [],
  })
  const rt41Tracker = new RuntimeTracker()
  for (let i = 1; i <= 41; i++) {
    const s = t0 + i * 60_000
    rt41Tracker.recordStatusChanged({ sessionId: 'rt41_runtime_only', state: 'working', receivedAt: s })
    rt41Tracker.recordStatusChanged({ sessionId: 'rt41_runtime_only', state: 'done', receivedAt: s + 1_000 })
  }
  const rt41Snap: RunSnapshot = {
    run: { id: rt41RunId, objective: '41 runtime intervals exact timing', created_at: t0, updated_at: t0 + 42 * 60_000 },
    tasks: [],
    workers: [],
    dispatchesByTask: new Map(),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  const rt41TrackerSnap = rt41Tracker.snapshot()
  const gRt41 = buildRunGraph(rt41Snap, [log5s, rt41Coord], rt41TrackerSnap, 'all', t0 + 43 * 60_000)
  const rt41Lane = gRt41.timeline.lanes.find((l) => l.nodeId === `run:${rt41RunId}`)
  assert.ok(rt41Lane)
  assert.equal(gRt41.summary.activeMs, 46_000)
  assert.equal(gRt41.summary.wallMs, 46_000)
  assert.equal(rt41Lane!.activeMs, 46_000)
  assert.equal(rt41Lane!.wallMs, 46_000)
  assert.ok(rt41Lane!.segments.length <= 40, `Expected display segments capped at <=40, got ${rt41Lane!.segments.length}`)
  assert.equal(rt41Lane!.segments.length, 40)

  const rt41Retro = await executeRetroQuery(
    { subjectType: 'run', runId: rt41RunId, locale: 'en' },
    {
      ...retroDeps,
      allFiles: [log5s, rt41Coord],
      sessionLinks: new Map(),
      siblingRunGraphs: new Map([[rt41RunId, gRt41]]),
      trackerSnapshot: rt41TrackerSnap,
      getRunGraph: async () => gRt41,
    }
  )
  assert.equal(rt41Retro.facts.activeMs, 46_000)
  assert.equal(rt41Retro.facts.wallMs, 46_000)

  // 8c. R2 boundary: same sessionId across two paths where old short file holds unique orcaSessionId (2 reqs / 2400)
  //     and full copy holds all 3 reqs (5600) must reconcile identically (5600 / 3) across Run summary, dispatch, coordinator, and Retro.
  const crossPathRunId = 'run_r2_cross_path_parity'
  const r2r1 = makeReq({ id: 'r2_req_1', provider: 'codex', sessionId: 'sess_r2_unified', ts: t0 + 10_000, model: 'gpt-5', inputTokens: 1_000, outputTokens: 200 })
  const r2r2 = makeReq({ id: 'r2_req_2', provider: 'codex', sessionId: 'sess_r2_unified', ts: t0 + 20_000, model: 'gpt-5', inputTokens: 1_000, outputTokens: 200 })
  const r2r3 = makeReq({ id: 'r2_req_3', provider: 'codex', sessionId: 'sess_r2_unified', ts: t0 + 30_000, model: 'gpt-5', inputTokens: 2_800, outputTokens: 400 })
  const shortOrcaFile = makeSessionFile({
    sessionId: 'sess_r2_unified',
    provider: 'codex',
    filePath: '/tmp/fixtures/codex/old-short.jsonl',
    orcaSessionId: 'orca_only_on_short_path',
    cwd: ws,
    startMs: t0 + 10_000,
    endMs: t0 + 20_000,
    requests: [r2r1, r2r2], // 2400 tokens / 2 requests
  })
  const fullCopyFile = makeSessionFile({
    sessionId: 'sess_r2_unified',
    provider: 'codex',
    filePath: '/tmp/fixtures/codex/new-full.jsonl',
    orcaSessionId: null,
    cwd: ws,
    startMs: t0 + 10_000,
    endMs: t0 + 30_000,
    requests: [r2r1, r2r2, r2r3], // 5600 tokens / 3 requests
  })
  const crossDispSnap: RunSnapshot = {
    run: { id: crossPathRunId, objective: 'Cross-path session parity', created_at: t0, updated_at: t0 + 60_000 },
    tasks: [{ id: 't_r2', run_id: crossPathRunId, task_title: 'Worker', status: 'completed', created_at: t0 + 5_000, completed_at: t0 + 40_000 }],
    workers: [{ dispatchId: 'ctx_r2', taskId: 't_r2', runId: crossPathRunId }],
    dispatchesByTask: new Map([
      ['t_r2', { id: 'ctx_r2', task_id: 't_r2', run_id: crossPathRunId, assignee_orca_session_id: 'orca_only_on_short_path', dispatched_at: t0 + 5_000, completed_at: t0 + 40_000 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  for (const orderedPair of [[shortOrcaFile, fullCopyFile], [fullCopyFile, shortOrcaFile]]) {
    const gCross = buildRunGraph(crossDispSnap, orderedPair, trackerSnap, 'all', t0 + 120_000)
    const dispNode = gCross.tree.children.flatMap((t) => t.children).find((d) => d.id === 'disp:ctx_r2')
    assert.ok(dispNode)
    assert.equal(gCross.summary.tokens, 5_600)
    assert.equal(dispNode!.tokens, 5_600)
    assert.equal(dispNode!.requestCount, 3)
    assert.equal(dispNode!.usageAttribution?.sessionTotalTokens, 5_600)
    assert.equal(dispNode!.usageAttribution?.sessionRequestCount, 3)
    const crossRetro = await executeRetroQuery(
      { subjectType: 'run', runId: crossPathRunId, locale: 'en' },
      {
        ...retroDeps,
        allFiles: orderedPair,
        sessionLinks: new Map(),
        siblingRunGraphs: new Map([[crossPathRunId, gCross]]),
        getRunGraph: async () => gCross,
      }
    )
    assert.equal(crossRetro.facts.totalTokens, 5_600)
    assert.equal(crossRetro.facts.requestCount, 3)
    assert.equal(crossRetro.facts.sessionCount, 1)
  }

  // Same cross-path parity when identity hits via coordinator path (short file carries coordinatedRunIds, full copy carries all 3 reqs)
  const crossCoordRunId = 'run_r2_coord_cross_path'
  const shortCoordFile = makeSessionFile({
    sessionId: 'sess_r2_coord_unified',
    provider: 'codex',
    filePath: '/tmp/fixtures/codex/coord-short.jsonl',
    coordinatedRunIds: [crossCoordRunId],
    cwd: ws,
    startMs: t0 + 10_000,
    endMs: t0 + 20_000,
    requests: [
      makeReq({ id: 'r2c1', provider: 'codex', sessionId: 'sess_r2_coord_unified', ts: t0 + 10_000, model: 'gpt-5', inputTokens: 1_000, outputTokens: 200 }),
      makeReq({ id: 'r2c2', provider: 'codex', sessionId: 'sess_r2_coord_unified', ts: t0 + 20_000, model: 'gpt-5', inputTokens: 1_000, outputTokens: 200 }),
    ],
  })
  const fullCoordFile = makeSessionFile({
    sessionId: 'sess_r2_coord_unified',
    provider: 'codex',
    filePath: '/tmp/fixtures/codex/coord-full.jsonl',
    cwd: ws,
    startMs: t0 + 10_000,
    endMs: t0 + 30_000,
    requests: [
      makeReq({ id: 'r2c1', provider: 'codex', sessionId: 'sess_r2_coord_unified', ts: t0 + 10_000, model: 'gpt-5', inputTokens: 1_000, outputTokens: 200 }),
      makeReq({ id: 'r2c2', provider: 'codex', sessionId: 'sess_r2_coord_unified', ts: t0 + 20_000, model: 'gpt-5', inputTokens: 1_000, outputTokens: 200 }),
      makeReq({ id: 'r2c3', provider: 'codex', sessionId: 'sess_r2_coord_unified', ts: t0 + 30_000, model: 'gpt-5', inputTokens: 2_800, outputTokens: 400 }),
    ],
  })
  const crossCoordSnap: RunSnapshot = {
    run: { id: crossCoordRunId, objective: 'Cross-path coordinator parity', created_at: t0, updated_at: t0 + 60_000 },
    tasks: [],
    workers: [],
    dispatchesByTask: new Map(),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  const gCrossCoord = buildRunGraph(crossCoordSnap, [shortCoordFile, fullCoordFile], trackerSnap, 'all', t0 + 120_000)
  assert.equal(gCrossCoord.summary.tokens, 5_600)
  assert.equal(gCrossCoord.tree.requestCount, 3)
  assert.equal(gCrossCoord.timeline.lanes[0]?.tokens, 5_600)
  const crossCoordRetro = await executeRetroQuery(
    { subjectType: 'run', runId: crossCoordRunId, locale: 'en' },
    {
      ...retroDeps,
      allFiles: [shortCoordFile, fullCoordFile],
      sessionLinks: new Map(),
      siblingRunGraphs: new Map([[crossCoordRunId, gCrossCoord]]),
      getRunGraph: async () => gCrossCoord,
    }
  )
  assert.equal(crossCoordRetro.facts.totalTokens, 5_600)
  assert.equal(crossCoordRetro.facts.requestCount, 3)
  assert.equal(crossCoordRetro.facts.sessionCount, 1)

  // 9. Heuristic conflict / unverified same-directory sessions MUST NOT be merged into coordinatorLinks
  const heurRunId = 'run_heur_conflict'
  const heurCreatorId = 'orca_heur_creator'
  const heurA = makeSessionFile({
    sessionId: 'heur_same_dir_a',
    provider: 'codex',
    cwd: ws,
    title: 'Ambiguous coord',
    startMs: t0,
    endMs: t0 + 50_000,
    requests: [makeReq({ id: 'rha', provider: 'codex', sessionId: 'heur_same_dir_a', ts: t0 + 10_000, inputTokens: 3_000, outputTokens: 1_000 })],
  })
  const heurB = makeSessionFile({
    sessionId: 'heur_same_dir_b',
    provider: 'codex',
    cwd: ws,
    title: 'Ambiguous coord',
    startMs: t0 + 2_000,
    endMs: t0 + 52_000,
    requests: [makeReq({ id: 'rhb', provider: 'codex', sessionId: 'heur_same_dir_b', ts: t0 + 12_000, inputTokens: 9_000, outputTokens: 1_000 })],
  })
  const heurSnap: RunSnapshot = {
    run: { id: heurRunId, objective: 'Heuristic conflict run', created_at: t0, updated_at: t0 + 60_000 },
    tasks: [{ id: 't_hc', run_id: heurRunId, task_title: 'Task', status: 'completed', created_at: t0 + 5_000, completed_at: t0 + 40_000 }],
    workers: [],
    dispatchesByTask: new Map([
      ['t_hc', { id: 'ctx_hc', task_id: 't_hc', run_id: heurRunId, creator_orca_session_id: heurCreatorId, dispatched_at: t0 + 5_000, completed_at: t0 + 40_000 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
    creatorsByOrcaSessionId: new Map([
      [heurCreatorId, { orcaSessionId: heurCreatorId, agent: 'codex', worktreeId: `repo::${ws}`, paneKey: null, title: 'Ambiguous coord', updatedAt: t0 + 51_000, state: 'done' }],
    ]),
  }
  const gHeur = buildRunGraph(heurSnap, [heurA, heurB], trackerSnap, 'all', t0 + 200_000)
  assert.equal(gHeur.run.coordinatorLink?.status, 'ambiguous')
  assert.equal(gHeur.run.coordinatorLink?.conflictCandidates?.length, 2)
  assert.equal(gHeur.run.coordinatorLinks, undefined)
  const heurLane = gHeur.timeline.lanes.find((l) => l.nodeId === `run:${heurRunId}`)
  assert.equal(heurLane?.tokens, 4_000) // Only single best heuristic candidate; rival heurB (10k) NOT merged!
})

test('R2 cross-path dedup preserves primary turns and timing identically under both [shortCopy, fullCopy] and [fullCopy, shortCopy]', async () => {
  const t0 = 1_700_600_000_000
  const runId = 'run_r2_turns_order_parity'
  const sid = 'sess_codex_r2_turns_order'
  const ws = '/workspace/turns-order'

  const makeTurnReqs = (count: 2 | 3): RequestRecord[] => {
    const all: RequestRecord[] = [
      makeReq({ id: 'rt_1', provider: 'codex', sessionId: sid, ts: t0 + 12_000, model: 'gpt-5', inputTokens: 1_000, outputTokens: 200, durationMs: 2_000 }),
      makeReq({ id: 'rt_2', provider: 'codex', sessionId: sid, ts: t0 + 22_000, model: 'gpt-5', inputTokens: 1_000, outputTokens: 200, durationMs: 2_000 }),
      makeReq({ id: 'rt_3', provider: 'codex', sessionId: sid, ts: t0 + 32_000, model: 'gpt-5', inputTokens: 2_800, outputTokens: 400, durationMs: 2_000 }),
    ]
    return all.slice(0, count)
  }
  const makeTurns = (count: 2 | 3): TurnTimingRecord[] => {
    const all: TurnTimingRecord[] = [
      { startedAt: t0 + 10_000, endedAt: t0 + 20_000, llmMs: 2_000, toolMs: 8_000, inTurnWaitMs: 0, models: ['gpt-5'] },
      { startedAt: t0 + 20_000, endedAt: t0 + 30_000, llmMs: 2_000, toolMs: 8_000, inTurnWaitMs: 0, models: ['gpt-5'] },
      { startedAt: t0 + 30_000, endedAt: t0 + 40_000, llmMs: 2_000, toolMs: 8_000, inTurnWaitMs: 0, models: ['gpt-5'] },
    ]
    return all.slice(0, count)
  }

  // Independently parsed objects (distinct RequestRecord references, not shared)
  const shortCopy = makeSessionFile({
    sessionId: sid,
    provider: 'codex',
    filePath: '/tmp/fixtures/codex/turns-short.jsonl',
    orcaSessionId: 'orca_turns_short_only',
    cwd: ws,
    startMs: t0 + 10_000,
    endMs: t0 + 30_000,
    requests: makeTurnReqs(2),
    turns: makeTurns(2),
  })
  const fullCopy = makeSessionFile({
    sessionId: sid,
    provider: 'codex',
    filePath: '/tmp/fixtures/codex/turns-full.jsonl',
    orcaSessionId: null,
    cwd: ws,
    startMs: t0 + 10_000,
    endMs: t0 + 40_000,
    requests: makeTurnReqs(3),
    turns: makeTurns(3),
  })
  assert.notEqual(shortCopy.requests[0], fullCopy.requests[0])
  assert.notEqual(shortCopy.requests[1], fullCopy.requests[1])

  const snap: RunSnapshot = {
    run: { id: runId, objective: 'Cross-path turns order parity', created_at: t0, updated_at: t0 + 60_000 },
    tasks: [{ id: 't_to', run_id: runId, task_title: 'Worker', status: 'completed', created_at: t0 + 5_000, completed_at: t0 + 50_000 }],
    workers: [{ dispatchId: 'ctx_to', taskId: 't_to', runId }],
    dispatchesByTask: new Map([
      ['t_to', { id: 'ctx_to', task_id: 't_to', run_id: runId, assignee_orca_session_id: 'orca_turns_short_only', dispatched_at: t0 + 5_000, completed_at: t0 + 50_000 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }

  const trackerSnap = new RuntimeTracker().snapshot()
  const results = []
  for (const orderedPair of [[shortCopy, fullCopy], [fullCopy, shortCopy]]) {
    const graph = buildRunGraph(snap, orderedPair, trackerSnap, 'all', t0 + 120_000)
    const dispNode = graph.tree.children.flatMap((t) => t.children).find((d) => d.id === 'disp:ctx_to')
    assert.ok(dispNode)
    assert.equal(graph.summary.tokens, 5_600)
    assert.equal(dispNode!.tokens, 5_600)
    assert.equal(dispNode!.requestCount, 3)
    assert.equal(graph.summary.activeMs, 30_000)
    assert.equal(graph.summary.wallMs, 30_000)

    const retro = await executeRetroQuery(
      { subjectType: 'run', runId, locale: 'en' },
      {
        allFiles: orderedPair,
        pricing: {},
        sessionLinks: new Map(),
        siblingRunGraphs: new Map([[runId, graph]]),
        trackerSnapshot: trackerSnap,
        worktreeSpace: new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '', stderr: '' })),
        defaultWorkspacePath: ws,
        defaultHistoryDays: 14,
        indexedDays: 14,
        defaultLocale: 'en',
        getRunGraph: async () => graph,
        resolveScopeMeta: () => ({ scope: 'all', selectedProjectId: null, selectedWorkspacePath: null, childWorktrees: [], projectRootPaths: [], excludeRootPaths: [] }),
        sampleContexts: async () => [],
        shortWorkspaceLabel: (p: string) => p,
      }
    )
    assert.equal(retro.facts.totalTokens, 5_600)
    assert.equal(retro.facts.requestCount, 3)
    assert.equal(retro.facts.sessionCount, 1)
    assert.equal(retro.facts.activeMs, 30_000)
    assert.equal(retro.facts.wallMs, 30_000)
    assert.equal(retro.facts.turnCount, 3)
    assert.equal(retro.facts.toolMs, 24_000)
    results.push({
      summary: { tokens: graph.summary.tokens, activeMs: graph.summary.activeMs, wallMs: graph.summary.wallMs },
      retro: {
        totalTokens: retro.facts.totalTokens,
        requestCount: retro.facts.requestCount,
        activeMs: retro.facts.activeMs,
        wallMs: retro.facts.wallMs,
        turnCount: retro.facts.turnCount,
        toolMs: retro.facts.toolMs,
      },
    })
  }
  assert.deepEqual(results[0], results[1])
})
