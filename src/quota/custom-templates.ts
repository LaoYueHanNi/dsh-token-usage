/**
 * Extensible custom per-provider quota lookup templates (node half).
 *
 * Each template declares the non-secret parameters and write-only secrets it
 * needs, plus the host-side query implementation that normalizes upstream
 * responses into the shared {@link QuotaWindow} vocabulary. First-class
 * templates shipped here:
 * - `volcengine-coding-plan`: Volcengine Ark Coding Plan (`GetCodingPlanUsage`)
 * - `volcengine-agent-plan`: Volcengine Ark Agent Plan (`GetAFPUsage`)
 * - `aliyun-bailian-token-plan`: Alibaba Cloud Model Studio / Qwen Token Plan
 *   (personal monthly Credits via `GenerateCLIAccessToken` + Bailian console gateway)
 *
 * Adding future providers that require independent credentials or custom
 * control-plane parameters only requires registering a new template entry here
 * and adding its locale copy.
 *
 * @module token-usage/quota/custom-templates
 */

import { createHash } from 'node:crypto'
import type {
  CustomQuotaConfigMap,
  CustomQuotaRuleConfig,
  CustomQuotaTemplateDescriptor,
  CustomQuotaTemplateId,
  QuotaTier,
  QuotaWindow,
} from '../wire.ts'
import { isAbortOrTimeoutError, toEpochMs } from './http.ts'
import { QuotaQueryError, type QuotaQueryResult } from './types.ts'
import {
  ALIYUN_BAILIAN_PRODUCT,
  ALIYUN_DEFAULT_REGION,
  ALIYUN_MODELSTUDIO_CLI_ACTION,
  ALIYUN_MODELSTUDIO_CLI_PATH,
  ALIYUN_MODELSTUDIO_CLI_VERSION,
  aliyunBailianConsoleGatewayForRegion,
  aliyunModelStudioHostForRegion,
  normalizeAliyunRegion,
  sha256Hex as aliyunSha256Hex,
  signAliyunAcs3Request,
} from './aliyun-acs3.ts'
import {
  buildVolcengineCanonicalQuery,
  normalizeVolcengineRegion,
  signVolcengineOpenApiRequest,
  VOLCENGINE_ARK_API_VERSION,
  VOLCENGINE_DEFAULT_REGION,
  volcengineOpenApiHostForRegion,
} from './volcengine-sigv4.ts'

/** Credential record scope owned by the `token-usage-quota` sub-component. */
export const CUSTOM_QUOTA_CREDENTIAL_SCOPE = 'token-usage-quota'

/** Runtime execution context passed to a custom quota template's `query` handler. */
export interface CustomQuotaTemplateQueryContext {
  provider: string
  params: Readonly<Record<string, string>>
  secrets: Readonly<Record<string, string>>
  signal?: AbortSignal
  fetchFn: typeof fetch
  now?: () => Date
  /**
   * When true (live connectivity test from settings dialog), bypasses and does
   * not mutate any in-memory session/token caches.
   */
  ephemeral?: boolean
}

/** One registered custom quota template implementation. */
export interface CustomQuotaTemplateDefinition extends CustomQuotaTemplateDescriptor {
  /** Human-readable fallback family label used when displaying diagnostics. */
  label: string
  /** Optional per-query timeout override in ms. */
  queryTimeoutMs?: number
  /**
   * Built-in DSH catalog route keys explicitly supported by this template,
   * mapped to their default suggested params. Built-in routes (`declared: false`)
   * appear in the Custom Quota picker only when matched by a template.
   */
  builtinProviders?: Readonly<Record<string, Readonly<Record<string, string>>>>
  /** Validate and normalize non-secret params before saving or querying. */
  normalizeParams(raw: Readonly<Record<string, string>> | undefined): Record<string, string>
  /** Execute the host-side upstream query using resolved secrets and params. */
  query(ctx: CustomQuotaTemplateQueryContext): Promise<QuotaQueryResult>
}

/**
 * Deterministic, DSH-safe credential record id segment for one provider route.
 * `dsh-credentials` requires lowercase hyphenated identifiers (`[a-z0-9-]`);
 * hashing the provider route key guarantees arbitrary user-defined names
 * (uppercase, underscores, Unicode) map cleanly and never collide.
 */
export function customQuotaCredentialId(provider: string): string {
  const digest = createHash('sha256').update(provider, 'utf8').digest('hex').slice(0, 24)
  return `custom-${digest}`
}

/**
 * Extract the Volcengine region encoded in an Ark inference host such as
 * `ark.cn-beijing.volces.com` or `ark.ap-southeast.bytepluses.com`.
 */
export function extractVolcengineRegionFromBaseUrl(baseUrl: string | undefined): string | undefined {
  if (baseUrl === undefined || baseUrl === '') return undefined
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    const labels = host.split('.')
    if (
      labels.length === 4
      && labels[0] === 'ark'
      && labels[1] !== ''
      && (host.endsWith('.volces.com') || host.endsWith('.bytepluses.com'))
    ) {
      return labels[1]
    }
  } catch {
    // Ignore malformed baseUrl.
  }
  return undefined
}

/**
 * Extract the Alibaba Cloud region encoded in a Bailian / Qwen Token Plan
 * inference host such as `token-plan.cn-beijing.maas.aliyuncs.com`,
 * `token-plan.ap-southeast-1.maas.aliyuncs.com`,
 * `token-plan.maas.qianwenaiapi.com`, `token-plan.maas.qwencloudapi.com`,
 * `coding.dashscope.aliyuncs.com`, or `coding-intl.dashscope.aliyuncs.com`.
 */
export function extractAliyunRegionFromBaseUrl(baseUrl: string | undefined): string | undefined {
  if (baseUrl === undefined || baseUrl === '') return undefined
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    const tokenPlanMatch = /^token-plan\.([a-z0-9-]+)\.maas\.aliyuncs\.com$/u.exec(host)
    if (tokenPlanMatch !== null && tokenPlanMatch[1] !== undefined) {
      return tokenPlanMatch[1]
    }
    if (host === 'token-plan.maas.qianwenaiapi.com') return 'cn-beijing'
    if (host === 'token-plan.maas.qwencloudapi.com') return 'ap-southeast-1'
    if (host === 'coding.dashscope.aliyuncs.com') return 'cn-beijing'
    if (host === 'coding-intl.dashscope.aliyuncs.com') return 'ap-southeast-1'
  } catch {
    // Ignore malformed baseUrl.
  }
  return undefined
}

/**
 * Look up a suggested custom quota template for an explicitly supported
 * built-in DSH catalog route key (e.g. `qwen-token-plan-individual-cn`).
 */
export function suggestBuiltinCustomQuotaTemplate(provider: string | undefined): {
  template: CustomQuotaTemplateId
  params?: Record<string, string>
} | undefined {
  if (provider === undefined || provider === '') return undefined
  for (const template of CUSTOM_QUOTA_TEMPLATES) {
    const params = template.builtinProviders?.[provider]
    if (params !== undefined) {
      return {
        template: template.id,
        ...(Object.keys(params).length > 0 ? { params: { ...params } } : {}),
      }
    }
  }
  return undefined
}

/**
 * Suggest a custom quota template (and default params) when a DSH provider's
 * inference `baseUrl` or built-in route key matches a known custom quota
 * template (Volcengine Ark or Alibaba Cloud Bailian / Qwen Token Plan).
 */
