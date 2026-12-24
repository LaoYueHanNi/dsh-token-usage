/**
 * Shared viewport-anchored body-portal hook for composer click-open panels
 * (`QuotaButton` and `CostPill`).
 *
 * The shell's active `composerSeat` carries `position: sticky`, `z-index: 9`,
 * and `will-change: transform` inside `[data-conversation-scroll]` (whose
 * `overflow-y: auto` computes `overflow-x: auto` too). Rendering a click-open
 * panel in place inside the seat traps its stacking context at `z-index: 9`
 * and lets a wide panel extend `[data-conversation-scroll]`'s horizontal scroll
 * width whenever a side panel narrows the conversation column. Portaling the
 * panel to `document.body` with `position: fixed; z-index: 1100` matches the
 * shell's own `ContextMeter` contract:
 *   - centers horizontally on the trigger, clamped inside viewport margins;
 *   - prefers above the trigger and flips below when vertical room is larger,
 *     bounding `maxHeight` to the tightest vertical clipping ancestor;
 *   - closes on Escape or pointerdown outside BOTH the anchor and the panel;
 *   - mirrors `document.documentElement.style.colorScheme` onto the portaled
 *     panel so scrollbars and controls stay themed in dark mode.
 *
 * @module token-usage/client/use-composer-portal-panel
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, RefObject } from 'react'
import { useColorSchemeMirror } from './use-color-scheme.ts'
import { registerOverlayEscape } from './use-floating-overlay.ts'

/** Default vertical separation (px) between trigger and panel. */
const DEFAULT_GAP = 8
/** Default viewport edge clearance (px) on every side. */
const DEFAULT_MARGIN = 16

/** Inputs for {@link useComposerPortalPanel}. */
export interface ComposerPortalPanelOptions {
  /** Whether the panel is open and mounted in `document.body`. */
  readonly open: boolean
  /** Wrapper/trigger element the panel anchors to. */
  readonly anchorRef: RefObject<HTMLElement | null>
  /** Portaled panel element (exempt from outside-pointer dismissal and themed). */
  readonly panelRef: RefObject<HTMLElement | null>
  /** Fixed panel width in pixels (clamped to the viewport when narrower).
   * Mutually exclusive with `maxWidth`. */
  readonly width?: number
  /** Cap in pixels for a content-sized panel (`width: max-content`, clamped
   * to the viewport when narrower). Mutually exclusive with `width`. */
  readonly maxWidth?: number
  /** Callback invoked on outside pointerdown or Escape. */
  readonly onClose: () => void
  /** Distance (px) between trigger edge and panel edge (default 8). */
  readonly gap?: number
  /** Viewport edge margin (px) on all four sides (default 16). */
  readonly margin?: number
}

interface PanelPlacement {
  readonly left: number
  readonly top?: number
  readonly bottom?: number
  readonly maxHeight: number
}

/**
 * Compute viewport-fixed placement, outside-dismissal, and theme mirroring for
 * a body-portaled composer panel.
 * @param options - open state, refs, width, close callback, and spacing.
 * @returns inline style (`width`, `left`, `top` or `bottom`, `maxHeight`) to
 * spread onto the portaled `position: fixed` panel.
 */
