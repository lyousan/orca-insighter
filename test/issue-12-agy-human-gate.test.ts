import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { buildRunGraph, buildSessionSubagentGraph } from '../src/domain/join'
import { computeOverview } from '../src/domain/metrics'
import { PARSER_SCHEMA_VERSION, type ParsedSessionFile } from '../src/domain/model'
import { querySessions } from '../src/domain/requests'
import { buildRetroReport } from '../src/domain/retro'
import { renderRetroMarkdown } from '../src/domain/retro-markdown'
import { TURN_MAX_OPEN_GAP_MS } from '../src/domain/time-utils'
import type { RunSnapshot } from '../src/worker/collectors/orca-cli'
import { parseAgyFile } from '../src/worker/collectors/parsers/agy'
import { RuntimeTracker } from '../src/worker/store/runtime-tracker'

function statOf(p: string) {
  const st = fs.statSync(p)
  return { mtimeMs: st.mtimeMs, size: st.size }
}

function sha32(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 32)
}

function isoAt(baseMs: number, offsetMs: number): string {
  return new Date(baseMs + offsetMs).toISOString()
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

function writeAgyTranscript(tmpDir: string, convId: string, steps: unknown[], agyHash?: string): string {
  const fp = agyHash
    ? path.join(tmpDir, 'agy-sessions', agyHash, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl')
    : path.join(tmpDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl')
  fs.mkdirSync(path.dirname(fp), { recursive: true })
  fs.writeFileSync(fp, steps.map((s) => JSON.stringify(s)).join('\n') + '\n')
  return fp
}

// ============================================================================
// P04: AGY parser extracts ask_question waits into humanGateMs / humanGateIntervals
// ============================================================================

test('P04: 15-minute AGY ask_question wait is attributed to humanGateMs without inflating inTurnWaitMs or toolMs', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-issue12-p04-'))
  try {
    const base = Date.parse('2026-12-30T10:00:00.000Z')
    const steps = [
      { step_index: 0, type: 'USER_INPUT', created_at: isoAt(base, 0), content: 'deploy' },
      // 4s LLM -> run_command
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 4_000),
        model: 'gemini-4-neon',
        input_tokens: 1000,
        cache_read_tokens: 200,
        output_tokens: 80,
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }],
      },
      // 6s GENERIC (llm phase -> tool phase)
      { step_index: 2, type: 'GENERIC', created_at: isoAt(base, 10_000), content: 'ok' },
      // 4s tool -> ask_question
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 14_000),
        model: 'gemini-4-neon',
        input_tokens: 1200,
        cache_read_tokens: 400,
        output_tokens: 60,
        tool_calls: [{ name: 'ask_question', args: { questions: [{ question: 'Proceed?' }] } }],
      },
      // 15 minutes waiting on human answer
      { step_index: 4, type: 'GENERIC', created_at: isoAt(base, 14_000 + 900_000), content: 'Yes, proceed' },
      // 5s final LLM response
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 14_000 + 900_000 + 5_000),
        model: 'gemini-4-neon',
        input_tokens: 1500,
        cache_read_tokens: 600,
        output_tokens: 120,
      },
    ]

    const fp = writeAgyTranscript(tmp, 'agy_15m', steps)
    const parsed = await parseAgyFile(fp, statOf(fp))
    assert.equal(parsed.schemaVersion, PARSER_SCHEMA_VERSION)
    assert.equal(parsed.turns?.length, 1)

    const turn = parsed.turns![0]
    assert.equal(turn.humanGateMs, 900_000)
    assert.deepEqual(turn.humanGateIntervals, [{ startMs: base + 14_000, endMs: base + 914_000 }])
    assert.equal(turn.inTurnWaitMs, 0)
    assert.equal(turn.toolMs, 4_000)
    assert.equal(turn.llmMs, 15_000) // 4s + 6s + 5s

    // Overview & Sessions metrics must also exclude humanGateMs from inTurnWaitMs
    const nowMs = base + 1_000_000
    const ov = computeOverview(
      [parsed],
      { scope: 'all', dateRange: '7d' },
      {
        activeWorkspacePath: null,
        activeWorkspaceName: null,
        historyDays: 14,
        indexing: { inProgress: false, lastScanAt: null, lastScanMs: 0, fileCount: 1, cacheHits: 0 },
      },
      nowMs
    )
    assert.equal(ov.kpis.inTurnWaitMs, 0)
    assert.equal(ov.kpis.toolMs, 4_000)
    assert.equal(ov.kpis.llmMs, 15_000)

    const sess = querySessions([parsed], { scope: 'all', dateRange: '7d' }, { activeWorkspacePath: null, historyDays: 14 }, nowMs)
    assert.equal(sess.items.length, 1)
    assert.equal(sess.items[0].inTurnWaitMs, 0)
    assert.equal(sess.items[0].toolMs, 4_000)
    assert.equal(sess.items[0].llmMs, 15_000)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('P04: parameterized 0..N boundary matrix (0ms, 15m, multi-ask, >TURN_MAX_OPEN_GAP_MS, incremental append, unclosed, out-of-order, cap)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-issue12-p04-matrix-'))
  try {
    const base = Date.parse('2026-12-30T11:00:00.000Z')

    // Parameterized wait counts: 0ms, 1x 15m, 3x in same turn, >TURN_MAX_OPEN_GAP_MS (45m)
    const cases: Array<{ name: string; waitsMs: number[]; expectedHumanGateMs: number | undefined; expectedIntervals: number }> = [
      { name: '0ms wait', waitsMs: [0], expectedHumanGateMs: undefined, expectedIntervals: 0 },
      { name: 'single 15m wait', waitsMs: [900_000], expectedHumanGateMs: 900_000, expectedIntervals: 1 },
      { name: 'three asks in same turn', waitsMs: [60_000, 120_000, 180_000], expectedHumanGateMs: 360_000, expectedIntervals: 3 },
      { name: 'exceeding TURN_MAX_OPEN_GAP_MS (45m)', waitsMs: [TURN_MAX_OPEN_GAP_MS + 900_000], expectedHumanGateMs: TURN_MAX_OPEN_GAP_MS + 900_000, expectedIntervals: 1 },
    ]

    for (let idx = 0; idx < cases.length; idx++) {
      const tc = cases[idx]
      let cursor = 0
      const steps: unknown[] = [{ step_index: 0, type: 'USER_INPUT', created_at: isoAt(base, cursor), content: tc.name }]
      let stepIdx = 1
      for (const w of tc.waitsMs) {
        cursor += 5_000
        steps.push({
          step_index: stepIdx++,
          type: 'PLANNER_RESPONSE',
          created_at: isoAt(base, cursor),
          model: 'gemini-4-neon',
          input_tokens: 100,
          cache_read_tokens: 0,
          output_tokens: 20,
          tool_calls: [{ name: 'ask_question' }],
        })
        cursor += w
        steps.push({
          step_index: stepIdx++,
          type: 'GENERIC',
          created_at: isoAt(base, cursor),
          content: 'answer',
        })
      }
      cursor += 5_000
      steps.push({
        step_index: stepIdx++,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, cursor),
        model: 'gemini-4-neon',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 20,
      })

      const fp = writeAgyTranscript(tmp, `case_${idx}`, steps)
      const full = await parseAgyFile(fp, statOf(fp))
      assert.equal(full.turns?.length, 1, `${tc.name}: expected 1 turn`)
      assert.equal(full.turns![0].humanGateMs, tc.expectedHumanGateMs, `${tc.name}: humanGateMs mismatch`)
      assert.equal(full.turns![0].humanGateIntervals?.length ?? 0, tc.expectedIntervals, `${tc.name}: intervals count`)
      assert.equal(full.turns![0].inTurnWaitMs, 0, `${tc.name}: inTurnWaitMs should be 0`)
      assert.equal(full.turns![0].llmMs, (tc.waitsMs.length + 1) * 5_000, `${tc.name}: llmMs mismatch`)

      // Incremental append split right after the first PLANNER_RESPONSE(ask_question)
      const fpInc = path.join(tmp, 'brain', `case_inc_${idx}`, '.system_generated', 'logs', 'transcript.jsonl')
      fs.mkdirSync(path.dirname(fpInc), { recursive: true })
      fs.writeFileSync(fpInc, steps.slice(0, 2).map((s) => JSON.stringify(s)).join('\n') + '\n')
      const part = await parseAgyFile(fpInc, statOf(fpInc))
      fs.writeFileSync(fpInc, steps.map((s) => JSON.stringify(s)).join('\n') + '\n')
      const appended = await parseAgyFile(fpInc, statOf(fpInc), part)
      assert.deepEqual(appended.turns, full.turns, `${tc.name}: incremental turns must match full parse`)
      assert.deepEqual(
        appended.requests.map((r) => ({ ...r, requestId: r.requestId.replace(`case_inc_${idx}`, `case_${idx}`), sessionId: `case_${idx}` })),
        full.requests,
        `${tc.name}: incremental requests must match full parse`
      )
    }

    // Direct resume WITHOUT GENERIC step (>TURN_MAX_OPEN_GAP_MS) via PLANNER_RESPONSE and via SYSTEM_MESSAGE
    const gap45m = TURN_MAX_OPEN_GAP_MS + 900_000
    const directPlannerSteps = [
      { step_index: 0, type: 'USER_INPUT', created_at: isoAt(base, 0), content: 'direct planner' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 5_000),
        model: 'gemini-4-neon',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 20,
        tool_calls: [{ name: 'ask_question' }],
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 5_000 + gap45m),
        model: 'gemini-4-neon',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 20,
      },
    ]
    const dpParsed = await parseAgyFile(writeAgyTranscript(tmp, 'direct_planner', directPlannerSteps), statOf(path.join(tmp, 'brain', 'direct_planner', '.system_generated', 'logs', 'transcript.jsonl')))
    assert.equal(dpParsed.turns?.length, 1)
    assert.equal(dpParsed.turns![0].humanGateMs, gap45m)
    assert.equal(dpParsed.turns![0].inTurnWaitMs, 0)
    assert.equal(dpParsed.turns![0].llmMs, 5_000)

    const directSysSteps = [
      { step_index: 0, type: 'USER_INPUT', created_at: isoAt(base, 0), content: 'direct sys' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 5_000),
        model: 'gemini-4-neon',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 20,
        tool_calls: [{ name: 'ask_question' }],
      },
      { step_index: 2, type: 'SYSTEM_MESSAGE', created_at: isoAt(base, 5_000 + gap45m), content: 'resumed' },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 5_000 + gap45m + 4_000),
        model: 'gemini-4-neon',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 20,
      },
    ]
    const dsPath = writeAgyTranscript(tmp, 'direct_sys', directSysSteps)
    const dsParsed = await parseAgyFile(dsPath, statOf(dsPath))
    assert.equal(dsParsed.turns?.length, 1)
    assert.equal(dsParsed.turns![0].humanGateMs, gap45m)
    assert.equal(dsParsed.turns![0].inTurnWaitMs, 0)
    assert.equal(dsParsed.turns![0].llmMs, 9_000)

    // Unclosed ask_question before EOF and before a new USER_INPUT: never guessed as humanGateMs
    const unclosedEofPath = writeAgyTranscript(tmp, 'unclosed_eof', [
      { step_index: 0, type: 'USER_INPUT', created_at: isoAt(base, 0), content: 'eof' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 5_000),
        model: 'gemini-4-neon',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 20,
        tool_calls: [{ name: 'ask_question' }],
      },
    ])
    const eofParsed = await parseAgyFile(unclosedEofPath, statOf(unclosedEofPath))
    assert.equal(eofParsed.turns?.length, 1)
    assert.equal(eofParsed.turns![0].humanGateMs, undefined)
    assert.equal(eofParsed.turns![0].humanGateIntervals, undefined)
    assert.equal(eofParsed.turns![0].inTurnWaitMs, 0)

    const unclosedUserPath = writeAgyTranscript(tmp, 'unclosed_user', [
      { step_index: 0, type: 'USER_INPUT', created_at: isoAt(base, 0), content: 'first' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 5_000),
        model: 'gemini-4-neon',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 20,
        tool_calls: [{ name: 'ask_question' }],
      },
      // 20m inter-turn idle before a brand new USER_INPUT -> must NOT be counted as humanGateMs
      { step_index: 2, type: 'USER_INPUT', created_at: isoAt(base, 1_205_000), content: 'unrelated next prompt' },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 1_210_000),
        model: 'gemini-4-neon',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 20,
      },
    ])
    const uParsed = await parseAgyFile(unclosedUserPath, statOf(unclosedUserPath))
    assert.equal(uParsed.turns?.length, 2)
    assert.equal(uParsed.turns![0].humanGateMs, undefined)
    assert.equal(uParsed.turns![0].humanGateIntervals, undefined)
    assert.equal(uParsed.turns![1].humanGateMs, undefined)

    // Out-of-order (reversed) timestamp on GENERIC after ask_question: zero, no negative/NaN/throw
    const reversedPath = writeAgyTranscript(tmp, 'reversed_ts', [
      { step_index: 0, type: 'USER_INPUT', created_at: isoAt(base, 10_000), content: 'rev' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 20_000),
        model: 'gemini-4-neon',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 20,
        tool_calls: [{ name: 'ask_question' }],
      },
      { step_index: 2, type: 'GENERIC', created_at: isoAt(base, 15_000), content: 'skewed clock' },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 25_000),
        model: 'gemini-4-neon',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 20,
      },
    ])
    const revParsed = await parseAgyFile(reversedPath, statOf(reversedPath))
    assert.equal(revParsed.turns?.length, 1)
    assert.equal(revParsed.turns![0].humanGateMs, undefined)
    assert.equal(revParsed.turns![0].humanGateIntervals, undefined)
    assert.equal(revParsed.turns![0].endedAt, base + 25_000)
    assert.equal(revParsed.turns![0].llmMs, 15_000)
    assert.equal(revParsed.turns![0].inTurnWaitMs, 0)

    // 35 ask_question intervals in a single turn: all 35 preserved under raised 256 cap
    let capCursor = 0
    const capSteps: unknown[] = [{ step_index: 0, type: 'USER_INPUT', created_at: isoAt(base, 0), content: 'many' }]
    let capIdx = 1
    for (let i = 0; i < 35; i++) {
      capCursor += 1_000
      capSteps.push({
        step_index: capIdx++,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, capCursor),
        model: 'gemini-4-neon',
        input_tokens: 50,
        cache_read_tokens: 0,
        output_tokens: 10,
        tool_calls: [{ name: 'ask_question' }],
      })
      capCursor += 2_000
      capSteps.push({ step_index: capIdx++, type: 'GENERIC', created_at: isoAt(base, capCursor), content: 'ok' })
    }
    capCursor += 1_000
    capSteps.push({
      step_index: capIdx++,
      type: 'PLANNER_RESPONSE',
      created_at: isoAt(base, capCursor),
      model: 'gemini-4-neon',
      input_tokens: 50,
      cache_read_tokens: 0,
      output_tokens: 10,
    })
    const capPath = writeAgyTranscript(tmp, 'cap_35', capSteps)
    const capParsed = await parseAgyFile(capPath, statOf(capPath))
    assert.equal(capParsed.turns?.length, 1)
    assert.equal(capParsed.turns![0].humanGateMs, 35 * 2_000)
    assert.equal(capParsed.turns![0].humanGateIntervals?.length, 35)
    assert.equal(capParsed.turns![0].inTurnWaitMs, 0)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

