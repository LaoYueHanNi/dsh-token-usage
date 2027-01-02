/**
 * Quota integration tests: the plugin mounted under a real cordis context
 * with fake host services (sessions, persistence, settings, credentials,
 * llm directory, webServer) and a stubbed outbound transport — the full
 * chain from a `request/context` session event through provider tracking,
 * credential resolution, the adapter registry, the TTL cache, and the
 * `/token-usage/quota` route.
 */
import { mkdtemp } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import * as plugin from '../src/index.ts'
import * as quotaPlugin from '../src/quota/plugin.ts'
import {
  DEFAULT_GLM_AUTO_REDEEM_CONFIG,
  QUOTA_CUSTOM_CONFIG_PATH,
  QUOTA_GLM_AUTO_REDEEM_PATH,
  type CustomQuotaConfigPayload,
  type GlmAutoRedeemConfigPayload,
  type QuotaPayload,
} from '../src/wire.ts'
import { MockConnection, OWNER_PEER_VERDICT } from './helpers.ts'

/** Returns persisted sessions from a shared mutable list. */
function persistenceService(sessions: Array<{ id: string; events: unknown[] }>) {
  return class extends Service {
    constructor(ctx: Context) {
      super(ctx, 'sessionPersistence')
    }

    async list(): Promise<Array<{ header: { id: string } }>> {
      return sessions.map(session => ({ header: { id: session.id } }))
    }

    async open(id: string): Promise<{ read(): Promise<{ events: unknown[] }>; close(): Promise<void> }> {
      const session = sessions.find(candidate => candidate.id === id)
      if (session === undefined) throw new Error(`missing session ${id}`)
      return {
        read: () => Promise.resolve({ events: session.events }),
        close: () => Promise.resolve(),
      }
    }
  }
}

class MockSessions extends Service {
  constructor(ctx: Context) {
    super(ctx, 'sessions')
  }

  list(): Array<{ snapshotEvents(): readonly { type: string }[] }> {
    return []
  }
}

/**
 * Settings service whose `describe` answers any namespace another plugin
 * "registered" (the way llm-pi-ai registers its own section on a real
 * host), matching the host's SettingsForms.
 */
class FakeSettings extends Service {
  private readonly descriptors = new Map<string, { value: unknown; revision: number }>()
  readonly writable = true

  constructor(ctx: Context) {
    super(ctx, 'settings')
  }

  /** Simulate another plugin registering a namespace (its base layer). */
  declare(ns: string, section: Record<string, unknown>): void {
    this.descriptors.set(ns, { value: section, revision: 1 })
  }

  describe(): Array<{ ns: string; value?: unknown; revision?: number }> {
    return Array.from(this.descriptors.entries()).map(([ns, entry]) => ({
      ns,
      value: entry.value,
      revision: entry.revision,
    }))
  }

  async mutate(
    ns: string,
    ops: ReadonlyArray<{ op: 'set'; path: readonly string[]; value: unknown }>,
  ): Promise<void> {
    const entry = this.descriptors.get(ns) ?? { value: {}, revision: 0 }
    const root = typeof entry.value === 'object' && entry.value !== null
      ? { ...(entry.value as Record<string, unknown>) }
      : {}
    for (const op of ops) {
      if (op.op === 'set' && op.path.length === 1) {
        root[op.path[0]!] = structuredClone(op.value)
      }
    }
    this.descriptors.set(ns, { value: root, revision: entry.revision + 1 })
  }

  configure(_presentation: { auto?: boolean }, _owner?: unknown): () => void {
    return () => {}
  }
}

/** Host default model service. */
class FakeAgentDefaultModel extends Service {
  constructor(ctx: Context) {
    super(ctx, 'agentDefaultModel')
  }

  currentSelection(): { provider?: string; model?: string } {
    return { provider: 'zai-coding-cn', model: 'glm-5.2' }
  }
}

/** Credentials seam over stored references plus the newer record store. */
class FakeCredentials extends Service {
  private readonly values = new Map<string, string>()
  private readonly records = new Map<string, Record<string, unknown>>()

  constructor(ctx: Context) {
    super(ctx, 'credentials')
  }

  setValue(ref: string, value: string): void {
    this.values.set(ref, value)
  }

  setRecord(key: string, record: Record<string, unknown>): void {
    this.records.set(key, record)
  }

  async resolve(ref: { toString(): string }): Promise<{ value: string; source: string } | undefined> {
    const value = this.values.get(String(ref))
    return value === undefined ? undefined : { value, source: 'test' }
  }

