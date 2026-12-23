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
        if (typeof payload.forked_from_id === 'string' && payload.forked_from_id) {
          session.parentSessionId = payload.forked_from_id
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
        costUsd: null,
        costKind: 'unknown',
        durationMs,
        durationKind: 'step_delta',
        contextUsed: contextUsed > 0 ? contextUsed : null,
        summary: 'codex:token_count',
      })
    }
  })

  parseErrors += readRes.parseErrors
  session.models = [...modelSet]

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
