/**
 * Read-only HTTP route for range bill-share snapshots:
 * `GET /token-usage/bill-share?from=YYYY-MM-DD&to=YYYY-MM-DD[&project=…][&model=…][&provider=…][&includeExcluded=1]`.
 *
 * The route shares the stats endpoint's admission guard, pricing context and
 * excluded-provider setting. It returns one snapshot scoped to the active
 * project/model/provider filters and an equal-length previous-range cost comparison.
 *
 * @module token-usage/bill-share-route
 */

import type { IncomingMessage } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { consoleLogger, type LoggerLike } from './log.ts'
import type { RouteAdmission } from './route-admission.ts'
import { computeBillShare, daysInclusive, previousRangeOf } from './bill-share.ts'
import type { TimingWallWindow } from './session-timing.ts'
import {
  createMetaStoreReader,
  isRealCalendarDay,
  loadCostedStats,
} from './stats-query.ts'
import { dayRangeFilter, filterRecordsByRange } from './stats.ts'
import { REFUSAL_HEADERS, refusalText, routeRejection } from './stats-route.ts'
import {
  BILL_SHARE_MAX_DAYS,
  BILL_SHARE_PATH,
  type BillShareSummary,
  type ExecutionTimingSummary,
  type PeakRuleOverride,
} from './wire.ts'

export { BILL_SHARE_PATH } from './wire.ts'

/** Options for {@link createBillShareRoute}. */
export interface BillShareRouteOptions {
  /** Host admission check; omitted leaves the same-origin guard alone. */
  admission?: RouteAdmission
  /** Reads the provider route keys excluded from cost billing per request. */
  excludedCostProviders?: () => ReadonlySet<string>
  /** Reads the custom billing multipliers per provider route key. */
  providerCostMultipliers?: () => ReadonlyMap<string, number>
  /** Reads the active user peak-pricing overrides. */
  peakRules?: () => readonly PeakRuleOverride[]
  /** Reads runtime URL-inferred custom route → canonical pricing provider aliases. */
  providerPricingAliases?: () => Readonly<Record<string, string>>
  /** Optional host-authoritative execution timing reader (unioned wall-clock across concurrent subagents). */
  executionTiming?: (input: {
    sessionIds: readonly string[]
    asOf: number
    window?: TimingWallWindow
  }) => Promise<ExecutionTimingSummary | undefined>
  /** Clock for the previous-range window and `generatedAt`; defaults to now. */
  now?: () => Date
  /** Diagnostic sink; defaults to console. */
  logger?: LoggerLike
}

interface ParsedBillShareQuery {
  from: string
  to: string
  project?: string
  model?: string
  provider?: string
  includeExcluded: boolean
}

function parseBooleanFlag(value: string | null): boolean {
  return value === '1' || value === 'true'
}

function parseBillShareQuery(
  req: IncomingMessage,
):
  | { ok: true; query: ParsedBillShareQuery }
  | { ok: false; message: string } {
  const params = new URL(req.url ?? '/', 'http://localhost').searchParams
  const from = params.get('from') ?? ''
  const to = params.get('to') ?? ''
  if (!isRealCalendarDay(from) || !isRealCalendarDay(to)) {
    return { ok: false, message: 'invalid date' }
  }
  if (from > to) return { ok: false, message: 'invalid range' }
  if (daysInclusive(from, to) > BILL_SHARE_MAX_DAYS) {
    return { ok: false, message: 'range too long' }
  }
  const project = params.get('project') ?? ''
  const model = params.get('model') ?? ''
  const provider = params.get('provider') ?? ''
  const includeExcluded = parseBooleanFlag(params.get('includeExcluded'))
  return {
    ok: true,
    query: {
      from,
      to,
      includeExcluded,
      ...(project !== '' ? { project } : {}),
      ...(model !== '' ? { model } : {}),
      ...(provider !== '' ? { provider } : {}),
    },
  }
}

function hasUsage(summary: Awaited<ReturnType<typeof loadCostedStats>>['summary']): boolean {
  const total = summary.total
  return total.requests > 0
    || total.inputTokens + total.outputTokens + total.cacheReadTokens + total.cacheWriteTokens > 0
}

function localDayWindowMs(from: string, to: string): TimingWallWindow | undefined {
  const [fy, fm, fd] = from.split('-').map(Number)
  const [ty, tm, td] = to.split('-').map(Number)
  if (fy === undefined || fm === undefined || fd === undefined || ty === undefined || tm === undefined || td === undefined) {
    return undefined
  }
  const startMs = new Date(fy, fm - 1, fd, 0, 0, 0, 0).getTime()
  const endMs = new Date(ty, tm - 1, td + 1, 0, 0, 0, 0).getTime()
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return undefined
  return { startMs, endMs }
}

