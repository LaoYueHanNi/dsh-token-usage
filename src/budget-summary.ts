import {
  configuredBudgetProviders,
  evaluateBudgetSnapshot,
  hasAnyConfiguredBudget,
  localDayAndMonthKeys,
  resolveProviderBudgetLimit,
} from './budget.ts'
import type { PricingContext } from './pricing.ts'
import { attachCosts, filterSummary } from './stats.ts'
import type { BudgetConfig, BudgetSnapshot, CostState, DisplayCurrency, TokenSummary } from './wire.ts'

export function evaluateGlobalBudget(
  whole: TokenSummary & { dataDir: string; costState?: CostState },
  context: PricingContext,
  config: BudgetConfig | undefined,
  currency: DisplayCurrency,
  nowMs: number,
  excludedCostProviders?: ReadonlySet<string>,
  providerNames?: Readonly<Record<string, string>>,
  providerCostMultipliers?: ReadonlyMap<string, number>,
): BudgetSnapshot | undefined {
  if (!hasAnyConfiguredBudget(config, currency)) return undefined

  const { day, month } = localDayAndMonthKeys(nowMs)
  const { table, canonical, usdExchangeRate } = context
  const monthSlice = filterSummary(whole, `${month}-01`, day, undefined, canonical)
  const monthSummary = attachCosts(
    {
      ...monthSlice,
      ...(whole.costState !== undefined ? { costState: whole.costState } : {}),
    },
    table,
    canonical,
    context,
    excludedCostProviders,
    providerCostMultipliers,
  )

  const providerKeys = configuredBudgetProviders(config, currency)
  const needsProviderDaily = providerKeys.some(
    provider => resolveProviderBudgetLimit(config, provider, 'daily', currency) !== undefined,
  )
  const needsProviderMonthly = providerKeys.some(
    provider => resolveProviderBudgetLimit(config, provider, 'monthly', currency) !== undefined,
  )

  let providerMonthlyCostRmb: Map<string, number> | undefined
  if (needsProviderMonthly && monthSummary.costState === 'ready') {
    providerMonthlyCostRmb = new Map<string, number>()
    for (const row of monthSummary.byProvider) {
      if (row.provider !== '') {
        providerMonthlyCostRmb.set(row.provider, row.cost)
      }
    }
  }

  let providerDailyCostRmb: Map<string, number> | undefined
  if (needsProviderDaily && monthSummary.costState === 'ready') {
    const daySummary = attachCosts(
      {
        ...filterSummary(monthSlice, day, day, undefined, canonical),
        ...(whole.costState !== undefined ? { costState: whole.costState } : {}),
      },
      table,
      canonical,
      context,
      excludedCostProviders,
      providerCostMultipliers,
    )
    providerDailyCostRmb = new Map<string, number>()
    for (const row of daySummary.byProvider) {
      if (row.provider !== '') {
        providerDailyCostRmb.set(row.provider, row.cost)
      }
    }
  }

  return evaluateBudgetSnapshot({
    config,
    currency,
    costState: monthSummary.costState,
    usdExchangeRate,
    byDay: monthSummary.byDay,
    nowMs,
    ...(providerDailyCostRmb !== undefined ? { providerDailyCostRmb } : {}),
    ...(providerMonthlyCostRmb !== undefined ? { providerMonthlyCostRmb } : {}),
    ...(excludedCostProviders !== undefined ? { excludedCostProviders } : {}),
    ...(providerNames !== undefined ? { providerNames } : {}),
  })
}
