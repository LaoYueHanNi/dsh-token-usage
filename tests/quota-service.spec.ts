/**
 * Quota orchestration tests: the payload variants (no-provider /
 * unsupported / no-credential / ok / error), the per-provider TTL cache
 * of ok results (errors do not cache), the in-flight dedupe, the model
 * scoping of gateway snapshots, and the magpie hello probe that rescues
 * an otherwise-unsupported route.
 */
import { describe, expect, it, vi } from 'vitest'
import { QuotaService } from '../src/quota/quota-service.ts'
import { MagpieDetector } from '../src/quota/adapters/magpie.ts'
import { fetchJson, requireArray, requireObject } from '../src/quota/http.ts'
import { QuotaQueryError } from '../src/quota/types.ts'
import type { ResolvedQuotaCredentials } from '../src/quota/credentials.ts'
import type { ProviderSighting } from '../src/quota/provider-tracking.ts'

/** A stub transport answering one JSON body (or throwing). */
function fetchOf(body: unknown, status = 200) {
  return vi.fn(async (_url: string | URL | Request) => new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  }))
}

/** The zhipu coding-plan body the ok-path assertions read. */
const ZHIPU_BODY = {
  data: { level: 'Lite', limits: [{ type: 'TOKENS_LIMIT', unit: 3, percentage: 62.5, nextResetTime: 1_780_000_000_000 }] },
}

/** A minimal magpie quotas report (the fixture the magpie tests grow
 * from): one subscription card plus one balance card. */
const MAGPIE_BODY = {
  object: 'list',
  data: [
    {
      provider: 'zcode', name: 'ZCode', kind: 'subscription', plan: 'GLM Coding Lite', user: 'ZCode',
      windows: [
        { name: '5 hours', used: 100, remaining: 0, resetsAt: '2026-10-25T03:20:04Z', display: '2000 / 2000' },
        { name: 'Weekly', used: 66.97, remaining: 33.03, resetsAt: '2026-10-30T07:07:49Z', display: '6697 / 10000' },
      ],
      readAt: '2026-10-25T10:54:21+08:00',
    },
    {
      provider: 'deepseek', name: 'DeepSeek', kind: 'balance', windows: [], balance: '¥356.81',
      readAt: '2026-10-25T10:54:23+08:00',
    },
  ],
}

/** A sighting value or undefined, as the tracker seam answers it. */
function sightingOf(provider: string | undefined, model = ''): ProviderSighting | undefined {
  return provider === undefined ? undefined : { provider, model, at: 0 }
}

/** Service factory with the common seams pre-filled. */
function serviceOf(overrides: {
  provider?: string | undefined
  model?: string
  credentials?: ResolvedQuotaCredentials
  fetchFn?: typeof fetch
  now?: () => number
  cacheTtlMs?: number
} = {}) {
  const fetchFn = overrides.fetchFn ?? fetchOf(ZHIPU_BODY)
  const service = new QuotaService({
    resolveSighting: () => sightingOf(overrides.provider, overrides.model),
    resolveCredentials: async () => overrides.credentials ?? { apiKey: 'sk-test' },
    fetchFn,
    intervalSec: 30,
    ...(overrides.cacheTtlMs !== undefined ? { cacheTtlMs: overrides.cacheTtlMs } : {}),
    ...(overrides.now !== undefined ? { now: overrides.now } : {}),
  })
  return { service, fetchFn }
}

