/**
 * Custom relay balance endpoint tests: the fail-loud configuration
 * validation, the matching rules, the figure extraction / scaling, and the
 * safety red lines — same-origin target resolution, the https-or-loopback
 * protocol rule, `redirect: 'error'` plus the 3xx backstop, the 256 KiB
 * body ceiling (declared and streamed), header templating, and the
 * no-key-in-any-message guarantee.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  CUSTOM_QUOTA_TIMEOUT_MS,
  MAX_CUSTOM_QUOTA_RESPONSE_BYTES,
  createCustomQuotaAdapters,
  isLoopbackHost,
  matchesBaseUrlPrefix,
  resolveCustomEndpointUrl,
  validateCustomQuotaEndpoints,
} from '../src/quota/adapters/custom.ts'
import { QuotaQueryError } from '../src/quota/types.ts'
import type { QuotaQueryContext } from '../src/quota/types.ts'
import { validateQuotaConfig } from '../src/quota/plugin.ts'

/** The key every assertion checks the error messages never echo. */
const SECRET = 'sk-secret-do-not-leak-1234567890'
/** The provider base URL every query context carries unless a case says otherwise. */
const DEFAULT_BASE = 'https://relay.example.com/v1'

/** One captured outbound call. */
interface Call {
  url: string
  init: RequestInit
}

/** A stub transport answering one response factory, capturing every call. */
function transportOf(makeResponse: () => Response): { fetchFn: typeof fetch; calls: Call[] } {
  const calls: Call[] = []
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} })
    return makeResponse()
  }) as unknown as typeof fetch
  return { fetchFn, calls }
}

/** A query context over a stub transport answering one JSON body. A
 * `baseUrl` key present in `options` wins, so a case can pass `undefined`
 * to exercise the missing-base-URL refusal. */
function contextOf(options: {
  body?: unknown
  status?: number
  baseUrl?: string
  apiKey?: string
  response?: () => Response
} = {}): { ctx: QuotaQueryContext; calls: Call[] } {
  const { fetchFn, calls } = transportOf(options.response ?? (() => new Response(
    JSON.stringify(options.body ?? {}),
    { status: options.status ?? 200, headers: { 'content-type': 'application/json' } },
  )))
  const baseUrl = 'baseUrl' in options ? options.baseUrl : DEFAULT_BASE
  return {
    ctx: {
      provider: 'my-relay',
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      apiKey: options.apiKey ?? SECRET,
      fetchFn,
    },
    calls,
  }
}

/** Compile one raw rule entry (validated first, as the plugin does). */
function adapterOf(entry: unknown) {
  const [compiled] = createCustomQuotaAdapters(validateCustomQuotaEndpoints([entry]))
  if (compiled === undefined) throw new Error('no adapter compiled')
  return compiled.adapter
}

/** Compile several raw rule entries at once. */
function adaptersOf(entries: readonly unknown[]) {
  return createCustomQuotaAdapters(validateCustomQuotaEndpoints(entries))
}

/** A minimal valid rule over a relative endpoint. */
function ruleOf(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    label: 'My Relay',
    provider: 'my-relay',
    endpoint: '/api/user/self',
    extract: { balancePath: 'data.quota', unit: 'USD' },
    ...overrides,
  }
}

/** The headers one captured call carried. */
function headersOf(call: Call | undefined): Record<string, string> {
  return (call?.init.headers ?? {}) as Record<string, string>
}

/** A response whose body arrives as chunks, exposing whether it was cancelled. */
function streamingResponse(chunkSizes: readonly number[]): { response: Response; cancelled: () => boolean } {
  let cancelled = false
  let index = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunkSizes.length) {
        controller.close()
        return
      }
      controller.enqueue(new Uint8Array(chunkSizes[index] ?? 0).fill(0x20))
      index += 1
    },
    cancel() { cancelled = true },
  })
  return { response: new Response(stream, { status: 200 }), cancelled: () => cancelled }
}

describe('validateCustomQuotaEndpoints — accepted configurations', () => {
  it('accepts a NewAPI/OneAPI rule with a quota divisor', () => {
    const [config] = validateCustomQuotaEndpoints([{
      id: 'newapi',
      label: 'NewAPI 中转站',
      windowLabel: 'API 额度',
      provider: 'my-relay',
      baseUrlPrefix: 'https://relay.example.com/v1',
      endpoint: '/api/user/self',
      headers: { 'new-api-user': '1' },
      extract: {
        balancePath: 'data.quota',
        usedPath: 'data.used_quota',
        unit: 'USD',
        divisor: 500000,
      },
    }])
    expect(config).toEqual({
      id: 'newapi',
      label: 'NewAPI 中转站',
      windowLabel: 'API 额度',
      provider: 'my-relay',
      baseUrlPrefix: 'https://relay.example.com/v1',
      endpoint: '/api/user/self',
      headers: { 'new-api-user': '1' },
      extract: {
        balancePath: 'data.quota',
        usedPath: 'data.used_quota',
        unit: 'USD',
        divisor: 500000,
      },
    })
  })

  it('accepts the OpenRouter-style total + used pair and a bare balance path', () => {
    const configs = validateCustomQuotaEndpoints([
      {
        label: 'Credits',
        provider: 'credits-relay',
        endpoint: 'credits',
        extract: { totalPath: 'data.total_credits', usedPath: 'data.total_usage', unit: 'USD', scale: 0.01 },
      },
      {
        label: 'Balance only',
        baseUrlPrefix: 'https://relay.example.com',
        endpoint: 'https://relay.example.com/balance',
        extract: { balancePath: 'balance', unit: 'CNY' },
      },
    ])
    expect(configs).toHaveLength(2)
    expect(configs[1]?.extract).toEqual({ balancePath: 'balance', unit: 'CNY' })
  })

  it('accepts a public or local endpoint that needs no API key', () => {
    const configs = validateCustomQuotaEndpoints([
      {
        label: 'Public status',
        baseUrlPrefix: 'http://127.0.0.1:8080/v1',
        endpoint: '/status/balance',
        usesApiKey: false,
        extract: { balancePath: 'balance', unit: 'CNY' },
      },
      {
        label: 'Local relay',
        provider: 'local-relay',
        baseUrlPrefix: 'http://localhost:3000/v1',
        endpoint: '/api/balance',
        method: 'GET',
        usesApiKey: false,
        headers: { 'x-station': 'home' },
        extract: { balancePath: 'data.balance', unit: 'USD' },
      },
    ])
    expect(configs[0]?.usesApiKey).toBe(false)
    expect(configs[1]?.method).toBe('GET')
  })

  it('accepts the {{apiKey}} placeholder in a header template', () => {
    const [config] = validateCustomQuotaEndpoints([ruleOf({
      headers: { authorization: 'Bearer {{apiKey}}', 'x-api-key': '{{apiKey}}' },
    })])
    expect(config?.headers).toEqual({ authorization: 'Bearer {{apiKey}}', 'x-api-key': '{{apiKey}}' })
  })

  it('accepts an explicit GET method and both match fields together', () => {
    const [config] = validateCustomQuotaEndpoints([ruleOf({
      method: 'GET',
      baseUrlPrefix: 'https://relay.example.com/v1',
    })])
    expect(config?.method).toBe('GET')
    expect(config?.baseUrlPrefix).toBe('https://relay.example.com/v1')
  })
})

