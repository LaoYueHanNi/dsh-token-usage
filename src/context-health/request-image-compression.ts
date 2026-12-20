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
 * When a request image is actually tightened during an active LLM stream, an
 * `ignorable: true` session event (`token-usage/image-compressed`, no
 * `surfaceOp`, never model-visible) is recorded once per `(sessionId,
 * attachmentId, variantId)` so the conversation UI can surface both the
 * compact inline notice under the message and the composer-dock summary pill.
 *
 * @module token-usage/context-health/request-image-compression
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { localDayKeyOf } from './advisory-log.ts'
import type { ImageCompressionConfig, ImageCompressionPreset } from './contract.ts'
import type { ImageCompressionLog, ImageCompressionLogRecord } from './image-compression-log.ts'

/** Custom ignorable session event type emitted when the plugin tightens a request image. */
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
}

/** Built-in preset definitions tuned for low-bandwidth gateways without hurting legibility. */
export const IMAGE_COMPRESSION_PRESET_SPECS: Readonly<Record<ImageCompressionPreset, ResolvedImageCompressionPolicy>> = {
  compact: {
    preset: 'compact',
    maxLongEdge: 1024,
    targetBytes: 150 * 1024,
    maxBytes: 250 * 1024,
  },
  balanced: {
    preset: 'balanced',
    maxLongEdge: 1280,
    targetBytes: 250 * 1024,
    maxBytes: 400 * 1024,
  },
  quality: {
    preset: 'quality',
    maxLongEdge: 1568,
    targetBytes: 450 * 1024,
    maxBytes: 700 * 1024,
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
  append?: (type: string, data: unknown, options?: { ignorable?: boolean }) => unknown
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
  const rawTargetBytes = isPositiveSafeInt(config?.targetBytes) ? config.targetBytes : base.targetBytes
  const rawMaxBytes = isPositiveSafeInt(config?.maxBytes) ? config.maxBytes : Math.max(base.maxBytes, rawTargetBytes)
  const maxBytes = Math.max(rawMaxBytes, rawTargetBytes)
  return {
    preset,
    maxLongEdge,
    targetBytes: rawTargetBytes,
    maxBytes,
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
  const imageTargetBytes = Math.max(1, Math.min(target.imageTargetBytes, policy.targetBytes, maxImageBytes))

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

export function mountRequestImageCompression(options: RequestImageCompressionOptions): void {
  const { ctx, isEnabled, getPolicy, compressionLog, logger } = options
  const streamContext = new AsyncLocalStorage<ActiveStreamContext>()
  const recordedBySession = new Map<string, Set<string>>()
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

  const recordCompressionIfNeeded = (
    ref: ImageAttachmentRefLike,
    policy: ResolvedImageCompressionPolicy,
    rawResult: unknown,
  ): void => {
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
    const actuallyReduced = compressedBytes < originalBytes
      || compressedWidth < ref.width
      || compressedHeight < ref.height
    if (!actuallyReduced) return

    const variantId = typeof result?.variantId === 'string' && result.variantId !== ''
      ? result.variantId
      : `${policy.preset}:${compressedWidth}x${compressedHeight}:${compressedBytes}`

    const source = active.imageSources.get(attachmentId) ?? 'user'
    const mediaType = typeof result?.mediaType === 'string' ? result.mediaType : (ref.mediaType ?? 'image/jpeg')
    const name = typeof ref.name === 'string' && ref.name !== '' ? ref.name : undefined

    const sessions = (ctx as unknown as { sessions?: SessionRegistryLike }).sessions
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
    }

    if (isFirstInSession && session !== undefined && typeof session.append === 'function') {
      if (seen === undefined) {
        seen = new Set<string>()
        setRecordedSession(active.sessionId, seen)
      }
      seen.add(key)
      const payload: ImageCompressedEventData = {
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
        mediaType,
        ...(name !== undefined ? { name } : {}),
      }
      try {
        session.append(IMAGE_COMPRESSED_EVENT_TYPE, payload, { ignorable: true })
      } catch (_appendFailure) {
        // Best-effort UI notification: never interrupt or fail the model request.
        seen.delete(key)
      }
    }

    if (compressionLog !== undefined) {
      const ts = Date.now()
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
        savedBytes: Math.max(0, originalBytes - compressedBytes),
        mediaType,
        ...(name !== undefined ? { name } : {}),
        kind: isFirstInSession ? 'compressed' : 'reused',
      }
      void compressionLog.append(logRecord)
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
      const imageSources = collectMessageImageSources(raw.messages)
      if (imageSources.size === 0) {
        return next()
      }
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
        const result = await original.call(attachments, ref, tighter, signal)
        if (tighter !== target) {
          recordCompressionIfNeeded(ref, policy, result)
        }
        return result
      }
      attachments.readImageRequest = wrapped
      return () => {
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
    recordedBySession.clear()
  }, 'token-usage-context-health: clear image compression dedupe cache')
}
