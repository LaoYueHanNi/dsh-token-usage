/**
 * Extensible custom per-provider quota lookup templates (node half).
 *
 * Each template declares the non-secret parameters and write-only secrets it
 * needs, plus the host-side query implementation that normalizes upstream
 * responses into the shared {@link QuotaWindow} vocabulary. First-class
 * templates shipped here:
 * - `volcengine-coding-plan`: Volcengine Ark Coding Plan (`GetCodingPlanUsage`)
 * - `volcengine-agent-plan`: Volcengine Ark Agent Plan (`GetAFPUsage`)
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
}

/** One registered custom quota template implementation. */
export interface CustomQuotaTemplateDefinition extends CustomQuotaTemplateDescriptor {
  /** Human-readable fallback family label used when displaying diagnostics. */
  label: string
  /** Optional per-query timeout override in ms. */
  queryTimeoutMs?: number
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
 * Suggest a custom quota template (and default params) when a DSH provider's
 * inference `baseUrl` points at a known Volcengine Ark plan endpoint.
 */
export function suggestCustomQuotaTemplate(baseUrl: string | undefined): {
  template: CustomQuotaTemplateId
  params?: Record<string, string>
} | undefined {
  if (baseUrl === undefined || baseUrl === '') return undefined
  try {
    const parsed = new URL(baseUrl)
    const host = parsed.hostname.toLowerCase()
    if (!host.endsWith('.volces.com') && !host.endsWith('.bytepluses.com')) return undefined
    const path = `${parsed.pathname.replace(/\/+$/u, '')}/`.toLowerCase()
    const region = extractVolcengineRegionFromBaseUrl(baseUrl)
    const params = region !== undefined ? { region } : undefined
    if (path.startsWith('/api/coding/')) {
      return { template: 'volcengine-coding-plan', ...(params !== undefined ? { params } : {}) }
    }
    if (path.startsWith('/api/plan/')) {
      return { template: 'volcengine-agent-plan', ...(params !== undefined ? { params } : {}) }
    }
  } catch {
    // Ignore malformed URL.
  }
  return undefined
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
