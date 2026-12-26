/**
 * Client-side proactive light-reminder controller:
 * - Coordinates cycle idempotency & "Mute today" persistence in `localStorage`.
 * - Reuses `/token-usage/stats` payloads already fetched by CostPill / UsageView
 *   and fetches lightweight `fields=alerts` snapshots only on startup, session /
 *   model switches, live config edits, or session churn when needed.
 * - Schedules at most one local wall-clock timeout only when peak-priced models
 *   are active (zero idle timers for flat-rate users).
 * - Routes alerts exclusively between foreground in-app Toast (`max 2`, `5.5s`
 *   auto-dismiss, pause on hover) and background Web `Notification` API
 *   (`document.hidden === true` & opt-in enabled), degrading gracefully if
 *   unavailable or denied.
 *
 * @module token-usage/client/proactive-alerts-controller
 */

import {
  ALERTS_LEDGER_STORAGE_KEY,
  AlertsLedgerStore,
  CACHE_COLLAPSE_WINDOW,
  evaluateBudgetAlerts,
  evaluateCacheCollapseAlert,
  evaluatePeakAlerts,
  nextPeakAlertWakeMs,
  type CacheCollapseAlertCandidate,
  type ProactiveAlertCandidate,
  type ProactiveAlertCategory,
} from '../alerts.ts'
import {
  SLOT_TZ_OFFSET_HOURS,
  type ActivePeakSchedule,
  type AlertsStatsPayload,
  type BudgetSnapshot,
  type ContextAnomalySignal,
  type ResolvedAlertsConfig,
  type StatsPayload,
} from '../wire.ts'
import { fetchStats, subscribeStatsPayload } from './stats-client.ts'
import type { FormattedProactiveAlert } from './proactive-alert-copy.ts'

/** Custom window event fired by `ProactiveAlertsDialog` to preview a test alert without mutating the ledger. */
export const ALERTS_TEST_TRIGGER_EVENT = 'token-usage:alerts-test-trigger'

/** Custom window event fired when "Mute today" entries are updated inside the current tab. */
export const ALERTS_MUTE_CHANGED_EVENT = 'token-usage:alerts-mute-changed'

/** Outcome filled synchronously onto {@link ALERTS_TEST_TRIGGER_EVENT}'s `detail`. */
export interface AlertsTestTriggerResult {
  inAppSent: boolean
  osSent: boolean
}

/** Detail payload carried by {@link ALERTS_TEST_TRIGGER_EVENT}. */
export interface AlertsTestTriggerDetail {
  osNotification?: boolean
  result?: AlertsTestTriggerResult
}

/** Default Toast visibility duration before auto-dismiss (ms). */
export const PROACTIVE_TOAST_DURATION_MS = 5_500

/** Maximum simultaneously displayed in-app proactive alert toasts. */
export const MAX_VISIBLE_PROACTIVE_TOASTS = 2

/** Maximum timer slice when waiting for a distant peak transition (ms). */
const MAX_WAKE_SLICE_MS = 300_000
/** Coarse timer slice while peak alerts are muted for the rest of today (ms). */
const MAX_MUTED_WAKE_SLICE_MS = 3_600_000
const MIN_WAKE_DELAY_MS = 50
const SESSION_CHURN_DEBOUNCE_MS = 350
const STALE_FOCUS_REFRESH_MS = 10 * 60_000

function alertPriorityRank(alert: ProactiveAlertCandidate): number {
  if (alert.kind === 'budget-crossed') {
    if (alert.blocked) return 4
    if (alert.level === 'exceeded') return 3
    return 2
  }
  if (alert.kind === 'cache-collapse') return 2
  return alert.kind === 'peak-upcoming' ? 2 : 1
}

function nextUtcOffsetMidnightMs(nowMs: number, tzOffsetHours: number): number {
  const offsetMs = tzOffsetHours * 3_600_000
  const nextDay = Math.floor((nowMs + offsetMs) / 86_400_000) + 1
  return nextDay * 86_400_000 - offsetMs
}

function signalToCacheCollapseCandidate(signal: ContextAnomalySignal): CacheCollapseAlertCandidate {
  return {
    kind: 'cache-collapse',
    dedupeKey: signal.dedupeKey,
    cycleKey: signal.cycleKey,
    category: 'context',
    severity: 'warning',
    sessionId: signal.sessionId,
    consecutiveTurns: signal.consecutiveTurns,
    avgHitRatePct: signal.avgHitRatePct,
    baselineHitRatePct: signal.baselineHitRatePct,
    promptTokens: signal.promptTokens,
    model: signal.model,
    action: 'open-context-health',
  }
}

