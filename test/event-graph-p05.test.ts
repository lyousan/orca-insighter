import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { runCli } from '../src/cli/cli'
import { InsighterService } from '../src/cli/runtime'
import { countJsonObjects, enforceEventGraphBudget } from '../src/domain/event-graph'
import { createMcpDispatcher, MCP_TOOLS } from '../src/mcp/server'
import type { EventGraphDto } from '../src/protocol'
import { OrcaCliCollector } from '../src/worker/collectors/orca-cli'
import { WorktreeSpaceCollector } from '../src/worker/collectors/worktree-space'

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

function makeLargeService(tmp: string): InsighterService {
  const codexDir = path.join(tmp, 'codex')
  const piDir = path.join(tmp, 'pi')
  fs.mkdirSync(codexDir, { recursive: true })
  fs.mkdirSync(piDir, { recursive: true })

  const t0 = Date.parse('2026-12-30T08:00:00Z')
  const codexLines = [
    JSON.stringify({ timestamp: new Date(t0).toISOString(), type: 'session_meta', payload: { id: 'p05_codex', cwd: '/repo/p05' } }),
    JSON.stringify({ timestamp: new Date(t0 + 1000).toISOString(), type: 'event_msg', payload: { type: 'token_count', info: { model_context_window: 200000, last_token_usage: { input_tokens: 10000, cached_input_tokens: 4000, output_tokens: 300, total_tokens: 10300 }, total_token_usage: { input_tokens: 10000, cached_input_tokens: 4000, output_tokens: 300, total_tokens: 10300 } } } }),
    JSON.stringify({ timestamp: new Date(t0 + 2000).toISOString(), type: 'response_item', payload: { type: 'function_call', call_id: 'e1', name: 'bash', arguments: 'x' } }),
    JSON.stringify({ timestamp: new Date(t0 + 3000).toISOString(), type: 'response_item', payload: { type: 'function_call_output', call_id: 'e1', is_error: true, output: 'err' } }),
    JSON.stringify({ timestamp: new Date(t0 + 4000).toISOString(), type: 'response_item', payload: { type: 'function_call', call_id: 'e2', name: 'bash', arguments: 'x' } }),
    JSON.stringify({ timestamp: new Date(t0 + 5000).toISOString(), type: 'response_item', payload: { type: 'function_call_output', call_id: 'e2', is_error: true, output: 'err' } }),
    JSON.stringify({ timestamp: new Date(t0 + 6000).toISOString(), type: 'response_item', payload: { type: 'function_call', call_id: 'e3', name: 'bash', arguments: 'x' } }),
    JSON.stringify({ timestamp: new Date(t0 + 7000).toISOString(), type: 'response_item', payload: { type: 'function_call_output', call_id: 'e3', is_error: true, output: 'err' } }),
    JSON.stringify({ timestamp: new Date(t0 + 8000).toISOString(), type: 'response_item', payload: { type: 'function_call', call_id: 'e4', name: 'bash', arguments: 'ok' } }),
    JSON.stringify({ timestamp: new Date(t0 + 9000).toISOString(), type: 'response_item', payload: { type: 'function_call_output', call_id: 'e4', output: 'ok' } }),
  ]
  fs.writeFileSync(path.join(codexDir, 'c.jsonl'), codexLines.join('\n') + '\n')

  const cli = new OrcaCliCollector(async (args) => {
    if (args[0] === 'worktree') return { ok: true, result: { worktrees: [{ id: 'p::/repo/p05', path: '/repo/p05', displayName: 'p05', branch: 'main' }] } }
    if (args[1] === 'run-list') return { ok: true, result: { runs: [{ id: 'run_p05', objective: 'P05 E2E' }], nextCursor: null } }
    if (args[1] === 'run-show') return { ok: true, result: { run: { id: 'run_p05', objective: 'P05 E2E', created_at: t0, updated_at: t0 + 180_000 } } }
    if (args[1] === 'worker-list') {
      return {
        ok: true,
        result: {
          workers: [{ dispatchId: 'ctx_p05', taskId: 'task_p05', runId: 'run_p05', workerState: 'settled', agentTerminalHandle: 'h_p05', projection: { provider: { id: 'codex' }, workspace: { id: 'p::/repo/p05' } } }],
          page: { hasMore: false, nextCursor: null },
        },
      }
    }
    if (args[1] === 'task-list') {
      return { ok: true, result: { tasks: [{ id: 'task_p05', run_id: 'run_p05', task_title: 'P05 task', status: 'completed', created_at: t0, completed_at: t0 + 180_000 }] } }
    }
    if (args[1] === 'dispatch-show') {
      return { ok: true, result: { dispatch: { id: 'ctx_p05', task_id: 'task_p05', run_id: 'run_p05', assignee_orca_session_id: 'p05_codex', dispatched_at: t0, completed_at: t0 + 180_000 } } }
    }
    if (args[1] === 'gate-list') {
      return { ok: true, result: { gates: [{ id: 'g_p05', task_id: 'task_p05', status: 'resolved', title: 'Gate', created_at: t0, resolved_at: t0 + 150_000 }] } }
    }
    if (args[1] === 'inbox') {
      return {
        ok: true,
        result: {
          messages: [
            { id: 'q_p05', run_id: 'run_p05', from_handle: 'h_p05', to_handle: 'run:run_p05', type: 'worker_question', subject: 'Blocked Q', question_status: 'pending', read: 0, created_at: t0 },
          ],
        },
      }
    }
    return { ok: true, result: {} }
  })

  const space = new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '' }))
  return new InsighterService({
    roots: { codexDir, piDir, agyOrcaDir: path.join(tmp, 'no-ao'), agyGeminiDir: path.join(tmp, 'no-ag') },
    cli,
    worktreeSpace: space,
    defaultWorkspacePath: '/repo/p05',
    refreshTtlMs: 60_000,
  })
}

