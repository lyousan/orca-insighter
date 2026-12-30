import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { InsighterService } from '../src/cli/runtime'
import { buildSessionSubagentGraph } from '../src/domain/join'
import type { AgentProvider, ParsedSessionFile, RequestRecord, SemanticMeta } from '../src/domain/model'
import { getBuiltinPricingIndex } from '../src/domain/pricing'
import { querySessions } from '../src/domain/requests'
import { buildRetroReport } from '../src/domain/retro'
import {
  extractTitleFallbackMeta,
  isCoordinatorDispatchTitle,
  resolveSemanticMeta,
} from '../src/domain/semantic-meta'
import { resolveSessionLinks } from '../src/domain/session-links'
import type { RunGraphResponse } from '../src/protocol'
import { OrcaCliCollector, type OrcaCliRunner } from '../src/worker/collectors/orca-cli'
import { WorktreeSpaceCollector } from '../src/worker/collectors/worktree-space'
import { executeRetroQuery } from '../src/worker/retro-runner'
import { RuntimeTracker } from '../src/worker/store/runtime-tracker'

const BASE_TS = Date.now() - 3_600_000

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

function makeFile(opts: {
  sessionId: string
  provider?: AgentProvider
  cwd?: string
  title?: string
  agentRole?: string | null
  coordinatedRunIds?: string[]
  parentSessionId?: string | null
  startMs?: number
  endMs?: number
  inputTokens?: number
  outputTokens?: number
}): ParsedSessionFile {
  const provider = opts.provider ?? 'codex'
  const startMs = opts.startMs ?? BASE_TS
  const endMs = opts.endMs ?? startMs + 60_000
  const model = 'gpt-5'
  const req: RequestRecord = {
    requestId: `req_${opts.sessionId}_1`,
    provider,
    sessionId: opts.sessionId,
    timestamp: startMs + 10_000,
    model,
    inputTokens: opts.inputTokens ?? 10_000,
    outputTokens: opts.outputTokens ?? 2_000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    durationMs: 5_000,
    durationKind: 'reported',
    contextUsed: 12_000,
    summary: 'step',
  }
  const session: ParsedSessionFile['session'] = {
    provider,
    sessionId: opts.sessionId,
    parentSessionId: opts.parentSessionId ?? null,
    cwd: opts.cwd ?? '/workspace/proj',
    branch: 'main',
    title: opts.title ?? opts.sessionId,
    models: [model],
    contextWindow: 200_000,
    peakContextUsed: 12_000,
    transcriptBytes: 2048,
    artifactsBytes: 0,
    startedAt: startMs,
    endedAt: endMs,
    lastStatus: 'completed',
  }
  if (opts.agentRole !== undefined) session.agentRole = opts.agentRole
  if (opts.coordinatedRunIds) session.coordinatedRunIds = opts.coordinatedRunIds
  return {
    filePath: `/tmp/issue-2/${provider}-${opts.sessionId}.jsonl`,
    provider,
    mtimeMs: endMs,
    size: 2048,
    offset: 2048,
    session,
    requests: [req],
    turns: [
      {
        startedAt: startMs,
        endedAt: endMs,
        llmMs: 5_000,
        toolMs: 0,
        inTurnWaitMs: 0,
        models: [model],
      },
    ],
    parseErrors: 0,
  }
}

