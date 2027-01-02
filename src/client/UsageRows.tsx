/**
 * The dashboards' flat row lists (browser half): one component, four
 * shapes — `project` (directory-tail folds), `model` (the priced rows),
 * `session` (two-line rows) and `provider` (the per-route rows with the
 * unattributed remainder sunk to the bottom). All four read the same
 * single-line grammar of the v3 demo: name | relative bar (projects /
 * models / providers only) | total tokens · cache share | cost; sessions
 * swap the bar for a second identity line (directory · activity) under the
 * same figures cells, all four lists rendering one figures style everywhere
 * (no hover affordance — a former four-bucket popup read as clutter and
 * went).
 *
 * The relative bar scales to
 * the active sort's own measure — tokens while sorted by tokens, billed cost
 * while sorted by cost — so the bars never contradict the order they sit
 * in. Rows arrive FINAL from the host route (folded, sorted, truncated);
 * this component only re-organizes presentation. The Ctrl affordances move
 * with the rows: Ctrl+click on a listed session opens it (dashed
 * underline), Ctrl+click on a model toggles the section's model filter to
 * just that model.
 *
 * @module token-usage/client/UsageRows
 */

import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ContextHealthRollupSummary, CostState, CostedModelRow, CostedProviderRow, DisplayCurrency, ModelPerf, ModelPricingDetail, ModelProviderPerf, ModelResolution, PricingTable, SessionUsageRow, UsageTotals } from '../wire.ts'
import { formatCostMultiplier, hasReliableContextLoss, MIN_PERF_SAMPLES, MISSING_PROVIDER_KEY, sortSessionRowsByLoss } from '../wire.ts'
import { costsAvailable } from './PricingStatus.tsx'
import { ExcludedCostValue } from './ExcludedCostText.tsx'
import { dayKeyOf, totalTokens } from './day.ts'
import type { CurrencyView } from './format.ts'
import { formatCost, formatDuration, formatSpeed, formatTokens, formatTtft, hitRateDisplay, localizedProviderLabel } from './format.ts'
import { formatHealthAmount } from './GlobalContextHealthPanel.tsx'
import { HoverHint } from './HoverHint.tsx'
import { ModelAssociationBadge, UnpricedModelTag } from './PricingAssociations.tsx'
import type { ProjectUsageRow } from './project-rows.ts'
import { belongedCwdOf, dirTailOf } from './project-rows.ts'
import type { ModelPerfSpeedMode } from './ui-prefs.ts'
import styles from './UsageRows.module.css'

export { sortSessionRowsByLoss }

/** Which row shape the list renders. */
export type UsageRowsKind = 'project' | 'model' | 'session' | 'provider'

/** The row lists' controlled sort. `tokens` on projects passes the fold's
 * native order through; `cost` on sessions passes the served order
 * through; `loss` sorts sessions by context extra overhead (priced loss desc,
 * then unpriced abnormal by severity & old-tool ratio, then scanned ok, with
 * unscanned rows pinned at the bottom). */
export type RowSort = 'tokens' | 'cost' | 'loss' | 'recent'

/** The label of one sort pick. */
function sortLabelOf(sort: RowSort, t: TranslateNS<'token-usage'>): string {
  if (sort === 'tokens') return t('sort.tokens')
  if (sort === 'cost') return t('stat.cost')
  if (sort === 'loss') return t('sort.extraLoss')
  return t('session.lastActive')
}

function displayCurrencyOfView(view: CurrencyView): DisplayCurrency {
  return view.symbol === '$' ? 'USD' : 'CNY'
}

/** Whether a performance mean carries enough streaming samples to rank and
 * draw a bar. */
function perfRanked(perf: ModelPerf | undefined): perf is ModelPerf {
  return perf !== undefined && perf.samples >= MIN_PERF_SAMPLES
}

/** The selected performance-view speed metric. `total` is the end-to-end
 * effective speed (first-token wait included, falling back to the legacy
 * decode mean on older payloads); `decode` is the pure post-TTFT mean. */
function perfSpeed(perf: ModelPerf, mode: ModelPerfSpeedMode): number {
  return mode === 'decode' ? perf.tokensPerSec : (perf.effectiveTokensPerSec ?? perf.tokensPerSec)
}

/** A performance row's bar value under the active metric when rankable, else zero. */
function perfBarValue(perf: ModelPerf | undefined, mode: ModelPerfSpeedMode): number {
  return perfRanked(perf) ? perfSpeed(perf, mode) : 0
}

type ProviderPerfWithMean = ModelProviderPerf & { perf: ModelPerf }

/** Provider subrows for one model under the performance view. Routes without
 * any performance data are dropped first; only a model with more than one
 * data-bearing route splits, while a single-route model keeps its one
 * compact line with no provider label. Within the group ranked routes lead
 * by descending effective speed, low-sample routes sink name-ordered, and
 * the unattributed remainder (`''`) always sinks last. */
function perfProviderRowsOf(row: CostedModelRow, mode: ModelPerfSpeedMode): readonly ProviderPerfWithMean[] | undefined {
  const providers = row.perfByProvider?.filter((provider): provider is ProviderPerfWithMean => provider.perf !== undefined)
  if (providers === undefined || providers.length <= 1) return undefined
  return [...providers].sort((left, right) => {
    const leftRemainder = left.provider === ''
    const rightRemainder = right.provider === ''
    if (leftRemainder !== rightRemainder) return leftRemainder ? 1 : -1
    const leftRanked = perfRanked(left.perf)
    const rightRanked = perfRanked(right.perf)
    if (leftRanked !== rightRanked) return leftRanked ? -1 : 1
    if (leftRanked && rightRanked) {
      return perfSpeed(right.perf, mode) - perfSpeed(left.perf, mode) || (left.provider < right.provider ? -1 : 1)
    }
    return left.provider < right.provider ? -1 : 1
  })
}

const hasReliableLossAmount = hasReliableContextLoss

/** Compact session-row toggle for filtering to abnormal (`warn`/`critical`) rows only. */
export function AbnormalFilterToggle({ pressed, abnormalCount, onToggle, t, compact = false }: {
  pressed: boolean
  abnormalCount: number
  onToggle: (next: boolean) => void
  t: TranslateNS<'token-usage'>
  compact?: boolean
}): ReactNode {
  const label = abnormalCount > 0
    ? t('session.onlyAbnormalCount', { count: abnormalCount.toLocaleString() })
    : t('session.onlyAbnormal')
  return (
    <button
      type="button"
      className={[
        styles['abnormalToggle'],
        pressed ? styles['abnormalOn'] : '',
        compact ? styles['abnormalCompact'] : '',
      ].filter(Boolean).join(' ')}
      aria-pressed={pressed}
      onClick={() => onToggle(!pressed)}
    >
      {label}
    </button>
  )
}

