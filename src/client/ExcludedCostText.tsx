/**
 * Shared muted reference-cost presentation for excluded-cost providers,
 * models, requests, and KPI cost cards.
 *
 * @module token-usage/client/ExcludedCostText
 */

import type { ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { CostState } from '../wire.ts'
import type { CurrencyView } from './format.ts'
import { formatCost, formatCostExact, isSubCentCost } from './format.ts'
import { HoverHint } from './HoverHint.tsx'
import { costsAvailable } from './PricingStatus.tsx'
import styles from './ExcludedCostText.module.css'

/**
 * Format the muted KPI / CostPill subline when at least one excluded-cost
 * provider contributed requests in the active window. Returns `undefined`
 * when pricing is unavailable or no provider was excluded.
 */
export function excludedCostSubline(
  excludedCost: number | undefined,
  excludedProviderCount: number | undefined,
  costState: CostState | undefined,
  view: CurrencyView,
  t: TranslateNS<'token-usage'>,
): string | undefined {
  if (!costsAvailable(costState) || excludedProviderCount === undefined || excludedProviderCount <= 0) {
    return undefined
  }
  if (excludedCost !== undefined && excludedCost > 0) {
    return t('providerCost.excludedCostSubline', { cost: formatCost(excludedCost, view) })
  }
  return t('providerCost.excludedCountSubline', { count: String(excludedProviderCount) })
}

/**
 * Derive the cost KPI card's main value and muted state: when every route in
 * the window is excluded (`totalCost === 0 && excludedProviderCount > 0`),
 * dims the `0.00` figure and appends the muted strikethrough catalog cost.
 */
export function costCardDisplay({
  totalCost,
  excludedCost,
  excludedProviderCount,
  costState,
  view,
}: {
  totalCost: number
  excludedCost?: number | undefined
  excludedProviderCount?: number | undefined
  costState?: CostState | undefined
  view: CurrencyView
}): { value: ReactNode; valueMuted: boolean } {
  if (!costsAvailable(costState)) {
    return { value: '—', valueMuted: false }
  }
  if (totalCost === 0 && excludedProviderCount !== undefined && excludedProviderCount > 0) {
    const refSpan = excludedCost !== undefined && excludedCost > 0
      ? (
          <span className={styles['heroStrike']} data-excluded-hero-ref="true">
            {formatCost(excludedCost, view)}
          </span>
        )
      : null
    return {
      valueMuted: true,
      value: (
        <>
          <span>{formatCost(0, view)}</span>
          {refSpan !== null && excludedCost !== undefined && isSubCentCost(excludedCost, view)
            ? <HoverHint label={formatCostExact(excludedCost, view)} side="bottom" nowrap>{refSpan}</HoverHint>
            : refSpan}
        </>
      ),
    }
  }
  const text = formatCost(totalCost, view)
  if (isSubCentCost(totalCost, view)) {
    return {
      value: <HoverHint label={formatCostExact(totalCost, view)} side="bottom" nowrap><span>{text}</span></HoverHint>,
      valueMuted: false,
    }
  }
  return { value: text, valueMuted: false }
}

/**
 * Render a muted strikethrough reference cost (or `—` when unpriced /
 * unavailable) paired with the quiet 「不计入」 badge.
 */
export function ExcludedCostValue({
  excludedCost,
  available = true,
  view,
  t,
  compact = false,
}: {
  excludedCost?: number | undefined
  available?: boolean | undefined
  view: CurrencyView
  t: TranslateNS<'token-usage'>
  compact?: boolean | undefined
}): ReactNode {
  const hasRef = available && excludedCost !== undefined
  const refText = hasRef ? formatCost(excludedCost, view) : '—'
  const refSpan = (
    <span className={hasRef ? styles['strike'] : styles['dash']}>
      {refText}
    </span>
  )
  return (
    <span
      className={compact ? `${styles['wrap']} ${styles['compact']}` : styles['wrap']}
      data-excluded-cost="true"
    >
      {hasRef && isSubCentCost(excludedCost, view)
        ? <HoverHint label={formatCostExact(excludedCost, view)} side="top" nowrap>{refSpan}</HoverHint>
        : refSpan}
      <span className={styles['badge']} data-excluded-badge="true">
        {t('providerCost.excludedBadge')}
      </span>
    </span>
  )
}
