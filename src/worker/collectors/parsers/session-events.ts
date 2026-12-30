/**
 * Shared pure helpers for Parser Schema v7 bounded, sanitized micro-events.
 * Never persists raw user/assistant prose, tool stdout/stderr, or prompt bodies.
 */
import {
  MAX_SESSION_EVENTS_PER_SESSION,
  type ActiveErrorStreakCarry,
  type RequestRecord,
  type SessionEventKind,
  type SessionEventRecord,
} from '../../../domain/model'
import { detectInferredCompactionsFromRequests } from '../../../domain/retro-signals'

const INFERRED_COMPACTION_DEDUPE_WINDOW_MS = 120_000
const LOW_PRIORITY_KINDS = new Set<SessionEventKind>(['park', 'subagent_spawn'])

const EVENT_KIND_ORDER: Record<SessionEventKind, number> = {
  tool_error_streak: 0,
  compaction: 1,
  model_change: 2,
  abort: 3,
  error: 4,
  subagent_spawn: 5,
  park: 6,
}

export interface EventCarryHost {
  activeErrorStreak?: ActiveErrorStreakCarry | null
  events?: SessionEventRecord[]
}

export function sanitizeEventToken(raw: unknown, maxLen = 48): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return null
  return cleaned.length <= maxLen ? cleaned : cleaned.slice(0, maxLen)
}

function cleanEventRecord(ev: SessionEventRecord): SessionEventRecord {
  const out: SessionEventRecord = {
    kind: ev.kind,
    ts: Number.isFinite(ev.ts) ? Math.round(ev.ts) : 0,
  }
  if (typeof ev.endTs === 'number' && Number.isFinite(ev.endTs)) out.endTs = Math.round(ev.endTs)
  if (typeof ev.count === 'number' && Number.isFinite(ev.count)) out.count = Math.round(ev.count)
  const toolName = sanitizeEventToken(ev.toolName, 48)
  if (toolName) out.toolName = toolName
  const fromModel = sanitizeEventToken(ev.fromModel, 64)
  if (fromModel) out.fromModel = fromModel
  const toModel = sanitizeEventToken(ev.toModel, 64)
  if (toModel) out.toModel = toModel
  const detail = sanitizeEventToken(ev.detail, 64)
  if (detail) out.detail = detail
  if (typeof ev.inferred === 'boolean') out.inferred = ev.inferred
  return out
}

export function appendBoundedSessionEvent(
  list: SessionEventRecord[],
  ev: SessionEventRecord,
  cap = MAX_SESSION_EVENTS_PER_SESSION
): void {
  const clean = cleanEventRecord(ev)
  if (list.length < cap) {
    list.push(clean)
    return
  }
  const incomingIsLow = LOW_PRIORITY_KINDS.has(clean.kind)
  if (!incomingIsLow) {
    const lowIdx = list.findIndex((item) => LOW_PRIORITY_KINDS.has(item.kind))
    if (lowIdx >= 0) {
      list.splice(lowIdx, 1)
      list.push(clean)
      return
    }
  }
  list.shift()
  list.push(clean)
}

export function cloneSessionEvents(events?: readonly SessionEventRecord[]): SessionEventRecord[] | undefined {
  return events && events.length > 0 ? events.map((e) => ({ ...e })) : undefined
}

export function cloneErrorStreak(
  streak?: ActiveErrorStreakCarry | null
): ActiveErrorStreakCarry | null | undefined {
  if (streak === undefined) return undefined
  return streak ? { ...streak } : null
}

function flushStreakToEvents(carry: EventCarryHost, streak: ActiveErrorStreakCarry): void {
  if (streak.count < 2) return
  if (!carry.events) carry.events = []
  appendBoundedSessionEvent(carry.events, {
    kind: 'tool_error_streak',
    ts: streak.startTs,
    endTs: streak.endTs,
    count: streak.count,
    toolName: sanitizeEventToken(streak.toolName, 48) ?? 'tool',
  })
}

