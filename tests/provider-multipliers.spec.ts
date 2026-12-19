import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createTokenUsageStatsTool, TOKEN_USAGE_STATS_TOOL_NAME } from '../src/agent-tool.ts'
import { computeAnnualReport } from '../src/annual-report.ts'
import { computeBillShare } from '../src/bill-share.ts'
import { createBillShareRoute, BILL_SHARE_PATH } from '../src/bill-share-route.ts'
import { BudgetGuard } from '../src/budget-guard.ts'
import { createExportRoute, EXPORT_PATH } from '../src/export-route.ts'
import { readPricingContext, resolveRate } from '../src/pricing.ts'
import { buildSessionRequestDetails } from '../src/session-request-details.ts'
import { attachCosts, requestSeriesSplitOf, summarizeRecords } from '../src/stats.ts'
import { createPricingRateResolver } from '../src/stats-query.ts'
import { createStatsRoute, STATS_PATH } from '../src/stats-route.ts'
import {
  PROVIDER_COST_MULTIPLIER_MAX,
  PROVIDER_COST_MULTIPLIER_MIN,
  formatCostMultiplier,
  normalizeProviderCostMultipliers,
  providerCostMultiplierMap,
  providerCostMultipliersEqual,
  providerCostMultipliersExactEqual,
  resolveProviderCostMultiplier,
  serializeProviderCostMultipliers,
  validateProviderCostMultipliers,
} from '../src/wire.ts'
import type { UsageRecord } from '../src/usage-record.ts'
import { validateConfig, type Config } from '../src/index.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

interface CapturedResponse {
  status: number
  headers: Record<string, string | number | string[] | undefined>
  body: string
}

function fakeRequest(url: string): IncomingMessage {
  return { method: 'GET', url, headers: {} } as IncomingMessage
}

function fakeResponse(): { res: ServerResponse; captured: CapturedResponse } {
  const captured: CapturedResponse = { status: 200, headers: {}, body: '' }
  const res = {
    writeHead: (status: number, headers: Record<string, string | number>) => {
      captured.status = status
      for (const [k, v] of Object.entries(headers)) captured.headers[k.toLowerCase()] = v
    },
    end: (body?: unknown) => {
      if (typeof body === 'string') captured.body += body
    },
  } as unknown as ServerResponse
  return { res, captured }
}

function makeExec(): ToolRunContext {
  const controller = new AbortController()
  return {
    callId: 'call-1' as ToolRunContext['callId'],
    rootCallId: 'call-1' as ToolRunContext['rootCallId'],
    name: TOKEN_USAGE_STATS_TOOL_NAME,
    arguments: {},
    token: Symbol('token') as ToolRunContext['token'],
    signal: controller.signal,
    deferContext: () => {},
    concludeTurn: () => {},
  }
}

function localDayKey(epochMs: number): string {
  const dt = new Date(epochMs)
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
}

