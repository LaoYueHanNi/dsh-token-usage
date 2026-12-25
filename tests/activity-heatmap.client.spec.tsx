// @vitest-environment jsdom
/**
 * Unit and interaction tests for the trend card's multi-week activity heatmap:
 * responsive week budgeting, Monday-first grid alignment, quartile levels,
 * Token/Cost mode switching, range highlight rings, keyboard & hover tooltips,
 * single-day drill-down, and legacy `byDay` fallback.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import {
  ActivityHeatmap,
  buildHeatmapGrid,
  computeHeatmapWeeks,
  HEATMAP_MAX_WEEKS,
  HEATMAP_MIN_WEEKS,
  HeatmapLegend,
} from '../src/client/ActivityHeatmap.tsx'
import type { CurrencyView } from '../src/client/format.ts'
import { zh } from '../src/client/locales.ts'
import type { UsageDayRow, UsageHeatmapDay } from '../src/wire.ts'

const VIEW: CurrencyView = { symbol: '￥', rate: 1 }

const t = ((key: keyof typeof zh, vars?: Record<string, string>) => {
  let text: string = zh[key]
  if (vars !== undefined) {
    for (const [name, value] of Object.entries(vars)) text = text.replace(`{${name}}`, value)
  }
  return text
}) as unknown as TranslateNS<'token-usage'>

const SAMPLE_DAYS: readonly UsageHeatmapDay[] = [
  { day: '2026-12-10', tokens: 200_000, requests: 4, cost: 0.2 },
  { day: '2026-12-15', tokens: 1_000_000, requests: 12, cost: 1.5 },
  { day: '2026-12-20', tokens: 4_000_000, requests: 30, cost: 4.8 },
  { day: '2026-12-25', tokens: 12_000_000, requests: 80, cost: 14.2 },
]

describe('ActivityHeatmap helpers', () => {
  it('computes responsive week counts bounded to [12, 52]', () => {
    expect(computeHeatmapWeeks(0, 26)).toBe(26)
    expect(computeHeatmapWeeks(Number.NaN, 16)).toBe(16)
    // 390px narrow mobile card body (~330px inner) stays compact with zero overflow.
    const narrow = computeHeatmapWeeks(330, 16)
    expect(narrow).toBeGreaterThanOrEqual(HEATMAP_MIN_WEEKS)
    expect(narrow).toBeLessThanOrEqual(20)
    // Full-width desktop dashboard (~1080px inner) caps cleanly at 52 weeks.
    expect(computeHeatmapWeeks(1080, 26)).toBe(HEATMAP_MAX_WEEKS)
    expect(computeHeatmapWeeks(120, 16)).toBe(HEATMAP_MIN_WEEKS)
  })

  it('aligns Monday-first columns, classifies levels without NaN, and marks selected range', () => {
    const grid = buildHeatmapGrid({
      days: SAMPLE_DAYS,
      endDay: '2026-12-25',
      weeks: 12,
      metric: 'tokens',
      from: '2026-12-19',
      to: '2026-12-25',
      monthLabel: m => `${m + 1}月`,
    })
    expect(grid.weeks).toBe(12)
    expect(grid.columns).toHaveLength(12)
    expect(grid.activeDays).toBe(4)

    // 2026-12-25 is a Friday (Monday-indexed row 4), so rows 5 & 6 of the last column are null spacers.
    const lastCol = grid.columns[grid.columns.length - 1]!
    expect(lastCol[4]?.day).toBe('2026-12-25')
    expect(lastCol[4]?.level).toBe(4)
    expect(lastCol[4]?.inRange).toBe(true)
    expect(lastCol[4]?.isSelectedDay).toBe(false)
    expect(lastCol[5]).toBeNull()
    expect(lastCol[6]).toBeNull()

    // Single-day uniform positive value classifies to level 3 instead of NaN or 0.
    const singlePositive = buildHeatmapGrid({
      days: [{ day: '2026-12-25', tokens: 500, requests: 1, cost: 0.1 }],
      endDay: '2026-12-25',
      weeks: 12,
      metric: 'cost',
      from: '2026-12-25',
      to: '2026-12-25',
      monthLabel: m => `${m + 1}月`,
    })
    const singleCell = singlePositive.columns[singlePositive.columns.length - 1]![4]!
    expect(singleCell.level).toBe(3)
    expect(singleCell.isSelectedDay).toBe(true)
    expect(singleCell.inRange).toBe(false)
  })
})

describe('ActivityHeatmap component', () => {
  afterEach(() => { cleanup() })

  it('renders cells, shows hover tooltip, reports scrub summary, and drills down only on active days', () => {
    const onDayClick = vi.fn()
    const onActiveChange = vi.fn()
    const onSummaryChange = vi.fn()

    const { container } = render(
      <ActivityHeatmap
        heatmapDays={SAMPLE_DAYS}
        endDay="2026-12-25"
        metric="tokens"
        costAvailable={true}
        view={VIEW}
        from="2026-12-19"
        to="2026-12-25"
        onDayClick={onDayClick}
        onActiveChange={onActiveChange}
        onSummaryChange={onSummaryChange}
        t={t}
      />,
    )

    expect(onSummaryChange).toHaveBeenCalledWith({ weeks: 26, activeDays: 4 })

    const activeCell = container.querySelector('[data-heatmap-day="2026-12-25"]') as HTMLButtonElement
    expect(activeCell).not.toBeNull()
    expect(activeCell.getAttribute('data-in-range')).toBe('true')
    expect(activeCell.getAttribute('aria-disabled')).toBeNull()

    fireEvent.mouseEnter(activeCell)
    const tip = screen.getByRole('tooltip')
    expect(tip.textContent).toContain('2026-12-25')
    expect(tip.textContent).toContain('14.20￥')
    expect(tip.textContent).toContain(zh['chart.heatmap.drillHint'])
    expect(onActiveChange).toHaveBeenLastCalledWith(expect.objectContaining({ label: '2026-12-25', requests: 80 }))

    fireEvent.keyDown(activeCell, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()

    fireEvent.click(activeCell)
    expect(onDayClick).toHaveBeenCalledWith('2026-12-25')

    fireEvent.keyDown(activeCell, { key: 'Enter' })
    expect(onDayClick).toHaveBeenCalledTimes(2)

    // Inactive day shows empty tooltip and cannot drill down.
    const emptyCell = container.querySelector('[data-heatmap-day="2026-12-24"]') as HTMLButtonElement
    expect(emptyCell).not.toBeNull()
    expect(emptyCell.getAttribute('aria-disabled')).toBe('true')
    fireEvent.mouseEnter(emptyCell)
    expect(screen.getByRole('tooltip').textContent).toContain(zh['chart.heatmap.emptyDay'])
    fireEvent.click(emptyCell)
    expect(onDayClick).toHaveBeenCalledTimes(2)
  })

  it('falls back to legacy byDay rows and degrades cost metric when pricing is unavailable', () => {
    const legacyRows: readonly UsageDayRow[] = [
      {
        day: '2026-12-25',
        totals: { requests: 5, inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    ]
    const { container } = render(
      <ActivityHeatmap
        fallbackDays={legacyRows}
        endDay="2026-12-25"
        metric="cost"
        costAvailable={false}
        view={VIEW}
        from="2026-12-25"
        to="2026-12-25"
        compact
        t={t}
      />,
    )
    const root = container.firstElementChild as HTMLElement
    expect(root.getAttribute('data-heatmap-weeks')).toBe('16')
    expect(root.getAttribute('data-heatmap-metric')).toBe('tokens')
    const cell = container.querySelector('[data-heatmap-day="2026-12-25"]') as HTMLButtonElement
    expect(cell.getAttribute('data-selected-day')).toBe('true')
    expect(cell.getAttribute('data-heatmap-level')).toBe('3')
  })

  it('renders a 5-swatch HeatmapLegend for both metrics', () => {
    const { container, rerender } = render(<HeatmapLegend metric="tokens" t={t} />)
    expect(screen.getByText(zh['chart.heatmap.less'])).toBeTruthy()
    expect(screen.getByText(zh['chart.heatmap.more'])).toBeTruthy()
    expect(container.querySelectorAll('[class*="legendSwatch"]')).toHaveLength(5)

    rerender(<HeatmapLegend metric="cost" t={t} />)
    expect(container.querySelectorAll('[class*="cost"]')).toHaveLength(4)
  })
})
