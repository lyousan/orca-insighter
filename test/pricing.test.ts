import { assert, test } from 'orca/testing'
import {
  buildPricingIndex,
  estimateRequestCost,
  formatUsdCompact,
  matchModelPricing,
  parsePricingOverrides,
} from '../src/domain/pricing'
import {
  parseLiteLlmPayload,
  parseModelsDevPayload,
  parseOpenRouterPayload,
  PricingCatalogManager,
} from '../src/worker/collectors/pricing-catalog'

test('pricing matcher handles all 6 stages, alias chains, cycle guard, and strict family/version guards', () => {
  const index = buildPricingIndex([
    { key: 'openai/gpt-6.3-astra', bareKey: 'gpt-6.3-astra', provider: 'openai', source: 'models.dev', input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
    { key: 'openai/gpt-6.2-sol', bareKey: 'gpt-6.2-sol', provider: 'openai', source: 'models.dev', input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    { key: 'openai/gpt-4o', bareKey: 'gpt-4o', provider: 'openai', source: 'models.dev', input: 2.5, output: 10, cacheRead: 1.25 },
    { key: 'openai/gpt-4o-mini', bareKey: 'gpt-4o-mini', provider: 'openai', source: 'models.dev', input: 0.15, output: 0.6, cacheRead: 0.075 },
    { key: 'google/gemini-4-neon', bareKey: 'gemini-4-neon', provider: 'google', source: 'models.dev', input: 3, output: 15, cacheRead: 0.15 },
    { key: 'google/gemini-4-hydrogen', bareKey: 'gemini-4-hydrogen', provider: 'google', source: 'models.dev', input: 1.5, output: 7.5, cacheRead: 0.075 },
    { key: 'google/gemini-helium', bareKey: 'gemini-helium', provider: 'google', source: 'models.dev', input: 1.5, output: 7.5, cacheRead: 0.075 },
    { key: 'anthropic/claude-sonnet-4-5', bareKey: 'claude-sonnet-4-5', provider: 'anthropic', source: 'models.dev', input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    { key: 'openrouter/deepseek/deepseek-v4.1-flash-1214', bareKey: 'deepseek-v4.1-flash-1214', provider: 'openrouter', source: 'openrouter', input: 0.13, output: 0.59, cacheRead: 0.018 },
    { key: 'deepseek/deepseek-v4-flash', bareKey: 'deepseek-v4-flash', provider: 'deepseek', source: 'models.dev', input: 0.15, output: 0.6, cacheRead: 0.003 },
    { key: 'deepseek/deepseek-v4-pro', bareKey: 'deepseek-v4-pro', provider: 'deepseek', source: 'models.dev', input: 0.66, output: 1.98, cacheRead: 0.022 },
  ])

  const parsedOv = parsePricingOverrides(
    JSON.stringify({
      'codex-auto-review': { input: 1, output: 4, cache_read: 0.1 },
      'gemini-pro-orchestrator-*': 'gemini-4-neon',
      '/^custom-alias-a$/i': 'custom-alias-b',
      'custom-alias-b': 'custom-alias-a',
      'exact-override-model': { input: 9, output: 90 },
    })
  )
  assert.equal(parsedOv.error, null)
  const ov = parsedOv.rules

  // Stage 1: exact override, glob alias, cycle guard
  const rOvExact = matchModelPricing('exact-override-model', index, ov)
  assert.equal(rOvExact.matchKind, 'override_exact')
  assert.equal(rOvExact.entry?.input, 9)

  const rOvCustom = matchModelPricing('CODEX-AUTO-REVIEW', index, ov)
  assert.equal(rOvCustom.matchKind, 'override_exact')
  assert.equal(rOvCustom.entry?.cacheRead, 0.1)

  const rOvAlias = matchModelPricing('gemini-pro-orchestrator-neon', index, ov)
  assert.equal(rOvAlias.matchKind, 'override_alias')
  assert.equal(rOvAlias.entry?.input, 3)

  const rCycle = matchModelPricing('custom-alias-a', index, ov)
  assert.equal(rCycle.matched, false)
  assert.equal(rCycle.matchKind, 'unmatched')

  // Stage 2 & 3: exact, prefix strip, case insensitive, separator & Claude word order swap
  assert.equal(matchModelPricing('openai/gpt-6.3-astra', index, ov).matchKind, 'exact')
  assert.equal(matchModelPricing('auto/GPT-6.3-ASTRA', index, ov).matchKind, 'stripped')
  assert.equal(matchModelPricing('us.anthropic.claude-4.5-sonnet-20250929', index, ov).entry?.bareKey, 'claude-sonnet-4-5')

  // Stage 4: effort/tiered suffixes & bracket tags
  assert.equal(matchModelPricing('gemini-4-neon-xhigh', index, ov).entry?.bareKey, 'gemini-4-neon')
  assert.equal(matchModelPricing('gemini-4-hydrogen-tiered-high', index, ov).entry?.bareKey, 'gemini-4-hydrogen')
  assert.equal(matchModelPricing('gemini-helium-tiered-xhigh', index, ov).entry?.bareKey, 'gemini-helium')
  assert.equal(matchModelPricing('auto/gpt-6.2-sol[1m]:thinking', index, ov).entry?.bareKey, 'gpt-6.2-sol')

  // Stage 5: guarded fuzzy prefix match (short model -> dated catalog entry)
  const rFuzzy = matchModelPricing('auto/deepseek-v4.1-flash', index, ov)
  assert.equal(rFuzzy.matched, true)
  assert.equal(rFuzzy.matchKind, 'fuzzy')
  assert.equal(rFuzzy.entry?.bareKey, 'deepseek-v4.1-flash-1214')

  // Negative family/version guards
  assert.equal(matchModelPricing('deepseek-v4.1-pro', index, ov).matched, false)
  assert.equal(matchModelPricing('gpt-4o-ultra', index, ov).matched, false)
  assert.equal(matchModelPricing('gpt-7-luna', index, ov).matched, false)
  assert.equal(matchModelPricing('gemini-flash-unknown-custom', index, ov).matched, false)
  assert.equal(matchModelPricing(null, index, ov).matchKind, 'unmatched')
})

test('built-in official agent pricing rules handle orchestrator, worker, included_free, fallback, and precedence', () => {
  // Default built-in snapshot covers neon, carbon, argon, helium, hydrogen
  const orchNeon = matchModelPricing('gemini-pro-orchestrator-neon')
  assert.equal(orchNeon.matched, true)
  assert.equal(orchNeon.matchKind, 'builtin_alias')
  assert.equal(orchNeon.matchedKey, 'google/gemini-4-neon')
  assert.equal(orchNeon.entry?.input, 3)
  assert.equal(orchNeon.entry?.output, 15)
  assert.equal(orchNeon.entry?.cacheRead, 0.15)

  const orchCarbon = matchModelPricing('gemini-pro-orchestrator-carbon')
  assert.equal(orchCarbon.matched, true)
  assert.equal(orchCarbon.matchKind, 'builtin_alias')
  assert.equal(orchCarbon.matchedKey, 'google/gemini-4-carbon')
  assert.equal(orchCarbon.entry?.input, 4)
  assert.equal(orchCarbon.entry?.output, 20)

  const orchArgon = matchModelPricing('gemini-pro-orchestrator-argon')
  assert.equal(orchArgon.matched, true)
  assert.equal(orchArgon.matchKind, 'builtin_alias')
  assert.equal(orchArgon.matchedKey, 'google/gemini-4-argon')

  const orchBare = matchModelPricing('gemini-pro-orchestrator')
  assert.equal(orchBare.matched, true)
  assert.equal(orchBare.matchKind, 'builtin_alias')
  assert.equal(orchBare.matchedKey, 'google/gemini-4-neon')

  const orchSuffixed = matchModelPricing('google/gemini-pro-orchestrator-neon-high')
  assert.equal(orchSuffixed.matched, true)
  assert.equal(orchSuffixed.matchKind, 'builtin_alias')
  assert.equal(orchSuffixed.matchedKey, 'google/gemini-4-neon')

  const orchTagged = matchModelPricing('gemini-pro-orchestrator-neon:thinking')
  assert.equal(orchTagged.matched, true)
  assert.equal(orchTagged.matchKind, 'builtin_alias')
  assert.equal(orchTagged.matchedKey, 'google/gemini-4-neon')

  const workerDefault = matchModelPricing('gemini-flash-worker-agy')
  assert.equal(workerDefault.matched, true)
  assert.equal(workerDefault.matchKind, 'builtin_alias')
  assert.equal(workerDefault.matchedKey, 'google/gemini-helium')
  assert.equal(workerDefault.entry?.input, 1.5)
  assert.equal(workerDefault.entry?.output, 7.5)
  assert.equal(workerDefault.entry?.cacheRead, 0.075)

  // Fallback to gemini-4-hydrogen when gemini-helium is absent from the catalog
  const hydrogenOnlyIndex = buildPricingIndex([
    { key: 'google/gemini-4-hydrogen', bareKey: 'gemini-4-hydrogen', provider: 'google', source: 'models.dev', input: 1.5, output: 7.5, cacheRead: 0.075 },
  ])
  const workerFallback = matchModelPricing('gemini-flash-worker-agy', hydrogenOnlyIndex)
  assert.equal(workerFallback.matched, true)
  assert.equal(workerFallback.matchKind, 'builtin_alias')
  assert.equal(workerFallback.matchedKey, 'google/gemini-4-hydrogen')

  // Codex Guardian auto-review resolves as included_free ($0, not null)
  for (const raw of ['codex-auto-review', 'OPENAI/CODEX-AUTO-REVIEW', 'codex-auto-review-low']) {
    const rev = matchModelPricing(raw)
    assert.equal(rev.matched, true, `Expected ${raw} to match`)
    assert.equal(rev.matchKind, 'included_free')
    assert.equal(rev.matchedKey, null)
    assert.equal(rev.entry?.input, 0)
    assert.equal(rev.entry?.output, 0)
    assert.equal(rev.entry?.cacheRead, 0)
    assert.equal(rev.entry?.cacheWrite, 0)
    const cost = estimateRequestCost(
      { inputTokens: 100_000, cacheReadTokens: 50_000, cacheWriteTokens: 10_000, outputTokens: 20_000, contextUsed: 160_000 },
      rev
    )
    assert.equal(cost.totalUsd, 0)
  }

  // Precedence: user override beats built-in agent rules
  const ovRes = parsePricingOverrides(
    JSON.stringify({
      'codex-auto-review': { input: 0.2, output: 1.2 },
      'gemini-flash-worker-agy': 'gemini-4-carbon',
      'gemini-pro-orchestrator-neon': { input: 9, output: 45 },
    })
  )
  assert.equal(ovRes.error, null)

  const revOv = matchModelPricing('codex-auto-review', undefined, ovRes.rules)
  assert.equal(revOv.matchKind, 'override_exact')
  assert.equal(revOv.entry?.input, 0.2)
  assert.equal(revOv.entry?.output, 1.2)

  const workerOv = matchModelPricing('gemini-flash-worker-agy', undefined, ovRes.rules)
  assert.equal(workerOv.matchKind, 'override_alias')
  assert.equal(workerOv.matchedKey, 'google/gemini-4-carbon')

  const orchOv = matchModelPricing('gemini-pro-orchestrator-neon', undefined, ovRes.rules)
  assert.equal(orchOv.matchKind, 'override_exact')
  assert.equal(orchOv.entry?.input, 9)

  // Precedence: exact catalog entry beats Stage 6 included_free
  const catalogWithAutoReview = buildPricingIndex([
    { key: 'openai/codex-auto-review', bareKey: 'codex-auto-review', provider: 'openai', source: 'models.dev', input: 0.2, output: 1.2, cacheRead: 0.02 },
  ])
  const revCat = matchModelPricing('openai/codex-auto-review', catalogWithAutoReview)
  assert.equal(revCat.matchKind, 'exact')
  assert.equal(revCat.matchedKey, 'openai/codex-auto-review')
  assert.equal(revCat.entry?.input, 0.2)
})

test('estimateRequestCost handles cache read/write, tiers, zero reasoning double-bill, and unmatched null', () => {
  const index = buildPricingIndex([
    {
      key: 'openai/gpt-6.3-astra',
      bareKey: 'gpt-6.3-astra',
      provider: 'openai',
      source: 'models.dev',
      input: 8,
      output: 40,
      cacheRead: 0.4,
      cacheWrite: 10,
      tiers: [{ minContextTokens: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
    },
  ])
  const match = matchModelPricing('auto/gpt-6.3-astra', index)

  // Standard tier (contextUsed = 100k <= 272k); reasoningTokens must NOT be added to outputUsd
  const std = estimateRequestCost(
    {
      inputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 500_000,
      outputTokens: 100_000,
      contextUsed: 100_000,
    },
    match
  )
  assert.equal(std.tierApplied, false)
  assert.equal(std.inputUsd, 8)
  assert.equal(std.cacheReadUsd, 0.4)
  assert.equal(std.cacheWriteUsd, 5)
  assert.equal(std.outputUsd, 4)
  assert.equal(std.totalUsd, 17.4)

  // High-context tier (contextUsed = 300k > 272k)
  const hi = estimateRequestCost(
    {
      inputTokens: 1_000_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000,
      contextUsed: 300_000,
    },
    match
  )
  assert.equal(hi.tierApplied, true)
  assert.equal(hi.inputUsd, 16)
  assert.equal(hi.outputUsd, 60)
  assert.equal(hi.totalUsd, 76)

  // Unmatched returns null total
  const miss = estimateRequestCost(
    { inputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 100, contextUsed: 1000 },
    matchModelPricing('totally-unknown-model', index)
  )
  assert.equal(miss.totalUsd, null)
  assert.equal(formatUsdCompact(null), '—')
  assert.equal(formatUsdCompact(0.0042), '$0.0042')
  assert.equal(formatUsdCompact(12.345), '$12.35')
})

test('PricingCatalogManager parses models.dev/openrouter/litellm payloads, falls back cleanly, caches, and respects TTL', async () => {
  const mdEntries = parseModelsDevPayload({
    openai: {
      models: {
        'gpt-6.3-astra': {
          cost: {
            input: 8,
            output: 40,
            cache_read: 0.4,
            cache_write: 10,
            tiers: [{ input: 16, output: 60, cache_read: 0.8, cache_write: 20, tier: { type: 'context', size: 272000 } }],
          },
        },
      },
    },
  })
  assert.equal(mdEntries.length, 1)
  assert.equal(mdEntries[0].tiers?.[0].minContextTokens, 272000)

  const orEntries = parseOpenRouterPayload({
    data: [
      { id: '~google/gemini-neon-latest', pricing: { prompt: '0.000003', completion: '0.000015', input_cache_read: '0.00000015' } },
      { id: 'openai/gpt-6.3-astra:batch', pricing: { prompt: '0.000004', completion: '0.00002' } },
      { id: 'deepseek/deepseek-free:free', pricing: { prompt: '0', completion: '0' } },
    ],
  })
  assert.equal(orEntries.length, 1)
  assert.equal(orEntries[0].bareKey, 'gemini-neon-latest')
  assert.equal(orEntries[0].input, 3)

  const llEntries = parseLiteLlmPayload({
    sample_spec: { input_cost_per_token: 1 },
    'anthropic/claude-sonnet-4-5': {
      litellm_provider: 'anthropic',
      input_cost_per_token: 0.000003,
      output_cost_per_token: 0.000015,
      cache_read_input_token_cost: 0.0000003,
      input_cost_per_token_above_200k_tokens: 0.000006,
      output_cost_per_token_above_200k_tokens: 0.0000225,
    },
  })
  assert.equal(llEntries.length, 1)
  assert.equal(llEntries[0].tiers?.[0].minContextTokens, 200_000)

  // Fallback chain: both models.dev and openrouter fail -> litellm succeeds
  const calls: string[] = []
  const mgr = new PricingCatalogManager({
    ttlMs: 86_400_000,
    fetchImpl: (async (url: string | URL | Request) => {
      const s = String(url)
      calls.push(s)
      if (s.includes('models.dev') || s.includes('openrouter.ai')) {
        throw new Error('offline')
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          'openai/custom-fallback-model': {
            litellm_provider: 'openai',
            input_cost_per_token: 0.000002,
            output_cost_per_token: 0.000008,
          },
        }),
      } as unknown as Response
    }) as typeof fetch,
  })

  const synced = await mgr.sync({ force: false, autoSync: true })
  assert.equal(synced, true)
  assert.equal(calls.length, 3)
  assert.equal(mgr.getMeta().sources[0], 'litellm')
  assert.equal(matchModelPricing('custom-fallback-model', mgr.index).entry?.input, 2)

  // Second non-forced sync inside 24h TTL must skip network calls
  const skipped = await mgr.sync({ force: false, autoSync: true })
  assert.equal(skipped, false)
  assert.equal(calls.length, 3)

  // Cache export/import roundtrip
  const exported = mgr.exportCache()
  const mgr2 = new PricingCatalogManager({ fetchImpl: undefined })
  assert.equal(mgr2.importCache(exported), true)
  assert.equal(matchModelPricing('custom-fallback-model', mgr2.index).entry?.output, 8)
})
