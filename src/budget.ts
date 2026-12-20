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
  type ProviderBudgetConfig,
  type ProviderBudgetStatus,
  type UsageDayRow,
} from './wire.ts'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateCurrencyAmounts(value: unknown, field: BudgetPeriodKind, prefix: string): void {
  if (!isPlainObject(value)) {
    throw new Error(`TokenUsageConfig: ${prefix} "${field}" must be an object`)
  }
  const unknown = Object.keys(value).find(key => key !== 'cny' && key !== 'usd')
  if (unknown !== undefined) {
    throw new Error(`TokenUsageConfig: unknown ${prefix}.${field} key "${unknown}"`)
  }
  for (const currencyKey of ['cny', 'usd'] as const) {
    const amount = value[currencyKey]
    if (amount !== undefined && (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0)) {
      throw new Error(`TokenUsageConfig: ${prefix}.${field} "${currencyKey}" must be a non-negative finite number`)
    }
  }
}

/** One same-period, same-currency conflict where a provider limit exceeds the global limit. */
export interface ProviderLimitConflict {
  provider: string
  period: BudgetPeriodKind
  currency: DisplayCurrency
  providerLimit: number
  globalLimit: number
}

function positiveAmount(amounts: unknown, key: 'cny' | 'usd'): number | undefined {
  if (!isPlainObject(amounts)) return undefined
  const raw = amounts[key]
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : undefined
}

/**
 * Find all same-period, same-currency limits in `config.providers` that exceed
 * the configured global limit (`0` or omitted global limit imposes no cap).
 */
export function findProviderBudgetExceedances(config: BudgetConfig | undefined): readonly ProviderLimitConflict[] {
  if (config?.providers === undefined) return []
  const conflicts: ProviderLimitConflict[] = []
  for (const [provider, providerCfg] of Object.entries(config.providers)) {
    for (const period of ['daily', 'monthly'] as const) {
      for (const currencyKey of ['cny', 'usd'] as const) {
        const globalLimit = positiveAmount(config[period], currencyKey)
        const providerLimit = positiveAmount(providerCfg?.[period], currencyKey)
        if (globalLimit !== undefined && providerLimit !== undefined && providerLimit > globalLimit) {
          conflicts.push({
            provider,
            period,
            currency: currencyKey === 'usd' ? 'USD' : 'CNY',
            providerLimit,
            globalLimit,
          })
        }
      }
    }
  }
  return conflicts
}

function validateProviderBudgetEntry(
  provider: string,
  entry: unknown,
  globalRaw: Record<string, unknown>,
): void {
  if (provider.length === 0 || provider.trim() !== provider) {
    throw new Error(`TokenUsageConfig: budget.providers key "${provider}" must be a non-empty trimmed string`)
  }
  const prefix = `budget.providers["${provider}"]`
  if (!isPlainObject(entry)) {
    throw new Error(`TokenUsageConfig: ${prefix} must be an object`)
  }
  const unknown = Object.keys(entry).find(
    key => key !== 'daily' && key !== 'monthly' && key !== 'warnRatio' && key !== 'hardBlock',
  )
  if (unknown !== undefined) {
    throw new Error(`TokenUsageConfig: unknown ${prefix} key "${unknown}"`)
  }
  if (entry['daily'] !== undefined) {
    validateCurrencyAmounts(entry['daily'], 'daily', prefix)
  }
  if (entry['monthly'] !== undefined) {
    validateCurrencyAmounts(entry['monthly'], 'monthly', prefix)
  }
  const warnRatio = entry['warnRatio']
  if (warnRatio !== undefined
      && (typeof warnRatio !== 'number' || !Number.isFinite(warnRatio)
        || warnRatio < BUDGET_WARN_RATIO_MIN || warnRatio > BUDGET_WARN_RATIO_MAX)) {
    throw new Error(
      `TokenUsageConfig: ${prefix} "warnRatio" must be a finite number within ${String(BUDGET_WARN_RATIO_MIN)}–${String(BUDGET_WARN_RATIO_MAX)}`,
    )
  }
  const hardBlock = entry['hardBlock']
  if (hardBlock !== undefined && typeof hardBlock !== 'boolean') {
    throw new Error(`TokenUsageConfig: ${prefix} "hardBlock" must be a boolean`)
  }
  for (const period of ['daily', 'monthly'] as const) {
    for (const currencyKey of ['cny', 'usd'] as const) {
      const globalLimit = positiveAmount(globalRaw[period], currencyKey)
      const providerLimit = positiveAmount(entry[period], currencyKey)
      if (globalLimit !== undefined && providerLimit !== undefined && providerLimit > globalLimit) {
        throw new Error(
          `TokenUsageConfig: ${prefix}.${period}.${currencyKey} (${String(providerLimit)}) cannot exceed global budget.${period}.${currencyKey} (${String(globalLimit)})`,
        )
      }
    }
  }
}

