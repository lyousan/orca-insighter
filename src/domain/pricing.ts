/**
 * API token pricing matching & cost estimation engine.
 * All rates are USD per 1,000,000 tokens.
 * Never double-bills reasoningTokens (already included inside outputTokens across Codex/Pi/Agy).
 */
import type { AgentProvider, ParsedSessionFile, RequestRecord } from './model'
import type { PricingModelRowDto, PricingStatusResponse } from '../protocol'
import { BUILTIN_PRICING_SNAPSHOT } from './pricing-snapshot'

export type PricingSource = 'override' | 'models.dev' | 'openrouter' | 'litellm' | 'builtin'

export type PricingMatchKind =
  | 'override_exact'
  | 'override_pattern'
  | 'override_alias'
  | 'exact'
  | 'normalized'
  | 'stripped'
  | 'fuzzy'
  | 'builtin_alias'
  | 'included_free'
  | 'unmatched'

export interface ContextTierPrice {
  minContextTokens: number
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
}

export interface ModelPricingEntry {
  key: string
  bareKey: string
  provider: string
  source: PricingSource
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
  tiers?: ContextTierPrice[]
}

export interface PricingOverrideRates {
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
  tiers?: ContextTierPrice[]
}

export type PricingOverrideValue = string | PricingOverrideRates

export interface PricingOverrideRule {
  rawPattern: string
  kind: 'exact' | 'glob' | 'regex'
  specificity: number
  matcher: RegExp | null
  exactKey: string | null
  value: PricingOverrideValue
}

export interface PricingCatalogIndex {
  byExact: Map<string, ModelPricingEntry>
  byBare: Map<string, ModelPricingEntry>
  byNorm: Map<string, ModelPricingEntry>
  bareList: Array<{ key: string; norm: string; entry: ModelPricingEntry }>
  entryCount: number
}

export interface PricingMatchResult {
  matched: boolean
  rawModel: string | null
  matchedKey: string | null
  matchKind: PricingMatchKind
  entry: ModelPricingEntry | null
}

export interface RequestCostBreakdown {
  totalUsd: number | null
  inputUsd: number
  cacheReadUsd: number
  cacheWriteUsd: number
  outputUsd: number
  tierApplied: boolean
}

const OFFICIAL_PROVIDER_ORDER = [
  'openai',
  'anthropic',
  'google',
  'deepseek',
  'xai',
  'mistral',
  'alibaba',
  'qwen',
  'moonshotai',
  'zhipuai',
  'minimax',
  'cohere',
  'meta',
]

export function providerPriorityRank(provider: string, source: PricingSource): number {
  if (source === 'override') return -1
  const p = provider.toLowerCase()
  const idx = OFFICIAL_PROVIDER_ORDER.indexOf(p)
  if (source === 'builtin') return idx >= 0 ? 200 + idx : 250
  if (idx >= 0) return idx
  if (p === 'openrouter' || source === 'openrouter') return 40
  if (source === 'litellm') return 60
  return 80
}

function sourcePriorityBonus(source: PricingSource): number {
  if (source === 'override') return -100
  if (source === 'models.dev') return 0
  if (source === 'openrouter') return 1
  if (source === 'litellm') return 2
  return 100
}

export function entryRank(entry: ModelPricingEntry): number {
  return providerPriorityRank(entry.provider, entry.source) * 10 + sourcePriorityBonus(entry.source)
}

function isFiniteNonNeg(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0
}

