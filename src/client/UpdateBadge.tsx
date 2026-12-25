/**
 * Two-step self-update header badge for `@laoyuehanni/dsh-token-usage`.
 *
 * State machine:
 * - hidden: no strictly newer candidate version (or check still pending / failed silently)
 * - fallback: newer version exists, but host lacks pluginManager APIs or bundle is not
 *   installed from a registry (renders static `vX · Update in Plugins` hint, no update button)
 * - idle: `vX available` compact badge button
 * - confirm: first click switches to `Confirm update to vX` with cancel button, blur & Escape dismiss
 * - updating: second click calls host `updateBundle(name, targetVersion)` with a 3-minute
 *   no-response timeout guard so a host reload/restart never leaves an infinite spinner
 * - success: persistent reload/restart notice
 * - error: persistent readable failure reason with one-click retry
 *
 * @module token-usage/client/UpdateBadge
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { FocusEvent, KeyboardEvent, ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { UpdateCheckPayload } from '../wire.ts'
import { UPDATE_CHANNEL_CHANGED_EVENT } from './card-form.ts'
import { HoverHint } from './HoverHint.tsx'
import {
  fetchUpdateCheck,
  type PluginUpdateCapability,
  type PluginUpdater,
} from './update-client.ts'
import styles from './UpdateBadge.module.css'

/** Default 3-minute timeout guard for `updateBundle` calls. */
export const UPDATE_TIMEOUT_MS = 180_000

type BadgePhase = 'idle' | 'confirm' | 'updating' | 'success' | 'error'

export interface UpdateBadgeProps {
  /** Locale translator bound to the `token-usage` namespace. */
  t: TranslateNS<'token-usage'>
  /** Host plugin manager updater bridge; when omitted, degrades to Plugins-page hint. */
  updater?: PluginUpdater | undefined
  /** Optional update-check loader override (defaults to `fetchUpdateCheck`). */
  checkUpdate?: ((signal?: AbortSignal, options?: { readonly refresh?: boolean }) => Promise<UpdateCheckPayload | null>) | undefined
  /** Timeout guard (ms) while awaiting `updateBundle`; defaults to 3 minutes. */
  timeoutMs?: number | undefined
}

function SpinnerIcon(): ReactNode {
  return (
    <svg
      className={styles['spinner']}
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" />
    </svg>
  )
}

/**
 * Compact header badge displaying available updates with two-step confirmation
 * and graceful degradation when the host cannot self-update the bundle.
 */
