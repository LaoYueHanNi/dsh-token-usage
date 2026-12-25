/**
 * Pure formatting and calculation helpers for the OverviewBoard's 4 headline
 * KPI cards (requests, billed cost, total tokens, cache hit rate): computes
 * equal-length period-over-period delta (%) / percentage-point shifts (pp),
 * daily averages for multi-day windows, and multi-line hover comparison copy.
 *
 * @module token-usage/client/kpi-comparison
 */

import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { PeriodComparison, UsageTotals } from '../wire.ts'
import type { CurrencyView } from './format.ts'
import { formatCost, formatTokens } from './format.ts'
import { totalTokens } from './day.ts'

export type KpiDeltaTone = 'good' | 'warn' | 'neutral'

export interface KpiComparisonDisplay {
  /** Formatted period-over-period delta (`↑18%`, `↓12%`, `+3.2pp`), omitted when baseline is 0. */
  readonly deltaText?: string | undefined
  /** Semantic color tone for `deltaText`. */
  readonly deltaTone?: KpiDeltaTone | undefined
  /** Whether the single-line caption should prefix `deltaText` with `较上期 / vs prev`. */
  readonly prefixVsPrev?: boolean | undefined
  /** Compact daily average caption (present only when `spanDays >= 2`). */
  readonly avgText?: string | undefined
  /** Multi-line HoverHint breakdown comparing current vs. previous period. */
  readonly tooltip: string
}

export interface OverviewKpiComparisons {
  readonly requests?: KpiComparisonDisplay | undefined
  readonly cost?: KpiComparisonDisplay | undefined
  readonly tokens?: KpiComparisonDisplay | undefined
  readonly hit?: KpiComparisonDisplay | undefined
}

/** Cache hit rate in percentage points (`0..100`), matching {@link hitRateDisplay}'s denominator. */
export function hitRatePercent(totals: UsageTotals): number | null {
  const served = totals.inputTokens + totals.cacheReadTokens
  if (served <= 0) return null
  return (totals.cacheReadTokens / served) * 100
}

/** Format a percentage delta against a positive baseline; returns null when baseline <= 0. */
export function formatDeltaPercent(
  current: number,
  previous: number,
): { text: string; pct: number } | null {
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous <= 0) return null
  const pct = ((current - previous) / previous) * 100
  if (!Number.isFinite(pct)) return null
  const abs = Math.abs(pct)
  const rounded = abs >= 10 ? Math.round(abs) : Number(abs.toFixed(1))
  if (rounded === 0) return { text: '0%', pct: 0 }
  const digits = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
  return { text: `${pct > 0 ? '↑' : '↓'}${digits}%`, pct }
}

/** Format a percentage-point shift (`pp`) between two valid hit-rate percentages. */
export function formatDeltaPp(
  currentPct: number | null,
  previousPct: number | null,
): { text: string; diff: number } | null {
  if (currentPct === null || previousPct === null) return null
  const diff = currentPct - previousPct
  if (!Number.isFinite(diff)) return null
  const rounded = Number(diff.toFixed(1))
  if (rounded === 0) return { text: '0pp', diff: 0 }
  const digits = Number.isInteger(Math.abs(rounded)) ? String(Math.abs(rounded)) : Math.abs(rounded).toFixed(1)
  return { text: `${rounded > 0 ? '+' : '-'}${digits}pp`, diff }
}

/** Compact daily-average cost matching the suffixed symbol style of {@link formatCost}. */
export function formatCompactDailyCost(amountRmb: number, view: CurrencyView): string {
  const display = amountRmb / view.rate
  if (!Number.isFinite(display) || display <= 0) return `0${view.symbol}`
  if (display >= 100) return `${Math.round(display)}${view.symbol}`
  if (display >= 0.1) return `${display.toFixed(1)}${view.symbol}`
  return formatCost(amountRmb, view)
}

function shortRangeLabel(from: string, to: string): string {
  if (from === to) return from
  if (from.slice(0, 4) === to.slice(0, 4)) {
    return `${from.slice(5)}–${to.slice(5)}`
  }
  return `${from}–${to}`
}

function inclusiveDaysBetween(from: string, to: string): number {
  const start = Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5, 7)) - 1, Number(from.slice(8, 10)))
  const end = Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)) - 1, Number(to.slice(8, 10)))
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 0
  return Math.round((end - start) / 86_400_000) + 1
}

