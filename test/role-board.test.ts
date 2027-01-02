import fs from 'node:fs'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { buildRoleBoard, normalizeRoleKey } from '../src/domain/role-board'
import { buildRunGraph, buildSessionSubagentGraph } from '../src/domain/join'
import type { ParsedSessionFile } from '../src/domain/model'
import { computeRoleBoardLayout, type RoleBoardLayoutPill, type RoleBoardLayoutResult } from '../src/panel/role-board-layout'
import type { RoleBoardDto, RoleBoardEdgeDto, RoleBoardNodeDto, RunGraphResponse, TreeNodeDto } from '../src/protocol'
import { OrcaCliCollector, type RunSnapshot } from '../src/worker/collectors/orca-cli'
import { RuntimeTracker } from '../src/worker/store/runtime-tracker'

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

function pillRect(p: RoleBoardLayoutPill): Rect {
  return { x: p.x - p.w / 2, y: p.y - p.h / 2, w: p.w, h: p.h }
}

function rectsOverlap(a: Rect, b: Rect, eps = 0.01): boolean {
  return a.x < b.x + b.w - eps && a.x + a.w > b.x + eps && a.y < b.y + b.h - eps && a.y + a.h > b.y + eps
}

function assertNoUndefinedKeys(obj: unknown, trail = 'root'): void {
  if (obj === null || typeof obj !== 'object') return
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => assertNoUndefinedKeys(v, `${trail}[${i}]`))
    return
  }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    assert.notEqual(v, undefined, `Expected no undefined own key at ${trail}.${k}`)
    assertNoUndefinedKeys(v, `${trail}.${k}`)
  }
}

function assertLayoutInvariants(layout: RoleBoardLayoutResult, label: string): void {
  const roleSet = new Set(layout.nodes.map((n) => n.roleId))
  assert.equal(roleSet.size, layout.nodes.length, `[${label}] duplicate roleIds in layout`)

  for (let i = 0; i < layout.nodes.length; i++) {
    const a = layout.nodes[i]
    assert.ok(Number.isFinite(a.x) && Number.isFinite(a.y) && a.w > 0 && a.h > 0, `[${label}] invalid node box ${a.roleId}`)
    assert.ok(a.x >= -0.5 && a.y >= -0.5, `[${label}] negative coords for ${a.roleId}: (${a.x}, ${a.y})`)
    assert.ok(a.x + a.w <= layout.stageWidth + 1, `[${label}] ${a.roleId} overflows stageWidth`)
    assert.ok(a.y + a.h <= layout.stageHeight + 1, `[${label}] ${a.roleId} overflows stageHeight`)
    for (let j = i + 1; j < layout.nodes.length; j++) {
      const b = layout.nodes[j]
      assert.ok(
        !rectsOverlap(a, b),
        `[${label}] node overlap: ${a.roleId}(${a.x},${a.y},${a.w},${a.h}) vs ${b.roleId}(${b.x},${b.y},${b.w},${b.h})`
      )
    }
  }

  for (let i = 0; i < layout.pills.length; i++) {
    const p = layout.pills[i]
    const pr = pillRect(p)
    for (const n of layout.nodes) {
      assert.ok(
        !rectsOverlap(pr, n),
        `[${label}] pill ${p.id}("${p.text}") overlaps node ${n.roleId}`
      )
    }
    for (let j = i + 1; j < layout.pills.length; j++) {
      const q = layout.pills[j]
      assert.ok(
        !rectsOverlap(pr, pillRect(q)),
        `[${label}] pill overlap: ${p.id} vs ${q.id}`
      )
    }
  }

  for (const e of layout.edges) {
    assert.ok(roleSet.has(e.fromRoleId), `[${label}] edge ${e.id} missing from=${e.fromRoleId}`)
    assert.ok(roleSet.has(e.toRoleId), `[${label}] edge ${e.id} missing to=${e.toRoleId}`)
    assert.notEqual(e.fromRoleId, e.toRoleId, `[${label}] self-edge emitted on board: ${e.id}`)
    assert.ok(e.d.startsWith('M '), `[${label}] invalid SVG path on ${e.id}`)
    assert.ok(e.arrowPoints.split(' ').length === 3, `[${label}] invalid arrow polygon on ${e.id}`)
  }
}

