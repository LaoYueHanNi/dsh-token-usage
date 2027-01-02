/**
 * Token-usage settings page (browser half): fetches the stats summary from
 * the host route and renders the filter bar (inclusive day range, model
 * select, 1d/7d/30d quick ranges where 1d spans today 00:00–23:59), the
 * total-usage strip, the daily-token trend chart, and the per-model detail
 * table with the hit rate last — all following the active filters. A
 * priced model name is the row's price affordance (one click opens
 * PricingDialog.tsx); unpriced rows keep the in-cell tag. The filter
 * row's tail link opens the filter-free pricing-overview dialog
 * (PricingOverviewDialog.tsx). There is no refresh
 * button: entering the page or changing a filter refetches (the route
 * answers no-store); only the error state keeps a retry.
 *
 * @module token-usage/client/TokenUsageSection
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { IconWarningOutlineRegular, Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import type { AnnualReportPayload, DailySlot, ExportKind, PeriodCompareMode, WholeStatsView } from '../wire.ts'
import { activePeakScheduleOf, MISSING_PROVIDER_KEY } from '../wire.ts'
import { useAsyncResource } from './async-resource.ts'
import { fetchAnnualReport, fetchStats, statsQueryUrl, type StatsQueryRequest } from './stats-client.ts'
import { normalizeExcludedCostProviders } from '../wire.ts'
import {
  isAnnualReportSeen,
  markAnnualReportSeen,
  resolveAnnualWindow,
} from './annual-window.ts'
import { AnnualReportButton } from './AnnualReportButton.tsx'
import { AnnualReportModal } from './AnnualReportModal.tsx'
import { UpdateBadge } from './UpdateBadge.tsx'
import type { PluginUpdater } from './update-client.ts'
import { BillShareModal } from './BillShareModal.tsx'
import {
  toggleExcludedCostProvider,
  toggleExcludedCostProviders,
  type CardFormTarget,
  type ContextHealthFeatureSource,
  type SectionValue,
} from './card-form.ts'
import { DateRangePicker } from './DateRangePicker.tsx'
import { lastMonthRange, lastWeekRange, monthToDateRange, shiftedDayKey, weekToDateRange, yesterdayRange } from './day.ts'
import { ExportMenu } from './ExportMenu.tsx'
import { auxCallCount, currencyViewOf, localizedProviderLabel } from './format.ts'
import { formatQuotaClock } from './quota-format.ts'
import {
  loadUiPrefs,
  updateUiPrefs,
  type CustomDateRange,
  type DatePreset,
  type DetailModePref,
  type ModelPerfSpeedMode,
  type PageViewPref,
  type TrendModePref,
  type UiPrefs,
} from './ui-prefs.ts'
import { BudgetBar } from './BudgetBar.tsx'
import { MenuSelect } from './MenuSelect.tsx'
import { DashboardCards } from './DashboardCards.tsx'
import { GlobalContextHealthPanel, type ContextReasonFilter } from './GlobalContextHealthPanel.tsx'
import { GlobalQuotaPanel } from './GlobalQuotaPanel.tsx'
import { OverheadRows } from './OverheadRows.tsx'
import { OverviewBoard } from './OverviewBoard.tsx'
import { PricingDialog } from './PricingDialog.tsx'
import { PricingOverviewDialog, type ActualUsageSnapshot } from './PricingOverviewDialog.tsx'
import { costsAvailable } from './PricingStatus.tsx'
import { CacheSurvivalDialog } from './CacheSurvivalDialog.tsx'
import { PricingAssociationProvider } from './PricingAssociations.tsx'
import { usePricingAssociationRefresh } from './pricing-associations.ts'
import { UsageRows, RowSortControl, PerfToggle, PerfSpeedControl, PerfSpeedHint } from './UsageRows.tsx'
import type { RowSort } from './UsageRows.tsx'
import { projectRowsOf } from './project-rows.ts'
import { useColorSchemeMirror } from './use-color-scheme.ts'
import styles from './TokenUsageSection.module.css'
import surface from './surface.module.css'

/** The settings detail tabs' fixed sort options: pure billing views. */
const PROJECT_SORT: readonly RowSort[] = ['tokens', 'cost']
const MODEL_SORT: readonly RowSort[] = ['tokens', 'cost']
const PROVIDER_SORT: readonly RowSort[] = ['tokens', 'cost']
const SESSION_SORT: readonly RowSort[] = ['tokens', 'cost', 'recent']

/** The settings detail switch's tab labels (pure 5-tab billing view). */
const DETAIL_MODES = ['project', 'model', 'session', 'provider', 'aux'] as const
type DetailMode = DetailModePref

/** Top-level view switch for the dedicated main page (`variant="page"`). */
type PageView = PageViewPref

/** One detail mode's label key. */
function detailLabelOf(mode: DetailMode): 'byProject.title' | 'byModel.title' | 'bySession.title' | 'byProvider.title' | 'aux.tab' {
  return mode === 'project' ? 'byProject.title'
    : mode === 'model' ? 'byModel.title'
      : mode === 'session' ? 'bySession.title'
        : mode === 'provider' ? 'byProvider.title' : 'aux.tab'
}

/** Re-export so existing section tests and consumers keep importing
 * `StatCard` from this module (the file moved to `./StatCard.tsx`). */
export { StatCard } from './StatCard.tsx'

// Re-exported for tests and sibling consumers; the implementations live in
// the leaf modules (day / format) so the chart can share them without a cycle.
export { totalTokens } from './day.ts'
export { formatTokens, formatHitRate } from './format.ts'

/** Sentinel query value for sessions without a working directory. */
const UNTITLED_PROJECT_KEY = '__untitled__'

const CONTEXT_REASON_OPTIONS: readonly Exclude<ContextReasonFilter, ''>[] = [
  'axis-rot',
  'axis-pressure',
  'axis-locality',
  'multiplier-pressure-x-locality',
  'compaction-page-fault',
  'model-switch',
]

/** The active filter selection; '' means unconstrained. */
interface Filters {
  from: string
  to: string
  project: string
  provider: string
  model: string
}

type WholeStatsRequest = Extract<StatsQueryRequest, { intent: 'whole' }>

/**
 * The whole-log query intent of one filter selection, or null while the range
 * is mid-edit (`from > to`): editing the two date inputs one at a time passes
 * through inverted ranges, and fetching those would only flash an HTTP 400 —
 * the request waits until the range settles.
 */
function compareModeForPreset(preset: DatePreset): PeriodCompareMode | undefined {
  if (preset === 'thisWeek') return 'prev-week'
  if (preset === 'thisMonth' || preset === 'lastMonth') return 'prev-month'
  return undefined
}

function buildWholeRequest(
  filters: Filters,
  includeModel: boolean,
  compare?: PeriodCompareMode,
): WholeStatsRequest | null {
  if (filters.from !== '' && filters.to !== '' && filters.from > filters.to) return null
  return {
    intent: 'whole',
    ...(filters.from !== '' ? { from: filters.from } : {}),
    ...(filters.to !== '' ? { to: filters.to } : {}),
    ...(compare !== undefined && compare !== 'contiguous' ? { compare } : {}),
    ...(filters.project !== '' ? { project: filters.project } : {}),
    ...(filters.provider !== '' ? { provider: filters.provider } : {}),
    ...(includeModel && filters.model !== '' ? { model: filters.model } : {}),
  }
}

