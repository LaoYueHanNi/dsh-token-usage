/**
 * Read-only HTTP routes for the annual report easter egg:
 * - `GET /token-usage/annual-report` serves the aggregated JSON payload.
 * - `GET /token-usage/annual-report/html` serves a self-contained offline HTML archive.
 *
 * Both routes share the host admission guard, same-origin fence, pricing table,
 * and excluded-cost-provider settings with `/token-usage/stats`.
 *
 * @module token-usage/annual-report-route
 */

import type { IncomingMessage } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { computeAnnualReport } from './annual-report.ts'
import { renderAnnualReportHtml } from './annual-report-html.ts'
import { consoleLogger, type LoggerLike } from './log.ts'
import type { RouteAdmission } from './route-admission.ts'
import { createMetaStoreReader, loadCostedStats } from './stats-query.ts'
import { REFUSAL_HEADERS, refusalText, routeRejection } from './stats-route.ts'
import {
  ANNUAL_REPORT_HTML_PATH,
  ANNUAL_REPORT_PATH,
  type AnnualReportPayload,
  type AnnualReportPrivacy,
  type DisplayCurrency,
} from './wire.ts'

export { ANNUAL_REPORT_HTML_PATH, ANNUAL_REPORT_PATH } from './wire.ts'

/** Options shared by {@link createAnnualReportRoute} and {@link createAnnualReportHtmlRoute}. */
export interface AnnualReportRouteOptions {
  /** Reads the live display currency per request; defaults to `'CNY'`. */
  currency?: () => DisplayCurrency
  /** Host admission check; omitted leaves the same-origin guard alone. */
  admission?: RouteAdmission
  /** Reads the set of provider route keys excluded from cost billing per request. */
  excludedCostProviders?: () => ReadonlySet<string>
  /** Clock provider for default year & YTD calculations; defaults to `() => new Date()`. */
  now?: () => Date
  /** Diagnostic sink; defaults to console. */
  logger?: LoggerLike
}

const YEAR_PATTERN = /^\d{4}$/u
const MIN_YEAR = 2020
const MAX_YEAR = 2100

interface ParsedAnnualQuery {
  year: number
  privacy: AnnualReportPrivacy
  includeExcluded: boolean
  lang: 'zh' | 'en'
  theme: 'light' | 'dark'
}

function defaultTargetYear(now: Date): number {
  const month = now.getMonth()
  const day = now.getDate()
  if (month === 0 && day >= 1 && day <= 10) return now.getFullYear() - 1
  return now.getFullYear()
}

function parseBooleanFlag(value: string | null): boolean {
  return value === '1' || value === 'true'
}

function parseAnnualQuery(
  req: IncomingMessage,
  now: Date,
): { ok: true; query: ParsedAnnualQuery } | { ok: false; message: string } {
  const params = new URL(req.url ?? '/', 'http://localhost').searchParams
  const rawYear = params.get('year')
  let year: number
  if (rawYear === null || rawYear === '') {
    year = defaultTargetYear(now)
  } else if (!YEAR_PATTERN.test(rawYear)) {
    return { ok: false, message: 'invalid year' }
  } else {
    year = Number(rawYear)
    if (!Number.isInteger(year) || year < MIN_YEAR || year > MAX_YEAR) {
      return { ok: false, message: 'invalid year' }
    }
  }

  return {
    ok: true,
    query: {
      year,
      privacy: {
        anonProject: parseBooleanFlag(params.get('anonProject')),
        hideCost: parseBooleanFlag(params.get('hideCost')),
      },
      includeExcluded: parseBooleanFlag(params.get('includeExcluded')),
      lang: params.get('lang') === 'en' ? 'en' : 'zh',
      theme: params.get('theme') === 'dark' ? 'dark' : 'light',
    },
  }
}

async function loadAnnualReport(
  dir: () => string,
  metaStoreOf: ReturnType<typeof createMetaStoreReader>,
  options: AnnualReportRouteOptions,
  query: ParsedAnnualQuery,
  now: Date,
): Promise<AnnualReportPayload> {
  const logger = options.logger ?? consoleLogger
  const dataDir = dir()
  const excludedCostProviders = query.includeExcluded
    ? undefined
    : options.excludedCostProviders?.()
  const loaded = await loadCostedStats({
    dataDir,
    isCurrentDir: () => dir() === dataDir,
    metaStoreOf,
    from: `${String(query.year)}-01-01`,
    to: `${String(query.year)}-12-31`,
    needAllRecords: true,
    ...(excludedCostProviders !== undefined ? { excludedCostProviders } : {}),
    nowMs: now.getTime(),
    logger,
  })
  return computeAnnualReport({
    year: query.year,
    records: loaded.allRecords ?? [],
    meta: loaded.meta,
    pricing: loaded.context,
    currency: options.currency?.() ?? 'CNY',
    costState: loaded.summary.costState,
    ...(excludedCostProviders !== undefined ? { excludedCostProviders } : {}),
    privacy: query.privacy,
    now,
  })
}

/**
 * Build the read-only annual report JSON route at {@link ANNUAL_REPORT_PATH}.
 */
export function createAnnualReportRoute(
  dir: () => string,
  options: AnnualReportRouteOptions = {},
): WebRoute {
  const logger = options.logger ?? consoleLogger
  const metaStoreOf = createMetaStoreReader(logger)
  return {
    kind: 'exact',
    path: ANNUAL_REPORT_PATH,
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
      const now = options.now?.() ?? new Date()
      const parsed = parseAnnualQuery(req, now)
      if (!parsed.ok) {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        res.end(parsed.message)
        return
      }
      try {
        const payload = await loadAnnualReport(dir, metaStoreOf, options, parsed.query, now)
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify(payload))
      } catch (error) {
        logger.error('[token-usage] failed to build annual report:', error)
        res.writeHead(500, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }
}

/**
 * Build the standalone offline HTML download route at {@link ANNUAL_REPORT_HTML_PATH}.
 */
export function createAnnualReportHtmlRoute(
  dir: () => string,
  options: AnnualReportRouteOptions = {},
): WebRoute {
  const logger = options.logger ?? consoleLogger
  const metaStoreOf = createMetaStoreReader(logger)
  return {
    kind: 'exact',
    path: ANNUAL_REPORT_HTML_PATH,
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
      const now = options.now?.() ?? new Date()
      const parsed = parseAnnualQuery(req, now)
      if (!parsed.ok) {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        res.end(parsed.message)
        return
      }
      try {
        const payload = await loadAnnualReport(dir, metaStoreOf, options, parsed.query, now)
        const html = renderAnnualReportHtml(payload, {
          lang: parsed.query.lang,
          theme: parsed.query.theme,
        })
        const filename = `dsh-annual-report-${String(parsed.query.year)}.html`
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-disposition': `attachment; filename="${filename}"`,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        })
        res.end(html)
      } catch (error) {
        logger.error('[token-usage] failed to render annual report HTML:', error)
        res.writeHead(500, {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(error instanceof Error ? error.message : String(error))
      }
    },
  }
}
