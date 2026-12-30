/**
 * Streaming parser for Codex sessions (`~/.codex/sessions/` JSONL rollouts).
 *
 * Verified Phase 0 G5 schema rules:
 * - `input_tokens` INCLUDES `cached_input_tokens` -> normalize uncached = input - cached.
 * - Use monotonic delta on `total_token_usage` (deduping repeated consecutive events,
 *   resetting baseline on negative drop) to guarantee zero double-count and zero drift.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  PARSER_SCHEMA_VERSION,
  type AgentSession,
  type CodexCarryState,
  type CodexOpenTurnCarry,
  type ParsedSessionFile,
  type RequestRecord,
  type TurnTimingRecord,
} from '../../../domain/model'
import { STEP_DELTA_CAP_MS } from '../../../domain/metrics'
import { deriveCompactionCountFromRequests } from '../../../domain/retro-signals'
import {
  LLM_STEP_CAP_MS,
  mergeIntervals,
  subtractIntervals,
  sumIntervalsMs,
  TOOL_STEP_CAP_MS,
  TURN_MAX_OPEN_GAP_MS,
} from '../../../domain/time-utils'
import {
  extractSkillFromToolCall,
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
import { getSqliteVersionKey, probeSqliteMode, querySqliteRows } from './sqlite-reader'
import { sanitizeSessionTitle } from './title-utils'

interface CodexThreadRow {
  id: string
  name?: string | null
  title?: string | null
  first_user_message?: string | null
  agent_nickname?: string | null
  agent_role?: string | null
}

const STATE_FILE_SCAN_TTL_MS = 5_000
const stateFileCache = new Map<string, { at: number; dbPath: string | null }>()
const stateRowsCache = new Map<string, { versionKey: string; rows: Map<string, CodexThreadRow> }>()
const stateRowsInFlight = new Map<string, Promise<Map<string, CodexThreadRow> | null>>()
const sessionIndexCache = new Map<string, { versionKey: string; rows: Map<string, string> }>()
const sessionIndexInFlight = new Map<string, Promise<Map<string, string> | null>>()

function findCodexRoot(filePath: string): string {
  const marker = `${path.sep}sessions${path.sep}`
  const idx = filePath.lastIndexOf(marker)
  return idx >= 0 ? filePath.slice(0, idx) : path.dirname(filePath)
}

async function resolveCodexStateDbPath(codexRoot: string): Promise<string | null> {
  const now = Date.now()
  const cached = stateFileCache.get(codexRoot)
  if (cached && now - cached.at < STATE_FILE_SCAN_TTL_MS) return cached.dbPath
  let dbPath: string | null = null
  try {
    const ents = await fs.readdir(codexRoot)
    let bestNum = -1
    let bestName: string | null = null
    for (const name of ents) {
      const m = /^state_(\d+)\.sqlite$/.exec(name)
      if (!m) continue
      const numVal = Number(m[1])
      if (numVal > bestNum) {
        bestNum = numVal
        bestName = name
      }
    }
    if (bestName) dbPath = path.join(codexRoot, bestName)
  } catch {
    dbPath = null
  }
  stateFileCache.set(codexRoot, { at: now, dbPath })
  return dbPath
}

async function loadCodexStateDb(codexRoot: string): Promise<Map<string, CodexThreadRow> | null> {
  const dbPath = await resolveCodexStateDbPath(codexRoot)
  if (!dbPath) return null
  const versionKey = await getSqliteVersionKey(dbPath)
  if (!versionKey) return null
  const cached = stateRowsCache.get(dbPath)
  if (cached && cached.versionKey === versionKey) return cached.rows

  const pending = stateRowsInFlight.get(dbPath)
  if (pending) return pending

  const promise = (async () => {
    const mode = await probeSqliteMode()
    if (mode === 'none') return null

    const sqlFull =
      'SELECT id, name, title, first_user_message, agent_nickname, agent_role FROM threads'
    const sqlFallback = 'SELECT id, title, first_user_message FROM threads'
    let rawRows: unknown[] = []
    try {
      rawRows = await querySqliteRows(dbPath, mode, sqlFull)
    } catch {
      try {
        rawRows = await querySqliteRows(dbPath, mode, sqlFallback)
      } catch {
        return null
      }
    }

    const map = new Map<string, CodexThreadRow>()
    for (const r of rawRows) {
      if (!r || typeof r !== 'object') continue
      const rec = r as CodexThreadRow
      if (typeof rec.id === 'string' && rec.id) {
        map.set(rec.id, rec)
      }
    }
    stateRowsCache.set(dbPath, { versionKey, rows: map })
    return map
  })()

  stateRowsInFlight.set(dbPath, promise)
  try {
    return await promise
  } finally {
    if (stateRowsInFlight.get(dbPath) === promise) stateRowsInFlight.delete(dbPath)
  }
}

async function loadCodexSessionIndex(codexRoot: string): Promise<Map<string, string> | null> {
  const idxPath = path.join(codexRoot, 'session_index.jsonl')
  let versionKey: string
  try {
    const st = await fs.stat(idxPath)
    versionKey = `${st.mtimeMs}:${st.size}`
  } catch {
    return null
  }
  const cached = sessionIndexCache.get(idxPath)
  if (cached && cached.versionKey === versionKey) return cached.rows

  const pending = sessionIndexInFlight.get(idxPath)
  if (pending) return pending

  const promise = (async () => {
    try {
      const content = await fs.readFile(idxPath, 'utf8')
      const map = new Map<string, string>()
      for (const line of content.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const obj = JSON.parse(trimmed) as { id?: unknown; thread_name?: unknown }
          if (typeof obj.id === 'string' && obj.id && typeof obj.thread_name === 'string' && obj.thread_name.trim()) {
            map.set(obj.id, obj.thread_name)
          }
        } catch {
          // ignore malformed index line
        }
      }
      sessionIndexCache.set(idxPath, { versionKey, rows: map })
      return map
    } catch {
      return null
    }
  })()

  sessionIndexInFlight.set(idxPath, promise)
  try {
    return await promise
  } finally {
    if (sessionIndexInFlight.get(idxPath) === promise) sessionIndexInFlight.delete(idxPath)
  }
}

const CODEX_ORCA_SESSION_HINT = Buffer.from('Your Orca session ID is:')
const CODEX_ORCA_SESSION_RE =
  /Your Orca session ID is:\s*(?:orca_session_id:)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i

function extractOrcaSessionIdFromText(text: string): string | null {
  if (!text) return null
  const m = CODEX_ORCA_SESSION_RE.exec(text)
  return m ? m[1].toLowerCase() : null
}

function extractCodexOrcaSessionFromContent(content: unknown): string | null {
  if (typeof content === 'string') return extractOrcaSessionIdFromText(content)
  if (!Array.isArray(content)) return null
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    const rec = part as { type?: unknown; text?: unknown }
    if ((rec.type === 'input_text' || rec.type === 'text') && typeof rec.text === 'string') {
      const sid = extractOrcaSessionIdFromText(rec.text)
      if (sid) return sid
    }
  }
  return null
}

function inspectCodexOrcaSession(lineBuf: Buffer, carry: CodexCarryState): void {
  if (carry.orcaSessionId || !lineBuf.includes(CODEX_ORCA_SESSION_HINT)) return
  try {
    const parsed = JSON.parse(lineBuf.toString('utf8')) as { type?: unknown; payload?: Record<string, unknown> }
    const p = parsed?.payload
    if (!p || typeof p !== 'object') return
    if (parsed.type === 'response_item' && p.type === 'message' && p.role === 'user') {
      const sid = extractCodexOrcaSessionFromContent(p.content)
      if (sid) carry.orcaSessionId = sid
    } else if (parsed.type === 'event_msg' && p.type === 'user_message' && typeof p.message === 'string') {
      const sid = extractOrcaSessionIdFromText(p.message)
      if (sid) carry.orcaSessionId = sid
    }
  } catch {
    // ignore malformed user message line
  }
}

function extractCodexUserTitle(content: unknown): string | null {
  if (typeof content === 'string') return sanitizeSessionTitle(content)
  if (!Array.isArray(content)) return null
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    const rec = part as { type?: unknown; text?: unknown }
    if ((rec.type === 'input_text' || rec.type === 'text') && typeof rec.text === 'string') {
      const title = sanitizeSessionTitle(rec.text)
      if (title) return title
    }
  }
  return null
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function fallbackSessionId(filePath: string): string {
  return path.basename(filePath, '.jsonl')
}

const BULKY_RESPONSE_ITEM = Buffer.from('"type":"response_item"')
const BULKY_WORLD_STATE = Buffer.from('"type":"world_state"')
const BULKY_TOKEN_RECORD = Buffer.from('"type":"token_usage_record"')
const BULKY_ITEM_COMPLETED = Buffer.from('"type":"item_completed"')
const KEEP_TOKEN_COUNT = Buffer.from('"token_count"')
const KEEP_SESSION_META = Buffer.from('"session_meta"')
const KEEP_TURN_CONTEXT = Buffer.from('"turn_context"')
const KEEP_TASK_STARTED = Buffer.from('"task_started"')
const KEEP_TASK_COMPLETE = Buffer.from('"task_complete"')
const KEEP_TASK_ABORTED = Buffer.from('"task_aborted"')
const KEEP_TURN_ABORTED = Buffer.from('"turn_aborted"')
const KEEP_CONTEXT_COMPACTED = Buffer.from('"context_compacted"')
const KEEP_THREAD_NAME_UPDATED = Buffer.from('"thread_name_updated"')
const KEEP_USER_MESSAGE = Buffer.from('"user_message"')
const KEEP_ROLE_USER = Buffer.from('"role":"user"')
const CUSTOM_TOOL_CALL_TAG = Buffer.from('"custom_tool_call"')
const CUSTOM_TOOL_OUTPUT_TAG = Buffer.from('"custom_tool_call_output"')
const FUNC_CALL_TAG = Buffer.from('"function_call"')
const FUNC_OUTPUT_TAG = Buffer.from('"function_call_output"')
const CODEX_TS_RE = /"timestamp":"([^"]+)"/
const CODEX_CALL_ID_RE = /"call_id"\s*:\s*"([^"]+)"/
const CODEX_ERR_EXIT_RE = /(?:exit[_\s]+code["']?\s*[:=]\s*|process exited with code\s+)[1-9]\d*/i
const CODEX_IS_ERROR_TAG = Buffer.from('"is_error":true')
const CODEX_IS_ERROR_SP_TAG = Buffer.from('"is_error": true')
const CODEX_IS_ERROR_ESC_TAG = Buffer.from('\\"is_error\\":true')
const CODEX_IS_ERROR_ESC_SP_TAG = Buffer.from('\\"is_error\\": true')
const CODEX_STATUS_ERR_TAG = Buffer.from('"status":"error"')
const CODEX_STATUS_FAIL_TAG = Buffer.from('"status":"failed"')
const CODEX_STATUS_ERR_ESC_TAG = Buffer.from('\\"status\\":\\"error\\"')
const CODEX_STATUS_FAIL_ESC_TAG = Buffer.from('\\"status\\":\\"failed\\"')
const CODEX_ORCH_HINT = Buffer.from('orchestration ')
const CODEX_CMD_EXEC_TAG = Buffer.from('"CommandExecution"')
const CODEX_RUN_PREFIX_HINT = Buffer.from('run_')
const ORCH_COORD_CMD_GLOBAL_RE = /\borchestration\s+(?:run-create|run-use|task-create|worker-start|dispatch)\b/g
const ORCH_RUN_FLAG_RE = /--(?:run|id)(?:\s+|=)['"]?(run_[a-z0-9]{6,})\b/gi
const ORCH_RUN_JSON_RE = /\\?"(?:runId|run_id|id)\\?"\s*:\s*\\?"(run_[a-z0-9]{6,})\\?"/gi
const ORCH_VALID_RUN_ID_RE = /^run_[a-z0-9]{6,}$/i
const MAX_PENDING_CODEX_CALLS = 64
const MAX_COORDINATED_RUNS = 32
const MAX_PENDING_COORD_CALLS = 32

function addCoordinatedRunId(carry: CodexCarryState, rawId: string): void {
  if (!rawId || rawId === 'run_unbound' || !ORCH_VALID_RUN_ID_RE.test(rawId)) return
  if (!carry.coordinatedRunIds) carry.coordinatedRunIds = []
  if (carry.coordinatedRunIds.includes(rawId)) return
  if (carry.coordinatedRunIds.length >= MAX_COORDINATED_RUNS) return
  carry.coordinatedRunIds.push(rawId)
}

function hasValidCoordOrchestrationCmd(text: string): boolean {
  if (!text) return false
  ORCH_COORD_CMD_GLOBAL_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = ORCH_COORD_CMD_GLOBAL_RE.exec(text)) !== null) {
    const start = m.index
    const prefix = text.slice(Math.max(0, start - 20), start)
    if (/\bskills\s+get\s+$/.test(prefix)) continue
    const endIdx = text.slice(start).search(/[\n;|&]/)
    const seg = endIdx >= 0 ? text.slice(start, start + endIdx) : text.slice(start)
    if (/(?:^|\s)--help\b/.test(seg)) continue
    return true
  }
  return false
}

