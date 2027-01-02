/**
 * Pre-send prompt-cache expiry warning (pure, browser-safe core):
 *
 * 1. Extracts lossless per-transition observations (`CacheTransitionSample`)
 *    from historical `UsageRecord` rows — preserving exact timestamp, idle gap,
 *    previous prompt size, and prefix retention ratio while normalizing model
 *    snapshot date suffixes into a shared model family so sibling snapshots
 *    pool history without crossing unrelated models on multi-vendor gateways.
 * 2. Defines an abstract `CacheHitPredictor` interface that fits a
 *    wall-clock-independent expiry threshold (`CacheIdleWindow.missFromMs`)
 *    from samples — one-way expiry warning only, never promising that cache is
 *    still warm.
 * 3. Evaluates deterministic local invalidations (route switch, post-compaction)
 *    first and falls back to the server-fitted expiry threshold against the
 *    browser clock so verdicts flip on time without polling.
 *
 * @module token-usage/cache-survival
 */

import { effectiveModelOf, type UsageRecord } from './usage-record.ts'

/** DeepSeek official/account routes document a 64-token cache block floor. */
const DEEPSEEK_BLOCK_PROVIDERS: ReadonlySet<string> = new Set(['deepseek-official', 'deepseek-account'])
const DEEPSEEK_MIN_PREV_PROMPT = 64
/** Default minimum previous prompt size for non-DeepSeek routes to avoid below-threshold noise. */
const DEFAULT_MIN_PREV_PROMPT = 2048
/** Skip pairs whose prompt shrank by > 15% (indicates rewind, edit, or truncation). */
const MIN_PROMPT_CONTINUITY_RATIO = 0.85

/** Retention thresholds separating clear hits, grey-zone partial changes, and clear misses. */
export const CACHE_RETENTION_HIT_MIN = 0.6
export const CACHE_RETENTION_MISS_MAX = 0.15

/** Default rolling history window (days) when extracting transition samples. */
export const DEFAULT_SAMPLE_MAX_AGE_DAYS = 45
/** Default exponential recency half-life (days) for the survival-curve predictor. */
export const DEFAULT_DECAY_HALF_LIFE_DAYS = 14
/** Minimum hits required to confirm a working cache baseline, and minimum post-alive timeout misses to emit `missFromMs`. */
export const DEFAULT_MIN_HITS = 3
export const DEFAULT_MIN_MISSES = 2
/** Minimum survival probability to consider an idle regime alive vs expired. */
const SURVIVAL_ALIVE_MIN = 0.55
const SURVIVAL_EXPIRED_MAX = 0.45

/**
 * Trailing calendar snapshot suffixes commonly appended to model ids:
 * - `-YYYY-MM-DD` (e.g. `gpt-4o-2024-08-06`)
 * - `-YYYYMMDD` (e.g. `claude-sonnet-4-20250514`)
 * - `-YYYYMM` (e.g. `deepseek-chat-202505`)
 * - `-MMDD` (e.g. `deepseek-v4.1-flash-1214`, `deepseek-v4.1-flash-1017`)
 */
const TRAILING_MODEL_DATE_SUFFIX_RE =
  /-(?:20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|20\d{2}(?:0[1-9]|1[0-2])|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))$/

/**
 * Normalize a model id into its cache-history model family by stripping a
 * trailing calendar snapshot suffix (keeping any gateway prefix path intact).
 * Never alters version numbers such as `-v4.1`, `-M4`, or `-235b`.
 */
export function normalizeCacheModelFamily(model: string): string {
  const trimmed = model.trim()
  if (trimmed === '') return ''
  const stripped = trimmed.replace(TRAILING_MODEL_DATE_SUFFIX_RE, '')
  return stripped !== '' && !stripped.endsWith('/') ? stripped : trimmed
}

/** One lossless observation of a consecutive same-route main-conversation transition. */
export interface CacheTransitionSample {
  /** Provider route key (non-empty). */
  readonly provider: string
  /** Normalized cache model-family id (non-empty). */
  readonly model: string
  /** Current request settlement timestamp (epoch ms), preserved for time-of-day / peak / recency logic. */
  readonly at: number
  /** Idle silence duration between previous request end and current request start (ms, >= 0). */
  readonly idleMs: number
  /** Total prompt tokens of the previous request (`input + cacheRead + cacheWrite`). */
  readonly prevPrompt: number
  /** Prefix retention ratio `cacheRead / prevPrompt`, clamped to `[0, 1]`. */
  readonly retention: number
}

/** Latest valid main-conversation request state for a focused session. */
export interface SessionCacheAnchor {
  /** Timestamp when the last valid main request finished (epoch ms). */
  readonly endedAt: number
  /** Provider route key of that request. */
  readonly provider: string
  /** Normalized cache model-family id (keys historical samples). */
  readonly model: string
  /** Exact model id the request was sent with; compared against the composer's live model selection. */
  readonly requestModel: string
  /** Prompt token size of that request (`input + cacheRead + cacheWrite`). */
  readonly promptTokens: number
  /** True when a compaction occurred after the last main request (prefix already rewritten). */
  readonly invalidatedByCompaction?: true
}

/** Core prediction outcome: one-way expiry warning (`'miss'`) or silent (`'unknown'`). */
export type CachePredictionVerdict = 'miss' | 'unknown'

