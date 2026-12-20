import { describe, expect, it } from 'vitest'
import { computeAnnualReport } from '../src/annual-report.ts'
import { renderAnnualShareSvg, resolveAnnualShareTheme } from '../src/client/annual-share-svg.ts'
import { coerceCloudPricing, pricingContextOf, type PricingContext } from '../src/pricing.ts'
import type { SessionMetaEntry } from '../src/stats.ts'
import type { UsageRecord } from '../src/usage-record.ts'

let seq = 0

function makeRecord(overrides: Partial<UsageRecord> & { time: number }): UsageRecord {
  seq += 1
  return {
    requestId: `req-${seq}`,
    sessionId: 'sess-main',
    model: 'deepseek-chat',
    usage: { inputTokens: 1000, outputTokens: 200 },
    ...overrides,
  }
}

function localTime(year: number, month: number, day: number, hour = 12, minute = 0): number {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime()
}

function makeRichPricing(): PricingContext {
  const feed = coerceCloudPricing({
    version: 1,
    updatedAt: 1,
    currency: 'RMB',
    usdExchangeRate: 7.2,
    calendars: {
      cn: { offDays: ['2026-02-17'] },
    },
    models: [
      {
        modelId: 'deepseek-chat',
        aliasPatterns: ['^chat-alias$'],
        inputCostPerMillion: 2,
        outputCostPerMillion: 8,
        cacheReadCostPerMillion: 0.2,
        cacheWriteCostPerMillion: 2,
      },
      {
        modelId: 'deepseek-v4-peak',
        inputCostPerMillion: 1,
        outputCostPerMillion: 2,
        cacheReadCostPerMillion: 0.1,
        dailySlots: [
          {
            label: 'workday-peak',
            windows: [{ startMinute: 540, endMinute: 1080 }], // UTC+8 09:00-18:00
            daysOfWeek: [1, 2, 3, 4, 5],
            calendar: 'cn',
            inputCostPerMillion: 3,
            outputCostPerMillion: 6,
            cacheReadCostPerMillion: 0.3,
          },
          {
            label: 'super-peak',
            windows: [{ startMinute: 1200, endMinute: 1260 }], // UTC+8 20:00-21:00
            daysOfWeek: [1, 2, 3, 4, 5],
            calendar: 'cn',
            inputCostPerMillion: 5,
            outputCostPerMillion: 10,
            cacheReadCostPerMillion: 0.5,
          },
        ],
      },
      {
        modelId: 'model-expensive',
        inputCostPerMillion: 20,
        outputCostPerMillion: 80,
      },
      {
        modelId: 'model-cheap',
        inputCostPerMillion: 0.5,
        outputCostPerMillion: 1,
      },
    ],
  })
  return pricingContextOf(feed)
}

