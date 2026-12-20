/**
 * StepFun pay-as-you-go balance adapter (阶跃星辰): reads the prepaid CNY
 * balance of a StepFun API key.
 *
 * Endpoint: `GET {origin}/v1/balance` (defaults to `https://api.stepfun.com/v1/balance`)
 * with a Bearer API key.
 *
 * @module token-usage/quota/adapters/stepfun
 */

import { amountOf, fetchJson, hostOf } from '../http.ts'
import { QuotaQueryError } from '../types.ts'
import type { QuotaAdapter, QuotaQueryResult } from '../types.ts'

const DEFAULT_ORIGIN = 'https://api.stepfun.com'
const ROUTE_STEPFUN = 'stepfun'
const BALANCE_PATH = '/v1/balance'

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

function isStepFunHost(host: string | undefined): boolean {
  return host !== undefined && (host === 'stepfun.com' || host.endsWith('.stepfun.com'))
}

function resolveEndpoint(baseUrl: string | undefined): string {
  if (baseUrl === undefined || baseUrl === '') return `${DEFAULT_ORIGIN}${BALANCE_PATH}`
  try {
    const parsed = new URL(baseUrl)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      if (isStepFunHost(parsed.hostname.toLowerCase())) {
        return `${parsed.origin}${BALANCE_PATH}`
      }
    }
  } catch {
    // Fall through to suffix stripping.
  }
  const stripped = baseUrl.replace(/\/+$/u, '').replace(/\/v1$/u, '')
  return `${stripped}${BALANCE_PATH}`
}

/** The StepFun pay-as-you-go balance adapter. */
export const stepfunAdapter: QuotaAdapter = {
  id: 'stepfun',
  label: 'StepFun',
  routes: [ROUTE_STEPFUN],
  usesApiKey: true,
  matches(input) {
    if (input.provider.toLowerCase() === ROUTE_STEPFUN) return true
    return isStepFunHost(hostOf(input.baseUrl))
  },
  async query(ctx): Promise<QuotaQueryResult> {
    const body = await fetchJson(ctx, resolveEndpoint(ctx.baseUrl), { authorization: `Bearer ${ctx.apiKey}` })
    const envelope = objectOf(body)
    if (envelope === undefined) {
      throw new QuotaQueryError('parse', 'response is not an object', { reason: 'unexpected-shape' })
    }
    if (envelope.success === false || envelope.status === false) {
      const msg = typeof envelope.message === 'string' && envelope.message !== ''
        ? envelope.message
        : typeof envelope.msg === 'string' && envelope.msg !== ''
          ? envelope.msg
          : 'API error'
      throw new QuotaQueryError('http', sanitizeMessage(msg, ctx.apiKey), { reason: 'provider-error' })
    }
    const errObj = objectOf(envelope.error)
    if (errObj !== undefined) {
      const msg = typeof errObj.message === 'string' && errObj.message !== '' ? errObj.message : 'API error'
      throw new QuotaQueryError('http', sanitizeMessage(msg, ctx.apiKey), { reason: 'provider-error' })
    }
    const data = objectOf(envelope.data) ?? envelope
    const balance = amountOf(envelope.balance)
      ?? amountOf(data.balance)
      ?? amountOf(data.available_balance)
      ?? amountOf(envelope.available_balance)
    if (balance === undefined) {
      throw new QuotaQueryError('parse', 'missing balance field', { reason: 'unexpected-shape' })
    }
    return {
      windows: [{ tier: 'balance', remainingValue: balance, unit: 'cny' }],
    }
  },
}