// ============================================================================
// P05: Run/Session/Scope waitBreakdown merges Orca gates + AGY ask_question (zero double-count)
// ============================================================================

test('P05: buildRunGraph, buildSessionSubagentGraph, and retro JSON/Markdown align on merged humanGateMs without double counting', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-issue12-p05-'))
  try {
    const base = Date.parse('2026-12-30T12:00:00.000Z')
    const workerOrcaId = 'orca_session_id:worker-agy-1'
    const workerHash = sha32(workerOrcaId)

    // Worker AGY transcript:
    // t=0..5s LLM -> ask_question at t=100s..1000s (900s wait) -> t=1000s..1005s LLM (stop)
    // Wait: USER_INPUT at t=95s, PLANNER_RESPONSE(ask_question) at t=100s (5s LLM),
    // GENERIC at t=1000s (900s human gate), PLANNER_RESPONSE(stop) at t=1005s (5s LLM).
    const workerSteps = [
      { step_index: 0, type: 'USER_INPUT', created_at: isoAt(base, 95_000), content: 'implement feature' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 100_000),
        model: 'gemini-4-neon',
        input_tokens: 1000,
        cache_read_tokens: 0,
        output_tokens: 50,
        tool_calls: [{ name: 'ask_question' }],
      },
      { step_index: 2, type: 'GENERIC', created_at: isoAt(base, 1_000_000), content: 'approved' },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 1_005_000),
        model: 'gemini-4-neon',
        input_tokens: 1000,
        cache_read_tokens: 0,
        output_tokens: 50,
      },
    ]
    const workerFp = writeAgyTranscript(tmp, 'agy_worker_1', workerSteps, workerHash)
    const workerFile = await parseAgyFile(workerFp, statOf(workerFp))
    workerFile.session.cwd = '/repo/wt-a'

    // Shared coordinator AGY session spanning TWO runs:
    // - An out-of-window ask_question [-600s, -300s] (before run_p05 window)
    // - An in-window ask_question [+10s, +40s] (inside run_p05 window, overlapped by Orca gate [+10s, +160s])
    const coordOrcaId = 'orca_session_id:coord-shared-1'
    const coordHash = sha32(coordOrcaId)
    const coordSteps = [
      { step_index: 0, type: 'USER_INPUT', created_at: isoAt(base, -605_000), content: 'old run' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, -600_000),
        model: 'gemini-4-neon',
        input_tokens: 500,
        cache_read_tokens: 0,
        output_tokens: 20,
        tool_calls: [{ name: 'ask_question' }],
      },
      { step_index: 2, type: 'GENERIC', created_at: isoAt(base, -300_000), content: 'old ans' },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, -295_000),
        model: 'gemini-4-neon',
        input_tokens: 500,
        cache_read_tokens: 0,
        output_tokens: 20,
      },
      { step_index: 4, type: 'USER_INPUT', created_at: isoAt(base, 5_000), content: 'new run' },
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 10_000),
        model: 'gemini-4-neon',
        input_tokens: 500,
        cache_read_tokens: 0,
        output_tokens: 20,
        tool_calls: [{ name: 'ask_question' }],
      },
      { step_index: 6, type: 'GENERIC', created_at: isoAt(base, 40_000), content: 'new ans' },
      {
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 45_000),
        model: 'gemini-4-neon',
        input_tokens: 500,
        cache_read_tokens: 0,
        output_tokens: 20,
      },
    ]
    const coordFp = writeAgyTranscript(tmp, 'agy_coord_shared', coordSteps, coordHash)
    const coordFile = await parseAgyFile(coordFp, statOf(coordFp))
    coordFile.session.cwd = '/repo/wt-a'

    // Orca run has:
    // - Dispatch for workerFile (t=95s..1005s)
    // - Closed Orca gate [+10s, +160s] (150s) -> overlaps worker ask_question [+100s, +1000s] by 60s!
    //   Union of [+10s, +160s], [+10s, +40s], and [+100s, +1000s] = [+10s, +1000s] = 990_000ms!
    //   Out-of-window coordinator ask_question [-600s, -300s] must be clipped out!
    const nowMs = base + 1_100_000
    const snap: RunSnapshot = {
      run: {
        id: 'run_p05',
        objective: 'Ship issue 12',
        created_at: base,
        updated_at: base + 1_005_000,
        coordinator_handle: coordOrcaId,
      },
      tasks: [
        {
          id: 't1',
          run_id: 'run_p05',
          task_title: 'Worker task',
          status: 'done',
          created_at: base,
          completed_at: base + 1_005_000,
        },
      ],
      workers: [],
      dispatchesByTask: new Map([
        [
          't1',
          {
            id: 'ctx_1',
            task_id: 't1',
            run_id: 'run_p05',
            assignee_orca_session_id: workerOrcaId,
            creator_orca_session_id: coordOrcaId,
            dispatched_at: base,
            completed_at: base + 1_005_000,
          },
        ],
      ]),
      workerDetailsByDispatch: new Map(),
      gates: [
        {
          id: 'gate_closed',
          task_id: 't1',
          status: 'approved',
          title: 'Design sign-off',
          created_at: base + 10_000,
          resolved_at: base + 160_000,
        },
      ],
      warnings: [],
    }

    const graph = buildRunGraph(snap, [workerFile, coordFile], new RuntimeTracker().snapshot(), 'all', nowMs)
    assert.ok(graph.summary.waitBreakdown, 'Expected waitBreakdown on run graph')
    // Union([+10s, +160s], [+10s, +40s], [+100s, +1000s]) = 990_000ms (zero double count; [-600s,-300s] clipped!)
    assert.equal(graph.summary.waitBreakdown!.humanGateMs, 990_000)
    assert.equal(graph.summary.waitBreakdown!.workerWaitMs, 0)
    assert.equal(graph.summary.waitBreakdown!.openGateCount, 0)
    assert.equal(graph.summary.waitMs, 0)
    // Worker active time must be ~10s (not 910s!)
    const dispNode = graph.tree.children[0].children[0]
    assert.equal(dispNode.activeMs, 10_000)
    assert.equal(dispNode.waitMs, 0)

    // Run retro JSON + Markdown parity
    const runRetroZh = buildRetroReport({
      subjectType: 'run',
      subjectId: 'run_p05',
      subjectLabel: 'Ship issue 12',
      files: [workerFile],
      graph,
      locale: 'zh',
      includeMarkdown: true,
      nowMs,
    })
    assert.equal(runRetroZh.facts.waitBreakdown?.humanGateMs, 990_000)
    assert.equal(runRetroZh.facts.inTurnWaitMs, 0)
    assert.equal(runRetroZh.facts.waitMs, 0)
    assert.ok(runRetroZh.markdown?.includes('人工Gate 16m30s'), `Expected 人工Gate 16m30s in:\n${runRetroZh.markdown}`)
    assert.ok(!runRetroZh.markdown?.includes('0未关闭'), 'Must not render 0未关闭 noise')

    const runRetroEnMd = renderRetroMarkdown({ ...runRetroZh, locale: 'en' })
    assert.ok(runRetroEnMd.includes('gates 16m30s'), `Expected gates 16m30s in:\n${runRetroEnMd}`)
    assert.ok(!runRetroEnMd.includes('0 open'), 'Must not render (0 open) noise')

    // buildSessionSubagentGraph with subagent containing overlapping ask_question
    const subSteps = [
      { step_index: 0, type: 'USER_INPUT', created_at: isoAt(base, 500_000), content: 'sub work' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 505_000),
        model: 'gemini-4-neon',
        input_tokens: 400,
        cache_read_tokens: 0,
        output_tokens: 30,
        tool_calls: [{ name: 'ask_question' }],
      },
      { step_index: 2, type: 'GENERIC', created_at: isoAt(base, 1_100_000), content: 'sub ok' },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 1_105_000),
        model: 'gemini-4-neon',
        input_tokens: 400,
        cache_read_tokens: 0,
        output_tokens: 30,
      },
    ]
    const subFp = writeAgyTranscript(tmp, 'agy_sub_1', subSteps)
    const subFile = await parseAgyFile(subFp, statOf(subFp))
    subFile.session.parentSessionId = workerFile.session.sessionId

    const sessGraph = buildSessionSubagentGraph(
      workerFile.session.sessionId,
      [workerFile, subFile],
      new RuntimeTracker().snapshot(),
      'all',
      nowMs + 200_000
    )
    assert.ok(sessGraph?.summary.waitBreakdown, 'Expected waitBreakdown on session subagent graph')
    // Union([+100s, +1000s], [+505s, +1100s]) = [+100s, +1100s] = 1_000_000ms
    assert.equal(sessGraph!.summary.waitBreakdown!.humanGateMs, 1_000_000)
    assert.equal(sessGraph!.summary.waitBreakdown!.workerWaitMs, 0)
    assert.equal(sessGraph!.summary.waitBreakdown!.openGateCount, 0)

    // Session retro WITHOUT graph synthesizes waitBreakdown cleanly
    const sessRetro = buildRetroReport({
      subjectType: 'session',
      subjectId: workerFile.session.sessionId,
      subjectLabel: 'AGY session',
      files: [workerFile],
      locale: 'en',
      includeMarkdown: true,
      nowMs,
    })
    assert.equal(sessRetro.facts.waitBreakdown?.humanGateMs, 900_000)
    assert.equal(sessRetro.facts.inTurnWaitMs, 0)
    assert.equal(sessRetro.facts.waitMs, 0)
    assert.ok(sessRetro.markdown?.includes('gates 15m'), `Expected gates 15m in:\n${sessRetro.markdown}`)
    assert.ok(!sessRetro.markdown?.includes('0 open'))

    // Scope retro across 2 overlapping sessions deduplicates intervals via mergeIntervals
    const scopeRetro = buildRetroReport({
      subjectType: 'scope',
      subjectId: 'workspace:/repo/wt-a',
      subjectLabel: 'wt-a',
      files: [workerFile, subFile],
      locale: 'zh',
      includeMarkdown: true,
      nowMs: nowMs + 200_000,
    })
    assert.equal(scopeRetro.facts.waitBreakdown?.humanGateMs, 1_000_000)
    assert.equal(scopeRetro.facts.inTurnWaitMs, 0)
    assert.equal(scopeRetro.facts.waitMs, 0)
    assert.ok(scopeRetro.markdown?.includes('人工Gate 16m40s'), `Expected 人工Gate 16m40s in:\n${scopeRetro.markdown}`)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

