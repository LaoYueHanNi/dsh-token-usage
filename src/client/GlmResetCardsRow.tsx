/**
 * Compact footer row rendering Zhipu GLM Coding Plan reset-card inventory,
 * earliest expiry (countdown when auto-redeem is enabled), and recent
 * auto-redeem success/failure status. Shared by {@link GlobalQuotaPanel} and
 * {@link QuotaButton}.
 *
 * @module token-usage/client/GlmResetCardsRow
 */

import type { ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { GlmAutoRedeemBefore, GlmResetCardKind, QuotaResetCardsSummary } from '../wire.ts'
import { formatResetCountdown } from './quota-format.ts'
import css from './GlmResetCardsRow.module.css'

export interface GlmResetCardsRowProps {
  resetCards: QuotaResetCardsSummary | undefined
  t: TranslateNS<'token-usage'>
  /** Slightly tighter top spacing inside the compact input-bar popover. */
  compact?: boolean
  /** Clock seam for deterministic tests (defaults to `Date.now()`). */
  nowMs?: number
}

function formatExpiryDateTime(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function beforeLabel(before: GlmAutoRedeemBefore, t: TranslateNS<'token-usage'>): string {
  switch (before) {
    case '5m': return t('quota.resetCards.before.5m')
    case '1h': return t('quota.resetCards.before.1h')
    case '6h': return t('quota.resetCards.before.6h')
    case '24h': return t('quota.resetCards.before.24h')
    case '72h': return t('quota.resetCards.before.72h')
  }
}

function kindLabel(kind: GlmResetCardKind, t: TranslateNS<'token-usage'>): string {
  return kind === 'week' ? t('quota.resetCards.kind.week') : t('quota.resetCards.kind.fiveHour')
}

export function GlmResetCardsRow({ resetCards, t, compact = false, nowMs }: GlmResetCardsRowProps): ReactNode {
  if (resetCards === undefined) return null
  const hasInventory = resetCards.fiveHourCount > 0 || resetCards.weekCount > 0
  const auto = resetCards.autoRedeem
  const hasUsed = auto?.used !== null && auto?.used !== undefined
  const hasError = auto?.error !== null && auto?.error !== undefined
  if (!hasInventory && !hasUsed && !hasError) return null

  const now = nowMs ?? Date.now()
  const countParts: string[] = []
  if (resetCards.fiveHourCount > 0) {
    countParts.push(t('quota.resetCards.fiveHourCount', { count: String(resetCards.fiveHourCount) }))
  }
  if (resetCards.weekCount > 0) {
    countParts.push(t('quota.resetCards.weekCount', { count: String(resetCards.weekCount) }))
  }

  let expiryText: string | undefined
  if (hasInventory) {
    if (auto?.enabled === true && resetCards.earliestExpireAt !== undefined) {
      expiryText = t('quota.resetCards.expireCountdown', {
        time: formatResetCountdown(resetCards.earliestExpireAt, now),
      })
    } else if (resetCards.earliestExpireAt !== undefined) {
      expiryText = t('quota.resetCards.expireAt', {
        time: formatExpiryDateTime(resetCards.earliestExpireAt),
      })
    } else if (resetCards.earliestExpireTime !== undefined && resetCards.earliestExpireTime !== '') {
      expiryText = t('quota.resetCards.expireAt', { time: resetCards.earliestExpireTime })
    }
  }

  const autoBadgeText = hasInventory && auto?.enabled === true
    ? (auto.next !== null
        ? t('quota.resetCards.autoDue', {
            time: formatResetCountdown(auto.next.expireAt, now),
          })
        : t('quota.resetCards.autoOn', { before: beforeLabel(auto.before, t) }))
    : undefined

  return (
    <div
      className={compact ? `${css.wrap} ${css.compact}` : css.wrap}
      data-glm-reset-cards="true"
    >
      {hasInventory && (
        <div className={css.summaryRow}>
          <span className={css.inventory}>
            {t('quota.resetCards.label', { counts: countParts.join(' · ') })}
          </span>
          {expiryText !== undefined && (
            <span className={css.expiry}>{expiryText}</span>
          )}
          {autoBadgeText !== undefined && (
            <span className={auto?.next !== null ? `${css.autoBadge} ${css.autoBadgeDue}` : css.autoBadge}>
              {autoBadgeText}
            </span>
          )}
        </div>
      )}
      {hasUsed && auto?.used !== null && auto?.used !== undefined && (
        <div className={css.statusUsed} data-glm-auto-redeem-used="true">
          {t('quota.resetCards.recentUsed', {
            count: String(auto.used.count),
            kind: kindLabel(auto.used.last.kind, t),
          })}
        </div>
      )}
      {hasError && auto?.error !== null && auto?.error !== undefined && (
        <div className={css.statusError} role="alert" data-glm-auto-redeem-error="true">
          {t('quota.resetCards.recentError', { message: auto.error.message })}
        </div>
      )}
    </div>
  )
}
