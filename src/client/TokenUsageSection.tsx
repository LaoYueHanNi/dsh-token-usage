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

import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { IconWarningOutlineRegular, Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import type { DailySlot, ExportKind, UsageSummary } from '../wire.ts'
import { activePeakScheduleOf, STATS_PATH } from '../wire.ts'
import { useAsyncResource } from './async-resource.ts'
import { normalizeExcludedCostProviders } from '../wire.ts'
import {
  toggleExcludedCostProvider,
  toggleExcludedCostProviders,
  type CardFormTarget,
  type ContextHealthFeatureSource,
  type SectionValue,
} from './card-form.ts'
import { DateRangePicker } from './DateRangePicker.tsx'
import { shiftedDayKey } from './day.ts'
import { ExportMenu } from './ExportMenu.tsx'
import { auxCallCount, currencyViewOf } from './format.ts'
import { BudgetBar } from './BudgetBar.tsx'
import { MenuSelect } from './MenuSelect.tsx'
import { DashboardCards } from './DashboardCards.tsx'
import { GlobalContextHealthPanel, type ContextReasonFilter } from './GlobalContextHealthPanel.tsx'
import { GlobalQuotaPanel } from './GlobalQuotaPanel.tsx'
import { OverheadRows } from './OverheadRows.tsx'
import { OverviewBoard } from './OverviewBoard.tsx'
import { PricingDialog } from './PricingDialog.tsx'
import { PricingOverviewDialog } from './PricingOverviewDialog.tsx'
import { PricingAssociationProvider } from './PricingAssociations.tsx'
import { usePricingAssociationRefresh } from './pricing-associations.ts'
import { UsageRows, RowSortControl, PerfToggle } from './UsageRows.tsx'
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
type DetailMode = (typeof DETAIL_MODES)[number]

/** Top-level view switch for the dedicated main page (`variant="page"`). */
type PageView = 'usage' | 'context' | 'quota'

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
  model: string
}

/** Fetch the summary for one query string; the caller owns the failure
 * presentation. The AbortSignal wires into the request so a filter change
 * cancels the in-flight fetch instead of letting its response overwrite
 * the next filter's data. */
function fetchSummary(query: string, signal: AbortSignal): Promise<UsageSummary> {
  return fetch(STATS_PATH + query, { signal })
    .then(response => {
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
      return response.json() as Promise<UsageSummary>
    })
    .then(value => {
      if (typeof value !== 'object' || value === null || typeof value.total !== 'object') {
        throw new Error('unexpected stats response')
      }
      return value
    })
}

/**
 * The query string of one filter selection ('' when unconstrained), or null
 * while the range is mid-edit (`from > to`): editing the two date inputs
 * one at a time passes through inverted ranges, and fetching those would
 * only flash an HTTP 400 — the request waits until the range settles.
 */
function filterQuery(filters: Filters, includeModel: boolean): string | null {
  if (filters.from !== '' && filters.to !== '' && filters.from > filters.to) return null
  const params = new URLSearchParams()
  if (filters.from !== '') params.set('from', filters.from)
  if (filters.to !== '') params.set('to', filters.to)
  if (filters.project !== '') params.set('project', filters.project)
  if (includeModel && filters.model !== '') params.set('model', filters.model)
  return Array.from(params).length > 0 ? `?${params.toString()}` : ''
}

/** The day keys of one quick range: today minus (days - 1) through today. */
function quickRange(days: number): { from: string; to: string } {
  return { from: shiftedDayKey(-(days - 1)), to: shiftedDayKey(0) }
}

/** Whether the filters exactly hold one quick range. */
function isQuickActive(days: number, filters: Filters): boolean {
  const range = quickRange(days)
  return filters.from === range.from && filters.to === range.to
}

/** Quick-range menu entries (labels are locale-free day counts). */
const QUICK_OPTIONS = [
  { value: '1', label: '1d' },
  { value: '7', label: '7d' },
  { value: '30', label: '30d' },
] as const

/** The filter bar: quick range menu, day-range picker popover, model
 * menu — one row, one popover language. The row's tail link is an action,
 * not a selector: it opens the filter-free pricing overview. */