function parseTierArray(raw: unknown): ContextTierPrice[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: ContextTierPrice[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const min = rec.minContextTokens ?? rec.min_context_tokens ?? rec.size
    const inp = rec.input
    const outP = rec.output
    if (!isFiniteNonNeg(min) || !isFiniteNonNeg(inp) || !isFiniteNonNeg(outP)) continue
    const cr = rec.cacheRead ?? rec.cache_read
    const cw = rec.cacheWrite ?? rec.cache_write
    const tier: ContextTierPrice = { minContextTokens: min, input: inp, output: outP }
    if (isFiniteNonNeg(cr)) tier.cacheRead = cr
    if (isFiniteNonNeg(cw)) tier.cacheWrite = cw
    out.push(tier)
  }
  out.sort((a, b) => a.minContextTokens - b.minContextTokens)
  return out.length > 0 ? out : undefined
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function parsePricingOverrides(rawJson: string | undefined): {
  rules: PricingOverrideRule[]
  error: string | null
} {
  if (!rawJson || !rawJson.trim()) return { rules: [], error: null }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch (err) {
    return {
      rules: [],
      error: err instanceof Error ? err.message : 'Invalid JSON',
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { rules: [], error: 'Overrides must be a JSON object' }
  }

  const rules: PricingOverrideRule[] = []
  for (const [rawKey, rawVal] of Object.entries(parsed as Record<string, unknown>)) {
    const pattern = rawKey.trim()
    if (!pattern) continue

    let value: PricingOverrideValue | null = null
    if (typeof rawVal === 'string' && rawVal.trim()) {
      value = rawVal.trim()
    } else if (rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal)) {
      const rec = rawVal as Record<string, unknown>
      const inp = rec.input
      const outP = rec.output
      if (!isFiniteNonNeg(inp) || !isFiniteNonNeg(outP)) {
        return { rules: [], error: `Invalid rates for "${pattern}": input and output must be non-negative numbers` }
      }
      const cr = rec.cacheRead ?? rec.cache_read
      const cw = rec.cacheWrite ?? rec.cache_write
      const rates: PricingOverrideRates = { input: inp, output: outP }
      if (isFiniteNonNeg(cr)) rates.cacheRead = cr
      if (isFiniteNonNeg(cw)) rates.cacheWrite = cw
      const tiers = parseTierArray(rec.tiers)
      if (tiers) rates.tiers = tiers
      value = rates
    } else {
      return { rules: [], error: `Invalid value for "${pattern}": expected alias string or { input, output }` }
    }

    if (pattern.startsWith('/') && pattern.lastIndexOf('/') > 0) {
      const lastSlash = pattern.lastIndexOf('/')
      const body = pattern.slice(1, lastSlash)
      const flagsRaw = pattern.slice(lastSlash + 1)
      const flags = flagsRaw.includes('i') ? flagsRaw : flagsRaw + 'i'
      try {
        const re = new RegExp(body, flags.replace(/g/g, ''))
        rules.push({
          rawPattern: pattern,
          kind: 'regex',
          specificity: body.length,
          matcher: re,
          exactKey: null,
          value,
        })
      } catch (err) {
        return {
          rules: [],
          error: `Invalid regex "${pattern}": ${err instanceof Error ? err.message : String(err)}`,
        }
      }
    } else if (pattern.includes('*')) {
      const lower = pattern.toLowerCase()
      const regexBody = '^' + lower.split('*').map(escapeRegex).join('.*') + '$'
      const literalChars = lower.replace(/\*/g, '').length
      rules.push({
        rawPattern: pattern,
        kind: 'glob',
        specificity: literalChars,
        matcher: new RegExp(regexBody, 'i'),
        exactKey: null,
        value,
      })
    } else {
      const exactKey = pattern.toLowerCase().replace(/^~+/, '')
      rules.push({
        rawPattern: pattern,
        kind: 'exact',
        specificity: exactKey.length + 1000,
        matcher: null,
        exactKey,
        value,
      })
    }
  }

  // Exact first, then patterns by descending specificity
  rules.sort((a, b) => {
    if (a.kind === 'exact' && b.kind !== 'exact') return -1
    if (a.kind !== 'exact' && b.kind === 'exact') return 1
    return b.specificity - a.specificity
  })
  return { rules, error: null }
}

export function normalizeModelSeparators(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/^~+/, '')
    .replace(/_/g, '-')
    .replace(/(\d)\.(\d)/g, '$1-$2')
}

function claudeWordOrderVariants(name: string): string[] {
  const out: string[] = []
  // claude-4-5-sonnet <-> claude-sonnet-4-5
  const m1 = name.match(/^(claude)-(\d+(?:[.-]\d+)?)-(haiku|sonnet|opus)(.*)$/)
  if (m1) out.push(`${m1[1]}-${m1[3]}-${m1[2]}${m1[4]}`)
  const m2 = name.match(/^(claude)-(haiku|sonnet|opus)-(\d+(?:[.-]\d+)?)(.*)$/)
  if (m2) out.push(`${m2[1]}-${m2[3]}-${m2[2]}${m2[4]}`)
  return out
}