/** Minimal Web `Notification` constructor contract for safe testing & degradation. */
export interface NotificationConstructorLike {
  readonly permission?: NotificationPermission
  new (title: string, options?: NotificationOptions): {
    onclick?: ((this: Notification, ev: Event) => unknown) | null
    close?: () => void
  }
}

/** One active in-app Toast item displayed in the bottom-right portal stack. */
export interface ActiveProactiveToast {
  readonly uid: number
  readonly alert: ProactiveAlertCandidate
  readonly durationMs: number
  readonly paused: boolean
  readonly isTest?: true
  readonly customCopy?: FormattedProactiveAlert
}

interface InternalToast {
  uid: number
  alert: ProactiveAlertCandidate
  durationMs: number
  remainingMs: number
  startedAtMs: number
  paused: boolean
  isTest?: true
  customCopy?: FormattedProactiveAlert
  timer: ReturnType<typeof setTimeout> | undefined
}

export interface ProactiveAlertsControllerOptions {
  getConfig: () => ResolvedAlertsConfig
  subscribeConfig?: ((listener: () => void) => () => void) | undefined
  getActiveSessionId?: (() => string | undefined) | undefined
  getModelSelection?: ((sessionId: string) => { provider?: string | undefined; model?: string | undefined } | undefined) | undefined
  subscribeSessionChanges?: ((listener: () => void) => () => void) | undefined
  subscribeModelSelection?: ((sessionId: string, listener: () => void) => () => void) | undefined
  onOpenBudgetSettings?: (() => void) | undefined
  onOpenContextHealth?: ((sessionId: string) => void) | undefined
  formatAlert: (alert: ProactiveAlertCandidate) => FormattedProactiveAlert
  formatTestAlert?: (() => FormattedProactiveAlert) | undefined
  now?: (() => number) | undefined
  ledger?: AlertsLedgerStore | undefined
  fetchAlerts?: ((options: { root?: string; model?: string; provider?: string; signal: AbortSignal }) => Promise<AlertsStatsPayload>) | undefined
  getNotificationConstructor?: (() => NotificationConstructorLike | undefined) | undefined
  isDocumentHidden?: (() => boolean) | undefined
}

/**
 * Stateful coordinator managing foreground Toast stack, background OS
 * notification dispatch, peak clock scheduling, and clean Cordis teardown.
 */
export class ProactiveAlertsController {
  private readonly ledger: AlertsLedgerStore
  private readonly now: () => number
  private readonly fetchAlerts: (options: {
    root?: string
    model?: string
    provider?: string
    signal: AbortSignal
  }) => Promise<AlertsStatsPayload>
  private readonly getNotificationConstructor: () => NotificationConstructorLike | undefined
  private readonly isDocumentHidden: () => boolean

  private readonly toastListeners = new Set<() => void>()
  private readonly activeToasts: InternalToast[] = []
  private toastsSnapshot: readonly ActiveProactiveToast[] = []
  private nextUid = 0

  private latestBudget: BudgetSnapshot | undefined
  private latestSchedules: ActivePeakSchedule[] = []
  private latestContextAnomaly: CacheCollapseAlertCandidate | undefined
  private readonly knownProviderNames = new Map<string, string>()
  private readonly lastChipRequestsBySession = new Map<string, number>()
  private lastStatsSettledAt = 0

  private wakeTimer: ReturnType<typeof setTimeout> | undefined
  private churnTimer: ReturnType<typeof setTimeout> | undefined
  private inflightAbort: AbortController | undefined

  private started = false
  private disposed = false
  private stopDisposers: Array<() => void> = []
  private modelUnsub: (() => void) | undefined
  private watchedModelSessionId: string | undefined
  private lastSelectionKey = ''
  private pendingSelectionRefresh = false
  private readonly ingestedFromSubscription = new WeakSet<object>()

  constructor(private readonly options: ProactiveAlertsControllerOptions) {
    this.ledger = options.ledger ?? new AlertsLedgerStore()
    this.now = options.now ?? (() => Date.now())
    this.fetchAlerts = options.fetchAlerts ?? (opts => fetchStats({
      intent: 'alerts',
      ...(opts.root !== undefined ? { root: opts.root } : {}),
      ...(opts.model !== undefined ? { model: opts.model } : {}),
      ...(opts.provider !== undefined ? { provider: opts.provider } : {}),
    }, { signal: opts.signal }))
    this.getNotificationConstructor = options.getNotificationConstructor ?? (() => {
      if (typeof window === 'undefined') return undefined
      const raw = (window as unknown as { Notification?: unknown }).Notification
      return typeof raw === 'function' ? (raw as NotificationConstructorLike) : undefined
    })
    this.isDocumentHidden = options.isDocumentHidden ?? (() =>
      typeof document !== 'undefined' && document.hidden === true)
  }

