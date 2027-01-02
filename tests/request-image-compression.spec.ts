import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'

const appendGate = vi.hoisted(() => ({
  matcher: undefined as ((path: string) => boolean) | undefined,
  entered: undefined as (() => void) | undefined,
  wait: undefined as Promise<void> | undefined,
  onReadFile: undefined as ((path: string) => void) | undefined,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      appendGate.onReadFile?.(String(args[0]))
      return actual.readFile(...args)
    },
    appendFile: async (...args: Parameters<typeof actual.appendFile>) => {
      const target = String(args[0])
      if (appendGate.matcher?.(target)) {
        const wait = appendGate.wait
        const entered = appendGate.entered
        appendGate.matcher = undefined
        appendGate.entered = undefined
        appendGate.wait = undefined
        entered?.()
        await wait
      }
      return actual.appendFile(...args)
    },
  }
})

import { cleanSource, copyData } from '../src/migrate.ts'
import {
  attachImageCompressionsToRequestPoints,
  buildGlobalImageCompressionOverview,
  IMAGE_COMPRESSIONS_FILE,
  ImageCompressionLog,
  type ImageCompressionLogRecord,
} from '../src/context-health/image-compression-log.ts'
import {
  DEFAULT_IMAGE_COMPRESSION_PRESET,
  IMAGE_COMPRESSION_PRESET_SPECS,
  mountRequestImageCompression,
  REQUEST_IMAGE_COMPRESSION_FALLBACK_CACHE_MAX,
  REQUEST_IMAGE_COMPRESSION_SESSION_CACHE_MAX,
  resolveImageCompressionPolicy,
  tightenImageRequestTarget,
  type ImageAttachmentRefLike,
  type ImageRequestTargetLike,
} from '../src/context-health/request-image-compression.ts'
import { validateContextHealthPluginConfig } from '../src/context-health/plugin.ts'
import type { ImageCompressionConfig } from '../src/context-health/contract.ts'

class FakeAttachmentStore extends Service {
  readonly calls: Array<{ ref: ImageAttachmentRefLike; target: ImageRequestTargetLike; signal?: AbortSignal }> = []

  constructor(ctx: Context) {
    super(ctx, 'attachments' as never, true)
  }

  async readImageRequest(
    ref: ImageAttachmentRefLike,
    target: ImageRequestTargetLike,
    signal?: AbortSignal,
  ): Promise<{ ref: ImageAttachmentRefLike; target: ImageRequestTargetLike }> {
    this.calls.push({ ref, target, signal })
    return { ref, target }
  }
}

