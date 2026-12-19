/**
 * Request-series time bucketing shared by the host stats route (wire
 * downsample) and the conversation-view chart. Pure functions, no React,
 * no I/O — the client bundle can inline this module.
 *
 * @module token-usage/trend-bucket
 */

import type { AuxKind, RequestAdvisoryMarker, RequestAuxDetail, RequestImageCompressionMarker, RequestPoint } from './wire.ts'

/** One time bucket of the request-mode trend: requests folded by time span. */
export interface TrendBucket {
  /** Bucket start, wall time. */
  start: number
  /** Bucket end (exclusive). */
  end: number
  /** Summed token totals of the requests inside the bucket. */
  tokens: number
  /** Requests folded into the bucket. */
  count: number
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
  failures?: number
  compactions?: number
  models?: string[]
  isAux?: true
  auxKind?: AuxKind
  auxDetails?: RequestAuxDetail[]
  advisories?: RequestAdvisoryMarker[]
  imageCompressions?: RequestImageCompressionMarker[]
}

/**
 * Bucket widths tried from fine to coarse (ms); the first whose bucket count
 * stays at or under {@link MAX_BUCKETS} wins, so a short session gets
 * fine-grained 5-second buckets and a multi-day session one per several
 * hours — always within the render cap.
 */
const BUCKET_STEPS_MS = [
  5_000, 15_000, 60_000, 300_000, 900_000,
  3_600_000, 10_800_000, 21_600_000, 43_200_000, 86_400_000,
] as const

/** Render / wire cap: the request trend never draws more points than this. */
export const MAX_BUCKETS = 60

/** Render / wire cap for the request-sequence mode (equidistant invocation order). */
export const MAX_SEQUENCE_POINTS = 160

/** The bucket width for one span: the finest step whose count fits the cap. */
export function bucketWidth(spanMs: number): number {
  for (const step of BUCKET_STEPS_MS) {
    if (Math.ceil(spanMs / step) <= MAX_BUCKETS) return step
  }
  // Beyond the coarsest step (multi-month sessions): keep the cap by
  // aligning a custom width up to the next whole hour.
  return Math.ceil(spanMs / MAX_BUCKETS / 3_600_000) * 3_600_000
}

/** Merge auxiliary call summaries by {@link AuxKind} in first-seen order. */
export function mergeAuxDetails(
  target: RequestAuxDetail[] | undefined,
  incoming: readonly RequestAuxDetail[] | undefined,
): RequestAuxDetail[] | undefined {
  if (incoming === undefined || incoming.length === 0) return target
  const out = target ?? []
  for (const item of incoming) {
    const existing = out.find(entry => entry.kind === item.kind)
    if (existing === undefined) {
      out.push({
        kind: item.kind,
        count: item.count,
        tokens: item.tokens,
        ...(item.cost !== undefined ? { cost: item.cost } : {}),
      })
    } else {
      existing.count += item.count
      existing.tokens += item.tokens
      if (item.cost !== undefined) {
        existing.cost = (existing.cost ?? 0) + item.cost
      }
    }
  }
  return out
}

/** Merge advisory markers in chronological order, deduplicating by advisory `id`. */
export function mergeAdvisoryMarkers(
  target: RequestAdvisoryMarker[] | undefined,
  incoming: readonly RequestAdvisoryMarker[] | undefined,
): RequestAdvisoryMarker[] | undefined {
  if (incoming === undefined || incoming.length === 0) return target
  const out = target ?? []
  const seen = new Set(out.map(item => item.id))
  for (const item of incoming) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    out.push({ ...item })
  }
  return out
}

/** Merge first-time image compression markers, deduplicating by `attachmentId`. */
export function mergeImageCompressionMarkers(
  target: RequestImageCompressionMarker[] | undefined,
  incoming: readonly RequestImageCompressionMarker[] | undefined,
): RequestImageCompressionMarker[] | undefined {
  if (incoming === undefined || incoming.length === 0) return target
  const out = target ?? []
  const seen = new Set(out.map(item => item.attachmentId))
  for (const item of incoming) {
    if (seen.has(item.attachmentId)) continue
    seen.add(item.attachmentId)
    out.push({ ...item })
  }
  return out
}

