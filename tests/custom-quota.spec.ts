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
  ALIYUN_ACS3_ALGORITHM,
  ALIYUN_BAILIAN_CONSOLE_HOST_CN,
  ALIYUN_BAILIAN_CONSOLE_HOST_INTL,
  ALIYUN_CONTENT_TYPE,
  ALIYUN_MODELSTUDIO_CLI_ACTION,
  ALIYUN_MODELSTUDIO_CLI_PATH,
  ALIYUN_MODELSTUDIO_CLI_VERSION,
  aliyunBailianConsoleGatewayForRegion,
  aliyunModelStudioHostForRegion,
  buildAliyunCanonicalQuery,
  formatAliyunAcsDate,
  normalizeAliyunRegion,
  signAliyunAcs3Request,
} from '../src/quota/aliyun-acs3.ts'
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
  ALIYUN_TOKEN_PLAN_QUOTA_CONFIG_API,
  ALIYUN_TOKEN_PLAN_SUBSCRIPTION_API,
  ALIYUN_TOKEN_PLAN_USAGE_API,
  customQuotaCredentialId,
  extractAliyunRegionFromBaseUrl,
  extractVolcengineRegionFromBaseUrl,
  invalidateCustomQuotaTokenCache,
  parseAliyunBailianTokenPlanResponse,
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

