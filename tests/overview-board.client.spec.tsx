// @vitest-environment jsdom
/**
 * The shared overview board: pins the metric row (the composite lead card
 * 「请求数」with its overhead pill — present only when the
 * aux layer has calls, click wired to the section's activate seat), the
 * plain metric cards, and the trend card's fixed granularity: a
 * single-day window plots the day's 24 hours, a wider one the daily rows —
 * no plot pick in either.
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { OverviewBoard } from '../src/client/OverviewBoard.tsx'
import { formatCost } from '../src/client/format.ts'
import { zh } from '../src/client/locales.ts'
import type { CurrencyView } from '../src/client/format.ts'
import type { AuxSummary, UsageDayRow, UsageHourRow, UsageTotals } from '../src/wire.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

// The chart itself is SVG work irrelevant here — record the granularity,
// mode, metric, and drill-down wiring the board hands down.
vi.mock('../src/client/TrendChart.tsx', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/client/TrendChart.tsx')>()
  return {
    ...actual,
    TrendChart: (props: {
      hours?: readonly unknown[]
      mode?: string
      metric?: string
      hiddenBuckets?: ReadonlySet<string>
      onDayClick?: (day: string) => void
    }) => (
      <div
        data-testid="trend"
        data-mode={props.hours === undefined ? 'daily' : 'hourly'}
        data-chart-mode={props.mode ?? 'interval'}
        data-chart-metric={props.metric ?? 'tokens'}
        data-hidden-count={String(props.hiddenBuckets?.size ?? 0)}
      >
        {props.onDayClick !== undefined
          ? <button type="button" data-testid="drill-trigger" onClick={() => props.onDayClick!('2026-10-20')}>drill</button>
          : null}
      </div>
    ),
  }
})

const VIEW: CurrencyView = { symbol: '￥', rate: 1 }

/** Locale lookup over the real zh dictionary (the key set source of truth),
 * with the `{name}` interpolation the real shell t applies. */
const t = ((key: keyof typeof zh, vars?: Record<string, string>) => {
  let text: string = zh[key]
  if (vars !== undefined) {
    for (const [name, value] of Object.entries(vars)) text = text.replace(`{${name}}`, value)
  }
  return text
}) as unknown as TranslateNS<'token-usage'>

const TOTALS: UsageTotals = {
  requests: 1086,
  inputTokens: 900_000,
  outputTokens: 300_000,
  cacheReadTokens: 40_000_000,
  cacheWriteTokens: 0,
  failures: 6,
  failuresByCode: { RATE_LIMIT: 4, TIMEOUT: 2 },
}