function buildTooltipLines(input: {
  currentRange: string
  previousRange: string
  currentValue: string
  previousValue?: string | undefined
  deltaText?: string | undefined
  avgValue?: string | undefined
  previousAvgValue?: string | undefined
  spanDays: number
  previousSpanDays?: number | undefined
  excludedLine?: string | undefined
  t: TranslateNS<'token-usage'>
}): string {
  const {
    currentRange,
    previousRange,
    currentValue,
    previousValue,
    deltaText,
    avgValue,
    previousAvgValue,
    spanDays,
    previousSpanDays,
    excludedLine,
    t,
  } = input
  const unequalSpan = previousSpanDays !== undefined && previousSpanDays >= 1 && previousSpanDays !== spanDays
  const formattedCurRange = unequalSpan
    ? t('stat.compare.rangeWithDays', { range: currentRange, days: String(spanDays) })
    : currentRange
  const formattedPrevRange = unequalSpan
    ? t('stat.compare.rangeWithDays', { range: previousRange, days: String(previousSpanDays) })
    : previousRange
  const lines = [
    t('stat.compare.current', { range: formattedCurRange, value: currentValue }),
  ]
  if (previousValue !== undefined) {
    lines.push(t('stat.compare.previous', { range: formattedPrevRange, value: previousValue }))
  }
  if (deltaText !== undefined) {
    lines.push(t('stat.compare.delta', { delta: deltaText }))
  }
  if (unequalSpan && avgValue !== undefined && previousAvgValue !== undefined) {
    lines.push(t('stat.compare.avgCompare', { current: avgValue, previous: previousAvgValue }))
  } else if (avgValue !== undefined && spanDays >= 2) {
    lines.push(t('stat.compare.avg', { days: String(spanDays), value: avgValue }))
  }
  if (excludedLine !== undefined && excludedLine !== '') {
    lines.push(t('stat.compare.excluded', { text: excludedLine }))
  }
  return lines.join('\n')
}

