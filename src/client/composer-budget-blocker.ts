/**
 * Client-side composer hard-block coordinator backed by DSH 0.4+
 * `ctx.conversation.blocks` (`dsh-client-ui-conversation`).
 *
 * When spending budget hard-block triggers for the active session's current
 * provider (or globally), sets a localized composer block via
 * `blocks.set(sessionId, { reason })` so the input box becomes inert while the
 * host's model/provider selector remains interactive. Switching to a
 * cost-excluded (free) provider, switching to an unblocked provider, raising
 * or disabling the budget limit, switching sessions, or disposing the plugin
 * clears the block immediately.
 *
 * Degrades silently when the host does not expose `ctx.conversation.blocks`.
 *
 * @module token-usage/client/composer-budget-blocker
 */

import type { SessionId } from '@deepseek-ai/dsh-client-connection/client'
import {
  hasAnyHardBlockEnabled,
  reapplyBudgetConfigPartial,
} from '../budget.ts'
import {
  excludedCostProviderSet,
  isProviderCostExcluded,
  type AlertsStatsPayload,
  type BudgetConfig,
  type BudgetPeriodStatus,
  type BudgetSnapshot,
  type DisplayCurrency,
  type StatsPayload,
} from '../wire.ts'
import { fetchStats, subscribeStatsPayload } from './stats-client.ts'

/** Minimal structural face of DSH `ComposerBlocks` (`ctx.conversation.blocks`). */
export interface ComposerBlocksLike {
  set(sessionId: SessionId, block: { readonly reason: string } | undefined): void
}

/** Structured context handed to the localized reason formatter. */
export interface ComposerBudgetBlockInfo {
  readonly scope: 'global' | 'provider'
  readonly currency: DisplayCurrency
  readonly periods: readonly BudgetPeriodStatus[]
  readonly provider?: string
  readonly providerDisplayName?: string
}

/** Pure evaluation mirroring `BudgetGuard.checkBlock` on the browser side. */
export function evaluateComposerBudgetBlock(input: {
  readonly snapshot: BudgetSnapshot | undefined
  readonly liveBudgetConfig?: BudgetConfig | undefined
  readonly hasLiveBudgetConfig?: boolean | undefined
  readonly excludedProviders?: ReadonlySet<string> | undefined
  readonly provider?: string | undefined
  readonly providerNames?: ReadonlyMap<string, string> | undefined
  readonly nowMs?: number | undefined
  readonly formatReason: (info: ComposerBudgetBlockInfo) => string
}): { readonly reason: string; readonly needsRefresh: boolean } | undefined {
  const {
    snapshot,
    liveBudgetConfig,
    hasLiveBudgetConfig = false,
    excludedProviders,
    provider,
    providerNames,
    nowMs = Date.now(),
    formatReason,
  } = input

  // Cost-excluded (free) providers are always allowed through the budget guard,
  // even when the global spending cap is exceeded.
  if (isProviderCostExcluded(provider, excludedProviders)) {
    return undefined
  }
  if (snapshot === undefined || !snapshot.costReady) {
    return undefined
  }

  let effective = snapshot
  let needsRefresh = false
  if (hasLiveBudgetConfig) {
    if (!hasAnyHardBlockEnabled(liveBudgetConfig, snapshot.currency)) {
      return undefined
    }
    const reapplied = reapplyBudgetConfigPartial(snapshot, liveBudgetConfig, nowMs)
    if (reapplied === undefined) {
      return undefined
    }
    effective = reapplied.snapshot
    needsRefresh = reapplied.needsRefresh
  }

  if (provider !== undefined && provider !== '') {
    const providerStatus = effective.providers?.find(item => item.provider === provider)
    if (providerStatus !== undefined && providerStatus.blocked && providerStatus.excludedFromCost !== true) {
      const displayName = providerStatus.displayName ?? providerNames?.get(provider)
      return {
        reason: formatReason({
          scope: 'provider',
          currency: effective.currency,
          periods: providerStatus.periods,
          provider,
          ...(displayName !== undefined && displayName !== '' ? { providerDisplayName: displayName } : {}),
        }),
        needsRefresh,
      }
    }
  }

  if (effective.blocked) {
    return {
      reason: formatReason({
        scope: 'global',
        currency: effective.currency,
        periods: effective.periods,
      }),
      needsRefresh,
    }
  }

  return undefined
}

export interface ComposerBudgetBlockerOptions {
  readonly getBudgetConfig?: (() => { readonly hasRef: boolean; readonly value: BudgetConfig | undefined }) | undefined
  readonly getExcludedProviders?: (() => readonly string[] | undefined) | undefined
  readonly getCurrency?: (() => DisplayCurrency) | undefined
  readonly getActiveSessionId: () => string | undefined
  readonly getModelSelection: (sessionId: string) => { provider?: string | undefined; model?: string | undefined } | undefined
  readonly subscribeSessionChanges: (listener: () => void) => () => void
  readonly subscribeModelSelection: (sessionId: string, listener: () => void) => () => void
  readonly formatReason: (info: ComposerBudgetBlockInfo) => string
  readonly now?: (() => number) | undefined
  readonly fetchAlerts?: ((options: { root?: string; model?: string; provider?: string; signal: AbortSignal }) => Promise<AlertsStatsPayload>) | undefined
}

