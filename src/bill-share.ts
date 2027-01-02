/**
 * Range bill-share aggregation: folds a costed stats summary plus the raw
 * records of the same filter window into the snapshot a share card needs
 * (totals, model shares, daily points, savings, previous-range comparison).
 *
 * The token/cost/daily/model facts come from the already filtered
 * `CostedSummary` so the share card reconciles with the stats page. Only the
 * pricing-derived savings and the project attribution need the raw records.
 *
 * @module token-usage/bill-share
 */

import { maxPeakSlotCost, resolveNodeSlots } from './annual-report.ts'
import { costOf, resolveRate, type PricingContext } from './pricing.ts'
import { sumIntervalsMs, type TimeInterval } from './session-timing.ts'
import { buildLineageIndex, type SessionMetaEntry } from './stats.ts'
import { sessionProjectName } from './stats-query.ts'
import { effectiveModelOf, type UsageRecord } from './usage-record.ts'
import {
  resolveProviderCostMultiplier,
  type BillShareDailyPoint,
  type BillShareModelRow,
  type BillShareSummary,
  type CostedSummary,
  type ExecutionTimingSummary,
  type PeriodCompareMode,
  type UsageTotals,
} from './wire.ts'

/** Inclusive range bounds of a share snapshot. */
export interface BillShareRange {
  from: string
  to: string
}

/** Inputs for {@link computeBillShare}. */
export interface ComputeBillShareInput {
  /** Inclusive local day bounds; both must be real `YYYY-MM-DD` days with `from <= to`. */
  from: string
  to: string
  /** Costed summary for exactly `[from, to]`, already scoped by the active project/model filters. */
  summary: CostedSummary
  /** Raw records behind the same filter window, used for savings pricing. */
  records: readonly UsageRecord[]
  /** Session metadata used to attribute the top project. */
  meta: ReadonlyMap<string, SessionMetaEntry>
  /** Pricing context that produced the summary's costs. */
  pricing: PricingContext
  /** Cost of the equal-length range immediately before `from`, or null when it has no usage. */
  previousCost: number | null
  /** Provider route keys excluded from saved-cost estimates; defaults to none. */
  excludedCostProviders?: ReadonlySet<string>
  /** Custom billing multipliers keyed by provider route key. */
  providerCostMultipliers?: ReadonlyMap<string, number>
  /**
   * Host-authoritative merged wall-clock execution timing across the range's
   * sessions (unioned across concurrent subagents/side chats). When present
   * with positive `wallMs`, replaces naive summed `record.latencyMs`.
   */
  executionTiming?: ExecutionTimingSummary
  /** Clock for `generatedAt`; defaults to the current time. */
  now?: Date
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** Shift a `YYYY-MM-DD` local day key by whole days (UTC arithmetic avoids DST). */
export function shiftDay(day: string, deltaDays: number): string {
  const [year, month, date] = day.split('-').map(Number)
  const dt = new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, (date ?? 1) + deltaDays))
  return `${String(dt.getUTCFullYear()).padStart(4, '0')}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`
}

/** Number of days in the inclusive range, or 0 when either bound is missing or inverted. */
export function daysInclusive(from: string, to: string): number {
  if (from === '' || to === '' || from > to) return 0
  const [fy, fm, fd] = from.split('-').map(Number)
  const [ty, tm, td] = to.split('-').map(Number)
  const start = Date.UTC(fy ?? 1970, (fm ?? 1) - 1, fd ?? 1)
  const end = Date.UTC(ty ?? 1970, (tm ?? 1) - 1, td ?? 1)
  return Math.round((end - start) / 86_400_000) + 1
}

/** Every local day key in the inclusive range, ascending. */
export function eachDay(from: string, to: string): string[] {
  const count = daysInclusive(from, to)
  const days: string[] = []
  for (let i = 0; i < count; i += 1) days.push(shiftDay(from, i))
  return days
}

/** The equal-length range immediately before `[from, to]`. */
export function previousRangeOf(from: string, to: string): BillShareRange {
  return { from: shiftDay(from, -daysInclusive(from, to)), to: shiftDay(from, -1) }
}

/**
 * Resolve the comparison baseline range for `[from, to]` under a comparison
 * alignment strategy:
 * - `'prev-week'`: the full previous Monday–Sunday calendar week preceding
 *   `from`'s week (e.g. WTD Mon–Fri vs. full last week Mon–Sun).
 * - `'prev-month'`: the full previous calendar month (e.g. MTD Dec 1–25 or
 *   Dec 1–31 vs. full Nov 1–30); falls back to contiguous when `[from, to]`
 *   crosses months.
 * - `'contiguous'` (default): equal-length range immediately preceding `from`.
 */
