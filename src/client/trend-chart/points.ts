/**
 * Trend-chart point series: fold the four render-mode inputs (per-day
 * rows, per-hour rows, request-order sequence, time-bucketed request series)
 * into one discriminated-union series with the mode decided at the top.
 * Pure functions, no React.
 *
 * @module token-usage/client/trend-chart/points
 */

import type { AuxKind, RequestAdvisoryMarker, RequestAuxDetail, RequestImageCompressionMarker, RequestPoint, UsageDayRow, UsageHourRow } from '../../wire.ts'
import { daySeries, hourSeries } from '../day.ts'
import type { DayPoint, HourPoint } from '../day.ts'
import { bucketSeries, sequenceSeries } from './bucket.ts'
import type { TrendBucket } from './bucket.ts'

/** The four token bucket field names carried on detailed trend points. */
export type BucketKey = 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'

/** The four cost bucket field names matching {@link BucketKey}. */
export type CostBucketKey = 'inputCost' | 'outputCost' | 'cacheReadCost' | 'cacheWriteCost'

/** Map each token bucket key to its corresponding cost bucket key. */
export const COST_BUCKET_BY_TOKEN: Record<BucketKey, CostBucketKey> = {
  inputTokens: 'inputCost',
  outputTokens: 'outputCost',
  cacheReadTokens: 'cacheReadCost',
  cacheWriteTokens: 'cacheWriteCost',
}

/** Bottom-to-top stacking order for Plan A stacked bars: cacheRead forms the
 * stable base, followed by uncached input, cacheWrite, and output at the tip. */
export const STACK_BUCKET_ORDER: readonly BucketKey[] = [
  'cacheReadTokens',
  'inputTokens',
  'cacheWriteTokens',
  'outputTokens',
]

/** Common point shape shared by equidistant and temporal trend series. */
export interface ChartPoint {
  key: string
  label: string
  full: string
  tokens: number
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  cost?: number
  inputCost?: number
  outputCost?: number
  cacheReadCost?: number
  cacheWriteCost?: number
  peakCost?: number
  peak?: true
  requests?: number
  failures?: number
  compactions?: number
  models?: readonly string[]
  /** True when this bar represents auxiliary bypass call(s) only (visual de-emphasis). */
  isAux?: true
  /** Specific auxiliary kind when every call in this bar shares one kind. */
  auxKind?: AuxKind
  /** Auxiliary call breakdown attached to this point (baseline diamond + tooltip). */
  auxDetails?: readonly RequestAuxDetail[]
  /** Active-compaction advisory markers anchored to this point/bucket (baseline + tooltip). */
  advisories?: readonly RequestAdvisoryMarker[]
  /** First-time request-image compression markers anchored to this point/bucket. */
  imageCompressions?: readonly RequestImageCompressionMarker[]
  /** Calendar day key (`YYYY-MM-DD`) when the bar represents one whole day
   * and can drill into a single-day 24h view. */
  drillDay?: string
}

/** One temporal bucket point carrying wall-time bounds and request count. */
export interface TemporalChartPoint extends ChartPoint {
  time: number
  end: number
  count: number
}

/**
 * The chart series, normalised over the render modes. Equidistant modes
 * (days, hours, request sequence) advance one step per point; temporal mode
 * (request buckets) attaches wall time so the renderer scales each point at
 * its real temporal proportion of the span.
 */
export type ChartSeries =
  | { mode: 'equidistant'; kind?: 'day' | 'hour' | 'sequence'; points: ChartPoint[] }
  | { mode: 'temporal'; kind?: 'temporal'; points: TemporalChartPoint[] }

interface BuildPointsInput {
  rows: readonly UsageDayRow[]
  hours?: readonly UsageHourRow[] | undefined
  requests?: readonly RequestPoint[] | undefined
  sequence?: readonly RequestPoint[] | undefined
  /** Optional viewport-driven bar cap applied only to `sequence` points so
   * narrow containers re-fold consecutive requests instead of squashing bars. */
  maxSequencePoints?: number | undefined
  from?: string | undefined
  to?: string | undefined
}

/** Whether a point carries an explicit four-bucket token breakdown. */
export function hasBucketBreakdown(
  point: Pick<ChartPoint, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>,
): boolean {
  return point.inputTokens !== undefined
    || point.outputTokens !== undefined
    || point.cacheReadTokens !== undefined
    || point.cacheWriteTokens !== undefined
}

