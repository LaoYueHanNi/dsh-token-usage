/**
 * Secondary management dialog for per-provider cost billing exclusions opened
 * from the `TokenUsageCard` settings form.
 *
 * Uses a native `<dialog>` (Esc closes, focus returns to opener, backdrop dims)
 * and loads the lightweight `fields=providers` route lazily on open so the
 * settings card stays compact and incurs zero extra network traffic until the
 * user chooses to manage providers.
 *
 * @module token-usage/client/ExcludedProvidersDialog
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import {
  STATS_PATH,
  encodeStatsQuery,
  excludedCostProvidersEqual,
  normalizeExcludedCostProviders,
} from '../wire.ts'
import { localizedProviderLabel } from './format.ts'
import shared from './PricingDialog.module.css'
import css from './ExcludedProvidersDialog.module.css'

/** Threshold above which a filter input appears inside the provider dialog. */
const SEARCH_THRESHOLD = 6

export interface ExcludedProvidersDialogProps {
  /** Currently effective excluded provider route keys from the settings store. */
  excludedCostProviders: readonly string[]
  /** Whether edits are locked (read-only host document or active migration). */
  locked: boolean
  /** Whether the settings document is read-only (shows an explanatory note). */
  readOnly: boolean
  /** Commit the full excluded provider list to the settings store. */
  onSave: (nextList: readonly string[]) => Promise<boolean>
  /** Called once the native `<dialog>` closes. */
  onClose: () => void
  /** Localized translator for the `token-usage` namespace. */
  t: TranslateNS<'token-usage'>
}

interface LedgerProvidersState {
  status: 'loading' | 'loaded' | 'failed'
  keys: readonly string[]
  names: Readonly<Record<string, string>>
}

/**
 * Secondary `<dialog>` listing the union of ledger providers and configured
 * excluded route keys, with per-provider switches and explicit Cancel/Save.
 */
