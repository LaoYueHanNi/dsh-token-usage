/**
 * Pure spending-budget validation, period evaluation, and synchronous
 * reconfiguration helpers. Zero Node I/O so both host routes/guards and
 * tests share one deterministic implementation.
 *
 * @module token-usage/budget
 */

import {
  BUDGET_WARN_RATIO_DEFAULT,
  BUDGET_WARN_RATIO_MAX,
  BUDGET_WARN_RATIO_MIN,
  DEFAULT_USD_EXCHANGE_RATE,
  type BudgetAmountByCurrency,
  type BudgetConfig,
  type BudgetLevel,
  type BudgetPeriodKind,
  type BudgetPeriodStatus,
  type BudgetSnapshot,
  type CostState,
  type DisplayCurrency,
  type UsageDayRow,
} from './wire.ts'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateCurrencyAmounts(value: unknown, field: BudgetPeriodKind): void {
  if (!isPlainObject(value)) {
    throw new Error(`TokenUsageConfig: budget "${field}" must be an object`)
  }
  const unknown = Object.keys(value).find(key => key !== 'cny' && key !== 'usd')
  if (unknown !== undefined) {
    throw new Error(`TokenUsageConfig: unknown budget.${field} key "${unknown}"`)
  }
  for (const currencyKey of ['cny', 'usd'] as const) {
    const amount = value[currencyKey]
    if (amount !== undefined && (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0)) {
      throw new Error(`TokenUsageConfig: budget.${field} "${currencyKey}" must be a non-negative finite number`)
    }
  }
}

/**
 * Validate a raw `budget` config object, rejecting unknown keys and out-of-range
 * or wrongly typed fields. `0` is valid for limits and disables the cap.
 * @param value - raw config value (after volatile unwrap).
 */
export function validateBudgetConfig(value: unknown): void {
  if (value === undefined) return
  if (!isPlainObject(value)) {
    throw new Error('TokenUsageConfig: "budget" must be an object')
  }
  const unknown = Object.keys(value).find(
    key => key !== 'daily' && key !== 'monthly' && key !== 'warnRatio' && key !== 'hardBlock',
  )
  if (unknown !== undefined) {
    throw new Error(`TokenUsageConfig: unknown budget key "${unknown}"`)
  }
  if (value['daily'] !== undefined) {
    validateCurrencyAmounts(value['daily'], 'daily')
  }
  if (value['monthly'] !== undefined) {
    validateCurrencyAmounts(value['monthly'], 'monthly')
  }
  const warnRatio = value['warnRatio']
  if (warnRatio !== undefined
      && (typeof warnRatio !== 'number' || !Number.isFinite(warnRatio)
        || warnRatio < BUDGET_WARN_RATIO_MIN || warnRatio > BUDGET_WARN_RATIO_MAX)) {
    throw new Error(
      `TokenUsageConfig: budget "warnRatio" must be a finite number within ${String(BUDGET_WARN_RATIO_MIN)}–${String(BUDGET_WARN_RATIO_MAX)}`,
    )
  }
  const hardBlock = value['hardBlock']
  if (hardBlock !== undefined && typeof hardBlock !== 'boolean') {
    throw new Error('TokenUsageConfig: budget "hardBlock" must be a boolean')
  }
}

/**
 * Resolve the configured positive limit for `(period, currency)`.
 * Returns `undefined` when absent, `0`, or non-positive/non-finite.
 * @param budget - optional budget configuration.
 * @param period - `'daily'` or `'monthly'`.
 * @param currency - active display currency (`'CNY'` or `'USD'`).
 */
export function resolveBudgetLimit(
  budget: BudgetConfig | undefined,
  period: BudgetPeriodKind,
  currency: DisplayCurrency,
): number | undefined {
  if (budget === undefined) return undefined
  const amounts: BudgetAmountByCurrency | undefined = budget[period]
  if (amounts === undefined) return undefined
  const raw = currency === 'USD' ? amounts.usd : amounts.cny
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : undefined
}

/**
 * Whether at least one period (`daily` or `monthly`) has a positive limit
 * configured for `currency`.
 * @param budget - optional budget configuration.
 * @param currency - active display currency.
 */
export function hasConfiguredBudget(
  budget: BudgetConfig | undefined,
  currency: DisplayCurrency,
): boolean {
  return resolveBudgetLimit(budget, 'daily', currency) !== undefined
    || resolveBudgetLimit(budget, 'monthly', currency) !== undefined
}

