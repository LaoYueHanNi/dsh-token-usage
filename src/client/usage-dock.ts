/**
 * Per-session docking controller and lifted view-control state for UsageView
 * (browser half): coordinates mutual exclusion between the main conversation
 * "Usage" tab (`inline`) and the right sidebar tab (`rail`), caches the host
 * `openView` callback per session, commits transitions directly so host layout
 * and right-sidebar slide transitions stay authoritative, and adapts between
 * `betterSidebar` and native `ui-sidebar-right` without introducing a runtime
 * dependency on `@deepseek-ai/dsh-client-ui-sidebar-right`.
 *
 * @module token-usage/client/usage-dock
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-client-connection/client'
import type { ConversationFocus } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ComponentType, ReactNode } from 'react'
import type { BucketKey, TrendChartMetric, TrendChartMode } from './TrendChart.tsx'

/** Stable id/kind shared across native rightbar and better-sidebar adapters. */
export const USAGE_RAIL_TAB_ID = 'dsh-token-usage:usage'
export const USAGE_RAIL_TAB_KIND = 'dsh-token-usage:usage'

/** The view's scope switch: the session alone, or its whole subagent subtree. */
export type UsageScope = 'session' | 'tree'

/** Per-session docking state: main tab (`inline`), right sidebar (`rail`), or neither (`closed`). */
export type DockState = 'inline' | 'rail' | 'closed'

/** Active right-sidebar host adapter kind. */
export type DockHostKind = 'none' | 'better-sidebar' | 'native'

/** Direction of a recent user-triggered dock transition (consumed once for lightweight entry motion). */
export type DockTransitionDirection = 'to-rail' | 'to-inline'

/** Lifted UsageView control state preserved across inline <-> rail transitions. */
export interface UsageViewControlState {
  readonly scope: UsageScope
  readonly chartMode: TrendChartMode
  readonly chartMetric: TrendChartMetric
  readonly chartAxis: 'time' | 'sequence'
  readonly includeAux: boolean
  readonly hiddenBuckets: ReadonlySet<BucketKey>
  readonly selectedModel: string | null
  readonly focusId: SessionId
}

/** Store seam consumed by UsageView to lift and restore control state per session. */
export interface UsageViewStateStore {
  getViewState(sessionId: SessionId): UsageViewControlState
  setViewState(
    sessionId: SessionId,
    updater: Partial<UsageViewControlState> | ((prev: UsageViewControlState) => UsageViewControlState),
  ): void
  subscribe(listener: () => void): () => void
  /** Consume a recent dock transition direction once for lightweight entry motion. */
  consumeDockTransition?(sessionId: SessionId, target: 'inline' | 'rail'): DockTransitionDirection | null
}

/** Observable boolean source used to expose live right-sidebar availability. */
export interface ObservableBooleanSource {
  getSnapshot(): boolean
  subscribe(listener: () => void): () => void
}

/** Fallback notice emitted when `expandToInline` cannot switch the main tab automatically. */
export interface DockFallbackNotice {
  readonly seq: number
  readonly sessionId: SessionId
  readonly message: string
}

/** Observable fallback-notice source consumed by the overlay toast and tests. */
export interface ObservableFallbackNoticeSource {
  getSnapshot(): DockFallbackNotice | null
  subscribe(listener: () => void): () => void
}

/** Minimal native `sidebar.right.pane.tab(.title)` `useTabInfo()` snapshot. */
export interface SidebarRightTabInfoLike {
  readonly sidebar?: {
    readonly expanded?: boolean
    readonly fullscreen?: boolean
  }
  readonly panel?: {
    readonly id?: string
    readonly isFloating?: boolean
  }
  readonly tab: {
    readonly id: string
    readonly kind?: string
    readonly title: string
    readonly visible?: boolean
    readonly actions?: {
      readonly close?: () => void
    }
  }
}

export type UseSidebarRightTabInfoLike = () => SidebarRightTabInfoLike

/** Minimal native `ctx.sidebarRightTabs` face (pure interface, zero runtime import). */
export interface SidebarRightTabsLike {
  register(definition: {
    readonly id: string
    readonly kind: string
    readonly title: (address: string) => string
    readonly keepMounted?: boolean
    readonly guide?: readonly {
      readonly id: string
      readonly order: number
      readonly title: () => string
      readonly description?: () => string
      readonly icon?: ComponentType<{ readonly size?: number }>
    }[]
  }): () => void
}

/** Minimal native open-tab entry published by `ctx.sidebarRight.openTabs`. */
export interface SidebarRightOpenTabLike {
  readonly sessionId: SessionId
  readonly tabId: string
  readonly kind: string
  readonly contentId?: string
}

/** Minimal native tab record delivered to `registerCloseHandler`. */
export interface SidebarRightTabRecordLike {
  readonly id: string
  readonly kind: string
  readonly contentId?: string
}

