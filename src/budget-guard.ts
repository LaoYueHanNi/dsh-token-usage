/**
 * Synchronous spending-budget hard-block guard backed by an asynchronously
 * refreshed global monthly snapshot cache. Keeps `llm/stream` waterfall checks
 * strictly synchronous (zero file I/O on the hot path) so exceeded calls throw
 * `LlmError` before `agent-loop` marks the attempt `started`.
 *
 * @module token-usage/budget-guard
 */

import { LlmError } from '@deepseek-ai/dsh-llm'
import {
  formatBudgetExceededMessage,
  hasAnyConfiguredBudget,
  hasAnyHardBlockEnabled,
  localDayAndMonthKeys,
  reapplyBudgetConfigPartial,
} from './budget.ts'
import { evaluateGlobalBudget } from './budget-summary.ts'
import { consoleLogger, type LoggerLike } from './log.ts'
import { readPricingContext, type PricingContext } from './pricing.ts'
import { createPricingRateResolver } from './stats-query.ts'
import { buildSummary } from './stats.ts'
import {
  BUDGET_EXCEEDED_CODE,
  isProviderCostExcluded,
  type BudgetConfig,
  type BudgetSnapshot,
  type DisplayCurrency,
  type PeakRuleOverride,
  type ProviderBudgetStatus,
} from './wire.ts'

/** Dependencies injected into {@link BudgetGuard}. */
export interface BudgetGuardDeps {
  /** Reads the data directory currently in force. */
  dir: () => string
  /** Reads the live effective budget config. */
  config: () => BudgetConfig | undefined
  /** Reads the active display currency. */
  currency: () => DisplayCurrency
  /** Reads the active set of provider route keys excluded from billing. */
  excludedCostProviders?: () => ReadonlySet<string>
  /** Reads the active map of custom provider billing multipliers. */
  providerCostMultipliers?: () => ReadonlyMap<string, number>
  /** Reads the active user peak-pricing overrides. */
  peakRules?: () => readonly PeakRuleOverride[]
  /** Reads the route key → display name mapping for friendly block messages. */
  providerNames?: () => Promise<Readonly<Record<string, string>>>
  /** Diagnostic sink; defaults to console. */
  logger?: LoggerLike
  /** Wall-clock source; defaults to `Date.now`. */
  now?: () => number
  /** Optional evaluation override for unit tests. */
  evaluate?: () => Promise<BudgetSnapshot | undefined>
}

/** Verdict returned when a request is synchronously blocked by budget limits. */
export interface BudgetBlockVerdict {
  snapshot: BudgetSnapshot
  /** Present when the block was triggered by a per-provider cap. */
  provider?: ProviderBudgetStatus
  message: string
}

type BudgetPricing = Pick<PricingContext, 'fingerprint' | 'usdExchangeRate'> & { currency: DisplayCurrency }

interface CachedBudget {
  snapshot: BudgetSnapshot
  day: string
  pricing: BudgetPricing | undefined
}

/**
 * Construct a `BUDGET_EXCEEDED` error compatible with both newer `dsh-llm`
 * (`LlmError.fromFailure`) and `0.2.1-rc.3` (`new LlmError(message, code)`),
 * falling back to a plain `Error` carrying `.code` and `.failure` when
 * `LlmError` is unavailable in a minimal test environment.
 * @param message - non-empty human-readable block summary.
 */
export function createBudgetExceededError(message: string): Error {
  const text = message.trim() !== '' ? message : '消费已达预算上限，请调整预算设置后重试。'
  const ctor = LlmError as (typeof LlmError & {
    fromFailure?: (failure: { code: string; message: string }) => LlmError
  }) | undefined
  if (ctor !== undefined) {
    if (typeof ctor.fromFailure === 'function') {
      return ctor.fromFailure({ code: BUDGET_EXCEEDED_CODE, message: text })
    }
    if (typeof ctor === 'function') {
      // Newer typings narrow the code to `BuiltinLlmFailureCode`; the legacy constructor accepts any string.
      return new ctor(text, BUDGET_EXCEEDED_CODE as never)
    }
  }
  const fallback = new Error(text) as Error & {
    code: string
    failure: { readonly code: string; readonly message: string }
  }
  fallback.name = 'LlmError'
  fallback.code = BUDGET_EXCEEDED_CODE
  fallback.failure = Object.freeze({ code: BUDGET_EXCEEDED_CODE, message: text })
  return fallback
}

/**
 * In-memory cache + coalesced asynchronous refresher for the global spending
 * budget snapshot.
 */
export class BudgetGuard {
  private readonly logger: LoggerLike
  private readonly now: () => number
  private cached: CachedBudget | undefined
  private evaluatingPricing: BudgetPricing | undefined
  private inflight: Promise<void> | undefined
  private rerunRequested = false
  private generation = 0

  constructor(private readonly deps: BudgetGuardDeps) {
    this.logger = deps.logger ?? consoleLogger
    this.now = deps.now ?? Date.now
  }

  /** Return the latest cached snapshot (primarily for diagnostics and tests). */
  getSnapshot(): BudgetSnapshot | undefined {
    return this.cached?.snapshot
  }

  /** Drop the cached snapshot and invalidate any in-flight refresh result. */
  clear(): void {
    this.generation += 1
    this.cached = undefined
  }