/**
 * Format local calendar day (`YYYY-MM-DD`) and month (`YYYY-MM`) keys for
 * `nowMs`, matching `dayKey()` in `src/stats.ts`.
 * @param nowMs - wall-clock timestamp in epoch milliseconds.
 */
export function localDayAndMonthKeys(nowMs: number): { day: string; month: string } {
  const date = new Date(nowMs)
  const year = String(date.getFullYear())
  const monthNum = String(date.getMonth() + 1).padStart(2, '0')
  const dayNum = String(date.getDate()).padStart(2, '0')
  const month = `${year}-${monthNum}`
  return { day: `${month}-${dayNum}`, month }
}

function resolveWarnRatio(config: BudgetConfig | undefined): number {
  const raw = config?.warnRatio
  if (typeof raw === 'number' && Number.isFinite(raw)
      && raw >= BUDGET_WARN_RATIO_MIN && raw <= BUDGET_WARN_RATIO_MAX) {
    return raw
  }
  return BUDGET_WARN_RATIO_DEFAULT
}

function levelRank(level: BudgetLevel): number {
  switch (level) {
    case 'exceeded': return 2
    case 'warn': return 1
    case 'ok': return 0
  }
}

function overallLevelOf(periods: readonly BudgetPeriodStatus[]): BudgetLevel | null {
  let worst: BudgetLevel | null = null
  for (const period of periods) {
    if (period.level === null) continue
    if (worst === null || levelRank(period.level) > levelRank(worst)) {
      worst = period.level
    }
  }
  return worst
}

function buildReadyPeriod(
  period: BudgetPeriodKind,
  key: string,
  limit: number,
  spent: number,
  warnRatio: number,
): BudgetPeriodStatus {
  const ratio = spent / limit
  const level: BudgetLevel = ratio >= 1 ? 'exceeded' : ratio >= warnRatio ? 'warn' : 'ok'
  return { period, key, limit, spent, ratio, level }
}

function buildUnreadyPeriod(
  period: BudgetPeriodKind,
  key: string,
  limit: number,
): BudgetPeriodStatus {
  return { period, key, limit, spent: null, ratio: null, level: null }
}

/** Input to {@link evaluateBudgetSnapshot}. */
export interface EvaluateBudgetInput {
  config: BudgetConfig | undefined
  currency: DisplayCurrency
  costState: CostState
  usdExchangeRate: number
  byDay: readonly UsageDayRow[]
  nowMs?: number
}

/**
 * Evaluate the global spending budget snapshot from global `byDay` rows.
 * Returns `undefined` when no positive limit is configured for `currency`.
 * When `costState !== 'ready'`, keeps `costReady: false` and `blocked: false`
 * (fail-open).
 * @param input - config, display currency, cost readiness, FX rate, and day rows.
 */
export function evaluateBudgetSnapshot(input: EvaluateBudgetInput): BudgetSnapshot | undefined {
  const dailyLimit = resolveBudgetLimit(input.config, 'daily', input.currency)
  const monthlyLimit = resolveBudgetLimit(input.config, 'monthly', input.currency)
  if (dailyLimit === undefined && monthlyLimit === undefined) return undefined

  const nowMs = input.nowMs ?? Date.now()
  const { day, month } = localDayAndMonthKeys(nowMs)
  const warnRatio = resolveWarnRatio(input.config)
  const hardBlock = input.config?.hardBlock === true
  const costReady = input.costState === 'ready'

  const effectiveRate = Number.isFinite(input.usdExchangeRate) && input.usdExchangeRate > 0
    ? input.usdExchangeRate
    : DEFAULT_USD_EXCHANGE_RATE
  const convertRmb = (rmb: number): number =>
    input.currency === 'USD' ? rmb / effectiveRate : rmb

  let dailyRmb = 0
  let monthlyRmb = 0
  const monthPrefix = `${month}-`
  if (costReady) {
    for (const row of input.byDay) {
      const cost = row.cost ?? 0
      if (row.day === day) dailyRmb += cost
      if (row.day.startsWith(monthPrefix)) monthlyRmb += cost
    }
  }

  const periods: BudgetPeriodStatus[] = []
  if (dailyLimit !== undefined) {
    periods.push(costReady
      ? buildReadyPeriod('daily', day, dailyLimit, convertRmb(dailyRmb), warnRatio)
      : buildUnreadyPeriod('daily', day, dailyLimit))
  }
  if (monthlyLimit !== undefined) {
    periods.push(costReady
      ? buildReadyPeriod('monthly', month, monthlyLimit, convertRmb(monthlyRmb), warnRatio)
      : buildUnreadyPeriod('monthly', month, monthlyLimit))
  }

  if (!costReady) {
    return {
      currency: input.currency,
      warnRatio,
      hardBlock,
      costReady: false,
      periods,
      overall: null,
      blocked: false,
    }
  }

  const overall = overallLevelOf(periods)
  return {
    currency: input.currency,
    warnRatio,
    hardBlock,
    costReady: true,
    periods,
    overall,
    blocked: hardBlock && overall === 'exceeded',
  }
}