const AUX: AuxSummary = {
  total: { requests: 52, inputTokens: 100_000, outputTokens: 20_000, cacheReadTokens: 700_000, cacheWriteTokens: 0 },
  cost: 1.34,
  byKind: [
    { auxKind: 'auto-review', totals: { requests: 28, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: 0.72, byModel: [] },
  ],
}

const BY_DAY = [] as unknown as UsageDayRow[]
const BY_HOUR = [] as unknown as UsageHourRow[]

function board(overrides: Partial<Parameters<typeof OverviewBoard>[0]> = {}): React.ReactElement {
  return (
    <OverviewBoard
      total={TOTALS}
      totalCost={107.7}
      costState="ready"
      aux={AUX}
      byDay={BY_DAY}
      byHour={BY_HOUR}
      from="2026-10-24"
      to="2026-10-24"
      onOverheadActivate={overrides.onOverheadActivate ?? vi.fn()}
      view={VIEW}
      t={t}
      {...overrides}
    />
  )
}

describe('OverviewBoard', () => {
  afterEach(() => { cleanup() })

  it('renders the composite lead card with the overhead pill wired to the activate seat', () => {
    const onOverheadActivate = vi.fn()
    render(board({ onOverheadActivate }))
    // The lead label is the plain 请求数 (the overhead pill carries the
    // aux figure; no 「· 运行开销」 suffix); the hero figure is the count.
    expect(screen.getByText(zh['stat.requests'])).toBeTruthy()
    expect(screen.getByText('1,086')).toBeTruthy()
    // The failure pill and the overhead pill ride beside the hero figure.
    expect(screen.getByText(zh['stat.failuresPill'].replace('{count}', '6'))).toBeTruthy()
    const pill = screen.getByRole('button', { name: zh['stat.overheadPill'].replace('{count}', '52') })
    fireEvent.click(pill)
    expect(onOverheadActivate).toHaveBeenCalledTimes(1)
    // The remaining metric cards are all present (labels may also appear in the interactive legend / cost switch).
    for (const key of ['stat.cost', 'stat.totalTokens', 'stat.hitRate', 'view.tokenMix.input', 'view.tokenMix.output', 'view.tokenMix.cacheRead', 'view.tokenMix.cacheWrite'] as const) {
      expect(screen.getAllByText(zh[key]).length).toBeGreaterThanOrEqual(1)
    }
    expect(screen.getByText(formatCost(107.7, VIEW))).toBeTruthy()
  })

  it('falls back to the old two-rows-of-four layout when compact', () => {
    const { container } = render(board({ compact: true }))
    // The panel's narrow body: the lead card reads 请求数 (its pills
    // carry the failure and overhead counts), the grid wraps 4-across.
    expect(screen.getByText(zh['stat.requests'])).toBeTruthy()
    expect(screen.getByRole('button', { name: zh['stat.overheadPill'].replace('{count}', '52') })).toBeTruthy()
    expect(container.querySelectorAll('[class*="cardSm"]')).toHaveLength(8)
    expect(container.querySelector('[class*="cardLg"]')).toBeNull()
    for (const key of ['stat.cost', 'stat.totalTokens', 'stat.hitRate', 'view.tokenMix.input', 'view.tokenMix.output', 'view.tokenMix.cacheRead', 'view.tokenMix.cacheWrite'] as const) {
      expect(screen.getAllByText(zh[key]).length).toBeGreaterThanOrEqual(1)
    }
  })

  it('renders no overhead pill when the aux layer is absent or empty', () => {
    const empty = render(board({ aux: { ...AUX, total: { ...AUX.total, requests: 0 } } }))
    expect(screen.queryByRole('button', { name: zh['stat.overheadPill'].replace('{count}', '52') })).toBeNull()
    empty.unmount()
    render(board({ aux: undefined }))
    expect(screen.queryByRole('button', { name: zh['stat.overheadPill'].replace('{count}', '52') })).toBeNull()
  })

  it('plots the day hours on a single-day window, no plot pick', () => {
    render(board())
    // A single day plots its 24 hours, fixed — the hourly/daily segmented
    // is gone (it existed only as a single-day fallback that read as
    // clutter next to the two-figure cards).
    expect(screen.getByTestId('trend').getAttribute('data-mode')).toBe('hourly')
    expect(screen.queryByRole('button', { name: '按小时' })).toBeNull()
  })

  it('renders no toggle on a wider window and always plots the daily rows', () => {
    render(board({ from: '2026-10-18', to: '2026-10-24' }))
    expect(screen.queryByRole('button', { name: '按小时' })).toBeNull()
    expect(screen.getByTestId('trend').getAttribute('data-mode')).toBe('daily')
  })

  it('switches trend mode, metric, and bucket filters, and wires multi-day drill-down', () => {
    const onDrillDay = vi.fn()
    const onExitDrill = vi.fn()
    render(board({ from: '2026-10-18', to: '2026-10-24', onDrillDay, canExitDrill: true, onExitDrill }))
    const trend = screen.getByTestId('trend')
    expect(trend.getAttribute('data-chart-mode')).toBe('interval')
    expect(trend.getAttribute('data-chart-metric')).toBe('tokens')

    fireEvent.click(screen.getByRole('button', { name: zh['chart.mode.cumulative'] }))
    expect(trend.getAttribute('data-chart-mode')).toBe('cumulative')

    fireEvent.click(screen.getByRole('button', { name: zh['chart.metric.cost'] }))
    expect(trend.getAttribute('data-chart-metric')).toBe('cost')

    fireEvent.click(screen.getByTestId('drill-trigger'))
    expect(onDrillDay).toHaveBeenCalledWith('2026-10-20')

    fireEvent.click(screen.getByRole('button', { name: `← ${zh['chart.drill.back']}` }))
    expect(onExitDrill).toHaveBeenCalledTimes(1)
  })

  it('hides the cost metric switch when pricing is unavailable', () => {
    render(board({ costState: 'pricing-unavailable' }))
    expect(screen.queryByRole('button', { name: zh['chart.metric.cost'] })).toBeNull()
  })

  it('renders peak cost pill with rich hover card showing split and off-peak saving', () => {
    render(board({
      totalCost: 20,
      peakBreakdown: {
        peakCost: 12,
        offPeakCost: 8,
        peakRequests: 30,
        peakTokens: 1_500_000,
        offPeakSaving: 6,
      },
    }))
    const pill = screen.getByRole('button', { name: '峰 60%' })
    expect(pill).toBeTruthy()
    // Before hover the detailed breakdown stays tucked inside the pill's hover card (no duplicate strip outside).
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(screen.queryByText(zh['peak.popover.saving'])).toBeNull()

    fireEvent.mouseEnter(pill)
    const popover = screen.getByRole('tooltip')
    expect(popover.textContent).toContain(zh['peak.popover.title'])
    expect(popover.textContent).toContain(formatCost(20, VIEW))
    expect(popover.textContent).toContain('60%')
    expect(popover.textContent).toContain(formatCost(12, VIEW))
    expect(popover.textContent).toContain('30 次 · 1.5M tok')
    expect(popover.textContent).toContain('40%')
    expect(popover.textContent).toContain(formatCost(8, VIEW))
    expect(popover.textContent).toContain(zh['peak.popover.saving'])
    expect(popover.textContent).toContain(formatCost(6, VIEW))
    expect(popover.textContent).toContain(zh['pricing.tzNote'])

    // Escape dismisses the open popover.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()

    // Hover-opened popover dismisses immediately on external scroll so scrolling
    // never runs per-frame positioning, while click-pinned popover stays open.
    fireEvent.mouseEnter(pill)
    expect(screen.getByRole('tooltip')).toBeTruthy()
    fireEvent.scroll(window)
    expect(screen.queryByRole('tooltip')).toBeNull()

    fireEvent.click(pill)
    expect(screen.getByRole('tooltip')).toBeTruthy()
    fireEvent.scroll(window)
    expect(screen.getByRole('tooltip')).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('omits peak cost pill when no peak usage exists or costs are unavailable', () => {
    const clean = render(board({ peakBreakdown: undefined }))
    expect(screen.queryByRole('button', { name: /峰 / })).toBeNull()
    clean.unmount()
    render(board({
      costState: 'pricing-unavailable',
      totalCost: 20,
      peakBreakdown: {
        peakCost: 12,
        offPeakCost: 8,
        peakRequests: 30,
        peakTokens: 1_500_000,
        offPeakSaving: 6,
      },
    }))
    expect(screen.queryByRole('button', { name: '峰 60%' })).toBeNull()
  })

  it('renders cache saved pill with hover popover details and hides it when costState is not ready', () => {
    render(board({
      total: { requests: 10, inputTokens: 100_000, outputTokens: 20_000, cacheReadTokens: 900_000, cacheWriteTokens: 0 },
      totalCost: 12,
      cacheSavedCost: 8,
    }))
    const pill = screen.getByRole('button', { name: `省 ${formatCost(8, VIEW)}` })
    expect(pill).toBeTruthy()
    expect(screen.queryByRole('tooltip')).toBeNull()

    fireEvent.mouseEnter(pill)
    const popover = screen.getByRole('tooltip')
    expect(popover.textContent).toContain(zh['cacheSaved.popover.title'])
    expect(popover.textContent).toContain(formatCost(8, VIEW))
    expect(popover.textContent).toContain(formatCost(12, VIEW))
    expect(popover.textContent).toContain(formatCost(20, VIEW))
    expect(popover.textContent).toContain('40%')
    expect(popover.textContent).toContain('900K tok')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()

    render(board({
      costState: 'pricing-unavailable',
      totalCost: 12,
      cacheSavedCost: 8,
    }))
    expect(screen.getAllByRole('button', { name: `省 ${formatCost(8, VIEW)}` })).toHaveLength(1)
  })

  it('shows BucketLegend in cost mode when four-bucket costs are present and hides it for legacy payloads', () => {
    const bucketCosts = { inputCost: 20, outputCost: 60, cacheReadCost: 15, cacheWriteCost: 12.7 }
    const withBuckets = render(board({ bucketCosts }))
    const trend = screen.getByTestId('trend')

    // Legacy vs modern check: with bucketCosts, switching to cost mode keeps BucketLegend interactive.
    fireEvent.click(screen.getByRole('button', { name: zh['chart.metric.cost'] }))
    expect(trend.getAttribute('data-chart-metric')).toBe('cost')
    const legendGroup = screen.getByRole('group', { name: zh['chart.legend.label'] })
    expect(legendGroup).toBeTruthy()

    const outputChip = within(legendGroup).getByRole('button', { name: zh['view.tokenMix.output'] })
    fireEvent.doubleClick(outputChip)
    expect(trend.getAttribute('data-hidden-count')).toBe('3')
    expect(screen.getByText(/60\.00￥ · 1086 请求/)).toBeTruthy()

    fireEvent.click(within(legendGroup).getByRole('button', { name: zh['chart.legend.reset'] }))
    expect(trend.getAttribute('data-hidden-count')).toBe('0')
    expect(screen.getByText(/107\.70￥ · 1086 请求/)).toBeTruthy()
    withBuckets.unmount()

    // Legacy payload (no bucketCosts and no per-point cost buckets) hides BucketLegend in cost mode.
    render(board({ bucketCosts: undefined }))
    fireEvent.click(screen.getByRole('button', { name: zh['chart.metric.cost'] }))
    expect(screen.queryByRole('group', { name: zh['chart.legend.label'] })).toBeNull()
  })

  it('adds zero clutter when no providers are excluded, and shows muted subline / muted hero when excluded', () => {
    const clean = render(board({ excludedCost: undefined, excludedProviderCount: undefined }))
    expect(clean.container.querySelector('[class*="cardSubline"]')).toBeNull()
    expect(screen.queryByText(/不计入/)).toBeNull()
    clean.unmount()

    // Partial exclusion with positive excluded reference cost
    const partial = render(board({ totalCost: 10, excludedCost: 4.5, excludedProviderCount: 1 }))
    expect(screen.getByText('10.00￥')).toBeTruthy()
    expect(screen.getByText('不计入 4.50￥')).toBeTruthy()
    expect(partial.container.querySelector('[role="switch"]')).toBeNull()
    partial.unmount()

    // Unpriced excluded providers (excludedCost === 0, excludedProviderCount > 0)
    const unpricedExcluded = render(board({ totalCost: 10, excludedCost: 0, excludedProviderCount: 2 }))
    expect(screen.getByText('不计入 2 家供应商')).toBeTruthy()
    unpricedExcluded.unmount()

    // All routes excluded -> muted 0.00￥ + strikethrough catalog cost
    const allExcluded = render(board({ totalCost: 0, excludedCost: 18.25, excludedProviderCount: 1 }))
    expect(screen.getByText('0.00￥')).toBeTruthy()
    expect(allExcluded.container.querySelector('[data-excluded-hero-ref="true"]')?.textContent).toBe('18.25￥')
    expect(screen.getByText('不计入 18.25￥')).toBeTruthy()
    expect(allExcluded.container.querySelector('[class*="cardValueMuted"]')).not.toBeNull()
    expect(allExcluded.container.querySelector('[role="switch"]')).toBeNull()
  })

  it('switches into heatmap mode with scale legend, metric sync, and single-day drill-down', () => {
    const onDrillDay = vi.fn()
    const onTrendModeChange = vi.fn()
    const heatmapDays = [
      { day: '2026-10-20', tokens: 1_500_000, requests: 18, cost: 2.4 },
      { day: '2026-10-24', tokens: 6_000_000, requests: 45, cost: 9.1 },
    ]

    const { container, rerender } = render(board({
      from: '2026-10-18',
      to: '2026-10-24',
      heatmapDays,
      heatmapEndDay: '2026-10-24',
      onDrillDay,
    }))

    fireEvent.click(screen.getByRole('button', { name: zh['chart.mode.heatmap'] }))
    expect(screen.queryByTestId('trend')).toBeNull()
    expect(screen.queryByRole('group', { name: zh['chart.legend.label'] })).toBeNull()
    expect(screen.getByLabelText(zh['chart.heatmap.legendAria'])).toBeTruthy()

    const dayCell = container.querySelector('[data-heatmap-day="2026-10-20"]') as HTMLButtonElement
    expect(dayCell).not.toBeNull()
    fireEvent.click(dayCell)
    expect(onDrillDay).toHaveBeenCalledWith('2026-10-20')

    // Metric toggle updates heatmap metric attribute live.
    fireEvent.click(screen.getByRole('button', { name: zh['chart.metric.cost'] }))
    expect(container.querySelector('[data-heatmap-metric="cost"]')).not.toBeNull()

    // Controlled trendMode notifies parent callback.
    rerender(board({
      from: '2026-10-18',
      to: '2026-10-24',
      heatmapDays,
      heatmapEndDay: '2026-10-24',
      trendMode: 'heatmap',
      onTrendModeChange,
      onDrillDay,
    }))
    fireEvent.click(screen.getByRole('button', { name: zh['chart.mode.interval'] }))
    expect(onTrendModeChange).toHaveBeenCalledWith('interval')
  })

  it('renders Style-1 KPI delta and daily average sublines on the 4 headline cards with HoverHint breakdown', () => {
    const { container } = render(board({
      from: '2026-10-18',
      to: '2026-10-24',
      totalCost: 70,
      peakBreakdown: {
        peakCost: 42,
        offPeakCost: 28,
        peakRequests: 300,
        peakTokens: 10_000_000,
        offPeakSaving: 21,
      },
      periodComparison: {
        currentFrom: '2026-10-18',
        currentTo: '2026-10-24',
        spanDays: 7,
        previousFrom: '2026-10-11',
        previousTo: '2026-10-17',
        previousTotal: {
          requests: 900,
          inputTokens: 1_500_000,
          outputTokens: 300_000,
          cacheReadTokens: 28_500_000,
          cacheWriteTokens: 0,
        },
        previousCost: 87.5, // current 70 vs 87.5 -> -20% (good), avg 10.0￥/日
      },
    }))

    // Peak pill remains intact alongside the Style-1 bottom comparison subline.
    expect(screen.getByRole('button', { name: '峰 60%' })).toBeTruthy()
    expect(screen.getByText('↓20%').getAttribute('data-kpi-delta-tone')).toBe('good')
    expect(screen.getByText('10.0￥/日')).toBeTruthy()
    expect(screen.getByText('日均 155')).toBeTruthy()
    expect(screen.getByText('+2.8pp').getAttribute('data-kpi-delta-tone')).toBe('good')

    // Only the 4 headline cards carry sublines; the 4 token bucket tiles stay clean.
    const sublines = container.querySelectorAll('[class*="cardSubline"]')
    expect(sublines).toHaveLength(4)

    // Hovering the cost subline opens the shared HoverHint comparison breakdown.
    fireEvent.mouseEnter(sublines[1]!)
    const tip = screen.getByRole('tooltip')
    expect(tip.textContent).toContain('70.00￥')
    expect(tip.textContent).toContain('87.50￥')
    expect(tip.textContent).toContain('10.00￥')
  })

  it('shows <0.01￥ with an exact-precision HoverHint for sub-cent total cost and keeps exact zero plain', () => {
    const { rerender } = render(board({ totalCost: 0.0034 }))
    const subCentEl = screen.getByText('<0.01￥')
    fireEvent.mouseEnter(subCentEl)
    expect(screen.getByRole('tooltip').textContent).toBe('0.0034￥')
    fireEvent.mouseLeave(subCentEl)
    expect(screen.queryByRole('tooltip')).toBeNull()

    rerender(board({ totalCost: 0 }))
    const zeroEl = screen.getByText('0.00￥')
    fireEvent.mouseEnter(zeroEl)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })
})
