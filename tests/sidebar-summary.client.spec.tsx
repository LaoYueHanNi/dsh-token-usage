// @vitest-environment jsdom
/**
 * Client tests for the resident left-sidebar mini summary:
 * - `computeFloatingPosition` optional `side="right"` placement for the 56px rail
 * - `SidebarSummaryController` zero-polling event triggers (mount, settled
 *   request churn, hidden-tab deferral & foreground resume, midnight rollover,
 *   local peak-boundary clock wake without network fetches, clean stop/dispose)
 * - `SidebarSummaryCard` dual-state rendering (expanded two-row card with 2px
 *   daily budget bar vs. collapsed 36×36 status-ring icon, status precedence
 *   arbitration, HoverHint details, and click-to-open dashboard wiring).
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  IconGaugeOutlineRegular: (props: { size?: number }) => <span data-testid="icon-gauge" data-size={props.size} />,
}))

import { computeFloatingPosition } from '../src/client/overlay-position.ts'
import { SidebarSummaryController } from '../src/client/sidebar-summary-controller.ts'
import { SidebarSummaryCard } from '../src/client/SidebarSummaryCard.tsx'
import { zh } from '../src/client/locales.ts'
import type { ActivePeakSchedule, BudgetSnapshot, SidebarSummaryPayload } from '../src/wire.ts'

const t = ((key: string, params?: Record<string, unknown>): string => {
  const raw = (zh as Record<string, string>)[key] ?? key
  return params === undefined ? raw : raw.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? ''))
}) as TranslateNS<'token-usage'>

function makePeakSchedule(): ActivePeakSchedule {
  return {
    model: 'deepseek-chat',
    base: { inputPerMillion: 2, outputPerMillion: 8 },
    slots: [{
      windows: [{ startMinute: 9 * 60, endMinute: 12 * 60 }],
      daysOfWeek: [1, 2, 3, 4, 5],
      rates: { inputPerMillion: 4, outputPerMillion: 16 },
    }],
  }
}

function makeBudget(options: {
  ratio: number
  level: 'ok' | 'warn' | 'exceeded'
  spent?: number
  limit?: number
}): BudgetSnapshot {
  return {
    currency: 'CNY',
    warnRatio: 0.8,
    hardBlock: false,
    costReady: true,
    overall: options.level,
    blocked: false,
    periods: [{
      period: 'daily',
      key: '2026-12-26',
      limit: options.limit ?? 20,
      spent: options.spent ?? Number(((options.limit ?? 20) * options.ratio).toFixed(2)),
      ratio: options.ratio,
      level: options.level,
    }],
  }
}

function makePayload(overrides: Partial<SidebarSummaryPayload> = {}): SidebarSummaryPayload {
  return {
    scope: 'sidebar-summary',
    asOf: Date.UTC(2026, 11, 25, 2, 0, 0), // Friday 10:00 Beijing (peak)
    day: '2026-12-25',
    total: {
      requests: 34,
      inputTokens: 400_000,
      outputTokens: 200_000,
      cacheReadTokens: 820_000,
      cacheWriteTokens: 0,
    },
    totalCost: 8.64,
    costState: 'ready',
    currency: 'CNY',
    usdExchangeRate: 7.2,
    peakSchedule: makePeakSchedule(),
    topProviders: [
      { provider: 'deepseek-official', displayName: 'DeepSeek API', tokens: 1_100_000, cost: 6.42 },
      { provider: 'anthropic', displayName: 'Anthropic', tokens: 320_000, cost: 2.22 },
    ],
    totalProviderCount: 2,
    ...overrides,
  }
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('computeFloatingPosition side="right"', () => {
  it('places the overlay to the right of a collapsed rail anchor and clamps vertically inside the viewport', () => {
    const placed = computeFloatingPosition({
      anchor: { left: 10, top: 680, right: 46, bottom: 716, width: 36, height: 36 },
      panel: { width: 260, height: 110 },
      viewport: { width: 1280, height: 740 },
      preferredSide: 'right',
      align: 'center',
      gap: 8,
      margin: 12,
    })
    expect(placed.side).toBe('right')
    expect(placed.left).toBe(54) // 46 + 8
    expect(placed.top).toBe(618) // clamped to 740 - 110 - 12
  })
})

describe('SidebarSummaryController (zero idle polling)', () => {
  it('fetches once on start, stays silent while idle, and refreshes on session churn and midnight rollover', async () => {
    vi.useFakeTimers()
    // 2026-12-25 23:59:50 local time
    let currentNow = new Date(2026, 11, 25, 23, 59, 50, 0).getTime()
    vi.setSystemTime(currentNow)

    let sessionListener: (() => void) | undefined
    const fetchSummary = vi.fn(async () => makePayload({
      asOf: currentNow,
      day: `${new Date(currentNow).getFullYear()}-${String(new Date(currentNow).getMonth() + 1).padStart(2, '0')}-${String(new Date(currentNow).getDate()).padStart(2, '0')}`,
      peakSchedule: undefined,
    }))

    const controller = new SidebarSummaryController({
      now: () => currentNow,
      fetchSummary,
      subscribeSessionChanges: (listener) => {
        sessionListener = listener
        return () => { sessionListener = undefined }
      },
      isDocumentHidden: () => false,
    })

    controller.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchSummary).toHaveBeenCalledTimes(1)

    // Idle for 5 seconds: zero polling fetches.
    currentNow += 5_000
    await vi.advanceTimersByTimeAsync(5_000)
    expect(fetchSummary).toHaveBeenCalledTimes(1)

    // Session settlement churn refreshes once after debounce.
    sessionListener?.()
    sessionListener?.()
    currentNow += 400
    await vi.advanceTimersByTimeAsync(400)
    expect(fetchSummary).toHaveBeenCalledTimes(2)

    // Advance past local midnight (00:00:01): triggers a single rollover fetch.
    currentNow += 7_000
    await vi.advanceTimersByTimeAsync(7_000)
    expect(fetchSummary).toHaveBeenCalledTimes(3)

    controller.dispose()
  })

  it('defers fetches while tab is hidden and catches up on foreground resume, and updates peak clock locally without refetching', async () => {
    vi.useFakeTimers()
    // Friday 2026-12-25 08:59:55 UTC+8 (5s before 09:00 peak boundary)
    let currentNow = Date.UTC(2026, 11, 25, 0, 59, 55, 0)
    vi.setSystemTime(currentNow)
    let hidden = false
    let sessionListener: (() => void) | undefined

    const fetchSummary = vi.fn(async () => makePayload({ asOf: currentNow }))
    const controller = new SidebarSummaryController({
      now: () => currentNow,
      fetchSummary,
      subscribeSessionChanges: (listener) => {
        sessionListener = listener
        return () => { sessionListener = undefined }
      },
      isDocumentHidden: () => hidden,
    })

    controller.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchSummary).toHaveBeenCalledTimes(1)

    // Cross the 09:00 peak boundary: clockMs advances locally with ZERO extra network calls.
    currentNow += 6_000
    await vi.advanceTimersByTimeAsync(6_000)
    expect(fetchSummary).toHaveBeenCalledTimes(1)
    expect(controller.getSnapshot().clockMs).toBe(currentNow)

    // Hide the document and emit session churn: must NOT fetch while hidden.
    hidden = true
    sessionListener?.()
    currentNow += 1_000
    await vi.advanceTimersByTimeAsync(1_000)
    expect(fetchSummary).toHaveBeenCalledTimes(1)

    // Returning to foreground catches up once.
    hidden = false
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchSummary).toHaveBeenCalledTimes(2)

    controller.dispose()
  })
})

describe('SidebarSummaryCard (dual-state UI & HoverHint)', () => {
  it('renders expanded two-row card with 2px budget bar, prioritizes budget warn over peak, opens HoverHint on hover, and navigates on click', async () => {
    // Friday 10:00 Beijing (peak) + 84% budget warning -> warning wins the signal slot
    const nowMs = Date.UTC(2026, 11, 25, 2, 0, 0)
    const payload = makePayload({
      asOf: nowMs,
      totalCost: 16.8,
      budget: makeBudget({ ratio: 0.84, level: 'warn', spent: 16.8, limit: 20 }),
    })
    const controller = new SidebarSummaryController({
      now: () => nowMs,
      fetchSummary: async () => payload,
    })
    controller.start()
    await vi.waitFor(() => { expect(controller.getSnapshot().data).not.toBeNull() })

    const openPanel = vi.fn()
    render(
      <SidebarSummaryCard
        wide
        controller={controller}
        openPanel={openPanel}
        t={t}
      />,
    )

    const trigger = screen.getByRole('button')
    let anchorWidth = 248
    vi.spyOn(trigger, 'getBoundingClientRect').mockImplementation(() => ({
      left: 8, top: 640, right: 8 + anchorWidth, bottom: 686, width: anchorWidth, height: 46,
      x: 8, y: 640, toJSON: () => ({}),
    }))
    let resizeCallback: (() => void) | undefined
    const originalResizeObserver = globalThis.ResizeObserver
    globalThis.ResizeObserver = class MockResizeObserver implements ResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = () => { cb([], this) }
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0)
      return 1
    })

    try {
      expect(trigger.getAttribute('data-sidebar-summary-trigger')).toBe('wide')
      expect(trigger.getAttribute('data-tone')).toBe('warn')
      expect(trigger.querySelector('[data-sidebar-summary-cost]')?.textContent).toBe('16.80￥')
      expect(trigger.querySelector('[data-sidebar-summary-tokens]')?.textContent).toContain('1.4M')
      expect(trigger.querySelector('[data-sidebar-summary-budget-pct]')?.textContent).toBe('84%')
      expect(trigger.querySelector('[data-sidebar-summary-progress]')).not.toBeNull()

      fireEvent.mouseEnter(trigger)
      const tooltip = screen.getByRole('tooltip')
      expect(tooltip.style.width).toBe('248px')
      expect(tooltip.style.left).toBe('8px')
      expect(tooltip.getAttribute('data-rich')).toBe('true')
      expect(tooltip.getAttribute('data-interactive')).toBe('true')
      expect(tooltip.querySelector('[data-sidebar-summary-popover]')).not.toBeNull()
      expect(tooltip.querySelector('[data-sidebar-summary-composition]')).not.toBeNull()
      expect(tooltip.textContent).toContain('缓存命中')
      expect(tooltip.textContent).toContain('日预算')
      expect(tooltip.textContent).toContain('高峰')
      // Only the Top-1 provider is shown, accompanied by the total provider count badge.
      const topProviderBlock = tooltip.querySelector('[data-sidebar-summary-top-provider]')
      expect(topProviderBlock?.textContent).toContain('DeepSeek API')
      expect(topProviderBlock?.textContent).toContain('共 2 家')
      expect(topProviderBlock?.textContent).not.toContain('Anthropic')

      // Resizing the sidebar while the popover stays open updates width live.
      anchorWidth = 192
      act(() => { resizeCallback?.() })
      expect(tooltip.style.width).toBe('192px')
      anchorWidth = 316
      act(() => { resizeCallback?.() })
      expect(tooltip.style.width).toBe('316px')

      // Moving the pointer from the trigger up into the popover keeps it open across the gap.
      vi.useFakeTimers()
      fireEvent.mouseLeave(trigger)
      act(() => { vi.advanceTimersByTime(60) })
      fireEvent.mouseEnter(tooltip)
      act(() => { vi.advanceTimersByTime(300) })
      expect(screen.queryByRole('tooltip')).not.toBeNull()

      // Clicking the popover footer action opens the dashboard as well.
      const popoverOpen = tooltip.querySelector<HTMLButtonElement>('[data-sidebar-summary-popover-open]')
      expect(popoverOpen).not.toBeNull()
      fireEvent.click(popoverOpen!)
      expect(openPanel).toHaveBeenCalledTimes(1)

      // Leaving the popover closes it after the short bridge delay.
      fireEvent.mouseLeave(tooltip)
      act(() => { vi.advanceTimersByTime(200) })
      expect(screen.queryByRole('tooltip')).toBeNull()
      vi.useRealTimers()

      fireEvent.click(trigger)
      expect(openPanel).toHaveBeenCalledTimes(2)
    } finally {
      globalThis.ResizeObserver = originalResizeObserver
      controller.dispose()
    }
  })

  it('uses plain-text cost in the trigger and aria-label for sub-cent spend (no nested HoverHint, no [object Object])', async () => {
    const nowMs = Date.UTC(2026, 11, 25, 2, 0, 0)
    const payload = makePayload({ asOf: nowMs, totalCost: 0.004 })
    const controller = new SidebarSummaryController({
      now: () => nowMs,
      fetchSummary: async () => payload,
    })
    controller.start()
    await vi.waitFor(() => { expect(controller.getSnapshot().data).not.toBeNull() })

    try {
      render(<SidebarSummaryCard wide controller={controller} openPanel={vi.fn()} t={t} />)
      const trigger = screen.getByRole('button')
      expect(trigger.getAttribute('aria-label')).not.toContain('[object Object]')
      expect(trigger.getAttribute('aria-label')).toContain('<0.01')
      expect(trigger.querySelector('[data-sidebar-summary-cost]')?.textContent).toBe('<0.01￥')
      expect(trigger.querySelector('[tabindex]')).toBeNull()
    } finally {
      controller.dispose()
    }
  })

  it('omits the 2px progress bar when no daily budget is configured and renders 36x36 status ring when collapsed', async () => {
    // Friday 10:00 Beijing (peak), no budget
    const nowMs = Date.UTC(2026, 11, 25, 2, 0, 0)
    const payload = makePayload({ asOf: nowMs, budget: undefined })
    const controller = new SidebarSummaryController({
      now: () => nowMs,
      fetchSummary: async () => payload,
    })
    controller.start()
    await vi.waitFor(() => { expect(controller.getSnapshot().data).not.toBeNull() })

    const openPanel = vi.fn()
    const { rerender } = render(
      <SidebarSummaryCard wide controller={controller} openPanel={openPanel} t={t} />,
    )
    const wideTrigger = screen.getByRole('button')
    expect(wideTrigger.getAttribute('data-tone')).toBe('peak')
    expect(wideTrigger.querySelector('[data-sidebar-summary-progress]')).toBeNull()

    rerender(
      <SidebarSummaryCard wide={false} controller={controller} openPanel={openPanel} t={t} />,
    )
    const railTrigger = screen.getByRole('button')
    expect(railTrigger.getAttribute('data-sidebar-summary-trigger')).toBe('rail')
    expect(railTrigger.getAttribute('data-tone')).toBe('peak')
    fireEvent.mouseEnter(railTrigger)
    expect(screen.getByRole('tooltip').getAttribute('data-side')).toBe('right')

    act(() => { fireEvent.click(railTrigger) })
    expect(openPanel).toHaveBeenCalledTimes(1)
    controller.dispose()
  })

  it('labels the current off-peak period as 谷时 in the status slot, matching the popover badge', async () => {
    // Saturday 20:00 Beijing — weekday-only peak slots are inactive.
    const nowMs = Date.UTC(2026, 11, 26, 12, 0, 0)
    const payload = makePayload({ asOf: nowMs, day: '2026-12-26' })
    const controller = new SidebarSummaryController({
      now: () => nowMs,
      fetchSummary: async () => payload,
    })
    controller.start()
    await vi.waitFor(() => { expect(controller.getSnapshot().data).not.toBeNull() })

    try {
      render(<SidebarSummaryCard wide controller={controller} openPanel={vi.fn()} t={t} />)
      const trigger = screen.getByRole('button')
      expect(trigger.getAttribute('data-tone')).toBe('offpeak')
      expect(trigger.querySelector('[data-sidebar-summary-status]')?.textContent).toBe('谷时')
      expect(trigger.getAttribute('aria-label')).toContain('谷时')

      fireEvent.mouseEnter(trigger)
      const tooltip = screen.getByRole('tooltip')
      expect(tooltip.querySelector('[data-peak="offpeak"]')?.textContent).toContain('谷时')
    } finally {
      controller.dispose()
    }
  })

  it('refreshes sidebar summary when a brand-new session settles its first request (prev === undefined, next > 0)', async () => {
    vi.useFakeTimers()
    const nowMs = Date.UTC(2026, 11, 26, 12, 0, 0)
    const fetchSummary = vi.fn(async () => makePayload({ asOf: nowMs, day: '2026-12-26' }))
    const controller = new SidebarSummaryController({
      now: () => nowMs,
      fetchSummary,
    })
    try {
      controller.start()
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      expect(fetchSummary).toHaveBeenCalledTimes(1)

      // Emit a first-ever session chip payload (requests: 1) via fetchStats after sidebar settled.
      const { fetchStats } = await import('../src/client/stats-client.ts')
      const origFetch = globalThis.fetch
      vi.stubGlobal('fetch', vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          scope: 'session',
          sessionIds: ['brand-new-sess'],
          total: { requests: 1, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
          totalCost: 0.01,
          costState: 'ready',
          currency: 'CNY',
          usdExchangeRate: 7,
          unpricedModels: [],
        }),
      })))
      try {
        await fetchStats({ intent: 'chip', root: 'brand-new-sess', scope: 'session' })
      } finally {
        vi.stubGlobal('fetch', origFetch)
      }

      await act(async () => {
        vi.advanceTimersByTime(600)
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(fetchSummary).toHaveBeenCalledTimes(2)
    } finally {
      controller.dispose()
      vi.useRealTimers()
    }
  })
})