async function seedFixture(): Promise<{
  dir: string
  day: string
  peakTime: number
  offPeakTime: number
  records: UsageRecord[]
}> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-provider-mult-'))
  tempDirs.push(dir)
  // UTC+8: 2026-06-15 15:00 (peak 14:00–18:00) and 23:00 (off-peak base).
  const peakTime = Date.UTC(2026, 5, 15, 7, 0, 0)
  const offPeakTime = Date.UTC(2026, 5, 15, 15, 0, 0)
  const day = localDayKey(peakTime)

  const pricingDoc = {
    version: 1,
    updatedAt: 1,
    currency: 'RMB',
    usdExchangeRate: 7,
    models: [
      {
        modelId: 'demo-chat',
        inputCostPerMillion: 2,
        outputCostPerMillion: 8,
        cacheReadCostPerMillion: 0.5,
        cacheCreationCostPerMillion: 2.5,
        dailySlots: [
          {
            windows: [{ startMinute: 14 * 60, endMinute: 18 * 60 }],
            inputCostPerMillion: 4,
            outputCostPerMillion: 16,
            cacheReadCostPerMillion: 1,
            cacheCreationCostPerMillion: 5,
          },
        ],
      },
    ],
  }
  await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify(pricingDoc), 'utf8')

  const records: UsageRecord[] = [
    {
      requestId: 'req-discount-peak',
      time: peakTime,
      sessionId: 'sess-1',
      model: 'demo-chat',
      provider: 'relay-half',
      usage: {
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        cacheReadTokens: 1_000_000,
        cacheWriteTokens: 100_000,
      },
    },
    {
      requestId: 'req-full-offpeak',
      time: offPeakTime,
      sessionId: 'sess-1',
      model: 'demo-chat',
      provider: 'official',
      usage: {
        inputTokens: 1_000_000,
        outputTokens: 250_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    },
    {
      requestId: 'req-excluded-wins',
      time: offPeakTime + 1_000,
      sessionId: 'sess-2',
      model: 'demo-chat',
      provider: 'sub-flat',
      usage: {
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    },
    {
      requestId: 'aux:title:1',
      kind: 'aux',
      auxKind: 'session-title',
      time: offPeakTime + 2_000,
      sessionId: 'sess-1',
      model: 'demo-chat',
      provider: 'relay-half',
      usage: {
        inputTokens: 500_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    },
  ]

  await writeFile(
    join(dir, `usage-${day}.jsonl`),
    `${records.map(r => JSON.stringify(r)).join('\n')}\n`,
    'utf8',
  )
  await writeFile(
    join(dir, 'sessions.json'),
    JSON.stringify({
      'sess-1': { cwd: '/work/alpha', title: 'Alpha Session' },
      'sess-2': { cwd: '/work/beta', title: 'Beta Session' },
    }),
    'utf8',
  )
  return { dir, day, peakTime, offPeakTime, records }
}

describe('providerCostMultipliers validation & pure helpers', () => {
  it('validates boundaries and rejects invalid objects, keys, and numbers', () => {
    expect(() => validateProviderCostMultipliers(undefined)).not.toThrow()
    expect(() => validateProviderCostMultipliers({})).not.toThrow()
    expect(() => validateProviderCostMultipliers({
      a: PROVIDER_COST_MULTIPLIER_MIN,
      b: 0.5,
      c: 1,
      d: PROVIDER_COST_MULTIPLIER_MAX,
    })).not.toThrow()
    expect(() => validateConfig({ providerCostMultipliers: { relay: 0.5 } })).not.toThrow()

    expect(() => validateProviderCostMultipliers(null)).toThrow(/providerCostMultipliers/)
    expect(() => validateProviderCostMultipliers([])).toThrow(/providerCostMultipliers/)
    expect(() => validateProviderCostMultipliers('0.5')).toThrow(/providerCostMultipliers/)
    expect(() => validateProviderCostMultipliers({ '': 0.5 })).toThrow(/keys/)
    expect(() => validateProviderCostMultipliers({ '   ': 0.5 })).toThrow(/keys/)
    expect(() => validateProviderCostMultipliers({ a: 0 })).toThrow(/0\.001/)
    expect(() => validateProviderCostMultipliers({ a: -0.5 })).toThrow(/0\.001/)
    expect(() => validateProviderCostMultipliers({ a: 0.0009 })).toThrow(/0\.001/)
    expect(() => validateProviderCostMultipliers({ a: 100.01 })).toThrow(/100/)
    expect(() => validateProviderCostMultipliers({ a: Number.NaN })).toThrow(/finite/)
    expect(() => validateProviderCostMultipliers({ a: Number.POSITIVE_INFINITY })).toThrow(/finite/)
    expect(() => validateProviderCostMultipliers({ a: '0.5' })).toThrow(/finite/)
    expect(() => validateConfig({ providerCostMultipliers: { relay: 0 } } as unknown as Config)).toThrow(/providerCostMultipliers/)
  })

  it('normalizes by omitting 1, trimming keys, sorting stably, and comparing accurately', () => {
    const normalized = normalizeProviderCostMultipliers({
      ' z-provider ': 0.8,
      'a-provider': 0.3,
      'one-exact': 1,
      'one-eps': 1 + 1e-12,
    })
    expect(Object.keys(normalized)).toEqual(['a-provider', 'z-provider'])
    expect(normalized).toEqual({ 'a-provider': 0.3, 'z-provider': 0.8 })
    expect(serializeProviderCostMultipliers({ a: 1 })).toBeUndefined()
    expect(providerCostMultipliersEqual(undefined, { a: 1 })).toBe(true)
    expect(providerCostMultipliersEqual({ b: 0.5, a: 0.3 }, { a: 0.3, b: 0.5, c: 1 })).toBe(true)
    expect(providerCostMultipliersEqual({ a: 0.5 }, { a: 0.6 })).toBe(false)
    expect(providerCostMultipliersExactEqual(undefined, {})).toBe(false)
    expect(providerCostMultipliersExactEqual({}, {})).toBe(true)
    expect(providerCostMultipliersExactEqual({ a: 0 }, { a: 0 })).toBe(false)
    expect(formatCostMultiplier(0.5)).toBe('0.5')
    expect(formatCostMultiplier(1.5)).toBe('1.5')
    expect(formatCostMultiplier(0.3333)).toBe('0.333')
  })

  it('enforces excludedCostProviders precedence over custom multipliers', () => {
    const excluded = new Set(['sub-flat'])
    const multipliers = providerCostMultiplierMap({ 'sub-flat': 0.5, 'relay-half': 0.5 })
    expect(resolveProviderCostMultiplier('sub-flat', excluded, multipliers)).toBe(0)
    expect(resolveProviderCostMultiplier('relay-half', excluded, multipliers)).toBe(0.5)
    expect(resolveProviderCostMultiplier('official', excluded, multipliers)).toBe(1)
    expect(resolveProviderCostMultiplier(undefined, excluded, multipliers)).toBe(1)
    expect(resolveProviderCostMultiplier('', excluded, multipliers)).toBe(1)
  })
})

describe('providerCostMultipliers end-to-end billing consistency', () => {
  it('scales attachCosts across all dimensions with zero bucket drift and keeps excluded reference cost intact', async () => {
    const { dir, records } = await seedFixture()
    const context = await readPricingContext(dir)
    const resolve = createPricingRateResolver(context)
    const raw = { dataDir: dir, ...summarizeRecords(records, resolve) }
    const excluded = new Set(['sub-flat'])
    const multipliers = new Map<string, number>([
      ['relay-half', 0.5],
      ['sub-flat', 0.2], // overridden by excludedCostProviders -> 0
    ])

    const full = attachCosts(raw, context.table, context.canonical, context, excluded)
    const discounted = attachCosts(raw, context.table, context.canonical, context, excluded, multipliers)

    // Catalog prices for req-discount-peak (peak): in 1M*4=4, out 0.5M*16=8, cacheRead 1M*1=1, cacheWrite 0.1M*5=0.5 => 13.5
    // At 0.5x => 6.75; off-peak saving at 0.5x => (13.5 - 6.75) * 0.5 = 3.375
    // req-full-offpeak (official, 1x): in 1M*2=2, out 0.25M*8=2 => 4
    // aux:title:1 (relay-half, 0.5x, off-peak): in 0.5M*2=1 => 0.5
    // req-excluded-wins (sub-flat, excluded): billed 0, excludedCost = 1M*2 + 0.5M*8 = 6
    expect(full.totalCost).toBeCloseTo(13.5 + 4 + 1, 10)
    expect(discounted.totalCost).toBeCloseTo(6.75 + 4 + 0.5, 10)
    expect(discounted.excludedCost).toBeCloseTo(6, 10)

    const b = discounted.bucketCosts!
    expect(b.inputCost + b.outputCost + b.cacheReadCost + b.cacheWriteCost).toBe(discounted.totalCost)
    expect(discounted.byDay[0]!.cost).toBe(discounted.totalCost)
    expect(
      discounted.byDay[0]!.inputCost!
      + discounted.byDay[0]!.outputCost!
      + discounted.byDay[0]!.cacheReadCost!
      + discounted.byDay[0]!.cacheWriteCost!,
    ).toBe(discounted.totalCost)
    expect(discounted.byDay[0]!.peakCost).toBeCloseTo(6.75, 10)
    expect(discounted.peakBreakdown!.peakCost).toBeCloseTo(6.75, 10)
    expect(discounted.peakBreakdown!.offPeakSaving).toBeCloseTo(3.375, 10)

    const relayRow = discounted.byProvider.find(p => p.provider === 'relay-half')!
    const officialRow = discounted.byProvider.find(p => p.provider === 'official')!
    const subRow = discounted.byProvider.find(p => p.provider === 'sub-flat')!
    expect(relayRow.cost).toBeCloseTo(7.25, 10)
    expect(officialRow.cost).toBeCloseTo(4, 10)
    expect(subRow.cost).toBe(0)
    expect(subRow.costExcluded).toBe(true)
    expect(subRow.excludedCost).toBeCloseTo(6, 10)
    expect(discounted.byProvider.reduce((s, r) => s + r.cost, 0)).toBeCloseTo(discounted.totalCost, 10)
    expect(discounted.byModel.reduce((s, r) => s + r.cost, 0)).toBeCloseTo(discounted.totalCost, 10)
    expect(discounted.bySession.reduce((s, r) => s + r.cost, 0)).toBeCloseTo(discounted.totalCost, 10)
    expect(discounted.byHour.reduce((s, r) => s + (r.cost ?? 0), 0)).toBeCloseTo(discounted.totalCost, 10)
    expect(discounted.aux.cost).toBeCloseTo(0.5, 10)

    const series = requestSeriesSplitOf(records, undefined, undefined, undefined, context.canonical, context, excluded, multipliers)
    expect(series.all.reduce((s, p) => s + (p.cost ?? 0), 0)).toBeCloseTo(discounted.totalCost, 10)
    expect(series.auxSummary?.cost).toBeCloseTo(0.5, 10)
  })

  it('scales buildSessionRequestDetails per-request costs and keeps excluded precedence', async () => {
    const { dir, records, peakTime } = await seedFixture()
    const context = await readPricingContext(dir)
    const resolve = createPricingRateResolver(context)
    const excluded = new Set(['sub-flat'])
    const multipliers = new Map([['relay-half', 0.5], ['sub-flat', 0.2]])
    const details = buildSessionRequestDetails({
      records,
      live: { attempts: [], activeCount: 0 },
      pricing: {
        resolve,
        rulesOf: name => context.ratesForModel(name),
        modelIdOf: name => context.resolveModel(name).modelId ?? name,
        ready: true,
        excludedCostProviders: excluded,
        providerCostMultipliers: multipliers,
      },
      asOf: peakTime + 10_000,
      liveCapability: 'settled-only',
    })
    const peakItem = details.items.find(i => i.id === 'req-discount-peak')!
    const officialItem = details.items.find(i => i.id === 'req-full-offpeak')!
    const excludedItem = details.items.find(i => i.id === 'req-excluded-wins')!
    expect(peakItem.cost).toBeCloseTo(6.75, 10)
    expect(officialItem.cost).toBeCloseTo(4, 10)
    expect(excludedItem.pricingStatus).toBe('excluded')
    expect(excludedItem.excludedCost).toBeCloseTo(6, 10)
    expect(excludedItem.cost).toBeUndefined()
  })

  it('drives BudgetGuard hard-block decisions using discounted costs', async () => {
    const { dir, peakTime } = await seedFixture()
    const budgetConfig = { daily: { cny: 15 }, hardBlock: true }
    // Without multiplier: 13.5 + 4 + 1 = 18.5 > 15 (BLOCKED)
    const fullGuard = new BudgetGuard({
      dir: () => dir,
      config: () => budgetConfig,
      currency: () => 'CNY',
      excludedCostProviders: () => new Set(['sub-flat']),
      now: () => peakTime + 10_000,
    })
    fullGuard.scheduleRefresh()
    await fullGuard.waitForIdle()
    expect(fullGuard.checkBlock(budgetConfig, 'CNY', peakTime + 10_000, 'official')).toBeDefined()

    // With 0.5x on relay-half: 6.75 + 4 + 0.5 = 11.25 < 15 (ALLOWED)
    const discountedGuard = new BudgetGuard({
      dir: () => dir,
      config: () => budgetConfig,
      currency: () => 'CNY',
      excludedCostProviders: () => new Set(['sub-flat']),
      providerCostMultipliers: () => new Map([['relay-half', 0.5]]),
      now: () => peakTime + 10_000,
    })
    discountedGuard.scheduleRefresh()
    await discountedGuard.waitForIdle()
    expect(discountedGuard.checkBlock(budgetConfig, 'CNY', peakTime + 10_000, 'official')).toBeUndefined()
  })

  it('applies multipliers consistently in stats route, bill share, annual report, CSV export, and agent tool', async () => {
    const { dir, day, peakTime, records } = await seedFixture()
    const context = await readPricingContext(dir)
    const resolve = createPricingRateResolver(context)
    const excluded = new Set(['sub-flat'])
    const multipliers = new Map([['relay-half', 0.5], ['official', 1]])

    // 1. /token-usage/stats exposes normalized providerCostMultipliers (omitting 1)
    const statsRoute = createStatsRoute(() => dir, {
      excludedCostProviders: () => excluded,
      providerCostMultipliers: () => multipliers,
    })
    const statsRes = fakeResponse()
    await statsRoute.handler(fakeRequest(`${STATS_PATH}?from=${day}&to=${day}`), statsRes.res)
    expect(statsRes.captured.status).toBe(200)
    const statsJson = JSON.parse(statsRes.captured.body) as { totalCost: number; providerCostMultipliers?: Record<string, number> }
    expect(statsJson.totalCost).toBeCloseTo(11.25, 10)
    expect(statsJson.providerCostMultipliers).toEqual({ 'relay-half': 0.5 })

    // 2. computeBillShare & bill-share route (includeExcluded keeps multipliers)
    const summary = attachCosts(
      { dataDir: dir, ...summarizeRecords(records, resolve) },
      context.table,
      context.canonical,
      context,
      excluded,
      multipliers,
    )
    const share = computeBillShare({
      from: day,
      to: day,
      summary,
      records,
      meta: new Map(),
      pricing: context,
      previousCost: null,
      excludedCostProviders: excluded,
      providerCostMultipliers: multipliers,
      now: new Date(peakTime),
    })
    expect(share.totalCost).toBeCloseTo(11.25, 10)
    // cacheRead only on req-discount-peak (1M * (4 - 1) / 1M * 0.5 = 1.5)
    expect(share.cacheSavedCost).toBeCloseTo(1.5, 10)

    const billRoute = createBillShareRoute(() => dir, {
      excludedCostProviders: () => excluded,
      providerCostMultipliers: () => multipliers,
      now: () => new Date(peakTime),
    })
    const billRes = fakeResponse()
    await billRoute.handler(fakeRequest(`${BILL_SHARE_PATH}?from=${day}&to=${day}&includeExcluded=1`), billRes.res)
    const billJson = JSON.parse(billRes.captured.body) as { totalCost: number }
    // includeExcluded=1 restores sub-flat (6), while relay-half stays 0.5x => 11.25 + 6 = 17.25
    expect(billJson.totalCost).toBeCloseTo(17.25, 10)

    // 3. computeAnnualReport keeps referenceCost at list price and discounts billed cost & cache savings
    const annual = computeAnnualReport({
      year: 2026,
      records,
      meta: new Map(),
      pricing: context,
      currency: 'CNY',
      costState: 'ready',
      excludedCostProviders: excluded,
      providerCostMultipliers: multipliers,
      now: new Date(peakTime + 86_400_000),
    })
    // annual report excludes aux records: relay peak (6.75) + official off-peak (4) = 10.75
    expect(annual.overview.billedCost).toBeCloseTo(10.75, 10)
    expect(annual.overview.referenceCost).toBeCloseTo(13.5 + 4 + 6, 10)
    expect(annual.spend.cacheSavedCost).toBeCloseTo(1.5, 10)
    expect(annual.spend.peakSpendDay?.cost).toBeCloseTo(10.75, 10)

    // 4. createExportRoute scales both provider and records CSV
    const exportRoute = createExportRoute(() => dir, {
      excludedCostProviders: () => excluded,
      providerCostMultipliers: () => multipliers,
    })
    const provCsv = fakeResponse()
    await exportRoute.handler(fakeRequest(`${EXPORT_PATH}?kind=provider&from=${day}&to=${day}`), provCsv.res)
    expect(provCsv.captured.status).toBe(200)
    expect(provCsv.captured.body).toContain('relay-half')
    expect(provCsv.captured.body).toContain('7.25')

    const recCsv = fakeResponse()
    await exportRoute.handler(fakeRequest(`${EXPORT_PATH}?kind=records&from=${day}&to=${day}`), recCsv.res)
    expect(recCsv.captured.status).toBe(200)
    expect(recCsv.captured.body).toContain('6.75')
    expect(recCsv.captured.body).toContain('0.5')

    // 5. token_usage_stats agent tool reflects discounted costs and budget
    const tool = createTokenUsageStatsTool({
      dir: () => dir,
      budgetConfig: () => ({ daily: { cny: 15 }, hardBlock: true }),
      excludedCostProviders: () => excluded,
      providerCostMultipliers: () => multipliers,
      now: () => peakTime + 10_000,
    })
    const output = await tool.execute({ range: 'today', groupBy: 'provider' }, makeExec()) as {
      totals: { cost?: number }
      budget?: { daily?: { spent: number | null; status: string } }
      groups?: Array<{ key: string; cost?: number }>
    }
    expect(output.totals.cost).toBeCloseTo(11.25, 4)
    expect(output.budget?.daily?.spent).toBeCloseTo(11.25, 4)
    expect(output.budget?.daily?.status).toBe('ok')
    expect(output.groups?.find(g => g.key === 'relay-half')?.cost).toBeCloseTo(7.25, 4)

    // Sanity check: confirm raw record prices were untouched
    const rawRate = resolveRate(context.ratesForModel('demo-chat')!, peakTime, 2_100_000)
    expect(rawRate.prices.inputPerMillion).toBe(4)
  })
})
