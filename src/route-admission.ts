/**
 * Host admission for this plugin's own HTTP routes.
 *
 * From DSH 0.3.0+ onward, `webServer` defaults all routes to `auth: 'required'`,
 * authorizes every request through `webserver/authorize`, and passes the
 * admitted `PeerScope` as the 3rd handler argument `peer`. Routes still restrict
 * access to the owner principal and fail closed with 503 if `peer` is missing,
 * malformed, or aborted.
 *
 * The routes are registered on a fiber that injects BOTH `webServer` and
 * `connection` so a composition without `connection` (headless runs, custom
 * hosts) serves no route instead of mounting unauthenticated routes.
 *
 * @module token-usage/route-admission
 */

import type { IncomingMessage } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'

/** Status a route answers with instead of running its handler, or `undefined` to proceed. */
export type RouteAdmission = (req: IncomingMessage, peer?: unknown) => number | undefined

/** Status answering a request whose peer admission is missing or malformed. */
const UNDECIDED = 503

/**
 * Validate the host-admitted `peer` handed to a `webServer` route handler.
 * @param peer - the 3rd handler argument supplied by `webServer` (`PeerScope`).
 * @returns `undefined` for an admitted live owner Peer, 401 for an aborted
 * Peer, 403 for a non-owner principal, or 503 when `peer` is missing/malformed.
 */
export function peerStatusOf(peer: unknown): number | undefined {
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
  // Routes bypassing Gateway access checks admit only the owner principal.
  return kind === 'owner' ? undefined : 403
}

/**
 * Build the per-request admission check consuming the host-admitted `peer`
 * passed as the 3rd argument to `webServer` route handlers.
 * @param _ctx - the route fiber context (retained for symmetry at inject sites).
 * @returns the admission check for those routes.
 */
export function connectionAdmissionOf(_ctx: Context): RouteAdmission {
  return (_req, peer) => peerStatusOf(peer)
}
