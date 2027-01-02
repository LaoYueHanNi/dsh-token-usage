import { describe, expect, it } from 'vitest'
import { coerceCloudPricing, pricingContextOf, readBundledPricingSeed, resolveRate } from '../src/pricing.ts'
import { canonicalProviderIdFromBaseUrl, inferProviderPricingAliases } from '../src/provider-pricing-aliases.ts'
import { attachCosts, summarizeRecords } from '../src/stats.ts'
import { createPricingRateResolver } from '../src/stats-query.ts'
import type { UsageRecord } from '../src/usage-record.ts'

const SAMPLE_FEED = {
  version: 170,
  updatedAt: 1798452218,
  currency: 'RMB',
  usdExchangeRate: 7,
  calendars: {
    'cn-holidays': {
      label: '中国法定节假日',
      timeZone: 'Asia/Shanghai',
      offDays: ['2026-10-01'],
    },
  },
  providers: {
    commandcode: {
      label: 'Command Code',
      kind: 'gateway',
      aliases: ['command-code'],
      url: 'https://commandcode.ai/models',
    },
    opencode: {
      label: 'OpenCode Console',
      kind: 'gateway',
      url: 'https://opencode.ai/docs/console/models/',
    },
    'opencode-go': {
      label: 'OpenCode Go',
      kind: 'subscription',
      aliases: ['opencode-go-plus', 'opencode-go-teams'],
      url: 'https://opencode.ai/docs/console/go/',
    },
    'vercel-ai-gateway': {
      label: 'Vercel AI Gateway',
      kind: 'gateway',
      aliases: ['vercel', 'vercel-gateway'],
      url: 'https://vercel.com/ai-gateway',
    },
  },
  models: [
    {
      modelId: 'openrouter/free',
      inputCostPerMillion: 0,
      outputCostPerMillion: 0,
      cacheReadCostPerMillion: 0,
      cacheCreationCostPerMillion: 0,
    },
    {
      modelId: 'deepseek-v4.1-flash',
      inputCostPerMillion: 1,
      outputCostPerMillion: 4,
      cacheReadCostPerMillion: 0.02,
      cacheCreationCostPerMillion: 0,
      dailySlots: [
        {
          label: '工作日高峰时段',
          windows: [{ startMinute: 540, endMinute: 720 }, { startMinute: 840, endMinute: 1080 }],
          daysOfWeek: [1, 2, 3, 4, 5],
          calendar: 'cn-holidays',
          inputCostPerMillion: 2,
          outputCostPerMillion: 8,
          cacheReadCostPerMillion: 0.04,
          cacheCreationCostPerMillion: 0,
        },
      ],
      family: 'deepseek',
    },
    {
      modelId: 'deepseek-v4.1-flash-fast',
      inputCostPerMillion: 0,
      outputCostPerMillion: 0,
      cacheReadCostPerMillion: 0,
      cacheCreationCostPerMillion: 0,
      dailySlots: [],
      contextTiers: [],
      timeRules: [],
      aliasPatterns: ['^deepseek-v4(\\.|-)?1-flash-1214-fast$'],
      family: 'deepseek',
      providerOnly: true,
      providers: [
        {
          providerId: 'commandcode',
          inputCostPerMillion: 1.12,
          outputCostPerMillion: 4.06,
          cacheReadCostPerMillion: 0.112,
          cacheCreationCostPerMillion: 0,
          dailySlots: [
            {
              label: '工作日高峰时段',
              windows: [{ startMinute: 540, endMinute: 720 }, { startMinute: 840, endMinute: 1080 }],
              daysOfWeek: [1, 2, 3, 4, 5],
              inputCostPerMillion: 2.24,
              outputCostPerMillion: 8.12,
              cacheReadCostPerMillion: 0.224,
              cacheCreationCostPerMillion: 0,
            },
          ],
        },
        {
          providerId: 'opencode',
          inputCostPerMillion: 4.2,
          outputCostPerMillion: 16.8,
          cacheReadCostPerMillion: 0.084,
          cacheCreationCostPerMillion: 0,
        },
        {
          providerId: 'opencode-go',
          inputCostPerMillion: 2.1,
          outputCostPerMillion: 8.4,
          cacheReadCostPerMillion: 0.042,
          cacheCreationCostPerMillion: 0,
          dailySlots: [
            {
              label: '工作日高峰时段',
              windows: [{ startMinute: 540, endMinute: 720 }, { startMinute: 840, endMinute: 1080 }],
              daysOfWeek: [1, 2, 3, 4, 5],
              inputCostPerMillion: 4.2,
              outputCostPerMillion: 16.8,
              cacheReadCostPerMillion: 0.084,
              cacheCreationCostPerMillion: 0,
            },
          ],
        },
        {
          providerId: 'vercel-ai-gateway',
          inputCostPerMillion: 3.5,
          outputCostPerMillion: 14,
          cacheReadCostPerMillion: 0.07,
          cacheCreationCostPerMillion: 0,
        },
      ],
    },
  ],
}