/** Hierarchy tier that produced a pre-send cache warning. */
export type CachePredictionTier = 'deterministic' | 'provider-model' | 'none'

/** Reason explaining why the prediction reached its verdict. */
export type CachePredictionReason =
  | 'model-switch'
  | 'compaction'
  | 'idle-expired'
  /** A threshold was fitted and the current idle has not reached `missFromMs` yet. */
  | 'idle-uncertain'
  | 'insufficient-data'

/**
 * Idle-duration expiry regime fitted from history, independent of wall-clock
 * time. Idle at or above `missFromMs` triggers a probable-miss warning; idle
 * below it stays unclassified (never guarantees cache warmth).
 */
export interface CacheIdleWindow {
  /** Inclusive lower idle bound (ms) of the expected-miss regime (left edge of the first expired PAVA block). */
  readonly missFromMs?: number
}

/** Route and clock context passed into an abstract `CacheHitPredictor`. */
export interface CacheFitContext {
  readonly provider: string
  readonly model: string
  /** Reference wall-clock timestamp (epoch ms) for recency weighting. */
  readonly nowMs: number
  readonly lastPromptTokens?: number
}

/** Diagnostic metadata attached to a fitted window (for HoverHint / telemetry). */
export interface CachePredictionMeta {
  readonly sampleCount: number
  readonly hitCount: number
  readonly missCount: number
  /** Count of timeout misses inside/after the first expired PAVA block (excluding absorbed short-idle noise). */
  readonly expiredMissCount?: number
  /** Shortest idle duration (ms) among post-alive timeout misses, when `expiredMissCount > 0`. */
  readonly minExpiredMissIdleMs?: number
  /** Longest idle duration (ms) among post-alive timeout misses, when `expiredMissCount > 0`. */
  readonly maxExpiredMissIdleMs?: number
  readonly strategy: string
}

/** One `(provider, modelFamily)` row in the global cache-expiry observation dialog. */
export interface CacheSurvivalOverviewRow {
  readonly provider: string
  readonly model: string
  readonly status: 'fitted' | 'collecting'
  readonly missFromMs?: number
  readonly sampleCount: number
  readonly hitCount: number
  readonly missCount: number
  readonly expiredMissCount: number
  /** Misses absorbed into alive blocks (short-idle routing jitter or older misses superseded by a fresher longer hit). */
  readonly absorbedMissCount: number
  /** Longest observed continuous hit idle gap (ms); observational reference only, never a warmth guarantee. */
  readonly maxHitIdleMs?: number
  readonly minExpiredMissIdleMs?: number
  readonly maxExpiredMissIdleMs?: number
  readonly lastSampleAt: number
}

/**
 * Output of `CacheHitPredictor.fit`. Returns `'fitted'` only when a valid
 * `missFromMs` expiry threshold was established.
 */
export type CacheFitResult =
  | { readonly status: 'fitted'; readonly window: CacheIdleWindow; readonly meta: CachePredictionMeta }
  | { readonly status: 'insufficient-data'; readonly meta?: CachePredictionMeta }

/**
 * Abstract strategy contract that fits an idle expiry window from transition
 * samples. Implementations may slice by peak/off-peak windows, weight by
 * recency or prompt size, or fit other survival models without changing
 * storage, the wire snapshot, or the browser evaluator.
 */
export interface CacheHitPredictor {
  readonly name: string
  fit(ctx: CacheFitContext, samples: readonly CacheTransitionSample[]): CacheFitResult
}

/** Server-fitted expiry model for the anchor's route, carried on `fields=chip`. */
export type CacheSurvivalModel =
  | { readonly kind: 'compaction' }
  | {
    readonly kind: 'fitted'
    readonly tier: 'provider-model'
    readonly window: CacheIdleWindow
    readonly meta: CachePredictionMeta
  }
  | { readonly kind: 'insufficient-data' }

/** Compact wire payload carried on `fields=chip` for real-time pre-send evaluation. */
export interface PreSendCacheSnapshot {
  readonly anchor: SessionCacheAnchor
  readonly survival: CacheSurvivalModel
}

/** Browser-side pre-send verdict at one clock reading and composer selection. */
export interface PreSendCacheStatus {
  readonly verdict: CachePredictionVerdict
  readonly tier: CachePredictionTier
  readonly reason: CachePredictionReason
  /** Epoch ms when idle crosses `missFromMs` if the route stays unchanged (drives zero-polling timers). */
  readonly nextCheckAtMs?: number
  readonly window?: CacheIdleWindow
  readonly meta?: CachePredictionMeta
}

/** Structural subset of `ImageCompressionLogRecord` used to filter hash-rewrite misses without Node I/O. */
export interface CacheImageCompressionEvent {
  readonly sessionId: string
  readonly ts: number
  readonly attachmentId: string
  readonly variantId: string
  readonly preset?: string
  readonly kind: 'compressed' | 'reused'
}

/** Options controlling transition sample extraction. */
export interface ExtractSampleOptions {
  /** Drop records older than `maxAgeDays` before `nowMs`. Defaults to 45 days. */
  readonly maxAgeDays?: number
  /** Reference wall-clock timestamp (epoch ms) for `maxAgeDays` filtering. */
  readonly nowMs?: number
  /** Optional model canonicalizer applied before stripping trailing calendar snapshot suffixes. */
  readonly canonicalModel?: (model: string) => string
  /** Optional request-image compression events used to drop payload-hash-change misses. */
  readonly imageCompressions?: readonly CacheImageCompressionEvent[]
}