function makeTreeNode(overrides: Partial<TreeNodeDto> & Pick<TreeNodeDto, 'id' | 'kind' | 'title'>): TreeNodeDto {
  return {
    parentId: null,
    status: 'completed',
    confidence: 'exact',
    linkSource: 'hook_prompt',
    reworkCount: 0,
    isFollowUp: false,
    isRetry: false,
    followUpOf: null,
    retryOf: null,
    deps: [],
    startedAt: 1_000,
    endedAt: 5_000,
    wallMs: 4_000,
    activeMs: 3_500,
    waitMs: 500,
    tokens: 1_000,
    requestCount: 2,
    sessionId: null,
    workspacePath: '/repo/app',
    waitingOnHuman: null,
    children: [],
    ...overrides,
  }
}

function makeGraphFixture(tree: TreeNodeDto, overrides?: Partial<RunGraphResponse>): RunGraphResponse {
  return {
    generatedAt: 100_000,
    run: {
      runId: 'run_rb_1',
      source: 'orca',
      provider: 'agy',
      objective: 'Build Swarm Board',
      startedAt: 1_000,
      endedAt: null,
      isActive: true,
      coordinatorHandle: 'coord_term',
    },
    summary: {
      taskCount: 4,
      dispatchCount: 5,
      subagentCount: 1,
      exactCount: 5,
      inferredCount: 0,
      unlinkedCount: 0,
      followUpCount: 1,
      retryCount: 1,
      gateCount: 1,
      tokens: 10_000,
      wallMs: 60_000,
      activeMs: 45_000,
      waitMs: 15_000,
    },
    tree,
    timeline: { minMs: 1_000, maxMs: 100_000, lanes: [] },
    edges: [],
    gates: [],
    warnings: [],
    flowEvents: [],
    ...overrides,
  }
}

function makeRoleNode(roleId: string, overrides?: Partial<RoleBoardNodeDto>): RoleBoardNodeDto {
  return {
    roleId,
    label: roleId.slice(0, 1).toUpperCase() + roleId.slice(1),
    isHub: roleId === 'coordinator',
    isFallbackWorker: roleId === 'worker',
    liveState: 'done',
    stateCounts: { working: 0, waiting: 0, parked: 0, done: 1, error: 0 },
    instanceCount: 1,
    activeCount: 0,
    failedCount: 0,
    openGateCount: 0,
    humanWaitText: null,
    currentAction: 'Done',
    primaryProvider: 'codex',
    primaryModel: 'gpt-5',
    models: ['gpt-5'],
    startedAt: 1_000,
    endedAt: 5_000,
    lastActiveAt: 5_000,
    activeSinceMs: null,
    totalWallMs: 4_000,
    totalActiveMs: 3_500,
    totalWaitMs: 500,
    totalTokens: 1_000,
    totalRequests: 2,
    maxUsedPct: 42,
    reworkTotal: 0,
    sessionIds: [],
    instances: [],
    ...overrides,
  }
}

function makeEdge(fromRoleId: string, toRoleId: string, overrides?: Partial<RoleBoardEdgeDto>): RoleBoardEdgeDto {
  return {
    id: `rbe_${fromRoleId}_${toRoleId}`,
    fromRoleId,
    toRoleId,
    kind: 'handoff',
    strength: 'exact',
    count: 1,
    reworkCount: 0,
    isActive: false,
    hasDone: false,
    latestAt: 50_000,
    latestSummary: 'ok',
    events: [],
    ...overrides,
  }
}

test('normalizeRoleKey strips canonical shard suffixes, keeps custom roles, and falls back generic names to worker', () => {
  assert.deepEqual(normalizeRoleKey('implementer-1'), { roleId: 'implementer', label: 'Implementer', isFallbackWorker: false })
  assert.deepEqual(normalizeRoleKey('Reviewer_2'), { roleId: 'reviewer', label: 'Reviewer', isFallbackWorker: false })
  assert.deepEqual(normalizeRoleKey('frontend'), { roleId: 'frontend', label: 'frontend', isFallbackWorker: false })
  assert.deepEqual(normalizeRoleKey('default'), { roleId: 'worker', label: 'Worker', isFallbackWorker: true })
  assert.deepEqual(normalizeRoleKey('agent'), { roleId: 'worker', label: 'Worker', isFallbackWorker: true })
  assert.deepEqual(normalizeRoleKey(null), { roleId: 'worker', label: 'Worker', isFallbackWorker: true })
})

