/**
 * The stats HTTP route of the token-usage plugin: a webServer exact route
 * serving the JSON summary at `/token-usage/stats` for the web settings page.
 * The /api prefix is owned by the browser-transport connection plugin and its
 * RPC method table is closed, so the plugin data channel is its own route.
 *
 * @module token-usage/stats-route
 */

import type { IncomingMessage } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { RouteAdmission } from './route-admission.ts'
import type { MigrationProgress } from './migrate.ts'
import { consoleLogger, type LoggerLike } from './log.ts'
import { readPricingContext, resolveRate } from './pricing.ts'
import type { PricingContext } from './pricing.ts'
import { aggregateRequestTiming, attachCosts, buildGlobalContextHealthOverview, buildLineageIndex, buildSessionRows, buildSubagentRoster, buildSummary, filterRecordsBySessions, filterSummary, lineageRootOf, requestSeriesSplitOf, resolveSessionScope, SESSION_ROW_LIMIT, summarizeRecords, summaryForSessions } from './stats.ts'
import type { RateResolver, SessionMetaEntry } from './stats.ts'
import { buildSessionRequestDetails } from './session-request-details.ts'
import type { LiveSnapshot } from './request-observe.ts'
import { readCachedRecords } from './record-cache.ts'
import { SessionMetaStore } from './session-meta.ts'
import { readSyncState } from './sync-state.ts'
import { belongedCwdOf, dirTailOf, projectRowsOf } from './project-rows.ts'
import { bucketSeries, pointsOfBuckets, sequenceSeries } from './trend-bucket.ts'
import { evaluateBudgetSnapshot, hasConfiguredBudget, localDayAndMonthKeys } from './budget.ts'
import { activePeakScheduleOf, decodeChildGroups, decodeSessionScope, decodeStatsScope, DIR_GUARD_PATH, FULL_SYNC_PATH, MIGRATION_PATH, PRICING_PATH, STATS_PATH, UNPRICED_KEY } from './wire.ts'
import type { ActivePeakSchedule, BudgetConfig, BudgetSnapshot, ChildGroup, ChildTiming, ChildUsageSummary, CostedSummary, DirectoryGuardView, DisplayCurrency, FullSyncView, PricingOverviewPayload, PricingTable, RequestPoint, SessionAuxSummary, SessionContextHealthSnapshot, SessionRequestDetails, SessionUsageRow, StatsFields, StatsPayload, StatsScope, SubagentRoster, TokenSummary } from './wire.ts'
import { effectiveModelOf, type UsageRecord } from './usage-record.ts'
import { AssociationError } from './pricing-associations.ts'
import { PRICING_SYNC_PATH, type PricingSyncResult } from './wire.ts'

/** The stats endpoint path, exported for tests and the client half. */
export { STATS_PATH } from './wire.ts'

/** The migration-progress endpoint path, exported for the client half. */
export { MIGRATION_PATH } from './wire.ts'

/** The directory-guard endpoint path, exported for the client half. */
export { DIR_GUARD_PATH } from './wire.ts'

/** The full-sync endpoint path, exported for the client half. */
export { FULL_SYNC_PATH } from './wire.ts'

/** The pricing-overview endpoint path, exported for the client half. */
export { PRICING_PATH } from './wire.ts'

/** A day query key must be exactly `YYYY-MM-DD`. */
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/u

/**
 * One filter dimension of the stats request: undefined when absent or blank,
 * the raw string otherwise. A scope-rule read carries `root` + `scope` and
 * is expanded server-side; the legacy `sessionIds` / `childGroups` lists are
 * read straight off the query for older clients and tests. The session
 * table's fold is NOT a query dimension: rows always fold over subagent
 * subtrees (see buildSessionRows), so no switch refetches.
 */
interface RawFilter {
  from: string | undefined
  to: string | undefined
  model: string | undefined
  /** Selected project bucket key (directory tail after worktree folding, or
   * `UNTITLED_PROJECT_KEY` for sessions without a recorded `cwd`). */
  project: string | undefined
  /** Set when the caller used the scope-rule form (`root` + `scope`). The
   * host expands it into `sessionIds` / `childGroups` from its metadata
   * lineage index; the explicit-id form above is the legacy path. */
  root: string | undefined
  scope: StatsScope
  sessionIds: readonly string[]
  childGroups: readonly ChildGroup[]
  fields: StatsFields
}

/** Sentinel query value representing sessions without a working directory. */
export const UNTITLED_PROJECT_KEY = '__untitled__'