function promptTokensOf(record: UsageRecord): number | undefined {
  const usage = record.usage
  if (usage === undefined) return undefined
  const input = usage.inputTokens
  const read = usage.cacheReadTokens ?? 0
  const write = usage.cacheWriteTokens ?? 0
  if (!Number.isFinite(input) || input < 0) return undefined
  if (!Number.isFinite(read) || read < 0) return undefined
  if (!Number.isFinite(write) || write < 0) return undefined
  const total = input + read + write
  return total > 0 ? total : undefined
}

function isPlainMainRequest(record: UsageRecord): boolean {
  if (record.kind !== undefined && record.kind !== 'request') return false
  if (record.failureCode !== undefined) return false
  if (record.interrupted === true) return false
  return true
}

function orderTimeOf(record: UsageRecord): number {
  return record.attemptTiming?.startedAt ?? record.startedAt ?? record.time
}

function settledTimeOf(record: UsageRecord): number {
  return record.attemptTiming?.settledAt ?? record.time
}

function compareRecordsAsc(left: UsageRecord, right: UsageRecord): number {
  return orderTimeOf(left) - orderTimeOf(right)
    || left.time - right.time
    || (left.requestId < right.requestId ? -1 : left.requestId > right.requestId ? 1 : 0)
}

function normalizedModelOf(record: UsageRecord, canonicalModel?: (model: string) => string): string {
  const raw = effectiveModelOf(record)
  if (raw === '') return ''
  const resolved = canonicalModel !== undefined ? canonicalModel(raw) : raw
  const base = resolved !== '' ? resolved : raw
  return normalizeCacheModelFamily(base)
}

function rawEffectiveModelOf(record: UsageRecord): string {
  return effectiveModelOf(record)
}

function minPrevPromptFor(provider: string): number {
  return DEEPSEEK_BLOCK_PROVIDERS.has(provider) ? DEEPSEEK_MIN_PREV_PROMPT : DEFAULT_MIN_PREV_PROMPT
}

const IMG_COMP_PRE_START_TOLERANCE_MS = 10_000
const IMG_COMP_POST_END_TOLERANCE_MS = 1_500
const IMG_COMP_FORWARD_WINDOW_MS = 600_000

interface RecordImageCompressionFlags {
  hasAny: boolean
  hasCompressed: boolean
  hasVariantSwitch: boolean
}

function pickMainRecordIndexForCompression(
  mains: readonly { readonly start: number; readonly end: number; readonly hasSpan: boolean }[],
  ts: number,
): number | undefined {
  if (mains.length === 0) return undefined

  let exactIdx: number | undefined
  let exactStartGap = Infinity
  let tolIdx: number | undefined
  let tolBeforeEnd = false
  let tolGap = Infinity

  for (let i = 0; i < mains.length; i += 1) {
    const m = mains[i]!
    if (!m.hasSpan) continue
    if (ts >= m.start && ts <= m.end) {
      const gap = Math.abs(ts - m.start)
      if (gap < exactStartGap) {
        exactStartGap = gap
        exactIdx = i
      }
      continue
    }
    if (ts >= m.start - IMG_COMP_PRE_START_TOLERANCE_MS && ts <= m.end + IMG_COMP_POST_END_TOLERANCE_MS) {
      const beforeEnd = ts <= m.end
      const gap = ts < m.start ? m.start - ts : ts - m.end
      const better = tolIdx === undefined
        || (beforeEnd && !tolBeforeEnd)
        || (beforeEnd === tolBeforeEnd && gap < tolGap)
      if (better) {
        tolIdx = i
        tolBeforeEnd = beforeEnd
        tolGap = gap
      }
    }
  }
  if (exactIdx !== undefined) return exactIdx
  if (tolIdx !== undefined) return tolIdx

  for (let i = 0; i < mains.length; i += 1) {
    const diff = mains[i]!.end - ts
    if (diff >= -IMG_COMP_POST_END_TOLERANCE_MS && diff <= IMG_COMP_FORWARD_WINDOW_MS) {
      return i
    }
  }
  return undefined
}

function buildSessionImageCompressionFlags(
  orderedRecords: readonly UsageRecord[],
  events: readonly CacheImageCompressionEvent[] | undefined,
): Map<UsageRecord, RecordImageCompressionFlags> | undefined {
  if (events === undefined || events.length === 0) return undefined
  const mains: Array<{ record: UsageRecord; start: number; end: number; hasSpan: boolean }> = []
  for (const record of orderedRecords) {
    if (!isPlainMainRequest(record)) continue
    const end = settledTimeOf(record)
    const rawStart = orderTimeOf(record)
    const hasExplicitSpan = rawStart < end
    const latencyStart = !hasExplicitSpan
      && typeof record.latencyMs === 'number'
      && Number.isFinite(record.latencyMs)
      && record.latencyMs > 0
      ? end - record.latencyMs
      : undefined
    const start = hasExplicitSpan ? rawStart : (latencyStart ?? end)
    mains.push({ record, start, end, hasSpan: start < end })
  }
  if (mains.length === 0) return undefined

  const sortedEvents = [...events].sort((a, b) => a.ts - b.ts)
  const seenVariantByAttachment = new Map<string, string>()
  const flagsByRecord = new Map<UsageRecord, RecordImageCompressionFlags>()

  for (const ev of sortedEvents) {
    const prevVariant = seenVariantByAttachment.get(ev.attachmentId)
    const isVariantSwitch = prevVariant !== undefined && prevVariant !== ev.variantId
    seenVariantByAttachment.set(ev.attachmentId, ev.variantId)

    const idx = pickMainRecordIndexForCompression(mains, ev.ts)
    if (idx === undefined) continue
    const rec = mains[idx]!.record
    let flag = flagsByRecord.get(rec)
    if (flag === undefined) {
      flag = { hasAny: false, hasCompressed: false, hasVariantSwitch: false }
      flagsByRecord.set(rec, flag)
    }
    flag.hasAny = true
    if (ev.kind === 'compressed') flag.hasCompressed = true
    if (isVariantSwitch) flag.hasVariantSwitch = true
  }
  return flagsByRecord
}

