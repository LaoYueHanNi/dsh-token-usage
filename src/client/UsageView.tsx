/**
 * The conversation view tab "Usage" (browser half): one entry of the
 * `conversation.view` slot ring (beside Chat / Trajectory), rendering the
 * per-session token & cost dashboard for the ACTIVE conversation. The tab
 * shows the focused session's totals (successful requests with a failure
 * pill, 4 token buckets, cost, hit rate, TTFT average, decode throughput) with a
 * scope switch between the session alone and its whole subagent subtree, a
 * per-hour trend chart and the per-model table from the host stats route
 * (`root` + `scope` scoped), and a subagent table below — each row drill-in
 * switches the focus to that child.
 *
 * Data sources: token/cost figures come from the host route (the pricing
 * rule chain's authority). The header's TTFT and throughput come from the
 * framework's retained `sessionStats` projection (`useProjection`), which
 * covers history written before this plugin was installed; the SUBAGENT
 * table's two timing columns instead read `children[].timing`, folded by the
 * host from recorded requests (post-install, timed requests only). A
 * footnote states both scopes so the difference is not a surprise.
 *
 * The subagent table's rows come from two sources: the session mirror lists
 * the LOCAL children (which is what makes a row drillable) and the host's
 * `subagents` roster supplies each child's semantic name and delegation
 * label — and is the only place an external child appears, as a dimmed,
 * non-drillable row that states it holds no local usage.
 *
 * On DSH 0.2/0.3 hosts, the root declares `data-conversation-composer-overlay`
 * so ConversationRoot hides the chat-column width handles and overlays the
 * composer seat. On DSH 0.4.0+ hosts (where that attribute and its `:has()`
 * rule were removed in favor of a sticky composer inside `[data-conversation-scroll]`),
 * the view detects the sticky composer seat in a layout effect and switches to
 * the official negative-bottom-margin + inner scroller layout while keeping
 * `dockMode="rail"` strictly unaffected.
 *
 * @module token-usage/client/UsageView
 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import type { SnapshotSelectorHook, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { ConversationFocus, ConversationViewRequest } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionListState, SessionSnapshot, UseProjection } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-client-connection/client'
// Type-only: merges the sessionStats key into SessionProjectionMap so
// useProjection('sessionStats') reads its real type.
import type {} from '@deepseek-ai/dsh-session-stats/client'
import type { BucketCosts, RequestPoint, SessionDetailStatsPayload, UsageTotals } from '../wire.ts'
import { useAsyncResource, useDebouncedValue } from './async-resource.ts'
import { fetchStats } from './stats-client.ts'
import type { ContextHealthFeatureSource } from './card-form.ts'
import { totalTokens } from './day.ts'
import { currencyViewOf, formatCost, formatDuration, formatSpeed, formatTimeOfDay, formatTokens, formatTtft } from './format.ts'
import type { CurrencyView } from './format.ts'
import { PricingStatus, costsAvailable } from './PricingStatus.tsx'
import { costCardDisplay, ExcludedCostValue, excludedCostSubline } from './ExcludedCostText.tsx'
import { ModelAssociationBadge, PricingAssociationProvider, UnpricedModelTag } from './PricingAssociations.tsx'
import { getPricingRevision, usePricingAssociationRefresh } from './pricing-associations.ts'
import { HitRateText } from './HitRateText.tsx'
import { HoverHint } from './HoverHint.tsx'
import { CONTEXT_HEALTH_SECTION_ID, ContextHealthCard, ContextHealthPill, type ManualCompactResult } from './ContextHealthCard.tsx'
import { RequestPoolSections } from './RequestPool.tsx'
import { aggregateScopedProjections, buildChildIndex, buildSideConversationRows, buildStatsFreshnessKey, buildSubagentRows, derivedParentOf, directSideIds, directSubagentIds, hasScopedRunningSession, resolveHeaderExecutionStats, resolveHeaderTiming, subagentRowText, subtreeIdsWithSide } from './session-stats.ts'
import type { ExecutionStageBreakdown, HeaderExecutionStats, SubagentRow } from './session-stats.ts'
import { CacheSavedPill, KPI_ICONS, PeakCostPill, RequestsCell, RequestsStatCard, StatCard } from './StatCard.tsx'
import statStyles from './StatCard.module.css'
import { BUCKET_DISPLAY_ORDER, COST_BUCKET_BY_TOKEN, TrendChart, activeCostOf, activeTokensOf, auxKindLabel, formatAuxBreakdown, formatMetricValue, hasBucketBreakdown, hasCostBreakdown, hitRatePct, soloBucket, toggleHiddenBucket } from './TrendChart.tsx'
import type { BucketKey, TrendActivePointState, TrendActiveSummary, TrendChartMetric, TrendChartMode } from './TrendChart.tsx'
import { useColorSchemeMirror } from './use-color-scheme.ts'
import type {
  DockTransitionDirection,
  ObservableBooleanSource,
  UsageScope,
  UsageViewControlState,
  UsageViewStateStore,
} from './usage-dock.ts'
import { deleteUsageViewCache, getUsageViewCache, setUsageViewCache } from './usage-view-cache.ts'
import styles from './UsageView.module.css'
import surface from './surface.module.css'

export type { UsageScope } from './usage-dock.ts'

/** Refresh debounce: bursts of session-mirror updates (one request's events)
 * collapse into a single fetch, so the dashboard refreshes at REQUEST
 * granularity instead of per event or per turn. */
const REFRESH_DEBOUNCE_MS = 250

/** Defer the background revalidation fetch after a dock <-> expand switch when
 * a cached snapshot already paints the screen, so the response does not drop a
 * full re-render into the middle of the host's 300ms column/slide transition. */
const DOCK_REFRESH_DEFER_MS = 350

/** Leading+trailing throttle window (ms) for ResizeObserver updates during
 * host layout transitions and sidebar drag gestures. */
const RESIZE_THROTTLE_MS = 80

/**
 * Container width (px) below which TrendChart's left/right floating tooltip
 * cannot dodge the center bar without covering it (svgWidth < 2*(225+18) + 54 = 540).
 * Below this threshold, UsageView docks TokenMixCard beneath the chart as a live
 * hover/pin readout and collapses trend switches into single-click cycle chips.
 */
const NARROW_TREND_BREAKPOINT = 540

/** Legacy host contract (DSH 0.2/0.3 ui-conversation ConversationRoot): views
 * that own a full-bleed scroller set this so the chat-column width handles
 * hide and the composer seat overlays instead of stealing clicks. Removed in
 * DSH 0.4.0 in favor of sticky composer + view-owned negative bottom margin. */
const COMPOSER_OVERLAY = { 'data-conversation-composer-overlay': '' } as const

/**
 * Detect whether `rootEl` is mounted inside a DSH 0.4.0+ `[data-conversation-scroll]`
 * container whose composer seat uses `position: sticky`. Returns false on DSH
 * 0.2/0.3 hosts (no `data-conversation-scroll`, or `position: absolute` composer
 * seat) and when docked in the right sidebar.
 */
function detectStickyComposerHost(rootEl: HTMLElement | null): boolean {
  if (rootEl === null || typeof window === 'undefined') return false
  const scrollBody = rootEl.closest('[data-conversation-scroll]')
  if (scrollBody === null) return false
  for (const child of Array.from(scrollBody.children)) {
    if (child === rootEl || child.contains(rootEl)) continue
    if (window.getComputedStyle(child).position === 'sticky') return true
  }
  return false
}

/** Stable fallback selector hook used when a caller mounts UsageView without
 * the host's `useSession` seat (keeps hook call order unconditional). */
const USE_SESSION_FALLBACK: SnapshotSelectorHook<SessionSnapshot | undefined> = selector => selector(undefined)

