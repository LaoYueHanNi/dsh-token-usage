import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import * as plugin from '../src/index.ts'
import { createDirectoryGuardRoute, createFullSyncRoute, createMigrationRoute, createPricingRoute, createStatsRoute, DIR_GUARD_PATH, FULL_SYNC_PATH, isSameOriginFetch, MIGRATION_PATH, PRICING_PATH, STATS_PATH } from '../src/stats-route.ts'
import { ASSOCIATIONS_PATH, currencyOfRegion, MISSING_PROVIDER_KEY } from '../src/wire.ts'
import { localDayAndMonthKeys } from '../src/budget.ts'
import { EXPORT_PATH } from '../src/export-route.ts'
import { TOKEN_USAGE_STATS_TOOL_NAME } from '../src/agent-tool.ts'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { PRICING_SYNC_PATH } from '../src/wire.ts'
import { createPricingSyncRoute } from '../src/stats-route.ts'
import { AssociationError } from '../src/pricing-associations.ts'
import { DEFAULT_PRICING_URL_OVERSEAS } from '../src/pricing.ts'
import type { UsageRecord } from '../src/usage-record.ts'
import { messageEvent, MockConnection, OWNER_PEER_VERDICT } from './helpers.ts'
import { SESSION_ROW_LIMIT } from '../src/stats.ts'
import type { ActivityInsights, ProjectUsageRow, SessionRequestDetails, SessionUsageRow } from '../src/wire.ts'

/** Captures registrations instead of serving HTTP. */
class MockWebServer extends Service {
  readonly routes: WebRoute[] = []

  constructor(ctx: Context) {
    super(ctx, 'webServer')
  }

  register(route: WebRoute): () => void {
    this.routes.push({
      ...route,
      handler: (req, res, peer = OWNER_PEER_VERDICT.peer as never) => route.handler(req, res, peer),
    })
    return () => {}
  }
}

/** One captured response for assertion. */
interface CapturedResponse {
  status: number
  headers: Record<string, string | string[] | number | undefined>
  body: string
}

function fakeRequest(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return { method: 'GET', headers: {}, ...overrides } as IncomingMessage
}

function fakeResponse(): { res: ServerResponse; captured: CapturedResponse } {
  const captured: CapturedResponse = { status: 200, headers: {}, body: '' }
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

/** One full record fixture. */
function fixtureRecord(time: number): UsageRecord {
  return {
    requestId: `req-${time}`,
    time,
    sessionId: 's1',
    model: 'deepseek-chat',
    usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 3 },
  }
}

/** One record on a local calendar day with a chosen model. */
function dayRecord(day: number, model: string): UsageRecord {
  const time = new Date(2026, 0, 10 + day, 12).getTime()
  return { ...fixtureRecord(time), requestId: `req-${model}-${day}`, model }
}

/** A data dir holding three days × two models (day N contributes N+1 requests to chat). */
async function filteredDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'token-usage-filter-'))
  const lines: string[] = []
  for (const day of [0, 1, 2]) {
    lines.push(JSON.stringify(dayRecord(day, 'deepseek-chat')))
    lines.push(JSON.stringify(dayRecord(day, 'deepseek-reasoner')))
  }
  await writeFile(join(dir, 'usage-2026-01-10.jsonl'), lines.slice(0, 2).join('\n') + '\n')
  await writeFile(join(dir, 'usage-2026-01-11.jsonl'), lines.slice(2, 4).join('\n') + '\n')
  await writeFile(join(dir, 'usage-2026-01-12.jsonl'), lines.slice(4).join('\n') + '\n')
  return dir
}

/**
 * A data dir with two sessions: `alpha` owns a chat row (01-11) and a
 * reasoner row (01-12); `child` owns a chat row (01-12) — the shape of a
 * parent session plus one subagent.
 */
async function sessionDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'token-usage-session-'))
  const line = (record: UsageRecord): string => `${JSON.stringify(record)}\n`
  await writeFile(join(dir, 'usage-2026-01-11.jsonl'), line({
    ...dayRecord(1, 'deepseek-chat'), sessionId: 'alpha', requestId: 'alpha-chat',
  }))
  await writeFile(join(dir, 'usage-2026-01-12.jsonl'),
    line({ ...dayRecord(2, 'deepseek-reasoner'), sessionId: 'alpha', requestId: 'alpha-reasoner' })
    + line({ ...dayRecord(2, 'deepseek-chat'), sessionId: 'child', requestId: 'child-chat' }))
  return dir
}

/**
 * A data dir with a root, a direct child, a grandchild and one unrelated
 * session, plus the pricing mirror and the lineage metadata a scope-rule
 * read is expanded from. Only the first three own usage records.
 */
async function scopeDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'token-usage-scope-'))
  const line = (sessionId: string, requestId: string, timing?: { ft: number; gen: number }): string =>
    `${JSON.stringify({
      ...dayRecord(1, 'deepseek-chat'), sessionId, requestId,
      ...(timing !== undefined ? {
        firstTokenLatencyMs: timing.ft,
        latencyMs: timing.ft + timing.gen,
        attemptTiming: { startedAt: 0, settledAt: timing.ft + timing.gen, firstTokenAt: timing.ft },
      } : {}),
    })}\n`
  await writeFile(join(dir, 'usage-2026-01-11.jsonl'),
    line('alpha', 'alpha-1') + line('child', 'child-1', { ft: 100, gen: 400 })
    + line('grandchild', 'gc-1', { ft: 200, gen: 600 }) + line('outsider', 'out-1'))
  await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({ currency: 'RMB', usdExchangeRate: 8, models: [
    { modelId: 'deepseek-chat', inputCostPerMillion: 2, outputCostPerMillion: 3 },
  ] }))
  await writeFile(join(dir, 'sessions.json'), JSON.stringify({
    alpha: { title: 'Parent' },
    child: { parentSession: 'alpha', origin: 'subagent' },
    grandchild: { parentSession: 'child', origin: 'subagent' },
    outsider: { parentSession: 'elsewhere', origin: 'subagent' },
  }))
  return dir
}

