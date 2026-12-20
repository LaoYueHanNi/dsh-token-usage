/**
 * Xiaomi MiMo adapter: supports both pay-as-you-go balance (`sk-` keys) and
 * Token Plan quota windows (`tp-` keys / `token-plan` routes or hosts).
 *
 * The two key kinds hit distinct read-only endpoints and are never mixed:
 * - Token Plan: `GET {origin}/v1/quota`
 * - Pay-as-you-go: `GET {origin}/v1/balance`
 *
 * @module token-usage/quota/adapters/mimo
 */

import type { QuotaWindow } from '../../wire.ts'
import { amountOf, fetchJson, hostOf, toEpochMs } from '../http.ts'
import { QuotaQueryError } from '../types.ts'
import type { QuotaAdapter, QuotaQueryContext, QuotaQueryResult } from '../types.ts'

const DEFAULT_BALANCE_ORIGIN = 'https://api.xiaomimimo.com'
const DEFAULT_TOKEN_PLAN_ORIGIN = 'https://token-plan-cn.xiaomimimo.com'

const ROUTES = ['mimo', 'mimo-token-plan', 'xiaomi-mimo'] as const
const ROUTE_SET = new Set<string>(ROUTES)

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

function isMimoHost(host: string | undefined): boolean {
  return host !== undefined && (host === 'xiaomimimo.com' || host.endsWith('.xiaomimimo.com'))
}

function isTokenPlanContext(ctx: Pick<QuotaQueryContext, 'provider' | 'baseUrl' | 'apiKey'>): boolean {
  if (ctx.apiKey.startsWith('tp-')) return true
  if (ctx.provider.toLowerCase().includes('token-plan')) return true
  const host = hostOf(ctx.baseUrl)
  return host !== undefined && host.includes('token-plan')
}

function resolveOrigin(baseUrl: string | undefined, tokenPlan: boolean): string {
  if (baseUrl !== undefined && baseUrl !== '') {
    try {
      const parsed = new URL(baseUrl)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.origin
      }
    } catch {
      return baseUrl.replace(/\/+$/u, '').replace(/\/v1$/u, '')
    }
  }
  return tokenPlan ? DEFAULT_TOKEN_PLAN_ORIGIN : DEFAULT_BALANCE_ORIGIN
}

