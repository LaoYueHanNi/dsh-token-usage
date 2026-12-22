/**
 * Themed multi-date off-peak calendar popover replacing native `<input type="date">`.
 * Reuses `DateRangePicker.module.css` calendar grid tokens and `./day.ts` month
 * math, rendered through `useFloatingOverlay` + dialog portal so it flips upward
 * cleanly near the bottom of `PeakRulesDialog` without clipping.
 *
 * @module token-usage/client/OffDayPicker
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { dayKeyOf, monthGrid, monthViewOf, shiftMonth } from './day.ts'
import type { MonthView } from './day.ts'
import { useFloatingOverlay } from './use-floating-overlay.ts'
import calStyles from './DateRangePicker.module.css'
import css from './OffDayPicker.module.css'

const WEEKDAY_KEYS = [
  'calendar.weekday.0', 'calendar.weekday.1', 'calendar.weekday.2', 'calendar.weekday.3',
  'calendar.weekday.4', 'calendar.weekday.5', 'calendar.weekday.6',
] as const

export interface OffDayPickerProps {
  /** Currently selected off-peak `YYYY-MM-DD` day keys. */
  selectedDays: readonly string[]
  /** Toggle one day in or out of the off-peak list. */
  onToggleDay: (day: string) => void
  /** Button copy shown on the trigger. */
  triggerLabel: string
  /** Accessible name for trigger and popover calendar. */
  ariaLabel: string
  /** Footer button label jumping back to today's month. */
  todayLabel: string
  /** Footer button label closing the calendar. */
  doneLabel: string
  /** Disable opening and interaction. */
  disabled?: boolean
  /** Localized translator for calendar weekday and month labels. */
  t: TranslateNS<'token-usage'>
}

/**
 * Render a themed trigger button + floating calendar popover where clicking
 * any date toggles it in the off-peak list.
 */
export function OffDayPicker({
  selectedDays,
  onToggleDay,
  triggerLabel,
  ariaLabel,
  todayLabel,
  doneLabel,
  disabled = false,
  t,
}: OffDayPickerProps): ReactNode {
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const today = dayKeyOf(new Date())
  const [view, setView] = useState<MonthView>(() => monthViewOf(selectedDays[selectedDays.length - 1] ?? today))
  const selectedSet = useMemo(() => new Set(selectedDays), [selectedDays])

  const overlay = useFloatingOverlay({
    open,
    anchor: triggerRef,
    panelRef,
    preferredSide: 'top',
    align: 'start',
    gap: 6,
    margin: 10,
    estimatedWidth: 266,
    estimatedHeight: 268,
    onOutsideScroll: 'reposition',
    dismissOnOutsidePointer: true,
    restoreFocusOnDismiss: true,
    onDismiss: () => { setOpen(false) },
    layoutDeps: [view.year, view.month],
  })

  useEffect(() => {
    if (disabled && open) setOpen(false)
  }, [disabled, open])

  const openCalendar = (): void => {
    if (disabled) return
    const latest = selectedDays[selectedDays.length - 1]
    setView(monthViewOf(latest ?? today))
    setOpen(true)
  }

  const panelNode = open ? (
    <div
      ref={panelRef}
      className={css.panel}
      style={{
        left: `${String(overlay.left)}px`,
        top: `${String(overlay.top)}px`,
      }}
      role="dialog"
      aria-label={ariaLabel}
      data-off-day-picker-panel="true"
    >
      <div className={calStyles['head']}>
        <button
          type="button"
          className={calStyles['nav']}
          aria-label={t('calendar.prevMonth')}
          onClick={() => { setView(shiftMonth(view, -1)) }}
        >
          ‹
        </button>
        <span className={calStyles['monthTitle']}>
          {t('calendar.monthTitle', { year: String(view.year), month: String(view.month + 1) })}
        </span>
        <button
          type="button"
          className={calStyles['nav']}
          aria-label={t('calendar.nextMonth')}
          onClick={() => { setView(shiftMonth(view, 1)) }}
        >
          ›
        </button>
      </div>
      <div className={calStyles['weekdays']}>
        {WEEKDAY_KEYS.map(key => <span key={key} className={calStyles['weekday']}>{t(key)}</span>)}
      </div>
      <div className={calStyles['grid']}>
        {monthGrid(view).map(cell => {
          if (!cell.inMonth) {
            return <span key={`blank-${cell.day}`} className={calStyles['blank']} aria-hidden="true" />
          }
          const picked = selectedSet.has(cell.day)
          const classes = [calStyles['day']]
          if (picked) classes.push(css.dayPicked)
          if (cell.day === today) classes.push(calStyles['dayToday'])
          return (
            <button
              key={cell.day}
              type="button"
              className={classes.join(' ')}
              aria-label={cell.day}
              aria-pressed={picked}
              aria-current={cell.day === today ? 'date' : undefined}
              onClick={() => { onToggleDay(cell.day) }}
            >
              {Number(cell.day.slice(8))}
            </button>
          )
        })}
      </div>
      <div className={css.foot}>
        <button
          type="button"
          className={calStyles['clear']}
          onClick={() => { setView(monthViewOf(today)) }}
        >
          {todayLabel}
        </button>
        <button
          type="button"
          className={css.doneBtn}
          onClick={() => { overlay.dismissWithFocus() }}
        >
          {doneLabel}
        </button>
      </div>
    </div>
  ) : null

  return (
    <span className={css.wrapper}>
      <button
        ref={triggerRef}
        type="button"
        className={css.trigger}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-haspopup="dialog"
        data-off-day-picker-trigger="true"
        onClick={() => { (open ? setOpen(false) : openCalendar()) }}
      >
        <svg className={css.calendarIcon} viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <rect x="1.6" y="2.6" width="10.8" height="9.6" rx="1.8" stroke="currentColor" strokeWidth="1.2" />
          <path d="M1.8 5.6H12.2M4.4 1.5V3.4M9.6 1.5V3.4" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
        <span>{triggerLabel}</span>
      </button>
      {overlay.portalTarget !== null ? createPortal(panelNode, overlay.portalTarget) : panelNode}
    </span>
  )
}
