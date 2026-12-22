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
  DEFAULT_GLM_AUTO_REDEEM_CONFIG,
  GLM_AUTO_REDEEM_BEFORE_KEYS,
  QUOTA_GLM_AUTO_REDEEM_PATH,
  excludedCostProviderSet,
} from '../wire.ts'
import type {
  GlmAutoRedeemBefore,
  GlmAutoRedeemConfig,
  GlmAutoRedeemConfigPayload,
} from '../wire.ts'
import { localizedProviderLabel } from './format.ts'
import { errorText, formatQuotaClock, groupQuotaWindows } from './quota-format.ts'
import { REFRESH_INTERVAL_OPTIONS, useQuotaOverview } from './quota-overview.ts'
import { QuotaWindowColumn } from './QuotaWindowColumn.tsx'
import { GlmResetCardsRow } from './GlmResetCardsRow.tsx'
import { HoverHint } from './HoverHint.tsx'
import { MenuSelect } from './MenuSelect.tsx'
import styles from './GlobalQuotaPanel.module.css'
import surface from './surface.module.css'

export { clearGlobalQuotaCache } from './quota-overview.ts'

export interface GlobalQuotaPanelProps {
  /** Open the plugin's settings card (used when the quota sub-component is disabled). */
  openPluginSettings?: (() => void) | undefined
  /** Effective provider route keys currently excluded from cost totals. */
  excludedCostProviders?: readonly string[] | undefined
  /** Commit all routes behind this card together. Omitted when read-only/unavailable. */
  onToggleProviderCosts?: ((providerKeys: readonly string[], includeInCost: boolean) => Promise<boolean>) | undefined
  t: TranslateNS<'token-usage'>
}

const ZHIPU_CODING_PLAN_ADAPTER_ID = 'zhipu-coding-plan'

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

