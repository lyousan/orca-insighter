/**
 * Shared lightweight extractors for Skill invocations, MCP tool calls,
 * and inter-agent flow events across Agy, Codex, and Pi streaming parsers.
 */
import type {
  SessionFlowEventRecord,
  SessionMcpCallRecord,
  SessionSkillCallRecord,
} from '../../../domain/model'

const MAX_SKILLS_PER_SESSION = 64
const MAX_MCP_TOOLS_PER_SESSION = 128
const MAX_FLOW_EVENTS_PER_SESSION = 60

const SKILL_PATH_RE = /(?:^|[/"'\s\\])(?:skills|plugins\/[^/"'\s]+\/skills)\/([a-zA-Z0-9._-]{1,64})\/SKILL\.md/gi
const SKILL_FALLBACK_PATH_RE = /\/([a-zA-Z0-9._-]{1,64})\/SKILL\.md/gi
const SKILL_NAME_TAG_RE = /<skill(?:\s[^>]*)?>(?:(?!<\/skill>)[\s\S])*?<name>\s*([a-zA-Z0-9._:-]{1,64})\s*<\/name>/gi
const SKILL_ATTR_TAG_RE = /<SKILL\b[^>]*\bname=["']([a-zA-Z0-9._:-]{1,64})["']/gi
const MENTION_RE = /(?:^|[\s([{"'`:,;!])@([a-z0-9][a-z0-9_-]{0,23})(?=$|[\s)\]}"'`:,;!?.,])/gi
const DONE_TAG_RE = /\[\s*done\s*\]/i

function cleanIdent(raw: unknown, maxLen = 64): string | null {
  if (typeof raw !== 'string') return null
  let s = raw.trim()
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    try {
      const parsed = JSON.parse(s)
      if (typeof parsed === 'string') s = parsed.trim()
    } catch {
      s = s.slice(1, -1).trim()
    }
  } else if (s.startsWith('"')) {
    // Handle truncated JSON-quoted strings from Agy compact transcripts (e.g. "\"@verifier [done]\\n...")
    s = s
      .slice(1)
      .replace(/\\r\\n|\\n/g, '\n')
      .replace(/\\t/g, ' ')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
      .trim()
  }
  s = s.slice(0, maxLen)
  return s.length > 0 ? s : null
}

function isValidSkillName(name: string): boolean {
  return name.length > 0 && /^[a-zA-Z0-9][a-zA-Z0-9._:-]*[a-zA-Z0-9]$|^[a-zA-Z0-9]$/.test(name)
}

/**
 * Parses MCP server and tool name from a tool call across Codex (`mcp__server__tool`),
 * Agy (`mcp_server_tool`, `call_mcp_tool`, `list_resources`, `read_resource`), and Pi.
 */
export function parseMcpInvocation(
  rawName: string | null | undefined,
  args?: Record<string, unknown> | null
): { server: string; tool: string } | null {
  if (!rawName || typeof rawName !== 'string') return null
  const name = rawName.trim()
  if (!name) return null

  if (name === 'call_mcp_tool') {
    const server = cleanIdent(args?.ServerName ?? args?.serverName ?? args?.server)
    const tool = cleanIdent(args?.ToolName ?? args?.toolName ?? args?.tool)
    if (server && tool) return { server, tool }
    return null
  }

  if (name === 'list_resources' || name === 'read_resource') {
    const server = cleanIdent(args?.ServerName ?? args?.serverName ?? args?.server)
    if (server) return { server, tool: name }
    return null
  }

  // Codex / Claude standard: mcp__<server>__<tool>
  if (name.startsWith('mcp__')) {
    const rest = name.slice(5)
    const sep = rest.indexOf('__')
    if (sep > 0 && sep + 2 < rest.length) {
      const server = cleanIdent(rest.slice(0, sep))
      const tool = cleanIdent(rest.slice(sep + 2))
      if (server && tool) return { server, tool }
    }
    return null
  }

  // Agy MCP tool convention: mcp_<server>_<tool> (e.g. mcp_agy-fast_fast_batch_search)
  if (name.startsWith('mcp_')) {
    const rest = name.slice(4)
    const dbl = rest.indexOf('__')
    if (dbl > 0 && dbl + 2 < rest.length) {
      const server = cleanIdent(rest.slice(0, dbl))
      const tool = cleanIdent(rest.slice(dbl + 2))
      if (server && tool) return { server, tool }
    }
    const sep = rest.indexOf('_')
    if (sep > 0 && sep + 1 < rest.length) {
      const server = cleanIdent(rest.slice(0, sep))
      const tool = cleanIdent(rest.slice(sep + 1))
      if (server && tool) return { server, tool }
    }
  }

  return null
}

/**
 * Extracts explicitly injected skill tags (`<skill><name>...</name></skill>` or `<SKILL name="...">`),
 * safely ignoring `<skills>` available-skill catalogs in system prompts.
 */
export function extractSkillTagsFromText(text: string): string[] {
  if (!text || (!text.includes('<skill') && !text.includes('<SKILL'))) return []
  const found: string[] = []
  const seen = new Set<string>()
  const add = (raw: string | undefined) => {
    if (!raw) return
    const clean = raw.trim().slice(0, 48)
    if (!isValidSkillName(clean) || seen.has(clean)) return
    seen.add(clean)
    found.push(clean)
  }

  SKILL_NAME_TAG_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = SKILL_NAME_TAG_RE.exec(text)) !== null) add(m[1])

  SKILL_ATTR_TAG_RE.lastIndex = 0
  while ((m = SKILL_ATTR_TAG_RE.exec(text)) !== null) add(m[1])

  return found
}

/**
 * Extracts skill names invoked via SKILL.md reads, <skill>/<SKILL> tags, or explicit skill tool calls.
 */
export function extractSkillNamesFromText(text: string): string[] {
  if (!text) return []
  const stripped = /<skills\b/i.test(text)
    ? text.replace(/<skills\b[^>]*>[\s\S]*?<\/skills>/gi, '')
    : text
  const found: string[] = []
  const seen = new Set<string>()
  const add = (raw: string | undefined) => {
    if (!raw) return
    const clean = raw.trim().slice(0, 48)
    if (!isValidSkillName(clean) || seen.has(clean)) return
    seen.add(clean)
    found.push(clean)
  }

  if (stripped.includes('SKILL.md') || stripped.includes('skill.md')) {
    SKILL_PATH_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = SKILL_PATH_RE.exec(stripped)) !== null) add(m[1])

    SKILL_FALLBACK_PATH_RE.lastIndex = 0
    while ((m = SKILL_FALLBACK_PATH_RE.exec(stripped)) !== null) add(m[1])
  }

  for (const tag of extractSkillTagsFromText(stripped)) add(tag)

  return found
}

export function extractSkillFromToolCall(
  toolName: string,
  argsTextOrObj: string | Record<string, unknown> | null | undefined
): string[] {
  const out = new Set<string>()
  const lower = toolName.toLowerCase()
  if (
    lower === 'skill' ||
    lower === 'load_skill' ||
    lower === 'use_skill' ||
    lower === 'read_skill'
  ) {
    if (argsTextOrObj && typeof argsTextOrObj === 'object') {
      const rec = argsTextOrObj as Record<string, unknown>
      const direct = cleanIdent(rec.skill ?? rec.name ?? rec.skillName, 48)
      if (direct && isValidSkillName(direct)) out.add(direct)
    } else if (typeof argsTextOrObj === 'string' && argsTextOrObj.trim()) {
      let matchedDirect = false
      const trimmed = argsTextOrObj.trim()
      if (trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(trimmed) as unknown
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const rec = parsed as Record<string, unknown>
            const direct = cleanIdent(rec.skill ?? rec.name ?? rec.skillName, 48)
            if (direct && isValidSkillName(direct)) {
              out.add(direct)
              matchedDirect = true
            }
          }
        } catch {
          // fall through to regex extraction for truncated/escaped JSONL payloads
        }
      }
      if (!matchedDirect) {
        const argFieldM = /"arguments"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(trimmed)
        let candidateStr = trimmed
        if (argFieldM) {
          try {
            const decoded = JSON.parse(`"${argFieldM[1]}"`)
            if (typeof decoded === 'string') candidateStr = decoded
          } catch {
            candidateStr = argFieldM[1].replace(/\\"/g, '"')
          }
        }
        const m = /"(?:skill|name|skillName)"\s*:\s*"([^"]{1,48})"/i.exec(candidateStr)
        if (m) {
          const direct = cleanIdent(m[1], 48)
          if (direct && isValidSkillName(direct)) out.add(direct)
        }
      }
    }
  }
  const text =
    typeof argsTextOrObj === 'string'
      ? argsTextOrObj
      : argsTextOrObj && typeof argsTextOrObj === 'object'
        ? JSON.stringify(argsTextOrObj)
        : ''
  if (text) {
    for (const s of extractSkillNamesFromText(text)) out.add(s)
  }
  return [...out]
}

