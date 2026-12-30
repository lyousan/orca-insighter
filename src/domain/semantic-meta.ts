/**
 * Universal semantic metadata parser.
 * Merges `<!-- meta: {...} -->` (plus silent legacy compatibility for
 * `<!-- bodapi-implement ... -->`), platform native roles, and minimal
 * domain-neutral title tokens (`#123`, `PR #n`, `[Role]`, `[W4]`, `R2`).
 */
import type { SemanticMeta } from './model'

const ROLE_PATTERN =
  /\[(Coordinator|Implementer|Reviewer|Fixer|Planner|Tester|Researcher|Explorer|Explore|Debugger|Architect|Writer|Verifier|Lead|Coder|Auditor)(?:-R(\d+))?\]/i

const PLAIN_ROLE_PATTERN =
  /\b(Coordinator|Implementer|Reviewer|Fixer|Planner|Tester|Researcher|Explorer|Explore|Debugger|Architect|Writer|Verifier|Auditor)\b/i

const SPEC_LEAD_ROLE_PATTERN =
  /^(?:[#*\s\-•·]+)?(Coordinator|Implementer|Reviewer|Fixer|Planner|Tester|Researcher|Explorer|Explore|Debugger|Architect|Writer|Verifier|Auditor)\b/i

const SPEC_SELF_ROLE_PATTERN =
  /(?:你是|作为|You are (?:an? |the )?)(?:独立(?:只读)?\s*)?(Coordinator|Implementer|Reviewer|Fixer|Planner|Tester|Researcher|Explorer|Explore|Debugger|Architect|Writer|Verifier|Auditor)\b/i

const WORKFLOW_ORCA_PREFIX_PATTERN =
  /^\s*[$\/][a-z0-9_-]*workflow-orca\b/i

const COORDINATOR_DISPATCH_ZH_PATTERN =
  /(?:指?派|分配|安排|让|调度)\s*[^\s,，;；。:：]{0,24}\s*(?:为|作?为|做|当|担任|负责)\s*(?:Coordinator|Implementer|Reviewer|Fixer|Planner|Tester|Researcher|Explorer|Explore|Debugger|Architect|Writer|Verifier|Auditor)\b/i

const COORDINATOR_DISPATCH_EN_PATTERN =
  /\b(?:dispatch|assign|spawn|delegate|orchestrate|send)\s+(?:[a-z0-9_.-]+\s+){0,4}(?:as|to\s+be|for)\s+(?:Coordinator|Implementer|Reviewer|Fixer|Planner|Tester|Researcher|Explorer|Explore|Debugger|Architect|Writer|Verifier|Auditor)\b/i

export function isCoordinatorDispatchTitle(title: string): boolean {
  if (!title) return false
  return (
    WORKFLOW_ORCA_PREFIX_PATTERN.test(title) ||
    COORDINATOR_DISPATCH_ZH_PATTERN.test(title) ||
    COORDINATOR_DISPATCH_EN_PATTERN.test(title)
  )
}

const GENERIC_ROLES = new Set(['default', 'worker', 'agent', 'subagent'])

const CANONICAL_ROLES = new Set([
  'coordinator',
  'implementer',
  'reviewer',
  'fixer',
  'planner',
  'tester',
  'researcher',
  'explorer',
  'debugger',
  'architect',
  'writer',
  'verifier',
  'auditor',
  'lead',
  'coder',
])

function cleanStr(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw)
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed ? trimmed : null
}

export function normalizeSemanticRole(raw: unknown): string | null {
  const s = cleanStr(raw)
  if (!s) return null
  const lower = s.toLowerCase()
  if (GENERIC_ROLES.has(lower)) return null
  if (lower === 'explore') return 'explorer'
  if (lower === 'research') return 'researcher'
  return CANONICAL_ROLES.has(lower) ? lower : s
}

function normalizeGroupVal(raw: unknown, prefixWIfNum: boolean): string | null {
  const s = cleanStr(raw)
  if (!s) return null
  if (prefixWIfNum && /^\d+[a-z]?$/i.test(s)) return `W${s}`
  return s
}

function normalizeWorkItemVal(raw: unknown, prefixHashIfNum: boolean): string | null {
  const s = cleanStr(raw)
  if (!s) return null
  if (prefixHashIfNum && /^\d+$/.test(s)) return `#${s}`
  return s
}

function dedupeTags(tags: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of tags) {
    const t = raw.trim()
    if (!t) continue
    const k = t.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(t)
  }
  return out
}