/**
 * Synchronously re-evaluate a cached {@link BudgetSnapshot} against updated
 * `nextConfig` using the cached `spent` amounts for the same currency and
 * current period keys. Returns `undefined` (fail-open) if pricing was not
 * ready, a period key has expired, `nextConfig` has no positive limits for
 * `snapshot.currency`, or `nextConfig` enables a period whose `spent` is
 * missing from `snapshot`. `BudgetGuard` also checks the evaluation day,
 * since a monthly period key stays the same across most local midnights.
 * @param snapshot - previously evaluated snapshot.
 * @param nextConfig - latest budget configuration.
 * @param nowMs - wall-clock timestamp (defaults to `Date.now()`).
 */
export function reapplyBudgetConfig(
  snapshot: BudgetSnapshot,
  nextConfig: BudgetConfig | undefined,
  nowMs: number = Date.now(),
): BudgetSnapshot | undefined {
  if (!snapshot.costReady) return undefined
  const { day, month } = localDayAndMonthKeys(nowMs)
  for (const period of snapshot.periods) {
    if (period.period === 'daily' && period.key !== day) return undefined
    if (period.period === 'monthly' && period.key !== month) return undefined
  }

  const dailyLimit = resolveBudgetLimit(nextConfig, 'daily', snapshot.currency)
  const monthlyLimit = resolveBudgetLimit(nextConfig, 'monthly', snapshot.currency)
  if (dailyLimit === undefined && monthlyLimit === undefined) return undefined

  const warnRatio = resolveWarnRatio(nextConfig)
  const hardBlock = nextConfig?.hardBlock === true
  const periods: BudgetPeriodStatus[] = []

  if (dailyLimit !== undefined) {
    const cachedDaily = snapshot.periods.find(p => p.period === 'daily' && p.key === day)
    if (cachedDaily === undefined || cachedDaily.spent === null) return undefined
    periods.push(buildReadyPeriod('daily', day, dailyLimit, cachedDaily.spent, warnRatio))
  }
  if (monthlyLimit !== undefined) {
    const cachedMonthly = snapshot.periods.find(p => p.period === 'monthly' && p.key === month)
    if (cachedMonthly === undefined || cachedMonthly.spent === null) return undefined
    periods.push(buildReadyPeriod('monthly', month, monthlyLimit, cachedMonthly.spent, warnRatio))
  }

  const overall = overallLevelOf(periods)
  return {
    currency: snapshot.currency,
    warnRatio,
    hardBlock,
    costReady: true,
    periods,
    overall,
    blocked: hardBlock && overall === 'exceeded',
  }
}

function formatAmount(amount: number, currency: DisplayCurrency): string {
  const symbol = currency === 'USD' ? '$' : '¥'
  return `${symbol}${amount.toFixed(2)}`
}

/**
 * Format a concise user-facing error message listing each exceeded period
 * (`今日` / `本月`), spent vs. limit amounts, percentage, and recovery hint.
 * @param snapshot - blocked budget snapshot.
 */
export function formatBudgetExceededMessage(snapshot: BudgetSnapshot): string {
  const exceeded = snapshot.periods.filter(p => p.level === 'exceeded')
  const targets = exceeded.length > 0 ? exceeded : snapshot.periods
  const parts: string[] = []
  for (const item of targets) {
    if (item.spent === null || item.ratio === null) continue
    const label = item.period === 'daily' ? '今日' : '本月'
    const pct = Math.round(item.ratio * 100)
    parts.push(`${label}已用 ${formatAmount(item.spent, snapshot.currency)} / ${formatAmount(item.limit, snapshot.currency)}（${String(pct)}%）`)
  }
  const detail = parts.length > 0 ? `：${parts.join('、')}` : ''
  return `消费已达预算上限${detail}。可在「插件 → Token 用量」调高上限或关闭「超支后暂停新对话」后重试。`
}
