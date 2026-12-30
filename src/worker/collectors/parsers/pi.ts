/**
 * Streaming parser for Pi sessions (`~/.pi/agent/sessions/` JSONL logs).
 *
 * Verified Phase 0 G5 schema rules:
 * - `usage.input` EXCLUDES `cacheRead` and `cacheWrite`.
 * - `usage.cost` is an object `{ input, output, cacheRead, cacheWrite, total, totalFromProvider }`.
 * - `message.durationMs` is natively reported per assistant message.
 */
import path from 'node:path'
import {
  PARSER_SCHEMA_VERSION,
  type AgentSession,
  type ParsedSessionFile,
  type PiCarryState,
  type PiOpenTurnCarry,
  type RequestRecord,
  type TurnTimingRecord,
} from '../../../domain/model'
import {
  LLM_STEP_CAP_MS,
  mergeIntervals,
  subtractIntervals,
  sumIntervalsMs,
  TOOL_STEP_CAP_MS,
  TURN_MAX_OPEN_GAP_MS,
} from '../../../domain/time-utils'
import { deriveCompactionCountFromRequests } from '../../../domain/retro-signals'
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
import { sanitizeSessionTitle } from './title-utils'

export function normalizePiParentSessionId(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.endsWith('.jsonl')) {
    const base = path.basename(trimmed.replace(/\\/g, '/'), '.jsonl')
    const match = base.match(/^[^_]+_(.+)$/)
    const id = match?.[1]?.trim() || base.trim()
    return id || null
  }
  return trimmed
}

function extractPiUserTitle(content: unknown): string | null {
  if (typeof content === 'string') return sanitizeSessionTitle(content)
  if (!Array.isArray(content)) return null
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    const rec = part as { type?: unknown; text?: unknown }
    if (rec.type === 'text' && typeof rec.text === 'string') {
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

const PI_SKIP_TOOL_RESULT = Buffer.from('"role":"toolResult"')
const PI_SKIP_CUSTOM = Buffer.from('"type":"custom"')
const PI_KEEP_ASSISTANT = Buffer.from('"role":"assistant"')
const PI_KEEP_SESSION = Buffer.from('"type":"session"')
const PI_IS_ERROR_TAG = Buffer.from('"isError":true')
const PI_IS_ERROR_SP_TAG = Buffer.from('"isError": true')
const PI_ISO_TS_RE = /"timestamp":"([^"]+)"/
const PI_NUM_TS_RE = /"timestamp":(\d{10,14})/
const PI_DUR_RE = /"durationMs":(\d+(?:\.\d+)?)/
const PI_RUN_PREFIX_HINT = Buffer.from('run_')
const PI_ORCH_COORD_CMD_GLOBAL_RE = /\borchestration\s+(?:run-create|run-use|task-create|worker-start|dispatch)\b/g
const PI_ORCH_RUN_FLAG_RE = /--(?:run|id)(?:\s+|=)['"]?(run_[a-z0-9]{6,})\b/gi
const PI_ORCH_RUN_JSON_RE = /\\?"(?:runId|run_id|id)\\?"\s*:\s*\\?"(run_[a-z0-9]{6,})\\?"/gi
const PI_ORCH_VALID_RUN_ID_RE = /^run_[a-z0-9]{6,}$/i
const MAX_PI_COORDINATED_RUNS = 32
const MAX_PI_PENDING_COORD_CALLS = 32

function addPiCoordinatedRunId(carry: PiCarryState, rawId: string): void {
  if (!rawId || rawId === 'run_unbound' || !PI_ORCH_VALID_RUN_ID_RE.test(rawId)) return
  if (!carry.coordinatedRunIds) carry.coordinatedRunIds = []
  if (carry.coordinatedRunIds.includes(rawId)) return
  if (carry.coordinatedRunIds.length >= MAX_PI_COORDINATED_RUNS) return
  carry.coordinatedRunIds.push(rawId)
}

function hasValidPiCoordCmd(text: string): boolean {
  if (!text || !text.includes('orchestration ')) return false
  PI_ORCH_COORD_CMD_GLOBAL_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = PI_ORCH_COORD_CMD_GLOBAL_RE.exec(text)) !== null) {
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

function extractPiCoordCall(cmdText: string, callId: string, carry: PiCarryState): void {
  if (!hasValidPiCoordCmd(cmdText)) return
  PI_ORCH_RUN_FLAG_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = PI_ORCH_RUN_FLAG_RE.exec(cmdText)) !== null) {
    addPiCoordinatedRunId(carry, m[1])
  }
  if (callId) {
    if (!carry.pendingCoordCallIds) carry.pendingCoordCallIds = []
    if (!carry.pendingCoordCallIds.includes(callId)) {
      if (carry.pendingCoordCallIds.length >= MAX_PI_PENDING_COORD_CALLS) {
        carry.pendingCoordCallIds.shift()
      }
      carry.pendingCoordCallIds.push(callId)
    }
  }
}

