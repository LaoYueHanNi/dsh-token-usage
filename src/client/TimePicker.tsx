/**
 * Themed 24-hour time picker (`HH:MM`, optionally `24:00`) replacing native
 * `<input type="time">`, whose Chromium dark-mode popup ignores plugin design
 * tokens. Uses `useFloatingOverlay` + dialog portal so the two-column hour /
 * minute popover never clips inside scrollable dialogs and consumes Escape
 * before enclosing modals.
 *
 * @module token-usage/client/TimePicker
 */

import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useFloatingOverlay } from './use-floating-overlay.ts'
import css from './TimePicker.module.css'

const HOURS_24 = Array.from({ length: 24 }, (_, i) => i)
const HOURS_WITH_END_OF_DAY = [...HOURS_24, 24]
const MINUTES_60 = Array.from({ length: 60 }, (_, i) => i)
const QUICK_MINUTES = [0, 30] as const

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function formatMinuteOfDay(minute: number): string {
  if (minute >= 1440) return '24:00'
  const clamped = ((Math.floor(minute) % 1440) + 1440) % 1440
  return `${pad2(Math.floor(clamped / 60))}:${pad2(clamped % 60)}`
}

export interface TimePickerProps {
  /** Committed minute of day (`0..1439`, or `1440` when `allowEndOfDay` is true). */
  valueMinute: number
  /** Allow selecting `24:00` (end of day). */
  allowEndOfDay?: boolean
  /** Accessible name for trigger and popover dialog. */
  ariaLabel: string
  /** Column heading for hours (e.g. `时` / `Hr`). */
  hourLabel: string
  /** Column heading for minutes (e.g. `分` / `Min`). */
  minuteLabel: string
  /** Footer close button label (e.g. `完成` / `Done`). */
  doneLabel: string
  /** Disable opening and interaction. */
  disabled?: boolean
  /** Called immediately when the user picks an hour, minute, or quick minute. */
  onChange: (nextMinute: number) => void
}

/**
 * Render a themed `HH:MM` trigger button and two-column floating time popover.
 */
export function TimePicker({
  valueMinute,
  allowEndOfDay = false,
  ariaLabel,
  hourLabel,
  minuteLabel,
  doneLabel,
  disabled = false,
  onChange,
}: TimePickerProps): ReactNode {
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const hourListRef = useRef<HTMLDivElement>(null)
  const minuteListRef = useRef<HTMLDivElement>(null)
  const hourBtnRefs = useRef<(HTMLButtonElement | null)[]>([])
  const minuteBtnRefs = useRef<(HTMLButtonElement | null)[]>([])
  const [open, setOpen] = useState(false)

  const currentHour = valueMinute >= 1440 ? (allowEndOfDay ? 24 : 0) : Math.floor(Math.max(0, valueMinute) / 60)
  const currentMinute = valueMinute >= 1440 ? 0 : Math.max(0, valueMinute) % 60
  const hours = allowEndOfDay ? HOURS_WITH_END_OF_DAY : HOURS_24

  const overlay = useFloatingOverlay({
    open,
    anchor: triggerRef,
    panelRef,
    preferredSide: 'bottom',
    align: 'start',
    gap: 6,
    margin: 10,
    estimatedWidth: 168,
    estimatedHeight: 256,
    onOutsideScroll: 'reposition',
    dismissOnOutsidePointer: true,
    restoreFocusOnDismiss: true,
    onDismiss: () => { setOpen(false) },
  })

  useEffect(() => {
    if (disabled && open) setOpen(false)
  }, [disabled, open])

  // Center the active hour and minute inside their own columns on open.
  useEffect(() => {
    if (!open) return
    const centerInScrollport = (container: HTMLDivElement | null, item: HTMLButtonElement | null | undefined): void => {
      if (container === null || item === null || item === undefined) return
      if (container.scrollHeight > container.clientHeight) {
        container.scrollTop = Math.max(0, item.offsetTop - (container.clientHeight - item.offsetHeight) / 2)
      }
    }
    centerInScrollport(hourListRef.current, hourBtnRefs.current[currentHour])
    centerInScrollport(minuteListRef.current, minuteBtnRefs.current[currentMinute])
  }, [open])

  const selectHour = (hour: number): void => {
    if (hour === 24) {
      onChange(1440)
      overlay.dismissWithFocus()
      return
    }
    const nextMin = currentHour === 24 ? 0 : currentMinute
    onChange(hour * 60 + nextMin)
  }

  const selectMinute = (minute: number): void => {
    const baseHour = currentHour === 24 ? 23 : currentHour
    onChange(baseHour * 60 + minute)
  }

  const onTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (disabled) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open) setOpen(true)
    }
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
      data-time-picker-panel="true"
    >
      <div className={css.columnsHead}>
        <span className={css.colTitle}>{hourLabel}</span>
        <span className={css.colTitle}>{minuteLabel}</span>
      </div>
      <div className={css.columns}>
        <div ref={hourListRef} className={css.column} role="listbox" aria-label={hourLabel}>
          {hours.map(h => {
            const active = h === currentHour
            return (
              <button
                key={h}
                ref={el => { hourBtnRefs.current[h] = el }}
                type="button"
                role="option"
                aria-selected={active}
                className={active ? `${css.cell} ${css.cellActive}` : css.cell}
                onClick={() => { selectHour(h) }}
              >
                {pad2(h)}
              </button>
            )
          })}
        </div>
        <div className={css.colDivider} aria-hidden="true" />
        <div ref={minuteListRef} className={css.column} role="listbox" aria-label={minuteLabel}>
          {MINUTES_60.map(m => {
            const active = m === currentMinute && currentHour < 24
            const minuteDisabled = currentHour === 24 && m !== 0
            return (
              <button
                key={m}
                ref={el => { minuteBtnRefs.current[m] = el }}
                type="button"
                role="option"
                aria-selected={active}
                disabled={minuteDisabled}
                className={active ? `${css.cell} ${css.cellActive}` : css.cell}
                onClick={() => { selectMinute(m) }}
              >
                {pad2(m)}
              </button>
            )
          })}
        </div>
      </div>
      <div className={css.footer}>
        <div className={css.quickRow}>
          {QUICK_MINUTES.map(qm => (
            <button
              key={qm}
              type="button"
              disabled={currentHour === 24 && qm !== 0}
              className={currentMinute === qm && currentHour < 24 ? `${css.quickBtn} ${css.quickBtnActive}` : css.quickBtn}
              onClick={() => { selectMinute(qm) }}
            >
              :{pad2(qm)}
            </button>
          ))}
        </div>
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
        data-time-picker-trigger="true"
        onClick={() => { setOpen(prev => !prev) }}
        onKeyDown={onTriggerKeyDown}
      >
        <span className={css.triggerText}>{formatMinuteOfDay(valueMinute)}</span>
        <svg className={css.clockIcon} viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <circle cx="7" cy="7" r="5.3" stroke="currentColor" strokeWidth="1.25" />
          <path d="M7 4.2V7.2L9 8.4" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {overlay.portalTarget !== null ? createPortal(panelNode, overlay.portalTarget) : panelNode}
    </span>
  )
}