async function loadBillShare(
  dir: () => string,
  metaStoreOf: ReturnType<typeof createMetaStoreReader>,
  options: BillShareRouteOptions,
  query: ParsedBillShareQuery,
  now: Date,
): Promise<BillShareSummary> {
  const logger = options.logger ?? consoleLogger
  const dataDir = dir()
  const excludedCostProviders = query.includeExcluded
    ? undefined
    : options.excludedCostProviders?.()
  const providerCostMultipliers = options.providerCostMultipliers?.()
  const peakRules = options.peakRules?.()
  const providerPricingAliases = options.providerPricingAliases?.()
  const shared = {
    dataDir,
    isCurrentDir: () => dir() === dataDir,
    metaStoreOf,
    ...(excludedCostProviders !== undefined ? { excludedCostProviders } : {}),
    ...(providerCostMultipliers !== undefined ? { providerCostMultipliers } : {}),
    ...(peakRules !== undefined ? { peakRules } : {}),
    ...(providerPricingAliases !== undefined ? { providerPricingAliases } : {}),
    includeHeatmap: false,
    includeComparison: false,
    nowMs: now.getTime(),
    logger,
  }
  const loaded = await loadCostedStats({
    ...shared,
    from: query.from,
    to: query.to,
    ...(query.project !== undefined ? { project: query.project } : {}),
    ...(query.model !== undefined ? { model: query.model } : {}),
    ...(query.provider !== undefined ? { provider: query.provider } : {}),
    needAllRecords: true,
  })
  const previous = previousRangeOf(query.from, query.to)
  const previousLoaded = await loadCostedStats({
    ...shared,
    from: previous.from,
    to: previous.to,
    ...(query.project !== undefined ? { project: query.project } : {}),
    ...(query.model !== undefined ? { model: query.model } : {}),
    ...(query.provider !== undefined ? { provider: query.provider } : {}),
  })
  const records = loaded.allRecords === undefined
    ? []
    : filterRecordsByRange(
        loaded.allRecords,
        loaded.projectSessionIds,
        dayRangeFilter(query.from, query.to, query.model, loaded.context.canonical, query.provider),
      )
  // Prefer host-authoritative SessionTimingStore merged wall clock when no
  // model/provider sub-session filter slices mid-turn; when a model/provider
  // filter is active or timing logs are absent, computeBillShare falls back to
  // unioned record spans so concurrent subagents never double-count.
  let executionTiming: ExecutionTimingSummary | undefined
  if (
    options.executionTiming !== undefined
    && query.model === undefined
    && query.provider === undefined
  ) {
    const sessionIdSet = new Set<string>()
    for (const cell of loaded.summary.bySession) {
      if (cell.sessionId !== '') sessionIdSet.add(cell.sessionId)
    }
    for (const rec of records) {
      if (rec.sessionId !== '') sessionIdSet.add(rec.sessionId)
    }
    if (sessionIdSet.size > 0) {
      const window = localDayWindowMs(query.from, query.to)
      executionTiming = await options.executionTiming({
        sessionIds: [...sessionIdSet],
        asOf: now.getTime(),
        ...(window !== undefined ? { window } : {}),
      }).catch((error: unknown) => {
        logger.warn('[token-usage] bill-share execution timing computation failed:', error)
        return undefined
      })
    }
  }
  return computeBillShare({
    from: query.from,
    to: query.to,
    summary: loaded.summary,
    records,
    meta: loaded.meta,
    pricing: loaded.context,
    previousCost: hasUsage(previousLoaded.summary) ? previousLoaded.summary.totalCost : null,
    ...(excludedCostProviders !== undefined ? { excludedCostProviders } : {}),
    ...(providerCostMultipliers !== undefined ? { providerCostMultipliers } : {}),
    ...(executionTiming !== undefined ? { executionTiming } : {}),
    now,
  })
}

/**
 * Build the read-only range bill-share route at {@link BILL_SHARE_PATH}.
 */
export function createBillShareRoute(
  dir: () => string,
  options: BillShareRouteOptions = {},
): WebRoute {
  const logger = options.logger ?? consoleLogger
  const metaStoreOf = createMetaStoreReader(logger)
  return {
    kind: 'exact',
    path: BILL_SHARE_PATH,
    handler: async (req, res, peer?: unknown) => {
      const rejection = routeRejection(req, options.admission, peer)
      if (rejection !== undefined) {
        res.writeHead(rejection, REFUSAL_HEADERS)
        res.end(refusalText(rejection))
        return
      }
      if (req.method !== 'GET') {
        res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET' })
        res.end('method not allowed')
        return
      }
      const parsed = parseBillShareQuery(req)
      if (!parsed.ok) {
        res.writeHead(400, {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(parsed.message)
        return
      }
      try {
        const payload = await loadBillShare(
          dir,
          metaStoreOf,
          options,
          parsed.query,
          options.now?.() ?? new Date(),
        )
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify(payload))
      } catch (error) {
        logger.error('[token-usage] failed to build bill share:', error)
        res.writeHead(500, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }
}