export function useComposerPortalPanel({
  open,
  anchorRef,
  panelRef,
  width,
  maxWidth,
  onClose,
  gap = DEFAULT_GAP,
  margin = DEFAULT_MARGIN,
}: ComposerPortalPanelOptions): CSSProperties {
  const [placement, setPlacement] = useState<PanelPlacement | undefined>(undefined)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  // Keep the portaled surface's color-scheme in sync with the shell while open
  // (it sits under document.body, outside the trigger wrapper's mirror).
  useColorSchemeMirror(panelRef, open)

  const measure = useCallback((): void => {
    const anchor = anchorRef.current
    if (anchor === null) return
    const { left: anchorLeft, width: anchorWidth, top, bottom } = anchor.getBoundingClientRect()
    const viewportLimit = Math.max(0, window.innerWidth - 2 * margin)
    // Fixed panels reserve their requested width. Content-sized panels read
    // their laid-out width instead; before first layout (or without layout in
    // jsdom) they fall back to their cap so centering stays deterministic.
    const measuredWidth = width ?? Math.max(0, panelRef.current?.getBoundingClientRect().width ?? 0)
    const effectiveWidth = width ?? (measuredWidth > 0 ? measuredWidth : (maxWidth ?? 0))
    const clampedWidth = Math.min(effectiveWidth, viewportLimit)
    const desiredLeft = anchorLeft + (anchorWidth - clampedWidth) / 2
    const minLeft = margin
    const maxLeft = Math.max(minLeft, window.innerWidth - margin - clampedWidth)
    const left = Math.min(Math.max(desiredLeft, minLeft), maxLeft)

    // Respect the tightest vertical scroll/clip ancestor (e.g. conversation
    // scroll body below the header) so the panel never paints over chrome.
    let clipTop = 0
    let clipBottom = window.innerHeight
    for (let parent = anchor.parentElement; parent !== null; parent = parent.parentElement) {
      if (!/^(auto|scroll|hidden|clip)$/u.test(getComputedStyle(parent).overflowY)) continue
      const rect = parent.getBoundingClientRect()
      clipTop = Math.max(clipTop, rect.top)
      clipBottom = Math.min(clipBottom, rect.bottom)
    }
    const above = top - clipTop - gap - margin
    const below = clipBottom - bottom - gap - margin
    const maxHeight = Math.max(0, above, below)
    if (below > above) {
      setPlacement({ left, top: bottom + gap, maxHeight })
    } else {
      setPlacement({ left, bottom: window.innerHeight - top + gap, maxHeight })
    }
  }, [anchorRef, gap, margin, maxWidth, panelRef, width])

  // Measure synchronously before paint on open/size change, and keep tracking
  // viewport resizes, external ancestor scrolls, and content-driven panel
  // width changes while open (ignoring scrolls inside the panel itself and
  // coalescing events via animation frame).
  useLayoutEffect(() => {
    if (!open) {
      setPlacement(undefined)
      return
    }
    measure()
    let rafId: number | null = null
    const scheduleMeasure = (): void => {
      if (typeof window.requestAnimationFrame !== 'function') {
        measure()
        return
      }
      if (rafId !== null) return
      rafId = window.requestAnimationFrame(() => {
        rafId = null
        measure()
      })
    }
    const onScroll = (event: Event): void => {
      if (event.target instanceof Node && panelRef.current?.contains(event.target)) return
      scheduleMeasure()
    }
    window.addEventListener('resize', measure)
    window.addEventListener('scroll', onScroll, { capture: true, passive: true })
    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver === 'function' && panelRef.current !== null) {
      observer = new ResizeObserver(() => { scheduleMeasure() })
      observer.observe(panelRef.current)
    }
    return () => {
      observer?.disconnect()
      if (rafId !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId)
      }
      window.removeEventListener('resize', measure)
      window.removeEventListener('scroll', onScroll, { capture: true })
    }
  }, [open, measure, panelRef])

  // Dismiss on top-most Escape or pointerdown outside both anchor and portaled panel.
  useEffect(() => {
    if (!open) return
    const unregisterEscape = registerOverlayEscape({
      panelRef,
      onEscape: () => { onCloseRef.current() },
    })
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node) {
        if (anchorRef.current?.contains(event.target) === true) return
        if (panelRef.current?.contains(event.target) === true) return
      }
      onCloseRef.current()
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      unregisterEscape()
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [open, anchorRef, panelRef])

  // Fixed-width callers keep the inline width they always had. Content-sized
  // callers only receive a cap; the stylesheet's `width: max-content` drives
  // the actual width and the cap carries its own viewport clamp.
  const sizeStyle: CSSProperties = width !== undefined
    ? { width: `${String(width)}px` }
    : maxWidth !== undefined
      ? { maxWidth: `min(${String(maxWidth)}px, calc(100vw - ${String(2 * margin)}px))` }
      : {}
  if (placement === undefined) {
    return { ...sizeStyle, visibility: 'hidden' }
  }
  return {
    ...sizeStyle,
    left: `${String(placement.left)}px`,
    maxHeight: `${String(placement.maxHeight)}px`,
    ...(placement.top !== undefined ? { top: `${String(placement.top)}px` } : {}),
    ...(placement.bottom !== undefined ? { bottom: `${String(placement.bottom)}px` } : {}),
  }
}