/** Merge optional detail fields from a RequestPoint into a mutable target. */
function mergeDetails(target: {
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
  failures?: number
  compactions?: number
  models?: string[]
  isAux?: true
  auxKind?: AuxKind
  auxDetails?: RequestAuxDetail[]
  advisories?: RequestAdvisoryMarker[]
  imageCompressions?: RequestImageCompressionMarker[]
}, source: RequestPoint, isFirst: boolean): void {
  if (
    source.inputTokens !== undefined
    || source.outputTokens !== undefined
    || source.cacheReadTokens !== undefined
    || source.cacheWriteTokens !== undefined
  ) {
    target.inputTokens = (target.inputTokens ?? 0) + (source.inputTokens ?? 0)
    target.outputTokens = (target.outputTokens ?? 0) + (source.outputTokens ?? 0)
    target.cacheReadTokens = (target.cacheReadTokens ?? 0) + (source.cacheReadTokens ?? 0)
    target.cacheWriteTokens = (target.cacheWriteTokens ?? 0) + (source.cacheWriteTokens ?? 0)
  }
  if (source.cost !== undefined) {
    target.cost = (target.cost ?? 0) + source.cost
  }
  if (
    source.inputCost !== undefined
    || source.outputCost !== undefined
    || source.cacheReadCost !== undefined
    || source.cacheWriteCost !== undefined
  ) {
    target.inputCost = (target.inputCost ?? 0) + (source.inputCost ?? 0)
    target.outputCost = (target.outputCost ?? 0) + (source.outputCost ?? 0)
    target.cacheReadCost = (target.cacheReadCost ?? 0) + (source.cacheReadCost ?? 0)
    target.cacheWriteCost = (target.cacheWriteCost ?? 0) + (source.cacheWriteCost ?? 0)
  }
  if (source.peakCost !== undefined && source.peakCost > 0) {
    target.peakCost = (target.peakCost ?? 0) + source.peakCost
  }
  if (source.failures !== undefined && source.failures > 0) {
    target.failures = (target.failures ?? 0) + source.failures
  }
  if (source.compactions !== undefined && source.compactions > 0) {
    target.compactions = (target.compactions ?? 0) + source.compactions
  }
  if (source.models !== undefined && source.models.length > 0) {
    const list = target.models ?? []
    for (const model of source.models) {
      if (model !== '' && !list.includes(model)) list.push(model)
    }
    if (list.length > 0) target.models = list
  }
  if (isFirst) {
    if (source.isAux === true) target.isAux = true
    if (source.auxKind !== undefined) target.auxKind = source.auxKind
    if (source.peak === true) target.peak = true
  } else {
    if (source.isAux !== true) delete target.isAux
    if (target.auxKind !== source.auxKind) delete target.auxKind
    if (source.peak !== true) delete target.peak
  }
  const mergedAux = mergeAuxDetails(target.auxDetails, source.auxDetails)
  if (mergedAux !== undefined && mergedAux.length > 0) {
    target.auxDetails = mergedAux
  }
  const mergedAdv = mergeAdvisoryMarkers(target.advisories, source.advisories)
  if (mergedAdv !== undefined && mergedAdv.length > 0) {
    target.advisories = mergedAdv
  }
  const mergedImg = mergeImageCompressionMarkers(target.imageCompressions, source.imageCompressions)
  if (mergedImg !== undefined && mergedImg.length > 0) {
    target.imageCompressions = mergedImg
  }
}

/**
 * Fold a request series into uniformly sized time buckets spanning the
 * series' own first-to-last window. The axis starts at the series' first
 * record, ends at its latest, and the middle is evenly divided — the chart
 * shows the trend over TIME, not one point per request. Buckets align to
 * the window's first record, not to wall-clock round hours.
 *
 * Implementation note: the buckets are tracked in a `Map` keyed by their
 * 0-based index, not in a sparse array. A multi-month session could
 * otherwise blow past V8's sparse-array bounds (the indices approach
 * `spanMs / 5_000` which is unbounded); the Map collapses absent keys
 * cleanly.
 *
 * @param requests - the per-request series, time-ascending.
 * @returns the buckets in time order (empty for an empty series; only
 * buckets holding at least one request are emitted).
 */
export function bucketSeries(requests: readonly RequestPoint[]): TrendBucket[] {
  if (requests.length === 0) return []
  const first = requests[0]!.time
  const last = requests[requests.length - 1]!.time
  const width = bucketWidth(Math.max(last - first, 1))
  const buckets = new Map<number, TrendBucket>()
  for (const request of requests) {
    const index = Math.floor((request.time - first) / width)
    const existing = buckets.get(index)
    const deltaCount = request.count ?? 1
    if (existing === undefined) {
      const bucket: TrendBucket = {
        start: first + index * width,
        end: first + (index + 1) * width,
        tokens: request.tokens,
        count: deltaCount,
      }
      mergeDetails(bucket, request, true)
      buckets.set(index, bucket)
    } else {
      existing.tokens += request.tokens
      existing.count += deltaCount
      mergeDetails(existing, request, false)
    }
  }
  return [...buckets.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, bucket]) => bucket)
}

