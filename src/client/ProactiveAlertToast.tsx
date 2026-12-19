/**
 * Minimalist 2-line bottom-right Toast portal (`document.body`) for proactive
 * DeepSeek peak/off-peak transitions and spending budget crossing alerts.
 *
 * Mounts via `shell.overlay` so alerts surface across conversation, home,
 * usage dashboard, and settings views, while using `createPortal(..., body)`
 * to escape `will-change` / overflow clipping and dynamically clear the
 * bottom composer card when present.
 *
 * @module token-usage/client/ProactiveAlertToast
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { formatProactiveAlertCopy } from './proactive-alert-copy.ts'
import type { ActiveProactiveToast, ProactiveAlertsController } from './proactive-alerts-controller.ts'
import { useColorSchemeMirror } from './use-color-scheme.ts'
import styles from './ProactiveAlertToast.module.css'

const DEFAULT_BOTTOM_OFFSET_PX = 16
const COMPOSER_CLEARANCE_GAP_PX = 12
const MAX_DOCKED_COMPOSER_HEIGHT_PX = 280

/** Compute bottom offset (px) that avoids overlapping a docked composer card at bottom-right. */
function computeBottomClearancePx(stackWidthPx: number): number {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return DEFAULT_BOTTOM_OFFSET_PX
  }
  const composer = document.querySelector<HTMLElement>('[data-composer-card], [data-composer-dock]')
  if (composer === null || typeof composer.getBoundingClientRect !== 'function') {
    return DEFAULT_BOTTOM_OFFSET_PX
  }
  if (composer.closest('[data-phase="hero"], [data-content-phase="hero"]') !== null) {
    return DEFAULT_BOTTOM_OFFSET_PX
  }
  const rect = composer.getBoundingClientRect()
  if (rect.height <= 0 || rect.width <= 0) return DEFAULT_BOTTOM_OFFSET_PX
  const distFromBottom = window.innerHeight - rect.top
  if (distFromBottom <= 0 || distFromBottom > MAX_DOCKED_COMPOSER_HEIGHT_PX) {
    return DEFAULT_BOTTOM_OFFSET_PX
  }
  const effectiveWidth = stackWidthPx > 0 ? stackWidthPx : Math.min(344, Math.max(0, window.innerWidth - 24))
  const toastRight = window.innerWidth - (window.innerWidth <= 420 ? 12 : 16)
  const toastLeft = toastRight - effectiveWidth
  const overlapsX = rect.right + COMPOSER_CLEARANCE_GAP_PX > toastLeft && rect.left - COMPOSER_CLEARANCE_GAP_PX < toastRight
  if (!overlapsX) return DEFAULT_BOTTOM_OFFSET_PX
  return Math.max(DEFAULT_BOTTOM_OFFSET_PX, Math.round(distFromBottom + COMPOSER_CLEARANCE_GAP_PX))
}

