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
import type { AgentSession, CodexCarryState, ParsedSessionFile, RequestRecord } from '../../../domain/model'
import { STEP_DELTA_CAP_MS } from '../../../domain/metrics'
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
const KEEP_THREAD_NAME_UPDATED = Buffer.from('"thread_name_updated"')
const KEEP_USER_MESSAGE = Buffer.from('"user_message"')
const KEEP_ROLE_USER = Buffer.from('"role":"user"')

function shouldSkipCodexLine(lineBuf: Buffer, needUserFallback: boolean): boolean {
  let start = 0
  let end = lineBuf.length - 1
  while (start <= end && lineBuf[start] <= 0x20) start++
  while (end >= start && lineBuf[end] <= 0x20) end--
  if (end <= start || lineBuf[start] !== 0x7b || lineBuf[end] !== 0x7d) return false
  const isResponseItem = lineBuf.includes(BULKY_RESPONSE_ITEM)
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

    if (type === 'response_item' && payload.type === 'message' && payload.role === 'user' && !carry.fallbackTitle) {
      const candidate = extractCodexUserTitle(payload.content)
      if (candidate) carry.fallbackTitle = candidate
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

    if (type === 'event_msg' && payload.type === 'user_message' && !carry.fallbackTitle) {
      const candidate = sanitizeSessionTitle(typeof payload.message === 'string' ? payload.message : null)
      if (candidate) carry.fallbackTitle = candidate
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
  }, { skipLine: (lineBuf) => shouldSkipCodexLine(lineBuf, !carry.fallbackTitle && !carry.explicitTitle) })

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
