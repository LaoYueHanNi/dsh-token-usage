/**
 * Compact global spending budget status strip mounted below the KPI grid on
 * both the full Usage Analytics page and the Settings section. Self-gates to
 * `null` when no limit is configured for the active currency.
 *
 * @module token-usage/client/BudgetBar
 */

import { Fragment, type ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { BudgetLevel, BudgetPeriodStatus, BudgetSnapshot, ProviderBudgetStatus } from '../wire.ts'
import { formatBudgetAmount, formatBudgetPair, localizedProviderLabel } from './format.ts'
import styles from './BudgetBar.module.css'
import surface from './surface.module.css'

/** Monthly spending linear projection result. */
export interface MonthlyBudgetProjection {
  projected: number
  overLimit: boolean
}

/**
 * Linearly extrapolate month-end spending from month-to-date spent and local
 * calendar day (`spent / elapsedDays * totalDaysInMonth`). Returns `null` when
 * pricing is unready, the period is not monthly, spent is non-positive, or
 * inputs are non-finite.
 */
export function projectMonthlyBudget(
  item: BudgetPeriodStatus,
  costReady: boolean,
  now: () => Date = () => new Date(),
): MonthlyBudgetProjection | null {
  if (
    !costReady
    || item.period !== 'monthly'
    || item.spent === null
    || !Number.isFinite(item.spent)
    || item.spent <= 0
    || !Number.isFinite(item.limit)
    || item.limit <= 0
  ) {
    return null
  }
  const today = now()
  const elapsedDays = today.getDate()
  const totalDaysInMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate()
  if (!Number.isFinite(elapsedDays) || elapsedDays <= 0 || !Number.isFinite(totalDaysInMonth) || totalDaysInMonth <= 0) {
    return null
  }
  const projected = (item.spent / elapsedDays) * totalDaysInMonth
  if (!Number.isFinite(projected) || projected <= 0) return null
  return { projected, overLimit: projected > item.limit }
}

/** Props for {@link BudgetBar}. */
export interface BudgetBarProps {
  /** Global spending budget snapshot; omitted or empty periods renders nothing. */
  budget?: BudgetSnapshot | undefined
  /** Optional navigation callback to the plugin settings card. */
  onOpenSettings?: (() => void) | undefined
  /** Optional clock override for deterministic tests. */
  now?: (() => Date) | undefined
  t: TranslateNS<'token-usage'>
}

/**
 * Compute progress bar fill percentage in `[0, 100]`: unavailable or zero
 * spent stays `0%`; any positive spent clamps into `[2%, 100%]` so tiny
 * positive progress remains perceptible.
 * @param item - evaluated period status.
 * @param costReady - whether pricing is ready for cost calculation.
 */
export function budgetFillPercent(item: BudgetPeriodStatus, costReady: boolean): number {
  if (!costReady || item.spent === null || item.ratio === null || item.spent <= 0) return 0
  const pct = item.ratio * 100
  if (!Number.isFinite(pct) || pct <= 0) return 0
  return Math.max(2, Math.min(100, pct))
}

function periodClasses(level: BudgetLevel | null, ready: boolean): {
  dot: string
  fill: string
  pct: string
} {
  if (!ready || level === null) {
    return { dot: styles['dotUnavailable']!, fill: styles['fillUnavailable']!, pct: styles['pctOk']! }
  }
  switch (level) {
    case 'exceeded':
      return { dot: styles['dotExceeded']!, fill: styles['fillExceeded']!, pct: styles['pctExceeded']! }
    case 'warn':
      return { dot: styles['dotWarn']!, fill: styles['fillWarn']!, pct: styles['pctWarn']! }
    case 'ok':
      return { dot: styles['dotOk']!, fill: styles['fillOk']!, pct: styles['pctOk']! }
  }
}

function pickMostUrgentPeriod(periods: readonly BudgetPeriodStatus[]): BudgetPeriodStatus | undefined {
  let chosen = periods[0]
  for (const period of periods) {
    if (period.ratio !== null && (chosen?.ratio === null || chosen?.ratio === undefined || period.ratio > chosen.ratio)) {
      chosen = period
    }
  }
  return chosen
}

function providerPillClass(status: ProviderBudgetStatus): string {
  const base = styles['providerPill'] ?? ''
  if (status.overall === 'exceeded') return `${base} ${styles['providerPillExceeded'] ?? ''}`
  if (status.overall === 'warn') return `${base} ${styles['providerPillWarn'] ?? ''}`
  return base
}

/**
 * Render the single-line compact global spending budget bar, or `null` when
 * neither global nor per-provider budget periods are configured for the active
 * display currency.
 */
export function BudgetBar({ budget, onOpenSettings, now, t }: BudgetBarProps): ReactNode {
  const providerBudgets = budget?.providers ?? []
  if (budget === undefined || (budget.periods.length === 0 && providerBudgets.length === 0)) return null

  const worstProviderLevel: BudgetLevel | null = providerBudgets.some(p => p.overall === 'exceeded')
    ? 'exceeded'
    : providerBudgets.some(p => p.overall === 'warn')
      ? 'warn'
      : null
  const effectiveOverall = budget.overall === 'exceeded' || worstProviderLevel === 'exceeded'
    ? 'exceeded'
    : budget.overall === 'warn' || worstProviderLevel === 'warn'
      ? 'warn'
      : budget.overall

  const surfaceTone = effectiveOverall === 'exceeded'
    ? styles['barExceeded']
    : effectiveOverall === 'warn'
      ? styles['barWarn']
      : ''
  const barClass = surfaceTone !== ''
    ? `${surface['surface']} ${styles['bar']} ${surfaceTone}`
    : `${surface['surface']} ${styles['bar']}`

  return (
    <div className={barClass} data-budget-bar data-budget-overall={effectiveOverall ?? 'unavailable'}>
      <span className={styles['title']}>
        {t(budget.periods.length > 0 ? 'budget.title' : 'budget.providersTitle')}
      </span>
      <div className={styles['periods']}>
        {budget.periods.map((item, index) => {
          const ready = budget.costReady && item.spent !== null && item.ratio !== null
          const cls = periodClasses(item.level, ready)
          const isExceeded = ready && item.level === 'exceeded'
          const labelKey = item.period === 'daily'
            ? (isExceeded ? 'budget.dailyExceeded' : 'budget.daily')
            : (isExceeded ? 'budget.monthlyExceeded' : 'budget.monthly')
          const fillPct = budgetFillPercent(item, budget.costReady)
          const amountsText = formatBudgetPair(ready ? item.spent : null, item.limit, budget.currency, false)
          const projection = projectMonthlyBudget(item, budget.costReady, now)
          const projectedClass = projection?.overLimit === true
            ? (isExceeded ? `${styles['projected']} ${styles['projectedExceeded']}` : `${styles['projected']} ${styles['projectedWarn']}`)
            : styles['projected']

          return (
            <Fragment key={item.period}>
              {index > 0 ? <span className={styles['divider']} aria-hidden="true" /> : null}
              <div className={styles['periodItem']} data-budget-period={item.period}>
                <span className={`${styles['dot']} ${cls.dot}`} aria-hidden="true" />
                <span className={isExceeded ? `${styles['periodLabel']} ${styles['periodLabelExceeded']}` : styles['periodLabel']}>
                  {t(labelKey)}
                </span>
                <span className={styles['track']} aria-hidden="true">
                  <span className={`${styles['fill']} ${cls.fill}`} style={{ width: `${String(fillPct)}%` }} />
                </span>
                <span className={styles['amounts']}>{amountsText}</span>
                {ready && item.ratio !== null
                  ? <span className={`${styles['pct']} ${cls.pct}`}>{`${String(Math.round(item.ratio * 100))}%`}</span>
                  : null}
                {projection !== null
                  ? (
                    <span className={projectedClass} data-budget-projected={projection.overLimit ? 'over' : 'ok'}>
                      {t('budget.projected', { amount: formatBudgetAmount(projection.projected, budget.currency) })}
                    </span>
                  )
                  : null}
              </div>
            </Fragment>
          )
        })}
        {budget.blocked === true
          ? <span className={styles['pausedPill']}>{t('budget.paused')}</span>
          : null}
        {providerBudgets.length > 0
          ? (
            <div className={styles['providerPills']} data-budget-providers>
              {providerBudgets.map((item) => {
                const label = localizedProviderLabel(item.provider, item.displayName, t)
                const focus = pickMostUrgentPeriod(item.periods)
                const ready = budget.costReady && focus !== undefined && focus.spent !== null
                const metric = item.excludedFromCost
                  ? t('budget.providerExcluded')
                  : focus !== undefined
                    ? formatBudgetPair(ready ? focus.spent : null, focus.limit, budget.currency, false)
                    : ''
                return (
                  <button
                    key={item.provider}
                    type="button"
                    className={providerPillClass(item)}
                    data-budget-provider={item.provider}
                    data-budget-provider-overall={item.overall ?? 'unavailable'}
                    onClick={onOpenSettings}
                  >
                    <span className={styles['providerPillName']}>{label}</span>
                    {metric !== '' ? <span className={styles['providerPillMeta']}>{metric}</span> : null}
                  </button>
                )
              })}
            </div>
          )
          : null}
      </div>
      {onOpenSettings !== undefined
        ? (
          <button type="button" className={styles['adjustBtn']} onClick={onOpenSettings}>
            {t('budget.adjust')}
          </button>
        )
        : null}
    </div>
  )
}