  /** Current immutable snapshot of active visible Toast items (for `useSyncExternalStore`). */
  getToastsSnapshot = (): readonly ActiveProactiveToast[] => this.toastsSnapshot

  /** Subscribe to visible Toast stack updates. */
  subscribeToasts = (listener: () => void): (() => void) => {
    this.toastListeners.add(listener)
    return () => { this.toastListeners.delete(listener) }
  }

  /** Begin background monitoring, listeners, and initial state fetch (idempotent). */
  start(): void {
    if (this.disposed || this.started) return
    this.started = true

    const onConfigChange = (): void => { this.handleConfigChanged() }
    const unsubConfig = this.options.subscribeConfig?.(onConfigChange)
    if (unsubConfig !== undefined) this.stopDisposers.push(unsubConfig)

    const unsubStats = subscribeStatsPayload(payload => {
      this.ingestedFromSubscription.add(payload)
      this.ingestStatsPayload(payload)
    })
    this.stopDisposers.push(unsubStats)

    const onSessionListChange = (): void => { this.handleSessionOrSelectionEvent() }
    const unsubSessions = this.options.subscribeSessionChanges?.(onSessionListChange)
    if (unsubSessions !== undefined) this.stopDisposers.push(unsubSessions)
    this.bindActiveSessionModelWatch()

    if (typeof document !== 'undefined') {
      const onVisibility = (): void => {
        if (!this.isDocumentHidden()) {
          this.evaluateNow()
          this.scheduleNextWake()
          const config = this.options.getConfig()
          if (config.enabled && (this.now() - this.lastStatsSettledAt) >= STALE_FOCUS_REFRESH_MS) {
            void this.refreshFromServer()
          }
        }
      }
      document.addEventListener('visibilitychange', onVisibility)
      this.stopDisposers.push(() => { document.removeEventListener('visibilitychange', onVisibility) })
    }

    if (typeof window !== 'undefined') {
      const onFocus = (): void => {
        this.evaluateNow()
        this.scheduleNextWake()
      }
      const onPricingOrBudgetChanged = (): void => { void this.refreshFromServer() }
      const onAlertsConfigChanged = (): void => { this.handleConfigChanged() }
      const onStorage = (event: StorageEvent): void => {
        if (event.key !== ALERTS_LEDGER_STORAGE_KEY && event.key !== null) return
        this.ledger.reloadFromStorage(event.key === null || event.newValue === null)
        const nowMs = this.now()
        this.clearToastsWhere(toast => toast.isTest !== true && this.ledger.isMutedToday(toast.alert.category, nowMs))
        this.scheduleNextWake()
      }
      const onMuteChanged = (): void => {
        this.ledger.reloadFromStorage()
        const nowMs = this.now()
        this.clearToastsWhere(toast => toast.isTest !== true && this.ledger.isMutedToday(toast.alert.category, nowMs))
        this.scheduleNextWake()
      }
      const onTestTrigger = (event: Event): void => {
        const detail = (event as CustomEvent<AlertsTestTriggerDetail>).detail
        const result = this.sendTestAlert(detail?.osNotification)
        if (detail !== undefined && typeof detail === 'object') {
          detail.result = result
        }
      }
      window.addEventListener('focus', onFocus)
      window.addEventListener('storage', onStorage)
      window.addEventListener('token-usage:pricing-table-changed', onPricingOrBudgetChanged)
      window.addEventListener('token-usage:excluded-cost-providers-changed', onPricingOrBudgetChanged)
      window.addEventListener('token-usage:provider-cost-multipliers-changed', onPricingOrBudgetChanged)
      window.addEventListener('token-usage:peak-rules-changed', onPricingOrBudgetChanged)
      window.addEventListener('token-usage:alerts-config-changed', onAlertsConfigChanged)
      window.addEventListener(ALERTS_MUTE_CHANGED_EVENT, onMuteChanged)
      window.addEventListener(ALERTS_TEST_TRIGGER_EVENT, onTestTrigger)
      this.stopDisposers.push(() => {
        window.removeEventListener('focus', onFocus)
        window.removeEventListener('storage', onStorage)
        window.removeEventListener('token-usage:pricing-table-changed', onPricingOrBudgetChanged)
        window.removeEventListener('token-usage:excluded-cost-providers-changed', onPricingOrBudgetChanged)
        window.removeEventListener('token-usage:provider-cost-multipliers-changed', onPricingOrBudgetChanged)
        window.removeEventListener('token-usage:peak-rules-changed', onPricingOrBudgetChanged)
        window.removeEventListener('token-usage:alerts-config-changed', onAlertsConfigChanged)
        window.removeEventListener(ALERTS_MUTE_CHANGED_EVENT, onMuteChanged)
        window.removeEventListener(ALERTS_TEST_TRIGGER_EVENT, onTestTrigger)
      })
    }

    this.lastSelectionKey = this.currentSelectionKey()
    this.scheduleNextWake()
    if (this.options.getConfig().enabled) {
      void this.refreshFromServer()
    }
  }

