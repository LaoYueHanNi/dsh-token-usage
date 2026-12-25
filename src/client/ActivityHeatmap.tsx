/**
 * Multi-week activity heatmap rendered inside the OverviewBoard trend card
 * when the user switches trend mode to `heatmap`.
 *
 * Adapts the visible week span (12–52 weeks) to the card's live container
 * width via ResizeObserver so wide dashboards show a full year while narrow
 * settings panels and 390px viewports stay readable with zero horizontal
 * overflow. Clicking any active day triggers the trend card's existing
 * single-day 24h drill-down.
 *
 * @module token-usage/client/ActivityHeatmap
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { UsageDayRow, UsageHeatmapDay } from '../wire.ts'
import type { CurrencyView } from './format.ts'
import { formatCost, formatTokens } from './format.ts'
import { dayKeyOf, totalTokens } from './day.ts'
import type { TrendActiveSummary, TrendChartMetric } from './TrendChart.tsx'
import styles from './ActivityHeatmap.module.css'

/** Minimum visible week columns (fits comfortably in 390px viewports). */
export const HEATMAP_MIN_WEEKS = 12
/** Maximum visible week columns (one full year on wide dashboards). */
export const HEATMAP_MAX_WEEKS = 52
/** Square cell side length in CSS pixels. */
export const HEATMAP_CELL_PX = 13
/** Gap between adjacent cells in CSS pixels. */
export const HEATMAP_GAP_PX = 3
/** Width reserved for the left weekday label column + body gap. */
export const HEATMAP_AXIS_WIDTH_PX = 30
/** Minimum column spacing between consecutive month labels to avoid collisions. */
const MIN_MONTH_LABEL_GAP_COLS = 3
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/u

/** Discrete intensity tier (`0` = empty, `1..4` = active quartile buckets). */
export type HeatmapLevel = 0 | 1 | 2 | 3 | 4

export interface HeatmapCellData {
  readonly day: string
  readonly tokens: number
  readonly requests: number
  readonly cost?: number | undefined
  readonly level: HeatmapLevel
  readonly hasActivity: boolean
  readonly inRange: boolean
  readonly isSelectedDay: boolean
  readonly colIndex: number
  readonly rowIndex: number
}

export interface HeatmapGridModel {
  readonly weeks: number
  readonly endDay: string
  readonly columns: readonly (readonly (HeatmapCellData | null)[])[]
  readonly monthLabels: readonly string[]
  readonly activeDays: number
  readonly totalTokens: number
  readonly totalRequests: number
  readonly totalCost: number
}

/**
 * Compute how many complete Monday–Sunday columns comfortably fit inside a
 * container width without shrinking cells or causing horizontal overflow.
 */
export function computeHeatmapWeeks(containerWidth: number, fallbackWeeks: number): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return Math.max(HEATMAP_MIN_WEEKS, Math.min(HEATMAP_MAX_WEEKS, Math.floor(fallbackWeeks)))
  }
  const available = containerWidth - HEATMAP_AXIS_WIDTH_PX - 4
  const cols = Math.floor((available + HEATMAP_GAP_PX) / (HEATMAP_CELL_PX + HEATMAP_GAP_PX))
  return Math.max(HEATMAP_MIN_WEEKS, Math.min(HEATMAP_MAX_WEEKS, cols))
}

/** Convert legacy `UsageDayRow[]` payloads into {@link UsageHeatmapDay} entries. */
export function heatmapDaysFromUsageRows(rows: readonly UsageDayRow[]): UsageHeatmapDay[] {
  const out: UsageHeatmapDay[] = []
  for (const row of rows) {
    const tokens = totalTokens(row.totals)
    const requests = row.totals.requests
    if (tokens <= 0 && requests <= 0) continue
    out.push(
      row.cost !== undefined
        ? { day: row.day, tokens, requests, cost: row.cost }
        : { day: row.day, tokens, requests },
    )
  }
  return out
}

