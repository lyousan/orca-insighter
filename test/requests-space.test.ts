import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import type { ParsedSessionFile } from '../src/domain/model'
import { decodeCursor, encodeCursor, queryRequests, querySessions } from '../src/domain/requests'
import {
  buildChangeTree,
  classifyChangedFile,
  parseDuDepthOutput,
  parseDuSkBytes,
  parseGitNumstat,
  parseGitShortstat,
  WorktreeSpaceCollector,
} from '../src/worker/collectors/worktree-space'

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

test('cursor encode/decode handles valid, invalid, negative, and null values', () => {
  assert.equal(decodeCursor(null), 0)
  assert.equal(decodeCursor(undefined), 0)
  assert.equal(decodeCursor('not-valid-base64!!!'), 0)
  assert.equal(decodeCursor(Buffer.from('{"o":-5}').toString('base64url')), 0)
  assert.equal(decodeCursor(encodeCursor(0)), 0)
  assert.equal(decodeCursor(encodeCursor(100)), 100)
})

test('queryRequests and querySessions paginate, sort, filter by sessionId, and emit per-session contextCurve', () => {
  const now = Date.parse('2026-12-23T06:00:00Z')
  const makeReqs = (sessionId: string, provider: 'codex' | 'pi', count: number, baseOffset: number) =>
    Array.from({ length: count }, (_, i) => {
      const idx = baseOffset + i
      const isSpike = idx === 75
      return {
        requestId: `${provider}:${sessionId}:${i}`,
        provider,
        sessionId,
        timestamp: now - (120 - idx) * 1000,
        model: provider === 'pi' ? 'deepseek-v4.1-flash' : 'gpt-5',
        inputTokens: 1000 + idx * 10,
        outputTokens: 200,
        cacheReadTokens: 500,
        cacheWriteTokens: 100,
        reasoningTokens: 0,
        durationMs: 1000 + i * 250,
        durationKind: 'reported' as const,
        contextUsed: isSpike ? 180_000 : 10_000 + i * 100,
        summary: `${provider}:step`,
      }
    })

  const files: ParsedSessionFile[] = [
    {
      filePath: '/tmp/c.jsonl',
      provider: 'codex',
      mtimeMs: now,
      size: 1000,
      byteOffset: 1000,
      parseErrors: 0,
      session: {
        provider: 'codex',
        sessionId: 'sess_parent',
        parentSessionId: null,
        cwd: '/workspace/demo',
        branch: 'main',
        models: ['gpt-5'],
        contextWindow: 200_000,
        peakContextUsed: 180_000,
        transcriptBytes: 1000,
        artifactsBytes: 0,
        startedAt: now - 120_000,
        endedAt: now,
      },
      requests: makeReqs('sess_parent', 'codex', 80, 0),
    },
    {
      filePath: '/tmp/p.jsonl',
      provider: 'pi',
      mtimeMs: now,
      size: 1000,
      byteOffset: 1000,
      parseErrors: 0,
      session: {
        provider: 'pi',
        sessionId: 'sess_child',
        parentSessionId: 'sess_parent',
        cwd: '/workspace/demo',
        branch: 'main',
        models: ['deepseek-v4.1-flash'],
        contextWindow: 100_000,
        peakContextUsed: 20_000,
        transcriptBytes: 1000,
        artifactsBytes: 0,
        startedAt: now - 40_000,
        endedAt: now,
      },
      requests: makeReqs('sess_child', 'pi', 40, 80),
    },
  ]

  const meta = { historyDays: 14, activeWorkspacePath: '/workspace/demo' }
  const p1 = queryRequests(files, { scope: 'all', sort: 'time_desc', limit: 50 }, meta, now)
  assert.equal(p1.totalMatched, 120)
  assert.equal(p1.items.length, 50)
  assert.equal(p1.hasMore, true)
  assert.ok(p1.nextCursor)
  assert.ok(p1.items[0].cacheHitRate !== null && p1.items[0].cacheHitRate > 0)
  assert.equal('costUsd' in p1.items[0], false)
  assert.ok(Buffer.byteLength(JSON.stringify(p1), 'utf8') < 100_000)
  assertNoUndefined(p1)

  const p2 = queryRequests(files, { scope: 'all', sort: 'time_desc', limit: 50, cursor: p1.nextCursor }, meta, now)
  assert.equal(p2.items.length, 50)
  const p3 = queryRequests(files, { scope: 'all', sort: 'time_desc', limit: 50, cursor: p2.nextCursor }, meta, now)
  assert.equal(p3.items.length, 20)
  assert.equal(p3.hasMore, false)

  const bySingleSession = queryRequests(files, { sessionId: 'sess_child', limit: 100 }, meta, now)
  assert.equal(bySingleSession.totalMatched, 40)

  const byTokens = queryRequests(files, { scope: 'all', sort: 'tokens_desc', limit: 5 }, meta, now)
  assert.ok(byTokens.items[0].totalTokens >= byTokens.items[1].totalTokens)

  const byDuration = queryRequests(files, { scope: 'all', sort: 'duration_desc', limit: 5 }, meta, now)
  assert.ok((byDuration.items[0].durationMs ?? 0) >= (byDuration.items[1].durationMs ?? 0))

  const bySpike = queryRequests(files, { scope: 'all', sort: 'context_spike', limit: 3 }, meta, now)
  assert.equal(bySpike.items[0].contextUsed, 180_000)

  const drill = queryRequests(files, { sessionIds: ['sess_parent'], limit: 10 }, meta, now)
  assert.equal(drill.totalMatched, 80)
  assert.deepEqual(drill.items[0].childSessionIds, ['sess_child'])

  // querySessions across all 4 sorts + per-session contextCurve cap (24 pts)
  const sTime = querySessions(files, { scope: 'all', sort: 'time_desc' }, meta, now)
  assert.equal(sTime.totalMatched, 2)
  assert.equal(sTime.items[0].sessionId, 'sess_child')
  assert.equal(sTime.items[1].contextCurve.length, 24)
  assert.deepEqual(sTime.items[1].childSessionIds, ['sess_child'])
  assert.ok(sTime.items[1].cacheHitRate !== null && sTime.items[1].cacheHitRate > 0)
  assert.equal(sTime.items[0].status, 'active')
  assert.equal(sTime.statusCounts.active, 2)
  assert.equal(sTime.confidenceCounts.unlinked, 2)
  assertNoUndefined(sTime)

  // Test status & confidence filters plus counts preservation
  files[1].session.lastStatus = 'error'
  files[0].mtimeMs = now - 600_000
  const sWithStatuses = querySessions(
    files,
    { scope: 'all', status: 'error' },
    {
      ...meta,
      sessionLinks: new Map([
        ['sess_parent', { dispatchId: 'd1', taskId: 't1', runId: 'r1', confidence: 'exact', linkSource: 'hook_prompt' }],
      ]),
    },
    now
  )
  assert.equal(sWithStatuses.totalMatched, 1)
  assert.equal(sWithStatuses.items[0].sessionId, 'sess_child')
  assert.equal(sWithStatuses.items[0].status, 'error')
  assert.equal(sWithStatuses.statusCounts.completed, 1)
  assert.equal(sWithStatuses.statusCounts.error, 1)
  assert.equal(sWithStatuses.confidenceCounts.exact, 1)
  assert.equal(sWithStatuses.confidenceCounts.unlinked, 1)

  const sExact = querySessions(
    files,
    { scope: 'all', confidence: 'exact' },
    {
      ...meta,
      sessionLinks: new Map([
        ['sess_parent', { dispatchId: 'd1', taskId: 't1', runId: 'r1', confidence: 'exact', linkSource: 'hook_prompt' }],
      ]),
    },
    now
  )
  assert.equal(sExact.totalMatched, 1)
  assert.equal(sExact.items[0].sessionId, 'sess_parent')

  // Multi-select array filters for agents, statuses, and confidences
  const sMulti = querySessions(
    files,
    {
      scope: 'all',
      agents: ['codex', 'pi'],
      statuses: ['completed', 'error'],
      confidences: ['exact', 'unlinked'],
    },
    {
      ...meta,
      sessionLinks: new Map([
        ['sess_parent', { dispatchId: 'd1', taskId: 't1', runId: 'r1', confidence: 'exact', linkSource: 'hook_prompt' }],
      ]),
    },
    now
  )
  assert.equal(sMulti.totalMatched, 2)

  const rMultiAgent = queryRequests(files, { scope: 'all', agents: ['pi'], limit: 100 }, meta, now)
  assert.equal(rMultiAgent.totalMatched, 40)
  assert.equal(rMultiAgent.items[0].provider, 'pi')

  const sTok = querySessions(files, { scope: 'all', sort: 'tokens_desc' }, meta, now)
  assert.equal(sTok.items[0].sessionId, 'sess_parent')

  const sCtx = querySessions(files, { scope: 'all', sort: 'context_peak' }, meta, now)
  assert.equal(sCtx.items[0].sessionId, 'sess_parent')
  assert.equal(sCtx.items[0].peakContextUsed, 180_000)
  assert.equal(sCtx.items[0].peakContextPct, 90)

  const sReq = querySessions(files, { scope: 'all', sort: 'requests_desc' }, meta, now)
  assert.equal(sReq.items[0].requestCount, 80)

  // Verify tokensPerSec calculation (reported, bounded step_delta, null duration, zero output) and session title DTO
  files[0].session.title = 'Parent title check'
  const edgeFile: ParsedSessionFile = {
    ...files[0],
    filePath: '/tmp/edge.jsonl',
    session: { ...files[0].session, sessionId: 'sess_edge', title: null },
    requests: [
      { ...files[0].requests[0], requestId: 'e_rep', sessionId: 'sess_edge', outputTokens: 250, durationMs: 5000, durationKind: 'reported' },
      { ...files[0].requests[0], requestId: 'e_cap', sessionId: 'sess_edge', outputTokens: 240, durationMs: 500_000, durationKind: 'step_delta' },
      { ...files[0].requests[0], requestId: 'e_nodur', sessionId: 'sess_edge', outputTokens: 100, durationMs: null, durationKind: 'wall_clock' },
      { ...files[0].requests[0], requestId: 'e_noout', sessionId: 'sess_edge', outputTokens: 0, durationMs: 2000, durationKind: 'reported' },
    ],
  }
  const edgeReqs = queryRequests([edgeFile], { scope: 'all', limit: 10 }, meta, now)
  const byReqId = new Map(edgeReqs.items.map((r) => [r.requestId, r]))
  assert.equal(byReqId.get('e_rep')?.tokensPerSec, 50)
  assert.equal(byReqId.get('e_cap')?.tokensPerSec, 2) // 240 / 120s
  assert.equal(byReqId.get('e_nodur')?.tokensPerSec, null)
  assert.equal(byReqId.get('e_noout')?.tokensPerSec, null)
  assertNoUndefined(edgeReqs)

  const titledSessions = querySessions([files[0], edgeFile], { scope: 'all' }, meta, now)
  assert.equal(titledSessions.items.find((s) => s.sessionId === 'sess_parent')?.title, 'Parent title check')
  assert.equal(titledSessions.items.find((s) => s.sessionId === 'sess_edge')?.title, null)
  assertNoUndefined(titledSessions)

  // Verify session health signals & rework/retry link counts propagate to SessionSummaryDto
  const sigFile: ParsedSessionFile = {
    ...files[0],
    filePath: '/tmp/sig.jsonl',
    session: {
      ...files[0].session,
      sessionId: 'sess_sig',
      agentRole: 'implementer',
      signals: {
        abortedCount: 1,
        errorCount: 2,
        toolErrorCount: 4,
        consecutiveToolErrorMax: 3,
        compactionCount: 2,
      },
    },
  }
  const sigRes = querySessions(
    [sigFile],
    { scope: 'all' },
    {
      ...meta,
      sessionLinks: new Map([
        ['sess_sig', { dispatchId: 'ctx_1', taskId: 'task_1', runId: 'run_1', confidence: 'exact', linkSource: 'hook_prompt', reworkCount: 2, retryCount: 1 }],
      ]),
    },
    now
  )
  const sigItem = sigRes.items[0]
  assert.equal(sigItem.agentRole, 'implementer')
  assert.equal(sigItem.toolErrorCount, 4)
  assert.equal(sigItem.consecutiveToolErrorMax, 3)
  assert.equal(sigItem.compactionCount, 2)
  assert.equal(sigItem.abortedCount, 1)
  assert.equal(sigItem.errorCount, 2)
  assert.equal(sigItem.reworkCount, 2)
  assert.equal(sigItem.retryCount, 1)
  assertNoUndefined(sigRes)
})

