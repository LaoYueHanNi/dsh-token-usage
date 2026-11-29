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
import { ABNORMAL_REVIEW_PAGE_SIZE, GlobalContextHealthPanel } from '../src/client/GlobalContextHealthPanel.tsx'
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
})
