import type { ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { QuotaWindow } from '../wire.ts'
import {
  formatQuotaMoney, formatQuotaPercent, formatResetCountdown, quotaRemainingPercent, quotaSeverityOf,
  type QuotaSeverity,
} from './quota-format.ts'

const TIER_LABEL_KEYS = {
  five_hour: 'quota.tier.fiveHour',
  weekly: 'quota.tier.weekly',
  monthly: 'quota.tier.monthly',
  other: 'quota.tier.other',
  balance: 'quota.tier.balance',
} as const satisfies Record<QuotaWindow['tier'], string>

export function QuotaWindowColumn({ window, t, styles }: {
  window: QuotaWindow
  t: TranslateNS<'token-usage'>
  styles: Readonly<Record<string, string>>
}): ReactNode {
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
