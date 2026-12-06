import { describe, expect, it } from 'vitest'
import {
  computeActivityInsights,
  computeGlobalStreak,
  resolvePeakScheduleHours,
} from '../src/activity-insights.ts'
import { coerceCloudPricing, pricingContextOf, type PricingContext } from '../src/pricing.ts'
import type { SessionMetaEntry } from '../src/stats.ts'
import type { UsageRecord } from '../src/usage-record.ts'
import { peakWindowsOnLocalDay, SLOT_TZ_OFFSET_HOURS, type UsageDayRow } from '../src/wire.ts'

function dayRow(day: string, requests: number, failures = 0): UsageDayRow {
  return {
    day,
    totals: {
      requests,
      inputTokens: requests * 100,
      outputTokens: requests * 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      failures,
    },
  }
}

function makeRecord(overrides: Partial<UsageRecord> & { time: number }): UsageRecord {
  return {
    requestId: `req-${overrides.time}-${Math.random().toString(36).slice(2, 6)}`,
    sessionId: 'sess-main',
    model: 'deepseek-chat',
    usage: { inputTokens: 100, outputTokens: 50 },
    ...overrides,
  }
}

function makePeakPricing(extra: Record<string, unknown> = {}): PricingContext {
  const feed = coerceCloudPricing({
    version: 1,
    updatedAt: 1,
    currency: 'RMB',
    calendars: {
      cn: { offDays: ['2026-01-14'] },
    },
    models: [
      {
        modelId: 'deepseek-v4-flash',
        aliasPatterns: ['^v4-peak$'],
        inputCostPerMillion: 1,
        outputCostPerMillion: 2,
        dailySlots: [
          {
            label: 'weekday-peak',
            windows: [
              { startMinute: 540, endMinute: 720 },
              { startMinute: 840, endMinute: 1080 },
            ],
            daysOfWeek: [1, 2, 3, 4, 5],
            calendar: 'cn',
            inputCostPerMillion: 2,
            outputCostPerMillion: 4,
          },
        ],
      },
      {
        modelId: 'deepseek-chat',
        aliasPatterns: ['^chat-alias$'],
        inputCostPerMillion: 1,
        outputCostPerMillion: 2,
      },
    ],
    ...extra,
  })
  return pricingContextOf(feed)
}

function expectedHoursForLocalWorkday(pricing: PricingContext, modelId: string, workdayKey: string): number[] {
  const rules = pricing.ratesForModel(modelId)
  if (rules === undefined) return []
  const windows = peakWindowsOnLocalDay(rules.dailySlots, workdayKey, SLOT_TZ_OFFSET_HOURS)
  const out: number[] = []
  for (let h = 0; h < 24; h += 1) {
    const mid = h * 60 + 30
    if (windows.some(win => win.startMinute <= mid && mid < win.endMinute)) {
      out.push(h)
    }
  }
  return out
}

