// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { render } from '@testing-library/react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-client-connection/client'
import {
  clearSessionImageCompressionsCache,
  ImageCompressionPill,
  publishSessionImageCompressions,
  type SessionEventSourceLike,
} from '../src/client/ImageCompressedViews.tsx'
import { imageCompressionPreviewUrl } from '../src/client/ImageCompressionCompareDialog.tsx'
import { IMAGE_PREVIEW_PATH } from '../src/wire.ts'
import { zh } from '../src/client/locales.ts'

const t = ((key: string, vars?: Record<string, string>) => {
  const template = (zh as Record<string, string>)[key] ?? key
  if (vars === undefined) return template
  return template.replace(/\{(\w+)\}/g, (_m, k: string) => vars[k] ?? `{${k}}`)
}) as unknown as TranslateNS<'token-usage'>

const SESSION_ID = 'sess-compare'
const ATTACHMENT_ID = `sha256:${'b'.repeat(64)}`
const VARIANT_ID = `sha256:${'a'.repeat(64)}`
const TITLE = '工具截图 · index_preview.png'

const EMPTY_SNAPSHOT = { entries: [] as const }
const EMPTY_SOURCE: SessionEventSourceLike = {
  // One stable snapshot object: useSyncExternalStore compares snapshots by identity.
  getSnapshot: () => EMPTY_SNAPSHOT,
  subscribe: () => () => {},
}

function renderPill() {
  const props = {
    sessionId: SESSION_ID as SessionId,
    t,
    getSessionEvents: () => EMPTY_SOURCE,
  } as unknown as Parameters<typeof ImageCompressionPill>[0]
  return render(<ImageCompressionPill {...props} />)
}

function openCompareDialog(): HTMLElement {
  const pill = screen.getByRole('button', { name: /已压图 117 KB → 68 KB/ })
  fireEvent.click(pill)
  const detail = screen.getByRole('dialog', { name: '请求图片压缩明细' })
  expect(detail.textContent).toContain('工具截图 · index_preview.png')
  const entry = screen.getByRole('button', { name: `对比预览：${TITLE}` })
  fireEvent.click(entry)
  return screen.getByRole('dialog', { name: '压缩前后对比' })
}