/** The day keys of one quick range: today minus (days - 1) through today. */
function quickRange(days: number): { from: string; to: string } {
  return { from: shiftedDayKey(-(days - 1)), to: shiftedDayKey(0) }
}

const PRESET_CHECK_ORDER: readonly Exclude<DatePreset, 'all' | 'custom'>[] = [
  '1d',
  'yesterday',
  'thisWeek',
  '7d',
  'lastWeek',
  '30d',
  'thisMonth',
  'lastMonth',
]

/** Resolve a {@link DatePreset} into concrete local `YYYY-MM-DD` bounds. */
function rangeForDatePreset(preset: DatePreset, customRange?: CustomDateRange): { from: string; to: string } {
  switch (preset) {
    case '1d':
      return quickRange(1)
    case 'yesterday':
      return yesterdayRange()
    case 'thisWeek':
      return weekToDateRange()
    case '7d':
      return quickRange(7)
    case 'lastWeek':
      return lastWeekRange()
    case '30d':
      return quickRange(30)
    case 'thisMonth':
      return monthToDateRange()
    case 'lastMonth':
      return lastMonthRange()
    case 'all':
      return { from: '', to: '' }
    case 'custom':
      return customRange ?? quickRange(1)
  }
}

/** Match concrete `[from, to]` bounds back to a preset, respecting `preferredPreset` on overlaps (e.g. 1st of month). */
function detectDatePreset(
  filters: Pick<Filters, 'from' | 'to'>,
  preferredPreset?: DatePreset,
): DatePreset {
  if (filters.from === '' && filters.to === '') return 'all'
  if (preferredPreset !== undefined && preferredPreset !== 'all' && preferredPreset !== 'custom') {
    const preferredRange = rangeForDatePreset(preferredPreset)
    if (filters.from === preferredRange.from && filters.to === preferredRange.to) {
      return preferredPreset
    }
  }
  for (const preset of PRESET_CHECK_ORDER) {
    const range = rangeForDatePreset(preset)
    if (filters.from === range.from && filters.to === range.to) return preset
  }
  return 'custom'
}

function RefreshIcon({ spinning }: { spinning: boolean }): ReactNode {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={spinning ? styles['spinning'] : undefined}
    >
      <path d="M13.5 8a5.5 5.5 0 1 1-1.35-3.6M13.5 2.5v2.4h-2.4" />
    </svg>
  )
}

/** The filter bar: quick range menu, day-range picker popover, model
 * menu — one row, one popover language. The row's tail link is an action,
 * not a selector: it opens the filter-free pricing overview. */
