/**
 * Global subscription quota overview panel (browser half): renders every
 * configured, adapter-backed provider's quota snapshot in a responsive card
 * grid on the main Token Usage page (`pageView === 'quota'`).
 *
 * Fetches `/token-usage/quotas` on demand when the tab opens (never polls in
 * the background). Unconfigured and unsupported providers are omitted by the
 * host route; runtime errors stay as retryable cards.
 *
 * @module token-usage/client/GlobalQuotaPanel
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import {
  normalizeExcludedCostProviders,
  QUOTAS_PATH,
  type QuotaOverviewItem,
  type QuotaOverviewPayload,
  type QuotaWindow,
} from '../wire.ts'
import { localizedProviderLabel } from './format.ts'
import {
  formatQuotaClock,
  formatQuotaMoney,
  formatQuotaPercent,
  formatResetCountdown,
  quotaRemainingPercent,
  quotaSeverityOf,
  type QuotaSeverity,
} from './quota-format.ts'
import { errorDetail, errorText, TIER_LABEL_KEYS } from './QuotaButton.tsx'
import { MenuSelect } from './MenuSelect.tsx'
import styles from './GlobalQuotaPanel.module.css'
import surface from './surface.module.css'

export interface GlobalQuotaPanelProps {
  /** Open the plugin's settings card (used when the quota sub-component is disabled). */
  openPluginSettings?: (() => void) | undefined
  /** Effective provider route keys currently excluded from cost totals. */
  excludedCostProviders?: readonly string[] | undefined
  /** Immediate toggle callback for `excludedCostProviders`; omitted when read-only/unavailable. */
  onToggleProviderCost?: ((providerKey: string, includeInCost: boolean) => Promise<boolean> | void) | undefined
  t: TranslateNS<'token-usage'>
}

function looksLikeOverviewPayload(value: unknown): value is QuotaOverviewPayload {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  if (record.status === 'disabled') return typeof record.intervalSec === 'number'
  if (record.status === 'ok') {
    return typeof record.fetchedAt === 'number'
      && typeof record.intervalSec === 'number'
      && Array.isArray(record.items)
  }
  return false
}

async function fetchQuotaOverview(
  options: { forceRefresh?: boolean; provider?: string },
  signal: AbortSignal,
): Promise<QuotaOverviewPayload> {
  const params = new URLSearchParams()
  if (options.forceRefresh === true) params.set('refresh', '1')
  if (options.provider !== undefined && options.provider !== '') params.set('provider', options.provider)
  const encoded = params.toString()
  const url = encoded === '' ? QUOTAS_PATH : `${QUOTAS_PATH}?${encoded}`
  const response = await fetch(url, {
    headers: { accept: 'application/json' },
    signal,
  })
  if (response.status === 404) return { status: 'disabled', intervalSec: 60 }
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
  const value: unknown = await response.json()
  if (!looksLikeOverviewPayload(value)) throw new Error('unexpected quota overview response')
  return value
}

function RefreshIcon({ spinning }: { spinning: boolean }): ReactNode {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={spinning ? styles['spinning'] : undefined}
    >
      <path d="M13.5 8a5.5 5.5 0 1 1-1.35-3.6M13.5 2.5v2.4h-2.4" />
    </svg>
  )
}

function QuotaWindowCol({ window, t }: { window: QuotaWindow; t: TranslateNS<'token-usage'> }): ReactNode {
  const remaining = quotaRemainingPercent(window)
  const severity: QuotaSeverity = quotaSeverityOf(window)
  const label = window.balanceKind === 'recharge'
    ? t('quota.tier.recharge')
    : window.balanceKind === 'bonus'
      ? t('quota.tier.bonus')
      : window.name !== undefined && window.tier === 'other'
        ? window.name
        : t(TIER_LABEL_KEYS[window.tier])

  let value: string
  let meta: string | undefined
  if (window.tier === 'balance' && window.remainingValue !== undefined) {
    const unit = window.unit ?? 'cny'
    value = formatQuotaMoney(window.remainingValue, unit)
    if (window.maxValue !== undefined) meta = `/ ${formatQuotaMoney(window.maxValue, unit)}`
  } else {
    value = remaining !== undefined ? formatQuotaPercent(remaining) : '—'
  }
  const aux = window.resetAt !== undefined
    ? t('quota.resetIn', { time: formatResetCountdown(window.resetAt, Date.now()) })
    : undefined

  return (
    <div className={styles['col']}>
      <div className={styles['label']}>{label}</div>
      <div className={styles['value']}>
        {value}
        {meta !== undefined ? <span className={styles['meta']}> {meta}</span> : null}
      </div>
      {remaining !== undefined && (
        <div className={styles['bar']}>
          <div
            className={`${styles['fill']} ${styles[severity]}`}
            style={{ width: `${String(Math.round(remaining))}%` }}
          />
        </div>
      )}
      {aux !== undefined && (
        <div className={styles['aux']}>
          <span className={`${styles['dot']} ${styles[severity]}`} />
          {aux}
        </div>
      )}
    </div>
  )
}

