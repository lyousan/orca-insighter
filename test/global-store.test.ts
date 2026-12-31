import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import type { ParsedSessionFile } from '../src/domain/model'
import { GlobalArchiveStore } from '../src/worker/store/global-store'

function makeFile(id: string, cwd: string, endedAt: number, reqCount = 2): ParsedSessionFile {
  return {
    filePath: `/logs/${id}.jsonl`,
    provider: 'codex',
    mtimeMs: endedAt,
    size: 1024,
    byteOffset: 1024,
    parseErrors: 0,
    session: {
      provider: 'codex',
      sessionId: id,
      parentSessionId: null,
      cwd,
      branch: 'main',
      models: ['gpt-5'],
      contextWindow: 100_000,
      peakContextUsed: 10_000,
      transcriptBytes: 1024,
      artifactsBytes: 0,
      startedAt: endedAt - 60_000,
      endedAt,
    },
    requests: Array.from({ length: reqCount }, (_, i) => ({
      requestId: `${id}:r${i}`,
      provider: 'codex' as const,
      sessionId: id,
      timestamp: endedAt - (reqCount - i) * 1000,
      model: 'gpt-5',
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 20,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      durationMs: 500,
      durationKind: 'reported' as const,
      contextUsed: 10_000,
      summary: 'codex:step',
    })),
    codexCarry: {
      currentModel: 'gpt-5',
      currentCwd: cwd,
      prevTotal: null,
      lastTimestampMs: endedAt,
      seq: reqCount,
    },
  }
}

