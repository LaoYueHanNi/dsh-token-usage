import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { LlmError, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import * as plugin from '../src/index.ts'
import {
  evaluateBudgetSnapshot,
  formatBudgetExceededMessage,
  hasConfiguredBudget,
  localDayAndMonthKeys,
  reapplyBudgetConfig,
  resolveBudgetLimit,
  validateBudgetConfig,
} from '../src/budget.ts'
import { BudgetGuard, createBudgetExceededError } from '../src/budget-guard.ts'
import { createStatsRoute, STATS_PATH } from '../src/stats-route.ts'
import { recordFromTurnEnd } from '../src/usage-record.ts'
import {
  BUDGET_EXCEEDED_CODE,
  BUDGET_WARN_RATIO_DEFAULT,
  BUDGET_WARN_RATIO_MAX,
  BUDGET_WARN_RATIO_MIN,
  DEFAULT_USD_EXCHANGE_RATE,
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