function normalizeMetaRecord(rec: Record<string, unknown>, source: SemanticMeta['source']): SemanticMeta | null {
  const out: SemanticMeta = { source }
  let hasField = false
  const tagList: string[] = []

  const role = normalizeSemanticRole(rec.role)
  if (role) {
    out.role = role
    hasField = true
  }

  const stage = cleanStr(rec.stage)
  if (stage) {
    out.stage = stage.toLowerCase()
    hasField = true
  }

  const explicitWorkItem = normalizeWorkItemVal(rec.workItem ?? rec.work_item, false)
  const legacyTicket = normalizeWorkItemVal(rec.ticket, true)
  const legacyIssue = normalizeWorkItemVal(rec.issue, true)
  const legacyPr = cleanStr(rec.pr)
  const prTag = legacyPr ? (/^PR\s*#/i.test(legacyPr) ? legacyPr.replace(/\s+/g, '') : `PR#${legacyPr.replace(/^#/, '')}`) : null

  if (explicitWorkItem) {
    out.workItem = explicitWorkItem
    hasField = true
  } else if (legacyTicket) {
    out.workItem = legacyTicket
    hasField = true
  } else if (legacyIssue) {
    out.workItem = legacyIssue
    hasField = true
  } else if (legacyPr) {
    const prNum = legacyPr.replace(/^PR\s*#/i, '').replace(/^#/, '')
    out.workItem = `PR #${prNum}`
    hasField = true
  }

  if (prTag && out.workItem && !out.workItem.toLowerCase().includes(prTag.replace('#', ' #').toLowerCase()) && !out.workItem.toLowerCase().includes(prTag.toLowerCase())) {
    tagList.push(prTag)
  }

  const explicitGroup = normalizeGroupVal(rec.group, false)
  const legacyWave = normalizeGroupVal(rec.wave, true)
  if (explicitGroup) {
    out.group = explicitGroup
    hasField = true
  } else if (legacyWave) {
    out.group = legacyWave
    hasField = true
  }

  if (typeof rec.round === 'number' && Number.isFinite(rec.round) && rec.round > 0) {
    out.round = Math.round(rec.round)
    hasField = true
  } else if (typeof rec.round === 'string' && /^\d+$/.test(rec.round.trim())) {
    const n = Number(rec.round.trim())
    if (n > 0) {
      out.round = n
      hasField = true
    }
  }

  if (Array.isArray(rec.tags)) {
    for (const item of rec.tags) {
      const s = cleanStr(item)
      if (s) tagList.push(s)
    }
  } else if (typeof rec.tags === 'string' && rec.tags.trim()) {
    for (const part of rec.tags.split(',')) {
      const s = part.trim()
      if (s) tagList.push(s)
    }
  }

  if (tagList.length > 0) {
    out.tags = dedupeTags(tagList)
    hasField = true
  }

  return hasField ? out : null
}

function parseLegacyCommentBody(body: string): Record<string, unknown> | null {
  const trimmed = body.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // fall through to key=value parsing
    }
  }
  const rec: Record<string, unknown> = {}
  const kvRegex = /\b(role|stage|workItem|work_item|group|wave|issue|ticket|round|pr)\s*[:=]\s*["']?([a-zA-Z0-9_#-]+)["']?/gi
  let kv: RegExpExecArray | null
  let hit = false
  while ((kv = kvRegex.exec(trimmed)) !== null) {
    hit = true
    const key = kv[1]
    const val = kv[2]
    rec[key] = /^\d+$/.test(val) ? Number(val) : val
  }
  return hit ? rec : null
}

export function extractMetaComment(text: string): SemanticMeta | null {
  if (!text) return null

  const metaMatch = text.match(/<!--\s*meta:\s*(\{[\s\S]*?\})\s*-->/i)
  if (metaMatch) {
    try {
      const parsed = JSON.parse(metaMatch[1]) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const normalized = normalizeMetaRecord(parsed as Record<string, unknown>, 'meta_comment')
        if (normalized) return normalized
      }
    } catch {
      // continue to fallback comment check
    }
  }

  // Silent backward compatibility for historical structured comments
  const legacyMatch = text.match(/<!--\s*bodapi-implement\b([\s\S]*?)-->/i)
  if (legacyMatch) {
    const rec = parseLegacyCommentBody(legacyMatch[1])
    if (rec) return normalizeMetaRecord(rec, 'meta_comment')
  }

  return null
}

