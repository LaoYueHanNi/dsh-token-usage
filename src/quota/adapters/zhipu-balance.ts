/**
 * Zhipu GLM pay-as-you-go balance adapter: the prepaid balance of a standard
 * API key on Zhipu BigModel (`open.bigmodel.cn`) or Z.ai (`api.z.ai`).
 *
 * Coding Plan routes (`zai-coding-cn` or paths containing `/coding`) are owned
 * by `zhipuAdapter`, which is registered ahead of this adapter.
 *
 * Endpoint: `GET https://open.bigmodel.cn/api/paas/v4/billing/balance`
 * (international: `https://api.z.ai/api/paas/v4/billing/balance`) with a
 * Bearer API key.
 *
 * @module token-usage/quota/adapters/zhipu-balance
 */

import { amountOf, fetchJson, hostOf } from '../http.ts'
import { QuotaQueryError } from '../types.ts'
import type { QuotaAdapter, QuotaMatchInput, QuotaQueryContext, QuotaQueryResult } from '../types.ts'

const DOMESTIC_ORIGIN = 'https://open.bigmodel.cn'
const INTERNATIONAL_ORIGIN = 'https://api.z.ai'
const BALANCE_PATH = '/api/paas/v4/billing/balance'

const ROUTES = ['zhipu', 'zai', 'bigmodel'] as const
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

function isBigmodelHost(host: string | undefined): boolean {
  return host !== undefined && (host === 'bigmodel.cn' || host.endsWith('.bigmodel.cn'))
}

function isZaiHost(host: string | undefined): boolean {
  return host !== undefined && (host === 'z.ai' || host.endsWith('.z.ai'))
}

function isCodingPlanRoute(input: QuotaMatchInput): boolean {
  if (input.provider.toLowerCase().includes('coding')) return true
  if (input.baseUrl !== undefined && input.baseUrl !== '') {
    try {
      const path = new URL(input.baseUrl).pathname.toLowerCase()
      if (path.includes('/coding')) return true
    } catch {
      if (input.baseUrl.toLowerCase().includes('/coding')) return true
    }
  }
  return false
}

function resolveEndpoint(ctx: QuotaQueryContext): { url: string; unit: 'cny' | 'usd' } {
  const host = hostOf(ctx.baseUrl)
  if (isZaiHost(host)) {
    try {
      const parsed = new URL(ctx.baseUrl!)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return { url: `${parsed.origin}${BALANCE_PATH}`, unit: 'usd' }
      }
    } catch {
      // Fall through to default international origin.
    }
    return { url: `${INTERNATIONAL_ORIGIN}${BALANCE_PATH}`, unit: 'usd' }
  }
  if (isBigmodelHost(host)) {
    try {
      const parsed = new URL(ctx.baseUrl!)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return { url: `${parsed.origin}${BALANCE_PATH}`, unit: 'cny' }
      }
    } catch {
      // Fall through to default domestic origin.
    }
    return { url: `${DOMESTIC_ORIGIN}${BALANCE_PATH}`, unit: 'cny' }
  }
  if (ctx.baseUrl !== undefined && ctx.baseUrl !== '') {
    const stripped = ctx.baseUrl
      .replace(/\/+$/u, '')
      .replace(/\/(?:api\/paas\/v4|paas\/v4|v4|v1)$/u, '')
    return { url: `${stripped}${BALANCE_PATH}`, unit: 'cny' }
  }
  if (ctx.provider.toLowerCase() === 'zai') {
    return { url: `${INTERNATIONAL_ORIGIN}${BALANCE_PATH}`, unit: 'usd' }
  }
  return { url: `${DOMESTIC_ORIGIN}${BALANCE_PATH}`, unit: 'cny' }
}

function extractBusinessError(envelope: Record<string, unknown>): { message: string; code?: string | number } | undefined {
  if (envelope.success === false) {
    const msg = typeof envelope.msg === 'string' && envelope.msg !== ''
      ? envelope.msg
      : typeof envelope.message === 'string' && envelope.message !== ''
        ? envelope.message
        : 'API error'
    const rawCode = envelope.code
    const code = (typeof rawCode === 'string' && rawCode !== '')
      || (typeof rawCode === 'number' && Number.isFinite(rawCode))
      ? rawCode
      : undefined
    return { message: msg, ...(code !== undefined ? { code } : {}) }
  }
  const errObj = objectOf(envelope.error)
  if (errObj !== undefined) {
    const msg = typeof errObj.message === 'string' && errObj.message !== ''
      ? errObj.message
      : 'API error'
    const rawCode = errObj.code
    const code = (typeof rawCode === 'string' && rawCode !== '')
      || (typeof rawCode === 'number' && Number.isFinite(rawCode))
      ? rawCode
      : undefined
    return { message: msg, ...(code !== undefined ? { code } : {}) }
  }
  return undefined
}

/** The Zhipu GLM pay-as-you-go balance adapter. */
export const zhipuBalanceAdapter: QuotaAdapter = {
  id: 'zhipu-balance',
  label: 'Zhipu AI',
  routes: ROUTES,
  usesApiKey: true,
  matches(input) {
    if (isCodingPlanRoute(input)) return false
    if (ROUTE_SET.has(input.provider.toLowerCase())) return true
    const host = hostOf(input.baseUrl)
    return isBigmodelHost(host) || isZaiHost(host)
  },
  async query(ctx): Promise<QuotaQueryResult> {
    const { url, unit } = resolveEndpoint(ctx)
    const body = await fetchJson(ctx, url, { authorization: `Bearer ${ctx.apiKey}` })
    const envelope = objectOf(body)
    if (envelope === undefined) {
      throw new QuotaQueryError('parse', 'response is not an object', { reason: 'unexpected-shape' })
    }
    const bizErr = extractBusinessError(envelope)
    if (bizErr !== undefined) {
      throw new QuotaQueryError('http', sanitizeMessage(bizErr.message, ctx.apiKey), {
        reason: 'provider-error',
        ...(bizErr.code !== undefined ? { providerCode: bizErr.code } : {}),
      })
    }
    const data = objectOf(envelope.data) ?? envelope
    const balance = amountOf(data.availableBalance)
      ?? amountOf(data.available_balance)
      ?? amountOf(data.balance)
      ?? amountOf(data.total_balance)
      ?? amountOf(envelope.availableBalance)
      ?? amountOf(envelope.balance)
      ?? amountOf(envelope.total_balance)
    if (balance === undefined) {
      throw new QuotaQueryError('parse', 'missing balance field', { reason: 'unexpected-shape' })
    }
    return {
      windows: [{ tier: 'balance', remainingValue: balance, unit }],
    }
  },
}
