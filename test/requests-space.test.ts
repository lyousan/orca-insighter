import { assert, test } from 'orca/testing'
import type { ParsedSessionFile } from '../src/domain/model'
import { decodeCursor, encodeCursor, queryRequests, querySessions } from '../src/domain/requests'
import { parseDuSkBytes, parseGitShortstat, WorktreeSpaceCollector } from '../src/worker/collectors/worktree-space'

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
  assertNoUndefined(sTime)

  const sTok = querySessions(files, { scope: 'all', sort: 'tokens_desc' }, meta, now)
  assert.equal(sTok.items[0].sessionId, 'sess_parent')

  const sCtx = querySessions(files, { scope: 'all', sort: 'context_peak' }, meta, now)
  assert.equal(sCtx.items[0].sessionId, 'sess_parent')
  assert.equal(sCtx.items[0].peakContextUsed, 180_000)
  assert.equal(sCtx.items[0].peakContextPct, 90)

  const sReq = querySessions(files, { scope: 'all', sort: 'requests_desc' }, meta, now)
  assert.equal(sReq.items[0].requestCount, 80)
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
})