/**
 * Coordinates budget hard-block locking against `ctx.conversation.blocks`
 * independently of proactive alert switches.
 */
export class ComposerBudgetBlocker {
  private readonly now: () => number
  private readonly fetchAlerts: (options: {
    root?: string
    model?: string
    provider?: string
    signal: AbortSignal
  }) => Promise<AlertsStatsPayload>

  private blocks: ComposerBlocksLike | undefined
  private latestBudget: BudgetSnapshot | undefined
  private readonly knownProviderNames = new Map<string, string>()
  private readonly appliedBlocks = new Map<string, string>()
  private readonly ingestedFromSubscription = new WeakSet<object>()

  private started = false
  private disposed = false
  private stopDisposers: Array<() => void> = []
  private modelUnsub: (() => void) | undefined
  private watchedSessionId: string | undefined
  private inflightAbort: AbortController | undefined

  constructor(private readonly options: ComposerBudgetBlockerOptions) {
    this.now = options.now ?? (() => Date.now())
    this.fetchAlerts = options.fetchAlerts ?? (opts => fetchStats({
      intent: 'alerts',
      ...(opts.root !== undefined ? { root: opts.root } : {}),
      ...(opts.model !== undefined ? { model: opts.model } : {}),
      ...(opts.provider !== undefined ? { provider: opts.provider } : {}),
    }, { signal: opts.signal }))
  }

  /** Attach or detach the host's `ctx.conversation.blocks` registry. */
  setBlocks(next: ComposerBlocksLike | undefined): void {
    if (this.disposed) return
    if (next === this.blocks) return
    this.clearAppliedBlocks()
    this.blocks = next
    if (this.blocks !== undefined) {
      this.syncActiveSessionBlock()
      if (this.latestBudget === undefined && this.shouldFetchForHardBlock()) {
        void this.refreshFromServer()
      }
    }
  }

  /** Start listening to stats payloads, session switches, model selection, and budget edits. */
  start(): void {
    if (this.disposed || this.started) return
    this.started = true

    const unsubStats = subscribeStatsPayload((payload) => {
      this.ingestedFromSubscription.add(payload)
      this.ingestStatsPayload(payload)
    })
    this.stopDisposers.push(unsubStats)

    const unsubSessions = this.options.subscribeSessionChanges(() => {
      this.handleSessionOrModelChanged()
    })
    this.stopDisposers.push(unsubSessions)
    this.bindActiveSessionModelWatch()

    if (typeof window !== 'undefined') {
      const onConfigOrPricingChanged = (): void => {
        this.onConfigChanged()
      }
      const events = [
        'token-usage:budget-changed',
        'token-usage:excluded-cost-providers-changed',
        'token-usage:pricing-table-changed',
        'token-usage:provider-cost-multipliers-changed',
        'token-usage:peak-rules-changed',
      ]
      for (const name of events) {
        window.addEventListener(name, onConfigOrPricingChanged)
      }
      this.stopDisposers.push(() => {
        for (const name of events) {
          window.removeEventListener(name, onConfigOrPricingChanged)
        }
      })
    }

    this.syncActiveSessionBlock()
    if (this.blocks !== undefined && this.latestBudget === undefined && this.shouldFetchForHardBlock()) {
      void this.refreshFromServer()
    }
  }

  /** Notify the blocker that `modelDirectories` became available lazily. */
  onModelDirectoryReady(): void {
    if (this.disposed) return
    this.modelUnsub?.()
    this.modelUnsub = undefined
    this.watchedSessionId = undefined
    if (!this.started) return
    this.bindActiveSessionModelWatch()
    this.syncActiveSessionBlock()
  }

  /** Notify the blocker that budget/pricing/exclusion synced config changed. */
  onConfigChanged(): void {
    if (this.disposed) return
    const needsRefresh = this.syncActiveSessionBlock()
    if (this.blocks !== undefined && (needsRefresh || this.shouldFetchForHardBlock())) {
      void this.refreshFromServer()
    }
  }

  /** Feed a stats payload into the blocker's cached budget snapshot. */
  ingestStatsPayload(payload: StatsPayload): void {
    if (this.disposed) return
    if ('providerNames' in payload && payload.providerNames !== undefined) {
      for (const [key, label] of Object.entries(payload.providerNames)) {
        if (typeof label === 'string' && label !== '') this.knownProviderNames.set(key, label)
      }
    }
    if ('budget' in payload) {
      this.latestBudget = payload.budget
      for (const item of payload.budget?.providers ?? []) {
        if (item.displayName !== undefined && item.displayName !== '') {
          this.knownProviderNames.set(item.provider, item.displayName)
        }
      }
      this.syncActiveSessionBlock()
    }
  }

