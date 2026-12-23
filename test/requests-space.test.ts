import { assert, test } from 'orca/testing'
import type { ParsedSessionFile } from '../src/domain/model'
import { buildPricingTable } from '../src/domain/pricing'
import { computeContextCurve, decodeCursor, encodeCursor, queryRequests } from '../src/domain/requests'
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

test('queryRequests paginates 120 requests cleanly, supports all 4 sorts, sessionIds drill-down, and child linkage', () => {
  const now = Date.parse('2026-12-23T06:00:00Z')
  const table = buildPricingTable({})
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
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: provider === 'pi' ? 0.01 * (i + 1) : null,
        costKind: (provider === 'pi' ? 'reported' : 'unknown') as 'reported' | 'unknown',
        durationMs: 1200,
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
  const p1 = queryRequests(files, { scope: 'all', sort: 'time_desc', limit: 50 }, table, meta, now)
  assert.equal(p1.totalMatched, 120)
  assert.equal(p1.items.length, 50)
  assert.equal(p1.hasMore, true)
  assert.ok(p1.nextCursor)
  assert.ok(Buffer.byteLength(JSON.stringify(p1), 'utf8') < 100_000)
  assertNoUndefined(p1)

  const p2 = queryRequests(files, { scope: 'all', sort: 'time_desc', limit: 50, cursor: p1.nextCursor }, table, meta, now)
  assert.equal(p2.items.length, 50)
  assert.equal(p2.hasMore, true)
  const p3 = queryRequests(files, { scope: 'all', sort: 'time_desc', limit: 50, cursor: p2.nextCursor }, table, meta, now)
  assert.equal(p3.items.length, 20)
  assert.equal(p3.hasMore, false)
  assert.equal(p3.nextCursor, null)

  const seen = new Set([...p1.items, ...p2.items, ...p3.items].map((r) => r.requestId))
  assert.equal(seen.size, 120)

  const byTokens = queryRequests(files, { scope: 'all', sort: 'tokens_desc', limit: 5 }, table, meta, now)
  assert.ok(byTokens.items[0].totalTokens >= byTokens.items[1].totalTokens)

  const byCost = queryRequests(files, { scope: 'all', sort: 'cost_desc', limit: 5 }, table, meta, now)
  assert.ok((byCost.items[0].costUsd ?? 0) >= (byCost.items[1].costUsd ?? 0))

  const bySpike = queryRequests(files, { scope: 'all', sort: 'context_spike', limit: 3 }, table, meta, now)
  assert.equal(bySpike.items[0].contextUsed, 180_000)
  assert.ok((bySpike.items[0].contextDelta ?? 0) > 150_000)

  const drill = queryRequests(files, { sessionIds: ['sess_parent'], limit: 10 }, table, meta, now)
  assert.equal(drill.totalMatched, 80)
  assert.deepEqual(drill.items[0].childSessionIds, ['sess_child'])

  const curve = computeContextCurve(files, { scope: 'all' }, meta, now)
  assert.equal(curve.length, 36) // downsampled cap
  assert.equal(curve[0].sessionId, 'sess_parent')
})

test('WorktreeSpaceCollector skips du unless includeDisk is true and handles non-git dirs', async () => {
  assert.deepEqual(parseGitShortstat(' 3 files changed, 42 insertions(+), 7 deletions(-)\n'), {
    files: 3,
    insertions: 42,
    deletions: 7,
  })
  assert.equal(parseDuSkBytes('12345\t/workspace/demo\n'), 12345 * 1024)

  const commands: string[] = []
  const collector = new WorktreeSpaceCollector(async (cmd, args) => {
    commands.push(cmd)
    if (cmd === 'du') return { ok: true, stdout: '5120\t/workspace/demo\n' }
    if (args.includes('rev-parse')) return { ok: true, stdout: 'feat/p3\n' }
    if (args.includes('--cached')) return { ok: true, stdout: ' 1 file changed, 5 insertions(+)\n' }
    if (args.includes('--shortstat')) return { ok: true, stdout: ' 2 files changed, 10 insertions(+), 3 deletions(-)\n' }
    if (args.includes('--porcelain')) return { ok: true, stdout: ' M a.ts\nM  b.ts\n?? c.ts\n?? d.ts\n' }
    return { ok: false, stdout: '' }
  })

  const diffOnly = await collector.measure('/workspace/demo', { includeDisk: false })
  assert.equal(commands.includes('du'), false)
  assert.equal(diffOnly.isGitRepo, true)
  assert.equal(diffOnly.branch, 'feat/p3')
  assert.equal(diffOnly.filesChanged, 2)
  assert.equal(diffOnly.insertions, 15)
  assert.equal(diffOnly.deletions, 3)
  assert.equal(diffOnly.untrackedFiles, 2)
  assert.equal(diffOnly.diskBytes, null)

  const withDisk = await collector.measure('/workspace/demo', { includeDisk: true })
  assert.equal(commands.includes('du'), true)
  assert.equal(withDisk.diskBytes, 5120 * 1024)
  assert.ok(withDisk.diskMeasuredAt !== null)

  // Subsequent diff refresh preserves previously measured diskBytes without re-running du
  const duCountBefore = commands.filter((c) => c === 'du').length
  const refreshed = await collector.measure('/workspace/demo', { includeDisk: false, force: true })
  assert.equal(commands.filter((c) => c === 'du').length, duCountBefore)
  assert.equal(refreshed.diskBytes, 5120 * 1024)

  const nonGit = new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '', error: 'not a git repository' }))
  const ng = await nonGit.measure('/tmp/plain-dir', { includeDisk: false })
  assert.equal(ng.isGitRepo, false)
  assert.ok(ng.warning)
})