/** Minimal native `ctx.sidebarRight` face (pure interface, zero runtime import). */
export interface SidebarRightLike {
  openTab(kind: string, options?: Record<string, unknown>): void
  openTabIn?(sessionId: SessionId, kind: string, options?: Record<string, unknown>): void
  close(tabId: string): void
  closeIn?(sessionId: SessionId, tabId: string): void
  tabsIn?(sessionId: SessionId): readonly SidebarRightTabRecordLike[]
  readonly openTabs?: {
    getSnapshot(): readonly SidebarRightOpenTabLike[]
    subscribe(listener: () => void): () => void
  }
  readonly mounted?: {
    getSnapshot(): SessionId | undefined
  }
  registerCloseHandler?(
    kind: string,
    handler: (sessionId: SessionId, tab?: SidebarRightTabRecordLike) => void,
  ): () => void
}

/** Minimal `ctx.betterSidebar` face (third-party plugin, optional). */
export interface BetterSidebarTabSpecLike {
  readonly id: string
  readonly title: string | (() => string)
  readonly description?: string | (() => string)
  readonly icon?: ReactNode | ((size: number) => ReactNode)
  readonly single?: boolean
  readonly component: ComponentType<Record<string, unknown>>
  readonly dedupeKey?: (tab?: unknown) => string | undefined
  readonly onClose?: (tabOrSession?: unknown, scope?: { readonly sessionId?: SessionId }) => void
}

export interface BetterSidebarLike {
  registerTab(spec: BetterSidebarTabSpecLike): (() => void) | void
  openTab(
    seed: { readonly type: string; readonly sessionId?: SessionId },
    scope?: { readonly sessionId: SessionId },
  ): void
  closeTab(tabId: string, scope?: { readonly sessionId: SessionId }): void
}

/** Slot registration adapters provided by `src/client/index.ts`. */
export interface UsageDockHostAdapters {
  /** Register `sidebar.right.pane.tab` & `sidebar.right.pane.tab.title` and return a unified disposer. */
  registerNativeSlots(): () => void
  /** Component passed to `betterSidebar.registerTab`. */
  betterSidebarComponent: ComponentType<Record<string, unknown>>
}

export interface UsageDockControllerOptions {
  readonly getLayout?: () => { selectPanel?: (id: null) => void } | undefined
  readonly getTabTitle?: () => string
  readonly getTabDescription?: () => string
  readonly getTabIcon?: (size: number) => ReactNode
  readonly nativeGuideIcon?: ComponentType<{ readonly size?: number }>
  readonly getExpandFallbackMessage?: () => string
}

const DEFAULT_FALLBACK_MESSAGE = '未能自动切回主列「用量」页签，请点击对话顶部「用量」页签查看完整视图。'
/** Maximum age (ms) for a recorded dock transition to trigger one-shot entry motion. */
const DOCK_TRANSITION_TTL_MS = 450

function createDefaultViewState(sessionId: SessionId): UsageViewControlState {
  return {
    scope: 'session',
    chartMode: 'interval',
    chartMetric: 'tokens',
    chartAxis: 'sequence',
    includeAux: false,
    hiddenBuckets: new Set<BucketKey>(),
    selectedModel: null,
    focusId: sessionId,
  }
}

function sameViewControlState(left: UsageViewControlState, right: UsageViewControlState): boolean {
  if (
    left.scope !== right.scope
    || left.chartMode !== right.chartMode
    || left.chartMetric !== right.chartMetric
    || left.chartAxis !== right.chartAxis
    || left.includeAux !== right.includeAux
    || left.selectedModel !== right.selectedModel
    || left.focusId !== right.focusId
    || left.hiddenBuckets.size !== right.hiddenBuckets.size
  ) {
    return false
  }
  for (const bucket of left.hiddenBuckets) {
    if (!right.hiddenBuckets.has(bucket)) return false
  }
  return true
}

/** Type guard for `betterSidebar` service availability. */
export function isBetterSidebarLike(candidate: unknown): candidate is BetterSidebarLike {
  if (typeof candidate !== 'object' || candidate === null) return false
  const bs = candidate as Partial<BetterSidebarLike>
  return typeof bs.registerTab === 'function'
    && typeof bs.openTab === 'function'
    && typeof bs.closeTab === 'function'
}

/** Type guard for native `sidebarRightTabs` service availability. */
export function isSidebarRightTabsLike(candidate: unknown): candidate is SidebarRightTabsLike {
  if (typeof candidate !== 'object' || candidate === null) return false
  return typeof (candidate as Partial<SidebarRightTabsLike>).register === 'function'
}

/** Type guard for native `sidebarRight` service availability. */
export function isSidebarRightLike(candidate: unknown): candidate is SidebarRightLike {
  if (typeof candidate !== 'object' || candidate === null) return false
  const sr = candidate as Partial<SidebarRightLike>
  return typeof sr.openTab === 'function' && typeof sr.close === 'function'
}

/**
 * Commit a dock transition directly so the host's native right-sidebar slide
 * and grid-track transitions drive motion without competing View Transition
 * snapshots or `flushSync` main-thread stalls.
 */
export function runDockTransition(commit: () => void): void {
  commit()
}

const EMPTY_VIEW_STATE: UsageViewControlState = createDefaultViewState('' as SessionId)

