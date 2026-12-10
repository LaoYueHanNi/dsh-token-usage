/**
 * SiliconFlow adapter (硅基流动): the prepaid account balance of an API key.
 *
 * Endpoint: `GET https://api.siliconflow.cn/v1/user/info` (the
 * international station mirrors it at `https://api.siliconflow.com`), with
 * a Bearer key. The response wraps the account in `data` and carries the
 * balance as strings: `totalBalance` (the account total the console
 * shows), `chargeBalance` (topped-up credits) and `balance` (granted
 * credits). The endpoint reports no allowance at all, so the window is a
 * plain `balance` — the amount IS the signal, with no `maxValue` and no
 * reset. The station also picks the currency: the China station bills in
 * CNY, the international one in USD.
 *
 * Matching is host-only: pi-ai's catalog ships no SiliconFlow route, so a
 * route key carries no catalog identity here — the base-URL host is the
 * only stable signal (an empty `routes` table marks every hit as a
 * host-matched custom route).
 *
 * @module token-usage/quota/adapters/siliconflow
 */

import { amountOf, fetchJson, hostOf } from '../http.ts'
import { QuotaQueryError } from '../types.ts'
import type { QuotaAdapter, QuotaQueryResult } from '../types.ts'

/** The China station (CNY billing); the international mirror is `.com`. */
const CN_ENDPOINT = 'https://api.siliconflow.cn/v1/user/info'
const GLOBAL_ENDPOINT = 'https://api.siliconflow.com/v1/user/info'

/** Whether a base URL points at either SiliconFlow station. */
export function isSiliconFlowUrl(baseUrl: string | undefined): boolean {
  const host = hostOf(baseUrl)
  return host !== undefined && (
    host === 'siliconflow.cn' || host.endsWith('.siliconflow.cn')
    || host === 'siliconflow.com' || host.endsWith('.siliconflow.com')
  )
}

/** The station's quota endpoint and the currency its balance is billed in. */
function stationOf(baseUrl: string | undefined): { url: string; unit: 'usd' | 'cny' } {
  const host = hostOf(baseUrl)
  if (host !== undefined && (host === 'siliconflow.com' || host.endsWith('.siliconflow.com'))) {
    return { url: GLOBAL_ENDPOINT, unit: 'usd' }
  }
  return { url: CN_ENDPOINT, unit: 'cny' }
}

/** The SiliconFlow account-balance adapter. */
export const siliconFlowAdapter: QuotaAdapter = {
  id: 'siliconflow-balance',
  label: 'SiliconFlow',
  routes: [],
  matches: input => isSiliconFlowUrl(input.baseUrl),
  async query(ctx): Promise<QuotaQueryResult> {
    const station = stationOf(ctx.baseUrl)
    const body = await fetchJson(ctx, station.url, { authorization: `Bearer ${ctx.apiKey}` })
    if (typeof body !== 'object' || body === null) {
      throw new QuotaQueryError('parse', 'response is not an object')
    }
    const envelope = body as Record<string, unknown>
    // The envelope answers HTTP 200 with `status: false` on a business
    // failure (an invalid token, for one) — a payload with no balance to
    // read, so surface the cause instead of a shape error.
    if (envelope.status === false) {
      const message = typeof envelope.message === 'string' && envelope.message !== ''
        ? envelope.message
        : 'unknown error'
      throw new QuotaQueryError('http', `API error: ${message}`, { reason: 'provider-error' })
    }
    const data = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : envelope
    // The account total first — the figure the console shows; the two
    // purse fields are the fallback for a station that omits it.
    const balance = amountOf(data.totalBalance)
      ?? amountOf(data.chargeBalance)
      ?? amountOf(data.balance)
    if (balance === undefined) {
      throw new QuotaQueryError('parse', 'missing "totalBalance" / "chargeBalance" / "balance"')
    }
    return { windows: [{ tier: 'balance', remainingValue: balance, unit: station.unit }] }
  },
}
