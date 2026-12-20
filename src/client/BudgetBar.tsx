/**
 * Compact global spending budget status strip mounted below the KPI grid on
 * both the full Usage Analytics page and the Settings section. Self-gates to
 * `null` when no limit is configured for the active currency.
 *
 * @module token-usage/client/BudgetBar
 */

import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { BudgetLevel, BudgetPeriodStatus, BudgetSnapshot, DisplayCurrency, ProviderBudgetStatus } from '../wire.ts'
import { formatBudgetAmount, formatBudgetPair, localizedProviderLabel } from './format.ts'
import { useFloatingOverlay } from './use-floating-overlay.ts'
import styles from './BudgetBar.module.css'
import surface from './surface.module.css'

/** Maximum provider budget pills shown inline before folding the rest into `+N`. */
const MAX_VISIBLE_PROVIDER_PILLS = 3

/** Hover leave grace period (ms) so the pointer can cross into the popover list. */
const OVERFLOW_HOVER_CLOSE_MS = 120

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

function providerPriorityRank(status: ProviderBudgetStatus): number {
  if (status.overall === 'exceeded' || status.blocked) return 0
  if (status.overall === 'warn') return 1
  return 2
}

function providerRatioOf(status: ProviderBudgetStatus): number {
  const focus = pickMostUrgentPeriod(status.periods)
  return focus?.ratio !== null && focus?.ratio !== undefined && Number.isFinite(focus.ratio)
    ? focus.ratio
    : -1
}

function providerSpentOf(status: ProviderBudgetStatus): number {
  const focus = pickMostUrgentPeriod(status.periods)
  return focus?.spent !== null && focus?.spent !== undefined && Number.isFinite(focus.spent)
    ? focus.spent
    : -1
}

/**
 * Sort provider budgets for compact strip display:
 * `exceeded` / `blocked` first, then `warn`, then non-excluded items ordered
 * by usage ratio descending and spent amount descending.
 */
function sortProviderBudgetsByPriority(providers: readonly ProviderBudgetStatus[]): ProviderBudgetStatus[] {
  return providers
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const rankDiff = providerPriorityRank(a.item) - providerPriorityRank(b.item)
      if (rankDiff !== 0) return rankDiff
      const excludedDiff = Number(a.item.excludedFromCost) - Number(b.item.excludedFromCost)
      if (excludedDiff !== 0) return excludedDiff
      const ratioDiff = providerRatioOf(b.item) - providerRatioOf(a.item)
      if (ratioDiff !== 0) return ratioDiff
      const spentDiff = providerSpentOf(b.item) - providerSpentOf(a.item)
      if (spentDiff !== 0) return spentDiff
      return a.index - b.index
    })
    .map(entry => entry.item)
}

function providerPillClass(status: ProviderBudgetStatus): string {
  const base = styles['providerPill'] ?? ''
  if (status.overall === 'exceeded') return `${base} ${styles['providerPillExceeded'] ?? ''}`
  if (status.overall === 'warn') return `${base} ${styles['providerPillWarn'] ?? ''}`
  return base
}

function overflowPillClass(hiddenProviders: readonly ProviderBudgetStatus[]): string {
  const base = `${styles['providerPill'] ?? ''} ${styles['providerMorePill'] ?? ''}`
  if (hiddenProviders.some(p => p.overall === 'exceeded' || p.blocked)) {
    return `${base} ${styles['providerPillExceeded'] ?? ''}`
  }
  if (hiddenProviders.some(p => p.overall === 'warn')) {
    return `${base} ${styles['providerPillWarn'] ?? ''}`
  }
  return base
}

