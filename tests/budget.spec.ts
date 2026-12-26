import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { LlmError, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import * as plugin from '../src/index.ts'
import {
  evaluateBudgetSnapshot,
  findProviderBudgetExceedances,
  formatBudgetExceededMessage,
  hasConfiguredBudget,
  localDayAndMonthKeys,
  reapplyBudgetConfig,
  reapplyBudgetConfigPartial,
  resolveBudgetLimit,
  validateBudgetConfig,
} from '../src/budget.ts'
import { BudgetGuard, createBudgetExceededError } from '../src/budget-guard.ts'
import { createStatsRoute, STATS_PATH } from '../src/stats-route.ts'
import { recordFromTurnEnd } from '../src/usage-record.ts'
import {
  ASSOCIATIONS_PATH,
  BUDGET_EXCEEDED_CODE,
  BUDGET_WARN_RATIO_DEFAULT,
  BUDGET_WARN_RATIO_MAX,
  BUDGET_WARN_RATIO_MIN,
  DEFAULT_USD_EXCHANGE_RATE,
  PRICING_SYNC_PATH,
  type BudgetConfig,
  type BudgetSnapshot,
  type UsageDayRow,
} from '../src/wire.ts'
import { messageEvent, MockConnection, turnEndEvent } from './helpers.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'token-usage-budget-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

function dayRow(day: string, cost: number): UsageDayRow {
  return {
    day,
    totals: { requests: 1, inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 },
    cost,
  }
}

function fakeRequest(url: string): IncomingMessage {
  return { method: 'GET', url, headers: {} } as IncomingMessage
}

function fakeResponse(): { res: ServerResponse; readJson: () => Record<string, unknown>; status: () => number } {
  let status = 200
  let body = ''
  const res = {
    writeHead: vi.fn((code: number) => { status = code }),
    end: vi.fn((chunk?: unknown) => {
      if (typeof chunk === 'string') body += chunk
    }),
  } as unknown as ServerResponse
  return {
    res,
    status: () => status,
    readJson: () => JSON.parse(body) as Record<string, unknown>,
  }
}

class MockSessionPersistence extends Service {
  constructor(ctx: Context) {
    super(ctx, 'sessionPersistence')
  }

  async list(): Promise<Array<{ header: { id: string } }>> {
    return []
  }

  async open(id: string): Promise<{ read(): Promise<{ events: unknown[] }>; close(): Promise<void> }> {
    throw new Error(`missing session ${id}`)
  }
}

class MockSessions extends Service {
  constructor(ctx: Context) {
    super(ctx, 'sessions')
  }

  list(): Array<{ id: string; snapshotEvents(): unknown[] }> {
    return []
  }
}

class MockLlm extends Service {
  readonly calls: GenerateOptions[] = []

  constructor(ctx: Context) {
    super(ctx, 'llm')
  }

  listConfigurableProviders(): Array<{ provider: string; displayName?: string }> {
    return []
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    const next = (): AsyncIterable<StreamChunk> => (async function* () {
      yield {
        type: 'finish',
        reason: { kind: 'completed' },
      } as unknown as StreamChunk
    })()
    return (this.ctx as unknown as {
      waterfall: (event: string, opts: GenerateOptions, fallback: () => AsyncIterable<StreamChunk>) => AsyncIterable<StreamChunk>
    }).waterfall('llm/stream', options, next)
  }
}

class BudgetTestWebServer extends Service {
  private readonly routes = new Map<string, WebRoute>()

  constructor(ctx: Context) {
    super(ctx, 'webServer')
  }

  register(route: WebRoute): () => void {
    this.routes.set(route.path, route)
    return () => { this.routes.delete(route.path) }
  }

  async request(path: string, method = 'GET', body?: unknown) {
    const route = this.routes.get(path)
    if (route === undefined) throw new Error(`route not registered: ${path}`)
    const req = Object.assign(Readable.from(body === undefined ? [] : [JSON.stringify(body)]), {
      method,
      url: path,
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    }) as unknown as IncomingMessage
    const response = fakeResponse()
    await route.handler(req, response.res)
    return { status: response.status(), body: response.readJson() }
  }
}

async function mountBudgetRoutes(dir: string, budget: BudgetConfig, model: string, pricingRegion: 'domestic' | 'overseas' = 'domestic') {
  const app = new Context()
  await app.plugin(MockSessionPersistence)
  await app.plugin(MockSessions)
  await app.plugin(MockConnection)
  const web = new BudgetTestWebServer(app)
  const llm = new MockLlm(app)
  const schedules = vi.spyOn(BudgetGuard.prototype, 'scheduleRefresh')
  await app.plugin(plugin, { path: dir, budget, pricingRegion })
  const guard = schedules.mock.contexts[0] as BudgetGuard
  const stream = () => llm.stream({ provider: 'test', model, messages: [], sessionId: 'seed-session' } as unknown as GenerateOptions)
  return { app, web, guard, stream, dispose: () => { app.registry.delete(plugin) } }
}

function updateVolatileBudget(ctx: Context, budget: BudgetConfig | undefined): void {
  const runtime = ctx.registry.get(plugin) as { fibers?: Iterable<{ config?: plugin.Config }> } | undefined
  const fiber = runtime?.fibers ? Array.from(runtime.fibers)[0] : undefined
  if (fiber) {
    const prev = fiber.config ?? {}
    if (budget === undefined) {
      const { budget: _removed, ...rest } = prev
      fiber.config = rest
    } else {
      fiber.config = { ...prev, budget }
    }
  }
  ctx.emit('loader/volatile-update', [['budget']])
}

function updateVolatileField<K extends keyof plugin.Config>(ctx: Context, key: K, value: plugin.Config[K] | undefined): void {
  const runtime = ctx.registry.get(plugin) as { fibers?: Iterable<{ config?: plugin.Config }> } | undefined
  const fiber = runtime?.fibers ? Array.from(runtime.fibers)[0] : undefined
  if (fiber) {
    const prev = fiber.config ?? {}
    if (value === undefined) {
      const next = { ...prev }
      delete next[key]
      fiber.config = next
    } else {
      fiber.config = { ...prev, [key]: value }
    }
  }
  ctx.emit('loader/volatile-update', [[String(key)]])
}

describe('validateBudgetConfig & validateConfig', () => {
  it('accepts valid configurations including zero limits and boundary warnRatio', () => {
    expect(() => validateBudgetConfig(undefined)).not.toThrow()
    expect(() => validateBudgetConfig({})).not.toThrow()
    expect(() => validateBudgetConfig({
      daily: { cny: 0, usd: 5.5 },
      monthly: { cny: 200, usd: 0 },
      warnRatio: BUDGET_WARN_RATIO_MIN,
      hardBlock: true,
    })).not.toThrow()
    expect(() => validateBudgetConfig({ warnRatio: BUDGET_WARN_RATIO_MAX, hardBlock: false })).not.toThrow()
    expect(() => plugin.validateConfig({
      budget: { daily: { cny: 20 }, warnRatio: 0.85, hardBlock: false },
    })).not.toThrow()
  })

  it('rejects non-objects, unknown keys, negative/non-finite limits, out-of-range warnRatio, and non-boolean hardBlock', () => {
    expect(() => validateBudgetConfig(null)).toThrow(/must be an object/)
    expect(() => validateBudgetConfig([])).toThrow(/must be an object/)
    expect(() => validateBudgetConfig('bad')).toThrow(/must be an object/)
    expect(() => validateBudgetConfig({ extra: 1 })).toThrow(/unknown budget key "extra"/)
    expect(() => validateBudgetConfig({ daily: null })).toThrow(/budget "daily" must be an object/)
    expect(() => validateBudgetConfig({ daily: { eur: 10 } })).toThrow(/unknown budget\.daily key "eur"/)
    expect(() => validateBudgetConfig({ monthly: { cny: -1 } })).toThrow(/non-negative finite/)
    expect(() => validateBudgetConfig({ daily: { usd: Number.NaN } })).toThrow(/non-negative finite/)
    expect(() => validateBudgetConfig({ daily: { usd: Number.POSITIVE_INFINITY } })).toThrow(/non-negative finite/)
    expect(() => validateBudgetConfig({ warnRatio: 0.49 })).toThrow(/warnRatio/)
    expect(() => validateBudgetConfig({ warnRatio: 0.995 })).toThrow(/warnRatio/)
    expect(() => validateBudgetConfig({ warnRatio: Number.NaN })).toThrow(/warnRatio/)
    expect(() => validateBudgetConfig({ hardBlock: 'yes' })).toThrow(/hardBlock/)
    expect(() => plugin.validateConfig({ budget: { daily: { cny: -5 } } })).toThrow(/non-negative finite/)
  })
})

describe('budget pure evaluation engine', () => {
  const nowMs = new Date(2026, 11, 6, 14, 30, 0).getTime()
  const { day, month } = localDayAndMonthKeys(nowMs)

  it('aligns localDayAndMonthKeys with local YYYY-MM-DD and YYYY-MM', () => {
    expect(day).toBe('2026-12-06')
    expect(month).toBe('2026-12')
  })

  it('keeps CNY and USD limits independent and treats 0 as disabled', () => {
    const cfg: BudgetConfig = { daily: { cny: 0, usd: 10 }, monthly: { cny: 100 } }
    expect(resolveBudgetLimit(cfg, 'daily', 'CNY')).toBeUndefined()
    expect(resolveBudgetLimit(cfg, 'daily', 'USD')).toBe(10)
    expect(resolveBudgetLimit(cfg, 'monthly', 'CNY')).toBe(100)
    expect(resolveBudgetLimit(cfg, 'monthly', 'USD')).toBeUndefined()
    expect(hasConfiguredBudget(cfg, 'CNY')).toBe(true)
    expect(hasConfiguredBudget({ daily: { cny: 0 }, monthly: { usd: 5 } }, 'CNY')).toBe(false)
  })

  it('returns undefined when no positive limit is configured for the active currency', () => {
    const snapshot = evaluateBudgetSnapshot({
      config: { daily: { usd: 10 }, hardBlock: true },
      currency: 'CNY',
      costState: 'ready',
      usdExchangeRate: 7.2,
      byDay: [dayRow(day, 50)],
      nowMs,
    })
    expect(snapshot).toBeUndefined()
  })

  it('evaluates single-period and dual-period status levels in fixed daily-then-monthly order', () => {
    const byDay = [
      dayRow('2026-11-30', 999), // previous month ignored
      dayRow('2026-12-01', 45),
      dayRow(day, 40),
    ]
    const warnOnly = evaluateBudgetSnapshot({
      config: { monthly: { cny: 100 }, daily: { cny: 50 }, hardBlock: true },
      currency: 'CNY',
      costState: 'ready',
      usdExchangeRate: 7,
      byDay,
      nowMs,
    })
    expect(warnOnly).toBeDefined()
    expect(warnOnly!.warnRatio).toBe(BUDGET_WARN_RATIO_DEFAULT)
    expect(warnOnly!.periods.map(p => p.period)).toEqual(['daily', 'monthly'])
    expect(warnOnly!.periods[0]).toEqual({
      period: 'daily',
      key: '2026-12-06',
      limit: 50,
      spent: 40,
      ratio: 0.8,
      level: 'warn',
    })
    expect(warnOnly!.periods[1]).toEqual({
      period: 'monthly',
      key: '2026-12',
      limit: 100,
      spent: 85,
      ratio: 0.85,
      level: 'warn',
    })
    expect(warnOnly!.overall).toBe('warn')
    expect(warnOnly!.blocked).toBe(false)

    const exceeded = evaluateBudgetSnapshot({
      config: { daily: { cny: 30 }, monthly: { cny: 200 }, warnRatio: 0.9, hardBlock: true },
      currency: 'CNY',
      costState: 'ready',
      usdExchangeRate: 7,
      byDay,
      nowMs,
    })
    expect(exceeded!.periods[0]!.level).toBe('exceeded')
    expect(exceeded!.periods[1]!.level).toBe('ok')
    expect(exceeded!.overall).toBe('exceeded')
    expect(exceeded!.blocked).toBe(true)
  })

  it('converts spent to USD using usdExchangeRate with fallback to DEFAULT_USD_EXCHANGE_RATE', () => {
    const byDay = [dayRow(day, 14)]
    const customRate = evaluateBudgetSnapshot({
      config: { daily: { usd: 2 } },
      currency: 'USD',
      costState: 'ready',
      usdExchangeRate: 7,
      byDay,
      nowMs,
    })
    expect(customRate!.periods[0]!.spent).toBeCloseTo(2, 6)
    expect(customRate!.periods[0]!.level).toBe('exceeded')

    const fallbackRate = evaluateBudgetSnapshot({
      config: { daily: { usd: 4 } },
      currency: 'USD',
      costState: 'ready',
      usdExchangeRate: 0,
      byDay,
      nowMs,
    })
    expect(fallbackRate!.periods[0]!.spent).toBeCloseTo(14 / DEFAULT_USD_EXCHANGE_RATE, 6)
    expect(fallbackRate!.periods[0]!.level).toBe('ok')
  })

  it('fails open when costState is not ready', () => {
    for (const costState of ['pricing-unavailable', 'history-incomplete'] as const) {
      const snap = evaluateBudgetSnapshot({
        config: { daily: { cny: 10 }, monthly: { cny: 50 }, hardBlock: true },
        currency: 'CNY',
        costState,
        usdExchangeRate: 7,
        byDay: [dayRow(day, 999)],
        nowMs,
      })
      expect(snap).toEqual({
        currency: 'CNY',
        warnRatio: 0.8,
        hardBlock: true,
        costReady: false,
        periods: [
          { period: 'daily', key: day, limit: 10, spent: null, ratio: null, level: null },
          { period: 'monthly', key: month, limit: 50, spent: null, ratio: null, level: null },
        ],
        overall: null,
        blocked: false,
      })
    }
  })

  it('reapplyBudgetConfig reacts immediately to raised limits or disabled hardBlock and fails open on rollover/unready', () => {
    const initial = evaluateBudgetSnapshot({
      config: { daily: { cny: 10 }, monthly: { cny: 100 }, hardBlock: true },
      currency: 'CNY',
      costState: 'ready',
      usdExchangeRate: 7,
      byDay: [dayRow(day, 15)],
      nowMs,
    })!
    expect(initial.blocked).toBe(true)

    const raised = reapplyBudgetConfig(initial, { daily: { cny: 20 }, monthly: { cny: 100 }, hardBlock: true }, nowMs)!
    expect(raised.overall).toBe('ok')
    expect(raised.blocked).toBe(false)

    const unblocked = reapplyBudgetConfig(initial, { daily: { cny: 10 }, monthly: { cny: 100 }, hardBlock: false }, nowMs)!
    expect(unblocked.overall).toBe('exceeded')
    expect(unblocked.blocked).toBe(false)

    const removed = reapplyBudgetConfig(initial, { daily: { cny: 0 }, monthly: { cny: 0 }, hardBlock: true }, nowMs)
    expect(removed).toBeUndefined()

    const nextDayMs = new Date(2026, 11, 7, 0, 1, 0).getTime()
    expect(reapplyBudgetConfig(initial, { daily: { cny: 10 }, hardBlock: true }, nextDayMs)).toBeUndefined()

    const unready: BudgetSnapshot = { ...initial, costReady: false, overall: null, blocked: false }
    expect(reapplyBudgetConfig(unready, { daily: { cny: 10 }, hardBlock: true }, nowMs)).toBeUndefined()
  })

  it('formats exceeded message with period label, spent/limit, percentage, and settings hint', () => {
    const snap = evaluateBudgetSnapshot({
      config: { daily: { cny: 10 }, monthly: { cny: 20 }, hardBlock: true },
      currency: 'CNY',
      costState: 'ready',
      usdExchangeRate: 7,
      byDay: [dayRow(day, 12), dayRow('2026-12-01', 10)],
      nowMs,
    })!
    const message = formatBudgetExceededMessage(snap)
    expect(message).toContain('今日已用 ¥12.00 / ¥10.00（120%）')
    expect(message).toContain('本月已用 ¥22.00 / ¥20.00（110%）')
    expect(message).toContain('可在「插件 → Token 用量」调高上限或关闭「超支后暂停新对话」后重试')
  })
})

describe('createStatsRoute budget integration', () => {
  async function seedMonthlyUsageDir(): Promise<{ dir: string; todayKey: string; yesterdayKey: string }> {
    const dir = await makeTempDir('token-usage-route-budget-')
    const now = new Date()
    const { day: todayKey, month } = localDayAndMonthKeys(now.getTime())
    const yesterday = new Date(now.getFullYear(), now.getMonth(), Math.max(1, now.getDate() - 1), 10)
    const { day: yesterdayKey } = localDayAndMonthKeys(yesterday.getTime())
    const prevMonth = new Date(now.getFullYear(), now.getMonth() - 1, 15, 10)
    const { day: prevMonthKey } = localDayAndMonthKeys(prevMonth.getTime())

    // 1M inputTokens at ¥2/M = ¥2 per request
    const rec = (id: string, time: number, sessionId: string, model = 'deepseek-chat') => JSON.stringify({
      requestId: id,
      time,
      sessionId,
      model,
      usage: { inputTokens: 1_000_000, outputTokens: 0 },
    })

    await writeFile(join(dir, `usage-${todayKey}.jsonl`),
      rec('r-today-1', now.getTime(), 's-main', 'deepseek-chat') + '\n'
      + rec('r-today-2', now.getTime() + 1000, 's-other', 'deepseek-reasoner') + '\n')
    if (yesterdayKey !== todayKey) {
      await writeFile(join(dir, `usage-${yesterdayKey}.jsonl`),
        rec('r-yday', yesterday.getTime(), 's-other', 'deepseek-chat') + '\n')
    }
    await writeFile(join(dir, `usage-${prevMonthKey}.jsonl`),
      rec('r-prev', prevMonth.getTime(), 's-main', 'deepseek-chat') + '\n')
    await writeFile(join(dir, 'sessions.json'), JSON.stringify({
      's-main': { cwd: '/repo/proj-a' },
      's-other': { cwd: '/repo/proj-b' },
    }))
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      currency: 'RMB',
      usdExchangeRate: 8,
      models: [
        { modelId: 'deepseek-chat', inputCostPerMillion: 2, outputCostPerMillion: 0 },
        { modelId: 'deepseek-reasoner', inputCostPerMillion: 4, outputCostPerMillion: 0 },
      ],
    }))
    return { dir, todayKey, yesterdayKey }
  }

  it('omits budget completely when no budget is configured for the active currency', async () => {
    const { dir } = await seedMonthlyUsageDir()
    const route = createStatsRoute(() => dir, {
      currency: () => 'CNY',
      budgetConfig: () => ({ daily: { usd: 10 } }),
    })

    for (const url of [STATS_PATH, `${STATS_PATH}?sessionId=s-main&fields=chip`, `${STATS_PATH}?sessionId=s-main&fields=session`, `${STATS_PATH}?sessionId=s-main&fields=full`]) {
      const { res, status, readJson } = fakeResponse()
      await route.handler(fakeRequest(url), res)
      expect(status()).toBe(200)
      expect('budget' in readJson()).toBe(false)
    }
  })

  it('attaches global daily/monthly budget across whole/session/chip/full regardless of page filters', async () => {
    const { dir, todayKey, yesterdayKey } = await seedMonthlyUsageDir()
    const expectedToday = 6 // ¥2 + ¥4
    const expectedMonth = yesterdayKey === todayKey ? 6 : 8 // +¥2 from yesterday in same month

    const route = createStatsRoute(() => dir, {
      currency: () => 'CNY',
      budgetConfig: () => ({ daily: { cny: 5 }, monthly: { cny: 10 }, hardBlock: true }),
    })

    const fetchPayload = async (url: string) => {
      const { res, status, readJson } = fakeResponse()
      await route.handler(fakeRequest(url), res)
      expect(status()).toBe(200)
      return readJson()
    }

    // Filtered by historical range, project, and model — global budget stays unfiltered.
    const filteredWhole = await fetchPayload(`${STATS_PATH}?from=2020-01-01&to=2020-01-02&project=proj-a&model=deepseek-chat`)
    expect(filteredWhole['totalCost']).toBe(0)
    expect(filteredWhole['budget']).toMatchObject({
      currency: 'CNY',
      costReady: true,
      hardBlock: true,
      overall: 'exceeded',
      blocked: true,
      periods: [
        { period: 'daily', key: todayKey, limit: 5, spent: expectedToday, level: 'exceeded' },
        { period: 'monthly', limit: 10, spent: expectedMonth, level: expectedMonth >= 8 ? 'warn' : 'ok' },
      ],
    })

    for (const fields of ['chip', 'session', 'full']) {
      const scoped = await fetchPayload(`${STATS_PATH}?sessionId=s-main&fields=${fields}`)
      expect(scoped['totalCost']).toBe(4)
      expect(scoped['budget']).toEqual(filteredWhole['budget'])
    }
  })

  it('reports costReady: false and blocked: false when pricing is unavailable', async () => {
    const { dir, todayKey } = await seedMonthlyUsageDir()
    await rm(join(dir, 'pricing.ccsa.json'))
    const route = createStatsRoute(() => dir, {
      currency: () => 'CNY',
      budgetConfig: () => ({ daily: { cny: 5 }, hardBlock: true }),
    })
    const { res, status, readJson } = fakeResponse()
    await route.handler(fakeRequest(STATS_PATH), res)
    expect(status()).toBe(200)
    expect(readJson()['budget']).toMatchObject({
      currency: 'CNY',
      costReady: false,
      hardBlock: true,
      overall: null,
      blocked: false,
      periods: [{ period: 'daily', key: todayKey, limit: 5, spent: null, ratio: null, level: null }],
    })
  })
})

