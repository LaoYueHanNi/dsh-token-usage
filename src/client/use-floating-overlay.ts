/**
 * Shared floating-overlay lifecycle hook and LIFO Escape stack for tooltips,
 * pinnable explanation cards, and click-open detail popovers.
 *
 * Unifies:
 * - Pure viewport-relative placement via {@link computeFloatingPosition} plus
 *   transformed-ancestor containing-block compensation;
 * - Portal container selection (`anchor.closest('dialog') ?? document.body`);
 * - Dark-mode `color-scheme` mirroring onto the portaled node;
 * - Top-most-only `Escape` dismissal (prevents closing underlying host dialogs
 *   or settings pages when dismissing an inner overlay);
 * - Animation-frame coalesced resize / external-scroll reflow, ignoring scroll
 *   events inside the overlay itself, with clean separation between scroll-to-
 *   close tooltips and scroll-to-reposition cards;
 * - Optional outside-pointer dismissal and focus restoration.
 *
 * @module token-usage/client/use-floating-overlay
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import {
  computeFloatingPosition,
  getFixedContainingBlockOffset,
  resolvePortalContainer,
  type FloatingSide,
} from './overlay-position.ts'
import { useColorSchemeMirror } from './use-color-scheme.ts'

// ---------------------------------------------------------------------------
// Global LIFO Escape stack (top-most overlay consumes Escape first)
// ---------------------------------------------------------------------------

interface EscapeStackEntry {
  panelRef: RefObject<HTMLElement | null>
  onEscape: () => void
}

const escapeStack: EscapeStackEntry[] = []

function onGlobalEscape(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || escapeStack.length === 0) return
  const top = escapeStack[escapeStack.length - 1]
  if (top === undefined) return
  // If a native modal <dialog open> sits above this overlay (i.e. the event
  // originated inside an open <dialog> that does NOT contain our panel), let
  // that dialog handle Escape first.
  const target = event.target
  if (target instanceof Element) {
    const activeDialog = target.closest('dialog[open]')
    const panel = top.panelRef.current
    if (activeDialog !== null && (panel === null || !activeDialog.contains(panel))) {
      return
    }
  }
  event.preventDefault()
  event.stopPropagation()
  top.onEscape()
}

/**
 * Register a dismiss handler onto the top of the floating-overlay Escape stack.
 * Only the most recently opened overlay receives Escape and stops propagation.
 */
export function registerOverlayEscape(entry: EscapeStackEntry): () => void {
  if (escapeStack.length === 0 && typeof window !== 'undefined') {
    window.addEventListener('keydown', onGlobalEscape, true)
  }
  escapeStack.push(entry)
  return () => {
    const idx = escapeStack.lastIndexOf(entry)
    if (idx !== -1) escapeStack.splice(idx, 1)
    if (escapeStack.length === 0 && typeof window !== 'undefined') {
      window.removeEventListener('keydown', onGlobalEscape, true)
    }
  }
}

// ---------------------------------------------------------------------------
// Shared floating-overlay hook
// ---------------------------------------------------------------------------

export interface UseFloatingOverlayOptions {
  /** Whether the overlay is currently open. */
  readonly open: boolean
  /** Trigger / anchor element (either a React ref or a direct HTMLElement). */
  readonly anchor: RefObject<HTMLElement | null> | HTMLElement | null
  /** Portaled overlay root ref (for measurement, scroll exemption, theming). */
  readonly panelRef: RefObject<HTMLElement | null>
  /** Preferred side when viewport room permits. */
  readonly preferredSide: FloatingSide
  /** Horizontal alignment relative to anchor (default `'center'`). */
  readonly align?: 'center' | 'start'
  /** Separation between anchor and overlay in px (default 8). */
  readonly gap?: number
  /** Viewport edge margin in px (default 12). */
  readonly margin?: number
  /** Fallback width (px) before measurable layout is available. */
  readonly estimatedWidth: number
  /** Fallback height (px) before measurable layout is available. */
  readonly estimatedHeight: number
  /** Constrain height and allow internal scrolling on viewport overflow. */
  readonly constrainHeight?: boolean
  /** Optional upper cap (px) on `maxHeight` when `constrainHeight` is true. */
  readonly maxHeightCap?: number
  /** External scroll policy: `'close'` for transient hover tips, `'reposition'` for pinned/detail cards. */
  readonly onOutsideScroll: 'close' | 'reposition'
  /** Window resize policy (default `'reposition'`). */
  readonly onResize?: 'close' | 'reposition'
  /** Close when clicking outside both anchor and overlay. */
  readonly dismissOnOutsidePointer?: boolean
  /** Restore keyboard focus to anchor when dismissed via Escape or `dismissWithFocus`. */
  readonly restoreFocusOnDismiss?: boolean
  /** Close callback owned by the caller. */
  readonly onDismiss: () => void
  /** Optional extra dependencies that trigger re-measurement while open. */
  readonly layoutDeps?: readonly unknown[]
}

export interface FloatingOverlayState {
  readonly left: number
  readonly top: number
  readonly side: FloatingSide
  readonly maxHeight: number | undefined
  readonly portalTarget: HTMLElement | null
  /** Close the overlay and restore focus to the anchor when `restoreFocusOnDismiss` is set. */
  readonly dismissWithFocus: () => void
}

function resolveAnchorElement(anchor: RefObject<HTMLElement | null> | HTMLElement | null): HTMLElement | null {
  if (anchor === null) return null
  if ('current' in anchor) return anchor.current
  return anchor
}

/**
 * Manage positioning, portal container, dark-mode theme mirroring, top-most
 * Escape handling, scroll/resize lifecycle, and optional outside-click & focus
 * restoration for one floating overlay.
 */
