import type { ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { AssociationStorageError, CostState, CustomModelPriceStatus, CustomPricingStorageError, PricingUnavailableReason } from '../wire.ts'
import { CloudCoveredCustomPricingNotice } from './CustomPricing.tsx'
import { useOptionalPricingUi } from './PricingAssociations.tsx'

export function costsAvailable(state?: CostState): boolean {
  return state === undefined || state === 'ready'
}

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
  const storageWarning = associationStorageError !== undefined
    ? <p role="status">{t('pricing.associationStorageUnavailable')}</p> : null
  const customStorageWarning = customPricingStorageError !== undefined
    ? <p role="status">{t('customPricing.storageUnavailable')}</p> : null
  const costWarning = !costsAvailable(costState)
    ? <p role="status">{t(costState === 'history-incomplete' ? 'pricing.historyIncomplete' : 'pricing.unavailable')}
      {costState === 'pricing-unavailable' && pricingUnavailableReason !== undefined ? ` ${t(`pricing.reason.${pricingUnavailableReason}`)}` : ''}
    </p> : null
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
