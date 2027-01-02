import { mkdtemp, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { MAX_EXPORT_RECORDS, UTF8_BOM } from '../src/csv-export.ts'
import { createExportRoute, EXPORT_PATH } from '../src/export-route.ts'
import { createStatsRoute, STATS_PATH, UNTITLED_PROJECT_KEY } from '../src/stats-route.ts'

interface CapturedResponse {
  status: number
  headers: Record<string, string | string[] | number | undefined>
  body: string
}

function fakeRequest(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return { method: 'GET', headers: {}, ...overrides } as IncomingMessage
}

function fakeResponse(): { res: ServerResponse; captured: CapturedResponse } {
  const captured: CapturedResponse = { status: 200, headers: {}, body: '' }
  const res = {
    writeHead: vi.fn((status: number, headers: Record<string, string | number>) => {
      captured.status = status
      captured.headers = { ...captured.headers, ...headers }
    }),
    end: vi.fn((body?: unknown) => {
      if (typeof body === 'string') captured.body += body
    }),
  } as unknown as ServerResponse
  return { res, captured }
}

async function seedFixtureDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'token-usage-export-route-'))
  // 2026-12-06 15:00 local (15:00 in UTC+8 falls inside peak 14:00-18:00; use UTC+8 aligned epoch ms).
  const peakTime = Date.UTC(2026, 11, 6, 7, 0, 0) // 15:00 UTC+8
  const offPeakTime = Date.UTC(2026, 11, 6, 15, 0, 0) // 23:00 UTC+8
  const prevDayTime = Date.UTC(2026, 11, 5, 10, 0, 0)

  const rows = [
    {
      requestId: 'r1',
      time: prevDayTime,
      sessionId: 'root-1',
      model: 'deepseek-chat',
      provider: 'ds-main',
      usage: { inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 1_000_000 },
      latencyMs: 1200,
      firstTokenLatencyMs: 200,
    },
    {
      requestId: 'r2',
      time: peakTime,
      sessionId: 'child-1',
      model: 'ds-alias',
      provider: 'ds-main',
      usage: { inputTokens: 500_000, outputTokens: 0, cacheReadTokens: 500_000 },
      latencyMs: 800,
    },
    {
      requestId: 'r3',
      time: offPeakTime,
      sessionId: 'root-2',
      model: 'unpriced-model',
      usage: { inputTokens: 100, outputTokens: 50 },
    },
  ]

  const byDay = new Map<string, string[]>()
  for (const row of rows) {
    const dt = new Date(row.time)
    const day = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
    const list = byDay.get(day) ?? []
    list.push(JSON.stringify(row))
    byDay.set(day, list)
  }
  for (const [day, lines] of byDay) {
    await writeFile(join(dir, `usage-${day}.jsonl`), lines.join('\n') + '\n')
  }

  await writeFile(join(dir, 'sessions.json'), JSON.stringify({
    'root-1': { title: 'Repo Work', cwd: 'D:/Code/my-repo/.dsh/gitworktree/main' },
    'child-1': { parentSession: 'root-1', origin: 'subagent' },
    'root-2': { title: 'Orphan Session' },
  }))

  await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
    version: 1,
    updatedAt: 1_780_000_000,
    currency: 'RMB',
    usdExchangeRate: 8,
    models: [
      {
        modelId: 'deepseek-chat',
        aliasPatterns: ['^ds-alias$'],
        inputCostPerMillion: 2,
        outputCostPerMillion: 4,
        cacheReadCostPerMillion: 0.5,
        dailySlots: [
          {
            windows: [{ startMinute: 14 * 60, endMinute: 18 * 60 }],
            inputCostPerMillion: 4,
            outputCostPerMillion: 8,
            cacheReadCostPerMillion: 1,
          },
        ],
      },
    ],
  }))

  return dir
}

