/**
 * Pure geometry helpers for Plan A interval stacked bars: bar center layout,
 * bar width sizing, rounded-segment SVG paths, whole-column top-cap outlines,
 * and four-bucket vertical stacking with breathing gaps. Pure functions, no
 * React, no I/O.
 *
 * @module token-usage/client/trend-chart/bars
 */

import type { BucketKey, ChartPoint, ChartSeries } from './points.ts'
import { COST_BUCKET_BY_TOKEN, hasBucketBreakdown, hasCostBreakdown, STACK_BUCKET_ORDER } from './points.ts'
import { scaleToSpan } from './bucket.ts'

/** Pixel breathing gap between stacked segments of one bar. */
export const STACK_GAP_PX = 1.2

/** Floor height for any non-zero stacked segment so small buckets (such as
 * output tokens under heavy cache read) remain visibly readable. */
export const MIN_SEGMENT_HEIGHT_PX = 1.8

/** Extra drawn pixels granted to the topmost visible segment below
 * {@link MIN_SEGMENT_HEIGHT_PX}, so its colour cap stays visible under the
 * whole-column rounded top. */
export const TOP_SEGMENT_LIFT_PX = 1

/** Minimum drawn height of the topmost visible segment. */
export const TOP_SEGMENT_MIN_HEIGHT_PX = MIN_SEGMENT_HEIGHT_PX + TOP_SEGMENT_LIFT_PX

/** Whole-column top-corner radius; clamped to half the bar width when drawn. */
export const TOP_BAR_RADIUS_PX = 3

/** Hard floor for any segment after vertical scaling. */
const MIN_DRAWN_SEGMENT_HEIGHT_PX = 1.2

/** Minimum bar width for comfortable rounded stacked-bar readability. */
export const MIN_BAR_WIDTH_PX = 6

/** Maximum bar width so very short sessions (2–5 calls) never render bloated blocks. */
export const MAX_BAR_WIDTH_PX = 28

/** Minimum slot width per request-sequence bar (`6px` bar + `4px` gap). */
export const MIN_SEQUENCE_SLOT_PX = 10

/** Minimum number of bars retained even in ultra-narrow containers. */
export const MIN_SEQUENCE_BARS = 8

/**
 * Maximum number of request-sequence bars that fit comfortably inside
 * `innerWidth` without squeezing bars below {@link MIN_BAR_WIDTH_PX}.
 */
export function maxSequenceBars(innerWidth: number): number {
  return Math.max(MIN_SEQUENCE_BARS, Math.floor(Math.max(0, innerWidth) / MIN_SEQUENCE_SLOT_PX))
}

/** Computed horizontal bar geometry in absolute SVG viewBox coordinates. */
export interface BarLayoutResult {
  /** Center x of every bar, kept safely inside `[leftEdge, rightEdge]`. */
  xs: number[]
  /** Width of each bar in SVG units. */
  barWidth: number
  /** Width of one hover highlight column around the active bar. */
  colWidth: number
  /** Plottable width (`rightEdge - leftEdge`). */
  innerWidth: number
}

/** One rendered segment of a stacked bar. */
export interface StackedSegment {
  /** Bucket key, peak/off-peak cost slice, or `'total'` for a single-colour bar. */
  key: BucketKey | 'total' | 'costPeak' | 'costOffPeak'
  /** SVG path `d` string for this rounded bar segment. */
  path: string
  /** Numeric value represented by this segment. */
  value: number
  /** SVG y coordinate of this segment's top edge. */
  y: number
  /** Drawn height of this segment in SVG pixels. */
  height: number
}

/**
 * Compute bar centers and widths for an interval bar chart. Equidistant
 * series center each bar inside its own equal slot (`leftEdge + slot * (i + 0.5)`),
 * so first and last bars never clip against the y-axis or right edge. Temporal
 * series center each bar at its bucket's real time midpoint inset by half a bar
 * width so endpoints stay cleanly inside the canvas.
 */
