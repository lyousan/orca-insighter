import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { buildRunGraph } from '../src/domain/join'
import { PARSER_SCHEMA_VERSION } from '../src/domain/model'
import { RETRO_THRESHOLDS } from '../src/domain/retro-signals'
import { OrcaCliCollector, type RunSnapshot } from '../src/worker/collectors/orca-cli'
import { buildRunDetailResponse } from '../src/worker/link-resolver'
import { parseAgyFile } from '../src/worker/collectors/parsers/agy'
import { parseCodexFile } from '../src/worker/collectors/parsers/codex'
import { parsePiFile } from '../src/worker/collectors/parsers/pi'
import { GlobalArchiveStore } from '../src/worker/store/global-store'
import { IndexStore } from '../src/worker/store/index-store'
import { RuntimeTracker } from '../src/worker/store/runtime-tracker'

function statOf(p: string) {
  const st = fs.statSync(p)
  return { mtimeMs: st.mtimeMs, size: st.size }
}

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

test('P01: codex v7 records sanitized error streak, compaction, abort/error, subagent_spawn, keeps fast path, and matches append', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-p01-codex-'))
  try {
    assert.equal(PARSER_SCHEMA_VERSION, 8)
    assert.equal(RETRO_THRESHOLDS.TOOL_ERROR_STREAK_WARN, 3)
    const canary = 'SECRET_CANARY_RAW_PROSE_987654'
    const lines = [
      JSON.stringify({ timestamp: '2026-12-30T01:00:00.000Z', type: 'session_meta', payload: { id: 'codex_v7_1', cwd: '/repo' } }),
      JSON.stringify({ timestamp: '2026-12-30T01:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: canary } }),
      // Bulky item_completed line (must stay on fast path and never cause parse error)
      JSON.stringify({ timestamp: '2026-12-30T01:00:02.000Z', type: 'item_completed', payload: { item: { type: 'Reasoning', text: canary.repeat(100) } } }),
      JSON.stringify({ timestamp: '2026-12-30T01:00:03.000Z', type: 'response_item', payload: { type: 'function_call', call_id: 'sp1', name: 'spawn_agent', arguments: JSON.stringify({ prompt: canary }) } }),
      // 3 consecutive tool errors -> streak of 3
      JSON.stringify({ timestamp: '2026-12-30T01:00:04.000Z', type: 'response_item', payload: { type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: canary } }),
      JSON.stringify({ timestamp: '2026-12-30T01:00:05.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', is_error: true, output: canary } }),
      JSON.stringify({ timestamp: '2026-12-30T01:00:06.000Z', type: 'response_item', payload: { type: 'function_call', call_id: 'c2', name: 'exec_command', arguments: canary } }),
      JSON.stringify({ timestamp: '2026-12-30T01:00:07.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c2', is_error: true, output: canary } }),
      JSON.stringify({ timestamp: '2026-12-30T01:00:08.000Z', type: 'response_item', payload: { type: 'function_call', call_id: 'c3', name: 'exec_command', arguments: canary } }),
      JSON.stringify({ timestamp: '2026-12-30T01:00:09.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c3', is_error: true, output: canary } }),
      // Success closes streak
      JSON.stringify({ timestamp: '2026-12-30T01:00:10.000Z', type: 'response_item', payload: { type: 'function_call', call_id: 'c4', name: 'exec_command', arguments: 'ok' } }),
      JSON.stringify({ timestamp: '2026-12-30T01:00:11.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c4', output: 'ok' } }),
      // Explicit compaction & turn abort & error
      JSON.stringify({ timestamp: '2026-12-30T01:00:12.000Z', type: 'event_msg', payload: { type: 'context_compacted' } }),
      JSON.stringify({ timestamp: '2026-12-30T01:00:13.000Z', type: 'event_msg', payload: { type: 'turn_aborted' } }),
      JSON.stringify({ timestamp: '2026-12-30T01:00:14.000Z', type: 'event_msg', payload: { type: 'error', message: canary } }),
    ]

    const fp = path.join(tmp, 'rollout-v7.jsonl')
    fs.writeFileSync(fp, lines.join('\n') + '\n')
    const full = await parseCodexFile(fp, statOf(fp))
    assert.equal(full.schemaVersion, 8)
    assert.equal(full.parseErrors, 0)
    assertNoUndefined(full.sessionEvents)
    const evs = full.sessionEvents ?? []
    assert.ok(evs.length > 0 && evs.length <= 40)
    assert.ok(!JSON.stringify(evs).includes(canary), 'sessionEvents must not contain raw prose canary')
    const streak = evs.find((e) => e.kind === 'tool_error_streak')
    assert.ok(streak, 'Expected tool_error_streak')
    assert.equal(streak!.count, 3)
    assert.equal(streak!.toolName, 'exec_command')
    assert.equal(streak!.ts, Date.parse('2026-12-30T01:00:05.000Z'))
    assert.equal(streak!.endTs, Date.parse('2026-12-30T01:00:09.000Z'))
    assert.ok(evs.some((e) => e.kind === 'subagent_spawn'))
    assert.ok(evs.some((e) => e.kind === 'compaction' && e.inferred === false))
    assert.ok(evs.some((e) => e.kind === 'abort'))
    assert.ok(evs.some((e) => e.kind === 'error'))

    // Incremental append split mid-error-streak + malformed line tolerance
    const fpInc = path.join(tmp, 'rollout-inc.jsonl')
    fs.writeFileSync(fpInc, lines.slice(0, 7).join('\n') + '\n')
    const first = await parseCodexFile(fpInc, statOf(fpInc))
    fs.writeFileSync(fpInc, lines.slice(0, 7).join('\n') + '\n{broken-json}\n' + lines.slice(7).join('\n') + '\n')
    const second = await parseCodexFile(fpInc, statOf(fpInc), first)
    assert.equal(second.parseErrors, 1)
    assert.deepEqual(second.sessionEvents, full.sessionEvents)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('P01: pi v7 records model_change, compaction, error streak, abort, subagent_spawn, and matches append', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-p01-pi-'))
  try {
    const canary = 'PI_SECRET_CANARY_TEXT'
    const lines = [
      JSON.stringify({ type: 'session', id: 'pi_v7_1', cwd: '/repo', timestamp: '2026-12-30T02:00:00.000Z' }),
      JSON.stringify({ type: 'model_change', id: 'mc0', timestamp: '2026-12-30T02:00:01.000Z', provider: 'prov-a', modelId: 'model-a' }),
      JSON.stringify({
        type: 'message',
        id: 'a1',
        timestamp: '2026-12-30T02:00:02.000Z',
        message: {
          role: 'assistant',
          model: 'model-a',
          stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: 't_sp', name: 'invoke_subagent', arguments: { prompt: canary } }],
          usage: { input: 5000, output: 100, cacheRead: 45000, cacheWrite: 0 },
        },
      }),
      // Error streak of 3
      JSON.stringify({ type: 'message', timestamp: '2026-12-30T02:00:03.000Z', message: { role: 'toolResult', toolCallId: 'e1', toolName: 'bash', isError: true, content: canary } }),
      JSON.stringify({ type: 'message', timestamp: '2026-12-30T02:00:04.000Z', message: { role: 'toolResult', toolCallId: 'e2', toolName: 'bash', isError: true, content: canary } }),
      JSON.stringify({ type: 'message', timestamp: '2026-12-30T02:00:05.000Z', message: { role: 'toolResult', toolCallId: 'e3', toolName: 'bash', isError: true, content: canary } }),
      JSON.stringify({ type: 'message', timestamp: '2026-12-30T02:00:06.000Z', message: { role: 'toolResult', toolCallId: 'e4', toolName: 'bash', isError: false, content: 'ok' } }),
      // Model change + compaction + abort
      JSON.stringify({ type: 'model_change', id: 'mc1', timestamp: '2026-12-30T02:00:07.000Z', provider: 'prov-b', modelId: 'model-b' }),
      JSON.stringify({ type: 'compaction', timestamp: '2026-12-30T02:00:08.000Z' }),
      JSON.stringify({
        type: 'message',
        id: 'a2',
        timestamp: '2026-12-30T02:00:09.000Z',
        message: {
          role: 'assistant',
          model: 'model-b',
          stopReason: 'aborted',
          content: [],
          usage: { input: 45000, output: 100, cacheRead: 2000, cacheWrite: 0 },
        },
      }),
    ]
    const fp = path.join(tmp, 'pi-v7.jsonl')
    fs.writeFileSync(fp, lines.join('\n') + '\n')
    const full = await parsePiFile(fp, statOf(fp))
    assert.equal(full.schemaVersion, 8)
    assertNoUndefined(full.sessionEvents)
    const evs = full.sessionEvents ?? []
    assert.ok(!JSON.stringify(evs).includes(canary))
    const mc = evs.find((e) => e.kind === 'model_change')
    assert.ok(mc, 'Expected model_change event')
    assert.equal(mc!.fromModel, 'model-a')
    assert.equal(mc!.toModel, 'model-b')
    assert.ok(evs.some((e) => e.kind === 'tool_error_streak' && e.count === 3 && e.toolName === 'bash'))
    assert.ok(evs.some((e) => e.kind === 'compaction' && e.inferred === false))
    assert.ok(evs.some((e) => e.kind === 'subagent_spawn'))
    assert.ok(evs.some((e) => e.kind === 'abort'))

    // Incremental append mid-streak
    const fpInc = path.join(tmp, 'pi-inc.jsonl')
    fs.writeFileSync(fpInc, lines.slice(0, 5).join('\n') + '\n')
    const first = await parsePiFile(fpInc, statOf(fpInc))
    fs.writeFileSync(fpInc, lines.join('\n') + '\n')
    const second = await parsePiFile(fpInc, statOf(fpInc), first)
    assert.deepEqual(second.sessionEvents, full.sessionEvents)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('P01: agy v7 records sanitized streak, inferred compaction, subagent_spawn, park, abort, and enforces <=40 cap', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-p01-agy-'))
  try {
    const canary = 'AGY_SECRET_PROMPT_444'
    const logs = path.join(tmp, 'brain', 'conv_v7', '.system_generated', 'logs')
    fs.mkdirSync(logs, { recursive: true })
    const fp = path.join(logs, 'transcript.jsonl')
    const lines: string[] = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-30T03:00:00Z', content: canary }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-30T03:00:01Z',
        model: 'gemini-3-pro',
        input_tokens: 40000,
        cache_read_tokens: 20000,
        output_tokens: 200,
        tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Checker', Prompt: canary } }],
      }),
      // Inferred compaction: 60000 -> 15000
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-30T03:00:02Z',
        model: 'gemini-3-pro',
        input_tokens: 5000,
        cache_read_tokens: 10000,
        output_tokens: 100,
        tool_calls: [{ name: 'run_command', args: { CommandLine: canary } }],
      }),
      JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'ERROR', exit_code: 1, created_at: '2026-12-30T03:00:03Z', content: canary }),
      JSON.stringify({ step_index: 4, type: 'GENERIC', status: 'ERROR', exit_code: 1, created_at: '2026-12-30T03:00:04Z', content: canary }),
      JSON.stringify({ step_index: 5, type: 'GENERIC', status: 'ERROR', exit_code: 1, created_at: '2026-12-30T03:00:05Z', content: canary }),
      JSON.stringify({ step_index: 6, type: 'GENERIC', status: 'DONE', created_at: '2026-12-30T03:00:06Z', content: 'ok' }),
      JSON.stringify({
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-30T03:00:07Z',
        model: 'gemini-3-pro',
        input_tokens: 1000,
        cache_read_tokens: 1000,
        output_tokens: 50,
        tool_calls: [{ name: 'swarm_wait', args: {} }],
      }),
      JSON.stringify({ step_index: 8, type: 'GENERIC', status: 'DONE', created_at: '2026-12-30T03:00:08Z', content: 'Waiting for a message' }),
      JSON.stringify({ step_index: 9, type: 'PLANNER_RESPONSE', status: 'ABORTED', created_at: '2026-12-30T03:00:09Z', model: 'gemini-3-pro', input_tokens: 100, cache_read_tokens: 0, output_tokens: 0 }),
    ]
    fs.writeFileSync(fp, lines.join('\n') + '\n')
    const parsed = await parseAgyFile(fp, statOf(fp))
    assert.equal(parsed.schemaVersion, 8)
    assertNoUndefined(parsed.sessionEvents)
    const evs = parsed.sessionEvents ?? []
    assert.ok(!JSON.stringify(evs).includes(canary))
    assert.ok(evs.some((e) => e.kind === 'subagent_spawn'))
    assert.ok(evs.some((e) => e.kind === 'compaction' && e.inferred === true))
    assert.ok(evs.some((e) => e.kind === 'tool_error_streak' && e.count === 3 && e.toolName === 'run_command'))
    assert.ok(evs.some((e) => e.kind === 'park'))
    assert.ok(evs.some((e) => e.kind === 'abort'))

    // Incremental append mid-streak
    fs.writeFileSync(fp, lines.slice(0, 5).join('\n') + '\n')
    const part = await parseAgyFile(fp, statOf(fp))
    fs.writeFileSync(fp, lines.join('\n') + '\n')
    const appended = await parseAgyFile(fp, statOf(fp), part)
    assert.deepEqual(appended.sessionEvents, parsed.sessionEvents)

    // Cap enforcement: >60 events must stay <= 40
    const manyLines: string[] = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-30T03:00:00Z', content: 'hi' }),
    ]
    for (let i = 0; i < 65; i++) {
      const sec = String(i % 60).padStart(2, '0')
      const min = String(Math.floor(i / 60)).padStart(2, '0')
      manyLines.push(
        JSON.stringify({
          step_index: i + 1,
          type: 'PLANNER_RESPONSE',
          status: 'ABORTED',
          created_at: `2026-12-30T03:${min}:${sec}Z`,
          model: 'gemini-3-pro',
          input_tokens: 100,
          cache_read_tokens: 0,
          output_tokens: 0,
        })
      )
    }
    const fpCap = path.join(logs, 'cap.jsonl')
    fs.writeFileSync(fpCap, manyLines.join('\n') + '\n')
    const capped = await parseAgyFile(fpCap, statOf(fpCap))
    assert.ok((capped.sessionEvents?.length ?? 0) <= 40, `Expected <=40 events, got ${capped.sessionEvents?.length}`)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('P01: legacy v6 archive loads cleanly without sessionEvents and IndexStore reparses v6 -> v7', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-p01-v6-'))
  try {
    const dataDir = path.join(tmp, 'global')
    const store = new GlobalArchiveStore(dataDir, { persistDebounceMs: 60_000 })
    const now = Date.now()
    store.ingestLiveFiles(
      [
        {
          schemaVersion: 6,
          filePath: '/legacy/v6.jsonl',
          provider: 'codex',
          mtimeMs: now,
          size: 100,
          byteOffset: 100,
          parseErrors: 0,
          session: {
            provider: 'codex',
            sessionId: 'legacy_v6_1',
            parentSessionId: null,
            cwd: '/repo',
            branch: 'main',
            models: ['gpt-5'],
            contextWindow: 100_000,
            peakContextUsed: 10_000,
            transcriptBytes: 100,
            artifactsBytes: 0,
            startedAt: now - 10_000,
            endedAt: now,
          },
          requests: [],
        },
      ],
      true
    )
    await store.flushNow()
    store.dispose()

    const reloaded = new GlobalArchiveStore(dataDir, { persistDebounceMs: 60_000 })
    await reloaded.load()
    const merged = reloaded.getMergedFiles([], true)
    assert.equal(merged.length, 1)
    assert.equal(merged[0].schemaVersion, 6)
    assert.equal(merged[0].sessionEvents, undefined)
    reloaded.dispose()

    // IndexStore refresh picks up schema v7 on real file
    const codexDir = path.join(tmp, 'codex')
    fs.mkdirSync(codexDir, { recursive: true })
    const fp = path.join(codexDir, 's.jsonl')
    fs.writeFileSync(fp, JSON.stringify({ timestamp: '2026-12-30T03:00:00Z', type: 'session_meta', payload: { id: 'idx_v7', cwd: '/repo' } }) + '\n')
    const idx = new IndexStore({
      codexDir,
      piDir: path.join(tmp, 'no-pi'),
      agyOrcaDir: path.join(tmp, 'no-ao'),
      agyGeminiDir: path.join(tmp, 'no-ag'),
    })
    const res = await idx.refresh(14)
    assert.equal(res.fileCount, 1)
    assert.equal(idx.getFiles()[0].schemaVersion, 8)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('P02: OrcaCliCollector fetches inbox once per run with cache, strips body prose, and fails open with warning', async () => {
  let inboxCalls = 0
  const secretBody = 'INBOX_SECRET_BODY_DO_NOT_KEEP_12345'
  const normalCli = new OrcaCliCollector(async (args) => {
    if (args[1] === 'run-show') return { ok: true, result: { run: { id: 'run_p02', objective: 'Inbox test' } } }
    if (args[1] === 'task-list') return { ok: true, result: { tasks: [] } }
    if (args[1] === 'gate-list') return { ok: true, result: { gates: [] } }
    if (args[1] === 'worker-list') return { ok: true, result: { workers: [], page: { hasMore: false, nextCursor: null } } }
    if (args[1] === 'inbox') {
      inboxCalls++
      assert.deepEqual(args, ['orchestration', 'inbox', '--run', 'run_p02', '--full'])
      return {
        ok: true,
        result: {
          messages: [
            {
              id: 'msg_1',
              run_id: 'run_p02',
              from_handle: 'structworker_aaa',
              to_handle: 'run:run_p02',
              type: 'worker_done',
              subject: 'Task complete',
              body: secretBody,
              payload: JSON.stringify({ taskId: 'task_1', dispatchId: 'ctx_1', outcome: 'succeeded', rawPrompt: secretBody }),
              read: 1,
              created_at: '2026-12-30T01:00:00Z',
            },
            {
              id: 'msg_q1',
              run_id: 'run_p02',
              from_handle: 'structworker_bbb',
              to_handle: 'run:run_p02',
              type: 'worker_question',
              subject: 'Need approval',
              body: secretBody,
              question_status: 'pending',
              read: 0,
              created_at: '2026-12-30T01:01:00Z',
            },
          ],
        },
      }
    }
    return { ok: true, result: {} }
  })

  // Concurrent + repeat calls hit in-flight dedup + TTL cache -> exactly 1 inbox call
  const [snap1, snap2] = await Promise.all([
    normalCli.getRunSnapshot('run_p02'),
    normalCli.getRunSnapshot('run_p02'),
  ])
  const snap3 = await normalCli.getRunSnapshot('run_p02')
  assert.equal(inboxCalls, 1)
  assert.equal(snap1.inboxAvailable, true)
  assert.equal(snap2.inboxAvailable, true)
  assert.equal(snap3.inboxAvailable, true)
  assert.equal(snap1.inboxMessages?.length, 2)
  assert.ok(!JSON.stringify(snap1.inboxMessages).includes(secretBody), 'Inbox must strip raw body prose')
  assert.equal(snap1.inboxMessages?.[1].question_status, 'pending')

  // Failing inbox throws / times out -> fail-open with warning, never throws
  const failingCli = new OrcaCliCollector(async (args) => {
    if (args[1] === 'run-show') return { ok: true, result: { run: { id: 'run_p02_fail', objective: 'Fail open' } } }
    if (args[1] === 'task-list') return { ok: true, result: { tasks: [] } }
    if (args[1] === 'gate-list') return { ok: true, result: { gates: [] } }
    if (args[1] === 'worker-list') return { ok: true, result: { workers: [], page: { hasMore: false, nextCursor: null } } }
    if (args[1] === 'inbox') throw new Error('timeout exceeded')
    return { ok: true, result: {} }
  })
  const failSnap = await failingCli.getRunSnapshot('run_p02_fail')
  assert.equal(failSnap.inboxAvailable, false)
  assert.deepEqual(failSnap.inboxMessages, [])
  assert.ok(failSnap.warnings.some((w) => w.includes('inbox')))
})

test('P02: failed_preflight worker triggers worker-show and preserves structured failureSummary', async () => {
  const seenWorkerShow: string[] = []
  const cli = new OrcaCliCollector(async (args) => {
    if (args[1] === 'run-show') return { ok: true, result: { run: { id: 'run_pf_sum', objective: 'PF Summary' } } }
    if (args[1] === 'task-list') {
      return {
        ok: true,
        result: {
          tasks: [{ id: 't_pf', run_id: 'run_pf_sum', task_title: 'PF task', status: 'failed', created_at: '2026-12-30T01:00:00Z' }],
        },
      }
    }
    if (args[1] === 'gate-list') return { ok: true, result: { gates: [] } }
    if (args[1] === 'worker-list') {
      return {
        ok: true,
        result: {
          workers: [
            {
              dispatchId: 'ctx_pf',
              taskId: 't_pf',
              runId: 'run_pf_sum',
              workerState: 'stopped',
              dispatchStatus: 'failed_preflight',
              projection: { provider: { id: 'codex' }, workspace: { id: '/repo' }, stage: { dispatch: 'failed_preflight', worker: 'stopped' } },
            },
          ],
          page: { hasMore: false, nextCursor: null },
        },
      }
    }
    if (args[1] === 'dispatch-show') {
      return {
        ok: true,
        result: {
          dispatch: {
            id: 'ctx_pf',
            task_id: 't_pf',
            run_id: 'run_pf_sum',
            status: 'failed_preflight',
            last_failure: 'preamble was not delivered\nextra line',
            termination_reason: 'failed_preflight',
            dispatched_at: '2026-12-30T01:00:00Z',
            completed_at: '2026-12-30T01:00:05Z',
          },
        },
      }
    }
    if (args[1] === 'worker-show') {
      seenWorkerShow.push(args[3])
      return { ok: true, result: { state: 'stopped', lastError: 'spawn ENOENT' } }
    }
    return { ok: true, result: {} }
  })

  const snap: RunSnapshot = await cli.getRunSnapshot('run_pf_sum')
  assert.deepEqual(seenWorkerShow, ['ctx_pf'])
  const graph = buildRunGraph(snap, [], new RuntimeTracker().snapshot(), 'all', Date.parse('2026-12-30T01:05:00Z'))
  const detail = buildRunDetailResponse(graph, { detail: 'compact' })
  const d = detail.dispatches?.[0]
  assert.ok(d?.failureSummary, 'Expected structured failureSummary on dispatch')
  assert.equal(d!.failureSummary!.preflightReason, 'failed_preflight')
  assert.equal(d!.failureSummary!.lastFailure, 'preamble was not delivered extra line')
  assert.equal(d!.failureSummary!.terminationReason, 'failed_preflight')
  assert.equal(d!.failureSummary!.lastError, 'spawn ENOENT')
  assertNoUndefined(d!.failureSummary)
})