function FilterBar({
  filters,
  activePreset,
  allDatesSpan,
  projects,
  providers,
  models,
  contextMode,
  canExport,
  activeTab,
  reasonFilter,
  onReasonFilterChange,
  onChange,
  onExportError,
  onExportNotice,
  onOpenShare,
  onCacheSurvival,
  onPricingTable,
  t,
}: {
  filters: Filters
  activePreset: DatePreset
  /** Display span shown in the range picker when preset is `'all'` to avoid duplicate "全部日期" triggers. */
  allDatesSpan?: string | undefined
  projects: readonly { value: string; label: string }[]
  providers: readonly { value: string; label: string }[]
  models: readonly string[]
  contextMode: boolean
  canExport: boolean
  activeTab?: ExportKind
  reasonFilter: ContextReasonFilter
  onReasonFilterChange: (next: ContextReasonFilter) => void
  onChange: (next: Filters, presetHint?: DatePreset) => void
  onExportError: (message: string) => void
  onExportNotice: (message: string) => void
  onOpenShare: () => void
  onCacheSurvival: () => void
  onPricingTable: () => void
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const quickValue = detectDatePreset(filters, activePreset)
  return (
    <div className={styles['filters']}>
      <MenuSelect
        ariaLabel={t('filter.quickRange')}
        value={quickValue}
        options={[
          { value: '1d', label: '1d' },
          { value: 'yesterday', label: t('filter.yesterday') },
          { value: 'thisWeek', label: t('filter.thisWeek') },
          { value: '7d', label: '7d' },
          { value: 'lastWeek', label: t('filter.lastWeek') },
          { value: '30d', label: '30d' },
          { value: 'thisMonth', label: t('filter.thisMonth') },
          { value: 'lastMonth', label: t('filter.lastMonth') },
          { value: 'all', label: t('filter.allDates') },
          { value: 'custom', label: t('filter.custom') },
        ]}
        onChange={value => {
          // 'custom' is informational: it mirrors the day range and never
          // rewrites it.
          if (value === 'custom') return
          const preset = value as DatePreset
          onChange({ ...filters, ...rangeForDatePreset(preset) }, preset)
        }}
      />
      <DateRangePicker
        from={filters.from}
        to={filters.to}
        emptySummary={allDatesSpan ?? t('filter.dateRange')}
        onChange={next => onChange({ ...filters, ...next })}
        t={t}
      />
      <MenuSelect
        ariaLabel={t('filter.project')}
        grow
        value={filters.project}
        options={[{ value: '', label: t('filter.allProjects') }, ...projects]}
        onChange={project => onChange({ ...filters, project })}
      />
      <MenuSelect
        ariaLabel={t('filter.provider')}
        grow
        value={filters.provider}
        options={[{ value: '', label: t('filter.allProviders') }, ...providers]}
        onChange={provider => onChange({ ...filters, provider })}
      />
      {contextMode
        ? (
          <MenuSelect
            ariaLabel={t('filter.reason')}
            grow
            value={reasonFilter}
            options={[
              { value: '', label: t('filter.allReasons') },
              ...CONTEXT_REASON_OPTIONS.map(reason => ({
                value: reason,
                label: t(`globalContext.reasonFilter.${reason}`),
              })),
            ]}
            onChange={value => onReasonFilterChange(value as ContextReasonFilter)}
          />
        )
        : (
          <MenuSelect
            ariaLabel={t('filter.model')}
            grow
            value={filters.model}
            options={[{ value: '', label: t('filter.allModels') }, ...models.map(model => ({ value: model, label: model }))]}
            onChange={model => onChange({ ...filters, model })}
          />
        )}
      {/* The tail actions of the tool row: optional CSV export menu followed
       * by the filter-free pricing overview link. */}
      <div className={styles['tailActions']}>
        {!contextMode && canExport
          ? (
            <ExportMenu
              from={filters.from}
              to={filters.to}
              project={filters.project}
              provider={filters.provider}
              model={filters.model}
              {...(activeTab !== undefined ? { activeTab } : {})}
              onError={onExportError}
              onNotice={onExportNotice}
              onOpenShare={onOpenShare}
              t={t}
            />
          )
          : null}
        <button type="button" data-cache-survival-trigger className={styles['pricingLink']} onClick={onCacheSurvival}>
          {t('cacheOverview.entry')}
        </button>
        <button type="button" data-pricing-overview-trigger className={styles['pricingLink']} onClick={onPricingTable}>
          {t('pricing.table')}
        </button>
      </div>
    </div>
  )
}

/**
 * Render the Token Usage section content column. The `t` seat arrives from
 * the registration's `locale:` declaration and follows the active locale.
 * The session jump seats (`sessionListed` / `openSession`) come from the
 * registration's `inject:` — the session table's Ctrl+click affordance
 * reads the controller's list and opens the target session.
 * @param props - the framework-injected translate seat, the optional
 * injected jump seats, and the optional `close` the hosting surface hands
 * in (the settings panel closes itself on a jump; the main page returns
 * to the conversation). Absent `close` just skips the dismiss step.
 * @returns the section, one of loading / error / ready.
 */
export function TokenUsageSection({
  t,
  close,
  sessionListed,
  openSession,
  openPluginSettings,
  configTarget,
  variant,
  contextHealthEnabled,
  contextHealthFeature,
  pluginUpdater,
}: {
  t: TranslateNS<'token-usage'>
  /** Dismiss the hosting surface after a successful session jump. */
  close?: (() => void) | undefined
  sessionListed?: ((id: string) => boolean) | undefined
  openSession?: ((id: string) => boolean | { ok: boolean; reason?: string }) | undefined
  /** Navigate to the plugin's settings card so the user can start a historical scan. */
  openPluginSettings?: (() => void) | undefined
  /** Shared config target backing immediate provider-cost toggles. */
  configTarget?: CardFormTarget<SectionValue> | undefined
  /** Hosting surface: the settings panel (default) or the main-column page,
   * which only restyles the title step and lifts the table's height cap. */
  variant?: ('panel' | 'page') | undefined
  /** Explicit Beta Context Checkup override (defaults to `false`). */
  contextHealthEnabled?: boolean | undefined
  /** Live-subscribed Beta Context Checkup feature source injected by the client plugin entry. */
  contextHealthFeature?: ContextHealthFeatureSource | undefined
  /** Host plugin manager updater bridge for the header self-update badge. */
  pluginUpdater?: PluginUpdater | undefined
}): ReactNode {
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
  const [configWritable, setConfigWritable] = useState(() => {
    const snap = configTarget?.getSnapshot()
    return snap?.status === 'ready' && snap.writable === true
  })
  const [excludedCostProviders, setExcludedCostProviders] = useState<string[]>(() => (
    normalizeExcludedCostProviders(configTarget?.getSnapshot().value?.excludedCostProviders)
  ))
  useEffect(() => {
    if (configTarget === undefined) {
      setConfigWritable(false)
      setExcludedCostProviders([])
      return
    }
    const sync = (): void => {
      const snap = configTarget.getSnapshot()
      setConfigWritable(snap.status === 'ready' && snap.writable === true)
      setExcludedCostProviders(normalizeExcludedCostProviders(snap.value?.excludedCostProviders))
    }
    sync()
    return configTarget.subscribe(sync)
  }, [configTarget])
  const writableConfigTarget = configWritable ? configTarget : undefined
  const rootClass = variant === 'page' ? `${styles['section']} ${styles['pageVariant']}` : styles['section']
  const rootRef = useRef<HTMLDivElement>(null)
  useColorSchemeMirror(rootRef)
  const [toastText, setToastText] = useState<string | null>(null)
  const [toastSeq, setToastSeq] = useState(0)
  const showToast = useCallback((text: string) => {
    setToastSeq(previous => previous + 1)
    setToastText(text)
  }, [])
  const onToggleProviderCost = writableConfigTarget === undefined ? undefined : async (providerKey: string, includeInCost: boolean) => {
    const saved = await toggleExcludedCostProvider(writableConfigTarget, providerKey, includeInCost)
    if (!saved) showToast(t('card.excludedProviders.saveFailed'))
    return saved
  }
  const dismissToast = useCallback(() => {
    setToastText(null)
  }, [])

  const handleOpenSession = useCallback((id: string) => {
    if (!openSession) return
    const result = openSession(id)
    if (result && typeof result === 'object' && 'ok' in result) {
      if (result.ok) {
        close?.()
      } else if (result.reason === 'workspaceDeleted') {
        showToast(t('session.workspaceDeleted'))
      }
      return
    }
    if (result === true) {
      close?.()
    }
  }, [openSession, close, showToast, t])

  const initialPrefsRef = useRef<UiPrefs | null>(null)
  if (initialPrefsRef.current === null) {
    initialPrefsRef.current = loadUiPrefs()
  }
  const initialPrefs = initialPrefsRef.current

  // Entering the page restores the persisted date preset (default 1d).
  const [datePreset, setDatePreset] = useState<DatePreset>(initialPrefs.datePreset)
  const [filters, setFilters] = useState<Filters>(() => ({
    project: '',
    provider: '',
    model: '',
    ...rangeForDatePreset(initialPrefs.datePreset, initialPrefs.customRange),
  }))
  const [drillOrigin, setDrillOrigin] = useState<{ from: string; to: string; trendMode?: TrendModePref } | null>(null)
  const [trendMode, setTrendModeState] = useState<TrendModePref>(initialPrefs.trendMode)
  const trendModeRef = useRef<TrendModePref>(trendMode)
  trendModeRef.current = trendMode
  const setTrendMode = useCallback((next: TrendModePref) => {
    setTrendModeState(next)
    updateUiPrefs({ trendMode: next })
    if (next === 'heatmap') {
      setDrillOrigin(origin => (
        origin !== null && origin.from === filters.from && origin.to === filters.to ? null : origin
      ))
    }
  }, [filters.from, filters.to])
  const filtersRef = useRef(filters)
  filtersRef.current = filters
  const datePresetRef = useRef(datePreset)
  datePresetRef.current = datePreset
  const handleFilterChange = useCallback((next: Filters, presetHint?: DatePreset) => {
    const prev = filtersRef.current
    const dateChanged = next.from !== prev.from || next.to !== prev.to
    setFilters(next)
    // Pure project / provider / model changes never alter the date range: keep
    // any active single-day drill origin and the persisted datePreset intact
    // (including across midnight and on overlapping boundaries like Sundays).
    if (!dateChanged && presetHint === undefined) return
    setDrillOrigin(null)
    const effectiveHint = presetHint !== undefined
      ? presetHint
      : (next.from === prev.from && next.to === prev.to ? datePresetRef.current : undefined)
    const nextPreset = detectDatePreset(next, effectiveHint)
    setDatePreset(nextPreset)
    updateUiPrefs(
      nextPreset === 'custom'
        ? { datePreset: 'custom', customRange: { from: next.from, to: next.to } }
        : { datePreset: nextPreset, customRange: undefined },
    )
  }, [])
  const handleDrillDay = useCallback((day: string) => {
    const originMode = trendModeRef.current
    if (originMode === 'heatmap') {
      setTrendModeState('interval')
    }
    setFilters(previous => {
      if (previous.from === day && previous.to === day) {
        if (originMode === 'heatmap') {
          setDrillOrigin({ from: previous.from, to: previous.to, trendMode: 'heatmap' })
        }
        return previous
      }
      setDrillOrigin({ from: previous.from, to: previous.to, trendMode: originMode })
      return { ...previous, from: day, to: day }
    })
  }, [])
  const handleExitDrill = useCallback(() => {
    setDrillOrigin(origin => {
      if (origin !== null) {
        setFilters(previous => ({ ...previous, from: origin.from, to: origin.to }))
        if (origin.trendMode === 'heatmap') {
          setTrendModeState('heatmap')
        }
      }
      return null
    })
  }, [])
  const [contextReason, setContextReason] = useState<ContextReasonFilter>('')
  // The detail-table block's mode and sorts: pure presentation state
  // restored from UI preferences (never refetches on switch).
  const [detailMode, setDetailModeState] = useState<DetailMode>(initialPrefs.detailMode)
  const setDetailMode = useCallback((next: DetailMode) => {
    setDetailModeState(next)
    updateUiPrefs({ detailMode: next })
  }, [])
  const [pageView, setPageViewState] = useState<PageView>(initialPrefs.pageView)
  const setPageView = useCallback((next: PageView) => {
    setPageViewState(next)
    updateUiPrefs({ pageView: next })
  }, [])
  const [projectSort, setProjectSortState] = useState<RowSort>(initialPrefs.projectSort)
  const setProjectSort = useCallback((next: RowSort) => {
    setProjectSortState(next)
    if (next === 'tokens' || next === 'cost') updateUiPrefs({ projectSort: next })
  }, [])
  const [modelSort, setModelSortState] = useState<RowSort>(initialPrefs.modelSort)
  const setModelSort = useCallback((next: RowSort) => {
    setModelSortState(next)
    if (next === 'tokens' || next === 'cost') updateUiPrefs({ modelSort: next })
  }, [])
  // The models' performance view — a content switch next to the sort
  // control (shared by the page card and the panel tab, like the sorts).
  const [modelPerfView, setModelPerfViewState] = useState(initialPrefs.modelPerfView)
  const setModelPerfView = useCallback((next: boolean) => {
    setModelPerfViewState(next)
    updateUiPrefs({ modelPerfView: next })
  }, [])
  // The performance view's speed metric (total = first-token wait included,
  // decode = pure post-TTFT speed). Defaults to total; persisted with the prefs.
  const [modelPerfSpeedMode, setModelPerfSpeedModeState] = useState<ModelPerfSpeedMode>(initialPrefs.modelPerfSpeedMode)
  const setModelPerfSpeedMode = useCallback((next: ModelPerfSpeedMode) => {
    setModelPerfSpeedModeState(next)
    updateUiPrefs({ modelPerfSpeedMode: next })
  }, [])
  const [providerSort, setProviderSortState] = useState<RowSort>(initialPrefs.providerSort)
  const setProviderSort = useCallback((next: RowSort) => {
    setProviderSortState(next)
    if (next === 'tokens' || next === 'cost') updateUiPrefs({ providerSort: next })
  }, [])
  const [sessionSort, setSessionSortState] = useState<RowSort>(initialPrefs.sessionSort)
  const setSessionSort = useCallback((next: RowSort) => {
    setSessionSortState(next)
    updateUiPrefs({ sessionSort: next })
  }, [])
  const [sessionOnlyAbnormal, setSessionOnlyAbnormal] = useState(false)
  // Ctrl+click on a model row toggles the model filter to just that model
  // (a single pick — clicking the filtered model again clears it).
  const handleToggleModel = useCallback((model: string) => {
    setFilters(previous => ({ ...previous, model: previous.model === model ? '' : model }))
  }, [])
  // Ctrl+click or row action button on a provider row toggles the provider filter.
  const handleToggleProvider = useCallback((provider: string) => {
    setFilters(previous => ({ ...previous, provider: previous.provider === provider ? '' : provider }))
  }, [])
  // The overhead pill's destination: the page scrolls to (and flashes) the
  // dashboard's overhead card; the panel switches to the overhead tab.
  const overheadCardRef = useRef<HTMLDivElement | null>(null)
  const [overheadFlash, setOverheadFlash] = useState(false)
  const flashTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => {
    window.clearTimeout(flashTimer.current)
  }, [])
  const activateOverhead = useCallback(() => {
    if (variant === 'page') {
      overheadCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      setOverheadFlash(true)
      window.clearTimeout(flashTimer.current)
      flashTimer.current = window.setTimeout(() => setOverheadFlash(false), 1200)
    } else {
      setDetailMode('aux')
    }
  }, [variant])
  const handleOpenPluginSettings = useCallback(() => {
    if (openPluginSettings !== undefined) {
      openPluginSettings()
      if (variant !== 'page') close?.()
      return
    }
    showToast(t('globalContext.goScanHint'))
  }, [openPluginSettings, variant, close, showToast, t])
  const openPluginSettingsAction = openPluginSettings === undefined ? undefined : handleOpenPluginSettings
  const [models, setModels] = useState<string[]>([])
  const [projects, setProjects] = useState<{ value: string; label: string }[]>([])
  const [providers, setProviders] = useState<{ value: string; label: string }[]>([])
  // The model (plus optional provider tab) whose pricing dialog is open.
  // Refetched summaries keep the dialog's rules in sync with the latest pricing.
  const [detailTarget, setDetailTarget] = useState<{ model: string; providerId?: string } | null>(null)
  const handleOpenModelPricing = useCallback((model: string, providerId?: string) => {
    setDetailTarget(providerId !== undefined ? { model, providerId } : { model })
  }, [])
  // The pricing-overview dialog (opened by the filter row's tail link).
  // `usedSnapshot` is taken at open time: the modal's backdrop covers the
  // filter row, so the filters cannot change while it is open and the
  // snapshot stays stable for the whole dialog session. The link renders
  // only in the ready branch, so the summary is always at hand here.
  const [pricingTableOpen, setPricingTableOpen] = useState(false)
  const [cacheSurvivalOpen, setCacheSurvivalOpen] = useState(false)
  const [usedSnapshot, setUsedSnapshot] = useState<ReadonlySet<string>>(() => new Set())
  const [actualUsageSnapshot, setActualUsageSnapshot] = useState<ActualUsageSnapshot | undefined>(undefined)
  const annualWindow = useMemo(
    () => (variant === 'page' ? resolveAnnualWindow() : { active: false, year: null, preview: false }),
    [variant],
  )
  const annualYear = annualWindow.active ? annualWindow.year : null
  const [shareModalOpen, setShareModalOpen] = useState(false)
  const [annualModalOpen, setAnnualModalOpen] = useState(false)
  const [annualIncludeExcluded, setAnnualIncludeExcluded] = useState(false)
  const [annualPayload, setAnnualPayload] = useState<AnnualReportPayload | null>(null)
  const [annualLoading, setAnnualLoading] = useState(false)
  const [annualError, setAnnualError] = useState<string | null>(null)
  const [annualRetryToken, setAnnualRetryToken] = useState(0)
  const [annualUnseen, setAnnualUnseen] = useState<boolean>(() => (
    annualYear !== null ? !isAnnualReportSeen(annualYear) : false
  ))
  const [retryToken, setRetryToken] = useState(0)
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const activeFetchId = useRef(0)
  const lastSummary = useRef<WholeStatsView | null>(null)
  const retry = useCallback(() => { setRetryToken(previous => previous + 1) }, [])
  const handleManualRefresh = useCallback(() => {
    if (drillOrigin === null && datePreset !== 'all' && datePreset !== 'custom') {
      const fresh = rangeForDatePreset(datePreset)
      setFilters(previous => (
        previous.from === fresh.from && previous.to === fresh.to
          ? previous
          : { ...previous, from: fresh.from, to: fresh.to }
      ))
    }
    setRetryToken(previous => previous + 1)
  }, [drillOrigin, datePreset])
  usePricingAssociationRefresh(retry)

  useEffect(() => {
    if (effectiveContextHealthEnabled) return
    if (pageView === 'context') setPageViewState('usage')
    if (contextReason !== '') setContextReason('')
    if (sessionOnlyAbnormal) setSessionOnlyAbnormal(false)
    if (sessionSort === 'loss') setSessionSortState('cost')
  }, [effectiveContextHealthEnabled, pageView, contextReason, sessionOnlyAbnormal, sessionSort])

  const showContextPage = effectiveContextHealthEnabled && variant === 'page' && pageView === 'context'
  const showQuotaPage = variant === 'page' && pageView === 'quota'
  // Context Analysis evaluates whole sessions (including mid-session model
  // switches), so it intentionally omits any model filter from the stats query.
  const activePreset = detectDatePreset(filters, datePreset)
  const isDateDrilled = drillOrigin !== null && (drillOrigin.from !== filters.from || drillOrigin.to !== filters.to)
  const compareMode = !isDateDrilled ? compareModeForPreset(activePreset) : undefined
  const request = buildWholeRequest(filters, !showContextPage, compareMode)
  const lastValidRequestRef = useRef<WholeStatsRequest>(request ?? { intent: 'whole' })
  if (request !== null) lastValidRequestRef.current = request
  const activeRequest = request ?? lastValidRequestRef.current
  const activeQueryKey = statsQueryUrl(activeRequest)
  // Cache settled responses across Usage <-> Context Health tab switches only
  // while the user's filter selection, refresh generation, and feature toggle
  // remain unchanged (Context Health omits `model` to evaluate whole sessions).
  const filterCacheKey = JSON.stringify([filters.from, filters.to, compareMode ?? '', filters.project, filters.provider, filters.model])
  const queryCacheRef = useRef<{
    filterKey: string
    retryToken: number
    healthEnabled: boolean
    entries: Map<string, { summary: WholeStatsView; updatedAt: number; fetchedForContext: boolean }>
  }>({ filterKey: filterCacheKey, retryToken, healthEnabled: effectiveContextHealthEnabled, entries: new Map() })
  if (queryCacheRef.current.filterKey !== filterCacheKey
    || queryCacheRef.current.retryToken !== retryToken
    || queryCacheRef.current.healthEnabled !== effectiveContextHealthEnabled) {
    queryCacheRef.current = {
      filterKey: filterCacheKey,
      retryToken,
      healthEnabled: effectiveContextHealthEnabled,
      entries: new Map(),
    }
  }
  const [state] = useAsyncResource<WholeStatsView>(
    async signal => {
      const cached = queryCacheRef.current.entries.get(activeQueryKey)
      const cacheHasNeededOverview = !showContextPage
        || !effectiveContextHealthEnabled
        || cached?.summary.contextHealthOverview !== undefined
        || cached?.fetchedForContext === true
      if (cached !== undefined && cacheHasNeededOverview) {
        setLastUpdatedAt(cached.updatedAt)
        setRefreshing(false)
        return cached.summary
      }
      const fetchId = ++activeFetchId.current
      setRefreshing(true)
      try {
        const summary = await fetchStats(activeRequest, { signal })
        if (!signal.aborted && activeFetchId.current === fetchId) {
          const updatedAt = Date.now()
          const cache = queryCacheRef.current.entries
          if (cache.has(activeQueryKey)) cache.delete(activeQueryKey)
          cache.set(activeQueryKey, { summary, updatedAt, fetchedForContext: showContextPage })
          while (cache.size > 4) {
            const oldestKey = cache.keys().next().value
            if (oldestKey === undefined) break
            cache.delete(oldestKey)
          }
          setLastUpdatedAt(updatedAt)
        }
        return summary
      } finally {
        if (!signal.aborted && activeFetchId.current === fetchId) {
          setRefreshing(false)
        }
      }
    },
    [activeQueryKey, retryToken, effectiveContextHealthEnabled],
    { silentAfterFirst: true, retryToken, scopeKey: activeQueryKey },
  )

  useEffect(() => {
    if (variant !== 'page' || annualYear === null) {
      setAnnualPayload(null)
      setAnnualLoading(false)
      setAnnualError(null)
      return
    }
    const controller = new AbortController()
    setAnnualLoading(true)
    setAnnualError(null)
    void fetchAnnualReport(
      { year: annualYear, includeExcluded: annualIncludeExcluded },
      { signal: controller.signal },
    )
      .then(payload => {
        if (controller.signal.aborted) return
        setAnnualPayload(payload)
        setAnnualError(null)
      })
      .catch(error => {
        if (controller.signal.aborted) return
        setAnnualError(error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        if (!controller.signal.aborted) setAnnualLoading(false)
      })
    return () => { controller.abort() }
  }, [variant, annualYear, annualIncludeExcluded, annualRetryToken, retryToken])

  const handleOpenAnnualReport = useCallback(() => {
    if (annualYear === null) return
    markAnnualReportSeen(annualYear)
    setAnnualUnseen(false)
    setAnnualModalOpen(true)
  }, [annualYear])

  const handleCloseAnnualReport = useCallback(() => {
    setAnnualModalOpen(false)
    setAnnualIncludeExcluded(false)
  }, [])

  const handleRetryAnnualReport = useCallback(() => {
    setAnnualRetryToken(previous => previous + 1)
  }, [])

  // While every model is shown, keep the option list from collapsing to
  // the filtered selection. The side effect runs when the ready-state
  // summary lands, not on every render.
  useEffect(() => {
    if (state.status !== 'ready') return
    if (filters.model !== '') return
    const next = state.value.byModel.map(row => row.model)
    if (next.length === models.length && next.every((m, i) => m === models[i])) return
    setModels(next)
  }, [state, filters.model, models])

  // Keep provider selector options stable while one provider is selected.
  // Prefer the server's pre-provider-filter `availableProviders` list when
  // available; fall back to `byProvider` when unfiltered on older hosts.
  useEffect(() => {
    if (state.status !== 'ready') return
    const { availableProviders, byProvider, providerNames } = state.value
    let next: { value: string; label: string }[]
    if (availableProviders !== undefined) {
      next = availableProviders.map(item => ({
        value: item.id,
        label: item.id === MISSING_PROVIDER_KEY
          ? t('byProvider.unattributed')
          : localizedProviderLabel(item.id, item.name ?? providerNames?.[item.id], t),
      }))
    } else if (filters.provider === '') {
      const sorted = [...(byProvider ?? [])].sort((left, right) =>
        (left.provider === '' ? 1 : 0) - (right.provider === '' ? 1 : 0)
          || (right.totals.inputTokens + right.totals.outputTokens + right.totals.cacheReadTokens + right.totals.cacheWriteTokens)
            - (left.totals.inputTokens + left.totals.outputTokens + left.totals.cacheReadTokens + left.totals.cacheWriteTokens)
          || right.totals.requests - left.totals.requests
          || left.provider.localeCompare(right.provider))
      next = sorted.map(row => ({
        value: row.provider === '' ? MISSING_PROVIDER_KEY : row.provider,
        label: row.provider === ''
          ? t('byProvider.unattributed')
          : localizedProviderLabel(row.provider, providerNames?.[row.provider], t),
      }))
    } else {
      return
    }
    if (next.length === providers.length
      && next.every((item, i) => item.value === providers[i]?.value && item.label === providers[i]?.label)) return
    setProviders(next)
  }, [state, filters.provider, providers, t])

  // Keep project selector options stable while one project is selected.
  useEffect(() => {
    if (state.status !== 'ready') return
    if (filters.project !== '') return
    const rows = state.value.projectRows ?? projectRowsOf(state.value.sessionRows ?? [])
    const next = rows.map(row => ({
      value: row.name === '' ? UNTITLED_PROJECT_KEY : row.name,
      label: row.name === '' ? t('session.untitledDir') : row.name,
    }))
    if (next.length === projects.length
      && next.every((item, i) => item.value === projects[i]?.value && item.label === projects[i]?.label)) return
    setProjects(next)
  }, [state, filters.project, projects, t])

  if (state.status === 'ready') lastSummary.current = state.value
  const retainedView = lastSummary.current !== null ? currencyViewOf(lastSummary.current) : { symbol: '￥' as const, rate: 1 }
  const pricingOverview = pricingTableOpen ? <PricingOverviewDialog usedModels={usedSnapshot} view={retainedView}
    actualUsage={actualUsageSnapshot} onClose={() => setPricingTableOpen(false)} t={t} /> : null
  const cacheSurvivalDialog = cacheSurvivalOpen
    ? <CacheSurvivalDialog onClose={() => setCacheSurvivalOpen(false)} t={t} />
    : null
  const pageHeader = variant === 'page'
    ? (
      <div className={styles['pageHeaderRow']}>
        <div className={styles['pageViewTabs']} role="tablist" aria-label={t('page.viewSwitch.label')}>
          <button
            type="button"
            role="tab"
            aria-selected={pageView === 'usage'}
            className={pageView === 'usage' ? `${styles['pageViewTab']} ${styles['pageViewTabActive']}` : styles['pageViewTab']}
            onClick={() => setPageView('usage')}
          >
            {t('nav.label')}
          </button>
          {effectiveContextHealthEnabled && (
            <button
              type="button"
              role="tab"
              aria-selected={pageView === 'context'}
              className={pageView === 'context' ? `${styles['pageViewTab']} ${styles['pageViewTabActive']}` : styles['pageViewTab']}
              onClick={() => setPageView('context')}
            >
              {t('page.view.context')}
            </button>
          )}
          <button
            type="button"
            role="tab"
            aria-selected={pageView === 'quota'}
            className={pageView === 'quota' ? `${styles['pageViewTab']} ${styles['pageViewTabActive']}` : styles['pageViewTab']}
            onClick={() => setPageView('quota')}
          >
            {t('page.view.quota')}
          </button>
        </div>
        {(pluginUpdater !== undefined || (annualYear !== null && annualPayload !== null && annualPayload.hasData)) && (
          <div className={styles['pageHeaderActions']}>
            {pluginUpdater !== undefined && <UpdateBadge t={t} updater={pluginUpdater} />}
            {annualYear !== null && annualPayload !== null && annualPayload.hasData && (
              <AnnualReportButton
                year={annualYear}
                label={t('annual.entry.label', { year: String(annualYear) })}
                tooltip={t('annual.entry.tooltip', { year: String(annualYear) })}
                unseen={annualUnseen}
                loading={annualLoading}
                onClick={handleOpenAnnualReport}
              />
            )}
          </div>
        )}
      </div>
    )
    : pluginUpdater !== undefined
      ? (
        <div className={styles['head']}>
          <h2 className={styles['title']}>{t('nav.label')}</h2>
          <UpdateBadge t={t} updater={pluginUpdater} />
        </div>
      )
      : <h2 className={styles['title']}>{t('nav.label')}</h2>

  const annualModal = variant === 'page' && annualModalOpen && annualYear !== null
    ? (
      <AnnualReportModal
        year={annualYear}
        payload={annualPayload}
        loading={annualLoading && annualPayload === null}
        refreshing={annualLoading && annualPayload !== null}
        includeExcluded={annualIncludeExcluded}
        onToggleIncludeExcluded={setAnnualIncludeExcluded}
        error={annualPayload === null ? annualError : null}
        onRetry={handleRetryAnnualReport}
        onClose={handleCloseAnnualReport}
        t={t}
      />
    )
    : null

  const toastNode = toastText !== null
    ? (
      <Toast
        key={toastSeq}
        text={toastText}
        icon={<IconWarningOutlineRegular />}
        onDone={dismissToast}
      />
    )
    : null

  if (showQuotaPage) {
    return (
      <div ref={rootRef} className={rootClass}>
        <PricingAssociationProvider resolutions={lastSummary.current?.modelResolutions} feedVersion={lastSummary.current?.feedVersion} view={retainedView} t={t}>
          {pricingOverview}
          {cacheSurvivalDialog}
          {pageHeader}
          <GlobalQuotaPanel
            openPluginSettings={openPluginSettingsAction}
            excludedCostProviders={excludedCostProviders}
            onToggleProviderCosts={writableConfigTarget === undefined ? undefined : (providerKeys, includeInCost) => (
              toggleExcludedCostProviders(writableConfigTarget, providerKeys, includeInCost)
            )}
            t={t}
          />
          {annualModal}
          {toastNode}
        </PricingAssociationProvider>
      </div>
    )
  }

  if (state.status === 'loading') {
    return (
      <div ref={rootRef} className={rootClass}>
        <PricingAssociationProvider resolutions={lastSummary.current?.modelResolutions} feedVersion={lastSummary.current?.feedVersion} view={retainedView} t={t}>
          {pricingOverview}
          {cacheSurvivalDialog}
          {pageHeader}
          <p className={styles['muted']}>{t('loading')}</p>
          {annualModal}
          {toastNode}
        </PricingAssociationProvider>
      </div>
    )
  }
  if (state.status === 'error') {
    return (
      <div ref={rootRef} className={rootClass}>
        <PricingAssociationProvider resolutions={lastSummary.current?.modelResolutions} feedVersion={lastSummary.current?.feedVersion} view={retainedView} t={t}>
          {pricingOverview}
          {cacheSurvivalDialog}
          {variant === 'page'
            ? (
              <>
                {pageHeader}
                <div className={styles['head']}>
                  <p className={styles['error']}>{t('loadFailed', { message: state.message })}</p>
                  <button type="button" className={styles['button']} onClick={retry}>{t('retry')}</button>
                </div>
              </>
            )
            : (
              <>
                <div className={styles['head']}>
                  <h2 className={styles['title']}>{t('nav.label')}</h2>
                  <button type="button" className={styles['button']} onClick={retry}>{t('retry')}</button>
                </div>
                <p className={styles['error']}>{t('loadFailed', { message: state.message })}</p>
              </>
            )}
          {annualModal}
          {toastNode}
        </PricingAssociationProvider>
      </div>
    )
  }

  const { total } = state.value
  const view = currencyViewOf(state.value)
  // New hosts aggregate before the session top-N cut. Older payloads retain
  // the former client-side fold as a compatibility fallback only.
  const projectRows = state.value.projectRows ?? projectRowsOf(state.value.sessionRows ?? [])
  // Total auxiliary (bypass) calls — completed requests plus recorded
  // failures (e.g. CONTENT_REFUSED): the runtime-overhead tab is part of the
  // detail switch whenever any dimension has rows (or overhead calls exist),
  // and the tab content renders its own empty hint when this stays 0 (or an
  // older host payload carries no auxiliary layer at all).
  const auxRequests = state.value.aux !== undefined ? auxCallCount(state.value.aux.total) : 0
  const webCalls = state.value.web?.calls ?? 0
  // Merge daily peak slots across models actually used in the active window so
  // single-day 24h charts highlight peak hours only for peak-priced workloads.
  // Prefer server-resolved `activePeakSlots` (provider + model override aware);
  // fall back to client-side pricing table lookup only for older host payloads.
  const activePeakSlots: DailySlot[] = []
  if (state.value.costState === 'ready') {
    if (state.value.activePeakSlots !== undefined) {
      activePeakSlots.push(...state.value.activePeakSlots)
    } else {
      const nowMs = Date.now()
      for (const row of state.value.byModel) {
        if (row.allCostExcluded === true) continue
        const rules = state.value.pricing[row.model]
        if (rules === undefined) continue
        const schedule = activePeakScheduleOf(row.model, rules, nowMs)
        if (schedule !== undefined) activePeakSlots.push(...schedule.slots)
      }
    }
  }
  return (
    <div ref={rootRef} className={rootClass}>
    <PricingAssociationProvider resolutions={state.value.modelResolutions} feedVersion={state.value.feedVersion} view={view} t={t}>
      {pricingOverview}
      {cacheSurvivalDialog}
      {pageHeader}
      <div className={styles['metaRow']}>
        <p className={styles['muted']}>{t('dataDir', { path: state.value.dataDir })}</p>
        <div className={styles['metaActions']}>
          {lastUpdatedAt !== null && (
            <span className={styles['updated']}>
              {t('stats.updatedAt', { time: formatQuotaClock(lastUpdatedAt) })}
            </span>
          )}
          <button
            type="button"
            className={styles['refreshBtn']}
            disabled={refreshing}
            aria-label={refreshing ? t('stats.refreshing') : t('stats.refresh')}
            onClick={handleManualRefresh}
          >
            <RefreshIcon spinning={refreshing} />
            <span>{refreshing ? t('stats.refreshing') : t('stats.refresh')}</span>
          </button>
        </div>
      </div>
      <FilterBar
        filters={filters}
        activePreset={datePreset}
        allDatesSpan={(() => {
          const days = state.value.byDay
          if (days.length === 0) return undefined
          const first = days[0]!.day
          const last = days[days.length - 1]!.day
          return first === last ? first : `${first} ${t('filter.separator')} ${last}`
        })()}
        projects={projects}
        providers={providers}
        models={models}
        contextMode={showContextPage}
        canExport={total.requests > 0 || (total.failures ?? 0) > 0}
        {...(variant !== 'page' && detailMode !== 'aux' ? { activeTab: detailMode } : {})}
        reasonFilter={contextReason}
        onReasonFilterChange={setContextReason}
        onChange={handleFilterChange}
        onExportError={showToast}
        onExportNotice={showToast}
        onOpenShare={() => setShareModalOpen(true)}
        onCacheSurvival={() => setCacheSurvivalOpen(true)}
        onPricingTable={() => {
          setUsedSnapshot(new Set(state.value.byModel.map(row => row.model)))
          const totals = state.value.total
          const hasTokens = totals.inputTokens + totals.cacheReadTokens + totals.outputTokens + totals.cacheWriteTokens > 0
          const rangeText = filters.from !== '' && filters.to !== ''
            ? (filters.from === filters.to ? filters.from : `${filters.from} ~ ${filters.to}`)
            : t('filter.allDates')
          const parts = [rangeText]
          if (filters.model !== '') parts.push(filters.model)
          else if (filters.provider !== '') {
            parts.push(filters.provider === MISSING_PROVIDER_KEY ? t('byProvider.unattributed') : filters.provider)
          }
          setActualUsageSnapshot(hasTokens
            ? {
              inputTokens: totals.inputTokens,
              cacheReadTokens: totals.cacheReadTokens,
              outputTokens: totals.outputTokens,
              cacheWriteTokens: totals.cacheWriteTokens,
              ...(costsAvailable(state.value.costState) ? { actualCost: state.value.totalCost } : {}),
              rangeLabel: parts.join(' · '),
            }
            : undefined)
          setPricingTableOpen(true)
        }}
        t={t}
      />
      {showContextPage
        ? (
          <section className={styles['contextPagePanel']} data-page-view="context">
            <GlobalContextHealthPanel
              fullPage
              reasonFilter={contextReason}
              onReasonFilterChange={setContextReason}
              overview={state.value.contextHealthOverview}
              t={t}
              {...sessionListed !== undefined && openSession !== undefined
                ? { sessionListed, onSessionOpen: handleOpenSession }
                : {}}
              onOpenPluginSettings={handleOpenPluginSettings}
            />
          </section>
        )
        : total.requests === 0 && (total.failures ?? 0) === 0
        ? (
          // One hint covers both an empty log and an empty filtered window:
          // the page opens on today (1d), so the two are indistinguishable
          // from the filtered response alone. The pricing block follows the
          // filter selection, so an empty selection renders none of it.
          <>
            {state.value.budget !== undefined
              ? <BudgetBar budget={state.value.budget} onOpenSettings={openPluginSettingsAction} t={t} />
              : null}
            <p className={styles['empty']}>
              {t('empty')}
            </p>
          </>
        )
        : (
          <>
            <OverviewBoard
              total={total}
              totalCost={state.value.totalCost}
              excludedCost={state.value.excludedCost}
              excludedProviderCount={state.value.excludedProviderCount}
              bucketCosts={state.value.bucketCosts}
              peakBreakdown={state.value.peakBreakdown}
              cacheSavedCost={state.value.cacheSavedCost}
              {...(activePeakSlots.length > 0 ? { peakSlots: activePeakSlots } : {})}
              costState={state.value.costState}
              pricingUnavailableReason={state.value.pricingUnavailableReason}
              associationStorageError={state.value.associationStorageError}
              customPricingStorageError={state.value.customPricingStorageError}
              cloudCoveredCustomPrices={state.value.cloudCoveredCustomPrices}
              aux={state.value.aux}
              byDay={state.value.byDay}
              byHour={state.value.byHour}
              heatmapDays={state.value.heatmapDays}
              heatmapEndDay={state.value.heatmapEndDay}
              periodComparison={state.value.periodComparison}
              trendMode={trendMode}
              onTrendModeChange={setTrendMode}
              from={filters.from}
              to={filters.to}
              onOverheadActivate={activateOverhead}
              onDrillDay={handleDrillDay}
              canExitDrill={drillOrigin !== null}
              onExitDrill={handleExitDrill}
              {...variant === 'page' ? {} : { compact: true }}
              view={view}
              budget={state.value.budget}
              onOpenSettings={openPluginSettingsAction}
              t={t}
            />
            {variant === 'page'
              ? (
                // The main page's dashboard: the five cards, no dimension
                // switch — everything is on show at once.
                <DashboardCards
                  projectRows={projectRows}
                  modelRows={state.value.byModel}
                  sessionRows={state.value.sessionRows ?? []}
                  projectSort={projectSort}
                  onProjectSortChange={setProjectSort}
                  modelSort={modelSort}
                  onModelSortChange={setModelSort}
                  modelPerfView={modelPerfView}
                  onModelPerfToggle={setModelPerfView}
                  modelPerfSpeedMode={modelPerfSpeedMode}
                  onModelPerfSpeedModeChange={setModelPerfSpeedMode}
                  providerRows={state.value.byProvider ?? []}
                  providerNames={state.value.providerNames}
                  providerCostMultipliers={state.value.providerCostMultipliers}
                  selectedProvider={filters.provider}
                  onToggleProvider={handleToggleProvider}
                  providerSort={providerSort}
                  onProviderSortChange={setProviderSort}
                  modelResolutions={state.value.modelResolutions}
                  sessionSort={sessionSort}
                  onSessionSortChange={setSessionSort}
                  sessionOnlyAbnormal={sessionOnlyAbnormal}
                  onSessionOnlyAbnormalChange={setSessionOnlyAbnormal}
                  contextHealthEnabled={effectiveContextHealthEnabled}
                  aux={state.value.aux}
                  web={state.value.web}
                  activity={state.value.activity}
                  pricing={state.value.pricing}
                  pricingModels={state.value.pricingModels}
                  costState={state.value.costState}
                  view={view}
                  t={t}
                  {...sessionListed !== undefined && openSession !== undefined
                    ? { sessionListed, onSessionOpen: handleOpenSession }
                    : {}}
                  onToggleModel={handleToggleModel}
                  onModelName={handleOpenModelPricing}
                  unpricedModels={state.value.unpricedModels}
                  onToggleProviderCost={onToggleProviderCost}
                  onOpenSettings={openPluginSettingsAction}
                  overheadCardRef={overheadCardRef}
                  overheadFlash={overheadFlash}
                />
              )
              : state.value.byModel.length > 0 || (state.value.sessionRows?.length ?? 0) > 0 || auxRequests > 0 || webCalls > 0
              ? (
                <section className={`${surface['surface']} ${styles['detailPanel']}`}>
                  <div className={styles['detailToolbar']}>
                    <div className={styles['segmented']} role="group" aria-label={t('detail.switch.label')}>
                      {DETAIL_MODES.map(mode => (
                        <button
                          key={mode}
                          type="button"
                          className={detailMode === mode ? `${styles['segBtn']} ${styles['segActive']}` : styles['segBtn']}
                          aria-pressed={detailMode === mode}
                          onClick={() => setDetailMode(mode)}
                        >
                          {t(detailLabelOf(mode))}
                        </button>
                      ))}
                    </div>
                    {detailMode !== 'aux' && (
                      <div className={styles['sortRow']}>
                        {detailMode === 'model' && modelPerfView
                          ? (
                            <>
                              <PerfSpeedControl compact value={modelPerfSpeedMode} onChange={setModelPerfSpeedMode} t={t} />
                              <PerfSpeedHint t={t} />
                            </>
                          )
                          : (
                            <RowSortControl
                              compact
                              value={detailMode === 'project' ? projectSort : detailMode === 'model' ? modelSort : detailMode === 'provider' ? providerSort : sessionSort}
                              options={detailMode === 'project' ? PROJECT_SORT : detailMode === 'model' ? MODEL_SORT : detailMode === 'provider' ? PROVIDER_SORT : SESSION_SORT}
                              onChange={detailMode === 'project' ? setProjectSort : detailMode === 'model' ? setModelSort : detailMode === 'provider' ? setProviderSort : setSessionSort}
                              ariaLabel={t(detailLabelOf(detailMode))}
                              t={t}
                            />
                          )}
                        {detailMode === 'model' && <PerfToggle compact pressed={modelPerfView} onToggle={setModelPerfView} t={t} />}
                        {detailMode === 'provider' && openPluginSettingsAction !== undefined && (
                          <button type="button" className={styles['allSettingsBtn']} onClick={openPluginSettingsAction}>
                            {t('providerCost.allSettings')}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                  <div className={styles['detailBody']}>
                    {detailMode === 'aux'
                      ? <OverheadRows aux={state.value.aux} web={state.value.web} costState={state.value.costState} view={view} t={t} />
                      : <UsageRows
                          key={detailMode}
                          kind={detailMode}
                          projectRows={projectRows}
                          modelRows={state.value.byModel}
                          sessionRows={state.value.sessionRows ?? []}
                          providerRows={state.value.byProvider ?? []}
                          providerNames={state.value.providerNames}
                          providerCostMultipliers={state.value.providerCostMultipliers}
                          selectedProvider={filters.provider}
                          onToggleProvider={handleToggleProvider}
                          modelResolutions={state.value.modelResolutions}
                          sort={detailMode === 'project' ? projectSort : detailMode === 'model' ? modelSort : detailMode === 'provider' ? providerSort : sessionSort}
                          perfView={detailMode === 'model' && modelPerfView}
                          perfSpeedMode={modelPerfSpeedMode}
                          pricing={state.value.pricing}
                          pricingModels={state.value.pricingModels}
                          costState={state.value.costState}
                          view={view}
                          t={t}
                          onToggleModel={handleToggleModel}
                          onModelName={handleOpenModelPricing}
                          unpricedModels={state.value.unpricedModels}
                          onToggleProviderCost={onToggleProviderCost}
                          {...sessionListed !== undefined && openSession !== undefined
                            ? { sessionListed, onSessionOpen: handleOpenSession }
                            : {}}
                        />}
                  </div>
                </section>
              )
              : null}
            {(() => {
              if (detailTarget === null) return null
              const detailMeta = state.value.pricingModels?.[detailTarget.model]
              const detailRules = state.value.pricing[detailTarget.model] ?? detailMeta?.rules
              if (detailRules === undefined) return null
              return (
                <PricingDialog
                  model={detailTarget.model}
                  rules={detailRules}
                  providerOnly={detailMeta?.providerOnly}
                  providerEntries={detailMeta?.providers}
                  providers={state.value.pricingProviders}
                  initialProviderId={detailTarget.providerId}
                  view={view}
                  onClose={() => setDetailTarget(null)}
                  t={t}
                />
              )
            })()}
          </>
        )}
      {shareModalOpen && (
        <BillShareModal
          initialFrom={filters.from}
          initialTo={filters.to}
          project={filters.project}
          provider={filters.provider}
          model={filters.model}
          projectLabel={projects.find(item => item.value === filters.project)?.label}
          providerLabel={providers.find(item => item.value === filters.provider)?.label}
          view={view}
          onClose={() => setShareModalOpen(false)}
          t={t}
        />
      )}
      {annualModal}
      {toastNode}
    </PricingAssociationProvider>
    </div>
  )
}