  /** Rebind the active session's model directory listener when host `modelDirectories` attaches lazily. */
  onModelDirectoryReady(): void {
    if (this.disposed) return
    this.modelUnsub?.()
    this.modelUnsub = undefined
    this.watchedModelSessionId = undefined
    if (!this.started) return
    this.bindActiveSessionModelWatch()
    const nextKey = this.currentSelectionKey()
    if (nextKey !== this.lastSelectionKey) {
      this.lastSelectionKey = nextKey
      void this.refreshFromServer()
    }
  }

  /** Pause monitoring and release DOM/network timers cleanly. */
  stop(): void {
    if (!this.started) return
    this.started = false
    this.clearWakeTimer()
    this.clearChurnTimer()
    this.abortInflight()
    this.modelUnsub?.()
    this.modelUnsub = undefined
    this.watchedModelSessionId = undefined
    this.pendingSelectionRefresh = false
    while (this.stopDisposers.length > 0) {
      try {
        this.stopDisposers.pop()?.()
      } catch {
        // Guard listener teardown errors.
      }
    }
  }

  /** Permanently dispose controller, active timers, and visible toasts. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stop()
    this.clearAllToasts()
    this.toastListeners.clear()
  }

  /** Manually feed a snapshot (used directly by tests and live stats hooks). */
  ingestStatsPayload(payload: StatsPayload, options?: { requestedRoot?: string }): void {
    if (this.disposed) return
    this.lastStatsSettledAt = this.now()
    let shouldRefreshForChipAnomaly = false
    if ('providerNames' in payload && payload.providerNames !== undefined) {
      for (const [key, label] of Object.entries(payload.providerNames)) {
        if (typeof label === 'string' && label !== '') this.knownProviderNames.set(key, label)
      }
    }
    if ('budget' in payload && payload.budget !== undefined) {
      for (const item of payload.budget.providers ?? []) {
        if (item.displayName !== undefined && item.displayName !== '') {
          this.knownProviderNames.set(item.provider, item.displayName)
        }
      }
    }
    if (payload.scope === 'alerts') {
      this.latestBudget = payload.budget
      this.latestSchedules = [...payload.peakSchedules]
      if (payload.contextAnomaly !== undefined) {
        this.latestContextAnomaly = signalToCacheCollapseCandidate(payload.contextAnomaly)
      } else if (
        options?.requestedRoot !== undefined
        && this.latestContextAnomaly?.sessionId === options.requestedRoot
      ) {
        this.latestContextAnomaly = undefined
      }
    } else if (payload.scope === 'sidebar-summary') {
      this.latestBudget = payload.budget
      if (payload.peakSchedule !== undefined) {
        this.upsertSchedule(payload.peakSchedule)
      }
      for (const item of payload.topProviders) {
        if (item.displayName !== undefined && item.displayName !== '') {
          this.knownProviderNames.set(item.provider, item.displayName)
        }
      }
    } else if ((payload.scope === 'whole' && 'byDay' in payload) || payload.scope === 'session') {
      this.latestBudget = payload.budget
      if (payload.scope === 'session') {
        if (payload.peakSchedule !== undefined) {
          this.upsertSchedule(payload.peakSchedule)
        }
        const series = 'mainRequestSequence' in payload && payload.mainRequestSequence !== undefined
          ? payload.mainRequestSequence
          : ('requestSequence' in payload ? payload.requestSequence : undefined)
        const sessionId = payload.sessionIds[0]
        if (series !== undefined && sessionId !== undefined && sessionId !== '') {
          this.latestContextAnomaly = evaluateCacheCollapseAlert(series, {
            sessionId,
            nowMs: this.now(),
            config: this.options.getConfig(),
          })
        } else if (sessionId !== undefined && sessionId !== '' && 'total' in payload) {
          // On conversation views where the Usage tab is closed, CostPill still
          // polls `fields=chip`; refresh lightweight `fields=alerts?root=<sid>`
          // once when the active session completes a new request.
          const prevRequests = this.lastChipRequestsBySession.get(sessionId)
          const nextRequests = payload.total.requests
          this.lastChipRequestsBySession.set(sessionId, nextRequests)
          if (
            this.started
            && prevRequests !== undefined
            && nextRequests > prevRequests
            && nextRequests >= CACHE_COLLAPSE_WINDOW + 1
            && this.options.getConfig().enabled
            && this.options.getConfig().contextAnomaly.enabled
            && sessionId === this.options.getActiveSessionId?.()
          ) {
            shouldRefreshForChipAnomaly = true
          }
        }
      }
    }
    this.evaluateNow()
    this.scheduleNextWake()
    if (shouldRefreshForChipAnomaly) {
      void this.refreshFromServer()
    }
  }