function makeRunGraphWithSingleCoordinator(opts: {
  runId: string
  coordSessionId: string
  confidence?: 'exact' | 'inferred'
  treeMeta?: SemanticMeta
  treeSessionId?: string | null
  workerSessionId?: string
}): RunGraphResponse {
  const confidence = opts.confidence ?? 'inferred'
  const tree: RunGraphResponse['tree'] = {
    id: `run:${opts.runId}`,
    parentId: null,
    kind: 'run',
    title: opts.runId,
    status: 'completed',
    provider: 'codex',
    confidence,
    linkSource: confidence === 'exact' ? 'env_or_meta' : 'heuristic',
    reworkCount: 0,
    isFollowUp: false,
    isRetry: false,
    followUpOf: null,
    retryOf: null,
    deps: [],
    startedAt: BASE_TS,
    endedAt: BASE_TS + 60_000,
    wallMs: 60_000,
    activeMs: 5_000,
    waitMs: 55_000,
    idleMs: 0,
    rawSpanMs: 60_000,
    tokens: 12_000,
    requestCount: 1,
    sessionId: opts.treeSessionId !== undefined ? opts.treeSessionId : opts.coordSessionId,
    workspacePath: '/workspace/proj',
    waitingOnHuman: null,
    children: opts.workerSessionId
      ? [
          {
            id: `disp:d_${opts.runId}`,
            parentId: `run:${opts.runId}`,
            kind: 'dispatch',
            title: 'Implementer worker',
            status: 'completed',
            provider: 'agy',
            confidence: 'exact',
            linkSource: 'env_or_meta',
            reworkCount: 0,
            isFollowUp: false,
            isRetry: false,
            followUpOf: null,
            retryOf: null,
            deps: [],
            startedAt: BASE_TS + 5_000,
            endedAt: BASE_TS + 50_000,
            wallMs: 45_000,
            activeMs: 5_000,
            waitMs: 40_000,
            idleMs: 0,
            rawSpanMs: 45_000,
            tokens: 6_000,
            requestCount: 1,
            sessionId: opts.workerSessionId,
            workspacePath: '/workspace/proj',
            waitingOnHuman: null,
            meta: { source: 'title_fallback', role: 'implementer' },
            children: [],
          },
        ]
      : [],
    ...(opts.treeMeta ? { meta: opts.treeMeta } : {}),
  }
  const coordLink = {
    status: confidence === 'exact' ? 'bound_exact' as const : 'bound_inferred' as const,
    confidence,
    linkSource: confidence === 'exact' ? 'env_or_meta' as const : 'heuristic' as const,
    sessionId: opts.coordSessionId,
    handle: null,
    provider: 'codex' as const,
    reason: confidence === 'exact' ? 'direct_match' : 'inferred_single_coordinator',
    missingReason: null,
    candidateCount: 1,
  }
  return {
    run: {
      runId: opts.runId,
      source: 'orca',
      provider: 'codex',
      objective: 'Issue #11 orchestration',
      startedAt: BASE_TS,
      endedAt: BASE_TS + 60_000,
      coordinatorHandle: null,
      coordinatorLink: coordLink,
      ...(opts.treeMeta ? { meta: opts.treeMeta } : {}),
    },
    tree,
    edges: [],
    timeline: { minMs: BASE_TS, maxMs: BASE_TS + 60_000, lanes: [] },
    gates: [],
    summary: {
      taskCount: 1,
      dispatchCount: opts.workerSessionId ? 1 : 0,
      subagentCount: 0,
      gateCount: 0,
      reworkCount: 0,
      followUpCount: 0,
      retryCount: 0,
      maxChainDepth: 0,
      exactCount: opts.workerSessionId ? 1 : 0,
      inferredCount: confidence === 'inferred' ? 1 : 0,
      unlinkedCount: 0,
      wallMs: 60_000,
      activeMs: 5_000,
      waitMs: 55_000,
      idleMs: 0,
      totalTokens: 12_000,
      pricingStatus: 'full',
      waitBreakdown: {
        inTurnWaitMs: 0,
        humanGateWaitMs: 0,
        dependencyWaitMs: 0,
        retryBackoffMs: 0,
        otherWaitMs: 55_000,
      },
    },
    warnings: [],
  }
}

