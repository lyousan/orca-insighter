/**
 * Shared lightweight session telemetry signal helpers.
 * Safe backward-compatible fallback for archived sessions lacking `session.signals`.
 */
import type { ParsedSessionFile, RequestRecord, SessionSignals } from './model'

export function sanitizeSingleLine(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') return null
  const clean = raw
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return null
  return clean.length <= maxLen ? clean : clean.slice(0, maxLen)
}

export const RETRO_THRESHOLDS = {
  TOOL_ERROR_STREAK_WARN: 3,
  TOOL_ERROR_STREAK_CRIT: 5,
  PING_PONG_LOOP_WARN_ROUNDS: 2,
  PING_PONG_LOOP_CRIT_ROUNDS: 4,
  COMPACTION_RATIO: 0.65,
  COMPACTION_MIN_DROP: 15_000,
  COMPACTION_MIN_PREV: 30_000,
  COMPACTION_RUN_WARN: 2,
  COMPACTION_RUN_CRIT: 4,
  CACHE_CLIFF_DROP_PCT: 40,
  CACHE_CLIFF_CRIT_PCT: 60,
  GATE_OR_INBOX_WAIT_MS: 120_000,
  GATE_OR_INBOX_CRIT_MS: 600_000,
} as const

export interface InferredCompactionEvent {
  ts: number
  prevContext: number
  nextContext: number
}

export function detectInferredCompactionsFromRequests(
  requests: readonly RequestRecord[]
): InferredCompactionEvent[] {
  let prev = 0
  const events: InferredCompactionEvent[] = []
  for (const r of requests) {
    const cur = r.contextUsed ?? 0
    if (cur <= 0) continue
    if (
      prev >= RETRO_THRESHOLDS.COMPACTION_MIN_PREV &&
      cur <= prev * RETRO_THRESHOLDS.COMPACTION_RATIO &&
      prev - cur >= RETRO_THRESHOLDS.COMPACTION_MIN_DROP
    ) {
      events.push({ ts: r.timestamp, prevContext: prev, nextContext: cur })
    }
    prev = cur
  }
  return events
}

export function deriveCompactionCountFromRequests(requests: readonly RequestRecord[]): number {
  return detectInferredCompactionsFromRequests(requests).length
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