describe('validateCustomQuotaEndpoints — fail-loud rejections', () => {
  /** Every rejection must name the offending configuration path. */
  function expectRejected(entry: unknown, pattern: RegExp): void {
    expect(() => validateCustomQuotaEndpoints([entry])).toThrow(pattern)
  }

  it('rejects a non-array and an over-long list', () => {
    expect(() => validateCustomQuotaEndpoints({})).toThrow(/customEndpoints: must be an array/u)
    const many = Array.from({ length: 65 }, (_, index) => ruleOf({ id: `r${String(index)}` }))
    expect(() => validateCustomQuotaEndpoints(many)).toThrow(/at most 64 entries/u)
  })

  it('rejects a non-object entry and unknown keys', () => {
    expect(() => validateCustomQuotaEndpoints([null])).toThrow(/customEndpoints\[0\]: must be an object/u)
    expect(() => validateCustomQuotaEndpoints([[]])).toThrow(/customEndpoints\[0\]: must be an object/u)
    expectRejected(ruleOf({ extra: true }), /customEndpoints\[0\]: unknown key "extra"/u)
    expectRejected(ruleOf({ extract: { balancePath: 'a', unit: 'USD', extra: 1 } }),
      /customEndpoints\[0\]\.extract: unknown key "extra"/u)
  })

  it('rejects a rule that names neither provider nor baseUrlPrefix', () => {
    expectRejected({
      label: 'Orphan',
      endpoint: '/balance',
      extract: { balancePath: 'balance', unit: 'USD' },
    }, /customEndpoints\[0\]: needs "provider", "baseUrlPrefix", or both/u)
  })

  it('rejects a blank label, an over-long label and a blank windowLabel', () => {
    expectRejected(ruleOf({ label: '   ' }), /customEndpoints\[0\]\.label: must not be blank/u)
    expectRejected(ruleOf({ label: 'x'.repeat(81) }), /customEndpoints\[0\]\.label: must be at most 80 characters/u)
    expectRejected(ruleOf({ windowLabel: '' }), /customEndpoints\[0\]\.windowLabel: must not be blank/u)
    expectRejected(ruleOf({ windowLabel: 'x'.repeat(41) }), /customEndpoints\[0\]\.windowLabel: must be at most 40 characters/u)
  })

  it('rejects a non-GET method', () => {
    expectRejected(ruleOf({ method: 'POST' }), /customEndpoints\[0\]\.method: must be "GET"/u)
  })

  it('rejects a path outside the whitelisted grammar', () => {
    expectRejected(ruleOf({ extract: { balancePath: 'data.__proto__.quota', unit: 'USD' } }),
      /customEndpoints\[0\]\.extract\.balancePath: .*prototype-chain/u)
    expectRejected(ruleOf({ extract: { balancePath: 'data.items[*].quota', unit: 'USD' } }),
      /customEndpoints\[0\]\.extract\.balancePath/u)
    expectRejected(ruleOf({ extract: { totalPath: 'a[?(@.x>1)]', usedPath: 'b', unit: 'USD' } }),
      /customEndpoints\[0\]\.extract\.totalPath/u)
  })

  it('rejects an incomplete extraction block', () => {
    expectRejected(ruleOf({ extract: { unit: 'USD' } }),
      /customEndpoints\[0\]\.extract: needs "balancePath", or both "totalPath" and "usedPath"/u)
    expectRejected(ruleOf({ extract: { totalPath: 'data.total', unit: 'USD' } }),
      /customEndpoints\[0\]\.extract: needs "balancePath", or both "totalPath" and "usedPath"/u)
    expectRejected(ruleOf({ extract: { balancePath: 'a', unit: 'EUR' } }),
      /customEndpoints\[0\]\.extract\.unit: must be "USD" or "CNY"/u)
    expectRejected(ruleOf({ extract: undefined }), /customEndpoints\[0\]\.extract: must be an object/u)
  })

  it('rejects a non-positive or non-finite scale / divisor', () => {
    expectRejected(ruleOf({ extract: { balancePath: 'a', unit: 'USD', scale: 0 } }),
      /customEndpoints\[0\]\.extract\.scale: must be a finite positive number/u)
    expectRejected(ruleOf({ extract: { balancePath: 'a', unit: 'USD', scale: -1 } }),
      /customEndpoints\[0\]\.extract\.scale/u)
    expectRejected(ruleOf({ extract: { balancePath: 'a', unit: 'USD', divisor: 0 } }),
      /customEndpoints\[0\]\.extract\.divisor: must be a finite positive number/u)
    expectRejected(ruleOf({ extract: { balancePath: 'a', unit: 'USD', divisor: Number.NaN } }),
      /customEndpoints\[0\]\.extract\.divisor/u)
    expectRejected(ruleOf({ extract: { balancePath: 'a', unit: 'USD', scale: '2' } }),
      /customEndpoints\[0\]\.extract\.scale/u)
  })

  it('rejects an insecure endpoint URL', () => {
    expectRejected(ruleOf({ endpoint: '//evil.com/balance' }),
      /customEndpoints\[0\]\.endpoint: must not be a protocol-relative URL/u)
    expectRejected(ruleOf({ endpoint: 'http://relay.example.com/balance' }),
      /customEndpoints\[0\]\.endpoint: must be https, or http on a loopback host/u)
    expectRejected(ruleOf({ endpoint: 'https://user:pass@relay.example.com/balance' }),
      /customEndpoints\[0\]\.endpoint: must not embed credentials/u)
    expectRejected(ruleOf({ endpoint: 'ftp://relay.example.com/balance' }),
      /customEndpoints\[0\]\.endpoint: must be https, or http on a loopback host/u)
    expectRejected(ruleOf({ endpoint: '/balance\r\nX-Evil: 1' }),
      /customEndpoints\[0\]\.endpoint: must not contain control characters/u)
  })

  it('rejects an insecure baseUrlPrefix and a cross-origin absolute endpoint', () => {
    expectRejected(ruleOf({ provider: undefined, baseUrlPrefix: 'http://relay.example.com/v1' }),
      /customEndpoints\[0\]\.baseUrlPrefix: must be https, or http on a loopback host/u)
    expectRejected(ruleOf({ provider: undefined, baseUrlPrefix: 'https://u:p@relay.example.com/v1' }),
      /customEndpoints\[0\]\.baseUrlPrefix: must not embed credentials/u)
    expectRejected(ruleOf({ provider: undefined, baseUrlPrefix: 'https://relay.example.com/v1?x=1' }),
      /customEndpoints\[0\]\.baseUrlPrefix: must not carry a query string or fragment/u)
    expectRejected(ruleOf({
      provider: undefined,
      baseUrlPrefix: 'https://relay.example.com/v1',
      endpoint: 'https://other.example.com/balance',
    }), /customEndpoints\[0\]\.endpoint: must be same-origin with baseUrlPrefix/u)
  })

  it('rejects an endpoint containing a backslash', () => {
    // WHATWG URL parsing rewrites `\` into `/`, so `/\evil.com` silently
    // becomes a same-host path — refuse the spelling outright.
    expectRejected(ruleOf({ endpoint: '/\\evil.com' }),
      /customEndpoints\[0\]\.endpoint: must not contain a backslash/u)
    expectRejected(ruleOf({ endpoint: 'https://relay.example.com\\@evil.com/balance' }),
      /customEndpoints\[0\]\.endpoint: must not contain a backslash/u)
    expectRejected(ruleOf({ endpoint: 'user\\balance' }),
      /customEndpoints\[0\]\.endpoint: must not contain a backslash/u)
  })

  it('rejects header injection, unknown placeholders and literal credentials', () => {
    expectRejected(ruleOf({ headers: { 'x-token': 'a\r\nX-Evil: 1' } }),
      /customEndpoints\[0\]\.headers\.x-token: must not contain CR or LF/u)
    expectRejected(ruleOf({ headers: { 'bad name': 'x' } }),
      /customEndpoints\[0\]\.headers\.bad name: is not a legal HTTP header name/u)
    expectRejected(ruleOf({ headers: { host: 'evil.example.com' } }),
      /customEndpoints\[0\]\.headers\.host: is a protected transport header/u)
    expectRejected(ruleOf({ headers: { 'Content-Length': '0' } }),
      /customEndpoints\[0\]\.headers\.Content-Length: is a protected transport header/u)
    expectRejected(ruleOf({ headers: { authorization: 'Bearer {{API_KEY}}' } }),
      /customEndpoints\[0\]\.headers\.authorization: unsupported placeholder/u)
    expectRejected(ruleOf({ headers: { 'x-token': '{{env.SECRET}}' } }),
      /customEndpoints\[0\]\.headers\.x-token: unsupported placeholder/u)
    expectRejected(ruleOf({ headers: { authorization: `Bearer ${SECRET}` } }),
      /customEndpoints\[0\]\.headers\.authorization: must carry the "\{\{apiKey\}\}" placeholder/u)
    expectRejected(ruleOf({ headers: { 'x-api-key': 'literal-key' } }),
      /customEndpoints\[0\]\.headers\.x-api-key: must carry the "\{\{apiKey\}\}" placeholder/u)
  })

  it('rejects a placeholder on a rule that needs no API key', () => {
    expectRejected(ruleOf({ usesApiKey: false, headers: { authorization: 'Bearer {{apiKey}}' } }),
      /customEndpoints\[0\]\.headers\.authorization: must not use "\{\{apiKey\}\}" when usesApiKey is false/u)
    expectRejected(ruleOf({ usesApiKey: false, headers: { 'x-api-key': '{{apiKey}}' } }),
      /customEndpoints\[0\]\.headers\.x-api-key: must not use "\{\{apiKey\}\}" when usesApiKey is false/u)
  })

  it('refuses any credential header on a rule that needs no API key', () => {
    // The only value such a header could carry is a literal secret, which
    // the red line forbids — so declaring it at all is the violation.
    expectRejected(ruleOf({ usesApiKey: false, headers: { authorization: `Bearer ${SECRET}` } }),
      /customEndpoints\[0\]\.headers\.authorization: must not be declared when usesApiKey is false/u)
    expectRejected(ruleOf({ usesApiKey: false, headers: { Authorization: 'Token abc' } }),
      /customEndpoints\[0\]\.headers\.Authorization: must not be declared when usesApiKey is false/u)
    expectRejected(ruleOf({ usesApiKey: false, headers: { 'x-api-key': 'literal-key' } }),
      /customEndpoints\[0\]\.headers\.x-api-key: must not be declared when usesApiKey is false/u)
    expectRejected(ruleOf({ usesApiKey: false, headers: { 'X-API-Key': 'literal-key' } }),
      /customEndpoints\[0\]\.headers\.X-API-Key: must not be declared when usesApiKey is false/u)
    // A non-credential header stays allowed.
    const [config] = validateCustomQuotaEndpoints([ruleOf({
      usesApiKey: false,
      headers: { 'x-station': 'home', 'new-api-user': '1' },
    })])
    expect(config?.headers).toEqual({ 'x-station': 'home', 'new-api-user': '1' })
  })

  it('rejects header keys that differ only by case', () => {
    // HTTP field names are case-insensitive, so two spellings would merge on
    // the wire and one would silently override the other.
    expectRejected(ruleOf({
      headers: { Authorization: 'Bearer {{apiKey}}', authorization: 'Bearer {{apiKey}}' },
    }), /customEndpoints\[0\]\.headers\.authorization: duplicates the header "Authorization"/u)
    expectRejected(ruleOf({
      headers: { 'X-Api-Key': '{{apiKey}}', 'x-api-key': '{{apiKey}}' },
    }), /customEndpoints\[0\]\.headers\.x-api-key: duplicates the header "X-Api-Key"/u)
    expectRejected(ruleOf({
      headers: { 'X-Station': 'a', 'x-station': 'b' },
    }), /customEndpoints\[0\]\.headers\.x-station: duplicates the header "X-Station"/u)
    // Different names stay fine.
    const [config] = validateCustomQuotaEndpoints([ruleOf({
      headers: { Authorization: 'Bearer {{apiKey}}', 'x-api-key': '{{apiKey}}' },
    })])
    expect(config?.headers).toEqual({ Authorization: 'Bearer {{apiKey}}', 'x-api-key': '{{apiKey}}' })
  })

  it('rejects a duplicate explicit id and a malformed one', () => {
    expect(() => validateCustomQuotaEndpoints([ruleOf({ id: 'a' }), ruleOf({ id: 'a' })]))
      .toThrow(/customEndpoints\[1\]\.id: duplicates an earlier id "a"/u)
    expectRejected(ruleOf({ id: '-bad' }), /customEndpoints\[0\]\.id: must match/u)
    expectRejected(ruleOf({ id: 'x'.repeat(65) }), /customEndpoints\[0\]\.id: must match/u)
  })
})

