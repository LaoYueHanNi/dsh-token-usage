// @vitest-environment jsdom
/**
 * Client UI tests for single-session context health enhancements (Step 1):
 * 1. Preserves original 6 KPI cards & 4-bucket billing strip with zero intrusion;
 * 2. Places the standalone ContextHealthCard directly below the live request pool;
 * 3. Renders top-toolbar health pill with smooth scroll + auto-expand axes;
 * 4. Renders expandable Compaction ROI + working-set page-fault audit badge in RequestPool;
 * 5. Handles unpriced degradation, cold/empty session state, and tree-scope main-session note;
 * 6. R2-b: 5-bucket main bar with legacy 4-bucket fallback, latest static-base shift banner,
 *    and the two-column second-level composition breakdown panel.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatsProjection } from '@deepseek-ai/dsh-session-stats/client'
import { UsageView } from '../src/client/UsageView.tsx'
import { clearUsageViewCache } from '../src/client/usage-view-cache.ts'
import { CONTEXT_HEALTH_SECTION_ID, ContextHealthCard, formatHealthAmount, shouldOfferManualCompact } from '../src/client/ContextHealthCard.tsx'
import { en, zh } from '../src/client/locales.ts'
import type {
  ContextCompositionBreakdown,
  ContextStaticShift,
  HealthLevel,
  SessionContextHealthSnapshot,
  SessionRequestDetails,
  UsageSummary,
} from '../src/wire.ts'
import { makeUseProjection, useSessionsFromState } from './test-kit.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => {
  const { cloneElement, useState } = await import('react')
  return {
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

const COMMON_ZH: Record<string, string> = {
  loading: '加载中…',
  retry: '重试',
}

const t = ((key: string, params?: Record<string, unknown>): string => {
  const text = (zh as Record<string, string>)[key] ?? COMMON_ZH[key] ?? key
  return text.replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
}) as TranslateNS<'token-usage'>

const LIVE_STATS: SessionStatsProjection = {
  turns: 5, steps: 8, llmMs: 10_000, toolMs: 500, ttftMs: 1_200, ttftSteps: 4, decodeMs: 6_000, decodeTokens: 3_600,
}

const SESSION_STATE = {
  ids: ['root', 'child'],
  byId: {
    root: { id: 'root', displayTitle: 'Main Session', parentId: undefined, blank: false, running: false, updatedAt: 10 },
    child: { id: 'child', displayTitle: 'Subagent', parentId: 'root', origin: 'subagent', blank: false, running: false, updatedAt: 11 },
  },
  current: 'root',
  phase: 'ready',
  subagentsByParent: {},
  jobsBySession: {},
  currentAddress: undefined,
} as SessionListState

const WARN_HEALTH: SessionContextHealthSnapshot = {
  sessionId: 'root',
  computedAt: 1_700_000_000_000,
  lastSeq: 40,
  isStreamingStale: false,
  currency: 'CNY',
  pricingReliable: true,
  level: 'warn',
  materialityGateApplied: false,
  triggerReason: 'axis-rot',
  composition: {
    source: 'official-projection',
    contextWindow: 1_048_576,
    activeTokens: 168_400,
    compactionTriggerTokens: 800_000,
    compactionHeadroomTokens: 65_536,
    outputReserveTokens: 186_000,
    buckets: {
      systemAndToolsDefTokens: 14_600,
      conversationAndInjectedTokens: 35_800,
      activeReasoningTokens: 6_400,
      toolCallsAndResultsTokens: 111_600,
    },
  },
  avoidableWaste: {
    total: 0.61,
    shareOfSessionCost: 0.215,
    cacheWasteCost: 0.03,
    staleDragCost: 0.56,
    failedRetryCost: 0.02,
  },
  economics: {
    turnFloorCost: 0.042,
    tokensToTrigger: 631_600,
    estimatedTurnsToTrigger: 28,
    breakEvenTurns: 6,
    breakEvenBreakdown: {
      estimatedPostTokens: 48_000,
      estimatedCapex: 0.118,
      estimatedSavingPerTurn: 0.022,
      retainRatioSource: 'default-basic',
    },
  },
  axes: {
    locality: {
      level: 'ok',
      steadyTurnCount: 16,
      recentAvgPrefixRetention: 0.962,
      cacheWasteCost: 0.03,
    },
    rot: {
      level: 'warn',
      graceTurnsTau: 3,
      staleCount: 4,
      staleTokens: 89_700,
      rotRatio: 0.533,
      staleTaxRatio: 0.197,
      staleDragCost: 0.56,
      topStaleItems: [
        { callId: 'call-read-1', seq: 12, toolName: 'read_file', targetSummary: 'src/client/dashboard.tsx', estimatedTokens: 42_100, stayedTurns: 14, overAgeTurns: 8, dragCost: 0.31 },
        { callId: 'call-bash-2', seq: 18, toolName: 'bash', targetSummary: 'pnpm test --run', estimatedTokens: 28_400, stayedTurns: 11, overAgeTurns: 5, dragCost: 0.16 },
        { callId: 'call-grep-3', seq: 22, toolName: 'grep', targetSummary: 'packages/compaction', estimatedTokens: 12_200, stayedTurns: 9, overAgeTurns: 4, dragCost: 0.06 },
        { callId: 'call-read-4', seq: 25, toolName: 'read_file', targetSummary: 'src/fourth-item.ts', estimatedTokens: 7_000, stayedTurns: 8, overAgeTurns: 3, dragCost: 0.03 },
      ],
    },
    pressure: {
      level: 'ok',
      effectivePressure: 0.211,
      latestCompactionPageFaults: 0,
    },
  },
  compactionRois: [
    {
      attemptId: 'compaction:root:15',
      beforePromptTokens: 210_400,
      afterPromptTokens: 68_100,
      droppedTokens: 142_300,
      subsequentTurns: 18,
      compactionCallCost: 0.13,
      netSavings: 1.84,
      workingSetPageFaultFiles: [],
      cacheReadUnitPricePerM: 0.77,
    },
  ],
}

const REQUEST_DETAILS: SessionRequestDetails = {
  limit: 20,
  asOf: 1_700_000_050_000,
  activeCount: 0,
  liveCapability: 'lifecycle',
  items: [
    {
      id: 'req-latest',
      durableRequestId: 'req-latest',
      sessionId: 'root',
      state: 'completed',
      kind: 'request',
      requestedModel: 'deepseek-chat',
      orderAt: 1_700_000_040_000,
      orderBasis: 'record',
      recordTime: 1_700_000_040_000,
      inputTokens: 8_000,
      outputTokens: 600,
      cacheReadTokens: 160_400,
      cost: 0.044,
      pricingStatus: 'priced',
      cache: { rate: 0.952, eligibility: 'eligible', band: 'normal' },
    },
    {
      id: 'compaction:root:15',
      durableRequestId: 'compaction:root:15',
      sessionId: 'root',
      state: 'completed',
      kind: 'compaction',
      requestedModel: 'deepseek-chat',
      orderAt: 1_700_000_010_000,
      orderBasis: 'record',
      recordTime: 1_700_000_010_000,
      inputTokens: 50_000,
      outputTokens: 2_000,
      cacheReadTokens: 160_000,
      cost: 0.13,
      pricingStatus: 'priced',
      cache: { eligibility: 'ineligible', band: 'excluded', reason: 'compaction' },
    },
  ],
}

function makeSummary(overrides: Partial<UsageSummary> = {}): UsageSummary {
  return {
    dataDir: 'C:/data/token-usage',
    costState: 'ready',
    modelResolutions: [],
    currency: 'CNY',
    usdExchangeRate: 7,
    total: {
      requests: 20,
      inputTokens: 247_000,
      outputTokens: 206_000,
      cacheReadTokens: 3_210_000,
      cacheWriteTokens: 453_000,
    },
    totalCost: 2.84,
    unpricedModels: [],
    pricing: {},
    byDay: [],
    byHour: [],
    byModel: [{
      model: 'deepseek-chat',
      totals: { requests: 20, inputTokens: 247_000, outputTokens: 206_000, cacheReadTokens: 3_210_000, cacheWriteTokens: 453_000 },
      cost: 2.84,
    }],
    byProvider: [],
    rateRows: [],
    auxRows: [],
    aux: { total: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: 0, byKind: [] },
    web: { calls: 0, failures: 0, byTool: [] },
    recent: [],
    requestDetails: REQUEST_DETAILS,
    contextHealth: WARN_HEALTH,
    ...overrides,
  }
}

beforeEach(() => {
  clearUsageViewCache()
})

afterEach(() => {
  cleanup()
  clearUsageViewCache()
  vi.unstubAllGlobals()
})

describe('UsageView — Step 1 single-session context health UI', () => {
  it('keeps original 6 stat cards & 4-bucket strip untouched, mounts ContextHealthCard directly below RequestPool, and supports pill jump + ROI expand', async () => {
    const summary = makeSummary()
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => summary,
    })))

    const callOrder: string[] = []
    const inspectCall = vi.fn((id: string) => { callOrder.push(`inspect:${id}`) })
    const ensureHistoryThrough = vi.fn(async (seq: number) => {
      await Promise.resolve()
      callOrder.push(`load:${String(seq)}`)
    })
    const { container } = render(
      <UsageView
        useSessions={useSessionsFromState(SESSION_STATE)}
        useProjection={makeUseProjection(LIVE_STATS)}
        sessionId={'root' as never}
        inspectCall={inspectCall}
        ensureHistoryThrough={ensureHistoryThrough}
        contextHealthEnabled
        t={t}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText(/上下文占用 · 168K/)).toBeTruthy()
    })

    // Original 6 KPI cards & 4-bucket billing strip remain intact.
    expect(screen.getAllByText(zh['stat.requests']).length).toBeGreaterThan(0)
    expect(screen.getAllByText(zh['stat.cost']).length).toBeGreaterThan(0)
    expect(screen.getAllByText(zh['stat.totalTokens']).length).toBeGreaterThan(0)
    expect(screen.getAllByText(zh['stat.hitRate']).length).toBeGreaterThan(0)
    expect(screen.getAllByText(zh['view.ttft']).length).toBeGreaterThan(0)
    expect(screen.getAllByText(zh['view.speed']).length).toBeGreaterThan(0)
    expect(screen.getAllByText('3.2M').length).toBeGreaterThan(0)

    // DOM order: RequestPool ("实时请求") comes BEFORE ContextHealthCard (#context-health-section), which comes BEFORE Subagents.
    const poolSection = screen.getByRole('region', { name: zh['pool.title'] })
    const healthSection = container.querySelector(`#${CONTEXT_HEALTH_SECTION_ID}`)
    const subagentsHeading = screen.getByText(/子会话（/)
    expect(healthSection).not.toBeNull()
    expect(poolSection.compareDocumentPosition(healthSection!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(healthSection!.compareDocumentPosition(subagentsHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    // Addition #1: Top pill jumps smoothly & re-expands diagnostics if collapsed.
    const axesToggle = screen.getByRole('button', { name: /诊断明细/ })
    fireEvent.click(axesToggle)
    expect(screen.queryByText('缓存稳定性')).toBeNull()

    const scrollSpy = vi.fn()
    ;(healthSection as HTMLElement).scrollIntoView = scrollSpy
    const pillBtn = screen.getByRole('button', { name: /上下文偏重/ })
    fireEvent.click(pillBtn)
    expect(scrollSpy).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' })
    expect(screen.getByText('缓存稳定性')).toBeTruthy()

    // Formula toggle expands plain-language savings breakdown.
    fireEvent.click(screen.getByRole('button', { name: /估算明细/ }))
    expect(screen.getByText(/预计压缩耗费/)).toBeTruthy()

    // Stale tool list shows total staleCount (4) on toggle, renders top 3 by default, and expands the rest on click.
    expect(screen.getByRole('button', { name: /占空间的工具 \(4\)/ })).toBeTruthy()
    expect(screen.queryByText('src/fourth-item.ts')).toBeNull()
    const inspectBtns = screen.getAllByRole('button', { name: zh['contextHealth.stale.inspect'] })
    expect(inspectBtns).toHaveLength(3)
    expect(screen.getByText(/超龄计费 8 次/)).toBeTruthy()
    fireEvent.click(inspectBtns[0]!)
    await waitFor(() => {
      expect(inspectCall).toHaveBeenCalledWith('call-read-1')
    })
    expect(ensureHistoryThrough).toHaveBeenCalledWith(12)
    expect(callOrder).toEqual(['load:12', 'inspect:call-read-1'])

    fireEvent.click(screen.getByRole('button', { name: /展开其余 1 项/ }))
    expect(screen.getByText('src/fourth-item.ts')).toBeTruthy()

    // Hovering "口径说明" reveals the methodology tooltip without cluttering the footer.
    const basisTrigger = screen.getByText(zh['contextHealth.footer.basis'])
    expect(screen.queryByRole('tooltip')).toBeNull()
    fireEvent.mouseEnter(basisTrigger)
    const basisCard = screen.getByRole('tooltip')
    expect(basisCard.textContent).toContain('超过 3 轮用户对话')
    expect(within(basisCard).getAllByRole('listitem')).toHaveLength(4)
    expect(basisCard.textContent).toContain('全程只读分析，不修改对话')
    expect(basisTrigger.getAttribute('aria-describedby')).toBe(basisCard.id)

    // Moving the pointer from the trigger onto the card keeps it open.
    fireEvent.mouseEnter(basisCard)
    fireEvent.mouseLeave(basisTrigger)
    expect(screen.getByRole('tooltip')).toBe(basisCard)

    // Escape dismisses the card and clears the trigger's description reference.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(basisTrigger.getAttribute('aria-describedby')).toBeNull()

    // Keyboard focus opens the same card; blur closes it.
    fireEvent.focus(basisTrigger)
    expect(screen.getByRole('tooltip').textContent).toContain('缓存统计自动跳过首轮')
    fireEvent.blur(basisTrigger)
    expect(screen.queryByRole('tooltip')).toBeNull()

    // Addition #2: Compaction row ROI badge omits "0 faults" noise and expands plain-language details in place.
    const roiBtn = screen.getByRole('button', { name: /减负 142K · 净省 ￥1\.84/ })
    expect(roiBtn.textContent).not.toContain('缺页')
    expect(screen.queryByText(/省钱明细/)).toBeNull()
    fireEvent.click(roiBtn)
    expect(screen.getByText(/省钱明细/)).toBeTruthy()
    expect(screen.getByText(/压缩时机复盘/)).toBeTruthy()

    // 第 3 张 KPI 卡只做客观经济测算，中排「容量与压缩」优先显示剩余空间，低压力 axis-rot 使用温和建议
    expect(screen.getByText('约 6 轮回本')).toBeTruthy()
    expect(screen.getByText('若继续多轮对话，约 6 轮后压缩成本可回本')).toBeTruthy()
    expect(screen.queryByText(/建议压缩/)).toBeNull()
    expect(screen.queryByText(/^续聊 \d+ 轮回本$/)).toBeNull()
    expect(screen.getByText(/离压缩线还剩/)).toBeTruthy()
    expect(screen.getByText(zh['contextHealth.advice.rotLowPressure'])).toBeTruthy()

    // Switching to "含子会话" clearly marks the card & pill as main-session snapshot.
    fireEvent.click(screen.getByRole('button', { name: zh['view.scope.tree'] }))
    await waitFor(() => {
      expect(screen.getByText(zh['contextHealth.card.mainSessionScopeNote'])).toBeTruthy()
    })
  })

  it('keeps healthy light sessions uncluttered: collapses diagnostics by default and shows "暂不划算" instead of extreme break-even counts', async () => {
    const lightHealthy: SessionContextHealthSnapshot = {
      ...WARN_HEALTH,
      level: 'ok',
      materialityGateApplied: false,
      triggerReason: 'healthy',
      composition: {
        ...WARN_HEALTH.composition,
        activeTokens: 33_000,
        compactionTriggerTokens: 599_000,
        buckets: {
          systemAndToolsDefTokens: 15_000,
          conversationAndInjectedTokens: 5_000,
          activeReasoningTokens: 900,
          toolCallsAndResultsTokens: 12_100,
        },
      },
      avoidableWaste: {
        total: 0,
        shareOfSessionCost: 0,
        cacheWasteCost: 0,
        staleDragCost: 0,
        failedRetryCost: 0,
      },
      economics: {
        turnFloorCost: 0.001,
        tokensToTrigger: 566_000,
        estimatedTurnsToTrigger: 240,
        breakEvenTurns: 18,
        breakEvenBreakdown: {
          estimatedPostTokens: 18_000,
          estimatedCapex: 0.013,
          estimatedSavingPerTurn: 0.0007,
          retainRatioSource: 'session-history',
        },
      },
      axes: {
        locality: { level: 'ok', steadyTurnCount: 8, recentAvgPrefixRetention: 0.96, cacheWasteCost: 0 },
        rot: { level: 'ok', graceTurnsTau: 3, staleCount: 0, staleTokens: 0, rotRatio: 0, staleTaxRatio: 0, staleDragCost: 0, topStaleItems: [] },
        pressure: { level: 'ok', effectivePressure: 0.055, latestCompactionPageFaults: 0 },
      },
      compactionRois: [],
    }
    const summary = makeSummary({ contextHealth: lightHealthy })
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => summary,
    })))

    render(
      <UsageView
        useSessions={useSessionsFromState(SESSION_STATE)}
        useProjection={makeUseProjection(LIVE_STATS)}
        sessionId={'root' as never}
        contextHealthEnabled
        t={t}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('占用合理，缓存稳定')).toBeTruthy()
    })
    // Healthy light sessions (even after a prior compaction, materialityGateApplied=false) collapse diagnostics
    // and show "暂不划算" instead of triggering break-even noise at 33K.
    expect(screen.queryByText('缓存稳定性')).toBeNull()
    expect(screen.getByText('暂不划算')).toBeTruthy()
    expect(screen.queryByText(/18 轮/)).toBeNull()
    expect(screen.getByText('暂无明显额外损耗')).toBeTruthy()

    // Clicking "诊断明细" expands the 3 plain-language diagnostic cards on demand.
    fireEvent.click(screen.getByRole('button', { name: /诊断明细/ }))
    expect(screen.getByText('缓存稳定性')).toBeTruthy()
    expect(screen.getByText('暂无较久工具残留')).toBeTruthy()
  })

  it('degrades gracefully when pricingReliable is false (hides ¥/$ amounts, preserves structural diagnostics)', async () => {
    const unpricedHealth: SessionContextHealthSnapshot = {
      ...WARN_HEALTH,
      currency: null,
      pricingReliable: false,
      avoidableWaste: { total: null, shareOfSessionCost: null, cacheWasteCost: null, staleDragCost: null, failedRetryCost: null },
      economics: {
        ...WARN_HEALTH.economics,
        turnFloorCost: null,
        breakEvenTurns: null,
        breakEvenBreakdown: { estimatedPostTokens: 48_000, estimatedCapex: null, estimatedSavingPerTurn: null, retainRatioSource: 'default-basic' },
      },
      axes: {
        ...WARN_HEALTH.axes,
        locality: { ...WARN_HEALTH.axes.locality, cacheWasteCost: null },
        rot: {
          ...WARN_HEALTH.axes.rot,
          staleCount: 1,
          staleTaxRatio: null,
          staleDragCost: null,
          topStaleItems: [{ toolName: 'read_file', targetSummary: 'src/unpriced.ts', estimatedTokens: 42_100, stayedTurns: 14, overAgeTurns: 8, dragCost: null }],
        },
      },
      compactionRois: [],
    }
    const summary = makeSummary({ contextHealth: unpricedHealth })
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => summary,
    })))

    render(
      <UsageView
        useSessions={useSessionsFromState(SESSION_STATE)}
        useProjection={makeUseProjection(LIVE_STATS)}
        sessionId={'root' as never}
        contextHealthEnabled
        t={t}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText(zh['contextHealth.kpi.unpriced'])).toBeTruthy()
    })
    expect(screen.getByText('src/unpriced.ts')).toBeTruthy()
    expect(screen.getByText(zh['contextHealth.kpi.turnFloorTokens'])).toBeTruthy()
    expect(screen.getByText('168K / 轮')).toBeTruthy()
    expect(screen.getByText(zh['contextHealth.kpi.breakEvenUnpricedVal'])).toBeTruthy()
    expect(screen.getByText('占上下文 53.3%')).toBeTruthy()
    expect(screen.getByText('较久输出合计 90K')).toBeTruthy()
    expect(screen.queryByText(/较久输出占 53\.3%/)).toBeNull()
    expect(screen.getAllByText(/压缩进度 21\.1%/).length).toBeGreaterThan(0)
  })

  it('hides the top pill and shows a friendly empty state for a cold zero-request session', async () => {
    const emptySummary = makeSummary({
      total: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      totalCost: 0,
      byModel: [],
      requestDetails: undefined,
      contextHealth: undefined,
    })
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => emptySummary,
    })))

    render(
      <UsageView
        useSessions={useSessionsFromState(SESSION_STATE)}
        useProjection={makeUseProjection(LIVE_STATS)}
        sessionId={'root' as never}
        contextHealthEnabled
        t={t}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText(zh['contextHealth.card.empty'])).toBeTruthy()
    })
    expect(screen.queryByRole('button', { name: /详情 ↓/ })).toBeNull()
  })

  it('uses neutral critical status labels and softens rot-only advice below 40% pressure vs >= 40% pressure', async () => {
    const criticalLowPressureRot: SessionContextHealthSnapshot = {
      ...WARN_HEALTH,
      level: 'critical',
      triggerReason: 'axis-rot',
      economics: {
        ...WARN_HEALTH.economics,
        breakEvenTurns: 3,
      },
      axes: {
        ...WARN_HEALTH.axes,
        rot: {
          ...WARN_HEALTH.axes.rot,
          level: 'critical',
          staleCount: 7,
          topStaleItems: [
            { callId: 'call-s1', seq: 2, toolName: 'read_file', targetSummary: 'src/a.ts', estimatedTokens: 4_000, stayedTurns: 10, overAgeTurns: 7, dragCost: 0.1 },
          ],
        },
        pressure: {
          level: 'ok',
          effectivePressure: 0.35,
          latestCompactionPageFaults: 0,
        },
      },
    }

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => makeSummary({ contextHealth: criticalLowPressureRot }),
    })))

    const { rerender } = render(
      <UsageView
        useSessions={useSessionsFromState(SESSION_STATE)}
        useProjection={makeUseProjection(LIVE_STATS)}
        sessionId={'root' as never}
        contextHealthEnabled
        t={t}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('负担过重')).toBeTruthy()
    })
    expect(screen.getByRole('button', { name: /负担过重/ })).toBeTruthy()
    expect(screen.queryByText(/建议清理/)).toBeNull()
    expect(screen.getByText('约 3 轮回本')).toBeTruthy()
    expect(screen.getByText('单轮读取成本较高，若继续对话，约 3 轮后压缩成本可回本')).toBeTruthy()
    expect(screen.getByText('已有 7 条较早工具输出持续参与后续请求，但当前空间仍充裕，可在当前小任务收尾后再视情况 /compact。')).toBeTruthy()

    const criticalHighPressureRot: SessionContextHealthSnapshot = {
      ...criticalLowPressureRot,
      axes: {
        ...criticalLowPressureRot.axes,
        rot: {
          ...criticalLowPressureRot.axes.rot,
          staleCount: 2,
          topStaleItems: [
            { callId: 'call-big', seq: 2, toolName: 'read_file', targetSummary: 'src/big.ts', estimatedTokens: 42_000, stayedTurns: 10, overAgeTurns: 7, dragCost: 0.4 },
          ],
        },
        pressure: {
          level: 'warn',
          effectivePressure: 0.55,
          latestCompactionPageFaults: 0,
        },
      },
    }

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => makeSummary({ contextHealth: criticalHighPressureRot }),
    })))

    rerender(
      <UsageView
        key="high-pressure"
        useSessions={useSessionsFromState(SESSION_STATE)}
        useProjection={makeUseProjection(LIVE_STATS)}
        sessionId={'root' as never}
        contextHealthEnabled
        t={t}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText(zh['contextHealth.advice.rot'])).toBeTruthy()
    })
  })

  it('keeps single-session context health pill, compaction ROI badge, and ContextHealthCard completely off by default', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => makeSummary(),
    })))

    const { container } = render(
      <UsageView
        useSessions={useSessionsFromState(SESSION_STATE)}
        useProjection={makeUseProjection(LIVE_STATS)}
        sessionId={'root' as never}
        t={t}
      />,
    )

    await waitFor(() => {
      expect(screen.getAllByText(zh['stat.requests']).length).toBeGreaterThan(0)
    })
    expect(container.querySelector(`#${CONTEXT_HEALTH_SECTION_ID}`)).toBeNull()
    expect(screen.queryByRole('button', { name: /上下文偏重/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /减负 142K/ })).toBeNull()
    expect(screen.queryByText(/上下文占用/)).toBeNull()
  })

  it('reveals a compact academic auto-compact trigger formula popover on hover with single-line parameter explanations and substituted math', async () => {
    const budgetBoundHealth: SessionContextHealthSnapshot = {
      ...WARN_HEALTH,
      level: 'ok',
      triggerReason: 'healthy',
      composition: {
        source: 'official-projection',
        contextWindow: 1_048_576,
        activeTokens: 29_000,
        compactionTriggerTokens: 599_040,
        compactionThresholdRatio: 0.8,
        compactionHeadroomTokens: 65_536,
        outputReserveTokens: 384_000,
        buckets: {
          systemAndToolsDefTokens: 14_000,
          conversationAndInjectedTokens: 3_300,
          activeReasoningTokens: 1_900,
          toolCallsAndResultsTokens: 9_800,
        },
      },
      economics: {
        ...WARN_HEALTH.economics,
        tokensToTrigger: 570_040,
      },
      axes: {
        locality: { level: 'ok', steadyTurnCount: 6, recentAvgPrefixRetention: 0.96, cacheWasteCost: 0 },
        rot: { level: 'ok', graceTurnsTau: 3, staleCount: 0, staleTokens: 0, rotRatio: 0, staleTaxRatio: 0, staleDragCost: 0, topStaleItems: [] },
        pressure: { level: 'ok', effectivePressure: 0.048, latestCompactionPageFaults: 0 },
      },
      compactionRois: [],
    }
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => makeSummary({ contextHealth: budgetBoundHealth }),
    })))

    const { rerender } = render(
      <UsageView
        useSessions={useSessionsFromState(SESSION_STATE)}
        useProjection={makeUseProjection(LIVE_STATS)}
        sessionId={'root' as never}
        contextHealthEnabled
        t={t}
      />,
    )

    const triggerBtn = await screen.findByRole('button', { name: '自动压缩线 599K (57%)' })
    expect(screen.queryByRole('tooltip')).toBeNull()

    // Hover opens the compact academic formula card: formula, 4 one-line parameters, and substituted derivation.
    fireEvent.mouseEnter(triggerBtn)
    const popover = screen.getByRole('tooltip')
    expect(popover.textContent).toContain(zh['contextHealth.bar.triggerFormula.title'])
    expect(popover.textContent).toContain('T = ⌊ min(W · R, W − O − H) ⌋')
    expect(popover.textContent).toContain(zh['contextHealth.bar.triggerFormula.paramW'])
    expect(popover.textContent).toContain(zh['contextHealth.bar.triggerFormula.paramR'])
    expect(popover.textContent).toContain(zh['contextHealth.bar.triggerFormula.paramO'])
    expect(popover.textContent).toContain(zh['contextHealth.bar.triggerFormula.paramH'])
    expect(popover.textContent).toContain('T = ⌊ min( 1,048,576 × 80%, 1,048,576 − 384,000 − 65,536 ) ⌋')
    expect(popover.textContent).toContain('= min( 838,860, 599,040 )')
    expect(popover.textContent).toContain('= 599,040 tokens → 599K (57%)')

    // Clicking pins the card; Escape closes it cleanly.
    fireEvent.click(triggerBtn)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()

    // Small-window safeguard branch renders the concise safeguard footnote and simplified substitution.
    const smallWindowHealth: SessionContextHealthSnapshot = {
      ...budgetBoundHealth,
      composition: {
        ...budgetBoundHealth.composition,
        contextWindow: 128_000,
        activeTokens: 20_000,
        compactionTriggerTokens: 102_400,
        compactionThresholdRatio: 0.8,
        compactionHeadroomTokens: 65_536,
        outputReserveTokens: 65_536,
      },
    }
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => makeSummary({ contextHealth: smallWindowHealth }),
    })))
    rerender(
      <UsageView
        key="small-window"
        useSessions={useSessionsFromState(SESSION_STATE)}
        useProjection={makeUseProjection(LIVE_STATS)}
        sessionId={'root' as never}
        contextHealthEnabled
        t={t}
      />,
    )

    const smallTriggerBtn = await screen.findByRole('button', { name: '自动压缩线 102K (80%)' })
    fireEvent.mouseEnter(smallTriggerBtn)
    const smallPopover = screen.getByRole('tooltip')
    expect(smallPopover.textContent).toContain(zh['contextHealth.bar.triggerFormula.safeguardNote'])
    expect(smallPopover.textContent).toContain('T = ⌊ 128,000 × 80% ⌋')
    expect(smallPopover.textContent).toContain('= 102,400 tokens → 102K (80%)')

    // When a snapshot lacks compactionThresholdRatio (legacy backend) or has an external override,
    // display the effective value explicitly so the derivation never contradicts the badge.
    const overrideHealth: SessionContextHealthSnapshot = {
      ...budgetBoundHealth,
      composition: {
        ...budgetBoundHealth.composition,
        contextWindow: 256_000,
        activeTokens: 20_000,
        compactionTriggerTokens: 224_000,
        compactionThresholdRatio: undefined,
        compactionHeadroomTokens: 0,
        outputReserveTokens: 32_000,
      },
    }
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => makeSummary({ contextHealth: overrideHealth }),
    })))
    rerender(
      <UsageView
        key="override-window"
        useSessions={useSessionsFromState(SESSION_STATE)}
        useProjection={makeUseProjection(LIVE_STATS)}
        sessionId={'root' as never}
        contextHealthEnabled
        t={t}
      />,
    )

    const overrideTriggerBtn = await screen.findByRole('button', { name: '自动压缩线 224K (88%)' })
    fireEvent.mouseEnter(overrideTriggerBtn)
    const overridePopover = screen.getByRole('tooltip')
    expect(overridePopover.textContent).toContain('实际采用：224,000 tokens → 224K (88%)')
  })

  it('anchors the scope switch separately from the trailing health pill and reserves bold segment width', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => makeSummary(),
    })))

    const { container, rerender } = render(
      <UsageView
        useSessions={useSessionsFromState(SESSION_STATE)}
        useProjection={makeUseProjection(LIVE_STATS)}
        sessionId={'root' as never}
        contextHealthEnabled
        t={t}
      />,
    )

    const pillBtn = await screen.findByRole('button', { name: new RegExp(zh['contextHealth.pill.warn']) })
    const header = container.querySelector('header')!
    expect(header).not.toBeNull()
    const scopeGroup = within(header).getByRole('group', { name: zh['view.scope.label'] })
    // Leading child is the scope switch; trailing child holds the variable-width health pill.
    expect(header.children).toHaveLength(2)
    expect(header.children[0]).toBe(scopeGroup)
    expect(header.children[1]!.contains(pillBtn)).toBe(true)
    expect(header.children[1]!.contains(scopeGroup)).toBe(false)

    // Both scope buttons publish data-label so CSS ::after reserves font-weight 600 width.
    const sessionBtn = within(scopeGroup).getByRole('button', { name: zh['view.scope.session'] })
    const treeBtn = within(scopeGroup).getByRole('button', { name: zh['view.scope.tree'] })
    expect(sessionBtn.getAttribute('data-label')).toBe(zh['view.scope.session'])
    expect(treeBtn.getAttribute('data-label')).toBe(zh['view.scope.tree'])

    // Switching to tree scope adds the main-session tag inside the trailing slot without moving scopeGroup.
    fireEvent.click(treeBtn)
    await waitFor(() => {
      expect(within(header.children[1] as HTMLElement).getByText(zh['contextHealth.pill.mainSessionNote'])).toBeTruthy()
    })
    expect(header.children[0]).toBe(scopeGroup)

    // Disabling context health removes the trailing slot cleanly while leaving scopeGroup leading.
    rerender(
      <UsageView
        useSessions={useSessionsFromState(SESSION_STATE)}
        useProjection={makeUseProjection(LIVE_STATS)}
        sessionId={'root' as never}
        contextHealthEnabled={false}
        t={t}
      />,
    )
    expect(header.children).toHaveLength(1)
    expect(header.children[0]).toBe(scopeGroup)
  })
})

/* ------------------------------------------------------------------ */
/* R2-b: 5-bucket main bar + latest base shift + two-column breakdown  */
/* ------------------------------------------------------------------ */