function parseLocalDay(day: string): Date {
  return new Date(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)))
}

function shiftLocalDate(base: Date, deltaDays: number): Date {
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + deltaDays)
}

function quantile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)))
  return sorted[index]!
}

function classifyLevel(value: number, min: number, max: number, q1: number, q2: number, q3: number): HeatmapLevel {
  if (value <= 0) return 0
  if (max <= min) return 3
  if (value <= q1) return 1
  if (value <= q2) return 2
  if (value <= q3) return 3
  return 4
}

/**
 * Build the Monday-first multi-week grid ending at `endDay` (inclusive).
 * Quantiles are computed over the visible window's active days so color contrast
 * adapts naturally to each user's scale and to Token vs. Cost mode.
 */
export function buildHeatmapGrid(input: {
  days: readonly UsageHeatmapDay[]
  endDay: string
  weeks: number
  metric: TrendChartMetric
  from: string
  to: string
  monthLabel: (monthIndexZeroBased: number) => string
}): HeatmapGridModel {
  const { days, endDay, weeks, metric, from, to, monthLabel } = input
  const clampedWeeks = Math.max(HEATMAP_MIN_WEEKS, Math.min(HEATMAP_MAX_WEEKS, weeks))
  const byDay = new Map<string, UsageHeatmapDay>()
  for (const item of days) {
    byDay.set(item.day, item)
  }

  const endDate = parseLocalDay(endDay)
  // Monday = 0 .. Sunday = 6
  const endWeekday = (endDate.getDay() + 6) % 7
  const startDate = shiftLocalDate(endDate, -(endWeekday + (clampedWeeks - 1) * 7))

  const rawCols: (readonly ({ day: string; date: Date; entry: UsageHeatmapDay | undefined } | null)[])[] = []
  const positiveValues: number[] = []
  let activeDays = 0
  let sumTokens = 0
  let sumRequests = 0
  let sumCost = 0

  for (let col = 0; col < clampedWeeks; col += 1) {
    const column: ({ day: string; date: Date; entry: UsageHeatmapDay | undefined } | null)[] = []
    for (let row = 0; row < 7; row += 1) {
      const offset = col * 7 + row
      const date = shiftLocalDate(startDate, offset)
      if (date.getTime() > endDate.getTime()) {
        column.push(null)
        continue
      }
      const day = dayKeyOf(date)
      const entry = byDay.get(day)
      if (entry !== undefined && (entry.tokens > 0 || entry.requests > 0)) {
        activeDays += 1
        sumTokens += entry.tokens
        sumRequests += entry.requests
        sumCost += entry.cost ?? 0
        const metricVal = metric === 'cost' ? (entry.cost ?? 0) : entry.tokens
        if (metricVal > 0) positiveValues.push(metricVal)
      }
      column.push({ day, date, entry })
    }
    rawCols.push(column)
  }

  positiveValues.sort((a, b) => a - b)
  const minVal = positiveValues[0] ?? 0
  const maxVal = positiveValues[positiveValues.length - 1] ?? 0
  const q1 = quantile(positiveValues, 0.25)
  const q2 = quantile(positiveValues, 0.5)
  const q3 = quantile(positiveValues, 0.78)

  const singleSelected = from !== '' && from === to
  const rangeSelected = from !== '' && to !== '' && from < to

  const columns: (readonly (HeatmapCellData | null)[])[] = rawCols.map((col, colIndex) =>
    col.map((slot, rowIndex) => {
      if (slot === null) return null
      const entry = slot.entry
      const tokens = entry?.tokens ?? 0
      const requests = entry?.requests ?? 0
      const cost = entry?.cost
      const hasActivity = tokens > 0 || requests > 0
      const metricValue = metric === 'cost' ? (cost ?? 0) : tokens
      const level = classifyLevel(metricValue, minVal, maxVal, q1, q2, q3)
      return {
        day: slot.day,
        tokens,
        requests,
        ...(cost !== undefined ? { cost } : {}),
        level,
        hasActivity,
        isSelectedDay: singleSelected && slot.day === from,
        inRange: rangeSelected && slot.day >= from && slot.day <= to,
        colIndex,
        rowIndex,
      }
    }),
  )

  const monthLabels: string[] = []
  let lastMonth = -1
  let lastLabeledCol = -MIN_MONTH_LABEL_GAP_COLS
  for (let col = 0; col < rawCols.length; col += 1) {
    const firstSlot = rawCols[col]!.find(slot => slot !== null)
    if (firstSlot === undefined || firstSlot === null) {
      monthLabels.push('')
      continue
    }
    const month = firstSlot.date.getMonth()
    if (month !== lastMonth && col - lastLabeledCol >= MIN_MONTH_LABEL_GAP_COLS) {
      lastMonth = month
      lastLabeledCol = col
      monthLabels.push(monthLabel(month))
    } else {
      if (month !== lastMonth) lastMonth = month
      monthLabels.push('')
    }
  }

  return {
    weeks: clampedWeeks,
    endDay,
    columns,
    monthLabels,
    activeDays,
    totalTokens: sumTokens,
    totalRequests: sumRequests,
    totalCost: sumCost,
  }
}

