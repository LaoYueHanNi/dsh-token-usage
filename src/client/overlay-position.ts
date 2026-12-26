/**
 * Pure viewport-relative placement math and fixed-containing-block helpers
 * shared by floating tooltips, pinnable explanation cards, and detail popovers.
 *
 * @module token-usage/client/overlay-position
 */

/** Minimal bounding box shape compatible with `DOMRect`. */
export interface RectLike {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
  readonly width: number
  readonly height: number
}

/** Minimal panel or viewport dimensions in CSS pixels. */
export interface SizeLike {
  readonly width: number
  readonly height: number
}

/** Preferred placement side of a floating overlay relative to its anchor. */
export type FloatingSide = 'top' | 'bottom' | 'right'

/** Inputs to {@link computeFloatingPosition}. */
export interface FloatingPositionInput {
  readonly anchor: RectLike
  readonly panel: SizeLike
  readonly viewport: SizeLike
  readonly preferredSide: FloatingSide
  readonly align?: 'center' | 'start'
  readonly gap?: number
  readonly margin?: number
  /** Constrain height and allow internal scrolling when the panel overflows. */
  readonly constrainHeight?: boolean
  /** Optional upper cap (px) on `maxHeight` when `constrainHeight` is true. */
  readonly maxHeightCap?: number
}

/** Computed viewport coordinates for a `position: fixed` floating surface. */
export interface FloatingPositionResult {
  readonly left: number
  readonly top: number
  readonly side: FloatingSide
  readonly maxHeight: number | undefined
}

const DEFAULT_GAP = 8
const DEFAULT_MARGIN = 12
const MIN_CONSTRAINED_HEIGHT = 120

/**
 * Compute clamped viewport coordinates for a floating overlay relative to an
 * anchor rect. Preserves `preferredSide` whenever it fits; otherwise flips to
 * the side with more vertical room. Horizontal coordinates clamp inside
 * `[margin, viewport.width - panel.width - margin]`. When `constrainHeight` is
 * enabled, vertical space is also bounded so tall interactive cards scroll
 * internally instead of clipping outside the viewport.
 */
export function computeFloatingPosition(input: FloatingPositionInput): FloatingPositionResult {
  const {
    anchor,
    panel,
    viewport,
    preferredSide,
    align = 'center',
    gap = DEFAULT_GAP,
    margin = DEFAULT_MARGIN,
    constrainHeight = false,
    maxHeightCap,
  } = input

  const vw = viewport.width > 0 ? viewport.width : 1024
  const vh = viewport.height > 0 ? viewport.height : 768
  const panelW = Math.max(0, panel.width)
  const panelH = Math.max(0, panel.height)

  if (preferredSide === 'right') {
    let maxHeight: number | undefined
    let effectiveH = panelH
    if (constrainHeight) {
      const viewportCap = Math.max(0, vh - margin * 2)
      maxHeight = maxHeightCap !== undefined ? Math.min(viewportCap, maxHeightCap) : viewportCap
      effectiveH = Math.min(panelH, maxHeight)
    }
    const maxLeft = Math.max(margin, vw - panelW - margin)
    const spaceRight = vw - anchor.right - margin - gap
    const rawLeft = spaceRight >= panelW || anchor.left - gap - panelW < margin
      ? anchor.right + gap
      : anchor.left - gap - panelW
    const left = Math.max(margin, Math.min(rawLeft, maxLeft))
    const rawTop = align === 'start'
      ? anchor.top
      : anchor.top + (anchor.height - effectiveH) / 2
    const maxTop = Math.max(margin, vh - effectiveH - margin)
    const top = Math.max(margin, Math.min(rawTop, maxTop))
    return { left, top, side: 'right', maxHeight }
  }

  const rawLeft = align === 'start'
    ? anchor.left
    : anchor.left + (anchor.width - panelW) / 2
  const maxLeft = Math.max(margin, vw - panelW - margin)
  const left = Math.max(margin, Math.min(rawLeft, maxLeft))

  const spaceAbove = anchor.top - margin - gap
  const spaceBelow = vh - anchor.bottom - margin - gap

  let side: 'top' | 'bottom'
  if (preferredSide === 'top') {
    side = spaceAbove >= panelH || spaceAbove >= spaceBelow ? 'top' : 'bottom'
  } else {
    side = spaceBelow >= panelH || spaceBelow >= spaceAbove ? 'bottom' : 'top'
  }

  let maxHeight: number | undefined
  let effectiveH = panelH
  if (constrainHeight) {
    const viewportCap = Math.max(0, vh - margin * 2)
    const cap = maxHeightCap !== undefined ? Math.min(viewportCap, maxHeightCap) : viewportCap
    const sideSpace = Math.max(0, side === 'top' ? spaceAbove : spaceBelow)
    if (panelH > sideSpace && sideSpace >= Math.min(MIN_CONSTRAINED_HEIGHT, cap)) {
      maxHeight = Math.min(sideSpace, cap)
    } else {
      maxHeight = cap
    }
    effectiveH = Math.min(panelH, maxHeight)
  }

  const preferredTop = side === 'top'
    ? anchor.top - gap - effectiveH
    : anchor.bottom + gap
  const maxTop = Math.max(margin, vh - effectiveH - margin)
  const top = Math.max(margin, Math.min(preferredTop, maxTop))

  return { left, top, side, maxHeight }
}

/**
 * Pick the portal mount container for an overlay anchored at `anchor`.
 * Prefers the enclosing native `<dialog>` so the overlay renders inside its
 * top-layer stacking context instead of behind it; falls back to `document.body`.
 */
export function resolvePortalContainer(anchor: Element | null): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const dialog = anchor?.closest('dialog')
  if (dialog instanceof HTMLElement) return dialog
  return document.body
}

/** True when `el` establishes a containing block for `position: fixed` descendants. */
function createsFixedContainingBlock(el: Element): boolean {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return false
  const style = window.getComputedStyle(el)
  if (style.transform && style.transform !== 'none') return true
  if (style.perspective && style.perspective !== 'none') return true
  if (style.filter && style.filter !== 'none') return true
  const backdrop = (style as CSSStyleDeclaration & { backdropFilter?: string }).backdropFilter
  if (backdrop && backdrop !== 'none') return true
  if (style.contain && /\b(paint|layout|strict|content)\b/u.test(style.contain)) return true
  if (style.willChange && /\b(transform|perspective|filter|backdrop-filter)\b/u.test(style.willChange)) return true
  return false
}

/**
 * Return the viewport offset `(left, top)` of the nearest ancestor of
 * `portalContainer` (including itself) that creates a `position: fixed`
 * containing block, or `{ left: 0, top: 0 }` when fixed coordinates match the
 * layout viewport directly.
 */
export function getFixedContainingBlockOffset(portalContainer: Element | null): { left: number; top: number } {
  if (portalContainer === null || typeof document === 'undefined') return { left: 0, top: 0 }
  for (let node: Element | null = portalContainer; node !== null; node = node.parentElement) {
    if (node === document.documentElement || node === document.body) break
    if (createsFixedContainingBlock(node)) {
      const rect = node.getBoundingClientRect()
      return { left: rect.left, top: rect.top }
    }
  }
  return { left: 0, top: 0 }
}