/** Typographic minus (U+2212) used by every signed figure in the card. */
const MINUS = '\u2212'

/** Fill a `{name}` locale template the same way the test `t` does. */
function fill(template: string, params: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_, name: string) => params[name] ?? '')
}

interface R2bBuckets {
  systemPromptTokens: number
  toolsDefTokens: number
  conversationAndInjectedTokens: number
  activeReasoningTokens: number
  toolCallsAndResultsTokens: number
}

/** Default R2-a split: 6.2K system prompt + 8.4K tool schemas = 14.6K static base. */
const DEFAULT_R2B_BUCKETS: R2bBuckets = {
  systemPromptTokens: 6_200,
  toolsDefTokens: 8_400,
  conversationAndInjectedTokens: 35_800,
  activeReasoningTokens: 6_400,
  toolCallsAndResultsTokens: 111_600,
}

/** All six injected-context categories of the contract. */
const INJECTED_CATEGORIES = [
  'agent-instructions',
  'skill-catalog',
  'skill-invocation',
  'runtime-snapshot',
  'developer',
  'notice-and-other',
] as const

/** Strictly conserved second-level breakdown matching {@link DEFAULT_R2B_BUCKETS}. */
const DEFAULT_R2B_BREAKDOWN: ContextCompositionBreakdown = {
  staticBasis: 'official-projection',
  fixed: {
    system: {
      tokens: 6_200,
      skillCatalogTokens: 1_400,
      sectionCount: 2,
      sections: [
        { label: 'core-system-prompt', tokens: 4_800 },
        { label: 'skill-catalog', tokens: 1_400 },
      ],
    },
    tools: {
      tokens: 8_400,
      totalCount: 12,
      groups: [
        {
          id: 'mcp:filesystem',
          kind: 'mcp',
          serverName: 'filesystem',
          count: 4,
          tokens: 4_200,
          tools: [
            { label: 'mcp__filesystem__read_file', tokens: 1_800 },
            { label: 'mcp__filesystem__write_file', tokens: 1_100 },
            { label: 'mcp__filesystem__list_dir', tokens: 800 },
            { label: 'mcp__filesystem__stat', tokens: 500 },
          ],
        },
        {
          id: 'builtin',
          kind: 'builtin',
          count: 5,
          tokens: 2_100,
          tools: [
            { label: 'bash', tokens: 1_200 },
            { label: 'grep', tokens: 450 },
            { label: 'glob', tokens: 250 },
            { label: 'read', tokens: 120 },
            { label: 'edit', tokens: 80 },
          ],
        },
        {
          id: 'plugin',
          kind: 'plugin',
          count: 3,
          tokens: 2_100,
          tools: [
            { label: 'web_search', tokens: 900 },
            { label: 'web_fetch', tokens: 700 },
            { label: 'custom_tool', tokens: 500 },
          ],
        },
      ],
      topTools: [
        { name: 'mcp__filesystem__read_file', groupKind: 'mcp', serverName: 'filesystem', tokens: 1_800 },
        { name: 'bash', groupKind: 'builtin', tokens: 1_200 },
        { name: 'mcp__filesystem__write_file', groupKind: 'mcp', serverName: 'filesystem', tokens: 1_100 },
        { name: 'web_search', groupKind: 'plugin', tokens: 900 },
        { name: 'mcp__filesystem__list_dir', groupKind: 'mcp', serverName: 'filesystem', tokens: 800 },
      ],
    },
  },
  dynamic: {
    conversationTokens: 20_000,
    injectedTokens: 12_000,
    injectedByCategory: [
      {
        category: 'agent-instructions',
        count: 2,
        tokens: 4_000,
        entries: [
          { label: '~/.agents/AGENTS.md' },
          { label: 'd:/Code/dsh-token-usage/AGENTS.md' },
        ],
      },
      {
        category: 'skill-catalog',
        count: 1,
        tokens: 1_500,
        entries: [{ label: 'decision-records' }, { label: 'oyw-commit-style' }],
      },
      {
        category: 'skill-invocation',
        count: 2,
        tokens: 3_000,
        entries: [
          { label: 'decision-records', tokens: 2_000 },
          { label: 'oyw-commit-style', tokens: 1_000 },
        ],
      },
      {
        category: 'runtime-snapshot',
        count: 1,
        tokens: 1_200,
        entries: [{ label: 'working-directory', tokens: 1_200 }],
      },
      { category: 'developer', count: 1, tokens: 800, entries: [{ label: 'tool-registry', tokens: 800 }] },
      { category: 'notice-and-other', count: 2, tokens: 1_500 },
    ],
    summaryTokens: 3_800,
    summaryCount: 1,
  },
}

