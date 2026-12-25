import { mkdtemp, unlink, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createStatsRoute, STATS_PATH } from '../src/stats-route.ts'
import { createExportRoute, EXPORT_PATH } from '../src/export-route.ts'
import { createTokenUsageStatsTool } from '../src/agent-tool.ts'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import {
  decodeProvidersStats,
  decodeSessionChipStats,
  decodeSessionDetailStats,
  decodeWholeStats,
  fetchStats,
  statsQueryUrl,
} from '../src/client/stats-client.ts'
import {
  clearUsageViewCache,
  getCostPillSelfCache,
  getUsageViewCache,
  setCostPillSelfCache,
  setUsageViewCache,
} from '../src/client/usage-view-cache.ts'
import { encodeStatsQuery, type SessionChipStatsPayload, type SessionDetailStatsPayload, type StatsPayload } from '../src/wire.ts'
import type { UsageRecord } from '../src/usage-record.ts'

interface CapturedResponse {
  status: number
  body: string
}

function fakeRequest(url: string): IncomingMessage {
  return { method: 'GET', url, headers: {} } as IncomingMessage
}

function fakeResponse(): { res: ServerResponse; captured: CapturedResponse } {
  const captured: CapturedResponse = { status: 200, body: '' }
  const res = {
    writeHead: vi.fn((status: number) => { captured.status = status }),
    end: vi.fn((body?: unknown) => {
      if (typeof body === 'string') captured.body += body
    }),
  } as unknown as ServerResponse
  return { res, captured }
}

async function seedFixtureDir(options: { withPricing?: boolean; historyIncomplete?: boolean } = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'token-usage-stats-contract-'))
  if (options.withPricing !== false) {
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      version: 10,
      updatedAt: 1_780_000_000,
      currency: 'RMB',
      usdExchangeRate: 7.2,
      models: [{
        modelId: 'deepseek-chat',
        inputCostPerMillion: 2,
        outputCostPerMillion: 8,
        cacheReadCostPerMillion: 0.5,
      }],
    }))
  }
  await writeFile(join(dir, 'sessions.json'), JSON.stringify({
    'root-1': { title: 'Root Session', cwd: '/repo/demo' },
    'child-1': { parentSession: 'root-1', origin: 'subagent', title: 'Subagent', cwd: '/repo/demo' },
  }))
  const records: UsageRecord[] = [
    {
      requestId: 'req-1',
      time: Date.UTC(2026, 2, 10, 4, 0, 0),
      sessionId: 'root-1',
      model: 'deepseek-chat',
      provider: 'deepseek-api',
      usage: { inputTokens: 500_000, outputTokens: 100_000, cacheReadTokens: 200_000 },
    },
    {
      requestId: 'req-2',
      time: Date.UTC(2026, 2, 10, 4, 5, 0),
      sessionId: 'child-1',
      model: 'deepseek-chat',
      provider: 'zhipu-plan',
      usage: { inputTokens: 250_000, outputTokens: 50_000 },
    },
  ]
  const dayFile = join(dir, 'usage-2026-03-10.jsonl')
  await writeFile(dayFile, `${records.map(r => JSON.stringify(r)).join('\n')}\n`)
  if (options.historyIncomplete) {
    // Seed rollup from the frozen day file, then remove raw source and change pricing.
    const route = createStatsRoute(() => dir)
    await callRoute(route, STATS_PATH)
    await unlink(dayFile)
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      version: 11,
      updatedAt: 1_780_000_100,
      currency: 'RMB',
      usdExchangeRate: 7.2,
      models: [{
        modelId: 'deepseek-chat',
        inputCostPerMillion: 4,
        outputCostPerMillion: 8,
        cacheReadCostPerMillion: 0.5,
      }],
    }))
  }
  return dir
}

async function callRoute(route: ReturnType<typeof createStatsRoute>, url: string): Promise<{ status: number; json: unknown; text: string }> {
  const { res, captured } = fakeResponse()
  await route.handler(fakeRequest(url), res)
  let json: unknown
  try { json = JSON.parse(captured.body) } catch { json = undefined }
  return { status: captured.status, json, text: captured.body }
}

