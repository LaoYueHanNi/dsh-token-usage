// @vitest-environment jsdom
/**
 * Client UI tests for Step 2A Global Context Health Summary (T6):
 * 1. Top 8 KPI overview cards (`OverviewBoard`) remain completely untouched
 *    (no extra loss pills or extra cards injected).
 * 2. Dedicated main page (`variant="page"`) exposes a top-level peer view
 *    switch ("Token 用量" | "上下文体检") sharing the filter bar; clicking
 *    "上下文体检" opens the full-width context review view, conditional
 *    unscanned notice shows only when `unscannedSessions > 0` and invokes
 *    `openPluginSettings`, and switching back to "Token 用量" supports
 *    abnormal filtering + extra-loss sorting in Sessions.
 * 3. Settings panel (`variant="panel"`) stays a pure billing view with zero
 *    context health UI: no top-level "上下文体检" switch, only the 5 original
 *    detail tabs, and no health badges / "仅看异常" / "额外损耗" in Sessions.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { TokenUsageSection } from '../src/client/TokenUsageSection.tsx'
import { clearUiPrefsCache } from '../src/client/ui-prefs.ts'
import {
  ABNORMAL_REVIEW_PAGE_SIZE,
  formatHealthAmount,
  GlobalAdvisorySection,
  GlobalContextHealthPanel,
  groupAbnormalRowsByProject,
  paginateAdvisoryGroups,
} from '../src/client/GlobalContextHealthPanel.tsx'
import { zh } from '../src/client/locales.ts'
import type { GlobalContextHealthOverview, SessionUsageRow, UsageSummary } from '../src/wire.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => {
  const { cloneElement, useState } = await import('react')
  return {
    IconWarningOutlineRegular: () => <span data-icon="warn" />,
    Toast: ({ text }: { text: string }) => <div role="status">{text}</div>,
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

const now = Date.now()

const SAMPLE_SESSION_ROWS: SessionUsageRow[] = [
  {
    sessionId: 'sess-crit-priced',
    title: '重构定价关联模块',
    cwd: '/code/dsh-token-usage',
    totals: { requests: 18, inputTokens: 40_000, outputTokens: 8_000, cacheReadTokens: 120_000, cacheWriteTokens: 0 },
    cost: 4.5,
    firstTime: now - 3_600_000,
    lastTime: now - 600_000,
    modelSummary: 'deepseek-chat',
    contextHealth: {
      version: 1,
      peakContextTokens: 112_000,
      avoidableWaste: 1.28,
      prefixRetention: 0.48,
      staleDragCost: 0.90,
      cacheWasteCost: 0.38,
      failedRetryCost: 0,
      effectivePressure: 0.88,
      healthLevel: 'critical',
      triggerReason: 'multiplier-pressure-x-locality',
      currency: 'CNY',
      pricingReliable: true,
      contextWindow: 128_000,
      activeContextTokens: 112_000,
      oldToolRatio: 0.72,
      latestCompactionPageFaults: 0,
    },
  },
  {
    sessionId: 'sess-crit-unpriced',
    title: '本地模型长日志排查',
    cwd: '/code/local-eval',
    totals: { requests: 12, inputTokens: 80_000, outputTokens: 4_000, cacheReadTokens: 60_000, cacheWriteTokens: 0 },
    cost: 0,
    firstTime: now - 7_200_000,
    lastTime: now - 1_200_000,
    modelSummary: 'custom-vllm-70b',
    contextHealth: {
      version: 1,
      peakContextTokens: 105_000,
      avoidableWaste: null,
      prefixRetention: 0.86,
      staleDragCost: null,
      cacheWasteCost: null,
      failedRetryCost: null,
      effectivePressure: 0.82,
      healthLevel: 'critical',
      triggerReason: 'axis-rot',
      currency: null,
      pricingReliable: false,
      contextWindow: 128_000,
      activeContextTokens: 105_000,
      oldToolRatio: 0.82,
      latestCompactionPageFaults: 0,
    },
  },
  {
    sessionId: 'sess-ok',
    title: '快速文档校对',
    cwd: '/code/docs',
    totals: { requests: 4, inputTokens: 4_000, outputTokens: 1_000, cacheReadTokens: 10_000, cacheWriteTokens: 0 },
    cost: 0.12,
    firstTime: now - 1_800_000,
    lastTime: now - 300_000,
    modelSummary: 'deepseek-chat',
    contextHealth: {
      version: 1,
      peakContextTokens: 14_000,
      avoidableWaste: 0,
      prefixRetention: 0.96,
      staleDragCost: 0,
      cacheWasteCost: 0,
      failedRetryCost: 0,
      effectivePressure: 0.12,
      healthLevel: 'ok',
      triggerReason: 'healthy',
      currency: 'CNY',
      pricingReliable: true,
      contextWindow: 128_000,
      activeContextTokens: 14_000,
      oldToolRatio: 0.05,
      latestCompactionPageFaults: 0,
    },
  },
  {
    sessionId: 'sess-unscanned',
    title: '旧版本遗留会话',
    cwd: '/code/legacy',
    totals: { requests: 6, inputTokens: 12_000, outputTokens: 2_000, cacheReadTokens: 20_000, cacheWriteTokens: 0 },
    cost: 0.65,
    firstTime: now - 86_400_000,
    lastTime: now - 60_000,
    modelSummary: 'deepseek-chat',
  },
]

function makeOverview(unscannedSessions: number): GlobalContextHealthOverview {
  return {
    totalSessions: 3 + unscannedSessions,
    scannedSessions: 3,
    unscannedSessions,
    distribution: { ok: 1, warn: 0, critical: 2 },
    extraLossByCurrency: [
      {
        currency: 'CNY',
        total: 1.28,
        oldToolReread: 0.90,
        cacheMissDiff: 0.38,
        retry: 0,
        pricedSessionCount: 2,
        scannedSessionCost: 4.62,
      },
    ],
    unpricedAbnormalCount: 1,
    aggregates: {
      avgOldToolRatio: 0.53,
      avgCacheReuseRate: 0.77,
      highPressureSessionCount: 2,
    },
    abnormalSessions: [
      {
        sessionId: 'sess-crit-priced',
        title: '重构定价关联模块',
        cwd: '/code/dsh-token-usage',
        modelSummary: 'glm-5.4 +1',
        rawModelSummary: 'remote-magpie/zhipu/glm-5.4 +1',
        modelTrail: [
          { model: 'deepseek-v4.1-flash', rawModel: 'remote-magpie/qwen/deepseek-v4.1-flash', provider: 'remote-magpie', turns: 4 },
          { model: 'glm-5.4', rawModel: 'remote-magpie/zhipu/glm-5.4', provider: 'remote-magpie', turns: 8 },
          { model: 'glm-5.4', rawModel: 'zhipu-coding/glm-5.4', provider: 'zhipu-coding', turns: 3 },
        ],
        modelTrailSource: 'persisted',
        healthLevel: 'critical',
        triggerReason: 'multiplier-pressure-x-locality',
        currency: 'CNY',
        pricingReliable: true,
        extraLossTotal: 1.28,
        oldToolReread: 0.90,
        cacheMissDiff: 0.38,
        retryCost: 0,
        activeContextTokens: 112_000,
        contextWindow: 128_000,
        effectivePressure: 0.88,
        oldToolRatio: 0.72,
        prefixRetention: 0.48,
        latestCompactionPageFaults: 0,
        modelSwitchCount: 2,
        lastTime: now - 600_000,
      },
      {
        sessionId: 'sess-crit-unpriced',
        title: '本地模型长日志排查',
        cwd: '/code/local-eval',
        modelSummary: 'custom-vllm-70b',
        healthLevel: 'critical',
        triggerReason: 'axis-rot',
        currency: null,
        pricingReliable: false,
        extraLossTotal: null,
        oldToolReread: null,
        cacheMissDiff: null,
        retryCost: null,
        activeContextTokens: 105_000,
        contextWindow: 128_000,
        effectivePressure: 0.82,
        oldToolRatio: 0.82,
        prefixRetention: 0.86,
        latestCompactionPageFaults: 0,
        modelSwitchCount: 0,
        lastTime: now - 1_200_000,
      },
    ],
    abnormalTotalCount: 2,
  }
}

function makeSummary(unscannedSessions: number): UsageSummary {
  return {
    dataDir: '/tmp/token-usage',
    costState: 'ready',
    currency: 'CNY',
    usdExchangeRate: 7.2,
    totalCost: 5.27,
    unpricedModels: ['custom-vllm-70b'],
    modelResolutions: [],
    pricing: {
      'deepseek-chat': {
        default: { inputPerMillion: 2, outputPerMillion: 8, cacheReadPerMillion: 0.2 },
      },
    },
    total: {
      requests: 40,
      inputTokens: 136_000,
      outputTokens: 15_000,
      cacheReadTokens: 210_000,
      cacheWriteTokens: 0,
      failures: 0,
      compactions: 0,
    },
    byDay: [
      {
        day: '2026-11-28',
        totals: { requests: 40, inputTokens: 136_000, outputTokens: 15_000, cacheReadTokens: 210_000, cacheWriteTokens: 0 },
      },
    ],
    byHour: [],
    byModel: [
      {
        model: 'deepseek-chat',
        totals: { requests: 28, inputTokens: 56_000, outputTokens: 11_000, cacheReadTokens: 150_000, cacheWriteTokens: 0 },
        cost: 5.27,
      },
    ],
    byProvider: [
      {
        provider: 'deepseek',
        totals: { requests: 28, inputTokens: 56_000, outputTokens: 11_000, cacheReadTokens: 150_000, cacheWriteTokens: 0 },
        cost: 5.27,
      },
    ],
    rateRows: [],
    auxRows: [],
    aux: {
      total: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      totalCost: 0,
      byKind: [],
    },
    web: { calls: 0, failures: 0, byTool: [] },
    recent: [],
    sessionRows: SAMPLE_SESSION_ROWS,
    projectRows: [
      {
        name: 'dsh-token-usage',
        cwd: '/code/dsh-token-usage',
        sessionCount: 1,
        totals: SAMPLE_SESSION_ROWS[0]!.totals,
        cost: 4.5,
      },
    ],
    contextHealthOverview: makeOverview(unscannedSessions),
  }
}

function mockFetchOnce(payload: UsageSummary): void {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })))
}

afterEach(() => {
  cleanup()
  clearUiPrefsCache()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Step 2A Global Context Health — Client UI (T6)', () => {
  it('exposes peer "Token 用量 | 上下文体检" switch on main page while keeping top 8 overview cards untouched', async () => {
    mockFetchOnce(makeSummary(1))
    const openPluginSettings = vi.fn()
    const openSession = vi.fn(() => true)
    Element.prototype.scrollIntoView = vi.fn()

    const { container } = render(
      <TokenUsageSection
        t={t}
        variant="page"
        contextHealthEnabled
        sessionListed={() => true}
        openSession={openSession}
        openPluginSettings={openPluginSettings}
      />,
    )

    // Main page exposes peer view tabs at top; starts on "Token 用量".
    const usageTab = await screen.findByRole('tab', { name: 'Token 用量' })
    const contextTab = screen.getByRole('tab', { name: '上下文体检' })
    expect(usageTab.getAttribute('aria-selected')).toBe('true')
    expect(contextTab.getAttribute('aria-selected')).toBe('false')
    expect(container.querySelector('[data-page-view="context"]')).toBeNull()

    // Top 8 overview cards contain zero extra-loss text/badges.
    const overviewHeading = screen.getByText('请求数')
    const overviewBoard = overviewHeading.closest('[class*="board"]') ?? overviewHeading.parentElement?.parentElement?.parentElement
    expect(overviewBoard?.textContent).toContain('费用')
    expect(overviewBoard?.textContent).not.toContain('累计额外损耗')
    expect(overviewBoard?.textContent).not.toContain('未体检')

    // Healthy and unscanned session rows stay quiet (no health badge), abnormal rows show badges.
    const okRow = container.querySelector('[data-session-row="sess-ok"]')
    const unscannedRow = container.querySelector('[data-session-row="sess-unscanned"]')
    const critPricedRow = container.querySelector('[data-session-row="sess-crit-priced"]')
    const critUnpricedRow = container.querySelector('[data-session-row="sess-crit-unpriced"]')
    expect(okRow?.querySelector('[data-session-health-badge]')).toBeNull()
    expect(unscannedRow?.querySelector('[data-session-health-badge]')).toBeNull()
    expect(critPricedRow?.querySelector('[data-session-health-badge]')?.textContent).toContain('异常 · 损耗 ￥1.28')
    expect(critUnpricedRow?.querySelector('[data-session-health-badge]')?.textContent).toContain('异常 · 旧输出 82%')

    // Switch to dedicated "上下文体检" full-page view.
    fireEvent.click(contextTab)
    await waitFor(() => {
      expect(container.querySelector('[data-page-view="context"]')).not.toBeNull()
    })
    expect(contextTab.getAttribute('aria-selected')).toBe('true')

    // Context Checkup replaces the model selector with the cause selector while keeping the shared project selector.
    expect(screen.queryByRole('button', { name: '模型' })).toBeNull()
    expect(screen.getByRole('button', { name: '项目' })).not.toBeNull()
    const reasonBtn = screen.getByRole('button', { name: '问题原因' })
    expect(reasonBtn).not.toBeNull()
    // Compact 2-line review row: long reason sentence moves into short Tag button tooltip; model switch Tag stays in header row.
    expect(screen.queryByText(zh['contextHealth.reason.multiplier-pressure-x-locality'])).toBeNull()
    const causeTagBtn = screen.getByRole('button', { name: '满载且缓存失稳' })
    expect(causeTagBtn.getAttribute('title')).toBe(zh['contextHealth.reason.multiplier-pressure-x-locality'])
    const switchTagBtn = screen.getByRole('button', { name: '切模型 2 次' })
    const switchTooltip = switchTagBtn.getAttribute('title') ?? ''
    expect(switchTooltip).toContain('模型切换轨迹：')
    expect(switchTooltip).toContain('deepseek-v4.1-flash (源：remote-magpie/qwen/deepseek-v4.1-flash · 4 轮)')
    expect(switchTooltip).toContain('glm-5.4 (源：remote-magpie/zhipu/glm-5.4 · 8 轮)')
    expect(switchTooltip).toContain('glm-5.4 (源：zhipu-coding/glm-5.4 · 3 轮)')

    // Row 2 displays latest pricing model ID + "+x" trigger button; clicking opens switch timeline modal with exact turn numbers.
    const rowModelTrigger = container.querySelector('[data-abnormal-session="sess-crit-priced"] [data-row-model-summary]') as HTMLElement
    expect(rowModelTrigger?.tagName).toBe('BUTTON')
    expect(rowModelTrigger?.textContent).toBe('glm-5.4 +2')
    expect(rowModelTrigger?.getAttribute('title')).toContain('源模型：zhipu-coding/glm-5.4')
    fireEvent.click(rowModelTrigger)
    const switchDialog = document.querySelector('[data-model-switch-dialog]')
    expect(switchDialog).not.toBeNull()
    expect(switchDialog?.textContent).toContain('共切换 2 次 · 主会话 15 轮')
    expect(switchDialog?.textContent).toContain('初始 · 第 1–4 轮（共 4 轮）')
    expect(switchDialog?.textContent).toContain('第 5 轮切入 · 第 5–12 轮（共 8 轮）')
    expect(switchDialog?.textContent).toContain('第 13 轮切入 · 第 13–15 轮（共 3 轮）')
    expect(switchDialog?.textContent).toContain('源模型：remote-magpie/qwen/deepseek-v4.1-flash')
    expect(switchDialog?.textContent).toContain('当前')
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    await waitFor(() => {
      expect(document.querySelector('[data-model-switch-dialog]')).toBeNull()
    })

    // Clicking an inline cause Tag toggles the corresponding reason filter and clears on second click.
    fireEvent.click(causeTagBtn)
    await waitFor(() => {
      const visible = Array.from(container.querySelectorAll('[data-abnormal-session]'))
        .map(el => el.getAttribute('data-abnormal-session'))
      expect(visible).toEqual(['sess-crit-priced'])
      expect(screen.getByRole('button', { name: '满载且缓存失稳' }).getAttribute('aria-pressed')).toBe('true')
    })
    fireEvent.click(screen.getByRole('button', { name: '满载且缓存失稳' }))
    await waitFor(() => {
      expect(container.querySelectorAll('[data-abnormal-session]')).toHaveLength(2)
      expect(screen.getByRole('button', { name: '满载且缓存失稳' }).getAttribute('aria-pressed')).toBe('false')
    })

    // Clicking the inline model-switch Tag toggles 'model-switch' filter and second click clears it.
    fireEvent.click(screen.getByRole('button', { name: '切模型 2 次' }))
    await waitFor(() => {
      const visible = Array.from(container.querySelectorAll('[data-abnormal-session]'))
        .map(el => el.getAttribute('data-abnormal-session'))
      expect(visible).toEqual(['sess-crit-priced'])
      expect(screen.getByRole('button', { name: '切模型 2 次' }).getAttribute('aria-pressed')).toBe('true')
    })
    fireEvent.click(screen.getByRole('button', { name: '切模型 2 次' }))
    await waitFor(() => {
      expect(container.querySelectorAll('[data-abnormal-session]')).toHaveLength(2)
    })

    // Filter by cause ("中途切模型") via top dropdown narrows the review list to only sess-crit-priced.
    fireEvent.click(reasonBtn)
    fireEvent.click(screen.getByRole('option', { name: '中途切模型' }))
    await waitFor(() => {
      const visible = Array.from(container.querySelectorAll('[data-abnormal-session]'))
        .map(el => el.getAttribute('data-abnormal-session'))
      expect(visible).toEqual(['sess-crit-priced'])
    })
    // Reset cause filter back to all causes.
    fireEvent.click(screen.getByRole('button', { name: '问题原因' }))
    fireEvent.click(screen.getByRole('option', { name: '全部原因' }))
    await waitFor(() => {
      expect(container.querySelectorAll('[data-abnormal-session]')).toHaveLength(2)
    })

    // Conditional unscanned notice is visible and triggers openPluginSettings.
    const notice = container.querySelector('[data-unscanned-notice]')
    expect(notice).not.toBeNull()
    expect(notice?.textContent).toContain('还有 1 个历史会话未体检')
    fireEvent.click(screen.getByRole('button', { name: '前往设置扫描 ↗' }))
    expect(openPluginSettings).toHaveBeenCalledTimes(1)

    // Clicking the session title text does NOT jump away; only the explicit "查看 ↗" button opens it.
    fireEvent.click(screen.getByText('重构定价关联模块'))
    expect(openSession).not.toHaveBeenCalled()
    const openButtons = screen.getAllByRole('button', { name: '查看 ↗' })
    fireEvent.click(openButtons[0]!)
    expect(openSession).toHaveBeenCalledWith('sess-crit-priced')

    // Redundant "在会话列表中筛选查看全部 ↗" link has been removed from Context Checkup toolbar.
    expect(screen.queryByRole('button', { name: '在会话列表中筛选查看全部 ↗' })).toBeNull()

    // Switch back to "Token 用量", filter abnormal sessions, and sort by "额外损耗".
    fireEvent.click(usageTab)
    await waitFor(() => {
      expect(usageTab.getAttribute('aria-selected')).toBe('true')
    })
    fireEvent.click(screen.getByRole('button', { name: '仅看异常 (2)' }))
    fireEvent.click(screen.getByRole('button', { name: '额外损耗' }))
    await waitFor(() => {
      const renderedRows = Array.from(container.querySelectorAll('[data-session-row]'))
        .map(el => el.getAttribute('data-session-row'))
      expect(renderedRows).toEqual(['sess-crit-priced', 'sess-crit-unpriced'])
    })

    // Turn off "仅看异常" while keeping "额外损耗" sort: unscanned row sinks to bottom with "未体检".
    fireEvent.click(screen.getByRole('button', { name: '仅看异常 (2)' }))
    await waitFor(() => {
      const rows = Array.from(container.querySelectorAll('[data-session-row]'))
        .map(el => el.getAttribute('data-session-row'))
      expect(rows).toEqual(['sess-crit-priced', 'sess-crit-unpriced', 'sess-ok', 'sess-unscanned'])
    })
    expect(container.querySelector('[data-session-row="sess-unscanned"]')?.textContent).toContain('未体检')
  })

  it('hides unscanned notice when unscannedSessions === 0 on main page', async () => {
    mockFetchOnce(makeSummary(0))

    const { container } = render(
      <TokenUsageSection
        t={t}
        variant="page"
        contextHealthEnabled
      />,
    )

    fireEvent.click(await screen.findByRole('tab', { name: '上下文体检' }))
    await waitFor(() => {
      expect(container.querySelector('[data-global-context-health-panel]')).not.toBeNull()
    })
    expect(container.querySelector('[data-unscanned-notice]')).toBeNull()
  })

  it('disables peer "上下文体检" tab and session context health controls by default when Beta is off', async () => {
    mockFetchOnce(makeSummary(1))

    const { container } = render(
      <TokenUsageSection
        t={t}
        variant="page"
      />,
    )

    await screen.findByText('重构定价关联模块')
    expect(screen.queryByRole('tab', { name: '上下文体检' })).toBeNull()
    expect(container.querySelector('[data-global-context-health-panel]')).toBeNull()
    expect(screen.queryByRole('button', { name: /仅看异常/ })).toBeNull()
    expect(screen.queryByRole('button', { name: '额外损耗' })).toBeNull()
    expect(container.querySelector('[data-session-health-badge]')).toBeNull()
  })

  it('keeps Settings panel completely free of context health UI', async () => {
    mockFetchOnce(makeSummary(1))

    const { container } = render(
      <TokenUsageSection
        t={t}
        variant="panel"
      />,
    )

    await screen.findByRole('button', { name: '按会话' })
    // No top-level "上下文体检" switch and no 6th "上下文" tab in Settings.
    expect(screen.queryByRole('tab', { name: '上下文体检' })).toBeNull()
    expect(screen.queryByRole('button', { name: '上下文' })).toBeNull()
    expect(container.querySelector('[data-global-context-health-panel]')).toBeNull()

    // Sessions tab in Settings stays pure billing: no "仅看异常", no "额外损耗" sort, no health badges.
    fireEvent.click(screen.getByRole('button', { name: '按会话' }))
    await waitFor(() => {
      expect(container.querySelector('[data-session-row="sess-crit-priced"]')).not.toBeNull()
    })
    expect(screen.queryByRole('button', { name: /仅看异常/ })).toBeNull()
    expect(screen.queryByRole('button', { name: '额外损耗' })).toBeNull()
    expect(container.querySelector('[data-session-health-badge]')).toBeNull()
  })

  it('paginates abnormal sessions review in GlobalContextHealthPanel and resets to page 1 on filter/sort changes', async () => {
    const totalAbnormal = 25
    const rows = Array.from({ length: totalAbnormal }, (_, i) => ({
      sessionId: `sess-page-${String(i + 1)}`,
      title: `异常会话 #${String(i + 1)}`,
      cwd: '/code/dsh-token-usage',
      modelSummary: 'deepseek-chat',
      healthLevel: (i < 13 ? 'critical' : 'warn') as 'critical' | 'warn',
      triggerReason: 'axis-rot' as const,
      currency: 'CNY' as const,
      pricingReliable: true,
      extraLossTotal: 10 - i * 0.1,
      oldToolReread: 5,
      cacheMissDiff: 0,
      retryCost: 0,
      activeContextTokens: 80_000,
      contextWindow: 128_000,
      effectivePressure: 0.62,
      oldToolRatio: 0.5,
      prefixRetention: 0.9,
      latestCompactionPageFaults: 0,
      modelSwitchCount: 0,
      lastTime: now - i * 1_000,
    }))
    const overview: GlobalContextHealthOverview = {
      totalSessions: totalAbnormal,
      scannedSessions: totalAbnormal,
      unscannedSessions: 0,
      distribution: { ok: 0, warn: 12, critical: 13 },
      extraLossByCurrency: [],
      unpricedAbnormalCount: 0,
      aggregates: { avgOldToolRatio: 0.5, avgCacheReuseRate: 0.9, highPressureSessionCount: 0 },
      abnormalSessions: rows,
      abnormalTotalCount: totalAbnormal,
    }

    const { container } = render(
      <GlobalContextHealthPanel
        overview={overview}
        fullPage
        t={t}
      />,
    )

    // Page 1 shows first ABNORMAL_REVIEW_PAGE_SIZE (10) items.
    const visibleIds = (): string[] =>
      Array.from(container.querySelectorAll('[data-abnormal-session]')).map(el => el.getAttribute('data-abnormal-session') ?? '')

    expect(visibleIds()).toHaveLength(ABNORMAL_REVIEW_PAGE_SIZE)
    expect(visibleIds()[0]).toBe('sess-page-1')
    expect(visibleIds()[9]).toBe('sess-page-10')
    expect(screen.getAllByText('第 1–10 / 共 25 个').length).toBeGreaterThan(0)

    const prevBtn = screen.getByRole('button', { name: '上一页' }) as HTMLButtonElement
    const nextBtn = screen.getByRole('button', { name: '下一页' }) as HTMLButtonElement
    expect(prevBtn.disabled).toBe(true)
    expect(nextBtn.disabled).toBe(false)

    // Navigate to page 2 via "下一页".
    fireEvent.click(nextBtn)
    await waitFor(() => {
      expect(visibleIds()[0]).toBe('sess-page-11')
    })
    expect(visibleIds()).toHaveLength(ABNORMAL_REVIEW_PAGE_SIZE)
    expect(visibleIds()[9]).toBe('sess-page-20')
    expect(prevBtn.disabled).toBe(false)

    // Jump directly to page 3 (last page, 5 rows).
    fireEvent.click(screen.getByRole('button', { name: '第 3 页' }))
    await waitFor(() => {
      expect(visibleIds()).toHaveLength(5)
    })
    expect(visibleIds()[0]).toBe('sess-page-21')
    expect(visibleIds()[4]).toBe('sess-page-25')
    expect(nextBtn.disabled).toBe(true)

    // Switching severity filter resets back to page 1 (showing first 10 of 12 warn items).
    fireEvent.click(screen.getByRole('button', { name: '预警 (12)' }))
    await waitFor(() => {
      expect(visibleIds()).toHaveLength(ABNORMAL_REVIEW_PAGE_SIZE)
      expect(visibleIds()[0]).toBe('sess-page-14')
    })
    expect(screen.getAllByText('第 1–10 / 共 12 个').length).toBeGreaterThan(0)
  })

  it('filters the abnormal list by project via the in-list dropdown, defaulting to all projects', () => {
    const { container } = render(
      <GlobalContextHealthPanel overview={makeOverview(0)} fullPage t={t} />,
    )
    const visible = (): (string | null)[] =>
      Array.from(container.querySelectorAll('[data-abnormal-session]'))
        .map(el => el.getAttribute('data-abnormal-session'))

    // Default: all projects, flat list in the current sort order (no project grouping wrappers).
    expect(visible()).toEqual(['sess-crit-priced', 'sess-crit-unpriced'])
    expect(container.querySelector('[data-abnormal-project]')).toBeNull()
    const trigger = screen.getByRole('button', { name: '按项目筛选' })
    expect(trigger.textContent).toContain('全部项目')

    // Options come from the projects present in the current result set.
    fireEvent.click(trigger)
    expect(screen.getByRole('option', { name: 'dsh-token-usage' })).toBeTruthy()
    expect(screen.getByRole('option', { name: 'local-eval' })).toBeTruthy()
    // Default counts cover all projects: both abnormal rows are critical.
    expect(screen.getByRole('button', { name: '全部异常 (2)' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '异常 (2)' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '预警 (0)' })).toBeTruthy()
    // The dropdown is searchable: typing narrows the option list.
    const search = screen.getByPlaceholderText('搜索项目…')
    fireEvent.change(search, { target: { value: 'local' } })
    expect(screen.getByRole('option', { name: 'local-eval' })).toBeTruthy()
    expect(screen.queryByRole('option', { name: 'dsh-token-usage' })).toBeNull()
    fireEvent.change(search, { target: { value: 'zzz' } })
    expect(screen.queryByRole('option')).toBeNull()
    expect(screen.getByText('无匹配项目')).toBeTruthy()
    fireEvent.change(search, { target: { value: 'local' } })
    fireEvent.click(screen.getByRole('option', { name: 'local-eval' }))
    expect(visible()).toEqual(['sess-crit-unpriced'])
    expect(screen.getByRole('button', { name: '按项目筛选' }).textContent).toContain('local-eval')
    // Severity counts follow the selected project instead of staying at the global totals.
    expect(screen.getByRole('button', { name: '全部异常 (1)' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '异常 (1)' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '预警 (0)' })).toBeTruthy()

    // Sorting remains active while a project is selected.
    fireEvent.click(screen.getByRole('button', { name: '最近活跃' }))
    expect(visible()).toEqual(['sess-crit-unpriced'])

    // Back to all projects restores the full flat list.
    fireEvent.click(screen.getByRole('button', { name: '按项目筛选' }))
    fireEvent.click(screen.getByRole('option', { name: '全部项目' }))
    expect(screen.getByRole('button', { name: '按项目筛选' }).textContent).toContain('全部项目')
    expect(visible()).toHaveLength(2)
    expect(screen.getByRole('button', { name: '全部异常 (2)' })).toBeTruthy()
  })

  it('shows latest canonical model +x trigger for fallback/4-hop sessions and keeps single-model plain text with hover source', async () => {
    const overview: GlobalContextHealthOverview = {
      totalSessions: 2,
      scannedSessions: 2,
      unscannedSessions: 0,
      distribution: { ok: 0, warn: 1, critical: 1 },
      extraLossByCurrency: [],
      unpricedAbnormalCount: 2,
      aggregates: { avgOldToolRatio: 0.4, avgCacheReuseRate: 0.9, highPressureSessionCount: 0 },
      abnormalTotalCount: 2,
      abnormalSessions: [
        {
          sessionId: 'sess-many-hops',
          title: '多次切模型排查',
          cwd: '/code/app',
          modelSummary: 'glm-5.4 +1',
          modelTrail: [
            { model: 'deepseek-v4.1-flash', rawModel: 'remote/deepseek-v4.1-flash', turns: 2 },
            { model: 'glm-5.4', rawModel: 'remote/glm-5.4', turns: 3 },
            { model: 'deepseek-chat', rawModel: 'remote/deepseek-chat', turns: 4 },
            { model: 'glm-5.4', rawModel: 'coding/glm-5.4', turns: 5 },
          ],
          modelTrailSource: 'fallback',
          healthLevel: 'critical',
          triggerReason: 'axis-rot',
          currency: null,
          pricingReliable: false,
          extraLossTotal: null,
          oldToolReread: null,
          cacheMissDiff: null,
          retryCost: null,
          activeContextTokens: 90_000,
          contextWindow: 128_000,
          effectivePressure: 0.7,
          oldToolRatio: 0.5,
          prefixRetention: 0.8,
          latestCompactionPageFaults: 0,
          modelSwitchCount: 3,
          lastTime: now - 1000,
        },
        {
          sessionId: 'sess-single-aliased',
          title: '单模型别名显示',
          cwd: '/code/app',
          modelSummary: 'glm-5.4',
          modelTrail: [
            { model: 'glm-5.4', rawModel: 'remote-magpie/zhipu/glm-5.4', turns: 6 },
          ],
          modelTrailSource: 'persisted',
          healthLevel: 'warn',
          triggerReason: 'axis-rot',
          currency: null,
          pricingReliable: false,
          extraLossTotal: null,
          oldToolReread: null,
          cacheMissDiff: null,
          retryCost: null,
          activeContextTokens: 50_000,
          contextWindow: 128_000,
          effectivePressure: 0.4,
          oldToolRatio: 0.45,
          prefixRetention: 0.95,
          latestCompactionPageFaults: 0,
          modelSwitchCount: 0,
          lastTime: now - 2000,
        },
      ],
    }

    const { container } = render(
      <GlobalContextHealthPanel
        overview={overview}
        fullPage
        t={t}
      />,
    )

    const manyModelTrigger = container.querySelector('[data-abnormal-session="sess-many-hops"] [data-row-model-summary]') as HTMLElement
    expect(manyModelTrigger?.tagName).toBe('BUTTON')
    expect(manyModelTrigger?.textContent).toBe('glm-5.4 +3')
    fireEvent.click(manyModelTrigger)
    const fallbackDialog = document.querySelector('[data-model-switch-dialog]')
    expect(fallbackDialog?.textContent).toContain('当前序列基于历史账本按最后活跃时间估算')
    expect(fallbackDialog?.textContent).toContain('累计 4 轮')
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))

    const singleModelSpan = container.querySelector('[data-abnormal-session="sess-single-aliased"] [data-row-model-summary]') as HTMLElement
    expect(singleModelSpan?.tagName).toBe('SPAN')
    expect(singleModelSpan?.textContent).toBe('· glm-5.4')
    expect(singleModelSpan?.getAttribute('title')).toBe('源模型：remote-magpie/zhipu/glm-5.4')
  })

  it('shows neutral unavailable-logs notice without scan CTA once post-scan unscanned sessions remain', () => {
    const overview: GlobalContextHealthOverview = {
      ...makeOverview(9),
      totalSessions: 272,
      scannedSessions: 263,
      unscannedSessions: 9,
      unscannedReason: 'unavailable-logs',
    }
    const openSettings = vi.fn()

    const { container } = render(
      <GlobalContextHealthPanel
        overview={overview}
        fullPage
        onOpenPluginSettings={openSettings}
        t={t}
      />,
    )

    const notice = container.querySelector('[data-unscanned-notice="unavailable-logs"]')
    expect(notice).not.toBeNull()
    expect(notice?.textContent).toContain('已扫描全部可读会话；另有 9 个历史会话缺少原始日志或无法读取')
    expect(screen.queryByRole('button', { name: '前往设置扫描 ↗' })).toBeNull()
  })

  it('splits abnormal review and active compaction advisories into a side-by-side detail grid below the summary card', () => {
    const overviewWithAdvisories: GlobalContextHealthOverview = {
      ...makeOverview(0),
      advisories: {
        total: 1,
        warnCount: 0,
        criticalCount: 1,
        accepted: 0,
        declined: 0,
        ignored: 0,
        turnEnded: 0,
        advisoryOnly: 1,
        acceptanceRate: null,
        totalSavedTokens: 0,
        rows: [
          {
            id: 'adv-1',
            ts: now - 30_000,
            sessionId: 'sess-crit-priced',
            sessionTitle: '重构定价关联模块',
            level: 'critical',
            triggerReason: 'axis-pressure',
            occupancyPct: 92,
            outcome: 'advisory-only',
          },
        ],
      },
    }

    const { container, rerender } = render(
      <GlobalContextHealthPanel
        overview={overviewWithAdvisories}
        fullPage
        t={t}
      />,
    )

    const summaryCard = container.querySelector('[data-context-health-summary-card]')
    const detailGrid = container.querySelector('[data-context-health-detail-grid]')
    const abnormalCard = container.querySelector('[data-abnormal-review-card]')
    const advisoryCard = container.querySelector('[data-global-advisory-section]')

    expect(summaryCard).not.toBeNull()
    expect(detailGrid).not.toBeNull()
    expect(abnormalCard).not.toBeNull()
    expect(advisoryCard).not.toBeNull()
    expect(summaryCard?.contains(abnormalCard)).toBe(false)
    expect(detailGrid?.children).toHaveLength(2)
    expect(detailGrid?.contains(abnormalCard)).toBe(true)
    expect(detailGrid?.contains(advisoryCard)).toBe(true)

    // Without advisories, the detail grid falls back to a single-card row.
    rerender(
      <GlobalContextHealthPanel
        overview={makeOverview(0)}
        fullPage
        t={t}
      />,
    )
    const singleGrid = container.querySelector('[data-context-health-detail-grid]')
    expect(singleGrid?.children).toHaveLength(1)
    expect(container.querySelector('[data-global-advisory-section]')).toBeNull()
  })

  it('groups active compaction advisories by session with concise summary rows and opens a detail dialog on click', () => {
    const overviewWithGroupedAdvisories: GlobalContextHealthOverview = {
      ...makeOverview(0),
      advisories: {
        total: 3,
        warnCount: 1,
        criticalCount: 2,
        accepted: 1,
        declined: 1,
        ignored: 0,
        turnEnded: 0,
        advisoryOnly: 1,
        acceptanceRate: 0.5,
        totalSavedTokens: 42_000,
        rows: [
          {
            id: 'adv-a-1',
            ts: now - 10_000,
            sessionId: 'sess-alpha',
            sessionTitle: '插件市场下载统计突增',
            cwd: '/code/dsh-token-usage',
            model: 'deepseek-chat',
            level: 'critical',
            triggerReason: 'axis-pressure',
            occupancyPct: 97,
            activeTokens: 124_000,
            outcome: 'accepted',
            reason: '当前处于阶段收尾，适合主动压缩释放历史工具输出',
            compactionStatus: 'succeeded',
            savedTokens: 42_000,
          },
          {
            id: 'adv-a-2',
            ts: now - 60_000,
            sessionId: 'sess-alpha',
            sessionTitle: '插件市场下载统计突增',
            level: 'warn',
            triggerReason: 'host-prune-only',
            occupancyPct: 89,
            activeTokens: 108_000,
            outcome: 'declined',
            reason: '正在比对前序日志细节，暂缓压缩',
            cooldownSteps: 3,
          },
          {
            id: 'adv-b-1',
            ts: now - 30_000,
            sessionId: 'sess-beta',
            sessionTitle: '重构定价关联模块',
            level: 'critical',
            triggerReason: 'axis-rot',
            occupancyPct: 91,
            activeTokens: 110_000,
            outcome: 'advisory-only',
          },
        ],
      },
    }

    const { container } = render(
      <GlobalContextHealthPanel
        overview={overviewWithGroupedAdvisories}
        fullPage
        t={t}
      />,
    )

    const groups = container.querySelectorAll('[data-advisory-session-group]')
    expect(groups).toHaveLength(2)
    expect(groups[0]?.getAttribute('data-advisory-session-group')).toBe('sess-alpha')
    expect(groups[0]?.textContent).toContain('插件市场下载统计突增')
    expect(groups[0]?.textContent).toContain('2 条')
    // Groups start collapsed and head shows the per-outcome tally.
    expect(groups[0]?.querySelector('[data-advisory-group-tally]')?.textContent).toContain('已同意 1')
    expect(groups[0]?.querySelector('[data-advisory-group-tally]')?.textContent).toContain('已否决 1')
    expect(groups[0]?.querySelector('[data-advisory-group-tally]')?.textContent).toContain('严重 1')
    expect(groups[0]?.querySelector('[data-advisory-group-tally]')?.textContent).toContain('警告 1')
    expect(groups[1]?.querySelector('[data-advisory-group-tally]')?.textContent).toContain('纯提醒 1')
    expect(groups[1]?.getAttribute('data-advisory-session-group')).toBe('sess-beta')
    const alphaToggle = groups[0]?.querySelector('button[aria-expanded]') as HTMLElement
    expect(alphaToggle.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('[data-advisory-row="adv-a-1"]')).toBeNull()
    fireEvent.click(alphaToggle)
    expect(alphaToggle.getAttribute('aria-expanded')).toBe('true')

    // Summary row shows only severity level, model decision, and time (no detailed reason/result inline).
    const firstRow = container.querySelector('[data-advisory-row="adv-a-1"]') as HTMLElement
    expect(firstRow).not.toBeNull()
    expect(firstRow.textContent).toContain('严重')
    expect(firstRow.textContent).toContain('已同意')
    expect(firstRow.textContent).not.toContain('当前处于阶段收尾')
    expect(firstRow.textContent).not.toContain('释放 42K')

    // Clicking the summary row opens the anchored detail popover near the clicked row.
    firstRow.getBoundingClientRect = () => ({
      left: 620,
      top: 220,
      right: 980,
      bottom: 252,
      width: 360,
      height: 32,
      x: 620,
      y: 220,
      toJSON: () => ({}),
    })
    fireEvent.click(firstRow)
    const dialog = document.querySelector('[data-advisory-detail-dialog]') as HTMLElement | null
    expect(dialog).not.toBeNull()
    expect(dialog?.style.top).toBe('260px')
    expect(dialog?.textContent).toContain('窗口压力 · 97%')
    expect(dialog?.textContent).toContain('当前处于阶段收尾，适合主动压缩释放历史工具输出')
    expect(dialog?.textContent).toContain('释放 42K')
    expect(dialog?.textContent).toContain('deepseek-chat')

    // Clicking the same row again toggles the popover closed.
    fireEvent.click(firstRow)
    expect(document.querySelector('[data-advisory-detail-dialog]')).toBeNull()

    // Re-open and close via close button.
    fireEvent.click(firstRow)
    expect(document.querySelector('[data-advisory-detail-dialog]')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(document.querySelector('[data-advisory-detail-dialog]')).toBeNull()

    // Collapsing a session group hides its rows; expanding restores them.
    fireEvent.click(alphaToggle)
    expect(alphaToggle.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('[data-advisory-row="adv-a-1"]')).toBeNull()
    fireEvent.click(alphaToggle)
    expect(container.querySelector('[data-advisory-row="adv-a-1"]')).not.toBeNull()
  })

  it('keeps hook order stable in GlobalAdvisorySection when compact mode toggles advisories.total between 0 and >0', () => {
    const emptyAdvisories = {
      total: 0,
      warnCount: 0,
      criticalCount: 0,
      accepted: 0,
      declined: 0,
      ignored: 0,
      turnEnded: 0,
      advisoryOnly: 0,
      acceptanceRate: null,
      totalSavedTokens: 0,
      rows: [],
    }
    const nonEmptyAdvisories = {
      ...emptyAdvisories,
      total: 1,
      criticalCount: 1,
      advisoryOnly: 1,
      rows: [
        {
          id: 'adv-hook-1',
          ts: now - 5_000,
          sessionId: 'sess-hook',
          sessionTitle: 'Hook 稳定性回归',
          level: 'critical' as const,
          triggerReason: 'axis-pressure' as const,
          occupancyPct: 95,
          outcome: 'advisory-only' as const,
        },
      ],
    }

    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { container, rerender } = render(
      <GlobalAdvisorySection
        advisories={emptyAdvisories}
        compact
        canOpen={() => false}
        t={t}
      />,
    )
    expect(container.querySelector('[data-global-advisory-section]')).toBeNull()

    rerender(
      <GlobalAdvisorySection
        advisories={nonEmptyAdvisories}
        compact
        canOpen={() => false}
        t={t}
      />,
    )
    expect(container.querySelector('[data-global-advisory-section]')).not.toBeNull()
    expect(container.querySelector('[data-advisory-row="adv-hook-1"]')).toBeNull()
    const hookGroupToggle = container.querySelector('[data-global-advisory-section] button[aria-expanded]') as HTMLElement
    fireEvent.click(hookGroupToggle)
    expect(container.querySelector('[data-advisory-row="adv-hook-1"]')).not.toBeNull()

    rerender(
      <GlobalAdvisorySection
        advisories={emptyAdvisories}
        compact
        canOpen={() => false}
        t={t}
      />,
    )
    expect(container.querySelector('[data-global-advisory-section]')).toBeNull()

    const hookErrors = consoleErrorSpy.mock.calls.filter(args =>
      args.some(arg => typeof arg === 'string' && /hook/i.test(arg)),
    )
    expect(hookErrors).toHaveLength(0)
  })
})

describe('paginateAdvisoryGroups', () => {
  const group = (sessionId: string, rowCount: number) => ({
    sessionId,
    sessionTitle: sessionId,
    latestTs: 0,
    rows: Array.from({ length: rowCount }, () => ({} as never)),
  })

  it('caps each page at nine session groups and never splits a group', () => {
    const groups = Array.from({ length: 14 }, (_, i) => group(`s${i}`, (i % 3) + 1))
    const pages = paginateAdvisoryGroups(groups)
    expect(pages.map(page => page.length)).toEqual([9, 5])
    expect(pages[0]?.map(g => g.sessionId)).toEqual(['s0', 's1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'])
    expect(pages[1]?.map(g => g.sessionId)).toEqual(['s9', 's10', 's11', 's12', 's13'])
  })

  it('returns no pages for an empty list', () => {
    expect(paginateAdvisoryGroups([])).toEqual([])
  })
})

describe('groupAbnormalRowsByProject', () => {
  const row = (sessionId: string, cwd?: string) =>
    ({ sessionId, ...(cwd === undefined ? {} : { cwd }) }) as never

  it('clusters rows by project in first-seen order while keeping row order inside each group', () => {
    const groups = groupAbnormalRowsByProject([
      row('s1', '/code/alpha'),
      row('s2', '/code/beta'),
      row('s3', '/code/alpha'),
      row('s4'),
      row('s5', '/repo/.dsh/gitworktree/feat'),
      row('s6', '/repo'),
      row('s7', '/other/alpha'),
    ])
    expect(groups.map(g => [g.label, g.rows.map(r => r.sessionId)])).toEqual([
      ['alpha', ['s1', 's3', 's7']],
      ['beta', ['s2']],
      [undefined, ['s4']],
      ['repo', ['s5', 's6']],
    ])
    expect(groups[0]?.title).toBe('/code/alpha')
    expect(groups[3]?.title).toBe('/repo')
    // Rows without cwd get a non-empty key distinct from the "all projects" value.
    expect(groups[2]?.key).not.toBe('')
  })

  it('folds empty-string and whitespace cwd into the untitled bucket without colliding with all-projects', () => {
    const groups = groupAbnormalRowsByProject([
      row('s1', ''),
      row('s2', '   '),
      row('s3'),
    ])
    expect(groups).toHaveLength(1)
    expect(groups[0]?.label).toBeUndefined()
    expect(groups[0]?.key).not.toBe('')
    expect(groups[0]?.rows.map(r => r.sessionId)).toEqual(['s1', 's2', 's3'])
  })

  it('resets list scrollTop on pagination, skips sentinel values in search, and ignores IME Enter while composing', () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({
      sessionId: `sess-scroll-${String(i + 1)}`,
      title: `会话 ${String(i + 1)}`,
      cwd: i === 0 ? '' : '/code/project-a',
      modelSummary: 'deepseek-chat',
      healthLevel: 'critical' as const,
      triggerReason: 'axis-rot' as const,
      currency: 'CNY' as const,
      pricingReliable: true,
      extraLossTotal: 1,
      oldToolReread: 1,
      cacheMissDiff: 0,
      retryCost: 0,
      activeContextTokens: 80_000,
      contextWindow: 128_000,
      effectivePressure: 0.62,
      oldToolRatio: 0.5,
      prefixRetention: 0.9,
      latestCompactionPageFaults: 0,
      modelSwitchCount: 0,
      lastTime: now - i * 1_000,
    }))
    const overview: GlobalContextHealthOverview = {
      totalSessions: 12,
      scannedSessions: 12,
      unscannedSessions: 0,
      distribution: { ok: 0, warn: 0, critical: 12 },
      extraLossByCurrency: [],
      unpricedAbnormalCount: 0,
      aggregates: { avgOldToolRatio: 0.5, avgCacheReuseRate: 0.9, highPressureSessionCount: 0 },
      abnormalSessions: rows,
      abnormalTotalCount: 12,
    }
    const { container } = render(<GlobalContextHealthPanel overview={overview} fullPage t={t} />)

    // Pagination resets internal list scrollTop back to 0.
    const listEl = container.querySelector('[role="list"]') as HTMLDivElement
    listEl.scrollTop = 240
    fireEvent.click(screen.getByRole('button', { name: '下一页' }))
    expect(listEl.scrollTop).toBe(0)

    // Searching English internal sentinel "untitled" must not match the Chinese "未指定目录" label,
    // and pressing Enter while IME is composing must not commit/close the dropdown.
    fireEvent.click(screen.getByRole('button', { name: '按项目筛选' }))
    const searchInput = screen.getByPlaceholderText('搜索项目…')
    fireEvent.change(searchInput, { target: { value: 'untitled' } })
    expect(screen.queryByRole('option', { name: '未指定目录' })).toBeNull()

    fireEvent.change(searchInput, { target: { value: 'project-a' } })
    const composingEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    Object.defineProperty(composingEnter, 'isComposing', { value: true })
    searchInput.dispatchEvent(composingEnter)
    expect(screen.getByPlaceholderText('搜索项目…')).toBeTruthy()
  })

  it('formats sub-cent health amounts uniformly with <0.01 cutoff and clamps floating-point residue to 0.00', () => {
    expect(formatHealthAmount(0, 'CNY')).toBe('￥0.00')
    expect(formatHealthAmount(1e-12, 'CNY')).toBe('￥0.00')
    expect(formatHealthAmount(0.004, 'CNY')).toBe('<￥0.01')
    expect(formatHealthAmount(0.006, 'CNY')).toBe('<￥0.01')
    expect(formatHealthAmount(0.0099, 'USD')).toBe('<$0.01')
    expect(formatHealthAmount(0.01, 'CNY')).toBe('￥0.01')
  })
})