/** Derive a conserved breakdown from a bucket set, with optional per-section overrides. */
function breakdownFor(
  buckets: R2bBuckets,
  patch: {
    staticBasis?: 'official-projection' | 'heuristic-fallback'
    system?: Partial<ContextCompositionBreakdown['fixed']['system']>
    tools?: Partial<ContextCompositionBreakdown['fixed']['tools']>
    dynamic?: ContextCompositionBreakdown['dynamic']
    lastStaticShift?: ContextStaticShift
  } = {},
): ContextCompositionBreakdown {
  const chat = buckets.conversationAndInjectedTokens
  const summaryTokens = Math.floor(chat * 0.1)
  const conversationTokens = Math.floor(chat * 0.55)
  const injectedTokens = chat - summaryTokens - conversationTokens
  const basis: ContextCompositionBreakdown = {
    staticBasis: patch.staticBasis ?? 'official-projection',
    fixed: {
      system: { tokens: buckets.systemPromptTokens, ...(patch.system ?? {}) },
      tools: {
        tokens: buckets.toolsDefTokens,
        totalCount: 3,
        groups: [{ id: 'builtin', kind: 'builtin', count: 3, tokens: buckets.toolsDefTokens }],
        topTools: [],
        ...(patch.tools ?? {}),
      },
    },
    dynamic: patch.dynamic ?? {
      conversationTokens,
      injectedTokens,
      injectedByCategory: [{ category: 'notice-and-other', count: 1, tokens: injectedTokens }],
      summaryTokens,
      summaryCount: summaryTokens > 0 ? 1 : 0,
    },
  }
  return patch.lastStaticShift === undefined ? basis : { ...basis, lastStaticShift: patch.lastStaticShift }
}

