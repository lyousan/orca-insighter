/**
 * Deterministic request-level token & cost allocation across Runs (I-04).
 *
 * Allocation priority:
 * 1. Explicit request/dispatch binding -> assigned directly to that Run (`exactRequests`).
 * 2. Unique Run time window `[startedAt, endedAt)` (half-open for non-zero spans so adjacent
 *    windows never double-count boundary timestamps) among Runs linked to the request's session
 *    -> assigned to that Run (`windowEstimatedRequests`).
 * 3. Multiple overlapping Run windows without explicit binding -> `unallocated` (ambiguous).
 * 4. Outside all linked Run windows -> `otherActivity`.
 *
 * Exact reconciliation invariant:
 *   sum(byRun) + unallocated + otherActivity === projectTotal
 * across requestCount, all token fields, and known estimatedCostUsd under the same pricing table.
 */
import type {
  AllocationBucketDto,
  CostAllocationBasis,
  RetroAllocationSummaryDto,
} from '../protocol'
import type { PricingEvalContext } from './metrics'
import type { ParsedSessionFile, RequestRecord } from './model'
import {
  estimateRequestCost,
  getBuiltinPricingIndex,
  matchModelPricing,
  type PricingMatchResult,
} from './pricing'

export interface RunAllocationWindow {
  runId: string
  startedAt: number | null
  endedAt: number | null
  sessionIds: ReadonlySet<string>
}

export interface RequestAllocationInput {
  files: readonly ParsedSessionFile[]
  runs: readonly RunAllocationWindow[]
  pricing?: PricingEvalContext
}

export interface AllocatedRequestRecord {
  request: RequestRecord
  file: ParsedSessionFile
  target: 'run' | 'unallocated' | 'other_activity'
  runId: string | null
  basis: 'time_window_estimated' | 'unallocated' | 'other_activity'
}

export interface RequestAllocationResult {
  byRun: Record<string, AllocationBucketDto>
  unallocated: AllocationBucketDto
  otherActivity: AllocationBucketDto
  projectTotal: AllocationBucketDto
  allocatedRequests: AllocatedRequestRecord[]
  basisByRun: Record<string, CostAllocationBasis>
  sharedSessionIds: string[]
}

interface MutableBucket {
  requestCount: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  totalTokens: number
  costUsdSum: number
  hasMatchedCost: boolean
  matchedCostRequests: number
  exactRequests: number
  windowEstimatedRequests: number
}

function createMutableBucket(): MutableBucket {
  return {
    requestCount: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    costUsdSum: 0,
    hasMatchedCost: false,
    matchedCostRequests: 0,
    exactRequests: 0,
    windowEstimatedRequests: 0,
  }
}

function round6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000
}

function round1(n: number): number {
  return Math.round(n * 10) / 10
}

function addToBucket(
  b: MutableBucket,
  r: RequestRecord,
  costUsd: number | null,
  basis: 'explicit' | 'window' | 'none'
): void {
  const tok = r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens + r.outputTokens
  b.requestCount++
  b.inputTokens += r.inputTokens
  b.cacheReadTokens += r.cacheReadTokens
  b.cacheWriteTokens += r.cacheWriteTokens
  b.outputTokens += r.outputTokens
  b.reasoningTokens += r.reasoningTokens
  b.totalTokens += tok
  if (costUsd !== null && Number.isFinite(costUsd)) {
    b.costUsdSum += costUsd
    b.hasMatchedCost = true
    b.matchedCostRequests++
  }
  if (basis === 'explicit') b.exactRequests++
  else if (basis === 'window') b.windowEstimatedRequests++
}

function finalizeBucket(b: MutableBucket): AllocationBucketDto {
  return {
    requestCount: b.requestCount,
    inputTokens: b.inputTokens,
    cacheReadTokens: b.cacheReadTokens,
    cacheWriteTokens: b.cacheWriteTokens,
    outputTokens: b.outputTokens,
    reasoningTokens: b.reasoningTokens,
    totalTokens: b.totalTokens,
    estimatedCostUsd: b.hasMatchedCost ? round6(b.costUsdSum) : null,
    matchedCostRequests: b.matchedCostRequests,
    costCoveragePct: b.requestCount > 0 ? round1((b.matchedCostRequests / b.requestCount) * 100) : null,
    exactRequests: b.exactRequests,
    windowEstimatedRequests: b.windowEstimatedRequests,
  }
}

function requestTotalTokens(r: RequestRecord): number {
  return r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens + r.outputTokens
}

