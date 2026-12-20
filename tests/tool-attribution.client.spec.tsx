// @vitest-environment jsdom
/**
 * Client UI tests for Tool / MCP Token Attribution:
 * 1. GlobalContextHealthPanel: renders full-width Tool / MCP ranking below
 *    detailGrid, supports By Tool / By Source toggle, source filters, sort modes,
 *    inspector detail updates, clickable Top 3 sessions, unpriced '—' masking,
 *    and seamless legacy omission when `overview.toolAttribution` is absent.
 * 2. ContextHealthCard (single-session): keeps [占用构成] as first toggle,
 *    defaults `[工具消耗 (N)]` collapsed, expands on click to show per-tool
 *    ranking + per-turn attribution (`第 N 轮`) + Trajectory inspect trigger,
 *    and verifies English locale parity with zero Chinese or sensitive text.
 */

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { ContextHealthCard } from '../src/client/ContextHealthCard.tsx'
import { GlobalContextHealthPanel } from '../src/client/GlobalContextHealthPanel.tsx'
import { ToolAttributionPanel } from '../src/client/ToolAttributionPanel.tsx'
import { en, zh } from '../src/client/locales.ts'
import type {
  GlobalContextHealthOverview,
  SessionContextHealthSnapshot,
  ToolAttributionItem,
} from '../src/wire.ts'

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

function makeTranslator(dict: Record<string, string>): TranslateNS<'token-usage'> {
  return ((key: string, params?: Record<string, unknown>): string => {
    const template = dict[key] ?? key
    return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
  }) as TranslateNS<'token-usage'>
}

const tZh = makeTranslator(zh as Record<string, string>)
const tEn = makeTranslator(en as Record<string, string>)

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const GLOBAL_OVERVIEW_SAMPLE: GlobalContextHealthOverview = {
  totalSessions: 4,
  scannedSessions: 4,
  unscannedSessions: 0,
  distribution: { ok: 2, warn: 1, critical: 1 },
  extraLossByCurrency: [{
    currency: 'CNY',
    total: 2.1,
    oldToolReread: 1.8,
    cacheMissDiff: 0.3,
    retry: 0,
    pricedSessionCount: 4,
    scannedSessionCost: 12.0,
  }],
  unpricedAbnormalCount: 0,
  aggregates: {
    avgOldToolRatio: 0.45,
    avgCacheReuseRate: 0.78,
    highPressureSessionCount: 1,
  },
  abnormalSessions: [],
  abnormalTotalCount: 2,
  toolAttribution: {
    currency: 'CNY',
    scannedSessionsWithTools: 4,
    totalCalls: 42,
    totalOutTokens: 185_000,
    rereadTokens: 1_900_000,
    rereadCost: 0.38,
    unpricedCalls: 0,
    schemaTokensBySource: {
      'mcp:github': 18_400,
      builtin: 4_200,
      plugin: 2_100,
    },
    items: [
      {
        toolName: 'mcp__github__search_issues',
        sourceKind: 'mcp',
        sourceId: 'mcp:github',
        sourceName: 'MCP · github',
        serverName: 'github',
        calls: 12,
        schemaTokens: 1_800,
        totalOutTokens: 84_000,
        avgOutTokens: 7_000,
        peakOutTokens: 24_000,
        retainedTurnsSum: 120,
        avgRetainedTurns: 10,
        peakRetainedTurns: 24,
        rereadTokens: 960_000,
        peakRereadTokens: 480_000,
        peakRereadOutTokens: 24_000,
        peakRereadTurns: 20,
        rereadCost: 0.19,
        sizeBuckets: [2, 5, 3, 2],
        topSessions: [
          {
            sessionId: 'sess-alpha',
            title: '排查 PR 自动化卡点',
            calls: 7,
            rereadTokens: 600_000,
            peakRereadTokens: 480_000,
            rereadCost: 0.12,
          },
          {
            sessionId: 'sess-beta',
            title: '检索上游 Issues',
            calls: 5,
            rereadTokens: 360_000,
            rereadCost: 0.07,
          },
        ],
      },
      {
        toolName: 'read_file',
        sourceKind: 'builtin',
        sourceId: 'builtin',
        sourceName: 'builtin',
        calls: 25,
        schemaTokens: 900,
        totalOutTokens: 90_000,
        avgOutTokens: 3_600,
        peakOutTokens: 14_000,
        retainedTurnsSum: 150,
        avgRetainedTurns: 6,
        rereadTokens: 820_000,
        rereadCost: 0.16,
        sizeBuckets: [10, 11, 4, 0],
        topSessions: [
          {
            sessionId: 'sess-gamma',
            title: '重构统计导出逻辑',
            calls: 25,
            rereadTokens: 820_000,
            rereadCost: 0.16,
          },
        ],
      },
      {
        toolName: 'plugin_lint_check',
        sourceKind: 'plugin',
        sourceId: 'plugin',
        sourceName: 'plugin',
        calls: 5,
        schemaTokens: 2_100,
        totalOutTokens: 11_000,
        avgOutTokens: 2_200,
        peakOutTokens: 4_000,
        retainedTurnsSum: 15,
        avgRetainedTurns: 3,
        rereadTokens: 120_000,
        rereadCost: 0.03,
        sizeBuckets: [3, 2, 0, 0],
      },
    ],
    sourceTopSessions: {
      'mcp:github': [
        { sessionId: 'sess-alpha', title: '排查 PR 自动化卡点', calls: 7, rereadTokens: 600_000, rereadCost: 0.12 },
      ],
    },
  },
}

