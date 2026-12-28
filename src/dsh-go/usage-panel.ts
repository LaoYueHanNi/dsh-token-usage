/**
 * Pure View v2 builder and data formatter for `usage-panel`:
 * - Inside a conversation (`scope.sessionId` present): renders a focused
 *   "Chat Usage Details" sheet (no today/7d/30d switcher, no provider quotas).
 * - From global "All features" (no `scope.sessionId`): renders a two-tab
 *   global dashboard (`Usage` with Today/7d/30d + dynamic sparkline + `Quotas`
 *   with progress rings & deferred refresh).
 *
 * @module token-usage/dsh-go/usage-panel
 */

import { shiftedDayKey } from '../date-range.ts'
import type {
  CostedSummary,
  DisplayCurrency,
  QuotaOverviewPayload,
  SessionContextHealthSnapshot,
  UsageTotals,
} from '../wire.ts'
import {
  convertCnyToCurrency,
  formatCnyCost,
  formatCompactTokens,
  formatPercentRatio,
  formatTokenSpeed,
  getDshGoStrings,
} from './i18n.ts'
import { buildQuotaTabChildren } from './quota-panel.ts'
import type {
  DshGoCaps,
  DshGoKeyValueItem,
  DshGoListItem,
  DshGoScope,
  DshGoSegmentedOption,
  DshGoViewNode,
} from './types.ts'

export type UsagePanelRange = 'session' | 'today' | '7d' | '30d'

const MAX_MODEL_ITEMS = 6
const MAX_TREND_POINTS = 30

export interface UsagePanelViewOptions {
  includeHealth?: boolean
  quotaOverview?: QuotaOverviewPayload
}

export interface UsagePanelTrendBucket {
  key: string
  costCny: number
  tokens: number
}

export interface UsagePanelDataInput {
  range: UsagePanelRange
  summary: CostedSummary
  currency: DisplayCurrency
  usdExchangeRate: number
  locale?: string
  now?: () => Date
  contextHealth?: SessionContextHealthSnapshot
  /** Live or most recent output speed for session detail display. */
  speedTokensPerSec?: number
  streaming?: boolean
  inFlightOutputTokens?: number
}

export interface UsagePanelData {
  range: UsagePanelRange
  kpi: {
    cost: string
    costCaption: string
    tokens: string
    requestsCaption: string
    cacheHit: string
    cacheTone: 'good' | 'info'
  }
  trendValues: number[]
  health?: {
    text: string
    tone: 'good' | 'warn' | 'bad'
  }
  breakdown: DshGoKeyValueItem[]
  models: DshGoListItem[]
}

/** Check whether the client advertises a specific View v2 component. */
export function supportsComponent(caps: DshGoCaps | undefined, name: string): boolean {
  if (caps?.components === undefined) return true
  return caps.components.includes(name)
}

/** Resolve the default range for a scope (`session` inside a chat, else `today`). */
export function defaultUsageRange(scope: DshGoScope): UsagePanelRange {
  return typeof scope.sessionId === 'string' && scope.sessionId !== '' ? 'session' : 'today'
}

/** Validate and clamp a requested range against the active scope. */
export function normalizeUsageRange(raw: unknown, scope: DshGoScope): UsagePanelRange {
  const hasSession = typeof scope.sessionId === 'string' && scope.sessionId !== ''
  if (hasSession) return 'session'
  if (raw === 'today' || raw === '7d' || raw === '30d') return raw
  return 'today'
}

/** Sum all token buckets in {@link UsageTotals}. */
export function totalTokensOf(totals: UsageTotals): number {
  return totals.inputTokens + totals.outputTokens + totals.cacheReadTokens + totals.cacheWriteTokens
}

/** Cache hit ratio across total input tokens (`cacheRead / (input + cacheRead + cacheWrite)`). */
export function cacheHitRatioOf(totals: UsageTotals): number {
  const totalInput = totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens
  if (totalInput <= 0) return 0
  return totals.cacheReadTokens / totalInput
}

/**
 * Build the usage content nodes bound under `data.usage.*`.
 * - `mode === 'session'`: omits range switcher, keeps view focused on the current chat.
 * - `mode === 'global'`: shows Today / 7d / 30d segmented range switcher.
 */