export function barLayout(series: ChartSeries, leftEdge: number, rightEdge: number): BarLayoutResult {
  const innerWidth = Math.max(1, rightEdge - leftEdge)
  const count = series.points.length
  if (count === 0) {
    return { xs: [], barWidth: 12, colWidth: 20, innerWidth }
  }
  if (series.mode === 'equidistant') {
    const slot = innerWidth / count
    const minWidth = Math.min(MIN_BAR_WIDTH_PX, slot * 0.78)
    const barWidth = Math.max(minWidth, Math.min(MAX_BAR_WIDTH_PX, slot * 0.62))
    const colWidth = Math.max(barWidth + 6, Math.min(slot * 0.9, 44))
    const xs = series.points.map((_, index) => leftEdge + slot * (index + 0.5))
    return { xs, barWidth, colWidth, innerWidth }
  }
  const temporal = series.points
  const first = temporal[0]!.time
  const lastEnd = Math.max(
    temporal[temporal.length - 1]!.end,
    temporal[temporal.length - 1]!.time,
  )
  if (count === 1 || lastEnd <= first) {
    const barWidth = Math.max(12, Math.min(28, innerWidth * 0.08))
    const mid = (leftEdge + rightEdge) / 2
    return {
      xs: temporal.map(() => mid),
      barWidth,
      colWidth: barWidth + 10,
      innerWidth,
    }
  }
  // Inset the temporal domain by half a provisional bar width so first/last bars
  // sit comfortably inside the plotting area without clipping.
  const bucketSpan = Math.max(temporal[0]!.end - temporal[0]!.time, 1)
  const rawBucketPx = (bucketSpan / (lastEnd - first)) * innerWidth
  const barWidth = Math.max(7, Math.min(26, rawBucketPx * 0.68))
  const pad = Math.min(barWidth / 2 + 2, innerWidth / 4)
  const usable = Math.max(1, innerWidth - pad * 2)
  const xs = temporal.map(point => {
    const mid = point.end > point.time ? (point.time + point.end) / 2 : point.time
    return leftEdge + pad + scaleToSpan(first, lastEnd, mid, usable)
  })
  // Prevent bar overlap when temporal points cluster tightly.
  let minGap = Infinity
  for (let i = 1; i < xs.length; i += 1) {
    const gap = xs[i]! - xs[i - 1]!
    if (gap > 0 && gap < minGap) minGap = gap
  }
  const safeBarWidth = Number.isFinite(minGap)
    ? Math.max(3, Math.min(barWidth, minGap * 0.78))
    : barWidth
  const colWidth = Math.max(safeBarWidth + 6, Math.min(safeBarWidth + 14, Number.isFinite(minGap) ? minGap * 0.92 : 36))
  return { xs, barWidth: safeBarWidth, colWidth, innerWidth }
}

/**
 * Build an SVG path `d` for a rectangle with independent top and bottom corner
 * radii, clamping radii safely when the bar is very short or narrow.
 */
export function roundedBarPath(
  x: number,
  y: number,
  width: number,
  height: number,
  rTop: number,
  rBottom: number,
): string {
  if (width <= 0 || height <= 0) return ''
  const rt = Math.max(0, Math.min(rTop, width / 2, height / 2))
  const rb = Math.max(0, Math.min(rBottom, width / 2, height / 2))
  const x1 = x + width
  const y1 = y + height
  return [
    `M${(x + rt).toFixed(1)},${y.toFixed(1)}`,
    `H${(x1 - rt).toFixed(1)}`,
    `Q${x1.toFixed(1)},${y.toFixed(1)} ${x1.toFixed(1)},${(y + rt).toFixed(1)}`,
    `V${(y1 - rb).toFixed(1)}`,
    `Q${x1.toFixed(1)},${y1.toFixed(1)} ${(x1 - rb).toFixed(1)},${y1.toFixed(1)}`,
    `H${(x + rb).toFixed(1)}`,
    `Q${x.toFixed(1)},${y1.toFixed(1)} ${x.toFixed(1)},${(y1 - rb).toFixed(1)}`,
    `V${(y + rt).toFixed(1)}`,
    `Q${x.toFixed(1)},${y.toFixed(1)} ${(x + rt).toFixed(1)},${y.toFixed(1)}`,
    'Z',
  ].join(' ')
}