  /** Fetch the latest `fields=alerts` state from the host and evaluate immediately. */
  async refreshFromServer(): Promise<void> {
    if (this.disposed || !this.options.getConfig().enabled) return
    if (typeof fetch !== 'function' && this.options.fetchAlerts === undefined) return
    this.abortInflight()
    const controller = new AbortController()
    this.inflightAbort = controller
    const root = this.options.getActiveSessionId?.()
    const normalizedRoot = root !== undefined && root !== '' ? root : undefined
    const selection = normalizedRoot !== undefined ? this.options.getModelSelection?.(normalizedRoot) : undefined
    try {
      const payload = await this.fetchAlerts({
        ...(normalizedRoot !== undefined ? { root: normalizedRoot } : {}),
        ...(selection?.model !== undefined && selection.model !== '' ? { model: selection.model } : {}),
        ...(selection?.provider !== undefined && selection.provider !== '' ? { provider: selection.provider } : {}),
        signal: controller.signal,
      })
      if (controller.signal.aborted || this.disposed) return
      if (!this.ingestedFromSubscription.has(payload)) {
        this.ingestStatsPayload(payload, {
          ...(normalizedRoot !== undefined ? { requestedRoot: normalizedRoot } : {}),
        })
      } else if (
        payload.scope === 'alerts'
        && payload.contextAnomaly === undefined
        && normalizedRoot !== undefined
        && this.latestContextAnomaly?.sessionId === normalizedRoot
      ) {
        this.latestContextAnomaly = undefined
      }
    } catch {
      // Transient fetch failures leave the prior state intact silently.
    } finally {
      if (this.inflightAbort === controller) this.inflightAbort = undefined
    }
  }

  /** Evaluate cached peak schedules and budget state at `this.now()`. */
  evaluateNow(): void {
    if (this.disposed) return
    const nowMs = this.now()
    const config = this.options.getConfig()
    if (!config.enabled) return

    const peakAlerts = evaluatePeakAlerts(this.latestSchedules, nowMs, config)
    const rawBudgetAlerts = evaluateBudgetAlerts(this.latestBudget, config)
    const budgetAlerts = rawBudgetAlerts.map((alert) => {
      if (alert.scope !== 'provider' || alert.provider === undefined || alert.providerDisplayName !== undefined) {
        return alert
      }
      const cached = this.knownProviderNames.get(alert.provider)
      return cached !== undefined ? { ...alert, providerDisplayName: cached } : alert
    })
    const batchDispatchedUids = new Set<number>()
    const contextAlerts = this.latestContextAnomaly !== undefined ? [this.latestContextAnomaly] : []
    for (const candidate of [...budgetAlerts, ...contextAlerts, ...peakAlerts]) {
      this.dispatchCandidate(candidate, nowMs, config, batchDispatchedUids)
    }
  }

  /** Dismiss one visible Toast by uid. */
  dismissToast(uid: number): void {
    const idx = this.activeToasts.findIndex(item => item.uid === uid)
    if (idx < 0) return
    const [removed] = this.activeToasts.splice(idx, 1)
    if (removed?.timer !== undefined) clearTimeout(removed.timer)
    this.publishToasts()
  }

  /** Pause the auto-dismiss countdown while pointer/focus rests on a Toast. */
  pauseToast(uid: number): void {
    const item = this.activeToasts.find(entry => entry.uid === uid)
    if (item === undefined || item.paused) return
    if (item.timer !== undefined) {
      clearTimeout(item.timer)
      item.timer = undefined
    }
    const elapsed = Math.max(0, this.now() - item.startedAtMs)
    item.remainingMs = Math.max(0, item.remainingMs - elapsed)
    item.paused = true
    this.publishToasts()
  }

