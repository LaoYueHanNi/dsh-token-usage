import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { PRICING_SYNC_PATH } from '../wire.ts'
import type {
  AssociationStorageError,
  CostState,
  CustomModelPriceStatus,
  CustomPricingStorageError,
  PricingSyncResult,
  PricingUnavailableReason,
} from '../wire.ts'
import { CloudCoveredCustomPricingNotice } from './CustomPricing.tsx'
import { useOptionalPricingUi } from './PricingAssociations.tsx'
import { pricingTableChanged } from './pricing-associations.ts'
import styles from './PricingStatus.module.css'

export function costsAvailable(state?: CostState): boolean {
  return state === undefined || state === 'ready'
}

type InlineSyncError = 'failed' | 'changed' | 'migrating'

/** Shared failure reasons and cloud-covered custom-price prompts; matching and prices remain on the host. */
export function PricingStatus({
  costState,
  pricingUnavailableReason,
  associationStorageError,
  customPricingStorageError,
  cloudCoveredCustomPrices,
  t,
}: {
  costState?: CostState | undefined
  pricingUnavailableReason?: PricingUnavailableReason | undefined
  associationStorageError?: AssociationStorageError | undefined
  customPricingStorageError?: CustomPricingStorageError | undefined
  cloudCoveredCustomPrices?: readonly CustomModelPriceStatus[] | undefined
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const ui = useOptionalPricingUi()
  const [syncing, setSyncing] = useState(false)
  const [syncError, setSyncError] = useState<InlineSyncError | null>(null)
  const mounted = useRef(true)
  const running = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => {
    if (costState !== 'pricing-unavailable') setSyncError(null)
  }, [costState])

  const triggerSync = async (): Promise<void> => {
    if (running.current) return
    running.current = true
    setSyncing(true)
    setSyncError(null)
    try {
      const response = await fetch(PRICING_SYNC_PATH, { method: 'POST', cache: 'no-store' })
      if (!response.ok) {
        let code: string | undefined
        try {
          const body = await response.json() as { error?: string }
          code = body.error
        } catch {
          code = undefined
        }
        if (mounted.current) {
          setSyncError(code === 'migration-in-progress'
            ? 'migrating'
            : code === 'directory-conflict' || code === 'pricing-source-changed'
              ? 'changed'
              : 'failed')
        }
        return
      }
      const body = await response.json() as PricingSyncResult
      if (body === null || typeof body !== 'object'
        || ![body.version, body.updatedAt, body.models, body.aliasPatterns, body.usdExchangeRate]
          .every(value => typeof value === 'number' && Number.isFinite(value))) {
        throw new Error('unexpected pricing sync response')
      }
      pricingTableChanged()
    } catch {
      if (mounted.current) setSyncError('failed')
    } finally {
      running.current = false
      if (mounted.current) setSyncing(false)
    }
  }

  const storageWarning = associationStorageError !== undefined
    ? <p role="status">{t('pricing.associationStorageUnavailable')}</p> : null
  const customStorageWarning = customPricingStorageError !== undefined
    ? <p role="status">{t('customPricing.storageUnavailable')}</p> : null
  const costWarning = !costsAvailable(costState)
    ? costState === 'pricing-unavailable'
      ? (
        <div className={styles['unavailableBanner']} data-pricing-unavailable="true">
          <p role="status" className={styles['unavailableText']}>
            {t('pricing.unavailable')}
            {pricingUnavailableReason !== undefined ? ` ${t(`pricing.reason.${pricingUnavailableReason}`)}` : ''}
          </p>
          <span className={styles['unavailableActions']}>
            <button
              type="button"
              className={styles['syncBtn']}
              disabled={syncing}
              onClick={() => { void triggerSync() }}
            >
              {t(syncing ? 'card.pricingSync.running' : 'card.pricingSync.button')}
            </button>
          </span>
          {syncError !== null && (
            <p role="alert" className={styles['syncError']}>{t(`card.pricingSync.${syncError}`)}</p>
          )}
        </div>
      )
      : <p role="status">{t('pricing.historyIncomplete')}</p>
    : null
  const cloudNotice = cloudCoveredCustomPrices !== undefined && cloudCoveredCustomPrices.length > 0
    ? (
      <CloudCoveredCustomPricingNotice
        items={cloudCoveredCustomPrices}
        {...(ui !== null ? { onManage: () => ui.openCustomPricing() } : {})}
        t={t}
      />
    )
    : null
  return <>{storageWarning}{customStorageWarning}{costWarning}{cloudNotice}</>
}