export function extractTitleFallbackMeta(title: string): SemanticMeta | null {
  if (!title) return null
  const out: SemanticMeta = { source: 'title_fallback' }
  const tags: string[] = []
  let hasField = false

  const prM = title.match(/\bPR\s*#(\d+)\b/i)
  const prNum = prM ? prM[1] : null

  const roleM = title.match(ROLE_PATTERN)
  if (roleM) {
    const norm = normalizeSemanticRole(roleM[1])
    if (norm) {
      out.role = norm
      hasField = true
    }
    if (roleM[2]) {
      const r = Number(roleM[2])
      if (Number.isFinite(r) && r > 0) out.round = r
    }
  } else if (isCoordinatorDispatchTitle(title)) {
    out.role = 'coordinator'
    hasField = true
  } else {
    const plainRoleM = title.match(PLAIN_ROLE_PATTERN)
    if (plainRoleM) {
      const norm = normalizeSemanticRole(plainRoleM[1])
      if (norm) {
        out.role = norm
        hasField = true
      }
    }
  }

  const groupM = title.match(/\[W(\d+[a-z]?)\]/i) ?? title.match(/\bWave\s*(\d+[a-z]?)\b/i)
  if (groupM) {
    out.group = `W${groupM[1]}`
    hasField = true
  }

  if (out.round === undefined) {
    const rM = title.match(/\bR(\d+)\b/)
    if (rM) {
      const r = Number(rM[1])
      if (Number.isFinite(r) && r > 0) {
        out.round = r
        hasField = true
      }
    }
  }

  const hashMatches = [...title.matchAll(/(?<![a-zA-Z0-9])#(\d{1,6})\b/g)]
    .map((m) => m[1])
    .filter((n) => n !== prNum)
  if (hashMatches.length > 0) {
    out.workItem = `#${hashMatches[hashMatches.length - 1]}`
    hasField = true
    if (prNum) tags.push(`PR#${prNum}`)
  } else if (prNum) {
    out.workItem = `PR #${prNum}`
    hasField = true
  }

  if (tags.length > 0) out.tags = dedupeTags(tags)
  return hasField ? out : null
}

function extractSpecLeadRole(spec: string, title?: string | null): string | null {
  if (spec) {
    const lines = spec
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 2)
      .map((l) => l.slice(0, 320))
    if (lines.length > 0) {
      const leadM = lines[0].match(SPEC_LEAD_ROLE_PATTERN)
      if (leadM) {
        const norm = normalizeSemanticRole(leadM[1])
        if (norm) return norm
      }
      for (const line of lines) {
        const selfM = line.match(SPEC_SELF_ROLE_PATTERN)
        if (selfM) {
          const norm = normalizeSemanticRole(selfM[1])
          if (norm) return norm
        }
      }
    }
  }
  if (title) {
    if (/(?:审查|复审|复核)/.test(title)) return 'reviewer'
    if (/返修/.test(title)) return 'fixer'
  }
  return null
}

function mergeMeta(base: SemanticMeta | null, override: SemanticMeta | null): SemanticMeta | null {
  if (!base && !override) return null
  if (!base) return override ? { ...override, ...(override.tags ? { tags: [...override.tags] } : {}) } : null
  if (!override) return { ...base, ...(base.tags ? { tags: [...base.tags] } : {}) }

  const merged: SemanticMeta = { source: override.source }
  if (override.role ?? base.role) merged.role = override.role ?? base.role
  if (override.stage ?? base.stage) merged.stage = override.stage ?? base.stage
  if (override.workItem ?? base.workItem) merged.workItem = override.workItem ?? base.workItem
  if (override.group ?? base.group) merged.group = override.group ?? base.group
  if (override.round ?? base.round) merged.round = override.round ?? base.round
  const mergedTags = dedupeTags([...(base.tags ?? []), ...(override.tags ?? [])])
  if (mergedTags.length > 0) merged.tags = mergedTags
  return merged
}

/**
 * Precedence: title_fallback < native (projection.role / agentRole) < isCoordinator < meta_comment.
 */
export function resolveSemanticMeta(input: {
  spec?: string | null
  title?: string | null
  nativeRole?: string | null
  isCoordinator?: boolean
}): SemanticMeta | null {
  let fromTitle = input.title ? extractTitleFallbackMeta(input.title) : null
  if (!fromTitle?.role && (input.spec || input.title)) {
    const specRole = extractSpecLeadRole(input.spec ?? '', input.title)
    if (specRole) {
      fromTitle = mergeMeta(fromTitle, { source: 'title_fallback', role: specRole })
    }
  }
  const normNativeRole = normalizeSemanticRole(input.nativeRole)
  const fromNative: SemanticMeta | null = normNativeRole
    ? { source: 'native', role: normNativeRole }
    : null
  const fromCoordinator: SemanticMeta | null = input.isCoordinator
    ? { source: 'native', role: 'coordinator' }
    : null
  const fromComment = input.spec ? extractMetaComment(input.spec) : null
  return mergeMeta(mergeMeta(mergeMeta(fromTitle, fromNative), fromCoordinator), fromComment)
}