test('isCoordinatorDispatchTitle and resolveSemanticMeta prioritize coordinator dispatch phrasing over plain role words', () => {
  const zhDispatch = '$jsk-workflow-orca issue#11，派agy为implementer，codex为reviewer，按照规约开始推进'
  assert.equal(isCoordinatorDispatchTitle(zhDispatch), true)
  const zhTitleMeta = extractTitleFallbackMeta(zhDispatch)
  assert.ok(zhTitleMeta)
  assert.equal(zhTitleMeta.role, 'coordinator')
  assert.equal(zhTitleMeta.source, 'title_fallback')

  const slashPrefix = '/my-workflow-orca ship feature'
  assert.equal(isCoordinatorDispatchTitle(slashPrefix), true)
  assert.equal(extractTitleFallbackMeta(slashPrefix)?.role, 'coordinator')

  const enDispatch = 'Dispatch agy as implementer and codex as reviewer'
  assert.equal(isCoordinatorDispatchTitle(enDispatch), true)
  assert.equal(extractTitleFallbackMeta(enDispatch)?.role, 'coordinator')
  assert.equal(isCoordinatorDispatchTitle('assign codex to be reviewer'), true)

  // Passive Chinese phrasing and English "for <Role>" must not be misclassified as coordinator
  for (const [passiveTitle, expectedRole] of [
    ['被指派为 implementer', 'implementer'],
    ['被安排为 reviewer', 'reviewer'],
    ['dispatch #14 for Implementer', 'implementer'],
  ] as const) {
    assert.equal(isCoordinatorDispatchTitle(passiveTitle), false, passiveTitle)
    assert.equal(extractTitleFallbackMeta(passiveTitle)?.role, expectedRole, passiveTitle)
  }

  // Worker titles remain unaffected
  assert.equal(isCoordinatorDispatchTitle('prismitm #1 / Wave 0 / #2 · agy Implementer'), false)
  assert.equal(
    resolveSemanticMeta({ title: 'prismitm #1 / Wave 0 / #2 · agy Implementer', nativeRole: 'worker' })?.role,
    'implementer'
  )
  assert.equal(resolveSemanticMeta({ title: '[Implementer-R1] Add cache' })?.role, 'implementer')

  // Explicit bracket role tag wins over prose heuristic in extractTitleFallbackMeta
  const bracketWins = extractTitleFallbackMeta('[Reviewer] Dispatch agy as implementer')
  assert.equal(bracketWins?.role, 'reviewer')

  // isCoordinator overrides title_fallback and nativeRole while preserving non-role fields
  const coordOverrides = resolveSemanticMeta({
    title: '[Implementer] #11 handle task',
    nativeRole: 'reviewer',
    isCoordinator: true,
  })
  assert.ok(coordOverrides)
  assert.equal(coordOverrides.source, 'native')
  assert.equal(coordOverrides.role, 'coordinator')
  assert.equal(coordOverrides.workItem, '#11')

  // meta_comment still wins over isCoordinator
  const commentWins = resolveSemanticMeta({
    title: '$jsk-workflow-orca #11，派agy为implementer',
    isCoordinator: true,
    spec: '<!-- meta: {"role":"reviewer","stage":"audit"} -->',
  })
  assert.ok(commentWins)
  assert.equal(commentWins.source, 'meta_comment')
  assert.equal(commentWins.role, 'reviewer')
  assert.equal(commentWins.stage, 'audit')
  assert.equal(commentWins.workItem, '#11')
})

test('resolveSessionLinks forces coordinator agentRole for single inferred coordinatorLink over title_fallback', () => {
  const coordSid = '01a2c266-coord-single'
  const coordFile = makeFile({
    sessionId: coordSid,
    title: '[Implementer] mislabeled coordinator title',
  })
  const runGraph = makeRunGraphWithSingleCoordinator({
    runId: 'run_single_coord',
    coordSessionId: coordSid,
    confidence: 'inferred',
    treeMeta: { source: 'title_fallback', role: 'implementer' },
  })
  const prebuilt = new Map<string, RunGraphResponse>([['run_single_coord', runGraph]])
  const resolved = resolveSessionLinks({
    snapshots: [],
    files: [coordFile],
    bindings: new RuntimeTracker().snapshot(),
    orcaSourceStatus: 'available',
    checkedScope: 'all_runs',
    prebuiltGraphs: prebuilt,
    nowMs: BASE_TS + 120_000,
  })
  const link = resolved.links.get(coordSid)
  assert.ok(link)
  assert.equal(link.runId, 'run_single_coord')
  assert.equal(link.confidence, 'inferred')
  assert.equal(link.agentRole, 'coordinator')

  // meta_comment explicit role is preserved
  const commentGraph = makeRunGraphWithSingleCoordinator({
    runId: 'run_comment_coord',
    coordSessionId: 'coord_comment',
    confidence: 'inferred',
    treeMeta: { source: 'meta_comment', role: 'architect' },
  })
  const commentResolved = resolveSessionLinks({
    snapshots: [],
    files: [makeFile({ sessionId: 'coord_comment' })],
    bindings: new RuntimeTracker().snapshot(),
    orcaSourceStatus: 'available',
    checkedScope: 'all_runs',
    prebuiltGraphs: new Map([['run_comment_coord', commentGraph]]),
    nowMs: BASE_TS + 120_000,
  })
  assert.equal(commentResolved.links.get('coord_comment')?.agentRole, 'architect')
})

