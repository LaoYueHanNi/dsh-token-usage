// @vitest-environment jsdom
/**
 * Unit and component tests for per-session UsageView rightbar docking:
 * - Per-session dock state isolation (`inline` | `rail` | `closed`) and mutual exclusion;
 * - Cross-dock control-state lifting (`scope`, `chartMode`, `chartMetric`, `chartAxis`,
 *   `includeAux`, `hiddenBuckets`, `selectedModel`, `focusId`);
 * - Dual-host mutual exclusion (`betterSidebar` preferred + hot-swap teardown of native);
 * - Refresh-restored / invalid `openView` fallback notice & `layout.selectPanel(null)`;
 * - `UsageRailView` omitting `ContextHealthCard`, `UsageRailTitle`, `BetterSidebarUsageRailView`;
 * - `runDockTransition` direct commit (defers layout/slide motion to the host).
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-client-connection/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => {
  const { cloneElement, useState } = await import('react')
  return {
    IconChevronDownOutlineMedium: (props: { className?: string }) => <span className={props.className} />,
    IconGaugeOutlineRegular: (props: { size?: number }) => <span data-testid="icon-gauge" data-size={props.size} />,
    IconWarningOutlineRegular: () => <span data-testid="icon-warning" />,
    MenuItemButton: ({ children, onSelect }: { children: React.ReactNode; onSelect?: () => void }) => (
      <button type="button" onClick={onSelect}>{children}</button>
    ),
    StateDot: () => null,
    Switch: () => null,
    Toast: ({ text, onDone }: { text: string; onDone?: () => void }) => (
      <div role="status" data-testid="dock-fallback-toast" onClick={onDone}>{text}</div>
    ),
    Tooltip: ({ label, disabled, children }: {
      label: string
      disabled?: boolean
      children: React.ReactElement<{ onMouseEnter?: () => void; onMouseLeave?: () => void }>
    }) => {
      const [visible, setVisible] = useState(false)
      return (
        <>
          {cloneElement(children, {
            onMouseEnter: () => { if (disabled !== true) setVisible(true) },
            onMouseLeave: () => setVisible(false),
          })}
          {visible ? <span role="tooltip">{label}</span> : null}
        </>
      )
    },
  }
})

import {
  USAGE_RAIL_TAB_ID,
  USAGE_RAIL_TAB_KIND,
  UsageDockController,
  runDockTransition,
  type SidebarRightOpenTabLike,
} from '../src/client/usage-dock.ts'
import {
  DockFallbackNoticeToast,
  UsageRailTitle,
  UsageRailView,
  createBetterSidebarUsageRailComponent,
} from '../src/client/UsageRailView.tsx'
import { UsageView } from '../src/client/UsageView.tsx'
import { clearUsageViewCache } from '../src/client/usage-view-cache.ts'
import { zh } from '../src/client/locales.ts'
import * as clientPlugin from '../src/client/index.ts'
import type { UsageSummary } from '../src/wire.ts'
import { makeSessionStateHook, makeUseProjection } from './test-kit.ts'

const t = ((key: string, params?: Record<string, unknown>): string => {
  const text = (zh as Record<string, string>)[key] ?? key
  return text.replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
}) as TranslateNS<'token-usage'>

class MockSlots extends Service {
  public readonly registered: Array<{ name: string; id?: string; key?: string }> = []
  public readonly disposed: Array<{ name: string; id?: string; key?: string }> = []

  constructor(ctx: Context, private readonly declared: readonly string[]) {
    super(ctx, 'slots')
  }

  inject(name: string, callback: () => (() => void) | void) {
    if (!this.declared.includes(name)) return () => {}
    const cleanupFn = callback()
    return () => { if (typeof cleanupFn === 'function') cleanupFn() }
  }

  register(declaration: { name: string; id?: string; key?: string }, _component: unknown) {
    if (!this.declared.includes(declaration.name)) {
      throw new Error(`slot "${declaration.name}" is not declared`)
    }
    this.registered.push(declaration)
    return () => { this.disposed.push(declaration) }
  }
}

class MockService extends Service {
  constructor(ctx: Context, name: string, methods: Record<string, unknown> = {}) {
    super(ctx, name)
    Object.assign(this, methods)
  }
}

const ALL_CLIENT_SLOTS = [
  'main',
  'settings.section',
  'sidebar.panellist',
  'sidebar.panellist.actions',
  'conversation.view',
  'conversation.composer.dock',
  'conversation.input.right',
  'tool.call.toolview',
  'conversation.chat.node',
  'plugins.bundle.config',
  'sidebar.right.pane.tab',
  'sidebar.right.pane.tab.title',
  'shell.overlay',
] as const

function makeBaseContext(declared: readonly string[] = ALL_CLIENT_SLOTS): {
  ctx: Context
  slots: MockSlots
  selectPanel: ReturnType<typeof vi.fn>
} {
  const ctx = new Context()
  const selectPanel = vi.fn()
  const slots = new MockSlots(ctx, declared)
  new MockService(ctx, 'locale', {
    register: () => () => {},
    bind: () => (key: string) => (zh as Record<string, string>)[key] ?? key,
  })
  new MockService(ctx, 'sessions', {
    list: {
      getSnapshot: () => ({ ids: [], byId: {}, phase: 'ready' }),
      subscribe: () => () => {},
    },
    binding: () => undefined,
  })
  new MockService(ctx, 'workspaces', { list: { getSnapshot: () => ({ items: [], phase: 'ready' }) } })
  new MockService(ctx, 'uiWorkspace', { pickDirectory: async () => '/tmp', openSession: vi.fn() })
  new MockService(ctx, 'layout', { selectPanel })
  new MockService(ctx, 'connection')
  new MockService(ctx, 'remote')
  return { ctx, slots, selectPanel }
}

function makeNativeRightbar(initialOpenTabs: readonly SidebarRightOpenTabLike[] = []) {
  let tabs = [...initialOpenTabs]
  const tabListeners = new Set<() => void>()
  let closeHandler: ((sid: SessionId) => void) | undefined
  let mountedSession: SessionId | undefined

  const registerTypeDispose = vi.fn()
  const registerCloseDispose = vi.fn()

  const sidebarRightTabs = {
    register: vi.fn((_def: unknown) => registerTypeDispose),
  }

  const sidebarRight = {
    openTab: vi.fn((kind: string) => {
      const sid = mountedSession ?? ('s1' as SessionId)
      if (!tabs.some(item => item.sessionId === sid && item.kind === kind)) {
        tabs = [...tabs, { sessionId: sid, tabId: `tab-${sid}`, kind }]
        for (const l of [...tabListeners]) l()
      }
    }),
    close: vi.fn((tabId: string) => {
      const target = tabs.find(item => item.tabId === tabId)
      if (target !== undefined) {
        closeHandler?.(target.sessionId)
        tabs = tabs.filter(item => item.tabId !== tabId)
        for (const l of [...tabListeners]) l()
      }
    }),
    mounted: {
      getSnapshot: () => mountedSession,
    },
    openTabs: {
      getSnapshot: () => tabs,
      subscribe: (listener: () => void) => {
        tabListeners.add(listener)
        return () => { tabListeners.delete(listener) }
      },
    },
    registerCloseHandler: vi.fn((_kind: string, handler: (sid: SessionId) => void) => {
      closeHandler = handler
      return () => {
        registerCloseDispose()
        if (closeHandler === handler) closeHandler = undefined
      }
    }),
  }

  return {
    sidebarRightTabs,
    sidebarRight,
    registerTypeDispose,
    registerCloseDispose,
    setMountedSession(sid: SessionId | undefined) {
      mountedSession = sid
    },
    triggerExternalClose(sid: SessionId) {
      const target = tabs.find(item => item.sessionId === sid && item.kind === USAGE_RAIL_TAB_KIND)
      if (target !== undefined) {
        closeHandler?.(sid)
        tabs = tabs.filter(item => item.tabId !== target.tabId)
        for (const l of [...tabListeners]) l()
      } else {
        closeHandler?.(sid)
      }
    },
    pushOpenTabs(next: readonly SidebarRightOpenTabLike[]) {
      tabs = [...next]
      for (const l of [...tabListeners]) l()
    },
  }
}

function makeBetterSidebar() {
  const disposeTab = vi.fn()
  let registeredSpec: {
    id: string
    onClose?: (sid?: SessionId) => void
  } | undefined
  const betterSidebar = {
    registerTab: vi.fn((spec: { id: string; onClose?: (sid?: SessionId) => void }) => {
      registeredSpec = spec
      return disposeTab
    }),
    openTab: vi.fn(),
    closeTab: vi.fn(),
  }
  return {
    betterSidebar,
    disposeTab,
    triggerClose(sid?: SessionId) {
      registeredSpec?.onClose?.(sid)
    },
  }
}

const SUMMARY: UsageSummary = {
  dataDir: 'C:/data/token-usage',
  currency: 'CNY',
  usdExchangeRate: 7,
  costState: 'ready',
  total: { requests: 4, inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 3_000, cacheWriteTokens: 100 },
  totalCost: 1.23,
  unpricedModels: [],
  pricing: {},
  byDay: [
    { day: '2026-04-01', totals: { requests: 4, inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 3_000, cacheWriteTokens: 100 } },
  ],
  byHour: [],
  byModel: [
    { model: 'deepseek-chat', totals: { requests: 3, inputTokens: 800, outputTokens: 150, cacheReadTokens: 2_500, cacheWriteTokens: 100 }, cost: 1.0 },
    { model: 'deepseek-reasoner', totals: { requests: 1, inputTokens: 200, outputTokens: 50, cacheReadTokens: 500, cacheWriteTokens: 0 }, cost: 0.23 },
  ],
  rateRows: [],
  recent: [],
  contextHealth: {
    sessionId: 'root',
    computedAt: 1_700_000_000_000,
    lastSeq: 4,
    isStreamingStale: false,
    currency: 'CNY',
    pricingReliable: true,
    level: 'ok',
    materialityGateApplied: false,
    triggerReason: 'healthy',
    composition: {
      source: 'official-projection',
      contextWindow: 100_000,
      activeTokens: 10_000,
      compactionTriggerTokens: 80_000,
      compactionHeadroomTokens: 5_000,
      outputReserveTokens: 5_000,
      buckets: {
        systemAndToolsDefTokens: 2_000,
        conversationAndInjectedTokens: 4_000,
        activeReasoningTokens: 1_000,
        toolCallsAndResultsTokens: 3_000,
      },
    },
    avoidableWaste: { total: 0, shareOfSessionCost: 0, cacheWasteCost: 0, staleDragCost: 0, failedRetryCost: 0 },
    economics: { turnFloorCost: 0.01, tokensToTrigger: 70_000, estimatedTurnsToTrigger: 10, breakEvenTurns: null, breakEvenBreakdown: null },
    axes: {
      locality: { level: 'ok', steadyTurnCount: 2, recentAvgPrefixRetention: 0.9, cacheWasteCost: 0 },
      rot: { level: 'ok', graceTurnsTau: 3, staleCount: 0, staleTokens: 0, rotRatio: 0, staleTaxRatio: 0, staleDragCost: 0, topStaleItems: [] },
      pressure: { level: 'ok', effectivePressure: 0.12, latestCompactionPageFaults: 0 },
    },
    compactionRois: [],
  },
  children: {
    child: { total: { requests: 1, inputTokens: 200, outputTokens: 50, cacheReadTokens: 500, cacheWriteTokens: 0 }, totalCost: 0.23, unpricedModels: [] },
  },
}

const TREE_SUMMARY: UsageSummary = {
  ...SUMMARY,
  total: { requests: 5, inputTokens: 1_200, outputTokens: 250, cacheReadTokens: 3_500, cacheWriteTokens: 100 },
  totalCost: 1.46,
}

const BY_ID = {
  root: { id: 'root', displayTitle: 'Root', parentId: undefined, blank: false, running: false, updatedAt: 1, retainedBy: { mainView: 1 } },
  child: { id: 'child', displayTitle: 'Subagent A', parentId: 'root', origin: 'subagent', blank: false, running: false, updatedAt: 2 },
} as unknown as SessionListState['byId']

const SESSION_STATE = {
  ids: ['root', 'child'],
  byId: BY_ID,
  phase: 'ready',
  projectionsBySession: {},
} as unknown as SessionListState

beforeEach(() => {
  clearUsageViewCache()
})

afterEach(() => {
  cleanup()
  clearUsageViewCache()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('UsageDockController state machine & dual-host adaptation', () => {
  it('isolates dock states per session, closes rail when inline tab is clicked, and tracks external close', () => {
    const { ctx } = makeBaseContext()
    const native = makeNativeRightbar()
    new MockService(ctx, 'sidebarRightTabs', native.sidebarRightTabs)
    new MockService(ctx, 'sidebarRight', native.sidebarRight)

    const controller = new UsageDockController()
    controller.connect(ctx, {
      registerNativeSlots: () => () => {},
      betterSidebarComponent: () => null,
    })

    const sidA = 'session-a' as SessionId
    const sidB = 'session-b' as SessionId
    const openViewA = vi.fn()
    const openViewB = vi.fn()

    expect(controller.isDockAvailable()).toBe(true)
    expect(controller.getActiveHostKind()).toBe('native')
    expect(controller.getDockState(sidA)).toBe('inline')
    expect(controller.getDockState(sidB)).toBe('inline')

    controller.onInlineMounted(sidA, openViewA)
    controller.onInlineMounted(sidB, openViewB)

    // Dock session A to rail; session B stays inline.
    native.setMountedSession(sidA)
    controller.dockToRail(sidA)
    expect(controller.getDockState(sidA)).toBe('rail')
    expect(controller.getDockState(sidB)).toBe('inline')
    expect(openViewA).toHaveBeenCalledWith('chat', '')
    expect(openViewB).not.toHaveBeenCalled()
    expect(native.sidebarRight.openTab).toHaveBeenCalledWith(USAGE_RAIL_TAB_KIND)

    // Clicking the main "Usage" tab while in rail automatically switches back to inline and closes rail.
    controller.onInlineMounted(sidA, openViewA)
    expect(controller.getDockState(sidA)).toBe('inline')
    expect(native.sidebarRight.close).toHaveBeenCalledWith('tab-session-a')

    // Re-dock A, then close externally via native close handler -> transitions to `'closed'`.
    controller.dockToRail(sidA)
    expect(controller.getDockState(sidA)).toBe('rail')
    native.triggerExternalClose(sidA)
    expect(controller.getDockState(sidA)).toBe('closed')

    // Clicking main tab again from `'closed'` restores `'inline'`.
    controller.onInlineMounted(sidA, openViewA)
    expect(controller.getDockState(sidA)).toBe('inline')
    controller.dispose()
  })

  it('handles expandToInline panel dismissal, missing openView (refresh restore), and throwing openView with fallback notice', () => {
    const selectPanel = vi.fn()
    const { ctx } = makeBaseContext()
    const native = makeNativeRightbar([
      { sessionId: 'restored-s' as SessionId, tabId: 'restored-tab', kind: USAGE_RAIL_TAB_KIND },
    ])
    native.setMountedSession('restored-s' as SessionId)
    new MockService(ctx, 'sidebarRightTabs', native.sidebarRightTabs)
    new MockService(ctx, 'sidebarRight', native.sidebarRight)

    const controller = new UsageDockController({
      getLayout: () => ({ selectPanel }),
      getExpandFallbackMessage: () => zh['view.expandFallback'],
    })
    controller.connect(ctx, {
      registerNativeSlots: () => () => {},
      betterSidebarComponent: () => null,
    })

    const restoredSid = 'restored-s' as SessionId
    // Restored openTabs puts session directly in `'rail'` on connect.
    expect(controller.getDockState(restoredSid)).toBe('rail')

    // Render the overlay toast to observe the fallback notice.
    render(<DockFallbackNoticeToast dockController={controller} />)
    expect(screen.queryByTestId('dock-fallback-toast')).toBeNull()

    // Expanding a refresh-restored tab without cached openView closes rail, sets `'closed'`, and emits fallback notice.
    act(() => {
      controller.expandToInline(restoredSid)
    })
    expect(selectPanel).toHaveBeenCalledWith(null)
    expect(native.sidebarRight.close).toHaveBeenCalledWith('restored-tab')
    expect(controller.getDockState(restoredSid)).toBe('closed')
    expect(controller.getExpandFallbackNotice()?.sessionId).toBe(restoredSid)
    expect(screen.getByTestId('dock-fallback-toast').textContent).toBe(zh['view.expandFallback'])

    // Clicking main Usage tab clears the fallback notice and returns to `'inline'`.
    const throwingOpenView = vi.fn(() => {
      throw new Error('unknown session')
    })
    act(() => {
      controller.onInlineMounted(restoredSid, throwingOpenView)
    })
    expect(controller.getDockState(restoredSid)).toBe('inline')
    expect(controller.getExpandFallbackNotice()).toBeNull()

    // Re-dock and expand when cached openView throws -> falls back cleanly to `'closed'` + notice.
    act(() => {
      controller.dockToRail(restoredSid)
    })
    expect(controller.getDockState(restoredSid)).toBe('rail')
    act(() => {
      controller.expandToInline(restoredSid)
    })
    expect(controller.getDockState(restoredSid)).toBe('closed')
    expect(controller.getExpandFallbackNotice()?.message).toBe(zh['view.expandFallback'])
    controller.dispose()
  })

  it('prefers betterSidebar over native and tears down native immediately on hot-load', async () => {
    const { ctx, slots } = makeBaseContext()
    const native = makeNativeRightbar()
    new MockService(ctx, 'sidebarRightTabs', native.sidebarRightTabs)
    new MockService(ctx, 'sidebarRight', native.sidebarRight)

    await ctx.plugin(clientPlugin)

    // Initially only native is present.
    expect(native.sidebarRightTabs.register).toHaveBeenCalledTimes(1)
    expect(native.sidebarRight.registerCloseHandler).toHaveBeenCalledTimes(1)
    expect(slots.registered.some(r => r.name === 'sidebar.right.pane.tab' && r.key === USAGE_RAIL_TAB_ID)).toBe(true)
    expect(slots.registered.some(r => r.name === 'sidebar.right.pane.tab.title' && r.key === USAGE_RAIL_TAB_ID)).toBe(true)

    // betterSidebar loads later -> native registrations must be torn down immediately.
    const bs = makeBetterSidebar()
    await ctx.plugin((bsCtx) => {
      bsCtx.provide('betterSidebar' as never, bs.betterSidebar as never)
    })

    expect(native.registerTypeDispose).toHaveBeenCalledTimes(1)
    expect(native.registerCloseDispose).toHaveBeenCalledTimes(1)
    expect(slots.disposed.some(r => r.name === 'sidebar.right.pane.tab' && r.key === USAGE_RAIL_TAB_ID)).toBe(true)
    expect(slots.disposed.some(r => r.name === 'sidebar.right.pane.tab.title' && r.key === USAGE_RAIL_TAB_ID)).toBe(true)
    expect(bs.betterSidebar.registerTab).toHaveBeenCalledTimes(1)
    expect(bs.betterSidebar.registerTab.mock.calls[0]?.[0]).toMatchObject({ id: USAGE_RAIL_TAB_ID })

    // If betterSidebar was already registered before apply(ctx), native never registers at all.
    const app2 = makeBaseContext()
    const native2 = makeNativeRightbar()
    const bs2 = makeBetterSidebar()
    app2.ctx.provide('betterSidebar' as never, bs2.betterSidebar as never)
    new MockService(app2.ctx, 'sidebarRightTabs', native2.sidebarRightTabs)
    new MockService(app2.ctx, 'sidebarRight', native2.sidebarRight)

    await app2.ctx.plugin(clientPlugin)
    expect(bs2.betterSidebar.registerTab).toHaveBeenCalledTimes(1)
    expect(native2.sidebarRightTabs.register).not.toHaveBeenCalled()
    expect(app2.slots.registered.some(r => r.name === 'sidebar.right.pane.tab')).toBe(false)

    // Verify betterSidebar openTab({ type }, { sessionId }), runtime tab.id closeTab, and onClose(tab, scope) flow.
    const bsController = new UsageDockController()
    bsController.connect(app2.ctx, {
      registerNativeSlots: () => () => {},
      betterSidebarComponent: () => null,
    })
    const sid = 'bs-session' as SessionId
    const openView = vi.fn()
    bsController.onInlineMounted(sid, openView)
    bsController.dockToRail(sid)
    expect(bsController.getDockState(sid)).toBe('rail')
    expect(bs2.betterSidebar.openTab).toHaveBeenCalledWith({ type: USAGE_RAIL_TAB_ID }, { sessionId: sid })
    bsController.registerBetterSidebarTabId(sid, 'uuid-tab-42')
    bsController.expandToInline(sid)
    expect(bs2.betterSidebar.closeTab).toHaveBeenCalledWith('uuid-tab-42', { sessionId: sid })
    expect(bsController.getDockState(sid)).toBe('inline')
    bsController.dockToRail(sid)
    bs2.triggerClose(sid)
    expect(bsController.getDockState(sid)).toBe('closed')
    bsController.dispose()
  })

  it('reports unavailable on legacy hosts with neither betterSidebar nor sidebarRight', () => {
    const { ctx } = makeBaseContext(['settings.section', 'conversation.view'])
    const controller = new UsageDockController()
    controller.connect(ctx, {
      registerNativeSlots: () => () => {},
      betterSidebarComponent: () => null,
    })

    expect(controller.isDockAvailable()).toBe(false)
    expect(controller.getActiveHostKind()).toBe('none')
    controller.dockToRail('root' as SessionId)
    expect(controller.getDockState('root' as SessionId)).toBe('inline')
    controller.dispose()
  })
})

describe('UsageView & UsageRailView cross-dock state preservation', () => {
  it('preserves scope, chart controls, bucket filters, model highlight, and drill focus across inline <-> rail', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      const body = url.searchParams.get('scope') === 'subtree' ? TREE_SUMMARY : SUMMARY
      return new Response(JSON.stringify(body), { status: 200 })
    }))

    const controller = new UsageDockController()
    const sessionKit = makeSessionStateHook<SessionListState>(SESSION_STATE)
    const useProjection = makeUseProjection(undefined)
    const openView = vi.fn()
    const completeViewRequest = vi.fn()
    const onDockToRail = vi.fn()

    const { unmount } = render(
      <UsageView
        useSessions={sessionKit.hook}
        useProjection={useProjection}
        sessionId={'root' as SessionId}
        openView={openView}
        viewRequest={{ view: 'usage', focus: '' }}
        completeViewRequest={completeViewRequest}
        canDockToRail={true}
        onDockToRail={onDockToRail}
        onInlineMounted={(sid, cb) => controller.onInlineMounted(sid, cb)}
        viewStateStore={controller}
        contextHealthEnabled={true}
        t={t}
      />,
    )

    expect(completeViewRequest).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-dock-mode="inline"]')).not.toBeNull()

    // Click "Dock to sidebar" button.
    const dockBtn = await screen.findByRole('button', { name: t('view.dockToRail') })
    fireEvent.click(dockBtn)
    expect(onDockToRail).toHaveBeenCalledTimes(1)

    // Mutate control state in inline UsageView: scope=tree, chartMode=cumulative, metric=cost, model highlight, hide bucket.
    fireEvent.click(screen.getByRole('button', { name: t('view.scope.tree') }))
    await waitFor(() => expect(screen.getByText('1.46￥')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: t('chart.mode.cumulative') }))
    fireEvent.click(screen.getByRole('button', { name: t('chart.metric.cost') }))
    const modelRow = document.querySelector('[data-model-row="deepseek-chat"]') as HTMLElement
    fireEvent.click(modelRow)
    await waitFor(() => expect(modelRow.getAttribute('data-selected')).toBe('true'))
    // ContextHealthCard is rendered in inline mode.
    expect(screen.getByRole('region', { name: t('contextHealth.card.title') })).toBeTruthy()

    // Unmount inline and mount UsageRailView -> all state persists, ContextHealthCard omitted, Expand button shown.
    unmount()
    const railView = render(
      <UsageRailView
        useSessions={sessionKit.hook}
        useProjection={useProjection}
        sessionId={'root' as SessionId}
        useTabInfo={() => ({ tab: { id: 'tab-root', title: '用量' } })}
        dockController={controller}
        t={t}
      />,
    )

    expect(document.querySelector('[data-dock-mode="rail"]')).not.toBeNull()
    expect(document.querySelector('[data-narrow-trend="true"]')).not.toBeNull()
    expect(screen.getByRole('button', { name: t('view.expandToInline') })).toBeTruthy()
    expect(screen.getByRole('button', { name: t('view.scope.tree') }).getAttribute('aria-pressed')).toBe('true')
    expect(document.querySelector('[data-cycle-mode="cumulative"]')).not.toBeNull()
    expect(document.querySelector('[data-cycle-metric="cost"]')).not.toBeNull()
    expect(document.querySelector('[data-model-row="deepseek-chat"]')?.getAttribute('data-selected')).toBe('true')
    expect(screen.queryByRole('region', { name: t('contextHealth.card.title') })).toBeNull()

    // Clicking Expand triggers controller.expandToInline and restores inline with preserved state.
    fireEvent.click(screen.getByRole('button', { name: t('view.expandToInline') }))
    expect(openView).toHaveBeenCalledWith('usage', '')

    railView.unmount()
    render(
      <UsageView
        useSessions={sessionKit.hook}
        useProjection={useProjection}
        sessionId={'root' as SessionId}
        viewStateStore={controller}
        contextHealthEnabled={true}
        t={t}
      />,
    )
    expect(screen.getByRole('button', { name: t('view.scope.tree') }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: t('chart.mode.cumulative') }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('region', { name: t('contextHealth.card.title') })).toBeTruthy()
    controller.dispose()
  })

  it('hides the dock button when canDockToRail is false and renders UsageRailTitle + BetterSidebarUsageRailView', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(SUMMARY), { status: 200 })))
    const sessionKit = makeSessionStateHook<SessionListState>(SESSION_STATE)
    const useProjection = makeUseProjection(undefined)

    render(
      <UsageView
        useSessions={sessionKit.hook}
        useProjection={useProjection}
        sessionId={'root' as SessionId}
        canDockToRail={false}
        onDockToRail={vi.fn()}
        t={t}
      />,
    )
    expect(screen.queryByRole('button', { name: t('view.dockToRail') })).toBeNull()
    cleanup()

    const titleRender = render(
      <UsageRailTitle
        useTabInfo={() => ({ tab: { id: 't1', title: '' } })}
        t={t}
      />,
    )
    expect(screen.getByText(t('view.usage'))).toBeTruthy()
    const titleIcon = titleRender.container.querySelector('svg')
    expect(titleIcon).toBeTruthy()
    expect(titleIcon?.getAttribute('width')).toBe('14')
    expect(titleIcon?.getAttribute('height')).toBe('14')
    cleanup()

    const controller = new UsageDockController()
    const BetterComp = createBetterSidebarUsageRailComponent({
      dockController: controller,
      getSessions: () => ({
        list: {
          getSnapshot: () => SESSION_STATE,
          subscribe: () => () => {},
        },
        binding: () => undefined,
      }) as never,
      t,
    })
    render(<BetterComp sessionId={'root' as SessionId} />)
    expect(await screen.findByRole('button', { name: t('view.expandToInline') })).toBeTruthy()
    expect(screen.getByText('1.23￥')).toBeTruthy()
    controller.dispose()
  })

  it('resolves sessionId from sessions.list retainedBy.mainView when betterSidebar omits props.sessionId, switches main view to chat, and never fetches global stats', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      expect(url.searchParams.get('root')).toBe('root')
      return new Response(JSON.stringify(SUMMARY), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const controller = new UsageDockController()
    const openView = vi.fn()
    controller.onInlineMounted('root' as SessionId, openView)

    const BetterComp = createBetterSidebarUsageRailComponent({
      dockController: controller,
      getSessions: () => ({
        list: {
          getSnapshot: () => SESSION_STATE,
          subscribe: () => () => {},
        },
        binding: () => undefined,
      }) as never,
      t,
    })

    // Render without sessionId prop (matches real dsh-better-sidebar behavior).
    render(<BetterComp />)
    expect(await screen.findByText('1.23￥')).toBeTruthy()
    expect(fetchMock).toHaveBeenCalled()
    expect(controller.getDockState('root' as SessionId)).toBe('rail')
    expect(openView).toHaveBeenCalledWith('chat', '')
    cleanup()

    // Clicking main Usage tab directly via DOM fallback succeeds without showing toast when openView is uncached.
    const domTabClick = vi.fn()
    const tablist = document.createElement('div')
    tablist.setAttribute('role', 'tablist')
    const usageTabBtn = document.createElement('button')
    usageTabBtn.setAttribute('role', 'tab')
    usageTabBtn.textContent = zh['view.usage']
    usageTabBtn.addEventListener('click', domTabClick)
    tablist.appendChild(usageTabBtn)
    document.body.appendChild(tablist)
    try {
      const domController = new UsageDockController({
        getTabTitle: () => zh['view.usage'],
      })
      domController.onRailMounted('dom-s' as SessionId)
      domController.expandToInline('dom-s' as SessionId)
      expect(domTabClick).toHaveBeenCalledTimes(1)
      expect(domController.getDockState('dom-s' as SessionId)).toBe('inline')
      expect(domController.getExpandFallbackNotice()).toBeNull()
      domController.dispose()
    } finally {
      tablist.remove()
    }

    // When no active session exists at all, renders nothing and never issues a global stats fetch.
    fetchMock.mockClear()
    const emptyListState = {
      ...SESSION_STATE,
      byId: { ...BY_ID, root: { ...BY_ID['root' as SessionId], retainedBy: undefined } },
    } as unknown as SessionListState
    const EmptyBetterComp = createBetterSidebarUsageRailComponent({
      dockController: controller,
      getSessions: () => ({
        list: {
          getSnapshot: () => emptyListState,
          subscribe: () => () => {},
        },
        binding: () => undefined,
      }) as never,
      t,
    })
    const { container } = render(<EmptyBetterComp />)
    expect(container.innerHTML).toBe('')
    expect(fetchMock).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('guards expand close, uses openTabIn/closeIn when mounted is undefined, and maps betterSidebar runtime tab.id onClose without clobbering other sessions', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(SUMMARY), { status: 200 })))

    // 1. Expanding must keep expandingSessions active when close fires synchronously.
    let nativeCloseHandler: ((sid: SessionId) => void) | undefined
    const nativeOpenTab = vi.fn(() => { throw new Error('no session surface is mounted') })
    const nativeOpenTabIn = vi.fn()
    const nativeClose = vi.fn(() => { throw new Error('no session surface is mounted') })
    const nativeCloseIn = vi.fn((sid: SessionId) => { nativeCloseHandler?.(sid) })

    const ctx = new Context()
    new MockService(ctx, 'sidebarRightTabs', { register: vi.fn(() => () => {}) })
    new MockService(ctx, 'sidebarRight', {
      mounted: { getSnapshot: () => undefined, subscribe: () => () => {} },
      openTab: nativeOpenTab,
      openTabIn: nativeOpenTabIn,
      close: nativeClose,
      closeIn: nativeCloseIn,
      tabsIn: () => [{ id: 'tab-s1', kind: USAGE_RAIL_TAB_KIND }],
      registerCloseHandler: (_kind: string, handler: (sid: SessionId) => void) => {
        nativeCloseHandler = handler
        return () => {}
      },
    })

    const controller = new UsageDockController()
    controller.connect(ctx as never, {
      registerNativeSlots: () => () => {},
      betterSidebarComponent: () => null,
    })

    const openView = vi.fn()
    const observedStates: string[] = []
    controller.subscribe(() => { observedStates.push(controller.getDockState('s1' as SessionId)) })
    controller.onInlineMounted('s1' as SessionId, openView)
    controller.dockToRail('s1' as SessionId, openView)

    // Mounted is undefined -> must route to openTabIn rather than throwing openTab.
    expect(nativeOpenTab).not.toHaveBeenCalled()
    expect(nativeOpenTabIn).toHaveBeenCalledWith('s1', USAGE_RAIL_TAB_KIND)
    expect(controller.getDockState('s1' as SessionId)).toBe('rail')

    observedStates.length = 0
    controller.expandToInline('s1' as SessionId)

    // Must route to closeIn and transition cleanly to inline without transiently flipping to closed.
    expect(nativeClose).not.toHaveBeenCalled()
    expect(nativeCloseIn).toHaveBeenCalledWith('s1', 'tab-s1')
    expect(observedStates).toEqual(['inline'])
    expect(controller.getDockState('s1' as SessionId)).toBe('inline')

    // 2. BetterSidebar hot-swap closes live native rail tabs and maps runtime tab.id in onClose.
    controller.dockToRail('s1' as SessionId, openView)
    nativeCloseIn.mockClear()

    let bsOnClose: ((tabOrSession?: unknown, scope?: { sessionId?: SessionId }) => void) | undefined
    const bsCloseTab = vi.fn()
    new MockService(ctx, 'betterSidebar', {
      registerTab: vi.fn((def: { onClose?: typeof bsOnClose }) => {
        bsOnClose = def.onClose
        return () => {}
      }),
      openTab: vi.fn(),
      closeTab: bsCloseTab,
    })
    await waitFor(() => {
      expect(nativeCloseIn).toHaveBeenCalledWith('s1', 'tab-s1')
      expect(controller.getDockState('s1' as SessionId)).toBe('inline')
      expect(bsOnClose).toBeTypeOf('function')
    })

    controller.dockToRail('s1' as SessionId, openView)
    controller.registerBetterSidebarTabId('s1' as SessionId, 'bs-runtime-42')
    // Host invokes onClose with runtime tab.id string rather than sessionId.
    bsOnClose?.('bs-runtime-42', undefined)
    expect(controller.getDockState('s1' as SessionId)).toBe('closed')
    expect(controller.getDockState('bs-runtime-42' as SessionId)).toBe('inline')

    // 3. Shared betterSidebar rail without explicit sessionId prop releases the previous session,
    // claims the new active session to prevent inline + rail duplication, and maps onClose(tabId) to the active session.
    let activeKey: string | undefined = 's-a'
    const keyListeners = new Set<() => void>()
    const openViewA = vi.fn()
    const openViewB = vi.fn()
    controller.onInlineMounted('s-a' as SessionId, openViewA)
    controller.onInlineMounted('s-b' as SessionId, openViewB)

    const emptyListState = {
      ...SESSION_STATE,
      byId: { ...BY_ID, root: { ...BY_ID['root' as SessionId], retainedBy: undefined } },
    } as unknown as SessionListState
    const PassiveBetterComp = createBetterSidebarUsageRailComponent({
      dockController: controller,
      getSessions: () => ({
        list: {
          getSnapshot: () => emptyListState,
          subscribe: () => () => {},
        },
        binding: () => undefined,
      }) as never,
      getCurrentSessionSource: () => ({
        getSnapshot: () => (activeKey !== undefined ? { key: activeKey } : undefined),
        subscribe: (listener: () => void) => {
          keyListeners.add(listener)
          return () => { keyListeners.delete(listener) }
        },
      }),
      t,
    })

    const sharedRail = render(<PassiveBetterComp tab={{ id: 'bs-shared-1' }} />)
    expect(openViewA).toHaveBeenCalledWith('chat', '')
    expect(controller.getDockState('s-a' as SessionId)).toBe('rail')
    expect(controller.getDockState('s-b' as SessionId)).toBe('inline')

    act(() => {
      activeKey = 's-b'
      for (const listener of keyListeners) listener()
    })
    expect(openViewB).toHaveBeenCalledWith('chat', '')
    expect(controller.getDockState('s-a' as SessionId)).toBe('inline')
    expect(controller.getDockState('s-b' as SessionId)).toBe('rail')

    // Closing the shared runtime tab id must resolve to the currently displayed session (s-b), not stale s-a.
    bsOnClose?.('bs-shared-1', undefined)
    expect(controller.getDockState('s-b' as SessionId)).toBe('closed')
    expect(controller.getDockState('s-a' as SessionId)).toBe('inline')

    // Unmounting after an explicit close must preserve `'closed'`.
    sharedRail.unmount()
    expect(controller.getDockState('s-b' as SessionId)).toBe('closed')

    controller.dispose()
  })

  it('keeps main and rail strictly mutually exclusive across A -> B -> A -> unmount in passiveSessionFollow mode', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(SUMMARY), { status: 200 })))
    const sessionKit = makeSessionStateHook<SessionListState>(SESSION_STATE)
    const useProjection = makeUseProjection(undefined)
    const controller = new UsageDockController()
    const sidA = 'session-a' as SessionId
    const sidB = 'session-b' as SessionId
    const openViewA = vi.fn()
    const openViewB = vi.fn()

    controller.onInlineMounted(sidA, openViewA)
    controller.onInlineMounted(sidB, openViewB)

    // Before the rail is opened/mounted, neither session is claimed.
    expect(controller.getDockState(sidA)).toBe('inline')
    expect(controller.getDockState(sidB)).toBe('inline')
    expect(openViewA).not.toHaveBeenCalled()
    expect(openViewB).not.toHaveBeenCalled()

    // 1. Mount passive rail on session A -> A in rail (main switched to chat), B stays inline.
    const rail = render(
      <UsageRailView
        sessionId={sidA}
        useSessions={sessionKit.hook}
        useProjection={useProjection}
        dockController={controller}
        passiveSessionFollow={true}
        t={t}
      />,
    )
    expect(controller.getDockState(sidA)).toBe('rail')
    expect(controller.getDockState(sidB)).toBe('inline')
    expect(openViewA).toHaveBeenCalledTimes(1)
    expect(openViewA).toHaveBeenLastCalledWith('chat', '')
    expect(openViewB).not.toHaveBeenCalled()

    // 2. Switch to session B while rail stays mounted -> A released to inline, B claimed by rail.
    rail.rerender(
      <UsageRailView
        sessionId={sidB}
        useSessions={sessionKit.hook}
        useProjection={useProjection}
        dockController={controller}
        passiveSessionFollow={true}
        t={t}
      />,
    )
    expect(controller.getDockState(sidA)).toBe('inline')
    expect(controller.getDockState(sidB)).toBe('rail')
    expect(openViewB).toHaveBeenCalledTimes(1)
    expect(openViewB).toHaveBeenLastCalledWith('chat', '')

    // 3. Switch back to session A -> B released to inline, A reclaimed by rail.
    rail.rerender(
      <UsageRailView
        sessionId={sidA}
        useSessions={sessionKit.hook}
        useProjection={useProjection}
        dockController={controller}
        passiveSessionFollow={true}
        t={t}
      />,
    )
    expect(controller.getDockState(sidA)).toBe('rail')
    expect(controller.getDockState(sidB)).toBe('inline')
    expect(openViewA).toHaveBeenCalledTimes(2)
    expect(openViewA).toHaveBeenLastCalledWith('chat', '')

    // 4. Unmount rail without explicit close -> active session A returns cleanly to inline.
    rail.unmount()
    expect(controller.getDockState(sidA)).toBe('inline')
    expect(controller.getDockState(sidB)).toBe('inline')

    controller.dispose()
  })
})

describe('runDockTransition', () => {
  it('commits synchronously without invoking document.startViewTransition', () => {
    const commit = vi.fn()
    const doc = document as Document & { startViewTransition?: (cb: () => void) => unknown }
    const origStartVT = doc.startViewTransition

    try {
      doc.startViewTransition = vi.fn((cb: () => void) => { cb(); return {} })
      runDockTransition(commit)
      expect(commit).toHaveBeenCalledTimes(1)
      expect(doc.startViewTransition).not.toHaveBeenCalled()
    } finally {
      if (origStartVT !== undefined) doc.startViewTransition = origStartVT
      else delete doc.startViewTransition
    }
  })

  it('records one-shot dock transition direction for target mount and clears on fallback or mismatch', () => {
    const ctx = new Context()
    new MockService(ctx, 'sidebarRightTabs', { register: vi.fn(() => () => {}) })
    new MockService(ctx, 'sidebarRight', {
      openTab: vi.fn(),
      close: vi.fn(),
      tabsIn: () => [{ id: 'tab-s1', kind: USAGE_RAIL_TAB_KIND }],
    })

    const controller = new UsageDockController()
    controller.connect(ctx as never, {
      registerNativeSlots: () => () => {},
      betterSidebarComponent: () => null,
    })

    const openView = vi.fn()
    controller.onInlineMounted('s1' as SessionId, openView)
    controller.dockToRail('s1' as SessionId, openView)

    // Mismatched target does not consume the pending transition.
    expect(controller.consumeDockTransition('s1' as SessionId, 'inline')).toBeNull()
    expect(controller.consumeDockTransition('s1' as SessionId, 'rail')).toBe('to-rail')
    // Consumed once only.
    expect(controller.consumeDockTransition('s1' as SessionId, 'rail')).toBeNull()

    controller.expandToInline('s1' as SessionId)
    expect(controller.consumeDockTransition('s1' as SessionId, 'inline')).toBe('to-inline')
    expect(controller.consumeDockTransition('s1' as SessionId, 'inline')).toBeNull()

    controller.dispose()
  })

  it('clicks the fixed Chat and Usage tabs in [data-conversation-tabs] when openView silently no-ops (DSH 0.3.0-rc.1+)', () => {
    const ctx = new Context()
    new MockService(ctx, 'sidebarRightTabs', { register: vi.fn(() => () => {}) })
    new MockService(ctx, 'sidebarRight', {
      openTab: vi.fn(),
      close: vi.fn(),
      tabsIn: () => [{ id: 'tab-s1', kind: USAGE_RAIL_TAB_KIND }],
    })

    const tablist = document.createElement('div')
    tablist.setAttribute('role', 'tablist')
    tablist.setAttribute('data-conversation-tabs', '')
    const chatBtn = document.createElement('button')
    chatBtn.setAttribute('role', 'tab')
    chatBtn.setAttribute('aria-selected', 'false')
    chatBtn.textContent = '聊天'
    const usageBtn = document.createElement('button')
    usageBtn.setAttribute('role', 'tab')
    usageBtn.setAttribute('aria-selected', 'true')
    usageBtn.textContent = '用量'
    const onChatClick = vi.fn(() => {
      chatBtn.setAttribute('aria-selected', 'true')
      usageBtn.setAttribute('aria-selected', 'false')
    })
    const onUsageClick = vi.fn(() => {
      chatBtn.setAttribute('aria-selected', 'false')
      usageBtn.setAttribute('aria-selected', 'true')
    })
    chatBtn.addEventListener('click', onChatClick)
    usageBtn.addEventListener('click', onUsageClick)
    tablist.append(chatBtn, usageBtn)
    document.body.append(tablist)

    try {
      const controller = new UsageDockController({ getTabTitle: () => '用量' })
      controller.connect(ctx as never, {
        registerNativeSlots: () => () => {},
        betterSidebarComponent: () => null,
      })

      // Simulate DSH 0.3.0-rc.1 where openView silently returns without switching tabs.
      const noopOpenView = vi.fn()
      controller.onInlineMounted('s1' as SessionId, noopOpenView)
      controller.dockToRail('s1' as SessionId, noopOpenView)

      expect(noopOpenView).toHaveBeenCalledWith('chat', '')
      expect(onChatClick).toHaveBeenCalledTimes(1)
      expect(chatBtn.getAttribute('aria-selected')).toBe('true')

      controller.expandToInline('s1' as SessionId)
      expect(noopOpenView).toHaveBeenCalledWith('usage', '')
      expect(onUsageClick).toHaveBeenCalledTimes(1)
      expect(usageBtn.getAttribute('aria-selected')).toBe('true')

      controller.dispose()
    } finally {
      tablist.remove()
    }
  })

  it('clicks the fixed Chat tab when openTabs externally opens the rail tab while openView silently no-ops (DSH 0.3.0-rc.1+)', () => {
    const { ctx } = makeBaseContext()
    const native = makeNativeRightbar()
    new MockService(ctx, 'sidebarRightTabs', native.sidebarRightTabs)
    new MockService(ctx, 'sidebarRight', native.sidebarRight)

    const tablist = document.createElement('div')
    tablist.setAttribute('role', 'tablist')
    tablist.setAttribute('data-conversation-tabs', '')
    const chatBtn = document.createElement('button')
    chatBtn.setAttribute('role', 'tab')
    chatBtn.setAttribute('aria-selected', 'false')
    chatBtn.textContent = '聊天'
    const usageBtn = document.createElement('button')
    usageBtn.setAttribute('role', 'tab')
    usageBtn.setAttribute('aria-selected', 'true')
    usageBtn.textContent = '用量'
    const onChatClick = vi.fn(() => {
      chatBtn.setAttribute('aria-selected', 'true')
      usageBtn.setAttribute('aria-selected', 'false')
    })
    chatBtn.addEventListener('click', onChatClick)
    tablist.append(chatBtn, usageBtn)
    document.body.append(tablist)

    try {
      const controller = new UsageDockController({ getTabTitle: () => '用量' })
      controller.connect(ctx, {
        registerNativeSlots: () => () => {},
        betterSidebarComponent: () => null,
      })

      const sid = 's-ext' as SessionId
      const noopOpenView = vi.fn()
      controller.onInlineMounted(sid, noopOpenView)
      native.setMountedSession(sid)

      // Externally open the native rail tab via host openTabs snapshot without calling dockToRail/onRailMounted.
      native.sidebarRight.openTab(USAGE_RAIL_TAB_KIND)

      expect(controller.getDockState(sid)).toBe('rail')
      expect(noopOpenView).toHaveBeenCalledWith('chat', '')
      expect(onChatClick).toHaveBeenCalledTimes(1)
      expect(chatBtn.getAttribute('aria-selected')).toBe('true')

      controller.dispose()
    } finally {
      tablist.remove()
    }
  })
})