function inspectPiCoordToolResult(lineBuf: Buffer, callId: string | null, carry: PiCarryState): void {
  const pending = carry.pendingCoordCallIds
  if (!pending || pending.length === 0 || !callId) return
  const idx = pending.indexOf(callId)
  if (idx < 0) return
  pending.splice(idx, 1)
  if (!lineBuf.includes(PI_RUN_PREFIX_HINT)) return
  const text = lineBuf.toString('utf8')
  PI_ORCH_RUN_JSON_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = PI_ORCH_RUN_JSON_RE.exec(text)) !== null) {
    addPiCoordinatedRunId(carry, m[1])
  }
}

function clonePiOpenTurn(ot: PiOpenTurnCarry | null | undefined): PiOpenTurnCarry | null {
  if (!ot) return null
  return {
    startedAt: ot.startedAt,
    lastEventTs: ot.lastEventTs,
    llmIntervals: ot.llmIntervals.map((iv) => ({ ...iv })),
    toolIntervals: ot.toolIntervals.map((iv) => ({ ...iv })),
    models: [...ot.models],
  }
}

function finalizePiOpenTurn(open: PiOpenTurnCarry): TurnTimingRecord | null {
  const mergedLlm = mergeIntervals(open.llmIntervals)
  const cleanTools = subtractIntervals(open.toolIntervals, mergedLlm)
  const llmMs = Math.round(sumIntervalsMs(mergedLlm))
  const toolMs = Math.round(sumIntervalsMs(cleanTools))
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

function inspectPiToolResultTiming(
  lineBuf: Buffer,
  carry: PiCarryState,
  completedTurns: TurnTimingRecord[]
): void {
  const head = lineBuf.subarray(0, Math.min(lineBuf.length, 240)).toString('utf8')
  const tail = lineBuf.subarray(Math.max(0, lineBuf.length - 200)).toString('utf8')
  const durMatch = PI_DUR_RE.exec(tail) ?? PI_DUR_RE.exec(head)
  if (!durMatch) return
  const dur = Number(durMatch[1])
  if (!Number.isFinite(dur) || dur <= 0) return
  const isoMatch = PI_ISO_TS_RE.exec(head)
  const numMatch = isoMatch ? null : PI_NUM_TS_RE.exec(tail)
  const ts = isoMatch ? parseTimestampMs(isoMatch[1]) : numMatch ? parseTimestampMs(Number(numMatch[1])) : null
  if (ts === null) return

  const boundedDur = Math.min(dur, TOOL_STEP_CAP_MS)
  const startMs = Math.max(0, ts - boundedDur)
  if (carry.openTurn && startMs - carry.openTurn.lastEventTs > TURN_MAX_OPEN_GAP_MS) {
    const fin = finalizePiOpenTurn(carry.openTurn)
    if (fin) completedTurns.push(fin)
    carry.openTurn = null
  }
  if (!carry.openTurn) {
    carry.openTurn = { startedAt: startMs, lastEventTs: ts, llmIntervals: [], toolIntervals: [], models: [] }
  }
  carry.openTurn.toolIntervals.push({ startMs, endMs: ts })
  if (startMs < carry.openTurn.startedAt) carry.openTurn.startedAt = startMs
  if (ts > carry.openTurn.lastEventTs) carry.openTurn.lastEventTs = ts
}

const PI_TOOL_CALL_ID_RE = /"toolCallId"\s*:\s*"([^"]+)"/
const PI_TOOL_NAME_RE = /"toolName"\s*:\s*"([^"]{1,64})"/