test('buildRoleBoard aggregates multi-role Orca run, status priority, open gates, real edges, rework, and feed cleanly', () => {
  const t0 = 1_700_000_000_000
  const dispImpl1 = makeTreeNode({
    id: 'disp:i1',
    parentId: 'task:t1',
    kind: 'dispatch',
    title: '[Implementer-1] Build API',
    status: 'working',
    liveState: 'working',
    currentAction: 'edit_file',
    provider: 'codex',
    model: 'gpt-5',
    sessionId: 's_i1',
    startedAt: t0 + 5_000,
    endedAt: null,
    lastActiveAt: t0 + 95_000,
    tokens: 3_000,
    requestCount: 4,
    meta: { source: 'native', role: 'implementer-1', round: 1, workItem: '#42' },
  })
  const dispImpl2 = makeTreeNode({
    id: 'disp:i2',
    parentId: 'task:t1',
    kind: 'dispatch',
    title: '[Implementer_2] Broken attempt',
    status: 'failed',
    liveState: 'error',
    currentAction: 'tests failed',
    provider: 'codex',
    model: 'gpt-5',
    sessionId: 's_i2',
    startedAt: t0 + 10_000,
    endedAt: t0 + 25_000,
    lastActiveAt: t0 + 25_000,
    tokens: 1_500,
    requestCount: 2,
    reworkCount: 1,
    isRetry: true,
    retryOf: 'disp:i1',
    meta: { source: 'native', role: 'implementer_2' },
  })
  const dispImplRolledUp = makeTreeNode({
    id: 'disp:i3',
    parentId: 'task:t1',
    kind: 'dispatch',
    title: '[Implementer] Rolled up',
    status: 'completed',
    liveState: 'done',
    provider: 'codex',
    sessionId: 's_i1',
    tokens: 9_999,
    requestCount: 99,
    usageAttribution: {
      status: 'shared_session_rolled_up',
      attributedToNodeId: 'disp:i1',
      scope: 'whole_session',
      sessionTotalTokens: 3_000,
      sessionRequestCount: 4,
      pricingStatus: 'full',
    },
    meta: { source: 'native', role: 'implementer' },
  })
  const dispRev = makeTreeNode({
    id: 'disp:r1',
    parentId: 'task:t2',
    kind: 'dispatch',
    title: '[Reviewer] Review PR',
    status: 'waiting',
    liveState: 'waiting',
    waitingOnHuman: null,
    provider: 'agy',
    model: 'gemini-3-pro',
    sessionId: 's_r1',
    startedAt: t0 + 30_000,
    endedAt: null,
    lastActiveAt: t0 + 90_000,
    tokens: 2_000,
    requestCount: 3,
    meta: { source: 'meta_comment', role: 'reviewer' },
  })
  const dispFix = makeTreeNode({
    id: 'disp:f1',
    parentId: 'task:t3',
    kind: 'dispatch',
    title: '[Fixer] Patch issues',
    status: 'completed',
    liveState: 'done',
    provider: 'pi',
    model: 'claude-sonnet-4',
    sessionId: 's_f1',
    followUpOf: 'disp:r1',
    isFollowUp: true,
    startedAt: t0 + 50_000,
    endedAt: t0 + 70_000,
    lastActiveAt: t0 + 70_000,
    tokens: 800,
    requestCount: 1,
    meta: { source: 'native', role: 'fixer' },
  })
  const dispCustom = makeTreeNode({
    id: 'disp:c1',
    parentId: 'task:t4',
    kind: 'dispatch',
    title: 'Custom scout',
    status: 'active',
    liveState: 'parked',
    provider: 'agy',
    sessionId: 's_c1',
    startedAt: t0 + 40_000,
    endedAt: null,
    lastActiveAt: t0 + 60_000,
    meta: { source: 'native', role: 'scout' },
  })
  const dispUntagged = makeTreeNode({
    id: 'disp:u1',
    parentId: 'task:t5',
    kind: 'dispatch',
    title: 'Misc task',
    status: 'completed',
    liveState: 'done',
    confidence: 'inferred',
    linkSource: 'heuristic',
    sessionId: 's_u1',
  })

  const root = makeTreeNode({
    id: 'run:run_rb_1',
    kind: 'run',
    title: 'Build Swarm Board',
    status: 'working',
    liveState: 'working',
    provider: 'agy',
    model: 'gemini-3-pro',
    sessionId: 's_coord',
    startedAt: t0,
    endedAt: null,
    lastActiveAt: t0 + 99_000,
    children: [
      makeTreeNode({ id: 'task:t1', parentId: 'run:run_rb_1', kind: 'task', title: 'Impl Task', meta: { source: 'native', role: 'implementer' }, children: [dispImpl1, dispImpl2, dispImplRolledUp] }),
      makeTreeNode({ id: 'task:t2', parentId: 'run:run_rb_1', kind: 'task', title: 'Review Task', children: [dispRev] }),
      makeTreeNode({ id: 'task:t3', parentId: 'run:run_rb_1', kind: 'task', title: 'Fix Task', children: [dispFix] }),
      makeTreeNode({ id: 'task:t4', parentId: 'run:run_rb_1', kind: 'task', title: 'Scout Task', children: [dispCustom] }),
      makeTreeNode({ id: 'task:t5', parentId: 'run:run_rb_1', kind: 'task', title: 'Misc Task', children: [dispUntagged] }),
    ],
  })

  const graph = makeGraphFixture(root, {
    generatedAt: t0 + 100_000,
    run: {
      runId: 'run_rb_1',
      source: 'orca',
      provider: 'agy',
      objective: 'Build Swarm Board',
      startedAt: t0,
      endedAt: null,
      isActive: true,
      coordinatorHandle: 'term_coord',
    },
    gates: [
      { id: 'gate_1', taskId: 't2', status: 'open', title: 'Approve API contract\nsecond line raw', createdAt: t0 + 92_000, resolvedAt: null, isOpen: true },
    ],
    flowEvents: [
      { id: 'fe1', ts: t0 + 32_000, fromNodeId: 'disp:i1', toNodeId: 'disp:r1', fromLabel: 'impl', toLabel: 'rev', kind: 'handoff', summary: 'PR ready for review' },
      { id: 'fe2', ts: t0 + 60_000, fromNodeId: 'disp:r1', toNodeId: 'disp:i1', fromLabel: 'rev', toLabel: 'impl', kind: 'rework', summary: 'Fix lint error' },
    ],
  })

  const snapshot: RunSnapshot = {
    run: { id: 'run_rb_1', objective: 'Build Swarm Board' },
    tasks: [],
    workers: [
      { runId: 'run_rb_1', taskId: 't1', dispatchId: 'i1', agentTerminalHandle: 'term_i1' },
      { runId: 'run_rb_1', taskId: 't2', dispatchId: 'r1', agentTerminalHandle: 'term_r1' },
    ],
    dispatchesByTask: new Map(),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
    inboxAvailable: true,
    inboxMessages: [
      {
        id: 'm1',
        run_id: 'run_rb_1',
        from_handle: 'term_r1',
        to_handle: 'term_coord',
        type: 'worker_done',
        subject: 'Review summary ready',
        payload: { outcome: 'done' },
        read: 1,
        handled: true,
        thread_id: null,
        sequence: 1,
        created_at: t0 + 88_000,
        delivered_at: t0 + 89_000,
        question_status: null,
        asker_told: null,
      },
    ],
  }

  const board = buildRoleBoard({ graph, snapshot, nowMs: t0 + 100_000 })
  assertNoUndefinedKeys(board)

  assert.equal(board.isLive, true)
  assert.equal(board.hubRoleId, 'coordinator')
  assert.equal(board.summary.roleCount, 6) // coordinator, implementer, reviewer, fixer, scout, worker
  assert.equal(board.summary.openGates, 1)

  const impl = board.nodes.find((n) => n.roleId === 'implementer')!
  assert.ok(impl)
  assert.equal(impl.instanceCount, 3)
  assert.equal(impl.liveState, 'working') // working wins over error
  assert.equal(impl.failedCount, 1)
  assert.equal(impl.totalTokens, 4_500) // shared_session_rolled_up excluded (9_999 skipped)
  assert.equal(impl.totalRequests, 6)
  assert.equal(impl.reworkTotal, 2) // reworkCount(1) + isRetry(1)
  assert.equal(impl.instances[0].nodeId, 'disp:i1') // working sorted before error/done

  const rev = board.nodes.find((n) => n.roleId === 'reviewer')!
  assert.equal(rev.liveState, 'waiting')
  assert.equal(rev.openGateCount, 1)
  assert.ok(rev.humanWaitText && !rev.humanWaitText.includes('\n'), 'Expected single-line sanitized gate text')

  const scout = board.nodes.find((n) => n.roleId === 'scout')!
  assert.equal(scout.liveState, 'parked')
  assert.equal(scout.isFallbackWorker, false)

  const worker = board.nodes.find((n) => n.roleId === 'worker')!
  assert.equal(worker.isFallbackWorker, true)
  assert.equal(worker.liveState, 'done')

  // No self-edges in edges; self retry remains in feed
  assert.ok(board.edges.every((e) => e.fromRoleId !== e.toRoleId))
  assert.ok(board.edges.some((e) => e.fromRoleId === 'implementer' && e.toRoleId === 'reviewer'))
  assert.ok(board.edges.some((e) => e.fromRoleId === 'reviewer' && e.toRoleId === 'implementer' && e.kind === 'rework'))
  assert.ok(board.edges.some((e) => e.fromRoleId === 'coordinator' && e.toRoleId === 'worker' && e.strength === 'inferred'))
  assert.ok(board.edges.some((e) => e.fromRoleId === 'reviewer' && e.toRoleId === 'coordinator' && e.hasDone))

  // Feed is sorted newest-first and includes self retry/rework
  for (let i = 1; i < board.feed.length; i++) {
    assert.ok(board.feed[i - 1].ts >= board.feed[i].ts, 'Expected feed sorted newest-first')
  }
  assert.ok(board.feed.some((f) => f.fromRoleId === 'implementer' && f.toRoleId === 'implementer' && f.kind === 'retry'))
})