function extractCoordCommandRunIds(text: string, carry: CodexCarryState): boolean {
  if (!hasValidCoordOrchestrationCmd(text)) return false
  ORCH_RUN_FLAG_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = ORCH_RUN_FLAG_RE.exec(text)) !== null) {
    addCoordinatedRunId(carry, m[1])
  }
  return true
}

function extractCoordOutputRunIds(text: string, carry: CodexCarryState): void {
  if (!text || !text.includes('run_')) return
  ORCH_RUN_JSON_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = ORCH_RUN_JSON_RE.exec(text)) !== null) {
    addCoordinatedRunId(carry, m[1])
  }
}

function inspectCodexCoordCall(lineBuf: Buffer, carry: CodexCarryState): void {
  if (!lineBuf.includes(CODEX_ORCH_HINT)) return
  let callId: string | null = null
  let cmdText = ''
  try {
    const parsed = JSON.parse(lineBuf.toString('utf8')) as { payload?: Record<string, unknown> }
    const p = parsed?.payload
    if (p && typeof p === 'object') {
      callId = typeof p.call_id === 'string' && p.call_id ? p.call_id : null
      if (typeof p.input === 'string') cmdText = p.input
      else if (typeof p.arguments === 'string') cmdText = p.arguments
    }
  } catch {
    const raw = lineBuf.toString('utf8')
    const cm = CODEX_CALL_ID_RE.exec(raw)
    callId = cm?.[1] ?? null
    cmdText = raw
  }
  if (!extractCoordCommandRunIds(cmdText, carry)) return
  if (callId) {
    if (!carry.pendingCoordCallIds) carry.pendingCoordCallIds = []
    if (!carry.pendingCoordCallIds.includes(callId)) {
      if (carry.pendingCoordCallIds.length >= MAX_PENDING_COORD_CALLS) {
        carry.pendingCoordCallIds.shift()
      }
      carry.pendingCoordCallIds.push(callId)
    }
  }
}

