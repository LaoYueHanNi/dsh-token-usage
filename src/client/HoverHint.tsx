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

import { cloneElement, isValidElement, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { FocusEvent, MouseEvent, ReactElement, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useFloatingOverlay } from './use-floating-overlay.ts'
import styles from './HoverHint.module.css'

/** Accent tone of the hint card (dot + faint top-left wash). */
export type HoverHintTone = 'neutral' | 'amber' | 'error'

export interface HoverHintProps {
  /** Hint copy; newlines and leading indentation are rendered verbatim. */
  label?: string | undefined
  /** Optional rich structured content; replaces `label` and suppresses the default bullet dot. */
  content?: ReactNode | undefined
  /** Single trigger element cloned to own the hover/focus handlers. */
  children: ReactNode
  /** Preferred side; flips automatically when the viewport lacks room. */
  side?: 'top' | 'bottom' | 'right' | undefined
  /** Horizontal alignment relative to the trigger (default `'center'`). */
  align?: 'center' | 'start' | undefined
  /** Accent tone (default `'neutral'`). */
  tone?: HoverHintTone | undefined
  /** Optional cap (px) for wider copy such as paths; viewport-clamped. */
  maxWidth?: number | undefined
  /** Optional floor (px) when `matchAnchorWidth` is enabled. */
  minWidth?: number | undefined
  /** Match the popover's outer width to the trigger element (clamped by `minWidth`/`maxWidth`). */
  matchAnchorWidth?: boolean | undefined
  /** Keep short single-line copy on one line; only the viewport caps width. */
  nowrap?: boolean | undefined
  /** Allow hovering/clicking inside the popover with a short bridge delay across the gap. */
  interactive?: boolean | undefined
  /** Only open when the trigger element is horizontally truncated (`scrollWidth > clientWidth`). */
  onlyWhenTruncated?: boolean | undefined
  /** Suppress the card (e.g. while an adjacent dialog is open). */
  disabled?: boolean | undefined
}

const NATIVE_FOCUSABLE_TAGS = new Set(['button', 'a', 'input', 'select', 'textarea', 'summary'])

const INTERACTIVE_CLOSE_DELAY_MS = 150

function invokeHandler(handler: unknown, event: unknown): void {
  if (typeof handler === 'function') {
    (handler as (event: unknown) => void)(event)
  }
}

/** True when the element received visible keyboard focus (`:focus-visible`).
 * Falls back to `true` in environments where the selector is unsupported. */
function isFocusVisible(el: HTMLElement): boolean {
  try {
    return el.matches(':focus-visible')
  } catch {
    return true
  }
}

/**
 * Render one trigger element with a body-portaled hover/focus hint card.
 * Hover leave / blur closes immediately (read-only copy, no interactive
 * content inside the card); Escape, outside scroll, and resize close through
 * the shared floating-overlay lifecycle.
 */
export function HoverHint({
  label = '',
  content,
  children,
  side = 'top',
  align = 'center',
  tone = 'neutral',
  maxWidth,
  minWidth,
  matchAnchorWidth = false,
  nowrap = false,
  interactive = false,
  onlyWhenTruncated = false,
  disabled = false,
}: HoverHintProps): ReactNode {
  const anchorRef = useRef<HTMLElement | null>(null)
  const bubbleRef = useRef<HTMLDivElement | null>(null)
  const hovered = useRef(false)
  const popoverHovered = useRef(false)
  const focused = useRef(false)
  const popoverFocused = useRef(false)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const id = useId()
  const [open, setOpen] = useState(false)
  const hasRichContent = content !== undefined && content !== null && content !== false
  const hasBody = hasRichContent || label !== ''
  const visible = open && !disabled && hasBody

  const cancelClose = useCallback(() => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }, [])

  const scheduleClose = useCallback(() => {
    cancelClose()
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null
      if (!hovered.current && !popoverHovered.current && !focused.current && !popoverFocused.current) {
        setOpen(false)
      }
    }, INTERACTIVE_CLOSE_DELAY_MS)
  }, [cancelClose])

  useEffect(() => cancelClose, [cancelClose])

  useEffect(() => {
    if (disabled || !hasBody) {
      cancelClose()
      hovered.current = false
      popoverHovered.current = false
      focused.current = false
      popoverFocused.current = false
      setOpen(false)
    }
  }, [disabled, hasBody, cancelClose])

  const dismiss = useCallback(() => {
    cancelClose()
    hovered.current = false
    popoverHovered.current = false
    focused.current = false
    popoverFocused.current = false
    setOpen(false)
  }, [cancelClose])

  const [anchorWidth, setAnchorWidth] = useState(0)
  useLayoutEffect(() => {
    if (!visible || !matchAnchorWidth) return
    const el = anchorRef.current
    if (el === null) return

    const syncWidth = (): void => {
      const next = Math.round(el.getBoundingClientRect().width)
      if (next > 0) {
        setAnchorWidth(prev => (prev === next ? prev : next))
      }
    }

    syncWidth()

    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(syncWidth)
    observer.observe(el)
    return () => {
      observer.disconnect()
    }
  }, [visible, matchAnchorWidth])

  const matchedWidth = matchAnchorWidth && anchorWidth > 0
    ? Math.min(maxWidth ?? 520, Math.max(minWidth ?? 160, anchorWidth))
    : undefined

  const overlay = useFloatingOverlay({
    open: visible,
    anchor: anchorRef,
    panelRef: bubbleRef,
    preferredSide: side,
    align,
    gap: 8,
    margin: matchAnchorWidth ? 8 : 12,
    estimatedWidth: matchedWidth ?? Math.min(maxWidth ?? 300, 360),
    estimatedHeight: hasRichContent ? 220 : 44,
    constrainHeight: true,
    maxHeightCap: 380,
    onOutsideScroll: 'close',
    onResize: 'close',
    dismissOnOutsidePointer: true,
    onDismiss: dismiss,
    layoutDeps: [label, hasRichContent, matchedWidth],
  })

  if (!isValidElement(children)) return children
  const child = children as ReactElement<Record<string, unknown>>
  const childProps = child.props
  const childTag = typeof child.type === 'string' ? child.type : ''
  const skipInjectTabIndex = onlyWhenTruncated && !NATIVE_FOCUSABLE_TAGS.has(childTag)
  const existingTabIndex = typeof childProps['tabIndex'] === 'number'
    ? childProps['tabIndex']
    : (skipInjectTabIndex ? undefined : 0)
  const existingDescribedBy = typeof childProps['aria-describedby'] === 'string' && childProps['aria-describedby'] !== ''
    ? childProps['aria-describedby']
    : undefined
  const describedBy = visible
    ? (existingDescribedBy !== undefined ? `${existingDescribedBy} ${id}` : id)
    : existingDescribedBy

  const trigger = cloneElement(child, {
    ref: anchorRef,
    ...(existingTabIndex !== undefined ? { tabIndex: existingTabIndex } : {}),
    'aria-describedby': describedBy,
    onMouseEnter: (event: MouseEvent<HTMLElement>) => {
      invokeHandler(childProps['onMouseEnter'], event)
      if (disabled || !hasBody) return
      if (onlyWhenTruncated && event.currentTarget.scrollWidth <= event.currentTarget.clientWidth) return
      cancelClose()
      hovered.current = true
      setOpen(true)
    },
    onMouseLeave: (event: MouseEvent<HTMLElement>) => {
      hovered.current = false
      if (interactive) {
        scheduleClose()
      } else if (!focused.current) {
        setOpen(false)
      }
      invokeHandler(childProps['onMouseLeave'], event)
    },
    onFocus: (event: FocusEvent<HTMLElement>) => {
      invokeHandler(childProps['onFocus'], event)
      if (disabled || !hasBody) return
      // Avoid auto-opening tooltips on programmatic or modal-initial focus.
      if (!isFocusVisible(event.currentTarget)) return
      if (onlyWhenTruncated && event.currentTarget.scrollWidth <= event.currentTarget.clientWidth) return
      cancelClose()
      focused.current = true
      setOpen(true)
    },
    onBlur: (event: FocusEvent<HTMLElement>) => {
      focused.current = false
      const nextTarget = event.relatedTarget as Node | null
      if (interactive && nextTarget !== null && bubbleRef.current?.contains(nextTarget) === true) {
        popoverFocused.current = true
        cancelClose()
      } else if (interactive) {
        scheduleClose()
      } else if (!hovered.current) {
        setOpen(false)
      }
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
              data-rich={hasRichContent ? 'true' : undefined}
              data-interactive={interactive ? 'true' : undefined}
              className={styles['popover']}
              onMouseEnter={interactive
                ? () => {
                  cancelClose()
                  popoverHovered.current = true
                }
                : undefined}
              onMouseLeave={interactive
                ? () => {
                  popoverHovered.current = false
                  scheduleClose()
                }
                : undefined}
              onFocusCapture={interactive
                ? () => {
                  cancelClose()
                  popoverFocused.current = true
                }
                : undefined}
              onBlurCapture={interactive
                ? (event: FocusEvent<HTMLDivElement>) => {
                  const nextTarget = event.relatedTarget as Node | null
                  if (nextTarget !== null && (bubbleRef.current?.contains(nextTarget) === true || anchorRef.current?.contains(nextTarget) === true)) {
                    return
                  }
                  popoverFocused.current = false
                  scheduleClose()
                }
                : undefined}
              style={{
                left: `${overlay.left}px`,
                top: `${overlay.top}px`,
                ...(overlay.maxHeight !== undefined ? { maxHeight: `${overlay.maxHeight}px` } : {}),
                ...(matchedWidth !== undefined
                  ? { width: `${matchedWidth}px`, maxWidth: 'calc(100vw - 16px)' }
                  : nowrap
                    ? { maxWidth: 'calc(100vw - 24px)', whiteSpace: 'nowrap', overflowWrap: 'normal' }
                    : maxWidth !== undefined
                      ? { maxWidth: `min(${maxWidth}px, calc(100vw - 24px))` }
                      : {}),
              }}
            >
              {hasRichContent ? content : label}
            </div>,
            overlay.portalTarget,
          )
        : null}
    </>
  )
}
