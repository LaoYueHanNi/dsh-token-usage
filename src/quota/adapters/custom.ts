/**
 * Declarative custom relay balance endpoints (node half): the adapter that
 * lets a user wire a private relay / aggregator (NewAPI, OneAPI, a
 * self-hosted gateway) into the quota panel with pure configuration — a
 * match rule, one GET endpoint and whitelisted JSON dot paths — and no
 * code.
 *
 * The whole module exists to keep that configuration powerless:
 *
 * - **No expression evaluation.** Figures are read through
 *   {@link parseJsonPath}/{@link extractJsonPath}, a whitelisted static
 *   dot-path walker that refuses prototype-chain keywords and reads own
 *   properties only. No `eval`, no `new Function`, no JSONPath dependency.
 * - **No SSRF.** The request target is resolved against the provider's own
 *   `baseUrl` and must be SAME-ORIGIN with it; only `https:` (or a loopback
 *   `http:`) is allowed and an embedded `user:pass@` is refused. A public
 *   `http://` base URL never reaches the network.
 * - **No 302 credential theft.** Every request carries
 *   `redirect: 'error'`, and a 3xx answer is refused even when the transport
 *   ignores that policy.
 * - **No OOM.** The body is read under a 256 KiB ceiling (both the declared
 *   `Content-Length` and the streamed byte count) and the query runs under
 *   a 10 s deadline.
 * - **No key in a message.** Only the `{{apiKey}}` placeholder is rendered,
 *   and no failure message ever carries the key or a rendered header value.
 *
 * @module token-usage/quota/adapters/custom
 */

import type { QuotaWindow } from '../../wire.ts'
import { amountOf, fetchJson } from '../http.ts'
import { extractJsonPath, parseJsonPath, type JsonPathSegment } from '../json-path.ts'
import { QuotaQueryError } from '../types.ts'
import type { QuotaAdapter, QuotaMatchInput, QuotaQueryContext, QuotaQueryResult } from '../types.ts'

/** Largest body one custom balance request may read: 256 KiB. */
export const MAX_CUSTOM_QUOTA_RESPONSE_BYTES = 256 * 1024
/** Per-query deadline of a custom balance request, ms. */
export const CUSTOM_QUOTA_TIMEOUT_MS = 10_000
/** Most custom endpoint rules one configuration may declare. */
export const MAX_CUSTOM_QUOTA_ENDPOINTS = 64

/** The only template placeholder a header value may carry. */
const API_KEY_PLACEHOLDER = '{{apiKey}}'
/** Placeholder-looking spans; every one of them must be the exact placeholder. */
const PLACEHOLDER_PATTERN = /\{\{[^}]*\}\}/gu
/** Absolute-URL shape (any `<scheme>:`), per RFC 3986's scheme grammar. */
const ABSOLUTE_URL_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u
/** A legal HTTP header field name (RFC 9110 token). */
const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/u
/** Stable id fragment of a custom rule. */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
/** Transport headers a user rule may never override. */
const PROTECTED_HEADERS = new Set([
  'host', 'content-length', 'transfer-encoding', 'connection', 'proxy-authorization',
])
/** Headers that carry credentials and must therefore be templated. */
const CREDENTIAL_HEADERS = new Set(['authorization', 'x-api-key'])

/** Extraction rules of one custom balance endpoint. */
export interface CustomQuotaExtractConfig {
  /** Remaining-balance path (`data.total_available`, `balances[0].amount`). */
  balancePath?: string
  /** Total-quota path (optional; with `usedPath` it derives the remaining). */
  totalPath?: string
  /** Used-quota path (optional). */
  usedPath?: string
  /** Currency of the extracted figures. */
  unit: 'USD' | 'CNY'
  /** Multiplier applied to every extracted figure (default `1`). */
  scale?: number
  /** Divisor applied to every extracted figure (default `1`; NewAPI/OneAPI
   * ship quota units, so `500000` turns their `2500000` into `$5.00`). */
  divisor?: number
}

