/**
 * Host lifecycle coordinator mounting `@laoyuehanni/dsh-token-usage` onto
 * `ctx.dshGo`:
 * - `composer.actions` (`open-usage`, static manifest capsule): compact
 *   "用量 / Usage" pill above the composer that opens `usage-panel` directly.
 * - `overview.cards` (`session-overview`): compact conversation summary inside
 *   Session Details → Overview.
 * - `panels` (`usage-panel`, placed in `session.tab` and `features`): focused
 *   session detail sheet when `sessionId` is present; full global Usage +
 *   Provider Quotas tabs when opened from "All features".
 *
 * Zero-overhead when no `dshGo` bridge exists and compatible with older
 * bridges lacking NA v1.5 `overviewCard`.
 *
 * @module token-usage/dsh-go/mount
 */

import { shiftedDayKey } from '../date-range.ts'
import type { ContextHealthSnapshotRequest } from '../context-health/contract.ts'
import type { LoggerLike } from '../log.ts'
import { createMetaStoreReader, loadCostedStats, type LoadedCostedStats } from '../stats-query.ts'
import type { UsageRecord } from '../usage-record.ts'
import {
  DEFAULT_USD_EXCHANGE_RATE,
  type CostedSummary,
  type DisplayCurrency,
  type PeakRuleOverride,
  type QuotaOverviewPayload,
  type SessionContextHealthSnapshot,
  type UsageTotals,
} from '../wire.ts'
import {
  buildSessionOverviewCardData,
  buildSessionOverviewCardView,
  type LiveSessionMetrics,
} from './dock-overview.ts'
import { getDshGoStrings } from './i18n.ts'
import {
  buildQuotaPanelData,
  quotaViewSignature,
  type QuotaPanelData,
} from './quota-panel.ts'
import type {
  DshGoBridge,
  DshGoCaps,
  DshGoEvent,
  DshGoScope,
} from './types.ts'
import {
  buildUsageCopySummary,
  buildUsagePanelData,
  buildUsagePanelView,
  defaultUsageRange,
  normalizeUsageRange,
  type UsagePanelData,
  type UsagePanelDataInput,
  type UsagePanelRange,
} from './usage-panel.ts'

export const USAGE_PANEL_ID = 'usage-panel'
export const SESSION_OVERVIEW_ID = 'session-overview'

const DEFAULT_DEBOUNCE_MS = 500
const DEFERRED_REFRESH_TIMEOUT_MS = 20_000
const VIEW_QUOTA_PRELOAD_WAIT_MS = 800
const MAX_TRACKED_SCOPES = 64

export interface DshGoMountDeps {
  /** True only when loaded inside the offline `check.mjs --load` sandbox without Cordis sessions. */
  isOfflineCheck?: boolean
  dir: () => string
  currency: () => DisplayCurrency
  excludedCostProviders: () => ReadonlySet<string>
  providerCostMultipliers: () => ReadonlyMap<string, number>
  peakRules: () => readonly PeakRuleOverride[]
  providerPricingAliases?: () => Readonly<Record<string, string>>
  ensurePricingReady?: (dir: string) => Promise<void>
  contextHealthEnabled?: () => boolean
  readContextHealth?: (input: ContextHealthSnapshotRequest) => Promise<SessionContextHealthSnapshot | undefined>
  getSessionLiveRecords?: (sessionId: string) => Promise<readonly UsageRecord[]>
  readLiveSession?: (sessionId: string) => LiveSessionMetrics | undefined
  readQuotaOverview: (options?: { forceRefresh?: boolean; signal?: AbortSignal }) => Promise<QuotaOverviewPayload>
  onUsageRecorded: (listener: (sessionId?: string) => void) => () => void
  onInvalidated: (listener: () => void) => () => void
  logger?: LoggerLike
  now?: () => number
  debounceMs?: number
}

interface UnifiedPanelData {
  usage: UsagePanelData
  quota?: QuotaPanelData
}

function emptyTotals(): UsageTotals {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  }
}

function emptyCostedSummary(dataDir: string): CostedSummary {
  return {
    dataDir,
    costState: 'ready',
    modelResolutions: [],
    total: emptyTotals(),
    totalCost: 0,
    unpricedModels: [],
    pricing: {},
    byDay: [],
    byHour: [],
    byModel: [],
    byProvider: [],
    bySession: [],
    rateRows: [],
    auxRows: [],
    recent: [],
    aux: { total: emptyTotals(), cost: 0, byKind: [] },
    web: { calls: 0, failures: 0, byTool: [] },
  }
}

