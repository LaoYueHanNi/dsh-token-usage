/**
 * Secondary management dialog for proactive light-reminder settings opened
 * from the `TokenUsageCard` settings form.
 *
 * Keeps the outer settings card to a single compact summary row as more alert
 * types are added over time. Uses a native `<dialog>` (Esc closes, focus
 * returns to opener, backdrop dims) mirroring `ExcludedProvidersDialog` and
 * `ProviderBudgetDialog`, and persists immediately on Save via the shared
 * `saveAlerts` write queue.
 *
 * @module token-usage/client/ProactiveAlertsDialog
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import {
  ALERTS_LEDGER_STORAGE_KEY,
  AlertsLedgerStore,
  alertsConfigEquals,
  type ProactiveAlertCategory,
} from '../alerts.ts'
import {
  PEAK_ALERT_LEAD_OPTIONS,
  type PeakAlertLeadMinutes,
  type ResolvedAlertsConfig,
} from '../wire.ts'
import { HoverHint } from './HoverHint.tsx'
import { MenuSelect } from './MenuSelect.tsx'
import {
  ALERTS_MUTE_CHANGED_EVENT,
  ALERTS_TEST_TRIGGER_EVENT,
  type AlertsTestTriggerDetail,
} from './proactive-alerts-controller.ts'
import shared from './PricingDialog.module.css'
import css from './ProactiveAlertsDialog.module.css'

function AlertHint({ label, ariaLabel }: { label: string; ariaLabel: string }): ReactNode {
  return (
    <HoverHint label={label} side="top" align="start" maxWidth={360}>
      <span
        className={css.helpBadge}
        tabIndex={0}
        role="note"
        aria-label={ariaLabel}
        onClick={event => {
          event.preventDefault()
          event.stopPropagation()
        }}
      >
        ?
      </span>
    </HoverHint>
  )
}

/** Count enabled reminder rules and total rules for compact summaries. */
export function countEnabledAlertItems(alerts: ResolvedAlertsConfig): { enabled: number; total: number } {
  const states = [
    alerts.peak.enabled,
    alerts.budget.enabled,
    alerts.contextAnomaly.enabled,
  ]
  return {
    enabled: states.filter(Boolean).length,
    total: states.length,
  }
}

/** Build a single-line human summary shared by the settings card and dialog footer. */
export function summarizeAlerts(alerts: ResolvedAlertsConfig, t: TranslateNS<'token-usage'>): string {
  if (!alerts.enabled) return t('card.alerts.summaryDisabled')
  const { enabled, total } = countEnabledAlertItems(alerts)
  const parts: string[] = []
  parts.push(
    enabled === 0
      ? t('card.alerts.summaryNoneEnabled')
      : t('card.alerts.summaryEnabledCount', { enabled: String(enabled), total: String(total) }),
  )
  const channels: string[] = []
  if (alerts.inAppToast) channels.push(t('card.alerts.summaryChannelToast'))
  if (alerts.osNotification) channels.push(t('card.alerts.summaryChannelOs'))
  if (channels.length === 0) {
    parts.push(t('card.alerts.summaryNoChannel'))
  } else {
    parts.push(...channels)
  }
  return parts.join(' · ')
}

function readNotificationPermission(): NotificationPermission | 'unsupported' {
  if (typeof window === 'undefined') return 'unsupported'
  const raw = (window as unknown as { Notification?: { permission?: NotificationPermission } }).Notification
  return raw?.permission ?? 'unsupported'
}

function cloneAlerts(source: ResolvedAlertsConfig): ResolvedAlertsConfig {
  return {
    enabled: source.enabled,
    inAppToast: source.inAppToast,
    osNotification: source.osNotification,
    peak: {
      enabled: source.peak.enabled,
      leadMinutes: source.peak.leadMinutes,
      notifyOffPeak: source.peak.notifyOffPeak,
    },
    budget: {
      enabled: source.budget.enabled,
    },
    contextAnomaly: {
      enabled: source.contextAnomaly.enabled,
    },
  }
}

