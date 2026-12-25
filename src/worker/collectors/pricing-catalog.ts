/**
 * Aggregated remote LLM API pricing catalog manager.
 * Primary: models.dev/api.json
 * Supplement: openrouter.ai/api/v1/models
 * Fallback (only if both fail): LiteLLM JSON via jsDelivr CDN
 * Lowest layer (always merged): bundled offline snapshot
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  buildPricingIndex,
  entryRank,
  type ContextTierPrice,
  type ModelPricingEntry,
  type PricingCatalogIndex,
  type PricingSource,
} from '../../domain/pricing'
import { BUILTIN_PRICING_SNAPSHOT } from '../../domain/pricing-snapshot'

export const MODELS_DEV_URL = 'https://models.dev/api.json'
export const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models'
export const LITELLM_JSDELIVR_URL =
  'https://cdn.jsdelivr.net/gh/BerriAI/litellm@main/model_prices_and_context_window.json'
export const PRICING_CACHE_TTL_MS = 86_400_000

const OPENROUTER_SKIP_SUFFIX_RE = /:(?:batch|tee|free|exacto|floor|nitro)$/i

export interface PersistedPricingCache {
  version: 1
  syncedAt: number
  sources: string[]
  entries: ModelPricingEntry[]
}

export interface PricingCatalogMeta {
  sources: string[]
  syncedAt: number | null
  entryCount: number
  lastError: string | null
  syncing: boolean
}

export interface PricingCatalogOptions {
  fetchImpl?: typeof fetch
  ttlMs?: number
  diskCachePath?: string | null
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function toFiniteNonNeg(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    if (Number.isFinite(n) && n >= 0) return n
  }
  return null
}

function stripBareKey(raw: string): string {
  const clean = raw.toLowerCase().trim().replace(/^~+/, '')
  const idx = clean.lastIndexOf('/')
  return idx >= 0 ? clean.slice(idx + 1) : clean
}

function roundRate(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000
}

export function parseModelsDevPayload(raw: unknown): ModelPricingEntry[] {
  const root = asObj(raw)
  if (!root) return []
  const out: ModelPricingEntry[] = []

  for (const [providerId, provRaw] of Object.entries(root)) {
    const provObj = asObj(provRaw)
    const modelsObj = asObj(provObj?.models)
    if (!modelsObj) continue
    const pid = providerId.toLowerCase().trim()

    for (const [modelId, modelRaw] of Object.entries(modelsObj)) {
      const mObj = asObj(modelRaw)
      const cost = asObj(mObj?.cost)
      if (!cost) continue
      const inp = toFiniteNonNeg(cost.input)
      const outP = toFiniteNonNeg(cost.output)
      if (inp === null || outP === null) continue
      if (inp === 0 && outP === 0) continue

      const key = modelId.includes('/')
        ? modelId.toLowerCase().trim()
        : `${pid}/${modelId.toLowerCase().trim()}`
      const entry: ModelPricingEntry = {
        key,
        bareKey: stripBareKey(modelId),
        provider: pid,
        source: 'models.dev',
        input: roundRate(inp),
        output: roundRate(outP),
      }
      const cr = toFiniteNonNeg(cost.cache_read)
      const cw = toFiniteNonNeg(cost.cache_write)
      if (cr !== null) entry.cacheRead = roundRate(cr)
      if (cw !== null) entry.cacheWrite = roundRate(cw)

      const tiers: ContextTierPrice[] = []
      if (Array.isArray(cost.tiers)) {
        for (const tRaw of cost.tiers) {
          const tObj = asObj(tRaw)
          const tMeta = asObj(tObj?.tier)
          if (!tObj || tMeta?.type !== 'context') continue
          const size = toFiniteNonNeg(tMeta.size)
          const ti = toFiniteNonNeg(tObj.input)
          const to = toFiniteNonNeg(tObj.output)
          if (size === null || ti === null || to === null) continue
          const tier: ContextTierPrice = {
            minContextTokens: Math.round(size),
            input: roundRate(ti),
            output: roundRate(to),
          }
          const tcr = toFiniteNonNeg(tObj.cache_read)
          const tcw = toFiniteNonNeg(tObj.cache_write)
          if (tcr !== null) tier.cacheRead = roundRate(tcr)
          if (tcw !== null) tier.cacheWrite = roundRate(tcw)
          tiers.push(tier)
        }
      } else {
        const over200k = asObj(cost.context_over_200k)
        if (over200k) {
          const ti = toFiniteNonNeg(over200k.input)
          const to = toFiniteNonNeg(over200k.output)
          if (ti !== null && to !== null) {
            const tier: ContextTierPrice = {
              minContextTokens: 200_000,
              input: roundRate(ti),
              output: roundRate(to),
            }
            const tcr = toFiniteNonNeg(over200k.cache_read)
            const tcw = toFiniteNonNeg(over200k.cache_write)
            if (tcr !== null) tier.cacheRead = roundRate(tcr)
            if (tcw !== null) tier.cacheWrite = roundRate(tcw)
            tiers.push(tier)
          }
        }
      }
      if (tiers.length > 0) {
        tiers.sort((a, b) => a.minContextTokens - b.minContextTokens)
        entry.tiers = tiers
      }
      out.push(entry)
    }
  }
  return out
}

export function parseOpenRouterPayload(raw: unknown): ModelPricingEntry[] {
  const root = asObj(raw)
  const list = Array.isArray(root?.data) ? root!.data : []
  const out: ModelPricingEntry[] = []

  for (const itemRaw of list) {
    const item = asObj(itemRaw)
    const rawId = typeof item?.id === 'string' ? item.id.trim() : ''
    if (!rawId || OPENROUTER_SKIP_SUFFIX_RE.test(rawId)) continue
    const cleanId = rawId.toLowerCase().replace(/^~+/, '')
    const pricing = asObj(item?.pricing)
    if (!pricing) continue
    const pTok = toFiniteNonNeg(pricing.prompt)
    const cTok = toFiniteNonNeg(pricing.completion)
    if (pTok === null || cTok === null) continue
    const inp = roundRate(pTok * 1_000_000)
    const outP = roundRate(cTok * 1_000_000)
    if (inp === 0 && outP === 0) continue

    const slashIdx = cleanId.indexOf('/')
    const provider = slashIdx >= 0 ? cleanId.slice(0, slashIdx) : 'openrouter'
    const entry: ModelPricingEntry = {
      key: cleanId,
      bareKey: stripBareKey(cleanId),
      provider,
      source: 'openrouter',
      input: inp,
      output: outP,
    }
    const crTok = toFiniteNonNeg(pricing.input_cache_read)
    const cwTok = toFiniteNonNeg(pricing.input_cache_write)
    if (crTok !== null) entry.cacheRead = roundRate(crTok * 1_000_000)
    if (cwTok !== null) entry.cacheWrite = roundRate(cwTok * 1_000_000)

    if (Array.isArray(pricing.overrides)) {
      const tiers: ContextTierPrice[] = []
      for (const ovRaw of pricing.overrides) {
        const ov = asObj(ovRaw)
        const min = toFiniteNonNeg(ov?.min_prompt_tokens)
        const tiTok = toFiniteNonNeg(ov?.prompt)
        const toTok = toFiniteNonNeg(ov?.completion)
        if (min === null || tiTok === null || toTok === null) continue
        const tier: ContextTierPrice = {
          minContextTokens: Math.round(min),
          input: roundRate(tiTok * 1_000_000),
          output: roundRate(toTok * 1_000_000),
        }
        const tcrTok = toFiniteNonNeg(ov?.input_cache_read)
        const tcwTok = toFiniteNonNeg(ov?.input_cache_write)
        if (tcrTok !== null) tier.cacheRead = roundRate(tcrTok * 1_000_000)
        if (tcwTok !== null) tier.cacheWrite = roundRate(tcwTok * 1_000_000)
        tiers.push(tier)
      }
      if (tiers.length > 0) {
        tiers.sort((a, b) => a.minContextTokens - b.minContextTokens)
        entry.tiers = tiers
      }
    }
    out.push(entry)
  }
  return out
}

export function parseLiteLlmPayload(raw: unknown): ModelPricingEntry[] {
  const root = asObj(raw)
  if (!root) return []
  const out: ModelPricingEntry[] = []

  for (const [rawKey, valRaw] of Object.entries(root)) {
    if (rawKey === 'sample_spec') continue
    const val = asObj(valRaw)
    if (!val) continue
    const inpTok = toFiniteNonNeg(val.input_cost_per_token)
    const outTok = toFiniteNonNeg(val.output_cost_per_token)
    if (inpTok === null || outTok === null) continue
    const inp = roundRate(inpTok * 1_000_000)
    const outP = roundRate(outTok * 1_000_000)
    if (inp === 0 && outP === 0) continue

    const cleanKey = rawKey.toLowerCase().trim()
    const provider =
      typeof val.litellm_provider === 'string' && val.litellm_provider.trim()
        ? val.litellm_provider.toLowerCase().trim()
        : cleanKey.includes('/')
          ? cleanKey.slice(0, cleanKey.indexOf('/'))
          : 'litellm'
    const entry: ModelPricingEntry = {
      key: cleanKey,
      bareKey: stripBareKey(cleanKey),
      provider,
      source: 'litellm',
      input: inp,
      output: outP,
    }
    const crTok = toFiniteNonNeg(val.cache_read_input_token_cost)
    const cwTok = toFiniteNonNeg(val.cache_creation_input_token_cost)
    if (crTok !== null) entry.cacheRead = roundRate(crTok * 1_000_000)
    if (cwTok !== null) entry.cacheWrite = roundRate(cwTok * 1_000_000)

    const tiers: ContextTierPrice[] = []
    for (const [threshold, suffix] of [
      [200_000, '_above_200k_tokens'],
      [272_000, '_above_272k_tokens'],
    ] as const) {
      const tiTok = toFiniteNonNeg(val[`input_cost_per_token${suffix}`])
      const toTok = toFiniteNonNeg(val[`output_cost_per_token${suffix}`])
      if (tiTok === null || toTok === null) continue
      const tier: ContextTierPrice = {
        minContextTokens: threshold,
        input: roundRate(tiTok * 1_000_000),
        output: roundRate(toTok * 1_000_000),
      }
      const tcrTok = toFiniteNonNeg(val[`cache_read_input_token_cost${suffix}`])
      const tcwTok = toFiniteNonNeg(val[`cache_creation_input_token_cost${suffix}`])
      if (tcrTok !== null) tier.cacheRead = roundRate(tcrTok * 1_000_000)
      if (tcwTok !== null) tier.cacheWrite = roundRate(tcwTok * 1_000_000)
      tiers.push(tier)
    }
    if (tiers.length > 0) entry.tiers = tiers
    out.push(entry)
  }
  return out
}

const VALID_SOURCES = new Set<PricingSource>(['models.dev', 'openrouter', 'litellm', 'builtin', 'override'])

export function compactCatalogEntries(entries: readonly ModelPricingEntry[]): ModelPricingEntry[] {
  const bestByBare = new Map<string, ModelPricingEntry>()
  for (const entry of entries) {
    if (!entry.bareKey || !Number.isFinite(entry.input) || !Number.isFinite(entry.output)) continue
    const prev = bestByBare.get(entry.bareKey)
    if (!prev || entryRank(entry) < entryRank(prev)) {
      bestByBare.set(entry.bareKey, entry)
    }
  }
  return [...bestByBare.values()].sort((a, b) => a.bareKey.localeCompare(b.bareKey))
}

export function defaultPricingDiskCachePath(): string {
  return path.join(os.homedir(), '.cache', 'orca-insighter', 'pricing-catalog.v1.json')
}

async function fetchJsonWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number
): Promise<unknown> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  if (typeof timer.unref === 'function') timer.unref()
  try {
    const res = await fetchImpl(url, { signal: ctrl.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

export class PricingCatalogManager {
  private readonly fetchImpl: typeof fetch
  private readonly ttlMs: number
  private readonly diskCachePath: string | null
  private entries: ModelPricingEntry[]
  private sources: string[] = ['builtin']
  private syncedAt: number | null = null
  private lastError: string | null = null
  private syncing = false
  private inFlight: Promise<boolean> | null = null

  public revision = 0
  public index: PricingCatalogIndex

  constructor(options?: PricingCatalogOptions) {
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch
    this.ttlMs = options?.ttlMs ?? PRICING_CACHE_TTL_MS
    this.diskCachePath = options?.diskCachePath ?? null
    this.entries = compactCatalogEntries(BUILTIN_PRICING_SNAPSHOT)
    this.index = buildPricingIndex(this.entries)
  }

  getMeta(): PricingCatalogMeta {
    return {
      sources: [...this.sources],
      syncedAt: this.syncedAt,
      entryCount: this.index.entryCount,
      lastError: this.lastError,
      syncing: this.syncing,
    }
  }

  exportCache(): PersistedPricingCache {
    return {
      version: 1,
      syncedAt: this.syncedAt ?? 0,
      sources: [...this.sources],
      entries: this.entries.filter((e) => e.source !== 'builtin'),
    }
  }

  importCache(raw: unknown): boolean {
    const rec = asObj(raw)
    if (!rec || rec.version !== 1 || !Array.isArray(rec.entries)) return false
    const clean: ModelPricingEntry[] = []
    for (const itemRaw of rec.entries) {
      const item = asObj(itemRaw)
      if (!item || typeof item.key !== 'string' || typeof item.bareKey !== 'string') continue
      const inp = toFiniteNonNeg(item.input)
      const outP = toFiniteNonNeg(item.output)
      const src = typeof item.source === 'string' && VALID_SOURCES.has(item.source as PricingSource)
        ? (item.source as PricingSource)
        : null
      if (inp === null || outP === null || !src) continue
      const entry: ModelPricingEntry = {
        key: item.key,
        bareKey: item.bareKey,
        provider: typeof item.provider === 'string' ? item.provider : 'unknown',
        source: src,
        input: inp,
        output: outP,
      }
      const cr = toFiniteNonNeg(item.cacheRead)
      const cw = toFiniteNonNeg(item.cacheWrite)
      if (cr !== null) entry.cacheRead = cr
      if (cw !== null) entry.cacheWrite = cw
      if (Array.isArray(item.tiers)) {
        const tiers: ContextTierPrice[] = []
        for (const tRaw of item.tiers) {
          const t = asObj(tRaw)
          const min = toFiniteNonNeg(t?.minContextTokens)
          const ti = toFiniteNonNeg(t?.input)
          const to = toFiniteNonNeg(t?.output)
          if (min === null || ti === null || to === null) continue
          const tier: ContextTierPrice = { minContextTokens: min, input: ti, output: to }
          const tcr = toFiniteNonNeg(t?.cacheRead)
          const tcw = toFiniteNonNeg(t?.cacheWrite)
          if (tcr !== null) tier.cacheRead = tcr
          if (tcw !== null) tier.cacheWrite = tcw
          tiers.push(tier)
        }
        if (tiers.length > 0) entry.tiers = tiers
      }
      clean.push(entry)
    }
    if (clean.length === 0) return false
    const merged = compactCatalogEntries([...clean, ...BUILTIN_PRICING_SNAPSHOT])
    this.entries = merged
    this.index = buildPricingIndex(merged)
    this.sources = Array.isArray(rec.sources)
      ? rec.sources.filter((s): s is string => typeof s === 'string' && s.length > 0)
      : ['builtin']
    this.syncedAt = typeof rec.syncedAt === 'number' && rec.syncedAt > 0 ? rec.syncedAt : null
    this.revision++
    return true
  }

  async loadDiskCache(): Promise<boolean> {
    if (!this.diskCachePath) return false
    try {
      const text = await fs.readFile(this.diskCachePath, 'utf8')
      return this.importCache(JSON.parse(text))
    } catch {
      return false
    }
  }

  async saveDiskCache(): Promise<void> {
    if (!this.diskCachePath) return
    try {
      await fs.mkdir(path.dirname(this.diskCachePath), { recursive: true })
      await fs.writeFile(this.diskCachePath, JSON.stringify(this.exportCache()), 'utf8')
    } catch {
      // Non-fatal
    }
  }

  async sync(opts?: { force?: boolean; autoSync?: boolean }): Promise<boolean> {
    const force = Boolean(opts?.force)
    const autoSync = opts?.autoSync ?? true
    if (this.inFlight) return this.inFlight
    if (!force && (!autoSync || (this.syncedAt !== null && Date.now() - this.syncedAt < this.ttlMs))) {
      return false
    }
    if (typeof this.fetchImpl !== 'function') {
      this.lastError = 'fetch unavailable'
      return false
    }

    const promise = (async () => {
      this.syncing = true
      const fetched: ModelPricingEntry[] = []
      const sources: string[] = []
      const errors: string[] = []

      try {
        const [mdRes, orRes] = await Promise.allSettled([
          fetchJsonWithTimeout(this.fetchImpl, MODELS_DEV_URL, 12_000),
          fetchJsonWithTimeout(this.fetchImpl, OPENROUTER_MODELS_URL, 10_000),
        ])

        if (mdRes.status === 'fulfilled') {
          const parsed = parseModelsDevPayload(mdRes.value)
          if (parsed.length > 0) {
            fetched.push(...parsed)
            sources.push('models.dev')
          } else {
            errors.push('models.dev: empty payload')
          }
        } else {
          errors.push(`models.dev: ${mdRes.reason instanceof Error ? mdRes.reason.message : String(mdRes.reason)}`)
        }

        if (orRes.status === 'fulfilled') {
          const parsed = parseOpenRouterPayload(orRes.value)
          if (parsed.length > 0) {
            fetched.push(...parsed)
            sources.push('openrouter')
          } else {
            errors.push('openrouter: empty payload')
          }
        } else {
          errors.push(`openrouter: ${orRes.reason instanceof Error ? orRes.reason.message : String(orRes.reason)}`)
        }

        // Fallback only when both primary and supplement failed
        if (fetched.length === 0) {
          try {
            const llRaw = await fetchJsonWithTimeout(this.fetchImpl, LITELLM_JSDELIVR_URL, 12_000)
            const parsed = parseLiteLlmPayload(llRaw)
            if (parsed.length > 0) {
              fetched.push(...parsed)
              sources.push('litellm')
            } else {
              errors.push('litellm: empty payload')
            }
          } catch (err) {
            errors.push(`litellm: ${err instanceof Error ? err.message : String(err)}`)
          }
        }

        if (fetched.length > 0) {
          const merged = compactCatalogEntries([...fetched, ...BUILTIN_PRICING_SNAPSHOT])
          this.entries = merged
          this.index = buildPricingIndex(merged)
          this.sources = [...sources, 'builtin']
          this.syncedAt = Date.now()
          this.lastError = errors.length > 0 ? errors.join('; ') : null
          this.revision++
          await this.saveDiskCache()
          return true
        }

        this.lastError = errors.join('; ') || 'All pricing feeds failed'
        return false
      } finally {
        this.syncing = false
        if (this.inFlight === promise) this.inFlight = null
      }
    })()

    this.inFlight = promise
    return promise
  }
}