/** One declarative custom relay balance endpoint. */
export interface CustomQuotaEndpointConfig {
  /** Optional stable id fragment; the adapter id becomes `custom:<id>`. */
  id?: string
  /** Display name — the panel title and the diagnostics label. */
  label: string
  /** Optional window column title; absent renders the localized "余额". */
  windowLabel?: string
  /** Exact provider route key to match (at least one of this and
   * `baseUrlPrefix`; when both are set both must hold). */
  provider?: string
  /** Inference `baseUrl` prefix to match (origin + path-segment boundary). */
  baseUrlPrefix?: string
  /** Balance path relative to the provider `baseUrl`, or a same-origin
   * absolute URL. */
  endpoint: string
  /** HTTP method; only `'GET'` (the default). */
  method?: 'GET'
  /** Optional static header templates; only `{{apiKey}}` is substituted. */
  headers?: Readonly<Record<string, string>>
  /** Whether the provider's API key is required and injected (default
   * `true`). `false` skips the credential requirement entirely. */
  usesApiKey?: boolean
  /** Whether this rule may override a built-in adapter (default `false`). */
  overrideBuiltin?: boolean
  /** JSON dot-path extraction, currency and scaling. */
  extract: CustomQuotaExtractConfig
}

/** One compiled custom rule: its adapter plus the precedence flag the
 * service layers on (override → built-ins → fallback). */
export interface CompiledCustomQuotaAdapter {
  readonly adapter: QuotaAdapter
  readonly overrideBuiltin: boolean
}

/** Fail loud with the configuration path that carries the problem. */
function fail(where: string, reason: string): never {
  throw new Error(`customEndpoints${where}: ${reason}`)
}

/** Whether a value is a plain (non-array, non-null) object. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Reject any key outside `allowed`, naming the first offender. */
function rejectUnknownKeys(where: string, entry: Record<string, unknown>, allowed: readonly string[]): void {
  const unknown = Object.keys(entry).find(key => !allowed.includes(key))
  if (unknown !== undefined) fail(where, `unknown key "${unknown}"`)
}

/** A required non-blank string, length-capped. */
function requireString(where: string, value: unknown, maxLength: number): string {
  if (typeof value !== 'string') fail(where, 'must be a string')
  if (value.trim() === '') fail(where, 'must not be blank')
  if (value.length > maxLength) fail(where, `must be at most ${String(maxLength)} characters`)
  return value
}

/** A required string that must not be blank. */
function requireNonBlankString(where: string, value: unknown): string {
  if (typeof value !== 'string') fail(where, 'must be a string')
  if (value.trim() === '') fail(where, 'must not be blank')
  return value
}

/** An optional string: absent passes, present must be a string. */
function optionalString(where: string, value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') fail(where, 'must be a string')
  return value
}

/** An optional boolean. */
function optionalBoolean(where: string, value: unknown): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') fail(where, 'must be a boolean')
  return value
}

/** An optional finite positive number. */
function optionalPositiveNumber(where: string, value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    fail(where, 'must be a finite positive number')
  }
  return value
}

/**
 * Whether a hostname is a loopback name — the only hosts a plain `http:`
 * origin may use. `new URL()` keeps the brackets of an IPv6 literal, hence
 * both spellings of `::1`.
 */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
}

/** The protocol red line: `https:` anywhere, `http:` only on loopback. */
function isAllowedProtocol(url: URL): boolean {
  return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname))
}

/** Parse an absolute URL or report the configuration path that broke. */
function parseUrlOrFail(where: string, value: string): URL {
  try {
    return new URL(value)
  } catch {
    return fail(where, `must be an absolute URL, got ${JSON.stringify(value)}`)
  }
}

/** Drop trailing slashes so `/v1` and `/v1/` compare equal. */
function trimTrailingSlashes(pathname: string): string {
  return pathname.replace(/\/+$/u, '')
}

/**
 * Whether an inference base URL falls under a configured prefix: same
 * origin, and the prefix path must end on a segment boundary — so `/v1`
 * matches `/v1` and `/v1/chat`, never `/v10` and never another host.
 */
export function matchesBaseUrlPrefix(baseUrl: string | undefined, prefix: string): boolean {
  if (baseUrl === undefined || baseUrl === '') return false
  let base: URL
  let pref: URL
  try {
    base = new URL(baseUrl)
    pref = new URL(prefix)
  } catch {
    return false
  }
  if (base.origin !== pref.origin) return false
  const basePath = trimTrailingSlashes(base.pathname)
  const prefPath = trimTrailingSlashes(pref.pathname)
  if (basePath === prefPath) return true
  return basePath.startsWith(prefPath === '' ? '/' : `${prefPath}/`)
}