/** Read the filter query parameters off the request URL. */
function readFilters(req: IncomingMessage): RawFilter {
  const params = new URL(req.url ?? '/', 'http://localhost').searchParams
  const pick = (key: string): string | undefined => {
    const value = params.get(key)
    return value === null || value === '' ? undefined : value
  }
  const fields = pick('fields')
  const scopeRule = decodeStatsScope(params)
  return {
    from: pick('from'),
    to: pick('to'),
    model: pick('model'),
    project: pick('project'),
    root: scopeRule?.root,
    scope: scopeRule?.scope ?? 'self',
    sessionIds: decodeSessionScope(params),
    childGroups: decodeChildGroups(params),
    fields: fields === 'chip' || fields === 'session' ? fields : 'full',
  }
}

/** Whether every present day key is well-formed and ordered. */
function isValidRange(filter: RawFilter): boolean {
  if (filter.from !== undefined && !DAY_KEY.test(filter.from)) return false
  if (filter.to !== undefined && !DAY_KEY.test(filter.to)) return false
  if (filter.from !== undefined && filter.to !== undefined && filter.from > filter.to) return false
  return true
}

/**
 * Whether a request may read the stats: same-origin browser fetches only.
 * Browsers send `Sec-Fetch-Site` on cross-origin requests; a cross-site value
 * (or a cross-site GET from a page on another origin) is refused. The header
 * is absent for non-browser clients (curl, tests), which are allowed.
 * @param req - the incoming request.
 * @returns whether the request originates from the served page.
 */
export function isSameOriginFetch(req: IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site']
  if (site === undefined) return true
  return site === 'same-origin' || site === 'none'
}

/** Host admission handed to a route factory; see {@link routeRejection}. */
export interface RouteGuardOptions {
  /**
   * The composition's admission check (`connection.admit`, adapted by
   * `connectionAdmissionOf`). Omitted by unit callers, which leaves the
   * same-origin guard alone.
   */
  admission?: RouteAdmission
}

/**
 * Whether a request may reach a route handler: the host's admission verdict
 * first, then this plugin's own same-origin guard as the second fence.
 * @param req - the incoming request.
 * @param admission - the host admission check, when the composition has one.
 * @returns the status refusing the request, or `undefined` when it may proceed.
 */
export function routeRejection(req: IncomingMessage, admission?: RouteAdmission): number | undefined {
  const host = admission?.(req)
  if (host !== undefined) return host
  return isSameOriginFetch(req) ? undefined : 403
}

/** Plain-text headers of a refused request; a refusal is never cacheable. */
export const REFUSAL_HEADERS = {
  'content-type': 'text/plain; charset=utf-8',
  'cache-control': 'no-store',
} as const

/**
 * The plain-text body answering a refusal status, mirroring the connection
 * package's own `/api` answers.
 * @param status - the refusal status the route is answering with.
 * @returns `unauthorized` for 401, `service unavailable` for 503, `forbidden` otherwise.
 */
export function refusalText(status: number): string {
  if (status === 401) return 'unauthorized'
  if (status === 503) return 'service unavailable'
  return 'forbidden'
}

/**
 * The machine error code a JSON route answers a refusal with.
 * @param status - the refusal status the route is answering with.
 * @returns the `error` code naming that refusal.
 */
export function refusalCode(status: number): string {
  if (status === 401) return 'unauthorized'
  if (status === 503) return 'admission-unavailable'
  return 'forbidden'
}

/** How the route resolves the display currency per request; a thunk so a
 * live settings change (the region pick) lands without rebuilding the route. */
export interface StatsRouteOptions {
  currency?: () => DisplayCurrency
  /** Host admission check; omitted leaves the same-origin guard alone. */
  admission?: RouteAdmission
  /** Reads the data directory's provider-name registry (route key → latest
   * display name) for the payload's `providerNames`; omitted serves the
   * payload without it and the client falls back to the raw keys. */
  providerNames?: () => Promise<Readonly<Record<string, string>>>
  /** Diagnostic sink for data reads; defaults to console. */
  logger?: LoggerLike
  /** Reads the live request-pool display cap (default `REQUEST_POOL_LIMIT` = 20)
   * per request, so a settings update lands without re-registering the route. */
  requestPoolLimit?: () => number
  /** The live request observer backing the usage tab's request pool. A host
   * without an observer (headless, or attached before this seam existed)
   * omits it and `fields=session` reads degrade to settled-only details. */
  live?: () => {
    snapshot: (sessionIds: readonly string[], asOf?: number) => LiveSnapshot
    capability: SessionRequestDetails['liveCapability']
  }
  /** Optional Beta gate for single-session and global context health features.
   * When provided and returning `false`, the route omits `contextHealth`,
   * `contextHealthOverview`, and per-row `contextHealth` summaries. Defaults to
   * enabled (`true`) when omitted so unit callers remain backward-compatible. */
  contextHealthEnabled?: () => boolean
  /** Optional single-session runtime context health provider (`fields=session` only). */
  contextHealth?: (input: {
    sessionId: string
    records: readonly UsageRecord[]
    pricing: PricingContext
    currency: DisplayCurrency
    costState: CostedSummary['costState']
  }) => Promise<SessionContextHealthSnapshot | undefined>
  /** Reads the live spending-budget config per request so updates take effect without rebuilding the route. */
  budgetConfig?: () => BudgetConfig | undefined
}