function isValidSessionId(sessionId: unknown): sessionId is SessionId {
  return typeof sessionId === 'string' && sessionId.trim() !== ''
}

/**
 * Per-session docking controller managing state isolation (`inline` | `rail` | `closed`),
 * lifted view-control state, cached `openView` callbacks, and mutually exclusive
 * dual-host adapters (`betterSidebar` preferred over native `sidebarRight`).
 */
export class UsageDockController implements UsageViewStateStore {
  private readonly dockStates = new Map<SessionId, DockState>()
  private readonly viewStates = new Map<SessionId, UsageViewControlState>()
  private readonly openViewCallbacks = new Map<SessionId, (view: string, focus: ConversationFocus) => void>()
  private readonly nativeTabIds = new Map<SessionId, string>()
  private readonly betterSidebarTabIds = new Map<SessionId, string>()
  private readonly expandingSessions = new Set<SessionId>()
  private readonly recentTransitions = new Map<SessionId, { readonly direction: DockTransitionDirection; readonly at: number }>()
  private readonly listeners = new Set<() => void>()
  private readonly availableListeners = new Set<() => void>()
  private readonly fallbackListeners = new Set<() => void>()

  private activeHostKind: DockHostKind = 'none'
  private betterSidebar: BetterSidebarLike | undefined
  private betterSidebarDispose: (() => void) | undefined
  private lastBetterSidebarSessionId: SessionId | undefined
  private nativeTabs: SidebarRightTabsLike | undefined
  private nativeSidebar: SidebarRightLike | undefined
  private nativeDisposers: Array<() => void> = []
  private nativeOpenSessions = new Set<SessionId>()
  private adapters: UsageDockHostAdapters | undefined
  private connectDisposers: Array<() => void> = []
  private noticeSeq = 0
  private fallbackNotice: DockFallbackNotice | null = null
  private disposed = false

  readonly availableSource: ObservableBooleanSource = {
    getSnapshot: () => this.isDockAvailable(),
    subscribe: (listener) => {
      this.availableListeners.add(listener)
      return () => { this.availableListeners.delete(listener) }
    },
  }

  readonly fallbackNoticeSource: ObservableFallbackNoticeSource = {
    getSnapshot: () => this.fallbackNotice,
    subscribe: (listener) => {
      this.fallbackListeners.add(listener)
      return () => { this.fallbackListeners.delete(listener) }
    },
  }

  constructor(private readonly options: UsageDockControllerOptions = {}) {}

  /** Whether any right-sidebar host (`betterSidebar` or native `sidebarRight`) is currently active. */
  isDockAvailable(): boolean {
    return this.activeHostKind !== 'none'
  }

  /** Active right-sidebar host adapter kind. */
  getActiveHostKind(): DockHostKind {
    return this.activeHostKind
  }

  /** Current dock state for `sessionId` (defaults to `'inline'`). */
  getDockState(sessionId: SessionId): DockState {
    return this.dockStates.get(sessionId) ?? 'inline'
  }

  /** Lifted view-control state for `sessionId` (reference-stable across identical reads). */
  getViewState(sessionId: SessionId): UsageViewControlState {
    if (!isValidSessionId(sessionId)) return EMPTY_VIEW_STATE
    let state = this.viewStates.get(sessionId)
    if (state === undefined) {
      state = createDefaultViewState(sessionId)
      this.viewStates.set(sessionId, state)
    }
    return state
  }

  /** Update lifted view-control state for `sessionId` and notify subscribers on real changes. */
  setViewState(
    sessionId: SessionId,
    updater: Partial<UsageViewControlState> | ((prev: UsageViewControlState) => UsageViewControlState),
  ): void {
    if (!isValidSessionId(sessionId)) return
    const prev = this.getViewState(sessionId)
    const next = typeof updater === 'function' ? updater(prev) : { ...prev, ...updater }
    if (sameViewControlState(prev, next)) return
    this.viewStates.set(sessionId, next)
    this.notifyState()
  }

  /** Subscribe to dock-state and view-state updates. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Current fallback notice (or `null` when none is active). */
  getExpandFallbackNotice(): DockFallbackNotice | null {
    return this.fallbackNotice
  }

  /** Dismiss the active fallback notice (optionally scoped to one session). */
  dismissExpandFallbackNotice(sessionId?: SessionId): void {
    if (this.fallbackNotice === null) return
    if (sessionId !== undefined && this.fallbackNotice.sessionId !== sessionId) return
    this.fallbackNotice = null
    this.notifyFallback()
  }

  /** Last session id explicitly docked or opened via betterSidebar (fallback when props omit sessionId). */
  getLastDockedSessionId(): SessionId | undefined {
    return this.lastBetterSidebarSessionId
  }

