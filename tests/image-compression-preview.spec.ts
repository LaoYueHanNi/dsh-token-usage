/**
 * Request-image compression comparison preview: plugin-owned preview cache,
 * original-image fallback reads, the ledger-gated HTTP route, the
 * interceptor's first-compression copy, and data-dir migration of the cache.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildImagePreviewOriginalRef,
  dshRequestImageCachePath,
  IMAGE_PREVIEWS_DIR,
  imagePreviewFileName,
  imagePreviewPath,
  pruneImageCompressedPreviews,
  readImageCompressedPreview,
  readImageCompressionPreview,
  sniffImageMediaType,
  writeImageCompressedPreview,
  type PreviewAttachmentRef,
  type PreviewAttachmentStoreLike,
} from '../src/context-health/image-compression-preview.ts'
import { ImageCompressionLog, type ImageCompressionLogRecord } from '../src/context-health/image-compression-log.ts'
import {
  mountRequestImageCompression,
  resolveImageCompressionPolicy,
  type ImageAttachmentRefLike,
  type ImageRequestTargetLike,
} from '../src/context-health/request-image-compression.ts'
import { createImageCompressionPreviewRoute } from '../src/image-compression-preview-route.ts'
import { cleanSource, copyData } from '../src/migrate.ts'
import { IMAGE_PREVIEW_PATH } from '../src/wire.ts'

const VARIANT_ID = `sha256:${'a'.repeat(64)}`
const ATTACHMENT_ID = `sha256:${'b'.repeat(64)}`
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50])
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x00])

function recordOf(overrides: Partial<ImageCompressionLogRecord> = {}): ImageCompressionLogRecord {
  return {
    ts: 1000,
    day: '2027-01-01',
    sessionId: 'sess-1',
    attachmentId: ATTACHMENT_ID,
    variantId: VARIANT_ID,
    source: 'tool',
    preset: 'balanced',
    originalWidth: 1280,
    originalHeight: 720,
    originalBytes: PNG.byteLength,
    originalMediaType: 'image/png',
    compressedWidth: 1024,
    compressedHeight: 576,
    compressedBytes: JPEG.byteLength,
    savedBytes: PNG.byteLength - JPEG.byteLength,
    mediaType: 'image/jpeg',
    name: 'preview.png',
    kind: 'compressed',
    ...overrides,
  }
}

describe('image-compression-preview helpers', () => {
  it('sniffs encoded media types from leading bytes', () => {
    expect(sniffImageMediaType(PNG)).toBe('image/png')
    expect(sniffImageMediaType(JPEG)).toBe('image/jpeg')
    expect(sniffImageMediaType(GIF)).toBe('image/gif')
    expect(sniffImageMediaType(WEBP)).toBe('image/webp')
    expect(sniffImageMediaType(new Uint8Array([1, 2, 3]))).toBeUndefined()
    expect(sniffImageMediaType(new Uint8Array(0))).toBeUndefined()
  })

  it('derives filesystem-safe preview names and DSH cache paths', () => {
    expect(imagePreviewFileName(VARIANT_ID)).toBe('a'.repeat(64))
    const fallback = imagePreviewFileName('compact:1024x576:7200')
    expect(fallback).toMatch(/^[a-f0-9]{64}$/u)
    expect(imagePreviewFileName('compact:1024x576:7200')).toBe(fallback)
    expect(fallback).not.toBe(imagePreviewFileName('balanced:1280x720:8000'))

    const winHome = 'C:\\Users\\me\\.dsh'
    const winHost = join(winHome, 'attachments', 'v1', 'objects', 'ab', 'a'.repeat(64))
    expect(dshRequestImageCachePath(winHost, VARIANT_ID)).toBe(
      join(winHome, 'cache', 'attachments', 'request-images', 'aa', 'a'.repeat(64)),
    )
    const posixHome = '/home/me/.dsh'
    const posixHost = join(posixHome, 'attachments', 'v1', 'objects', 'ab', 'a'.repeat(64))
    expect(dshRequestImageCachePath(posixHost, VARIANT_ID)).toBe(
      join(posixHome, 'cache', 'attachments', 'request-images', 'aa', 'a'.repeat(64)),
    )
    expect(dshRequestImageCachePath(winHost, 'compact:1024x576:7200')).toBeUndefined()
    expect(dshRequestImageCachePath('C:\\tmp\\unrelated.png', VARIANT_ID)).toBeUndefined()
  })

  it('rebuilds the original attachment reference only from complete, safe metadata', () => {
    const ref = buildImagePreviewOriginalRef(recordOf())
    expect(ref).toEqual({
      attachmentId: ATTACHMENT_ID,
      mediaType: 'image/png',
      bytes: PNG.byteLength,
      width: 1280,
      height: 720,
      name: 'preview.png',
    })
    expect(buildImagePreviewOriginalRef(recordOf({ originalMediaType: undefined }))).toBeUndefined()
    expect(buildImagePreviewOriginalRef(recordOf({ attachmentId: 'not-a-hash' }))).toBeUndefined()
    expect(buildImagePreviewOriginalRef(recordOf({ originalMediaType: 'image/svg+xml' }))).toBeUndefined()
    expect(buildImagePreviewOriginalRef(recordOf({ originalBytes: 0 }))).toBeUndefined()
  })
})

describe('image compression preview storage', () => {
  let dir: string
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'token-usage-preview-')) })
  afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

  it('persists the first compressed bytes per variant idempotently and reads them back', async () => {
    expect(await readImageCompressedPreview(dir, VARIANT_ID)).toBeUndefined()
    await writeImageCompressedPreview(dir, VARIANT_ID, JPEG)
    expect(await readImageCompressedPreview(dir, VARIANT_ID)).toEqual(JPEG)
    expect(imagePreviewPath(dir, VARIANT_ID)).toBe(join(dir, IMAGE_PREVIEWS_DIR, 'a'.repeat(64)))
    expect(existsSync(imagePreviewPath(dir, VARIANT_ID))).toBe(true)

    // A variant id is content-addressed: the first copy wins on repeat writes.
    await writeImageCompressedPreview(dir, VARIANT_ID, PNG)
    expect(await readImageCompressedPreview(dir, VARIANT_ID)).toEqual(JPEG)
  })

  it('ignores empty data', async () => {
    await writeImageCompressedPreview(dir, VARIANT_ID, new Uint8Array(0))
    expect(await readImageCompressedPreview(dir, VARIANT_ID)).toBeUndefined()
  })

  it('evicts expired, over-count, and over-byte previews oldest-first while protecting fresh writes and unknown files', async () => {
    const v1 = `sha256:${'1'.repeat(64)}`
    const v2 = `sha256:${'2'.repeat(64)}`
    const v3 = `sha256:${'3'.repeat(64)}`
    const v4 = `sha256:${'4'.repeat(64)}`
    const payload = new Uint8Array(100)
    payload.set(JPEG, 0)

    const nowMs = 1_800_000_000_000
    await writeImageCompressedPreview(dir, v1, payload, { prune: false })
    await writeImageCompressedPreview(dir, v2, payload, { prune: false })
    await writeImageCompressedPreview(dir, v3, payload, { prune: false })
    await writeImageCompressedPreview(dir, v4, payload, { prune: false })

    // Set deterministic ages: v1 expired (40d), v2 5d, v3 2d, v4 1d.
    const setAgeMs = async (variant: string, ageMs: number): Promise<void> => {
      const ts = new Date(nowMs - ageMs)
      await utimes(imagePreviewPath(dir, variant), ts, ts)
    }
    const day = 24 * 60 * 60 * 1000
    await setAgeMs(v1, 40 * day)
    await setAgeMs(v2, 5 * day)
    await setAgeMs(v3, 2 * day)
    await setAgeMs(v4, 1 * day)

    // Place a stale tmp, a fresh in-flight tmp, and an unknown user file.
    const previewsDir = join(dir, IMAGE_PREVIEWS_DIR)
    const staleTmp = join(previewsDir, `${'5'.repeat(64)}.12345678-1234-4123-8123-123456789abc.tmp`)
    const freshTmp = join(previewsDir, `${'6'.repeat(64)}.12345678-1234-4123-8123-123456789abc.tmp`)
    const userNote = join(previewsDir, 'keep-me.txt')
    await writeFile(staleTmp, payload)
    await writeFile(freshTmp, payload)
    await writeFile(userNote, 'user-owned')
    await utimes(staleTmp, new Date(nowMs - 2 * 60 * 60 * 1000), new Date(nowMs - 2 * 60 * 60 * 1000))
    await utimes(freshTmp, new Date(nowMs - 60_000), new Date(nowMs - 60_000))

    // Enforce 30d TTL + maxTotalBytes=200 (fits 2 files of 100B) -> evicts v1 (TTL) & v2 (oldest over byte cap).
    const res = await pruneImageCompressedPreviews(dir, {
      nowMs,
      maxAgeMs: 30 * day,
      maxTotalBytes: 200,
      maxFiles: 10,
      staleTmpAgeMs: 60 * 60 * 1000,
    })
    expect(res).toEqual({ removed: 2, freedBytes: 200, removedTmp: 1 })
    expect(existsSync(imagePreviewPath(dir, v1))).toBe(false)
    expect(existsSync(imagePreviewPath(dir, v2))).toBe(false)
    expect(existsSync(imagePreviewPath(dir, v3))).toBe(true)
    expect(existsSync(imagePreviewPath(dir, v4))).toBe(true)
    expect(existsSync(staleTmp)).toBe(false)
    expect(existsSync(freshTmp)).toBe(true)
    expect(existsSync(userNote)).toBe(true)

    // Touching an existing variant via writeImageCompressedPreview refreshes its mtime so it survives count eviction.
    await writeImageCompressedPreview(dir, v3, payload, { nowMs: nowMs + 10_000, prune: false })
    const st3 = await stat(imagePreviewPath(dir, v3))
    expect(Math.abs(st3.mtimeMs - (nowMs + 10_000))).toBeLessThan(1_000)

    // Writing a brand-new v5 with maxFiles=2 evicts v4 (now older than refreshed v3) and protects v5 itself.
    const v5 = `sha256:${'7'.repeat(64)}`
    await writeImageCompressedPreview(dir, v5, payload, {
      nowMs: nowMs + 20_000,
      prune: { maxFiles: 2, maxTotalBytes: 1024 * 1024, maxAgeMs: 30 * day },
    })
    expect(existsSync(imagePreviewPath(dir, v4))).toBe(false)
    expect(existsSync(imagePreviewPath(dir, v3))).toBe(true)
    expect(existsSync(imagePreviewPath(dir, v5))).toBe(true)
  })

  it('never evicts a protected variant even when its single-file size exceeds maxTotalBytes', async () => {
    const big = new Uint8Array(512)
    big.set(JPEG, 0)
    await writeImageCompressedPreview(dir, VARIANT_ID, big, {
      prune: { maxTotalBytes: 100, maxFiles: 1 },
    })
    expect(existsSync(imagePreviewPath(dir, VARIANT_ID))).toBe(true)
  })
})

describe('readImageCompressionPreview', () => {
  let dir: string
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'token-usage-preview-read-')) })
  afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

  it('serves the original through the attachment store and the compressed side from the plugin copy', async () => {
    await writeImageCompressedPreview(dir, VARIANT_ID, JPEG)
    const readRefs: PreviewAttachmentRef[] = []
    const attachments: PreviewAttachmentStoreLike = {
      readImage: async (ref) => {
        readRefs.push(ref)
        return { data: PNG }
      },
    }
    const deps = { dataDir: () => dir, attachments: () => attachments }

    const original = await readImageCompressionPreview(recordOf(), 'original', deps)
    expect(original).toEqual({ data: PNG, mediaType: 'image/png' })
    expect(readRefs).toEqual([{
      attachmentId: ATTACHMENT_ID,
      mediaType: 'image/png',
      bytes: PNG.byteLength,
      width: 1280,
      height: 720,
      name: 'preview.png',
    }])

    const compressed = await readImageCompressionPreview(recordOf(), 'compressed', deps)
    expect(compressed).toEqual({ data: JPEG, mediaType: 'image/jpeg' })
    expect(readRefs).toHaveLength(1)
  })

  it('reads legacy originals from the host object path and sniffs their media type', async () => {
    const hostDir = join(dir, 'attachments', 'v1', 'objects', 'bb')
    await mkdir(hostDir, { recursive: true })
    const hostPath = join(hostDir, 'b'.repeat(64))
    await writeFile(hostPath, PNG)
    const attachments: PreviewAttachmentStoreLike = { imageHostPath: () => hostPath }
    const result = await readImageCompressionPreview(
      recordOf({ originalMediaType: undefined, mediaType: 'image/jpeg' }),
      'original',
      { dataDir: () => dir, attachments: () => attachments },
    )
    expect(result).toEqual({ data: PNG, mediaType: 'image/png' })
  })

  it('falls back to the disposable DSH request-image cache for legacy compressed rows', async () => {
    const dshHome = join(dir, 'dsh-home')
    const hostPath = join(dshHome, 'attachments', 'v1', 'objects', 'bb', 'b'.repeat(64))
    const cachePath = join(dshHome, 'cache', 'attachments', 'request-images', 'aa', 'a'.repeat(64))
    await mkdir(join(dshHome, 'attachments', 'v1', 'objects', 'bb'), { recursive: true })
    await mkdir(join(dshHome, 'cache', 'attachments', 'request-images', 'aa'), { recursive: true })
    await writeFile(hostPath, PNG)
    await writeFile(cachePath, JPEG)
    const attachments: PreviewAttachmentStoreLike = { imageHostPath: () => hostPath }
    const result = await readImageCompressionPreview(
      recordOf(),
      'compressed',
      { dataDir: () => dir, attachments: () => attachments },
    )
    expect(result).toEqual({ data: JPEG, mediaType: 'image/jpeg' })
  })

  it('returns undefined when neither the plugin copy nor any fallback can supply the side', async () => {
    const deps = { dataDir: () => dir }
    expect(await readImageCompressionPreview(recordOf(), 'original', deps)).toBeUndefined()
    expect(await readImageCompressionPreview(recordOf(), 'compressed', deps)).toBeUndefined()
    const throwing: PreviewAttachmentStoreLike = {
      readImage: async () => { throw new Error('missing') },
      imageHostPath: () => { throw new Error('nope') },
    }
    expect(await readImageCompressionPreview(recordOf(), 'original', {
      dataDir: () => dir,
      attachments: () => throwing,
    })).toBeUndefined()
  })
})

interface CapturedResponse {
  status: number
  headers: Record<string, unknown>
  body: Buffer
}

function fakeRequest(url: string, method = 'GET', headers: Record<string, string> = {}): IncomingMessage {
  return { method, url, headers } as unknown as IncomingMessage
}

function fakeResponse(): { res: ServerResponse; captured: CapturedResponse } {
  const captured: CapturedResponse = { status: 200, headers: {}, body: Buffer.alloc(0) }
  const res = {
    writeHead: (status: number, headers: Record<string, unknown>) => {
      captured.status = status
      captured.headers = { ...captured.headers, ...headers }
    },
    end: (body?: unknown) => {
      if (body === undefined) return
      captured.body = Buffer.isBuffer(body) ? body : Buffer.from(String(body))
    },
  } as unknown as ServerResponse
  return { res, captured }
}

describe('createImageCompressionPreviewRoute', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'token-usage-preview-route-'))
    await writeImageCompressedPreview(dir, VARIANT_ID, JPEG)
  })
  afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

  function routeWith(records: (sessionIds: readonly string[]) => Promise<readonly ImageCompressionLogRecord[]>, extra: Partial<Parameters<typeof createImageCompressionPreviewRoute>[0]> = {}) {
    const attachments: PreviewAttachmentStoreLike = { readImage: async () => ({ data: PNG }) }
    return createImageCompressionPreviewRoute({
      dataDir: () => dir,
      attachments: () => attachments,
      records,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      ...extra,
    })
  }

  const recordStub = async (ids: readonly string[]): Promise<readonly ImageCompressionLogRecord[]> =>
    ids.includes('sess-1') ? [recordOf()] : []

  it('serves the original and compressed sides as raw image bytes with immutable caching', async () => {
    const route = routeWith(recordStub)
    expect(route.kind).toBe('exact')
    expect(route.path).toBe(IMAGE_PREVIEW_PATH)

    for (const kind of ['original', 'compressed'] as const) {
      const { res, captured } = fakeResponse()
      await route.handler(fakeRequest(`${IMAGE_PREVIEW_PATH}?sessionId=sess-1&variantId=${encodeURIComponent(VARIANT_ID)}&kind=${kind}`), res)
      expect(captured.status).toBe(200)
      expect(captured.headers['content-type']).toBe(kind === 'original' ? 'image/png' : 'image/jpeg')
      expect(captured.headers['x-content-type-options']).toBe('nosniff')
      expect(String(captured.headers['cache-control'])).toContain('immutable')
      expect(captured.body).toEqual(Buffer.from(kind === 'original' ? PNG : JPEG))
      expect(captured.headers['content-length']).toBe(String(captured.body.byteLength))
    }
  })

  it('gates access by session record, query shape, method, admission, and availability', async () => {
    const route = routeWith(recordStub, {
      admission: req => (req.headers.authorization === 'bad' ? 401 : undefined),
    })

    const denied = fakeResponse()
    await route.handler(
      fakeRequest(`${IMAGE_PREVIEW_PATH}?sessionId=sess-1&variantId=${encodeURIComponent(VARIANT_ID)}&kind=original`, 'GET', { authorization: 'bad' }),
      denied.res,
    )
    expect(denied.captured.status).toBe(401)

    const wrongMethod = fakeResponse()
    await route.handler(fakeRequest(`${IMAGE_PREVIEW_PATH}?sessionId=sess-1`, 'POST'), wrongMethod.res)
    expect(wrongMethod.captured.status).toBe(405)
    expect(wrongMethod.captured.headers['allow']).toBe('GET')

    for (const query of ['', 'sessionId=sess-1', 'sessionId=sess-1&variantId=v&kind=other', 'variantId=v&kind=original', 'sessionId=sess-1&variantId=v']) {
      const bad = fakeResponse()
      await route.handler(fakeRequest(`${IMAGE_PREVIEW_PATH}?${query}`), bad.res)
      expect(bad.captured.status).toBe(400)
      expect(bad.captured.headers['cache-control']).toBe('no-store')
    }

    const otherSession = fakeResponse()
    await route.handler(fakeRequest(`${IMAGE_PREVIEW_PATH}?sessionId=other&variantId=${encodeURIComponent(VARIANT_ID)}&kind=original`), otherSession.res)
    expect(otherSession.captured.status).toBe(404)

    const unknownVariant = fakeResponse()
    await route.handler(fakeRequest(`${IMAGE_PREVIEW_PATH}?sessionId=sess-1&variantId=unknown&kind=original`), unknownVariant.res)
    expect(unknownVariant.captured.status).toBe(404)
  })

  it('answers 404 when the requested side is missing and 500 when the ledger cannot be read', async () => {
    const missing = routeWith(async () => [recordOf()], { attachments: () => undefined })
    const missingRes = fakeResponse()
    await missing.handler(
      fakeRequest(`${IMAGE_PREVIEW_PATH}?sessionId=sess-1&variantId=${encodeURIComponent(VARIANT_ID)}&kind=original`),
      missingRes.res,
    )
    expect(missingRes.captured.status).toBe(404)

    const broken = routeWith(async () => { throw new Error('boom') })
    const brokenRes = fakeResponse()
    await broken.handler(
      fakeRequest(`${IMAGE_PREVIEW_PATH}?sessionId=sess-1&variantId=${encodeURIComponent(VARIANT_ID)}&kind=original`),
      brokenRes.res,
    )
    expect(brokenRes.captured.status).toBe(500)
  })
})

describe('request-image interceptor preview persistence', () => {
  it('stores the compressed bytes of the first compression and records the original media type', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'token-usage-preview-intercept-'))
    const ctx = new Context()
    new (class extends Service { constructor(c: Context) { super(c, 'sessions' as never, true) } get() { return undefined } })(ctx)
    new (class extends Service { constructor(c: Context) { super(c, 'llm' as never, true) } })(ctx)
    const attachments = new (class extends Service {
      constructor(c: Context) { super(c, 'attachments' as never, true) }
      async readImageRequest(ref: ImageAttachmentRefLike, target: ImageRequestTargetLike) {
        return {
          variantId: VARIANT_ID,
          width: target.width,
          height: target.height,
          bytes: JPEG.byteLength,
          mediaType: 'image/jpeg',
          data: JPEG,
          attachment: ref,
        }
      }
    })(ctx)
    const compressionLog = new ImageCompressionLog(() => dataDir)
    let compressionHandle: ReturnType<typeof mountRequestImageCompression> | undefined
    let releasePreviewWrite!: () => void
    const previewWriteGate = new Promise<void>(resolve => { releasePreviewWrite = resolve })
    const fork = ctx.plugin({
      name: 'test-preview-persistence',
      apply(subCtx) {
        compressionHandle = mountRequestImageCompression({
          ctx: subCtx,
          isEnabled: () => true,
          getPolicy: () => resolveImageCompressionPolicy({ preset: 'balanced' }),
          compressionLog,
          saveImagePreview: async (variantId, data) => {
            await previewWriteGate
            await writeImageCompressedPreview(dataDir, variantId, data)
          },
        })
      },
    })
    await fork
    await vi.waitFor(() => {
      expect(Object.prototype.hasOwnProperty.call(attachments, 'readImageRequest')).toBe(true)
    }, { timeout: 5_000 })

    const ref: ImageAttachmentRefLike = {
      attachmentId: ATTACHMENT_ID,
      width: 2400,
      height: 1350,
      bytes: 200_000,
      mediaType: 'image/png',
      name: 'preview.png',
    }
    const routeTarget: ImageRequestTargetLike = {
      width: 2048,
      height: 2048,
      maxImageBytes: 2 * 1024 * 1024,
      imageTargetBytes: 1024 * 1024,
    }
    try {
      const runStream = async (): Promise<void> => {
        const iterable = (ctx as unknown as {
          waterfall: (name: string, options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>
        }).waterfall('llm/stream', {
          sessionId: 'sess-1',
          turn: 1,
          step: 0,
          provider: 'p',
          model: 'm',
          messages: [{ role: 'user', content: [{ type: 'image', attachment: ref }] }],
        }, async function* () {
          await attachments.readImageRequest(ref, routeTarget)
          yield { type: 'finish' }
        })
        for await (const _chunk of iterable) { /* drain */ }
      }
      // Stream dispatch must finish without waiting for slow preview disk writes.
      await runStream()
      await compressionLog.flush()
      expect(await readImageCompressedPreview(dataDir, VARIANT_ID)).toBeUndefined()
      releasePreviewWrite()
      await compressionHandle?.flushPreviews()
      expect(await readImageCompressedPreview(dataDir, VARIANT_ID)).toEqual(JPEG)
      const ledger = await compressionLog.readForSessions(['sess-1'])
      expect(ledger).toHaveLength(1)
      expect(ledger[0]).toMatchObject({
        attachmentId: ATTACHMENT_ID,
        variantId: VARIANT_ID,
        originalMediaType: 'image/png',
        mediaType: 'image/jpeg',
        kind: 'compressed',
      })
    } finally {
      await fork.dispose()
      await rm(dataDir, { recursive: true, force: true })
    }
  })
})