test('buildRoleBoard handles standalone single session, missing coordinator hub, and completed replay mode', () => {
  const soloFile: ParsedSessionFile = {
    schemaVersion: 8,
    filePath: '/tmp/solo.jsonl',
    provider: 'codex',
    mtimeMs: 10_000,
    size: 512,
    byteOffset: 512,
    session: {
      provider: 'codex',
      sessionId: 'solo_1',
      parentSessionId: null,
      title: 'Solo Task',
      cwd: '/repo/app',
      branch: 'main',
      models: ['gpt-5'],
      contextWindow: 128_000,
      peakContextUsed: 20_000,
      transcriptBytes: 512,
      artifactsBytes: 0,
      startedAt: 1_000,
      endedAt: 10_000,
      lastStatus: 'completed',
    },
    requests: [],
    parseErrors: 0,
  }
  const soloGraph = buildSessionSubagentGraph('solo_1', [soloFile], new RuntimeTracker().snapshot(), 'all', 200_000)!
  assert.ok(soloGraph.roleBoard)
  assertNoUndefinedKeys(soloGraph.roleBoard)
  assert.equal(soloGraph.roleBoard!.nodes.length, 1)
  assert.equal(soloGraph.roleBoard!.nodes[0].isHub, true)
  assert.equal(soloGraph.roleBoard!.isLive, false)
  assert.equal(soloGraph.roleBoard!.edges.length, 0)

  // Multi-role run without coordinator falls back hub to lead
  const leadTree = makeTreeNode({
    id: 'run:lead_run',
    kind: 'run',
    title: 'Lead run',
    status: 'completed',
    liveState: 'done',
    meta: { source: 'native', role: 'lead' },
    children: [
      makeTreeNode({ id: 'disp:a', parentId: 'run:lead_run', kind: 'dispatch', title: 'QA', status: 'completed', liveState: 'done', meta: { source: 'native', role: 'tester' } }),
    ],
  })
  const leadBoard = buildRoleBoard({ graph: makeGraphFixture(leadTree, { run: { runId: 'lead_run', source: 'orca', objective: 'Lead run', startedAt: 1_000, endedAt: 5_000, isActive: false, coordinatorHandle: null } }), nowMs: 200_000 })
  assert.equal(leadBoard.hubRoleId, 'lead')
  assert.equal(leadBoard.isLive, false)
})

