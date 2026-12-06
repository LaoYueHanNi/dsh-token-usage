/**
 * Activity habits card body (browser half): renders the 3-tile summary strip
 * (global streak, peak hours, off-peak share with weekday-share fallback), the
 * 24-hour distribution micro bar chart with optional peak-hour backdrop bands
 * and hover/focus tooltip, and two compact habit rows (weekday vs weekend
 * split, top model + subagent delegation).
 *
 * @module token-usage/client/ActivityInsightsCard
 */

import { useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { ActivityHourBucket, ActivityInsights } from '../wire.ts'
import { formatTokens } from './format.ts'
import styles from './ActivityInsightsCard.module.css'

/** Fixed tick labels beneath the 24-hour micro bar chart. */
const HOUR_TICKS = ['00', '06', '12', '18', '23'] as const

/** Props accepted by {@link ActivityInsightsCard}. */
export interface ActivityInsightsCardProps {
  activity: ActivityInsights
  t: TranslateNS<'token-usage'>
}

function padHour(hour: number): string {
  return String(hour).padStart(2, '0')
}

function formatHourRange(startHour: number, endHour: number): string {
  return `${padHour(startHour)}:00–${padHour(endHour)}:00`
}

function normalizeHours(hours: readonly ActivityHourBucket[]): ActivityHourBucket[] {
  const byHour = new Map<number, ActivityHourBucket>()
  for (const bucket of hours) {
    byHour.set(bucket.hour, bucket)
  }
  return Array.from({ length: 24 }, (_, hour) => (
    byHour.get(hour) ?? { hour, requests: 0, tokens: 0, peakRequests: 0 }
  ))
}

function tooltipAlignOf(hour: number): 'left' | 'center' | 'right' {
  if (hour <= 5) return 'left'
  if (hour >= 18) return 'right'
  return 'center'
}

function tooltipAlignClass(align: 'left' | 'center' | 'right'): string {
  if (align === 'left') return styles['tooltipLeft'] ?? ''
  if (align === 'right') return styles['tooltipRight'] ?? ''
  return styles['tooltipCenter'] ?? ''
}

/**
 * Render the Activity Insights card contents inside the dashboard panel shell.
 * @param props - aggregated activity habits and locale translator.
 */
export function ActivityInsightsCard({ activity, t }: ActivityInsightsCardProps): ReactNode {
  const [activeHour, setActiveHour] = useState<number | null>(null)

  const streakZero = activity.streak.current === 0 && activity.streak.longest === 0
  const hasPeakWindow = activity.totalRequests > 0
    && activity.peakWindow !== undefined
    && activity.peakWindow.requests > 0
  const peakWindowPct = hasPeakWindow && activity.peakWindow !== undefined
    ? Math.round((activity.peakWindow.requests / activity.totalRequests) * 100)
    : 0

  const peakSplit = activity.peakSplit
  const peakSplitTotal = peakSplit !== undefined
    ? peakSplit.peakRequests + peakSplit.offPeakRequests
    : 0
  const hasPeakSplit = peakSplit !== undefined && peakSplitTotal > 0
  const offPeakPct = hasPeakSplit && peakSplit !== undefined
    ? Math.round((peakSplit.offPeakRequests / peakSplitTotal) * 100)
    : 0
  const peakPct = 100 - offPeakPct

  const dayKindTotal = activity.dayKind.weekdayRequests + activity.dayKind.weekendRequests
  const weekdayPct = dayKindTotal > 0
    ? Math.round((activity.dayKind.weekdayRequests / dayKindTotal) * 100)
    : 0
  const weekendPct = dayKindTotal > 0 ? 100 - weekdayPct : 0

  const hourBuckets = normalizeHours(activity.hours)
  const peakHours = new Set(activity.peakScheduleHours)
  const maxRequests = hourBuckets.reduce((max, bucket) => Math.max(max, bucket.requests), 0)

  const delegationTotal = activity.delegation.mainRequests + activity.delegation.subagentRequests
  const subagentPct = delegationTotal > 0
    ? Math.round((activity.delegation.subagentRequests / delegationTotal) * 100)
    : 0

  const handleBarKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === 'Escape') {
      setActiveHour(null)
    }
  }

  return (
    <div className={styles['root']}>
      <div className={styles['summaryGrid']}>
        <div className={styles['summaryTile']}>
          <div className={styles['tileHead']}>
            <span className={styles['tileLabel']}>{t('activity.streak.label')}</span>
            <span className={styles['globalBadge']}>{t('activity.streak.globalBadge')}</span>
          </div>
          <div className={styles['tileValue']}>
            {t('activity.streak.days', { count: activity.streak.current.toLocaleString() })}
          </div>
          <div className={styles['tileSub']}>
            {streakZero
              ? '—'
              : t('activity.streak.longest', { count: activity.streak.longest.toLocaleString() })}
          </div>
        </div>

        <div className={styles['summaryTile']}>
          <div className={styles['tileHead']}>
            <span className={styles['tileLabel']}>{t('activity.peakWindow.label')}</span>
          </div>
          <div className={styles['tileValue']}>
            {hasPeakWindow && activity.peakWindow !== undefined
              ? formatHourRange(activity.peakWindow.startHour, activity.peakWindow.endHour)
              : '—'}
          </div>
          <div className={styles['tileSub']}>
            {hasPeakWindow
              ? t('activity.peakWindow.share', { pct: String(peakWindowPct) })
              : '—'}
          </div>
        </div>

        <div className={styles['summaryTile']}>
          <div className={styles['tileHead']}>
            <span className={styles['tileLabel']}>
              {hasPeakSplit ? t('activity.offPeak.label') : t('activity.weekdayShare.label')}
            </span>
          </div>
          <div className={styles['tileValue']}>
            {hasPeakSplit
              ? `${offPeakPct}%`
              : dayKindTotal > 0
                ? `${weekdayPct}%`
                : '—'}
          </div>
          <div className={styles['tileSub']}>
            {hasPeakSplit
              ? t('activity.offPeak.peakSub', { pct: String(peakPct) })
              : dayKindTotal > 0
                ? t('activity.weekdayShare.weekendSub', { pct: String(weekendPct) })
                : '—'}
          </div>
        </div>
      </div>

      {activity.totalRequests === 0
        ? (
          <div className={styles['emptyState']} data-activity-empty="true">
            {t('activity.empty')}
          </div>
        )
        : (
          <>
            <div className={styles['chartSection']}>
              <div className={styles['chartHead']}>
                <span className={styles['chartTitle']}>{t('activity.hourly.title')}</span>
                {peakHours.size > 0 && (
                  <span className={styles['peakLegend']} data-peak-legend="true">
                    <span className={styles['peakSwatch']} aria-hidden="true" />
                    {t('activity.hourly.peakLegend')}
                  </span>
                )}
              </div>

              <div
                className={styles['barsGrid']}
                role="group"
                aria-label={t('activity.hourly.aria')}
              >
                {hourBuckets.map(bucket => {
                  const isPeakHour = peakHours.has(bucket.hour)
                  const heightPct = bucket.requests > 0 && maxRequests > 0
                    ? Math.max(8, Math.round((bucket.requests / maxRequests) * 100))
                    : 0
                  const range = formatHourRange(bucket.hour, bucket.hour + 1)
                  const isActive = activeHour === bucket.hour
                  const align = tooltipAlignOf(bucket.hour)
                  const slotClass = isPeakHour
                    ? `${styles['barSlot']} ${styles['barSlotPeak']}`
                    : styles['barSlot']
                  const barClass = bucket.peakRequests > 0
                    ? `${styles['bar']} ${styles['barPeak']}`
                    : styles['bar']
                  const ariaLabel = t('activity.hourly.barAria', {
                    range,
                    requests: bucket.requests.toLocaleString(),
                    tokens: t('activity.hourly.tooltipTokens', { tokens: formatTokens(bucket.tokens) }),
                  })
                  return (
                    <button
                      key={bucket.hour}
                      type="button"
                      tabIndex={0}
                      className={slotClass}
                      aria-label={ariaLabel}
                      data-hour={bucket.hour}
                      data-peak-band={isPeakHour ? 'true' : undefined}
                      onMouseEnter={() => setActiveHour(bucket.hour)}
                      onMouseLeave={() => setActiveHour(prev => (prev === bucket.hour ? null : prev))}
                      onFocus={() => setActiveHour(bucket.hour)}
                      onBlur={() => setActiveHour(prev => (prev === bucket.hour ? null : prev))}
                      onKeyDown={handleBarKeyDown}
                    >
                      {bucket.requests > 0
                        ? <span className={barClass} style={{ height: `${heightPct}%` }} aria-hidden="true" />
                        : <span className={styles['barZero']} aria-hidden="true" />}
                      {isActive && (
                        <div
                          role="tooltip"
                          data-align={align}
                          className={`${styles['tooltip']} ${tooltipAlignClass(align)}`}
                        >
                          <div className={styles['tipRange']}>{range}</div>
                          <div className={styles['tipMeta']}>
                            {t('activity.hourly.tooltipRequests', { count: bucket.requests.toLocaleString() })}
                            {' · '}
                            {t('activity.hourly.tooltipTokens', { tokens: formatTokens(bucket.tokens) })}
                          </div>
                          {bucket.peakRequests > 0 && (
                            <div className={styles['tipPeak']}>
                              {t('activity.hourly.tooltipPeak', { count: bucket.peakRequests.toLocaleString() })}
                            </div>
                          )}
                        </div>
                      )}
                    </button>
                  )
                })}
              </div>

              <div className={styles['ticks']} aria-hidden="true">
                {HOUR_TICKS.map(tick => (
                  <span key={tick}>{tick}</span>
                ))}
              </div>
            </div>

            <div className={styles['habits']}>
              <div className={styles['dayKindRow']}>
                <div
                  className={styles['splitTrack']}
                  role="img"
                  aria-label={t('activity.dayKind.aria')}
                >
                  {weekdayPct > 0 && (
                    <span
                      className={styles['splitWeekday']}
                      style={{ width: `${weekdayPct}%` }}
                    />
                  )}
                  {weekendPct > 0 && (
                    <span
                      className={styles['splitWeekend']}
                      style={{ width: `${weekendPct}%` }}
                    />
                  )}
                </div>
                <span className={styles['dayKindText']}>
                  {t('activity.dayKind.summary', {
                    weekday: String(weekdayPct),
                    weekend: String(weekendPct),
                  })}
                </span>
              </div>

              <div className={styles['habitMetaRow']}>
                {activity.topModel !== undefined && (
                  <span className={styles['modelWrap']}>
                    <span className={styles['modelLabel']}>{t('activity.topModel.label')}</span>
                    <span className={styles['modelName']} title={activity.topModel.model}>
                      {activity.topModel.model}
                    </span>
                    <span className={styles['modelShare']}>
                      ({Math.round(activity.topModel.share * 100)}%)
                    </span>
                  </span>
                )}
                <span className={styles['delegationText']}>
                  {activity.delegation.subagentRequests === 0
                    ? t('activity.delegation.mainOnly')
                    : t('activity.delegation.subagentShare', {
                      pct: subagentPct === 0 ? '<1' : String(subagentPct),
                    })}
                </span>
              </div>
            </div>
          </>
        )}
    </div>
  )
}
