import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import type { ParsedSessionFile } from '../src/domain/model'
import { analyzeSessionContext, estimateTokens } from '../src/domain/session-context'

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

function makeParsedStub(filePath: string, provider: 'codex' | 'pi' | 'agy', sessionId: string, ctxWindow: number): ParsedSessionFile {
  const st = fs.statSync(filePath)
  return {
    filePath,
    provider,
    mtimeMs: st.mtimeMs,
    size: st.size,
    byteOffset: st.size,
    parseErrors: 0,
    session: {
      provider,
      sessionId,
      parentSessionId: null,
      cwd: '/workspace/demo',
      branch: 'main',
      models: ['demo-model'],
      contextWindow: ctxWindow,
      peakContextUsed: 50_000,
      transcriptBytes: st.size,
      artifactsBytes: 0,
      startedAt: 1_000,
      endedAt: 2_000,
    },
    requests: [
      {
        requestId: `${provider}:1`,
        provider,
        sessionId,
        timestamp: 1_500,
        model: 'demo-model',
        inputTokens: 4_000,
        outputTokens: 500,
        cacheReadTokens: 16_000,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: 1_000,
        durationKind: 'reported',
        contextUsed: 20_000,
        summary: 'step',
      },
    ],
  }
}

test('estimateTokens weights CJK higher than ASCII', () => {
  assert.ok(estimateTokens('你好世界测试') > estimateTokens('hello'))
  assert.equal(estimateTokens(''), 0)
})