describe('aliyun-acs3', () => {
  it('computes the exact Alibaba Cloud V3 ACS3-HMAC-SHA256 signature deterministically', () => {
    const now = new Date('2026-04-10T08:15:30.456Z')
    const nonce = '11111111-2222-3333-4444-555555555555'
    const host = aliyunModelStudioHostForRegion('cn-beijing')
    expect(host).toBe('modelstudio.cn-beijing.aliyuncs.com')

    const signed = signAliyunAcs3Request({
      accessKeyId: 'LTAI_TEST_AK',
      secretAccessKey: 'SECRET_TEST_SK',
      action: ALIYUN_MODELSTUDIO_CLI_ACTION,
      version: ALIYUN_MODELSTUDIO_CLI_VERSION,
      host,
      path: ALIYUN_MODELSTUDIO_CLI_PATH,
      method: 'POST',
      body: '',
      now,
      nonce,
    })

    const xAcsDate = formatAliyunAcsDate(now)
    expect(xAcsDate).toBe('2026-04-10T08:15:30Z')
    const bodyHash = createHash('sha256').update('', 'utf8').digest('hex')
    const signedHeaders = 'content-type;host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version'
    const canonicalHeaders =
      `content-type:${ALIYUN_CONTENT_TYPE}\n`
      + `host:${host}\n`
      + `x-acs-action:${ALIYUN_MODELSTUDIO_CLI_ACTION}\n`
      + `x-acs-content-sha256:${bodyHash}\n`
      + `x-acs-date:${xAcsDate}\n`
      + `x-acs-signature-nonce:${nonce}\n`
      + `x-acs-version:${ALIYUN_MODELSTUDIO_CLI_VERSION}\n`
    const canonicalRequest = [
      'POST',
      ALIYUN_MODELSTUDIO_CLI_PATH,
      '',
      canonicalHeaders,
      signedHeaders,
      bodyHash,
    ].join('\n')
    const stringToSign = `${ALIYUN_ACS3_ALGORITHM}\n${createHash('sha256').update(canonicalRequest, 'utf8').digest('hex')}`
    const expectedSig = createHmac('sha256', 'SECRET_TEST_SK').update(stringToSign, 'utf8').digest('hex')

    expect(signed.xAcsAction).toBe('GenerateCLIAccessToken')
    expect(signed.xAcsVersion).toBe('2026-02-10')
    expect(signed.xAcsDate).toBe(xAcsDate)
    expect(signed.xAcsSignatureNonce).toBe(nonce)
    expect(signed.xAcsContentSha256).toBe(bodyHash)
    expect(signed.authorization).toBe(
      `${ALIYUN_ACS3_ALGORITHM} Credential=LTAI_TEST_AK,SignedHeaders=${signedHeaders},Signature=${expectedSig}`,
    )
    expect(JSON.stringify(signed)).not.toContain('SECRET_TEST_SK')
  })

  it('normalizes regions, routes CN/intl console gateways, and encodes canonical query strings', () => {
    expect(normalizeAliyunRegion(undefined)).toBe('cn-beijing')
    expect(normalizeAliyunRegion(' AP-SOUTHEAST-1 ')).toBe('ap-southeast-1')
    expect(() => normalizeAliyunRegion('cn-beijing?bad=1')).toThrow(/Invalid Alibaba Cloud region/)

    expect(aliyunBailianConsoleGatewayForRegion('cn-beijing')).toEqual({
      host: ALIYUN_BAILIAN_CONSOLE_HOST_CN,
      action: 'BroadScopeAspnGateway',
    })
    expect(aliyunBailianConsoleGatewayForRegion('ap-southeast-1')).toEqual({
      host: ALIYUN_BAILIAN_CONSOLE_HOST_INTL,
      action: 'IntlBroadScopeAspnGateway',
    })
    expect(buildAliyunCanonicalQuery({ b: "a!b'c", a: '1', empty: '' })).toBe('a=1&b=a%21b%27c')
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

    // Alibaba Cloud Bailian / Qwen Token Plan endpoints
    expect(suggestCustomQuotaTemplate('https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1')).toEqual({
      template: 'aliyun-bailian-token-plan',
      params: { region: 'cn-beijing' },
    })
    expect(suggestCustomQuotaTemplate('https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic')).toEqual({
      template: 'aliyun-bailian-token-plan',
      params: { region: 'ap-southeast-1' },
    })
    expect(suggestCustomQuotaTemplate('https://coding.dashscope.aliyuncs.com/v1')).toEqual({
      template: 'aliyun-bailian-token-plan',
      params: { region: 'cn-beijing' },
    })
    expect(suggestCustomQuotaTemplate('https://coding-intl.dashscope.aliyuncs.com/apps/anthropic')).toEqual({
      template: 'aliyun-bailian-token-plan',
      params: { region: 'ap-southeast-1' },
    })
    expect(suggestCustomQuotaTemplate('https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1')).toEqual({
      template: 'aliyun-bailian-token-plan',
      params: { region: 'cn-beijing' },
    })
    expect(suggestCustomQuotaTemplate('https://token-plan.maas.qwencloudapi.com/compatible-mode/v1')).toEqual({
      template: 'aliyun-bailian-token-plan',
      params: { region: 'ap-southeast-1' },
    })
    expect(suggestCustomQuotaTemplate(undefined, 'qwen-token-plan-individual-cn')).toEqual({
      template: 'aliyun-bailian-token-plan',
      params: { region: 'cn-beijing' },
    })
    expect(suggestCustomQuotaTemplate(undefined, 'qwen-token-plan-individual')).toEqual({
      template: 'aliyun-bailian-token-plan',
      params: { region: 'ap-southeast-1' },
    })
    expect(suggestCustomQuotaTemplate(undefined, 'xiaomi-token-plan-cn')).toBeUndefined()
    expect(suggestCustomQuotaTemplate('https://dashscope.aliyuncs.com/compatible-mode/v1')).toBeUndefined()
    expect(extractAliyunRegionFromBaseUrl('https://token-plan.cn-shanghai.maas.aliyuncs.com/v1')).toBe('cn-shanghai')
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

describe('custom-templates: Alibaba Cloud Bailian / Qwen Token Plan', () => {
  function wrapBailianEnvelope(data: unknown): Record<string, unknown> {
    return {
      data: {
        success: true,
        DataV2: {
          success: true,
          data: {
            success: true,
            data,
          },
        },
      },
    }
  }

  it('executes two-step flow, merges supplemental subscription/quota-config, enforces redirect:error, and hits in-memory token cache', async () => {
    invalidateCustomQuotaTokenCache()
    const template = resolveCustomQuotaTemplate('aliyun-bailian-token-plan')!
    let step1Calls = 0
    let usageCalls = 0
    const seenRedirects: Array<RequestRedirect | undefined> = []
    const seenSignals: Array<AbortSignal | null | undefined> = []
    const controller = new AbortController()

    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      seenRedirects.push(init?.redirect)
      seenSignals.push(init?.signal)

      if (url === 'https://modelstudio.cn-beijing.aliyuncs.com/modelstudio/cli/generateAccessToken') {
        step1Calls += 1
        const headers = init?.headers as Record<string, string>
        expect(headers['x-acs-action']).toBe('GenerateCLIAccessToken')
        expect(headers['x-acs-version']).toBe('2026-02-10')
        expect(headers.authorization).toContain('ACS3-HMAC-SHA256 Credential=LTAI_1,')
        return jsonResponse({ cliAccessToken: 'cli-tok-001', Success: true })
      }
      if (url.includes(encodeURIComponent(ALIYUN_TOKEN_PLAN_USAGE_API))) {
        usageCalls += 1
        expect(url).toContain('https://bailian-cs.console.aliyun.com/cli/api.json?action=BroadScopeAspnGateway&product=sfm_bailian')
        const headers = init?.headers as Record<string, string>
        expect(headers.authorization).toBe('Bearer cli-tok-001')
        return jsonResponse(wrapBailianEnvelope({
          per1MonthPercentage: 0.35,
          per1MonthResetTime: 1786000000000,
        }))
      }
      if (url.includes(encodeURIComponent(ALIYUN_TOKEN_PLAN_SUBSCRIPTION_API))) {
        return jsonResponse(wrapBailianEnvelope({
          planName: 'Personal Pro',
          status: 'ACTIVE',
          totalCredits: 10000,
          nextResetTime: 1786000000000,
        }))
      }
      if (url.includes(encodeURIComponent(ALIYUN_TOKEN_PLAN_QUOTA_CONFIG_API))) {
        return jsonResponse(wrapBailianEnvelope({
          monthlyQuota: 10000,
          usedCredits: 3500,
        }))
      }
      return jsonResponse({}, 404)
    })

    const fixedNow = new Date('2026-04-10T10:00:00.000Z')
    const first = await template.query({
      provider: 'qwen-token-plan',
      params: { region: 'cn-beijing' },
      secrets: { accessKeyId: 'LTAI_1', secretAccessKey: 'SK_1' },
      signal: controller.signal,
      now: () => fixedNow,
      fetchFn: fetchFn as unknown as typeof fetch,
    })

    expect(first.planTier).toBe('Personal Pro')
    expect(first.windows).toEqual([
      {
        tier: 'monthly',
        name: 'Monthly',
        usedPercent: 35,
        used: 3500,
        total: 10000,
        resetAt: 1786000000000,
      },
    ])
    expect(step1Calls).toBe(1)
    expect(usageCalls).toBe(1)
    expect(seenRedirects.every(r => r === 'error')).toBe(true)
    expect(seenSignals.every(s => s === controller.signal)).toBe(true)

    // Second call within TTL hits in-memory CLI token cache and skips Step 1.
    const second = await template.query({
      provider: 'qwen-token-plan',
      params: { region: 'cn-beijing' },
      secrets: { accessKeyId: 'LTAI_1', secretAccessKey: 'SK_1' },
      now: () => new Date(fixedNow.getTime() + 60_000),
      fetchFn: fetchFn as unknown as typeof fetch,
    })
    expect(second.windows[0]?.usedPercent).toBe(35)
    expect(step1Calls).toBe(1)
    expect(usageCalls).toBe(2)

    // International region routes to ap-southeast-1 Model Studio & Singapore console gateway.
    const intlUrls: string[] = []
    const intlFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      intlUrls.push(url)
      if (url.includes('generateAccessToken')) {
        return jsonResponse({ cliAccessToken: 'cli-tok-intl' })
      }
      if (url.includes(encodeURIComponent(ALIYUN_TOKEN_PLAN_USAGE_API))) {
        return jsonResponse(wrapBailianEnvelope({
          per1MonthPercentage: 0.2,
          per1MonthResetTime: 1786000000000,
          usedCredits: 200,
          totalCredits: 1000,
          planTier: 'Personal Intl',
        }))
      }
      return jsonResponse({}, 404)
    })
    const intlResult = await template.query({
      provider: 'qwen-token-plan-intl',
      params: { region: 'ap-southeast-1' },
      secrets: { accessKeyId: 'LTAI_INTL', secretAccessKey: 'SK_INTL' },
      fetchFn: intlFetch as unknown as typeof fetch,
    })
    expect(intlResult.planTier).toBe('Personal Intl')
    expect(intlUrls[0]).toBe('https://modelstudio.ap-southeast-1.aliyuncs.com/modelstudio/cli/generateAccessToken')
    expect(intlUrls[1]).toContain('https://bailian-singapore-cs.alibabacloud.com/cli/api.json?action=IntlBroadScopeAspnGateway')
    // Primary usage already had all metrics + planTier, so no extra calls were issued.
    expect(intlUrls).toHaveLength(2)
  })

  it('auto-refreshes CLI token once on 401/NotLogined and fails cleanly when retry also returns 401', async () => {
    invalidateCustomQuotaTokenCache()
    const template = resolveCustomQuotaTemplate('aliyun-bailian-token-plan')!
    let tokenSeq = 0
    const seenTokens: string[] = []

    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('generateAccessToken')) {
        tokenSeq += 1
        return jsonResponse({ cliAccessToken: `tok-${String(tokenSeq)}` })
      }
      const auth = (init?.headers as Record<string, string>).authorization ?? ''
      seenTokens.push(auth)
      if (auth === 'Bearer tok-1') {
        return jsonResponse({ data: { success: false, errorCode: 'NotLogined', errorMsg: 'expired' } }, 401)
      }
      if (url.includes(encodeURIComponent(ALIYUN_TOKEN_PLAN_USAGE_API))) {
        return jsonResponse(wrapBailianEnvelope({
          per1MonthPercentage: 0.5,
          per1MonthResetTime: 1786000000000,
          usedCredits: 500,
          totalCredits: 1000,
          planTier: 'Lite',
        }))
      }
      return jsonResponse({}, 404)
    })

    const ok = await template.query({
      provider: 'qwen-refresh',
      params: { region: 'cn-beijing' },
      secrets: { accessKeyId: 'LTAI_R', secretAccessKey: 'SK_R' },
      fetchFn: fetchFn as unknown as typeof fetch,
    })
    expect(ok.windows[0]?.usedPercent).toBe(50)
    expect(tokenSeq).toBe(2)
    expect(seenTokens).toEqual(['Bearer tok-1', 'Bearer tok-2'])

    // Always-401 upstream must retry at most once (2 token exchanges total) then throw unauthorized.
    invalidateCustomQuotaTokenCache('qwen-always-401')
    let alwaysTokenSeq = 0
    const always401Fetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('generateAccessToken')) {
        alwaysTokenSeq += 1
        return jsonResponse({ cliAccessToken: `bad-tok-${String(alwaysTokenSeq)}` })
      }
      return jsonResponse({}, 401)
    })
    await expect(template.query({
      provider: 'qwen-always-401',
      params: { region: 'cn-beijing' },
      secrets: { accessKeyId: 'LTAI_R2', secretAccessKey: 'SK_R2' },
      fetchFn: always401Fetch as unknown as typeof fetch,
    })).rejects.toMatchObject({
      kind: 'auth',
      reason: 'unauthorized',
      httpStatus: 401,
    })
    expect(alwaysTokenSeq).toBe(2)
  })

  it('invalidates cached CLI token when credentials change, secrets clear, template switches, or rule deletes', async () => {
    invalidateCustomQuotaTokenCache()
    let storedRules: CustomQuotaConfigMap = {}
    const hostCreds = makeFakeMemoryHostCredentials()
    const credentialStore = createCustomQuotaCredentialStore(() => hostCreds.service)
    const template = resolveCustomQuotaTemplate('aliyun-bailian-token-plan')!
    let step1Count = 0

    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('generateAccessToken')) {
        step1Count += 1
        return jsonResponse({ cliAccessToken: `tok-cache-${String(step1Count)}` })
      }
      return jsonResponse(wrapBailianEnvelope({
        per1MonthPercentage: 0.1,
        per1MonthResetTime: 1786000000000,
        usedCredits: 100,
        totalCredits: 1000,
        planTier: 'Pro',
      }))
    })

    const manager = new CustomQuotaManager({
      readRules: () => storedRules,
      writeRules: async next => { storedRules = next },
      isSettingsWritable: () => true,
      credentialStore,
      listActiveProviders: async () => [],
      fetchFn: fetchFn as unknown as typeof fetch,
    })

    const queryOnce = (ak: string, sk: string) => template.query({
      provider: 'qwen-cred-swap',
      params: { region: 'cn-beijing' },
      secrets: { accessKeyId: ak, secretAccessKey: sk },
      fetchFn: fetchFn as unknown as typeof fetch,
    })

    // Prime cache and verify hit.
    await queryOnce('LTAI_A', 'SK_A')
    await queryOnce('LTAI_A', 'SK_A')
    expect(step1Count).toBe(1)

    // Saving updated secrets via CustomQuotaManager invalidates old cache.
    await manager.saveRule({
      provider: 'qwen-cred-swap',
      template: 'aliyun-bailian-token-plan',
      enabled: true,
      params: { region: 'cn-beijing' },
      secrets: { accessKeyId: 'LTAI_A', secretAccessKey: 'SK_A' },
    })
    await queryOnce('LTAI_A', 'SK_A')
    expect(step1Count).toBe(2)

    // Switching template invalidates old cache.
    await manager.saveRule({
      provider: 'qwen-cred-swap',
      template: 'volcengine-coding-plan',
      enabled: true,
      params: { region: 'cn-beijing' },
    })
    await queryOnce('LTAI_A', 'SK_A')
    expect(step1Count).toBe(3)

    // Deleting rule invalidates old cache.
    await manager.deleteRule('qwen-cred-swap')
    await queryOnce('LTAI_A', 'SK_A')
    expect(step1Count).toBe(4)

    // Changing AK/SK directly also misses by credential fingerprint.
    await queryOnce('LTAI_B', 'SK_B')
    expect(step1Count).toBe(5)
  })

  it('classifies two-layer Alibaba Cloud permission errors accurately and redacts secrets', async () => {
    invalidateCustomQuotaTokenCache()
    const template = resolveCustomQuotaTemplate('aliyun-bailian-token-plan')!

    // Layer 1: Step 1 RAM policy missing modelstudio:GenerateCLIAccessToken.
    const step1RamDenied = vi.fn(async () => jsonResponse({
      Code: 'Forbidden.RAM',
      Message: 'User LTAI_SECRET_AK is not authorized to perform modelstudio:GenerateCLIAccessToken\nstack line 2',
    }, 403))
    await expect(template.query({
      provider: 'qwen-ram-err',
      params: { region: 'cn-beijing' },
      secrets: { accessKeyId: 'LTAI_SECRET_AK', secretAccessKey: 'SK_SECRET_VAL' },
      fetchFn: step1RamDenied as unknown as typeof fetch,
    })).rejects.toSatisfy((err: unknown) => {
      const e = err as { kind?: string; reason?: string; providerCode?: string; message?: string }
      return e.kind === 'auth'
        && e.reason === 'aliyun-ram-policy-missing'
        && e.providerCode === 'Forbidden.RAM'
        && !String(e.message).includes('LTAI_SECRET_AK')
        && !String(e.message).includes('\n')
    })

    // Layer 2a: Step 2 BailianGateway.Team.NotAuthorised.
    for (const bailianCode of ['BailianGateway.Team.NotAuthorised', 'BailianGateway.AuthorityPolicies.NoPermission']) {
      invalidateCustomQuotaTokenCache('qwen-bailian-err')
      const step2Denied = vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.includes('generateAccessToken')) {
          return jsonResponse({ cliAccessToken: 'tok-perm' })
        }
        return jsonResponse({
          data: {
            success: false,
            errorCode: bailianCode,
            errorMsg: 'No permission in Bailian console',
          },
        }, 200)
      })
      await expect(template.query({
        provider: 'qwen-bailian-err',
        params: { region: 'cn-beijing' },
        secrets: { accessKeyId: 'LTAI_OK', secretAccessKey: 'SK_OK' },
        fetchFn: step2Denied as unknown as typeof fetch,
      })).rejects.toMatchObject({
        kind: 'auth',
        reason: 'aliyun-bailian-permission-denied',
        providerCode: bailianCode,
      })
    }
  })

  it('handles malformed JSON and unexpected response shapes cleanly', async () => {
    invalidateCustomQuotaTokenCache()
    const template = resolveCustomQuotaTemplate('aliyun-bailian-token-plan')!

    // Step 1 missing cliAccessToken -> unexpected-shape.
    await expect(template.query({
      provider: 'qwen-bad-1',
      params: { region: 'cn-beijing' },
      secrets: { accessKeyId: 'LTAI_1', secretAccessKey: 'SK_1' },
      fetchFn: vi.fn(async () => jsonResponse({ Success: true })) as unknown as typeof fetch,
    })).rejects.toMatchObject({ kind: 'parse', reason: 'unexpected-shape' })

    // Step 2 non-JSON body -> invalid-json.
    await expect(template.query({
      provider: 'qwen-bad-2',
      params: { region: 'cn-beijing' },
      secrets: { accessKeyId: 'LTAI_1', secretAccessKey: 'SK_1' },
      fetchFn: vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.includes('generateAccessToken')) return jsonResponse({ cliAccessToken: 'tok-bad' })
        return new Response('<html>blocked</html>', { status: 200, headers: { 'content-type': 'text/html' } })
      }) as unknown as typeof fetch,
    })).rejects.toMatchObject({ kind: 'parse', reason: 'invalid-json' })

    // Empty usage object with inactive subscription -> unexpected-shape.
    expect(() => parseAliyunBailianTokenPlanResponse({}, {
      subscription: { status: 'EXPIRED' },
    })).toThrow(/EXPIRED/)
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