function matchesRunWindow(ts: number, win: RunAllocationWindow, halfOpenEnd: boolean): boolean {
  const { startedAt, endedAt } = win
  if (startedAt !== null && endedAt !== null) {
    if (endedAt > startedAt) {
      // Use half-open [startedAt, endedAt) only when another Run for this session starts at endedAt
      // so adjacent windows never double-match the boundary while a Run's final request at endedAt stays attributed.
      return halfOpenEnd ? ts >= startedAt && ts < endedAt : ts >= startedAt && ts <= endedAt
    }
    return ts === startedAt
  }
  if (startedAt !== null) return ts >= startedAt
  if (endedAt !== null) return halfOpenEnd ? ts < endedAt : ts <= endedAt
  return true
}

export function allocateRequestsAcrossRuns(input: RequestAllocationInput): RequestAllocationResult {
  const pricingIndex = input.pricing?.index ?? getBuiltinPricingIndex()
  const pricingOverrides = input.pricing?.overrides ?? []
  const matchCache = new Map<string, PricingMatchResult>()
  const getMatch = (model: string | null): PricingMatchResult => {
    const key = model ?? ''
    let m = matchCache.get(key)
    if (!m) {
      m = matchModelPricing(model, pricingIndex, pricingOverrides)
      matchCache.set(key, m)
    }
    return m
  }

  // Sort runs deterministically so traversal order never alters results
  const sortedRuns = [...input.runs].sort((a, b) => a.runId.localeCompare(b.runId))

  // Index runs by sessionId to identify shared sessions & candidate windows
  const runsBySession = new Map<string, RunAllocationWindow[]>()
  for (const run of sortedRuns) {
    for (const sid of run.sessionIds) {
      let arr = runsBySession.get(sid)
      if (!arr) {
        arr = []
        runsBySession.set(sid, arr)
      }
      arr.push(run)
    }
  }
  const sharedSessionIds = [...runsBySession.entries()]
    .filter(([, arr]) => arr.length > 1)
    .map(([sid]) => sid)
    .sort()

  // Deduplicate unique requests across files (protects against duplicate collection / replays)
  const uniqueReqMap = new Map<string, { request: RequestRecord; file: ParsedSessionFile }>()
  for (const file of input.files) {
    for (const r of file.requests) {
      const dedupeKey = `${r.provider}::${r.sessionId}::${r.requestId}`
      const prev = uniqueReqMap.get(dedupeKey)
      if (!prev) {
        uniqueReqMap.set(dedupeKey, { request: r, file })
      } else {
        const prevTok = requestTotalTokens(prev.request)
        const nextTok = requestTotalTokens(r)
        if (nextTok > prevTok || (nextTok === prevTok && r.timestamp > prev.request.timestamp)) {
          uniqueReqMap.set(dedupeKey, { request: r, file })
        }
      }
    }
  }

  const orderedReqs = [...uniqueReqMap.values()].sort(
    (a, b) =>
      a.request.timestamp - b.request.timestamp ||
      a.request.sessionId.localeCompare(b.request.sessionId) ||
      a.request.requestId.localeCompare(b.request.requestId)
  )

  const byRunMut = new Map<string, MutableBucket>()
  for (const run of sortedRuns) {
    byRunMut.set(run.runId, createMutableBucket())
  }
  const unallocatedMut = createMutableBucket()
  const otherMut = createMutableBucket()
  const projectMut = createMutableBucket()
  const allocatedRequests: AllocatedRequestRecord[] = []

  for (const { request: r, file } of orderedReqs) {
    const cost = estimateRequestCost(r, getMatch(r.model)).totalUsd
    const candidateRuns = runsBySession.get(r.sessionId) ?? []
    const matchingRuns = candidateRuns.filter((win) => {
      const hasAdjacentStart =
        win.endedAt !== null &&
        candidateRuns.some((other) => other.runId !== win.runId && other.startedAt !== null && other.startedAt === win.endedAt)
      return matchesRunWindow(r.timestamp, win, hasAdjacentStart)
    })

    if (matchingRuns.length === 1) {
      const targetRunId = matchingRuns[0].runId
      const bucket = byRunMut.get(targetRunId)!
      addToBucket(bucket, r, cost, 'window')
      addToBucket(projectMut, r, cost, 'window')
      allocatedRequests.push({
        request: r,
        file,
        target: 'run',
        runId: targetRunId,
        basis: 'time_window_estimated',
      })
    } else if (matchingRuns.length > 1) {
      addToBucket(unallocatedMut, r, cost, 'none')
      addToBucket(projectMut, r, cost, 'none')
      allocatedRequests.push({
        request: r,
        file,
        target: 'unallocated',
        runId: null,
        basis: 'unallocated',
      })
    } else {
      addToBucket(otherMut, r, cost, 'none')
      addToBucket(projectMut, r, cost, 'none')
      allocatedRequests.push({
        request: r,
        file,
        target: 'other_activity',
        runId: null,
        basis: 'other_activity',
      })
    }
  }

  const byRun: Record<string, AllocationBucketDto> = {}
  const basisByRun: Record<string, CostAllocationBasis> = {}
  for (const [runId, mut] of byRunMut.entries()) {
    const fin = finalizeBucket(mut)
    byRun[runId] = fin
    if (fin.windowEstimatedRequests > 0) {
      basisByRun[runId] = 'time_window_estimated'
    } else if (fin.requestCount === 0) {
      basisByRun[runId] = 'none'
    } else {
      basisByRun[runId] = 'whole_session_fallback'
    }
  }

  return {
    byRun,
    unallocated: finalizeBucket(unallocatedMut),
    otherActivity: finalizeBucket(otherMut),
    projectTotal: finalizeBucket(projectMut),
    allocatedRequests,
    basisByRun,
    sharedSessionIds,
  }
}

