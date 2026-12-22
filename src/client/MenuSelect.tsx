/**
 * Menu select (browser half): the filter bar's themed dropdown — one
 * trigger button plus a menu popover. It replaces the native `<select>`,
 * whose UA-painted option list ignores every design token (the shell sets
 * no color-scheme on plugin content, so it renders unthemed), and pairs
 * with the DateRangePicker so all three filter controls share one popover
 * language.
 *
 * Keyboard follows the listbox idiom: opening (trigger click, Enter, or
 * its arrow keys) lands focus on the SELECTED option — scrolled to the
 * center like the native select — or the first one; ArrowUp/Down and
 * Home/End roam (options are tabIndex -1, so Tab skips the list);
 * Enter/Space commits the focused row; Escape closes and returns focus
 * to the trigger; committing closes and refocuses the trigger too. An
 * outside pointerdown closes without stealing focus. The option list
 * carries listbox/option semantics with the selection marked
 * (aria-selected plus a check).
 *
 * The popover interaction copies QuotaButton's pattern verbatim (click
 * toggles, document pointerdown outside closes, Escape closes); the plate
 * styling mirrors the date-range picker's panel.
 *
 * @module token-usage/client/MenuSelect
 */

import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useDropdownClamp } from './use-dropdown-clamp.ts'
import { registerOverlayEscape, useFloatingOverlay } from './use-floating-overlay.ts'
import styles from './MenuSelect.module.css'

/** One selectable entry of the menu. */
export interface MenuOption {
  value: string
  label: string
}

/** Props: the committed value, the option list, and the change lift. */
export interface MenuSelectProps {
  /** Optional DOM id on the trigger button so a form `<label htmlFor>` binds to it. */
  id?: string
  value: string
  options: readonly MenuOption[]
  /** Accessible name for the trigger and the listbox popup. */
  ariaLabel: string
  onChange: (next: string) => void
  /** Stretch variant: shrinkable, capped, ellipsized (the model menu). */
  grow?: boolean
  /** Full-width form variant: fills its parent row and aligns trigger text left. */
  fullWidth?: boolean
  /** Disable opening and interaction while preserving the current selection display. */
  disabled?: boolean
  /**
   * Portal the listbox panel into the enclosing `<dialog>` (or `document.body`)
   * with fixed viewport placement so scroll containers cannot clip options.
   */
  portal?: boolean
}

/**
 * Render the trigger + menu popover.
 * @param props - the committed value, options, name, and change lift.
 * @returns the inline wrapper holding the trigger and, while open, the list.
 */