function shouldSkipPiLine(
  lineBuf: Buffer,
  carry: PiCarryState,
  completedTurns: TurnTimingRecord[],
  invocations: SessionInvocationAccumulator,
  fallbackTs: number
): boolean {
  let start = 0
  let end = lineBuf.length - 1
  while (start <= end && lineBuf[start] <= 0x20) start++
  while (end >= start && lineBuf[end] <= 0x20) end--
  if (end <= start || lineBuf[start] !== 0x7b || lineBuf[end] !== 0x7d) return false
  const isToolResult = lineBuf.includes(PI_SKIP_TOOL_RESULT)
  if (!isToolResult && !lineBuf.includes(PI_SKIP_CUSTOM)) return false
  if (lineBuf.includes(PI_KEEP_ASSISTANT) || lineBuf.includes(PI_KEEP_SESSION)) return false
  if (isToolResult) {
    inspectPiToolResultTiming(lineBuf, carry, completedTurns)
    const isErr = lineBuf.includes(PI_IS_ERROR_TAG) || lineBuf.includes(PI_IS_ERROR_SP_TAG)
    const head = lineBuf.subarray(0, Math.min(lineBuf.length, 640)).toString('utf8')
    const tail = lineBuf.length > 640 ? lineBuf.subarray(Math.max(0, lineBuf.length - 640)).toString('utf8') : ''
    const idMatch = PI_TOOL_CALL_ID_RE.exec(head) ?? (tail ? PI_TOOL_CALL_ID_RE.exec(tail) : null)
    const toolMatch = PI_TOOL_NAME_RE.exec(head) ?? (tail ? PI_TOOL_NAME_RE.exec(tail) : null)
    const isoMatch = PI_ISO_TS_RE.exec(head) ?? (tail ? PI_ISO_TS_RE.exec(tail) : null)
    const numMatch = isoMatch ? null : (PI_NUM_TS_RE.exec(tail) ?? PI_NUM_TS_RE.exec(head))
    const parsedTs = isoMatch
      ? parseTimestampMs(isoMatch[1])
      : numMatch
        ? parseTimestampMs(Number(numMatch[1]))
        : null
    const ts = parsedTs ?? carry.lastAssistantTs ?? fallbackTs
    inspectPiCoordToolResult(lineBuf, idMatch?.[1] ?? null, carry)
    if (idMatch && carry.pendingMcpByCallId?.[idMatch[1]]) {
      const pending = carry.pendingMcpByCallId[idMatch[1]]
      delete carry.pendingMcpByCallId[idMatch[1]]
      if (isErr) {
        invocations.recordMcpError(pending.server, pending.tool, ts)
      }
    }
    recordToolOutcomeForStreak(carry, { isErr, ts, toolName: toolMatch?.[1] ?? carry.lastToolName ?? 'tool' })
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
  return true
}

export async function parsePiFile(
  filePath: string,
  stat: { mtimeMs: number; size: number },
  prev?: ParsedSessionFile
): Promise<ParsedSessionFile> {
  const canAppend = Boolean(prev && prev.provider === 'pi' && stat.size >= prev.byteOffset && prev.piCarry)
  const startOffset = canAppend ? prev!.byteOffset : 0

  const session: AgentSession = canAppend
    ? { ...prev!.session, models: [...prev!.session.models], transcriptBytes: stat.size }
    : {
        provider: 'pi',
        sessionId: path.basename(filePath, '.jsonl'),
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
        prev!.piCarry?.openTurn ? Math.max(0, (prev!.turns?.length ?? 0) - 1) : undefined
      )
    : []
  const carry: PiCarryState = canAppend
    ? {
        ...prev!.piCarry!,
        openTurn: clonePiOpenTurn(prev!.piCarry!.openTurn),
        ...(prev!.piCarry!.pendingMcpByCallId
          ? { pendingMcpByCallId: { ...prev!.piCarry!.pendingMcpByCallId } }
          : {}),
        ...(prev!.piCarry!.activeErrorStreak !== undefined
          ? { activeErrorStreak: cloneErrorStreak(prev!.piCarry!.activeErrorStreak) }
          : {}),
        ...(prev!.piCarry!.events && prev!.piCarry!.events.length > 0
          ? { events: cloneSessionEvents(prev!.piCarry!.events) }
          : {}),
        ...(prev!.piCarry!.coordinatedRunIds
          ? { coordinatedRunIds: [...prev!.piCarry!.coordinatedRunIds] }
          : {}),
        ...(prev!.piCarry!.pendingCoordCallIds
          ? { pendingCoordCallIds: [...prev!.piCarry!.pendingCoordCallIds] }
          : {}),
      }
    : { seq: 0, lastStopReason: null, openTurn: null, lastAssistantTs: null }
  const invocations = new SessionInvocationAccumulator(canAppend ? prev : undefined)
  const modelSet = new Set(session.models)
  let parseErrors = canAppend ? prev!.parseErrors : 0

  const readRes = await streamCompleteJsonlLines(filePath, startOffset, (o) => {
    const type = typeof o.type === 'string' ? o.type : ''
    if (type === 'session') {
      if (typeof o.id === 'string' && o.id) session.sessionId = o.id
      if (typeof o.cwd === 'string' && o.cwd) session.cwd = o.cwd
      if (typeof o.parentSession === 'string' && o.parentSession) {
        const normParent = normalizePiParentSessionId(o.parentSession)
        if (normParent && normParent !== session.sessionId) session.parentSessionId = normParent
      }
      const explicit =
        sanitizeSessionTitle(typeof o.name === 'string' ? o.name : null) ??
        sanitizeSessionTitle(typeof o.title === 'string' ? o.title : null)
      if (explicit) {
        session.title = explicit
        carry.hasExplicitName = true
      }
      const ts = parseTimestampMs(o.timestamp)
      if (ts !== null) {
        session.startedAt = session.startedAt === null ? ts : Math.min(session.startedAt, ts)
      }
      return
    }

    if (type === 'compaction') {
      carry.explicitCompactionCount = (carry.explicitCompactionCount ?? 0) + 1
      recordCarryEvent(carry, {
        kind: 'compaction',
        ts: parseTimestampMs(o.timestamp) ?? carry.lastAssistantTs ?? stat.mtimeMs,
        inferred: false,
      })
      return
    }

    if (type === 'model_change') {
      const nextModel = sanitizeEventToken(o.modelId ?? o.model, 64)
      const nextProvider = sanitizeEventToken(o.provider, 48)
      const prevModel = carry.currentModel ?? null
      const prevProvider = carry.currentProvider ?? null
      const hadPrior = prevModel !== null || prevProvider !== null || requests.length > 0
      const modelChanged = Boolean(nextModel && nextModel !== prevModel)
      const providerChanged = Boolean(nextProvider && nextProvider !== prevProvider)
      if (hadPrior && (modelChanged || providerChanged)) {
        const ts = parseTimestampMs(o.timestamp) ?? carry.lastAssistantTs ?? stat.mtimeMs
        recordCarryEvent(carry, {
          kind: 'model_change',
          ts,
          ...(prevModel ? { fromModel: prevModel } : {}),
          ...(nextModel ? { toModel: nextModel } : {}),
          ...(providerChanged
            ? { detail: `${prevProvider ?? 'unknown'}->${nextProvider}` }
            : {}),
        })
      }
      if (nextModel) carry.currentModel = nextModel
      if (nextProvider) carry.currentProvider = nextProvider
      return
    }

    if (type === 'session_info') {
      if (typeof o.name === 'string') {
        const named = sanitizeSessionTitle(o.name)
        if (named) {
          session.title = named
          carry.hasExplicitName = true
        }
      }
      return
    }

    if (type === 'message') {
      const msg = asObj(o.message)
      if (msg && msg.role === 'user') {
        if (!carry.hasExplicitName && !session.title) {
          const fallback = extractPiUserTitle(msg.content)
          if (fallback) session.title = fallback
        }
        const uTs = parseTimestampMs(o.timestamp ?? msg.timestamp)
        if (uTs !== null) {
          if (carry.openTurn) {
            const fin = finalizePiOpenTurn(carry.openTurn)
            if (fin) completedTurns.push(fin)
          }
          carry.openTurn = { startedAt: uTs, lastEventTs: uTs, llmIntervals: [], toolIntervals: [], models: [] }
        }
        return
      }
      if (!msg || msg.role !== 'assistant') return
      const msgTs = parseTimestampMs(o.timestamp ?? msg.timestamp) ?? stat.mtimeMs
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          const b = asObj(block)
          if (!b || (b.type !== 'toolCall' && b.type !== 'tool_use')) continue
          const tcName = typeof b.name === 'string' ? b.name : ''
          if (!tcName) continue
          carry.lastToolName = tcName
          if (/^(?:invoke_subagent|spawn_agent|subagent|dispatch_subagent)$/i.test(tcName)) {
            recordCarryEvent(carry, { kind: 'subagent_spawn', ts: msgTs, toolName: tcName })
          }
          const tcArgs = asObj(b.arguments) ?? asObj(b.input)
          const mcp = parseMcpInvocation(tcName, tcArgs)
          if (mcp) {
            invocations.recordMcp(mcp.server, mcp.tool, msgTs)
            const tcId = typeof b.id === 'string' ? b.id : ''
            if (tcId) {
              if (!carry.pendingMcpByCallId) carry.pendingMcpByCallId = {}
              const keys = Object.keys(carry.pendingMcpByCallId)
              if (keys.length >= 200) delete carry.pendingMcpByCallId[keys[0]]
              carry.pendingMcpByCallId[tcId] = mcp
            }
          }
          const rawArgsText =
            typeof b.arguments === 'string'
              ? b.arguments
              : typeof b.input === 'string'
                ? b.input
                : tcArgs
                  ? JSON.stringify(tcArgs)
                  : ''
          const tcId = typeof b.id === 'string' ? b.id : ''
          if (rawArgsText) {
            extractPiCoordCall(rawArgsText, tcId, carry)
          }
          for (const sk of extractSkillFromToolCall(
            tcName,
            tcArgs ?? (typeof b.arguments === 'string' ? b.arguments : typeof b.input === 'string' ? b.input : null)
          )) {
            invocations.recordSkill(sk, msgTs)
          }
        }
      }
      const usage = asObj(msg.usage)
      if (!usage) return

      const model =
        typeof msg.model === 'string' && msg.model
          ? msg.model
          : typeof msg.responseModel === 'string' && msg.responseModel
            ? msg.responseModel
            : null
      if (model) {
        modelSet.add(model)
        if (!carry.currentModel) carry.currentModel = sanitizeEventToken(model, 64)
      }

      const inputTokens = num(usage.input)
      const outputTokens = num(usage.output)
      const cacheReadTokens = num(usage.cacheRead)
      const cacheWriteTokens = num(usage.cacheWrite)
      const reasoningTokens = num(usage.reasoning)
      if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0) return

      const costObj = asObj(usage.cost)
      const reportedCostUsd =
        costObj && typeof costObj.total === 'number' && Number.isFinite(costObj.total) && costObj.total >= 0
          ? costObj.total
          : null

      const durationMs = typeof msg.durationMs === 'number' && Number.isFinite(msg.durationMs) && msg.durationMs >= 0
        ? msg.durationMs
        : null
      const contextUsed = inputTokens + cacheReadTokens + cacheWriteTokens
      const ts = parseTimestampMs(o.timestamp ?? msg.timestamp) ?? stat.mtimeMs
      const stopReason = typeof msg.stopReason === 'string' ? msg.stopReason : 'assistant'
      carry.lastStopReason = stopReason
      const msgId = typeof o.id === 'string' && o.id ? o.id : String(++carry.seq)
      if (typeof o.id === 'string' && o.id) carry.seq++

      if (contextUsed > 0) {
        session.peakContextUsed = session.peakContextUsed === null ? contextUsed : Math.max(session.peakContextUsed, contextUsed)
      }
      if (session.startedAt === null || ts < session.startedAt) session.startedAt = ts
      if (session.endedAt === null || ts > session.endedAt) session.endedAt = ts

      const rawLlmDur =
        durationMs !== null && durationMs > 0
          ? Math.min(durationMs, LLM_STEP_CAP_MS)
          : carry.lastAssistantTs !== null && ts > carry.lastAssistantTs
            ? Math.min(ts - carry.lastAssistantTs, LLM_STEP_CAP_MS)
            : 0
      carry.lastAssistantTs = ts
      const llmStart = Math.max(0, ts - rawLlmDur)
      if (carry.openTurn && llmStart - carry.openTurn.lastEventTs > TURN_MAX_OPEN_GAP_MS) {
        const fin = finalizePiOpenTurn(carry.openTurn)
        if (fin) completedTurns.push(fin)
        carry.openTurn = null
      }
      if (!carry.openTurn) {
        carry.openTurn = { startedAt: llmStart, lastEventTs: ts, llmIntervals: [], toolIntervals: [], models: [] }
      }
      if (llmStart < carry.openTurn.startedAt) carry.openTurn.startedAt = llmStart
      if (ts > carry.openTurn.lastEventTs) carry.openTurn.lastEventTs = ts
      if (rawLlmDur > 0) carry.openTurn.llmIntervals.push({ startMs: llmStart, endMs: ts })
      if (model && !carry.openTurn.models.includes(model)) carry.openTurn.models.push(model)
      if (stopReason === 'stop' || stopReason === 'endTurn' || /error|abort|fail/i.test(stopReason)) {
        if (/error|abort|fail/i.test(stopReason)) {
          carry.abortedCount = (carry.abortedCount ?? 0) + 1
          carry.errorCount = (carry.errorCount ?? 0) + 1
          recordCarryEvent(carry, {
            kind: /abort|cancel/i.test(stopReason) ? 'abort' : 'error',
            ts,
            detail: sanitizeEventToken(stopReason, 32) ?? 'error',
          })
        }
        const fin = finalizePiOpenTurn(carry.openTurn)
        if (fin) completedTurns.push(fin)
        carry.openTurn = null
      }

      const rec: RequestRecord = {
        requestId: `pi:${session.sessionId}:${msgId}`,
        provider: 'pi',
        sessionId: session.sessionId,
        timestamp: ts,
        model,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        reasoningTokens,
        durationMs,
        durationKind: durationMs !== null ? 'reported' : 'wall_clock',
        contextUsed: contextUsed > 0 ? contextUsed : null,
        summary: `pi:${stopReason}`,
      }
      if (reportedCostUsd !== null) rec.reportedCostUsd = reportedCostUsd
      requests.push(rec)
    }
  }, { skipLine: (lineBuf) => shouldSkipPiLine(lineBuf, carry, completedTurns, invocations, stat.mtimeMs) })

  parseErrors += readRes.parseErrors
  session.models = [...modelSet]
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
  if (carry.lastStopReason) {
    if (/error|abort|fail/i.test(carry.lastStopReason)) session.lastStatus = 'error'
    else if (carry.lastStopReason === 'toolUse') session.lastStatus = 'active'
    else if (carry.lastStopReason === 'stop' || carry.lastStopReason === 'endTurn') session.lastStatus = 'completed'
  }

  session.lastToolName = carry.lastToolName ?? null
  session.isParked = false
  session.hasOpenTurn = Boolean(carry.openTurn)
  if (carry.coordinatedRunIds && carry.coordinatedRunIds.length > 0) {
    session.coordinatedRunIds = [...carry.coordinatedRunIds]
  }

  const outputTurns = [...completedTurns]
  if (carry.openTurn) {
    const snap = finalizePiOpenTurn(carry.openTurn)
    if (snap) outputTurns.push(snap)
  }

  const sessionEvents = finalizeSessionEvents(carry.events, carry.activeErrorStreak, requests)

  return {
    schemaVersion: PARSER_SCHEMA_VERSION,
    filePath,
    provider: 'pi',
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    byteOffset: readRes.nextOffset,
    session,
    requests,
    turns: outputTurns,
    ...invocations.export(),
    ...(sessionEvents ? { sessionEvents } : {}),
    parseErrors,
    piCarry: carry,
  }
}