describe('image-previews data-dir migration', () => {
  let oldDir: string
  let newDir: string
  beforeEach(async () => {
    oldDir = await mkdtemp(join(tmpdir(), 'token-usage-preview-mig-old-'))
    newDir = await mkdtemp(join(tmpdir(), 'token-usage-preview-mig-new-'))
  })
  afterEach(async () => {
    await rm(oldDir, { recursive: true, force: true })
    await rm(newDir, { recursive: true, force: true })
  })

  it('copies preview files verbatim and removes them with the source directory', async () => {
    await writeImageCompressedPreview(oldDir, VARIANT_ID, JPEG)
    const relPath = join(IMAGE_PREVIEWS_DIR, 'a'.repeat(64))
    const copied = await copyData(oldDir, newDir)
    expect(copied).toContain(relPath)
    expect(await readFile(join(newDir, relPath))).toEqual(Buffer.from(JPEG))

    const result = await cleanSource(oldDir, newDir)
    expect(result.cleaned).toBeGreaterThanOrEqual(1)
    expect(existsSync(join(oldDir, IMAGE_PREVIEWS_DIR))).toBe(false)
    expect(existsSync(join(newDir, relPath))).toBe(true)
  })

  it('prefers the latest ledger record on duplicate variantId and removes crash-leftover preview .tmp files during cleanSource', async () => {
    const staleRec = {
      ...{
        ts: 1_000,
        sessionId: 'sess-dup',
        attachmentId: 'sha256:' + 'c'.repeat(64),
        variantId: VARIANT_ID,
        source: 'user' as const,
        originalBytes: 20_000,
        compressedBytes: 10_000,
        originalWidth: 800,
        originalHeight: 600,
        compressedWidth: 640,
        compressedHeight: 480,
        preset: 'balanced' as const,
      },
    }
    const freshRec = {
      ...staleRec,
      ts: 2_000,
      attachmentId: ATTACHMENT_ID,
      originalMediaType: 'image/png' as const,
    }
    const readImage = vi.fn(async (ref: PreviewAttachmentRef) =>
      ref.attachmentId === ATTACHMENT_ID ? { data: PNG } : undefined)
    const route = createImageCompressionPreviewRoute({
      dataDir: () => oldDir,
      attachments: () => ({ readImage }),
      records: async () => [staleRec, freshRec],
    })
    let status = 0
    const res = {
      writeHead: (code: number) => { status = code; return res },
      end: () => res,
    } as unknown as ServerResponse
    await route.handler(
      {
        method: 'GET',
        url: `${IMAGE_PREVIEW_PATH}?sessionId=sess-dup&variantId=${encodeURIComponent(VARIANT_ID)}&kind=original`,
        headers: {},
      } as unknown as IncomingMessage,
      res,
    )
    expect(status).toBe(200)
    expect(readImage).toHaveBeenCalledTimes(1)

    // Crash-leftover `<64hex>.<uuid>.tmp` inside image-previews/ is cleaned while unknown files stay untouched.
    await writeImageCompressedPreview(oldDir, VARIANT_ID, JPEG)
    const tmpName = `${'a'.repeat(64)}.12345678-1234-4123-8123-123456789abc.tmp`
    await writeFile(join(oldDir, IMAGE_PREVIEWS_DIR, tmpName), JPEG)
    await copyData(oldDir, newDir)
    await cleanSource(oldDir, newDir)
    expect(existsSync(join(oldDir, IMAGE_PREVIEWS_DIR, tmpName))).toBe(false)
    expect(existsSync(join(oldDir, IMAGE_PREVIEWS_DIR))).toBe(false)
  })
})