function FilterBar({
  filters,
  projects,
  models,
  contextMode,
  canExport,
  activeTab,
  reasonFilter,
  onReasonFilterChange,
  onChange,
  onExportError,
  onExportNotice,
  onPricingTable,
  t,
}: {
  filters: Filters
  projects: readonly { value: string; label: string }[]
  models: readonly string[]
  contextMode: boolean
  canExport: boolean
  activeTab?: ExportKind
  reasonFilter: ContextReasonFilter
  onReasonFilterChange: (next: ContextReasonFilter) => void
  onChange: (next: Filters) => void
  onExportError: (message: string) => void
  onExportNotice: (message: string) => void
  onPricingTable: () => void
  t: TranslateNS<'token-usage'>
}): ReactNode {
  // 'all' when the range is unconstrained, 'custom' when it no longer
  // holds one of the quick ranges.
  const quickValue = QUICK_OPTIONS.find(option => isQuickActive(Number(option.value), filters))?.value
    ?? (filters.from === '' && filters.to === '' ? 'all' : 'custom')
  return (
    <div className={styles['filters']}>
      <MenuSelect
        ariaLabel={t('filter.quickRange')}
        value={quickValue}
        options={[
          ...QUICK_OPTIONS,
          { value: 'all', label: t('filter.allDates') },
          { value: 'custom', label: t('filter.custom') },
        ]}
        onChange={value => {
          // 'all' releases the range back to unconstrained; the 'custom'
          // entry is informational: it mirrors the day range and never
          // rewrites it.
          if (value === 'all') onChange({ ...filters, from: '', to: '' })
          const days = Number(value)
          if (days > 0) onChange({ ...filters, ...quickRange(days) })
        }}
      />
      <DateRangePicker
        from={filters.from}
        to={filters.to}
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
              model={filters.model}
              {...(activeTab !== undefined ? { activeTab } : {})}
              onError={onExportError}
              onNotice={onExportNotice}
              t={t}
            />
          )
          : null}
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

  // Entering the page starts on today's window (the 1d quick range).
  const [filters, setFilters] = useState<Filters>(() => ({ project: '', model: '', ...quickRange(1) }))
  const [drillOrigin, setDrillOrigin] = useState<{ from: string; to: string } | null>(null)
  const handleFilterChange = useCallback((next: Filters) => {
    setDrillOrigin(null)
    setFilters(next)
  }, [])
  const handleDrillDay = useCallback((day: string) => {
    setFilters(previous => {
      if (previous.from === day && previous.to === day) return previous
      setDrillOrigin({ from: previous.from, to: previous.to })
      return { ...previous, from: day, to: day }
    })
  }, [])
  const handleExitDrill = useCallback(() => {
    setDrillOrigin(origin => {
      if (origin !== null) {
        setFilters(previous => ({ ...previous, from: origin.from, to: origin.to }))
      }
      return null
    })
  }, [])
  const [contextReason, setContextReason] = useState<ContextReasonFilter>('')
  // The detail-table block's mode: by project (default — the dashboards'
  // first tab), by model, by session, by provider, or the runtime-overhead
  // breakdown of the auxiliary (bypass) model requests. Pure presentation
  // state — every row set arrives on the SAME summary response, so
  // switching never refetches (session-local, not persisted, the usage
  // tab's scope-switch tradeoff).
  const [detailMode, setDetailMode] = useState<DetailMode>('project')
  const [pageView, setPageView] = useState<PageView>('usage')
  // The lists' sorts, each its own state (the page's cards and the panel's
  // tabs render the same lists, so one state drives both): projects,
  // models and providers pick token size vs billed cost, sessions add last
  // activity. A pick matching the native order passes it straight through.
  const [projectSort, setProjectSort] = useState<RowSort>('tokens')
  const [modelSort, setModelSort] = useState<RowSort>('tokens')
  // The models' performance view — a content switch next to the sort
  // control (shared by the page card and the panel tab, like the sorts).
  const [modelPerfView, setModelPerfView] = useState(false)
  const [providerSort, setProviderSort] = useState<RowSort>('tokens')
  const [sessionSort, setSessionSort] = useState<RowSort>('cost')
  const [sessionOnlyAbnormal, setSessionOnlyAbnormal] = useState(false)
  // Ctrl+click on a model row toggles the model filter to just that model
  // (a single pick — clicking the filtered model again clears it).
  const handleToggleModel = useCallback((model: string) => {
    setFilters(previous => ({ ...previous, model: previous.model === model ? '' : model }))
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
  // The model whose pricing dialog is open (null = none). Refetched
  // summaries keep the dialog's rules in sync with the latest pricing.
  const [detailModel, setDetailModel] = useState<string | null>(null)
  // The pricing-overview dialog (opened by the filter row's tail link).
  // `usedSnapshot` is taken at open time: the modal's backdrop covers the
  // filter row, so the filters cannot change while it is open and the
  // snapshot stays stable for the whole dialog session. The link renders
  // only in the ready branch, so the summary is always at hand here.
  const [pricingTableOpen, setPricingTableOpen] = useState(false)
  const [usedSnapshot, setUsedSnapshot] = useState<ReadonlySet<string>>(() => new Set())
  const [retryToken, setRetryToken] = useState(0)
  const lastSummary = useRef<UsageSummary | null>(null)
  const retry = useCallback(() => { setRetryToken(previous => previous + 1) }, [])
  usePricingAssociationRefresh(retry)

  useEffect(() => {
    if (effectiveContextHealthEnabled) return
    if (pageView === 'context') setPageView('usage')
    if (contextReason !== '') setContextReason('')
    if (sessionOnlyAbnormal) setSessionOnlyAbnormal(false)
    if (sessionSort === 'loss') setSessionSort('cost')
  }, [effectiveContextHealthEnabled, pageView, contextReason, sessionOnlyAbnormal, sessionSort])

  const showContextPage = effectiveContextHealthEnabled && variant === 'page' && pageView === 'context'
  const showQuotaPage = variant === 'page' && pageView === 'quota'
  // Context Analysis evaluates whole sessions (including mid-session model
  // switches), so it intentionally omits any model filter from the stats query.
  const query = filterQuery(filters, !showContextPage)
  // A mid-edit inverted range (`query === null`) is fed to the hook as the
  // last valid query — the ref remembers the most recent non-null string
  // and stays stable while the user types a bad range, so the hook does
  // neither fire a fetch nor flash its loading state. The test pins this
  // contract: bad ranges must not produce a network round-trip.
  const lastValidQueryRef = useRef<string>(query ?? '')
  if (query !== null) lastValidQueryRef.current = query
  const fetchQuery = query ?? lastValidQueryRef.current
  const [state] = useAsyncResource<UsageSummary>(
    signal => fetchSummary(fetchQuery, signal),
    [fetchQuery, retryToken, effectiveContextHealthEnabled],
    { silentAfterFirst: true, retryToken, scopeKey: fetchQuery },
  )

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
    onClose={() => setPricingTableOpen(false)} t={t} /> : null
  if (state.status === 'loading') {
    return (
      <div ref={rootRef} className={rootClass}>
        <PricingAssociationProvider resolutions={lastSummary.current?.modelResolutions} feedVersion={lastSummary.current?.feedVersion} view={retainedView} t={t}>
        {pricingOverview}
        <h2 className={styles['title']}>{t('nav.label')}</h2>
        <p className={styles['muted']}>{t('loading')}</p>
        </PricingAssociationProvider>
      </div>
    )
  }
  if (state.status === 'error') {
    return (
      <div ref={rootRef} className={rootClass}>
        <PricingAssociationProvider resolutions={lastSummary.current?.modelResolutions} feedVersion={lastSummary.current?.feedVersion} view={retainedView} t={t}>
        {pricingOverview}
        <div className={styles['head']}>
          <h2 className={styles['title']}>{t('nav.label')}</h2>
          <button type="button" className={styles['button']} onClick={retry}>{t('retry')}</button>
        </div>
        <p className={styles['error']}>{t('loadFailed', { message: state.message })}</p>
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
  const activePeakSlots: DailySlot[] = []
  if (state.value.costState === 'ready') {
    const nowMs = Date.now()
    for (const row of state.value.byModel) {
      if (row.allCostExcluded === true) continue
      const rules = state.value.pricing[row.model]
      if (rules === undefined) continue
      const schedule = activePeakScheduleOf(row.model, rules, nowMs)
      if (schedule !== undefined) activePeakSlots.push(...schedule.slots)
    }
  }
  return (
    <div ref={rootRef} className={rootClass}>
    <PricingAssociationProvider resolutions={state.value.modelResolutions} feedVersion={state.value.feedVersion} view={view} t={t}>
      {pricingOverview}
      {variant === 'page'
        ? (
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
        )
        : <h2 className={styles['title']}>{t('nav.label')}</h2>}
      {!showQuotaPage && (
        <>
          <p className={styles['muted']}>{t('dataDir', { path: state.value.dataDir })}</p>
          <FilterBar
            filters={filters}
            projects={projects}
            models={models}
            contextMode={showContextPage}
            canExport={total.requests > 0 || (total.failures ?? 0) > 0}
            {...(variant !== 'page' && detailMode !== 'aux' ? { activeTab: detailMode } : {})}
            reasonFilter={contextReason}
            onReasonFilterChange={setContextReason}
            onChange={handleFilterChange}
            onExportError={showToast}
            onExportNotice={showToast}
            onPricingTable={() => {
              setUsedSnapshot(new Set(state.value.byModel.map(row => row.model)))
              setPricingTableOpen(true)
            }}
            t={t}
          />
        </>
      )}
      {showQuotaPage
        ? (
          <GlobalQuotaPanel
            openPluginSettings={openPluginSettingsAction}
            excludedCostProviders={excludedCostProviders}
            onToggleProviderCosts={writableConfigTarget === undefined ? undefined : (providerKeys, includeInCost) => (
              toggleExcludedCostProviders(writableConfigTarget, providerKeys, includeInCost)
            )}
            t={t}
          />
        )
        : showContextPage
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
              {...(activePeakSlots.length > 0 ? { peakSlots: activePeakSlots } : {})}
              costState={state.value.costState}
              pricingUnavailableReason={state.value.pricingUnavailableReason}
              associationStorageError={state.value.associationStorageError}
              aux={state.value.aux}
              byDay={state.value.byDay}
              byHour={state.value.byHour}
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
                  providerRows={state.value.byProvider ?? []}
                  providerNames={state.value.providerNames}
                  providerSort={providerSort}
                  onProviderSortChange={setProviderSort}
                  sessionSort={sessionSort}
                  onSessionSortChange={setSessionSort}
                  sessionOnlyAbnormal={sessionOnlyAbnormal}
                  onSessionOnlyAbnormalChange={setSessionOnlyAbnormal}
                  contextHealthEnabled={effectiveContextHealthEnabled}
                  aux={state.value.aux}
                  web={state.value.web}
                  activity={state.value.activity}
                  pricing={state.value.pricing}
                  costState={state.value.costState}
                  view={view}
                  t={t}
                  {...sessionListed !== undefined && openSession !== undefined
                    ? { sessionListed, onSessionOpen: handleOpenSession }
                    : {}}
                  onToggleModel={handleToggleModel}
                  onModelName={setDetailModel}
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
                        <span className={detailMode === 'model' && modelPerfView ? styles['sortHidden'] : undefined}>
                          <RowSortControl
                            compact
                            value={detailMode === 'project' ? projectSort : detailMode === 'model' ? modelSort : detailMode === 'provider' ? providerSort : sessionSort}
                            options={detailMode === 'project' ? PROJECT_SORT : detailMode === 'model' ? MODEL_SORT : detailMode === 'provider' ? PROVIDER_SORT : SESSION_SORT}
                            onChange={detailMode === 'project' ? setProjectSort : detailMode === 'model' ? setModelSort : detailMode === 'provider' ? setProviderSort : setSessionSort}
                            ariaLabel={t(detailLabelOf(detailMode))}
                            t={t}
                          />
                        </span>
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
                          sort={detailMode === 'project' ? projectSort : detailMode === 'model' ? modelSort : detailMode === 'provider' ? providerSort : sessionSort}
                          perfView={detailMode === 'model' && modelPerfView}
                          pricing={state.value.pricing}
                          costState={state.value.costState}
                          view={view}
                          t={t}
                          onToggleModel={handleToggleModel}
                          onModelName={setDetailModel}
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
            {detailModel !== null && state.value.pricing[detailModel] !== undefined
              ? (
                <PricingDialog
                  model={detailModel}
                  rules={state.value.pricing[detailModel]!}
                  view={view}
                  onClose={() => setDetailModel(null)}
                  t={t}
                />
              )
              : null}
          </>
        )}
      {toastText !== null && (
        <Toast
          key={toastSeq}
          text={toastText}
          icon={<IconWarningOutlineRegular />}
          onDone={dismissToast}
        />
      )}
    </PricingAssociationProvider>
    </div>
  )
}