  /** Resume the auto-dismiss countdown when pointer/focus leaves a Toast. */
  resumeToast(uid: number): void {
    const item = this.activeToasts.find(entry => entry.uid === uid)
    if (item === undefined || !item.paused || this.disposed) return
    item.paused = false
    item.startedAtMs = this.now()
    if (item.remainingMs <= 0) {
      this.dismissToast(uid)
      return
    }
    item.timer = setTimeout(() => { this.dismissToast(uid) }, item.remainingMs)
    this.publishToasts()
  }

  /** Mute one alert category for its calendar day (`UTC+8` for `peak`, local for others) and dismiss matching active toasts. */
  muteToday(category: ProactiveAlertCategory, uid?: number): void {
    const nowMs = this.now()
    this.ledger.muteToday(category, nowMs)
    if (uid !== undefined) this.dismissToast(uid)
    this.clearToastsWhere(toast => toast.isTest !== true && toast.alert.category === category)
    if (category === 'peak') {
      this.scheduleNextWake()
    }
  }

  /** Emit a preview Toast (and optional OS Notification) without touching the dedupe/mute ledger. */
  sendTestAlert(osNotificationOverride?: boolean): AlertsTestTriggerResult {
    if (this.disposed) return { inAppSent: false, osSent: false }
    const nowMs = this.now()
    const sampleAlert: ProactiveAlertCandidate = {
      kind: 'offpeak-start',
      dedupeKey: `test:${String(nowMs)}:${String(this.nextUid + 1)}`,
      cycleKey: '1970-01-01',
      category: 'peak',
      severity: 'success',
      brandKey: 'deepseek',
      brandLabel: 'DeepSeek',
      offPeakStartMinute: 12 * 60,
      offPeakEndMinute: null,
      transitionAtMs: nowMs,
    }
    const copy = this.options.formatTestAlert?.() ?? this.options.formatAlert(sampleAlert)
    const uid = this.tryEnqueueToast(sampleAlert, nowMs, new Set(), {
      isTest: true,
      customCopy: copy,
    })
    const inAppSent = uid !== undefined

    let osSent = false
    const wantOs = osNotificationOverride ?? this.options.getConfig().osNotification
    if (wantOs) {
      const NotificationCtor = this.getNotificationConstructor()
      if (NotificationCtor !== undefined && NotificationCtor.permission === 'granted') {
        try {
          const notif = new NotificationCtor(copy.title, {
            body: copy.meta,
            tag: 'dsh-token-usage:test-alert',
          })
          notif.onclick = () => {
            try {
              if (typeof window !== 'undefined' && typeof window.focus === 'function') {
                window.focus()
              }
            } catch {
              // Focus invocation can be blocked by sandboxed hosts.
            }
            try {
              notif.close?.()
            } catch {
              // Ignore close failures on stale notifications.
            }
          }
          osSent = true
        } catch {
          osSent = false
        }
      }
    }
    return { inAppSent, osSent }
  }

  /** Execute the lightweight action link on a Toast and dismiss it. */
  triggerToastAction(uid: number): void {
    const item = this.activeToasts.find(entry => entry.uid === uid)
    if (item === undefined) return
    if (item.isTest !== true) {
      if (item.alert.kind === 'budget-crossed' && item.alert.action === 'open-budget-settings') {
        this.options.onOpenBudgetSettings?.()
      } else if (item.alert.kind === 'cache-collapse' && item.alert.action === 'open-context-health') {
        this.options.onOpenContextHealth?.(item.alert.sessionId)
      }
    }
    this.dismissToast(uid)
  }

  private handleConfigChanged(): void {
    if (this.disposed) return
    const config = this.options.getConfig()
    if (!config.enabled) {
      this.clearWakeTimer()
      this.clearAllToasts()
      return
    }
    if (!config.inAppToast) {
      this.clearAllToasts()
    } else {
      this.clearToastsWhere((toast) => {
        if (toast.isTest === true) return false
        if (toast.alert.category === 'peak' && !config.peak.enabled) return true
        if (toast.alert.category === 'budget' && !config.budget.enabled) return true
        if (toast.alert.category === 'context' && !config.contextAnomaly.enabled) return true
        return false
      })
    }
    if (!config.contextAnomaly.enabled) {
      this.latestContextAnomaly = undefined
    }
    this.evaluateNow()
    this.scheduleNextWake()
    if (this.started && this.latestBudget === undefined && this.latestSchedules.length === 0) {
      void this.refreshFromServer()
    }
  }