test('P05: MCP insight_run compact vs full vs includeEventGraph, insight_retro, CLI --json parity, and readOnlyHint', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-p05-'))
  try {
    const svc = makeLargeService(tmp)
    const mcp = createMcpDispatcher(svc)

    assert.equal(MCP_TOOLS.length, 11)
    for (const t of MCP_TOOLS) {
      assert.equal(t.annotations?.readOnlyHint, true)
      assert.equal(t.annotations?.destructiveHint, false)
    }

    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      const r = res?.result as { content: Array<{ text: string }>; isError: boolean }
      assert.equal(r.isError, false, `Tool ${name} failed: ${r.content[0].text}`)
      return JSON.parse(r.content[0].text)
    }

    // 1. compact -> eventGraphSummary present, full eventGraph omitted
    const compact = await call('insight_run', { runId: 'run_p05', detail: 'compact' })
    assertNoUndefined(compact)
    assert.ok(compact.eventGraphSummary, 'Expected compact eventGraphSummary')
    assert.equal(compact.eventGraph, undefined)
    assert.ok(compact.eventGraphSummary.loopCount >= 1)
    assert.equal(compact.eventGraphSummary.coverage.inboxAvailable, true)
    assert.ok(Buffer.byteLength(JSON.stringify(compact), 'utf8') < 1_048_576)

    // 2. includeEventGraph: true on compact -> attaches full eventGraph
    const withEg = await call('insight_run', { runId: 'run_p05', detail: 'compact', includeEventGraph: true })
    assertNoUndefined(withEg)
    assert.ok(withEg.eventGraph && Array.isArray(withEg.eventGraph.nodes))
    assert.equal(withEg.tree, undefined)
    assert.ok(Buffer.byteLength(JSON.stringify(withEg), 'utf8') < 1_048_576)
    assert.ok(countJsonObjects(withEg) < 10_000)

    // 3. full -> includes eventGraph + eventGraphSummary
    const full = await call('insight_run', { runId: 'run_p05', detail: 'full' })
    assertNoUndefined(full)
    assert.ok(full.eventGraph && full.eventGraphSummary)

    // 4. CLI run --json & --event-graph --json match MCP
    const assertSummaryParity = (actual: typeof compact.eventGraphSummary, expected: typeof compact.eventGraphSummary) => {
      assert.equal(actual.subjectId, expected.subjectId)
      assert.equal(actual.nodeCount, expected.nodeCount)
      assert.equal(actual.edgeCount, expected.edgeCount)
      assert.equal(actual.loopCount, expected.loopCount)
      assert.equal(actual.flaggedNodeCount, expected.flaggedNodeCount)
      assert.deepEqual(actual.criticalPath.nodeIds, expected.criticalPath.nodeIds)
      assert.deepEqual(actual.criticalPath.edgeIds, expected.criticalPath.edgeIds)
      assert.equal(actual.criticalPath.hasInferredSegments, expected.criticalPath.hasInferredSegments)
      assert.equal(actual.criticalPath.sharePct, expected.criticalPath.sharePct)
      assert.ok(
        Math.abs(actual.criticalPath.totalDurationMs - expected.criticalPath.totalDurationMs) < 5_000,
        `Open-question duration drifted too far: ${actual.criticalPath.totalDurationMs} vs ${expected.criticalPath.totalDurationMs}`
      )
      assert.deepEqual(actual.coverage, expected.coverage)
      assert.deepEqual(
        actual.topIssues.map((t: { nodeId: string; loopId: string | null; kind: string }) => ({
          nodeId: t.nodeId,
          loopId: t.loopId,
          kind: t.kind,
        })),
        expected.topIssues.map((t: { nodeId: string; loopId: string | null; kind: string }) => ({
          nodeId: t.nodeId,
          loopId: t.loopId,
          kind: t.kind,
        }))
      )
    }

    const cliCompact = await runCli(['run', 'run_p05', '--json'], { service: svc })
    assert.equal(cliCompact.exitCode, 0)
    const cliCompactData = JSON.parse(cliCompact.stdout)
    assertSummaryParity(cliCompactData.eventGraphSummary, compact.eventGraphSummary)

    const cliEg = await runCli(['run', 'run_p05', '--event-graph', '--json'], { service: svc })
    assert.equal(cliEg.exitCode, 0)
    const cliEgData = JSON.parse(cliEg.stdout)
    assert.equal(cliEgData.eventGraph.nodes.length, withEg.eventGraph.nodes.length)

    // 5. insight_retro and CLI retro --json agree on eventGraphSummary
    const mcpRetro = await call('insight_retro', { subjectType: 'run', runId: 'run_p05', locale: 'en' })
    const cliRetro = await runCli(['retro', 'run_p05', '--lang', 'en', '--json'], { service: svc })
    assert.equal(cliRetro.exitCode, 0)
    const cliRetroData = JSON.parse(cliRetro.stdout)
    assertSummaryParity(mcpRetro.eventGraphSummary, cliRetroData.eventGraphSummary)
    assertSummaryParity(mcpRetro.eventGraphSummary, compact.eventGraphSummary)
    assertNoUndefined(mcpRetro)

    // 6. Retro markdown (en/zh + includeAgentPrompt) and CLI retro text include eventGraphSummary
    const mdEnRes = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'insight_retro',
        arguments: { subjectType: 'run', runId: 'run_p05', format: 'markdown', includeAgentPrompt: true, locale: 'en' },
      },
    })
    const mdEnPayload = mdEnRes?.result as { content: Array<{ text: string }>; isError: boolean }
    assert.equal(mdEnPayload.isError, false)
    const mdEn = mdEnPayload.content[0].text
    assert.ok(mdEn.includes('Event Graph / Critical Path'), 'Expected EN eventGraphSummary row in retro markdown')
    assert.ok(mdEn.includes('loops=') && mdEn.includes('inbox=true'))
    assert.ok(mdEn.includes('insight_run') && mdEn.includes('includeEventGraph: true'))

    const mdZhRes = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'insight_retro',
        arguments: { subjectType: 'run', runId: 'run_p05', format: 'markdown', includeAgentPrompt: true, locale: 'zh' },
      },
    })
    const mdZhPayload = mdZhRes?.result as { content: Array<{ text: string }>; isError: boolean }
    assert.equal(mdZhPayload.isError, false)
    const mdZh = mdZhPayload.content[0].text
    assert.ok(mdZh.includes('事件流 / 关键路径'), 'Expected ZH eventGraphSummary row in retro markdown')
    assert.ok(mdZh.includes('loops=') && mdZh.includes('inbox=true'))
    assert.ok(mdZh.includes('insight_run') && mdZh.includes('includeEventGraph: true'))

    const cliRetroText = await runCli(['retro', 'run_p05', '--lang', 'en'], { service: svc })
    assert.equal(cliRetroText.exitCode, 0)
    assert.ok(cliRetroText.stdout.includes('eventGraph:') && cliRetroText.stdout.includes('loops=') && cliRetroText.stdout.includes('inbox=true'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('P05: enforceEventGraphBudget trims l2Evidence first, sets coverage.truncated=true, and stays < 1 MiB / < 10k objects', () => {
  const nodes: EventGraphDto['nodes'] = Array.from({ length: 600 }, (_, i) => ({
    id: `n_${i}`,
    ts: 1_700_000_000_000 + i * 1000,
    durationMs: 1000,
    kind: i === 0 ? 'milestone' : 'span',
    source: 'codex_v7',
    confidence: 'exact',
    title: `Node ${i} ${'X'.repeat(60)}`,
    action: 'run',
    agent: 'codex',
    provider: 'codex',
    model: 'gpt-5',
    tokens: 100,
    contextPct: 10,
    timingSplit: { llmMs: 500, toolMs: 500, waitMs: 0 },
    linkedNodeId: null,
    loopId: null,
    roundLabel: null,
    suspiciousFlags: [],
    l2Evidence: Array.from({ length: 12 }, (_, j) => ({
      ts: 1_700_000_000_000 + i * 1000 + j,
      msg: `Heavy L2 evidence payload ${j} ${'Z'.repeat(160)}`,
      durationMs: 10,
      level: 'info',
    })),
  }))
  const edges: EventGraphDto['edges'] = nodes.slice(1).map((n, i) => ({
    id: `e_${i}`,
    from: nodes[i].id,
    to: n.id,
    strength: 'causal',
    kind: 'dep',
    label: null,
    loopId: null,
  }))
  const oversized: EventGraphDto = {
    subjectId: 'run_huge',
    nodes,
    edges,
    loops: [],
    criticalPath: {
      nodeIds: [nodes[0].id, nodes[1].id],
      edgeIds: [edges[0].id],
      totalDurationMs: 2000,
      sharePct: 100,
      hasInferredSegments: false,
    },
    topIssues: [],
    coverage: { inboxAvailable: true, hasLegacyV6Files: false, truncated: false },
  }
  assert.ok(Buffer.byteLength(JSON.stringify(oversized), 'utf8') > 1_048_576, 'Precondition: input must exceed 1 MiB')

  const pruned = enforceEventGraphBudget(oversized)
  assertNoUndefined(pruned)
  assert.equal(pruned.coverage.truncated, true)
  const bytes = Buffer.byteLength(JSON.stringify(pruned), 'utf8')
  const objs = countJsonObjects(pruned)
  assert.ok(bytes < 1_048_576, `Expected < 1 MiB, got ${bytes}`)
  assert.ok(objs < 10_000, `Expected < 10k objects, got ${objs}`)
  // Every edge/criticalPath ref must remain valid
  const keptIds = new Set(pruned.nodes.map((n) => n.id))
  for (const e of pruned.edges) assert.ok(keptIds.has(e.from) && keptIds.has(e.to))
  for (const id of pruned.criticalPath.nodeIds) assert.ok(keptIds.has(id))
})

test('P05: tight-budget truncation prioritizes criticalPath and critical-flagged nodes over unflagged nodes', () => {
  const mkNode = (id: string, ts: number, critical = false): EventGraphDto['nodes'][number] => ({
    id,
    ts,
    durationMs: 1000,
    kind: 'span',
    source: 'codex_v7',
    confidence: 'exact',
    title: `Node ${id} ${'T'.repeat(40)}`,
    action: 'run',
    agent: 'codex',
    provider: 'codex',
    model: 'gpt-5',
    tokens: 100,
    contextPct: 10,
    timingSplit: { llmMs: 500, toolMs: 500, waitMs: 0 },
    linkedNodeId: null,
    loopId: null,
    roundLabel: null,
    suspiciousFlags: critical
      ? [{ ruleId: 'rework_errors.tool_error_streak', severity: 'critical', threshold: '>= 5', observed: '6x', reason: 'crit' }]
      : [],
    l2Evidence: [],
  })
  const unflagged = Array.from({ length: 80 }, (_, i) => mkNode(`u_${i}`, 1_700_000_000_000 + i * 100))
  const cpLate = mkNode('cp_late', 1_700_000_090_000, false)
  const critLate = mkNode('crit_late', 1_700_000_095_000, true)
  const tight: EventGraphDto = {
    subjectId: 'run_tight',
    nodes: [...unflagged, cpLate, critLate],
    edges: [],
    loops: [],
    criticalPath: {
      nodeIds: ['cp_late'],
      edgeIds: [],
      totalDurationMs: 1000,
      sharePct: 100,
      hasInferredSegments: false,
    },
    topIssues: [],
    coverage: { inboxAvailable: true, hasLegacyV6Files: false, truncated: false },
  }
  const maxBytes = 8_000
  const maxObjects = 200
  const pruned = enforceEventGraphBudget(tight, { maxBytes, maxObjects })
  assertNoUndefined(pruned)
  assert.equal(pruned.coverage.truncated, true)
  assert.ok(Buffer.byteLength(JSON.stringify(pruned), 'utf8') < maxBytes)
  assert.ok(countJsonObjects(pruned) < maxObjects)
  const keptIds = new Set(pruned.nodes.map((n) => n.id))
  assert.ok(keptIds.has('cp_late'), 'Expected critical-path node cp_late to survive tight truncation')
  assert.ok(keptIds.has('crit_late'), 'Expected critical-flagged node crit_late to survive tight truncation')
})