export function comparisonRangeOf(
  from: string,
  to: string,
  mode: PeriodCompareMode = 'contiguous',
): BillShareRange {
  if (mode === 'prev-week') {
    const [fy, fm, fd] = from.split('-').map(Number)
    if (fy !== undefined && fm !== undefined && fd !== undefined) {
      const dowMon = (new Date(Date.UTC(fy, fm - 1, fd)).getUTCDay() + 6) % 7
      const weekMonday = shiftDay(from, -dowMon)
      return { from: shiftDay(weekMonday, -7), to: shiftDay(weekMonday, -1) }
    }
    return { from: shiftDay(from, -7), to: shiftDay(from, -1) }
  }
  if (mode === 'prev-month') {
    const [fy, fm] = from.split('-').map(Number)
    const [ty, tm] = to.split('-').map(Number)
    if (fy !== undefined && fm !== undefined && fy === ty && fm === tm) {
      const prevYear = fm === 1 ? fy - 1 : fy
      const prevMonth = fm === 1 ? 12 : fm - 1
      const prevLastDay = new Date(Date.UTC(prevYear, prevMonth, 0)).getUTCDate()
      const ym = `${String(prevYear).padStart(4, '0')}-${pad2(prevMonth)}`
      return { from: `${ym}-01`, to: `${ym}-${pad2(prevLastDay)}` }
    }
  }
  return previousRangeOf(from, to)
}

function tokenTotal(totals: UsageTotals): number {
  return totals.inputTokens + totals.outputTokens + totals.cacheReadTokens + totals.cacheWriteTokens
}

/**
 * Build one range's bill-share snapshot from the costed summary, raw records,
 * session metadata, and pricing context.
 */