export function buildUsageTabChildren(
  scope: DshGoScope,
  caps: DshGoCaps = {},
  options: { includeHealth?: boolean } = {},
): DshGoViewNode[] {
  const s = getDshGoStrings(caps.locale)
  const hasSession = typeof scope.sessionId === 'string' && scope.sessionId !== ''
  const children: DshGoViewNode[] = []

  if (!hasSession) {
    const rangeOptions: DshGoSegmentedOption[] = [
      { label: s.rangeToday, value: 'today' },
      { label: s.range7d, value: '7d' },
      { label: s.range30d, value: '30d' },
    ]
    children.push(
      supportsComponent(caps, 'segmented')
        ? {
          type: 'segmented',
          label: s.rangeLabel,
          bind: 'data.usage.range',
          options: rangeOptions,
          onChange: 'range',
        }
        : {
          type: 'options',
          id: 'range',
          options: rangeOptions,
          selected: { $: 'data.usage.range' },
        },
    )
  }

  children.push({
    type: 'stack',
    style: { card: 'tinted', padding: 'M', gap: 'S' },
    children: [
      {
        type: 'row',
        style: { gap: 'S', columns: 'equal' },
        children: [
          {
            type: 'metric',
            label: s.kpiCost,
            value: { $: 'data.usage.kpi.cost' },
            caption: { $: 'data.usage.kpi.costCaption' },
            trend: { $: 'data.usage.trendValues' },
          },
          {
            type: 'metric',
            label: s.kpiTokens,
            value: { $: 'data.usage.kpi.tokens' },
            caption: { $: 'data.usage.kpi.requestsCaption' },
          },
          {
            type: 'metric',
            label: s.kpiCacheHit,
            value: { $: 'data.usage.kpi.cacheHit' },
            tone: { $: 'data.usage.kpi.cacheTone' },
          },
        ],
      },
    ],
  })

  if (options.includeHealth === true) {
    children.push({
      type: 'callout',
      text: { $: 'data.usage.health.text' },
      tone: { $: 'data.usage.health.tone' },
    })
  }

  // Group heading above the card, matching DSH Go's native usage sheet rhythm.
  children.push(
    {
      type: 'text',
      text: s.modelsHeading,
      tone: 'muted',
      style: { size: 'caption', weight: 'semibold' },
    },
    {
      type: 'stack',
      style: { card: 'surface', padding: 'M', gap: 'S' },
      children: [
        {
          type: 'list',
          items: { $: 'data.usage.models' },
        },
      ],
    },
  )

  const breakdownNode: DshGoViewNode = {
    type: 'keyValue',
    items: { $: 'data.usage.breakdown' },
  }

  if (supportsComponent(caps, 'collapsible')) {
    children.push({
      type: 'collapsible',
      label: s.sectionBreakdownTitle,
      expanded: false,
      children: [breakdownNode],
    })
  } else {
    children.push(breakdownNode)
  }

  children.push({
    type: 'actions',
    items: [
      { label: s.actionCopySummary, action: 'copy', icon: 'copy' },
    ],
  })

  return children
}

/**
 * Build the View v2 tree for `usage-panel`:
 * - Session scope (`scope.sessionId` set): clean single-purpose chat usage details.
 * - Global scope (no `scope.sessionId`): two-tab global usage + provider quotas.
 */
export function buildUsagePanelView(
  scope: DshGoScope,
  caps: DshGoCaps = {},
  options: UsagePanelViewOptions = {},
): DshGoViewNode {
  const s = getDshGoStrings(caps.locale)
  const hasSession = typeof scope.sessionId === 'string' && scope.sessionId !== ''
  const usageChildren = buildUsageTabChildren(scope, caps, {
    ...(options.includeHealth !== undefined ? { includeHealth: options.includeHealth } : {}),
  })

  if (hasSession) {
    return {
      type: 'stack',
      v: 2,
      accent: 'app',
      title: s.sessionDetailTitle,
      style: { gap: 'M' },
      children: usageChildren,
    }
  }

  const quotaChildren = buildQuotaTabChildren(options.quotaOverview, caps)
  if (supportsComponent(caps, 'tabs')) {
    return {
      type: 'stack',
      v: 2,
      accent: 'app',
      title: s.usageTitle,
      style: { gap: 'M' },
      children: [
        {
          type: 'tabs',
          items: [
            { label: s.tabUsage, children: usageChildren },
            { label: s.tabQuota, children: quotaChildren },
          ],
        },
      ],
    }
  }

  // Fallback for older clients without `tabs`: render both sections sequentially.
  return {
    type: 'stack',
    v: 2,
    accent: 'app',
    title: s.usageTitle,
    style: { gap: 'M' },
    children: [
      ...usageChildren,
      {
        type: 'text',
        text: s.quotaTitle,
        tone: 'muted',
        style: { size: 'caption', weight: 'semibold' },
      },
      ...quotaChildren,
    ],
  }
}