/**
 * Extract lossless consecutive same-route transition samples from historical
 * `UsageRecord` rows.
 *
 * Consecutive pairs must match on exact `provider` + raw effective model
 * (so switching from snapshot `-1017` to `-1214` mid-session is not miscounted
 * as an idle timeout), while the emitted sample is keyed under the normalized
 * model family so sibling snapshots pool timeout evidence cleanly.
 *
 * Handles adapter reporting differences: `llm-pi-ai` omits `cacheReadTokens`
 * when the provider reports `0`, so any route/provider that has ever reported
 * positive `cacheReadTokens` or `cacheWriteTokens` treats an omitted
 * `cacheReadTokens` on a subsequent same-route request as `0` (clear miss)
 * rather than dropping the observation.
 */
export function extractCacheTransitionSamples(
  records: readonly UsageRecord[],
  options: ExtractSampleOptions = {},
): CacheTransitionSample[] {
  const maxAgeDays = options.maxAgeDays ?? DEFAULT_SAMPLE_MAX_AGE_DAYS
  const cutoffMs = options.nowMs !== undefined && Number.isFinite(maxAgeDays) && maxAgeDays > 0
    ? options.nowMs - maxAgeDays * 86_400_000
    : undefined

  // Pass 1: discover which (provider, modelFamily) routes and providers have
  // ever reported cache activity, and bucket relevant session records.
  const capableRoutes = new Set<string>()
  const capableProviders = new Set<string>()
  const bySession = new Map<string, UsageRecord[]>()

  for (const record of records) {
    if (cutoffMs !== undefined && record.time < cutoffMs) continue
    if (record.sessionId === '') continue
    if (record.kind === 'aux' || record.kind === 'web' || record.kind === 'failure') continue

    const provider = record.provider
    const model = normalizedModelOf(record, options.canonicalModel)
    if (provider !== undefined && provider !== '') {
      const read = record.usage?.cacheReadTokens ?? 0
      const write = record.usage?.cacheWriteTokens ?? 0
      if (read > 0 || write > 0) {
        capableProviders.add(provider)
        if (model !== '') capableRoutes.add(`${provider}\0${model}`)
      }
    }

    let list = bySession.get(record.sessionId)
    if (list === undefined) {
      list = []
      bySession.set(record.sessionId, list)
    }
    list.push(record)
  }

  // Pass 1b: index optional image compression events by sessionId for payload-hash pollution filtering.
  const imgBySession = new Map<string, CacheImageCompressionEvent[]>()
  if (options.imageCompressions !== undefined && options.imageCompressions.length > 0) {
    for (const ev of options.imageCompressions) {
      if (ev.sessionId === '' || !Number.isFinite(ev.ts)) continue
      let list = imgBySession.get(ev.sessionId)
      if (list === undefined) {
        list = []
        imgBySession.set(ev.sessionId, list)
      }
      list.push(ev)
    }
  }

  // Pass 2: walk each session in chronological order and emit clean consecutive pairs.
  const samples: CacheTransitionSample[] = []
  for (const [sessionId, list] of bySession) {
    list.sort(compareRecordsAsc)
    const imgFlags = buildSessionImageCompressionFlags(list, imgBySession.get(sessionId))
    let prev: {
      record: UsageRecord
      provider: string
      rawModel: string
      modelFamily: string
      prompt: number
      hasCacheSignal: boolean
    } | undefined

    for (const record of list) {
      if (record.kind === 'compaction') {
        prev = undefined
        continue
      }
      if (!isPlainMainRequest(record)) continue

      const provider = record.provider ?? ''
      const rawModel = rawEffectiveModelOf(record)
      const modelFamily = normalizedModelOf(record, options.canonicalModel)
      const prompt = promptTokensOf(record)
      if (provider === '' || rawModel === '' || modelFamily === '' || prompt === undefined) {
        prev = undefined
        continue
      }

      const hasCacheSignal = (record.usage?.cacheReadTokens ?? 0) > 0 || (record.usage?.cacheWriteTokens ?? 0) > 0
      const hasCompaction = record.compactionAttribution !== undefined && record.compactionAttribution.length > 0

      if (!hasCompaction && prev !== undefined && prev.provider === provider && prev.rawModel === rawModel) {
        const minPrompt = minPrevPromptFor(provider)
        if (prev.prompt >= minPrompt && prompt >= prev.prompt * MIN_PROMPT_CONTINUITY_RATIO) {
          const explicitRead = record.usage?.cacheReadTokens
          const isCapable = explicitRead !== undefined
            || prev.hasCacheSignal
            || capableRoutes.has(`${provider}\0${modelFamily}`)
            || capableProviders.has(provider)
          if (isCapable) {
            const read = explicitRead ?? 0
            const retention = Math.max(0, Math.min(1, read / prev.prompt))
            const currImg = imgFlags?.get(record)
            const prevImg = imgFlags?.get(prev.record)
            // Exclude transitions distorted by request-image payload rewrites:
            // 1. Preset / parameter switch producing a new variantId for an existing attachment;
            // 2. First-time compression (`kind: 'compressed'`) coinciding with a non-hit (enabling compression on historical images);
            // 3. Disabling compression mid-session (prev carried compressed images, curr has none) coinciding with a non-hit.
            const pollutedByImageCompression = currImg?.hasVariantSwitch === true
              || (currImg?.hasCompressed === true && retention < CACHE_RETENTION_HIT_MIN)
              || (prevImg?.hasAny === true && currImg === undefined && retention < CACHE_RETENTION_HIT_MIN)
            if (!pollutedByImageCompression) {
              const currStart = orderTimeOf(record)
              const prevEnd = settledTimeOf(prev.record)
              const idleMs = Math.max(0, currStart - prevEnd)
              samples.push({
                provider,
                model: modelFamily,
                at: settledTimeOf(record),
                idleMs,
                prevPrompt: prev.prompt,
                retention,
              })
            }
          }
        }
      }

      prev = { record, provider, rawModel, modelFamily, prompt, hasCacheSignal }
    }
  }

  samples.sort((a, b) => a.at - b.at)
  return samples
}

