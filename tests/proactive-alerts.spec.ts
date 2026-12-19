// @vitest-environment node
/**
 * Unit & integration tests for proactive light reminders (`src/alerts.ts`,
 * `src/index.ts` config schema/validation, and `/token-usage/stats?fields=alerts`
 * route): config backward compatibility & loud rejection, DeepSeek 5/10/15m peak
 * lead notices & off-peak switchovers, weekend/holiday/make-up workday rules,
 * global & provider budget threshold crossing dedupe, cross-day/cross-month
 * localStorage pruning, and active/recent peak-model filtering.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AlertsLedgerStore,
  alertsConfigEquals,
  evaluateBudgetAlerts,
  evaluateCacheCollapseAlert,
  evaluatePeakAlerts,
  muteDayKeyFor,
  nextPeakAlertWakeMs,
  OFFPEAK_ENTRY_GRACE_MS,
  resolveAlertsConfig,
  serializeAlertsConfig,
  validateAlertsConfig,
  type AlertStorageLike,
} from '../src/alerts.ts'
import { validateConfig, type Config } from '../src/index.ts'
import { createStatsRoute, STATS_PATH } from '../src/stats-route.ts'
import {
  DEFAULT_ALERTS_CONFIG,
  encodeStatsQuery,
  type ActivePeakSchedule,
  type BudgetSnapshot,
} from '../src/wire.ts'
import { localDayAndMonthKeys } from '../src/budget.ts'

function bjEpochMs(year: number, month: number, day: number, hour: number, minute: number, second = 0): number {
  return Date.UTC(year, month - 1, day, hour - 8, minute, second)
}

function makeDeepSeekSchedule(options: {
  model?: string
  windows?: Array<{ startMinute: number; endMinute: number }>
  daysOfWeek?: number[]
  offDays?: string[]
  workDays?: string[]
} = {}): ActivePeakSchedule {
  return {
    model: options.model ?? 'deepseek-chat',
    base: { inputPerMillion: 2, outputPerMillion: 8 },
    slots: [{
      windows: options.windows ?? [{ startMinute: 9 * 60, endMinute: 12 * 60 }],
      daysOfWeek: options.daysOfWeek ?? [1, 2, 3, 4, 5],
      ...(options.offDays !== undefined ? { offDays: options.offDays } : {}),
      ...(options.workDays !== undefined ? { workDays: options.workDays } : {}),
      rates: { inputPerMillion: 4, outputPerMillion: 16 },
    }],
  }
}

class MemoryStorage implements AlertStorageLike {
  readonly data = new Map<string, string>()
  getItem(key: string): string | null { return this.data.get(key) ?? null }
  setItem(key: string, value: string): void { this.data.set(key, value) }
  removeItem(key: string): void { this.data.delete(key) }
}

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
    read: () => ({ status, body: JSON.parse(raw) as unknown }),
  }
}

describe('alerts configuration validation and resolution', () => {
  it('maintains 100% backward compatibility when alerts is omitted and provides expected defaults', () => {
    expect(() => validateConfig({})).not.toThrow()
    expect(() => validateAlertsConfig(undefined)).not.toThrow()

    expect(resolveAlertsConfig(undefined)).toEqual({
      enabled: true,
      inAppToast: true,
      osNotification: false,
      peak: { enabled: true, leadMinutes: 10, notifyOffPeak: true },
      budget: { enabled: true },
      contextAnomaly: { enabled: true },
    })
  })

  it('accepts valid partial, volatile, and serialized alerts configs', () => {
    expect(() => validateConfig({
      alerts: {
        enabled: true,
        inAppToast: true,
        osNotification: false,
        peak: { enabled: true, leadMinutes: 15, notifyOffPeak: false },
        budget: { enabled: true },
      },
    })).not.toThrow()

    const volatileCfg = {
      alerts: {
        get: () => ({ osNotification: true, peak: { leadMinutes: 5 as const } }),
      },
    } as unknown as Config
    expect(() => validateConfig(volatileCfg)).not.toThrow()

    const resolved = resolveAlertsConfig({ peak: { leadMinutes: 15 } })
    expect(resolved.peak.leadMinutes).toBe(15)
    expect(resolved.inAppToast).toBe(true)
    expect(alertsConfigEquals(serializeAlertsConfig(DEFAULT_ALERTS_CONFIG), undefined)).toBe(true)
  })

  it('rejects unknown keys, invalid types, and unsupported leadMinutes values', () => {
    expect(() => validateConfig({ alerts: 'bad' } as unknown as Config)).toThrow(/"alerts" must be an object/)
    expect(() => validateConfig({ alerts: { unknownField: true } } as unknown as Config)).toThrow(/unknown alerts key/)
    expect(() => validateConfig({ alerts: { enabled: 'yes' } } as unknown as Config)).toThrow(/must be a boolean/)
    expect(() => validateConfig({ alerts: { osNotification: 1 } } as unknown as Config)).toThrow(/must be a boolean/)
    expect(() => validateConfig({ alerts: { peak: { extra: 1 } } } as unknown as Config)).toThrow(/unknown alerts.peak key/)
    expect(() => validateConfig({ alerts: { peak: { leadMinutes: 7 } } } as unknown as Config)).toThrow(/leadMinutes/)
    expect(() => validateConfig({ alerts: { peak: { notifyOffPeak: 'no' } } } as unknown as Config)).toThrow(/must be a boolean/)
    expect(() => validateConfig({ alerts: { budget: [] } } as unknown as Config)).toThrow(/must be an object/)
    expect(() => validateConfig({ alerts: { budget: { foo: false } } } as unknown as Config)).toThrow(/unknown alerts.budget key/)
    expect(() => validateConfig({ alerts: { budget: { enabled: 'true' } } } as unknown as Config)).toThrow(/must be a boolean/)
  })
})

describe('DeepSeek peak/off-peak & holiday transition evaluator', () => {
  it.each([5, 10, 15] as const)('triggers peak-upcoming exactly inside the %im lead window (UTC+8)', (leadMinutes) => {
    const schedule = makeDeepSeekSchedule()
    const cfg = resolveAlertsConfig({ peak: { leadMinutes } })
    // 2026-12-18 is a Friday (weekday)
    const tooEarly = bjEpochMs(2026, 12, 18, 9, 0) - (leadMinutes + 1) * 60_000
    expect(evaluatePeakAlerts([schedule], tooEarly, cfg)).toEqual([])

    const exactBoundary = bjEpochMs(2026, 12, 18, 9, 0) - leadMinutes * 60_000
    const alerts = evaluatePeakAlerts([schedule], exactBoundary, cfg)
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toMatchObject({
      kind: 'peak-upcoming',
      category: 'peak',
      severity: 'warning',
      brandLabel: 'DeepSeek',
      multiplier: 2,
      remainingMinutes: leadMinutes,
      windowStartMinute: 9 * 60,
      windowEndMinute: 12 * 60,
    })

    // Inside the peak window: no peak-upcoming alert
    expect(evaluatePeakAlerts([schedule], bjEpochMs(2026, 12, 18, 9, 5), cfg)).toEqual([])
  })

  it('triggers offpeak-start inside the entry grace window and stays silent afterward or when disabled', () => {
    const schedule = makeDeepSeekSchedule({
      windows: [
        { startMinute: 9 * 60, endMinute: 12 * 60 },
        { startMinute: 14 * 60, endMinute: 18 * 60 },
      ],
    })
    const cfg = resolveAlertsConfig(undefined)

    const atSwitch = bjEpochMs(2026, 12, 18, 12, 0, 0)
    expect(evaluatePeakAlerts([schedule], atSwitch, cfg)).toEqual([
      expect.objectContaining({
        kind: 'offpeak-start',
        category: 'peak',
        severity: 'success',
        brandLabel: 'DeepSeek',
        offPeakStartMinute: 12 * 60,
        offPeakEndMinute: 14 * 60,
      }),
    ])

    // Still inside grace window (4 minutes in)
    expect(evaluatePeakAlerts([schedule], atSwitch + 4 * 60_000, cfg)).toHaveLength(1)
    // Past grace window (6 minutes in): silent so unrelated mid-afternoon opens do not spam
    expect(evaluatePeakAlerts([schedule], atSwitch + OFFPEAK_ENTRY_GRACE_MS + 60_000, cfg)).toEqual([])
    // Disabled via notifyOffPeak: false
    expect(evaluatePeakAlerts([schedule], atSwitch, resolveAlertsConfig({ peak: { notifyOffPeak: false } }))).toEqual([])
  })

  it('stays completely silent all day on weekends and statutory holidays, while honoring workDays', () => {
    const schedule = makeDeepSeekSchedule({
      offDays: ['2026-10-01'],
      workDays: ['2026-10-10'], // Saturday make-up workday
    })
    const cfg = resolveAlertsConfig({ peak: { leadMinutes: 10 } })

    // Saturday 2026-12-19: silent before & after slot times
    expect(evaluatePeakAlerts([schedule], bjEpochMs(2026, 12, 19, 8, 50), cfg)).toEqual([])
    expect(evaluatePeakAlerts([schedule], bjEpochMs(2026, 12, 19, 12, 0), cfg)).toEqual([])

    // Statutory holiday Thursday 2026-10-01 in offDays: silent all day
    expect(evaluatePeakAlerts([schedule], bjEpochMs(2026, 10, 1, 8, 50), cfg)).toEqual([])
    expect(evaluatePeakAlerts([schedule], bjEpochMs(2026, 10, 1, 12, 0), cfg)).toEqual([])

    // Make-up Saturday 2026-10-10 in workDays: alerts normally
    expect(evaluatePeakAlerts([schedule], bjEpochMs(2026, 10, 10, 8, 50), cfg)).toHaveLength(1)
    expect(evaluatePeakAlerts([schedule], bjEpochMs(2026, 10, 10, 12, 0), cfg)).toHaveLength(1)
  })

  it('handles overnight DeepSeek schedules cleanly across midnight and deduplicates sibling models', () => {
    const chat = makeDeepSeekSchedule({
      model: 'deepseek-chat',
      windows: [{ startMinute: 0, endMinute: 30 }, { startMinute: 8 * 60 + 30, endMinute: 24 * 60 }],
    })
    const reasoner = makeDeepSeekSchedule({
      model: 'deepseek-reasoner',
      windows: [{ startMinute: 0, endMinute: 30 }, { startMinute: 8 * 60 + 30, endMinute: 24 * 60 }],
    })
    const cfg = resolveAlertsConfig({ peak: { leadMinutes: 10 } })

    // 2026-12-17 (Thursday) 08:20 UTC+8 -> single unified DeepSeek peak-upcoming (08:30–00:30 next day)
    const before = evaluatePeakAlerts([chat, reasoner], bjEpochMs(2026, 12, 17, 8, 20), cfg)
    expect(before).toHaveLength(1)
    expect(before[0]).toMatchObject({
      kind: 'peak-upcoming',
      brandLabel: 'DeepSeek',
      windowStartMinute: 8 * 60 + 30,
      windowEndMinute: 30,
    })

    // 2026-12-18 (Friday) 08:20 UTC+8 -> Saturday is off-peak, so Friday's peak ends at 24:00
    const beforeFriday = evaluatePeakAlerts([chat, reasoner], bjEpochMs(2026, 12, 18, 8, 20), cfg)
    expect(beforeFriday).toHaveLength(1)
    expect(beforeFriday[0]).toMatchObject({
      kind: 'peak-upcoming',
      brandLabel: 'DeepSeek',
      windowStartMinute: 8 * 60 + 30,
      windowEndMinute: 1440,
    })

    // 2026-12-18 00:30 UTC+8 -> single unified DeepSeek offpeak-start (00:30–08:30)
    const offpeak = evaluatePeakAlerts([chat, reasoner], bjEpochMs(2026, 12, 18, 0, 30), cfg)
    expect(offpeak).toHaveLength(1)
    expect(offpeak[0]).toMatchObject({
      kind: 'offpeak-start',
      offPeakStartMinute: 30,
      offPeakEndMinute: 8 * 60 + 30,
    })

    // Friday 24:00 (Saturday 00:00 UTC+8) ends Friday's peak -> emits offpeak-start & schedules wake
    expect(nextPeakAlertWakeMs([chat], bjEpochMs(2026, 12, 18, 20, 0), cfg)).toBe(bjEpochMs(2026, 12, 19, 0, 0))
    const fridayEndOffpeak = evaluatePeakAlerts([chat], bjEpochMs(2026, 12, 19, 0, 0), cfg)
    expect(fridayEndOffpeak).toHaveLength(1)
    expect(fridayEndOffpeak[0]).toMatchObject({
      kind: 'offpeak-start',
      offPeakStartMinute: 0,
      offPeakEndMinute: null,
    })

    // Sunday 23:50 UTC+8 warns 10m before Monday 00:00 peak & aligns wake time
    expect(nextPeakAlertWakeMs([chat], bjEpochMs(2026, 12, 20, 23, 0), cfg)).toBe(bjEpochMs(2026, 12, 20, 23, 50))
    const sundayBeforeMonday = evaluatePeakAlerts([chat], bjEpochMs(2026, 12, 20, 23, 50), cfg)
    expect(sundayBeforeMonday).toHaveLength(1)
    expect(sundayBeforeMonday[0]).toMatchObject({
      kind: 'peak-upcoming',
      cycleKey: '2026-12-21',
      windowStartMinute: 0,
      windowEndMinute: 30,
    })

    // Upcoming next-day cycleKey is not prematurely pruned on Sunday 23:51
    const storage = new MemoryStorage()
    const ledger = new AlertsLedgerStore(storage)
    const sun2350 = bjEpochMs(2026, 12, 20, 23, 50)
    const sun2351 = bjEpochMs(2026, 12, 20, 23, 51)
    ledger.markDeduped(sundayBeforeMonday[0]!.dedupeKey, sundayBeforeMonday[0]!.cycleKey, sun2350)
    expect(ledger.hasDeduped(sundayBeforeMonday[0]!.dedupeKey, sun2351)).toBe(true)

    // Exactly 24h off-peak gap omits redundant identical end clock (shows "From HH:MM" instead of "18:00–18:00")
    const twoDayExact24h: ActivePeakSchedule = {
      model: 'deepseek-chat',
      base: { inputPerMillion: 2, outputPerMillion: 8 },
      slots: [
        { windows: [{ startMinute: 12 * 60, endMinute: 18 * 60 }], daysOfWeek: [5], rates: { inputPerMillion: 4, outputPerMillion: 16 } },
        { windows: [{ startMinute: 18 * 60, endMinute: 20 * 60 }], daysOfWeek: [6], rates: { inputPerMillion: 4, outputPerMillion: 16 } },
      ],
    }
    const exact24hAlert = evaluatePeakAlerts([twoDayExact24h], bjEpochMs(2026, 12, 18, 18, 0), cfg)
    expect(exact24hAlert).toHaveLength(1)
    expect(exact24hAlert[0]).toMatchObject({ kind: 'offpeak-start', offPeakEndMinute: null })
  })

  it('returns null next wake time when idle without peak schedules or disabled (zero timer)', () => {
    const cfg = resolveAlertsConfig(undefined)
    const schedule = makeDeepSeekSchedule()
    expect(nextPeakAlertWakeMs([], bjEpochMs(2026, 12, 18, 8, 0), cfg)).toBeNull()
    expect(nextPeakAlertWakeMs([schedule], bjEpochMs(2026, 12, 18, 8, 0), resolveAlertsConfig({ enabled: false }))).toBeNull()

    const wake1 = nextPeakAlertWakeMs([schedule], bjEpochMs(2026, 12, 18, 8, 0), cfg)
    expect(wake1).toBe(bjEpochMs(2026, 12, 18, 8, 50))
    // Once 08:50 warning deduped, next wake jumps cleanly to 12:00 off-peak transition
    const produced = evaluatePeakAlerts([schedule], bjEpochMs(2026, 12, 18, 8, 50), cfg)
    const deduped = new Set(produced.map(a => a.dedupeKey))
    const wake2 = nextPeakAlertWakeMs([schedule], bjEpochMs(2026, 12, 18, 8, 50), cfg, deduped)
    expect(wake2).toBe(bjEpochMs(2026, 12, 18, 12, 0))
  })
})

describe('budget threshold crossing & cycle idempotency ledger', () => {
  it('emits alerts for global and provider daily/monthly warn & exceeded/blocked states while skipping excluded providers', () => {
    const snapshot: BudgetSnapshot = {
      currency: 'USD',
      warnRatio: 0.8,
      hardBlock: true,
      costReady: true,
      periods: [
        { period: 'daily', key: '2026-12-18', limit: 10, spent: 10.5, ratio: 1.05, level: 'exceeded' },
        { period: 'monthly', key: '2026-12', limit: 100, spent: 50, ratio: 0.5, level: 'ok' },
      ],
      overall: 'exceeded',
      blocked: true,
      providers: [
        {
          provider: 'openrouter',
          displayName: 'OpenRouter',
          warnRatio: 0.8,
          hardBlock: false,
          excludedFromCost: false,
          periods: [{ period: 'daily', key: '2026-12-18', limit: 3, spent: 2.46, ratio: 0.82, level: 'warn' }],
          overall: 'warn',
          blocked: false,
        },
        {
          provider: 'zai-coding-cn',
          displayName: 'Zhipu Plan',
          warnRatio: 0.8,
          hardBlock: false,
          excludedFromCost: true,
          periods: [{ period: 'daily', key: '2026-12-18', limit: 5, spent: 4.5, ratio: 0.9, level: 'warn' }],
          overall: 'warn',
          blocked: false,
        },
      ],
    }

    const alerts = evaluateBudgetAlerts(snapshot, resolveAlertsConfig(undefined))
    expect(alerts).toHaveLength(2)
    expect(alerts[0]).toMatchObject({
      kind: 'budget-crossed',
      scope: 'global',
      period: 'daily',
      level: 'exceeded',
      blocked: true,
      severity: 'error',
      dedupeKey: 'budget:daily:global:exceeded:2026-12-18:10',
      action: 'open-budget-settings',
    })
    expect(alerts[1]).toMatchObject({
      kind: 'budget-crossed',
      scope: 'provider',
      provider: 'openrouter',
      providerDisplayName: 'OpenRouter',
      period: 'daily',
      level: 'warn',
      blocked: false,
      severity: 'warning',
      pct: 82,
      dedupeKey: 'budget:daily:provider:openrouter:warn:2026-12-18:3',
    })

    // Raising the cap yields a new dedupeKey so crossing the raised cap alerts again
    const raisedAlerts = evaluateBudgetAlerts({
      ...snapshot,
      periods: [
        { period: 'daily', key: '2026-12-18', limit: 25, spent: 26, ratio: 1.04, level: 'exceeded' },
      ],
      providers: [],
    }, resolveAlertsConfig(undefined))
    expect(raisedAlerts).toHaveLength(1)
    expect(raisedAlerts[0]!.dedupeKey).toBe('budget:daily:global:exceeded:2026-12-18:25')
    expect(raisedAlerts[0]!.dedupeKey).not.toBe(alerts[0]!.dedupeKey)

    // Fail-open when pricing not ready
    expect(evaluateBudgetAlerts({ ...snapshot, costReady: false }, resolveAlertsConfig(undefined))).toEqual([])
  })

  it('persists dedupe keys & mute-today to storage and auto-cleans expired days while retaining active monthly keys', () => {
    const storage = new MemoryStorage()
    const day1Ms = new Date(2026, 11, 18, 14, 0, 0).getTime()
    const day2Ms = new Date(2026, 11, 19, 9, 0, 0).getTime()
    const nextMonthMs = new Date(2027, 0, 1, 9, 0, 0).getTime()
    const day1 = localDayAndMonthKeys(day1Ms)
    const day2 = localDayAndMonthKeys(day2Ms)

    const store1 = new AlertsLedgerStore(storage)
    store1.markDeduped('budget:daily:global:warn:2026-12-18', day1.day, day1Ms)
    store1.markDeduped('budget:monthly:global:warn:2026-12', day1.month, day1Ms)
    store1.muteToday('peak', day1Ms)

    // Simulated reload on the same day keeps both dedupe and mute state
    const storeReloaded = new AlertsLedgerStore(storage)
    expect(storeReloaded.hasDeduped('budget:daily:global:warn:2026-12-18', day1Ms)).toBe(true)
    expect(storeReloaded.hasDeduped('budget:monthly:global:warn:2026-12', day1Ms)).toBe(true)
    expect(storeReloaded.isMutedToday('peak', day1Ms)).toBe(true)

    // Next day: yesterday's daily key & muteToday auto-clean, monthly key survives
    expect(storeReloaded.hasDeduped('budget:daily:global:warn:2026-12-18', day2Ms)).toBe(false)
    expect(storeReloaded.isMutedToday('peak', day2Ms)).toBe(false)
    expect(storeReloaded.hasDeduped('budget:monthly:global:warn:2026-12', day2Ms)).toBe(true)
    expect(day2.day).not.toBe(day1.day)

    // Next month: December monthly key cleans automatically
    expect(storeReloaded.hasDeduped('budget:monthly:global:warn:2026-12', nextMonthMs)).toBe(false)
  })

  it('syncs and merges dedupe/mute state across sibling tabs sharing localStorage without clobbering', () => {
    const sharedStorage = new MemoryStorage()
    const day1Ms = new Date(2026, 11, 18, 14, 0, 0).getTime()
    const { day } = localDayAndMonthKeys(day1Ms)

    const tabA = new AlertsLedgerStore(sharedStorage)
    const tabB = new AlertsLedgerStore(sharedStorage)

    tabA.markDeduped('peak:upcoming:deepseek:2026-12-18:09:00:x2', day, day1Ms)
    tabA.muteToday('budget', day1Ms)

    // Tab B observes Tab A's writes immediately and merges rather than clobbering when writing its own key
    expect(tabB.hasDeduped('peak:upcoming:deepseek:2026-12-18:09:00:x2', day1Ms)).toBe(true)
    expect(tabB.isMutedToday('budget', day1Ms)).toBe(true)

    tabB.markDeduped('peak:offpeak:deepseek:2026-12-18:12:00', day, day1Ms)
    expect(tabA.hasDeduped('peak:offpeak:deepseek:2026-12-18:12:00', day1Ms)).toBe(true)
    expect(tabA.hasDeduped('peak:upcoming:deepseek:2026-12-18:09:00:x2', day1Ms)).toBe(true)
    expect(tabA.isMutedToday('budget', day1Ms)).toBe(true)
  })
})

describe('/token-usage/stats?fields=alerts route', () => {
  it('returns active/recent peak-scheduled models and ignores flat-rate or stale (>7d) usage', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-alerts-route-'))
    tempDirs.push(dir)

    const nowMs = Date.now()
    const nowDate = new Date(nowMs)
    const startOfTodayLocalMs = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime()
    // Keep `recentMs` strictly inside today's local calendar day so tests run at 00:00-01:59 stay green.
    const recentMs = Math.max(nowMs - 2 * 3_600_000, startOfTodayLocalMs + 1_000)
    const staleMs = nowMs - 14 * 86_400_000
    const { day: recentDay } = localDayAndMonthKeys(recentMs)
    const { day: staleDay } = localDayAndMonthKeys(staleMs)

    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      version: 1,
      updatedAt: Math.floor(recentMs / 1000),
      currency: 'RMB',
      usdExchangeRate: 7,
      models: [
        {
          modelId: 'deepseek-chat',
          inputCostPerMillion: 2,
          outputCostPerMillion: 8,
          dailySlots: [{
            windows: [{ startMinute: 540, endMinute: 720 }],
            daysOfWeek: [1, 2, 3, 4, 5],
            inputCostPerMillion: 4,
            outputCostPerMillion: 16,
          }],
        },
        {
          modelId: 'deepseek-stale',
          inputCostPerMillion: 2,
          outputCostPerMillion: 8,
          dailySlots: [{
            windows: [{ startMinute: 540, endMinute: 720 }],
            daysOfWeek: [1, 2, 3, 4, 5],
            inputCostPerMillion: 4,
            outputCostPerMillion: 16,
          }],
        },
        {
          modelId: 'claude-sonnet-4',
          inputCostPerMillion: 20,
          outputCostPerMillion: 100,
        },
      ],
    }))

    // Recent session used flat-rate claude-sonnet-4 + recent deepseek-chat in another session;
    // deepseek-stale was 14 days ago and must not appear.
    await writeFile(join(dir, `usage-${recentDay}.jsonl`), [
      JSON.stringify({
        requestId: 'r-flat',
        sessionId: 'sess-flat',
        time: recentMs,
        model: 'claude-sonnet-4',
        provider: 'anthropic',
        usage: { inputTokens: 1_000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
      JSON.stringify({
        requestId: 'r-ds',
        sessionId: 'sess-ds',
        time: recentMs,
        model: 'deepseek-chat',
        provider: 'deepseek-official',
        usage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
    ].join('\n') + '\n')

    await writeFile(join(dir, `usage-${staleDay}.jsonl`), JSON.stringify({
      requestId: 'r-stale',
      sessionId: 'sess-old',
      time: staleMs,
      model: 'deepseek-stale',
      provider: 'deepseek-official',
      usage: { inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
    }) + '\n')

    const route = createStatsRoute(() => dir, {
      currency: () => 'CNY',
      budgetConfig: () => ({ daily: { cny: 2 } }),
      providerNames: async () => ({ 'deepseek-official': 'DeepSeek API' }),
    })

    const { res, read } = fakeRes()
    await route.handler(fakeReq(STATS_PATH + encodeStatsQuery({ root: 'sess-flat', fields: 'alerts' })), res)
    const { status, body } = read()
    expect(status).toBe(200)
    expect(body).toMatchObject({
      scope: 'alerts',
      budget: {
        currency: 'CNY',
        costReady: true,
        overall: 'exceeded',
      },
    })
    const schedules = (body as { peakSchedules: ActivePeakSchedule[] }).peakSchedules
    expect(schedules.map(s => s.model)).toEqual(['deepseek-chat'])
  })

  it('produces empty peakSchedules when user only has flat-rate main models (ignoring aux bypass calls)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-alerts-flat-'))
    tempDirs.push(dir)
    const nowMs = Date.now()
    const nowSec = Math.floor(nowMs / 1000)
    const { day } = localDayAndMonthKeys(nowMs)

    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      version: 1,
      updatedAt: nowSec,
      currency: 'RMB',
      models: [
        { modelId: 'gpt-4o', inputCostPerMillion: 15, outputCostPerMillion: 60 },
        {
          modelId: 'deepseek-chat',
          inputCostPerMillion: 2,
          outputCostPerMillion: 8,
          dailySlots: [{
            windows: [{ startMinute: 540, endMinute: 720 }],
            daysOfWeek: [1, 2, 3, 4, 5],
            inputCostPerMillion: 4,
            outputCostPerMillion: 16,
          }],
        },
      ],
    }))
    await writeFile(join(dir, `usage-${day}.jsonl`), [
      JSON.stringify({
        requestId: 'r1',
        sessionId: 'sess-1',
        time: nowMs,
        model: 'gpt-4o',
        provider: 'openai',
        usage: { inputTokens: 500, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
      // Auxiliary bypass call (e.g. title generation) using deepseek-chat must not trigger peak alerts for flat-rate users
      JSON.stringify({
        requestId: 'aux:session-title:1:1',
        sessionId: 'sess-2',
        time: nowMs,
        kind: 'aux',
        auxKind: 'session-title',
        model: 'deepseek-chat',
        provider: 'deepseek-official',
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
    ].join('\n') + '\n')

    const route = createStatsRoute(() => dir)
    const { res, read } = fakeRes()
    await route.handler(fakeReq(STATS_PATH + encodeStatsQuery({ fields: 'alerts' })), res)
    const { status, body } = read()
    expect(status).toBe(200)
    expect((body as { peakSchedules: ActivePeakSchedule[] }).peakSchedules).toEqual([])
  })
})

describe('context cache-collapse anomaly alert', () => {
  const cfg = resolveAlertsConfig(undefined)
  const mkPoint = (time: number, inputTokens: number, cacheReadTokens: number, overrides: Record<string, unknown> = {}) => ({
    time,
    tokens: inputTokens + cacheReadTokens + 500,
    inputTokens,
    outputTokens: 500,
    cacheReadTokens,
    cacheWriteTokens: 0,
    models: ['claude-sonnet-4'],
    ...overrides,
  })

  it('fires on sudden cache-hit drop with stable run-start dedupe key and respects muteToday(context)', () => {
    const points = [
      mkPoint(1_000, 4_000, 16_000), // 80%
      mkPoint(2_000, 4_000, 16_000), // 80%
      mkPoint(3_000, 18_000, 2_000), // 10%
      mkPoint(4_000, 19_000, 1_000), // 5%
      mkPoint(5_000, 20_000, 0),     // 0%
    ]
    const alert1 = evaluateCacheCollapseAlert(points, { sessionId: 's-1', nowMs: bjEpochMs(2026, 12, 19, 10, 0), config: cfg })
    expect(alert1).toMatchObject({
      kind: 'cache-collapse',
      category: 'context',
      severity: 'warning',
      consecutiveTurns: 3,
      avgHitRatePct: 5,
      baselineHitRatePct: 80,
      model: 'claude-sonnet-4',
      action: 'open-context-health',
      dedupeKey: 'context:cache-collapse:s-1:3000',
    })

    // Adding a 4th consecutive bad turn keeps the exact same dedupe key
    const alert2 = evaluateCacheCollapseAlert(
      [...points, mkPoint(6_000, 20_000, 0)],
      { sessionId: 's-1', nowMs: bjEpochMs(2026, 12, 19, 10, 1), config: cfg },
    )
    expect(alert2?.consecutiveTurns).toBe(4)
    expect(alert2?.dedupeKey).toBe(alert1?.dedupeKey)

    const store = new AlertsLedgerStore(new MemoryStorage())
    // muteToday keys off the local calendar day, so use local timestamps to stay timezone-agnostic in CI.
    const localDay = new Date(2026, 11, 19, 10, 0).getTime()
    const nextLocalDay = new Date(2026, 11, 20, 0, 1).getTime()
    expect(store.isMutedToday('context', localDay)).toBe(false)
    store.muteToday('context', localDay)
    expect(store.isMutedToday('context', localDay)).toBe(true)
    expect(store.isMutedToday('context', nextLocalDay)).toBe(false)
  })

  it('ignores expected invalidations (model switch, compaction, image compression, tiny context, cold start)', () => {
    const now = bjEpochMs(2026, 12, 19, 10, 0)
    // Cold start (only 3 turns, no prior same-model baseline)
    expect(evaluateCacheCollapseAlert([
      mkPoint(1_000, 20_000, 0),
      mkPoint(2_000, 20_000, 0),
      mkPoint(3_000, 20_000, 0),
    ], { sessionId: 's-1', nowMs: now, config: cfg })).toBeUndefined()

    // Tiny context < 16k
    expect(evaluateCacheCollapseAlert([
      mkPoint(1_000, 1_000, 4_000),
      mkPoint(2_000, 5_000, 0),
      mkPoint(3_000, 5_000, 0),
      mkPoint(4_000, 5_000, 0),
    ], { sessionId: 's-1', nowMs: now, config: cfg })).toBeUndefined()

    // Model switch inside trailing window
    expect(evaluateCacheCollapseAlert([
      mkPoint(1_000, 4_000, 16_000),
      mkPoint(2_000, 20_000, 0, { models: ['gpt-4o'] }),
      mkPoint(3_000, 20_000, 0),
      mkPoint(4_000, 20_000, 0),
    ], { sessionId: 's-1', nowMs: now, config: cfg })).toBeUndefined()

    // Compaction marker inside trailing window
    expect(evaluateCacheCollapseAlert([
      mkPoint(1_000, 4_000, 16_000),
      mkPoint(2_000, 20_000, 0, { compactions: 1 }),
      mkPoint(3_000, 20_000, 0),
      mkPoint(4_000, 20_000, 0),
    ], { sessionId: 's-1', nowMs: now, config: cfg })).toBeUndefined()

    // First-time image compression marker inside trailing window
    expect(evaluateCacheCollapseAlert([
      mkPoint(1_000, 4_000, 16_000),
      mkPoint(2_000, 20_000, 0, {
        imageCompressions: [{
          attachmentId: 'img-1',
          source: 'user',
          preset: 'balanced',
          originalBytes: 1_000_000,
          compressedBytes: 200_000,
          savedBytes: 800_000,
        }],
      }),
      mkPoint(3_000, 20_000, 0),
      mkPoint(4_000, 20_000, 0),
    ], { sessionId: 's-1', nowMs: now, config: cfg })).toBeUndefined()

    // Config validation rejects bad contextAnomaly keys/types
    expect(() => validateAlertsConfig({ contextAnomaly: { enabled: false } })).not.toThrow()
    expect(() => validateAlertsConfig({ contextAnomaly: { bad: true } })).toThrow(/unknown alerts\.contextAnomaly key/)
    expect(() => validateAlertsConfig({ contextAnomaly: { enabled: 'yes' } })).toThrow(/boolean/)
  })

  it('returns contextAnomaly signal on fields=alerts?root=<sid> and omits it when root is absent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-alerts-anomaly-'))
    tempDirs.push(dir)

    const nowMs = Date.now()
    const nowDate = new Date(nowMs)
    const startOfTodayLocalMs = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime()
    const baseMs = Math.max(nowMs - 10 * 60_000, startOfTodayLocalMs + 1_000)
    const { day } = localDayAndMonthKeys(baseMs)

    await writeFile(join(dir, `usage-${day}.jsonl`), [
      { requestId: 'r1', sessionId: 'sess-anom', time: baseMs, model: 'claude-sonnet-4', inputTokens: 4_000, cacheReadTokens: 16_000, outputTokens: 200 },
      { requestId: 'r2', sessionId: 'sess-anom', time: baseMs + 1_000, model: 'claude-sonnet-4', inputTokens: 4_000, cacheReadTokens: 16_000, outputTokens: 200 },
      { requestId: 'r3', sessionId: 'sess-anom', time: baseMs + 2_000, model: 'claude-sonnet-4', inputTokens: 18_000, cacheReadTokens: 2_000, outputTokens: 200 },
      { requestId: 'r4', sessionId: 'sess-anom', time: baseMs + 3_000, model: 'claude-sonnet-4', inputTokens: 19_000, cacheReadTokens: 1_000, outputTokens: 200 },
      { requestId: 'r5', sessionId: 'sess-anom', time: baseMs + 4_000, model: 'claude-sonnet-4', inputTokens: 20_000, cacheReadTokens: 0, outputTokens: 200 },
    ].map(r => JSON.stringify({
      requestId: r.requestId,
      sessionId: r.sessionId,
      time: r.time,
      model: r.model,
      provider: 'anthropic',
      usage: { inputTokens: r.inputTokens, outputTokens: r.outputTokens, cacheReadTokens: r.cacheReadTokens, cacheWriteTokens: 0 },
    })).join('\n') + '\n')

    const route = createStatsRoute(() => dir)

    const withRoot = fakeRes()
    await route.handler(fakeReq(STATS_PATH + encodeStatsQuery({ root: 'sess-anom', fields: 'alerts' })), withRoot.res)
    const rootOut = withRoot.read()
    expect(rootOut.status).toBe(200)
    expect((rootOut.body as { contextAnomaly?: Record<string, unknown> }).contextAnomaly).toMatchObject({
      sessionId: 'sess-anom',
      consecutiveTurns: 3,
      avgHitRatePct: 5,
      baselineHitRatePct: 80,
      model: 'claude-sonnet-4',
    })

    const noRoot = fakeRes()
    await route.handler(fakeReq(STATS_PATH + encodeStatsQuery({ fields: 'alerts' })), noRoot.res)
    const noRootOut = noRoot.read()
    expect(noRootOut.status).toBe(200)
    expect((noRootOut.body as { contextAnomaly?: unknown }).contextAnomaly).toBeUndefined()
  })

  it('supports listMutedToday/unmuteToday/clearMutedToday and aligns peak mute day key to UTC+8', () => {
    const shared = new MemoryStorage()
    const store = new AlertsLedgerStore(shared)
    const bjLate = bjEpochMs(2026, 12, 18, 23, 55) // 2026-12-18 in UTC+8
    const bjNext = bjEpochMs(2026, 12, 19, 0, 5)   // 2026-12-19 in UTC+8

    expect(muteDayKeyFor('peak', bjLate, 8)).toBe('2026-12-18')
    expect(muteDayKeyFor('peak', bjNext, 8)).toBe('2026-12-19')

    store.muteToday('peak', bjLate, 8)
    store.muteToday('budget', bjLate, 8)
    expect(store.isMutedToday('peak', bjLate, 8)).toBe(true)
    expect(store.listMutedToday(bjLate, 8)).toEqual(['peak', 'budget'])

    // unmuteToday persists immediately and sibling store observes it
    const sibling = new AlertsLedgerStore(shared)
    sibling.unmuteToday('peak', bjLate, 8)
    expect(store.listMutedToday(bjLate, 8)).toEqual(['budget'])

    // clearMutedToday clears all remaining categories
    store.muteToday('context', bjLate, 8)
    expect(store.listMutedToday(bjLate, 8)).toEqual(['budget', 'context'])
    store.clearMutedToday(bjLate, 8)
    expect(store.listMutedToday(bjLate, 8)).toEqual([])
    expect(sibling.listMutedToday(bjLate, 8)).toEqual([])

    // Crossing UTC+8 midnight clears peak mute automatically
    store.muteToday('peak', bjLate, 8)
    expect(store.isMutedToday('peak', bjNext, 8)).toBe(false)
    expect(store.listMutedToday(bjNext, 8)).toEqual([])
  })
})
