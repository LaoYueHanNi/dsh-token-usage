/**
 * Plugin-owned compressed-image preview cache and read helpers backing the
 * composer pill's before/after comparison dialog.
 *
 * The durable ledger (`image-compressions.jsonl`) records metadata only, while
 * the model-bound bytes live in DSH's own request-image cache keyed by
 * `variantId`. That cache is disposable (DSH may clear it at any time), so the
 * interceptor also keeps one copy of each first-seen compressed variant under
 * `<dataDir>/image-previews/<hash>` for a stable, plugin-owned comparison
 * source. Originals are never copied: they are read back from the DSH
 * attachment store through their durable `attachmentId`.
 *
 * @module token-usage/context-health/image-compression-preview
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { ImageCompressionLogRecord } from './image-compression-log.ts'

/** Subdirectory under `<dataDir>` holding compressed preview copies. */
export const IMAGE_PREVIEWS_DIR = 'image-previews'

/** Maximum retention age (30 days) for plugin-owned compressed previews. */
export const IMAGE_PREVIEW_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

/** Maximum cumulative disk budget (100 MiB) for plugin-owned compressed previews. */
export const IMAGE_PREVIEW_MAX_TOTAL_BYTES = 100 * 1024 * 1024

/** Maximum file count retained inside `<dataDir>/image-previews/`. */
export const IMAGE_PREVIEW_MAX_FILES = 500

/** Grace age (1 hour) before removing crash-leftover `.tmp` files during pruning. */
export const IMAGE_PREVIEW_STALE_TMP_AGE_MS = 60 * 60 * 1000

/** Minimum interval between automatic throttled prunes for the same data directory. */
export const IMAGE_PREVIEW_PRUNE_MIN_INTERVAL_MS = 60_000

/** Number of new preview writes that triggers an automatic prune regardless of interval. */
export const IMAGE_PREVIEW_PRUNE_EVERY_WRITES = 8

/** File-name pattern of crash-leftover temporary preview files. */
export const IMAGE_PREVIEW_TMP_FILE_PATTERN = /^[0-9a-f]{64}\.[0-9a-f-]+\.tmp$/u

const MAX_TRACKED_PRUNE_DIRS = 64

/** Options controlling bounded eviction of `<dataDir>/image-previews/`. */
export interface ImagePreviewPruneOptions {
  /** Max file age in ms; set to `Infinity` to disable TTL eviction. Defaults to 30 days. */
  readonly maxAgeMs?: number
  /** Max cumulative byte budget across retained previews. Defaults to 100 MiB. */
  readonly maxTotalBytes?: number
  /** Max retained preview file count. Defaults to 500. */
  readonly maxFiles?: number
  /** Minimum age in ms before removing crash-leftover `.tmp` siblings. Defaults to 1 hour. */
  readonly staleTmpAgeMs?: number
  /** Variant ids exempt from eviction during this pass (e.g. a just-written file). */
  readonly protectVariantIds?: readonly string[]
  /** Clock override for deterministic tests (defaults to `Date.now()`). */
  readonly nowMs?: number
}

/** Summary returned by {@link pruneImageCompressedPreviews}. */
export interface ImagePreviewPruneResult {
  readonly removed: number
  readonly freedBytes: number
  readonly removedTmp: number
}

/** Optional controls for {@link writeImageCompressedPreview}. */
export interface WriteImagePreviewOptions {
  /** Pass `false` to skip automatic pruning, or explicit limits to prune immediately. */
  readonly prune?: false | ImagePreviewPruneOptions
  /** Clock override for deterministic tests (defaults to `Date.now()`). */
  readonly nowMs?: number
}

interface PruneThrottleState {
  lastPrunedAt: number
  writesSincePrune: number
}

const pruneChainsByDir = new Map<string, Promise<unknown>>()
const pruneThrottleByDir = new Map<string, PruneThrottleState>()