/**
 * Find the latest valid main-conversation request anchor for one session.
 * Returns `undefined` when the session has no completed plain request with a
 * known provider and model.
 */
export function extractSessionCacheAnchor(
  records: readonly UsageRecord[],
  sessionId: string,
  canonicalModel?: (model: string) => string,
): SessionCacheAnchor | undefined {
  if (sessionId === '') return undefined
  const owned = records.filter(
    r => r.sessionId === sessionId && (r.kind === undefined || r.kind === 'request' || r.kind === 'compaction'),
  )
  if (owned.length === 0) return undefined
  owned.sort(compareRecordsAsc)

  let anchor: SessionCacheAnchor | undefined
  for (const record of owned) {
    if (record.kind === 'compaction') {
      if (anchor !== undefined) {
        anchor = { ...anchor, invalidatedByCompaction: true }
      }
      continue
    }
    if (!isPlainMainRequest(record)) continue
    const provider = record.provider ?? ''
    const model = normalizedModelOf(record, canonicalModel)
    const promptTokens = promptTokensOf(record)
    if (provider === '' || model === '' || promptTokens === undefined) continue
    anchor = {
      endedAt: settledTimeOf(record),
      provider,
      model,
      requestModel: record.model !== '' ? record.model : model,
      promptTokens,
    }
  }
  return anchor
}

/** Configuration knobs for {@link createSurvivalCurvePredictor}. */
export interface SurvivalCurvePredictorOptions {
  readonly halfLifeDays?: number
  readonly minHits?: number
  readonly minMisses?: number
  readonly hitMinRetention?: number
  readonly missMaxRetention?: number
}

interface WeightedObservation {
  readonly idleMs: number
  readonly isHit: boolean
  readonly weight: number
}

/** One pooled idle-duration block of the monotone survival estimate. */
interface SurvivalBlock {
  minIdleMs: number
  maxIdleMs: number
  hitWeight: number
  totalWeight: number
  missCount: number
}

/** Strategy id reported in {@link CachePredictionMeta.strategy}. */
export const SURVIVAL_CURVE_STRATEGY = 'weighted-pava-miss-v3'

function survivalRate(block: SurvivalBlock): number {
  return block.hitWeight / block.totalWeight
}

/**
 * Weighted Pool Adjacent Violators: the non-increasing step function
 * `S(t) = P(hit | idleMs = t)` maximizing the weighted likelihood of
 * current-status observations. Sorts `obs` in place by idle duration.
 */
function fitMonotoneSurvival(obs: WeightedObservation[]): SurvivalBlock[] {
  obs.sort((a, b) => a.idleMs - b.idleMs)
  const blocks: SurvivalBlock[] = []
  for (const o of obs) {
    if (o.weight <= 0) continue
    const hitW = o.isHit ? o.weight : 0
    const missN = o.isHit ? 0 : 1
    const top = blocks[blocks.length - 1]
    if (top !== undefined && top.maxIdleMs === o.idleMs) {
      top.hitWeight += hitW
      top.totalWeight += o.weight
      top.missCount += missN
    } else {
      blocks.push({
        minIdleMs: o.idleMs,
        maxIdleMs: o.idleMs,
        hitWeight: hitW,
        totalWeight: o.weight,
        missCount: missN,
      })
    }
    while (blocks.length >= 2) {
      const curr = blocks[blocks.length - 1]!
      const prev = blocks[blocks.length - 2]!
      if (survivalRate(prev) > survivalRate(curr)) break
      prev.maxIdleMs = curr.maxIdleMs
      prev.hitWeight += curr.hitWeight
      prev.totalWeight += curr.totalWeight
      prev.missCount += curr.missCount
      blocks.pop()
    }
  }
  return blocks
}