test('coordinatedRunIds forces coordinator role in buildSessionSubagentGraph and querySessions', () => {
  const sid = '01a2c266-coord-meta'
  const file = makeFile({
    sessionId: sid,
    title: '[Implementer] #11 run coordinator',
    coordinatedRunIds: ['run_11'],
  })

  const subGraph = buildSessionSubagentGraph(sid, [file], new RuntimeTracker().snapshot(), 'all', BASE_TS + 120_000)
  assert.ok(subGraph)
  assert.equal(subGraph.tree.meta?.source, 'native')
  assert.equal(subGraph.tree.meta?.role, 'coordinator')
  assert.equal(subGraph.tree.meta?.workItem, '#11')

  const sessionsResp = querySessions(
    [file],
    { scope: 'all', dateRange: 'all' },
    { historyDays: 30, activeWorkspacePath: '/workspace/proj', nowMs: BASE_TS + 120_000 }
  )
  assert.equal(sessionsResp.items.length, 1)
  assert.equal(sessionsResp.items[0].agentRole, 'coordinator')
})

test('buildRetroReport forces coordinator role in byRole over title_fallback for linked coordinator or coordinatedRunIds', () => {
  const coordSid = '01a2c266-retro-coord'
  const coordFile = makeFile({
    sessionId: coordSid,
    title: '[Implementer] #11 coordinator session',
    inputTokens: 10_000,
    outputTokens: 2_000,
  })
  const runGraph = makeRunGraphWithSingleCoordinator({
    runId: 'run_retro_single',
    coordSessionId: coordSid,
    confidence: 'inferred',
    treeMeta: { source: 'title_fallback', role: 'implementer', workItem: '#11' },
  })
  const report = buildRetroReport({
    subjectType: 'run',
    subjectId: 'run_retro_single',
    subjectLabel: 'Run single coord',
    files: [coordFile],
    graph: runGraph,
    locale: 'en',
    nowMs: BASE_TS + 120_000,
  })
  assert.equal(report.breakdowns.byRole.length, 1)
  assert.equal(report.breakdowns.byRole[0].key, 'coordinator')
  assert.equal(report.breakdowns.byRole[0].sharePct, 100)
  assertNoUndefined(report)

  // Session with coordinatedRunIds overrides sessionMetaById title_fallback while preserving workItem
  const metaFile = makeFile({
    sessionId: 'coord_with_runs',
    title: '[Implementer] #11',
    coordinatedRunIds: ['run_abc'],
  })
  const metaReport = buildRetroReport({
    subjectType: 'session',
    subjectId: 'coord_with_runs',
    subjectLabel: 'Coord session',
    files: [metaFile],
    sessionMetaById: new Map([
      ['coord_with_runs', { source: 'title_fallback', role: 'implementer', workItem: '#11' }],
    ]),
    locale: 'en',
    nowMs: BASE_TS + 120_000,
  })
  assert.equal(metaReport.breakdowns.byRole.length, 1)
  assert.equal(metaReport.breakdowns.byRole[0].key, 'coordinator')
  assert.equal(metaReport.breakdowns.byRole[0].sharePct, 100)
  assert.equal(metaReport.breakdowns.byWorkItem[0]?.key, '#11')

  // meta_comment role is still preserved over coordinatorLink
  const commentReport = buildRetroReport({
    subjectType: 'run',
    subjectId: 'run_retro_comment',
    subjectLabel: 'Run comment coord',
    files: [coordFile],
    coordinatorLink: runGraph.run.coordinatorLink,
    sessionMetaById: new Map([[coordSid, { source: 'meta_comment', role: 'architect' }]]),
    locale: 'en',
    nowMs: BASE_TS + 120_000,
  })
  assert.equal(commentReport.breakdowns.byRole[0]?.key, 'architect')
})