describe('validateQuotaConfig — composition layer', () => {
  it('passes the custom endpoints through and defaults the rest', () => {
    const validated = validateQuotaConfig({ customEndpoints: [ruleOf()] })
    expect(validated.enabled).toBe(true)
    expect(validated.intervalSec).toBe(60)
    expect(validated.customEndpoints).toHaveLength(1)
    expect(validateQuotaConfig({}).customEndpoints).toEqual([])
  })

  it('rejects an unknown top-level key and a malformed customEndpoints', () => {
    expect(() => validateQuotaConfig({ extra: 1 } as never)).toThrow(/unknown key "extra"/u)
    expect(() => validateQuotaConfig({ customEndpoints: {} as never }))
      .toThrow(/customEndpoints: must be an array/u)
    expect(() => validateQuotaConfig({ customEndpoints: [ruleOf({ method: 'POST' })] }))
      .toThrow(/customEndpoints\[0\]\.method/u)
  })
})

describe('custom adapter — matching', () => {
  it('matches a provider route key exactly', () => {
    const adapter = adapterOf(ruleOf())
    expect(adapter.matches({ provider: 'my-relay' })).toBe(true)
    expect(adapter.matches({ provider: 'my-relay-2' })).toBe(false)
    expect(adapter.matches({ provider: 'other', baseUrl: 'https://relay.example.com/v1' })).toBe(false)
  })

  it('matches a base-URL prefix on a path-segment boundary', () => {
    const adapter = adapterOf(ruleOf({ provider: undefined, baseUrlPrefix: 'https://relay.example.com/v1' }))
    expect(adapter.matches({ provider: 'anything', baseUrl: 'https://relay.example.com/v1' })).toBe(true)
    expect(adapter.matches({ provider: 'anything', baseUrl: 'https://relay.example.com/v1/chat' })).toBe(true)
    expect(adapter.matches({ provider: 'anything', baseUrl: 'https://relay.example.com/v1/' })).toBe(true)
    // Not a segment boundary, not the same origin, no base URL at all.
    expect(adapter.matches({ provider: 'anything', baseUrl: 'https://relay.example.com/v10' })).toBe(false)
    expect(adapter.matches({ provider: 'anything', baseUrl: 'https://relay.example.com.evil.com/v1' })).toBe(false)
    expect(adapter.matches({ provider: 'anything', baseUrl: 'http://relay.example.com/v1' })).toBe(false)
    expect(adapter.matches({ provider: 'anything' })).toBe(false)
  })

  it('requires BOTH fields when provider and baseUrlPrefix are configured', () => {
    const adapter = adapterOf(ruleOf({ baseUrlPrefix: 'https://relay.example.com/v1' }))
    expect(adapter.matches({ provider: 'my-relay', baseUrl: 'https://relay.example.com/v1' })).toBe(true)
    expect(adapter.matches({ provider: 'other', baseUrl: 'https://relay.example.com/v1' })).toBe(false)
    expect(adapter.matches({ provider: 'my-relay', baseUrl: 'https://other.example.com/v1' })).toBe(false)
  })

  it('exposes the label, the timeout and a unique adapter id', () => {
    const compiled = adaptersOf([
      ruleOf({ id: 'newapi', label: 'NewAPI' }),
      ruleOf({ label: 'Second' }),
      ruleOf({ label: 'Third' }),
    ])
    expect(compiled.map(entry => entry.adapter.id)).toEqual(['custom:newapi', 'custom:2', 'custom:3'])
    expect(compiled[0]?.adapter.label).toBe('NewAPI')
    expect(compiled[0]?.adapter.preferredDisplayName).toBe('NewAPI')
    expect(compiled[0]?.adapter.queryTimeoutMs).toBe(CUSTOM_QUOTA_TIMEOUT_MS)
    expect(compiled.every(entry => entry.overrideBuiltin === false)).toBe(true)
  })

  it('keeps adapter ids unique when a derived id collides with an explicit one', () => {
    const compiled = adaptersOf([
      ruleOf({ id: '2', label: 'Explicit' }),
      ruleOf({ label: 'Derived' }),
    ])
    const ids = compiled.map(entry => entry.adapter.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids[0]).toBe('custom:2')
  })

  it('flags the override layer', () => {
    const compiled = adaptersOf([ruleOf({ overrideBuiltin: true })])
    expect(compiled[0]?.overrideBuiltin).toBe(true)
  })
})

