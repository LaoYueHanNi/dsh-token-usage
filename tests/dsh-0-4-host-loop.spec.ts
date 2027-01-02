/**
 * DSH 0.4 host integration loop (backend):
 * 1. Diagnostic fields (`requestId`, `traceId`, `status`, `providerRetryAfterMs`,
 *    `FinishReason.maxTokens`) + `(turn, step)` propagation across `usage-record`,
 *    `aux-request`, `request-observe`, and `session-request-details` (including
 *    0.3-shaped streams without `traceId` / `maxTokens`);
 * 2. Targeted cache invalidation in `QuotaService`, `token-usage-quota`, and
 *    the main `token-usage` plugin on `llm/adapters-updated`, `llm/models-updated`,
 *    `credentials/reference-updated`, `credentials/record-updated`, and
 *    `settings/document-updated`.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { SessionSeq, type Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { recordFromAuxRequest } from '../src/aux-request.ts'
import { ProviderNameStore } from '../src/provider-names.ts'
import { RequestObserver } from '../src/request-observe.ts'
import { buildSessionRequestDetails } from '../src/session-request-details.ts'
import {
  coerceRecord,
  extractFailureDiagnostics,
  extractFinishChunkDiagnostics,
  extractFinishFromStream,
  parseRecord,
  recordFromEvent,
  recordFromFinishedAttempt,
  recordFromRetry,
  recordFromTurnEnd,
  serializeRecord,
  type UsageRecord,
} from '../src/usage-record.ts'
import { QuotaService } from '../src/quota/quota-service.ts'
import { MagpieDetector } from '../src/quota/adapters/magpie.ts'
import { CUSTOM_QUOTA_CREDENTIAL_SCOPE, customQuotaCredentialId } from '../src/quota/custom-templates.ts'
import * as quotaPlugin from '../src/quota/plugin.ts'
import * as mainPlugin from '../src/index.ts'
import { messageEvent, OWNER_PEER_VERDICT, turnEndEvent } from './helpers.ts'

async function provideService(ctx: Context, name: string, impl: Record<string, unknown> = {}): Promise<void> {
  class InlineService extends Service {
    constructor(c: Context) {
      super(c, name)
      Object.assign(this, impl)
    }
  }
  await ctx.plugin(InlineService)
}

const tempDirs: string[] = []
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-04-host-loop-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('DSH 0.4 diagnostic fields & turn/step extraction', () => {
  it('extracts finish/failure diagnostic fields cleanly and degrades gracefully on 0.3-shaped payloads', () => {
    const v04SuccessFinish = {
      type: 'finish',
      reason: { kind: 'max-tokens', maxTokens: 4096 },
      requestId: 'req-v04-1',
      traceId: 'trace-v04-1',
    }
    expect(extractFinishChunkDiagnostics(v04SuccessFinish)).toEqual({
      providerRequestId: 'req-v04-1',
      providerTraceId: 'trace-v04-1',
      finishMaxTokens: 4096,
    })

    const v04ErrorFinish = {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: {
          code: 'RATE_LIMIT',
          message: 'slow down',
          status: 429,
          providerRetryAfterMs: 12_000,
          requestId: 'req-err-1',
          traceId: 'trace-err-1',
        },
      },
    }
    expect(extractFinishChunkDiagnostics(v04ErrorFinish)).toEqual({
      providerRequestId: 'req-err-1',
      providerTraceId: 'trace-err-1',
      httpStatus: 429,
      providerRetryAfterMs: 12_000,
    })

    // DSH 0.3.0-rc.4 shape: no top-level requestId/traceId, no maxTokens on max-tokens, no traceId on failure.
    const v03MaxTokensFinish = {
      type: 'finish',
      reason: { kind: 'max-tokens' },
    }
    expect(extractFinishChunkDiagnostics(v03MaxTokensFinish)).toEqual({})
    expect(extractFailureDiagnostics({
      code: 'RATE_LIMIT',
      message: 'limited',
      status: 429,
      providerRetryAfterMs: 5_000,
      requestId: 'req-03',
    })).toEqual({
      providerRequestId: 'req-03',
      httpStatus: 429,
      providerRetryAfterMs: 5_000,
    })
    // Invalid status / non-positive retryAfter are silently dropped.
    expect(extractFailureDiagnostics({
      status: 99,
      providerRetryAfterMs: -10,
      requestId: '   ',
      traceId: '',
    })).toEqual({})
  })

  it('persists and round-trips diagnostic fields and turn/step through record projections and JSONL parsing', () => {
    const msg = messageEvent({
      seq: 5,
      time: 10_000,
      messageId: 'msg-diag',
      model: 'deepseek-chat',
      provider: 'deepseek-official',
      turn: 3,
      step: 2,
      usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 20 },
    }) as unknown as {
      data: { stream?: unknown[] }
    } & SessionEvent<'assistant/message'>
    msg.data.stream = [{
      type: 'chunk',
      time: 10_000,
      chunk: {
        type: 'finish',
        reason: { kind: 'max-tokens', maxTokens: 8192 },
        requestId: 'req-msg-1',
        traceId: 'trace-msg-1',
      },
    }]
    expect(extractFinishFromStream(msg.data.stream)).toMatchObject({
      reasonKind: 'max-tokens',
      providerRequestId: 'req-msg-1',
      providerTraceId: 'trace-msg-1',
      finishMaxTokens: 8192,
    })

    const row = recordFromEvent(msg, 's1')
    expect(row).toMatchObject({
      requestId: 'msg-diag',
      providerRequestId: 'req-msg-1',
      providerTraceId: 'trace-msg-1',
      finishMaxTokens: 8192,
    })
    const reparsed = parseRecord(serializeRecord({ ...row, attemptLocation: { turn: 3, step: 2 } }))
    expect(reparsed).toEqual({ ...row, attemptLocation: { turn: 3, step: 2 } })

    // Retry and turn/end failure rows capture LlmFailure diagnostics.
    const retryEvent = {
      type: 'llm/retry',
      seq: SessionSeq(6),
      time: 11_000,
      data: {
        turn: 3,
        step: 2,
        retry: 1,
        maxRetries: 3,
        delayMs: 2_000,
        provider: 'deepseek-official',
        failure: {
          code: 'RATE_LIMIT',
          message: '429',
          status: 429,
          providerRetryAfterMs: 15_000,
          requestId: 'req-retry-1',
          traceId: 'trace-retry-1',
        },
      },
    } as unknown as SessionEvent<'llm/retry'>
    const retryRow = recordFromRetry(retryEvent, 's1', 'deepseek-chat')
    expect(retryRow).toMatchObject({
      requestId: 'failure:s1:6',
      failureCode: 'RATE_LIMIT',
      providerRequestId: 'req-retry-1',
      providerTraceId: 'trace-retry-1',
      httpStatus: 429,
      providerRetryAfterMs: 15_000,
    })
    expect(parseRecord(serializeRecord(retryRow))).toEqual(retryRow)

    const endErr = turnEndEvent({
      seq: 7,
      time: 12_000,
      turn: 4,
      reason: {
        kind: 'error',
        error: {
          code: 'SERVER_ERROR',
          message: '503',
          status: 503,
          requestId: 'req-end-1',
          traceId: 'trace-end-1',
        } as never,
      },
    })
    const endRow = recordFromTurnEnd(endErr, 's1', 'deepseek-chat', 'deepseek-official')
    expect(endRow).toMatchObject({
      httpStatus: 503,
      providerRequestId: 'req-end-1',
      providerTraceId: 'trace-end-1',
    })

    // Finished max-tokens attempt & aux record also preserve diagnostic fields.
    const attemptEvent = {
      type: 'assistant/attempt',
      seq: SessionSeq(8),
      time: 13_000,
      data: {
        turn: 5,
        step: 1,
        stream: [
          { type: 'chunk', time: 12_900, chunk: { type: 'usage', usage: { inputTokens: 80, outputTokens: 40 } } },
          {
            type: 'chunk',
            time: 13_000,
            chunk: {
              type: 'finish',
              reason: { kind: 'max-tokens', maxTokens: 2048 },
              requestId: 'req-att-1',
              traceId: 'trace-att-1',
            },
          },
        ],
      },
    } as unknown as SessionEvent<'assistant/attempt'>
    expect(recordFromFinishedAttempt(attemptEvent, 's1', 'deepseek-chat', undefined, 'deepseek-official')).toMatchObject({
      providerRequestId: 'req-att-1',
      providerTraceId: 'trace-att-1',
      finishMaxTokens: 2048,
    })

    const auxRow = recordFromAuxRequest({
      auxKind: 'session-title',
      requestId: 'aux:session-title:1:1',
      time: 14_000,
      sessionId: 's1',
      model: 'deepseek-chat',
      providerRequestId: 'req-aux-1',
      providerTraceId: 'trace-aux-1',
    })
    expect(auxRow).toMatchObject({
      providerRequestId: 'req-aux-1',
      providerTraceId: 'trace-aux-1',
    })

    // Legacy JSONL row without any new fields coerces cleanly without fabricating fields.
    const legacy = coerceRecord({
      requestId: 'old-1',
      time: 1000,
      sessionId: 's1',
      model: 'deepseek-chat',
      httpStatus: 999,
      finishMaxTokens: -1,
      turn: -2,
    })
    expect(legacy).toEqual({
      requestId: 'old-1',
      time: 1000,
      sessionId: 's1',
      model: 'deepseek-chat',
    })
  })

  it('captures live finish/failure diagnostics in RequestObserver, decorates durable rows, and surfaces them in buildSessionRequestDetails', async () => {
    const ctx = new Context()
    await provideService(ctx, 'llm')

    const observer = new RequestObserver(1)
    observer.attachLlm(ctx)
    observer.attachSessions(ctx)

    const session = { id: 's1' as SessionId } as Session
    ctx.emit('session/event', session, {
      type: 'step/start',
      seq: SessionSeq(1),
      time: 1_000,
      data: { turn: 2, step: 1 },
    } as SessionEvent)

    const options = {
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      messages: [],
      sessionId: 's1',
    } as unknown as GenerateOptions

    const chunks: StreamChunk[] = [
      { type: 'text-delta', index: 0, text: 'hello' },
      { type: 'usage', usage: { inputTokens: 200, outputTokens: 50, cacheReadTokens: 100 } },
      {
        type: 'finish',
        reason: { kind: 'max-tokens', maxTokens: 4096 } as StreamChunk extends { type: 'finish'; reason: infer R } ? R : never,
        requestId: 'req-live-1',
        traceId: 'trace-live-1',
      } as unknown as StreamChunk,
    ]
    const stream = ctx.waterfall('llm/stream', options, async function* () {
      for (const c of chunks) yield c
    })
    for await (const _ of stream) { /* consume */ }

    ctx.emit('session/event', session, messageEvent({
      seq: 2,
      time: 2_000,
      messageId: 'm-live-1',
      model: 'deepseek-chat',
      provider: 'deepseek-official',
      turn: 2,
      step: 1,
      usage: { inputTokens: 200, outputTokens: 50, cacheReadTokens: 100 },
    }))

    const baseRecord: UsageRecord = {
      requestId: 'm-live-1',
      time: 2_000,
      sessionId: 's1',
      model: 'deepseek-chat',
      usage: { inputTokens: 200, outputTokens: 50, cacheReadTokens: 100 },
    }
    const decorated = observer.decorateRecord(baseRecord)
    expect(decorated).toMatchObject({
      attemptLocation: { turn: 2, step: 1 },
      providerRequestId: 'req-live-1',
      providerTraceId: 'trace-live-1',
      finishMaxTokens: 4096,
    })

    const snap = observer.snapshot(['s1'])
    const details = buildSessionRequestDetails({
      records: [baseRecord],
      live: snap,
      pricing: {
        resolve: () => ({ model: 'deepseek-chat', slot: -1, tier: 0 }),
        rulesOf: () => undefined,
        ready: false,
      },
      asOf: 2_500,
      liveCapability: 'lifecycle',
    })
    expect(details.items).toHaveLength(1)
    expect(details.items[0]).toMatchObject({
      id: 'm-live-1',
      turn: 2,
      step: 1,
      providerRequestId: 'req-live-1',
      providerTraceId: 'trace-live-1',
      truncated: true,
      finishMaxTokens: 4096,
    })

    observer.dispose()
  })
})

