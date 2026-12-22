/**
 * Custom per-provider quota lookup tests:
 * - Volcengine OpenAPI V4 HMAC-SHA256 signing vector & invariants;
 * - Coding Plan (`GetCodingPlanUsage`) & Agent Plan (`GetAFPUsage`) parsing and error handling;
 * - Base-URL suggestion & region extraction;
 * - CustomQuotaManager secure credential storage, delete cleanup, and draft live testing;
 * - QuotaService integration: enabled lookup, disabled zero-credential / zero-network isolation,
 *   multi-account deduplication, and failure isolation from other providers;
 * - HTTP route handlers for `/token-usage/quota/custom` and `/token-usage/quota/custom/test`.
 */

import { createHmac, createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { isCredentialKeySegment, type CredentialKey, type CredentialRecord } from '@deepseek-ai/dsh-credentials'
import type { CustomQuotaConfigMap } from '../src/wire.ts'
import {
  buildVolcengineCanonicalQuery,
  formatVolcengineDate,
  normalizeVolcengineRegion,
  signVolcengineOpenApiRequest,
  VOLCENGINE_ARK_API_VERSION,
  VOLCENGINE_ARK_SERVICE,
  VOLCENGINE_CONTENT_TYPE,
  VOLCENGINE_OPENAPI_HOST,
} from '../src/quota/volcengine-sigv4.ts'
import {
  customQuotaCredentialId,
  extractVolcengineRegionFromBaseUrl,
  parseVolcengineAgentPlanResponse,
  parseVolcengineCodingPlanResponse,
  resolveCustomQuotaTemplate,
  suggestCustomQuotaTemplate,
} from '../src/quota/custom-templates.ts'
import {
  createCustomQuotaCredentialStore,
  CustomQuotaConfigError,
  CustomQuotaManager,
  type HostCredentialRecordsLike,
} from '../src/quota/custom-store.ts'
import { QuotaService } from '../src/quota/quota-service.ts'
import { createCustomQuotaConfigRoute, createCustomQuotaTestRoute } from '../src/quota/quota-route.ts'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function makeFakeMemoryHostCredentials(): {
  service: HostCredentialRecordsLike
  records: Map<string, CredentialRecord>
  readSpy: ReturnType<typeof vi.fn>
  modifySpy: ReturnType<typeof vi.fn>
  deleteSpy: ReturnType<typeof vi.fn>
} {
  const records = new Map<string, CredentialRecord>()
  const readSpy = vi.fn(async (key: CredentialKey) => records.get(String(key)))
  const modifySpy = vi.fn(async (
    key: CredentialKey,
    mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>,
  ) => {
    const next = await mutate(records.get(String(key)))
    if (next !== undefined) records.set(String(key), next)
    return next
  })
  const deleteSpy = vi.fn(async (key: CredentialKey) => {
    records.delete(String(key))
  })
  return {
    service: { readRecord: readSpy, modifyRecord: modifySpy, deleteRecord: deleteSpy },
    records,
    readSpy,
    modifySpy,
    deleteSpy,
  }
}

describe('volcengine-sigv4', () => {
  it('computes the exact Volcengine V4 HMAC-SHA256 signature using bare SK (no AWS4 prefix)', () => {
    const now = new Date('2026-01-08T07:23:36.000Z')
    const query = buildVolcengineCanonicalQuery({
      Version: VOLCENGINE_ARK_API_VERSION,
      Action: 'GetCodingPlanUsage',
      Region: 'cn-beijing',
    })
    expect(query).toBe('Action=GetCodingPlanUsage&Region=cn-beijing&Version=2024-01-01')

    const signed = signVolcengineOpenApiRequest({
      accessKeyId: 'AKLT_TEST_ID',
      secretAccessKey: 'SK_TEST_SECRET',
      region: 'cn-beijing',
      canonicalQuery: query,
      body: '{}',
      now,
    })

    // Independently recompute the exact Volcengine V4 derivation.
    const { xDate, shortDate } = formatVolcengineDate(now)
    expect(xDate).toBe('20260108T072336Z')
    expect(shortDate).toBe('20260108')
    const bodyHash = createHash('sha256').update('{}', 'utf8').digest('hex')
    const canonicalRequest = [
      'POST',
      '/',
      query,
      `content-type:${VOLCENGINE_CONTENT_TYPE}\nhost:${VOLCENGINE_OPENAPI_HOST}\nx-content-sha256:${bodyHash}\nx-date:${xDate}\n`,
      'content-type;host;x-content-sha256;x-date',
      bodyHash,
    ].join('\n')
    const scope = `${shortDate}/cn-beijing/${VOLCENGINE_ARK_SERVICE}/request`
    const stringToSign = [
      'HMAC-SHA256',
      xDate,
      scope,
      createHash('sha256').update(canonicalRequest, 'utf8').digest('hex'),
    ].join('\n')
    const kDate = createHmac('sha256', 'SK_TEST_SECRET').update(shortDate, 'utf8').digest()
    const kRegion = createHmac('sha256', kDate).update('cn-beijing', 'utf8').digest()
    const kService = createHmac('sha256', kRegion).update('ark', 'utf8').digest()
    const kSigning = createHmac('sha256', kService).update('request', 'utf8').digest()
    const expectedSig = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex')

    expect(signed.xDate).toBe('20260108T072336Z')
    expect(signed.xContentSha256).toBe(bodyHash)
    expect(signed.authorization).toBe(
      `HMAC-SHA256 Credential=AKLT_TEST_ID/${scope}, SignedHeaders=content-type;host;x-content-sha256;x-date, Signature=${expectedSig}`,
    )
  })

  it('rejects malformed region values with unsafe characters', () => {
    expect(normalizeVolcengineRegion(undefined)).toBe('cn-beijing')
    expect(normalizeVolcengineRegion('ap-southeast')).toBe('ap-southeast')
    expect(() => normalizeVolcengineRegion('cn-beijing&evil=1')).toThrow(/Invalid Volcengine region/)
  })
})

describe('custom-templates: Volcengine Ark Coding Plan & Agent Plan', () => {
  it('suggests templates and extracts regions from Ark plan endpoints only', () => {
    expect(suggestCustomQuotaTemplate('https://ark.cn-beijing.volces.com/api/coding/v3')).toEqual({
      template: 'volcengine-coding-plan',
      params: { region: 'cn-beijing' },
    })
    expect(suggestCustomQuotaTemplate('https://ark.ap-southeast.bytepluses.com/api/coding/v3')).toEqual({
      template: 'volcengine-coding-plan',
      params: { region: 'ap-southeast' },
    })
    expect(suggestCustomQuotaTemplate('https://ark.cn-beijing.volces.com/api/plan/v3')).toEqual({
      template: 'volcengine-agent-plan',
      params: { region: 'cn-beijing' },
    })
    expect(suggestCustomQuotaTemplate('https://ark.cn-beijing.volces.com/api/v3')).toBeUndefined()
    expect(extractVolcengineRegionFromBaseUrl('https://ark.cn-shanghai.volces.com/api/coding/v3')).toBe('cn-shanghai')
  })

  it('maps arbitrary provider names to valid DSH credentialKey segments', () => {
    for (const provider of ['volc-coding', 'My_Volc_01', '火山方舟/工作账号']) {
      const id = customQuotaCredentialId(provider)
      expect(isCredentialKeySegment(id)).toBe(true)
    }
    expect(customQuotaCredentialId('a')).not.toBe(customQuotaCredentialId('b'))
  })

  it('parses GetCodingPlanUsage windows with second timestamps in canonical order', () => {
    const result = parseVolcengineCodingPlanResponse({
      Result: {
        UpdateTimestamp: 1758100000000,
        QuotaUsage: [
          { Level: 'monthly', Percent: 12.345, ResetTimestamp: 1760500000 },
          { Level: 'session', Percent: '10.5', ResetTimestamp: 1758100000 },
          { Level: 'weekly', Percent: 24, ResetTimestamp: 1758600000 },
        ],
      },
    })
    expect(result.windows).toEqual([
      { tier: 'five_hour', name: '5h', usedPercent: 10.5, resetAt: 1758100000_000 },
      { tier: 'weekly', name: 'Weekly', usedPercent: 24, resetAt: 1758600000_000 },
      { tier: 'monthly', name: 'Monthly', usedPercent: 12.35, resetAt: 1760500000_000 },
    ])
  })

  it('fails clearly when Coding Plan is unsubscribed or reclaimed', () => {
    expect(() => parseVolcengineCodingPlanResponse({
      Result: { Status: 'Reclaimed', QuotaUsage: [] },
    })).toThrow(/Reclaimed/)
  })

  it('parses GetAFPUsage windows with Used/Quota and millisecond timestamps', () => {
    const result = parseVolcengineAgentPlanResponse({
      Result: {
        PlanType: 'Medium',
        AFPFiveHour: { Used: 2500, Quota: 10000, ResetTime: 1758100000000 },
        AFPWeekly: { Used: 12500, Quota: 50000, ResetTime: 1758600000000 },
        AFPMonthly: { Used: 50000, Quota: 200000, ResetTime: 1760500000000 },
      },
    })
    expect(result.planTier).toBe('Medium')
    expect(result.windows).toEqual([
      { tier: 'five_hour', name: '5h', usedPercent: 25, used: 2500, total: 10000, resetAt: 1758100000000 },
      { tier: 'weekly', name: 'Weekly', usedPercent: 25, used: 12500, total: 50000, resetAt: 1758600000000 },
      { tier: 'monthly', name: 'Monthly', usedPercent: 25, used: 50000, total: 200000, resetAt: 1760500000000 },
    ])
  })

  it('maps Volcengine control-plane auth errors (e.g. SignatureDoesNotMatch / AccessDenied) to auth kind', async () => {
    const template = resolveCustomQuotaTemplate('volcengine-coding-plan')!
    const fetchFn = vi.fn(async () => jsonResponse({
      ResponseMetadata: {
        Error: { Code: 'AccessDenied', Message: 'User is not authorized to perform ark:GetCodingPlanUsage' },
      },
    }, 400))

    await expect(template.query({
      provider: 'volc-coding',
      params: { region: 'cn-beijing' },
      secrets: { accessKeyId: 'AK1', secretAccessKey: 'SK1' },
      fetchFn: fetchFn as unknown as typeof fetch,
    })).rejects.toMatchObject({
      kind: 'auth',
      reason: 'forbidden',
      providerCode: 'AccessDenied',
    })
  })
})

describe('CustomQuotaManager: credentials isolation, delete cleanup, and draft testing', () => {
  it('stores secrets exclusively in host credentials, never echoes plaintext, and cleans up on delete', async () => {
    let storedRules: CustomQuotaConfigMap = {}
    const hostCreds = makeFakeMemoryHostCredentials()
    const credentialStore = createCustomQuotaCredentialStore(() => hostCreds.service)
    const onRulesChanged = vi.fn()
    const fetchFn = vi.fn(async () => jsonResponse({
      Result: {
        QuotaUsage: [
          { Level: 'session', Percent: 15, ResetTimestamp: 1758100000 },
          { Level: 'weekly', Percent: 30, ResetTimestamp: 1758600000 },
          { Level: 'monthly', Percent: 5, ResetTimestamp: 1760500000 },
        ],
      },
    }))

    const manager = new CustomQuotaManager({
      readRules: () => storedRules,
      writeRules: async next => { storedRules = next },
      isSettingsWritable: () => true,
      credentialStore,
      listActiveProviders: async () => [
        {
          provider: 'ark-coding-plan-cn',
          displayName: 'Ark Coding Plan',
          baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
        },
      ],
      onRulesChanged,
      fetchFn: fetchFn as unknown as typeof fetch,
    })

    // 1. Live test with draft secrets before saving: must NOT write to credentials or settings.
    const draftTest = await manager.testRule({
      provider: 'ark-coding-plan-cn',
      template: 'volcengine-coding-plan',
      params: { region: 'cn-beijing' },
      secrets: { accessKeyId: 'AK_DRAFT', secretAccessKey: 'SK_DRAFT' },
    })
    expect(draftTest.status).toBe('ok')
    if (draftTest.status === 'ok') {
      expect(draftTest.windows).toHaveLength(3)
    }
    expect(hostCreds.modifySpy).not.toHaveBeenCalled()
    expect(storedRules).toEqual({})

    // 2. Save rule + secrets: secrets land in credentials, settings keep non-secret fields only.
    const saved = await manager.saveRule({
      provider: 'ark-coding-plan-cn',
      template: 'volcengine-coding-plan',
      enabled: true,
      params: { region: 'cn-beijing' },
      secrets: { accessKeyId: 'AK_SAVED', secretAccessKey: 'SK_SAVED' },
    })
    expect(saved.status).toBe('ok')
    expect(JSON.stringify(saved)).not.toContain('AK_SAVED')
    expect(JSON.stringify(saved)).not.toContain('SK_SAVED')
    expect(JSON.stringify(storedRules)).not.toContain('AK_SAVED')
    expect(JSON.stringify(storedRules)).not.toContain('SK_SAVED')
    if (saved.status === 'ok') {
      expect(saved.entries).toEqual([
        {
          provider: 'ark-coding-plan-cn',
          template: 'volcengine-coding-plan',
          enabled: true,
          params: { region: 'cn-beijing' },
          secretsConfigured: { accessKeyId: true, secretAccessKey: true },
        },
      ])
    }
    expect(hostCreds.records.size).toBe(1)
    expect(onRulesChanged).toHaveBeenCalledTimes(1)

    // 3. Test without re-typing secrets falls back to stored secrets.
    const storedTest = await manager.testRule({
      provider: 'ark-coding-plan-cn',
      template: 'volcengine-coding-plan',
      params: { region: 'cn-beijing' },
    })
    expect(storedTest.status).toBe('ok')

    // 4. Toggling enabled=false keeps stored credentials intact for re-enabling.
    const toggledOff = await manager.saveRule({
      provider: 'ark-coding-plan-cn',
      template: 'volcengine-coding-plan',
      enabled: false,
      params: { region: 'cn-beijing' },
    })
    expect(hostCreds.records.size).toBe(1)
    if (toggledOff.status === 'ok') {
      expect(toggledOff.entries[0]?.enabled).toBe(false)
      expect(toggledOff.entries[0]?.secretsConfigured).toEqual({ accessKeyId: true, secretAccessKey: true })
    }

    // 5. Deleting rule thoroughly removes BOTH settings rule AND stored credential record.
    const deleted = await manager.deleteRule('ark-coding-plan-cn')
    expect(hostCreds.deleteSpy).toHaveBeenCalledTimes(1)
    expect(hostCreds.records.size).toBe(0)
    expect(storedRules).toEqual({})
    if (deleted.status === 'ok') {
      expect(deleted.entries).toEqual([])
    }
  })

  it('refuses secret writes with 503 when host credentials lack modifyRecord (never downgrades to settings)', async () => {
    let storedRules: CustomQuotaConfigMap = {}
    const readOnlyStore = createCustomQuotaCredentialStore(() => ({ readRecord: async () => undefined }))
    const manager = new CustomQuotaManager({
      readRules: () => storedRules,
      writeRules: async next => { storedRules = next },
      isSettingsWritable: () => true,
      credentialStore: readOnlyStore,
      listActiveProviders: async () => [],
    })

    await expect(manager.saveRule({
      provider: 'volc-coding',
      template: 'volcengine-coding-plan',
      enabled: true,
      secrets: { accessKeyId: 'AK', secretAccessKey: 'SK' },
    })).rejects.toMatchObject({ status: 503, code: 'credentials-unwritable' })
    expect(storedRules).toEqual({})
  })
})

describe('QuotaService custom rule integration & disabled isolation', () => {
  it('queries Volcengine Coding Plan when enabled and skips credentials + fetch completely when disabled', async () => {
    let enabled = true
    const readCustomSecrets = vi.fn(async () => ({
      template: 'volcengine-coding-plan',
      secrets: { accessKeyId: 'AK_1', secretAccessKey: 'SK_1' },
    }))
    const resolveCredentials = vi.fn(async (provider: string) => ({
      displayName: provider === 'volc-coding' ? '火山方舟 Coding Plan' : provider,
      baseUrl: provider === 'volc-coding' ? 'https://ark.cn-beijing.volces.com/api/coding/v3' : undefined,
    }))
    const fetchFn = vi.fn(async () => jsonResponse({
      Result: {
        QuotaUsage: [
          { Level: 'session', Percent: 18, ResetTimestamp: 1758100000 },
          { Level: 'weekly', Percent: 42, ResetTimestamp: 1758600000 },
          { Level: 'monthly', Percent: 9, ResetTimestamp: 1760500000 },
        ],
      },
    }))

    const service = new QuotaService({
      resolveSighting: () => ({ provider: 'volc-coding' }),
      resolveCredentials,
      listProviders: () => [{ provider: 'volc-coding', active: true }],
      resolveCustomRule: provider => provider === 'volc-coding'
        ? { template: 'volcengine-coding-plan', enabled, params: { region: 'cn-beijing' } }
        : undefined,
      listCustomProviders: () => ['volc-coding'],
      readCustomSecrets,
      fetchFn: fetchFn as unknown as typeof fetch,
    })

    // Enabled: returns 3 normalized windows in both snapshot() and snapshotAll().
    const single = await service.snapshot('sess-1')
    expect(single.status).toBe('ok')
    if (single.status === 'ok') {
      expect(single.adapterId).toBe('volcengine-coding-plan')
      expect(single.windows.map(w => w.tier)).toEqual(['five_hour', 'weekly', 'monthly'])
    }
    const overview = await service.snapshotAll()
    expect(overview.status).toBe('ok')
    if (overview.status === 'ok') {
      expect(overview.items).toHaveLength(1)
      expect(overview.items[0]?.provider).toBe('volc-coding')
    }

    // Disabled: zero credential reads and zero outbound network requests.
    enabled = false
    service.clearCache()
    readCustomSecrets.mockClear()
    resolveCredentials.mockClear()
    fetchFn.mockClear()

    const disabledSingle = await service.snapshot('sess-1')
    expect(disabledSingle.status).toBe('unsupported')
    const disabledOverview = await service.snapshotAll()
    expect(disabledOverview.status).toBe('ok')
    if (disabledOverview.status === 'ok') {
      expect(disabledOverview.items).toEqual([])
    }
    expect(readCustomSecrets).not.toHaveBeenCalled()
    expect(resolveCredentials).not.toHaveBeenCalled()
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('isolates custom provider failures from other providers and keeps separate cards for distinct accounts', async () => {
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('Region=cn-shanghai')) {
        return jsonResponse({ ResponseMetadata: { Error: { Code: 'AccessDenied', Message: 'denied' } } }, 403)
      }
      return jsonResponse({
        Result: {
          QuotaUsage: [
            { Level: 'session', Percent: 20, ResetTimestamp: 1758100000 },
          ],
        },
      })
    })

    const service = new QuotaService({
      resolveSighting: () => undefined,
      resolveCredentials: async provider => ({ displayName: provider }),
      listProviders: () => [
        { provider: 'volc-personal', active: true },
        { provider: 'volc-work', active: true },
      ],
      resolveCustomRule: (provider) => {
        if (provider === 'volc-personal') return { template: 'volcengine-coding-plan', enabled: true, params: { region: 'cn-beijing' } }
        if (provider === 'volc-work') return { template: 'volcengine-coding-plan', enabled: true, params: { region: 'cn-shanghai' } }
        return undefined
      },
      listCustomProviders: () => ['volc-personal', 'volc-work'],
      readCustomSecrets: async (provider) => ({
        template: 'volcengine-coding-plan',
        secrets: provider === 'volc-personal'
          ? { accessKeyId: 'AK_P', secretAccessKey: 'SK_P' }
          : { accessKeyId: 'AK_W', secretAccessKey: 'SK_W' },
      }),
      fetchFn: fetchFn as unknown as typeof fetch,
    })

    const overview = await service.snapshotAll()
    expect(overview.status).toBe('ok')
    if (overview.status === 'ok') {
      expect(overview.items).toHaveLength(2)
      const personal = overview.items.find(item => item.provider === 'volc-personal')
      const work = overview.items.find(item => item.provider === 'volc-work')
      expect(personal?.status).toBe('ok')
      expect(work?.status).toBe('error')
    }
  })
})

