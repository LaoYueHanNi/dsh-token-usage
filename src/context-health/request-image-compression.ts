/**
 * Opt-in request-image compression interceptor for `ctx.attachments.readImageRequest`.
 *
 * Wraps the host attachment store's `readImageRequest(ref, target, signal)`
 * method via a reversible Cordis `ctx.effect()` so that every model-bound image
 * (user uploads, tool/MCP screenshots, `read_image`, and historical session
 * attachments) is downscaled and re-encoded through DSH's native `sharp`
 * pipeline and deterministic `variantId` disk cache, while `readImage()` (used
 * by the Web UI to display conversation history) stays completely untouched.
 *
 * Tightening is clamp-only and pure in `(ref, target, policy)` so repeated
 * turns emit byte-identical base64 payloads and preserve provider prefix caches
 * as well as Anthropic `prefix-binding` digests.
 *
 * When a request image is actually tightened during an active LLM stream, the
 * event is recorded solely in the plugin-owned `<dataDir>/image-compressions.jsonl`
 * ledger (marking the first occurrence per `(sessionId, attachmentId, variantId)`
 * as `kind: 'compressed'` and subsequent cache reuses as `kind: 'reused'`).
 * The plugin never appends custom events to the host `Session` log, because
 * host `session.append()` drops `opts.ignorable` and un-marked unknown events
 * permanently prevent the host from reopening the session log.
 *
 * @module token-usage/context-health/request-image-compression
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { localDayKeyOf } from './advisory-log.ts'
import type { ImageCompressionConfig, ImageCompressionPreset } from './contract.ts'
import type { ImageCompressionLog, ImageCompressionLogRecord } from './image-compression-log.ts'

/** Legacy custom session event type retained for read-only decoding and historical log repair. */
export const IMAGE_COMPRESSED_EVENT_TYPE = 'token-usage/image-compressed' as const

/** Source role of the compressed image within the conversation history. */
export type CompressedImageSource = 'user' | 'tool'

/** Durable ignorable payload stored on `token-usage/image-compressed` session events. */
export interface ImageCompressedEventData {
  readonly attachmentId: string
  readonly variantId: string
  readonly source: CompressedImageSource
  readonly preset: ImageCompressionPreset
  readonly originalWidth: number
  readonly originalHeight: number
  readonly originalBytes: number
  readonly compressedWidth: number
  readonly compressedHeight: number
  readonly compressedBytes: number
  readonly mediaType: string
  readonly name?: string
}

/** Preset identifiers exposed in settings and configuration. */
export const IMAGE_COMPRESSION_PRESETS = ['compact', 'balanced', 'quality'] as const

/** Default preset used when compression is enabled without an explicit preset. */
export const DEFAULT_IMAGE_COMPRESSION_PRESET: ImageCompressionPreset = 'balanced'

/** Resolved pixel and byte budgets applied to each model-request image. */
export interface ResolvedImageCompressionPolicy {
  readonly preset: ImageCompressionPreset
  readonly maxLongEdge: number
  readonly targetBytes: number
  readonly maxBytes: number
  /**
   * Optional relative byte budget as a fraction of the original attachment size
   * (`(0, 1]`). Nudges DSH's `[85, 75, 60]` quality ladder past `q=85` when a
   * source (such as a compact chart PNG) is already smaller than `targetBytes`.
   */
  readonly targetByteRatio?: number
  /**
   * Optional minimum relative byte reduction (`(0, 1)`) required to retain a
   * lossy re-encode when the original already fits the route's limits.
   */
  readonly minSavingsRatio?: number
  /**
   * Optional minimum absolute byte reduction required to retain a lossy
   * re-encode when the original already fits the route's limits.
   */
  readonly minSavedBytes?: number
}

/**
 * Base minimum source byte size for applying `targetByteRatio` when an image
 * does not require downscaling. Combined with `ceil(minSavedBytes / (1 - targetByteRatio))`
 * so presets never send small unresized sources through `sharp` only to be
 * rejected by post-encode savings guards (`compact: 32 KB`, `balanced: 40 KB`,
 * `quality: 64 KB`).
 */
export const MIN_RATIO_TIGHTEN_BYTES_WITHOUT_RESIZE = 32 * 1024

/**
 * Minimum bytes-per-pixel (`bytes / (width * height)`) for applying
 * `targetByteRatio` to unresized lossless images already within `targetBytes`.
 * Below `0.12` (~1 bit/px), PNG screenshots are typically flat UI/text with
 * very little headroom for lossy re-encoding.
 */
export const MIN_RATIO_TIGHTEN_BPP_WITHOUT_RESIZE = 0.12

