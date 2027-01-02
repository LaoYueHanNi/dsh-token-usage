import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { daysInclusive, eachDay, previousRangeOf, shiftDay } from '../src/bill-share.ts'
import { BILL_SHARE_PATH, createBillShareRoute } from '../src/bill-share-route.ts'
import type { BillShareSummary } from '../src/wire.ts'

interface CapturedResponse {
  status: number
  headers: Record<string, string | string[] | number | undefined>
  body: string
}

function fakeRequest(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return { method: 'GET', url: BILL_SHARE_PATH, headers: {}, ...overrides } as IncomingMessage
}

function fakeResponse(): { res: ServerResponse; captured: CapturedResponse } {
  const captured: CapturedResponse = { status: 200, headers: {}, body: '' }
  const res = {
    writeHead: (status: number, headers: Record<string, string | number>) => {
      captured.status = status
      for (const [key, value] of Object.entries(headers)) captured.headers[key.toLowerCase()] = value
    },
    end: (body?: unknown) => {
      if (typeof body === 'string') captured.body += body
    },
  } as unknown as ServerResponse
  return { res, captured }
}

function localDayKey(epochMs: number): string {
  const dt = new Date(epochMs)
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
}

async function writeRecordsByDay(dir: string, rows: readonly Record<string, unknown>[]): Promise<void> {
  const byDay = new Map<string, string[]>()
  for (const row of rows) {
    const day = localDayKey(Number(row.time))
    const list = byDay.get(day) ?? []
    list.push(JSON.stringify(row))
    byDay.set(day, list)
  }
  for (const [day, lines] of byDay) {
    await writeFile(join(dir, `usage-${day}.jsonl`), `${lines.join('\n')}\n`, 'utf8')
  }
}

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

/** Two current days (Mar 10–11, 2026) plus one previous-range record on Mar 9. */
async function seedBillData(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-bill-share-'))
  tempDirs.push(dir)

  // UTC+8: 15:00 peak slot (14:00–18:00) and 23:00 base-price off-peak.
  const peak = Date.UTC(2026, 2, 10, 7, 0, 0)
  const offPeak = Date.UTC(2026, 2, 10, 15, 0, 0)
  const otherModelOffPeak = Date.UTC(2026, 2, 11, 12, 0, 0)
  const previous = Date.UTC(2026, 2, 9, 12, 0, 0)

  await writeRecordsByDay(dir, [
    {
      requestId: 'bill-1',
      time: peak,
      sessionId: 'root-alpha',
      model: 'deepseek-chat',
      provider: 'ds-billed',
      latencyMs: 12_000,
      usage: { inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 2_000_000 },
    },
    {
      requestId: 'bill-2',
      time: offPeak,
      sessionId: 'child-alpha',
      model: 'deepseek-chat',
      provider: 'ds-billed',
      latencyMs: 8_500,
      usage: { inputTokens: 500_000, outputTokens: 100_000, cacheReadTokens: 1_000_000 },
    },
    {
      requestId: 'bill-3',
      time: otherModelOffPeak,
      sessionId: 'root-beta',
      model: 'deepseek-reasoner',
      provider: 'sub-flat',
      latencyMs: 15_500,
      usage: { inputTokens: 400_000, outputTokens: 200_000, cacheReadTokens: 100_000 },
    },
    {
      requestId: 'bill-prev',
      time: previous,
      sessionId: 'root-alpha',
      model: 'deepseek-chat',
      provider: 'ds-billed',
      usage: { inputTokens: 250_000, outputTokens: 0 },
    },
  ])

  await writeFile(
    join(dir, 'sessions.json'),
    JSON.stringify({
      'root-alpha': { title: 'Alpha', cwd: '/workspace/alpha-project' },
      'child-alpha': { parentSession: 'root-alpha', origin: 'subagent' },
      'root-beta': { title: 'Beta', cwd: '/workspace/beta-project' },
    }),
    'utf8',
  )

  await writeFile(
    join(dir, 'pricing.ccsa.json'),
    JSON.stringify({
      version: 1,
      updatedAt: 1_780_000_000,
      currency: 'RMB',
      usdExchangeRate: 8,
      models: [
        {
          modelId: 'deepseek-chat',
          inputCostPerMillion: 2,
          outputCostPerMillion: 8,
          cacheReadCostPerMillion: 0.2,
          dailySlots: [
            {
              windows: [{ startMinute: 14 * 60, endMinute: 18 * 60 }],
              inputCostPerMillion: 4,
              outputCostPerMillion: 16,
              cacheReadCostPerMillion: 0.4,
            },
          ],
        },
        {
          modelId: 'deepseek-reasoner',
          inputCostPerMillion: 4,
          outputCostPerMillion: 16,
          cacheReadCostPerMillion: 1,
        },
      ],
    }),
    'utf8',
  )

  return dir
}

