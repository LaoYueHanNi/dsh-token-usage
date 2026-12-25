// @vitest-environment jsdom
/**
 * Unit tests for KPI period-over-period delta (%/pp), compact daily average
 * formatting, currency conversion, and multi-line HoverHint tooltip generation.
 */
import { describe, expect, it } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import {
  buildOverviewKpiComparisons,
  formatCompactDailyCost,
  formatDeltaPercent,
  formatDeltaPp,
  hitRatePercent,
} from '../src/client/kpi-comparison.ts'
import type { CurrencyView } from '../src/client/format.ts'
import { zh, en } from '../src/client/locales.ts'
import type { PeriodComparison, UsageTotals } from '../src/wire.ts'

const CNY: CurrencyView = { symbol: '￥', rate: 1 }
const USD: CurrencyView = { symbol: '$', rate: 7.2 }

function makeT(dict: Record<string, string>): TranslateNS<'token-usage'> {
  return ((key: string, vars?: Record<string, string>) => {
    let text = dict[key] ?? key
    if (vars !== undefined) {
      for (const [name, value] of Object.entries(vars)) text = text.replace(`{${name}}`, value)
    }
    return text
  }) as unknown as TranslateNS<'token-usage'>
}

const tZh = makeT(zh)
const tEn = makeT(en)

const CUR_TOTALS: UsageTotals = {
  requests: 140,
  inputTokens: 1_400_000,
  outputTokens: 700_000,
  cacheReadTokens: 12_600_000, // hit rate = 12.6 / (1.4 + 12.6) = 90.0%
  cacheWriteTokens: 0,
}

const PREV_TOTALS: UsageTotals = {
  requests: 100,
  inputTokens: 2_000_000,
  outputTokens: 500_000,
  cacheReadTokens: 8_000_000, // hit rate = 8.0 / (2.0 + 8.0) = 80.0%
  cacheWriteTokens: 0,
}

const COMPARISON_7D: PeriodComparison = {
  currentFrom: '2026-12-19',
  currentTo: '2026-12-25',
  spanDays: 7,
  previousFrom: '2026-12-12',
  previousTo: '2026-12-18',
  previousTotal: PREV_TOTALS,
  previousCost: 35,
}