export function ExcludedProvidersDialog({
  excludedCostProviders,
  locked,
  readOnly,
  onSave,
  onClose,
  t,
}: ExcludedProvidersDialogProps): ReactNode {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const backdropPress = useRef(false)
  const mounted = useRef(true)
  const savingRef = useRef(false)
  const opener = useRef<HTMLElement | null>(
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  )

  const effective = useMemo(
    () => normalizeExcludedCostProviders(excludedCostProviders),
    [excludedCostProviders],
  )
  const [draft, setDraft] = useState<string[] | undefined>(undefined)
  const [retainedOrphans, setRetainedOrphans] = useState<readonly string[]>([])
  const [query, setQuery] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)
  const [ledger, setLedger] = useState<LedgerProvidersState>({
    status: 'loading',
    keys: [],
    names: {},
  })

  // Open as a top-layer modal dialog on mount and restore focus on unmount.
  useEffect(() => {
    mounted.current = true
    const dialog = dialogRef.current
    if (dialog !== null && !dialog.open) dialog.showModal()
    return () => {
      mounted.current = false
      if (opener.current?.isConnected) opener.current.focus()
    }
  }, [])

  // Lazily fetch the full-ledger named providers list on dialog open.
  useEffect(() => {
    const controller = new AbortController()
    void (async () => {
      try {
        const response = await fetch(STATS_PATH + encodeStatsQuery({ fields: 'providers' }), {
          headers: { accept: 'application/json' },
          signal: controller.signal,
        })
        if (controller.signal.aborted) return
        if (response == null || !response.ok) {
          setLedger({ status: 'failed', keys: [], names: {} })
          return
        }
        const body = (await response.json()) as unknown
        if (controller.signal.aborted) return
        if (body === null || typeof body !== 'object') {
          setLedger({ status: 'failed', keys: [], names: {} })
          return
        }
        const record = body as { byProvider?: unknown; providerNames?: unknown }
        if (!Array.isArray(record.byProvider)) {
          setLedger({ status: 'failed', keys: [], names: {} })
          return
        }
        const keys: string[] = []
        for (const row of record.byProvider) {
          if (row !== null && typeof row === 'object') {
            const provider = (row as { provider?: unknown }).provider
            if (typeof provider === 'string' && provider !== '' && !keys.includes(provider)) {
              keys.push(provider)
            }
          }
        }
        const names: Record<string, string> = {}
        if (
          record.providerNames !== null
          && typeof record.providerNames === 'object'
          && !Array.isArray(record.providerNames)
        ) {
          for (const [k, v] of Object.entries(record.providerNames as Record<string, unknown>)) {
            if (typeof v === 'string' && v !== '') names[k] = v
          }
        }
        setLedger({ status: 'loaded', keys, names })
      } catch {
        if (!controller.signal.aborted) {
          setLedger({ status: 'failed', keys: [], names: {} })
        }
      }
    })()
    return () => { controller.abort() }
  }, [])

  const currentExcluded = draft ?? effective
  const dirty = draft !== undefined && !excludedCostProvidersEqual(draft, effective)
  const excludedSet = useMemo(() => new Set(currentExcluded), [currentExcluded])
  const ledgerSet = useMemo(() => new Set(ledger.keys), [ledger.keys])

  const unionKeys = useMemo(() => {
    const keys: string[] = []
    for (const key of ledger.keys) {
      if (key !== '' && !keys.includes(key)) keys.push(key)
    }
    for (const key of effective) {
      if (key !== '' && !keys.includes(key)) keys.push(key)
    }
    for (const key of currentExcluded) {
      if (key !== '' && !keys.includes(key)) keys.push(key)
    }
    for (const key of retainedOrphans) {
      if (key !== '' && !keys.includes(key)) keys.push(key)
    }
    return keys
  }, [ledger.keys, effective, currentExcluded, retainedOrphans])

  const showSearch = unionKeys.length >= SEARCH_THRESHOLD
  const normalizedQuery = query.trim().toLowerCase()
  const visibleKeys = useMemo(() => {
    if (!showSearch || normalizedQuery === '') return unionKeys
    return unionKeys.filter(key => {
      const displayName = localizedProviderLabel(key, ledger.names[key], t).toLowerCase()
      return displayName.includes(normalizedQuery) || key.toLowerCase().includes(normalizedQuery)
    })
  }, [showSearch, normalizedQuery, unionKeys, ledger.names, t])

  const hasNoHistory = ledger.status === 'loaded' && unionKeys.some(key => !ledgerSet.has(key))

  const toggleProvider = (providerKey: string, includeInCost: boolean, noHistory: boolean): void => {
    if (locked || savingRef.current) return
    if (includeInCost && noHistory) {
      setRetainedOrphans(prev => (prev.includes(providerKey) ? prev : [...prev, providerKey]))
    }
    const base = draft ?? effective
    const next = includeInCost
      ? base.filter(key => key !== providerKey)
      : normalizeExcludedCostProviders([...base, providerKey])
    setDraft(excludedCostProvidersEqual(next, effective) ? undefined : next)
    setSaveFailed(false)
  }

  const handleSave = async (): Promise<void> => {
    if (locked || !dirty || savingRef.current) return
    savingRef.current = true
    setSaving(true)
    setSaveFailed(false)
    try {
      const ok = await onSave(currentExcluded)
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

  const closeDialog = (): void => {
    if (savingRef.current) return
    dialogRef.current?.close()
  }

  return (
    <dialog
      ref={dialogRef}
      className={`${shared.dialog} ${css.dialog}`}
      aria-label={t('card.excludedProviders.dialogTitle')}
      data-excluded-providers-dialog="true"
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
        <h2 className={shared.dialogTitle}>{t('card.excludedProviders.dialogTitle')}</h2>
        <button
          type="button"
          className={shared.dialogClose}
          aria-label={t('card.excludedProviders.close')}
          disabled={saving}
          onClick={closeDialog}
        >
          ✕
        </button>
      </div>

      <p className={css.hint}>{t('card.excludedProviders.hint')}</p>
      {readOnly ? <p className={css.note} role="status">{t('card.readOnly')}</p> : null}

      {showSearch
        ? (
          <input
            type="search"
            className={css.searchInput}
            placeholder={t('card.excludedProviders.searchPlaceholder')}
            aria-label={t('card.excludedProviders.searchPlaceholder')}
            value={query}
            onChange={event => { setQuery(event.target.value) }}
          />
        )
        : null}

      <div className={css.body}>
        {ledger.status === 'failed' && unionKeys.length === 0
          ? <p className={css.error} role="alert">{t('card.excludedProviders.loadFailed')}</p>
          : ledger.status === 'loading' && unionKeys.length === 0
            ? <p className={css.empty} role="status">{t('card.excludedProviders.loading')}</p>
            : unionKeys.length === 0
              ? <p className={css.empty}>{t('card.excludedProviders.empty')}</p>
              : visibleKeys.length === 0
                ? <p className={css.empty}>{t('card.excludedProviders.noMatch')}</p>
                : (
                  <>
                    {ledger.status === 'failed'
                      ? <p className={css.error} role="alert">{t('card.excludedProviders.loadFailed')}</p>
                      : null}
                    <div
                      className={css.providerList}
                      role="list"
                      aria-label={t('card.excludedProviders.title')}
                    >
                  {visibleKeys.map(providerKey => {
                    const displayName = localizedProviderLabel(providerKey, ledger.names[providerKey], t)
                    const included = !excludedSet.has(providerKey)
                    const noHistory = ledger.status === 'loaded' && !ledgerSet.has(providerKey)
                    return (
                      <div
                        key={providerKey}
                        className={css.providerRow}
                        role="listitem"
                        data-provider-key={providerKey}
                      >
                        <span className={css.providerIdentity}>
                          <span className={css.providerName} title={providerKey}>{displayName}</span>
                          {displayName !== providerKey
                            ? <span className={css.providerKeyTag}>{providerKey}</span>
                            : null}
                          {!included
                            ? (
                              <span className={css.excludedBadge} data-excluded-badge="true">
                                {t('providerCost.excludedBadge')}
                              </span>
                            )
                            : null}
                          {noHistory
                            ? (
                              <span
                                className={css.noHistoryBadge}
                                title={t('card.excludedProviders.noHistoryHint')}
                              >
                                {t('card.excludedProviders.noHistory')}
                              </span>
                            )
                            : null}
                        </span>
                        <label className={included ? `${css.providerSwitch} ${css.providerSwitchOn}` : css.providerSwitch}>
                          <Switch
                            className={css.compactSwitch}
                            checked={included}
                            label={t('providerCost.toggleAria', { provider: displayName })}
                            disabled={locked || saving}
                            onChange={nextInclude => { toggleProvider(providerKey, nextInclude, noHistory) }}
                          />
                          <span className={css.providerSwitchLabel} aria-hidden="true">
                            {t('providerCost.toggleLabel')}
                          </span>
                        </label>
                      </div>
                    )
                  })}
                    </div>
                  </>
                )}
      </div>

      {hasNoHistory
        ? <p className={css.noHistoryNote}>{t('card.excludedProviders.noHistoryHint')}</p>
        : null}

      <div className={css.footer}>
        {saveFailed
          ? <p className={css.error} role="alert">{t('card.excludedProviders.saveFailed')}</p>
          : (
            <span className={css.footerSummary}>
              {currentExcluded.length > 0
                ? t('card.excludedProviders.summaryExcluded', { count: String(currentExcluded.length) })
                : t('card.excludedProviders.summaryAll')}
            </span>
          )}
        {locked
          ? (
            <button type="button" className={css.cancelBtn} onClick={closeDialog}>
              {t('card.excludedProviders.close')}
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
                {t('card.excludedProviders.cancel')}
              </button>
              <button
                type="button"
                className={css.saveBtn}
                disabled={!dirty || saving}
                onClick={() => { void handleSave() }}
              >
                {t(saving ? 'card.excludedProviders.saving' : 'card.excludedProviders.save')}
              </button>
            </div>
          )}
      </div>
    </dialog>
  )
}