function resetAtOf(value: unknown): number | undefined {
  const numeric = amountOf(value)
  if (numeric !== undefined && numeric > 0) return toEpochMs(numeric)
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

function checkBusinessError(envelope: Record<string, unknown>, apiKey: string): void {
  if (envelope.success === false || envelope.status === false) {
    const rawMsg = typeof envelope.message === 'string' && envelope.message !== ''
      ? envelope.message
      : typeof envelope.msg === 'string' && envelope.msg !== ''
        ? envelope.msg
        : 'API error'
    const rawCode = envelope.code
    const code = (typeof rawCode === 'string' && rawCode !== '')
      || (typeof rawCode === 'number' && Number.isFinite(rawCode))
      ? rawCode
      : undefined
    throw new QuotaQueryError('http', sanitizeMessage(rawMsg, apiKey), {
      reason: 'provider-error',
      ...(code !== undefined ? { providerCode: code } : {}),
    })
  }
  const errObj = objectOf(envelope.error)
  if (errObj !== undefined) {
    const rawMsg = typeof errObj.message === 'string' && errObj.message !== '' ? errObj.message : 'API error'
    const rawCode = errObj.code
    const code = (typeof rawCode === 'string' && rawCode !== '')
      || (typeof rawCode === 'number' && Number.isFinite(rawCode))
      ? rawCode
      : undefined
    throw new QuotaQueryError('http', sanitizeMessage(rawMsg, apiKey), {
      reason: 'provider-error',
      ...(code !== undefined ? { providerCode: code } : {}),
    })
  }
}

function classifyTier(raw: string | undefined): { tier: QuotaWindow['tier']; name?: string } {
  const key = (raw ?? '').trim().toLowerCase()
  if (key.includes('5h') || key.includes('five_hour') || key.includes('five-hour') || key.includes('5_hour')) {
    return { tier: 'five_hour' }
  }
  if (key.includes('week') || key.includes('7d')) return { tier: 'weekly' }
  if (key.includes('month') || key.includes('30d') || key.includes('1m')) return { tier: 'monthly' }
  if (key.includes('day') || key.includes('daily') || key.includes('24h')) return { tier: 'other', name: 'Daily' }
  if (raw !== undefined && raw.trim() !== '') return { tier: 'other', name: raw.trim() }
  return { tier: 'other', name: 'Token Plan' }
}

function parsePercentWindow(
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
  const { tier, name } = classifyTier(label)
  const resetAt = resetAtOf(
    bucket.resetAt ?? bucket.reset_at ?? bucket.resetTime ?? bucket.reset_time ?? bucket.nextResetTime,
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

  const usedRatio = amountOf(bucket.used_ratio ?? bucket.usedRatio)
  if (usedRatio !== undefined && usedRatio >= 0 && usedRatio <= 1) {
    return {
      tier,
      usedPercent: Math.min(100, usedRatio * 100),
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

  const limit = amountOf(bucket.limit ?? bucket.total)
  const used = amountOf(bucket.used)
  const remaining = amountOf(bucket.remaining)
  if (limit !== undefined && limit > 0 && (used !== undefined || remaining !== undefined)) {
    const usedAmount = used !== undefined ? used : limit - remaining!
    const pct = Math.min(100, Math.max(0, (usedAmount / limit) * 100))
    return {
      tier,
      usedPercent: pct,
      ...(resetAt !== undefined ? { resetAt } : {}),
      ...(tier === 'other' && name !== undefined ? { name } : {}),
    }
  }

  return undefined
}

function parseTokenPlanResult(envelope: Record<string, unknown>): QuotaQueryResult {
  const data = objectOf(envelope.data) ?? envelope
  const windows: QuotaWindow[] = []
  const seen = new Set<string>()
  const pushWindow = (w: QuotaWindow | undefined) => {
    if (w === undefined) return
    const key = `${w.tier}:${w.name ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    windows.push(w)
  }

  const list = Array.isArray(data.limits)
    ? data.limits
    : Array.isArray(data.windows)
      ? data.windows
      : Array.isArray(data.quotas)
        ? data.quotas
        : undefined
  if (list !== undefined) {
    for (const item of list) {
      const obj = objectOf(item)
      if (obj !== undefined) pushWindow(parsePercentWindow(obj))
    }
  }

  const namedKeys: ReadonlyArray<readonly [string, string]> = [
    ['five_hour', 'five_hour'],
    ['limit_5h', 'five_hour'],
    ['5h', 'five_hour'],
    ['daily', 'daily'],
    ['weekly', 'weekly'],
    ['monthly', 'monthly'],
  ]
  for (const [field, label] of namedKeys) {
    const obj = objectOf(data[field])
    if (obj !== undefined) pushWindow(parsePercentWindow(obj, label))
  }

  if (windows.length === 0) {
    pushWindow(parsePercentWindow(data))
  }

  if (windows.length === 0) {
    throw new QuotaQueryError('parse', 'no usable token-plan quota windows', { reason: 'unexpected-shape' })
  }

  const planTier = typeof data.plan === 'string' && data.plan !== ''
    ? data.plan
    : typeof data.level === 'string' && data.level !== ''
      ? data.level
      : undefined
  return {
    windows,
    ...(planTier !== undefined ? { planTier } : {}),
  }
}

function parseBalanceResult(envelope: Record<string, unknown>): QuotaQueryResult {
  const data = objectOf(envelope.data) ?? envelope
  const balance = amountOf(data.balance)
    ?? amountOf(data.available_balance)
    ?? amountOf(data.availableBalance)
    ?? amountOf(data.total_balance)
    ?? amountOf(envelope.balance)
    ?? amountOf(envelope.available_balance)
  if (balance === undefined) {
    throw new QuotaQueryError('parse', 'missing balance field', { reason: 'unexpected-shape' })
  }
  const currency = typeof data.currency === 'string'
    ? data.currency.toLowerCase()
    : typeof envelope.currency === 'string'
      ? envelope.currency.toLowerCase()
      : undefined
  const unit: 'cny' | 'usd' = currency === 'usd' ? 'usd' : 'cny'
  return {
    windows: [{ tier: 'balance', remainingValue: balance, unit }],
  }
}

/** The Xiaomi MiMo adapter (Token Plan quota or pay-as-you-go balance). */
export const mimoAdapter: QuotaAdapter = {
  id: 'mimo',
  label: 'Xiaomi MiMo',
  routes: ROUTES,
  usesApiKey: true,
  matches(input) {
    if (ROUTE_SET.has(input.provider.toLowerCase())) return true
    return isMimoHost(hostOf(input.baseUrl))
  },
  async query(ctx): Promise<QuotaQueryResult> {
    const tokenPlan = isTokenPlanContext(ctx)
    const origin = resolveOrigin(ctx.baseUrl, tokenPlan)
    const path = tokenPlan ? '/v1/quota' : '/v1/balance'
    const body = await fetchJson(ctx, `${origin}${path}`, { authorization: `Bearer ${ctx.apiKey}` })
    const envelope = objectOf(body)
    if (envelope === undefined) {
      throw new QuotaQueryError('parse', 'response is not an object', { reason: 'unexpected-shape' })
    }
    checkBusinessError(envelope, ctx.apiKey)
    return tokenPlan ? parseTokenPlanResult(envelope) : parseBalanceResult(envelope)
  },
}