function inspectCodexCoordOutput(lineBuf: Buffer, carry: CodexCarryState): void {
  const pending = carry.pendingCoordCallIds
  if (!pending || pending.length === 0) return
  if (!lineBuf.includes(CODEX_RUN_PREFIX_HINT)) {
    // Still clear matched call_id so non-run outputs do not linger in pendingCoordCallIds
    const head = lineBuf.subarray(0, Math.min(lineBuf.length, 640)).toString('utf8')
    const tail = lineBuf.length > 640 ? lineBuf.subarray(Math.max(0, lineBuf.length - 640)).toString('utf8') : ''
    const cm = CODEX_CALL_ID_RE.exec(head) ?? (tail ? CODEX_CALL_ID_RE.exec(tail) : null)
    if (cm) {
      const idx = pending.indexOf(cm[1])
      if (idx >= 0) pending.splice(idx, 1)
    }
    return
  }
  const head = lineBuf.subarray(0, Math.min(lineBuf.length, 640)).toString('utf8')
  const tail = lineBuf.length > 640 ? lineBuf.subarray(Math.max(0, lineBuf.length - 640)).toString('utf8') : ''
  let callId = (CODEX_CALL_ID_RE.exec(head) ?? (tail ? CODEX_CALL_ID_RE.exec(tail) : null))?.[1] ?? null
  let outText: string | null = null
  if (!callId) {
    try {
      const parsed = JSON.parse(lineBuf.toString('utf8')) as { payload?: Record<string, unknown> }
      const p = parsed?.payload
      if (p && typeof p === 'object') {
        callId = typeof p.call_id === 'string' && p.call_id ? p.call_id : null
        if (typeof p.output === 'string') outText = p.output
        else if (p.output !== undefined) outText = JSON.stringify(p.output)
      }
    } catch {
      return
    }
  }
  if (!callId) return
  const idx = pending.indexOf(callId)
  if (idx < 0) return
  pending.splice(idx, 1)
  if (outText === null) {
    try {
      const parsed = JSON.parse(lineBuf.toString('utf8')) as { payload?: Record<string, unknown> }
      const o = parsed?.payload?.output
      outText = typeof o === 'string' ? o : o !== undefined ? JSON.stringify(o) : ''
    } catch {
      outText = lineBuf.toString('utf8')
    }
  }
  extractCoordOutputRunIds(outText, carry)
}

function inspectCodexCommandExecution(lineBuf: Buffer, carry: CodexCarryState): void {
  if (!lineBuf.includes(CODEX_CMD_EXEC_TAG) || !lineBuf.includes(CODEX_ORCH_HINT)) return
  try {
    const parsed = JSON.parse(lineBuf.toString('utf8')) as { payload?: { item?: Record<string, unknown> } }
    const item = parsed?.payload?.item
    if (!item || item.type !== 'CommandExecution') return
    const cmdText = Array.isArray(item.command)
      ? item.command.filter((x): x is string => typeof x === 'string').join(' ')
      : typeof item.command === 'string'
        ? item.command
        : ''
    if (!extractCoordCommandRunIds(cmdText, carry)) return
    const outText =
      typeof item.aggregated_output === 'string'
        ? item.aggregated_output
        : item.aggregated_output !== undefined
          ? JSON.stringify(item.aggregated_output)
          : ''
    extractCoordOutputRunIds(outText, carry)
  } catch {
    // ignore malformed CommandExecution line
  }
}

function cloneCodexOpenTurn(ot: CodexOpenTurnCarry | null | undefined): CodexOpenTurnCarry | null {
  if (!ot) return null
  return {
    startedAt: ot.startedAt,
    lastEventTs: ot.lastEventTs,
    lastPhaseTs: ot.lastPhaseTs,
    llmIntervals: ot.llmIntervals.map((iv) => ({ ...iv })),
    toolIntervals: ot.toolIntervals.map((iv) => ({ ...iv })),
    pendingCalls: { ...ot.pendingCalls },
    models: [...ot.models],
  }
}

function addModelUnique(models: string[], model: string | null | undefined): void {
  if (model && !models.includes(model)) models.push(model)
}

