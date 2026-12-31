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
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { ImageCompressionLogRecord } from './image-compression-log.ts'

/** Subdirectory under `<dataDir>` holding compressed preview copies. */
export const IMAGE_PREVIEWS_DIR = 'image-previews'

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
 * Persist the compressed request bytes for one variant. Idempotent: an existing
 * preview wins, because a variant id is content-addressed and immutable.
 */
export async function writeImageCompressedPreview(
  dataDir: string,
  variantId: string,
  data: Uint8Array,
): Promise<void> {
  if (data.byteLength === 0) return
  const path = imagePreviewPath(dataDir, variantId)
  if (await stat(path).then(() => true, () => false)) return
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, data, { mode: 0o600, flag: 'wx' })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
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