test('queryRequests supports knownRevision unchanged/delta/reset fast paths and offset pagination', () => {
  const now = Date.parse('2026-12-23T06:00:00Z')
  const files: ParsedSessionFile[] = [
    {
      filePath: '/tmp/delta-c.jsonl',
      provider: 'codex',
      mtimeMs: now,
      size: 2000,
      byteOffset: 2000,
      parseErrors: 0,
      session: {
        provider: 'codex',
        sessionId: 'sess_delta',
        parentSessionId: null,
        cwd: '/workspace/demo',
        branch: 'main',
        models: ['gpt-5'],
        contextWindow: 200_000,
        peakContextUsed: 50_000,
        transcriptBytes: 2000,
        artifactsBytes: 0,
        startedAt: now - 60_000,
        endedAt: now,
      },
      requests: Array.from({ length: 6 }, (_, i) => ({
        requestId: `codex:sess_delta:${i + 1}`,
        provider: 'codex' as const,
        sessionId: 'sess_delta',
        timestamp: now - (6 - i) * 5_000,
        model: 'gpt-5',
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 500,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: 2000,
        durationKind: 'reported' as const,
        contextUsed: (i + 1) * 10_000,
        summary: 'codex:token_count',
      })),
    },
  ]

  const baseMeta = { historyDays: 14, activeWorkspacePath: '/workspace/demo', revision: 5 }

  // unchanged fast path
  const unchanged = queryRequests(
    files,
    { scope: 'all', knownRevision: 5, sort: 'time_desc', limit: 50 },
    { ...baseMeta, delta: { kind: 'unchanged' } },
    now
  )
  assert.equal(unchanged.unchanged, true)
  assert.equal(unchanged.mode, 'delta')
  assert.equal(unchanged.revision, 5)
  assert.deepEqual(unchanged.items, [])
  assertNoUndefined(unchanged)

  // delta fast path: only last 2 items appended (startIndex = 4)
  const full = queryRequests(files, { scope: 'all', sort: 'time_desc', limit: 50 }, baseMeta, now)
  const deltaRes = queryRequests(
    files,
    { scope: 'all', knownRevision: 4, sort: 'time_desc', limit: 50 },
    { ...baseMeta, delta: { kind: 'delta', fileStartIndices: new Map([['/tmp/delta-c.jsonl', 4]]) } },
    now
  )
  assert.equal(deltaRes.unchanged, false)
  assert.equal(deltaRes.mode, 'delta')
  assert.equal(deltaRes.revision, 5)
  assert.equal(deltaRes.totalMatched, 6)
  assert.equal(deltaRes.items.length, 2)
  assert.deepEqual(
    deltaRes.items.map((r) => [r.requestId, r.contextDelta]),
    full.items.slice(0, 2).map((r) => [r.requestId, r.contextDelta])
  )
  assertNoUndefined(deltaRes)

  // reset falls back to full mode
  const resetRes = queryRequests(
    files,
    { scope: 'all', knownRevision: 1, sort: 'time_desc', limit: 50 },
    { ...baseMeta, delta: { kind: 'reset' } },
    now
  )
  assert.equal(resetRes.unchanged, false)
  assert.equal(resetRes.mode, 'full')
  assert.equal(resetRes.items.length, 6)
  assertNoUndefined(resetRes)

  // offset pagination matches cursor pagination
  const byCursor = queryRequests(files, { scope: 'all', sort: 'time_desc', limit: 2, cursor: encodeCursor(2) }, baseMeta, now)
  const byOffset = queryRequests(files, { scope: 'all', sort: 'time_desc', limit: 2, offset: 2 }, baseMeta, now)
  assert.deepEqual(byOffset.items, byCursor.items)
  assert.equal(byOffset.nextCursor, byCursor.nextCursor)
  assert.equal(byOffset.hasMore, byCursor.hasMore)
  assertNoUndefined(byOffset)
})

