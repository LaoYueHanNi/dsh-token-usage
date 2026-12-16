// @vitest-environment jsdom
/**
 * Client-side budget UI and form tests:
 * 1. BudgetBar & OverviewBoard / TokenUsageSection mounting (hidden when unconfigured,
 *    ok/warn/exceeded/hard-block states, single vs dual period dividers, minimum
 *    positive bar fill, unready pricing placeholder, Adjust button callback, and
 *    empty-filter visibility).
 * 2. CostPill trigger micro-dot & expanded panel budget section (zero chrome on ok /
 *    unconfigured, warn amber dot, exceeded red dot + tint, panel rows & blocked note).
 * 3. CardForm & TokenUsageCard budget configuration (CNY/USD region switching with
 *    cross-currency preservation, empty clear vs 0 inherited override, 50-99 integer
 *    warnRatio validation, hardBlock save/discard, and budgetEquals read-back).
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatsProjection } from '@deepseek-ai/dsh-session-stats/client'
import type { SettingsScope, SettingsScopeSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import { BudgetBar, projectMonthlyBudget } from '../src/client/BudgetBar.tsx'
import { CostPill, type CostPillProps } from '../src/client/CostPill.tsx'
import { OverviewBoard } from '../src/client/OverviewBoard.tsx'
import { TokenUsageCard, type TokenUsageCardProps } from '../src/client/TokenUsageCard.tsx'
import { TokenUsageSection } from '../src/client/TokenUsageSection.tsx'
import { budgetEquals, CardForm, type CardState, type SectionValue } from '../src/client/card-form.ts'
import { clearUsageViewCache } from '../src/client/usage-view-cache.ts'
import { clearUiPrefsCache } from '../src/client/ui-prefs.ts'
import { zh } from '../src/client/locales.ts'
import type { BudgetSnapshot, UsageSummary } from '../src/wire.ts'
import { makeUseProjection, useSessionsFromState } from './test-kit.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => {
  const { cloneElement, useState: useReactState } = await import('react')
  return {
    IconChevronDownOutlineMedium: (props: { className?: string }) => <span className={props.className} />,
    IconWarningOutlineRegular: () => <span data-testid="icon-warning" />,
    Toast: ({ text, onDone }: { text: string; onDone?: () => void }) => (
      <div role="alert" onClick={onDone}>{text}</div>
    ),
    Tooltip: ({ label, disabled, children }: {
      label: string
      disabled?: boolean
      children: React.ReactElement<{ onMouseEnter?: () => void; onMouseLeave?: () => void }>
    }) => {
      const [visible, setVisible] = useReactState(false)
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

const t = ((key: string, params?: Record<string, unknown>): string => {
  const text = (zh as Record<string, string>)[key] ?? key
  return text.replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
}) as TranslateNS<'token-usage'>

const BASE_TOTALS = {
  requests: 5,
  inputTokens: 10_000,
  outputTokens: 4_000,
  cacheReadTokens: 20_000,
  cacheWriteTokens: 0,
}

function makeSummary(overrides: Partial<UsageSummary> = {}): UsageSummary {
  return {
    costState: 'ready',
    modelResolutions: [],
    dataDir: 'C:/data/token-usage',
    currency: 'CNY',
    usdExchangeRate: 7,
    total: BASE_TOTALS,
    totalCost: 12.34,
    unpricedModels: [],
    pricing: {},
    byDay: [{ day: '2026-12-06', totals: BASE_TOTALS, cost: 12.34 }],
    byHour: [],
    byModel: [{ model: 'deepseek-chat', totals: BASE_TOTALS, cost: 12.34 }],
    byProvider: [],
    rateRows: [],
    auxRows: [],
    bySession: [],
    aux: { total: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: 0, byKind: [] },
    web: { calls: 0, failures: 0, byTool: [] },
    recent: [],
    ...overrides,
  }
}

const LIVE_STATS: SessionStatsProjection = {
  turns: 1, steps: 2, llmMs: 500, toolMs: 0, ttftMs: 50, ttftSteps: 1, decodeMs: 200, decodeTokens: 100,
}

const SOLO_BY_ID: SessionListState['byId'] = {
  'session-1': { id: 'session-1', displayTitle: 'Main', parentId: undefined, blank: false, running: false, updatedAt: 1 },
}

function costPillProps(sessionId = 'session-1'): CostPillProps {
  return {
    sessionId,
    t,
    useProjection: makeUseProjection(LIVE_STATS),
    useSessions: useSessionsFromState({
      ids: Object.keys(SOLO_BY_ID),
      byId: SOLO_BY_ID,
      current: sessionId,
      phase: 'ready',
      subagentsByParent: {},
      jobsBySession: {},
      currentAddress: undefined,
    } as SessionListState),
  } as CostPillProps
}

class FakeScope {
  private listeners = new Set<() => void>()
  public readonly set = vi.fn(async (field: string, value: unknown) => {
    this.update((draft) => {
      draft.user = { ...draft.user, [field]: value }
      draft.value = { ...draft.value, [field]: value }
    })
  })
  public readonly unset = vi.fn(async (field: string) => {
    this.update((draft) => {
      if (draft.user === undefined) return
      const { [field]: _removed, ...rest } = draft.user
      draft.user = Object.keys(rest).length > 0 ? rest : undefined
      const { [field]: _cleared, ...restValue } = draft.value ?? {}
      draft.value = Object.keys(restValue).length > 0 ? restValue : {}
    })
  })
  constructor(private snapshot: SettingsScopeSnapshot<SectionValue>) {}
  getSnapshot(): SettingsScopeSnapshot<SectionValue> {
    return this.snapshot
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  publish(snapshot: SettingsScopeSnapshot<SectionValue>): void {
    this.snapshot = snapshot
    for (const listener of this.listeners) listener()
  }
  private update(mutate: (draft: SettingsScopeSnapshot<SectionValue>) => void): void {
    const next = { ...this.snapshot, user: this.snapshot.user === undefined ? undefined : { ...this.snapshot.user } }
    mutate(next)
    this.publish(next)
  }
}

function ready(layers: { value?: SectionValue; user?: SectionValue; base?: SectionValue }): SettingsScopeSnapshot<SectionValue> {
  return {
    status: 'ready',
    writable: true,
    value: layers.value ?? {},
    base: layers.base ?? {},
    user: layers.user,
    revision: 1,
    mode: 'host',
  }
}

function cardPropsOf(scope: FakeScope): TokenUsageCardProps {
  const form = new CardForm(scope as unknown as SettingsScope<SectionValue>)
  const store = form.bind()
  const actions = form.actions()
  function useSnapshot(select: (state: CardState) => CardState): CardState {
    const [state, setState] = useState(store.getSnapshot())
    useEffect(() => store.subscribe(() => { setState(store.getSnapshot()) }), [])
    return select(state)
  }
  return {
    t,
    useTokenUsageCard: useSnapshot,
    editField: actions.editField,
    editPinned: actions.editPinned,
    editSettingsSection: actions.editSettingsSection,
    editContextHealth: actions.editContextHealth,
    editAgentTool: actions.editAgentTool,
    editRequestPoolLimit: actions.editRequestPoolLimit,
    editBudgetLimit: actions.editBudgetLimit,
    editBudgetWarnPct: actions.editBudgetWarnPct,
    editBudgetHardBlock: actions.editBudgetHardBlock,
    clearField: actions.clearField,
    save: actions.save,
    discard: actions.discard,
    pickDirectory: async () => null,
  } as unknown as TokenUsageCardProps
}

afterEach(() => {
  cleanup()
  clearUsageViewCache()
  clearUiPrefsCache()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('BudgetBar', () => {
  it('renders nothing when budget is undefined or has empty periods', () => {
    const { container, rerender } = render(<BudgetBar budget={undefined} t={t} />)
    expect(container.firstElementChild).toBeNull()

    rerender(
      <BudgetBar
        budget={{
          currency: 'CNY',
          warnRatio: 0.8,
          hardBlock: false,
          costReady: true,
          periods: [],
          overall: null,
          blocked: false,
        }}
        t={t}
      />,
    )
    expect(container.firstElementChild).toBeNull()
  })

  it('renders single-period without divider and clamps tiny positive progress to 2%', () => {
    const { container } = render(
      <BudgetBar
        budget={{
          currency: 'USD',
          warnRatio: 0.8,
          hardBlock: false,
          costReady: true,
          periods: [
            { period: 'daily', key: '2026-12-06', limit: 100, spent: 0.25, ratio: 0.0025, level: 'ok' },
          ],
          overall: 'ok',
          blocked: false,
        }}
        t={t}
      />,
    )
    expect(screen.getByText('全局预算')).toBeTruthy()
    expect(screen.getByText('今日')).toBeTruthy()
    expect(screen.getByText('0.25 / 100$')).toBeTruthy()
    expect(screen.getByText('0%')).toBeTruthy()
    expect(container.querySelector('[class*="divider"]')).toBeNull()
    const fill = container.querySelector('[class*="fill"]') as HTMLElement
    expect(fill.style.width).toBe('2%')
    expect(screen.queryByRole('button', { name: '调整' })).toBeNull()
  })

  it('renders warn, exceeded, hard-block pill, dual-period divider, and Adjust callback', () => {
    const onOpenSettings = vi.fn()
    const { container } = render(
      <BudgetBar
        budget={{
          currency: 'CNY',
          warnRatio: 0.8,
          hardBlock: true,
          costReady: true,
          periods: [
            { period: 'daily', key: '2026-12-06', limit: 20, spent: 24.5, ratio: 1.225, level: 'exceeded' },
            { period: 'monthly', key: '2026-12', limit: 6000, spent: 164, ratio: 164 / 6000, level: 'warn' },
          ],
          overall: 'exceeded',
          blocked: true,
        }}
        onOpenSettings={onOpenSettings}
        t={t}
      />,
    )
    const bar = container.querySelector('[data-budget-bar]')!
    expect(bar.getAttribute('data-budget-overall')).toBe('exceeded')
    expect(container.querySelectorAll('[class*="divider"]')).toHaveLength(1)
    expect(screen.getByText('今日超支')).toBeTruthy()
    expect(screen.getByText('本月')).toBeTruthy()
    expect(screen.getByText('24.5 / 20￥')).toBeTruthy()
    expect(screen.getByText('123%')).toBeTruthy()
    expect(screen.getByText('164 / 6,000￥')).toBeTruthy()
    expect(screen.getByText('3%')).toBeTruthy()
    expect(screen.getByText('已暂停新对话')).toBeTruthy()
    const adjust = screen.getByRole('button', { name: '调整' })
    fireEvent.click(adjust)
    expect(onOpenSettings).toHaveBeenCalledTimes(1)
  })

  it('renders "— / 20￥" without fabricating 0% when pricing is unavailable', () => {
    const { container } = render(
      <BudgetBar
        budget={{
          currency: 'CNY',
          warnRatio: 0.8,
          hardBlock: true,
          costReady: false,
          periods: [
            { period: 'daily', key: '2026-12-06', limit: 20, spent: null, ratio: null, level: null },
          ],
          overall: null,
          blocked: false,
        }}
        t={t}
      />,
    )
    expect(screen.getByText('今日')).toBeTruthy()
    expect(screen.getByText('— / 20￥')).toBeTruthy()
    expect(screen.queryByText('0%')).toBeNull()
    expect(screen.queryByText('已暂停新对话')).toBeNull()
    const fill = container.querySelector('[class*="fill"]') as HTMLElement
    expect(fill.style.width).toBe('0%')
  })

  it('computes monthly linear projection and guards invalid boundaries', () => {
    // 15th of a 30-day month (June): 150 spent -> 300 projected.
    expect(projectMonthlyBudget(
      { period: 'monthly', key: '2026-06', limit: 500, spent: 150, ratio: 0.3, level: 'ok' },
      true,
      () => new Date(2026, 5, 15, 12, 0),
    )).toEqual({ projected: 300, overLimit: false })

    // Leap-year February (29 days): 1st day spent 10 -> 290 projected (> 200 limit).
    expect(projectMonthlyBudget(
      { period: 'monthly', key: '2024-02', limit: 200, spent: 10, ratio: 0.05, level: 'ok' },
      true,
      () => new Date(2024, 1, 1, 8, 0),
    )).toEqual({ projected: 290, overLimit: true })

    // Guards: daily period, cost unready, spent <= 0, limit <= 0, NaN/Infinity.
    expect(projectMonthlyBudget(
      { period: 'daily', key: '2026-06-15', limit: 50, spent: 10, ratio: 0.2, level: 'ok' },
      true,
      () => new Date(2026, 5, 15),
    )).toBeNull()
    expect(projectMonthlyBudget(
      { period: 'monthly', key: '2026-06', limit: 500, spent: 100, ratio: 0.2, level: 'ok' },
      false,
      () => new Date(2026, 5, 15),
    )).toBeNull()
    expect(projectMonthlyBudget(
      { period: 'monthly', key: '2026-06', limit: 500, spent: 0, ratio: 0, level: 'ok' },
      true,
      () => new Date(2026, 5, 15),
    )).toBeNull()
    expect(projectMonthlyBudget(
      { period: 'monthly', key: '2026-06', limit: 0, spent: 10, ratio: null, level: null },
      true,
      () => new Date(2026, 5, 15),
    )).toBeNull()
    expect(projectMonthlyBudget(
      { period: 'monthly', key: '2026-06', limit: 500, spent: Number.NaN, ratio: null, level: null },
      true,
      () => new Date(2026, 5, 15),
    )).toBeNull()
  })

  it('renders monthly projected spend and highlights over-limit projection', () => {
    const { rerender } = render(
      <BudgetBar
        budget={{
          currency: 'CNY',
          warnRatio: 0.8,
          hardBlock: false,
          costReady: true,
          periods: [
            { period: 'daily', key: '2026-06-15', limit: 50, spent: 10, ratio: 0.2, level: 'ok' },
            { period: 'monthly', key: '2026-06', limit: 500, spent: 150, ratio: 0.3, level: 'ok' },
          ],
          overall: 'ok',
          blocked: false,
        }}
        now={() => new Date(2026, 5, 15, 12, 0)}
        t={t}
      />,
    )
    const okNode = screen.getByText('预计 300￥')
    expect(okNode.getAttribute('data-budget-projected')).toBe('ok')

    rerender(
      <BudgetBar
        budget={{
          currency: 'USD',
          warnRatio: 0.8,
          hardBlock: false,
          costReady: true,
          periods: [
            { period: 'monthly', key: '2026-06', limit: 200, spent: 150, ratio: 0.75, level: 'ok' },
          ],
          overall: 'ok',
          blocked: false,
        }}
        now={() => new Date(2026, 5, 15, 12, 0)}
        t={t}
      />,
    )
    const overNode = screen.getByText('预计 300$')
    expect(overNode.getAttribute('data-budget-projected')).toBe('over')
  })

  it('mounts on OverviewBoard and on TokenUsageSection empty filter branch', async () => {
    const budget: BudgetSnapshot = {
      currency: 'CNY',
      warnRatio: 0.8,
      hardBlock: false,
      costReady: true,
      periods: [{ period: 'daily', key: '2026-12-06', limit: 20, spent: 16.4, ratio: 0.82, level: 'warn' }],
      overall: 'warn',
      blocked: false,
    }
    const onOpenSettings = vi.fn()
    const emptySummary = makeSummary({
      total: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, failures: 0 },
      totalCost: 0,
      byDay: [],
      byModel: [],
      budget,
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(emptySummary), { status: 200 })))

    render(<TokenUsageSection openPluginSettings={onOpenSettings} t={t} />)
    await waitFor(() => {
      expect(screen.getByText('16.4 / 20￥')).toBeTruthy()
      expect(screen.getByText(zh.empty)).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: '调整' }))
    expect(onOpenSettings).toHaveBeenCalledTimes(1)

    cleanup()
    const boardSettings = vi.fn()
    render(
      <OverviewBoard
        total={BASE_TOTALS}
        totalCost={12.34}
        costState="ready"
        byDay={[]}
        byHour={[]}
        from="2026-12-06"
        to="2026-12-06"
        onOverheadActivate={vi.fn()}
        view={{ symbol: '￥', rate: 1 }}
        budget={budget}
        onOpenSettings={boardSettings}
        t={t}
      />,
    )
    expect(screen.getByText('16.4 / 20￥')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '调整' }))
    expect(boardSettings).toHaveBeenCalledTimes(1)
  })
})

describe('CostPill budget presentation', () => {
  it('keeps trigger clean on ok and unconfigured, and toggles panel budget section accordingly', async () => {
    const okSummary = makeSummary({
      budget: {
        currency: 'CNY',
        warnRatio: 0.8,
        hardBlock: false,
        costReady: true,
        periods: [{ period: 'daily', key: '2026-12-06', limit: 50, spent: 10, ratio: 0.2, level: 'ok' }],
        overall: 'ok',
        blocked: false,
      },
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(okSummary), { status: 200 })))

    const { container } = render(<CostPill {...costPillProps('s-ok')} />)
    const trigger = await screen.findByRole('button')
    expect(container.querySelector('[data-budget-state]')).toBeNull()
    expect(trigger.className).not.toContain('pillExceeded')
    fireEvent.click(trigger)
    const panel = await screen.findByRole('dialog')
    const footer = panel.querySelector('[data-budget-panel]') as HTMLElement | null
    expect(footer).not.toBeNull()
    expect(panel.querySelector('[class*="budgetTrack"]')).toBeNull()
    expect(within(footer!).getByText('今日预算')).toBeTruthy()
    expect(within(footer!).getByText('10 / 50￥')).toBeTruthy()
    expect(within(footer!).getByText('20%')).toBeTruthy()

    cleanup()
    clearUsageViewCache()
    const noBudget = makeSummary({ budget: undefined })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(noBudget), { status: 200 })))
    const res2 = render(<CostPill {...costPillProps('s-none')} />)
    const trigger2 = await screen.findByRole('button')
    expect(res2.container.querySelector('[data-budget-state]')).toBeNull()
    fireEvent.click(trigger2)
    const panel2 = await screen.findByRole('dialog')
    expect(panel2.querySelector('[data-budget-panel]')).toBeNull()
  })

  it('shows warn amber dot and exceeded red dot + tint + blocked note', async () => {
    const warnSummary = makeSummary({
      budget: {
        currency: 'CNY',
        warnRatio: 0.8,
        hardBlock: false,
        costReady: true,
        periods: [{ period: 'daily', key: '2026-12-06', limit: 20, spent: 16.4, ratio: 0.82, level: 'warn' }],
        overall: 'warn',
        blocked: false,
      },
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(warnSummary), { status: 200 })))

    const { container } = render(<CostPill {...costPillProps('s-warn')} />)
    const warnBtn = await screen.findByRole('button')
    expect(container.querySelector('[data-budget-state="warn"]')).not.toBeNull()
    expect(warnBtn.getAttribute('aria-label')).toContain('预算预警')
    expect(warnBtn.getAttribute('title')).toContain('预算预警')
    expect(warnBtn.className).not.toContain('pillExceeded')

    cleanup()
    clearUsageViewCache()
    const exceededSummary = makeSummary({
      budget: {
        currency: 'CNY',
        warnRatio: 0.8,
        hardBlock: true,
        costReady: true,
        periods: [
          { period: 'daily', key: '2026-12-06', limit: 200, spent: 0, ratio: 0, level: 'ok' },
          { period: 'monthly', key: '2026-12', limit: 6000, spent: 55.6, ratio: 55.6 / 6000, level: 'exceeded' },
        ],
        overall: 'exceeded',
        blocked: true,
      },
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(exceededSummary), { status: 200 })))

    const res2 = render(<CostPill {...costPillProps('s-exceeded')} />)
    const exceededBtn = await screen.findByRole('button')
    expect(res2.container.querySelector('[data-budget-state="exceeded"]')).not.toBeNull()
    expect(exceededBtn.className).toContain('pillExceeded')
    expect(exceededBtn.getAttribute('aria-label')).toContain('预算已超支')
    expect(exceededBtn.getAttribute('title')).toContain('预算已超支')

    fireEvent.click(exceededBtn)
    const panel = await screen.findByRole('dialog')
    const footer = panel.querySelector('[data-budget-panel]') as HTMLElement
    expect(footer.querySelectorAll('[data-budget-period]')).toHaveLength(2)
    expect(within(footer).getByText('今日预算')).toBeTruthy()
    expect(within(footer).getByText('0 / 200￥')).toBeTruthy()
    expect(within(footer).getByText('0%')).toBeTruthy()
    expect(within(footer).getByText('本月预算')).toBeTruthy()
    expect(within(footer).getByText('55.6 / 6,000￥')).toBeTruthy()
    expect(within(footer).getByText('1%')).toBeTruthy()
    expect(within(footer).getByText('已开启超支保护，新对话请求已暂停')).toBeTruthy()
  })

  it('omits percentage in CostPill budget footer when pricing is unavailable', async () => {
    const unreadySummary = makeSummary({
      costState: 'pricing-unavailable',
      budget: {
        currency: 'CNY',
        warnRatio: 0.8,
        hardBlock: false,
        costReady: false,
        periods: [{ period: 'daily', key: '2026-12-06', limit: 200, spent: null, ratio: null, level: null }],
        overall: null,
        blocked: false,
      },
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(unreadySummary), { status: 200 })))

    render(<CostPill {...costPillProps('s-unready')} />)
    fireEvent.click(await screen.findByRole('button'))
    const panel = await screen.findByRole('dialog')
    const footer = panel.querySelector('[data-budget-panel]') as HTMLElement
    expect(within(footer).getByText('今日预算')).toBeTruthy()
    expect(within(footer).getByText('— / 200￥')).toBeTruthy()
    expect(within(footer).queryByText('%')).toBeNull()
  })
})

describe('CardForm & TokenUsageCard budget settings', () => {
  it('budgetEquals compares BudgetConfig deeply by fields regardless of object identity', () => {
    expect(budgetEquals(undefined, undefined)).toBe(true)
    expect(budgetEquals({ daily: { cny: 20, usd: 5 }, warnRatio: 0.85, hardBlock: true }, { daily: { usd: 5, cny: 20 }, warnRatio: 0.85, hardBlock: true })).toBe(true)
    expect(budgetEquals({ daily: { cny: 20 } }, { daily: { cny: 21 } })).toBe(false)
    expect(budgetEquals({ daily: { cny: 20 } }, undefined)).toBe(false)
  })

  it('switches displayed currency with pricingRegion while preserving the other currency values and drafts', async () => {
    const scope = new FakeScope(ready({
      value: { pricingRegion: 'domestic', budget: { daily: { cny: 20, usd: 5 }, monthly: { usd: 60 }, warnRatio: 0.85, hardBlock: false } },
      user: { pricingRegion: 'domestic', budget: { daily: { cny: 20, usd: 5 }, monthly: { usd: 60 }, warnRatio: 0.85, hardBlock: false } },
    }))
    render(<TokenUsageCard {...cardPropsOf(scope)} view="page" />)

    const region = screen.getByLabelText('定价区域') as HTMLSelectElement
    const dailyInput = () => screen.getByLabelText(/每日上限/) as HTMLInputElement
    const monthlyInput = () => screen.getByLabelText(/每月上限/) as HTMLInputElement
    const warnInput = screen.getByLabelText('预警阈值') as HTMLInputElement
    const hardBlockCheck = screen.getByLabelText('超支后暂停新对话') as HTMLInputElement

    expect(dailyInput().value).toBe('20')
    expect(monthlyInput().value).toBe('')
    expect(warnInput.value).toBe('85')
    expect(hardBlockCheck.checked).toBe(false)

    // Edit CNY daily limit and stage hardBlock, then switch to overseas (USD)
    fireEvent.change(dailyInput(), { target: { value: '35' } })
    fireEvent.click(hardBlockCheck)
    fireEvent.change(region, { target: { value: 'overseas' } })

    expect(dailyInput().value).toBe('5')
    expect(monthlyInput().value).toBe('60')
    const budgetTitle = screen.getByText(t('card.budget.title'))
    const budgetCurrencyHint = budgetTitle.parentElement?.querySelector('[role="note"]')
    expect(budgetCurrencyHint).not.toBeNull()
    fireEvent.mouseEnter(budgetCurrencyHint!)
    expect(screen.getByRole('tooltip').textContent).toBe(t('card.budget.currencyUsd'))
    fireEvent.mouseLeave(budgetCurrencyHint!)

    // Edit USD monthly limit, then switch back to domestic to confirm CNY draft is still intact
    fireEvent.change(monthlyInput(), { target: { value: '80' } })
    fireEvent.change(region, { target: { value: 'domestic' } })
    expect(dailyInput().value).toBe('35')

    // Save writes merged budget keeping untouched USD daily=5 and both edits
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => {
      expect(scope.set).toHaveBeenCalledWith('budget', {
        daily: { cny: 35, usd: 5 },
        monthly: { usd: 80 },
        warnRatio: 0.85,
        hardBlock: true,
      })
      expect(screen.queryByText(t('card.unsaved'))).toBeNull()
    })
  })

  it('writes 0 override when clearing an inherited positive limit and unsets when all user fields clear', async () => {
    const inheritedScope = new FakeScope(ready({
      base: { budget: { daily: { cny: 20 }, warnRatio: 0.9, hardBlock: true } },
      value: { budget: { daily: { cny: 20 }, warnRatio: 0.9, hardBlock: true } },
      user: undefined,
    }))
    render(<TokenUsageCard {...cardPropsOf(inheritedScope)} view="page" />)

    fireEvent.change(screen.getByLabelText(/每日上限/), { target: { value: '' } })
    fireEvent.change(screen.getByLabelText('预警阈值'), { target: { value: '' } })
    fireEvent.click(screen.getByLabelText('超支后暂停新对话'))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => {
      expect(inheritedScope.set).toHaveBeenCalledWith('budget', {
        daily: { cny: 0 },
        warnRatio: 0.8,
        hardBlock: false,
      })
    })

    cleanup()
    const userOnlyScope = new FakeScope(ready({
      value: { budget: { daily: { cny: 20 } } },
      user: { budget: { daily: { cny: 20 } } },
    }))
    render(<TokenUsageCard {...cardPropsOf(userOnlyScope)} view="page" />)
    fireEvent.change(screen.getByLabelText(/每日上限/), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => {
      expect(userOnlyScope.unset).toHaveBeenCalledWith('budget')
    })
  })

  it('validates limits and 50-99 integer warnRatio, gates save without blocking pricing sync, and supports discard', () => {
    render(<TokenUsageCard {...cardPropsOf(new FakeScope(ready({})))} view="page" />)

    const daily = screen.getByLabelText(/每日上限/) as HTMLInputElement
    const warn = screen.getByLabelText('预警阈值') as HTMLInputElement
    const saveBtn = () => screen.getByRole('button', { name: '保存' }) as HTMLButtonElement
    const syncBtn = () => screen.getByRole('button', { name: '同步定价表' }) as HTMLButtonElement

    fireEvent.change(daily, { target: { value: '-5' } })
    expect(screen.getByRole('alert').textContent).toBe(t('card.budget.limitInvalid'))
    expect(saveBtn().disabled).toBe(true)
    expect(syncBtn().disabled).toBe(false)

    fireEvent.change(daily, { target: { value: '25' } })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(saveBtn().disabled).toBe(false)

    for (const bad of ['49', '100', '80.5', 'abc']) {
      fireEvent.change(warn, { target: { value: bad } })
      expect(screen.getByRole('alert').textContent).toBe(t('card.budget.warnInvalid', { min: '50', max: '99' }))
      expect(saveBtn().disabled).toBe(true)
    }

    fireEvent.change(warn, { target: { value: '50' } })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(saveBtn().disabled).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: '放弃' }))
    expect(daily.value).toBe('')
    expect(warn.value).toBe('')
    expect(screen.queryByText(t('card.unsaved'))).toBeNull()
  })

  it('keeps drafts and flags failed when budget read-back does not match via budgetEquals', async () => {
    const scope = new FakeScope(ready({}))
    // Simulate a host refusal / partial write that fails budgetEquals read-back
    scope.set.mockImplementation(async () => {})
    const form = new CardForm(scope as unknown as SettingsScope<SectionValue>)
    const store = form.bind()
    form.actions().editBudgetLimit('daily', 'CNY', '40')
    form.actions().save()

    await waitFor(() => {
      expect(store.getSnapshot().failed).toBe(true)
      expect(store.getSnapshot().dirty).toBe(true)
      expect(store.getSnapshot().budget.dailyText).toBe('40')
    })
  })
})