/** Whether a point carries an explicit four-bucket cost breakdown. */
export function hasCostBreakdown(
  point: Pick<ChartPoint, 'inputCost' | 'outputCost' | 'cacheReadCost' | 'cacheWriteCost'>,
): boolean {
  return point.inputCost !== undefined
    || point.outputCost !== undefined
    || point.cacheReadCost !== undefined
    || point.cacheWriteCost !== undefined
}

/** Visible token total of one point after excluding any user-hidden buckets.
 * Falls back to `point.tokens` when the point carries no bucket breakdown or
 * nothing is hidden. */
export function activeTokensOf(
  point: Pick<ChartPoint, 'tokens' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>,
  hiddenBuckets?: ReadonlySet<BucketKey>,
): number {
  if (hiddenBuckets === undefined || hiddenBuckets.size === 0 || !hasBucketBreakdown(point)) {
    return point.tokens
  }
  let sum = 0
  for (const key of STACK_BUCKET_ORDER) {
    if (!hiddenBuckets.has(key)) sum += point[key] ?? 0
  }
  return sum
}

/** Visible cost total of one point after excluding any user-hidden buckets.
 * Falls back to `point.cost ?? 0` when the point carries no cost breakdown or
 * nothing is hidden. */
export function activeCostOf(
  point: Pick<ChartPoint, 'cost' | 'inputCost' | 'outputCost' | 'cacheReadCost' | 'cacheWriteCost'>,
  hiddenBuckets?: ReadonlySet<BucketKey>,
): number {
  if (hiddenBuckets === undefined || hiddenBuckets.size === 0 || !hasCostBreakdown(point)) {
    return point.cost ?? 0
  }
  let sum = 0
  for (const key of STACK_BUCKET_ORDER) {
    if (!hiddenBuckets.has(key)) sum += point[COST_BUCKET_BY_TOKEN[key]] ?? 0
  }
  return sum
}

/** Mean over positive (non-idle) interval values; returns null when fewer than
 * two active intervals exist so a lone bar never draws a redundant average line. */
export function effectiveAverage(values: readonly number[]): number | null {
  let sum = 0
  let count = 0
  for (const value of values) {
    if (value > 0) {
      sum += value
      count += 1
    }
  }
  return count >= 2 ? sum / count : null
}

/** Render-mode priority: request sequence outranks temporal request buckets,
 * which outrank per-hour, which outrank per-day. */