describe('BudgetGuard & hard-block integration', () => {
  it('coalesces concurrent refreshes, isolates errors, and fails open across day boundaries', async () => {
    let now = new Date(2026, 11, 6, 23, 59, 0).getTime()
    const { day, month } = localDayAndMonthKeys(now)
    let evalCalls = 0
    let releaseEval!: () => void

    const guard = new BudgetGuard({
      dir: () => '/tmp/unused',
      config: () => ({ daily: { cny: 10 }, hardBlock: true }),
      currency: () => 'CNY',
      now: () => now,
      evaluate: async () => {
        evalCalls += 1
        if (evalCalls === 1) {
          await new Promise<void>(resolve => { releaseEval = resolve })
        }
        return {
          currency: 'CNY',
          warnRatio: 0.8,
          hardBlock: true,
          costReady: true,
          periods: [
            { period: 'daily', key: day, limit: 10, spent: 12, ratio: 1.2, level: 'exceeded' },
            { period: 'monthly', key: month, limit: 100, spent: 12, ratio: 0.12, level: 'ok' },
          ],
          overall: 'exceeded',
          blocked: true,
        }
      },
    })

    // Cold cache fails open and triggers one async refresh.
    expect(guard.checkBlock({ daily: { cny: 10 }, hardBlock: true }, 'CNY', now)).toBeUndefined()
    expect(evalCalls).toBe(0)
    await Promise.resolve()
    // Burst refreshes while first is in flight coalesce into at most one rerun.
    guard.scheduleRefresh()
    guard.scheduleRefresh()
    guard.scheduleRefresh()
    releaseEval()
    await guard.waitForIdle()
    expect(evalCalls).toBe(2)

    // Subsequent check blocks synchronously.
    const verdict = guard.checkBlock({ daily: { cny: 10 }, hardBlock: true }, 'CNY', now)
    expect(verdict?.snapshot.blocked).toBe(true)
    expect(verdict?.message).toContain('今日已用 ¥12.00 / ¥10.00（120%）')

    // Raising limit or disabling hardBlock takes effect in 0ms synchronously.
    expect(guard.checkBlock({ daily: { cny: 20 }, hardBlock: true }, 'CNY', now)).toBeUndefined()
    expect(guard.checkBlock({ daily: { cny: 10 }, hardBlock: false }, 'CNY', now)).toBeUndefined()

    // Crossing midnight fails open and clears stale block.
    now = new Date(2026, 11, 7, 0, 0, 5).getTime()
    expect(guard.checkBlock({ daily: { cny: 10 }, hardBlock: true }, 'CNY', now)).toBeUndefined()
    await guard.waitForIdle()

    // clear() drops snapshot cleanly.
    guard.clear()
    expect(guard.getSnapshot()).toBeUndefined()
  })

  it('refreshes a monthly-only guard across local midnight and retains spend from earlier days of the month', async () => {
    const dir = await makeTempDir('token-usage-guard-month-rollover-')
    const config = { monthly: { cny: 5 }, hardBlock: true }
    const model = 'monthly-budget-model'
    let now = new Date(2020, 0, 10, 23, 59).getTime()
    for (const [time, inputTokens] of [
      [new Date(2019, 11, 31, 12).getTime(), 500_000],
      [new Date(2020, 0, 9, 12).getTime(), 600_000],
      [new Date(2020, 0, 10, 12).getTime(), 400_000],
      [new Date(2020, 0, 11, 0, 0).getTime(), 200_000],
    ] as const) {
      await writeFile(join(dir, `usage-${localDayAndMonthKeys(time).day}.jsonl`), JSON.stringify({
        requestId: String(time), time, sessionId: 'seed-session', model,
        usage: { inputTokens, outputTokens: 0 },
      }) + '\n')
    }
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      currency: 'RMB', models: [{ modelId: model, inputCostPerMillion: 10, outputCostPerMillion: 0 }],
    }))
    const guard = new BudgetGuard({ dir: () => dir, config: () => config, currency: () => 'CNY', now: () => now })
    const check = () => guard.checkBlock(config, 'CNY')

    expect(check()).toBeUndefined()
    await guard.waitForIdle()
    expect(check()?.snapshot.periods).toMatchObject([{ period: 'monthly', key: '2020-01', spent: 10 }])

    now = new Date(2020, 0, 11, 0, 1).getTime()
    expect(check()).toBeUndefined()
    await guard.waitForIdle()
    expect(check()?.snapshot.periods).toMatchObject([{ period: 'monthly', key: '2020-01', spent: 12 }])

    now = new Date(2020, 1, 1, 0, 1).getTime()
    expect(check()).toBeUndefined()
    await guard.waitForIdle()
    expect(guard.getSnapshot()?.periods).toMatchObject([{ period: 'monthly', key: '2020-02', spent: 0 }])
    expect(check()).toBeUndefined()
  })

  it('does not treat a monthly refresh that completes after midnight as calculated on the new day', async () => {
    let now = new Date(2020, 0, 10, 23, 59).getTime()
    const config = { monthly: { cny: 5 }, hardBlock: true }
    const delayed = Promise.withResolvers<BudgetSnapshot | undefined>()
    const snapshot = (cost: number) => evaluateBudgetSnapshot({
      config, currency: 'CNY', costState: 'ready', usdExchangeRate: 7,
      byDay: [dayRow('2020-01-10', cost)], nowMs: now,
    })
    const evaluate = vi.fn<() => Promise<BudgetSnapshot | undefined>>()
      .mockImplementationOnce(() => delayed.promise)
      .mockImplementation(async () => snapshot(12))
    const guard = new BudgetGuard({ dir: () => '/tmp/unused', config: () => config, currency: () => 'CNY', now: () => now, evaluate })

    guard.scheduleRefresh()
    await Promise.resolve()
    const previousDay = snapshot(10)
    now = new Date(2020, 0, 11, 0, 1).getTime()
    delayed.resolve(previousDay)
    await guard.waitForIdle()
    expect(guard.checkBlock(config, 'CNY')).toBeUndefined()
    await guard.waitForIdle()
    expect(guard.checkBlock(config, 'CNY')?.snapshot.periods[0]?.spent).toBe(12)
  })

  it('discards an in-flight pre-commit evaluation and publishes only its replacement', async () => {
    const nowMs = new Date(2026, 11, 6, 12).getTime()
    const config = { daily: { cny: 5 }, hardBlock: true }
    const snapshot = (cost: number) => evaluateBudgetSnapshot({
      config, currency: 'CNY', costState: 'ready', usdExchangeRate: 7,
      byDay: [dayRow(localDayAndMonthKeys(nowMs).day, cost)], nowMs,
    })
    const older = Promise.withResolvers<BudgetSnapshot | undefined>()
    const newer = Promise.withResolvers<BudgetSnapshot | undefined>()
    const evaluate = vi.fn<() => Promise<BudgetSnapshot | undefined>>()
      .mockImplementationOnce(() => older.promise)
      .mockImplementationOnce(() => newer.promise)
    const guard = new BudgetGuard({ dir: () => '/tmp/unused', config: () => config, currency: () => 'CNY', now: () => nowMs, evaluate })

    guard.scheduleRefresh()
    await Promise.resolve()
    expect(evaluate).toHaveBeenCalledTimes(1)
    guard.clear()
    guard.scheduleRefresh()
    older.resolve(snapshot(10))
    await Promise.resolve()
    expect(evaluate).toHaveBeenCalledTimes(2)
    expect(guard.getSnapshot()).toBeUndefined()
    newer.resolve(snapshot(1))
    await guard.waitForIdle()
    expect(guard.getSnapshot()?.periods[0]?.spent).toBe(1)
  })

  it('reprices the live guard only after real association commits through the registered route', async () => {
    const dir = await makeTempDir('token-usage-guard-associations-')
    const time = Date.now()
    const { day } = localDayAndMonthKeys(time)
    const sourceModel = 'private/custom-model'
    await writeFile(join(dir, `usage-${day}.jsonl`), JSON.stringify({
      requestId: 'seed-association', time, sessionId: 'seed-session', model: sourceModel,
      usage: { inputTokens: 1_000_000, outputTokens: 0 },
    }) + '\n')
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      currency: 'RMB',
      models: [
        { modelId: 'expensive', inputCostPerMillion: 10, outputCostPerMillion: 0 },
        { modelId: 'cheap', inputCostPerMillion: 1, outputCostPerMillion: 0 },
      ],
    }))
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 503 })))

    const { web, guard, stream, dispose } = await mountBudgetRoutes(dir, { daily: { cny: 5 }, hardBlock: true }, sourceModel)
    const clear = vi.spyOn(guard, 'clear')
    try {
      const read = await web.request(ASSOCIATIONS_PATH)
      expect(read).toMatchObject({ status: 200, body: { revision: 0 } })
      const { directoryToken } = read.body
      const request = (method: 'POST' | 'DELETE', revision: number, fields: Record<string, unknown> = {}) =>
        web.request(ASSOCIATIONS_PATH, method, { sourceModel, revision, directoryToken, ...fields })

      expect(await request('POST', 0, { targetModelId: 'expensive' })).toMatchObject({ status: 200, body: { revision: 1 } })
      expect(clear).toHaveBeenCalledTimes(1)
      await guard.waitForIdle()
      expect(stream).toThrowError(/今日已用 ¥10\.00/)

      expect(await request('POST', 1, { targetModelId: 'EXPENSIVE' })).toMatchObject({ status: 200, body: { revision: 1 } })
      expect(await request('DELETE', 1, { sourceModel: 'missing' })).toMatchObject({ status: 200, body: { revision: 1 } })
      expect(await request('POST', 0, { targetModelId: 'expensive' })).toMatchObject({ status: 409, body: { error: 'revision-conflict' } })
      expect(await request('DELETE', 1, { directoryToken: 'expired' })).toMatchObject({ status: 409, body: { error: 'directory-conflict' } })
      expect(clear).toHaveBeenCalledTimes(1)
      expect(stream).toThrowError(/今日已用 ¥10\.00/)

      expect(await request('POST', 1, { targetModelId: 'cheap' })).toMatchObject({ status: 200, body: { revision: 2 } })
      expect(clear).toHaveBeenCalledTimes(2)
      expect(stream).not.toThrow()
      await guard.waitForIdle()
      expect(guard.getSnapshot()?.periods[0]?.spent).toBe(1)

      expect(await request('POST', 2, { targetModelId: 'expensive' })).toMatchObject({ status: 200, body: { revision: 3 } })
      expect(clear).toHaveBeenCalledTimes(3)
      await guard.waitForIdle()
      expect(stream).toThrowError(/今日已用 ¥10\.00/)

      expect(await request('DELETE', 3)).toMatchObject({ status: 200, body: { revision: 4 } })
      expect(clear).toHaveBeenCalledTimes(4)
      expect(stream).not.toThrow()
      await guard.waitForIdle()
      expect(guard.getSnapshot()?.periods[0]?.spent).toBe(0)
    } finally {
      await guard.waitForIdle()
      dispose()
    }
  })

  it('preserves the live guard on identical or failed cloud sync, and invalidates it after an exchange-rate change', async () => {
    const dir = await makeTempDir('token-usage-guard-feed-')
    const time = Date.now()
    const { day } = localDayAndMonthKeys(time)
    const model = 'test-feed-model'
    await writeFile(join(dir, `usage-${day}.jsonl`), JSON.stringify({
      requestId: 'seed-feed', time, sessionId: 'seed-session', model,
      usage: { inputTokens: 1_000_000, outputTokens: 0 },
    }) + '\n')
    const feed = (usdExchangeRate: number) => JSON.stringify({
      version: 1, currency: 'RMB', usdExchangeRate,
      models: [{ modelId: model, inputCostPerMillion: 10, outputCostPerMillion: 0 }],
    })
    await writeFile(join(dir, 'pricing.ccsa.json'), feed(2))
    const fetch = vi.fn(async () => new Response(null, { status: 503 }))
    vi.stubGlobal('fetch', fetch)

    const { app, web, guard, stream, dispose } = await mountBudgetRoutes(dir, { daily: { usd: 3 }, hardBlock: true }, model, 'overseas')
    const clear = vi.spyOn(guard, 'clear')
    try {
      await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
      await guard.waitForIdle()
      expect(stream).toThrowError(/今日已用 \$5\.00/)

      expect(await web.request(PRICING_SYNC_PATH, 'POST')).toMatchObject({ status: 502 })
      expect(clear).not.toHaveBeenCalled()
      expect(stream).toThrowError(/今日已用 \$5\.00/)

      fetch.mockImplementationOnce(async () => new Response(feed(2)))
      expect(await web.request(PRICING_SYNC_PATH, 'POST')).toMatchObject({ status: 200 })
      expect(clear).not.toHaveBeenCalled()
      expect(stream).toThrowError(/今日已用 \$5\.00/)
      await guard.waitForIdle()

      fetch.mockImplementationOnce(async () => new Response(feed(10)))
      expect(await web.request(PRICING_SYNC_PATH, 'POST')).toMatchObject({ status: 200 })
      expect(clear).toHaveBeenCalledTimes(1)
      expect(stream).not.toThrow()
      await guard.waitForIdle()
      expect(guard.getSnapshot()?.periods[0]?.spent).toBe(1)

      const nextDir = await makeTempDir('token-usage-guard-feed-moved-')
      await writeFile(join(nextDir, 'pricing.ccsa.json'), feed(2))
      const staleDownload = Promise.withResolvers<Response>()
      fetch.mockImplementationOnce(() => staleDownload.promise)
      const fetchCount = fetch.mock.calls.length
      const staleSync = web.request(PRICING_SYNC_PATH, 'POST')
      try {
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(fetchCount + 1))
        updateVolatileField(app, 'path', nextDir)
        await vi.waitFor(() => expect(stream).toThrowError(/今日已用 \$5\.00/))
        const clearsAfterMove = clear.mock.calls.length
        staleDownload.resolve(new Response(feed(10)))
        expect(await staleSync).toMatchObject({ status: 409, body: { error: 'directory-conflict' } })
        expect(clear).toHaveBeenCalledTimes(clearsAfterMove)
        expect(stream).toThrowError(/今日已用 \$5\.00/)
      } finally {
        staleDownload.resolve(new Response(null, { status: 503 }))
        await staleSync
      }
    } finally {
      await guard.waitForIdle()
      dispose()
    }
  })

  it('logs warning and stays non-throwing when refresh fails', async () => {
    const warn = vi.fn()
    const guard = new BudgetGuard({
      dir: () => '/tmp/unused',
      config: () => ({ daily: { cny: 10 }, hardBlock: true }),
      currency: () => 'CNY',
      logger: { info: vi.fn(), warn, error: vi.fn() },
      evaluate: async () => { throw new Error('disk failure') },
    })
    guard.scheduleRefresh()
    await guard.waitForIdle()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(guard.getSnapshot()).toBeUndefined()
  })

  it('creates LlmError with BUDGET_EXCEEDED and degrades cleanly if fromFailure/LlmError differs', () => {
    const err = createBudgetExceededError('over budget')
    expect(err).toBeInstanceOf(LlmError)
    expect((err as LlmError).code).toBe(BUDGET_EXCEEDED_CODE)
    expect((err as LlmError).failure).toEqual({ code: BUDGET_EXCEEDED_CODE, message: 'over budget' })

    const fromFailureSpy = vi.fn((f: { code: string; message: string }) => new LlmError(f.message, f.code))
    ;(LlmError as unknown as { fromFailure?: typeof fromFailureSpy }).fromFailure = fromFailureSpy
    try {
      const err2 = createBudgetExceededError('via fromFailure')
      expect(fromFailureSpy).toHaveBeenCalledWith({ code: BUDGET_EXCEEDED_CODE, message: 'via fromFailure' })
      expect((err2 as LlmError).code).toBe(BUDGET_EXCEEDED_CODE)
    } finally {
      delete (LlmError as unknown as { fromFailure?: typeof fromFailureSpy }).fromFailure
    }
  })

  it('synchronously blocks main/subagent llm/stream calls, allows compaction/aux, and unblocks live via volatile update', async () => {
    const dir = await makeTempDir('token-usage-guard-e2e-')
    const now = new Date()
    const { day } = localDayAndMonthKeys(now.getTime())

    await writeFile(join(dir, `usage-${day}.jsonl`), JSON.stringify({
      requestId: 'seed-1',
      time: now.getTime(),
      sessionId: 'main-session',
      model: 'deepseek-chat',
      usage: { inputTokens: 1_000_000, outputTokens: 0 },
    }) + '\n')
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      currency: 'RMB',
      usdExchangeRate: 7,
      models: [{ modelId: 'deepseek-chat', inputCostPerMillion: 10, outputCostPerMillion: 0 }],
    }))

    const app = new Context()
    await app.plugin(MockSessionPersistence)
    await app.plugin(MockSessions)
    await app.plugin(MockConnection)
    const llm = new MockLlm(app)

    await app.plugin(plugin, {
      path: dir,
      pricingUrl: 'http://127.0.0.1:0/pricing.json',
      budget: { daily: { cny: 5 }, hardBlock: true },
    })

    const mainRequest = (): GenerateOptions => ({
      provider: 'deepseek',
      model: 'deepseek-chat',
      messages: [],
      sessionId: 'main-session',
    } as unknown as GenerateOptions)

    // Wait for initial async BudgetGuard refresh triggered at startup.
    await vi.waitFor(() => {
      let threw: unknown
      try {
        llm.stream(mainRequest())
      } catch (error) {
        threw = error
      }
      expect(threw).toBeInstanceOf(LlmError)
      expect((threw as LlmError).code).toBe(BUDGET_EXCEEDED_CODE)
    }, { timeout: 3_000 })

    // Subagent request (sessionId present, no aux purpose) is also synchronously blocked.
    expect(() => llm.stream({
      provider: 'deepseek',
      model: 'deepseek-chat',
      messages: [],
      sessionId: 'subagent-session',
    } as unknown as GenerateOptions)).toThrowError(/消费已达预算上限/)

    // Compaction & auxiliary requests bypass hard block without throwing.
    const compactionStream = llm.stream({
      provider: 'deepseek',
      model: 'deepseek-chat',
      messages: [],
      sessionId: 'main-session',
      purpose: 'compaction',
    } as unknown as GenerateOptions)
    for await (const _chunk of compactionStream) {
      // consume stream
    }

    const titleStream = llm.stream({
      provider: 'deepseek',
      model: 'deepseek-chat',
      messages: [],
      sessionId: 'main-session',
      purpose: 'session-title',
    } as unknown as GenerateOptions)
    for await (const _chunk of titleStream) {
      // consume stream
    }

    const translationStream = llm.stream({
      provider: 'deepseek',
      model: 'deepseek-chat',
      messages: [],
      system: 'Translate the following text into English.',
    } as unknown as GenerateOptions)
    for await (const _chunk of translationStream) {
      // consume stream
    }

    // Raising the limit via loader/volatile-update takes effect immediately at 0ms.
    updateVolatileBudget(app, { daily: { cny: 20 }, hardBlock: true })
    expect(() => llm.stream(mainRequest())).not.toThrow()

    // Lowering the limit back re-blocks immediately; turning hardBlock off unblocks immediately.
    updateVolatileBudget(app, { daily: { cny: 5 }, hardBlock: true })
    expect(() => llm.stream(mainRequest())).toThrowError(/今日已用/)

    updateVolatileBudget(app, { daily: { cny: 5 }, hardBlock: false })
    expect(() => llm.stream(mainRequest())).not.toThrow()

    // Re-enable hardBlock with a ¥15 daily limit (currently ¥10 spent -> allowed),
    // then record a live session event that pushes today's spend past ¥15.
    updateVolatileBudget(app, { daily: { cny: 15 }, hardBlock: true })
    expect(() => llm.stream(mainRequest())).not.toThrow()

    app.emit('session/event', { id: 'main-session', snapshotEvents: () => [] } as unknown as never, messageEvent({
      time: now.getTime() + 1000,
      messageId: 'live-push-over',
      model: 'deepseek-chat',
      usage: { inputTokens: 1_000_000, outputTokens: 0 },
    }))

    await vi.waitFor(() => {
      let threw: unknown
      try {
        llm.stream(mainRequest())
      } catch (error) {
        threw = error
      }
      expect(threw).toBeInstanceOf(LlmError)
      expect((threw as LlmError).code).toBe(BUDGET_EXCEEDED_CODE)
      expect((threw as Error).message).toContain('今日已用 ¥20.00 / ¥15.00（133%）')
    }, { timeout: 3_000 })

    app.registry.delete(plugin)
  })

  it('ignores BUDGET_EXCEEDED in recordFromTurnEnd so local block does not pollute failure rate', () => {
    const blockedEnd = turnEndEvent({
      reason: {
        kind: 'error',
        error: { code: BUDGET_EXCEEDED_CODE, message: '消费已达预算上限' },
      },
    })
    expect(recordFromTurnEnd(blockedEnd, 's-1', 'deepseek-chat', 'deepseek')).toBeNull()

    const realFailure = turnEndEvent({
      reason: {
        kind: 'error',
        error: { code: 'RATE_LIMIT', message: 'too many requests' },
      },
    })
    expect(recordFromTurnEnd(realFailure, 's-1', 'deepseek-chat', 'deepseek')).toMatchObject({
      kind: 'failure',
      failureCode: 'RATE_LIMIT',
    })
  })

  it('recomputes BudgetGuard watermark excluding excludedCostProviders, unblocks at 0ms on volatile update, and preserves cache on unrelated volatile edits', async () => {
    const dir = await makeTempDir('token-usage-guard-excl-')
    const now = new Date()
    const { day } = localDayAndMonthKeys(now.getTime())

    // ¥10 on zai-coding-cn + ¥2 on deepseek-official = ¥12 total against ¥5 daily limit.
    await writeFile(join(dir, `usage-${day}.jsonl`), [
      JSON.stringify({
        requestId: 'seed-sub',
        time: now.getTime(),
        sessionId: 'main-session',
        model: 'deepseek-chat',
        provider: 'zai-coding-cn',
        usage: { inputTokens: 1_000_000, outputTokens: 0 },
      }),
      JSON.stringify({
        requestId: 'seed-api',
        time: now.getTime() + 1,
        sessionId: 'main-session',
        model: 'deepseek-chat',
        provider: 'deepseek-official',
        usage: { inputTokens: 200_000, outputTokens: 0 },
      }),
    ].join('\n') + '\n')
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      currency: 'RMB',
      usdExchangeRate: 7,
      models: [{ modelId: 'deepseek-chat', inputCostPerMillion: 10, outputCostPerMillion: 0 }],
    }))

    // Unit-level BudgetGuard recomputation with excludedCostProviders callback.
    let excluded = new Set<string>(['zai-coding-cn'])
    const unitGuard = new BudgetGuard({
      dir: () => dir,
      config: () => ({ daily: { cny: 5 }, hardBlock: true }),
      currency: () => 'CNY',
      excludedCostProviders: () => excluded,
      now: () => now.getTime(),
    })
    unitGuard.scheduleRefresh()
    await unitGuard.waitForIdle()
    expect(unitGuard.getSnapshot()?.periods[0]?.spent).toBeCloseTo(2, 6)
    expect(unitGuard.checkBlock({ daily: { cny: 5 }, hardBlock: true }, 'CNY', now.getTime())).toBeUndefined()

    excluded = new Set<string>()
    unitGuard.clear()
    unitGuard.scheduleRefresh()
    await unitGuard.waitForIdle()
    expect(unitGuard.getSnapshot()?.periods[0]?.spent).toBeCloseTo(12, 6)
    expect(unitGuard.checkBlock({ daily: { cny: 5 }, hardBlock: true }, 'CNY', now.getTime())?.snapshot.blocked).toBe(true)

    // Full plugin volatile-update integration.
    const app = new Context()
    await app.plugin(MockSessionPersistence)
    await app.plugin(MockSessions)
    await app.plugin(MockConnection)
    const llm = new MockLlm(app)

    await app.plugin(plugin, {
      path: dir,
      pricingUrl: 'http://127.0.0.1:0/pricing.json',
      budget: { daily: { cny: 5 }, hardBlock: true },
    })

    const mainRequest = (): GenerateOptions => ({
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      messages: [],
      sessionId: 'main-session',
    } as unknown as GenerateOptions)

    // Initially blocked at ¥12 / ¥5.
    await vi.waitFor(() => {
      expect(() => llm.stream(mainRequest())).toThrowError(/今日已用 ¥12\.00/)
    }, { timeout: 3_000 })

    // Unrelated volatile update (sidebarPinned) MUST NOT clear BudgetGuard cache — still blocks synchronously!
    updateVolatileField(app, 'sidebarPinned', true)
    expect(() => llm.stream(mainRequest())).toThrowError(/今日已用 ¥12\.00/)

    // Equivalent empty array [] -> no effective change, MUST NOT clear cache!
    updateVolatileField(app, 'excludedCostProviders', [])
    expect(() => llm.stream(mainRequest())).toThrowError(/今日已用 ¥12\.00/)

    // Excluding zai-coding-cn unblocks synchronously at 0ms and recomputes watermark to ¥2.
    updateVolatileField(app, 'excludedCostProviders', ['zai-coding-cn'])
    expect(() => llm.stream(mainRequest())).not.toThrow()

    // Re-including zai-coding-cn clears cache and async refresh restores block at ¥12.
    updateVolatileField(app, 'excludedCostProviders', undefined)
    await vi.waitFor(() => {
      expect(() => llm.stream(mainRequest())).toThrowError(/今日已用 ¥12\.00/)
    }, { timeout: 3_000 })

    app.registry.delete(plugin)
  })
})

