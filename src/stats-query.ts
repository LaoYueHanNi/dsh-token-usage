/**
 * Shared stats query, filtering, and project-attribution helpers reused by
 * `/token-usage/stats`, `/token-usage/export`, and the `token_usage_stats`
 * agent tool so all three read paths share identical definitions.
 *
 * @module token-usage/stats-query
 */

import { consoleLogger, type LoggerLike } from './log.ts'
import { comparisonRangeOf, daysInclusive, shiftDay } from './bill-share.ts'
import { localDayAndMonthKeys } from './budget.ts'
import { belongedCwdOf, dirTailOf } from './project-rows.ts'
import { readPricingContext, resolveRate, type PricingContext } from './pricing.ts'
import { readCachedRecords } from './record-cache.ts'
import { SessionMetaStore } from './session-meta.ts'
import {
  attachCosts,
  buildHeatmapDays,
  buildLineageIndex,
  buildPeriodTotals,
  buildSummary,
  dayRangeFilter,
  filterRecordsByRange,
  filterRecordsBySessions,
  filterSummary,
  lineageRootOf,
  resolveSessionScope,
  summarizeRecords,
  summaryForSessions,
  type RateResolver,
  type SessionMetaEntry,
} from './stats.ts'
import { effectiveModelOf, type UsageRecord } from './usage-record.ts'
import {
  MISSING_PROVIDER_KEY,
  UNPRICED_KEY,
  type AvailableProviderOption,
  type ChildGroup,
  type CostedSummary,
  type PeakRuleOverride,
  type PeriodCompareMode,
  type PeriodComparison,
  type StatsScope,
  type TokenSummary,
  type UsageHeatmapDay,
  type UsageProviderRow,
  type UsageSessionRow,
} from './wire.ts'

/** Span (in days before `heatmapEndDay`) covered by the multi-week heatmap
 * payload: 371 inclusive days = 53 full weeks so any weekday alignment yields
 * at least 52 complete Monday–Sunday columns. */
const HEATMAP_LOOKBACK_DAYS = 370
/** Threshold for anchoring the heatmap to today vs. a historical `to` bound. */
const HEATMAP_ANCHOR_WINDOW_DAYS = 363
/** Maximum bounded window span (inclusive days) for computing KPI previous-period comparison. */
const MAX_PERIOD_COMPARISON_DAYS = 366

/** A day query key must be exactly `YYYY-MM-DD`. */
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/u

/** Whether a day key identifies a real Gregorian calendar day. */
export function isRealCalendarDay(day: string): boolean {
  if (!DAY_KEY.test(day)) return false
  const year = Number(day.slice(0, 4))
  const month = Number(day.slice(5, 7))
  const dayOfMonth = Number(day.slice(8, 10))
  if (year === 0) return false
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, dayOfMonth)
  return date.getUTCFullYear() === year && date.getUTCMonth() + 1 === month && date.getUTCDate() === dayOfMonth
}

/** Sentinel query value representing sessions without a working directory. */
export const UNTITLED_PROJECT_KEY = '__untitled__'

/**
 * Whether every present day key is a real Gregorian day and ordered (`from <= to`).
 * @param from - optional inclusive start day key.
 * @param to - optional inclusive end day key.
 * @returns true when all present bounds are valid and ordered.
 */
export function isValidDayRange(from: string | undefined, to: string | undefined): boolean {
  if (from !== undefined && !isRealCalendarDay(from)) return false
  if (to !== undefined && !isRealCalendarDay(to)) return false
  if (from !== undefined && to !== undefined && from > to) return false
  return true
}

/**
 * Create a per-directory cached {@link SessionMetaStore} lookup so repeated
 * queries avoid re-parsing unchanged `sessions.json` files.
 * @param logger - diagnostic sink.
 * @returns lookup function keyed by data directory.
 */
export function createMetaStoreReader(logger: LoggerLike = consoleLogger): (dataDir: string) => SessionMetaStore {
  const metaStores = new Map<string, SessionMetaStore>()
  return (dataDir: string): SessionMetaStore => {
    const existing = metaStores.get(dataDir)
    if (existing !== undefined) return existing
    const created = new SessionMetaStore(dataDir, logger)
    metaStores.set(dataDir, created)
    return created
  }
}

/**
 * Build the per-record rate resolver from a loaded {@link PricingContext}.
 * @param context - loaded pricing feed and alias map.
 * @returns rate resolver passed to {@link buildSummary} and {@link summarizeRecords}.
 */
export function createPricingRateResolver(context: PricingContext): RateResolver {
  return (record) => {
    const rules = context.ratesForModel(effectiveModelOf(record), record.provider)
    if (rules === undefined) return UNPRICED_KEY
    const tokens = record.usage
    const contextSize = tokens === undefined
      ? 0
      : tokens.inputTokens + (tokens.cacheReadTokens ?? 0) + (tokens.cacheWriteTokens ?? 0)
    return resolveRate(rules, record.time, contextSize).key
  }
}