test('executeRetroQuery attributes coordinator role across run, session, and scope without tagging standalone sessions', async () => {
  const coordSid = '01a2c266-runner-coord'
  const workerSid = 'worker-agy-1'
  const standaloneSid = 'standalone-plain-1'
  const dispatchTitleSid = 'dispatch-title-only-1'
  const coordinatedIdsSid = 'coord-ids-only-1'

  const coordFile = makeFile({
    sessionId: coordSid,
    title: '$jsk-workflow-orca issue#11，派agy为implementer，codex为reviewer，按照规约开始推进',
    inputTokens: 10_000,
    outputTokens: 2_000,
  })
  const coordMislabeledFile = makeFile({
    sessionId: '01a2c266-sibling-link',
    title: '[Implementer] #11 sibling linked coordinator',
    inputTokens: 10_000,
    outputTokens: 2_000,
  })
  const workerFile = makeFile({
    sessionId: workerSid,
    provider: 'agy',
    title: 'Implementer worker',
    inputTokens: 5_000,
    outputTokens: 1_000,
  })
  const standaloneFile = makeFile({
    sessionId: standaloneSid,
    title: 'Refactor README formatting',
    inputTokens: 4_000,
    outputTokens: 1_000,
  })
  const dispatchTitleFile = makeFile({
    sessionId: dispatchTitleSid,
    title: '$jsk-workflow-orca issue#11，派agy为implementer，codex为reviewer，按照规约开始推进',
    inputTokens: 8_000,
    outputTokens: 2_000,
  })
  const coordinatedIdsFile = makeFile({
    sessionId: coordinatedIdsSid,
    title: '[Implementer] #12 coordinator',
    coordinatedRunIds: ['run_other'],
    inputTokens: 8_000,
    outputTokens: 2_000,
  })

  const siblingGraph = makeRunGraphWithSingleCoordinator({
    runId: 'run_sib_coord',
    coordSessionId: coordMislabeledFile.session.sessionId,
    confidence: 'inferred',
    treeMeta: { source: 'title_fallback', role: 'implementer' },
    treeSessionId: null,
    workerSessionId: workerSid,
  })

  const allFiles = [coordFile, coordMislabeledFile, workerFile, standaloneFile, dispatchTitleFile, coordinatedIdsFile]
  const resolvedLinks = resolveSessionLinks({
    snapshots: [],
    files: allFiles,
    bindings: new RuntimeTracker().snapshot(),
    orcaSourceStatus: 'available',
    checkedScope: 'all_runs',
    prebuiltGraphs: new Map([['run_sib_coord', siblingGraph]]),
    nowMs: BASE_TS + 120_000,
  })

  const deps = {
    allFiles,
    pricing: { index: getBuiltinPricingIndex(), overrides: [] },
    sessionLinks: resolvedLinks.links,
    linkCoverage: resolvedLinks.coverage,
    siblingRunGraphs: resolvedLinks.graphsByRunId,
    trackerSnapshot: new RuntimeTracker().snapshot(),
    worktreeSpace: new WorktreeSpaceCollector(),
    defaultWorkspacePath: '/workspace/proj',
    defaultHistoryDays: 30,
    indexedDays: 30,
    defaultLocale: 'en' as const,
    getRunGraph: async (runId) => {
      if (runId.startsWith('session:')) {
        const sub = buildSessionSubagentGraph(
          runId.slice('session:'.length),
          allFiles,
          new RuntimeTracker().snapshot(),
          'all',
          BASE_TS + 120_000
        )
        assert.ok(sub)
        return sub
      }
      return siblingGraph
    },
    resolveScopeMeta: () => ({
      scope: 'all' as const,
      selectedProjectId: null,
      selectedWorkspacePath: null,
      childWorktrees: [],
      projectRootPaths: [],
      excludeRootPaths: [],
    }),
    sampleContexts: async () => [],
    shortWorkspaceLabel: (p: string) => p,
  }

  // 1) subjectType: 'run' with single inferred coordinatorLink (where tree.sessionId is null)
  const runReport = await executeRetroQuery({ subjectType: 'run', runId: 'run_sib_coord', locale: 'en' }, deps)
  const runCoordRow = runReport.breakdowns.byRole.find((r) => r.key === 'coordinator')
  const runImplRow = runReport.breakdowns.byRole.find((r) => r.key === 'implementer')
  assert.ok(runCoordRow, 'expected coordinator role in run retro')
  assert.equal(runCoordRow.tokens, 12_000)
  assert.ok(runImplRow, 'expected worker implementer role in run retro')
  assert.equal(runImplRow.tokens, 6_000)

  // 2) subjectType: 'session' hitting sibling Run's coordinatorLink (even with [Implementer] title!)
  const sibSessionReport = await executeRetroQuery(
    { subjectType: 'session', sessionId: coordMislabeledFile.session.sessionId, locale: 'en' },
    deps
  )
  assert.equal(sibSessionReport.breakdowns.byRole.length, 1)
  assert.equal(sibSessionReport.breakdowns.byRole[0].key, 'coordinator')
  assert.equal(sibSessionReport.breakdowns.byRole[0].sharePct, 100)

  // 2b) subjectType: 'run' with session:<id> hitting sibling Run's coordinatorLink
  const sibSessionRunReport = await executeRetroQuery(
    { subjectType: 'run', runId: `session:${coordMislabeledFile.session.sessionId}`, locale: 'en' },
    deps
  )
  assert.equal(sibSessionRunReport.breakdowns.byRole.length, 1)
  assert.equal(sibSessionRunReport.breakdowns.byRole[0].key, 'coordinator')
  assert.equal(sibSessionRunReport.breakdowns.byRole[0].sharePct, 100)
  assertNoUndefined(sibSessionRunReport)

  // 3) subjectType: 'session' with dispatch workflow title only
  const titleSessionReport = await executeRetroQuery(
    { subjectType: 'session', sessionId: dispatchTitleSid, locale: 'en' },
    deps
  )
  assert.equal(titleSessionReport.breakdowns.byRole.length, 1)
  assert.equal(titleSessionReport.breakdowns.byRole[0].key, 'coordinator')
  assert.equal(titleSessionReport.breakdowns.byRole[0].sharePct, 100)

  // 4) subjectType: 'session' with coordinatedRunIds only
  const idsSessionReport = await executeRetroQuery(
    { subjectType: 'session', sessionId: coordinatedIdsSid, locale: 'en' },
    deps
  )
  assert.equal(idsSessionReport.breakdowns.byRole.length, 1)
  assert.equal(idsSessionReport.breakdowns.byRole[0].key, 'coordinator')
  assert.equal(idsSessionReport.breakdowns.byRole[0].sharePct, 100)

  // 5) subjectType: 'scope': overrides coordinator sessions only (sibling-linked coord + coordinatedRunIds => coordinator; non-coord link & standalone untouched)
  const scopeReport = await executeRetroQuery(
    { subjectType: 'scope', scope: 'all', dateRange: 'all', locale: 'en' },
    deps
  )
  const scopeCoord = scopeReport.breakdowns.byRole.find((r) => r.key === 'coordinator')
  const scopeImpl = scopeReport.breakdowns.byRole.find((r) => r.key === 'implementer')
  assert.ok(scopeCoord)
  assert.equal(scopeCoord.tokens, 22_000) // coordMislabeled (12k) + coordinatedIds (10k)
  assert.equal(scopeImpl, undefined)
})