export function buildChartPoints(input: BuildPointsInput): ChartSeries | null {
  if (input.sequence !== undefined && input.sequence.length > 0) {
    const seq = input.maxSequencePoints !== undefined && input.sequence.length > input.maxSequencePoints
      ? sequenceSeries(input.sequence, input.maxSequencePoints)
      : input.sequence
    const firstDate = new Date(seq[0]!.time).toDateString()
    const lastDate = new Date(seq[seq.length - 1]!.time).toDateString()
    const crossDay = firstDate !== lastDate
    let seqCursor = 1
    const points: ChartPoint[] = seq.map((point, index) => {
      const span = Math.max(1, point.count ?? 1)
      const startIndex = seqCursor
      const endIndex = seqCursor + span - 1
      seqCursor += span
      const label = span > 1 ? `#${startIndex}–${endIndex}` : `#${startIndex}`
      const stamp = bucketLabel(point.time, crossDay)
      return {
        key: `s${index}`,
        label,
        full: `${label} · ${stamp}`,
        tokens: point.tokens,
        requests: span,
        ...(point.inputTokens !== undefined ? { inputTokens: point.inputTokens } : {}),
        ...(point.outputTokens !== undefined ? { outputTokens: point.outputTokens } : {}),
        ...(point.cacheReadTokens !== undefined ? { cacheReadTokens: point.cacheReadTokens } : {}),
        ...(point.cacheWriteTokens !== undefined ? { cacheWriteTokens: point.cacheWriteTokens } : {}),
        ...(point.cost !== undefined ? { cost: point.cost } : {}),
        ...(point.inputCost !== undefined ? { inputCost: point.inputCost } : {}),
        ...(point.outputCost !== undefined ? { outputCost: point.outputCost } : {}),
        ...(point.cacheReadCost !== undefined ? { cacheReadCost: point.cacheReadCost } : {}),
        ...(point.cacheWriteCost !== undefined ? { cacheWriteCost: point.cacheWriteCost } : {}),
        ...(point.peakCost !== undefined && point.peakCost > 0 ? { peakCost: point.peakCost } : {}),
        ...(point.peak === true ? { peak: true } : {}),
        ...(point.failures !== undefined && point.failures > 0 ? { failures: point.failures } : {}),
        ...(point.compactions !== undefined && point.compactions > 0 ? { compactions: point.compactions } : {}),
        ...(point.models !== undefined && point.models.length > 0 ? { models: point.models } : {}),
        ...(point.isAux === true ? { isAux: true } : {}),
        ...(point.auxKind !== undefined ? { auxKind: point.auxKind } : {}),
        ...(point.auxDetails !== undefined && point.auxDetails.length > 0 ? { auxDetails: point.auxDetails } : {}),
        ...(point.advisories !== undefined && point.advisories.length > 0 ? { advisories: point.advisories } : {}),
        ...(point.imageCompressions !== undefined && point.imageCompressions.length > 0 ? { imageCompressions: point.imageCompressions } : {}),
      }
    })
    return { mode: 'equidistant', kind: 'sequence', points }
  }
  if (input.requests !== undefined && input.requests.length > 0) {
    const buckets = bucketsOf(input.requests)
    if (buckets.length > 0) {
      const firstDate = new Date(buckets[0]!.start).toDateString()
      const lastDate = new Date(buckets[buckets.length - 1]!.start).toDateString()
      const crossDay = firstDate !== lastDate
      return {
        mode: 'temporal',
        kind: 'temporal',
        points: buckets.map((bucket, index) => ({
          key: `b${index}`,
          label: bucketLabel(bucket.start, crossDay),
          full: `${bucketLabel(bucket.start, crossDay)}–${bucketLabel(bucket.end, crossDay)}`,
          tokens: bucket.tokens,
          time: bucket.start,
          end: bucket.end,
          count: bucket.count,
          requests: bucket.count,
          ...(bucket.inputTokens !== undefined ? { inputTokens: bucket.inputTokens } : {}),
          ...(bucket.outputTokens !== undefined ? { outputTokens: bucket.outputTokens } : {}),
          ...(bucket.cacheReadTokens !== undefined ? { cacheReadTokens: bucket.cacheReadTokens } : {}),
          ...(bucket.cacheWriteTokens !== undefined ? { cacheWriteTokens: bucket.cacheWriteTokens } : {}),
          ...(bucket.cost !== undefined ? { cost: bucket.cost } : {}),
          ...(bucket.inputCost !== undefined ? { inputCost: bucket.inputCost } : {}),
          ...(bucket.outputCost !== undefined ? { outputCost: bucket.outputCost } : {}),
          ...(bucket.cacheReadCost !== undefined ? { cacheReadCost: bucket.cacheReadCost } : {}),
          ...(bucket.cacheWriteCost !== undefined ? { cacheWriteCost: bucket.cacheWriteCost } : {}),
          ...(bucket.peakCost !== undefined && bucket.peakCost > 0 ? { peakCost: bucket.peakCost } : {}),
          ...(bucket.peak === true ? { peak: true } : {}),
          ...(bucket.failures !== undefined && bucket.failures > 0 ? { failures: bucket.failures } : {}),
          ...(bucket.compactions !== undefined && bucket.compactions > 0 ? { compactions: bucket.compactions } : {}),
          ...(bucket.models !== undefined && bucket.models.length > 0 ? { models: bucket.models } : {}),
          ...(bucket.isAux === true ? { isAux: true } : {}),
          ...(bucket.auxKind !== undefined ? { auxKind: bucket.auxKind } : {}),
          ...(bucket.auxDetails !== undefined && bucket.auxDetails.length > 0 ? { auxDetails: bucket.auxDetails } : {}),
          ...(bucket.advisories !== undefined && bucket.advisories.length > 0 ? { advisories: bucket.advisories } : {}),
          ...(bucket.imageCompressions !== undefined && bucket.imageCompressions.length > 0 ? { imageCompressions: bucket.imageCompressions } : {}),
        })),
      }
    }
  }
  if (input.hours !== undefined) {
    const points = hourSeries(input.hours, input.from, input.to)
    if (points.length > 0) {
      return { mode: 'equidistant', kind: 'hour', points: points.map(hourToPoint) }
    }
  }
  const points = daySeries(input.rows, input.from, input.to)
  if (points.length > 0) {
    return { mode: 'equidistant', kind: 'day', points: points.map(dayToPoint) }
  }
  return null
}

