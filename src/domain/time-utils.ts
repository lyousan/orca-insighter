/**
 * Shared interval-merging, subtraction, and multi-agent parallelism sweep-line utilities.
 */

export interface TimeInterval {
  startMs: number
  endMs: number
}

export interface ParallelismStats {
  agentWorkMs: number
  effectiveWallMs: number
  parallelismRatio: number | null
  timeSavedMs: number
  maxConcurrency: number
}

export const LLM_STEP_CAP_MS = 180_000
export const TOOL_STEP_CAP_MS = 600_000
export const TURN_IDLE_SPLIT_MS = 300_000
export const TURN_MAX_OPEN_GAP_MS = 1_800_000

export function mergeIntervals(intervals: readonly TimeInterval[]): TimeInterval[] {
  const valid = intervals
    .filter((iv) => Number.isFinite(iv.startMs) && Number.isFinite(iv.endMs) && iv.endMs > iv.startMs)
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
  if (valid.length === 0) return []
  const out: TimeInterval[] = [{ startMs: valid[0].startMs, endMs: valid[0].endMs }]
  for (let i = 1; i < valid.length; i++) {
    const cur = valid[i]
    const prev = out[out.length - 1]
    if (cur.startMs <= prev.endMs) {
      if (cur.endMs > prev.endMs) prev.endMs = cur.endMs
    } else {
      out.push({ startMs: cur.startMs, endMs: cur.endMs })
    }
  }
  return out
}

export function sumIntervalsMs(intervals: readonly TimeInterval[]): number {
  let total = 0
  for (const iv of intervals) {
    if (iv.endMs > iv.startMs) total += iv.endMs - iv.startMs
  }
  return total
}

export function subtractIntervals(
  base: readonly TimeInterval[],
  subtract: readonly TimeInterval[]
): TimeInterval[] {
  const normBase = mergeIntervals(base)
  if (normBase.length === 0) return []
  const normSub = mergeIntervals(subtract)
  if (normSub.length === 0) return normBase

  const out: TimeInterval[] = []
  let sIdx = 0
  for (const b of normBase) {
    let cursor = b.startMs
    while (sIdx < normSub.length && normSub[sIdx].endMs <= cursor) sIdx++
    let j = sIdx
    while (j < normSub.length && normSub[j].startMs < b.endMs) {
      const s = normSub[j]
      if (s.startMs > cursor) {
        out.push({ startMs: cursor, endMs: s.startMs })
      }
      if (s.endMs > cursor) cursor = s.endMs
      if (cursor >= b.endMs) break
      j++
    }
    if (cursor < b.endMs) {
      out.push({ startMs: cursor, endMs: b.endMs })
    }
  }
  return out
}

export function computeParallelism(intervals: readonly TimeInterval[]): ParallelismStats {
  const valid = intervals.filter(
    (iv) => Number.isFinite(iv.startMs) && Number.isFinite(iv.endMs) && iv.endMs > iv.startMs
  )
  if (valid.length === 0) {
    return {
      agentWorkMs: 0,
      effectiveWallMs: 0,
      parallelismRatio: null,
      timeSavedMs: 0,
      maxConcurrency: 0,
    }
  }

  let agentWorkMs = 0
  const events: Array<{ t: number; delta: number }> = []
  for (const iv of valid) {
    agentWorkMs += iv.endMs - iv.startMs
    events.push({ t: iv.startMs, delta: 1 }, { t: iv.endMs, delta: -1 })
  }
  // End events (-1) sort before start events (+1) at identical timestamps so touching intervals do not spike concurrency.
  events.sort((a, b) => a.t - b.t || a.delta - b.delta)

  let active = 0
  let maxConcurrency = 0
  let effectiveWallMs = 0
  let prevT = events[0].t
  for (const ev of events) {
    if (active > 0 && ev.t > prevT) {
      effectiveWallMs += ev.t - prevT
    }
    active += ev.delta
    if (active > maxConcurrency) maxConcurrency = active
    prevT = ev.t
  }

  const timeSavedMs = Math.max(0, agentWorkMs - effectiveWallMs)
  const parallelismRatio =
    effectiveWallMs > 0 ? Math.max(1, Math.round((agentWorkMs / effectiveWallMs) * 100) / 100) : null
  return {
    agentWorkMs,
    effectiveWallMs,
    parallelismRatio,
    timeSavedMs,
    maxConcurrency,
  }
}