/** Live progress of a data-directory relocation; undefined when none runs. */
export type MigrationStatus = MigrationProgress | undefined

/**
 * Build the migration-progress route the browser card polls while a move
 * runs. Read-only by construction: it answers the shared status object and
 * nothing else.
 * @param status - reads the live migration state.
 * @param options - the host admission check; omitted leaves the same-origin guard alone.
 * @returns the exact GET route answering the progress JSON.
 */
export function createMigrationRoute(status: () => MigrationStatus, options: RouteGuardOptions = {}): WebRoute {
  return {
    kind: 'exact',
    path: MIGRATION_PATH,
    handler: (req, res) => {
      const rejection = routeRejection(req, options.admission)
      if (rejection !== undefined) {
        res.writeHead(rejection, REFUSAL_HEADERS)
        res.end(refusalText(rejection))
        return
      }
      if (req.method !== 'GET') {
        res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('method not allowed')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(status() ?? null))
    },
  }
}

/**
 * Build the directory-guard route the browser card consults before saving a
 * staged directory edit: the settings wire never delivers a refused write's
 * reason, so the card asks here whether the save would be refused and shows
 * the verdict's count itself. Read-only by construction: it answers the
 * caller's judge verdict and writes nothing.
 * @param judge - answers the verdict for one proposed stored path
 * (`undefined` when the save would clear the override).
 * @param options - the host admission check; omitted leaves the same-origin guard alone.
 * @returns the exact GET route answering the verdict JSON.
 */
export function createDirectoryGuardRoute(judge: (proposed: string | undefined) => DirectoryGuardView, options: RouteGuardOptions = {}): WebRoute {
  return {
    kind: 'exact',
    path: DIR_GUARD_PATH,
    handler: (req, res) => {
      const rejection = routeRejection(req, options.admission)
      if (rejection !== undefined) {
        res.writeHead(rejection, REFUSAL_HEADERS)
        res.end(refusalText(rejection))
        return
      }
      if (req.method !== 'GET') {
        res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('method not allowed')
        return
      }
      const params = new URL(req.url ?? '/', 'http://localhost').searchParams
      const raw = params.get('path')
      // A blank path is the clear-back-to-default gesture, not a stored ''.
      const proposed = raw === null || raw === '' ? undefined : raw
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(judge(proposed)))
    },
  }
}

/** How the pricing-overview route resolves the display currency per
 * request; a thunk so a live settings change (the region pick) lands without
 * rebuilding the route — same contract as {@link StatsRouteOptions}. */
export interface PricingRouteOptions {
  currency?: () => DisplayCurrency
  /** Diagnostic sink for data reads; defaults to console. */
  logger?: LoggerLike
  /** Host admission check; omitted leaves the same-origin guard alone. */
  admission?: RouteAdmission
}

/**
 * Manual refresh uses the host's saved source, never a client-supplied URL.
 * @param sync - runs one mirror refresh for the host's saved source.
 * @param options - the host admission check; omitted leaves the same-origin guard alone.
 * @returns the exact POST route answering the sync result JSON.
 */
export function createPricingSyncRoute(sync: () => Promise<PricingSyncResult>, options: RouteGuardOptions = {}): WebRoute {
  return {
    kind: 'exact',
    path: PRICING_SYNC_PATH,
    handler: async (req, res) => {
      const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
      const rejection = routeRejection(req, options.admission)
      if (rejection !== undefined) {
        res.writeHead(rejection, headers)
        res.end(JSON.stringify({ error: refusalCode(rejection) }))
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { ...headers, allow: 'POST' })
        res.end(JSON.stringify({ error: 'method-not-allowed' }))
        return
      }
      try {
        const result = await sync()
        res.writeHead(200, headers)
        res.end(JSON.stringify(result))
      } catch (error: unknown) {
        res.writeHead(error instanceof AssociationError ? error.statusCode : 502, headers)
        res.end(JSON.stringify({ error: error instanceof AssociationError ? error.code : 'sync-failed' }))
      }
    },
  }
}

/**
 * Build the pricing-overview route the settings page's overview dialog reads:
 * the full cloud-mirror model list in its model-row shape (modelId + aliasPatterns
 * + family + rules, never flattened into the alias-keyed table). The overview
 * is deliberately filter-free — it serves every model the mirror carries, so
 * it takes no query parameters and stays independent of the stats filters.
 * @param dir - reads the directory currently in force (per request, so a
 * settings-driven move starts answering from the new location at once).
 * @param options - the currency thunk; defaults to CNY (the domestic default).
 * @returns the exact GET route serving the overview JSON.
 */