test('GlobalArchiveStore persists gzipped archive and registry, retains removed workspaces by default, and strips carry state', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-gstore-'))
  try {
    const dataDir = path.join(tmp, 'archive')
    const liveWs = path.join(tmp, 'ws-live')
    const missingWs = path.join(tmp, 'ws-missing')
    fs.mkdirSync(liveWs, { recursive: true })

    const now = Date.now()
    const store1 = new GlobalArchiveStore(dataDir, { persistDebounceMs: 60_000 })
    const fLive = makeFile('s_live', liveWs, now - 3600_000, 3)
    const fMiss = makeFile('s_miss', missingWs, now - 2 * 86_400_000, 2)
    store1.ingestLiveFiles([fLive, fMiss], true)
    store1.syncRegistry(
      [{ id: 'p1', name: 'Proj1', kind: 'git', path: liveWs, hidden: false }],
      [
        { id: 'w1', path: liveWs, name: 'live', branch: 'main', projectId: 'p1', projectName: 'Proj1', kind: 'worktree' },
        { id: 'w2', path: missingWs, name: 'gone', branch: 'feat', projectId: 'p1', projectName: 'Proj1', kind: 'worktree' },
      ]
    )
    await store1.flushNow()
    store1.dispose()

    assert.ok(fs.existsSync(path.join(dataDir, 'archive.v1.json.gz')))
    assert.ok(fs.existsSync(path.join(dataDir, 'registry.v1.json')))

    const store2 = new GlobalArchiveStore(dataDir, { persistDebounceMs: 60_000 })
    await store2.load()
    const merged = store2.getMergedFiles([], true)
    assert.equal(merged.length, 2)
    assert.equal('codexCarry' in merged[0], false)

    // Removing missingWs with cleanupOnRemove=false keeps archived sessions intact
    store2.syncRegistry(
      [{ id: 'p1', name: 'Proj1', kind: 'git', path: liveWs, hidden: false }],
      [{ id: 'w1', path: liveWs, name: 'live', branch: 'main', projectId: 'p1', projectName: 'Proj1', kind: 'worktree' }],
      { projectListAuthoritative: true, cleanupOnRemove: false }
    )
    assert.equal(store2.getMergedFiles([], true).length, 2)
    assert.deepEqual(store2.getRegisteredWorkspacePathsForProject('p1').sort(), [liveWs, missingWs].sort())

    const stats = await store2.getStats({
      globalStorageEnabled: true,
      cleanupOnRemove: false,
      cacheBytes: 512,
      liveWorkspacePaths: new Set([liveWs]),
    })
    assert.ok(stats.archiveBytes > 0)
    assert.ok(stats.registryBytes > 0)
    assert.equal(stats.totalBytes, stats.archiveBytes + stats.registryBytes + 512)
    assert.equal(stats.archivedSessions, 2)
    assert.equal(stats.archivedRequests, 5)
    assert.equal(stats.missingWorkspaceCount, 1)
    assert.equal(stats.missingWorkspaceSessions, 1)

    // Persist and load run-snapshots.v1.json.gz, included in cacheBytes and removed on cleanup('all')
    store2.saveRunSnapshots({ version: 1, entries: [{ runId: 'r1', updatedAt: '2026-12-30T10:00:00Z' }] })
    await store2.flushNow()
    assert.ok(fs.existsSync(path.join(dataDir, 'run-snapshots.v1.json.gz')))
    const loadedSnaps = await store2.loadRunSnapshots()
    assert.deepEqual(loadedSnaps, { version: 1, entries: [{ runId: 'r1', updatedAt: '2026-12-30T10:00:00Z' }] })
    const statsWithSnaps = await store2.getStats({
      globalStorageEnabled: true,
      cleanupOnRemove: false,
      cacheBytes: 512,
      liveWorkspacePaths: new Set([liveWs]),
    })
    assert.ok(statsWithSnaps.cacheBytes > 512)
    await store2.cleanup('all', { liveWorkspacePaths: new Set([liveWs]) })
    assert.equal(fs.existsSync(path.join(dataDir, 'run-snapshots.v1.json.gz')), false)
    store2.dispose()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('GlobalArchiveStore supports all 4 cleanup modes, suppression, rebuild reset, and cleanupOnRemove auto-purge', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-gclean-'))
  try {
    const dataDir = path.join(tmp, 'archive')
    const liveWs = path.join(tmp, 'ws-live')
    const missingWs = path.join(tmp, 'ws-gone')
    fs.mkdirSync(liveWs, { recursive: true })

    const now = Date.parse('2026-12-24T12:00:00Z')
    const fRecent = makeFile('s_1d', liveWs, now - 1 * 86_400_000)
    const f10d = makeFile('s_10d', liveWs, now - 10 * 86_400_000)
    const f40d = makeFile('s_40d', liveWs, now - 40 * 86_400_000)
    const fMiss = makeFile('s_miss', missingWs, now - 2 * 86_400_000)

    const g = new GlobalArchiveStore(dataDir, { persistDebounceMs: 60_000 })
    g.ingestLiveFiles([fRecent, f10d, f40d, fMiss], true)
    await g.flushNow()

    // 1. missing_workspaces
    const rMiss = await g.cleanup('missing_workspaces', { liveWorkspacePaths: new Set([liveWs]), nowMs: now })
    assert.equal(rMiss.removedSessions, 1)
    assert.equal(g.getMergedFiles([fMiss], true).some((f) => f.session.sessionId === 's_miss'), false)

    // 2. older_than_30d
    const r30 = await g.cleanup('older_than_30d', { liveWorkspacePaths: new Set([liveWs]), nowMs: now })
    assert.equal(r30.removedSessions, 1)
    assert.equal(g.isSuppressed(f40d), true)
    assert.equal(g.isSuppressed(f10d), false)

    // 3. older_than_7d
    const r7 = await g.cleanup('older_than_7d', { liveWorkspacePaths: new Set([liveWs]), nowMs: now })
    assert.equal(r7.removedSessions, 1)
    assert.equal(g.ingestLiveFiles([f10d], true), false)

    // 4. all
    const rAll = await g.cleanup('all', { liveWorkspacePaths: new Set([liveWs]), nowMs: now })
    assert.equal(rAll.removedSessions, 1)
    assert.equal(g.getMergedFiles([fRecent], true).length, 0)

    // clearSuppressionOnRebuild restores live ingest
    g.clearSuppressionOnRebuild()
    assert.equal(g.ingestLiveFiles([fRecent], true), true)
    assert.equal(g.getMergedFiles([], true).length, 1)

    // purgeWorkspacePath for cleanupOnRemove
    const pRes = g.purgeWorkspacePath(liveWs, true)
    assert.equal(pRes.removedSessions, 1)
    assert.equal(g.isSuppressed(fRecent), true)
    g.unpurgeWorkspacePath(liveWs)
    assert.equal(g.isSuppressed(fRecent), false)
    g.dispose()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