describe('DSH 0.4 backend event-driven targeted cache invalidation', () => {
  it('QuotaService invalidates selectively by provider, credential ref, and settings namespace', async () => {
    const fetchCounts: Record<string, number> = { deepseek: 0, openrouter: 0 }
    const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('deepseek.com')) {
        fetchCounts.deepseek += 1
        return new Response(JSON.stringify({
          is_available: true,
          balance_infos: [{ currency: 'CNY', total_balance: String(100 + fetchCounts.deepseek), granted_balance: '0', topped_up_balance: '100' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('openrouter.ai')) {
        fetchCounts.openrouter += 1
        return new Response(JSON.stringify({
          data: { total_credits: 50, total_usage: fetchCounts.openrouter },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      throw new Error(`unexpected url ${url}`)
    }) as unknown as typeof fetch

    const magpieDetector = new MagpieDetector(() => 1_000)
    const clearMagpieSpy = vi.spyOn(magpieDetector, 'clear')

    const service = new QuotaService({
      resolveSighting: () => undefined,
      resolveSettingsNs: provider => (provider === 'deepseek-official' ? 'llm-deepseek' : 'llm-pi-ai'),
      resolveCredentials: async (provider) => {
        if (provider === 'deepseek-official') {
          return {
            apiKey: 'ds-key',
            apiKeyEnv: 'DEEPSEEK_API_KEY',
            baseUrl: 'https://api.deepseek.com',
          }
        }
        return {
          apiKey: 'or-key',
          apiKeyEnv: 'OPENROUTER_API_KEY',
          baseUrl: 'https://openrouter.ai/api/v1',
        }
      },
      fetchFn: fakeFetch,
      magpieDetector,
      now: () => 10_000,
    })

    // Populate both provider caches.
    const ds1 = await service.snapshot('s1', 'deepseek-official')
    const or1 = await service.snapshot('s1', 'openrouter')
    expect(ds1.status).toBe('ok')
    expect(or1.status).toBe('ok')
    expect(fetchCounts).toEqual({ deepseek: 1, openrouter: 1 })

    // 1. Invalidate by credential ref: only DEEPSEEK_API_KEY entry drops; openrouter stays cached.
    service.invalidateByCredentialRef('DEEPSEEK_API_KEY')
    await service.snapshot('s1', 'deepseek-official')
    await service.snapshot('s1', 'openrouter')
    expect(fetchCounts).toEqual({ deepseek: 2, openrouter: 1 })

    // 2. Invalidate by settings namespace: only llm-pi-ai drops; deepseek stays cached.
    service.invalidateBySettingsNamespace('llm-pi-ai')
    await service.snapshot('s1', 'deepseek-official')
    await service.snapshot('s1', 'openrouter')
    expect(fetchCounts).toEqual({ deepseek: 2, openrouter: 2 })
    expect(clearMagpieSpy).toHaveBeenCalledTimes(1)

    // 3. Invalidate by single provider: only openrouter drops.
    service.invalidateProvider('openrouter')
    await service.snapshot('s1', 'deepseek-official')
    await service.snapshot('s1', 'openrouter')
    expect(fetchCounts).toEqual({ deepseek: 2, openrouter: 3 })

    // 4. clearCache drops everything and clears magpie detector.
    service.clearCache()
    await service.snapshot('s1', 'deepseek-official')
    await service.snapshot('s1', 'openrouter')
    expect(fetchCounts).toEqual({ deepseek: 3, openrouter: 4 })
    expect(clearMagpieSpy).toHaveBeenCalledTimes(2)
  })

  it('token-usage-quota plugin reacts to all 5 DSH 0.4 host events and ignores unrelated settings namespaces', async () => {
    const fetchCounts: Record<string, number> = { deepseek: 0, openrouter: 0 }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('deepseek.com')) {
        fetchCounts.deepseek += 1
        return new Response(JSON.stringify({
          is_available: true,
          balance_infos: [{ currency: 'CNY', total_balance: String(10 + fetchCounts.deepseek), granted_balance: '0', topped_up_balance: '10' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('openrouter.ai')) {
        fetchCounts.openrouter += 1
        return new Response(JSON.stringify({
          data: { total_credits: 20, total_usage: fetchCounts.openrouter },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    }))

    let quotaHandler: ((req: unknown, res: unknown, peer: unknown) => Promise<void>) | undefined
    const ctx = new Context()
    await provideService(ctx, 'llm', {
      listProviders: () => [
        { id: 'deepseek-official', name: 'DeepSeek' },
        { id: 'openrouter', name: 'OpenRouter' },
      ],
      listConfigurableProviders: () => [
        { provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: 'llm-deepseek', settingsPath: [] },
        { provider: 'openrouter', displayName: 'OpenRouter', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openrouter'] },
      ],
    })
    await provideService(ctx, 'settings', {
      describe: () => [
        { ns: 'llm-deepseek', value: { apiKeyEnv: 'DEEPSEEK_API_KEY' } },
        { ns: 'llm-pi-ai', value: { providers: { openrouter: { apiKeyEnv: 'OPENROUTER_API_KEY' } } } },
      ],
      configure: () => () => {},
    })
    await provideService(ctx, 'credentials', {
      resolve: async (ref: string) => ({ value: `secret-${ref}`, source: 'file' }),
      readRecord: async () => undefined,
    })
    await provideService(ctx, 'connection', {})
    await provideService(ctx, 'webServer', {
      register: (route: { path?: string; handler?: (req: unknown, res: unknown, peer: unknown) => Promise<void> }) => {
        if (route.path === '/token-usage/quota') quotaHandler = route.handler
        return () => {}
      },
    })
    const fork = ctx.plugin(quotaPlugin, { enabled: true, intervalSec: 60 })
    await fork.ready
    await vi.waitFor(() => {
      expect(quotaHandler).toBeDefined()
    })

    const queryQuota = async (provider: string): Promise<void> => {
      let body = ''
      const res = {
        statusCode: 0,
        writeHead: (status: number) => { res.statusCode = status },
        setHeader: () => {},
        end: (chunk?: string) => { body += chunk ?? '' },
      }
      await quotaHandler?.(
        { method: 'GET', url: `/token-usage/quota?provider=${provider}`, headers: {} },
        res,
        OWNER_PEER_VERDICT.peer,
      )
      expect(res.statusCode).toBe(200)
      expect(JSON.parse(body).status).toBe('ok')
    }

    // Prime both caches.
    await queryQuota('deepseek-official')
    await queryQuota('openrouter')
    expect(fetchCounts).toEqual({ deepseek: 1, openrouter: 1 })

    // Unrelated settings namespace does NOT invalidate either provider.
    ;(ctx.emit as (e: string, ...args: unknown[]) => void)('settings/document-updated', 'ui-theme', 2)
    await queryQuota('deepseek-official')
    await queryQuota('openrouter')
    expect(fetchCounts).toEqual({ deepseek: 1, openrouter: 1 })

    // `credentials/reference-updated` invalidates only DEEPSEEK_API_KEY.
    ;(ctx.emit as (e: string, ...args: unknown[]) => void)('credentials/reference-updated', 'DEEPSEEK_API_KEY')
    await queryQuota('deepseek-official')
    await queryQuota('openrouter')
    expect(fetchCounts).toEqual({ deepseek: 2, openrouter: 1 })

    // `credentials/record-updated` for `llm-pi-ai/openrouter` invalidates only openrouter.
    ;(ctx.emit as (e: string, ...args: unknown[]) => void)('credentials/record-updated', 'llm-pi-ai/openrouter')
    await queryQuota('deepseek-official')
    await queryQuota('openrouter')
    expect(fetchCounts).toEqual({ deepseek: 2, openrouter: 2 })

    // `llm/models-updated` for `deepseek-official` invalidates only deepseek.
    ;(ctx.emit as (e: string, ...args: unknown[]) => void)('llm/models-updated', 'deepseek-official')
    await queryQuota('deepseek-official')
    await queryQuota('openrouter')
    expect(fetchCounts).toEqual({ deepseek: 3, openrouter: 2 })

    // `settings/document-updated` for `llm-pi-ai` invalidates only openrouter.
    ;(ctx.emit as (e: string, ...args: unknown[]) => void)('settings/document-updated', 'llm-pi-ai', 3)
    await queryQuota('deepseek-official')
    await queryQuota('openrouter')
    expect(fetchCounts).toEqual({ deepseek: 3, openrouter: 3 })

    // `llm/adapters-updated` invalidates all cached providers.
    ;(ctx.emit as (e: string, ...args: unknown[]) => void)('llm/adapters-updated')
    await queryQuota('deepseek-official')
    await queryQuota('openrouter')
    expect(fetchCounts).toEqual({ deepseek: 4, openrouter: 4 })

    // Custom quota credential record update does not crash and clears cache cleanly.
    const customKey = `${CUSTOM_QUOTA_CREDENTIAL_SCOPE}/${customQuotaCredentialId('openrouter')}`
    ;(ctx.emit as (e: string, ...args: unknown[]) => void)('credentials/record-updated', customKey)
    await queryQuota('openrouter')
    expect(fetchCounts.openrouter).toBe(5)

    await fork.dispose()
    vi.unstubAllGlobals()
  })

  it('main token-usage plugin refreshes providers.json immediately on llm/adapters-updated, llm/models-updated, and llm-* settings updates', async () => {
    const dir = await makeTempDir()
    let displayName = 'Initial Gateway'
    let piAiBaseUrl = 'https://api.example.com/v1'

    const ctx = new Context()
    await provideService(ctx, 'sessions', {
      list: () => [],
      get: () => undefined,
      find: () => undefined,
    })
    await provideService(ctx, 'sessionPersistence', {
      list: async () => [],
      open: async () => { throw new Error('not persisted') },
    })
    await provideService(ctx, 'llm', {
      listProviders: () => [{ id: 'my-gateway', name: displayName }],
      listConfigurableProviders: () => [{
        provider: 'my-gateway',
        displayName,
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'my-gateway'],
        defaultBaseURL: piAiBaseUrl,
      }],
    })
    await provideService(ctx, 'settings', {
      describe: () => [{
        ns: 'llm-pi-ai',
        value: { providers: { 'my-gateway': { baseUrl: piAiBaseUrl } } },
      }],
      configure: () => () => {},
    })
    const fork = ctx.plugin(mainPlugin, { path: dir, pricingUrl: 'http://127.0.0.1:1/pricing.json' })
    await fork.ready

    const store = new ProviderNameStore(dir)
    await vi.waitFor(async () => {
      expect((await store.read())['my-gateway']).toBe('Initial Gateway')
    })

    // Rename provider and fire `llm/adapters-updated`: providers.json updates immediately without any new request.
    displayName = 'Renamed Gateway'
    ;(ctx.emit as (e: string, ...args: unknown[]) => void)('llm/adapters-updated')
    await vi.waitFor(async () => {
      expect((await store.read())['my-gateway']).toBe('Renamed Gateway')
    })

    // Rename again and fire `llm/models-updated` for the route.
    displayName = 'Models Updated Gateway'
    ;(ctx.emit as (e: string, ...args: unknown[]) => void)('llm/models-updated', 'my-gateway')
    await vi.waitFor(async () => {
      expect((await store.read())['my-gateway']).toBe('Models Updated Gateway')
    })

    // Rename again and fire `settings/document-updated` for `llm-pi-ai`.
    displayName = 'Settings Updated Gateway'
    piAiBaseUrl = 'https://opencode.ai/zen/go/v1'
    ;(ctx.emit as (e: string, ...args: unknown[]) => void)('settings/document-updated', 'llm-pi-ai', 4)
    await vi.waitFor(async () => {
      expect((await store.read())['my-gateway']).toBe('Settings Updated Gateway')
    })

    await fork.dispose()
  })
})