/**
 * Raise the topmost drawn segment to at least {@link TOP_SEGMENT_MIN_HEIGHT_PX}
 * by shaving the same number of pixels off the segments below it, proportional
 * to their slack above the draw floor, so the column keeps its total height.
 */
function liftTopSegment(drawHeights: number[]): void {
  const topIndex = drawHeights.length - 1
  if (topIndex <= 0) return
  const topHeight = drawHeights[topIndex]!
  const deficit = TOP_SEGMENT_MIN_HEIGHT_PX - topHeight
  if (deficit <= 0) return
  const slack = drawHeights
    .slice(0, topIndex)
    .map(h => Math.max(0, h - MIN_DRAWN_SEGMENT_HEIGHT_PX))
  const totalSlack = slack.reduce((sum, h) => sum + h, 0)
  if (totalSlack <= 0) return
  const take = Math.min(deficit, totalSlack)
  for (let i = 0; i < topIndex; i += 1) {
    drawHeights[i] = drawHeights[i]! - take * (slack[i]! / totalSlack)
  }
  drawHeights[topIndex] = topHeight + take
}

/** Stack pre-filtered non-zero buckets bottom-to-top with shared vertical geometry. */
function stackActiveSegments(input: {
  active: readonly { key: StackedSegment['key']; value: number }[]
  x: number
  width: number
  yZero: number
  innerHeight: number
  top: number
}): StackedSegment[] {
  const { active, x, width, yZero, innerHeight, top } = input
  if (active.length === 0) return []

  const topRadius = Math.min(width / 2, TOP_BAR_RADIUS_PX)
  const gapTotal = STACK_GAP_PX * (active.length - 1)
  const rawHeights = active.map(seg => Math.max((seg.value / top) * innerHeight, MIN_SEGMENT_HEIGHT_PX))
  const totalRaw = rawHeights.reduce((sum, h) => sum + h, 0)
  const available = Math.max(1, innerHeight - gapTotal)
  const scale = totalRaw > available ? available / totalRaw : 1
  const drawHeights = rawHeights.map(h => Math.max(MIN_DRAWN_SEGMENT_HEIGHT_PX, h * scale))
  liftTopSegment(drawHeights)

  const out: StackedSegment[] = []
  let cursorY = yZero
  for (let i = 0; i < active.length; i += 1) {
    const seg = active[i]!
    const drawH = drawHeights[i]!
    const segY = cursorY - drawH
    const isTop = i === active.length - 1
    out.push({
      key: seg.key,
      value: seg.value,
      y: segY,
      height: drawH,
      path: roundedBarPath(x, segY, width, drawH, isTop ? topRadius : 1, 1),
    })
    cursorY = segY - STACK_GAP_PX
  }
  return out
}

/** Stack visible non-zero buckets bottom-to-top using a shared vertical geometry. */
function buildBucketStackedSegments(input: {
  x: number
  width: number
  yZero: number
  innerHeight: number
  top: number
  hiddenBuckets?: ReadonlySet<BucketKey> | undefined
  valueOf: (key: BucketKey) => number
}): StackedSegment[] {
  const { hiddenBuckets, valueOf } = input
  const active: { key: BucketKey; value: number }[] = []
  for (const key of STACK_BUCKET_ORDER) {
    if (hiddenBuckets?.has(key) === true) continue
    const value = valueOf(key)
    if (value > 0) active.push({ key, value })
  }
  return stackActiveSegments({
    active,
    x: input.x,
    width: input.width,
    yZero: input.yZero,
    innerHeight: input.innerHeight,
    top: input.top,
  })
}