  private handleSessionOrSelectionEvent(): void {
    if (this.disposed || !this.started) return
    this.bindActiveSessionModelWatch()
    const nextKey = this.currentSelectionKey()
    if (nextKey !== this.lastSelectionKey) {
      this.pendingSelectionRefresh = true
      this.lastSelectionKey = nextKey
    }
    if (!this.options.getConfig().enabled) return

    this.clearChurnTimer()
    this.churnTimer = setTimeout(() => {
      this.churnTimer = undefined
      if (this.disposed || !this.started) return
      const selectionChanged = this.pendingSelectionRefresh
      this.pendingSelectionRefresh = false
      // Skip duplicate fetch if CostPill/UsageView just settled fresh stats cleanly.
      if (!selectionChanged && (this.now() - this.lastStatsSettledAt) < 600) return
      void this.refreshFromServer()
    }, SESSION_CHURN_DEBOUNCE_MS)
  }

  private bindActiveSessionModelWatch(): void {
    const activeId = this.options.getActiveSessionId?.()
    if (activeId === this.watchedModelSessionId) return
    this.modelUnsub?.()
    this.modelUnsub = undefined
    this.watchedModelSessionId = activeId
    if (activeId !== undefined && activeId !== '') {
      this.modelUnsub = this.options.subscribeModelSelection?.(activeId, () => {
        this.handleSessionOrSelectionEvent()
      })
    }
  }

  private currentSelectionKey(): string {
    const activeId = this.options.getActiveSessionId?.() ?? ''
    const sel = activeId !== '' ? this.options.getModelSelection?.(activeId) : undefined
    return `${activeId}\t${sel?.provider ?? ''}\t${sel?.model ?? ''}`
  }

  private upsertSchedule(schedule: ActivePeakSchedule): void {
    const idx = this.latestSchedules.findIndex(
      item => item.model === schedule.model && (item.provider ?? '') === (schedule.provider ?? ''),
    )
    if (idx >= 0) {
      this.latestSchedules[idx] = schedule
    } else {
      this.latestSchedules.push(schedule)
    }
  }

  private dispatchCandidate(
    candidate: ProactiveAlertCandidate,
    nowMs: number,
    config: ResolvedAlertsConfig,
    batchDispatchedUids: Set<number>,
  ): void {
    if (candidate.category === 'peak' && !config.peak.enabled) return
    if (candidate.category === 'budget' && !config.budget.enabled) return
    if (candidate.category === 'context' && !config.contextAnomaly.enabled) return
    if (this.ledger.isMutedToday(candidate.category, nowMs)) return
    if (this.ledger.hasDeduped(candidate.dedupeKey, nowMs)) return

    const hidden = this.isDocumentHidden()
    const useOs = hidden && config.osNotification
    const useToast = !hidden && config.inAppToast
    if (!useOs && !useToast) return

    if (useOs) {
      // Re-verify shared localStorage immediately before dispatching an OS
      // notification so sibling tabs do not pop duplicate system banners.
      this.ledger.syncFromStorage()
      if (this.ledger.isMutedToday(candidate.category, nowMs)) return
      if (this.ledger.hasDeduped(candidate.dedupeKey, nowMs)) return
      const delivered = this.dispatchOsNotification(candidate)
      if (delivered) {
        this.ledger.markDeduped(candidate.dedupeKey, candidate.cycleKey, nowMs)
      }
      return
    }

    const uid = this.tryEnqueueToast(candidate, nowMs, batchDispatchedUids)
    if (uid !== undefined) {
      this.ledger.markDeduped(candidate.dedupeKey, candidate.cycleKey, nowMs)
    }
  }

  private dispatchOsNotification(candidate: ProactiveAlertCandidate): boolean {
    const NotificationCtor = this.getNotificationConstructor()
    if (NotificationCtor === undefined || NotificationCtor.permission !== 'granted') {
      return false
    }
    const copy = this.options.formatAlert(candidate)
    try {
      const notif = new NotificationCtor(copy.title, {
        body: copy.meta,
        tag: candidate.dedupeKey,
      })
      notif.onclick = () => {
        try {
          if (typeof window !== 'undefined' && typeof window.focus === 'function') {
            window.focus()
          }
        } catch {
          // Focus invocation can be blocked by sandboxed hosts.
        }
        if (candidate.kind === 'budget-crossed' && candidate.action === 'open-budget-settings') {
          this.options.onOpenBudgetSettings?.()
        } else if (candidate.kind === 'cache-collapse' && candidate.action === 'open-context-health') {
          this.options.onOpenContextHealth?.(candidate.sessionId)
        }
        try {
          notif.close?.()
        } catch {
          // Ignore close failures on stale notifications.
        }
      }
      return true
    } catch {
      return false
    }
  }