test('computeRoleBoardLayout satisfies zero-overlap invariants across 1, 2, 4, 6, 10, 14 roles and narrow/wide viewports', () => {
  const roleLists = [
    ['coordinator'],
    ['coordinator', 'implementer'],
    ['coordinator', 'planner', 'implementer', 'reviewer'],
    ['coordinator', 'planner', 'implementer', 'reviewer', 'fixer', 'tester'],
    ['coordinator', 'planner', 'architect', 'researcher', 'explorer', 'implementer', 'reviewer', 'fixer', 'tester', 'worker'],
    ['coordinator', 'planner', 'architect', 'researcher', 'explorer', 'implementer', 'coder', 'reviewer', 'auditor', 'fixer', 'debugger', 'tester', 'verifier', 'worker'],
  ]

  for (const list of roleLists) {
    const nodes = list.map((r) => makeRoleNode(r, { isHub: r === 'coordinator', isFallbackWorker: r === 'worker' }))
    const edges: RoleBoardEdgeDto[] = []
    for (let i = 1; i < list.length; i++) {
      edges.push(makeEdge('coordinator', list[i], { count: i % 2 === 0 ? 2 : 1, isActive: i === 1 }))
      if (i > 1) {
        edges.push(makeEdge(list[i - 1], list[i], { kind: i % 3 === 0 ? 'rework' : 'handoff', reworkCount: i % 3 === 0 ? 1 : 0, count: 2 }))
      }
    }
    if (list.length >= 4) {
      edges.push(makeEdge(list[2], list[1], { kind: 'rework', reworkCount: 2, count: 3, strength: 'inferred' }))
      edges.push(makeEdge(list[2], 'coordinator', { kind: 'handoff', count: 2, hasDone: true }))
    }

    const board: RoleBoardDto = {
      subjectId: `run_${list.length}`,
      isLive: true,
      generatedAt: 100_000,
      hubRoleId: 'coordinator',
      nodes,
      edges,
      feed: [],
      summary: { roleCount: list.length, instanceCount: list.length, working: 1, waiting: 0, parked: 0, done: list.length - 1, error: 0, openGates: 0 },
    }

    for (const [vpW, vpH] of [[380, 420], [1080, 600]] as const) {
      const layout = computeRoleBoardLayout(board, { viewportWidth: vpW, viewportHeight: vpH, locale: 'zh' })
      assertLayoutInvariants(layout, `n=${list.length}:${vpW}x${vpH}`)
      if (list.length >= 4) {
        const rev1 = layout.edges.find((e) => e.fromRoleId === list[1] && e.toRoleId === list[2])
        const rev2 = layout.edges.find((e) => e.fromRoleId === list[2] && e.toRoleId === list[1])
        if (rev1 && rev2) {
          assert.notEqual(rev1.d, rev2.d, `Expected distinct bidirectional curve paths for n=${list.length}`)
        }
      }
    }
  }
})