export function useFloatingOverlay(options: UseFloatingOverlayOptions): FloatingOverlayState {
  const {
    open,
    anchor,
    panelRef,
    preferredSide,
    align = 'center',
    gap = 8,
    margin = 12,
    estimatedWidth,
    estimatedHeight,
    constrainHeight = false,
    maxHeightCap,
    onOutsideScroll,
    onResize = 'reposition',
    dismissOnOutsidePointer = false,
    restoreFocusOnDismiss = false,
    onDismiss,
    layoutDeps = [],
  } = options

  const onDismissRef = useRef(onDismiss)
  onDismissRef.current = onDismiss

  const [coords, setCoords] = useState<{
    left: number
    top: number
    side: FloatingSide
    maxHeight: number | undefined
  }>({
    left: margin,
    top: margin,
    side: preferredSide,
    maxHeight: constrainHeight ? maxHeightCap : undefined,
  })

  useColorSchemeMirror(panelRef, open)

  const anchorEl = resolveAnchorElement(anchor)
  const portalTarget = open ? resolvePortalContainer(anchorEl) : null

  const restoreFocus = useCallback((): void => {
    if (!restoreFocusOnDismiss) return
    const target = resolveAnchorElement(anchor)
    if (target !== null && target.isConnected) {
      target.focus()
    }
  }, [anchor, restoreFocusOnDismiss])

  const dismissWithFocus = useCallback((): void => {
    onDismissRef.current()
    restoreFocus()
  }, [restoreFocus])

  const updatePosition = useCallback((): void => {
    const el = resolveAnchorElement(anchor)
    if (el === null) return
    const vw = window.innerWidth || 1024
    const vh = window.innerHeight || 768
    const rect = el.getBoundingClientRect()
    const panel = panelRef.current
    const panelRect = panel?.getBoundingClientRect()
    const measuredW = panelRect !== undefined && panelRect.width > 0
      ? panelRect.width
      : (panel !== null && panel.offsetWidth > 0 ? panel.offsetWidth : Math.min(estimatedWidth, Math.max(0, vw - margin * 2)))
    const measuredH = panelRect !== undefined && panelRect.height > 0
      ? panelRect.height
      : (panel !== null && panel.offsetHeight > 0 ? panel.offsetHeight : estimatedHeight)

    const placed = computeFloatingPosition({
      anchor: rect,
      panel: { width: measuredW, height: measuredH },
      viewport: { width: vw, height: vh },
      preferredSide,
      align,
      gap,
      margin,
      constrainHeight,
      ...(maxHeightCap !== undefined ? { maxHeightCap } : {}),
    })

    const container = resolvePortalContainer(el)
    const offset = getFixedContainingBlockOffset(container)
    const left = placed.left - offset.left
    const top = placed.top - offset.top

    setCoords(prev => (
      Math.abs(prev.left - left) < 0.5
      && Math.abs(prev.top - top) < 0.5
      && prev.side === placed.side
      && prev.maxHeight === placed.maxHeight
        ? prev
        : { left, top, side: placed.side, maxHeight: placed.maxHeight }
    ))
  }, [anchor, panelRef, preferredSide, align, gap, margin, estimatedWidth, estimatedHeight, constrainHeight, maxHeightCap])

  useLayoutEffect(() => {
    if (!open) return
    updatePosition()

    let rafId: number | null = null
    const scheduleReflow = (): void => {
      if (typeof window.requestAnimationFrame !== 'function') {
        updatePosition()
        return
      }
      if (rafId !== null) return
      rafId = window.requestAnimationFrame(() => {
        rafId = null
        updatePosition()
      })
    }

    const handleScroll = (event: Event): void => {
      const target = event.target
      if (target instanceof Node && panelRef.current?.contains(target)) return
      if (onOutsideScroll === 'close') {
        onDismissRef.current()
        return
      }
      scheduleReflow()
    }

    const handleResize = (): void => {
      if (onResize === 'close') {
        onDismissRef.current()
        return
      }
      scheduleReflow()
    }

    window.addEventListener('resize', handleResize)
    window.addEventListener('scroll', handleScroll, { capture: true, passive: true })

    let observer: ResizeObserver | undefined
    if (onResize !== 'close' && typeof ResizeObserver !== 'undefined' && panelRef.current !== null) {
      observer = new ResizeObserver(scheduleReflow)
      observer.observe(panelRef.current)
    }

    return () => {
      if (rafId !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId)
      }
      window.removeEventListener('resize', handleResize)
      window.removeEventListener('scroll', handleScroll, { capture: true })
      observer?.disconnect()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, onOutsideScroll, onResize, updatePosition, panelRef, ...layoutDeps])

  useEffect(() => {
    if (!open) return
    const unregisterEscape = registerOverlayEscape({
      panelRef,
      onEscape: () => {
        onDismissRef.current()
        restoreFocus()
      },
    })

    if (!dismissOnOutsidePointer) return unregisterEscape

    const handlePointerDown = (event: PointerEvent): void => {
      const target = event.target
      if (!(target instanceof Node)) return
      const el = resolveAnchorElement(anchor)
      if (el?.contains(target) || panelRef.current?.contains(target)) return
      onDismissRef.current()
    }
    document.addEventListener('pointerdown', handlePointerDown)
    return () => {
      unregisterEscape()
      document.removeEventListener('pointerdown', handlePointerDown)
    }
  }, [open, anchor, panelRef, dismissOnOutsidePointer, restoreFocus])

  return {
    left: coords.left,
    top: coords.top,
    side: coords.side,
    maxHeight: coords.maxHeight,
    portalTarget,
    dismissWithFocus,
  }
}