function recordPruneThrottle(dataDir: string, state: PruneThrottleState): void {
  if (pruneThrottleByDir.has(dataDir)) {
    pruneThrottleByDir.delete(dataDir)
  }
  pruneThrottleByDir.set(dataDir, state)
  while (pruneThrottleByDir.size > MAX_TRACKED_PRUNE_DIRS) {
    const oldest = pruneThrottleByDir.keys().next().value
    if (oldest === undefined) break
    pruneThrottleByDir.delete(oldest)
  }
}

function enqueueDirPrune<T>(dataDir: string, task: () => Promise<T>): Promise<T> {
  const prev = pruneChainsByDir.get(dataDir) ?? Promise.resolve()
  const run = prev.catch(() => undefined).then(task)
  pruneChainsByDir.set(dataDir, run)
  void run.finally(() => {
    if (pruneChainsByDir.get(dataDir) === run) {
      pruneChainsByDir.delete(dataDir)
    }
  })
  return run
}

const SHA256_VARIANT_ID = /^sha256:([a-f0-9]{64})$/u
const SHA256_ATTACHMENT_ID = /^sha256:([a-f0-9]{64})$/u
const ORIGINAL_HOST_PATH = /^([\s\S]*)[\\/]attachments[\\/]v1[\\/]objects[\\/][0-9a-f]{2}[\\/][0-9a-f]{64}$/u

/** Raster image formats stored by the DSH attachment store. */
export type PreviewImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