function sessionHealthBadgeText(
  ch: ContextHealthRollupSummary,
  displayCurrency: DisplayCurrency,
  t: TranslateNS<'token-usage'>,
): string {
  const level = ch.healthLevel === 'critical'
    ? t('globalContext.level.critical')
    : t('globalContext.level.warn')
  if (hasReliableLossAmount(ch) && ch.avoidableWaste !== null) {
    const cur = ch.currency ?? displayCurrency
    return t('session.health.badgeLoss', {
      level,
      amount: formatHealthAmount(ch.avoidableWaste, cur),
    })
  }
  if (ch.triggerReason === 'compaction-page-fault' || (ch.latestCompactionPageFaults ?? 0) >= 2) {
    return t('session.health.badgeFault', {
      level,
      count: String(Math.max(1, ch.latestCompactionPageFaults ?? 0)),
    })
  }
  if (typeof ch.oldToolRatio === 'number' && ch.oldToolRatio > 0 && ch.triggerReason !== 'axis-pressure' && ch.triggerReason !== 'axis-locality') {
    return t('session.health.badgeRot', {
      level,
      pct: String(Math.round(ch.oldToolRatio * 100)),
    })
  }
  if (ch.triggerReason === 'axis-locality' && ch.prefixRetention !== null) {
    return t('session.health.badgeLocality', {
      level,
      pct: String(Math.round(ch.prefixRetention * 100)),
    })
  }
  return t('session.health.badgePressure', {
    level,
    pct: String(Math.round(ch.effectivePressure * 100)),
  })
}

/** Sort toggle rendered in a card head / above a tab's list. Controlled —
 * the section owns the state, so the page and the panel keep independent
 * picks. */
export function RowSortControl({ value, options, onChange, ariaLabel, t, compact = false }: {
  value: RowSort
  options: readonly RowSort[]
  onChange: (next: RowSort) => void
  ariaLabel: string
  t: TranslateNS<'token-usage'>
  compact?: boolean
}): ReactNode {
  return (
    <div className={compact ? `${styles['segmented']} ${styles['controlCompact']}` : styles['segmented']} role="group" aria-label={ariaLabel}>
      {options.map(option => (
        <button
          key={option}
          type="button"
          className={value === option ? `${styles['segBtn']} ${styles['segActive']}` : styles['segBtn']}
          aria-pressed={value === option}
          onClick={() => onChange(option)}
        >
          {sortLabelOf(option, t)}
        </button>
      ))}
    </div>
  )
}

/** The performance view toggle (model card head): a view switch, not a
 * third sort pick — pressed, the card shows the speed rows and the sort
 * control yields (the performance order is its own definition: ranked
 * rows by mean speed, the dimmed ones sunk; there is no second way to
 * order them). */
export function PerfToggle({ pressed, onToggle, t, compact = false }: {
  pressed: boolean
  onToggle: (next: boolean) => void
  t: TranslateNS<'token-usage'>
  compact?: boolean
}): ReactNode {
  return (
    <button
      type="button"
      className={[styles['perfToggle'], pressed ? styles['perfOn'] : '', compact ? styles['perfCompact'] : ''].filter(Boolean).join(' ')}
      aria-pressed={pressed}
      aria-label={t('perf.toggle')}
      onClick={() => onToggle(!pressed)}
    >
      <span className={styles['perfGauge']} aria-hidden={true}>◷</span>
      {t('perf.toggle')}
    </button>
  )
}

/** The performance view's speed-metric switch (left of the 性能 toggle):
 * two mutually exclusive measures — total (first-token wait included) and
 * decode-only — controlling the ranking, bars and headline figures. */
export function PerfSpeedControl({ value, onChange, t, compact = false }: {
  value: ModelPerfSpeedMode
  onChange: (next: ModelPerfSpeedMode) => void
  t: TranslateNS<'token-usage'>
  compact?: boolean
}): ReactNode {
  return (
    <div
      className={compact ? `${styles['segmented']} ${styles['controlCompact']}` : styles['segmented']}
      role="group"
      aria-label={t('perf.speed.aria')}
    >
      {(['total', 'decode'] as const).map(option => (
        <button
          key={option}
          type="button"
          className={value === option ? `${styles['segBtn']} ${styles['segActive']}` : styles['segBtn']}
          aria-pressed={value === option}
          onClick={() => onChange(option)}
        >
          {t(option === 'total' ? 'perf.speed.total' : 'perf.speed.decode')}
        </button>
      ))}
    </div>
  )
}

/** The compact `?` hint beside the speed-metric switch: one HoverHint
 * explaining what each metric includes and how the ranking follows it. */
export function PerfSpeedHint({ t }: { t: TranslateNS<'token-usage'> }): ReactNode {
  return (
    <HoverHint label={t('perf.speed.hint')} side="bottom" maxWidth={320}>
      <button type="button" className={styles['perfHint']} aria-label={t('perf.speed.hintAria')}>?</button>
    </HoverHint>
  )
}

/** Whether Ctrl (or ⌘) is held right now: the jump affordances exist only
 * while it is, so plain clicks keep the rows inert. `blur` resets — a focus
 * loss can swallow the keyup and strand the state on. */
function useCtrlHeld(): boolean {
  const [ctrlHeld, setCtrlHeld] = useState(false)
  useEffect(() => {
    const down = (event: KeyboardEvent): void => { if (event.key === 'Control' || event.key === 'Meta') setCtrlHeld(true) }
    const up = (event: KeyboardEvent): void => { if (event.key === 'Control' || event.key === 'Meta') setCtrlHeld(false) }
    const move = (event: MouseEvent): void => {
      const active = event.ctrlKey || event.metaKey
      setCtrlHeld(previous => (previous === active ? previous : active))
    }
    const blur = (): void => setCtrlHeld(false)
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('mousemove', move)
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('mousemove', move)
      window.removeEventListener('blur', blur)
    }
  }, [])
  return ctrlHeld
}

/** A short session-id fallback: the leading chunk is usually enough to
 * tell sessions apart when no title ever landed. */
function shortIdOf(sessionId: string): string {
  return sessionId.length > 8 ? `${sessionId.slice(0, 8)}…` : sessionId
}

/** The unattributed row's hover tooltip: an intro line, then the known
 * reasons a record can carry no route key as a numbered list, each line
 * indented by two spaces (the bubble renders `pre`, so the indent shows).
 * The list is the full closed set — deleted logs, pre-field history, and
 * bypass calls the host never gives a route key — so the reader sees this
 * row is expected, not a bug. */
function unattributedTooltip(t: TranslateNS<'token-usage'>): string {
  const causes = [
    t('byProvider.cause.deletedLog'),
    t('byProvider.cause.preField'),
    t('byProvider.cause.bypass'),
  ]
  return [t('byProvider.cause.intro'), ...causes.map((cause, index) => `  ${index + 1}. ${cause}`)].join('\n')
}

/** Relative last-active label (「3 小时前」): minutes inside the first hour,
 * hours inside the first day, days beyond. */
function relativeTimeOf(time: number, t: TranslateNS<'token-usage'>): string {
  const minutes = Math.max(1, Math.floor((Date.now() - time) / 60_000))
  if (minutes < 60) return t('time.minutesAgo', { count: String(minutes) })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('time.hoursAgo', { count: String(hours) })
  return t('time.daysAgo', { count: String(Math.floor(hours / 24)) })
}

/** Props for the flat row list. Only the array matching `kind` is read;
 * the optional seats (session jump, model filter, price dialog) are absent
 * on tests and hosts without them, and the rows then render inert. */
