import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CUSTOM_PRICING_FILE, coerceCustomPricing, readCustomPricing } from '../src/custom-pricing.ts'
import { CustomPricingService } from '../src/custom-pricing-service.ts'
import { createCustomPricingRoute } from '../src/custom-pricing-route.ts'
import { PricingAssociationService } from '../src/pricing-association-service.ts'
import { readPricingContext } from '../src/pricing.ts'
import { cleanSource, copyData } from '../src/migrate.ts'
import { attachCosts, summarizeRecords } from '../src/stats.ts'
import { CUSTOM_PRICING_PATH } from '../src/wire.ts'

const feed = {
  currency: 'RMB',
  version: 2,
  usdExchangeRate: 7,
  models: [
    { modelId: 'cloud-a', aliasPatterns: ['^old-a$'], inputCostPerMillion: 10, outputCostPerMillion: 20 },
  ],
}

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
let dir: string
let service: CustomPricingService
let assocService: PricingAssociationService
const homes: string[] = []

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'custom-pricing-'))
  homes.push(dir)
  await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify(feed))
  service = new CustomPricingService(() => dir, () => 'CNY', log)
  assocService = new PricingAssociationService(() => dir, log)
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(homes.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function saveCustom(
  modelId = 'my-provider/custom-x',
  rates: {
    currency?: 'CNY' | 'USD'
    inputPerMillion?: number
    outputPerMillion?: number
    cacheReadPerMillion?: number
    cacheWritePerMillion?: number
  } = {},
) {
  const current = await service.read()
  return service.mutate('save', {
    modelId,
    currency: rates.currency ?? 'CNY',
    inputPerMillion: rates.inputPerMillion ?? 2,
    outputPerMillion: rates.outputPerMillion ?? 8,
    ...(rates.cacheReadPerMillion !== undefined ? { cacheReadPerMillion: rates.cacheReadPerMillion } : {}),
    ...(rates.cacheWritePerMillion !== undefined ? { cacheWritePerMillion: rates.cacheWritePerMillion } : {}),
    revision: current.revision,
    directoryToken: current.directoryToken,
  })
}

async function deleteCustom(modelId = 'my-provider/custom-x') {
  const current = await service.read()
  return service.mutate('delete', {
    modelId,
    revision: current.revision,
    directoryToken: current.directoryToken,
  })
}

function invokeRoute(
  route: ReturnType<typeof createCustomPricingRoute>,
  method: string,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const raw = body === undefined ? [] : [typeof body === 'string' ? body : JSON.stringify(body)]
    const req = Readable.from(raw) as unknown as IncomingMessage
    req.method = method
    req.url = url
    req.headers = {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    }
    let status = 200
    let text = ''
    const res = {
      writeHead(code: number) { status = code; return this },
      end(chunk?: string) {
        if (chunk !== undefined) text += chunk
        resolvePromise({ status, body: JSON.parse(text) })
      },
    } as unknown as ServerResponse
    Promise.resolve(route.handler(req, res)).catch(rejectPromise)
  })
}