export function computeBillShare(input: ComputeBillShareInput): BillShareSummary {
  const { from, to, summary, records, meta, pricing } = input
  const days = daysInclusive(from, to)
  const total = summary.total
  const totalTokens = tokenTotal(total)
  const servedTokens = total.inputTokens + total.cacheReadTokens + total.cacheWriteTokens
  const cacheHitRate = servedTokens > 0
    ? Math.min(1, Math.max(0, total.cacheReadTokens / servedTokens))
    : 0

  const byDay = new Map(summary.byDay.map(row => [row.day, row]))
  const daily: BillShareDailyPoint[] = eachDay(from, to).map((day) => {
    const row = byDay.get(day)
    const cost = row?.cost ?? 0
    return {
      day,
      requests: row?.totals.requests ?? 0,
      tokens: row === undefined ? 0 : tokenTotal(row.totals),
      cost,
      costShare: summary.totalCost > 0 ? cost / summary.totalCost : 0,
    }
  })
  const peakDay = daily.reduce<BillShareDailyPoint | null>(
    (best, row) => (row.cost > (best?.cost ?? 0) ? row : best),
    null,
  )

  const models: BillShareModelRow[] = summary.byModel
    .map((row) => {
      const tokens = tokenTotal(row.totals)
      return {
        model: row.model,
        requests: row.totals.requests,
        tokens,
        cost: row.cost,
        tokenShare: totalTokens > 0 ? tokens / totalTokens : 0,
        costShare: summary.totalCost > 0 ? row.cost / summary.totalCost : 0,
      }
    })
    .sort((a, b) => b.tokens - a.tokens || b.cost - a.cost || a.model.localeCompare(b.model))
  const topModels = models.slice(0, 5)
  const rest = models.slice(5)
  const otherModels = {
    count: rest.length,
    tokens: rest.reduce((sum, row) => sum + row.tokens, 0),
    cost: rest.reduce((sum, row) => sum + row.cost, 0),
    tokenShare: rest.reduce((sum, row) => sum + row.tokenShare, 0),
    costShare: rest.reduce((sum, row) => sum + row.costShare, 0),
  }

  const parentOf = buildLineageIndex(meta)
  const projectTokens = new Map<string, number>()
  for (const cell of summary.bySession) {
    const name = sessionProjectName(cell.sessionId, parentOf, meta)
    projectTokens.set(name, (projectTokens.get(name) ?? 0) + tokenTotal(cell.totals))
  }
  const topProjectEntry = [...projectTokens.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]
  const topProject = topProjectEntry === undefined
    ? null
    : { name: topProjectEntry[0], share: totalTokens > 0 ? topProjectEntry[1] / totalTokens : 0 }

  let cacheSavedCost = 0
  let offPeakSavedCost = 0
  let offPeakRequests = 0
  let peakRuledRequests = 0
  let hasRecordLatency = false
  const recordLatencyIntervals: TimeInterval[] = []
  let unanchoredLatencyMs = 0
  for (const record of records) {
    if (
      record.failureCode === undefined
      && typeof record.latencyMs === 'number'
      && Number.isFinite(record.latencyMs)
      && record.latencyMs > 0
    ) {
      hasRecordLatency = true
      const settledAt = record.attemptTiming?.settledAt ?? record.time
      const startedAt = record.attemptTiming?.startedAt ?? record.startedAt
      if (Number.isFinite(settledAt)) {
        const spanStart = typeof startedAt === 'number' && Number.isFinite(startedAt) && startedAt < settledAt
          ? startedAt
          : settledAt - record.latencyMs
        if (settledAt > spanStart) {
          recordLatencyIntervals.push([spanStart, settledAt])
        } else {
          unanchoredLatencyMs += record.latencyMs
        }
      } else {
        unanchoredLatencyMs += record.latencyMs
      }
    }
    const usage = record.usage
    if (usage === undefined) continue
    const rawModel = effectiveModelOf(record)
    if (rawModel === '') continue
    const rules = pricing.ratesForModel(rawModel, record.provider)
    if (rules === undefined) continue

    const inputTokens = usage.inputTokens
    const outputTokens = usage.outputTokens
    const cacheReadTokens = usage.cacheReadTokens ?? 0
    const cacheWriteTokens = usage.cacheWriteTokens ?? 0
    const contextTokens = inputTokens + cacheReadTokens + cacheWriteTokens
    const totals: UsageTotals = {
      requests: 1,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
    }
    const resolved = resolveRate(rules, record.time, contextTokens)
    const multiplier = resolveProviderCostMultiplier(record.provider, input.excludedCostProviders, input.providerCostMultipliers)

    const inputPrice = resolved.prices.inputPerMillion
    const cacheReadPrice = resolved.prices.cacheReadPerMillion
    if (cacheReadTokens > 0 && cacheReadPrice !== undefined && inputPrice > cacheReadPrice) {
      if (multiplier > 0) cacheSavedCost += ((cacheReadTokens * (inputPrice - cacheReadPrice)) / 1_000_000) * multiplier
    }

    const slots = resolveNodeSlots(rules, record.time, contextTokens)
    if (slots.length > 0) {
      peakRuledRequests += 1
      if (resolved.key.slot < 0) {
        offPeakRequests += 1
        const peakCost = maxPeakSlotCost(totals, slots)
        const saved = Math.max(0, peakCost - costOf(totals, resolved.prices))
        if (multiplier > 0) offPeakSavedCost += saved * multiplier
      }
    }
  }

  const previousCost = input.previousCost
  const previousCostDelta = previousCost !== null && previousCost > 0
    ? (summary.totalCost - previousCost) / previousCost
    : null
  const hasData = total.requests > 0 || totalTokens > 0

  const mergedRecordLatencyMs = (recordLatencyIntervals.length > 0 ? sumIntervalsMs(recordLatencyIntervals) : 0)
    + unanchoredLatencyMs
  const hostWallMs = input.executionTiming !== undefined
    && Number.isFinite(input.executionTiming.wallMs)
    && input.executionTiming.wallMs > 0
    ? input.executionTiming.wallMs
    : undefined
  const resolvedLatencyMs = hostWallMs !== undefined
    ? hostWallMs
    : hasRecordLatency
      ? mergedRecordLatencyMs
      : (typeof total.perfLatencyMsSum === 'number' && Number.isFinite(total.perfLatencyMsSum) && total.perfLatencyMsSum > 0
          ? total.perfLatencyMsSum
          : 0)

  return {
    from,
    to,
    days,
    generatedAt: (input.now ?? new Date()).getTime(),
    hasData,
    privacy: { anonProject: false, hideCost: false },
    totalCost: summary.totalCost,
    totalTokens,
    totalLatencyMs: resolvedLatencyMs,
    requests: total.requests,
    inputTokens: total.inputTokens,
    outputTokens: total.outputTokens,
    cacheReadTokens: total.cacheReadTokens,
    cacheWriteTokens: total.cacheWriteTokens,
    cacheHitRate,
    cacheSavedCost,
    offPeakSavedCost,
    offPeakShare: peakRuledRequests > 0 ? offPeakRequests / peakRuledRequests : 0,
    previousCost,
    previousCostDelta,
    models,
    topModels,
    otherModels,
    topProject: hasData ? topProject : null,
    daily,
    peakDay: hasData ? peakDay : null,
    activeDays: hasData ? daily.filter(row => row.requests > 0).length : 0,
  }
}