export function recordToolOutcomeForStreak(
  carry: EventCarryHost,
  outcome: { isErr: boolean; ts: number; toolName?: string | null }
): void {
  const ts = Number.isFinite(outcome.ts) ? Math.round(outcome.ts) : 0
  const toolName = sanitizeEventToken(outcome.toolName, 48) ?? 'tool'
  if (outcome.isErr) {
    const cur = carry.activeErrorStreak
    if (cur) {
      cur.count++
      if (ts > cur.endTs) cur.endTs = ts
      if (!cur.toolName || cur.toolName === 'tool') cur.toolName = toolName
    } else {
      carry.activeErrorStreak = {
        startTs: ts,
        endTs: ts,
        count: 1,
        toolName,
      }
    }
    return
  }
  if (carry.activeErrorStreak) {
    flushStreakToEvents(carry, carry.activeErrorStreak)
    carry.activeErrorStreak = null
  }
}

export function recordCarryEvent(carry: EventCarryHost, ev: SessionEventRecord): void {
  if (!carry.events) carry.events = []
  appendBoundedSessionEvent(carry.events, ev)
}

export function finalizeSessionEvents(
  carryEvents: readonly SessionEventRecord[] | undefined,
  activeErrorStreak: ActiveErrorStreakCarry | null | undefined,
  requests: readonly RequestRecord[],
  cap = MAX_SESSION_EVENTS_PER_SESSION
): SessionEventRecord[] | undefined {
  const merged: SessionEventRecord[] = []
  const explicitCompactionTs: number[] = []

  if (carryEvents) {
    for (const ev of carryEvents) {
      const clean = cleanEventRecord(ev)
      appendBoundedSessionEvent(merged, clean, cap)
      if (clean.kind === 'compaction' && clean.inferred !== true) {
        explicitCompactionTs.push(clean.ts)
      }
    }
  }

  if (activeErrorStreak && activeErrorStreak.count >= 2) {
    appendBoundedSessionEvent(
      merged,
      {
        kind: 'tool_error_streak',
        ts: activeErrorStreak.startTs,
        endTs: activeErrorStreak.endTs,
        count: activeErrorStreak.count,
        toolName: sanitizeEventToken(activeErrorStreak.toolName, 48) ?? 'tool',
      },
      cap
    )
  }

  for (const inf of detectInferredCompactionsFromRequests(requests)) {
    const nearExplicit = explicitCompactionTs.some(
      (expTs) => Math.abs(expTs - inf.ts) <= INFERRED_COMPACTION_DEDUPE_WINDOW_MS
    )
    if (nearExplicit) continue
    appendBoundedSessionEvent(
      merged,
      {
        kind: 'compaction',
        ts: inf.ts,
        inferred: true,
        detail: `${Math.round(inf.prevContext / 1000)}k->${Math.round(inf.nextContext / 1000)}k`,
      },
      cap
    )
  }

  if (merged.length === 0) return undefined
  merged.sort((a, b) => a.ts - b.ts || EVENT_KIND_ORDER[a.kind] - EVENT_KIND_ORDER[b.kind])
  return merged
}

export function mergeSessionEventLists(
  lists: ReadonlyArray<readonly SessionEventRecord[] | undefined>,
  cap = MAX_SESSION_EVENTS_PER_SESSION
): SessionEventRecord[] | undefined {
  const seen = new Set<string>()
  const merged: SessionEventRecord[] = []
  for (const list of lists) {
    if (!list) continue
    for (const ev of list) {
      const clean = cleanEventRecord(ev)
      const key = `${clean.kind}|${clean.ts}|${clean.endTs ?? ''}|${clean.count ?? ''}|${clean.toolName ?? ''}|${clean.fromModel ?? ''}|${clean.toModel ?? ''}|${clean.detail ?? ''}|${clean.inferred ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      appendBoundedSessionEvent(merged, clean, cap)
    }
  }
  if (merged.length === 0) return undefined
  merged.sort((a, b) => a.ts - b.ts || EVENT_KIND_ORDER[a.kind] - EVENT_KIND_ORDER[b.kind])
  return merged
}