function groupWindowsByCard(windows: readonly QuotaWindow[]): Array<{ card?: string; windows: QuotaWindow[] }> {
  const groups: Array<{ card?: string; windows: QuotaWindow[] }> = []
  for (const window of windows) {
    const last = groups[groups.length - 1]
    if (last !== undefined && (last.card ?? '') === (window.card ?? '')) {
      last.windows.push(window)
    } else {
      groups.push({ ...(window.card !== undefined ? { card: window.card } : {}), windows: [window] })
    }
  }
  return groups
}

function compareItems(left: QuotaOverviewItem, right: QuotaOverviewItem): number {
  const leftLabel = left.providerName ?? left.provider
  const rightLabel = right.providerName ?? right.provider
  return leftLabel.localeCompare(rightLabel) || left.provider.localeCompare(right.provider)
}

/**
 * Module-level overview cache & ephemeral refresh interval:
 * - Keeps the last successful snapshot across tab switches and page navigations
 *   so re-entering Subscriptions paints immediately with zero loading flash.
 * - `selectedIntervalSec` (default 60s; 0 = manual only) is purely in-memory
 *   (not persisted). It governs both the in-page timer while mounted and cache
 *   freshness on re-entry; unmounting always clears the timer so nothing polls
 *   in the background.
 */
interface CachedOverview {
  payload: QuotaOverviewPayload
  storedAt: number
}

const DEFAULT_INTERVAL_SEC = 60

const REFRESH_INTERVAL_OPTIONS = [
  { value: '0', sec: 0, labelKey: 'globalQuota.interval.off' },
  { value: '30', sec: 30, labelKey: 'globalQuota.interval.30s' },
  { value: '60', sec: 60, labelKey: 'globalQuota.interval.1m' },
  { value: '300', sec: 300, labelKey: 'globalQuota.interval.5m' },
  { value: '900', sec: 900, labelKey: 'globalQuota.interval.15m' },
] as const

let cachedOverview: CachedOverview | null = null
let selectedIntervalSec = DEFAULT_INTERVAL_SEC

/** Clear the module-level overview cache and reset interval (for tests). */
export function clearGlobalQuotaCache(): void {
  cachedOverview = null
  selectedIntervalSec = DEFAULT_INTERVAL_SEC
}

function shouldReuseCacheOnMount(entry: CachedOverview | null, intervalSec: number, now = Date.now()): boolean {
  if (entry === null) return false
  if (intervalSec <= 0) return true
  return now - entry.storedAt < intervalSec * 1000
}

