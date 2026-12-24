/**
 * Shared compact hover/focus hint card (body-portaled, theme-aware).
 *
 * Replaces the host `Tooltip` bubble for the plugin's request-pool, stat-card,
 * provider-row, stale-tool, association-badge, and quota-trigger explanations
 * so every hover hint shares one rounded card language with the richer
 * `FailureHint` / `PeakCostPill` / methodology cards. The trigger element is
 * cloned rather than wrapped, keeping existing row/cell layouts untouched; it
 * receives keyboard focus, hover/focus handlers, and `aria-describedby` while
 * open. Multi-line labels preserve their newlines and indentation.
 *
 * @module token-usage/client/HoverHint
 */

import { cloneElement, isValidElement, useCallback, useEffect, useId, useRef, useState } from 'react'
import type { FocusEvent, MouseEvent, ReactElement, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useFloatingOverlay } from './use-floating-overlay.ts'
import styles from './HoverHint.module.css'

/** Accent tone of the hint card (dot + faint top-left wash). */
export type HoverHintTone = 'neutral' | 'amber' | 'error'

export interface HoverHintProps {
  /** Hint copy; newlines and leading indentation are rendered verbatim. */
  label: string
  /** Single trigger element cloned to own the hover/focus handlers. */
  children: ReactNode
  /** Preferred side; flips automatically when the viewport lacks room. */
  side?: 'top' | 'bottom' | undefined
  /** Horizontal alignment relative to the trigger (default `'center'`). */
  align?: 'center' | 'start' | undefined
  /** Accent tone (default `'neutral'`). */
  tone?: HoverHintTone | undefined
  /** Optional cap (px) for wider copy such as paths; viewport-clamped. */
  maxWidth?: number | undefined
  /** Keep short single-line copy on one line; only the viewport caps width. */
  nowrap?: boolean | undefined
  /** Suppress the card (e.g. while an adjacent dialog is open). */
  disabled?: boolean | undefined
}

function invokeHandler(handler: unknown, event: unknown): void {
  if (typeof handler === 'function') {
    (handler as (event: unknown) => void)(event)
  }
}

/**
 * Render one trigger element with a body-portaled hover/focus hint card.
 * Hover leave / blur closes immediately (read-only copy, no interactive
 * content inside the card); Escape, outside scroll, and resize close through
 * the shared floating-overlay lifecycle.
 */
export function HoverHint({
  label,
  children,
  side = 'top',
  align = 'center',
  tone = 'neutral',
  maxWidth,
  nowrap = false,
  disabled = false,
}: HoverHintProps): ReactNode {
  const anchorRef = useRef<HTMLElement | null>(null)
  const bubbleRef = useRef<HTMLDivElement | null>(null)
  const hovered = useRef(false)
  const focused = useRef(false)
  const id = useId()
  const [open, setOpen] = useState(false)
  const visible = open && !disabled && label !== ''

  useEffect(() => {
    if (disabled || label === '') {
      hovered.current = false
      focused.current = false
      setOpen(false)
    }
  }, [disabled, label])

  const dismiss = useCallback(() => {
    hovered.current = false
    focused.current = false
    setOpen(false)
  }, [])

  const overlay = useFloatingOverlay({
    open: visible,
    anchor: anchorRef,
    panelRef: bubbleRef,
    preferredSide: side,
    align,
    gap: 8,
    margin: 12,
    estimatedWidth: Math.min(maxWidth ?? 300, 360),
    estimatedHeight: 44,
    constrainHeight: true,
    maxHeightCap: 320,
    onOutsideScroll: 'close',
    onResize: 'close',
    onDismiss: dismiss,
    layoutDeps: [label],
  })

  if (!isValidElement(children)) return children
  const child = children as ReactElement<Record<string, unknown>>
  const childProps = child.props
  const existingTabIndex = typeof childProps['tabIndex'] === 'number' ? childProps['tabIndex'] : 0
  const existingDescribedBy = typeof childProps['aria-describedby'] === 'string' && childProps['aria-describedby'] !== ''
    ? childProps['aria-describedby']
    : undefined
  const describedBy = visible
    ? (existingDescribedBy !== undefined ? `${existingDescribedBy} ${id}` : id)
    : existingDescribedBy

  const trigger = cloneElement(child, {
    ref: anchorRef,
    tabIndex: existingTabIndex,
    'aria-describedby': describedBy,
    onMouseEnter: (event: MouseEvent<HTMLElement>) => {
      invokeHandler(childProps['onMouseEnter'], event)
      if (disabled || label === '') return
      hovered.current = true
      setOpen(true)
    },
    onMouseLeave: (event: MouseEvent<HTMLElement>) => {
      hovered.current = false
      if (!focused.current) setOpen(false)
      invokeHandler(childProps['onMouseLeave'], event)
    },
    onFocus: (event: FocusEvent<HTMLElement>) => {
      invokeHandler(childProps['onFocus'], event)
      if (disabled || label === '') return
      focused.current = true
      setOpen(true)
    },
    onBlur: (event: FocusEvent<HTMLElement>) => {
      focused.current = false
      if (!hovered.current) setOpen(false)
      invokeHandler(childProps['onBlur'], event)
    },
  })

  return (
    <>
      {trigger}
      {visible && overlay.portalTarget !== null
        ? createPortal(
            <div
              ref={bubbleRef}
              id={id}
              role="tooltip"
              data-side={overlay.side}
              data-tone={tone}
              className={styles['popover']}
              style={{
                left: `${overlay.left}px`,
                top: `${overlay.top}px`,
                ...(overlay.maxHeight !== undefined ? { maxHeight: `${overlay.maxHeight}px` } : {}),
                ...(nowrap
                  ? { maxWidth: 'calc(100vw - 24px)', whiteSpace: 'nowrap', overflowWrap: 'normal' }
                  : maxWidth !== undefined
                    ? { maxWidth: `min(${maxWidth}px, calc(100vw - 24px))` }
                    : {}),
              }}
            >
              {label}
            </div>,
            overlay.portalTarget,
          )
        : null}
    </>
  )
}