function finalizeCodexOpenTurn(open: CodexOpenTurnCarry): TurnTimingRecord | null {
  const mergedTools = mergeIntervals(open.toolIntervals)
  const cleanLlm = subtractIntervals(open.llmIntervals, mergedTools)
  const llmMs = Math.round(sumIntervalsMs(cleanLlm))
  const toolMs = Math.round(sumIntervalsMs(mergedTools))
  const span = Math.max(0, open.lastEventTs - open.startedAt)
  const turnTotalMs = Math.max(span, llmMs + toolMs)
  if (turnTotalMs === 0 && open.models.length === 0) return null
  const inTurnWaitMs = Math.max(0, turnTotalMs - llmMs - toolMs)
  return {
    startedAt: open.startedAt,
    endedAt: Math.max(open.lastEventTs, open.startedAt + turnTotalMs),
    llmMs,
    toolMs,
    inTurnWaitMs,
    models: [...open.models],
  }
}

function inspectCodexToolTiming(
  lineBuf: Buffer,
  isOutput: boolean,
  carry: CodexCarryState,
  completedTurns: TurnTimingRecord[]
): void {
  const head = lineBuf.subarray(0, Math.min(lineBuf.length, 420)).toString('utf8')
  const tsMatch = CODEX_TS_RE.exec(head)
  const callMatch = CODEX_CALL_ID_RE.exec(head)
  if (!tsMatch || !callMatch) return
  const ts = parseTimestampMs(tsMatch[1])
  if (ts === null) return
  const callId = callMatch[1]

  if (carry.openTurn && ts - carry.openTurn.lastEventTs > TURN_MAX_OPEN_GAP_MS) {
    const fin = finalizeCodexOpenTurn(carry.openTurn)
    if (fin) completedTurns.push(fin)
    carry.openTurn = null
  }
  if (!carry.openTurn) {
    carry.openTurn = {
      startedAt: ts,
      lastEventTs: ts,
      lastPhaseTs: ts,
      llmIntervals: [],
      toolIntervals: [],
      pendingCalls: {},
      models: carry.currentModel ? [carry.currentModel] : [],
    }
  }
  const ot = carry.openTurn
  if (ts > ot.lastEventTs) ot.lastEventTs = ts

  if (!isOutput) {
    if (ts > ot.lastPhaseTs) {
      ot.llmIntervals.push({ startMs: ot.lastPhaseTs, endMs: Math.min(ts, ot.lastPhaseTs + LLM_STEP_CAP_MS) })
      ot.lastPhaseTs = ts
    }
    const keys = Object.keys(ot.pendingCalls)
    if (keys.length >= MAX_PENDING_CODEX_CALLS) {
      delete ot.pendingCalls[keys[0]]
    }
    ot.pendingCalls[callId] = ts
  } else {
    const startTs = ot.pendingCalls[callId]
    if (startTs !== undefined) {
      delete ot.pendingCalls[callId]
      if (ts >= startTs) {
        ot.toolIntervals.push({ startMs: startTs, endMs: Math.min(ts, startTs + TOOL_STEP_CAP_MS) })
      }
    }
    if (ts > ot.lastPhaseTs) ot.lastPhaseTs = ts
  }
}

const CODEX_TOOL_NAME_RE = /"name"\s*:\s*"([^"]{1,96})"/
const CODEX_SKILL_HINT = Buffer.from('SKILL.md')
const CODEX_SKILL_TAG_HINT = Buffer.from('<skill')
const CODEX_SKILL_TAG_HINT_UPPER = Buffer.from('<SKILL')

function inspectCodexToolError(
  lineBuf: Buffer,
  carry: CodexCarryState,
  invocations: SessionInvocationAccumulator,
  fallbackTs: number
): void {
  const isErr =
    lineBuf.includes(CODEX_IS_ERROR_TAG) ||
    lineBuf.includes(CODEX_IS_ERROR_SP_TAG) ||
    lineBuf.includes(CODEX_IS_ERROR_ESC_TAG) ||
    lineBuf.includes(CODEX_IS_ERROR_ESC_SP_TAG) ||
    lineBuf.includes(CODEX_STATUS_ERR_TAG) ||
    lineBuf.includes(CODEX_STATUS_FAIL_TAG) ||
    lineBuf.includes(CODEX_STATUS_ERR_ESC_TAG) ||
    lineBuf.includes(CODEX_STATUS_FAIL_ESC_TAG) ||
    CODEX_ERR_EXIT_RE.test(lineBuf.subarray(0, Math.min(lineBuf.length, 640)).toString('utf8')) ||
    (lineBuf.length > 640 &&
      CODEX_ERR_EXIT_RE.test(lineBuf.subarray(Math.max(0, lineBuf.length - 480)).toString('utf8')))

  const head = lineBuf.subarray(0, Math.min(lineBuf.length, 640)).toString('utf8')
  const tail = lineBuf.length > 640 ? lineBuf.subarray(Math.max(0, lineBuf.length - 640)).toString('utf8') : ''
  const callMatch = CODEX_CALL_ID_RE.exec(head) ?? (tail ? CODEX_CALL_ID_RE.exec(tail) : null)
  const tsMatch = CODEX_TS_RE.exec(head) ?? (tail ? CODEX_TS_RE.exec(tail) : null)
  const ts = tsMatch ? (parseTimestampMs(tsMatch[1]) ?? carry.lastTimestampMs ?? fallbackTs) : (carry.lastTimestampMs ?? fallbackTs)
  if (callMatch && carry.pendingMcpByCallId?.[callMatch[1]]) {
    const pending = carry.pendingMcpByCallId[callMatch[1]]
    delete carry.pendingMcpByCallId[callMatch[1]]
    const mcpIsErr = isErr || /"output"\s*:\s*"(?:Error:|MCP error|Failed to|Tool call failed)/i.test(head)
    if (mcpIsErr) {
      invocations.recordMcpError(pending.server, pending.tool, ts)
    }
  }
  let streakToolName = carry.lastToolName ?? 'tool'
  if (callMatch && carry.pendingToolByCallId?.[callMatch[1]]) {
    streakToolName = carry.pendingToolByCallId[callMatch[1]]
    delete carry.pendingToolByCallId[callMatch[1]]
  }
  recordToolOutcomeForStreak(carry, { isErr, ts, toolName: streakToolName })

  if (isErr) {
    carry.toolErrorCount = (carry.toolErrorCount ?? 0) + 1
    const streak = (carry.curToolErrorStreak ?? 0) + 1
    carry.curToolErrorStreak = streak
    if (streak > (carry.consecutiveToolErrorMax ?? 0)) {
      carry.consecutiveToolErrorMax = streak
    }
  } else {
    carry.curToolErrorStreak = 0
  }
}