export interface UsageRowsProps {
  kind: UsageRowsKind
  /** `kind: 'project'` — the directory-tail folds. */
  projectRows?: readonly ProjectUsageRow[] | undefined
  /** `kind: 'model'` — the priced per-model rows. */
  modelRows?: readonly CostedModelRow[] | undefined
  /** `kind: 'session'` — the served per-session rows (final order = cost). */
  sessionRows?: readonly SessionUsageRow[] | undefined
  /** `kind: 'provider'` — the priced per-provider rows; `''` is the
   * unattributed remainder row. */
  providerRows?: readonly CostedProviderRow[] | undefined
  /** Provider rows and the performance view's provider subrows: the route-key
   * → display-name registry; a key without an entry falls back to the key
   * itself. */
  providerNames?: Readonly<Record<string, string>> | undefined
  /** Provider rows only: active non-1 custom billing multipliers keyed by route key. */
  providerCostMultipliers?: Readonly<Record<string, number>> | undefined
  /** Provider rows only: active provider filter value ('' = all providers). */
  selectedProvider?: string | undefined
  /** Provider rows only: Ctrl+click or row action button toggles provider filter. */
  onToggleProvider?: ((provider: string) => void) | undefined
  /** Model rows only: resolution entries so inline search matches raw aliases too. */
  modelResolutions?: readonly ModelResolution[] | undefined
  /** The controlled sort pick (see {@link RowSort}); the default depends
   * on the kind — `tokens` on project/model, `cost` on session. Ignored
   * while `perfView` is set. */
  sort?: RowSort | undefined
  /** Model rows only: the performance view is up — the figures cells read
   * the speed means, the order is speed-fixed (ranked rows first, the
   * dimmed ones sunk), and the sort pick yields until toggled off. Models
   * with more than one contributing provider expand one indented speed
   * subrow per provider under their aggregate header row. */
  perfView?: boolean | undefined
  /** Model rows only, performance view: which speed metric drives the
   * ranking, bars and headline numbers — `total` includes the first-token
   * wait (effective end-to-end speed, default); `decode` is the decode-only
   * mean. */
  perfSpeedMode?: ModelPerfSpeedMode | undefined
  /** The pricing table: which models are priced (name is the price
   * affordance) and the rates a model row's cost splits against. */
  pricing?: PricingTable | undefined
  /** Optional provider-scoped pricing metadata for models in `modelRows`,
   * enabling `providerOnly` models and provider subrows to open `PricingDialog`. */
  pricingModels?: Readonly<Record<string, ModelPricingDetail>> | undefined
  /** The cost layer's state; not `ready`, every cost cell reads `—`. */
  costState?: CostState | undefined
  /** Currency display view (symbol + rate). */
  view: CurrencyView
  /** Locale function. */
  t: TranslateNS<'token-usage'>
  /** Session rows only: show only sessions whose persisted context health is
   * `warn` or `critical`. */
  onlyAbnormal?: boolean | undefined
  /** Session rows only: render compact context health badges on warning/abnormal
   * rows. Enabled on the main full-width dashboard; omitted in Settings so the
   * settings modal stays a pure billing view. */
  showContextHealth?: boolean | undefined
  /** Session jump seats: whether the controller lists a session, and the
   * open callback (the parent closes its panel on success). */
  sessionListed?: ((id: string) => boolean) | undefined
  onSessionOpen?: ((id: string) => void) | undefined
  /** Ctrl+click on a model row: toggle the section's model filter. */
  onToggleModel?: ((model: string) => void) | undefined
  /** Plain click on a priced model's name (or provider subrow): open the price dialog. */
  onModelName?: ((model: string, providerId?: string) => void) | undefined
  /** Server-reported unpriced models excluding models that only appeared under excluded-cost providers. */
  unpricedModels?: readonly string[] | undefined
  /** Provider rows only: immediate serialized toggle for `excludedCostProviders`; omitted when read-only/unavailable. */
  onToggleProviderCost?: ((providerKey: string, includeInCost: boolean) => Promise<boolean> | void) | undefined
}

/**
 * Render one flat row list. The list is the height-capped scroll container
 * (scrollbar appears while scrolling, fades 800ms after it stops).
 */