test('WorktreeSpaceCollector skips df completely, tracks disk/diff history deltas, dedupes in-flight du, and roundtrips history', async () => {
  assert.deepEqual(parseGitShortstat(' 3 files changed, 42 insertions(+), 7 deletions(-)\n'), {
    files: 3,
    insertions: 42,
    deletions: 7,
  })
  assert.equal(parseDuSkBytes('12345\t/workspace/demo\n'), 12345 * 1024)

  const commands: string[] = []
  let duValueKb = 5120
  let insertions = 10
  let filesChanged = 2

  const collector = new WorktreeSpaceCollector(async (cmd, args) => {
    commands.push(cmd)
    if (cmd === 'du') {
      await new Promise((r) => setTimeout(r, 15))
      return { ok: true, stdout: `${duValueKb}\t/workspace/demo\n` }
    }
    if (args.includes('rev-parse')) return { ok: true, stdout: 'feat/p3\n' }
    if (args.includes('--cached')) return { ok: true, stdout: ' 1 file changed, 5 insertions(+)\n' }
    if (args.includes('--shortstat')) return { ok: true, stdout: ` ${filesChanged} files changed, ${insertions} insertions(+), 3 deletions(-)\n` }
    if (args.includes('--porcelain')) {
      const lines = Array.from({ length: filesChanged }, (_, i) => ` M f${i}.ts`).concat(['?? u1.ts'])
      return { ok: true, stdout: lines.join('\n') + '\n' }
    }
    return { ok: false, stdout: '' }
  })

  const diffOnly = await collector.measure('/workspace/demo', { includeDisk: false, pollIntervalSec: 45 })
  assert.equal(commands.includes('df'), false)
  assert.equal(commands.includes('du'), false)
  assert.equal(diffOnly.isGitRepo, true)
  assert.equal(diffOnly.pollIntervalSec, 45)
  assert.equal(diffOnly.diskBytes, null)
  assert.equal('volumeAvailBytes' in diffOnly, false)
  assert.equal(diffOnly.history.length, 0)
  assertNoUndefined(diffOnly)

  // Concurrent includeDisk calls should share one in-flight `du` invocation
  const [d1, d2] = await Promise.all([
    collector.measure('/workspace/demo', { includeDisk: true }),
    collector.measure('/workspace/demo', { includeDisk: true }),
  ])
  assert.equal(commands.includes('df'), false)
  assert.equal(commands.filter((c) => c === 'du').length, 1)
  assert.equal(d1.diskBytes, 5120 * 1024)
  assert.equal(d2.diskBytes, 5120 * 1024)
  assert.equal(d1.history.length, 1)
  assert.equal(d1.diskDeltaBytes, null)
  assert.equal(d1.diskSessionDeltaBytes, 0)

  // Second sample with changed disk + git lines computes deltas
  duValueKb = 6144
  insertions = 25
  filesChanged = 4
  const s2 = await collector.measure('/workspace/demo', { includeDisk: true, force: true })
  assert.equal(s2.history.length, 2)
  assert.equal(s2.diskBytes, 6144 * 1024)
  assert.equal(s2.diskDeltaBytes, 1024 * 1024)
  assert.equal(s2.diskSessionDeltaBytes, 1024 * 1024)
  assert.equal(s2.filesChangedDelta, 2)
  assert.equal(s2.linesDelta, 15)
  assertNoUndefined(s2)

  // Subsequent diff-only refresh preserves history & diskBytes without running du
  const duBefore = commands.filter((c) => c === 'du').length
  const refreshed = await collector.measure('/workspace/demo', { includeDisk: false, force: true })
  assert.equal(commands.filter((c) => c === 'du').length, duBefore)
  assert.equal(refreshed.diskBytes, 6144 * 1024)
  assert.equal(refreshed.history.length, 2)

  // History export/import roundtrip
  const exported = collector.exportHistory()
  const restored = new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '', error: 'not a git repository' }))
  restored.importHistory(exported)
  const ng = await restored.measure('/workspace/demo', { includeDisk: false })
  assert.equal(ng.isGitRepo, false)
  assert.equal(ng.diskBytes, 6144 * 1024)
  assert.equal(ng.history.length, 2)
  assert.ok(ng.warning)
  assertNoUndefined(ng)

  // Multi-line du -d 2 -k produces 2-level diskBreakdown
  const sampleDu = [
    '400\t/workspace/demo/src/panel',
    '100\t/workspace/demo/src/worker',
    '600\t/workspace/demo/src',
    '300\t/workspace/demo/.git/objects',
    '320\t/workspace/demo/.git',
    '1000\t/workspace/demo',
  ].join('\n')
  const parsedDu = parseDuDepthOutput(sampleDu, '/workspace/demo')
  assert.equal(parsedDu.totalBytes, 1000 * 1024)
  assert.equal(parsedDu.dirBytesByRel.get('src/panel'), 400 * 1024)

  const multiDuCollector = new WorktreeSpaceCollector(async (cmd, args) => {
    if (cmd === 'du' && args.includes('-d')) return { ok: true, stdout: sampleDu }
    return { ok: false, stdout: '' }
  })
  const multiRes = await multiDuCollector.measure('/workspace/demo', { includeDisk: true })
  assert.equal(multiRes.diskBytes, 1000 * 1024)
  assert.equal(multiRes.diskBreakdown.length, 2)
  assert.equal(multiRes.diskBreakdown[0].name, 'src')
  assert.ok(multiRes.diskBreakdown[0].children.some((c) => c.name === 'panel'))
  assert.ok(multiRes.diskBreakdown[0].children.some((c) => c.name === '直接文件'))
  assertNoUndefined(multiRes)

  // Fallback to du -sk when du -d 2 -k fails
  const fbCollector = new WorktreeSpaceCollector(async (cmd, args) => {
    if (cmd === 'du' && args.includes('-d')) return { ok: false, stdout: '', error: 'unsupported flag' }
    if (cmd === 'du' && args.includes('-sk')) return { ok: true, stdout: '512\t/workspace/demo\n' }
    return { ok: false, stdout: '' }
  })
  const fbRes = await fbCollector.measure('/workspace/demo', { includeDisk: true })
  assert.equal(fbRes.diskBytes, 512 * 1024)
  assert.deepEqual(fbRes.diskBreakdown, [])
  assertNoUndefined(fbRes)
})