function inspectCodexToolInvocation(
  lineBuf: Buffer,
  carry: CodexCarryState,
  invocations: SessionInvocationAccumulator,
  fallbackTs: number
): void {
  const head = lineBuf.subarray(0, Math.min(lineBuf.length, 640)).toString('utf8')
  const tail = lineBuf.length > 640 ? lineBuf.subarray(Math.max(0, lineBuf.length - 640)).toString('utf8') : ''
  const nameMatch = CODEX_TOOL_NAME_RE.exec(head) ?? (tail ? CODEX_TOOL_NAME_RE.exec(tail) : null)
  const toolName = nameMatch?.[1] ?? ''
  if (!toolName) return
  carry.lastToolName = toolName

  const tsMatch = CODEX_TS_RE.exec(head) ?? (tail ? CODEX_TS_RE.exec(tail) : null)
  const ts = tsMatch ? (parseTimestampMs(tsMatch[1]) ?? carry.lastTimestampMs ?? fallbackTs) : (carry.lastTimestampMs ?? fallbackTs)
  const callMatch = CODEX_CALL_ID_RE.exec(head) ?? (tail ? CODEX_CALL_ID_RE.exec(tail) : null)
  const cleanTool = sanitizeEventToken(toolName, 48) ?? 'tool'
  if (callMatch) {
    if (!carry.pendingToolByCallId) carry.pendingToolByCallId = {}
    const tKeys = Object.keys(carry.pendingToolByCallId)
    if (tKeys.length >= MAX_PENDING_CODEX_CALLS) delete carry.pendingToolByCallId[tKeys[0]]
    carry.pendingToolByCallId[callMatch[1]] = cleanTool
  }
  if (/^(?:spawn_agent|invoke_subagent|subagent)$/i.test(cleanTool)) {
    recordCarryEvent(carry, { kind: 'subagent_spawn', ts, toolName: cleanTool })
  }
  const mcp = parseMcpInvocation(toolName)
  if (mcp) {
    invocations.recordMcp(mcp.server, mcp.tool, ts)
    if (callMatch) {
      if (!carry.pendingMcpByCallId) carry.pendingMcpByCallId = {}
      const keys = Object.keys(carry.pendingMcpByCallId)
      if (keys.length >= MAX_PENDING_CODEX_CALLS) delete carry.pendingMcpByCallId[keys[0]]
      carry.pendingMcpByCallId[callMatch[1]] = mcp
    }
  }

  const skillIdx = lineBuf.indexOf(CODEX_SKILL_HINT)
  const tagIdx = lineBuf.indexOf(CODEX_SKILL_TAG_HINT)
  const tagUpperIdx = lineBuf.indexOf(CODEX_SKILL_TAG_HINT_UPPER)
  if (
    skillIdx >= 0 ||
    tagIdx >= 0 ||
    tagUpperIdx >= 0 ||
    toolName.toLowerCase().includes('skill')
  ) {
    const sampleStart =
      lineBuf.length > 8192
        ? Math.max(0, Math.min(...[skillIdx, tagIdx, tagUpperIdx].filter((i) => i >= 0)) - 256)
        : 0
    const sampleEnd = Math.min(lineBuf.length, sampleStart + 8192)
    const sample = lineBuf.subarray(sampleStart, sampleEnd).toString('utf8')
    const skillInput =
      toolName.toLowerCase().includes('skill') && sampleStart > 0
        ? lineBuf.subarray(0, Math.min(lineBuf.length, 4096)).toString('utf8') + '\n' + sample
        : sample
    for (const sk of extractSkillFromToolCall(toolName, skillInput)) {
      invocations.recordSkill(sk, ts)
    }
  }
}

function shouldSkipCodexLine(
  lineBuf: Buffer,
  needUserFallback: boolean,
  carry: CodexCarryState,
  completedTurns: TurnTimingRecord[],
  invocations: SessionInvocationAccumulator,
  fallbackTs: number
): boolean {
  let start = 0
  let end = lineBuf.length - 1
  while (start <= end && lineBuf[start] <= 0x20) start++
  while (end >= start && lineBuf[end] <= 0x20) end--
  if (end <= start || lineBuf[start] !== 0x7b || lineBuf[end] !== 0x7d) return false
  const isResponseItem = lineBuf.includes(BULKY_RESPONSE_ITEM)
  if (isResponseItem) {
    const isToolOutput = lineBuf.includes(CUSTOM_TOOL_OUTPUT_TAG) || lineBuf.includes(FUNC_OUTPUT_TAG)
    const isToolCall = !isToolOutput && (lineBuf.includes(CUSTOM_TOOL_CALL_TAG) || lineBuf.includes(FUNC_CALL_TAG))
    if (isToolCall || isToolOutput) {
      inspectCodexToolTiming(lineBuf, isToolOutput, carry, completedTurns)
    }
    if (isToolCall) {
      inspectCodexToolInvocation(lineBuf, carry, invocations, fallbackTs)
      inspectCodexCoordCall(lineBuf, carry)
    }
    if (isToolOutput) {
      inspectCodexToolError(lineBuf, carry, invocations, fallbackTs)
      inspectCodexCoordOutput(lineBuf, carry)
    }
  } else if (lineBuf.includes(BULKY_ITEM_COMPLETED)) {
    inspectCodexCommandExecution(lineBuf, carry)
  }
  if (!carry.orcaSessionId && lineBuf.includes(CODEX_ORCA_SESSION_HINT)) {
    if ((isResponseItem && lineBuf.includes(KEEP_ROLE_USER)) || lineBuf.includes(KEEP_USER_MESSAGE)) {
      inspectCodexOrcaSession(lineBuf, carry)
    }
  }
  if (needUserFallback && isResponseItem && lineBuf.includes(KEEP_ROLE_USER)) {
    return false
  }
  const isBulky =
    isResponseItem ||
    lineBuf.includes(BULKY_WORLD_STATE) ||
    lineBuf.includes(BULKY_TOKEN_RECORD) ||
    lineBuf.includes(BULKY_ITEM_COMPLETED)
  if (!isBulky) return false
  if (
    lineBuf.includes(KEEP_TOKEN_COUNT) ||
    lineBuf.includes(KEEP_SESSION_META) ||
    lineBuf.includes(KEEP_TURN_CONTEXT) ||
    lineBuf.includes(KEEP_TASK_STARTED) ||
    lineBuf.includes(KEEP_TASK_COMPLETE) ||
    lineBuf.includes(KEEP_TASK_ABORTED) ||
    lineBuf.includes(KEEP_TURN_ABORTED) ||
    lineBuf.includes(KEEP_CONTEXT_COMPACTED) ||
    lineBuf.includes(KEEP_THREAD_NAME_UPDATED) ||
    lineBuf.includes(KEEP_USER_MESSAGE)
  ) {
    return false
  }
  return true
}

