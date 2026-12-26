// @vitest-environment node
/**
 * Host route tests for `/token-usage/stats?fields=sidebar-summary`:
 * verifies today-only slicing (isolating yesterday's traffic), global budget
 * attachment, active peak-schedule resolution (explicit model query vs.
 * rollup fallback), top-3 provider ranking with excluded-provider marking,
 * USD currency conversion metadata, and empty-day zero state.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createStatsRoute, STATS_PATH } from '../src/stats-route.ts'
import { localDayAndMonthKeys } from '../src/budget.ts'
import { decodeSidebarSummaryStats, statsQueryUrl } from '../src/client/stats-client.ts'
import { PRICING_CCSA_FILE } from '../src/pricing.ts'
import { dayFileNameOf } from '../src/usage-log.ts'
import { encodeStatsQuery, type SidebarSummaryPayload } from '../src/wire.ts'

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

function fakeReq(url: string): IncomingMessage {
  return { method: 'GET', url, headers: {} } as IncomingMessage
}

function fakeRes(): { res: ServerResponse; read: () => { status: number; body: unknown } } {
  let status = 200
  let raw = ''
  const res = {
    writeHead: vi.fn((code: number) => { status = code }),
    end: vi.fn((chunk?: unknown) => {
      if (typeof chunk === 'string') raw += chunk
    }),
  } as unknown as ServerResponse
  return {
    res,
    read: () => ({ status, body: raw === '' ? undefined : JSON.parse(raw) }),
  }
}

async function seedPricing(dir: string): Promise<void> {
  const feed = {
    version: 1,
    updatedAt: Math.floor(Date.now() / 1000),
    currency: 'RMB',
    usdExchangeRate: 7.2,
    models: [
      {
        modelId: 'deepseek-chat',
        inputCostPerMillion: 2,
        outputCostPerMillion: 8,
        dailySlots: [
          {
            windows: [{ startMinute: 9 * 60, endMinute: 12 * 60 }],
            daysOfWeek: [1, 2, 3, 4, 5],
            inputCostPerMillion: 4,
            outputCostPerMillion: 16,
          },
        ],
      },
      {
        modelId: 'claude-sonnet',
        inputCostPerMillion: 20,
        outputCostPerMillion: 100,
      },
    ],
  }
  await writeFile(join(dir, PRICING_CCSA_FILE), JSON.stringify(feed), 'utf8')
}

async function appendRecords(dir: string, records: readonly Record<string, unknown>[]): Promise<void> {
  const byFile = new Map<string, string[]>()
  let idx = 0
  for (const rec of records) {
    idx += 1
    const file = dayFileNameOf(rec['time'] as number)
    const list = byFile.get(file) ?? []
    list.push(JSON.stringify({ requestId: `req-${String(idx)}`, ...rec }))
    byFile.set(file, list)
  }
  for (const [file, lines] of byFile) {
    await writeFile(join(dir, file), `${lines.join('\n')}\n`, 'utf8')
  }
}

describe('GET /token-usage/stats?fields=sidebar-summary', () => {
  it('slices today-only totals, ranks top-3 providers, attaches budget and peak schedule, and round-trips through decodeSidebarSummaryStats', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-sidebar-summary-'))
    tempDirs.push(dir)
    await seedPricing(dir)

    const nowMs = Date.now()
    const yesterdayMs = nowMs - 86_400_000
    const todayKey = localDayAndMonthKeys(nowMs).day

    await appendRecords(dir, [
      // Yesterday traffic MUST NOT appear in today's totals or topProviders.
      {
        time: yesterdayMs,
        sessionId: 's-old',
        model: 'deepseek-chat',
        provider: 'deepseek-official',
        usage: { inputTokens: 5_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
      // Today traffic across 4 providers (one excluded).
      {
        time: nowMs - 60_000,
        sessionId: 's-1',
        model: 'claude-sonnet',
        provider: 'anthropic-main',
        usage: { inputTokens: 200_000, outputTokens: 50_000, cacheReadTokens: 100_000, cacheWriteTokens: 0 },
      },
      {
        time: nowMs - 50_000,
        sessionId: 's-2',
        model: 'deepseek-chat',
        provider: 'deepseek-official',
        usage: { inputTokens: 500_000, outputTokens: 100_000, cacheReadTokens: 400_000, cacheWriteTokens: 0 },
      },
      {
        time: nowMs - 40_000,
        sessionId: 's-3',
        model: 'deepseek-chat',
        provider: 'coding-plan',
        usage: { inputTokens: 300_000, outputTokens: 50_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
      {
        time: nowMs - 30_000,
        sessionId: 's-4',
        model: 'deepseek-chat',
        provider: 'backup-relay',
        usage: { inputTokens: 10_000, outputTokens: 5_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    ])

    const route = createStatsRoute(() => dir, {
      currency: () => 'CNY',
      budgetConfig: () => ({ daily: { cny: 20 }, warnRatio: 0.8 }),
      excludedCostProviders: () => new Set(['coding-plan']),
      providerNames: async () => ({
        'anthropic-main': 'Anthropic',
        'deepseek-official': 'DeepSeek API',
        'coding-plan': 'Coding Plan',
      }),
    })

    const url = statsQueryUrl({ intent: 'sidebar-summary', model: 'deepseek-chat', provider: 'deepseek-official' })
    expect(url).toBe(`${STATS_PATH}${encodeStatsQuery({ fields: 'sidebar-summary', model: 'deepseek-chat', provider: 'deepseek-official' })}`)

    const { res, read } = fakeRes()
    await route.handler(fakeReq(url), res)
    const { status, body } = read()
    expect(status).toBe(200)

    const decoded: SidebarSummaryPayload = decodeSidebarSummaryStats(body)
    expect(decoded.scope).toBe('sidebar-summary')
    expect(decoded.day).toBe(todayKey)
    expect(decoded.total.requests).toBe(4)
    expect(decoded.total.inputTokens).toBe(1_010_000)
    expect(decoded.total.outputTokens).toBe(205_000)
    expect(decoded.total.cacheReadTokens).toBe(500_000)
    expect(decoded.costState).toBe('ready')
    expect(decoded.currency).toBe('CNY')
    expect(decoded.usdExchangeRate).toBe(7.2)
    expect(decoded.excludedProviderCount).toBe(1)
    expect(decoded.totalCost).toBeGreaterThan(0)
    expect(decoded.budget?.periods.some(p => p.period === 'daily' && p.limit === 20)).toBe(true)
    expect(decoded.peakSchedule?.model).toBe('deepseek-chat')
    expect(decoded.totalProviderCount).toBe(4)
    expect(decoded.topProviders).toHaveLength(3)
    expect(decoded.topProviders[0]?.provider).toBe('anthropic-main')
    expect(decoded.topProviders[0]?.displayName).toBe('Anthropic')
  })

  it('returns clean zero-usage payload when no records exist today', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-sidebar-summary-empty-'))
    tempDirs.push(dir)
    await seedPricing(dir)

    const route = createStatsRoute(() => dir, { currency: () => 'USD' })
    const { res, read } = fakeRes()
    await route.handler(fakeReq(`${STATS_PATH}?fields=sidebar-summary`), res)
    const { status, body } = read()
    expect(status).toBe(200)

    const decoded = decodeSidebarSummaryStats(body)
    expect(decoded.total.requests).toBe(0)
    expect(decoded.totalCost).toBe(0)
    expect(decoded.currency).toBe('USD')
    expect(decoded.topProviders).toEqual([])
    expect(decoded.totalProviderCount).toBe(0)
  })
})