test('inline HTML ROLE_BOARD_LAYOUT stays parity-accurate with src/panel/role-board-layout.ts', () => {
  const html = fs.readFileSync(path.join(process.cwd(), 'src/panel/index.html'), 'utf8')
  const m = html.match(/\/\/ BEGIN ROLE_BOARD_LAYOUT([\s\S]*?)\/\/ END ROLE_BOARD_LAYOUT/)
  assert.ok(m, 'Expected BEGIN/END ROLE_BOARD_LAYOUT markers in src/panel/index.html')
  const inlineMod = Function(`${m![1]}\nreturn { computeRoleBoardLayout };`)() as {
    computeRoleBoardLayout: typeof computeRoleBoardLayout
  }

  const board: RoleBoardDto = {
    subjectId: 'run_parity',
    isLive: true,
    generatedAt: 100_000,
    hubRoleId: 'coordinator',
    nodes: ['coordinator', 'planner', 'implementer', 'reviewer', 'fixer', 'worker'].map((r) =>
      makeRoleNode(r, { isHub: r === 'coordinator', isFallbackWorker: r === 'worker' })
    ),
    edges: [
      makeEdge('coordinator', 'implementer', { count: 2, isActive: true }),
      makeEdge('implementer', 'reviewer', { kind: 'handoff', count: 2 }),
      makeEdge('reviewer', 'implementer', { kind: 'rework', reworkCount: 1, count: 2 }),
      makeEdge('reviewer', 'fixer', { kind: 'rework', reworkCount: 1, count: 1, strength: 'inferred' }),
    ],
    feed: [],
    summary: { roleCount: 6, instanceCount: 6, working: 1, waiting: 0, parked: 0, done: 5, error: 0, openGates: 0 },
  }

  for (const locale of ['zh', 'en'] as const) {
    for (const [viewportWidth, viewportHeight] of [[380, 420], [1080, 620]] as const) {
      const tsRes = computeRoleBoardLayout(board, { viewportWidth, viewportHeight, locale })
      const htmlRes = inlineMod.computeRoleBoardLayout(board, { viewportWidth, viewportHeight, locale })
      assert.deepEqual(htmlRes, tsRes, `Inline ROLE_BOARD_LAYOUT drifted for ${locale}:${viewportWidth}x${viewportHeight}`)
    }
  }
})