/**
 * Projects `files` down to only requests allocated to `runId` (preserving session metadata
 * so files with 0 allocated requests in this Run still remain observable as linked sessions).
 */
export function buildAllocatedFilesForRun(
  matchedFiles: readonly ParsedSessionFile[],
  result: RequestAllocationResult,
  runId: string
): ParsedSessionFile[] {
  const reqsByFile = new Map<string, RequestRecord[]>()
  for (const entry of result.allocatedRequests) {
    if (entry.target !== 'run' || entry.runId !== runId) continue
    let arr = reqsByFile.get(entry.file.filePath)
    if (!arr) {
      arr = []
      reqsByFile.set(entry.file.filePath, arr)
    }
    arr.push(entry.request)
  }
  return matchedFiles.map((f) => {
    const allocReqs = reqsByFile.get(f.filePath) ?? []
    if (allocReqs.length === f.requests.length) return f
    let filteredTurns = f.turns
    if (f.turns) {
      if (allocReqs.length === 0) {
        filteredTurns = []
      } else {
        let minTs = Infinity
        let maxTs = -Infinity
        for (const r of allocReqs) {
          if (r.timestamp < minTs) minTs = r.timestamp
          if (r.timestamp > maxTs) maxTs = r.timestamp
        }
        filteredTurns = f.turns.filter((t) => t.endedAt >= minTs && t.startedAt <= maxTs)
      }
    }
    return {
      ...f,
      requests: allocReqs,
      turns: filteredTurns,
    }
  })
}

export function buildRetroAllocationSummary(
  result: RequestAllocationResult,
  runId: string,
  overlappingRunsCount: number,
  locale: 'zh' | 'en'
): RetroAllocationSummaryDto {
  const subjectBucket = result.byRun[runId] ?? finalizeBucket(createMutableBucket())
  const basis = result.basisByRun[runId] ?? 'whole_session_fallback'
  const notes: string[] = []
  if (result.unallocated.requestCount > 0) {
    notes.push(
      locale === 'zh'
        ? `有 ${result.unallocated.requestCount} 条请求位于多个 Run 重叠时间窗且缺少明确绑定，已归入待分配项以避免重复计费。`
        : `${result.unallocated.requestCount} request(s) fell inside overlapping Run windows without explicit bindings and were placed in unallocated to avoid double-counting.`
    )
  }
  if (result.otherActivity.requestCount > 0) {
    notes.push(
      locale === 'zh'
        ? `关联会话另有 ${result.otherActivity.requestCount} 条请求落在本次 Run 时间窗外，计入项目其他活动。`
        : `${result.otherActivity.requestCount} request(s) in linked sessions fell outside this Run's window and were accounted under project other activity.`
    )
  }
  return {
    basis,
    subjectBucket,
    unallocatedTokens: result.unallocated.totalTokens,
    unallocatedRequests: result.unallocated.requestCount,
    unallocatedCostUsd: result.unallocated.estimatedCostUsd,
    otherActivityTokens: result.otherActivity.totalTokens,
    otherActivityRequests: result.otherActivity.requestCount,
    otherActivityCostUsd: result.otherActivity.estimatedCostUsd,
    sharedSessionsCount: result.sharedSessionIds.length,
    overlappingRunsCount,
    note: notes.length > 0 ? notes.join(' ') : null,
  }
}
