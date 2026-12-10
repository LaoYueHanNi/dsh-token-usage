/**
 * Cline Pass adapter: the 5-hour, weekly and monthly usage windows of a
 * Cline Pass subscription.
 *
 * Endpoint: `GET https://api.cline.bot/api/v1/users/me/plan/usage-limits`
 * with a Bearer key — the same `sk_…` key that authenticates the pass's
 * inference (subscription and free models share host, key and account).
 *
 * Response: `{ success, data: { limits: [{ type, percentUsed, resetsAt }] } }`.
 * `type` names the window (`five_hour` / `weekly` / `monthly`), and
 * `percentUsed` is ALREADY the used share in 0–100 — it must not be run
 * through a 0–1 heuristic (which would blow 1% up to 100%). An unknown
 * `type` and a non-numeric percentage are skipped rather than painted as
 * 0%; a response that only carries some of the three windows still
 * returns those it has.
 *
 * Matching is host-only: pi-ai's catalog ships no Cline route, so the
 * base-URL host is the only stable signal.
 *
 * @module token-usage/quota/adapters/cline-pass
 */

import type { QuotaWindow } from '../../wire.ts'
import { amountOf, fetchJson, hostOf, toEpochMs } from '../http.ts'
import { QuotaQueryError } from '../types.ts'
import type { QuotaAdapter, QuotaQueryResult } from '../types.ts'

/** The pass's usage-limits endpoint; inference paths vary by protocol. */
const QUOTA_URL = 'https://api.cline.bot/api/v1/users/me/plan/usage-limits'

/** The lane `type` vocabulary → the wire tier; anything else is skipped. */
const TIER_BY_TYPE: Readonly<Record<string, QuotaWindow['tier']>> = {
  five_hour: 'five_hour',
  weekly: 'weekly',
  monthly: 'monthly',
}

/** Whether a base URL points at the Cline API. */
export function isClinePassUrl(baseUrl: string | undefined): boolean {
  const host = hostOf(baseUrl)
  return host !== undefined && (host === 'cline.bot' || host.endsWith('.cline.bot'))
}

/** ISO-8601 or epoch (s/ms, number or numeric string) → epoch ms; unparseable values drop the reset. */
function resetAtOf(value: unknown): number | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return undefined
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) return toEpochMs(Number(trimmed))
    const ms = Date.parse(trimmed)
    return Number.isFinite(ms) && ms > 0 ? ms : undefined
  }
  return toEpochMs(value)
}

/** An object-shaped JSON value, else undefined. */
function objectOf(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

/** The Cline Pass adapter: used-percent windows keyed by the lane type. */
export const clinePassAdapter: QuotaAdapter = {
  id: 'cline-pass',
  label: 'Cline Pass',
  routes: [],
  matches: input => isClinePassUrl(input.baseUrl),
  async query(ctx): Promise<QuotaQueryResult> {
    const body = await fetchJson(ctx, QUOTA_URL, { authorization: `Bearer ${ctx.apiKey}` })
    if (typeof body !== 'object' || body === null) {
      throw new QuotaQueryError('parse', 'response is not an object')
    }
    const data = objectOf((body as Record<string, unknown>).data)
    if (data === undefined) {
      throw new QuotaQueryError('parse', 'missing "data" object', { reason: 'unexpected-shape' })
    }
    const limits = data.limits
    if (!Array.isArray(limits)) {
      throw new QuotaQueryError('parse', 'missing "data.limits" array', { reason: 'unexpected-shape' })
    }
    const windows: QuotaWindow[] = []
    const seenTiers = new Set<QuotaWindow['tier']>()
    for (const raw of limits) {
      const entry = objectOf(raw)
      if (entry === undefined) continue
      const tier = typeof entry.type === 'string' ? TIER_BY_TYPE[entry.type] : undefined
      if (tier === undefined || seenTiers.has(tier)) continue
      // `amountOf` reads a finite number or a non-blank numeric string and
      // NOTHING else — `Number(null)` / `Number('')` would lie as 0%.
      const used = amountOf(entry.percentUsed)
      if (used === undefined || used < 0) continue
      const resetAt = resetAtOf(entry.resetsAt)
      seenTiers.add(tier)
      windows.push({
        tier,
        usedPercent: Math.min(100, used),
        ...(resetAt !== undefined ? { resetAt } : {}),
      })
    }
    if (windows.length === 0) {
      throw new QuotaQueryError('parse', 'no five_hour/weekly/monthly limits in "data.limits"', {
        reason: 'unexpected-shape',
      })
    }
    return { windows }
  },
}