/**
 * Validate a raw `budget` config object, rejecting unknown keys, out-of-range
 * or wrongly typed fields, and per-provider limits exceeding the global limit
 * of the same period and currency. `0` is valid for limits and disables the cap.
 * @param value - raw config value (after volatile unwrap).
 */
export function validateBudgetConfig(value: unknown): void {
  if (value === undefined) return
  if (!isPlainObject(value)) {
    throw new Error('TokenUsageConfig: "budget" must be an object')
  }
  const unknown = Object.keys(value).find(
    key => key !== 'daily' && key !== 'monthly' && key !== 'warnRatio' && key !== 'hardBlock' && key !== 'providers',
  )
  if (unknown !== undefined) {
    throw new Error(`TokenUsageConfig: unknown budget key "${unknown}"`)
  }
  if (value['daily'] !== undefined) {
    validateCurrencyAmounts(value['daily'], 'daily', 'budget')
  }
  if (value['monthly'] !== undefined) {
    validateCurrencyAmounts(value['monthly'], 'monthly', 'budget')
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
  const providers = value['providers']
  if (providers !== undefined) {
    if (!isPlainObject(providers)) {
      throw new Error('TokenUsageConfig: budget "providers" must be an object')
    }
    for (const [providerKey, providerValue] of Object.entries(providers)) {
      validateProviderBudgetEntry(providerKey, providerValue, value)
    }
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
 * Resolve the positive limit for one provider's `(period, currency)`.
 */
export function resolveProviderBudgetLimit(
  budget: BudgetConfig | undefined,
  provider: string,
  period: BudgetPeriodKind,
  currency: DisplayCurrency,
): number | undefined {
  const providerCfg = budget?.providers?.[provider]
  if (providerCfg === undefined) return undefined
  const amounts = providerCfg[period]
  if (amounts === undefined) return undefined
  const raw = currency === 'USD' ? amounts.usd : amounts.cny
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : undefined
}

/**
 * Whether `provider` has at least one positive limit configured for `currency`.
 */
export function hasProviderConfiguredBudget(
  budget: BudgetConfig | undefined,
  provider: string,
  currency: DisplayCurrency,
): boolean {
  return resolveProviderBudgetLimit(budget, provider, 'daily', currency) !== undefined
    || resolveProviderBudgetLimit(budget, provider, 'monthly', currency) !== undefined
}

/**
 * Sorted list of provider route keys that have at least one positive limit
 * configured for `currency`.
 */
export function configuredBudgetProviders(
  budget: BudgetConfig | undefined,
  currency: DisplayCurrency,
): string[] {
  if (budget?.providers === undefined) return []
  return Object.keys(budget.providers)
    .filter(provider => hasProviderConfiguredBudget(budget, provider, currency))
    .sort((left, right) => left.localeCompare(right))
}

/**
 * Whether either the global budget or at least one provider budget has a
 * positive limit configured for `currency`.
 */
export function hasAnyConfiguredBudget(
  budget: BudgetConfig | undefined,
  currency: DisplayCurrency,
): boolean {
  return hasConfiguredBudget(budget, currency) || configuredBudgetProviders(budget, currency).length > 0
}

/**
 * Resolve effective `hardBlock` for a provider entry, inheriting top-level
 * `budget.hardBlock` when the provider override is omitted.
 */
export function resolveProviderHardBlock(
  budget: BudgetConfig | undefined,
  providerCfg: ProviderBudgetConfig | undefined,
): boolean {
  if (typeof providerCfg?.hardBlock === 'boolean') return providerCfg.hardBlock
  return budget?.hardBlock === true
}

/**
 * Whether hard-block enforcement is active on the global budget or at least
 * one provider budget configured for `currency`.
 */
export function hasAnyHardBlockEnabled(
  budget: BudgetConfig | undefined,
  currency: DisplayCurrency,
): boolean {
  if (budget?.hardBlock === true && hasConfiguredBudget(budget, currency)) return true
  for (const provider of configuredBudgetProviders(budget, currency)) {
    if (resolveProviderHardBlock(budget, budget?.providers?.[provider])) return true
  }
  return false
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

function resolveWarnRatio(config: { warnRatio?: number } | undefined, fallback?: number): number {
  const raw = config?.warnRatio
  if (typeof raw === 'number' && Number.isFinite(raw)
      && raw >= BUDGET_WARN_RATIO_MIN && raw <= BUDGET_WARN_RATIO_MAX) {
    return raw
  }
  return fallback ?? BUDGET_WARN_RATIO_DEFAULT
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
  /** Per-provider day cost in RMB (optional, required for provider daily caps). */
  providerDailyCostRmb?: ReadonlyMap<string, number>
  /** Per-provider month-to-date cost in RMB (optional, required for provider monthly caps). */
  providerMonthlyCostRmb?: ReadonlyMap<string, number>
  /** Active set of provider route keys excluded from billing. */
  excludedCostProviders?: ReadonlySet<string>
  /** Optional route key → display name mapping. */
  providerNames?: Readonly<Record<string, string>>
}

/**
 * Evaluate the global and per-provider spending budget snapshot.
 * Returns `undefined` when neither the global budget nor any provider has a
 * positive limit configured for `currency`.
 * When `costState !== 'ready'`, keeps `costReady: false` and `blocked: false`
 * (fail-open).
 * @param input - config, display currency, cost readiness, FX rate, and day/provider rows.
 */
export function evaluateBudgetSnapshot(input: EvaluateBudgetInput): BudgetSnapshot | undefined {
  const dailyLimit = resolveBudgetLimit(input.config, 'daily', input.currency)
  const monthlyLimit = resolveBudgetLimit(input.config, 'monthly', input.currency)
  const providerKeys = configuredBudgetProviders(input.config, input.currency)
  if (dailyLimit === undefined && monthlyLimit === undefined && providerKeys.length === 0) {
    return undefined
  }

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
  if (costReady && (dailyLimit !== undefined || monthlyLimit !== undefined)) {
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

  const providers: ProviderBudgetStatus[] = providerKeys.map((provider) => {
    const providerCfg = input.config?.providers?.[provider]
    const pDailyLimit = resolveProviderBudgetLimit(input.config, provider, 'daily', input.currency)
    const pMonthlyLimit = resolveProviderBudgetLimit(input.config, provider, 'monthly', input.currency)
    const pWarnRatio = resolveWarnRatio(providerCfg, warnRatio)
    const pHardBlock = resolveProviderHardBlock(input.config, providerCfg)
    const excludedFromCost = input.excludedCostProviders?.has(provider) === true
    const displayName = input.providerNames?.[provider]

    const pPeriods: BudgetPeriodStatus[] = []
    if (pDailyLimit !== undefined) {
      const spentRmb = excludedFromCost ? 0 : (input.providerDailyCostRmb?.get(provider) ?? 0)
      pPeriods.push(costReady
        ? buildReadyPeriod('daily', day, pDailyLimit, convertRmb(spentRmb), pWarnRatio)
        : buildUnreadyPeriod('daily', day, pDailyLimit))
    }
    if (pMonthlyLimit !== undefined) {
      const spentRmb = excludedFromCost ? 0 : (input.providerMonthlyCostRmb?.get(provider) ?? 0)
      pPeriods.push(costReady
        ? buildReadyPeriod('monthly', month, pMonthlyLimit, convertRmb(spentRmb), pWarnRatio)
        : buildUnreadyPeriod('monthly', month, pMonthlyLimit))
    }

    const pOverall = costReady ? overallLevelOf(pPeriods) : null
    return {
      provider,
      ...(displayName !== undefined && displayName !== '' && displayName !== provider ? { displayName } : {}),
      warnRatio: pWarnRatio,
      hardBlock: pHardBlock,
      excludedFromCost,
      periods: pPeriods,
      overall: pOverall,
      blocked: costReady && pHardBlock && pOverall === 'exceeded',
    }
  })

  if (!costReady) {
    return {
      currency: input.currency,
      warnRatio,
      hardBlock,
      costReady: false,
      periods,
      overall: null,
      blocked: false,
      ...(providers.length > 0 ? { providers } : {}),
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
    ...(providers.length > 0 ? { providers } : {}),
  }
}

/** Result of partial synchronous re-evaluation against updated budget config. */
export interface ReapplyBudgetResult {
  /** Re-evaluated snapshot containing all cached global and provider periods. */
  snapshot: BudgetSnapshot
  /** True when the updated config enables at least one period or provider missing from cache. */
  needsRefresh: boolean
}

/**
 * Synchronously re-evaluate as many periods and providers from a cached
 * {@link BudgetSnapshot} as possible against updated `nextConfig`, reusing
 * cached `spent` amounts for the same currency and current period keys.
 *
 * Unlike {@link reapplyBudgetConfig}, newly added providers or periods that are
 * missing from `snapshot` do not discard already-cached global or provider
 * statuses; instead, `needsRefresh` is set to `true` so the caller can trigger
 * an asynchronous refresh while continuing to enforce cached hard-blocks.
 *
 * Returns `undefined` when pricing was not ready, a cached period key has
 * expired, `nextConfig` has no positive limits for `snapshot.currency`, or no
 * configured period can be evaluated from `snapshot`.
 * @param snapshot - previously evaluated snapshot.
 * @param nextConfig - latest budget configuration.
 * @param nowMs - wall-clock timestamp (defaults to `Date.now()`).
 */
export function reapplyBudgetConfigPartial(
  snapshot: BudgetSnapshot,
  nextConfig: BudgetConfig | undefined,
  nowMs: number = Date.now(),
): ReapplyBudgetResult | undefined {
  if (!snapshot.costReady) return undefined
  const { day, month } = localDayAndMonthKeys(nowMs)
  for (const period of snapshot.periods) {
    if (period.period === 'daily' && period.key !== day) return undefined
    if (period.period === 'monthly' && period.key !== month) return undefined
  }
  for (const provider of snapshot.providers ?? []) {
    for (const period of provider.periods) {
      if (period.period === 'daily' && period.key !== day) return undefined
      if (period.period === 'monthly' && period.key !== month) return undefined
    }
  }

  const dailyLimit = resolveBudgetLimit(nextConfig, 'daily', snapshot.currency)
  const monthlyLimit = resolveBudgetLimit(nextConfig, 'monthly', snapshot.currency)
  const providerKeys = configuredBudgetProviders(nextConfig, snapshot.currency)
  if (dailyLimit === undefined && monthlyLimit === undefined && providerKeys.length === 0) {
    return undefined
  }

  const warnRatio = resolveWarnRatio(nextConfig)
  const hardBlock = nextConfig?.hardBlock === true
  const periods: BudgetPeriodStatus[] = []
  let needsRefresh = false

  if (dailyLimit !== undefined) {
    const cachedDaily = snapshot.periods.find(p => p.period === 'daily' && p.key === day)
    if (cachedDaily === undefined || cachedDaily.spent === null) {
      needsRefresh = true
    } else {
      periods.push(buildReadyPeriod('daily', day, dailyLimit, cachedDaily.spent, warnRatio))
    }
  }
  if (monthlyLimit !== undefined) {
    const cachedMonthly = snapshot.periods.find(p => p.period === 'monthly' && p.key === month)
    if (cachedMonthly === undefined || cachedMonthly.spent === null) {
      needsRefresh = true
    } else {
      periods.push(buildReadyPeriod('monthly', month, monthlyLimit, cachedMonthly.spent, warnRatio))
    }
  }

  const providers: ProviderBudgetStatus[] = []
  for (const provider of providerKeys) {
    const cachedProvider = snapshot.providers?.find(p => p.provider === provider)
    if (cachedProvider === undefined) {
      needsRefresh = true
      continue
    }
    const providerCfg = nextConfig?.providers?.[provider]
    const pDailyLimit = resolveProviderBudgetLimit(nextConfig, provider, 'daily', snapshot.currency)
    const pMonthlyLimit = resolveProviderBudgetLimit(nextConfig, provider, 'monthly', snapshot.currency)
    const pWarnRatio = resolveWarnRatio(providerCfg, warnRatio)
    const pHardBlock = resolveProviderHardBlock(nextConfig, providerCfg)
    const pPeriods: BudgetPeriodStatus[] = []

    if (pDailyLimit !== undefined) {
      const cachedDaily = cachedProvider.periods.find(p => p.period === 'daily' && p.key === day)
      if (cachedDaily === undefined || cachedDaily.spent === null) {
        needsRefresh = true
      } else {
        pPeriods.push(buildReadyPeriod('daily', day, pDailyLimit, cachedDaily.spent, pWarnRatio))
      }
    }
    if (pMonthlyLimit !== undefined) {
      const cachedMonthly = cachedProvider.periods.find(p => p.period === 'monthly' && p.key === month)
      if (cachedMonthly === undefined || cachedMonthly.spent === null) {
        needsRefresh = true
      } else {
        pPeriods.push(buildReadyPeriod('monthly', month, pMonthlyLimit, cachedMonthly.spent, pWarnRatio))
      }
    }

    if (pPeriods.length === 0) continue

    const pOverall = overallLevelOf(pPeriods)
    providers.push({
      provider,
      ...(cachedProvider.displayName !== undefined ? { displayName: cachedProvider.displayName } : {}),
      warnRatio: pWarnRatio,
      hardBlock: pHardBlock,
      excludedFromCost: cachedProvider.excludedFromCost,
      periods: pPeriods,
      overall: pOverall,
      blocked: pHardBlock && pOverall === 'exceeded',
    })
  }

  if (periods.length === 0 && providers.length === 0) {
    return undefined
  }

  const overall = overallLevelOf(periods)
  return {
    snapshot: {
      currency: snapshot.currency,
      warnRatio,
      hardBlock,
      costReady: true,
      periods,
      overall,
      blocked: hardBlock && overall === 'exceeded',
      ...(providers.length > 0 ? { providers } : {}),
    },
    needsRefresh,
  }
}

/**
 * Synchronously re-evaluate a cached {@link BudgetSnapshot} against updated
 * `nextConfig` using the cached `spent` amounts for the same currency and
 * current period keys. Returns `undefined` (fail-open) if pricing was not
 * ready, a period key has expired, `nextConfig` has no positive limits for
 * `snapshot.currency`, or `nextConfig` enables a global/provider period whose
 * `spent` is missing from `snapshot`.
 * @param snapshot - previously evaluated snapshot.
 * @param nextConfig - latest budget configuration.
 * @param nowMs - wall-clock timestamp (defaults to `Date.now()`).
 */
export function reapplyBudgetConfig(
  snapshot: BudgetSnapshot,
  nextConfig: BudgetConfig | undefined,
  nowMs: number = Date.now(),
): BudgetSnapshot | undefined {
  const result = reapplyBudgetConfigPartial(snapshot, nextConfig, nowMs)
  if (result === undefined || result.needsRefresh) return undefined
  return result.snapshot
}

function formatAmount(amount: number, currency: DisplayCurrency): string {
  const symbol = currency === 'USD' ? '$' : '¥'
  return `${symbol}${amount.toFixed(2)}`
}

/**
 * Format a concise user-facing error message listing each exceeded period
 * (`今日` / `本月`), spent vs. limit amounts, percentage, and recovery hint.
 * When `provider` is passed, attributes the block to that provider and reminds
 * the user they can switch to another provider.
 * @param snapshot - evaluated budget snapshot (or one provider status).
 * @param options - optional provider attribution for per-provider blocks.
 */
export function formatBudgetExceededMessage(
  snapshot: Pick<BudgetSnapshot, 'currency' | 'periods'>,
  options?: { provider?: string; providerDisplayName?: string },
): string {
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
  if (options?.provider !== undefined && options.provider !== '') {
    const label = options.providerDisplayName !== undefined && options.providerDisplayName !== ''
      ? options.providerDisplayName
      : options.provider
    return `供应商「${label}」消费已达预算上限${detail}。可切换其他供应商继续对话，或在「插件 → Token 用量」调整供应商预算后重试。`
  }
  return `消费已达预算上限${detail}。可在「插件 → Token 用量」调高上限或关闭「超支后暂停新对话」后重试。`
}