/** Validate one header template map. */
function validateHeaders(
  where: string,
  value: unknown,
  usesApiKey: boolean | undefined,
): Record<string, string> | undefined {
  if (value === undefined) return undefined
  if (!isPlainObject(value)) fail(where, 'must be an object')
  const out: Record<string, string> = {}
  // HTTP field names are case-insensitive, so two spellings of one header
  // would silently merge on the wire — the later one overriding the other.
  const seen = new Map<string, string>()
  for (const [name, raw] of Object.entries(value)) {
    if (!HEADER_NAME_PATTERN.test(name)) fail(`${where}.${name}`, 'is not a legal HTTP header name')
    if (typeof raw !== 'string') fail(`${where}.${name}`, 'must be a string')
    if (raw.includes('\r') || raw.includes('\n')) {
      fail(`${where}.${name}`, 'must not contain CR or LF (header injection)')
    }
    const lower = name.toLowerCase()
    const previous = seen.get(lower)
    if (previous !== undefined) {
      fail(`${where}.${name}`, `duplicates the header "${previous}" (HTTP header names are case-insensitive)`)
    }
    seen.set(lower, name)
    if (PROTECTED_HEADERS.has(lower)) {
      fail(`${where}.${name}`, 'is a protected transport header and cannot be overridden')
    }
    for (const span of raw.match(PLACEHOLDER_PATTERN) ?? []) {
      if (span !== API_KEY_PLACEHOLDER) {
        fail(`${where}.${name}`, `unsupported placeholder ${JSON.stringify(span)} (only "${API_KEY_PLACEHOLDER}" is allowed)`)
      }
    }
    const templated = raw.includes(API_KEY_PLACEHOLDER)
    if (usesApiKey === false && templated) {
      fail(`${where}.${name}`, `must not use "${API_KEY_PLACEHOLDER}" when usesApiKey is false`)
    }
    if (CREDENTIAL_HEADERS.has(lower)) {
      // A rule that needs no key has no business declaring a credential
      // header: the only value it could carry is a literal secret, which is
      // exactly what the red line forbids.
      if (usesApiKey === false) {
        fail(`${where}.${name}`, 'must not be declared when usesApiKey is false')
      }
      if (!templated) {
        fail(`${where}.${name}`, `must carry the "${API_KEY_PLACEHOLDER}" placeholder instead of a literal credential`)
      }
    }
    out[name] = raw
  }
  return out
}

/** Validate one extraction block and return its normalized form. */
function validateExtract(where: string, value: unknown): CustomQuotaExtractConfig {
  if (!isPlainObject(value)) fail(where, 'must be an object')
  rejectUnknownKeys(where, value, ['balancePath', 'totalPath', 'usedPath', 'unit', 'scale', 'divisor'])
  const unit = value.unit
  if (unit !== 'USD' && unit !== 'CNY') fail(`${where}.unit`, 'must be "USD" or "CNY"')
  const readPath = (field: 'balancePath' | 'totalPath' | 'usedPath'): string | undefined => {
    const raw = optionalString(`${where}.${field}`, value[field])
    if (raw === undefined) return undefined
    try {
      parseJsonPath(raw)
    } catch (error) {
      return fail(`${where}.${field}`, error instanceof Error ? error.message : String(error))
    }
    return raw
  }
  const balancePath = readPath('balancePath')
  const totalPath = readPath('totalPath')
  const usedPath = readPath('usedPath')
  if (balancePath === undefined && (totalPath === undefined || usedPath === undefined)) {
    fail(where, 'needs "balancePath", or both "totalPath" and "usedPath"')
  }
  const scale = optionalPositiveNumber(`${where}.scale`, value.scale)
  const divisor = optionalPositiveNumber(`${where}.divisor`, value.divisor)
  return {
    ...(balancePath !== undefined ? { balancePath } : {}),
    ...(totalPath !== undefined ? { totalPath } : {}),
    ...(usedPath !== undefined ? { usedPath } : {}),
    unit,
    ...(scale !== undefined ? { scale } : {}),
    ...(divisor !== undefined ? { divisor } : {}),
  }
}