export function createPricingRoute(dir: () => string, options: PricingRouteOptions = {}): WebRoute {
  const logger = options.logger ?? consoleLogger
  return {
    kind: 'exact',
    path: PRICING_PATH,
    handler: async (req, res) => {
      const rejection = routeRejection(req, options.admission)
      if (rejection !== undefined) {
        res.writeHead(rejection, REFUSAL_HEADERS)
        res.end(refusalText(rejection))
        return
      }
      if (req.method !== 'GET') {
        res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('method not allowed')
        return
      }
      try {
        const dataDir = dir()
        const context = await readPricingContext(dataDir, logger)
        const { models, usdExchangeRate } = context
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({
          models,
          ...(context.feedVersion !== undefined ? { feedVersion: context.feedVersion } : {}),
          costState: context.available ? 'ready' : 'pricing-unavailable',
          ...(context.unavailableReason !== undefined ? { pricingUnavailableReason: context.unavailableReason } : {}),
          currency: options.currency?.() ?? 'CNY',
          usdExchangeRate,
        } satisfies PricingOverviewPayload))
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }
}

/**
 * Outcome of one manual full-sync trigger.
 * - `started: true` — the run kicked off; the next poll will see the live counts.
 * - `started: false, reason: 'already-running'` — a run is still in flight;
 *   the card surfaces this as the button's disabled state and a 409 response.
 */
export type FullSyncTrigger =
  | { started: true }
  | { started: false; reason: 'already-running' }

/**
 * Build the full-sync route backing the card's manual "scan again" button.
 * The handler is small by design: it only owns the request/response shape
 * (GET polls the live status, POST kicks off a run). The actual scan lives
 * on the host half and updates the shared status object, which `status()`
 * reads. The scan is fire-and-forget on POST so the request never blocks
 * behind a long walk; the card polls until the status leaves `running`.
 * @param status - reads the shared status (the same view the card renders).
 * @param trigger - kicks off a new run when the host is idle.
 * @param options - the host admission check; omitted leaves the same-origin guard alone.
 * @returns the exact route serving both methods.
 */
export function createFullSyncRoute(
  status: () => FullSyncView,
  trigger: () => FullSyncTrigger,
  options: RouteGuardOptions = {},
): WebRoute {
  return {
    kind: 'exact',
    path: FULL_SYNC_PATH,
    handler: (req, res) => {
      const rejection = routeRejection(req, options.admission)
      if (rejection !== undefined) {
        res.writeHead(rejection, REFUSAL_HEADERS)
        res.end(refusalText(rejection))
        return
      }
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify(status()))
        return
      }
      if (req.method === 'POST') {
        const result = trigger()
        if (!result.started) {
          res.writeHead(409, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: result.reason }))
          return
        }
        res.writeHead(202, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ status: 'running' }))
        return
      }
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('method not allowed')
    },
  }
}

/** Fold one child group into the slim row the usage tab's subagent table reads. */
function childBreakdown(
  records: readonly UsageRecord[],
  filter: RawFilter,
  dataDir: string,
  resolve: RateResolver,
  pricing: PricingTable,
  canonical: ReadonlyMap<string, string>,
  context: PricingContext,
  costState: CostedSummary['costState'],
  fallback: TokenSummary,
): Record<string, ChildUsageSummary> {
  const rows: Record<string, ChildUsageSummary> = {}
  const groups = filter.childGroups
  // One pass over the raw records instead of one filter() per group: a
  // subtree with ~200 direct children would otherwise rescan the whole day
  // log 200 times. Scope-rule reads can now legitimately reach that size
  // (they used to die at HTTP 431 before any of this ran). Direct-child
  // subtrees are disjoint, but the map keeps a list defensively so a
  // duplicated id can never be dropped.
  const groupsOf = new Map<string, string[]>()
  for (const group of groups) {
    for (const id of group.sessionIds) {
      const bucket = groupsOf.get(id)
      if (bucket === undefined) groupsOf.set(id, [group.id])
      else if (!bucket.includes(group.id)) bucket.push(group.id)
    }
  }
  const buckets = new Map<string, UsageRecord[]>()
  for (const record of records) {
    const targets = groupsOf.get(record.sessionId)
    if (targets === undefined) continue
    for (const id of targets) {
      const bucket = buckets.get(id)
      if (bucket === undefined) buckets.set(id, [record])
      else bucket.push(record)
    }
  }
  for (const group of groups) {
    const scoped = buckets.get(group.id) ?? []
    // Timing rides the same one-pass buckets: no extra scan, and the
    // subagent table no longer depends on the runtime mirror retaining a
    // sessionStats projection for long-finished subagents.
    const timing = aggregateRequestTiming(scoped)
    const summary = attachCosts(
      { ...filterSummary({ dataDir, ...(costState === 'history-incomplete' ? summaryForSessions(fallback, group.sessionIds) : summarizeRecords(scoped, resolve)) }, filter.from, filter.to, filter.model, canonical), costState },
      pricing,
      canonical,
      context,
    )
    rows[group.id] = {
      total: summary.total,
      totalCost: summary.totalCost,
      unpricedModels: summary.unpricedModels,
      costState: summary.costState,
      ...(timing !== undefined ? { timing } : {}),
    }
  }
  return rows
}