test('WorktreeSpaceCollector classifies source/test/doc changes across staged, unstaged, renamed, binary, and untracked files', async () => {
  assert.equal(classifyChangedFile('src/worker/index.ts'), 'source')
  assert.equal(classifyChangedFile('test/requests-space.test.ts'), 'test')
  assert.equal(classifyChangedFile('src/foo/bar.spec.tsx'), 'test')
  assert.equal(classifyChangedFile('src/__tests__/a.ts'), 'test')
  assert.equal(classifyChangedFile('py/test_runner.py'), 'test')
  assert.equal(classifyChangedFile('java/OrderTests.java'), 'test')
  assert.equal(classifyChangedFile('docs/prd.md'), 'doc')
  assert.equal(classifyChangedFile('README.md'), 'doc')
  assert.equal(classifyChangedFile('LICENSE'), 'doc')
  assert.equal(classifyChangedFile('src/{old => new}/app.ts'), 'source')
  assert.equal(classifyChangedFile('old.md => docs/new.md'), 'doc')

  const numstatOut = [
    '10\t2\tsrc/app.ts',
    '4\t1\tsrc/{old => new}/util.ts',
    '20\t5\ttest/app.test.ts',
    '-\t-\tassets/logo.png',
    '8\t2\tREADME.md',
    ' 4 files changed, 42 insertions(+), 10 deletions(-)',
  ].join('\n')
  const parsed = parseGitNumstat(numstatOut)
  assert.equal(parsed.length, 5)
  assert.deepEqual(parsed[1], { path: 'src/new/util.ts', insertions: 4, deletions: 1 })
  assert.deepEqual(parsed[3], { path: 'assets/logo.png', insertions: 0, deletions: 0 })

  const collector = new WorktreeSpaceCollector(async (_cmd, args) => {
    if (args.includes('rev-parse')) return { ok: true, stdout: 'feat/cd\n' }
    if (args.includes('--cached')) {
      return {
        ok: true,
        stdout: ['5\t1\tsrc/app.ts', '3\t0\tdocs/guide.txt', ' 2 files changed, 8 insertions(+), 1 deletion(-)'].join('\n') + '\n',
      }
    }
    if (args.includes('--numstat')) {
      return {
        ok: true,
        stdout: [numstatOut].join('\n') + '\n',
      }
    }
    if (args.includes('--porcelain')) {
      return {
        ok: true,
        stdout: [
          'MM src/app.ts',
          'R  src/old/util.ts -> src/new/util.ts',
          'M  test/app.test.ts',
          'M  README.md',
          'M  assets/logo.png',
          'A  docs/guide.txt',
          '?? notes/todo.md',
          '?? tests/e2e/login.ts',
        ].join('\n') + '\n',
      }
    }
    return { ok: false, stdout: '' }
  })

  const res = await collector.measure('/workspace/demo', { includeDisk: false })
  assert.equal(res.isGitRepo, true)
  assert.equal(res.changeBreakdown.length, 3)
  assert.deepEqual(
    res.changeBreakdown.map((c) => c.key),
    ['source', 'test', 'doc']
  )
  const byKey = new Map(res.changeBreakdown.map((c) => [c.key, c]))
  // source: src/app.ts (10+5, 2+1), src/new/util.ts (4,1), assets/logo.png (0,0) => 3 files, +19/-4 = 23 lines
  assert.deepEqual(byKey.get('source'), { key: 'source', files: 3, insertions: 19, deletions: 4, lines: 23, sharePct: 37.7 })
  // test: test/app.test.ts (20,5), tests/e2e/login.ts (0,0) => 2 files, +20/-5 = 25 lines
  assert.deepEqual(byKey.get('test'), { key: 'test', files: 2, insertions: 20, deletions: 5, lines: 25, sharePct: 41 })
  // doc: README.md (8,2), docs/guide.txt (3,0), notes/todo.md (0,0) => 3 files, +11/-2 = 13 lines
  assert.deepEqual(byKey.get('doc'), { key: 'doc', files: 3, insertions: 11, deletions: 2, lines: 13, sharePct: 21.3 })
  assertNoUndefined(res)

  // Cache hit returns cloned breakdown (mutating returned copy doesn't corrupt cache)
  res.changeBreakdown[0].files = 999
  const resCached = await collector.measure('/workspace/demo', { includeDisk: false })
  assert.equal(resCached.changeBreakdown[0].files, 3)

  // Untracked-only workspace falls back to file-count sharePct
  const untrackedOnly = new WorktreeSpaceCollector(async (_cmd, args) => {
    if (args.includes('rev-parse')) return { ok: true, stdout: 'main\n' }
    if (args.includes('--numstat')) return { ok: true, stdout: '' }
    if (args.includes('--porcelain')) {
      return { ok: true, stdout: '?? src/a.ts\n?? src/b.ts\n?? README.md\n?? test/a.test.ts\n' }
    }
    return { ok: false, stdout: '' }
  })
  const uRes = await untrackedOnly.measure('/workspace/u', { includeDisk: false })
  assert.deepEqual(
    uRes.changeBreakdown.map((c) => [c.key, c.files, c.sharePct]),
    [
      ['source', 2, 50],
      ['test', 1, 25],
      ['doc', 1, 25],
    ]
  )
  assertNoUndefined(uRes)
})