function stripPrefixes(lower: string): string {
  let s = lower.replace(/^~+/, '')
  const slashIdx = s.lastIndexOf('/')
  if (slashIdx >= 0) s = s.slice(slashIdx + 1)
  s = s.replace(/^(?:us|eu|ap|apac|global)\.(?:anthropic|amazon|meta|google|mistral|deepseek)\./, '')
  s = s.replace(/^(?:anthropic|openai|google|deepseek|meta)\.(?=[a-z])/, '')
  return s
}

function buildPreferredSet(
  map: Map<string, ModelPricingEntry>,
  key: string,
  entry: ModelPricingEntry
): void {
  const prev = map.get(key)
  if (!prev || entryRank(entry) < entryRank(prev)) {
    map.set(key, entry)
  }
}

export function buildPricingIndex(entries: readonly ModelPricingEntry[]): PricingCatalogIndex {
  const byExact = new Map<string, ModelPricingEntry>()
  const byBare = new Map<string, ModelPricingEntry>()
  const byNorm = new Map<string, ModelPricingEntry>()

  for (const entry of entries) {
    if (!isFiniteNonNeg(entry.input) || !isFiniteNonNeg(entry.output)) continue
    const exactKey = entry.key.toLowerCase().trim().replace(/^~+/, '')
    const bareKey = (entry.bareKey || stripPrefixes(exactKey)).toLowerCase().trim().replace(/^~+/, '')
    if (!bareKey) continue
    buildPreferredSet(byExact, exactKey, entry)
    buildPreferredSet(byBare, bareKey, entry)
    const norm = normalizeModelSeparators(bareKey)
    buildPreferredSet(byNorm, norm, entry)
    for (const v of claudeWordOrderVariants(norm)) {
      buildPreferredSet(byNorm, v, entry)
    }
    for (const v of claudeWordOrderVariants(bareKey)) {
      buildPreferredSet(byBare, v, entry)
    }
  }

  const bareList = [...byBare.entries()]
    .map(([key, entry]) => ({ key, norm: normalizeModelSeparators(key), entry }))
    .sort((a, b) => a.key.length - b.key.length || entryRank(a.entry) - entryRank(b.entry))

  return { byExact, byBare, byNorm, bareList, entryCount: byBare.size }
}

const EXCLUSIVE_VARIANT_TOKENS = new Set([
  'mini',
  'nano',
  'lite',
  'flash',
  'micro',
  'haiku',
  'sonnet',
  'opus',
  'pro',
  'ultra',
  'max',
  'plus',
  'codex',
  'o1',
  'o3',
  'o4',
  'astra',
  'sol',
  'luna',
  'terra',
  'neon',
  'hydrogen',
  'helium',
  'carbon',
  'argon',
  'cyber',
  'vision',
  'image',
  'audio',
  'realtime',
  'embedding',
  'tts',
  'whisper',
  'search',
  'deep-research',
  'spark',
  'coder',
  'r1',
  'v3',
  'v4',
  'healthcare',
])

const TRAILING_TAG_RE = /(?:-(?:tiered-)?(?:xhigh|high|medium|med|low|minimal|none|thinking|reasoning|latest|preview|exp|experimental|beta|alpha)|-20\d{2}-\d{2}-\d{2}|-20\d{6}|-\d{4})$/

function extractVariantSignature(name: string): Set<string> {
  const sig = new Set<string>()
  const norm = normalizeModelSeparators(name)
  if (norm.includes('deep-research')) sig.add('deep-research')
  const tokens = norm.split(/[^a-z0-9]+/).filter(Boolean)
  for (const tok of tokens) {
    if (EXCLUSIVE_VARIANT_TOKENS.has(tok)) sig.add(tok)
  }
  return sig
}

