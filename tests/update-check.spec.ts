/**
 * Host-side dual-track update checker and route tests:
 * - Strict SemVer 2.0.0 parsing & comparison
 * - Release channel detection (`latest` / `alpha` / `next`)
 * - Dual-track candidate resolution, tag-inversion graduation, no prerelease push to stable, no downgrade
 * - In-memory TTL caching, in-flight coalescing, silent offline/timeout fallback & failure backoff throttle
 * - `GET /token-usage/update-check` route method guard, admission guard, and minimal payload shape
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import {
  compareSemver,
  createUpdateChecker,
  detectReleaseChannel,
  parseSemver,
  resolveUpdateCandidate,
} from '../src/update-check.ts'
import { createUpdateCheckRoute, UPDATE_CHECK_PATH } from '../src/update-check-route.ts'

interface Captured {
  status: number
  headers: Record<string, string | string[] | number | undefined>
  body: string
}

function fakeRequest(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return { method: 'GET', headers: {}, url: UPDATE_CHECK_PATH, ...overrides } as IncomingMessage
}

function fakeResponse(): { res: ServerResponse; captured: Captured } {
  const captured: Captured = { status: 200, headers: {}, body: '' }
  const res = {
    writeHead: vi.fn((status: number, headers: Record<string, string | number>) => {
      captured.status = status
      captured.headers = { ...captured.headers, ...headers }
    }),
    end: vi.fn((body?: unknown) => {
      if (typeof body === 'string') captured.body += body
    }),
  } as unknown as ServerResponse
  return { res, captured }
}

describe('parseSemver & compareSemver', () => {
  it('parses valid semver and rejects invalid inputs', () => {
    expect(parseSemver('0.5.6')).toEqual({
      raw: '0.5.6', major: 0, minor: 5, patch: 6, prerelease: [],
    })
    expect(parseSemver('0.6.0-alpha.12+build.9')).toEqual({
      raw: '0.6.0-alpha.12+build.9', major: 0, minor: 6, patch: 0, prerelease: ['alpha', 12],
    })
    expect(parseSemver('v0.5.6')).toBeNull()
    expect(parseSemver('0.5')).toBeNull()
    expect(parseSemver('0.5.0-01')).toBeNull()
    expect(parseSemver('not-a-version')).toBeNull()
  })

  it('orders prereleases and stable releases per SemVer 2.0.0', () => {
    const cmp = (a: string, b: string) => compareSemver(parseSemver(a)!, parseSemver(b)!)
    expect(cmp('0.5.0-alpha.1', '0.5.0-alpha.2')).toBe(-1)
    expect(cmp('0.5.0-alpha.2', '0.5.0-alpha.10')).toBe(-1)
    expect(cmp('0.5.0-alpha.10', '0.5.0-beta.1')).toBe(-1)
    expect(cmp('0.5.0-rc.1', '0.5.0')).toBe(-1)
    expect(cmp('0.5.0', '0.5.0+meta')).toBe(0)
    expect(cmp('0.5.6', '0.5.5')).toBe(1)
  })
})

describe('detectReleaseChannel', () => {
  it('distinguishes latest, alpha, and next tracks', () => {
    expect(detectReleaseChannel('0.5.6')).toBe('latest')
    expect(detectReleaseChannel('0.6.0-alpha.1')).toBe('alpha')
    expect(detectReleaseChannel('0.6.0-alpha.12')).toBe('alpha')
    expect(detectReleaseChannel('0.6.0-rc.1')).toBe('next')
    expect(detectReleaseChannel('0.6.0-beta.2')).toBe('next')
  })
})

describe('resolveUpdateCandidate', () => {
  it('latest track compares only dist-tags.latest and never pushes prereleases', () => {
    expect(resolveUpdateCandidate('0.5.6', {
      latest: '0.5.7',
      alpha: '0.6.0-alpha.1',
      next: '0.6.0-rc.1',
    })).toEqual({
      currentChannel: 'latest',
      candidateVersion: '0.5.7',
      targetChannel: 'latest',
    })

    // Newer alpha/next must never be pushed to stable users.
    expect(resolveUpdateCandidate('0.5.6', {
      latest: '0.5.6',
      alpha: '0.6.0-alpha.2',
      next: '0.6.0-rc.1',
    })).toEqual({
      currentChannel: 'latest',
      candidateVersion: null,
      targetChannel: null,
    })

    // Never suggests downgrade.
    expect(resolveUpdateCandidate('0.5.6', {
      latest: '0.5.5',
      alpha: '0.6.0-alpha.1',
    })).toEqual({
      currentChannel: 'latest',
      candidateVersion: null,
      targetChannel: null,
    })
  })

  it('alpha track stays on alpha when alpha is strictly newer than latest', () => {
    expect(resolveUpdateCandidate('0.6.0-alpha.1', {
      latest: '0.5.6',
      alpha: '0.6.0-alpha.2',
    })).toEqual({
      currentChannel: 'alpha',
      candidateVersion: '0.6.0-alpha.2',
      targetChannel: 'alpha',
    })
  })

  it('alpha track graduates to latest when latest > alpha (tag inversion protection)', () => {
    // Same-number graduation where stale alpha tag still points to alpha.3.
    expect(resolveUpdateCandidate('0.5.0-alpha.3', {
      latest: '0.5.0',
      alpha: '0.5.0-alpha.3',
    })).toEqual({
      currentChannel: 'alpha',
      candidateVersion: '0.5.0',
      targetChannel: 'latest',
    })

    // Severe tag inversion: alpha tag points older than current, latest is already ahead.
    expect(resolveUpdateCandidate('0.5.0-alpha.3', {
      latest: '0.5.6',
      alpha: '0.5.0-alpha.1',
    })).toEqual({
      currentChannel: 'alpha',
      candidateVersion: '0.5.6',
      targetChannel: 'latest',
    })

    // Alpha tag deleted after graduation: falls back cleanly to latest.
    expect(resolveUpdateCandidate('0.5.0-alpha.3', {
      latest: '0.5.0',
    })).toEqual({
      currentChannel: 'alpha',
      candidateVersion: '0.5.0',
      targetChannel: 'latest',
    })
  })

  it('alpha track never downgrades when current is ahead of both alpha and latest', () => {
    expect(resolveUpdateCandidate('0.6.0-alpha.3', {
      latest: '0.5.6',
      alpha: '0.6.0-alpha.2',
    })).toEqual({
      currentChannel: 'alpha',
      candidateVersion: null,
      targetChannel: null,
    })
  })

  it('next track compares next and latest and picks higher without downgrading', () => {
    expect(resolveUpdateCandidate('0.6.0-rc.1', {
      latest: '0.5.6',
      next: '0.6.0-rc.2',
    })).toEqual({
      currentChannel: 'next',
      candidateVersion: '0.6.0-rc.2',
      targetChannel: 'next',
    })

    expect(resolveUpdateCandidate('0.6.0-rc.2', {
      latest: '0.6.0',
      next: '0.6.0-rc.2',
    })).toEqual({
      currentChannel: 'next',
      candidateVersion: '0.6.0',
      targetChannel: 'latest',
    })

    expect(resolveUpdateCandidate('0.6.0-rc.3', {
      latest: '0.5.6',
      next: '0.6.0-rc.2',
    })).toEqual({
      currentChannel: 'next',
      candidateVersion: null,
      targetChannel: null,
    })
  })

  it('honors explicit updateChannel preference without ever suggesting downgrades', () => {
    // Stable user opting into alpha receives newer alpha preview.
    expect(resolveUpdateCandidate('0.5.6', {
      latest: '0.5.6',
      alpha: '0.6.0-alpha.2',
    }, 'alpha')).toEqual({
      currentChannel: 'latest',
      candidateVersion: '0.6.0-alpha.2',
      targetChannel: 'alpha',
    })

    // Alpha user opting into latest only sees stable releases strictly newer than current (never downgrades).
    expect(resolveUpdateCandidate('0.6.0-alpha.1', {
      latest: '0.5.6',
      alpha: '0.6.0-alpha.2',
    }, 'latest')).toEqual({
      currentChannel: 'alpha',
      candidateVersion: null,
      targetChannel: null,
    })
    expect(resolveUpdateCandidate('0.6.0-alpha.1', {
      latest: '0.6.0',
      alpha: '0.6.0-alpha.2',
    }, 'latest')).toEqual({
      currentChannel: 'alpha',
      candidateVersion: '0.6.0',
      targetChannel: 'latest',
    })
  })
})

describe('createUpdateChecker caching, coalescing & silent fallback', () => {
  it('caches successful results within TTL and refreshes after TTL expires', async () => {
    let clock = 1_000_000
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ latest: '0.5.7' }), { status: 200 }))
    const check = createUpdateChecker({
      packageName: '@laoyuehanni/dsh-token-usage',
      currentVersion: '0.5.6',
      cacheTtlMs: 60_000,
      fetchFn: fetchFn as unknown as typeof fetch,
      now: () => clock,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    const first = await check()
    expect(first).toEqual({
      currentVersion: '0.5.6',
      currentChannel: 'latest',
      candidateVersion: '0.5.7',
      targetChannel: 'latest',
      checkedAt: 1_000_000,
    })
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(fetchFn.mock.calls[0]?.[0]).toBe(
      'https://registry.npmjs.org/-/package/%40laoyuehanni%2Fdsh-token-usage/dist-tags',
    )

    clock += 30_000
    const second = await check()
    expect(second).toEqual(first)
    expect(fetchFn).toHaveBeenCalledTimes(1)

    clock += 31_000
    await check()
    expect(fetchFn).toHaveBeenCalledTimes(2)
  })

  it('recomputes candidate immediately when updateChannel changes without re-fetching npm', async () => {
    let channel: 'auto' | 'latest' | 'alpha' = 'auto'
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      latest: '0.5.6',
      alpha: '0.6.0-alpha.2',
    }), { status: 200 }))
    const check = createUpdateChecker({
      currentVersion: '0.5.6',
      cacheTtlMs: 60_000,
      updateChannel: () => channel,
      fetchFn: fetchFn as unknown as typeof fetch,
      now: () => 5_000_000,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    expect((await check()).candidateVersion).toBeNull()
    expect(fetchFn).toHaveBeenCalledTimes(1)

    channel = 'alpha'
    const switched = await check()
    expect(switched.candidateVersion).toBe('0.6.0-alpha.2')
    expect(switched.targetChannel).toBe('alpha')
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it('coalesces concurrent in-flight requests into one registry fetch', async () => {
    let resolveFetch!: (res: Response) => void
    const fetchFn = vi.fn(() => new Promise<Response>(resolve => { resolveFetch = resolve }))
    const check = createUpdateChecker({
      currentVersion: '0.5.6',
      fetchFn: fetchFn as unknown as typeof fetch,
      now: () => 2_000_000,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    const p1 = check()
    const p2 = check()
    expect(fetchFn).toHaveBeenCalledTimes(1)
    resolveFetch(new Response(JSON.stringify({ latest: '0.5.8' }), { status: 200 }))
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.candidateVersion).toBe('0.5.8')
    expect(r2).toEqual(r1)
  })

  it('degrades silently on network error or timeout and throttles retries', async () => {
    let clock = 3_000_000
    const fetchFn = vi.fn(async () => {
      throw new Error('offline')
    })
    const warn = vi.fn()
    const check = createUpdateChecker({
      currentVersion: '0.5.6',
      failureTtlMs: 30_000,
      fetchFn: fetchFn as unknown as typeof fetch,
      now: () => clock,
      logger: { info: vi.fn(), warn, error: vi.fn() },
    })

    const first = await check()
    expect(first).toEqual({
      currentVersion: '0.5.6',
      currentChannel: 'latest',
      candidateVersion: null,
      targetChannel: null,
      checkedAt: 3_000_000,
    })
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledTimes(1)

    // Throttled within failureTtlMs.
    clock += 10_000
    const second = await check()
    expect(second.candidateVersion).toBeNull()
    expect(fetchFn).toHaveBeenCalledTimes(1)

    // Retries after failureTtlMs elapses.
    clock += 25_000
    await check()
    expect(fetchFn).toHaveBeenCalledTimes(2)
  })
})

describe('createUpdateCheckRoute', () => {
  it('serves minimal JSON payload with no-store, rejects non-GET and refused admission', async () => {
    const check = vi.fn(async () => ({
      currentVersion: '0.5.6',
      currentChannel: 'latest' as const,
      candidateVersion: '0.5.7',
      targetChannel: 'latest' as const,
      checkedAt: 123456,
    }))
    const route = createUpdateCheckRoute(check, { admission: () => undefined })
    expect(route.path).toBe(UPDATE_CHECK_PATH)

    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest(), res)
    expect(captured.status).toBe(200)
    expect(captured.headers['cache-control']).toBe('no-store')
    expect(JSON.parse(captured.body)).toEqual({
      currentVersion: '0.5.6',
      currentChannel: 'latest',
      candidateVersion: '0.5.7',
      targetChannel: 'latest',
      checkedAt: 123456,
    })

    const postResp = fakeResponse()
    await route.handler(fakeRequest({ method: 'POST' }), postResp.res)
    expect(postResp.captured.status).toBe(405)

    const guardedRoute = createUpdateCheckRoute(check, { admission: () => 403 })
    const deniedResp = fakeResponse()
    await guardedRoute.handler(fakeRequest(), deniedResp.res)
    expect(deniedResp.captured.status).toBe(403)
  })
})
