// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-client-connection/client'
import {
  clearSessionImageCompressionsCache,
  IMAGE_COMPRESSED_EVENT_TYPE,
  ImageCompressedNodeView,
  ImageCompressionPill,
  publishSessionImageCompressions,
  type ImageCompressedRecord,
  type SessionEventSourceLike,
} from '../src/client/ImageCompressedViews.tsx'
import { zh } from '../src/client/locales.ts'

const t = ((key: string, vars?: Record<string, string>) => {
  const template = (zh as Record<string, string>)[key] ?? key
  if (vars === undefined) return template
  return template.replace(/\{(\w+)\}/g, (_m, k: string) => vars[k] ?? `{${k}}`)
}) as unknown as TranslateNS<'token-usage'>

function createEventSource(initial: readonly { type: string; event: { type: string; seq: number; time: number; data: unknown } }[]): SessionEventSourceLike & {
  push(entry: { type: string; event: { type: string; seq: number; time: number; data: unknown } }): void
} {
  let entries = [...initial]
  let snapshot = { entries }
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    push(entry) {
      entries = [...entries, entry]
      snapshot = { entries }
      for (const listener of listeners) listener()
    },
  }
}

const USER_RECORD: ImageCompressedRecord = {
  seq: 5,
  time: 1000,
  attachmentId: 'sha256:user-1',
  variantId: 'sha256:v1',
  source: 'user',
  preset: 'balanced',
  originalWidth: 1718,
  originalHeight: 1194,
  originalBytes: 1_585_000,
  compressedWidth: 1280,
  compressedHeight: 890,
  compressedBytes: 72_996,
  mediaType: 'image/jpeg',
  name: 'review.png',
}

const TOOL_RECORD: ImageCompressedRecord = {
  seq: 9,
  time: 2000,
  attachmentId: 'sha256:tool-1',
  variantId: 'sha256:v2',
  source: 'tool',
  preset: 'compact',
  originalWidth: 2560,
  originalHeight: 1440,
  originalBytes: 2_860_000,
  compressedWidth: 1024,
  compressedHeight: 576,
  compressedBytes: 96_000,
  mediaType: 'image/jpeg',
}