export function GlobalQuotaPanel({
  openPluginSettings,
  excludedCostProviders,
  onToggleProviderCosts,
  t,
}: GlobalQuotaPanelProps): ReactNode {
  const { resource, intervalSec, changeInterval, refreshingAll, refreshingProviders, refreshError, cardErrors, isStaleManual, refreshAll, refreshOne } = useQuotaOverview()
  const payload = resource.status === 'ready' ? resource.value : null
  const excludedSet = useMemo(() => excludedCostProviderSet(excludedCostProviders), [excludedCostProviders])
  const [costWrites, setCostWrites] = useState<ReadonlyMap<string, 'pending' | 'failed'>>(() => new Map())
  const [glmAutoRedeem, setGlmAutoRedeem] = useState<GlmAutoRedeemConfigPayload | null>(null)
  const [glmAutoRedeemSaving, setGlmAutoRedeemSaving] = useState(false)
  const [glmAutoRedeemError, setGlmAutoRedeemError] = useState(false)
  const mountedRef = useRef(true)
  const optimisticExcludedRef = useRef<Set<string>>(new Set(excludedSet))
  const pendingWritesRef = useRef<Map<string, { routeKeys: readonly string[]; includeInCost: boolean }>>(new Map())
  const writeQueueRef = useRef<Promise<void>>(Promise.resolve())
  const queueDepthRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const zhipuProviders = useMemo(
    () => (payload?.status === 'ok'
      ? payload.items
        .filter(item => item.adapterId === ZHIPU_CODING_PLAN_ADAPTER_ID)
        .map(item => item.provider)
      : []),
    [payload],
  )
  const hasZhipuCard = zhipuProviders.length > 0

  useEffect(() => {
    if (!hasZhipuCard) return
    let cancelled = false
    const loadGlmAutoRedeem = async (): Promise<void> => {
      try {
        const response = await fetch(QUOTA_GLM_AUTO_REDEEM_PATH, {
          headers: { accept: 'application/json' },
          cache: 'no-store',
        })
        if (!response.ok) return
        const data = (await response.json()) as GlmAutoRedeemConfigPayload
        if (!cancelled && (data.status === 'ok' || data.status === 'disabled')) {
          setGlmAutoRedeem(data)
        }
      } catch {
        // Ignore when quota sub-component route is absent in minimal/test environments.
      }
    }
    void loadGlmAutoRedeem()
    return () => { cancelled = true }
  }, [hasZhipuCard])

  const saveGlmAutoRedeem = useCallback(async (next: GlmAutoRedeemConfig): Promise<void> => {
    setGlmAutoRedeemSaving(true)
    setGlmAutoRedeemError(false)
    try {
      const response = await fetch(QUOTA_GLM_AUTO_REDEEM_PATH, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(next),
      })
      if (!response.ok) {
        if (mountedRef.current) setGlmAutoRedeemError(true)
        return
      }
      const data = (await response.json()) as GlmAutoRedeemConfigPayload
      if (data.status === 'ok' || data.status === 'disabled') {
        if (mountedRef.current) setGlmAutoRedeem(data)
        for (const provider of zhipuProviders) {
          void refreshOne(provider)
        }
      } else if (mountedRef.current) {
        setGlmAutoRedeemError(true)
      }
    } catch {
      if (mountedRef.current) setGlmAutoRedeemError(true)
    } finally {
      if (mountedRef.current) setGlmAutoRedeemSaving(false)
    }
  }, [refreshOne, zhipuProviders])

  // Keep the optimistic ref aligned with authoritative props for keys that are
  // not currently being saved/queued, so in-flight toggles never get reverted
  // by stale prop snapshots.
  useEffect(() => {
    const activeKeys = new Set<string>()
    for (const pending of pendingWritesRef.current.values()) {
      for (const key of pending.routeKeys) activeKeys.add(key)
    }
    const next = new Set(optimisticExcludedRef.current)
    for (const key of next) {
      if (!activeKeys.has(key) && !excludedSet.has(key)) next.delete(key)
    }
    for (const key of excludedSet) {
      if (!activeKeys.has(key)) next.add(key)
    }
    optimisticExcludedRef.current = next
  }, [excludedSet])

  const handleToggleCost = (provider: string, routeKeys: readonly string[], includeInCost: boolean): void => {
    if (onToggleProviderCosts === undefined || pendingWritesRef.current.has(provider)) return
    const prevExcluded = new Map<string, boolean>()
    for (const key of routeKeys) {
      prevExcluded.set(key, optimisticExcludedRef.current.has(key))
      if (includeInCost) optimisticExcludedRef.current.delete(key)
      else optimisticExcludedRef.current.add(key)
    }
    pendingWritesRef.current.set(provider, { routeKeys, includeInCost })
    setCostWrites(previous => new Map(previous).set(provider, 'pending'))

    const runTask = async (): Promise<void> => {
      let saved = false
      try {
        saved = await onToggleProviderCosts(routeKeys, includeInCost)
      } catch {
        saved = false
      }
      pendingWritesRef.current.delete(provider)
      if (!saved) {
        // Roll back only this card's route keys without touching other cards.
        for (const [key, wasExcluded] of prevExcluded) {
          if (wasExcluded) optimisticExcludedRef.current.add(key)
          else optimisticExcludedRef.current.delete(key)
        }
      }
      queueDepthRef.current -= 1
      if (!mountedRef.current) return
      setCostWrites(previous => {
        const next = new Map(previous)
        if (saved) next.delete(provider)
        else next.set(provider, 'failed')
        return next
      })
    }

    queueDepthRef.current += 1
    if (queueDepthRef.current === 1) {
      writeQueueRef.current = runTask()
    } else {
      writeQueueRef.current = writeQueueRef.current.then(runTask, runTask)
    }
  }

  return (
    <section className={styles['panel']} data-page-view="quota" aria-label={t('page.view.quota')}>
      <div className={styles['toolbar']}>
        <p className={styles['subtitle']}>{t('globalQuota.subtitle')}</p>
        {payload?.status === 'ok' && (
          <div className={styles['actions']}>
            <span
              className={isStaleManual ? `${styles['updated']} ${styles['updatedStale']}` : styles['updated']}
              data-stale={isStaleManual ? 'true' : undefined}
            >
              {t('quota.updatedAt', { time: formatQuotaClock(payload.fetchedAt) })}
            </span>
            <MenuSelect
              value={String(intervalSec)}
              options={REFRESH_INTERVAL_OPTIONS.map(option => ({
                value: option.value,
                label: t(option.labelKey),
              }))}
              ariaLabel={t('globalQuota.interval.label')}
              onChange={changeInterval}
            />
            <button
              type="button"
              className={isStaleManual ? `${styles['refreshBtn']} ${styles['refreshBtnStale']}` : styles['refreshBtn']}
              data-stale-prompt={isStaleManual ? 'true' : undefined}
              disabled={refreshingAll}
              onClick={() => { void refreshAll() }}
            >
              <RefreshIcon spinning={refreshingAll} />
              <span>{refreshingAll ? t('globalQuota.refreshing') : t('globalQuota.refreshAll')}</span>
            </button>
          </div>
        )}
      </div>

      {resource.status === 'loading' && (
        <div className={`${surface['surface']} ${styles['stateBox']}`}>
          <span>{t('globalQuota.loading')}</span>
        </div>
      )}

      {resource.status === 'error' && (
        <div className={`${surface['surface']} ${styles['stateBox']}`}>
          <span className={styles['stateError']}>
            {t('globalQuota.loadFailed', { message: resource.message })}
          </span>
          <button
            type="button"
            className={styles['retryBtn']}
            onClick={() => { void refreshAll() }}
          >
            {t('quota.retry')}
          </button>
        </div>
      )}

      {payload?.status === 'disabled' && (
        <div className={`${surface['surface']} ${styles['stateBox']}`} data-quota-state="disabled">
          <span>{t('globalQuota.disabled')}</span>
          <div className={styles['stateActions']}>
            <button
              type="button"
              className={styles['retryBtn']}
              disabled={refreshingAll}
              onClick={() => { void refreshAll() }}
            >
              {refreshingAll ? t('globalQuota.refreshing') : t('quota.retry')}
            </button>
            {openPluginSettings !== undefined && (
              <button type="button" className={styles['retryBtn']} onClick={openPluginSettings}>
                {t('globalQuota.openPlugins')}
              </button>
            )}
          </div>
        </div>
      )}

      {refreshError !== null && payload?.status === 'ok' && (
        <div className={`${surface['surface']} ${styles['stateBox']}`} role="alert">
          <span className={styles['stateError']}>
            {t('globalQuota.loadFailed', { message: refreshError })}
          </span>
          <button
            type="button"
            className={styles['retryBtn']}
            disabled={refreshingAll}
            onClick={() => { void refreshAll() }}
          >
            {t('quota.retry')}
          </button>
        </div>
      )}

      {payload?.status === 'ok' && payload.items.length === 0 && (
        <div className={`${surface['surface']} ${styles['stateBox']}`} data-quota-state="empty">
          <span>{t('globalQuota.empty')}</span>
        </div>
      )}

      {payload?.status === 'ok' && payload.items.length > 0 && (
        <div className={styles['grid']}>
          {payload.items.map(item => {
            const label = localizedProviderLabel(item.provider, item.providerName, t)
            const groups = item.status === 'ok' ? groupQuotaWindows(item.windows) : []
            const isMultiCard = groups.length > 1
            const busy = refreshingAll || refreshingProviders.has(item.provider)
            const routeKeys = [...new Set([item.provider, ...(item.mergedProviders ?? [])])]
            const excludedCount = routeKeys.filter(key => excludedSet.has(key)).length
            const isCostExcluded = excludedCount === routeKeys.length
            const isCostIncluded = excludedCount === 0
            const isCostMixed = !isCostIncluded && !isCostExcluded
            const costWrite = costWrites.get(item.provider)
            const cardRefreshError = cardErrors.get(item.provider)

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
                    {isCostMixed && (
                      <span className={styles['excludedBadge']}>{t('globalQuota.costMixed')}</span>
                    )}
                  </div>
                  <div className={styles['cardHeadRight']}>
                    {onToggleProviderCosts !== undefined && (
                      <label className={isCostIncluded ? `${styles['costSwitch']} ${styles['costSwitchOn']}` : styles['costSwitch']}>
                        <span className={styles['costSwitchLabel']} aria-hidden="true">
                          {t('providerCost.toggleLabel')}
                        </span>
                        <Switch
                          className={styles['compactSwitch']}
                          checked={isCostIncluded}
                          label={isCostMixed
                            ? t('providerCost.toggleMixedAria', { provider: label })
                            : t('providerCost.toggleAria', { provider: label })}
                          disabled={costWrite === 'pending'}
                          onChange={nextInclude => {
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

                {costWrite === 'failed' && (
                  <span className={styles['errorText']} role="alert">{t('globalQuota.costSaveFailed')}</span>
                )}

                {cardRefreshError !== undefined && (
                  <span className={styles['errorText']} role="alert">
                    {t('globalQuota.loadFailed', { message: cardRefreshError })}
                  </span>
                )}

                {item.status === 'error'
                  ? (
                    <div className={styles['errorBody']}>
                      <span className={styles['errorText']}>{errorText(item.error, t)}</span>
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
                                <QuotaWindowColumn key={`${window.tier}:${String(index)}`} window={window} t={t} styles={styles} />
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
                          <QuotaWindowColumn key={`${window.tier}:${String(index)}`} window={window} t={t} styles={styles} />
                        ))}
                      </div>
                    )}

                {item.status === 'ok' && item.resetCards !== undefined && (
                  <GlmResetCardsRow resetCards={item.resetCards} t={t} />
                )}
                {item.adapterId === ZHIPU_CODING_PLAN_ADAPTER_ID && glmAutoRedeem?.status !== 'disabled' && (() => {
                  const effective = glmAutoRedeem?.status === 'ok'
                    ? glmAutoRedeem.config
                    : DEFAULT_GLM_AUTO_REDEEM_CONFIG
                  const canWrite = (glmAutoRedeem?.status === 'ok' ? glmAutoRedeem.settingsWritable : false)
                    && !glmAutoRedeemSaving
                  const beforeOptions = GLM_AUTO_REDEEM_BEFORE_KEYS.map(key => ({
                    value: key,
                    label: t('card.glmAutoRedeem.beforeOption', {
                      before: t(`quota.resetCards.before.${key}` as Parameters<typeof t>[0]),
                    }),
                  }))
                  return (
                    <div className={styles['glmAutoRedeemBar']} data-glm-auto-redeem-section="true">
                      <div className={styles['glmAutoRedeemControls']}>
                        <label className={styles['glmAutoRedeemToggle']}>
                          <Switch
                            className={styles['compactSwitch']}
                            checked={effective.enabled}
                            disabled={!canWrite}
                            label={t('card.glmAutoRedeem.enableLabel')}
                            onChange={checked => {
                              void saveGlmAutoRedeem({
                                enabled: checked,
                                before: effective.before,
                              })
                            }}
                          />
                          <span className={styles['glmAutoRedeemLabel']}>{t('card.glmAutoRedeem.enableLabel')}</span>
                        </label>
                        <HoverHint label={t('card.glmAutoRedeem.hint')} side="top" align="start" maxWidth={420}>
                          <span
                            className={styles['helpBadge']}
                            tabIndex={0}
                            role="note"
                            aria-label={t('card.hintBadgeAria')}
                            onClick={event => {
                              event.preventDefault()
                              event.stopPropagation()
                            }}
                          >
                            ?
                          </span>
                        </HoverHint>
                        <div className={styles['glmAutoRedeemSelect']}>
                          <MenuSelect
                            id={`global-quota-glm-auto-redeem-before-${item.provider}`}
                            ariaLabel={t('card.glmAutoRedeem.beforeLabel')}
                            value={effective.before}
                            disabled={!canWrite || !effective.enabled}
                            options={beforeOptions}
                            onChange={next => {
                              void saveGlmAutoRedeem({
                                enabled: effective.enabled,
                                before: next as GlmAutoRedeemBefore,
                              })
                            }}
                          />
                        </div>
                      </div>
                      {glmAutoRedeemError && (
                        <p className={styles['glmAutoRedeemError']} role="alert">
                          {t('card.glmAutoRedeem.saveFailed')}
                        </p>
                      )}
                    </div>
                  )
                })()}
              </article>
            )
          })}
        </div>
      )}
    </section>
  )
}