/** Compact right-dock glyph rendered inside the inline "Dock to sidebar" button. */
function DockToRailIcon(): ReactNode {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="11" rx="2" stroke="currentColor" strokeWidth="1.25" />
      <line x1="10" y1="2.5" x2="10" y2="13.5" stroke="currentColor" strokeWidth="1.25" />
      <path d="M5 8H8.2M8.2 8L6.8 6.6M8.2 8L6.8 9.4" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** Compact expand glyph rendered inside the rail "Expand" button. */
function ExpandToInlineIcon(): ReactNode {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="11" rx="2" stroke="currentColor" strokeWidth="1.25" />
      <line x1="10" y1="2.5" x2="10" y2="13.5" stroke="currentColor" strokeWidth="1.25" />
      <path d="M8.4 8H5.2M5.2 8L6.6 6.6M5.2 8L6.6 9.4" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** Props: the conversation-view runtime seat (standard kit) plus the locale
 * seat. `useSession` is optional for standalone callers/tests; when supplied
 * by the host slot, live running state replaces idle 5s fallback polling. */
export interface UsageViewProps {
  useSession?: SnapshotSelectorHook<SessionSnapshot> | undefined
  useSessions: SnapshotSelectorHook<SessionListState>
  useProjection: UseProjection
  sessionId: SessionId
  /** Host conversation-view callback that jumps to the Trajectory inspector for a tool call. */
  inspectCall?: ((callId: string) => void) | undefined
  /** Host conversation-view callback (`ConvViewOwnerProps.inspectRequest`) that jumps to Trajectory for one model request. */
  inspectRequest?: ((turn: number, step: number) => void) | undefined
  /** Optional session-controller helper that pages older history through `seq` so Trajectory can focus & open details. */
  ensureHistoryThrough?: ((seq: number) => Promise<void> | void) | undefined
  /** Optional host predicate indicating whether a local subagent id can be opened via `UiWorkspace.openSession(SubagentAddress)`. */
  canOpenSubagent?: ((id: string) => boolean) | undefined
  /** Optional host action opening a local subagent session directly in the workspace. */
  onOpenSubagent?: ((id: string) => void) | undefined
  /** Optional host callback to execute `/compact` on the active root session. */
  compactSession?: (() => Promise<ManualCompactResult>) | undefined
  /** Explicit Beta Context Checkup override (defaults to `false`). */
  contextHealthEnabled?: boolean | undefined
  /** Live-subscribed Beta Context Checkup feature source injected by the client plugin entry. */
  contextHealthFeature?: ContextHealthFeatureSource | undefined
  /** Host conversation-view callback to switch views within the current session. */
  openView?: ((view: string, focus: ConversationFocus) => void) | undefined
  /** One-shot focus request delivered by `conversation.view`. */
  viewRequest?: ConversationViewRequest | { readonly view: string; readonly focus: unknown } | null | undefined
  /** Acknowledge a consumed `viewRequest` on `conversation.view`. */
  completeViewRequest?: (() => void) | undefined
  /** Current container dock placement (`'inline'` in main view, `'rail'` in right sidebar). */
  dockMode?: 'inline' | 'rail' | undefined
  /** Static override indicating whether right-sidebar docking is available. */
  canDockToRail?: boolean | undefined
  /** Live-subscribed availability source for right-sidebar docking. */
  dockAvailableSource?: ObservableBooleanSource | undefined
  /** Action invoked when the user clicks "Dock to sidebar" in inline mode. */
  onDockToRail?: ((openView?: ((view: string, focus: ConversationFocus) => void) | undefined) => void) | undefined
  /** Action invoked when the user clicks "Expand" in rail mode. */
  onExpandToInline?: (() => void) | undefined
  /** Lifted per-session view control store shared across inline <-> rail transitions. */
  viewStateStore?: UsageViewStateStore | undefined
  /** Notification fired when inline UsageView mounts or updates its `openView` callback. */
  onInlineMounted?: ((sessionId: SessionId, openView: ((view: string, focus: ConversationFocus) => void) | undefined) => void) | undefined
  t: TranslateNS<'token-usage'>
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise(resolve => {
    const onAbort = (): void => {
      window.clearTimeout(timer)
      resolve(false)
    }
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** One fetch of the session-scoped summary from the host stats route.
 * The request carries a RANGE RULE (root + scope), never the enumerated
 * subtree: the host expands it from its session-metadata lineage, so the URL
 * stays O(1) however many subagents the conversation has. */
function fetchSessionSummary(
  root: string,
  scope: UsageScope,
  signal: AbortSignal,
): Promise<SessionDetailStatsPayload> {
  if (typeof root !== 'string' || root.trim() === '') {
    return Promise.reject(new Error('missing sessionId for session usage summary'))
  }
  return fetchStats(
    { intent: 'session', root, scope: scope === 'tree' ? 'subtree' : 'self' },
    { signal },
  )
}

/**
 * The subagent row's hover: the semantic name (when recorded and distinct
 * from the session id), followed by the session id and lifecycle mode.
 * Never shows the session title, which on older subagents is merely a
 * truncated prompt prefix.
 */
function subagentHover(row: SubagentRow, t: TranslateNS<'token-usage'>): string {
  const name = row.name !== undefined && row.name !== row.id ? row.name : undefined
  if (row.external) {
    const ext = t('view.subagents.tip.external', { id: row.id })
    return name !== undefined ? `${name} · ${ext}` : ext
  }
  const session = t('view.subagents.tip.session', { id: row.id })
  const mode = row.mode === 'one-shot' || row.mode === 'continuable'
    ? t(row.mode === 'one-shot' ? 'view.subagents.mode.one-shot' : 'view.subagents.mode.continuable')
    : undefined
  return [name, session, mode].filter((part): part is string => part !== undefined).join(' · ')
}

/**
 * The subagent table's name column: single-line description text (semantic
 * name lives in the hover so it never duplicates or crowds the concise
 * delegation label). A local row is the drill-in button; an external row is
 * plain text, because there is no session behind it to drill into.
 */
function SubagentNameCell(props: {
  text: string
  title: string
  onDrill: (() => void) | undefined
}): ReactNode {
  const { text, title, onDrill } = props
  const desc = <span className={styles['childDesc']}>{text}</span>
  return onDrill === undefined
    ? <span className={styles['childIdentity']} title={title}>{desc}</span>
    : (
      <button
        type="button"
        className={`${styles['childIdentity']} ${styles['childLink']}`}
        title={title}
        onClick={onDrill}
      >
        {desc}
      </button>
    )
}

/** Minimum visual width share (%) for a non-zero token bucket segment so small
 * buckets (e.g. 0.3% output next to 98% cache read) remain visible and clickable. */
const MIN_MIX_SEGMENT_PCT = 4

function tokenMixFullLabelKey(key: BucketKey): 'view.tokenMix.input' | 'view.tokenMix.output' | 'view.tokenMix.cacheRead' | 'view.tokenMix.cacheWrite' {
  if (key === 'inputTokens') return 'view.tokenMix.input'
  if (key === 'outputTokens') return 'view.tokenMix.output'
  if (key === 'cacheReadTokens') return 'view.tokenMix.cacheRead'
  return 'view.tokenMix.cacheWrite'
}

function tokenMixColorClass(key: BucketKey): string {
  if (key === 'inputTokens') return styles['mixColorInput'] ?? ''
  if (key === 'outputTokens') return styles['mixColorOutput'] ?? ''
  if (key === 'cacheReadTokens') return styles['mixColorCacheRead'] ?? ''
  return styles['mixColorCacheWrite'] ?? ''
}

function formatBucketShare(value: number, total: number): string {
  if (value <= 0 || total <= 0) return '0%'
  const pct = (value / total) * 100
  if (pct < 0.1) return '<0.1%'
  if (pct >= 99.95) return '100%'
  return `${String(Number(pct.toFixed(1)))}%`
}

/**
 * Compact companion tile in the single-row top overview band: on wide panes it
 * sits flush beside the 6 single-row KPI cards (~50px tall: stacked share bar
 * over the 4 inline toggle chips); on narrower panes (<= 980px) it folds beneath
 * the 6-card row as a slim single-line strip showing values, shares, and the
 * inline share bar. Single-click toggles a bucket, double-click isolates it.
 */
const TokenMixCard = memo(function TokenMixCard({
  totals,
  bucketCosts,
  metric = 'tokens',
  view = { symbol: '￥', rate: 1 },
  hiddenBuckets,
  disabled,
  embedded = false,
  activePoint = null,
  costAvailable = false,
  reserveEventSlot = false,
  auxSummaryCount = 0,
  hasPeakSummary = false,
  onUnpin,
  onToggle,
  onSolo,
  onReset,
  t,
}: {
  totals: UsageTotals
  bucketCosts?: BucketCosts | undefined
  metric?: TrendChartMetric | undefined
  view?: CurrencyView | undefined
  hiddenBuckets: ReadonlySet<BucketKey>
  disabled: boolean
  embedded?: boolean | undefined
  activePoint?: TrendActivePointState | null | undefined
  costAvailable?: boolean | undefined
  reserveEventSlot?: boolean | undefined
  auxSummaryCount?: number | undefined
  hasPeakSummary?: boolean | undefined
  onUnpin?: (() => void) | undefined
  onToggle: (bucket: BucketKey) => void
  onSolo: (bucket: BucketKey) => void
  onReset: () => void
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const clickTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => {
    window.clearTimeout(clickTimer.current)
  }, [])

  const handleClick = (bucket: BucketKey): void => {
    if (disabled) return
    window.clearTimeout(clickTimer.current)
    clickTimer.current = window.setTimeout(() => onToggle(bucket), 150)
  }

  const handleDoubleClick = (bucket: BucketKey): void => {
    if (disabled) return
    window.clearTimeout(clickTimer.current)
    onSolo(bucket)
  }

  const point = activePoint?.point ?? null
  const pointHasCostBuckets = point !== null && hasCostBreakdown(point)
  const pointHasTokenBuckets = point !== null && hasBucketBreakdown(point)
  const costMode = point !== null
    ? metric === 'cost' && pointHasCostBuckets
    : metric === 'cost' && !disabled && bucketCosts !== undefined
  const grandTotal = point !== null
    ? (costMode ? (point.cost ?? 0) : point.tokens)
    : (costMode
      ? bucketCosts!.inputCost + bucketCosts!.outputCost + bucketCosts!.cacheReadCost + bucketCosts!.cacheWriteCost
      : totalTokens(totals))
  const formatMixValue = (value: number): string =>
    costMode ? formatCost(value, view) : formatTokens(value)
  const items = BUCKET_DISPLAY_ORDER.map(key => {
    const value = point !== null
      ? (costMode ? (point[COST_BUCKET_BY_TOKEN[key]] ?? 0) : (point[key] ?? 0))
      : (costMode ? bucketCosts![COST_BUCKET_BY_TOKEN[key]] : totals[key])
    const hidden = !disabled && hiddenBuckets.has(key)
    return {
      key,
      fullLabel: t(tokenMixFullLabelKey(key)),
      value,
      valueText: formatMixValue(value),
      hidden,
      shareText: formatBucketShare(value, grandTotal),
      colorClass: tokenMixColorClass(key),
    }
  })

  const activeSegments = items.filter(item => !item.hidden && item.value > 0)
  const activeTotal = activeSegments.reduce((sum, item) => sum + item.value, 0)
  const rawWidths = activeSegments.map(item => Math.max(MIN_MIX_SEGMENT_PCT, (item.value / activeTotal) * 100))
  const widthSum = rawWidths.reduce((sum, w) => sum + w, 0)
  const hasHidden = !disabled && hiddenBuckets.size > 0
  const pointHit = point !== null ? hitRatePct(point) : null
  const pointAuxBadge = point !== null && point.isAux === true
    ? (point.auxKind !== undefined ? auxKindLabel(point.auxKind, t) : t('chart.aux.badge'))
    : null
  const pointAuxDetails = point !== null && point.isAux !== true ? point.auxDetails : undefined
  const pointAuxTotalCount = pointAuxDetails?.reduce((sum, item) => sum + item.count, 0) ?? 0
  const eventChips: { key: string; cls: string; text: string }[] = []
  if (embedded) {
    if (point !== null) {
      if ((point.failures ?? 0) > 0) {
        eventChips.push({
          key: 'failure',
          cls: styles['tokenMixEventFailure'] ?? '',
          text: `● ${t('chart.mix.summaryFailures', { count: String(point.failures) })}`,
        })
      }
      if ((point.compactions ?? 0) > 0) {
        eventChips.push({
          key: 'compaction',
          cls: styles['tokenMixEventCompaction'] ?? '',
          text: `▲ ${t('chart.mix.summaryCompactions', { count: String(point.compactions) })}`,
        })
      }
      if (pointAuxDetails !== undefined && pointAuxDetails.length > 0) {
        eventChips.push({
          key: 'aux',
          cls: styles['tokenMixEventAux'] ?? '',
          text: `◆ ${t('chart.tooltip.aux', {
            count: String(pointAuxTotalCount),
            detail: formatAuxBreakdown(pointAuxDetails, metric, costAvailable, view, t),
          })}`,
        })
      }
      if (costAvailable && (point.peakCost ?? 0) > 0 && point.cost !== undefined) {
        const peakVal = Math.min(point.cost, point.peakCost!)
        const offPeakVal = Math.max(0, point.cost - peakVal)
        eventChips.push({
          key: 'peak',
          cls: styles['tokenMixEventPeak'] ?? '',
          text: `● ${offPeakVal > 1e-6
            ? t('chart.tooltip.peakSplit', {
              peak: formatCost(peakVal, view),
              offPeak: formatCost(offPeakVal, view),
            })
            : t('chart.tooltip.peakOnly')}`,
        })
      }
      if (point.advisories !== undefined && point.advisories.length > 0) {
        for (const adv of point.advisories.slice(0, 2)) {
          const glyph = adv.outcome === 'accepted' ? '■' : adv.outcome === 'declined' ? '□' : '○'
          const levelText = t(adv.level === 'critical' ? 'advisory.level.critical' : 'advisory.level.warn')
          const outcomeText = t(`advisory.outcome.${adv.outcome}`)
          eventChips.push({
            key: `adv-${adv.id}`,
            cls: styles['tokenMixEventAdvisory'] ?? '',
            text: `${glyph} ${t('chart.tooltip.advisory', { level: levelText, outcome: outcomeText })}`,
          })
        }
      }
    } else if (reserveEventSlot) {
      if ((totals.failures ?? 0) > 0) {
        eventChips.push({
          key: 'sum-failure',
          cls: styles['tokenMixEventFailure'] ?? '',
          text: `● ${t('chart.mix.summaryFailures', { count: String(totals.failures) })}`,
        })
      }
      if ((totals.compactions ?? 0) > 0) {
        eventChips.push({
          key: 'sum-compaction',
          cls: styles['tokenMixEventCompaction'] ?? '',
          text: `▲ ${t('chart.mix.summaryCompactions', { count: String(totals.compactions) })}`,
        })
      }
      if (auxSummaryCount > 0) {
        eventChips.push({
          key: 'sum-aux',
          cls: styles['tokenMixEventAux'] ?? '',
          text: `◆ ${t('chart.mix.summaryAux', { count: String(auxSummaryCount) })}`,
        })
      }
      if (eventChips.length === 0 && costAvailable && hasPeakSummary) {
        eventChips.push({
          key: 'sum-peak',
          cls: styles['tokenMixEventPeak'] ?? '',
          text: `● ${t('chart.mix.summaryPeak')}`,
        })
      }
    }
  }
  const showEventRow = embedded && (reserveEventSlot || eventChips.length > 0)
  const expandPinnedEvents = activePoint?.pinned === true && eventChips.length > 1
  const showBucketsGrid = point === null || pointHasCostBuckets || pointHasTokenBuckets

  return (
    <div
      className={embedded ? styles['tokenMixEmbedded'] : `${surface['surface']} ${styles['tokenMixCard']}`}
      role="group"
      aria-label={t('chart.legend.label')}
      data-token-mix="true"
      data-token-mix-embedded={embedded ? 'true' : undefined}
      data-token-mix-live={point !== null ? 'true' : undefined}
      data-mix-metric={costMode ? 'cost' : 'tokens'}
    >
      {embedded
        ? (
          <div className={styles['tokenMixInspectHead']} data-token-mix-inspect="true">
            {point !== null && activePoint !== null
              ? (
                <>
                  <span className={styles['tokenMixInspectTitle']}>
                    <span className={styles['tokenMixInspectLabel']}>{point.full}</span>
                    {point.peak === true ? <span className={styles['tokenMixPeakBadge']}>{t('chart.peak.badge')}</span> : null}
                    {pointAuxBadge !== null ? <span className={styles['tokenMixAuxBadge']}>{pointAuxBadge}</span> : null}
                    {activePoint.pinned && onUnpin !== undefined
                      ? (
                        <button
                          type="button"
                          className={styles['tokenMixPinBtn']}
                          title={t('chart.mix.unpinHint')}
                          data-token-mix-unpin="true"
                          onClick={onUnpin}
                        >
                          {t('chart.mix.pinned')} ×
                        </button>
                      )
                      : null}
                  </span>
                  <span className={styles['tokenMixInspectMeta']}>
                    {point.requests !== undefined
                      ? (
                        <span>
                          {t('chart.tooltip.requests', { count: String(point.requests) })}
                          {(point.failures ?? 0) > 0 ? `/${point.failures}` : ''}
                        </span>
                      )
                      : null}
                    <span className={styles['tokenMixInspectVal']}>{formatMetricValue(activePoint.activeValue, metric, view)}</span>
                    {pointHit !== null ? <span className={styles['tokenMixInspectHit']}>{pointHit}</span> : null}
                  </span>
                </>
              )
              : (
                <>
                  <span className={styles['tokenMixInspectTitle']}>
                    <span className={styles['tokenMixInspectLabel']}>{t('chart.mix.summary', { count: String(totals.requests) })}</span>
                  </span>
                  <span className={styles['tokenMixInspectMeta']}>
                    {hasHidden
                      ? (
                        <button type="button" className={styles['tokenMixReset']} onClick={onReset}>
                          {t('chart.legend.reset')}
                        </button>
                      )
                      : disabled
                        ? <span className={styles['tokenMixHint']}>{t('view.tokenMix.costModeHint')}</span>
                        : <span className={styles['tokenMixPinHint']}>{t('chart.mix.pinHint')}</span>}
                  </span>
                </>
              )}
          </div>
        )
        : null}

      <div className={styles['tokenMixBarRow']}>
        <div
          className={disabled && point === null ? `${styles['tokenMixBar']} ${styles['tokenMixBarDisabled']}` : styles['tokenMixBar']}
          data-token-mix-bar="true"
        >
          {activeSegments.map((item, idx) => {
            const widthPct = widthSum > 0 ? (rawWidths[idx]! / widthSum) * 100 : 0
            const tip = disabled
              ? `${item.fullLabel} ${item.valueText} (${item.shareText})`
              : `${item.fullLabel} ${item.valueText} (${item.shareText}) · ${t('chart.legend.toggleHint')}`
            return (
              <button
                key={item.key}
                type="button"
                tabIndex={-1}
                disabled={disabled}
                data-mix-seg={item.key}
                title={tip}
                className={`${styles['tokenMixSeg']} ${item.colorClass}`}
                style={{ width: `${widthPct.toFixed(1)}%` }}
                onClick={() => handleClick(item.key)}
                onDoubleClick={() => handleDoubleClick(item.key)}
              />
            )
          })}
        </div>
        {!embedded
          ? (
            <div
              className={hasHidden || disabled ? `${styles['tokenMixSlot']} ${styles['tokenMixSlotOpen']}` : styles['tokenMixSlot']}
              data-token-mix-slot={hasHidden || disabled ? 'open' : 'closed'}
            >
              {hasHidden
                ? (
                  <button type="button" className={styles['tokenMixReset']} onClick={onReset}>
                    {t('chart.legend.reset')}
                  </button>
                )
                : <span className={styles['tokenMixHint']}>{t('view.tokenMix.costModeHint')}</span>}
            </div>
          )
          : null}
      </div>

      {showBucketsGrid
        ? (
          <div className={styles['tokenMixList']}>
            {items.map(item => {
              const tip = disabled
                ? `${item.fullLabel} ${item.valueText} (${item.shareText})`
                : `${item.fullLabel} ${item.valueText} (${item.shareText}) · ${t('chart.legend.toggleHint')}`
              return (
                <button
                  key={item.key}
                  type="button"
                  disabled={disabled}
                  aria-pressed={!item.hidden}
                  data-bucket={item.key}
                  title={tip}
                  className={item.hidden ? `${styles['tokenMixItem']} ${styles['tokenMixItemHidden']}` : styles['tokenMixItem']}
                  onClick={() => handleClick(item.key)}
                  onDoubleClick={() => handleDoubleClick(item.key)}
                >
                  <span className={styles['tokenMixItemLeft']}>
                    <span className={`${styles['tokenMixDot']} ${item.colorClass}`} aria-hidden="true" />
                    <span className={styles['tokenMixName']}>{item.fullLabel}</span>
                  </span>
                  <span className={styles['tokenMixItemRight']}>
                    <b className={item.value === 0 ? `${styles['tokenMixVal']} ${styles['tokenMixValZero']}` : styles['tokenMixVal']}>
                      {item.valueText}
                    </b>
                    <span className={styles['tokenMixPct']}>{item.shareText}</span>
                  </span>
                </button>
              )
            })}
          </div>
        )
        : null}

      {showEventRow
        ? (
          <div
            className={expandPinnedEvents ? `${styles['tokenMixEvents']} ${styles['tokenMixEventsPinned']}` : styles['tokenMixEvents']}
            data-token-mix-events="true"
            title={eventChips.map(item => item.text).join(' · ') || undefined}
          >
            {eventChips.length > 0
              ? eventChips.map(item => (
                <span key={item.key} className={`${styles['tokenMixEventChip']} ${item.cls}`}>
                  {item.text}
                </span>
              ))
              : <span className={styles['tokenMixEventEmpty']}>{t('chart.mix.eventNone')}</span>}
          </div>
        )
        : null}
    </div>
  )
})

function monotonicNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

/** Minimum difference (ms) between cumulative stage time and wall clock before
 * rendering a parallel-overlap / gap comparison line inside the hover card. */
const WALL_DIFF_DISPLAY_FLOOR_MS = 500

/** Minimum visual bar share (%) for non-zero execution stage segments. */
const MIN_STAGE_SEGMENT_PCT = 4

interface VisibleStageSegment {
  readonly key: 'ttft' | 'decode' | 'otherLlm' | 'tool'
  readonly label: string
  readonly ms: number
  readonly colorClass: string
  readonly widthPct: number
}

function buildStagePresentation(
  breakdown: ExecutionStageBreakdown,
  t: TranslateNS<'token-usage'>,
): {
  readonly visibleStages: readonly VisibleStageSegment[]
  readonly barSegments: readonly VisibleStageSegment[]
} {
  const all = [
    { key: 'ttft' as const, label: t('view.duration.popover.ttft'), ms: breakdown.ttftMs, colorClass: styles['stageColorTtft'] ?? '' },
    { key: 'decode' as const, label: t('view.duration.popover.decode'), ms: breakdown.decodeMs, colorClass: styles['stageColorDecode'] ?? '' },
    { key: 'otherLlm' as const, label: t('view.duration.popover.otherLlm'), ms: breakdown.otherLlmMs, colorClass: styles['stageColorOther'] ?? '' },
    { key: 'tool' as const, label: t('view.duration.popover.tool'), ms: breakdown.toolMs, colorClass: styles['stageColorTool'] ?? '' },
  ]
  const visibleBase = all.filter(stage => stage.key !== 'otherLlm' || stage.ms > 0)
  const nonZero = visibleBase.filter(stage => stage.ms > 0)
  const rawWidths = nonZero.map(stage => Math.max(MIN_STAGE_SEGMENT_PCT, (stage.ms / breakdown.totalMs) * 100))
  const widthSum = rawWidths.reduce((sum, w) => sum + w, 0)
  const widthByKey = new Map<string, number>()
  nonZero.forEach((stage, idx) => {
    widthByKey.set(stage.key, widthSum > 0 ? (rawWidths[idx]! / widthSum) * 100 : 0)
  })
  const visibleStages: VisibleStageSegment[] = visibleBase.map(stage => ({
    ...stage,
    widthPct: widthByKey.get(stage.key) ?? 0,
  }))
  const barSegments = visibleStages.filter(stage => stage.ms > 0)
  return { visibleStages, barSegments }
}

function useLiveWallClock(
  wallMs: number | undefined,
  activeTurnCount: number,
  snapshotReceivedAt: number,
): { readonly liveWallMs: number | undefined; readonly isLiveWall: boolean } {
  const isLiveWall = wallMs !== undefined && activeTurnCount > 0
  const [, setTick] = useState(0)

  useEffect(() => {
    if (!isLiveWall) return
    const timer = window.setInterval(() => {
      setTick(n => (n + 1) % 1_000_000)
    }, 1_000)
    return () => {
      window.clearInterval(timer)
    }
  }, [isLiveWall, snapshotReceivedAt])

  const liveExtraMs = isLiveWall ? Math.max(0, monotonicNow() - snapshotReceivedAt) : 0
  const liveWallMs = wallMs !== undefined ? wallMs + liveExtraMs : undefined
  return { liveWallMs, isLiveWall }
}

function DurationBreakdownPopover({
  stats,
  snapshotReceivedAt,
  showWall,
  t,
}: {
  stats: HeaderExecutionStats
  snapshotReceivedAt: number
  showWall: boolean
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const { breakdown, wallMs, activeTurnCount, isTreeScope, turns, steps, selfTurns } = stats
  const { liveWallMs, isLiveWall } = useLiveWallClock(
    showWall ? wallMs : undefined,
    activeTurnCount,
    snapshotReceivedAt,
  )
  const { visibleStages, barSegments } = buildStagePresentation(breakdown, t)
  const wallDiffMs = liveWallMs !== undefined && breakdown.totalMs > 0
    ? breakdown.totalMs - liveWallMs
    : undefined
  const showWallDiff = wallDiffMs !== undefined && Math.abs(wallDiffMs) >= WALL_DIFF_DISPLAY_FLOOR_MS
  const showTurns = turns > 0 || steps > 0
  const childTurns = isTreeScope && selfTurns !== undefined ? Math.max(0, turns - selfTurns) : undefined

  return (
    <div className={styles['execPop']} data-duration-popover="true">
      <div className={styles['execPopHead']}>
        <span className={styles['execPopTitle']}>{t('view.duration.popover.title')}</span>
        <span className={styles['execPopTotal']}>
          {breakdown.totalMs > 0
            ? t('view.duration.cumulativeInline', { duration: formatDuration(breakdown.totalMs) })
            : '—'}
        </span>
      </div>

      {barSegments.length > 0
        ? (
          <div className={styles['execPopTrack']} aria-hidden="true">
            {barSegments.map(stage => (
              <span
                key={stage.key}
                className={`${styles['execPopSeg']} ${stage.colorClass}`}
                style={{ width: `${stage.widthPct.toFixed(1)}%` }}
              />
            ))}
          </div>
        )
        : null}

      <div className={styles['execPopRows']}>
        {visibleStages.map(stage => (
          <div key={stage.key} className={styles['execPopRow']} data-duration-stage={stage.key}>
            <span className={styles['execPopLabel']}>
              <span className={`${styles['execPopDot']} ${stage.colorClass}`} aria-hidden="true" />
              <span className={stage.ms === 0 ? styles['execPopNameMuted'] : styles['execPopName']}>
                {stage.label}
              </span>
              {breakdown.totalMs > 0 && stage.ms > 0
                ? <span className={styles['execPopPct']}>{formatBucketShare(stage.ms, breakdown.totalMs)}</span>
                : null}
            </span>
            <span className={stage.ms === 0 ? styles['execPopValMuted'] : styles['execPopVal']}>
              {formatDuration(stage.ms)}
            </span>
          </div>
        ))}
      </div>

      {liveWallMs !== undefined
        ? (
          <div className={styles['execPopWall']} data-duration-wall="true">
            <div className={styles['execPopRow']}>
              <span className={styles['execPopLabel']}>
                <span className={styles['execPopName']}>{t('view.duration.popover.wall')}</span>
                {isLiveWall
                  ? (
                    <span className={styles['execPopLive']} data-duration-wall-live="true">
                      <span className={styles['execPopLiveDot']} aria-hidden="true" />
                      {t('view.duration.popover.live')}
                    </span>
                  )
                  : null}
              </span>
              <span className={styles['execPopVal']} data-duration-wall-value="true">
                {formatDuration(liveWallMs)}
              </span>
            </div>
            {showWallDiff
              ? (
                <div
                  className={wallDiffMs > 0 ? styles['execPopDiffOverlap'] : styles['execPopDiffGap']}
                  data-duration-wall-diff={wallDiffMs > 0 ? 'overlap' : 'gap'}
                >
                  {wallDiffMs > 0
                    ? t('view.duration.popover.overlap', { duration: formatDuration(wallDiffMs) })
                    : t('view.duration.popover.gap', { duration: formatDuration(-wallDiffMs) })}
                </div>
              )
              : null}
          </div>
        )
        : null}

      {showTurns
        ? (
          <div className={styles['execPopWall']} data-duration-turns="true">
            <div className={styles['execPopRow']}>
              <span className={styles['execPopNameMuted']}>{t('view.duration.popover.turns')}</span>
              <span className={styles['execPopVal']}>
                {t('view.duration.popover.turnsSteps', {
                  turns: turns.toLocaleString(),
                  steps: steps.toLocaleString(),
                })}
              </span>
            </div>
            {childTurns !== undefined && selfTurns !== undefined
              ? (
                <div className={styles['execPopTurnsSub']}>
                  {t('view.duration.popover.turnsSplit', {
                    self: selfTurns.toLocaleString(),
                    children: childTurns.toLocaleString(),
                  })}
                </div>
              )
              : null}
          </div>
        )
        : null}

      <div className={styles['execPopFoot']}>
        {isTreeScope ? t('view.duration.popover.noteTree') : t('view.duration.popover.noteSession')}
      </div>
    </div>
  )
}

function ExecutionDurationCard({
  stats,
  snapshotReceivedAt,
  t,
}: {
  stats: HeaderExecutionStats | undefined
  snapshotReceivedAt: number
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const totalMs = stats?.breakdown.totalMs ?? 0
  const hasHostWall = stats?.wallMs !== undefined
    && !(stats.wallMs === 0 && totalMs > 0 && stats.activeTurnCount === 0)
  const label = stats !== undefined && !hasHostWall
    ? t('view.duration.cumulativeTitle')
    : t('view.duration')
  const primaryMs = stats === undefined
    ? undefined
    : hasHostWall
      ? stats.wallMs
      : stats.breakdown.totalMs
  const primaryText = primaryMs !== undefined && (primaryMs > 0 || (stats !== undefined && stats.activeTurnCount > 0))
    ? formatDuration(primaryMs)
    : '—'
  const showCumulativeMeta = hasHostWall && totalMs > 0
  const stageVisual = stats !== undefined && totalMs > 0
    ? buildStagePresentation(stats.breakdown, t)
    : undefined
  const modelMs = stats !== undefined
    ? stats.breakdown.ttftMs + stats.breakdown.decodeMs + stats.breakdown.otherLlmMs
    : 0
  const toolMs = stats?.breakdown.toolMs ?? 0
  const inlineSummary = stats === undefined || totalMs === 0
    ? undefined
    : toolMs > 0
      ? `${t('view.duration.modelShort', { duration: formatDuration(modelMs) })} · ${t('view.duration.toolShort', { duration: formatDuration(toolMs) })}`
      : stats.breakdown.ttftMs > 0 && stats.breakdown.decodeMs > 0
        ? `${t('view.duration.ttftShort', { duration: formatDuration(stats.breakdown.ttftMs) })} · ${t('view.duration.decodeShort', { duration: formatDuration(stats.breakdown.decodeMs) })}`
        : t('view.duration.modelShort', { duration: formatDuration(modelMs) })
  const overlapMs = hasHostWall && stats?.wallMs !== undefined && totalMs > stats.wallMs
    ? totalMs - stats.wallMs
    : 0
  const cardClasses = [
    surface['surface'],
    statStyles['card'],
    styles['durationCardSpan'],
    stats !== undefined ? statStyles['cardInteractive'] : undefined,
  ].filter(Boolean).join(' ')

  const cardElement = (
    <div className={cardClasses} data-kpi-card="duration">
      <div className={styles['durationCardHead']}>
        <span className={statStyles['cardLabel']}>
          <span className={statStyles['cardLabelIcon']} data-kpi-label-icon="true" aria-hidden="true">
            {KPI_ICONS.duration}
          </span>
          {label}
        </span>
        {showCumulativeMeta
          ? (
            <span className={styles['durationCardMeta']} data-duration-cumulative="true">
              {t('view.duration.cumulativeInline', { duration: formatDuration(totalMs) })}
            </span>
          )
          : null}
      </div>
      <div className={styles['durationCardMain']}>
        <span className={statStyles['cardValue']} data-duration-primary="true">{primaryText}</span>
        {stageVisual !== undefined && stageVisual.barSegments.length > 0
          ? (
            <div className={styles['durationCardVisual']}>
              <div className={styles['durationTrack']} data-duration-inline-bar="true" aria-hidden="true">
                {stageVisual.barSegments.map(stage => (
                  <span
                    key={stage.key}
                    className={`${styles['durationSeg']} ${stage.colorClass}`}
                    style={{ width: `${stage.widthPct.toFixed(1)}%` }}
                  />
                ))}
              </div>
              {inlineSummary !== undefined
                ? (
                  <div className={styles['durationCardSub']}>
                    <span className={styles['durationCardSubMain']}>{inlineSummary}</span>
                    {overlapMs >= WALL_DIFF_DISPLAY_FLOOR_MS
                      ? (
                        <span className={styles['durationCardOverlap']}>
                          {t('view.duration.overlapShort', { duration: formatDuration(overlapMs) })}
                        </span>
                      )
                      : null}
                  </div>
                )
                : null}
            </div>
          )
          : null}
      </div>
    </div>
  )

  if (stats === undefined) return cardElement
  return (
    <HoverHint
      content={<DurationBreakdownPopover stats={stats} snapshotReceivedAt={snapshotReceivedAt} showWall={hasHostWall} t={t} />}
      side="bottom"
      tone="neutral"
      maxWidth={288}
    >
      {cardElement}
    </HoverHint>
  )
}

interface SessionTrendPanelProps {
  summary: SessionDetailStatsPayload
  view: CurrencyView
  chartMode: TrendChartMode
  chartMetric: TrendChartMetric
  chartAxis: 'time' | 'sequence'
  includeAux: boolean
  hiddenBuckets: ReadonlySet<BucketKey>
  selectedModel: string | null
  narrowMode: boolean
  revealClass: string | undefined
  onChartModeChange: (mode: TrendChartMode) => void
  onChartMetricChange: (metric: TrendChartMetric) => void
  onChartAxisChange: (axis: 'time' | 'sequence') => void
  onToggleIncludeAux: () => void
  onToggleBucket: (bucket: BucketKey) => void
  onSoloBucket: (bucket: BucketKey) => void
  onResetBuckets: () => void
  onToggleModelHighlight: (model: string) => void
  onClearModelHighlight: () => void
  t: TranslateNS<'token-usage'>
}

/**
 * Full-width trend chart and embedded model composition band. Owns the
 * ephemeral hover `scrub` headline locally so pointer movement across the
 * chart never re-renders the surrounding KPI cards, request pool, context
 * health card, or subagent table.
 */
const SessionTrendPanel = memo(function SessionTrendPanel({
  summary,
  view,
  chartMode,
  chartMetric,
  chartAxis,
  includeAux,
  hiddenBuckets,
  selectedModel,
  narrowMode,
  revealClass,
  onChartModeChange,
  onChartMetricChange,
  onChartAxisChange,
  onToggleIncludeAux,
  onToggleBucket,
  onSoloBucket,
  onResetBuckets,
  onToggleModelHighlight,
  onClearModelHighlight,
  t,
}: SessionTrendPanelProps): ReactNode {
  const [scrub, setScrub] = useState<TrendActiveSummary | null>(null)
  const [activePoint, setActivePoint] = useState<TrendActivePointState | null>(null)
  const [clearPinToken, setClearPinToken] = useState(0)
  const { total } = summary
  const canPlotCost = costsAvailable(summary.costState)
  const effectiveMetric: TrendChartMetric = chartMetric === 'cost' && canPlotCost ? 'cost' : 'tokens'
  const auxCount = summary.auxSummary?.count ?? 0
  const canSplitAux = auxCount > 0
    && summary.mainRequestSeries !== undefined
    && summary.mainRequestSeries.length > 0
  const showMainOnly = canSplitAux && !includeAux
  const activeRequestSeries = showMainOnly ? summary.mainRequestSeries : summary.requestSeries
  const activeRequestSequence = showMainOnly
    ? (summary.mainRequestSequence ?? summary.requestSequence)
    : summary.requestSequence
  const hasSequence = activeRequestSequence !== undefined && activeRequestSequence.length > 0
  const effectiveAxis = chartAxis === 'sequence' && hasSequence ? 'sequence' : 'time'
  const mainRequests = Math.max(0, total.requests - auxCount)
  const mainTokens = Math.max(0, totalTokens(total) - (summary.auxSummary?.tokens ?? 0))
  const mainCost = Math.max(0, summary.totalCost - (summary.auxSummary?.cost ?? 0))
  const activeSeriesHasBuckets = activeRequestSeries?.some(hasBucketBreakdown) ?? false
  const activeSeriesHasCostBuckets = activeRequestSeries?.some(hasCostBreakdown) ?? false
  const scrubTokens = showMainOnly
    ? (hiddenBuckets.size > 0 && activeSeriesHasBuckets && activeRequestSeries !== undefined
      ? activeRequestSeries.reduce((sum, point) => sum + activeTokensOf(point, hiddenBuckets), 0)
      : mainTokens)
    : (hiddenBuckets.size > 0
      ? BUCKET_DISPLAY_ORDER.reduce((sum, key) => hiddenBuckets.has(key) ? sum : sum + total[key], 0)
      : totalTokens(total))
  const scrubCost = showMainOnly
    ? (hiddenBuckets.size > 0 && activeSeriesHasCostBuckets && activeRequestSeries !== undefined
      ? activeRequestSeries.reduce((sum, point) => sum + activeCostOf(point, hiddenBuckets), 0)
      : mainCost)
    : (hiddenBuckets.size > 0 && summary.bucketCosts !== undefined
      ? BUCKET_DISPLAY_ORDER.reduce((sum, key) => hiddenBuckets.has(key) ? sum : sum + summary.bucketCosts![COST_BUCKET_BY_TOKEN[key]], 0)
      : summary.totalCost)
  const defaultScrub = showMainOnly
    ? t('chart.scrub.summaryMain', {
      value: effectiveMetric === 'cost' ? formatCost(scrubCost, view) : formatTokens(scrubTokens),
      count: String(mainRequests),
      aux: String(auxCount),
    })
    : effectiveMetric === 'cost'
      ? t('chart.scrub.summary', { value: formatCost(scrubCost, view), count: String(total.requests) })
      : t('chart.scrub.summary', { value: formatTokens(scrubTokens), count: String(total.requests) })
  const scrubText = scrub !== null
    ? `${scrub.label} · ${scrub.valueText}${scrub.requests !== undefined ? ` · ${t('chart.tooltip.requests', { count: String(scrub.requests) })}` : ''}`
    : defaultScrub
  const sortedModels = useMemo(() => [...summary.byModel].sort((left, right) =>
    totalTokens(right.totals) - totalTokens(left.totals)
    || right.totals.requests - left.totals.requests
    || left.model.localeCompare(right.model),
  ), [summary.byModel])
  const shareTotal = useMemo(
    () => sortedModels.reduce((sum, row) => sum + totalTokens(row.totals), 0),
    [sortedModels],
  )
  const activeModelHighlight = sortedModels.length > 1 ? selectedModel : null
  const modelColorClass = (idx: number): string =>
    styles[`modelColor${idx % 5}`] ?? ''
  const activeSeriesData: readonly RequestPoint[] | undefined = effectiveAxis === 'sequence' && activeRequestSequence !== undefined
    ? activeRequestSequence
    : activeRequestSeries
  const hasPeakSummary = canPlotCost && ((summary.peakBreakdown?.peakCost ?? 0) > 0 || summary.byDay.some(row => (row.peakCost ?? 0) > 0))
  const reserveEventSlot = narrowMode && (
    (activeSeriesData?.some(point =>
      (point.failures ?? 0) > 0
      || (point.compactions ?? 0) > 0
      || (point.imageCompressions?.length ?? 0) > 0
      || (canPlotCost && (point.peakCost ?? 0) > 0)
      || (point.auxDetails !== undefined && point.auxDetails.length > 0)
      || (point.advisories !== undefined && point.advisories.length > 0),
    ) ?? false)
    || (total.failures ?? 0) > 0
    || (total.compactions ?? 0) > 0
    || hasPeakSummary
    || (canSplitAux && !includeAux)
  )

  return (
    <section className={revealClass ? `${surface['surface']} ${styles['trendPanel']} ${revealClass}` : `${surface['surface']} ${styles['trendPanel']}`}>
      <div className={styles['chartHead']}>
        <div className={styles['chartHeadLeft']}>
          <h3 className={styles['subtitle']}>{t('view.chart.title')}</h3>
          <span className={styles['chartScrub']}>{scrubText}</span>
        </div>
        {!narrowMode
          ? (
            <div className={styles['chartHeadRight']}>
              {canSplitAux
                ? (
                  <button
                    type="button"
                    className={includeAux ? `${styles['auxToggle']} ${styles['auxToggleActive']}` : styles['auxToggle']}
                    aria-pressed={includeAux}
                    title={t('chart.aux.toggleHint')}
                    data-aux-toggle="true"
                    onClick={onToggleIncludeAux}
                  >
                    <span className={styles['auxToggleDiamond']} aria-hidden="true" />
                    {t('chart.aux.toggle', { count: String(auxCount) })}
                  </button>
                )
                : null}
              {hasSequence
                ? (
                  <div className={`${styles['segmented']} ${styles['segCompact']}`} role="group" aria-label={t('chart.axis.label')}>
                    <button
                      type="button"
                      className={effectiveAxis === 'time' ? `${styles['segBtn']} ${styles['segActive']}` : styles['segBtn']}
                      aria-pressed={effectiveAxis === 'time'}
                      data-label={t('chart.axis.time')}
                      onClick={() => onChartAxisChange('time')}
                    >
                      {t('chart.axis.time')}
                    </button>
                    <button
                      type="button"
                      className={effectiveAxis === 'sequence' ? `${styles['segBtn']} ${styles['segActive']}` : styles['segBtn']}
                      aria-pressed={effectiveAxis === 'sequence'}
                      data-label={t('chart.axis.sequence')}
                      onClick={() => onChartAxisChange('sequence')}
                    >
                      {t('chart.axis.sequence')}
                    </button>
                  </div>
                )
                : null}
              {canPlotCost
                ? (
                  <div className={`${styles['segmented']} ${styles['segCompact']}`} role="group" aria-label={t('chart.metric.label')}>
                    <button
                      type="button"
                      className={effectiveMetric === 'tokens' ? `${styles['segBtn']} ${styles['segActive']}` : styles['segBtn']}
                      aria-pressed={effectiveMetric === 'tokens'}
                      data-label={t('chart.metric.tokens')}
                      onClick={() => onChartMetricChange('tokens')}
                    >
                      {t('chart.metric.tokens')}
                    </button>
                    <button
                      type="button"
                      className={effectiveMetric === 'cost' ? `${styles['segBtn']} ${styles['segActive']}` : styles['segBtn']}
                      aria-pressed={effectiveMetric === 'cost'}
                      data-label={t('chart.metric.cost')}
                      onClick={() => onChartMetricChange('cost')}
                    >
                      {t('chart.metric.cost')}
                    </button>
                  </div>
                )
                : null}
              <div className={`${styles['segmented']} ${styles['segCompact']}`} role="group" aria-label={t('chart.mode.label')}>
                <button
                  type="button"
                  className={chartMode === 'interval' ? `${styles['segBtn']} ${styles['segActive']}` : styles['segBtn']}
                  aria-pressed={chartMode === 'interval'}
                  data-label={t('chart.mode.interval')}
                  onClick={() => onChartModeChange('interval')}
                >
                  {t('chart.mode.interval')}
                </button>
                <button
                  type="button"
                  className={chartMode === 'cumulative' ? `${styles['segBtn']} ${styles['segActive']}` : styles['segBtn']}
                  aria-pressed={chartMode === 'cumulative'}
                  data-label={t('chart.mode.cumulative')}
                  onClick={() => onChartModeChange('cumulative')}
                >
                  {t('chart.mode.cumulative')}
                </button>
              </div>
            </div>
          )
          : (
            <div className={styles['chartHeadControlsNarrow']} data-narrow-chart-controls="true">
              <div className={styles['cycleGroup']}>
                {[
                  ...(hasSequence
                    ? [{
                      key: 'axis',
                      attr: 'data-cycle-axis',
                      val: effectiveAxis,
                      groupLabel: t('chart.axis.label'),
                      currentLabel: t(effectiveAxis === 'sequence' ? 'chart.axis.sequence' : 'chart.axis.time'),
                      nextLabel: t(effectiveAxis === 'sequence' ? 'chart.axis.time' : 'chart.axis.sequence'),
                      onClick: () => onChartAxisChange(effectiveAxis === 'sequence' ? 'time' : 'sequence'),
                    }]
                    : []),
                  ...(canPlotCost
                    ? [{
                      key: 'metric',
                      attr: 'data-cycle-metric',
                      val: effectiveMetric,
                      groupLabel: t('chart.metric.label'),
                      currentLabel: t(effectiveMetric === 'cost' ? 'chart.metric.cost' : 'chart.metric.tokens'),
                      nextLabel: t(effectiveMetric === 'cost' ? 'chart.metric.tokens' : 'chart.metric.cost'),
                      onClick: () => onChartMetricChange(effectiveMetric === 'cost' ? 'tokens' : 'cost'),
                    }]
                    : []),
                  {
                    key: 'mode',
                    attr: 'data-cycle-mode',
                    val: chartMode,
                    groupLabel: t('chart.mode.label'),
                    currentLabel: t(chartMode === 'interval' ? 'chart.mode.interval' : 'chart.mode.cumulative'),
                    nextLabel: t(chartMode === 'interval' ? 'chart.mode.cumulative' : 'chart.mode.interval'),
                    onClick: () => onChartModeChange(chartMode === 'interval' ? 'cumulative' : 'interval'),
                  },
                ].map(item => {
                  const hint = t('chart.cycle.switchHint', {
                    label: item.groupLabel,
                    current: item.currentLabel,
                    next: item.nextLabel,
                  })
                  return (
                    <button
                      key={item.key}
                      type="button"
                      className={styles['cycleBtn']}
                      aria-label={hint}
                      title={hint}
                      onClick={item.onClick}
                      {...{ [item.attr]: item.val }}
                    >
                      <span className={styles['cycleIcon']} aria-hidden="true">⇄</span>
                      <span>{item.currentLabel}</span>
                    </button>
                  )
                })}
              </div>
              {canSplitAux
                ? (
                  <button
                    type="button"
                    className={includeAux
                      ? `${styles['auxToggle']} ${styles['auxToggleCompact']} ${styles['auxToggleActive']}`
                      : `${styles['auxToggle']} ${styles['auxToggleCompact']}`}
                    aria-pressed={includeAux}
                    title={t('chart.aux.toggleHint')}
                    data-aux-toggle="true"
                    onClick={onToggleIncludeAux}
                  >
                    <span className={styles['auxToggleDiamond']} aria-hidden="true" />
                    {t('chart.aux.short', { count: String(auxCount) })}
                  </button>
                )
                : null}
            </div>
          )}
      </div>
      <TrendChart
        height={172}
        rows={summary.byDay}
        mode={chartMode}
        metric={effectiveMetric}
        view={view}
        costAvailable={canPlotCost}
        hiddenBuckets={hiddenBuckets}
        highlightModel={activeModelHighlight}
        peakSlots={summary.peakSchedule?.slots}
        externalTooltip={narrowMode}
        clearPinToken={clearPinToken}
        onActiveChange={setScrub}
        {...narrowMode ? { onActivePointChange: setActivePoint } : {}}
        t={t}
        {...(effectiveAxis === 'sequence' && activeRequestSequence !== undefined
          ? { sequence: activeRequestSequence }
          : activeRequestSeries !== undefined ? { requests: activeRequestSeries } : {})}
      />
      {narrowMode
        ? (
          <TokenMixCard
            totals={total}
            bucketCosts={summary.bucketCosts}
            metric={effectiveMetric}
            view={view}
            hiddenBuckets={hiddenBuckets}
            disabled={chartMetric === 'cost' && canPlotCost && summary.bucketCosts === undefined}
            embedded={true}
            activePoint={activePoint}
            costAvailable={canPlotCost}
            reserveEventSlot={reserveEventSlot}
            auxSummaryCount={auxCount}
            hasPeakSummary={hasPeakSummary}
            onUnpin={() => setClearPinToken(token => token + 1)}
            onToggle={onToggleBucket}
            onSolo={onSoloBucket}
            onReset={onResetBuckets}
            t={t}
          />
        )
        : null}
      {sortedModels.length > 0
        ? (
          <div className={styles['modelBand']} role="region" aria-label={t('byModel.title')} data-model-band="true">
            {sortedModels.length === 1
              ? (() => {
                const row = sortedModels[0]!
                return (
                  <div className={styles['modelSingleRow']}>
                    <span className={styles['modelSingleLeft']}>
                      <span className={styles['modelSingleLabel']}>{t('chart.modelBand.singleLabel')}</span>
                      <span className={styles['modelIdentity']}>
                        <span className={styles['modelName']}>{row.model}</span>
                        {canPlotCost && summary.unpricedModels.includes(row.model) && <UnpricedModelTag model={row.model} t={t} />}
                        <ModelAssociationBadge model={row.model} t={t} />
                      </span>
                    </span>
                    <span className={styles['modelSingleRight']}>
                      <RequestsCell
                        requests={row.totals.requests}
                        failures={row.totals.failures ?? 0}
                        failuresByCode={row.totals.failuresByCode}
                        t={t}
                      />
                      <HitRateText totals={row.totals} />
                      <span className={styles['modelCost']}>
                        {canPlotCost && row.allCostExcluded === true
                          ? <ExcludedCostValue excludedCost={row.excludedCost} view={view} t={t} compact />
                          : canPlotCost && (!summary.unpricedModels.includes(row.model) || row.cost > 0)
                            ? formatCost(row.cost, view)
                            : '—'}
                      </span>
                    </span>
                  </div>
                )
              })()
              : (
                <>
                  <div className={styles['modelBandHead']}>
                    <span>
                      <span className={styles['modelBandTitle']}>{t('chart.modelBand.title')}</span>
                      <span className={styles['modelBandHint']}>
                        {t('chart.modelBand.countHint', { count: String(sortedModels.length) })}
                      </span>
                    </span>
                    {activeModelHighlight !== null
                      ? (
                        <button
                          type="button"
                          className={styles['modelBandClear']}
                          onClick={onClearModelHighlight}
                        >
                          {t('chart.modelBand.clear')}
                        </button>
                      )
                      : null}
                  </div>
                  {shareTotal > 0
                    ? (
                      <div className={styles['modelBarTrack']} aria-hidden="true">
                        {sortedModels.map((row, idx) => {
                          const pct = Math.max(0, Math.min(100, (totalTokens(row.totals) / shareTotal) * 100))
                          const dimmed = activeModelHighlight !== null && activeModelHighlight !== row.model
                          return (
                            <button
                              key={row.model}
                              type="button"
                              tabIndex={-1}
                              title={`${row.model} · ${t('byModel.share', { pct: String(Math.round(pct)) })}`}
                              className={dimmed
                                ? `${styles['modelBarSeg']} ${modelColorClass(idx)} ${styles['modelBarSegDim']}`
                                : `${styles['modelBarSeg']} ${modelColorClass(idx)}`}
                              style={{ width: `${pct.toFixed(1)}%` }}
                              onClick={() => onToggleModelHighlight(row.model)}
                            />
                          )
                        })}
                      </div>
                    )
                    : null}
                  <div className={styles['modelList']}>
                    {sortedModels.map((row, idx) => {
                      const tok = totalTokens(row.totals)
                      const pct = shareTotal > 0 ? Math.round((tok / shareTotal) * 100) : 0
                      const isSelected = activeModelHighlight === row.model
                      const isDimmed = activeModelHighlight !== null && !isSelected
                      const rowClass = [
                        styles['modelRow'],
                        isSelected ? styles['modelRowSelected'] : '',
                        isDimmed ? styles['modelRowDim'] : '',
                      ].filter(Boolean).join(' ')
                      return (
                        <div
                          key={row.model}
                          className={rowClass}
                          data-model-row={row.model}
                          data-selected={isSelected ? 'true' : undefined}
                          onClick={event => {
                            if ((event.target as HTMLElement).closest('button') !== null) return
                            onToggleModelHighlight(row.model)
                          }}
                        >
                          <span className={styles['modelRowLeft']}>
                            <span className={`${styles['modelSwatch']} ${modelColorClass(idx)}`} aria-hidden="true" />
                            <span className={styles['modelIdentity']}>
                              <span className={styles['modelName']}>{row.model}</span>
                              {canPlotCost && summary.unpricedModels.includes(row.model) && <UnpricedModelTag model={row.model} t={t} />}
                              <ModelAssociationBadge model={row.model} t={t} />
                            </span>
                          </span>
                          <span className={styles['modelRowMetrics']}>
                            <span className={styles['modelPct']} title={t('byModel.share', { pct: String(pct) })}>{pct}%</span>
                            <RequestsCell
                              requests={row.totals.requests}
                              failures={row.totals.failures ?? 0}
                              failuresByCode={row.totals.failuresByCode}
                              t={t}
                            />
                            <span className={styles['modelTokens']}>{formatTokens(tok)}</span>
                            <HitRateText totals={row.totals} />
                            <span className={styles['modelCost']}>
                              {canPlotCost && row.allCostExcluded === true
                                ? <ExcludedCostValue excludedCost={row.excludedCost} view={view} t={t} compact />
                                : canPlotCost && (!summary.unpricedModels.includes(row.model) || row.cost > 0)
                                  ? formatCost(row.cost, view)
                                  : '—'}
                            </span>
                          </span>
                        </div>
                      )
                    })}
                  </div>
                </>
              )}
          </div>
        )
        : null}
    </section>
  )
})

/**
 * Render the Usage view tab for the active conversation.
 * @param props - the framework session kit, the session mirror, and the
 * locale seat (from the registration's `locale:` declaration).
 * @returns the dashboard: header (scope switch, context health pill),
 * the compact single-row KPI band (6 slim stat cards + 4-bucket share/filter tile),
 * the full-width trend/model panel, the request pool, and the subagent table.
 */
export function UsageView({
  useSession,
  useSessions,
  useProjection,
  sessionId,
  inspectCall,
  inspectRequest,
  ensureHistoryThrough,
  canOpenSubagent,
  onOpenSubagent,
  compactSession,
  contextHealthEnabled,
  contextHealthFeature,
  openView,
  viewRequest,
  completeViewRequest,
  dockMode,
  canDockToRail,
  dockAvailableSource,
  onDockToRail,
  onExpandToInline,
  viewStateStore,
  onInlineMounted,
  t,
}: UsageViewProps): ReactNode {
  const rootRef = useRef<HTMLDivElement>(null)
  useColorSchemeMirror(rootRef)
  const effectiveDockMode: 'inline' | 'rail' = dockMode ?? 'inline'
  const [dockEnter, setDockEnter] = useState<DockTransitionDirection | null>(
    () => viewStateStore?.consumeDockTransition?.(sessionId, effectiveDockMode) ?? null,
  )
  const pendingDockRefreshDeferRef = useRef(dockEnter !== null)
  useEffect(() => {
    if (dockEnter === null) return
    const timer = window.setTimeout(() => { setDockEnter(null) }, 260)
    return () => window.clearTimeout(timer)
  }, [dockEnter])
  const [isNarrowTrend, setIsNarrowTrend] = useState(() => effectiveDockMode === 'rail')
  useLayoutEffect(() => {
    const el = rootRef.current
    if (el === null) return
    const syncWidth = (width: number): void => {
      if (width > 0) {
        const nextNarrow = width <= NARROW_TREND_BREAKPOINT
        setIsNarrowTrend(current => (current === nextNarrow ? current : nextNarrow))
      }
    }
    syncWidth(Math.round(el.getBoundingClientRect().width))
    if (typeof ResizeObserver === 'undefined') return
    let lastEmitAt = 0
    let trailingTimer: number | undefined
    let pendingWidth = 0
    const observer = new ResizeObserver(entries => {
      const nextWidth = Math.round(entries[0]?.contentRect.width ?? 0)
      if (nextWidth <= 0) return
      const now = Date.now()
      const elapsed = now - lastEmitAt
      if (elapsed >= RESIZE_THROTTLE_MS) {
        if (trailingTimer !== undefined) {
          window.clearTimeout(trailingTimer)
          trailingTimer = undefined
        }
        lastEmitAt = now
        syncWidth(nextWidth)
        return
      }
      pendingWidth = nextWidth
      if (trailingTimer === undefined) {
        trailingTimer = window.setTimeout(() => {
          trailingTimer = undefined
          lastEmitAt = Date.now()
          syncWidth(pendingWidth)
        }, RESIZE_THROTTLE_MS - elapsed)
      }
    })
    observer.observe(el)
    return () => {
      if (trailingTimer !== undefined) window.clearTimeout(trailingTimer)
      observer.disconnect()
    }
  }, [])
  const subscribeAvailable = useCallback(
    (listener: () => void) => (dockAvailableSource !== undefined ? dockAvailableSource.subscribe(listener) : () => {}),
    [dockAvailableSource],
  )
  const getAvailableSnapshot = useCallback(
    () => (dockAvailableSource !== undefined ? dockAvailableSource.getSnapshot() : false),
    [dockAvailableSource],
  )
  const subscribedDockAvailable = useSyncExternalStore(
    subscribeAvailable,
    getAvailableSnapshot,
    getAvailableSnapshot,
  )
  const effectiveCanDockToRail = canDockToRail ?? subscribedDockAvailable

  const onInlineMountedRef = useRef(onInlineMounted)
  onInlineMountedRef.current = onInlineMounted
  useEffect(() => {
    if (effectiveDockMode !== 'rail' && typeof sessionId === 'string' && sessionId.trim() !== '') {
      onInlineMountedRef.current?.(sessionId, openView)
    }
  }, [effectiveDockMode, sessionId, openView])

  const completeViewRequestRef = useRef(completeViewRequest)
  completeViewRequestRef.current = completeViewRequest
  useEffect(() => {
    if (viewRequest?.view === 'usage') {
      completeViewRequestRef.current?.()
    }
  }, [viewRequest])

  const [subscribedContextHealth, setSubscribedContextHealth] = useState(
    () => contextHealthFeature?.getSnapshot() ?? false,
  )
  useEffect(() => {
    if (contextHealthFeature === undefined) {
      setSubscribedContextHealth(false)
      return
    }
    setSubscribedContextHealth(contextHealthFeature.getSnapshot())
    return contextHealthFeature.subscribe(() => {
      setSubscribedContextHealth(contextHealthFeature.getSnapshot())
    })
  }, [contextHealthFeature])
  const effectiveContextHealthEnabled = contextHealthEnabled === true || subscribedContextHealth

  const [localControl, setLocalControl] = useState<UsageViewControlState>(() => ({
    scope: 'session',
    chartMode: 'interval',
    chartMetric: 'tokens',
    chartAxis: 'sequence',
    includeAux: false,
    hiddenBuckets: new Set<BucketKey>(),
    selectedModel: null,
    focusId: sessionId,
  }))
  const subscribeStore = useCallback(
    (listener: () => void) => (viewStateStore !== undefined ? viewStateStore.subscribe(listener) : () => {}),
    [viewStateStore],
  )
  const getStoreSnapshot = useCallback(
    () => (viewStateStore !== undefined ? viewStateStore.getViewState(sessionId) : localControl),
    [viewStateStore, sessionId, localControl],
  )
  const controlState = useSyncExternalStore(subscribeStore, getStoreSnapshot, getStoreSnapshot)
  const updateControl = useCallback(
    (updater: Partial<UsageViewControlState> | ((prev: UsageViewControlState) => UsageViewControlState)) => {
      if (viewStateStore !== undefined) {
        viewStateStore.setViewState(sessionId, updater)
        return
      }
      setLocalControl(prev => (typeof updater === 'function' ? updater(prev) : { ...prev, ...updater }))
    },
    [viewStateStore, sessionId],
  )

  const prevSessionIdRef = useRef(sessionId)
  const isLocalSessionSwitch = viewStateStore === undefined && prevSessionIdRef.current !== sessionId
  const {
    scope,
    chartMode,
    chartMetric,
    chartAxis,
    includeAux,
    hiddenBuckets,
    selectedModel,
    focusId: controlFocusId,
  } = controlState
  const focusId = isLocalSessionSwitch ? sessionId : controlFocusId

  const setScope = useCallback((next: UsageScope): void => {
    updateControl({ scope: next })
  }, [updateControl])
  const setChartMode = useCallback((next: TrendChartMode): void => {
    updateControl({ chartMode: next })
  }, [updateControl])
  const setChartMetric = useCallback((next: TrendChartMetric): void => {
    updateControl({ chartMetric: next })
  }, [updateControl])
  const setChartAxis = useCallback((next: 'time' | 'sequence'): void => {
    updateControl({ chartAxis: next })
  }, [updateControl])
  const setFocusId = useCallback((next: SessionId): void => {
    updateControl({ focusId: next })
  }, [updateControl])

  const handleToggleBucket = useCallback((bucket: BucketKey): void => {
    updateControl(current => ({ ...current, hiddenBuckets: toggleHiddenBucket(current.hiddenBuckets, bucket) }))
  }, [updateControl])
  const handleSoloBucket = useCallback((bucket: BucketKey): void => {
    updateControl(current => ({ ...current, hiddenBuckets: soloBucket(current.hiddenBuckets, bucket) }))
  }, [updateControl])
  const handleResetBuckets = useCallback((): void => {
    updateControl({ hiddenBuckets: new Set() })
  }, [updateControl])
  const handleToggleIncludeAux = useCallback((): void => {
    updateControl(current => ({ ...current, includeAux: !current.includeAux }))
  }, [updateControl])
  const handleToggleModelHighlight = useCallback((model: string): void => {
    updateControl(current => ({ ...current, selectedModel: current.selectedModel === model ? null : model }))
  }, [updateControl])
  const handleClearModelHighlight = useCallback((): void => {
    updateControl({ selectedModel: null })
  }, [updateControl])

  // Reset local control focus when switching conversations without a lifted store;
  // lifted stores already preserve independent per-session control state.
  useEffect(() => {
    if (prevSessionIdRef.current === sessionId) return
    prevSessionIdRef.current = sessionId
    if (viewStateStore === undefined) {
      setLocalControl(prev => ({
        ...prev,
        focusId: sessionId,
        selectedModel: null,
      }))
    }
  }, [sessionId, viewStateStore])
  // Clear highlighted model when drilling into a child or switching scope within
  // the same session (guarded against initial mount so lifted state survives).
  const prevFocusScopeRef = useRef<{ sessionId: SessionId; focusId: SessionId; scope: UsageScope }>({
    sessionId,
    focusId,
    scope,
  })
  useEffect(() => {
    const prev = prevFocusScopeRef.current
    prevFocusScopeRef.current = { sessionId, focusId, scope }
    if (prev.sessionId === sessionId && (prev.focusId !== focusId || prev.scope !== scope)) {
      updateControl({ selectedModel: null })
    }
  }, [sessionId, focusId, scope, updateControl])
  const [retryToken, setRetryToken] = useState(0)
  const retry = (): void => {
    deleteUsageViewCache(focusId, scope)
    setRetryToken(token => token + 1)
  }
  usePricingAssociationRefresh(() => {
    setRetryToken(token => token + 1)
  })
  const [healthExpandSignal, setHealthExpandSignal] = useState(0)
  const inspectTokenRef = useRef(0)
  const jumpToContextHealth = (): void => {
    setHealthExpandSignal(n => n + 1)
    const target = rootRef.current?.querySelector(`#${CONTEXT_HEALTH_SECTION_ID}`) ?? document.getElementById(CONTEXT_HEALTH_SECTION_ID)
    if (target !== null && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }
  // The subagent list's fade scrollbar: the list scrolls only once it has
  // the focus (see `.subagentsWrap:focus-within` in the stylesheet — a
  // plain hover must leave the page's wheel alone), and the thumb tints in
  // only while it is actually being scrolled, then fades back 800ms after
  // the last event (the request-pool history table's grammar). Direct
  // classList writes, no re-render.
  const subagentsRef = useRef<HTMLDivElement | null>(null)
  const subagentsTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(subagentsTimer.current), [])
  const handleSubagentsScroll = (): void => {
    const box = subagentsRef.current
    const cls = styles['scrolling']
    if (box === null || cls === undefined) return
    if (!box.classList.contains(cls)) box.classList.add(cls)
    window.clearTimeout(subagentsTimer.current)
    subagentsTimer.current = window.setTimeout(() => {
      box.classList.remove(cls)
    }, 800)
  }

  const hasRuntimeSignal = useSession !== undefined
  const liveSessionRunning = (useSession ?? USE_SESSION_FALLBACK)(snapshot => snapshot?.running)
  const liveSessionBusy = (useSession ?? USE_SESSION_FALLBACK)((snapshot) => {
    if (snapshot === undefined) return false
    if (snapshot.running === true) return true
    const extra = snapshot as {
      pendingSubmissions?: readonly unknown[]
      awaitingFirstTurn?: boolean
      removed?: boolean
    }
    return (Array.isArray(extra.pendingSubmissions) && extra.pendingSubmissions.length > 0)
      || extra.awaitingFirstTurn === true
      || extra.removed === true
  })
  const liveIsSubagent = (useSession ?? USE_SESSION_FALLBACK)((snapshot) => {
    if (snapshot === undefined) return false
    const extra = snapshot as { subagent?: unknown }
    return extra.subagent !== undefined && extra.subagent !== null
  })
  const byId = useSessions(state => state.byId)
  // Build the child index once per mirror churn and share it across the
  // three tree helpers — directSubagentIds / subtreeIds / per-row nested
  // counts — so a heavy subagent subtree doesn't pay O(n) per call.
  const childIndex = useMemo(() => buildChildIndex(byId), [byId])
  const localSideIds = useMemo(() => directSideIds(byId, focusId), [byId, focusId])
  // The scoped session ids: the focus alone, or the focus plus its subtree
  // (subagents + direct side conversations).
  const scopeIds = useMemo(
    () => scope === 'tree' ? subtreeIdsWithSide(byId, focusId, childIndex, localSideIds) : [focusId],
    [byId, scope, focusId, childIndex, localSideIds],
  )
  const children = useMemo(() => directSubagentIds(byId, focusId, childIndex), [byId, focusId, childIndex])
  // The per-child breakdown is derived server-side from the same lineage;
  // the view only needs the child ids to render rows and drill in.
  const mirrorBackParent = derivedParentOf(byId, focusId)
  // Live sessionStats updates every request step; mirror updatedAt alone
  // does not — fold both into the debounce key (same cadence as TTFT).
  const liveStats = useProjection('sessionStats')
  const scopedIds = [...new Set([...scopeIds, ...children, ...localSideIds])]
  const scopedRunning = hasScopedRunningSession(scopeIds, byId, sessionId, liveSessionRunning)
  // Identity of the id SET (not its per-id figures). A late mirror delivery
  // changes this; a real settled request only changes updatedAt / projection
  // fingerprints and must still trigger a refresh.
  const scopeIdsKey = scopedIds.join(',')
  const freshnessKey = buildStatsFreshnessKey(
    scopedIds,
    { activeSessionId: sessionId, rows: byId, liveSessionStats: liveStats },
  )
  // Scope changes are immediate; only event freshness is debounced. The
  // request and its cache identity must always describe the same range —
  // a constant-size root + scope, never an enumerated id list. Passing
  // `scopeKey` as the debounce reset key snaps freshness on a range switch
  // instead of letting a stale timer fire a second fetch 250ms later.
  const scopeKey = `${focusId}\t${scope}`
  const debouncedFreshnessKey = useDebouncedValue(freshnessKey, REFRESH_DEBOUNCE_MS, scopeKey)
  const initialCache = useMemo(() => getUsageViewCache(focusId, scope), [focusId, scope, retryToken])

  // Serialized live polling for the request pool: settled requests already
  // bump `freshnessKey`, while in-flight WAITING / STREAMING rows emit no
  // session events mid-stream. When the host supplies `useSession`, idle
  // sessions schedule zero timers — a running-state transition wakes the view
  // immediately, then polls serially at 1s while running/waiting and 500ms
  // while streaming. Callers without `useSession` keep the 5s idle fallback.
  const [pollTick, setPollTick] = useState(0)
  const [pollSettle, setPollSettle] = useState(0)
  const [staleAt, setStaleAt] = useState<number | undefined>(undefined)
  const lastOkAtRef = useRef<number | undefined>(undefined)
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const fetchingRef = useRef(false)
  const fetchVersionRef = useRef(0)
  const prevRunningStateRef = useRef<{ scopeKey: string; running: boolean }>({
    scopeKey,
    running: scopedRunning,
  })
  const pendingEdgeRefreshRef = useRef(false)
  /** The last successful read. A late session-mirror / sessionStats delivery
   * bumps the freshness key inside the first debounce window and reruns the
   * effect; coalescing that run avoids two identical GETs on opening the tab. */
  const recentRef = useRef<{
    scopeKey: string
    idsKey: string
    retryToken: number
    pollTick: number
    contextHealthEnabled: boolean
    at: number
    value: SessionDetailStatsPayload
    coalesced: boolean
  } | undefined>(undefined)
  const [summaryState] = useAsyncResource<{ scopeKey: string; summary: SessionDetailStatsPayload }>(
    signal => {
      clearTimeout(pollTimerRef.current)
      fetchingRef.current = true
      const version = ++fetchVersionRef.current
      const recent = recentRef.current
      const requestFocusId = focusId
      const requestScope = scope
      const requestScopeKey = scopeKey
      const pricingRevision = getPricingRevision()
      // Only a mirror delivery coalesces: the id SET changed while the
      // scope / retry / poll intent stayed the same. A projection or
      // updatedAt churn (a real settled request) keeps the same ids and must
      // hit the route. Two debounce windows cover a mirror arriving a little
      // after mount; `coalesced` allows this at most once per range.
      const canReuse = recent !== undefined
        && !recent.coalesced
        && recent.idsKey !== scopeIdsKey
        && recent.scopeKey === requestScopeKey
        && recent.retryToken === retryToken
        && recent.pollTick === pollTick
        && recent.contextHealthEnabled === effectiveContextHealthEnabled
        && Date.now() - recent.at < REFRESH_DEBOUNCE_MS * 2
      const settle = (value: SessionDetailStatsPayload): { scopeKey: string; summary: SessionDetailStatsPayload } => {
        if (!signal.aborted && pricingRevision === getPricingRevision()) {
          const now = Date.now()
          recentRef.current = {
            scopeKey: requestScopeKey,
            idsKey: scopeIdsKey,
            retryToken,
            pollTick,
            contextHealthEnabled: effectiveContextHealthEnabled,
            at: now,
            value,
            coalesced: canReuse,
          }
          setUsageViewCache(requestFocusId, requestScope, value, now)
          lastOkAtRef.current = now
          setStaleAt(undefined)
        }
        return { scopeKey: requestScopeKey, summary: value }
      }
      // Stale-snapshot honesty: a failed refresh keeps the previous
      // snapshot on screen (silentAfterFirst) and stamps the failure so the
      // pool shows "数据截至 …" instead of pretending to be live. A new
      // scope's first failure still lands in `error` (no snapshot to keep —
      // the scopeKey switch resets both the kept value and this stamp).
      const deferDockRefresh = pendingDockRefreshDeferRef.current
        && !canReuse
        && getUsageViewCache(requestFocusId, requestScope) !== undefined
      pendingDockRefreshDeferRef.current = false
      const request: Promise<SessionDetailStatsPayload> = canReuse && recent !== undefined
        ? Promise.resolve(recent.value)
        : deferDockRefresh
          ? waitAbortable(DOCK_REFRESH_DEFER_MS, signal).then(ready => {
            if (!ready) throw new Error('aborted')
            return fetchSessionSummary(requestFocusId, requestScope, signal)
          })
          : fetchSessionSummary(requestFocusId, requestScope, signal)
      return request
        .then(settle)
        .catch((error: unknown) => {
          if (!signal.aborted && lastOkAtRef.current !== undefined) setStaleAt(lastOkAtRef.current)
          throw error
        })
        .finally(() => {
          // The scheduler's heartbeat: only a SETTLED fetch schedules the
          // next one (an aborted superseded attempt stays silent).
          if (version === fetchVersionRef.current) {
            fetchingRef.current = false
            if (!signal.aborted) {
              if (pendingEdgeRefreshRef.current && document.visibilityState === 'visible') {
                pendingEdgeRefreshRef.current = false
                setPollTick(value => value + 1)
              } else {
                setPollSettle(value => value + 1)
              }
            }
          }
        })
    },
    [debouncedFreshnessKey, retryToken, pollTick, effectiveContextHealthEnabled],
    { silentAfterFirst: true, resetOnScopeChange: true, retryToken, scopeKey },
  )
  // A range switch or cache invalidation seeds freshness from any valid cached
  // snapshot of the target range (so a failed background refresh stamps
  // `cached.fetchedAt`) or clears it when uncached.
  useEffect(() => {
    lastOkAtRef.current = initialCache?.fetchedAt
    setStaleAt(undefined)
    pendingEdgeRefreshRef.current = false
  }, [scopeKey, initialCache])

  const hasLiveForScope = summaryState.status === 'ready' && summaryState.value.scopeKey === scopeKey
  const liveReadySummary = hasLiveForScope ? summaryState.value.summary : undefined
  const displaySummary: SessionDetailStatsPayload | undefined = liveReadySummary ?? initialCache?.summary
  const hasDisplaySummary = displaySummary !== undefined
  const isPlaceholder = !hasDisplaySummary && summaryState.status === 'loading'
  const [revealScope, setRevealScope] = useState<string | null>(null)
  const shouldAnimateReveal = !isPlaceholder && hasDisplaySummary && revealScope === scopeKey
  useLayoutEffect(() => {
    if (isPlaceholder) {
      if (revealScope !== scopeKey) setRevealScope(scopeKey)
      return
    }
    if (revealScope !== scopeKey) {
      if (revealScope !== null) setRevealScope(null)
      return
    }
    if (!hasDisplaySummary) {
      setRevealScope(null)
      return
    }
    const timer = window.setTimeout(() => {
      setRevealScope(current => (current === scopeKey ? null : current))
    }, 180)
    return () => window.clearTimeout(timer)
  }, [isPlaceholder, hasDisplaySummary, scopeKey, revealScope])

  const activeCount = liveReadySummary?.requestDetails?.activeCount ?? 0
  const hasActive = activeCount > 0
  const hasStreaming = liveReadySummary?.requestDetails?.items.some(item => item.state === 'streaming') ?? false
  const isPollActive = hasActive || scopedRunning
  const canCompactNow = compactSession !== undefined
    && focusId === sessionId
    && !liveIsSubagent
    && !liveSessionBusy
    && !scopedRunning
    && !hasActive
  const handleCompactNow = useCallback(async (): Promise<ManualCompactResult> => {
    if (compactSession === undefined) return { ok: false }
    const result = await compactSession()
    if (result.ok) {
      deleteUsageViewCache(focusId, scope)
      setRetryToken(token => token + 1)
    }
    return result
  }, [compactSession, focusId, scope])
  // The subagent table's rows: the mirror's local children (drillable) with
  // the host roster's names / labels merged in, then the roster's external
  // children. The roster rides the same read as the figures, so a settled
  // refresh repaints names and numbers together.
  const roster = displaySummary?.subagents
  const subagentRows = useMemo(() => buildSubagentRows(children, byId, roster), [children, byId, roster])
  const sideRoster = displaySummary?.sideConversations
  const sideSessionIdSet = useMemo(() => {
    const ids = new Set<string>(localSideIds)
    for (const item of sideRoster ?? []) ids.add(item.id)
    return ids
  }, [localSideIds, sideRoster])
  const activePoolSessionIds = useMemo(() => {
    const ids = new Set<string>()
    for (const item of displaySummary?.requestDetails?.items ?? []) {
      if (item.state === 'waiting' || item.state === 'streaming') ids.add(item.sessionId)
    }
    return ids
  }, [displaySummary?.requestDetails?.items])
  const sideRows = useMemo(
    () => buildSideConversationRows(localSideIds, byId, sideRoster, displaySummary?.children, activePoolSessionIds),
    [localSideIds, byId, sideRoster, displaySummary?.children, activePoolSessionIds],
  )
  // Running-state edge trigger: wake immediately when a turn starts (so a
  // `waiting` row lands without waiting for any interval) and perform one
  // closing refresh when it stops (catching cancelled/failed turns that emit
  // no new token usage).
  useEffect(() => {
    const prev = prevRunningStateRef.current
    prevRunningStateRef.current = { scopeKey, running: scopedRunning }
    if (prev.scopeKey !== scopeKey || prev.running === scopedRunning) return
    if (document.visibilityState !== 'visible') return
    if (fetchingRef.current) {
      pendingEdgeRefreshRef.current = true
      return
    }
    clearTimeout(pollTimerRef.current)
    setPollTick(value => value + 1)
  }, [scopeKey, scopedRunning])
  useEffect(() => {
    if (document.visibilityState !== 'visible' || fetchingRef.current) return
    const intervalMs = hasStreaming
      ? 500
      : isPollActive
        ? 1_000
        : hasRuntimeSignal
          ? undefined
          : 5_000
    if (intervalMs === undefined) return
    const timer = setTimeout(() => {
      if (document.visibilityState === 'visible') setPollTick(value => value + 1)
    }, intervalMs)
    pollTimerRef.current = timer
    return () => { clearTimeout(timer) }
  }, [pollSettle, hasStreaming, isPollActive, hasRuntimeSignal])
  useEffect(() => {
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible' && !fetchingRef.current) setPollTick(value => value + 1)
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => { document.removeEventListener('visibilitychange', onVisibility) }
  }, [])

  const mirrorStats = useMemo(
    () => aggregateScopedProjections(scopeIds, byId, sessionId, liveStats),
    [scopeIds, byId, sessionId, liveStats],
  )

  const readySummary = displaySummary
  const hasAnyRequests = readySummary !== undefined
    && (readySummary.total.requests > 0 || (readySummary.total.failures ?? 0) > 0)
  const showContextHealthPill = effectiveContextHealthEnabled
    && hasAnyRequests
    && readySummary?.contextHealth !== undefined

  const showDockToRail = effectiveDockMode !== 'rail' && effectiveCanDockToRail && onDockToRail !== undefined
  const showExpandToInline = effectiveDockMode === 'rail' && onExpandToInline !== undefined
  const sessionScopeLabel = t('view.scope.session')
  const treeScopeLabel = sideRows.length > 0
    ? t(subagentRows.length > 0 ? 'view.scope.treeWithSide' : 'view.scope.treeSideOnly')
    : t('view.scope.tree')
  const header = (
    <header className={styles['head']}>
      <div className={styles['segmented']} role="group" aria-label={t('view.scope.label')}>
        <button
          type="button"
          className={scope === 'session' ? `${styles['segBtn']} ${styles['segActive']}` : styles['segBtn']}
          aria-pressed={scope === 'session'}
          data-label={sessionScopeLabel}
          onClick={() => setScope('session')}
        >
          {sessionScopeLabel}
        </button>
        <button
          type="button"
          className={scope === 'tree' ? `${styles['segBtn']} ${styles['segActive']}` : styles['segBtn']}
          aria-pressed={scope === 'tree'}
          data-label={treeScopeLabel}
          onClick={() => setScope('tree')}
        >
          {treeScopeLabel}
        </button>
      </div>
      {(showContextHealthPill || showDockToRail || showExpandToInline) && (
        <div className={styles['headRight']}>
          {showContextHealthPill && (
            <ContextHealthPill
              snapshot={readySummary?.contextHealth}
              hasRequests={hasAnyRequests}
              isTreeScope={scope === 'tree'}
              onJump={jumpToContextHealth}
              t={t}
            />
          )}
          {showDockToRail && (
            <button
              type="button"
              className={styles['dockBtn']}
              title={t('view.dockToRailHint')}
              data-dock-action="rail"
              onClick={() => onDockToRail(openView)}
            >
              <DockToRailIcon />
              <span>{t('view.dockToRail')}</span>
            </button>
          )}
          {showExpandToInline && (
            <button
              type="button"
              className={styles['dockBtn']}
              title={t('view.expandToInlineHint')}
              data-dock-action="inline"
              onClick={onExpandToInline}
            >
              <ExpandToInlineIcon />
              <span>{t('view.expandToInline')}</span>
            </button>
          )}
        </div>
      )}
    </header>
  )

  const summaryCurrency = displaySummary?.currency
  const summaryFxRate = displaySummary?.usdExchangeRate
  const view = useMemo<CurrencyView>(
    () => (summaryCurrency !== undefined && summaryFxRate !== undefined
      ? currencyViewOf({ currency: summaryCurrency, usdExchangeRate: summaryFxRate })
      : { symbol: '￥', rate: 1 }),
    [summaryCurrency, summaryFxRate],
  )
  const canInspectCall = focusId === sessionId && typeof inspectCall === 'function'
  const canInspectRequest = focusId === sessionId && typeof inspectRequest === 'function'
  const handleInspectCall = useCallback((callId: string, seq?: number): void => {
    if (typeof inspectCall !== 'function') return
    const token = inspectTokenRef.current + 1
    inspectTokenRef.current = token
    if (seq !== undefined && typeof ensureHistoryThrough === 'function') {
      void Promise.resolve(ensureHistoryThrough(seq))
        .catch(() => undefined)
        .finally(() => {
          if (inspectTokenRef.current === token) inspectCall(callId)
        })
    } else {
      inspectCall(callId)
    }
  }, [inspectCall, ensureHistoryThrough])

  const [isStickyComposerHost, setIsStickyComposerHost] = useState(false)
  useLayoutEffect(() => {
    if (effectiveDockMode !== 'inline') {
      setIsStickyComposerHost(false)
      return
    }
    setIsStickyComposerHost(detectStickyComposerHost(rootRef.current))
  }, [effectiveDockMode, sessionId])

  const dockEnterClass = dockEnter === 'to-inline'
    ? styles['dockEnterInline']
    : dockEnter === 'to-rail'
      ? styles['dockEnterRail']
      : undefined
  const rootInnerClass = dockEnterClass !== undefined
    ? `${styles['rootInner']} ${dockEnterClass}`
    : styles['rootInner']
  const composerHostAttrs = isStickyComposerHost
    ? { 'data-composer-layout': 'sticky' as const }
    : COMPOSER_OVERLAY

  const executionSnapshotAt = useMemo(
    () => monotonicNow(),
    [displaySummary?.executionTiming],
  )

  if (displaySummary === undefined) {
    if (summaryState.status === 'error') {
      return (
        <div
          ref={rootRef}
          className={styles['root']}
          data-dock-mode={effectiveDockMode}
          data-usage-view-host={effectiveDockMode}
          data-dock-enter={dockEnter ?? undefined}
          {...composerHostAttrs}
        >
          <div className={styles['scrollBody']}>
          <div className={rootInnerClass}>
          <PricingAssociationProvider view={{ symbol: '￥', rate: 1 }} t={t}>
          {header}
          <p className={styles['error']}>{t('loadFailed', { message: summaryState.message })}</p>
          <button type="button" className={styles['button']} onClick={retry}>{t('retry')}</button>
          </PricingAssociationProvider>
          </div>
          </div>
        </div>
      )
    }
    return (
      <div
        ref={rootRef}
        className={styles['root']}
        data-dock-mode={effectiveDockMode}
        data-usage-view-host={effectiveDockMode}
        data-dock-enter={dockEnter ?? undefined}
        {...composerHostAttrs}
      >
        <div className={styles['scrollBody']}>
        <div className={rootInnerClass}>
        <PricingAssociationProvider view={{ symbol: '￥', rate: 1 }} t={t}>
        {header}
        <div className={styles['kpiBand']} data-kpi-placeholder="true" aria-busy="true">
          <div className={styles['cards']}>
            {Array.from({ length: 6 }, (_, idx) => (
              <div key={idx} className={`${surface['surface']} ${styles['skelCard']}`} aria-hidden="true">
                <span className={styles['skelCardLabel']}>
                  <span className={`${styles['skelBar']} ${styles['skelBarLabel']}`} />
                </span>
                <span className={styles['skelCardValue']}>
                  <span className={`${styles['skelBar']} ${styles['skelBarValue']}`} />
                </span>
              </div>
            ))}
            <div className={`${surface['surface']} ${styles['skelCard']} ${styles['durationCardSpan']}`} aria-hidden="true">
              <span className={styles['skelCardLabel']}>
                <span className={`${styles['skelBar']} ${styles['skelBarLabel']}`} />
              </span>
              <span className={styles['skelDurationMain']}>
                <span className={`${styles['skelBar']} ${styles['skelDurationVal']}`} />
                <span className={`${styles['skelBar']} ${styles['skelDurationBar']}`} />
              </span>
            </div>
          </div>
          {!isNarrowTrend
            ? (
              <div className={`${surface['surface']} ${styles['tokenMixCard']} ${styles['skelMixCard']}`} aria-hidden="true">
                <div className={styles['tokenMixBarRow']}>
                  <div className={`${styles['skelBar']} ${styles['skelMixBar']}`} />
                </div>
                <div className={styles['tokenMixList']}>
                  {Array.from({ length: 4 }, (_, idx) => (
                    <span key={idx} className={`${styles['skelBar']} ${styles['skelMixChip']}`} />
                  ))}
                </div>
              </div>
            )
            : null}
        </div>
        <section className={`${surface['surface']} ${styles['trendPanel']}`} data-trend-placeholder="true" aria-busy="true">
          <div className={styles['chartHead']}>
            <div className={styles['chartHeadLeft']}>
              <span className={`${styles['skelBar']} ${styles['skelChartTitle']}`} />
              <span className={`${styles['skelBar']} ${styles['skelChartSub']}`} />
            </div>
            <div className={styles['chartHeadRight']}>
              <span className={`${styles['skelBar']} ${styles['skelChartCtrl']}`} />
            </div>
          </div>
          <div
            className={styles['skelChartStage']}
            style={{ height: '172px' }}
            data-trend-stage-placeholder="true"
            aria-hidden="true"
          >
            <span className={styles['skelChartGridLine']} />
            <span className={styles['skelChartGridLine']} />
            <span className={styles['skelChartGridLine']} />
          </div>
          <div className={styles['modelBand']} aria-hidden="true">
            <div className={styles['modelSingleRow']}>
              <span className={styles['modelSingleLeft']}>
                <span className={`${styles['skelBar']} ${styles['skelModelName']}`} />
              </span>
              <span className={styles['modelSingleRight']}>
                <span className={`${styles['skelBar']} ${styles['skelModelMeta']}`} />
              </span>
            </div>
          </div>
        </section>
        <section className={styles['poolSection']} data-pool-placeholder="true" aria-hidden="true">
          <div className={styles['poolHead']}>
            <span className={`${styles['skelBar']} ${styles['skelPoolTitle']}`} />
            <span className={`${styles['skelBar']} ${styles['skelPoolMeta']}`} />
          </div>
          <div className={`${surface['surface']} ${styles['latestPanel']} ${styles['latestPanelStatic']} ${styles['skelLatestPanel']}`}>
            <div className={styles['skelLatestTop']}>
              <span className={`${styles['skelBar']} ${styles['skelPoolBadge']}`} />
              <span className={`${styles['skelBar']} ${styles['skelPoolModel']}`} />
            </div>
            <div className={styles['skelLatestMetrics']}>
              {Array.from({ length: 6 }, (_, idx) => (
                <span key={idx} className={`${styles['skelBar']} ${styles['skelLatestMetric']}`} />
              ))}
            </div>
          </div>
        </section>
        <section className={styles['subagents']} data-subagents-placeholder="true" aria-hidden="true">
          <div className={styles['subagentsHead']}>
            <span className={`${styles['skelBar']} ${styles['skelPoolTitle']}`} />
          </div>
          <span className={`${styles['skelBar']} ${styles['skelSubagentRow']}`} />
        </section>
        </PricingAssociationProvider>
        </div>
        </div>
      </div>
    )
  }

  const summary = displaySummary
  const revealClass = shouldAnimateReveal ? styles['revealFade'] : undefined
  const isSoloActive = scope === 'session' && focusId === sessionId
  const headerTiming = resolveHeaderTiming({
    isSoloActive,
    liveStats,
    mirrorAggregate: mirrorStats,
    serverTiming: summary.timing,
    totalPerf: summary.total,
  })
  const headerExecution = resolveHeaderExecutionStats({
    isSoloActive,
    isTreeScope: scope === 'tree',
    serverExecution: summary.executionTiming,
    liveStats,
  })
  const ttftText = headerTiming.ttftMs !== undefined ? formatTtft(headerTiming.ttftMs) : '—'
  const speedText = headerTiming.tokensPerSec !== undefined ? formatSpeed(headerTiming.tokensPerSec) : '—'
  const { total } = summary
  const hasPeakPill = costsAvailable(summary.costState)
    && summary.peakBreakdown !== undefined
    && summary.peakBreakdown.peakCost > 0
    && summary.totalCost > 0
  const hasCacheSavedPill = costsAvailable(summary.costState)
    && summary.cacheSavedCost !== undefined
    && summary.cacheSavedCost > 0
  const costDisplay = costCardDisplay({
    totalCost: summary.totalCost,
    excludedCost: summary.excludedCost,
    excludedProviderCount: summary.excludedProviderCount,
    costState: summary.costState,
    view,
  })
  const costSubline = excludedCostSubline(
    summary.excludedCost,
    summary.excludedProviderCount,
    summary.costState,
    view,
    t,
  )
  return (
    <div
      ref={rootRef}
      className={styles['root']}
      data-dock-mode={effectiveDockMode}
      data-usage-view-host={effectiveDockMode}
      data-dock-enter={dockEnter ?? undefined}
      data-narrow-trend={isNarrowTrend ? 'true' : undefined}
      {...composerHostAttrs}
    >
    <div className={styles['scrollBody']}>
    <div className={rootInnerClass}>
    <PricingAssociationProvider resolutions={summary.modelResolutions} feedVersion={summary.feedVersion} view={view} t={t}>
      {header}
      {summary.requestDetails === undefined && staleAt !== undefined && (
        <div className={styles['poolNotice']} role="status">
          {t('pool.stale', { time: formatTimeOfDay(staleAt) })}
        </div>
      )}
      {total.requests === 0 && (total.failures ?? 0) === 0
        // The session has no recorded requests (successful or failed); the
        // stat band is skipped but the subagent table below still renders
        // (children may hold usage even when this session's scoped summary
        // is empty).
        ? <p className={revealClass ? `${styles['empty']} ${revealClass}` : styles['empty']}>{t('view.empty')}</p>
        : (
          <>
            <div className={revealClass ? `${styles['kpiBand']} ${revealClass}` : styles['kpiBand']} data-kpi-band="true">
              <div className={styles['cards']}>
                <RequestsStatCard
                  requests={total.requests}
                  failures={total.failures ?? 0}
                  failuresByCode={total.failuresByCode}
                  icon={KPI_ICONS.requests}
                  t={t}
                />
                <div
                  className={hasPeakPill ? styles['costCardWithPeak'] : styles['costCardSlot']}
                  data-cost-card-with-peak={hasPeakPill ? 'true' : undefined}
                >
                  <StatCard
                    label={t('stat.cost')}
                    value={costDisplay.value}
                    valueMuted={costDisplay.valueMuted}
                    subline={costSubline}
                    icon={KPI_ICONS.cost}
                    accent="cost"
                    {...(hasPeakPill && summary.peakBreakdown !== undefined
                      ? { labelExtra: <PeakCostPill breakdown={summary.peakBreakdown} totalCost={summary.totalCost} view={view} t={t} /> }
                      : {})}
                  />
                </div>
                <StatCard label={t('stat.totalTokens')} value={formatTokens(totalTokens(total))} icon={KPI_ICONS.tokens} />
                <div className={hasCacheSavedPill ? styles['costCardWithPeak'] : styles['costCardSlot']}>
                  <StatCard
                    label={t('stat.hitRate')}
                    value={<HitRateText totals={total} />}
                    icon={KPI_ICONS.hit}
                    accent="hit"
                    {...(hasCacheSavedPill && summary.cacheSavedCost !== undefined
                      ? {
                        labelExtra: (
                          <CacheSavedPill
                            cacheSavedCost={summary.cacheSavedCost}
                            totalCost={summary.totalCost}
                            cacheReadTokens={total.cacheReadTokens}
                            view={view}
                            t={t}
                          />
                        ),
                      }
                      : {})}
                  />
                </div>
                <StatCard label={t('view.ttft')} value={ttftText} icon={KPI_ICONS.ttft} />
                <StatCard label={t('view.speed')} value={`${speedText} tok/s`} icon={KPI_ICONS.speed} />
                <ExecutionDurationCard
                  stats={headerExecution}
                  snapshotReceivedAt={executionSnapshotAt}
                  t={t}
                />
              </div>
              {!isNarrowTrend
                ? (
                  <TokenMixCard
                    totals={total}
                    bucketCosts={summary.bucketCosts}
                    metric={chartMetric === 'cost' && costsAvailable(summary.costState) ? 'cost' : 'tokens'}
                    view={view}
                    hiddenBuckets={hiddenBuckets}
                    disabled={chartMetric === 'cost' && costsAvailable(summary.costState) && summary.bucketCosts === undefined}
                    onToggle={handleToggleBucket}
                    onSolo={handleSoloBucket}
                    onReset={handleResetBuckets}
                    t={t}
                  />
                )
                : null}
            </div>
            <PricingStatus
              costState={summary.costState}
              pricingUnavailableReason={summary.pricingUnavailableReason}
              associationStorageError={summary.associationStorageError}
              customPricingStorageError={summary.customPricingStorageError}
              cloudCoveredCustomPrices={summary.cloudCoveredCustomPrices}
              t={t}
            />
            {costsAvailable(summary.costState) && summary.unpricedModels.length > 0
              ? (
                <p className={styles['warning']} role="status">
                  {t('unpriced.warning', {
                    count: String(summary.unpricedModels.length),
                    models: summary.unpricedModels.join(', '),
                    zero: formatCost(0, view),
                  })}
                </p>
              )
              : null}
            <SessionTrendPanel
              summary={summary}
              view={view}
              chartMode={chartMode}
              chartMetric={chartMetric}
              chartAxis={chartAxis}
              includeAux={includeAux}
              hiddenBuckets={hiddenBuckets}
              selectedModel={selectedModel}
              narrowMode={isNarrowTrend}
              revealClass={revealClass}
              onChartModeChange={setChartMode}
              onChartMetricChange={setChartMetric}
              onChartAxisChange={setChartAxis}
              onToggleIncludeAux={handleToggleIncludeAux}
              onToggleBucket={handleToggleBucket}
              onSoloBucket={handleSoloBucket}
              onResetBuckets={handleResetBuckets}
              onToggleModelHighlight={handleToggleModelHighlight}
              onClearModelHighlight={handleClearModelHighlight}
              t={t}
            />
          </>
        )}
      {summary.requestDetails !== undefined && (
        <RequestPoolSections
          details={summary.requestDetails}
          focusId={focusId}
          {...(sideSessionIdSet.size > 0 ? { sideSessionIds: sideSessionIdSet } : {})}
          view={view}
          {...shouldAnimateReveal ? { revealFade: true } : {}}
          {...staleAt !== undefined ? { staleAt } : {}}
          {...canInspectRequest ? { onInspectRequest: inspectRequest } : {}}
          {...effectiveContextHealthEnabled && summary.contextHealth !== undefined ? {
            compactionRois: summary.contextHealth.compactionRois,
            compactionCurrency: summary.contextHealth.currency,
          } : {}}
          t={t}
        />
      )}
      {effectiveContextHealthEnabled && (summary.contextHealth !== undefined || !hasAnyRequests) && (
        <ContextHealthCard
          snapshot={summary.contextHealth}
          hasRequests={hasAnyRequests}
          isTreeScope={scope === 'tree'}
          expandSignal={healthExpandSignal}
          {...canInspectCall ? { onInspectCall: handleInspectCall } : {}}
          {...canCompactNow ? { onCompactNow: handleCompactNow } : {}}
          t={t}
        />
      )}
      <section className={revealClass ? `${styles['subagents']} ${revealClass}` : styles['subagents']}>
        <div className={styles['subagentsHead']}>
          <h3 className={styles['subtitle']}>
            {/* The count is the number of rows below: local children AND
                external ones, which the mirror never lists. */}
            {t('view.subagents.title', { count: String(subagentRows.length) })}
          </h3>
          {/* One badge for the whole block, never a per-row mark: when the
              lineage root runs the agent team, every continuable child in it
              is a teammate, so the block heading is the one place the fact
              is worth stating. */}
          {roster?.teamMode === true
            ? (
              <span className={styles['teamBadge']} title={t('view.subagents.teamHint')}>
                {t('view.subagents.team')}
              </span>
            )
            : null}
          {(() => {
            // The up-navigation control sits with the derived-sessions section
            // it returns from; fall back to server-supplied parentSession so
            // archived side conversations remain navigable back to main.
            const backParent = mirrorBackParent ?? summary.parentSession?.id
            if (backParent === undefined) return null
            const parentSummary = byId[backParent as SessionId]
            const parentTitle = parentSummary?.displayTitle ?? summary.parentSession?.title ?? backParent
            if (parentSummary === undefined && summary.parentSession === undefined) return null
            const parentId = backParent as SessionId
            return (
              <button
                type="button"
                className={styles['back']}
                onClick={() => setFocusId(parentId)}
              >
                {t('view.back', { title: parentTitle })}
              </button>
            )
          })()}
        </div>
        {subagentRows.length === 0
          ? <p className={styles['muted']}>{t('view.subagents.none')}</p>
          : (
            <div
              ref={subagentsRef}
              onScroll={handleSubagentsScroll}
              className={styles['subagentsWrap']}
              tabIndex={0}
              role="region"
              aria-label={t('view.subagents.scroll')}
            >
              <table className={styles['table']} aria-label={t('view.subagents.title', { count: String(subagentRows.length) })}>
                <thead>
                  <tr>
                    <th className={styles['modelHead']}>{t('view.subagents.titleCol')}</th>
                    <th>{t('stat.requests')}</th>
                    <th>{t('stat.totalTokens')}</th>
                    <th>{t('stat.cost')}</th>
                    <th>{t('stat.hitRate')}</th>
                    <th>{t('view.ttft')}</th>
                    <th>{t('view.speed')}</th>
                  </tr>
                </thead>
                <tbody>
                  {subagentRows.map(row => {
                    const rowSummary = byId[row.id as SessionId]
                    const text = subagentRowText(row, rowSummary)
                    const identity = (
                      <SubagentNameCell
                        text={text}
                        title={subagentHover(row, t)}
                        onDrill={row.external ? undefined : () => setFocusId(row.id as SessionId)}
                      />
                    )
                    // An external child runs elsewhere: no local session, so
                    // no usage to show. Its figure cells merge into the one
                    // sentence that says so — a row of dashes would read as
                    // "measured, and zero".
                    if (row.external) {
                      return (
                        <tr key={row.id} className={styles['extRow']}>
                          <td className={styles['childCell']}>{identity}</td>
                          <td className={styles['extNote']} colSpan={6}>{t('view.subagents.externalNote')}</td>
                        </tr>
                      )
                    }
                    const usage = summary.children?.[row.id]
                    // TTFT / throughput come from the host's record-derived
                    // breakdown, NOT the runtime mirror: finished subagents
                    // do not retain a sessionStats projection.
                    const timing = usage?.timing
                    // A nested-subagent marker: the count of THIS child's own
                    // direct subagents, so the table signals before the
                    // drill-in that the row has a subtree of its own.
                    const nestedCount = directSubagentIds(byId, row.id, childIndex).length
                    const showOpenSubagent = onOpenSubagent !== undefined && canOpenSubagent?.(row.id) === true
                    return (
                      <tr key={row.id}>
                        <td className={styles['childCell']}>
                          {identity}
                          {nestedCount > 0
                            ? (
                              <span
                                className={styles['nestedBadge']}
                                aria-label={t('view.subagents.nested', { count: String(nestedCount) })}
                              >
                                ({nestedCount})
                              </span>
                            )
                            : null}
                          {showOpenSubagent
                            ? (
                              <HoverHint label={t('view.subagents.openSession')} side="top" nowrap>
                                <button
                                  type="button"
                                  className={styles['subagentJumpBtn']}
                                  data-open-subagent={row.id}
                                  aria-label={t('view.subagents.openSession')}
                                  onClick={() => onOpenSubagent(row.id)}
                                >
                                  <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                                    <path d="M6 3.5H12.5V10M12.5 3.5L4.5 11.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                                  </svg>
                                </button>
                              </HoverHint>
                            )
                            : null}
                        </td>
                        <td>{usage?.total.requests.toLocaleString() ?? '—'}</td>
                        <td>{usage !== undefined ? formatTokens(totalTokens(usage.total)) : '—'}</td>
                        <td className={styles['costCol']}>
                          {usage !== undefined && costsAvailable(summary.costState) && costsAvailable(usage.costState) ? formatCost(usage.totalCost, view) : '—'}
                        </td>
                        <td>{usage !== undefined ? <HitRateText totals={usage.total} /> : '—'}</td>
                        <td>{timing !== undefined && timing.ttftSteps > 0 ? formatTtft(timing.ttftMs / timing.ttftSteps) : '—'}</td>
                        <td>{timing !== undefined && timing.decodeMs > 0 ? `${formatSpeed(timing.decodeTokens / (timing.decodeMs / 1_000))} tok/s` : '—'}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
      </section>
      {sideRows.length > 0 && (
        <section className={revealClass ? `${styles['subagents']} ${revealClass}` : styles['subagents']} data-side-conversations="true">
          <div className={styles['subagentsHead']}>
            <h3 className={styles['subtitle']}>
              {t('view.side.title', { count: String(sideRows.length) })}
            </h3>
          </div>
          <div
            className={styles['subagentsWrap']}
            tabIndex={0}
            role="region"
            aria-label={t('view.side.scroll')}
          >
            <table className={styles['table']} aria-label={t('view.side.title', { count: String(sideRows.length) })}>
              <thead>
                <tr>
                  <th className={styles['modelHead']}>{t('view.subagents.titleCol')}</th>
                  <th>{t('stat.requests')}</th>
                  <th>{t('stat.totalTokens')}</th>
                  <th>{t('stat.cost')}</th>
                  <th>{t('stat.hitRate')}</th>
                  <th>{t('view.ttft')}</th>
                  <th>{t('view.speed')}</th>
                </tr>
              </thead>
              <tbody>
                {sideRows.map(row => {
                  const rowSummary = byId[row.id as SessionId]
                  const text = rowSummary?.title
                    ?? (rowSummary?.displayTitle !== undefined && rowSummary.displayTitle !== row.id ? rowSummary.displayTitle : undefined)
                    ?? row.title
                    ?? row.id
                  const usage = summary.children?.[row.id]
                  const timing = usage?.timing
                  return (
                    <tr key={row.id}>
                      <td className={styles['childCell']}>
                        <SubagentNameCell
                          text={text}
                          title={t('view.side.tip', { id: row.id })}
                          onDrill={() => setFocusId(row.id as SessionId)}
                        />
                      </td>
                      <td>{usage?.total.requests.toLocaleString() ?? '—'}</td>
                      <td>{usage !== undefined ? formatTokens(totalTokens(usage.total)) : '—'}</td>
                      <td className={styles['costCol']}>
                        {usage !== undefined && costsAvailable(summary.costState) && costsAvailable(usage.costState) ? formatCost(usage.totalCost, view) : '—'}
                      </td>
                      <td>{usage !== undefined ? <HitRateText totals={usage.total} /> : '—'}</td>
                      <td>{timing !== undefined && timing.ttftSteps > 0 ? formatTtft(timing.ttftMs / timing.ttftSteps) : '—'}</td>
                      <td>{timing !== undefined && timing.decodeMs > 0 ? `${formatSpeed(timing.decodeTokens / (timing.decodeMs / 1_000))} tok/s` : '—'}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {(total.requests > 0 || (total.failures ?? 0) > 0) && <p className={styles['note']}>{t('view.note')}</p>}
    </PricingAssociationProvider>
    </div>
    </div>
    </div>
  )
}
