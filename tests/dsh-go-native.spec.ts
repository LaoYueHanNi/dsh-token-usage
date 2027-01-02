import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { apply } from '../src/index.ts'
import {
  buildSessionOverviewCardData,
  buildSessionOverviewCardView,
} from '../src/dsh-go/dock-overview.ts'
import {
  formatCnyCost,
  formatCompactTokens,
  formatResetRemaining,
  formatTokenSpeed,
  getDshGoStrings,
  quotaErrorText,
  quotaWindowLabel,
  resolveDshGoLocale,
} from '../src/dsh-go/i18n.ts'
import {
  mountDshGo,
  SESSION_OVERVIEW_ID,
  USAGE_PANEL_ID,
} from '../src/dsh-go/mount.ts'
import {
  buildQuotaPanelData,
  buildQuotaPanelView,
  MAX_QUOTA_PROVIDERS,
  MAX_WINDOWS_PER_PROVIDER,
  quotaToneOfRemaining,
  quotaViewSignature,
  remainingPercentOfWindow,
} from '../src/dsh-go/quota-panel.ts'
import type {
  DshGoBridge,
  DshGoDeferredEffect,
  DshGoPanelRegistration,
  DshGoScope,
  DshGoViewNode,
} from '../src/dsh-go/types.ts'
import {
  buildRangeTrendBuckets,
  buildUsageCopySummary,
  buildUsagePanelData,
  buildUsagePanelView,
  cacheHitRatioOf,
} from '../src/dsh-go/usage-panel.ts'
import type {
  CostedSummary,
  QuotaOverviewPayload,
  SessionContextHealthSnapshot,
  UsageTotals,
} from '../src/wire.ts'

function countNodes(node: DshGoViewNode): number {
  if ('children' in node) {
    return 1 + node.children.reduce((acc, child) => acc + countNodes(child), 0)
  }
  if (node.type === 'tabs' || node.type === 'accordion') {
    return 1 + node.items.reduce(
      (acc, item) => acc + 1 + item.children.reduce((sum, child) => sum + countNodes(child), 0),
      0,
    )
  }
  return 1
}

function maxDepth(node: DshGoViewNode, depth = 1): number {
  if ('children' in node && node.children.length > 0) {
    return Math.max(...node.children.map(child => maxDepth(child, depth + 1)))
  }
  if ((node.type === 'tabs' || node.type === 'accordion') && node.items.length > 0) {
    return Math.max(
      ...node.items.flatMap(item => item.children.length > 0
        ? item.children.map(child => maxDepth(child, depth + 1))
        : [depth + 1]),
    )
  }
  return depth
}

function makeTotals(overrides: Partial<UsageTotals> = {}): UsageTotals {
  return {
    requests: 10,
    inputTokens: 20_000,
    outputTokens: 5_000,
    cacheReadTokens: 75_000,
    cacheWriteTokens: 5_000,
    ...overrides,
  }
}

function makeSummary(overrides: Partial<CostedSummary> = {}): CostedSummary {
  const total = overrides.total ?? makeTotals()
  return {
    dataDir: '/tmp/token-usage-test',
    costState: 'ready',
    modelResolutions: [],
    total,
    totalCost: 3.12,
    unpricedModels: [],
    pricing: {},
    byDay: [],
    byHour: [],
    byModel: [
      { model: 'deepseek-reasoner', totals: makeTotals({ requests: 6 }), cost: 2.1 },
      { model: 'glm-4.7', totals: makeTotals({ requests: 4 }), cost: 1.02 },
    ],
    byProvider: [],
    bySession: [],
    rateRows: [],
    auxRows: [],
    recent: [],
    aux: { total: makeTotals({ requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }), cost: 0, byKind: [] },
    web: { calls: 0, failures: 0, byTool: [] },
    ...overrides,
  }
}

function makeBridgeMock(includeV15 = true) {
  const panels = new Map<string, DshGoPanelRegistration>()
  const overviewCards = new Map<string, DshGoPanelRegistration>()
  const refreshes: Array<{ id: string; scope?: DshGoScope }> = []
  const bridge: DshGoBridge = {
    strip() {
      return () => {}
    },
    panel(id, spec) {
      panels.set(id, spec)
      return () => { panels.delete(id) }
    },
    ...(includeV15
      ? {
        overviewCard(id: string, spec: DshGoPanelRegistration) {
          overviewCards.set(id, spec)
          return () => { overviewCards.delete(id) }
        },
      }
      : {}),
    refresh(id, scope) {
      refreshes.push(scope !== undefined ? { id, scope } : { id })
    },
  }
  return { bridge, panels, overviewCards, refreshes }
}

