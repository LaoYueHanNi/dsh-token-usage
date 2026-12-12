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
  evaluateBudgetSnapshot,
  formatBudgetExceededMessage,
  hasConfiguredBudget,
  localDayAndMonthKeys,
  reapplyBudgetConfig,
} from './budget.ts'
import { consoleLogger, type LoggerLike } from './log.ts'
import { readPricingContext, resolveRate } from './pricing.ts'
import { attachCosts, buildSummary, filterSummary, type RateResolver } from './stats.ts'
import { effectiveModelOf } from './usage-record.ts'
import {
  BUDGET_EXCEEDED_CODE,
  UNPRICED_KEY,
  type BudgetConfig,
  type BudgetSnapshot,
  type DisplayCurrency,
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
  message: string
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
  private cached: BudgetSnapshot | undefined
  private inflight: Promise<void> | undefined
  private rerunRequested = false
  private generation = 0

  constructor(private readonly deps: BudgetGuardDeps) {
    this.logger = deps.logger ?? consoleLogger
    this.now = deps.now ?? Date.now
  }

  /** Return the latest cached snapshot (primarily for diagnostics and tests). */
  getSnapshot(): BudgetSnapshot | undefined {
    return this.cached
  }

  /** Drop the cached snapshot and invalidate any in-flight refresh result. */
  clear(): void {
    this.generation += 1
    this.cached = undefined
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
    this.inflight = this.runLoop().finally(() => {
      this.inflight = undefined
    })
  }

  private async runLoop(): Promise<void> {
    do {
      this.rerunRequested = false
      const gen = this.generation
      try {
        const next = this.deps.evaluate !== undefined
          ? await this.deps.evaluate()
          : await this.computeSnapshot()
        if (this.generation === gen) {
          this.cached = next
        }
      } catch (error: unknown) {
        this.logger.warn(
          '[token-usage] budget snapshot refresh failed:',
          error instanceof Error ? error.message : String(error),
        )
      }
    } while (this.rerunRequested)
  }

  private async computeSnapshot(): Promise<BudgetSnapshot | undefined> {
    const config = this.deps.config()
    const currency = this.deps.currency()
    if (!hasConfiguredBudget(config, currency)) return undefined

    const dataDir = this.deps.dir()
    const nowMs = this.now()
    const context = await readPricingContext(dataDir, this.logger)
    const resolve: RateResolver = record => {
      const rules = context.ratesForModel(effectiveModelOf(record))
      if (rules === undefined) return UNPRICED_KEY
      const tokens = record.usage
      const contextSize = tokens === undefined
        ? 0
        : tokens.inputTokens + (tokens.cacheReadTokens ?? 0) + (tokens.cacheWriteTokens ?? 0)
      return resolveRate(rules, record.time, contextSize).key
    }
    const whole = await buildSummary(dataDir, undefined, resolve, this.logger, {
      fingerprint: context.fingerprint,
      isCurrent: async () =>
        this.deps.dir() === dataDir
        && (await readPricingContext(dataDir, this.logger)).fingerprint === context.fingerprint,
    })
    const { day, month } = localDayAndMonthKeys(nowMs)
    const monthSummary = attachCosts(
      {
        ...filterSummary(whole, `${month}-01`, day, undefined, context.canonical),
        ...(whole.costState !== undefined ? { costState: whole.costState } : {}),
      },
      context.table,
      context.canonical,
      context,
      this.deps.excludedCostProviders?.(),
    )
    return evaluateBudgetSnapshot({
      config,
      currency,
      costState: monthSummary.costState,
      usdExchangeRate: context.usdExchangeRate,
      byDay: monthSummary.byDay,
      nowMs,
    })
  }

  /**
   * Synchronously decide whether an outgoing conversation request should be
   * blocked. Fails open (`undefined`) when hard-block is disabled, no limit is
   * configured, the cache is missing/stale/cross-day/cross-month, or pricing
   * is unavailable.
   * @param config - latest budget config.
   * @param currency - active display currency.
   * @param nowMs - wall-clock timestamp (defaults to injected `now()`).
   */
  checkBlock(
    config: BudgetConfig | undefined,
    currency: DisplayCurrency,
    nowMs: number = this.now(),
  ): BudgetBlockVerdict | undefined {
    if (config?.hardBlock !== true || !hasConfiguredBudget(config, currency)) {
      return undefined
    }
    const cached = this.cached
    if (cached === undefined || cached.currency !== currency) {
      this.scheduleRefresh()
      return undefined
    }
    const { day, month } = localDayAndMonthKeys(nowMs)
    const expired = cached.periods.some(
      period => (period.period === 'daily' && period.key !== day)
        || (period.period === 'monthly' && period.key !== month),
    )
    if (expired) {
      this.scheduleRefresh()
      return undefined
    }
    if (!cached.costReady) {
      return undefined
    }
    const effective = reapplyBudgetConfig(cached, config, nowMs)
    if (effective === undefined) {
      this.scheduleRefresh()
      return undefined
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