function extractVersionNumbers(name: string): string[] {
  const clean = name
    .toLowerCase()
    .replace(/-20\d{2}-\d{2}-\d{2}$/, '')
    .replace(/-20\d{6}$/, '')
    .replace(/-\d{4}$/, '')
  // Capture major/minor model versions like 3.5, 4-1, 6, 4o (excluding pure date chunks)
  const nums: string[] = []
  const re = /(?:^|[-v])(\d+(?:\.\d+)?)(?=$|[-a-z])/g
  let m: RegExpExecArray | null
  while ((m = re.exec(clean)) !== null) {
    const val = m[1]
    if (/^\d{4,}$/.test(val)) continue
    nums.push(val)
  }
  return nums
}

function hasCompatibleVariants(candidate: string, catalogKey: string): boolean {
  const aVar = extractVariantSignature(candidate)
  const bVar = extractVariantSignature(catalogKey)
  if (aVar.size !== bVar.size) return false
  for (const t of aVar) {
    if (!bVar.has(t)) return false
  }
  const aVer = extractVersionNumbers(normalizeModelSeparators(candidate).replace(/(\d)-(\d)/g, '$1.$2'))
  const bVer = extractVersionNumbers(normalizeModelSeparators(catalogKey).replace(/(\d)-(\d)/g, '$1.$2'))
  if (aVer.length !== bVer.length) return false
  for (let i = 0; i < aVer.length; i++) {
    if (aVer[i] !== bVer[i]) return false
  }
  return true
}

function isPureTrailingModifier(extra: string): boolean {
  let rem = extra.replace(/^-+/, '')
  let guard = 0
  while (rem && guard++ < 6) {
    const next = rem
      .replace(/^(?:20\d{2}-\d{2}-\d{2}|20\d{6}|\d{4})(?=-|$)/, '')
      .replace(/^(?:tiered-)?(?:xhigh|high|medium|med|low|minimal|none|thinking|reasoning|latest|preview|exp|experimental|beta|alpha|instruct)(?=-|$)/, '')
      .replace(/^-+/, '')
    if (next === rem) return false
    rem = next
  }
  return rem.length === 0
}

function normalizeBuiltinAgentCandidate(rawModel: string): string {
  let cur = stripPrefixes(rawModel.trim().toLowerCase())
  for (let i = 0; i < 3; i++) {
    const next = cur
      .replace(/:(?:free|extended|thinking|exacto|nitro|floor|beta|latest|online|batch|tee)$/, '')
      .replace(/@\d{6,8}$/, '')
      .replace(/\[[^\]]+\]$/, '')
    if (next === cur || !next) break
    cur = next
  }
  for (let i = 0; i < 2; i++) {
    const next = cur.replace(/-(?:tiered-)?(?:xhigh|high|medium|med|low|minimal|none|thinking|reasoning)$/, '')
    if (next === cur || !next) break
    cur = next
  }
  return cur.replace(/_/g, '-')
}

function resolveBuiltinAgentPricing(
  rawModel: string,
  index: PricingCatalogIndex
): PricingMatchResult | null {
  const cand = normalizeBuiltinAgentCandidate(rawModel)
  if (!cand) return null

  if (cand === 'codex-auto-review') {
    return {
      matched: true,
      rawModel,
      matchedKey: null,
      matchKind: 'included_free',
      entry: {
        key: 'openai/codex-auto-review',
        bareKey: 'codex-auto-review',
        provider: 'openai',
        source: 'builtin',
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      },
    }
  }

  let targets: string[] | null = null
  const orchFamily = cand.match(/^gemini-pro-orchestrator-(neon|carbon|argon)$/)
  if (orchFamily) {
    targets = [`gemini-4-${orchFamily[1]}`]
  } else {
    const orchAlt = cand.match(/^gemini-pro-orchestrator-(helium|hydrogen)$/)
    if (orchAlt) {
      targets = orchAlt[1] === 'helium' ? ['gemini-helium'] : ['gemini-4-hydrogen']
    } else if (cand === 'gemini-pro-orchestrator') {
      targets = ['gemini-4-neon']
    } else if (cand === 'gemini-flash-worker-agy') {
      targets = ['gemini-helium', 'gemini-4-hydrogen']
    }
  }

  if (targets) {
    for (const target of targets) {
      const res = lookupCatalog(target, index, false)
      if (res.matched && res.entry) {
        return {
          matched: true,
          rawModel,
          matchedKey: res.matchedKey,
          matchKind: 'builtin_alias',
          entry: res.entry,
        }
      }
    }
  }

  return null
}

