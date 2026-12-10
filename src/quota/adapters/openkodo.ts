/**
 * OpenKodo adapter: the 5-hour, 7-day and monthly usage windows of an
 * OpenKodo plan, read with the `ok_live_…` inference key itself.
 *
 * Endpoint: `GET https://api.openkodo.dev/api/plugin/usage` with a Bearer
 * key. The body is
 * `{ api_version: 1, plan_used_pct, window_5h_used_pct, window_7d_used_pct,
 * resets_5h_at, resets_7d_at, period_end }`.
 *
 * The percentages are ALREADY percentage points — `1.06` means 1.06%, not
 * 0.0106 — so they map straight through (clamped to 0–100, never scaled or
 * guessed as a 0–1 ratio). `window_5h_*` is the five-hour window,
 * `window_7d_*` the weekly one and the plan window the monthly one; each
 * resets independently.
 *
 * An `api_version` other than 1 or a body carrying no window at all is a
 * parse failure — the panel must not paint a fabricated 0%.
 *
 * Matching is host-only: pi-ai's catalog ships no OpenKodo route, so the
 * base-URL host is the only stable signal.
 *
 * @module token-usage/quota/adapters/openkodo
 */

import type { QuotaWindow } from '../../wire.ts'
import { amountOf, fetchJson, hostOf, numberOf, toEpochMs } from '../http.ts'
import { QuotaQueryError } from '../types.ts'
import type { QuotaAdapter, QuotaQueryResult } from '../types.ts'

/** The plugin usage endpoint; inference paths vary by model protocol. */
const QUOTA_URL = 'https://api.openkodo.dev/api/plugin/usage'

/** The only payload generation this adapter knows. */
const API_VERSION = 1

/** The three lanes the endpoint reports, in panel order. */
const LANES: ReadonlyArray<{ used: string; reset: string; tier: QuotaWindow['tier'] }> = [
  { used: 'window_5h_used_pct', reset: 'resets_5h_at', tier: 'five_hour' },
  { used: 'window_7d_used_pct', reset: 'resets_7d_at', tier: 'weekly' },
  { used: 'plan_used_pct', reset: 'period_end', tier: 'monthly' },
]

/** Whether a base URL points at the OpenKodo API. */
export function isOpenKodoUrl(baseUrl: string | undefined): boolean {
  const host = hostOf(baseUrl)
  return host !== undefined && (host === 'openkodo.dev' || host.endsWith('.openkodo.dev'))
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

/** The OpenKodo plan adapter: 5-hour + weekly + monthly used-percent windows. */
export const openKodoAdapter: QuotaAdapter = {
  id: 'openkodo-plan',
  label: 'OpenKodo',
  routes: [],
  matches: input => isOpenKodoUrl(input.baseUrl),
  async query(ctx): Promise<QuotaQueryResult> {
    const body = await fetchJson(ctx, QUOTA_URL, { authorization: `Bearer ${ctx.apiKey}` })
    if (typeof body !== 'object' || body === null) {
      throw new QuotaQueryError('parse', 'response is not an object')
    }
    const record = body as Record<string, unknown>
    const version = numberOf(record.api_version)
    if (version !== API_VERSION) {
      throw new QuotaQueryError(
        'parse',
        `unsupported "api_version" ${version === undefined ? String(record.api_version) : String(version)}`,
        { reason: 'unexpected-shape' },
      )
    }
    const windows: QuotaWindow[] = []
    for (const lane of LANES) {
      // Percentage points, already the USED share. A lane with no numeric
      // value is skipped — reading it as 0% would invent a calm window.
      const used = amountOf(record[lane.used])
      if (used === undefined || used < 0) continue
      const resetAt = resetAtOf(record[lane.reset])
      windows.push({
        tier: lane.tier,
        usedPercent: Math.min(100, used),
        ...(resetAt !== undefined ? { resetAt } : {}),
      })
    }
    if (windows.length === 0) {
      throw new QuotaQueryError('parse', 'no 5h/7d/plan usage windows in response', { reason: 'unexpected-shape' })
    }
    return { windows }
  },
}