/** Validate one endpoint entry against the field whitelist. */
function validateEntry(index: number, raw: unknown, seenIds: Set<string>): CustomQuotaEndpointConfig {
  const where = `[${String(index)}]`
  if (!isPlainObject(raw)) fail(where, 'must be an object')
  rejectUnknownKeys(where, raw, [
    'id', 'label', 'windowLabel', 'provider', 'baseUrlPrefix', 'endpoint',
    'method', 'headers', 'usesApiKey', 'overrideBuiltin', 'extract',
  ])

  const id = optionalString(`${where}.id`, raw.id)
  if (id !== undefined) {
    if (!ID_PATTERN.test(id)) {
      fail(`${where}.id`, 'must match /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/')
    }
    if (seenIds.has(id)) fail(`${where}.id`, `duplicates an earlier id "${id}"`)
    seenIds.add(id)
  }

  const label = requireString(`${where}.label`, raw.label, 80)
  const windowLabel = raw.windowLabel === undefined
    ? undefined
    : requireString(`${where}.windowLabel`, raw.windowLabel, 40)

  const provider = raw.provider === undefined
    ? undefined
    : requireNonBlankString(`${where}.provider`, raw.provider)

  let prefixUrl: URL | undefined
  const baseUrlPrefix = optionalString(`${where}.baseUrlPrefix`, raw.baseUrlPrefix)
  if (baseUrlPrefix !== undefined) {
    prefixUrl = parseUrlOrFail(`${where}.baseUrlPrefix`, baseUrlPrefix)
    if (prefixUrl.username !== '' || prefixUrl.password !== '') {
      fail(`${where}.baseUrlPrefix`, 'must not embed credentials')
    }
    if (!isAllowedProtocol(prefixUrl)) {
      fail(`${where}.baseUrlPrefix`, 'must be https, or http on a loopback host')
    }
    if (prefixUrl.search !== '' || prefixUrl.hash !== '') {
      fail(`${where}.baseUrlPrefix`, 'must not carry a query string or fragment')
    }
  }
  if (provider === undefined && baseUrlPrefix === undefined) {
    fail(where, 'needs "provider", "baseUrlPrefix", or both')
  }

  const endpoint = requireString(`${where}.endpoint`, raw.endpoint, 2048)
  if (/[\r\n\0]/u.test(endpoint)) fail(`${where}.endpoint`, 'must not contain control characters')
  // WHATWG URL parsing treats `\` as `/`, so `/\evil.com` resolves to the
  // CROSS-ORIGIN host `https://evil.com/` and `https://a\b` to a host nobody
  // wrote. The runtime same-origin check already blocks the first, but a
  // spelling this ambiguous has no legitimate use here — refuse it outright.
  if (endpoint.includes('\\')) fail(`${where}.endpoint`, 'must not contain a backslash')
  if (endpoint.startsWith('//')) {
    fail(`${where}.endpoint`, 'must not be a protocol-relative URL')
  }
  if (ABSOLUTE_URL_PATTERN.test(endpoint)) {
    const endpointUrl = parseUrlOrFail(`${where}.endpoint`, endpoint)
    if (endpointUrl.username !== '' || endpointUrl.password !== '') {
      fail(`${where}.endpoint`, 'must not embed credentials')
    }
    if (!isAllowedProtocol(endpointUrl)) {
      fail(`${where}.endpoint`, 'must be https, or http on a loopback host')
    }
    if (prefixUrl !== undefined && endpointUrl.origin !== prefixUrl.origin) {
      fail(`${where}.endpoint`, `must be same-origin with baseUrlPrefix (${prefixUrl.origin})`)
    }
  }

  if (raw.method !== undefined && raw.method !== 'GET') {
    fail(`${where}.method`, 'must be "GET"')
  }
  const usesApiKey = optionalBoolean(`${where}.usesApiKey`, raw.usesApiKey)
  const overrideBuiltin = optionalBoolean(`${where}.overrideBuiltin`, raw.overrideBuiltin)
  const headers = validateHeaders(`${where}.headers`, raw.headers, usesApiKey)
  const extract = validateExtract(`${where}.extract`, raw.extract)

  return {
    ...(id !== undefined ? { id } : {}),
    label,
    ...(windowLabel !== undefined ? { windowLabel } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(baseUrlPrefix !== undefined ? { baseUrlPrefix } : {}),
    endpoint,
    ...(raw.method !== undefined ? { method: 'GET' as const } : {}),
    ...(headers !== undefined ? { headers } : {}),
    ...(usesApiKey !== undefined ? { usesApiKey } : {}),
    ...(overrideBuiltin !== undefined ? { overrideBuiltin } : {}),
    extract,
  }
}

/**
 * Validate and normalize a raw `customEndpoints` value. Every violation
 * throws an `Error` naming its configuration path — a half-valid rule must
 * never silently disappear from the panel.
 * @param raw - the configured value (an array of plain objects).
 * @returns the normalized rules, in declaration order.
 * @throws Error on any violation.
 */
export function validateCustomQuotaEndpoints(raw: unknown): CustomQuotaEndpointConfig[] {
  if (!Array.isArray(raw)) fail('', 'must be an array')
  if (raw.length > MAX_CUSTOM_QUOTA_ENDPOINTS) {
    fail('', `must hold at most ${String(MAX_CUSTOM_QUOTA_ENDPOINTS)} entries`)
  }
  const seenIds = new Set<string>()
  return raw.map((entry, index) => validateEntry(index, entry, seenIds))
}

/** The provider base URL a custom query may build on, or a network failure. */
function requireSafeBaseUrl(baseUrl: string | undefined): URL {
  if (baseUrl === undefined || baseUrl.trim() === '') {
    throw new QuotaQueryError('network', 'custom quota endpoint needs a provider base URL')
  }
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    throw new QuotaQueryError('network', 'provider base URL is not a valid URL')
  }
  if (url.username !== '' || url.password !== '') {
    throw new QuotaQueryError('network', 'provider base URL must not embed credentials')
  }
  if (!isAllowedProtocol(url)) {
    throw new QuotaQueryError('network', 'provider base URL must be https or a loopback http origin')
  }
  return url
}