/** Default minimum absolute byte savings required to keep a lossy re-encode. */
export const DEFAULT_MIN_SAVED_BYTES = 16 * 1024

/** Built-in preset definitions tuned for low-bandwidth gateways without hurting legibility. */
export const IMAGE_COMPRESSION_PRESET_SPECS: Readonly<Record<ImageCompressionPreset, ResolvedImageCompressionPolicy>> = {
  compact: {
    preset: 'compact',
    maxLongEdge: 1024,
    targetBytes: 150 * 1024,
    maxBytes: 250 * 1024,
    targetByteRatio: 0.45,
    minSavingsRatio: 0.10,
    minSavedBytes: DEFAULT_MIN_SAVED_BYTES,
  },
  balanced: {
    preset: 'balanced',
    maxLongEdge: 1280,
    targetBytes: 250 * 1024,
    maxBytes: 400 * 1024,
    targetByteRatio: 0.60,
    minSavingsRatio: 0.15,
    minSavedBytes: DEFAULT_MIN_SAVED_BYTES,
  },
  quality: {
    preset: 'quality',
    maxLongEdge: 1568,
    targetBytes: 450 * 1024,
    maxBytes: 700 * 1024,
    targetByteRatio: 0.75,
    minSavingsRatio: 0.20,
    minSavedBytes: DEFAULT_MIN_SAVED_BYTES,
  },
}

/** Structural subset of `ImageAttachmentRef` required to tighten a request target. */
export interface ImageAttachmentRefLike {
  readonly attachmentId?: string
  readonly bytes?: number
  readonly width: number
  readonly height: number
  readonly mediaType?: string
  readonly name?: string
}

/** Structural subset of `ImageRequestTarget` passed to `AttachmentStore.readImageRequest`. */
export interface ImageRequestTargetLike {
  readonly width: number
  readonly height: number
  readonly maxImageBytes: number
  readonly imageTargetBytes: number
}

/** Structural subset of `RequestImageAttachment` returned by `AttachmentStore.readImageRequest`. */
export interface RequestImageResultLike {
  readonly variantId?: string
  readonly bytes?: number
  readonly width?: number
  readonly height?: number
  readonly mediaType?: string
  readonly data?: Uint8Array
}

/** Structural subset of `AttachmentStore` probed on `ctx.attachments`. */
export interface AttachmentStoreLike {
  readImageRequest?: (
    ref: ImageAttachmentRefLike,
    target: ImageRequestTargetLike,
    signal?: AbortSignal,
  ) => Promise<unknown>
}

interface SessionLike {
  readonly events?: readonly { readonly type?: string; readonly data?: unknown }[]
}

interface SessionRegistryLike {
  get?: (sessionId: string) => SessionLike | undefined
}

interface LoggerLike {
  info?(message: string): void
  warn?(message: string): void
}

interface ActiveStreamContext {
  readonly sessionId: string
  readonly turn?: number
  readonly step?: number
  readonly provider?: string
  readonly model?: string
  readonly imageSources: ReadonlyMap<string, CompressedImageSource>
}

/** Type guard for supported image-compression preset names. */
export function isImageCompressionPreset(value: unknown): value is ImageCompressionPreset {
  return value === 'compact' || value === 'balanced' || value === 'quality'
}

/**
 * Resolve the effective compression policy from a preset and optional advanced overrides.
 * @param config - raw user/composition config; omitted fields fall back to preset defaults.
 * @returns resolved positive integer pixel and byte budgets.
 */
export function resolveImageCompressionPolicy(
  config: ImageCompressionConfig | undefined,
): ResolvedImageCompressionPolicy {
  const preset: ImageCompressionPreset = isImageCompressionPreset(config?.preset)
    ? config.preset
    : DEFAULT_IMAGE_COMPRESSION_PRESET
  const base = IMAGE_COMPRESSION_PRESET_SPECS[preset]
  const maxLongEdge = isPositiveSafeInt(config?.maxLongEdge) ? config.maxLongEdge : base.maxLongEdge
  const explicitTargetBytes = isPositiveSafeInt(config?.targetBytes) ? config.targetBytes : undefined
  const rawTargetBytes = explicitTargetBytes ?? base.targetBytes
  const rawMaxBytes = isPositiveSafeInt(config?.maxBytes) ? config.maxBytes : Math.max(base.maxBytes, rawTargetBytes)
  const maxBytes = Math.max(rawMaxBytes, rawTargetBytes)
  return {
    preset,
    maxLongEdge,
    targetBytes: rawTargetBytes,
    maxBytes,
    // Respect explicit `targetBytes` overrides by disabling both relative
    // tightening and preset minimum-savings rejection (retaining only
    // anti-inflation / zero-savings protection on fallback).
    ...(explicitTargetBytes === undefined && base.targetByteRatio !== undefined
      ? { targetByteRatio: base.targetByteRatio }
      : {}),
    ...(explicitTargetBytes === undefined && base.minSavingsRatio !== undefined
      ? { minSavingsRatio: base.minSavingsRatio }
      : {}),
    ...(explicitTargetBytes === undefined && base.minSavedBytes !== undefined
      ? { minSavedBytes: base.minSavedBytes }
      : {}),
  }
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/**
 * Proportionally cap `(width, height)` so neither side exceeds `maxLongEdge`,
 * never enlarging smaller sources. Mirrors DSH's `longEdgeDimensions`.
 */
function capLongEdge(width: number, height: number, maxLongEdge: number): { width: number; height: number } {
  const longEdge = Math.max(width, height)
  if (!Number.isFinite(longEdge) || longEdge <= 0 || longEdge <= maxLongEdge) {
    return { width, height }
  }
  const scale = maxLongEdge / longEdge
  if (width >= height) {
    return {
      width: maxLongEdge,
      height: Math.max(1, Math.round(height * scale)),
    }
  }
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: maxLongEdge,
  }
}