// ============================================================================
// P06: Legacy v6/v7 ParsedSessionFile archives (no humanGateMs / humanGateIntervals)
// ============================================================================

test('P06: legacy v6/v7 ParsedSessionFile fixtures without humanGateMs degrade cleanly to 0 across all engines', () => {
  const base = Date.parse('2026-12-30T15:00:00.000Z')
  const nowMs = base + 60_000

  const legacyV6: ParsedSessionFile = {
    schemaVersion: 6,
    filePath: '/legacy/v6-agy/transcript.jsonl',
    provider: 'agy',
    mtimeMs: base + 30_000,
    size: 2048,
    byteOffset: 2048,
    parseErrors: 0,
    session: {
      provider: 'agy',
      sessionId: 'legacy_v6_agy',
      parentSessionId: null,
      cwd: '/repo/legacy',
      branch: 'main',
      models: ['gemini-3-pro'],
      contextWindow: 1_000_000,
      peakContextUsed: 50_000,
      transcriptBytes: 2048,
      artifactsBytes: 0,
      startedAt: base,
      endedAt: base + 30_000,
    },
    requests: [
      {
        requestId: 'agy:legacy_v6_agy:1',
        provider: 'agy',
        sessionId: 'legacy_v6_agy',
        timestamp: base + 10_000,
        model: 'gemini-3-pro',
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: 10_000,
        durationKind: 'step_delta',
        contextUsed: 1000,
        summary: 'agy:planner',
      },
    ],
    // Legacy turns: NO humanGateMs, NO humanGateIntervals
    turns: [
      {
        startedAt: base,
        endedAt: base + 30_000,
        llmMs: 10_000,
        toolMs: 5_000,
        inTurnWaitMs: 15_000,
        models: ['gemini-3-pro'],
      },
    ],
  }

  const legacyV7: ParsedSessionFile = {
    ...legacyV6,
    schemaVersion: 7,
    filePath: '/legacy/v7-codex/rollout.jsonl',
    provider: 'codex',
    session: {
      ...legacyV6.session,
      provider: 'codex',
      sessionId: 'legacy_v7_codex',
      models: ['gpt-5'],
    },
    requests: [
      {
        ...legacyV6.requests[0],
        requestId: 'codex:legacy_v7_codex:1',
        provider: 'codex',
        sessionId: 'legacy_v7_codex',
        model: 'gpt-5',
      },
    ],
    turns: [
      {
        startedAt: base,
        endedAt: base + 20_000,
        llmMs: 12_000,
        toolMs: 8_000,
        inTurnWaitMs: 0,
        models: ['gpt-5'],
      },
    ],
  }

  const files = [legacyV6, legacyV7]

  const ov = computeOverview(
    files,
    { scope: 'all', dateRange: '7d' },
    {
      activeWorkspacePath: null,
      activeWorkspaceName: null,
      historyDays: 14,
      indexing: { inProgress: false, lastScanAt: null, lastScanMs: 0, fileCount: files.length, cacheHits: 0 },
    },
    nowMs
  )
  assert.equal(ov.kpis.llmMs, 22_000)
  assert.equal(ov.kpis.toolMs, 13_000)
  assert.equal(ov.kpis.inTurnWaitMs, 15_000)

  const sess = querySessions(files, { scope: 'all', dateRange: '7d' }, { activeWorkspacePath: null, historyDays: 14 }, nowMs)
  assert.equal(sess.items.length, 2)
  const v6Row = sess.items.find((i) => i.sessionId === 'legacy_v6_agy')!
  assert.equal(v6Row.inTurnWaitMs, 15_000)

  const snap: RunSnapshot = {
    run: { id: 'run_legacy', objective: 'Legacy run', created_at: base, updated_at: base + 30_000 },
    tasks: [{ id: 'tl1', run_id: 'run_legacy', task_title: 'Legacy', status: 'done', created_at: base, completed_at: base + 30_000 }],
    workers: [],
    dispatchesByTask: new Map([
      ['tl1', { id: 'ctx_l1', task_id: 'tl1', run_id: 'run_legacy', assignee_orca_session_id: 'legacy_v6_agy', dispatched_at: base, completed_at: base + 30_000 }],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  const graph = buildRunGraph(snap, files, new RuntimeTracker().snapshot(), 'all', nowMs)
  assert.equal(graph.summary.waitBreakdown?.humanGateMs, 0)
  assert.equal(graph.summary.waitBreakdown?.openGateCount, 0)

  const sessGraph = buildSessionSubagentGraph('legacy_v6_agy', files, new RuntimeTracker().snapshot(), 'all', nowMs)
  assert.equal(sessGraph?.summary.waitBreakdown, undefined)

  const retro = buildRetroReport({
    subjectType: 'scope',
    subjectId: 'all',
    subjectLabel: 'Legacy scope',
    files,
    locale: 'en',
    includeMarkdown: true,
    nowMs,
  })
  assertNoUndefined(retro)
  assert.equal(retro.facts.waitBreakdown, undefined)
  assert.equal(retro.facts.inTurnWaitMs, 15_000)
  assert.ok(!retro.markdown?.includes('gates '))
})

// ============================================================================
// R1: Incremental append after new USER_INPUT preserves completed turns 100%
// ============================================================================

test('R1: incremental append across every split point and line-by-line matches full parse after new USER_INPUT', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-issue12-r1-'))
  try {
    const base = Date.parse('2026-12-30T16:00:00.000Z')
    const turn1 = [
      { step_index: 0, type: 'USER_INPUT', created_at: isoAt(base, 0), content: 'turn 1' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 5_000),
        model: 'gemini-4-neon',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 20,
        tool_calls: [{ name: 'ask_question' }],
      },
      { step_index: 2, type: 'GENERIC', created_at: isoAt(base, 905_000), content: 'ans 1' },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 910_000),
        model: 'gemini-4-neon',
        input_tokens: 120,
        cache_read_tokens: 0,
        output_tokens: 30,
      },
    ]

    const variants: Array<{ name: string; steps: unknown[]; expectedHumanGateMs: number }> = [
      {
        name: 'turn2-with-ask',
        steps: [
          ...turn1,
          { step_index: 4, type: 'USER_INPUT', created_at: isoAt(base, 930_000), content: 'turn 2' },
          {
            step_index: 5,
            type: 'PLANNER_RESPONSE',
            created_at: isoAt(base, 935_000),
            model: 'gemini-4-neon',
            input_tokens: 140,
            cache_read_tokens: 0,
            output_tokens: 25,
            tool_calls: [{ name: 'ask_question' }],
          },
          { step_index: 6, type: 'GENERIC', created_at: isoAt(base, 965_000), content: 'ans 2' },
          {
            step_index: 7,
            type: 'PLANNER_RESPONSE',
            created_at: isoAt(base, 970_000),
            model: 'gemini-4-neon',
            input_tokens: 160,
            cache_read_tokens: 0,
            output_tokens: 35,
          },
        ],
        expectedHumanGateMs: 930_000,
      },
      {
        name: 'turn2-plain-planner',
        steps: [
          ...turn1,
          { step_index: 4, type: 'USER_INPUT', created_at: isoAt(base, 930_000), content: 'turn 2 plain' },
          {
            step_index: 5,
            type: 'PLANNER_RESPONSE',
            created_at: isoAt(base, 935_000),
            model: 'gemini-4-neon',
            input_tokens: 140,
            cache_read_tokens: 0,
            output_tokens: 25,
          },
        ],
        expectedHumanGateMs: 900_000,
      },
    ]

    const makeGraphFor = (parsed: ParsedSessionFile, workerOrcaId: string) => {
      const snap: RunSnapshot = {
        run: { id: 'run_r1', objective: 'R1', created_at: base, updated_at: base + 980_000 },
        tasks: [{ id: 'tr1', run_id: 'run_r1', task_title: 'T1', status: 'done', created_at: base, completed_at: base + 980_000 }],
        workers: [],
        dispatchesByTask: new Map([
          ['tr1', { id: 'ctx_r1', task_id: 'tr1', run_id: 'run_r1', assignee_orca_session_id: workerOrcaId, dispatched_at: base, completed_at: base + 980_000 }],
        ]),
        workerDetailsByDispatch: new Map(),
        gates: [],
        warnings: [],
      }
      return buildRunGraph(snap, [parsed], new RuntimeTracker().snapshot(), 'all', base + 1_000_000)
    }

    for (const v of variants) {
      const workerOrcaId = `orca_session_id:r1-${v.name}`
      const workerHash = sha32(workerOrcaId)
      const fullDir = path.join(tmp, `${v.name}-full`)
      const fullFp = writeAgyTranscript(fullDir, `conv_${v.name}`, v.steps, workerHash)
      const full = await parseAgyFile(fullFp, statOf(fullFp))
      const fullGraph = makeGraphFor(full, workerOrcaId)
      assert.equal(fullGraph.summary.waitBreakdown?.humanGateMs, v.expectedHumanGateMs)
      assert.equal(fullGraph.summary.waitBreakdown?.workerWaitMs, 0)

      // Every single newline split point
      for (let splitAt = 1; splitAt < v.steps.length; splitAt++) {
        const splitDir = path.join(tmp, `${v.name}-split-${splitAt}`)
        const fp = writeAgyTranscript(splitDir, `conv_${v.name}`, v.steps.slice(0, splitAt), workerHash)
        const part = await parseAgyFile(fp, statOf(fp))
        fs.writeFileSync(fp, v.steps.map((s) => JSON.stringify(s)).join('\n') + '\n')
        const appended = await parseAgyFile(fp, statOf(fp), part)
        assert.deepEqual(appended.turns, full.turns, `${v.name} split@${splitAt}: turns mismatch`)
        assert.deepEqual(appended.requests, full.requests, `${v.name} split@${splitAt}: requests mismatch`)
        assert.deepEqual(appended.agyCarry, full.agyCarry, `${v.name} split@${splitAt}: agyCarry mismatch`)
        assert.equal(appended.byteOffset, full.byteOffset, `${v.name} split@${splitAt}: byteOffset mismatch`)
        const appGraph = makeGraphFor(appended, workerOrcaId)
        assert.equal(appGraph.summary.waitBreakdown?.humanGateMs, v.expectedHumanGateMs, `${v.name} split@${splitAt}: graph gate mismatch`)
        assert.equal(appGraph.summary.waitBreakdown?.workerWaitMs, 0, `${v.name} split@${splitAt}: workerWait mismatch`)
      }

      // Line-by-line sequential append
      const seqDir = path.join(tmp, `${v.name}-seq`)
      let prev: ParsedSessionFile | undefined
      let seqFp = ''
      for (let n = 1; n <= v.steps.length; n++) {
        seqFp = writeAgyTranscript(seqDir, `conv_${v.name}`, v.steps.slice(0, n), workerHash)
        prev = await parseAgyFile(seqFp, statOf(seqFp), prev)
      }
      assert.deepEqual(prev!.turns, full.turns, `${v.name} line-by-line: turns mismatch`)
      assert.deepEqual(prev!.requests, full.requests, `${v.name} line-by-line: requests mismatch`)
      assert.deepEqual(prev!.agyCarry, full.agyCarry, `${v.name} line-by-line: agyCarry mismatch`)
      assert.equal(prev!.byteOffset, full.byteOffset, `${v.name} line-by-line: byteOffset mismatch`)
      const seqGraph = makeGraphFor(prev!, workerOrcaId)
      assert.equal(seqGraph.summary.waitBreakdown?.humanGateMs, v.expectedHumanGateMs)
      assert.equal(seqGraph.summary.waitBreakdown?.workerWaitMs, 0)

      // Legacy carry fallback (no emittedOpenTurnSnapshot field) right after USER_INPUT(930)
      const legacyDir = path.join(tmp, `${v.name}-legacy`)
      const legFp = writeAgyTranscript(legacyDir, `conv_${v.name}`, v.steps.slice(0, 5), workerHash)
      const legPart = await parseAgyFile(legFp, statOf(legFp))
      if (legPart.agyCarry) {
        delete legPart.agyCarry.emittedOpenTurnSnapshot
      }
      fs.writeFileSync(legFp, v.steps.map((s) => JSON.stringify(s)).join('\n') + '\n')
      const legAppended = await parseAgyFile(legFp, statOf(legFp), legPart)
      assert.deepEqual(legAppended.turns, full.turns, `${v.name} legacy fallback: turns mismatch`)
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

// ============================================================================
// R2: Shared AGY coordinator (no manual coordinatedRunIds) clips strictly per Run window
// ============================================================================

test('R2: real parseAgyFile shared coordinator without coordinatedRunIds clips strictly per run window (including cross-boundary & coordinator subagent)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-issue12-r2-'))
  try {
    const base = Date.parse('2026-12-30T17:00:00.000Z')
    const coordOrcaId = 'orca_session_id:r2-shared-coord'
    const coordHash = sha32(coordOrcaId)

    // Single AGY JSONL spanning Run 1 [-610s, -290s] and Run 2 [0, +60s]:
    // - Gate 1: [-600s, -300s] (300s, inside Run 1, outside Run 2)
    // - Gate 2: [+10s, +40s] (30s, inside Run 2, NOT masked by any Orca gate)
    // - Gate 3: [+50s, +80s] (30s cross-boundary, clipped to [+50s, +60s] = 10s in Run 2)
    const coordSteps = [
      { step_index: 0, type: 'USER_INPUT', created_at: isoAt(base, -605_000), content: 'run 1' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, -600_000),
        model: 'gemini-4-neon',
        input_tokens: 200,
        cache_read_tokens: 0,
        output_tokens: 20,
        tool_calls: [{ name: 'ask_question' }],
      },
      { step_index: 2, type: 'GENERIC', created_at: isoAt(base, -300_000), content: 'r1 ok' },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, -295_000),
        model: 'gemini-4-neon',
        input_tokens: 200,
        cache_read_tokens: 0,
        output_tokens: 20,
      },
      { step_index: 4, type: 'USER_INPUT', created_at: isoAt(base, 5_000), content: 'run 2' },
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 10_000),
        model: 'gemini-4-neon',
        input_tokens: 200,
        cache_read_tokens: 0,
        output_tokens: 20,
        tool_calls: [{ name: 'ask_question' }],
      },
      { step_index: 6, type: 'GENERIC', created_at: isoAt(base, 40_000), content: 'r2 ok' },
      {
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 50_000),
        model: 'gemini-4-neon',
        input_tokens: 200,
        cache_read_tokens: 0,
        output_tokens: 20,
        tool_calls: [{ name: 'ask_question' }],
      },
      { step_index: 8, type: 'GENERIC', created_at: isoAt(base, 80_000), content: 'after r2' },
      {
        step_index: 9,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 85_000),
        model: 'gemini-4-neon',
        input_tokens: 200,
        cache_read_tokens: 0,
        output_tokens: 20,
      },
    ]
    const coordFp = writeAgyTranscript(tmp, 'r2_coord', coordSteps, coordHash)
    const coordFile = await parseAgyFile(coordFp, statOf(coordFp))
    // Explicitly verify parseAgyFile never populates coordinatedRunIds
    assert.equal(coordFile.session.coordinatedRunIds, undefined)

    const run1Snap: RunSnapshot = {
      run: {
        id: 'run_r2_1',
        objective: 'Run 1',
        created_at: base - 610_000,
        updated_at: base - 290_000,
        coordinator_handle: coordOrcaId,
      },
      tasks: [
        {
          id: 't_r2_1',
          run_id: 'run_r2_1',
          task_title: 'R2 Task 1',
          status: 'done',
          created_at: base - 610_000,
          completed_at: base - 290_000,
        },
      ],
      workers: [],
      dispatchesByTask: new Map([
        [
          't_r2_1',
          {
            id: 'ctx_r2_1',
            task_id: 't_r2_1',
            run_id: 'run_r2_1',
            assignee_orca_session_id: 'orca_session_id:r2-w1',
            creator_orca_session_id: coordOrcaId,
            dispatched_at: base - 610_000,
            completed_at: base - 290_000,
          },
        ],
      ]),
      workerDetailsByDispatch: new Map(),
      gates: [],
      warnings: [],
    }
    const run2Snap: RunSnapshot = {
      run: {
        id: 'run_r2_2',
        objective: 'Run 2',
        created_at: base,
        updated_at: base + 60_000,
        coordinator_handle: coordOrcaId,
      },
      tasks: [
        {
          id: 't_r2_2',
          run_id: 'run_r2_2',
          task_title: 'R2 Task 2',
          status: 'done',
          created_at: base,
          completed_at: base + 60_000,
        },
      ],
      workers: [],
      dispatchesByTask: new Map([
        [
          't_r2_2',
          {
            id: 'ctx_r2_2',
            task_id: 't_r2_2',
            run_id: 'run_r2_2',
            assignee_orca_session_id: 'orca_session_id:r2-w2',
            creator_orca_session_id: coordOrcaId,
            dispatched_at: base,
            completed_at: base + 60_000,
          },
        ],
      ]),
      workerDetailsByDispatch: new Map(),
      gates: [],
      warnings: [],
    }

    const g1 = buildRunGraph(run1Snap, [coordFile], new RuntimeTracker().snapshot(), 'all', base + 120_000)
    const g2 = buildRunGraph(run2Snap, [coordFile], new RuntimeTracker().snapshot(), 'all', base + 120_000)
    assert.equal(g1.summary.waitBreakdown?.humanGateMs, 300_000)
    assert.equal(g2.summary.waitBreakdown?.humanGateMs, 40_000) // [+10,+40] (30s) + clipped [+50,+60] (10s)

    // Unmasked coordinator gate + disjoint Orca gate [+2s, +8s] (6s) -> 40s + 6s = 46s
    const run2WithGate: RunSnapshot = {
      ...run2Snap,
      gates: [
        {
          id: 'g_disjoint',
          task_id: null,
          status: 'approved',
          title: 'Early gate',
          created_at: base + 2_000,
          resolved_at: base + 8_000,
        },
      ],
    }
    const g2WithGate = buildRunGraph(run2WithGate, [coordFile], new RuntimeTracker().snapshot(), 'all', base + 120_000)
    assert.equal(g2WithGate.summary.waitBreakdown?.humanGateMs, 46_000)

    // Subagent attached under coordinator is also clipped to Run 2 window
    const subSteps = [
      { step_index: 0, type: 'USER_INPUT', created_at: isoAt(base, -460_000), content: 'sub r1' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, -450_000),
        model: 'gemini-4-neon',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
        tool_calls: [{ name: 'ask_question' }],
      },
      { step_index: 2, type: 'GENERIC', created_at: isoAt(base, -400_000), content: 'sub r1 ok' },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, -395_000),
        model: 'gemini-4-neon',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
      },
      { step_index: 4, type: 'USER_INPUT', created_at: isoAt(base, 41_000), content: 'sub r2' },
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 42_000),
        model: 'gemini-4-neon',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
        tool_calls: [{ name: 'ask_question' }],
      },
      { step_index: 6, type: 'GENERIC', created_at: isoAt(base, 48_000), content: 'sub r2 ok' },
      {
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 49_000),
        model: 'gemini-4-neon',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
      },
    ]
    const subFp = writeAgyTranscript(tmp, 'r2_coord_sub', subSteps)
    const subFile = await parseAgyFile(subFp, statOf(subFp))
    subFile.session.parentSessionId = coordFile.session.sessionId

    const g2WithSub = buildRunGraph(run2Snap, [coordFile, subFile], new RuntimeTracker().snapshot(), 'all', base + 120_000)
    // Run 2 coordinator (40s) + in-window subagent [+42,+48] (6s) = 46s; subagent [-450,-400] clipped out!
    assert.equal(g2WithSub.summary.waitBreakdown?.humanGateMs, 46_000)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

