import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { evaluatePeakAlerts, nextPeakAlertWakeMs, resolveAlertsConfig } from '../src/alerts.ts'
import { computeActivityInsights } from '../src/activity-insights.ts'
import { validateConfig } from '../src/index.ts'
import {
  applyPeakRuleToModelRates,
  expandPeakWindows,
  normalizePeakRulesConfig,
  peakRulesEqual,
  peakRulesExactEqual,
  resolvePeakRuleFor,
  validatePeakRulesConfig,
} from '../src/peak-rules.ts'
import { pricingContextOf, readPricingContext, resolveRate, type CloudPricingData } from '../src/pricing.ts'
import { createStatsRoute, STATS_PATH } from '../src/stats-route.ts'
import {
  activePeakScheduleOf,
  matchingDailySlot,
  peakScheduleStatus,
  peakWindowsInEpochSpan,
  type AlertsStatsPayload,
  type PeakRuleOverride,
  type SessionChipStatsPayload,
  type WholeStatsPayload,
} from '../src/wire.ts'
import type { UsageRecord } from '../src/usage-record.ts'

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

const SAMPLE_FEED: CloudPricingData = {
  version: 151,
  updatedAt: 1_766_300_000,
  currency: 'RMB',
  usdExchangeRate: 7,
  calendars: {
    'cn-holidays': {
      label: 'CN Holidays',
      offDays: ['2026-10-01', '2027-01-01'],
      workDays: ['2026-09-27'],
    },
  },
  models: [
    {
      modelId: 'deepseek-chat',
      inputCostPerMillion: 2,
      outputCostPerMillion: 8,
      cacheReadCostPerMillion: 0.5,
      dailySlots: [
        {
          label: 'Peak',
          windows: [{ startMinute: 540, endMinute: 1080 }], // 09:00-18:00 UTC+8
          daysOfWeek: [1, 2, 3, 4, 5],
          calendar: 'cn-holidays',
          inputCostPerMillion: 4,
          outputCostPerMillion: 16,
          cacheReadCostPerMillion: 1,
        },
      ],
    },
    {
      modelId: 'claude-sonnet-4-6',
      inputCostPerMillion: 20,
      outputCostPerMillion: 100,
    },
  ],
}