describe('createStatsRoute', () => {
  it('shares identification across whole/session/chip/filter/children and overview, including genuine zero rates', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'resolution-route-'))
    const records = ['M', 'provider/m', 'ns/M-HIGH', 'free', 'other/missing'].map((model, i) => ({
      ...dayRecord(1, model), requestId: String(i), sessionId: i === 2 ? 'child' : 'root',
      usage: { inputTokens: 1_000_000, outputTokens: 0 },
    }))
    await writeFile(join(dir, 'usage-2026-01-11.jsonl'), records.map(r => JSON.stringify(r)).join('\n') + '\n')
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({ currency: 'RMB', usdExchangeRate: 8, models: [
      { modelId: 'm', aliasPatterns: ['^m-high$'], inputCostPerMillion: 2, outputCostPerMillion: 0 },
      { modelId: 'free', inputCostPerMillion: 0, outputCostPerMillion: 0 },
    ] }))
    const route = createStatsRoute(() => dir)
    const query = async (search = '') => {
      const { res, captured } = fakeResponse(); await route.handler(fakeRequest({ url: STATS_PATH + search }), res)
      expect(captured.status).toBe(200); return JSON.parse(captured.body)
    }
    const whole = await query()
    expect(whole).toMatchObject({ costState: 'ready', totalCost: 6, usdExchangeRate: 8, total: { requests: 5 }, unpricedModels: ['other/missing'] })
    expect(whole).not.toHaveProperty('hourRateRows')
    expect(whole.byHour).not.toHaveLength(0)
    expect(whole.byHour[0]).not.toHaveProperty('rate')
    expect(whole.byModel.find((row: { model: string }) => row.model === 'm').totals.requests).toBe(3)
    expect(whole.pricing['ns/M-HIGH']).toEqual(whole.pricing.m)
    expect(whole.modelResolutions.find((row: { rawName: string }) => row.rawName === 'ns/M-HIGH')).toMatchObject({ modelId: 'm', method: 'pattern' })
    const search = '?sessionId=root&sessionId=child&childId=child'
    for (const fields of ['full', 'session', 'chip']) {
      const scoped = await query(search + '&fields=' + fields)
      expect(scoped).toMatchObject({ totalCost: 6, costState: 'ready', total: { requests: 5 } })
      expect(scoped).not.toHaveProperty('hourRateRows')
      expect(scoped.children.child).toMatchObject({ costState: 'ready', totalCost: 2, total: { requests: 1 } })
    }
    const selected = await query('?sessionId=root&sessionId=child&fields=session&model=NS%2FM-HIGH')
    expect(selected).toMatchObject({ totalCost: 6, total: { requests: 3 }, byModel: [{ model: 'm' }] })
    expect(selected.requestSeries.reduce((n: number, point: { count: number }) => n + point.count, 0)).toBe(3)
    const { res, captured } = fakeResponse()
    await createPricingRoute(() => dir).handler(fakeRequest(), res)
    expect(JSON.parse(captured.body)).toMatchObject({ costState: 'ready', usdExchangeRate: 8, models: [{ modelId: 'm', aliasPatterns: ['^m-high$'] }, { modelId: 'free', aliasPatterns: [] }] })
  })

  it('propagates unavailable history to every response shape while retaining whole-scope cached usage', async () => {
    const dir = await sessionDataDir()
    const path = join(dir, 'pricing.ccsa.json')
    await writeFile(path, JSON.stringify({ currency: 'RMB', models: [{ modelId: 'deepseek-chat', inputCostPerMillion: 2, outputCostPerMillion: 3 }] }))
    const route = createStatsRoute(() => dir)
    const query = async (url = STATS_PATH) => {
      const { res, captured } = fakeResponse(); await route.handler(fakeRequest({ url }), res); return JSON.parse(captured.body)
    }
    const before = await query()
    await unlink(join(dir, 'usage-2026-01-11.jsonl'))
    await writeFile(path, JSON.stringify({ currency: 'RMB', models: [{ modelId: 'deepseek-chat', inputCostPerMillion: 4, outputCostPerMillion: 3 }] }))
    const after = await query()
    expect(after.total).toEqual(before.total)
    expect(after).toMatchObject({ costState: 'history-incomplete', totalCost: 0 })
    expect(after.byHour).not.toHaveLength(0)
    const { cost: _cost, inputCost: _input, outputCost: _output, cacheReadCost: _read, cacheWriteCost: _write, ...hourUsage } = before.byHour[0]
    expect(after.byHour[0]).toEqual(hourUsage)
    expect(after).not.toHaveProperty('hourRateRows')
    for (const fields of ['chip', 'session', 'full']) {
      expect(await query(`${STATS_PATH}?sessionId=alpha&sessionId=child&childId=child&fields=${fields}`)).toMatchObject({ costState: 'history-incomplete', totalCost: 0, total: before.total,
        children: { child: { costState: 'history-incomplete', totalCost: 0, total: { requests: 1 } } } })
    }
  })

  // R11 / R14: the request pool rides ONLY the `session` read; legacy rows
  // use their reported cache data and retain sequence exclusions.
  it('carries requestDetails on session reads only, merging live rows over durable ones', async () => {
    const dir = await sessionDataDir()
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({ currency: 'RMB', models: [{ modelId: 'deepseek-chat', inputCostPerMillion: 2, outputCostPerMillion: 3 }, { modelId: 'deepseek-reasoner', inputCostPerMillion: 2, outputCostPerMillion: 3 }] }))
    const seen: string[][] = []
    const route = createStatsRoute(() => dir, {
      live: () => ({
        snapshot: (sessionIds: readonly string[]) => {
          seen.push([...sessionIds])
          return {
            attempts: [{
              id: '42:alpha:t1:s2:a1',
              sessionId: 'alpha',
              kind: 'request',
              state: 'waiting',
              provider: 'deepseek-official',
              requestedModel: 'deepseek-chat',
              startedAt: new Date(2026, 0, 13, 12).getTime() + 5_000,
              turn: 1,
              step: 2,
            }],
            activeCount: 1,
          }
        },
        capability: 'lifecycle',
      }),
    })
    const query = async (search: string): Promise<Record<string, unknown>> => {
      const { res, captured } = fakeResponse(); await route.handler(fakeRequest({ url: STATS_PATH + search }), res)
      expect(captured.status).toBe(200); return JSON.parse(captured.body)
    }
    const scope = '?sessionId=alpha&sessionId=child'
    const chip = await query(scope + '&fields=chip')
    expect('requestDetails' in chip).toBe(false)
    const full = await query(scope + '&fields=full')
    expect('requestDetails' in full).toBe(false)
    const session = await query(scope + '&fields=session') as { requestDetails?: { items: Array<{ id: string; state: string; cache: { band: string; reason?: string } }>; limit: number; activeCount: number; liveCapability: string } }
    expect(session.requestDetails).toBeDefined()
    const details = session.requestDetails!
    expect(details.liveCapability).toBe('lifecycle')
    expect(details.activeCount).toBe(1)
    expect(details.limit).toBe(20)
    // The live waiting row tops the pool; the two durable alpha rows follow.
    expect(details.items[0]).toMatchObject({ state: 'waiting', sessionId: 'alpha' })
    expect(details.items.some(item => item.durableRequestId === 'alpha-chat')).toBe(true)
    // The snapshot covered exactly the requested scope.
    expect(seen.at(-1)).toEqual(['alpha', 'child'])
    // Provider metadata is not required; the session's first row stays excluded.
    const legacyRow = details.items.find(item => item.durableRequestId === 'alpha-chat')!
    expect(legacyRow.cache).toMatchObject({ band: 'excluded', reason: 'cold-start', rate: 3 / 13 })
    // Without an observer the pool degrades honestly to settled-only.
    const plain = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await plain.handler(fakeRequest({ url: STATS_PATH + scope + '&fields=session' }), res)
    const degraded = JSON.parse(captured.body) as { requestDetails: { liveCapability: string; activeCount: number } }
    expect(degraded.requestDetails.liveCapability).toBe('settled-only')
    expect(degraded.requestDetails.activeCount).toBe(0)
  })

  it('applies the live requestPoolLimit option per session stats request', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-pool-limit-'))
    const base = new Date(2026, 3, 1, 12).getTime()
    const lines = Array.from({ length: 30 }, (_, i) => JSON.stringify({
      requestId: `req-${String(i)}`,
      sessionId: 'alpha',
      model: 'deepseek-chat',
      time: base + i * 1_000,
      inputTokens: 10,
      outputTokens: 5,
    })).join('\n') + '\n'
    await writeFile(join(dir, 'usage-2026-04-01.jsonl'), lines)
    let poolLimit = 25
    const route = createStatsRoute(() => dir, {
      requestPoolLimit: () => poolLimit,
    })
    const query = async () => {
      const { res, captured } = fakeResponse()
      await route.handler(fakeRequest({ url: `${STATS_PATH}?sessionId=alpha&fields=session` }), res)
      expect(captured.status).toBe(200)
      return JSON.parse(captured.body) as { requestDetails: SessionRequestDetails }
    }
    const expanded = await query()
    expect(expanded.requestDetails.limit).toBe(25)
    expect(expanded.requestDetails.items).toHaveLength(25)

    poolLimit = 12
    const reduced = await query()
    expect(reduced.requestDetails.limit).toBe(12)
    expect(reduced.requestDetails.items).toHaveLength(12)
  })

  it('promotes an older active child only in tree scope, including when the parent has no requests', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-active-child-'))
    const route = createStatsRoute(() => dir, {
      live: () => ({
        capability: 'lifecycle',
        snapshot: (sessionIds: readonly string[]) => {
          const included = sessionIds.includes('child')
          return {
            attempts: included ? [{
              id: 'active-child', sessionId: 'child', kind: 'request' as const,
              state: 'streaming' as const, provider: 'deepseek-official',
              requestedModel: 'deepseek-chat', startedAt: 1_000, turn: 1, step: 1,
            }] : [],
            activeCount: included ? 1 : 0,
          }
        },
      }),
    })
    const query = async (tree: boolean): Promise<SessionRequestDetails> => {
      const { res, captured } = fakeResponse()
      await route.handler(fakeRequest({ url: `${STATS_PATH}?fields=session&sessionId=alpha${tree ? '&sessionId=child&childId=child' : ''}` }), res)
      expect(captured.status).toBe(200)
      return JSON.parse(captured.body).requestDetails
    }
    expect(await query(false)).toMatchObject({ items: [], activeCount: 0 })
    expect(await query(true)).toMatchObject({ items: [{ id: 'active-child', state: 'streaming' }], activeCount: 1 })

    await writeFile(join(dir, 'usage-2026-01-15.jsonl'), JSON.stringify({
      ...fixtureRecord(5_000), sessionId: 'alpha', requestId: 'parent-done', startedAt: 4_000,
    }) + '\n')
    const tree = await query(true)
    expect(tree.items.map(item => item.id)).toEqual(['active-child', 'parent-done'])
    expect(tree.activeCount).toBe(1)
    const root = await query(false)
    expect(root.items.map(item => item.id)).toEqual(['parent-done'])
    expect(root.activeCount).toBe(0)
  })

  it('serves the JSON summary on GET', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-route-'))
    await writeFile(join(dir, 'usage-2026-01-15.jsonl'), `${JSON.stringify(fixtureRecord(100))}\n`)
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest(), res)
    expect(captured.status).toBe(200)
    expect(captured.headers['content-type']).toBe('application/json; charset=utf-8')
    expect(captured.headers['cache-control']).toBe('no-store')
    const body = JSON.parse(captured.body) as { total: { requests: number; inputTokens: number } }
    expect(body.total.requests).toBe(1)
    expect(body.total.inputTokens).toBe(10)
  })

  it('serves the provider dimension with the name registry on whole and session reads, never on chip', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-provider-'))
    const line = (record: UsageRecord): string => `${JSON.stringify(record)}\n`
    await writeFile(join(dir, 'usage-2026-01-15.jsonl'),
      line({ ...fixtureRecord(100), provider: 'deepseek-official' })
      + line({ ...fixtureRecord(200), provider: 'zai-coding-cn' })
      + line(fixtureRecord(300)))
    const route = createStatsRoute(() => dir, {
      providerNames: async () => ({ 'deepseek-official': 'DeepSeek' }),
    })
    const whole = fakeResponse()
    await route.handler(fakeRequest(), whole.res)
    expect(whole.captured.status).toBe(200)
    const wholeBody = JSON.parse(whole.captured.body) as {
      byProvider: Array<{ provider: string; totals: { requests: number } }>
      providerNames: Record<string, string>
    }
    expect(wholeBody.byProvider.map(row => [row.provider, row.totals.requests])).toEqual([
      ['deepseek-official', 1],
      ['zai-coding-cn', 1],
      ['', 1],
    ])
    expect(wholeBody.providerNames).toEqual({ 'deepseek-official': 'DeepSeek' })
    // The session-scoped read carries the same dimension and registry.
    const scoped = fakeResponse()
    await route.handler(fakeRequest({ url: `${STATS_PATH}?sessionId=s1&fields=session` }), scoped.res)
    const scopedBody = JSON.parse(scoped.captured.body) as {
      byProvider: Array<{ provider: string }>
      providerNames: Record<string, string>
    }
    expect(scopedBody.byProvider.map(row => row.provider)).toEqual(['deepseek-official', 'zai-coding-cn', ''])
    expect(scopedBody.providerNames).toEqual({ 'deepseek-official': 'DeepSeek' })
    // The chip stays slim: no dimension, no registry.
    const chip = fakeResponse()
    await route.handler(fakeRequest({ url: `${STATS_PATH}?sessionId=s1&fields=chip` }), chip.res)
    const chipBody = JSON.parse(chip.captured.body) as Record<string, unknown>
    expect(chipBody.byProvider).toBeUndefined()
    expect(chipBody.providerNames).toBeUndefined()
  })

  it('rejects non-GET methods with 405', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-route-'))
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ method: 'POST' }), res)
    expect(captured.status).toBe(405)
  })

  it('refuses cross-site browser fetches with 403', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-route-'))
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ headers: { 'sec-fetch-site': 'cross-site' } }), res)
    expect(captured.status).toBe(403)
  })

  it('answers an absent data directory with an empty summary', async () => {
    const dir = join(tmpdir(), `token-usage-absent-${Date.now()}`)
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest(), res)
    expect(captured.status).toBe(200)
    expect(JSON.parse(captured.body)).toMatchObject({ total: { requests: 0 } })
  })

  it('filters by an inclusive day range', async () => {
    const dir = await filteredDataDir()
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ url: `${STATS_PATH}?from=2026-01-11&to=2026-01-12` }), res)
    expect(captured.status).toBe(200)
    const body = JSON.parse(captured.body) as { total: { requests: number }; byDay: Array<{ day: string }> }
    expect(body.total.requests).toBe(4)
    expect(body.byDay.map(row => row.day)).toEqual(['2026-01-11', '2026-01-12'])
  })

  it('filters by model and combines it with a day range', async () => {
    const dir = await filteredDataDir()
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ url: `${STATS_PATH}?model=deepseek-chat&from=2026-01-10` }), res)
    expect(captured.status).toBe(200)
    const body = JSON.parse(captured.body) as { total: { requests: number }; byModel: Array<{ model: string }> }
    expect(body.total.requests).toBe(3)
    expect(body.byModel.map(row => row.model)).toEqual(['deepseek-chat'])
  })

  it('treats blank query values as absent', async () => {
    const dir = await filteredDataDir()
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ url: `${STATS_PATH}?from=&to=&model=` }), res)
    expect(captured.status).toBe(200)
    expect(JSON.parse(captured.body).total.requests).toBe(6)
  })

  it.each([
    'from=2026-1-1',
    'from=2026-04-31',
    'to=1900-02-29',
    'to=2026-00-10',
    'from=0000-01-01',
  ])('rejects invalid day key %s with 400', async (query) => {
    const dir = vi.fn(() => { throw new Error('invalid dates must be rejected before loading data') })
    const route = createStatsRoute(dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ url: `${STATS_PATH}?${query}` }), res)
    expect(captured.status).toBe(400)
    expect(captured.body).toBe('invalid filter')
    expect(dir).not.toHaveBeenCalled()
  })

  it('accepts a valid leap day with an empty lower bound', async () => {
    const dir = await filteredDataDir()
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ url: `${STATS_PATH}?from=&to=2028-02-29` }), res)
    expect(captured.status).toBe(200)
    expect(JSON.parse(captured.body).total.requests).toBe(6)
  })

  it('rejects an inverted day range with 400', async () => {
    const dir = await filteredDataDir()
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ url: `${STATS_PATH}?from=2026-01-12&to=2026-01-10` }), res)
    expect(captured.status).toBe(400)
    expect(captured.body).toBe('invalid filter')
  })

  it('serves an empty cost layer without a pricing table', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-route-'))
    await writeFile(join(dir, 'usage-2026-01-15.jsonl'), `${JSON.stringify(fixtureRecord(100))}\n`)
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest(), res)
    const body = JSON.parse(captured.body) as {
      costState: string
      totalCost: number
      unpricedModels: string[]
      pricing: Record<string, unknown>
      byModel: Array<{ model: string; cost: number }>
    }
    expect(body.costState).toBe('pricing-unavailable')
    expect(body.totalCost).toBe(0)
    // When the entire pricing table is unavailable, individual models must not
    // be flagged as unpriced (otherwise UI steers users into filing false
    // "Unknown version" missing-model issues).
    expect(body.unpricedModels).toEqual([])
    expect(body.pricing).toEqual({})
    expect(body.byModel).toEqual([{ model: 'deepseek-chat', totals: expect.anything(), cost: 0 }])
  })

  it('awaits ensurePricingReady on first read so stats and pricing routes see the newly landed mirror', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-route-ready-'))
    await writeFile(join(dir, 'usage-2026-01-15.jsonl'), `${JSON.stringify(fixtureRecord(100))}\n`)
    const ensurePricingReady = vi.fn(async (targetDir: string) => {
      await writeFile(join(targetDir, 'pricing.ccsa.json'), JSON.stringify({
        version: 167,
        updatedAt: 1,
        currency: 'RMB',
        models: [{ modelId: 'deepseek-chat', inputCostPerMillion: 2, outputCostPerMillion: 8 }],
      }))
    })
    const statsRoute = createStatsRoute(() => dir, { ensurePricingReady })
    const { res, captured } = fakeResponse()
    await statsRoute.handler(fakeRequest(), res)
    expect(ensurePricingReady).toHaveBeenCalledWith(dir)
    const body = JSON.parse(captured.body) as { costState: string; feedVersion?: number; unpricedModels: string[]; totalCost: number }
    expect(body.costState).toBe('ready')
    expect(body.feedVersion).toBe(167)
    expect(body.unpricedModels).toEqual([])
    expect(body.totalCost).toBeGreaterThan(0)
  })

  it('defaults to CNY display with the built-in rate when no mirror exists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-route-'))
    await writeFile(join(dir, 'usage-2026-01-15.jsonl'), `${JSON.stringify(fixtureRecord(100))}\n`)
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest(), res)
    expect(JSON.parse(captured.body)).toMatchObject({ currency: 'CNY', usdExchangeRate: 7 })
  })

  it('stamps the currency thunk answer and the mirror rate as USD', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-route-'))
    await writeFile(join(dir, 'usage-2026-01-15.jsonl'), `${JSON.stringify(fixtureRecord(100))}\n`)
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      version: 57, updatedAt: 1, currency: 'RMB', usdExchangeRate: 7.25,
      models: [{ modelId: 'deepseek-chat', inputCostPerMillion: 2, outputCostPerMillion: 8 }],
    }))
    const route = createStatsRoute(() => dir, { currency: () => 'USD' })
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest(), res)
    const body = JSON.parse(captured.body) as { currency: string; usdExchangeRate: number; totalCost: number }
    expect(body.currency).toBe('USD')
    // The feed envelope's rate, not the built-in 7.
    expect(body.usdExchangeRate).toBe(7.25)
    // Wire amounts stay RMB — conversion is the client's job. The feed gives
    // no cache price, so cache reads bill at the plain input rate (2):
    // 10×2 + 5×8 + 3×2 = 66 per million tokens.
    expect(body.totalCost).toBeCloseTo(0.000066, 12)
  })

  it('computes costs from the cloud pricing mirror', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-route-'))
    await writeFile(join(dir, 'usage-2026-01-15.jsonl'), `${JSON.stringify(fixtureRecord(100))}\n`)
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      version: 4, updatedAt: 1, currency: 'RMB',
      models: [{ modelId: 'deepseek-chat', inputCostPerMillion: 2, outputCostPerMillion: 8, cacheReadCostPerMillion: 0.5 }],
    }))
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest(), res)
    const body = JSON.parse(captured.body) as {
      totalCost: number
      unpricedModels: string[]
      pricing: Record<string, unknown>
      byModel: Array<{ model: string; cost: number }>
    }
    // 10 input × ¥2 + 5 output × ¥8 + 3 cache read × ¥0.5, per million.
    expect(body.totalCost).toBe(0.0000615)
    expect(body.unpricedModels).toEqual([])
    expect(body.pricing).toEqual({
      'deepseek-chat': {
        base: { inputPerMillion: 2, outputPerMillion: 8, cacheReadPerMillion: 0.5 },
        contextTiers: [],
        dailySlots: [],
        timeRules: [],
      },
    })
    expect(body.byModel[0]!.cost).toBe(0.0000615)
  })

  it('folds alias usage onto the pricing model-id', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-alias-'))
    const id = { ...fixtureRecord(100), model: 'deepseek-v4-flash', requestId: 'id' }
    const alias = { ...fixtureRecord(200), model: 'deepseek-v4-flash-0731', requestId: 'alias' }
    await writeFile(join(dir, 'usage-2026-01-15.jsonl'), `${JSON.stringify(id)}\n${JSON.stringify(alias)}\n`)
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      version: 4, updatedAt: 1, currency: 'RMB',
      models: [{
        modelId: 'deepseek-v4-flash',
        inputCostPerMillion: 1, outputCostPerMillion: 2, cacheReadCostPerMillion: 0.5,
        aliasPatterns: ['^deepseek-v4-flash-0731$'],
      }],
    }))
    const route = createStatsRoute(() => dir)
    const whole = fakeResponse()
    await route.handler(fakeRequest(), whole.res)
    const body = JSON.parse(whole.captured.body) as {
      total: { requests: number }
      byModel: Array<{ model: string; totals: { requests: number }; cost: number }>
    }
    expect(body.byModel.map(row => row.model)).toEqual(['deepseek-v4-flash'])
    expect(body.byModel[0]!.totals.requests).toBe(2)
    expect(body.total.requests).toBe(2)
    // Filtering by the canonical id includes the alias's usage.
    const filtered = fakeResponse()
    await route.handler(fakeRequest({ url: `${STATS_PATH}?model=deepseek-v4-flash` }), filtered.res)
    const filteredBody = JSON.parse(filtered.captured.body) as {
      total: { requests: number }
      byModel: Array<{ model: string; totals: { requests: number } }>
    }
    expect(filteredBody.total.requests).toBe(2)
    expect(filteredBody.byModel.map(row => row.model)).toEqual(['deepseek-v4-flash'])
  })

  it('bills each record through the cloud rule chain at its own timestamp', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-route-'))
    // Two records on one day in both Beijing time (UTC+8) and US timezones:
    // 09:00 UTC (17:00 CST) falls inside the afternoon peak window (14:00–18:00),
    // 12:00 UTC (20:00 CST) is off-peak.
    const peak = { ...fixtureRecord(Date.UTC(2026, 0, 15, 9, 0, 0)), requestId: 'peak' }
    const off = { ...fixtureRecord(Date.UTC(2026, 0, 15, 12, 0, 0)), requestId: 'off' }
    await writeFile(join(dir, 'usage-2026-01-15.jsonl'), `${JSON.stringify(peak)}\n${JSON.stringify(off)}\n`)
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      version: 57, updatedAt: 1, currency: 'RMB',
      models: [{
        modelId: 'deepseek-chat',
        inputCostPerMillion: 1, outputCostPerMillion: 2, cacheReadCostPerMillion: 0.1,
        dailySlots: [{ windows: [{ startMinute: 840, endMinute: 1080 }], inputCostPerMillion: 3, outputCostPerMillion: 6, cacheReadCostPerMillion: 0.3 }],
      }],
    }))
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest(), res)
    const body = JSON.parse(captured.body) as {
      totalCost: number
      peakBreakdown?: { peakCost: number; offPeakCost: number; peakRequests: number; peakTokens: number; offPeakSaving: number }
      rateRows: Array<{ rate: { slot: number }; totals: { inputTokens: number } }>
    }
    // Peak row: 10×3 + 5×6 + 3×0.3 = 60.9 per million tokens; off-peak:
    // 10×1 + 5×2 + 3×0.1 = 20.3 — two distinct rate rows on one day.
    expect(body.totalCost).toBeCloseTo((60.9 + 20.3) / 1_000_000, 12)
    expect(body.rateRows).toHaveLength(2)
    // Sorted by rate identity (slot -1 before 0), not by record time.
    expect(body.rateRows.map(row => row.rate.slot)).toEqual([-1, 0])
    expect(body.peakBreakdown).toBeDefined()
    expect(body.peakBreakdown!.peakCost).toBeCloseTo(60.9 / 1_000_000, 12)
    expect(body.peakBreakdown!.offPeakCost).toBeCloseTo(20.3 / 1_000_000, 12)
    expect(body.peakBreakdown!.peakRequests).toBe(1)
    expect(body.peakBreakdown!.peakTokens).toBe(18)
    expect(body.peakBreakdown!.offPeakSaving).toBeCloseTo((60.9 - 20.3) / 1_000_000, 12)

    // Session-scoped `fields=session` also carries peakBreakdown.
    const sessRes = fakeResponse()
    await route.handler(fakeRequest({ url: `${STATS_PATH}?sessionId=s1&fields=session` }), sessRes.res)
    const sessBody = JSON.parse(sessRes.captured.body) as {
      peakBreakdown?: { peakCost: number; offPeakSaving: number }
    }
    expect(sessBody.peakBreakdown?.peakCost).toBeCloseTo(60.9 / 1_000_000, 12)
    expect(sessBody.peakBreakdown?.offPeakSaving).toBeCloseTo((60.9 - 20.3) / 1_000_000, 12)
    // Expected cacheSavedCost: peak 3*(3-0.3)/1e6 + off-peak 3*(1-0.1)/1e6 = 10.8 / 1e6.
    const fullWithSaved = body as { cacheSavedCost?: number }
    expect(fullWithSaved.cacheSavedCost).toBeCloseTo(10.8 / 1_000_000, 12)
    const sessWithSaved = sessBody as { cacheSavedCost?: number }
    expect(sessWithSaved.cacheSavedCost).toBeCloseTo(10.8 / 1_000_000, 12)

    // Session-scoped `fields=chip` also carries cacheSavedCost.
    const chipRes = fakeResponse()
    await route.handler(fakeRequest({ url: `${STATS_PATH}?sessionId=s1&fields=chip` }), chipRes.res)
    const chipBody = JSON.parse(chipRes.captured.body) as { cacheSavedCost?: number }
    expect(chipBody.cacheSavedCost).toBeCloseTo(10.8 / 1_000_000, 12)
  })

  it('recomputes costs after filtering, dropping other models from the totals', async () => {
    const dir = await filteredDataDir()
    // Only chat is priced; reasoner stays unpriced.
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      version: 4, updatedAt: 1, currency: 'RMB',
      models: [{ modelId: 'deepseek-chat', inputCostPerMillion: 2, outputCostPerMillion: 8, cacheReadCostPerMillion: 0.5 }],
    }))
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ url: `${STATS_PATH}?model=deepseek-chat&from=2026-01-10&to=2026-01-12` }), res)
    const body = JSON.parse(captured.body) as {
      totalCost: number
      unpricedModels: string[]
      byModel: Array<{ model: string; cost: number }>
    }
    expect(body.byModel.map(row => row.model)).toEqual(['deepseek-chat'])
    expect(body.unpricedModels).toEqual([])
    expect(body.totalCost).toBeGreaterThan(0)
    expect(body.byModel[0]!.cost).toBe(body.totalCost)
  })

  it('scopes the summary to one session via repeated sessionId params', async () => {
    const dir = await sessionDataDir()
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ url: `${STATS_PATH}?sessionId=alpha` }), res)
    const body = JSON.parse(captured.body) as {
      total: { requests: number; inputTokens: number; outputTokens: number }
      byModel: Array<{ model: string }>
      recent: Array<{ sessionId: string }>
    }
    // alpha owns two records (chat one, reasoner one); beta's rows are excluded.
    expect(body.total.requests).toBe(2)
    expect(body.total.inputTokens).toBe(2 * 10)
    expect(body.total.outputTokens).toBe(2 * 5)
    expect(body.byModel.map(row => row.model)).toEqual(['deepseek-chat', 'deepseek-reasoner'])
    expect(body.recent.every(record => record.sessionId === 'alpha')).toBe(true)
  })

  it('aggregates a parent session with its subagent subtree in one request', async () => {
    const dir = await sessionDataDir()
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ url: `${STATS_PATH}?sessionId=alpha&sessionId=child` }), res)
    const body = JSON.parse(captured.body) as { total: { requests: number }; byModel: Array<{ model: string; totals: { requests: number } }> }
    expect(body.total.requests).toBe(3)
    const matches = body.byModel.find(row => row.model === 'deepseek-chat')
    expect(matches?.totals.requests).toBe(2)
  })

  it('carries the per-request series on session-scoped reads', async () => {
    const dir = await sessionDataDir()
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ url: `${STATS_PATH}?sessionId=alpha` }), res)
    const body = JSON.parse(captured.body) as {
      scope: 'session' | 'whole'
      sessionIds: string[]
      requestSeries: Array<{ time: number; tokens: number }>
    }
    // One point per request, in time order: alpha's chat row (01-11) first,
    // its reasoner row (01-12) second. 10 in + 5 out + 3 cache read = 18.
    expect(body.scope).toBe('session')
    expect(body.sessionIds).toEqual(['alpha'])
    expect(body.requestSeries).toEqual([
      expect.objectContaining({
        time: new Date(2026, 0, 11, 12).getTime(),
        tokens: 18,
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 3,
        cacheWriteTokens: 0,
        models: ['deepseek-chat'],
      }),
      expect.objectContaining({
        time: new Date(2026, 0, 12, 12).getTime(),
        tokens: 18,
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 3,
        cacheWriteTokens: 0,
        models: ['deepseek-reasoner'],
      }),
    ])
  })

  it('omits the request series from the whole-log settings read', async () => {
    const dir = await sessionDataDir()
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest(), res)
    const body = JSON.parse(captured.body) as {
      scope: 'session' | 'whole'
      requestSeries?: unknown
    }
    expect(body.scope).toBe('whole')
    expect('requestSeries' in body).toBe(false)
  })

  it('combines a session scope with the day-range and model filters', async () => {
    const dir = await sessionDataDir()
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({
      url: `${STATS_PATH}?sessionId=alpha&model=deepseek-reasoner&to=2026-01-11`,
    }), res)
    const body = JSON.parse(captured.body) as {
      total: { requests: number }
      byModel: Array<{ model: string }>
      recent: Array<{ sessionId: string }>
    }
    // alpha's reasoner row sits on the 12th, past `to=2026-01-11`, so the
    // scoped window holds no records at all.
    expect(body.total.requests).toBe(0)
    expect(body.byModel).toEqual([])
    expect(body.recent).toEqual([])
  })

  it('answers an empty summary for a session with no records', async () => {
    const dir = await sessionDataDir()
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ url: `${STATS_PATH}?sessionId=nobody` }), res)
    expect(captured.status).toBe(200)
    const body = JSON.parse(captured.body) as { total: { requests: number }; unpricedModels: string[] }
    expect(body.total.requests).toBe(0)
    expect(body.unpricedModels).toEqual([])
  })

  it('omits pricing and the request series on fields=chip', async () => {
    const dir = await sessionDataDir()
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ url: `${STATS_PATH}?sessionId=alpha&fields=chip` }), res)
    const body = JSON.parse(captured.body) as Record<string, unknown>
    expect(body.scope).toBe('session')
    expect(body.sessionIds).toEqual(['alpha'])
    expect(body.total).toMatchObject({ requests: 2 })
    expect('pricing' in body).toBe(false)
    expect('requestSeries' in body).toBe(false)
    expect('byModel' in body).toBe(false)
    expect('byDay' in body).toBe(false)
    expect('rateRows' in body).toBe(false)
    expect('recent' in body).toBe(false)
  })

  it('sends a pre-bucketed request series and model/day rows on fields=session', async () => {
    const dir = await sessionDataDir()
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ url: `${STATS_PATH}?sessionId=alpha&fields=session` }), res)
    const body = JSON.parse(captured.body) as {
      byModel: unknown[]
      byDay: unknown[]
      requestSeries: Array<{ time: number; tokens: number; count: number; end: number }>
      pricing?: unknown
      byHour?: unknown
      rateRows?: unknown
    }
    expect(body.byModel).toHaveLength(2)
    expect(body.byDay.length).toBeGreaterThan(0)
    expect(body.requestSeries.length).toBeGreaterThan(0)
    expect(body.requestSeries.length).toBeLessThanOrEqual(60)
    expect(body.requestSeries.every(point => point.count >= 1 && point.end > point.time)).toBe(true)
    expect(body.pricing).toBeUndefined()
    expect(body.byHour).toBeUndefined()
    expect(body.rateRows).toBeUndefined()
  })

  it('returns per-child totals for childId groups (session vs tree)', async () => {
    const dir = await sessionDataDir()
    const route = createStatsRoute(() => dir)
    const sessionScope = fakeResponse()
    await route.handler(fakeRequest({
      url: `${STATS_PATH}?sessionId=alpha&childId=child&fields=session`,
    }), sessionScope.res)
    const sessionBody = JSON.parse(sessionScope.captured.body) as {
      total: { requests: number }
      children: Record<string, { total: { requests: number } }>
    }
    expect(sessionBody.total.requests).toBe(2)
    expect(sessionBody.children.child.total.requests).toBe(1)

    const treeScope = fakeResponse()
    await route.handler(fakeRequest({
      url: `${STATS_PATH}?sessionId=alpha&sessionId=child&childId=child&fields=session`,
    }), treeScope.res)
    const treeBody = JSON.parse(treeScope.captured.body) as {
      total: { requests: number }
      children: Record<string, { total: { requests: number } }>
    }
    expect(treeBody.total.requests).toBe(3)
    expect(treeBody.children.child.total.requests).toBe(1)
  })
})

