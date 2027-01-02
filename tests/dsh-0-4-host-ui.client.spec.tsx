// @vitest-environment jsdom
/**
 * DSH 0.4 host integration loop (frontend):
 * 1. `ctx.conversation.blocks` budget hard-block locking via `ComposerBudgetBlocker`
 *    (locks on global/provider hard-block, lifts immediately on switching to an
 *    excluded/free provider or disabling hard-block, cleans up on session switch
 *    and dispose, and degrades silently on 0.3 hosts without `conversation.blocks`);
 * 2. `ConvViewOwnerProps.inspectRequest(turn, step)` direct jump to Trajectory
 *    from both the latest request card and history rows (omitted for aux/compaction,
 *    drilled subagents, missing coordinates, or legacy hosts);
 * 3. `UiWorkspace.openSession(SubagentAddress)` + `ctx.sessions.subagentAddress(id)`
 *    direct jump button on local subagent rows (silently absent for external rows
 *    or legacy hosts without the API);
 * 4. Request pool diagnostic fields (`providerRequestId`, `providerTraceId`,
 *    `httpStatus`, `providerRetryAfterMs`, `truncated` / `finishMaxTokens`)
 *    with compact on-demand strip and one-click clipboard copy.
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

import {
  ComposerBudgetBlocker,
  type ComposerBlocksLike,
} from '../src/client/composer-budget-blocker.ts'
import { RequestPoolSections } from '../src/client/RequestPool.tsx'
import { UsageView } from '../src/client/UsageView.tsx'
import { clearUsageViewCache } from '../src/client/usage-view-cache.ts'
import { zh } from '../src/client/locales.ts'
import * as clientPlugin from '../src/client/index.ts'
import type {
  AlertsStatsPayload,
  BudgetConfig,
  BudgetSnapshot,
  RequestDetailView,
  SessionDetailStatsPayload,
  SessionRequestDetails,
} from '../src/wire.ts'
import { makeUseProjection, useSessionsFromState } from './test-kit.ts'

const t = ((key: string, params?: Record<string, unknown>): string => {
  const text = (zh as Record<string, string>)[key] ?? key
  return text.replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
}) as TranslateNS<'token-usage'>

async function provideClientService(ctx: Context, name: string, impl: Record<string, unknown> = {}): Promise<void> {
  class InlineClientService extends Service {
    constructor(c: Context) {
      super(c, name)
      Object.assign(this, impl)
    }
  }
  await ctx.plugin(InlineClientService)
}

function makeBudgetSnapshot(overrides: Partial<BudgetSnapshot> = {}): BudgetSnapshot {
  return {
    currency: 'CNY',
    warnRatio: 0.8,
    hardBlock: true,
    costReady: true,
    periods: [{
      period: 'daily',
      key: '2027-01-02',
      limit: 10,
      spent: 12,
      ratio: 1.2,
      level: 'exceeded',
    }],
    overall: 'exceeded',
    blocked: true,
    ...overrides,
  }
}

function makeDetail(overrides: Partial<RequestDetailView> = {}): RequestDetailView {
  return {
    id: 'req-1',
    durableRequestId: 'req-1',
    sessionId: 's1',
    state: 'completed',
    kind: 'request',
    requestedModel: 'deepseek-chat',
    orderAt: 1_700_000_000_000,
    orderBasis: 'start',
    startedAt: 1_700_000_000_000,
    settledAt: 1_700_000_002_000,
    inputTokens: 1_000,
    outputTokens: 200,
    cacheReadTokens: 800,
    latencyMs: 2_000,
    firstTokenLatencyMs: 300,
    speed: 118,
    cost: 0.01,
    pricingStatus: 'priced',
    cache: { eligibility: 'eligible', band: 'normal', rate: 0.8 },
    ...overrides,
  }
}

beforeEach(() => {
  clearUsageViewCache()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('DSH 0.4 ctx.conversation.blocks budget hard-block locking', () => {
  it('locks composer on global/provider hard-block, unlocks immediately on excluded/free provider, session switch, and dispose', () => {
    const blocksSet = vi.fn()
    const blocks: ComposerBlocksLike = { set: blocksSet }
    let activeSessionId: string | undefined = 's1'
    const selectionBySession = new Map<string, { provider?: string; model?: string }>([
      ['s1', { provider: 'deepseek-official', model: 'deepseek-chat' }],
      ['s2', { provider: 'free-local', model: 'llama' }],
    ])
    let excludedProviders: string[] = ['free-local']
    let liveBudgetConfig: BudgetConfig | undefined = {
      daily: { cny: 10 },
      hardBlock: true,
    }
    const sessionListeners = new Set<() => void>()
    const modelListeners = new Map<string, Set<() => void>>()

    const blocker = new ComposerBudgetBlocker({
      getBudgetConfig: () => ({ hasRef: true, value: liveBudgetConfig }),
      getExcludedProviders: () => excludedProviders,
      getCurrency: () => 'CNY',
      getActiveSessionId: () => activeSessionId,
      getModelSelection: sid => selectionBySession.get(sid),
      subscribeSessionChanges: (cb) => {
        sessionListeners.add(cb)
        return () => { sessionListeners.delete(cb) }
      },
      subscribeModelSelection: (sid, cb) => {
        const set = modelListeners.get(sid) ?? new Set<() => void>()
        set.add(cb)
        modelListeners.set(sid, set)
        return () => { set.delete(cb) }
      },
      formatReason: info => (info.scope === 'provider'
        ? `BLOCKED:${info.providerDisplayName ?? info.provider}`
        : 'BLOCKED:GLOBAL'),
      now: () => Date.UTC(2027, 0, 2, 12, 0, 0),
    })

    blocker.start()
    blocker.setBlocks(blocks)

    // Ingest exceeded hard-block budget payload -> locks s1.
    const alertsPayload: AlertsStatsPayload = {
      scope: 'alerts',
      currency: 'CNY',
      usdExchangeRate: 7,
      budget: makeBudgetSnapshot(),
      peakSchedules: [],
    }
    blocker.ingestStatsPayload(alertsPayload)
    expect(blocksSet).toHaveBeenLastCalledWith('s1', { reason: 'BLOCKED:GLOBAL' })

    // Switch s1's model selector to a cost-excluded (free) provider -> unlocks immediately.
    selectionBySession.set('s1', { provider: 'free-local', model: 'llama' })
    for (const cb of modelListeners.get('s1') ?? []) cb()
    expect(blocksSet).toHaveBeenLastCalledWith('s1', undefined)

    // Switch back to paid provider -> re-locks immediately.
    selectionBySession.set('s1', { provider: 'deepseek-official', model: 'deepseek-chat' })
    for (const cb of modelListeners.get('s1') ?? []) cb()
    expect(blocksSet).toHaveBeenLastCalledWith('s1', { reason: 'BLOCKED:GLOBAL' })

    // Switch active session to s2 (on free-local) -> clears s1 block and leaves s2 unlocked.
    activeSessionId = 's2'
    for (const cb of sessionListeners) cb()
    expect(blocksSet).toHaveBeenCalledWith('s1', undefined)
    expect(blocksSet).not.toHaveBeenCalledWith('s2', expect.objectContaining({ reason: expect.any(String) }))

    // Switch back to s1, then disable hardBlock in live config -> unlocks immediately without network wait.
    activeSessionId = 's1'
    for (const cb of sessionListeners) cb()
    expect(blocksSet).toHaveBeenLastCalledWith('s1', { reason: 'BLOCKED:GLOBAL' })

    liveBudgetConfig = { daily: { cny: 10 }, hardBlock: false }
    blocker.onConfigChanged()
    expect(blocksSet).toHaveBeenLastCalledWith('s1', undefined)

    // Re-enable per-provider hard-block only -> locks only that provider, lifts when switched away.
    liveBudgetConfig = {
      hardBlock: false,
      providers: {
        'deepseek-official': { daily: { cny: 5 }, hardBlock: true },
      },
    }
    blocker.ingestStatsPayload({
      ...alertsPayload,
      budget: makeBudgetSnapshot({
        hardBlock: false,
        blocked: false,
        periods: [],
        overall: null,
        providers: [{
          provider: 'deepseek-official',
          displayName: 'DeepSeek',
          warnRatio: 0.8,
          hardBlock: true,
          excludedFromCost: false,
          periods: [{ period: 'daily', key: '2027-01-02', limit: 5, spent: 6, ratio: 1.2, level: 'exceeded' }],
          overall: 'exceeded',
          blocked: true,
        }],
      }),
    })
    expect(blocksSet).toHaveBeenLastCalledWith('s1', { reason: 'BLOCKED:DeepSeek' })

    // Disposing blocker cleans up active lock.
    blocker.dispose()
    expect(blocksSet).toHaveBeenLastCalledWith('s1', undefined)
  })

  it('client plugin degrades silently on 0.3 hosts without conversation.blocks and wires openSession(SubagentAddress) when present', async () => {
    const capturedViews: Array<{ inject?: (sid: SessionId) => Record<string, unknown> }> = []
    const openSessionSpy = vi.fn()
    const fakeAddress = { kind: 'subagent', parentId: 's1', subagentId: 'sub-1' }

    const ctx = new Context()
    await provideClientService(ctx, 'slots', {
      inject: (_name: string, cb: () => () => void) => cb(),
      register: (def: { name?: string; inject?: (sid: SessionId) => Record<string, unknown> }) => {
        if (def.name === 'conversation.view') capturedViews.push(def)
        return () => {}
      },
    })
    await provideClientService(ctx, 'locale', {
      register: () => () => {},
      bind: () => (k: string) => k,
    })
    await provideClientService(ctx, 'connection', {})
    await provideClientService(ctx, 'remote', {})
    await provideClientService(ctx, 'uiWorkspace', { openSession: openSessionSpy })
    await provideClientService(ctx, 'sessions', {
      list: { getSnapshot: () => ({ ids: ['s1'], byId: {} }), subscribe: () => () => {} },
      subagentAddress: (id: string) => (id === 'sub-1' ? fakeAddress : undefined),
    })
    await provideClientService(ctx, 'workspaces', {
      list: { getSnapshot: () => ({ items: [] }), subscribe: () => () => {} },
    })
    // Intentionally omit `conversation` service (simulating legacy 0.3 host without `conversation.blocks`).
    const fork = ctx.plugin(clientPlugin)
    await fork.ready

    expect(capturedViews).toHaveLength(1)
    const injected = capturedViews[0]!.inject!('s1' as SessionId) as {
      canOpenSubagent: (id: string) => boolean
      onOpenSubagent: (id: string) => void
    }
    expect(injected.canOpenSubagent('sub-1')).toBe(true)
    expect(injected.canOpenSubagent('unknown-sub')).toBe(false)
    injected.onOpenSubagent('sub-1')
    expect(openSessionSpy).toHaveBeenCalledWith(fakeAddress)

    await fork.dispose()
  })

  it('client plugin wires ctx.conversation.blocks end-to-end and clears lock on dispose', async () => {
    const blocksSet = vi.fn()
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        scope: 'alerts',
        currency: 'CNY',
        usdExchangeRate: 7,
        budget: makeBudgetSnapshot(),
        peakSchedules: [],
      }),
    })))

    const budgetConfig: BudgetConfig = { daily: { cny: 10 }, hardBlock: true }
    const ctx = new Context()
    await provideClientService(ctx, 'slots', {
      inject: () => () => {},
      register: () => () => {},
    })
    await provideClientService(ctx, 'locale', {
      register: () => () => {},
      bind: () => (k: string) => k,
    })
    await provideClientService(ctx, 'connection', {})
    await provideClientService(ctx, 'remote', {})
    await provideClientService(ctx, 'uiWorkspace', {})
    await provideClientService(ctx, 'sessions', {
      list: {
        getSnapshot: () => ({
          ids: ['s1'],
          byId: { s1: { id: 's1', retainedBy: { mainView: 1 } } },
        }),
        subscribe: () => () => {},
      },
    })
    await provideClientService(ctx, 'workspaces', {
      list: { getSnapshot: () => ({ items: [] }), subscribe: () => () => {} },
    })
    await provideClientService(ctx, 'conversation', {
      blocks: { set: blocksSet },
    })

    const fork = ctx.plugin(clientPlugin, {
      budget: { get: () => budgetConfig, subscribe: () => () => {} },
      pricingRegion: { get: () => 'domestic', subscribe: () => () => {} },
    } as never)
    await fork.ready

    await waitFor(() => {
      expect(blocksSet).toHaveBeenCalledWith('s1', expect.objectContaining({ reason: expect.any(String) }))
    })

    await fork.dispose()
    expect(blocksSet).toHaveBeenLastCalledWith('s1', undefined)
  })
})

describe('DSH 0.4 RequestPool inspectRequest & diagnostic fields UI', () => {
  it('renders inspectRequest buttons on addressable rows, hides them on aux/compaction/legacy hosts, and copies requestId/traceId', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    const onInspectRequest = vi.fn()
    const details: SessionRequestDetails = {
      items: [
        makeDetail({
          id: 'latest-1',
          turn: 3,
          step: 1,
          providerRequestId: 'req-latest-abc',
          providerTraceId: 'trace-latest-xyz',
          truncated: true,
          finishMaxTokens: 4096,
        }),
        makeDetail({
          id: 'hist-fail',
          state: 'failed',
          kind: 'failure',
          turn: 2,
          step: 0,
          failureCode: 'RATE_LIMIT',
          httpStatus: 429,
          providerRetryAfterMs: 12_000,
          providerRequestId: 'req-fail-1',
          providerTraceId: 'trace-fail-1',
          pricingStatus: 'unknown',
          cost: undefined,
        }),
        makeDetail({
          id: 'hist-aux',
          kind: 'aux',
          auxKind: 'session-title',
          turn: 1,
          step: 0,
        }),
      ],
      limit: 20,
      asOf: 1_700_000_005_000,
      activeCount: 0,
      liveCapability: 'lifecycle',
    }

    const { container, rerender } = render(
      <RequestPoolSections
        details={details}
        focusId="s1"
        view={{ symbol: '¥', rate: 1 }}
        onInspectRequest={onInspectRequest}
        t={t}
      />,
    )

    // Latest card & history failure row expose inspectRequest buttons; aux row does not.
    const latestInspect = container.querySelector('[data-inspect-request="3:1"]') as HTMLButtonElement | null
    const failInspect = container.querySelector('[data-inspect-request="2:0"]') as HTMLButtonElement | null
    const auxInspect = container.querySelector('[data-inspect-request="1:0"]')
    expect(latestInspect).not.toBeNull()
    expect(failInspect).not.toBeNull()
    expect(auxInspect).toBeNull()

    fireEvent.click(latestInspect!)
    fireEvent.click(failInspect!)
    expect(onInspectRequest).toHaveBeenNthCalledWith(1, 3, 1)
    expect(onInspectRequest).toHaveBeenNthCalledWith(2, 2, 0)

    // Truncated tag renders for max-tokens response.
    expect(container.querySelector('[data-truncated-tag="true"]')).not.toBeNull()

    // Diagnostics strip is hidden by default (compact UI) and expands on clicking ID toggle.
    expect(container.querySelector('[data-request-diagnostics="latest-1"]')).toBeNull()
    const diagToggle = container.querySelector('[data-diag-toggle="latest-1"]') as HTMLButtonElement
    fireEvent.click(diagToggle)

    const diagStrip = container.querySelector('[data-request-diagnostics="latest-1"]')
    expect(diagStrip).not.toBeNull()
    expect(diagStrip?.textContent).toContain('req-latest-abc')
    expect(diagStrip?.textContent).toContain('trace-latest-xyz')

    // One-click copy for Request ID and Trace ID.
    const copyReqBtn = diagStrip!.querySelector('[data-diag-copy="requestId"]') as HTMLButtonElement
    const copyTraceBtn = diagStrip!.querySelector('[data-diag-copy="traceId"]') as HTMLButtonElement
    fireEvent.click(copyReqBtn)
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('req-latest-abc'))
    await waitFor(() => expect(copyReqBtn.textContent).toBe('已复制'))

    fireEvent.click(copyTraceBtn)
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('trace-latest-xyz'))

    // Expand failed row diagnostics to verify HTTP status & Retry-After rendering.
    const failDiagToggle = container.querySelector('[data-diag-toggle="hist-fail"]') as HTMLButtonElement
    fireEvent.click(failDiagToggle)
    const failDiag = container.querySelector('[data-request-diagnostics="hist-fail"]')
    expect(failDiag?.textContent).toContain('429')
    expect(failDiag?.textContent).toContain('12s')

    // Legacy host (onInspectRequest omitted): inspect buttons disappear cleanly.
    rerender(
      <RequestPoolSections
        details={details}
        focusId="s1"
        view={{ symbol: '¥', rate: 1 }}
        t={t}
      />,
    )
    expect(container.querySelector('[data-inspect-request]')).toBeNull()
  })
})

describe('DSH 0.4 UsageView subagent direct jump & inspectRequest wiring', () => {
  const sessionSummary: SessionDetailStatsPayload = {
    scope: 'session',
    sessionIds: ['s1'],
    dataDir: '/tmp/token-usage',
    currency: 'CNY',
    usdExchangeRate: 7,
    total: { requests: 1, inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 800, cacheWriteTokens: 0 },
    totalCost: 0.01,
    unpricedModels: [],
    pricing: {},
    byModel: [{ model: 'deepseek-chat', totals: { requests: 1, inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 800, cacheWriteTokens: 0 }, cost: 0.01 }],
    requestSeries: [],
    requestDetails: {
      items: [makeDetail({ id: 'm1', turn: 1, step: 0 })],
      limit: 20,
      asOf: 1_700_000_005_000,
      activeCount: 0,
      liveCapability: 'lifecycle',
    },
    subagents: {
      children: [
        { id: 'sub-local', name: 'researcher', label: 'Inspect code', mode: 'continuable' },
        { id: 'sub-ext', name: 'remote-worker', label: 'External job', mode: 'external' },
      ],
    },
    children: {
      'sub-local': {
        total: { requests: 1, inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
        totalCost: 0.005,
        costState: 'ready',
      },
    },
  }

  it('shows subagent direct-open button only for local addressable subagents and hides it on legacy hosts', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => sessionSummary,
    })))

    const useSessions = useSessionsFromState({
      ids: ['s1' as SessionId, 'sub-local' as SessionId],
      byId: {
        s1: { id: 's1' as SessionId, displayTitle: 'Main' },
        'sub-local': { id: 'sub-local' as SessionId, parentId: 's1' as SessionId, origin: 'subagent', displayTitle: 'Sub' },
      },
    } as unknown as SessionListState)
    const useProjection = makeUseProjection(undefined)
    const onOpenSubagent = vi.fn()
    const inspectRequest = vi.fn()

    const { container, rerender } = render(
      <UsageView
        sessionId={'s1' as SessionId}
        useSessions={useSessions}
        useProjection={useProjection}
        inspectRequest={inspectRequest}
        canOpenSubagent={id => id === 'sub-local'}
        onOpenSubagent={onOpenSubagent}
        t={t}
      />,
    )

    await waitFor(() => {
      expect(container.querySelector('[data-open-subagent="sub-local"]')).not.toBeNull()
    })
    // External subagent never shows a direct-open button.
    expect(container.querySelector('[data-open-subagent="sub-ext"]')).toBeNull()

    fireEvent.click(container.querySelector('[data-open-subagent="sub-local"]')!)
    expect(onOpenSubagent).toHaveBeenCalledWith('sub-local')

    // inspectRequest is also wired through UsageView into RequestPoolSections.
    const inspectBtn = container.querySelector('[data-inspect-request="1:0"]')
    expect(inspectBtn).not.toBeNull()
    fireEvent.click(inspectBtn!)
    expect(inspectRequest).toHaveBeenCalledWith(1, 0)

    // Legacy host without canOpenSubagent / onOpenSubagent / inspectRequest: buttons silently absent.
    await act(async () => {
      rerender(
        <UsageView
          sessionId={'s1' as SessionId}
          useSessions={useSessions}
          useProjection={useProjection}
          t={t}
        />,
      )
    })
    expect(container.querySelector('[data-open-subagent]')).toBeNull()
    expect(container.querySelector('[data-inspect-request]')).toBeNull()
    expect(screen.getByText('Inspect code')).not.toBeNull()
  })
})
