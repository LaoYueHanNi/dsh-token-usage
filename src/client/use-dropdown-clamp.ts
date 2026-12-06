/**
 * Viewport horizontal-clamping hook for inline `position: absolute` dropdown
 * panels (`DateRangePicker`, `MenuSelect`, `ExportMenu`).
 *
 * Narrow viewports (`<= 390px`) often place triggers near a right or left
 * edge where an unshifted `left: 0` or `right: 0` panel would overflow the
 * viewport. Measures the panel synchronously before paint, strips any
 * previously applied `translateX` to recover its natural position without
 * oscillation, and returns an integer `shiftX` keeping the panel inside
 * `[margin, window.innerWidth - margin]`.
 *
 * @module token-usage/client/use-dropdown-clamp
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

/**
 * Compute horizontal `translateX` offset (px) to keep an open dropdown panel
 * within the horizontal viewport bounds.
 * @param open - whether the dropdown panel is currently mounted and open.
 * @param panelRef - ref pointing to the positioned `.panel` element.
 * @param margin - minimum horizontal clearance (px) from both viewport edges.
 * @returns integer horizontal offset in px (`0` when closed or unshifted).
 */
export function useDropdownClamp(
  open: boolean,
  panelRef: RefObject<HTMLElement | null>,
  margin = 8,
): number {
  const [shiftX, setShiftX] = useState(0)
  const shiftRef = useRef(0)

  useIsomorphicLayoutEffect(() => {
    if (!open) {
      if (shiftRef.current !== 0) {
        shiftRef.current = 0
        setShiftX(0)
      }
      return
    }

    const measure = (): void => {
      if (typeof window === 'undefined') return
      const panel = panelRef.current
      if (panel === null) return
      const viewportWidth = window.innerWidth
      if (!(viewportWidth > 0)) return
      const rect = panel.getBoundingClientRect()
      if (!(rect.width > 0)) return

      const prevShift = shiftRef.current
      const naturalLeft = rect.left - prevShift
      const naturalRight = rect.right - prevShift

      let shift = 0
      if (naturalRight > viewportWidth - margin) {
        shift += viewportWidth - margin - naturalRight
      }
      if (naturalLeft + shift < margin) {
        shift += margin - (naturalLeft + shift)
      }

      const next = Math.round(shift) || 0
      if (next !== shiftRef.current) {
        shiftRef.current = next
        setShiftX(next)
      }
    }

    measure()
    window.addEventListener('resize', measure)
    return () => {
      window.removeEventListener('resize', measure)
    }
  }, [open, panelRef, margin])

  return open ? shiftX : 0
}