export function UpdateBadge({
  t,
  updater,
  checkUpdate = fetchUpdateCheck,
  timeoutMs = UPDATE_TIMEOUT_MS,
}: UpdateBadgeProps): ReactNode {
  const [info, setInfo] = useState<UpdateCheckPayload | null>(null)
  const [capability, setCapability] = useState<PluginUpdateCapability | null>(null)
  const [phase, setPhase] = useState<BadgePhase>('idle')
  const [lockedVersion, setLockedVersion] = useState<string | null>(null)
  const lockedVersionRef = useRef<string | null>(null)
  lockedVersionRef.current = lockedVersion
  const [restartRequired, setRestartRequired] = useState(false)
  const [errorReason, setErrorReason] = useState<string>('')

  const confirmWrapRef = useRef<HTMLDivElement | null>(null)
  const activeRunId = useRef(0)
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const [checkSeq, setCheckSeq] = useState(0)

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onChannelChanged = (): void => {
      setCheckSeq(seq => seq + 1)
    }
    window.addEventListener(UPDATE_CHANNEL_CHANGED_EVENT, onChannelChanged)
    return () => { window.removeEventListener(UPDATE_CHANNEL_CHANGED_EVENT, onChannelChanged) }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    let alive = true
    const refresh = checkSeq > 0
    void checkUpdate(controller.signal, refresh ? { refresh: true } : undefined).then((payload) => {
      if (!alive) return
      setInfo(payload)
      setPhase(current => {
        if (current === 'updating') return current
        if (current === 'success') {
          const nextCandidate = payload?.candidateVersion ?? null
          if (nextCandidate === null || nextCandidate === lockedVersionRef.current) return current
        }
        return 'idle'
      })
    })
    return () => {
      alive = false
      controller.abort()
    }
  }, [checkUpdate, checkSeq])

  const candidateVersion = info?.candidateVersion ?? null

  useEffect(() => {
    if (candidateVersion === null) {
      setCapability(null)
      return
    }
    if (updater === undefined) {
      setCapability({ canSelfUpdate: false, reason: 'unsupported-host' })
      return
    }
    let alive = true
    const runProbe = (): void => {
      void updater.probe()
        .then((result) => {
          if (alive) setCapability(result)
        })
        .catch(() => {
          if (alive) setCapability({ canSelfUpdate: false, reason: 'unsupported-host' })
        })
    }
    runProbe()
    const unsubscribe = updater.subscribe?.(runProbe)
    return () => {
      alive = false
      unsubscribe?.()
    }
  }, [candidateVersion, updater])

  useEffect(() => () => {
    activeRunId.current += 1
    if (timeoutRef.current !== undefined) {
      clearTimeout(timeoutRef.current)
      timeoutRef.current = undefined
    }
  }, [])

  const startUpdate = useCallback(() => {
    if (candidateVersion === null || updater === undefined) return
    const runId = activeRunId.current + 1
    activeRunId.current = runId
    if (timeoutRef.current !== undefined) {
      clearTimeout(timeoutRef.current)
      timeoutRef.current = undefined
    }
    setLockedVersion(candidateVersion)
    setPhase('updating')
    setErrorReason('')

    let settled = false
    const finish = (apply: () => void): void => {
      if (settled || activeRunId.current !== runId) return
      settled = true
      if (timeoutRef.current !== undefined) {
        clearTimeout(timeoutRef.current)
        timeoutRef.current = undefined
      }
      apply()
    }

    timeoutRef.current = setTimeout(() => {
      finish(() => {
        setErrorReason(t('update.error.timeout'))
        setPhase('error')
      })
    }, timeoutMs)

    void updater.update(candidateVersion)
      .then((outcome) => {
        finish(() => {
          if (outcome.ok) {
            setRestartRequired(outcome.restartRequired)
            setPhase('success')
          } else {
            setErrorReason(outcome.error)
            setPhase('error')
          }
        })
      })
      .catch((error: unknown) => {
        finish(() => {
          setErrorReason(error instanceof Error ? error.message : String(error))
          setPhase('error')
        })
      })
  }, [candidateVersion, updater, timeoutMs, t])

  const cancelConfirm = useCallback(() => {
    setPhase(current => (current === 'confirm' ? 'idle' : current))
  }, [])

  const handleConfirmBlur = useCallback((event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null
    if (next !== null && confirmWrapRef.current?.contains(next)) return
    cancelConfirm()
  }, [cancelConfirm])

  const handleConfirmKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      cancelConfirm()
    }
  }, [cancelConfirm])

  const dismissToIdle = useCallback(() => {
    setErrorReason('')
    setPhase('idle')
  }, [])

  if (phase === 'updating' && lockedVersion !== null) {
    return (
      <div className={styles['wrap']} data-update-badge="updating">
        <button
          type="button"
          className={styles['badgeBtn']}
          disabled
          aria-busy="true"
        >
          <SpinnerIcon />
          <span className={styles['label']}>{t('update.updating', { version: lockedVersion })}</span>
        </button>
      </div>
    )
  }

  if (phase === 'success' && lockedVersion !== null) {
    const text = restartRequired
      ? t('update.successRestart', { version: lockedVersion })
      : t('update.successReload', { version: lockedVersion })
    return (
      <div className={styles['wrap']} data-update-badge="success">
        <span className={`${styles['staticBadge']} ${styles['successBadge']}`} role="status">
          <span className={styles['label']}>{text}</span>
        </span>
      </div>
    )
  }

  if (info === null || candidateVersion === null || capability === null) {
    return null
  }

  const isPrereleaseGraduation = info.currentChannel !== 'latest' && info.targetChannel === 'latest'

  if (!capability.canSelfUpdate) {
    const fallbackHint = isPrereleaseGraduation
      ? t('update.tooltip.fallbackGraduate', {
          current: info.currentVersion,
          channel: info.currentChannel,
          version: candidateVersion,
        })
      : capability.reason === 'non-registry-source'
        ? t('update.tooltip.fallbackSource', {
            current: info.currentVersion,
            version: candidateVersion,
          })
        : t('update.tooltip.fallbackHost', {
            current: info.currentVersion,
            version: candidateVersion,
          })
    return (
      <div className={styles['wrap']} data-update-badge="fallback">
        <HoverHint label={fallbackHint} side="bottom" align="center">
          <span className={styles['staticBadge']} role="status">
            <span className={styles['dot']} aria-hidden="true" />
            <span className={styles['label']}>{t('update.fallback', { version: candidateVersion })}</span>
          </span>
        </HoverHint>
      </div>
    )
  }

  if (phase === 'error') {
    const reasonText = errorReason || t('update.error.unknown')
    const message = t('update.failed', { reason: reasonText })
    const retryHint = t('update.tooltip.retry', { version: candidateVersion })
    return (
      <div className={`${styles['wrap']} ${styles['confirmGroup']}`} data-update-badge="error">
        <HoverHint label={`${reasonText}\n${retryHint}`} side="bottom" tone="error" maxWidth={320}>
          <button
            type="button"
            className={`${styles['badgeBtn']} ${styles['errorBtn']}`}
            onClick={startUpdate}
          >
            <span className={styles['label']}>{message}</span>
          </button>
        </HoverHint>
        <button
          type="button"
          className={styles['cancelBtn']}
          aria-label={t('update.cancel')}
          onClick={dismissToIdle}
        >
          ×
        </button>
      </div>
    )
  }

  if (phase === 'confirm') {
    const confirmTip = isPrereleaseGraduation
      ? t('update.tooltip.graduate', {
          current: info.currentVersion,
          channel: info.currentChannel,
          version: candidateVersion,
        })
      : t('update.tooltip.confirm', {
          current: info.currentVersion,
          version: candidateVersion,
        })
    return (
      <div
        ref={confirmWrapRef}
        className={`${styles['wrap']} ${styles['confirmGroup']}`}
        data-update-badge="confirm"
        onBlur={handleConfirmBlur}
        onKeyDown={handleConfirmKeyDown}
      >
        <HoverHint label={confirmTip} side="bottom">
          <button
            type="button"
            className={`${styles['badgeBtn']} ${styles['confirmBtn']}`}
            onClick={startUpdate}
          >
            <span className={styles['label']}>{t('update.confirm', { version: candidateVersion })}</span>
          </button>
        </HoverHint>
        <button
          type="button"
          className={styles['cancelBtn']}
          aria-label={t('update.cancel')}
          onClick={cancelConfirm}
        >
          ×
        </button>
      </div>
    )
  }

  const availableTip = isPrereleaseGraduation
    ? t('update.tooltip.graduate', {
        current: info.currentVersion,
        channel: info.currentChannel,
        version: candidateVersion,
      })
    : t('update.tooltip.available', {
        current: info.currentVersion,
        version: candidateVersion,
      })

  return (
    <div className={styles['wrap']} data-update-badge="idle">
      <HoverHint label={availableTip} side="bottom">
        <button
          type="button"
          className={styles['badgeBtn']}
          onClick={() => setPhase('confirm')}
        >
          <span className={styles['dot']} aria-hidden="true" />
          <span className={styles['label']}>
            {isPrereleaseGraduation
              ? t('update.availableStable', { version: candidateVersion })
              : t('update.available', { version: candidateVersion })}
          </span>
        </button>
      </HoverHint>
    </div>
  )
}
