/**
 * DeepSeek balance adapter: the pay-as-you-go balance of an API key on the
 * official DeepSeek platform — the dsh provider `deepseek-official`.
 * The signed-in account route (`deepseek-account`) is a different grant
 * and a different endpoint; the account adapter owns it. This adapter
 * refuses that route key even when its base URL is a deepseek.com host
 * (the account default is `https://api.deepseek.com/anthropic`).
 *
 * Endpoint: `GET {root}/user/balance` with a Bearer key. On official
 * `deepseek.com` hosts the root is the URL origin (so `/v1`, `/anthropic`,
 * `/beta`, `/openai/v1`, and trailing slashes all resolve to `/user/balance`).
 * On custom proxy hosts, trailing slashes and known endpoint suffixes
 * (`/openai/v1`, `/anthropic`, `/beta`, `/v1`) are stripped while keeping
 * any proxy path prefix. Defaults to `https://api.deepseek.com`. The response
 * lists one entry per currency; the panel shows the CNY figure. A balance
 * window has no reset and no total — the amount IS the signal.
 *
 * @module token-usage/quota/adapters/deepseek-balance
 */

import type { QuotaWindow } from '../../wire.ts'
import { amountOf, fetchJson, hostOf } from '../http.ts'
import { QuotaQueryError } from '../types.ts'
import type { QuotaAdapter, QuotaQueryResult } from '../types.ts'

/** The direct adapter's route key (dsh-llm-deepseek). */
const ROUTE_OFFICIAL = 'deepseek-official'
/** Default inference/quota host when the profile carries no override. */
const DEFAULT_BASE = 'https://api.deepseek.com'

/** Whether a lowercase hostname belongs to DeepSeek's official platform. */
function isDeepseekHost(host: string | undefined): boolean {
  return host !== undefined && (host === 'deepseek.com' || host.endsWith('.deepseek.com'))
}

/**
 * The platform root a balance query should hit: official DeepSeek hosts
 * always resolve to `url.origin` so `/v1`, `/anthropic`, `/beta`,
 * `/openai/v1`, and arbitrary trailing paths land on `/user/balance`.
 * Custom proxy hosts keep any leading proxy prefix and strip trailing
 * slashes plus a trailing `/openai/v1`, `/anthropic`, `/beta`, or `/v1`
 * (`https://gw.example/deepseek/v1` → `…/deepseek/user/balance`).
 */
function balanceRootOf(baseUrl: string | undefined): string {
  const raw = baseUrl !== undefined && baseUrl !== '' ? baseUrl : DEFAULT_BASE
  try {
    const url = new URL(raw)
    if (isDeepseekHost(url.hostname.toLowerCase()) && (url.protocol === 'http:' || url.protocol === 'https:')) {
      return url.origin
    }
  } catch {
    // Fall through to suffix stripping for unparseable base URLs.
  }
  return raw.replace(/\/+$/u, '').replace(/\/(?:openai\/v1|anthropic|beta|v1)$/u, '')
}

/** The DeepSeek API-key balance adapter. */
export const deepseekBalanceAdapter: QuotaAdapter = {
  id: 'deepseek-balance',
  label: 'DeepSeek Balance',
  routes: [ROUTE_OFFICIAL],
  matches(input) {
    if (input.provider === 'deepseek-account') return false
    if (input.provider === ROUTE_OFFICIAL) return true
    return isDeepseekHost(hostOf(input.baseUrl))
  },
  async query(ctx): Promise<QuotaQueryResult> {
    const base = balanceRootOf(ctx.baseUrl)
    const body = await fetchJson(ctx, `${base}/user/balance`, { authorization: `Bearer ${ctx.apiKey}` })
    if (typeof body !== 'object' || body === null) {
      throw new QuotaQueryError('parse', 'response is not an object')
    }
    const record = body as Record<string, unknown>
    const infos = record.balance_infos
    if (!Array.isArray(infos)) {
      throw new QuotaQueryError('parse', 'missing "balance_infos" array')
    }
    // Prefer the CNY entry; a weird account with only USD falls back to
    // the first entry rather than reporting nothing.
    const pick = infos.find(
      entry => typeof entry === 'object' && entry !== null && (entry as Record<string, unknown>).currency === 'CNY',
    ) ?? infos.find(entry => typeof entry === 'object' && entry !== null)
    if (pick === undefined) {
      throw new QuotaQueryError('parse', '"balance_infos" is empty')
    }
    const entry = pick as Record<string, unknown>
    // The amounts ship as STRINGS and an overdrawn account answers
    // negative (`"-0.01"` with is_available:false) — the signed string
    // parser keeps both.
    const balance = amountOf(entry.total_balance)
    if (balance === undefined) {
      throw new QuotaQueryError('parse', 'missing numeric "total_balance"')
    }
    const window: QuotaWindow = {
      tier: 'balance',
      remainingValue: balance,
      unit: entry.currency === 'USD' ? 'usd' : 'cny',
    }
    return { windows: [window] }
  },
}