describe('dsh-go i18n and formatting', () => {
  it('resolves locales and preserves sub-cent cost precision and token speed', () => {
    expect(resolveDshGoLocale('en-US')).toBe('en')
    expect(resolveDshGoLocale('zh-CN')).toBe('zh')
    expect(resolveDshGoLocale(undefined)).toBe('zh')

    expect(formatCnyCost(0.00005, 'CNY', 7.2)).toBe('<¥0.0001')
    expect(formatCnyCost(1e-12, 'CNY', 7.2)).toBe('¥0.00')
    expect(formatCnyCost(0.0025, 'CNY', 7.2)).toBe('¥0.0025')
    expect(formatCnyCost(0.00996, 'CNY', 7.2)).toBe('¥0.0099')
    expect(formatCnyCost(0.0095, 'CNY', 7.2, true)).toBe('¥0.009')
    expect(formatCnyCost(7.2, 'USD', 7.2)).toBe('$1.00')
    expect(formatCompactTokens(980)).toBe('980')
    expect(formatCompactTokens(12_400)).toBe('12.4K')
    expect(formatCompactTokens(2_310_000)).toBe('2.31M')
    expect(formatTokenSpeed(109.4)).toBe('109 tok/s')
    expect(formatTokenSpeed(4.26)).toBe('4.3 tok/s')
    expect(formatTokenSpeed(0)).toBe('—')
  })

  it('formats reset countdowns, window labels, and safe quota errors without leaking secrets', () => {
    const now = Date.UTC(2026, 11, 28, 12, 0, 0)
    expect(formatResetRemaining(now + 45 * 60_000, now, 'zh-CN')).toBe('45 分钟')
    expect(formatResetRemaining(now + 3 * 3_600_000, now, 'en-US')).toBe('3h')
    expect(quotaWindowLabel({ tier: 'five_hour' }, 'zh-CN')).toBe('5 小时')
    expect(quotaWindowLabel({ tier: 'balance', balanceKind: 'bonus' }, 'en-US')).toBe('Bonus balance')
    expect(quotaWindowLabel({ tier: 'other', name: 'Credits' }, 'en-US')).toBe('Credits')

    expect(remainingPercentOfWindow({ tier: 'five_hour', usedPercent: 30 })).toBe(70)
    expect(quotaToneOfRemaining(8)).toBe('bad')
    expect(quotaToneOfRemaining(20)).toBe('warn')
    expect(quotaToneOfRemaining(70)).toBeUndefined()

    const msg = quotaErrorText({
      kind: 'auth',
      reason: 'unauthorized',
      message: 'Bearer sk-secret-should-never-appear',
    }, 'zh-CN')
    expect(msg).not.toContain('sk-secret')
    expect(msg).toContain('鉴权失败')
  })
})

