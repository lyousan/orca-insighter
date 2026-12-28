/**
 * On-demand Magpie/SpaceSniffer-style Context distribution analyzer for Codex, Pi, and Agy sessions.
 * Streams a single JSONL session file and emits ONLY aggregated token counts, percentages,
 * tool names, section keys, and short skill names — never raw user prose or file contents.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import type {
  ContextCategoryDto,
  ContextCategoryKey,
  ContextSubItemDto,
  ContextToolUsageDto,
  SessionContextBreakdownResponse,
} from '../protocol'
import { streamCompleteJsonlLines } from '../worker/collectors/parsers/jsonl-stream'
import type { ParsedSessionFile } from './model'

const MAX_FULL_TRANSCRIPT_BYTES = 15 * 1024 * 1024
const MAX_TOP_TOOLS = 6
const MAX_CATEGORY_CHILDREN = 8
const MAX_LOADED_SKILLS = 20
const MAX_PENDING_MAP = 500
const COMPACTION_RATIO = 0.65
const COMPACTION_MIN_DROP = 15_000
const COMPACTION_MIN_PREV = 30_000

function isCompactionDrop(prev: number, cur: number): boolean {
  return prev >= COMPACTION_MIN_PREV && cur <= prev * COMPACTION_RATIO && prev - cur >= COMPACTION_MIN_DROP
}

const CATEGORY_ORDER: readonly ContextCategoryKey[] = [
  'system_prompt',
  'tool_defs',
  'project_rules',
  'skills',
  'tool_io',
  'conversation',
  'reasoning',
]

const RULE_FILE_RE = /AGENTS\.md|CLAUDE\.md|AGENTS\.local\.md|\.cursorrules|copilot-instructions\.md|\/rules\//i
const SKILL_PATH_RE = /(?:^|[/"'\s\\])(?:skills|plugins\/[^/"'\s]+\/skills)\/([a-zA-Z0-9._-]{1,64})\/SKILL\.md/gi
const SKILL_FALLBACK_PATH_RE = /\/([a-zA-Z0-9._-]{1,64})\/SKILL\.md/gi
const SKILL_NAME_TAG_RE = /<skill\b[\s\S]*?<name>([^<]{1,64})<\/name>/gi
const SECTION_SKILL_NAME_RE = /(?:<name>\s*([a-zA-Z0-9._:-]{1,64})\s*<\/name>|^\s*-\s*([a-zA-Z0-9._:-]{1,48})\s*(?:\(|:))/gm

type ToolAttrCategory = 'skills' | 'project_rules' | 'tool_io'

interface ToolAttr {
  toolName: string
  category: ToolAttrCategory
  skillName: string | null
}

interface ToolStat {
  calls: number
  tokens: number
}

interface SubAcc {
  label: string
  tokens: number
  detail: string | null
  isMcp: boolean
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

export function estimateTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  let other = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (
      (c >= 0x2e80 && c <= 0x9fff) ||
      (c >= 0xac00 && c <= 0xd7af) ||
      (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xff00 && c <= 0xffef)
    ) {
      cjk++
    } else {
      other++
    }
  }
  return Math.round(cjk * 0.67 + other / 3.8)
}

function extractSkillNames(text: string, out: Set<string>, allowBullet = false): string | null {
  if (!text) return null
  let firstFound: string | null = null
  const add = (raw: string | undefined) => {
    if (!raw) return
    const clean = raw.trim().slice(0, 48)
    if (!clean || !/^[a-zA-Z0-9._:-]+$/.test(clean)) return
    if (firstFound === null) firstFound = clean
    if (out.size < MAX_LOADED_SKILLS) out.add(clean)
  }
  SKILL_NAME_TAG_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = SKILL_NAME_TAG_RE.exec(text)) !== null) add(m[1])

  SKILL_PATH_RE.lastIndex = 0
  while ((m = SKILL_PATH_RE.exec(text)) !== null) add(m[1])

  SKILL_FALLBACK_PATH_RE.lastIndex = 0
  while ((m = SKILL_FALLBACK_PATH_RE.exec(text)) !== null) add(m[1])

  if (allowBullet) {
    SECTION_SKILL_NAME_RE.lastIndex = 0
    while ((m = SECTION_SKILL_NAME_RE.exec(text)) !== null) add(m[1] || m[2])
  }
  return firstFound
}

function classifyToolInput(toolName: string, inputText: string, skills: Set<string>): ToolAttr {
  if (/SKILL\.md/i.test(inputText)) {
    const skillName = extractSkillNames(inputText, skills)
    return { toolName, category: 'skills', skillName }
  }
  if (RULE_FILE_RE.test(inputText)) {
    return { toolName, category: 'project_rules', skillName: null }
  }
  return { toolName, category: 'tool_io', skillName: null }
}

function extractXmlSpanTokens(
  text: string,
  tagName: string
): { extracted: string[]; tokens: number; remainder: string } {
  const re = new RegExp(`<${tagName}\\b[^>]*>[\\s\\S]*?<\\/${tagName}>`, 'gi')
  const extracted: string[] = []
  let tokens = 0
  const remainder = text.replace(re, (match) => {
    extracted.push(match)
    tokens += estimateTokens(match)
    return ''
  })
  return { extracted, tokens, remainder }
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const rec = block as Record<string, unknown>
    if (typeof rec.text === 'string') out += (out ? '\n' : '') + rec.text
  }
  return out
}

function zeroBuckets(): Record<ContextCategoryKey, number> {
  return {
    system_prompt: 0,
    tool_defs: 0,
    project_rules: 0,
    skills: 0,
    tool_io: 0,
    conversation: 0,
    reasoning: 0,
  }
}

function zeroSubMaps(): Record<ContextCategoryKey, Map<string, SubAcc>> {
  return {
    system_prompt: new Map(),
    tool_defs: new Map(),
    project_rules: new Map(),
    skills: new Map(),
    tool_io: new Map(),
    conversation: new Map(),
    reasoning: new Map(),
  }
}

function friendlyPiSectionLabel(secKey: string): string {
  if (secKey === 'preamble') return '前言指令'
  if (secKey === 'docs') return '文档说明'
  if (secKey === 'model') return '模型信息'
  if (secKey === 'cwd') return '工作目录'
  return secKey.slice(0, 32)
}

function categoryLabel(key: ContextCategoryKey, provider: ParsedSessionFile['provider'], hasUnloggedBase: boolean): string {
  if (key === 'system_prompt') {
    return provider === 'agy' && hasUnloggedBase ? 'Agent 提示词与工具定义（基线）' : 'Agent 提示词'
  }
  if (key === 'tool_defs') return '工具定义与基线'
  if (key === 'project_rules') return '项目规则 (AGENTS/CLAUDE)'
  if (key === 'skills') return 'Skills 指令与加载'
  if (key === 'tool_io') return '工具调用与输出'
  if (key === 'conversation') return '会话内容'
  return '思考过程'
}

function isMcpTool(name: string): boolean {
  return name.startsWith('mcp_') || name.startsWith('mcp__')
}

async function resolveAgyAnalysisPath(filePath: string): Promise<{ path: string; usedFull: boolean }> {
  if (path.basename(filePath) === 'transcript.jsonl') {
    const fullPath = path.join(path.dirname(filePath), 'transcript_full.jsonl')
    try {
      const st = await fs.stat(fullPath)
      if (st.isFile() && st.size <= MAX_FULL_TRANSCRIPT_BYTES) {
        return { path: fullPath, usedFull: true }
      }
    } catch {
      // Fallback to transcript.jsonl
    }
  }
  return { path: filePath, usedFull: false }
}

function addSubAcc(
  map: Map<string, SubAcc>,
  subKey: string,
  label: string,
  tokens: number,
  opts?: { detail?: string | null; isMcp?: boolean }
): void {
  if (tokens <= 0) return
  let entry = map.get(subKey)
  if (!entry) {
    entry = {
      label: label.slice(0, 64) || subKey,
      tokens: 0,
      detail: opts?.detail ?? null,
      isMcp: Boolean(opts?.isMcp),
    }
    map.set(subKey, entry)
  }
  entry.tokens += tokens
  if (opts?.detail) entry.detail = opts.detail
  if (opts?.isMcp) entry.isMcp = true
}

export async function analyzeSessionContext(
  file: ParsedSessionFile,
  nowMs = Date.now()
): Promise<SessionContextBreakdownResponse> {
  const staticB = zeroBuckets()
  const dynB = zeroBuckets()
  const staticSubs = zeroSubMaps()
  const dynSubs = zeroSubMaps()
  const toolStats = new Map<string, ToolStat>()
  const loadedSkills = new Set<string>()
  const callAttrMap = new Map<string, ToolAttr>()
  const agyPendingQueue: ToolAttr[] = []

  let firstCtx: number | null = null
  let lastCtx: number | null = null
  let peakCtx: number | null = null
  let prevCtx: number | null = null
  let contextWindow: number | null = file.session.contextWindow ?? null
  let turn1MeasuredEst = 0
  let seenFirstCtx = false
  let compactionCount = 0
  let toolDefCount: number | null = null
  let hasCodexSkillIndex = false
  let hasPiSkillSection = false
  let usedAgyFull = false
  let toolCallCount = 0

  const addStatic = (
    key: ContextCategoryKey,
    tokens: number,
    sub?: { key: string; label: string; detail?: string | null; isMcp?: boolean }
  ) => {
    if (tokens <= 0) return
    staticB[key] += tokens
    if (sub) addSubAcc(staticSubs[key], sub.key, sub.label, tokens, sub)
    if (!seenFirstCtx) turn1MeasuredEst += tokens
  }

  const addDyn = (
    key: ContextCategoryKey,
    tokens: number,
    sub?: { key: string; label: string; detail?: string | null; isMcp?: boolean }
  ) => {
    if (tokens <= 0) return
    dynB[key] += tokens
    if (sub) addSubAcc(dynSubs[key], sub.key, sub.label, tokens, sub)
    if (!seenFirstCtx) turn1MeasuredEst += tokens
  }

  const recordTool = (name: string, tokens: number, isCall: boolean) => {
    const cleanName = name.trim().slice(0, 64) || 'tool'
    let st = toolStats.get(cleanName)
    if (!st) {
      st = { calls: 0, tokens: 0 }
      toolStats.set(cleanName, st)
    }
    if (isCall) st.calls++
    st.tokens += Math.max(0, tokens)
  }

  const subForTool = (attr: ToolAttr): { key: string; label: string; detail?: string | null; isMcp?: boolean } => {
    if (attr.category === 'skills') {
      return attr.skillName
        ? { key: `skill:${attr.skillName}`, label: attr.skillName, detail: `通过 ${attr.toolName} 加载` }
        : { key: 'skill_file', label: 'SKILL.md 读取', detail: `通过 ${attr.toolName} 加载` }
    }
    if (attr.category === 'project_rules') {
      return { key: 'rule_files', label: '读取规则文件', detail: `通过 ${attr.toolName} 读取` }
    }
    const clean = attr.toolName.trim().slice(0, 64) || 'tool'
    return { key: `tool:${clean}`, label: clean, isMcp: isMcpTool(clean) }
  }

  const rememberCallAttr = (callId: string, attr: ToolAttr) => {
    if (!callId) return
    callAttrMap.set(callId, attr)
    while (callAttrMap.size > MAX_PENDING_MAP) {
      const oldest = callAttrMap.keys().next().value
      if (oldest === undefined) break
      callAttrMap.delete(oldest)
    }
  }

  const observeReportedCtx = (curCtx: number) => {
    if (curCtx <= 0) return
    if (firstCtx === null) {
      firstCtx = curCtx
      seenFirstCtx = true
    }
    if (peakCtx === null || curCtx > peakCtx) peakCtx = curCtx
    if (prevCtx !== null && isCompactionDrop(prevCtx, curCtx)) {
      compactionCount++
      for (const k of CATEGORY_ORDER) {
        dynB[k] = 0
        dynSubs[k].clear()
      }
      toolStats.clear()
      toolCallCount = 0
    }
    prevCtx = curCtx
    lastCtx = curCtx
  }

  let targetPath = file.filePath
  if (file.provider === 'agy') {
    const resolved = await resolveAgyAnalysisPath(file.filePath)
    targetPath = resolved.path
    usedAgyFull = resolved.usedFull
  }

  try {
    await streamCompleteJsonlLines(targetPath, 0, (o) => {
      if (file.provider === 'codex') {
        const type = typeof o.type === 'string' ? o.type : ''
        const p = asObj(o.payload)
        if (!p) return

        if (type === 'session_meta') {
          if (typeof p.context_window === 'number' && p.context_window > 0) contextWindow = p.context_window
          if (p.base_instructions) {
            const bi =
              typeof p.base_instructions === 'string'
                ? p.base_instructions
                : JSON.stringify(p.base_instructions)
            addStatic('system_prompt', estimateTokens(bi), {
              key: 'base_instructions',
              label: '基础系统指令',
            })
          }
          return
        }

        if (type === 'event_msg' && p.type === 'token_count') {
          const info = asObj(p.info)
          if (!info) return
          if (typeof info.model_context_window === 'number' && info.model_context_window > 0) {
            contextWindow = info.model_context_window
          }
          const last = asObj(info.last_token_usage)
          if (last) observeReportedCtx(num(last.input_tokens))
          return
        }

        if (type === 'response_item') {
          const pt = typeof p.type === 'string' ? p.type : ''
          if (pt === 'message') {
            const role = typeof p.role === 'string' ? p.role : ''
            let txt = contentToText(p.content)
            if (role === 'developer') {
              const sk = extractXmlSpanTokens(txt, 'skills_instructions')
              if (sk.tokens > 0) {
                hasCodexSkillIndex = true
                addStatic('skills', sk.tokens, { key: 'skill_catalog', label: '技能索引目录' })
                for (const s of sk.extracted) extractSkillNames(s, loadedSkills, false)
              }
              txt = sk.remainder

              const tl = extractXmlSpanTokens(txt, 'tools')
              if (tl.tokens > 0) {
                addStatic('tool_defs', tl.tokens, { key: 'tools_tag', label: '内置工具说明' })
              }
              txt = tl.remainder

              const ap = extractXmlSpanTokens(txt, 'apps_instructions')
              if (ap.tokens > 0) {
                addStatic('tool_defs', ap.tokens, { key: 'apps_instructions', label: '应用/扩展说明' })
              }
              txt = ap.remainder

              const ins = extractXmlSpanTokens(txt, 'INSTRUCTIONS')
              if (ins.tokens > 0) {
                addStatic('project_rules', ins.tokens, { key: 'instructions_tag', label: '项目规则' })
              }
              txt = ins.remainder

              const rem = txt.trim()
              if (rem) {
                addStatic('system_prompt', estimateTokens(rem), {
                  key: 'developer_prompt',
                  label: 'Developer 指令',
                })
              }
            } else if (role === 'user') {
              const sk = extractXmlSpanTokens(txt, 'skill')
              if (sk.tokens > 0) {
                for (const s of sk.extracted) {
                  const sName = extractSkillNames(s, loadedSkills, false)
                  addDyn('skills', estimateTokens(s), sName
                    ? { key: `skill:${sName}`, label: sName, detail: '内联技能注入' }
                    : { key: 'skill_block', label: '<skill> 注入' })
                }
              }
              txt = sk.remainder

              const ins = extractXmlSpanTokens(txt, 'INSTRUCTIONS')
              if (ins.tokens > 0) {
                const sub = { key: 'instructions_tag', label: '项目规则' }
                if (!seenFirstCtx) addStatic('project_rules', ins.tokens, sub)
                else addDyn('project_rules', ins.tokens, sub)
              }
              txt = ins.remainder

              const env = extractXmlSpanTokens(txt, 'environment_context')
              if (env.tokens > 0) {
                const sub = { key: 'environment_context', label: '环境上下文' }
                if (!seenFirstCtx) addStatic('system_prompt', env.tokens, sub)
                else addDyn('system_prompt', env.tokens, sub)
              }
              txt = env.remainder

              const rem = txt.trim()
              if (rem) {
                addDyn('conversation', estimateTokens(rem), { key: 'user_msg', label: '用户消息' })
              }
            } else if (role === 'assistant') {
              addDyn('conversation', estimateTokens(txt), { key: 'assistant_msg', label: '助手回复' })
            }
          } else if (pt === 'custom_tool_call' || pt === 'function_call') {
            const toolName = typeof p.name === 'string' && p.name ? p.name : 'tool'
            const callId = typeof p.call_id === 'string' ? p.call_id : ''
            const inpStr =
              typeof p.input === 'string'
                ? p.input
                : typeof p.arguments === 'string'
                  ? p.arguments
                  : JSON.stringify(p.input ?? p.arguments ?? '')
            const attr = classifyToolInput(toolName, inpStr, loadedSkills)
            rememberCallAttr(callId, attr)
            const tok = estimateTokens(toolName + ' ' + inpStr)
            toolCallCount++
            addDyn(attr.category, tok, subForTool(attr))
            recordTool(toolName, tok, true)
          } else if (pt === 'custom_tool_call_output' || pt === 'function_call_output') {
            const callId = typeof p.call_id === 'string' ? p.call_id : ''
            const outStr = typeof p.output === 'string' ? p.output : JSON.stringify(p.output ?? '')
            const attr = callAttrMap.get(callId) ?? { toolName: 'tool_output', category: 'tool_io', skillName: null }
            const tok = estimateTokens(outStr)
            addDyn(attr.category, tok, subForTool(attr))
            recordTool(attr.toolName, tok, false)
          } else if (pt === 'reasoning') {
            const sumStr = typeof p.summary === 'string' ? p.summary : JSON.stringify(p.summary ?? '')
            addDyn('reasoning', estimateTokens(sumStr))
          }
        }
        return
      }

      if (file.provider === 'pi') {
        if (o.type !== 'message') return
        const msg = asObj(o.message)
        if (!msg) return
        const role = typeof msg.role === 'string' ? msg.role : ''

        if (role === 'system') {
          if (typeof msg.toolsAdded === 'number' && Number.isFinite(msg.toolsAdded)) {
            toolDefCount = msg.toolsAdded
          } else if (Array.isArray(msg.toolsAdded)) {
            toolDefCount = msg.toolsAdded.length
          }
          const sections = asObj(msg.sections)
          if (sections) {
            for (const [secKey, secVal] of Object.entries(sections)) {
              const secStr = typeof secVal === 'string' ? secVal : JSON.stringify(secVal ?? '')
              const tok = estimateTokens(secStr)
              if (secKey === 'skills') {
                hasPiSkillSection = true
                addStatic('skills', tok, { key: 'skill_catalog', label: '技能索引目录' })
                extractSkillNames(secStr, loadedSkills, true)
              } else if (secKey === 'tools') {
                addStatic('tool_defs', tok, { key: 'tools_section', label: '工具说明文本' })
              } else if (secKey === 'project_context') {
                addStatic('project_rules', tok, { key: 'project_context', label: '项目上下文' })
              } else if (secKey === 'rules') {
                addStatic('project_rules', tok, { key: 'rules_section', label: '规则集' })
              } else {
                addStatic('system_prompt', tok, {
                  key: `sec:${secKey}`,
                  label: friendlyPiSectionLabel(secKey),
                })
              }
            }
          } else if (msg.content) {
            const sysStr = typeof msg.content === 'string' ? msg.content : contentToText(msg.content)
            addStatic('system_prompt', estimateTokens(sysStr), { key: 'system_text', label: '基础系统指令' })
          }
          return
        }

        if (role === 'user') {
          const txt = typeof msg.content === 'string' ? msg.content : contentToText(msg.content)
          addDyn('conversation', estimateTokens(txt), { key: 'user_msg', label: '用户消息' })
          return
        }

        if (role === 'assistant') {
          const usage = asObj(msg.usage)
          if (usage) {
            observeReportedCtx(num(usage.input) + num(usage.cacheRead) + num(usage.cacheWrite))
          }
          const blocks = Array.isArray(msg.content) ? msg.content : []
          for (const blk of blocks) {
            const b = asObj(blk)
            if (!b) continue
            const bt = typeof b.type === 'string' ? b.type : ''
            if (bt === 'text') {
              addDyn('conversation', estimateTokens(typeof b.text === 'string' ? b.text : ''), {
                key: 'assistant_msg',
                label: '助手回复',
              })
            } else if (bt === 'thinking') {
              const th = typeof b.thinking === 'string' ? b.thinking : typeof b.text === 'string' ? b.text : ''
              addDyn('reasoning', estimateTokens(th))
            } else if (bt === 'toolCall') {
              const toolName = typeof b.name === 'string' && b.name ? b.name : 'tool'
              const callId = typeof b.id === 'string' ? b.id : ''
              const argsStr = typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? '')
              const attr = classifyToolInput(toolName, argsStr, loadedSkills)
              rememberCallAttr(callId, attr)
              const tok = estimateTokens(toolName + ' ' + argsStr)
              toolCallCount++
              addDyn(attr.category, tok, subForTool(attr))
              recordTool(toolName, tok, true)
            }
          }
          return
        }

        if (role === 'toolResult') {
          const callId = typeof msg.toolCallId === 'string' ? msg.toolCallId : ''
          const fallbackName = typeof msg.toolName === 'string' && msg.toolName ? msg.toolName : 'toolResult'
          const attr = callAttrMap.get(callId) ?? { toolName: fallbackName, category: 'tool_io', skillName: null }
          const txt = typeof msg.content === 'string' ? msg.content : contentToText(msg.content)
          const tok = estimateTokens(txt)
          addDyn(attr.category, tok, subForTool(attr))
          recordTool(attr.toolName, tok, false)
        }
        return
      }

      // Antigravity (agy)
      const stepType = typeof o.type === 'string' ? o.type : ''
      if (stepType === 'SYSTEM_MESSAGE') {
        const txt = typeof o.content === 'string' ? o.content : ''
        const sub = { key: 'system_message', label: 'System 注入消息' }
        if (!seenFirstCtx) addStatic('system_prompt', estimateTokens(txt), sub)
        else addDyn('system_prompt', estimateTokens(txt), sub)
        return
      }
      if (stepType === 'USER_INPUT') {
        const txt = typeof o.content === 'string' ? o.content : ''
        addDyn('conversation', estimateTokens(txt), { key: 'user_msg', label: '用户消息' })
        return
      }
      if (stepType === 'PLANNER_RESPONSE') {
        observeReportedCtx(num(o.input_tokens) + num(o.cache_read_tokens))
        if (typeof o.thinking === 'string' && o.thinking) {
          addDyn('reasoning', estimateTokens(o.thinking))
        }
        const respTxt =
          typeof o.response === 'string'
            ? o.response
            : typeof o.content === 'string'
              ? o.content
              : typeof o.text === 'string'
                ? o.text
                : ''
        if (respTxt) addDyn('conversation', estimateTokens(respTxt), { key: 'assistant_msg', label: '助手回复' })
        if (Array.isArray(o.tool_calls)) {
          for (const tcRaw of o.tool_calls) {
            const tc = asObj(tcRaw)
            if (!tc) continue
            const toolName = typeof tc.name === 'string' && tc.name ? tc.name : 'tool'
            const argsStr = typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? '')
            const attr = classifyToolInput(toolName, argsStr, loadedSkills)
            agyPendingQueue.push(attr)
            if (agyPendingQueue.length > MAX_PENDING_MAP) agyPendingQueue.shift()
            const tok = estimateTokens(toolName + ' ' + argsStr)
            toolCallCount++
            addDyn(attr.category, tok, subForTool(attr))
            recordTool(toolName, tok, true)
          }
        }
        return
      }
      if (stepType === 'GENERIC') {
        const attr = agyPendingQueue.shift() ?? { toolName: 'tool_result', category: 'tool_io', skillName: null }
        const txt = typeof o.content === 'string' ? o.content : JSON.stringify(o.content ?? '')
        const tok = estimateTokens(txt)
        addDyn(attr.category, tok, subForTool(attr))
        recordTool(attr.toolName, tok, false)
      }
    })
  } catch {
    // Return best-effort breakdown from already-indexed session request metrics
  }

  if (lastCtx === null) {
    let prevFromReq = 0
    for (const r of file.requests) {
      const c = r.contextUsed ?? 0
      if (c <= 0) continue
      if (firstCtx === null) firstCtx = c
      if (peakCtx === null || c > peakCtx) peakCtx = c
      if (isCompactionDrop(prevFromReq, c)) {
        compactionCount++
      }
      lastCtx = c
      prevFromReq = c
    }
  }
  if (lastCtx === null && file.session.peakContextUsed && file.session.peakContextUsed > 0) {
    lastCtx = file.session.peakContextUsed
    peakCtx = file.session.peakContextUsed
  }

  // Baseline calibration: unlogged fixed prompt / tool schema overhead
  const unloggedBase = firstCtx !== null ? Math.max(0, firstCtx - turn1MeasuredEst) : 0
  if (unloggedBase > 0) {
    if (file.provider === 'agy') {
      staticB.system_prompt += unloggedBase
      addSubAcc(staticSubs.system_prompt, 'agy_baseline', '系统提示词与工具 Schema 基线', unloggedBase, {
        detail: '由首轮实际 Context 减去已记录文本反推',
      })
    } else {
      staticB.tool_defs += unloggedBase
      const schemaLbl =
        file.provider === 'pi' && toolDefCount !== null
          ? `${toolDefCount} 个工具 JSON Schema`
          : '未落盘工具 Schema 基线'
      addSubAcc(staticSubs.tool_defs, 'unlogged_schema', schemaLbl, unloggedBase, {
        detail: '由首轮实际 Context 差值反推',
      })
    }
  }

  const referenceCtx = lastCtx ?? peakCtx
  const finalB = zeroBuckets()
  let staticSum = 0
  let dynSum = 0
  for (const k of CATEGORY_ORDER) {
    staticSum += staticB[k]
    dynSum += dynB[k]
  }
  const rawTotal = staticSum + dynSum

  let calibrationMode: SessionContextBreakdownResponse['calibrationMode'] = 'char_estimate_only'
  let stScale = 1
  let dynScale = 1
  if (referenceCtx !== null && referenceCtx > 0 && rawTotal > 0) {
    calibrationMode = 'anchored_to_reported_ctx'
    if (staticSum < referenceCtx) {
      const targetDyn = referenceCtx - staticSum
      dynScale = dynSum > 0 ? targetDyn / dynSum : 1
      for (const k of CATEGORY_ORDER) {
        finalB[k] = Math.round(staticB[k] + dynB[k] * dynScale)
      }
    } else {
      const allScale = referenceCtx / rawTotal
      stScale = allScale
      dynScale = allScale
      for (const k of CATEGORY_ORDER) {
        finalB[k] = Math.round((staticB[k] + dynB[k]) * allScale)
      }
    }
  } else {
    for (const k of CATEGORY_ORDER) {
      finalB[k] = Math.round(staticB[k] + dynB[k])
    }
  }

  let totalEstimatedTokens = 0
  for (const k of CATEGORY_ORDER) totalEstimatedTokens += finalB[k]
  const denom = Math.max(1, totalEstimatedTokens)

  const buildCategoryChildren = (k: ContextCategoryKey): ContextSubItemDto[] => {
    if (k === 'reasoning') return []
    const merged = new Map<string, { label: string; tokens: number; detail: string | null; isMcp: boolean }>()
    for (const [sk, acc] of staticSubs[k].entries()) {
      merged.set(sk, {
        label: acc.label,
        tokens: acc.tokens * stScale,
        detail: acc.detail,
        isMcp: acc.isMcp,
      })
    }
    for (const [sk, acc] of dynSubs[k].entries()) {
      const prev = merged.get(sk)
      if (prev) {
        prev.tokens += acc.tokens * dynScale
        if (acc.detail && !prev.detail) prev.detail = acc.detail
        if (acc.isMcp) prev.isMcp = true
      } else {
        merged.set(sk, {
          label: acc.label,
          tokens: acc.tokens * dynScale,
          detail: acc.detail,
          isMcp: acc.isMcp,
        })
      }
    }
    const items = [...merged.entries()]
      .map(([sk, v]) => {
        const tok = Math.round(v.tokens)
        let detail = v.detail
        if (k === 'tool_io' && sk.startsWith('tool:')) {
          const tName = sk.slice(5)
          const st = toolStats.get(tName)
          if (st) detail = `${st.calls} 次调用`
        }
        return {
          key: sk,
          label: v.label,
          tokens: tok,
          sharePct: Math.round((tok / denom) * 1000) / 10,
          detail,
          isMcp: v.isMcp,
        }
      })
      .filter((x) => x.tokens > 0)
      .sort((a, b) => b.tokens - a.tokens)

    if (items.length <= MAX_CATEGORY_CHILDREN) return items
    const kept = items.slice(0, MAX_CATEGORY_CHILDREN)
    const rest = items.slice(MAX_CATEGORY_CHILDREN)
    const remTok = rest.reduce((acc, x) => acc + x.tokens, 0)
    if (remTok > 0) {
      kept.push({
        key: 'other',
        label: k === 'tool_io' ? '其他工具' : '其他',
        tokens: remTok,
        sharePct: Math.round((remTok / denom) * 1000) / 10,
        detail: `${rest.length} 项合并`,
        isMcp: false,
      })
    }
    return kept
  }

  const categories: ContextCategoryDto[] = []
  for (const k of CATEGORY_ORDER) {
    const tokens = finalB[k]
    if (tokens <= 0) continue
    let detail: string | null = null
    if (k === 'tool_defs') {
      if (toolDefCount !== null) detail = `${toolDefCount} 个工具定义`
      else if (unloggedBase > 0) detail = `含未落盘 schema 基线 ~${unloggedBase.toLocaleString('en-US')} tok`
    } else if (k === 'system_prompt' && file.provider === 'agy' && unloggedBase > 0) {
      detail = '由首轮实际 Context 减去已记录文本反推'
    } else if (k === 'skills') {
      if (loadedSkills.size > 0) detail = `识别 ${loadedSkills.size} 个 Skill`
      else if (hasCodexSkillIndex || hasPiSkillSection) detail = '含技能索引说明'
    } else if (k === 'tool_io' && toolCallCount > 0) {
      detail = `${toolCallCount} 次工具调用`
    } else if (k === 'project_rules') {
      detail = 'AGENTS/CLAUDE 规则指令'
    }
    categories.push({
      key: k,
      label: categoryLabel(k, file.provider, unloggedBase > 0),
      tokens,
      sharePct: Math.round((tokens / denom) * 1000) / 10,
      detail,
      children: buildCategoryChildren(k),
    })
  }

  let totalToolTok = 0
  const scaledTools = [...toolStats.entries()].map(([name, st]) => {
    const scaled = Math.max(0, Math.round(st.tokens * dynScale))
    totalToolTok += scaled
    return { name, calls: st.calls, tokens: scaled, isMcp: isMcpTool(name) }
  })
  scaledTools.sort((a, b) => b.tokens - a.tokens || b.calls - a.calls)
  const toolDenom = Math.max(1, totalToolTok)
  const topTools: ContextToolUsageDto[] = scaledTools.slice(0, MAX_TOP_TOOLS).map((t) => ({
    name: t.name,
    calls: t.calls,
    tokens: t.tokens,
    sharePct: Math.round((t.tokens / toolDenom) * 1000) / 10,
    isMcp: t.isMcp,
  }))

  let reqIn = 0
  let reqCacheRead = 0
  let reqCacheWrite = 0
  let preCompactionPeak: number | null = null
  let postCompactionLatest: number | null = null
  let windowPeak = 0
  let seenDrop = false
  let prevReqCtx = 0
  for (const r of file.requests) {
    reqIn += r.inputTokens
    reqCacheRead += r.cacheReadTokens
    reqCacheWrite += r.cacheWriteTokens
    const cur = r.contextUsed ?? 0
    if (cur > 0) {
      if (isCompactionDrop(prevReqCtx, cur)) {
        preCompactionPeak = windowPeak > 0 ? windowPeak : prevReqCtx
        windowPeak = cur
        seenDrop = true
        postCompactionLatest = cur
      } else {
        if (cur > windowPeak) windowPeak = cur
        if (seenDrop) {
          postCompactionLatest = cur
        }
      }
      prevReqCtx = cur
    }
  }
  const cumulativeInputTokens = reqIn + reqCacheRead + reqCacheWrite
  const cacheDenom = cumulativeInputTokens
  const cacheHitRate = cacheDenom > 0 ? Math.round((reqCacheRead / cacheDenom) * 1000) / 1000 : null
  const totalToolsObserved = scaledTools.length
  const topToolsTruncated = totalToolsObserved > MAX_TOP_TOOLS
  const signalNotes: string[] = []
  if (!file.session.signals) {
    signalNotes.push(
      'Archived or parser-v1 session lacks structured tool-error telemetry; zero tool errors does not guarantee none occurred.'
    )
  }
  if (topToolsTruncated) {
    signalNotes.push(
      `Showing top ${MAX_TOP_TOOLS} of ${totalToolsObserved} observed tools; tools outside Top-${MAX_TOP_TOOLS} are not zero-call.`
    )
  }
  const signalCoverage = {
    toolErrorsSupported: Boolean(file.session.signals),
    note: signalNotes.length > 0 ? signalNotes.join(' ') : null,
  }

  const initialOverheadTokens = firstCtx ?? staticSum
  const initialOverheadPct =
    referenceCtx !== null && referenceCtx > 0
      ? Math.min(100, Math.round((initialOverheadTokens / referenceCtx) * 1000) / 10)
      : null
  const toolOutputSharePct =
    totalEstimatedTokens > 0 ? Math.round((finalB.tool_io / totalEstimatedTokens) * 1000) / 10 : null
  const usedPct =
    referenceCtx !== null && contextWindow !== null && contextWindow > 0
      ? Math.min(100, Math.round((referenceCtx / contextWindow) * 1000) / 10)
      : null

  const noteParts: string[] = []
  if (file.provider === 'agy') {
    noteParts.push(
      usedAgyFull
        ? 'Agy 未单独落盘系统提示词与工具 Schema，基线由首轮实际 Context 反推（已读 full transcript）'
        : 'Agy 未单独落盘系统提示词与工具 Schema，基线由首轮实际 Context 反推（仅摘要日志估算）'
    )
  } else if (calibrationMode === 'anchored_to_reported_ctx') {
    noteParts.push('按实际模型 Context 锚定并等比校准字符估算（含 CJK 权重）')
  } else {
    noteParts.push('基于日志字符估算（未获取到模型上报 Context）')
  }
  if (compactionCount > 0) {
    noteParts.push(`检测到 ${compactionCount} 次压缩，当前分布展示最新窗口`)
  }
  if (topToolsTruncated) {
    noteParts.push(`Top 工具仅展示前 ${MAX_TOP_TOOLS}/${totalToolsObserved} 项，未列出不代表未调用`)
  }

  return {
    sessionId: file.session.sessionId,
    provider: file.provider,
    generatedAt: nowMs,
    sampledAt: nowMs,
    referenceContextUsed: referenceCtx,
    currentContextUsed: lastCtx,
    peakContextUsed: peakCtx,
    firstContextUsed: firstCtx,
    cumulativeInputTokens,
    preCompactionPeak: compactionCount > 0 ? preCompactionPeak : null,
    postCompactionLatest: compactionCount > 0 ? postCompactionLatest : null,
    contextWindow,
    usedPct,
    totalEstimatedTokens,
    calibrationMode,
    compactionCount,
    initialOverheadTokens,
    initialOverheadPct,
    toolOutputSharePct,
    cacheHitRate,
    categories,
    topTools,
    topToolsTruncated,
    totalToolsObserved,
    loadedSkills: [...loadedSkills],
    toolDefCount,
    signalCoverage,
    note: noteParts.join(' · '),
  }
}