  private tryEnqueueToast(
    candidate: ProactiveAlertCandidate,
    nowMs: number,
    batchDispatchedUids: Set<number>,
    meta?: { isTest?: true; customCopy?: FormattedProactiveAlert },
  ): number | undefined {
    const isTest = meta?.isTest === true
    const incomingRank = alertPriorityRank(candidate)
    while (this.activeToasts.length >= MAX_VISIBLE_PROACTIVE_TOASTS) {
      let evictIndex = -1
      let evictRank = Number.POSITIVE_INFINITY
      for (let i = 0; i < this.activeToasts.length; i += 1) {
        const entry = this.activeToasts[i]!
        if (!isTest && batchDispatchedUids.has(entry.uid)) continue
        const rank = alertPriorityRank(entry.alert)
        if (isTest || (rank <= incomingRank && rank < evictRank)) {
          evictRank = rank
          evictIndex = i
          if (isTest) break
        }
      }
      if (evictIndex < 0) return undefined
      const [evicted] = this.activeToasts.splice(evictIndex, 1)
      if (evicted?.timer !== undefined) clearTimeout(evicted.timer)
    }
    const uid = ++this.nextUid
    const item: InternalToast = {
      uid,
      alert: candidate,
      durationMs: PROACTIVE_TOAST_DURATION_MS,
      remainingMs: PROACTIVE_TOAST_DURATION_MS,
      startedAtMs: nowMs,
      paused: false,
      ...(isTest ? { isTest: true as const } : {}),
      ...(meta?.customCopy !== undefined ? { customCopy: meta.customCopy } : {}),
      timer: setTimeout(() => { this.dismissToast(uid) }, PROACTIVE_TOAST_DURATION_MS),
    }
    this.activeToasts.push(item)
    batchDispatchedUids.add(uid)
    this.publishToasts()
    return uid
  }

  private clearToastsWhere(predicate: (toast: InternalToast) => boolean): void {
    let removedAny = false
    for (let i = this.activeToasts.length - 1; i >= 0; i -= 1) {
      if (predicate(this.activeToasts[i]!)) {
        const [removed] = this.activeToasts.splice(i, 1)
        if (removed?.timer !== undefined) clearTimeout(removed.timer)
        removedAny = true
      }
    }
    if (removedAny) this.publishToasts()
  }

  private clearAllToasts(): void {
    if (this.activeToasts.length === 0) return
    while (this.activeToasts.length > 0) {
      const item = this.activeToasts.pop()
      if (item?.timer !== undefined) clearTimeout(item.timer)
    }
    this.publishToasts()
  }

  private publishToasts(): void {
    this.toastsSnapshot = this.activeToasts.map(item => ({
      uid: item.uid,
      alert: item.alert,
      durationMs: item.durationMs,
      paused: item.paused,
      ...(item.isTest === true ? { isTest: true as const } : {}),
      ...(item.customCopy !== undefined ? { customCopy: item.customCopy } : {}),
    }))
    for (const listener of [...this.toastListeners]) {
      try {
        listener()
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  private scheduleNextWake(): void {
    this.clearWakeTimer()
    if (this.disposed || !this.started) return
    const config = this.options.getConfig()
    if (!config.enabled || !config.peak.enabled || this.latestSchedules.length === 0) return

    const nowMs = this.now()
    const mutedToday = this.ledger.isMutedToday('peak', nowMs)
    const searchFromMs = mutedToday ? nextUtcOffsetMidnightMs(nowMs, SLOT_TZ_OFFSET_HOURS) : nowMs
    const deduped = this.ledger.dedupedKeySet(nowMs)
    const wakeAtMs = nextPeakAlertWakeMs(this.latestSchedules, searchFromMs, config, deduped)
    if (wakeAtMs === null) return

    const maxSliceMs = mutedToday ? MAX_MUTED_WAKE_SLICE_MS : MAX_WAKE_SLICE_MS
    const delayMs = Math.max(MIN_WAKE_DELAY_MS, Math.min(wakeAtMs - nowMs, maxSliceMs))
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = undefined
      if (this.disposed || !this.started) return
      this.evaluateNow()
      this.scheduleNextWake()
    }, delayMs)
  }

  private clearWakeTimer(): void {
    if (this.wakeTimer !== undefined) {
      clearTimeout(this.wakeTimer)
      this.wakeTimer = undefined
    }
  }

  private clearChurnTimer(): void {
    if (this.churnTimer !== undefined) {
      clearTimeout(this.churnTimer)
      this.churnTimer = undefined
    }
  }

  private abortInflight(): void {
    if (this.inflightAbort !== undefined) {
      this.inflightAbort.abort()
      this.inflightAbort = undefined
    }
  }
}
