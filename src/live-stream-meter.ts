/**
 * Pure streaming token & rolling-window speed meter (node half): estimates
 * output tokens incrementally from raw stream deltas without per-chunk
 * rounding drift, maintains a 3-second rolling window for instantaneous decode
 * speed, and calibrates per-(provider, model) ratios online from settled
 * official `usage.outputTokens` reports.
 *
 * Zero I/O and zero Cordis dependencies so unit tests and `RequestObserver`
 * share one deterministic implementation.
 *
 * @module token-usage/live-stream-meter
 */

import { PERF_STREAM_MIN_GEN_MS } from './stats.ts'
import { isTokenDelta } from './usage-record.ts'

/** Rolling window length for live decode speed, in milliseconds. */
export const LIVE_SPEED_WINDOW_MS = 3_000

/** Bucket width inside the rolling window, in milliseconds (~12–14 buckets max). */
export const LIVE_SPEED_BUCKET_MS = 250

/** Minimum generation span after first token before live speed is surfaced. */
export const LIVE_SPEED_MIN_SPAN_MS = PERF_STREAM_MIN_GEN_MS

/** Minimum settled actual output tokens required to update the online calibrator. */
export const CALIBRATION_MIN_ACTUAL_TOKENS = 20

/** Minimum raw estimated tokens required to update the online calibrator. */
export const CALIBRATION_MIN_RAW_TOKENS = 10

/** Lower clamp bound for the per-model online calibration factor. */
export const CALIBRATION_MIN_FACTOR = 0.4

/** Upper clamp bound for the per-model online calibration factor. */
export const CALIBRATION_MAX_FACTOR = 2.5

/** Exponential moving average weight of each new settled observation. */
export const CALIBRATION_ALPHA = 0.35

/** Maximum number of `(provider, model)` calibration entries retained in LRU. */
export const CALIBRATION_MAX_KEYS = 128

const ASCII_CHARS_PER_TOKEN = 4
const NON_ASCII_CHARS_PER_TOKEN = 1.5

/** Live metrics projected for one streaming attempt at a snapshot timestamp. */
export interface LiveStreamMetrics {
  /** Calibrated cumulative output token estimate (positive integer when output > 0). */
  estimatedOutputTokens?: number
  /** Calibrated instantaneous output speed over the rolling 3s window (tok/s). */
  liveSpeed?: number
}

/**
 * Unrounded script-aware raw token estimate (~4 ASCII chars/tok, ~1.5 non-ASCII chars/tok).
 * Keeping floating precision avoids per-chunk `Math.ceil` inflation when providers
 * emit small single-character or subword deltas.
 * @param text - delta text fragment.
 * @returns exact unrounded token estimate (`>= 0`).
 */
export function estimateRawTextTokens(text: string): number {
  if (text.length === 0) return 0
  let ascii = 0
  let nonAscii = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) < 128) ascii += 1
    else nonAscii += 1
  }
  return ascii / ASCII_CHARS_PER_TOKEN + nonAscii / NON_ASCII_CHARS_PER_TOKEN
}

/**
 * Extract the model-output text contributed by one raw `StreamChunk`.
 * Deduplicates `tool-call-delta.name` per tool-call identity so adapters that
 * repeat `name` on every argument delta (e.g. `llm-pi-ai`) do not overcount.
 * @param chunk - raw stream chunk from the `llm/stream` waterfall.
 * @param seenToolCallKeys - per-stream set of tool-call identities whose `name` was counted.
 * @returns incremental output text contributed by this chunk.
 */
export function extractChunkDeltaText(chunk: unknown, seenToolCallKeys: Set<string>): string {
  if (typeof chunk !== 'object' || chunk === null) return ''
  const c = chunk as {
    type?: unknown
    text?: unknown
    argumentsDelta?: unknown
    name?: unknown
    id?: unknown
    index?: unknown
  }
  if (c.type === 'text-delta' || c.type === 'reasoning-delta') {
    return typeof c.text === 'string' ? c.text : ''
  }
  if (c.type === 'tool-call-delta') {
    let out = ''
    if (typeof c.name === 'string' && c.name !== '') {
      const key = typeof c.id === 'string' && c.id !== '' ? c.id : String(c.index ?? '')
      if (!seenToolCallKeys.has(key)) {
        seenToolCallKeys.add(key)
        out += c.name
      }
    }
    if (typeof c.argumentsDelta === 'string' && c.argumentsDelta !== '') {
      out += c.argumentsDelta
    }
    return out
  }
  return ''
}

interface TokenBucket {
  start: number
  rawTokens: number
}

/**
 * Per-attempt streaming meter: records raw incremental output tokens into
 * bounded 250ms buckets and evaluates cumulative output and 3s rolling speed
 * at any snapshot timestamp `asOf`.
 */
export class LiveStreamMeter {
  private firstTokenAt: number | undefined
  private rawTotal = 0
  private readonly seenToolCallKeys = new Set<string>()
  private readonly buckets: TokenBucket[] = []