describe('computeGlobalStreak', () => {
  it('returns zeros when there are no active days', () => {
    const nowMs = new Date(2026, 0, 15, 12, 0).getTime()
    expect(computeGlobalStreak([], nowMs)).toEqual({
      current: 0,
      longest: 0,
      totalActiveDays: 0,
    })
    expect(computeGlobalStreak([dayRow('2026-01-15', 0, 4)], nowMs)).toEqual({
      current: 0,
      longest: 0,
      totalActiveDays: 0,
    })
  })

  it('counts current streak ending today or continuing from yesterday, and resets on gap', () => {
    const nowMs = new Date(2026, 0, 15, 18, 0).getTime()

    // Active today (01-15) and previous 2 days (01-13, 01-14)
    expect(
      computeGlobalStreak(
        [
          dayRow('2026-01-10', 2),
          dayRow('2026-01-13', 1),
          dayRow('2026-01-14', 3),
          dayRow('2026-01-15', 1),
        ],
        nowMs,
      ),
    ).toEqual({
      current: 3,
      longest: 3,
      totalActiveDays: 4,
    })

    // Today idle, yesterday (01-14) + 01-13 active -> continues from yesterday
    expect(
      computeGlobalStreak(
        [
          dayRow('2026-01-05', 1),
          dayRow('2026-01-06', 1),
          dayRow('2026-01-07', 1),
          dayRow('2026-01-08', 1),
          dayRow('2026-01-13', 2),
          dayRow('2026-01-14', 1),
          dayRow('2026-01-15', 0, 5), // failure-only day does not count as active
        ],
        nowMs,
      ),
    ).toEqual({
      current: 2,
      longest: 4,
      totalActiveDays: 6,
    })

    // Both today and yesterday idle -> current resets to 0
    expect(
      computeGlobalStreak(
        [
          dayRow('2026-01-11', 2),
          dayRow('2026-01-12', 2),
          dayRow('2026-01-13', 2),
        ],
        nowMs,
      ),
    ).toEqual({
      current: 0,
      longest: 3,
      totalActiveDays: 3,
    })
  })

  it('handles month, year, and leap-year boundaries using UTC calendar day arithmetic', () => {
    const crossYearNow = new Date(2026, 0, 2, 10, 0).getTime()
    expect(
      computeGlobalStreak(
        [
          dayRow('2025-12-30', 1),
          dayRow('2025-12-31', 1),
          dayRow('2026-01-01', 1),
          dayRow('2026-01-02', 1),
          // duplicate & invalid entries are deduplicated / ignored safely
          dayRow('2026-01-02', 2),
          dayRow('2026-02-30', 5),
        ],
        crossYearNow,
      ),
    ).toEqual({
      current: 4,
      longest: 4,
      totalActiveDays: 4,
    })

    const leapNow = new Date(2024, 2, 1, 9, 0).getTime()
    expect(
      computeGlobalStreak(
        [
          dayRow('2024-02-28', 1),
          dayRow('2024-02-29', 1),
          dayRow('2024-03-01', 1),
        ],
        leapNow,
      ),
    ).toEqual({
      current: 3,
      longest: 3,
      totalActiveDays: 3,
    })
  })
})

describe('resolvePeakScheduleHours', () => {
  it('returns empty when pricing is unavailable or models are flat-rate', () => {
    const unavailable = pricingContextOf(null)
    const nowMs = new Date(2026, 0, 15, 12, 0).getTime()
    expect(resolvePeakScheduleHours(unavailable, nowMs)).toEqual([])

    const flat = pricingContextOf(
      coerceCloudPricing({
        version: 1,
        updatedAt: 1,
        currency: 'RMB',
        models: [{ modelId: 'flat', inputCostPerMillion: 1, outputCostPerMillion: 2 }],
      }),
    )
    expect(resolvePeakScheduleHours(flat, nowMs)).toEqual([])
  })

  it('derives sorted workday peak hours from candidate models or falls back to pricing table, even on weekends/holidays', () => {
    const pricing = makePeakPricing()

    // Weekend (Saturday 2026-01-17): skips weekend and picks nearby regular workday (2026-01-16 Fri)
    const saturdayMs = new Date(2026, 0, 17, 15, 0).getTime()
    const hoursFromPeakCandidate = resolvePeakScheduleHours(pricing, saturdayMs, ['v4-peak'])
    const expectedFri = expectedHoursForLocalWorkday(pricing, 'deepseek-v4-flash', '2026-01-16')
    expect(hoursFromPeakCandidate).toEqual(expectedFri)
    expect(hoursFromPeakCandidate.length).toBeGreaterThan(0)

    // Holiday offDay (2026-01-14 Wed): skips offDay and falls back to adjacent regular workday
    const holidayMs = new Date(2026, 0, 14, 12, 0).getTime()
    const hoursOnHoliday = resolvePeakScheduleHours(pricing, holidayMs, ['deepseek-v4-flash'])
    expect(hoursOnHoliday).toEqual(expectedHoursForLocalWorkday(pricing, 'deepseek-v4-flash', '2026-01-13'))

    // Candidate list has only flat model -> stays empty (never falls back to unrelated models)
    const thuMs = new Date(2026, 0, 15, 12, 0).getTime()
    expect(resolvePeakScheduleHours(pricing, thuMs, ['deepseek-chat'])).toEqual([])
    expect(resolvePeakScheduleHours(pricing, thuMs, [])).toEqual([])

    // Single-day filter on a weekend or holiday off-day returns empty even for peak models
    expect(resolvePeakScheduleHours(pricing, saturdayMs, ['deepseek-v4-flash'], '2026-01-17')).toEqual([])
    expect(resolvePeakScheduleHours(pricing, holidayMs, ['deepseek-v4-flash'], '2026-01-14')).toEqual([])
    expect(resolvePeakScheduleHours(pricing, thuMs, ['deepseek-v4-flash'], '2026-01-15')).toEqual(
      expectedHoursForLocalWorkday(pricing, 'deepseek-v4-flash', '2026-01-15'),
    )
  })

  it('prefers candidate model schedule over other peak models in pricing table', () => {
    const feed = coerceCloudPricing({
      version: 1,
      updatedAt: 1,
      currency: 'RMB',
      models: [
        {
          modelId: 'model-a',
          inputCostPerMillion: 1,
          outputCostPerMillion: 2,
          dailySlots: [
            {
              windows: [{ startMinute: 600, endMinute: 720 }], // 10:00-12:00 UTC+8
              inputCostPerMillion: 2,
              outputCostPerMillion: 4,
            },
          ],
        },
        {
          modelId: 'model-b',
          inputCostPerMillion: 1,
          outputCostPerMillion: 2,
          dailySlots: [
            {
              windows: [{ startMinute: 1200, endMinute: 1320 }], // 20:00-22:00 UTC+8
              inputCostPerMillion: 2,
              outputCostPerMillion: 4,
            },
          ],
        },
      ],
    })
    const pricing = pricingContextOf(feed)
    const nowMs = new Date(2026, 0, 15, 12, 0).getTime()
    expect(resolvePeakScheduleHours(pricing, nowMs, ['model-b'])).toEqual(
      expectedHoursForLocalWorkday(pricing, 'model-b', '2026-01-15'),
    )
  })
})