  /**
   * Consume a recent user-triggered dock transition direction once when the target
   * surface (`inline` or `rail`) mounts, so entry motion only plays on explicit
   * dock <-> expand switches and never on routine tab/session switches.
   */
  consumeDockTransition(sessionId: SessionId, target: 'inline' | 'rail'): DockTransitionDirection | null {
    if (!isValidSessionId(sessionId)) return null
    const entry = this.recentTransitions.get(sessionId)
    if (entry === undefined) return null
    const expected: DockTransitionDirection = target === 'rail' ? 'to-rail' : 'to-inline'
    if (entry.direction !== expected) return null
    this.recentTransitions.delete(sessionId)
    if (Date.now() - entry.at > DOCK_TRANSITION_TTL_MS) return null
    return entry.direction
  }

  /**
   * Called when the right-sidebar `UsageRailView` mounts for `sessionId`
   * (including external opens from the right-sidebar "+" menu):
   * ensures state is `'rail'` and switches the main view back to `'chat'` so
   * inline and rail views never render simultaneously.
   */
  onRailMounted(sessionId: SessionId): void {
    if (this.disposed || !isValidSessionId(sessionId)) return
    if (this.expandingSessions.has(sessionId)) return
    if (this.activeHostKind === 'better-sidebar') {
      this.lastBetterSidebarSessionId = sessionId
    }
    if (this.getDockState(sessionId) !== 'rail') {
      this.setDockState(sessionId, 'rail')
    }
    const openView = this.openViewCallbacks.get(sessionId)
    if (openView !== undefined) {
      try {
        openView('chat', '' as never)
      } catch {
        // Ignore stale callback when session was recreated or detached.
      }
    }
    // DSH 0.3.0-rc.1+: `openView(view, focus)` silently no-ops when `view` does
    // not declare `accepts` for `focus.kind` (`chat` declares none). Fall back
    // to clicking the fixed Chat tab in `[data-conversation-tabs]` when still inactive.
    this.tryClickMainChatTab()
  }

  /** Cache the latest `tabId` observed inside a mounted native `UsageRailView`. */
  registerNativeTabId(sessionId: SessionId, tabId: string): void {
    if (tabId !== '') this.nativeTabIds.set(sessionId, tabId)
  }

  /** Cache the latest runtime `tab.id` observed inside a mounted `betterSidebar` tab. */
  registerBetterSidebarTabId(sessionId: SessionId, tabId: string): void {
    if (!isValidSessionId(sessionId) || tabId === '') return
    // A shared global rail tab reuses the same runtime tab.id across session switches;
    // keep the reverse lookup pointed at the session currently displayed in that tab.
    for (const [sid, existingTabId] of this.betterSidebarTabIds) {
      if (sid !== sessionId && existingTabId === tabId) {
        this.betterSidebarTabIds.delete(sid)
      }
    }
    this.betterSidebarTabIds.set(sessionId, tabId)
  }

  /**
   * Dock `sessionId`'s Usage view to the right sidebar:
   * - No-ops when no right-sidebar host is active;
   * - Marks state as `'rail'`;
   * - Switches main view back to `'chat'` via cached `openView` (error-guarded);
   * - Opens the right-sidebar tab via the active host adapter.
   */
  dockToRail(
    sessionId: SessionId,
    explicitOpenView?: ((view: string, focus: ConversationFocus) => void) | undefined,
  ): void {
    if (this.disposed || !this.isDockAvailable() || !isValidSessionId(sessionId)) return
    if (typeof explicitOpenView === 'function') {
      this.openViewCallbacks.set(sessionId, explicitOpenView)
    }
    this.dismissExpandFallbackNotice(sessionId)
    runDockTransition(() => {
      if (this.disposed || !this.isDockAvailable()) return
      this.recentTransitions.set(sessionId, { direction: 'to-rail', at: Date.now() })
      this.setDockState(sessionId, 'rail')
      const openView = explicitOpenView ?? this.openViewCallbacks.get(sessionId)
      if (openView !== undefined) {
        try {
          openView('chat', '' as never)
        } catch {
          // Session may have been recreated or detached; still proceed to open rail.
        }
      }
      // DSH 0.3.0-rc.1+: `openView('chat', '')` silently no-ops; ensure the host
      // switches back to Chat via the fixed first tab so inline & rail never coexist.
      this.tryClickMainChatTab()
      this.openHostRailTab(sessionId)
    })
  }

