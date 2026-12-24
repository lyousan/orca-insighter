import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { parseAgyFile } from '../src/worker/collectors/parsers/agy'
import { parseCodexFile } from '../src/worker/collectors/parsers/codex'
import { parsePiFile } from '../src/worker/collectors/parsers/pi'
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
