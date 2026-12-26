// @vitest-environment jsdom
/**
 * DSH 0.4.0-alpha.2 client compatibility regression suite:
 * 1. `UsageView` runtime layout probe: switches to `data-composer-layout="sticky"`
 *    and omits deprecated `data-conversation-composer-overlay` inside 0.4
 *    `[data-conversation-scroll]` sticky-composer hosts, keeps legacy overlay
 *    on 0.2/0.3 hosts, and strictly isolates `dockMode="rail"`;
 * 2. `ToolAttributionPanel` computes bottom composer clearance from
 *    `data-usage-view-host="inline"` without relying on `data-conversation-composer-overlay`;
 * 3. `ContextHealthCard` renders the 0.4 trigger formula (`W − H`, omitting `O`)
 *    when `compactionDeductsOutputReserve === false`;
 * 4. `remote:pluginManager` colon-key injection works without Cordis patch P19
 *    and deduplicates cleanly alongside legacy `remote.pluginManager`;
 * 5. `UsageRailView` ignores `background-eager` pre-mounts (`tab.visible === false`)
 *    so hidden tabs never force the main column back to `chat`.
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
    Toast: () => null,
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

import { ContextHealthCard } from '../src/client/ContextHealthCard.tsx'
import { ToolAttributionPanel } from '../src/client/ToolAttributionPanel.tsx'
import { createHostPluginUpdater } from '../src/client/update-client.ts'
import { UsageDockController } from '../src/client/usage-dock.ts'
import { UsageRailView } from '../src/client/UsageRailView.tsx'
import { UsageView } from '../src/client/UsageView.tsx'
import { clearUsageViewCache } from '../src/client/usage-view-cache.ts'
import { zh } from '../src/client/locales.ts'
import * as clientPlugin from '../src/client/index.ts'
import type { SessionContextHealthSnapshot, ToolAttributionItem, UsageSummary } from '../src/wire.ts'
import { makeUseProjection, useSessionsFromState } from './test-kit.ts'

const t = ((key: string, params?: Record<string, unknown>): string => {
  const text = (zh as Record<string, string>)[key] ?? key
  return text.replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
}) as TranslateNS<'token-usage'>

const SUMMARY_STUB: UsageSummary = {
  dataDir: 'C:/data/token-usage',
  currency: 'CNY',
  usdExchangeRate: 7,
  total: { requests: 1, inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 },
  totalCost: 0.01,
  unpricedModels: [],
  pricing: {},
  byDay: [],
  byHour: [],
  byModel: [{ model: 'deepseek-chat', totals: { requests: 1, inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: 0.01 }],
  rateRows: [],
  recent: [],
}

beforeEach(() => {
  clearUsageViewCache()
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => SUMMARY_STUB,
  })))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('DSH 0.4.0-alpha.2 UsageView layout detection & ToolAttributionPanel clearance', () => {
  const useSessions = useSessionsFromState({
    ids: ['s1' as SessionId],
    byId: { s1: { id: 's1' as SessionId, title: 'S1' } },
  } as unknown as SessionListState)
  const useProjection = makeUseProjection(undefined)

  it('activates sticky-composer layout and removes deprecated overlay attribute on DSH 0.4 hosts', async () => {
    const { container } = render(
      <div data-conversation-scroll="">
        <div className="viewArea">
          <UsageView
            sessionId={'s1' as SessionId}
            useSessions={useSessions}
            useProjection={useProjection}
            t={t}
          />
        </div>
        <div className="composerSeat" style={{ position: 'sticky', bottom: 0 }} />
      </div>,
    )

    await waitFor(() => {
      const host = container.querySelector('[data-usage-view-host="inline"]')
      expect(host).not.toBeNull()
      expect(host?.getAttribute('data-composer-layout')).toBe('sticky')
      expect(host?.hasAttribute('data-conversation-composer-overlay')).toBe(false)
    })
  })

  it('retains legacy data-conversation-composer-overlay on DSH 0.2/0.3 hosts and never enables sticky layout in rail mode', async () => {
    const legacy = render(
      <div className="legacyScrollBody">
        <UsageView
          sessionId={'s1' as SessionId}
          useSessions={useSessions}
          useProjection={useProjection}
          t={t}
        />
        <div className="composerSeat" style={{ position: 'absolute', bottom: 0 }} />
      </div>,
    )

    await waitFor(() => {
      const host = legacy.container.querySelector('[data-usage-view-host="inline"]')
      expect(host).not.toBeNull()
      expect(host?.getAttribute('data-composer-layout')).toBeNull()
      expect(host?.hasAttribute('data-conversation-composer-overlay')).toBe(true)
    })
    legacy.unmount()

    const rail = render(
      <div data-conversation-scroll="">
        <UsageView
          sessionId={'s1' as SessionId}
          useSessions={useSessions}
          useProjection={useProjection}
          dockMode="rail"
          t={t}
        />
        <div className="composerSeat" style={{ position: 'sticky', bottom: 0 }} />
      </div>,
    )

    await waitFor(() => {
      const host = rail.container.querySelector('[data-usage-view-host="rail"]')
      expect(host).not.toBeNull()
      expect(host?.getAttribute('data-composer-layout')).toBeNull()
    })
  })

  it('ToolAttributionPanel reads composer clearance from data-usage-view-host="inline" without legacy overlay attribute', () => {
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 })
    const item: ToolAttributionItem = {
      toolName: 'read_file',
      sourceKind: 'builtin',
      sourceId: 'builtin',
      sourceName: '内置工具',
      calls: 3,
      schemaTokens: 0,
      totalOutTokens: 12_000,
      avgOutTokens: 4_000,
      peakOutTokens: 5_000,
      retainedTurnsSum: 6,
      avgRetainedTurns: 2,
      peakRetainedTurns: 3,
      rereadTokens: 60_000,
      rereadCost: 0.05,
      sizeBuckets: [1, 2, 0, 0],
      turns: [{ turn: 1, callId: 'c1', seq: 2, outTokens: 4_000, rereadCount: 2, rereadTokens: 8_000, rereadCost: 0.01 }],
    }
    const { container } = render(
      <div data-usage-view-host="inline" data-dock-mode="inline" style={{ '--dsh-composer-height': '200px' } as React.CSSProperties}>
        <ToolAttributionPanel
          variant="session"
          currency="CNY"
          pricingReliable
          items={[item]}
          totalRereadTokens={60_000}
          totalRereadCost={0.05}
          totalCalls={3}
          t={t}
        />
      </div>,
    )

    const rowBtn = container.querySelector('button[aria-expanded]') as HTMLElement
    expect(rowBtn).not.toBeNull()
    // Anchor sits near bottom: without composer clearance spaceBelow = 800 - 520 - 18 = 262,
    // with 200px composer clearance from data-usage-view-host="inline" spaceBelow = 62 < spaceAbove (482)
    // => popover flips ABOVE anchor (style.top < anchor top 500).
    vi.spyOn(rowBtn, 'getBoundingClientRect').mockReturnValue({
      top: 500, bottom: 520, left: 40, right: 340, width: 300, height: 20, x: 40, y: 500, toJSON: () => ({}),
    })
    fireEvent.click(rowBtn)
    const popover = document.querySelector('[role="dialog"]') as HTMLElement | null
    expect(popover).not.toBeNull()
    expect(Number.parseFloat(popover!.style.top)).toBeLessThan(500)
  })
})

describe('DSH 0.4.0-alpha.2 ContextHealthCard trigger formula display', () => {
  it('omits outputReserve (O) from the trigger formula popover when compactionDeductsOutputReserve is false', () => {
    const snapshot: SessionContextHealthSnapshot = {
      sessionId: 's-v04',
      computedAt: 1_700_000_000_000,
      lastSeq: 10,
      isStreamingStale: false,
      level: 'ok',
      triggerReason: 'healthy',
      materialityGateApplied: false,
      currency: 'CNY',
      pricingReliable: true,
      composition: {
        source: 'official-projection',
        contextWindow: 1_048_576,
        activeTokens: 200_000,
        compactionTriggerTokens: 943_718,
        compactionThresholdRatio: 0.9,
        compactionHeadroomTokens: 32_768,
        outputReserveTokens: 65_536,
        compactionDeductsOutputReserve: false,
        buckets: {
          systemAndToolsDefTokens: 20_000,
          conversationAndInjectedTokens: 120_000,
          activeReasoningTokens: 10_000,
          toolCallsAndResultsTokens: 50_000,
        },
      },
      avoidableWaste: { total: 0, shareOfSessionCost: 0, cacheWasteCost: 0, staleDragCost: 0, failedRetryCost: 0 },
      economics: {
        turnFloorCost: 0.04,
        tokensToTrigger: 743_718,
        estimatedTurnsToTrigger: 20,
        avgTurnGrowthTokens: 10_000,
        breakEvenTurns: null,
        breakEvenBreakdown: null,
      },
      axes: {
        locality: { level: 'ok', steadyTurns: 4, weightedReuseRate: 0.9, cacheWasteCost: 0, modelSwitchCount: 0, uncachedColdTokens: 0 },
        rot: { level: 'ok', graceTurnsTau: 3, staleTokens: 0, staleRatio: 0, staleCount: 0, staleDragCost: 0, topStaleItems: [] },
        pressure: { level: 'ok', effectivePressure: 0.21, latestCompactionPageFaults: 0 },
      },
      compactionRois: [],
    }

    render(<ContextHealthCard snapshot={snapshot} hasRequests isTreeScope={false} expandSignal={0} t={t} />)
    const triggerBtn = screen.getByRole('button', { name: /943\.7K|944K|压缩线/ })
    fireEvent.click(triggerBtn)

    const tooltip = screen.getByRole('tooltip')
    expect(tooltip.textContent).toContain('943,718')
    expect(tooltip.textContent).toContain('1,048,576 − 32,768')
    expect(tooltip.textContent).not.toContain('65,536')
  })
})

describe('DSH 0.4.0-alpha.2 remote:pluginManager colon-key & UsageRailView background-eager defense', () => {
  it('resolves pluginManager via colon key remote:pluginManager without Cordis patch P19 and deduplicates with legacy dot key', async () => {
    const pm = {
      listBundles: vi.fn(async () => ({
        ok: true as const,
        value: [{
          name: '@laoyuehanni/dsh-token-usage',
          installed: true,
          update: 'registry',
          source: 'npm:@laoyuehanni/dsh-token-usage',
        }],
      })),
      updateBundle: vi.fn(async () => ({ ok: true as const, value: {} })),
    }

    // 1. Direct read via colon-only ctx.get('remote:pluginManager') (P19 removed).
    const colonOnlyCtx = {
      get: (name: string) => (name === 'remote:pluginManager' ? pm : undefined),
    }
    const updater = createHostPluginUpdater(colonOnlyCtx)
    const cap = await updater.probe()
    expect(cap).toEqual({ canSelfUpdate: true })

    // 2. Client plugin apply() injects both keys and deduplicates without throwing.
    class ColonOnlyService extends Service {
      constructor(ctx: Context, name: string, methods: Record<string, unknown> = {}) {
        super(ctx, name)
        Object.assign(this, methods)
      }
    }
    const ctx = new Context()
    ctx.plugin(ColonOnlyService, 'slots', { inject: () => () => {}, register: () => () => {} })
    ctx.plugin(ColonOnlyService, 'locale', { add: () => () => {}, translate: (k: string) => k })
    ctx.plugin(ColonOnlyService, 'connection', {})
    ctx.plugin(ColonOnlyService, 'remote', {})
    ctx.plugin(ColonOnlyService, 'uiWorkspace', { current: () => undefined })
    ctx.plugin(ColonOnlyService, 'sessions', {
      list: { getSnapshot: () => ({ ids: [], byId: {} }), subscribe: () => () => {} },
    })
    ctx.plugin(ColonOnlyService, 'workspaces', { list: { getSnapshot: () => ({}), subscribe: () => () => {} } })
    ctx.plugin(ColonOnlyService, 'remote:pluginManager', pm)
    const fork = ctx.plugin(clientPlugin)
    await fork.ready
    await fork.dispose()
  })

  it('UsageRailView does not call onRailMounted while tab.visible is false (background-eager pre-mount)', () => {
    const controller = new UsageDockController()
    const onRailMountedSpy = vi.spyOn(controller, 'onRailMounted')
    const useSessions = useSessionsFromState({ ids: ['s1' as SessionId], byId: {} } as unknown as SessionListState)
    const useProjection = makeUseProjection(undefined)

    let visible = false
    const { rerender } = render(
      <UsageRailView
        sessionId={'s1' as SessionId}
        useSessions={useSessions}
        useProjection={useProjection}
        useTabInfo={() => ({ tab: { id: 'tab-1', title: 'Usage', visible } })}
        dockController={controller}
        t={t}
      />,
    )
    expect(onRailMountedSpy).not.toHaveBeenCalled()

    visible = true
    act(() => {
      rerender(
        <UsageRailView
          sessionId={'s1' as SessionId}
          useSessions={useSessions}
          useProjection={useProjection}
          useTabInfo={() => ({ tab: { id: 'tab-1', title: 'Usage', visible } })}
          dockController={controller}
          t={t}
        />,
      )
    })
    expect(onRailMountedSpy).toHaveBeenCalledTimes(1)
    expect(onRailMountedSpy).toHaveBeenCalledWith('s1')
    controller.dispose()
  })
})