describe('custom adapter — extraction and scaling', () => {
  it('reads a numeric, a string and a negative balance', async () => {
    const adapter = adapterOf(ruleOf({ extract: { balancePath: 'data.total_balance', unit: 'CNY' } }))
    const numeric = await adapter.query(contextOf({ body: { data: { total_balance: 110.5 } } }).ctx)
    expect(numeric.windows).toEqual([{ tier: 'balance', remainingValue: 110.5, unit: 'cny' }])
    const string = await adapter.query(contextOf({ body: { data: { total_balance: '110.00' } } }).ctx)
    expect(string.windows[0]?.remainingValue).toBe(110)
    // An overdrawn pay-as-you-go account reports a negative balance.
    const overdrawn = await adapter.query(contextOf({ body: { data: { total_balance: '-0.01' } } }).ctx)
    expect(overdrawn.windows[0]?.remainingValue).toBe(-0.01)
  })

  it('reads balance + total into a maxValue', async () => {
    const adapter = adapterOf(ruleOf({
      extract: { balancePath: 'data.remaining', totalPath: 'data.total', unit: 'USD' },
    }))
    const result = await adapter.query(contextOf({ body: { data: { remaining: 6.8, total: 10 } } }).ctx)
    expect(result.windows).toEqual([{ tier: 'balance', remainingValue: 6.8, maxValue: 10, unit: 'usd' }])
  })

  it('reads balance + used into a derived maxValue', async () => {
    const adapter = adapterOf(ruleOf({
      extract: { balancePath: 'data.remaining', usedPath: 'data.used', unit: 'USD' },
    }))
    const result = await adapter.query(contextOf({ body: { data: { remaining: 4, used: 6 } } }).ctx)
    expect(result.windows).toEqual([{ tier: 'balance', remainingValue: 4, maxValue: 10, unit: 'usd' }])
  })

  it('derives the remaining amount from total - used', async () => {
    const adapter = adapterOf(ruleOf({
      extract: { totalPath: 'data.total_credits', usedPath: 'data.total_usage', unit: 'USD', scale: 0.01 },
    }))
    const result = await adapter.query(contextOf({ body: { data: { total_credits: 1000, total_usage: 320 } } }).ctx)
    expect(result.windows).toEqual([{ tier: 'balance', remainingValue: 6.8, maxValue: 10, unit: 'usd' }])
  })

  it('normalizes a NewAPI/OneAPI quota response', async () => {
    const adapter = adapterOf({
      label: 'NewAPI',
      provider: 'my-relay',
      endpoint: '/api/user/self',
      extract: { balancePath: 'data.quota', usedPath: 'data.used_quota', unit: 'USD', divisor: 500000 },
    })
    const result = await adapter.query(contextOf({
      body: { data: { quota: 2500000, used_quota: 500000 } },
      baseUrl: 'https://relay.example.com/v1',
    }).ctx)
    expect(result.windows).toEqual([{ tier: 'balance', remainingValue: 5, maxValue: 6, unit: 'usd' }])
  })

  it('combines scale and divisor', async () => {
    const adapter = adapterOf(ruleOf({
      extract: { balancePath: 'data.cents', unit: 'CNY', scale: 1, divisor: 100 },
    }))
    const result = await adapter.query(contextOf({ body: { data: { cents: 12345 } } }).ctx)
    expect(result.windows[0]?.remainingValue).toBe(123.45)
  })

  it('walks array indexes and names the window column', async () => {
    const adapter = adapterOf({
      label: 'Relay',
      provider: 'my-relay',
      endpoint: '/balance',
      windowLabel: 'API 额度',
      extract: { balancePath: 'balances[0].amount', unit: 'USD' },
    })
    const result = await adapter.query(contextOf({
      body: { balances: [{ amount: 3.5 }, { amount: 9 }] },
      baseUrl: 'https://relay.example.com/v1',
    }).ctx)
    expect(result.windows).toEqual([
      { tier: 'balance', remainingValue: 3.5, unit: 'usd', name: 'API 额度' },
    ])
  })

  it('fails with a parse error when a required figure is missing or not numeric', async () => {
    const adapter = adapterOf(ruleOf())
    const missing = contextOf({ body: { data: {} } })
    await expect(adapter.query(missing.ctx)).rejects.toMatchObject({ kind: 'parse' })
    expect(missing.calls).toHaveLength(1)

    const wrongType = contextOf({ body: { data: { quota: 'n/a' } } })
    await expect(adapter.query(wrongType.ctx)).rejects.toMatchObject({ kind: 'parse' })

    const nullish = contextOf({ body: { data: null } })
    await expect(adapter.query(nullish.ctx)).rejects.toMatchObject({ kind: 'parse' })
  })

  it('fails when a configured total or used path reads no number', async () => {
    const withTotal = adapterOf(ruleOf({
      extract: { balancePath: 'data.remaining', totalPath: 'data.total', unit: 'USD' },
    }))
    await expect(withTotal.query(contextOf({ body: { data: { remaining: 1 } } }).ctx))
      .rejects.toMatchObject({ kind: 'parse' })
    const withUsed = adapterOf(ruleOf({
      extract: { balancePath: 'data.remaining', usedPath: 'data.used', unit: 'USD' },
    }))
    await expect(withUsed.query(contextOf({ body: { data: { remaining: 1 } } }).ctx))
      .rejects.toMatchObject({ kind: 'parse' })
    const derived = adapterOf(ruleOf({
      extract: { totalPath: 'data.total', usedPath: 'data.used', unit: 'USD' },
    }))
    await expect(derived.query(contextOf({ body: { data: { total: 10 } } }).ctx))
      .rejects.toMatchObject({ kind: 'parse' })
  })
})