describe('isSameOriginFetch', () => {
  it('allows same-origin, none, and absent Sec-Fetch-Site', () => {
    expect(isSameOriginFetch(fakeRequest({ headers: { 'sec-fetch-site': 'same-origin' } }))).toBe(true)
    expect(isSameOriginFetch(fakeRequest({ headers: { 'sec-fetch-site': 'none' } }))).toBe(true)
    expect(isSameOriginFetch(fakeRequest({ headers: {} }))).toBe(true)
  })

  it('refuses cross-site and same-site values', () => {
    expect(isSameOriginFetch(fakeRequest({ headers: { 'sec-fetch-site': 'cross-site' } }))).toBe(false)
    expect(isSameOriginFetch(fakeRequest({ headers: { 'sec-fetch-site': 'same-site' } }))).toBe(false)
  })
})

describe('createMigrationRoute', () => {
  it('answers the live progress as JSON on GET', async () => {
    let status: { phase: 'copying' | 'cleaning'; done: number; total: number } | undefined
      = { phase: 'copying', done: 2, total: 5 }
    const route = createMigrationRoute(() => status)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest(), res)
    expect(captured.status).toBe(200)
    expect(captured.headers['content-type']).toBe('application/json; charset=utf-8')
    expect(captured.headers['cache-control']).toBe('no-store')
    expect(JSON.parse(captured.body)).toEqual({ phase: 'copying', done: 2, total: 5 })
    // The next poll reads the moved fact: same route, new answer, no rebuild.
    status = { phase: 'cleaning', done: 4, total: 5 }
    const second = fakeResponse()
    await route.handler(fakeRequest(), second.res)
    expect(JSON.parse(second.captured.body)).toEqual({ phase: 'cleaning', done: 4, total: 5 })
  })

  it('answers null when no migration runs', async () => {
    const route = createMigrationRoute(() => undefined)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest(), res)
    expect(captured.status).toBe(200)
    expect(captured.body).toBe('null')
  })

  it('rejects non-GET methods with 405', async () => {
    const route = createMigrationRoute(() => undefined)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ method: 'POST' }), res)
    expect(captured.status).toBe(405)
  })

  it('refuses cross-site browser fetches with 403', async () => {
    const route = createMigrationRoute(() => undefined)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ headers: { 'sec-fetch-site': 'cross-site' } }), res)
    expect(captured.status).toBe(403)
  })
})

describe('createDirectoryGuardRoute', () => {
  it('answers the judge verdict for the proposed path on GET', async () => {
    const judge = vi.fn((proposed: string | undefined) =>
      ({ blocked: proposed !== 'D:/running', interactingSessions: 2 }))
    const route = createDirectoryGuardRoute(judge)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ url: `${DIR_GUARD_PATH}?path=${encodeURIComponent('D:/elsewhere')}` }), res)
    expect(captured.status).toBe(200)
    expect(captured.headers['content-type']).toBe('application/json; charset=utf-8')
    expect(captured.headers['cache-control']).toBe('no-store')
    expect(JSON.parse(captured.body)).toEqual({ blocked: true, interactingSessions: 2 })
    expect(judge).toHaveBeenCalledWith('D:/elsewhere')
  })

  it('treats an absent or blank path as the clear-to-default gesture', async () => {
    const judge = vi.fn((proposed: string | undefined) => ({ blocked: proposed !== undefined, interactingSessions: 0 }))
    const route = createDirectoryGuardRoute(judge)
    for (const url of [DIR_GUARD_PATH, `${DIR_GUARD_PATH}?path=`]) {
      const { res, captured } = fakeResponse()
      await route.handler(fakeRequest({ url }), res)
      expect(JSON.parse(captured.body)).toEqual({ blocked: false, interactingSessions: 0 })
    }
    // Both the missing and the empty parameter mean "no stored path".
    expect(judge).toHaveBeenCalledTimes(2)
    expect(judge).toHaveBeenNthCalledWith(1, undefined)
    expect(judge).toHaveBeenNthCalledWith(2, undefined)
  })

  it('rejects non-GET methods with 405', async () => {
    const route = createDirectoryGuardRoute(() => ({ blocked: false, interactingSessions: 0 }))
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ method: 'POST' }), res)
    expect(captured.status).toBe(405)
  })

  it('refuses cross-site browser fetches with 403', async () => {
    const route = createDirectoryGuardRoute(() => ({ blocked: false, interactingSessions: 0 }))
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ headers: { 'sec-fetch-site': 'cross-site' } }), res)
    expect(captured.status).toBe(403)
  })
})

describe('createFullSyncRoute', () => {
  it('serves the live status as JSON on GET', async () => {
    let view = { status: 'running' as const, processed: 3, total: 10, added: 7, skipped: 0 }
    const route = createFullSyncRoute(() => view, () => ({ started: true }))
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ method: 'GET' }), res)
    expect(captured.status).toBe(200)
    expect(JSON.parse(captured.body)).toEqual(view)
  })

  it('returns 202 on POST when the trigger accepts', async () => {
    const route = createFullSyncRoute(
      () => ({ status: 'idle' as const }),
      () => ({ started: true }),
    )
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ method: 'POST' }), res)
    expect(captured.status).toBe(202)
    expect(JSON.parse(captured.body)).toEqual({ status: 'running' })
  })

  it('returns 409 on POST when the trigger refuses (already running)', async () => {
    const route = createFullSyncRoute(
      () => ({ status: 'running' as const, processed: 1, total: 5, added: 0, skipped: 0 }),
      () => ({ started: false, reason: 'already-running' as const }),
    )
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ method: 'POST' }), res)
    expect(captured.status).toBe(409)
    expect(JSON.parse(captured.body)).toEqual({ error: 'already-running' })
  })

  it('rejects non-GET/POST methods with 405', async () => {
    const route = createFullSyncRoute(
      () => ({ status: 'idle' as const }),
      () => ({ started: true }),
    )
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ method: 'PUT' }), res)
    expect(captured.status).toBe(405)
  })

  it('refuses cross-site browser fetches with 403 on both methods', async () => {
    const route = createFullSyncRoute(
      () => ({ status: 'idle' as const }),
      () => ({ started: true }),
    )
    const get = fakeResponse()
    await route.handler(fakeRequest({ method: 'GET', headers: { 'sec-fetch-site': 'cross-site' } }), get.res)
    expect(get.captured.status).toBe(403)
    const post = fakeResponse()
    await route.handler(fakeRequest({ method: 'POST', headers: { 'sec-fetch-site': 'cross-site' } }), post.res)
    expect(post.captured.status).toBe(403)
  })
})

describe('createStatsRoute relocation', () => {
  it('serves from whatever the directory thunk answers, without rebuilding', async () => {
    const first = await mkdtemp(join(tmpdir(), 'token-usage-reloc-a-'))
    const second = await mkdtemp(join(tmpdir(), 'token-usage-reloc-b-'))
    await writeFile(join(first, 'usage-2026-01-15.jsonl'), `${JSON.stringify(fixtureRecord(100))}\n`)
    await writeFile(join(second, 'usage-2026-01-16.jsonl'), `${JSON.stringify(fixtureRecord(200))}\n${JSON.stringify(fixtureRecord(300))}\n`)
    // The running directory flips mid-life, the way a settled relocation does.
    let dir = first
    const route = createStatsRoute(() => dir)
    const before = fakeResponse()
    await route.handler(fakeRequest(), before.res)
    expect(JSON.parse(before.captured.body).total.requests).toBe(1)
    dir = second
    const after = fakeResponse()
    await route.handler(fakeRequest(), after.res)
    expect(JSON.parse(after.captured.body).total.requests).toBe(2)
  })
})