export function suggestCustomQuotaTemplate(
  baseUrl: string | undefined,
  provider?: string,
): {
  template: CustomQuotaTemplateId
  params?: Record<string, string>
} | undefined {
  if (baseUrl !== undefined && baseUrl !== '') {
    try {
      const parsed = new URL(baseUrl)
      const host = parsed.hostname.toLowerCase()

      // Alibaba Cloud Bailian / Qwen Token Plan endpoints
      const aliyunRegion = extractAliyunRegionFromBaseUrl(baseUrl)
      if (aliyunRegion !== undefined) {
        return {
          template: 'aliyun-bailian-token-plan',
          params: { region: aliyunRegion },
        }
      }

      // Volcengine Ark Coding Plan / Agent Plan endpoints
      if (host.endsWith('.volces.com') || host.endsWith('.bytepluses.com')) {
        const path = `${parsed.pathname.replace(/\/+$/u, '')}/`.toLowerCase()
        const region = extractVolcengineRegionFromBaseUrl(baseUrl)
        const params = region !== undefined ? { region } : undefined
        if (path.startsWith('/api/coding/')) {
          return { template: 'volcengine-coding-plan', ...(params !== undefined ? { params } : {}) }
        }
        if (path.startsWith('/api/plan/')) {
          return { template: 'volcengine-agent-plan', ...(params !== undefined ? { params } : {}) }
        }
      }
    } catch {
      // Ignore malformed URL and fall back to built-in provider route matching.
    }
  }
  return suggestBuiltinCustomQuotaTemplate(provider)
}

/**
 * Whether a built-in (non-user-declared) DSH catalog provider is adapted by
 * any registered custom quota template and therefore eligible for the Custom
 * Quota picker.
 */
export function isSupportedBuiltinCustomQuotaProvider(
  provider: string,
  baseUrl?: string,
): boolean {
  return suggestCustomQuotaTemplate(baseUrl, provider) !== undefined
}

const VOLCENGINE_PARAM_FIELDS = [
  {
    key: 'region',
    kind: 'text',
    required: false,
    defaultValue: VOLCENGINE_DEFAULT_REGION,
  },
] as const

const VOLCENGINE_SECRET_FIELDS = [
  {
    key: 'accessKeyId',
    kind: 'secret',
    required: true,
  },
  {
    key: 'secretAccessKey',
    kind: 'secret',
    required: true,
  },
] as const

const ALIYUN_PARAM_FIELDS = [
  {
    key: 'region',
    kind: 'text',
    required: false,
    defaultValue: ALIYUN_DEFAULT_REGION,
  },
] as const

const ALIYUN_SECRET_FIELDS = [
  {
    key: 'accessKeyId',
    kind: 'secret',
    required: true,
  },
  {
    key: 'secretAccessKey',
    kind: 'secret',
    required: true,
  },
] as const

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim())
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 100) / 100))
}

function parseVolcengineResetAt(value: unknown): number | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return undefined
    const numeric = Number(trimmed)
    if (Number.isFinite(numeric)) {
      if (numeric <= 0) return undefined
      return numeric > 1e11 ? Math.round(numeric) : Math.round(numeric * 1000)
    }
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
  }
  const n = finiteNumber(value)
  if (n === undefined || n <= 0) return undefined
  // Volcengine Coding Plan uses epoch seconds, while Agent Plan uses epoch ms.
  // 1e11 seconds is year 5138; 1e11 ms is year 1973, making the threshold exact.
  return n > 1e11 ? Math.round(n) : toEpochMs(n)
}

function isVolcengineAuthErrorCode(code: string): boolean {
  const lower = code.toLowerCase()
  return [
    'accesskey',
    'signature',
    'accessdenied',
    'unauthorized',
    'forbidden',
    'credential',
    'authfailure',
    'invalidauthorization',
  ].some(token => lower.includes(token))
}

function isVolcengineForbiddenCode(code: string): boolean {
  const lower = code.toLowerCase()
  return lower.includes('accessdenied') || lower.includes('forbidden')
}

function extractVolcengineError(body: unknown): { code?: string; message?: string } | undefined {
  const root = asRecord(body)
  if (root === undefined) return undefined
  const meta = asRecord(root.ResponseMetadata)
  const metaErr = asRecord(meta?.Error)
  if (metaErr !== undefined) {
    const code = typeof metaErr.Code === 'string' && metaErr.Code !== '' ? metaErr.Code : undefined
    const message = typeof metaErr.Message === 'string' && metaErr.Message !== '' ? metaErr.Message : undefined
    if (code !== undefined || message !== undefined) {
      return { ...(code !== undefined ? { code } : {}), ...(message !== undefined ? { message } : {}) }
    }
  }
  const gwErr = asRecord(root.error)
  if (gwErr !== undefined) {
    const code = typeof gwErr.code === 'string' && gwErr.code !== '' ? gwErr.code : undefined
    const message = typeof gwErr.message === 'string' && gwErr.message !== '' ? gwErr.message : undefined
    if (code !== undefined || message !== undefined) {
      return { ...(code !== undefined ? { code } : {}), ...(message !== undefined ? { message } : {}) }
    }
  }
  return undefined
}

async function callVolcengineArkAction(
  ctx: CustomQuotaTemplateQueryContext,
  action: 'GetCodingPlanUsage' | 'GetAFPUsage',
): Promise<unknown> {
  const accessKeyId = (ctx.secrets.accessKeyId ?? '').trim()
  const secretAccessKey = (ctx.secrets.secretAccessKey ?? '').trim()
  if (accessKeyId === '' || secretAccessKey === '') {
    throw new QuotaQueryError('no-credential', 'Missing Volcengine AccessKey ID or SecretAccessKey', {
      reason: 'missing-credential',
    })
  }

  let region: string
  try {
    region = normalizeVolcengineRegion(ctx.params.region)
  } catch (error) {
    throw new QuotaQueryError(
      'parse',
      error instanceof Error ? error.message : String(error),
      { reason: 'unexpected-shape' },
    )
  }

  const canonicalQuery = buildVolcengineCanonicalQuery({
    Action: action,
    Region: region,
    Version: VOLCENGINE_ARK_API_VERSION,
  })
  const host = volcengineOpenApiHostForRegion(region)
  const requestBody = '{}'
  const signed = signVolcengineOpenApiRequest({
    accessKeyId,
    secretAccessKey,
    region,
    host,
    canonicalQuery,
    body: requestBody,
    ...(ctx.now !== undefined ? { now: ctx.now() } : {}),
  })
  const url = `https://${host}/?${canonicalQuery}`

  let response: Response
  try {
    response = await ctx.fetchFn(url, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': signed.contentType,
        'x-date': signed.xDate,
        'x-content-sha256': signed.xContentSha256,
        authorization: signed.authorization,
      },
      body: requestBody,
      redirect: 'error',
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    })
  } catch (error) {
    throw new QuotaQueryError(
      'network',
      error instanceof Error ? error.message : String(error),
      { reason: isAbortOrTimeoutError(error, ctx.signal) ? 'timeout' : 'unreachable' },
    )
  }

  let body: unknown
  let jsonValid = true
  try {
    body = await response.json() as unknown
  } catch {
    jsonValid = false
  }

  const volcErr = jsonValid ? extractVolcengineError(body) : undefined
  if (volcErr !== undefined) {
    const code = volcErr.code ?? `HTTP_${String(response.status)}`
    const message = volcErr.message ?? code
    if (
      response.status === 401
      || response.status === 403
      || (volcErr.code !== undefined && isVolcengineAuthErrorCode(volcErr.code))
    ) {
      const forbidden = response.status === 403 || (volcErr.code !== undefined && isVolcengineForbiddenCode(volcErr.code))
      throw new QuotaQueryError('auth', message, {
        reason: forbidden ? 'forbidden' : 'unauthorized',
        httpStatus: response.status,
        providerCode: code,
      })
    }
    const reason = response.status === 429
      ? 'rate-limited'
      : response.status === 404
        ? 'endpoint-not-found'
        : response.status >= 500
          ? 'server-error'
          : 'provider-error'
    throw new QuotaQueryError('http', message, {
      reason,
      httpStatus: response.status,
      providerCode: code,
    })
  }

  if (response.status === 401) {
    throw new QuotaQueryError('auth', 'HTTP 401', { reason: 'unauthorized', httpStatus: 401 })
  }
  if (response.status === 403) {
    throw new QuotaQueryError('auth', 'HTTP 403', { reason: 'forbidden', httpStatus: 403 })
  }
  if (!response.ok) {
    const status = response.status
    const reason = status === 429
      ? 'rate-limited'
      : status === 404
        ? 'endpoint-not-found'
        : status >= 500
          ? 'server-error'
          : 'provider-error'
    throw new QuotaQueryError('http', `HTTP ${String(status)}`, { reason, httpStatus: status })
  }
  if (!jsonValid) {
    throw new QuotaQueryError('parse', 'Volcengine OpenAPI returned non-JSON body', { reason: 'invalid-json' })
  }
  return body
}