/**
 * Downsample a per-request series into at most `maxPoints` (defaults to
 * {@link MAX_SEQUENCE_POINTS}) equidistant request-order points. Sessions
 * within the cap pass through 1:1 so every bar represents one real LLM call;
 * longer sessions (or narrower viewports re-folding on the client) fold
 * fixed-size consecutive groups while preserving all four buckets, cost,
 * failure/compaction markers, and participating models.
 */
export function sequenceSeries(
  requests: readonly RequestPoint[],
  maxPoints: number = MAX_SEQUENCE_POINTS,
): RequestPoint[] {
  if (requests.length === 0) return []
  const cap = Math.max(1, Math.floor(maxPoints))
  if (requests.length <= cap) {
    return requests.map(point => ({ ...point, count: point.count ?? 1 }))
  }
  const stride = Math.ceil(requests.length / cap)
  const out: RequestPoint[] = []
  for (let start = 0; start < requests.length; start += stride) {
    const slice = requests.slice(start, start + stride)
    const first = slice[0]!
    const last = slice[slice.length - 1]!
    const merged: RequestPoint = {
      time: first.time,
      ...(last.time > first.time ? { end: last.time } : {}),
      tokens: 0,
      count: 0,
    }
    const details: {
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
      failures?: number
      compactions?: number
      models?: string[]
      isAux?: true
      auxKind?: AuxKind
      auxDetails?: RequestAuxDetail[]
      advisories?: RequestAdvisoryMarker[]
      imageCompressions?: RequestImageCompressionMarker[]
    } = {}
    for (let i = 0; i < slice.length; i += 1) {
      const point = slice[i]!
      merged.tokens += point.tokens
      merged.count = (merged.count ?? 0) + (point.count ?? 1)
      mergeDetails(details, point, i === 0)
    }
    out.push({
      ...merged,
      ...(details.inputTokens !== undefined ? { inputTokens: details.inputTokens } : {}),
      ...(details.outputTokens !== undefined ? { outputTokens: details.outputTokens } : {}),
      ...(details.cacheReadTokens !== undefined ? { cacheReadTokens: details.cacheReadTokens } : {}),
      ...(details.cacheWriteTokens !== undefined ? { cacheWriteTokens: details.cacheWriteTokens } : {}),
      ...(details.cost !== undefined ? { cost: details.cost } : {}),
      ...(details.inputCost !== undefined ? { inputCost: details.inputCost } : {}),
      ...(details.outputCost !== undefined ? { outputCost: details.outputCost } : {}),
      ...(details.cacheReadCost !== undefined ? { cacheReadCost: details.cacheReadCost } : {}),
      ...(details.cacheWriteCost !== undefined ? { cacheWriteCost: details.cacheWriteCost } : {}),
      ...(details.peakCost !== undefined && details.peakCost > 0 ? { peakCost: details.peakCost } : {}),
      ...(details.peak === true ? { peak: true } : {}),
      ...(details.failures !== undefined && details.failures > 0 ? { failures: details.failures } : {}),
      ...(details.compactions !== undefined && details.compactions > 0 ? { compactions: details.compactions } : {}),
      ...(details.models !== undefined && details.models.length > 0 ? { models: details.models } : {}),
      ...(details.isAux === true ? { isAux: true } : {}),
      ...(details.auxKind !== undefined ? { auxKind: details.auxKind } : {}),
      ...(details.auxDetails !== undefined && details.auxDetails.length > 0 ? { auxDetails: details.auxDetails } : {}),
      ...(details.advisories !== undefined && details.advisories.length > 0 ? { advisories: details.advisories } : {}),
      ...(details.imageCompressions !== undefined && details.imageCompressions.length > 0 ? { imageCompressions: details.imageCompressions } : {}),
    })
  }
  return out
}

/**
 * Project buckets back onto the wire {@link RequestPoint} shape: `time` is
 * the bucket start, `end` / `count` mark a pre-bucketed point so the chart
 * can plot it without folding again.
 */
export function pointsOfBuckets(buckets: readonly TrendBucket[]): RequestPoint[] {
  return buckets.map(bucket => ({
    time: bucket.start,
    end: bucket.end,
    tokens: bucket.tokens,
    count: bucket.count,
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
  }))
}