describe('ImageCompressionCompareDialog', () => {
  beforeEach(() => {
    if (typeof HTMLDialogElement !== 'undefined') {
      HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', '') }
      HTMLDialogElement.prototype.close = function () {
        this.removeAttribute('open')
        this.dispatchEvent(new Event('close'))
      }
    }
    act(() => {
      publishSessionImageCompressions(SESSION_ID, [{
        ts: 1000,
        attachmentId: ATTACHMENT_ID,
        variantId: VARIANT_ID,
        source: 'tool',
        preset: 'balanced',
        originalWidth: 1280,
        originalHeight: 720,
        originalBytes: 120_000,
        compressedWidth: 1024,
        compressedHeight: 576,
        compressedBytes: 68 * 1024,
        mediaType: 'image/jpeg',
        name: 'index_preview.png',
        sendCount: 3,
        cumulativeSavedBytes: 3 * (120_000 - 68 * 1024),
      }])
    })
  })
  afterEach(() => {
    clearSessionImageCompressionsCache()
    cleanup()
  })

  it('opens from a detail row entry and shows both preview sources side by side', () => {
    const { container } = renderPill()
    const dialog = openCompareDialog()
    expect(container.querySelector('[data-token-usage-image-compression-pill="true"]')).not.toBeNull()
    // The detail popover closes when the comparison dialog opens.
    expect(screen.queryByRole('dialog', { name: '请求图片压缩明细' })).toBeNull()
    expect(dialog.getAttribute('open')).not.toBeNull()
    expect(dialog.querySelector('[data-compare-mode="side"]')).not.toBeNull()
    expect(dialog.textContent).toContain(TITLE)
    expect(dialog.textContent).toContain('均衡')
    expect(dialog.textContent).not.toContain('×3')
    expect(dialog.textContent).toContain('1280×720')
    expect(dialog.textContent).toContain('1024×576')
    expect(dialog.textContent).toContain('117 KB')
    expect(dialog.textContent).toContain('68 KB')

    const original = screen.getByAltText(`压缩前的原图：${TITLE}`) as HTMLImageElement
    const compressed = screen.getByAltText(`压缩后的图片：${TITLE}`) as HTMLImageElement
    expect(original.getAttribute('src')).toBe(imageCompressionPreviewUrl(SESSION_ID, VARIANT_ID, 'original'))
    expect(compressed.getAttribute('src')).toBe(imageCompressionPreviewUrl(SESSION_ID, VARIANT_ID, 'compressed'))
    expect(original.getAttribute('src')).toBe(
      `${IMAGE_PREVIEW_PATH}?sessionId=${SESSION_ID}&variantId=${encodeURIComponent(VARIANT_ID)}&kind=original`,
    )
    expect(original.getAttribute('src')).toContain('kind=original')
    expect(compressed.getAttribute('src')).toContain('kind=compressed')
  })

  it('switches to the slider mode and moves the reveal divider', () => {
    renderPill()
    const dialog = openCompareDialog()
    const sliderButton = screen.getByRole('button', { name: '滑动' })
    expect(sliderButton.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(sliderButton)
    expect(screen.getByRole('button', { name: '滑动' }).getAttribute('aria-pressed')).toBe('true')
    expect(dialog.querySelector('[data-compare-mode="slider"]')).not.toBeNull()

    const slider = screen.getByRole('slider', { name: '拖动分割线对比压缩前后的同一区域' }) as HTMLInputElement
    expect(slider.value).toBe('50')
    const original = screen.getByAltText(`压缩前的原图：${TITLE}`) as HTMLImageElement
    const compressed = screen.getByAltText(`压缩后的图片：${TITLE}`) as HTMLImageElement
    expect(original.style.clipPath).toBe('inset(0 50% 0 0)')
    expect(compressed.style.clipPath).toBe('inset(0 0 0 50%)')
    expect(original.parentElement?.style.getPropertyValue('--img-ratio')).toBe(String(1280 / 720))

    fireEvent.change(slider, { target: { value: '30' } })
    expect((screen.getByRole('slider') as HTMLInputElement).value).toBe('30')
    expect((screen.getByAltText(`压缩前的原图：${TITLE}`) as HTMLImageElement).style.clipPath).toBe('inset(0 70% 0 0)')
    expect((screen.getByAltText(`压缩后的图片：${TITLE}`) as HTMLImageElement).style.clipPath).toBe('inset(0 0 0 30%)')

    fireEvent.click(screen.getByRole('button', { name: '并排' }))
    expect(dialog.querySelector('[data-compare-mode="side"]')).not.toBeNull()
    expect(screen.queryByRole('slider')).toBeNull()
  })

  it('reports an unavailable side on image error and closes back to the pill', () => {
    renderPill()
    const dialog = openCompareDialog()
    const original = screen.getByAltText(`压缩前的原图：${TITLE}`)
    fireEvent.error(original)
    expect(screen.queryByAltText(`压缩前的原图：${TITLE}`)).toBeNull()
    expect(dialog.textContent).toContain('预览不可用，原图或压缩缓存可能已被清理。')
    // The other side stays visible and independent.
    expect(screen.getByAltText(`压缩后的图片：${TITLE}`)).not.toBeNull()

    const closeButton = screen.getAllByRole('button', { name: '关闭' }).find(btn => btn.closest('[data-token-usage-image-compare-dialog]') !== null)
    expect(closeButton).toBeDefined()
    fireEvent.click(closeButton!)
    expect(screen.queryByRole('dialog', { name: '压缩前后对比' })).toBeNull()
    expect(screen.queryByRole('dialog', { name: '请求图片压缩明细' })).toBeNull()
    expect(screen.getByRole('button', { name: /已压图 117 KB → 68 KB/ })).not.toBeNull()
  })

  it('enlarges the dialog to the whole viewport and keeps both compare modes working', () => {
    renderPill()
    const dialog = openCompareDialog()
    const enlarge = screen.getByRole('button', { name: '全屏' })
    expect(enlarge.getAttribute('aria-pressed')).toBe('false')
    expect(dialog.getAttribute('data-maximized')).toBe('false')

    fireEvent.click(enlarge)
    expect(dialog.getAttribute('data-maximized')).toBe('true')
    const exitButton = screen.getByRole('button', { name: '退出全屏' })
    expect(exitButton.getAttribute('aria-pressed')).toBe('true')

    // Fullscreen side-by-side exposes a 1:1 actual-size toggle for long screenshots.
    const zoomBtn = screen.getByRole('button', { name: '1:1 原尺寸' })
    expect(zoomBtn.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(zoomBtn)
    expect(screen.getByRole('button', { name: '适配窗口' }).getAttribute('aria-pressed')).toBe('true')
    expect((screen.getByAltText(`压缩前的原图：${TITLE}`) as HTMLImageElement).style.width).toBe('1280px')
    expect((screen.getByAltText(`压缩后的图片：${TITLE}`) as HTMLImageElement).style.width).toBe('1280px')

    // Slider mode still drives the divider while the enlarged layout is active (and resets 1:1 mode).
    fireEvent.click(screen.getByRole('button', { name: '滑动' }))
    expect(screen.queryByRole('button', { name: '适配窗口' })).toBeNull()
    expect(dialog.querySelector('[data-compare-mode="slider"]')).not.toBeNull()
    expect(dialog.getAttribute('data-maximized')).toBe('true')
    fireEvent.change(screen.getByRole('slider', { name: '拖动分割线对比压缩前后的同一区域' }), { target: { value: '25' } })
    expect((screen.getByAltText(`压缩前的原图：${TITLE}`) as HTMLImageElement).style.clipPath).toBe('inset(0 75% 0 0)')

    // Side-by-side keeps both panes inside the enlarged layout.
    fireEvent.click(screen.getByRole('button', { name: '并排' }))
    expect(dialog.querySelector('[data-compare-mode="side"]')).not.toBeNull()
    expect(dialog.getAttribute('data-maximized')).toBe('true')
    expect(screen.getByAltText(`压缩前的原图：${TITLE}`)).not.toBeNull()
    expect(screen.getByAltText(`压缩后的图片：${TITLE}`)).not.toBeNull()

    fireEvent.click(exitButton)
    expect(dialog.getAttribute('data-maximized')).toBe('false')
    expect(screen.getByRole('button', { name: '全屏' }).getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByRole('dialog', { name: '压缩前后对比' })).toBe(dialog)
  })

  it('never calls the browser Fullscreen API and steps out of the enlarged view on the first Escape', () => {
    const requestFullscreen = vi.fn(() => Promise.resolve())
    const original = Object.getOwnPropertyDescriptor(Element.prototype, 'requestFullscreen')
    Object.defineProperty(Element.prototype, 'requestFullscreen', {
      configurable: true,
      writable: true,
      value: requestFullscreen,
    })
    try {
      renderPill()
      const dialog = openCompareDialog()
      fireEvent.click(screen.getByRole('button', { name: '全屏' }))
      expect(dialog.getAttribute('data-maximized')).toBe('true')
      // Pure in-page layout: no Fullscreen API request is ever issued.
      expect(requestFullscreen).not.toHaveBeenCalled()
      expect(document.fullscreenElement ?? null).toBeNull()

      // First Escape (the native dialog cancel event) only leaves the enlarged view.
      fireEvent(dialog, new Event('cancel', { bubbles: false, cancelable: true }))
      expect(screen.getByRole('dialog', { name: '压缩前后对比' })).toBe(dialog)
      expect(dialog.getAttribute('data-maximized')).toBe('false')
      expect(screen.getByRole('button', { name: '全屏' })).not.toBeNull()

      // Second Escape closes the dialog back to the pill.
      fireEvent(dialog, new Event('cancel', { bubbles: false, cancelable: true }))
      expect(screen.queryByRole('dialog', { name: '压缩前后对比' })).toBeNull()
      expect(screen.getByRole('button', { name: /已压图 117 KB → 68 KB/ })).not.toBeNull()
    } finally {
      if (original === undefined) Reflect.deleteProperty(Element.prototype, 'requestFullscreen')
      else Object.defineProperty(Element.prototype, 'requestFullscreen', original)
    }
  })
})
