/**
 * Streaming parser for Antigravity / Orca agy transcripts (`transcript.jsonl` ONLY).
 *
 * Verified Phase 0 G5 schema rules:
 * - Strictly ignore `transcript_full.jsonl`.
 * - `input_tokens` EXCLUDES `cache_read_tokens`.
 * - No native per-step duration -> bounded `step_delta` capped at 120s.
 * - Optional enrichment from `conversation_summaries.db` (tries `node:sqlite`,
 *   falls back to `sqlite3 -readonly -json`, otherwise degrades gracefully).
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  PARSER_SCHEMA_VERSION,
  type AgentSession,
  type AgyCarryState,
  type AgyOpenTurnCarry,
  type ParsedSessionFile,
  type RequestRecord,
  type SessionStatus,
  type TurnTimingRecord,
} from '../../../domain/model'
import { STEP_DELTA_CAP_MS } from '../../../domain/metrics'
import { deriveCompactionCountFromRequests } from '../../../domain/retro-signals'
import { LLM_STEP_CAP_MS, TOOL_STEP_CAP_MS, TURN_IDLE_SPLIT_MS, TURN_MAX_OPEN_GAP_MS } from '../../../domain/time-utils'
import {
  cleanFlowSummary,
  extractSkillFromToolCall,
  extractSkillNamesFromText,
  extractSkillTagsFromText,
  extractSwarmPostEvents,
  parseMcpInvocation,
  SessionInvocationAccumulator,
} from './invocations'
import {
  cloneErrorStreak,
  cloneSessionEvents,
  finalizeSessionEvents,
  recordCarryEvent,
  recordToolOutcomeForStreak,
  sanitizeEventToken,
} from './session-events'
import { parseTimestampMs, streamCompleteJsonlLines } from './jsonl-stream'
import {
  getSqliteMode as getAgySqliteMode,
  getSqliteVersionKey,
  probeSqliteMode as probeAgySqliteMode,
  querySqliteRows,
  type SqliteMode,
} from './sqlite-reader'
import { sanitizeSessionTitle } from './title-utils'

export { getAgySqliteMode, probeAgySqliteMode, type SqliteMode }

interface SummaryRow {
  conversation_id: string
  title?: string | null
  preview?: string | null
  workspace_uris?: string | null
  parent_conversation_id?: string | null
  status?: string | null
}

const dbSummaryCache = new Map<string, { versionKey: string; rows: Map<string, SummaryRow> }>()
const dbSummaryInFlight = new Map<string, Promise<Map<string, SummaryRow> | null>>()

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function parseWorkspaceUri(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  let candidates: string[]
  if (trimmed.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmed) as unknown
      if (!Array.isArray(arr)) return null
      candidates = arr.filter((x): x is string => typeof x === 'string')
    } catch {
      return null
    }
  } else if (trimmed.includes(',')) {
    candidates = trimmed.split(',').map((s) => s.trim()).filter(Boolean)
  } else {
    candidates = [trimmed]
  }
  const paths: string[] = []
  for (const item of candidates) {
    const u = item.trim()
    if (!u) continue
    let p: string | null = null
    if (u.startsWith('file://')) {
      try {
        p = decodeURIComponent(new URL(u).pathname)
      } catch {
        p = u.slice('file://'.length)
      }
    } else if (u.startsWith('/')) {
      p = u
    }
    if (p) paths.push(p)
  }
  if (paths.length === 0) return null
  return paths.find((p) => !/\/orca\/chat-scratch(?:\/|$)/i.test(p)) ?? paths[0]
}

export function getAgyDbPathForTranscript(filePath: string): string | null {
  const convId = extractConversationId(filePath)
  const brainIdx = filePath.indexOf(`/brain/${convId}/`)
  if (brainIdx < 0) return null
  return path.join(filePath.slice(0, brainIdx), 'conversation_summaries.db')
}

export async function getAgyDbVersionKey(filePath: string): Promise<string | null> {
  const dbPath = getAgyDbPathForTranscript(filePath)
  if (!dbPath) return null
  return getSqliteVersionKey(dbPath)
}

function unquoteAgyArg(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (typeof parsed === 'string') {
        const clean = parsed.trim()
        return clean || null
      }
    } catch {
      const clean = trimmed.slice(1, -1).trim()
      return clean || null
    }
  }
  return trimmed
}

function extractAgySubagentSystemAssignment(
  content: unknown
): { senderId: string; prompt: string; swarmRole: string | null } | null {
  if (typeof content !== 'string' || !content.includes('[Message]') || !content.includes('sender=')) {
    return null
  }
  const m = content.match(
    /\[Message\]\s+[^\n]*?\bsender=([0-9a-f-]{8,64})\b[^\n]*?\bcontent=([\s\S]*?)(?:\n<\/SYSTEM_MESSAGE>|$)/i
  )
  if (!m) return null
  const senderId = m[1].trim()
  let prompt = m[2].trim()
  if (!senderId || !prompt) return null
  let swarmRole: string | null = null
  const swarmM = prompt.match(
    /^You have just started\.\s*Your assignment\s*\(recorded on the board as #\d+\s+for\s+@([a-zA-Z0-9_-]+)\)\s*:\s*/i
  )
  if (swarmM) {
    swarmRole = swarmM[1].trim()
    prompt = prompt.slice(swarmM[0].length).trim()
    const dupMentionM = prompt.match(/^@[a-zA-Z0-9_-]+\s+/)
    if (dupMentionM) {
      prompt = prompt.slice(dupMentionM[0].length).trim()
    }
  }
  return { senderId, prompt, swarmRole }
}

