// @vitest-environment jsdom
/**
 * Client UI tests for single-session context health enhancements (Step 1):
 * 1. Preserves original 6 KPI cards & 4-bucket billing strip with zero intrusion;
 * 2. Places the standalone ContextHealthCard directly below the live request pool;
 * 3. Renders top-toolbar health pill with smooth scroll + auto-expand axes;
 * 4. Renders expandable Compaction ROI + working-set page-fault audit badge in RequestPool;
 * 5. Handles unpriced degradation, cold/empty session state, and tree-scope main-session note.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatsProjection } from '@deepseek-ai/dsh-session-stats/client'
import { UsageView } from '../src/client/UsageView.tsx'
import { clearUsageViewCache } from '../src/client/usage-view-cache.ts'
import { CONTEXT_HEALTH_SECTION_ID } from '../src/client/ContextHealthCard.tsx'
import { zh } from '../src/client/locales.ts'
import type { SessionContextHealthSnapshot, SessionRequestDetails, UsageSummary } from '../src/wire.ts'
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
    fireEvent.mouseEnter(basisTrigger)
    expect(screen.getByRole('tooltip').textContent).toContain('超过 3 轮用户对话')
    fireEvent.mouseLeave(basisTrigger)

    // Addition #2: Compaction row ROI badge omits "0 faults" noise and expands plain-language details in place.
    const roiBtn = screen.getByRole('button', { name: /减负 142K · 净省 ¥1\.84/ })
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