describe('computeActivityInsights', () => {
  it('handles empty records with 24 zeroed hour buckets and omitted optional sections', () => {
    const pricing = pricingContextOf(null)
    const nowMs = new Date(2026, 0, 15, 12, 0).getTime()
    const result = computeActivityInsights({
      records: [],
      wholeByDay: [],
      meta: new Map(),
      pricing,
      nowMs,
    })

    expect(result.totalRequests).toBe(0)
    expect(result.activeDays).toBe(0)
    expect(result.streak).toEqual({ current: 0, longest: 0, totalActiveDays: 0 })
    expect(result.hours).toHaveLength(24)
    expect(result.hours[0]).toEqual({ hour: 0, requests: 0, tokens: 0, peakRequests: 0 })
    expect(result.hours[23]).toEqual({ hour: 23, requests: 0, tokens: 0, peakRequests: 0 })
    expect(result.peakWindow).toBeUndefined()
    expect(result.peakScheduleHours).toEqual([])
    expect(result.peakSplit).toBeUndefined()
    expect(result.dayKind).toEqual({ weekdayRequests: 0, weekendRequests: 0 })
    expect(result.delegation).toEqual({ mainRequests: 0, subagentRequests: 0 })
    expect(result.topModel).toBeUndefined()
  })

  it('aggregates 24h buckets, trims peakWindow edges, breaks ties by tokens then earlier hour, and excludes aux/web/failure', () => {
    const pricing = pricingContextOf(null)
    const d = (hour: number, minute = 15) => new Date(2026, 0, 15, hour, minute).getTime()
    const records: UsageRecord[] = [
      // Excluded kinds
      makeRecord({ time: d(9), kind: 'aux', auxKind: 'session-title', usage: { inputTokens: 9999, outputTokens: 9999 } }),
      makeRecord({ time: d(9), kind: 'web', usage: { inputTokens: 9999, outputTokens: 9999 } }),
      makeRecord({ time: d(9), kind: 'failure', failureCode: 'RATE_LIMIT' }),
      makeRecord({ time: d(9), kind: undefined, failureCode: 'TRANSPORT' }),
      // Window [1, 4): 2 requests, 500 tokens
      makeRecord({ time: d(1), usage: { inputTokens: 200, outputTokens: 50 } }),
      makeRecord({ time: d(3), usage: { inputTokens: 200, outputTokens: 50 } }),
      // Window [14, 17): 2 requests, 900 tokens (higher tokens wins tie on requests=2!)
      makeRecord({ time: d(15), kind: 'compaction', usage: { inputTokens: 400, outputTokens: 100, cacheReadTokens: 300, cacheWriteTokens: 100 } }),
      makeRecord({ time: d(15, 45), usage: undefined }),
    ]

    const result = computeActivityInsights({
      records,
      wholeByDay: [dayRow('2026-01-15', 4)],
      meta: new Map(),
      pricing,
      nowMs: d(18),
    })

    expect(result.totalRequests).toBe(4)
    expect(result.activeDays).toBe(1)
    expect(result.hours[9]).toEqual({ hour: 9, requests: 0, tokens: 0, peakRequests: 0 })
    expect(result.hours[1]).toEqual({ hour: 1, requests: 1, tokens: 250, peakRequests: 0 })
    expect(result.hours[3]).toEqual({ hour: 3, requests: 1, tokens: 250, peakRequests: 0 })
    expect(result.hours[15]).toEqual({ hour: 15, requests: 2, tokens: 900, peakRequests: 0 })
    // [13,14,15] / [14,15,16] / [15,16,17] all have 2 requests and 900 tokens;
    // earliest winning 3h window is [13, 16), trimmed of leading/trailing zeros -> [15, 16).
    expect(result.peakWindow).toEqual({
      startHour: 15,
      endHour: 16,
      requests: 2,
    })
    expect(result.peakSplit).toBeUndefined()
  })

  it('trims leading/trailing empty hours while preserving middle zero hours in peakWindow', () => {
    const pricing = pricingContextOf(null)
    const d = (hour: number) => new Date(2026, 0, 15, hour, 10).getTime()
    const records: UsageRecord[] = [
      makeRecord({ time: d(10), usage: { inputTokens: 100, outputTokens: 10 } }),
      makeRecord({ time: d(10), usage: { inputTokens: 100, outputTokens: 10 } }),
      // hour 11 intentionally empty
      makeRecord({ time: d(12), usage: { inputTokens: 100, outputTokens: 10 } }),
      // Also test equal requests + equal tokens earlier-hour tie-break vs [18, 21)
      makeRecord({ time: d(20), usage: { inputTokens: 100, outputTokens: 10 } }),
      makeRecord({ time: d(20), usage: { inputTokens: 100, outputTokens: 10 } }),
      makeRecord({ time: d(20), usage: { inputTokens: 100, outputTokens: 10 } }),
    ]
    const result = computeActivityInsights({
      records,
      wholeByDay: [dayRow('2026-01-15', 6)],
      meta: new Map(),
      pricing,
      nowMs: d(22),
    })
    // Both [10..12] (10, -, 12) and [18..20] (-, -, 20) have 3 requests and 330 tokens -> earlier window wins!
    expect(result.peakWindow).toEqual({
      startHour: 10,
      endHour: 13,
      requests: 3,
    })
  })

  it('computes peakSplit, weekday/weekend split, delegation split, topModel, and honors filters without altering global streak', () => {
    const pricing = makePeakPricing()
    // Peak slot is UTC+8 09:00-12:00 and 14:00-18:00 Mon-Fri (excluding offDay 2026-01-14)
    const thuPeakMs = Date.UTC(2026, 0, 15, 2, 30) // UTC+8 Thu 10:30 (peak)
    const thuOffPeakMs = Date.UTC(2026, 0, 15, 13, 30) // UTC+8 Thu 21:30 (off-peak)
    const offDayMs = Date.UTC(2026, 0, 14, 2, 30) // UTC+8 Wed 10:30 (holiday offDay -> off-peak)
    const satWeekendMs = Date.UTC(2026, 0, 17, 2, 30) // UTC+8 Sat 10:30 (weekend -> off-peak)

    const meta = new Map<string, SessionMetaEntry>([
      ['root-a', { cwd: '/repo/a' }],
      ['sub-a', { cwd: '/repo/a', origin: 'subagent', parentSession: 'root-a' }],
      ['fork-a', { cwd: '/repo/a', parentSession: 'root-a' }], // ordinary fork without origin:'subagent' -> main
      ['root-b', { cwd: '/repo/b' }],
    ])

    const records: UsageRecord[] = [
      // In project A, alias v4-peak -> deepseek-v4-flash (peak)
      makeRecord({ sessionId: 'root-a', time: thuPeakMs, model: 'v4-peak' }),
      // Subagent on off-peak Thursday
      makeRecord({ sessionId: 'sub-a', time: thuOffPeakMs, model: 'deepseek-v4-flash' }),
      // Fork (main) on holiday offDay
      makeRecord({ sessionId: 'fork-a', time: offDayMs, model: 'ns/deepseek-v4-flash' }),
      // Flat model on weekend
      makeRecord({ sessionId: 'root-a', time: satWeekendMs, model: 'chat-alias' }),
      // Empty effective model (still counts towards totalRequests, ignored in topModel)
      makeRecord({ sessionId: 'root-a', time: thuPeakMs + 1000, model: '' }),
      // Different project B
      makeRecord({ sessionId: 'root-b', time: thuPeakMs + 2000, model: 'deepseek-chat' }),
    ]

    const wholeByDay = [
      dayRow('2026-01-14', 1),
      dayRow('2026-01-15', 3),
      dayRow('2026-01-16', 1),
      dayRow('2026-01-17', 1),
    ]

    // Filter to project A only (2026-01-14..2026-01-17)
    const projectFiltered = computeActivityInsights({
      records,
      wholeByDay,
      meta,
      pricing,
      nowMs: satWeekendMs,
      from: '2026-01-14',
      to: '2026-01-17',
      projectSessionIds: ['root-a', 'sub-a', 'fork-a'],
    })

    expect(projectFiltered.totalRequests).toBe(5)
    expect(projectFiltered.activeDays).toBe(3) // 01-14, 01-15, 01-17 in project A
    // Streak stays global (includes 01-16 from unfiltered wholeByDay)
    expect(projectFiltered.streak).toEqual({
      current: 4,
      longest: 4,
      totalActiveDays: 4,
    })
    expect(projectFiltered.peakSplit).toEqual({
      peakRequests: 1, // only thuPeakMs hit peak
      offPeakRequests: 2, // thuOffPeakMs + offDayMs (chat-alias is flat so excluded from peakSplit)
    })
    const peakHourLocal = new Date(thuPeakMs).getHours()
    expect(projectFiltered.hours[peakHourLocal]!.peakRequests).toBe(1)

    const expectedWeekendCount = [thuPeakMs, thuOffPeakMs, offDayMs, satWeekendMs, thuPeakMs + 1000]
      .filter(t => {
        const day = new Date(t).getDay()
        return day === 0 || day === 6
      }).length
    expect(projectFiltered.dayKind).toEqual({
      weekdayRequests: 5 - expectedWeekendCount,
      weekendRequests: expectedWeekendCount,
    })
    expect(projectFiltered.delegation).toEqual({
      mainRequests: 4, // root-a (3) + fork-a (1)
      subagentRequests: 1, // sub-a (1)
    })
    expect(projectFiltered.topModel).toEqual({
      model: 'deepseek-v4-flash',
      requests: 3,
      share: 3 / 5,
    })

    // Model filter with flat alias ('chat-alias' matches 'deepseek-chat') -> peakSplit omitted
    const modelFiltered = computeActivityInsights({
      records,
      wholeByDay,
      meta,
      pricing,
      nowMs: satWeekendMs,
      model: 'deepseek-chat',
    })
    expect(modelFiltered.totalRequests).toBe(2)
    expect(modelFiltered.peakSplit).toBeUndefined()
    expect(modelFiltered.topModel).toEqual({
      model: 'deepseek-chat',
      requests: 2,
      share: 1,
    })
    // Global streak remains unaffected by model filter
    expect(modelFiltered.streak).toEqual({
      current: 4,
      longest: 4,
      totalActiveDays: 4,
    })
  })
})
