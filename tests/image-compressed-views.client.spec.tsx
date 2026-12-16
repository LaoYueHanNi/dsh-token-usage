// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-client-connection/client'
import {
  IMAGE_COMPRESSED_EVENT_TYPE,
  ImageCompressedNodeView,
  ImageCompressionPill,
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

    // Single compressed image -> pill shows orig -> comp.
    act(() => {
      source.push({
        type: 'event',
        event: { type: IMAGE_COMPRESSED_EVENT_TYPE, seq: 5, time: 1000, data: USER_RECORD },
      })
    })
    const pill = screen.getByRole('button', { name: /已压图 1\.51 MB → 71 KB/ })
    expect(pill).not.toBeNull()

    // Clicking opens upward detail popover with per-image breakdown.
    fireEvent.click(pill)
    const dialog = screen.getByRole('dialog', { name: '请求图片压缩明细' })
    expect(dialog.textContent).toContain('用户上传 · review.png')
    expect(dialog.textContent).toContain('1718×1194 (1.51 MB) → 1280×890 (71 KB)')

    // Adding a second image updates pill to multi-image aggregate.
    act(() => {
      source.push({
        type: 'event',
        event: { type: IMAGE_COMPRESSED_EVENT_TYPE, seq: 9, time: 2000, data: TOOL_RECORD },
      })
    })
    expect(screen.getByRole('button', { name: /已压 2 张 · 4\.24 MB → 165 KB/ })).not.toBeNull()
    expect(dialog.textContent).toContain('工具截图')
  })
})