function makeSessionSnapshot(overrides: Partial<SessionContextHealthSnapshot> = {}): SessionContextHealthSnapshot {
  return {
    sessionId: 'sess-live-1',
    computedAt: 1_700_000_000_000,
    lastSeq: 30,
    isStreamingStale: false,
    currency: 'CNY',
    pricingReliable: true,
    level: 'warn',
    materialityGateApplied: false,
    triggerReason: 'axis-rot',
    composition: {
      source: 'official-projection',
      contextWindow: 128_000,
      activeTokens: 64_000,
      compactionTriggerTokens: 80_000,
      compactionHeadroomTokens: 16_000,
      outputReserveTokens: 8_192,
      buckets: {
        systemAndToolsDefTokens: 10_000,
        systemPromptTokens: 6_000,
        toolsDefTokens: 4_000,
        conversationAndInjectedTokens: 24_000,
        activeReasoningTokens: 4_000,
        toolCallsAndResultsTokens: 26_000,
      },
      breakdown: {
        staticBasis: 'official-projection',
        fixed: {
          system: { tokens: 6_000 },
          tools: { tokens: 4_000, totalCount: 0, groups: [], topTools: [] },
        },
        dynamic: {
          conversationTokens: 24_000,
          injectedTokens: 0,
          injectedByCategory: [],
          summaryTokens: 0,
          summaryCount: 0,
        },
      },
    },
    avoidableWaste: {
      total: 0.24,
      shareOfSessionCost: 0.12,
      cacheWasteCost: 0.04,
      staleDragCost: 0.20,
      failedRetryCost: 0,
    },
    economics: {
      turnFloorCost: 0.02,
      tokensToTrigger: 16_000,
      estimatedTurnsToTrigger: 6,
      breakEvenTurns: 4,
      breakEvenBreakdown: {
        estimatedPostTokens: 12_000,
        estimatedCapex: 0.04,
        estimatedSavingPerTurn: 0.01,
        retainRatioSource: 'default-basic',
      },
    },
    axes: {
      locality: { level: 'ok', steadyTurnCount: 8, recentAvgPrefixRetention: 0.9, cacheWasteCost: 0.04 },
      rot: {
        level: 'warn',
        graceTurnsTau: 3,
        basis: 'user-turn',
        staleCount: 1,
        staleTokens: 18_000,
        rotRatio: 0.28,
        staleTaxRatio: 0.10,
        staleDragCost: 0.20,
        topStaleItems: [],
      },
      pressure: { level: 'ok', effectivePressure: 0.8, latestCompactionPageFaults: 0 },
    },
    compactionRois: [],
    toolAttribution: {
      totalCalls: 9,
      totalOutTokens: 32_000,
      rereadTokens: 224_000,
      rereadCost: 0.045,
      schemaTokensBySource: { 'mcp:github': 2_600, builtin: 1_400 },
      items: [
        {
          toolName: 'mcp__github__get_file',
          sourceKind: 'mcp',
          sourceId: 'mcp:github',
          sourceName: 'MCP · github',
          serverName: 'github',
          calls: 4,
          schemaTokens: 1_100,
          totalOutTokens: 22_000,
          avgOutTokens: 5_500,
          peakOutTokens: 12_000,
          retainedTurnsSum: 32,
          avgRetainedTurns: 8,
          rereadTokens: 176_000,
          rereadCost: 0.035,
          sizeBuckets: [1, 2, 1, 0],
          topCalls: [
            {
              turnNumber: 4,
              seq: 19,
              callId: 'call-gh-4',
              outTokens: 12_000,
              retainedTurns: 10,
              rereadTokens: 120_000,
              rereadCost: 0.024,
            },
          ],
        },
        {
          toolName: 'read_file',
          sourceKind: 'builtin',
          sourceId: 'builtin',
          sourceName: 'builtin',
          calls: 5,
          schemaTokens: 700,
          totalOutTokens: 10_000,
          avgOutTokens: 2_000,
          peakOutTokens: 3_500,
          retainedTurnsSum: 24,
          avgRetainedTurns: 4.8,
          rereadTokens: 48_000,
          rereadCost: 0.01,
          sizeBuckets: [3, 2, 0, 0],
          topCalls: [
            {
              turnNumber: 2,
              seq: 9,
              callId: 'call-rf-2',
              outTokens: 3_500,
              retainedTurns: 7,
              rereadTokens: 24_500,
              rereadCost: 0.005,
            },
          ],
        },
      ],
    },
    ...overrides,
  }
}

