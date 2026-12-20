/**
 * Sub2API relay adapter: reads usage limits, subscription periods, and wallet
 * balance from `GET {origin}/v1/usage` using the route's inference Bearer key.
 *
 * Security boundary: ONLY matches routes whose provider key explicitly contains
 * `sub2api` (case-insensitive). Never probes or sends API keys to arbitrary
 * unknown public domains.
 *
 * @module token-usage/quota/adapters/sub2api
 */

import type { QuotaWindow } from '../../wire.ts'
import { amountOf, fetchJson, toEpochMs } from '../http.ts'
import { QuotaQueryError } from '../types.ts'
import type { QuotaAdapter, QuotaQueryResult } from '../types.ts'

const ROUTES = ['sub2api'] as const
const USAGE_PATH = '/v1/usage'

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
    throw new QuotaQueryError('parse', 'missing baseUrl for sub2api', { reason: 'unexpected-shape' })
  }
  let parsed: URL
  try {
    parsed = new URL(baseUrl)
  } catch {
    throw new QuotaQueryError('parse', 'invalid baseUrl for sub2api', { reason: 'unexpected-shape' })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new QuotaQueryError('parse', 'unsupported baseUrl protocol for sub2api', { reason: 'unexpected-shape' })
  }
  return `${parsed.origin}${USAGE_PATH}`
}