function mapCodingPlanLevel(rawLevel: string): { tier: QuotaTier; name: string } | undefined {
  const normalized = rawLevel.trim().toLowerCase()
  if (['session', '5h', 'fivehour', 'five_hour', 'rolling_5h'].includes(normalized)) {
    return { tier: 'five_hour', name: '5h' }
  }
  if (['weekly', 'week', '7d'].includes(normalized)) {
    return { tier: 'weekly', name: 'Weekly' }
  }
  if (['monthly', 'month'].includes(normalized)) {
    return { tier: 'monthly', name: 'Monthly' }
  }
  return undefined
}

const CODING_PLAN_ORDER: Record<QuotaTier, number> = {
  five_hour: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
  balance: 4,
}

/** Parse `GetCodingPlanUsage` JSON response into canonical 5h / weekly / monthly windows. */
export function parseVolcengineCodingPlanResponse(body: unknown): QuotaQueryResult {
  const root = asRecord(body)
  if (root === undefined) {
    throw new QuotaQueryError('parse', 'missing JSON object', { reason: 'unexpected-shape' })
  }
  const result = asRecord(root.Result) ?? root
  const rawStatus = typeof result.Status === 'string' ? result.Status.trim() : ''
  const rawList = result.QuotaUsage ?? result.Usages ?? result.Details
  if (!Array.isArray(rawList) || rawList.length === 0) {
    const hint = rawStatus !== '' ? `Coding Plan status: ${rawStatus}` : 'No active Coding Plan quota windows'
    throw new QuotaQueryError('parse', hint, {
      reason: 'unexpected-shape',
      ...(rawStatus !== '' ? { providerCode: rawStatus } : {}),
    })
  }

  const windows: QuotaWindow[] = []
  for (const item of rawList) {
    const row = asRecord(item)
    if (row === undefined) continue
    const rawLabel = row.Level ?? row.Type ?? row.Period ?? row.Label ?? row.Window
    if (typeof rawLabel !== 'string') continue
    const mapped = mapCodingPlanLevel(rawLabel)
    if (mapped === undefined) continue
    const rawPct = finiteNumber(row.Percent ?? row.UsedPercent ?? row.UsagePercent)
    if (rawPct === undefined) continue
    const resetAt = parseVolcengineResetAt(row.ResetTimestamp ?? row.ResetTime)
    windows.push({
      tier: mapped.tier,
      name: mapped.name,
      usedPercent: clampPercent(rawPct),
      ...(resetAt !== undefined ? { resetAt } : {}),
    })
  }

  if (windows.length === 0) {
    throw new QuotaQueryError('parse', 'No recognized Coding Plan windows in response', {
      reason: 'unexpected-shape',
    })
  }

  windows.sort((a, b) => CODING_PLAN_ORDER[a.tier] - CODING_PLAN_ORDER[b.tier])
  return { windows }
}

/** Parse `GetAFPUsage` JSON response into canonical 5h / weekly / monthly windows + planTier. */
export function parseVolcengineAgentPlanResponse(body: unknown): QuotaQueryResult {
  const root = asRecord(body)
  if (root === undefined) {
    throw new QuotaQueryError('parse', 'missing JSON object', { reason: 'unexpected-shape' })
  }
  const result = asRecord(root.Result)
  if (result === undefined) {
    throw new QuotaQueryError('parse', 'No active Agent Plan subscription', {
      reason: 'unexpected-shape',
    })
  }

  const buckets: ReadonlyArray<{ tier: QuotaTier; name: string; raw: unknown }> = [
    { tier: 'five_hour', name: '5h', raw: result.AFPFiveHour },
    { tier: 'weekly', name: 'Weekly', raw: result.AFPWeekly },
    { tier: 'monthly', name: 'Monthly', raw: result.AFPMonthly },
  ]

  const windows: QuotaWindow[] = []
  for (const bucket of buckets) {
    const row = asRecord(bucket.raw)
    if (row === undefined) continue
    const usedVal = finiteNumber(row.Used)
    const totalVal = finiteNumber(row.Quota ?? row.Total)
    let usedPercent = finiteNumber(row.Percent ?? row.UsedPercent)
    if (usedPercent === undefined) {
      if (usedVal === undefined || totalVal === undefined || totalVal <= 0) continue
      usedPercent = (usedVal / totalVal) * 100
    }
    const resetAt = parseVolcengineResetAt(row.ResetTime ?? row.ResetTimestamp)
    windows.push({
      tier: bucket.tier,
      name: bucket.name,
      usedPercent: clampPercent(usedPercent),
      ...(usedVal !== undefined ? { used: usedVal } : {}),
      ...(totalVal !== undefined && totalVal > 0 ? { total: totalVal } : {}),
      ...(resetAt !== undefined ? { resetAt } : {}),
    })
  }

  if (windows.length === 0) {
    throw new QuotaQueryError('parse', 'No active Agent Plan quota windows in response', {
      reason: 'unexpected-shape',
    })
  }

  const rawTier = typeof result.PlanType === 'string' && result.PlanType.trim() !== ''
    ? result.PlanType.trim()
    : typeof result.Tier === 'string' && result.Tier.trim() !== ''
      ? result.Tier.trim()
      : undefined
  return {
    windows,
    ...(rawTier !== undefined ? { planTier: rawTier } : {}),
  }
}

function normalizeVolcengineParams(raw: Readonly<Record<string, string>> | undefined): Record<string, string> {
  return { region: normalizeVolcengineRegion(raw?.region) }
}

// ---------------------------------------------------------------------------
// Alibaba Cloud Bailian / Qwen Token Plan (Personal Edition)
// ---------------------------------------------------------------------------