/**
 * Default `CacheHitPredictor`: one-way recency-weighted monotone expiry curve.
 *
 * - Treats `retention >= hitMinRetention` as a hit and
 *   `retention <= missMaxRetention` as a miss, ignoring the grey zone.
 * - Estimates `S(t) = P(hit | idleMs = t)` with weighted PAVA (current-status
 *   NPMLE), weighting each observation by exponential recency decay. Short-idle
 *   transient misses (e.g. routing jitter at 0–15s) are naturally absorbed into
 *   the dense alive blocks instead of triggering premature warnings.
 * - Emits ONLY `missFromMs`: the left edge (`minIdleMs`) of the first expired
 *   block (`S <= 0.45`) strictly after the last alive block (`S >= 0.55`), and
 *   only when the expired regime contains at least `minMisses` timeout misses.
 * - Never emits a warm-cache guarantee (`hitBelowMs`) — single lucky long-idle
 *   hits cannot mislead the user into assuming cache is safe.
 */
export function createSurvivalCurvePredictor(
  options: SurvivalCurvePredictorOptions = {},
): CacheHitPredictor {
  const halfLifeDays = options.halfLifeDays ?? DEFAULT_DECAY_HALF_LIFE_DAYS
  const minHits = options.minHits ?? DEFAULT_MIN_HITS
  const minMisses = options.minMisses ?? DEFAULT_MIN_MISSES
  const hitMinRetention = options.hitMinRetention ?? CACHE_RETENTION_HIT_MIN
  const missMaxRetention = options.missMaxRetention ?? CACHE_RETENTION_MISS_MAX
  const decayPerMs = halfLifeDays > 0 ? Math.LN2 / (halfLifeDays * 86_400_000) : 0

  return {
    name: SURVIVAL_CURVE_STRATEGY,
    fit(ctx: CacheFitContext, samples: readonly CacheTransitionSample[]): CacheFitResult {
      const obs: WeightedObservation[] = []
      let hitCount = 0
      let missCount = 0
      for (const s of samples) {
        let isHit: boolean
        if (s.retention >= hitMinRetention) {
          isHit = true
          hitCount += 1
        } else if (s.retention <= missMaxRetention) {
          isHit = false
          missCount += 1
        } else {
          continue
        }
        const ageMs = Math.max(0, ctx.nowMs - s.at)
        const weight = decayPerMs > 0 ? Math.exp(-decayPerMs * ageMs) : 1
        obs.push({ idleMs: s.idleMs, isHit, weight })
      }

      const baseMeta: CachePredictionMeta = {
        sampleCount: hitCount + missCount,
        hitCount,
        missCount,
        strategy: SURVIVAL_CURVE_STRATEGY,
      }
      if (missCount === 0) {
        return { status: 'insufficient-data', meta: { ...baseMeta, expiredMissCount: 0 } }
      }

      const blocks = fitMonotoneSurvival(obs)
      let lastAliveIdx = -1
      for (let i = 0; i < blocks.length; i += 1) {
        if (survivalRate(blocks[i]!) >= SURVIVAL_ALIVE_MIN) lastAliveIdx = i
      }
      // Even the shortest observed idle is not reliably alive: the data
      // contradicts a working cache baseline, so emit no expiry threshold.
      if (lastAliveIdx === -1) {
        return { status: 'insufficient-data', meta: { ...baseMeta, expiredMissCount: 0 } }
      }

      let firstExpiredIdx = -1
      for (let i = lastAliveIdx + 1; i < blocks.length; i += 1) {
        if (survivalRate(blocks[i]!) <= SURVIVAL_EXPIRED_MAX) {
          firstExpiredIdx = i
          break
        }
      }
      if (firstExpiredIdx === -1) {
        return { status: 'insufficient-data', meta: { ...baseMeta, expiredMissCount: 0 } }
      }

      let expiredMissCount = 0
      let minExpiredMissIdleMs: number | undefined
      let maxExpiredMissIdleMs: number | undefined
      for (let i = firstExpiredIdx; i < blocks.length; i += 1) {
        const block = blocks[i]!
        expiredMissCount += block.missCount
        if (block.missCount > 0) {
          if (minExpiredMissIdleMs === undefined || block.minIdleMs < minExpiredMissIdleMs) {
            minExpiredMissIdleMs = block.minIdleMs
          }
          if (maxExpiredMissIdleMs === undefined || block.maxIdleMs > maxExpiredMissIdleMs) {
            maxExpiredMissIdleMs = block.maxIdleMs
          }
        }
      }
      const meta: CachePredictionMeta = {
        ...baseMeta,
        expiredMissCount,
        ...(minExpiredMissIdleMs !== undefined ? { minExpiredMissIdleMs } : {}),
        ...(maxExpiredMissIdleMs !== undefined ? { maxExpiredMissIdleMs } : {}),
      }
      if (hitCount < minHits || expiredMissCount < minMisses) {
        return { status: 'insufficient-data', meta }
      }

      const expiredStartMs = blocks[firstExpiredIdx]!.minIdleMs
      if (expiredStartMs <= 0) {
        return { status: 'insufficient-data', meta }
      }
      return { status: 'fitted', window: { missFromMs: expiredStartMs }, meta }
    },
  }
}