test('OrcaCliCollector caches active run snapshots for 5s instead of 15s', async () => {
  const realNow = Date.now
  let fakeNow = 1_700_000_000_000
  let taskListCalls = 0
  Date.now = () => fakeNow
  try {
    const collector = new OrcaCliCollector(async (args) => {
      const cmd = `${args[0]}:${args[1]}`
      if (cmd === 'orchestration:task-list') {
        taskListCalls++
        return { ok: true, result: { tasks: [{ id: 't1', run_id: 'r1', task_title: 'Active task', status: 'in_progress' }] } }
      }
      if (cmd === 'orchestration:run-show') {
        return { ok: true, result: { run: { id: 'r1', objective: 'Active run', updated_at: fakeNow } } }
      }
      if (cmd === 'orchestration:gate-list') return { ok: true, result: { gates: [] } }
      if (cmd === 'orchestration:worker-list') {
        return { ok: true, result: { workers: [{ runId: 'r1', taskId: 't1', dispatchId: 'd1', workerState: 'working', dispatchStatus: 'dispatched' }], page: { hasMore: false } } }
      }
      if (cmd === 'orchestration:inbox') return { ok: true, result: { messages: [] } }
      return { ok: true, result: {} }
    })

    await collector.getRunSnapshot('r1')
    assert.equal(taskListCalls, 1)

    // Within 5s TTL -> cache hit
    fakeNow += 4_000
    await collector.getRunSnapshot('r1')
    assert.equal(taskListCalls, 1)

    // Past 5s TTL -> refreshes immediately instead of waiting 15s
    fakeNow += 1_500
    await collector.getRunSnapshot('r1')
    assert.equal(taskListCalls, 2)
  } finally {
    Date.now = realNow
  }
})

test('buildRunGraph attaches roleBoard when skipEventGraph is false', () => {
  const t0 = 1_700_000_000_000
  const file: ParsedSessionFile = {
    schemaVersion: 8,
    filePath: '/tmp/impl.jsonl',
    provider: 'codex',
    mtimeMs: t0 + 20_000,
    size: 1000,
    byteOffset: 1000,
    session: {
      provider: 'codex',
      sessionId: 'sess_rb_impl',
      parentSessionId: null,
      cwd: '/repo/app',
      branch: 'main',
      models: ['gpt-5'],
      contextWindow: 128_000,
      peakContextUsed: 12_000,
      transcriptBytes: 1000,
      artifactsBytes: 0,
      startedAt: t0 + 1_000,
      endedAt: t0 + 20_000,
      lastStatus: 'completed',
    },
    requests: [],
    parseErrors: 0,
  }
  const snap: RunSnapshot = {
    run: { id: 'run_full_rb', objective: 'Full graph test', created_at: t0 },
    tasks: [{ id: 't1', run_id: 'run_full_rb', task_title: '[Implementer] Ship UI', status: 'completed', created_at: t0, completed_at: t0 + 20_000 }],
    workers: [{ runId: 'run_full_rb', taskId: 't1', dispatchId: 'd1', agentTerminalHandle: 'term_1', workerState: 'completed', dispatchStatus: 'completed' }],
    dispatchesByTask: new Map([['t1', { id: 'd1', task_id: 't1', run_id: 'run_full_rb', assignee_orca_session_id: 'sess_rb_impl', dispatched_at: t0 + 1_000, completed_at: t0 + 20_000 }]]),
    workerDetailsByDispatch: new Map(),
    gates: [],
    warnings: [],
  }
  const graph = buildRunGraph(snap, [file], new RuntimeTracker().snapshot(), 'all', t0 + 30_000)
  assert.ok(graph.roleBoard, 'Expected roleBoard attached to RunGraphResponse')
  assertNoUndefinedKeys(graph.roleBoard)
  assert.ok(graph.roleBoard!.nodes.some((n) => n.roleId === 'coordinator'))
  assert.ok(graph.roleBoard!.nodes.some((n) => n.roleId === 'implementer'))
})