/**
 * Compute stacked bar segments for one point in Plan A style.
 * - Points carrying a four-bucket breakdown (tokens or costs) stack visible
 *   non-zero buckets bottom-to-top (`cacheRead → input → cacheWrite → output`).
 * - Legacy points without a four-bucket breakdown fall back to a single
 *   `'total'` segment (or peak/off-peak cost split when `splitPeakCost` is on).
 */
export function stackedBarSegments(input: {
  point: ChartPoint
  metric: 'tokens' | 'cost'
  x: number
  width: number
  yZero: number
  innerHeight: number
  top: number
  hiddenBuckets?: ReadonlySet<BucketKey> | undefined
  /** When true under `metric === 'cost'` without four-bucket costs, splits
   * each bar into off-peak (bottom) and peak (top) segments. */
  splitPeakCost?: boolean | undefined
}): StackedSegment[] {
  const { point, metric, x, width, yZero, innerHeight, top, hiddenBuckets, splitPeakCost } = input
  if (top <= 0 || innerHeight <= 0 || width <= 0) return []
  const topRadius = Math.min(width / 2, TOP_BAR_RADIUS_PX)

  if (metric === 'cost') {
    if (hasCostBreakdown(point)) {
      return buildBucketStackedSegments({
        x,
        width,
        yZero,
        innerHeight,
        top,
        hiddenBuckets,
        valueOf: key => point[COST_BUCKET_BY_TOKEN[key]] ?? 0,
      })
    }
    const value = point.cost ?? 0
    if (value <= 0) return []
    if (splitPeakCost === true) {
      const peak = Math.min(value, Math.max(0, point.peakCost ?? 0))
      const offPeak = Math.max(0, value - peak)
      const eps = 1e-12
      const slices: { key: 'costOffPeak' | 'costPeak'; value: number }[] = []
      if (offPeak > eps) slices.push({ key: 'costOffPeak', value: offPeak })
      if (peak > eps) slices.push({ key: 'costPeak', value: peak })
      if (slices.length === 1) {
        const only = slices[0]!
        const rawH = (only.value / top) * innerHeight
        const height = Math.min(innerHeight, Math.max(rawH, MIN_SEGMENT_HEIGHT_PX))
        return [{
          key: only.key,
          value: only.value,
          y: yZero - height,
          height,
          path: roundedBarPath(x, yZero - height, width, height, topRadius, 1),
        }]
      }
      if (slices.length === 2) {
        return stackActiveSegments({ active: slices, x, width, yZero, innerHeight, top })
      }
    }
    const rawH = (value / top) * innerHeight
    const height = Math.min(innerHeight, Math.max(rawH, MIN_SEGMENT_HEIGHT_PX))
    return [{
      key: 'total',
      value,
      y: yZero - height,
      height,
      path: roundedBarPath(x, yZero - height, width, height, topRadius, 1),
    }]
  }

  if (!hasBucketBreakdown(point)) {
    const value = point.tokens
    if (value <= 0) return []
    const rawH = (value / top) * innerHeight
    const height = Math.min(innerHeight, Math.max(rawH, MIN_SEGMENT_HEIGHT_PX))
    return [{
      key: 'total',
      value,
      y: yZero - height,
      height,
      path: roundedBarPath(x, yZero - height, width, height, topRadius, 1),
    }]
  }

  return buildBucketStackedSegments({
    x,
    width,
    yZero,
    innerHeight,
    top,
    hiddenBuckets,
    valueOf: key => point[key] ?? 0,
  })
}

/**
 * Build the full-column outline path used to clip the rounded top cap.
 *
 * The corner radius depends only on the bar width (clamped to half of it),
 * never on the topmost segment's height, so the arc extends downward across
 * thin top segments instead of collapsing into square corners.
 */
export function barColumnOutlinePath(input: {
  segments: readonly StackedSegment[]
  x: number
  width: number
  yZero: number
}): string {
  const { segments, x, width, yZero } = input
  const top = segments[segments.length - 1]
  if (top === undefined) return ''
  const height = yZero - top.y
  if (height <= 0) return ''
  return roundedBarPath(x, top.y, width, height, TOP_BAR_RADIUS_PX, 1)
}
