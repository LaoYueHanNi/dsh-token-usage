// @vitest-environment jsdom
/**
 * Activity insights card & dashboard wiring tests: covers full metrics rendering
 * (3 summary tiles, 24 hourly bars, peak-schedule backdrop bands, weekday vs
 * weekend split, top model + subagent delegation), hover/focus tooltips with
 * edge alignment, off-peak fallback to weekday share when `peakSplit` is
 * absent, gentle empty state when `totalRequests === 0`, `DashboardCards`
 * optional mounting, bilingual zh/en rendering, and CSS Module validity.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createRef } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { transform } from 'lightningcss'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { ActivityInsightsCard } from '../src/client/ActivityInsightsCard.tsx'
import { DashboardCards } from '../src/client/DashboardCards.tsx'
import { formatTokens } from '../src/client/format.ts'
import type { CurrencyView } from '../src/client/format.ts'
import { en, zh } from '../src/client/locales.ts'
import type { ActivityHourBucket, ActivityInsights } from '../src/wire.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Toast: ({ text }: { text: string }) => <div role="alert">{text}</div>,
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

const VIEW: CurrencyView = { symbol: '￥', rate: 1 }

function makeTranslator(dict: Record<string, string>): TranslateNS<'token-usage'> {
  return ((key: string, params?: Record<string, unknown>): string => {
    const text = dict[key] ?? key
    return text.replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
  }) as TranslateNS<'token-usage'>
}

const tZh = makeTranslator(zh as Record<string, string>)
const tEn = makeTranslator(en as Record<string, string>)

function makeHours(overrides: Partial<Record<number, Partial<ActivityHourBucket>>> = {}): ActivityHourBucket[] {
  return Array.from({ length: 24 }, (_, hour) => ({
    hour,
    requests: 0,
    tokens: 0,
    peakRequests: 0,
    ...overrides[hour],
  }))
}

const FULL_ACTIVITY: ActivityInsights = {
  totalRequests: 100,
  activeDays: 9,
  streak: {
    current: 5,
    longest: 14,
    totalActiveDays: 22,
  },
  hours: makeHours({
    2: { requests: 8, tokens: 12_500, peakRequests: 0 },
    10: { requests: 18, tokens: 450_000, peakRequests: 12 },
    21: { requests: 24, tokens: 1_500_000, peakRequests: 6 },
    22: { requests: 16, tokens: 900_000, peakRequests: 0 },
    23: { requests: 10, tokens: 300_000, peakRequests: 0 },
  }),
  peakWindow: {
    startHour: 21,
    endHour: 24,
    requests: 50,
  },
  peakScheduleHours: [9, 10, 11, 21],
  peakSplit: {
    peakRequests: 18,
    offPeakRequests: 42,
  },
  dayKind: {
    weekdayRequests: 75,
    weekendRequests: 25,
  },
  delegation: {
    mainRequests: 80,
    subagentRequests: 20,
  },
  topModel: {
    model: 'deepseek-reasoner-very-long-model-identifier-v4',
    requests: 64,
    share: 0.64,
  },
}

describe('ActivityInsightsCard', () => {
  afterEach(() => {
    cleanup()
  })

  it('renders full summary tiles, 24 hourly bars, peak bands, and compact habit rows in zh', () => {
    const { container } = render(<ActivityInsightsCard activity={FULL_ACTIVITY} t={tZh} />)

    // 3 summary tiles: global streak, peak hours, off-peak share.
    expect(screen.getByText(zh['activity.streak.label'])).toBeTruthy()
    expect(screen.getByText(zh['activity.streak.globalBadge'])).toBeTruthy()
    expect(screen.getByText('5 天')).toBeTruthy()
    expect(screen.getByText('最长 14 天')).toBeTruthy()

    expect(screen.getByText(zh['activity.peakWindow.label'])).toBeTruthy()
    expect(screen.getByText('21:00–24:00')).toBeTruthy()
    expect(screen.getByText('占 50% 请求')).toBeTruthy()

    expect(screen.getByText(zh['activity.offPeak.label'])).toBeTruthy()
    expect(screen.getByText('70%')).toBeTruthy()
    expect(screen.getByText('峰时 30%')).toBeTruthy()

    // 24h bar chart + peak legend + 5 ticks.
    expect(screen.getByText(zh['activity.hourly.title'])).toBeTruthy()
    expect(screen.getByText(zh['activity.hourly.peakLegend'])).toBeTruthy()
    const chartGroup = screen.getByRole('group', { name: zh['activity.hourly.aria'] })
    const bars = within(chartGroup).getAllByRole('button')
    expect(bars).toHaveLength(24)

    const peakBandHours = bars
      .filter(bar => bar.getAttribute('data-peak-band') === 'true')
      .map(bar => Number(bar.getAttribute('data-hour')))
    expect(peakBandHours).toEqual([9, 10, 11, 21])

    for (const tick of ['00', '06', '12', '18', '23']) {
      expect(screen.getByText(tick)).toBeTruthy()
    }

    // Bottom 2 habit rows: weekday vs weekend + top model + subagents.
    expect(screen.getByRole('img', { name: zh['activity.dayKind.aria'] })).toBeTruthy()
    expect(screen.getByText('工作日 75% · 周末 25%')).toBeTruthy()
    expect(screen.getByText(zh['activity.topModel.label'])).toBeTruthy()
    const modelEl = screen.getByText('deepseek-reasoner-very-long-model-identifier-v4')
    expect(modelEl.getAttribute('title')).toBe('deepseek-reasoner-very-long-model-identifier-v4')
    expect(screen.getByText('(64%)')).toBeTruthy()
    expect(screen.getByText('子代理协作 20%')).toBeTruthy()
    expect(container.querySelector('[data-activity-empty="true"]')).toBeNull()
  })

  it('shows and hides high-contrast tooltips on hover/focus with edge-aware alignment', () => {
    render(<ActivityInsightsCard activity={FULL_ACTIVITY} t={tZh} />)
    const chartGroup = screen.getByRole('group', { name: zh['activity.hourly.aria'] })
    const bars = within(chartGroup).getAllByRole('button')

    // Hour 21: peak requests present -> right-aligned tooltip.
    fireEvent.mouseEnter(bars[21]!)
    let tooltip = screen.getByRole('tooltip')
    expect(tooltip.getAttribute('data-align')).toBe('right')
    expect(tooltip.textContent).toContain('21:00–22:00')
    expect(tooltip.textContent).toContain('24 次请求')
    expect(tooltip.textContent).toContain(`${formatTokens(1_500_000)} tok`)
    expect(tooltip.textContent).toContain('含峰时 6 次')

    fireEvent.mouseLeave(bars[21]!)
    expect(screen.queryByRole('tooltip')).toBeNull()

    // Hour 2: early hour -> left-aligned tooltip, no peak line.
    fireEvent.focus(bars[2]!)
    tooltip = screen.getByRole('tooltip')
    expect(tooltip.getAttribute('data-align')).toBe('left')
    expect(tooltip.textContent).toContain('02:00–03:00')
    expect(tooltip.textContent).toContain('8 次请求')
    expect(tooltip.textContent).toContain(`${formatTokens(12_500)} tok`)
    expect(tooltip.textContent).not.toContain('含峰时')
    fireEvent.blur(bars[2]!)
    expect(screen.queryByRole('tooltip')).toBeNull()

    // Hour 10: mid-day -> center-aligned tooltip.
    fireEvent.mouseEnter(bars[10]!)
    tooltip = screen.getByRole('tooltip')
    expect(tooltip.getAttribute('data-align')).toBe('center')
    expect(tooltip.textContent).toContain('含峰时 12 次')
  })

  it('falls back to weekday share in tile 3 and hides peak legend when peakSplit/schedule are absent', () => {
    const noPeakSplit: ActivityInsights = {
      ...FULL_ACTIVITY,
      peakScheduleHours: [],
      delegation: { mainRequests: 100, subagentRequests: 0 },
      dayKind: { weekdayRequests: 60, weekendRequests: 40 },
    }
    delete noPeakSplit.peakSplit

    render(<ActivityInsightsCard activity={noPeakSplit} t={tZh} />)

    expect(screen.queryByText(zh['activity.offPeak.label'])).toBeNull()
    expect(screen.getByText(zh['activity.weekdayShare.label'])).toBeTruthy()
    expect(screen.getByText('60%')).toBeTruthy()
    expect(screen.getByText('周末 40%')).toBeTruthy()
    expect(screen.queryByText(zh['activity.hourly.peakLegend'])).toBeNull()
    expect(screen.getByText(zh['activity.delegation.mainOnly'])).toBeTruthy()
  })

  it('only colors bars as peak when bucket.peakRequests > 0 even inside peakScheduleHours', () => {
    const offPeakInBand: ActivityInsights = {
      ...FULL_ACTIVITY,
      hours: makeHours({
        10: { requests: 10, tokens: 200_000, peakRequests: 0 },
        11: { requests: 12, tokens: 240_000, peakRequests: 4 },
      }),
      peakScheduleHours: [10, 11],
    }
    render(<ActivityInsightsCard activity={offPeakInBand} t={tZh} />)
    const chartGroup = screen.getByRole('group', { name: zh['activity.hourly.aria'] })
    const bars = within(chartGroup).getAllByRole('button')
    const bar10 = bars[10]!.querySelector('span')!
    const bar11 = bars[11]!.querySelector('span')!
    expect(bar10.className).not.toMatch(/barPeak/u)
    expect(bar11.className).toMatch(/barPeak/u)
  })

  it('renders a gentle empty state when totalRequests === 0 while keeping global streak', () => {
    const emptyWithStreak: ActivityInsights = {
      totalRequests: 0,
      activeDays: 0,
      streak: { current: 3, longest: 11, totalActiveDays: 18 },
      hours: makeHours(),
      peakScheduleHours: [],
      dayKind: { weekdayRequests: 0, weekendRequests: 0 },
      delegation: { mainRequests: 0, subagentRequests: 0 },
    }
    const { rerender } = render(<ActivityInsightsCard activity={emptyWithStreak} t={tZh} />)

    expect(screen.getByText('3 天')).toBeTruthy()
    expect(screen.getByText('最长 11 天')).toBeTruthy()
    expect(screen.getByText(zh['activity.empty'])).toBeTruthy()
    expect(screen.queryByRole('group', { name: zh['activity.hourly.aria'] })).toBeNull()
    expect(screen.queryByRole('img', { name: zh['activity.dayKind.aria'] })).toBeNull()

    // When both current and longest streak are 0, sub-line shows '—'.
    const allZero: ActivityInsights = {
      ...emptyWithStreak,
      streak: { current: 0, longest: 0, totalActiveDays: 0 },
    }
    rerender(<ActivityInsightsCard activity={allZero} t={tZh} />)
    expect(screen.getByText('0 天')).toBeTruthy()
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(4)
  })

  it('renders English copy cleanly with no untranslated keys or Chinese text', () => {
    const { container } = render(<ActivityInsightsCard activity={FULL_ACTIVITY} t={tEn} />)

    expect(screen.getByText(en['activity.streak.label'])).toBeTruthy()
    expect(screen.getByText(en['activity.streak.globalBadge'])).toBeTruthy()
    expect(screen.getByText('5 days')).toBeTruthy()
    expect(screen.getByText('Longest 14 days')).toBeTruthy()
    expect(screen.getByText(en['activity.peakWindow.label'])).toBeTruthy()
    expect(screen.getByText('50% of requests')).toBeTruthy()
    expect(screen.getByText(en['activity.offPeak.label'])).toBeTruthy()
    expect(screen.getByText('Peak 30%')).toBeTruthy()
    expect(screen.getByText(en['activity.hourly.title'])).toBeTruthy()
    expect(screen.getByText(en['activity.hourly.peakLegend'])).toBeTruthy()
    expect(screen.getByText('Weekdays 75% · Weekends 25%')).toBeTruthy()
    expect(screen.getByText(en['activity.topModel.label'])).toBeTruthy()
    expect(screen.getByText('Subagents 20%')).toBeTruthy()
    expect(container.textContent).not.toMatch(/[\u4e00-\u9fa5]/u)

    const bars = within(screen.getByRole('group', { name: en['activity.hourly.aria'] })).getAllByRole('button')
    fireEvent.mouseEnter(bars[21]!)
    const tooltip = screen.getByRole('tooltip')
    expect(tooltip.textContent).toContain('24 reqs')
    expect(tooltip.textContent).toContain('6 at peak rate')
  })

  it('mounts in DashboardCards after Runtime overhead only when activity is defined', () => {
    const baseProps = {
      projectRows: [],
      modelRows: [],
      sessionRows: [],
      projectSort: 'tokens' as const,
      onProjectSortChange: vi.fn(),
      modelSort: 'tokens' as const,
      onModelSortChange: vi.fn(),
      modelPerfView: false,
      onModelPerfToggle: vi.fn(),
      providerRows: [],
      providerNames: undefined,
      providerSort: 'tokens' as const,
      onProviderSortChange: vi.fn(),
      sessionSort: 'cost' as const,
      onSessionSortChange: vi.fn(),
      aux: undefined,
      pricing: {},
      costState: 'ready' as const,
      view: VIEW,
      t: tZh,
      overheadCardRef: createRef<HTMLDivElement>(),
      overheadFlash: false,
    }

    const { container, rerender } = render(<DashboardCards {...baseProps} />)
    expect(container.querySelector('[data-activity-card="true"]')).toBeNull()
    expect(screen.queryByText(zh['activity.title'])).toBeNull()

    rerender(<DashboardCards {...baseProps} activity={FULL_ACTIVITY} />)
    const activityCard = container.querySelector('[data-activity-card="true"]')
    expect(activityCard).not.toBeNull()
    expect(within(activityCard as HTMLElement).getByText(zh['activity.title'])).toBeTruthy()
    expect(within(activityCard as HTMLElement).getByText('9 天活跃')).toBeTruthy()
    expect(activityCard!.previousElementSibling?.textContent).toContain(zh['aux.tab'])

    // Empty activity still mounts the card with the empty subtitle.
    rerender(
      <DashboardCards
        {...baseProps}
        activity={{
          ...FULL_ACTIVITY,
          totalRequests: 0,
          activeDays: 0,
          hours: makeHours(),
        }}
      />,
    )
    expect(within(container.querySelector('[data-activity-card="true"]') as HTMLElement).getByText(zh['activity.subtitleEmpty'])).toBeTruthy()
  })

  it('ships valid CSS Module syntax with 390px/480px responsive rules', () => {
    const css = readFileSync(
      resolve(import.meta.dirname, '..', 'src', 'client', 'ActivityInsightsCard.module.css'),
      'utf8',
    )
    expect(() => transform({ filename: 'ActivityInsightsCard.module.css', code: Buffer.from(css) })).not.toThrow()
    expect(css).toContain('max-width: 480px')
    expect(css).toContain('max-width: 390px')
  })
})
