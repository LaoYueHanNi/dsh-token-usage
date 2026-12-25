import { useEffect, useRef } from 'react'
import type { CustomPricingPayload, ModelResolution, PricingAssociationsPayload } from '../wire.ts'
import { clearUsageViewCache } from './usage-view-cache.ts'

const CHANGED_EVENT = 'token-usage:pricing-associations-changed'
const CUSTOM_PRICING_CHANGED_EVENT = 'token-usage:custom-pricing-changed'
const TABLE_CHANGED_EVENT = 'token-usage:pricing-table-changed'
const EXCLUDED_COST_PROVIDERS_CHANGED_EVENT = 'token-usage:excluded-cost-providers-changed'
const PROVIDER_COST_MULTIPLIERS_CHANGED_EVENT = 'token-usage:provider-cost-multipliers-changed'
const PEAK_RULES_CHANGED_EVENT = 'token-usage:peak-rules-changed'
const BUDGET_CHANGED_EVENT = 'token-usage:budget-changed'
let pricingRevision = 0

export function getPricingRevision(): number { return pricingRevision }

function publishPricingChange(event: string): void {
  pricingRevision += 1
  clearUsageViewCache()
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(event))
  }
}

/** Clear every cached summary and refresh mounted usage views after a real commit. */
export function pricingAssociationsChanged(): void { publishPricingChange(CHANGED_EVENT) }
export function customPricingChanged(): void { publishPricingChange(CUSTOM_PRICING_CHANGED_EVENT) }
export function pricingTableChanged(): void { publishPricingChange(TABLE_CHANGED_EVENT) }
export function excludedCostProvidersChanged(): void { publishPricingChange(EXCLUDED_COST_PROVIDERS_CHANGED_EVENT) }
export function providerCostMultipliersChanged(): void { publishPricingChange(PROVIDER_COST_MULTIPLIERS_CHANGED_EVENT) }
export function peakRulesChanged(): void { publishPricingChange(PEAK_RULES_CHANGED_EVENT) }
export function budgetChanged(): void { publishPricingChange(BUDGET_CHANGED_EVENT) }

export function usePricingAssociationRefresh(refresh: () => void): void {
  const latest = useRef(refresh)
  latest.current = refresh
  useEffect(() => {
    const changed = (): void => { latest.current() }
    window.addEventListener(CHANGED_EVENT, changed)
    window.addEventListener(CUSTOM_PRICING_CHANGED_EVENT, changed)
    window.addEventListener(TABLE_CHANGED_EVENT, changed)
    window.addEventListener(EXCLUDED_COST_PROVIDERS_CHANGED_EVENT, changed)
    window.addEventListener(PROVIDER_COST_MULTIPLIERS_CHANGED_EVENT, changed)
    window.addEventListener(PEAK_RULES_CHANGED_EVENT, changed)
    window.addEventListener(BUDGET_CHANGED_EVENT, changed)
    return () => {
      window.removeEventListener(CHANGED_EVENT, changed)
      window.removeEventListener(CUSTOM_PRICING_CHANGED_EVENT, changed)
      window.removeEventListener(TABLE_CHANGED_EVENT, changed)
      window.removeEventListener(EXCLUDED_COST_PROVIDERS_CHANGED_EVENT, changed)
      window.removeEventListener(PROVIDER_COST_MULTIPLIERS_CHANGED_EVENT, changed)
      window.removeEventListener(PEAK_RULES_CHANGED_EVENT, changed)
      window.removeEventListener(BUDGET_CHANGED_EVENT, changed)
    }
  }, [])
}

export class AssociationRequestError extends Error {
  constructor(readonly code: string, readonly current?: PricingAssociationsPayload) { super(code) }
}

export class CustomPricingRequestError extends Error {
  constructor(readonly code: string, readonly current?: CustomPricingPayload) { super(code) }
}

/** Optional pricing references and the current feed version; no usage or credentials. */
export function pricingIssueUrl(resolution: ModelResolution, version?: number): string {
  const lines = [
    '1. Pricing reference (optional)',
    '   - Currency:',
    '   - Input price per 1 million tokens:',
    '   - Output price per 1 million tokens:',
    '   - Cache read price per 1 million tokens:',
    '   - Cache write price per 1 million tokens:',
    '   - Context window (tokens):',
    '',
    '2. Official pricing URL (optional)',
    '   - URL:',
    '',
    '3. Current pricing table version',
    `   - ${version ?? 'Unknown'}`,
  ]
  const url = new URL('https://github.com/LaoYueHanNi/model-price-table/issues/new')
  url.searchParams.set('title', `Add model pricing: ${resolution.rawName}`)
  url.searchParams.set('body', lines.join('\n'))
  return url.href
}