describe('peak-rules validation and normalization', () => {
  it('validates valid rules and rejects invalid scopes, dates, offsets, windows, and multipliers', () => {
    expect(() => validatePeakRulesConfig(undefined)).not.toThrow()
    expect(() => validatePeakRulesConfig([])).not.toThrow()
    expect(() => validateConfig({
      peakRules: [
        {
          id: 'r1',
          provider: 'openrouter',
          model: 'deepseek-chat',
          tzOffsetHours: 0,
          windows: [{ startMinute: 540, endMinute: 1020 }],
          daysOfWeek: [1, 2, 3, 4, 5],
          inheritOfficialCalendar: true,
          offDays: ['2026-12-25'],
        },
      ],
    })).not.toThrow()

    // Duplicate scope rejected (case-insensitive model)
    expect(() => validatePeakRulesConfig([
      { id: 'a', provider: 'p1', model: 'DeepSeek-Chat' },
      { id: 'b', provider: 'p1', model: 'deepseek-chat' },
    ])).toThrow(/duplicate scope/i)

    // Duplicate id rejected
    expect(() => validatePeakRulesConfig([
      { id: 'dup', provider: 'p1' },
      { id: 'dup', provider: 'p2' },
    ])).toThrow(/duplicate rule id/i)

    // Invalid timezone offset (not 15-min step or out of bounds)
    expect(() => validatePeakRulesConfig([{ id: 'tz1', tzOffsetHours: 15 }])).toThrow(/tzOffsetHours/)
    expect(() => validatePeakRulesConfig([{ id: 'tz2', tzOffsetHours: 5.1 }])).toThrow(/tzOffsetHours/)
    expect(() => validatePeakRulesConfig([{ id: 'tz3', tzOffsetHours: 5.5 }])).not.toThrow()

    // Zero-length or invalid window
    expect(() => validatePeakRulesConfig([{ id: 'w1', windows: [{ startMinute: 600, endMinute: 600 }] }])).toThrow(/windows/)
    expect(() => validatePeakRulesConfig([{ id: 'w2', windows: [{ startMinute: 1320, endMinute: 120 }] }])).not.toThrow()

    // Invalid calendar date or overlapping offDays/workDays
    expect(() => validatePeakRulesConfig([{ id: 'd1', offDays: ['2026-02-30'] }])).toThrow(/offDays/)
    expect(() => validatePeakRulesConfig([{ id: 'd2', offDays: ['2026-12-25'], workDays: ['2026-12-25'] }])).toThrow(/both offDays and workDays/)

    // Invalid multiplier & unknown key
    expect(() => validatePeakRulesConfig([{ id: 'm1', peakMultiplier: 0 }])).toThrow(/peakMultiplier/)
    expect(() => validatePeakRulesConfig([{ id: 'u1', bogus: 1 } as unknown as PeakRuleOverride])).toThrow(/unknown key/)
  })

  it('expands cross-midnight windows and merges overlapping spans', () => {
    expect(expandPeakWindows([{ startMinute: 1320, endMinute: 120 }])).toEqual([
      { startMinute: 0, endMinute: 120, inheritedFromPreviousDay: true },
      { startMinute: 1320, endMinute: 1440 },
    ])
    expect(expandPeakWindows([
      { startMinute: 540, endMinute: 720 },
      { startMinute: 660, endMinute: 900 },
    ])).toEqual([{ startMinute: 540, endMinute: 900 }])
  })

  it('evaluates weekday/holiday filters against the originating day for cross-midnight tails', () => {
    const slot = {
      windows: expandPeakWindows([{ startMinute: 1320, endMinute: 120 }]),
      rates: { input: 2, output: 4 },
      daysOfWeek: [1, 2, 3, 4, 5],
      tzOffsetHours: 8,
    }
    // Friday 2026-12-25 23:00 UTC+8 -> peak
    const friNight = Date.UTC(2026, 11, 25, 15, 0, 0) / 1000
    // Saturday 2026-12-26 01:00 UTC+8 (tail of Friday) -> still peak
    const satEarly = Date.UTC(2026, 11, 25, 17, 0, 0) / 1000
    // Monday 2026-12-28 01:00 UTC+8 (tail of Sunday) -> off-peak
    const monEarly = Date.UTC(2026, 11, 27, 17, 0, 0) / 1000
    expect(matchingDailySlot([slot], friNight, 8)).toBe(0)
    expect(matchingDailySlot([slot], satEarly, 8)).toBe(0)
    expect(matchingDailySlot([slot], monEarly, 8)).toBe(-1)
  })

  it('normalizes and compares rules deterministically', () => {
    const a: PeakRuleOverride[] = [{
      id: ' r1 ',
      provider: ' p1 ',
      daysOfWeek: [5, 1, 3, 1],
      inheritOfficialCalendar: true,
      offDays: ['2026-12-31', '2026-12-25'],
      disabled: false,
    }]
    const normalized = normalizePeakRulesConfig(a)
    expect(normalized).toEqual([{
      id: 'r1',
      provider: 'p1',
      daysOfWeek: [1, 3, 5],
      offDays: ['2026-12-25', '2026-12-31'],
    }])
    expect(peakRulesEqual(a, normalized)).toBe(true)
    expect(peakRulesExactEqual(undefined, [])).toBe(false)
    expect(peakRulesExactEqual(normalized, normalized)).toBe(true)
  })
})