describe('Per-provider spending budget', () => {
  it('validates providers schema and strictly rejects provider limits exceeding global limits of the same period', () => {
    expect(() => validateBudgetConfig({
      daily: { cny: 50 },
      providers: {
        glm: { daily: { cny: 50 }, monthly: { cny: 200 }, hardBlock: true },
        openrouter: { daily: { cny: 30 }, warnRatio: 0.85 },
      },
    })).not.toThrow()

    // Shared pool where sum > global is valid as long as each provider <= global.
    expect(findProviderBudgetExceedances({
      daily: { cny: 100 },
      providers: {
        glm: { daily: { cny: 60 } },
        openrouter: { daily: { cny: 60 } },
      },
    })).toEqual([])

    // Single provider exceeding same-period global limit is strictly rejected.
    expect(() => validateBudgetConfig({
      daily: { cny: 50 },
      providers: { glm: { daily: { cny: 100 } } },
    })).toThrow(/cannot exceed global budget\.daily\.cny/)

    expect(() => validateBudgetConfig({
      monthly: { usd: 20 },
      providers: { openrouter: { monthly: { usd: 25 } } },
    })).toThrow(/cannot exceed global budget\.monthly\.usd/)

    expect(() => validateBudgetConfig({
      providers: { '   ': { daily: { cny: 10 } } },
    })).toThrow(/non-empty trimmed string/)

    expect(() => validateBudgetConfig({
      providers: { glm: { warnRatio: 0.2 } },
    })).toThrow(/warnRatio/)
  })

  it('evaluates provider-only budgets without global caps and honors excludedCostProviders', () => {
    const nowMs = new Date(2026, 11, 16, 10, 0).getTime()
    const snapshot = evaluateBudgetSnapshot({
      config: {
        hardBlock: false,
        providers: {
          openrouter: { daily: { cny: 10 }, hardBlock: true },
          glm: { monthly: { cny: 50 } },
        },
      },
      currency: 'CNY',
      costState: 'ready',
      usdExchangeRate: DEFAULT_USD_EXCHANGE_RATE,
      byDay: [],
      nowMs,
      providerDailyCostRmb: new Map([['openrouter', 12], ['glm', 30]]),
      providerMonthlyCostRmb: new Map([['openrouter', 12], ['glm', 30]]),
      excludedCostProviders: new Set(['glm']),
      providerNames: { openrouter: 'OpenRouter' },
    })

    expect(snapshot).toBeDefined()
    expect(snapshot?.periods).toEqual([])
    expect(snapshot?.blocked).toBe(false)
    expect(snapshot?.providers).toHaveLength(2)

    const glm = snapshot?.providers?.find(p => p.provider === 'glm')
    expect(glm?.excludedFromCost).toBe(true)
    expect(glm?.periods[0]?.spent).toBe(0)
    expect(glm?.blocked).toBe(false)

    const openrouter = snapshot?.providers?.find(p => p.provider === 'openrouter')
    expect(openrouter?.displayName).toBe('OpenRouter')
    expect(openrouter?.overall).toBe('exceeded')
    expect(openrouter?.blocked).toBe(true)
  })

  it('synchronously reapplies provider configs and isolates hard-block by outgoing provider route key', async () => {
    const nowMs = new Date(2026, 11, 16, 12, 0).getTime()
    const { day, month } = localDayAndMonthKeys(nowMs)

    const config: BudgetConfig = {
      daily: { cny: 50 },
      hardBlock: true,
      providers: {
        openrouter: { daily: { cny: 10 } },
        deepseek: { daily: { cny: 40 } },
      },
    }

    const guard = new BudgetGuard({
      dir: () => '/tmp/unused',
      config: () => config,
      currency: () => 'CNY',
      now: () => nowMs,
      evaluate: async () => ({
        currency: 'CNY',
        warnRatio: 0.8,
        hardBlock: true,
        costReady: true,
        periods: [{ period: 'daily', key: day, limit: 50, spent: 25, ratio: 0.5, level: 'ok' }],
        overall: 'ok',
        blocked: false,
        providers: [
          {
            provider: 'openrouter',
            displayName: 'OpenRouter',
            warnRatio: 0.8,
            hardBlock: true,
            excludedFromCost: false,
            periods: [{ period: 'daily', key: day, limit: 10, spent: 12, ratio: 1.2, level: 'exceeded' }],
            overall: 'exceeded',
            blocked: true,
          },
          {
            provider: 'deepseek',
            displayName: 'DeepSeek',
            warnRatio: 0.8,
            hardBlock: true,
            excludedFromCost: false,
            periods: [{ period: 'daily', key: day, limit: 40, spent: 13, ratio: 0.325, level: 'ok' }],
            overall: 'ok',
            blocked: false,
          },
        ],
      }),
    })

    guard.scheduleRefresh()
    await guard.waitForIdle()

    // OpenRouter is blocked with attribution and switch hint; DeepSeek passes.
    const blockedOpenRouter = guard.checkBlock(config, 'CNY', nowMs, 'openrouter')
    expect(blockedOpenRouter?.provider?.provider).toBe('openrouter')
    expect(blockedOpenRouter?.message).toContain('OpenRouter')
    expect(blockedOpenRouter?.message).toContain('可切换其他供应商继续对话')
    expect(guard.checkBlock(config, 'CNY', nowMs, 'deepseek')).toBeUndefined()

    // Setting hardBlock: false override on OpenRouter unblocks synchronously.
    const warnOnlyConfig: BudgetConfig = {
      ...config,
      providers: {
        ...config.providers,
        openrouter: { daily: { cny: 10 }, hardBlock: false },
      },
    }
    expect(guard.checkBlock(warnOnlyConfig, 'CNY', nowMs, 'openrouter')).toBeUndefined()

    // Global cap blocks even when individual provider is under its own cap (shared pool).
    const globalExceededConfig: BudgetConfig = {
      daily: { cny: 20 },
      hardBlock: true,
      providers: {
        deepseek: { daily: { cny: 20 } },
      },
    }
    const globalVerdict = guard.checkBlock(globalExceededConfig, 'CNY', nowMs, 'deepseek')
    expect(globalVerdict?.provider).toBeUndefined()
    expect(globalVerdict?.message).toContain('今日已用 ¥25.00 / ¥20.00')

    // Adding a brand new period key not in snapshot forces fail-open refresh.
    const addedMonthConfig: BudgetConfig = {
      ...config,
      providers: {
        ...config.providers,
        openrouter: { daily: { cny: 10 }, monthly: { cny: 30 } },
      },
    }
    expect(reapplyBudgetConfig(guard.getSnapshot()!, addedMonthConfig, nowMs)).toBeUndefined()
    expect(month).toMatch(/^\d{4}-\d{2}$/)
  })

  it('keeps global and cached provider hard-blocks active when a new uncached provider budget is added', async () => {
    const nowMs = new Date(2026, 11, 16, 12, 0).getTime()
    const { day } = localDayAndMonthKeys(nowMs)

    let phase: 'initial' | 'refreshed' = 'initial'
    const evaluate = vi.fn(async (): Promise<BudgetSnapshot> => {
      if (phase === 'initial') {
        return {
          currency: 'CNY',
          warnRatio: 0.8,
          hardBlock: true,
          costReady: true,
          periods: [{ period: 'daily', key: day, limit: 20, spent: 25, ratio: 1.25, level: 'exceeded' }],
          overall: 'exceeded',
          blocked: true,
          providers: [
            {
              provider: 'provider-a',
              displayName: 'Provider A',
              warnRatio: 0.8,
              hardBlock: true,
              excludedFromCost: false,
              periods: [{ period: 'daily', key: day, limit: 10, spent: 15, ratio: 1.5, level: 'exceeded' }],
              overall: 'exceeded',
              blocked: true,
            },
          ],
        }
      }
      return {
        currency: 'CNY',
        warnRatio: 0.8,
        hardBlock: true,
        costReady: true,
        periods: [{ period: 'daily', key: day, limit: 20, spent: 25, ratio: 1.25, level: 'exceeded' }],
        overall: 'exceeded',
        blocked: true,
        providers: [
          {
            provider: 'provider-a',
            displayName: 'Provider A',
            warnRatio: 0.8,
            hardBlock: true,
            excludedFromCost: false,
            periods: [{ period: 'daily', key: day, limit: 10, spent: 15, ratio: 1.5, level: 'exceeded' }],
            overall: 'exceeded',
            blocked: true,
          },
          {
            provider: 'provider-b',
            displayName: 'Provider B',
            warnRatio: 0.8,
            hardBlock: true,
            excludedFromCost: false,
            periods: [{ period: 'daily', key: day, limit: 8, spent: 10, ratio: 1.25, level: 'exceeded' }],
            overall: 'exceeded',
            blocked: true,
          },
        ],
      }
    })

    let activeConfig: BudgetConfig = {
      daily: { cny: 20 },
      hardBlock: true,
      providers: {
        'provider-a': { daily: { cny: 10 } },
      },
    }

    const guard = new BudgetGuard({
      dir: () => '/tmp/unused',
      config: () => activeConfig,
      currency: () => 'CNY',
      now: () => nowMs,
      evaluate,
    })

    guard.scheduleRefresh()
    await guard.waitForIdle()
    expect(evaluate).toHaveBeenCalledTimes(1)

    // Hot-update adds an uncached provider-b budget while global daily cap is exceeded.
    phase = 'refreshed'
    activeConfig = {
      daily: { cny: 20 },
      hardBlock: true,
      providers: {
        'provider-a': { daily: { cny: 10 } },
        'provider-b': { daily: { cny: 8 } },
      },
    }

    const partial = reapplyBudgetConfigPartial(guard.getSnapshot()!, activeConfig, nowMs)
    expect(partial?.needsRefresh).toBe(true)
    expect(partial?.snapshot.blocked).toBe(true)
    expect(partial?.snapshot.providers?.map(p => p.provider)).toEqual(['provider-a'])

    const scheduleSpy = vi.spyOn(guard, 'scheduleRefresh')

    // Synchronous checkBlock MUST NOT fail open for global, provider-a, or other providers.
    const globalVerdict = guard.checkBlock(activeConfig, 'CNY', nowMs)
    expect(globalVerdict?.provider).toBeUndefined()
    expect(globalVerdict?.message).toContain('今日已用 ¥25.00 / ¥20.00')
    expect((createBudgetExceededError(globalVerdict!.message) as LlmError).code).toBe(BUDGET_EXCEEDED_CODE)

    const otherProviderVerdict = guard.checkBlock(activeConfig, 'CNY', nowMs, 'provider-b')
    expect(otherProviderVerdict?.provider).toBeUndefined()
    expect(otherProviderVerdict?.message).toContain('今日已用 ¥25.00 / ¥20.00')

    const thirdProviderVerdict = guard.checkBlock(activeConfig, 'CNY', nowMs, 'provider-c')
    expect(thirdProviderVerdict?.provider).toBeUndefined()
    expect(thirdProviderVerdict?.message).toContain('今日已用 ¥25.00 / ¥20.00')

    const cachedProviderVerdict = guard.checkBlock(activeConfig, 'CNY', nowMs, 'provider-a')
    expect(cachedProviderVerdict?.provider?.provider).toBe('provider-a')
    expect(cachedProviderVerdict?.message).toContain('Provider A')

    // Asynchronous refresh was triggered to populate provider-b.
    expect(scheduleSpy).toHaveBeenCalled()
    await guard.waitForIdle()
    expect(evaluate).toHaveBeenCalledTimes(2)

    // After refresh settles, provider-b is enforced with provider attribution.
    const refreshedProviderBVerdict = guard.checkBlock(activeConfig, 'CNY', nowMs, 'provider-b')
    expect(refreshedProviderBVerdict?.provider?.provider).toBe('provider-b')
    expect(refreshedProviderBVerdict?.message).toContain('Provider B')
    expect(refreshedProviderBVerdict?.message).toContain('今日已用 ¥10.00 / ¥8.00')
  })

  it('bypasses both global and provider hard-blocks for providers in excludedCostProviders', async () => {
    const nowMs = new Date(2026, 11, 16, 14, 0).getTime()
    const { day } = localDayAndMonthKeys(nowMs)

    let excluded = new Set<string>(['zai-coding-cn'])
    const config: BudgetConfig = {
      daily: { cny: 10 },
      hardBlock: true,
      providers: {
        'zai-coding-cn': { daily: { cny: 5 }, hardBlock: true },
        'deepseek-official': { daily: { cny: 10 }, hardBlock: true },
      },
    }

    const guard = new BudgetGuard({
      dir: () => '/tmp/unused',
      config: () => config,
      currency: () => 'CNY',
      excludedCostProviders: () => excluded,
      now: () => nowMs,
      evaluate: async () => ({
        currency: 'CNY',
        warnRatio: 0.8,
        hardBlock: true,
        costReady: true,
        periods: [{ period: 'daily', key: day, limit: 10, spent: 15, ratio: 1.5, level: 'exceeded' }],
        overall: 'exceeded',
        blocked: true,
        providers: [
          {
            provider: 'zai-coding-cn',
            warnRatio: 0.8,
            hardBlock: true,
            excludedFromCost: false,
            periods: [{ period: 'daily', key: day, limit: 5, spent: 8, ratio: 1.6, level: 'exceeded' }],
            overall: 'exceeded',
            blocked: true,
          },
        ],
      }),
    })

    guard.scheduleRefresh()
    await guard.waitForIdle()

    // Excluded provider passes synchronously even while global and stale provider statuses are blocked.
    expect(guard.checkBlock(config, 'CNY', nowMs, 'zai-coding-cn')).toBeUndefined()

    // Billed providers and unattributed calls remain blocked by the global cap.
    expect(guard.checkBlock(config, 'CNY', nowMs, 'deepseek-official')?.message).toContain('今日已用 ¥15.00 / ¥10.00')
    expect(guard.checkBlock(config, 'CNY', nowMs, '')?.message).toContain('今日已用 ¥15.00 / ¥10.00')
    expect(guard.checkBlock(config, 'CNY', nowMs)?.message).toContain('今日已用 ¥15.00 / ¥10.00')

    // Removing the provider from excludedCostProviders restores blocking immediately.
    excluded = new Set<string>()
    expect(guard.checkBlock(config, 'CNY', nowMs, 'zai-coding-cn')?.provider?.provider).toBe('zai-coding-cn')

    // Full plugin llm/stream integration: billed provider hits global hard-block,
    // switching to an excluded-cost provider passes through without throwing.
    const dir = await makeTempDir('token-usage-guard-bypass-excl-')
    const liveNow = new Date()
    const liveDay = localDayAndMonthKeys(liveNow.getTime()).day

    await writeFile(join(dir, `usage-${liveDay}.jsonl`), [
      JSON.stringify({
        requestId: 'billed-over-limit',
        time: liveNow.getTime(),
        sessionId: 'main-session',
        model: 'deepseek-chat',
        provider: 'deepseek-official',
        usage: { inputTokens: 1_000_000, outputTokens: 0 },
      }),
    ].join('\n') + '\n')
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      currency: 'RMB',
      usdExchangeRate: 7,
      models: [{ modelId: 'deepseek-chat', inputCostPerMillion: 10, outputCostPerMillion: 0 }],
    }))

    const app = new Context()
    await app.plugin(MockSessionPersistence)
    await app.plugin(MockSessions)
    await app.plugin(MockConnection)
    const llm = new MockLlm(app)

    await app.plugin(plugin, {
      path: dir,
      pricingUrl: 'http://127.0.0.1:0/pricing.json',
      budget: { daily: { cny: 5 }, hardBlock: true },
      excludedCostProviders: ['zai-coding-cn'],
    })

    const requestFor = (provider: string): GenerateOptions => ({
      provider,
      model: 'deepseek-chat',
      messages: [],
      sessionId: 'main-session',
    } as unknown as GenerateOptions)

    // Billed provider is blocked by global ¥5 limit (¥10 spent).
    await vi.waitFor(() => {
      expect(() => llm.stream(requestFor('deepseek-official'))).toThrowError(/今日已用 ¥10\.00 \/ ¥5\.00/)
    }, { timeout: 3_000 })

    // Switching to an excluded-cost provider succeeds while global hard-block stays active.
    const excludedStream = llm.stream(requestFor('zai-coding-cn'))
    for await (const _chunk of excludedStream) {
      // consume stream
    }

    // Re-including the provider in billing restores global blocking once cache refreshes.
    updateVolatileField(app, 'excludedCostProviders', [])
    await vi.waitFor(() => {
      expect(() => llm.stream(requestFor('zai-coding-cn'))).toThrowError(/今日已用 ¥10\.00 \/ ¥5\.00/)
    }, { timeout: 3_000 })

    // Excluding it again unblocks it immediately at 0ms.
    updateVolatileField(app, 'excludedCostProviders', ['zai-coding-cn'])
    expect(() => llm.stream(requestFor('zai-coding-cn'))).not.toThrow()

    app.registry.delete(plugin)
  })
})
