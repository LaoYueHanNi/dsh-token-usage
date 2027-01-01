// @vitest-environment jsdom
/**
 * End-to-end tests for explicit compaction deferral (`defer_compaction`),
 * persistent advisory ledger (`context-advisories.jsonl`), request/trend
 * anchoring, custom Chat tool rows, RequestPool inline companion strips,
 * TrendChart baseline advisory markers, and GlobalContextHealthPanel table.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  attachAdvisoriesToRequestDetails,
  attachAdvisoriesToRequestPoints,
  buildGlobalAdvisoryOverview,
  ContextAdvisoryLog,
  localDayKeyOf,
  type ContextAdvisoryRecord,
} from '../src/context-health/advisory-log.ts'
import { createDeferCompactionTool, DEFER_COMPACTION_TOOL_NAME } from '../src/context-health/defer-tool.ts'
import { bucketSeries, pointsOfBuckets, sequenceSeries } from '../src/trend-bucket.ts'
import {
  CompactContextToolRow,
  ContextAdvisoryNodeView,
  DeferCompactionToolRow,
} from '../src/client/CompactionToolRows.tsx'
import { ContextHealthCard, shouldOfferManualCompact } from '../src/client/ContextHealthCard.tsx'
import { GlobalContextHealthPanel } from '../src/client/GlobalContextHealthPanel.tsx'
import { RequestPoolSections } from '../src/client/RequestPool.tsx'
import { TrendChart } from '../src/client/TrendChart.tsx'
import { en, zh } from '../src/client/locales.ts'
import type {
  GlobalContextHealthOverview,
  RequestDetailView,
  RequestPoint,
  SessionContextHealthSnapshot,
} from '../src/wire.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Tooltip: ({ children }: { children: unknown }) => children,
}))

afterEach(() => {
  cleanup()
})

const makeTranslator = (dict: Record<string, string>) => ((key: string, params?: Record<string, string>) => {
  let text = dict[key] ?? key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replace(new RegExp(`\\{${k}\\}`, 'g'), v)
    }
  }
  return text
}) as never

const t = makeTranslator(zh as Record<string, string>)
const tEn = makeTranslator(en as Record<string, string>)

describe('defer_compaction tool & persistent ContextAdvisoryLog', () => {
  it('declares defer_compaction as concurrency-safe and validates brief reasons cleanly', async () => {
    const spy = vi.fn().mockReturnValue({
      status: 'recorded' as const,
      reason: '正在收尾单测',
      cooldownSteps: 6,
      advisoryLevel: 'warn' as const,
      advisoryTrigger: 'intra-turn-step-rot',
      occupancyPct: 64,
      note: 'Deferral recorded.',
    })
    const tool = createDeferCompactionTool({ recordDeferral: spy })
    expect(tool.name).toBe(DEFER_COMPACTION_TOOL_NAME)
    expect(tool.isConcurrencySafe?.({ reason: '正在收尾单测' })).toBe(true)

    const out = await tool.execute({ reason: '  正在收尾单测  ' }, { agent: { id: 'a1' } } as never)
    expect(spy).toHaveBeenCalledWith({ id: 'a1' }, { reason: '正在收尾单测' })
    expect(out).toMatchObject({ status: 'recorded', reason: '正在收尾单测', cooldownSteps: 6 })

    const callView = tool.presentCall?.({ reason: '正在收尾单测' })
    expect(callView?.title).toContain('正在收尾单测')
    const resView = tool.presentResult?.(
      { reason: '正在收尾单测' },
      { isError: false, content: [], meta: { status: 'recorded', reason: '正在收尾单测', cooldownSteps: 6 } } as never,
    )
    expect(resView?.title).toContain('正在收尾单测')
    expect(resView?.title).toContain('6 steps')
  })

  it('persists, folds by id, anchors to requests/trends, and aggregates global KPIs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dtu-adv-log-'))
    try {
      const log = new ContextAdvisoryLog(() => dir)
      const t0 = Date.parse('2026-12-08T12:30:00Z')
      const day = localDayKeyOf(t0)

      const rec1: ContextAdvisoryRecord = {
        id: 'adv_1',
        sessionId: 's-root',
        ts: t0,
        day,
        step: 14,
        model: 'deepseek-chat',
        level: 'warn',
        triggerReason: 'intra-turn-step-rot',
        occupancyPct: 64,
        activeTokens: 128_400,
        outcome: 'pending',
      }
      await log.upsert(rec1)
      // Update same id to declined
      await log.upsert({
        ...rec1,
        outcome: 'declined',
        decisionAt: t0 + 1_200,
        reason: '正在收尾单测',
        cooldownSteps: 6,
      })

      const rec2: ContextAdvisoryRecord = {
        id: 'adv_2',
        sessionId: 's-root',
        ts: t0 + 120_000,
        day,
        step: 22,
        model: 'deepseek-chat',
        level: 'critical',
        triggerReason: 'host-prune-only',
        occupancyPct: 88,
        activeTokens: 176_200,
        outcome: 'accepted',
        decisionAt: t0 + 121_000,
        reason: '单测全绿切换模块',
        retainMode: 'normal',
        compactionStatus: 'succeeded',
        savedTokens: 51_400,
      }
      await log.upsert(rec2)

      const rec3: ContextAdvisoryRecord = {
        id: 'adv_3',
        sessionId: 's-other',
        ts: t0 + 180_000,
        day,
        step: 9,
        model: 'deepseek-chat',
        level: 'warn',
        triggerReason: 'axis-rot',
        occupancyPct: 55,
        activeTokens: 98_000,
        outcome: 'advisory-only',
      }
      await log.upsert(rec3)
      const rec4: ContextAdvisoryRecord = {
        id: 'adv_4',
        sessionId: 's-other',
        ts: t0 + 240_000,
        day,
        step: 9,
        model: 'deepseek-chat',
        level: 'warn',
        triggerReason: 'host-prune-only',
        occupancyPct: 60,
        activeTokens: 75_681,
        outcome: 'turn-ended',
        decisionAt: t0 + 245_000,
      }
      await log.upsert(rec4)
      await log.flush()

      // Fresh reader reloads and folds from disk cleanly.
      const reader = new ContextAdvisoryLog(() => dir)
      const all = await reader.readAll()
      expect(all).toHaveLength(4)
      expect(all.find(r => r.id === 'adv_1')?.outcome).toBe('declined')
      expect(all.find(r => r.id === 'adv_1')?.reason).toBe('正在收尾单测')

      const sessionRecords = await reader.readForSessions(['s-root'])
      expect(sessionRecords).toHaveLength(2)

      // RequestPool anchoring attaches to the exact main requests in sequence.
      const rawDetails: RequestDetailView[] = [
        {
          id: 'r2',
          sessionId: 's-root',
          state: 'completed',
          kind: 'request',
          requestedModel: 'deepseek-chat',
          startedAt: t0 + 120_200,
          orderAt: t0 + 120_200,
          orderBasis: 'start',
          inputTokens: 176_200,
          outputTokens: 980,
          pricingStatus: 'priced',
          cache: { eligibility: 'eligible', band: 'normal', rate: 0.95 },
        },
        {
          id: 'r1',
          sessionId: 's-root',
          state: 'completed',
          kind: 'request',
          requestedModel: 'deepseek-chat',
          startedAt: t0 + 300,
          orderAt: t0 + 300,
          orderBasis: 'start',
          inputTokens: 128_400,
          outputTokens: 840,
          pricingStatus: 'priced',
          cache: { eligibility: 'eligible', band: 'normal', rate: 0.96 },
        },
      ]
      const anchoredDetails = attachAdvisoriesToRequestDetails(rawDetails, sessionRecords)
      expect(anchoredDetails[0]?.advisory?.outcome).toBe('accepted')
      expect(anchoredDetails[0]?.advisory?.savedTokens).toBe(51_400)
      expect(anchoredDetails[1]?.advisory?.outcome).toBe('declined')
      expect(anchoredDetails[1]?.advisory?.reason).toBe('正在收尾单测')

      // Trend points anchoring survives bucketing and sequence downsampling.
      const rawPoints: RequestPoint[] = [
        { time: t0 + 300, tokens: 129_240, inputTokens: 128_400, outputTokens: 840 },
        { time: t0 + 120_200, tokens: 177_180, inputTokens: 176_200, outputTokens: 980 },
      ]
      const markedPoints = attachAdvisoriesToRequestPoints(rawPoints, sessionRecords)
      const bucketed = pointsOfBuckets(bucketSeries(markedPoints))
      const seq = sequenceSeries(markedPoints, 10)
      expect(bucketed.flatMap(p => p.advisories ?? []).map(a => a.outcome)).toEqual(['declined', 'accepted'])
      expect(seq.flatMap(p => p.advisories ?? []).map(a => a.outcome)).toEqual(['declined', 'accepted'])

      // Global overview excludes advisory-only and turn-ended from acceptanceRate denominator and ignored count.
      const overview = buildGlobalAdvisoryOverview(all, {
        from: day,
        to: day,
        meta: new Map([['s-root', { title: '认证模块单测' } as never]]),
      })
      expect(overview.total).toBe(4)
      expect(overview.accepted).toBe(1)
      expect(overview.declined).toBe(1)
      expect(overview.ignored).toBe(0)
      expect(overview.turnEnded).toBe(1)
      expect(overview.advisoryOnly).toBe(1)
      expect(overview.acceptanceRate).toBeCloseTo(0.5)
      expect(overview.totalSavedTokens).toBe(51_400)
      expect(overview.rows.find(r => r.id === 'adv_2')?.sessionTitle).toBe('认证模块单测')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('transparent UI components for active compaction collaboration', () => {
  it('renders custom Chat rows for compact_context and defer_compaction with expandable details', () => {
    render(
      <>
        <DeferCompactionToolRow
          callId="c-defer"
          toolName="defer_compaction"
          phase="result"
          block={{
            kind: 'tool-result',
            call: { name: 'defer_compaction', argsRaw: JSON.stringify({ reason: '正在收尾单测' }) },
            meta: {
              status: 'recorded',
              reason: '正在收尾单测',
              cooldownSteps: 6,
              advisoryLevel: 'warn',
              occupancyPct: 64,
            },
          }}
          t={t}
        />
        <CompactContextToolRow
          callId="c-compact"
          toolName="compact_context"
          phase="result"
          block={{
            kind: 'tool-result',
            call: {
              name: 'compact_context',
              argsRaw: JSON.stringify({
                reason: '单测全绿切换模块',
                retain_recent: 'normal',
                preserve_notes: 'auth-refresh.spec.ts passed',
              }),
            },
            meta: {
              status: 'scheduled',
              mode: 'normal',
              activeTokensBefore: 176_200,
              estimatedCompactableTokens: 56_000,
            },
          }}
          t={t}
        />
      </>,
    )

    expect(screen.getByText('已否决')).toBeTruthy()
    expect(screen.getByText('「正在收尾单测」')).toBeTruthy()
    expect(screen.getByText('已同意并排期')).toBeTruthy()
    expect(screen.getByText('「单测全绿切换模块」')).toBeTruthy()
    expect(screen.getByText(/保留近期/)).toBeTruthy()

    // Expand compact_context row to inspect preserve_notes.
    fireEvent.click(screen.getByText('「单测全绿切换模块」').closest('button')!)
    expect(screen.getByText('auth-refresh.spec.ts passed')).toBeTruthy()
  })

  it('renders advisory markers and legend on TrendChart and inline companion strip in RequestPool', () => {
    const t0 = Date.parse('2026-12-08T12:30:00Z')
    const seq: RequestPoint[] = [
      {
        time: t0,
        tokens: 120_000,
        inputTokens: 10_000,
        outputTokens: 1_000,
        cacheReadTokens: 109_000,
        advisories: [{
          id: 'adv_1',
          ts: t0,
          level: 'warn',
          triggerReason: 'intra-turn-step-rot',
          occupancyPct: 64,
          outcome: 'declined',
          reason: '正在收尾单测',
        }],
      },
      {
        time: t0 + 60_000,
        tokens: 175_000,
        inputTokens: 15_000,
        outputTokens: 1_200,
        cacheReadTokens: 158_800,
        advisories: [{
          id: 'adv_2',
          ts: t0 + 60_000,
          level: 'critical',
          triggerReason: 'host-prune-only',
          occupancyPct: 88,
          outcome: 'accepted',
          reason: '单测全绿',
          savedTokens: 51_400,
        }],
      },
    ]

    const { container } = render(
      <>
        <TrendChart
          rows={[]}
          sequence={seq}
          costAvailable={false}
          t={t}
        />
        <RequestPoolSections
          focusId="s-root"
          view={{ symbol: '￥', rate: 1 }}
          details={{
            items: [
              {
                id: 'r2',
                sessionId: 's-root',
                state: 'completed',
                kind: 'request',
                requestedModel: 'deepseek-chat',
                startedAt: t0 + 60_000,
                orderAt: t0 + 60_000,
                orderBasis: 'start',
                inputTokens: 15_000,
                outputTokens: 1_200,
                cacheReadTokens: 158_800,
                pricingStatus: 'priced',
                cache: { eligibility: 'eligible', band: 'normal', rate: 0.91 },
                advisory: {
                  id: 'adv_2',
                  ts: t0 + 60_000,
                  level: 'critical',
                  triggerReason: 'host-prune-only',
                  occupancyPct: 88,
                  activeTokens: 175_000,
                  outcome: 'accepted',
                  reason: '单测全绿',
                  compactionStatus: 'succeeded',
                  savedTokens: 51_400,
                },
              },
              {
                id: 'r1',
                sessionId: 's-root',
                state: 'completed',
                kind: 'request',
                requestedModel: 'deepseek-chat',
                startedAt: t0,
                orderAt: t0,
                orderBasis: 'start',
                inputTokens: 10_000,
                outputTokens: 1_000,
                cacheReadTokens: 109_000,
                pricingStatus: 'priced',
                cache: { eligibility: 'eligible', band: 'normal', rate: 0.92 },
                advisory: {
                  id: 'adv_1',
                  ts: t0,
                  level: 'warn',
                  triggerReason: 'intra-turn-step-rot',
                  occupancyPct: 64,
                  activeTokens: 120_000,
                  outcome: 'declined',
                  reason: '正在收尾单测',
                  cooldownSteps: 6,
                },
              },
            ],
            limit: 20,
            activeCount: 0,
            liveCapability: 'lifecycle',
            conversation: 'turn-complete',
          }}
          t={t}
        />
      </>,
    )

    expect(container.querySelector('[data-marker="advisory-declined"]')).not.toBeNull()
    expect(container.querySelector('[data-marker="advisory-accepted"]')).not.toBeNull()
    expect(container.querySelector('[data-legend-advisory-declined="true"]')).not.toBeNull()
    expect(container.querySelector('[data-legend-advisory-accepted="true"]')).not.toBeNull()
    expect(container.querySelector('[data-request-advisory="declined"]')).not.toBeNull()
    expect(container.querySelector('[data-request-advisory="accepted"]')).not.toBeNull()
    expect(screen.getByText('「正在收尾单测」')).toBeTruthy()
    expect(screen.getByText('「单测全绿」')).toBeTruthy()
  })

  it('renders global active-compaction advisory KPIs and filterable table in GlobalContextHealthPanel', () => {
    const t0 = Date.parse('2026-12-08T12:30:00Z')
    const overview: GlobalContextHealthOverview = {
      totalSessions: 2,
      scannedSessions: 2,
      unscannedSessions: 0,
      distribution: { ok: 1, warn: 1, critical: 0 },
      extraLossByCurrency: [],
      unpricedAbnormalCount: 0,
      aggregates: { avgOldToolRatio: 0.3, avgCacheReuseRate: 0.9, highPressureSessionCount: 0 },
      abnormalSessions: [],
      abnormalTotalCount: 0,
      advisories: {
        total: 2,
        warnCount: 1,
        criticalCount: 1,
        accepted: 1,
        declined: 1,
        ignored: 0,
        advisoryOnly: 0,
        pending: 0,
        acceptanceRate: 0.5,
        totalSavedTokens: 51_400,
        rows: [
          {
            id: 'adv_2',
            ts: t0 + 60_000,
            sessionId: 's-root',
            sessionTitle: '认证模块单测',
            level: 'critical',
            triggerReason: 'host-prune-only',
            occupancyPct: 88,
            activeTokens: 175_000,
            outcome: 'accepted',
            reason: '单测全绿',
            compactionStatus: 'succeeded',
            savedTokens: 51_400,
          },
          {
            id: 'adv_1',
            ts: t0,
            sessionId: 's-root',
            sessionTitle: '认证模块单测',
            level: 'warn',
            triggerReason: 'intra-turn-step-rot',
            occupancyPct: 64,
            activeTokens: 120_000,
            outcome: 'declined',
            reason: '正在收尾单测',
            cooldownSteps: 6,
          },
        ],
      },
    }

    const onOpen = vi.fn()
    const { container } = render(
      <GlobalContextHealthPanel
        overview={overview}
        displayCurrency="CNY"
        onSessionOpen={onOpen}
        t={t}
      />,
    )

    expect(screen.getByText('主动压缩协同记录')).toBeTruthy()
    // The single session group starts collapsed with its outcome tally; expand it first.
    const groupToggle = container.querySelector('[data-advisory-session-group] button[aria-expanded]') as HTMLElement
    expect(groupToggle.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('[data-advisory-group-tally]')?.textContent).toContain('已同意 1')
    expect(container.querySelector('[data-advisory-group-tally]')?.textContent).toContain('已否决 1')
    expect(container.querySelector('[data-advisory-group-tally]')?.textContent).toContain('严重 1')
    expect(container.querySelector('[data-advisory-group-tally]')?.textContent).toContain('警告 1')
    fireEvent.click(groupToggle)
    const row2 = container.querySelector('[data-advisory-row="adv_2"]') as HTMLElement
    const row1 = container.querySelector('[data-advisory-row="adv_1"]') as HTMLElement
    expect(row2).not.toBeNull()
    expect(row1).not.toBeNull()

    fireEvent.click(row2)
    expect(screen.getByText('单测全绿')).toBeTruthy()
    fireEvent.click(row1)
    expect(screen.getByText('正在收尾单测')).toBeTruthy()

    // Filter to declined only
    fireEvent.click(screen.getByRole('button', { name: /已否决 \(1\)/ }))
    expect(container.querySelector('[data-advisory-row="adv_2"]')).toBeNull()
    // A filter change returns groups to the collapsed default; expand again.
    expect(container.querySelector('[data-advisory-row="adv_1"]')).toBeNull()
    const filteredToggle = container.querySelector('[data-advisory-session-group] button[aria-expanded]') as HTMLElement
    expect(filteredToggle.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('[data-advisory-group-tally]')?.textContent).toContain('已否决 1')
    expect(container.querySelector('[data-advisory-group-tally]')?.textContent).not.toContain('已同意')
    expect(container.querySelector('[data-advisory-group-tally]')?.textContent).toContain('警告 1')
    expect(container.querySelector('[data-advisory-group-tally]')?.textContent).not.toContain('严重')
    fireEvent.click(filteredToggle)
    const filteredRow1 = container.querySelector('[data-advisory-row="adv_1"]') as HTMLElement
    expect(filteredRow1).not.toBeNull()
    fireEvent.click(filteredRow1)
    expect(screen.getByText('正在收尾单测')).toBeTruthy()
    expect(screen.queryByText('单测全绿')).toBeNull()
  })

  it('renders localized Chat advisory rows for both structured and legacy notices without raw kind/params', () => {
    render(
      <>
        <ContextAdvisoryNodeView
          node={{
            data: {
              seq: 10,
              time: 1_700_000_000_000,
              content: [{ type: 'text', text: '<system-reminder>raw prompt text</system-reminder>' }],
              source: {
                kind: 'token-usage-context-advisory',
                form: 'notice',
                summary: '[WARN] Window pressure 87% · 87% occupancy · ~56.1K compactable',
                advisory: {
                  kind: 'advisory',
                  level: 'warn',
                  triggerReason: 'axis-pressure',
                  pressurePct: 87,
                  activeTokens: 107_000,
                  windowTokens: 256_000,
                  compactableTokens: 56_100,
                  staleCount: 0,
                  staleTokens: 0,
                  staleRatioPct: 0,
                },
              },
            },
          }}
          t={t}
        />
        <ContextAdvisoryNodeView
          node={{
            data: {
              seq: 11,
              time: 1_700_000_010_000,
              content: [{ type: 'text', text: '<system-reminder>legacy prompt</system-reminder>' }],
              source: {
                kind: 'token-usage-context-advisory',
                form: 'notice',
                summary: '[CRITICAL] Host pruned 3 tool result(s) · 92% occupancy',
              },
            },
          }}
          t={tEn}
        />
      </>,
    )

    // Never leaks internal source.kind on the localized row.
    expect(screen.queryByText(/token-usage-context-advisory/)).toBeNull()
    expect(screen.getByText('提醒压缩')).toBeTruthy()
    expect(screen.getByText('偏重')).toBeTruthy()
    expect(screen.getByText('窗口压力 87%')).toBeTruthy()
    expect(screen.getByText(/可压缩约 56K/)).toBeTruthy()

    // Legacy notice without `source.advisory` localizes to English cleanly.
    expect(screen.getByText('Compaction notice')).toBeTruthy()
    expect(screen.getByText('Prune escalation')).toBeTruthy()
    expect(screen.getByText('Host pruned 3 output(s)')).toBeTruthy()

    // Raw prompt stays hidden until the nested toggle is clicked.
    fireEvent.click(screen.getByText('窗口压力 87%').closest('button')!)
    expect(screen.getByText('107K / 256K')).toBeTruthy()
    expect(screen.queryByText(/raw prompt text/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /发给模型的提示原文/ }))
    expect(screen.getByText(/raw prompt text/)).toBeTruthy()
  })

  it('offers one-click /compact button on ContextHealthCard only when idle and advising compaction', async () => {
    const makeSnapshot = (
      overrides: Partial<SessionContextHealthSnapshot> = {},
    ): SessionContextHealthSnapshot => ({
      sessionId: 's-main',
      computedAt: 1_700_000_000_000,
      isStreamingStale: false,
      level: 'warn',
      triggerReason: 'axis-pressure',
      materialityGateApplied: false,
      pricingReliable: true,
      currency: 'CNY',
      composition: {
        contextWindow: 256_000,
        activeTokens: 107_000,
        compactionTriggerTokens: 126_000,
        compactionHeadroomTokens: 20_000,
        outputReserveTokens: 64_000,
        source: 'token-meter',
        buckets: {
          systemAndToolsDefTokens: 12_600,
          conversationAndInjectedTokens: 20_000,
          activeReasoningTokens: 26_000,
          toolCallsAndResultsTokens: 48_400,
        },
      },
      avoidableWaste: {
        total: 0.02,
        cacheWasteCost: 0.02,
        staleDragCost: 0,
        failedRetryCost: 0,
        shareOfSessionCost: 0.02,
      },
      economics: {
        turnFloorCost: 0.002,
        tokensToTrigger: 19_000,
        estimatedTurnsToTrigger: 23,
        breakEvenTurns: 19,
        breakEvenBreakdown: null,
      },
      axes: {
        locality: {
          level: 'ok',
          recentAvgPrefixRetention: 0.999,
          cacheWasteCost: 0.02,
          steadyTurnCount: 10,
        },
        rot: {
          level: 'ok',
          graceTurnsTau: 3,
          staleCount: 0,
          staleTokens: 0,
          rotRatio: 0,
          staleTaxRatio: 0,
          staleDragCost: 0,
          topStaleItems: [],
        },
        pressure: {
          level: 'warn',
          effectivePressure: 0.846,
          latestCompactionPageFaults: 0,
        },
      },
      compactionRois: [],
      ...overrides,
    })

    // Predicate gate checks
    expect(shouldOfferManualCompact(makeSnapshot())).toBe(true)
    expect(shouldOfferManualCompact(makeSnapshot({ isStreamingStale: true }))).toBe(false)
    expect(shouldOfferManualCompact(makeSnapshot({ level: 'ok', triggerReason: 'healthy' }))).toBe(false)
    expect(shouldOfferManualCompact(makeSnapshot({ triggerReason: 'compaction-page-fault' }))).toBe(false)
    expect(shouldOfferManualCompact(makeSnapshot({
      triggerReason: 'axis-rot',
      axes: {
        ...makeSnapshot().axes,
        pressure: { level: 'ok', effectivePressure: 0.25, latestCompactionPageFaults: 0 },
      },
    }))).toBe(false)

    // Hidden while running (when parent omits onCompactNow)
    const { rerender } = render(
      <ContextHealthCard
        snapshot={makeSnapshot()}
        hasRequests
        isTreeScope={false}
        expandSignal={0}
        t={t}
      />,
    )
    expect(screen.queryByRole('button', { name: '立即压缩' })).toBeNull()

    // Shown and clickable when idle (parent supplies onCompactNow)
    const onCompactNow = vi.fn().mockResolvedValue({ ok: false, error: 'agent busy' })
    rerender(
      <ContextHealthCard
        snapshot={makeSnapshot()}
        hasRequests
        isTreeScope={false}
        expandSignal={0}
        onCompactNow={onCompactNow}
        t={t}
      />,
    )
    const btn = screen.getByRole('button', { name: '立即压缩' })
    fireEvent.click(btn)
    await waitFor(() => {
      expect(onCompactNow).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('alert').textContent).toContain('agent busy')
    })

    // Unified intra-turn rot snapshot renders step-age header/detail and still offers manual /compact when pressure >= 40%.
    const intraTurnSnap = makeSnapshot({
      level: 'warn',
      triggerReason: 'axis-rot',
      axes: {
        ...makeSnapshot().axes,
        rot: {
          level: 'warn',
          graceTurnsTau: 3,
          basis: 'intra-turn',
          intraTurnStepAgeTurns: 10,
          staleCount: 2,
          staleTokens: 90_000,
          rotRatio: 0.56,
          staleTaxRatio: 0.18,
          staleDragCost: 0.36,
          topStaleItems: [
            {
              toolName: 'read_file',
              targetSummary: 'src/large-file.ts',
              estimatedTokens: 55_000,
              stayedTurns: 16,
              overAgeTurns: 7,
              dragCost: 0.24,
            },
          ],
        },
        pressure: {
          level: 'ok',
          effectivePressure: 0.718,
          latestCompactionPageFaults: 0,
        },
      },
    })
    rerender(
      <ContextHealthCard
        snapshot={intraTurnSnap}
        hasRequests
        isTreeScope={false}
        expandSignal={1}
        onCompactNow={onCompactNow}
        t={t}
      />,
    )
    expect(screen.getByText(/单轮连续调用中停留超过 10 步的旧工具输出占比较高/)).toBeTruthy()
    expect(screen.getByRole('button', { name: '立即压缩' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /占空间的工具 \(2\)/ }))
    expect(screen.getByText(/单轮较早留存的工具输出（停留 ≥ 10 步/)).toBeTruthy()
  })
})