describe('scope precedence, rate overlay, and multi-timezone evaluation', () => {
  it('resolves rules by provider+model > provider > model > global', () => {
    const rules: PeakRuleOverride[] = [
      { id: 'global', tzOffsetHours: 0 },
      { id: 'model-only', model: 'deepseek-chat', tzOffsetHours: 1 },
      { id: 'provider-only', provider: 'proxy-a', tzOffsetHours: 2 },
      { id: 'exact', provider: 'proxy-a', model: 'deepseek-chat', tzOffsetHours: 3 },
      { id: 'disabled-exact', provider: 'proxy-b', model: 'deepseek-chat', tzOffsetHours: 9, disabled: true },
    ]
    expect(resolvePeakRuleFor(rules, 'proxy-a', 'deepseek-chat')?.id).toBe('exact')
    expect(resolvePeakRuleFor(rules, 'proxy-a', 'claude-sonnet-4-6')?.id).toBe('provider-only')
    expect(resolvePeakRuleFor(rules, 'proxy-b', 'deepseek-chat')?.id).toBe('model-only')
    expect(resolvePeakRuleFor(rules, 'proxy-b', 'claude-sonnet-4-6')?.id).toBe('global')
  })

  it('applies UTC offset, windows, calendar inheritance, and optional peakMultiplier for flat models', () => {
    const baseCtx = pricingContextOf(SAMPLE_FEED)
    const dsBase = baseCtx.ratesForModel('deepseek-chat')!
    const flatBase = baseCtx.ratesForModel('claude-sonnet-4-6')!

    // Override deepseek-chat to UTC+0 09:00-17:00, inheriting official CN holiday + adding 2026-12-25 off-day
    // and overriding official workDay 2026-09-27 to off-day
    const dsOverridden = applyPeakRuleToModelRates(dsBase, {
      id: 'ds-utc0',
      tzOffsetHours: 0,
      windows: [{ startMinute: 540, endMinute: 1020 }],
      daysOfWeek: [1, 2, 3, 4, 5],
      inheritOfficialCalendar: true,
      offDays: ['2026-12-25', '2026-09-27'],
    })

    // 2026-12-22 10:00 UTC (= 18:00 UTC+8): off-peak in official UTC+8, but PEAK in UTC+0 09:00-17:00!
    const tUtc10 = Date.UTC(2026, 11, 22, 10, 0, 0)
    expect(resolveRate(dsBase, tUtc10, 1000).key.slot).toBe(-1)
    const resolvedUtc0 = resolveRate(dsOverridden, tUtc10, 1000)
    expect(resolvedUtc0.key.slot).toBe(0)
    expect(resolvedUtc0.prices.inputPerMillion).toBe(4) // preserved official peak price

    // 2026-12-25 10:00 UTC: custom off-day -> off-peak
    const tXmas = Date.UTC(2026, 11, 25, 10, 0, 0)
    expect(resolveRate(dsOverridden, tXmas, 1000).key.slot).toBe(-1)

    // 2027-01-01 10:00 UTC: inherited official CN holiday -> off-peak
    const tNewYear = Date.UTC(2027, 0, 1, 10, 0, 0)
    expect(resolveRate(dsOverridden, tNewYear, 1000).key.slot).toBe(-1)

    // 2026-09-27 10:00 UTC: Sunday, official workDay overridden by user offDays -> off-peak
    const tOverriddenWorkday = Date.UTC(2026, 8, 27, 10, 0, 0)
    expect(resolveRate(dsOverridden, tOverriddenWorkday, 1000).key.slot).toBe(-1)

    // Flat model without peakMultiplier stays flat; with peakMultiplier synthesizes peak slots
    const flatNoMult = applyPeakRuleToModelRates(flatBase, {
      id: 'flat-1',
      windows: [{ startMinute: 540, endMinute: 1080 }],
    })
    expect(flatNoMult.dailySlots).toEqual([])

    const flatWithMult = applyPeakRuleToModelRates(flatBase, {
      id: 'flat-2',
      tzOffsetHours: 0,
      windows: [{ startMinute: 540, endMinute: 1020 }],
      peakMultiplier: 1.5,
    })
    const flatPeak = resolveRate(flatWithMult, tUtc10, 1000)
    expect(flatPeak.key.slot).toBe(0)
    expect(flatPeak.prices.inputPerMillion).toBe(30)
    expect(flatPeak.prices.outputPerMillion).toBe(150)
  })

  it('merges mixed-timezone slots cleanly in matchingDailySlot, peakWindowsInEpochSpan, and alerts', () => {
    const ctx = pricingContextOf(SAMPLE_FEED, 'invalid-feed', undefined, [
      {
        id: 'proxy-utc0',
        provider: 'proxy-eu',
        model: 'deepseek-chat',
        tzOffsetHours: 0,
        windows: [{ startMinute: 540, endMinute: 1020 }],
        daysOfWeek: [1, 2, 3, 4, 5],
      },
    ])

    const euRules = ctx.ratesForModel('deepseek-chat', 'proxy-eu')!
    const cnRules = ctx.ratesForModel('deepseek-chat', 'deepseek')!

    const t0855Utc = Date.UTC(2026, 11, 22, 8, 55, 0) // 16:55 UTC+8 (CN peak), 08:55 UTC+0 (5m before EU peak)
    expect(matchingDailySlot(cnRules.dailySlots, Math.floor(t0855Utc / 1000))).toBe(0)
    expect(matchingDailySlot(euRules.dailySlots, Math.floor(t0855Utc / 1000))).toBe(-1)

    // Both slots merged into one chart span
    const mergedSpans = peakWindowsInEpochSpan(
      [...cnRules.dailySlots, ...euRules.dailySlots],
      Date.UTC(2026, 11, 22, 0, 0, 0),
      Date.UTC(2026, 11, 22, 23, 59, 59),
    )
    // CN: 01:00-10:00 UTC, EU: 09:00-17:00 UTC -> merged single span 01:00-17:00 UTC
    expect(mergedSpans).toEqual([{
      startMs: Date.UTC(2026, 11, 22, 1, 0, 0),
      endMs: Date.UTC(2026, 11, 22, 17, 0, 0),
    }])

    // Schedule status & proactive alerts honor custom UTC+0 offset & provider scoping
    const euSchedule = activePeakScheduleOf('deepseek-chat', euRules, t0855Utc, 'proxy-eu')!
    expect(euSchedule.tzOffsetHours).toBe(0)
    expect(euSchedule.provider).toBe('proxy-eu')
    const status = peakScheduleStatus(euSchedule, t0855Utc)
    expect(status.isPeak).toBe(false)
    expect(status.nextTransition?.toPeak).toBe(true)
    expect(status.nextTransition?.minuteOfDay).toBe(540) // 09:00 UTC+0
    expect(status.nextTransition?.deltaMs).toBe(5 * 60_000)

    const alerts = evaluatePeakAlerts([euSchedule], t0855Utc, resolveAlertsConfig(undefined))
    expect(alerts).toHaveLength(1)
    expect(alerts[0]?.kind).toBe('peak-upcoming')
    expect(alerts[0]?.tzOffsetHours).toBe(0)
    expect(alerts[0]?.provider).toBe('proxy-eu')

    const wake = nextPeakAlertWakeMs([euSchedule], Date.UTC(2026, 11, 22, 8, 0, 0), resolveAlertsConfig(undefined))
    expect(wake).toBe(Date.UTC(2026, 11, 22, 8, 50, 0)) // 10 min before 09:00 UTC
  })

  it('keeps fingerprint identical when peakRules is empty and changes fingerprint when active rules change', () => {
    const base = pricingContextOf(SAMPLE_FEED)
    const empty = pricingContextOf(SAMPLE_FEED, 'invalid-feed', undefined, [])
    const disabledOnly = pricingContextOf(SAMPLE_FEED, 'invalid-feed', undefined, [
      { id: 'd1', tzOffsetHours: 0, disabled: true },
    ])
    const active = pricingContextOf(SAMPLE_FEED, 'invalid-feed', undefined, [
      { id: 'a1', tzOffsetHours: 0 },
    ])
    expect(empty.fingerprint).toBe(base.fingerprint)
    expect(disabledOnly.fingerprint).toBe(base.fingerprint)
    expect(active.fingerprint).not.toBe(base.fingerprint)
  })
})