  /**
   * Expand `sessionId`'s Usage view back to the main `usage` tab:
   * - Dismisses any active global panel (`ctx.layout?.selectPanel?.(null)`);
   * - Closes the session's right-sidebar tab;
   * - Invokes cached `openView('usage', '')` inside `try/catch`;
   * - Falls back to `'closed'` + observable fallback notice when `openView` is absent or throws.
   */
  expandToInline(sessionId: SessionId): void {
    if (this.disposed || !isValidSessionId(sessionId)) return
    try {
      this.options.getLayout?.()?.selectPanel?.(null)
    } catch {
      // Best-effort panel dismissal.
    }
    this.dismissExpandFallbackNotice(sessionId)
    runDockTransition(() => {
      if (this.disposed) return
      // Guard `onRailClosed` callbacks fired synchronously by `closeHostRailTab`.
      this.expandingSessions.add(sessionId)
      try {
        this.recentTransitions.set(sessionId, { direction: 'to-inline', at: Date.now() })
        this.closeHostRailTab(sessionId)
        const openView = this.openViewCallbacks.get(sessionId)
        let openViewInvoked = false
        if (openView !== undefined) {
          try {
            openView('usage', '' as never)
            openViewInvoked = true
          } catch {
            // Fall through to DOM tab click fallback before showing notice.
          }
        }
        // DSH 0.3.0-rc.1+: `openView('usage', '')` silently no-ops without throwing
        // because `usage` declares no `accepts` focus kinds. Click the main Usage tab
        // whenever it is present and not yet selected.
        const clickedUsageTab = this.tryClickMainUsageTab()
        if (openViewInvoked || clickedUsageTab) {
          this.setDockState(sessionId, 'inline')
          return
        }
        this.recentTransitions.delete(sessionId)
        this.handleExpandFallback(sessionId)
      } finally {
        this.expandingSessions.delete(sessionId)
      }
    })
  }

  /**
   * Called when the inline `UsageView` mounts or receives an updated `openView` callback:
   * - Caches `openView` for `sessionId`;
   * - If `sessionId` was in `'rail'` (user clicked the main "Usage" tab directly),
   *   switches back to `'inline'` and closes the right-sidebar tab to prevent duplicates;
   * - If `sessionId` was in `'closed'`, transitions to `'inline'`.
   */
  onInlineMounted(
    sessionId: SessionId,
    openView?: ((view: string, focus: ConversationFocus) => void) | undefined,
  ): void {
    if (this.disposed || !isValidSessionId(sessionId)) return
    if (typeof openView === 'function') {
      this.openViewCallbacks.set(sessionId, openView)
    }
    this.dismissExpandFallbackNotice(sessionId)
    const current = this.getDockState(sessionId)
    if (current === 'rail') {
      this.expandingSessions.add(sessionId)
      try {
        this.setDockState(sessionId, 'inline')
        this.closeHostRailTab(sessionId)
      } finally {
        this.expandingSessions.delete(sessionId)
      }
      return
    }
    if (current === 'closed') {
      this.setDockState(sessionId, 'inline')
    }
  }

  /**
   * Called when a passive shared right-sidebar rail stops displaying `sessionId`
   * (on session switch or unmount): returns `'rail'` sessions to `'inline'`
   * while preserving explicit `'closed'` states set by close handlers or fallbacks.
   */
  onRailReleased(sessionId: SessionId): void {
    if (this.disposed || !isValidSessionId(sessionId) || this.expandingSessions.has(sessionId)) return
    if (this.getDockState(sessionId) === 'rail') {
      this.setDockState(sessionId, 'inline')
    }
  }

  /**
   * Called when the right-sidebar tab is closed externally (tab close button / context menu):
   * ignores closes initiated by `expandToInline` or `onInlineMounted`; otherwise sets `'closed'`.
   */
  onRailClosed(sessionId: SessionId): void {
    if (this.disposed || !isValidSessionId(sessionId) || this.expandingSessions.has(sessionId)) return
    this.nativeTabIds.delete(sessionId)
    this.betterSidebarTabIds.delete(sessionId)
    if (this.getDockState(sessionId) !== 'closed') {
      this.setDockState(sessionId, 'closed')
    }
  }

  /**
   * Connect to host right-sidebar services (`betterSidebar` preferred over native
   * `sidebarRightTabs` + `sidebarRight`), ensuring only one host adapter is active at any time.
   */
  connect(ctx: ClientContext, adapters: UsageDockHostAdapters): () => void {
    this.adapters = adapters
    const betterFork = ctx.inject(['betterSidebar' as never], (bsCtx) => {
      let active = true
      const tryBind = (): void => {
        if (this.disposed || !active) return
        const candidate = bsCtx.get('betterSidebar' as never)
        if (!isBetterSidebarLike(candidate)) return
        this.activateBetterSidebar(candidate)
      }
      if (isBetterSidebarLike(bsCtx.get('betterSidebar' as never))) {
        tryBind()
      } else {
        // Class fields on Service subclasses finish initializing right after super().
        queueMicrotask(tryBind)
      }
      bsCtx.effect(() => () => {
        active = false
        if (this.betterSidebar !== undefined) {
          this.deactivateBetterSidebar()
          this.tryActivateNativeHost()
        }
      }, 'token-usage: betterSidebar dock host')
    }) as { dispose?: () => void } | undefined

    const nativeFork = ctx.inject(['sidebarRightTabs' as never, 'sidebarRight' as never], (srCtx) => {
      const tabs = srCtx.get('sidebarRightTabs' as never)
      const sidebar = srCtx.get('sidebarRight' as never)
      if (!isSidebarRightTabsLike(tabs) || !isSidebarRightLike(sidebar)) return
      this.nativeTabs = tabs
      this.nativeSidebar = sidebar
      this.tryActivateNativeHost()
      srCtx.effect(() => () => {
        if (this.nativeTabs === tabs || this.nativeSidebar === sidebar) {
          this.teardownNativeHost()
          this.nativeTabs = undefined
          this.nativeSidebar = undefined
        }
      }, 'token-usage: native sidebarRight dock host')
    }) as { dispose?: () => void } | undefined

    // Fallback synchronous probe for test/minimal contexts whose `inject` is a passive stub.
    if (this.activeHostKind === 'none') {
      const bs = ctx.get('betterSidebar' as never)
      if (isBetterSidebarLike(bs)) {
        this.activateBetterSidebar(bs)
      } else {
        const tabs = ctx.get('sidebarRightTabs' as never)
        const sidebar = ctx.get('sidebarRight' as never)
        if (isSidebarRightTabsLike(tabs) && isSidebarRightLike(sidebar)) {
          this.nativeTabs = tabs
          this.nativeSidebar = sidebar
          this.tryActivateNativeHost()
        }
      }
    }

    this.connectDisposers.push(
      () => { void betterFork?.dispose?.() },
      () => { void nativeFork?.dispose?.() },
    )
    return () => { this.dispose() }
  }