test('InsighterService.getRetro resolves sibling Run coordinatorLink for subjectType="session"', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-issue2-b-'))
  try {
    const codexDir = path.join(tmp, 'codex')
    const piDir = path.join(tmp, 'pi')
    const agyDir = path.join(tmp, 'agy')
    fs.mkdirSync(codexDir, { recursive: true })
    fs.mkdirSync(piDir, { recursive: true })
    fs.mkdirSync(agyDir, { recursive: true })

    const coordSid = '01a2c266-cli-coord'
    const ts0 = new Date(BASE_TS).toISOString()
    const ts1 = new Date(BASE_TS + 1_000).toISOString()
    const ts2 = new Date(BASE_TS + 5_000).toISOString()
    const lines = [
      JSON.stringify({
        timestamp: ts0,
        ordinal: 0,
        type: 'session_meta',
        payload: {
          id: coordSid,
          session_id: coordSid,
          timestamp: ts0,
          cwd: '/workspace/proj',
          originator: 'orca',
          context_window: 200_000,
        },
      }),
      JSON.stringify({
        timestamp: ts0,
        ordinal: 1,
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '[Implementer] #11 mislabeled cli coordinator' }],
        },
      }),
      JSON.stringify({
        timestamp: ts1,
        ordinal: 2,
        type: 'turn_context',
        payload: { turn_id: 't1', root_turn_id: 't1', cwd: '/workspace/proj', model: 'gpt-5' },
      }),
      JSON.stringify({
        timestamp: ts2,
        ordinal: 3,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 10_000,
              cached_input_tokens: 0,
              cache_write_input_tokens: 0,
              output_tokens: 2_000,
              reasoning_output_tokens: 0,
              total_tokens: 12_000,
            },
            last_token_usage: {
              input_tokens: 10_000,
              cached_input_tokens: 0,
              cache_write_input_tokens: 0,
              output_tokens: 2_000,
              reasoning_output_tokens: 0,
              total_tokens: 12_000,
            },
            model_context_window: 200_000,
          },
        },
      }),
    ]
    fs.writeFileSync(path.join(codexDir, 'coord.jsonl'), `${lines.join('\n')}\n`, 'utf8')

    const mockCli = new OrcaCliCollector(async (args) => {
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { ok: true, result: { worktrees: [] } }
      }
      if (args[1] === 'run-list') {
        return {
          ok: true,
          result: { runs: [{ id: 'run_cli_1', objective: 'Issue #11 run' }], nextCursor: null },
        }
      }
      if (args[1] === 'worker-list') {
        return {
          ok: true,
          result: {
            workers: [
              {
                dispatchId: 'disp_cli_1',
                taskId: 'task_cli_1',
                runId: 'run_cli_1',
                workerState: 'settled',
                projection: { workspace: { id: 'p::/workspace/proj' }, provider: { id: 'agy' } },
              },
            ],
            page: { hasMore: false, nextCursor: null },
          },
        }
      }
      if (args[1] === 'run-show') {
        return { ok: true, result: { run: { id: 'run_cli_1', objective: 'Issue #11 run' } } }
      }
      if (args[1] === 'task-list') {
        return {
          ok: true,
          result: {
            tasks: [
              {
                id: 'task_cli_1',
                run_id: 'run_cli_1',
                task_title: 'Worker task',
                status: 'completed',
                created_at: ts0,
                completed_at: ts2,
              },
            ],
          },
        }
      }
      if (args[1] === 'dispatch-show') {
        return {
          ok: true,
          result: {
            dispatch: {
              id: 'disp_cli_1',
              task_id: 'task_cli_1',
              run_id: 'run_cli_1',
              creator_orca_session_id: coordSid,
              dispatched_at: ts0,
              completed_at: ts2,
            },
          },
        }
      }
      if (args[1] === 'gate-list') return { ok: true, result: { gates: [] } }
      return { ok: true, result: {} }
    })

    const mockSpace = new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '' }))
    const svc = new InsighterService({
      roots: { codexDir, piDir, agyOrcaDir: agyDir, agyGeminiDir: path.join(tmp, 'missing-gem') },
      cli: mockCli,
      worktreeSpace: mockSpace,
      defaultWorkspacePath: '/workspace/proj',
      refreshTtlMs: 60_000,
    })

    const report = await svc.getRetro({
      subjectType: 'session',
      sessionId: coordSid,
      locale: 'en',
    })
    assert.equal(report.breakdowns.byRole.length, 1)
    assert.equal(report.breakdowns.byRole[0].key, 'coordinator')
    assert.equal(report.breakdowns.byRole[0].sharePct, 100)
    assertNoUndefined(report)

    const sessionRunReport = await svc.getRetro({
      subjectType: 'run',
      runId: `session:${coordSid}`,
      locale: 'en',
    })
    assert.equal(sessionRunReport.breakdowns.byRole.length, 1)
    assert.equal(sessionRunReport.breakdowns.byRole[0].key, 'coordinator')
    assert.equal(sessionRunReport.breakdowns.byRole[0].sharePct, 100)
    assertNoUndefined(sessionRunReport)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