export function GlobalQuotaPanel({
  openPluginSettings,
  excludedCostProviders,
  onToggleProviderCost,
  t,
}: GlobalQuotaPanelProps): ReactNode {
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>(() => (
    cachedOverview !== null ? 'ready' : 'loading'
  ))
  const [payload, setPayload] = useState<QuotaOverviewPayload | null>(() => (
    cachedOverview !== null ? cachedOverview.payload : null
  ))
  const [intervalSec, setIntervalSec] = useState<number>(() => selectedIntervalSec)
  const [errorMessage, setErrorMessage] = useState<string>('')
  const [refreshingAll, setRefreshingAll] = useState(false)
  const [refreshingProviders, setRefreshingProviders] = useState<ReadonlySet<string>>(() => new Set())
  const [pendingCostToggle, setPendingCostToggle] = useState<ReadonlySet<string>>(() => new Set())
  const [optimisticExcluded, setOptimisticExcluded] = useState<ReadonlyMap<string, boolean>>(() => new Map())
  const abortRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const excludedSet = useMemo(
    () => new Set(normalizeExcludedCostProviders(excludedCostProviders)),
    [excludedCostProviders],
  )

  useEffect(() => {
    setOptimisticExcluded(prev => {
      if (prev.size === 0) return prev
      let changed = false
      const next = new Map(prev)
      for (const [key, expected] of prev) {
        if (excludedSet.has(key) === expected) {
          next.delete(key)
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [excludedSet])

  const handleToggleCost = useCallback((cardProvider: string, routeKeys: readonly string[], nextInclude: boolean) => {
    if (onToggleProviderCost === undefined) return
    const nextExcluded = !nextInclude
    setPendingCostToggle(prev => {
      if (prev.has(cardProvider)) return prev
      const next = new Set(prev)
      next.add(cardProvider)
      return next
    })
    setOptimisticExcluded(prev => {
      const next = new Map(prev)
      for (const key of routeKeys) next.set(key, nextExcluded)
      return next
    })
    void (async () => {
      let ok = true
      for (const key of routeKeys) {
        try {
          const result = await Promise.resolve(onToggleProviderCost(key, nextInclude))
          if (result === false) ok = false
        } catch {
          ok = false
        }
      }
      if (!mountedRef.current) return
      if (!ok) {
        setOptimisticExcluded(prev => {
          const next = new Map(prev)
          for (const key of routeKeys) next.delete(key)
          return next
        })
      }
      setPendingCostToggle(prev => {
        if (!prev.has(cardProvider)) return prev
        const next = new Set(prev)
        next.delete(cardProvider)
        return next
      })
    })()
  }, [onToggleProviderCost])

  const handleIntervalChange = useCallback((nextValue: string) => {
    const matched = REFRESH_INTERVAL_OPTIONS.find(option => option.value === nextValue)
    const nextSec = matched !== undefined ? matched.sec : DEFAULT_INTERVAL_SEC
    selectedIntervalSec = nextSec
    setIntervalSec(nextSec)
  }, [])

  const loadAll = useCallback(async (forceRefresh: boolean, silent = false) => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    if (forceRefresh || silent) {
      setRefreshingAll(true)
    } else {
      setPhase(prev => (prev === 'ready' ? 'ready' : 'loading'))
    }
    try {
      const next = await fetchQuotaOverview({ forceRefresh }, controller.signal)
      if (controller.signal.aborted) return
      cachedOverview = { payload: next, storedAt: Date.now() }
      setPayload(next)
      setErrorMessage('')
      setPhase('ready')
    } catch (error) {
      if (controller.signal.aborted) return
      // Keep the cached snapshot visible if a background revalidation fails.
      if (cachedOverview === null) {
        setErrorMessage(error instanceof Error ? error.message : String(error))
        setPhase('error')
      }
    } finally {
      if (!controller.signal.aborted) {
        setRefreshingAll(false)
      }
    }
  }, [])

  // On mount: skip fetching when cache is fresh (or manual-only with existing cache);
  // otherwise load (silently over stale cache if one exists).
  useEffect(() => {
    if (shouldReuseCacheOnMount(cachedOverview, selectedIntervalSec)) {
      return () => {
        abortRef.current?.abort()
      }
    }
    const force = cachedOverview !== null && selectedIntervalSec > 0 && selectedIntervalSec < 60
    void loadAll(force, cachedOverview !== null)
    return () => {
      abortRef.current?.abort()
    }
  }, [loadAll])

  // While staying on this tab, auto-refresh at the chosen interval; unmounting
  // clears the timer immediately so nothing polls in the background.
  const isOk = phase === 'ready' && payload !== null && payload.status === 'ok'
  useEffect(() => {
    if (!isOk || intervalSec <= 0) return
    const timer = setInterval(() => {
      void loadAll(true, true)
    }, intervalSec * 1000)
    return () => {
      clearInterval(timer)
    }
  }, [isOk, intervalSec, loadAll])

  const refreshOne = useCallback(async (provider: string) => {
    setRefreshingProviders(prev => {
      if (prev.has(provider)) return prev
      const next = new Set(prev)
      next.add(provider)
      return next
    })
    const controller = new AbortController()
    try {
      const result = await fetchQuotaOverview({ forceRefresh: true, provider }, controller.signal)
      if (result.status === 'disabled') {
        cachedOverview = { payload: result, storedAt: Date.now() }
        setPayload(result)
        return
      }
      const updated = result.items.find(item => item.provider === provider)
      setPayload(prev => {
        if (prev === null || prev.status !== 'ok') return prev
        const previousItem = prev.items.find(item => item.provider === provider)
        const remaining = prev.items.filter(item => item.provider !== provider)
        if (updated !== undefined) {
          remaining.push(
            updated.mergedProviders === undefined && previousItem?.mergedProviders !== undefined
              ? { ...updated, mergedProviders: previousItem.mergedProviders }
              : updated,
          )
        }
        remaining.sort(compareItems)
        const merged: QuotaOverviewPayload = {
          ...prev,
          fetchedAt: result.fetchedAt,
          items: remaining,
        }
        cachedOverview = { payload: merged, storedAt: Date.now() }
        return merged
      })
    } catch {
      // Single-card refresh network errors keep the existing card state intact.
    } finally {
      setRefreshingProviders(prev => {
        if (!prev.has(provider)) return prev
        const next = new Set(prev)
        next.delete(provider)
        return next
      })
    }
  }, [])

  return (
    <section className={styles['panel']} data-page-view="quota" aria-label={t('page.view.quota')}>
      <div className={styles['toolbar']}>
        <p className={styles['subtitle']}>{t('globalQuota.subtitle')}</p>
        {phase === 'ready' && payload !== null && payload.status === 'ok' && (
          <div className={styles['actions']}>
            <span className={styles['updated']}>
              {t('quota.updatedAt', { time: formatQuotaClock(payload.fetchedAt) })}
            </span>
            <MenuSelect
              value={String(intervalSec)}
              options={REFRESH_INTERVAL_OPTIONS.map(option => ({
                value: option.value,
                label: t(option.labelKey),
              }))}
              ariaLabel={t('globalQuota.interval.label')}
              onChange={handleIntervalChange}
            />
            <button
              type="button"
              className={styles['refreshBtn']}
              disabled={refreshingAll}
              onClick={() => { void loadAll(true) }}
            >
              <RefreshIcon spinning={refreshingAll} />
              <span>{refreshingAll ? t('globalQuota.refreshing') : t('globalQuota.refreshAll')}</span>
            </button>
          </div>
        )}
      </div>

      {phase === 'loading' && (
        <div className={`${surface['surface']} ${styles['stateBox']}`}>
          <span>{t('globalQuota.loading')}</span>
        </div>
      )}

      {phase === 'error' && (
        <div className={`${surface['surface']} ${styles['stateBox']}`}>
          <span className={styles['stateError']}>
            {t('globalQuota.loadFailed', { message: errorMessage })}
          </span>
          <button
            type="button"
            className={styles['retryBtn']}
            onClick={() => { void loadAll(true) }}
          >
            {t('quota.retry')}
          </button>
        </div>
      )}

      {phase === 'ready' && payload !== null && payload.status === 'disabled' && (
        <div className={`${surface['surface']} ${styles['stateBox']}`} data-quota-state="disabled">
          <span>{t('globalQuota.disabled')}</span>
          {openPluginSettings !== undefined && (
            <button type="button" className={styles['retryBtn']} onClick={openPluginSettings}>
              {t('globalQuota.openPlugins')}
            </button>
          )}
        </div>
      )}

      {phase === 'ready' && payload !== null && payload.status === 'ok' && payload.items.length === 0 && (
        <div className={`${surface['surface']} ${styles['stateBox']}`} data-quota-state="empty">
          <span>{t('globalQuota.empty')}</span>
        </div>
      )}

      {phase === 'ready' && payload !== null && payload.status === 'ok' && payload.items.length > 0 && (
        <div className={styles['grid']}>
          {payload.items.map(item => {
            const label = localizedProviderLabel(item.provider, item.providerName, t)
            const groups = item.status === 'ok' ? groupWindowsByCard(item.windows) : []
            const isMultiCard = groups.length > 1
            const busy = refreshingAll || refreshingProviders.has(item.provider)
            const detail = item.status === 'error' ? errorDetail(item.error) : undefined
            const routeKeys = item.mergedProviders !== undefined && item.mergedProviders.length > 0
              ? [item.provider, ...item.mergedProviders]
              : [item.provider]
            const isCostExcluded = routeKeys.every(key => {
              const optimistic = optimisticExcluded.get(key)
              return optimistic !== undefined ? optimistic : excludedSet.has(key)
            })
            const isCostIncluded = !isCostExcluded
            const isCostPending = pendingCostToggle.has(item.provider)

            return (
              <article
                key={item.provider}
                className={`${surface['surface']} ${styles['card']} ${isMultiCard ? styles['cardWide'] : ''}`.trim()}
                data-quota-provider={item.provider}
              >
                <div className={styles['cardHead']}>
                  <div className={styles['cardTitleWrap']}>
                    <h3 className={styles['cardTitle']}>{label}</h3>
                    {item.status === 'ok' && item.planTier !== undefined && (
                      <span className={styles['cardPlan']}>· {item.planTier}</span>
                    )}
                    {isCostExcluded && (
                      <span className={styles['excludedBadge']}>{t('providerCost.excludedBadge')}</span>
                    )}
                  </div>
                  <div className={styles['cardHeadRight']}>
                    {onToggleProviderCost !== undefined && (
                      <label className={isCostIncluded ? `${styles['costSwitch']} ${styles['costSwitchOn']}` : styles['costSwitch']}>
                        <span className={styles['costSwitchLabel']} aria-hidden="true">
                          {t('providerCost.toggleLabel')}
                        </span>
                        <Switch
                          className={styles['compactSwitch']}
                          checked={isCostIncluded}
                          label={t('providerCost.toggleAria', { provider: label })}
                          disabled={isCostPending}
                          onChange={nextInclude => {
                            if (isCostPending) return
                            handleToggleCost(item.provider, routeKeys, nextInclude)
                          }}
                        />
                      </label>
                    )}
                    <span className={styles['cardTime']}>
                      {formatQuotaClock(item.fetchedAt)}
                    </span>
                    <button
                      type="button"
                      className={styles['cardRefreshBtn']}
                      aria-label={t('globalQuota.refreshOne')}
                      title={t('globalQuota.refreshOne')}
                      disabled={busy}
                      onClick={() => { void refreshOne(item.provider) }}
                    >
                      <RefreshIcon spinning={busy} />
                    </button>
                  </div>
                </div>

                {item.status === 'error'
                  ? (
                    <div className={styles['errorBody']}>
                      <span className={styles['errorText']}>{errorText(item.error, t)}</span>
                      {detail !== undefined && (
                        <span className={styles['errorDetail']} title={detail}>{detail}</span>
                      )}
                      <button
                        type="button"
                        className={styles['retryBtn']}
                        disabled={busy}
                        onClick={() => { void refreshOne(item.provider) }}
                      >
                        {t('quota.retry')}
                      </button>
                    </div>
                  )
                  : isMultiCard
                    ? (
                      <div className={styles['subcardGrid']}>
                        {groups.map((group, gi) => (
                          <div key={group.card ?? String(gi)} className={styles['subcard']}>
                            {group.card !== undefined && (
                              <div className={styles['subcardTitle']} title={group.card}>{group.card}</div>
                            )}
                            <div
                              className={styles['windowGrid']}
                              style={{ '--cols': String(Math.min(group.windows.length, 2)) } as CSSProperties}
                            >
                              {group.windows.map((window, index) => (
                                <QuotaWindowCol key={`${window.tier}:${String(index)}`} window={window} t={t} />
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    )
                    : (
                      <div
                        className={styles['windowGrid']}
                        style={{ '--cols': String(Math.min(Math.max(groups[0]?.windows.length ?? 1, 1), 3)) } as CSSProperties}
                      >
                        {(groups[0]?.windows ?? []).map((window, index) => (
                          <QuotaWindowCol key={`${window.tier}:${String(index)}`} window={window} t={t} />
                        ))}
                      </div>
                    )}
              </article>
            )
          })}
        </div>
      )}
    </section>
  )
}