describe('computeAnnualReport', () => {
  it('handles empty year with hasData=false, 365/366 zeroed heatmap, and gettingStarted=true', () => {
    const pricing = pricingContextOf(null)
    const report2026 = computeAnnualReport({
      year: 2026,
      records: [],
      meta: new Map(),
      pricing,
      currency: 'CNY',
      costState: 'ready',
      now: new Date(2026, 5, 15, 10, 0),
    })

    expect(report2026.hasData).toBe(false)
    expect(report2026.from).toBe('2026-01-01')
    expect(report2026.to).toBe('2026-06-15')
    expect(report2026.isYtd).toBe(true)
    expect(report2026.title).toEqual({ gettingStarted: true })
    expect(report2026.overview.requests).toBe(0)
    expect(report2026.overview.totalTokens).toBe(0)
    expect(report2026.overview.activeDays).toBe(0)
    expect(report2026.overview.longestStreak).toBe(0)
    expect(report2026.overview.firstRecord).toBeNull()
    expect(report2026.overview.busiestMonth).toBeNull()
    expect(report2026.overview.heatmap).toHaveLength(365)
    expect(report2026.overview.heatmap.every(d => d.level === 0 && d.tokens === 0 && d.cost === 0)).toBe(true)
    expect(report2026.habits).toEqual({
      hasLatency: false,
      totalLatencyMs: 0,
      avgOutputTokPerSec: null,
      avgTtftMs: null,
      peakDurationDay: null,
      peakWindow: null,
      busiestWeekday: null,
      weekdayShare: 0,
      latestActive: null,
      topModels: [],
      totalModels: 0,
    })
    expect(report2026.spend).toEqual({
      peakSpendDay: null,
      peakSpendIsReference: false,
      cacheHitRate: 0,
      cacheSavedCost: 0,
      hasPeakRules: false,
      offPeakShare: null,
      offPeakSavedCost: 0,
      buckets: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      maxContextTokens: 0,
    })
    expect(report2026.workflow).toEqual({
      peakUsageDay: null,
      peakSwarmSession: null,
      subagentRequests: 0,
      subagentShare: 0,
      compactionCount: 0,
      webSearchCount: 0,
      rateLimitTotal: 0,
      peakRateLimitDay: null,
      topProject: null,
      totalProjects: 0,
    })

    const leapEmpty = computeAnnualReport({
      year: 2024,
      records: [],
      meta: new Map(),
      pricing,
      currency: 'USD',
      costState: 'ready',
      now: new Date(2026, 0, 10),
    })
    expect(leapEmpty.from).toBe('2024-01-01')
    expect(leapEmpty.to).toBe('2024-12-31')
    expect(leapEmpty.isYtd).toBe(false)
    expect(leapEmpty.overview.heatmap).toHaveLength(366)
    expect(leapEmpty.overview.heatmap.some(d => d.day === '2024-02-29')).toBe(true)
  })

  it('filters cross-year records, handles leap year Dec 31 isYtd=false, and computes heatmap levels & streaks', () => {
    const pricing = makeRichPricing()
    const records: UsageRecord[] = [
      // Out of target year 2024
      makeRecord({ time: localTime(2023, 12, 31, 23, 59), usage: { inputTokens: 5000, outputTokens: 5000 } }),
      makeRecord({ time: localTime(2025, 1, 1, 0, 0), usage: { inputTokens: 5000, outputTokens: 5000 } }),
      // 3-day leap streak: Feb 28, Feb 29, Mar 01
      makeRecord({ time: localTime(2024, 2, 28, 10, 0), model: 'chat-alias', usage: { inputTokens: 100, outputTokens: 100 } }),
      makeRecord({ time: localTime(2024, 2, 29, 10, 0), model: 'deepseek-chat', usage: { inputTokens: 300, outputTokens: 300 } }),
      makeRecord({ time: localTime(2024, 3, 1, 10, 0), model: 'deepseek-chat', usage: { inputTokens: 600, outputTokens: 600 } }),
      // Gap then 1 day
      makeRecord({ time: localTime(2024, 3, 10, 10, 0), model: 'deepseek-chat', usage: { inputTokens: 1000, outputTokens: 1000 } }),
    ]

    const report = computeAnnualReport({
      year: 2024,
      records,
      meta: new Map(),
      pricing,
      currency: 'CNY',
      costState: 'ready',
      now: new Date(2024, 11, 31, 22, 0),
    })

    expect(report.isYtd).toBe(false)
    expect(report.to).toBe('2024-12-31')
    expect(report.hasData).toBe(true)
    expect(report.overview.requests).toBe(4)
    expect(report.overview.activeDays).toBe(4)
    expect(report.overview.longestStreak).toBe(3)
    expect(report.overview.firstRecord).toEqual({
      day: '2024-02-28',
      timeMs: localTime(2024, 2, 28, 10, 0),
      model: 'deepseek-chat',
    })
    expect(report.overview.busiestMonth).toEqual({ month: 3, tokens: 3200, requests: 2 })
    expect(report.overview.heatmap).toHaveLength(366)
    const feb29 = report.overview.heatmap.find(d => d.day === '2024-02-29')
    expect(feb29?.requests).toBe(1)
    expect(feb29?.tokens).toBe(600)
    expect(feb29?.level).toBeGreaterThanOrEqual(1)
    const zeroDay = report.overview.heatmap.find(d => d.day === '2024-01-01')
    expect(zeroDay?.level).toBe(0)
  })

  it('distinguishes peakUsageDay vs peakSpendDay when same day vs different days', () => {
    const pricing = makeRichPricing()

    // Case A: same day (cheap day has fewer tokens and less cost; expensive day has more tokens & cost)
    const sameDayRecords: UsageRecord[] = [
      makeRecord({
        time: localTime(2026, 4, 1, 10, 0),
        model: 'model-cheap',
        usage: { inputTokens: 100_000, outputTokens: 100_000 },
      }),
      makeRecord({
        time: localTime(2026, 4, 2, 10, 0),
        model: 'model-expensive',
        usage: { inputTokens: 300_000, outputTokens: 200_000 },
      }),
    ]
    const sameReport = computeAnnualReport({
      year: 2026,
      records: sameDayRecords,
      meta: new Map(),
      pricing,
      currency: 'CNY',
      costState: 'ready',
      now: new Date(2026, 5, 1),
    })
    expect(sameReport.workflow.peakUsageDay?.day).toBe('2026-04-02')
    expect(sameReport.spend.peakSpendDay?.day).toBe('2026-04-02')
    expect(sameReport.workflow.peakUsageDay?.sameAsOtherPeak).toBe(true)
    expect(sameReport.spend.peakSpendDay?.sameAsOtherPeak).toBe(true)

    // Case B: different days (day 1 huge cheap tokens, day 2 fewer expensive tokens)
    const diffDayRecords: UsageRecord[] = [
      makeRecord({
        time: localTime(2026, 4, 1, 10, 0),
        model: 'model-cheap',
        usage: { inputTokens: 1_000_000, outputTokens: 500_000 }, // 1.5M tokens, cost = 0.5 + 0.5 = 1.0
      }),
      makeRecord({
        time: localTime(2026, 4, 2, 10, 0),
        model: 'model-expensive',
        usage: { inputTokens: 100_000, outputTokens: 100_000 }, // 200k tokens, cost = 2 + 8 = 10.0
      }),
    ]
    const diffReport = computeAnnualReport({
      year: 2026,
      records: diffDayRecords,
      meta: new Map(),
      pricing,
      currency: 'CNY',
      costState: 'ready',
      now: new Date(2026, 5, 1),
    })
    expect(diffReport.workflow.peakUsageDay).toMatchObject({
      day: '2026-04-01',
      tokens: 1_500_000,
      topModel: 'model-cheap',
      sameAsOtherPeak: false,
    })
    expect(diffReport.spend.peakSpendDay).toMatchObject({
      day: '2026-04-02',
      tokens: 200_000,
      topModel: 'model-expensive',
      sameAsOtherPeak: false,
    })
    expect(diffReport.spend.peakSpendDay!.cost).toBeCloseTo(10, 6)
  })

  it('falls back to catalog reference cost when subscription-only (all providers excluded)', () => {
    const pricing = makeRichPricing()
    const records: UsageRecord[] = [
      makeRecord({
        time: localTime(2026, 3, 10, 12, 0),
        model: 'deepseek-chat',
        provider: 'sub-plan',
        usage: {
          inputTokens: 1_000_000,
          outputTokens: 500_000,
          cacheReadTokens: 2_000_000,
        },
      }),
    ]
    // Reference cost: 1M*2/1M + 0.5M*8/1M + 2M*0.2/1M = 2 + 4 + 0.4 = 6.4 CNY
    // Cache saved: 2M * (2 - 0.2) / 1M = 3.6 CNY
    const report = computeAnnualReport({
      year: 2026,
      records,
      meta: new Map(),
      pricing,
      currency: 'CNY',
      costState: 'ready',
      excludedCostProviders: new Set(['sub-plan']),
      now: new Date(2026, 5, 1),
    })

    expect(report.overview.billedCost).toBe(0)
    expect(report.overview.referenceCost).toBeCloseTo(6.4, 6)
    expect(report.overview.isSubscriptionOnly).toBe(true)
    expect(report.spend.peakSpendIsReference).toBe(true)
    expect(report.spend.peakSpendDay?.cost).toBeCloseTo(6.4, 6)
    expect(report.spend.cacheSavedCost).toBeCloseTo(3.6, 6)
    expect(report.habits.topModels[0]?.cost).toBeCloseTo(6.4, 6)
    const activeCell = report.overview.heatmap.find(d => d.day === '2026-03-10')
    expect(activeCell?.cost).toBeCloseTo(6.4, 6)
  })

  it('calculates exact cache savings and off-peak savings against highest peak slot', () => {
    const pricing = makeRichPricing()
    // 2026-05-11 is Monday.
    // Off-peak instant: 2026-05-11 22:00 UTC+8 -> 14:00 UTC (outside 09-18 and 20-21 UTC+8)
    const offPeakMs = Date.UTC(2026, 4, 11, 14, 0, 0)
    // Peak instant: 2026-05-11 10:00 UTC+8 -> 02:00 UTC (inside workday-peak)
    const peakMs = Date.UTC(2026, 4, 11, 2, 0, 0)

    const records: UsageRecord[] = [
      makeRecord({
        time: offPeakMs,
        model: 'deepseek-v4-peak',
        usage: {
          inputTokens: 1_000_000,
          outputTokens: 1_000_000,
          cacheReadTokens: 1_000_000,
        },
      }),
      makeRecord({
        time: peakMs,
        model: 'deepseek-v4-peak',
        usage: {
          inputTokens: 1_000_000,
          outputTokens: 0,
          cacheReadTokens: 0,
        },
      }),
    ]

    const report = computeAnnualReport({
      year: 2026,
      records,
      meta: new Map(),
      pricing,
      currency: 'CNY',
      costState: 'ready',
      now: new Date(2026, 5, 1),
    })

    // Record 1 (off-peak): refCost = 1*1 + 1*2 + 1*0.1 = 3.1
    // Highest peak slot on node is super-peak (in=5, out=10, cacheRead=0.5) -> 5 + 10 + 0.5 = 15.5
    // Off-peak saved = 15.5 - 3.1 = 12.4
    // Record 1 cache saved: 1M * (1 - 0.1) / 1M = 0.9
    // Record 2 (peak slot 0): refCost = 3.0, cacheRead = 0
    expect(report.spend.hasPeakRules).toBe(true)
    expect(report.spend.offPeakShare).toBeCloseTo(0.5, 6)
    expect(report.spend.offPeakSavedCost).toBeCloseTo(12.4, 6)
    expect(report.spend.cacheSavedCost).toBeCloseTo(0.9, 6)
    expect(report.overview.billedCost).toBeCloseTo(6.1, 6)
  })

  it('computes latency metrics, peakDurationDay, peakWindow wrap-around, latestActive, and graceful fallback without latency', () => {
    const pricing = makeRichPricing()
    const noLatencyReport = computeAnnualReport({
      year: 2026,
      records: [
        makeRecord({ time: localTime(2026, 1, 5, 23, 30), usage: { inputTokens: 100, outputTokens: 50 } }),
        makeRecord({ time: localTime(2026, 1, 6, 0, 20), usage: { inputTokens: 100, outputTokens: 50 } }),
        makeRecord({ time: localTime(2026, 1, 6, 1, 15), usage: { inputTokens: 100, outputTokens: 50 } }),
      ],
      meta: new Map(),
      pricing,
      currency: 'CNY',
      costState: 'ready',
      now: new Date(2026, 2, 1),
    })

    expect(noLatencyReport.habits.hasLatency).toBe(false)
    expect(noLatencyReport.habits.totalLatencyMs).toBe(0)
    expect(noLatencyReport.habits.avgOutputTokPerSec).toBeNull()
    expect(noLatencyReport.habits.avgTtftMs).toBeNull()
    expect(noLatencyReport.habits.peakDurationDay).toBeNull()
    // 23, 0, 1 wrap-around 3-hour window contains all 3 requests
    expect(noLatencyReport.habits.peakWindow).toEqual({ startHour: 23, endHour: 2, share: 1 })
    expect(noLatencyReport.habits.latestActive).toEqual({
      day: '2026-01-06',
      hour: 1,
      minute: 15,
      timeMs: localTime(2026, 1, 6, 1, 15),
    })

    const withLatencyReport = computeAnnualReport({
      year: 2026,
      records: [
        makeRecord({
          time: localTime(2026, 1, 5, 10, 0),
          usage: { inputTokens: 100, outputTokens: 200 },
          latencyMs: 2000,
          firstTokenLatencyMs: 300,
        }),
        makeRecord({
          time: localTime(2026, 1, 5, 11, 0),
          usage: { inputTokens: 100, outputTokens: 400 },
          latencyMs: 4000,
          firstTokenLatencyMs: 500,
        }),
        makeRecord({
          time: localTime(2026, 1, 6, 4, 59),
          usage: { inputTokens: 100, outputTokens: 0 },
          latencyMs: 10_000, // output=0 -> contributes to totalLatencyMs & peakDurationDay, excluded from avgOutputTokPerSec
        }),
        makeRecord({
          time: localTime(2026, 1, 6, 5, 0),
          usage: { inputTokens: 100, outputTokens: 100 },
          // no latencyMs
        }),
      ],
      meta: new Map(),
      pricing,
      currency: 'CNY',
      costState: 'ready',
      now: new Date(2026, 2, 1),
    })

    expect(withLatencyReport.habits.hasLatency).toBe(true)
    expect(withLatencyReport.habits.totalLatencyMs).toBe(16_000)
    // speed = (200 + 400) / ((2000 + 4000) / 1000) = 600 / 6 = 100 tok/s
    expect(withLatencyReport.habits.avgOutputTokPerSec).toBeCloseTo(100, 6)
    expect(withLatencyReport.habits.avgTtftMs).toBeCloseTo(400, 6)
    expect(withLatencyReport.habits.peakDurationDay).toEqual({
      day: '2026-01-06',
      totalMs: 10_000,
      maxSingleMs: 10_000,
      requests: 1,
    })
    // 05:00 belongs to [05:00, 10:00) early window, not [00:00, 05:00) late-night latestActive
    expect(withLatencyReport.habits.latestActive).toEqual({
      day: '2026-01-06',
      hour: 4,
      minute: 59,
      timeMs: localTime(2026, 1, 6, 4, 59),
    })
  })

  it('finds peakSwarmSession excluding ordinary forks, attributes worktree projects, and counts compactions/web/rateLimits', () => {
    const pricing = makeRichPricing()
    const meta = new Map<string, SessionMetaEntry>([
      ['root-alpha', { cwd: '/work/repo-alpha/.dsh/gitworktree/feat-x' }],
      ['sub-a1', { cwd: '/work/repo-alpha/.dsh/gitworktree/feat-x', origin: 'subagent', parentSession: 'root-alpha' }],
      ['sub-a2', { cwd: '/work/repo-alpha/.dsh/gitworktree/feat-x', origin: 'subagent', parentSession: 'root-alpha' }],
      ['sub-a2-nested', { origin: 'subagent', parentSession: 'sub-a2' }],
      // Ordinary fork has parentSession without origin: 'subagent' -> must NOT join root-alpha's swarm
      ['fork-alpha', { cwd: '/work/repo-alpha', parentSession: 'root-alpha' }],
      ['root-beta', { cwd: '/work/repo-beta' }],
      ['sub-b1', { origin: 'subagent', parentSession: 'root-beta' }],
    ])

    const records: UsageRecord[] = [
      makeRecord({ sessionId: 'root-alpha', time: localTime(2026, 2, 1, 10, 0), usage: { inputTokens: 1000, outputTokens: 500 } }),
      makeRecord({ sessionId: 'sub-a1', time: localTime(2026, 2, 1, 10, 5), usage: { inputTokens: 2000, outputTokens: 500 } }),
      makeRecord({ sessionId: 'sub-a2', time: localTime(2026, 2, 2, 11, 0), usage: { inputTokens: 3000, outputTokens: 1000 } }),
      makeRecord({ sessionId: 'sub-a2-nested', time: localTime(2026, 2, 2, 11, 5), usage: { inputTokens: 1000, outputTokens: 500 } }),
      makeRecord({ sessionId: 'fork-alpha', time: localTime(2026, 2, 3, 12, 0), usage: { inputTokens: 5000, outputTokens: 1000 } }),
      makeRecord({ sessionId: 'root-beta', time: localTime(2026, 2, 4, 12, 0), usage: { inputTokens: 2000, outputTokens: 500 } }),
      makeRecord({ sessionId: 'sub-b1', time: localTime(2026, 2, 4, 12, 5), usage: { inputTokens: 2000, outputTokens: 500 } }),
      // Compaction (also counted in main requests)
      makeRecord({ sessionId: 'root-alpha', kind: 'compaction', time: localTime(2026, 2, 1, 10, 10), usage: { inputTokens: 500, outputTokens: 100 } }),
      // Web calls (excluded from main requests, counted in webSearchCount)
      makeRecord({
        sessionId: 'root-alpha',
        kind: 'web',
        time: localTime(2026, 2, 1, 10, 12),
        web: { tool: 'web_search', callId: 'c1', queryCount: 2 },
        usage: undefined,
      }),
      makeRecord({
        sessionId: 'root-alpha',
        kind: 'web',
        time: localTime(2026, 2, 1, 10, 13),
        web: { tool: 'web_fetch', callId: 'c2' },
        usage: undefined,
      }),
      // Failures: 2 RATE_LIMIT on 02-02, 1 RATE_LIMIT on 02-03, 1 TRANSPORT on 02-03
      makeRecord({ sessionId: 'root-alpha', kind: 'failure', failureCode: 'RATE_LIMIT', time: localTime(2026, 2, 2, 14, 0), usage: undefined }),
      makeRecord({ sessionId: 'root-alpha', kind: 'failure', failureCode: 'RATE_LIMIT', time: localTime(2026, 2, 2, 14, 1), usage: undefined }),
      makeRecord({ sessionId: 'root-beta', kind: 'failure', failureCode: 'RATE_LIMIT', time: localTime(2026, 2, 3, 14, 0), usage: undefined }),
      makeRecord({ sessionId: 'root-beta', kind: 'failure', failureCode: 'TRANSPORT', time: localTime(2026, 2, 3, 14, 1), usage: undefined }),
    ]

    const report = computeAnnualReport({
      year: 2026,
      records,
      meta,
      pricing,
      currency: 'CNY',
      costState: 'ready',
      now: new Date(2026, 5, 1),
    })

    expect(report.overview.requests).toBe(8) // 7 plain + 1 compaction
    expect(report.workflow.subagentRequests).toBe(4) // sub-a1, sub-a2, sub-a2-nested, sub-b1
    expect(report.workflow.subagentShare).toBeCloseTo(4 / 8, 6)
    expect(report.workflow.peakSwarmSession).toEqual({
      rootSessionId: 'root-alpha',
      day: '2026-02-02', // 02-02 has 5500 tokens vs 02-01's 4600 tokens
      subagentCount: 3, // sub-a1, sub-a2, sub-a2-nested (fork-alpha excluded)
      tokens: 10_100, // 1500 + 2500 + 4000 + 1500 + 600
      project: 'repo-alpha',
    })
    expect(report.workflow.compactionCount).toBe(1)
    expect(report.workflow.webSearchCount).toBe(2)
    expect(report.workflow.rateLimitTotal).toBe(3)
    expect(report.workflow.peakRateLimitDay).toEqual({ day: '2026-02-02', count: 2 })
    expect(report.workflow.totalProjects).toBe(2)
    expect(report.workflow.topProject).toEqual({
      name: 'repo-alpha',
      tokens: 16_100, // 10_100 from root-alpha tree + 6000 from fork-alpha (same worktree root repo-alpha)
      requests: 6,
      share: 16_100 / 21_100,
    })

    // Zero rate limit year check
    const noRateLimit = computeAnnualReport({
      year: 2026,
      records: records.filter(r => r.kind !== 'failure'),
      meta,
      pricing,
      currency: 'CNY',
      costState: 'ready',
      now: new Date(2026, 5, 1),
    })
    expect(noRateLimit.workflow.rateLimitTotal).toBe(0)
    expect(noRateLimit.workflow.peakRateLimitDay).toBeNull()
  })

  it('evaluates two-segment developer titles strictly in priority order', () => {
    const pricing = makeRichPricing()

    // 1. <20 requests -> gettingStarted
    const tiny = computeAnnualReport({
      year: 2026,
      records: Array.from({ length: 19 }, (_, i) =>
        makeRecord({ time: localTime(2026, 1, 5, 23, i) }),
      ),
      meta: new Map(),
      pricing,
      currency: 'CNY',
      costState: 'ready',
      now: new Date(2026, 5, 1),
    })
    expect(tiny.title).toEqual({ gettingStarted: true })

    // 2. night-builder + flat-rate-pro (also checks night-builder beats steady-streaker)
    const nightFlat = computeAnnualReport({
      year: 2026,
      records: [
        // 22 days consecutive (steady-streaker candidate), all at 23:00 (night-builder wins!)
        ...Array.from({ length: 22 }, (_, i) =>
          makeRecord({
            time: localTime(2026, 1, 1 + i, 23, 10),
            provider: 'sub-excluded',
          }),
        ),
      ],
      meta: new Map(),
      pricing,
      currency: 'CNY',
      costState: 'ready',
      excludedCostProviders: new Set(['sub-excluded']),
      now: new Date(2026, 5, 1),
    })
    expect(nightFlat.title).toEqual({
      gettingStarted: false,
      rhythmId: 'night-builder',
      computeId: 'flat-rate-pro',
    })

    // 3. steady-streaker + high-cache
    const streakCache = computeAnnualReport({
      year: 2026,
      records: Array.from({ length: 50 }, (_, i) =>
        makeRecord({
          time: localTime(2026, 3, 1 + (i % 25), 14, 0),
          usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 900 },
        }),
      ),
      meta: new Map(),
      pricing,
      currency: 'CNY',
      costState: 'ready',
      now: new Date(2026, 5, 1),
    })
    expect(streakCache.overview.longestStreak).toBe(25)
    expect(streakCache.title).toEqual({
      gettingStarted: false,
      rhythmId: 'steady-streaker',
      computeId: 'high-cache',
    })

    // 4. workday-core + multi-agent (not night/early/weekend/streak)
    const metaMulti = new Map<string, SessionMetaEntry>([
      ['root', { cwd: '/proj/app' }],
      ['sub', { cwd: '/proj/app', origin: 'subagent', parentSession: 'root' }],
    ])
    const workdayAgent = computeAnnualReport({
      year: 2026,
      records: Array.from({ length: 20 }, (_, i) =>
        makeRecord({
          sessionId: i < 5 ? 'sub' : 'root', // 5/20 = 0.25 >= 0.20
          time: localTime(2026, 6, 1 + (i % 5), 11, i), // 2026-06-01..05 Mon-Fri
          usage: { inputTokens: 1000, outputTokens: 100 },
        }),
      ),
      meta: metaMulti,
      pricing,
      currency: 'CNY',
      costState: 'ready',
      now: new Date(2026, 6, 1),
    })
    expect(workdayAgent.title).toEqual({
      gettingStarted: false,
      rhythmId: 'workday-core',
      computeId: 'multi-agent',
    })

    // 5. weekend-builder + off-peak-pro
    // Local Saturday 14:00 stays Saturday 08:00..Sunday 10:00 in UTC+8 across all
    // real-world timezones (UTC-12..UTC+14), so it is always both weekend locally
    // and off-peak under UTC+8 dailySlots without tripping early/night-builder.
    const offPeakSatMs = localTime(2026, 5, 9, 14, 0)
    const weekendOffPeak = computeAnnualReport({
      year: 2026,
      records: Array.from({ length: 20 }, (_, i) =>
        makeRecord({
          time: offPeakSatMs + i * 60_000,
          model: 'deepseek-v4-peak',
          usage: { inputTokens: 1000, outputTokens: 100 },
        }),
      ),
      meta: new Map(),
      pricing,
      currency: 'CNY',
      costState: 'ready',
      now: new Date(2026, 6, 1),
    })
    expect(weekendOffPeak.title).toEqual({
      gettingStarted: false,
      rhythmId: 'weekend-builder',
      computeId: 'off-peak-pro',
    })

    // 6. early-builder + multi-model
    const earlyMultiModel = computeAnnualReport({
      year: 2026,
      records: Array.from({ length: 24 }, (_, i) =>
        makeRecord({
          time: localTime(2026, 6, 1, 7, i),
          model: `m-${i % 6}`,
          usage: { inputTokens: 1000, outputTokens: 100 },
        }),
      ),
      meta: new Map(),
      pricing,
      currency: 'CNY',
      costState: 'ready',
      now: new Date(2026, 6, 1),
    })
    expect(earlyMultiModel.title).toEqual({
      gettingStarted: false,
      rhythmId: 'early-builder',
      computeId: 'multi-model',
    })
  })

  it('applies anonProject and hideCost privacy redactions consistently', () => {
    const pricing = makeRichPricing()
    const meta = new Map<string, SessionMetaEntry>([
      ['root-1', { cwd: '/repos/secret-alpha' }],
      ['sub-1', { origin: 'subagent', parentSession: 'root-1' }],
      ['root-2', { cwd: '/repos/secret-beta' }],
      ['sub-2a', { origin: 'subagent', parentSession: 'root-2' }],
      ['sub-2b', { origin: 'subagent', parentSession: 'root-2' }],
    ])

    const records: UsageRecord[] = [
      // secret-alpha has higher total tokens (becomes Project #1)
      makeRecord({
        sessionId: 'root-1',
        time: localTime(2026, 5, 10, 10, 0),
        model: 'deepseek-chat',
        usage: { inputTokens: 500_000, outputTokens: 100_000, cacheReadTokens: 200_000 },
      }),
      makeRecord({
        sessionId: 'sub-1',
        time: localTime(2026, 5, 10, 10, 5),
        model: 'deepseek-chat',
        usage: { inputTokens: 100_000, outputTokens: 50_000 },
      }),
      // secret-beta has more subagents (becomes peakSwarmSession -> Project #2)
      makeRecord({
        sessionId: 'sub-2a',
        time: localTime(2026, 5, 11, 10, 0),
        model: 'deepseek-chat',
        usage: { inputTokens: 10_000, outputTokens: 5_000 },
      }),
      makeRecord({
        sessionId: 'sub-2b',
        time: localTime(2026, 5, 11, 10, 5),
        model: 'deepseek-chat',
        usage: { inputTokens: 10_000, outputTokens: 5_000 },
      }),
    ]

    const baseInput = {
      year: 2026,
      records,
      meta,
      pricing,
      currency: 'CNY' as const,
      costState: 'ready' as const,
      now: new Date(2026, 6, 1),
    }

    // 1. anonProject only
    const anonOnly = computeAnnualReport({ ...baseInput, privacy: { anonProject: true } })
    expect(anonOnly.privacy).toEqual({ anonProject: true, hideCost: false })
    expect(anonOnly.workflow.topProject?.name).toBe('Project #1')
    expect(anonOnly.workflow.peakSwarmSession?.project).toBe('Project #2')
    expect(anonOnly.workflow.peakSwarmSession?.rootSessionId).toBe('session-redacted')
    expect(anonOnly.overview.billedCost).toBeGreaterThan(0)

    // 2. hideCost only
    const hideCostOnly = computeAnnualReport({ ...baseInput, privacy: { hideCost: true } })
    expect(hideCostOnly.privacy).toEqual({ anonProject: false, hideCost: true })
    expect(hideCostOnly.workflow.topProject?.name).toBe('secret-alpha')
    expect(hideCostOnly.workflow.peakSwarmSession?.project).toBe('secret-beta')
    expect(hideCostOnly.overview.billedCost).toBe(0)
    expect(hideCostOnly.overview.referenceCost).toBe(0)
    expect(hideCostOnly.overview.heatmap.every(d => d.cost === 0)).toBe(true)
    expect(hideCostOnly.habits.topModels.every(m => m.cost === 0)).toBe(true)
    expect(hideCostOnly.spend.peakSpendDay?.cost).toBe(0)
    expect(hideCostOnly.spend.cacheSavedCost).toBe(0)
    expect(hideCostOnly.spend.offPeakSavedCost).toBe(0)
    expect(hideCostOnly.workflow.peakUsageDay?.cost).toBe(0)

    // 3. Both anonProject + hideCost, with peakSwarmSession sharing the same project as topProject
    const sameProjectRecords = records.filter(r => r.sessionId === 'root-1' || r.sessionId === 'sub-1')
    const bothSame = computeAnnualReport({
      ...baseInput,
      records: sameProjectRecords,
      privacy: { anonProject: true, hideCost: true },
    })
    expect(bothSame.privacy).toEqual({ anonProject: true, hideCost: true })
    expect(bothSame.workflow.topProject?.name).toBe('Project #1')
    expect(bothSame.workflow.peakSwarmSession?.project).toBe('Project #1')
    expect(bothSame.overview.billedCost).toBe(0)
  })

  it('filters out records after YTD `to` and classifies exact 05:00 solely as early window', () => {
    const pricing = makeRichPricing()
    const report = computeAnnualReport({
      year: 2026,
      records: [
        makeRecord({ time: localTime(2026, 6, 15, 5, 0), usage: { inputTokens: 100, outputTokens: 100 } }),
        // After YTD `to` (2026-06-15) -> must be excluded from requests, failures, web, and heatmap
        makeRecord({ time: localTime(2026, 6, 16, 10, 0), usage: { inputTokens: 5000, outputTokens: 5000 } }),
        makeRecord({ time: localTime(2026, 12, 1, 10, 0), kind: 'failure', failureCode: 'RATE_LIMIT', usage: undefined }),
        makeRecord({ time: localTime(2026, 12, 2, 10, 0), kind: 'web', usage: undefined }),
      ],
      meta: new Map(),
      pricing,
      currency: 'CNY',
      costState: 'ready',
      now: new Date(2026, 5, 15, 18, 0),
    })

    expect(report.isYtd).toBe(true)
    expect(report.to).toBe('2026-06-15')
    expect(report.overview.requests).toBe(1)
    expect(report.overview.totalTokens).toBe(200)
    expect(report.workflow.rateLimitTotal).toBe(0)
    expect(report.workflow.webSearchCount).toBe(0)
    expect(report.overview.heatmap.find(d => d.day === '2026-06-16')?.requests).toBe(0)
    expect(report.habits.latestActive).toBeNull()

    // 20 requests at exact 05:00 must classify as early-builder and keep latestActive null
    const earlyOnly = computeAnnualReport({
      year: 2026,
      records: Array.from({ length: 20 }, (_, i) =>
        makeRecord({ time: localTime(2026, 5, 1 + i, 5, 0), usage: { inputTokens: 100, outputTokens: 50 } }),
      ),
      meta: new Map(),
      pricing,
      currency: 'CNY',
      costState: 'ready',
      now: new Date(2026, 6, 1, 12, 0),
    })
    expect(earlyOnly.habits.latestActive).toBeNull()
    expect(earlyOnly.title).toMatchObject({ gettingStarted: false, rhythmId: 'early-builder' })
  })

  it('exports the 5th "others" legend item in Card 2 annual share SVG without overflowing modelsBox', () => {
    const pricing = makeRichPricing()
    const report = computeAnnualReport({
      year: 2026,
      records: [
        makeRecord({ time: localTime(2026, 3, 1, 10, 0), model: 'model-a', usage: { inputTokens: 3000, outputTokens: 0 } }),
        makeRecord({ time: localTime(2026, 3, 1, 10, 1), model: 'model-b', usage: { inputTokens: 2500, outputTokens: 0 } }),
        makeRecord({ time: localTime(2026, 3, 1, 10, 2), model: 'model-c', usage: { inputTokens: 2000, outputTokens: 0 } }),
        makeRecord({ time: localTime(2026, 3, 1, 10, 3), model: 'model-d', usage: { inputTokens: 1000, outputTokens: 0 } }),
        makeRecord({ time: localTime(2026, 3, 1, 10, 4), model: 'model-e', usage: { inputTokens: 900, outputTokens: 0 } }),
        makeRecord({ time: localTime(2026, 3, 1, 10, 5), model: 'model-f', usage: { inputTokens: 600, outputTokens: 0 } }),
      ],
      meta: new Map(),
      pricing,
      currency: 'CNY',
      costState: 'ready',
      now: new Date(2026, 5, 1),
    })

    const theme = resolveAnnualShareTheme()
    const zh = renderAnnualShareSvg(report, { layout: 'single', cardIndex: 1, lang: 'zh', theme }).svg
    expect(zh).toContain('model-a')
    expect(zh).toContain('model-b')
    expect(zh).toContain('model-c')
    expect(zh).toContain('model-d')
    expect(zh).toContain('其他 2 款')
    expect(zh).toContain('>30% · 3K<')
    expect(zh).toContain('>25% · 2.5K<')
    expect(zh).toContain('>20% · 2K<')
    expect(zh).toContain('>10% · 1K<')
    expect(zh).toContain('>15%<')
    const pctMatches = [...zh.matchAll(/>(\d+(?:\.\d+)?)%(?: · [^<]+)?<\/text>/g)].map(m => Number(m[1]))
    expect(pctMatches).toEqual([30, 25, 20, 10, 15])
    expect(pctMatches.reduce((sum, n) => sum + n, 0)).toBe(100)
    // Verify the 5th legend bar stays inside modelsBox (y=322, h=166 -> bottom 488)
    expect(zh).toContain('y="473" width="488" height="4"')
    expect(473 + 4).toBeLessThanOrEqual(488)

    const en = renderAnnualShareSvg(report, { layout: 'single', cardIndex: 1, lang: 'en', theme }).svg
    expect(en).toContain('2 others')
  })

  it('positions the zh dual-peak badge clear of the reference peak title on Card 3', () => {
    const pricing = makeRichPricing()
    const report = computeAnnualReport({
      year: 2026,
      records: [
        makeRecord({
          time: localTime(2026, 4, 2, 10, 0),
          model: 'deepseek-chat',
          provider: 'sub-plan',
          usage: { inputTokens: 100_000, outputTokens: 20_000 },
        }),
      ],
      meta: new Map(),
      pricing,
      currency: 'CNY',
      costState: 'ready',
      excludedCostProviders: new Set(['sub-plan']),
      now: new Date(2026, 5, 1),
    })

    expect(report.spend.peakSpendIsReference).toBe(true)
    expect(report.spend.peakSpendDay?.sameAsOtherPeak).toBe(true)

    const theme = resolveAnnualShareTheme()
    const svg = renderAnnualShareSvg(report, { layout: 'single', cardIndex: 2, lang: 'zh', theme }).svg
    expect(svg).toContain('参考价值最高日')
    expect(svg).toContain('同日双峰')
    const match = svg.match(/<rect x="(\d+(?:\.\d+)?)" y="95"[^>]*\/><text[^>]*>同日双峰<\/text>/)
    expect(match).not.toBeNull()
    const badgeX = Number(match![1])
    // Title starts at x=54 with 7 CJK glyphs (~91px wide -> right edge ~145px); badge must leave clear gap.
    expect(badgeX).toBeGreaterThanOrEqual(168)
  })
})