function levelClassOf(level: HeatmapLevel, metric: TrendChartMetric): string {
  if (level === 0) return styles['lvl0'] ?? ''
  const key = metric === 'cost' ? `cost${level}` : `tok${level}`
  return styles[key as keyof typeof styles] ?? ''
}

function tooltipAlignClassOf(colIndex: number, totalCols: number): string {
  if (colIndex <= 2) return styles['tooltipLeft'] ?? ''
  if (colIndex >= totalCols - 3) return styles['tooltipRight'] ?? ''
  return styles['tooltipCenter'] ?? ''
}

/** Compact 5-step intensity scale legend for the trend card header. */
export function HeatmapLegend({
  metric,
  t,
}: {
  metric: TrendChartMetric
  t: TranslateNS<'token-usage'>
}): ReactNode {
  return (
    <div className={styles['legend']} aria-label={t('chart.heatmap.legendAria')}>
      <span>{t('chart.heatmap.less')}</span>
      {([0, 1, 2, 3, 4] as const).map(level => (
        <span
          key={level}
          className={`${styles['legendSwatch']} ${levelClassOf(level, metric)}`}
          aria-hidden="true"
        />
      ))}
      <span>{t('chart.heatmap.more')}</span>
    </div>
  )
}

export interface ActivityHeatmapProps {
  /** Multi-week active day cells (falls back to `byDay` when omitted on legacy hosts). */
  heatmapDays?: readonly UsageHeatmapDay[] | undefined
  /** Fallback filtered daily rows for legacy hosts without `heatmapDays`. */
  fallbackDays?: readonly UsageDayRow[] | undefined
  /** Inclusive right-end local day (`YYYY-MM-DD`); defaults to today. */
  endDay?: string | undefined
  metric: TrendChartMetric
  costAvailable: boolean
  view: CurrencyView
  from: string
  to: string
  compact?: boolean | undefined
  onDayClick?: ((day: string) => void) | undefined
  onActiveChange?: ((summary: TrendActiveSummary | null) => void) | undefined
  onSummaryChange?: ((summary: { weeks: number; activeDays: number }) => void) | undefined
  t: TranslateNS<'token-usage'>
}

const MONTH_KEYS = [
  'chart.heatmap.month.1',
  'chart.heatmap.month.2',
  'chart.heatmap.month.3',
  'chart.heatmap.month.4',
  'chart.heatmap.month.5',
  'chart.heatmap.month.6',
  'chart.heatmap.month.7',
  'chart.heatmap.month.8',
  'chart.heatmap.month.9',
  'chart.heatmap.month.10',
  'chart.heatmap.month.11',
  'chart.heatmap.month.12',
] as const