function hasSessionScope(scope: DshGoScope): scope is DshGoScope & { sessionId: string } {
  return typeof scope.sessionId === 'string' && scope.sessionId !== ''
}

function scopeKeyOf(scope: DshGoScope): string {
  return hasSessionScope(scope) ? `session:${scope.sessionId}` : '__global__'
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function extractOptionValue(event: DshGoEvent | undefined): unknown {
  const raw = event?.value
  if (typeof raw === 'string') return raw
  if (typeof raw === 'object' && raw !== null && 'value' in raw) {
    return (raw as { value?: unknown }).value
  }
  return undefined
}

interface ActivePanelSub {
  scope: DshGoScope
  caps: DshGoCaps
  emit: (data: Record<string, unknown> | null) => void
  schedule: () => void
  lastUsage?: UsagePanelData
}

interface ActiveOverviewSub {
  scope: DshGoScope
  caps: DshGoCaps
  emit: (data: Record<string, unknown> | null) => void
  schedule: () => void
}

/**
 * Mount `dsh-go` native surfaces (`usage-panel` + `session-overview`) onto
 * `bridge` and return a disposer cleaning up every registration and timer.
 */
export function mountDshGo(bridge: DshGoBridge, deps: DshGoMountDeps): () => void {
  const now = deps.now ?? (() => Date.now())
  const nowDate = (): Date => new Date(now())
  const debounceMs = deps.debounceMs ?? DEFAULT_DEBOUNCE_MS
  const metaStoreOf = createMetaStoreReader(deps.logger)

  let disposed = false
  const rangeByScope = new Map<string, UsagePanelRange>()
  const healthFlagByScope = new Map<string, boolean>()

  let cachedQuotaOverview: QuotaOverviewPayload | undefined
  let lastQuotaViewSig: string | undefined
  let inFlightQuotaRead: Promise<QuotaOverviewPayload | undefined> | undefined

  const activePanelSubs = new Set<ActivePanelSub>()
  const activeOverviewSubs = new Set<ActiveOverviewSub>()

  const readCachedQuotaOverview = (): Promise<QuotaOverviewPayload | undefined> => {
    if (inFlightQuotaRead !== undefined) return inFlightQuotaRead
    const task = deps.readQuotaOverview({ forceRefresh: false })
      .then((next) => {
        if (disposed) return undefined
        const changed = cachedQuotaOverview === undefined
          || cachedQuotaOverview.status !== next.status
          || (cachedQuotaOverview.status === 'ok' && next.status === 'ok' && cachedQuotaOverview.fetchedAt !== next.fetchedAt)
        cachedQuotaOverview = next
        if (changed) {
          let needRefresh = false
          for (const sub of activePanelSubs) {
            if (hasSessionScope(sub.scope)) continue
            if (lastQuotaViewSig !== undefined && lastQuotaViewSig !== quotaViewSignature(next, sub.caps)) {
              needRefresh = true
            }
          }
          if (needRefresh) {
            bridge.refresh(USAGE_PANEL_ID)
          }
          for (const sub of activePanelSubs) {
            if (hasSessionScope(sub.scope)) continue
            if (sub.lastUsage !== undefined) {
              emitPanelToSub(sub, sub.lastUsage)
            }
          }
        }
        return next
      })
      .catch(() => cachedQuotaOverview)
      .finally(() => {
        if (inFlightQuotaRead === task) {
          inFlightQuotaRead = undefined
        }
      })
    inFlightQuotaRead = task
    return task
  }

  const preloadQuotaForView = async (): Promise<void> => {
    if (deps.isOfflineCheck === true) return
    if (cachedQuotaOverview !== undefined && cachedQuotaOverview.status !== 'disabled') return
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      readCachedQuotaOverview(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, VIEW_QUOTA_PRELOAD_WAIT_MS)
        timer.unref?.()
      }),
    ])
    if (timer !== undefined) clearTimeout(timer)
  }

  const getSelectedRange = (scope: DshGoScope): UsagePanelRange => {
    if (hasSessionScope(scope)) return 'session'
    return rangeByScope.get(scopeKeyOf(scope)) ?? defaultUsageRange(scope)
  }

  const loadRangeStats = async (
    range: UsagePanelRange,
    sessionId: string | undefined,
  ): Promise<LoadedCostedStats> => {
    const dataDir = deps.dir()
    await deps.ensurePricingReady?.(dataDir)
    const today = shiftedDayKey(0, nowDate)
    const providerPricingAliases = deps.providerPricingAliases?.()
    const common = {
      dataDir,
      isCurrentDir: () => deps.dir() === dataDir,
      metaStoreOf,
      excludedCostProviders: deps.excludedCostProviders(),
      providerCostMultipliers: deps.providerCostMultipliers(),
      peakRules: deps.peakRules(),
      ...(providerPricingAliases !== undefined ? { providerPricingAliases } : {}),
      includeHeatmap: false,
      includeComparison: false,
      nowMs: now(),
      ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
    }

    if (range === 'session' && sessionId !== undefined && sessionId !== '') {
      return loadCostedStats({
        ...common,
        root: sessionId,
        scope: 'subtree',
      })
    }
    if (range === 'today') {
      return loadCostedStats({ ...common, from: today, to: today })
    }
    if (range === '7d') {
      return loadCostedStats({ ...common, from: shiftedDayKey(-6, nowDate), to: today })
    }
    return loadCostedStats({ ...common, from: shiftedDayKey(-29, nowDate), to: today })
  }

  const computeUsageInput = async (
    scope: DshGoScope,
    locale: string | undefined,
  ): Promise<UsagePanelDataInput> => {
    const range = getSelectedRange(scope)
    const currency = deps.currency()
    const live = hasSessionScope(scope) ? deps.readLiveSession?.(scope.sessionId) : undefined
    if (deps.isOfflineCheck === true) {
      return {
        range,
        summary: emptyCostedSummary(deps.dir()),
        currency,
        usdExchangeRate: DEFAULT_USD_EXCHANGE_RATE,
        now: nowDate,
        ...(locale !== undefined ? { locale } : {}),
      }
    }

    const rangeLoaded = await loadRangeStats(range, scope.sessionId)

    let contextHealth: SessionContextHealthSnapshot | undefined
    if (
      hasSessionScope(scope)
      && deps.contextHealthEnabled?.() === true
      && deps.readContextHealth !== undefined
      && deps.getSessionLiveRecords !== undefined
    ) {
      try {
        const records = await deps.getSessionLiveRecords(scope.sessionId)
        contextHealth = await deps.readContextHealth({
          sessionId: scope.sessionId,
          records,
          pricing: rangeLoaded.context,
          currency,
          costState: rangeLoaded.summary.costState,
        })
      } catch (error: unknown) {
        deps.logger?.warn('[token-usage] dsh-go context health read failed:', error)
      }
    }

    return {
      range,
      summary: rangeLoaded.summary,
      currency,
      usdExchangeRate: rangeLoaded.context.usdExchangeRate,
      now: nowDate,
      ...(locale !== undefined ? { locale } : {}),
      ...(contextHealth !== undefined ? { contextHealth } : {}),
      ...(live?.tokensPerSec !== undefined ? { speedTokensPerSec: live.tokensPerSec } : {}),
      ...(live !== undefined ? { streaming: live.streaming, inFlightOutputTokens: live.inFlightOutputTokens } : {}),
    }
  }

  const emitPanelToSub = (sub: ActivePanelSub, usage: UsagePanelData): void => {
    sub.lastUsage = usage
    const payload: UnifiedPanelData = hasSessionScope(sub.scope)
      ? { usage }
      : { usage, quota: buildQuotaPanelData(cachedQuotaOverview, sub.caps.locale, now()) }
    sub.emit(payload as unknown as Record<string, unknown>)
  }

  const pushPanelToSub = async (sub: ActivePanelSub, fetchQuotaIfMissing: boolean): Promise<void> => {
    if (disposed || !activePanelSubs.has(sub)) return
    const isSession = hasSessionScope(sub.scope)
    try {
      const [input, fetchedQuota] = await Promise.all([
        computeUsageInput(sub.scope, sub.caps.locale),
        isSession
          ? Promise.resolve(undefined)
          : deps.isOfflineCheck === true
            ? Promise.resolve<QuotaOverviewPayload>({ status: 'disabled', intervalSec: 60 })
            : fetchQuotaIfMissing || cachedQuotaOverview === undefined || cachedQuotaOverview.status === 'disabled'
              ? readCachedQuotaOverview()
              : Promise.resolve(cachedQuotaOverview),
      ])
      if (disposed || !activePanelSubs.has(sub)) return

      const key = scopeKeyOf(sub.scope)
      const hasHealth = input.contextHealth !== undefined
      const prevHealth = healthFlagByScope.get(key)
      setBounded(healthFlagByScope, key, hasHealth, MAX_TRACKED_SCOPES)
      // Initial `view()` renders `includeHealth = false` before data arrives
      // (`prevHealth === undefined`), so transitioning `undefined -> true` must
      // refresh the view structure to mount the health callout on first open.
      const healthViewChanged = (prevHealth ?? false) !== hasHealth
      let quotaViewChanged = false

      if (!isSession && fetchedQuota !== undefined) {
        const nextSig = quotaViewSignature(fetchedQuota, sub.caps)
        cachedQuotaOverview = fetchedQuota
        if (lastQuotaViewSig !== undefined && lastQuotaViewSig !== nextSig) {
          quotaViewChanged = true
        }
      }

      if (quotaViewChanged) {
        bridge.refresh(USAGE_PANEL_ID)
      } else if (healthViewChanged) {
        bridge.refresh(USAGE_PANEL_ID, sub.scope)
      }
      emitPanelToSub(sub, buildUsagePanelData(input))
    } catch (error: unknown) {
      deps.logger?.warn('[token-usage] dsh-go usage panel update failed:', error)
    }
  }

  const pushOverviewToSub = async (sub: ActiveOverviewSub): Promise<void> => {
    if (disposed || !activeOverviewSubs.has(sub)) return
    const sessionId = hasSessionScope(sub.scope) ? sub.scope.sessionId : undefined
    try {
      const live = sessionId !== undefined ? deps.readLiveSession?.(sessionId) : undefined
      if (deps.isOfflineCheck === true) {
        const data = buildSessionOverviewCardData({
          summary: emptyCostedSummary(deps.dir()),
          currency: deps.currency(),
          usdExchangeRate: DEFAULT_USD_EXCHANGE_RATE,
          ...(sub.caps.locale !== undefined ? { locale: sub.caps.locale } : {}),
        })
        sub.emit(data as unknown as Record<string, unknown>)
        return
      }
      const loaded = await loadRangeStats(sessionId !== undefined ? 'session' : 'today', sessionId)
      if (disposed || !activeOverviewSubs.has(sub)) return
      const data = buildSessionOverviewCardData({
        summary: loaded.summary,
        currency: deps.currency(),
        usdExchangeRate: loaded.context.usdExchangeRate,
        ...(sub.caps.locale !== undefined ? { locale: sub.caps.locale } : {}),
        ...(live !== undefined ? { live } : {}),
      })
      sub.emit(data as unknown as Record<string, unknown>)
    } catch (error: unknown) {
      deps.logger?.warn('[token-usage] dsh-go overview card update failed:', error)
    }
  }

  const applyQuotaSnapshot = (next: QuotaOverviewPayload): void => {
    cachedQuotaOverview = next
    let needViewRefresh = false
    for (const sub of activePanelSubs) {
      if (hasSessionScope(sub.scope)) continue
      const nextSig = quotaViewSignature(next, sub.caps)
      if (lastQuotaViewSig !== nextSig) {
        needViewRefresh = true
      }
    }
    if (needViewRefresh) {
      bridge.refresh(USAGE_PANEL_ID)
    }
    for (const sub of activePanelSubs) {
      if (hasSessionScope(sub.scope)) continue
      if (sub.lastUsage !== undefined) {
        emitPanelToSub(sub, sub.lastUsage)
      } else {
        void pushPanelToSub(sub, false)
      }
    }
  }

  // Subscribe to main-plugin usage recordings & invalidations.
  const disposeUsageRecorded = deps.onUsageRecorded((recordedSessionId) => {
    for (const sub of activePanelSubs) {
      if (!hasSessionScope(sub.scope) || recordedSessionId === undefined || sub.scope.sessionId === recordedSessionId) {
        sub.schedule()
      }
    }
    for (const sub of activeOverviewSubs) {
      if (!hasSessionScope(sub.scope) || recordedSessionId === undefined || sub.scope.sessionId === recordedSessionId) {
        sub.schedule()
      }
    }
  })

  const disposeInvalidated = deps.onInvalidated(() => {
    for (const sub of activePanelSubs) sub.schedule()
    for (const sub of activeOverviewSubs) sub.schedule()
  })

  // 1. Register `usage-panel` (focused chat detail in session; global tabs in features)
  const disposeUsagePanel = bridge.panel(USAGE_PANEL_ID, {
    view: async (scope, caps) => {
      const key = scopeKeyOf(scope)
      const includeHealth = healthFlagByScope.get(key) === true
      if (!hasSessionScope(scope)) {
        await preloadQuotaForView()
        lastQuotaViewSig = quotaViewSignature(cachedQuotaOverview, caps)
      }
      return buildUsagePanelView(scope, caps, {
        includeHealth,
        ...(!hasSessionScope(scope) && cachedQuotaOverview !== undefined ? { quotaOverview: cachedQuotaOverview } : {}),
      })
    },
    data: (scope, emit, caps) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      let stopped = false
      const sub: ActivePanelSub = {
        scope,
        caps,
        emit,
        schedule: () => {
          if (stopped || disposed || timer !== undefined) return
          timer = setTimeout(() => {
            timer = undefined
            void pushPanelToSub(sub, false)
          }, debounceMs)
          timer.unref?.()
        },
      }
      activePanelSubs.add(sub)
      const initial = pushPanelToSub(sub, true)
      const cleanup = (): void => {
        stopped = true
        activePanelSubs.delete(sub)
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
      }
      if (deps.isOfflineCheck === true) {
        return initial.then(() => cleanup)
      }
      return cleanup
    },
    actions: {
      range: async (scope, event) => {
        const nextRange = normalizeUsageRange(extractOptionValue(event), scope)
        if (!hasSessionScope(scope)) {
          setBounded(rangeByScope, scopeKeyOf(scope), nextRange, MAX_TRACKED_SCOPES)
        }
        const input = await computeUsageInput(scope, event?.locale)
        const usageData = buildUsagePanelData(input)
        for (const sub of activePanelSubs) {
          if (scopeKeyOf(sub.scope) === scopeKeyOf(scope)) {
            emitPanelToSub(sub, usageData)
          }
        }
        return { patch: { usage: usageData } }
      },
      copy: async (scope, event) => {
        const input = await computeUsageInput(scope, event?.locale)
        const s = getDshGoStrings(event?.locale)
        return {
          copy: buildUsageCopySummary(input),
          toast: s.toastCopied,
        }
      },
      refresh: (_scope, event) => {
        const locale = event?.locale
        const s = getDshGoStrings(locale)
        return {
          pending: { label: s.pendingRefreshing, timeoutMs: DEFERRED_REFRESH_TIMEOUT_MS },
          result: async (signal: AbortSignal) => {
            try {
              const next = await deps.readQuotaOverview({ forceRefresh: true, signal })
              if (disposed) return []
              applyQuotaSnapshot(next)
              const quotaData = buildQuotaPanelData(next, locale, now())
              return [
                { type: 'patch', data: { quota: quotaData } },
                { type: 'toast', text: s.toastRefreshed },
              ]
            } catch (error: unknown) {
              deps.logger?.warn('[token-usage] dsh-go quota refresh failed:', error)
              return { type: 'toast', text: s.toastRefreshFailed }
            }
          },
        }
      },
    },
  })

  // 2. Register `overview.cards` (`session-overview`) when bridge supports NA v1.5
  const disposeOverview = typeof bridge.overviewCard === 'function'
    ? bridge.overviewCard(SESSION_OVERVIEW_ID, {
      view: (_scope, caps) => buildSessionOverviewCardView(caps),
      data: (scope, emit, caps) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        let stopped = false
        const sub: ActiveOverviewSub = {
          scope,
          caps,
          emit,
          schedule: () => {
            if (stopped || disposed || timer !== undefined) return
            timer = setTimeout(() => {
              timer = undefined
              void pushOverviewToSub(sub)
            }, debounceMs)
            timer.unref?.()
          },
        }
        activeOverviewSubs.add(sub)
        const initial = pushOverviewToSub(sub)
        const cleanup = (): void => {
          stopped = true
          activeOverviewSubs.delete(sub)
          if (timer !== undefined) {
            clearTimeout(timer)
            timer = undefined
          }
        }
        if (deps.isOfflineCheck === true) {
          return initial.then(() => cleanup)
        }
        return cleanup
      },
      actions: {
        openDetail: () => ({ open: `panel:${USAGE_PANEL_ID}` }),
      },
    })
    : undefined

  return () => {
    disposed = true
    disposeUsageRecorded()
    disposeInvalidated()
    activePanelSubs.clear()
    activeOverviewSubs.clear()
    if (deps.isOfflineCheck !== true) {
      if (typeof disposeUsagePanel === 'function') disposeUsagePanel()
      if (typeof disposeOverview === 'function') disposeOverview()
    }
  }
}