  async readRecord(key: string): Promise<Record<string, unknown> | undefined> {
    return structuredClone(this.records.get(key))
  }

  async modifyRecord(
    key: string,
    mutate: (current: Record<string, unknown> | undefined) => Promise<Record<string, unknown> | undefined>,
  ): Promise<Record<string, unknown> | undefined> {
    const next = await mutate(structuredClone(this.records.get(key)))
    if (next === undefined) {
      this.records.delete(key)
    } else {
      this.records.set(key, structuredClone(next))
    }
    return structuredClone(next)
  }

  async deleteRecord(key: string): Promise<void> {
    this.records.delete(key)
  }
}

/** The llm provider directory: one configurable coding-plan route plus the account route. */
class FakeLlm extends Service {
  activeProviders: Array<{ id: string; name: string }> = []
  configurableProviders: Array<{
    provider: string
    displayName: string
    settingsNs: string
    settingsPath: string[]
    declared?: boolean
    defaultBaseURL?: string
  }> = [
    {
      provider: 'zai-coding-cn',
      displayName: 'Zhipu GLM Coding Plan',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'zai-coding-cn'],
      declared: true,
    },
    {
      provider: 'deepseek-account',
      displayName: 'DeepSeek Account',
      settingsNs: 'llm-deepseek-account',
      settingsPath: [],
      declared: true,
    },
  ]

  constructor(ctx: Context) {
    super(ctx, 'llm')
  }

  listProviders() {
    return this.activeProviders
  }

  listConfigurableProviders() {
    return this.configurableProviders
  }
}

/** Host account service: one mutable wallet snapshot, no Platform traffic. */
class FakeDeepSeekAccount extends Service {
  balance: {
    status: 'ready' | 'failed'
    value?: Array<{ currency: string; balance: string }>
    bonusWallets?: Array<{ currency: string; balance: string }>
  } | null = {
    status: 'ready',
    value: [{ currency: 'CNY', balance: '110.50' }],
    bonusWallets: [{ currency: 'CNY', balance: '8.00' }],
  }

  constructor(ctx: Context) {
    super(ctx, 'deepseekAccount')
  }

  async getBalance(): Promise<FakeDeepSeekAccount['balance']> {
    return this.balance
  }
}

/** Captures webServer route registrations instead of serving HTTP. */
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
interface Captured {
  status: number
  body: string
}

function fakeResponse(): { res: ServerResponse; captured: Captured } {
  const captured: Captured = { status: 200, body: '' }
  const res = {
    writeHead: vi.fn((status: number) => { captured.status = status }),
    end: vi.fn((body?: unknown) => {
      if (typeof body === 'string') captured.body += body
    }),
  } as unknown as ServerResponse
  return { res, captured }
}

/** A request/context event for the tracker feed. */
function contextEvent(provider: string, model: string): SessionEvent<'request/context'> {
  return {
    type: 'request/context',
    seq: SessionSeq(1),
    time: Date.now(),
    data: { provider, model },
  } as SessionEvent<'request/context'>
}

/** The Zhipu fixture the stubbed transport answers. */
const ZHIPU_BODY = JSON.stringify({
  data: {
    level: 'Max',
    limits: [
      { type: 'TOKENS_LIMIT', unit: 3, percentage: 62.5, nextResetTime: 1_780_000_000_000 },
      { type: 'TOKENS_LIMIT', unit: 6, percentage: 40, nextResetTime: 1_780_400_000_000 },
    ],
  },
})