function resetAtOf(value: unknown): number | undefined {
  const numeric = amountOf(value)
  if (numeric !== undefined && numeric > 0) return toEpochMs(numeric)
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

function classifyWindow(raw: string | undefined): { tier: QuotaWindow['tier']; name?: string } {
  const key = (raw ?? '').trim().toLowerCase()
  if (key.includes('5h') || key.includes('five_hour') || key.includes('five-hour') || key.includes('5_hour')) {
    return { tier: 'five_hour' }
  }
  if (key.includes('week') || key.includes('7d')) return { tier: 'weekly' }
  if (key.includes('month') || key.includes('30d') || key.includes('1m')) return { tier: 'monthly' }
  if (key.includes('day') || key.includes('daily') || key.includes('24h')) return { tier: 'other', name: 'Daily' }
  if (raw !== undefined && raw.trim() !== '') return { tier: 'other', name: raw.trim() }
  return { tier: 'other', name: 'Usage' }
}

function parseWindowObject(
  bucket: Record<string, unknown>,
  fallbackLabel?: string,
): QuotaWindow | undefined {
  const label = typeof bucket.type === 'string'
    ? bucket.type
    : typeof bucket.period === 'string'
      ? bucket.period
      : typeof bucket.name === 'string'
        ? bucket.name
        : fallbackLabel
  const { tier, name } = classifyWindow(label)
  const resetAt = resetAtOf(
    bucket.resetAt ?? bucket.reset_at ?? bucket.resetTime ?? bucket.reset_time ?? bucket.resets_at ?? bucket.nextResetTime,
  )

  const usedPercent = amountOf(bucket.usedPercent ?? bucket.used_percent ?? bucket.percentage)
  if (usedPercent !== undefined && usedPercent >= 0) {
    return {
      tier,
      usedPercent: Math.min(100, usedPercent),
      ...(resetAt !== undefined ? { resetAt } : {}),
      ...(tier === 'other' && name !== undefined ? { name } : {}),
    }
  }

  const remainingPercent = amountOf(bucket.remainingPercent ?? bucket.remaining_percent)
  if (remainingPercent !== undefined && remainingPercent >= 0) {
    return {
      tier,
      remainingPercent: Math.min(100, remainingPercent),
      ...(resetAt !== undefined ? { resetAt } : {}),
      ...(tier === 'other' && name !== undefined ? { name } : {}),
    }
  }

  const limit = amountOf(bucket.limit ?? bucket.quota ?? bucket.total)
  const used = amountOf(bucket.used ?? bucket.usage ?? bucket.current)
  const remaining = amountOf(bucket.remaining)
  if (limit !== undefined && limit > 0 && (used !== undefined || remaining !== undefined)) {
    const usedAmount = used !== undefined ? used : limit - remaining!
    return {
      tier,
      usedPercent: Math.min(100, Math.max(0, (usedAmount / limit) * 100)),
      ...(resetAt !== undefined ? { resetAt } : {}),
      ...(tier === 'other' && name !== undefined ? { name } : {}),
    }
  }

  return undefined
}

function parsePairWindow(
  tier: QuotaWindow['tier'],
  name: string | undefined,
  used: number | undefined,
  limit: number | undefined,
  resetAt: number | undefined,
): QuotaWindow | undefined {
  if (limit === undefined || limit <= 0 || used === undefined) return undefined
  return {
    tier,
    usedPercent: Math.min(100, Math.max(0, (used / limit) * 100)),
    ...(resetAt !== undefined ? { resetAt } : {}),
    ...(tier === 'other' && name !== undefined ? { name } : {}),
  }
}

function currencyOf(data: Record<string, unknown>, root: Record<string, unknown>): 'usd' | 'cny' {
  const raw = typeof data.currency === 'string'
    ? data.currency
    : typeof root.currency === 'string'
      ? root.currency
      : undefined
  return raw !== undefined && raw.toLowerCase() === 'cny' ? 'cny' : 'usd'
}

/** The Sub2API relay usage/subscription/balance adapter. */
export const sub2apiAdapter: QuotaAdapter = {
  id: 'sub2api',
  label: 'Sub2API',
  routes: ROUTES,
  usesApiKey: true,
  matches(input) {
    return input.provider.toLowerCase().includes('sub2api')
  },
  async query(ctx): Promise<QuotaQueryResult> {
    const url = resolveUsageUrl(ctx.baseUrl)
    const body = await fetchJson(ctx, url, { authorization: `Bearer ${ctx.apiKey}` })
    const root = objectOf(body)
    if (root === undefined) {
      throw new QuotaQueryError('parse', 'response is not an object', { reason: 'unexpected-shape' })
    }
    if (root.success === false || root.status === false || root.isValid === false) {
      const msg = typeof root.message === 'string' && root.message !== ''
        ? root.message
        : typeof root.msg === 'string' && root.msg !== ''
          ? root.msg
          : 'API error'
      throw new QuotaQueryError('http', sanitizeMessage(msg, ctx.apiKey), { reason: 'provider-error' })
    }
    const errObj = objectOf(root.error)
    if (errObj !== undefined) {
      const msg = typeof errObj.message === 'string' && errObj.message !== '' ? errObj.message : 'API error'
      throw new QuotaQueryError('http', sanitizeMessage(msg, ctx.apiKey), { reason: 'provider-error' })
    }

    const data = objectOf(root.data) ?? root
    const windows: QuotaWindow[] = []
    const seen = new Set<string>()
    const addWindow = (w: QuotaWindow | undefined) => {
      if (w === undefined) return
      const key = `${w.tier}:${w.name ?? ''}`
      if (seen.has(key)) return
      seen.add(key)
      windows.push(w)
    }

    // 1. Array-form rate-limit / quota windows.
    for (const field of ['windows', 'limits', 'rate_limits', 'usage_windows'] as const) {
      const list = data[field]
      if (!Array.isArray(list)) continue
      for (const item of list) {
        const obj = objectOf(item)
        if (obj !== undefined) addWindow(parseWindowObject(obj))
      }
    }

    // 2. Named rate-limit windows & subscription period windows.
    const subscription = objectOf(data.subscription) ?? objectOf(root.subscription)
    const rateLimits = objectOf(data.rate_limit) ?? objectOf(data.rate_limits)
    const sources: Array<Record<string, unknown>> = [data]
    if (subscription !== undefined) sources.push(subscription)
    if (rateLimits !== undefined) sources.push(rateLimits)

    const namedObjects: ReadonlyArray<readonly [string, string]> = [
      ['five_hour', 'five_hour'],
      ['5h', 'five_hour'],
      ['limit_5h', 'five_hour'],
      ['daily', 'daily'],
      ['weekly', 'weekly'],
      ['monthly', 'monthly'],
    ]
    for (const src of sources) {
      for (const [field, label] of namedObjects) {
        const obj = objectOf(src[field])
        if (obj !== undefined) addWindow(parseWindowObject(obj, label))
      }
    }

    // Flat used/limit pairs across root data and subscription.
    for (const src of sources) {
      addWindow(parsePairWindow(
        'five_hour',
        undefined,
        amountOf(src.used_5h ?? src.usage_5h ?? src.five_hour_usage),
        amountOf(src.limit_5h ?? src.quota_5h ?? src.five_hour_limit),
        resetAtOf(src.reset_5h ?? src.five_hour_reset_at ?? src.five_hour_reset),
      ))
      addWindow(parsePairWindow(
        'other',
        'Daily',
        amountOf(src.daily_usage ?? src.usage_daily ?? src.daily_usage_usd),
        amountOf(src.daily_limit ?? src.limit_daily ?? src.daily_limit_usd ?? src.quota_daily),
        resetAtOf(src.daily_reset_at ?? src.daily_reset ?? src.reset_daily),
      ))
      addWindow(parsePairWindow(
        'weekly',
        undefined,
        amountOf(src.weekly_usage ?? src.usage_weekly ?? src.weekly_usage_usd),
        amountOf(src.weekly_limit ?? src.limit_weekly ?? src.weekly_limit_usd ?? src.quota_weekly),
        resetAtOf(src.weekly_reset_at ?? src.weekly_reset ?? src.reset_weekly),
      ))
      addWindow(parsePairWindow(
        'monthly',
        undefined,
        amountOf(src.monthly_usage ?? src.usage_monthly ?? src.monthly_usage_usd),
        amountOf(src.monthly_limit ?? src.limit_monthly ?? src.monthly_limit_usd ?? src.quota_monthly),
        resetAtOf(src.monthly_reset_at ?? src.monthly_reset ?? src.reset_monthly),
      ))
    }

    // 3. Wallet balance.
    const balance = amountOf(data.balance)
      ?? amountOf(data.remaining_balance)
      ?? amountOf(data.remainingBalance)
      ?? amountOf(root.balance)
      ?? amountOf(root.remaining_balance)
    if (balance !== undefined) {
      addWindow({
        tier: 'balance',
        remainingValue: balance,
        unit: currencyOf(data, root),
      })
    }

    if (windows.length === 0) {
      throw new QuotaQueryError('parse', 'no recognizable usage, subscription, or balance fields', {
        reason: 'unexpected-shape',
      })
    }

    const planTier = typeof data.plan === 'string' && data.plan !== ''
      ? data.plan
      : typeof data.plan_name === 'string' && data.plan_name !== ''
        ? data.plan_name
        : typeof subscription?.plan === 'string' && subscription.plan !== ''
          ? subscription.plan
          : typeof subscription?.name === 'string' && subscription.name !== ''
            ? subscription.name
            : undefined

    return {
      windows,
      ...(planTier !== undefined ? { planTier } : {}),
    }
  },
}