describe('QuotaService', () => {
  it('answers no-provider when nothing determinable is in use', async () => {
    const { service } = serviceOf({ provider: undefined })
    expect(await service.snapshot('s1')).toEqual({ status: 'no-provider', intervalSec: 30 })
  })

  it('lets the chip-selection hint win over the request tracker', async () => {
    const MINIMAX_BODY = {
      model_remains: [{ model_name: 'general', current_interval_remaining_percent: 30 }],
      base_resp: { status_code: 0 },
    }
    const fetchFn = vi.fn(async (url: string | URL | Request) =>
      new Response(JSON.stringify(String(url).includes('minimax') ? MINIMAX_BODY : ZHIPU_BODY), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }))
    // The tracker knows the last request went to Zhipu, but the model chip
    // now selects MiniMax — the hint is the user's live intent.
    const service = new QuotaService({
      resolveSighting: () => sightingOf('zai-coding-cn'),
      resolveCredentials: async () => ({ apiKey: 'sk-test' }),
      fetchFn,
      intervalSec: 30,
    })
    const payload = await service.snapshot('s1', 'minimax')
    expect(payload).toMatchObject({
      status: 'ok',
      provider: 'minimax',
      adapterId: 'minimax-coding-plan',
      windows: [{ tier: 'five_hour', usedPercent: 70 }],
    })
  })

  it('ignores a blank hint and falls back to the tracker', async () => {
    const { service } = serviceOf({ provider: 'zai-coding-cn' })
    const payload = await service.snapshot('s1', '')
    expect(payload).toMatchObject({ status: 'ok', provider: 'zai-coding-cn' })
  })

  it('answers unsupported for a provider no adapter handles without probing public cloud hosts', async () => {
    const fetchFn = fetchOf({ name: 'magpie' })
    const { service } = serviceOf({
      provider: 'custom-openai',
      credentials: { apiKey: 'sk-live-secret', baseUrl: 'https://api.openai.com/v1' },
      fetchFn,
    })
    expect(await service.snapshot()).toEqual({
      status: 'unsupported',
      provider: 'custom-openai',
      intervalSec: 30,
    })
    expect(fetchFn).not.toHaveBeenCalled()

    const overviewService = new QuotaService({
      resolveSighting: () => undefined,
      listProviders: () => [
        { provider: 'custom-openai', active: true },
        { provider: 'anthropic', active: true },
      ],
      resolveCredentials: async (provider) => ({
        apiKey: 'sk-live-secret',
        baseUrl: provider === 'anthropic' ? 'https://api.anthropic.com/v1' : 'https://api.openai.com/v1',
      }),
      fetchFn,
    })
    const overview = await overviewService.snapshotAll()
    expect(overview.status).toBe('ok')
    if (overview.status === 'ok') {
      expect(overview.items).toEqual([])
    }
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('omits Authorization and API key headers during Magpie hello probes', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = []
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url)
      const normalizedHeaders: Record<string, string> = {}
      const rawHeaders = new Headers(init?.headers)
      rawHeaders.forEach((value, key) => { normalizedHeaders[key.toLowerCase()] = value })
      calls.push({ url: href, headers: normalizedHeaders })
      const body = href.endsWith('/v1')
        ? { name: 'magpie', version: '1.0.0' }
        : MAGPIE_BODY
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    const service = new QuotaService({
      resolveSighting: () => sightingOf('my-gateway'),
      resolveCredentials: async () => ({ apiKey: 'gw-secret', baseUrl: 'http://127.0.0.1:3425/v1' }),
      fetchFn,
      intervalSec: 30,
    })
    const payload = await service.snapshot()
    expect(payload).toMatchObject({ status: 'ok', adapterId: 'magpie-quotas' })
    expect(calls).toHaveLength(2)
    expect(calls[0]?.url).toBe('http://127.0.0.1:3425/v1')
    expect(calls[0]?.headers.authorization).toBeUndefined()
    expect(calls[0]?.headers['x-api-key']).toBeUndefined()
    expect(calls[1]?.url).toBe('http://127.0.0.1:3425/v1/magpie/quotas?kept=1')
    expect(calls[1]?.headers.authorization).toBe('Bearer gw-secret')

    // Direct MagpieDetector.detect() calls must also never leak apiKey on hello.
    calls.length = 0
    const detector = new MagpieDetector()
    expect(await detector.detect({ baseUrl: 'http://127.0.0.1:3425/v1', apiKey: 'gw-secret', fetchFn })).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.headers.authorization).toBeUndefined()
    expect(calls[0]?.headers['x-api-key']).toBeUndefined()
  })

  it('still allows explicit magpie route keys to probe and query remote gateways safely', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = []
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url)
      const normalizedHeaders: Record<string, string> = {}
      new Headers(init?.headers).forEach((value, key) => { normalizedHeaders[key.toLowerCase()] = value })
      calls.push({ url: href, headers: normalizedHeaders })
      const body = href.endsWith('/v1') ? { name: 'magpie' } : MAGPIE_BODY
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    const service = new QuotaService({
      resolveSighting: () => sightingOf('my-Magpie-remote'),
      resolveCredentials: async () => ({ apiKey: 'remote-key', baseUrl: 'https://gw.example.com/v1' }),
      fetchFn,
      intervalSec: 30,
    })
    const payload = await service.snapshot()
    expect(payload).toMatchObject({ status: 'ok', provider: 'my-Magpie-remote', adapterId: 'magpie-quotas' })
    expect(calls).toHaveLength(2)
    expect(calls[0]?.url).toBe('https://gw.example.com/v1')
    expect(calls[0]?.headers.authorization).toBeUndefined()
    expect(calls[0]?.headers['x-api-key']).toBeUndefined()
    expect(calls[1]?.url).toBe('https://gw.example.com/v1/magpie/quotas?kept=1')
    expect(calls[1]?.headers.authorization).toBe('Bearer remote-key')
  })

  it('answers no-credential without touching the network', async () => {
    const { service, fetchFn } = serviceOf({
      provider: 'zai-coding-cn',
      credentials: { apiKeyEnv: 'ZAI_CODING_CN_API_KEY' },
    })
    const payload = await service.snapshot()
    expect(payload).toMatchObject({
      status: 'error',
      provider: 'zai-coding-cn',
      adapterId: 'zhipu-coding-plan',
      error: {
        kind: 'no-credential',
        message: 'ZAI_CODING_CN_API_KEY',
        reason: 'missing-credential',
        credentialEnv: 'ZAI_CODING_CN_API_KEY',
      },
    })
    expect(fetchFn).not.toHaveBeenCalled()

    const noEnv = serviceOf({
      provider: 'zai-coding-cn',
      credentials: {},
    })
    const noEnvPayload = await noEnv.service.snapshot()
    expect(noEnvPayload).toMatchObject({
      status: 'error',
      error: {
        kind: 'no-credential',
        message: 'zai-coding-cn',
        reason: 'missing-credential',
      },
    })
    if (noEnvPayload.status === 'error') {
      expect('credentialEnv' in noEnvPayload.error).toBe(false)
    }
  })

  it('serves the ok payload stamped with identity and cadence', async () => {
    const { service } = serviceOf({ provider: 'zai-coding-cn' })
    const payload = await service.snapshot()
    expect(payload).toMatchObject({
      status: 'ok',
      provider: 'zai-coding-cn',
      adapterId: 'zhipu-coding-plan',
      planTier: 'Lite',
      intervalSec: 30,
      windows: [{ tier: 'five_hour', usedPercent: 62.5 }],
    })
  })

  it('caches one provider result for the TTL window', async () => {
    const { service, fetchFn } = serviceOf({ provider: 'zai-coding-cn' })
    await service.snapshot()
    await service.snapshot()
    // Zhipu issues 2 parallel requests per query (quota limit + reset-card inventory);
    // the second snapshot hits the TTL cache with zero extra requests.
    expect(fetchFn).toHaveBeenCalledTimes(2)
  })

  it('re-queries after the TTL expires and dedupes concurrent callers', async () => {
    let at = 1_000_000
    const { service, fetchFn } = serviceOf({
      provider: 'zai-coding-cn',
      cacheTtlMs: 100,
      now: () => at,
    })
    await service.snapshot()
    // Past the TTL, two concurrent snapshots share ONE in-flight query (2 requests each).
    at += 101
    await Promise.all([service.snapshot(), service.snapshot()])
    expect(fetchFn).toHaveBeenCalledTimes(4)
    // Another expiry serves a fresh query again.
    at += 101
    await service.snapshot()
    expect(fetchFn).toHaveBeenCalledTimes(6)
  })

  it('does not cache transport failures so a retry re-queries', async () => {
    const { service, fetchFn } = serviceOf({
      provider: 'zai-coding-cn',
      fetchFn: fetchOf({ message: 'no auth' }, 401),
    })
    const payload = await service.snapshot()
    expect(payload).toMatchObject({
      status: 'error',
      error: { kind: 'auth', message: 'HTTP 401', reason: 'unauthorized', httpStatus: 401 },
    })
    const again = await service.snapshot()
    expect(again).toMatchObject({
      status: 'error',
      error: { kind: 'auth', reason: 'unauthorized', httpStatus: 401 },
    })
    expect(fetchFn).toHaveBeenCalledTimes(4)
  })

  it('wraps a non-JSON body as a parse failure with invalid-json reason', async () => {
    const fetchFn = vi.fn(async () => new Response('not json', { status: 200 }))
    const { service } = serviceOf({ provider: 'zai-coding-cn', fetchFn })
    const payload = await service.snapshot()
    expect(payload).toMatchObject({ status: 'error', error: { kind: 'parse', reason: 'invalid-json' } })
  })

  it('normalizes HTTP statuses, timeouts, unreachable errors, shape errors, and unexpected throws', async () => {
    for (const [status, expectedKind, expectedReason] of [
      [401, 'auth', 'unauthorized'],
      [403, 'auth', 'forbidden'],
      [404, 'http', 'endpoint-not-found'],
      [429, 'http', 'rate-limited'],
      [502, 'http', 'server-error'],
      [400, 'http', 'provider-error'],
    ] as const) {
      const { service } = serviceOf({
        provider: 'zai-coding-cn',
        fetchFn: fetchOf({ error: 'x' }, status),
      })
      const res = await service.snapshot()
      expect(res).toMatchObject({
        status: 'error',
        error: { kind: expectedKind, message: `HTTP ${String(status)}`, reason: expectedReason, httpStatus: status },
      })
    }

    const timeoutFetch = vi.fn(async () => {
      const err = new Error('timed out')
      err.name = 'TimeoutError'
      throw err
    })
    const timeoutRes = await serviceOf({ provider: 'zai-coding-cn', fetchFn: timeoutFetch }).service.snapshot()
    expect(timeoutRes).toMatchObject({ status: 'error', error: { kind: 'network', reason: 'timeout' } })
    if (timeoutRes.status === 'error') {
      expect('httpStatus' in timeoutRes.error).toBe(false)
    }

    const offlineFetch = vi.fn(async () => { throw new Error('ECONNREFUSED') })
    const offlineRes = await serviceOf({ provider: 'zai-coding-cn', fetchFn: offlineFetch }).service.snapshot()
    expect(offlineRes).toMatchObject({ status: 'error', error: { kind: 'network', reason: 'unreachable', message: 'ECONNREFUSED' } })

    // Legacy 2-arg QuotaQueryError('parse', ...) defaults reason to 'unexpected-shape'
    const shapeRes = await serviceOf({
      provider: 'zai-coding-cn',
      fetchFn: fetchOf({ unexpected: true }, 200),
    }).service.snapshot()
    expect(shapeRes).toMatchObject({ status: 'error', error: { kind: 'parse', reason: 'unexpected-shape' } })

    // Uncaught non-QuotaQueryError maps to kind: 'parse' + reason: 'internal'
    const throwingDetector = {
      detect: async () => true,
    } as unknown as NonNullable<ConstructorParameters<typeof QuotaService>[0]['magpieDetector']>
    const internalService = new QuotaService({
      resolveSighting: () => sightingOf('my-gw'),
      resolveCredentials: async () => ({ baseUrl: 'http://127.0.0.1:3425/v1' }),
      fetchFn: vi.fn(async () => {
        // Return a Response whose .json() resolves to a getter-throwing object
        return {
          ok: true,
          status: 200,
          json: async () => ({
            get data(): never {
              throw new TypeError('boom')
            },
          }),
        } as unknown as Response
      }),
      magpieDetector: throwingDetector,
    })
    const internalRes = await internalService.snapshot()
    expect(internalRes).toMatchObject({ status: 'error', error: { kind: 'parse', reason: 'internal', message: 'boom' } })
  })

  it('attaches structured reasons in fetchJson, requireObject, and requireArray', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(
      fetchJson(
        {
          provider: 'test',
          apiKey: '',
          signal: controller.signal,
          fetchFn: vi.fn(async () => { throw new Error('aborted') }),
        },
        'https://example.com',
      ),
    ).rejects.toMatchObject({ kind: 'network', reason: 'timeout' })

    expect(() => requireObject({}, 'data')).toThrow(QuotaQueryError)
    try {
      requireObject({}, 'data')
    } catch (err) {
      expect(err).toMatchObject({ kind: 'parse', reason: 'unexpected-shape' })
    }
    try {
      requireArray({}, 'items')
    } catch (err) {
      expect(err).toMatchObject({ kind: 'parse', reason: 'unexpected-shape' })
    }
  })

  it('serves separate cache slots per provider', async () => {
    const fetchFn = fetchOf(ZHIPU_BODY)
    let provider: string | undefined = 'zai-coding-cn'
    const service = new QuotaService({
      resolveSighting: () => sightingOf(provider),
      resolveCredentials: async () => ({ apiKey: 'sk' }),
      fetchFn,
      intervalSec: 60,
    })
    await service.snapshot()
    provider = 'deepseek-official'
    await service.snapshot()
    // Zhipu (2 requests) + DeepSeek (1 request) = 3
    expect(fetchFn).toHaveBeenCalledTimes(3)
  })

  it('scopes one magpie route to separate cache slots per model', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify(MAGPIE_BODY), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    let model = 'zcode/glm-4.7'
    const service = new QuotaService({
      resolveSighting: () => sightingOf('magpie', model),
      resolveCredentials: async () => ({ baseUrl: 'http://127.0.0.1:3425/v1' }),
      fetchFn,
      intervalSec: 30,
    })
    // The model's provider prefix keeps its own cached card set; a
    // different model on the same route re-queries rather than serving
    // the other model's cards.
    await service.snapshot()
    model = 'deepseek/chat'
    await service.snapshot()
    expect(fetchFn).toHaveBeenCalledTimes(2)
  })

  it('scopes by the live chip model before a request and over a stale tracked model', async () => {
    const fetchFn = fetchOf(MAGPIE_BODY)
    const service = new QuotaService({
      resolveSighting: () => sightingOf('magpie', 'zcode/old'),
      resolveCredentials: async () => ({}),
      fetchFn,
    })
    const balance = await service.snapshot('s1', 'magpie', 'deepseek/chat')
    expect(balance).toMatchObject({ status: 'ok', windows: [{ tier: 'balance', card: 'DeepSeek' }] })
    if (balance.status !== 'ok') throw new Error('expected ok')
    expect(balance.windows).toHaveLength(1)
    const zcode = await service.snapshot('s1', 'magpie', 'zcode/glm-4.7')
    if (zcode.status !== 'ok') throw new Error('expected ok')
    expect(zcode.windows).toHaveLength(2)
    const fleet = await service.snapshot('s1', 'magpie', 'group/quick')
    if (fleet.status !== 'ok') throw new Error('expected ok')
    expect(fleet.windows).toHaveLength(3)
    expect(await service.snapshot('s1', 'magpie', 'deepseek/chat')).toEqual(balance)
    expect(fetchFn).toHaveBeenCalledTimes(3)
    for (const call of fetchFn.mock.calls) {
      expect(String(call[0])).toContain('/v1/magpie/quotas?kept=1')
    }
    const fresh = new QuotaService({
      resolveSighting: () => undefined,
      resolveCredentials: async () => ({}),
      fetchFn,
    })
    expect(await fresh.snapshot('new', 'magpie', 'deepseek/chat')).toMatchObject({ windows: balance.windows })
    // A model with no paired provider hint must not override tracked intent.
    const unpaired = await service.snapshot('s1', undefined, 'deepseek/chat')
    if (unpaired.status !== 'ok') throw new Error('expected ok')
    expect(unpaired.windows).toHaveLength(2)
  })

  it('routes an unknown route to magpie when the base URL answers the hello', async () => {
    // A user-declared OpenAI-compatible profile named "my-gateway" at a
    // loopback port: no registry entry matches, so the service probes
    // the gateway's hello before answering unsupported.
    const fetchFn = vi.fn(async (url: string | URL | Request) => {
      const href = String(url)
      const body = href.endsWith('/v1')
        ? { name: 'magpie', version: '1.0.0', models: 42 }
        : href.endsWith('/v1/magpie/quotas?kept=1')
          ? MAGPIE_BODY
          : { error: `unexpected ${href}` }
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    const service = new QuotaService({
      resolveSighting: () => sightingOf('my-gateway'),
      resolveCredentials: async () => ({ apiKey: 'gw-key', baseUrl: 'http://127.0.0.1:3425/v1' }),
      fetchFn,
      intervalSec: 30,
    })
    const payload = await service.snapshot()
    expect(payload).toMatchObject({
      status: 'ok',
      provider: 'my-gateway',
      providerName: 'my-gateway · Magpie',
      adapterId: 'magpie-quotas',
    })
    // No model in the sighting: the whole fleet answers (both cards).
    if (payload.status !== 'ok') throw new Error('expected ok payload')
    expect(payload.windows.length).toBe(3)
    expect(fetchFn.mock.calls[0]?.[0]).toBe('http://127.0.0.1:3425/v1')
  })

  it('keeps an unknown route unsupported when the hello is not magpie', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ object: 'list', data: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    const service = new QuotaService({
      resolveSighting: () => sightingOf('lm-studio'),
      resolveCredentials: async () => ({ baseUrl: 'http://127.0.0.1:1234/v1' }),
      fetchFn,
      intervalSec: 30,
    })
    expect(await service.snapshot()).toEqual({
      status: 'unsupported',
      provider: 'lm-studio',
      intervalSec: 30,
    })
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it('qualifies a host-matched custom route with the adapter family label', async () => {
    // A user-declared route named "OpenAI" whose base URL points at the
    // OpenCode Go endpoint: the adapter owns the QUOTA, so the alias gains
    // the family label instead of claiming the windows as OpenAI's.
    const { service } = serviceOf({
      provider: 'my-openai',
      credentials: { apiKey: 'sk-test', baseUrl: 'https://opencode.ai/zen/go/v1', displayName: 'OpenAI' },
      fetchFn: fetchOf({ usage: { rolling: { status: 'ok', percent: 12.5 }, weekly: { percent: 40 } } }),
    })
    const payload = await service.snapshot()
    expect(payload).toMatchObject({
      status: 'ok',
      provider: 'my-openai',
      providerName: 'OpenAI · OpenCode Go',
      adapterId: 'opencode-go',
      windows: [{ tier: 'five_hour', usedPercent: 12.5 }, { tier: 'weekly', usedPercent: 40 }],
    })
  })

  it('falls back to the route key as the alias when no display name resolves', async () => {
    const { service } = serviceOf({
      provider: 'my-gw',
      credentials: { apiKey: 'sk-test', baseUrl: 'https://opencode.ai/zen/go/v1' },
      fetchFn: fetchOf({ usage: { rolling: { percent: 5 } } }),
    })
    expect(await service.snapshot()).toMatchObject({ providerName: 'my-gw · OpenCode Go' })
  })

  it.each([
    [{}, 'DeepSeek Account'],
    [{ displayName: '' }, 'DeepSeek Account'],
    [{ displayName: 'DeepSeek' }, 'DeepSeek Account'],
    [{ displayName: 'Custom Account' }, 'Custom Account'],
  ] as const)('reads DeepSeek account wallets without an API key for %j', async (credentials, providerName) => {
    const readAccountBalance = vi.fn(async () => ({
      status: 'ready' as const,
      value: [{ currency: 'CNY', balance: '42.00' }],
      bonusWallets: [{ currency: 'CNY', balance: '5.00' }],
    }))
    const fetchFn = fetchOf(ZHIPU_BODY)
    const service = new QuotaService({
      resolveSighting: () => sightingOf('deepseek-account'),
      resolveCredentials: async () => credentials,
      fetchFn,
      readAccountBalance,
      intervalSec: 30,
    })
    const payload = await service.snapshot()
    expect(payload).toMatchObject({
      status: 'ok',
      provider: 'deepseek-account',
      providerName,
      adapterId: 'deepseek-account',
      windows: [
        { tier: 'balance', remainingValue: 42, unit: 'cny', balanceKind: 'recharge' },
        { tier: 'balance', remainingValue: 5, unit: 'cny', balanceKind: 'bonus' },
      ],
    })
    expect(fetchFn).not.toHaveBeenCalled()
    await service.snapshot()
    expect(readAccountBalance).toHaveBeenCalledTimes(1)
  })

  it('keeps the plain display name for a catalog route the adapter owns', async () => {
    const { service } = serviceOf({
      provider: 'zai-coding-cn',
      credentials: { apiKey: 'sk-test', displayName: '智谱 Coding Plan' },
    })
    expect(await service.snapshot()).toMatchObject({ providerName: '智谱 Coding Plan' })
  })

  it('labels deepseek-official as DeepSeek API to pair with DeepSeek Account', async () => {
    const { service } = serviceOf({
      provider: 'deepseek-official',
      credentials: { apiKey: 'sk-ds', displayName: 'DeepSeek' },
      fetchFn: fetchOf({
        is_available: true,
        balance_infos: [{ currency: 'CNY', total_balance: '162.53' }],
      }),
    })
    expect(await service.snapshot()).toMatchObject({ providerName: 'DeepSeek API' })
  })

  it.each([
    ['DeepSeek ApiKey', 'DeepSeek API'],
    ['Custom API', 'Custom API · Zhipu GLM Coding Plan'],
  ])('preserves the official label fallback and the host-matched custom alias for %s', async (displayName, providerName) => {
    const { service } = serviceOf({
      provider: 'deepseek-official',
      credentials: { baseUrl: 'https://open.bigmodel.cn', displayName },
    })
    expect(await service.snapshot()).toMatchObject({
      status: 'error',
      provider: 'deepseek-official',
      providerName,
      adapterId: 'zhipu-coding-plan',
      error: { kind: 'no-credential' },
    })
  })

  describe('snapshotAll (global overview)', () => {
    it('aggregates configured providers, hides unconfigured/unsupported/signed-out ones, and preserves runtime errors', async () => {
      const fetchFn = vi.fn(async (input: string | URL) => {
        const url = String(input)
        if (url.includes('bigmodel.cn')) {
          return new Response(JSON.stringify(ZHIPU_BODY), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (url.includes('openrouter.ai')) {
          return new Response(JSON.stringify({ error: 'upstream down' }), { status: 502, headers: { 'content-type': 'application/json' } })
        }
        throw new Error(`unexpected url ${url}`)
      })
      const service = new QuotaService({
        resolveSighting: () => undefined,
        listProviders: () => [
          { provider: 'zai-coding-cn', active: true },
          { provider: 'openrouter', active: true },
          { provider: 'kimi-coding' }, // no api key -> hidden
          { provider: 'deepseek-account', active: true }, // signed out -> hidden
          { provider: 'openai', active: false }, // unsupported -> hidden
        ],
        resolveCredentials: async (provider) => {
          if (provider === 'zai-coding-cn') return { apiKey: 'sk-z', displayName: 'Zhipu Coding' }
          if (provider === 'openrouter') return { apiKey: 'sk-or', displayName: 'OpenRouter' }
          if (provider === 'kimi-coding') return { displayName: 'Kimi Coding', apiKeyEnv: 'KIMI_API_KEY' }
          if (provider === 'deepseek-account') return { displayName: 'DeepSeek Account' }
          return { displayName: 'OpenAI' }
        },
        readAccountBalance: async () => null,
        fetchFn,
        now: () => 1_700_000_000_000,
      })

      const overview = await service.snapshotAll()
      expect(overview.status).toBe('ok')
      if (overview.status !== 'ok') return
      expect(overview.fetchedAt).toBe(1_700_000_000_000)
      expect(overview.items.map(i => ({ provider: i.provider, status: i.status }))).toEqual([
        { provider: 'openrouter', status: 'error' },
        { provider: 'zai-coding-cn', status: 'ok' },
      ])
    })

    it('reuses TTL cache by default, bypasses it on forceRefresh, and supports single-provider refresh', async () => {
      let calls = 0
      const fetchFn = vi.fn(async () => {
        calls += 1
        return new Response(JSON.stringify(ZHIPU_BODY), { status: 200, headers: { 'content-type': 'application/json' } })
      })
      const service = new QuotaService({
        resolveSighting: () => undefined,
        listProviders: () => [
          { provider: 'zai-coding-cn', active: true },
          { provider: 'deepseek-account', active: true },
        ],
        resolveCredentials: async (provider) =>
          provider === 'zai-coding-cn'
            ? { apiKey: 'sk-z', displayName: 'Zhipu Coding' }
            : { displayName: 'DeepSeek Account' },
        readAccountBalance: vi.fn(async () => ({
          value: [{ currency: 'CNY', balance: '10.00' }],
          bonusWallets: [],
        })),
        fetchFn,
        now: () => 1_700_000_000_000,
      })

      const first = await service.snapshotAll()
      expect(first.status === 'ok' ? first.items.length : 0).toBe(2)
      expect(calls).toBe(2)

      // Cached read
      await service.snapshotAll()
      expect(calls).toBe(2)

      // Force refresh one provider only
      const single = await service.snapshotAll({ forceRefresh: true, provider: 'zai-coding-cn' })
      expect(single.status === 'ok' ? single.items.map(i => i.provider) : []).toEqual(['zai-coding-cn'])
      expect(calls).toBe(4)
    })

    it('deduplicates routes pointing to the same Magpie gateway or sharing the same adapter + endpoint + key', async () => {
      const magpieBody = {
        data: [
          {
            provider: 'grok',
            name: 'Grok',
            kind: 'subscription',
            windows: [{ name: 'Weekly', used: 45 }],
          },
        ],
      }
      let magpieCalls = 0
      const fetchFn = vi.fn(async (input: string | URL) => {
        const url = String(input)
        if (url.endsWith('/v1/magpie/quotas?kept=1')) {
          magpieCalls += 1
          return new Response(JSON.stringify(magpieBody), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (url.endsWith('/v1')) {
          return new Response(JSON.stringify({ name: 'magpie' }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        throw new Error(`unexpected url ${url}`)
      })
      const service = new QuotaService({
        resolveSighting: () => undefined,
        listProviders: () => [
          { provider: 'magpie-responses', active: true },
          { provider: 'magpie', active: true },
        ],
        resolveCredentials: async (provider) => ({
          baseUrl: 'http://127.0.0.1:3425/v1',
          displayName: provider === 'magpie' ? 'Magpie' : 'Magpie · Responses',
        }),
        fetchFn,
        now: () => 1_700_000_000_000,
      })

      const overview = await service.snapshotAll()
      expect(overview.status).toBe('ok')
      if (overview.status !== 'ok') return
      expect(overview.items).toHaveLength(1)
      expect(overview.items[0]).toMatchObject({
        provider: 'magpie',
        providerName: 'Magpie',
        mergedProviders: ['magpie-responses'],
      })
      expect(magpieCalls).toBe(1)
    })
  })
})