describe('quota integration', () => {
  let host: Context | undefined
  let webServer: MockWebServer | undefined
  let settings: FakeSettings | undefined
  let credentials: FakeCredentials | undefined
  let account: FakeDeepSeekAccount | undefined
  let home: string

  /** Mount the plugin over the fake services; fetch stub answers Zhipu. */
  async function mount(config: plugin.Config = {}, options: {
    defaultProvider?: boolean
    apiKeyRef?: boolean
    apiRecord?: boolean
  } = {}): Promise<ReturnType<typeof vi.fn>> {
    const sessions: Array<{ id: string; events: unknown[] }> = []
    const next = new Context()
    await next.plugin(MockSessions)
    await next.plugin(persistenceService(sessions))
    await next.plugin(FakeSettings)
    settings = next.get('settings') as FakeSettings
    settings.declare('llm-pi-ai', { providers: { 'zai-coding-cn': { apiKeyEnv: 'ZAI_KEY' } } })
    if (options.defaultProvider) {
      await next.plugin(FakeAgentDefaultModel)
    }
    await next.plugin(FakeCredentials)
    credentials = next.get('credentials') as FakeCredentials
    if (options.apiKeyRef === true) credentials.setValue('ZAI_KEY', 'sk-live-ref')
    if (options.apiRecord === true) credentials.setRecord('llm-pi-ai/zai-coding-cn', { key: 'sk-live-record' })
    await next.plugin(FakeLlm)
    await next.plugin(FakeDeepSeekAccount)
    account = next.get('deepseekAccount') as FakeDeepSeekAccount
    await next.plugin(MockWebServer)
    await next.plugin(MockConnection)
    webServer = next.get('webServer') as MockWebServer
    const fetchMock = vi.fn(async () => new Response(ZHIPU_BODY, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await next.plugin(quotaPlugin, { ...(config.quota ?? {}) })
    host = next
    return fetchMock
  }

  /** Invoke the captured quota route handler. */
  async function callQuota(session?: string, provider?: string): Promise<Captured & { payload: QuotaPayload }> {
    expect(webServer).toBeDefined()
    const route = webServer!.routes.find(candidate => candidate.path === '/token-usage/quota')
    if (route === undefined) throw new Error('quota route not registered')
    const params = new URLSearchParams()
    if (session !== undefined) params.set('session', session)
    if (provider !== undefined) params.set('provider', provider)
    const query = params.toString()
    const { res, captured } = fakeResponse()
    await route.handler(
      { method: 'GET', headers: {}, url: `/token-usage/quota${query === '' ? '' : `?${query}`}` } as IncomingMessage,
      res,
    )
    return { ...captured, payload: JSON.parse(captured.body) as QuotaPayload }
  }

  beforeEach(async () => {
    // Isolate the plugin's data directory: the deferred start opens
    // `$DSH_HOME/token-usage`, which must never be the developer's real one.
    home = await mkdtemp(join(tmpdir(), 'token-usage-quota-'))
    vi.stubEnv('DSH_HOME', home)
  })

  afterEach(async () => {
    if (host !== undefined) {
      host.registry.delete(quotaPlugin)
      host = undefined
      webServer = undefined
      settings = undefined
      credentials = undefined
      account = undefined
    }
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('tracks the session provider, resolves credentials, and serves the normalized windows', async () => {
    const fetchMock = await mount({}, { apiKeyRef: true })
    host!.emit('session/event', { id: 's1' }, contextEvent('zai-coding-cn', 'glm-5.2'))

    const { payload, status } = await callQuota('s1')
    expect(status).toBe(200)
    expect(payload).toMatchObject({
      status: 'ok',
      provider: 'zai-coding-cn',
      providerName: 'Zhipu GLM Coding Plan',
      adapterId: 'zhipu-coding-plan',
      planTier: 'Max',
      windows: [
        { tier: 'five_hour', usedPercent: 62.5 },
        { tier: 'weekly', usedPercent: 40 },
      ],
    })
    // The credential came through the seam and the key rode the Zhipu
    // header WITHOUT the Bearer prefix (2 parallel requests: quota + reset cards).
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const call = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(String(call[0])).toBe('https://open.bigmodel.cn/api/monitor/usage/quota/limit')
    expect((call[1].headers as Record<string, string>).authorization).toBe('sk-live-ref')

    // The TTL cache serves the second poll from memory.
    await callQuota('s1')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('falls back to the record store when the reference layer holds nothing', async () => {
    const fetchMock = await mount({}, { apiRecord: true })
    host!.emit('session/event', { id: 's1' }, contextEvent('zai-coding-cn', 'glm-5.2'))
    const { payload } = await callQuota('s1')
    expect(payload.status).toBe('ok')
    const call = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect((call[1].headers as Record<string, string>).authorization).toBe('sk-live-record')
  })

  it('falls back to the default model selection for a session with no activity', async () => {
    const fetchMock = await mount({}, { apiKeyRef: true, defaultProvider: true })
    const { payload } = await callQuota('fresh-session')
    expect(payload.status).toBe('ok')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('honors the chip-selection provider hint without any session activity', async () => {
    const fetchMock = await mount({}, { apiKeyRef: true })
    // No session events, no default selection — the model chip's hint alone
    // resolves the provider (the button appears the moment the user picks
    // a provider, before any request is sent).
    const { payload } = await callQuota('s1', 'zai-coding-cn')
    expect(payload).toMatchObject({ status: 'ok', provider: 'zai-coding-cn' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('answers no-provider before any activity when no default exists', async () => {
    const fetchMock = await mount({}, { apiKeyRef: true })
    const { payload } = await callQuota('s1')
    expect(payload).toEqual({ status: 'no-provider', intervalSec: 60 })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('answers the no-credential error when no layer holds a key', async () => {
    const fetchMock = await mount()
    host!.emit('session/event', { id: 's1' }, contextEvent('zai-coding-cn', 'glm-5.2'))
    const { payload } = await callQuota('s1')
    expect(payload).toMatchObject({
      status: 'error',
      provider: 'zai-coding-cn',
      error: { kind: 'no-credential', message: 'ZAI_KEY' },
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('serves the disabled variant without querying or touching credentials when the config turns the feature off', async () => {
    const fetchMock = await mount({ quota: { enabled: false } }, { apiKeyRef: true, apiRecord: true })
    const resolveSpy = vi.spyOn(credentials!, 'resolve')
    const readRecordSpy = vi.spyOn(credentials!, 'readRecord')
    host!.emit('session/event', { id: 's1' }, contextEvent('zai-coding-cn', 'glm-5.2'))
    const { payload } = await callQuota('s1')
    expect(payload).toEqual({ status: 'disabled', intervalSec: 60 })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(resolveSpy).not.toHaveBeenCalled()
    expect(readRecordSpy).not.toHaveBeenCalled()
  })

  it('isolates the main plugin from credentials and the quota route when token-usage-quota is not mounted', async () => {
    const isolated = new Context()
    await isolated.plugin(MockSessions)
    await isolated.plugin(persistenceService([]))
    await isolated.plugin(FakeCredentials)
    const isolatedCreds = isolated.get('credentials') as FakeCredentials
    const resolveSpy = vi.spyOn(isolatedCreds, 'resolve')
    const readRecordSpy = vi.spyOn(isolatedCreds, 'readRecord')
    await isolated.plugin(MockWebServer)
    await isolated.plugin(MockConnection)
    const isolatedWeb = isolated.get('webServer') as MockWebServer

    await isolated.plugin(plugin, {})
    try {
      expect(isolatedWeb.routes.some(route => route.path === '/token-usage/quota')).toBe(false)
      expect(resolveSpy).not.toHaveBeenCalled()
      expect(readRecordSpy).not.toHaveBeenCalled()
    } finally {
      isolated.registry.delete(plugin)
    }
  })

  it('stamps the configured poll cadence on enabled payloads', async () => {
    const fetchMock = await mount({ quota: { intervalSec: 15 } }, { apiKeyRef: true, defaultProvider: true })
    const { payload } = await callQuota('fresh-session')
    expect(payload).toMatchObject({ status: 'ok', intervalSec: 15 })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('serves the signed-in DeepSeek account balance without an API key', async () => {
    const fetchMock = await mount()
    const { payload } = await callQuota('s1', 'deepseek-account')
    expect(payload).toMatchObject({
      status: 'ok',
      provider: 'deepseek-account',
      providerName: 'DeepSeek Account',
      adapterId: 'deepseek-account',
      windows: [
        { tier: 'balance', remainingValue: 110.5, unit: 'cny', balanceKind: 'recharge' },
        { tier: 'balance', remainingValue: 8, unit: 'cny', balanceKind: 'bonus' },
      ],
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports signed-out when the DeepSeek account grant is absent', async () => {
    const fetchMock = await mount()
    account!.balance = null
    const { payload } = await callQuota('s1', 'deepseek-account')
    expect(payload).toMatchObject({
      status: 'error',
      provider: 'deepseek-account',
      error: { kind: 'signed-out' },
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('answers unsupported for a provider with no adapter', async () => {
    const fetchMock = await mount({}, { apiKeyRef: true })
    host!.emit('session/event', { id: 's1' }, contextEvent('anthropic', 'claude-sonnet-4'))
    const { payload } = await callQuota('s1')
    expect(payload).toEqual({
      status: 'unsupported',
      provider: 'anthropic',
      intervalSec: 60,
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('lists custom declared routes and active adapted built-in providers while excluding unadapted built-ins', async () => {
    await mount()
    const llm = host!.get('llm') as FakeLlm
    llm.activeProviders = [
      { id: 'qwen-token-plan-individual-cn', name: 'Qwen Token Plan Individual CN' },
      { id: 'qwen-token-plan-cn', name: 'Qwen Token Plan CN' },
      { id: 'xiaomi-token-plan-cn', name: 'Xiaomi Token Plan CN' },
      { id: 'deepseek-official', name: 'DeepSeek API' },
      { id: 'magpie', name: 'Magpie' },
    ]
    llm.configurableProviders = [
      {
        provider: 'qwen-token-plan-individual-cn',
        displayName: 'Qwen Token Plan Individual CN',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'qwen-token-plan-individual-cn'],
        declared: false,
        defaultBaseURL: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
      },
      {
        provider: 'qwen-token-plan-cn',
        displayName: 'Qwen Token Plan CN',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'qwen-token-plan-cn'],
        declared: false,
        defaultBaseURL: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      },
      {
        // Adapted built-in route that is NOT active in llm.listProviders() must stay hidden.
        provider: 'qwen-token-plan-individual',
        displayName: 'Qwen Token Plan Individual',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'qwen-token-plan-individual'],
        declared: false,
        defaultBaseURL: 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
      },
      {
        // Active built-in token plan that no custom quota template adapts must stay hidden.
        provider: 'xiaomi-token-plan-cn',
        displayName: 'Xiaomi Token Plan CN',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'xiaomi-token-plan-cn'],
        declared: false,
        defaultBaseURL: 'https://token-plan-cn.xiaomimimo.com/v1',
      },
      {
        // Active built-in official route (declared omitted) must stay hidden.
        provider: 'deepseek-official',
        displayName: 'DeepSeek API',
        settingsNs: 'llm-deepseek',
        settingsPath: [],
      },
      {
        // User-declared custom route is always selectable.
        provider: 'magpie',
        displayName: 'Magpie',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'magpie'],
        declared: true,
      },
    ]

    const route = webServer!.routes.find(item => item.path === QUOTA_CUSTOM_CONFIG_PATH)
    expect(route).toBeDefined()
    const { res, captured } = fakeResponse()
    const req = {
      method: 'GET',
      url: QUOTA_CUSTOM_CONFIG_PATH,
      headers: {},
    } as IncomingMessage
    await route!.handler(req, res)

    expect(captured.status).toBe(200)
    const payload = JSON.parse(captured.body) as CustomQuotaConfigPayload
    expect(payload.status).toBe('ok')
    if (payload.status === 'ok') {
      expect(payload.providers).toEqual([
        {
          provider: 'magpie',
          displayName: 'Magpie',
        },
        {
          provider: 'qwen-token-plan-cn',
          displayName: 'Qwen Token Plan CN',
          baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
          suggestedTemplate: 'aliyun-bailian-token-plan',
          suggestedParams: { region: 'cn-beijing' },
        },
        {
          provider: 'qwen-token-plan-individual-cn',
          displayName: 'Qwen Token Plan Individual CN',
          baseUrl: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
          suggestedTemplate: 'aliyun-bailian-token-plan',
          suggestedParams: { region: 'cn-beijing' },
        },
      ])
    }
  })

  it('reflects external volatile updates and unsets after local route saves without locking stale overrides', async () => {
    const next = new Context()
    await next.plugin(MockSessions)
    await next.plugin(persistenceService([]))
    await next.plugin(FakeSettings)
    settings = next.get('settings') as FakeSettings
    settings.declare('token-usage-quota', {})
    await next.plugin(FakeCredentials)
    await next.plugin(FakeLlm)
    await next.plugin(FakeDeepSeekAccount)
    await next.plugin(MockWebServer)
    await next.plugin(MockConnection)
    webServer = next.get('webServer') as MockWebServer
    const fork = await next.plugin(quotaPlugin, {})
    host = next

    const fiber = fork as unknown as { config: quotaPlugin.QuotaPluginConfig }
    const setFiberConfig = (update: Partial<quotaPlugin.QuotaPluginConfig>, emitPaths?: readonly (readonly string[])[]): void => {
      fiber.config = { ...fiber.config, ...update }
      if (emitPaths !== undefined) {
        ;(fork.ctx.emit as (event: string, ...args: unknown[]) => void)('loader/volatile-update', emitPaths)
      }
    }

    const jsonReq = (path: string, method: 'GET' | 'PUT', body?: unknown): IncomingMessage => {
      const text = body === undefined ? '' : JSON.stringify(body)
      return {
        method,
        url: path,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        async *[Symbol.asyncIterator]() {
          if (text !== '') yield Buffer.from(text, 'utf8')
        },
      } as unknown as IncomingMessage
    }

    const customRoute = webServer.routes.find(item => item.path === QUOTA_CUSTOM_CONFIG_PATH)!
    const glmRoute = webServer.routes.find(item => item.path === QUOTA_GLM_AUTO_REDEEM_PATH)!

    const getCustom = async (): Promise<CustomQuotaConfigPayload> => {
      const { res, captured } = fakeResponse()
      await customRoute.handler(jsonReq(QUOTA_CUSTOM_CONFIG_PATH, 'GET'), res)
      expect(captured.status).toBe(200)
      return JSON.parse(captured.body) as CustomQuotaConfigPayload
    }
    const getGlm = async (): Promise<GlmAutoRedeemConfigPayload> => {
      const { res, captured } = fakeResponse()
      await glmRoute.handler(jsonReq(QUOTA_GLM_AUTO_REDEEM_PATH, 'GET'), res)
      expect(captured.status).toBe(200)
      return JSON.parse(captured.body) as GlmAutoRedeemConfigPayload
    }

    // 1. Save a custom rule and enable GLM auto-redeem locally (volatile still unprojected).
    {
      const { res, captured } = fakeResponse()
      await customRoute.handler(jsonReq(QUOTA_CUSTOM_CONFIG_PATH, 'PUT', {
        provider: 'ark-custom',
        template: 'volcengine-coding-plan',
        enabled: true,
        params: { region: 'cn-beijing' },
        secrets: { accessKeyId: 'AK_TEST', secretAccessKey: 'SK_TEST' },
      }), res)
      expect(captured.status).toBe(200)
    }
    {
      const { res, captured } = fakeResponse()
      await glmRoute.handler(jsonReq(QUOTA_GLM_AUTO_REDEEM_PATH, 'PUT', {
        enabled: true,
        before: '6h',
      }), res)
      expect(captured.status).toBe(200)
    }

    // Read-after-write sees both locally committed values before volatile projection lands.
    const afterLocalCustom = await getCustom()
    expect(afterLocalCustom.status).toBe('ok')
    if (afterLocalCustom.status === 'ok') {
      expect(afterLocalCustom.entries.map(r => r.provider)).toEqual(['ark-custom'])
    }
    const afterLocalGlm = await getGlm()
    expect(afterLocalGlm).toMatchObject({ status: 'ok', config: { enabled: true, before: '6h' } })

    // 2. Scoped volatile-update for `glmAutoRedeem` unset (back to undefined) resets GLM to default
    //    without clobbering the still-unprojected local `customQuotas` override.
    setFiberConfig({ glmAutoRedeem: undefined }, [['glmAutoRedeem']])
    expect(await getGlm()).toMatchObject({ status: 'ok', config: DEFAULT_GLM_AUTO_REDEEM_CONFIG })
    const customStillKept = await getCustom()
    expect(customStillKept.status).toBe('ok')
    if (customStillKept.status === 'ok') {
      expect(customStillKept.entries.map(r => r.provider)).toEqual(['ark-custom'])
    }

    // 3. Direct external change on a volatile wrapper is detected immediately on read, even without an event.
    let liveCustom: quotaPlugin.QuotaPluginConfig['customQuotas'] = {
      'ark-external': { template: 'volcengine-agent-plan', enabled: true, params: { region: 'cn-shanghai' } },
    }
    setFiberConfig({ customQuotas: { get: () => liveCustom } as never })
    const afterExternalUpdate = await getCustom()
    expect(afterExternalUpdate.status).toBe('ok')
    if (afterExternalUpdate.status === 'ok') {
      expect(afterExternalUpdate.entries.map(r => r.provider)).toEqual(['ark-external'])
    }

    // 4. Local save again followed by external unset to `undefined` + volatile-update cleanly clears rules.
    {
      const { res, captured } = fakeResponse()
      await customRoute.handler(jsonReq(QUOTA_CUSTOM_CONFIG_PATH, 'PUT', {
        provider: 'ark-local-2',
        template: 'volcengine-coding-plan',
        enabled: true,
        params: { region: 'cn-beijing' },
        secrets: { accessKeyId: 'AK_TEST_2', secretAccessKey: 'SK_TEST_2' },
      }), res)
      expect(captured.status).toBe(200)
    }
    liveCustom = undefined
    ;(fork.ctx.emit as (event: string, ...args: unknown[]) => void)('loader/volatile-update', [['customQuotas']])
    const afterExternalClear = await getCustom()
    expect(afterExternalClear.status).toBe('ok')
    if (afterExternalClear.status === 'ok') {
      expect(afterExternalClear.entries).toEqual([])
    }
  })
})