/** Session-scoped wire shape: `full` keeps the CostedSummary (minus the
 * granular bySession cells — the fold happened server-side); `session` /
 * `chip` drop the unused pricing / rate / recent / hour layers, and
 * `session` sends a pre-bucketed request series (≤ 60 points) plus the
 * live request pool (`requestDetails`). */
function slimSessionPayload(input: {
  summary: CostedSummary
  sessionIds: readonly string[]
  series: readonly RequestPoint[]
  mainSeries: readonly RequestPoint[]
  auxSummary: SessionAuxSummary | undefined
  currency: DisplayCurrency
  usdExchangeRate: number
  fields: StatsFields
  children: Record<string, ChildUsageSummary> | undefined
  timing: ChildTiming | undefined
  requestDetails: SessionRequestDetails | undefined
  providerNames: Readonly<Record<string, string>> | undefined
  subagents: SubagentRoster | undefined
  contextHealth: SessionContextHealthSnapshot | undefined
  peakSchedule: ActivePeakSchedule | undefined
  budget: BudgetSnapshot | undefined
}): unknown {
  const { summary, sessionIds, series, mainSeries, auxSummary, currency, usdExchangeRate, fields, children, timing, requestDetails, providerNames, subagents, contextHealth, peakSchedule, budget } = input
  // The granular per-session cells stay behind the route: session-scoped
  // consumers read totals / byModel / requestSeries, never the cells.
  const { bySession: _cells, ...summaryRest } = summary
  const requestSeries = fields === 'session' ? pointsOfBuckets(bucketSeries(series)) : [...series]
  const requestSequence = fields === 'session' ? sequenceSeries(series) : undefined
  // Emit the main-conversation-only series pair only when the session has both
  // main turns and auxiliary bypass calls (zero extra wire weight otherwise).
  const hasSplit = fields === 'session' && auxSummary !== undefined && auxSummary.count > 0 && mainSeries.length > 0
  const mainRequestSeries = hasSplit ? pointsOfBuckets(bucketSeries(mainSeries)) : undefined
  const mainRequestSequence = hasSplit ? sequenceSeries(mainSeries) : undefined
  const full = {
    ...summaryRest,
    scope: 'session' as const,
    sessionIds,
    requestSeries,
    currency,
    usdExchangeRate,
    ...(providerNames !== undefined ? { providerNames } : {}),
    ...children !== undefined ? { children } : {},
    ...timing !== undefined ? { timing } : {},
    ...(peakSchedule !== undefined ? { peakSchedule } : {}),
    ...(budget !== undefined ? { budget } : {}),
  }
  if (fields === 'full') return full
  const chip = {
    scope: 'session' as const,
    sessionIds,
    total: summary.total,
    totalCost: summary.totalCost,
    unpricedModels: summary.unpricedModels,
    costState: summary.costState,
    ...(summary.feedVersion !== undefined ? { feedVersion: summary.feedVersion } : {}),
    ...(summary.associationStorageError !== undefined ? { associationStorageError: summary.associationStorageError } : {}),
    ...(summary.pricingUnavailableReason !== undefined ? { pricingUnavailableReason: summary.pricingUnavailableReason } : {}),
    currency,
    usdExchangeRate,
    ...children !== undefined ? { children } : {},
    ...(peakSchedule !== undefined ? { peakSchedule } : {}),
    ...(budget !== undefined ? { budget } : {}),
  }
  if (fields === 'chip') return chip
  return {
    ...chip,
    ...(summary.bucketCosts !== undefined ? { bucketCosts: summary.bucketCosts } : {}),
    ...(summary.peakBreakdown !== undefined ? { peakBreakdown: summary.peakBreakdown } : {}),
    byModel: summary.byModel,
    modelResolutions: summary.modelResolutions,
    byDay: summary.byDay,
    byProvider: summary.byProvider,
    ...(providerNames !== undefined ? { providerNames } : {}),
    requestSeries,
    ...(requestSequence !== undefined ? { requestSequence } : {}),
    ...(mainRequestSeries !== undefined ? { mainRequestSeries } : {}),
    ...(mainRequestSequence !== undefined ? { mainRequestSequence } : {}),
    ...(hasSplit ? { auxSummary } : {}),
    ...(timing !== undefined ? { timing } : {}),
    // The request pool rides ONLY the `session` read: chip stays slim, and
    // the whole-log `full` read never grows runtime-state payloads.
    ...(requestDetails !== undefined ? { requestDetails } : {}),
    // The subagent table's identity block rides `session` only: the name
    // badge, the external rows and the team-mode badge are that table's.
    ...(subagents !== undefined ? { subagents } : {}),
    // Context health snapshot rides `session` only: chip and whole stay slim.
    ...(contextHealth !== undefined ? { contextHealth } : {}),
  }
}