/** Primary Bailian console API for personal Token Plan quota usage. */
export const ALIYUN_TOKEN_PLAN_USAGE_API = 'zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage'

/** Optional Bailian console API for personal Token Plan subscription metadata. */
export const ALIYUN_TOKEN_PLAN_SUBSCRIPTION_API = 'zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/subscription'

/** Optional Bailian console API for personal Token Plan quota configuration. */
export const ALIYUN_TOKEN_PLAN_QUOTA_CONFIG_API = 'zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/quota-config'

/** Default in-memory TTL for temporary CLI access tokens (15 minutes). */
const ALIYUN_CLI_TOKEN_DEFAULT_TTL_MS = 15 * 60_000

/** Safety margin subtracted from upstream token expiry timestamps (60 seconds). */
const ALIYUN_CLI_TOKEN_EXPIRY_SKEW_MS = 60_000

interface CachedAliyunCliToken {
  fingerprint: string
  token: string
  expiresAt: number
}

const aliyunCliTokenCache = new Map<string, CachedAliyunCliToken>()

/**
 * Invalidate in-memory temporary CLI access tokens cached for custom quota
 * templates. Call whenever credentials, region, or template selection changes
 * for a provider (or pass no arguments to clear all cached tokens).
 */
export function invalidateCustomQuotaTokenCache(provider?: string): void {
  if (provider === undefined) {
    aliyunCliTokenCache.clear()
    return
  }
  aliyunCliTokenCache.delete(provider)
}

function aliyunCredentialFingerprint(accessKeyId: string, secretAccessKey: string, region: string): string {
  return aliyunSha256Hex(`${accessKeyId}\u0000${secretAccessKey}\u0000${region}`)
}

function sanitizeAliyunErrorMessage(raw: string, secrets: readonly string[]): string {
  let clean = raw
  for (const secret of secrets) {
    if (secret !== '') clean = clean.replaceAll(secret, '[REDACTED]')
  }
  const firstLine = clean.split(/\r?\n/u)[0]?.trim() ?? ''
  return firstLine.length > 240 ? `${firstLine.slice(0, 240)}…` : firstLine
}

function normalizeAliyunParams(raw: Readonly<Record<string, string>> | undefined): Record<string, string> {
  return { region: normalizeAliyunRegion(raw?.region) }
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed !== '' ? trimmed : undefined
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

function isAliyunStep1UnauthorizedCode(code: string): boolean {
  const lower = code.toLowerCase()
  return [
    'invalidaccesskeyid',
    'signaturedoesnotmatch',
    'incompletesignature',
    'invalidsignature',
    'missingsignature',
    'invalidsecuritytoken',
    'securitytokenexpired',
    'unauthorized',
  ].some(token => lower.includes(token))
}

function isAliyunStep1RamPermissionError(status: number, code: string | undefined, message: string | undefined): boolean {
  const lowerCode = (code ?? '').toLowerCase()
  const lowerMsg = (message ?? '').toLowerCase()
  if (lowerMsg.includes('generatecliaccesstoken')) return true
  if (
    lowerCode === 'forbidden.ram'
    || lowerCode.includes('forbidden')
    || lowerCode.includes('nopermission')
    || lowerCode.includes('accessdenied')
    || lowerCode.includes('unauthorizedoperation')
  ) {
    return true
  }
  return status === 403 && !isAliyunStep1UnauthorizedCode(lowerCode)
}

function extractAliyunOpenApiError(body: unknown): { code?: string; message?: string } | undefined {
  const root = asRecord(body)
  if (root === undefined) return undefined
  const code = nonEmptyString(root.Code ?? root.code ?? root.errorCode)
  const message = nonEmptyString(root.Message ?? root.message ?? root.errorMsg)
  const failed = root.Success === false || root.success === false || code !== undefined
  if (!failed) return undefined
  if (code === '0' || code === '200' || code?.toLowerCase() === 'ok') return undefined
  return {
    ...(code !== undefined ? { code } : {}),
    ...(message !== undefined ? { message } : {}),
  }
}

function parseAliyunTokenExpiryMs(body: Record<string, unknown>, nowMs: number): number {
  const dataObj = asRecord(body.data) ?? asRecord(body.Data)
  const rawExpiresIn = finiteNumber(
    body.expiresIn ?? body.ExpiresIn ?? dataObj?.expiresIn ?? dataObj?.ExpiresIn,
  )
  if (rawExpiresIn !== undefined && rawExpiresIn > 0) {
    const ttlMs = Math.max(30_000, rawExpiresIn * 1000 - ALIYUN_CLI_TOKEN_EXPIRY_SKEW_MS)
    return nowMs + Math.min(ttlMs, ALIYUN_CLI_TOKEN_DEFAULT_TTL_MS)
  }
  const rawExpireAt = parseVolcengineResetAt(
    body.expireTime ?? body.ExpireTime ?? body.expiresAt ?? body.ExpiresAt
      ?? dataObj?.expireTime ?? dataObj?.ExpireTime,
  )
  if (rawExpireAt !== undefined && rawExpireAt > nowMs + 30_000) {
    return Math.min(rawExpireAt - ALIYUN_CLI_TOKEN_EXPIRY_SKEW_MS, nowMs + ALIYUN_CLI_TOKEN_DEFAULT_TTL_MS)
  }
  return nowMs + ALIYUN_CLI_TOKEN_DEFAULT_TTL_MS
}

async function generateAliyunCliAccessToken(
  ctx: CustomQuotaTemplateQueryContext,
  region: string,
  accessKeyId: string,
  secretAccessKey: string,
): Promise<{ token: string; expiresAt: number }> {
  const host = aliyunModelStudioHostForRegion(region)
  const nowDate = ctx.now !== undefined ? ctx.now() : new Date()
  const nowMs = nowDate.getTime()
  const signed = signAliyunAcs3Request({
    accessKeyId,
    secretAccessKey,
    action: ALIYUN_MODELSTUDIO_CLI_ACTION,
    version: ALIYUN_MODELSTUDIO_CLI_VERSION,
    host,
    path: ALIYUN_MODELSTUDIO_CLI_PATH,
    method: 'POST',
    body: '',
    now: nowDate,
  })
  const url = `https://${host}${ALIYUN_MODELSTUDIO_CLI_PATH}`
  const redactList = [accessKeyId, secretAccessKey]

  let response: Response
  try {
    response = await ctx.fetchFn(url, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': signed.contentType,
        'x-acs-action': signed.xAcsAction,
        'x-acs-version': signed.xAcsVersion,
        'x-acs-date': signed.xAcsDate,
        'x-acs-signature-nonce': signed.xAcsSignatureNonce,
        'x-acs-content-sha256': signed.xAcsContentSha256,
        authorization: signed.authorization,
      },
      redirect: 'error',
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    })
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : 'Network error'
    throw new QuotaQueryError(
      'network',
      sanitizeAliyunErrorMessage(rawMsg, redactList) || 'Network error',
      { reason: isAbortOrTimeoutError(error, ctx.signal) ? 'timeout' : 'unreachable' },
    )
  }

  let body: unknown
  let jsonValid = true
  try {
    body = await response.json() as unknown
  } catch {
    jsonValid = false
  }

  const openApiErr = jsonValid ? extractAliyunOpenApiError(body) : undefined
  if (openApiErr !== undefined || !response.ok) {
    const code = openApiErr?.code ?? `HTTP_${String(response.status)}`
    const message = sanitizeAliyunErrorMessage(openApiErr?.message ?? code, redactList) || code
    if (openApiErr?.code !== undefined && isAliyunStep1UnauthorizedCode(openApiErr.code)) {
      throw new QuotaQueryError('auth', message, {
        reason: 'unauthorized',
        httpStatus: response.status,
        providerCode: code,
      })
    }
    if (isAliyunStep1RamPermissionError(response.status, openApiErr?.code, openApiErr?.message)) {
      throw new QuotaQueryError('auth', message, {
        reason: 'aliyun-ram-policy-missing',
        httpStatus: response.status,
        providerCode: code,
      })
    }
    if (response.status === 401) {
      throw new QuotaQueryError('auth', message, {
        reason: 'unauthorized',
        httpStatus: 401,
        providerCode: code,
      })
    }
    const reason = response.status === 429
      ? 'rate-limited'
      : response.status === 404
        ? 'endpoint-not-found'
        : response.status >= 500
          ? 'server-error'
          : 'provider-error'
    throw new QuotaQueryError('http', message, {
      reason,
      httpStatus: response.status,
      providerCode: code,
    })
  }

  if (!jsonValid) {
    throw new QuotaQueryError('parse', 'Model Studio OpenAPI returned non-JSON body', { reason: 'invalid-json' })
  }

  const root = asRecord(body)
  const nested = asRecord(root?.data) ?? asRecord(root?.Data)
  const cliToken = nonEmptyString(
    root?.cliAccessToken ?? root?.CliAccessToken ?? nested?.cliAccessToken ?? nested?.CliAccessToken,
  )
  if (cliToken === undefined) {
    throw new QuotaQueryError('parse', 'Model Studio response is missing cliAccessToken', {
      reason: 'unexpected-shape',
    })
  }

  return {
    token: cliToken,
    expiresAt: parseAliyunTokenExpiryMs(root ?? {}, nowMs),
  }
}

