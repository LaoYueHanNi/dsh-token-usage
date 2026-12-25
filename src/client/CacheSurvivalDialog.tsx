/**
 * Global cache-expiry observation dialog opened from the FilterBar tail action
 * next to the pricing table. Shows every `(provider, modelFamily)` observed in
 * the rolling 45-day window, whether a one-way expiry warning threshold is
 * active or still collecting timeout misses, and per-route observation details
 * tucked into HoverHint badges.
 *
 * @module token-usage/client/CacheSurvivalDialog
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { CacheSurvivalOverviewPayload, CacheSurvivalOverviewRow } from '../wire.ts'
import { useAsyncResource } from './async-resource.ts'
import { formatIdleDurationFloor, formatPeakCountdown } from './CostPill.tsx'
import { localizedProviderLabel } from './format.ts'
import { HoverHint } from './HoverHint.tsx'
import { fetchStats } from './stats-client.ts'
import shared from './PricingDialog.module.css'
import styles from './CacheSurvivalDialog.module.css'

type FilterState = 'all' | 'fitted' | 'collecting'

function fetchCacheSurvivalOverview(signal: AbortSignal): Promise<CacheSurvivalOverviewPayload> {
  return fetchStats({ intent: 'cache-survival' }, { signal })
}

function shortModelTail(model: string): string {
  const idx = model.lastIndexOf('/')
  return idx >= 0 && idx < model.length - 1 ? model.slice(idx + 1) : model
}

function formatObservedTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const d = new Date(ms)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const min = String(d.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${min}`
}

function formatIdleBound(ms: number): string {
  const formatted = formatIdleDurationFloor(ms)
  return formatted.startsWith('<') ? '1m' : formatted
}

/** Format an idle duration with second precision when minute rounding would invert hit/miss bounds. */
function formatIdleSeconds(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  const totalSeconds = Math.max(1, Math.round(ms / 1000))
  if (totalSeconds < 60) return `${totalSeconds}s`
  const totalMinutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (totalMinutes < 60) return seconds > 0 ? `${totalMinutes}m ${seconds}s` : `${totalMinutes}m`
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`
}

function formatObservedBounds(
  maxHitIdleMs: number | undefined,
  minExpiredMissIdleMs: number | undefined,
): { maxHitText?: string; minMissText?: string } {
  if (maxHitIdleMs !== undefined && minExpiredMissIdleMs !== undefined) {
    const ceilHitMin = Math.ceil(maxHitIdleMs / 60_000)
    const floorMissMin = Math.floor(minExpiredMissIdleMs / 60_000)
    if (maxHitIdleMs < minExpiredMissIdleMs && ceilHitMin > floorMissMin) {
      return {
        maxHitText: formatIdleSeconds(maxHitIdleMs),
        minMissText: formatIdleSeconds(minExpiredMissIdleMs),
      }
    }
  }
  return {
    ...(maxHitIdleMs !== undefined ? { maxHitText: formatPeakCountdown(maxHitIdleMs) } : {}),
    ...(minExpiredMissIdleMs !== undefined ? { minMissText: formatIdleDurationFloor(minExpiredMissIdleMs) } : {}),
  }
}

function formatMissRange(row: CacheSurvivalOverviewRow): string | null {
  if (row.minExpiredMissIdleMs === undefined || row.maxExpiredMissIdleMs === undefined) return null
  if (row.maxExpiredMissIdleMs <= row.minExpiredMissIdleMs) return null
  const minText = formatIdleDurationFloor(row.minExpiredMissIdleMs)
  const maxText = formatPeakCountdown(row.maxExpiredMissIdleMs)
  return minText === maxText ? null : `${minText}–${maxText}`
}

function buildRowHint(
  row: CacheSurvivalOverviewRow,
  minMisses: number,
  t: TranslateNS<'token-usage'>,
): string {
  const parts: string[] = []
  if (row.status === 'fitted' && row.missFromMs !== undefined) {
    parts.push(t('cacheOverview.rowHint.fitted', {
      threshold: formatIdleBound(row.missFromMs),
      misses: String(row.expiredMissCount),
    }))
  } else {
    const remaining = Math.max(0, minMisses - row.expiredMissCount)
    parts.push(t('cacheOverview.rowHint.collecting', {
      current: String(row.expiredMissCount),
      required: String(minMisses),
      remaining: String(remaining),
    }))
  }
  const missRange = formatMissRange(row)
  if (missRange !== null) {
    parts.push(t('cacheOverview.rowHint.missRange', { span: missRange }))
  }
  if (row.absorbedMissCount > 0) {
    parts.push(t('cacheOverview.rowHint.absorbed', { count: String(row.absorbedMissCount) }))
  }
  parts.push(t('cacheOverview.rowHint.lastSample', { time: formatObservedTime(row.lastSampleAt) }))
  return parts.join('\n')
}

export function CacheSurvivalDialog({ onClose, t }: {
  onClose: () => void
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const backdropPress = useRef(false)
  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog !== null && !dialog.open && typeof dialog.showModal === 'function') {
      dialog.showModal()
      // Move initial focus onto the dialog container itself instead of the
      // first focusable button (the title `?` HoverHint), which would
      // otherwise open the tooltip immediately and cover the top table rows.
      dialog.focus({ preventScroll: true })
    }
  }, [])

  const [state, retry] = useAsyncResource<CacheSurvivalOverviewPayload>(
    fetchCacheSurvivalOverview,
    [],
    { retryToken: 0 },
  )
  const [filter, setFilter] = useState<FilterState>('all')

  const payload = state.status === 'ready' ? state.value : null
  const rows = payload?.rows ?? []
  const fittedCount = useMemo(() => rows.filter(r => r.status === 'fitted').length, [rows])
  const visibleRows = useMemo(
    () => (filter === 'all' ? rows : rows.filter(r => r.status === filter)),
    [rows, filter],
  )

  // Show the trailing model segment when unique within a provider; keep the
  // full gateway-prefixed id if two paths share the same tail.
  const duplicateTails = useMemo(() => {
    const counts = new Map<string, number>()
    for (const row of rows) {
      const key = `${row.provider}\0${shortModelTail(row.model)}`
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }, [rows])

  const providerGroups = useMemo(() => {
    const byProvider = new Map<string, {
      provider: string
      label: string
      rows: CacheSurvivalOverviewRow[]
      fittedCount: number
      totalSamples: number
    }>()
    for (const row of visibleRows) {
      let group = byProvider.get(row.provider)
      if (group === undefined) {
        group = {
          provider: row.provider,
          label: localizedProviderLabel(row.provider, payload?.providerNames?.[row.provider], t),
          rows: [],
          fittedCount: 0,
          totalSamples: 0,
        }
        byProvider.set(row.provider, group)
      }
      group.rows.push(row)
      if (row.status === 'fitted') group.fittedCount += 1
      group.totalSamples += row.sampleCount
    }
    return [...byProvider.values()].sort((a, b) => {
      if (a.fittedCount !== b.fittedCount) return b.fittedCount - a.fittedCount
      if (a.totalSamples !== b.totalSamples) return b.totalSamples - a.totalSamples
      return a.label.localeCompare(b.label)
    })
  }, [visibleRows, payload?.providerNames, t])

  return (
    <dialog
      ref={dialogRef}
      tabIndex={-1}
      className={`${shared['dialog']} ${styles['dialog']}`}
      aria-label={t('cacheOverview.title')}
      data-cache-survival-dialog
      onClose={event => { if (event.target === dialogRef.current) onClose() }}
      onMouseDown={event => { backdropPress.current = event.target === dialogRef.current }}
      onClick={event => {
        if (event.target === dialogRef.current && backdropPress.current) dialogRef.current?.close()
      }}
      onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
    >
      <div className={shared['dialogHead']}>
        <div className={styles['titleGroup']}>
          <span className={shared['dialogTitle']}>{t('cacheOverview.title')}</span>
          <HoverHint
            label={t('cacheOverview.ruleHint', {
              days: String(payload?.windowDays ?? 45),
              minMisses: String(payload?.minMisses ?? 2),
            })}
            side="bottom"
            align="start"
            maxWidth={320}
          >
            <button
              type="button"
              className={styles['helpBadge']}
              aria-label={t('card.hintBadgeAria')}
            >
              ?
            </button>
          </HoverHint>
          {payload !== null && (
            <span className={styles['summaryBadge']} data-cache-overview-summary>
              {t('cacheOverview.summary', { fitted: String(fittedCount), total: String(rows.length) })}
            </span>
          )}
        </div>
        <button
          type="button"
          className={shared['dialogClose']}
          aria-label={t('pricing.close')}
          onClick={() => dialogRef.current?.close()}
        >
          ✕
        </button>
      </div>

      {state.status === 'loading' && (
        <p className={styles['note']}>{t('loading')}</p>
      )}

      {state.status === 'error' && (
        <div className={styles['failRow']}>
          <p className={styles['note']}>{t('cacheOverview.loadFailed')}</p>
          <button type="button" className={styles['retryBtn']} onClick={retry}>{t('retry')}</button>
        </div>
      )}

      {payload !== null && rows.length === 0 && (
        <p className={styles['note']}>{t('cacheOverview.empty', { days: String(payload.windowDays) })}</p>
      )}

      {payload !== null && rows.length > 0 && (
        <>
          <div className={styles['toolbar']}>
            <div className={styles['filterGroup']} role="group" aria-label={t('cacheOverview.filter.label')}>
              {(['all', 'fitted', 'collecting'] as const).map(kind => (
                <button
                  key={kind}
                  type="button"
                  className={filter === kind ? `${styles['filterBtn']} ${styles['filterBtnActive']}` : styles['filterBtn']}
                  aria-pressed={filter === kind}
                  onClick={() => setFilter(kind)}
                >
                  {t(`cacheOverview.filter.${kind}`)}
                </button>
              ))}
            </div>
          </div>

          {visibleRows.length === 0
            ? <p className={styles['note']}>{t('cacheOverview.filterEmpty')}</p>
            : (
              <div className={shared['tableWrap']}>
                <table className={`${shared['table']} ${styles['table']}`}>
                  <thead>
                    <tr>
                      <th className={styles['routeCol']}>{t('cacheOverview.col.route')}</th>
                      <th className={styles['statusCol']}>{t('cacheOverview.col.status')}</th>
                      <th>{t('cacheOverview.col.samples')}</th>
                      <th>{t('cacheOverview.col.observed')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {providerGroups.flatMap(group => [
                      <tr
                        key={`group:${group.provider}`}
                        className={shared['groupRow']}
                        data-cache-overview-group={group.provider}
                      >
                        <td colSpan={4}>
                          <span className={styles['groupHead']}>
                            <span>{group.label}</span>
                            <span className={styles['groupCount']}>{group.rows.length}</span>
                          </span>
                        </td>
                      </tr>,
                      ...group.rows.map(row => {
                        const tail = shortModelTail(row.model)
                        const displayModel = (duplicateTails.get(`${row.provider}\0${tail}`) ?? 0) > 1
                          ? row.model
                          : tail
                        const obsParts: string[] = []
                        const bounds = formatObservedBounds(row.maxHitIdleMs, row.minExpiredMissIdleMs)
                        if (bounds.maxHitText !== undefined) {
                          obsParts.push(t('cacheOverview.obs.maxHit', { duration: bounds.maxHitText }))
                        }
                        if (bounds.minMissText !== undefined) {
                          const missKey = row.expiredMissCount > 1
                            ? 'cacheOverview.obs.missFrom'
                            : 'cacheOverview.obs.missAt'
                          obsParts.push(t(missKey, { duration: bounds.minMissText }))
                        }
                        const rowHint = buildRowHint(row, payload.minMisses, t)
                        return (
                          <tr key={`${row.provider}\0${row.model}`} data-cache-overview-row={row.status}>
                            <td className={styles['routeCol']}>
                              <span className={styles['modelName']} title={row.model}>{displayModel}</span>
                            </td>
                            <td className={styles['statusCol']}>
                              {row.status === 'fitted' && row.missFromMs !== undefined
                                ? (
                                  <span className={`${styles['statusBadge']} ${styles['statusFitted']}`}>
                                    <span className={styles['statusDot']} aria-hidden="true" />
                                    {t('cacheOverview.status.fitted', { threshold: formatIdleBound(row.missFromMs) })}
                                  </span>
                                )
                                : (
                                  <span className={`${styles['statusBadge']} ${styles['statusCollecting']}`}>
                                    <span className={styles['statusDot']} aria-hidden="true" />
                                    {t('cacheOverview.status.collecting', {
                                      current: String(row.expiredMissCount),
                                      required: String(payload.minMisses),
                                    })}
                                  </span>
                                )}
                            </td>
                            <td>
                              <span>{row.hitCount}</span>
                              <span className={styles['countMuted']}> / </span>
                              <span className={row.expiredMissCount >= payload.minMisses ? styles['countActive'] : styles['countMuted']}>
                                {row.expiredMissCount}
                              </span>
                            </td>
                            <td>
                              <span className={styles['obsCell']}>
                                <span>{obsParts.length > 0 ? obsParts.join(' · ') : '—'}</span>
                                <HoverHint label={rowHint} side="top" maxWidth={300}>
                                  <button
                                    type="button"
                                    className={styles['rowHintBtn']}
                                    aria-label={t('card.hintBadgeAria')}
                                  >
                                    ?
                                  </button>
                                </HoverHint>
                              </span>
                            </td>
                          </tr>
                        )
                      }),
                    ])}
                  </tbody>
                </table>
              </div>
            )}
        </>
      )}
    </dialog>
  )
}
