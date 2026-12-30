import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runCli } from '../src/cli/cli'
import { InsighterService } from '../src/cli/runtime'
import { buildRunGraph } from '../src/domain/join'
import type { ParsedSessionFile, RequestRecord } from '../src/domain/model'
import { createMcpDispatcher, MCP_TOOLS } from '../src/mcp/server'
import { OrcaCliCollector, type RunSnapshot } from '../src/worker/collectors/orca-cli'
import { WorktreeSpaceCollector } from '../src/worker/collectors/worktree-space'
import { buildRunDetailResponse } from '../src/worker/link-resolver'
import {
  executeRetroQuery,
  mergeWorkspacePathsWithExtra,
  normalizeExtraRepoPaths,
} from '../src/worker/retro-runner'
import { RuntimeTracker } from '../src/worker/store/runtime-tracker'

test('measureWindowChanges defaults maxPaths to 6 and honors explicit maxPaths while deduplicating commit SHAs', async () => {
  const base = 1_700_600_000_000
  const nowMs = base + 120_000
  const paths = Array.from({ length: 8 }, (_, i) => `/repo/wt-${i + 1}`)
  const defaultCheckedPaths: string[] = []
  const collector = new WorktreeSpaceCollector(async (_cmd, args) => {
    const cIdx = args.indexOf('-C')
    const ws = cIdx >= 0 ? args[cIdx + 1] : ''
    const joined = args.join(' ')
    if (joined.includes('rev-parse')) {
      defaultCheckedPaths.push(ws)
      return { ok: true, stdout: 'true\n' }
    }
    if (joined.includes('log')) {
      if (ws === '/repo/wt-7') {
        return { ok: true, stdout: 'COMMIT:sharedsha\n10\t2\tsrc/shared.ts\nCOMMIT:ext7sha\n3\t1\tsrc/ext7.ts\n' }
      }
      if (ws === '/repo/wt-8') {
        return { ok: true, stdout: 'COMMIT:sharedsha\n10\t2\tsrc/shared.ts\nCOMMIT:ext8sha\n5\t0\tsrc/ext8.ts\n' }
      }
      return { ok: true, stdout: '' }
    }
    return { ok: true, stdout: '' }
  })

  const defaultRes = await collector.measureWindowChanges(paths, {
    sinceMs: base,
    untilMs: nowMs,
    includeUncommitted: false,
    attributionHint: 'worktree_window',
    force: true,
  })
  assert.equal(defaultCheckedPaths.length, 6)
  assert.equal(defaultRes.workspacesChecked, 6)

  const res = await collector.measureWindowChanges(paths, {
    sinceMs: base,
    untilMs: nowMs,
    includeUncommitted: false,
    attributionHint: 'worktree_window',
    maxPaths: 8,
    force: true,
  })

  assert.equal(res.workspacesChecked, 8)
  assert.equal(res.commitsCount, 3)
  assert.equal(res.deduplicatedCommits, 1)
  assert.equal(res.insertions, 18)
  assert.equal(res.deletions, 3)

  const cappedPaths: string[] = []
  const cappedCollector = new WorktreeSpaceCollector(async (_cmd, args) => {
    const cIdx = args.indexOf('-C')
    const ws = cIdx >= 0 ? args[cIdx + 1] : ''
    if (args.includes('rev-parse')) {
      cappedPaths.push(ws)
      return { ok: true, stdout: 'true\n' }
    }
    return { ok: true, stdout: '' }
  })
  const capped = await cappedCollector.measureWindowChanges(paths, {
    sinceMs: base,
    untilMs: nowMs,
    includeUncommitted: false,
    attributionHint: 'worktree_window',
    maxPaths: 3,
    force: true,
  })
  assert.equal(cappedPaths.length, 3)
  assert.equal(capped.workspacesChecked, 3)
})