test('analyzeSessionContext breaks down Codex XML, skills, tools, compaction, and anchors to reported context', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-ctx-codex-'))
  try {
    const fp = path.join(tmp, 'rollout.jsonl')
    const lines = [
      { type: 'session_meta', payload: { id: 'c1', context_window: 200_000, base_instructions: 'SYS '.repeat(120) } },
      {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: '<skills_instructions>list of skills</skills_instructions><tools>tool spec</tools>' }],
        },
      },
      {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '<INSTRUCTIONS>AGENTS.md rules</INSTRUCTIONS><environment_context>cwd=/demo</environment_context><skill><name>my-skill</name>body</skill>Hello user secret prose' }],
        },
      },
      {
        type: 'event_msg',
        payload: { type: 'token_count', info: { model_context_window: 200_000, last_token_usage: { input_tokens: 40_000 } } },
      },
      {
        type: 'response_item',
        payload: { type: 'custom_tool_call', call_id: 'tc1', name: 'mcp__db__query', input: '{"sql":"select 1"}' },
      },
      {
        type: 'response_item',
        payload: { type: 'custom_tool_call_output', call_id: 'tc1', output: 'ROW '.repeat(500) },
      },
      {
        type: 'response_item',
        payload: { type: 'custom_tool_call', call_id: 'tc2', name: 'read_file', input: '/repo/skills/deploy-bot/SKILL.md' },
      },
      {
        type: 'response_item',
        payload: { type: 'custom_tool_call_output', call_id: 'tc2', output: 'SKILL BODY '.repeat(200) },
      },
      {
        type: 'event_msg',
        payload: { type: 'token_count', info: { model_context_window: 200_000, last_token_usage: { input_tokens: 60_000 } } },
      },
      // Compaction drop from 60k -> 18k
      {
        type: 'event_msg',
        payload: { type: 'token_count', info: { model_context_window: 200_000, last_token_usage: { input_tokens: 18_000 } } },
      },
      {
        type: 'response_item',
        payload: { type: 'custom_tool_call', call_id: 'tc3', name: 'exec', input: 'ls -la' },
      },
      {
        type: 'response_item',
        payload: { type: 'custom_tool_call_output', call_id: 'tc3', output: 'file.ts '.repeat(100) },
      },
      {
        type: 'event_msg',
        payload: { type: 'token_count', info: { model_context_window: 200_000, last_token_usage: { input_tokens: 24_000 } } },
      },
    ]
    fs.writeFileSync(fp, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')

    const res = await analyzeSessionContext(makeParsedStub(fp, 'codex', 'c1', 200_000), 10_000)
    assertNoUndefined(res)
    assert.equal(res.calibrationMode, 'anchored_to_reported_ctx')
    assert.equal(res.firstContextUsed, 40_000)
    assert.equal(res.peakContextUsed, 60_000)
    assert.equal(res.referenceContextUsed, 24_000)
    assert.equal(res.compactionCount, 1)
    assert.equal(res.cacheHitRate, 0.8)
    assert.ok(res.loadedSkills.includes('my-skill'))
    assert.ok(res.loadedSkills.includes('deploy-bot'))
    assert.ok(res.categories.some((c) => c.key === 'system_prompt'))
    assert.ok(res.categories.some((c) => c.key === 'tool_defs'))
    assert.ok(res.categories.some((c) => c.key === 'skills'))
    assert.ok(res.categories.some((c) => c.key === 'project_rules'))
    assert.ok(res.categories.some((c) => c.key === 'tool_io'))
    const skillCat = res.categories.find((c) => c.key === 'skills')!
    assert.ok(Array.isArray(skillCat.children) && skillCat.children.length > 0)
    const toolCat = res.categories.find((c) => c.key === 'tool_io')!
    assert.ok(toolCat.children.some((ch) => ch.label === 'exec'))
    assert.ok(res.topTools.some((t) => t.name === 'exec'))
    const serialized = JSON.stringify(res)
    assert.equal(serialized.includes('Hello user secret prose'), false)
    assert.equal(serialized.includes('ROW ROW'), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('analyzeSessionContext handles Pi system sections, toolsAdded, and SKILL.md attribution', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-ctx-pi-'))
  try {
    const fp = path.join(tmp, 'pi.jsonl')
    const lines = [
      {
        type: 'message',
        message: {
          role: 'system',
          content: '',
          toolsAdded: ['read', 'bash', 'write'],
          sections: {
            preamble: 'You are Pi agent. '.repeat(20),
            tools: 'Tool usage docs. '.repeat(30),
            project_context: 'AGENTS.md content. '.repeat(30),
            skills: '<skill><name>code-review</name></skill>\n- tdd: run tests first',
          },
        },
      },
      { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'Run checks please' }] } },
      {
        type: 'message',
        message: {
          role: 'assistant',
          usage: { input: 20_000, cacheRead: 0, cacheWrite: 0, output: 100 },
          content: [
            { type: 'thinking', thinking: 'Planning steps '.repeat(40) },
            { type: 'toolCall', id: 'p1', name: 'read', arguments: { path: '/home/u/.agents/skills/tdd/SKILL.md' } },
          ],
        },
      },
      {
        type: 'message',
        message: { role: 'toolResult', toolCallId: 'p1', toolName: 'read', content: [{ type: 'text', text: 'TDD GUIDE '.repeat(80) }] },
      },
      {
        type: 'message',
        message: {
          role: 'assistant',
          usage: { input: 3_000, cacheRead: 22_000, cacheWrite: 0, output: 100 },
          content: [{ type: 'text', text: 'Done!' }],
        },
      },
    ]
    fs.writeFileSync(fp, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')

    const res = await analyzeSessionContext(makeParsedStub(fp, 'pi', 'p1', 128_000), 10_000)
    assertNoUndefined(res)
    assert.equal(res.toolDefCount, 3)
    assert.equal(res.referenceContextUsed, 25_000)
    assert.ok(res.loadedSkills.includes('code-review'))
    assert.ok(res.loadedSkills.includes('tdd'))
    assert.ok(res.categories.some((c) => c.key === 'reasoning'))
    assert.ok(res.categories.some((c) => c.key === 'project_rules'))
    assert.ok(res.categories.some((c) => c.key === 'skills'))
    const sysCat = res.categories.find((c) => c.key === 'system_prompt')!
    assert.ok(Array.isArray(sysCat.children) && sysCat.children.length > 0)
    assert.equal(JSON.stringify(res).includes('TDD GUIDE'), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('analyzeSessionContext prefers small Agy transcript_full.jsonl and infers baseline overhead', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-ctx-agy-'))
  try {
    const summaryPath = path.join(tmp, 'transcript.jsonl')
    const fullPath = path.join(tmp, 'transcript_full.jsonl')
    const summaryLines = [
      { type: 'SYSTEM_MESSAGE', content: 'sys short' },
      { type: 'USER_INPUT', content: 'hi' },
      {
        type: 'PLANNER_RESPONSE',
        input_tokens: 15_000,
        cache_read_tokens: 5_000,
        output_tokens: 200,
        tool_calls: [{ name: 'read_file', arguments: { Path: '/repo/skills/banner-design/SKILL.md' } }],
      },
      { type: 'GENERIC', content: '[truncated]' },
      {
        type: 'PLANNER_RESPONSE',
        input_tokens: 2_000,
        cache_read_tokens: 24_000,
        output_tokens: 150,
        tool_calls: [],
      },
    ]
    const fullLines = summaryLines.map((l) =>
      l.type === 'GENERIC' ? { type: 'GENERIC', content: 'FULL SKILL CONTENT '.repeat(200) } : l
    )
    fs.writeFileSync(summaryPath, summaryLines.map((l) => JSON.stringify(l)).join('\n') + '\n')
    fs.writeFileSync(fullPath, fullLines.map((l) => JSON.stringify(l)).join('\n') + '\n')

    const res = await analyzeSessionContext(makeParsedStub(summaryPath, 'agy', 'a1', 200_000), 10_000)
    assertNoUndefined(res)
    assert.equal(res.referenceContextUsed, 26_000)
    assert.ok(res.loadedSkills.includes('banner-design'))
    assert.ok(res.note.includes('full transcript'))
    assert.ok(res.categories.some((c) => c.key === 'system_prompt' && c.label.includes('基线')))
    const agySysCat = res.categories.find((c) => c.key === 'system_prompt')!
    assert.ok(agySysCat.children.some((ch) => ch.key === 'agy_baseline'))
    assert.ok(res.topTools.some((t) => t.name === 'read_file' && t.calls === 1))
    assert.equal(JSON.stringify(res).includes('FULL SKILL CONTENT'), false)

    // Remove full transcript and ensure graceful fallback
    fs.rmSync(fullPath)
    const fallback = await analyzeSessionContext(makeParsedStub(summaryPath, 'agy', 'a1', 200_000), 10_000)
    assertNoUndefined(fallback)
    assert.ok(fallback.note.includes('仅摘要日志估算'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('analyzeSessionContext uses consistent compaction threshold and tracks peak before latest compaction', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-ctx-comp-'))
  try {
    // Below COMPACTION_MIN_PREV (25k -> 8k) must NOT count as compaction
    const smallFp = path.join(tmp, 'small.jsonl')
    fs.writeFileSync(
      smallFp,
      [
        { type: 'message', message: { role: 'assistant', usage: { input: 25_000, cacheRead: 0, cacheWrite: 0, output: 10 }, content: [] } },
        { type: 'message', message: { role: 'assistant', usage: { input: 8_000, cacheRead: 0, cacheWrite: 0, output: 10 }, content: [] } },
      ]
        .map((o) => JSON.stringify(o))
        .join('\n') + '\n'
    )
    const smallStub = makeParsedStub(smallFp, 'pi', 'psmall', 200_000)
    smallStub.requests = [
      { requestId: 'r1', provider: 'pi', sessionId: 'psmall', timestamp: 1, model: 'm', inputTokens: 25_000, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, durationMs: null, durationKind: 'wall_clock', contextUsed: 25_000, summary: 's' },
      { requestId: 'r2', provider: 'pi', sessionId: 'psmall', timestamp: 2, model: 'm', inputTokens: 8_000, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, durationMs: null, durationKind: 'wall_clock', contextUsed: 8_000, summary: 's' },
    ]
    const smallRes = await analyzeSessionContext(smallStub, 10_000)
    assert.equal(smallRes.compactionCount, 0)
    assert.equal(smallRes.preCompactionPeak, null)
    assert.equal(smallRes.postCompactionLatest, null)

    // Multi-compaction: 80k -> 20k -> 150k -> 25k -> 40k => preCompactionPeak=150k, postCompactionLatest=40k
    const multiFp = path.join(tmp, 'multi.jsonl')
    const ctxSeq = [80_000, 20_000, 150_000, 25_000, 40_000]
    fs.writeFileSync(
      multiFp,
      ctxSeq
        .map((c) => JSON.stringify({ type: 'message', message: { role: 'assistant', usage: { input: c, cacheRead: 0, cacheWrite: 0, output: 10 }, content: [] } }))
        .join('\n') + '\n'
    )
    const multiStub = makeParsedStub(multiFp, 'pi', 'pmulti', 200_000)
    multiStub.requests = ctxSeq.map((c, i) => ({
      requestId: `m${i}`,
      provider: 'pi',
      sessionId: 'pmulti',
      timestamp: i + 1,
      model: 'm',
      inputTokens: c,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      durationMs: null,
      durationKind: 'wall_clock',
      contextUsed: c,
      summary: 's',
    }))
    const multiRes = await analyzeSessionContext(multiStub, 10_000)
    assert.equal(multiRes.compactionCount, 2)
    assert.equal(multiRes.preCompactionPeak, 150_000)
    assert.equal(multiRes.postCompactionLatest, 40_000)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