  /** Dispose all host registrations, subscriptions, and cached callbacks. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    while (this.connectDisposers.length > 0) {
      try {
        this.connectDisposers.pop()?.()
      } catch {
        // Ignore teardown errors from partially torn-down host services.
      }
    }
    this.deactivateBetterSidebar()
    this.teardownNativeHost()
    this.nativeTabs = undefined
    this.nativeSidebar = undefined
    this.adapters = undefined
    this.openViewCallbacks.clear()
    this.nativeTabIds.clear()
    this.betterSidebarTabIds.clear()
    this.dockStates.clear()
    this.viewStates.clear()
    this.expandingSessions.clear()
    this.recentTransitions.clear()
    this.fallbackNotice = null
    this.listeners.clear()
    this.availableListeners.clear()
    this.fallbackListeners.clear()
  }

  private setDockState(sessionId: SessionId, next: DockState): void {
    const prev = this.getDockState(sessionId)
    if (prev === next) return
    this.dockStates.set(sessionId, next)
    this.notifyState()
  }

  private handleExpandFallback(sessionId: SessionId): void {
    this.setDockState(sessionId, 'closed')
    this.fallbackNotice = {
      seq: ++this.noticeSeq,
      sessionId,
      message: this.options.getExpandFallbackMessage?.() ?? DEFAULT_FALLBACK_MESSAGE,
    }
    this.notifyFallback()
  }

  private tryClickMainChatTab(): boolean {
    if (typeof document === 'undefined') return false
    const conversationContainer = document.querySelector('[data-conversation-tabs]')
    if (conversationContainer === null) return false
    // DSH ConversationSessionHeader always pins `FIXED_VIEW_ID` ("chat") as the
    // first tab inside `[data-conversation-tabs]` and never allows unpinning it.
    const firstTab = conversationContainer.querySelector<HTMLElement>('[role="tab"]')
    if (firstTab === null) return false
    if (firstTab.getAttribute('aria-selected') === 'true') return true
    firstTab.click()
    return true
  }

  private tryClickMainUsageTab(): boolean {
    if (typeof document === 'undefined') return false
    const expectedLabel = (this.options.getTabTitle?.() ?? '用量').trim()
    if (expectedLabel === '') return false
    // Prefer the host conversation header's dedicated tab container to avoid matching
    // identically labeled tabs in settings modals or unrelated panels.
    const conversationContainer = document.querySelector('[data-conversation-tabs]')
    const candidates = conversationContainer !== null
      ? conversationContainer.querySelectorAll<HTMLElement>('[role="tab"]')
      : document.querySelectorAll<HTMLElement>('[role="tablist"] [role="tab"]')
    for (const tab of candidates) {
      const label = (tab.getAttribute('aria-label') ?? tab.textContent ?? '').trim()
      if (label === expectedLabel) {
        if (tab.getAttribute('aria-selected') !== 'true') {
          tab.click()
        }
        return true
      }
    }
    return false
  }

  private openHostRailTab(sessionId: SessionId): void {
    if (this.activeHostKind === 'better-sidebar' && this.betterSidebar !== undefined) {
      this.lastBetterSidebarSessionId = sessionId
      try {
        this.betterSidebar.openTab({ type: USAGE_RAIL_TAB_ID }, { sessionId })
      } catch {
        // Guard host errors.
      }
      return
    }
    if (this.activeHostKind === 'native' && this.nativeSidebar !== undefined) {
      const sr = this.nativeSidebar
      try {
        const mounted = sr.mounted?.getSnapshot()
        // `sr.openTab()` throws when `mounted === undefined` (e.g. a global panel is active);
        // prefer `openTabIn(sessionId, ...)` whenever the target session is not currently mounted.
        if (mounted === sessionId || typeof sr.openTabIn !== 'function') {
          sr.openTab(USAGE_RAIL_TAB_KIND)
        } else {
          sr.openTabIn(sessionId, USAGE_RAIL_TAB_KIND)
        }
      } catch {
        // Guard host errors.
      }
    }
  }

  private closeHostRailTab(sessionId: SessionId): void {
    if (this.activeHostKind === 'better-sidebar' && this.betterSidebar !== undefined) {
      const tabId = this.betterSidebarTabIds.get(sessionId) ?? USAGE_RAIL_TAB_ID
      try {
        this.betterSidebar.closeTab(tabId, { sessionId })
      } catch {
        // Guard host errors.
      }
      this.betterSidebarTabIds.delete(sessionId)
      return
    }
    if (this.activeHostKind === 'native' && this.nativeSidebar !== undefined) {
      const sr = this.nativeSidebar
      const tabId = this.findNativeTabId(sr, sessionId)
      if (tabId === undefined) return
      try {
        const mounted = sr.mounted?.getSnapshot()
        // `sr.close()` throws when `mounted === undefined`; prefer `closeIn` whenever unmounted/other.
        if (mounted === sessionId || typeof sr.closeIn !== 'function') {
          sr.close(tabId)
        } else {
          sr.closeIn(sessionId, tabId)
        }
      } catch {
        // Guard host errors.
      }
      this.nativeTabIds.delete(sessionId)
    }
  }

  private findSessionIdByBetterSidebarTabId(tabId: string): SessionId | undefined {
    for (const [sid, registeredTabId] of this.betterSidebarTabIds) {
      if (registeredTabId === tabId) return sid
    }
    return undefined
  }

  private resolveBetterSidebarClosedSession(
    tabOrSession: unknown,
    scope: { readonly sessionId?: SessionId | undefined } | undefined,
  ): SessionId | undefined {
    if (isValidSessionId(scope?.sessionId)) return scope.sessionId
    if (typeof tabOrSession === 'object' && tabOrSession !== null) {
      const candidate = tabOrSession as {
        readonly sessionId?: unknown
        readonly id?: unknown
        readonly params?: { readonly sessionId?: unknown } | undefined
      }
      if (isValidSessionId(candidate.sessionId)) return candidate.sessionId
      if (isValidSessionId(candidate.params?.sessionId)) return candidate.params.sessionId
      if (typeof candidate.id === 'string' && candidate.id !== '') {
        const mapped = this.findSessionIdByBetterSidebarTabId(candidate.id)
        if (mapped !== undefined) return mapped
      }
    } else if (typeof tabOrSession === 'string' && tabOrSession !== '') {
      const mapped = this.findSessionIdByBetterSidebarTabId(tabOrSession)
      if (mapped !== undefined) return mapped
      if (this.dockStates.has(tabOrSession as SessionId)) return tabOrSession as SessionId
    }
    return this.lastBetterSidebarSessionId
  }

  private findNativeTabId(sr: SidebarRightLike, sessionId: SessionId): string | undefined {
    if (typeof sr.tabsIn === 'function') {
      const match = sr.tabsIn(sessionId).find(tab => tab.kind === USAGE_RAIL_TAB_KIND)
      if (match !== undefined) return match.id
    }
    if (sr.openTabs !== undefined) {
      const match = sr.openTabs.getSnapshot().find(
        tab => tab.sessionId === sessionId && tab.kind === USAGE_RAIL_TAB_KIND,
      )
      if (match !== undefined) return match.tabId
    }
    return this.nativeTabIds.get(sessionId)
  }

  private activateBetterSidebar(bs: BetterSidebarLike): void {
    if (this.disposed || this.adapters === undefined) return
    if (this.activeHostKind === 'better-sidebar' && this.betterSidebar === bs) return
    // Close any live native rail tabs before tearing down native slots so no orphan dead tabs remain.
    if (this.activeHostKind === 'native') {
      const dockedSessions = [...this.dockStates.entries()]
        .filter(([, state]) => state === 'rail')
        .map(([sid]) => sid)
      for (const sid of dockedSessions) {
        this.expandingSessions.add(sid)
        try {
          this.closeHostRailTab(sid)
          this.setDockState(sid, 'inline')
        } finally {
          this.expandingSessions.delete(sid)
        }
      }
    }
    // Immediately tear down any existing native registration so two hosts never coexist.
    this.teardownNativeHost()
    this.deactivateBetterSidebar()
    this.betterSidebar = bs
    const title = (): string => this.options.getTabTitle?.() ?? '用量'
    const description = this.options.getTabDescription !== undefined
      ? (): string => this.options.getTabDescription!()
      : undefined
    const icon = this.options.getTabIcon
    try {
      const maybeDispose = bs.registerTab({
        id: USAGE_RAIL_TAB_ID,
        title,
        ...(description !== undefined ? { description } : {}),
        ...(icon !== undefined ? { icon } : {}),
        single: true,
        component: this.adapters.betterSidebarComponent,
        dedupeKey: () => 'usage',
        onClose: (tabOrSession, scope) => {
          const closedSessionId = this.resolveBetterSidebarClosedSession(tabOrSession, scope)
          if (closedSessionId !== undefined) {
            this.betterSidebarTabIds.delete(closedSessionId)
            this.onRailClosed(closedSessionId)
          }
        },
      })
      if (typeof maybeDispose === 'function') {
        this.betterSidebarDispose = maybeDispose
      }
    } catch {
      this.betterSidebar = undefined
      return
    }
    this.setActiveHostKind('better-sidebar')
  }

  private deactivateBetterSidebar(): void {
    const dispose = this.betterSidebarDispose
    this.betterSidebarDispose = undefined
    this.betterSidebar = undefined
    if (dispose !== undefined) {
      try {
        dispose()
      } catch {
        // Ignore host dispose failure.
      }
    }
    if (this.activeHostKind === 'better-sidebar') {
      this.setActiveHostKind('none')
    }
  }

  private tryActivateNativeHost(): void {
    if (this.disposed || this.adapters === undefined) return
    // Better-sidebar always wins when present.
    if (this.betterSidebar !== undefined || this.activeHostKind === 'better-sidebar') return
    if (this.nativeTabs === undefined || this.nativeSidebar === undefined) return
    if (this.activeHostKind === 'native') return

    const tabs = this.nativeTabs
    const sr = this.nativeSidebar
    const disposers: Array<() => void> = []

    try {
      const disposeType = tabs.register({
        id: USAGE_RAIL_TAB_ID,
        kind: USAGE_RAIL_TAB_KIND,
        title: () => this.options.getTabTitle?.() ?? '用量',
        guide: [{
          id: USAGE_RAIL_TAB_ID,
          order: 60,
          title: () => this.options.getTabTitle?.() ?? '用量',
          ...(this.options.getTabDescription !== undefined ? { description: () => this.options.getTabDescription!() } : {}),
          ...(this.options.nativeGuideIcon !== undefined ? { icon: this.options.nativeGuideIcon } : {}),
        }],
      })
      if (typeof disposeType === 'function') disposers.push(disposeType)

      disposers.push(this.adapters.registerNativeSlots())

      if (typeof sr.registerCloseHandler === 'function') {
        const disposeClose = sr.registerCloseHandler(USAGE_RAIL_TAB_KIND, (sessionId) => {
          this.onRailClosed(sessionId)
        })
        if (typeof disposeClose === 'function') disposers.push(disposeClose)
      }

      if (sr.openTabs !== undefined) {
        const syncOpenTabs = (): void => {
          if (this.disposed || this.activeHostKind !== 'native') return
          const openEntries = sr.openTabs!.getSnapshot().filter(
            entry => entry.kind === USAGE_RAIL_TAB_KIND,
          )
          const nextSessions = new Set<SessionId>()
          for (const entry of openEntries) {
            nextSessions.add(entry.sessionId)
            this.nativeTabIds.set(entry.sessionId, entry.tabId)
            if (this.expandingSessions.has(entry.sessionId)) continue
            if (this.getDockState(entry.sessionId) !== 'rail') {
              this.setDockState(entry.sessionId, 'rail')
              const openView = this.openViewCallbacks.get(entry.sessionId)
              if (openView !== undefined) {
                try {
                  openView('chat', '' as never)
                } catch {
                  // Ignore stale cached callback when externally opened.
                }
              }
              // DSH 0.3.0-rc.1+: `openView('chat', '')` silently no-ops; ensure
              // the host switches back to Chat even if the rail view is not remounted.
              this.tryClickMainChatTab()
            }
          }
          for (const prevSid of this.nativeOpenSessions) {
            if (!nextSessions.has(prevSid) && !this.expandingSessions.has(prevSid)) {
              if (this.getDockState(prevSid) === 'rail') {
                this.onRailClosed(prevSid)
              }
            }
          }
          this.nativeOpenSessions = nextSessions
        }
        const unsubOpenTabs = sr.openTabs.subscribe(syncOpenTabs)
        disposers.push(unsubOpenTabs)
        this.nativeDisposers = disposers
        this.setActiveHostKind('native')
        syncOpenTabs()
        return
      }

      this.nativeDisposers = disposers
      this.setActiveHostKind('native')
    } catch {
      while (disposers.length > 0) {
        try {
          disposers.pop()?.()
        } catch {
          // Ignore rollback failure.
        }
      }
      this.nativeDisposers = []
    }
  }

  private teardownNativeHost(): void {
    const disposers = this.nativeDisposers
    this.nativeDisposers = []
    this.nativeOpenSessions.clear()
    while (disposers.length > 0) {
      try {
        disposers.pop()?.()
      } catch {
        // Ignore teardown error.
      }
    }
    if (this.activeHostKind === 'native') {
      this.setActiveHostKind('none')
    }
  }

  private setActiveHostKind(next: DockHostKind): void {
    if (this.activeHostKind === next) return
    const wasAvailable = this.activeHostKind !== 'none'
    this.activeHostKind = next
    const isAvailable = next !== 'none'
    if (wasAvailable !== isAvailable) {
      for (const listener of [...this.availableListeners]) listener()
    }
  }

  private notifyState(): void {
    for (const listener of [...this.listeners]) listener()
  }

  private notifyFallback(): void {
    for (const listener of [...this.fallbackListeners]) listener()
  }
}