function normalizeMediaType(mediaType: string | undefined): string | undefined {
  if (typeof mediaType !== 'string') return undefined
  const base = mediaType.split(';', 1)[0]?.trim().toLowerCase()
  return base !== undefined && base !== '' ? base : undefined
}

function isLossyOrAnimatedMediaType(mediaType: string | undefined): boolean {
  const normalized = normalizeMediaType(mediaType)
  return normalized === 'image/jpeg' || normalized === 'image/webp' || normalized === 'image/gif'
}

function minRatioBytesWithoutResize(policy: ResolvedImageCompressionPolicy): number {
  const ratio = policy.targetByteRatio
  const minSaved = policy.minSavedBytes
  if (ratio !== undefined
    && Number.isFinite(ratio)
    && ratio > 0
    && ratio < 1
    && minSaved !== undefined
    && Number.isFinite(minSaved)
    && minSaved > 0) {
    return Math.max(
      MIN_RATIO_TIGHTEN_BYTES_WITHOUT_RESIZE,
      Math.ceil(minSaved / (1 - ratio)),
    )
  }
  return MIN_RATIO_TIGHTEN_BYTES_WITHOUT_RESIZE
}

function shouldApplyTargetByteRatio(
  ref: ImageAttachmentRefLike,
  needsResize: boolean,
  policy: ResolvedImageCompressionPolicy,
): boolean {
  if (policy.targetByteRatio === undefined
    || !Number.isFinite(policy.targetByteRatio)
    || policy.targetByteRatio <= 0
    || policy.targetByteRatio >= 1
    || !isPositiveSafeInt(ref.bytes)) {
    return false
  }
  if (needsResize || ref.bytes > policy.targetBytes) {
    return true
  }
  // Already-lossy images (and animated GIFs) within the absolute byte budget
  // skip secondary re-encoding so DSH passes the original bytes through without
  // generation loss or animation frame flattening.
  if (isLossyOrAnimatedMediaType(ref.mediaType)) {
    return false
  }
  if (ref.bytes < minRatioBytesWithoutResize(policy)) {
    return false
  }
  // Only evaluate byte-per-pixel density from genuine attachment dimensions;
  // fallback target dimensions must never manufacture a false low-BPP skip.
  if (isPositiveSafeInt(ref.width) && isPositiveSafeInt(ref.height)) {
    const sourcePixels = ref.width * ref.height
    if (Number.isFinite(sourcePixels)
      && sourcePixels > 0
      && (ref.bytes / sourcePixels) < MIN_RATIO_TIGHTEN_BPP_WITHOUT_RESIZE) {
      return false
    }
  }
  return true
}

/**
 * Clamp one route-supplied `ImageRequestTarget` under the resolved policy.
 *
 * Never enlarges dimensions or relaxes byte budgets beyond what the route
 * originally requested, and preserves aspect ratio so coordinate-sensitive
 * consumers remain consistent.
 *
 * @param ref - durable attachment dimensions.
 * @param target - route-chosen request target.
 * @param policy - resolved plugin compression budgets.
 * @returns tightened request target safe to pass to `AttachmentStore.readImageRequest`.
 */
