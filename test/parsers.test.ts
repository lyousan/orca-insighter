import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { PARSER_SCHEMA_VERSION } from '../src/domain/model'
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
    assert.equal(aParsed.turns?.[0].llmMs, 10000)
    assert.equal(aParsed.turns?.[0].inTurnWaitMs, 0)
    assert.equal(aParsed.turns?.[0].humanGateMs, 30000)
    assert.deepEqual(aParsed.turns?.[0].humanGateIntervals, [
      {
        startMs: Date.parse('2026-12-24T01:00:05Z'),
        endMs: Date.parse('2026-12-24T01:00:35Z'),
      },
    ])
    assert.equal(aParsed.turns?.[1].llmMs, 14000)
    assert.equal(aParsed.turns?.[1].toolMs, 4000)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('parsers extract lightweight session signals (tool errors, streak, aborts, compactions, agentRole)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-signals-'))
  try {
    const codexFile = path.join(tmp, 'codex-sig.jsonl')
    fs.writeFileSync(
      codexFile,
      [
        { timestamp: '2026-12-24T01:00:00Z', type: 'session_meta', payload: { id: 'cs1', cwd: '/w', agent_role: 'implementer' } },
        { timestamp: '2026-12-24T01:00:01Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'Exit code: 1 boom' } },
        { timestamp: '2026-12-24T01:00:02Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c2', output: '{"is_error":true}' } },
        { timestamp: '2026-12-24T01:00:03Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c3', output: 'ok' } },
        { timestamp: '2026-12-24T01:00:04Z', type: 'event_msg', payload: { type: 'context_compacted' } },
        { timestamp: '2026-12-24T01:00:05Z', type: 'event_msg', payload: { type: 'turn_aborted' } },
      ].map((o) => JSON.stringify(o)).join('\n') + '\n'
    )
    const cParsed = await parseCodexFile(codexFile, statOf(codexFile))
    assert.equal(cParsed.session.agentRole, 'implementer')
    assert.equal(cParsed.session.signals?.toolErrorCount, 2)
    assert.equal(cParsed.session.signals?.consecutiveToolErrorMax, 2)
    assert.equal(cParsed.session.signals?.compactionCount, 1)
    assert.equal(cParsed.session.signals?.abortedCount, 1)

    const piFile = path.join(tmp, 'pi-sig.jsonl')
    fs.writeFileSync(
      piFile,
      [
        { type: 'session', id: 'ps1', cwd: '/w', timestamp: '2026-12-24T01:00:00Z' },
        { type: 'message', timestamp: '2026-12-24T01:00:01Z', message: { role: 'toolResult', isError: true, content: 'fail' } },
        { type: 'message', timestamp: '2026-12-24T01:00:02Z', message: { role: 'toolResult', isError: true, content: 'fail2' } },
        { type: 'message', timestamp: '2026-12-24T01:00:03Z', message: { role: 'toolResult', isError: true, content: 'fail3' } },
        { type: 'compaction', timestamp: '2026-12-24T01:00:04Z' },
        { type: 'message', id: 'a1', timestamp: '2026-12-24T01:00:05Z', message: { role: 'assistant', model: 'gpt-5', stopReason: 'error', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } } },
      ].map((o) => JSON.stringify(o)).join('\n') + '\n'
    )
    const pParsed = await parsePiFile(piFile, statOf(piFile))
    assert.equal(pParsed.session.signals?.toolErrorCount, 3)
    assert.equal(pParsed.session.signals?.consecutiveToolErrorMax, 3)
    assert.equal(pParsed.session.signals?.compactionCount, 1)
    assert.equal(pParsed.session.signals?.abortedCount, 1)

    const agyFile = path.join(tmp, 'brain', 'as1', '.system_generated', 'logs', 'transcript.jsonl')
    fs.mkdirSync(path.dirname(agyFile), { recursive: true })
    fs.writeFileSync(
      agyFile,
      [
        { step_index: 0, type: 'GENERIC', created_at: '2026-12-24T01:00:01Z', exit_code: 2, status: 'ERROR' },
        { step_index: 1, type: 'GENERIC', created_at: '2026-12-24T01:00:02Z', error: 'timeout' },
        { step_index: 2, type: 'GENERIC', created_at: '2026-12-24T01:00:03Z', status: 'ABORTED' },
      ].map((o) => JSON.stringify(o)).join('\n') + '\n'
    )
    const aParsed = await parseAgyFile(agyFile, statOf(agyFile))
    assert.equal(aParsed.session.signals?.toolErrorCount, 3)
    assert.equal(aParsed.session.signals?.consecutiveToolErrorMax, 3)
    assert.equal(aParsed.session.signals?.abortedCount, 1)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('pi parser normalizes full-path parentSession values to bare UUID and preserves raw IDs', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-pi-parent-'))
  try {
    const pathChild = path.join(tmp, 'pi-path-child.jsonl')
    fs.writeFileSync(
      pathChild,
      JSON.stringify({
        type: 'session',
        id: '01a13022-f64c-7791-8384-64355dcfce4e',
        parentSession:
          '/Users/demo/.pi/agent/sessions/--repo--/2026-10-12T12-41-23-555Z_01a13021-cb63-74c5-8870-f1346baab220.jsonl',
        cwd: '/workspace/demo',
        timestamp: '2026-12-24T01:00:00Z',
      }) + '\n'
    )
    const parsedPath = await parsePiFile(pathChild, statOf(pathChild))
    assert.equal(parsedPath.session.parentSessionId, '01a13021-cb63-74c5-8870-f1346baab220')

    const rawChild = path.join(tmp, 'pi-raw-child.jsonl')
    fs.writeFileSync(
      rawChild,
      JSON.stringify({
        type: 'session',
        id: 'child_raw',
        parentSession: 'parent_raw_id',
        cwd: '/workspace/demo',
        timestamp: '2026-12-24T01:00:00Z',
      }) + '\n'
    )
    const parsedRaw = await parsePiFile(rawChild, statOf(rawChild))
    assert.equal(parsedRaw.session.parentSessionId, 'parent_raw_id')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('agy parser prefers non-chat-scratch workspace URI, extracts subagent system assignment, and refreshes unchanged transcripts on DB update', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-agy-sub-'))
  try {
    const agyRoot = path.join(tmp, 'agy-sessions')
    const hashDir = path.join(agyRoot, 'hashsub1')
    const rootId = '11111111-1111-4111-8111-111111111111'
    const subId = '22222222-2222-4222-8222-222222222222'
    const dbParentId = '33333333-3333-4333-8333-333333333333'
    const subLogs = path.join(hashDir, 'brain', subId, '.system_generated', 'logs')
    const rootLogs = path.join(hashDir, 'brain', rootId, '.system_generated', 'logs')
    fs.mkdirSync(subLogs, { recursive: true })
    fs.mkdirSync(rootLogs, { recursive: true })

    const dbPath = path.join(hashDir, 'conversation_summaries.db')
    const { DatabaseSync } = (await import('node:sqlite')) as {
      DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void }
    }
    const db = new DatabaseSync(dbPath)
    db.exec(
      'CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, preview TEXT, workspace_uris TEXT, parent_conversation_id TEXT, status TEXT);' +
        `INSERT INTO conversation_summaries VALUES ('${rootId}', 'Root Task', '', '["file:///Users/demo/Library/Application%20Support/orca/chat-scratch/hashsub1","file:///Users/demo/workspace/real-repo"]', '', 'CASCADE_RUN_STATUS_IDLE');`
    )
    db.close()

    const subTranscript = path.join(subLogs, 'transcript.jsonl')
    fs.writeFileSync(
      subTranscript,
      [
        {
          step_index: 0,
          type: 'SYSTEM_MESSAGE',
          created_at: '2026-12-24T01:00:00Z',
          content:
            `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-24T01:00:00Z sender=${rootId} priority=MESSAGE_PRIORITY_HIGH content=Audit subagent linking in join.ts\n</SYSTEM_MESSAGE>`,
        },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-24T01:00:05Z',
          model: 'gemini-test',
          input_tokens: 100,
          cache_read_tokens: 0,
          output_tokens: 50,
        },
      ].map((o) => JSON.stringify(o)).join('\n') + '\n'
    )

    const rootTranscript = path.join(rootLogs, 'transcript.jsonl')
    fs.writeFileSync(
      rootTranscript,
      [
        {
          step_index: 0,
          type: 'USER_INPUT',
          created_at: '2026-12-24T00:59:00Z',
          content: 'Inspect repo architecture',
        },
        {
          step_index: 1,
          type: 'SYSTEM_MESSAGE',
          created_at: '2026-12-24T01:01:00Z',
          content:
            `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-24T01:01:00Z sender=${subId} priority=MESSAGE_PRIORITY_HIGH content=Done auditing.\n</SYSTEM_MESSAGE>`,
        },
      ].map((o) => JSON.stringify(o)).join('\n') + '\n'
    )

    const subParsed = await parseAgyFile(subTranscript, statOf(subTranscript))
    assert.equal(subParsed.session.parentSessionId, rootId)
    assert.equal(subParsed.session.title, 'Audit subagent linking in join.ts')

    const rootParsed = await parseAgyFile(rootTranscript, statOf(rootTranscript))
    assert.equal(rootParsed.session.cwd, '/Users/demo/workspace/real-repo')
    assert.equal(rootParsed.session.parentSessionId, null)

    // Store refresh must pick up later DB parent_conversation_id updates even when transcript.jsonl is untouched
    const store = new IndexStore({
      codexDir: path.join(tmp, 'missing-codex'),
      piDir: path.join(tmp, 'missing-pi'),
      agyOrcaDir: agyRoot,
      agyGeminiDir: path.join(tmp, 'missing-gem'),
    })
    await store.refresh(14)
    const db2 = new DatabaseSync(dbPath)
    db2.exec(
      `INSERT INTO conversation_summaries VALUES ('${subId}', 'DB Sub Title', '', '["file:///Users/demo/workspace/real-repo"]', '${dbParentId}', 'CASCADE_RUN_STATUS_IDLE');`
    )
    db2.close()
    const subStat = fs.statSync(subTranscript)
    // Ensure DB mtime differs reliably if filesystem tick is coarse
    const dbStat = fs.statSync(dbPath)
    if (dbStat.mtimeMs === 0) assert.fail('unexpected db mtime')
    const secondRes = await store.refresh(14)
    assert.ok(secondRes.appendedFiles + secondRes.reparsedFiles >= 1, 'Expected Agy DB update to trigger re-enrichment')
    const updatedSub = store.findFileBySession(subId, 'agy')
    assert.ok(updatedSub)
    assert.equal(updatedSub!.session.parentSessionId, dbParentId)
    assert.equal(updatedSub!.session.title, 'DB Sub Title')
    assert.equal(updatedSub!.size, subStat.size)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('agy parser extracts swarm worker role/clean title and parent invoke_subagent role mapping', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-agy-roles-'))
  try {
    const parentId = 'aaaa1111-1111-4111-8111-111111111111'
    const childA = 'bbbb2222-2222-4222-8222-222222222222'
    const childB = 'cccc3333-3333-4333-8333-333333333333'
    const swarmChild = 'dddd4444-4444-4444-8444-444444444444'

    const parentPath = path.join(tmp, 'brain', parentId, '.system_generated', 'logs', 'transcript.jsonl')
    fs.mkdirSync(path.dirname(parentPath), { recursive: true })
    fs.writeFileSync(
      parentPath,
      [
        { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-25T01:00:00Z', content: 'Audit repo' },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-25T01:00:05Z',
          model: 'gemini-test',
          input_tokens: 100,
          cache_read_tokens: 0,
          output_tokens: 40,
          tool_calls: [
            { name: 'invoke_subagent', args: { Role: '"Flow UI Auditor"', TypeName: '"research"' } },
            { name: 'invoke_subagent', args: { Role: '"Join Auditor"', TypeName: '"research"' } },
          ],
        },
        {
          step_index: 2,
          type: 'GENERIC',
          created_at: '2026-12-25T01:00:06Z',
          content: `Created the following subagent:\n{\n  "conversationId": "${childA}"\n}`,
        },
        {
          step_index: 3,
          type: 'GENERIC',
          created_at: '2026-12-25T01:00:06Z',
          content: `Created the following subagent:\n{\n  "conversationId": "${childB}"\n}`,
        },
      ].map((o) => JSON.stringify(o)).join('\n') + '\n'
    )
    const pParsed = await parseAgyFile(parentPath, statOf(parentPath))
    assert.equal(pParsed.session.agentRole, 'coordinator')
    assert.deepEqual(pParsed.session.subagentRoles, {
      [childA]: 'Flow UI Auditor',
      [childB]: 'Join Auditor',
    })

    const swarmPath = path.join(tmp, 'brain', swarmChild, '.system_generated', 'logs', 'transcript.jsonl')
    fs.mkdirSync(path.dirname(swarmPath), { recursive: true })
    fs.writeFileSync(
      swarmPath,
      [
        {
          step_index: 0,
          type: 'SYSTEM_MESSAGE',
          created_at: '2026-12-25T01:00:01Z',
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-25T01:00:01Z sender=${parentId} priority=MESSAGE_PRIORITY_HIGH content=You have just started. Your assignment (recorded on the board as #1 for @repo-state):\n\n@repo-state Inspect repository status and version.\n</SYSTEM_MESSAGE>`,
        },
      ].map((o) => JSON.stringify(o)).join('\n') + '\n'
    )
    const sParsed = await parseAgyFile(swarmPath, statOf(swarmPath))
    assert.equal(sParsed.session.parentSessionId, parentId)
    assert.equal(sParsed.session.agentRole, 'repo-state')
    assert.equal(sParsed.session.title, 'Inspect repository status and version.')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('agy parser finalizes turns on swarm_wait and lone schedule park so asleep idle gaps never inflate toolMs', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-agy-park-'))
  try {
    const convId = '77777777-7777-4777-8777-777777777777'
    const trPath = path.join(tmp, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl')
    fs.mkdirSync(path.dirname(trPath), { recursive: true })
    fs.writeFileSync(
      trPath,
      [
        // Turn 1: starts at 08:00:00, posts result + parks with swarm_wait at 08:00:10 -> GENERIC at 08:00:15
        {
          step_index: 0,
          type: 'SYSTEM_MESSAGE',
          created_at: '2026-12-25T08:00:00Z',
          content: '<SYSTEM_MESSAGE>\nInitial task\n</SYSTEM_MESSAGE>',
        },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-25T08:00:10Z',
          model: 'claude-sonnet-4-5',
          input_tokens: 1000,
          output_tokens: 200,
          tool_calls: [
            { name: 'post_message', args: { text: '@verifier [done]' } },
            { name: 'swarm_wait', args: { since: 1 } },
          ],
        },
        {
          step_index: 2,
          type: 'GENERIC',
          created_at: '2026-12-25T08:00:15Z',
          content: 'Waiting for a message that calls on you by name, or on @all posted after #1.',
        },
        // --- 25 MINUTES COMPLETELY ASLEEP (08:00:15 -> 08:25:15) ---
        // Turn 2: woken at 08:25:15, runs a lone schedule park at 08:25:25 -> GENERIC at 08:25:30
        {
          step_index: 3,
          type: 'SYSTEM_MESSAGE',
          created_at: '2026-12-25T08:25:15Z',
          content: '<SYSTEM_MESSAGE>\n[swarm] new board message #2\n</SYSTEM_MESSAGE>',
        },
        {
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-25T08:25:25Z',
          model: 'claude-sonnet-4-5',
          input_tokens: 1200,
          output_tokens: 100,
          tool_calls: [{ name: 'schedule', args: { DurationSeconds: 900, Prompt: 'check' } }],
        },
        {
          step_index: 5,
          type: 'GENERIC',
          created_at: '2026-12-25T08:25:30Z',
          content: 'Tool is running as a background task',
        },
        // --- 15 MINUTES COMPLETELY ASLEEP (08:25:30 -> 08:40:30) ---
        // Turn 3: woken at 08:40:30, replies and finishes at 08:40:40
        {
          step_index: 6,
          type: 'SYSTEM_MESSAGE',
          created_at: '2026-12-25T08:40:30Z',
          content: '<SYSTEM_MESSAGE>\n[timer] check\n</SYSTEM_MESSAGE>',
        },
        {
          step_index: 7,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-25T08:40:40Z',
          model: 'claude-sonnet-4-5',
          input_tokens: 1300,
          output_tokens: 150,
          tool_calls: [],
        },
      ]
        .map((o) => JSON.stringify(o))
        .join('\n') + '\n'
    )

    const parsed = await parseAgyFile(trPath, statOf(trPath))
    assert.equal(parsed.turns?.length, 3, 'Expected 3 distinct turns separated by idle sleeps')

    const [t1, t2, t3] = parsed.turns!
    assert.equal(t1.endedAt - t1.startedAt, 15_000, 'Turn 1 ends cleanly at swarm_wait GENERIC (15s)')
    assert.equal(t1.toolMs, 0, 'swarm_wait sleep must NOT be counted as toolMs')
    assert.equal(t1.inTurnWaitMs, 0)

    assert.equal(t2.startedAt - t1.endedAt, 25 * 60_000, '25m sleep stays strictly outside turns')
    assert.equal(t2.endedAt - t2.startedAt, 15_000, 'Turn 2 ends cleanly at lone schedule GENERIC (15s)')
    assert.equal(t2.toolMs, 0, 'lone schedule sleep must NOT be counted as toolMs')

    assert.equal(t3.startedAt - t2.endedAt, 15 * 60_000, '15m timer sleep stays strictly outside turns')
    assert.equal(t3.endedAt - t3.startedAt, 10_000)
    assert.equal(t3.toolMs, 0)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('parsers extract Skill & MCP invocations, error attribution, live hints, and swarm flowEvents across Agy, Codex, and Pi', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-invocations-'))
  try {
    // 1. Agy: mcp_agy-fast_*, call_mcp_tool, read_resource, SKILL.md, post_message @mention + [done], swarm.add, send_message, swarm_wait (parked)
    const agyDir = path.join(tmp, 'agy-sessions', 'hash1', 'brain', 'agy_swarm_1', '.system_generated', 'logs')
    fs.mkdirSync(agyDir, { recursive: true })
    const agyPath = path.join(agyDir, 'transcript.jsonl')
    fs.writeFileSync(
      agyPath,
      [
        {
          step_index: 0,
          type: 'SYSTEM_MESSAGE',
          created_at: '2026-12-25T10:00:00Z',
          content: '<skill><name>code-review</name></skill>\nYou are server-core.',
        },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-25T10:00:05Z',
          model: 'claude-sonnet-4-5',
          input_tokens: 1000,
          output_tokens: 200,
          tool_calls: [
            { name: 'read_file', args: { Path: '/Users/demo/.agents/skills/tdd/SKILL.md' } },
            { name: 'mcp_agy-fast_fast_batch_search', args: { queries: ['foo'] } },
            { name: 'call_mcp_tool', args: { ServerName: 'linear', ToolName: 'list_issues' } },
            { name: 'read_resource', args: { ServerName: 'docs', Uri: 'doc://1' } },
            { name: 'swarm', args: { action: 'add', name: 'helper-1', brief: 'Inspect logs' } },
            { name: 'send_message', args: { Recipient: 'sess_peer_9', Message: 'Check schema' } },
          ],
        },
        {
          step_index: 2,
          type: 'GENERIC',
          created_at: '2026-12-25T10:00:07Z',
          content: 'file ok',
        },
        {
          step_index: 3,
          type: 'GENERIC',
          created_at: '2026-12-25T10:00:08Z',
          content: 'ok',
        },
        {
          step_index: 4,
          type: 'GENERIC',
          created_at: '2026-12-25T10:00:09Z',
          content: 'Error: MCP tool timed out',
          is_error: true,
        },
        {
          step_index: 5,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-25T10:00:15Z',
          model: 'claude-sonnet-4-5',
          input_tokens: 1200,
          output_tokens: 150,
          tool_calls: [
            { name: 'post_message', args: { text: '@verifier [done] Backend ready and tests green' } },
            { name: 'swarm_wait', args: { since: 12 } },
          ],
        },
        {
          step_index: 6,
          type: 'GENERIC',
          created_at: '2026-12-25T10:00:16Z',
          content: 'Waiting for a message that calls on you by name',
        },
      ]
        .map((o) => JSON.stringify(o))
        .join('\n') + '\n'
    )

    const agyParsed = await parseAgyFile(agyPath, statOf(agyPath))
    assert.equal(agyParsed.schemaVersion, PARSER_SCHEMA_VERSION)
    assert.equal(agyParsed.session.isParked, true)
    assert.equal(agyParsed.session.hasOpenTurn, false)
    assert.equal(agyParsed.session.lastToolName, 'post_message')

    const agySkillNames = (agyParsed.skillCalls ?? []).map((s) => s.name).sort()
    assert.deepEqual(agySkillNames, ['code-review', 'tdd'])

    const agyMcpMap = new Map((agyParsed.mcpCalls ?? []).map((m) => [`${m.server}/${m.tool}`, m]))
    assert.equal(agyMcpMap.get('agy-fast/fast_batch_search')?.calls, 1)
    assert.equal(agyMcpMap.get('linear/list_issues')?.calls, 1)
    assert.equal(agyMcpMap.get('linear/list_issues')?.errors, 1)
    assert.equal(agyMcpMap.get('docs/read_resource')?.calls, 1)

    const flows = agyParsed.flowEvents ?? []
    assert.ok(flows.some((e) => e.kind === 'spawn' && e.targetName === 'helper-1'))
    assert.ok(flows.some((e) => e.kind === 'message' && e.targetSessionId === 'sess_peer_9'))
    const doneHandoff = flows.find((e) => e.kind === 'handoff' && e.targetName === 'verifier')
    assert.ok(doneHandoff, 'expected @verifier handoff event')
    assert.equal(doneHandoff!.isDone, true)
    assert.ok(doneHandoff!.summary.includes('Backend ready'))

    // 2. Codex: mcp__github__list_prs (with error output), SKILL.md read, and open turn
    const codexPath = path.join(tmp, 'codex-inv.jsonl')
    fs.writeFileSync(
      codexPath,
      [
        { timestamp: '2026-12-25T10:00:00.000Z', type: 'session_meta', payload: { id: 'codex_inv_1', cwd: '/w' } },
        { timestamp: '2026-12-25T10:00:01.000Z', type: 'event_msg', payload: { type: 'task_started' } },
        {
          timestamp: '2026-12-25T10:00:02.000Z',
          type: 'response_item',
          payload: {
            type: 'function_call',
            call_id: 'c_skill',
            name: 'read_file',
            arguments: JSON.stringify({ path: '/repo/.agents/skills/diagnosing-bugs/SKILL.md' }),
          },
        },
        {
          timestamp: '2026-12-25T10:00:03.000Z',
          type: 'response_item',
          payload: {
            type: 'function_call',
            call_id: 'c_mcp_1',
            name: 'mcp__github__list_prs',
            arguments: JSON.stringify({ repo: 'orca' }),
          },
        },
        {
          timestamp: '2026-12-25T10:00:04.000Z',
          type: 'response_item',
          payload: {
            type: 'function_call_output',
            call_id: 'c_mcp_1',
            output: 'Error: 403 rate limit exceeded',
          },
        },
      ]
        .map((o) => JSON.stringify(o))
        .join('\n') + '\n'
    )
    const codexParsed = await parseCodexFile(codexPath, statOf(codexPath))
    assert.equal(codexParsed.schemaVersion, PARSER_SCHEMA_VERSION)
    assert.equal(codexParsed.session.hasOpenTurn, true)
    assert.equal(codexParsed.session.lastToolName, 'mcp__github__list_prs')
    assert.equal(codexParsed.skillCalls?.[0]?.name, 'diagnosing-bugs')
    assert.equal(codexParsed.mcpCalls?.[0]?.server, 'github')
    assert.equal(codexParsed.mcpCalls?.[0]?.tool, 'list_prs')
    assert.equal(codexParsed.mcpCalls?.[0]?.errors, 1)

    // 3. Pi: mcp__linear__get_issue (error toolResult) & SKILL.md read
    const piPath = path.join(tmp, 'pi-inv.jsonl')
    fs.writeFileSync(
      piPath,
      [
        { type: 'session', id: 'pi_inv_1', cwd: '/w', timestamp: '2026-12-25T10:00:00.000Z' },
        { type: 'message', timestamp: '2026-12-25T10:00:01.000Z', message: { role: 'user', content: 'run' } },
        {
          type: 'message',
          id: 'p_a1',
          timestamp: '2026-12-25T10:00:03.000Z',
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            stopReason: 'toolUse',
            content: [
              { type: 'toolCall', id: 'tc_skill', name: 'read', arguments: { path: '/home/.agents/skills/pr/SKILL.md' } },
              { type: 'toolCall', id: 'tc_mcp', name: 'mcp__linear__get_issue', arguments: { id: 'ORC-1' } },
            ],
            usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
          },
        },
        {
          type: 'message',
          timestamp: '2026-12-25T10:00:05.000Z',
          message: { role: 'toolResult', toolCallId: 'tc_mcp', isError: true, content: 'not found' },
        },
      ]
        .map((o) => JSON.stringify(o))
        .join('\n') + '\n'
    )
    const piParsed = await parsePiFile(piPath, statOf(piPath))
    assert.equal(piParsed.schemaVersion, PARSER_SCHEMA_VERSION)
    assert.equal(piParsed.session.lastToolName, 'mcp__linear__get_issue')
    assert.equal(piParsed.skillCalls?.[0]?.name, 'pr')
    assert.equal(piParsed.mcpCalls?.[0]?.server, 'linear')
    assert.equal(piParsed.mcpCalls?.[0]?.tool, 'get_issue')
    assert.equal(piParsed.mcpCalls?.[0]?.errors, 1)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('codex parser uses last_token_usage on forked/continuation first token_count instead of inherited total_token_usage', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-codex-fork-'))
  try {
    // Case 1: Forked session inherits ~293.4M cumulative total from parent on first turn
    const forkedPath = path.join(tmp, 'rollout-forked.jsonl')
    fs.writeFileSync(
      forkedPath,
      [
        {
          timestamp: '2026-12-28T04:38:23.506Z',
          type: 'session_meta',
          payload: {
            id: '01a2baf1-4404-73e0-9770-35d4eb24d17a',
            forked_from_id: '01a2b149-6d39-7aa3-8876-8e5ec7f9de26',
            forked_from_ordinal_exclusive: 18070,
            cwd: '/workspace/agent-kit',
          },
        },
        {
          timestamp: '2026-12-28T04:38:24.000Z',
          type: 'turn_context',
          payload: { model: 'gpt-6.3-astra', cwd: '/workspace/agent-kit' },
        },
        {
          timestamp: '2026-12-28T04:38:37.515Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 292_660_831,
                cached_input_tokens: 287_124_483,
                cache_write_input_tokens: 0,
                output_tokens: 903_834,
                reasoning_output_tokens: 98_268,
                total_tokens: 293_564_665,
              },
              last_token_usage: {
                input_tokens: 144_419,
                cached_input_tokens: 3_712,
                cache_write_input_tokens: 0,
                output_tokens: 65,
                reasoning_output_tokens: 0,
                total_tokens: 144_484,
              },
              model_context_window: 875_900,
            },
          },
        },
        // Exact duplicate consecutive event must still be deduplicated
        {
          timestamp: '2026-12-28T04:38:38.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 292_660_831,
                cached_input_tokens: 287_124_483,
                cache_write_input_tokens: 0,
                output_tokens: 903_834,
                reasoning_output_tokens: 98_268,
                total_tokens: 293_564_665,
              },
              last_token_usage: {
                input_tokens: 144_419,
                cached_input_tokens: 3_712,
                cache_write_input_tokens: 0,
                output_tokens: 65,
                reasoning_output_tokens: 0,
                total_tokens: 144_484,
              },
              model_context_window: 875_900,
            },
          },
        },
        // Second turn increments total_token_usage from the inherited baseline
        {
          timestamp: '2026-12-28T04:38:45.177Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 292_805_382,
                cached_input_tokens: 287_268_899,
                cache_write_input_tokens: 0,
                output_tokens: 904_061,
                reasoning_output_tokens: 98_284,
                total_tokens: 293_709_443,
              },
              last_token_usage: {
                input_tokens: 144_551,
                cached_input_tokens: 144_416,
                cache_write_input_tokens: 0,
                output_tokens: 227,
                reasoning_output_tokens: 16,
                total_tokens: 144_778,
              },
              model_context_window: 875_900,
            },
          },
        },
      ]
        .map((o) => JSON.stringify(o))
        .join('\n') + '\n'
    )

    const parsed = await parseCodexFile(forkedPath, statOf(forkedPath))
    assert.equal(parsed.requests.length, 2)
    assert.equal(parsed.requests[0].inputTokens, 144_419 - 3_712)
    assert.equal(parsed.requests[0].cacheReadTokens, 3_712)
    assert.equal(parsed.requests[0].outputTokens, 65)
    assert.equal(parsed.requests[0].reasoningTokens, 0)
    assert.equal(parsed.requests[1].inputTokens, 144_551 - 144_416)
    assert.equal(parsed.requests[1].cacheReadTokens, 144_416)
    assert.equal(parsed.requests[1].outputTokens, 227)
    assert.equal(parsed.requests[1].reasoningTokens, 16)

    // Case 2: Forked session emits a zero-delta baseline sync event first, then a real turn (with incremental append)
    const zeroInitPath = path.join(tmp, 'rollout-forked-zero-init.jsonl')
    const zeroInitLines = [
      {
        timestamp: '2026-12-17T15:08:47.000Z',
        type: 'session_meta',
        payload: { id: 'fork_zero_1', forked_from_id: 'parent_zero_1', cwd: '/workspace/demo' },
      },
      {
        timestamp: '2026-12-17T15:08:48.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 16_581_154,
              cached_input_tokens: 12_456_548,
              cache_write_input_tokens: 0,
              output_tokens: 94_227,
              reasoning_output_tokens: 5_683,
              total_tokens: 16_675_381,
            },
            last_token_usage: {
              input_tokens: 0,
              cached_input_tokens: 0,
              cache_write_input_tokens: 0,
              output_tokens: 0,
              reasoning_output_tokens: 0,
              total_tokens: 11_569,
            },
          },
        },
      },
      {
        timestamp: '2026-12-17T15:09:10.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 16_606_348,
              cached_input_tokens: 12_479_460,
              cache_write_input_tokens: 0,
              output_tokens: 94_614,
              reasoning_output_tokens: 5_683,
              total_tokens: 16_700_962,
            },
            last_token_usage: {
              input_tokens: 25_194,
              cached_input_tokens: 22_912,
              cache_write_input_tokens: 0,
              output_tokens: 387,
              reasoning_output_tokens: 0,
              total_tokens: 25_581,
            },
          },
        },
      },
    ].map((o) => JSON.stringify(o))

    fs.writeFileSync(zeroInitPath, zeroInitLines.slice(0, 2).join('\n') + '\n')
    const afterInit = await parseCodexFile(zeroInitPath, statOf(zeroInitPath))
    assert.equal(afterInit.requests.length, 0)

    fs.writeFileSync(zeroInitPath, zeroInitLines.join('\n') + '\n')
    const afterTurn = await parseCodexFile(zeroInitPath, statOf(zeroInitPath), afterInit)
    assert.equal(afterTurn.requests.length, 1)
    assert.equal(afterTurn.requests[0].inputTokens, 25_194 - 22_912)
    assert.equal(afterTurn.requests[0].cacheReadTokens, 22_912)
    assert.equal(afterTurn.requests[0].outputTokens, 387)
    assert.equal(afterTurn.requests[0].reasoningTokens, 0)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('parsers align Agy pendingMcpQueue slots, parse stringified skill calls, and skip uppercase SKILL catalogs', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-inv-fix-'))
  try {
    // 1. Agy mixed [run_command (error), mcp_dbx_query (ok)] then [run_command (ok), mcp_dbx_query (error)]
    const agyFp = path.join(tmp, 'agy-mixed.jsonl')
    fs.writeFileSync(
      agyFp,
      [
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-25T10:00:01Z',
          input_tokens: 100,
          output_tokens: 20,
          tool_calls: [
            { name: 'run_command', args: { CommandLine: 'false' } },
            { name: 'mcp_dbx_query', args: { sql: 'select 1' } },
          ],
        },
        { step_index: 2, type: 'GENERIC', created_at: '2026-12-25T10:00:02Z', exit_code: 1, content: 'Error: shell failed' },
        { step_index: 3, type: 'GENERIC', created_at: '2026-12-25T10:00:03Z', exit_code: 0, content: 'ok row' },
        {
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-25T10:00:04Z',
          input_tokens: 100,
          output_tokens: 20,
          tool_calls: [
            { name: 'run_command', args: { CommandLine: 'true' } },
            { name: 'mcp_dbx_query', args: { sql: 'bad sql' } },
          ],
        },
        { step_index: 5, type: 'GENERIC', created_at: '2026-12-25T10:00:05Z', exit_code: 0, content: 'ok shell' },
        { step_index: 6, type: 'GENERIC', created_at: '2026-12-25T10:00:06Z', exit_code: 1, content: 'Error: syntax error' },
      ]
        .map((o) => JSON.stringify(o))
        .join('\n') + '\n'
    )
    const agyRes = await parseAgyFile(agyFp, statOf(agyFp))
    const dbxCall = agyRes.mcpCalls?.find((m) => m.server === 'dbx' && m.tool === 'query')
    assert.equal(dbxCall?.calls, 2)
    assert.equal(dbxCall?.errors, 1)

    // 2. Codex stringified load_skill, uppercase <SKILLS> catalog skip, and non-crossing </skill>...<name>
    const codexFp = path.join(tmp, 'codex-skill.jsonl')
    fs.writeFileSync(
      codexFp,
      [
        { timestamp: '2026-12-25T10:00:00Z', type: 'session_meta', payload: { id: 'c_sk', cwd: '/w' } },
        {
          timestamp: '2026-12-25T10:00:01Z',
          type: 'response_item',
          payload: {
            type: 'function_call',
            call_id: 'cs1',
            name: 'load_skill',
            arguments: JSON.stringify({ name: 'code-review' }),
          },
        },
        {
          timestamp: '2026-12-25T10:00:02Z',
          type: 'response_item',
          payload: {
            type: 'function_call',
            call_id: 'cs2',
            name: 'read_file',
            arguments: '<SKILLS>/repo/skills/ignored-cat/SKILL.md</SKILLS> <skill>x</skill> <name>not-a-skill</name>',
          },
        },
      ]
        .map((o) => JSON.stringify(o))
        .join('\n') + '\n'
    )
    const codexRes = await parseCodexFile(codexFp, statOf(codexFp))
    assert.deepEqual(
      (codexRes.skillCalls ?? []).map((s) => s.name),
      ['code-review']
    )

    // 3. Pi stringified b.input on load_skill and stat.mtimeMs fallback (not Date.now())
    const piFp = path.join(tmp, 'pi-skill.jsonl')
    fs.writeFileSync(
      piFp,
      [
        { type: 'session', id: 'p_sk', cwd: '/w' },
        {
          type: 'message',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'pt1', name: 'load_skill', input: JSON.stringify({ skill: 'tdd' }) }],
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
          },
        },
      ]
        .map((o) => JSON.stringify(o))
        .join('\n') + '\n'
    )
    const oldMtime = Date.parse('2026-10-01T00:00:00Z')
    fs.utimesSync(piFp, oldMtime / 1000, oldMtime / 1000)
    const piRes = await parsePiFile(piFp, statOf(piFp))
    assert.equal(piRes.skillCalls?.[0]?.name, 'tdd')
    assert.ok(Math.abs((piRes.skillCalls?.[0]?.lastUsedAt ?? 0) - oldMtime) < 2000)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('codex and pi parsers extract coordinatedRunIds only from coordinator orchestration commands', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-coord-runs-'))
  try {
    // 1. Codex coordinator via custom_tool_call + custom_tool_call_output, function_call + output, and CommandExecution
    const codexCoordFp = path.join(tmp, 'codex-coord.jsonl')
    fs.writeFileSync(
      codexCoordFp,
      [
        { timestamp: '2026-12-28T06:00:00.000Z', type: 'session_meta', payload: { id: 'codex_coord_1', cwd: '/workspace/coord' } },
        // custom_tool_call run-create paired with JSON runId output
        {
          timestamp: '2026-12-28T06:00:01.000Z',
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            call_id: 'cc_rc',
            name: 'exec',
            input: "orca orchestration run-create --environment local --objective 'demo' --json",
          },
        },
        {
          timestamp: '2026-12-28T06:00:02.000Z',
          type: 'response_item',
          payload: {
            type: 'custom_tool_call_output',
            call_id: 'cc_rc',
            output: [{ type: 'input_text', text: '{"runId":"run_alpha123456","objective":"demo"}' }],
          },
        },
        // function_call run-use with explicit --id flag
        {
          timestamp: '2026-12-28T06:00:03.000Z',
          type: 'response_item',
          payload: {
            type: 'function_call',
            call_id: 'fc_ru',
            name: 'shell',
            arguments: JSON.stringify({ cmd: 'orca orchestration run-use --id run_beta123456 --json' }),
          },
        },
        {
          timestamp: '2026-12-28T06:00:04.000Z',
          type: 'response_item',
          payload: {
            type: 'function_call_output',
            call_id: 'fc_ru',
            output: '{"ok":true}',
          },
        },
        // event_msg item_completed CommandExecution with worker-start output
        {
          timestamp: '2026-12-28T06:00:05.000Z',
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            thread_id: 'codex_coord_1',
            item: {
              type: 'CommandExecution',
              id: 'exec-1',
              command: ['/bin/zsh', '-lc', 'orca orchestration worker-start --run run_gamma123456 --json'],
              aggregated_output: '{"ok":true,"result":{"runId":"run_delta123456"}}',
            },
          },
        },
        // False-positive traps: skills get, --help, worker-show, run_unbound must NOT be added
        {
          timestamp: '2026-12-28T06:00:06.000Z',
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            thread_id: 'codex_coord_1',
            item: {
              type: 'CommandExecution',
              id: 'exec-2',
              command: ['/bin/zsh', '-lc', 'orca skills get orchestration --full'],
              aggregated_output: '{"runId":"run_ignore_skill1"}',
            },
          },
        },
        {
          timestamp: '2026-12-28T06:00:07.000Z',
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            call_id: 'cc_help',
            name: 'exec',
            input: 'orca orchestration run-create --help',
          },
        },
        {
          timestamp: '2026-12-28T06:00:08.000Z',
          type: 'response_item',
          payload: {
            type: 'custom_tool_call_output',
            call_id: 'cc_help',
            output: '{"runId":"run_ignore_help1"}',
          },
        },
        {
          timestamp: '2026-12-28T06:00:09.000Z',
          type: 'response_item',
          payload: {
            type: 'function_call',
            call_id: 'fc_unbound',
            name: 'shell',
            arguments: 'orca orchestration dispatch --run run_unbound',
          },
        },
        {
          timestamp: '2026-12-28T06:00:10.000Z',
          type: 'response_item',
          payload: {
            type: 'function_call_output',
            call_id: 'fc_unbound',
            output: '{"runId":"run_unbound"}',
          },
        },
      ]
        .map((o) => JSON.stringify(o))
        .join('\n') + '\n'
    )
    const coordParsed = await parseCodexFile(codexCoordFp, statOf(codexCoordFp))
    assert.deepEqual(coordParsed.session.coordinatedRunIds, [
      'run_alpha123456',
      'run_beta123456',
      'run_gamma123456',
      'run_delta123456',
    ])

    // 2. Codex worker session mentioning run_... in prompt and worker-show/ask MUST have no coordinatedRunIds
    const codexWorkerFp = path.join(tmp, 'codex-worker.jsonl')
    fs.writeFileSync(
      codexWorkerFp,
      [
        { timestamp: '2026-12-28T06:00:00.000Z', type: 'session_meta', payload: { id: 'codex_worker_1', cwd: '/workspace/w' } },
        {
          timestamp: '2026-12-28T06:00:01.000Z',
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Work on run_alpha123456' }] },
        },
        {
          timestamp: '2026-12-28T06:00:02.000Z',
          type: 'response_item',
          payload: {
            type: 'function_call',
            call_id: 'fw_1',
            name: 'shell',
            arguments: 'orca orchestration worker-show --dispatch ctx_123 --json',
          },
        },
        {
          timestamp: '2026-12-28T06:00:03.000Z',
          type: 'response_item',
          payload: {
            type: 'function_call_output',
            call_id: 'fw_1',
            output: '{"runId":"run_alpha123456"}',
          },
        },
        {
          timestamp: '2026-12-28T06:00:04.000Z',
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            thread_id: 'codex_worker_1',
            item: {
              type: 'CommandExecution',
              id: 'exec-w1',
              command: ['/bin/zsh', '-lc', 'orca orchestration ask --question hi'],
              aggregated_output: '{"runId":"run_alpha123456"}',
            },
          },
        },
      ]
        .map((o) => JSON.stringify(o))
        .join('\n') + '\n'
    )
    const workerParsed = await parseCodexFile(codexWorkerFp, statOf(codexWorkerFp))
    assert.equal('coordinatedRunIds' in workerParsed.session, false)

    // 3. Pi coordinator via toolCall + matching toolResult, plus worker negative case
    const piCoordFp = path.join(tmp, 'pi-coord.jsonl')
    fs.writeFileSync(
      piCoordFp,
      [
        { type: 'session', id: 'pi_coord_1', cwd: '/workspace/coord', timestamp: '2026-12-28T06:00:00.000Z' },
        {
          type: 'message',
          id: 'p_c1',
          timestamp: '2026-12-28T06:00:01.000Z',
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            stopReason: 'toolUse',
            content: [
              { type: 'toolCall', id: 'ptc_rc', name: 'bash', arguments: { command: 'orca orchestration run-create --objective hi --json' } },
              { type: 'toolCall', id: 'ptc_ws', name: 'bash', arguments: { command: 'orca orchestration worker-show --dispatch ctx_1 --json' } },
              { type: 'toolCall', id: 'ptc_tc', name: 'bash', arguments: { command: 'orca orchestration task-create --run run_piflag123 --title t' } },
            ],
            usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 },
          },
        },
        {
          type: 'message',
          timestamp: '2026-12-28T06:00:02.000Z',
          message: { role: 'toolResult', toolCallId: 'ptc_rc', content: '{"runId":"run_piout1234"}' },
        },
        {
          type: 'message',
          timestamp: '2026-12-28T06:00:03.000Z',
          message: { role: 'toolResult', toolCallId: 'ptc_ws', content: '{"runId":"run_piignore1"}' },
        },
      ]
        .map((o) => JSON.stringify(o))
        .join('\n') + '\n'
    )
    const piCoordParsed = await parsePiFile(piCoordFp, statOf(piCoordFp))
    assert.deepEqual(piCoordParsed.session.coordinatedRunIds, ['run_piflag123', 'run_piout1234'])

    const piWorkerFp = path.join(tmp, 'pi-worker.jsonl')
    fs.writeFileSync(
      piWorkerFp,
      [
        { type: 'session', id: 'pi_worker_1', cwd: '/workspace/w', timestamp: '2026-12-28T06:00:00.000Z' },
        {
          type: 'message',
          id: 'p_w1',
          timestamp: '2026-12-28T06:00:01.000Z',
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            stopReason: 'toolUse',
            content: [
              { type: 'toolCall', id: 'ptc_w', name: 'bash', arguments: { command: 'orca orchestration request-show --request r1 --json' } },
            ],
            usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 },
          },
        },
        {
          type: 'message',
          timestamp: '2026-12-28T06:00:02.000Z',
          message: { role: 'toolResult', toolCallId: 'ptc_w', content: '{"runId":"run_piworker99"}' },
        },
      ]
        .map((o) => JSON.stringify(o))
        .join('\n') + '\n'
    )
    const piWorkerParsed = await parsePiFile(piWorkerFp, statOf(piWorkerFp))
    assert.equal('coordinatedRunIds' in piWorkerParsed.session, false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('codex parser extracts worker orcaSessionId from user prompt without matching coordinator or assistant text', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-codex-orca-sid-'))
  try {
    const coordId = 'ded04781-79b1-4978-8a4b-3e603003201c'
    const workerId = '8ca650a2-1dfa-4b74-98bf-83db85da59ba'
    const assistantFakeId = '11111111-2222-4333-8444-555555555555'
    const fp = path.join(tmp, 'codex-worker.jsonl')
    fs.writeFileSync(
      fp,
      [
        {
          timestamp: '2026-12-29T02:30:14.251Z',
          type: 'session_meta',
          payload: { id: 'codex-worker-1', cwd: '/workspace/w2', title: 'Explicit Title Already Set' },
        },
        {
          timestamp: '2026-12-29T02:30:15.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'text', text: `Your Orca session ID is: orca_session_id:${assistantFakeId}` }],
          },
        },
        {
          timestamp: '2026-12-29T02:30:16.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              {
                type: 'input_text',
                text:
                  `You are a dispatched worker.\n` +
                  `Your coordinator's Orca session ID is: orca_session_id:${coordId}\n` +
                  `Your task ID is: task_e6a829ec596a\n` +
                  `Your Orca session ID is: orca_session_id:${workerId.toUpperCase()}\n`,
              },
            ],
          },
        },
      ]
        .map((o) => JSON.stringify(o))
        .join('\n') + '\n'
    )
    const parsed = await parseCodexFile(fp, statOf(fp))
    assert.equal(parsed.session.orcaSessionId, workerId)

    // Negative case: message only mentioning coordinator ID must not populate orcaSessionId
    const coordOnlyFp = path.join(tmp, 'codex-no-self.jsonl')
    fs.writeFileSync(
      coordOnlyFp,
      [
        { timestamp: '2026-12-29T02:30:14.000Z', type: 'session_meta', payload: { id: 'codex-no-self', cwd: '/w' } },
        {
          timestamp: '2026-12-29T02:30:15.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: `Your coordinator's Orca session ID is: orca_session_id:${coordId}` },
        },
      ]
        .map((o) => JSON.stringify(o))
        .join('\n') + '\n'
    )
    const negParsed = await parseCodexFile(coordOnlyFp, statOf(coordOnlyFp))
    assert.equal(negParsed.session.orcaSessionId ?? null, null)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('agy parser infers contextWindow for gemini and claude models and upgrades claude 1m on append', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-agy-ctxwin-'))
  try {
    const geminiFp = path.join(tmp, 'agy-gemini.jsonl')
    fs.writeFileSync(
      geminiFp,
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-29T10:00:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 10000,
        cache_read_tokens: 50000,
        output_tokens: 200,
      }) + '\n'
    )
    const geminiParsed = await parseAgyFile(geminiFp, statOf(geminiFp))
    assert.equal(geminiParsed.session.contextWindow, 1_000_000)

    const claudeFp = path.join(tmp, 'agy-claude.jsonl')
    fs.writeFileSync(
      claudeFp,
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-29T10:00:00Z',
        model: 'claude-sonnet-5-5-low',
        input_tokens: 10000,
        cache_read_tokens: 120000,
        output_tokens: 200,
      }) + '\n'
    )
    const claudeFirst = await parseAgyFile(claudeFp, statOf(claudeFp))
    assert.equal(claudeFirst.session.contextWindow, 200_000)

    fs.appendFileSync(
      claudeFp,
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-29T10:01:00Z',
        model: 'claude-sonnet-5-5-low',
        input_tokens: 20000,
        cache_read_tokens: 220000,
        output_tokens: 300,
      }) + '\n'
    )
    const claudeSecond = await parseAgyFile(claudeFp, statOf(claudeFp), claudeFirst)
    assert.equal(claudeSecond.session.contextWindow, 1_000_000)

    const unknownFp = path.join(tmp, 'agy-unknown.jsonl')
    fs.writeFileSync(
      unknownFp,
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-29T10:00:00Z',
        model: 'custom-model-v1',
        input_tokens: 5000,
        cache_read_tokens: 0,
        output_tokens: 100,
      }) + '\n'
    )
    const unknownParsed = await parseAgyFile(unknownFp, statOf(unknownFp))
    assert.equal(unknownParsed.session.contextWindow, null)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