  /**
   * Consume one waterfall stream chunk at wall time `now`.
   * @param chunk - raw stream chunk.
   * @param now - epoch ms when the chunk was observed.
   * @returns unrounded token increment and whether this chunk triggered first token.
   */
  recordChunk(chunk: unknown, now: number): { deltaRawTokens: number; isFirstToken: boolean } {
    let isFirstToken = false
    if (this.firstTokenAt === undefined && isTokenDelta(chunk)) {
      this.firstTokenAt = now
      isFirstToken = true
    }
    const text = extractChunkDeltaText(chunk, this.seenToolCallKeys)
    const deltaRawTokens = estimateRawTextTokens(text)
    if (deltaRawTokens > 0) {
      this.rawTotal += deltaRawTokens
      const bucketStart = Math.floor(now / LIVE_SPEED_BUCKET_MS) * LIVE_SPEED_BUCKET_MS
      const tail = this.buckets[this.buckets.length - 1]
      if (tail !== undefined && bucketStart <= tail.start) {
        // Clamp backwards clock jumps into the tail bucket so buckets stay
        // strictly monotonic and bounded.
        tail.rawTokens += deltaRawTokens
      } else {
        this.buckets.push({ start: bucketStart, rawTokens: deltaRawTokens })
      }
      const expireBefore = (tail !== undefined && bucketStart <= tail.start ? tail.start : now) - LIVE_SPEED_WINDOW_MS
      while (this.buckets.length > 0 && this.buckets[0]!.start + LIVE_SPEED_BUCKET_MS <= expireBefore) {
        this.buckets.shift()
      }
    }
    return { deltaRawTokens, isFirstToken }
  }

  /** Total unrounded raw output tokens accumulated on this stream so far. */
  rawOutputTokens(): number {
    return this.rawTotal
  }

  /**
   * Project calibrated output tokens and 3s rolling speed at timestamp `asOf`.
   * @param asOf - snapshot timestamp in epoch ms.
   * @param calibrationFactor - online `(provider, model)` correction multiplier (default 1).
   * @returns live output count and instantaneous speed (omitted when below gate).
   */
  snapshot(asOf: number, calibrationFactor = 1): LiveStreamMetrics {
    const factor = Number.isFinite(calibrationFactor) && calibrationFactor > 0 ? calibrationFactor : 1
    if (this.rawTotal <= 0) return {}
    const estimatedOutputTokens = Math.max(1, Math.round(this.rawTotal * factor))
    if (this.firstTokenAt === undefined) return { estimatedOutputTokens }

    const sinceFirstMs = asOf - this.firstTokenAt
    if (!Number.isFinite(sinceFirstMs) || sinceFirstMs < LIVE_SPEED_MIN_SPAN_MS) {
      return { estimatedOutputTokens }
    }

    const windowMs = Math.min(LIVE_SPEED_WINDOW_MS, sinceFirstMs)
    const windowStart = asOf - windowMs
    let windowRaw = 0
    for (const bucket of this.buckets) {
      const bucketStart = bucket.start
      const bucketEnd = bucketStart + LIVE_SPEED_BUCKET_MS
      if (bucketEnd <= windowStart || bucketStart > asOf) continue
      // The first bucket only receives writes at or after `firstTokenAt`; using
      // its effective span `[effStart, bucketEnd)` prevents truncating an
      // unaligned first bucket during the initial 3s ramp-up.
      const effStart = Math.max(bucketStart, this.firstTokenAt)
      if (windowStart <= effStart) {
        windowRaw += bucket.rawTokens
      } else {
        const effWidth = bucketEnd - effStart
        if (effWidth > 0) {
          windowRaw += bucket.rawTokens * ((bucketEnd - windowStart) / effWidth)
        }
      }
    }

    const liveSpeed = (windowRaw * factor) / (windowMs / 1_000)
    if (!Number.isFinite(liveSpeed) || liveSpeed < 0) return { estimatedOutputTokens }
    return { estimatedOutputTokens, liveSpeed }
  }
}

/**
 * Bounded per-`(provider, model)` EMA calibrator that learns the ratio
 * `actualOutputTokens / rawEstimatedTokens` from settled requests so live
 * estimates automatically adapt across tokenizers and languages.
 */
export class ModelTokenCalibrator {
  private readonly factors = new Map<string, number>()

  private keyOf(provider: string, model: string): string {
    return `${provider}\n${model}`
  }

  /**
   * Read the current calibration factor for `(provider, model)` (`1` when unseen).
   * @param provider - provider route key.
   * @param model - requested model identifier.
   * @returns positive calibration multiplier.
   */
  factorOf(provider: string, model: string): number {
    return this.factors.get(this.keyOf(provider, model)) ?? 1
  }

  /**
   * Record one settled stream's official output token count against its raw
   * heuristic total and update the bounded LRU EMA factor.
   * @param provider - provider route key.
   * @param model - requested model identifier.
   * @param actualOutputTokens - official `usage.outputTokens` reported at finish.
   * @param rawEstimatedTokens - uncalibrated raw estimate from {@link LiveStreamMeter}.
   */
  observeSettlement(
    provider: string,
    model: string,
    actualOutputTokens: number,
    rawEstimatedTokens: number,
  ): void {
    if (
      !Number.isFinite(actualOutputTokens)
      || !Number.isFinite(rawEstimatedTokens)
      || actualOutputTokens < CALIBRATION_MIN_ACTUAL_TOKENS
      || rawEstimatedTokens < CALIBRATION_MIN_RAW_TOKENS
    ) {
      return
    }
    const observed = Math.min(
      CALIBRATION_MAX_FACTOR,
      Math.max(CALIBRATION_MIN_FACTOR, actualOutputTokens / rawEstimatedTokens),
    )
    const key = this.keyOf(provider, model)
    const prev = this.factors.get(key)
    const next = prev === undefined
      ? observed
      : prev * (1 - CALIBRATION_ALPHA) + observed * CALIBRATION_ALPHA
    if (prev !== undefined) {
      this.factors.delete(key)
    } else if (this.factors.size >= CALIBRATION_MAX_KEYS) {
      const oldest = this.factors.keys().next().value
      if (oldest !== undefined) this.factors.delete(oldest)
    }
    this.factors.set(key, next)
  }

  /** Clear all retained per-model calibration factors. */
  clear(): void {
    this.factors.clear()
  }
}