export function tightenImageRequestTarget<T extends ImageRequestTargetLike>(
  ref: ImageAttachmentRefLike,
  target: T,
  policy: ResolvedImageCompressionPolicy,
): T {
  const sourceWidth = isPositiveSafeInt(ref.width) ? ref.width : target.width
  const sourceHeight = isPositiveSafeInt(ref.height) ? ref.height : target.height
  const byLongEdge = capLongEdge(sourceWidth, sourceHeight, policy.maxLongEdge)

  // Fit inside both the original route target box and the long-edge cap while
  // keeping the source aspect ratio intact.
  let width = byLongEdge.width
  let height = byLongEdge.height
  if (width > target.width || height > target.height) {
    const scale = Math.min(target.width / width, target.height / height)
    width = Math.max(1, Math.min(target.width, Math.round(width * scale)))
    height = Math.max(1, Math.min(target.height, Math.round(height * scale)))
  }

  const maxImageBytes = Math.max(1, Math.min(target.maxImageBytes, policy.maxBytes))
  const needsResize = width < sourceWidth || height < sourceHeight
  let effectiveTargetBytes = policy.targetBytes
  if (shouldApplyTargetByteRatio(ref, needsResize, policy)) {
    const relativeTarget = Math.max(1024, Math.floor(ref.bytes! * policy.targetByteRatio!))
    effectiveTargetBytes = Math.min(effectiveTargetBytes, relativeTarget)
  }
  const imageTargetBytes = Math.max(1, Math.min(target.imageTargetBytes, effectiveTargetBytes, maxImageBytes))

  if (width === target.width
    && height === target.height
    && maxImageBytes === target.maxImageBytes
    && imageTargetBytes === target.imageTargetBytes) {
    return target
  }

  return {
    ...target,
    width,
    height,
    maxImageBytes,
    imageTargetBytes,
  }
}

/** Collect `attachmentId -> 'user' | 'tool'` across the messages of one LLM request. */
export function collectMessageImageSources(messages: unknown): Map<string, CompressedImageSource> {
  const map = new Map<string, CompressedImageSource>()
  if (!Array.isArray(messages)) return map
  for (const msg of messages) {
    if (typeof msg !== 'object' || msg === null) continue
    const role = (msg as { role?: unknown }).role
    const content = (msg as { content?: unknown }).content
    if (!Array.isArray(content)) continue
    const source: CompressedImageSource = role === 'user' ? 'user' : 'tool'
    for (const block of content) {
      if (typeof block !== 'object' || block === null) continue
      const candidate = block as { type?: unknown; attachment?: { attachmentId?: unknown } }
      if (candidate.type !== 'image') continue
      const attachmentId = candidate.attachment?.attachmentId
      if (typeof attachmentId === 'string' && attachmentId !== '' && !map.has(attachmentId)) {
        map.set(attachmentId, source)
      }
    }
  }
  return map
}

function dedupeKey(attachmentId: string, variantId: string): string {
  return `${attachmentId}\0${variantId}`
}

function latestSessionStep(session: SessionLike | undefined): { turn?: number; step?: number } {
  const events = session?.events
  if (!Array.isArray(events)) return {}
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev?.type !== 'step/start') continue
    const data = ev.data as { turn?: unknown; step?: unknown } | undefined
    const turn = typeof data?.turn === 'number' && Number.isFinite(data.turn) ? data.turn : undefined
    const step = typeof data?.step === 'number' && Number.isFinite(data.step) ? data.step : undefined
    return {
      ...(turn !== undefined ? { turn } : {}),
      ...(step !== undefined ? { step } : {}),
    }
  }
  return {}
}

function sessionAlreadyRecorded(session: SessionLike, attachmentId: string, variantId: string): boolean {
  const events = session.events
  if (!Array.isArray(events)) return false
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev?.type !== IMAGE_COMPRESSED_EVENT_TYPE) continue
    const data = ev.data as { attachmentId?: unknown; variantId?: unknown } | undefined
    if (data?.attachmentId === attachmentId && data?.variantId === variantId) return true
  }
  return false
}

export interface RequestImageCompressionOptions {
  readonly ctx: Context
  readonly isEnabled: () => boolean
  readonly getPolicy: () => ResolvedImageCompressionPolicy
  readonly compressionLog?: ImageCompressionLog
  /** Persist the compressed request bytes for the comparison preview (best-effort). */
  readonly saveImagePreview?: (variantId: string, data: Uint8Array) => Promise<void>
  readonly logger?: LoggerLike
}

/**
 * Install the optional `ctx.attachments.readImageRequest` wrapper and
 * pass-through `llm/stream` context propagator.
 *
 * Uses Cordis optional injection (`ctx.inject(['attachments'], ...)`) so
 * profiles without an attachment store stay unaffected, and restores the exact
 * own-property / prototype state of `readImageRequest` when disposed.
 */
/** Bounded LRU capacity for per-session image compression dedupe sets. */
export const REQUEST_IMAGE_COMPRESSION_SESSION_CACHE_MAX = 500