describe('kpi-comparison helpers', () => {
  it('formats percentage deltas and guards zero/invalid baselines against Infinity/NaN', () => {
    expect(formatDeltaPercent(140, 100)).toEqual({ text: '↑40%', pct: 40 })
    const down = formatDeltaPercent(96.5, 100)
    expect(down?.text).toBe('↓3.5%')
    expect(down?.pct).toBeCloseTo(-3.5, 6)
    expect(formatDeltaPercent(100.01, 100)).toEqual({ text: '0%', pct: 0 })
    expect(formatDeltaPercent(50, 0)).toBeNull()
    expect(formatDeltaPercent(50, -10)).toBeNull()
    expect(formatDeltaPercent(Number.NaN, 10)).toBeNull()
  })

  it('formats percentage-point hit-rate shifts cleanly', () => {
    expect(hitRatePercent(CUR_TOTALS)).toBeCloseTo(90, 5)
    expect(hitRatePercent(PREV_TOTALS)).toBeCloseTo(80, 5)
    expect(hitRatePercent({ requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBeNull()
    expect(formatDeltaPp(90, 80)).toEqual({ text: '+10pp', diff: 10 })
    const drop = formatDeltaPp(76.8, 80)
    expect(drop?.text).toBe('-3.2pp')
    expect(drop?.diff).toBeCloseTo(-3.2, 6)
    expect(formatDeltaPp(80, 80)).toEqual({ text: '0pp', diff: 0 })
    expect(formatDeltaPp(80, null)).toBeNull()
  })

  it('formats compact daily cost across CNY and USD views', () => {
    expect(formatCompactDailyCost(125.4, CNY)).toBe('125￥')
    expect(formatCompactDailyCost(4.26, CNY)).toBe('4.3￥')
    expect(formatCompactDailyCost(0.04, CNY)).toBe('0.04￥')
    expect(formatCompactDailyCost(7.2, USD)).toBe('1.0$')
  })

  it('builds Style-1 comparisons for multi-day windows with semantic tones and hover tooltips', () => {
    const res = buildOverviewKpiComparisons({
      total: CUR_TOTALS,
      totalCost: 28, // down 20% from 35 -> good (green), avg = 4.0￥/d
      excludedCost: 6,
      excludedSubline: '不计入 6.00￥',
      canPlotCost: true,
      periodComparison: COMPARISON_7D,
      view: CNY,
      t: tZh,
    })

    expect(res.requests).toMatchObject({
      deltaText: '↑40%',
      deltaTone: 'neutral',
      avgText: '日均 20',
    })
    expect(res.cost).toMatchObject({
      deltaText: '↓20%',
      deltaTone: 'good',
      avgText: '4.0￥/日',
    })
    expect(res.cost?.tooltip).toContain('本期（12-19–12-25）：28.00￥')
    expect(res.cost?.tooltip).toContain('上期（12-12–12-18）：35.00￥')
    expect(res.cost?.tooltip).toContain('区间日均（按 7 天）：4.00￥')
    expect(res.cost?.tooltip).toContain('另有不计费参考：不计入 6.00￥')

    expect(res.tokens).toMatchObject({
      deltaText: '↑40%',
      deltaTone: 'neutral',
      avgText: '2.1M/日',
    })
    expect(res.hit).toMatchObject({
      deltaText: '+10pp',
      deltaTone: 'good',
      prefixVsPrev: true,
    })

    // Rising cost flips tone to warn; English locale renders cleanly too.
    const rising = buildOverviewKpiComparisons({
      total: CUR_TOTALS,
      totalCost: 50,
      canPlotCost: true,
      periodComparison: COMPARISON_7D,
      view: USD,
      t: tEn,
    })
    expect(rising.cost?.deltaTone).toBe('warn')
    expect(rising.requests?.avgText).toBe('Avg 20/d')
    expect(rising.tokens?.avgText).toBe('2.1M/d')
  })

  it('omits daily average on 1d windows, skips empty/all-excluded baselines, and returns empty for all-range', () => {
    const singleDay = buildOverviewKpiComparisons({
      total: CUR_TOTALS,
      totalCost: 28,
      canPlotCost: true,
      periodComparison: {
        ...COMPARISON_7D,
        currentFrom: '2026-12-25',
        currentTo: '2026-12-25',
        spanDays: 1,
        previousFrom: '2026-12-24',
        previousTo: '2026-12-24',
      },
      view: CNY,
      t: tZh,
    })
    expect(singleDay.requests?.avgText).toBeUndefined()
    expect(singleDay.requests?.prefixVsPrev).toBe(true)
    expect(singleDay.cost?.avgText).toBeUndefined()
    expect(singleDay.cost?.prefixVsPrev).toBe(true)
    expect(singleDay.tokens?.avgText).toBeUndefined()

    // Zero previous baseline omits delta but keeps daily average for multi-day windows.
    const noPrev = buildOverviewKpiComparisons({
      total: CUR_TOTALS,
      totalCost: 28,
      canPlotCost: true,
      periodComparison: {
        ...COMPARISON_7D,
        previousTotal: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        previousCost: 0,
      },
      view: CNY,
      t: tZh,
    })
    expect(noPrev.requests?.deltaText).toBeUndefined()
    expect(noPrev.requests?.avgText).toBe('日均 20')
    expect(noPrev.cost?.deltaText).toBeUndefined()
    expect(noPrev.cost?.avgText).toBe('4.0￥/日')
    expect(noPrev.hit).toBeUndefined()

    // All-excluded routes omit cost delta/avg so OverviewBoard preserves excludedCostSubline.
    const allExcluded = buildOverviewKpiComparisons({
      total: CUR_TOTALS,
      totalCost: 0,
      excludedCost: 15,
      canPlotCost: true,
      periodComparison: COMPARISON_7D,
      view: CNY,
      t: tZh,
    })
    expect(allExcluded.cost).toBeUndefined()

    // No periodComparison (`all` range) yields empty object.
    expect(buildOverviewKpiComparisons({
      total: CUR_TOTALS,
      totalCost: 28,
      canPlotCost: true,
      periodComparison: undefined,
      view: CNY,
      t: tZh,
    })).toEqual({})
  })

  it('annotates both period day counts and daily averages in tooltips when comparing unequal spans', () => {
    const partialWeek = buildOverviewKpiComparisons({
      total: { requests: 40, inputTokens: 1_000_000, outputTokens: 200_000, cacheReadTokens: 800_000, cacheWriteTokens: 0 },
      totalCost: 20,
      canPlotCost: true,
      periodComparison: {
        currentFrom: '2026-12-21',
        currentTo: '2026-12-22',
        spanDays: 2,
        previousFrom: '2026-12-14',
        previousTo: '2026-12-20',
        previousTotal: { requests: 140, inputTokens: 3_500_000, outputTokens: 700_000, cacheReadTokens: 2_800_000, cacheWriteTokens: 0 },
        previousCost: 70,
      },
      view: CNY,
      t: tZh,
    })
    expect(partialWeek.cost?.deltaText).toBe('↓71%')
    expect(partialWeek.cost?.tooltip).toContain('本期（12-21–12-22，2 天）')
    expect(partialWeek.cost?.tooltip).toContain('上期（12-14–12-20，7 天）')
    expect(partialWeek.cost?.tooltip).toContain('日均对比：10.00￥ vs 上期 10.00￥')
    expect(partialWeek.requests?.tooltip).toContain('日均对比：20 vs 上期 20')
  })
})