describe('provider pricing schema validation', () => {
  it('parses top-level providers, model provider entries, and providerOnly cleanly', () => {
    const data = coerceCloudPricing(SAMPLE_FEED)
    expect(data).not.toBeNull()
    expect(Object.keys(data!.providers ?? {})).toEqual(['commandcode', 'opencode', 'opencode-go', 'vercel-ai-gateway'])
    const fast = data!.models.find(m => m.modelId === 'deepseek-v4.1-flash-fast')!
    expect(fast.providerOnly).toBe(true)
    expect(fast.providers).toHaveLength(4)
  })

  it('rejects malformed providers, ambiguous aliases, unknown refs, and invalid providerOnly rows', () => {
    const unknownRef = structuredClone(SAMPLE_FEED)
    unknownRef.models[2]!.providers![0]!.providerId = 'missing-provider'
    expect(coerceCloudPricing(unknownRef)).toBeNull()

    const duplicateEntry = structuredClone(SAMPLE_FEED)
    duplicateEntry.models[2]!.providers!.push(structuredClone(duplicateEntry.models[2]!.providers![0]!))
    expect(coerceCloudPricing(duplicateEntry)).toBeNull()

    const collidingAlias = structuredClone(SAMPLE_FEED)
    collidingAlias.providers.opencode.aliases = ['COMMAND-CODE']
    expect(coerceCloudPricing(collidingAlias)).toBeNull()

    const nonzeroRoot = structuredClone(SAMPLE_FEED)
    nonzeroRoot.models[2]!.inputCostPerMillion = 1
    expect(coerceCloudPricing(nonzeroRoot)).toBeNull()

    const emptyProviders = structuredClone(SAMPLE_FEED)
    emptyProviders.models[2]!.providers = []
    expect(coerceCloudPricing(emptyProviders)).toBeNull()
  })
})

