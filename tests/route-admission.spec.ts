/**
 * Host admission tests: the `connection.admit` adapter (including the
 * shapes it must refuse), the composed rejection order, every route's
 * refusal of a request the host rejects, and the `apply()` wiring that
 * keeps all ten routes behind the host's admission service.
 */
import { mkdtemp } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { admissionOf, connectionAdmissionOf, type RouteAdmission } from '../src/route-admission.ts'
import {
  createDirectoryGuardRoute, createFullSyncRoute, createMigrationRoute,
  createPricingRoute, createPricingSyncRoute, createStatsRoute, routeRejection,
} from '../src/stats-route.ts'
import { createExportRoute } from '../src/export-route.ts'
import { createUpdateCheckRoute } from '../src/update-check-route.ts'
import { createCustomQuotaConfigRoute, createCustomQuotaTestRoute, createGlmAutoRedeemConfigRoute, createQuotaRoute } from '../src/quota/quota-route.ts'
import { createPricingAssociationsRoute } from '../src/pricing-associations-route.ts'
import type { PricingAssociationService } from '../src/pricing-association-service.ts'
import { consoleLogger } from '../src/log.ts'
import * as plugin from '../src/index.ts'
import * as quotaPlugin from '../src/quota/plugin.ts'
import {
  ANNUAL_REPORT_PATH, ASSOCIATIONS_PATH, BILL_SHARE_PATH, CUSTOM_PRICING_PATH, DIR_GUARD_PATH, EXPORT_PATH,
  FULL_SYNC_PATH, MIGRATION_PATH, PRICING_PATH, PRICING_SYNC_PATH, STATS_PATH, UPDATE_CHECK_PATH,
} from '../src/wire.ts'
import { QUOTA_CUSTOM_CONFIG_PATH, QUOTA_CUSTOM_TEST_PATH, QUOTA_GLM_AUTO_REDEEM_PATH, QUOTA_PATH, QUOTAS_PATH } from '../src/quota/quota-route.ts'
import { MockConnection, OWNER_PEER_VERDICT } from './helpers.ts'

/** One captured response for assertion. */
interface Captured {
  status: number
  headers: Record<string, string | string[] | number | undefined>
  body: string
}

