import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { parseAgyFile } from '../src/worker/collectors/parsers/agy'
import { parseCodexFile } from '../src/worker/collectors/parsers/codex'
import { parsePiFile } from '../src/worker/collectors/parsers/pi'
import { sanitizeSessionTitle } from '../src/worker/collectors/parsers/title-utils'
import { IndexStore } from '../src/worker/store/index-store'

const FIXTURES = path.resolve(process.cwd(), 'test/fixtures')

function statOf(p: string) {
  const st = fs.statSync(p)
  return { mtimeMs: st.mtimeMs, size: st.size }
}

test('codex parser deduplicates consecutive token_count and normalizes uncached input', async () => {
  const file = path.join(FIXTURES, 'codex-session.jsonl')
  const parsed = await parseCodexFile(file, statOf(file))
  assert.equal(parsed.provider, 'codex')
  assert.equal(parsed.session.sessionId, 'sess_codex_001')
  assert.equal(parsed.session.cwd, '/workspace/demo-repo')
  assert.equal(parsed.session.branch, 'feat/demo')
  assert.equal(parsed.session.contextWindow, 200000)
  assert.equal(parsed.parseErrors, 0)
  // 3 token_count lines, 1 exact duplicate -> 2 normalized requests
  assert.equal(parsed.requests.length, 2)
  // Req 1: total (10000 in, 2000 cached, 300 out) -> uncached = 8000
  assert.equal(parsed.requests[0].inputTokens, 8000)
  assert.equal(parsed.requests[0].cacheReadTokens, 2000)
  assert.equal(parsed.requests[0].outputTokens, 300)
  // Req 2: delta (24000-10000=14000 in, 10000-2000=8000 cached, 400 out) -> uncached = 6000
  assert.equal(parsed.requests[1].inputTokens, 6000)
  assert.equal(parsed.requests[1].cacheReadTokens, 8000)
  assert.equal(parsed.requests[1].outputTokens, 400)
  assert.equal(parsed.requests[1].reasoningTokens, 100)
  assert.equal(parsed.session.peakContextUsed, 14000)
})

test('pi parser extracts uncached input, reported cost object, and native durationMs', async () => {
  const file = path.join(FIXTURES, 'pi-session.jsonl')
  const parsed = await parsePiFile(file, statOf(file))
  assert.equal(parsed.provider, 'pi')
  assert.equal(parsed.session.sessionId, 'sess_pi_001')
  assert.equal(parsed.requests.length, 2)
  assert.equal(parsed.requests[0].inputTokens, 12000)
  assert.equal(parsed.requests[0].cacheReadTokens, 8000)
  assert.equal(parsed.requests[0].outputTokens, 240)
  assert.equal(parsed.requests[0].durationMs, 11000)
  assert.equal(parsed.requests[0].durationKind, 'reported')
})

