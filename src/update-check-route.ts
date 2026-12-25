/**
 * Read-only HTTP route for host-side plugin update checks:
 * `GET /token-usage/update-check`.
 *
 * Returns minimal version/channel metadata computed from cached npm dist-tags.
 * Any network/registry error degrades silently in the checker so this route
 * never disrupts the main usage dashboard.
 *
 * @module token-usage/update-check-route
 */

import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { consoleLogger, type LoggerLike } from './log.ts'
import type { RouteAdmission } from './route-admission.ts'
import { REFUSAL_HEADERS, refusalText, routeRejection } from './stats-route.ts'
import type { UpdateChecker } from './update-check.ts'
import { UPDATE_CHECK_PATH } from './wire.ts'

export { UPDATE_CHECK_PATH } from './wire.ts'

/** Options for {@link createUpdateCheckRoute}. */
export interface UpdateCheckRouteOptions {
  /** Host admission check; omitted leaves the same-origin guard alone. */
  admission?: RouteAdmission
  /** Diagnostic logger; defaults to console. */
  logger?: LoggerLike
}

/**
 * Build the read-only update-check route at {@link UPDATE_CHECK_PATH}.
 */
export function createUpdateCheckRoute(
  check: UpdateChecker,
  options: UpdateCheckRouteOptions = {},
): WebRoute {
  const logger = options.logger ?? consoleLogger
  return {
    kind: 'exact',
    path: UPDATE_CHECK_PATH,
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
      try {
        const params = new URL(req.url ?? '/', 'http://localhost').searchParams
        const forceOnFailure = params.get('refresh') === '1'
        const payload = await check(forceOnFailure ? { forceOnFailure: true } : undefined)
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify(payload))
      } catch (error: unknown) {
        logger.warn('[token-usage] update-check route failed:', error)
        res.writeHead(500, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }
}