export function MenuSelect({
  id,
  value,
  options,
  ariaLabel,
  onChange,
  grow = false,
  fullWidth = false,
  disabled = false,
  portal = false,
}: MenuSelectProps): ReactNode {
  const rootRef = useRef<HTMLSpanElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  // One ref per option row; index-aligned with the options prop.
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([])
  const [open, setOpen] = useState(false)
  const shiftX = useDropdownClamp(open && !portal, panelRef)
  const portalMinWidthRef = useRef<number | undefined>(undefined)
  // The row focus roams over (index into options); a ref, not state — the
  // DOM focus itself is the source of truth, this only remembers it for
  // Enter/Space and re-opening.
  const focusIndexRef = useRef(0)

  const close = (): void => {
    setOpen(false)
    triggerRef.current?.focus({ preventScroll: true })
  }

  const overlay = useFloatingOverlay({
    open: portal && open,
    anchor: triggerRef,
    panelRef,
    preferredSide: 'bottom',
    align: 'start',
    gap: 6,
    margin: 12,
    estimatedWidth: 200,
    estimatedHeight: Math.min(240, Math.max(44, options.length * 28 + 12)),
    constrainHeight: true,
    maxHeightCap: 240,
    onOutsideScroll: 'close',
    onResize: 'reposition',
    dismissOnOutsidePointer: true,
    restoreFocusOnDismiss: true,
    onDismiss: () => { setOpen(false) },
    layoutDeps: [options.length],
  })

  // Opening lands focus on the selected option (or the first), centered
  // in the list — native-select parity, so a long model list opens with
  // the current choice in view.
  const openMenu = (): void => {
    if (disabled) return
    if (portal && triggerRef.current !== null) {
      const width = triggerRef.current.getBoundingClientRect().width
      portalMinWidthRef.current = width > 0 ? width : undefined
    }
    const selected = options.findIndex(option => option.value === value)
    focusIndexRef.current = selected >= 0 ? selected : 0
    setOpen(true)
  }

  useEffect(() => {
    if (disabled && open) setOpen(false)
  }, [disabled, open])

  // Outside pointerdown / Escape close — register on the shared LIFO Escape
  // stack so Escape never leaks to an enclosing dialog. The outside path
  // does NOT steal focus (the user is already interacting elsewhere); Escape
  // refocuses the trigger. Portal mode delegates both handlers to
  // `useFloatingOverlay` to avoid duplicate listeners.
  useEffect(() => {
    if (!open || portal) return
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && rootRef.current?.contains(event.target) === true) return
      setOpen(false)
    }
    const unregisterEscape = registerOverlayEscape({
      panelRef,
      onEscape: close,
    })
    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      unregisterEscape()
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [open, portal])

  // After the panel renders: focus the remembered row without scrolling the
  // page, then center it ONLY inside the panel's own scrollport (calling
  // `scrollIntoView` would bubble up and jump enclosing settings scroll containers).
  useEffect(() => {
    if (!open) return
    const button = optionRefs.current[focusIndexRef.current]
    if (button === undefined || button === null) return
    button.focus({ preventScroll: true })
    const panel = panelRef.current
    if (panel !== null && panel.scrollHeight > panel.clientHeight) {
      panel.scrollTop = Math.max(0, button.offsetTop - (panel.clientHeight - button.offsetHeight) / 2)
    }
  }, [open])

  const commit = (index: number): void => {
    const option = options[index]
    if (option === undefined) return
    close()
    onChange(option.value)
  }

  const moveFocus = (index: number): void => {
    const next = Math.max(0, Math.min(options.length - 1, index))
    focusIndexRef.current = next
    // A plain focus: the browser scrolls the newly focused row into view
    // with minimal movement, which is what roaming wants.
    optionRefs.current[next]?.focus()
  }

  // Roving keys on the panel (events bubble from the option buttons).
  // Enter/Space are handled here with preventDefault so the UA does not
  // synthesize a second click on the focused button.
  const onPanelKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      moveFocus(focusIndexRef.current + 1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      moveFocus(focusIndexRef.current - 1)
    } else if (event.key === 'Home') {
      event.preventDefault()
      moveFocus(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      moveFocus(options.length - 1)
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      commit(focusIndexRef.current)
    }
  }

  // The trigger's arrow keys open the menu too (Enter/Space come for free
  // as button clicks).
  const onTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (disabled) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open) openMenu()
    }
  }

  const selected = options.find(option => option.value === value)
  const wrapperClass = [styles['wrapper'], fullWidth ? styles['fullWidth'] : ''].join(' ').trim()
  const triggerClass = [
    styles['trigger'],
    grow === true ? styles['grow'] : '',
    fullWidth ? styles['triggerFullWidth'] : '',
  ].join(' ').trim()
  const panelClass = [
    styles['panel'],
    fullWidth ? styles['panelFullWidth'] : '',
    portal ? styles['panelPortal'] : '',
  ].join(' ').trim()

  const panelNode = open
    ? (
      <div
        ref={panelRef}
        className={panelClass}
        style={portal
          ? {
            left: `${overlay.left}px`,
            top: `${overlay.top}px`,
            ...(overlay.maxHeight !== undefined ? { maxHeight: `${overlay.maxHeight}px` } : {}),
            ...(portalMinWidthRef.current !== undefined ? { minWidth: `${portalMinWidthRef.current}px` } : {}),
            maxWidth: 'calc(100vw - 24px)',
          }
          : (shiftX !== 0 ? { transform: `translateX(${String(shiftX)}px)` } : undefined)}
        role="listbox"
        aria-label={ariaLabel}
        onKeyDown={onPanelKeyDown}
      >
        {options.map((option, index) => {
          const isSelected = option.value === value
          const optionClass = [styles['option'], isSelected ? styles['optionSelected'] : ''].join(' ').trim()
          return (
            <button
              key={option.value}
              type="button"
              role="option"
              // Roving focus: only code moves focus into the list, so
              // the rows stay out of the Tab ring.
              tabIndex={-1}
              ref={element => { optionRefs.current[index] = element }}
              className={optionClass}
              aria-selected={isSelected}
              onClick={() => { commit(index) }}
            >
              <span className={styles['optionLabel']}>{option.label}</span>
              {isSelected ? <span className={styles['check']} aria-hidden="true">✓</span> : null}
            </button>
          )
        })}
      </div>
    )
    : null

  return (
    <span ref={rootRef} className={wrapperClass}>
      <button
        id={id}
        type="button"
        ref={triggerRef}
        className={triggerClass}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-haspopup="listbox"
        onClick={() => { (open ? close() : openMenu()) }}
        onKeyDown={onTriggerKeyDown}
      >
        {selected?.label ?? value}
      </button>
      {portal
        ? (panelNode !== null && overlay.portalTarget !== null ? createPortal(panelNode, overlay.portalTarget) : null)
        : panelNode}
    </span>
  )
}