/** R2-a snapshot (split static buckets + breakdown) with conservative defaults. */
function makeR2bSnapshot(patch: {
  sessionId?: string
  level?: HealthLevel
  windowTokens?: number
  buckets?: Partial<R2bBuckets>
  breakdown?: ContextCompositionBreakdown | undefined
  staleCount?: number
} = {}): SessionContextHealthSnapshot {
  const buckets: R2bBuckets = { ...DEFAULT_R2B_BUCKETS, ...(patch.buckets ?? {}) }
  const windowTokens = patch.windowTokens ?? 1_048_576
  const activeTokens = buckets.systemPromptTokens
    + buckets.toolsDefTokens
    + buckets.conversationAndInjectedTokens
    + buckets.activeReasoningTokens
    + buckets.toolCallsAndResultsTokens
  const breakdown = 'breakdown' in patch ? patch.breakdown : DEFAULT_R2B_BREAKDOWN
  const level = patch.level ?? 'warn'
  return {
    ...WARN_HEALTH,
    sessionId: patch.sessionId ?? 'root',
    level,
    triggerReason: level === 'ok' ? 'healthy' : WARN_HEALTH.triggerReason,
    composition: {
      source: 'official-projection',
      contextWindow: windowTokens,
      activeTokens,
      compactionTriggerTokens: Math.round(windowTokens * 0.8),
      compactionHeadroomTokens: 65_536,
      outputReserveTokens: 186_000,
      buckets: {
        systemAndToolsDefTokens: buckets.systemPromptTokens + buckets.toolsDefTokens,
        systemPromptTokens: buckets.systemPromptTokens,
        toolsDefTokens: buckets.toolsDefTokens,
        conversationAndInjectedTokens: buckets.conversationAndInjectedTokens,
        activeReasoningTokens: buckets.activeReasoningTokens,
        toolCallsAndResultsTokens: buckets.toolCallsAndResultsTokens,
      },
      ...(breakdown !== undefined ? { breakdown } : {}),
    },
    axes: {
      ...WARN_HEALTH.axes,
      rot: { ...WARN_HEALTH.axes.rot, staleCount: patch.staleCount ?? WARN_HEALTH.axes.rot.staleCount },
    },
  }
}