/**
 * The cumulative view of a series: every point's `tokens`, four buckets, and
 * `cost` (when present) replaced by the running prefix sum up to that point,
 * so the chart reads as a monotonic rise. Orthogonal to the mode — all input
 * shapes are time-ascending, so a plain forward fold is order-correct.
 * @param series - the series from {@link buildChartPoints}.
 * @returns a new series of the same mode and shape.
 */
export function cumulateSeries(series: ChartSeries): ChartSeries {
  let runningTokens = 0
  let runningInput = 0
  let runningOutput = 0
  let runningCacheRead = 0
  let runningCacheWrite = 0
  let runningCost = 0
  let runningInputCost = 0
  let runningOutputCost = 0
  let runningCacheReadCost = 0
  let runningCacheWriteCost = 0
  let runningPeakCost = 0
  const hasBuckets = series.points.some(hasBucketBreakdown)
  const hasCost = series.points.some(point => point.cost !== undefined)
  const hasCostBuckets = series.points.some(hasCostBreakdown)
  const hasPeakCost = series.points.some(point => (point.peakCost ?? 0) > 0)
  const fold = <T extends ChartPoint>(points: readonly T[]): T[] =>
    points.map(point => {
      runningTokens += point.tokens
      runningInput += point.inputTokens ?? 0
      runningOutput += point.outputTokens ?? 0
      runningCacheRead += point.cacheReadTokens ?? 0
      runningCacheWrite += point.cacheWriteTokens ?? 0
      runningCost += point.cost ?? 0
      runningInputCost += point.inputCost ?? 0
      runningOutputCost += point.outputCost ?? 0
      runningCacheReadCost += point.cacheReadCost ?? 0
      runningCacheWriteCost += point.cacheWriteCost ?? 0
      runningPeakCost += point.peakCost ?? 0
      return {
        ...point,
        tokens: runningTokens,
        ...(hasBuckets
          ? {
              inputTokens: runningInput,
              outputTokens: runningOutput,
              cacheReadTokens: runningCacheRead,
              cacheWriteTokens: runningCacheWrite,
            }
          : {}),
        ...(hasCost ? { cost: runningCost } : {}),
        ...(hasCostBuckets
          ? {
              inputCost: runningInputCost,
              outputCost: runningOutputCost,
              cacheReadCost: runningCacheReadCost,
              cacheWriteCost: runningCacheWriteCost,
            }
          : {}),
        ...(hasPeakCost && runningPeakCost > 0 ? { peakCost: runningPeakCost } : {}),
      }
    })
  if (series.mode === 'equidistant') {
    return { mode: 'equidistant', ...(series.kind !== undefined ? { kind: series.kind } : {}), points: fold(series.points) }
  }
  return { mode: 'temporal', ...(series.kind !== undefined ? { kind: series.kind } : {}), points: fold(series.points) }
}

/** A series that already carries `count` (the host's `fields=session`
 * downsample) is plotted as-is; a raw per-request series is folded here. */