/** Bounded LRU capacity for in-process original-passthrough fallback memoization. */
export const REQUEST_IMAGE_COMPRESSION_FALLBACK_CACHE_MAX = 500

function readResultBytes(rawResult: unknown): number | undefined {
  if (typeof rawResult !== 'object' || rawResult === null) return undefined
  const result = rawResult as RequestImageResultLike
  const bytes = typeof result.bytes === 'number' ? result.bytes : result.data?.byteLength
  return typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? bytes : undefined
}

function canFallbackToOriginal(
  ref: ImageAttachmentRefLike,
  routeTarget: ImageRequestTargetLike,
): ref is ImageAttachmentRefLike & { readonly bytes: number } {
  return isPositiveSafeInt(ref.bytes)
    && isPositiveSafeInt(ref.width)
    && isPositiveSafeInt(ref.height)
    && ref.width <= routeTarget.width
    && ref.height <= routeTarget.height
    && ref.bytes <= routeTarget.imageTargetBytes
    && ref.bytes <= routeTarget.maxImageBytes
}

function isHostOriginalPassthrough(
  ref: ImageAttachmentRefLike,
  effectiveTarget: ImageRequestTargetLike,
): boolean {
  return isPositiveSafeInt(ref.bytes)
    && isPositiveSafeInt(ref.width)
    && isPositiveSafeInt(ref.height)
    && effectiveTarget.width >= ref.width
    && effectiveTarget.height >= ref.height
    && ref.bytes <= effectiveTarget.imageTargetBytes
}

function shouldFallbackForInsufficientSavings(
  originalBytes: number,
  resultBytes: number,
  policy: ResolvedImageCompressionPolicy,
): boolean {
  const savedBytes = originalBytes - resultBytes
  // Always reject size inflation or zero-byte lossy re-encoding.
  if (savedBytes <= 0) return true
  if (policy.minSavedBytes !== undefined
    && Number.isFinite(policy.minSavedBytes)
    && policy.minSavedBytes > 0
    && savedBytes < policy.minSavedBytes) {
    return true
  }
  if (policy.minSavingsRatio !== undefined
    && Number.isFinite(policy.minSavingsRatio)
    && policy.minSavingsRatio > 0
    && (savedBytes / originalBytes) < policy.minSavingsRatio) {
    return true
  }
  return false
}

function buildPassthroughTarget(
  ref: ImageAttachmentRefLike & { readonly bytes: number },
  routeTarget: ImageRequestTargetLike,
): ImageRequestTargetLike {
  return {
    ...routeTarget,
    imageTargetBytes: Math.min(routeTarget.maxImageBytes, Math.max(routeTarget.imageTargetBytes, ref.bytes)),
  }
}

function fallbackCacheKey(
  ref: ImageAttachmentRefLike,
  routeTarget: ImageRequestTargetLike,
  tighter: ImageRequestTargetLike,
  policy: ResolvedImageCompressionPolicy,
): string | undefined {
  if (typeof ref.attachmentId !== 'string' || ref.attachmentId === '') return undefined
  return [
    ref.attachmentId,
    routeTarget.imageTargetBytes,
    tighter.width,
    tighter.height,
    tighter.imageTargetBytes,
    tighter.maxImageBytes,
    policy.minSavingsRatio ?? '',
    policy.minSavedBytes ?? '',
  ].join('\0')
}

export interface RequestImageCompressionHandle {
  /** Wait for any in-flight background preview disk writes to settle (used before directory migration). */
  readonly flushPreviews: () => Promise<void>
}