// ============================================================================
// R3: 35x2s (70s) and >256 overflow preserve full humanGateMs and workerWait=0
// ============================================================================

test('R3: 35x2s and >256 overflow intervals preserve exact humanGateMs and zero workerWait across run graph, session graph, and graph-less retro', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-issue12-r3-'))
  try {
    const base = Date.parse('2026-12-30T18:00:00.000Z')
    const buildManyAskSteps = (count: number) => {
      let cursor = 0
      const steps: unknown[] = [{ step_index: 0, type: 'USER_INPUT', created_at: isoAt(base, 0), content: `many_${count}` }]
      let idx = 1
      const intervals: Array<{ startMs: number; endMs: number }> = []
      for (let i = 0; i < count; i++) {
        cursor += 1_000
        const s = base + cursor
        steps.push({
          step_index: idx++,
          type: 'PLANNER_RESPONSE',
          created_at: isoAt(base, cursor),
          model: 'gemini-4-neon',
          input_tokens: 50,
          cache_read_tokens: 0,
          output_tokens: 10,
          tool_calls: [{ name: 'ask_question' }],
        })
        cursor += 2_000
        const e = base + cursor
        intervals.push({ startMs: s, endMs: e })
        steps.push({ step_index: idx++, type: 'GENERIC', created_at: isoAt(base, cursor), content: 'ok' })
      }
      cursor += 1_000
      steps.push({
        step_index: idx++,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, cursor),
        model: 'gemini-4-neon',
        input_tokens: 50,
        cache_read_tokens: 0,
        output_tokens: 10,
      })
      return { steps, intervals, endOffset: cursor }
    }

    // Part A: 35 x 2s = 70,000ms
    const w35OrcaId = 'orca_session_id:r3-worker-35'
    const w35Hash = sha32(w35OrcaId)
    const { steps: steps35, intervals: ivs35, endOffset: end35 } = buildManyAskSteps(35)
    const fp35 = writeAgyTranscript(tmp, 'r3_35', steps35, w35Hash)
    const parsed35 = await parseAgyFile(fp35, statOf(fp35))
    assert.equal(parsed35.turns![0].humanGateMs, 70_000)
    assert.equal(parsed35.turns![0].humanGateIntervals?.length, 35)

    const makeSnap35 = (gates: RunSnapshot['gates']): RunSnapshot => ({
      run: { id: 'run_r3_35', objective: 'R3 35', created_at: base, updated_at: base + end35 },
      tasks: [{ id: 't35', run_id: 'run_r3_35', task_title: 'T35', status: 'done', created_at: base, completed_at: base + end35 }],
      workers: [],
      dispatchesByTask: new Map([
        ['t35', { id: 'ctx_35', task_id: 't35', run_id: 'run_r3_35', assignee_orca_session_id: w35OrcaId, dispatched_at: base, completed_at: base + end35 }],
      ]),
      workerDetailsByDispatch: new Map(),
      gates,
      warnings: [],
    })

    // (a) No Orca gate -> 70,000 and workerWait=0
    const g35a = buildRunGraph(makeSnap35([]), [parsed35], new RuntimeTracker().snapshot(), 'all', base + end35 + 10_000)
    assert.equal(g35a.summary.waitBreakdown?.humanGateMs, 70_000)
    assert.equal(g35a.summary.waitBreakdown?.workerWaitMs, 0)

    // (b) Orca gate overlapping 1st interval -> 70,000 and workerWait=0
    const g35b = buildRunGraph(
      makeSnap35([{ id: 'g1', task_id: 't35', status: 'approved', title: 'G1', created_at: ivs35[0].startMs, resolved_at: ivs35[0].endMs }]),
      [parsed35],
      new RuntimeTracker().snapshot(),
      'all',
      base + end35 + 10_000
    )
    assert.equal(g35b.summary.waitBreakdown?.humanGateMs, 70_000)
    assert.equal(g35b.summary.waitBreakdown?.workerWaitMs, 0)

    // (c) Orca gate overlapping 33rd interval -> 70,000 and workerWait=0
    const g35c = buildRunGraph(
      makeSnap35([{ id: 'g33', task_id: 't35', status: 'approved', title: 'G33', created_at: ivs35[32].startMs, resolved_at: ivs35[32].endMs }]),
      [parsed35],
      new RuntimeTracker().snapshot(),
      'all',
      base + end35 + 10_000
    )
    assert.equal(g35c.summary.waitBreakdown?.humanGateMs, 70_000)
    assert.equal(g35c.summary.waitBreakdown?.workerWaitMs, 0)

    const sg35 = buildSessionSubagentGraph(parsed35.session.sessionId, [parsed35], new RuntimeTracker().snapshot(), 'all', base + end35 + 10_000)
    assert.equal(sg35?.summary.waitBreakdown?.humanGateMs, 70_000)
    assert.equal(sg35?.summary.waitBreakdown?.workerWaitMs, 0)

    const retro35 = buildRetroReport({
      subjectType: 'session',
      subjectId: parsed35.session.sessionId,
      subjectLabel: 'R3 35',
      files: [parsed35],
      locale: 'en',
      nowMs: base + end35 + 10_000,
    })
    assert.equal(retro35.facts.waitBreakdown?.humanGateMs, 70_000)
    assert.equal(retro35.facts.waitBreakdown?.workerWaitMs, 0)
    assert.equal(retro35.facts.waitMs, 0)

    // Part B: >256 overflow (265 x 2s = 530,000ms) -> intervals <= 256, humanGateMs = 530,000, workerWait = 0
    const w265OrcaId = 'orca_session_id:r3-worker-265'
    const w265Hash = sha32(w265OrcaId)
    const { steps: steps265, endOffset: end265 } = buildManyAskSteps(265)
    const fp265 = writeAgyTranscript(tmp, 'r3_265', steps265, w265Hash)
    const parsed265 = await parseAgyFile(fp265, statOf(fp265))
    assert.equal(parsed265.turns![0].humanGateMs, 265 * 2_000)
    assert.ok((parsed265.turns![0].humanGateIntervals?.length ?? 0) <= 256)
    assert.equal(parsed265.turns![0].humanGateIntervals?.length, 256)
    assert.equal(parsed265.turns![0].inTurnWaitMs, 0)

    const snap265: RunSnapshot = {
      run: { id: 'run_r3_265', objective: 'R3 265', created_at: base, updated_at: base + end265 },
      tasks: [{ id: 't265', run_id: 'run_r3_265', task_title: 'T265', status: 'done', created_at: base, completed_at: base + end265 }],
      workers: [],
      dispatchesByTask: new Map([
        ['t265', { id: 'ctx_265', task_id: 't265', run_id: 'run_r3_265', assignee_orca_session_id: w265OrcaId, dispatched_at: base, completed_at: base + end265 }],
      ]),
      workerDetailsByDispatch: new Map(),
      gates: [],
      warnings: [],
    }
    const g265 = buildRunGraph(snap265, [parsed265], new RuntimeTracker().snapshot(), 'all', base + end265 + 10_000)
    assert.equal(g265.summary.waitBreakdown?.humanGateMs, 265 * 2_000)
    assert.equal(g265.summary.waitBreakdown?.workerWaitMs, 0)

    const sg265 = buildSessionSubagentGraph(parsed265.session.sessionId, [parsed265], new RuntimeTracker().snapshot(), 'all', base + end265 + 10_000)
    assert.equal(sg265?.summary.waitBreakdown?.humanGateMs, 265 * 2_000)
    assert.equal(sg265?.summary.waitBreakdown?.workerWaitMs, 0)

    const retro265 = buildRetroReport({
      subjectType: 'session',
      subjectId: parsed265.session.sessionId,
      subjectLabel: 'R3 265',
      files: [parsed265],
      locale: 'en',
      nowMs: base + end265 + 10_000,
    })
    assert.equal(retro265.facts.waitBreakdown?.humanGateMs, 265 * 2_000)
    assert.equal(retro265.facts.waitBreakdown?.workerWaitMs, 0)
    assert.equal(retro265.facts.waitMs, 0)

    // Part C: adjacent & overlapping ask_question intervals merge on insert in agy.ts
    const adjFp = writeAgyTranscript(tmp, 'r3_adj_merge', [
      { step_index: 0, type: 'USER_INPUT', created_at: isoAt(base, 0), content: 'merge' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 5_000),
        model: 'gemini-4-neon',
        input_tokens: 50,
        cache_read_tokens: 0,
        output_tokens: 10,
        tool_calls: [{ name: 'ask_question' }, { name: 'ask_question' }],
      },
      // Both ask_questions started at +5s: first ends at +15s, second ends at +25s -> merged [5s, 25s] = 20s (not 30s!)
      { step_index: 2, type: 'GENERIC', created_at: isoAt(base, 15_000), content: 'a1' },
      { step_index: 3, type: 'GENERIC', created_at: isoAt(base, 25_000), content: 'a2' },
      // Immediately adjacent ask_question starting at +25s (0ms gap) -> extends merged interval to [5s, 40s] = 35s
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 25_000),
        model: 'gemini-4-neon',
        input_tokens: 50,
        cache_read_tokens: 0,
        output_tokens: 10,
        tool_calls: [{ name: 'ask_question' }],
      },
      { step_index: 5, type: 'GENERIC', created_at: isoAt(base, 40_000), content: 'a3' },
      {
        step_index: 6,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 45_000),
        model: 'gemini-4-neon',
        input_tokens: 50,
        cache_read_tokens: 0,
        output_tokens: 10,
      },
    ])
    const adjParsed = await parseAgyFile(adjFp, statOf(adjFp))
    assert.equal(adjParsed.turns?.length, 1)
    assert.equal(adjParsed.turns![0].humanGateMs, 35_000)
    assert.deepEqual(adjParsed.turns![0].humanGateIntervals, [{ startMs: base + 5_000, endMs: base + 40_000 }])
    assert.equal(adjParsed.turns![0].inTurnWaitMs, 0)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