describe('custom adapter — URL resolution and safety red lines', () => {
  it('joins an absolute-path and a relative endpoint to the base URL', async () => {
    const absolutePath = adapterOf(ruleOf({ endpoint: '/api/user/self' }))
    const first = contextOf({ body: { data: { quota: 1 } }, baseUrl: 'https://relay.example.com/v1' })
    await absolutePath.query(first.ctx)
    expect(first.calls[0]?.url).toBe('https://relay.example.com/api/user/self')

    const relative = adapterOf(ruleOf({ endpoint: 'user/balance' }))
    const second = contextOf({ body: { data: { quota: 1 } }, baseUrl: 'https://relay.example.com/proxy/v1' })
    await relative.query(second.ctx)
    expect(second.calls[0]?.url).toBe('https://relay.example.com/proxy/v1/user/balance')
  })

  it('accepts a same-origin absolute endpoint', async () => {
    const adapter = adapterOf(ruleOf({ endpoint: 'https://relay.example.com/api/balance' }))
    const { ctx, calls } = contextOf({ body: { data: { quota: 2 } }, baseUrl: 'https://relay.example.com/v1' })
    await adapter.query(ctx)
    expect(calls[0]?.url).toBe('https://relay.example.com/api/balance')
  })

  it('refuses a cross-origin target before any request leaves', async () => {
    const adapter = adapterOf(ruleOf({ endpoint: 'https://other.example.com/balance' }))
    for (const baseUrl of [
      'https://relay.example.com/v1',
      'https://relay.example.com:8443/v1',
      'http://relay.example.com/v1',
      'http://127.0.0.1:8080/v1',
    ]) {
      const { ctx, calls } = contextOf({ body: { data: { quota: 1 } }, baseUrl })
      await expect(adapter.query(ctx), baseUrl).rejects.toMatchObject({ kind: 'network' })
      expect(calls, baseUrl).toHaveLength(0)
    }
  })

  it('refuses a public http base URL and a missing one', async () => {
    const adapter = adapterOf(ruleOf())
    const insecure = contextOf({ body: { data: { quota: 1 } }, baseUrl: 'http://relay.example.com/v1' })
    await expect(adapter.query(insecure.ctx)).rejects.toMatchObject({ kind: 'network' })
    expect(insecure.calls).toHaveLength(0)

    const missing = contextOf({ body: { data: { quota: 1 } }, baseUrl: undefined })
    await expect(adapter.query(missing.ctx)).rejects.toMatchObject({ kind: 'network' })
    expect(missing.calls).toHaveLength(0)
  })

  it('allows a loopback http origin', async () => {
    const adapter = adapterOf(ruleOf({ usesApiKey: false }))
    for (const [baseUrl, expected] of [
      ['http://127.0.0.1:8080/v1', 'http://127.0.0.1:8080/api/user/self'],
      ['http://localhost:3000/v1', 'http://localhost:3000/api/user/self'],
      ['http://[::1]:3000/v1', 'http://[::1]:3000/api/user/self'],
    ] as const) {
      const { ctx, calls } = contextOf({ body: { data: { quota: 1 } }, baseUrl, apiKey: '' })
      await adapter.query(ctx)
      expect(calls[0]?.url, baseUrl).toBe(expected)
    }
    expect(isLoopbackHost('localhost')).toBe(true)
    expect(isLoopbackHost('127.0.0.1')).toBe(true)
    expect(isLoopbackHost('[::1]')).toBe(true)
    expect(isLoopbackHost('relay.example.com')).toBe(false)
    expect(isLoopbackHost('127.0.0.1.evil.com')).toBe(false)
  })

  it('refuses a base URL that embeds credentials', async () => {
    const adapter = adapterOf(ruleOf())
    const { ctx, calls } = contextOf({
      body: { data: { quota: 1 } },
      baseUrl: 'https://user:pass@relay.example.com/v1',
    })
    await expect(adapter.query(ctx)).rejects.toMatchObject({ kind: 'network' })
    expect(calls).toHaveLength(0)
  })

  it('forces redirect: "error" and blocks a 3xx answer', async () => {
    const adapter = adapterOf(ruleOf())
    const redirected = contextOf({
      baseUrl: 'https://relay.example.com/v1',
      response: () => new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example.com/steal' },
      }),
    })
    await expect(adapter.query(redirected.ctx)).rejects.toMatchObject({
      kind: 'network',
      message: 'redirect blocked',
    })
    expect(redirected.calls[0]?.init.redirect).toBe('error')

    // A transport that throws on the blocked redirect answers the same way:
    // undici reports it as a generic `fetch failed` whose cause says
    // `unexpected redirect`, so only the cause chain names it.
    const thrown = contextOf({
      baseUrl: 'https://relay.example.com/v1',
      response: () => { throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') }) },
    })
    await expect(adapter.query(thrown.ctx)).rejects.toMatchObject({
      kind: 'network',
      message: 'redirect blocked',
    })
    // A runtime that names the redirect on the outer error is caught too.
    const outer = contextOf({
      baseUrl: 'https://relay.example.com/v1',
      response: () => { throw new TypeError('redirect error') },
    })
    await expect(adapter.query(outer.ctx)).rejects.toMatchObject({
      kind: 'network',
      message: 'redirect blocked',
    })
  })

  it('keeps a plain transport failure as itself, with the key masked out', async () => {
    // A refused connection, a DNS miss or a TLS failure must NOT be reported
    // as a blocked redirect, and must never echo the provider key.
    const adapter = adapterOf(ruleOf())
    const refused = contextOf({
      baseUrl: 'https://relay.example.com/v1',
      response: () => {
        throw new TypeError('fetch failed', { cause: new Error(`connect ECONNREFUSED ${SECRET}`) })
      },
    })
    const error = await adapter.query(refused.ctx).then(() => undefined, (thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(QuotaQueryError)
    expect((error as QuotaQueryError).kind).toBe('network')
    expect((error as QuotaQueryError).message).not.toBe('redirect blocked')
    expect((error as QuotaQueryError).message).toContain('ECONNREFUSED')
    expect((error as QuotaQueryError).message).not.toContain(SECRET)
    expect((error as QuotaQueryError).message).toContain('[redacted]')

    // A single-level failure keeps its own message verbatim.
    const plain = contextOf({
      baseUrl: 'https://relay.example.com/v1',
      response: () => { throw new Error('getaddrinfo ENOTFOUND relay.example.com') },
    })
    await expect(adapter.query(plain.ctx)).rejects.toMatchObject({
      kind: 'network',
      message: 'getaddrinfo ENOTFOUND relay.example.com',
    })

    // An aborted query keeps its own reason as well.
    const aborted = contextOf({
      baseUrl: 'https://relay.example.com/v1',
      response: () => { throw new DOMException('The operation was aborted', 'AbortError') },
    })
    const abortError = await adapter.query(aborted.ctx).then(() => undefined, (thrown: unknown) => thrown)
    expect((abortError as QuotaQueryError).kind).toBe('network')
    expect((abortError as QuotaQueryError).message).not.toBe('redirect blocked')
    expect((abortError as QuotaQueryError).message).toContain('aborted')
  })

  it('refuses a body whose declared Content-Length exceeds the ceiling', async () => {
    const adapter = adapterOf(ruleOf())
    const padding = 'x'.repeat(MAX_CUSTOM_QUOTA_RESPONSE_BYTES + 1024)
    const { ctx, calls } = contextOf({
      baseUrl: 'https://relay.example.com/v1',
      response: () => new Response(JSON.stringify({ data: { quota: 1 }, pad: padding }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(padding) + 32) },
      }),
    })
    await expect(adapter.query(ctx)).rejects.toMatchObject({ kind: 'parse' })
    expect(calls).toHaveLength(1)
  })

  it('cancels a streamed body the moment it passes the ceiling', async () => {
    const adapter = adapterOf(ruleOf())
    const chunk = 64 * 1024
    const { response, cancelled } = streamingResponse([chunk, chunk, chunk, chunk, chunk, chunk])
    const { ctx } = contextOf({ baseUrl: 'https://relay.example.com/v1', response: () => response })
    await expect(adapter.query(ctx)).rejects.toMatchObject({ kind: 'parse' })
    expect(cancelled()).toBe(true)
  })

  it('reads a body just under the ceiling', async () => {
    const adapter = adapterOf(ruleOf())
    const pad = 'x'.repeat(MAX_CUSTOM_QUOTA_RESPONSE_BYTES - 64)
    const body = JSON.stringify({ data: { quota: 42 }, pad })
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(MAX_CUSTOM_QUOTA_RESPONSE_BYTES)
    const { ctx } = contextOf({ baseUrl: 'https://relay.example.com/v1', response: () => new Response(body) })
    const result = await adapter.query(ctx)
    expect(result.windows[0]?.remainingValue).toBe(42)
  })

  it('renders the {{apiKey}} placeholder and defaults the Authorization header', async () => {
    const templated = adapterOf(ruleOf({
      headers: { 'new-api-user': '1', 'x-api-key': '{{apiKey}}' },
    }))
    const first = contextOf({ body: { data: { quota: 1 } }, baseUrl: 'https://relay.example.com/v1' })
    await templated.query(first.ctx)
    expect(headersOf(first.calls[0])['x-api-key']).toBe(SECRET)
    expect(headersOf(first.calls[0])['new-api-user']).toBe('1')
    expect(headersOf(first.calls[0]).authorization).toBe(`Bearer ${SECRET}`)

    const explicit = adapterOf(ruleOf({ headers: { Authorization: 'Token {{apiKey}}' } }))
    const second = contextOf({ body: { data: { quota: 1 } }, baseUrl: 'https://relay.example.com/v1' })
    await explicit.query(second.ctx)
    expect(headersOf(second.calls[0]).Authorization).toBe(`Token ${SECRET}`)
    expect(headersOf(second.calls[0]).authorization).toBeUndefined()
  })

  it('renders a key containing ECMA-262 substitution patterns verbatim', async () => {
    // A replacement STRING would expand `$&`, `$$`, `$1`…; the replacer
    // function hands the key through untouched.
    const tricky = 'sk-$&-$$\'-$`-x'
    const adapter = adapterOf(ruleOf({ headers: { 'x-api-key': '{{apiKey}}' } }))
    const { ctx, calls } = contextOf({
      body: { data: { quota: 1 } },
      baseUrl: 'https://relay.example.com/v1',
      apiKey: tricky,
    })
    await adapter.query(ctx)
    const headers = headersOf(calls[0])
    expect(headers['x-api-key']).toBe(tricky)
    expect(headers.authorization).toBe(`Bearer ${tricky}`)
  })

  it('sends no Authorization header when the rule needs no API key', async () => {
    const adapter = adapterOf(ruleOf({ usesApiKey: false, headers: { 'x-station': 'home' } }))
    const { ctx, calls } = contextOf({ body: { data: { quota: 1 } }, baseUrl: 'https://relay.example.com/v1' })
    await adapter.query(ctx)
    const headers = headersOf(calls[0])
    expect(headers.authorization).toBeUndefined()
    expect(headers['x-station']).toBe('home')
  })

  it('never echoes the key in any failure message', async () => {
    const adapter = adapterOf(ruleOf({ headers: { 'x-api-key': '{{apiKey}}' } }))
    const cases: Array<{ name: string; response: () => Response }> = [
      { name: 'auth', response: () => new Response('nope', { status: 401 }) },
      { name: 'http', response: () => new Response('nope', { status: 500 }) },
      { name: 'network', response: () => { throw new TypeError(`connect ECONNREFUSED ${SECRET}`) } },
      { name: 'parse', response: () => new Response('not json', { status: 200 }) },
    ]
    for (const entry of cases) {
      const { ctx } = contextOf({ baseUrl: 'https://relay.example.com/v1', response: entry.response })
      const error = await adapter.query(ctx).then(() => undefined, (thrown: unknown) => thrown)
      expect(error, entry.name).toBeInstanceOf(QuotaQueryError)
      const message = error instanceof Error ? error.message : String(error)
      expect(message, entry.name).not.toContain(SECRET)
      expect(message, entry.name).not.toContain('secret')
    }
  })
})