describe('Tool / MCP Token Attribution Client UI', () => {
  it('renders a compact re-read token ranking below detailGrid and opens a deep-dive modal on row click', () => {
    const onSessionOpen = vi.fn()
    const { container } = render(
      <GlobalContextHealthPanel
        overview={GLOBAL_OVERVIEW_SAMPLE}
        onSessionOpen={onSessionOpen}
        t={tZh}
      />,
    )

    // detailGrid structure stays unchanged (1 abnormal card when advisories omitted).
    const detailGrid = container.querySelector('[data-context-health-detail-grid]')
    expect(detailGrid?.children).toHaveLength(1)

    const section = container.querySelector('[data-global-tool-attribution-section]') as HTMLElement
    expect(section).toBeTruthy()
    expect(within(section).getByText('工具 / MCP 重读量排行')).toBeTruthy()
    expect(section.querySelector('[data-tool-attr-total]')?.textContent).toBe('1.9M tok')
    // Hovering the `?` help badge explains how re-read tokens are computed.
    const helpBadge = section.querySelector('[data-tool-attr-help]') as HTMLElement
    expect(helpBadge).toBeTruthy()
    fireEvent.mouseEnter(helpBadge)
    expect(document.body.textContent).toContain('输出体积 × 滞留步数')
    fireEvent.mouseLeave(helpBadge)

    // Sorted by rereadTokens descending: mcp__github__search_issues (960K) > read_file (820K) > plugin_lint_check (120K)
    const rows = Array.from(section.querySelectorAll('[data-tool-attr-row]'))
    expect(rows.map(r => r.getAttribute('data-tool-attr-row'))).toEqual([
      'tool:mcp__github__search_issues',
      'tool:read_file',
      'tool:plugin_lint_check',
    ])
    expect(rows[0]?.textContent).toContain('960K tok')
    expect(rows[1]?.textContent).toContain('820K tok')
    expect(rows[2]?.textContent).toContain('120K tok')

    // Main card stays minimal before clicking: no open popover, KPI cards, or monetary noise.
    expect(document.querySelector('[data-tool-attr-dialog]')).toBeNull()
    expect(section.textContent).not.toContain('￥')

    // Click #1 tool to open anchored detail popover with single-call peak re-read & clickable top session
    fireEvent.click(rows[0]!)
    const dialog = document.querySelector('[data-tool-attr-dialog]') as HTMLElement
    expect(dialog).toBeTruthy()
    expect(dialog.querySelector('[data-tool-metric="peak-reread"]')?.textContent).toContain('480K tok')
    expect(dialog.querySelector('[data-tool-metric="peak-reread"]')?.textContent).toContain('24K × 20 步')
    expect(dialog.querySelector('[data-tool-metric="amp"]')?.textContent).toContain('×11.4（最长滞留 24 步）')
    expect(dialog.querySelector('[data-tool-metric="amp"]')?.textContent).not.toContain('均')
    expect(dialog.querySelector('[data-tool-attr-buckets]')).toBeTruthy()

    const topSession = dialog.querySelector('[data-tool-attr-session="sess-alpha"]') as HTMLElement
    expect(topSession.textContent).toContain('单次最高 480K')
    fireEvent.click(within(topSession).getByRole('button', { name: '打开' }))
    expect(onSessionOpen).toHaveBeenCalledWith('sess-alpha')
    expect(document.querySelector('[data-tool-attr-dialog]')).toBeNull()

    // Switch grouping to "按来源"
    fireEvent.click(section.querySelector('[data-tool-attr-group="source"]')!)
    const sourceRows = Array.from(section.querySelectorAll('[data-tool-attr-row]'))
    expect(sourceRows.map(r => r.getAttribute('data-tool-attr-row'))).toEqual([
      'src:mcp:github',
      'src:builtin',
      'src:plugin',
    ])
    expect(sourceRows[0]?.textContent).toContain('MCP · github')
    expect(sourceRows[0]?.textContent).toContain('960K tok')

    // Source filter `MCP` narrows to MCP entries only and keeps header total aligned with filtered share denominator
    fireEvent.click(section.querySelector('[data-tool-attr-filter="mcp"]')!)
    expect(section.querySelector('[data-tool-attr-row="src:builtin"]')).toBeNull()
    expect(section.querySelector('[data-tool-attr-row="src:mcp:github"]')).toBeTruthy()
    expect(section.querySelector('[data-tool-attr-total]')?.textContent).toBe('960K tok')
  })

  it('auto-recovers source filter when data narrows to a single source and displays pruned/prior-call modal details cleanly', () => {
    const { container, rerender } = render(
      <GlobalContextHealthPanel
        overview={GLOBAL_OVERVIEW_SAMPLE}
        t={tZh}
      />,
    )
    const section = container.querySelector('[data-global-tool-attribution-section]') as HTMLElement
    // Select MCP filter first
    fireEvent.click(section.querySelector('[data-tool-attr-filter="mcp"]')!)
    expect(section.querySelectorAll('[data-tool-attr-row]')).toHaveLength(1)

    // Switch time range to a dataset that only has a builtin tool (with pruned peak & prior-day carry-over re-read)
    const narrowedOverview: GlobalContextHealthOverview = {
      ...GLOBAL_OVERVIEW_SAMPLE,
      toolAttribution: {
        ...GLOBAL_OVERVIEW_SAMPLE.toolAttribution!,
        totalCalls: 0,
        totalOutTokens: 0,
        rereadTokens: 42_000,
        items: [{
          toolName: 'read_file',
          sourceKind: 'builtin',
          sourceId: 'builtin',
          sourceName: 'builtin',
          calls: 0,
          totalOutTokens: 0,
          avgOutTokens: 0,
          peakOutTokens: 0,
          retainedTurnsSum: 4,
          avgRetainedTurns: 0,
          peakRetainedTurns: 4,
          rereadTokens: 42_000,
          peakRereadTokens: 42_000,
          peakRereadOutTokens: 20_000,
          peakRereadTurns: 4,
          rereadCost: null,
          sizeBuckets: [0, 0, 0, 0],
        }],
      },
    }
    rerender(<GlobalContextHealthPanel overview={narrowedOverview} t={tZh} />)

    // Filter chips are hidden for single-source data, yet rows render cleanly instead of deadlocking on empty state.
    expect(section.querySelector('[data-tool-attr-filter]')).toBeNull()
    const narrowedRows = section.querySelectorAll('[data-tool-attr-row]')
    expect(narrowedRows).toHaveLength(1)
    expect(narrowedRows[0]?.getAttribute('data-tool-attr-row')).toBe('tool:read_file')

    // Open popover: pruned peak shows pruned subtitle, prior-call re-read hides empty 0-bucket section and uses clear origin copy.
    fireEvent.click(narrowedRows[0]!)
    const dialog = document.querySelector('[data-tool-attr-dialog]') as HTMLElement
    expect(dialog.querySelector('[data-tool-metric="peak-reread"]')?.textContent).toContain('含剪枝')
    expect(dialog.querySelector('[data-tool-metric="prior-source"]')?.textContent).toContain('历史留存（当期无新调用）')
    expect(dialog.querySelector('[data-tool-metric="amp"]')?.textContent).toContain('最长 4 步')
    expect(dialog.querySelector('[data-tool-attr-buckets]')).toBeNull()
    // Clicking the active row again toggles the popover closed.
    fireEvent.click(narrowedRows[0]!)
    expect(document.querySelector('[data-tool-attr-dialog]')).toBeNull()

    // Mixed prior carry-over + fresh calls in window: avoids nonsensical `avg > max` or inflated multiplier.
    const mixedOverview: GlobalContextHealthOverview = {
      ...GLOBAL_OVERVIEW_SAMPLE,
      toolAttribution: {
        ...GLOBAL_OVERVIEW_SAMPLE.toolAttribution!,
        totalCalls: 7,
        totalOutTokens: 1_800,
        rereadTokens: 94_000,
        items: [{
          toolName: 'bash',
          sourceKind: 'builtin',
          sourceId: 'builtin',
          sourceName: 'builtin',
          calls: 7,
          totalOutTokens: 1_800,
          avgOutTokens: 251,
          peakOutTokens: 480,
          retainedTurnsSum: 348,
          avgRetainedTurns: 49.7,
          peakRetainedTurns: 11,
          rereadTokens: 94_000,
          peakRereadTokens: 21_000,
          peakRereadOutTokens: 1_900,
          peakRereadTurns: 11,
          rereadCost: 0.005,
          sizeBuckets: [7, 0, 0, 0],
        }],
      },
    }
    rerender(<GlobalContextHealthPanel overview={mixedOverview} t={tZh} />)
    fireEvent.click(section.querySelector('[data-tool-attr-row="tool:bash"]')!)
    const mixedDialog = document.querySelector('[data-tool-attr-dialog]') as HTMLElement
    const mixedAmpText = mixedDialog.querySelector('[data-tool-metric="amp"]')?.textContent ?? ''
    expect(mixedAmpText).toContain('最长 11 步（含历史留存重读）')
    expect(mixedAmpText).not.toContain('49.7')
    expect(mixedAmpText).not.toContain('×5')

    // Single call omits redundant average/max wrappers.
    const singleCallOverview: GlobalContextHealthOverview = {
      ...GLOBAL_OVERVIEW_SAMPLE,
      toolAttribution: {
        ...GLOBAL_OVERVIEW_SAMPLE.toolAttribution!,
        totalCalls: 1,
        totalOutTokens: 2_000,
        rereadTokens: 82_000,
        items: [{
          toolName: 'read',
          sourceKind: 'builtin',
          sourceId: 'builtin',
          sourceName: 'builtin',
          calls: 1,
          totalOutTokens: 2_000,
          avgOutTokens: 2_000,
          peakOutTokens: 2_000,
          retainedTurnsSum: 41,
          avgRetainedTurns: 41,
          peakRetainedTurns: 41,
          rereadTokens: 82_000,
          peakRereadTokens: 82_000,
          peakRereadOutTokens: 2_000,
          peakRereadTurns: 41,
          rereadCost: null,
          sizeBuckets: [0, 1, 0, 0],
        }],
      },
    }
    rerender(<GlobalContextHealthPanel overview={singleCallOverview} t={tZh} />)
    fireEvent.click(section.querySelector('[data-tool-attr-row="tool:read"]')!)
    const singleDialog = document.querySelector('[data-tool-attr-dialog]') as HTMLElement
    expect(singleDialog.querySelector('[data-tool-metric="output-total"]')?.textContent).toContain('1 次 · 2K')
    expect(singleDialog.querySelector('[data-tool-metric="amp"]')?.textContent).toContain('×41（滞留 41 步）')
    expect(singleDialog.querySelector('[data-tool-metric="amp"]')?.textContent).not.toContain('均')
  })

  it('omits the global section for legacy overviews lacking toolAttribution and supports show-all folding for long lists', () => {
    const legacyOverview: GlobalContextHealthOverview = {
      ...GLOBAL_OVERVIEW_SAMPLE,
      toolAttribution: undefined,
    }
    const { container, rerender } = render(
      <GlobalContextHealthPanel overview={legacyOverview} t={tZh} />,
    )
    expect(container.querySelector('[data-global-tool-attribution-section]')).toBeNull()

    const manyItems = Array.from({ length: 12 }, (_, idx) => ({
      toolName: `tool_${String(idx + 1).padStart(2, '0')}`,
      sourceKind: 'builtin' as const,
      sourceId: 'builtin',
      sourceName: 'builtin',
      calls: 2,
      totalOutTokens: (12 - idx) * 1_000,
      avgOutTokens: (12 - idx) * 500,
      peakOutTokens: (12 - idx) * 500,
      retainedTurnsSum: 10,
      avgRetainedTurns: 5,
      rereadTokens: (12 - idx) * 10_000,
      rereadCost: null,
      sizeBuckets: [2, 0, 0, 0] as [number, number, number, number],
    }))
    const longOverview: GlobalContextHealthOverview = {
      ...GLOBAL_OVERVIEW_SAMPLE,
      toolAttribution: {
        ...GLOBAL_OVERVIEW_SAMPLE.toolAttribution!,
        rereadTokens: 780_000,
        items: manyItems,
      },
    }
    rerender(<GlobalContextHealthPanel overview={longOverview} t={tZh} />)
    const section = container.querySelector('[data-global-tool-attribution-section]') as HTMLElement
    // Single source kind hides redundant filter chips.
    expect(section.querySelector('[data-tool-attr-filter]')).toBeNull()
    // Caps default rows at 10 with expand toggle.
    expect(section.querySelectorAll('[data-tool-attr-row]')).toHaveLength(10)
    const toggleBtn = section.querySelector('[data-tool-attr-toggle-more]') as HTMLElement
    expect(toggleBtn.textContent).toBe('展开全部 (12)')
    fireEvent.click(toggleBtn)
    expect(section.querySelectorAll('[data-tool-attr-row]')).toHaveLength(12)
    expect(toggleBtn.textContent).toBe('收起')
  })

  it('renders ContextHealthCard tool attribution folded by default, preserves breakdown button first, and supports zh/en parity', () => {
    const snapshot = makeSessionSnapshot()

    const { container, rerender } = render(
      <ContextHealthCard
        snapshot={snapshot}
        hasRequests
        isTreeScope={false}
        expandSignal={0}
        t={tZh}
      />,
    )

    // First toggle in `.cardActions` MUST stay `占用构成`.
    const breakdownBtn = screen.getByRole('button', { name: /占用构成/ })
    expect(breakdownBtn.parentElement?.firstElementChild).toBe(breakdownBtn)

    // Tool attribution section is folded by default.
    expect(container.querySelector('[data-tool-attribution-panel="session"]')).toBeNull()
    const toolsToggle = container.querySelector('[data-context-health-tools-toggle]') as HTMLElement
    expect(toolsToggle).toBeTruthy()
    expect(toolsToggle.getAttribute('aria-expanded')).toBe('false')
    expect(toolsToggle.textContent).toContain('工具消耗 (9)')

    // Card monetary figures use unified fullwidth `￥` (matching popover and global panels).
    expect(container.textContent).toContain('￥0.24')
    expect(container.textContent).not.toContain('¥')

    // Expand and verify re-read token ranking order (176K > 48K) + on-demand modal call inspection
    const onInspectCall = vi.fn()
    rerender(
      <ContextHealthCard
        snapshot={snapshot}
        hasRequests
        isTreeScope={false}
        expandSignal={0}
        onInspectCall={onInspectCall}
        t={tZh}
      />,
    )
    fireEvent.click(toolsToggle)
    expect(toolsToggle.getAttribute('aria-expanded')).toBe('true')
    const panel = container.querySelector('[data-tool-attribution-panel="session"]') as HTMLElement
    expect(panel).toBeTruthy()
    const sessionRows = Array.from(panel.querySelectorAll('[data-tool-attr-row]'))
    expect(sessionRows.map(r => r.getAttribute('data-tool-attr-row'))).toEqual([
      'tool:mcp__github__get_file',
      'tool:read_file',
    ])
    expect(sessionRows[0]?.textContent).toContain('176K tok')
    expect(sessionRows[1]?.textContent).toContain('48K tok')

    // Click row to open anchored popover and inspect turn #4
    fireEvent.click(sessionRows[0]!)
    const sessionDialog = document.querySelector('[data-tool-attr-dialog]') as HTMLElement
    expect(sessionDialog).toBeTruthy()
    expect(sessionDialog.querySelector('[data-tool-metric="peak-reread"]')?.textContent).toContain('120K tok')
    expect(within(sessionDialog).getByText('第 4 轮')).toBeTruthy()
    fireEvent.click(within(sessionDialog).getByRole('button', { name: '定位' }))
    expect(onInspectCall).toHaveBeenCalledWith('call-gh-4', 19)
    expect(document.querySelector('[data-tool-attr-dialog]')).toBeNull()

    // Verify English locale renders cleanly with zero untranslated zh text.
    rerender(
      <ContextHealthCard
        snapshot={snapshot}
        hasRequests
        isTreeScope={false}
        expandSignal={0}
        onInspectCall={onInspectCall}
        t={tEn}
      />,
    )
    expect(toolsToggle.textContent).toContain('Tool attribution (9)')
    expect(within(panel).getByText('Tool / MCP context re-reads')).toBeTruthy()
    expect(within(panel).getByText('By source')).toBeTruthy()
  })

  it('renders 0% bar width for zero rereadTokens and closes detail popover on capture-phase external scroll only', () => {
    const zeroItems: ToolAttributionItem[] = [
      {
        toolName: 'read_file',
        sourceKind: 'builtin',
        calls: 2,
        rereadTokens: 1000,
        rereadCost: 0.01,
        totalOutTokens: 500,
        avgOutTokens: 250,
        peakOutTokens: 300,
        avgRetainedTurns: 2,
        sizeBuckets: [2, 0, 0, 0],
      },
      {
        toolName: 'zero_tool',
        sourceKind: 'builtin',
        calls: 1,
        rereadTokens: 0,
        rereadCost: 0,
        totalOutTokens: 100,
        avgOutTokens: 100,
        peakOutTokens: 100,
        avgRetainedTurns: 0,
        sizeBuckets: [1, 0, 0, 0],
      },
    ]

    const { container } = render(
      <ToolAttributionPanel
        variant="session"
        items={zeroItems}
        rereadTokens={1000}
        currency="CNY"
        t={tZh}
      />,
    )

    const zeroRow = container.querySelector('[data-tool-attr-row="tool:zero_tool"]') as HTMLElement
    const zeroFill = zeroRow.querySelector('[class*="barFill"]') as HTMLElement
    expect(zeroFill.style.width).toBe('0%')

    const activeRow = container.querySelector('[data-tool-attr-row="tool:read_file"]') as HTMLElement
    const activeFill = activeRow.querySelector('[class*="barFill"]') as HTMLElement
    expect(activeFill.style.width).toBe('100%')

    // Open popover and confirm internal scroll does not dismiss it.
    fireEvent.click(activeRow)
    const dialog = document.querySelector('[data-tool-attr-dialog]') as HTMLElement
    expect(dialog).toBeTruthy()
    act(() => {
      dialog.dispatchEvent(new Event('scroll', { bubbles: false }))
    })
    expect(document.querySelector('[data-tool-attr-dialog]')).toBeTruthy()

    // Non-bubbling scroll on a nested external container must still close via capture phase.
    const nestedScroller = document.createElement('div')
    document.body.appendChild(nestedScroller)
    try {
      act(() => {
        nestedScroller.dispatchEvent(new Event('scroll', { bubbles: false }))
      })
      expect(document.querySelector('[data-tool-attr-dialog]')).toBeNull()
    } finally {
      nestedScroller.remove()
    }
  })
})