function makeHeavyFile(sessionId: string, cwd: string, startMs: number, endMs: number): ParsedSessionFile {
  const req: RequestRecord = {
    requestId: `req_${sessionId}_1`,
    provider: 'codex',
    sessionId,
    timestamp: startMs + 5_000,
    model: 'gpt-5',
    inputTokens: 180_000,
    outputTokens: 20_000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    durationMs: 3_000,
    durationKind: 'reported',
    contextUsed: 180_000,
    summary: 'work',
  }
  return {
    filePath: `/tmp/fixtures/${sessionId}.jsonl`,
    provider: 'codex',
    mtimeMs: endMs,
    size: 4096,
    offset: 4096,
    session: {
      provider: 'codex',
      sessionId,
      parentSessionId: null,
      orcaSessionId: null,
      title: `Session ${sessionId}`,
      cwd,
      branch: 'main',
      models: ['gpt-5'],
      contextWindow: 200_000,
      peakContextUsed: 180_000,
      transcriptBytes: 4096,
      artifactsBytes: 0,
      startedAt: startMs,
      endedAt: endMs,
      agentRole: null,
    },
    requests: [req],
    parseErrors: 0,
  }
}

function makeForkNumstatLines(): string {
  const lines = ['COMMIT:fork_sha_1']
  // 19 files summing to +5968 / -161
  lines.push('5000\t100\tsrc/core.ts')
  for (let i = 1; i <= 17; i++) {
    lines.push(`50\t3\tsrc/file${i}.ts`)
  }
  lines.push('118\t10\tsrc/tail.ts')
  // Shared commit present in both main and fork should deduplicate
  lines.push('COMMIT:shared_root_sha')
  return lines.join('\n') + '\n'
}

