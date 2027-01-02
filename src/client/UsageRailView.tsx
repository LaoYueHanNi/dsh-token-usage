/**
 * Right-sidebar adapter for UsageView (browser half): shared by both the native
 * `sidebar.right.pane.tab(.title)` slots and `betterSidebar.registerTab`.
 * Deliberately omits `contextHealthFeature` / `contextHealthEnabled` so the
 * narrow rail stays focused on live token, cost, trend, and request metrics,
 * while preserving per-session control state across inline <-> rail transitions.
 *
 * @module token-usage/client/UsageRailView
 */

import { useCallback, useEffect, useId, useMemo, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import type { ISessions, SessionListState, SessionSnapshot, UseProjection } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-client-connection/client'
import { Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SnapshotSelectorHook, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { UsageView } from './UsageView.tsx'
import type {
  SidebarRightTabInfoLike,
  UsageDockController,
  UseSidebarRightTabInfoLike,
} from './usage-dock.ts'

const TAB_INFO_FALLBACK: SidebarRightTabInfoLike = {
  tab: { id: '', title: '' },
}

const USE_TAB_INFO_FALLBACK: UseSidebarRightTabInfoLike = () => TAB_INFO_FALLBACK

const EMPTY_SESSIONS_STATE: SessionListState = {
  ids: [],
  byId: {},
  phase: 'ready',
  projectionsBySession: {},
}

export interface UsageRailViewProps {
  readonly sessionId: SessionId
  readonly useSession?: SnapshotSelectorHook<SessionSnapshot> | undefined
  readonly useSessions: SnapshotSelectorHook<SessionListState>
  readonly useProjection: UseProjection
  readonly useTabInfo?: UseSidebarRightTabInfoLike | undefined
  readonly inspectCall?: ((callId: string) => void) | undefined
  readonly inspectRequest?: ((turn: number, step: number) => void) | undefined
  readonly ensureHistoryThrough?: ((seq: number) => Promise<void> | void) | undefined
  readonly canOpenSubagent?: ((id: string) => boolean) | undefined
  readonly onOpenSubagent?: ((id: string) => void) | undefined
  readonly dockController: UsageDockController
  /**
   * When true, `sessionId` is derived passively from the active conversation in a shared
   * global rail (no explicit per-session prop from host): claims `'rail'` for the active
   * session and releases the previous session back to `'inline'` on session switch or unmount,
   * keeping main and rail mutually exclusive while never affecting sessions when the rail is closed.
   */
  readonly passiveSessionFollow?: boolean | undefined
  readonly t: TranslateNS<'token-usage'>
}

/**
 * Render the focused Usage dashboard inside the right sidebar rail (`dockMode="rail"`).
 * Context Checkup is intentionally omitted by not passing `contextHealthFeature`.
 */
export function UsageRailView({
  sessionId,
  useSession,
  useSessions,
  useProjection,
  useTabInfo,
  inspectCall,
  inspectRequest,
  ensureHistoryThrough,
  canOpenSubagent,
  onOpenSubagent,
  dockController,
  passiveSessionFollow,
  t,
}: UsageRailViewProps): ReactNode {
  const validSessionId = typeof sessionId === 'string' && sessionId.trim() !== ''
  const tabInfo = (useTabInfo ?? USE_TAB_INFO_FALLBACK)()
  const tabId = tabInfo.tab.id
  // DSH 0.4.0+ `ui-sidebar-right` supports `openMode: 'background-eager'`, which
  // mounts a tab body while `tab.visible === false` (or while the sidebar is
  // collapsed). Defer `onRailMounted` until the tab is actually visible so a
  // background pre-mount never steals focus away from the main Usage view.
  const tabVisible = tabInfo.tab.visible !== false && tabInfo.sidebar?.expanded !== false
  useEffect(() => {
    if (validSessionId && tabId !== '') {
      dockController.registerNativeTabId(sessionId, tabId)
    }
  }, [dockController, sessionId, tabId, validSessionId])

  useEffect(() => {
    if (!validSessionId || !tabVisible) return
    dockController.onRailMounted(sessionId)
    if (passiveSessionFollow !== true) return
    return () => {
      dockController.onRailReleased(sessionId)
    }
  }, [dockController, sessionId, validSessionId, tabVisible, passiveSessionFollow])

  const handleExpand = useCallback((): void => {
    if (!validSessionId) return
    dockController.expandToInline(sessionId)
  }, [dockController, sessionId, validSessionId])

  if (!validSessionId) return null

  return (
    <UsageView
      useSession={useSession}
      useSessions={useSessions}
      useProjection={useProjection}
      sessionId={sessionId}
      inspectCall={inspectCall}
      inspectRequest={inspectRequest}
      ensureHistoryThrough={ensureHistoryThrough}
      canOpenSubagent={canOpenSubagent}
      onOpenSubagent={onOpenSubagent}
      dockMode="rail"
      onExpandToInline={handleExpand}
      viewStateStore={dockController}
      t={t}
    />
  )
}

export interface UsagePluginIconProps {
  readonly size?: number
  readonly className?: string
  readonly 'aria-hidden'?: boolean | 'true' | 'false'
}

/**
 * Colored plugin badge mirroring `icon.svg`, tightly cropped to the dial
 * (`24×24` around the `r=11` circle at `(18, 18)`) so it matches neighboring
 * sidebar icons at 14–18px. Unique gradient IDs prevent collisions when
 * multiple instances render on the same page.
 */
export function UsagePluginIcon({
  size = 16,
  className,
  'aria-hidden': ariaHidden = true,
}: UsagePluginIconProps): ReactNode {
  const rawId = useId()
  const safeId = rawId.replace(/[^a-zA-Z0-9_-]/g, '')
  const bgId = `dsh-token-usage-bg-${safeId}`
  const arcId = `dsh-token-usage-arc-${safeId}`
  return (
    <svg
      width={size}
      height={size}
      viewBox="6 6 24 24"
      fill="none"
      className={className}
      style={{ display: 'block', flexShrink: 0 }}
      aria-hidden={ariaHidden}
    >
      <circle cx="18" cy="18" r="11" fill={`url(#${bgId})`} fillOpacity="0.92" />
      <path d="M11.85 22.15A7.1 7.1 0 1 1 24.15 22.15" stroke="#FFFFFF" strokeOpacity="0.34" strokeWidth="2.1" strokeLinecap="round" />
      <path d="M11.85 22.15A7.1 7.1 0 0 1 23.38 13.94" stroke={`url(#${arcId})`} strokeWidth="2.1" strokeLinecap="round" />
      <path d="M18 19.1L21.55 15.55" stroke="#FFFFFF" strokeWidth="2.1" strokeLinecap="round" />
      <circle cx="18" cy="19.1" r="1.65" fill="#FFFFFF" />
      <defs>
        <linearGradient id={bgId} x1="18" y1="7" x2="18" y2="29" gradientUnits="userSpaceOnUse">
          <stop stopColor="#7AC2FF" />
          <stop offset="1" stopColor="#4A65E8" />
        </linearGradient>
        <linearGradient id={arcId} x1="11.85" y1="22.15" x2="23.38" y2="13.94" gradientUnits="userSpaceOnUse">
          <stop stopColor="#62F2B6" />
          <stop offset="1" stopColor="#FFFFFF" />
        </linearGradient>
      </defs>
    </svg>
  )
}

export interface UsageRailTitleProps {
  readonly useTabInfo?: UseSidebarRightTabInfoLike | undefined
  readonly t: TranslateNS<'token-usage'>
}

/** Right-sidebar tab chip title for Usage (reacts immediately to locale changes). */
export function UsageRailTitle({ useTabInfo, t }: UsageRailTitleProps): ReactNode {
  // Keep calling `useTabInfo` when supplied so hook order and host subscriptions stay consistent.
  ;(useTabInfo ?? USE_TAB_INFO_FALLBACK)()
  return (
    <>
      <UsagePluginIcon size={14} aria-hidden="true" />
      {t('view.usage')}
    </>
  )
}

export interface BetterSidebarRailProps {
  readonly sessionId?: SessionId | undefined
  readonly scope?: { readonly sessionId?: SessionId | undefined } | undefined
  readonly params?: { readonly sessionId?: SessionId | undefined } | undefined
  readonly tab?: {
    readonly id?: string | undefined
    readonly params?: { readonly sessionId?: SessionId | undefined } | undefined
  } | undefined
  readonly useSession?: SnapshotSelectorHook<SessionSnapshot> | undefined
  readonly useSessions?: SnapshotSelectorHook<SessionListState> | undefined
  readonly useProjection?: UseProjection | undefined
  readonly t?: TranslateNS<'token-usage'> | undefined
}

function normalizeSessionId(candidate: unknown): SessionId | undefined {
  return typeof candidate === 'string' && candidate.trim() !== ''
    ? (candidate as SessionId)
    : undefined
}

export interface CurrentSessionKeySource {
  getSnapshot(): { readonly key?: string | undefined } | undefined
  subscribe(listener: () => void): () => void
}

function readSessionFromListState(state: SessionListState): SessionId | undefined {
  for (const item of Object.values(state.byId)) {
    const retainedBy = (item as { readonly retainedBy?: { readonly mainView?: number } }).retainedBy
    if ((retainedBy?.mainView ?? 0) > 0) {
      return normalizeSessionId(item.id)
    }
  }
  return undefined
}

/**
 * Create a self-contained component for `betterSidebar.registerTab`: uses host-supplied
 * standard hooks when present, derives equivalent selector hooks from `getSessions()`
 * when `betterSidebar` omits them, and resolves the active `sessionId` from props,
 * tab params, `uiSession.adapter.current`, or `sessions.list` so the rail never falls
 * back to an unscoped global stats query.
 */
export function createBetterSidebarUsageRailComponent(deps: {
  readonly dockController: UsageDockController
  readonly getSessions: () => ISessions | undefined
  readonly getCurrentSessionSource?: () => CurrentSessionKeySource | undefined
  readonly canOpenSubagent?: ((id: string) => boolean) | undefined
  readonly onOpenSubagent?: ((id: string) => void) | undefined
  readonly t: TranslateNS<'token-usage'>
}): (props: BetterSidebarRailProps) => ReactNode {
  const { dockController, getSessions, getCurrentSessionSource, canOpenSubagent, onOpenSubagent, t: boundT } = deps
  return function BetterSidebarUsageRailView(props: BetterSidebarRailProps): ReactNode {
    const fallbackUseSessions = useMemo<SnapshotSelectorHook<SessionListState>>(
      () => (selector) => {
        const listSource = getSessions()?.list
        const subscribe = useCallback(
          (listener: () => void) => (listSource !== undefined ? listSource.subscribe(listener) : () => {}),
          [listSource],
        )
        const getSnapshot = useCallback(
          () => (listSource !== undefined ? listSource.getSnapshot() : EMPTY_SESSIONS_STATE),
          [listSource],
        )
        const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
        return selector(snapshot)
      },
      [getSessions],
    )
    const effectiveUseSessions = props.useSessions ?? fallbackUseSessions
    const currentSessionSource = getCurrentSessionSource?.()
    const subscribeCurrentSession = useCallback(
      (listener: () => void) => (currentSessionSource !== undefined ? currentSessionSource.subscribe(listener) : () => {}),
      [currentSessionSource],
    )
    const getCurrentSessionKey = useCallback(
      () => currentSessionSource?.getSnapshot()?.key,
      [currentSessionSource],
    )
    const uiSessionKey = useSyncExternalStore(
      subscribeCurrentSession,
      getCurrentSessionKey,
      getCurrentSessionKey,
    )
    const listSessionId = effectiveUseSessions(readSessionFromListState)
    const explicitSessionId = normalizeSessionId(props.scope?.sessionId)
      ?? normalizeSessionId(props.sessionId)
      ?? normalizeSessionId(props.params?.sessionId)
      ?? normalizeSessionId(props.tab?.params?.sessionId)
    const sessionId = explicitSessionId
      ?? normalizeSessionId(uiSessionKey)
      ?? listSessionId
      ?? normalizeSessionId(dockController.getLastDockedSessionId())

    const runtimeTabId = typeof props.tab?.id === 'string' ? props.tab.id : ''
    useEffect(() => {
      if (sessionId !== undefined && runtimeTabId !== '') {
        dockController.registerBetterSidebarTabId(sessionId, runtimeTabId)
      }
    }, [dockController, sessionId, runtimeTabId])

    const fallbackUseSession = useMemo<SnapshotSelectorHook<SessionSnapshot>>(
      () => (selector) => {
        const sessionFace = sessionId !== undefined ? getSessions()?.binding(sessionId)?.session : undefined
        const subscribe = useCallback(
          (listener: () => void) => (sessionFace !== undefined ? sessionFace.subscribe(listener) : () => {}),
          [sessionFace],
        )
        const getSnapshot = useCallback(
          () => (sessionFace !== undefined ? sessionFace.getSnapshot() : undefined),
          [sessionFace],
        )
        const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
        return selector(snapshot as SessionSnapshot)
      },
      [getSessions, sessionId],
    )
    const fallbackUseProjection = useMemo<UseProjection>(
      () => ((key: string, selector?: (value: unknown) => unknown) => {
        const face = sessionId !== undefined ? getSessions()?.binding(sessionId)?.session.projections.faceOf(key) : undefined
        const subscribe = useCallback(
          (listener: () => void) => (face !== undefined ? face.subscribe(listener) : () => {}),
          [face],
        )
        const getSnapshot = useCallback(
          () => (face !== undefined ? face.getSnapshot() : undefined),
          [face],
        )
        const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
        return typeof selector === 'function' ? selector(snapshot) : snapshot
      }) as UseProjection,
      [getSessions, sessionId],
    )

    if (sessionId === undefined) return null

    return (
      <UsageRailView
        sessionId={sessionId}
        useSession={props.useSession ?? fallbackUseSession}
        useSessions={effectiveUseSessions}
        useProjection={props.useProjection ?? fallbackUseProjection}
        dockController={dockController}
        canOpenSubagent={canOpenSubagent}
        onOpenSubagent={onOpenSubagent}
        passiveSessionFollow={explicitSessionId === undefined}
        t={props.t ?? boundT}
      />
    )
  }
}

/** Shell overlay toast displaying the fallback guidance when `expandToInline` cannot switch tabs automatically. */
export function DockFallbackNoticeToast({
  dockController,
}: {
  readonly dockController: UsageDockController
}): ReactNode {
  const source = dockController.fallbackNoticeSource
  const subscribe = useCallback((listener: () => void) => source.subscribe(listener), [source])
  const getSnapshot = useCallback(() => source.getSnapshot(), [source])
  const notice = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  if (notice === null) return null
  return (
    <Toast
      key={notice.seq}
      text={notice.message}
      holdMs={5000}
      onDone={() => dockController.dismissExpandFallbackNotice(notice.sessionId)}
    />
  )
}