describe('createPricingRoute', () => {
  it('serves the model-row overview on GET with the currency stamps', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-pricing-route-'))
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      version: 76,
      updatedAt: 1,
      currency: 'RMB',
      usdExchangeRate: 7.25,
      models: [{
        modelId: 'deepseek-chat',
        family: 'deepseek',
        aliasPatterns: ['^deepseek-v3$'],
        inputCostPerMillion: 2,
        outputCostPerMillion: 8,
        cacheReadCostPerMillion: 1,
        cacheCreationCostPerMillion: 4,
      }],
    }))
    const route = createPricingRoute(() => dir, { currency: () => 'USD' })
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest(), res)
    expect(captured.status).toBe(200)
    expect(captured.headers['content-type']).toBe('application/json; charset=utf-8')
    expect(captured.headers['cache-control']).toBe('no-store')
    const body = JSON.parse(captured.body) as {
      currency: string
      usdExchangeRate: number
      models: Array<{ modelId: string; family: string; aliasPatterns: string[]; rules: { base: Record<string, number> } }>
    }
    // The display stamps follow the region thunk; the wire rates stay RMB.
    expect(body.currency).toBe('USD')
    expect(body.usdExchangeRate).toBe(7.25)
    expect(body.models).toHaveLength(1)
    expect(body.models[0]).toMatchObject({ modelId: 'deepseek-chat', family: 'deepseek', aliasPatterns: ['^deepseek-v3$'] })
    expect(body.models[0]!.rules.base).toEqual({ inputPerMillion: 2, outputPerMillion: 8, cacheReadPerMillion: 1, cacheWritePerMillion: 4 })
  })

  it('rejects non-GET methods with 405', async () => {
    const route = createPricingRoute(() => '/')
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ method: 'POST' }), res)
    expect(captured.status).toBe(405)
  })

  it('refuses cross-site browser fetches with 403', async () => {
    const route = createPricingRoute(() => '/')
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ headers: { 'sec-fetch-site': 'cross-site' } }), res)
    expect(captured.status).toBe(403)
  })

  it('answers an absent mirror with an empty model list and the defaults', async () => {
    const dir = join(tmpdir(), `token-usage-pricing-absent-${Date.now()}`)
    const route = createPricingRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest(), res)
    expect(captured.status).toBe(200)
    // Without a currency thunk the display defaults to CNY and the rate to
    // the built-in 7 — the overview stays servable, just empty.
    expect(JSON.parse(captured.body)).toEqual({ models: [], costState: 'pricing-unavailable', pricingUnavailableReason: 'missing', currency: 'CNY', usdExchangeRate: 7 })
  })

  it('maps a read failure to a 500 error JSON', async () => {
    const route = createPricingRoute(() => { throw new Error('boom') })
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest(), res)
    expect(captured.status).toBe(500)
    expect(JSON.parse(captured.body)).toEqual({ error: 'boom' })
  })
})

describe('createPricingSyncRoute', () => {
  it('waits for the mirror write before reporting success', async () => {
    let finish!: (result: any) => void
    const sync = vi.fn(() => new Promise<any>(resolve => { finish = resolve }))
    const route = createPricingSyncRoute(sync)
    expect(route.path).toBe(PRICING_SYNC_PATH)
    const { res, captured } = fakeResponse()
    const request = route.handler(fakeRequest({ method: 'POST' }), res)
    expect(res.end).not.toHaveBeenCalled()
    const result = { version: 12, updatedAt: 1, models: 3, aliasPatterns: 1, usdExchangeRate: 7 }
    finish(result)
    await request
    expect(captured.status).toBe(200)
    expect(captured.headers['cache-control']).toBe('no-store')
    expect(JSON.parse(captured.body)).toEqual(result)
  })

  it.each([
    { method: 'GET', site: 'same-origin', status: 405 },
    { method: 'POST', site: 'cross-site', status: 403 },
  ])('rejects $method from $site without triggering a sync', async ({ method, site, status }) => {
    const sync = vi.fn()
    const { res, captured } = fakeResponse()
    await createPricingSyncRoute(sync).handler(fakeRequest({ method, headers: { 'sec-fetch-site': site } }), res)
    expect(captured.status).toBe(status)
    expect(sync).not.toHaveBeenCalled()
  })

  it.each([
    { error: new Error('upstream failed'), status: 502, code: 'sync-failed' },
    { error: new AssociationError('migration-in-progress'), status: 409, code: 'migration-in-progress' },
    { error: new AssociationError('pricing-source-changed'), status: 409, code: 'pricing-source-changed' },
  ])('reports $code without returning a success result', async ({ error, status, code }) => {
    const { res, captured } = fakeResponse()
    await createPricingSyncRoute(async () => { throw error }).handler(fakeRequest({ method: 'POST' }), res)
    expect(captured.status).toBe(status)
    expect(JSON.parse(captured.body)).toEqual({ error: code })
  })
})

describe('currencyOfRegion', () => {
  it('maps overseas to USD and everything else to CNY', () => {
    expect(currencyOfRegion('overseas')).toBe('USD')
    expect(currencyOfRegion('domestic')).toBe('CNY')
    expect(currencyOfRegion(undefined)).toBe('CNY')
  })
})