test('buildChangeTree groups changed files by depth-2 directory, merges tails, counts untracked text lines, and preserves cache immutability', async () => {
  const fileLineMap = new Map([
    ['src/panel/index.html', { insertions: 40, deletions: 10 }],
    ['src/panel/styles.css', { insertions: 10, deletions: 0 }],
    ['src/worker/collectors/worktree-space.ts', { insertions: 30, deletions: 5 }],
    ['src/worker/collectors/helper.test.ts', { insertions: 10, deletions: 5 }],
    ['src/protocol.ts', { insertions: 20, deletions: 0 }],
    ['README.md', { insertions: 8, deletions: 2 }],
    ['assets/logo.png', { insertions: 0, deletions: 0 }],
  ])
  const untrackedLines = new Map([['docs/notes.txt', 15]])
  const tree = buildChangeTree(
    fileLineMap,
    ['src/panel/index.html', 'assets/logo.png'],
    ['docs/notes.txt'],
    untrackedLines
  )
  assertNoUndefined(tree)
  assert.equal(tree[0].name, 'src/panel')
  assert.equal(tree[0].kind, 'dir')
  assert.equal(tree[0].category, 'source')
  assert.equal(tree[0].lines, 60)
  assert.deepEqual(
    tree[0].children.map((c) => c.name),
    ['index.html', 'styles.css']
  )

  const workerGroup = tree.find((n) => n.relPath === 'src/worker')
  assert.ok(workerGroup)
  assert.equal(workerGroup!.category, 'mixed')
  assert.deepEqual(
    workerGroup!.children.map((c) => c.name),
    ['collectors/worktree-space.ts', 'collectors/helper.test.ts']
  )

  const srcGroup = tree.find((n) => n.relPath === 'src')
  assert.ok(srcGroup)
  assert.equal(srcGroup!.children[0].name, 'protocol.ts')

  const readmeNode = tree.find((n) => n.relPath === 'README.md')
  assert.ok(readmeNode)
  assert.equal(readmeNode!.kind, 'file')
  assert.equal(readmeNode!.category, 'doc')

  const docsGroup = tree.find((n) => n.relPath === 'docs')
  assert.ok(docsGroup)
  assert.equal(docsGroup!.untracked, true)
  assert.equal(docsGroup!.insertions, 15)
  assert.equal(docsGroup!.deletions, 0)

  const assetsGroup = tree.find((n) => n.relPath === 'assets')
  assert.ok(assetsGroup)
  assert.equal(assetsGroup!.lines, 0)

  // Overflow: 12 files in one dir -> 10 + 1 merged '其他文件'
  const bigLines = new Map<string, { insertions: number; deletions: number }>()
  for (let i = 0; i < 12; i++) {
    bigLines.set(`pkg/big/f${String(i).padStart(2, '0')}.ts`, { insertions: 20 - i, deletions: 0 })
  }
  // Overflow: 13 extra root files -> total 14 groups -> 12 + 1 merged '其他'
  for (let i = 0; i < 13; i++) {
    bigLines.set(`root${String(i).padStart(2, '0')}.ts`, { insertions: 5, deletions: 0 })
  }
  const bigTree = buildChangeTree(bigLines, [], [])
  assertNoUndefined(bigTree)
  assert.equal(bigTree.length, 13)
  assert.equal(bigTree[12].relPath, '(other)')
  assert.equal(bigTree[12].kind, 'other')
  assert.equal(bigTree[12].files, 2)
  assert.equal(bigTree[0].relPath, 'pkg/big')
  assert.equal(bigTree[0].children.length, 11)
  assert.equal(bigTree[0].children[10].relPath, 'pkg/big/(other)')
  assert.equal(bigTree[0].children[10].name, '其他文件')
  assert.equal(bigTree[0].children[10].files, 2)

  // Real temp-dir untracked file line counting without mutating git-diff summary or changeBreakdown
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-space-tree-'))
  try {
    fs.mkdirSync(path.join(tmpDir, 'notes', 'subdir'), { recursive: true })
    fs.mkdirSync(path.join(tmpDir, 'assets'), { recursive: true })
    fs.writeFileSync(path.join(tmpDir, 'notes', 'todo.md'), 'line1\nline2\nline3', 'utf8')
    fs.writeFileSync(path.join(tmpDir, 'assets', 'bin.dat'), Buffer.from([0x61, 0x00, 0x62, 0x0a]))

    const collector = new WorktreeSpaceCollector(async (_cmd, args) => {
      if (args.includes('rev-parse')) return { ok: true, stdout: 'feat/tree\n' }
      if (args.includes('--cached')) return { ok: true, stdout: '' }
      if (args.includes('--numstat')) {
        return { ok: true, stdout: '5\t1\tsrc/app.ts\n 1 file changed, 5 insertions(+), 1 deletion(-)\n' }
      }
      if (args.includes('--porcelain')) {
        return {
          ok: true,
          stdout: ' M src/app.ts\n?? notes/todo.md\n?? assets/bin.dat\n?? notes/subdir/\n',
        }
      }
      return { ok: false, stdout: '' }
    })

    const res = await collector.measure(tmpDir, { includeDisk: false })
    assertNoUndefined(res)
    assert.equal(res.insertions, 5)
    assert.equal(res.deletions, 1)
    const docCat = res.changeBreakdown.find((c) => c.key === 'doc')
    assert.ok(docCat)
    assert.equal(docCat!.lines, 3)
    assert.equal(docCat!.insertions, 3)
    assert.equal(docCat!.deletions, 0)

    const notesGroup = res.changeTree.find((n) => n.relPath === 'notes')
    assert.ok(notesGroup)
    const todoLeaf = notesGroup!.children.find((c) => c.relPath === 'notes/todo.md')
    assert.ok(todoLeaf)
    assert.equal(todoLeaf!.untracked, true)
    assert.equal(todoLeaf!.insertions, 3)
    assert.equal(todoLeaf!.deletions, 0)
    assert.equal(todoLeaf!.lines, 3)
    const subdirLeaf = notesGroup!.children.find((c) => c.relPath === 'notes/subdir')
    assert.ok(subdirLeaf)
    assert.equal(subdirLeaf!.kind, 'dir')
    assert.equal(subdirLeaf!.untracked, true)

    const binGroup = res.changeTree.find((n) => n.relPath === 'assets')
    assert.ok(binGroup)
    assert.equal(binGroup!.children[0].lines, 0)

    // Cache immutability
    res.changeTree[0].files = 999
    const cached = await collector.measure(tmpDir, { includeDisk: false })
    assert.notEqual(cached.changeTree[0].files, 999)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  // Untracked-only mock fallback uses file-count sharePct
  const untrackedOnly = new WorktreeSpaceCollector(async (_cmd, args) => {
    if (args.includes('rev-parse')) return { ok: true, stdout: 'main\n' }
    if (args.includes('--numstat')) return { ok: true, stdout: '' }
    if (args.includes('--porcelain')) {
      return { ok: true, stdout: '?? src/a.ts\n?? src/b.ts\n?? README.md\n?? test/a.test.ts\n' }
    }
    return { ok: false, stdout: '' }
  })
  const uRes = await untrackedOnly.measure('/nonexistent/insighter-mock-u', { includeDisk: false })
  assertNoUndefined(uRes)
  assert.deepEqual(
    uRes.changeTree.map((n) => [n.relPath, n.files, n.sharePct]),
    [
      ['src', 2, 50],
      ['README.md', 1, 25],
      ['test', 1, 25],
    ]
  )
})

test('WorktreeSpaceCollector disables git quotePath and keeps Chinese/untracked lines consistent across breakdown and tree', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-zh-paths-'))
  const seenArgs: string[][] = []
  try {
    fs.mkdirSync(path.join(tmpDir, '笔记'), { recursive: true })
    fs.writeFileSync(path.join(tmpDir, '笔记', '待办.md'), '第一行\n第二行\n', 'utf8')

    const collector = new WorktreeSpaceCollector(async (_cmd, args) => {
      seenArgs.push(args)
      if (args.includes('rev-parse')) return { ok: true, stdout: 'feat/中文分支\n' }
      if (args.includes('--cached')) return { ok: true, stdout: '' }
      if (args.includes('--numstat')) {
        return { ok: true, stdout: '10\t2\tdocs/设计文档.md\n 1 file changed, 10 insertions(+), 2 deletions(-)\n' }
      }
      if (args.includes('--porcelain')) {
        return { ok: true, stdout: ' M docs/设计文档.md\n?? 笔记/待办.md\n' }
      }
      return { ok: false, stdout: '' }
    })

    const res = await collector.measure(tmpDir, { includeDisk: false })
    assertNoUndefined(res)
    const pathCmds = seenArgs.filter((a) => a.includes('diff') || a.includes('status'))
    assert.equal(pathCmds.length, 3)
    for (const args of pathCmds) {
      const idx = args.indexOf('-c')
      assert.ok(idx >= 0 && args[idx + 1] === 'core.quotePath=false', `Expected -c core.quotePath=false in ${args.join(' ')}`)
    }

    assert.equal(res.insertions, 10)
    assert.equal(res.deletions, 2)
    const docsGroup = res.changeTree.find((n) => n.relPath === 'docs')
    assert.ok(docsGroup)
    assert.equal(docsGroup!.children[0].name, '设计文档.md')
    assert.equal(docsGroup!.children[0].lines, 12)

    const notesGroup = res.changeTree.find((n) => n.relPath === '笔记')
    assert.ok(notesGroup)
    assert.equal(notesGroup!.children[0].name, '待办.md')
    assert.equal(notesGroup!.children[0].untracked, true)
    assert.equal(notesGroup!.children[0].lines, 2)

    const docCat = res.changeBreakdown.find((c) => c.key === 'doc')
    assert.ok(docCat)
    assert.equal(docCat!.insertions, 12)
    assert.equal(docCat!.deletions, 2)
    assert.equal(docCat!.lines, 14)
    const treeTotalLines = res.changeTree.reduce((sum, n) => sum + n.lines, 0)
    assert.equal(treeTotalLines, 14)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('WorktreeSpaceCollector.measureWindowChanges combines git log commits with uncommitted changes and handles non-git dirs', async () => {
  const empty = await new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '' })).measureWindowChanges(
    [],
    { sinceMs: null, untilMs: null, includeUncommitted: false, attributionHint: 'exact_worktree' }
  )
  assert.equal(empty.attribution, 'unavailable')
  assertNoUndefined(empty)

  const nonGit = await new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '' })).measureWindowChanges(
    ['/workspace/not-a-repo'],
    { sinceMs: 1_700_000_000_000, untilMs: 1_700_000_100_000, includeUncommitted: false, attributionHint: 'worktree_window' }
  )
  assert.equal(nonGit.attribution, 'unavailable')
  assertNoUndefined(nonGit)

  const collector = new WorktreeSpaceCollector(async (_cmd, args) => {
    if (args.includes('rev-parse')) return { ok: true, stdout: 'true\n' }
    if (args.includes('log')) {
      return {
        ok: true,
        stdout: 'COMMIT:aaa111\n12\t4\tsrc/core.ts\n5\t0\ttest/core.test.ts\nCOMMIT:bbb222\n3\t1\tsrc/core.ts\n',
      }
    }
    if (args.includes('--cached')) return { ok: true, stdout: '' }
    if (args.includes('--numstat')) return { ok: true, stdout: '2\t1\tREADME.md\n' }
    if (args.includes('--porcelain')) return { ok: true, stdout: ' M README.md\n' }
    return { ok: false, stdout: '' }
  })
  const res = await collector.measureWindowChanges(['/workspace/demo'], {
    sinceMs: 1_700_000_000_000,
    untilMs: 1_700_000_360_000,
    includeUncommitted: true,
    attributionHint: 'worktree_window',
    force: true,
  })
  assert.equal(res.attribution, 'worktree_window')
  assert.equal(res.commitsCount, 2)
  assert.equal(res.filesChanged, 3)
  assert.equal(res.insertions, 22)
  assert.equal(res.deletions, 6)
  assert.equal(res.includesUncommitted, true)
  assert.ok(res.note && res.note.includes('approximated'))
  assertNoUndefined(res)

  const uncommittedCollector = new WorktreeSpaceCollector(async (_cmd, args) => {
    if (args.includes('rev-parse')) return { ok: true, stdout: 'true\n' }
    if (args.includes('log')) return { ok: true, stdout: '' }
    if (args.includes('--cached')) return { ok: true, stdout: '' }
    if (args.includes('--numstat')) return { ok: true, stdout: '4\t0\tsrc/wip.ts\n' }
    if (args.includes('--porcelain')) return { ok: true, stdout: ' M src/wip.ts\n' }
    return { ok: false, stdout: '' }
  })
  const unc = await uncommittedCollector.measureWindowChanges(['/workspace/demo'], {
    sinceMs: 1_700_000_000_000,
    untilMs: null,
    includeUncommitted: true,
    attributionHint: 'exact_worktree',
    force: true,
  })
  assert.equal(unc.attribution, 'uncommitted_only')
  assert.equal(unc.filesChanged, 1)
  assertNoUndefined(unc)
})