/** Internal sentinel error thrown when a cached/active Bailian console token is rejected. */
class AliyunConsoleTokenExpiredError extends Error {
  readonly httpStatus: number
  readonly providerCode?: string

  constructor(message: string, httpStatus: number, providerCode?: string) {
    super(message)
    this.name = 'AliyunConsoleTokenExpiredError'
    this.httpStatus = httpStatus
    if (providerCode !== undefined) this.providerCode = providerCode
  }
}

const BAILIAN_CONSOLE_ENVELOPE_KEYS = new Set([
  'data',
  'DataV2',
  'success',
  'successResponse',
  'failed',
  'code',
  'errorCode',
  'errorMsg',
  'message',
  'requestId',
  'request_id',
  'traceId',
  'httpStatusCode',
  'httpStatus',
  'api',
  'ret',
])

function isBailianConsoleEnvelope(value: Record<string, unknown>, protocolLayer: boolean): boolean {
  return (
    (protocolLayer && (
      typeof value.success === 'boolean'
      || typeof value.failed === 'boolean'
      || Array.isArray(value.ret)
    ))
    || Object.hasOwn(value, 'DataV2')
    || typeof value.successResponse === 'boolean'
    || (Object.keys(value).every(key => BAILIAN_CONSOLE_ENVELOPE_KEYS.has(key))
      && (Object.hasOwn(value, 'data')
        || Object.hasOwn(value, 'errorCode')
        || Array.isArray(value.ret)
        || typeof value.success === 'boolean'
        || typeof value.failed === 'boolean'))
  )
}

function isBailianFailedLayer(layer: Record<string, unknown>): boolean {
  const errorCode = nonEmptyString(layer.errorCode)
  return (
    layer.success === false
    || layer.successResponse === false
    || layer.failed === true
    || (layer.success !== true
      && layer.successResponse !== true
      && errorCode !== undefined
      && errorCode !== '0'
      && errorCode !== '200')
  )
}

function bailianLayerFailureCode(layer: Record<string, unknown>): string | undefined {
  return nonEmptyString(layer.errorCode)
    ?? (layer.success === false || layer.failed === true ? nonEmptyString(layer.code) : undefined)
}

function isBailianTokenExpiredCode(code: string): boolean {
  const lower = code.toLowerCase()
  return (
    lower === 'notlogined'
    || lower.endsWith('.notlogined')
    || lower === 'invalidtoken'
    || lower.endsWith('.invalidtoken')
    || lower === 'tokenexpired'
    || lower.endsWith('.tokenexpired')
    || lower === 'sessionexpired'
    || lower.endsWith('.sessionexpired')
    || lower === 'unauthorized'
  )
}

function isBailianConsolePermissionDeniedCode(code: string): boolean {
  const lower = code.toLowerCase()
  return (
    lower === 'bailiangateway.team.notauthorised'
    || lower === 'bailiangateway.authoritypolicies.nopermission'
    || lower.includes('team.notauthorised')
    || lower.includes('authoritypolicies.nopermission')
  )
}

function unwrapBailianConsoleEnvelope(
  raw: unknown,
  httpStatus: number,
  redactList: readonly string[],
): unknown {
  const layers: Record<string, unknown>[] = []
  let payload: unknown = raw
  let protocolLayer: 'dataV2' | 'result' | undefined

  while (true) {
    const rec = asRecord(payload)
    if (rec === undefined || !isBailianConsoleEnvelope(rec, protocolLayer !== undefined)) break
    layers.push(rec)
    if (layers.length > 6) {
      throw new QuotaQueryError('parse', 'Invalid Bailian console response envelope', {
        reason: 'unexpected-shape',
      })
    }
    if (Object.hasOwn(rec, 'DataV2')) {
      payload = rec.DataV2
      protocolLayer = 'dataV2'
    } else if (Object.hasOwn(rec, 'data')) {
      protocolLayer = protocolLayer === 'dataV2' ? 'result' : undefined
      payload = rec.data
    } else {
      break
    }
  }

  const failedRet = layers.flatMap(layer =>
    Array.isArray(layer.ret)
      ? layer.ret.filter((entry): entry is string => typeof entry === 'string' && !entry.startsWith('SUCCESS::'))
      : [],
  )
  const failedLayers = layers.filter(isBailianFailedLayer)
  if (failedLayers.length > 0 || failedRet.length > 0) {
    const innerFirst = [...failedLayers].reverse()
    const apiCode = innerFirst.map(bailianLayerFailureCode).find(Boolean)
    const rawMsg = innerFirst
      .map(layer => nonEmptyString(layer.errorMsg) ?? nonEmptyString(layer.message))
      .find(Boolean) ?? (failedRet.join('; ') || apiCode || 'Bailian console error')
    const message = sanitizeAliyunErrorMessage(rawMsg, redactList) || 'Bailian console error'

    if (httpStatus === 401 || (apiCode !== undefined && isBailianTokenExpiredCode(apiCode))) {
      throw new AliyunConsoleTokenExpiredError(message, httpStatus, apiCode)
    }
    if (apiCode !== undefined && isBailianConsolePermissionDeniedCode(apiCode)) {
      throw new QuotaQueryError('auth', message, {
        reason: 'aliyun-bailian-permission-denied',
        httpStatus,
        providerCode: apiCode,
      })
    }
    const lowerCode = (apiCode ?? '').toLowerCase()
    if (
      httpStatus === 403
      || lowerCode.includes('nopermission')
      || lowerCode.includes('notauthorised')
      || lowerCode.includes('accessdenied')
      || lowerCode.includes('forbidden')
    ) {
      throw new QuotaQueryError('auth', message, {
        reason: 'forbidden',
        httpStatus,
        ...(apiCode !== undefined ? { providerCode: apiCode } : {}),
      })
    }
    if (httpStatus === 429 || lowerCode.includes('throttl') || lowerCode.includes('ratelimit')) {
      throw new QuotaQueryError('http', message, {
        reason: 'rate-limited',
        httpStatus,
        ...(apiCode !== undefined ? { providerCode: apiCode } : {}),
      })
    }
    throw new QuotaQueryError('http', message, {
      reason: httpStatus >= 500 ? 'server-error' : 'provider-error',
      httpStatus,
      ...(apiCode !== undefined ? { providerCode: apiCode } : {}),
    })
  }

  return payload
}

