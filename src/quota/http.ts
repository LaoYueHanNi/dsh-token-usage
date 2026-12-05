/**
 * Shared transport helpers of the quota adapters (node half): one JSON GET
 * that normalizes every failure mode into {@link QuotaQueryError} with the
 * wire's error kind, plus small parsing utilities (host extraction,
 * epoch-ms normalization) every adapter repeats.
 *
 * @module token-usage/quota/http
 */

import type { QuotaQueryContext } from './types.ts'
import { QuotaQueryError } from './types.ts'

/** Transport knobs of one {@link fetchJson} call; both are optional, and
 * omitting the whole object keeps the built-in adapters' behavior. */
export interface FetchJsonOptions {
  /** Redirect policy handed to fetch. Custom balance endpoints force
   * `'error'`, so a 302 can never replay the API key against another host. */
  redirect?: RequestRedirect
  /** Hard cap on the response body, in bytes. Exceeding it aborts the read
   * and throws a `parse` failure instead of buffering an unbounded body. */
  maxBytes?: number
}

/** The opaque failure a blocked redirect reports — never the thrown detail,
 * which may echo the request URL and its headers. */
const REDIRECT_BLOCKED = 'redirect blocked'
/** How deep a cause chain one redirect probe walks. */
const MAX_CAUSE_DEPTH = 5
/** What a transport message says instead of the provider's key. */
const REDACTED = '[redacted]'

/**
 * Whether a thrown fetch failure names a blocked redirect. Undici answers
 * `redirect: 'error'` with the SAME outer `TypeError: fetch failed` it
 * throws for a dead route; only the `cause` tells them apart (`unexpected
 * redirect` vs `bad port` / `ECONNREFUSED` / a TLS failure), so the whole
 * cause chain is read rather than the outer message alone.
 */
function isRedirectFailure(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current === 'string') return /redirect/iu.test(current)
    if (typeof current !== 'object' || current === null) return false
    const record = current as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown }
    for (const field of [record.name, record.code, record.message]) {
      if (typeof field === 'string' && /redirect/iu.test(field)) return true
    }
    current = record.cause
  }
  return false
}

/** Mask the provider key out of a transport message that may echo it. */
function redactKey(message: string, apiKey: string | undefined): string {
  return apiKey === undefined || apiKey === '' ? message : message.replaceAll(apiKey, REDACTED)
}

/**
 * The reason a thrown transport failure carries. Undici hides the real one
 * (`ECONNREFUSED`, a TLS failure, an aborted request) one level under a
 * generic `fetch failed`, so the cause chain is folded into one message
 * with the provider key masked out of every hop.
 */
function failureReason(error: unknown, apiKey: string | undefined): string {
  const parts: string[] = []
  let current: unknown = error
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) {
      if (typeof current === 'string' && current !== '' && !parts.includes(current)) parts.push(current)
      break
    }
    const message = current instanceof Error ? current.message : undefined
    if (message !== undefined && message !== '' && !parts.includes(message)) parts.push(message)
    current = (current as { cause?: unknown }).cause
  }
  return redactKey(parts.length > 0 ? parts.join(': ') : String(error), apiKey)
}

/** The largest body one capped read may buffer; a chunk past it cancels
 * the stream instead of growing the buffer. */
function readCapped(response: Response, maxBytes: number): Promise<unknown> {
  const declared = response.headers.get('content-length')
  if (declared !== null) {
    const length = Number(declared)
    if (Number.isFinite(length) && length > maxBytes) {
      void response.body?.cancel?.()
      throw new QuotaQueryError('parse', `response exceeds ${String(maxBytes)} bytes`)
    }
  }
  return readCappedBody(response, maxBytes)
}

/** Stream the body under a byte ceiling, cancelling the stream the moment
 * the accumulated size passes it. */
async function readCappedBody(response: Response, maxBytes: number): Promise<unknown> {
  const body: ReadableStream<Uint8Array> | null = response.body
  let text: string
  if (body !== null && typeof body.getReader === 'function') {
    const reader = body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value === undefined) continue
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel()
          throw new QuotaQueryError('parse', `response exceeds ${String(maxBytes)} bytes`)
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock?.()
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    text = new TextDecoder().decode(merged)
  } else {
    const buffer = await response.arrayBuffer()
    if (buffer.byteLength > maxBytes) {
      throw new QuotaQueryError('parse', `response exceeds ${String(maxBytes)} bytes`)
    }
    text = new TextDecoder().decode(buffer)
  }
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    throw new QuotaQueryError('parse', error instanceof Error ? error.message : String(error))
  }
}