/**
 * Build the stats route over a data directory the caller may relocate live.
 * @param dir - reads the directory currently in force (per request, so a
 * settings-driven move starts answering from the new location at once).
 * @param options - the currency thunk; defaults to CNY (the domestic default).
 * @returns the exact GET route serving the JSON summary.
 */
export function createStatsRoute(dir: () => string, options: StatsRouteOptions = {}): WebRoute {
  // One metadata store per data directory (its mtime cache is per-path), so
  // repeated stats reads do not reparse an unchanged sessions.json. A
  // relocation keys a new entry and the old one just goes unused.
  const metaStores = new Map<string, SessionMetaStore>()
  const metaStoreOf = (dataDir: string): SessionMetaStore => {
    const existing = metaStores.get(dataDir)
    if (existing !== undefined) return existing
    const created = new SessionMetaStore(dataDir, options.logger ?? consoleLogger)
    metaStores.set(dataDir, created)
    return created
  }
  return {
    kind: 'exact',
    path: STATS_PATH,
    handler: async (req, res) => {
      const rejection = routeRejection(req, options.admission)
      if (rejection !== undefined) {
        res.writeHead(rejection, REFUSAL_HEADERS)
        res.end(refusalText(rejection))
        return
      }
      if (req.method !== 'GET') {
        res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('method not allowed')
        return
      }
      let filter = readFilters(req)
      if (!isValidRange(filter)) {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('invalid filter')
        return
      }
      try {
        const dataDir = dir()
        const logger = options.logger ?? consoleLogger
        // The metadata index backs BOTH the scope-rule expansion below and
        // the session table's final rows; read it once per request (the
        // store caches on mtime) so a subtree read costs no extra I/O.
        const metaIndex = await metaStoreOf(dataDir).read()
        const meta = new Map<string, SessionMetaEntry>(Object.entries(metaIndex))
        // A `root` request is a RANGE RULE, not an enumerated id list: expand
        // it here from the server-side lineage so the request URL stays O(1)
        // regardless of subtree size. A root with no known lineage degrades
        // to the root alone rather than erroring. Only `fields=session` (the
        // usage tab) needs the per-child groups — chip/detail reads do not
        // render the subagent table and must not pay for them.
        if (filter.root !== undefined) {
          const resolved = resolveSessionScope(meta, filter.root, filter.scope, filter.fields === 'session')
          filter = { ...filter, sessionIds: resolved.sessionIds, childGroups: resolved.childGroups }
        }
        // The pricing table is user-maintained and may change between
        // requests; reading it per request keeps the page honest without
        // mixing snapshots; unchanged source content reuses its index.
        // Table and canonical map come from one feed parse so alias
        // folding cannot drift from the rates used to bill.
        const context = await readPricingContext(dataDir, logger)
        const { table: pricing, canonical, usdExchangeRate } = context
        // Per-record pricing: each record resolves through the rule chain at
        // its own timestamp (tier approximated by its input-side tokens).
        // The name resolved under is the record's effective model — the
        // provider-reported response model when present, the routed name
        // otherwise — the same key every aggregated dimension groups under.
        const resolve: RateResolver = record => {
          const rules = context.ratesForModel(effectiveModelOf(record))
          if (rules === undefined) return UNPRICED_KEY
          const tokens = record.usage
          const contextSize = tokens === undefined ? 0
            : tokens.inputTokens + (tokens.cacheReadTokens ?? 0) + (tokens.cacheWriteTokens ?? 0)
          return resolveRate(rules, record.time, contextSize).key
        }
        // Session-scoped reads fold raw records for request-time granularity.
        // Cached session cells retain usage if repricing is incomplete.
        // Frozen day files come from the
        // process cache so chip polls and the usage tab do not re-parse
        // history; today's file re-reads when its stamp changes.
        const allRecords = filter.sessionIds.length > 0 || filter.childGroups.length > 0 || filter.project !== undefined
          ? await readCachedRecords(dataDir, undefined, logger)
          : undefined
        const scoped = filter.sessionIds.length > 0 && allRecords !== undefined
          ? filterRecordsBySessions(allRecords, filter.sessionIds)
          : undefined
        const whole = await buildSummary(dataDir, undefined, resolve, logger, {
          fingerprint: context.fingerprint,
          isCurrent: async () => dir() === dataDir && (await readPricingContext(dataDir, logger)).fingerprint === context.fingerprint,
        })
        let base: TokenSummary & { dataDir: string; costState?: CostedSummary['costState'] }
        if (scoped !== undefined) {
          base = {
            dataDir,
            ...(whole.costState === 'history-incomplete'
              ? summaryForSessions(whole, filter.sessionIds)
              : summarizeRecords(scoped, resolve)),
          }
        } else if (filter.project !== undefined) {
          // Resolve every session (root + subagent descendants) belonging to the
          // selected project bucket so totals, trends, models, providers, overhead,
          // sessions, and context health all reconcile on the same session set.
          const wantedProject = filter.project === UNTITLED_PROJECT_KEY ? '' : filter.project
          const parentOf = buildLineageIndex(meta)
          const projectNameOf = (sessionId: string): string => {
            const root = lineageRootOf(parentOf, sessionId)
            const cwd = meta.get(root)?.cwd ?? meta.get(sessionId)?.cwd
            if (cwd === undefined || cwd === '') return ''
            return dirTailOf(belongedCwdOf(cwd))
          }
          const matchedSessions = new Set<string>()
          for (const id of meta.keys()) {
            if (projectNameOf(id) === wantedProject) matchedSessions.add(id)
          }
          for (const cell of whole.bySession) {
            if (projectNameOf(cell.sessionId) === wantedProject) matchedSessions.add(cell.sessionId)
          }
          if (allRecords !== undefined) {
            for (const rec of allRecords) {
              if (rec.sessionId !== '' && projectNameOf(rec.sessionId) === wantedProject) {
                matchedSessions.add(rec.sessionId)
              }
            }
          }
          const projectIds = [...matchedSessions]
          base = {
            dataDir,
            ...(whole.costState === 'history-incomplete' || allRecords === undefined
              ? summaryForSessions(whole, projectIds)
              : summarizeRecords(filterRecordsBySessions(allRecords, projectIds), resolve)),
          }
        } else {
          base = whole
        }
        const summary = attachCosts(
          { ...filterSummary(base, filter.from, filter.to, filter.model, canonical),
            ...(whole.costState !== undefined ? { costState: whole.costState } : {}) },
          pricing,
          canonical,
          context,
        )
        // Display-currency metadata: amounts stay RMB on the wire; the
        // page converts (÷ usdExchangeRate) when the region pick says USD.
        const currency = options.currency?.() ?? 'CNY'
        // The provider-name registry rides every payload that carries the
        // provider dimension; a host without the registry seam serves the
        // raw keys and the client falls back to them. The `chip` payload
        // carries no provider dimension — it is polled on every request —
        // so the registry is not read for it at all.
        const providerNames = filter.fields !== 'chip' && options.providerNames !== undefined
          ? await options.providerNames().catch(() => undefined)
          : undefined
        // The session table's final rows: the costed bySession cells fold
        // per top-level session (the whole subtree merges in), sorted by
        // cost and truncated top-N server-side, with the metadata index's
        // titles and directories attached. The fold is unconditional —
        // subagents badge through childCount, never their own rows.
        // Project totals must see every root, not just the most expensive
        // sessions retained in the bounded session-list payload.
        const healthEnabled = options.contextHealthEnabled?.() ?? true
        const allSessionRows = buildSessionRows(
          summary,
          meta,
          Infinity,
          healthEnabled ? whole.contextHealthBySession : undefined,
          canonical,
          healthEnabled,
        )
        const sessionRows: readonly SessionUsageRow[] = allSessionRows.slice(0, SESSION_ROW_LIMIT)
        const syncState = healthEnabled && scoped === undefined
          ? await readSyncState(dataDir, logger)
          : null
        const contextHealthSyncedAt = syncState?.contextHealthSyncedAt
        const contextHealthSynced = contextHealthSyncedAt !== undefined
        const contextHealthOverview = healthEnabled && scoped === undefined
          ? buildGlobalContextHealthOverview(allSessionRows, {
            displayCurrency: currency,
            usdExchangeRate,
            canonical,
            contextHealthSynced,
            ...(contextHealthSyncedAt !== undefined ? { contextHealthSyncedAt } : {}),
          })
          : undefined
        // Strip the granular cells from the whole-scope payload: the client
        // renders the folded rows, and sending the cells would duplicate
        // every aggregate once more on the wire.
        const { bySession: _cells, ...summaryRest } = summary
        const children = allRecords !== undefined && filter.childGroups.length > 0
          ? childBreakdown(allRecords, filter, dataDir, resolve, pricing, canonical, context, summary.costState, whole)
          : undefined
        // The live request pool (fields=session only): merge the scoped
        // persisted records with the observer's runtime state — scope filter
        // and dedupe happen before the 20-item cut inside the builder. A
        // host without the observer seam still gets the pool, honestly
        // capped at `settled-only` (persisted records alone).
        const liveObserver = scoped !== undefined && filter.fields === 'session' ? options.live?.() : undefined
        const asOf = Date.now()
        const budgetCfg = options.budgetConfig?.()
        const budget = hasConfiguredBudget(budgetCfg, currency)
          ? (() => {
            const { day, month } = localDayAndMonthKeys(asOf)
            const monthSummary = attachCosts(
              {
                ...filterSummary(whole, `${month}-01`, day, undefined, canonical),
                ...(whole.costState !== undefined ? { costState: whole.costState } : {}),
              },
              pricing,
              canonical,
              context,
            )
            return evaluateBudgetSnapshot({
              config: budgetCfg,
              currency,
              costState: monthSummary.costState,
              usdExchangeRate,
              byDay: monthSummary.byDay,
              nowMs: asOf,
            })
          })()
          : undefined
        const requestDetails = scoped !== undefined && filter.fields === 'session'
          ? buildSessionRequestDetails({
            records: scoped,
            live: liveObserver?.snapshot(filter.sessionIds, asOf) ?? { attempts: [], activeCount: 0 },
            pricing: {
              resolve,
              rulesOf: name => context.ratesForModel(name),
              modelIdOf: name => context.resolveModel(name).modelId ?? name,
              ready: summary.costState === 'ready',
            },
            asOf,
            liveCapability: liveObserver?.capability ?? 'settled-only',
            ...(options.requestPoolLimit !== undefined ? { limit: options.requestPoolLimit() } : {}),
          })
          : undefined
        const timing = scoped !== undefined && filter.fields !== 'chip'
          ? aggregateRequestTiming(scoped)
          : undefined
        // The subagent table's identity block: direct children's names /
        // labels / modes (external ones included) and the lineage root's
        // team mode, read off the already-loaded metadata index. A scope
        // that was not expressed as a `root` rule (the legacy explicit-id
        // form) has no root to state it for, and chip / full reads never
        // render the table.
        const subagents = filter.root !== undefined && filter.fields === 'session'
          ? buildSubagentRoster(meta, filter.root)
          : undefined
        // Single-session context health always evaluates the focused main session
        // (subagents own independent context windows and must not be summed).
        const contextHealthSessionId = filter.root ?? filter.sessionIds[0]
        const contextHealth = healthEnabled
          && scoped !== undefined
          && filter.fields === 'session'
          && contextHealthSessionId !== undefined
          && options.contextHealth !== undefined
          ? await options.contextHealth({
            sessionId: contextHealthSessionId,
            records: scoped,
            pricing: context,
            currency,
            costState: summary.costState,
          }).catch((error: unknown) => {
            logger.warn('[token-usage] context health computation failed:', error)
            return undefined
          })
          : undefined
        const splitSeries = scoped !== undefined
          ? requestSeriesSplitOf(scoped, filter.from, filter.to, filter.model, canonical, summary.costState === 'ready' ? context : undefined)
          : undefined
        // Active peak/off-peak schedule for session-scoped surfaces (CostPill &
        // TrendChart peak bands): prefer the latest main-conversation model so
        // bypass auxiliary calls (e.g. session-title) never shadow the active
        // conversation model; fall back to any record / top byModel. Flat-rate
        // models stay undefined.
        const peakSchedule = scoped !== undefined && summary.costState === 'ready'
          ? (() => {
            let activeRaw = ''
            let fallbackRaw = ''
            for (let i = scoped.length - 1; i >= 0; i -= 1) {
              const rec = scoped[i]!
              if (rec.kind === 'web' || rec.kind === 'failure' || rec.failureCode !== undefined) continue
              const model = effectiveModelOf(rec)
              if (model === '') continue
              if (rec.kind !== 'aux') {
                activeRaw = model
                break
              }
              if (fallbackRaw === '') fallbackRaw = model
            }
            const chosen = activeRaw !== '' ? activeRaw : (fallbackRaw !== '' ? fallbackRaw : (summary.byModel[0]?.model ?? ''))
            if (chosen === '') return undefined
            const rules = context.ratesForModel(chosen)
            if (rules === undefined) return undefined
            const modelId = context.resolveModel(chosen).modelId ?? chosen
            return activePeakScheduleOf(modelId, rules, asOf)
          })()
          : undefined
        const payload = scoped !== undefined && splitSeries !== undefined
          ? slimSessionPayload({
            summary,
            sessionIds: filter.sessionIds,
            series: splitSeries.all,
            mainSeries: splitSeries.main,
            auxSummary: splitSeries.auxSummary,
            currency,
            usdExchangeRate,
            fields: filter.fields,
            children,
            timing,
            requestDetails,
            providerNames,
            subagents,
            contextHealth,
            peakSchedule,
            budget,
          })
          : {
            ...summaryRest,
            scope: 'whole' as const,
            sessionRows,
            projectRows: projectRowsOf(allSessionRows),
            currency,
            usdExchangeRate,
            ...(providerNames !== undefined ? { providerNames } : {}),
            ...(contextHealthOverview !== undefined ? { contextHealthOverview } : {}),
            ...(budget !== undefined ? { budget } : {}),
          } satisfies StatsPayload
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          // Stats change with every request; the browser must not cache them.
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify(payload))
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }
}