describe('dsh-go session-focused vs global usage-panel view and dynamic trend', () => {
  it('renders a focused chat detail view inside a session without range switcher or quota tab', () => {
    const sessionView = buildUsagePanelView({ sessionId: 's1' }, { locale: 'zh-CN' }, { includeHealth: true })
    expect(sessionView.type).toBe('stack')
    if (sessionView.type === 'stack') {
      expect(sessionView.children.some(n => n.type === 'tabs')).toBe(false)
      expect(sessionView.children.some(n => n.type === 'segmented')).toBe(false)
      expect(sessionView.children.some(n => n.type === 'options')).toBe(false)
      expect(sessionView.children.some(n => n.type === 'callout')).toBe(true)
      expect(sessionView.children.some(n => n.type === 'collapsible')).toBe(true)
      expect(sessionView.children.some(n => n.type === 'text' && n.style?.size === 'caption')).toBe(true)
    }
    expect(countNodes(sessionView)).toBeLessThanOrEqual(120)
    expect(maxDepth(sessionView)).toBeLessThanOrEqual(8)
  })

  it('renders two-tab global view with Today/7d/30d segmented range and quotas tab', () => {
    const globalView = buildUsagePanelView({}, { locale: 'en-US' }, { includeHealth: false })
    expect(globalView.type).toBe('stack')
    if (globalView.type === 'stack') {
      const tabsNode = globalView.children[0]
      expect(tabsNode?.type).toBe('tabs')
      if (tabsNode?.type === 'tabs') {
        expect(tabsNode.items.map(i => i.label)).toEqual(['Usage', 'Quotas'])
        const seg = tabsNode.items[0]!.children[0]
        expect(seg?.type).toBe('segmented')
        if (seg?.type === 'segmented') {
          expect(seg.bind).toBe('data.usage.range')
          expect(seg.options.map(o => o.value)).toEqual(['today', '7d', '30d'])
        }
      }
    }

    const legacyView = buildUsagePanelView(
      {},
      { locale: 'zh-CN', components: ['stack', 'row', 'metric', 'keyValue', 'list', 'actions', 'options', 'callout', 'text'] },
    )
    expect(legacyView.type === 'stack' && legacyView.children.some(n => n.type === 'options')).toBe(true)
    expect(legacyView.type === 'stack' && legacyView.children.some(n => n.type === 'tabs')).toBe(false)
    expect(countNodes(globalView)).toBeLessThanOrEqual(120)
    expect(maxDepth(globalView)).toBeLessThanOrEqual(8)
  })

  it('builds distinct trend series per range (today hourly, 7d daily, 30d daily, session)', () => {
    const fixedNow = () => new Date(2026, 11, 28, 5, 30, 0)
    const summary = makeSummary({
      byDay: [
        { day: '2026-12-05', totals: makeTotals(), cost: 5.0 },
        { day: '2026-12-27', totals: makeTotals(), cost: 1.2 },
        { day: '2026-12-28', totals: makeTotals(), cost: 0.3 },
      ],
      byHour: [
        { hour: '2026-12-28T02', model: 'm1', totals: makeTotals(), cost: 0.1 },
        { hour: '2026-12-28T02', model: 'm2', totals: makeTotals(), cost: 0.05 },
        { hour: '2026-12-28T05', model: 'm1', totals: makeTotals(), cost: 0.15 },
      ],
    })

    const todayBuckets = buildRangeTrendBuckets('today', summary, fixedNow)
    expect(todayBuckets).toHaveLength(6)
    expect(todayBuckets[2]?.costCny).toBeCloseTo(0.15, 6)
    expect(todayBuckets[5]?.costCny).toBeCloseTo(0.15, 6)

    const weekBuckets = buildRangeTrendBuckets('7d', summary, fixedNow)
    expect(weekBuckets).toHaveLength(7)

    const monthBuckets = buildRangeTrendBuckets('30d', summary, fixedNow)
    expect(monthBuckets).toHaveLength(30)
    expect(monthBuckets.some(b => b.key === '2026-12-05' && b.costCny === 5.0)).toBe(true)

    const singleHourSession = buildRangeTrendBuckets('session', {
      byDay: [],
      byHour: [{ hour: '2026-12-28T05', model: 'm1', totals: makeTotals(), cost: 0.03 }],
    }, fixedNow)
    expect(singleHourSession.map(b => b.costCny)).toEqual([0, 0.03])
  })

  it('builds bound usage data, includes live speed in breakdown, caps top models at 6, and formats copy summary', () => {
    const manyModels = Array.from({ length: 12 }, (_, idx) => ({
      model: `model-${String(idx + 1)}`,
      totals: makeTotals({ requests: idx + 1 }),
      cost: idx + 1,
    }))
    const summary = makeSummary({
      byModel: manyModels,
      totalCost: 78,
      byDay: [{ day: '2026-12-28', totals: makeTotals(), cost: 3.12 }],
    })

    const mockHealth = {
      level: 'warn',
      axes: { pressure: { effectivePressure: 0.72 } },
    } as unknown as SessionContextHealthSnapshot

    const data = buildUsagePanelData({
      range: 'session',
      summary,
      currency: 'CNY',
      usdExchangeRate: 7.2,
      locale: 'zh-CN',
      now: () => new Date(2026, 11, 28, 12, 0, 0),
      contextHealth: mockHealth,
      speedTokensPerSec: 112.4,
      streaming: true,
      inFlightOutputTokens: 500,
    })
    expect(data.kpi.cost).toBe('¥78.00')
    expect(data.models).toHaveLength(6)
    expect(data.models[0]?.title).toBe('model-12')
    expect(data.health).toEqual({ text: '上下文占用 72% · 偏高', tone: 'warn' })
    expect(data.breakdown.some(row => row.label === '实时速率' && row.value === '112 tok/s')).toBe(true)

    const copy = buildUsageCopySummary({
      range: 'today',
      summary,
      currency: 'CNY',
      usdExchangeRate: 7.2,
      locale: 'zh-CN',
      now: () => new Date(2026, 11, 28, 12, 0, 0),
    })
    expect(copy).toContain('[Token 用量 · 今日]')
    expect(copy).toContain('model-12')
  })
})

