/**
 * Alibaba Cloud OpenAPI V3 (`ACS3-HMAC-SHA256`) request signer (node half,
 * zero external dependencies — built solely on `node:crypto`).
 *
 * Verified against Alibaba Cloud Model Studio CLI (`modelstudioai/cli`,
 * `packages/core/src/client/acs.ts` and `packages/core/src/auth/refresh-token.ts`):
 * - `x-acs-date` uses UTC ISO-8601 seconds (`YYYY-MM-DDTHH:mm:ssZ`).
 * - Signed headers include `content-type`, `host`, and every `x-acs-*` header
 *   sorted in ASCII order.
 * - `stringToSign` is `ACS3-HMAC-SHA256\n<sha256Hex(canonicalRequest)>`,
 *   signed directly with `HMAC-SHA256(accessKeySecret, stringToSign)`.
 *
 * @module token-usage/quota/aliyun-acs3
 */

import { createHash, createHmac, randomUUID } from 'node:crypto'

/** Algorithm identifier for Alibaba Cloud OpenAPI V3 HMAC-SHA256 signing. */
export const ALIYUN_ACS3_ALGORITHM = 'ACS3-HMAC-SHA256'

/** Default Alibaba Cloud Model Studio control-plane region (China mainland). */
export const ALIYUN_DEFAULT_REGION = 'cn-beijing'

/** OpenAPI action for exchanging RAM AK/SK into a short-lived CLI access token. */
export const ALIYUN_MODELSTUDIO_CLI_ACTION = 'GenerateCLIAccessToken'

/** Verified OpenAPI version for `GenerateCLIAccessToken` (`modelstudioai/cli`). */
export const ALIYUN_MODELSTUDIO_CLI_VERSION = '2026-02-10'

/** Verified OpenAPI request path for `GenerateCLIAccessToken`. */
export const ALIYUN_MODELSTUDIO_CLI_PATH = '/modelstudio/cli/generateAccessToken'

/** Default Content-Type signed on Alibaba Cloud V3 JSON API calls. */
export const ALIYUN_CONTENT_TYPE = 'application/json'

/** Bailian console gateway product identifier used on `/cli/api.json`. */
export const ALIYUN_BAILIAN_PRODUCT = 'sfm_bailian'

/** Bailian console gateway host for China mainland regions. */
export const ALIYUN_BAILIAN_CONSOLE_HOST_CN = 'bailian-cs.console.aliyun.com'

/** Bailian console gateway host for international regions (Singapore). */
export const ALIYUN_BAILIAN_CONSOLE_HOST_INTL = 'bailian-singapore-cs.alibabacloud.com'

const VALID_REGION_PATTERN = /^[a-z0-9-]+$/i

/** Validate and normalize an Alibaba Cloud region string (defaults to `cn-beijing`). */
export function normalizeAliyunRegion(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim().toLowerCase()
  if (trimmed === '') return ALIYUN_DEFAULT_REGION
  if (!VALID_REGION_PATTERN.test(trimmed)) {
    throw new Error(`Invalid Alibaba Cloud region "${raw}"`)
  }
  return trimmed
}

/** Resolve the Model Studio OpenAPI control-plane host for a normalized region. */
export function aliyunModelStudioHostForRegion(region: string): string {
  const normalized = normalizeAliyunRegion(region)
  return `modelstudio.${normalized}.aliyuncs.com`
}

/** Resolve the Bailian console CLI gateway host and action for a normalized region. */
export function aliyunBailianConsoleGatewayForRegion(region: string): {
  host: string
  action: 'BroadScopeAspnGateway' | 'IntlBroadScopeAspnGateway'
} {
  const normalized = normalizeAliyunRegion(region)
  if (normalized.startsWith('cn-')) {
    return {
      host: ALIYUN_BAILIAN_CONSOLE_HOST_CN,
      action: 'BroadScopeAspnGateway',
    }
  }
  return {
    host: ALIYUN_BAILIAN_CONSOLE_HOST_INTL,
    action: 'IntlBroadScopeAspnGateway',
  }
}