describe('resolveCustomEndpointUrl / matchesBaseUrlPrefix — units', () => {
  it('resolves relative paths against the origin or the base directory', () => {
    expect(resolveCustomEndpointUrl('/api/user/self', 'https://relay.example.com/v1').href)
      .toBe('https://relay.example.com/api/user/self')
    expect(resolveCustomEndpointUrl('user/balance', 'https://relay.example.com/proxy/v1').href)
      .toBe('https://relay.example.com/proxy/v1/user/balance')
    expect(resolveCustomEndpointUrl('user/balance', 'https://relay.example.com/proxy/v1/').href)
      .toBe('https://relay.example.com/proxy/v1/user/balance')
  })

  it('keeps a path that climbs with .. inside the origin', () => {
    expect(resolveCustomEndpointUrl('../balance', 'https://relay.example.com/proxy/v1').href)
      .toBe('https://relay.example.com/proxy/balance')
  })

  it('refuses an unusable base URL', () => {
    expect(() => resolveCustomEndpointUrl('/balance', undefined)).toThrow(QuotaQueryError)
    expect(() => resolveCustomEndpointUrl('/balance', 'not a url')).toThrow(QuotaQueryError)
    expect(() => resolveCustomEndpointUrl('/balance', 'http://relay.example.com')).toThrow(QuotaQueryError)
  })

  it('reports an unparseable target as a network failure, never a raw TypeError', () => {
    // The config-time check refuses these spellings; the runtime guard
    // covers whatever reaches it anyway.
    for (const endpoint of ['https://', 'http://[', 'https://relay.example.com:port/balance']) {
      let thrown: unknown
      try {
        resolveCustomEndpointUrl(endpoint, 'https://relay.example.com/v1')
      } catch (error) {
        thrown = error
      }
      expect(thrown, endpoint).toBeInstanceOf(QuotaQueryError)
      expect((thrown as QuotaQueryError).kind, endpoint).toBe('network')
      expect((thrown as QuotaQueryError).message, endpoint).toBe('custom quota endpoint is not a valid URL')
    }
  })

  it('blocks a backslash endpoint at runtime too', () => {
    // Defense in depth behind the config-time refusal: WHATWG parsing turns
    // `/\evil.com` into the CROSS-ORIGIN host `https://evil.com/`, which the
    // same-origin check must refuse — never follow.
    expect(() => resolveCustomEndpointUrl('/\\evil.com', 'https://relay.example.com/v1'))
      .toThrow(/must be same-origin with provider baseUrl/u)
    // A backslash that stays inside the base origin is harmless and resolves.
    expect(resolveCustomEndpointUrl('user\\balance', 'https://relay.example.com/proxy/v1').origin)
      .toBe('https://relay.example.com')
  })

  it('compares prefixes on origin and segment boundaries', () => {
    expect(matchesBaseUrlPrefix('https://relay.example.com/v1', 'https://relay.example.com/v1')).toBe(true)
    expect(matchesBaseUrlPrefix('https://relay.example.com/v1/chat', 'https://relay.example.com/v1')).toBe(true)
    expect(matchesBaseUrlPrefix('https://relay.example.com/v10', 'https://relay.example.com/v1')).toBe(false)
    expect(matchesBaseUrlPrefix('https://relay.example.com', 'https://relay.example.com/v1')).toBe(false)
    expect(matchesBaseUrlPrefix('https://relay.example.com/anything', 'https://relay.example.com')).toBe(true)
    expect(matchesBaseUrlPrefix('https://relay.example.com.evil.com/v1', 'https://relay.example.com/v1')).toBe(false)
    expect(matchesBaseUrlPrefix(undefined, 'https://relay.example.com/v1')).toBe(false)
    expect(matchesBaseUrlPrefix('nonsense', 'https://relay.example.com/v1')).toBe(false)
  })
})
