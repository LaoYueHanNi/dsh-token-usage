/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { DateRangePicker } from '../src/client/DateRangePicker.tsx'
import { ExportMenu } from '../src/client/ExportMenu.tsx'
import { MenuSelect } from '../src/client/MenuSelect.tsx'
import { PricingDialog } from '../src/client/PricingDialog.tsx'
import { PricingOverviewDialog } from '../src/client/PricingOverviewDialog.tsx'
import { zh } from '../src/client/locales.ts'
import {
  computeFloatingPosition,
  getFixedContainingBlockOffset,
  resolvePortalContainer,
} from '../src/client/overlay-position.ts'
import { useFloatingOverlay } from '../src/client/use-floating-overlay.ts'

// 避免在旧版 dsh-client-ui-primitives 兼容矩阵下加载真实包体触发缺失依赖报错
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Tooltip: ({ children }: { children: React.ReactElement }) => children,
}))

const t = ((key: string): string => (zh as Record<string, string>)[key] ?? key) as TranslateNS<'token-usage'>

afterEach(() => {
  cleanup()
  document.documentElement.style.colorScheme = ''
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('computeFloatingPosition', () => {
  const viewport = { width: 800, height: 600 }

  it('keeps preferredSide when room permits and flips when blocked at top or bottom edge', () => {
    const nearTop = computeFloatingPosition({
      anchor: { left: 300, top: 20, right: 400, bottom: 44, width: 100, height: 24 },
      panel: { width: 240, height: 120 },
      viewport,
      preferredSide: 'top',
    })
    expect(nearTop.side).toBe('bottom')
    expect(nearTop.top).toBe(52)

    const nearBottom = computeFloatingPosition({
      anchor: { left: 300, top: 550, right: 400, bottom: 574, width: 100, height: 24 },
      panel: { width: 240, height: 120 },
      viewport,
      preferredSide: 'bottom',
    })
    expect(nearBottom.side).toBe('top')
    expect(nearBottom.top).toBe(422)

    const plentyAbove = computeFloatingPosition({
      anchor: { left: 300, top: 260, right: 400, bottom: 284, width: 100, height: 24 },
      panel: { width: 240, height: 120 },
      viewport,
      preferredSide: 'top',
    })
    expect(plentyAbove.side).toBe('top')
    expect(plentyAbove.top).toBe(132)
  })

  it('clamps left/right horizontal overflow for both center and start alignment', () => {
    const leftEdge = computeFloatingPosition({
      anchor: { left: 4, top: 200, right: 44, bottom: 224, width: 40, height: 24 },
      panel: { width: 260, height: 100 },
      viewport,
      preferredSide: 'bottom',
      align: 'center',
    })
    expect(leftEdge.left).toBe(12)

    const rightEdge = computeFloatingPosition({
      anchor: { left: 760, top: 200, right: 796, bottom: 224, width: 36, height: 24 },
      panel: { width: 260, height: 100 },
      viewport,
      preferredSide: 'bottom',
      align: 'start',
    })
    expect(rightEdge.left).toBe(800 - 260 - 12)
  })

  it('picks the larger side and constrains maxHeight when neither side fits the full panel', () => {
    const squeezed = computeFloatingPosition({
      anchor: { left: 200, top: 180, right: 300, bottom: 204, width: 100, height: 24 },
      panel: { width: 320, height: 520 },
      viewport: { width: 800, height: 480 },
      preferredSide: 'top',
      constrainHeight: true,
    })
    // Space above = 180 - 12 - 8 = 160; space below = 480 - 204 - 12 - 8 = 256 -> flips below.
    expect(squeezed.side).toBe('bottom')
    expect(squeezed.maxHeight).toBe(256)
    expect(squeezed.top).toBe(212)

    const capped = computeFloatingPosition({
      anchor: { left: 200, top: 100, right: 300, bottom: 124, width: 100, height: 24 },
      panel: { width: 320, height: 600 },
      viewport: { width: 800, height: 900 },
      preferredSide: 'bottom',
      constrainHeight: true,
      maxHeightCap: 420,
    })
    expect(capped.side).toBe('bottom')
    expect(capped.maxHeight).toBe(420)
  })
})

describe('portal container and fixed containing-block compensation', () => {
  it('mounts inside enclosing native dialog when present, else document.body', () => {
    const plain = document.createElement('button')
    document.body.appendChild(plain)
    expect(resolvePortalContainer(plain)).toBe(document.body)

    const dialog = document.createElement('dialog')
    const innerBtn = document.createElement('button')
    dialog.appendChild(innerBtn)
    document.body.appendChild(dialog)
    expect(resolvePortalContainer(innerBtn)).toBe(dialog)

    dialog.remove()
    plain.remove()
  })

  it('measures containing-block offset when an ancestor has a CSS transform', () => {
    const dialog = document.createElement('dialog')
    dialog.style.transform = 'translate(40px, 25px)'
    vi.spyOn(dialog, 'getBoundingClientRect').mockReturnValue({
      left: 40, top: 25, right: 440, bottom: 325, width: 400, height: 300, x: 40, y: 25, toJSON: () => ({}),
    })
    document.body.appendChild(dialog)
    expect(getFixedContainingBlockOffset(dialog)).toEqual({ left: 40, top: 25 })
    dialog.remove()
  })
})

describe('useFloatingOverlay lifecycle', () => {
  function DemoOverlay({
    name,
    onOutsideScroll = 'reposition',
    restoreFocusOnDismiss = false,
  }: {
    name: string
    onOutsideScroll?: 'close' | 'reposition'
    restoreFocusOnDismiss?: boolean
  }) {
    const [open, setOpen] = useState(false)
    const anchorRef = useRef<HTMLButtonElement | null>(null)
    const panelRef = useRef<HTMLDivElement | null>(null)
    const overlay = useFloatingOverlay({
      open,
      anchor: anchorRef,
      panelRef,
      preferredSide: 'bottom',
      estimatedWidth: 200,
      estimatedHeight: 120,
      constrainHeight: true,
      onOutsideScroll,
      dismissOnOutsidePointer: true,
      restoreFocusOnDismiss,
      onDismiss: () => setOpen(false),
    })
    return (
      <>
        <button ref={anchorRef} type="button" onClick={() => setOpen(v => !v)}>
          open-{name}
        </button>
        {open && overlay.portalTarget !== null && createPortal(
          <div
            ref={panelRef}
            role="dialog"
            aria-label={`panel-${name}`}
            style={{ left: `${overlay.left}px`, top: `${overlay.top}px` }}
          >
            <div data-testid={`scroller-${name}`}>content</div>
            <button type="button" onClick={overlay.dismissWithFocus}>close-{name}</button>
          </div>,
          overlay.portalTarget,
        )}
      </>
    )
  }

  it('dismisses only the top-most overlay on Escape without leaking to host settings, and restores focus', () => {
    document.documentElement.style.colorScheme = 'dark'
    const hostEscape = vi.fn()
    document.addEventListener('keydown', hostEscape)
    try {
      render(
        <div>
          <DemoOverlay name="outer" restoreFocusOnDismiss />
          <DemoOverlay name="inner" restoreFocusOnDismiss />
        </div>,
      )
      const outerBtn = screen.getByRole('button', { name: 'open-outer' })
      const innerBtn = screen.getByRole('button', { name: 'open-inner' })

      fireEvent.click(outerBtn)
      fireEvent.click(innerBtn)
      const innerPanel = screen.getByRole('dialog', { name: 'panel-inner' })
      expect(screen.getByRole('dialog', { name: 'panel-outer' })).toBeTruthy()
      expect(innerPanel.style.colorScheme).toBe('dark')

      // First Escape closes only the top-most inner overlay and stops propagation.
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(screen.queryByRole('dialog', { name: 'panel-inner' })).toBeNull()
      expect(screen.getByRole('dialog', { name: 'panel-outer' })).toBeTruthy()
      expect(document.activeElement).toBe(innerBtn)
      expect(hostEscape).not.toHaveBeenCalled()

      // Second Escape closes the outer overlay and restores focus to outerBtn.
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(screen.queryByRole('dialog', { name: 'panel-outer' })).toBeNull()
      expect(document.activeElement).toBe(outerBtn)
      expect(hostEscape).not.toHaveBeenCalled()

      // Closing via close button also restores focus.
      fireEvent.click(outerBtn)
      const closeBtn = screen.getByRole('button', { name: 'close-outer' })
      closeBtn.focus()
      fireEvent.click(closeBtn)
      expect(document.activeElement).toBe(outerBtn)
    } finally {
      document.removeEventListener('keydown', hostEscape)
    }
  })

  it('ignores internal scroll inside the overlay while closing on external scroll for scroll-close overlays', () => {
    render(<DemoOverlay name="tip" onOutsideScroll="close" />)
    fireEvent.click(screen.getByRole('button', { name: 'open-tip' }))
    const scroller = screen.getByTestId('scroller-tip')

    // Scroll inside the overlay must NOT close it.
    act(() => {
      scroller.dispatchEvent(new Event('scroll', { bubbles: false }))
    })
    expect(screen.getByRole('dialog', { name: 'panel-tip' })).toBeTruthy()

    // External window scroll closes a scroll-to-close overlay.
    fireEvent.scroll(window)
    expect(screen.queryByRole('dialog', { name: 'panel-tip' })).toBeNull()
  })
})

describe('host settings dialog Escape isolation', () => {
  function stubDialogMethods(): void {
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) { this.open = true }
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
      this.open = false
      this.dispatchEvent(new Event('close'))
    }
  }

  it('closes only DateRangePicker on a single Escape without closing the enclosing host dialog', () => {
    const hostEscape = vi.fn()
    render(
      <dialog
        open
        aria-label="host-settings"
        onKeyDown={event => {
          if (event.key === 'Escape') {
            hostEscape()
            event.currentTarget.open = false
          }
        }}
      >
        <DateRangePicker from="" to="" onChange={vi.fn()} t={t} />
      </dialog>,
    )

    const hostDialog = screen.getByRole('dialog', { name: 'host-settings' }) as HTMLDialogElement
    const trigger = screen.getByRole('button', { name: '日期范围' })
    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    const calendarDialog = screen.getByRole('dialog', { name: '日期范围' })

    fireEvent.keyDown(calendarDialog, { key: 'Escape' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(hostDialog.open).toBe(true)
    expect(hostEscape).not.toHaveBeenCalled()
  })

  it('closes only ExportMenu on a single Escape, restores trigger focus, and keeps host dialog open', () => {
    const hostEscape = vi.fn()
    render(
      <dialog
        open
        aria-label="host-settings"
        onKeyDown={event => {
          if (event.key === 'Escape') {
            hostEscape()
            event.currentTarget.open = false
          }
        }}
      >
        <ExportMenu from="" to="" project="" model="" onOpenShare={vi.fn()} onError={vi.fn()} t={t} />
      </dialog>,
    )

    const hostDialog = screen.getByRole('dialog', { name: 'host-settings' }) as HTMLDialogElement
    const trigger = screen.getByRole('button', { name: '导出' })
    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    const menu = screen.getByRole('menu')

    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(trigger)
    expect(hostDialog.open).toBe(true)
    expect(hostEscape).not.toHaveBeenCalled()
  })

  it('closes only MenuSelect on a single Escape, restores trigger focus, and keeps host dialog open', () => {
    const hostEscape = vi.fn()
    render(
      <dialog
        open
        aria-label="host-settings"
        onKeyDown={event => {
          if (event.key === 'Escape') {
            hostEscape()
            event.currentTarget.open = false
          }
        }}
      >
        <MenuSelect
          ariaLabel="快捷区间"
          value="7d"
          options={[
            { value: '7d', label: '近 7 天' },
            { value: '30d', label: '近 30 天' },
          ]}
          onChange={vi.fn()}
        />
      </dialog>,
    )

    const hostDialog = screen.getByRole('dialog', { name: 'host-settings' }) as HTMLDialogElement
    const trigger = screen.getByRole('button', { name: '快捷区间' })
    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    const listbox = screen.getByRole('listbox', { name: '快捷区间' })

    fireEvent.keyDown(listbox, { key: 'Escape' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(trigger)
    expect(hostDialog.open).toBe(true)
    expect(hostEscape).not.toHaveBeenCalled()
  })

  it('blocks Escape keydown from bubbling out of PricingOverviewDialog and PricingDialog to the enclosing host dialog', async () => {
    stubDialogMethods()
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        currency: 'CNY',
        updatedAt: '2026-10-01',
        sourceUrl: 'https://example.com',
        models: [],
      }),
    })))

    const hostEscape = vi.fn()
    render(
      <dialog
        open
        aria-label="host-settings"
        onKeyDown={event => {
          if (event.key === 'Escape') {
            hostEscape()
            event.currentTarget.open = false
          }
        }}
      >
        <PricingOverviewDialog usedModels={[]} view={{ symbol: '￥', rate: 1 }} onClose={vi.fn()} t={t} />
        <PricingDialog
          model="deepseek-chat"
          rules={{
            base: { input: 1, cacheRead: 0.1, cacheWrite: 1, output: 2 },
            contextTiers: [],
            dailySlots: [],
            timeRules: [],
          }}
          view={{ symbol: '￥', rate: 1 }}
          onClose={vi.fn()}
          t={t}
        />
      </dialog>,
    )

    const hostDialog = screen.getByRole('dialog', { name: 'host-settings' }) as HTMLDialogElement
    const overviewDialog = await screen.findByRole('dialog', { name: '定价表' })
    const detailDialog = screen.getByRole('dialog', { name: '模型定价' })

    fireEvent.keyDown(overviewDialog, { key: 'Escape' })
    fireEvent.keyDown(detailDialog, { key: 'Escape' })

    expect(hostEscape).not.toHaveBeenCalled()
    expect(hostDialog.open).toBe(true)
  })
})