async function fetchBillShare(
  dir: string,
  query: string,
  options: Parameters<typeof createBillShareRoute>[1] = {},
): Promise<{ status: number; headers: CapturedResponse['headers']; payload: BillShareSummary; body: string }> {
  const route = createBillShareRoute(() => dir, options)
  const { res, captured } = fakeResponse()
  await route.handler(fakeRequest({ url: `${BILL_SHARE_PATH}?${query}` }), res)
  return {
    status: captured.status,
    headers: captured.headers,
    body: captured.body,
    payload: captured.status === 200
      ? JSON.parse(captured.body) as BillShareSummary
      : (undefined as unknown as BillShareSummary),
  }
}

describe('bill-share date helpers', () => {
  it('shifts across month/year boundaries and computes equal-length previous ranges', () => {
    expect(shiftDay('2026-12-01', -1)).toBe('2026-11-30')
    expect(shiftDay('2026-12-31', 1)).toBe('2027-01-01')
    expect(daysInclusive('2026-12-01', '2026-12-15')).toBe(15)
    expect(daysInclusive('2026-12-15', '2026-12-01')).toBe(0)
    expect(eachDay('2026-12-30', '2027-01-02')).toEqual([
      '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02',
    ])
    expect(previousRangeOf('2026-03-10', '2026-03-11')).toEqual({ from: '2026-03-08', to: '2026-03-09' })
    expect(previousRangeOf('2026-03-10', '2026-03-10')).toEqual({ from: '2026-03-09', to: '2026-03-09' })
  })
})

