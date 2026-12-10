/**
 * Right-sidebar adapter for UsageView (browser half): shared by both the native
 * `sidebar.right.pane.tab(.title)` slots and `betterSidebar.registerTab`.
 * Deliberately omits `contextHealthFeature` / `contextHealthEnabled` so the
 * narrow rail stays focused on live token, cost, trend, and request metrics,
 * while preserving per-session control state across inline <-> rail transitions.
 *
 * @module token-usage/client/UsageRailView
 */

import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import type { ISessions, SessionListState, SessionSnapshot, UseProjection } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-client-connection/client'
import { IconGaugeOutlineRegular, Toast } from '@deepseek-ai/dsh-client-ui-primitives'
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
  current: undefined,
  phase: 'ready',
  subagentsByParent: {},
  jobsBySession: {},
  currentAddress: undefined,
} as unknown as SessionListState

export interface UsageRailViewProps {
  readonly sessionId: SessionId
  readonly useSession?: SnapshotSelectorHook<SessionSnapshot> | undefined
  readonly useSessions: SnapshotSelectorHook<SessionListState>
  readonly useProjection: UseProjection
  readonly useTabInfo?: UseSidebarRightTabInfoLike | undefined
  readonly inspectCall?: ((callId: string) => void) | undefined
  readonly ensureHistoryThrough?: ((seq: number) => Promise<void> | void) | undefined
  readonly dockController: UsageDockController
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
  ensureHistoryThrough,
  dockController,
  t,
}: UsageRailViewProps): ReactNode {
  const tabInfo = (useTabInfo ?? USE_TAB_INFO_FALLBACK)()
  const tabId = tabInfo.tab.id
  useEffect(() => {
    if (tabId !== '') {
      dockController.registerNativeTabId(sessionId, tabId)
    }
  }, [dockController, sessionId, tabId])

  useEffect(() => {
    if (typeof sessionId === 'string' && sessionId !== '') {
      dockController.onRailMounted(sessionId)
    }
  }, [dockController, sessionId])

  const handleExpand = useCallback((): void => {
    dockController.expandToInline(sessionId)
  }, [dockController, sessionId])

  if (typeof sessionId !== 'string' || sessionId === '') return null

  return (
    <UsageView
      useSession={useSession}
      useSessions={useSessions}
      useProjection={useProjection}
      sessionId={sessionId}
      inspectCall={inspectCall}
      ensureHistoryThrough={ensureHistoryThrough}
      dockMode="rail"
      onExpandToInline={handleExpand}
      viewStateStore={dockController}
      t={t}
    />
  )
}

export interface UsageRailTitleProps {
  readonly useTabInfo?: UseSidebarRightTabInfoLike | undefined
  readonly t: TranslateNS<'token-usage'>
}

/** Right-sidebar tab chip title for Usage. */
export function UsageRailTitle({ useTabInfo, t }: UsageRailTitleProps): ReactNode {
  const tabInfo = (useTabInfo ?? USE_TAB_INFO_FALLBACK)()
  const label = tabInfo.tab.title !== '' ? tabInfo.tab.title : t('view.usage')
  return (
    <>
      <IconGaugeOutlineRegular size={14} aria-hidden="true" />
      {label}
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
  const legacyCurrent = normalizeSessionId((state as { readonly current?: unknown }).current)
  if (legacyCurrent !== undefined) return legacyCurrent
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
  readonly t: TranslateNS<'token-usage'>
}): (props: BetterSidebarRailProps) => ReactNode {
  const { dockController, getSessions, getCurrentSessionSource, t: boundT } = deps
  return function BetterSidebarUsageRailView(props: BetterSidebarRailProps): ReactNode {
    const fallbackUseSessions = useMemo<SnapshotSelectorHook<SessionListState>>(
      () => (selector) => {
        const listSource = getSessions()?.list
        const snapshot = useSyncExternalStore(
          listener => (listSource !== undefined ? listSource.subscribe(listener) : () => {}),
          () => (listSource !== undefined ? listSource.getSnapshot() : EMPTY_SESSIONS_STATE),
          () => (listSource !== undefined ? listSource.getSnapshot() : EMPTY_SESSIONS_STATE),
        )
        return selector(snapshot)
      },
      [],
    )
    const effectiveUseSessions = props.useSessions ?? fallbackUseSessions
    const uiSessionKey = useSyncExternalStore(
      (listener) => {
        const source = getCurrentSessionSource?.()
        return source !== undefined ? source.subscribe(listener) : () => {}
      },
      () => getCurrentSessionSource?.()?.getSnapshot()?.key,
      () => getCurrentSessionSource?.()?.getSnapshot()?.key,
    )
    const listSessionId = effectiveUseSessions(readSessionFromListState)
    const sessionId = normalizeSessionId(props.scope?.sessionId)
      ?? normalizeSessionId(props.sessionId)
      ?? normalizeSessionId(props.params?.sessionId)
      ?? normalizeSessionId(props.tab?.params?.sessionId)
      ?? normalizeSessionId(uiSessionKey)
      ?? listSessionId
      ?? normalizeSessionId(dockController.getLastDockedSessionId())

    const runtimeTabId = typeof props.tab?.id === 'string' ? props.tab.id : ''
    useEffect(() => {
      if (sessionId !== undefined && runtimeTabId !== '') {
        dockController.registerBetterSidebarTabId(sessionId, runtimeTabId)
      }
    }, [sessionId, runtimeTabId])

    const fallbackUseSession = useMemo<SnapshotSelectorHook<SessionSnapshot>>(
      () => (selector) => {
        const sessionFace = sessionId !== undefined ? getSessions()?.binding(sessionId)?.session : undefined
        const snapshot = useSyncExternalStore(
          listener => (sessionFace !== undefined ? sessionFace.subscribe(listener) : () => {}),
          () => (sessionFace !== undefined ? sessionFace.getSnapshot() : undefined),
          () => (sessionFace !== undefined ? sessionFace.getSnapshot() : undefined),
        )
        return selector(snapshot as SessionSnapshot)
      },
      [sessionId],
    )
    const fallbackUseProjection = useMemo<UseProjection>(
      () => ((key: string, selector?: (value: unknown) => unknown) => {
        const face = sessionId !== undefined ? getSessions()?.binding(sessionId)?.session.projections.faceOf(key) : undefined
        const snapshot = useSyncExternalStore(
          listener => (face !== undefined ? face.subscribe(listener) : () => {}),
          () => (face !== undefined ? face.getSnapshot() : undefined),
          () => (face !== undefined ? face.getSnapshot() : undefined),
        )
        return typeof selector === 'function' ? selector(snapshot) : snapshot
      }) as UseProjection,
      [sessionId],
    )

    if (sessionId === undefined) return null

    return (
      <UsageRailView
        sessionId={sessionId}
        useSession={props.useSession ?? fallbackUseSession}
        useSessions={effectiveUseSessions}
        useProjection={props.useProjection ?? fallbackUseProjection}
        dockController={dockController}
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
  const notice = useSyncExternalStore(
    listener => source.subscribe(listener),
    () => source.getSnapshot(),
    () => source.getSnapshot(),
  )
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