test('executeRetroQuery merges extraRepoPaths across run, session, and scope branches without losing external changes', async () => {
  assert.deepEqual(
    normalizeExtraRepoPaths([
      '  /ext/fork-a/  ',
      '',
      '   ',
      '/ext/fork-a',
      '/ext/fork-b/',
      '/ext/fork-c',
      '/ext/fork-d',
      '/ext/fork-e',
      '/ext/fork-f',
      '/ext/fork-g',
    ]),
    ['/ext/fork-a', '/ext/fork-b', '/ext/fork-c', '/ext/fork-d', '/ext/fork-e', '/ext/fork-f']
  )

  const merged = mergeWorkspacePathsWithExtra(
    ['/wt/1', '/wt/2', '/wt/3', '/wt/4', '/wt/5', '/wt/6', '/wt/7', '/wt/8', '/wt/9'],
    ['/ext/fork', '/wt/2'],
    8
  )
  assert.equal(merged.length, 9)
  assert.equal(merged[8], '/ext/fork')

  const base = Date.now() - 60_000
  const end = base + 30_000
  const mainRepo = '/repo/main'
  const forkRepo = '/repo/external-fork'
  const heavyFile = makeHeavyFile('sess_ext_1', mainRepo, base, end)
  const trackerSnap = new RuntimeTracker().snapshot()
  const snap: RunSnapshot = {
    run: { id: 'run_ext', objective: 'External fork work', created_at: base, updated_at: end },
    tasks: [
      { id: 't_ext', run_id: 'run_ext', task_title: 'Edit fork', status: 'completed', created_at: base, completed_at: end },
    ],
    workers: [
      {
        dispatchId: 'ctx_ext',
        taskId: 't_ext',
        runId: 'run_ext',
        projection: { workspace: { id: `p::${mainRepo}` }, provider: { id: 'codex' } },
      },
    ],
    dispatchesByTask: new Map([
      [
        't_ext',
        {
          id: 'ctx_ext',
          task_id: 't_ext',
          run_id: 'run_ext',
          assignee_orca_session_id: 'sess_ext_1',
          dispatched_at: base,
          completed_at: end,
        },
      ],
    ]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  const graph = buildRunGraph(snap, [heavyFile], trackerSnap, 'all', end + 10_000)

  const collector = new WorktreeSpaceCollector(async (_cmd, args) => {
    const cIdx = args.indexOf('-C')
    const ws = cIdx >= 0 ? args[cIdx + 1] : ''
    const joined = args.join(' ')
    if (joined.includes('rev-parse')) return { ok: true, stdout: 'true\n' }
    if (joined.includes('log')) {
      if (ws === forkRepo) return { ok: true, stdout: makeForkNumstatLines() }
      if (ws === mainRepo) return { ok: true, stdout: 'COMMIT:shared_root_sha\n' }
      return { ok: true, stdout: '' }
    }
    return { ok: true, stdout: '' }
  })

  const makeDeps = () => ({
    allFiles: [heavyFile],
    pricing: {},
    sessionLinks: new Map(),
    trackerSnapshot: trackerSnap,
    worktreeSpace: collector,
    defaultWorkspacePath: mainRepo,
    defaultHistoryDays: 14,
    indexedDays: 14,
    defaultLocale: 'en' as const,
    getRunGraph: async () => graph,
    resolveScopeMeta: () => ({
      scope: 'workspace' as const,
      selectedProjectId: null,
      selectedWorkspacePath: mainRepo,
      childWorktrees: [],
      projectRootPaths: [],
      excludeRootPaths: [],
    }),
    sampleContexts: async () => [],
    shortWorkspaceLabel: (p: string) => p.split('/').pop() || p,
  })

  const runRetro = await executeRetroQuery(
    { subjectType: 'run', runId: 'run_ext', extraRepoPaths: [` ${forkRepo}/ `], locale: 'en', force: true },
    makeDeps()
  )
  assert.equal(runRetro.codeOutput.filesChanged, 19)
  assert.equal(runRetro.codeOutput.insertions, 5968)
  assert.equal(runRetro.codeOutput.deletions, 161)
  assert.equal(runRetro.codeOutput.attribution, 'worktree_window')
  assert.equal(runRetro.codeOutput.deduplicatedCommits, 1)
  assert.deepEqual(runRetro.subject.workspacePaths, [mainRepo, forkRepo])
  assert.equal(runRetro.findings.some((f) => f.id === 'output_roi.zero_changes'), false)

  const scopeRetro = await executeRetroQuery(
    { subjectType: 'scope', scope: 'workspace', dateRange: '7d', extraRepoPaths: [forkRepo], locale: 'en', force: true },
    makeDeps()
  )
  assert.equal(scopeRetro.codeOutput.filesChanged, 19)
  assert.equal(scopeRetro.codeOutput.attribution, 'worktree_window')
  assert.deepEqual(scopeRetro.subject.workspacePaths, [mainRepo, forkRepo])
  assert.equal(scopeRetro.findings.some((f) => f.id === 'output_roi.zero_changes'), false)

  const sessRetro = await executeRetroQuery(
    { subjectType: 'session', sessionId: 'sess_ext_1', extraRepoPaths: [forkRepo], locale: 'en', force: true },
    makeDeps()
  )
  assert.equal(sessRetro.codeOutput.filesChanged, 19)
  assert.equal(sessRetro.codeOutput.attribution, 'worktree_window')
  assert.deepEqual(sessRetro.subject.workspacePaths, [mainRepo, forkRepo])

  // Run with 8 base worktrees + 6 extra repos keeps base cap at 6 and still checks all 6 extra repos (12 total)
  const manyWsGraph = {
    ...graph,
    tree: {
      ...graph.tree,
      children: Array.from({ length: 8 }, (_, i) => ({
        ...graph.tree,
        id: `task:t_${i}`,
        kind: 'task' as const,
        workspacePath: `/repo/base-${i + 1}`,
        children: [],
      })),
    },
  }
  const extraSix = Array.from({ length: 6 }, (_, i) => `/repo/extra-${i + 1}`)
  const seenMany: string[] = []
  const manyCollector = new WorktreeSpaceCollector(async (_cmd, args) => {
    const cIdx = args.indexOf('-C')
    const ws = cIdx >= 0 ? args[cIdx + 1] : ''
    if (args.includes('rev-parse')) {
      seenMany.push(ws)
      return { ok: true, stdout: 'true\n' }
    }
    return { ok: true, stdout: '' }
  })
  const manyRetro = await executeRetroQuery(
    { subjectType: 'run', runId: 'run_ext', extraRepoPaths: extraSix, locale: 'en', force: true },
    {
      ...makeDeps(),
      getRunGraph: async () => manyWsGraph,
      worktreeSpace: manyCollector,
    }
  )
  assert.equal(manyRetro.subject.workspacePaths.length, 12)
  assert.equal(seenMany.length, 12)
  for (const ep of extraSix) {
    assert.ok(seenMany.includes(ep), `Expected extra repo ${ep} to be checked`)
  }
})

test('InsighterService.getRunDetail attaches codeOutput only when extraRepoPaths is non-empty', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-run-extra-'))
  try {
    const mainRepo = '/repo/main'
    const forkRepo = '/repo/fork-out'
    const startIso = new Date(Date.now() - 60_000).toISOString()
    const endIso = new Date(Date.now() - 10_000).toISOString()
    let gitCalls = 0

    const mockCli = new OrcaCliCollector(async (args) => {
      if (args[1] === 'run-show') {
        return { ok: true, result: { run: { id: 'run_d1', objective: 'Detail extra repo', created_at: startIso, updated_at: endIso } } }
      }
      if (args[1] === 'task-list') {
        return { ok: true, result: { tasks: [{ id: 'task_d1', run_id: 'run_d1', task_title: 'Work', status: 'completed', created_at: startIso, completed_at: endIso }] } }
      }
      if (args[1] === 'worker-list') {
        return {
          ok: true,
          result: {
            workers: [{ dispatchId: 'ctx_d1', taskId: 'task_d1', runId: 'run_d1', projection: { workspace: { id: `p::${mainRepo}` }, provider: { id: 'codex' } } }],
            page: { hasMore: false, nextCursor: null },
          },
        }
      }
      if (args[1] === 'dispatch-show') {
        return { ok: true, result: { dispatch: { id: 'ctx_d1', task_id: 'task_d1', run_id: 'run_d1', dispatched_at: startIso, completed_at: endIso } } }
      }
      if (args[1] === 'gate-list') return { ok: true, result: { gates: [] } }
      return { ok: true, result: {} }
    })

    const mockSpace = new WorktreeSpaceCollector(async (_cmd, args) => {
      gitCalls++
      const cIdx = args.indexOf('-C')
      const ws = cIdx >= 0 ? args[cIdx + 1] : ''
      if (args.includes('rev-parse')) return { ok: true, stdout: 'true\n' }
      if (args.includes('log')) {
        if (ws === forkRepo) return { ok: true, stdout: makeForkNumstatLines() }
        if (ws === mainRepo) return { ok: true, stdout: 'COMMIT:shared_root_sha\n' }
      }
      return { ok: true, stdout: '' }
    })

    const svc = new InsighterService({
      roots: {
        codexDir: path.join(tmp, 'codex'),
        piDir: path.join(tmp, 'pi'),
        agyOrcaDir: path.join(tmp, 'agy'),
        agyGeminiDir: path.join(tmp, 'gem'),
      },
      cli: mockCli,
      worktreeSpace: mockSpace,
      defaultWorkspacePath: mainRepo,
      globalDataDir: null,
    })

    const withoutExtra = await svc.getRunDetail({ runId: 'run_d1' })
    assert.equal('codeOutput' in withoutExtra, false)
    assert.equal(gitCalls, 0)

    const withBlankExtra = await svc.getRunDetail({ runId: 'run_d1', extraRepoPaths: ['   ', ''] })
    assert.equal('codeOutput' in withBlankExtra, false)
    assert.equal(gitCalls, 0)

    const withExtra = await svc.getRunDetail({ runId: 'run_d1', extraRepoPaths: [forkRepo] })
    assert.ok(gitCalls > 0)
    assert.ok(withExtra.codeOutput)
    assert.equal(withExtra.codeOutput.filesChanged, 19)
    assert.equal(withExtra.codeOutput.insertions, 5968)
    assert.equal(withExtra.codeOutput.deletions, 161)
    assert.equal(withExtra.codeOutput.attribution, 'worktree_window')
    assert.equal(withExtra.codeOutput.deduplicatedCommits, 1)
    assert.equal(withExtra.codeOutput.tokensPer100Lines, null)

    // buildRunDetailResponse omits codeOutput when absent
    const fakeGraph = await svc.getRunGraph({ runId: 'run_d1', includeGraph: true })
    const built = buildRunDetailResponse(fakeGraph as Parameters<typeof buildRunDetailResponse>[0], {
      codeOutput: withExtra.codeOutput,
    })
    assert.equal(built.codeOutput?.filesChanged, 19)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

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

test('MCP insight_run/insight_retro and CLI run/retro accept and forward extraRepoPaths', async () => {
  assert.equal(MCP_TOOLS.length, 11)
  for (const toolName of ['insight_run', 'insight_retro']) {
    const tool = MCP_TOOLS.find((t) => t.name === toolName)
    assert.ok(tool, `Expected tool ${toolName}`)
    assert.ok(tool.description.includes('extraRepoPaths'), `Expected ${toolName} description to mention extraRepoPaths`)
    const props = (tool.inputSchema as { properties: Record<string, unknown> }).properties
    assert.deepEqual(props.extraRepoPaths, { type: 'array', items: { type: 'string' } })
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-mcp-cli-extra-'))
  try {
    const mainRepo = '/repo/main'
    const forkRepo = '/repo/fork-ext'
    const emptyRepo = '/repo/empty'
    const startIso = new Date(Date.now() - 60_000).toISOString()
    const endIso = new Date(Date.now() - 10_000).toISOString()
    const codexDir = path.join(tmp, 'codex')
    fs.mkdirSync(codexDir, { recursive: true })
    const logLines = [
      JSON.stringify({ timestamp: startIso, type: 'session_meta', payload: { id: 'sess_mc1', cwd: mainRepo } }),
      JSON.stringify({ timestamp: startIso, type: 'turn_context', payload: { model: 'gpt-5', cwd: mainRepo } }),
      JSON.stringify({
        timestamp: endIso,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 200_000,
            total_token_usage: { input_tokens: 180_000, cached_input_tokens: 0, output_tokens: 20_000, reasoning_output_tokens: 0, total_tokens: 200_000 },
            last_token_usage: { input_tokens: 180_000, cached_input_tokens: 0, output_tokens: 20_000, reasoning_output_tokens: 0, total_tokens: 200_000 },
          },
        },
      }),
    ]
    fs.writeFileSync(path.join(codexDir, 'c.jsonl'), logLines.join('\n') + '\n', 'utf8')

    const mockCli = new OrcaCliCollector(async (args) => {
      if (args[1] === 'run-list') {
        return { ok: true, result: { runs: [{ id: 'run_mc1', objective: 'MC Run', created_at: startIso, updated_at: endIso }], nextCursor: null } }
      }
      if (args[1] === 'run-show') {
        return { ok: true, result: { run: { id: 'run_mc1', objective: 'MC Run', created_at: startIso, updated_at: endIso } } }
      }
      if (args[1] === 'task-list') {
        return { ok: true, result: { tasks: [{ id: 't_mc1', run_id: 'run_mc1', task_title: 'Task', status: 'completed', created_at: startIso, completed_at: endIso }] } }
      }
      if (args[1] === 'worker-list') {
        return {
          ok: true,
          result: {
            workers: [{ dispatchId: 'ctx_mc1', taskId: 't_mc1', runId: 'run_mc1', projection: { workspace: { id: `p::${mainRepo}` }, provider: { id: 'codex' } } }],
            page: { hasMore: false, nextCursor: null },
          },
        }
      }
      if (args[1] === 'dispatch-show') {
        return { ok: true, result: { dispatch: { id: 'ctx_mc1', task_id: 't_mc1', run_id: 'run_mc1', assignee_orca_session_id: 'sess_mc1', dispatched_at: startIso, completed_at: endIso } } }
      }
      if (args[1] === 'gate-list') return { ok: true, result: { gates: [] } }
      return { ok: true, result: {} }
    })

    const mockSpace = new WorktreeSpaceCollector(async (_cmd, args) => {
      const cIdx = args.indexOf('-C')
      const ws = cIdx >= 0 ? args[cIdx + 1] : ''
      if (args.includes('rev-parse')) return { ok: true, stdout: 'true\n' }
      if (args.includes('log')) {
        if (ws === forkRepo) return { ok: true, stdout: makeForkNumstatLines() }
        if (ws === mainRepo) return { ok: true, stdout: 'COMMIT:shared_root_sha\n' }
      }
      return { ok: true, stdout: '' }
    })

    const svc = new InsighterService({
      roots: { codexDir, piDir: path.join(tmp, 'pi'), agyOrcaDir: path.join(tmp, 'agy'), agyGeminiDir: path.join(tmp, 'gem') },
      cli: mockCli,
      worktreeSpace: mockSpace,
      defaultWorkspacePath: mainRepo,
      globalDataDir: null,
    })

    const mcp = createMcpDispatcher(svc)
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      const r = res?.result as { content: Array<{ text: string }>; isError: boolean }
      assert.equal(r.isError, false, r.content[0].text)
      const data = JSON.parse(r.content[0].text)
      assertNoUndefined(data)
      return data
    }

    const runNoExtra = await call('insight_run', { runId: 'run_mc1' })
    assert.equal('codeOutput' in runNoExtra, false)

    const runWithExtra = await call('insight_run', { runId: 'run_mc1', extraRepoPaths: [` ${forkRepo} `, ''] })
    assert.equal(runWithExtra.codeOutput.filesChanged, 19)
    assert.equal(runWithExtra.codeOutput.insertions, 5968)
    assert.equal(runWithExtra.codeOutput.deletions, 161)
    assert.equal(runWithExtra.codeOutput.attribution, 'worktree_window')

    const retroWithExtra = await call('insight_retro', {
      subjectType: 'run',
      runId: 'run_mc1',
      extraRepoPaths: [` ${forkRepo} `, '  '],
      locale: 'en',
      force: true,
    })
    assert.equal(retroWithExtra.codeOutput.filesChanged, 19)
    assert.equal(retroWithExtra.codeOutput.attribution, 'worktree_window')
    assert.equal(runWithExtra.codeOutput.tokensPer100Lines, Math.round((200_000 / (5968 + 161)) * 100))
    assert.equal(runWithExtra.codeOutput.tokensPer100Lines, retroWithExtra.codeOutput.tokensPer100Lines)
    assert.equal(retroWithExtra.findings.some((f: { id: string }) => f.id === 'output_roi.zero_changes'), false)

    const cliRetro = await runCli(
      ['retro', '--type', 'run', '--run', 'run_mc1', '--extra-repos', `${forkRepo},${emptyRepo}`, '--lang', 'en', '--force'],
      { service: svc }
    )
    assert.equal(cliRetro.exitCode, 0)
    assert.match(cliRetro.stdout, /code: files=19 \(\+5968\/-161\) commits=2 \[worktree_window\]/)

    const cliRunText = await runCli(
      ['run', 'run_mc1', '--extra-repo', forkRepo, '--extra-repo', emptyRepo, '--force'],
      { service: svc }
    )
    assert.equal(cliRunText.exitCode, 0)
    assert.match(cliRunText.stdout, /code: files=19 \(\+5968\/-161\) commits=2 \[worktree_window\]/)

    const cliRunAlias = await runCli(
      ['run', 'run_mc1', '--extra-repo-paths', `${forkRepo},${emptyRepo}`, '--json', '--force'],
      { service: svc }
    )
    assert.equal(cliRunAlias.exitCode, 0)
    const cliRunJson = JSON.parse(cliRunAlias.stdout)
    assert.equal(cliRunJson.codeOutput.filesChanged, 19)
    assertNoUndefined(cliRunJson)

    const help = await runCli(['help'])
    assert.match(help.stdout, /--extra-repos/)
    assert.match(help.stdout, /--extra-repo/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
