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

import { useEffect, useId, useMemo, useRef, useState } from 'react'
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
  /** Compact trigger matching the small filter chips (11px text, chip height). */
  compact?: boolean
  /** Full-width form variant: fills its parent row and aligns trigger text left. */
  fullWidth?: boolean
  /** Disable opening and interaction while preserving the current selection display. */
  disabled?: boolean
  /**
   * Portal the listbox panel into the enclosing `<dialog>` (or `document.body`)
   * with fixed viewport placement so scroll containers cannot clip options.
   */
  portal?: boolean
  /** Show a sticky search input at the top of the popover to filter options. */
  searchable?: boolean
  /** Placeholder copy for the search input when `searchable` is true. */
  searchPlaceholder?: string
  /** Empty-state text when search matches no regular options. */
  emptyText?: string
  /** Option values kept pinned below a divider even when filtered out (e.g. manual entry). */
  pinnedBottomValues?: readonly string[]
  /** Accessible label for the search clear button when `searchable` is true. */
  clearSearchLabel?: string
  /** Portal and position the panel with `useFloatingOverlay` to escape scrollable containers. */
  floating?: boolean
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
  compact = false,
  fullWidth = false,
  disabled = false,
  portal = false,
  searchable = false,
  searchPlaceholder,
  emptyText,
  pinnedBottomValues,
  clearSearchLabel,
  floating = false,
}: MenuSelectProps): ReactNode {
  const baseId = useId()
  const listboxId = `${baseId}-listbox`
  const optionIdOf = (index: number): string => `${baseId}-opt-${String(index)}`
  const rootRef = useRef<HTMLSpanElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  // One ref per rendered option row; index-aligned with visibleOptions.
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([])
  const [open, setOpen] = useState(false)
  const usePortal = portal || floating
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const [triggerWidth, setTriggerWidth] = useState<number | undefined>(undefined)

  const pinnedSet = useMemo(() => new Set(pinnedBottomValues ?? []), [pinnedBottomValues])
  const { regularOptions, pinnedOptions, visibleOptions } = useMemo(() => {
    const q = searchable ? query.trim().toLowerCase() : ''
    const regular: MenuOption[] = []
    const pinned: MenuOption[] = []
    for (const option of options) {
      if (pinnedSet.has(option.value)) {
        pinned.push(option)
        continue
      }
      // Skip internal NUL-prefixed sentinel values (e.g. `\u0000untitled`) so
      // searching English tokens never matches localized labels unexpectedly.
      const searchableValue = option.value.startsWith('\u0000') ? '' : option.value.toLowerCase()
      if (q === '' || option.label.toLowerCase().includes(q) || searchableValue.includes(q)) {
        regular.push(option)
      }
    }
    return {
      regularOptions: regular,
      pinnedOptions: pinned,
      visibleOptions: [...regular, ...pinned],
    }
  }, [options, pinnedSet, query, searchable])

  const shiftX = useDropdownClamp(open && !usePortal, panelRef)
  const floatingOverlay = useFloatingOverlay({
    open: open && usePortal,
    anchor: triggerRef,
    panelRef,
    preferredSide: 'bottom',
    align: 'start',
    gap: 6,
    margin: 10,
    estimatedWidth: triggerWidth ?? 220,
    estimatedHeight: searchable ? 260 : 220,
    constrainHeight: true,
    maxHeightCap: searchable ? 280 : 240,
    onOutsideScroll: floating ? 'reposition' : 'close',
    onResize: 'reposition',
    dismissOnOutsidePointer: true,
    restoreFocusOnDismiss: true,
    onDismiss: () => {
      setOpen(false)
      setQuery('')
    },
    layoutDeps: [visibleOptions.length, query, triggerWidth],
  })

  // The row focus roams over (index into visibleOptions); a ref, not state — the
  // DOM focus itself is the source of truth in non-searchable mode.
  const focusIndexRef = useRef(0)

  const close = (): void => {
    setOpen(false)
    setQuery('')
    triggerRef.current?.focus({ preventScroll: true })
  }

  // Opening lands focus on the selected option (or the first), centered
  // in the list — native-select parity, so a long model list opens with
  // the current choice in view.
  const openMenu = (): void => {
    if (disabled) return
    if (usePortal && triggerRef.current !== null) {
      const w = triggerRef.current.getBoundingClientRect().width
      if (w > 0) setTriggerWidth(Math.round(w))
    }
    setQuery('')
    const initialList = [
      ...options.filter(option => !pinnedSet.has(option.value)),
      ...options.filter(option => pinnedSet.has(option.value)),
    ]
    const selected = initialList.findIndex(option => option.value === value)
    const idx = selected >= 0 ? selected : 0
    focusIndexRef.current = idx
    setActiveIndex(idx)
    setOpen(true)
  }

  useEffect(() => {
    if (disabled && open) {
      setOpen(false)
      setQuery('')
    }
  }, [disabled, open])

  // Keep activeIndex in bounds as search narrows or widens the visible options.
  useEffect(() => {
    if (!open || !searchable) return
    if (visibleOptions.length === 0) {
      setActiveIndex(-1)
      return
    }
    const selected = query.trim() === ''
      ? visibleOptions.findIndex(option => option.value === value)
      : -1
    const next = selected >= 0 ? selected : 0
    focusIndexRef.current = next
    setActiveIndex(next)
  }, [open, searchable, query, visibleOptions, value])

  // Non-portal outside pointerdown / Escape close — portal/floating mode
  // delegates both directly to `useFloatingOverlay`.
  useEffect(() => {
    if (!open || usePortal) return
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && rootRef.current?.contains(event.target) === true) return
      setOpen(false)
      setQuery('')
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
  }, [open, usePortal])

  // After the panel renders: focus search input (when searchable) or focus
  // the remembered row, and center the selected row ONLY inside the list's
  // own scrollport (never calling `scrollIntoView`).
  useEffect(() => {
    if (!open) return
    const scrollContainer = listRef.current ?? panelRef.current
    const button = optionRefs.current[focusIndexRef.current]
    if (searchable) {
      searchInputRef.current?.focus({ preventScroll: true })
    } else if (button !== undefined && button !== null) {
      button.focus({ preventScroll: true })
    }
    if (button !== undefined && button !== null && scrollContainer !== null && scrollContainer.scrollHeight > scrollContainer.clientHeight) {
      scrollContainer.scrollTop = Math.max(0, button.offsetTop - (scrollContainer.clientHeight - button.offsetHeight) / 2)
    }
  }, [open, searchable])

  const commitOption = (option: MenuOption | undefined): void => {
    if (option === undefined) return
    close()
    onChange(option.value)
  }

  const commit = (index: number): void => {
    commitOption(visibleOptions[index])
  }

  const scrollRowIntoList = (index: number): void => {
    const scrollContainer = listRef.current ?? panelRef.current
    const button = optionRefs.current[index]
    if (scrollContainer === null || button === undefined || button === null) return
    const top = button.offsetTop
    const bottom = top + button.offsetHeight
    if (top < scrollContainer.scrollTop) {
      scrollContainer.scrollTop = top
    } else if (bottom > scrollContainer.scrollTop + scrollContainer.clientHeight) {
      scrollContainer.scrollTop = bottom - scrollContainer.clientHeight
    }
  }

  const moveFocus = (index: number): void => {
    if (visibleOptions.length === 0) return
    const next = Math.max(0, Math.min(visibleOptions.length - 1, index))
    focusIndexRef.current = next
    if (searchable) {
      setActiveIndex(next)
      scrollRowIntoList(next)
      return
    }
    // A plain focus: the browser scrolls the newly focused row into view
    // with minimal movement, which is what roaming wants.
    optionRefs.current[next]?.focus()
  }

  // Roving keys on the panel (events bubble from the search box or option buttons).
  const onPanelKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      moveFocus((searchable ? activeIndex : focusIndexRef.current) + 1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      moveFocus((searchable ? activeIndex : focusIndexRef.current) - 1)
    } else if (event.key === 'Home' && (!searchable || event.target !== searchInputRef.current)) {
      event.preventDefault()
      moveFocus(0)
    } else if (event.key === 'End' && (!searchable || event.target !== searchInputRef.current)) {
      event.preventDefault()
      moveFocus(visibleOptions.length - 1)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      commit(searchable ? activeIndex : focusIndexRef.current)
    } else if (event.key === ' ' && !searchable) {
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
    compact ? styles['triggerCompact'] : '',
    fullWidth ? styles['triggerFullWidth'] : '',
  ].join(' ').trim()
  const panelClass = [
    styles['panel'],
    fullWidth ? styles['panelFullWidth'] : '',
    searchable ? styles['panelSearchable'] : '',
    portal ? styles['panelPortal'] : '',
    floating ? styles['panelFloating'] : '',
  ].join(' ').trim()

  const panelStyle = usePortal
    ? {
        position: 'fixed' as const,
        left: `${String(floatingOverlay.left)}px`,
        top: `${String(floatingOverlay.top)}px`,
        ...(triggerWidth !== undefined ? { minWidth: `${String(triggerWidth)}px` } : {}),
        ...(floatingOverlay.maxHeight !== undefined ? { maxHeight: `${String(floatingOverlay.maxHeight)}px` } : {}),
      }
    : (shiftX !== 0 ? { transform: `translateX(${String(shiftX)}px)` } : undefined)

  optionRefs.current.length = visibleOptions.length

  const renderOptionRow = (option: MenuOption, index: number): ReactNode => {
    const isSelected = option.value === value
    const isActive = searchable && index === activeIndex
    const optionClass = [
      styles['option'],
      isSelected ? styles['optionSelected'] : '',
      isActive ? styles['optionActive'] : '',
    ].join(' ').trim()
    return (
      <button
        key={option.value}
        id={optionIdOf(index)}
        type="button"
        role="option"
        // Roving focus: only code moves focus into the list, so
        // the rows stay out of the Tab ring.
        tabIndex={-1}
        ref={element => { optionRefs.current[index] = element }}
        className={optionClass}
        aria-selected={isSelected}
        onMouseEnter={() => {
          if (searchable) {
            focusIndexRef.current = index
            setActiveIndex(index)
          }
        }}
        onClick={() => { commitOption(option) }}
      >
        <span className={styles['optionLabel']}>{option.label}</span>
        {isSelected ? <span className={styles['check']} aria-hidden="true">✓</span> : null}
      </button>
    )
  }

  const panelNode = open ? (
    <div
      ref={panelRef}
      className={panelClass}
      style={panelStyle}
      role={searchable ? undefined : 'listbox'}
      aria-label={searchable ? undefined : ariaLabel}
      onKeyDown={onPanelKeyDown}
    >
      {searchable ? (
        <>
          <div className={styles['searchBar']}>
            <svg className={styles['searchIcon']} viewBox="0 0 14 14" fill="none" aria-hidden="true">
              <circle cx="6.2" cy="6.2" r="4.2" stroke="currentColor" strokeWidth="1.35" />
              <path d="M9.5 9.5L12.3 12.3" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
            </svg>
            <input
              ref={searchInputRef}
              type="text"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={open}
              aria-controls={listboxId}
              aria-activedescendant={activeIndex >= 0 && activeIndex < visibleOptions.length ? optionIdOf(activeIndex) : undefined}
              className={styles['searchInput']}
              value={query}
              placeholder={searchPlaceholder ?? ''}
              aria-label={searchPlaceholder ?? ariaLabel}
              onChange={event => { setQuery(event.target.value) }}
            />
            {query !== '' ? (
              <button
                type="button"
                className={styles['searchClear']}
                aria-label={clearSearchLabel ?? 'Clear search'}
                onClick={() => {
                  setQuery('')
                  searchInputRef.current?.focus({ preventScroll: true })
                }}
              >
                ×
              </button>
            ) : null}
          </div>
          <div
            ref={listRef}
            id={listboxId}
            className={styles['optionsList']}
            role="listbox"
            aria-label={ariaLabel}
          >
            {regularOptions.length === 0 ? (
              <div className={styles['emptyState']}>{emptyText ?? 'No matches'}</div>
            ) : (
              regularOptions.map((option, idx) => renderOptionRow(option, idx))
            )}
            {pinnedOptions.length > 0 ? (
              <>
                <div className={styles['pinnedDivider']} aria-hidden="true" />
                {pinnedOptions.map((option, idx) => renderOptionRow(option, regularOptions.length + idx))}
              </>
            ) : null}
          </div>
        </>
      ) : (
        visibleOptions.map((option, index) => renderOptionRow(option, index))
      )}
    </div>
  ) : null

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
      {usePortal && floatingOverlay.portalTarget !== null
        ? (panelNode !== null ? createPortal(panelNode, floatingOverlay.portalTarget) : null)
        : panelNode}
    </span>
  )
}