export function buildOverviewKpiComparisons(input: {
  total: UsageTotals
  totalCost: number
  excludedCost?: number | undefined
  excludedSubline?: string | undefined
  canPlotCost: boolean
  periodComparison?: PeriodComparison | undefined
  view: CurrencyView
  t: TranslateNS<'token-usage'>
}): OverviewKpiComparisons {
  const {
    total,
    totalCost,
    excludedCost,
    excludedSubline,
    canPlotCost,
    periodComparison,
    view,
    t,
  } = input
  if (periodComparison === undefined || periodComparison.spanDays < 1) {
    return {}
  }

  const { currentFrom, currentTo, spanDays, previousFrom, previousTo, previousTotal, previousCost } = periodComparison
  const prevSpanDays = inclusiveDaysBetween(previousFrom, previousTo)
  const unequalSpan = prevSpanDays >= 1 && prevSpanDays !== spanDays
  const curRange = shortRangeLabel(currentFrom, currentTo)
  const prevRange = shortRangeLabel(previousFrom, previousTo)
  const multiDay = spanDays >= 2

  // 1. Requests (neutral delta; daily average when span >= 2)
  const reqDelta = formatDeltaPercent(total.requests, previousTotal.requests)
  const reqAvgNum = Math.round(total.requests / spanDays)
  const prevReqAvgNum = prevSpanDays >= 1 ? Math.round(previousTotal.requests / prevSpanDays) : 0
  const reqAvgText = multiDay ? t('stat.avg.requests', { value: reqAvgNum.toLocaleString() }) : undefined
  const requests: KpiComparisonDisplay | undefined = reqDelta !== null || reqAvgText !== undefined
    ? {
      ...(reqDelta !== null ? { deltaText: reqDelta.text, deltaTone: 'neutral' as const } : {}),
      ...(reqDelta !== null && reqAvgText === undefined ? { prefixVsPrev: true } : {}),
      ...(reqAvgText !== undefined ? { avgText: reqAvgText } : {}),
      tooltip: buildTooltipLines({
        currentRange: curRange,
        previousRange: prevRange,
        currentValue: total.requests.toLocaleString(),
        previousValue: previousTotal.requests > 0 ? previousTotal.requests.toLocaleString() : undefined,
        deltaText: reqDelta?.text,
        avgValue: multiDay || unequalSpan ? reqAvgNum.toLocaleString() : undefined,
        previousAvgValue: unequalSpan && previousTotal.requests > 0 ? prevReqAvgNum.toLocaleString() : undefined,
        spanDays,
        previousSpanDays: prevSpanDays,
        t,
      }),
    }
    : undefined

  // 2. Billed cost (green when spending drops, amber when spending rises;
  //    skip when pricing is unavailable or every billed provider is excluded).
  const allExcluded = totalCost === 0 && (excludedCost ?? 0) > 0
  let cost: KpiComparisonDisplay | undefined
  if (canPlotCost && !allExcluded) {
    const costDelta = previousCost !== undefined ? formatDeltaPercent(totalCost, previousCost) : null
    const costTone: KpiDeltaTone | undefined = costDelta === null
      ? undefined
      : (costDelta.pct < -0.5 ? 'good' : (costDelta.pct > 0.5 ? 'warn' : 'neutral'))
    const avgCostRmb = totalCost / spanDays
    const prevAvgCostRmb = previousCost !== undefined && prevSpanDays >= 1 ? previousCost / prevSpanDays : undefined
    const costAvgText = multiDay ? t('stat.avg.perDay', { value: formatCompactDailyCost(avgCostRmb, view) }) : undefined
    if (costDelta !== null || costAvgText !== undefined) {
      cost = {
        ...(costDelta !== null ? { deltaText: costDelta.text, deltaTone: costTone } : {}),
        ...(costDelta !== null && costAvgText === undefined ? { prefixVsPrev: true } : {}),
        ...(costAvgText !== undefined ? { avgText: costAvgText } : {}),
        tooltip: buildTooltipLines({
          currentRange: curRange,
          previousRange: prevRange,
          currentValue: formatCost(totalCost, view),
          previousValue: previousCost !== undefined && previousCost > 0 ? formatCost(previousCost, view) : undefined,
          deltaText: costDelta?.text,
          avgValue: multiDay || unequalSpan ? formatCost(avgCostRmb, view) : undefined,
          previousAvgValue: unequalSpan && prevAvgCostRmb !== undefined && (previousCost ?? 0) > 0
            ? formatCost(prevAvgCostRmb, view)
            : undefined,
          spanDays,
          previousSpanDays: prevSpanDays,
          excludedLine: excludedSubline,
          t,
        }),
      }
    }
  }

  // 3. Total tokens (neutral delta; daily average when span >= 2)
  const curTokens = totalTokens(total)
  const prevTokens = totalTokens(previousTotal)
  const tokDelta = formatDeltaPercent(curTokens, prevTokens)
  const avgTokens = Math.round(curTokens / spanDays)
  const prevAvgTokens = prevSpanDays >= 1 ? Math.round(prevTokens / prevSpanDays) : 0
  const tokAvgText = multiDay ? t('stat.avg.perDay', { value: formatTokens(avgTokens) }) : undefined
  const tokens: KpiComparisonDisplay | undefined = tokDelta !== null || tokAvgText !== undefined
    ? {
      ...(tokDelta !== null ? { deltaText: tokDelta.text, deltaTone: 'neutral' as const } : {}),
      ...(tokDelta !== null && tokAvgText === undefined ? { prefixVsPrev: true } : {}),
      ...(tokAvgText !== undefined ? { avgText: tokAvgText } : {}),
      tooltip: buildTooltipLines({
        currentRange: curRange,
        previousRange: prevRange,
        currentValue: formatTokens(curTokens),
        previousValue: prevTokens > 0 ? formatTokens(prevTokens) : undefined,
        deltaText: tokDelta?.text,
        avgValue: multiDay || unequalSpan ? formatTokens(avgTokens) : undefined,
        previousAvgValue: unequalSpan && prevTokens > 0 ? formatTokens(prevAvgTokens) : undefined,
        spanDays,
        previousSpanDays: prevSpanDays,
        t,
      }),
    }
    : undefined

  // 4. Cache hit rate (percentage-point delta: green up, amber down; no daily average)
  const curHit = hitRatePercent(total)
  const prevHit = hitRatePercent(previousTotal)
  const hitDelta = formatDeltaPp(curHit, prevHit)
  const hitTone: KpiDeltaTone | undefined = hitDelta === null
    ? undefined
    : (hitDelta.diff > 0.1 ? 'good' : (hitDelta.diff < -0.1 ? 'warn' : 'neutral'))
  const hit: KpiComparisonDisplay | undefined = hitDelta !== null && curHit !== null && prevHit !== null
    ? {
      deltaText: hitDelta.text,
      deltaTone: hitTone,
      prefixVsPrev: true,
      tooltip: buildTooltipLines({
        currentRange: curRange,
        previousRange: prevRange,
        currentValue: `${curHit.toFixed(1)}%`,
        previousValue: `${prevHit.toFixed(1)}%`,
        deltaText: hitDelta.text,
        spanDays,
        previousSpanDays: prevSpanDays,
        t,
      }),
    }
    : undefined

  return { requests, cost, tokens, hit }
}
