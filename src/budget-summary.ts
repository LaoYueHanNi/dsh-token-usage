import { evaluateBudgetSnapshot, hasConfiguredBudget, localDayAndMonthKeys } from './budget.ts'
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
): BudgetSnapshot | undefined {
  if (!hasConfiguredBudget(config, currency)) return undefined

  const { day, month } = localDayAndMonthKeys(nowMs)
  const { table, canonical, usdExchangeRate } = context
  const monthSummary = attachCosts(
    {
      ...filterSummary(whole, `${month}-01`, day, undefined, canonical),
      ...(whole.costState !== undefined ? { costState: whole.costState } : {}),
    },
    table,
    canonical,
    context,
    excludedCostProviders,
  )
  return evaluateBudgetSnapshot({
    config,
    currency,
    costState: monthSummary.costState,
    usdExchangeRate,
    byDay: monthSummary.byDay,
    nowMs,
  })
}