async function loadSummariesForDb(dbPath: string): Promise<Map<string, SummaryRow> | null> {
  const versionKey = await getSqliteVersionKey(dbPath)
  if (!versionKey) return null
  const cached = dbSummaryCache.get(dbPath)
  if (cached && cached.versionKey === versionKey) return cached.rows

  const pending = dbSummaryInFlight.get(dbPath)
  if (pending) return pending

  const promise = (async () => {
    const mode = await probeAgySqliteMode()
    if (mode === 'none') return null

    const sqlWithTitle =
      'SELECT conversation_id, title, preview, workspace_uris, parent_conversation_id, status FROM conversation_summaries'
    const sqlWithStatus =
      'SELECT conversation_id, workspace_uris, parent_conversation_id, status FROM conversation_summaries'
    const sqlFallback =
      'SELECT conversation_id, workspace_uris, parent_conversation_id FROM conversation_summaries'
    let rawRows: unknown[] = []
    try {
      rawRows = await querySqliteRows(dbPath, mode, sqlWithTitle)
    } catch {
      try {
        rawRows = await querySqliteRows(dbPath, mode, sqlWithStatus)
      } catch {
        try {
          rawRows = await querySqliteRows(dbPath, mode, sqlFallback)
        } catch {
          return null
        }
      }
    }

    const map = new Map<string, SummaryRow>()
    for (const r of rawRows) {
      if (!r || typeof r !== 'object') continue
      const rec = r as SummaryRow
      if (typeof rec.conversation_id === 'string' && rec.conversation_id) {
        map.set(rec.conversation_id, rec)
      }
    }
    dbSummaryCache.set(dbPath, { versionKey, rows: map })
    return map
  })()

  dbSummaryInFlight.set(dbPath, promise)
  try {
    return await promise
  } finally {
    if (dbSummaryInFlight.get(dbPath) === promise) dbSummaryInFlight.delete(dbPath)
  }
}