function bucketsOf(requests: readonly RequestPoint[]): TrendBucket[] {
  if (requests[0]?.count !== undefined) {
    return requests.map(point => ({
      start: point.time,
      end: point.end ?? point.time,
      tokens: point.tokens,
      count: point.count ?? 1,
      ...(point.inputTokens !== undefined ? { inputTokens: point.inputTokens } : {}),
      ...(point.outputTokens !== undefined ? { outputTokens: point.outputTokens } : {}),
      ...(point.cacheReadTokens !== undefined ? { cacheReadTokens: point.cacheReadTokens } : {}),
      ...(point.cacheWriteTokens !== undefined ? { cacheWriteTokens: point.cacheWriteTokens } : {}),
      ...(point.cost !== undefined ? { cost: point.cost } : {}),
      ...(point.inputCost !== undefined ? { inputCost: point.inputCost } : {}),
      ...(point.outputCost !== undefined ? { outputCost: point.outputCost } : {}),
      ...(point.cacheReadCost !== undefined ? { cacheReadCost: point.cacheReadCost } : {}),
      ...(point.cacheWriteCost !== undefined ? { cacheWriteCost: point.cacheWriteCost } : {}),
      ...(point.peakCost !== undefined && point.peakCost > 0 ? { peakCost: point.peakCost } : {}),
      ...(point.peak === true ? { peak: true } : {}),
      ...(point.failures !== undefined && point.failures > 0 ? { failures: point.failures } : {}),
      ...(point.compactions !== undefined && point.compactions > 0 ? { compactions: point.compactions } : {}),
      ...(point.models !== undefined && point.models.length > 0 ? { models: [...point.models] } : {}),
      ...(point.isAux === true ? { isAux: true } : {}),
      ...(point.auxKind !== undefined ? { auxKind: point.auxKind } : {}),
      ...(point.auxDetails !== undefined && point.auxDetails.length > 0 ? { auxDetails: [...point.auxDetails] } : {}),
      ...(point.advisories !== undefined && point.advisories.length > 0 ? { advisories: [...point.advisories] } : {}),
      ...(point.imageCompressions !== undefined && point.imageCompressions.length > 0 ? { imageCompressions: [...point.imageCompressions] } : {}),
    }))
  }
  return bucketSeries(requests)
}

function dayToPoint(point: DayPoint): ChartPoint {
  return {
    key: point.day,
    label: point.day.slice(5),
    full: point.day,
    tokens: point.tokens,
    inputTokens: point.inputTokens,
    outputTokens: point.outputTokens,
    cacheReadTokens: point.cacheReadTokens,
    cacheWriteTokens: point.cacheWriteTokens,
    requests: point.requests,
    ...(point.failures > 0 ? { failures: point.failures } : {}),
    ...(point.compactions > 0 ? { compactions: point.compactions } : {}),
    ...(point.cost !== undefined ? { cost: point.cost } : {}),
    ...(point.inputCost !== undefined ? { inputCost: point.inputCost } : {}),
    ...(point.outputCost !== undefined ? { outputCost: point.outputCost } : {}),
    ...(point.cacheReadCost !== undefined ? { cacheReadCost: point.cacheReadCost } : {}),
    ...(point.cacheWriteCost !== undefined ? { cacheWriteCost: point.cacheWriteCost } : {}),
    ...(point.peakCost !== undefined && point.peakCost > 0 ? { peakCost: point.peakCost } : {}),
    drillDay: point.day,
  }
}

function hourToPoint(point: HourPoint): ChartPoint {
  return {
    key: point.hour,
    label: `${point.hour.slice(11)}:00`,
    full: `${point.hour.slice(0, 10)} ${point.hour.slice(11)}:00`,
    tokens: point.tokens,
    inputTokens: point.inputTokens,
    outputTokens: point.outputTokens,
    cacheReadTokens: point.cacheReadTokens,
    cacheWriteTokens: point.cacheWriteTokens,
    requests: point.requests,
    ...(point.failures > 0 ? { failures: point.failures } : {}),
    ...(point.compactions > 0 ? { compactions: point.compactions } : {}),
    ...(point.cost !== undefined ? { cost: point.cost } : {}),
    ...(point.inputCost !== undefined ? { inputCost: point.inputCost } : {}),
    ...(point.outputCost !== undefined ? { outputCost: point.outputCost } : {}),
    ...(point.cacheReadCost !== undefined ? { cacheReadCost: point.cacheReadCost } : {}),
    ...(point.cacheWriteCost !== undefined ? { cacheWriteCost: point.cacheWriteCost } : {}),
    ...(point.peakCost !== undefined && point.peakCost > 0 ? { peakCost: point.peakCost } : {}),
    ...(point.models.length > 0 ? { models: point.models } : {}),
  }
}

/** Zero-padded HH:mm of one wall time, local-time. */
function clockOf(time: number): string {
  const d = new Date(time)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** The x-axis label of one bucket start: HH:mm within one day,
 * MM-DD HH:mm once the session crosses midnight. */
function bucketLabel(time: number, crossDay: boolean): string {
  if (!crossDay) return clockOf(time)
  const d = new Date(time)
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${clockOf(time)}`
}