export function ActivityHeatmap({
  heatmapDays,
  fallbackDays,
  endDay,
  metric,
  costAvailable,
  view,
  from,
  to,
  compact = false,
  onDayClick,
  onActiveChange,
  onSummaryChange,
  t,
}: ActivityHeatmapProps): ReactNode {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const fallbackWeeks = compact ? 16 : 26
  const [weeks, setWeeks] = useState<number>(fallbackWeeks)
  const [activeDay, setActiveDay] = useState<string | null>(null)

  useEffect(() => {
    const node = rootRef.current
    if (node === null || typeof ResizeObserver === 'undefined') {
      setWeeks(fallbackWeeks)
      return
    }
    const update = (width: number): void => {
      if (width > 0) setWeeks(computeHeatmapWeeks(width, fallbackWeeks))
    }
    update(node.clientWidth)
    const observer = new ResizeObserver(entries => {
      const width = entries[0]?.contentRect.width ?? node.clientWidth
      update(width)
    })
    observer.observe(node)
    return () => { observer.disconnect() }
  }, [fallbackWeeks])

  const resolvedDays = useMemo<readonly UsageHeatmapDay[]>(
    () => heatmapDays ?? heatmapDaysFromUsageRows(fallbackDays ?? []),
    [heatmapDays, fallbackDays],
  )
  const resolvedEndDay = endDay !== undefined && DAY_KEY_RE.test(endDay)
    ? endDay
    : (DAY_KEY_RE.test(to) ? to : dayKeyOf(new Date()))
  const effectiveMetric: TrendChartMetric = metric === 'cost' && costAvailable ? 'cost' : 'tokens'

  const grid = useMemo(
    () => buildHeatmapGrid({
      days: resolvedDays,
      endDay: resolvedEndDay,
      weeks,
      metric: effectiveMetric,
      from,
      to,
      monthLabel: idx => t(MONTH_KEYS[idx] ?? 'chart.heatmap.month.1'),
    }),
    [resolvedDays, resolvedEndDay, weeks, effectiveMetric, from, to, t],
  )

  useEffect(() => {
    onSummaryChange?.({ weeks: grid.weeks, activeDays: grid.activeDays })
  }, [grid.weeks, grid.activeDays, onSummaryChange])

  useEffect(() => {
    return () => { onActiveChange?.(null) }
  }, [onActiveChange])

  const activateCell = (cell: HeatmapCellData | null): void => {
    if (cell === null) {
      setActiveDay(null)
      onActiveChange?.(null)
      return
    }
    setActiveDay(cell.day)
    if (!cell.hasActivity) {
      onActiveChange?.({
        label: cell.day,
        valueText: t('chart.heatmap.emptyDay'),
      })
      return
    }
    const valueText = effectiveMetric === 'cost' && cell.cost !== undefined
      ? formatCost(cell.cost, view)
      : formatTokens(cell.tokens)
    onActiveChange?.({
      label: cell.day,
      valueText,
      requests: cell.requests,
    })
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, cell: HeatmapCellData): void => {
    if (event.key === 'Escape') {
      activateCell(null)
      return
    }
    if ((event.key === 'Enter' || event.key === ' ') && cell.hasActivity && onDayClick !== undefined) {
      event.preventDefault()
      activateCell(null)
      onDayClick(cell.day)
    }
  }

  const weekdayLabels = [
    t('chart.heatmap.weekday.mon'),
    '',
    t('chart.heatmap.weekday.wed'),
    '',
    t('chart.heatmap.weekday.fri'),
    '',
    t('chart.heatmap.weekday.sun'),
  ] as const

  return (
    <div
      ref={rootRef}
      className={styles['root']}
      data-heatmap-weeks={String(grid.weeks)}
      data-heatmap-metric={effectiveMetric}
      aria-label={t('chart.heatmap.aria', { weeks: String(grid.weeks) })}
    >
      <div className={styles['stage']}>
        <div className={styles['matrix']}>
          <div className={styles['monthRow']} aria-hidden="true">
            {grid.monthLabels.map((label, colIndex) => (
              <span key={colIndex} className={styles['monthCell']}>{label}</span>
            ))}
          </div>
          <div className={styles['body']}>
            <div className={styles['weekdayCol']} aria-hidden="true">
              {weekdayLabels.map((label, idx) => (
                <span key={idx} className={styles['weekdayLabel']}>{label}</span>
              ))}
            </div>
            <div className={styles['weeks']} role="grid" aria-label={t('chart.heatmap.aria', { weeks: String(grid.weeks) })}>
              {grid.columns.map((column, colIndex) => (
                <div key={colIndex} className={styles['weekCol']} role="row">
                  {column.map((cell, rowIndex) => {
                    if (cell === null) {
                      return <span key={rowIndex} className={styles['cellSpacer']} aria-hidden="true" />
                    }
                    const clickable = cell.hasActivity && onDayClick !== undefined
                    const isActive = activeDay === cell.day
                    const cellClass = [
                      styles['cell'],
                      levelClassOf(cell.level, effectiveMetric),
                      clickable ? styles['cellClickable'] : '',
                      cell.isSelectedDay ? styles['selectedDay'] : (cell.inRange ? styles['inRange'] : ''),
                    ].filter(Boolean).join(' ')
                    const ariaText = cell.hasActivity
                      ? t('chart.heatmap.cellAria', {
                        day: cell.day,
                        tokens: formatTokens(cell.tokens),
                        requests: cell.requests.toLocaleString(),
                      })
                      : t('chart.heatmap.cellAriaEmpty', { day: cell.day })
                    const alignClass = tooltipAlignClassOf(colIndex, grid.columns.length)
                    const belowClass = rowIndex <= 1 ? styles['tooltipBelow'] : ''
                    return (
                      <div key={cell.day} className={styles['cellWrap']} role="gridcell">
                        <button
                          type="button"
                          className={cellClass}
                          data-heatmap-day={cell.day}
                          data-heatmap-level={String(cell.level)}
                          data-in-range={cell.inRange ? 'true' : undefined}
                          data-selected-day={cell.isSelectedDay ? 'true' : undefined}
                          aria-label={ariaText}
                          aria-disabled={clickable ? undefined : true}
                          onMouseEnter={() => activateCell(cell)}
                          onMouseLeave={() => { if (activeDay === cell.day) activateCell(null) }}
                          onFocus={() => activateCell(cell)}
                          onBlur={() => { if (activeDay === cell.day) activateCell(null) }}
                          onKeyDown={event => handleKeyDown(event, cell)}
                          onClick={() => {
                            if (clickable) {
                              activateCell(null)
                              onDayClick(cell.day)
                            }
                          }}
                        />
                        {isActive && (
                          <div
                            role="tooltip"
                            className={`${styles['tooltip']} ${alignClass} ${belowClass ?? ''}`}
                          >
                            <div className={styles['tipDay']}>{cell.day}</div>
                            {cell.hasActivity
                              ? (
                                <>
                                  <div className={styles['tipMeta']}>
                                    {formatTokens(cell.tokens)}
                                    {costAvailable && cell.cost !== undefined ? ` · ${formatCost(cell.cost, view)}` : ''}
                                    {' · '}
                                    {t('chart.tooltip.requests', { count: cell.requests.toLocaleString() })}
                                  </div>
                                  {clickable && (
                                    <div className={styles['tipHint']}>{t('chart.heatmap.drillHint')}</div>
                                  )}
                                </>
                              )
                              : <div className={styles['tipMeta']}>{t('chart.heatmap.emptyDay')}</div>}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