export function cleanFlowSummary(raw: string, maxLen = 80): string {
  const oneLine = raw
    .replace(/\r?\n+/g, ' ')
    .replace(/^(?:@[a-z0-9][a-z0-9_-]{0,23}\s*)+/i, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (oneLine.length <= maxLen) return oneLine
  return oneLine.slice(0, maxLen - 1).trimEnd() + '…'
}

/**
 * Extracts inter-agent handoff/message events from a swarm `post_message` text.
 */
export function extractSwarmPostEvents(rawText: string, ts: number): SessionFlowEventRecord[] {
  const text = cleanIdent(rawText, 4_000)
  if (!text) return []
  const isDone = DONE_TAG_RE.test(text)
  const firstLine = text.split(/\r?\n/)[0] ?? text
  const leadingTargets: string[] = []
  const seen = new Set<string>()

  // Collect explicit @mentions (prioritize first line, fall back to full header chunk)
  const scanChunk = firstLine.length >= 4 ? firstLine : text.slice(0, 320)
  MENTION_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = MENTION_RE.exec(scanChunk)) !== null) {
    const name = m[1].toLowerCase()
    if (name === 'all' || seen.has(name)) continue
    seen.add(name)
    leadingTargets.push(name)
  }
  // If none on first line, scan the first 400 chars for any explicit @mention handoff
  if (leadingTargets.length === 0) {
    const bodyChunk = text.slice(0, 400)
    MENTION_RE.lastIndex = 0
    while ((m = MENTION_RE.exec(bodyChunk)) !== null) {
      const name = m[1].toLowerCase()
      if (name === 'all' || seen.has(name)) continue
      seen.add(name)
      leadingTargets.push(name)
      if (leadingTargets.length >= 3) break
    }
  }

  if (leadingTargets.length === 0) return []

  const startsWithMention = /^\s*@[a-z0-9][a-z0-9_-]{0,23}\b/i.test(text)
  const kind: 'handoff' | 'message' = startsWithMention || isDone ? 'handoff' : 'message'
  const summary = cleanFlowSummary(text, 80)

  return leadingTargets.map((targetName) => {
    const ev: SessionFlowEventRecord = {
      ts,
      targetName,
      kind,
      summary: summary || (isDone ? '[done]' : `@${targetName}`),
    }
    if (isDone) ev.isDone = true
    return ev
  })
}