describe('ImageCompressedViews', () => {
  afterEach(() => {
    clearSessionImageCompressionsCache()
    cleanup()
  })

  it('renders native 24px process row for both user uploads and tool screenshots', () => {
    const { container, rerender } = render(
      <ImageCompressedNodeView node={{ data: USER_RECORD }} t={t} />,
    )
    const row = container.querySelector('[data-token-usage-image-compressed="sha256:user-1"]') as HTMLElement
    expect(row).not.toBeNull()
    expect(row.getAttribute('data-source')).toBe('user')
    expect(row.textContent).toContain('图片压缩')
    expect(row.textContent).toContain('均衡')
    expect(row.textContent).toContain('1.51 MB')
    expect(row.textContent).toContain('71 KB')
    expect(row.textContent).toContain('1280×890')
    expect(row.textContent).not.toContain('%')

    rerender(<ImageCompressedNodeView node={{ data: TOOL_RECORD }} t={t} />)
    const toolRow = container.querySelector('[data-token-usage-image-compressed="sha256:tool-1"]') as HTMLElement
    expect(toolRow.getAttribute('data-source')).toBe('tool')
    expect(toolRow.textContent).toContain('省流')
    expect(toolRow.textContent).toContain('1024×576')
  })

  it('hides ImageCompressionPill when no images were compressed and shows live summary + popover details when active', () => {
    const source = createEventSource([])
    const baseProps = {
      sessionId: 'sess-1' as SessionId,
      t,
      getSessionEvents: () => source,
    } as unknown as Parameters<typeof ImageCompressionPill>[0]

    const { container } = render(<ImageCompressionPill {...baseProps} />)
    expect(container.querySelector('[data-token-usage-image-compression-pill="true"]')).toBeNull()

    // Single compressed image -> compact pill label with full orig -> comp in aria-label & title.
    act(() => {
      source.push({
        type: 'event',
        event: { type: IMAGE_COMPRESSED_EVENT_TYPE, seq: 5, time: 1000, data: USER_RECORD },
      })
    })
    const pill = screen.getByRole('button', { name: /已压图 1\.51 MB → 71 KB/ })
    expect(pill).not.toBeNull()
    expect(pill.getAttribute('title')).toContain('已压图 1.51 MB → 71 KB')
    expect(pill.textContent).toBe('-95%')

    // Clicking opens upward detail popover with per-image breakdown.
    fireEvent.click(pill)
    const dialog = screen.getByRole('dialog', { name: '请求图片压缩明细' })
    expect(dialog.textContent).toContain('用户上传 · review.png')
    // Detail rows show file sizes only; resolution is intentionally omitted.
    expect(dialog.textContent).toContain('1.51 MB → 71 KB')
    expect(dialog.textContent).not.toContain('1718×1194')
    expect(dialog.textContent).not.toContain('1280×890')
    // Content-sized popover capped at 280px instead of a fixed 316px width.
    expect(dialog.style.width).toBe('')
    expect(dialog.style.maxWidth).toBe('min(280px, calc(100vw - 32px))')

    // Adding a second image updates pill to multi-image aggregate.
    act(() => {
      source.push({
        type: 'event',
        event: { type: IMAGE_COMPRESSED_EVENT_TYPE, seq: 9, time: 2000, data: TOOL_RECORD },
      })
    })
    const multiPill = screen.getByRole('button', { name: /已压 2 张 · 4\.24 MB → 165 KB/ })
    expect(multiPill).not.toBeNull()
    expect(multiPill.textContent).toBe('2 · -96%')
    expect(dialog.textContent).toContain('工具截图')
  })

  it('renders ImageCompressionPill and detail popover from plugin ledger cache even when getSessionEvents is empty', () => {
    const emptySource = createEventSource([])
    const baseProps = {
      sessionId: 'sess-ledger-only' as SessionId,
      t,
      getSessionEvents: () => emptySource,
    } as unknown as Parameters<typeof ImageCompressionPill>[0]

    const { container } = render(<ImageCompressionPill {...baseProps} />)
    expect(container.querySelector('[data-token-usage-image-compression-pill="true"]')).toBeNull()

    act(() => {
      publishSessionImageCompressions('sess-ledger-only', [
        {
          ts: 1000,
          attachmentId: 'sha256:user-1',
          variantId: 'sha256:v1',
          source: 'user',
          preset: 'balanced',
          originalWidth: 1718,
          originalHeight: 1194,
          originalBytes: 1_585_000,
          compressedWidth: 1280,
          compressedHeight: 890,
          compressedBytes: 72_996,
          mediaType: 'image/jpeg',
          name: 'review.png',
          sendCount: 5,
          cumulativeSavedBytes: 5 * (1_585_000 - 72_996),
        },
      ])
    })

    const pill = screen.getByRole('button', { name: /已压图 1\.51 MB → 71 KB/ })
    expect(pill).not.toBeNull()

    fireEvent.click(pill)
    const dialog = screen.getByRole('dialog', { name: '请求图片压缩明细' })
    expect(dialog.textContent).toContain('用户上传 · review.png')
    expect(dialog.textContent).toContain('×5')
    expect(dialog.textContent).toContain('累计省流')
    expect(dialog.textContent).toContain('7.21 MB')
    expect(dialog.textContent).toContain('1.51 MB → 71 KB')
    expect(dialog.textContent).not.toContain('1718×1194')

    // Adding a second record and clearing back to empty updates reactively.
    act(() => {
      publishSessionImageCompressions('sess-ledger-only', [
        {
          ts: 1000,
          attachmentId: 'sha256:user-1',
          variantId: 'sha256:v1',
          source: 'user',
          preset: 'balanced',
          originalWidth: 1718,
          originalHeight: 1194,
          originalBytes: 1_585_000,
          compressedWidth: 1280,
          compressedHeight: 890,
          compressedBytes: 72_996,
          mediaType: 'image/jpeg',
          name: 'review.png',
          sendCount: 5,
          cumulativeSavedBytes: 5 * (1_585_000 - 72_996),
        },
        {
          ts: 2000,
          attachmentId: 'sha256:tool-1',
          variantId: 'sha256:v2',
          source: 'tool',
          preset: 'compact',
          originalWidth: 2560,
          originalHeight: 1440,
          originalBytes: 2_860_000,
          compressedWidth: 1024,
          compressedHeight: 576,
          compressedBytes: 96_000,
          mediaType: 'image/jpeg',
          sendCount: 3,
          cumulativeSavedBytes: 3 * (2_860_000 - 96_000),
        },
      ])
    })
    expect(screen.getByRole('button', { name: /已压 2 张 · 4\.24 MB → 165 KB/ })).not.toBeNull()
    expect(dialog.textContent).toContain('工具截图')
    expect(dialog.textContent).toContain('×3')
    expect(dialog.textContent).toContain('15.12 MB')

    act(() => {
      publishSessionImageCompressions('sess-ledger-only', [])
    })
    expect(container.querySelector('[data-token-usage-image-compression-pill="true"]')).toBeNull()
  })

  it('merges legacy session events and plugin ledger records deduplicated by attachmentId', () => {
    const source = createEventSource([
      {
        type: 'event',
        event: { type: IMAGE_COMPRESSED_EVENT_TYPE, seq: 5, time: 1000, data: USER_RECORD },
      },
    ])
    const baseProps = {
      sessionId: 'sess-merge' as SessionId,
      t,
      getSessionEvents: () => source,
    } as unknown as Parameters<typeof ImageCompressionPill>[0]

    render(<ImageCompressionPill {...baseProps} />)
    expect(screen.getByRole('button', { name: /已压图 1\.51 MB → 71 KB/ })).not.toBeNull()

    // Newer ledger entry for the same attachmentId replaces the older event; distinct tool image merges in.
    act(() => {
      publishSessionImageCompressions('sess-merge', [
        {
          ts: 3000,
          attachmentId: 'sha256:user-1',
          variantId: 'sha256:v1-compact',
          source: 'user',
          preset: 'compact',
          originalWidth: 1718,
          originalHeight: 1194,
          originalBytes: 1_585_000,
          compressedWidth: 1024,
          compressedHeight: 712,
          compressedBytes: 51_200,
          mediaType: 'image/jpeg',
          name: 'review.png',
        },
        {
          ts: 2000,
          attachmentId: 'sha256:tool-1',
          variantId: 'sha256:v2',
          source: 'tool',
          preset: 'compact',
          originalWidth: 2560,
          originalHeight: 1440,
          originalBytes: 2_860_000,
          compressedWidth: 1024,
          compressedHeight: 576,
          compressedBytes: 96_000,
          mediaType: 'image/jpeg',
        },
      ])
    })

    const pill = screen.getByRole('button', { name: /已压 2 张 · 4\.24 MB → 144 KB/ })
    fireEvent.click(pill)
    const dialog = screen.getByRole('dialog', { name: '请求图片压缩明细' })
    expect(dialog.textContent).toContain('1.51 MB → 50 KB')
    expect(dialog.textContent).not.toContain('1.51 MB → 71 KB')
    expect(dialog.textContent).not.toContain('1024×712')
    expect(dialog.textContent).not.toContain('1280×890')
  })

  it('collapses to icon-only mode in narrow composer columns while preserving title and popover', () => {
    const callbacks: ResizeObserverCallback[] = []
    const originalResizeObserver = globalThis.ResizeObserver
    class MockResizeObserver {
      private readonly cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb
        callbacks.push(cb)
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver

    try {
      const source = createEventSource([
        {
          type: 'event',
          event: { type: IMAGE_COMPRESSED_EVENT_TYPE, seq: 5, time: 1000, data: USER_RECORD },
        },
      ])
      const baseProps = {
        sessionId: 'sess-narrow' as SessionId,
        t,
        getSessionEvents: () => source,
      } as unknown as Parameters<typeof ImageCompressionPill>[0]

      render(
        <div data-testid="composer-root">
          <div data-composer-dock="">
            <ImageCompressionPill {...baseProps} />
          </div>
        </div>,
      )

      const pill = screen.getByRole('button', { name: /已压图 1\.51 MB → 71 KB/ })
      expect(pill.getAttribute('data-compact')).toBe('false')
      expect(pill.textContent).toBe('-95%')

      // Narrow column -> icon-only, full info remains on title/aria-label and click popover.
      act(() => {
        for (const cb of callbacks) {
          cb([{ contentRect: { width: 340 } } as ResizeObserverEntry], {} as ResizeObserver)
        }
      })
      expect(pill.getAttribute('data-compact')).toBe('true')
      expect(pill.textContent).toBe('')
      expect(pill.getAttribute('title')).toContain('已压图 1.51 MB → 71 KB')

      fireEvent.click(pill)
      expect(screen.getByRole('dialog', { name: '请求图片压缩明细' })).not.toBeNull()

      // Expanding back -> label returns.
      act(() => {
        for (const cb of callbacks) {
          cb([{ contentRect: { width: 620 } } as ResizeObserverEntry], {} as ResizeObserver)
        }
      })
      expect(pill.getAttribute('data-compact')).toBe('false')
      expect(pill.textContent).toBe('-95%')
    } finally {
      globalThis.ResizeObserver = originalResizeObserver
    }
  })
})