export async function parseCodexFile(
  filePath: string,
  stat: { mtimeMs: number; size: number },
  prev?: ParsedSessionFile
): Promise<ParsedSessionFile> {
  const canAppend = Boolean(prev && prev.provider === 'codex' && stat.size >= prev.byteOffset && prev.codexCarry)
  const startOffset = canAppend ? prev!.byteOffset : 0

  const session: AgentSession = canAppend
    ? { ...prev!.session, models: [...prev!.session.models], transcriptBytes: stat.size }
    : {
        provider: 'codex',
        sessionId: fallbackSessionId(filePath),
        parentSessionId: null,
        cwd: null,
        branch: null,
        models: [],
        contextWindow: null,
        peakContextUsed: null,
        transcriptBytes: stat.size,
        artifactsBytes: 0,
        startedAt: null,
        endedAt: null,
      }

  const requests: RequestRecord[] = canAppend ? [...prev!.requests] : []
  const completedTurns: TurnTimingRecord[] = canAppend
    ? [...(prev!.turns ?? [])].slice(
        0,
        prev!.codexCarry?.openTurn ? Math.max(0, (prev!.turns?.length ?? 0) - 1) : undefined
      )
    : []
  const carry: CodexCarryState = canAppend
    ? {
        ...prev!.codexCarry!,
        prevTotal: prev!.codexCarry!.prevTotal ? { ...prev!.codexCarry!.prevTotal } : null,
        openTurn: cloneCodexOpenTurn(prev!.codexCarry!.openTurn),
        ...(prev!.codexCarry!.pendingMcpByCallId
          ? { pendingMcpByCallId: { ...prev!.codexCarry!.pendingMcpByCallId } }
          : {}),
        ...(prev!.codexCarry!.pendingToolByCallId
          ? { pendingToolByCallId: { ...prev!.codexCarry!.pendingToolByCallId } }
          : {}),
        ...(prev!.codexCarry!.activeErrorStreak !== undefined
          ? { activeErrorStreak: cloneErrorStreak(prev!.codexCarry!.activeErrorStreak) }
          : {}),
        ...(prev!.codexCarry!.events && prev!.codexCarry!.events.length > 0
          ? { events: cloneSessionEvents(prev!.codexCarry!.events) }
          : {}),
        ...(prev!.codexCarry!.coordinatedRunIds
          ? { coordinatedRunIds: [...prev!.codexCarry!.coordinatedRunIds] }
          : {}),
        ...(prev!.codexCarry!.pendingCoordCallIds
          ? { pendingCoordCallIds: [...prev!.codexCarry!.pendingCoordCallIds] }
          : {}),
      }
    : {
        currentModel: null,
        currentCwd: null,
        prevTotal: null,
        lastTimestampMs: null,
        seq: 0,
        openTasks: 0,
        lastTaskOutcome: null,
        openTurn: null,
      }
  const invocations = new SessionInvocationAccumulator(canAppend ? prev : undefined)

  const modelSet = new Set(session.models)
  let parseErrors = canAppend ? prev!.parseErrors : 0
  let metaLocked = canAppend && session.sessionId !== fallbackSessionId(filePath)

  const readRes = await streamCompleteJsonlLines(filePath, startOffset, (o) => {
    const lineTs = parseTimestampMs(o.timestamp)
    const type = typeof o.type === 'string' ? o.type : ''
    const payload = asObj(o.payload)
    if (!payload) return

    if (type === 'session_meta') {
      // Keep the first session_meta as the primary file identity when forked meta appears later.
      if (!metaLocked) {
        const sid = typeof payload.id === 'string' ? payload.id : typeof payload.session_id === 'string' ? payload.session_id : null
        if (sid) session.sessionId = sid
        if (typeof payload.cwd === 'string') {
          session.cwd = payload.cwd
          carry.currentCwd = payload.cwd
        }
        const source = asObj(payload.source)
        const subagent = asObj(source?.subagent)
        const threadSpawn = asObj(subagent?.thread_spawn)
        const rawParent =
          (typeof payload.parent_thread_id === 'string' && payload.parent_thread_id.trim()) ||
          (typeof threadSpawn?.parent_thread_id === 'string' && threadSpawn.parent_thread_id.trim()) ||
          (typeof payload.forked_from_id === 'string' && payload.forked_from_id.trim()) ||
          null
        if (rawParent && rawParent !== session.sessionId) {
          session.parentSessionId = rawParent
        }
        const git = asObj(payload.git)
        if (git && typeof git.branch === 'string') session.branch = git.branch
        if (typeof payload.context_window === 'number' && payload.context_window > 0) {
          session.contextWindow = payload.context_window
        }
        const metaTitle =
          sanitizeSessionTitle(typeof payload.title === 'string' ? payload.title : null) ??
          sanitizeSessionTitle(typeof payload.name === 'string' ? payload.name : null) ??
          sanitizeSessionTitle(typeof payload.thread_name === 'string' ? payload.thread_name : null)
        if (metaTitle) carry.explicitTitle = metaTitle
        if (typeof payload.agent_nickname === 'string' && payload.agent_nickname.trim()) {
          carry.agentNickname = payload.agent_nickname.trim()
        }
        if (typeof payload.agent_role === 'string' && payload.agent_role.trim()) {
          carry.agentRole = payload.agent_role.trim()
        }
        const metaTs = parseTimestampMs(payload.timestamp) ?? lineTs
        if (metaTs !== null) {
          session.startedAt = session.startedAt === null ? metaTs : Math.min(session.startedAt, metaTs)
        }
        metaLocked = true
      }
      return
    }

    if (type === 'turn_context') {
      if (typeof payload.model === 'string' && payload.model) {
        carry.currentModel = payload.model
        modelSet.add(payload.model)
      }
      if (typeof payload.cwd === 'string' && payload.cwd) {
        carry.currentCwd = payload.cwd
        if (!session.cwd) session.cwd = payload.cwd
      }
      return
    }

    if (type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
      if (!carry.orcaSessionId) {
        const sid = extractCodexOrcaSessionFromContent(payload.content)
        if (sid) carry.orcaSessionId = sid
      }
      if (!carry.fallbackTitle) {
        const candidate = extractCodexUserTitle(payload.content)
        if (candidate) carry.fallbackTitle = candidate
      }
      return
    }

    if (type === 'event_msg' && payload.type === 'thread_name_updated') {
      const updated = sanitizeSessionTitle(
        typeof payload.thread_name === 'string'
          ? payload.thread_name
          : typeof payload.name === 'string'
            ? payload.name
            : null
      )
      if (updated) carry.explicitTitle = updated
      return
    }

    if (type === 'event_msg' && payload.type === 'user_message') {
      if (!carry.orcaSessionId && typeof payload.message === 'string') {
        const sid = extractOrcaSessionIdFromText(payload.message)
        if (sid) carry.orcaSessionId = sid
      }
      if (!carry.fallbackTitle) {
        const candidate = sanitizeSessionTitle(typeof payload.message === 'string' ? payload.message : null)
        if (candidate) carry.fallbackTitle = candidate
      }
      return
    }

    if (type === 'event_msg' && payload.type === 'task_started') {
      carry.openTasks = (carry.openTasks ?? 0) + 1
      carry.lastTaskOutcome = null
      if (lineTs !== null) {
        if (session.endedAt === null || lineTs > session.endedAt) session.endedAt = lineTs
        if (carry.openTurn) {
          const fin = finalizeCodexOpenTurn(carry.openTurn)
          if (fin) completedTurns.push(fin)
        }
        carry.openTurn = {
          startedAt: lineTs,
          lastEventTs: lineTs,
          lastPhaseTs: lineTs,
          llmIntervals: [],
          toolIntervals: [],
          pendingCalls: {},
          models: carry.currentModel ? [carry.currentModel] : [],
        }
      }
      return
    }

    if (type === 'event_msg' && payload.type === 'task_complete') {
      carry.openTasks = Math.max(0, (carry.openTasks ?? 1) - 1)
      carry.lastTaskOutcome = 'completed'
      if (lineTs !== null) {
        if (session.endedAt === null || lineTs > session.endedAt) session.endedAt = lineTs
        if (carry.openTurn) {
          if (lineTs > carry.openTurn.lastPhaseTs && Object.keys(carry.openTurn.pendingCalls).length === 0) {
            carry.openTurn.llmIntervals.push({
              startMs: carry.openTurn.lastPhaseTs,
              endMs: Math.min(lineTs, carry.openTurn.lastPhaseTs + LLM_STEP_CAP_MS),
            })
          }
          if (lineTs > carry.openTurn.lastEventTs) carry.openTurn.lastEventTs = lineTs
          const fin = finalizeCodexOpenTurn(carry.openTurn)
          if (fin) completedTurns.push(fin)
          carry.openTurn = null
        }
      }
      return
    }

    if (type === 'event_msg' && payload.type === 'context_compacted') {
      carry.explicitCompactionCount = (carry.explicitCompactionCount ?? 0) + 1
      recordCarryEvent(carry, {
        kind: 'compaction',
        ts: lineTs ?? carry.lastTimestampMs ?? stat.mtimeMs,
        inferred: false,
      })
      return
    }

    if (
      type === 'event_msg' &&
      (payload.type === 'task_aborted' || payload.type === 'turn_aborted' || payload.type === 'error')
    ) {
      carry.openTasks = 0
      carry.lastTaskOutcome = 'aborted'
      carry.abortedCount = (carry.abortedCount ?? 0) + 1
      if (payload.type === 'error') {
        carry.errorCount = (carry.errorCount ?? 0) + 1
      }
      recordCarryEvent(carry, {
        kind: payload.type === 'error' ? 'error' : 'abort',
        ts: lineTs ?? carry.lastTimestampMs ?? stat.mtimeMs,
        detail: payload.type,
      })
      if (lineTs !== null) {
        if (session.endedAt === null || lineTs > session.endedAt) session.endedAt = lineTs
        if (carry.openTurn) {
          if (lineTs > carry.openTurn.lastEventTs) carry.openTurn.lastEventTs = lineTs
          const fin = finalizeCodexOpenTurn(carry.openTurn)
          if (fin) completedTurns.push(fin)
          carry.openTurn = null
        }
      }
      return
    }

    if (type === 'event_msg' && payload.type === 'token_count') {
      const info = asObj(payload.info)
      if (!info) return
      if (typeof info.model_context_window === 'number' && info.model_context_window > 0) {
        session.contextWindow = info.model_context_window
      }

      const last = asObj(info.last_token_usage)
      const tot = asObj(info.total_token_usage)
      if (!tot && !last) return

      let dInput = 0
      let dCached = 0
      let dCacheWrite = 0
      let dOutput = 0
      let dReasoning = 0

      if (tot) {
        const cur = {
          input: num(tot.input_tokens),
          cached: num(tot.cached_input_tokens),
          cacheWrite: num(tot.cache_write_input_tokens),
          output: num(tot.output_tokens),
          reasoning: num(tot.reasoning_output_tokens),
          total: num(tot.total_tokens),
        }
        const prevT = carry.prevTotal
        if (
          prevT &&
          cur.total === prevT.total &&
          cur.input === prevT.input &&
          cur.output === prevT.output &&
          cur.cached === prevT.cached
        ) {
          return // Exact duplicate consecutive token_count event
        }
        if (prevT && cur.total >= prevT.total && cur.input >= prevT.input && cur.output >= prevT.output) {
          dInput = cur.input - prevT.input
          dCached = Math.max(0, cur.cached - prevT.cached)
          dCacheWrite = Math.max(0, cur.cacheWrite - prevT.cacheWrite)
          dOutput = cur.output - prevT.output
          dReasoning = Math.max(0, cur.reasoning - prevT.reasoning)
        } else if (last) {
          // First event or counter reset: use single-step `last_token_usage` so forked or
          // continuation rollouts (which inherit cumulative `total_token_usage` from parent/prior
          // files) do not attribute historical tokens to this session's first request.
          dInput = num(last.input_tokens)
          dCached = num(last.cached_input_tokens)
          dCacheWrite = num(last.cache_write_input_tokens)
          dOutput = num(last.output_tokens)
          dReasoning = num(last.reasoning_output_tokens)
        } else {
          // Fallback only when `last_token_usage` is absent
          dInput = cur.input
          dCached = cur.cached
          dCacheWrite = cur.cacheWrite
          dOutput = cur.output
          dReasoning = cur.reasoning
        }
        carry.prevTotal = cur
      } else if (last) {
        dInput = num(last.input_tokens)
        dCached = num(last.cached_input_tokens)
        dCacheWrite = num(last.cache_write_input_tokens)
        dOutput = num(last.output_tokens)
        dReasoning = num(last.reasoning_output_tokens)
      }

      if (dInput === 0 && dOutput === 0 && dCached === 0 && dCacheWrite === 0) return

      // Phase 0 G5: Codex `input_tokens` INCLUDES `cached_input_tokens`.
      const uncachedInput = Math.max(0, dInput - dCached)
      const ts = lineTs ?? carry.lastTimestampMs ?? stat.mtimeMs
      const rawDelta = carry.lastTimestampMs !== null && ts >= carry.lastTimestampMs ? ts - carry.lastTimestampMs : null
      const durationMs = rawDelta !== null && rawDelta > 0 ? Math.min(rawDelta, STEP_DELTA_CAP_MS) : null
      carry.lastTimestampMs = ts

      const contextUsed = last ? num(last.input_tokens) : dInput
      if (contextUsed > 0) {
        session.peakContextUsed = session.peakContextUsed === null ? contextUsed : Math.max(session.peakContextUsed, contextUsed)
      }
      if (session.startedAt === null || ts < session.startedAt) session.startedAt = ts
      if (session.endedAt === null || ts > session.endedAt) session.endedAt = ts
      if (carry.openTurn) {
        if (ts - carry.openTurn.lastEventTs > TURN_MAX_OPEN_GAP_MS) {
          const fin = finalizeCodexOpenTurn(carry.openTurn)
          if (fin) completedTurns.push(fin)
          carry.openTurn = null
        } else {
          if (ts > carry.openTurn.lastEventTs) carry.openTurn.lastEventTs = ts
          if (ts > carry.openTurn.lastPhaseTs && Object.keys(carry.openTurn.pendingCalls).length === 0) {
            carry.openTurn.llmIntervals.push({
              startMs: carry.openTurn.lastPhaseTs,
              endMs: Math.min(ts, carry.openTurn.lastPhaseTs + LLM_STEP_CAP_MS),
            })
            carry.openTurn.lastPhaseTs = ts
          }
          addModelUnique(carry.openTurn.models, carry.currentModel)
        }
      }

      carry.seq++
      requests.push({
        requestId: `codex:${session.sessionId}:${carry.seq}`,
        provider: 'codex',
        sessionId: session.sessionId,
        timestamp: ts,
        model: carry.currentModel,
        inputTokens: uncachedInput,
        outputTokens: dOutput,
        cacheReadTokens: dCached,
        cacheWriteTokens: dCacheWrite,
        reasoningTokens: dReasoning,
        durationMs,
        durationKind: 'step_delta',
        contextUsed: contextUsed > 0 ? contextUsed : null,
        summary: 'codex:token_count',
      })
    }
  }, { skipLine: (lineBuf) => shouldSkipCodexLine(lineBuf, !carry.fallbackTitle && !carry.explicitTitle, carry, completedTurns, invocations, stat.mtimeMs) })

  parseErrors += readRes.parseErrors
  session.models = [...modelSet]

  const codexRoot = findCodexRoot(filePath)
  const [dbRows, indexRows] = await Promise.all([
    loadCodexStateDb(codexRoot),
    loadCodexSessionIndex(codexRoot),
  ])
  const dbRow = dbRows?.get(session.sessionId)
  const indexTitle = indexRows?.get(session.sessionId)
  const baseTitle =
    sanitizeSessionTitle(dbRow?.name) ??
    sanitizeSessionTitle(indexTitle) ??
    carry.explicitTitle ??
    sanitizeSessionTitle(dbRow?.title) ??
    sanitizeSessionTitle(dbRow?.first_user_message) ??
    carry.fallbackTitle ??
    null
  const nick = (typeof dbRow?.agent_nickname === 'string' ? dbRow.agent_nickname.trim() : '') || carry.agentNickname || null
  const role = (typeof dbRow?.agent_role === 'string' ? dbRow.agent_role.trim() : '') || carry.agentRole || null
  session.agentRole = role && role !== 'default' ? role : null
  session.signals = {
    abortedCount: carry.abortedCount ?? 0,
    errorCount: carry.errorCount ?? 0,
    toolErrorCount: carry.toolErrorCount ?? 0,
    consecutiveToolErrorMax: carry.consecutiveToolErrorMax ?? 0,
    compactionCount: Math.max(
      carry.explicitCompactionCount ?? 0,
      deriveCompactionCountFromRequests(requests)
    ),
  }
  if (baseTitle) {
    session.title =
      nick && !baseTitle.toLowerCase().includes(nick.toLowerCase())
        ? sanitizeSessionTitle(`${nick} · ${baseTitle}`)
        : baseTitle
  } else if (nick) {
    session.title = role && role !== 'default' ? `${nick} (${role})` : nick
  } else {
    session.title = null
  }
  if (carry.lastTaskOutcome === 'aborted') {
    session.lastStatus = 'error'
  } else if ((carry.openTasks ?? 0) > 0) {
    session.lastStatus = 'active'
  } else if (carry.lastTaskOutcome === 'completed') {
    session.lastStatus = 'completed'
  }

  session.lastToolName = carry.lastToolName ?? null
  session.isParked = false
  session.hasOpenTurn = Boolean(carry.openTurn)
  if (carry.coordinatedRunIds && carry.coordinatedRunIds.length > 0) {
    session.coordinatedRunIds = [...carry.coordinatedRunIds]
  }
  if (carry.orcaSessionId) {
    session.orcaSessionId = carry.orcaSessionId
  }

  const outputTurns = [...completedTurns]
  if (carry.openTurn) {
    const snap = finalizeCodexOpenTurn(carry.openTurn)
    if (snap) outputTurns.push(snap)
  }

  const sessionEvents = finalizeSessionEvents(carry.events, carry.activeErrorStreak, requests)

  return {
    schemaVersion: PARSER_SCHEMA_VERSION,
    filePath,
    provider: 'codex',
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    byteOffset: readRes.nextOffset,
    session,
    requests,
    turns: outputTurns,
    ...invocations.export(),
    ...(sessionEvents ? { sessionEvents } : {}),
    parseErrors,
    codexCarry: carry,
  }
}