export class SessionInvocationAccumulator {
  private readonly skills = new Map<string, SessionSkillCallRecord>()
  private readonly mcps = new Map<string, SessionMcpCallRecord>()
  private readonly flows: SessionFlowEventRecord[] = []

  constructor(initial?: {
    skillCalls?: readonly SessionSkillCallRecord[]
    mcpCalls?: readonly SessionMcpCallRecord[]
    flowEvents?: readonly SessionFlowEventRecord[]
  }) {
    if (initial?.skillCalls) {
      for (const s of initial.skillCalls) {
        this.skills.set(s.name, { ...s })
      }
    }
    if (initial?.mcpCalls) {
      for (const m of initial.mcpCalls) {
        this.mcps.set(`${m.server}/${m.tool}`, { ...m })
      }
    }
    if (initial?.flowEvents) {
      for (const ev of initial.flowEvents) {
        this.flows.push({ ...ev })
      }
    }
  }

  recordSkill(name: string, ts: number): void {
    const clean = name.trim().slice(0, 48)
    if (!clean) return
    const existing = this.skills.get(clean)
    if (existing) {
      existing.calls++
      if (ts > existing.lastUsedAt) existing.lastUsedAt = ts
      return
    }
    if (this.skills.size >= MAX_SKILLS_PER_SESSION) return
    this.skills.set(clean, { name: clean, calls: 1, lastUsedAt: ts })
  }

