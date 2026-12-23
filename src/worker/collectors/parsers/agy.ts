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
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { AgentSession, AgyCarryState, ParsedSessionFile, RequestRecord } from '../../../domain/model'
import { STEP_DELTA_CAP_MS } from '../../../domain/metrics'
import { parseTimestampMs, streamCompleteJsonlLines } from './jsonl-stream'

export type SqliteMode = 'node:sqlite' | 'sqlite3-cli' | 'none'

interface SummaryRow {
  conversation_id: string
  workspace_uris?: string | null
  parent_conversation_id?: string | null
}

type NodeSqliteCtor = new (
  dbPath: string,
  opts?: { readOnly?: boolean }
) => {
  prepare(sql: string): { all(): unknown[] }
  close(): void
}

let sqliteModeCache: SqliteMode | null = null
let nodeSqliteCtorCache: NodeSqliteCtor | null = null
const dbSummaryCache = new Map<string, { mtimeMs: number; rows: Map<string, SummaryRow> }>()

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

export function getAgySqliteMode(): SqliteMode {
  return sqliteModeCache ?? 'none'
}

export async function probeAgySqliteMode(): Promise<SqliteMode> {
  if (sqliteModeCache !== null) return sqliteModeCache
  try {
    const mod = (await import('node:sqlite')) as { DatabaseSync?: NodeSqliteCtor }
    if (typeof mod?.DatabaseSync === 'function') {
      nodeSqliteCtorCache = mod.DatabaseSync
      sqliteModeCache = 'node:sqlite'
      return sqliteModeCache
    }
  } catch {
    // Fallback below
  }
  try {
    execFileSync('sqlite3', ['--version'], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] })
    sqliteModeCache = 'sqlite3-cli'
    return sqliteModeCache
  } catch {
    sqliteModeCache = 'none'
    return sqliteModeCache
  }
}

function parseWorkspaceUri(raw: string | null | undefined): string | null {
  if (!raw) return null
  let first = raw.trim()
  if (first.startsWith('[')) {
    try {
      const arr = JSON.parse(first) as unknown
      if (Array.isArray(arr) && typeof arr[0] === 'string') first = arr[0]
    } catch {
      return null
    }
  } else if (first.includes(',')) {
    first = first.split(',')[0].trim()
  }
  if (first.startsWith('file://')) {
    try {
      return decodeURIComponent(new URL(first).pathname)
    } catch {
      return first.slice('file://'.length)
    }
  }
  return first.startsWith('/') ? first : null
}

async function loadSummariesForDb(dbPath: string): Promise<Map<string, SummaryRow> | null> {
  let st: fs.Stats
  try {
    st = fs.statSync(dbPath)
  } catch {
    return null
  }
  const cached = dbSummaryCache.get(dbPath)
  if (cached && cached.mtimeMs === st.mtimeMs) return cached.rows

  const mode = await probeAgySqliteMode()
  if (mode === 'none') return null

  const sql = 'SELECT conversation_id, workspace_uris, parent_conversation_id FROM conversation_summaries'
  let rawRows: unknown[] = []
  try {
    if (mode === 'node:sqlite' && nodeSqliteCtorCache) {
      const db = new nodeSqliteCtorCache(dbPath, { readOnly: true })
      try {
        rawRows = db.prepare(sql).all()
      } finally {
        db.close()
      }
    } else if (mode === 'sqlite3-cli') {
      const out = execFileSync('sqlite3', ['-readonly', '-json', dbPath, sql], {
        encoding: 'utf8',
        timeout: 2000,
        maxBuffer: 4 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      if (out.trim()) rawRows = JSON.parse(out) as unknown[]
    }
  } catch {
    return null
  }

  const map = new Map<string, SummaryRow>()
  for (const r of rawRows) {
    if (!r || typeof r !== 'object') continue
    const rec = r as SummaryRow
    if (typeof rec.conversation_id === 'string' && rec.conversation_id) {
      map.set(rec.conversation_id, rec)
    }
  }
  dbSummaryCache.set(dbPath, { mtimeMs: st.mtimeMs, rows: map })
  return map
}

function measureBrainArtifactsBytes(brainConvDir: string): number {
  let total = 0
  let ents: fs.Dirent[]
  try {
    ents = fs.readdirSync(brainConvDir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const ent of ents) {
    if (ent.name === '.system_generated') continue
    const full = path.join(brainConvDir, ent.name)
    if (!ent.isFile()) continue
    try {
      total += fs.statSync(full).size
    } catch {
      // ignore disappearing files
    }
  }
  return total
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
  const artifactsBytes = brainConvDir ? measureBrainArtifactsBytes(brainConvDir) : 0

  const session: AgentSession = canAppend
    ? { ...prev!.session, models: [...prev!.session.models], transcriptBytes: stat.size, artifactsBytes }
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

  // Enrich cwd & parent_conversation_id from conversation_summaries.db when present
  if (agyHash && brainIdx >= 0) {
    const dbPath = path.join(filePath.slice(0, brainIdx), 'conversation_summaries.db')
    const summaries = await loadSummariesForDb(dbPath)
    const row = summaries?.get(convId)
    if (row) {
      const wsPath = parseWorkspaceUri(row.workspace_uris)
      if (wsPath) session.cwd = wsPath
      if (typeof row.parent_conversation_id === 'string' && row.parent_conversation_id) {
        session.parentSessionId = row.parent_conversation_id
      }
    }
  }

  const requests: RequestRecord[] = canAppend ? [...prev!.requests] : []
  const carry: AgyCarryState = canAppend ? { ...prev!.agyCarry! } : { lastTimestampMs: null, seq: 0 }
  const modelSet = new Set(session.models)
  let parseErrors = canAppend ? prev!.parseErrors : 0

  const readRes = await streamCompleteJsonlLines(filePath, startOffset, (o) => {
    const ts = parseTimestampMs(o.created_at ?? o.timestamp)
    if (ts !== null) {
      if (session.startedAt === null || ts < session.startedAt) session.startedAt = ts
      if (session.endedAt === null || ts > session.endedAt) session.endedAt = ts
    }

    if (o.type !== 'PLANNER_RESPONSE') {
      if (ts !== null) carry.lastTimestampMs = ts
      return
    }

    const model = typeof o.model === 'string' && o.model ? o.model : null
    if (model) modelSet.add(model)

    // Phase 0 G5: Agy `input_tokens` EXCLUDES `cache_read_tokens`.
    const inputTokens = num(o.input_tokens)
    const cacheReadTokens = num(o.cache_read_tokens)
    const outputTokens = num(o.output_tokens)
    if (inputTokens === 0 && cacheReadTokens === 0 && outputTokens === 0) {
      if (ts !== null) carry.lastTimestampMs = ts
      return
    }

    const reqTs = ts ?? carry.lastTimestampMs ?? stat.mtimeMs
    const rawDelta = carry.lastTimestampMs !== null && reqTs >= carry.lastTimestampMs ? reqTs - carry.lastTimestampMs : null
    const durationMs = rawDelta !== null && rawDelta > 0 ? Math.min(rawDelta, STEP_DELTA_CAP_MS) : null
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
      costUsd: null,
      costKind: 'unknown',
      durationMs,
      durationKind: 'step_delta',
      contextUsed: contextUsed > 0 ? contextUsed : null,
      summary: extractToolSummary(o.tool_calls),
    })
  })

  parseErrors += readRes.parseErrors
  session.models = [...modelSet]

  return {
    filePath,
    provider: 'agy',
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    byteOffset: readRes.nextOffset,
    session,
    requests,
    parseErrors,
    agyCarry: carry,
  }
}