/**
 * Resolve the project bucket name (directory tail after worktree folding, or `''`
 * when no `cwd` is recorded) for one session via its subagent lineage root.
 * @param sessionId - session id to attribute.
 * @param parentOf - child-to-parent lineage index from {@link buildLineageIndex}.
 * @param meta - session metadata map.
 * @returns project bucket key (`''` for unattributed sessions).
 */
export function sessionProjectName(
  sessionId: string,
  parentOf: ReadonlyMap<string, string>,
  meta: ReadonlyMap<string, SessionMetaEntry>,
): string {
  const root = lineageRootOf(parentOf, sessionId)
  const cwd = meta.get(root)?.cwd ?? meta.get(sessionId)?.cwd
  if (cwd === undefined || cwd === '') return ''
  return dirTailOf(belongedCwdOf(cwd))
}

/**
 * Resolve every session id (root + subagent descendants) belonging to `projectKey`.
 * @param projectKey - directory tail or {@link UNTITLED_PROJECT_KEY}.
 * @param meta - session metadata map.
 * @param bySession - whole-log session cells.
 * @param allRecords - optional raw records to discover sessions absent from `meta` / `bySession`.
 * @returns deduplicated list of matching session ids.
 */
export function resolveProjectSessionIds(
  projectKey: string,
  meta: ReadonlyMap<string, SessionMetaEntry>,
  bySession: readonly UsageSessionRow[],
  allRecords?: readonly UsageRecord[],
): string[] {
  const wantedProject = projectKey === UNTITLED_PROJECT_KEY ? '' : projectKey
  const parentOf = buildLineageIndex(meta)
  const matchedSessions = new Set<string>()
  for (const id of meta.keys()) {
    if (sessionProjectName(id, parentOf, meta) === wantedProject) matchedSessions.add(id)
  }
  for (const cell of bySession) {
    if (sessionProjectName(cell.sessionId, parentOf, meta) === wantedProject) matchedSessions.add(cell.sessionId)
  }
  if (allRecords !== undefined) {
    for (const rec of allRecords) {
      if (rec.sessionId !== '' && sessionProjectName(rec.sessionId, parentOf, meta) === wantedProject) {
        matchedSessions.add(rec.sessionId)
      }
    }
  }
  return [...matchedSessions]
}

/** Throw when `signal` has been aborted. */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('operation aborted')
  }
}

/** Input options for {@link loadCostedStats}. */
export interface LoadCostedStatsOptions {
  dataDir: string
  isCurrentDir: () => boolean
  metaStoreOf: (dataDir: string) => SessionMetaStore
  from?: string
  to?: string
  /** Optional alignment strategy for `periodComparison` (defaults to `'contiguous'`). */
  compare?: PeriodCompareMode
  model?: string
  provider?: string
  project?: string
  root?: string
  scope?: StatsScope
  includeChildren?: boolean
  sessionIds?: readonly string[]
  childGroups?: readonly ChildGroup[]
  needAllRecords?: boolean
  excludedCostProviders?: ReadonlySet<string>
  providerCostMultipliers?: ReadonlyMap<string, number>
  peakRules?: readonly PeakRuleOverride[]
  /** Runtime routeKey → canonicalProviderId aliases inferred from provider base URLs. */
  providerPricingAliases?: Readonly<Record<string, string>>
  /** Whether to compute multi-week `heatmapDays` for whole-scope views (default `true`). */
  includeHeatmap?: boolean
  /** Whether to compute `periodComparison` for bounded whole-scope ranges (default `true`). */
  includeComparison?: boolean
  /** Anchor wall-clock timestamp so rollup day boundary matches caller's budget/date evaluation. */
  nowMs?: number
  logger?: LoggerLike
  signal?: AbortSignal
}

/** Resolved costed stats bundle produced by {@link loadCostedStats}. */
export interface LoadedCostedStats {
  dataDir: string
  meta: Map<string, SessionMetaEntry>
  context: PricingContext
  resolve: RateResolver
  whole: TokenSummary & {
    dataDir: string
    costState?: CostedSummary['costState']
    contextHealthBySession?: Record<string, import('./wire.ts').ContextHealthRollupSummary>
  }
  summary: CostedSummary
  /** Provider filter options ordered by pre-provider-filter token usage descending. */
  availableProviders: AvailableProviderOption[]
  sessionIds: readonly string[]
  childGroups: readonly ChildGroup[]
  allRecords: UsageRecord[] | undefined
  scoped: UsageRecord[] | undefined
  projectSessionIds: readonly string[] | undefined
  /** Multi-week daily activity matrix for whole-scope stats views. */
  heatmapDays: UsageHeatmapDay[] | undefined
  /** Inclusive right-end local day (`YYYY-MM-DD`) of `heatmapDays`. */
  heatmapEndDay: string | undefined
  /** Equal-length previous-period comparison for bounded whole-scope ranges. */
  periodComparison: PeriodComparison | undefined
}