function cardElement(snapshot: SessionContextHealthSnapshot | undefined) {
  return (
    <ContextHealthCard
      snapshot={snapshot}
      hasRequests
      isTreeScope={false}
      expandSignal={0}
      t={t}
    />
  )
}

/** Every locale key the two-level composition UI introduced. */
const R2B_REQUIRED_KEYS = [
  'contextHealth.toggle.breakdown',
  'contextHealth.bar.systemPrompt',
  'contextHealth.bar.toolsDef',
  'contextHealth.bar.chatAndInjected',
  'contextHealth.shift.toolsChanged',
  'contextHealth.shift.toolsChangedWithCount',
  'contextHealth.shift.systemChanged',
  'contextHealth.shift.skillInjected',
  'contextHealth.shift.compaction',
  'contextHealth.breakdown.title',
  'contextHealth.breakdown.estimateTag',
  'contextHealth.breakdown.fixedTitle',
  'contextHealth.breakdown.fixedWindowTag',
  'contextHealth.breakdown.sectionCount',
  'contextHealth.breakdown.systemSkillCatalog',
  'contextHealth.breakdown.toolsDefTitle',
  'contextHealth.breakdown.toolCount',
  'contextHealth.breakdown.toolGroupsLabel',
  'contextHealth.breakdown.toolShareBasis',
  'contextHealth.breakdown.groupBuiltin',
  'contextHealth.breakdown.groupMcp',
  'contextHealth.breakdown.groupMcpUnknown',
  'contextHealth.breakdown.groupPlugin',
  'contextHealth.breakdown.groupCount',
  'contextHealth.breakdown.toolsListUnavailable',
  'contextHealth.breakdown.toolsEmpty',
  'contextHealth.breakdown.dynamicTitle',
  'contextHealth.breakdown.conversation',
  'contextHealth.breakdown.injected',
  'contextHealth.breakdown.injectedCount',
  'contextHealth.breakdown.injected.agent-instructions',
  'contextHealth.breakdown.injected.skill-catalog',
  'contextHealth.breakdown.injected.skill-invocation',
  'contextHealth.breakdown.injected.runtime-snapshot',
  'contextHealth.breakdown.injected.developer',
  'contextHealth.breakdown.injected.notice-and-other',
  'contextHealth.breakdown.summary',
  'contextHealth.breakdown.summaryCount',
  'contextHealth.breakdown.itemCount',
  'contextHealth.breakdown.staleLink',
  'contextHealth.breakdown.popoverCount',
  'contextHealth.breakdown.popoverClose',
  'contextHealth.breakdown.popoverOmitted',
] as const