export interface ProactiveAlertsDialogProps {
  /** Currently effective proactive-alert configuration. */
  alerts: ResolvedAlertsConfig
  /** Whether edits are locked (read-only host document or active migration). */
  locked: boolean
  /** Whether the settings document is read-only (shows an explanatory note). */
  readOnly: boolean
  /** Persist the full proactive-alert configuration immediately. */
  onSave: (nextAlerts: ResolvedAlertsConfig) => Promise<boolean>
  /** Called once the native `<dialog>` closes. */
  onClose: () => void
  /** Localized translator for the `token-usage` namespace. */
  t: TranslateNS<'token-usage'>
}

const TEST_FEEDBACK_DURATION_MS = 3_500

function categoryLabelKey(category: ProactiveAlertCategory):
  | 'card.alerts.category.peak'
  | 'card.alerts.category.budget'
  | 'card.alerts.category.context' {
  switch (category) {
    case 'peak':
      return 'card.alerts.category.peak'
    case 'budget':
      return 'card.alerts.category.budget'
    case 'context':
      return 'card.alerts.category.context'
  }
}

/**
 * Secondary `<dialog>` grouping the master toggle, delivery channels, and
 * extensible per-reminder rule cards.
 */
export function ProactiveAlertsDialog({
  alerts,
  locked,
  readOnly,
  onSave,
  onClose,
  t,
}: ProactiveAlertsDialogProps): ReactNode {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const closeBtnRef = useRef<HTMLButtonElement>(null)
  const backdropPress = useRef(false)
  const mounted = useRef(true)
  const savingRef = useRef(false)
  const testFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const ledgerRef = useRef<AlertsLedgerStore | null>(null)
  if (ledgerRef.current === null) {
    ledgerRef.current = new AlertsLedgerStore()
  }
  const opener = useRef<HTMLElement | null>(
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  )

  const [draft, setDraft] = useState<ResolvedAlertsConfig>(() => cloneAlerts(alerts))
  const [notifPermission, setNotifPermission] = useState<NotificationPermission | 'unsupported'>(
    () => readNotificationPermission(),
  )
  const [mutedCategories, setMutedCategories] = useState<ProactiveAlertCategory[]>(
    () => ledgerRef.current?.listMutedToday() ?? [],
  )
  const [testFeedback, setTestFeedback] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)

  useEffect(() => {
    mounted.current = true
    const dialog = dialogRef.current
    if (dialog !== null && !dialog.open) dialog.showModal()
    // Land initial focus on the Close button instead of the title's AlertHint,
    // preventing the tooltip from popping open immediately on dialog entry.
    closeBtnRef.current?.focus({ preventScroll: true })
    setMutedCategories(ledgerRef.current?.listMutedToday() ?? [])
    const onStorage = (event: StorageEvent): void => {
      if (event.key !== ALERTS_LEDGER_STORAGE_KEY && event.key !== null) return
      ledgerRef.current?.reloadFromStorage(event.key === null || event.newValue === null)
      setMutedCategories(ledgerRef.current?.listMutedToday() ?? [])
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', onStorage)
    }
    return () => {
      mounted.current = false
      if (testFeedbackTimerRef.current !== undefined) {
        clearTimeout(testFeedbackTimerRef.current)
        testFeedbackTimerRef.current = undefined
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('storage', onStorage)
      }
      if (opener.current?.isConnected) opener.current.focus()
    }
  }, [])

  useEffect(() => {
    setNotifPermission(readNotificationPermission())
  }, [draft.osNotification])

  const dirty = useMemo(() => !alertsConfigEquals(draft, alerts), [draft, alerts])
  const { enabled: enabledCount, total: totalCount } = useMemo(() => countEnabledAlertItems(draft), [draft])
  const controlsDisabled = locked || saving || !draft.enabled
  const noChannel = draft.enabled && !draft.inAppToast && !draft.osNotification

  const updateDraft = (updater: (prev: ResolvedAlertsConfig) => ResolvedAlertsConfig): void => {
    if (locked || savingRef.current) return
    setDraft(updater)
    setSaveFailed(false)
  }

  const toggleOsNotification = (checked: boolean): void => {
    updateDraft(prev => ({ ...prev, osNotification: checked }))
    if (checked && typeof window !== 'undefined') {
      const notif = (window as unknown as {
        Notification?: {
          permission?: NotificationPermission
          requestPermission?: () => Promise<NotificationPermission>
        }
      }).Notification
      if (notif?.permission === 'default' && typeof notif.requestPermission === 'function') {
        void notif.requestPermission()
          .then(perm => { if (mounted.current) setNotifPermission(perm) })
          .catch(() => { /* ignore permission errors */ })
      } else if (notif?.permission !== undefined) {
        setNotifPermission(notif.permission)
      }
    }
  }

  const handleSave = async (): Promise<void> => {
    if (locked || !dirty || savingRef.current) return
    savingRef.current = true
    setSaving(true)
    setSaveFailed(false)
    try {
      const ok = await onSave(draft)
      if (!mounted.current) return
      if (ok) {
        savingRef.current = false
        setSaving(false)
        dialogRef.current?.close()
        return
      }
      setSaveFailed(true)
    } catch {
      if (mounted.current) setSaveFailed(true)
    } finally {
      savingRef.current = false
      if (mounted.current) setSaving(false)
    }
  }

  const handleUnmuteAll = (): void => {
    ledgerRef.current?.clearMutedToday()
    setMutedCategories([])
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(ALERTS_MUTE_CHANGED_EVENT))
    }
  }

  const handleSendTest = (): void => {
    if (savingRef.current || typeof window === 'undefined') return
    const detail: AlertsTestTriggerDetail = {
      osNotification: draft.osNotification,
      result: { inAppSent: false, osSent: false },
    }
    window.dispatchEvent(new CustomEvent(ALERTS_TEST_TRIGGER_EVENT, { detail }))
    const inAppSent = detail.result?.inAppSent === true
    let osSent = detail.result?.osSent === true
    // If no host controller answered (e.g. isolated dialog preview), fall back to
    // firing an OS test notification directly when permitted.
    if (!inAppSent && !osSent && draft.osNotification) {
      const NotifCtor = (window as unknown as {
        Notification?: {
          permission?: NotificationPermission
          new (title: string, options?: NotificationOptions): { close?: () => void }
        }
      }).Notification
      if (typeof NotifCtor === 'function' && NotifCtor.permission === 'granted') {
        try {
          new NotifCtor(t('alerts.test.title'), {
            body: t('alerts.test.meta'),
            tag: 'dsh-token-usage:test-alert',
          })
          osSent = true
        } catch {
          osSent = false
        }
      }
    }
    const nextMessage = inAppSent && osSent
      ? t('card.alerts.test.sentBoth')
      : inAppSent
        ? t('card.alerts.test.sentInApp')
        : osSent
          ? t('card.alerts.test.sentOs')
          : t('card.alerts.test.unavailable')
    setTestFeedback(nextMessage)
    if (testFeedbackTimerRef.current !== undefined) {
      clearTimeout(testFeedbackTimerRef.current)
    }
    testFeedbackTimerRef.current = setTimeout(() => {
      testFeedbackTimerRef.current = undefined
      if (mounted.current) setTestFeedback(null)
    }, TEST_FEEDBACK_DURATION_MS)
  }

  const closeDialog = (): void => {
    if (savingRef.current) return
    dialogRef.current?.close()
  }

  return (
    <dialog
      ref={dialogRef}
      className={`${shared.dialog} ${css.dialog}`}
      aria-label={t('card.alerts.dialogTitle')}
      data-alerts-dialog="true"
      onClose={event => { if (event.target === dialogRef.current) onClose() }}
      onCancel={event => { if (event.target === dialogRef.current && savingRef.current) event.preventDefault() }}
      onMouseDown={event => { backdropPress.current = event.target === dialogRef.current }}
      onClick={event => {
        if (event.target === dialogRef.current && backdropPress.current && !savingRef.current) {
          dialogRef.current?.close()
        }
      }}
      onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
    >
      <div className={shared.dialogHead}>
        <span className={css.titleWithHint}>
          <h2 className={shared.dialogTitle}>{t('card.alerts.dialogTitle')}</h2>
          <AlertHint label={t('card.alerts.hint')} ariaLabel={t('card.hintBadgeAria')} />
        </span>
        <button
          ref={closeBtnRef}
          type="button"
          className={shared.dialogClose}
          aria-label={t('card.alerts.close')}
          disabled={saving}
          onClick={closeDialog}
        >
          ✕
        </button>
      </div>

      {readOnly ? <p className={css.note} role="status">{t('card.readOnly')}</p> : null}

      <div className={css.sections}>
        {mutedCategories.length > 0
          ? (
            <div className={css.mutedBanner} role="status" data-alerts-muted-banner="true">
              <span className={css.mutedText}>
                {t('card.alerts.mutedBanner', {
                  categories: mutedCategories.map(cat => t(categoryLabelKey(cat))).join(t('card.alerts.mutedSeparator')),
                })}
              </span>
              <button
                type="button"
                className={css.unmuteBtn}
                data-alerts-unmute-all="true"
                disabled={saving}
                onClick={handleUnmuteAll}
              >
                {t('card.alerts.unmuteAll')}
              </button>
            </div>
          )
          : null}

        <div className={css.masterRow}>
          <span className={css.itemTitle}>{t('card.alerts.enabled.label')}</span>
          <label className={css.switchWrap}>
            <Switch
              className={css.compactSwitch}
              checked={draft.enabled}
              label={t('card.alerts.enabled.label')}
              disabled={locked || saving}
              onChange={next => { updateDraft(prev => ({ ...prev, enabled: next })) }}
            />
          </label>
        </div>

        <section className={draft.enabled ? css.group : `${css.group} ${css.groupDisabled}`}>
          <div className={css.groupHead}>
            <h3 className={css.groupTitle}>{t('card.alerts.group.channels')}</h3>
          </div>
          <div className={css.channelGrid}>
            <div className={css.channelCard}>
              <span className={css.itemTitle}>{t('card.alerts.inAppToast.label')}</span>
              <label className={css.switchWrap}>
                <Switch
                  className={css.compactSwitch}
                  checked={draft.inAppToast}
                  label={t('card.alerts.inAppToast.label')}
                  disabled={controlsDisabled}
                  onChange={next => { updateDraft(prev => ({ ...prev, inAppToast: next })) }}
                />
              </label>
            </div>
            <div className={css.channelCard}>
              <span className={css.titleWithHint}>
                <span className={css.itemTitle}>{t('card.alerts.osNotification.label')}</span>
                <AlertHint label={t('card.alerts.osNotification.hint')} ariaLabel={t('card.hintBadgeAria')} />
              </span>
              <label className={css.switchWrap}>
                <Switch
                  className={css.compactSwitch}
                  checked={draft.osNotification}
                  label={t('card.alerts.osNotification.label')}
                  disabled={controlsDisabled}
                  onChange={toggleOsNotification}
                />
              </label>
            </div>
          </div>
          {draft.enabled && draft.osNotification && notifPermission === 'denied'
            ? <p className={css.statusHint} role="status">{t('card.alerts.osNotification.denied')}</p>
            : draft.enabled && draft.osNotification && notifPermission === 'unsupported'
              ? <p className={css.statusHint} role="status">{t('card.alerts.osNotification.unsupported')}</p>
              : null}
          {noChannel
            ? <p className={css.statusHint} role="status">{t('card.alerts.noChannelWarning')}</p>
            : null}
          <div className={css.testRow}>
            <button
              type="button"
              className={css.testBtn}
              data-alerts-test-btn="true"
              disabled={saving}
              onClick={handleSendTest}
            >
              {t('card.alerts.test.button')}
            </button>
            {testFeedback !== null
              ? <span className={css.testFeedback} role="status" data-alerts-test-feedback="true">{testFeedback}</span>
              : null}
          </div>
        </section>

        <section className={draft.enabled ? css.group : `${css.group} ${css.groupDisabled}`}>
          <div className={css.groupHead}>
            <h3 className={css.groupTitle}>{t('card.alerts.group.items')}</h3>
            <span className={css.groupMeta}>{`${enabledCount}/${totalCount}`}</span>
          </div>
          <div className={css.itemList} role="list" aria-label={t('card.alerts.group.items')}>
            <div className={css.itemCard} role="listitem" data-alert-item="peak">
              <div className={css.itemMain}>
                <span className={css.titleWithHint}>
                  <span className={css.itemTitle}>{t('card.alerts.peak.enabled.label')}</span>
                  <AlertHint label={t('card.alerts.peak.enabled.hint')} ariaLabel={t('card.hintBadgeAria')} />
                </span>
                <label className={css.switchWrap}>
                  <Switch
                    className={css.compactSwitch}
                    checked={draft.peak.enabled}
                    label={t('card.alerts.peak.enabled.label')}
                    disabled={controlsDisabled}
                    onChange={next => { updateDraft(prev => ({ ...prev, peak: { ...prev.peak, enabled: next } })) }}
                  />
                </label>
              </div>
              {draft.peak.enabled
                ? (
                  <div className={css.itemSubRow}>
                    <span className={css.leadSelectWrap}>
                      <label className={css.subLabel} htmlFor="alerts-dialog-peak-lead">
                        {t('card.alerts.peak.lead.label')}
                      </label>
                      <MenuSelect
                        id="alerts-dialog-peak-lead"
                        ariaLabel={t('card.alerts.peak.lead.label')}
                        value={String(draft.peak.leadMinutes)}
                        disabled={controlsDisabled}
                        options={PEAK_ALERT_LEAD_OPTIONS.map(minutes => ({
                          value: String(minutes),
                          label: t('card.alerts.peak.leadOption', { minutes: String(minutes) }),
                        }))}
                        onChange={next => {
                          const parsed = Number(next)
                          if (parsed === 5 || parsed === 10 || parsed === 15) {
                            updateDraft(prev => ({
                              ...prev,
                              peak: { ...prev.peak, leadMinutes: parsed as PeakAlertLeadMinutes },
                            }))
                          }
                        }}
                      />
                    </span>
                    <label className={css.checkLabel} htmlFor="alerts-dialog-peak-offpeak">
                      <input
                        id="alerts-dialog-peak-offpeak"
                        type="checkbox"
                        className={css.checkInput}
                        checked={draft.peak.notifyOffPeak}
                        disabled={controlsDisabled}
                        onChange={event => {
                          updateDraft(prev => ({
                            ...prev,
                            peak: { ...prev.peak, notifyOffPeak: event.target.checked },
                          }))
                        }}
                      />
                      <span>{t('card.alerts.peak.notifyOffPeak.label')}</span>
                    </label>
                  </div>
                )
                : null}
            </div>

            <div className={css.itemCard} role="listitem" data-alert-item="budget">
              <div className={css.itemMain}>
                <span className={css.titleWithHint}>
                  <span className={css.itemTitle}>{t('card.alerts.budget.enabled.label')}</span>
                  <AlertHint label={t('card.alerts.budget.enabled.hint')} ariaLabel={t('card.hintBadgeAria')} />
                </span>
                <label className={css.switchWrap}>
                  <Switch
                    className={css.compactSwitch}
                    checked={draft.budget.enabled}
                    label={t('card.alerts.budget.enabled.label')}
                    disabled={controlsDisabled}
                    onChange={next => { updateDraft(prev => ({ ...prev, budget: { enabled: next } })) }}
                  />
                </label>
              </div>
            </div>

            <div className={css.itemCard} role="listitem" data-alert-item="contextAnomaly">
              <div className={css.itemMain}>
                <span className={css.titleWithHint}>
                  <span className={css.itemTitle}>{t('card.alerts.contextAnomaly.enabled.label')}</span>
                  <AlertHint label={t('card.alerts.contextAnomaly.enabled.hint')} ariaLabel={t('card.hintBadgeAria')} />
                </span>
                <label className={css.switchWrap}>
                  <Switch
                    className={css.compactSwitch}
                    checked={draft.contextAnomaly.enabled}
                    label={t('card.alerts.contextAnomaly.enabled.label')}
                    disabled={controlsDisabled}
                    onChange={next => { updateDraft(prev => ({ ...prev, contextAnomaly: { enabled: next } })) }}
                  />
                </label>
              </div>
            </div>
          </div>
        </section>
      </div>

      <div className={css.footer}>
        {saveFailed
          ? <p className={css.error} role="alert">{t('card.alerts.saveFailed')}</p>
          : <span className={css.footerSummary}>{summarizeAlerts(draft, t)}</span>}
        {locked
          ? (
            <button type="button" className={css.cancelBtn} onClick={closeDialog}>
              {t('card.alerts.close')}
            </button>
          )
          : (
            <div className={css.footerActions}>
              <button
                type="button"
                className={css.cancelBtn}
                disabled={saving}
                onClick={closeDialog}
              >
                {t('card.alerts.cancel')}
              </button>
              <button
                type="button"
                className={css.saveBtn}
                disabled={!dirty || saving}
                onClick={() => { void handleSave() }}
              >
                {t(saving ? 'card.alerts.saving' : 'card.alerts.save')}
              </button>
            </div>
          )}
      </div>
    </dialog>
  )
}
