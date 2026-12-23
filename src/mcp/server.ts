/**
 * Zero-dependency stdio JSON-RPC 2.0 MCP server for Orca Insighter.
 * Supports both MCP newline-delimited JSON and LSP Content-Length framing.
 * Strictly writes ONLY JSON-RPC frames to stdout.
 */
import type { AgentProvider, LinkConfidence, SessionStatus } from '../domain/model'
import type { PresetMode, RequestsSort, SessionsSort } from '../protocol'
import type { InsighterService } from '../cli/runtime'

export interface McpToolDef {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string }
}

const VALID_PROVIDERS = ['codex', 'agy', 'pi'] as const
const VALID_STATUSES = ['active', 'waiting', 'completed', 'error'] as const
const VALID_CONFS = ['exact', 'inferred', 'unlinked'] as const

export const MCP_TOOLS: McpToolDef[] = [
  {
    name: 'insight_overview',
    description: 'Read normalized token/cache/time KPIs, rankings (agent/model/worktree/session), and filter options.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        scope: { type: 'string', enum: ['workspace', 'all'] },
        workspacePath: { type: 'string' },
        days: { type: 'integer', minimum: 1, maximum: 365 },
        agents: { type: 'array', items: { type: 'string', enum: [...VALID_PROVIDERS] } },
        model: { type: 'string' },
        worktree: { type: 'string' },
        sessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'insight_sessions',
    description: 'List Codex/Agy/Pi sessions with lifecycle status, link confidence, peak Context, curve, and filter counts.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        scope: { type: 'string', enum: ['workspace', 'all'] },
        workspacePath: { type: 'string' },
        days: { type: 'integer', minimum: 1, maximum: 365 },
        agents: { type: 'array', items: { type: 'string', enum: [...VALID_PROVIDERS] } },
        statuses: { type: 'array', items: { type: 'string', enum: [...VALID_STATUSES] } },
        confidences: { type: 'array', items: { type: 'string', enum: [...VALID_CONFS] } },
        model: { type: 'string' },
        worktree: { type: 'string' },
        sort: { type: 'string', enum: ['time_desc', 'tokens_desc', 'context_peak', 'requests_desc'] },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: 'insight_session_context',
    description: 'Analyze Magpie/SpaceSniffer-style Context breakdown (prompts, tool defs, rules, skills, tool I/O, conversation, reasoning, top tools, compactions) for one session without returning raw prose.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        provider: { type: 'string', enum: [...VALID_PROVIDERS] },
        days: { type: 'integer', minimum: 1, maximum: 365 },
      },
    },
  },
  {
    name: 'insight_runs',
    description: 'List Orca orchestration Runs with worker and exact/inferred/unlinked link counts.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        scope: { type: 'string', enum: ['workspace', 'all'] },
        workspacePath: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        force: { type: 'boolean' },
      },
    },
  },
  {
    name: 'insight_run_retro',
    description: 'Fetch an orchestration Run retrospective (summary, role/ticket matrix, review/rework stats, top latency bottlenecks, gates). Returns compact payload by default; set includeGraph=true for full Tree & Timeline.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['runId'],
      properties: {
        runId: { type: 'string' },
        presetMode: { type: 'string', enum: ['auto', 'bodapi', 'off'] },
        confidences: { type: 'array', items: { type: 'string', enum: [...VALID_CONFS] } },
        includeGraph: { type: 'boolean' },
        force: { type: 'boolean' },
      },
    },
  },
  {
    name: 'insight_requests',
    description: 'Query cursor-paginated per-request metrics (tokens, cache hit rate, duration, context delta).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        scope: { type: 'string', enum: ['workspace', 'all'] },
        workspacePath: { type: 'string' },
        days: { type: 'integer', minimum: 1, maximum: 365 },
        agents: { type: 'array', items: { type: 'string', enum: [...VALID_PROVIDERS] } },
        model: { type: 'string' },
        worktree: { type: 'string' },
        sessionId: { type: 'string' },
        sessionIds: { type: 'array', items: { type: 'string' } },
        sort: { type: 'string', enum: ['time_desc', 'tokens_desc', 'duration_desc', 'context_spike'] },
        cursor: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: 'insight_worktree_space',
    description: 'Inspect Git diff stats and optional 2-level workspace disk space distribution (du -d 2 -k).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspacePath: { type: 'string' },
        includeDisk: { type: 'boolean' },
        force: { type: 'boolean' },
      },
    },
  },
]