function lookupCatalog(
  rawModel: string,
  index: PricingCatalogIndex,
  allowBuiltinAgent = true
): PricingMatchResult {
  const cleanLower = rawModel.trim().toLowerCase().replace(/^~+/, '')
  if (!cleanLower) {
    return { matched: false, rawModel, matchedKey: null, matchKind: 'unmatched', entry: null }
  }

  // Stage 2: Exact match
  const exactHit = index.byExact.get(cleanLower)
  if (exactHit) {
    return { matched: true, rawModel, matchedKey: exactHit.key, matchKind: 'exact', entry: exactHit }
  }

  // Stage 3: Strip prefixes & separator normalization
  const bare = stripPrefixes(cleanLower)
  const bareHit = index.byBare.get(bare)
  if (bareHit) {
    return {
      matched: true,
      rawModel,
      matchedKey: bareHit.key,
      matchKind: bare !== cleanLower ? 'stripped' : 'exact',
      entry: bareHit,
    }
  }
  const bareNorm = normalizeModelSeparators(bare)
  const normHit = index.byNorm.get(bareNorm)
  if (normHit) {
    return { matched: true, rawModel, matchedKey: normHit.key, matchKind: 'normalized', entry: normHit }
  }
  for (const v of claudeWordOrderVariants(bareNorm)) {
    const cv = index.byNorm.get(v)
    if (cv) {
      return { matched: true, rawModel, matchedKey: cv.key, matchKind: 'normalized', entry: cv }
    }
  }

  // Stage 4: Iterative suffix stripping (tags -> effort/tier -> date/release -> Claude order)
  const candidates = new Set<string>([bare])
  let cur = bare

  // 4a: bracket/colon/at tags (loop so combinations like model[1m]:thinking both peel)
  for (let i = 0; i < 3; i++) {
    const tagStripped = cur
      .replace(/:(?:free|extended|thinking|exacto|nitro|floor|beta|latest|online|batch|tee)$/, '')
      .replace(/@\d{6,8}$/, '')
      .replace(/\[[^\]]+\]$/, '')
    if (tagStripped === cur || !tagStripped) break
    cur = tagStripped
    candidates.add(cur)
    const hit = index.byBare.get(cur) ?? index.byNorm.get(normalizeModelSeparators(cur))
    if (hit) return { matched: true, rawModel, matchedKey: hit.key, matchKind: 'stripped', entry: hit }
  }

  // 4b: effort/tier suffixes (up to 2 passes)
  let effortCur = cur
  for (let i = 0; i < 2; i++) {
    const next = effortCur.replace(/-(?:tiered-)?(?:xhigh|high|medium|med|low|minimal|none|thinking|reasoning)$/, '')
    if (next === effortCur || !next) break
    effortCur = next
    candidates.add(effortCur)
    const norm = normalizeModelSeparators(effortCur)
    const hit = index.byBare.get(effortCur) ?? index.byNorm.get(norm)
    if (hit) return { matched: true, rawModel, matchedKey: hit.key, matchKind: 'stripped', entry: hit }
  }

  // 4c: date/release suffixes (up to 2 passes)
  const dateSeeds = [...candidates]
  for (const seed of dateSeeds) {
    let dc = seed
    for (let i = 0; i < 2; i++) {
      const next = dc
        .replace(/-20\d{2}-\d{2}-\d{2}$/, '')
        .replace(/-20\d{6}$/, '')
        .replace(/-\d{4}$/, '')
        .replace(/-(?:latest|preview|exp|experimental|beta|alpha)$/, '')
      if (next === dc || !next) break
      dc = next
      candidates.add(dc)
      const norm = normalizeModelSeparators(dc)
      const hit = index.byBare.get(dc) ?? index.byNorm.get(norm)
      if (hit) return { matched: true, rawModel, matchedKey: hit.key, matchKind: 'stripped', entry: hit }
    }
  }

  // 4d: Claude word-order normalization across stripped candidates
  for (const cand of candidates) {
    const norm = normalizeModelSeparators(cand)
    for (const v of claudeWordOrderVariants(norm)) {
      const hit = index.byNorm.get(v)
      if (hit) return { matched: true, rawModel, matchedKey: hit.key, matchKind: 'normalized', entry: hit }
    }
  }

  // Stage 5: Guarded fuzzy prefix match
  const fuzzyCandidates = [...candidates].sort((a, b) => b.length - a.length)
  for (const cand of fuzzyCandidates) {
    if (cand.length < 4) continue
    const candNorm = normalizeModelSeparators(cand)
    let best: { entry: ModelPricingEntry; score: number } | null = null

    for (const item of index.bareList) {
      let ok = false
      let extraLen = 0
      if (item.key.startsWith(cand + '-') || item.norm.startsWith(candNorm + '-')) {
        const extra = item.key.startsWith(cand + '-')
          ? item.key.slice(cand.length)
          : item.norm.slice(candNorm.length)
        if (isPureTrailingModifier(extra) && hasCompatibleVariants(cand, item.key)) {
          ok = true
          extraLen = extra.length
        }
      } else if (cand.startsWith(item.key + '-') || candNorm.startsWith(item.norm + '-')) {
        const extra = cand.startsWith(item.key + '-')
          ? cand.slice(item.key.length)
          : candNorm.slice(item.norm.length)
        if (isPureTrailingModifier(extra) && hasCompatibleVariants(cand, item.key)) {
          ok = true
          extraLen = extra.length + 5
        }
      }
      if (!ok) continue
      const score = extraLen * 100 + entryRank(item.entry) + (item.key.includes('healthcare') ? 5000 : 0)
      if (!best || score < best.score) {
        best = { entry: item.entry, score }
      }
    }
    if (best) {
      return { matched: true, rawModel, matchedKey: best.entry.key, matchKind: 'fuzzy', entry: best.entry }
    }
  }

  // Check if stripping trailing date/effort in the reverse direction hits exact key with remaining modifier
  const lastStrip = bare.replace(TRAILING_TAG_RE, '')
  if (lastStrip !== bare) {
    const fallbackHit = index.byBare.get(lastStrip) ?? index.byNorm.get(normalizeModelSeparators(lastStrip))
    if (fallbackHit) {
      return { matched: true, rawModel, matchedKey: fallbackHit.key, matchKind: 'stripped', entry: fallbackHit }
    }
  }

  if (allowBuiltinAgent) {
    const builtinAgent = resolveBuiltinAgentPricing(rawModel, index)
    if (builtinAgent) return builtinAgent
  }

  return { matched: false, rawModel, matchedKey: null, matchKind: 'unmatched', entry: null }
}