describe('bill-share route', () => {
  it('returns the range totals, daily points, model shares, savings, and previous-range delta', async () => {
    const dir = await seedBillData()
    const now = new Date(2026, 2, 15, 10, 0, 0)
    const { status, headers, payload } = await fetchBillShare(
      dir,
      'from=2026-03-10&to=2026-03-11',
      { now: () => now },
    )

    expect(status).toBe(200)
    expect(headers['content-type']).toContain('application/json')
    expect(headers['cache-control']).toBe('no-store')
    expect(payload.from).toBe('2026-03-10')
    expect(payload.to).toBe('2026-03-11')
    expect(payload.days).toBe(2)
    expect(payload.generatedAt).toBe(now.getTime())
    expect(payload.hasData).toBe(true)
    expect(payload.privacy).toEqual({ anonProject: false, hideCost: false })

    expect(payload.requests).toBe(3)
    expect(payload.totalTokens).toBe(5_800_000)
    expect(payload.totalLatencyMs).toBe(36_000)
    expect(payload.inputTokens).toBe(1_900_000)
    expect(payload.outputTokens).toBe(800_000)
    expect(payload.cacheReadTokens).toBe(3_100_000)
    expect(payload.cacheWriteTokens).toBe(0)
    expect(payload.totalCost).toBeCloseTo(19.7, 10)
    expect(payload.cacheHitRate).toBeCloseTo(3_100_000 / 5_000_000, 10)
    expect(payload.cacheSavedCost).toBeCloseTo(9.3, 10)
    expect(payload.offPeakSavedCost).toBeCloseTo(2.0, 10)
    expect(payload.offPeakShare).toBeCloseTo(0.5, 10)

    expect(payload.daily).toHaveLength(2)
    expect(payload.daily.map(day => day.day)).toEqual(['2026-03-10', '2026-03-11'])
    expect(payload.daily[0]?.tokens).toBe(5_100_000)
    expect(payload.daily[0]?.cost).toBeCloseTo(14.8, 10)
    expect(payload.daily[1]?.tokens).toBe(700_000)
    expect(payload.daily[0]?.costShare).toBeCloseTo(14.8 / 19.7, 10)
    expect(payload.daily.reduce((sum, day) => sum + day.tokens, 0)).toBe(payload.totalTokens)
    expect(payload.daily.reduce((sum, day) => sum + day.requests, 0)).toBe(payload.requests)
    expect(payload.peakDay?.day).toBe('2026-03-10')
    expect(payload.activeDays).toBe(2)

    expect(payload.models.map(row => row.model)).toEqual(['deepseek-chat', 'deepseek-reasoner'])
    expect(payload.topModels).toHaveLength(2)
    expect(payload.models[0]?.tokens).toBe(5_100_000)
    expect(payload.models[0]?.cost).toBeCloseTo(14.8, 10)
    expect(payload.models[0]?.costShare).toBeCloseTo(14.8 / 19.7, 10)
    expect(payload.models.reduce((sum, row) => sum + row.cost, 0)).toBeCloseTo(payload.totalCost, 10)
    expect(payload.topProject).toEqual({ name: 'alpha-project', share: 5_100_000 / 5_800_000 })
    expect(payload.previousCost).toBeCloseTo(0.5, 10)
    expect(payload.previousCostDelta).toBeCloseTo((19.7 - 0.5) / 0.5, 10)
  })

  it('scopes totals, model rows, savings, and previous cost to the active project and model filters', async () => {
    const dir = await seedBillData()

    const byProject = await fetchBillShare(dir, 'from=2026-03-10&to=2026-03-11&project=alpha-project')
    expect(byProject.status).toBe(200)
    expect(byProject.payload.requests).toBe(2)
    expect(byProject.payload.totalTokens).toBe(5_100_000)
    expect(byProject.payload.totalCost).toBeCloseTo(14.8, 10)
    expect(byProject.payload.cacheSavedCost).toBeCloseTo(9.0, 10)
    expect(byProject.payload.offPeakSavedCost).toBeCloseTo(2.0, 10)
    expect(byProject.payload.models.map(row => row.model)).toEqual(['deepseek-chat'])
    expect(byProject.payload.topProject).toEqual({ name: 'alpha-project', share: 1 })
    expect(byProject.payload.previousCost).toBeCloseTo(0.5, 10)

    const byModel = await fetchBillShare(dir, 'from=2026-03-10&to=2026-03-11&model=deepseek-chat')
    expect(byModel.payload.requests).toBe(2)
    expect(byModel.payload.totalTokens).toBe(5_100_000)
    expect(byModel.payload.cacheSavedCost).toBeCloseTo(9.0, 10)
    expect(byModel.payload.previousCost).toBeCloseTo(0.5, 10)
  })

  it('respects excluded provider costs and supports temporary includeExcluded=1 override', async () => {
    const dir = await seedBillData()
    const excluded = await fetchBillShare(dir, 'from=2026-03-10&to=2026-03-11', {
      excludedCostProviders: () => new Set(['sub-flat']),
    })
    expect(excluded.status).toBe(200)
    expect(excluded.payload.totalTokens).toBe(5_800_000)
    expect(excluded.payload.totalCost).toBeCloseTo(14.8, 10)
    expect(excluded.payload.models.find(row => row.model === 'deepseek-reasoner')?.cost).toBe(0)

    const included = await fetchBillShare(dir, 'from=2026-03-10&to=2026-03-11&includeExcluded=1', {
      excludedCostProviders: () => new Set(['sub-flat']),
    })
    expect(included.status).toBe(200)
    expect(included.payload.totalTokens).toBe(5_800_000)
    expect(included.payload.totalCost).toBeCloseTo(19.7, 10)
    expect(included.payload.models.find(row => row.model === 'deepseek-reasoner')?.cost).toBeCloseTo(4.9, 10)
  })

  it('returns a zeroed empty snapshot when the range has no usage', async () => {
    const dir = await seedBillData()
    const { status, payload } = await fetchBillShare(dir, 'from=2026-04-01&to=2026-04-02')
    expect(status).toBe(200)
    expect(payload.hasData).toBe(false)
    expect(payload.requests).toBe(0)
    expect(payload.totalCost).toBe(0)
    expect(payload.models).toEqual([])
    expect(payload.topProject).toBeNull()
    expect(payload.peakDay).toBeNull()
    expect(payload.previousCost).toBeNull()
    expect(payload.daily).toHaveLength(2)
    expect(payload.daily.every(day => day.requests === 0 && day.tokens === 0 && day.cost === 0)).toBe(true)
  })

  it('treats a range with only failure records as empty (hasData=false)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-bill-share-fail-only-'))
    tempDirs.push(dir)
    await writeRecordsByDay(dir, [
      {
        requestId: 'fail-1',
        time: Date.UTC(2026, 3, 5, 8, 0, 0),
        sessionId: 'sess-fail',
        model: 'deepseek-chat',
        kind: 'failure',
        failureCode: 'RATE_LIMIT',
      },
    ])

    const { status, payload } = await fetchBillShare(dir, 'from=2026-04-05&to=2026-04-05')
    expect(status).toBe(200)
    expect(payload.hasData).toBe(false)
    expect(payload.requests).toBe(0)
    expect(payload.totalTokens).toBe(0)
    expect(payload.topProject).toBeNull()
    expect(payload.peakDay).toBeNull()
    expect(payload.activeDays).toBe(0)
  })

  it('rejects malformed, inverted, and over-366-day ranges', async () => {
    const dir = await seedBillData()
    const cases: Array<[string, string]> = [
      ['to=2026-03-10', 'invalid date'],
      ['from=2026-02-30&to=2026-03-10', 'invalid date'],
      ['from=2026-03-11&to=2026-03-10', 'invalid range'],
      ['from=2025-01-01&to=2026-03-10', 'range too long'],
    ]
    for (const [query, message] of cases) {
      const { status, payload, body } = await fetchBillShare(dir, query)
      expect(status).toBe(400)
      expect(payload).toBeUndefined()
      expect(body).toBe(message)
    }
  })

  it('enforces the admission guard, same-origin fence, and GET-only method', async () => {
    const dir = await seedBillData()
    const crossSiteRoute = createBillShareRoute(() => dir)
    {
      const { res, captured } = fakeResponse()
      await crossSiteRoute.handler(
        fakeRequest({ url: `${BILL_SHARE_PATH}?from=2026-03-10&to=2026-03-11`, headers: { 'sec-fetch-site': 'cross-site' } }),
        res,
      )
      expect(captured.status).toBe(403)
    }
    {
      const { res, captured } = fakeResponse()
      await crossSiteRoute.handler(fakeRequest({ method: 'POST', url: BILL_SHARE_PATH }), res)
      expect(captured.status).toBe(405)
      expect(captured.headers.allow).toBe('GET')
    }
    const admitted = createBillShareRoute(() => dir, {
      admission: req => (req.headers.authorization === 'bad' ? 401 : undefined),
    })
    {
      const { res, captured } = fakeResponse()
      await admitted.handler(
        fakeRequest({ url: `${BILL_SHARE_PATH}?from=2026-03-10&to=2026-03-11`, headers: { authorization: 'bad' } }),
        res,
      )
      expect(captured.status).toBe(401)
    }
  })

  it('filters current and previous ranges by provider and MISSING_PROVIDER_KEY', async () => {
    const dir = await seedBillData()
    const { appendFile } = await import('node:fs/promises')
    const missingTime = Date.UTC(2026, 2, 11, 13, 0, 0)
    await appendFile(
      join(dir, `usage-${localDayKey(missingTime)}.jsonl`),
      `${JSON.stringify({
        requestId: 'bill-missing',
        time: missingTime,
        sessionId: 'root-missing',
        model: 'deepseek-chat',
        usage: { inputTokens: 100_000, outputTokens: 0 },
      })}\n`,
      'utf8',
    )

    const bySub = await fetchBillShare(dir, 'from=2026-03-10&to=2026-03-11&provider=sub-flat')
    expect(bySub.status).toBe(200)
    expect(bySub.payload.requests).toBe(1)
    expect(bySub.payload.models.map(row => row.model)).toEqual(['deepseek-reasoner'])
    expect(bySub.payload.previousCost).toBeNull()

    const byBilled = await fetchBillShare(dir, 'from=2026-03-10&to=2026-03-11&provider=ds-billed')
    expect(byBilled.status).toBe(200)
    expect(byBilled.payload.requests).toBe(2)
    expect(byBilled.payload.models.map(row => row.model)).toEqual(['deepseek-chat'])
    expect(byBilled.payload.previousCost).not.toBeNull()

    const byMissing = await fetchBillShare(dir, 'from=2026-03-10&to=2026-03-11&provider=__missing__')
    expect(byMissing.status).toBe(200)
    expect(byMissing.payload.requests).toBe(1)
    expect(byMissing.payload.totalTokens).toBe(100_000)
    expect(byMissing.payload.previousCost).toBeNull()
  })

  it('uses host SessionTimingStore merged wallMs and unions overlapping subagent record spans on fallback', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-bill-share-parallel-'))
    tempDirs.push(dir)
    const t0 = Date.UTC(2026, 2, 10, 8, 0, 0)
    // Three concurrent subagent requests overlapping on [t0, t0 + 15_000]:
    // naive sum = 10s + 10s + 10s = 30s, union = 15s; host timing wallMs = 18_000 (includes tool wait).
    await writeRecordsByDay(dir, [
      {
        requestId: 'p-1',
        startedAt: t0,
        time: t0 + 10_000,
        sessionId: 'root-p',
        model: 'deepseek-chat',
        provider: 'ds-billed',
        latencyMs: 10_000,
        usage: { inputTokens: 1000, outputTokens: 200 },
      },
      {
        requestId: 'p-2',
        startedAt: t0 + 2_000,
        time: t0 + 12_000,
        sessionId: 'sub-1',
        model: 'deepseek-chat',
        provider: 'ds-billed',
        latencyMs: 10_000,
        usage: { inputTokens: 1000, outputTokens: 200 },
      },
      {
        requestId: 'p-3',
        startedAt: t0 + 5_000,
        time: t0 + 15_000,
        sessionId: 'sub-2',
        model: 'deepseek-chat',
        provider: 'ds-billed',
        latencyMs: 10_000,
        usage: { inputTokens: 1000, outputTokens: 200 },
      },
    ])

    // 1. Without executionTiming provider: overlapping record spans union to 15_000ms (not inflated 30_000ms)
    const fallbackRes = await fetchBillShare(dir, 'from=2026-03-10&to=2026-03-10')
    expect(fallbackRes.status).toBe(200)
    expect(fallbackRes.payload.totalLatencyMs).toBe(15_000)

    // 2. With host SessionTimingStore provider: authoritative merged wallMs (18_000ms) wins
    const hostRes = await fetchBillShare(dir, 'from=2026-03-10&to=2026-03-10', {
      executionTiming: async ({ sessionIds, window }) => {
        expect(new Set(sessionIds)).toEqual(new Set(['root-p', 'sub-1', 'sub-2']))
        expect(window?.startMs).toBeDefined()
        expect(window?.endMs).toBeDefined()
        return {
          wallMs: 18_000,
          llmMs: 30_000,
          toolMs: 4_000,
          ttftMs: 900,
          decodeMs: 29_100,
          turns: 3,
          steps: 3,
          activeTurnCount: 0,
          contributingSessions: 3,
        }
      },
    })
    expect(hostRes.status).toBe(200)
    expect(hostRes.payload.totalLatencyMs).toBe(18_000)
  })
})
