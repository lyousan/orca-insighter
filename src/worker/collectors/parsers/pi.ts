/**
 * Streaming parser for Pi sessions (`~/.pi/agent/sessions/` JSONL logs).
 *
 * Verified Phase 0 G5 schema rules:
 * - `usage.input` EXCLUDES `cacheRead` and `cacheWrite`.
 * - `usage.cost` is an object `{ input, output, cacheRead, cacheWrite, total, totalFromProvider }`.
 * - `message.durationMs` is natively reported per assistant message.
 */
import path from 'node:path'
import type { AgentSession, ParsedSessionFile, PiCarryState, RequestRecord } from '../../../domain/model'
import { parseTimestampMs, streamCompleteJsonlLines } from './jsonl-stream'

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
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
  const carry: PiCarryState = canAppend ? { ...prev!.piCarry! } : { seq: 0 }
  const modelSet = new Set(session.models)
  let parseErrors = canAppend ? prev!.parseErrors : 0

  const readRes = await streamCompleteJsonlLines(filePath, startOffset, (o) => {
    const type = typeof o.type === 'string' ? o.type : ''
    if (type === 'session') {
      if (typeof o.id === 'string' && o.id) session.sessionId = o.id
      if (typeof o.cwd === 'string' && o.cwd) session.cwd = o.cwd
      if (typeof o.parentSession === 'string' && o.parentSession) session.parentSessionId = o.parentSession
      const ts = parseTimestampMs(o.timestamp)
      if (ts !== null) {
        session.startedAt = session.startedAt === null ? ts : Math.min(session.startedAt, ts)
      }
      return
    }

    if (type === 'message') {
      const msg = asObj(o.message)
      if (!msg || msg.role !== 'assistant') return
      const usage = asObj(msg.usage)
      if (!usage) return

      const model =
        typeof msg.model === 'string' && msg.model
          ? msg.model
          : typeof msg.responseModel === 'string' && msg.responseModel
            ? msg.responseModel
            : null
      if (model) modelSet.add(model)

      const inputTokens = num(usage.input)
      const outputTokens = num(usage.output)
      const cacheReadTokens = num(usage.cacheRead)
      const cacheWriteTokens = num(usage.cacheWrite)
      const reasoningTokens = num(usage.reasoning)
      if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0) return

      const costObj = asObj(usage.cost)
      const costTotal = costObj && typeof costObj.total === 'number' && Number.isFinite(costObj.total)
        ? costObj.total
        : null
      const durationMs = typeof msg.durationMs === 'number' && Number.isFinite(msg.durationMs) && msg.durationMs >= 0
        ? msg.durationMs
        : null
      const contextUsed = inputTokens + cacheReadTokens + cacheWriteTokens
      const ts = parseTimestampMs(o.timestamp ?? msg.timestamp) ?? stat.mtimeMs
      const stopReason = typeof msg.stopReason === 'string' ? msg.stopReason : 'assistant'
      const msgId = typeof o.id === 'string' && o.id ? o.id : String(++carry.seq)
      if (typeof o.id === 'string' && o.id) carry.seq++

      if (contextUsed > 0) {
        session.peakContextUsed = session.peakContextUsed === null ? contextUsed : Math.max(session.peakContextUsed, contextUsed)
      }
      if (session.startedAt === null || ts < session.startedAt) session.startedAt = ts
      if (session.endedAt === null || ts > session.endedAt) session.endedAt = ts

      requests.push({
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
        costUsd: costTotal,
        costKind: costTotal !== null ? 'reported' : 'unknown',
        durationMs,
        durationKind: durationMs !== null ? 'reported' : 'wall_clock',
        contextUsed: contextUsed > 0 ? contextUsed : null,
        summary: `pi:${stopReason}`,
      })
    }
  })

  parseErrors += readRes.parseErrors
  session.models = [...modelSet]

  return {
    filePath,
    provider: 'pi',
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    byteOffset: readRes.nextOffset,
    session,
    requests,
    parseErrors,
    piCarry: carry,
  }
}
