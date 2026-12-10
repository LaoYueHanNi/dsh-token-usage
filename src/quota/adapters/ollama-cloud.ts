/**
 * Ollama Cloud adapter: the included monthly allowance and the purchased
 * credits of an Ollama API key (`OLLAMA_API_KEY` is the inference key
 * itself — no second credential).
 *
 * Endpoint: `GET https://ollama.com/api/balance` (https://docs.ollama.com/api/balance)
 * with a Bearer key. The current plan shape answers
 * `included.{ balance_usd, allowance_usd, period: { until } }` plus
 * `purchased.balance_usd`; the legacy plan shape replaces the included
 * amount with `included.session.remaining_percent` /
 * `included.weekly.remaining_percent` and their `resets_at`.
 *
 * Mapping onto the wire's window vocabulary:
 * - the included monthly allowance is a `monthly` window — `remainingValue`
 *   over `maxValue` (allowance) gives the spend bar, `period.until` its
 *   reset countdown; with no allowance there is no denominator, so the same
 *   amount stays a plain `balance` rather than a fabricated 100% total;
 * - the legacy `remaining_percent` fields are the share REMAINING, so they
 *   land as `remainingPercent` (this repo derives the used share) — never
 *   inverted the way cost-meter does for its used-percent model;
 * - the purchased credits are a separate purse, hence their own `balance`
 *   window (`included` vs `purchased` are different budgets).
 *
 * Matching is host-only: pi-ai's catalog ships no Ollama Cloud route, and
 * the local `localhost:11434` daemon (also an Ollama) must never match.
 *
 * @module token-usage/quota/adapters/ollama-cloud
 */

import type { QuotaWindow } from '../../wire.ts'
import { amountOf, fetchJson, hostOf, toEpochMs } from '../http.ts'
import { QuotaQueryError } from '../types.ts'
import type { QuotaAdapter, QuotaQueryResult } from '../types.ts'

/** The cloud balance endpoint; inference hosts vary by model protocol. */
const QUOTA_URL = 'https://ollama.com/api/balance'

/** Whether a base URL points at Ollama's cloud (not the local daemon). */
export function isOllamaCloudUrl(baseUrl: string | undefined): boolean {
  const host = hostOf(baseUrl)
  return host !== undefined && (host === 'ollama.com' || host.endsWith('.ollama.com'))
}

/** An object-shaped JSON value, else undefined. */
function objectOf(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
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

/** A legacy `{ remaining_percent, resets_at }` limit → a remaining-share
 * window, or undefined when the percentage is unusable. */
function legacyWindowOf(tier: QuotaWindow['tier'], raw: unknown): QuotaWindow | undefined {
  const limit = objectOf(raw)
  if (limit === undefined) return undefined
  const remaining = amountOf(limit.remaining_percent)
  if (remaining === undefined || remaining < 0 || remaining > 100) return undefined
  const resetAt = resetAtOf(limit.resets_at)
  return {
    tier,
    remainingPercent: remaining,
    ...(resetAt !== undefined ? { resetAt } : {}),
  }
}

/** The Ollama Cloud adapter: monthly allowance + legacy plan limits + purchased credits. */
export const ollamaCloudAdapter: QuotaAdapter = {
  id: 'ollama-cloud',
  label: 'Ollama Cloud',
  routes: [],
  matches: input => isOllamaCloudUrl(input.baseUrl),
  async query(ctx): Promise<QuotaQueryResult> {
    const body = await fetchJson(ctx, QUOTA_URL, { authorization: `Bearer ${ctx.apiKey}` })
    if (typeof body !== 'object' || body === null) {
      throw new QuotaQueryError('parse', 'response is not an object')
    }
    const record = body as Record<string, unknown>
    const included = objectOf(record.included) ?? {}
    const purchased = objectOf(record.purchased)
    const windows: QuotaWindow[] = []

    // Current plans: the included monthly allowance (USD).
    const includedBalance = amountOf(included.balance_usd)
    const allowance = amountOf(included.allowance_usd)
    if (includedBalance !== undefined) {
      const resetAt = resetAtOf(objectOf(included.period)?.until)
      const metered = allowance !== undefined && allowance > 0
      windows.push({
        // A metered allowance is the monthly reset window; without one the
        // same balance is a plain amount (no fabricated total).
        tier: metered ? 'monthly' : 'balance',
        remainingValue: includedBalance,
        ...(metered ? { maxValue: allowance } : {}),
        unit: 'usd',
        ...(resetAt !== undefined ? { resetAt } : {}),
      })
    }

    // Legacy plans: the 5-hour "session" and weekly limits as remaining shares.
    for (const [field, tier] of [['session', 'five_hour'], ['weekly', 'weekly']] as const) {
      const window = legacyWindowOf(tier, included[field])
      if (window !== undefined) windows.push(window)
    }

    // Purchased credits never expire with the period — their own purse.
    const purchasedBalance = amountOf(purchased?.balance_usd)
    if (purchasedBalance !== undefined) {
      windows.push({ tier: 'balance', remainingValue: purchasedBalance, unit: 'usd' })
    }

    if (windows.length === 0) {
      throw new QuotaQueryError('parse', 'no included balance, plan limits or purchased balance in response')
    }
    return { windows }
  },
}
