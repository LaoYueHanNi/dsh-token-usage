// @vitest-environment jsdom
/**
 * Shared compact hover/focus hint card (HoverHint): body-portaled role=tooltip,
 * verbatim multi-line copy, hover/focus opening and immediate leave/blur close,
 * Escape/outside-scroll/resize dismissal, disabled suppression, viewport-flipping
 * placement, maxWidth cap, and preservation of pre-existing trigger handlers.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HoverHint } from '../src/client/HoverHint.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function mockFocusVisible(el: HTMLElement, visible = true): { mockRestore(): void } {
  const orig = el.matches.bind(el)
  return vi.spyOn(el, 'matches').mockImplementation((sel: string) => (sel === ':focus-visible' ? visible : orig(sel)))
}

function mockRect(el: HTMLElement, rect: { left: number; top: number; width: number; height: number }): void {
  const { left, top, width, height } = rect
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}),
  } as DOMRect)
}

describe('HoverHint', () => {
  it('opens a body-portaled tooltip on hover and focus, preserving multi-line copy verbatim', () => {
    render(<HoverHint label={'第一行\n  1. 第二行'} tone="amber"><span>指标</span></HoverHint>)
    const trigger = screen.getByText('指标')
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(trigger.getAttribute('tabindex')).toBe('0')

    fireEvent.mouseEnter(trigger)
    const tip = screen.getByRole('tooltip')
    expect(tip.parentElement).toBe(document.body)
    expect(tip.textContent).toBe('第一行\n  1. 第二行')
    expect(tip.dataset.tone).toBe('amber')
    expect(trigger.getAttribute('aria-describedby')).toBe(tip.id)

    fireEvent.mouseLeave(trigger)
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(trigger.hasAttribute('aria-describedby')).toBe(false)

    mockFocusVisible(trigger)
    fireEvent.focus(trigger)
    expect(screen.getByRole('tooltip').textContent).toBe('第一行\n  1. 第二行')
    fireEvent.blur(trigger)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('ignores programmatic focus without :focus-visible', () => {
    render(<HoverHint label="提示"><button type="button">触发</button></HoverHint>)
    const trigger = screen.getByRole('button', { name: '触发' })
    fireEvent.focus(trigger)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('closes on Escape, outside scroll, and window resize', () => {
    render(<HoverHint label="提示"><button type="button">按钮</button></HoverHint>)
    const trigger = screen.getByRole('button', { name: '按钮' })

    mockFocusVisible(trigger)
    fireEvent.focus(trigger)
    expect(screen.getByRole('tooltip')).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()

    fireEvent.mouseEnter(trigger)
    expect(screen.getByRole('tooltip')).toBeTruthy()
    fireEvent.scroll(window)
    expect(screen.queryByRole('tooltip')).toBeNull()

    fireEvent.mouseEnter(trigger)
    expect(screen.getByRole('tooltip')).toBeTruthy()
    act(() => { window.dispatchEvent(new Event('resize')) })
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('suppresses the card while disabled, closing an open one and ignoring new hover/focus', () => {
    const { rerender } = render(<HoverHint label="提示"><span>触发</span></HoverHint>)
    fireEvent.mouseEnter(screen.getByText('触发'))
    expect(screen.getByRole('tooltip')).toBeTruthy()

    rerender(<HoverHint label="提示" disabled><span>触发</span></HoverHint>)
    expect(screen.queryByRole('tooltip')).toBeNull()
    const trigger = screen.getByText('触发')
    fireEvent.mouseLeave(trigger)
    fireEvent.mouseEnter(trigger)
    expect(screen.queryByRole('tooltip')).toBeNull()
    fireEvent.focus(trigger)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('stays open while hovered and focus overlap, closing only when both leave', () => {
    render(<HoverHint label="提示"><span>触发</span></HoverHint>)
    const trigger = screen.getByText('触发')
    mockFocusVisible(trigger)
    fireEvent.mouseEnter(trigger)
    fireEvent.focus(trigger)
    fireEvent.mouseLeave(trigger)
    expect(screen.getByRole('tooltip')).toBeTruthy()
    fireEvent.blur(trigger)
    expect(screen.queryByRole('tooltip')).toBeNull()

    fireEvent.focus(trigger)
    fireEvent.mouseEnter(trigger)
    fireEvent.blur(trigger)
    expect(screen.getByRole('tooltip')).toBeTruthy()
    fireEvent.mouseLeave(trigger)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('flips toward the roomier side, clamps into the viewport, and applies maxWidth', () => {
    render(<HoverHint label="很长的路径 / a / very / long / target" maxWidth={420}><span>路径</span></HoverHint>)
    const trigger = screen.getByText('路径')
    mockRect(trigger, { left: 900, top: 20, width: 40, height: 20 })
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(420)
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(40)

    fireEvent.mouseEnter(trigger)
    const tip = screen.getByRole('tooltip')
    expect(tip.dataset.side).toBe('bottom')
    expect(tip.style.top).toBe('48px')
    expect(tip.style.left).toBe('592px')
    expect(tip.style.maxWidth).toBe('min(420px, calc(100vw - 24px))')
  })

  it('keeps single-line nowrap copy on one line and ignores fixed maxWidth caps', () => {
    render(
      <HoverHint label="此模型含手动关联：[remote-magpie/qoder-cn/mmodel_latest]" maxWidth={360} nowrap>
        <span>关联</span>
      </HoverHint>,
    )
    fireEvent.mouseEnter(screen.getByText('关联'))
    const tip = screen.getByRole('tooltip')
    expect(tip.textContent).toBe('此模型含手动关联：[remote-magpie/qoder-cn/mmodel_latest]')
    expect(tip.style.whiteSpace).toBe('nowrap')
    expect(tip.style.overflowWrap).toBe('normal')
    expect(tip.style.maxWidth).toBe('calc(100vw - 24px)')
  })

  it('preserves existing trigger handlers, tabIndex, and aria-describedby', () => {
    const onMouseEnter = vi.fn()
    const onMouseLeave = vi.fn()
    const onFocus = vi.fn()
    const onBlur = vi.fn()
    render(
      <HoverHint label="提示">
        <span
          tabIndex={-1}
          aria-describedby="existing"
          onMouseEnter={onMouseEnter}
          onMouseLeave={onMouseLeave}
          onFocus={onFocus}
          onBlur={onBlur}
        >
          特殊触发
        </span>
      </HoverHint>,
    )
    const trigger = screen.getByText('特殊触发')
    expect(trigger.getAttribute('tabindex')).toBe('-1')
    fireEvent.mouseEnter(trigger)
    expect(onMouseEnter).toHaveBeenCalledTimes(1)
    expect(trigger.getAttribute('aria-describedby')).toBe(`existing ${screen.getByRole('tooltip').id}`)
    fireEvent.mouseLeave(trigger)
    expect(onMouseLeave).toHaveBeenCalledTimes(1)
    expect(trigger.getAttribute('aria-describedby')).toBe('existing')
    fireEvent.focus(trigger)
    expect(onFocus).toHaveBeenCalledTimes(1)
    fireEvent.blur(trigger)
    expect(onBlur).toHaveBeenCalledTimes(1)
  })

  it('does not inject tabIndex=0 onto plain non-focusable spans when onlyWhenTruncated is enabled', () => {
    render(
      <>
        <HoverHint label="短渠道" onlyWhenTruncated><span>Magpie</span></HoverHint>
        <HoverHint label="显式聚焦" onlyWhenTruncated><span tabIndex={0}>Custom</span></HoverHint>
        <HoverHint label="按钮" onlyWhenTruncated><button type="button">Action</button></HoverHint>
      </>,
    )
    expect(screen.getByText('Magpie').hasAttribute('tabindex')).toBe(false)
    expect(screen.getByText('Custom').getAttribute('tabindex')).toBe('0')
    expect(screen.getByRole('button', { name: 'Action' })).toBeTruthy()
  })

  it('keeps interactive popover open when keyboard focus tabs into a button inside the popover', () => {
    vi.useFakeTimers()
    try {
      render(
        <HoverHint interactive content={<button type="button">弹层内按钮</button>}>
          <button type="button">触发按钮</button>
        </HoverHint>,
      )
      const trigger = screen.getByRole('button', { name: '触发按钮' })
      fireEvent.mouseEnter(trigger)
      const insideBtn = screen.getByRole('button', { name: '弹层内按钮' })

      // Simulate keyboard Tab moving from trigger to inside button.
      fireEvent.blur(trigger, { relatedTarget: insideBtn })
      fireEvent.focus(insideBtn)
      fireEvent.mouseLeave(trigger)
      act(() => { vi.advanceTimersByTime(300) })
      expect(screen.getByRole('tooltip')).toBeTruthy()

      // Moving focus outside closes after the bridge delay.
      fireEvent.blur(insideBtn, { relatedTarget: document.body })
      act(() => { vi.advanceTimersByTime(200) })
      expect(screen.queryByRole('tooltip')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
