import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import {
  attachImageCompressionsToRequestPoints,
  buildGlobalImageCompressionOverview,
  ImageCompressionLog,
  type ImageCompressionLogRecord,
} from '../src/context-health/image-compression-log.ts'
import {
  DEFAULT_IMAGE_COMPRESSION_PRESET,
  IMAGE_COMPRESSED_EVENT_TYPE,
  IMAGE_COMPRESSION_PRESET_SPECS,
  mountRequestImageCompression,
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
    await new Promise(resolve => { setTimeout(resolve, 10) })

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
    await new Promise(resolve => { setTimeout(resolve, 10) })
    expect(legacyInfo).toHaveBeenCalledTimes(1)
    await legacyFork.dispose()
  })

  it('emits deduplicated ignorable session events with user/tool attribution during llm/stream', async () => {
    const ctx = new Context()
    const appended: Array<{ type: string; data: unknown; options?: { ignorable?: boolean } }> = []
    const fakeSession = {
      events: [] as Array<{ type: string; data: unknown }>,
      append(type: string, data: unknown, options?: { ignorable?: boolean }) {
        appended.push({ type, data, options })
        this.events.push({ type, data })
      },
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
    await new Promise(resolve => { setTimeout(resolve, 10) })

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
      // Turn 1: emits one ignorable event per compressed image with accurate source attribution.
      await runOneStream(1, 0)
      expect(appended).toHaveLength(2)
      expect(appended[0]).toEqual({
        type: IMAGE_COMPRESSED_EVENT_TYPE,
        options: { ignorable: true },
        data: expect.objectContaining({
          attachmentId: 'sha256:user-img',
          source: 'user',
          preset: 'balanced',
          originalWidth: 1718,
          originalHeight: 1194,
          originalBytes: 1_585_000,
          compressedWidth: 1280,
          compressedHeight: 890,
          compressedBytes: 72_000,
          name: 'screen.png',
        }),
      })
      expect(appended[1]).toEqual({
        type: IMAGE_COMPRESSED_EVENT_TYPE,
        options: { ignorable: true },
        data: expect.objectContaining({
          attachmentId: 'sha256:tool-img',
          source: 'tool',
          preset: 'balanced',
          compressedWidth: 1280,
          compressedHeight: 720,
        }),
      })

      // Turn 2 (same preset/variant): session UI event is deduplicated, while JSONL ledger records `reused`.
      await runOneStream(2, 1)
      expect(appended).toHaveLength(2)

      // Turn 3 (preset switched to compact -> new variantId): appends updated compression notices.
      liveConfig = { enabled: true, preset: 'compact' }
      await runOneStream(3, 0)
      expect(appended).toHaveLength(4)
      expect((appended[2]!.data as { preset: string; compressedWidth: number }).preset).toBe('compact')
      expect((appended[2]!.data as { preset: string; compressedWidth: number }).compressedWidth).toBe(1024)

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
        savedBytes: 1_585_000 - 72_000,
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
})