/**
 * Resolve the request target of one custom rule and re-check every red
 * line before any byte leaves the process.
 * @param endpoint - the configured endpoint (relative path or absolute URL).
 * @param baseUrl - the provider's resolved inference base URL.
 * @returns the absolute same-origin target URL.
 * @throws QuotaQueryError (`network`) when the base URL is unusable or the
 * target escapes the base URL's origin / protocol rules.
 */
export function resolveCustomEndpointUrl(endpoint: string, baseUrl: string | undefined): URL {
  const base = requireSafeBaseUrl(baseUrl)
  let target: URL
  try {
    if (ABSOLUTE_URL_PATTERN.test(endpoint)) {
      target = new URL(endpoint)
    } else if (endpoint.startsWith('/')) {
      target = new URL(endpoint, base.origin)
    } else {
      // Relative to the base URL's DIRECTORY, so a proxied base
      // (`https://host/proxy/v1`) keeps its prefix.
      const directory = new URL(base.origin + (base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`))
      target = new URL(endpoint, directory)
    }
  } catch {
    // A config-time check already refuses the spellings that fail here, but
    // the runtime guard stays: an unparseable target is a network failure,
    // never a raw TypeError leaking out of the adapter.
    throw new QuotaQueryError('network', 'custom quota endpoint is not a valid URL')
  }
  if (target.username !== '' || target.password !== '') {
    throw new QuotaQueryError('network', 'custom quota endpoint must not embed credentials')
  }
  if (!isAllowedProtocol(target)) {
    throw new QuotaQueryError('network', 'custom quota endpoint must be https or a loopback http origin')
  }
  if (target.origin !== base.origin) {
    throw new QuotaQueryError('network', 'custom quota endpoint must be same-origin with provider baseUrl')
  }
  return target
}

/** Render the request headers of one rule; never logged, never in a message. */
function renderHeaders(config: CustomQuotaEndpointConfig, apiKey: string): Record<string, string> {
  const rendered: Record<string, string> = {}
  let hasAuthorization = false
  for (const [name, template] of Object.entries(config.headers ?? {})) {
    if (name.toLowerCase() === 'authorization') hasAuthorization = true
    // A replacer FUNCTION, not a replacement string: a key carrying `$&`
    // or `$$` would otherwise be expanded as an ECMA-262 substitution
    // pattern and silently rewrite the header value.
    rendered[name] = config.usesApiKey === false
      ? template
      : template.replaceAll(API_KEY_PLACEHOLDER, () => apiKey)
  }
  if (config.usesApiKey !== false && !hasAuthorization) {
    rendered.authorization = `Bearer ${apiKey}`
  }
  return rendered
}

/** Read one required figure off the body, naming only the configured path. */
function readAmount(body: unknown, segments: readonly JsonPathSegment[], field: string): number {
  const amount = amountOf(extractJsonPath(body, segments))
  if (amount === undefined) {
    throw new QuotaQueryError('parse', `missing numeric "${field}"`)
  }
  return amount
}

/** Apply the rule's scale/divisor and refuse a non-finite result. */
function scaleAmount(amount: number, extract: CustomQuotaExtractConfig, field: string): number {
  const scaled = amount * (extract.scale ?? 1) / (extract.divisor ?? 1)
  if (!Number.isFinite(scaled)) {
    throw new QuotaQueryError('parse', `"${field}" is not a finite amount`)
  }
  return scaled
}

/** Compile one validated rule into its adapter. */
function compileAdapter(
  config: CustomQuotaEndpointConfig,
  id: string,
  paths: {
    balance?: readonly JsonPathSegment[]
    total?: readonly JsonPathSegment[]
    used?: readonly JsonPathSegment[]
  },
): QuotaAdapter {
  return {
    id,
    label: config.label,
    preferredDisplayName: config.label,
    queryTimeoutMs: CUSTOM_QUOTA_TIMEOUT_MS,
    ...(config.usesApiKey === false ? { usesApiKey: false } : {}),
    matches(input: QuotaMatchInput): boolean {
      if (config.provider !== undefined && input.provider !== config.provider) return false
      if (config.baseUrlPrefix !== undefined && !matchesBaseUrlPrefix(input.baseUrl, config.baseUrlPrefix)) {
        return false
      }
      return true
    },
    async query(ctx: QuotaQueryContext): Promise<QuotaQueryResult> {
      const target = resolveCustomEndpointUrl(config.endpoint, ctx.baseUrl)
      const body = await fetchJson(ctx, target.href, renderHeaders(config, ctx.apiKey), {
        redirect: 'error',
        maxBytes: MAX_CUSTOM_QUOTA_RESPONSE_BYTES,
      })
      const extract = config.extract
      let remainingValue: number
      let maxValue: number | undefined
      if (paths.balance !== undefined) {
        remainingValue = scaleAmount(readAmount(body, paths.balance, 'balancePath'), extract, 'balancePath')
        if (paths.total !== undefined) {
          const total = scaleAmount(readAmount(body, paths.total, 'totalPath'), extract, 'totalPath')
          if (total > 0) maxValue = total
        } else if (paths.used !== undefined) {
          const used = scaleAmount(readAmount(body, paths.used, 'usedPath'), extract, 'usedPath')
          const spent = Math.max(0, remainingValue) + used
          if (used >= 0 && spent > 0) maxValue = spent
        }
      } else {
        // The validator guarantees total + used when balancePath is absent.
        if (paths.total === undefined || paths.used === undefined) {
          throw new QuotaQueryError('parse', 'custom rule needs "balancePath", or both "totalPath" and "usedPath"')
        }
        const total = scaleAmount(readAmount(body, paths.total, 'totalPath'), extract, 'totalPath')
        const used = scaleAmount(readAmount(body, paths.used, 'usedPath'), extract, 'usedPath')
        remainingValue = total - used
        if (total > 0) maxValue = total
      }
      if (!Number.isFinite(remainingValue)) {
        throw new QuotaQueryError('parse', 'remaining amount is not a finite number')
      }
      const window: QuotaWindow = {
        tier: 'balance',
        remainingValue,
        ...(maxValue !== undefined ? { maxValue } : {}),
        unit: extract.unit === 'USD' ? 'usd' : 'cny',
        ...(config.windowLabel !== undefined ? { name: config.windowLabel } : {}),
      }
      return { windows: [window] }
    },
  }
}

/**
 * Compile validated rules into adapters, keeping each rule's precedence
 * flag for the service to layer (override → built-ins → fallback). Adapter
 * ids are unique: an explicit `id` wins, otherwise the 1-based declaration
 * index names it, with a numeric suffix should that collide.
 * @param configs - rules that already passed {@link validateCustomQuotaEndpoints}.
 * @returns one compiled adapter per rule, in declaration order.
 * @throws Error when a configured path is not a whitelisted static dot path.
 */
export function createCustomQuotaAdapters(
  configs: readonly CustomQuotaEndpointConfig[],
): readonly CompiledCustomQuotaAdapter[] {
  const used = new Set<string>()
  for (const config of configs) {
    if (config.id !== undefined) used.add(`custom:${config.id}`)
  }
  return configs.map((config, index) => {
    let id: string
    if (config.id !== undefined) {
      // The validator already refused duplicate explicit ids.
      id = `custom:${config.id}`
    } else {
      id = `custom:${String(index + 1)}`
      let suffix = 2
      while (used.has(id)) {
        id = `custom:${String(index + 1)}-${String(suffix)}`
        suffix += 1
      }
      used.add(id)
    }
    const paths = {
      ...(config.extract.balancePath !== undefined ? { balance: parseJsonPath(config.extract.balancePath) } : {}),
      ...(config.extract.totalPath !== undefined ? { total: parseJsonPath(config.extract.totalPath) } : {}),
      ...(config.extract.usedPath !== undefined ? { used: parseJsonPath(config.extract.usedPath) } : {}),
    }
    return {
      adapter: compileAdapter(config, id, paths),
      overrideBuiltin: config.overrideBuiltin === true,
    }
  })
}