// ============================================================================
// R4: Parallel tool calls in same batch do not prematurely close ask_question
// ============================================================================

test('R4: parallel tool calls [ask_question, run_command], [run_command, ask_question], call_id matching, and mid-GENERIC incremental append preserve 900s humanGateMs', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-issue12-r4-'))
  try {
    const base = Date.parse('2026-12-30T19:00:00.000Z')

    // Case 1: [run_command, ask_question] (ask at tail), FIFO returns run_command at +6s, ask_question at +905s
    const tailSteps = [
      { step_index: 0, type: 'USER_INPUT', created_at: isoAt(base, 0), content: 'tail batch' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 5_000),
        model: 'gemini-4-neon',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 20,
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo hi' } }, { name: 'ask_question' }],
      },
      { step_index: 2, type: 'GENERIC', created_at: isoAt(base, 6_000), content: 'hi' },
      { step_index: 3, type: 'GENERIC', created_at: isoAt(base, 905_000), content: 'yes' },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 910_000),
        model: 'gemini-4-neon',
        input_tokens: 120,
        cache_read_tokens: 0,
        output_tokens: 20,
      },
    ]
    const tailFp = writeAgyTranscript(tmp, 'r4_tail', tailSteps)
    const tailFull = await parseAgyFile(tailFp, statOf(tailFp))
    assert.equal(tailFull.turns?.length, 1)
    assert.equal(tailFull.turns![0].humanGateMs, 900_000)
    assert.equal(tailFull.turns![0].inTurnWaitMs, 0)
    assert.deepEqual(tailFull.turns![0].humanGateIntervals, [{ startMs: base + 5_000, endMs: base + 905_000 }])

    // Incremental split right between the two GENERIC steps (after GENERIC(6s), before GENERIC(905s))
    const tailIncDir = path.join(tmp, 'inc-tail')
    const tailIncFp = writeAgyTranscript(tailIncDir, 'r4_tail', tailSteps.slice(0, 3))
    const tailPart = await parseAgyFile(tailIncFp, statOf(tailIncFp))
    fs.writeFileSync(tailIncFp, tailSteps.map((s) => JSON.stringify(s)).join('\n') + '\n')
    const tailAppended = await parseAgyFile(tailIncFp, statOf(tailIncFp), tailPart)
    assert.deepEqual(tailAppended.turns, tailFull.turns)
    assert.deepEqual(tailAppended.requests, tailFull.requests)
    assert.deepEqual(tailAppended.agyCarry, tailFull.agyCarry)

    // Case 2: [ask_question, run_command] (ask at head), FIFO returns ask_question at +905s, run_command at +908s
    const headSteps = [
      { step_index: 0, type: 'USER_INPUT', created_at: isoAt(base, 0), content: 'head batch' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 5_000),
        model: 'gemini-4-neon',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 20,
        tool_calls: [{ name: 'ask_question' }, { name: 'run_command', args: { CommandLine: 'echo hi' } }],
      },
      { step_index: 2, type: 'GENERIC', created_at: isoAt(base, 905_000), content: 'yes' },
      { step_index: 3, type: 'GENERIC', created_at: isoAt(base, 908_000), content: 'hi' },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 913_000),
        model: 'gemini-4-neon',
        input_tokens: 120,
        cache_read_tokens: 0,
        output_tokens: 20,
      },
    ]
    const headFp = writeAgyTranscript(tmp, 'r4_head', headSteps)
    const headFull = await parseAgyFile(headFp, statOf(headFp))
    assert.equal(headFull.turns?.length, 1)
    assert.equal(headFull.turns![0].humanGateMs, 900_000)
    assert.equal(headFull.turns![0].inTurnWaitMs, 0)

    // Case 3: [ask_question, run_command] with call_id matching where run_command returns FIRST at +6s
    const callIdSteps = [
      { step_index: 0, type: 'USER_INPUT', created_at: isoAt(base, 0), content: 'call_id batch' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 5_000),
        model: 'gemini-4-neon',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 20,
        tool_calls: [
          { id: 'call_ask', name: 'ask_question' },
          { call_id: 'call_cmd', name: 'run_command', args: { CommandLine: 'echo fast' } },
        ],
      },
      { step_index: 2, type: 'GENERIC', created_at: isoAt(base, 6_000), tool_call_id: 'call_cmd', content: 'fast' },
      { step_index: 3, type: 'GENERIC', created_at: isoAt(base, 905_000), call_id: 'call_ask', content: 'approved' },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        created_at: isoAt(base, 910_000),
        model: 'gemini-4-neon',
        input_tokens: 120,
        cache_read_tokens: 0,
        output_tokens: 20,
      },
    ]
    const callIdFp = writeAgyTranscript(tmp, 'r4_callid', callIdSteps)
    const callIdFull = await parseAgyFile(callIdFp, statOf(callIdFp))
    assert.equal(callIdFull.turns?.length, 1)
    assert.equal(callIdFull.turns![0].humanGateMs, 900_000)
    assert.equal(callIdFull.turns![0].inTurnWaitMs, 0)

    // Incremental split between GENERIC(call_cmd) and GENERIC(call_ask)
    const cidIncDir = path.join(tmp, 'inc-cid')
    const cidIncFp = writeAgyTranscript(cidIncDir, 'r4_callid', callIdSteps.slice(0, 3))
    const cidPart = await parseAgyFile(cidIncFp, statOf(cidIncFp))
    fs.writeFileSync(cidIncFp, callIdSteps.map((s) => JSON.stringify(s)).join('\n') + '\n')
    const cidAppended = await parseAgyFile(cidIncFp, statOf(cidIncFp), cidPart)
    assert.deepEqual(cidAppended.turns, callIdFull.turns)
    assert.deepEqual(cidAppended.agyCarry, callIdFull.agyCarry)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