export function UsageRows({
  kind,
  projectRows,
  modelRows,
  sessionRows,
  providerRows,
  providerNames,
  providerCostMultipliers,
  selectedProvider,
  onToggleProvider,
  modelResolutions,
  sort,
  perfView,
  perfSpeedMode = 'total',
  pricing,
  pricingModels,
  costState,
  view,
  t,
  onlyAbnormal,
  showContextHealth = false,
  sessionListed,
  onSessionOpen,
  onToggleModel,
  onModelName,
  unpricedModels,
  onToggleProviderCost,
}: UsageRowsProps): ReactNode {
  const ctrlHeld = useCtrlHeld()
  const [searchQuery, setSearchQuery] = useState('')
  const [pendingProviders, setPendingProviders] = useState<ReadonlyMap<string, boolean>>(() => new Map())
  const [optimisticExcluded, setOptimisticExcluded] = useState<ReadonlyMap<string, boolean>>(() => new Map())
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  // Drop optimistic overrides once refreshed provider rows land from the host.
  useEffect(() => {
    if (optimisticExcluded.size === 0 || providerRows === undefined) return
    setOptimisticExcluded(prev => {
      if (prev.size === 0) return prev
      let changed = false
      const next = new Map(prev)
      for (const [key, expectedExcluded] of prev) {
        const row = providerRows.find(item => item.provider === key)
        if (row === undefined || (row.costExcluded === true) === expectedExcluded) {
          next.delete(key)
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [providerRows, optimisticExcluded])
  const handleProviderToggle = async (provider: string, includeInCost: boolean): Promise<void> => {
    if (onToggleProviderCost === undefined || pendingProviders.has(provider)) return
    const excluded = !includeInCost
    setPendingProviders(previous => new Map(previous).set(provider, excluded))
    let saved = false
    try {
      saved = (await onToggleProviderCost(provider, includeInCost)) !== false
    } catch {
      saved = false
    }
    if (!mountedRef.current) return
    if (saved) setOptimisticExcluded(previous => new Map(previous).set(provider, excluded))
    setPendingProviders(previous => {
      const next = new Map(previous)
      next.delete(provider)
      return next
    })
  }
  const unpricedSet = useMemo(
    () => (unpricedModels !== undefined ? new Set(unpricedModels) : undefined),
    [unpricedModels],
  )
  // Scrollbar fade: add the class on scroll, drop it 800ms after the last
  // event; the timer dies with the component.
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const scrollTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(scrollTimer.current), [])
  const handleScroll = (): void => {
    const box = scrollRef.current
    const cls = styles['scrolling']
    if (box === null || cls === undefined) return
    box.classList.add(cls)
    window.clearTimeout(scrollTimer.current)
    scrollTimer.current = window.setTimeout(() => {
      box.classList.remove(cls)
    }, 800)
  }

  // The rendered set for this kind under the active pick. Straight-through
  // where the native order already matches (projects ship tokens-desc,
  // sessions cost-desc); models always re-sort (they arrive request-count
  // descending), ties broken by name for a stable order. The performance
  // view replaces the pick entirely — its order is speed-fixed.
  const perfMode = perfView === true && kind === 'model'
  const active = sort ?? (kind === 'session' ? 'cost' : 'tokens')
  const displayCurrency = displayCurrencyOfView(view)
  const providerCostExcluded = (row: CostedProviderRow): boolean => (
    pendingProviders.get(row.provider) ?? optimisticExcluded.get(row.provider) ?? (row.costExcluded === true)
  )
  const effectiveProviderCost = (row: CostedProviderRow): number => {
    if (row.provider === '') return row.cost
    if (providerCostExcluded(row)) return 0
    return row.cost > 0 ? row.cost : (row.excludedCost ?? 0)
  }

  useEffect(() => {
    setSearchQuery('')
  }, [kind])

  const modelAliasMap = useMemo(() => {
    const map = new Map<string, Set<string>>()
    if (modelResolutions === undefined) return map
    const add = (key: string, alias: string): void => {
      if (key === '' || alias === '') return
      const lowerKey = key.toLowerCase()
      let set = map.get(lowerKey)
      if (set === undefined) {
        set = new Set()
        map.set(lowerKey, set)
      }
      set.add(alias.toLowerCase())
    }
    for (const res of modelResolutions) {
      if (res.modelId !== undefined && res.modelId !== '') {
        add(res.modelId, res.rawName)
        add(res.rawName, res.modelId)
      }
    }
    return map
  }, [modelResolutions])

  const normalizedQuery = searchQuery.trim().toLowerCase()
  const isSearchableKind = kind === 'session' || kind === 'model' || kind === 'project'
  const baseRowCount = kind === 'project'
    ? (projectRows?.length ?? 0)
    : kind === 'model'
      ? (modelRows?.length ?? 0)
      : kind === 'session'
        ? (sessionRows?.length ?? 0)
        : (providerRows?.length ?? 0)
  const showSearch = isSearchableKind && (baseRowCount >= 6 || searchQuery !== '')

  const matchesSearch = (row: ProjectUsageRow | CostedModelRow | SessionUsageRow | CostedProviderRow): boolean => {
    if (normalizedQuery === '') return true
    if (kind === 'session') {
      const s = row as SessionUsageRow
      const projectTail = s.cwd === undefined ? t('session.untitledDir') : dirTailOf(belongedCwdOf(s.cwd))
      return [
        s.title,
        s.sessionId,
        s.cwd,
        projectTail,
        s.modelSummary,
        s.rawModelSummary,
      ].some(val => val !== undefined && val.toLowerCase().includes(normalizedQuery))
    }
    if (kind === 'model') {
      const m = row as CostedModelRow
      if (m.model.toLowerCase().includes(normalizedQuery)) return true
      const aliases = modelAliasMap.get(m.model.toLowerCase())
      if (aliases !== undefined) {
        for (const alias of aliases) {
          if (alias.includes(normalizedQuery)) return true
        }
      }
      return false
    }
    if (kind === 'project') {
      const p = row as ProjectUsageRow
      const displayName = p.name === '' ? t('session.untitledDir') : p.name
      return displayName.toLowerCase().includes(normalizedQuery)
        || (p.cwd !== undefined && p.cwd.toLowerCase().includes(normalizedQuery))
    }
    return true
  }

  const rows = useMemo<readonly (ProjectUsageRow | CostedModelRow | SessionUsageRow | CostedProviderRow)[]>(() => {
    const base = kind === 'project' ? projectRows : kind === 'model' ? modelRows : kind === 'session' ? sessionRows : providerRows
    if (base === undefined) return []
    if (kind === 'session') {
      const abnormalFiltered = onlyAbnormal === true
        ? (base as readonly SessionUsageRow[]).filter(row => {
          const level = row.contextHealth?.healthLevel
          return level === 'warn' || level === 'critical'
        })
        : base as readonly SessionUsageRow[]
      const source = normalizedQuery === '' ? abnormalFiltered : abnormalFiltered.filter(matchesSearch)
      if (active === 'cost') return source
      if (active === 'loss') return sortSessionRowsByLoss(source, displayCurrency)
      const sessions = [...source]
      return sessions.sort(active === 'recent'
        ? (left, right) => right.lastTime - left.lastTime || (left.sessionId < right.sessionId ? -1 : 1)
        : (left, right) => totalTokens(right.totals) - totalTokens(left.totals) || (left.sessionId < right.sessionId ? -1 : 1))
    }
    if (kind === 'project') {
      const filtered = normalizedQuery === '' ? (base as readonly ProjectUsageRow[]) : (base as readonly ProjectUsageRow[]).filter(matchesSearch)
      if (active === 'tokens') return filtered
      return [...filtered].sort((left, right) => right.cost - left.cost || (left.name < right.name ? -1 : 1))
    }
    if (kind === 'provider') {
      // Providers arrive request-count descending with the unattributed
      // remainder sunk; both picks re-sort by their own measure and keep
      // that sink — the remainder is a reconciliation row, not a provider.
      const unattributedLast = (row: CostedProviderRow): number => row.provider === '' ? 1 : 0
      return [...(base as readonly CostedProviderRow[])].sort((left, right) =>
        unattributedLast(left) - unattributedLast(right)
          || (active === 'cost'
            ? effectiveProviderCost(right) - effectiveProviderCost(left)
            : totalTokens(right.totals) - totalTokens(left.totals))
          || (left.provider < right.provider ? -1 : 1))
    }
    const models = (normalizedQuery === '' ? [...base] : (base as readonly CostedModelRow[]).filter(matchesSearch)) as CostedModelRow[]
    if (perfMode) {
      // Speed ranking over the streaming samples. A row without enough
      // samples (or any timing) cannot rank honestly, so it sinks below
      // the ranked ones, name-ordered — the same rows drop their bar.
      const ranked = (row: CostedModelRow): boolean =>
        row.perf !== undefined && row.perf.samples >= MIN_PERF_SAMPLES
      return models.sort((left, right) => {
        const leftRanked = ranked(left)
        const rightRanked = ranked(right)
        if (leftRanked !== rightRanked) return leftRanked ? -1 : 1
        if (leftRanked && rightRanked) {
          return perfSpeed(right.perf!, perfSpeedMode) - perfSpeed(left.perf!, perfSpeedMode) || (left.model < right.model ? -1 : 1)
        }
        return left.model < right.model ? -1 : 1
      })
    }
    return models.sort(active === 'tokens'
      ? (left, right) => totalTokens(right.totals) - totalTokens(left.totals) || (left.model < right.model ? -1 : 1)
      : (left, right) => right.cost - left.cost || (left.model < right.model ? -1 : 1))
  }, [kind, projectRows, modelRows, sessionRows, providerRows, active, perfMode, perfSpeedMode, onlyAbnormal, displayCurrency, optimisticExcluded, pendingProviders, normalizedQuery, modelAliasMap, t])

  // The bar scale: the tallest row of the *rendered* set is 100%,
  // measured in the active unit — a cost-sorted list bars by cost, the
  // performance view by mean speed (ranked rows only: the dimmed
  // low-sample rows drop their bar and must not stretch the scale), or
  // the bars would contradict the order they sit in. Zero renders
  // zero-width bars (never NaN). The provider list follows the same
  // rule for its unattributed remainder: it is the difference between
  // the named routes and the top line, not a route — it drops its bar
  // and must not stretch the scale the named routes are drawn against.
  const barValueOf = (row: ProjectUsageRow | CostedModelRow | SessionUsageRow | CostedProviderRow): number =>
    perfMode ? ('perf' in row ? perfBarValue(row.perf, perfSpeedMode) : 0)
      : kind === 'provider' && (row as CostedProviderRow).provider === '' ? 0
        : active === 'cost'
          ? (kind === 'provider' ? effectiveProviderCost(row as CostedProviderRow) : row.cost)
          : totalTokens(row.totals)
  const barMax = useMemo(() => {
    let max = 0
    for (const row of rows) {
      if (perfMode) {
        // Model headers and their provider subrows share one scale, so a
        // faster route always draws the longer bar. Low-sample and
        // unattributed subrows draw no bar and never stretch the scale.
        const model = row as CostedModelRow
        max = Math.max(max, perfBarValue(model.perf, perfSpeedMode))
        for (const provider of perfProviderRowsOf(model, perfSpeedMode) ?? []) {
          if (provider.provider === '') continue
          max = Math.max(max, perfBarValue(provider.perf, perfSpeedMode))
        }
      } else {
        const value = barValueOf(row)
        if (value > max) max = value
      }
    }
    return max
  }, [rows, perfMode, perfSpeedMode, active, optimisticExcluded])

  const costText = (cost: number): string =>
    costsAvailable(costState) ? formatCost(cost, view) : '—'

  /** The figures cell: total tokens · cache share, right-aligned in its
   * fixed column. No hover affordance — the user read the popup as
   * clutter on every list, so the cell is plain. */
  const numsCell = (totals: UsageTotals): ReactNode => {
    const hit = hitRateDisplay(totals)
    return (
      <span className={styles['rowNums']}>
        {formatTokens(totalTokens(totals))}
        {' · '}
        {t('stat.cacheRead')}
        {' '}
        {hit.text}
      </span>
    )
  }

  /** The performance figures cell: mean speed (bold) · first token · mean
   * request latency · timed request count over one compact line, the grammar
   * every figures cell reads. Below the streaming-sample threshold the
   * cell dims to speed + 「样本不足」, and no timing at all renders its
   * own dim label. Untimed requests never count as performance samples.
   * No hover affordance. */
  const perfCell = (perf: ModelPerf | undefined): ReactNode => {
    const count = t('perf.requestCount', { count: String(perf?.timedRequests ?? 0) })
    if (perf === undefined) {
      return <span className={`${styles['perfNums']} ${styles['perfDim']}`}>{t('perf.noTiming')} · {count}</span>
    }
    const speed = `${formatSpeed(perfSpeed(perf, perfSpeedMode))} tok/s`
    if (perf.samples < MIN_PERF_SAMPLES) {
      return (
        <span className={`${styles['perfNums']} ${styles['perfDim']}`}>
          <b>{speed}</b>
          {' · '}
          {t('perf.lowSamples')}
          {' · '}
          {count}
        </span>
      )
    }
    return (
      <span className={styles['perfNums']}>
        <b>{speed}</b>
        {' · '}
        {t('perf.first')}
        {' '}
        {formatTtft(perf.firstTokenMs)}
        {' · '}
        {t('perf.avgLatency')}
        {' '}
        {formatTtft(perf.latencyMs)}
        {' · '}
        {count}
      </span>
    )
  }

  const ariaLabel = kind === 'project' ? t('byProject.title')
    : kind === 'model' ? t('byModel.title')
      : kind === 'session' ? t('bySession.title') : t('byProvider.title')

  const searchPlaceholder = kind === 'session'
    ? t('listSearch.placeholder.session')
    : kind === 'model'
      ? t('listSearch.placeholder.model')
      : t('listSearch.placeholder.project')

  return (
    <div className={styles['rowsWrap']}>
      {showSearch
        ? (
          <div className={styles['searchBar']}>
            <svg className={styles['searchIcon']} viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="7" cy="7" r="4.5" />
              <path d="M10.5 10.5L14 14" />
            </svg>
            <input
              type="text"
              role="searchbox"
              className={styles['searchInput']}
              value={searchQuery}
              placeholder={searchPlaceholder}
              aria-label={searchPlaceholder}
              onChange={event => setSearchQuery(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Escape' && searchQuery !== '') {
                  event.preventDefault()
                  event.stopPropagation()
                  setSearchQuery('')
                }
              }}
            />
            {searchQuery !== ''
              ? (
                <button
                  type="button"
                  className={styles['searchClear']}
                  aria-label={t('listSearch.clearAria')}
                  title={t('listSearch.clearAria')}
                  onClick={() => setSearchQuery('')}
                >
                  ×
                </button>
              )
              : null}
          </div>
        )
        : null}
      <div className={styles['rows']} ref={scrollRef} onScroll={handleScroll} role="list" aria-label={ariaLabel}>
        {rows.length === 0
          ? (
            normalizedQuery !== ''
              ? (
                <div className={styles['searchEmpty']}>
                  <span>{t('listSearch.empty', { query: searchQuery.trim() })}</span>
                  <button
                    type="button"
                    className={styles['searchEmptyClear']}
                    onClick={() => setSearchQuery('')}
                  >
                    {t('listSearch.clear')}
                  </button>
                </div>
              )
              : <div className={styles['empty']}>{kind === 'session' && onlyAbnormal === true ? t('session.health.emptyAbnormal') : t('chart.empty')}</div>
          )
          : rows.map(row => {
            if (kind === 'project') {
              const project = row as ProjectUsageRow
              return (
                <div className={styles['row']} role="listitem" key={project.name === '' ? '\u0000' : project.name}>
                  <span className={styles['rowName']} title={project.cwd ?? project.name}>
                    {project.name === '' ? t('session.untitledDir') : project.name}
                  </span>
                  <span className={styles['track']}>
                    {barMax > 0
                      ? (
                        <span
                          className={styles['fill']}
                          style={{ width: `${(barValueOf(project) / barMax) * 100}%` }}
                        />
                      )
                      : null}
                  </span>
                  {numsCell(project.totals)}
                  <span className={styles['rowCost']}>{costText(project.cost)}</span>
                </div>
              )
            }
            if (kind === 'model') {
              const model = row as CostedModelRow
              const rules = pricing?.[model.model]
              const pricingDetail = pricingModels?.[model.model]
              const rawUsageRoutes = !perfMode ? model.byProvider : undefined
              const usageRoutes = rawUsageRoutes !== undefined && rawUsageRoutes.length > 1 && active === 'tokens'
                ? [...rawUsageRoutes].sort((a, b) => totalTokens(b.totals) - totalTokens(a.totals) || b.cost - a.cost || a.provider.localeCompare(b.provider))
                : rawUsageRoutes
              const hasUsageRoutes = usageRoutes !== undefined && usageRoutes.length > 0
              const hasPricedRoute = hasUsageRoutes && usageRoutes.some(r => r.unpriced !== true && r.costExcluded !== true)
              const hasBilledCost = costsAvailable(costState) && (rules !== undefined || hasPricedRoute || model.cost > 0)
              const rawIsUnpriced = costsAvailable(costState) && (unpricedSet !== undefined ? unpricedSet.has(model.model) : !hasBilledCost)
              // When provider subrows are shown and at least one route billed cleanly,
              // or every unpriced route is already tagged on its own subrow, avoid
              // duplicating the unpriced badge on the aggregate model header row.
              const allUnpricedTaggedOnSubrows = hasUsageRoutes && usageRoutes.some(r => r.unpriced === true)
              const isUnpriced = (hasPricedRoute || allUnpricedTaggedOnSubrows) ? false : rawIsUnpriced
              const canOpenPricing = rules !== undefined
                || pricingDetail !== undefined
                || (pricingModels === undefined && model.byProvider !== undefined && model.byProvider.length > 0)
              const filterJump = ctrlHeld && onToggleModel !== undefined
              // Under the performance view a row that cannot rank honestly
              // (too few streaming samples, or no timing) drops its bar and
              // lets the name take the width.
              const modelRanked = perfRanked(model.perf)
              const providerRows = perfMode ? perfProviderRowsOf(model, perfSpeedMode) : undefined
              const header = (
                <div className={styles['row']} role={providerRows === undefined && !hasUsageRoutes ? 'listitem' : undefined}>
                  <span className={perfMode && !modelRanked ? `${styles['rowName']} ${styles['nameGrow']}` : styles['rowName']}>
                    <span className={styles['nameLine']}>
                      {canOpenPricing
                        ? (
                          // Same affordance as the per-model table: the
                          // name opens the price dialog — unless Ctrl is
                          // held, when it toggles the model filter instead.
                          <HoverHint
                            label={filterJump ? `${model.model}\n${t('model.ctrlHint')}` : model.model}
                            side="top"
                            align="start"
                            onlyWhenTruncated={!filterJump}
                          >
                            <button
                              type="button"
                              className={filterJump ? `${styles['nameText']} ${styles['jumpable']}` : styles['nameText']}
                              aria-label={filterJump ? t('model.ctrlHint') : t('pricing.view', { model: model.model })}
                              onClick={filterJump
                                ? event => {
                                  event.preventDefault()
                                  onToggleModel?.(model.model)
                                }
                                : () => onModelName?.(model.model)}
                            >
                              {model.model}
                            </button>
                          </HoverHint>
                        )
                        : (
                          <HoverHint label={model.model} side="top" align="start" onlyWhenTruncated>
                            <span className={styles['nameText']}>{model.model}</span>
                          </HoverHint>
                        )}
                      {isUnpriced ? <UnpricedModelTag model={model.model} t={t} /> : null}
                      <ModelAssociationBadge model={model.model} t={t} />
                    </span>
                  </span>
                  {perfMode
                    ? (modelRanked
                      ? (
                        <span className={styles['track']}>
                          {barMax > 0
                            ? (
                              <span
                                className={styles['fill']}
                                style={{ width: `${(barValueOf(model) / barMax) * 100}%` }}
                              />
                            )
                            : null}
                        </span>
                      )
                      : null)
                    : (
                      <span className={styles['track']}>
                        {barMax > 0
                          ? (
                            <span
                              className={styles['fill']}
                              style={{ width: `${(barValueOf(model) / barMax) * 100}%` }}
                            />
                          )
                          : null}
                      </span>
                    )}
                  {/* The performance view swaps the figures cell for the
                   * speed means, and drops the cost column. A multi-route
                   * model also expands one indented subrow per provider
                   * below this aggregate header row. */}
                  {perfMode ? perfCell(model.perf) : numsCell(model.totals)}
                  {perfMode
                    ? null
                    : costsAvailable(costState) && model.allCostExcluded === true
                      ? (
                        <span className={`${styles['rowCost']} ${styles['rowCostExcluded']}`}>
                          <ExcludedCostValue excludedCost={model.excludedCost} view={view} t={t} compact />
                        </span>
                      )
                      : <span className={styles['rowCost']}>{hasBilledCost && !(isUnpriced && model.cost === 0) ? costText(model.cost) : '—'}</span>}
                </div>
              )
              if (hasUsageRoutes) {
                return (
                  <div className={styles['perfGroup']} role="listitem" key={model.model}>
                    {header}
                    {usageRoutes.map(route => {
                      const unattributed = route.provider === ''
                      const displayName = unattributed
                        ? t('byProvider.unattributed')
                        : localizedProviderLabel(route.provider, providerNames?.[route.provider], t)
                      const routeBarVal = active === 'cost' ? route.cost : totalTokens(route.totals)
                      return (
                        <div
                          className={`${styles['row']} ${styles['perfSubRow']}`}
                          key={unattributed ? '\u0000' : route.provider}
                          data-provider-subrow={unattributed ? '\u0000' : route.provider}
                        >
                          <span className={styles['rowName']}>
                            <span className={styles['nameLine']}>
                              {unattributed
                                ? (
                                  <span className={styles['hintWrap']}>
                                    <HoverHint label={unattributedTooltip(t)} side="bottom">
                                      <span className={styles['nameText']} tabIndex={0} aria-label={displayName}>
                                        {displayName}
                                        <span className={styles['nameHint']} aria-hidden={true}>?</span>
                                      </span>
                                    </HoverHint>
                                  </span>
                                )
                                : canOpenPricing && onModelName !== undefined && route.unpriced !== true
                                  ? (
                                    <HoverHint
                                      label={displayName === route.provider ? route.provider : `${displayName}\n${route.provider}`}
                                      side="top"
                                      align="start"
                                      onlyWhenTruncated
                                    >
                                      <button
                                        type="button"
                                        className={styles['nameText']}
                                        aria-label={t('pricing.view', { model: `${model.model} · ${displayName}` })}
                                        onClick={() => onModelName(model.model, route.provider)}
                                      >
                                        {displayName}
                                      </button>
                                    </HoverHint>
                                  )
                                  : (
                                    <HoverHint
                                      label={displayName === route.provider ? route.provider : `${displayName}\n${route.provider}`}
                                      side="top"
                                      align="start"
                                      onlyWhenTruncated
                                    >
                                      <span className={styles['nameText']}>{displayName}</span>
                                    </HoverHint>
                                  )}
                              {route.unpriced === true ? <UnpricedModelTag model={model.model} t={t} /> : null}
                            </span>
                          </span>
                          <span className={styles['track']}>
                            {barMax > 0 && routeBarVal > 0
                              ? (
                                <span
                                  className={styles['fill']}
                                  style={{ width: `${Math.min(100, (routeBarVal / barMax) * 100)}%` }}
                                />
                              )
                              : null}
                          </span>
                          {numsCell(route.totals)}
                          {costsAvailable(costState) && route.costExcluded === true
                            ? (
                              <span className={`${styles['rowCost']} ${styles['rowCostExcluded']}`}>
                                <ExcludedCostValue excludedCost={route.excludedCost} view={view} t={t} compact />
                              </span>
                            )
                            : <span className={styles['rowCost']}>{route.unpriced === true ? '—' : costText(route.cost)}</span>}
                        </div>
                      )
                    })}
                  </div>
                )
              }
              if (providerRows === undefined) {
                return <Fragment key={model.model}>{header}</Fragment>
              }
              return (
                <div className={styles['perfGroup']} role="listitem" key={model.model}>
                  {header}
                  {providerRows.map(provider => {
                    const subPerf = provider.perf
                    const unattributed = provider.provider === ''
                    const displayName = unattributed
                      ? t('byProvider.unattributed')
                      : localizedProviderLabel(provider.provider, providerNames?.[provider.provider], t)
                    // The unattributed remainder reconciles to the model
                    // totals but is not a route: it sinks last and draws no
                    // bar (nor stretches the scale), matching the provider
                    // list's remainder row.
                    const showBar = !unattributed && perfRanked(subPerf)
                    const nameClass = showBar ? styles['rowName'] : `${styles['rowName']} ${styles['nameGrow']}`
                    return (
                      <div
                        className={`${styles['row']} ${styles['perfSubRow']}`}
                        key={unattributed ? '\u0000' : provider.provider}
                        data-provider-subrow={unattributed ? '\u0000' : provider.provider}
                      >
                        <span className={nameClass}>
                          <span className={styles['nameLine']}>
                            {unattributed
                              ? (
                                <span className={styles['hintWrap']}>
                                  <HoverHint label={unattributedTooltip(t)} side="bottom">
                                    <span className={styles['nameText']} tabIndex={0} aria-label={displayName}>
                                      {displayName}
                                      <span className={styles['nameHint']} aria-hidden={true}>?</span>
                                    </span>
                                  </HoverHint>
                                </span>
                              )
                              : <span className={styles['nameText']} title={provider.provider}>{displayName}</span>}
                          </span>
                        </span>
                        {showBar
                          ? (
                            <span className={styles['track']}>
                              {barMax > 0
                                ? (
                                  <span
                                    className={styles['fill']}
                                    style={{ width: `${(perfBarValue(subPerf, perfSpeedMode) / barMax) * 100}%` }}
                                  />
                                )
                                : null}
                            </span>
                          )
                          : null}
                        {perfCell(subPerf)}
                      </div>
                    )
                  })}
                </div>
              )
            }
            if (kind === 'provider') {
              const provider = row as CostedProviderRow
              const unattributed = provider.provider === ''
              const filterKey = unattributed ? MISSING_PROVIDER_KEY : provider.provider
              const isSelected = selectedProvider !== undefined && selectedProvider !== '' && selectedProvider === filterKey
              const filterJump = ctrlHeld && onToggleProvider !== undefined
              const displayName = unattributed
                ? t('byProvider.unattributed')
                : localizedProviderLabel(provider.provider, providerNames?.[provider.provider], t)
              const showFilterBtn = onToggleProvider !== undefined
              const showSwitch = !unattributed && onToggleProviderCost !== undefined
              const hasExtras = showSwitch || showFilterBtn
              const costExcluded = providerCostExcluded(provider)
              const included = !costExcluded
              const isPending = pendingProviders.has(provider.provider)
              const effectiveExcludedCost = provider.excludedCost ?? (costExcluded && provider.cost > 0 ? provider.cost : undefined)
              const effectiveDisplayCost = costExcluded ? 0 : (provider.cost > 0 ? provider.cost : (provider.excludedCost ?? 0))
              const rawMultiplier = !unattributed ? providerCostMultipliers?.[provider.provider] : undefined
              const activeMultiplier = !costExcluded
                && typeof rawMultiplier === 'number'
                && Number.isFinite(rawMultiplier)
                && rawMultiplier > 0
                && Math.abs(rawMultiplier - 1) >= 1e-9
                ? rawMultiplier
                : undefined
              const rowClassName = [
                styles['row'],
                hasExtras ? styles['rowWithSwitch'] : '',
                isSelected ? styles['rowSelected'] : '',
              ].filter(Boolean).join(' ')
              return (
                <div
                  className={rowClassName}
                  role="listitem"
                  data-provider-row={filterKey}
                  data-selected={isSelected ? 'true' : undefined}
                  key={unattributed ? '\u0000' : provider.provider}
                >
                  <span
                    className={unattributed ? `${styles['rowName']} ${styles['nameDim']}` : styles['rowName']}
                    title={filterJump ? t('provider.ctrlHint') : (unattributed ? undefined : provider.provider)}
                  >
                    <span className={styles['nameLine']}>
                      {unattributed
                        ? (
                          <span className={styles['hintWrap']}>
                            <HoverHint label={unattributedTooltip(t)} side="bottom">
                              {filterJump
                                ? (
                                  <button
                                    type="button"
                                    className={`${styles['nameText']} ${styles['jumpable']}`}
                                    aria-label={t('provider.ctrlHint')}
                                    onClick={event => {
                                      event.preventDefault()
                                      onToggleProvider?.(filterKey)
                                    }}
                                  >
                                    {t('byProvider.unattributed')}
                                    <span className={styles['nameHint']} aria-hidden={true}>?</span>
                                  </button>
                                )
                                : (
                                  <span
                                    className={styles['nameText']}
                                    aria-label={t('byProvider.unattributed')}
                                    tabIndex={0}
                                  >
                                    {t('byProvider.unattributed')}
                                    <span className={styles['nameHint']} aria-hidden={true}>?</span>
                                  </span>
                                )}
                            </HoverHint>
                          </span>
                        )
                        : filterJump
                          ? (
                            <button
                              type="button"
                              className={`${styles['nameText']} ${styles['jumpable']}`}
                              aria-label={t('provider.ctrlHint')}
                              onClick={event => {
                                event.preventDefault()
                                onToggleProvider?.(filterKey)
                              }}
                            >
                              {displayName}
                            </button>
                          )
                          : <span className={styles['nameText']}>{displayName}</span>}
                      {activeMultiplier !== undefined
                        ? (
                          <span
                            className={styles['multiplierBadge']}
                            data-multiplier-badge={formatCostMultiplier(activeMultiplier)}
                            title={t('providerCost.multiplierTooltip', {
                              multiplier: formatCostMultiplier(activeMultiplier),
                              originalCost: costText(effectiveDisplayCost / activeMultiplier),
                            })}
                          >
                            ×{formatCostMultiplier(activeMultiplier)}
                          </span>
                        )
                        : null}
                    </span>
                  </span>
                  <span className={styles['track']}>
                    {barMax > 0
                      ? (
                        <span
                          className={styles['fill']}
                          style={{ width: `${(barValueOf(provider) / barMax) * 100}%` }}
                        />
                      )
                      : null}
                  </span>
                  {numsCell(provider.totals)}
                  {!unattributed && costExcluded
                    ? (
                      <span className={`${styles['rowCost']} ${styles['rowCostExcluded']}`}>
                        <ExcludedCostValue
                          excludedCost={effectiveExcludedCost}
                          available={costsAvailable(costState)}
                          view={view}
                          t={t}
                          compact
                        />
                      </span>
                    )
                    : <span className={styles['rowCost']}>{costText(effectiveDisplayCost)}</span>}
                  {showSwitch
                    ? (
                      <label className={included ? `${styles['costSwitch']} ${styles['costSwitchOn']}` : styles['costSwitch']}>
                        <Switch
                          className={styles['compactSwitch']}
                          checked={included}
                          label={t('providerCost.toggleAria', { provider: displayName })}
                          disabled={isPending}
                          onChange={nextInclude => {
                            void handleProviderToggle(provider.provider, nextInclude)
                          }}
                        />
                        <span className={styles['costSwitchLabel']} aria-hidden="true">
                          {t('providerCost.toggleLabel')}
                        </span>
                      </label>
                    )
                    : null}
                  {showFilterBtn
                    ? (
                      <button
                        type="button"
                        className={isSelected ? `${styles['filterRowBtn']} ${styles['filterRowBtnActive']}` : styles['filterRowBtn']}
                        aria-pressed={isSelected}
                        aria-label={isSelected
                          ? t('provider.clearFilterAria', { provider: displayName })
                          : t('provider.filterAria', { provider: displayName })}
                        onClick={() => onToggleProvider?.(filterKey)}
                      >
                        {isSelected ? t('provider.filteredBtn') : t('provider.filterBtn')}
                      </button>
                    )
                    : null}
                </div>
              )
            }
            const session = row as SessionUsageRow
            // A session row is jumpable when the controller lists it; the
            // click re-checks through onSessionOpen (the list may have moved
            // between hover and click).
            const jump = ctrlHeld && sessionListed !== undefined && onSessionOpen !== undefined && sessionListed(session.sessionId)
            const ch = session.contextHealth
            const isAbnormal = showContextHealth && ch !== undefined && (ch.healthLevel === 'warn' || ch.healthLevel === 'critical')
            const lossFigure = (): ReactNode => {
              if (ch === undefined) {
                return <span className={`${styles['rowCost']} ${styles['rowLossMuted']}`}>{t('session.health.unscanned')}</span>
              }
              if (!hasReliableLossAmount(ch) || ch.avoidableWaste === null) {
                return <span className={`${styles['rowCost']} ${styles['rowLossMuted']}`}>—</span>
              }
              const cur = ch.currency ?? displayCurrency
              const toneClass = ch.healthLevel === 'critical'
                ? styles['rowLossCritical']
                : ch.healthLevel === 'warn'
                  ? styles['rowLossWarn']
                  : ''
              return (
                <span className={[styles['rowCost'], toneClass].filter(Boolean).join(' ')}>
                  {formatHealthAmount(ch.avoidableWaste, cur)}
                </span>
              )
            }
            return (
              <div className={`${styles['row']} ${styles['srow']}`} role="listitem" key={session.sessionId} data-session-row={session.sessionId}>
                {/* The top line reads like every other row: name | total
                 * tokens · cache share | cost (or extra loss when sorted by loss).
                 * Abnormal rows surface a compact health pill; healthy and unscanned
                 * rows stay quiet. */}
                <div className={styles['rowTop']}>
                  <span className={styles['rowName']}>
                    <span className={styles['nameLine']}>
                      <button
                        type="button"
                        className={jump ? `${styles['nameText']} ${styles['jumpable']}` : styles['nameText']}
                        title={jump ? t('session.openHint') : undefined}
                        onClick={jump || (ctrlHeld && onSessionOpen !== undefined)
                          ? event => {
                            event.preventDefault()
                            onSessionOpen?.(session.sessionId)
                          }
                          : undefined}
                      >
                        {session.title !== undefined
                          ? session.title
                          : `${shortIdOf(session.sessionId)} · ${dayKeyOf(new Date(session.firstTime))} – ${dayKeyOf(new Date(session.lastTime))}`}
                      </button>
                      {isAbnormal && (
                        <span
                          className={[
                            styles['healthBadge'],
                            ch.healthLevel === 'critical' ? styles['healthBadgeCritical'] : styles['healthBadgeWarn'],
                          ].join(' ')}
                          data-session-health-badge={ch.healthLevel}
                        >
                          {sessionHealthBadgeText(ch, displayCurrency, t)}
                        </span>
                      )}
                      {session.childCount !== undefined && session.childCount > 0
                        ? (
                          <span
                            className={styles['badge']}
                            aria-label={t('view.subagents.nested', { count: String(session.childCount) })}
                          >
                            {t('view.subagents.nested', { count: String(session.childCount) })}
                          </span>
                        )
                        : null}
                      {session.sideCount !== undefined && session.sideCount > 0
                        ? (
                          <span
                            className={styles['badge']}
                            aria-label={t('view.side.nested', { count: String(session.sideCount) })}
                            title={session.sideCost !== undefined
                              ? t('view.side.splitTip', {
                                  main: costText(Math.max(0, session.cost - session.sideCost)),
                                  side: costText(session.sideCost),
                                })
                              : undefined}
                          >
                            {t('view.side.nested', { count: String(session.sideCount) })}
                          </span>
                        )
                        : null}
                      {session.origin === 'side'
                        ? (
                          <span className={styles['badge']} aria-label={t('view.side.badge')}>
                            {t('view.side.badge')}
                          </span>
                        )
                        : null}
                    </span>
                  </span>
                  {numsCell(session.totals)}
                  {active === 'loss'
                    ? lossFigure()
                    : <span className={styles['rowCost']}>{costText(session.cost)}</span>}
                </div>
                <div className={styles['rowSub']}>
                  {session.cwd === undefined ? t('session.untitledDir') : dirTailOf(belongedCwdOf(session.cwd))}
                  {' · '}
                  {relativeTimeOf(session.lastTime, t)}
                  {session.executionTiming !== undefined && (session.executionTiming.wallMs > 0 || session.executionTiming.turns > 0)
                    ? (() => {
                        const et = session.executionTiming
                        const samples = session.totals.perfStreamCount ?? 0
                        const avgTtftMs = samples > 0 && session.totals.perfStreamFirstMsSum !== undefined
                          ? session.totals.perfStreamFirstMsSum / samples
                          : (et.steps > 0 && et.ttftMs > 0 ? et.ttftMs / et.steps : undefined)
                        const summaryParts: string[] = []
                        if (et.wallMs > 0) summaryParts.push(formatDuration(et.wallMs))
                        if (et.turns > 0) summaryParts.push(t('session.timing.turnsShort', { turns: String(et.turns) }))
                        const tipParts: string[] = []
                        if (et.wallMs > 0) tipParts.push(t('session.timing.tipWall', { duration: formatDuration(et.wallMs) }))
                        if (et.llmMs > 0) tipParts.push(t('session.timing.tipLlm', { duration: formatDuration(et.llmMs) }))
                        if (et.toolMs > 0) tipParts.push(t('session.timing.tipTool', { duration: formatDuration(et.toolMs) }))
                        if (avgTtftMs !== undefined) tipParts.push(t('session.timing.tipTtft', { duration: formatTtft(avgTtftMs) }))
                        if (et.turns > 0 || et.steps > 0) {
                          tipParts.push(t('session.timing.tipTurnsSteps', { turns: String(et.turns), steps: String(et.steps) }))
                        }
                        if (et.contributingSessions > 1) {
                          tipParts.push(t('session.timing.tipMergedNote'))
                        }
                        return (
                          <>
                            {' · '}
                            <HoverHint label={tipParts.join(' · ')} side="top" maxWidth={360}>
                              <span className={styles['rowTiming']} data-session-timing-pill="">
                                {summaryParts.join(' · ')}
                              </span>
                            </HoverHint>
                          </>
                        )
                      })()
                    : null}
                </div>
              </div>
            )
          })}
      </div>
    </div>
  )
}