describe('UsageView — R2-b context composition breakdown UI', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('1. keeps legacy snapshots on the original 4 buckets: no breakdown toggle, no shift banner, no split legend', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => makeSummary(),
    })))

    render(
      <UsageView
        useSessions={useSessionsFromState(SESSION_STATE)}
        useProjection={makeUseProjection(LIVE_STATS)}
        sessionId={'root' as never}
        contextHealthEnabled
        t={t}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText(/上下文占用 · 168K/)).toBeTruthy()
    })

    // Legacy 4-bucket legend stays exactly as before.
    expect(screen.getAllByText(/系统与工具/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/对话消息/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/思考过程/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/工具返回/).length).toBeGreaterThan(0)

    // No R2-b surface is rendered at all.
    expect(screen.queryByRole('button', { name: /占用构成/ })).toBeNull()
    expect(screen.queryByText(/最近变动/)).toBeNull()
    expect(screen.queryByText(/系统提示/)).toBeNull()
    expect(screen.queryByText(/工具定义/)).toBeNull()
    expect(screen.queryByText(/对话与附带/)).toBeNull()
    expect(screen.queryByText(zh['contextHealth.breakdown.title'])).toBeNull()
  })

  it('2. splits the main bar and legend into 5 buckets and keeps the breakdown folded below the 25% static-base threshold', () => {
    const { container } = render(cardElement(makeR2bSnapshot()))

    const systemLegend = screen.getByRole('button', { name: /系统提示/ })
    expect(systemLegend.textContent).toContain('6.2K')
    expect(systemLegend.textContent).toContain('(3.7%)')
    const toolsDefLegend = screen.getByRole('button', { name: /工具定义/ })
    expect(toolsDefLegend.textContent).toContain('8.4K')
    expect(toolsDefLegend.textContent).toContain('(5%)')
    const chatLegend = screen.getByRole('button', { name: /对话与附带/ })
    expect(chatLegend.textContent).toContain('36K')
    expect(chatLegend.textContent).toContain('(21.3%)')

    // Track order: system prompt, tool definitions, chat & context, thinking, tool outputs, free, reserves.
    const track = container.querySelector('div[role="img"]')
    expect(track).not.toBeNull()
    const titles = Array.from(track!.querySelectorAll('div[title]')).map(node => node.getAttribute('title'))
    expect(titles).toEqual([
      zh['contextHealth.bar.systemPrompt'],
      zh['contextHealth.bar.toolsDef'],
      zh['contextHealth.bar.chatAndInjected'],
      zh['contextHealth.bar.reasoning'],
      zh['contextHealth.bar.tools'],
      zh['contextHealth.bar.free'],
      zh['contextHealth.bar.reserve'],
      zh['contextHealth.bar.reserve'],
    ])

    // Toggle leads the card actions and stays folded for a light static base (14.6K / 1M = 1.4%).
    const toggle = screen.getByRole('button', { name: /占用构成/ })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.parentElement?.firstElementChild).toBe(toggle)
    expect(screen.queryByText(zh['contextHealth.breakdown.title'])).toBeNull()
  })

  it('3. auto-expands at >= 25% static base, keeps a manual fold within the session, and resets on session switch', () => {
    const heavyBuckets: R2bBuckets = {
      systemPromptTokens: 12_000,
      toolsDefTokens: 18_000,
      conversationAndInjectedTokens: 20_000,
      activeReasoningTokens: 4_000,
      toolCallsAndResultsTokens: 30_000,
    }
    const heavy = makeR2bSnapshot({
      sessionId: 'heavy',
      windowTokens: 100_000,
      buckets: heavyBuckets,
      breakdown: breakdownFor(heavyBuckets),
    })

    const { rerender } = render(cardElement(heavy))
    expect(screen.getByRole('button', { name: /占用构成/ }).getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText(zh['contextHealth.breakdown.title'])).toBeTruthy()

    // Manual fold wins for the rest of this session.
    fireEvent.click(screen.getByRole('button', { name: /占用构成/ }))
    expect(screen.queryByText(zh['contextHealth.breakdown.title'])).toBeNull()

    rerender(cardElement({ ...heavy, lastSeq: heavy.lastSeq + 1 }))
    expect(screen.queryByText(zh['contextHealth.breakdown.title'])).toBeNull()

    // Switching to a light-base session resets the fold state.
    rerender(cardElement(makeR2bSnapshot({ sessionId: 'light', level: 'ok' })))
    expect(screen.getByRole('button', { name: /占用构成/ }).getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText(zh['contextHealth.breakdown.title'])).toBeNull()
  })

  it('4a. renders the single-surface fixed-overhead column and opens click popovers for system sections, all tools, and each origin group', () => {
    render(cardElement(makeR2bSnapshot()))
    fireEvent.click(screen.getByRole('button', { name: /占用构成/ }))

    // Header: concise title and quiet estimate label without a noisy tooltip.
    expect(screen.getByText(zh['contextHealth.breakdown.title'])).toBeTruthy()
    expect(screen.getByText(zh['contextHealth.breakdown.estimateTag'])).toBeTruthy()
    expect(screen.queryByRole('tooltip')).toBeNull()

    const panel = screen.getByRole('group', { name: zh['contextHealth.breakdown.title'] })
    expect(within(panel).getByText(zh['contextHealth.breakdown.fixedTitle'])).toBeTruthy()
    // Window-share pill stays hidden when fixed overhead is light (1.4% < 10%).
    expect(within(panel).queryByText(/占总容量/)).toBeNull()

    // System prompt block: skill list footnote, plus click popover showing active section names.
    expect(within(panel).getByText(fill(zh['contextHealth.breakdown.systemSkillCatalog'], { tokens: '1.4K' }))).toBeTruthy()
    fireEvent.click(within(panel).getByRole('button', { name: /系统提示/ }))
    const sysDialog = screen.getByRole('dialog', { name: zh['contextHealth.bar.systemPrompt'] })
    expect(within(sysDialog).getByText('core-system-prompt')).toBeTruthy()
    expect(within(sysDialog).getByText('skill-catalog')).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()

    // Tool definition block: top-level row opens the merged all-tools popover; groups open per-group popovers.
    expect(within(panel).getByText(zh['contextHealth.breakdown.toolsDefTitle'])).toBeTruthy()
    expect(within(panel).getByText(`· ${fill(zh['contextHealth.breakdown.toolCount'], { count: '12' })}`)).toBeTruthy()
    expect(within(panel).getByText(zh['contextHealth.breakdown.toolGroupsLabel'])).toBeTruthy()
    expect(within(panel).getByText(zh['contextHealth.breakdown.toolShareBasis'])).toBeTruthy()
    expect(within(panel).getByText(fill(zh['contextHealth.breakdown.groupMcp'], { server: 'filesystem' }))).toBeTruthy()
    expect(within(panel).getByText(zh['contextHealth.breakdown.groupBuiltin'])).toBeTruthy()
    expect(within(panel).getByText(zh['contextHealth.breakdown.groupPlugin'])).toBeTruthy()

    // Clicking the "工具定义" row opens a popover listing tools across every origin group sorted by tokens.
    fireEvent.click(within(panel).getByRole('button', { name: /工具定义/ }))
    const allToolsDialog = screen.getByRole('dialog', { name: zh['contextHealth.breakdown.toolsDefTitle'] })
    expect(within(allToolsDialog).getByText('mcp__filesystem__read_file')).toBeTruthy()
    expect(within(allToolsDialog).getByText('bash')).toBeTruthy()
    expect(within(allToolsDialog).getByText('web_search')).toBeTruthy()

    // Clicking the built-in tool group switches the popover to only the 5 built-in tools.
    fireEvent.click(within(panel).getByRole('button', { name: /内置工具/ }))
    const builtinDialog = screen.getByRole('dialog', { name: zh['contextHealth.breakdown.groupBuiltin'] })
    expect(within(builtinDialog).getByText('bash')).toBeTruthy()
    expect(within(builtinDialog).getByText('grep')).toBeTruthy()
    expect(within(builtinDialog).getByText('edit')).toBeTruthy()
    expect(within(builtinDialog).queryByText('web_search')).toBeNull()
    // Clicking the close button dismisses the popover cleanly.
    fireEvent.click(within(builtinDialog).getByRole('button', { name: zh['contextHealth.breakdown.popoverClose'] }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('4b. orders the dynamic column largest-first, opens detail popovers for injected paths, handles empty tools, and links stale outputs', () => {
    const { rerender } = render(cardElement(makeR2bSnapshot({ level: 'ok' })))
    fireEvent.click(screen.getByRole('button', { name: /占用构成/ }))

    const panel = screen.getByRole('group', { name: zh['contextHealth.breakdown.title'] })
    expect(within(panel).getByText(zh['contextHealth.breakdown.dynamicTitle'])).toBeTruthy()

    // Right column is ordered largest-first: tool outputs (111.6K) -> conversation (20K) -> injected (12K) -> reasoning (6.4K) -> summary (3.8K).
    const rightLabels = Array.from(panel.querySelectorAll('[class*="breakdownPaneRight"] [class*="bdLabel"]'))
      .map(el => el.textContent)
    expect(rightLabels).toEqual([
      zh['contextHealth.bar.tools'],
      zh['contextHealth.breakdown.conversation'],
      zh['contextHealth.breakdown.injected'],
      zh['contextHealth.bar.reasoning'],
      zh['contextHealth.breakdown.summary'],
    ])

    expect(within(panel).getByText(`· ${fill(zh['contextHealth.breakdown.injectedCount'], { count: '9' })}`)).toBeTruthy()
    for (const category of INJECTED_CATEGORIES) {
      expect(within(panel).getByText((zh as Record<string, string>)[`contextHealth.breakdown.injected.${category}`])).toBeTruthy()
    }
    expect(within(panel).getByText(`· ${fill(zh['contextHealth.breakdown.summaryCount'], { count: '1' })}`)).toBeTruthy()

    // Clicking "项目规范 (AGENTS.md)" opens its secondary popover listing the loaded instruction file paths.
    fireEvent.click(within(panel).getByRole('button', { name: /项目规范/ }))
    const instDialog = screen.getByRole('dialog', { name: zh['contextHealth.breakdown.injected.agent-instructions'] })
    expect(within(instDialog).getByText('~/.agents/AGENTS.md')).toBeTruthy()
    expect(within(instDialog).getByText('d:/Code/dsh-token-usage/AGENTS.md')).toBeTruthy()
    // Clicking outside dismisses the popover.
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('dialog')).toBeNull()

    // Categories without detail entries stay plain rows (not buttons).
    expect(within(panel).queryByRole('button', { name: /其他附带/ })).toBeNull()

    // A snapshot without compaction checkpoints hides the summary row.
    const noSummary = breakdownFor(DEFAULT_R2B_BUCKETS, {
      dynamic: {
        conversationTokens: 20_000,
        injectedTokens: 15_800,
        injectedByCategory: [{ category: 'notice-and-other', count: 1, tokens: 15_800 }],
        summaryTokens: 0,
        summaryCount: 0,
      },
    })
    rerender(cardElement(makeR2bSnapshot({ level: 'ok', breakdown: noSummary })))
    expect(screen.queryByText(zh['contextHealth.breakdown.summary'])).toBeNull()

    // Empty tool list with a non-zero first-level bucket degrades honestly.
    const unavailable = breakdownFor(DEFAULT_R2B_BUCKETS, {
      tools: { totalCount: 0, groups: [], topTools: [] },
    })
    rerender(cardElement(makeR2bSnapshot({ level: 'ok', breakdown: unavailable })))
    expect(screen.getByText(zh['contextHealth.breakdown.toolsListUnavailable'])).toBeTruthy()

    // No tools at all renders the empty state.
    const emptyBuckets: R2bBuckets = { ...DEFAULT_R2B_BUCKETS, toolsDefTokens: 0 }
    const emptyTools = breakdownFor(emptyBuckets, {
      tools: { tokens: 0, totalCount: 0, groups: [], topTools: [] },
    })
    rerender(cardElement(makeR2bSnapshot({ level: 'ok', buckets: emptyBuckets, breakdown: emptyTools })))
    expect(screen.getByText(zh['contextHealth.breakdown.toolsEmpty'])).toBeTruthy()

    // Stale linkage: a healthy session keeps the stale panel folded until the link is clicked.
    rerender(cardElement(makeR2bSnapshot({ level: 'ok', staleCount: 4 })))
    expect(screen.queryByText('src/client/dashboard.tsx')).toBeNull()
    const staleLink = screen.getByRole('button', {
      name: new RegExp(fill(zh['contextHealth.breakdown.staleLink'], { count: '4', tokens: '90K' })),
    })
    fireEvent.click(staleLink)
    expect(screen.getByText('src/client/dashboard.tsx')).toBeTruthy()
  })

  it('4c. opens the panel and briefly highlights the matching column when a main-legend item is clicked', () => {
    vi.useFakeTimers()
    const { container } = render(cardElement(makeR2bSnapshot({ level: 'ok' })))
    expect(screen.queryByText(zh['contextHealth.breakdown.title'])).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /工具定义/ }))
    expect(screen.getByText(zh['contextHealth.breakdown.title'])).toBeTruthy()
    let highlighted = container.querySelector('[class*="breakdownPaneHighlight"]')
    expect(highlighted).not.toBeNull()
    expect(within(highlighted as HTMLElement).getByText(zh['contextHealth.breakdown.fixedTitle'])).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /对话与附带/ }))
    highlighted = container.querySelector('[class*="breakdownPaneHighlight"]')
    expect(highlighted).not.toBeNull()
    expect(within(highlighted as HTMLElement).getByText(zh['contextHealth.breakdown.dynamicTitle'])).toBeTruthy()

    // The tint fades by itself after 1.5s.
    act(() => { vi.advanceTimersByTime(1_500) })
    expect(container.querySelector('[class*="breakdownPaneHighlight"]')).toBeNull()
  })

  it('5a. explains all six latest-base-shift reasons, previews concrete items inline, and opens a click detail popover', () => {
    const withShift = (shift: ContextStaticShift | undefined) =>
      makeR2bSnapshot({
        level: 'ok',
        breakdown: {
          ...DEFAULT_R2B_BREAKDOWN,
          ...(shift !== undefined ? { lastStaticShift: shift } : {}),
        },
      })

    const { rerender } = render(cardElement(withShift(undefined)))
    expect(screen.queryByText(/最近变动/)).toBeNull()

    rerender(cardElement(withShift({
      reason: 'tools-changed',
      seq: 40,
      deltaTokens: 1_200,
      toolCountDelta: 2,
      items: [
        { action: 'add', label: 'compact_context', deltaTokens: 700 },
        { action: 'add', label: 'mcp__github__search', deltaTokens: 500 },
      ],
    })))
    const toolsBtn = screen.getByRole('button', { name: /最近变动：可用工具 \+2 个（\+1\.2K）/ })
    expect(toolsBtn.textContent).toContain('+compact_context, +mcp__github__search')
    // Click opens detail popover listing every changed tool and its signed delta.
    fireEvent.click(toolsBtn)
    const dialog = screen.getByRole('dialog', { name: zh['contextHealth.shift.detailTitle.toolsChanged'] })
    expect(dialog.textContent).toContain('compact_context')
    expect(dialog.textContent).toContain('+700')
    expect(dialog.textContent).toContain('mcp__github__search')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()

    rerender(cardElement(withShift({ reason: 'tools-changed', seq: 41, deltaTokens: -800, toolCountDelta: -2 })))
    expect(screen.getByText(fill(zh['contextHealth.shift.toolsChangedWithCount'], { countDelta: MINUS + '2', tokenDelta: MINUS + '800' }))).toBeTruthy()

    rerender(cardElement(withShift({ reason: 'tools-changed', seq: 42, deltaTokens: 1_200 })))
    expect(screen.getByText(fill(zh['contextHealth.shift.toolsChanged'], { tokenDelta: '+1.2K' }))).toBeTruthy()

    rerender(cardElement(withShift({ reason: 'system-changed', seq: 43, deltaTokens: 2_500 })))
    expect(screen.getByText(fill(zh['contextHealth.shift.systemChanged'], { tokenDelta: '+2.5K' }))).toBeTruthy()

    rerender(cardElement(withShift({
      reason: 'skill-injected',
      seq: 44,
      deltaTokens: 3_200,
      items: [{ action: 'add', label: 'oyw-commit-style', deltaTokens: 3_200 }],
    })))
    expect(screen.getByText(fill(zh['contextHealth.shift.skillInjectedNamed'], { names: 'oyw-commit-style', tokenDelta: '+3.2K' }))).toBeTruthy()

    rerender(cardElement(withShift({ reason: 'skill-injected', seq: 45, deltaTokens: 3_200 })))
    expect(screen.getByText(fill(zh['contextHealth.shift.skillInjected'], { tokenDelta: '+3.2K' }))).toBeTruthy()

    rerender(cardElement(withShift({
      reason: 'skill-catalog-changed',
      seq: 46,
      deltaTokens: 600,
      items: [
        { action: 'add', label: 'new-skill' },
        { action: 'remove', label: 'old-skill' },
      ],
    })))
    const catalogBtn = screen.getByRole('button', { name: /最近变动：技能清单已更新（\+600）/ })
    expect(catalogBtn.textContent).toContain('+new-skill')
    expect(catalogBtn.textContent).toContain(`${MINUS}old-skill`)

    rerender(cardElement(withShift({
      reason: 'instructions-changed',
      seq: 47,
      deltaTokens: 900,
      items: [{ action: 'add', label: 'packages/foo/AGENTS.md' }],
    })))
    const rulesBtn = screen.getByRole('button', { name: /最近变动：项目规范已更新（\+900）/ })
    expect(rulesBtn.textContent).toContain('+packages/foo/AGENTS.md')

    rerender(cardElement(withShift({ reason: 'compaction', seq: 48, deltaTokens: -42_000 })))
    expect(screen.getByText(fill(zh['contextHealth.shift.compaction'], { tokenDelta: MINUS + '42K' }))).toBeTruthy()

    rerender(cardElement(withShift(undefined)))
    expect(screen.queryByText(/最近变动/)).toBeNull()
  })

  it('5b. shows the shift banner independently of the fold state without triggering a hover tooltip', () => {
    render(cardElement(makeR2bSnapshot({
      level: 'ok',
      breakdown: {
        ...DEFAULT_R2B_BREAKDOWN,
        lastStaticShift: { reason: 'compaction', seq: 7, deltaTokens: -42_000 },
      },
    })))

    // Folded by default, yet the banner is already visible.
    expect(screen.queryByText(zh['contextHealth.breakdown.title'])).toBeNull()
    const bannerText = screen.getByText(fill(zh['contextHealth.shift.compaction'], { tokenDelta: MINUS + '42K' }))
    fireEvent.mouseEnter(bannerText.parentElement as HTMLElement)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('6a. never renders NaN or Infinity for a zero-occupancy snapshot', () => {
    const zeroBuckets: R2bBuckets = {
      systemPromptTokens: 0,
      toolsDefTokens: 0,
      conversationAndInjectedTokens: 0,
      activeReasoningTokens: 0,
      toolCallsAndResultsTokens: 0,
    }
    const { container } = render(cardElement(makeR2bSnapshot({
      level: 'ok',
      staleCount: 0,
      buckets: zeroBuckets,
      breakdown: breakdownFor(zeroBuckets),
    })))
    fireEvent.click(screen.getByRole('button', { name: /占用构成/ }))

    const text = container.textContent ?? ''
    expect(text).not.toContain('NaN')
    expect(text).not.toContain('Infinity')
    expect(text).not.toContain('undefined')
  })

  it('6b. ships complete zh/en dictionaries for every new key without Chinese leaking into English', () => {
    const prefixes = ['contextHealth.breakdown.', 'contextHealth.shift.', 'contextHealth.bar.', 'contextHealth.toggle.']
    const zhKeys = Object.keys(zh).filter(key => prefixes.some(prefix => key.startsWith(prefix)))
    const enKeys = Object.keys(en).filter(key => prefixes.some(prefix => key.startsWith(prefix)))
    expect(zhKeys.length).toBeGreaterThan(0)
    expect([...enKeys].sort()).toEqual([...zhKeys].sort())

    for (const key of zhKeys) {
      const english = (en as Record<string, string>)[key]
      expect(typeof english).toBe('string')
      expect(english.length).toBeGreaterThan(0)
      expect(/[\u4e00-\u9fff]/u.test(english)).toBe(false)
    }

    for (const key of R2B_REQUIRED_KEYS) {
      expect(zh).toHaveProperty(key)
      expect(en).toHaveProperty(key)
    }
  })

  it('formats sub-cent health amounts consistently without rounding 0.006 up to 0.01 or leaking -0.00', () => {
    expect(formatHealthAmount(0, 'CNY')).toBe('￥0.00')
    expect(formatHealthAmount(-1e-12, 'CNY', { signed: true })).toBe('￥0.00')
    expect(formatHealthAmount(0.006, 'CNY')).toBe('<￥0.01')
    expect(formatHealthAmount(0.006, 'USD', { signed: true })).toBe('+<$0.01')
    expect(formatHealthAmount(0.0002, 'CNY', { preciseSmall: true })).toBe('<￥0.001')
    expect(formatHealthAmount(0.005, 'CNY', { preciseSmall: true })).toBe('￥0.005')
  })

  it('renders compact zero-loss compaction window badge with HoverHint and enables one-click compact', () => {
    const base = makeR2bSnapshot({ level: 'ok' })
    const painlessSnap: SessionContextHealthSnapshot = {
      ...base,
      economics: {
        ...base.economics,
        breakEvenTurns: 2,
        breakEvenBreakdown: {
          estimatedPostTokens: 20_000,
          estimatedCapex: 0.02,
          estimatedSavingPerTurn: 0.01,
          retainRatioSource: 'default-basic',
          cachePenaltyWaived: true,
        },
        painlessCompactionWindow: {
          active: true,
          missFromMs: 15 * 60_000,
          idleMs: 22 * 60_000,
          lastTurnEndedAt: base.computedAt - 22 * 60_000,
        },
      },
      axes: {
        ...base.axes,
        locality: {
          ...base.axes.locality,
          cacheIdleExpiryMs: 15 * 60_000,
          cacheIdleExpirySource: 'fitted',
        },
      },
    }
    expect(shouldOfferManualCompact(painlessSnap)).toBe(true)

    const { container } = render(cardElement(painlessSnap))
    const badge = container.querySelector('[data-painless-compaction-window="active"]')
    expect(badge).not.toBeNull()
    expect(badge?.textContent).toBe(zh['contextHealth.kpi.painlessBadge'])
    expect(screen.getByRole('button', { name: zh['contextHealth.kpi.painlessHintAria'] })).toBeTruthy()
  })
})