/** Lightweight stats context for `fields=alerts`: skips filtered summary & cost attachment. */
export interface LoadedAlertsStatsBase {
  dataDir: string
  meta: Map<string, SessionMetaEntry>
  context: PricingContext
  resolve: RateResolver
  whole: TokenSummary & {
    dataDir: string
    costState?: CostedSummary['costState']
    contextHealthBySession?: Record<string, import('./wire.ts').ContextHealthRollupSummary>
  }
  sessionIds: readonly string[]
  childGroups: readonly ChildGroup[]
  allRecords: UsageRecord[] | undefined
  scoped: UsageRecord[] | undefined
}

/**
 * Load metadata, pricing context, cached usage records, and whole rollup
 * without running filtered summary folding or `attachCosts` (used by the
 * lightweight `fields=alerts` fast path and reused by {@link loadCostedStats}).
 */
export async function loadAlertsStatsBase(options: LoadCostedStatsOptions): Promise<LoadedAlertsStatsBase> {
  const logger = options.logger ?? consoleLogger
  const { dataDir, signal } = options
  throwIfAborted(signal)

  const metaIndex = await options.metaStoreOf(dataDir).read()
  throwIfAborted(signal)
  const meta = new Map<string, SessionMetaEntry>(Object.entries(metaIndex))

  let sessionIds = options.sessionIds ?? []
  let childGroups = options.childGroups ?? []
  if (options.root !== undefined) {
    const resolved = resolveSessionScope(meta, options.root, options.scope ?? 'self', options.includeChildren ?? false)
    sessionIds = resolved.sessionIds
    childGroups = resolved.childGroups
  }

  const context = await readPricingContext(dataDir, logger, options.peakRules, options.providerPricingAliases)
  throwIfAborted(signal)
  const resolve = createPricingRateResolver(context)

  const activeProvider = options.provider !== undefined && options.provider !== '' ? options.provider : undefined
  const shouldReadRecords = options.needAllRecords === true
    || sessionIds.length > 0
    || childGroups.length > 0
    || options.project !== undefined
    || activeProvider !== undefined
  const allRecords = shouldReadRecords
    ? await readCachedRecords(dataDir, undefined, logger)
    : undefined
  throwIfAborted(signal)

  const scoped = sessionIds.length > 0 && allRecords !== undefined
    ? filterRecordsBySessions(allRecords, sessionIds)
    : undefined

  const now = options.nowMs !== undefined ? () => new Date(options.nowMs!) : undefined
  const whole = await buildSummary(dataDir, now, resolve, logger, {
    fingerprint: context.fingerprint,
    isCurrent: async () => options.isCurrentDir()
      && (await readPricingContext(dataDir, logger, options.peakRules, options.providerPricingAliases)).fingerprint === context.fingerprint,
  })
  throwIfAborted(signal)

  return {
    dataDir,
    meta,
    context,
    resolve,
    whole,
    sessionIds,
    childGroups,
    allRecords,
    scoped,
  }
}

function providerUsageTokens(row: UsageProviderRow): number {
  return row.totals.inputTokens
    + row.totals.outputTokens
    + row.totals.cacheReadTokens
    + row.totals.cacheWriteTokens
}

function buildAvailableProviders(rows: readonly UsageProviderRow[]): AvailableProviderOption[] {
  return [...rows]
    .sort((left, right) =>
      (left.provider === '' ? 1 : 0) - (right.provider === '' ? 1 : 0)
        || providerUsageTokens(right) - providerUsageTokens(left)
        || right.totals.requests - left.totals.requests
        || left.provider.localeCompare(right.provider))
    .map(row => ({ id: row.provider === '' ? MISSING_PROVIDER_KEY : row.provider }))
}

/**
 * Load metadata, pricing context, raw/rollup usage, apply scope/project/date/model/provider
 * filters, and attach costs using the canonical stats-route semantics.
 * @param options - query and cancellation options.
 * @returns resolved metadata, pricing context, whole summary, and filtered costed summary.
 */
