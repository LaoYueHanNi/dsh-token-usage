/**
 * Bilingual 2-line copy formatter for proactive peak/off-peak and spending
 * budget alerts, shared between in-app Toast cards and background Web
 * Notifications.
 *
 * @module token-usage/client/proactive-alert-copy
 */

import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { formatAlertClockMinute, type ProactiveAlertCandidate } from '../alerts.ts'
import { formatUtcOffset, SLOT_TZ_OFFSET_HOURS, type DisplayCurrency } from '../wire.ts'
import { localizedProviderLabel } from './format.ts'

function formatBudgetAmountStrict(amount: number, currency: DisplayCurrency): string {
  const symbol = currency === 'USD' ? '$' : '￥'
  return `${symbol}${amount.toFixed(2)}`
}

/** Formatted minimal 2-line alert copy ready for UI or OS notification. */
export interface FormattedProactiveAlert {
  readonly title: string
  readonly meta: string
  readonly actionLabel?: string
}

/**
 * Format one structured alert candidate using the active plugin locale.
 * Keeps copy strictly minimal (one-line factual title + short numeric/window
 * metric + optional actionable budget link).
 */
export function formatProactiveAlertCopy(
  alert: ProactiveAlertCandidate,
  t: TranslateNS<'token-usage'>,
): FormattedProactiveAlert {
  switch (alert.kind) {
    case 'peak-upcoming': {
      const mult = Number.isInteger(alert.multiplier) ? String(alert.multiplier) : alert.multiplier.toFixed(1)
      const tzSuffix = alert.tzOffsetHours !== undefined && alert.tzOffsetHours !== SLOT_TZ_OFFSET_HOURS
        ? ` (${formatUtcOffset(alert.tzOffsetHours)})`
        : ''
      return {
        title: t('alerts.toast.peakUpcoming', {
          minutes: String(alert.remainingMinutes),
          brand: alert.brandLabel,
          multiplier: mult,
        }),
        meta: `${formatAlertClockMinute(alert.windowStartMinute)}–${formatAlertClockMinute(alert.windowEndMinute)}${tzSuffix}`,
      }
    }
    case 'offpeak-start': {
      const start = formatAlertClockMinute(alert.offPeakStartMinute)
      const tzSuffix = alert.tzOffsetHours !== undefined && alert.tzOffsetHours !== SLOT_TZ_OFFSET_HOURS
        ? ` (${formatUtcOffset(alert.tzOffsetHours)})`
        : ''
      const meta = alert.offPeakEndMinute !== null
        ? `${start}–${formatAlertClockMinute(alert.offPeakEndMinute)}${tzSuffix}`
        : `${t('alerts.toast.offPeakFrom', { start })}${tzSuffix}`
      return {
        title: t('alerts.toast.offPeakStart', { brand: alert.brandLabel }),
        meta,
      }
    }
    case 'budget-crossed': {
      const isGlobal = alert.scope === 'global'
      const periodKey = alert.period === 'daily' ? 'daily' : 'monthly'
      const providerLabel = isGlobal
        ? ''
        : localizedProviderLabel(alert.provider ?? '', alert.providerDisplayName, t)
      const title = alert.level === 'warn'
        ? (isGlobal
            ? t(`alerts.toast.budgetWarn.global.${periodKey}`, { pct: String(alert.pct) })
            : t(`alerts.toast.budgetWarn.provider.${periodKey}`, { provider: providerLabel, pct: String(alert.pct) }))
        : alert.blocked
          ? (isGlobal
              ? t(`alerts.toast.budgetBlocked.global.${periodKey}`)
              : t(`alerts.toast.budgetBlocked.provider.${periodKey}`, { provider: providerLabel }))
          : (isGlobal
              ? t(`alerts.toast.budgetExceeded.global.${periodKey}`)
              : t(`alerts.toast.budgetExceeded.provider.${periodKey}`, { provider: providerLabel }))
      const meta = `${formatBudgetAmountStrict(alert.spent, alert.currency)} / ${formatBudgetAmountStrict(alert.limit, alert.currency)}`
      const actionLabel = alert.level === 'exceeded'
        ? t('alerts.action.raiseLimit')
        : t('alerts.action.adjustBudget')
      return { title, meta, actionLabel }
    }
    case 'cache-collapse': {
      const title = t('alerts.toast.cacheCollapse', {
        turns: String(alert.consecutiveTurns),
        rate: String(alert.avgHitRatePct),
      })
      const meta = alert.baselineHitRatePct !== null
        ? t('alerts.toast.cacheCollapseMetaBaseline', {
            baseline: String(alert.baselineHitRatePct),
            rate: String(alert.avgHitRatePct),
            model: alert.model,
          })
        : t('alerts.toast.cacheCollapseMetaLow', {
            rate: String(alert.avgHitRatePct),
            model: alert.model,
          })
      return {
        title,
        meta,
        actionLabel: t('alerts.action.openContextHealth'),
      }
    }
  }
}