  recordMcp(server: string, tool: string, ts: number, isError = false): void {
    const s = server.trim().slice(0, 64)
    const t = tool.trim().slice(0, 64)
    if (!s || !t) return
    const key = `${s}/${t}`
    const existing = this.mcps.get(key)
    if (existing) {
      existing.calls++
      if (isError) existing.errors++
      if (ts > existing.lastUsedAt) existing.lastUsedAt = ts
      return
    }
    if (this.mcps.size >= MAX_MCP_TOOLS_PER_SESSION) return
    this.mcps.set(key, { server: s, tool: t, calls: 1, errors: isError ? 1 : 0, lastUsedAt: ts })
  }

  recordMcpError(server: string, tool: string, ts: number): void {
    const key = `${server.trim().slice(0, 64)}/${tool.trim().slice(0, 64)}`
    const existing = this.mcps.get(key)
    if (existing) {
      existing.errors++
      if (ts > existing.lastUsedAt) existing.lastUsedAt = ts
    }
  }

  recordFlow(ev: SessionFlowEventRecord): void {
    this.flows.push(ev)
    if (this.flows.length > MAX_FLOW_EVENTS_PER_SESSION) {
      this.flows.splice(0, this.flows.length - MAX_FLOW_EVENTS_PER_SESSION)
    }
  }

  export(): {
    skillCalls?: SessionSkillCallRecord[]
    mcpCalls?: SessionMcpCallRecord[]
    flowEvents?: SessionFlowEventRecord[]
  } {
    const out: {
      skillCalls?: SessionSkillCallRecord[]
      mcpCalls?: SessionMcpCallRecord[]
      flowEvents?: SessionFlowEventRecord[]
    } = {}
    if (this.skills.size > 0) {
      out.skillCalls = [...this.skills.values()].sort((a, b) => b.calls - a.calls || b.lastUsedAt - a.lastUsedAt)
    }
    if (this.mcps.size > 0) {
      out.mcpCalls = [...this.mcps.values()].sort((a, b) => b.calls - a.calls || b.lastUsedAt - a.lastUsedAt)
    }
    if (this.flows.length > 0) {
      out.flowEvents = [...this.flows]
    }
    return out
  }
}

export function formatFriendlyAction(toolName: string | null | undefined): string | null {
  if (!toolName || typeof toolName !== 'string') return null
  const name = toolName.trim()
  if (!name) return null
  if (name === 'swarm_wait') return 'Waiting on board'
  if (name === 'post_message') return 'Posting to board'
  if (name === 'read_board') return 'Reading board'
  if (name === 'run_command' || name === 'shell' || name === 'exec_command' || name === 'bash') return 'Running command'
  if (name === 'edit_file' || name === 'replace_file_content' || name === 'multi_replace_file_content' || name === 'apply_patch') return 'Editing files'
  if (name === 'write_file' || name === 'write_to_file') return 'Writing file'
  if (name === 'read_file' || name === 'view_file') return 'Reading files'
  if (name === 'invoke_subagent') return 'Spawning subagent'
  if (name === 'swarm') return 'Managing swarm'
  const mcp = parseMcpInvocation(name)
  if (mcp) return `MCP ${mcp.server}/${mcp.tool}`
  return name.slice(0, 48)
}