const PREVIEW_MEDIA_TYPES: readonly PreviewImageMediaType[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

/** Which side of one compression record a preview request asks for. */
export type ImageCompressionPreviewKind = 'original' | 'compressed'

/** Durable original-image reference reconstructed from one ledger record. */
export interface PreviewAttachmentRef {
  readonly attachmentId: string
  readonly mediaType: PreviewImageMediaType
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly name?: string
}

/** Minimal reference accepted by `AttachmentStore.imageHostPath` (it dereferences only the id). */
export interface PreviewHostPathRef {
  readonly attachmentId: string
}

/** Structural subset of DSH `AttachmentStore` used by the preview reader. */
export interface PreviewAttachmentStoreLike {
  readImage?(ref: PreviewAttachmentRef): Promise<{ readonly data?: Uint8Array } | undefined>
  imageHostPath?(ref: PreviewHostPathRef): string | undefined
}

/** Metadata and bytes of one available preview side. */
export interface ImageCompressionPreview {
  readonly data: Uint8Array
  readonly mediaType: PreviewImageMediaType
}

/** Dependencies of {@link readImageCompressionPreview}. */
export interface ImageCompressionPreviewDeps {
  /** Reads the plugin data directory currently in force (may relocate live). */
  readonly dataDir: () => string
  /** Optional `ctx.attachments` lookup; omitted when the host has no attachment store. */
  readonly attachments?: () => PreviewAttachmentStoreLike | undefined
}

/** Whether `value` is one of the raster media types the attachment store admits. */
export function isPreviewImageMediaType(value: unknown): value is PreviewImageMediaType {
  return typeof value === 'string' && (PREVIEW_MEDIA_TYPES as readonly string[]).includes(value)
}

/** Sniff the encoded image format from its leading bytes without decoding the raster. */
export function sniffImageMediaType(data: Uint8Array): PreviewImageMediaType | undefined {
  if (data.length >= 8
    && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
    && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a) return 'image/png'
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length >= 6) {
    const ascii = (start: number, end: number): string => String.fromCharCode(...data.subarray(start, end))
    if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return 'image/gif'
    if (data.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp'
  }
  return undefined
}

/** Stable filesystem-safe file name for one recorded `variantId`. */
export function imagePreviewFileName(variantId: string): string {
  const sha256 = SHA256_VARIANT_ID.exec(variantId)
  return sha256?.[1] ?? createHash('sha256').update(variantId).digest('hex')
}

/** Absolute host path of the plugin-owned compressed preview for one variant. */
export function imagePreviewPath(dataDir: string, variantId: string): string {
  return join(dataDir, IMAGE_PREVIEWS_DIR, imagePreviewFileName(variantId))
}

/**
 * Enforce TTL, total-byte, and file-count bounds on `<dataDir>/image-previews/`,
 * evicting the oldest un-protected plugin-owned preview files first and removing
 * stale crash-leftover `.tmp` siblings while leaving unknown user files intact.
 */
export async function pruneImageCompressedPreviews(
  dataDir: string,
  options: ImagePreviewPruneOptions = {},
): Promise<ImagePreviewPruneResult> {
  return enqueueDirPrune(dataDir, async () => {
    const previewsDir = join(dataDir, IMAGE_PREVIEWS_DIR)
    const entries = await readdir(previewsDir, { withFileTypes: true }).catch(() => null)
    if (entries === null || entries.length === 0) {
      return { removed: 0, freedBytes: 0, removedTmp: 0 }
    }

    const nowMs = options.nowMs ?? Date.now()
    const maxAgeMs = options.maxAgeMs ?? IMAGE_PREVIEW_MAX_AGE_MS
    const maxTotalBytes = options.maxTotalBytes ?? IMAGE_PREVIEW_MAX_TOTAL_BYTES
    const maxFiles = options.maxFiles ?? IMAGE_PREVIEW_MAX_FILES
    const staleTmpAgeMs = options.staleTmpAgeMs ?? IMAGE_PREVIEW_STALE_TMP_AGE_MS
    const protectedNames = new Set((options.protectVariantIds ?? []).map(imagePreviewFileName))

    interface PreviewEntry {
      readonly name: string
      readonly path: string
      readonly size: number
      readonly mtimeMs: number
      readonly protected: boolean
    }

    const previews: PreviewEntry[] = []
    let removedTmp = 0

    for (const entry of entries) {
      if (!entry.isFile()) continue
      const fullPath = join(previewsDir, entry.name)
      if (IMAGE_PREVIEW_TMP_FILE_PATTERN.test(entry.name)) {
        const st = await stat(fullPath).catch(() => null)
        if (st !== null && (nowMs - st.mtimeMs) >= staleTmpAgeMs) {
          await rm(fullPath, { force: true }).catch(() => undefined)
          removedTmp += 1
        }
        continue
      }
      if (!IMAGE_PREVIEW_FILE_PATTERN.test(entry.name)) continue
      const st = await stat(fullPath).catch(() => null)
      if (st === null) continue
      previews.push({
        name: entry.name,
        path: fullPath,
        size: st.size,
        mtimeMs: st.mtimeMs,
        protected: protectedNames.has(entry.name),
      })
    }

    let removed = 0
    let freedBytes = 0
    const retained: PreviewEntry[] = []

    // Phase 1: TTL eviction for expired non-protected previews.
    const checkTtl = Number.isFinite(maxAgeMs) && maxAgeMs >= 0
    for (const item of previews) {
      if (checkTtl && !item.protected && (nowMs - item.mtimeMs) > maxAgeMs) {
        await rm(item.path, { force: true }).catch(() => undefined)
        removed += 1
        freedBytes += item.size
      } else {
        retained.push(item)
      }
    }

    // Phase 2: Oldest-first eviction until file count and total bytes fit limits.
    let remainingCount = retained.length
    let remainingBytes = retained.reduce((sum, item) => sum + item.size, 0)
    if (remainingCount > maxFiles || remainingBytes > maxTotalBytes) {
      retained.sort((left, right) => left.mtimeMs - right.mtimeMs || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
      for (const item of retained) {
        if (remainingCount <= maxFiles && remainingBytes <= maxTotalBytes) break
        if (item.protected) continue
        await rm(item.path, { force: true }).catch(() => undefined)
        removed += 1
        freedBytes += item.size
        remainingCount -= 1
        remainingBytes -= item.size
      }
    }

    return { removed, freedBytes, removedTmp }
  })
}

/**
 * Persist the compressed request bytes for one variant. Idempotent: an existing
 * preview wins because a variant id is content-addressed and immutable (its
 * mtime is refreshed so cross-session reuse keeps hot previews from evicting).
 * After writing a new preview, automatically enforces bounded TTL / byte /
 * count retention on a lightweight per-directory throttle.
 */
export async function writeImageCompressedPreview(
  dataDir: string,
  variantId: string,
  data: Uint8Array,
  options?: WriteImagePreviewOptions,
): Promise<void> {
  if (data.byteLength === 0) return
  const path = imagePreviewPath(dataDir, variantId)
  const nowMs = options?.nowMs ?? Date.now()
  if (await stat(path).then(() => true, () => false)) {
    const touch = new Date(nowMs)
    await utimes(path, touch, touch).catch(() => undefined)
    return
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, data, { mode: 0o600, flag: 'wx' })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }

  if (options?.prune === false) return
  if (options?.prune !== undefined) {
    const explicit = options.prune
    await pruneImageCompressedPreviews(dataDir, {
      ...explicit,
      protectVariantIds: [...(explicit.protectVariantIds ?? []), variantId],
      ...(explicit.nowMs === undefined && options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    }).catch(() => undefined)
    return
  }

  const prev = pruneThrottleByDir.get(dataDir)
  const writes = (prev?.writesSincePrune ?? 0) + 1
  const shouldPrune = prev === undefined
    || writes >= IMAGE_PREVIEW_PRUNE_EVERY_WRITES
    || (nowMs - prev.lastPrunedAt) >= IMAGE_PREVIEW_PRUNE_MIN_INTERVAL_MS
  if (shouldPrune) {
    recordPruneThrottle(dataDir, { lastPrunedAt: nowMs, writesSincePrune: 0 })
    await pruneImageCompressedPreviews(dataDir, {
      protectVariantIds: [variantId],
      nowMs,
    }).catch(() => undefined)
  } else {
    recordPruneThrottle(dataDir, { lastPrunedAt: prev.lastPrunedAt, writesSincePrune: writes })
  }
}

/** Read one plugin-owned compressed preview; `undefined` when missing or unreadable. */
export async function readImageCompressedPreview(
  dataDir: string,
  variantId: string,
): Promise<Uint8Array | undefined> {
  try {
    return new Uint8Array(await readFile(imagePreviewPath(dataDir, variantId)))
  } catch {
    return undefined
  }
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/**
 * Rebuild the durable original-image reference from ledger metadata. Returns
 * `undefined` unless the record carries the original media type (legacy rows
 * fall back to reading the host object and sniffing its bytes).
 */
export function buildImagePreviewOriginalRef(
  record: ImageCompressionLogRecord,
): PreviewAttachmentRef | undefined {
  if (!SHA256_ATTACHMENT_ID.test(record.attachmentId)) return undefined
  const mediaType = record.originalMediaType
  if (mediaType === undefined || !isPreviewImageMediaType(mediaType)) return undefined
  if (!isPositiveSafeInt(record.originalWidth)
    || !isPositiveSafeInt(record.originalHeight)
    || !isPositiveSafeInt(record.originalBytes)) return undefined
  return {
    attachmentId: record.attachmentId,
    mediaType,
    bytes: record.originalBytes,
    width: record.originalWidth,
    height: record.originalHeight,
    ...(record.name !== undefined && record.name !== '' ? { name: record.name } : {}),
  }
}

/** Whether a ledger record identifies a readable original attachment object. */
export function imagePreviewHostRef(record: ImageCompressionLogRecord): PreviewHostPathRef | undefined {
  if (!SHA256_ATTACHMENT_ID.test(record.attachmentId)) return undefined
  return { attachmentId: record.attachmentId }
}

/**
 * Derive the host path of DSH's disposable request-image cache from the
 * original attachment's host path. Both roots live under the same DSH home:
 * `<home>/attachments/v1/objects/...` and `<home>/cache/attachments/request-images/...`.
 */
export function dshRequestImageCachePath(
  originalHostPath: string,
  variantId: string,
): string | undefined {
  const hash = SHA256_VARIANT_ID.exec(variantId)?.[1]
  if (hash === undefined) return undefined
  const home = ORIGINAL_HOST_PATH.exec(originalHostPath)?.[1]
  if (home === undefined || home === '') return undefined
  return join(home, 'cache', 'attachments', 'request-images', hash.slice(0, 2), hash)
}

async function readDshRequestImageCache(
  originalHostPath: string,
  variantId: string,
): Promise<Uint8Array | undefined> {
  const path = dshRequestImageCachePath(originalHostPath, variantId)
  if (path === undefined) return undefined
  try {
    return new Uint8Array(await readFile(path))
  } catch {
    return undefined
  }
}

function hostImageHostPath(attachments: PreviewAttachmentStoreLike | undefined, record: ImageCompressionLogRecord): string | undefined {
  if (attachments?.imageHostPath === undefined) return undefined
  const ref = imagePreviewHostRef(record)
  if (ref === undefined) return undefined
  try {
    const path = attachments.imageHostPath(ref)
    return typeof path === 'string' && path !== '' ? path : undefined
  } catch {
    return undefined
  }
}

async function readCompressedPreview(
  record: ImageCompressionLogRecord,
  deps: ImageCompressionPreviewDeps,
): Promise<ImageCompressionPreview | undefined> {
  const attachments = deps.attachments?.()
  let data = await readImageCompressedPreview(deps.dataDir(), record.variantId)
  if (data === undefined) {
    // Older ledger rows predate the plugin-owned preview copy: reuse DSH's
    // request-image cache while it is still present.
    const hostPath = hostImageHostPath(attachments, record)
    if (hostPath !== undefined) data = await readDshRequestImageCache(hostPath, record.variantId)
  }
  if (data === undefined || data.byteLength === 0) return undefined
  const mediaType = sniffImageMediaType(data)
    ?? (isPreviewImageMediaType(record.mediaType) ? record.mediaType : undefined)
  if (mediaType === undefined) return undefined
  return { data, mediaType }
}

async function readOriginalPreview(
  record: ImageCompressionLogRecord,
  deps: ImageCompressionPreviewDeps,
): Promise<ImageCompressionPreview | undefined> {
  const attachments = deps.attachments?.()
  const ref = buildImagePreviewOriginalRef(record)
  if (ref !== undefined && attachments?.readImage !== undefined) {
    try {
      const stored = await attachments.readImage(ref)
      const data = stored?.data
      if (data !== undefined && data.byteLength > 0) {
        return { data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), mediaType: sniffImageMediaType(data) ?? ref.mediaType }
      }
    } catch {
      // Fall through to the raw host object path below.
    }
  }
  const hostPath = hostImageHostPath(attachments, record)
  if (hostPath === undefined) return undefined
  let data: Uint8Array
  try {
    data = new Uint8Array(await readFile(hostPath))
  } catch {
    return undefined
  }
  if (data.byteLength === 0) return undefined
  const mediaType = sniffImageMediaType(data)
  if (mediaType === undefined) return undefined
  return { data, mediaType }
}

/**
 * Read one side (`original` or `compressed`) of a recorded compression for the
 * comparison dialog. Returns `undefined` when that side is no longer available.
 */
export async function readImageCompressionPreview(
  record: ImageCompressionLogRecord,
  kind: ImageCompressionPreviewKind,
  deps: ImageCompressionPreviewDeps,
): Promise<ImageCompressionPreview | undefined> {
  return kind === 'compressed' ? readCompressedPreview(record, deps) : readOriginalPreview(record, deps)
}

/** File-name pattern of plugin-owned preview files (used by data-dir migration). */
export const IMAGE_PREVIEW_FILE_PATTERN = /^[a-f0-9]{64}$/u
