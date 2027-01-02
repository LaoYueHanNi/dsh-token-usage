/**
 * The dashboards' shared overview board (browser half): the metric cards
 * (the composite first card「请求数 · 运行开销」spanning two grid
 * tracks, then cost / total / hit rate and the four buckets), the pricing
 * status line, and the trend card — titled 趋势, plotting the day's 24
 * hours on a single-day window (fixed; no plot pick) and the daily rows
 * on any wider window. Both the main page and the settings panel render
 * this same board, so the two surfaces read as one.
 *
 * @module token-usage/client/OverviewBoard
 */

import { useCallback, useState } from 'react'
import type { ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { AssociationStorageError, AuxSummary, BucketCosts, BudgetSnapshot, CostState, DailySlot, PeakCostBreakdown, PeriodComparison, PricingUnavailableReason, UsageDayRow, UsageHeatmapDay, UsageHourRow, UsageTotals } from '../wire.ts'
import { ActivityHeatmap, HeatmapLegend } from './ActivityHeatmap.tsx'
import { BudgetBar } from './BudgetBar.tsx'
import { costCardDisplay, excludedCostSubline } from './ExcludedCostText.tsx'
import { buildOverviewKpiComparisons, type KpiComparisonDisplay, type KpiDeltaTone } from './kpi-comparison.ts'
import { costsAvailable } from './PricingStatus.tsx'
import { PricingStatus } from './PricingStatus.tsx'
import { BUCKET_DOTS, KPI_ICONS, StatCard, RequestsStatCard, OverheadPill, PeakCostPill, CacheSavedPill } from './StatCard.tsx'
import { BUCKET_DISPLAY_ORDER, BucketLegend, COST_BUCKET_BY_TOKEN, TrendChart, hasCostBreakdown, soloBucket, toggleHiddenBucket } from './TrendChart.tsx'
import type { BucketKey, TrendActiveSummary, TrendChartMetric, TrendChartMode } from './TrendChart.tsx'
import { HitRateText } from './HitRateText.tsx'
import type { CurrencyView } from './format.ts'
import { formatCost, formatTokens, auxCallCount } from './format.ts'
import { totalTokens } from './day.ts'
import styles from './OverviewBoard.module.css'
import surface from './surface.module.css'

/** Trend modes offered in the OverviewBoard trend card header. */
export type OverviewTrendMode = TrendChartMode | 'heatmap'

/** Props for the overview board — every field is derived data the section
 * (which owns the fetch and the filter state) passes down; the board never
 * requests. */
export interface OverviewBoardProps {
  /** The window's totals (the top-line aggregate). */
  total: UsageTotals
  /** Billed cost (¥) of the window; dashed when the cost layer is out. */
  totalCost: number
  /** Reference catalog cost (¥) of excluded-cost providers in this window. */
  excludedCost?: number | undefined
  /** Distinct named excluded-cost providers active in this window. */
  excludedProviderCount?: number | undefined
  /** Per-bucket billed costs (¥) of the window when `costState === 'ready'`. */
  bucketCosts?: BucketCosts | undefined
  /** Peak vs. off-peak split over the active window; absent when no request hit a peak slot. */
  peakBreakdown?: PeakCostBreakdown | undefined
  /** Estimated cost saved (¥) by cache reads relative to input rates over the active window. */
  cacheSavedCost?: number | undefined
  /** Active models' peak/off-peak daily slots (UTC+8) for single-day 24h peak backdrop bands. */
  peakSlots?: readonly DailySlot[] | undefined
  costState: CostState
  pricingUnavailableReason?: PricingUnavailableReason | undefined
  associationStorageError?: AssociationStorageError | undefined
  customPricingStorageError?: import('../wire.ts').CustomPricingStorageError | undefined
  cloudCoveredCustomPrices?: readonly import('../wire.ts').CustomModelPriceStatus[] | undefined
  /** The auxiliary layer driving the composite card's overhead pill
   * (absent / zero renders no pill). */
  aux?: AuxSummary | undefined
  /** The trend's daily points (always present). */
  byDay: readonly UsageDayRow[]
  /** The trend's hourly points (a single-day window only). */
  byHour: readonly UsageHourRow[]
  /** Multi-week active day cells backing the trend card's heatmap mode. */
  heatmapDays?: readonly UsageHeatmapDay[] | undefined
  /** Inclusive right-end local day (`YYYY-MM-DD`) of `heatmapDays`. */
  heatmapEndDay?: string | undefined
  /** Equal-length previous-period aggregate powering KPI delta (%) and daily average sublines. */
  periodComparison?: PeriodComparison | undefined
  /** Controlled trend mode (`interval` | `cumulative` | `heatmap`); falls back
   * to internal state when omitted. */
  trendMode?: OverviewTrendMode | undefined
  /** Notifies parent when the user switches trend mode. */
  onTrendModeChange?: ((mode: OverviewTrendMode) => void) | undefined
  /** The active window bounds ('' = whole range). A single-day selection
   * (from === to, both non-empty) offers the hourly toggle. */
  from: string
  to: string
  /** Overhead pill click: scroll to / switch to the overhead section. */
  onOverheadActivate: () => void
  /** Multi-day trend bar click: drill into that calendar day's 24h view. */
  onDrillDay?: ((day: string) => void) | undefined
  /** Whether the active single-day view was entered via a trend bar drill-down. */
  canExitDrill?: boolean | undefined
  /** Return to the pre-drill multi-day range. */
  onExitDrill?: (() => void) | undefined
  /** The settings panel's narrow body: the metric cards fall back to the
   * section's old two-rows-of-four layout (the composite card keeps its
   * pills but reads the short label), while the page's wide column keeps
   * the demo's single nine-track row. */
  compact?: boolean | undefined
  /** Currency display view (symbol + rate). */
  view: CurrencyView
  /** Global spending budget snapshot; omitted when unconfigured for the active currency. */
  budget?: BudgetSnapshot | undefined
  /** Open the plugin settings card to adjust budget limits. */
  onOpenSettings?: (() => void) | undefined
  t: TranslateNS<'token-usage'>
}

/**
 * Render the overview board: one metric row (the composite lead card
 * spans two tracks), the pricing status, and the trend card.
 */
export function OverviewBoard({
  total,
  totalCost,
  excludedCost,
  excludedProviderCount,
  bucketCosts,
  peakBreakdown,
  cacheSavedCost,
  peakSlots,
  costState,
  pricingUnavailableReason,
  associationStorageError,
  customPricingStorageError,
  cloudCoveredCustomPrices,
  aux,
  byDay,
  byHour,
  heatmapDays,
  heatmapEndDay,
  periodComparison,
  trendMode,
  onTrendModeChange,
  from,
  to,
  onOverheadActivate,
  onDrillDay,
  canExitDrill = false,
  onExitDrill,
  compact = false,
  view,
  budget,
  onOpenSettings,
  t,
}: OverviewBoardProps): ReactNode {
  const [internalMode, setInternalMode] = useState<OverviewTrendMode>('interval')
  const [chartMetric, setChartMetric] = useState<TrendChartMetric>('tokens')
  const [hiddenBuckets, setHiddenBuckets] = useState<ReadonlySet<BucketKey>>(() => new Set())
  const [scrub, setScrub] = useState<TrendActiveSummary | null>(null)
  const [heatmapSummary, setHeatmapSummary] = useState<{ weeks: number; activeDays: number } | null>(null)
  const handleHeatmapSummary = useCallback((next: { weeks: number; activeDays: number }) => {
    setHeatmapSummary(prev => (
      prev !== null && prev.weeks === next.weeks && prev.activeDays === next.activeDays ? prev : next
    ))
  }, [])
  const activeMode: OverviewTrendMode = trendMode ?? internalMode
  const isHeatmap = activeMode === 'heatmap'
  const setActiveMode = (next: OverviewTrendMode): void => {
    setScrub(null)
    if (onTrendModeChange !== undefined) {
      onTrendModeChange(next)
    } else {
      setInternalMode(next)
    }
  }
  // A single-day window plots the day's 24 hours; any other window plots daily rows.
  const singleDay = from !== '' && from === to
  const canPlotCost = costsAvailable(costState)
  const effectiveMetric: TrendChartMetric = chartMetric === 'cost' && canPlotCost ? 'cost' : 'tokens'
  const hasCostBuckets = bucketCosts !== undefined
    || byDay.some(hasCostBreakdown)
    || byHour.some(hasCostBreakdown)
  const showBucketLegend = !isHeatmap && (effectiveMetric === 'tokens' || hasCostBuckets)
  const cardSize = compact ? ('sm' as const) : ('lg' as const)
  const effectiveTokens = hiddenBuckets.size === 0
    ? totalTokens(total)
    : BUCKET_DISPLAY_ORDER.reduce((sum, key) => hiddenBuckets.has(key) ? sum : sum + total[key], 0)
  const effectiveCost = hiddenBuckets.size === 0 || bucketCosts === undefined
    ? totalCost
    : BUCKET_DISPLAY_ORDER.reduce((sum, key) => hiddenBuckets.has(key) ? sum : sum + bucketCosts[COST_BUCKET_BY_TOKEN[key]], 0)
  const defaultScrub = isHeatmap
    ? (heatmapSummary !== null
      ? t('chart.heatmap.summary', {
        weeks: String(heatmapSummary.weeks),
        days: heatmapSummary.activeDays.toLocaleString(),
      })
      : '')
    : effectiveMetric === 'cost'
      ? t('chart.scrub.summary', { value: formatCost(effectiveCost, view), count: String(total.requests) })
      : t('chart.scrub.summary', { value: formatTokens(effectiveTokens), count: String(total.requests) })
  const costDisplay = costCardDisplay({
    totalCost,
    excludedCost,
    excludedProviderCount,
    costState,
    view,
  })
  const costSubline = excludedCostSubline(excludedCost, excludedProviderCount, costState, view, t)
  const kpiComparisons = buildOverviewKpiComparisons({
    total,
    totalCost,
    excludedCost,
    excludedSubline: costSubline,
    canPlotCost,
    periodComparison,
    view,
    t,
  })
  const deltaToneClass = (tone: KpiDeltaTone | undefined): string => (
    tone === 'good'
      ? (styles['kpiDeltaGood'] ?? '')
      : tone === 'warn'
        ? (styles['kpiDeltaWarn'] ?? '')
        : (styles['kpiDeltaNeutral'] ?? '')
  )
  const renderKpiSubline = (item: KpiComparisonDisplay | undefined): ReactNode => {
    if (item === undefined) return undefined
    const deltaNode = item.deltaText !== undefined
      ? (
        <span
          className={deltaToneClass(item.deltaTone)}
          data-kpi-delta-tone={item.deltaTone ?? 'neutral'}
        >
          {item.deltaText}
        </span>
      )
      : null
    if (deltaNode !== null && item.avgText !== undefined) {
      return (
        <>
          {deltaNode}
          <span className={styles['kpiSublineSep']} aria-hidden="true">·</span>
          <span>{item.avgText}</span>
        </>
      )
    }
    if (deltaNode !== null && item.prefixVsPrev === true) {
      const template = t('stat.delta.vsPrev', { delta: '__DELTA__' })
      const [prefix, suffix] = template.split('__DELTA__')
      return (
        <>
          {prefix}
          {deltaNode}
          {suffix}
        </>
      )
    }
    if (deltaNode !== null) return deltaNode
    return item.avgText
  }
  const resolvedCostSubline = kpiComparisons.cost !== undefined
    ? renderKpiSubline(kpiComparisons.cost)
    : costSubline
  const resolvedCostTooltip = kpiComparisons.cost?.tooltip
  const scrubText = scrub !== null
    ? `${scrub.label} · ${scrub.valueText}${scrub.requests !== undefined ? ` · ${t('chart.tooltip.requests', { count: String(scrub.requests) })}` : ''}`
    : defaultScrub
  return (
    <div className={styles['board']}>
      <div className={compact ? styles['metricGridCompact'] : styles['metricGrid']}>
        {/* display: contents — the composite card itself becomes the grid
         * item (spanning two tracks on the page's wide row), so its tile
         * keeps the family chrome. The pill seats differ: the page's wide
         * lead card parks both pills on the value line; the panel's narrow
         * one would wrap them there and stretch the whole row, so its
         * overhead pill rides the label row instead. */}
        <div className={compact ? styles['leadSpanCompact'] : styles['leadSpan']}>
          <RequestsStatCard
            requests={total.requests}
            failures={total.failures ?? 0}
            failuresByCode={total.failuresByCode}
            {...(compact
              ? {
                  labelExtra: (
                    <OverheadPill
                      requests={aux !== undefined ? auxCallCount(aux.total) : undefined}
                      byKind={aux?.byKind}
                      onActivate={onOverheadActivate}
                      t={t}
                    />
                  ),
                  // The narrow tile fits the count plus the failure
                  // breakdown only as bare text — a capsule wraps to a
                  // third line and stretches the whole grid row.
                  failureBare: true,
                }
              : {
                  overheadRequests: aux !== undefined ? auxCallCount(aux.total) : undefined,
                  overheadByKind: aux?.byKind,
                  onOverheadActivate,
                })}
            size={cardSize}
            icon={KPI_ICONS.requests}
            subline={renderKpiSubline(kpiComparisons.requests)}
            sublineTooltip={kpiComparisons.requests?.tooltip}
            t={t}
          />
        </div>
        <div className={canPlotCost && peakBreakdown !== undefined && peakBreakdown.peakCost > 0 && totalCost > 0 ? styles['costCardWithPeak'] : styles['costCardSlot']}>
          <StatCard
            size={cardSize}
            icon={KPI_ICONS.cost}
            accent="cost"
            label={t('stat.cost')}
            value={costDisplay.value}
            valueMuted={costDisplay.valueMuted}
            subline={resolvedCostSubline}
            sublineTooltip={resolvedCostTooltip}
            {...(canPlotCost && peakBreakdown !== undefined && peakBreakdown.peakCost > 0 && totalCost > 0
              ? { labelExtra: <PeakCostPill breakdown={peakBreakdown} totalCost={totalCost} view={view} t={t} /> }
              : {})}
          />
        </div>
        <StatCard
          size={cardSize}
          icon={KPI_ICONS.tokens}
          label={t('stat.totalTokens')}
          value={formatTokens(totalTokens(total))}
          subline={renderKpiSubline(kpiComparisons.tokens)}
          sublineTooltip={kpiComparisons.tokens?.tooltip}
        />
        <div className={canPlotCost && cacheSavedCost !== undefined && cacheSavedCost > 0 ? styles['costCardWithPeak'] : styles['costCardSlot']}>
          <StatCard
            size={cardSize}
            icon={KPI_ICONS.hit}
            accent="hit"
            label={t('stat.hitRate')}
            value={<HitRateText totals={total} />}
            subline={renderKpiSubline(kpiComparisons.hit)}
            sublineTooltip={kpiComparisons.hit?.tooltip}
            {...(canPlotCost && cacheSavedCost !== undefined && cacheSavedCost > 0
              ? {
                labelExtra: (
                  <CacheSavedPill
                    cacheSavedCost={cacheSavedCost}
                    totalCost={totalCost}
                    cacheReadTokens={total.cacheReadTokens}
                    view={view}
                    t={t}
                  />
                ),
              }
              : {})}
          />
        </div>
        <StatCard size={cardSize} icon={BUCKET_DOTS.input} label={t('view.tokenMix.input')} value={formatTokens(total.inputTokens)} />
        <StatCard size={cardSize} icon={BUCKET_DOTS.output} label={t('view.tokenMix.output')} value={formatTokens(total.outputTokens)} />
        <StatCard size={cardSize} icon={BUCKET_DOTS.cacheRead} label={t('view.tokenMix.cacheRead')} value={formatTokens(total.cacheReadTokens)} />
        <StatCard size={cardSize} icon={BUCKET_DOTS.cacheWrite} label={t('view.tokenMix.cacheWrite')} value={formatTokens(total.cacheWriteTokens)} />
      </div>
      <BudgetBar budget={budget} onOpenSettings={onOpenSettings} t={t} />
      <PricingStatus
        costState={costState}
        pricingUnavailableReason={pricingUnavailableReason}
        associationStorageError={associationStorageError}
        customPricingStorageError={customPricingStorageError}
        cloudCoveredCustomPrices={cloudCoveredCustomPrices}
        t={t}
      />
      <div className={`${surface['surface']} ${styles['trendCard']}`}>
        <div className={styles['trendHead']}>
          <div className={styles['trendHeadLeft']}>
            <span className={styles['trendTitle']}>{t('trend.title')}</span>
            {canExitDrill && onExitDrill !== undefined
              ? (
                <button type="button" className={styles['drillBack']} onClick={onExitDrill}>
                  ← {t('chart.drill.back')}
                </button>
              )
              : null}
            {!compact ? <span className={styles['trendScrub']}>{scrubText}</span> : null}
          </div>
          <div className={styles['trendHeadRight']}>
            {isHeatmap
              ? <HeatmapLegend metric={effectiveMetric} t={t} />
              : showBucketLegend
                ? (
                  <BucketLegend
                    hiddenBuckets={hiddenBuckets}
                    onToggle={bucket => setHiddenBuckets(current => toggleHiddenBucket(current, bucket))}
                    onSolo={bucket => setHiddenBuckets(current => soloBucket(current, bucket))}
                    onReset={() => setHiddenBuckets(new Set())}
                    t={t}
                  />
                )
                : null}
            {canPlotCost
              ? (
                <div className={styles['segmented']} role="group" aria-label={t('chart.metric.label')}>
                  <button
                    type="button"
                    className={effectiveMetric === 'tokens' ? `${styles['segBtn']} ${styles['segActive']}` : styles['segBtn']}
                    aria-pressed={effectiveMetric === 'tokens'}
                    onClick={() => setChartMetric('tokens')}
                  >
                    {t('chart.metric.tokens')}
                  </button>
                  <button
                    type="button"
                    className={effectiveMetric === 'cost' ? `${styles['segBtn']} ${styles['segActive']}` : styles['segBtn']}
                    aria-pressed={effectiveMetric === 'cost'}
                    onClick={() => setChartMetric('cost')}
                  >
                    {t('chart.metric.cost')}
                  </button>
                </div>
              )
              : null}
            <div className={styles['segmented']} role="group" aria-label={t('chart.mode.label')}>
              <button
                type="button"
                className={activeMode === 'interval' ? `${styles['segBtn']} ${styles['segActive']}` : styles['segBtn']}
                aria-pressed={activeMode === 'interval'}
                onClick={() => setActiveMode('interval')}
              >
                {t('chart.mode.interval')}
              </button>
              <button
                type="button"
                className={activeMode === 'cumulative' ? `${styles['segBtn']} ${styles['segActive']}` : styles['segBtn']}
                aria-pressed={activeMode === 'cumulative'}
                onClick={() => setActiveMode('cumulative')}
              >
                {t('chart.mode.cumulative')}
              </button>
              <button
                type="button"
                className={activeMode === 'heatmap' ? `${styles['segBtn']} ${styles['segActive']}` : styles['segBtn']}
                aria-pressed={activeMode === 'heatmap'}
                onClick={() => setActiveMode('heatmap')}
              >
                {t('chart.mode.heatmap')}
              </button>
            </div>
          </div>
        </div>
        {isHeatmap
          ? (
            <ActivityHeatmap
              heatmapDays={heatmapDays}
              fallbackDays={byDay}
              endDay={heatmapEndDay}
              metric={effectiveMetric}
              costAvailable={canPlotCost}
              view={view}
              from={from}
              to={to}
              compact={compact}
              onDayClick={onDrillDay}
              onActiveChange={setScrub}
              onSummaryChange={handleHeatmapSummary}
              t={t}
            />
          )
          : (
            <TrendChart
              rows={byDay}
              mode={activeMode}
              metric={effectiveMetric}
              view={view}
              costAvailable={canPlotCost}
              hiddenBuckets={hiddenBuckets}
              peakSlots={peakSlots}
              onActiveChange={setScrub}
              t={t}
              {...from !== '' ? { from } : {}}
              {...to !== '' ? { to } : {}}
              {...(singleDay ? { hours: byHour } : (onDrillDay !== undefined ? { onDayClick: onDrillDay } : {}))}
            />
          )}
      </div>
    </div>
  )
}