describe('request-image-compression', () => {
  it('resolves built-in presets and optional composition overrides deterministically', () => {
    expect(resolveImageCompressionPolicy(undefined)).toEqual(
      IMAGE_COMPRESSION_PRESET_SPECS[DEFAULT_IMAGE_COMPRESSION_PRESET],
    )
    expect(resolveImageCompressionPolicy({ preset: 'compact' })).toEqual(
      IMAGE_COMPRESSION_PRESET_SPECS.compact,
    )
    expect(resolveImageCompressionPolicy({ preset: 'quality' })).toEqual(
      IMAGE_COMPRESSION_PRESET_SPECS.quality,
    )
    expect(resolveImageCompressionPolicy({
      preset: 'balanced',
      maxLongEdge: 960,
      targetBytes: 120 * 1024,
      maxBytes: 180 * 1024,
    })).toEqual({
      preset: 'balanced',
      maxLongEdge: 960,
      targetBytes: 120 * 1024,
      maxBytes: 180 * 1024,
    })
    // maxBytes never drops below targetBytes.
    expect(resolveImageCompressionPolicy({
      preset: 'compact',
      targetBytes: 300 * 1024,
      maxBytes: 200 * 1024,
    }).maxBytes).toBe(300 * 1024)
  })

  it('tightens large landscape and portrait images while preserving aspect ratio and never relaxing route limits', () => {
    const balanced = resolveImageCompressionPolicy({ preset: 'balanced' })
    const routeTarget: ImageRequestTargetLike = {
      width: 2048,
      height: 2048,
      maxImageBytes: 2 * 1024 * 1024,
      imageTargetBytes: 1024 * 1024,
    }

    // Landscape 2560x1440 -> 1280x720 under balanced.
    const landscape = tightenImageRequestTarget({ width: 2560, height: 1440 }, routeTarget, balanced)
    expect(landscape).toEqual({
      width: 1280,
      height: 720,
      maxImageBytes: 400 * 1024,
      imageTargetBytes: 250 * 1024,
    })

    // Portrait 1500x3000 -> 640x1280 under balanced.
    const portrait = tightenImageRequestTarget({ width: 1500, height: 3000 }, routeTarget, balanced)
    expect(portrait).toEqual({
      width: 640,
      height: 1280,
      maxImageBytes: 400 * 1024,
      imageTargetBytes: 250 * 1024,
    })

    // Small image 800x600 is never enlarged, only byte budget is tightened.
    const small = tightenImageRequestTarget({ width: 800, height: 600 }, {
      width: 800,
      height: 600,
      maxImageBytes: 1024 * 1024,
      imageTargetBytes: 1024 * 1024,
    }, balanced)
    expect(small).toEqual({
      width: 800,
      height: 600,
      maxImageBytes: 400 * 1024,
      imageTargetBytes: 250 * 1024,
    })

    // Stricter route limits are strictly preserved (clamp-only, returns original reference when unchanged).
    const stricterRoute: ImageRequestTargetLike = {
      width: 640,
      height: 360,
      maxImageBytes: 100 * 1024,
      imageTargetBytes: 80 * 1024,
    }
    const clamped = tightenImageRequestTarget({ width: 2560, height: 1440 }, stricterRoute, balanced)
    expect(clamped).toBe(stricterRoute)
  })

  it('wraps ctx.attachments.readImageRequest reversibly, reacts live to toggle & preset changes, and restores cleanly on dispose', async () => {
    const ctx = new Context()
    const attachments = new FakeAttachmentStore(ctx)
    let liveConfig: ImageCompressionConfig = { enabled: false, preset: 'balanced' }

    const fork = ctx.plugin({
      name: 'test-image-compression-host',
      apply(subCtx) {
        mountRequestImageCompression({
          ctx: subCtx,
          isEnabled: () => liveConfig.enabled === true,
          getPolicy: () => resolveImageCompressionPolicy(liveConfig),
        })
      },
    })
    await fork
    await vi.waitFor(() => {
      expect(Object.prototype.hasOwnProperty.call(attachments, 'readImageRequest')).toBe(true)
    }, { timeout: 5_000 })

    const ref: ImageAttachmentRefLike = { width: 2560, height: 1440 }
    const routeTarget: ImageRequestTargetLike = {
      width: 2048,
      height: 1152,
      maxImageBytes: 2 * 1024 * 1024,
      imageTargetBytes: 1024 * 1024,
    }
    const controller = new AbortController()

    // Disabled -> pass-through untouched.
    await attachments.readImageRequest(ref, routeTarget, controller.signal)
    expect(attachments.calls.at(-1)?.target).toBe(routeTarget)
    expect(attachments.calls.at(-1)?.signal).toBe(controller.signal)

    // Enabled (balanced) -> tightened to 1280x720 / 250KB target / 400KB max.
    liveConfig = { enabled: true, preset: 'balanced' }
    await attachments.readImageRequest(ref, routeTarget)
    expect(attachments.calls.at(-1)?.target).toEqual({
      width: 1280,
      height: 720,
      maxImageBytes: 400 * 1024,
      imageTargetBytes: 250 * 1024,
    })

    // Live preset switch to compact -> tightened to 1024x576 / 150KB target / 250KB max.
    liveConfig = { enabled: true, preset: 'compact' }
    await attachments.readImageRequest(ref, routeTarget)
    expect(attachments.calls.at(-1)?.target).toEqual({
      width: 1024,
      height: 576,
      maxImageBytes: 250 * 1024,
      imageTargetBytes: 150 * 1024,
    })

    // Disposing the plugin removes the own-property wrapper and restores prototype method.
    await fork.dispose()
    expect(Object.prototype.hasOwnProperty.call(attachments, 'readImageRequest')).toBe(false)
    await attachments.readImageRequest(ref, routeTarget)
    expect(attachments.calls.at(-1)?.target).toBe(routeTarget)
  })

  it('degrades gracefully when attachments service is absent or lacks readImageRequest', async () => {
    const ctx = new Context()
    const info = vi.fn()
    const fork = ctx.plugin({
      name: 'test-no-attachments',
      apply(subCtx) {
        mountRequestImageCompression({
          ctx: subCtx,
          isEnabled: () => true,
          getPolicy: () => resolveImageCompressionPolicy({ preset: 'compact' }),
          logger: { info },
        })
      },
    })
    expect(info).not.toHaveBeenCalled()
    await fork.dispose()

    const legacyCtx = new Context()
    const legacyInfo = vi.fn()
    new (class extends Service {
      constructor(c: Context) { super(c, 'attachments' as never, true) }
    })(legacyCtx)
    const legacyFork = legacyCtx.plugin({
      name: 'test-legacy-attachments',
      apply(subCtx) {
        mountRequestImageCompression({
          ctx: subCtx,
          isEnabled: () => true,
          getPolicy: () => resolveImageCompressionPolicy({ preset: 'compact' }),
          logger: { info: legacyInfo },
        })
      },
    })
    await legacyFork
    await vi.waitFor(() => {
      expect(legacyInfo).toHaveBeenCalledTimes(1)
    }, { timeout: 5_000 })
    await legacyFork.dispose()
  })

  it('never appends custom session events and records deduplicated compressed/reused ledger rows with user/tool attribution', async () => {
    const ctx = new Context()
    const appendSpy = vi.fn()
    const fakeSession = {
      events: [] as Array<{ type: string; data: unknown }>,
      append: appendSpy,
    }
    new (class extends Service {
      constructor(c: Context) { super(c, 'sessions' as never, true) }
      get(id: string) { return id === 'sess-1' ? fakeSession : undefined }
    })(ctx)
    new (class extends Service {
      constructor(c: Context) { super(c, 'llm' as never, true) }
    })(ctx)
    const attachments = new (class extends Service {
      constructor(c: Context) { super(c, 'attachments' as never, true) }
      async readImageRequest(ref: ImageAttachmentRefLike, target: ImageRequestTargetLike) {
        return {
          variantId: `var:${target.width}x${target.height}`,
          width: target.width,
          height: target.height,
          bytes: 72_000,
          mediaType: 'image/jpeg',
          attachment: ref,
        }
      }
    })(ctx)

    let liveConfig: ImageCompressionConfig = { enabled: true, preset: 'balanced' }
    const dataDir = await mkdtemp(join(tmpdir(), 'dsh-img-comp-log-'))
    const compressionLog = new ImageCompressionLog(() => dataDir)
    const fork = ctx.plugin({
      name: 'test-image-compression-events',
      apply(subCtx) {
        mountRequestImageCompression({
          ctx: subCtx,
          isEnabled: () => liveConfig.enabled === true,
          getPolicy: () => resolveImageCompressionPolicy(liveConfig),
          compressionLog,
        })
      },
    })
    await fork
    await vi.waitFor(() => {
      expect(Object.prototype.hasOwnProperty.call(attachments, 'readImageRequest')).toBe(true)
    }, { timeout: 5_000 })

    const userRef: ImageAttachmentRefLike = {
      attachmentId: 'sha256:user-img',
      width: 1718,
      height: 1194,
      bytes: 1_585_000,
      mediaType: 'image/png',
      name: 'screen.png',
    }
    const toolRef: ImageAttachmentRefLike = {
      attachmentId: 'sha256:tool-img',
      width: 2560,
      height: 1440,
      bytes: 2_800_000,
      mediaType: 'image/png',
    }
    const routeTarget: ImageRequestTargetLike = {
      width: 2048,
      height: 2048,
      maxImageBytes: 2 * 1024 * 1024,
      imageTargetBytes: 1024 * 1024,
    }

    const runOneStream = async (turn: number, step: number) => {
      const iterable = (ctx as unknown as {
        waterfall: (
          name: string,
          options: unknown,
          next: () => AsyncIterable<unknown>,
        ) => AsyncIterable<unknown>
      }).waterfall('llm/stream', {
        sessionId: 'sess-1',
        turn,
        step,
        provider: 'magpie',
        model: 'claude-sonnet-4-6',
        messages: [
          { role: 'user', content: [{ type: 'image', attachment: userRef }] },
          { role: 'tool', content: [{ type: 'image', attachment: toolRef }] },
        ],
      }, async function* () {
        await attachments.readImageRequest(userRef, routeTarget)
        await attachments.readImageRequest(toolRef, routeTarget)
        yield { type: 'finish' }
      })
      for await (const _chunk of iterable) {
        // drain
      }
    }

    try {
      // Turn 1: NEVER calls session.append; writes `compressed` rows to plugin ledger.
      await runOneStream(1, 0)
      expect(appendSpy).not.toHaveBeenCalled()

      // Turn 2 (same preset/variant): ledger records `reused`, still 0 session.append calls.
      await runOneStream(2, 1)
      expect(appendSpy).not.toHaveBeenCalled()

      // Turn 3 (preset switched to compact -> new variantId): records fresh `compressed` rows.
      liveConfig = { enabled: true, preset: 'compact' }
      await runOneStream(3, 0)
      expect(appendSpy).not.toHaveBeenCalled()

      await compressionLog.flush()
      const ledger = await compressionLog.readForSessions(['sess-1'])
      expect(ledger).toHaveLength(6)
      expect(ledger[0]).toMatchObject({
        sessionId: 'sess-1',
        turn: 1,
        step: 0,
        provider: 'magpie',
        model: 'claude-sonnet-4-6',
        attachmentId: 'sha256:user-img',
        source: 'user',
        preset: 'balanced',
        originalWidth: 1718,
        originalHeight: 1194,
        originalBytes: 1_585_000,
        compressedWidth: 1280,
        compressedHeight: 890,
        compressedBytes: 72_000,
        savedBytes: 1_585_000 - 72_000,
        name: 'screen.png',
        kind: 'compressed',
      })
      expect(ledger[1]).toMatchObject({
        attachmentId: 'sha256:tool-img',
        source: 'tool',
        preset: 'balanced',
        compressedWidth: 1280,
        compressedHeight: 720,
        kind: 'compressed',
      })
      expect(ledger[2]).toMatchObject({
        sessionId: 'sess-1',
        turn: 2,
        step: 1,
        attachmentId: 'sha256:user-img',
        kind: 'reused',
      })
      expect(ledger[4]).toMatchObject({
        sessionId: 'sess-1',
        turn: 3,
        step: 0,
        preset: 'compact',
        compressedWidth: 1024,
        kind: 'compressed',
      })
    } finally {
      await fork.dispose()
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it('validates imageCompression configuration loudly', () => {
    expect(() => validateContextHealthPluginConfig({
      imageCompression: { enabled: true, preset: 'compact' },
    })).not.toThrow()
    expect(() => validateContextHealthPluginConfig({
      imageCompression: { enabled: false, preset: 'quality', maxLongEdge: 1400, targetBytes: 200_000, maxBytes: 350_000 },
    })).not.toThrow()
    expect(() => validateContextHealthPluginConfig({
      imageCompression: { preset: 'ultra' as never },
    })).toThrow(/preset/)
    expect(() => validateContextHealthPluginConfig({
      imageCompression: { enabled: 'yes' as never },
    })).toThrow(/boolean/)
    expect(() => validateContextHealthPluginConfig({
      imageCompression: { unknownKey: true } as never,
    })).toThrow(/unknown imageCompression key/)
    expect(() => validateContextHealthPluginConfig({
      imageCompression: { targetBytes: 500_000, maxBytes: 200_000 },
    })).toThrow(/must not exceed/)
  })

  it('attaches only first-time compressions onto trend points and aggregates global overview', () => {
    const records: ImageCompressionLogRecord[] = [
      {
        ts: 10_000,
        day: '2026-12-19',
        sessionId: 's1',
        turn: 2,
        step: 1,
        model: 'claude-sonnet-4',
        attachmentId: 'img-user-1',
        variantId: 'v1',
        source: 'user',
        preset: 'balanced',
        originalWidth: 2000,
        originalHeight: 1000,
        originalBytes: 1_000_000,
        compressedWidth: 1280,
        compressedHeight: 640,
        compressedBytes: 200_000,
        savedBytes: 800_000,
        mediaType: 'image/webp',
        kind: 'compressed',
      },
      {
        ts: 20_000,
        day: '2026-12-19',
        sessionId: 's1',
        turn: 3,
        step: 1,
        model: 'claude-sonnet-4',
        attachmentId: 'img-user-1',
        variantId: 'v1',
        source: 'user',
        preset: 'balanced',
        originalWidth: 2000,
        originalHeight: 1000,
        originalBytes: 1_000_000,
        compressedWidth: 1280,
        compressedHeight: 640,
        compressedBytes: 200_000,
        savedBytes: 800_000,
        mediaType: 'image/webp',
        kind: 'reused',
      },
      {
        ts: 30_000,
        day: '2026-12-19',
        sessionId: 's2',
        turn: 1,
        step: 2,
        model: 'gpt-4o',
        attachmentId: 'img-tool-1',
        variantId: 'v2',
        source: 'tool',
        preset: 'compact',
        originalWidth: 1920,
        originalHeight: 1080,
        originalBytes: 600_000,
        compressedWidth: 1024,
        compressedHeight: 576,
        compressedBytes: 100_000,
        savedBytes: 500_000,
        mediaType: 'image/jpeg',
        kind: 'compressed',
      },
    ]

    const points = [
      { time: 11_000, tokens: 5000 },
      { time: 21_000, tokens: 6000 },
      { time: 31_000, tokens: 7000 },
    ]
    const attached = attachImageCompressionsToRequestPoints(points, records)
    expect(attached[0]!.imageCompressions).toHaveLength(1)
    expect(attached[0]!.imageCompressions![0]).toMatchObject({
      attachmentId: 'img-user-1',
      source: 'user',
      turn: 2,
      step: 1,
      savedBytes: 800_000,
    })
    // Reused records do not attach duplicate anchors
    expect(attached[1]!.imageCompressions).toBeUndefined()
    expect(attached[2]!.imageCompressions?.[0]?.source).toBe('tool')

    const overview = buildGlobalImageCompressionOverview(records, { from: '2026-12-19', to: '2026-12-19' })
    expect(overview.compressedCount).toBe(2)
    expect(overview.reusedCount).toBe(1)
    expect(overview.reuseRatio).toBeCloseTo(1 / 3, 5)
    expect(overview.firstSavedBytes).toBe(1_300_000)
    expect(overview.reusedSavedBytes).toBe(800_000)
    expect(overview.totalSavedBytes).toBe(2_100_000)
    expect(overview.sessionCount).toBe(2)
    expect(overview.bySource.user.totalSavedBytes).toBe(1_600_000)
    expect(overview.bySource.tool.totalSavedBytes).toBe(500_000)
  })

  it('anchors >180s long requests by duration window or forward lookup and never snaps backward onto finished requests', () => {
    const baseRecord = (attachmentId: string, ts: number): ImageCompressionLogRecord => ({
      ts,
      day: '2026-12-19',
      sessionId: 's-long',
      attachmentId,
      variantId: `v-${attachmentId}`,
      source: 'user',
      preset: 'balanced',
      originalWidth: 2000,
      originalHeight: 1000,
      originalBytes: 1_000_000,
      compressedWidth: 1280,
      compressedHeight: 640,
      compressedBytes: 200_000,
      savedBytes: 800_000,
      mediaType: 'image/webp',
      kind: 'compressed',
    })

    // Previous request finished at t=100s; long request runs t=120s..t=370s (250s > 180s).
    const points = [
      { time: 100_000, tokens: 4000 },
      { time: 370_000, tokens: 9000 },
    ]
    const durations = new Map<number, number>([
      [100_000, 15_000],
      [370_000, 250_000],
    ])

    // 1. With durationMs: matches in-flight window even when >180s before completion.
    const byWindow = attachImageCompressionsToRequestPoints(
      points,
      [baseRecord('img-window', 120_000)],
      durations,
    )
    expect(byWindow[0]!.imageCompressions).toBeUndefined()
    expect(byWindow[1]!.imageCompressions?.map(m => m.attachmentId)).toEqual(['img-window'])

    // 2. With small pre-start skew (5s before request start): still anchors to the long request.
    const bySkew = attachImageCompressionsToRequestPoints(
      points,
      [baseRecord('img-skew', 115_000)],
      durations,
    )
    expect(bySkew[0]!.imageCompressions).toBeUndefined()
    expect(bySkew[1]!.imageCompressions?.map(m => m.attachmentId)).toEqual(['img-skew'])

    // 3. Very long request (>600s) with durationMs still anchors cleanly.
    const veryLong = attachImageCompressionsToRequestPoints(
      [{ time: 100_000, tokens: 4000 }, { time: 900_000, tokens: 12000 }],
      [baseRecord('img-very-long', 120_000)],
      new Map<number, number>([[100_000, 10_000], [900_000, 780_000]]),
    )
    expect(veryLong[0]!.imageCompressions).toBeUndefined()
    expect(veryLong[1]!.imageCompressions?.map(m => m.attachmentId)).toEqual(['img-very-long'])

    // 4. Without durationMs: prefers the first point ending at/after rec.ts, never snaps backward.
    const forward = attachImageCompressionsToRequestPoints(
      points,
      [baseRecord('img-forward', 120_000)],
    )
    expect(forward[0]!.imageCompressions).toBeUndefined()
    expect(forward[1]!.imageCompressions?.map(m => m.attachmentId)).toEqual(['img-forward'])

    // 5. Only an already-finished request exists well before rec.ts: leave unattached instead of mis-anchoring.
    const onlyFinished = attachImageCompressionsToRequestPoints(
      [{ time: 100_000, tokens: 4000 }],
      [baseRecord('img-orphan', 120_000)],
      new Map<number, number>([[100_000, 10_000]]),
    )
    expect(onlyFinished[0]!.imageCompressions).toBeUndefined()
  })

  it('skips emitting ledger rows (and never calls session.append) when re-encoding does not reduce byte size', async () => {
    const ctx = new Context()
    const appendSpy = vi.fn()
    const fakeSession = {
      events: [] as Array<{ type: string; data: unknown }>,
      append: appendSpy,
    }
    new (class extends Service {
      constructor(c: Context) { super(c, 'sessions' as never, true) }
      get(id: string) { return id === 'sess-no-save' ? fakeSession : undefined }
    })(ctx)
    new (class extends Service {
      constructor(c: Context) { super(c, 'llm' as never, true) }
    })(ctx)

    let returnedBytes = 100_000
    const attachments = new (class extends Service {
      constructor(c: Context) { super(c, 'attachments' as never, true) }
      async readImageRequest(_ref: ImageAttachmentRefLike, target: ImageRequestTargetLike) {
        return {
          variantId: `var:${target.width}x${target.height}:${returnedBytes}`,
          width: target.width,
          height: target.height,
          bytes: returnedBytes,
          mediaType: 'image/jpeg',
        }
      }
    })(ctx)

    const dataDir = await mkdtemp(join(tmpdir(), 'dsh-img-nosave-'))
    const compressionLog = new ImageCompressionLog(() => dataDir)
    const fork = ctx.plugin({
      name: 'test-image-compression-no-save',
      apply(subCtx) {
        mountRequestImageCompression({
          ctx: subCtx,
          isEnabled: () => true,
          getPolicy: () => resolveImageCompressionPolicy({ preset: 'balanced' }),
          compressionLog,
        })
      },
    })
    await fork
    await vi.waitFor(() => {
      expect(Object.prototype.hasOwnProperty.call(attachments, 'readImageRequest')).toBe(true)
    }, { timeout: 5_000 })

    const ref: ImageAttachmentRefLike = {
      attachmentId: 'sha256:no-save',
      width: 2560,
      height: 1440,
      bytes: 100_000,
      mediaType: 'image/jpeg',
    }
    const routeTarget: ImageRequestTargetLike = {
      width: 2048,
      height: 2048,
      maxImageBytes: 2 * 1024 * 1024,
      imageTargetBytes: 1024 * 1024,
    }
    const runStream = async () => {
      const iterable = (ctx as unknown as {
        waterfall: (name: string, options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>
      }).waterfall('llm/stream', {
        sessionId: 'sess-no-save',
        turn: 1,
        step: 0,
        messages: [{ role: 'user', content: [{ type: 'image', attachment: ref }] }],
      }, async function* () {
        const res = await attachments.readImageRequest(ref, routeTarget)
        yield { type: 'finish', res }
      })
      for await (const _chunk of iterable) {
        // drain
      }
    }

    try {
      // Equal bytes even though dimensions shrunk (2560x1440 -> 1280x720).
      returnedBytes = 100_000
      await runStream()
      // Larger bytes after re-encoding.
      returnedBytes = 120_000
      await runStream()
      await compressionLog.flush()
      expect(appendSpy).not.toHaveBeenCalled()
      expect(await compressionLog.readForSessions(['sess-no-save'])).toHaveLength(0)

      // NaN bytes should also be ignored safely.
      returnedBytes = Number.NaN
      await runStream()
      await compressionLog.flush()
      expect(appendSpy).not.toHaveBeenCalled()
      expect(await compressionLog.readForSessions(['sess-no-save'])).toHaveLength(0)

      // Strictly smaller bytes records exact positive savings without touching host session.append.
      returnedBytes = 60_000
      await runStream()
      await compressionLog.flush()
      expect(appendSpy).not.toHaveBeenCalled()
      const ledger = await compressionLog.readForSessions(['sess-no-save'])
      expect(ledger).toHaveLength(1)
      expect(ledger[0]?.savedBytes).toBe(40_000)
    } finally {
      await fork.dispose()
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it('still establishes streamContext and records fallback user attribution when initial messages contain no image refs', async () => {
    const ctx = new Context()
    const appendSpy = vi.fn()
    const fakeSession = {
      events: [] as Array<{ type: string; data: unknown }>,
      append: appendSpy,
    }
    new (class extends Service {
      constructor(c: Context) { super(c, 'sessions' as never, true) }
      get(id: string) { return id === 'sess-late-img' ? fakeSession : undefined }
    })(ctx)
    new (class extends Service {
      constructor(c: Context) { super(c, 'llm' as never, true) }
    })(ctx)
    const attachments = new (class extends Service {
      constructor(c: Context) { super(c, 'attachments' as never, true) }
      async readImageRequest(_ref: ImageAttachmentRefLike, target: ImageRequestTargetLike) {
        return {
          variantId: `var:${target.width}x${target.height}`,
          width: target.width,
          height: target.height,
          bytes: 80_000,
          mediaType: 'image/jpeg',
        }
      }
    })(ctx)

    const dataDir = await mkdtemp(join(tmpdir(), 'dsh-img-late-'))
    const compressionLog = new ImageCompressionLog(() => dataDir)
    const fork = ctx.plugin({
      name: 'test-image-compression-late-source',
      apply(subCtx) {
        mountRequestImageCompression({
          ctx: subCtx,
          isEnabled: () => true,
          getPolicy: () => resolveImageCompressionPolicy({ preset: 'balanced' }),
          compressionLog,
        })
      },
    })
    await fork
    await vi.waitFor(() => {
      expect(Object.prototype.hasOwnProperty.call(attachments, 'readImageRequest')).toBe(true)
    }, { timeout: 5_000 })

    const lateRef: ImageAttachmentRefLike = {
      attachmentId: 'sha256:late-img',
      width: 2560,
      height: 1440,
      bytes: 500_000,
      mediaType: 'image/png',
      name: 'late.png',
    }
    const routeTarget: ImageRequestTargetLike = {
      width: 2048,
      height: 2048,
      maxImageBytes: 2 * 1024 * 1024,
      imageTargetBytes: 1024 * 1024,
    }

    try {
      const iterable = (ctx as unknown as {
        waterfall: (name: string, options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>
      }).waterfall('llm/stream', {
        sessionId: 'sess-late-img',
        turn: 2,
        step: 1,
        provider: 'magpie',
        model: 'claude-sonnet-4-6',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'no image block yet' }] }],
      }, async function* () {
        await attachments.readImageRequest(lateRef, routeTarget)
        yield { type: 'finish' }
      })
      for await (const _chunk of iterable) {
        // drain
      }
      await compressionLog.flush()

      expect(appendSpy).not.toHaveBeenCalled()

      const ledger = await compressionLog.readForSessions(['sess-late-img'])
      expect(ledger).toHaveLength(1)
      expect(ledger[0]).toMatchObject({
        sessionId: 'sess-late-img',
        attachmentId: 'sha256:late-img',
        source: 'user',
        originalBytes: 500_000,
        compressedBytes: 80_000,
        savedBytes: 420_000,
        name: 'late.png',
        kind: 'compressed',
      })
    } finally {
      await fork.dispose()
      await rm(dataDir, { recursive: true, force: true })
    }
  })
})

function makeCompressionRecord(id: string, ts: number): ImageCompressionLogRecord {
  return {
    ts,
    day: '2026-12-19',
    sessionId: 'sess-mig',
    attachmentId: id,
    variantId: `var-${id}`,
    source: 'user',
    preset: 'balanced',
    originalWidth: 1600,
    originalHeight: 900,
    originalBytes: 800_000,
    compressedWidth: 1280,
    compressedHeight: 720,
    compressedBytes: 160_000,
    savedBytes: 640_000,
    mediaType: 'image/jpeg',
    kind: 'compressed',
  }
}

describe('ImageCompressionLog lazy dir resolution & migration safety', () => {
  it('resolves currentDir() inside the write chain so queued appends after a flip land in the new directory', async () => {
    const oldDir = await mkdtemp(join(tmpdir(), 'dsh-img-lazy-old-'))
    const newDir = await mkdtemp(join(tmpdir(), 'dsh-img-lazy-new-'))
    let activeDir = oldDir
    const log = new ImageCompressionLog(() => activeDir)

    let markEntered!: () => void
    let release!: () => void
    const enteredPromise = new Promise<void>(resolve => { markEntered = resolve })
    const releasePromise = new Promise<void>(resolve => { release = resolve })
    appendGate.matcher = path => path === join(oldDir, IMAGE_COMPRESSIONS_FILE)
    appendGate.entered = markEntered
    appendGate.wait = releasePromise

    try {
      const p1 = log.append(makeCompressionRecord('img-1', 1_000))
      await enteredPromise

      // Enqueue img-2 while activeDir is still oldDir; it must NOT bind oldDir eagerly.
      const p2 = log.append(makeCompressionRecord('img-2', 2_000))
      activeDir = newDir
      release()

      await Promise.all([p1, p2])
      await log.flush()

      const oldLines = (await readFile(join(oldDir, IMAGE_COMPRESSIONS_FILE), 'utf8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line) as ImageCompressionLogRecord)
      const newLines = (await readFile(join(newDir, IMAGE_COMPRESSIONS_FILE), 'utf8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line) as ImageCompressionLogRecord)

      expect(oldLines.map(r => r.attachmentId)).toEqual(['img-1'])
      expect(newLines.map(r => r.attachmentId)).toEqual(['img-2'])
    } finally {
      appendGate.matcher = undefined
      appendGate.entered = undefined
      appendGate.wait = undefined
      await rm(oldDir, { recursive: true, force: true })
      await rm(newDir, { recursive: true, force: true })
    }
  })

  it('preserves all records with no orphan source files across concurrent append + migration', async () => {
    const oldDir = await mkdtemp(join(tmpdir(), 'dsh-img-mig-old-'))
    const newDir = await mkdtemp(join(tmpdir(), 'dsh-img-mig-new-'))
    let activeDir = oldDir
    const log = new ImageCompressionLog(() => activeDir)

    try {
      await log.append(makeCompressionRecord('img-before', 1_000))
      await log.flush()
      await copyData(oldDir, newDir)
      await cleanSource(oldDir, newDir)

      // Flip directory and fire concurrent appends after source cleanup.
      activeDir = newDir
      await Promise.all([
        log.append(makeCompressionRecord('img-during-1', 2_000)),
        log.append(makeCompressionRecord('img-during-2', 3_000)),
      ])
      await log.flush()

      const migrated = await log.readAll()
      expect(migrated.map(r => r.attachmentId)).toEqual(['img-before', 'img-during-1', 'img-during-2'])
      expect(existsSync(oldDir)).toBe(false)
    } finally {
      await rm(oldDir, { recursive: true, force: true })
      await rm(newDir, { recursive: true, force: true })
    }
  })

  it('isolates append failures so flush() resolves and later appends continue writing cleanly', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-img-err-'))
    const blockedPath = join(root, 'not-a-dir')
    const healthyDir = join(root, 'healthy')
    const { writeFile } = await import('node:fs/promises')
    await writeFile(blockedPath, 'blocker', 'utf8')

    let activeDir = blockedPath
    const warn = vi.fn()
    const log = new ImageCompressionLog(() => activeDir, { warn })

    try {
      await log.append(makeCompressionRecord('img-fail', 1_000))
      await expect(log.flush()).resolves.toBeUndefined()
      expect(warn).toHaveBeenCalledTimes(1)

      activeDir = healthyDir
      await log.append(makeCompressionRecord('img-ok', 2_000))
      await log.flush()
      const records = await log.readAll()
      expect(records.map(r => r.attachmentId)).toEqual(['img-ok'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('tightens imageTargetBytes proportionally while skipping lossy, tiny, and low-BPP unresized sources below targetBytes', () => {
    const compact = resolveImageCompressionPolicy({ preset: 'compact' })
    const balanced = resolveImageCompressionPolicy({ preset: 'balanced' })
    const quality = resolveImageCompressionPolicy({ preset: 'quality' })
    const routeTarget: ImageRequestTargetLike = {
      width: 2048,
      height: 2048,
      maxImageBytes: 2 * 1024 * 1024,
      imageTargetBytes: 1024 * 1024,
    }

    // 1440x1480 171KB chart PNG (smaller than 250KB preset cap, but needs resize):
    // balanced ratio 0.60 clamps targetBytes to floor(171242 * 0.60) = 102745 so DSH drops past q=85.
    const chartBalanced = tightenImageRequestTarget({
      width: 1440,
      height: 1480,
      bytes: 171_242,
      mediaType: 'image/png',
    }, routeTarget, balanced)
    expect(chartBalanced).toEqual({
      width: 1245,
      height: 1280,
      maxImageBytes: 400 * 1024,
      imageTargetBytes: Math.floor(171_242 * 0.60),
    })

    // Under compact (ratio 0.45): clamps to floor(171242 * 0.45) = 77058.
    const chartCompact = tightenImageRequestTarget({
      width: 1440,
      height: 1480,
      bytes: 171_242,
      mediaType: 'image/png',
    }, routeTarget, compact)
    expect(chartCompact).toEqual({
      width: 996,
      height: 1024,
      maxImageBytes: 250 * 1024,
      imageTargetBytes: Math.floor(171_242 * 0.45),
    })

    // Unresized medium high-BPP PNG (1200x900 180KB -> BPP 0.167 >= 0.12) tightens proportionally.
    const mediumUnresized = tightenImageRequestTarget({
      width: 1200,
      height: 900,
      bytes: 180_000,
      mediaType: 'image/png',
    }, routeTarget, balanced)
    expect(mediumUnresized.imageTargetBytes).toBe(Math.floor(180_000 * 0.60))

    // Unresized low-BPP PNG screenshot (1280x720 77KB -> BPP 0.086 < 0.12) skips ratio tightening.
    const lowBppPng = tightenImageRequestTarget({
      width: 1280,
      height: 720,
      bytes: 77 * 1024,
      mediaType: 'image/png',
    }, routeTarget, balanced)
    expect(lowBppPng.imageTargetBytes).toBe(250 * 1024)

    // Unresized already-lossy JPEG / WebP within policy.targetBytes skips secondary ratio tightening.
    const unresizedJpeg = tightenImageRequestTarget({
      width: 1200,
      height: 900,
      bytes: 180_000,
      mediaType: 'image/jpeg',
    }, routeTarget, balanced)
    expect(unresizedJpeg.imageTargetBytes).toBe(250 * 1024)

    const unresizedWebp = tightenImageRequestTarget({
      width: 1200,
      height: 900,
      bytes: 180_000,
      mediaType: 'image/webp',
    }, routeTarget, balanced)
    expect(unresizedWebp.imageTargetBytes).toBe(250 * 1024)

    // Unresized lossy JPEG ABOVE policy.targetBytes (300KB > 250KB) still tightens proportionally.
    const oversizedUnresizedJpeg = tightenImageRequestTarget({
      width: 1200,
      height: 900,
      bytes: 300 * 1024,
      mediaType: 'image/jpeg',
    }, routeTarget, balanced)
    expect(oversizedUnresizedJpeg.imageTargetBytes).toBe(Math.floor(300 * 1024 * 0.60))

    // Preset-aligned small-image floor (compact: 32KB, balanced: 40KB, quality: 64KB):
    // 674x173 36KB high-BPP PNG (BPP ~0.32) tightens under compact (>= 32KB) but passes through under balanced (< 40KB).
    const small36Kb: ImageAttachmentRefLike = {
      width: 674,
      height: 173,
      bytes: 36 * 1024,
      mediaType: 'image/png',
    }
    expect(tightenImageRequestTarget(small36Kb, routeTarget, compact).imageTargetBytes).toBe(Math.floor(36 * 1024 * 0.45))
    expect(tightenImageRequestTarget(small36Kb, routeTarget, balanced).imageTargetBytes).toBe(250 * 1024)

    // 674x173 50KB high-BPP PNG (BPP ~0.43) tightens under balanced (>= 40KB) but passes through under quality (< 64KB).
    const small50Kb: ImageAttachmentRefLike = {
      width: 674,
      height: 173,
      bytes: 50_682,
      mediaType: 'image/png',
    }
    expect(tightenImageRequestTarget(small50Kb, routeTarget, balanced).imageTargetBytes).toBe(Math.floor(50_682 * 0.60))
    expect(tightenImageRequestTarget(small50Kb, routeTarget, quality).imageTargetBytes).toBe(450 * 1024)

    // Large source (2MB) stays bounded by absolute preset cap (250KB < 2MB * 0.60).
    const largeSource = tightenImageRequestTarget({
      width: 2560,
      height: 1440,
      bytes: 2_000_000,
    }, routeTarget, balanced)
    expect(largeSource.imageTargetBytes).toBe(250 * 1024)

    // Explicit targetBytes override disables relative ratio clamping and preset minimum-savings thresholds.
    const explicitPolicy = resolveImageCompressionPolicy({ preset: 'balanced', targetBytes: 200 * 1024 })
    expect(explicitPolicy.targetByteRatio).toBeUndefined()
    expect(explicitPolicy.minSavingsRatio).toBeUndefined()
    expect(explicitPolicy.minSavedBytes).toBeUndefined()
    const explicitResult = tightenImageRequestTarget({
      width: 1440,
      height: 1480,
      bytes: 171_242,
    }, routeTarget, explicitPolicy)
    expect(explicitResult.imageTargetBytes).toBe(200 * 1024)
  })

  it('falls back to original pass-through when re-encoding inflates size and original fits route limits', async () => {
    const ctx = new Context()
    new (class extends Service {
      constructor(c: Context) { super(c, 'llm' as never, true) }
    })(ctx)
    const calls: ImageRequestTargetLike[] = []
    const attachments = new (class extends Service {
      constructor(c: Context) { super(c, 'attachments' as never, true) }
      async readImageRequest(ref: ImageAttachmentRefLike, target: ImageRequestTargetLike) {
        calls.push(target)
        // Simulate DSH pass-through when target covers ref dimensions and byte size.
        if (target.width >= ref.width && target.height >= ref.height && (ref.bytes ?? 0) <= target.imageTargetBytes) {
          return {
            variantId: 'var:original',
            width: ref.width,
            height: ref.height,
            bytes: ref.bytes,
            mediaType: ref.mediaType,
          }
        }
        // Simulate JPEG inflation (140KB PNG -> 145KB JPEG).
        return {
          variantId: 'var:inflated-jpeg',
          width: target.width,
          height: target.height,
          bytes: 145_000,
          mediaType: 'image/jpeg',
        }
      }
    })(ctx)

    const dataDir = await mkdtemp(join(tmpdir(), 'dsh-img-inflate-'))
    const compressionLog = new ImageCompressionLog(() => dataDir)
    const fork = ctx.plugin({
      name: 'test-image-inflation-fallback',
      apply(subCtx) {
        mountRequestImageCompression({
          ctx: subCtx,
          isEnabled: () => true,
          getPolicy: () => resolveImageCompressionPolicy({ preset: 'balanced' }),
          compressionLog,
        })
      },
    })
    await fork
    await vi.waitFor(() => {
      expect(Object.prototype.hasOwnProperty.call(attachments, 'readImageRequest')).toBe(true)
    }, { timeout: 5_000 })

    const ref: ImageAttachmentRefLike = {
      attachmentId: 'sha256:compact-png',
      width: 1440,
      height: 1480,
      bytes: 140_000,
      mediaType: 'image/png',
    }
    const routeTarget: ImageRequestTargetLike = {
      width: 2048,
      height: 2048,
      maxImageBytes: 1024 * 1024,
      imageTargetBytes: 1024 * 1024,
    }

    try {
      const result = await attachments.readImageRequest(ref, routeTarget) as {
        variantId: string
        bytes: number
        mediaType: string
      }
      expect(calls).toHaveLength(2)
      expect(result).toMatchObject({
        variantId: 'var:original',
        bytes: 140_000,
        mediaType: 'image/png',
      })
      await compressionLog.flush()
      expect(await compressionLog.readAll()).toHaveLength(0)

      // When original exceeds route dimension cap (3000 > 2048), NEVER fall back to original.
      calls.length = 0
      const oversizedRef: ImageAttachmentRefLike = {
        attachmentId: 'sha256:oversized-png',
        width: 3000,
        height: 1500,
        bytes: 140_000,
        mediaType: 'image/png',
      }
      const oversizedResult = await attachments.readImageRequest(oversizedRef, routeTarget) as {
        variantId: string
        bytes: number
      }
      expect(calls).toHaveLength(1)
      expect(oversizedResult.variantId).toBe('var:inflated-jpeg')
    } finally {
      await fork.dispose()
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it('hydrates per-session dedupe state from durable ledger across restarts so existing images record as reused', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'dsh-img-hydrate-'))
    const compressionLog = new ImageCompressionLog(() => dataDir)
    const ref: ImageAttachmentRefLike = {
      attachmentId: 'sha256:restart-img',
      width: 1440,
      height: 1480,
      bytes: 171_000,
      mediaType: 'image/png',
      name: 'preview.png',
    }
    const routeTarget: ImageRequestTargetLike = {
      width: 2048,
      height: 2048,
      maxImageBytes: 2 * 1024 * 1024,
      imageTargetBytes: 1024 * 1024,
    }

    const runOneLifecycle = async () => {
      const ctx = new Context()
      new (class extends Service {
        constructor(c: Context) { super(c, 'sessions' as never, true) }
        get() { return { events: [] as Array<{ type: string; data: unknown }> } }
      })(ctx)
      new (class extends Service {
        constructor(c: Context) { super(c, 'llm' as never, true) }
      })(ctx)
      const attachments = new (class extends Service {
        constructor(c: Context) { super(c, 'attachments' as never, true) }
        async readImageRequest(_r: ImageAttachmentRefLike, target: ImageRequestTargetLike) {
          return {
            variantId: `var:${target.width}x${target.height}`,
            width: target.width,
            height: target.height,
            bytes: 97_000,
            mediaType: 'image/jpeg',
          }
        }
      })(ctx)
      const fork = ctx.plugin({
        name: 'test-image-hydrate',
        apply(subCtx) {
          mountRequestImageCompression({
            ctx: subCtx,
            isEnabled: () => true,
            getPolicy: () => resolveImageCompressionPolicy({ preset: 'balanced' }),
            compressionLog,
          })
        },
      })
      await fork
      await vi.waitFor(() => {
        expect(Object.prototype.hasOwnProperty.call(attachments, 'readImageRequest')).toBe(true)
      }, { timeout: 5_000 })

      const iterable = (ctx as unknown as {
        waterfall: (name: string, options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>
      }).waterfall('llm/stream', {
        sessionId: 'sess-restart',
        turn: 1,
        step: 0,
        messages: [{ role: 'tool', content: [{ type: 'image', attachment: ref }] }],
      }, async function* () {
        await attachments.readImageRequest(ref, routeTarget)
        yield { type: 'finish' }
      })
      for await (const _chunk of iterable) {
        // drain
      }
      await compressionLog.flush()
      await fork.dispose()
    }

    try {
      await runOneLifecycle()
      // Simulated restart with fresh Context and fresh in-memory Map over same ledger.
      await runOneLifecycle()
      const ledger = await compressionLog.readForSessions(['sess-restart'])
      expect(ledger.map(r => r.kind)).toEqual(['compressed', 'reused'])
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it('bounds the per-session dedupe cache to 500 entries using LRU eviction', async () => {
    expect(REQUEST_IMAGE_COMPRESSION_SESSION_CACHE_MAX).toBe(500)
    const ctx = new Context()
    const appendSpy = vi.fn()
    const sessionsById = new Map<string, { events: Array<{ type: string; data: unknown }>; append: typeof appendSpy }>()
    const getOrCreateSession = (id: string) => {
      let s = sessionsById.get(id)
      if (s === undefined) {
        s = {
          events: [],
          append: appendSpy,
        }
        sessionsById.set(id, s)
      }
      return s
    }
    new (class extends Service {
      constructor(c: Context) { super(c, 'sessions' as never, true) }
      get(id: string) { return getOrCreateSession(id) }
    })(ctx)
    new (class extends Service {
      constructor(c: Context) { super(c, 'llm' as never, true) }
    })(ctx)
    const attachments = new (class extends Service {
      constructor(c: Context) { super(c, 'attachments' as never, true) }
      async readImageRequest(_ref: ImageAttachmentRefLike, target: ImageRequestTargetLike) {
        return {
          variantId: `var:${target.width}x${target.height}`,
          width: target.width,
          height: target.height,
          bytes: 80_000,
          mediaType: 'image/jpeg',
        }
      }
    })(ctx)

    const dataDir = await mkdtemp(join(tmpdir(), 'dsh-img-lru-'))
    const compressionLog = new ImageCompressionLog(() => dataDir)
    const fork = ctx.plugin({
      name: 'test-image-compression-lru',
      apply(subCtx) {
        mountRequestImageCompression({
          ctx: subCtx,
          isEnabled: () => true,
          getPolicy: () => resolveImageCompressionPolicy({ preset: 'balanced' }),
          compressionLog,
        })
      },
    })
    await fork
    await vi.waitFor(() => {
      expect(Object.prototype.hasOwnProperty.call(attachments, 'readImageRequest')).toBe(true)
    }, { timeout: 5_000 })

    const ref: ImageAttachmentRefLike = {
      attachmentId: 'sha256:lru-img',
      width: 2560,
      height: 1440,
      bytes: 500_000,
      mediaType: 'image/png',
    }
    const routeTarget: ImageRequestTargetLike = {
      width: 2048,
      height: 2048,
      maxImageBytes: 2 * 1024 * 1024,
      imageTargetBytes: 1024 * 1024,
    }
    const trigger = async (sessionId: string) => {
      const iterable = (ctx as unknown as {
        waterfall: (name: string, options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>
      }).waterfall('llm/stream', {
        sessionId,
        messages: [{ role: 'user', content: [{ type: 'image', attachment: ref }] }],
      }, async function* () {
        await attachments.readImageRequest(ref, routeTarget)
        yield { type: 'finish' }
      })
      for await (const _chunk of iterable) {
        // drain
      }
    }

    try {
      for (let i = 0; i < 500; i += 1) {
        await trigger(`s-${i}`)
      }
      // Touch s-0 so it becomes most-recently-used; s-1 becomes the oldest.
      await trigger('s-0')
      await compressionLog.flush()
      expect((await compressionLog.readForSessions(['s-0'])).map(r => r.kind)).toEqual(['compressed', 'reused'])

      // Adding s-500 evicts s-1 (oldest), keeping s-0.
      await trigger('s-500')
      await trigger('s-0')
      await trigger('s-1')
      await compressionLog.flush()

      expect(appendSpy).not.toHaveBeenCalled()
      expect((await compressionLog.readForSessions(['s-0'])).map(r => r.kind)).toEqual(['compressed', 'reused', 'reused'])
      expect((await compressionLog.readForSessions(['s-1'])).map(r => r.kind)).toEqual(['compressed', 'compressed'])
    } finally {
      await fork.dispose()
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it('does not trigger a redundant pass-through fallback or ledger write when host already passes through original bytes', async () => {
    const ctx = new Context()
    new (class extends Service {
      constructor(c: Context) { super(c, 'llm' as never, true) }
    })(ctx)
    const calls: ImageRequestTargetLike[] = []
    const attachments = new (class extends Service {
      constructor(c: Context) { super(c, 'attachments' as never, true) }
      async readImageRequest(ref: ImageAttachmentRefLike, target: ImageRequestTargetLike) {
        calls.push(target)
        if (target.width >= ref.width && target.height >= ref.height && (ref.bytes ?? 0) <= target.imageTargetBytes) {
          return {
            variantId: 'var:host-passthrough',
            width: ref.width,
            height: ref.height,
            bytes: ref.bytes,
            mediaType: ref.mediaType,
          }
        }
        return {
          variantId: 'var:unexpected-reencode',
          width: target.width,
          height: target.height,
          bytes: 50_000,
          mediaType: 'image/jpeg',
        }
      }
    })(ctx)

    const dataDir = await mkdtemp(join(tmpdir(), 'dsh-img-prefilter-pt-'))
    const compressionLog = new ImageCompressionLog(() => dataDir)
    const fork = ctx.plugin({
      name: 'test-image-prefilter-passthrough',
      apply(subCtx) {
        mountRequestImageCompression({
          ctx: subCtx,
          isEnabled: () => true,
          getPolicy: () => resolveImageCompressionPolicy({ preset: 'balanced' }),
          compressionLog,
        })
      },
    })
    await fork
    await vi.waitFor(() => {
      expect(Object.prototype.hasOwnProperty.call(attachments, 'readImageRequest')).toBe(true)
    }, { timeout: 5_000 })

    const lowBppPng: ImageAttachmentRefLike = {
      attachmentId: 'sha256:low-bpp-77k',
      width: 1280,
      height: 720,
      bytes: 77 * 1024,
      mediaType: 'image/png',
    }
    const unresizedJpeg: ImageAttachmentRefLike = {
      attachmentId: 'sha256:jpeg-180k',
      width: 1200,
      height: 900,
      bytes: 180 * 1024,
      mediaType: 'image/jpeg',
    }
    const routeTarget: ImageRequestTargetLike = {
      width: 2048,
      height: 2048,
      maxImageBytes: 2 * 1024 * 1024,
      imageTargetBytes: 1024 * 1024,
    }

    try {
      const iterable = (ctx as unknown as {
        waterfall: (name: string, options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>
      }).waterfall('llm/stream', {
        sessionId: 'sess-pt',
        messages: [
          { role: 'tool', content: [{ type: 'image', attachment: lowBppPng }] },
          { role: 'user', content: [{ type: 'image', attachment: unresizedJpeg }] },
        ],
      }, async function* () {
        const r1 = await attachments.readImageRequest(lowBppPng, routeTarget) as { variantId: string; bytes: number }
        const r2 = await attachments.readImageRequest(unresizedJpeg, routeTarget) as { variantId: string; bytes: number }
        expect(r1).toMatchObject({ variantId: 'var:host-passthrough', bytes: 77 * 1024 })
        expect(r2).toMatchObject({ variantId: 'var:host-passthrough', bytes: 180 * 1024 })
        yield { type: 'finish' }
      })
      for await (const _chunk of iterable) {
        // drain
      }
      // Exactly 1 host call per image (no redundant passthrough retry).
      expect(calls).toHaveLength(2)
      expect(calls[0]?.imageTargetBytes).toBe(250 * 1024)
      expect(calls[1]?.imageTargetBytes).toBe(250 * 1024)
      await compressionLog.flush()
      expect(await compressionLog.readAll()).toHaveLength(0)
    } finally {
      await fork.dispose()
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it('falls back to original on insufficient savings ratio or saved bytes, respects preset thresholds and explicit targetBytes, and never falls back past route caps', async () => {
    const ctx = new Context()
    new (class extends Service {
      constructor(c: Context) { super(c, 'llm' as never, true) }
    })(ctx)

    let simulatedEncodedBytes = 72 * 1024
    let liveConfig: ImageCompressionConfig = { enabled: true, preset: 'balanced' }
    const calls: Array<{ attachmentId?: string; target: ImageRequestTargetLike }> = []
    const attachments = new (class extends Service {
      constructor(c: Context) { super(c, 'attachments' as never, true) }
      async readImageRequest(ref: ImageAttachmentRefLike, target: ImageRequestTargetLike) {
        calls.push({ attachmentId: ref.attachmentId, target })
        if (target.width >= ref.width && target.height >= ref.height && (ref.bytes ?? 0) <= target.imageTargetBytes) {
          return {
            variantId: 'var:original',
            width: ref.width,
            height: ref.height,
            bytes: ref.bytes,
            mediaType: ref.mediaType,
          }
        }
        return {
          variantId: `var:encoded:${simulatedEncodedBytes}`,
          width: target.width,
          height: target.height,
          bytes: simulatedEncodedBytes,
          mediaType: 'image/jpeg',
        }
      }
    })(ctx)

    const dataDir = await mkdtemp(join(tmpdir(), 'dsh-img-min-savings-'))
    const compressionLog = new ImageCompressionLog(() => dataDir)
    const fork = ctx.plugin({
      name: 'test-image-min-savings',
      apply(subCtx) {
        mountRequestImageCompression({
          ctx: subCtx,
          isEnabled: () => liveConfig.enabled === true,
          getPolicy: () => resolveImageCompressionPolicy(liveConfig),
          compressionLog,
        })
      },
    })
    await fork
    await vi.waitFor(() => {
      expect(Object.prototype.hasOwnProperty.call(attachments, 'readImageRequest')).toBe(true)
    }, { timeout: 5_000 })

    const routeTarget: ImageRequestTargetLike = {
      width: 2048,
      height: 2048,
      maxImageBytes: 512 * 1024,
      imageTargetBytes: 512 * 1024,
    }
    const runRead = async (ref: ImageAttachmentRefLike, target = routeTarget) => {
      let out: unknown
      const iterable = (ctx as unknown as {
        waterfall: (name: string, options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>
      }).waterfall('llm/stream', {
        sessionId: 'sess-savings',
        messages: [{ role: 'tool', content: [{ type: 'image', attachment: ref }] }],
      }, async function* () {
        out = await attachments.readImageRequest(ref, target)
        yield { type: 'finish' }
      })
      for await (const _chunk of iterable) {
        // drain
      }
      return out as { variantId: string; bytes: number; mediaType: string }
    }

    try {
      // 1. Both ratio and bytes insufficient (77KB -> 72KB, -5KB / -6.5%) -> falls back to original, nothing logged.
      const lowGainRef: ImageAttachmentRefLike = {
        attachmentId: 'sha256:77k-to-72k',
        width: 1440,
        height: 900,
        bytes: 77 * 1024,
        mediaType: 'image/png',
      }
      simulatedEncodedBytes = 72 * 1024
      expect(await runRead(lowGainRef)).toMatchObject({ variantId: 'var:original', bytes: 77 * 1024 })
      expect(calls).toHaveLength(2)

      // 2. Enough bytes (40KB >= 16KB) but ratio too low (300KB -> 260KB, -13.3% < 15%) -> falls back.
      calls.length = 0
      const lowRatioRef: ImageAttachmentRefLike = {
        attachmentId: 'sha256:300k-to-260k',
        width: 1440,
        height: 900,
        bytes: 300 * 1024,
        mediaType: 'image/png',
      }
      simulatedEncodedBytes = 260 * 1024
      expect(await runRead(lowRatioRef)).toMatchObject({ variantId: 'var:original', bytes: 300 * 1024 })
      expect(calls).toHaveLength(2)

      // 3. Enough ratio (25% >= 15%) but saved bytes too small (60KB -> 45KB, -15KB < 16KB) -> falls back.
      calls.length = 0
      const lowBytesRef: ImageAttachmentRefLike = {
        attachmentId: 'sha256:60k-to-45k',
        width: 1440,
        height: 900,
        bytes: 60 * 1024,
        mediaType: 'image/png',
      }
      simulatedEncodedBytes = 45 * 1024
      expect(await runRead(lowBytesRef)).toMatchObject({ variantId: 'var:original', bytes: 60 * 1024 })
      expect(calls).toHaveLength(2)

      // 4. Preset threshold differentiation: 200KB -> 176KB (-24KB, -12%):
      //    balanced (15%) & quality (20%) fall back, compact (10%) keeps compressed result.
      const presetRef: ImageAttachmentRefLike = {
        attachmentId: 'sha256:200k-to-176k',
        width: 1440,
        height: 900,
        bytes: 200 * 1024,
        mediaType: 'image/png',
      }
      simulatedEncodedBytes = 176 * 1024
      liveConfig = { enabled: true, preset: 'balanced' }
      expect((await runRead(presetRef)).variantId).toBe('var:original')
      liveConfig = { enabled: true, preset: 'quality' }
      expect((await runRead(presetRef)).variantId).toBe('var:original')
      liveConfig = { enabled: true, preset: 'compact' }
      expect((await runRead(presetRef)).variantId).toBe(`var:encoded:${176 * 1024}`)

      // 5. Meets both thresholds under balanced (133KB -> 107KB, -26KB / -19.5%) -> keeps compressed & logs.
      liveConfig = { enabled: true, preset: 'balanced' }
      const goodGainRef: ImageAttachmentRefLike = {
        attachmentId: 'sha256:133k-to-107k',
        width: 1280,
        height: 720,
        bytes: 133 * 1024,
        mediaType: 'image/png',
      }
      simulatedEncodedBytes = 107 * 1024
      expect(await runRead(goodGainRef)).toMatchObject({ variantId: `var:encoded:${107 * 1024}`, bytes: 107 * 1024 })

      // 6. Explicit targetBytes override disables preset minimum-savings guard (keeps 130KB -> 115KB)
      //    but still falls back on 0 savings / inflation.
      liveConfig = { enabled: true, preset: 'balanced', targetBytes: 120 * 1024 }
      const explicitRef: ImageAttachmentRefLike = {
        attachmentId: 'sha256:explicit-130k',
        width: 1200,
        height: 800,
        bytes: 130 * 1024,
        mediaType: 'image/png',
      }
      simulatedEncodedBytes = 115 * 1024
      expect((await runRead(explicitRef)).variantId).toBe(`var:encoded:${115 * 1024}`)
      simulatedEncodedBytes = 130 * 1024
      expect((await runRead({ ...explicitRef, attachmentId: 'sha256:explicit-zero' })).variantId).toBe('var:original')

      // 7. Original exceeds route maxImageBytes (600KB > 512KB): NEVER fall back even when savings are tiny.
      liveConfig = { enabled: true, preset: 'balanced' }
      calls.length = 0
      const overMaxBytesRef: ImageAttachmentRefLike = {
        attachmentId: 'sha256:over-route-maxbytes',
        width: 1200,
        height: 800,
        bytes: 600 * 1024,
        mediaType: 'image/png',
      }
      simulatedEncodedBytes = 595 * 1024 // only -5KB / -0.8%
      const strictRoute: ImageRequestTargetLike = {
        width: 2048,
        height: 2048,
        maxImageBytes: 512 * 1024,
        imageTargetBytes: 512 * 1024,
      }
      expect((await runRead(overMaxBytesRef, strictRoute)).variantId).toBe(`var:encoded:${595 * 1024}`)
      expect(calls).toHaveLength(1)

      await compressionLog.flush()
      const loggedIds = (await compressionLog.readAll()).map(r => r.attachmentId)
      expect(loggedIds).toEqual([
        'sha256:200k-to-176k',
        'sha256:133k-to-107k',
        'sha256:explicit-130k',
        'sha256:over-route-maxbytes',
      ])
    } finally {
      await fork.dispose()
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it('memoizes fallback decisions in a bounded in-process LRU, respects route caps & preset changes, propagates AbortError, and clears on dispose', async () => {
    expect(REQUEST_IMAGE_COMPRESSION_FALLBACK_CACHE_MAX).toBe(500)
    const ctx = new Context()
    new (class extends Service {
      constructor(c: Context) { super(c, 'llm' as never, true) }
    })(ctx)

    let failPassthroughError: Error | undefined
    const calls: Array<{ attachmentId?: string; target: ImageRequestTargetLike }> = []
    const attachments = new (class extends Service {
      constructor(c: Context) { super(c, 'attachments' as never, true) }
      async readImageRequest(ref: ImageAttachmentRefLike, target: ImageRequestTargetLike, signal?: AbortSignal) {
        calls.push({ attachmentId: ref.attachmentId, target })
        const isPassthrough = target.width >= ref.width && target.height >= ref.height && (ref.bytes ?? 0) <= target.imageTargetBytes
        if (isPassthrough) {
          if (failPassthroughError !== undefined) {
            throw failPassthroughError
          }
          signal?.throwIfAborted()
          return {
            variantId: 'var:original',
            width: ref.width,
            height: ref.height,
            bytes: ref.bytes,
            mediaType: ref.mediaType,
          }
        }
        return {
          variantId: 'var:low-gain',
          width: target.width,
          height: target.height,
          bytes: Math.max(1, (ref.bytes ?? 80_000) - 5 * 1024),
          mediaType: 'image/jpeg',
        }
      }
    })(ctx)

    let liveConfig: ImageCompressionConfig = { enabled: true, preset: 'balanced' }
    const warn = vi.fn()
    const mount = () => ctx.plugin({
      name: 'test-image-fallback-lru',
      apply(subCtx) {
        mountRequestImageCompression({
          ctx: subCtx,
          isEnabled: () => liveConfig.enabled === true,
          getPolicy: () => resolveImageCompressionPolicy(liveConfig),
          logger: { warn },
        })
      },
    })

    let fork = mount()
    await fork
    await vi.waitFor(() => {
      expect(Object.prototype.hasOwnProperty.call(attachments, 'readImageRequest')).toBe(true)
    }, { timeout: 5_000 })

    const ref: ImageAttachmentRefLike = {
      attachmentId: 'sha256:lru-77k',
      width: 1440,
      height: 900,
      bytes: 77 * 1024,
      mediaType: 'image/png',
    }
    const routeA: ImageRequestTargetLike = {
      width: 2048,
      height: 2048,
      maxImageBytes: 1024 * 1024,
      imageTargetBytes: 1024 * 1024,
    }
    // Route B produces the exact same `tighter` (1280x800) under balanced,
    // but rejects original width (1440 > 1300) so fallback MUST NOT trigger.
    const routeB: ImageRequestTargetLike = {
      width: 1300,
      height: 1300,
      maxImageBytes: 1024 * 1024,
      imageTargetBytes: 1024 * 1024,
    }

    try {
      // Turn 1: misses LRU -> tighter + passthrough (2 calls).
      const r1 = await attachments.readImageRequest(ref, routeA) as { variantId: string }
      expect(r1.variantId).toBe('var:original')
      expect(calls).toHaveLength(2)

      // Turn 2: hits LRU -> direct passthrough only (1 call), skipping tighter completely.
      calls.length = 0
      const r2 = await attachments.readImageRequest(ref, routeA) as { variantId: string }
      expect(r2.variantId).toBe('var:original')
      expect(calls).toHaveLength(1)
      expect(calls[0]?.target.width).toBe(2048)

      // Same ref on stricter route B: MUST NOT hit fallback LRU because original exceeds routeB.width.
      calls.length = 0
      const rB = await attachments.readImageRequest(ref, routeB) as { variantId: string }
      expect(rB.variantId).toBe('var:low-gain')
      expect(calls).toHaveLength(1)
      expect(calls[0]?.target.width).toBe(1280)

      // Switching preset changes `tighter` and thresholds, so old fallback LRU entry is NOT reused.
      liveConfig = { enabled: true, preset: 'compact' }
      calls.length = 0
      const rCompact = await attachments.readImageRequest(ref, routeA) as { variantId: string }
      expect(rCompact.variantId).toBe('var:original')
      expect(calls).toHaveLength(2)
      liveConfig = { enabled: true, preset: 'balanced' }

      // AbortError on cached passthrough MUST rethrow instead of silently degrading.
      const abortController = new AbortController()
      const abortErr = new DOMException('Aborted', 'AbortError')
      abortController.abort(abortErr)
      failPassthroughError = abortErr
      await expect(attachments.readImageRequest(ref, routeA, abortController.signal)).rejects.toBe(abortErr)
      expect(warn).not.toHaveBeenCalled()

      // Non-abort error on cached passthrough logs warning, evicts LRU entry, and degrades to tightened result.
      failPassthroughError = new Error('transient disk hiccup')
      calls.length = 0
      const degraded = await attachments.readImageRequest(ref, routeA) as { variantId: string }
      expect(degraded.variantId).toBe('var:low-gain')
      expect(warn).toHaveBeenCalledTimes(2) // once on cached hit retry, once on post-tighter fallback
      failPassthroughError = undefined

      // AbortError on first-time fallback also rethrows cleanly.
      const freshRef: ImageAttachmentRefLike = { ...ref, attachmentId: 'sha256:abort-first' }
      const abortController2 = new AbortController()
      const abortErr2 = new DOMException('Cancelled', 'AbortError')
      abortController2.abort(abortErr2)
      failPassthroughError = abortErr2
      await expect(attachments.readImageRequest(freshRef, routeA, abortController2.signal)).rejects.toBe(abortErr2)
      failPassthroughError = undefined

      // Re-populate LRU for `ref`, then dispose and remount -> LRU must be empty (takes 2 calls again).
      calls.length = 0
      await attachments.readImageRequest(ref, routeA)
      expect(calls).toHaveLength(2)
      calls.length = 0
      await attachments.readImageRequest(ref, routeA)
      expect(calls).toHaveLength(1)

      await fork.dispose()
      fork = mount()
      await fork
      await vi.waitFor(() => {
        expect(Object.prototype.hasOwnProperty.call(attachments, 'readImageRequest')).toBe(true)
      }, { timeout: 5_000 })

      calls.length = 0
      await attachments.readImageRequest(ref, routeA)
      expect(calls).toHaveLength(2)

      // Bounded LRU eviction at 500 entries:
      // `ref` is entry #0; add 499 more entries (#1..#499), touch `ref` to refresh it,
      // then add entry #500 -> entry #1 is evicted while `ref` remains cached.
      const makeRef = (i: number): ImageAttachmentRefLike => ({ ...ref, attachmentId: `sha256:evict-${i}` })
      for (let i = 1; i < REQUEST_IMAGE_COMPRESSION_FALLBACK_CACHE_MAX; i += 1) {
        await attachments.readImageRequest(makeRef(i), routeA)
      }
      // Refresh `ref` as most-recently-used.
      calls.length = 0
      await attachments.readImageRequest(ref, routeA)
      expect(calls).toHaveLength(1)

      // Insert 501st distinct entry -> evicts `evict-1`.
      await attachments.readImageRequest(makeRef(REQUEST_IMAGE_COMPRESSION_FALLBACK_CACHE_MAX), routeA)

      calls.length = 0
      await attachments.readImageRequest(ref, routeA)
      expect(calls).toHaveLength(1) // still cached

      calls.length = 0
      await attachments.readImageRequest(makeRef(1), routeA)
      expect(calls).toHaveLength(2) // evicted, re-evaluated
    } finally {
      await fork.dispose()
    }
  })

  it('skips unresized ratio tightening for animated GIFs and parameterized MIME types, avoids fake low-BPP skips without ref dimensions, and never relaxes routeTarget.imageTargetBytes on fallback', async () => {
    const balanced = resolveImageCompressionPolicy({ enabled: true, preset: 'balanced' })
    const routeTarget: ImageRequestTargetLike = {
      width: 2048,
      height: 2048,
      maxImageBytes: 1024 * 1024,
      imageTargetBytes: 1024 * 1024,
    }

    // Animated GIF and parameterized JPEG within targetBytes skip unresized ratio tightening.
    const gifRef: ImageAttachmentRefLike = {
      width: 800,
      height: 600,
      bytes: 180_000,
      mediaType: 'IMAGE/GIF; charset=binary',
    }
    expect(tightenImageRequestTarget(gifRef, routeTarget, balanced).imageTargetBytes).toBe(250 * 1024)

    const paramJpegRef: ImageAttachmentRefLike = {
      width: 800,
      height: 600,
      bytes: 180_000,
      mediaType: 'image/jpeg; quality=85',
    }
    expect(tightenImageRequestTarget(paramJpegRef, routeTarget, balanced).imageTargetBytes).toBe(250 * 1024)

    // Missing source dimensions must not compute low-BPP from routeTarget (2048x2048) to wrongly skip tightening.
    const unknownDimsPng: ImageAttachmentRefLike = {
      bytes: 180_000,
      mediaType: 'image/png',
    }
    expect(tightenImageRequestTarget(unknownDimsPng, routeTarget, balanced).imageTargetBytes).toBe(Math.floor(180_000 * 0.60))

    // Fallback must NOT relax routeTarget.imageTargetBytes when original exceeds it (even if <= maxImageBytes).
    const ctx = new Context()
    new (class extends Service {
      constructor(c: Context) { super(c, 'llm' as never, true) }
    })(ctx)
    const calls: ImageRequestTargetLike[] = []
    const attachments = new (class extends Service {
      constructor(c: Context) { super(c, 'attachments' as never, true) }
      async readImageRequest(_ref: ImageAttachmentRefLike, target: ImageRequestTargetLike) {
        calls.push(target)
        return { variantId: 'var:tight', width: target.width, height: target.height, bytes: 395 * 1024, mediaType: 'image/jpeg' }
      }
    })(ctx)
    const fork = ctx.plugin({
      name: 'test-image-target-budget-guard',
      apply(subCtx) {
        mountRequestImageCompression({
          ctx: subCtx,
          isEnabled: () => true,
          getPolicy: () => balanced,
        })
      },
    })
    await fork
    await vi.waitFor(() => {
      expect(Object.prototype.hasOwnProperty.call(attachments, 'readImageRequest')).toBe(true)
    }, { timeout: 5_000 })
    try {
      const overTargetRef: ImageAttachmentRefLike = {
        attachmentId: 'sha256:over-image-target-bytes',
        width: 1200,
        height: 800,
        bytes: 400 * 1024,
        mediaType: 'image/png',
      }
      const routeWithTightTarget: ImageRequestTargetLike = {
        width: 2048,
        height: 2048,
        maxImageBytes: 1024 * 1024,
        imageTargetBytes: 300 * 1024,
      }
      const res = await attachments.readImageRequest(overTargetRef, routeWithTightTarget) as { variantId: string }
      expect(res.variantId).toBe('var:tight')
      expect(calls).toHaveLength(1)
    } finally {
      await fork.dispose()
    }
  })

  it('caches parsed ImageCompressionLog entries in memory, incrementally indexes appends, and reloads on external writes or dir flips', async () => {
    const dirA = await mkdtemp(join(tmpdir(), 'dsh-img-cache-a-'))
    const dirB = await mkdtemp(join(tmpdir(), 'dsh-img-cache-b-'))
    let activeDir = dirA
    const log = new ImageCompressionLog(() => activeDir)
    const { appendFile: fsAppendFile, unlink } = await import('node:fs/promises')
    let ledgerReads = 0
    appendGate.onReadFile = (path) => {
      if (path.endsWith(IMAGE_COMPRESSIONS_FILE)) ledgerReads += 1
    }

    try {
      // Missing file: zero readFile calls on repeated checks.
      expect(await log.readAll()).toEqual([])
      expect(await log.readForSessions(['sess-1'])).toEqual([])
      expect(ledgerReads).toBe(0)

      // First append transitions cached state from 'missing' -> 'loaded' incrementally.
      const rec1 = { ...makeCompressionRecord('img-1', 1_000), sessionId: 'sess-1' }
      const rec2 = { ...makeCompressionRecord('img-2', 2_000), sessionId: 'sess-2' }
      await log.append(rec1)
      await log.append(rec2)
      expect((await log.readAll()).map(r => r.attachmentId)).toEqual(['img-1', 'img-2'])
      expect((await log.readForSessions(['sess-1'])).map(r => r.attachmentId)).toEqual(['img-1'])
      expect((await log.readForSessions(['sess-2'])).map(r => r.attachmentId)).toEqual(['img-2'])
      expect(ledgerReads).toBe(0)

      // Fresh instance cold-reads disk once, then serves repeated reads from memory.
      const fresh = new ImageCompressionLog(() => activeDir)
      expect((await fresh.readAll()).map(r => r.attachmentId)).toEqual(['img-1', 'img-2'])
      expect(ledgerReads).toBe(1)
      expect((await fresh.readAll()).map(r => r.attachmentId)).toEqual(['img-1', 'img-2'])
      expect((await fresh.readForSessions(['sess-1'])).map(r => r.attachmentId)).toEqual(['img-1'])
      expect(ledgerReads).toBe(1)

      // Mutating a returned copy must never corrupt the internal cache.
      const returned = (await fresh.readAll()) as ImageCompressionLogRecord[]
      returned.pop()
      expect((await fresh.readAll()).map(r => r.attachmentId)).toEqual(['img-1', 'img-2'])
      expect(ledgerReads).toBe(1)

      // Appending through `fresh` updates its cache in place with zero extra readFile.
      const rec3 = { ...makeCompressionRecord('img-3', 3_000), sessionId: 'sess-1' }
      await fresh.append(rec3)
      expect((await fresh.readForSessions(['sess-1'])).map(r => r.attachmentId)).toEqual(['img-1', 'img-3'])
      expect(ledgerReads).toBe(1)

      // External write changes file stat signature -> reloads from disk automatically.
      const externalRec = { ...makeCompressionRecord('img-ext', 4_000), sessionId: 'sess-3' }
      await fsAppendFile(join(dirA, IMAGE_COMPRESSIONS_FILE), `${JSON.stringify(externalRec)}\n`, 'utf8')
      expect((await fresh.readAll()).map(r => r.attachmentId)).toEqual(['img-1', 'img-2', 'img-3', 'img-ext'])
      expect(ledgerReads).toBe(2)

      // Explicit clear() forces a fresh read from disk.
      fresh.clear()
      expect((await fresh.readAll()).map(r => r.attachmentId)).toEqual(['img-1', 'img-2', 'img-3', 'img-ext'])
      expect(ledgerReads).toBe(3)

      // Directory switch resets cache to the new directory.
      const recB = { ...makeCompressionRecord('img-b', 5_000), sessionId: 'sess-b' }
      await fsAppendFile(join(dirB, IMAGE_COMPRESSIONS_FILE), `${JSON.stringify(recB)}\n`, 'utf8')
      activeDir = dirB
      expect((await fresh.readAll()).map(r => r.attachmentId)).toEqual(['img-b'])
      expect(ledgerReads).toBe(4)

      // External file deletion falls back cleanly to empty.
      await unlink(join(dirB, IMAGE_COMPRESSIONS_FILE))
      expect(await fresh.readAll()).toEqual([])
    } finally {
      appendGate.onReadFile = undefined
      await rm(dirA, { recursive: true, force: true })
      await rm(dirB, { recursive: true, force: true })
    }
  })
})