async function measureBrainArtifactsBytes(brainConvDir: string): Promise<number> {
  let total = 0
  let ents: import('node:fs').Dirent[]
  try {
    ents = await fs.readdir(brainConvDir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const ent of ents) {
    if (ent.name === '.system_generated') continue
    if (!ent.isFile()) continue
    try {
      const st = await fs.stat(path.join(brainConvDir, ent.name))
      total += st.size
    } catch {
      // ignore disappearing files
    }
  }
  return total
}

function statusFromAgyDb(raw: string | null | undefined): SessionStatus | null {
  if (!raw) return null
  if (raw === 'CASCADE_RUN_STATUS_RUNNING') return 'active'
  if (raw === 'CASCADE_RUN_STATUS_IDLE') return 'completed'
  if (/error|fail/i.test(raw)) return 'error'
  return null
}

function statusFromAgyStep(raw: string | null | undefined): SessionStatus | null {
  if (!raw) return null
  if (/error|fail/i.test(raw)) return 'error'
  if (/running|pending|progress/i.test(raw)) return 'active'
  if (/done|complete/i.test(raw)) return 'completed'
  return null
}

function extractConversationId(filePath: string): string {
  const match = filePath.match(/brain\/([^/]+)\//)
  return match?.[1] ?? path.basename(path.dirname(filePath))
}

function extractAgySessionHash(filePath: string): string | null {
  const match = filePath.match(/agy-sessions\/([^/]+)\//)
  return match?.[1] ?? null
}

function extractToolSummary(toolCalls: unknown): string {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return 'agy:planner'
  const names: string[] = []
  let hasSubagent = false
  for (const tc of toolCalls) {
    if (!tc || typeof tc !== 'object') continue
    const name = typeof (tc as Record<string, unknown>).name === 'string' ? ((tc as Record<string, unknown>).name as string) : null
    if (!name) continue
    if (name === 'invoke_subagent') hasSubagent = true
    if (names.length < 3 && !names.includes(name)) names.push(name)
  }
  if (hasSubagent && !names.includes('invoke_subagent')) names.unshift('invoke_subagent')
  return names.length > 0 ? `agy:${names.join(',')}` : 'agy:planner'
}

const AGY_PARK_ONLY_TOOLS = new Set(['swarm_wait', 'schedule', 'notify_user'])

/**
 * Detects tool call batches that park the agent completely asleep until externally woken
 * (consuming zero compute while parked):
 * - `swarm_wait`: always ends the turn immediately (even when batched with `post_message`).
 * - `schedule` / `notify_user`: parks the turn when all calls in the batch are park/notify tools.
 */
function hasIdleParkToolCall(toolCalls: unknown): boolean {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return false
  let sawAny = false
  let allParkOnly = true
  for (const tc of toolCalls) {
    if (!tc || typeof tc !== 'object') continue
    const name = typeof (tc as Record<string, unknown>).name === 'string' ? ((tc as Record<string, unknown>).name as string) : ''
    if (!name) continue
    sawAny = true
    if (name === 'swarm_wait') return true
    if (!AGY_PARK_ONLY_TOOLS.has(name)) {
      allParkOnly = false
    }
  }
  return sawAny && allParkOnly
}

function isSwarmWaitGenericResult(content: unknown): boolean {
  return typeof content === 'string' && content.includes('Waiting for a message')
}

const MAX_HUMAN_GATE_INTERVALS_PER_TURN = 256
const MAX_PENDING_TOOL_QUEUE = 32

function hasPendingAsk(queue?: readonly { isAskQuestion: boolean }[]): boolean {
  return Boolean(queue && queue.some((slot) => slot.isAskQuestion))
}

function cloneAgyOpenTurn(ot: AgyOpenTurnCarry | null | undefined): AgyOpenTurnCarry | null {
  if (!ot) return null
  return {
    ...ot,
    models: [...ot.models],
    ...(ot.humanGateIntervals
      ? { humanGateIntervals: ot.humanGateIntervals.map((iv) => ({ startMs: iv.startMs, endMs: iv.endMs })) }
      : {}),
  }
}

function recordAgyHumanGateInterval(open: AgyOpenTurnCarry, startMs: number, endMs: number): void {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return
  if (!open.humanGateIntervals) open.humanGateIntervals = []
  const ivs = open.humanGateIntervals
  const last = ivs.length > 0 ? ivs[ivs.length - 1] : null
  if (last && last.endMs >= startMs && endMs >= last.startMs) {
    const addedStart = startMs < last.startMs ? last.startMs - startMs : 0
    const addedEnd = endMs > last.endMs ? endMs - last.endMs : 0
    const added = addedStart + addedEnd
    if (added > 0) {
      open.humanGateMs = (open.humanGateMs ?? 0) + added
      if (startMs < last.startMs) last.startMs = startMs
      if (endMs > last.endMs) last.endMs = endMs
    }
    return
  }
  open.humanGateMs = (open.humanGateMs ?? 0) + (endMs - startMs)
  if (ivs.length < MAX_HUMAN_GATE_INTERVALS_PER_TURN) {
    ivs.push({ startMs, endMs })
  }
}

function closePendingAgyHumanGates(carry: AgyCarryState, ts: number): void {
  if (!carry.openTurn) return
  let closedFromQueue = false
  if (carry.pendingToolQueue && carry.pendingToolQueue.length > 0) {
    for (const slot of carry.pendingToolQueue) {
      if (slot.isAskQuestion) {
        recordAgyHumanGateInterval(carry.openTurn, slot.startedAt, ts)
        closedFromQueue = true
      }
    }
  }
  if (!closedFromQueue && carry.openTurn.pendingPhase === 'human_gate') {
    recordAgyHumanGateInterval(carry.openTurn, carry.openTurn.phaseStartTs, ts)
  }
  if (carry.pendingToolQueue) carry.pendingToolQueue.length = 0
}

function finalizeAgyOpenTurn(open: AgyOpenTurnCarry): TurnTimingRecord | null {
  const span = Math.max(0, open.lastStepTs - open.startedAt)
  const humanGateMs = Math.max(0, Math.round(open.humanGateMs ?? 0))
  const turnTotalMs = Math.max(span, open.llmMs + open.toolMs + open.inTurnWaitMs + humanGateMs)
  if (turnTotalMs === 0 && open.models.length === 0) return null
  const inTurnWaitMs = Math.max(0, turnTotalMs - open.llmMs - open.toolMs - humanGateMs)
  const humanGateIntervals =
    humanGateMs > 0 && open.humanGateIntervals && open.humanGateIntervals.length > 0
      ? open.humanGateIntervals.map((iv) => ({ startMs: iv.startMs, endMs: iv.endMs }))
      : undefined
  return {
    startedAt: open.startedAt,
    endedAt: Math.max(open.lastStepTs, open.startedAt + turnTotalMs),
    llmMs: Math.round(open.llmMs),
    toolMs: Math.round(open.toolMs),
    inTurnWaitMs: Math.round(inTurnWaitMs),
    ...(humanGateMs > 0 ? { humanGateMs } : {}),
    ...(humanGateIntervals ? { humanGateIntervals } : {}),
    models: [...open.models],
  }
}

function attributeAgyPhaseDelta(open: AgyOpenTurnCarry, ts: number): void {
  if (open.pendingPhase === 'human_gate') {
    recordAgyHumanGateInterval(open, open.phaseStartTs, ts)
    return
  }
  const d = Math.max(0, ts - open.phaseStartTs)
  if (d <= 0) return
  if (open.pendingPhase === 'tool') {
    const toolPart = Math.min(d, TOOL_STEP_CAP_MS)
    open.toolMs += toolPart
    open.inTurnWaitMs += d - toolPart
  } else if (open.pendingPhase === 'wait') {
    open.inTurnWaitMs += d
  } else if (open.pendingPhase === 'llm') {
    const llmPart = Math.min(d, LLM_STEP_CAP_MS)
    open.llmMs += llmPart
    open.inTurnWaitMs += d - llmPart
  }
}

export function inferAgyContextWindow(
  models: readonly string[],
  peakContextUsed: number | null
): number | null {
  const lower = models.map((m) => m.toLowerCase())
  if (lower.some((m) => /^gemini-/.test(m))) return 1_000_000
  if (lower.some((m) => /^claude-/.test(m))) {
    return peakContextUsed !== null && peakContextUsed > 200_000 ? 1_000_000 : 200_000
  }
  return null
}

export async function parseAgyFile(
  filePath: string,
  stat: { mtimeMs: number; size: number },
  prev?: ParsedSessionFile
): Promise<ParsedSessionFile> {
  const canAppend = Boolean(prev && prev.provider === 'agy' && stat.size >= prev.byteOffset && prev.agyCarry)
  const startOffset = canAppend ? prev!.byteOffset : 0

  const convId = extractConversationId(filePath)
  const agyHash = extractAgySessionHash(filePath)
  const brainIdx = filePath.indexOf(`/brain/${convId}/`)
  const brainConvDir = brainIdx >= 0 ? filePath.slice(0, brainIdx + `/brain/${convId}`.length) : null
  const artifactsBytes = brainConvDir ? await measureBrainArtifactsBytes(brainConvDir) : 0

  const session: AgentSession = canAppend
    ? {
        ...prev!.session,
        models: [...prev!.session.models],
        ...(prev!.session.subagentRoles ? { subagentRoles: { ...prev!.session.subagentRoles } } : {}),
        transcriptBytes: stat.size,
        artifactsBytes,
      }
    : {
        provider: 'agy',
        sessionId: convId,
        parentSessionId: null,
        orcaSessionId: agyHash ? `sha256_32:${agyHash}` : null,
        cwd: null,
        branch: null,
        models: [],
        contextWindow: null,
        peakContextUsed: null,
        transcriptBytes: stat.size,
        artifactsBytes,
        startedAt: null,
        endedAt: null,
      }

  // Enrich cwd, parent_conversation_id, and status from conversation_summaries.db when present
  // (applies to both Orca agy-sessions/<hash>/brain and standalone ~/.gemini/antigravity/brain).
  let dbStatus: SessionStatus | null = null
  if (brainIdx >= 0) {
    const dbPath = path.join(filePath.slice(0, brainIdx), 'conversation_summaries.db')
    const summaries = await loadSummariesForDb(dbPath)
    const row = summaries?.get(convId)
    if (row) {
      const wsPath = parseWorkspaceUri(row.workspace_uris)
      if (wsPath) session.cwd = wsPath
      const parentId = typeof row.parent_conversation_id === 'string' ? row.parent_conversation_id.trim() : ''
      if (parentId && parentId !== convId) {
        session.parentSessionId = parentId
      }
      const dbTitle = sanitizeSessionTitle(row.title) ?? sanitizeSessionTitle(row.preview)
      if (dbTitle) session.title = dbTitle
      dbStatus = statusFromAgyDb(row.status)
    }
  }

  const requests: RequestRecord[] = canAppend ? [...prev!.requests] : []
  const hadEmittedOpenTurnSnapshot = canAppend
    ? prev!.agyCarry!.emittedOpenTurnSnapshot !== undefined
      ? prev!.agyCarry!.emittedOpenTurnSnapshot === true
      : Boolean(prev!.agyCarry!.openTurn && finalizeAgyOpenTurn(prev!.agyCarry!.openTurn) !== null)
    : false
  const completedTurns: TurnTimingRecord[] = canAppend
    ? [...(prev!.turns ?? [])].slice(
        0,
        hadEmittedOpenTurnSnapshot ? Math.max(0, (prev!.turns?.length ?? 0) - 1) : undefined
      )
    : []
  const carry: AgyCarryState = canAppend
    ? {
        ...prev!.agyCarry!,
        openTurn: cloneAgyOpenTurn(prev!.agyCarry!.openTurn),
        ...(prev!.agyCarry!.pendingSubagentRoles
          ? { pendingSubagentRoles: [...prev!.agyCarry!.pendingSubagentRoles] }
          : {}),
        ...(prev!.agyCarry!.activeErrorStreak !== undefined
          ? { activeErrorStreak: cloneErrorStreak(prev!.agyCarry!.activeErrorStreak) }
          : {}),
        ...(prev!.agyCarry!.events && prev!.agyCarry!.events.length > 0
          ? { events: cloneSessionEvents(prev!.agyCarry!.events) }
          : {}),
        ...(prev!.agyCarry!.pendingMcpQueue
          ? { pendingMcpQueue: prev!.agyCarry!.pendingMcpQueue.map((m) => (m ? { ...m } : null)) }
          : {}),
        ...(prev!.agyCarry!.pendingToolQueue
          ? { pendingToolQueue: prev!.agyCarry!.pendingToolQueue.map((slot) => ({ ...slot })) }
          : {}),
      }
    : { lastTimestampMs: null, seq: 0, lastStepStatus: null, openTurn: null }
  const invocations = new SessionInvocationAccumulator(canAppend ? prev : undefined)
  const modelSet = new Set(session.models)
  let parseErrors = canAppend ? prev!.parseErrors : 0

  const readRes = await streamCompleteJsonlLines(filePath, startOffset, (o) => {
    if (typeof o.status === 'string' && o.status) {
      carry.lastStepStatus = o.status
    }
    const stepHasExitErr = typeof o.exit_code === 'number' && o.exit_code !== 0
    const stepHasErrField = Boolean(o.error)
    const stepStatusStr = typeof o.status === 'string' ? o.status : ''
    const stepIsAbort = /abort|cancel/i.test(stepStatusStr)
    const stepIsErr = stepHasExitErr || stepHasErrField || /error|fail|abort/i.test(stepStatusStr)
    const ts = parseTimestampMs(o.created_at ?? o.timestamp)
    const evTs = ts ?? carry.lastTimestampMs ?? stat.mtimeMs
    if (stepIsErr) {
      carry.errorCount = (carry.errorCount ?? 0) + 1
    }
    if (stepIsAbort) {
      carry.abortedCount = (carry.abortedCount ?? 0) + 1
      recordCarryEvent(carry, { kind: 'abort', ts: evTs, detail: sanitizeEventToken(stepStatusStr, 32) ?? 'aborted' })
    } else if (o.type === 'PLANNER_RESPONSE' && stepIsErr) {
      recordCarryEvent(carry, { kind: 'error', ts: evTs, detail: sanitizeEventToken(stepStatusStr, 32) ?? 'error' })
    }
    if (o.type !== 'PLANNER_RESPONSE' || typeof o.exit_code === 'number') {
      if (stepIsErr) {
        carry.toolErrorCount = (carry.toolErrorCount ?? 0) + 1
        const streak = (carry.curToolErrorStreak ?? 0) + 1
        carry.curToolErrorStreak = streak
        if (streak > (carry.consecutiveToolErrorMax ?? 0)) {
          carry.consecutiveToolErrorMax = streak
        }
        recordToolOutcomeForStreak(carry, { isErr: true, ts: evTs, toolName: carry.lastToolName ?? 'tool' })
      } else if (o.type !== 'USER_INPUT' && o.type !== 'SYSTEM_MESSAGE') {
        carry.curToolErrorStreak = 0
        recordToolOutcomeForStreak(carry, { isErr: false, ts: evTs, toolName: carry.lastToolName ?? 'tool' })
      }
    }
    if (ts !== null) {
      if (session.startedAt === null || ts < session.startedAt) session.startedAt = ts
      if (session.endedAt === null || ts > session.endedAt) session.endedAt = ts
    }

    if (o.type !== 'PLANNER_RESPONSE') {
      if (o.type === 'USER_INPUT') {
        carry.hasUserInput = true
        carry.isParked = false
        if (carry.pendingToolQueue) carry.pendingToolQueue.length = 0
        const rawUserText =
          typeof o.content === 'string' ? o.content : typeof o.user_input === 'string' ? o.user_input : ''
        if (!session.title) {
          const fallback = sanitizeSessionTitle(rawUserText || null)
          if (fallback) session.title = fallback
        }
        if (rawUserText && (rawUserText.includes('<skill') || rawUserText.includes('<SKILL') || rawUserText.includes('SKILL.md'))) {
          for (const sk of extractSkillNamesFromText(rawUserText)) {
            invocations.recordSkill(sk, ts ?? carry.lastTimestampMs ?? stat.mtimeMs)
          }
        }
        if (ts !== null) {
          if (carry.openTurn) {
            const fin = finalizeAgyOpenTurn(carry.openTurn)
            if (fin) completedTurns.push(fin)
          }
          carry.openTurn = {
            startedAt: ts,
            lastStepTs: ts,
            phaseStartTs: ts,
            pendingPhase: 'llm',
            llmMs: 0,
            toolMs: 0,
            inTurnWaitMs: 0,
            models: [],
          }
        }
      } else if (o.type === 'SYSTEM_MESSAGE') {
        carry.isParked = false
        if (typeof o.content === 'string' && (o.content.includes('<skill') || o.content.includes('<SKILL'))) {
          for (const sk of extractSkillTagsFromText(o.content)) {
            invocations.recordSkill(sk, ts ?? carry.lastTimestampMs ?? stat.mtimeMs)
          }
        }
        if (!carry.hasUserInput) {
          const assigned = extractAgySubagentSystemAssignment(o.content)
          if (assigned) {
            if (!session.parentSessionId && assigned.senderId !== session.sessionId) {
              session.parentSessionId = assigned.senderId
            }
            if (assigned.swarmRole && !session.agentRole) {
              session.agentRole = assigned.swarmRole
            }
            if (!session.title && assigned.prompt) {
              const subTitle = sanitizeSessionTitle(assigned.prompt)
              if (subTitle) session.title = subTitle
            }
          }
        }
        if (ts !== null) {
          if (carry.openTurn && (carry.openTurn.pendingPhase === 'human_gate' || hasPendingAsk(carry.pendingToolQueue))) {
            closePendingAgyHumanGates(carry, ts)
            carry.openTurn.pendingPhase = 'llm'
            carry.openTurn.phaseStartTs = Math.max(carry.openTurn.phaseStartTs, ts)
            if (ts > carry.openTurn.lastStepTs) carry.openTurn.lastStepTs = ts
          } else if (
            carry.openTurn &&
            (carry.openTurn.parkAfterToolResult || ts - carry.openTurn.lastStepTs > TURN_MAX_OPEN_GAP_MS)
          ) {
            const fin = finalizeAgyOpenTurn(carry.openTurn)
            if (fin) completedTurns.push(fin)
            carry.openTurn = null
            if (carry.pendingToolQueue) carry.pendingToolQueue.length = 0
          }
          if (!carry.openTurn) {
            carry.openTurn = {
              startedAt: ts,
              lastStepTs: ts,
              phaseStartTs: ts,
              pendingPhase: 'llm',
              llmMs: 0,
              toolMs: 0,
              inTurnWaitMs: 0,
              models: [],
            }
          }
        }
      } else if (o.type === 'GENERIC') {
        if (
          typeof o.content === 'string' &&
          o.content.includes('Created the following subagent:') &&
          o.content.includes('"conversationId"') &&
          carry.pendingSubagentRoles &&
          carry.pendingSubagentRoles.length > 0
        ) {
          const cidM = o.content.match(/"conversationId"\s*:\s*"([0-9a-f-]{8,64})"/i)
          const nextRole = carry.pendingSubagentRoles.shift() ?? ''
          if (cidM && nextRole) {
            if (!session.subagentRoles) session.subagentRoles = {}
            session.subagentRoles[cidM[1]] = nextRole
          }
        }
        if (carry.pendingMcpQueue && carry.pendingMcpQueue.length > 0) {
          const pendingMcp = carry.pendingMcpQueue.shift()
          if (
            pendingMcp &&
            (stepIsErr || (typeof o.content === 'string' && /(?:^|\n)(?:Error|Encountered error|MCP error)/i.test(o.content)))
          ) {
            invocations.recordMcpError(pendingMcp.server, pendingMcp.tool, ts ?? carry.lastTimestampMs ?? stat.mtimeMs)
          }
        }
        const genericCallId =
          typeof o.call_id === 'string' && o.call_id
            ? o.call_id
            : typeof o.tool_call_id === 'string' && o.tool_call_id
              ? o.tool_call_id
              : undefined
        let matchedToolSlot: { isAskQuestion: boolean; startedAt: number; callId?: string } | null = null
        if (carry.pendingToolQueue && carry.pendingToolQueue.length > 0) {
          let matchIdx = -1
          if (genericCallId) {
            matchIdx = carry.pendingToolQueue.findIndex((slot) => slot.callId === genericCallId)
          }
          if (matchIdx >= 0) {
            matchedToolSlot = carry.pendingToolQueue.splice(matchIdx, 1)[0] ?? null
          } else {
            matchedToolSlot = carry.pendingToolQueue.shift() ?? null
          }
        }
        if (ts !== null && carry.openTurn) {
          const stillHasAsk = hasPendingAsk(carry.pendingToolQueue)
          const hasNormalTool = Boolean(carry.pendingToolQueue?.some((slot) => !slot.isAskQuestion))
          if (carry.openTurn.pendingPhase === 'human_gate' || matchedToolSlot?.isAskQuestion) {
            if (matchedToolSlot) {
              if (matchedToolSlot.isAskQuestion) {
                recordAgyHumanGateInterval(carry.openTurn, matchedToolSlot.startedAt, ts)
                if (!stillHasAsk) {
                  carry.openTurn.pendingPhase = hasNormalTool ? 'tool' : 'llm'
                  carry.openTurn.phaseStartTs = Math.max(carry.openTurn.phaseStartTs, ts)
                }
              } else if (!stillHasAsk) {
                recordAgyHumanGateInterval(carry.openTurn, carry.openTurn.phaseStartTs, ts)
                carry.openTurn.pendingPhase = hasNormalTool ? 'tool' : 'llm'
                carry.openTurn.phaseStartTs = Math.max(carry.openTurn.phaseStartTs, ts)
              }
            } else {
              recordAgyHumanGateInterval(carry.openTurn, carry.openTurn.phaseStartTs, ts)
              carry.openTurn.pendingPhase = 'llm'
              carry.openTurn.phaseStartTs = Math.max(carry.openTurn.phaseStartTs, ts)
            }
          } else if (carry.openTurn.pendingPhase === 'llm') {
            attributeAgyPhaseDelta(carry.openTurn, ts)
            carry.openTurn.pendingPhase = 'tool'
            carry.openTurn.phaseStartTs = Math.max(carry.openTurn.phaseStartTs, ts)
          }
          if (ts > carry.openTurn.lastStepTs) carry.openTurn.lastStepTs = ts
          if (
            carry.openTurn.pendingPhase !== 'human_gate' &&
            (carry.openTurn.parkAfterToolResult || isSwarmWaitGenericResult(o.content))
          ) {
            const fin = finalizeAgyOpenTurn(carry.openTurn)
            if (fin) completedTurns.push(fin)
            carry.openTurn = null
            if (carry.pendingToolQueue) carry.pendingToolQueue.length = 0
            if (!carry.isParked) {
              recordCarryEvent(carry, {
                kind: 'park',
                ts: evTs,
                toolName: sanitizeEventToken(carry.lastToolName, 48) ?? 'swarm_wait',
              })
            }
            carry.isParked = true
          }
        } else if (
          ts === null &&
          carry.openTurn &&
          carry.openTurn.pendingPhase === 'human_gate' &&
          !hasPendingAsk(carry.pendingToolQueue)
        ) {
          carry.openTurn.pendingPhase =
            carry.pendingToolQueue && carry.pendingToolQueue.length > 0 ? 'tool' : 'llm'
        }
      }
      if (ts !== null) carry.lastTimestampMs = ts
      return
    }

    const model = typeof o.model === 'string' && o.model ? o.model : null
    if (model) modelSet.add(model)

    const reqTs = ts ?? carry.lastTimestampMs ?? stat.mtimeMs
    const hasTools = Array.isArray(o.tool_calls) && o.tool_calls.length > 0
    const newToolSlots: Array<{ isAskQuestion: boolean; startedAt: number; callId?: string }> = []
    if (hasTools) {
      let sawInvokeSubagent = false
      let lastNonParkTool: string | null = null
      let lastAnyTool: string | null = null
      for (const tc of o.tool_calls as unknown[]) {
        if (!tc || typeof tc !== 'object') continue
        const rec = tc as Record<string, unknown>
        const tcName = typeof rec.name === 'string' ? rec.name : ''
        const args = rec.args && typeof rec.args === 'object' ? (rec.args as Record<string, unknown>) : null
        const callId =
          typeof rec.call_id === 'string' && rec.call_id
            ? rec.call_id
            : typeof rec.id === 'string' && rec.id
              ? rec.id
              : undefined
        newToolSlots.push({
          isAskQuestion: tcName === 'ask_question',
          startedAt: reqTs,
          ...(callId ? { callId } : {}),
        })
        if (tcName) {
          lastAnyTool = tcName
          if (tcName !== 'swarm_wait') lastNonParkTool = tcName
        }

        const mcp = parseMcpInvocation(tcName, args)
        if (!carry.pendingMcpQueue) carry.pendingMcpQueue = []
        if (mcp) {
          invocations.recordMcp(mcp.server, mcp.tool, reqTs)
          carry.pendingMcpQueue.push(mcp)
        } else {
          // Keep slot alignment with GENERIC tool-result steps when non-MCP & MCP calls share a turn.
          carry.pendingMcpQueue.push(null)
        }
        if (carry.pendingMcpQueue.length > 32) carry.pendingMcpQueue.shift()

        for (const sk of extractSkillFromToolCall(tcName, args)) {
          invocations.recordSkill(sk, reqTs)
        }

        if (tcName === 'post_message') {
          const textArg = args?.text
          if (typeof textArg === 'string' && textArg) {
            for (const ev of extractSwarmPostEvents(textArg, reqTs)) {
              invocations.recordFlow(ev)
            }
          }
        } else if (tcName === 'send_message') {
          const recipient = unquoteAgyArg(args?.Recipient ?? args?.recipient)
          const msg = unquoteAgyArg(args?.Message ?? args?.message)
          if (recipient) {
            invocations.recordFlow({
              ts: reqTs,
              targetSessionId: recipient,
              kind: 'message',
              summary: cleanFlowSummary(msg || 'Message', 80),
            })
          }
        } else if (tcName === 'invoke_subagent') {
          if (!sawInvokeSubagent) {
            carry.pendingSubagentRoles = []
            sawInvokeSubagent = true
          }
          const role = unquoteAgyArg(args?.Role) ?? unquoteAgyArg(args?.TypeName)
          carry.pendingSubagentRoles!.push(role ?? '')
          if (!session.agentRole) session.agentRole = 'coordinator'
          recordCarryEvent(carry, {
            kind: 'subagent_spawn',
            ts: reqTs,
            toolName: 'invoke_subagent',
            ...(sanitizeEventToken(role, 48) ? { detail: sanitizeEventToken(role, 48)! } : {}),
          })
        } else if (tcName === 'swarm') {
          const action = unquoteAgyArg(args?.action)
          if (action === 'add') {
            if (!session.agentRole) session.agentRole = 'coordinator'
            const wName = unquoteAgyArg(args?.name)
            const brief = unquoteAgyArg(args?.brief)
            if (wName) {
              recordCarryEvent(carry, {
                kind: 'subagent_spawn',
                ts: reqTs,
                toolName: 'swarm',
                detail: sanitizeEventToken(wName.toLowerCase(), 48) ?? 'worker',
              })
              invocations.recordFlow({
                ts: reqTs,
                targetName: wName.toLowerCase(),
                kind: 'spawn',
                summary: cleanFlowSummary(brief || `Spawn @${wName}`, 80),
              })
            }
          }
        }
      }
      if (lastNonParkTool || lastAnyTool) {
        carry.lastToolName = lastNonParkTool ?? lastAnyTool
      }
    }
    const outTok = num(o.output_tokens)

    const wasPendingHumanGate = Boolean(
      carry.openTurn && (carry.openTurn.pendingPhase === 'human_gate' || hasPendingAsk(carry.pendingToolQueue))
    )
    if (
      carry.openTurn &&
      !wasPendingHumanGate &&
      (carry.openTurn.parkAfterToolResult || reqTs - carry.openTurn.lastStepTs > TURN_MAX_OPEN_GAP_MS)
    ) {
      const fin = finalizeAgyOpenTurn(carry.openTurn)
      if (fin) completedTurns.push(fin)
      carry.openTurn = null
      if (carry.pendingToolQueue) carry.pendingToolQueue.length = 0
    }
    const wasFreshTurn = !carry.openTurn
    if (!carry.openTurn) {
      carry.openTurn = {
        startedAt: reqTs,
        lastStepTs: reqTs,
        phaseStartTs: reqTs,
        pendingPhase: null,
        llmMs: 0,
        toolMs: 0,
        inTurnWaitMs: 0,
        models: [],
      }
      if (carry.pendingToolQueue) carry.pendingToolQueue.length = 0
    } else if (wasPendingHumanGate) {
      closePendingAgyHumanGates(carry, reqTs)
      carry.openTurn.pendingPhase = null
    } else {
      attributeAgyPhaseDelta(carry.openTurn, reqTs)
      if (carry.pendingToolQueue) carry.pendingToolQueue.length = 0
    }
    if (model && !carry.openTurn.models.includes(model)) carry.openTurn.models.push(model)
    if (reqTs > carry.openTurn.lastStepTs) carry.openTurn.lastStepTs = reqTs

    const parksOnToolResult = hasTools && hasIdleParkToolCall(o.tool_calls)
    if (parksOnToolResult && !carry.isParked) {
      recordCarryEvent(carry, {
        kind: 'park',
        ts: reqTs,
        toolName: sanitizeEventToken(carry.lastToolName, 48) ?? 'swarm_wait',
      })
    }
    carry.isParked = parksOnToolResult
    if (hasTools) {
      if (newToolSlots.length > 0) {
        if (!carry.pendingToolQueue) carry.pendingToolQueue = []
        for (const slot of newToolSlots) {
          carry.pendingToolQueue.push(slot)
          if (carry.pendingToolQueue.length > MAX_PENDING_TOOL_QUEUE) {
            carry.pendingToolQueue.shift()
          }
        }
      }
      carry.openTurn.pendingPhase = hasPendingAsk(carry.pendingToolQueue) ? 'human_gate' : 'llm'
      carry.openTurn.phaseStartTs = Math.max(carry.openTurn.phaseStartTs, reqTs)
      carry.openTurn.parkAfterToolResult = parksOnToolResult
    } else {
      if (carry.openTurn.lastStepTs === carry.openTurn.startedAt && carry.openTurn.llmMs === 0 && carry.openTurn.toolMs === 0) {
        const est = Math.min(30_000, Math.max(1000, Math.round((outTok / 60) * 1000)))
        carry.openTurn.llmMs = est
        carry.openTurn.lastStepTs = carry.openTurn.startedAt + est
      }
      const fin = finalizeAgyOpenTurn(carry.openTurn)
      if (fin) completedTurns.push(fin)
      carry.openTurn = null
    }

    // Phase 0 G5: Agy `input_tokens` EXCLUDES `cache_read_tokens`.
    const inputTokens = num(o.input_tokens)
    const cacheReadTokens = num(o.cache_read_tokens)
    const outputTokens = outTok
    if (inputTokens === 0 && cacheReadTokens === 0 && outputTokens === 0) {
      if (ts !== null) carry.lastTimestampMs = ts
      return
    }

    const rawDelta =
      carry.lastTimestampMs !== null && reqTs >= carry.lastTimestampMs ? reqTs - carry.lastTimestampMs : null
    const durationMs =
      !wasPendingHumanGate && rawDelta !== null && rawDelta > 0 && !(wasFreshTurn && rawDelta > TURN_IDLE_SPLIT_MS)
        ? Math.min(rawDelta, STEP_DELTA_CAP_MS)
        : null
    carry.lastTimestampMs = reqTs

    const contextUsed = inputTokens + cacheReadTokens
    if (contextUsed > 0) {
      session.peakContextUsed = session.peakContextUsed === null ? contextUsed : Math.max(session.peakContextUsed, contextUsed)
    }

    const stepIdx = typeof o.step_index === 'number' ? o.step_index : ++carry.seq
    if (typeof o.step_index === 'number') carry.seq++

    requests.push({
      requestId: `agy:${session.sessionId}:${stepIdx}`,
      provider: 'agy',
      sessionId: session.sessionId,
      timestamp: reqTs,
      model,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      durationMs,
      durationKind: 'step_delta',
      contextUsed: contextUsed > 0 ? contextUsed : null,
      summary: extractToolSummary(o.tool_calls),
    })
  })

  parseErrors += readRes.parseErrors
  session.models = [...modelSet]
  const inferredWindow = inferAgyContextWindow(session.models, session.peakContextUsed)
  if (inferredWindow !== null) {
    if (session.contextWindow === null || (session.contextWindow === 200_000 && inferredWindow === 1_000_000)) {
      session.contextWindow = inferredWindow
    }
  }
  session.signals = {
    abortedCount: carry.abortedCount ?? 0,
    errorCount: carry.errorCount ?? 0,
    toolErrorCount: carry.toolErrorCount ?? 0,
    consecutiveToolErrorMax: carry.consecutiveToolErrorMax ?? 0,
    compactionCount: deriveCompactionCountFromRequests(requests),
  }
  const derivedStatus = dbStatus ?? statusFromAgyStep(carry.lastStepStatus)
  if (derivedStatus) session.lastStatus = derivedStatus
  session.lastToolName = carry.lastToolName ?? null
  session.isParked = Boolean(carry.isParked)
  session.hasOpenTurn = Boolean(carry.openTurn && !carry.openTurn.parkAfterToolResult)

  const outputTurns = [...completedTurns]
  let emittedOpenTurnSnapshot = false
  if (carry.openTurn) {
    const snap = finalizeAgyOpenTurn(carry.openTurn)
    if (snap) {
      outputTurns.push(snap)
      emittedOpenTurnSnapshot = true
    }
  }
  carry.emittedOpenTurnSnapshot = emittedOpenTurnSnapshot

  const sessionEvents = finalizeSessionEvents(carry.events, carry.activeErrorStreak, requests)

  return {
    schemaVersion: PARSER_SCHEMA_VERSION,
    filePath,
    provider: 'agy',
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    byteOffset: readRes.nextOffset,
    session,
    requests,
    turns: outputTurns,
    ...invocations.export(),
    ...(sessionEvents ? { sessionEvents } : {}),
    parseErrors,
    agyCarry: carry,
  }
}
