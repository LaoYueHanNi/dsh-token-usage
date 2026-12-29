/**
 * Public re-exports of the trend-chart helpers, so the test suite and
 * any future module can import them from a single barrel.
 */

export { MAX_BUCKETS, MAX_SEQUENCE_POINTS, bucketSeries, bucketWidth, scaleToSpan, sequenceSeries } from './bucket.ts'
export type { TrendBucket } from './bucket.ts'
export { niceStep, tickValues } from './axis.ts'
export {
  COST_BUCKET_BY_TOKEN, STACK_BUCKET_ORDER, activeCostOf, activeTokensOf, buildChartPoints,
  cumulateSeries, effectiveAverage, hasBucketBreakdown, hasCostBreakdown,
} from './points.ts'
export type { BucketKey, ChartPoint, ChartSeries, CostBucketKey, TemporalChartPoint } from './points.ts'
export { dotRadius, labelIndices, scaleSeries } from './scale.ts'
export type { ScaleResult } from './scale.ts'
export {
  MAX_BAR_WIDTH_PX,
  MIN_BAR_WIDTH_PX,
  MIN_SEGMENT_HEIGHT_PX,
  MIN_SEQUENCE_BARS,
  MIN_SEQUENCE_SLOT_PX,
  STACK_GAP_PX,
  TOP_BAR_RADIUS_PX,
  TOP_SEGMENT_LIFT_PX,
  TOP_SEGMENT_MIN_HEIGHT_PX,
  barColumnOutlinePath,
  barLayout,
  maxSequenceBars,
  roundedBarPath,
  stackedBarSegments,
} from './bars.ts'
export type { BarLayoutResult, StackedSegment } from './bars.ts'
export {
  areaPath,
  gapAfter,
  gapPatchedPoints,
  monotoneSplinePath,
  seriesPath,
  smoothSeriesPath,
  smoothStackedBandPath,
  stackedSplineBandPath,
} from './path.ts'
export type { PathStyle } from './path.ts'