describe('two-dimensional provider pricing resolution', () => {
  const feed = coerceCloudPricing(SAMPLE_FEED)!
  const context = pricingContextOf(feed)

  it('resolves explicit providers, aliases, dated aliases, and route prefixes accurately', () => {
    expect(context.resolveModel('deepseek-v4.1-flash-fast', 'opencode-go')).toMatchObject({
      status: 'matched',
      modelId: 'deepseek-v4.1-flash-fast',
      providerId: 'opencode-go',
    })
    expect(context.ratesForModel('deepseek-v4.1-flash-fast', 'opencode-go')?.base.inputPerMillion).toBe(2.1)
    expect(context.ratesForModel('deepseek-v4.1-flash-fast', 'opencode-go-plus')?.base.inputPerMillion).toBe(2.1)
    expect(context.ratesForModel('deepseek-v4.1-flash-fast', 'opencode')?.base.inputPerMillion).toBe(4.2)
    expect(context.ratesForModel('deepseek/deepseek-v4.1-flash-1214-fast', 'vercel')?.base.inputPerMillion).toBe(3.5)
    expect(context.ratesForModel('deepseek/deepseek-v4.1-flash-fast', 'command-code')?.base.inputPerMillion).toBe(1.12)

    // Full route name without explicit provider (GitHub Issue #11)
    const fromRoute = context.resolveModel('commandcode/deepseek/deepseek-v4.1-flash-fast')
    expect(fromRoute).toMatchObject({
      status: 'matched',
      modelId: 'deepseek-v4.1-flash-fast',
      providerId: 'commandcode',
      strippedPrefix: true,
    })
    expect(context.ratesForModel('commandcode/deepseek/deepseek-v4.1-flash-fast')?.base.inputPerMillion).toBe(1.12)
    expect(context.table['commandcode/deepseek/deepseek-v4.1-flash-fast']?.base.inputPerMillion).toBe(1.12)

    // Existing slash-bearing model IDs remain intact
    expect(context.resolveModel('openrouter/free')).toMatchObject({
      status: 'matched',
      modelId: 'openrouter/free',
      strippedPrefix: false,
    })

    // Ordinary models without a provider override fall back to official root pricing
    expect(context.resolveModel('deepseek-v4.1-flash', 'opencode-go')).toMatchObject({
      status: 'matched',
      modelId: 'deepseek-v4.1-flash',
    })
    expect(context.ratesForModel('deepseek-v4.1-flash', 'opencode-go')?.base.inputPerMillion).toBe(1)
  })

  it('reports provider-required instead of returning 0 for unmatched providerOnly requests', () => {
    const missing = context.resolveModel('deepseek-v4.1-flash-fast')
    expect(missing).toMatchObject({
      status: 'provider-required',
      modelId: 'deepseek-v4.1-flash-fast',
      availableProviders: ['commandcode', 'opencode', 'opencode-go', 'vercel-ai-gateway'],
    })
    expect(context.ratesForModel('deepseek-v4.1-flash-fast')).toBeUndefined()
    expect(context.ratesForModel('deepseek-v4.1-flash-fast', 'unknown-proxy')).toBeUndefined()
    expect(context.table['deepseek-v4.1-flash-fast']).toBeUndefined()
    // Canonical display folding still recognizes the model identity
    expect(context.canonical.get('deepseek/deepseek-v4.1-flash-1214-fast')).toBe('deepseek-v4.1-flash-fast')
  })

  it('infers canonical providers from custom DSH route base URLs and reflects changes in fingerprint', () => {
    expect(canonicalProviderIdFromBaseUrl('https://api.commandcode.ai/provider/v1')).toBe('commandcode')
    expect(canonicalProviderIdFromBaseUrl('https://opencode.ai/zen/go/v1')).toBe('opencode-go')
    expect(canonicalProviderIdFromBaseUrl('https://opencode.ai/zen/v1')).toBe('opencode')
    expect(canonicalProviderIdFromBaseUrl('https://ai-gateway.vercel.sh/v1')).toBe('vercel-ai-gateway')

    const aliases = inferProviderPricingAliases({
      piAiSettings: {
        providers: {
          'my-cc': { baseUrl: 'https://api.commandcode.ai/provider/v1' },
          'my-go': { baseURL: 'https://opencode.ai/zen/go/v1' },
        },
      },
    })
    expect(aliases).toEqual({ 'my-cc': 'commandcode', 'my-go': 'opencode-go' })

    const withAliases = pricingContextOf(feed, 'invalid-feed', undefined, undefined, undefined, aliases)
    expect(withAliases.fingerprint).not.toBe(context.fingerprint)
    expect(withAliases.ratesForModel('deepseek/deepseek-v4.1-flash-fast', 'my-cc')?.base.inputPerMillion).toBe(1.12)
    expect(withAliases.ratesForModel('deepseek-v4.1-flash-fast', 'my-go')?.base.inputPerMillion).toBe(2.1)
  })

  it('bills providerOnly models accurately in attachCosts without false unpriced warnings', () => {
    // 2026-10-01 10:00 BJT (National Day Thursday): Command Code & OpenCode Go have NO cn-holidays exemption → peak 2x
    const oct1PeakMs = Date.parse('2026-10-01T10:00:00+08:00')
    // 2026-10-08 12:30 BJT (lunch break): off-peak
    const oct8OffMs = Date.parse('2026-10-08T12:30:00+08:00')

    const records: UsageRecord[] = [
      {
        requestId: 'r1',
        time: oct1PeakMs,
        sessionId: 's1',
        model: 'deepseek/deepseek-v4.1-flash-fast',
        provider: 'commandcode',
        usage: { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000 },
      },
      {
        requestId: 'r2',
        time: oct8OffMs,
        sessionId: 's1',
        model: 'deepseek-v4.1-flash-fast',
        provider: 'opencode-go',
        usage: { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000 },
      },
    ]

    const resolver = createPricingRateResolver(context)
    const rawSummary = summarizeRecords(records, resolver)
    const costed = attachCosts({ dataDir: '/tmp', ...rawSummary }, context.table, context.canonical, context)

    const expectedCc = 2.24 + 8.12 + 0.224
    const expectedOg = 2.1 + 8.4 + 0.042
    expect(costed.totalCost).toBeCloseTo(expectedCc + expectedOg, 6)
    expect(costed.unpricedModels).toEqual([])
    expect(costed.modelResolutions.find(r => r.modelId === 'deepseek-v4.1-flash-fast')?.status).toBe('matched')

    const fastModelRow = costed.byModel.find(r => r.model === 'deepseek-v4.1-flash-fast')
    expect(fastModelRow?.byProvider?.map(p => ({ provider: p.provider, cost: Number(p.cost.toFixed(4)), unpriced: p.unpriced }))).toEqual([
      { provider: 'commandcode', cost: Number(expectedCc.toFixed(4)), unpriced: undefined },
      { provider: 'opencode-go', cost: Number(expectedOg.toFixed(4)), unpriced: undefined },
    ])

    // Verify peak resolution directly for Command Code on National Day
    const ccRules = context.ratesForModel('deepseek/deepseek-v4.1-flash-fast', 'commandcode')!
    expect(resolveRate(ccRules, oct1PeakMs, 0).prices.inputPerMillion).toBe(2.24)
    expect(resolveRate(ccRules, oct8OffMs, 0).prices.inputPerMillion).toBe(1.12)

    // When an unconfigured custom proxy runs the same providerOnly model, it surfaces in unpricedModels
    // and only the unpriced route subrow is flagged `unpriced: true` while matched routes keep their costs.
    const mixed = attachCosts(
      {
        dataDir: '/tmp',
        ...summarizeRecords([
          ...records,
          {
            requestId: 'r3',
            time: oct8OffMs,
            sessionId: 's1',
            model: 'deepseek-v4.1-flash-fast',
            provider: 'unlisted-proxy',
            usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
          },
        ], resolver),
      },
      context.table,
      context.canonical,
      context,
    )
    expect(mixed.unpricedModels).toEqual(['deepseek-v4.1-flash-fast'])
    expect(mixed.totalCost).toBeCloseTo(expectedCc + expectedOg, 6)
    const mixedFastRow = mixed.byModel.find(r => r.model === 'deepseek-v4.1-flash-fast')
    expect(mixedFastRow?.cost).toBeCloseTo(expectedCc + expectedOg, 6)
    expect(mixedFastRow?.byProvider?.find(p => p.provider === 'unlisted-proxy')?.unpriced).toBe(true)
    expect(mixedFastRow?.byProvider?.find(p => p.provider === 'commandcode')?.unpriced).toBeUndefined()
  })

  it('marks normalized providerOnly variant rawNames as matched when all routes are priced', () => {
    const offMs = Date.parse('2026-12-28T21:40:00+08:00')
    const resolver = createPricingRateResolver(context)
    const records: UsageRecord[] = [
      {
        requestId: 'v1',
        time: offMs,
        sessionId: 's1',
        model: 'deepseek-v4.1-flash-1214-fast',
        provider: 'commandcode',
        usage: { inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 50_000 },
      },
      {
        requestId: 'v2',
        time: offMs + 1000,
        sessionId: 's1',
        model: 'deepseek-v4-1-flash-1214-fast',
        provider: 'opencode-go',
        usage: { inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 50_000 },
      },
    ]
    const costed = attachCosts(
      { dataDir: '/tmp', ...summarizeRecords(records, resolver) },
      context.table,
      context.canonical,
      context,
    )
    expect(costed.unpricedModels).toEqual([])
    expect(costed.modelResolutions.every(r => r.status === 'matched')).toBe(true)
  })

  it('ships a valid v170 bundled offline pricing seed with DeepSeek V4.1 Flash Fast', async () => {
    const seed = await readBundledPricingSeed()
    expect(seed.version).toBeGreaterThanOrEqual(170)
    const parsed = coerceCloudPricing(JSON.parse(seed.text))!
    expect(parsed).not.toBeNull()
    const ctx = pricingContextOf(parsed)
    expect(ctx.ratesForModel('commandcode/deepseek/deepseek-v4.1-flash-fast')?.base.inputPerMillion).toBe(1.12)
    expect(ctx.ratesForModel('deepseek-v4.1-flash-fast', 'opencode-go')?.base.inputPerMillion).toBe(2.1)
    expect(ctx.ratesForModel('deepseek-v4.1-flash-fast')).toBeUndefined()
  })

  it('enforces path segment boundaries for OpenCode URLs, ignores empty baseUrl, resolves aliased route prefixes, and reconciles billed refusal routes in byProvider', () => {
    expect(canonicalProviderIdFromBaseUrl('https://opencode.ai/zen/google/v1')).toBe('opencode')
    expect(canonicalProviderIdFromBaseUrl('https://opencode.ai/zendesk/v1')).toBeUndefined()
    expect(canonicalProviderIdFromBaseUrl('https://opencode.ai/my-inference-v1')).toBeUndefined()
    expect(canonicalProviderIdFromBaseUrl('https://opencode.ai/zen/go/v1')).toBe('opencode-go')

    const aliases = inferProviderPricingAliases({
      configurableProviders: [
        { id: 'my-cc', baseUrl: '', defaultBaseURL: 'https://api.commandcode.ai/v1' },
      ],
      piAiSettings: {
        providers: {
          'my-go': { baseUrl: '  ', url: 'https://opencode.ai/zen/go/v1' },
        },
      },
    })
    expect(aliases).toEqual({
      'my-cc': 'commandcode',
      'my-go': 'opencode-go',
    })

    // Runtime provider aliases also apply to leading route segments in raw model names.
    const parsed = coerceCloudPricing(SAMPLE_FEED)!
    const aliasedCtx = pricingContextOf(parsed, undefined, undefined, undefined, undefined, aliases)
    expect(aliasedCtx.resolveModel('my-cc/deepseek-v4.1-flash-fast')).toMatchObject({
      status: 'matched',
      modelId: 'deepseek-v4.1-flash-fast',
      providerId: 'commandcode',
    })

    // A billed CONTENT_REFUSED row (requests: 0, inputTokens > 0) still appears in byProvider so route costs reconcile.
    const offMs = Date.parse('2026-10-08T10:00:00+08:00')
    const resolver = createPricingRateResolver(context)
    const refusedCosted = attachCosts(
      {
        dataDir: '/tmp',
        ...summarizeRecords([
          {
            requestId: 'ok-1',
            time: offMs,
            sessionId: 's1',
            model: 'deepseek-v4.1-flash-fast',
            provider: 'commandcode',
            usage: { inputTokens: 1_000_000, outputTokens: 0 },
          },
          {
            requestId: 'refused-1',
            time: offMs + 1_000,
            sessionId: 's1',
            model: 'deepseek-v4.1-flash-fast',
            provider: 'opencode-go',
            failureCode: 'CONTENT_REFUSED',
            usage: { inputTokens: 1_000_000, outputTokens: 0 },
          },
        ], resolver),
      },
      context.table,
      context.canonical,
      context,
    )
    const row = refusedCosted.byModel.find(r => r.model === 'deepseek-v4.1-flash-fast')
    expect(row?.byProvider?.map(p => p.provider)).toEqual(['opencode-go', 'commandcode'])
    const splitCostSum = row?.byProvider?.reduce((sum, p) => sum + p.cost, 0) ?? 0
    expect(splitCostSum).toBeCloseTo(row?.cost ?? 0, 6)
  })
})