/** Shared default predictor instance. */
export const DEFAULT_CACHE_HIT_PREDICTOR: CacheHitPredictor = createSurvivalCurvePredictor()

/** Input for {@link fitCacheSurvival}. */
export interface CacheSurvivalFitInput {
  readonly anchor: SessionCacheAnchor
  /** Reference wall-clock timestamp (epoch ms) for recency weighting. */
  readonly nowMs: number
  readonly samples: readonly CacheTransitionSample[]
  readonly predictor?: CacheHitPredictor
}

/**
 * Fit the one-way expiry model for the anchor's route:
 * 1. Post-compaction invalidation short-circuits to `compaction`.
 * 2. Fits `provider + modelFamily` samples only (no cross-model provider
 *    fallback, because multi-vendor gateways host models whose cache lifetimes
 *    differ by orders of magnitude).
 */
export function fitCacheSurvival(input: CacheSurvivalFitInput): CacheSurvivalModel {
  const { anchor, nowMs, samples } = input
  if (anchor.invalidatedByCompaction === true) return { kind: 'compaction' }

  const predictor = input.predictor ?? DEFAULT_CACHE_HIT_PREDICTOR
  const modelFamily = normalizeCacheModelFamily(anchor.model)
  const ctx: CacheFitContext = {
    provider: anchor.provider,
    model: modelFamily,
    nowMs,
    lastPromptTokens: anchor.promptTokens,
  }

  const matched = samples.filter(
    s => s.provider === anchor.provider && normalizeCacheModelFamily(s.model) === modelFamily,
  )
  const fit = predictor.fit(ctx, matched)
  if (fit.status === 'fitted' && fit.window.missFromMs !== undefined && fit.window.missFromMs > 0) {
    return { kind: 'fitted', tier: 'provider-model', window: fit.window, meta: fit.meta }
  }
  return { kind: 'insufficient-data' }
}

/** Options for {@link summarizeCacheSurvivalOverview}. */
export interface SummarizeCacheSurvivalOverviewOptions {
  readonly nowMs: number
  readonly predictor?: CacheHitPredictor
}

/**
 * Aggregate all recent transition samples by `(provider, modelFamily)` and run
 * the predictor on each route so the global observation dialog can show which
 * routes have an active expiry threshold vs which are still collecting misses.
 */
export function summarizeCacheSurvivalOverview(
  samples: readonly CacheTransitionSample[],
  options: SummarizeCacheSurvivalOverviewOptions,
): CacheSurvivalOverviewRow[] {
  const predictor = options.predictor ?? DEFAULT_CACHE_HIT_PREDICTOR
  const groups = new Map<string, { provider: string; model: string; list: CacheTransitionSample[] }>()
  for (const sample of samples) {
    const modelFamily = normalizeCacheModelFamily(sample.model)
    if (sample.provider === '' || modelFamily === '') continue
    const key = `${sample.provider}\0${modelFamily}`
    let group = groups.get(key)
    if (group === undefined) {
      group = { provider: sample.provider, model: modelFamily, list: [] }
      groups.set(key, group)
    }
    group.list.push(sample)
  }

  const rows: CacheSurvivalOverviewRow[] = []
  for (const { provider, model, list } of groups.values()) {
    let hitCount = 0
    let missCount = 0
    let maxHitIdleMs: number | undefined
    let lastSampleAt = 0
    for (const s of list) {
      if (s.at > lastSampleAt) lastSampleAt = s.at
      if (s.retention >= CACHE_RETENTION_HIT_MIN) {
        hitCount += 1
        if (maxHitIdleMs === undefined || s.idleMs > maxHitIdleMs) maxHitIdleMs = s.idleMs
      } else if (s.retention <= CACHE_RETENTION_MISS_MAX) {
        missCount += 1
      }
    }
    const sampleCount = hitCount + missCount
    if (sampleCount === 0 || hitCount === 0) continue

    const fit = predictor.fit({ provider, model, nowMs: options.nowMs }, list)
    const meta = fit.meta
    const fittedMissFromMs = fit.status === 'fitted' && fit.window.missFromMs !== undefined && fit.window.missFromMs > 0
      ? fit.window.missFromMs
      : undefined
    const expiredMissCount = meta?.expiredMissCount ?? (fittedMissFromMs !== undefined ? missCount : 0)
    const absorbedMissCount = Math.max(0, missCount - expiredMissCount)

    rows.push({
      provider,
      model,
      status: fittedMissFromMs !== undefined ? 'fitted' : 'collecting',
      ...(fittedMissFromMs !== undefined ? { missFromMs: fittedMissFromMs } : {}),
      sampleCount,
      hitCount,
      missCount,
      expiredMissCount,
      absorbedMissCount,
      ...(maxHitIdleMs !== undefined ? { maxHitIdleMs } : {}),
      ...(meta?.minExpiredMissIdleMs !== undefined ? { minExpiredMissIdleMs: meta.minExpiredMissIdleMs } : {}),
      ...(meta?.maxExpiredMissIdleMs !== undefined ? { maxExpiredMissIdleMs: meta.maxExpiredMissIdleMs } : {}),
      lastSampleAt,
    })
  }

  rows.sort((a, b) =>
    (a.status === 'fitted' ? 0 : 1) - (b.status === 'fitted' ? 0 : 1)
    || b.expiredMissCount - a.expiredMissCount
    || b.sampleCount - a.sampleCount
    || b.lastSampleAt - a.lastSampleAt
    || a.provider.localeCompare(b.provider)
    || a.model.localeCompare(b.model),
  )
  return rows
}