  invalidateChangedPricing(context: PricingContext): void {
    const changed = (pricing: BudgetPricing | undefined): boolean => pricing !== undefined
      && (pricing.fingerprint !== context.fingerprint
        || (pricing.currency === 'USD' && pricing.usdExchangeRate !== context.usdExchangeRate))
    if (changed(this.cached?.pricing)) {
      this.clear()
    } else if (changed(this.evaluatingPricing)) {
      this.generation += 1
    }
  }

  /** Wait until any active refresh cycle settles. */
  waitForIdle(): Promise<void> {
    return this.inflight ?? Promise.resolve()
  }

  /**
   * Schedule an asynchronous refresh of the cached global budget snapshot.
   * Concurrent calls coalesce into a serialized single-flight loop; errors
   * are logged via `logger.warn` and never thrown.
   */
  scheduleRefresh(): void {
    if (this.inflight !== undefined) {
      this.rerunRequested = true
      return
    }
    this.inflight = Promise.resolve().then(() => this.runLoop())
  }

  private async runLoop(): Promise<void> {
    try {
      do {
        this.rerunRequested = false
        const gen = this.generation
        try {
          const nowMs = this.now()
          const next = this.deps.evaluate !== undefined
            ? await this.deps.evaluate()
            : await this.computeSnapshot(nowMs)
          if (this.generation === gen) {
            this.cached = next === undefined ? undefined : {
              snapshot: next,
              day: localDayAndMonthKeys(nowMs).day,
              pricing: this.evaluatingPricing,
            }
          }
        } catch (error: unknown) {
          this.logger.warn(
            '[token-usage] budget snapshot refresh failed:',
            error instanceof Error ? error.message : String(error),
          )
        } finally {
          this.evaluatingPricing = undefined
        }
      } while (this.rerunRequested)
    } finally {
      this.inflight = undefined
    }
  }

  private async computeSnapshot(nowMs: number): Promise<BudgetSnapshot | undefined> {
    const config = this.deps.config()
    const currency = this.deps.currency()
    if (!hasAnyConfiguredBudget(config, currency)) return undefined

    const dataDir = this.deps.dir()
    const excludedCostProviders = this.deps.excludedCostProviders?.()
    const providerCostMultipliers = this.deps.providerCostMultipliers?.()
    const peakRules = this.deps.peakRules?.()
    const [context, providerNames] = await Promise.all([
      readPricingContext(dataDir, this.logger, peakRules),
      this.deps.providerNames !== undefined
        ? this.deps.providerNames().catch(() => undefined)
        : Promise.resolve(undefined),
    ])
    this.evaluatingPricing = { fingerprint: context.fingerprint, usdExchangeRate: context.usdExchangeRate, currency }
    const whole = await buildSummary(dataDir, () => new Date(nowMs), createPricingRateResolver(context), this.logger, {
      fingerprint: context.fingerprint,
      isCurrent: async () =>
        this.deps.dir() === dataDir
        && (await readPricingContext(dataDir, this.logger, this.deps.peakRules?.())).fingerprint === context.fingerprint,
    })
    return evaluateGlobalBudget(whole, context, config, currency, nowMs, excludedCostProviders, providerNames, providerCostMultipliers)
  }

  /**
   * Synchronously decide whether an outgoing conversation request should be
   * blocked. Always allows providers excluded from cost billing
   * (`excludedCostProviders`), and fails open (`undefined`) when hard-block is
   * disabled, no limit is configured, the cache is missing/stale/cross-day/cross-month,
   * or pricing is unavailable.
   * @param config - latest budget config.
   * @param currency - active display currency.
   * @param nowMs - wall-clock timestamp (defaults to injected `now()`).
   * @param provider - outgoing request provider route key (`options.provider`).
   */
  checkBlock(
    config: BudgetConfig | undefined,
    currency: DisplayCurrency,
    nowMs: number = this.now(),
    provider?: string,
  ): BudgetBlockVerdict | undefined {
    if (isProviderCostExcluded(provider, this.deps.excludedCostProviders?.())) {
      return undefined
    }
    if (!hasAnyHardBlockEnabled(config, currency)) {
      return undefined
    }
    const cached = this.cached
    if (cached === undefined || cached.snapshot.currency !== currency || cached.day !== localDayAndMonthKeys(nowMs).day) {
      this.scheduleRefresh()
      return undefined
    }
    if (!cached.snapshot.costReady) {
      return undefined
    }
    const reapplied = reapplyBudgetConfigPartial(cached.snapshot, config, nowMs)
    if (reapplied === undefined) {
      this.scheduleRefresh()
      return undefined
    }
    if (reapplied.needsRefresh) {
      this.scheduleRefresh()
    }
    const effective = reapplied.snapshot
    if (provider !== undefined && provider !== '') {
      const providerStatus = effective.providers?.find(item => item.provider === provider)
      if (providerStatus !== undefined && providerStatus.blocked) {
        return {
          snapshot: effective,
          provider: providerStatus,
          message: formatBudgetExceededMessage(
            { currency: effective.currency, periods: providerStatus.periods },
            {
              provider,
              ...(providerStatus.displayName !== undefined ? { providerDisplayName: providerStatus.displayName } : {}),
            },
          ),
        }
      }
    }
    if (effective.blocked) {
      return {
        snapshot: effective,
        message: formatBudgetExceededMessage(effective),
      }
    }
    return undefined
  }
}