function asRec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

function asStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function asNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function asBool(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined
}

function asEnumArr<T extends string>(v: unknown, allowed: readonly T[]): T[] | undefined {
  if (!Array.isArray(v)) return undefined
  const out = v.filter((x): x is T => typeof x === 'string' && allowed.includes(x as T))
  return out.length > 0 ? out : undefined
}

export function createMcpDispatcher(service: InsighterService) {
  async function dispatchTool(name: string, argsRaw: unknown): Promise<unknown> {
    const args = asRec(argsRaw)
    switch (name) {
      case 'insight_overview':
        return service.getOverview({
          scope: args.scope === 'workspace' || args.scope === 'all' ? args.scope : undefined,
          workspacePath: asStr(args.workspacePath),
          days: asNum(args.days),
          agents: asEnumArr<AgentProvider>(args.agents, VALID_PROVIDERS),
          model: asStr(args.model) ?? null,
          worktree: asStr(args.worktree) ?? null,
          sessionId: asStr(args.sessionId) ?? null,
        })
      case 'insight_sessions':
        return service.getSessions({
          scope: args.scope === 'workspace' || args.scope === 'all' ? args.scope : undefined,
          workspacePath: asStr(args.workspacePath),
          days: asNum(args.days),
          agents: asEnumArr<AgentProvider>(args.agents, VALID_PROVIDERS),
          statuses: asEnumArr<SessionStatus>(args.statuses, VALID_STATUSES),
          confidences: asEnumArr<LinkConfidence>(args.confidences, VALID_CONFS),
          model: asStr(args.model) ?? null,
          worktree: asStr(args.worktree) ?? null,
          sort: asStr(args.sort) as SessionsSort | undefined,
          limit: asNum(args.limit),
        })
      case 'insight_session_context': {
        const sessionId = asStr(args.sessionId)
        if (!sessionId) throw new Error('sessionId is required')
        const providerRaw = asStr(args.provider)
        const provider =
          providerRaw === 'codex' || providerRaw === 'agy' || providerRaw === 'pi' ? providerRaw : undefined
        return service.getSessionContext({
          sessionId,
          provider,
          days: asNum(args.days),
        })
      }
      case 'insight_runs':
        return service.getRuns({
          scope: args.scope === 'workspace' || args.scope === 'all' ? args.scope : undefined,
          workspacePath: asStr(args.workspacePath),
          limit: asNum(args.limit),
          force: asBool(args.force),
        })
      case 'insight_run_retro': {
        const runId = asStr(args.runId)
        if (!runId) throw new Error('runId is required')
        const pmRaw = asStr(args.presetMode)
        const presetMode: PresetMode =
          pmRaw === 'bodapi' || pmRaw === 'off' ? pmRaw : 'auto'
        return service.getRunGraph({
          runId,
          presetMode,
          confidences: asEnumArr<LinkConfidence>(args.confidences, VALID_CONFS),
          includeGraph: args.includeGraph === true,
          force: asBool(args.force),
        })
      }
      case 'insight_requests': {
        const sessionIds = Array.isArray(args.sessionIds)
          ? args.sessionIds.filter((s): s is string => typeof s === 'string' && s.length > 0)
          : undefined
        return service.getRequests({
          scope: args.scope === 'workspace' || args.scope === 'all' ? args.scope : undefined,
          workspacePath: asStr(args.workspacePath),
          days: asNum(args.days),
          agents: asEnumArr<AgentProvider>(args.agents, VALID_PROVIDERS),
          model: asStr(args.model) ?? null,
          worktree: asStr(args.worktree) ?? null,
          sessionId: asStr(args.sessionId) ?? null,
          sessionIds,
          sort: asStr(args.sort) as RequestsSort | undefined,
          cursor: asStr(args.cursor) ?? null,
          limit: asNum(args.limit),
        })
      }
      case 'insight_worktree_space':
        return service.getWorktreeSpace({
          workspacePath: asStr(args.workspacePath),
          includeDisk: asBool(args.includeDisk),
          force: asBool(args.force),
        })
      default:
        throw new Error(`Unknown tool: ${name}`)
    }
  }

  async function handleMessage(msg: unknown): Promise<JsonRpcResponse | null> {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      }
    }
    const req = msg as JsonRpcRequest
    const hasId = req.id !== undefined
    const id = req.id ?? null
    const method = typeof req.method === 'string' ? req.method : ''

    // Notifications (no id) require no reply
    if (!hasId) return null

    if (method === 'initialize') {
      const p = asRec(req.params)
      const protocolVersion =
        typeof p.protocolVersion === 'string' && p.protocolVersion ? p.protocolVersion : '2024-11-05'
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'orca-insighter', version: '0.1.1' },
        },
      }
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} }
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } }
    }
    if (method === 'tools/call') {
      const p = asRec(req.params)
      const toolName = typeof p.name === 'string' ? p.name : ''
      try {
        const result = await dispatchTool(toolName, p.arguments)
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            isError: false,
          },
        }
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
            isError: true,
          },
        }
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    }
  }

  return { handleMessage }
}