function makeOverrideEntry(rawKey: string, rates: PricingOverrideRates): ModelPricingEntry {
  const bareKey = stripPrefixes(rawKey.toLowerCase())
  const entry: ModelPricingEntry = {
    key: `override:${rawKey}`,
    bareKey,
    provider: 'override',
    source: 'override',
    input: rates.input,
    output: rates.output,
  }
  if (rates.cacheRead !== undefined) entry.cacheRead = rates.cacheRead
  if (rates.cacheWrite !== undefined) entry.cacheWrite = rates.cacheWrite
  if (rates.tiers !== undefined) entry.tiers = rates.tiers
  return entry
}

function resolveOverrideRule(
  rawModel: string,
  index: PricingCatalogIndex,
  overrides: readonly PricingOverrideRule[],
  visited: Set<string>,
  depth: number
): PricingMatchResult | null {
  if (depth > 4 || overrides.length === 0) return null
  const cleanLower = rawModel.trim().toLowerCase().replace(/^~+/, '')
  const bare = stripPrefixes(cleanLower)
  if (visited.has(cleanLower)) return null
  visited.add(cleanLower)

  for (const rule of overrides) {
    let matched = false
    if (rule.kind === 'exact' && rule.exactKey !== null) {
      matched = rule.exactKey === cleanLower || rule.exactKey === bare
    } else if (rule.matcher) {
      matched = rule.matcher.test(rawModel.trim()) || rule.matcher.test(cleanLower) || rule.matcher.test(bare)
    }
    if (!matched) continue

    if (typeof rule.value === 'string') {
      const target = rule.value
      const viaOverride = resolveOverrideRule(target, index, overrides, visited, depth + 1)
      if (viaOverride && viaOverride.matched && viaOverride.entry) {
        return {
          matched: true,
          rawModel,
          matchedKey: viaOverride.matchedKey,
          matchKind: 'override_alias',
          entry: { ...viaOverride.entry, source: 'override' },
        }
      }
      const catalogRes = lookupCatalog(target, index)
      if (catalogRes.matched && catalogRes.entry) {
        return {
          matched: true,
          rawModel,
          matchedKey: catalogRes.matchedKey,
          matchKind: 'override_alias',
          entry: { ...catalogRes.entry, source: 'override' },
        }
      }
      return { matched: false, rawModel, matchedKey: target, matchKind: 'unmatched', entry: null }
    }

    return {
      matched: true,
      rawModel,
      matchedKey: rule.rawPattern,
      matchKind: rule.kind === 'exact' ? 'override_exact' : 'override_pattern',
      entry: makeOverrideEntry(rawModel, rule.value),
    }
  }
  return null
}

