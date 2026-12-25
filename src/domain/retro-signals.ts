/**
 * Shared lightweight session telemetry signal helpers.
 * Safe backward-compatible fallback for archived sessions lacking `session.signals`.
 */
import type { ParsedSessionFile, RequestRecord, SessionSignals } from './model'

const COMPACTION_RATIO = 0.65
const COMPACTION_MIN_DROP = 15_000
const COMPACTION_MIN_PREV = 30_000

export function deriveCompactionCountFromRequests(requests: readonly RequestRecord[]): number {
  let prev = 0
  let count = 0
  for (const r of requests) {
    const cur = r.contextUsed ?? 0
    if (cur <= 0) continue
    if (prev >= COMPACTION_MIN_PREV && cur <= prev * COMPACTION_RATIO && prev - cur >= COMPACTION_MIN_DROP) {
      count++
    }
    prev = cur
  }
  return count
}

export function resolveSessionSignals(file: ParsedSessionFile): SessionSignals {
  const s = file.session.signals
  if (s) {
    return {
      abortedCount: Number.isFinite(s.abortedCount) && s.abortedCount > 0 ? s.abortedCount : 0,
      errorCount: Number.isFinite(s.errorCount) && s.errorCount > 0 ? s.errorCount : 0,
      toolErrorCount: Number.isFinite(s.toolErrorCount) && s.toolErrorCount > 0 ? s.toolErrorCount : 0,
      consecutiveToolErrorMax:
        Number.isFinite(s.consecutiveToolErrorMax) && s.consecutiveToolErrorMax > 0
          ? s.consecutiveToolErrorMax
          : 0,
      compactionCount: Number.isFinite(s.compactionCount) && s.compactionCount > 0 ? s.compactionCount : 0,
    }
  }
  return {
    abortedCount: 0,
    errorCount: file.session.lastStatus === 'error' ? 1 : 0,
    toolErrorCount: 0,
    consecutiveToolErrorMax: 0,
    compactionCount: deriveCompactionCountFromRequests(file.requests),
  }
}
