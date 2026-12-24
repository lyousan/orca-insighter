/**
 * Streaming parser for Codex sessions (`~/.codex/sessions/` JSONL rollouts).
 *
 * Verified Phase 0 G5 schema rules:
 * - `input_tokens` INCLUDES `cached_input_tokens` -> normalize uncached = input - cached.
 * - Use monotonic delta on `total_token_usage` (deduping repeated consecutive events,
 *   resetting baseline on negative drop) to guarantee zero double-count and zero drift.
 */
import path from 'node:path'
import type { AgentSession, CodexCarryState, ParsedSessionFile, RequestRecord } from '../../../domain/model'
import { STEP_DELTA_CAP_MS } from '../../../domain/metrics'
import { parseTimestampMs, streamCompleteJsonlLines } from './jsonl-stream'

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

function shouldSkipCodexLine(lineBuf: Buffer): boolean {
  let start = 0
  let end = lineBuf.length - 1
  while (start <= end && lineBuf[start] <= 0x20) start++
  while (end >= start && lineBuf[end] <= 0x20) end--
  if (end <= start || lineBuf[start] !== 0x7b || lineBuf[end] !== 0x7d) return false
  const isBulky =
    lineBuf.includes(BULKY_RESPONSE_ITEM) ||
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
    lineBuf.includes(KEEP_TURN_ABORTED)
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
  const carry: CodexCarryState = canAppend
    ? {
        ...prev!.codexCarry!,
        prevTotal: prev!.codexCarry!.prevTotal ? { ...prev!.codexCarry!.prevTotal } : null,
      }
    : {
        currentModel: null,
        currentCwd: null,
        prevTotal: null,
        lastTimestampMs: null,
        seq: 0,
        openTasks: 0,
        lastTaskOutcome: null,
      }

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

    if (type === 'event_msg' && payload.type === 'task_started') {
      carry.openTasks = (carry.openTasks ?? 0) + 1
      carry.lastTaskOutcome = null
      if (lineTs !== null && (session.endedAt === null || lineTs > session.endedAt)) session.endedAt = lineTs
      return
    }

    if (type === 'event_msg' && payload.type === 'task_complete') {
      carry.openTasks = Math.max(0, (carry.openTasks ?? 1) - 1)
      carry.lastTaskOutcome = 'completed'
      if (lineTs !== null && (session.endedAt === null || lineTs > session.endedAt)) session.endedAt = lineTs
      return
    }

    if (
      type === 'event_msg' &&
      (payload.type === 'task_aborted' || payload.type === 'turn_aborted' || payload.type === 'error')
    ) {
      carry.openTasks = 0
      carry.lastTaskOutcome = 'aborted'
      if (lineTs !== null && (session.endedAt === null || lineTs > session.endedAt)) session.endedAt = lineTs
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
        } else {
          // First event or counter reset: treat current cumulative snapshot as the new baseline delta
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
  }, { skipLine: shouldSkipCodexLine })

  parseErrors += readRes.parseErrors
  session.models = [...modelSet]
  if (carry.lastTaskOutcome === 'aborted') {
    session.lastStatus = 'error'
  } else if ((carry.openTasks ?? 0) > 0) {
    session.lastStatus = 'active'
  } else if (carry.lastTaskOutcome === 'completed') {
    session.lastStatus = 'completed'
  }

  return {
    filePath,
    provider: 'codex',
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    byteOffset: readRes.nextOffset,
    session,
    requests,
    parseErrors,
    codexCarry: carry,
  }
}