function buildBailianGatewayFormBody(api: string, region: string, data: Record<string, unknown> = {}): string {
  const params = JSON.stringify({
    Api: api,
    V: '1.0',
    Data: {
      ...data,
      cornerstoneParam: {
        protocol: 'V2',
        console: 'ONE_CONSOLE',
        productCode: 'p_efm',
        switchUserType: 3,
        consoleSite: 'BAILIAN_ALIYUN',
      },
    },
  })
  return new URLSearchParams({ params, region }).toString()
}

async function callAliyunBailianConsoleApi(
  ctx: CustomQuotaTemplateQueryContext,
  region: string,
  token: string,
  api: string,
  redactList: readonly string[],
): Promise<unknown> {
  const gateway = aliyunBailianConsoleGatewayForRegion(region)
  const url = `https://${gateway.host}/cli/api.json?action=${gateway.action}&product=${ALIYUN_BAILIAN_PRODUCT}&api=${encodeURIComponent(api)}`
  const formBody = buildBailianGatewayFormBody(api, region, {})
  const allSecrets = [...redactList, token]

  let response: Response
  try {
    response = await ctx.fetchFn(url, {
      method: 'POST',
      headers: {
        accept: 'application/json, */*',
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Bearer ${token}`,
      },
      body: formBody,
      redirect: 'error',
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    })
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : 'Network error'
    throw new QuotaQueryError(
      'network',
      sanitizeAliyunErrorMessage(rawMsg, allSecrets) || 'Network error',
      { reason: isAbortOrTimeoutError(error, ctx.signal) ? 'timeout' : 'unreachable' },
    )
  }

  let body: unknown
  let jsonValid = true
  try {
    body = await response.json() as unknown
  } catch {
    jsonValid = false
  }

  if (response.status === 401) {
    if (jsonValid) {
      // Let envelope unwrapper surface specific providerCode when present.
      unwrapBailianConsoleEnvelope(body, 401, allSecrets)
    }
    throw new AliyunConsoleTokenExpiredError('HTTP 401', 401, 'HTTP_401')
  }

  if (jsonValid) {
    const unwrapped = unwrapBailianConsoleEnvelope(body, response.status, allSecrets)
    if (!response.ok) {
      const status = response.status
      const reason = status === 403
        ? 'forbidden'
        : status === 429
          ? 'rate-limited'
          : status === 404
            ? 'endpoint-not-found'
            : status >= 500
              ? 'server-error'
              : 'provider-error'
      throw new QuotaQueryError(status === 403 ? 'auth' : 'http', `HTTP ${String(status)}`, {
        reason,
        httpStatus: status,
      })
    }
    return unwrapped
  }

  if (response.status === 403) {
    throw new QuotaQueryError('auth', 'HTTP 403', { reason: 'forbidden', httpStatus: 403 })
  }
  if (!response.ok) {
    const status = response.status
    const reason = status === 429
      ? 'rate-limited'
      : status === 404
        ? 'endpoint-not-found'
        : status >= 500
          ? 'server-error'
          : 'provider-error'
    throw new QuotaQueryError('http', `HTTP ${String(status)}`, { reason, httpStatus: status })
  }

  throw new QuotaQueryError('parse', 'Bailian console gateway returned non-JSON body', { reason: 'invalid-json' })
}

const ALIYUN_WINDOW_FIELD_PATTERN = /^per(\d+)(Hour|Day|Week|Month)(Percentage|ResetTime)$/u

function normalizeAliyunPercentage(raw: number): number {
  // Official `tokenplan/personal/api/v2/usage` reports ratio in [0, 1] (e.g. 0.5 -> 50%).
  // Accept > 1 as already-percent values defensively.
  if (raw < 0) return 0
  return clampPercent(raw <= 1 ? raw * 100 : raw)
}

function mapAliyunWindowTier(count: number, unit: string): { tier: QuotaTier; name: string } {
  if (count === 5 && unit === 'Hour') return { tier: 'five_hour', name: '5h' }
  if (count === 1 && unit === 'Week') return { tier: 'weekly', name: 'Weekly' }
  if (count === 1 && unit === 'Month') return { tier: 'monthly', name: 'Monthly' }
  return { tier: 'other', name: `${String(count)} ${unit}` }
}

interface ParsedAliyunSupplemental {
  used?: number
  total?: number
  remaining?: number
  resetAt?: number
  planTier?: string
  status?: string
}

function parseAliyunSupplementalRecord(raw: unknown): ParsedAliyunSupplemental {
  const root = asRecord(raw)
  if (root === undefined) return {}
  // Unwrap one optional nested payload key such as `subscription` / `quotaConfig` / `usage`.
  const nested = asRecord(root.subscription)
    ?? asRecord(root.quotaConfig)
    ?? asRecord(root.quota)
    ?? asRecord(root.plan)
    ?? root

  const pickNum = (...keys: string[]): number | undefined => {
    for (const key of keys) {
      const v = finiteNumber(nested[key] ?? root[key])
      if (v !== undefined) return v
    }
    return undefined
  }
  const pickStr = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const rawVal = nested[key] ?? root[key]
      if (typeof rawVal === 'string' && rawVal.trim() !== '') return rawVal.trim()
    }
    return undefined
  }
  const pickReset = (...keys: string[]): number | undefined => {
    for (const key of keys) {
      const ts = parseVolcengineResetAt(nested[key] ?? root[key])
      if (ts !== undefined) return ts
    }
    return undefined
  }

  const total = pickNum(
    'totalCredits',
    'monthlyCredits',
    'monthlyQuota',
    'per1MonthTotal',
    'per1MonthQuota',
    'totalQuota',
    'creditLimit',
    'quota',
    'limit',
    'total',
  )
  const used = pickNum(
    'usedCredits',
    'consumedCredits',
    'per1MonthUsed',
    'usedQuota',
    'used',
  )
  const remaining = pickNum(
    'remainingCredits',
    'availableCredits',
    'availableQuota',
    'surplusCredits',
    'remaining',
  )
  const resetAt = pickReset(
    'per1MonthResetTime',
    'nextResetTime',
    'resetTime',
    'cycleEndTime',
    'currentPeriodEnd',
    'expireTime',
  )
  const planTier = pickStr(
    'planName',
    'planTier',
    'tierName',
    'specName',
    'specType',
    'packageName',
    'planCode',
    'tier',
    'edition',
  )
  const status = pickStr('status', 'subscriptionStatus', 'state')

  return {
    ...(used !== undefined ? { used } : {}),
    ...(total !== undefined && total > 0 ? { total } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    ...(resetAt !== undefined ? { resetAt } : {}),
    ...(planTier !== undefined ? { planTier } : {}),
    ...(status !== undefined ? { status } : {}),
  }
}

/**
 * Parse Alibaba Cloud Bailian personal Token Plan usage (plus optional
 * `subscription` / `quota-config` supplemental payloads) into canonical
 * {@link QuotaWindow} entries.
 */
export function parseAliyunBailianTokenPlanResponse(
  usagePayload: unknown,
  supplemental?: { subscription?: unknown; quotaConfig?: unknown },
): QuotaQueryResult {
  const root = asRecord(usagePayload)
  if (root === undefined) {
    throw new QuotaQueryError('parse', 'missing JSON object in Bailian Token Plan usage', {
      reason: 'unexpected-shape',
    })
  }

  const usageSupplement = parseAliyunSupplementalRecord(root)
  const subSupplement = parseAliyunSupplementalRecord(supplemental?.subscription)
  const cfgSupplement = parseAliyunSupplementalRecord(supplemental?.quotaConfig)

  const mergedTotal = usageSupplement.total ?? cfgSupplement.total ?? subSupplement.total
  const mergedRemaining = usageSupplement.remaining ?? cfgSupplement.remaining ?? subSupplement.remaining
  const mergedResetAt = usageSupplement.resetAt ?? subSupplement.resetAt ?? cfgSupplement.resetAt
  const mergedPlanTier = usageSupplement.planTier ?? subSupplement.planTier ?? cfgSupplement.planTier
  const mergedStatus = subSupplement.status ?? usageSupplement.status

  const perWindows = new Map<string, {
    count: number
    unit: string
    usedPercent?: number
    resetAt?: number
  }>()

  for (const [field, value] of Object.entries(root)) {
    const match = ALIYUN_WINDOW_FIELD_PATTERN.exec(field)
    if (match === null) continue
    const [, rawCount, unit, kind] = match
    if (rawCount === undefined || unit === undefined || kind === undefined) continue
    const count = Number(rawCount)
    const key = `per${rawCount}${unit}`
    const bucket = perWindows.get(key) ?? { count, unit }
    if (kind === 'Percentage') {
      const num = finiteNumber(value)
      if (num !== undefined) bucket.usedPercent = normalizeAliyunPercentage(num)
    } else {
      const ts = parseVolcengineResetAt(value)
      if (ts !== undefined) bucket.resetAt = ts
    }
    perWindows.set(key, bucket)
  }

  const windows: QuotaWindow[] = []
  let monthlyWindow: QuotaWindow | undefined

  for (const entry of perWindows.values()) {
    if (entry.usedPercent === undefined) continue
    const mapped = mapAliyunWindowTier(entry.count, entry.unit)
    const win: QuotaWindow = {
      tier: mapped.tier,
      name: mapped.name,
      usedPercent: entry.usedPercent,
      ...(entry.resetAt !== undefined ? { resetAt: entry.resetAt } : {}),
    }
    windows.push(win)
    if (mapped.tier === 'monthly' && monthlyWindow === undefined) {
      monthlyWindow = win
    }
  }

  // Enrich monthly window with Credits totals/used/resetAt when available, or
  // synthesize it from used/total if per1MonthPercentage was omitted.
  const mergedUsed = usageSupplement.used
    ?? cfgSupplement.used
    ?? subSupplement.used
    ?? (mergedTotal !== undefined && mergedRemaining !== undefined
      ? Math.max(0, Math.round((mergedTotal - mergedRemaining) * 100) / 100)
      : undefined)

  if (monthlyWindow !== undefined) {
    if (mergedTotal !== undefined && mergedTotal > 0) {
      monthlyWindow.total = mergedTotal
      const derivedUsed = mergedUsed
        ?? (monthlyWindow.usedPercent !== undefined
          ? Math.round(((mergedTotal * monthlyWindow.usedPercent) / 100) * 100) / 100
          : undefined)
      if (derivedUsed !== undefined) monthlyWindow.used = derivedUsed
    } else if (mergedUsed !== undefined) {
      monthlyWindow.used = mergedUsed
    }
    if (monthlyWindow.resetAt === undefined && mergedResetAt !== undefined) {
      monthlyWindow.resetAt = mergedResetAt
    }
  } else if (mergedTotal !== undefined && mergedTotal > 0 && mergedUsed !== undefined) {
    const usedPercent = clampPercent((mergedUsed / mergedTotal) * 100)
    const synthesized: QuotaWindow = {
      tier: 'monthly',
      name: 'Monthly',
      usedPercent,
      used: mergedUsed,
      total: mergedTotal,
      ...(mergedResetAt !== undefined ? { resetAt: mergedResetAt } : {}),
    }
    windows.push(synthesized)
  }

  if (windows.length === 0) {
    const hint = mergedStatus !== undefined
      ? `Token Plan status: ${mergedStatus}`
      : 'No active Bailian Token Plan quota windows'
    throw new QuotaQueryError('parse', hint, {
      reason: 'unexpected-shape',
      ...(mergedStatus !== undefined ? { providerCode: mergedStatus } : {}),
    })
  }

  windows.sort((a, b) => CODING_PLAN_ORDER[a.tier] - CODING_PLAN_ORDER[b.tier])
  return {
    windows,
    ...(mergedPlanTier !== undefined ? { planTier: mergedPlanTier } : {}),
  }
}

async function queryAliyunBailianTokenPlan(ctx: CustomQuotaTemplateQueryContext): Promise<QuotaQueryResult> {
  const accessKeyId = (ctx.secrets.accessKeyId ?? '').trim()
  const secretAccessKey = (ctx.secrets.secretAccessKey ?? '').trim()
  if (accessKeyId === '' || secretAccessKey === '') {
    throw new QuotaQueryError('no-credential', 'Missing Alibaba Cloud AccessKey ID or AccessKey Secret', {
      reason: 'missing-credential',
    })
  }

  const redactList = [accessKeyId, secretAccessKey]
  let region: string
  try {
    region = normalizeAliyunRegion(ctx.params.region)
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : 'Invalid Alibaba Cloud region'
    throw new QuotaQueryError(
      'parse',
      sanitizeAliyunErrorMessage(rawMsg, redactList) || 'Invalid Alibaba Cloud region',
      { reason: 'unexpected-shape' },
    )
  }

  const nowMs = (ctx.now !== undefined ? ctx.now() : new Date()).getTime()
  const fingerprint = aliyunCredentialFingerprint(accessKeyId, secretAccessKey, region)

  const acquireToken = async (forceRefresh: boolean): Promise<string> => {
    if (!forceRefresh && ctx.ephemeral !== true) {
      const cached = aliyunCliTokenCache.get(ctx.provider)
      if (cached !== undefined && cached.fingerprint === fingerprint && nowMs < cached.expiresAt) {
        return cached.token
      }
    }
    const fresh = await generateAliyunCliAccessToken(ctx, region, accessKeyId, secretAccessKey)
    if (ctx.ephemeral !== true) {
      aliyunCliTokenCache.set(ctx.provider, {
        fingerprint,
        token: fresh.token,
        expiresAt: fresh.expiresAt,
      })
    }
    return fresh.token
  }

  try {
    let token = await acquireToken(false)
    let refreshedOnce = false

    const invokeConsole = async (api: string): Promise<unknown> => {
      try {
        return await callAliyunBailianConsoleApi(ctx, region, token, api, redactList)
      } catch (error) {
        if (error instanceof AliyunConsoleTokenExpiredError) {
          if (!refreshedOnce) {
            refreshedOnce = true
            if (ctx.ephemeral !== true) aliyunCliTokenCache.delete(ctx.provider)
            token = await acquireToken(true)
            try {
              return await callAliyunBailianConsoleApi(ctx, region, token, api, redactList)
            } catch (retryError) {
              if (retryError instanceof AliyunConsoleTokenExpiredError) {
                throw new QuotaQueryError('auth', retryError.message, {
                  reason: 'unauthorized',
                  httpStatus: retryError.httpStatus,
                  ...(retryError.providerCode !== undefined ? { providerCode: retryError.providerCode } : {}),
                })
              }
              throw retryError
            }
          }
          throw new QuotaQueryError('auth', error.message, {
            reason: 'unauthorized',
            httpStatus: error.httpStatus,
            ...(error.providerCode !== undefined ? { providerCode: error.providerCode } : {}),
          })
        }
        throw error
      }
    }

    const usagePayload = await invokeConsole(ALIYUN_TOKEN_PLAN_USAGE_API)

    // Check whether primary usage already carries all monthly metrics + planTier;
    // only query optional companion endpoints when supplemental details are absent.
    let needsSupplement = true
    try {
      const preliminary = parseAliyunBailianTokenPlanResponse(usagePayload)
      const monthly = preliminary.windows.find(win => win.tier === 'monthly')
      if (
        monthly !== undefined
        && monthly.used !== undefined
        && monthly.total !== undefined
        && monthly.resetAt !== undefined
        && preliminary.planTier !== undefined
      ) {
        needsSupplement = false
      }
    } catch {
      needsSupplement = true
    }

    let subscriptionPayload: unknown
    let quotaConfigPayload: unknown
    if (needsSupplement) {
      const fetchOptional = async (api: string): Promise<unknown> => {
        try {
          return await callAliyunBailianConsoleApi(ctx, region, token, api, redactList)
        } catch (error) {
          if (error instanceof QuotaQueryError && error.reason === 'aliyun-bailian-permission-denied') {
            throw error
          }
          return undefined
        }
      }
      ;[subscriptionPayload, quotaConfigPayload] = await Promise.all([
        fetchOptional(ALIYUN_TOKEN_PLAN_SUBSCRIPTION_API),
        fetchOptional(ALIYUN_TOKEN_PLAN_QUOTA_CONFIG_API),
      ])
    }

    return parseAliyunBailianTokenPlanResponse(usagePayload, {
      ...(subscriptionPayload !== undefined ? { subscription: subscriptionPayload } : {}),
      ...(quotaConfigPayload !== undefined ? { quotaConfig: quotaConfigPayload } : {}),
    })
  } catch (error) {
    if (error instanceof QuotaQueryError) throw error
    throw new QuotaQueryError('parse', 'Unexpected error while querying Bailian Token Plan', {
      reason: 'internal',
    })
  }
}

/** Ordered catalog of built-in custom quota templates. */
export const CUSTOM_QUOTA_TEMPLATES: readonly CustomQuotaTemplateDefinition[] = [
  {
    id: 'volcengine-coding-plan',
    adapterId: 'volcengine-coding-plan',
    label: 'Volcengine Ark Coding Plan',
    paramFields: VOLCENGINE_PARAM_FIELDS,
    secretFields: VOLCENGINE_SECRET_FIELDS,
    normalizeParams: normalizeVolcengineParams,
    async query(ctx) {
      const body = await callVolcengineArkAction(ctx, 'GetCodingPlanUsage')
      return parseVolcengineCodingPlanResponse(body)
    },
  },
  {
    id: 'volcengine-agent-plan',
    adapterId: 'volcengine-agent-plan',
    label: 'Volcengine Ark Agent Plan',
    paramFields: VOLCENGINE_PARAM_FIELDS,
    secretFields: VOLCENGINE_SECRET_FIELDS,
    normalizeParams: normalizeVolcengineParams,
    async query(ctx) {
      const body = await callVolcengineArkAction(ctx, 'GetAFPUsage')
      return parseVolcengineAgentPlanResponse(body)
    },
  },
  {
    id: 'aliyun-bailian-token-plan',
    adapterId: 'aliyun-bailian-token-plan',
    label: 'Alibaba Cloud Bailian / Qwen Token Plan',
    builtinProviders: {
      'qwen-token-plan-cn': { region: 'cn-beijing' },
      'qwen-token-plan-individual-cn': { region: 'cn-beijing' },
      'qwen-token-plan': { region: 'ap-southeast-1' },
      'qwen-token-plan-individual': { region: 'ap-southeast-1' },
    },
    paramFields: ALIYUN_PARAM_FIELDS,
    secretFields: ALIYUN_SECRET_FIELDS,
    normalizeParams: normalizeAliyunParams,
    query: queryAliyunBailianTokenPlan,
  },
]

const TEMPLATE_BY_ID = new Map<string, CustomQuotaTemplateDefinition>(
  CUSTOM_QUOTA_TEMPLATES.map(template => [template.id, template]),
)

/** Look up a custom quota template by its id. */
export function resolveCustomQuotaTemplate(id: string): CustomQuotaTemplateDefinition | undefined {
  return TEMPLATE_BY_ID.get(id)
}

/** Serialize the client-safe descriptor list (no functions, safe for JSON wire). */
export function customQuotaTemplateDescriptors(): CustomQuotaTemplateDescriptor[] {
  return CUSTOM_QUOTA_TEMPLATES.map(template => ({
    id: template.id,
    adapterId: template.adapterId,
    paramFields: template.paramFields.map(field => ({ ...field })),
    secretFields: template.secretFields.map(field => ({ ...field })),
  }))
}

/**
 * Defensive normalization of `customQuotas` read from plugin settings.
 * Drops malformed or unknown-template entries rather than breaking the whole
 * quota sub-component on hand-edited config files.
 */
export function normalizeCustomQuotaConfigMap(raw: unknown): CustomQuotaConfigMap {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const out: CustomQuotaConfigMap = {}
  for (const [provider, entry] of Object.entries(raw as Record<string, unknown>)) {
    const key = provider.trim()
    if (key === '' || typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const record = entry as Record<string, unknown>
    const templateId = typeof record.template === 'string' ? record.template.trim() : ''
    const template = resolveCustomQuotaTemplate(templateId)
    if (template === undefined) continue
    const enabled = record.enabled !== false
    const rawParams: Record<string, string> = {}
    if (typeof record.params === 'object' && record.params !== null && !Array.isArray(record.params)) {
      for (const [paramKey, paramValue] of Object.entries(record.params as Record<string, unknown>)) {
        if (typeof paramValue === 'string') rawParams[paramKey] = paramValue
      }
    }
    let params: Record<string, string>
    try {
      params = template.normalizeParams(rawParams)
    } catch {
      params = template.normalizeParams(undefined)
    }
    const normalized: CustomQuotaRuleConfig = {
      template: template.id,
      enabled,
      params,
    }
    out[key] = normalized
  }
  return out
}