/** Pure presentational Toast stack rendered into `document.body`. */
export function ProactiveAlertToastStack({
  toasts,
  onClose,
  onMuteToday,
  onAction,
  onPause,
  onResume,
  t,
}: {
  readonly toasts: readonly ActiveProactiveToast[]
  readonly onClose: (uid: number) => void
  readonly onMuteToday: (item: ActiveProactiveToast) => void
  readonly onAction: (uid: number) => void
  readonly onPause: (uid: number) => void
  readonly onResume: (uid: number) => void
  readonly t: TranslateNS<'token-usage'>
}): ReactNode {
  const stackRef = useRef<HTMLDivElement>(null)
  const hoveredUidsRef = useRef<Set<number>>(new Set())
  const focusedUidsRef = useRef<Set<number>>(new Set())
  useColorSchemeMirror(stackRef)
  const [bottomPx, setBottomPx] = useState(DEFAULT_BOTTOM_OFFSET_PX)

  useEffect(() => {
    const alive = new Set(toasts.map(item => item.uid))
    for (const uid of hoveredUidsRef.current) {
      if (!alive.has(uid)) hoveredUidsRef.current.delete(uid)
    }
    for (const uid of focusedUidsRef.current) {
      if (!alive.has(uid)) focusedUidsRef.current.delete(uid)
    }
  }, [toasts])

  const setHoldState = useCallback((uid: number, channel: 'hover' | 'focus', active: boolean): void => {
    const hovered = hoveredUidsRef.current
    const focused = focusedUidsRef.current
    const wasHeld = hovered.has(uid) || focused.has(uid)
    const target = channel === 'hover' ? hovered : focused
    if (active) target.add(uid)
    else target.delete(uid)
    const isHeld = hovered.has(uid) || focused.has(uid)
    if (!wasHeld && isHeld) onPause(uid)
    else if (wasHeld && !isHeld) onResume(uid)
  }, [onPause, onResume])

  useLayoutEffect(() => {
    if (toasts.length === 0 || typeof window === 'undefined' || typeof document === 'undefined') return
    let observedComposer: HTMLElement | null = null
    const update = (): void => {
      const measuredWidth = stackRef.current?.getBoundingClientRect().width ?? 0
      const next = computeBottomClearancePx(measuredWidth)
      setBottomPx(prev => (prev === next ? prev : next))
    }
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : undefined
    const rebindComposer = (): void => {
      const next = document.querySelector<HTMLElement>('[data-composer-card], [data-composer-dock]')
      if (next === observedComposer) return
      ro?.disconnect()
      observedComposer = next
      if (next !== null) ro?.observe(next)
    }
    const refresh = (): void => {
      rebindComposer()
      update()
    }
    refresh()
    window.addEventListener('resize', refresh)
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') refresh()
    }
    document.addEventListener('visibilitychange', onVisibility)
    // Route/session switches may swap `[data-composer-card]` nodes; rebind the
    // ResizeObserver only while at least one toast is actively displayed.
    const mo = typeof MutationObserver === 'function' && document.body !== null
      ? new MutationObserver(() => {
        const current = document.querySelector<HTMLElement>('[data-composer-card], [data-composer-dock]')
        if (current !== observedComposer || (observedComposer !== null && !observedComposer.isConnected)) {
          refresh()
        }
      })
      : undefined
    if (mo !== undefined && document.body !== null) {
      mo.observe(document.body, { childList: true, subtree: true })
    }
    return () => {
      window.removeEventListener('resize', refresh)
      document.removeEventListener('visibilitychange', onVisibility)
      mo?.disconnect()
      ro?.disconnect()
    }
  }, [toasts.length])

  if (toasts.length === 0 || typeof document === 'undefined' || document.body === null) {
    return null
  }

  return createPortal(
    <div
      ref={stackRef}
      className={styles['stack']}
      data-proactive-alert-stack="true"
      style={bottomPx !== DEFAULT_BOTTOM_OFFSET_PX ? { bottom: `${String(bottomPx)}px` } : undefined}
      role="region"
      aria-label={t('alerts.toast.regionAria')}
    >
      {toasts.map((item) => {
        const copy = item.customCopy ?? formatProactiveAlertCopy(item.alert, t)
        const role = item.alert.severity === 'error' ? 'alert' : 'status'
        const isTest = item.isTest === true
        return (
          <div
            key={item.uid}
            className={styles['toast']}
            data-proactive-alert-toast="true"
            data-severity={item.alert.severity}
            data-category={item.alert.category}
            data-test-toast={isTest ? 'true' : undefined}
            data-paused={item.paused ? 'true' : undefined}
            role={role}
            onMouseEnter={() => { setHoldState(item.uid, 'hover', true) }}
            onMouseLeave={() => { setHoldState(item.uid, 'hover', false) }}
            onFocus={() => { setHoldState(item.uid, 'focus', true) }}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setHoldState(item.uid, 'focus', false)
              }
            }}
          >
            <div className={styles['main']}>
              <div className={styles['topRow']}>
                <div className={styles['titleCluster']}>
                  <span className={styles['dot']} aria-hidden="true" />
                  <span className={styles['title']} title={copy.title}>{copy.title}</span>
                </div>
                <button
                  type="button"
                  className={styles['closeBtn']}
                  data-alert-close="true"
                  aria-label={t('alerts.toast.close')}
                  onClick={() => { onClose(item.uid) }}
                >
                  ✕
                </button>
              </div>
              <div className={styles['bottomRow']}>
                <span className={styles['meta']}>{copy.meta}</span>
                <div className={styles['actions']}>
                  {!isTest && copy.actionLabel !== undefined
                    ? (
                      <button
                        type="button"
                        className={styles['actionLink']}
                        data-alert-action="true"
                        onClick={() => { onAction(item.uid) }}
                      >
                        {copy.actionLabel}
                      </button>
                    )
                    : null}
                  {!isTest
                    ? (
                      <button
                        type="button"
                        className={styles['muteBtn']}
                        data-alert-mute="true"
                        onClick={() => { onMuteToday(item) }}
                      >
                        {t('alerts.toast.muteToday')}
                      </button>
                    )
                    : null}
                </div>
              </div>
            </div>
            <div className={styles['progressTrack']} aria-hidden="true">
              <div
                className={styles['progressFill']}
                style={{ animationDuration: `${String(item.durationMs)}ms` }}
              />
            </div>
          </div>
        )
      })}
    </div>,
    document.body,
  )
}

/**
 * Shell overlay host registered into `shell.overlay`: starts proactive alert
 * monitoring while mounted and renders active toasts into `document.body`.
 */
export function ProactiveAlertHost({
  controller,
  t,
}: {
  readonly controller: ProactiveAlertsController
  readonly t: TranslateNS<'token-usage'>
}): ReactNode {
  const subscribe = useCallback((listener: () => void) => controller.subscribeToasts(listener), [controller])
  const getSnapshot = useCallback(() => controller.getToastsSnapshot(), [controller])
  const toasts = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  useEffect(() => {
    controller.start()
    return () => { controller.stop() }
  }, [controller])

  return (
    <ProactiveAlertToastStack
      toasts={toasts}
      onClose={uid => { controller.dismissToast(uid) }}
      onMuteToday={item => { controller.muteToday(item.alert.category, item.uid) }}
      onAction={uid => { controller.triggerToastAction(uid) }}
      onPause={uid => { controller.pauseToast(uid) }}
      onResume={uid => { controller.resumeToast(uid) }}
      t={t}
    />
  )
}