describe('custom quota HTTP routes', () => {
  function streamReq(method: string, url: string, body?: unknown): IncomingMessage {
    const stream = Readable.from(body === undefined ? [] : [JSON.stringify(body)])
    return Object.assign(stream, { method, url, headers: {} }) as unknown as IncomingMessage
  }

  function captureRes(): { res: ServerResponse; status: () => number; body: () => unknown } {
    let statusCode = 200
    let text = ''
    const res = {
      writeHead: vi.fn((code: number) => { statusCode = code }),
      end: vi.fn((chunk?: unknown) => { if (typeof chunk === 'string') text += chunk }),
    } as unknown as ServerResponse
    return {
      res,
      status: () => statusCode,
      body: () => (text === '' ? undefined : JSON.parse(text) as unknown),
    }
  }

  it('handles GET / PUT / DELETE and maps CustomQuotaConfigError status codes', async () => {
    const route = createCustomQuotaConfigRoute({
      getConfig: async () => ({
        status: 'ok',
        settingsWritable: true,
        credentialsWritable: true,
        templates: [],
        providers: [],
        entries: [],
      }),
      saveRule: async () => {
        throw new CustomQuotaConfigError(400, 'invalid-provider', 'bad provider')
      },
      deleteRule: async () => ({
        status: 'ok',
        settingsWritable: true,
        credentialsWritable: true,
        templates: [],
        providers: [],
        entries: [],
      }),
    })

    const getRes = captureRes()
    await route.handler(streamReq('GET', '/token-usage/quota/custom'), getRes.res)
    expect(getRes.status()).toBe(200)

    const putRes = captureRes()
    await route.handler(streamReq('PUT', '/token-usage/quota/custom', { provider: '' }), putRes.res)
    expect(putRes.status()).toBe(400)
    expect(putRes.body()).toEqual({ code: 'invalid-provider', error: 'bad provider' })

    const delRes = captureRes()
    await route.handler(streamReq('DELETE', '/token-usage/quota/custom?provider=volc'), delRes.res)
    expect(delRes.status()).toBe(200)
  })

  it('handles POST on /token-usage/quota/custom/test and rejects GET with 405', async () => {
    const route = createCustomQuotaTestRoute(async request => ({
      status: 'ok',
      provider: request.provider,
      adapterId: 'volcengine-coding-plan',
      windows: [{ tier: 'five_hour', name: '5h', usedPercent: 10 }],
    }))

    const badRes = captureRes()
    await route.handler(streamReq('GET', '/token-usage/quota/custom/test'), badRes.res)
    expect(badRes.status()).toBe(405)

    const okRes = captureRes()
    await route.handler(
      streamReq('POST', '/token-usage/quota/custom/test', { provider: 'volc', template: 'volcengine-coding-plan' }),
      okRes.res,
    )
    expect(okRes.status()).toBe(200)
    expect(okRes.body()).toMatchObject({ status: 'ok', provider: 'volc' })
  })
})