describe('end-to-end stats route, activity insights, and pricing context cache', () => {
  it('applies provider-scoped peak rules across billing summary, activePeakSlots, session peakSchedule, and alerts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-peak-rules-'))
    tempDirs.push(dir)
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify(SAMPLE_FEED), 'utf8')

    // 2026-12-22 10:00 UTC = 18:00 UTC+8 (off-peak under official UTC+8, peak under proxy-eu UTC+0 09:00-17:00)
    const tUtc10 = Date.UTC(2026, 11, 22, 10, 0, 0)
    const records: UsageRecord[] = [
      {
        requestId: 'req-cn',
        sessionId: 'sess-cn',
        time: tUtc10,
        model: 'deepseek-chat',
        provider: 'deepseek',
        usage: { inputTokens: 1_000_000, outputTokens: 0 },
      },
      {
        requestId: 'req-eu',
        sessionId: 'sess-eu',
        time: tUtc10,
        model: 'deepseek-chat',
        provider: 'proxy-eu',
        usage: { inputTokens: 1_000_000, outputTokens: 0 },
      },
    ]
    await writeFile(join(dir, 'usage-2026-12-22.jsonl'), `${records.map(r => JSON.stringify(r)).join('\n')}\n`, 'utf8')

    let livePeakRules: PeakRuleOverride[] = [
      {
        id: 'eu-rule',
        provider: 'proxy-eu',
        model: 'deepseek-chat',
        tzOffsetHours: 0,
        windows: [{ startMinute: 540, endMinute: 1020 }],
        daysOfWeek: [1, 2, 3, 4, 5],
      },
    ]

    const route = createStatsRoute(() => dir, {
      peakRules: () => livePeakRules,
    })

    // 1. Whole summary: req-cn bills off-peak (¥2), req-eu bills peak (¥4) -> total ¥6, peakCost ¥4
    const wholeRes = fakeResponse()
    await route.handler(fakeRequest(`${STATS_PATH}?from=2026-12-22&to=2026-12-22`), wholeRes.res)
    expect(wholeRes.captured.status).toBe(200)
    const whole = JSON.parse(wholeRes.captured.body) as WholeStatsPayload
    expect(whole.totalCost).toBeCloseTo(6, 5)
    expect(whole.peakBreakdown?.peakCost).toBeCloseTo(4, 5)
    expect(whole.peakBreakdown?.offPeakCost).toBeCloseTo(2, 5)
    // Whole activePeakSlots includes both UTC+8 and UTC+0 slots
    expect(whole.activePeakSlots?.some(s => s.tzOffsetHours === 0)).toBe(true)

    // 2. Session chip for sess-eu carries UTC+0 provider-scoped peakSchedule
    const chipRes = fakeResponse()
    await route.handler(fakeRequest(`${STATS_PATH}?sessionId=sess-eu&fields=chip`), chipRes.res)
    expect(chipRes.captured.status).toBe(200)
    const chip = JSON.parse(chipRes.captured.body) as SessionChipStatsPayload
    expect(chip.totalCost).toBeCloseTo(4, 5)
    expect(chip.peakSchedule?.tzOffsetHours).toBe(0)
    expect(chip.peakSchedule?.provider).toBe('proxy-eu')

    // 3. Alerts endpoint returns distinct schedules for official & proxy-eu
    const alertsRes = fakeResponse()
    await route.handler(fakeRequest(`${STATS_PATH}?fields=alerts&model=deepseek-chat&provider=proxy-eu`), alertsRes.res)
    expect(alertsRes.captured.status).toBe(200)
    const alerts = JSON.parse(alertsRes.captured.body) as AlertsStatsPayload
    expect(alerts.peakSchedules.some(s => s.provider === 'proxy-eu' && s.tzOffsetHours === 0)).toBe(true)

    // 4. Activity insights respects per-provider peak rule
    const ctx = await readPricingContext(dir, undefined, livePeakRules)
    const insights = computeActivityInsights({
      records,
      wholeByDay: whole.byDay,
      meta: new Map(),
      pricing: ctx,
      nowMs: tUtc10,
      from: '2026-12-22',
      to: '2026-12-22',
    })
    expect(insights.peakSplit?.peakRequests).toBe(1)
    expect(insights.peakSplit?.offPeakRequests).toBe(1)

    // 5. Removing override live triggers rollup rebuild and restores off-peak ¥2 for both -> ¥4 total
    livePeakRules = []
    const afterRes = fakeResponse()
    await route.handler(fakeRequest(`${STATS_PATH}?from=2026-12-22&to=2026-12-22`), afterRes.res)
    const after = JSON.parse(afterRes.captured.body) as WholeStatsPayload
    expect(after.totalCost).toBeCloseTo(4, 5)
    expect(after.peakBreakdown).toBeUndefined()
  })
})
