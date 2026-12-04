/**
 * Host admission for this plugin's own HTTP routes.
 *
 * A `webServer.register` route carries no host-level access check on DSH
 * 0.2.2: the webserver package documents that it has no server-wide
 * authentication or origin policy, so a route owner has to ask the
 * composition's `connection` service itself. `connection.admit(request)`
 * applies the Host/Origin fence plus the browser/API credential check and
 * answers with the caller's live Peer or a rejection status; it exists on
 * both 0.2.2 and 0.2.3, while the `requestRejection` shorthand is 0.2.2-only
 * and already gone in 0.2.3. From 0.2.3 on, the webserver itself admits
 * every route (`auth: 'required'` by default), so this check becomes a
 * second, harmless fence there.
 *
 * The routes are registered on a fiber that injects BOTH `webServer` and
 * `connection`, the shape DSH's own `dsh-host-open-in-app` uses: the client
 * connection plugin's `apply` is async (it awaits `BrowserAuth.create`), so
 * a webServer-only fiber would expose the routes during that window with no
 * admission available at all. Injecting both means the routes mount only
 * while the host can admit them, and a composition without `connection`
 * (headless runs, custom hosts) serves no route instead of an unguarded one.
 *
 * @module token-usage/route-admission
 */

import type { IncomingMessage } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'

/** Status a route answers with instead of running its handler, or `undefined` to proceed. */
export type RouteAdmission = (req: IncomingMessage) => number | undefined

/**
 * The admission surface consumed here; the connection package owns the full
 * type and is not a declared dependency of this plugin's host half.
 */
export interface ConnectionAdmission {
  admit?(
    request: { readonly headers: IncomingMessage['headers'] },
  ): unknown
}

/** Status answering a request whose admission could not be decided at all. */
const UNDECIDED = 503

/** Stand-in for a connection service the route fiber cannot read. */
const UNREADABLE: ConnectionAdmission = { admit: () => ({ rejection: UNDECIDED }) }

/**
 * Read one `connection.admit` verdict.
 * @param admission - whatever `admit` returned.
 * @returns `undefined` for an admitted Peer, the status for a refusal, or
 * `UNDECIDED` for anything that is neither — a host that cannot answer must
 * not hand the route a request it never admitted.
 */
function statusOf(admission: unknown): number | undefined {
  if (typeof admission !== 'object' || admission === null) return UNDECIDED
  if ('rejection' in admission) {
    const rejection: unknown = admission.rejection
    return typeof rejection === 'number' ? rejection : UNDECIDED
  }
  // Only a verdict that names a live Peer counts as admitted.
  return 'peer' in admission && admission.peer !== undefined && admission.peer !== null
    ? undefined
    : UNDECIDED
}

/**
 * Adapt a live `connection` service lookup into a per-request check.
 * @param read - resolves the composition's connection service at request
 * time, or `undefined` when the host exposes none.
 * @returns the admission check, answering `undefined` when the host exposes
 * no admission API (the caller then keeps its own guard).
 */
export function admissionOf(read: () => ConnectionAdmission | undefined): RouteAdmission {
  return req => {
    const connection = read()
    const admit = connection?.admit
    if (typeof admit !== 'function') return undefined
    try {
      return statusOf(admit.call(connection, { headers: req.headers }))
    } catch {
      return UNDECIDED
    }
  }
}

/**
 * Adapt the `connection` service of the context the routes are registered
 * on. Call it on a context that injects `connection` (the route fiber does),
 * so the service is readable without Cordis' uninjected-service refusal.
 * @param ctx - the context the routes are registered on.
 * @returns the admission check for those routes. A context whose
 * `connection` cannot be read at all is answered with `UNDECIDED`: such a
 * route should never have mounted, and it must not fall back to the weaker
 * same-origin guard.
 */
export function connectionAdmissionOf(ctx: Context): RouteAdmission {
  return admissionOf(() => {
    let connection: ConnectionAdmission | undefined
    try {
      connection = Reflect.get(ctx, 'connection') as ConnectionAdmission | undefined
    } catch {
      return UNREADABLE
    }
    return connection ?? UNREADABLE
  })
}