let cachedBuiltinIndex: PricingCatalogIndex | null = null

export function getBuiltinPricingIndex(): PricingCatalogIndex {
  if (!cachedBuiltinIndex) {
    cachedBuiltinIndex = buildPricingIndex(BUILTIN_PRICING_SNAPSHOT)
  }
  return cachedBuiltinIndex
}

export function matchModelPricing(
  rawModel: string | null | undefined,
  index: PricingCatalogIndex = getBuiltinPricingIndex(),
  overrides: readonly PricingOverrideRule[] = []
): PricingMatchResult {
  if (!rawModel || !rawModel.trim()) {
    return { matched: false, rawModel: rawModel ?? null, matchedKey: null, matchKind: 'unmatched', entry: null }
  }
  const over = resolveOverrideRule(rawModel, index, overrides, new Set<string>(), 0)
  if (over) return over
  return lookupCatalog(rawModel, index)
}

export function estimateRequestCost(
  req: Pick<RequestRecord, 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'outputTokens' | 'contextUsed'>,
  match: PricingMatchResult
): RequestCostBreakdown {
  if (!match.matched || !match.entry) {
    return {
      totalUsd: null,
      inputUsd: 0,
      cacheReadUsd: 0,
      cacheWriteUsd: 0,
      outputUsd: 0,
      tierApplied: false,
    }
  }
  const entry = match.entry
  const ctxTokens =
    typeof req.contextUsed === 'number' && req.contextUsed > 0
      ? req.contextUsed
      : req.inputTokens + req.cacheReadTokens + req.cacheWriteTokens

  let inputRate = entry.input
  let outputRate = entry.output
  let cacheReadRate = entry.cacheRead ?? entry.input
  let cacheWriteRate = entry.cacheWrite ?? entry.input
  let tierApplied = false

  if (entry.tiers && entry.tiers.length > 0 && ctxTokens > 0) {
    for (const tier of entry.tiers) {
      if (ctxTokens > tier.minContextTokens) {
        inputRate = tier.input
        outputRate = tier.output
        cacheReadRate = tier.cacheRead ?? entry.cacheRead ?? tier.input
        cacheWriteRate = tier.cacheWrite ?? entry.cacheWrite ?? tier.input
        tierApplied = true
      }
    }
  }

  const inputUsd = (req.inputTokens * inputRate) / 1_000_000
  const cacheReadUsd = (req.cacheReadTokens * cacheReadRate) / 1_000_000
  const cacheWriteUsd = (req.cacheWriteTokens * cacheWriteRate) / 1_000_000
  // Note: reasoningTokens are already included inside outputTokens across Codex/Pi/Agy.
  const outputUsd = (req.outputTokens * outputRate) / 1_000_000
  return {
    totalUsd: inputUsd + cacheReadUsd + cacheWriteUsd + outputUsd,
    inputUsd,
    cacheReadUsd,
    cacheWriteUsd,
    outputUsd,
    tierApplied,
  }
}