afterEach(() => {
  clearUsageViewCache()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('stats contracts & client decoders', () => {
  it('round-trips all five real stats-route response shapes and preserves slim wire boundaries', async () => {
    const dir = await seedFixtureDir()
    const route = createStatsRoute(() => dir, {
      providerNames: async () => ({ 'deepseek-api': 'DeepSeek 官方', 'zhipu-plan': '智谱 Coding' }),
      contextHealthEnabled: () => false,
    })

    // 1. whole/full
    const wholeRes = await callRoute(route, STATS_PATH)
    expect(wholeRes.status).toBe(200)
    const whole = decodeWholeStats(wholeRes.json)
    expect(whole.scope).toBe('whole')
    expect(whole.byModel).toHaveLength(1)
    expect(whole.projectRows?.length).toBeGreaterThan(0)
    expect(whole.sessionRows.length).toBeGreaterThan(0)
    expect(whole.contextHealthOverview).toBeUndefined()

    // 2. whole/providers
    const providersRes = await callRoute(route, STATS_PATH + encodeStatsQuery({ fields: 'providers' }))
    expect(providersRes.status).toBe(200)
    expect(providersRes.json).not.toHaveProperty('totalCost')
    expect(providersRes.json).not.toHaveProperty('sessionRows')
    const providers = decodeProvidersStats(providersRes.json)
    expect(providers.scope).toBe('whole')
    expect(providers.byProvider.map(r => r.provider).sort()).toEqual(['deepseek-api', 'zhipu-plan'])
    expect(providers.providerNames?.['deepseek-api']).toBe('DeepSeek 官方')

    // 3. session/chip
    const chipRes = await callRoute(route, STATS_PATH + encodeStatsQuery({ root: 'root-1', scope: 'subtree', fields: 'chip' }))
    expect(chipRes.status).toBe(200)
    expect(chipRes.json).not.toHaveProperty('byModel')
    expect(chipRes.json).not.toHaveProperty('pricing')
    expect(chipRes.json).not.toHaveProperty('requestDetails')
    const chip = decodeSessionChipStats(chipRes.json)
    expect(chip.scope).toBe('session')
    expect(chip.sessionIds).toEqual(['root-1', 'child-1'])
    expect(chip.total.requests).toBe(2)
    expect('byModel' in chip).toBe(false)
    expect('pricing' in chip).toBe(false)

    // 4. session/session
    const detailRes = await callRoute(route, STATS_PATH + encodeStatsQuery({ root: 'root-1', scope: 'subtree', fields: 'session' }))
    expect(detailRes.status).toBe(200)
    expect(detailRes.json).not.toHaveProperty('pricing')
    expect(detailRes.json).not.toHaveProperty('byHour')
    const detail = decodeSessionDetailStats(detailRes.json)
    expect(detail.scope).toBe('session')
    expect(detail.byModel).toHaveLength(1)
    expect(detail.requestSeries.length).toBeGreaterThan(0)
    expect(detail.contextHealth).toBeUndefined()

    // 5. legacy session/full (explicit sessionId & default/full fields)
    const legacyFullRes = await callRoute(route, `${STATS_PATH}?sessionId=root-1&fields=full`)
    expect(legacyFullRes.status).toBe(200)
    const legacyFull = legacyFullRes.json as Extract<StatsPayload, { scope: 'session'; pricing: unknown }>
    expect(legacyFull.scope).toBe('session')
    expect(legacyFull.sessionIds).toEqual(['root-1'])
    expect(Array.isArray(legacyFull.requestSeries)).toBe(true)
    expect(legacyFull.pricing).toBeDefined()
    expect(legacyFull).not.toHaveProperty('requestDetails')
  })

  it('decodes pricing-unavailable, history-incomplete, and empty-range fixtures cleanly', async () => {
    const noPriceDir = await seedFixtureDir({ withPricing: false })
    const noPriceRoute = createStatsRoute(() => noPriceDir)
    const noPriceWhole = decodeWholeStats((await callRoute(noPriceRoute, STATS_PATH)).json)
    expect(noPriceWhole.costState).toBe('pricing-unavailable')
    const noPriceChip = decodeSessionChipStats((await callRoute(noPriceRoute, STATS_PATH + encodeStatsQuery({ root: 'root-1', scope: 'self', fields: 'chip' }))).json)
    expect(noPriceChip.costState).toBe('pricing-unavailable')

    const incompleteDir = await seedFixtureDir({ historyIncomplete: true })
    const incompleteRoute = createStatsRoute(() => incompleteDir)
    const incompleteWhole = decodeWholeStats((await callRoute(incompleteRoute, STATS_PATH)).json)
    expect(incompleteWhole.costState).toBe('history-incomplete')
    const incompleteDetail = decodeSessionDetailStats((await callRoute(incompleteRoute, STATS_PATH + encodeStatsQuery({ root: 'root-1', scope: 'self', fields: 'session' }))).json)
    expect(incompleteDetail.costState).toBe('history-incomplete')

    const emptyDir = await mkdtemp(join(tmpdir(), 'token-usage-stats-empty-'))
    const emptyRoute = createStatsRoute(() => emptyDir)
    const emptyWhole = decodeWholeStats((await callRoute(emptyRoute, STATS_PATH)).json)
    expect(emptyWhole.total.requests).toBe(0)
    expect(emptyWhole.byModel).toEqual([])
    const emptyProviders = decodeProvidersStats((await callRoute(emptyRoute, STATS_PATH + encodeStatsQuery({ fields: 'providers' }))).json)
    expect(emptyProviders.byProvider).toEqual([])
  })

  it('handles older-host compatibility for providers full-payload fallback and missing projectRows', async () => {
    const dir = await seedFixtureDir()
    const route = createStatsRoute(() => dir, {
      providerNames: async () => ({ 'deepseek-api': 'DeepSeek 官方' }),
    })
    const wholeRaw = (await callRoute(route, STATS_PATH)).json as Record<string, unknown>

    // Older host ignores fields=providers and returns whole/full: decoder picks only valid byProvider & providerNames.
    const providersFromWhole = decodeProvidersStats(wholeRaw)
    expect(providersFromWhole).toEqual({
      scope: 'whole',
      byProvider: wholeRaw['byProvider'],
      providerNames: { 'deepseek-api': 'DeepSeek 官方' },
    })
    expect('totalCost' in providersFromWhole).toBe(false)

    // Older host omits projectRows: decoder leaves projectRows undefined so dashboard folds sessionRows.
    const { projectRows: _omitted, ...legacyWholeRaw } = wholeRaw
    const legacyWhole = decodeWholeStats(legacyWholeRaw)
    expect(legacyWhole.projectRows).toBeUndefined()
    expect(legacyWhole.sessionRows.length).toBeGreaterThan(0)

    // Older host omits byProvider completely: providers decoder throws so dialog enters fallback mode.
    const { byProvider: _missingProviders, ...withoutProviders } = wholeRaw
    expect(() => decodeProvidersStats(withoutProviders)).toThrow(/byProvider/)
  })

  it('rejects explicit scope mismatches, missing required fields, non-arrays, and non-finite numbers', () => {
    const validTotals = { requests: 1, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }
    expect(() => decodeWholeStats({ scope: 'session', total: validTotals, totalCost: 1, byModel: [], byDay: [], byHour: [] })).toThrow(/scope/)
    expect(() => decodeProvidersStats({ scope: 'session', byProvider: [] })).toThrow(/scope/)
    expect(() => decodeSessionChipStats({ scope: 'whole', total: validTotals, totalCost: 1 })).toThrow(/scope/)
    expect(() => decodeSessionDetailStats({ scope: 'whole', total: validTotals, totalCost: 1, byModel: [] })).toThrow(/scope/)

    expect(() => decodeSessionChipStats({ scope: 'session', total: { ...validTotals, requests: Number.NaN }, totalCost: 1 })).toThrow(/total/)
    expect(() => decodeSessionChipStats({ scope: 'session', total: validTotals, totalCost: Number.POSITIVE_INFINITY })).toThrow(/totalCost/)
    expect(() => decodeSessionDetailStats({ scope: 'session', total: validTotals, totalCost: 1 })).toThrow(/byModel/)
    expect(() => decodeSessionDetailStats({ scope: 'session', total: validTotals, totalCost: 1, byModel: [{ model: 'm', totals: validTotals, cost: Number.NaN }] })).toThrow(/byModel/)
    expect(() => decodeSessionDetailStats({ scope: 'session', total: validTotals, totalCost: 1, byModel: [], sideConversations: [{ id: '' }] })).toThrow(/sideConversations/)
    expect(() => decodeSessionDetailStats({ scope: 'session', total: validTotals, totalCost: 1, byModel: [], parentSession: { id: '' } })).toThrow(/parentSession/)
    expect(() => decodeWholeStats({ scope: 'whole', total: validTotals, totalCost: 1, byModel: 'nope', byDay: [], byHour: [] })).toThrow(/byModel/)
    expect(() => decodeWholeStats({ scope: 'whole', total: validTotals, totalCost: 1, byModel: [], byDay: [], byHour: null })).toThrow(/byHour/)
    expect(() => decodeWholeStats({ scope: 'whole', total: validTotals, totalCost: 1, byModel: [], byDay: [], byHour: [], heatmapDays: [{ day: 'bad', tokens: 1, requests: 1 }] })).toThrow(/heatmapDays/)
    expect(() => decodeWholeStats({ scope: 'whole', total: validTotals, totalCost: 1, byModel: [], byDay: [], byHour: [], heatmapEndDay: 'bad-day' })).toThrow(/heatmapEndDay/)
    expect(() => decodeWholeStats({
      scope: 'whole',
      total: validTotals,
      totalCost: 1,
      byModel: [],
      byDay: [],
      byHour: [],
      periodComparison: {
        currentFrom: '2026-12-19',
        currentTo: '2026-12-25',
        spanDays: 0,
        previousFrom: '2026-12-12',
        previousTo: '2026-12-18',
        previousTotal: validTotals,
      },
    })).toThrow(/periodComparison/)

    const withHeatmap = decodeWholeStats({
      scope: 'whole',
      total: validTotals,
      totalCost: 1,
      byModel: [],
      byDay: [],
      byHour: [],
      heatmapDays: [{ day: '2026-12-25', tokens: 15, requests: 1, cost: 0.12 }],
      heatmapEndDay: '2026-12-25',
      periodComparison: {
        currentFrom: '2026-12-19',
        currentTo: '2026-12-25',
        spanDays: 7,
        previousFrom: '2026-12-12',
        previousTo: '2026-12-18',
        previousTotal: validTotals,
        previousCost: 0.8,
      },
    })
    expect(withHeatmap.heatmapDays).toEqual([{ day: '2026-12-25', tokens: 15, requests: 1, cost: 0.12 }])
    expect(withHeatmap.heatmapEndDay).toBe('2026-12-25')
    expect(withHeatmap.periodComparison).toEqual({
      currentFrom: '2026-12-19',
      currentTo: '2026-12-25',
      spanDays: 7,
      previousFrom: '2026-12-12',
      previousTo: '2026-12-18',
      previousTotal: validTotals,
      previousCost: 0.8,
    })

    // Preserves authoritative sideConversations and parentSession for archived drill-down / back nav.
    const withSide = decodeSessionDetailStats({
      scope: 'session',
      total: validTotals,
      totalCost: 1,
      byModel: [],
      sideConversations: [{ id: 'side-archived', title: 'Archived side' }],
      parentSession: { id: 'root-parent', title: 'Root chat' },
    })
    expect(withSide.sideConversations).toEqual([{ id: 'side-archived', title: 'Archived side' }])
    expect(withSide.parentSession).toEqual({ id: 'root-parent', title: 'Root chat' })
  })

  it('forwards AbortSignal and surfaces HTTP failures in fetchStats', async () => {
    const controller = new AbortController()
    const fetchMock = vi.fn(async () => new Response('boom', { status: 503 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(fetchStats({ intent: 'whole', from: '2026-03-01', to: '2026-03-10' }, { signal: controller.signal }))
      .rejects.toThrow('HTTP 503')
    expect(fetchMock).toHaveBeenCalledWith(
      statsQueryUrl({ intent: 'whole', from: '2026-03-01', to: '2026-03-10' }),
      expect.objectContaining({
        headers: { accept: 'application/json' },
        signal: controller.signal,
      }),
    )
  })

  it('validates Gregorian calendar dates identically across stats route, export route, and agent tool', async () => {
    const dir = await seedFixtureDir()
    const statsRoute = createStatsRoute(() => dir)
    const exportRoute = createExportRoute(() => dir)
    const tool = createTokenUsageStatsTool({ dir: () => dir })
    const toolCtx = { sessionId: 'root-1' } as ToolRunContext

    // Impossible date: 2026-02-30
    expect((await callRoute(statsRoute, `${STATS_PATH}?from=2026-02-30`)).status).toBe(400)
    const expInvalid = fakeResponse()
    await exportRoute.handler(fakeRequest(`${EXPORT_PATH}?kind=daily&from=2026-02-30`), expInvalid.res)
    expect(expInvalid.captured.status).toBe(400)
    await expect(tool.execute({ from: '2026-02-30' }, toolCtx)).rejects.toThrow(/valid YYYY-MM-DD date/)

    // Inverted range: from > to
    expect((await callRoute(statsRoute, `${STATS_PATH}?from=2026-03-10&to=2026-03-01`)).status).toBe(400)
    const expInverted = fakeResponse()
    await exportRoute.handler(fakeRequest(`${EXPORT_PATH}?kind=daily&from=2026-03-10&to=2026-03-01`), expInverted.res)
    expect(expInverted.captured.status).toBe(400)
    await expect(tool.execute({ from: '2026-03-10', to: '2026-03-01' }, toolCtx)).rejects.toThrow(/must not be after/)

    // Valid leap day: 2028-02-29
    expect((await callRoute(statsRoute, `${STATS_PATH}?from=2028-02-29&to=2028-02-29`)).status).toBe(200)
    const expLeap = fakeResponse()
    await exportRoute.handler(fakeRequest(`${EXPORT_PATH}?kind=daily&from=2028-02-29&to=2028-02-29`), expLeap.res)
    expect(expLeap.captured.status).toBe(200)
    await expect(tool.execute({ from: '2028-02-29', to: '2028-02-29' }, toolCtx)).resolves.toBeDefined()
  })

  it('keeps chip cache isolated from session-detail cache while allowing detail projection to chip', () => {
    const chip: SessionChipStatsPayload = {
      scope: 'session',
      sessionIds: ['s-1'],
      total: { requests: 1, inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 },
      totalCost: 0.5,
      costState: 'ready',
      unpricedModels: [],
      currency: 'CNY',
      usdExchangeRate: 7,
    }
    const detail: SessionDetailStatsPayload = {
      ...chip,
      byModel: [{ model: 'deepseek-chat', totals: chip.total, cost: 0.5 }],
      modelResolutions: [],
      byDay: [],
      byProvider: [],
      requestSeries: [],
    }
    setCostPillSelfCache('s-chip-only', chip)
    expect(getCostPillSelfCache('s-chip-only')?.summary).toEqual(chip)
    expect(getUsageViewCache('s-chip-only', 'session')).toBeUndefined()

    setUsageViewCache('s-detail', 'session', detail)
    const projected: SessionChipStatsPayload | undefined = getUsageViewCache('s-detail', 'session')?.summary
    expect(projected?.totalCost).toBe(0.5)
  })
})