/**
 * GET one URL and parse the JSON body, normalizing failures: 401/403 →
 * `auth`, other non-2xx → `http`, transport errors (DNS, timeout, abort)
 * → `network`, a body that is not JSON → `parse`. Adapters therefore only
 * throw shape-validation errors of their own.
 * @param ctx - the query context (transport, auth header material, signal).
 * @param url - the absolute quota endpoint.
 * @param headers - extra request headers (most adapters pass Authorization).
 * @param options - optional redirect policy and body ceiling; omitted keeps
 * the built-in adapters' behavior byte for byte.
 * @returns the parsed body.
 */
export async function fetchJson(
  ctx: QuotaQueryContext,
  url: string,
  headers: Record<string, string> = {},
  options?: FetchJsonOptions,
): Promise<unknown> {
  const strictRedirect = options?.redirect === 'error'
  let response: Response
  try {
    response = await ctx.fetchFn(url, {
      method: 'GET',
      headers: { accept: 'application/json', ...headers },
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      ...(options?.redirect !== undefined ? { redirect: options.redirect } : {}),
    })
  } catch (error) {
    // Abort/timeout, DNS failures, refused connections and TLS errors all
    // land here. A blocked redirect is one of them and stays opaque (its
    // detail may echo the request URL and headers); every other transport
    // failure keeps its own reason, with the provider key masked out in
    // case a runtime echoes it back.
    if (strictRedirect && isRedirectFailure(error)) {
      throw new QuotaQueryError('network', REDIRECT_BLOCKED)
    }
    throw new QuotaQueryError('network', failureReason(error, ctx.apiKey))
  }
  if (strictRedirect && response.status >= 300 && response.status < 400) {
    // Belt and braces: a transport (or a stub) that ignores `redirect:
    // 'error'` and answers a 3xx anyway must never be followed — the
    // Authorization header would replay against whatever host it names.
    void response.body?.cancel?.()
    throw new QuotaQueryError('network', REDIRECT_BLOCKED)
  }
  if (response.status === 401 || response.status === 403) {
    throw new QuotaQueryError('auth', `HTTP ${String(response.status)}`)
  }
  if (!response.ok) {
    throw new QuotaQueryError('http', `HTTP ${String(response.status)}`)
  }
  if (options?.maxBytes !== undefined) return readCapped(response, options.maxBytes)
  try {
    return await response.json() as unknown
  } catch (error) {
    throw new QuotaQueryError('parse', error instanceof Error ? error.message : String(error))
  }
}

/** Read a required object field or fail with the normalized parse error. */
export function requireObject(value: unknown, field: string): Record<string, unknown> {
  const inner = value instanceof Object ? (value as Record<string, unknown>)[field] : undefined
  if (typeof inner !== 'object' || inner === null) {
    throw new QuotaQueryError('parse', `missing "${field}" object`)
  }
  return inner as Record<string, unknown>
}

/** Read a required array field or fail with the normalized parse error. */
export function requireArray(value: unknown, field: string): unknown[] {
  const inner = value instanceof Object ? (value as Record<string, unknown>)[field] : undefined
  if (!Array.isArray(inner)) {
    throw new QuotaQueryError('parse', `missing "${field}" array`)
  }
  return inner
}

/** A finite non-negative number off a JSON value, else undefined. */
export function numberOf(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  return undefined
}

/**
 * A money/credit amount off a JSON value: a finite number, or the string
 * form providers actually serialize (DeepSeek and OpenRouter ship `"110.00"`
 * strings), with EITHER sign — a pay-as-you-go account can overdraft
 * (DeepSeek answers `total_balance: "-0.01"`). Everything else, including
 * blank strings, reads undefined.
 */
export function amountOf(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

/**
 * Normalize a provider timestamp to epoch ms. Providers mix units (MiniMax
 * documents ms, some hand-rolled gateways answer seconds); an absolute
 * epoch in seconds is ≤ ~1.1e10 while the ms form is ≥ 1e12, so anything
 * below the seconds ceiling is re-scaled. Values that fit neither an
 * absolute epoch shape pass through unchanged (the caller clamps).
 */
export function toEpochMs(value: unknown): number | undefined {
  const n = numberOf(value)
  if (n === undefined || n <= 0) return undefined
  return n < 1e11 ? n * 1000 : n
}

/**
 * The lowercase hostname of a base URL, or undefined when the string is
 * blank or unparseable — adapters match hosts, never full URLs, because
 * the path spelling differs between the inference and quota endpoints.
 */
export function hostOf(baseUrl: string | undefined): string | undefined {
  if (baseUrl === undefined || baseUrl === '') return undefined
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    return host === '' ? undefined : host
  } catch {
    return undefined
  }
}