function ProviderBudgetOverflowPill({
  providers,
  currency,
  costReady,
  onOpenSettings,
  t,
}: {
  providers: readonly ProviderBudgetStatus[]
  currency: DisplayCurrency
  costReady: boolean
  onOpenSettings?: (() => void) | undefined
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [open, setOpen] = useState(false)
  const [pinned, setPinned] = useState(false)

  const clearCloseTimer = (): void => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }

  useEffect(() => () => { clearCloseTimer() }, [])

  const closeAll = (): void => {
    clearCloseTimer()
    setPinned(false)
    setOpen(false)
  }

  const scheduleHoverClose = (): void => {
    if (pinned) return
    clearCloseTimer()
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null
      setOpen(false)
    }, OVERFLOW_HOVER_CLOSE_MS)
  }

  const openByHover = (): void => {
    clearCloseTimer()
    setOpen(true)
  }

  const togglePinned = (): void => {
    clearCloseTimer()
    if (open && pinned) {
      setPinned(false)
      setOpen(false)
    } else {
      setPinned(true)
      setOpen(true)
    }
  }

  const overlay = useFloatingOverlay({
    open,
    anchor: triggerRef,
    panelRef,
    preferredSide: 'bottom',
    align: 'center',
    gap: 6,
    margin: 12,
    estimatedWidth: 260,
    estimatedHeight: Math.min(320, 44 + providers.length * 34),
    constrainHeight: true,
    maxHeightCap: 320,
    onOutsideScroll: 'reposition',
    dismissOnOutsidePointer: true,
    restoreFocusOnDismiss: true,
    onDismiss: closeAll,
    layoutDeps: [providers.length],
  })

  const countText = String(providers.length)
  const panel = open && overlay.portalTarget !== null
    ? createPortal(
      <div
        ref={panelRef}
        className={styles['overflowPanel']}
        role="dialog"
        aria-label={t('budget.providersMoreTitle', { count: countText })}
        data-budget-providers-overflow-panel
        style={{
          left: `${String(overlay.left)}px`,
          top: `${String(overlay.top)}px`,
          ...(overlay.maxHeight !== undefined ? { maxHeight: `${String(overlay.maxHeight)}px` } : {}),
        }}
        onMouseEnter={clearCloseTimer}
        onMouseLeave={scheduleHoverClose}
      >
        <div className={styles['overflowTitle']}>
          {t('budget.providersMoreTitle', { count: countText })}
        </div>
        <div className={styles['overflowList']}>
          {providers.map(item => {
            const label = localizedProviderLabel(item.provider, item.displayName, t)
            const focus = pickMostUrgentPeriod(item.periods)
            const ready = costReady && focus !== undefined && focus.spent !== null
            const cls = periodClasses(item.overall, ready)
            const metric = item.excludedFromCost
              ? t('budget.providerExcluded')
              : focus !== undefined
                ? formatBudgetPair(ready ? focus.spent : null, focus.limit, currency, false)
                : ''
            const pctText = !item.excludedFromCost && ready && focus?.ratio !== null && focus?.ratio !== undefined
              ? `${String(Math.round(focus.ratio * 100))}%`
              : null
            return (
              <button
                key={item.provider}
                type="button"
                className={styles['overflowRow']}
                data-budget-provider-overflow-item={item.provider}
                data-budget-provider-overall={item.overall ?? 'unavailable'}
                onClick={() => {
                  closeAll()
                  onOpenSettings?.()
                }}
              >
                <span className={`${styles['dot']} ${cls.dot}`} aria-hidden="true" />
                <span className={styles['overflowRowName']} title={label}>{label}</span>
                {metric !== '' ? <span className={styles['overflowRowMeta']}>{metric}</span> : null}
                {pctText !== null ? <span className={`${styles['pct']} ${cls.pct}`}>{pctText}</span> : null}
              </button>
            )
          })}
        </div>
      </div>,
      overlay.portalTarget,
    )
    : null

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={overflowPillClass(providers)}
        data-budget-providers-more
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('budget.providersMoreAria', { count: countText })}
        onClick={togglePinned}
        onMouseEnter={openByHover}
        onMouseLeave={scheduleHoverClose}
      >
        {`+${countText}`}
      </button>
      {panel}
    </>
  )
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
          ? (() => {
            const shouldCollapse = providerBudgets.length > MAX_VISIBLE_PROVIDER_PILLS
            const ordered = shouldCollapse ? sortProviderBudgetsByPriority(providerBudgets) : providerBudgets
            const visible = shouldCollapse ? ordered.slice(0, MAX_VISIBLE_PROVIDER_PILLS) : ordered
            const hidden = shouldCollapse ? ordered.slice(MAX_VISIBLE_PROVIDER_PILLS) : []
            return (
              <div className={styles['providerPills']} data-budget-providers>
                {visible.map((item) => {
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
                {hidden.length > 0
                  ? (
                    <ProviderBudgetOverflowPill
                      providers={hidden}
                      currency={budget.currency}
                      costReady={budget.costReady}
                      onOpenSettings={onOpenSettings}
                      t={t}
                    />
                  )
                  : null}
              </div>
            )
          })()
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