test('agy parser keeps input uncached, tags invoke_subagent, and ignores transcript_full.jsonl', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-agy-test-'))
  try {
    const convDir = path.join(tmp, 'agy-sessions', 'hash1234', 'brain', 'conv_001', '.system_generated', 'logs')
    fs.mkdirSync(convDir, { recursive: true })
    const transcript = path.join(convDir, 'transcript.jsonl')
    const transcriptFull = path.join(convDir, 'transcript_full.jsonl')
    fs.copyFileSync(path.join(FIXTURES, 'agy-transcript.jsonl'), transcript)
    fs.copyFileSync(path.join(FIXTURES, 'agy-transcript.jsonl'), transcriptFull)
    // Add one top-level artifact file to test artifactsBytes measurement
    fs.writeFileSync(path.join(tmp, 'agy-sessions', 'hash1234', 'brain', 'conv_001', 'note.md'), 'hello world')

    const store = new IndexStore({
      codexDir: path.join(tmp, 'missing-codex'),
      piDir: path.join(tmp, 'missing-pi'),
      agyOrcaDir: path.join(tmp, 'agy-sessions'),
      agyGeminiDir: path.join(tmp, 'missing-gem'),
    })
    const res = await store.refresh(14)
    assert.equal(res.fileCount, 1) // transcript_full.jsonl MUST be ignored
    const files = store.getFiles()
    assert.equal(files[0].requests.length, 2)
    assert.equal(files[0].requests[0].inputTokens, 5000)
    assert.equal(files[0].requests[0].cacheReadTokens, 18000)
    assert.equal(files[0].requests[0].outputTokens, 420)
    assert.equal(files[0].requests[0].summary, 'agy:invoke_subagent')
    assert.equal(files[0].session.artifactsBytes, 11)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('incremental byteOffset append produces identical totals and tolerates malformed lines', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-append-'))
  try {
    const rawLines = fs.readFileSync(path.join(FIXTURES, 'codex-session.jsonl'), 'utf8').trim().split('\n')
    const target = path.join(tmp, 'rollout-demo.jsonl')
    // Write first 3 lines + partial trailing line (no newline)
    fs.writeFileSync(target, rawLines.slice(0, 3).join('\n') + '\n{"partial":true')
    const first = await parseCodexFile(target, statOf(target))
    assert.equal(first.requests.length, 1)
    assert.equal(first.parseErrors, 0) // partial line without \n must wait, not error

    // Replace partial tail with valid malformed line + remaining fixture lines
    fs.writeFileSync(target, rawLines.slice(0, 3).join('\n') + '\n{not-json}\n' + rawLines.slice(3).join('\n') + '\n')
    const second = await parseCodexFile(target, statOf(target), first)
    assert.equal(second.requests.length, 2)
    assert.equal(second.parseErrors, 1)
    const full = await parseCodexFile(path.join(FIXTURES, 'codex-session.jsonl'), statOf(path.join(FIXTURES, 'codex-session.jsonl')))
    assert.equal(
      second.requests.reduce((a, r) => a + r.inputTokens + r.cacheReadTokens + r.outputTokens, 0),
      full.requests.reduce((a, r) => a + r.inputTokens + r.cacheReadTokens + r.outputTokens, 0)
    )
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('codex parser links parentSessionId from parent_thread_id, thread_spawn, other subagent, and forked_from_id', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-codex-sub-'))
  try {
    const parseMeta = async (name: string, payload: Record<string, unknown>) => {
      const fp = path.join(tmp, name)
      const line = JSON.stringify({ timestamp: '2026-12-24T01:00:00.000Z', type: 'session_meta', payload })
      fs.writeFileSync(fp, line + '\n')
      return parseCodexFile(fp, statOf(fp))
    }

    const threadSpawn = await parseMeta('thread-spawn.jsonl', {
      id: 'sub_001',
      session_id: 'root_001',
      parent_thread_id: 'parent_001',
      cwd: '/workspace/demo-repo',
      source: { subagent: { thread_spawn: { parent_thread_id: 'parent_001', depth: 1, agent_role: 'explorer' } } },
    })
    assert.equal(threadSpawn.session.sessionId, 'sub_001')
    assert.equal(threadSpawn.session.parentSessionId, 'parent_001')

    const nestedOnly = await parseMeta('nested-only.jsonl', {
      id: 'sub_002',
      cwd: '/workspace/demo-repo',
      source: { subagent: { thread_spawn: { parent_thread_id: 'parent_002', depth: 2 } } },
    })
    assert.equal(nestedOnly.session.parentSessionId, 'parent_002')

    const otherSub = await parseMeta('other-guardian.jsonl', {
      id: 'sub_003',
      parent_thread_id: 'parent_003',
      cwd: '/workspace/demo-repo',
      source: { subagent: { other: 'guardian' } },
    })
    assert.equal(otherSub.session.parentSessionId, 'parent_003')

    const forkedFallback = await parseMeta('forked.jsonl', {
      id: 'fork_001',
      forked_from_id: 'parent_004',
      cwd: '/workspace/demo-repo',
      source: 'vscode',
    })
    assert.equal(forkedFallback.session.parentSessionId, 'parent_004')

    const selfLoop = await parseMeta('self.jsonl', {
      id: 'same_001',
      parent_thread_id: 'same_001',
      cwd: '/workspace/demo-repo',
      source: 'vscode',
    })
    assert.equal(selfLoop.session.parentSessionId, null)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('agy parser enriches standalone brain transcripts from conversation_summaries.db', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-agy-db-'))
  try {
    const dbPath = path.join(tmp, 'conversation_summaries.db')
    const { DatabaseSync } = (await import('node:sqlite')) as {
      DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void }
    }
    const db = new DatabaseSync(dbPath)
    db.exec(
      "CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT, parent_conversation_id TEXT, status TEXT);" +
        "INSERT INTO conversation_summaries VALUES ('conv_child', '[\"file:///workspace/demo-repo\"]', 'conv_parent', 'CASCADE_RUN_STATUS_IDLE');"
    )
    db.close()

    const convLogs = path.join(tmp, 'brain', 'conv_child', '.system_generated', 'logs')
    fs.mkdirSync(convLogs, { recursive: true })
    const transcript = path.join(convLogs, 'transcript.jsonl')
    fs.copyFileSync(path.join(FIXTURES, 'agy-transcript.jsonl'), transcript)

    const parsed = await parseAgyFile(transcript, statOf(transcript))
    assert.equal(parsed.session.sessionId, 'conv_child')
    assert.equal(parsed.session.parentSessionId, 'conv_parent')
    assert.equal(parsed.session.cwd, '/workspace/demo-repo')
    assert.equal(parsed.session.lastStatus, 'completed')

    // WAL-mode update must invalidate cache even if main db file mtime is unchanged
    const db2 = new DatabaseSync(dbPath)
    db2.exec('PRAGMA journal_mode=WAL;')
    db2.exec("UPDATE conversation_summaries SET parent_conversation_id = 'conv_parent_v2' WHERE conversation_id = 'conv_child';")
    const reparsed = await parseAgyFile(transcript, statOf(transcript))
    db2.close()
    assert.equal(reparsed.session.parentSessionId, 'conv_parent_v2')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('sanitizeSessionTitle strips boilerplate wrappers, handles placeholders, and truncates', () => {
  assert.equal(sanitizeSessionTitle(null), null)
  assert.equal(sanitizeSessionTitle('[redacted]'), null)
  assert.equal(sanitizeSessionTitle('  (unknown)  '), null)
  assert.equal(
    sanitizeSessionTitle('Pre\n<USER_REQUEST>\n<!-- meta: {"wave":1} -->\n<environment_context>cwd=/x</environment_context>\n# Fix login bug\nmore\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>'),
    'Fix login bug'
  )
  assert.equal(
    sanitizeSessionTitle('You are working inside Orca.\n---\n=== TASK ===\n- Implement #42 rate display\nDetails'),
    'Implement #42 rate display'
  )
  assert.equal(
    sanitizeSessionTitle('[Orca: your other chats active in the last 48 h, newest first]\nCheck CI'),
    'Check CI'
  )
  assert.equal(sanitizeSessionTitle('<SYSTEM_MESSAGE>hidden</SYSTEM_MESSAGE>\n<turn_aborted>\n---\nReal title'), 'Real title')
  const long = 'A'.repeat(90)
  const cut = sanitizeSessionTitle(long, 20)
  assert.equal(cut?.length, 20)
  assert.ok(cut?.endsWith('…'))
})

test('agy parser resolves title and preview from conversation_summaries.db and falls back to USER_INPUT', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-agy-title-'))
  try {
    const dbPath = path.join(tmp, 'conversation_summaries.db')
    const { DatabaseSync } = (await import('node:sqlite')) as {
      DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void }
    }
    const db = new DatabaseSync(dbPath)
    db.exec(
      "CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, preview TEXT, workspace_uris TEXT, parent_conversation_id TEXT, status TEXT);" +
        "INSERT INTO conversation_summaries VALUES ('conv_t', 'Fix sidebar width', 'ignored preview', '[\"file:///workspace/demo\"]', '', 'CASCADE_RUN_STATUS_IDLE');" +
        "INSERT INTO conversation_summaries VALUES ('conv_p', '', 'Preview fallback name', '[\"file:///workspace/demo\"]', '', 'CASCADE_RUN_STATUS_IDLE');"
    )
    db.close()

    const mkConv = (id: string, body: string) => {
      const logs = path.join(tmp, 'brain', id, '.system_generated', 'logs')
      fs.mkdirSync(logs, { recursive: true })
      const fp = path.join(logs, 'transcript.jsonl')
      fs.writeFileSync(fp, body)
      return fp
    }

    const fpTitle = mkConv('conv_t', JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-23T05:00:00Z', content: 'Raw user text' }) + '\n')
    const fpPrev = mkConv('conv_p', JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-23T05:00:00Z', content: 'Raw user text' }) + '\n')
    const fpFallback = mkConv('conv_f', JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-23T05:00:00Z', content: '<USER_REQUEST>\nFallback from prompt\n</USER_REQUEST>' }) + '\n')

    const pTitle = await parseAgyFile(fpTitle, statOf(fpTitle))
    const pPrev = await parseAgyFile(fpPrev, statOf(fpPrev))
    const pFallback = await parseAgyFile(fpFallback, statOf(fpFallback))
    assert.equal(pTitle.session.title, 'Fix sidebar width')
    assert.equal(pPrev.session.title, 'Preview fallback name')
    assert.equal(pFallback.session.title, 'Fallback from prompt')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('codex parser resolves titles from state sqlite, session_index.jsonl, and JSONL fallbacks in isolation', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-codex-title-'))
  try {
    const sessDir = path.join(tmp, 'sessions', '2026', '12', '24')
    fs.mkdirSync(sessDir, { recursive: true })

    const { DatabaseSync } = (await import('node:sqlite')) as {
      DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void }
    }
    const db = new DatabaseSync(path.join(tmp, 'state_5.sqlite'))
    db.exec(
      'CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT, first_user_message TEXT, agent_nickname TEXT, agent_role TEXT);' +
        "INSERT INTO threads VALUES ('c_db_name', 'Named Thread', 'Old title', 'Old msg', 'Turing', 'worker');" +
        "INSERT INTO threads VALUES ('c_db_title', '', 'SQLite Title', 'Old msg', '', 'default');" +
        "INSERT INTO threads VALUES ('c_nick_only', '', '', '', 'Newton', 'reviewer');"
    )
    db.close()

    fs.writeFileSync(
      path.join(tmp, 'session_index.jsonl'),
      [
        JSON.stringify({ id: 'c_idx', thread_name: 'Old Index Name' }),
        JSON.stringify({ id: 'c_idx', thread_name: 'Latest Index Name' }),
      ].join('\n') + '\n'
    )

    const writeRollout = (name: string, lines: Record<string, unknown>[]) => {
      const fp = path.join(sessDir, name)
      fs.writeFileSync(fp, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
      return fp
    }

    const fpDbName = writeRollout('r1.jsonl', [
      { timestamp: '2026-12-24T01:00:00Z', type: 'session_meta', payload: { id: 'c_db_name', cwd: '/w' } },
    ])
    const fpIdx = writeRollout('r2.jsonl', [
      { timestamp: '2026-12-24T01:00:00Z', type: 'session_meta', payload: { id: 'c_idx', cwd: '/w' } },
    ])
    const fpDbTitle = writeRollout('r3.jsonl', [
      { timestamp: '2026-12-24T01:00:00Z', type: 'session_meta', payload: { id: 'c_db_title', cwd: '/w' } },
    ])
    const fpNick = writeRollout('r4.jsonl', [
      { timestamp: '2026-12-24T01:00:00Z', type: 'session_meta', payload: { id: 'c_nick_only', cwd: '/w' } },
    ])
    const fpUpdated = writeRollout('r5.jsonl', [
      { timestamp: '2026-12-24T01:00:00Z', type: 'session_meta', payload: { id: 'c_upd', cwd: '/w' } },
      { timestamp: '2026-12-24T01:00:01Z', type: 'event_msg', payload: { type: 'user_message', message: 'Initial prompt' } },
      { timestamp: '2026-12-24T01:00:02Z', type: 'event_msg', payload: { type: 'thread_name_updated', thread_name: 'Renamed Thread' } },
    ])
    const fpRespUser = writeRollout('r6.jsonl', [
      { timestamp: '2026-12-24T01:00:00Z', type: 'session_meta', payload: { id: 'c_resp', cwd: '/w' } },
      {
        timestamp: '2026-12-24T01:00:01Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: '<environment_context>cwd=/w</environment_context>' },
            { type: 'input_text', text: 'Audit parser performance' },
          ],
        },
      },
    ])

    assert.equal((await parseCodexFile(fpDbName, statOf(fpDbName))).session.title, 'Turing · Named Thread')
    assert.equal((await parseCodexFile(fpIdx, statOf(fpIdx))).session.title, 'Latest Index Name')
    assert.equal((await parseCodexFile(fpDbTitle, statOf(fpDbTitle))).session.title, 'SQLite Title')
    assert.equal((await parseCodexFile(fpNick, statOf(fpNick))).session.title, 'Newton (reviewer)')
    assert.equal((await parseCodexFile(fpUpdated, statOf(fpUpdated))).session.title, 'Renamed Thread')
    assert.equal((await parseCodexFile(fpRespUser, statOf(fpRespUser))).session.title, 'Audit parser performance')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('pi parser prefers session_info name over user prompt and extracts Orca TASK block', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-pi-title-'))
  try {
    const fpNamed = path.join(tmp, 'pi-named.jsonl')
    fs.writeFileSync(
      fpNamed,
      [
        { type: 'session', version: 3, id: 'pi_1', cwd: '/w', timestamp: '2026-12-24T01:00:00Z' },
        { type: 'message', id: 'u1', timestamp: '2026-12-24T01:00:01Z', message: { role: 'user', content: 'First prompt fallback' } },
        { type: 'session_info', name: 'Explicit Pi Session Name' },
      ].map((o) => JSON.stringify(o)).join('\n') + '\n'
    )
    const fpTask = path.join(tmp, 'pi-task.jsonl')
    fs.writeFileSync(
      fpTask,
      [
        { type: 'session', version: 3, id: 'pi_2', cwd: '/w', timestamp: '2026-12-24T01:00:00Z' },
        {
          type: 'message',
          id: 'u1',
          timestamp: '2026-12-24T01:00:01Z',
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'You are working inside Orca.\n---\n=== TASK ===\n#1234 Investigate flaky test' }],
          },
        },
      ].map((o) => JSON.stringify(o)).join('\n') + '\n'
    )

    assert.equal((await parsePiFile(fpNamed, statOf(fpNamed))).session.title, 'Explicit Pi Session Name')
    assert.equal((await parsePiFile(fpTask, statOf(fpTask))).session.title, '#1234 Investigate flaky test')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('parsers extract turn timing (LLM/tool/in-turn wait), exclude inter-turn idle, and capture Pi reportedCostUsd', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-turns-'))
  try {
    // 1. Codex: 2 turns separated by 2 hours of idle; tool call lasts 5s inside turn 1
    const codexFile = path.join(tmp, 'codex-turns.jsonl')
    fs.writeFileSync(
      codexFile,
      [
        { timestamp: '2026-12-24T01:00:00.000Z', type: 'session_meta', payload: { id: 'ct1', cwd: '/w' } },
        { timestamp: '2026-12-24T01:00:00.000Z', type: 'event_msg', payload: { type: 'task_started' } },
        { timestamp: '2026-12-24T01:00:04.000Z', type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'call_1', name: 'exec', input: 'ls' } },
        { timestamp: '2026-12-24T01:00:09.000Z', type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call_1', output: 'ok' } },
        { timestamp: '2026-12-24T01:00:12.000Z', type: 'event_msg', payload: { type: 'task_complete' } },
        // 2 hours idle gap
        { timestamp: '2026-12-24T03:00:00.000Z', type: 'event_msg', payload: { type: 'task_started' } },
        { timestamp: '2026-12-24T03:00:06.000Z', type: 'event_msg', payload: { type: 'task_complete' } },
      ].map((o) => JSON.stringify(o)).join('\n') + '\n'
    )
    const cParsed = await parseCodexFile(codexFile, statOf(codexFile))
    assert.equal(cParsed.turns?.length, 2)
    assert.equal(cParsed.turns?.[0].llmMs, 7000)
    assert.equal(cParsed.turns?.[0].toolMs, 5000)
    assert.equal(cParsed.turns?.[0].inTurnWaitMs, 0)
    assert.equal(cParsed.turns?.[1].llmMs, 6000)

    // 2. Pi: user -> assistant(3s) -> toolResult(4s) -> assistant(2s stop, reported cost)
    const piFile = path.join(tmp, 'pi-turns.jsonl')
    fs.writeFileSync(
      piFile,
      [
        { type: 'session', id: 'pt1', cwd: '/w', timestamp: '2026-12-24T01:00:00.000Z' },
        { type: 'message', timestamp: '2026-12-24T01:00:00.000Z', message: { role: 'user', content: 'hi' } },
        { type: 'message', id: 'a1', timestamp: '2026-12-24T01:00:03.000Z', message: { role: 'assistant', model: 'deepseek-v4.1-flash', stopReason: 'toolUse', durationMs: 3000, usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0.0123 } } } },
        { type: 'message', timestamp: '2026-12-24T01:00:07.000Z', message: { role: 'toolResult', content: 'done', durationMs: 4000, timestamp: 1798074007000 } },
        { type: 'message', id: 'a2', timestamp: '2026-12-24T01:00:09.000Z', message: { role: 'assistant', model: 'deepseek-v4.1-flash', stopReason: 'stop', durationMs: 2000, usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0.0045 } } } },
      ].map((o) => JSON.stringify(o)).join('\n') + '\n'
    )
    const pParsed = await parsePiFile(piFile, statOf(piFile))
    assert.equal(pParsed.turns?.length, 1)
    assert.equal(pParsed.turns?.[0].llmMs, 5000)
    assert.equal(pParsed.turns?.[0].toolMs, 4000)
    assert.equal(pParsed.requests[0].reportedCostUsd, 0.0123)

    // 3. Agy: USER_INPUT -> PLANNER_RESPONSE(ask_question) -> 30s wait -> GENERIC -> PLANNER_RESPONSE(stop)
    const agyFile = path.join(tmp, 'brain', 'at1', '.system_generated', 'logs', 'transcript.jsonl')
    fs.mkdirSync(path.dirname(agyFile), { recursive: true })
    fs.writeFileSync(
      agyFile,
      [
        { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-24T01:00:00Z', content: 'go' },
        { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-24T01:00:05Z', model: 'gemini-4-neon', input_tokens: 100, cache_read_tokens: 0, output_tokens: 50, tool_calls: [{ name: 'ask_question' }] },
        { step_index: 2, type: 'GENERIC', created_at: '2026-12-24T01:00:35Z', content: 'answer' },
        { step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-12-24T01:00:40Z', model: 'gemini-4-neon', input_tokens: 100, cache_read_tokens: 0, output_tokens: 50 },
        // 3 hour idle gap before next turn
        { step_index: 4, type: 'USER_INPUT', created_at: '2026-12-24T04:00:00Z', content: 'next' },
        { step_index: 5, type: 'PLANNER_RESPONSE', created_at: '2026-12-24T04:00:04Z', model: 'gemini-4-neon', input_tokens: 100, cache_read_tokens: 0, output_tokens: 50, tool_calls: [{ name: 'run_command' }] },
        { step_index: 6, type: 'GENERIC', created_at: '2026-12-24T04:00:14Z', content: 'ok' },
        { step_index: 7, type: 'PLANNER_RESPONSE', created_at: '2026-12-24T04:00:18Z', model: 'gemini-4-neon', input_tokens: 100, cache_read_tokens: 0, output_tokens: 50 },
      ].map((o) => JSON.stringify(o)).join('\n') + '\n'
    )
    const aParsed = await parseAgyFile(agyFile, statOf(agyFile))
    assert.equal(aParsed.turns?.length, 2)
    assert.equal(aParsed.turns?.[0].llmMs, 5000)
    assert.equal(aParsed.turns?.[0].inTurnWaitMs, 35000)
    assert.equal(aParsed.turns?.[1].llmMs, 14000)
    assert.equal(aParsed.turns?.[1].toolMs, 4000)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