function fakeRequest(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return { method: 'GET', headers: {}, url: '/token-usage/x', ...overrides } as IncomingMessage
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

/** An admission check that always refuses with `status`. */
function refusing(status: number): RouteAdmission {
  return () => status
}

/** An admission check that always lets the host-admitted request through. */
const admitting: RouteAdmission = () => undefined

/** Every route path the two plugin entries register. */
const ALL_PATHS = [
  STATS_PATH, EXPORT_PATH, ANNUAL_REPORT_PATH, BILL_SHARE_PATH, MIGRATION_PATH, DIR_GUARD_PATH, FULL_SYNC_PATH,
  PRICING_PATH, PRICING_SYNC_PATH, ASSOCIATIONS_PATH, CUSTOM_PRICING_PATH, UPDATE_CHECK_PATH, QUOTA_PATH, QUOTAS_PATH,
  QUOTA_CUSTOM_CONFIG_PATH, QUOTA_CUSTOM_TEST_PATH, QUOTA_GLM_AUTO_REDEEM_PATH,
]

describe('admissionOf', () => {
  it('answers undefined when the composition has no connection service', () => {
    expect(admissionOf(() => undefined)(fakeRequest())).toBeUndefined()
  })

  it('answers undefined when the connection service exposes no admit member', () => {
    expect(admissionOf(() => ({}))(fakeRequest())).toBeUndefined()
  })

  it('forwards request headers, method, url, and socket and answers undefined for an admitted owner peer', () => {
    const admit = vi.fn(() => OWNER_PEER_VERDICT)
    const admission = admissionOf(() => ({ admit }))
    const socket = { destroyed: false } as IncomingMessage['socket']
    const req = fakeRequest({ method: 'POST', url: '/token-usage/stats', headers: { cookie: 'session=1' }, socket })
    expect(admission(req)).toBeUndefined()
    expect(admit).toHaveBeenCalledWith({
      headers: req.headers,
      method: 'POST',
      url: '/token-usage/stats',
      socket,
    })
  })

  it('allows an owner peer whose signal is not aborted', () => {
    const admission = admissionOf(() => ({
      admit: () => ({ peer: { principal: { kind: 'owner' }, signal: { aborted: false } } }),
    }))
    expect(admission(fakeRequest())).toBeUndefined()
  })

  it('refuses an aborted peer with 401', () => {
    const admission = admissionOf(() => ({
      admit: () => ({ peer: { principal: { kind: 'owner' }, signal: { aborted: true } } }),
    }))
    expect(admission(fakeRequest())).toBe(401)
  })

  it.each(['guest', 'connector', 'readonly'])('refuses a non-owner principal (%s) with 403', kind => {
    const admission = admissionOf(() => ({
      admit: () => ({ peer: { principal: { kind } } }),
    }))
    expect(admission(fakeRequest())).toBe(403)
  })

  it.each([401, 403, 503])('answers %i when the host refuses the request', status => {
    const admission = admissionOf(() => ({ admit: () => ({ rejection: status }) }))
    expect(admission(fakeRequest())).toBe(status)
  })

  it('reads the service per request, so a late mount still guards the route', () => {
    let connection: { admit?: () => { rejection: number } } | undefined
    const admission = admissionOf(() => connection)
    expect(admission(fakeRequest())).toBeUndefined()
    connection = { admit: () => ({ rejection: 401 }) }
    expect(admission(fakeRequest())).toBe(401)
  })

  it.each([
    ['an empty verdict', {}],
    ['a rejection without a status', { rejection: undefined }],
    ['a rejection that is not a number', { rejection: '401' }],
    ['a NaN rejection', { rejection: Number.NaN }],
    ['an infinite rejection', { rejection: Number.POSITIVE_INFINITY }],
    ['a zero rejection', { rejection: 0 }],
    ['a 200 rejection', { rejection: 200 }],
    ['a 399 rejection', { rejection: 399 }],
    ['a fractional rejection', { rejection: 401.5 }],
    ['an out-of-range 600 rejection', { rejection: 600 }],
    ['a negative rejection', { rejection: -401 }],
    ['a peer-less verdict', { peer: undefined }],
    ['a null peer', { peer: null }],
    ['a primitive peer', { peer: 'owner' }],
    ['a peer without principal', { peer: {} }],
    ['a string principal', { peer: { principal: 'owner' } }],
    ['a null principal', { peer: { principal: null } }],
    ['a principal without kind', { peer: { principal: {} } }],
    ['an empty principal kind', { peer: { principal: { kind: '' } } }],
    ['a non-string principal kind', { peer: { principal: { kind: 42 } } }],
    ['no verdict at all', undefined],
    ['a null verdict', null],
    ['a primitive verdict', 401],
    ['a string verdict', 'admitted'],
  ])('fails closed with 503 for %s', (_label, verdict) => {
    const admission = admissionOf(() => ({ admit: () => verdict }))
    expect(admission(fakeRequest())).toBe(503)
  })

  it('honors a refusal even when the verdict also names an owner peer', () => {
    const admission = admissionOf(() => ({ admit: () => ({ rejection: 403, peer: OWNER_PEER_VERDICT.peer }) }))
    expect(admission(fakeRequest())).toBe(403)
  })

  it('fails closed with 503 when admission throws', () => {
    const throwing = admissionOf(() => ({ admit: () => { throw new Error('boom') } }))
    expect(throwing(fakeRequest())).toBe(503)
  })
})

describe('connectionAdmissionOf', () => {
  it('fails closed with 503 on a context that never injected connection', () => {
    const ctx = new Context()
    expect(connectionAdmissionOf(ctx)(fakeRequest())).toBe(503)
  })

  it('fails closed with 503 when the injected connection service exposes no admit method', async () => {
    const ctx = new Context()
    await ctx.plugin(class extends Service {
      constructor(context: Context) { super(context, 'connection') }
    })
    expect(connectionAdmissionOf(ctx)(fakeRequest())).toBe(503)
  })

  it('reads the verdict of the injected connection service', async () => {
    const ctx = new Context()
    await ctx.plugin(MockConnection)
    const connection = ctx.get('connection') as MockConnection
    const admission = connectionAdmissionOf(ctx)
    expect(admission(fakeRequest())).toBeUndefined()
    connection.verdict = () => ({ rejection: 401 })
    expect(admission(fakeRequest())).toBe(401)
    connection.verdict = () => ({ peer: { principal: { kind: 'guest' } } })
    expect(admission(fakeRequest())).toBe(403)
    connection.verdict = () => ({ rejection: 503 })
    expect(admission(fakeRequest())).toBe(503)
  })

  it('reuses a host-admitted peer passed as the 3rd handler arg without calling connection.admit (DSH 0.3.0-rc.1+)', () => {
    const admit = vi.fn(() => { throw new Error('uninjected connection.authentication') })
    const admission = admissionOf(() => ({ admit }))
    const ownerPeer = { principal: { kind: 'owner' }, signal: { aborted: false } }
    expect(admission(fakeRequest(), ownerPeer)).toBeUndefined()
    expect(admit).not.toHaveBeenCalled()

    expect(admission(fakeRequest(), { principal: { kind: 'guest' }, signal: { aborted: false } })).toBe(403)
    expect(admission(fakeRequest(), { principal: { kind: 'owner' }, signal: { aborted: true } })).toBe(401)
    expect(admission(fakeRequest(), { principal: {} })).toBe(503)
    expect(admission(fakeRequest(), null)).toBe(503)
  })
})

describe('routeRejection', () => {
  it('prefers the host verdict over the same-origin guard', () => {
    expect(routeRejection(fakeRequest({ headers: { 'sec-fetch-site': 'same-origin' } }), refusing(401))).toBe(401)
  })

  it('keeps the same-origin guard for a host-admitted request', () => {
    expect(routeRejection(fakeRequest({ headers: { 'sec-fetch-site': 'cross-site' } }), admitting)).toBe(403)
    expect(routeRejection(fakeRequest({ headers: { 'sec-fetch-site': 'same-origin' } }), admitting)).toBeUndefined()
  })

  it('falls back to the same-origin guard without a host check', () => {
    expect(routeRejection(fakeRequest({ headers: { 'sec-fetch-site': 'cross-site' } }))).toBe(403)
    expect(routeRejection(fakeRequest())).toBeUndefined()
  })
})

describe('routes refuse a request the host rejects', () => {
  it.each([401, 403, 503])('migration route answers %i without reading the status', async status => {
    const read = vi.fn(() => undefined)
    const { res, captured } = fakeResponse()
    await createMigrationRoute(read, { admission: refusing(status) }).handler(fakeRequest(), res)
    expect(captured.status).toBe(status)
    expect(captured.headers['cache-control']).toBe('no-store')
    expect(read).not.toHaveBeenCalled()
  })

  it.each([401, 403, 503])('directory guard route answers %i without judging', async status => {
    const judge = vi.fn(() => ({ blocked: false, interactingSessions: 0 }))
    const { res, captured } = fakeResponse()
    await createDirectoryGuardRoute(judge, { admission: refusing(status) }).handler(fakeRequest(), res)
    expect(captured.status).toBe(status)
    expect(captured.headers['cache-control']).toBe('no-store')
    expect(judge).not.toHaveBeenCalled()
  })

  it.each([401, 403, 503])('full sync route answers %i without polling or triggering', async status => {
    const poll = vi.fn(() => ({ status: 'idle' as const }))
    const trigger = vi.fn(() => ({ started: true as const }))
    const { res, captured } = fakeResponse()
    await createFullSyncRoute(poll, trigger, { admission: refusing(status) }).handler(fakeRequest({ method: 'POST' }), res)
    expect(captured.status).toBe(status)
    expect(poll).not.toHaveBeenCalled()
    expect(trigger).not.toHaveBeenCalled()
  })

  it.each([401, 403, 503])('pricing sync route answers %i without syncing', async status => {
    const sync = vi.fn()
    const { res, captured } = fakeResponse()
    await createPricingSyncRoute(sync, { admission: refusing(status) }).handler(fakeRequest({ method: 'POST' }), res)
    expect(captured.status).toBe(status)
    expect(captured.headers['cache-control']).toBe('no-store')
    expect(JSON.parse(captured.body)).toEqual({ error: { 401: 'unauthorized', 403: 'forbidden', 503: 'admission-unavailable' }[status] })
    expect(sync).not.toHaveBeenCalled()
  })

  it.each([401, 403, 503])('pricing route answers %i without reading the directory', async status => {
    const dir = vi.fn(() => { throw new Error('the data directory must not be read') })
    const { res, captured } = fakeResponse()
    await createPricingRoute(dir, { admission: refusing(status) }).handler(fakeRequest(), res)
    expect(captured.status).toBe(status)
    expect(dir).not.toHaveBeenCalled()
  })

  it.each([401, 403, 503])('stats route answers %i without reading the directory', async status => {
    const dir = vi.fn(() => { throw new Error('the data directory must not be read') })
    const { res, captured } = fakeResponse()
    await createStatsRoute(dir, { admission: refusing(status) }).handler(fakeRequest(), res)
    expect(captured.status).toBe(status)
    expect(dir).not.toHaveBeenCalled()
  })

  it.each([401, 403, 503])('export route answers %i without reading the directory', async status => {
    const dir = vi.fn(() => { throw new Error('the data directory must not be read') })
    const { res, captured } = fakeResponse()
    await createExportRoute(dir, { admission: refusing(status) }).handler(fakeRequest(), res)
    expect(captured.status).toBe(status)
    expect(dir).not.toHaveBeenCalled()
  })

  it.each([401, 403, 503])('quota route answers %i without snapshotting', async status => {
    const snapshot = vi.fn()
    const { res, captured } = fakeResponse()
    await createQuotaRoute(snapshot, { admission: refusing(status) }).handler(fakeRequest(), res)
    expect(captured.status).toBe(status)
    expect(snapshot).not.toHaveBeenCalled()
  })

  it.each([401, 403, 503])('custom quota config route answers %i without reading config', async status => {
    const getConfig = vi.fn()
    const { res, captured } = fakeResponse()
    await createCustomQuotaConfigRoute({ getConfig }, { admission: refusing(status) }).handler(fakeRequest(), res)
    expect(captured.status).toBe(status)
    expect(getConfig).not.toHaveBeenCalled()
  })

  it.each([401, 403, 503])('custom quota test route answers %i without probing upstream', async status => {
    const testRule = vi.fn()
    const { res, captured } = fakeResponse()
    await createCustomQuotaTestRoute(testRule, { admission: refusing(status) }).handler(fakeRequest({ method: 'POST' }), res)
    expect(captured.status).toBe(status)
    expect(testRule).not.toHaveBeenCalled()
  })

  it.each([401, 403, 503])('associations route answers %i without touching the service', async status => {
    const service = new Proxy({}, {
      get: () => { throw new Error('the association service must not be touched') },
    }) as unknown as PricingAssociationService
    const { res, captured } = fakeResponse()
    await createPricingAssociationsRoute(service, consoleLogger, { admission: refusing(status) })
      .handler(fakeRequest({ method: 'POST' }), res)
    expect(captured.status).toBe(status)
    expect(captured.headers['cache-control']).toBe('no-store')
    expect(JSON.parse(captured.body)).toEqual({ error: { 401: 'unauthorized', 403: 'forbidden', 503: 'admission-unavailable' }[status] })
  })

  it.each([
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [503, 'service unavailable'],
  ])('plain-text routes answer %i with its own wording', async (status, body) => {
    const { res, captured } = fakeResponse()
    await createMigrationRoute(() => undefined, { admission: refusing(status) }).handler(fakeRequest(), res)
    expect(captured.status).toBe(status)
    expect(captured.body).toBe(body)
    expect(captured.headers['content-type']).toBe('text/plain; charset=utf-8')
  })
})

describe('routes keep both fences for a host-admitted request', () => {
  /** Every route that needs no data directory, with the method it serves. */
  function routes(admission: RouteAdmission): Array<{ route: WebRoute; method: string }> {
    return [
      { route: createMigrationRoute(() => undefined, { admission }), method: 'GET' },
      { route: createDirectoryGuardRoute(() => ({ blocked: false, interactingSessions: 0 }), { admission }), method: 'GET' },
      { route: createFullSyncRoute(() => ({ status: 'idle' as const }), () => ({ started: true as const }), { admission }), method: 'GET' },
      { route: createPricingSyncRoute(async () => ({ version: 1, updatedAt: 1, models: 0, aliasPatterns: 0, usdExchangeRate: 7 }), { admission }), method: 'POST' },
      { route: createQuotaRoute(async () => ({ status: 'no-provider', intervalSec: 60 }), { admission }), method: 'GET' },
      { route: createCustomQuotaConfigRoute({ getConfig: async () => ({ status: 'disabled' }) }, { admission }), method: 'GET' },
      { route: createGlmAutoRedeemConfigRoute({ getConfig: async () => ({ status: 'disabled' }) }, { admission }), method: 'GET' },
      { route: createUpdateCheckRoute(async () => ({ currentVersion: '0.5.6', currentChannel: 'latest', candidateVersion: null, targetChannel: null, checkedAt: 0 }), { admission }), method: 'GET' },
    ]
  }

  it.each(['cross-site', 'same-site'])('refuses a host-admitted %s browser fetch with 403', async site => {
    for (const { route, method } of routes(admitting)) {
      const { res, captured } = fakeResponse()
      await route.handler(fakeRequest({ method, headers: { 'sec-fetch-site': site } }), res)
      expect(captured.status).toBe(403)
    }
  })

  it('serves a host-admitted same-origin request', async () => {
    for (const { route, method } of routes(admitting)) {
      const { res, captured } = fakeResponse()
      await route.handler(fakeRequest({ method, headers: { 'sec-fetch-site': 'same-origin' } }), res)
      expect(captured.status).toBe(200)
    }
  })
})

describe('plugin wiring: every route rides on the host admission', () => {
  /** Captures live registrations; a disposed route leaves the table. */
  class LiveWebServer extends Service {
    readonly routes: WebRoute[] = []

    constructor(ctx: Context) {
      super(ctx, 'webServer')
    }

    register(route: WebRoute): () => void {
      this.routes.push(route)
      return () => {
        const index = this.routes.indexOf(route)
        if (index >= 0) this.routes.splice(index, 1)
      }
    }
  }

  let ctx: Context | undefined
  let web: LiveWebServer | undefined
  let connection: MockConnection | undefined

  /** Mount both entries over a webserver and (optionally) a connection service. */
  async function mount(withConnection: boolean, quotaEnabled = false): Promise<void> {
    const next = new Context()
    await next.plugin(LiveWebServer)
    web = next.get('webServer') as LiveWebServer
    await next.plugin(class extends Service {
      constructor(context: Context) { super(context, 'sessions') }
      list() { return [] }
    })
    await next.plugin(class extends Service {
      constructor(context: Context) { super(context, 'sessionPersistence') }
      async list() { return [] }
    })
    await next.plugin(class extends Service {
      constructor(context: Context) { super(context, 'commands') }
      register() { return () => {} }
    })
    connection = undefined
    if (withConnection) {
      await next.plugin(MockConnection)
      connection = next.get('connection') as MockConnection
    }
    await next.plugin(plugin, {})
    await next.plugin(quotaPlugin, { enabled: quotaEnabled })
    ctx = next
  }

  /** Poll until the route table holds the expected number of routes. */
  async function settle(count: number): Promise<WebRoute[]> {
    return vi.waitFor(() => {
      expect(web!.routes).toHaveLength(count)
      return web!.routes
    }, { timeout: 5_000 })
  }

  beforeEach(async () => {
    vi.stubEnv('DSH_HOME', await mkdtemp(join(tmpdir(), 'token-usage-admission-')))
  })

  afterEach(() => {
    if (ctx !== undefined) {
      ctx.registry.delete(plugin)
      ctx.registry.delete(quotaPlugin)
      ctx = undefined
    }
    connection = undefined
    vi.unstubAllEnvs()
  })

  it.each([false, true])('registers all ten routes once webServer and connection are both present (quota enabled=%s)', async quotaEnabled => {
    await mount(true, quotaEnabled)
    const routes = await settle(ALL_PATHS.length)
    expect(routes.map(route => route.path).sort()).toEqual([...ALL_PATHS].sort())
    expect(routes.every(route => route.kind === 'exact')).toBe(true)
  })

  it.each([false, true])('registers no route while the composition has no connection service (quota enabled=%s)', async quotaEnabled => {
    await mount(false, quotaEnabled)
    await settle(0)
    await new Promise(resolve => { setTimeout(resolve, 100) })
    expect(web!.routes).toEqual([])
  })

  it.each([401, 403, 503])('answers %i on all ten routes when the host refuses (quota enabled)', async status => {
    await mount(true, true)
    await settle(ALL_PATHS.length)
    connection!.verdict = () => ({ rejection: status })
    for (const route of web!.routes) {
      const { res, captured } = fakeResponse()
      await route.handler(fakeRequest({ method: 'GET', url: route.path }), res)
      expect(captured.status, route.path).toBe(status)
    }
  })

  it('answers 403 on all ten routes for a non-owner principal', async () => {
    await mount(true, true)
    await settle(ALL_PATHS.length)
    connection!.verdict = () => ({ peer: { principal: { kind: 'guest' } } })
    for (const route of web!.routes) {
      const { res, captured } = fakeResponse()
      await route.handler(fakeRequest({ method: 'GET', url: route.path }), res)
      expect(captured.status, route.path).toBe(403)
    }
  })

  it.each([false, true])('drops every route when the connection service unmounts (quota enabled=%s)', async quotaEnabled => {
    await mount(true, quotaEnabled)
    await settle(ALL_PATHS.length)
    ctx!.registry.delete(MockConnection)
    expect(await settle(0)).toEqual([])
  })
})