describe('dsh-go overview.cards builder', () => {
  it('fits overview card within 40-node / 6-depth / 16 KiB budget', () => {
    const overviewView = buildSessionOverviewCardView({ locale: 'zh-CN' })
    expect(countNodes(overviewView)).toBeLessThanOrEqual(40)
    expect(maxDepth(overviewView)).toBeLessThanOrEqual(6)
    expect(Buffer.byteLength(JSON.stringify(overviewView), 'utf8')).toBeLessThan(16_384)

    const data = buildSessionOverviewCardData({
      summary: makeSummary({ totalCost: 1.25 }),
      currency: 'CNY',
      usdExchangeRate: 7.2,
      locale: 'zh-CN',
      live: { streaming: false, tokensPerSec: 95, inFlightOutputTokens: 0 },
    })
    expect(data.cost).toBe('¥1.25')
    expect(data.meta.some(item => item.value === 'deepseek-reasoner')).toBe(true)
    expect(data.meta.some(item => item.value === '95 tok/s')).toBe(true)
  })
})

describe('dsh-go quota tab view, rings, signature, and caps', () => {
  it('distinguishes loading (undefined) from disabled and falls back on legacy apps', () => {
    const loadingView = buildQuotaPanelView(undefined, { locale: 'zh-CN' })
    if (loadingView.type === 'stack') {
      const es = loadingView.children.find(n => n.type === 'emptyState')
      expect(es?.type).toBe('emptyState')
      if (es?.type === 'emptyState') {
        expect(es.title).toBe('正在加载供应商额度')
        expect(es.action?.action).toBe('refresh')
      }
    }
    expect(quotaViewSignature(undefined)).not.toBe(quotaViewSignature({ status: 'disabled', intervalSec: 60 }))

    const emptyOkView = buildQuotaPanelView({ status: 'ok', intervalSec: 60, fetchedAt: 0, items: [] }, { locale: 'zh-CN' })
    if (emptyOkView.type === 'stack') {
      const es = emptyOkView.children.find(n => n.type === 'emptyState')
      expect(es?.type).toBe('emptyState')
      if (es?.type === 'emptyState') {
        expect(es.action?.action).toBe('refresh')
      }
    }

    const legacyView = buildQuotaPanelView(
      { status: 'disabled', intervalSec: 60 },
      { locale: 'zh-CN', components: ['stack', 'actions', 'callout', 'text'] },
    )
    expect(legacyView.type === 'stack' && legacyView.children.some(n => n.type === 'callout')).toBe(true)
    expect(legacyView.type === 'stack' && legacyView.children.some(n => n.type === 'emptyState')).toBe(false)
  })

  it('renders progress rings and enforces global two-tab 120-node / 8-depth / 32 KiB budgets', () => {
    const now = Date.UTC(2026, 11, 28, 14, 0, 0)
    const hugeOverview: QuotaOverviewPayload = {
      status: 'ok',
      intervalSec: 60,
      fetchedAt: now,
      items: Array.from({ length: 12 }, (_, p) => ({
        status: 'ok' as const,
        intervalSec: 60,
        provider: `p-${String(p)}`,
        providerName: `Provider ${String(p)}`,
        adapterId: 'custom',
        fetchedAt: now,
        planTier: 'Pro',
        windows: Array.from({ length: 9 }, (__, w) => ({
          tier: 'other' as const,
          name: `W${String(w)}`,
          usedPercent: 40,
          resetAt: now + 3_600_000,
        })),
      })),
    }

    const globalView = buildUsagePanelView({}, { locale: 'en-US' }, {
      quotaOverview: hugeOverview,
    })
    expect(countNodes(globalView)).toBeLessThanOrEqual(120)
    expect(maxDepth(globalView)).toBeLessThanOrEqual(8)
    expect(Buffer.byteLength(JSON.stringify(globalView), 'utf8')).toBeLessThan(32_768)
    expect(JSON.stringify(globalView)).toContain('"shape":"ring"')

    const data = buildQuotaPanelData(hugeOverview, 'en-US', now)
    expect(data.providers).toHaveLength(MAX_QUOTA_PROVIDERS)
    expect(data.providers[0]?.name).toBe('Provider 0')
    expect(data.providers[0]?.name).not.toContain('**')
    expect(data.providers[0]?.rings).toHaveLength(MAX_WINDOWS_PER_PROVIDER)
    expect(data.providers[0]?.rings?.[0]?.remainingPct).toBe(60)
    expect(data.providers[0]?.rings?.[0]?.caption).toBe('60%')

    const sigEmpty = quotaViewSignature({ status: 'ok', intervalSec: 60, fetchedAt: 0, items: [] })
    const sigHuge = quotaViewSignature(hugeOverview)
    expect(sigEmpty).not.toBe(sigHuge)
  })
})