describe('createExportRoute', () => {
  it('enforces admission, same-origin, method, and query validation', async () => {
    const dir = await seedFixtureDir()
    const route = createExportRoute(() => dir, {
      admission: req => (req.headers.authorization === 'bad' ? 401 : undefined),
    })

    // 401 from admission
    {
      const { res, captured } = fakeResponse()
      await route.handler(fakeRequest({ url: EXPORT_PATH, headers: { authorization: 'bad' } }), res)
      expect(captured.status).toBe(401)
      expect(captured.body).toBe('unauthorized')
    }

    // 403 from cross-site fetch
    {
      const { res, captured } = fakeResponse()
      await route.handler(fakeRequest({ url: EXPORT_PATH, headers: { 'sec-fetch-site': 'cross-site' } }), res)
      expect(captured.status).toBe(403)
    }

    // 405 for non-GET
    {
      const { res, captured } = fakeResponse()
      await route.handler(fakeRequest({ method: 'POST', url: EXPORT_PATH }), res)
      expect(captured.status).toBe(405)
    }

    // 400 for invalid kind
    {
      const { res, captured } = fakeResponse()
      await route.handler(fakeRequest({ url: `${EXPORT_PATH}?kind=bogus` }), res)
      expect(captured.status).toBe(400)
    }

    // 400 for invalid dates or reversed range
    for (const badQuery of ['?from=2026-12', '?to=bad', '?from=2026-02-29', '?to=2026-12-32', '?from=2026-12-10&to=2026-12-01']) {
      const { res, captured } = fakeResponse()
      await route.handler(fakeRequest({ url: EXPORT_PATH + badQuery }), res)
      expect(captured.status).toBe(400)
      expect(captured.body).toBe('invalid filter')
    }
  })

  it('preserves the default daily export and accepts blank and one-sided leap-day filters', async () => {
    const dir = await seedFixtureDir()
    const route = createExportRoute(() => dir)
    for (const [query, suffix] of [
      ['?from=&to=', 'all'],
      ['?from=2000-02-29&to=', '2000-02-29_onwards'],
      ['?from=&to=2028-02-29', 'until_2028-02-29'],
    ]) {
      const { res, captured } = fakeResponse()
      await route.handler(fakeRequest({ url: EXPORT_PATH + query }), res)
      expect(captured.status).toBe(200)
      expect(captured.headers['content-disposition']).toBe(`attachment; filename="token-usage-daily-${suffix}.csv"`)
      expect(captured.body.startsWith(UTF8_BOM)).toBe(true)
    }
  })

  it('serves all six export kinds with security/download headers and matches stats-route semantics', async () => {
    const dir = await seedFixtureDir()
    const providerNames = async () => ({ 'ds-main': 'DeepSeek Main' })
    const exportRoute = createExportRoute(() => dir, {
      currency: () => 'USD',
      providerNames,
    })
    const statsRoute = createStatsRoute(() => dir, {
      currency: () => 'USD',
      providerNames,
    })

    // Cross-check daily total cost against stats-route
    const { res: statsRes, captured: statsCap } = fakeResponse()
    await statsRoute.handler(fakeRequest({ url: STATS_PATH }), statsRes)
    expect(statsCap.status).toBe(200)
    const statsPayload = JSON.parse(statsCap.body) as { totalCost: number; usdExchangeRate: number }

    const { res: dailyRes, captured: dailyCap } = fakeResponse()
    await exportRoute.handler(fakeRequest({ url: `${EXPORT_PATH}?kind=daily&lang=en` }), dailyRes)
    expect(dailyCap.status).toBe(200)
    expect(dailyCap.headers['content-type']).toBe('text/csv; charset=utf-8')
    expect(dailyCap.headers['cache-control']).toBe('no-store')
    expect(dailyCap.headers['x-content-type-options']).toBe('nosniff')
    expect(dailyCap.headers['content-disposition']).toBe('attachment; filename="token-usage-daily-all.csv"')
    expect(dailyCap.headers['x-token-usage-truncated']).toBeUndefined()
    expect(dailyCap.body.startsWith(UTF8_BOM)).toBe(true)

    const dailyLines = dailyCap.body.slice(UTF8_BOM.length).split('\r\n').filter(Boolean)
    const dailyHeaders = dailyLines[0]!.split(',')
    const costIdx = dailyHeaders.indexOf('Cost (USD)')
    const savedIdx = dailyHeaders.indexOf('Cache Saved (USD)')
    expect(costIdx).toBeGreaterThanOrEqual(0)
    expect(savedIdx).toBe(dailyHeaders.length - 1)
    const exportedUsdSum = dailyLines.slice(1).reduce((sum, line) => sum + Number(line.split(',')[costIdx]), 0)
    expect(exportedUsdSum).toBeCloseTo(statsPayload.totalCost / statsPayload.usdExchangeRate, 4)

    // Project filter (`UNTITLED_PROJECT_KEY`) reconciles with root-2
    const { res: projRes, captured: projCap } = fakeResponse()
    await exportRoute.handler(fakeRequest({ url: `${EXPORT_PATH}?kind=session&project=${UNTITLED_PROJECT_KEY}&lang=zh` }), projRes)
    expect(projCap.status).toBe(200)
    const projLines = projCap.body.slice(UTF8_BOM.length).split('\r\n').filter(Boolean)
    expect(projLines).toHaveLength(2)
    expect(projLines[1]).toContain('root-2,Orphan Session,未归属')

    // Model + provider + records views
    for (const kind of ['project', 'model', 'provider', 'records'] as const) {
      const { res, captured } = fakeResponse()
      await exportRoute.handler(fakeRequest({ url: `${EXPORT_PATH}?kind=${kind}&lang=en` }), res)
      expect(captured.status).toBe(200)
      expect(captured.body.startsWith(UTF8_BOM)).toBe(true)
    }

    // Records view with project=my-repo filters out root-2 and shows canonical model + provider display name
    const { res: recRes, captured: recCap } = fakeResponse()
    await exportRoute.handler(fakeRequest({ url: `${EXPORT_PATH}?kind=records&project=my-repo&lang=en` }), recRes)
    expect(recCap.status).toBe(200)
    const recLines = recCap.body.slice(UTF8_BOM.length).split('\r\n').filter(Boolean)
    expect(recLines).toHaveLength(3)
    expect(recLines[1]).toContain(',my-repo,root-1,Repo Work,deepseek-chat,DeepSeek Main,')
    expect(recLines[2]).toContain(',my-repo,child-1,Repo Work,deepseek-chat,DeepSeek Main,')
  })

  it('sets x-token-usage-truncated header when records exceed MAX_EXPORT_RECORDS', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-export-trunc-'))
    const dayTime = Date.UTC(2026, 11, 6, 12, 0, 0)
    const dt = new Date(dayTime)
    const day = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
    const lines: string[] = []
    for (let i = 0; i < MAX_EXPORT_RECORDS + 3; i += 1) {
      lines.push(JSON.stringify({
        requestId: `req-${i}`,
        time: dayTime + i,
        sessionId: 's1',
        model: 'deepseek-chat',
        usage: { inputTokens: 1, outputTokens: 1 },
      }))
    }
    await writeFile(join(dir, `usage-${day}.jsonl`), lines.join('\n') + '\n')

    const route = createExportRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ url: `${EXPORT_PATH}?kind=records&from=${day}&to=${day}` }), res)
    expect(captured.status).toBe(200)
    expect(captured.headers['x-token-usage-truncated']).toBe('true')
    expect(captured.headers['content-disposition']).toBe(`attachment; filename="token-usage-records-${day}.csv"`)
    const outLines = captured.body.slice(UTF8_BOM.length).split('\r\n').filter(Boolean)
    expect(outLines).toHaveLength(MAX_EXPORT_RECORDS + 1)
  })

  it('zeros excluded provider costs across all 6 CSV kinds while preserving tokens, objective peak, and billing status', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-export-excl-'))
    const peakTime = Date.UTC(2026, 11, 6, 7, 0, 0) // 15:00 UTC+8 (peak)
    const offPeakTime = Date.UTC(2026, 11, 6, 15, 0, 0) // 23:00 UTC+8 (off-peak)
    const dt = new Date(peakTime)
    const day = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`

    await writeFile(join(dir, `usage-${day}.jsonl`), [
      JSON.stringify({
        requestId: 'r-sub-peak',
        time: peakTime,
        sessionId: 'sess-sub',
        model: 'deepseek-chat',
        provider: 'sub-plan',
        usage: { inputTokens: 1_000_000, outputTokens: 500_000 },
      }),
      JSON.stringify({
        requestId: 'r-sub-unpriced',
        time: peakTime + 1000,
        sessionId: 'sess-sub',
        model: 'mystery-model',
        provider: 'sub-plan',
        usage: { inputTokens: 100_000, outputTokens: 50_000 },
      }),
      JSON.stringify({
        requestId: 'r-payg',
        time: offPeakTime,
        sessionId: 'sess-payg',
        model: 'deepseek-chat',
        provider: 'payg-api',
        usage: { inputTokens: 1_000_000, outputTokens: 0 },
      }),
    ].join('\n') + '\n')

    await writeFile(join(dir, 'sessions.json'), JSON.stringify({
      'sess-sub': { title: 'Sub Session', cwd: 'D:/Code/proj-sub' },
      'sess-payg': { title: 'Payg Session', cwd: 'D:/Code/proj-payg' },
    }))

    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      version: 1,
      updatedAt: 1_780_000_000,
      currency: 'RMB',
      usdExchangeRate: 8,
      models: [{
        modelId: 'deepseek-chat',
        inputCostPerMillion: 2,
        outputCostPerMillion: 4,
        dailySlots: [{
          windows: [{ startMinute: 14 * 60, endMinute: 18 * 60 }],
          inputCostPerMillion: 4,
          outputCostPerMillion: 8,
        }],
      }],
    }))

    let excluded = new Set(['sub-plan'])
    const route = createExportRoute(() => dir, {
      currency: () => 'CNY',
      providerNames: async () => ({ 'sub-plan': 'Coding Plan', 'payg-api': 'Official API' }),
      excludedCostProviders: () => excluded,
    })

    const fetchCsv = async (url: string): Promise<string[]> => {
      const { res, captured } = fakeResponse()
      await route.handler(fakeRequest({ url }), res)
      expect(captured.status).toBe(200)
      return captured.body.slice(UTF8_BOM.length).split('\r\n').filter(Boolean)
    }

    // 1. provider CSV: sub-plan is Not included and 0.0000; payg-api is Included and 2.0000
    const providerLinesEn = await fetchCsv(`${EXPORT_PATH}?kind=provider&lang=en`)
    expect(providerLinesEn).toHaveLength(3)
    expect(providerLinesEn.find(line => line.startsWith('Coding Plan,sub-plan,'))).toContain(',1650000,1100000,0,0,550000,0.0,Not included,0.0000')
    expect(providerLinesEn.find(line => line.startsWith('Official API,payg-api,'))).toContain(',1000000,1000000,0,0,0,0.0,Included,2.0000')

    const providerLinesZh = await fetchCsv(`${EXPORT_PATH}?kind=provider&lang=zh`)
    expect(providerLinesZh.find(line => line.startsWith('Coding Plan,sub-plan,'))).toContain(',不计入,0.0000')
    expect(providerLinesZh.find(line => line.startsWith('Official API,payg-api,'))).toContain(',计入,2.0000')

    // 2. records CSV: excluded rows show Not included & 0.0000 while keeping objective Peak label
    const recordLinesEn = await fetchCsv(`${EXPORT_PATH}?kind=records&lang=en`)
    expect(recordLinesEn).toHaveLength(4)
    expect(recordLinesEn[1]).toContain(',deepseek-chat,Coding Plan,1500000,1000000,0,0,500000,0.0,Peak,,Not included,0.0000')
    expect(recordLinesEn[2]).toContain(',mystery-model,Coding Plan,150000,100000,0,0,50000,0.0,,,Not included,0.0000')
    expect(recordLinesEn[3]).toContain(',deepseek-chat,Official API,1000000,1000000,0,0,0,0.0,Off-peak,,Included,2.0000')

    // 3. daily, project, model, session CSVs all zero excluded provider costs
    const dailyLines = await fetchCsv(`${EXPORT_PATH}?kind=daily&lang=en`)
    expect(dailyLines[1]).toBe(`${day},3,0,2650000,2100000,0,0,550000,0.0,0.0,2.0000,0.0000`)

    const projectLines = await fetchCsv(`${EXPORT_PATH}?kind=project&lang=en`)
    expect(projectLines.find(line => line.startsWith('proj-sub,'))).toBe('proj-sub,1,2,1650000,1100000,0,0,550000,0.0,0.0000')
    expect(projectLines.find(line => line.startsWith('proj-payg,'))).toBe('proj-payg,1,1,1000000,1000000,0,0,0,0.0,2.0000')

    const modelLines = await fetchCsv(`${EXPORT_PATH}?kind=model&lang=en`)
    expect(modelLines.find(line => line.startsWith('deepseek-chat,'))).toContain(',2,0,2500000,2000000,0,0,500000,0.0,,,2.0000,0.0000')

    const sessionLines = await fetchCsv(`${EXPORT_PATH}?kind=session&lang=en`)
    expect(sessionLines.find(line => line.startsWith('sess-sub,'))).toContain(',0.0000')
    expect(sessionLines.find(line => line.startsWith('sess-payg,'))).toContain(',2.0000')

    // Dynamic toggle off restores billed cost without rebuilding the route
    excluded = new Set()
    const restoredDaily = await fetchCsv(`${EXPORT_PATH}?kind=daily&lang=en`)
    expect(restoredDaily[1]).toBe(`${day},3,0,2650000,2100000,0,0,550000,0.0,80.0,10.0000,0.0000`)
  })

  it('filters CSV exports by provider and MISSING_PROVIDER_KEY across summary and records views', async () => {
    const dir = await seedFixtureDir()
    const route = createExportRoute(() => dir, {
      currency: () => 'CNY',
      providerNames: async () => ({ 'ds-main': 'DeepSeek Main' }),
    })

    const fetchCsv = async (url: string): Promise<string[]> => {
      const { res, captured } = fakeResponse()
      await route.handler(fakeRequest({ url }), res)
      expect(captured.status).toBe(200)
      return captured.body.slice(UTF8_BOM.length).split('\r\n').filter(Boolean)
    }

    const mainProviderRows = await fetchCsv(`${EXPORT_PATH}?kind=provider&lang=en&provider=ds-main`)
    expect(mainProviderRows).toHaveLength(2)
    expect(mainProviderRows[1]).toContain('DeepSeek Main,ds-main,')

    const mainRecords = await fetchCsv(`${EXPORT_PATH}?kind=records&lang=en&provider=ds-main`)
    expect(mainRecords).toHaveLength(3)
    expect(mainRecords.some(line => line.includes('unpriced-model'))).toBe(false)

    const missingRecords = await fetchCsv(`${EXPORT_PATH}?kind=records&lang=en&provider=__missing__`)
    expect(missingRecords).toHaveLength(2)
    expect(missingRecords[1]).toContain(',unpriced-model,')
    expect(missingRecords.some(line => line.includes('ds-main'))).toBe(false)

    const missingDaily = await fetchCsv(`${EXPORT_PATH}?kind=daily&lang=en&provider=__missing__`)
    expect(missingDaily).toHaveLength(2)
    expect(missingDaily[1]).toContain(',1,0,150,')
  })
})