describe('custom pricing disk schema', () => {
  it.each([
    null,
    {},
    { version: 2, revision: 0, prices: [] },
    { version: 1, revision: -1, prices: [] },
    { version: 1, revision: 0, prices: 'bad' },
    { version: 1, revision: 0, prices: [{ modelId: '', currency: 'CNY', inputPerMillion: 1, outputPerMillion: 2 }] },
    { version: 1, revision: 0, prices: [{ modelId: 'm\nx', currency: 'CNY', inputPerMillion: 1, outputPerMillion: 2 }] },
    { version: 1, revision: 0, prices: [{ modelId: 'm', currency: 'EUR', inputPerMillion: 1, outputPerMillion: 2 }] },
    { version: 1, revision: 0, prices: [{ modelId: 'm', currency: 'CNY', inputPerMillion: -1, outputPerMillion: 2 }] },
    { version: 1, revision: 0, prices: [{ modelId: 'm', currency: 'CNY', inputPerMillion: 1, outputPerMillion: 2, extra: true }] },
    {
      version: 1,
      revision: 0,
      prices: [
        { modelId: 'm', currency: 'CNY', inputPerMillion: 1, outputPerMillion: 2 },
        { modelId: 'M', currency: 'CNY', inputPerMillion: 3, outputPerMillion: 4 },
      ],
    },
  ])('rejects invalid file shapes: %j', value => {
    expect(coerceCustomPricing(value)).toBeNull()
  })

  it('preserves malformed files without overwriting and keeps cloud pricing working', async () => {
    await writeFile(join(dir, CUSTOM_PRICING_FILE), '{broken')
    expect(await readCustomPricing(dir)).toMatchObject({ state: 'unavailable', error: 'invalid-json' })
    const payload = await service.read()
    expect(payload).toMatchObject({ storageState: 'unavailable', storageError: 'invalid-json', revision: null })
    await expect(service.mutate('save', {
      modelId: 'x',
      currency: 'CNY',
      inputPerMillion: 1,
      outputPerMillion: 2,
      revision: 0,
      directoryToken: payload.directoryToken,
    })).rejects.toMatchObject({ code: 'custom-pricing-storage-unavailable', statusCode: 503 })
    expect(await readFile(join(dir, CUSTOM_PRICING_FILE), 'utf8')).toBe('{broken')
    const ctx = await readPricingContext(dir)
    expect(ctx.resolveModel('cloud-a').status).toBe('matched')
  })

  it('reports unreadable directory collision as unavailable', async () => {
    await mkdir(join(dir, CUSTOM_PRICING_FILE))
    expect(await readCustomPricing(dir)).toMatchObject({ state: 'unavailable', error: 'unreadable' })
  })
})

