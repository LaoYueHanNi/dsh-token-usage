/**
 * New API / One API / VoAPI relay token usage adapter: reads the token's
 * remaining/used quota from `GET {root}/api/usage/token/` using the route's
 * inference Bearer key (`500_000` quota units = `$1.00`).
 *
 * Security boundary: ONLY matches routes whose provider key explicitly contains
 * `newapi`, `new-api`, `oneapi`, `one-api`, or `voapi` (case-insensitive).
 * Never probes or sends API keys to arbitrary unknown public domains.
 *
 * @module token-usage/quota/adapters/new-api
 */

import type { QuotaWindow } from '../../wire.ts'
import { amountOf, fetchJson, toEpochMs } from '../http.ts'
import { QuotaQueryError } from '../types.ts'
import type { QuotaAdapter, QuotaQueryResult } from '../types.ts'

const QUOTA_PER_USD = 500_000
const ROUTES = ['newapi', 'new-api', 'oneapi', 'one-api', 'voapi'] as const
const USAGE_PATH = '/api/usage/token/'

function objectOf(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function sanitizeMessage(message: string, apiKey: string): string {
  if (apiKey !== '' && message.includes(apiKey)) {
    return message.replaceAll(apiKey, '***')
  }
  return message
}

function resolveUsageUrl(baseUrl: string | undefined): string {
  if (baseUrl === undefined || baseUrl === '') {
    throw new QuotaQueryError('parse', 'missing baseUrl for new-api', { reason: 'unexpected-shape' })
  }
  let parsed: URL
  try {
    parsed = new URL(baseUrl)
  } catch {
    throw new QuotaQueryError('parse', 'invalid baseUrl for new-api', { reason: 'unexpected-shape' })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new QuotaQueryError('parse', 'unsupported baseUrl protocol for new-api', { reason: 'unexpected-shape' })
  }
  const cleanPath = parsed.pathname
    .replace(/\/+$/u, '')
    .replace(/\/(?:v1|api)$/u, '')
  return `${parsed.origin}${cleanPath}${USAGE_PATH}`
}

/** The New API / One API / VoAPI token-usage adapter. */
export const newApiAdapter: QuotaAdapter = {
  id: 'new-api',
  label: 'New API',
  routes: ROUTES,
  usesApiKey: true,
  matches(input) {
    const provider = input.provider.toLowerCase()
    return ROUTES.some(route => provider.includes(route))
  },
  async query(ctx): Promise<QuotaQueryResult> {
    const url = resolveUsageUrl(ctx.baseUrl)
    const body = await fetchJson(ctx, url, { authorization: `Bearer ${ctx.apiKey}` })
    const root = objectOf(body)
    if (root === undefined) {
      throw new QuotaQueryError('parse', 'response is not an object', { reason: 'unexpected-shape' })
    }
    if (root.code === false || root.success === false) {
      const msg = typeof root.message === 'string' && root.message !== ''
        ? root.message
        : typeof root.msg === 'string' && root.msg !== ''
          ? root.msg
          : 'API error'
      throw new QuotaQueryError('http', sanitizeMessage(msg, ctx.apiKey), { reason: 'provider-error' })
    }

    const data = objectOf(root.data) ?? root
    const resetAt = toEpochMs(data.expires_at)
    const usedQuota = amountOf(data.total_used)
    const availableQuota = amountOf(data.total_available)
    const grantedQuota = amountOf(data.total_granted)

    if (data.unlimited_quota === true) {
      const usedUsd = usedQuota !== undefined ? usedQuota / QUOTA_PER_USD : undefined
      const window: QuotaWindow = {
        tier: 'other',
        name: usedUsd !== undefined ? `Unlimited (Used $${usedUsd.toFixed(2)})` : 'Unlimited',
        ...(resetAt !== undefined ? { resetAt } : {}),
      }
      return { windows: [window] }
    }

    if (availableQuota === undefined && (grantedQuota === undefined || usedQuota === undefined)) {
      throw new QuotaQueryError('parse', 'missing New API token usage quota fields', { reason: 'unexpected-shape' })
    }

    const remainingQuota = availableQuota !== undefined ? availableQuota : grantedQuota! - usedQuota!
    const remainingUsd = remainingQuota / QUOTA_PER_USD
    const maxUsd = grantedQuota !== undefined && grantedQuota > 0 ? grantedQuota / QUOTA_PER_USD : undefined
    let usedPercent: number | undefined
    if (grantedQuota !== undefined && grantedQuota > 0) {
      const usedAmount = usedQuota !== undefined ? usedQuota : grantedQuota - remainingQuota
      usedPercent = Math.min(100, Math.max(0, (usedAmount / grantedQuota) * 100))
    }

    const window: QuotaWindow = {
      tier: 'balance',
      remainingValue: remainingUsd,
      ...(maxUsd !== undefined ? { maxValue: maxUsd } : {}),
      ...(usedPercent !== undefined ? { usedPercent } : {}),
      unit: 'usd',
      ...(resetAt !== undefined ? { resetAt } : {}),
    }
    return { windows: [window] }
  },
}