export async function loadCostedStats(options: LoadCostedStatsOptions): Promise<LoadedCostedStats> {
  const baseLoaded = await loadAlertsStatsBase(options)
  const { dataDir, meta, context, resolve, whole, sessionIds, allRecords, scoped } = baseLoaded
  const { table: pricing, canonical } = context
  const activeProvider = options.provider !== undefined && options.provider !== '' ? options.provider : undefined

  let base: TokenSummary & { dataDir: string; costState?: CostedSummary['costState'] }
  let projectSessionIds: readonly string[] | undefined
  if (scoped !== undefined) {
    base = {
      dataDir,
      ...(whole.costState === 'history-incomplete'
        ? summaryForSessions(whole, sessionIds)
        : summarizeRecords(scoped, resolve)),
    }
  } else if (options.project !== undefined) {
    projectSessionIds = resolveProjectSessionIds(options.project, meta, whole.bySession, allRecords)
    base = {
      dataDir,
      ...(whole.costState === 'history-incomplete' || allRecords === undefined
        ? summaryForSessions(whole, projectSessionIds)
        : summarizeRecords(filterRecordsBySessions(allRecords, projectSessionIds), resolve)),
    }
  } else {
    base = whole
  }

  // Derive provider filter candidates before applying the provider filter so
  // selecting one provider never collapses the dropdown to a single option.
  const preProvider = filterSummary(base, options.from, options.to, options.model, canonical)
  const availableProviders = buildAvailableProviders(preProvider.byProvider)

  let filteredBase: TokenSummary & { dataDir: string; costState?: CostedSummary['costState'] } = base
  if (activeProvider !== undefined && whole.costState !== 'history-incomplete' && allRecords !== undefined) {
    const scopeRecords = scoped !== undefined
      ? scoped
      : projectSessionIds !== undefined
        ? filterRecordsBySessions(allRecords, projectSessionIds)
        : allRecords
    const providerRecords = filterRecordsByRange(
      scopeRecords,
      undefined,
      dayRangeFilter(undefined, undefined, undefined, undefined, activeProvider),
    )
    filteredBase = {
      dataDir,
      ...summarizeRecords(providerRecords, resolve),
    }
  }

  const summary = attachCosts(
    {
      ...filterSummary(filteredBase, options.from, options.to, options.model, canonical, activeProvider),
      ...(whole.costState !== undefined ? { costState: whole.costState } : {}),
    },
    pricing,
    canonical,
    context,
    options.excludedCostProviders,
    options.providerCostMultipliers,
  )

  let heatmapDays: UsageHeatmapDay[] | undefined
  let heatmapEndDay: string | undefined
  let periodComparison: PeriodComparison | undefined
  if (scoped === undefined) {
    const to = options.to !== undefined && options.to !== '' ? options.to : undefined
    if (options.includeHeatmap !== false) {
      const today = localDayAndMonthKeys(options.nowMs ?? Date.now()).day
      const anchorFloor = shiftDay(today, -HEATMAP_ANCHOR_WINDOW_DAYS)
      heatmapEndDay = to !== undefined && (to > today || to < anchorFloor) ? to : today
      const heatmapStartDay = shiftDay(heatmapEndDay, -HEATMAP_LOOKBACK_DAYS)
      heatmapDays = buildHeatmapDays({
        rateRows: filteredBase.rateRows,
        from: heatmapStartDay,
        to: heatmapEndDay,
        costState: summary.costState,
        pricing,
        canonical,
        context,
        ...(options.model !== undefined && options.model !== '' ? { model: options.model } : {}),
        ...(activeProvider !== undefined ? { provider: activeProvider } : {}),
        ...(options.excludedCostProviders !== undefined ? { excludedCostProviders: options.excludedCostProviders } : {}),
        ...(options.providerCostMultipliers !== undefined ? { providerCostMultipliers: options.providerCostMultipliers } : {}),
      })
    }

    const from = options.from !== undefined && options.from !== '' ? options.from : undefined
    if (options.includeComparison !== false && from !== undefined && to !== undefined) {
      const spanDays = daysInclusive(from, to)
      if (spanDays >= 1 && spanDays <= MAX_PERIOD_COMPARISON_DAYS) {
        const previousRange = comparisonRangeOf(from, to, options.compare)
        const previous = buildPeriodTotals({
          rateRows: filteredBase.rateRows,
          from: previousRange.from,
          to: previousRange.to,
          costState: summary.costState,
          pricing,
          canonical,
          context,
          ...(options.model !== undefined && options.model !== '' ? { model: options.model } : {}),
          ...(activeProvider !== undefined ? { provider: activeProvider } : {}),
          ...(options.excludedCostProviders !== undefined ? { excludedCostProviders: options.excludedCostProviders } : {}),
          ...(options.providerCostMultipliers !== undefined ? { providerCostMultipliers: options.providerCostMultipliers } : {}),
        })
        periodComparison = {
          currentFrom: from,
          currentTo: to,
          spanDays,
          previousFrom: previousRange.from,
          previousTo: previousRange.to,
          previousTotal: previous.total,
          ...(previous.cost !== undefined ? { previousCost: previous.cost } : {}),
        }
      }
    }
  }

  return {
    ...baseLoaded,
    summary,
    availableProviders,
    projectSessionIds,
    heatmapDays,
    heatmapEndDay,
    periodComparison,
  }
}