/** Lowercase hex SHA-256 digest of a UTF-8 string. */
export function sha256Hex(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex')
}

/** RFC 3986 percent-encoding required for ACS3 canonical query strings. */
export function rfc3986Encode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, ch =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

/** Build the sorted ACS3 canonical query string (no leading `?`). */
export function buildAliyunCanonicalQuery(params: Readonly<Record<string, string>>): string {
  return Object.entries(params)
    .filter(([, value]) => value !== '')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${rfc3986Encode(key)}=${rfc3986Encode(value)}`)
    .join('&')
}

/** Format a UTC timestamp as ACS3 `x-acs-date` (`YYYY-MM-DDTHH:mm:ssZ`). */
export function formatAliyunAcsDate(now: Date): string {
  return now.toISOString().replace(/\.\d{3}Z$/u, 'Z')
}

/** Inputs for signing one Alibaba Cloud OpenAPI V3 request. */
export interface AliyunAcs3SignInput {
  accessKeyId: string
  secretAccessKey: string
  action: string
  version: string
  host: string
  path?: string
  method?: string
  canonicalQuery?: string
  body?: string
  contentType?: string
  securityToken?: string
  now?: Date
  nonce?: string
}

/** Signed headers ready to attach to the outbound `fetch` call. */
export interface AliyunAcs3SignedHeaders {
  authorization: string
  xAcsAction: string
  xAcsVersion: string
  xAcsDate: string
  xAcsSignatureNonce: string
  xAcsContentSha256: string
  contentType: string
  xAcsSecurityToken?: string
}

/**
 * Sign an Alibaba Cloud OpenAPI V3 request with `ACS3-HMAC-SHA256`.
 * Secrets stay in memory for the duration of this synchronous call and are
 * never embedded in the returned headers beyond the non-reversible signature.
 */
export function signAliyunAcs3Request(input: AliyunAcs3SignInput): AliyunAcs3SignedHeaders {
  const method = (input.method ?? 'POST').toUpperCase()
  const path = input.path ?? '/'
  const canonicalQuery = input.canonicalQuery ?? ''
  const contentType = input.contentType ?? ALIYUN_CONTENT_TYPE
  const body = input.body ?? ''
  const xAcsDate = formatAliyunAcsDate(input.now ?? new Date())
  const xAcsSignatureNonce = input.nonce ?? randomUUID()
  const xAcsContentSha256 = sha256Hex(body)

  const headerMap: Record<string, string> = {
    'content-type': contentType,
    host: input.host,
    'x-acs-action': input.action,
    'x-acs-content-sha256': xAcsContentSha256,
    'x-acs-date': xAcsDate,
    'x-acs-signature-nonce': xAcsSignatureNonce,
    'x-acs-version': input.version,
  }
  if (input.securityToken !== undefined && input.securityToken !== '') {
    headerMap['x-acs-security-token'] = input.securityToken
  }

  const signedHeaderKeys = Object.keys(headerMap)
    .filter(key => key === 'host' || key === 'content-type' || key.startsWith('x-acs-'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const canonicalHeaders = `${signedHeaderKeys.map(key => `${key}:${headerMap[key]}`).join('\n')}\n`
  const signedHeaders = signedHeaderKeys.join(';')

  const canonicalRequest = [
    method,
    path,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    xAcsContentSha256,
  ].join('\n')

  const stringToSign = `${ALIYUN_ACS3_ALGORITHM}\n${sha256Hex(canonicalRequest)}`
  const signature = createHmac('sha256', input.secretAccessKey)
    .update(stringToSign, 'utf8')
    .digest('hex')

  const authorization =
    `${ALIYUN_ACS3_ALGORITHM} Credential=${input.accessKeyId},`
    + `SignedHeaders=${signedHeaders},`
    + `Signature=${signature}`

  return {
    authorization,
    xAcsAction: input.action,
    xAcsVersion: input.version,
    xAcsDate,
    xAcsSignatureNonce,
    xAcsContentSha256,
    contentType,
    ...(input.securityToken !== undefined && input.securityToken !== ''
      ? { xAcsSecurityToken: input.securityToken }
      : {}),
  }
}
