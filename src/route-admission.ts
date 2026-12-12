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
 * `connection`, the shape DSH's own `dsh-host-open-in-app` uses: on 0.2.2 the
 * client connection plugin's `apply` is async (it awaits `BrowserAuth.create`),
 * so a webServer-only fiber would expose the routes during that window with no
 * admission available at all. Injecting both means the routes mount only
 * while the host can admit them, and a composition without `connection`
 * (headless runs, custom hosts) serves no route instead of an unguarded one.
 *
 * @module token-usage/route-admission
 */

import type { IncomingMessage } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'

/** Status a route answers with instead of running its handler, or `undefined` to proceed. */
export type RouteAdmission = (req: IncomingMessage, peer?: unknown) => number | undefined

/**
 * The admission surface consumed here; the connection package owns the full
 * type and is not a declared dependency of this plugin's host half.
 */
export interface ConnectionAdmission {
  admit?(
    request: {
      readonly headers: IncomingMessage['headers']
      readonly method?: string | undefined
      readonly url?: string | undefined
      readonly socket?: { readonly destroyed: boolean } | undefined
    },
  ): unknown
}

/** Status answering a request whose admission could not be decided at all. */
const UNDECIDED = 503

/** Stand-in for a connection service the route fiber cannot read or ask. */
const UNREADABLE: ConnectionAdmission = { admit: () => ({ rejection: UNDECIDED }) }

/** Whether a verdict rejection value is a valid 4xx/5xx HTTP error status. */
function isRejectionStatus(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599
}

/**
 * Read one `connection.admit` verdict.
 * @param admission - whatever `admit` returned.
 * @returns `undefined` for an admitted live owner Peer, the status for a
 * refusal (including 401 for an aborted Peer and 403 for a non-owner
 * principal), or `UNDECIDED` for anything malformed — a host that cannot
 * answer must not hand the route a request it never admitted.
 */
function statusOf(admission: unknown): number | undefined {
  if (typeof admission !== 'object' || admission === null) return UNDECIDED
  if ('rejection' in admission) {
    return isRejectionStatus(admission.rejection) ? admission.rejection : UNDECIDED
  }
  if (!('peer' in admission)) return UNDECIDED
  const peer: unknown = admission.peer
  if (typeof peer !== 'object' || peer === null) return UNDECIDED
  if ('signal' in peer) {
    const signal: unknown = peer.signal
    if (typeof signal === 'object' && signal !== null && 'aborted' in signal && signal.aborted === true) {
      return 401
    }
  }
  if (!('principal' in peer)) return UNDECIDED
  const principal: unknown = peer.principal
  if (typeof principal !== 'object' || principal === null || !('kind' in principal)) return UNDECIDED
  const kind: unknown = principal.kind
  if (typeof kind !== 'string' || kind.length === 0) return UNDECIDED
  // Mirror DSH's own exact/independent routes (`connection.fetch`, `open-in-app`):
  // routes bypassing Gateway access checks admit only the owner principal.
  return kind === 'owner' ? undefined : 403
}

/**
 * Adapt a live `connection` service lookup into a per-request check.
 * @param read - resolves the composition's connection service at request
 * time, or `undefined` when the host exposes none.
 * @returns the admission check, answering `undefined` when the host exposes
 * no admission API (the caller then keeps its own guard).
 */
export function admissionOf(read: () => ConnectionAdmission | undefined): RouteAdmission {
  return (req, peer) => {
    // DSH 0.2.3+ / 0.3.0-rc.1+: webServer defaults routes to `auth: 'required'`,
    // authorizes the request itself via `webserver/authorize`, and passes the
    // admitted Peer as the 3rd handler argument. Reusing that peer avoids
    // re-invoking `connection.admit`, which on 0.3.0-rc.1+ (Cordis 4.2) hits
    // the uninjected `connection.authentication` sub-service shadow proxy and
    // throws -> 503.
    if (peer !== undefined) return statusOf({ peer })
    const connection = read()
    const admit = connection?.admit
    if (typeof admit !== 'function') return undefined
    try {
      return statusOf(admit.call(connection, {
        headers: req.headers,
        method: req.method,
        url: req.url,
        socket: req.socket,
      }))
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
 * `connection` cannot be read or exposes no `admit` method is answered with
 * `UNDECIDED`: such a route must not fall back to the weaker same-origin guard.
 */
export function connectionAdmissionOf(ctx: Context): RouteAdmission {
  return admissionOf(() => {
    let connection: ConnectionAdmission | undefined
    try {
      connection = Reflect.get(ctx, 'connection') as ConnectionAdmission | undefined
    } catch {
      return UNREADABLE
    }
    return typeof connection?.admit === 'function' ? connection : UNREADABLE
  })
}