describe('custom pricing resolution, USD conversion and cloud-priority takeover', () => {
  it('saves, updates, prices records (CNY and USD) and deletes cleanly', async () => {
    const saved = await saveCustom('My-Model', { currency: 'USD', inputPerMillion: 1, outputPerMillion: 2, cacheReadPerMillion: 0.1 })
    expect(saved).toMatchObject({
      revision: 1,
      resolution: { status: 'matched', method: 'custom', modelId: 'My-Model' },
      prices: [{ modelId: 'My-Model', currency: 'USD', inputPerMillion: 1, outputPerMillion: 2, cacheReadPerMillion: 0.1, state: 'active' }],
    })

    // Idempotent save does not bump revision.
    expect(await saveCustom('my-model', { currency: 'USD', inputPerMillion: 1, outputPerMillion: 2, cacheReadPerMillion: 0.1 })).toMatchObject({ revision: 1 })

    const ctx = await readPricingContext(dir)
    const rules = ctx.ratesForModel('MY-MODEL')
    // USD * 7 exchange rate → RMB 7 / 14 / 0.7
    expect(rules?.base.inputPerMillion).toBeCloseTo(7, 6)
    expect(rules?.base.outputPerMillion).toBeCloseTo(14, 6)
    expect(rules?.base.cacheReadPerMillion).toBeCloseTo(0.7, 6)

    const summary = summarizeRecords([{
      time: Date.parse('2026-12-22T00:00:00Z'),
      sessionId: 's1',
      model: 'my-model',
      usage: {
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        cacheReadTokens: 1_000_000,
        cacheWriteTokens: 0,
      },
    }])
    const costed = attachCosts({ ...summary, dataDir: dir }, ctx.table, ctx.canonical, ctx)
    expect(costed.unpricedModels).toEqual([])
    expect(costed.totalCost).toBeCloseTo(7 + 7 + 0.7, 6)
    expect(costed.cloudCoveredCustomPrices).toBeUndefined()

    const removed = await deleteCustom('MY-MODEL')
    expect(removed).toMatchObject({ revision: 2, prices: [], resolution: { status: 'unmatched' } })
  })

  it('cloud pricing always takes priority when cloud later adds the model and surfaces cloudCoveredCustomPrices', async () => {
    await saveCustom('future-model', { currency: 'CNY', inputPerMillion: 99, outputPerMillion: 199 })
    expect((await readPricingContext(dir)).resolveModel('future-model')).toMatchObject({
      status: 'matched',
      method: 'custom',
      modelId: 'future-model',
    })

    // Cloud feed now includes future-model with official prices (3 / 6).
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      ...feed,
      version: 3,
      models: [
        ...feed.models,
        { modelId: 'future-model', inputCostPerMillion: 3, outputCostPerMillion: 6 },
      ],
    }))

    const ctx = await readPricingContext(dir)
    expect(ctx.resolveModel('future-model')).toMatchObject({
      status: 'matched',
      method: 'id',
      modelId: 'future-model',
      customPrice: { modelId: 'future-model', state: 'cloud-available', cloudModelId: 'future-model' },
    })
    expect(ctx.ratesForModel('future-model')?.base).toEqual({ inputPerMillion: 3, outputPerMillion: 6 })

    const summary = summarizeRecords([{
      time: Date.parse('2026-12-22T00:00:00Z'),
      sessionId: 's1',
      model: 'future-model',
      usage: {
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    }])
    const costed = attachCosts({ ...summary, dataDir: dir }, ctx.table, ctx.canonical, ctx)
    // Uses cloud price (3), not local custom override (99).
    expect(costed.totalCost).toBeCloseTo(3, 6)
    expect(costed.cloudCoveredCustomPrices).toMatchObject([
      { modelId: 'future-model', state: 'cloud-available', cloudModelId: 'future-model' },
    ])

    // Saving is now refused because cloud covers it, while deleting succeeds.
    await expect(saveCustom('future-model', { inputPerMillion: 1, outputPerMillion: 2 }))
      .rejects.toMatchObject({ code: 'source-automatically-priced', statusCode: 409 })
    const deleted = await deleteCustom('future-model')
    expect(deleted.prices).toEqual([])
  })

  it('rejects saving when an active alias association already covers the model', async () => {
    const assoc = await assocService.read()
    await assocService.mutate('save', {
      sourceModel: 'alias-x',
      targetModelId: 'cloud-a',
      revision: assoc.revision,
      directoryToken: assoc.directoryToken,
    })
    await expect(saveCustom('alias-x')).rejects.toMatchObject({ code: 'source-already-associated', statusCode: 409 })
  })

  it('serves GET/POST/DELETE HTTP route with conflict payloads', async () => {
    const route = createCustomPricingRoute(service, log)
    const getRes = await invokeRoute(route, 'GET', `${CUSTOM_PRICING_PATH}?modelId=demo-x`)
    expect(getRes.status).toBe(200)
    expect(getRes.body.revision).toBe(0)

    const postRes = await invokeRoute(route, 'POST', CUSTOM_PRICING_PATH, {
      modelId: 'demo-x',
      currency: 'CNY',
      inputPerMillion: 4,
      outputPerMillion: 12,
      revision: 0,
      directoryToken: getRes.body.directoryToken,
    })
    expect(postRes.status).toBe(200)
    expect(postRes.body.revision).toBe(1)

    const staleRes = await invokeRoute(route, 'DELETE', CUSTOM_PRICING_PATH, {
      modelId: 'demo-x',
      revision: 0,
      directoryToken: getRes.body.directoryToken,
    })
    expect(staleRes.status).toBe(409)
    expect(staleRes.body.error).toBe('revision-conflict')
    expect(staleRes.body.current.revision).toBe(1)

    const delRes = await invokeRoute(route, 'DELETE', CUSTOM_PRICING_PATH, {
      modelId: 'demo-x',
      revision: 1,
      directoryToken: getRes.body.directoryToken,
    })
    expect(delRes.status).toBe(200)
    expect(delRes.body.prices).toEqual([])
  })

  it('protects custom-pricing.json with byte-level conflict checks during directory migration', async () => {
    await saveCustom('mig-model', { inputPerMillion: 5, outputPerMillion: 10 })
    const target = await mkdtemp(join(tmpdir(), 'custom-pricing-target-'))
    homes.push(target)

    // Conflicting target file aborts migration.
    await writeFile(join(target, CUSTOM_PRICING_FILE), '{"version":1,"revision":9,"prices":[]}\n')
    await expect(copyData(dir, target)).rejects.toThrow(/custom-pricing\.json migration conflict/)

    // Clean target succeeds and source cleans up after verified copy.
    await rm(join(target, CUSTOM_PRICING_FILE))
    await copyData(dir, target)
    expect(await readFile(join(target, CUSTOM_PRICING_FILE), 'utf8'))
      .toBe(await readFile(join(dir, CUSTOM_PRICING_FILE), 'utf8'))
    await cleanSource(dir, target)
    expect(await readCustomPricing(target)).toMatchObject({ state: 'ready', file: { revision: 1 } })
  })
})
