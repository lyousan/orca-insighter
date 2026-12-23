/**
 * Offline bundled model pricing snapshot (USD per 1,000,000 tokens) + safe user overrides.
 * Zero network calls. Unmatched models return costKind: 'unknown'.
 */
import type { CostKind, RequestRecord } from './domain/model'

export interface ModelPrice {
  input: number
  output: number
  cacheRead: number
  cacheWrite?: number
}

export type PricingTable = Record<string, ModelPrice>

/**
 * Reference API pricing snapshot (USD per 1M tokens).
 * Values are best-effort offline estimates; users can override via settings.pricingOverridesJson.
 */
export const DEFAULT_MODEL_PRICING: PricingTable = {
  // OpenAI / Codex family
  'gpt-5': { input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 0 },
  'gpt-5-mini': { input: 0.25, output: 2.0, cacheRead: 0.025, cacheWrite: 0 },
  'gpt-5-nano': { input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite: 0 },
  'gpt-5-codex': { input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 0 },
  'gpt-4.1': { input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 0 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0 },
  'gpt-4.1-nano': { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0 },
  'o3': { input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 0 },
  'o3-mini': { input: 1.1, output: 4.4, cacheRead: 0.55, cacheWrite: 0 },
  'o4-mini': { input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 0 },
  // Google / Antigravity Gemini family
  'gemini-2.5-pro': { input: 1.25, output: 10.0, cacheRead: 0.31, cacheWrite: 0 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite: 0 },
  'gemini-2.5-flash-lite': { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0 },
  'gemini-3-pro': { input: 2.0, output: 12.0, cacheRead: 0.2, cacheWrite: 0 },
  'gemini-3-flash': { input: 0.5, output: 3.0, cacheRead: 0.05, cacheWrite: 0 },
  'gemini-4-neon': { input: 1.5, output: 10.0, cacheRead: 0.15, cacheWrite: 0 },
  'gemini-4-carbon': { input: 2.5, output: 15.0, cacheRead: 0.25, cacheWrite: 0 },
  'gemini-4-helium': { input: 0.4, output: 2.5, cacheRead: 0.04, cacheWrite: 0 },
  'gemini-4-hydrogen': { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 },
  // DeepSeek / Pi / Common third-party models
  'deepseek-v4': { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0 },
  'deepseek-v3': { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0 },
  'deepseek-r1': { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0 },
  'claude-sonnet-4': { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-opus-4': { input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
  'claude-haiku-4': { input: 0.8, output: 4.0, cacheRead: 0.08, cacheWrite: 1.0 },
  'qwen3-coder': { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0 },
}

export function normalizeModelId(model: string): string {
  const lower = model.trim().toLowerCase()
  const slashIdx = lower.lastIndexOf('/')
  return slashIdx >= 0 ? lower.slice(slashIdx + 1) : lower
}

export function parsePricingOverrides(rawJson: string | undefined | null): {
  overrides: PricingTable
  error: string | null
} {
  if (!rawJson || !rawJson.trim()) return { overrides: {}, error: null }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch (err) {
    return {
      overrides: {},
      error: `单价覆盖 JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { overrides: {}, error: '单价覆盖 JSON 必须是 { "model": { input, output, cacheRead } } 对象' }
  }
  const overrides: PricingTable = {}
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue
    const rec = v as Record<string, unknown>
    const input = Number(rec.input)
    const output = Number(rec.output)
    const cacheRead = rec.cacheRead == null ? 0 : Number(rec.cacheRead)
    const cacheWrite = rec.cacheWrite == null ? 0 : Number(rec.cacheWrite)
    if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) continue
    if (!Number.isFinite(cacheRead) || !Number.isFinite(cacheWrite) || cacheRead < 0 || cacheWrite < 0) continue
    overrides[normalizeModelId(k)] = { input, output, cacheRead, cacheWrite }
  }
  return { overrides, error: null }
}

export function buildPricingTable(overrides: PricingTable): PricingTable {
  const merged: PricingTable = {}
  for (const [k, v] of Object.entries(DEFAULT_MODEL_PRICING)) {
    merged[normalizeModelId(k)] = v
  }
  for (const [k, v] of Object.entries(overrides)) {
    merged[normalizeModelId(k)] = v
  }
  return merged
}

export function lookupModelPrice(model: string | null, table: PricingTable): ModelPrice | null {
  if (!model) return null
  const norm = normalizeModelId(model)
  if (!norm) return null
  if (table[norm]) return table[norm]
  // Longest prefix match (e.g. gemini-4-neon-high -> gemini-4-neon, deepseek-v4.1-flash -> deepseek-v4)
  let bestKey = ''
  for (const key of Object.keys(table)) {
    if (norm.startsWith(key) && key.length > bestKey.length) {
      bestKey = key
    }
  }
  return bestKey ? table[bestKey] : null
}

export function resolveRequestCost(
  req: Pick<
    RequestRecord,
    'model' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'costUsd' | 'costKind'
  >,
  table: PricingTable
): { costUsd: number | null; costKind: CostKind } {
  if (req.costKind === 'reported' && typeof req.costUsd === 'number' && Number.isFinite(req.costUsd)) {
    return { costUsd: req.costUsd, costKind: 'reported' }
  }
  const price = lookupModelPrice(req.model, table)
  if (!price) return { costUsd: null, costKind: 'unknown' }
  const usd =
    (req.inputTokens * price.input +
      req.outputTokens * price.output +
      req.cacheReadTokens * price.cacheRead +
      req.cacheWriteTokens * (price.cacheWrite ?? 0)) /
    1_000_000
  return { costUsd: Number.isFinite(usd) ? usd : null, costKind: 'estimated' }
}