export function formatUsdCompact(usd: number | null): string {
  if (usd === null || !Number.isFinite(usd)) return '—'
  if (usd === 0) return '$0.00'
  if (usd < 0.01) return `$${usd.toFixed(4)}`
  if (usd < 1) return `$${usd.toFixed(3)}`
  if (usd < 100) return `$${usd.toFixed(2)}`
  if (usd < 10_000) return `$${usd.toFixed(1)}`
  return `$${(usd / 1000).toFixed(1)}K`
}

export interface BuildPricingStatusInput {
  files: readonly ParsedSessionFile[]
  historyDays: number
  index: PricingCatalogIndex
  overrides: readonly PricingOverrideRule[]
  autoSync: boolean
  overridesJson: string
  overridesError: string | null
  meta: {
    sources: string[]
    syncedAt: number | null
    entryCount: number
    lastError: string | null
    syncing: boolean
  }
  nowMs?: number
}

export function buildPricingStatusResponse(input: BuildPricingStatusInput): PricingStatusResponse {
  const nowMs = input.nowMs ?? Date.now()
  const cutoffMs = nowMs - input.historyDays * 86_400_000
  const acc = new Map<
    string,
    { model: string; provider: AgentProvider; requests: number; tokens: number; costUsd: number; hasCost: boolean }
  >()
  const matchCache = new Map<string, PricingMatchResult>()

  for (const file of input.files) {
    if ((file.session.endedAt ?? file.mtimeMs) < cutoffMs) continue
    for (const req of file.requests) {
      if (req.timestamp < cutoffMs || !req.model || !req.model.trim()) continue
      const model = req.model.trim()
      const key = `${file.provider}:${model}`
      let entry = acc.get(key)
      if (!entry) {
        entry = { model, provider: file.provider, requests: 0, tokens: 0, costUsd: 0, hasCost: false }
        acc.set(key, entry)
      }
      entry.requests++
      entry.tokens += req.inputTokens + req.cacheReadTokens + req.cacheWriteTokens + req.outputTokens
      let m = matchCache.get(model)
      if (!m) {
        m = matchModelPricing(model, input.index, input.overrides)
        matchCache.set(model, m)
      }
      const c = estimateRequestCost(req, m)
      if (c.totalUsd !== null) {
        entry.costUsd += c.totalUsd
        entry.hasCost = true
      }
    }
  }

  const detectedModels: PricingModelRowDto[] = []
  let unmatchedCount = 0
  for (const item of acc.values()) {
    const m = matchCache.get(item.model) ?? matchModelPricing(item.model, input.index, input.overrides)
    if (!m.matched) unmatchedCount++
    const hasOverride =
      m.matchKind === 'override_exact' ||
      m.matchKind === 'override_pattern' ||
      m.matchKind === 'override_alias'
    detectedModels.push({
      model: item.model,
      provider: item.provider,
      requests: item.requests,
      tokens: item.tokens,
      estimatedCostUsd: item.hasCost ? Math.round(item.costUsd * 1_000_000) / 1_000_000 : null,
      matchKind: m.matchKind,
      matchedKey: m.matchedKey,
      source: m.entry?.source ?? null,
      inputRate: m.entry ? m.entry.input : null,
      outputRate: m.entry ? m.entry.output : null,
      cacheReadRate: m.entry?.cacheRead ?? null,
      cacheWriteRate: m.entry?.cacheWrite ?? null,
      hasOverride,
    })
  }
  detectedModels.sort((a, b) => {
    const aUn = a.matchKind === 'unmatched' ? 0 : 1
    const bUn = b.matchKind === 'unmatched' ? 0 : 1
    if (aUn !== bUn) return aUn - bUn
    return (b.estimatedCostUsd ?? -1) - (a.estimatedCostUsd ?? -1) || b.tokens - a.tokens
  })

  return {
    generatedAt: nowMs,
    autoSync: input.autoSync,
    sources: input.meta.sources,
    syncedAt: input.meta.syncedAt,
    entryCount: input.meta.entryCount,
    lastError: input.meta.lastError,
    syncing: input.meta.syncing,
    overridesJson: input.overridesJson,
    overridesError: input.overridesError,
    detectedModels,
    unmatchedCount,
  }
}
