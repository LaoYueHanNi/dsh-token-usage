/**
 * Transport helper tests: `fetchJson`'s failure normalization — the
 * built-in path (no options, unchanged), the strict-redirect path that
 * separates a blocked redirect from an ordinary transport failure while
 * masking the provider key, the 3xx backstop and the byte ceiling.
 */
import { describe, expect, it, vi } from 'vitest'
import { fetchJson } from '../src/quota/http.ts'
import { QuotaQueryError } from '../src/quota/types.ts'
import type { QuotaQueryContext } from '../src/quota/types.ts'

/** The key no failure message may echo. */
const SECRET = 'sk-transport-secret-0987654321'

/** A query context over a stub transport that throws `failure`. */
function contextThrowing(failure: () => unknown, apiKey = SECRET): QuotaQueryContext {
  const fetchFn = vi.fn(async () => { throw failure() }) as unknown as typeof fetch
  return { provider: 'test', apiKey, fetchFn }
}

/** A query context over a stub transport answering one response. */
function contextAnswering(make: () => Response, apiKey = SECRET): QuotaQueryContext {
  const fetchFn = vi.fn(async () => make()) as unknown as typeof fetch
  return { provider: 'test', apiKey, fetchFn }
}

/** The `QuotaQueryError` one call rejects with. */
async function rejectionOf(promise: Promise<unknown>): Promise<QuotaQueryError> {
  const thrown = await promise.then(() => undefined, (error: unknown) => error)
  expect(thrown).toBeInstanceOf(QuotaQueryError)
  return thrown as QuotaQueryError
}

describe('fetchJson — built-in path (no options)', () => {
  it('parses a JSON body and normalizes HTTP statuses', async () => {
    await expect(fetchJson(contextAnswering(() => new Response('{"a":1}'))))
      .resolves.toEqual({ a: 1 })
    await expect(fetchJson(contextAnswering(() => new Response(null, { status: 401 }))))
      .rejects.toMatchObject({ kind: 'auth', message: 'HTTP 401' })
    await expect(fetchJson(contextAnswering(() => new Response(null, { status: 403 }))))
      .rejects.toMatchObject({ kind: 'auth', message: 'HTTP 403' })
    await expect(fetchJson(contextAnswering(() => new Response(null, { status: 500 }))))
      .rejects.toMatchObject({ kind: 'http', message: 'HTTP 500' })
    await expect(fetchJson(contextAnswering(() => new Response('not json'))))
      .rejects.toMatchObject({ kind: 'parse' })
  })

  it('keeps a plain transport failure message verbatim, key masked out', async () => {
    const error = await rejectionOf(fetchJson(contextThrowing(() => new Error(`socket hang up ${SECRET}`))))
    expect(error.kind).toBe('network')
    expect(error.message).toBe('socket hang up [redacted]')
    expect(error.message).not.toContain(SECRET)
  })

  it('never masks an empty key', async () => {
    const error = await rejectionOf(fetchJson(contextThrowing(() => new Error('fetch failed'), '')))
    expect(error.message).toBe('fetch failed')
  })
})

describe('fetchJson — strict redirect', () => {
  it('blocks a thrown redirect failure, whatever level names it', async () => {
    const shapes: Array<() => unknown> = [
      // undici: a generic outer error whose CAUSE says `unexpected redirect`.
      () => new TypeError('fetch failed', { cause: new Error('unexpected redirect') }),
      () => new TypeError('fetch failed', { cause: { code: 'ERR_FR_MAX_REDIRECTS' } }),
      () => new TypeError('redirect error'),
      () => new Error('fetch failed', { cause: new Error('outer', { cause: new Error('redirect not allowed') }) }),
    ]
    for (const failure of shapes) {
      const error = await rejectionOf(fetchJson(contextThrowing(failure), 'https://relay.example.com/x', {}, { redirect: 'error' }))
      expect(error.kind).toBe('network')
      expect(error.message).toBe('redirect blocked')
    }
  })

  it('leaves an ordinary transport failure as itself', async () => {
    const shapes: Array<() => unknown> = [
      () => new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:1') }),
      () => new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND relay.example.com') }),
      () => new TypeError('fetch failed', { cause: new Error('certificate has expired') }),
      () => new DOMException('The operation was aborted', 'AbortError'),
    ]
    for (const failure of shapes) {
      const error = await rejectionOf(fetchJson(contextThrowing(failure), 'https://relay.example.com/x', {}, { redirect: 'error' }))
      expect(error.kind).toBe('network')
      expect(error.message).not.toBe('redirect blocked')
      expect(error.message).not.toContain(SECRET)
    }
  })

  it('folds the cause chain into the reason and masks the key at every hop', async () => {
    const error = await rejectionOf(fetchJson(
      contextThrowing(() => new TypeError(`fetch failed ${SECRET}`, { cause: new Error(`connect ECONNREFUSED ${SECRET}`) })),
      'https://relay.example.com/x', {}, { redirect: 'error' },
    ))
    expect(error.message).toBe('fetch failed [redacted]: connect ECONNREFUSED [redacted]')
    expect(error.message).not.toContain(SECRET)
  })

  it('blocks a 3xx answer even when the transport ignores the policy', async () => {
    const error = await rejectionOf(fetchJson(
      contextAnswering(() => new Response(null, { status: 301, headers: { location: 'https://evil.example.com' } })),
      'https://relay.example.com/x', {}, { redirect: 'error' },
    ))
    expect(error).toMatchObject({ kind: 'network', message: 'redirect blocked' })
  })

  it('passes the redirect policy through and leaves it absent otherwise', async () => {
    const strict = contextAnswering(() => new Response('{}'))
    await fetchJson(strict, 'https://relay.example.com/x', {}, { redirect: 'error' })
    expect((strict.fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]).toMatchObject({
      method: 'GET', redirect: 'error',
    })

    const plain = contextAnswering(() => new Response('{}'))
    await fetchJson(plain, 'https://relay.example.com/x')
    const init = (plain.fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as RequestInit
    expect(init.redirect).toBeUndefined()
  })
})

describe('fetchJson — byte ceiling', () => {
  it('refuses a body whose declared length exceeds the ceiling', async () => {
    const error = await rejectionOf(fetchJson(
      contextAnswering(() => new Response('x'.repeat(64), { headers: { 'content-length': '4096' } })),
      'https://relay.example.com/x', {}, { maxBytes: 16 },
    ))
    expect(error).toMatchObject({ kind: 'parse', message: 'response exceeds 16 bytes' })
  })

  it('refuses a streamed body that passes the ceiling mid-read', async () => {
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(8).fill(0x20))
      },
      cancel() { cancelled = true },
    })
    const error = await rejectionOf(fetchJson(
      contextAnswering(() => new Response(stream)),
      'https://relay.example.com/x', {}, { maxBytes: 16 },
    ))
    expect(error).toMatchObject({ kind: 'parse', message: 'response exceeds 16 bytes' })
    expect(cancelled).toBe(true)
  })

  it('reads a body under the ceiling', async () => {
    await expect(fetchJson(
      contextAnswering(() => new Response('{"ok":true}')),
      'https://relay.example.com/x', {}, { maxBytes: 1024 },
    )).resolves.toEqual({ ok: true })
  })
})