  /** Fetch a lightweight `fields=alerts` payload to obtain the latest budget snapshot. */
  async refreshFromServer(): Promise<void> {
    if (this.disposed || this.blocks === undefined) return
    if (typeof fetch !== 'function' && this.options.fetchAlerts === undefined) return
    this.abortInflight()
    const controller = new AbortController()
    this.inflightAbort = controller
    const root = this.options.getActiveSessionId()
    const normalizedRoot = root !== undefined && root !== '' ? root : undefined
    const selection = normalizedRoot !== undefined ? this.options.getModelSelection(normalizedRoot) : undefined
    try {
      const payload = await this.fetchAlerts({
        ...(normalizedRoot !== undefined ? { root: normalizedRoot } : {}),
        ...(selection?.model !== undefined && selection.model !== '' ? { model: selection.model } : {}),
        ...(selection?.provider !== undefined && selection.provider !== '' ? { provider: selection.provider } : {}),
        signal: controller.signal,
      })
      if (controller.signal.aborted || this.disposed) return
      if (!this.ingestedFromSubscription.has(payload)) {
        this.ingestStatsPayload(payload)
      }
    } catch {
      // Transient fetch errors fail open and preserve the prior state.
    } finally {
      if (this.inflightAbort === controller) this.inflightAbort = undefined
    }
  }

  /** Tear down subscriptions, abort in-flight requests, and clear every raised block. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.started = false
    this.abortInflight()
    this.modelUnsub?.()
    this.modelUnsub = undefined
    this.watchedSessionId = undefined
    while (this.stopDisposers.length > 0) {
      try {
        this.stopDisposers.pop()?.()
      } catch {
        // Ignore teardown listener errors.
      }
    }
    this.clearAppliedBlocks()
    this.blocks = undefined
  }

  private shouldFetchForHardBlock(): boolean {
    const budgetCfg = this.options.getBudgetConfig?.()
    if (budgetCfg?.hasRef !== true) return false
    const currency = this.options.getCurrency?.() ?? 'CNY'
    return hasAnyHardBlockEnabled(budgetCfg.value, currency)
  }

  private handleSessionOrModelChanged(): void {
    if (this.disposed) return
    this.bindActiveSessionModelWatch()
    const needsRefresh = this.syncActiveSessionBlock()
    if (needsRefresh && this.blocks !== undefined) {
      void this.refreshFromServer()
    }
  }

  private bindActiveSessionModelWatch(): void {
    const activeId = this.options.getActiveSessionId()
    if (activeId === this.watchedSessionId) return
    this.modelUnsub?.()
    this.modelUnsub = undefined
    this.watchedSessionId = activeId
    if (activeId !== undefined && activeId !== '') {
      this.modelUnsub = this.options.subscribeModelSelection(activeId, () => {
        this.syncActiveSessionBlock()
      })
    }
  }

  private syncActiveSessionBlock(): boolean {
    const blocks = this.blocks
    if (blocks === undefined) return false

    const activeId = this.options.getActiveSessionId()
    const normalizedActiveId = activeId !== undefined && activeId !== '' ? activeId : undefined

    // Always release blocks raised on sessions that are no longer active.
    for (const sid of [...this.appliedBlocks.keys()]) {
      if (sid !== normalizedActiveId) {
        this.setSessionBlock(blocks, sid, undefined)
      }
    }

    if (normalizedActiveId === undefined) return false

    const selection = this.options.getModelSelection(normalizedActiveId)
    const budgetCfg = this.options.getBudgetConfig?.()
    const excludedSet = excludedCostProviderSet(this.options.getExcludedProviders?.())
    const verdict = evaluateComposerBudgetBlock({
      snapshot: this.latestBudget,
      liveBudgetConfig: budgetCfg?.value,
      hasLiveBudgetConfig: budgetCfg?.hasRef === true,
      excludedProviders: excludedSet,
      provider: selection?.provider,
      providerNames: this.knownProviderNames,
      nowMs: this.now(),
      formatReason: this.options.formatReason,
    })

    this.setSessionBlock(blocks, normalizedActiveId, verdict?.reason)
    return verdict?.needsRefresh === true
  }

  private setSessionBlock(blocks: ComposerBlocksLike, sessionId: string, reason: string | undefined): void {
    const current = this.appliedBlocks.get(sessionId)
    if (reason === undefined) {
      if (current === undefined) return
      this.appliedBlocks.delete(sessionId)
      try {
        blocks.set(sessionId as SessionId, undefined)
      } catch {
        // Guard against disposed or non-standard host block registries.
      }
      return
    }
    if (current === reason) return
    this.appliedBlocks.set(sessionId, reason)
    try {
      blocks.set(sessionId as SessionId, { reason })
    } catch {
      this.appliedBlocks.delete(sessionId)
    }
  }

  private clearAppliedBlocks(): void {
    const blocks = this.blocks
    if (blocks === undefined || this.appliedBlocks.size === 0) {
      this.appliedBlocks.clear()
      return
    }
    for (const sessionId of [...this.appliedBlocks.keys()]) {
      this.appliedBlocks.delete(sessionId)
      try {
        blocks.set(sessionId as SessionId, undefined)
      } catch {
        // Ignore host teardown errors.
      }
    }
  }

  private abortInflight(): void {
    if (this.inflightAbort !== undefined) {
      this.inflightAbort.abort()
      this.inflightAbort = undefined
    }
  }
}