describe('plugin webServer wiring', () => {
  let ctx: Context | undefined
  let home: string
  const sessions: Array<{ id: string; events: unknown[] }> = []

  beforeEach(async () => {
    sessions.length = 0
    home = await mkdtemp(join(tmpdir(), 'token-usage-wire-'))
    vi.stubEnv('DSH_HOME', home)
  })

  afterEach(async () => {
    if (ctx !== undefined) {
      ctx.registry.delete(plugin)
      ctx = undefined
    }
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('manually refreshes the saved source during startup grace, coalesces clicks and preserves the old mirror on failure', async () => {
    const feed = (version: number) => JSON.stringify({ version, currency: 'RMB', models: [
      { modelId: 'm', inputCostPerMillion: version, outputCostPerMillion: 2 },
    ] })
    const fetch = vi.fn(async () => new Response(feed(1)))
    vi.stubGlobal('fetch', fetch)
    const next = new Context()
    let markStartupSyncLogged!: () => void
    const startupSyncLogged = new Promise<void>(resolve => { markStartupSyncLogged = resolve })
    const disposeExporter = next.logger.exporter({
      levels: { default: 3 },
      export(message) {
        if (message.type === 'info' && message.args.map(String).join(' ').includes('pricing sync (')) {
          markStartupSyncLogged()
        }
      },
    })
    try {
      await next.plugin(MockWebServer)
      await next.plugin(MockConnection)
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
      await next.plugin(plugin, { pricingRegion: 'overseas' })
      ctx = next
      const mirror = join(home, 'token-usage', 'pricing.ccsa.json')
      await vi.waitFor(async () => { expect(JSON.parse(await readFile(mirror, 'utf8')).version).toBe(1) }, { timeout: 5_000 })
      // Wait until the startup sync's post-write `.then(...)` and `.finally(() => pricingSyncs.delete(key))`
      // have both settled; otherwise a manual POST immediately after file rename can coalesce onto the
      // finishing startup task instead of issuing a fresh fetch.
      await startupSyncLogged
      await new Promise<void>(resolve => setImmediate(resolve))
      const route = (next.webServer as unknown as MockWebServer).routes.find(row => row.path === PRICING_SYNC_PATH)!
      expect(route).toBeDefined()
      let finish!: (response: Response) => void
      fetch.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve }))
      const before = fetch.mock.calls.length
      const first = fakeResponse(), second = fakeResponse()
      const requests = [route.handler(fakeRequest({ method: 'POST' }), first.res), route.handler(fakeRequest({ method: 'POST' }), second.res)]
      await vi.waitFor(() => { expect(fetch).toHaveBeenCalledTimes(before + 1) }, { timeout: 5_000 })
      expect(fetch).toHaveBeenLastCalledWith(DEFAULT_PRICING_URL_OVERSEAS, expect.anything())
      finish(new Response(feed(2)))
      await Promise.all(requests)
      expect(first.captured.status).toBe(200)
      expect(second.captured.body).toBe(first.captured.body)
      expect(JSON.parse(await readFile(mirror, 'utf8')).version).toBe(2)
      // Primary mirror (overseas) 503 automatically falls back to domestic mirror and succeeds.
      fetch.mockImplementationOnce(async () => new Response('offline', { status: 503 }))
        .mockImplementationOnce(async () => new Response(feed(3)))
      const recovered = fakeResponse()
      await route.handler(fakeRequest({ method: 'POST' }), recovered.res)
      expect(recovered.captured.status).toBe(200)
      expect(JSON.parse(await readFile(mirror, 'utf8')).version).toBe(3)
      // When both primary and fallback mirrors fail, return 502 and preserve the old mirror.
      fetch.mockImplementationOnce(async () => new Response('offline', { status: 503 }))
        .mockImplementationOnce(async () => new Response('offline', { status: 503 }))
      const failed = fakeResponse()
      await route.handler(fakeRequest({ method: 'POST' }), failed.res)
      expect(failed.captured.status).toBe(502)
      expect(JSON.parse(await readFile(mirror, 'utf8')).version).toBe(3)
    } finally {
      disposeExporter()
    }
  })

  it('registers the stats route when a webServer exists and serves live rows', async () => {
    const next = new Context()
    await next.plugin(MockWebServer)
    await next.plugin(MockConnection)
    await next.plugin(class extends Service {
      constructor(context: Context) { super(context, 'sessions') }
      list(): Array<{ id: string; snapshotEvents(): unknown[] }> {
        return sessions.map(session => ({ id: session.id, snapshotEvents: () => session.events }))
      }
    })
    await next.plugin(class extends Service {
      constructor(context: Context) { super(context, 'sessionPersistence') }
      async list(): Promise<Array<{ header: { id: string } }>> { return sessions.map(session => ({ header: { id: session.id } })) }
      async open(id: string): Promise<{ read(): Promise<{ events: unknown[] }>; close(): Promise<void> }> {
        const session = sessions.find(candidate => candidate.id === id)
        if (session === undefined) throw new Error(`missing session ${id}`)
        return {
          read: () => Promise.resolve({ events: session.events }),
          close: () => Promise.resolve(),
        }
      }
    })
    await next.plugin(class extends Service {
      constructor(context: Context) { super(context, 'commands') }
      register(): () => void { return () => {} }
    })
    await next.plugin(plugin, {})
    ctx = next

    // ctx.inject runs the callback in a child fiber; wait for it to activate.
    const routes = (next.webServer as unknown as MockWebServer).routes
    const routeDeadline = Date.now() + 5_000
    let route: WebRoute | undefined
    while (Date.now() < routeDeadline) {
      route = routes.find(candidate => candidate.path === STATS_PATH)
      if (route !== undefined) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    expect(route).toBeDefined()
    expect(route!.kind).toBe('exact')
    // The relocation progress route registers alongside the stats route.
    expect(routes.some(candidate => candidate.path === MIGRATION_PATH && candidate.kind === 'exact')).toBe(true)
    // The pricing-overview route registers alongside too.
    expect(routes.some(candidate => candidate.path === PRICING_PATH && candidate.kind === 'exact')).toBe(true)
    expect(routes.some(candidate => candidate.path === ASSOCIATIONS_PATH && candidate.kind === 'exact')).toBe(true)
    expect(routes.some(candidate => candidate.path === PRICING_SYNC_PATH && candidate.kind === 'exact')).toBe(true)

    // The directory-guard route registers too and answers the live verdict:
    // no session is mid-conversation here, so a proposed move is not blocked.
    const guardRoute = routes.find(candidate => candidate.path === DIR_GUARD_PATH)
    expect(guardRoute).toBeDefined()
    const guardAnswer = fakeResponse()
    await guardRoute!.handler(fakeRequest({ url: `${DIR_GUARD_PATH}?path=${encodeURIComponent('D:/elsewhere')}` }), guardAnswer.res)
    expect(guardAnswer.captured.status).toBe(200)
    expect(JSON.parse(guardAnswer.captured.body)).toEqual({ blocked: false, interactingSessions: 0 })

    // A live hook row is served by the route.
    next.emit('session/event', { id: 's1' }, messageEvent({ messageId: 'm1' }))
    const deadline = Date.now() + 5_000
    let body = ''
    while (Date.now() < deadline) {
      const { res, captured } = fakeResponse()
      await route!.handler(fakeRequest(), res)
      body = captured.body
      if (JSON.parse(body).total.requests > 0) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    expect(JSON.parse(body).total.requests).toBe(1)
    expect(JSON.parse(body).recent[0]).toMatchObject({ requestId: 'm1', model: 'deepseek-chat' })
  })

  it('wires effectiveExcludedCostProviders into stats route, export route, and agent tool with live volatile updates', async () => {
    const fetch = vi.fn(async () => new Response('', { status: 404 }))
    vi.stubGlobal('fetch', fetch)

    class MockTools extends Service {
      readonly definitions = new Map<string, ToolDefinition>()
      constructor(context: Context) { super(context, 'tools') }
      register(def: ToolDefinition): () => void {
        this.definitions.set(def.name, def)
        return () => { this.definitions.delete(def.name) }
      }
    }

    const next = new Context()
    await next.plugin(MockWebServer)
    await next.plugin(MockConnection)
    await next.plugin(MockTools)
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

    const dataDir = join(home, 'token-usage')
    const { day } = localDayAndMonthKeys(Date.now())
    const [y, m, d] = day.split('-').map(Number) as [number, number, number]
    const timeMs = new Date(y, m - 1, d, 12, 0, 0, 0).getTime()

    await mkdir(dataDir, { recursive: true })
    await writeFile(join(dataDir, 'pricing.ccsa.json'), JSON.stringify({
      version: 1,
      updatedAt: 1,
      currency: 'RMB',
      models: [{ modelId: 'deepseek-chat', inputCostPerMillion: 2, outputCostPerMillion: 8 }],
    }))
    await writeFile(join(dataDir, `usage-${day}.jsonl`), [
      JSON.stringify({ requestId: 'r1', sessionId: 's1', time: timeMs, model: 'deepseek-chat', provider: 'sub-plan', usage: { inputTokens: 1_000_000, outputTokens: 0 } }),
      JSON.stringify({ requestId: 'r2', sessionId: 's1', time: timeMs + 1000, model: 'deepseek-chat', provider: 'payg-api', usage: { inputTokens: 1_000_000, outputTokens: 0 } }),
    ].join('\n') + '\n')

    await next.plugin(plugin, {
      agentToolEnabled: true,
      excludedCostProviders: ['sub-plan'],
    })
    ctx = next

    const routes = (next.webServer as unknown as MockWebServer).routes
    await vi.waitFor(() => {
      expect(routes.find(r => r.path === STATS_PATH)).toBeDefined()
      expect(routes.find(r => r.path === EXPORT_PATH)).toBeDefined()
    }, { timeout: 5_000 })
    const statsRoute = routes.find(r => r.path === STATS_PATH)!
    const exportRoute = routes.find(r => r.path === EXPORT_PATH)!
    const tool = (next.get('tools') as unknown as MockTools).definitions.get(TOKEN_USAGE_STATS_TOOL_NAME)!
    expect(tool).toBeDefined()

    const execCtx: ToolRunContext = {
      callId: 'c1' as ToolRunContext['callId'],
      rootCallId: 'c1' as ToolRunContext['rootCallId'],
      name: TOKEN_USAGE_STATS_TOOL_NAME,
      arguments: {},
      token: Symbol('tok') as ToolRunContext['token'],
      signal: new AbortController().signal,
      deferContext: () => {},
      concludeTurn: () => {},
    }

    // 1. Initial config excludes sub-plan across all 3 consumers
    const s1 = fakeResponse()
    await statsRoute.handler(fakeRequest({ url: STATS_PATH }), s1.res)
    expect(JSON.parse(s1.captured.body)).toMatchObject({ totalCost: 2, excludedCost: 2, excludedProviderCount: 1 })

    const e1 = fakeResponse()
    await exportRoute.handler(fakeRequest({ url: `${EXPORT_PATH}?kind=provider&lang=en` }), e1.res)
    expect(e1.captured.body).toContain('sub-plan,sub-plan,1,0,1000000,1000000,0,0,0,0.0,Not included,0.0000')

    const t1 = await tool.execute({ range: 'all', groupBy: 'provider' }, execCtx) as Record<string, unknown>
    expect(t1).toMatchObject({ excludedProviders: ['sub-plan'], totals: { cost: 2, excludedCost: 2 } })

    // 2. Live volatile update clears excludedCostProviders -> all 3 consumers immediately restore full cost
    const runtime = next.registry.get(plugin) as { fibers?: Iterable<{ config?: plugin.Config }> } | undefined
    const fiber = runtime?.fibers ? Array.from(runtime.fibers)[0] : undefined
    if (fiber) fiber.config = { ...fiber.config, excludedCostProviders: [] }
    next.emit('loader/volatile-update', [['excludedCostProviders']])

    const s2 = fakeResponse()
    await statsRoute.handler(fakeRequest({ url: STATS_PATH }), s2.res)
    expect(JSON.parse(s2.captured.body).totalCost).toBe(4)

    const e2 = fakeResponse()
    await exportRoute.handler(fakeRequest({ url: `${EXPORT_PATH}?kind=provider&lang=en` }), e2.res)
    expect(e2.captured.body).toContain('sub-plan,sub-plan,1,0,1000000,1000000,0,0,0,0.0,Included,2.0000')

    const t2 = await tool.execute({ range: 'all' }, execCtx) as Record<string, unknown>
    expect(t2.totals).toMatchObject({ cost: 4 })
    expect('excludedProviders' in t2).toBe(false)
  })
})

describe('createStatsRoute session table', () => {
  it('serves complete projects before the session top-N cut, respecting day and model filters', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-projects-'))
    const records = Array.from({ length: SESSION_ROW_LIMIT + 1 }, (_, i) => ({
      ...dayRecord(1, 'deepseek-chat'), requestId: `root-${i}`, sessionId: `root-${i}`,
      time: dayRecord(1, 'deepseek-chat').time + i,
      usage: { inputTokens: i === SESSION_ROW_LIMIT ? 1 : 10, outputTokens: 0 },
    }))
    // The oldest and cheapest root must fall outside the bounded session
    // list, but its project (including its child) must remain complete.
    records[SESSION_ROW_LIMIT]!.time -= 10_000
    const child = { ...records[SESSION_ROW_LIMIT]!, requestId: 'child', sessionId: 'child' }
    await writeFile(join(dir, 'usage-2026-01-11.jsonl'), [...records, child, dayRecord(1, 'other-model')].map(row => JSON.stringify(row)).join('\n') + '\n')
    await writeFile(join(dir, 'usage-2026-01-12.jsonl'), JSON.stringify(dayRecord(2, 'deepseek-chat')) + '\n')
    await writeFile(join(dir, 'sessions.json'), JSON.stringify({
      ...Object.fromEntries(records.map((row, i) => [row.sessionId, { cwd: i === SESSION_ROW_LIMIT ? '/work/omitted' : '/work/main' }])),
      child: { cwd: '/work/child', origin: 'subagent', parentSession: `root-${SESSION_ROW_LIMIT}` },
    }))
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({ currency: 'RMB', models: [
      { modelId: 'deepseek-chat', inputCostPerMillion: 1_000_000, outputCostPerMillion: 0 },
    ] }))
    const { res, captured } = fakeResponse()
    await createStatsRoute(() => dir).handler(fakeRequest({ url: `${STATS_PATH}?from=2026-01-11&to=2026-01-11&model=deepseek-chat` }), res)
    expect(captured.status).toBe(200)
    const body = JSON.parse(captured.body) as { sessionRows: SessionUsageRow[]; projectRows: ProjectUsageRow[] }
    expect(body.sessionRows).toHaveLength(SESSION_ROW_LIMIT)
    expect(body.sessionRows.some(row => row.sessionId === `root-${SESSION_ROW_LIMIT}`)).toBe(false)
    expect(body.projectRows.map(row => row.name)).toEqual(['main', 'omitted'])
    expect(body.projectRows[0]).toMatchObject({ sessionCount: SESSION_ROW_LIMIT, cost: 10 * SESSION_ROW_LIMIT })
    expect(body.projectRows[1]).toMatchObject({ sessionCount: 1, cost: 2, totals: { requests: 2, inputTokens: 2 } })
  })

  it('serves folded, cost-sorted session rows with metadata attached', async () => {
    const dir = await sessionDataDir()
    await writeFile(join(dir, 'sessions.json'), JSON.stringify({
      alpha: { title: 'Alpha root', cwd: '/work/app' },
      child: { title: 'Child task', cwd: '/work/app', origin: 'subagent', parentSession: 'alpha' },
    }))
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest(), res)
    expect(captured.status).toBe(200)
    const body = JSON.parse(captured.body) as {
      sessionRows: Array<{ sessionId: string; title?: string; cwd?: string; childCount?: number; totals: { requests: number } }>
      bySession?: unknown
    }
    // Default: alpha absorbs child, ranks first by cost.
    expect(body.sessionRows).toHaveLength(1)
    const row = body.sessionRows[0]!
    expect(row.sessionId).toBe('alpha')
    expect(row.title).toBe('Alpha root')
    expect(row.cwd).toBe('/work/app')
    expect(row.childCount).toBe(1)
    expect(row.totals.requests).toBe(3)
    // The granular cells stay behind the route.
    expect(body.bySession).toBeUndefined()
  })

  it('ignores a stale sessionScope query parameter (the fold is unconditional)', async () => {
    const dir = await sessionDataDir()
    await writeFile(join(dir, 'sessions.json'), JSON.stringify({
      alpha: { title: 'Alpha root', cwd: '/work/app' },
      child: { title: 'Child task', cwd: '/work/app', origin: 'subagent', parentSession: 'alpha' },
    }))
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ url: `${STATS_PATH}?sessionScope=flat` }), res)
    const body = JSON.parse(captured.body) as { sessionRows: Array<{ sessionId: string; childCount?: number }> }
    // The fold no longer takes a query dimension: rows always fold over
    // subagent subtrees, so the stale parameter changes nothing.
    expect(body.sessionRows).toHaveLength(1)
    expect(body.sessionRows[0]!.sessionId).toBe('alpha')
    expect(body.sessionRows[0]!.childCount).toBe(1)
  })

  it('falls back to short identities when the index is missing', async () => {
    const dir = await sessionDataDir()
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ url: `${STATS_PATH}?sessionScope=flat` }), res)
    expect(captured.status).toBe(200)
    const body = JSON.parse(captured.body) as { sessionRows: Array<{ sessionId: string; title?: string; cwd?: string }> }
    // No sessions.json: rows still reconcile, identity fields simply omit.
    expect(body.sessionRows).toHaveLength(2)
    for (const row of body.sessionRows) {
      expect(row.title).toBeUndefined()
      expect(row.cwd).toBeUndefined()
    }
  })

  it('expands a root + scope range rule into ids and child groups server-side', async () => {
    const dir = await scopeDataDir()
    const route = createStatsRoute(() => dir)
    const query = async (search: string) => {
      const { res, captured } = fakeResponse()
      await route.handler(fakeRequest({ url: STATS_PATH + search }), res)
      expect(captured.status).toBe(200)
      return JSON.parse(captured.body)
    }
    const tree = await query('?root=alpha&scope=subtree&fields=session')
    expect(tree.total.requests).toBe(3)
    expect(tree.sessionIds).toEqual(['alpha', 'child', 'grandchild'])
    expect(Object.keys(tree.children)).toEqual(['child'])
    // The direct child's row folds in its own grandchild.
    expect(tree.children.child.total.requests).toBe(2)
    // TTFT / throughput come from the two timed records in the group, not
    // from a runtime session mirror projection.
    expect(tree.children.child.timing).toEqual({
      ttftMs: 300, ttftSteps: 2, decodeMs: 1_000, decodeTokens: 10,
    })
    // Scope-wide weighted timing rides `fields=session` as well (covering the root + subtree).
    expect(tree.timing).toEqual({
      ttftMs: 300, ttftSteps: 2, decodeMs: 1_000, decodeTokens: 10,
    })
    // `self` keeps the header to the root, but the subagent table still
    // lists direct children (each with its own records only).
    const self = await query('?root=alpha&fields=session')
    expect(self.total.requests).toBe(1)
    expect(self.sessionIds).toEqual(['alpha'])
    expect(self.children.child.total.requests).toBe(1)
    expect(self.children.child.timing).toEqual({
      ttftMs: 100, ttftSteps: 1, decodeMs: 400, decodeTokens: 5,
    })
    // `fields=chip` omits top-level `timing` so chip polling stays slim.
    const chip = await query('?root=alpha&scope=subtree&fields=chip')
    expect(chip.timing).toBeUndefined()
  })

  it('keeps the request size constant for a subtree of hundreds of sessions', async () => {
    const dir = await scopeDataDir()
    const meta = JSON.parse(await readFile(join(dir, 'sessions.json'), 'utf8')) as Record<string, unknown>
    for (let i = 0; i < 200; i += 1) meta[`child-${i}`] = { parentSession: 'alpha', origin: 'subagent' }
    await writeFile(join(dir, 'sessions.json'), JSON.stringify(meta))
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    const url = `${STATS_PATH}?root=alpha&scope=subtree&fields=session`
    // This is the whole point: 200+ subagents used to produce a ~17 KiB
    // request line and HTTP 431; the rule stays under 80 characters.
    expect(url.length).toBeLessThan(80)
    await route.handler(fakeRequest({ url }), res)
    expect(captured.status).toBe(200)
    const body = JSON.parse(captured.body)
    expect(body.sessionIds).toHaveLength(203)
    expect(Object.keys(body.children)).toHaveLength(201)
    // Only three sessions own records; the extra children contribute rows,
    // not phantom usage.
    expect(body.total.requests).toBe(3)
  })

  it('degrades a root with no known lineage to the root alone instead of erroring', async () => {
    const dir = await scopeDataDir()
    await unlink(join(dir, 'sessions.json'))
    const route = createStatsRoute(() => dir)
    const { res, captured } = fakeResponse()
    await route.handler(fakeRequest({ url: `${STATS_PATH}?root=alpha&scope=subtree&fields=session` }), res)
    expect(captured.status).toBe(200)
    const body = JSON.parse(captured.body)
    expect(body.sessionIds).toEqual(['alpha'])
    expect(body.total.requests).toBe(1)
    expect(body.children).toBeUndefined()
    // No index at all: an empty roster with no team-mode statement, never
    // an error and never an absent block on a `session` read.
    expect(body.subagents).toEqual({ children: [] })
  })

  it('states the subagent identity roster on fields=session reads, and only there', async () => {
    const dir = await scopeDataDir()
    await writeFile(join(dir, 'sessions.json'), JSON.stringify({
      alpha: { title: 'Parent', teamMode: true },
      child: { parentSession: 'alpha', origin: 'subagent', subagentName: 'researcher', subagentLabel: 'Research pricing', subagentMode: 'continuable' },
      grandchild: { parentSession: 'child', origin: 'subagent', subagentName: 'checker', subagentLabel: 'Check' },
      outsider: { parentSession: 'elsewhere', origin: 'subagent' },
      'ext-1': { parentSession: 'alpha', subagentName: 'codex-helper', subagentLabel: 'Codex migration', subagentMode: 'external' },
    }))
    const route = createStatsRoute(() => dir)
    interface Body {
      subagents?: unknown
      sessionIds?: string[]
      children?: Record<string, unknown>
    }
    const query = async (search: string): Promise<Body> => {
      const { res, captured } = fakeResponse()
      await route.handler(fakeRequest({ url: STATS_PATH + search }), res)
      expect(captured.status).toBe(200)
      return JSON.parse(captured.body) as Body
    }
    const session = await query('?root=alpha&scope=subtree&fields=session')
    expect(session.subagents).toEqual({
      teamMode: true,
      children: [
        { id: 'child', name: 'researcher', label: 'Research pricing', mode: 'continuable' },
        { id: 'ext-1', name: 'codex-helper', label: 'Codex migration', mode: 'external' },
      ],
    })
    // The roster states identity only: the external child owns no session,
    // so it joins neither the aggregated range nor the figure groups.
    expect(session.sessionIds).toEqual(['alpha', 'child', 'grandchild'])
    expect(Object.keys(session.children)).toEqual(['child'])
    // Drilled into the child, the block still reads the ROOT's team mode
    // and lists that child's own direct children.
    const drilled = await query('?root=child&fields=session')
    expect(drilled.subagents).toEqual({
      teamMode: true,
      children: [{ id: 'grandchild', name: 'checker', label: 'Check' }],
    })
    // The chip, the session-scoped full read, the whole-log read and the
    // legacy explicit-id form never render the subagent table's names.
    for (const search of [
      '?root=alpha&scope=subtree&fields=chip',
      '?root=alpha&scope=subtree&fields=full',
      '',
      '?sessionId=alpha&sessionId=child&childId=child&fields=session',
    ]) {
      expect((await query(search)).subagents).toBeUndefined()
    }
  })

  it('ships active peakSchedule on chip and session reads for peak-priced models (ignoring bypass aux models) and omits it for flat models', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-route-peak-schedule-'))
    const feed = {
      version: 150,
      updatedAt: 1,
      currency: 'RMB',
      models: [
        {
          modelId: 'deepseek-v4-flash',
          inputCostPerMillion: 1,
          outputCostPerMillion: 4,
          dailySlots: [{
            label: '工作日高峰时段',
            windows: [{ startMinute: 540, endMinute: 720 }, { startMinute: 840, endMinute: 1080 }],
            daysOfWeek: [1, 2, 3, 4, 5],
            inputCostPerMillion: 2,
            outputCostPerMillion: 8,
          }],
        },
        {
          modelId: 'flat-aux',
          inputCostPerMillion: 0.5,
          outputCostPerMillion: 1,
        },
      ],
    }
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify(feed))
    const peakTime = Date.UTC(2026, 0, 15, 9, 0) // Beijing Thu 17:00
    const auxTime = peakTime + 1_000
    const records: UsageRecord[] = [
      {
        requestId: 'r-main',
        sessionId: 'sess-peak',
        time: peakTime,
        model: 'deepseek-v4-flash',
        usage: { inputTokens: 1_000_000, outputTokens: 0 },
      },
      // A newer bypass aux call on a flat model must NOT shadow the conversation's main peak model.
      {
        requestId: 'r-aux',
        sessionId: 'sess-peak',
        kind: 'aux',
        auxKind: 'session-title',
        time: auxTime,
        model: 'flat-aux',
        usage: { inputTokens: 100, outputTokens: 20 },
      },
      {
        requestId: 'r-flat',
        sessionId: 'sess-flat',
        time: peakTime,
        model: 'flat-aux',
        usage: { inputTokens: 1000, outputTokens: 100 },
      },
    ]
    await writeFile(join(dir, 'usage-2026-01-15.jsonl'), `${records.map(r => JSON.stringify(r)).join('\n')}\n`)

    const route = createStatsRoute(() => dir)
    const get = async (url: string): Promise<Record<string, unknown>> => {
      const { res, captured } = fakeResponse()
      await route.handler(fakeRequest({ url }), res)
      expect(captured.status).toBe(200)
      return JSON.parse(captured.body) as Record<string, unknown>
    }

    const chipPeak = await get(`${STATS_PATH}?root=sess-peak&fields=chip`)
    expect(chipPeak.peakSchedule).toMatchObject({
      model: 'deepseek-v4-flash',
      base: { inputPerMillion: 1, outputPerMillion: 4 },
    })
    expect((chipPeak.peakSchedule as { slots: unknown[] }).slots).toHaveLength(1)

    const sessionPeak = await get(`${STATS_PATH}?root=sess-peak&fields=session`)
    expect(sessionPeak.peakSchedule).toMatchObject({ model: 'deepseek-v4-flash' })
    const seq = sessionPeak.mainRequestSequence as Array<{ peak?: true; peakCost?: number }>
    expect(seq[0]?.peak).toBe(true)
    expect(seq[0]?.peakCost).toBeCloseTo(2, 12)
    const details = sessionPeak.requestDetails as { items: Array<{ id: string; peak?: true; peakMultiplier?: number }> }
    const mainDetail = details.items.find(i => i.id === 'r-main')
    expect(mainDetail?.peak).toBe(true)
    expect(mainDetail?.peakMultiplier).toBe(2)

    const chipFlat = await get(`${STATS_PATH}?root=sess-flat&fields=chip`)
    expect(chipFlat.peakSchedule).toBeUndefined()
  })

  it('ships bucketCosts and per-point bucket costs on fields=session, omits bucketCosts on chip, and omits buckets when pricing is unavailable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-bucket-costs-'))
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      version: 1,
      updatedAt: 1,
      currency: 'RMB',
      models: [{
        modelId: 'deepseek-chat',
        inputCostPerMillion: 2,
        outputCostPerMillion: 8,
        cacheReadCostPerMillion: 0.5,
        cacheCreationCostPerMillion: 1,
      }],
    }))
    const t0 = new Date(2026, 0, 15, 10, 0).getTime()
    const tAux = t0 + 2_000
    const records: UsageRecord[] = [
      {
        requestId: 'main-1',
        sessionId: 'sess-bucket',
        time: t0,
        model: 'deepseek-chat',
        usage: { inputTokens: 500_000, outputTokens: 250_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 100_000 },
      },
      {
        requestId: 'aux-1',
        sessionId: 'sess-bucket',
        kind: 'aux',
        auxKind: 'session-title',
        time: tAux,
        model: 'deepseek-chat',
        usage: { inputTokens: 100_000, outputTokens: 50_000 },
      },
      {
        requestId: 'unpriced-1',
        sessionId: 'sess-unpriced',
        time: t0,
        model: 'mystery-model',
        usage: { inputTokens: 100_000, outputTokens: 50_000 },
      },
    ]
    await writeFile(join(dir, 'usage-2026-01-15.jsonl'), `${records.map(r => JSON.stringify(r)).join('\n')}\n`)

    const route = createStatsRoute(() => dir)
    const get = async (url: string): Promise<Record<string, unknown>> => {
      const { res, captured } = fakeResponse()
      await route.handler(fakeRequest({ url }), res)
      expect(captured.status).toBe(200)
      return JSON.parse(captured.body) as Record<string, unknown>
    }

    const chip = await get(`${STATS_PATH}?root=sess-bucket&fields=chip`)
    expect('bucketCosts' in chip).toBe(false)

    const session = await get(`${STATS_PATH}?root=sess-bucket&fields=session`)
    expect(session.bucketCosts).toEqual({
      inputCost: 1.2,
      outputCost: 2.4,
      cacheReadCost: 0.5,
      cacheWriteCost: 0.1,
    })
    expect((session.byDay as Array<Record<string, unknown>>)[0]).toMatchObject({
      inputCost: 1.2,
      outputCost: 2.4,
      cacheReadCost: 0.5,
      cacheWriteCost: 0.1,
    })
    expect((session.requestSeries as Array<Record<string, unknown>>)[0]).toMatchObject({
      inputCost: 1.2,
      outputCost: 2.4,
      cacheReadCost: 0.5,
      cacheWriteCost: 0.1,
    })
    expect((session.requestSequence as Array<Record<string, unknown>>)[0]).toMatchObject({
      inputCost: 1,
      outputCost: 2,
      cacheReadCost: 0.5,
      cacheWriteCost: 0.1,
    })
    expect((session.mainRequestSeries as Array<Record<string, unknown>>)[0]).toMatchObject({
      inputCost: 1,
      outputCost: 2,
      cacheReadCost: 0.5,
      cacheWriteCost: 0.1,
    })
    expect((session.mainRequestSequence as Array<Record<string, unknown>>)[0]).toMatchObject({
      inputCost: 1,
      outputCost: 2,
      cacheReadCost: 0.5,
      cacheWriteCost: 0.1,
    })

    const unpricedSession = await get(`${STATS_PATH}?root=sess-unpriced&fields=session`)
    expect(unpricedSession.bucketCosts).toEqual({
      inputCost: 0,
      outputCost: 0,
      cacheReadCost: 0,
      cacheWriteCost: 0,
    })

    await unlink(join(dir, 'pricing.ccsa.json'))
    const unavailable = await get(`${STATS_PATH}?root=sess-bucket&fields=session`)
    expect(unavailable.costState).toBe('pricing-unavailable')
    expect('bucketCosts' in unavailable).toBe(false)
    expect('inputCost' in ((unavailable.requestSeries as Array<Record<string, unknown>>)[0] ?? {})).toBe(false)
  })

  it('includes filtered activity insights on whole-scope responses and omits them on session/chip reads', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-route-activity-'))
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      version: 1,
      updatedAt: 1,
      currency: 'RMB',
      models: [
        {
          modelId: 'deepseek-v4-flash',
          aliasPatterns: ['^v4-peak$'],
          inputCostPerMillion: 1,
          outputCostPerMillion: 2,
          dailySlots: [{
            windows: [{ startMinute: 540, endMinute: 720 }], // UTC+8 09:00-12:00
            daysOfWeek: [1, 2, 3, 4, 5],
            inputCostPerMillion: 2,
            outputCostPerMillion: 4,
          }],
        },
        {
          modelId: 'deepseek-chat',
          inputCostPerMillion: 1,
          outputCostPerMillion: 2,
        },
      ],
    }))
    await writeFile(join(dir, 'sessions.json'), JSON.stringify({
      'root-a': { cwd: '/work/proj-a' },
      'sub-a': { cwd: '/work/proj-a', origin: 'subagent', parentSession: 'root-a' },
      'root-b': { cwd: '/work/proj-b' },
    }))
    const day1PeakMs = Date.UTC(2026, 0, 15, 2, 30) // UTC+8 Thu 10:30
    const day2OffMs = Date.UTC(2026, 0, 16, 13, 30) // UTC+8 Fri 21:30
    const recordsDay1: UsageRecord[] = [
      {
        requestId: 'r-1',
        sessionId: 'root-a',
        time: day1PeakMs,
        model: 'v4-peak',
        usage: { inputTokens: 100, outputTokens: 50 },
      },
      {
        requestId: 'r-2',
        sessionId: 'sub-a',
        time: day1PeakMs + 60_000,
        model: 'deepseek-chat',
        usage: { inputTokens: 200, outputTokens: 50 },
      },
      {
        requestId: 'r-aux',
        sessionId: 'root-a',
        kind: 'aux',
        auxKind: 'session-title',
        time: day1PeakMs + 120_000,
        model: 'deepseek-chat',
        usage: { inputTokens: 50, outputTokens: 10 },
      },
    ]
    const recordsDay2: UsageRecord[] = [
      {
        requestId: 'r-3',
        sessionId: 'root-b',
        time: day2OffMs,
        model: 'deepseek-v4-flash',
        usage: { inputTokens: 300, outputTokens: 100 },
      },
    ]
    await writeFile(join(dir, 'usage-2026-01-15.jsonl'), `${recordsDay1.map(r => JSON.stringify(r)).join('\n')}\n`)
    await writeFile(join(dir, 'usage-2026-01-16.jsonl'), `${recordsDay2.map(r => JSON.stringify(r)).join('\n')}\n`)

    const route = createStatsRoute(() => dir)
    const get = async (url: string): Promise<Record<string, unknown>> => {
      const { res, captured } = fakeResponse()
      await route.handler(fakeRequest({ url }), res)
      expect(captured.status).toBe(200)
      return JSON.parse(captured.body) as Record<string, unknown>
    }

    const whole = await get(STATS_PATH)
    expect(whole.scope).toBe('whole')
    const wholeActivity = whole.activity as ActivityInsights | undefined
    expect(wholeActivity).toBeDefined()
    expect(wholeActivity!.totalRequests).toBe(3)
    expect(wholeActivity!.activeDays).toBe(2)
    expect(wholeActivity!.hours).toHaveLength(24)
    expect(wholeActivity!.streak).toMatchObject({ longest: 2, totalActiveDays: 2 })
    expect(wholeActivity!.peakSplit).toEqual({ peakRequests: 1, offPeakRequests: 1 })
    expect(wholeActivity!.delegation).toEqual({ mainRequests: 2, subagentRequests: 1 })
    expect(wholeActivity!.topModel).toEqual({ model: 'deepseek-v4-flash', requests: 2, share: 2 / 3 })
    expect(wholeActivity!.peakScheduleHours.length).toBeGreaterThan(0)

    // Date + project + model filters narrow activity metrics while keeping global streak
    const byProject = await get(`${STATS_PATH}?project=proj-a`)
    const projActivity = byProject.activity as ActivityInsights
    expect(projActivity.totalRequests).toBe(2)
    expect(projActivity.activeDays).toBe(1)
    expect(projActivity.delegation).toEqual({ mainRequests: 1, subagentRequests: 1 })
    expect(projActivity.streak).toMatchObject({ longest: 2, totalActiveDays: 2 })

    const byDateAndModel = await get(`${STATS_PATH}?from=2026-01-16&to=2026-01-16&model=v4-peak`)
    const filteredActivity = byDateAndModel.activity as ActivityInsights
    expect(filteredActivity.totalRequests).toBe(1)
    expect(filteredActivity.peakSplit).toEqual({ peakRequests: 0, offPeakRequests: 1 })
    expect(filteredActivity.topModel).toEqual({ model: 'deepseek-v4-flash', requests: 1, share: 1 })
    expect(filteredActivity.streak).toMatchObject({ longest: 2, totalActiveDays: 2 })

    // Session & chip paths must omit activity
    const sessionPayload = await get(`${STATS_PATH}?root=root-a&scope=subtree&fields=session`)
    expect('activity' in sessionPayload).toBe(false)
    const chipPayload = await get(`${STATS_PATH}?root=root-a&scope=subtree&fields=chip`)
    expect('activity' in chipPayload).toBe(false)
  })

  it('applies excludedCostProviders across whole/session/chip/full/children/budget/requestDetails/series/peakSchedule without affecting activity or contextHealth, and serves fields=providers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-route-excl-'))
    const nowMs = Date.now()
    const { day: today } = localDayAndMonthKeys(nowMs)
    const [y, m, d] = today.split('-').map(Number) as [number, number, number]
    const todayNoon = new Date(y, m - 1, d, 12, 0, 0, 0).getTime()
    const todayPeak = Date.UTC(y, m - 1, d, 7, 0, 0) // 15:00 UTC+8
    // Keep all records inside the same local day `today` so budget daily window matches deterministically.
    const tBase = Math.abs(todayPeak - todayNoon) < 43_200_000 ? todayPeak : todayNoon

    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      version: 1,
      updatedAt: 1,
      currency: 'RMB',
      usdExchangeRate: 8,
      models: [
        {
          modelId: 'deepseek-v4-flash',
          inputCostPerMillion: 1,
          outputCostPerMillion: 4,
          dailySlots: [{
            label: 'peak',
            windows: [{ startMinute: 0, endMinute: 1440 }],
            inputCostPerMillion: 2,
            outputCostPerMillion: 8,
          }],
        },
        {
          modelId: 'sub-only-peak',
          inputCostPerMillion: 2,
          outputCostPerMillion: 8,
          dailySlots: [{
            label: 'peak',
            windows: [{ startMinute: 0, endMinute: 1440 }],
            inputCostPerMillion: 4,
            outputCostPerMillion: 16,
          }],
        },
      ],
    }))

    await writeFile(join(dir, 'sessions.json'), JSON.stringify({
      'root-mix': {
        title: 'Mixed Session',
        cwd: 'D:/Code/proj-mix',
        contextHealth: {
          peakContextTokens: 50_000,
          avoidableWaste: 1.5,
          prefixRetention: 0.7,
          staleDragCost: 0.8,
          effectivePressure: 0.5,
          healthLevel: 'warn',
          currency: 'CNY',
          pricingReliable: true,
        },
      },
      'child-sub': {
        parentSession: 'root-mix',
        origin: 'subagent',
      },
      'root-all-sub': {
        title: 'All Excluded Session',
        cwd: 'D:/Code/proj-sub',
      },
    }))

    const records: UsageRecord[] = [
      // root-mix: older billed payg record (1M in, 0.5M out -> 2 + 4 = 6 RMB at peak)
      {
        requestId: 'mix-payg',
        sessionId: 'root-mix',
        time: tBase,
        model: 'deepseek-v4-flash',
        provider: 'payg-api',
        usage: { inputTokens: 1_000_000, outputTokens: 500_000 },
      },
      // root-mix: aux excluded record (0.5M in, 0 out -> 2 RMB catalog)
      {
        requestId: 'mix-aux-sub',
        sessionId: 'root-mix',
        kind: 'aux',
        auxKind: 'session-title',
        time: tBase + 1_000,
        model: 'sub-only-peak',
        provider: 'sub-plan',
        usage: { inputTokens: 500_000, outputTokens: 0 },
      },
      // root-mix: newer excluded main record (1M in, 0.5M out -> 4 + 8 = 12 RMB catalog)
      {
        requestId: 'mix-sub',
        sessionId: 'root-mix',
        time: tBase + 2_000,
        model: 'sub-only-peak',
        provider: 'sub-plan',
        usage: { inputTokens: 1_000_000, outputTokens: 500_000 },
      },
      // child-sub: excluded subagent record (0.5M in -> 2 RMB catalog)
      {
        requestId: 'child-sub-1',
        sessionId: 'child-sub',
        time: tBase + 3_000,
        model: 'sub-only-peak',
        provider: 'sub-plan',
        usage: { inputTokens: 500_000, outputTokens: 0 },
      },
      // root-all-sub: only excluded provider
      {
        requestId: 'all-sub-1',
        sessionId: 'root-all-sub',
        time: tBase + 4_000,
        model: 'sub-only-peak',
        provider: 'sub-plan',
        usage: { inputTokens: 500_000, outputTokens: 0 },
      },
    ]
    await writeFile(join(dir, `usage-${today}.jsonl`), `${records.map(r => JSON.stringify(r)).join('\n')}\n`)

    let excluded = new Set(['sub-plan'])
    const contextHealthMock = vi.fn(async ({ sessionId }: { sessionId: string }) => ({
      sessionId,
      computedAt: nowMs,
      lastSeq: 1,
      isStreamingStale: false,
      currency: 'CNY' as const,
      pricingReliable: true,
      level: 'warn' as const,
      materialityGateApplied: false,
      triggerReason: 'axis-rot' as const,
      composition: {
        source: 'official-projection' as const,
        contextWindow: 128_000,
        activeTokens: 32_000,
        compactionTriggerTokens: 96_000,
        compactionHeadroomTokens: 20_000,
        outputReserveTokens: 8_192,
        buckets: {
          systemAndToolsDefTokens: 8_000,
          conversationAndInjectedTokens: 20_000,
          activeReasoningTokens: 1_000,
          toolCallsAndResultsTokens: 3_000,
        },
      },
      avoidableWaste: { total: 1.5, shareOfSessionCost: 0.25, cacheWasteCost: 0.5, staleDragCost: 1.0, failedRetryCost: 0 },
      economics: { turnFloorCost: 0.1, tokensToTrigger: 64_000, estimatedTurnsToTrigger: 10, breakEvenTurns: 4, breakEvenBreakdown: null },
      axes: {
        locality: { level: 'ok' as const, steadyTurnCount: 3, recentAvgPrefixRetention: 0.8, cacheWasteCost: 0.5 },
        rot: { level: 'warn' as const, graceTurnsTau: 3, staleCount: 2, staleTokens: 4_000, rotRatio: 0.125, staleTaxRatio: 0.2, staleDragCost: 1.0, topStaleItems: [] },
        pressure: { level: 'ok' as const, effectivePressure: 0.33, latestCompactionPageFaults: 0 },
      },
      compactionRois: [],
    }))

    const route = createStatsRoute(() => dir, {
      currency: () => 'CNY',
      providerNames: async () => ({ 'sub-plan': 'Sub Plan', 'payg-api': 'PayG API' }),
      budgetConfig: () => ({ daily: { cny: 10 }, monthly: { cny: 50 }, warnRatio: 0.8, hardBlock: true }),
      contextHealthEnabled: () => true,
      contextHealth: contextHealthMock,
      excludedCostProviders: () => excluded,
    })

    const get = async (url: string): Promise<Record<string, unknown>> => {
      const { res, captured } = fakeResponse()
      await route.handler(fakeRequest({ url }), res)
      expect(captured.status).toBe(200)
      return JSON.parse(captured.body) as Record<string, unknown>
    }

    // 1. whole scope: sub-plan (12 + 2 + 2 + 2 = 18 RMB) excluded, payg-api (6 RMB) billed
    const wholeExcluded = await get(STATS_PATH)
    expect(wholeExcluded.totalCost).toBeCloseTo(6, 12)
    expect(wholeExcluded.excludedCost).toBeCloseTo(18, 12)
    expect(wholeExcluded.excludedProviderCount).toBe(1)
    expect(wholeExcluded.budget).toMatchObject({
      blocked: false,
      overall: 'ok',
      periods: [
        expect.objectContaining({ period: 'daily', spent: 6, limit: 10, level: 'ok' }),
        expect.objectContaining({ period: 'monthly', spent: 6, limit: 50, level: 'ok' }),
      ],
    })
    expect((wholeExcluded.contextHealthOverview as { extraLossByCurrency: Array<{ total: number }> }).extraLossByCurrency[0]?.total).toBe(1.5)

    // 2. session scope (root-mix + subtree): child-sub zeroed, requestDetails excluded, peakSchedule skips newer sub-plan to deepseek-v4-flash
    const sessionExcluded = await get(`${STATS_PATH}?root=root-mix&scope=subtree&fields=session`)
    expect(sessionExcluded.totalCost).toBeCloseTo(6, 12)
    expect(sessionExcluded.excludedCost).toBeCloseTo(16, 12) // 12 + 2 + 2
    expect(sessionExcluded.excludedProviderCount).toBe(1)
    expect((sessionExcluded.children as Record<string, { totalCost: number }>)['child-sub']?.totalCost).toBe(0)
    expect(sessionExcluded.peakSchedule).toMatchObject({ model: 'deepseek-v4-flash' })
    expect(sessionExcluded.auxSummary).toMatchObject({ count: 1, cost: 0 })
    const series = sessionExcluded.requestSeries as Array<{ cost?: number; peak?: true; peakCost?: number }>
    expect(series.reduce((sum, p) => sum + (p.cost ?? 0), 0)).toBeCloseTo(6, 12)
    const pool = (sessionExcluded.requestDetails as SessionRequestDetails).items
    const excludedItem = pool.find(item => item.id === 'mix-sub')!
    expect(excludedItem.pricingStatus).toBe('excluded')
    expect(excludedItem.excludedCost).toBeCloseTo(12, 12)
    expect(excludedItem.cost).toBeUndefined()
    expect(excludedItem.peak).toBeUndefined()
    expect(excludedItem.peakMultiplier).toBeUndefined()
    const billedItem = pool.find(item => item.id === 'mix-payg')!
    expect(billedItem.pricingStatus).toBe('priced')
    expect(billedItem.cost).toBeCloseTo(6, 12)
    expect(billedItem.peak).toBe(true)

    // 3. chip & full branches on session scope
    const chipExcluded = await get(`${STATS_PATH}?root=root-mix&scope=subtree&fields=chip`)
    expect(chipExcluded.totalCost).toBeCloseTo(6, 12)
    expect(chipExcluded.excludedCost).toBeCloseTo(16, 12)
    expect(chipExcluded.excludedProviderCount).toBe(1)
    expect(chipExcluded.peakSchedule).toMatchObject({ model: 'deepseek-v4-flash' })

    const fullExcluded = await get(`${STATS_PATH}?root=root-mix&scope=subtree&fields=full`)
    expect(fullExcluded.totalCost).toBeCloseTo(6, 12)
    expect(fullExcluded.excludedCost).toBeCloseTo(16, 12)
    expect(fullExcluded.excludedProviderCount).toBe(1)

    // 4. All-excluded session -> peakSchedule omitted (returns undefined)
    const allExcludedChip = await get(`${STATS_PATH}?root=root-all-sub&fields=chip`)
    expect(allExcludedChip.totalCost).toBe(0)
    expect(allExcludedChip.excludedCost).toBeCloseTo(2, 12)
    expect(allExcludedChip.excludedProviderCount).toBe(1)
    expect(allExcludedChip.peakSchedule).toBeUndefined()

    // 5. Lightweight fields=providers: returns whole-ledger byProvider + providerNames, skips heavy fields even if root is passed
    const providersOnly = await get(`${STATS_PATH}?root=root-mix&fields=providers`)
    expect(providersOnly.scope).toBe('whole')
    expect(providersOnly.providerNames).toEqual({ 'sub-plan': 'Sub Plan', 'payg-api': 'PayG API' })
    expect(providersOnly.byProvider).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: 'sub-plan', cost: 0, costExcluded: true, excludedCost: 18 }),
        expect.objectContaining({ provider: 'payg-api', cost: 6 }),
      ]),
    )
    expect('sessionRows' in providersOnly).toBe(false)
    expect('projectRows' in providersOnly).toBe(false)
    expect('activity' in providersOnly).toBe(false)
    expect('contextHealthOverview' in providersOnly).toBe(false)
    expect('budget' in providersOnly).toBe(false)
    expect('byDay' in providersOnly).toBe(false)
    expect('byModel' in providersOnly).toBe(false)

    // 6. When nothing is excluded: excludedCost/excludedProviderCount omitted, while activity & contextHealth remain identical
    excluded = new Set()
    const wholeUnexcluded = await get(STATS_PATH)
    expect('excludedCost' in wholeUnexcluded).toBe(false)
    expect('excludedProviderCount' in wholeUnexcluded).toBe(false)
    expect(wholeUnexcluded.budget).toMatchObject({
      blocked: true,
      overall: 'exceeded',
      periods: [
        expect.objectContaining({ period: 'daily', spent: 24, limit: 10, level: 'exceeded' }),
        expect.objectContaining({ period: 'monthly', spent: 24, limit: 50, level: 'ok' }),
      ],
    })
    expect(wholeUnexcluded.activity).toEqual(wholeExcluded.activity)
    expect(wholeUnexcluded.contextHealthOverview).toMatchObject({
      distribution: (wholeExcluded.contextHealthOverview as { distribution: unknown }).distribution,
      aggregates: (wholeExcluded.contextHealthOverview as { aggregates: unknown }).aggregates,
      abnormalSessions: (wholeExcluded.contextHealthOverview as { abnormalSessions: unknown }).abnormalSessions,
      extraLossByCurrency: [
        expect.objectContaining({
          total: 1.5,
          oldToolReread: 0.8,
          cacheMissDiff: 0,
          retry: 0,
          scannedSessionCost: 22,
        }),
      ],
    })

    const sessionUnexcluded = await get(`${STATS_PATH}?root=root-mix&scope=subtree&fields=session`)
    expect('excludedCost' in sessionUnexcluded).toBe(false)
    expect('excludedProviderCount' in sessionUnexcluded).toBe(false)
    expect(sessionUnexcluded.contextHealth).toEqual(sessionExcluded.contextHealth)

    const chipUnexcluded = await get(`${STATS_PATH}?root=root-mix&scope=subtree&fields=chip`)
    expect('excludedCost' in chipUnexcluded).toBe(false)
    expect('excludedProviderCount' in chipUnexcluded).toBe(false)
  })

  it('filters subagent image compressions out of main series while passing durationMs for long-request anchoring', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-img-root-filter-'))
    const tPrev = new Date(2026, 0, 12, 10, 0, 0).getTime()
    const tLong = tPrev + 270_000 // ends 270s after prev
    const tChild = tPrev + 20_000
    const tAux = tPrev + 5_000
    const records: UsageRecord[] = [
      {
        requestId: 'root-prev',
        time: tPrev,
        sessionId: 'root-img',
        model: 'deepseek-chat',
        latencyMs: 10_000,
        usage: { inputTokens: 1000, outputTokens: 200 },
      },
      {
        requestId: 'root-aux',
        time: tAux,
        sessionId: 'root-img',
        model: 'deepseek-chat',
        kind: 'aux',
        auxKind: 'session-title',
        latencyMs: 2_000,
        usage: { inputTokens: 100, outputTokens: 20 },
      },
      {
        requestId: 'child-1',
        time: tChild,
        sessionId: 'child-img',
        model: 'deepseek-chat',
        latencyMs: 8_000,
        usage: { inputTokens: 500, outputTokens: 100 },
      },
      {
        requestId: 'root-long',
        time: tLong,
        sessionId: 'root-img',
        model: 'deepseek-chat',
        startedAt: tPrev + 20_000,
        latencyMs: 250_000, // started at tPrev + 20s, >180s long request
        usage: { inputTokens: 2000, outputTokens: 400 },
      },
    ]
    await writeFile(
      join(dir, 'usage-2026-01-12.jsonl'),
      records.map(rec => JSON.stringify(rec)).join('\n') + '\n',
    )
    await writeFile(
      join(dir, 'sessions.json'),
      JSON.stringify({
        'root-img': { title: 'Root' },
        'child-img': { parentSession: 'root-img', origin: 'subagent', title: 'Child' },
      }),
    )

    const compressions = [
      {
        ts: tPrev + 20_000,
        day: '2026-01-12',
        sessionId: 'root-img',
        attachmentId: 'img-root-long',
        variantId: 'v-root',
        source: 'user' as const,
        preset: 'balanced' as const,
        originalWidth: 2000,
        originalHeight: 1000,
        originalBytes: 1_000_000,
        compressedWidth: 1280,
        compressedHeight: 640,
        compressedBytes: 200_000,
        savedBytes: 800_000,
        mediaType: 'image/webp',
        kind: 'compressed' as const,
      },
      {
        ts: tChild - 2_000,
        day: '2026-01-12',
        sessionId: 'child-img',
        attachmentId: 'img-child-only',
        variantId: 'v-child',
        source: 'tool' as const,
        preset: 'compact' as const,
        originalWidth: 1600,
        originalHeight: 900,
        originalBytes: 600_000,
        compressedWidth: 1024,
        compressedHeight: 576,
        compressedBytes: 100_000,
        savedBytes: 500_000,
        mediaType: 'image/jpeg',
        kind: 'compressed' as const,
      },
    ]

    const { rm } = await import('node:fs/promises')
    const route = createStatsRoute(() => dir, {
      sessionImageCompressions: async ids => compressions.filter(rec => ids.includes(rec.sessionId)),
    })
    try {
      const { res, captured } = fakeResponse()
      await route.handler(
        fakeRequest({ url: `${STATS_PATH}?root=root-img&scope=subtree&fields=session` }),
        res,
      )
      expect(captured.status).toBe(200)
      const body = JSON.parse(captured.body) as {
        requestSequence?: Array<{ time: number; imageCompressions?: Array<{ attachmentId: string }> }>
        mainRequestSequence?: Array<{ time: number; imageCompressions?: Array<{ attachmentId: string }> }>
      }

      const allIds = (body.requestSequence ?? []).flatMap(pt => (pt.imageCompressions ?? []).map(m => m.attachmentId))
      expect(allIds).toContain('img-root-long')
      expect(allIds).toContain('img-child-only')

      const mainPoints = body.mainRequestSequence ?? []
      expect(mainPoints.length).toBeGreaterThan(0)
      const mainIds = mainPoints.flatMap(pt => (pt.imageCompressions ?? []).map(m => m.attachmentId))
      expect(mainIds).toEqual(['img-root-long'])
      // Root's compression must anchor to the >180s long request, not root-prev.
      const prevPoint = mainPoints.find(pt => pt.time === tPrev)
      const longPoint = mainPoints.find(pt => pt.time === tLong)
      expect(prevPoint?.imageCompressions).toBeUndefined()
      expect(longPoint?.imageCompressions?.map(m => m.attachmentId)).toEqual(['img-root-long'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('filters whole-scope stats by provider and MISSING_PROVIDER_KEY while preserving unfiltered availableProviders', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-provider-filter-'))
    const { rm } = await import('node:fs/promises')
    try {
      const t1 = Date.UTC(2026, 2, 10, 6, 0, 0)
      const t2 = Date.UTC(2026, 2, 10, 7, 0, 0)
      const t3 = Date.UTC(2026, 2, 10, 8, 0, 0)
      await writeFile(join(dir, 'usage-2026-03-10.jsonl'), [
        JSON.stringify({ requestId: 'p1', time: t1, sessionId: 's-a', model: 'deepseek-chat', provider: 'ds-main', usage: { inputTokens: 1000, outputTokens: 200 } }),
        JSON.stringify({ requestId: 'p2', time: t2, sessionId: 's-b', model: 'deepseek-reasoner', provider: 'zhipu', usage: { inputTokens: 5000, outputTokens: 1000 } }),
        JSON.stringify({ requestId: 'p3', time: t3, sessionId: 's-c', model: 'deepseek-chat', usage: { inputTokens: 100, outputTokens: 50 } }),
      ].join('\n') + '\n')
      await writeFile(join(dir, 'sessions.json'), JSON.stringify({
        's-a': { title: 'A', cwd: '/repo/a' },
        's-b': { title: 'B', cwd: '/repo/b' },
        's-c': { title: 'C' },
      }))

      const route = createStatsRoute(() => dir, {
        providerNames: async () => ({ 'ds-main': 'DeepSeek Official', zhipu: 'Zhipu Plan' }),
      })

      const readJson = async (query: string) => {
        const { res, captured } = fakeResponse()
        await route.handler(fakeRequest({ url: `${STATS_PATH}${query}` }), res)
        expect(captured.status).toBe(200)
        return JSON.parse(captured.body) as {
          total: { requests: number; inputTokens: number; outputTokens: number }
          byModel: Array<{ model: string }>
          byProvider: Array<{ provider: string }>
          sessionRows: Array<{ sessionId: string }>
          projectRows: Array<{ name: string }>
          availableProviders?: Array<{ id: string; name?: string }>
        }
      }

      // 1. Filtered to smaller named provider: totals/tables narrow, availableProviders retains all ordered by token usage desc with missing last.
      const filteredMain = await readJson('?provider=ds-main')
      expect(filteredMain.total.requests).toBe(1)
      expect(filteredMain.total.inputTokens).toBe(1000)
      expect(filteredMain.byModel.map(r => r.model)).toEqual(['deepseek-chat'])
      expect(filteredMain.byProvider.map(r => r.provider)).toEqual(['ds-main'])
      expect(filteredMain.sessionRows.map(r => r.sessionId)).toEqual(['s-a'])
      expect(filteredMain.projectRows.map(r => r.name)).toEqual(['a'])
      expect(filteredMain.availableProviders).toEqual([
        { id: 'zhipu', name: 'Zhipu Plan' },
        { id: 'ds-main', name: 'DeepSeek Official' },
        { id: MISSING_PROVIDER_KEY },
      ])

      // 2. Filtered to MISSING_PROVIDER_KEY: only records lacking provider survive.
      const filteredMissing = await readJson(`?provider=${encodeURIComponent(MISSING_PROVIDER_KEY)}`)
      expect(filteredMissing.total.requests).toBe(1)
      expect(filteredMissing.total.inputTokens).toBe(100)
      expect(filteredMissing.byProvider.map(r => r.provider)).toEqual([''])
      expect(filteredMissing.sessionRows.map(r => r.sessionId)).toEqual(['s-c'])
      expect(filteredMissing.availableProviders).toHaveLength(3)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('ships deduplicated root imageCompressions on fields=chip when present and omits the field when empty', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-chip-img-'))
    const { rm } = await import('node:fs/promises')
    const t0 = new Date(2026, 0, 12, 10, 0, 0).getTime()
    await writeFile(
      join(dir, 'usage-2026-01-12.jsonl'),
      [
        {
          requestId: 'r-root',
          time: t0,
          sessionId: 'root-chip-img',
          model: 'deepseek-chat',
          usage: { inputTokens: 1000, outputTokens: 200 },
        },
        {
          requestId: 'r-empty',
          time: t0 + 1000,
          sessionId: 'root-chip-empty',
          model: 'deepseek-chat',
          usage: { inputTokens: 500, outputTokens: 100 },
        },
        {
          requestId: 'r-child',
          time: t0 + 2000,
          sessionId: 'child-chip-img',
          model: 'deepseek-chat',
          usage: { inputTokens: 300, outputTokens: 50 },
        },
      ].map(rec => JSON.stringify(rec)).join('\n') + '\n',
    )
    await writeFile(
      join(dir, 'sessions.json'),
      JSON.stringify({
        'root-chip-img': { title: 'With Images' },
        'child-chip-img': { parentSession: 'root-chip-img', origin: 'subagent', title: 'Child' },
        'root-chip-empty': { title: 'No Images' },
      }),
    )

    const compressions = [
      {
        ts: t0 + 100,
        day: '2026-01-12',
        sessionId: 'root-chip-img',
        attachmentId: 'sha256:a1',
        variantId: 'v-balanced',
        source: 'user' as const,
        preset: 'balanced' as const,
        originalWidth: 2000,
        originalHeight: 1000,
        originalBytes: 1_000_000,
        compressedWidth: 1280,
        compressedHeight: 640,
        compressedBytes: 200_000,
        savedBytes: 800_000,
        mediaType: 'image/webp',
        name: 'shot.png',
        kind: 'compressed' as const,
      },
      // Newer variant for the same attachmentId must supersede the older one.
      {
        ts: t0 + 500,
        day: '2026-01-12',
        sessionId: 'root-chip-img',
        attachmentId: 'sha256:a1',
        variantId: 'v-compact',
        source: 'user' as const,
        preset: 'compact' as const,
        originalWidth: 2000,
        originalHeight: 1000,
        originalBytes: 1_000_000,
        compressedWidth: 1024,
        compressedHeight: 512,
        compressedBytes: 110_000,
        savedBytes: 890_000,
        mediaType: 'image/jpeg',
        name: 'shot.png',
        kind: 'compressed' as const,
      },
      // Subagent compression must NOT leak into the root chip pill.
      {
        ts: t0 + 600,
        day: '2026-01-12',
        sessionId: 'child-chip-img',
        attachmentId: 'sha256:child-only',
        variantId: 'v-child',
        source: 'tool' as const,
        preset: 'compact' as const,
        originalWidth: 1600,
        originalHeight: 900,
        originalBytes: 600_000,
        compressedWidth: 1024,
        compressedHeight: 576,
        compressedBytes: 90_000,
        savedBytes: 510_000,
        mediaType: 'image/jpeg',
        kind: 'compressed' as const,
      },
    ]

    const route = createStatsRoute(() => dir, {
      sessionImageCompressions: async ids => compressions.filter(rec => ids.includes(rec.sessionId)),
    })

    try {
      const { res: resWith, captured: capWith } = fakeResponse()
      await route.handler(
        fakeRequest({ url: `${STATS_PATH}?root=root-chip-img&scope=subtree&fields=chip` }),
        resWith,
      )
      expect(capWith.status).toBe(200)
      const bodyWith = JSON.parse(capWith.body) as {
        imageCompressions?: Array<Record<string, unknown>>
      }
      expect(bodyWith.imageCompressions).toEqual([
        {
          ts: t0 + 500,
          attachmentId: 'sha256:a1',
          variantId: 'v-compact',
          source: 'user',
          preset: 'compact',
          originalWidth: 2000,
          originalHeight: 1000,
          originalBytes: 1_000_000,
          compressedWidth: 1024,
          compressedHeight: 512,
          compressedBytes: 110_000,
          mediaType: 'image/jpeg',
          name: 'shot.png',
          sendCount: 2,
          cumulativeSavedBytes: 1_690_000,
        },
      ])

      const { res: resEmpty, captured: capEmpty } = fakeResponse()
      await route.handler(
        fakeRequest({ url: `${STATS_PATH}?root=root-chip-empty&scope=subtree&fields=chip` }),
        resEmpty,
      )
      expect(capEmpty.status).toBe(200)
      const bodyEmpty = JSON.parse(capEmpty.body) as Record<string, unknown>
      expect('imageCompressions' in bodyEmpty).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('serves multi-week heatmapDays synchronized with provider filters, cost exclusions, multipliers, and historical anchor', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-heatmap-'))
    const pricing = {
      version: 10,
      updatedAt: 1_780_000_000,
      currency: 'RMB',
      usdExchangeRate: 7.2,
      models: [{
        modelId: 'deepseek-chat',
        inputCostPerMillion: 2,
        outputCostPerMillion: 8,
        cacheReadCostPerMillion: 0.2,
        cacheWriteCostPerMillion: 2,
      }],
    }
    const todayKey = localDayAndMonthKeys(Date.now()).day
    const [ty, tm, td] = todayKey.split('-').map(Number) as [number, number, number]
    const makeLocalDate = (deltaDays: number) => new Date(ty, tm - 1, td + deltaDays, 12)
    const d0 = makeLocalDate(0)
    const d20 = makeLocalDate(-20)
    const dOld = new Date(2024, 5, 10, 12)
    const day0Key = localDayAndMonthKeys(d0.getTime()).day
    const day20Key = localDayAndMonthKeys(d20.getTime()).day

    const recToday: UsageRecord = {
      requestId: 'hm-1',
      time: d0.getTime(),
      sessionId: 's-hm',
      model: 'deepseek-chat',
      provider: 'p-billed',
      usage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    }
    const rec20DaysAgo: UsageRecord = {
      requestId: 'hm-2',
      time: d20.getTime(),
      sessionId: 's-hm',
      model: 'deepseek-chat',
      provider: 'p-billed',
      usage: { inputTokens: 500_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    }
    const recExcluded: UsageRecord = {
      requestId: 'hm-3',
      time: d20.getTime() + 1000,
      sessionId: 's-hm',
      model: 'deepseek-chat',
      provider: 'p-excluded',
      usage: { inputTokens: 500_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    }
    const recOld: UsageRecord = {
      requestId: 'hm-old',
      time: dOld.getTime(),
      sessionId: 's-hm',
      model: 'deepseek-chat',
      provider: 'p-billed',
      usage: { inputTokens: 250_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    }

    try {
      await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify(pricing))
      await writeFile(join(dir, `usage-${day0Key}.jsonl`), JSON.stringify(recToday) + '\n')
      await writeFile(join(dir, `usage-${day20Key}.jsonl`), [JSON.stringify(rec20DaysAgo), JSON.stringify(recExcluded)].join('\n') + '\n')
      await writeFile(join(dir, 'usage-2024-06-10.jsonl'), JSON.stringify(recOld) + '\n')

      const route = createStatsRoute(() => dir, {
        excludedCostProviders: () => new Set(['p-excluded']),
        providerCostMultipliers: () => new Map([['p-billed', 0.5]]),
      })

      // Single-day query (`from=to=today`) still returns multi-week heatmapDays anchored to today.
      const { res: resToday, captured: capToday } = fakeResponse()
      await route.handler(fakeRequest({ url: `${STATS_PATH}?from=${day0Key}&to=${day0Key}` }), resToday)
      expect(capToday.status).toBe(200)
      const bodyToday = JSON.parse(capToday.body) as {
        byDay: Array<{ day: string }>
        heatmapDays?: Array<{ day: string; tokens: number; requests: number; cost?: number }>
        heatmapEndDay?: string
      }
      expect(bodyToday.byDay.map(row => row.day)).toEqual([day0Key])
      expect(bodyToday.heatmapEndDay).toBe(day0Key)
      expect(bodyToday.heatmapDays).toEqual([
        // day20: 500k billed at 2/1M * 0.5 = 0.5, plus 500k excluded at 0 -> tokens 1M, cost 0.5
        { day: day20Key, tokens: 1_000_000, requests: 2, cost: 0.5 },
        // day0: 1M billed at 2/1M * 0.5 = 1.0
        { day: day0Key, tokens: 1_000_000, requests: 1, cost: 1 },
      ])

      // Provider filter narrows heatmapDays to that provider only.
      const { res: resProv, captured: capProv } = fakeResponse()
      await route.handler(fakeRequest({ url: `${STATS_PATH}?from=${day0Key}&to=${day0Key}&provider=p-excluded` }), resProv)
      expect(capProv.status).toBe(200)
      const bodyProv = JSON.parse(capProv.body) as {
        heatmapDays?: Array<{ day: string; tokens: number; requests: number; cost?: number }>
      }
      expect(bodyProv.heatmapDays).toEqual([
        { day: day20Key, tokens: 500_000, requests: 1, cost: 0 },
      ])

      // Historical custom range older than 1 year anchors heatmapEndDay to `to`.
      const { res: resOld, captured: capOld } = fakeResponse()
      await route.handler(fakeRequest({ url: `${STATS_PATH}?from=2024-06-01&to=2024-06-30` }), resOld)
      expect(capOld.status).toBe(200)
      const bodyOld = JSON.parse(capOld.body) as {
        heatmapDays?: Array<{ day: string; tokens: number; requests: number; cost?: number }>
        heatmapEndDay?: string
      }
      expect(bodyOld.heatmapEndDay).toBe('2024-06-30')
      expect(bodyOld.heatmapDays).toEqual([
        { day: '2024-06-10', tokens: 250_000, requests: 1, cost: 0.25 },
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('computes equal-length periodComparison for bounded whole ranges and omits it for all-dates', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-period-cmp-'))
    const pricing = {
      version: 10,
      updatedAt: 1_780_000_000,
      currency: 'RMB',
      usdExchangeRate: 7.2,
      models: [{
        modelId: 'deepseek-chat',
        inputCostPerMillion: 2,
        outputCostPerMillion: 8,
        cacheReadCostPerMillion: 0.2,
        cacheWriteCostPerMillion: 2,
      }],
    }
    const recPrevBilled: UsageRecord = {
      requestId: 'cmp-prev-1',
      time: new Date(2026, 11, 14, 12).getTime(), // 2026-12-14 (in prev 7d: 12-12..12-18)
      sessionId: 's-cmp',
      model: 'deepseek-chat',
      provider: 'p-billed',
      usage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    }
    const recPrevExcluded: UsageRecord = {
      requestId: 'cmp-prev-2',
      time: new Date(2026, 11, 15, 12).getTime(), // 2026-12-15
      sessionId: 's-cmp',
      model: 'deepseek-chat',
      provider: 'p-excluded',
      usage: { inputTokens: 500_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    }
    const recCur: UsageRecord = {
      requestId: 'cmp-cur-1',
      time: new Date(2026, 11, 22, 12).getTime(), // 2026-12-22 (in cur 7d: 12-19..12-25)
      sessionId: 's-cmp',
      model: 'deepseek-chat',
      provider: 'p-billed',
      usage: { inputTokens: 2_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    }
    try {
      await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify(pricing))
      await writeFile(join(dir, 'usage-2026-12-14.jsonl'), JSON.stringify(recPrevBilled) + '\n')
      await writeFile(join(dir, 'usage-2026-12-15.jsonl'), JSON.stringify(recPrevExcluded) + '\n')
      await writeFile(join(dir, 'usage-2026-12-22.jsonl'), JSON.stringify(recCur) + '\n')

      const route = createStatsRoute(() => dir, {
        excludedCostProviders: () => new Set(['p-excluded']),
        providerCostMultipliers: () => new Map([['p-billed', 0.5]]),
      })

      // Bounded 7-day range returns equal-length previous 7d with matching multiplier & exclusion rules.
      const { res: res7d, captured: cap7d } = fakeResponse()
      await route.handler(fakeRequest({ url: `${STATS_PATH}?from=2026-12-19&to=2026-12-25` }), res7d)
      expect(cap7d.status).toBe(200)
      const body7d = JSON.parse(cap7d.body) as {
        totalCost: number
        periodComparison?: {
          currentFrom: string
          currentTo: string
          spanDays: number
          previousFrom: string
          previousTo: string
          previousTotal: { requests: number; inputTokens: number }
          previousCost?: number
        }
      }
      expect(body7d.totalCost).toBeCloseTo(2, 6) // 2M * 2 * 0.5 = 2.0
      expect(body7d.periodComparison).toMatchObject({
        currentFrom: '2026-12-19',
        currentTo: '2026-12-25',
        spanDays: 7,
        previousFrom: '2026-12-12',
        previousTo: '2026-12-18',
        previousTotal: { requests: 2, inputTokens: 1_500_000 },
        previousCost: 1, // 1M * 2 * 0.5 = 1.0; excluded 500k billed as 0
      })

      // Provider filter scopes both current and previous period identically.
      const { res: resProv, captured: capProv } = fakeResponse()
      await route.handler(fakeRequest({ url: `${STATS_PATH}?from=2026-12-19&to=2026-12-25&provider=p-billed` }), resProv)
      const bodyProv = JSON.parse(capProv.body) as {
        periodComparison?: { previousTotal: { requests: number; inputTokens: number }; previousCost?: number }
      }
      expect(bodyProv.periodComparison?.previousTotal).toMatchObject({ requests: 1, inputTokens: 1_000_000 })
      expect(bodyProv.periodComparison?.previousCost).toBeCloseTo(1, 6)

      // Unbounded all-dates range omits periodComparison.
      const { res: resAll, captured: capAll } = fakeResponse()
      await route.handler(fakeRequest({ url: STATS_PATH }), resAll)
      const bodyAll = JSON.parse(capAll.body) as Record<string, unknown>
      expect('periodComparison' in bodyAll).toBe(false)

      // Natural-period alignment: compare=prev-week maps WTD Mon..Fri 12-21..12-25 -> full last week Mon..Sun 12-14..12-20.
      const { res: resWtd, captured: capWtd } = fakeResponse()
      await route.handler(fakeRequest({ url: `${STATS_PATH}?from=2026-12-21&to=2026-12-25&compare=prev-week` }), resWtd)
      const bodyWtd = JSON.parse(capWtd.body) as {
        periodComparison?: { previousFrom: string; previousTo: string; previousTotal: { requests: number }; previousCost?: number }
      }
      expect(bodyWtd.periodComparison).toMatchObject({
        previousFrom: '2026-12-14',
        previousTo: '2026-12-20',
        previousTotal: { requests: 2 },
        previousCost: 1,
      })

      // compare=prev-month maps both MTD (Mar 1..15) and full month (Dec 1..31) to the full previous calendar month.
      const { res: resMtd, captured: capMtd } = fakeResponse()
      await route.handler(fakeRequest({ url: `${STATS_PATH}?from=2026-03-01&to=2026-03-15&compare=prev-month` }), resMtd)
      expect((JSON.parse(capMtd.body) as { periodComparison?: { previousFrom: string; previousTo: string } }).periodComparison)
        .toMatchObject({ previousFrom: '2026-02-01', previousTo: '2026-02-28' })

      const { res: resPrevMonth, captured: capPrevMonth } = fakeResponse()
      await route.handler(fakeRequest({ url: `${STATS_PATH}?from=2026-12-01&to=2026-12-31&compare=prev-month` }), resPrevMonth)
      expect((JSON.parse(capPrevMonth.body) as { periodComparison?: { previousFrom: string; previousTo: string } }).periodComparison)
        .toMatchObject({ previousFrom: '2026-11-01', previousTo: '2026-11-30' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('serves executionTiming on fields=session and fields=full, skips it on fields=chip, and degrades cleanly on provider failure', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-route-exec-timing-'))
    try {
      await writeFile(join(dir, 'usage-2026-01-15.jsonl'), `${JSON.stringify({
        requestId: 'r-exec-1',
        sessionId: 'sess-exec',
        time: Date.UTC(2026, 0, 15, 10, 0),
        model: 'deepseek-chat',
        usage: { inputTokens: 100, outputTokens: 50 },
      })}\n`)
      const expected = {
        llmMs: 4_500,
        toolMs: 2_500,
        ttftMs: 500,
        decodeMs: 4_000,
        turns: 2,
        steps: 3,
        wallMs: 6_000,
        activeTurnCount: 0,
        contributingSessions: 1,
      }
      const provider = vi.fn(async () => expected)
      const route = createStatsRoute(() => dir, { executionTiming: provider })

      // fields=chip MUST omit executionTiming and avoid invoking the provider.
      const { res: resChip, captured: capChip } = fakeResponse()
      await route.handler(fakeRequest({ url: `${STATS_PATH}?root=sess-exec&fields=chip` }), resChip)
      expect(capChip.status).toBe(200)
      expect('executionTiming' in (JSON.parse(capChip.body) as Record<string, unknown>)).toBe(false)
      expect(provider).not.toHaveBeenCalled()

      // fields=session returns executionTiming with rootSessionId and asOf.
      const { res: resSession, captured: capSession } = fakeResponse()
      await route.handler(fakeRequest({ url: `${STATS_PATH}?root=sess-exec&fields=session` }), resSession)
      expect(capSession.status).toBe(200)
      expect((JSON.parse(capSession.body) as { executionTiming?: unknown }).executionTiming).toEqual(expected)
      expect(provider).toHaveBeenCalledWith(expect.objectContaining({
        sessionIds: ['sess-exec'],
        rootSessionId: 'sess-exec',
      }))

      // fields=full also carries executionTiming.
      const { res: resFull, captured: capFull } = fakeResponse()
      await route.handler(fakeRequest({ url: `${STATS_PATH}?root=sess-exec&fields=full` }), resFull)
      expect(capFull.status).toBe(200)
      expect((JSON.parse(capFull.body) as { executionTiming?: unknown }).executionTiming).toEqual(expected)

      // Provider error degrades gracefully without failing the stats response.
      const failingRoute = createStatsRoute(() => dir, {
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        executionTiming: async () => { throw new Error('boom') },
      })
      const { res: resErr, captured: capErr } = fakeResponse()
      await failingRoute.handler(fakeRequest({ url: `${STATS_PATH}?root=sess-exec&fields=session` }), resErr)
      expect(capErr.status).toBe(200)
      expect('executionTiming' in (JSON.parse(capErr.body) as Record<string, unknown>)).toBe(false)

      // Whole-scope sessionRows also receive merged executionTiming per top-level session subtree.
      provider.mockClear()
      const { res: resWhole, captured: capWhole } = fakeResponse()
      await route.handler(fakeRequest({ url: STATS_PATH }), resWhole)
      expect(capWhole.status).toBe(200)
      const wholePayload = JSON.parse(capWhole.body) as { sessionRows?: Array<{ sessionId: string; executionTiming?: unknown }> }
      const row = wholePayload.sessionRows?.find(item => item.sessionId === 'sess-exec')
      expect(row?.executionTiming).toEqual(expected)
      expect(provider).toHaveBeenCalledWith(expect.objectContaining({
        sessionIds: ['sess-exec'],
        rootSessionId: 'sess-exec',
        hydrate: true,
      }))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