export function mountRequestImageCompression(options: RequestImageCompressionOptions): RequestImageCompressionHandle {
  const { ctx, isEnabled, getPolicy, compressionLog, saveImagePreview, logger } = options
  const streamContext = new AsyncLocalStorage<ActiveStreamContext>()
  const recordedBySession = new Map<string, Set<string>>()
  const fallbackToOriginalCache = new Set<string>()
  const pendingPreviewWrites = new Set<Promise<void>>()
  let disposed = false
  const hasFallbackEntry = (key: string): boolean => {
    if (!fallbackToOriginalCache.has(key)) return false
    fallbackToOriginalCache.delete(key)
    fallbackToOriginalCache.add(key)
    return true
  }
  const rememberFallbackEntry = (key: string): void => {
    if (fallbackToOriginalCache.has(key)) {
      fallbackToOriginalCache.delete(key)
    }
    fallbackToOriginalCache.add(key)
    while (fallbackToOriginalCache.size > REQUEST_IMAGE_COMPRESSION_FALLBACK_CACHE_MAX) {
      const oldestKey = fallbackToOriginalCache.keys().next().value
      if (oldestKey === undefined) break
      fallbackToOriginalCache.delete(oldestKey)
    }
  }
  const getRecordedSession = (sessionId: string): Set<string> | undefined => {
    const existing = recordedBySession.get(sessionId)
    if (existing === undefined) return undefined
    recordedBySession.delete(sessionId)
    recordedBySession.set(sessionId, existing)
    return existing
  }
  const setRecordedSession = (sessionId: string, seen: Set<string>): void => {
    if (recordedBySession.has(sessionId)) {
      recordedBySession.delete(sessionId)
    }
    recordedBySession.set(sessionId, seen)
    while (recordedBySession.size > REQUEST_IMAGE_COMPRESSION_SESSION_CACHE_MAX) {
      const oldestKey = recordedBySession.keys().next().value
      if (oldestKey === undefined) break
      recordedBySession.delete(oldestKey)
    }
  }

  // Hydrate the bounded in-memory dedupe cache once from the durable ledger so
  // restarting DSH does not re-emit `kind: 'compressed'` for images that were
  // already compressed in previous runs.
  let hydrated = compressionLog === undefined
  const hydrationPromise: Promise<void> = compressionLog === undefined
    ? Promise.resolve()
    : compressionLog.readAll().then((records) => {
      if (disposed) return
      const bySession = new Map<string, { lastTs: number; keys: Set<string> }>()
      for (const rec of records) {
        let entry = bySession.get(rec.sessionId)
        if (entry === undefined) {
          entry = { lastTs: rec.ts, keys: new Set<string>() }
          bySession.set(rec.sessionId, entry)
        } else if (rec.ts > entry.lastTs) {
          entry.lastTs = rec.ts
        }
        entry.keys.add(dedupeKey(rec.attachmentId, rec.variantId))
      }
      const recentSessions = [...bySession.entries()]
        .sort((a, b) => a[1].lastTs - b[1].lastTs)
        .slice(-REQUEST_IMAGE_COMPRESSION_SESSION_CACHE_MAX)
      for (const [sessionId, entry] of recentSessions) {
        const existing = getRecordedSession(sessionId)
        if (existing !== undefined) {
          for (const key of entry.keys) existing.add(key)
        } else {
          setRecordedSession(sessionId, entry.keys)
        }
      }
    }).catch(() => {
      // Best-effort hydration: fall back to live in-memory dedupe on read error.
    }).finally(() => {
      hydrated = true
    })

  const recordCompressionIfNeeded = async (
    ref: ImageAttachmentRefLike,
    policy: ResolvedImageCompressionPolicy,
    rawResult: unknown,
  ): Promise<void> => {
    const active = streamContext.getStore()
    if (active === undefined) return
    const attachmentId = typeof ref.attachmentId === 'string' && ref.attachmentId !== '' ? ref.attachmentId : undefined
    if (attachmentId === undefined) return

    const result = (typeof rawResult === 'object' && rawResult !== null)
      ? rawResult as RequestImageResultLike
      : undefined
    const compressedBytes = typeof result?.bytes === 'number'
      ? result.bytes
      : result?.data?.byteLength
    const compressedWidth = typeof result?.width === 'number' ? result.width : undefined
    const compressedHeight = typeof result?.height === 'number' ? result.height : undefined
    const originalBytes = typeof ref.bytes === 'number' ? ref.bytes : undefined
    if (compressedBytes === undefined || compressedWidth === undefined || compressedHeight === undefined || originalBytes === undefined) {
      return
    }
    // Only report compression when byte size actually dropped; emitting a
    // "saved 0 B" event when re-encoding kept or increased size is misleading.
    if (!Number.isFinite(compressedBytes)
      || !Number.isFinite(originalBytes)
      || !Number.isFinite(compressedWidth)
      || !Number.isFinite(compressedHeight)
      || compressedBytes >= originalBytes) {
      return
    }

    const variantId = typeof result?.variantId === 'string' && result.variantId !== ''
      ? result.variantId
      : `${policy.preset}:${compressedWidth}x${compressedHeight}:${compressedBytes}`

    const source = active.imageSources.get(attachmentId) ?? 'user'
    const mediaType = typeof result?.mediaType === 'string' ? result.mediaType : (ref.mediaType ?? 'image/jpeg')
    const name = typeof ref.name === 'string' && ref.name !== '' ? ref.name : undefined
    const ts = Date.now()

    if (!hydrated) {
      await hydrationPromise
    }
    if (disposed) return
    const sessions = (ctx as unknown as { get?: (name: string) => unknown }).get?.('sessions') as SessionRegistryLike | undefined
    const session = sessions?.get?.(active.sessionId)
    let seen = getRecordedSession(active.sessionId)
    const key = dedupeKey(attachmentId, variantId)
    let isFirstInSession = seen?.has(key) !== true
    if (isFirstInSession && session !== undefined && sessionAlreadyRecorded(session, attachmentId, variantId)) {
      if (seen === undefined) {
        seen = new Set<string>()
        setRecordedSession(active.sessionId, seen)
      }
      seen.add(key)
      isFirstInSession = false
    } else if (isFirstInSession) {
      if (seen === undefined) {
        seen = new Set<string>()
        setRecordedSession(active.sessionId, seen)
      }
      seen.add(key)
    }

    if (compressionLog !== undefined) {
      const stepInfo = (active.turn !== undefined && active.step !== undefined)
        ? { turn: active.turn, step: active.step }
        : latestSessionStep(session)
      const turn = active.turn ?? stepInfo.turn
      const step = active.step ?? stepInfo.step
      const logRecord: ImageCompressionLogRecord = {
        ts,
        day: localDayKeyOf(ts),
        sessionId: active.sessionId,
        ...(turn !== undefined ? { turn } : {}),
        ...(step !== undefined ? { step } : {}),
        ...(active.provider !== undefined ? { provider: active.provider } : {}),
        ...(active.model !== undefined ? { model: active.model } : {}),
        attachmentId,
        variantId,
        source,
        preset: policy.preset,
        originalWidth: ref.width,
        originalHeight: ref.height,
        originalBytes,
        compressedWidth,
        compressedHeight,
        compressedBytes,
        savedBytes: originalBytes - compressedBytes,
        mediaType,
        ...(typeof ref.mediaType === 'string' && ref.mediaType !== '' ? { originalMediaType: ref.mediaType } : {}),
        ...(name !== undefined ? { name } : {}),
        kind: isFirstInSession ? 'compressed' : 'reused',
      }
      void compressionLog.append(logRecord)
      if (isFirstInSession && saveImagePreview !== undefined) {
        const previewBytes = result?.data
        if (previewBytes !== undefined && previewBytes.byteLength > 0) {
          // Persist the compressed preview asynchronously so disk I/O never
          // blocks model request dispatch; `flushPreviews()` awaits all pending
          // writes prior to data-directory relocation.
          const writeTask = Promise.resolve()
            .then(() => saveImagePreview(variantId, previewBytes))
            .catch((err: unknown) => {
              logger?.warn?.(
                `[token-usage-context-health] failed to store compressed image preview: ${err instanceof Error ? err.message : String(err)}`,
              )
            })
            .finally(() => {
              pendingPreviewWrites.delete(writeTask)
            })
          pendingPreviewWrites.add(writeTask)
        }
      }
    }
  }

  // Pass-through waterfall that binds `sessionId` and per-image role into
  // AsyncLocalStorage so `readImageRequest` knows which session triggered it.
  ctx.inject(['llm'] as never, (llmCtx: Context) => {
    llmCtx.on('llm/stream', function (
      reqOptions: GenerateOptions,
      next: () => AsyncIterable<StreamChunk>,
    ): AsyncIterable<StreamChunk> {
      const raw = reqOptions as {
        sessionId?: unknown
        turn?: unknown
        step?: unknown
        provider?: unknown
        model?: unknown
        messages?: unknown
      }
      const sessionId = raw.sessionId
      if (!isEnabled() || typeof sessionId !== 'string' || sessionId === '') {
        return next()
      }
      // Always bind the active session context even if initial `messages` carry
      // no image refs (e.g. injected downstream or resolved lazily), falling
      // back to `'user'` attribution so real compressions are never dropped.
      const imageSources = collectMessageImageSources(raw.messages)
      const active: ActiveStreamContext = {
        sessionId,
        ...(typeof raw.turn === 'number' && Number.isFinite(raw.turn) ? { turn: raw.turn } : {}),
        ...(typeof raw.step === 'number' && Number.isFinite(raw.step) ? { step: raw.step } : {}),
        ...(typeof raw.provider === 'string' && raw.provider !== '' ? { provider: raw.provider } : {}),
        ...(typeof raw.model === 'string' && raw.model !== '' ? { model: raw.model } : {}),
        imageSources,
      }
      return (async function* (): AsyncGenerator<StreamChunk, void, undefined> {
        const iterable = streamContext.run(active, () => next())
        const iterator = iterable[Symbol.asyncIterator]()
        try {
          for (;;) {
            const step = await streamContext.run(active, () => iterator.next())
            if (step.done === true) return
            yield step.value
          }
        } finally {
          if (typeof iterator.return === 'function') {
            await iterator.return()
          }
        }
      })()
    })
  })

  ctx.inject(['attachments'] as never, (attachCtx: Context) => {
    const attachments = (attachCtx as unknown as { attachments?: AttachmentStoreLike }).attachments
    if (attachments === undefined || typeof attachments.readImageRequest !== 'function') {
      logger?.info?.('[token-usage-context-health] attachments.readImageRequest is unavailable; request image compression inactive.')
      return
    }
    attachCtx.effect(() => {
      const ownDescriptor = Object.getOwnPropertyDescriptor(attachments, 'readImageRequest')
      const original = attachments.readImageRequest!
      const wrapped: NonNullable<AttachmentStoreLike['readImageRequest']> = async (ref, target, signal) => {
        if (!isEnabled()) {
          return original.call(attachments, ref, target, signal)
        }
        const policy = getPolicy()
        const tighter = tightenImageRequestTarget(ref, target, policy)
        if (tighter === target) {
          return original.call(attachments, ref, target, signal)
        }

        const canFallback = canFallbackToOriginal(ref, target)
        const alreadyPassthrough = isHostOriginalPassthrough(ref, tighter)
        const fbKey = (canFallback && !alreadyPassthrough)
          ? fallbackCacheKey(ref, target, tighter, policy)
          : undefined

        // Memoized in-process fallback: skip redundant reads of the low-savings
        // tightened variant on subsequent turns while remaining strictly pure in
        // `(ref, target, policy)` across restarts.
        if (canFallback && fbKey !== undefined && hasFallbackEntry(fbKey)) {
          const passthroughTarget = buildPassthroughTarget(ref, target)
          try {
            const fallback = await original.call(attachments, ref, passthroughTarget, signal)
            const fallbackBytes = readResultBytes(fallback)
            if (fallbackBytes !== undefined && fallbackBytes <= target.maxImageBytes) {
              return fallback
            }
          } catch (err) {
            if (signal?.aborted) throw err
            logger?.warn?.(
              `[token-usage-context-health] cached original pass-through fallback failed; retrying tightened read: ${err instanceof Error ? err.message : String(err)}`,
            )
          }
          fallbackToOriginalCache.delete(fbKey)
        }

        const result = await original.call(attachments, ref, tighter, signal)
        const resultBytes = readResultBytes(result)
        // When `tighter` already satisfies DSH's zero-reencode pass-through
        // condition and the host returned original-sized bytes, avoid a
        // redundant pass-through call and do not pollute the fallback LRU.
        if (alreadyPassthrough && (resultBytes === undefined || resultBytes === ref.bytes)) {
          return result
        }

        // Guard against size inflation and low-savings lossy re-encodes when the
        // original already fits the route's dimensions and hard byte cap.
        if (resultBytes !== undefined
          && canFallback
          && shouldFallbackForInsufficientSavings(ref.bytes, resultBytes, policy)) {
          const passthroughTarget = buildPassthroughTarget(ref, target)
          try {
            const fallback = await original.call(attachments, ref, passthroughTarget, signal)
            const fallbackBytes = readResultBytes(fallback)
            if (fallbackBytes !== undefined && fallbackBytes <= target.maxImageBytes) {
              if (fbKey !== undefined) {
                rememberFallbackEntry(fbKey)
              }
              return fallback
            }
          } catch (err) {
            if (signal?.aborted) throw err
            logger?.warn?.(
              `[token-usage-context-health] original pass-through fallback failed; keeping tightened image: ${err instanceof Error ? err.message : String(err)}`,
            )
          }
        }

        await recordCompressionIfNeeded(ref, policy, result)
        return result
      }
      attachments.readImageRequest = wrapped
      return () => {
        fallbackToOriginalCache.clear()
        // Inspect the own property descriptor rather than `attachments.readImageRequest`
        // directly: Cordis service proxies re-bind function properties on `get`, so
        // `attachments.readImageRequest === wrapped` would fail on a proxied service.
        const currentDescriptor = Object.getOwnPropertyDescriptor(attachments, 'readImageRequest')
        if (currentDescriptor?.value !== wrapped) return
        if (ownDescriptor !== undefined) {
          Object.defineProperty(attachments, 'readImageRequest', ownDescriptor)
        } else {
          delete attachments.readImageRequest
        }
      }
    }, 'token-usage-context-health: request image compression')
  })

  ctx.effect(() => () => {
    disposed = true
    recordedBySession.clear()
    fallbackToOriginalCache.clear()
  }, 'token-usage-context-health: clear image compression dedupe cache')

  return {
    flushPreviews: async () => {
      while (pendingPreviewWrites.size > 0) {
        await Promise.allSettled([...pendingPreviewWrites])
      }
    },
  }
}
