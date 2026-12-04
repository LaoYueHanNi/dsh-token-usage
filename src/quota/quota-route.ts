/**
 * The quota HTTP route of the token-usage plugin: a webServer exact route
 * serving the current provider's quota payload at `/token-usage/quota`.
 * The browser half's input-bar button polls it (`?session=<id>`); the
 * same-origin guard mirrors the stats route's.
 *
 * @module token-usage/quota/quota-route
 */

import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { QUOTA_PATH, type QuotaPayload } from '../wire.ts'
import { REFUSAL_HEADERS, refusalText, routeRejection, type RouteGuardOptions } from '../stats-route.ts'

/** The quota endpoint path, exported for tests and the client half. */
export { QUOTA_PATH } from '../wire.ts'

/**
 * Build the quota route over the orchestration service.
 * @param snapshot - resolves the payload for one asking session (the
 * `session` query parameter, undefined when absent) and its model chip's
 * current selection (`provider` + `model`, undefined when the browser
 * could not read them).
 * @param options - the host admission check; omitted leaves the same-origin guard alone.
 * @returns the exact GET route answering the quota JSON.
 */
export function createQuotaRoute(snapshot: (sessionId: string | undefined, providerHint: string | undefined, modelHint: string | undefined) => Promise<QuotaPayload>, options: RouteGuardOptions = {}): WebRoute {
  return {
    kind: 'exact',
    path: QUOTA_PATH,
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
      const params = new URL(req.url ?? '/', 'http://localhost').searchParams
      const pick = (key: string): string | undefined => {
        const value = params.get(key)
        return value === null || value === '' ? undefined : value
      }
      try {
        const payload = await snapshot(pick('session'), pick('provider'), pick('model'))
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          // The payload changes with the provider's own meters; never cache.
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