/**
 * Build range-matched trend buckets (2..30 points) so `metric.trend` updates
 * dynamically across `session`, `today`, `7d`, and `30d`.
 */
export function buildRangeTrendBuckets(
  range: UsagePanelRange,
  summary: Pick<CostedSummary, 'byDay' | 'byHour'>,
  now: () => Date = () => new Date(),
): UsagePanelTrendBucket[] {
  if (range === '7d' || range === '30d') {
    const span = range === '30d' ? 30 : 7
    const byDayMap = new Map<string, { totals: UsageTotals; cost?: number }>()
    for (const row of summary.byDay) {
      byDayMap.set(row.day, row)
    }
    const out: UsagePanelTrendBucket[] = []
    for (let delta = -(span - 1); delta <= 0; delta += 1) {
      const day = shiftedDayKey(delta, now)
      const row = byDayMap.get(day)
      out.push({
        key: day,
        costCny: row?.cost ?? 0,
        tokens: row !== undefined ? totalTokensOf(row.totals) : 0,
      })
    }
    return out
  }

  // Fold `byHour` rows across models into per-hour buckets (`YYYY-MM-DDTHH`).
  const hourMap = new Map<string, { costCny: number; tokens: number }>()
  for (const row of summary.byHour) {
    const prev = hourMap.get(row.hour) ?? { costCny: 0, tokens: 0 }
    prev.costCny += typeof row.cost === 'number' && Number.isFinite(row.cost) ? row.cost : 0
    prev.tokens += totalTokensOf(row.totals)
    hourMap.set(row.hour, prev)
  }

  if (range === 'today') {
    const current = now()
    const todayPrefix = shiftedDayKey(0, () => current)
    const maxHour = Math.min(23, Math.max(1, current.getHours()))
    const out: UsagePanelTrendBucket[] = []
    for (let h = 0; h <= maxHour; h += 1) {
      const key = `${todayPrefix}T${String(h).padStart(2, '0')}`
      const cell = hourMap.get(key)
      out.push({
        key,
        costCny: cell?.costCny ?? 0,
        tokens: cell?.tokens ?? 0,
      })
    }
    return out
  }

  // `session`: ordered hourly buckets recorded in this session (capped at 30).
  const orderedHours = [...hourMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(-MAX_TREND_POINTS)
    .map(([key, cell]) => ({ key, costCny: cell.costCny, tokens: cell.tokens }))

  if (orderedHours.length >= 2) return orderedHours
  if (orderedHours.length === 1) {
    return [{ key: 'start', costCny: 0, tokens: 0 }, orderedHours[0]!]
  }
  return [
    { key: 'start', costCny: 0, tokens: 0 },
    { key: 'now', costCny: 0, tokens: 0 },
  ]
}

function rangeLabelOf(range: UsagePanelRange, locale?: string): string {
  const s = getDshGoStrings(locale)
  switch (range) {
    case 'session': return s.rangeSession
    case 'today': return s.rangeToday
    case '7d': return s.range7d
    case '30d': return s.range30d
  }
}

/** Build the data payload bound into `data.usage.*`. */
export function buildUsagePanelData(input: UsagePanelDataInput): UsagePanelData {
  const s = getDshGoStrings(input.locale)
  const { summary, currency, usdExchangeRate } = input
  const inFlight = input.streaming === true && typeof input.inFlightOutputTokens === 'number'
    ? Math.max(0, input.inFlightOutputTokens)
    : 0
  const totalTokens = totalTokensOf(summary.total) + inFlight
  const cacheRatio = cacheHitRatioOf(summary.total)
  const costReady = summary.costState === 'ready'
  const allUnpriced = costReady && summary.totalCost === 0 && summary.unpricedModels.length > 0 && totalTokens > 0

  const costValue = costReady && !allUnpriced
    ? formatCnyCost(summary.totalCost, currency, usdExchangeRate, false)
    : formatCompactTokens(totalTokens)

  let costCaption = rangeLabelOf(input.range, input.locale)
  if (!costReady) {
    costCaption = s.kpiPricingUnavailableHint
  } else if (summary.unpricedModels.length > 0) {
    costCaption = s.kpiUnpricedHint
  }

  const trendBuckets = buildRangeTrendBuckets(input.range, summary, input.now)
  const useCostTrend = costReady && trendBuckets.some(d => d.costCny > 0)
  const trendValues = useCostTrend
    ? trendBuckets.map(d => Number(convertCnyToCurrency(d.costCny, currency, usdExchangeRate).toFixed(4)))
    : trendBuckets.map(d => d.tokens)

  const breakdown: DshGoKeyValueItem[] = [
    { label: s.breakdownInput, value: formatCompactTokens(summary.total.inputTokens) },
    { label: s.breakdownCacheRead, value: formatCompactTokens(summary.total.cacheReadTokens) },
    { label: s.breakdownCacheWrite, value: formatCompactTokens(summary.total.cacheWriteTokens) },
    { label: s.breakdownOutput, value: formatCompactTokens(summary.total.outputTokens + inFlight) },
    { label: s.breakdownRequests, value: String(summary.total.requests) },
    ...(typeof input.speedTokensPerSec === 'number' && input.speedTokensPerSec > 0
      ? [{
        label: input.streaming === true ? s.kpiLiveSpeed : s.kpiLastSpeed,
        value: formatTokenSpeed(input.speedTokensPerSec),
        ...(input.streaming === true ? { tone: 'good' as const } : {}),
      }]
      : []),
    { label: s.breakdownRegion, value: currency === 'USD' ? s.regionOverseas : s.regionDomestic },
  ]

  const sortedModels = [...summary.byModel]
    .sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0) || totalTokensOf(b.totals) - totalTokensOf(a.totals))
    .slice(0, MAX_MODEL_ITEMS)

  const models: DshGoListItem[] = sortedModels.length > 0
    ? sortedModels.map(row => {
      const rowTokens = totalTokensOf(row.totals)
      const trailing = costReady && typeof row.cost === 'number' && row.cost > 0
        ? formatCnyCost(row.cost, currency, usdExchangeRate, false)
        : formatCompactTokens(rowTokens)
      return {
        title: row.model || 'unknown',
        subtitle: s.modelSubtitle(formatCompactTokens(rowTokens), row.totals.requests),
        trailing,
      }
    })
    : [
      {
        title: s.noModelsTitle,
        subtitle: s.noModelsSubtitle,
        tone: 'muted',
      },
    ]

  let health: UsagePanelData['health']
  if (input.contextHealth !== undefined) {
    const pressurePct = Math.min(100, Math.max(0, Math.round(input.contextHealth.axes.pressure.effectivePressure * 100)))
    const tone: 'good' | 'warn' | 'bad' = input.contextHealth.level === 'critical'
      ? 'bad'
      : input.contextHealth.level === 'warn'
        ? 'warn'
        : 'good'
    health = {
      text: s.healthSummary(pressurePct, input.contextHealth.level),
      tone,
    }
  }

  return {
    range: input.range,
    kpi: {
      cost: costValue,
      costCaption,
      tokens: formatCompactTokens(totalTokens),
      requestsCaption: s.requestsCaption(summary.total.requests),
      cacheHit: formatPercentRatio(cacheRatio),
      cacheTone: cacheRatio >= 0.5 ? 'good' : 'info',
    },
    trendValues,
    ...(health !== undefined ? { health } : {}),
    breakdown,
    models,
  }
}

/** Format a clean plain-text summary for the `copy` panel action. */
export function buildUsageCopySummary(input: UsagePanelDataInput): string {
  const s = getDshGoStrings(input.locale)
  const data = buildUsagePanelData(input)
  const lines = [
    s.copyHeader(rangeLabelOf(input.range, input.locale)),
    s.copyCostLine(data.kpi.cost),
    s.copyTokensLine(data.kpi.tokens, input.summary.total.requests, data.kpi.cacheHit),
  ]
  const top = [...input.summary.byModel].sort(
    (a, b) => (b.cost ?? 0) - (a.cost ?? 0) || totalTokensOf(b.totals) - totalTokensOf(a.totals),
  )[0]
  if (top !== undefined) {
    const topCost = input.summary.costState === 'ready' && typeof top.cost === 'number' && top.cost > 0
      ? formatCnyCost(top.cost, input.currency, input.usdExchangeRate, false)
      : formatCompactTokens(totalTokensOf(top.totals))
    lines.push(s.copyTopModelLine(top.model || 'unknown', topCost))
  }
  return lines.join('\n')
}