describe('dsh-go mount lifecycle, overviewCard registration, and deferred refresh', () => {
  it('mounts panel and overviewCard, supports openDetail and global deferred refresh', async () => {
    const { bridge, panels, overviewCards, refreshes } = makeBridgeMock(true)
    let quotaOverview: QuotaOverviewPayload = {
      status: 'ok',
      intervalSec: 60,
      fetchedAt: Date.UTC(2026, 11, 28, 14, 0, 0),
      items: [],
    }
    const quotaCalls: Array<{ forceRefresh?: boolean; hasSignal: boolean }> = []
    let failNextQuota = false

    const dispose = mountDshGo(bridge, {
      isOfflineCheck: true,
      dir: () => '/tmp/dsh-go-mount-test',
      currency: () => 'CNY',
      excludedCostProviders: () => new Set(),
      providerCostMultipliers: () => new Map(),
      peakRules: () => [],
      readLiveSession: () => ({ streaming: false, tokensPerSec: 108, inFlightOutputTokens: 0 }),
      readQuotaOverview: async (opts) => {
        quotaCalls.push({ forceRefresh: opts?.forceRefresh, hasSignal: opts?.signal !== undefined })
        if (failNextQuota) throw new Error('network down')
        return quotaOverview
      },
      onUsageRecorded: () => () => {},
      onInvalidated: () => () => {},
      debounceMs: 5,
      now: () => Date.UTC(2026, 11, 28, 14, 30, 0),
    })

    expect(panels.has(USAGE_PANEL_ID)).toBe(true)
    expect(overviewCards.has(SESSION_OVERVIEW_ID)).toBe(true)

    expect(await overviewCards.get(SESSION_OVERVIEW_ID)?.actions?.openDetail?.({ sessionId: 's1' }, {})).toEqual({
      open: `panel:${USAGE_PANEL_ID}`,
    })

    const usagePanel = panels.get(USAGE_PANEL_ID)!
    if (typeof usagePanel.view === 'function') {
      await usagePanel.view({}, { locale: 'zh-CN' })
    }
    const emitted: Array<Record<string, unknown> | null> = []
    const stopUsage = await usagePanel.data?.({}, d => emitted.push(d), { locale: 'zh-CN' })

    const rangeRes = await usagePanel.actions?.range?.(
      {},
      { value: { bind: 'data.usage.range', value: '30d' }, locale: 'zh-CN' },
    )
    expect(rangeRes).toMatchObject({ patch: { usage: { range: '30d' } } })
    const patchedTrend = ((rangeRes as { patch?: { usage?: { trendValues?: number[] } } }).patch?.usage?.trendValues)
    expect(patchedTrend).toHaveLength(30)

    const copyRes = await usagePanel.actions?.copy?.({ sessionId: 's1' }, { locale: 'zh-CN' })
    expect(copyRes).toMatchObject({ toast: '已复制用量摘要' })

    quotaOverview = {
      status: 'ok',
      intervalSec: 60,
      fetchedAt: Date.UTC(2026, 11, 28, 14, 30, 0),
      items: [{
        status: 'ok',
        intervalSec: 60,
        provider: 'glm',
        providerName: 'GLM Coding',
        adapterId: 'glm',
        fetchedAt: Date.UTC(2026, 11, 28, 14, 30, 0),
        planTier: 'Pro',
        windows: [{ tier: 'five_hour', usedPercent: 12 }],
      }],
    }

    const deferred = usagePanel.actions?.refresh?.({}, { locale: 'zh-CN' }) as DshGoDeferredEffect
    expect(deferred.pending).toMatchObject({ label: '正在刷新额度…', timeoutMs: 20_000 })
    const ac = new AbortController()
    const deferredEffects = typeof deferred.result === 'function'
      ? await deferred.result(ac.signal)
      : await deferred.result

    expect(quotaCalls.at(-1)).toEqual({ forceRefresh: true, hasSignal: true })
    expect(refreshes.some(r => r.id === USAGE_PANEL_ID)).toBe(true)
    expect(deferredEffects).toMatchObject([
      { type: 'patch', data: { quota: { providers: [{ plan: 'Pro' }] } } },
      { type: 'toast', text: '额度已更新' },
    ])
    expect(emitted.length).toBeGreaterThanOrEqual(2)

    failNextQuota = true
    const failedDeferred = usagePanel.actions?.refresh?.({}, { locale: 'en-US' }) as DshGoDeferredEffect
    const failedEffect = typeof failedDeferred.result === 'function'
      ? await failedDeferred.result(new AbortController().signal)
      : await failedDeferred.result
    expect(failedEffect).toEqual({ type: 'toast', text: 'Failed to refresh quotas' })

    if (typeof stopUsage === 'function') await stopUsage()
    dispose()
  })

  it('preloads quota overview before rendering first global view and recovers from transient disabled', async () => {
    const { bridge, panels } = makeBridgeMock(true)
    let calls = 0
    const dispose = mountDshGo(bridge, {
      isOfflineCheck: false,
      dir: () => '/tmp/dsh-go-preload-test',
      currency: () => 'CNY',
      excludedCostProviders: () => new Set(),
      providerCostMultipliers: () => new Map(),
      peakRules: () => [],
      readQuotaOverview: async () => {
        calls += 1
        if (calls === 1) return { status: 'disabled', intervalSec: 60 }
        return {
          status: 'ok',
          intervalSec: 60,
          fetchedAt: Date.UTC(2026, 11, 28, 15, 0, 0),
          items: [{
            status: 'error',
            intervalSec: 60,
            provider: 'magpie',
            providerName: 'Magpie',
            adapterId: 'custom',
            fetchedAt: Date.UTC(2026, 11, 28, 15, 0, 0),
            error: { kind: 'parse', message: 'bad payload' },
          }],
        }
      },
      onUsageRecorded: () => () => {},
      onInvalidated: () => () => {},
    })

    const usagePanel = panels.get(USAGE_PANEL_ID)!
    const firstView = typeof usagePanel.view === 'function' ? await usagePanel.view({}, { locale: 'zh-CN' }) : usagePanel.view
    expect(JSON.stringify(firstView)).toContain('供应商额度未启用')

    const secondView = typeof usagePanel.view === 'function' ? await usagePanel.view({}, { locale: 'zh-CN' }) : usagePanel.view
    expect(JSON.stringify(secondView)).toContain('data.quota.providers[0].name')
    expect(JSON.stringify(secondView)).not.toContain('供应商额度未启用')
    dispose()
  })

  it('disposes cleanly and tolerates legacy bridges without overviewCard', () => {
    const live = makeBridgeMock(true)
    const disposeLive = mountDshGo(live.bridge, {
      isOfflineCheck: false,
      dir: () => '/tmp/dsh-go-live-dispose-test',
      currency: () => 'CNY',
      excludedCostProviders: () => new Set(),
      providerCostMultipliers: () => new Map(),
      peakRules: () => [],
      readQuotaOverview: async () => ({ status: 'disabled', intervalSec: 60 }),
      onUsageRecorded: () => () => {},
      onInvalidated: () => () => {},
    })
    expect(live.panels.size).toBe(1)
    expect(live.overviewCards.size).toBe(1)
    disposeLive()
    expect(live.panels.size).toBe(0)
    expect(live.overviewCards.size).toBe(0)

    const legacy = makeBridgeMock(false)
    const disposeLegacy = mountDshGo(legacy.bridge, {
      isOfflineCheck: false,
      dir: () => '/tmp/dsh-go-legacy-bridge-test',
      currency: () => 'CNY',
      excludedCostProviders: () => new Set(),
      providerCostMultipliers: () => new Map(),
      peakRules: () => [],
      readQuotaOverview: async () => ({ status: 'disabled', intervalSec: 60 }),
      onUsageRecorded: () => () => {},
      onInvalidated: () => () => {},
    })
    expect(legacy.panels.size).toBe(1)
    disposeLegacy()
    expect(legacy.panels.size).toBe(0)
  })
})