export function startStdioMcpServer(
  service: InsighterService,
  io?: { input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream }
): { close(): void } {
  const input = io?.input ?? process.stdin
  const output = io?.output ?? process.stdout
  const dispatcher = createMcpDispatcher(service)

  let buf = Buffer.alloc(0)
  let detectedFraming: 'ndjson' | 'content-length' = 'ndjson'
  let chain: Promise<void> = Promise.resolve()

  const writeResponse = (res: JsonRpcResponse, mode: 'ndjson' | 'content-length') => {
    const json = JSON.stringify(res)
    if (mode === 'content-length') {
      const body = Buffer.from(json, 'utf8')
      output.write(`Content-Length: ${body.length}\r\n\r\n`)
      output.write(body)
    } else {
      output.write(json + '\n')
    }
  }

  const enqueuePayload = (rawJson: string, mode: 'ndjson' | 'content-length') => {
    chain = chain.then(async () => {
      let parsed: unknown
      try {
        parsed = JSON.parse(rawJson)
      } catch {
        writeResponse(
          { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
          mode
        )
        return
      }
      const res = await dispatcher.handleMessage(parsed)
      if (res !== null) writeResponse(res, mode)
    })
  }

  const drain = () => {
    while (buf.length > 0) {
      // Skip leading blank CR/LF between newline-delimited frames
      let start = 0
      while (start < buf.length && (buf[start] === 0x0d || buf[start] === 0x0a)) start++
      if (start > 0) buf = buf.subarray(start)
      if (buf.length === 0) break

      // Detect LSP Content-Length header framing
      const headPreview = buf.subarray(0, Math.min(buf.length, 32)).toString('ascii')
      if (/^Content-Length:/i.test(headPreview)) {
        let sepIdx = buf.indexOf('\r\n\r\n')
        let sepLen = 4
        if (sepIdx === -1) {
          sepIdx = buf.indexOf('\n\n')
          sepLen = 2
        }
        if (sepIdx === -1) return // wait for full header
        const headerText = buf.subarray(0, sepIdx).toString('ascii')
        const lenMatch = headerText.match(/Content-Length:\s*(\d+)/i)
        if (!lenMatch) {
          buf = buf.subarray(sepIdx + sepLen)
          continue
        }
        const bodyLen = Number(lenMatch[1])
        const frameEnd = sepIdx + sepLen + bodyLen
        if (buf.length < frameEnd) return // wait for full body
        detectedFraming = 'content-length'
        const bodyStr = buf.subarray(sepIdx + sepLen, frameEnd).toString('utf8')
        buf = buf.subarray(frameEnd)
        enqueuePayload(bodyStr, detectedFraming)
        continue
      }

      // Default MCP newline-delimited JSON framing
      const nlIdx = buf.indexOf(0x0a)
      if (nlIdx === -1) return // wait for newline
      const lineStr = buf.subarray(0, nlIdx).toString('utf8').replace(/\r$/, '').trim()
      buf = buf.subarray(nlIdx + 1)
      if (!lineStr) continue
      detectedFraming = 'ndjson'
      enqueuePayload(lineStr, detectedFraming)
    }
  }

  const onData = (chunk: Buffer | string) => {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
    buf = buf.length > 0 ? Buffer.concat([buf, b]) : b
    drain()
  }

  input.on('data', onData)
  return {
    close() {
      input.off('data', onData)
    },
  }
}