/**
 * Build a lookup map from `(provider, modelFamily)` route key (`provider\0modelFamily`)
 * to its fitted `missFromMs` threshold (ms). Only routes with `status === 'fitted'`
 * and positive `missFromMs` are included.
 */
export function buildCacheExpiryThresholdMap(
  samples: readonly CacheTransitionSample[],
  options: SummarizeCacheSurvivalOverviewOptions,
): ReadonlyMap<string, number> {
  const rows = summarizeCacheSurvivalOverview(samples, options)
  const map = new Map<string, number>()
  for (const row of rows) {
    if (row.status === 'fitted' && row.missFromMs !== undefined && Number.isFinite(row.missFromMs) && row.missFromMs > 0) {
      map.set(`${row.provider}\0${row.model}`, row.missFromMs)
    }
  }
  return map
}

/**
 * Look up the fitted `missFromMs` threshold for one `(provider, model)` route
 * in a map built by {@link buildCacheExpiryThresholdMap}. Returns `undefined`
 * when the route has no fitted expiry threshold.
 */
export function lookupRouteCacheExpiryMs(
  thresholds: ReadonlyMap<string, number>,
  provider: string | undefined,
  model: string,
  canonicalModel?: (model: string) => string,
): number | undefined {
  if (thresholds.size === 0 || provider === undefined || provider === '' || model === '') return undefined
  const resolved = canonicalModel !== undefined ? canonicalModel(model) : model
  const family = normalizeCacheModelFamily(resolved !== '' ? resolved : model)
  if (family === '') return undefined
  const hit = thresholds.get(`${provider}\0${family}`)
  if (hit !== undefined && Number.isFinite(hit) && hit > 0) return hit
  if (resolved !== model) {
    const rawFamily = normalizeCacheModelFamily(model)
    if (rawFamily !== '' && rawFamily !== family) {
      const rawHit = thresholds.get(`${provider}\0${rawFamily}`)
      if (rawHit !== undefined && Number.isFinite(rawHit) && rawHit > 0) return rawHit
    }
  }
  return undefined
}

/**
 * Classify one idle duration against a fitted expiry window.
 * @param window - fitted idle window.
 * @param idleMs - silence since the anchor request settled (ms).
 * @returns `'miss'` at or above `missFromMs`, otherwise `'unknown'`.
 */
export function cacheIdleVerdict(window: CacheIdleWindow, idleMs: number): CachePredictionVerdict {
  if (window.missFromMs !== undefined && idleMs >= window.missFromMs) return 'miss'
  return 'unknown'
}

/**
 * Pure browser-side evaluator for a `PreSendCacheSnapshot` returned by
 * `fields=chip`. Reconciles the composer's live route selection and the
 * local clock against the server-fitted expiry threshold with zero extra
 * network calls.
 * @param snapshot - server snapshot; `undefined` yields `undefined`.
 * @param nowMs - current wall-clock timestamp (epoch ms).
 * @param selected - composer's live provider / request-model selection.
 * @returns the pre-send status, or `undefined` without a snapshot.
 */
export function evaluatePreSendCacheStatus(
  snapshot: PreSendCacheSnapshot | undefined,
  nowMs: number,
  selected?: { readonly provider?: string; readonly model?: string },
): PreSendCacheStatus | undefined {
  if (snapshot === undefined) return undefined
  const { anchor, survival } = snapshot

  // Live composer route switch takes precedence immediately before send.
  const selProvider = selected?.provider !== undefined && selected.provider !== '' ? selected.provider : undefined
  const selModel = selected?.model !== undefined && selected.model !== '' ? selected.model : undefined
  if (
    (selProvider !== undefined && selProvider !== anchor.provider)
    || (selModel !== undefined && selModel !== anchor.requestModel)
  ) {
    return { verdict: 'miss', tier: 'deterministic', reason: 'model-switch' }
  }

  switch (survival.kind) {
    case 'compaction':
      return { verdict: 'miss', tier: 'deterministic', reason: 'compaction' }
    case 'insufficient-data':
      return { verdict: 'unknown', tier: 'none', reason: 'insufficient-data' }
    case 'fitted': {
      const { window, tier, meta } = survival
      const idleMs = Math.max(0, nowMs - anchor.endedAt)
      const verdict = cacheIdleVerdict(window, idleMs)
      const flipAtIdleMs = verdict === 'unknown' && window.missFromMs !== undefined && idleMs < window.missFromMs
        ? window.missFromMs
        : undefined
      const reason: CachePredictionReason = verdict === 'miss' ? 'idle-expired' : 'idle-uncertain'
      return {
        verdict,
        tier,
        reason,
        ...(flipAtIdleMs !== undefined ? { nextCheckAtMs: anchor.endedAt + flipAtIdleMs } : {}),
        window,
        meta,
      }
    }
    default: {
      const unreachable: never = survival
      return unreachable
    }
  }
}