describe('main plugin offline check compatibility and zero-impact without dshGo', () => {
  it('mounts read-only dshGo surfaces in offline check host with object logger and missing sessions', () => {
    const { bridge, panels, overviewCards } = makeBridgeMock(true)
    const effectDisposers: Array<() => void> = []
    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      inject(deps: string[], cb: (subCtx: unknown) => void) {
        if (deps.includes('dshGo')) {
          cb({
            dshGo: bridge,
            effect(fn: () => (() => void) | void) {
              const d = fn()
              if (typeof d === 'function') effectDisposers.push(d)
            },
          })
        }
      },
    }

    expect(() => apply(fakeCtx as unknown as Parameters<typeof apply>[0], {})).not.toThrow()
    expect(panels.has(USAGE_PANEL_ID)).toBe(true)
    expect(overviewCards.has(SESSION_OVERVIEW_ID)).toBe(true)
    for (const d of effectDisposers) d()
    expect(panels.has(USAGE_PANEL_ID)).toBe(true)
  })

  it('does not invoke dshGo callback when bridge service is absent', () => {
    const injectSpy = vi.fn()
    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      inject: injectSpy,
    }
    apply(fakeCtx as unknown as Parameters<typeof apply>[0], {})
    expect(injectSpy).toHaveBeenCalledWith(['dshGo'], expect.any(Function))
  })

  it('aligns cacheHitRatioOf with web UI, fixes English pluralization/title/disabled copy, and refreshes view on first session health load', async () => {
    const hitRatio = cacheHitRatioOf(makeTotals({
      inputTokens: 1_000,
      cacheReadTokens: 3_000,
      cacheWriteTokens: 6_000,
    }))
    // Must exclude cacheWriteTokens from denominator: 3000 / (1000 + 3000) = 0.75.
    expect(hitRatio).toBeCloseTo(0.75, 6)

    const en = getDshGoStrings('en-US')
    const zh = getDshGoStrings('zh-CN')
    expect(en.usageTitle).toBe('Token Usage')
    expect(en.requestsCaption(1)).toBe('1 call')
    expect(en.requestsCaption(2)).toBe('2 calls')
    expect(en.modelSubtitle('1.2K', 1)).toBe('1.2K tok · 1 call')
    expect(en.quotaMoreProviders(1)).toBe('1 more provider available on web')
    expect(en.quotaDisabledMessage).not.toContain('token-usage-quota')
    expect(zh.quotaDisabledMessage).not.toContain('token-usage-quota')

    // First-open session panel with context health enabled must trigger bridge.refresh so the callout mounts.
    const { bridge, panels, refreshes } = makeBridgeMock(true)
    const dir = await mkdtemp(join(tmpdir(), 'dsh-go-first-health-'))
    try {
      const dispose = mountDshGo(bridge, {
        dir: () => dir,
        currency: () => 'CNY',
        excludedCostProviders: () => new Set(),
        providerCostMultipliers: () => new Map(),
        peakRules: () => [],
        contextHealthEnabled: () => true,
        getSessionLiveRecords: async () => [],
        readContextHealth: async () => ({
          level: 'warn',
          axes: { pressure: { effectivePressure: 0.75 } },
        } as unknown as SessionContextHealthSnapshot),
        readQuotaOverview: async () => ({ status: 'disabled', intervalSec: 60 }),
        onUsageRecorded: () => () => {},
        onInvalidated: () => () => {},
      })
      const panel = panels.get(USAGE_PANEL_ID)!
      const scope = { sessionId: 'sess-health-first' }
      const firstView = await panel.view(scope, { locale: 'zh-CN' })
      expect(firstView.type === 'stack' && firstView.children.some(n => n.type === 'callout')).toBe(false)

      const emitted: Record<string, unknown>[] = []
      const cleanup = await panel.data(scope, d => { emitted.push(d) }, { locale: 'zh-CN' })
      await vi.waitFor(() => {
        expect(refreshes.some(r => r.id === USAGE_PANEL_ID && r.scope?.sessionId === 'sess-health-first')).toBe(true)
      })
      const refreshedView = await panel.view(scope, { locale: 'zh-CN' })
      expect(refreshedView.type === 'stack' && refreshedView.children.some(n => n.type === 'callout')).toBe(true)
      cleanup?.()
      dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
