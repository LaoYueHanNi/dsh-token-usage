/**
 * Volcengine OpenAPI V4 HMAC-SHA256 request signer (node half, zero external
 * dependencies — built solely on `node:crypto`).
 *
 * Differs from AWS SigV4 in two Volcengine-specific requirements verified
 * against `volc-sdk-golang` and live Ark OpenAPI implementations:
 * 1. Algorithm is `HMAC-SHA256` with credential scope `<YYYYMMDD>/<region>/<service>/request`.
 * 2. The date key derives directly from the bare secret key (`HMAC(sk, YYYYMMDD)`)
 *    without an `AWS4` prefix.
 *
 * @module token-usage/quota/volcengine-sigv4
 */

import { createHash, createHmac } from 'node:crypto'

/** Public Volcengine OpenAPI control-plane gateway host (China mainland). */
export const VOLCENGINE_OPENAPI_HOST = 'open.volcengineapi.com'

/** Public BytePlus OpenAPI control-plane gateway host (international regions). */
export const BYTEPLUS_OPENAPI_HOST = 'open.byteplusapi.com'

/** Resolve the control-plane OpenAPI gateway host for a normalized Ark region. */
export function volcengineOpenApiHostForRegion(region: string): string {
  return region.toLowerCase().startsWith('cn-') ? VOLCENGINE_OPENAPI_HOST : BYTEPLUS_OPENAPI_HOST
}

/** Ark OpenAPI version for Coding Plan & Agent Plan usage queries. */
export const VOLCENGINE_ARK_API_VERSION = '2024-01-01'

/** Ark OpenAPI service name used in the V4 credential scope. */
export const VOLCENGINE_ARK_SERVICE = 'ark'

/** Default Volcengine Ark control-plane region. */
export const VOLCENGINE_DEFAULT_REGION = 'cn-beijing'

/** Content-Type signed and sent on Volcengine OpenAPI POST calls. */
export const VOLCENGINE_CONTENT_TYPE = 'application/json; charset=utf-8'

/** Sorted signed header list (ASCII order required by Volcengine V4). */
const VOLCENGINE_SIGNED_HEADERS = 'content-type;host;x-content-sha256;x-date'

const VALID_REGION_PATTERN = /^[a-z0-9-]+$/i

/** Validate and normalize a Volcengine region string. */
export function normalizeVolcengineRegion(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim().toLowerCase()
  if (trimmed === '') return VOLCENGINE_DEFAULT_REGION
  if (!VALID_REGION_PATTERN.test(trimmed)) {
    throw new Error(`Invalid Volcengine region "${raw}"`)
  }
  return trimmed
}

/** Lowercase hex SHA-256 digest of a UTF-8 string. */
export function sha256Hex(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex')
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest()
}

/** RFC 3986 percent-encoding required for canonical query strings. */
export function rfc3986Encode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, ch =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

/**
 * Build the sorted canonical query string shared by the request URL and the
 * V4 signature canonical request.
 */
export function buildVolcengineCanonicalQuery(params: Readonly<Record<string, string>>): string {
  return Object.entries(params)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${rfc3986Encode(key)}=${rfc3986Encode(value)}`)
    .join('&')
}

/** Format a UTC timestamp as Volcengine `X-Date` (`YYYYMMDDTHHMMSSZ`) and `shortDate` (`YYYYMMDD`). */
export function formatVolcengineDate(now: Date): { xDate: string; shortDate: string } {
  const iso = now.toISOString()
  const shortDate = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`
  const time = `${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`
  return { xDate: `${shortDate}T${time}Z`, shortDate }
}

/** Inputs for signing one Volcengine OpenAPI POST request. */
export interface VolcengineSignInput {
  accessKeyId: string
  secretAccessKey: string
  region: string
  canonicalQuery: string
  body?: string
  host?: string
  service?: string
  method?: string
  path?: string
  contentType?: string
  now?: Date
}

/** Signed headers ready to attach to the outbound `fetch` call. */
export interface VolcengineSignedHeaders {
  authorization: string
  xDate: string
  xContentSha256: string
  contentType: string
}

/**
 * Sign a Volcengine OpenAPI request with V4 HMAC-SHA256.
 * Secrets stay in memory for the duration of this synchronous call and are
 * never embedded in the returned headers beyond the non-reversible signature.
 */
export function signVolcengineOpenApiRequest(input: VolcengineSignInput): VolcengineSignedHeaders {
  const host = input.host ?? VOLCENGINE_OPENAPI_HOST
  const service = input.service ?? VOLCENGINE_ARK_SERVICE
  const method = (input.method ?? 'POST').toUpperCase()
  const path = input.path ?? '/'
  const contentType = input.contentType ?? VOLCENGINE_CONTENT_TYPE
  const body = input.body ?? '{}'
  const { xDate, shortDate } = formatVolcengineDate(input.now ?? new Date())
  const xContentSha256 = sha256Hex(body)

  const canonicalHeaders =
    `content-type:${contentType}\n`
    + `host:${host}\n`
    + `x-content-sha256:${xContentSha256}\n`
    + `x-date:${xDate}\n`

  const canonicalRequest = [
    method,
    path,
    input.canonicalQuery,
    canonicalHeaders,
    VOLCENGINE_SIGNED_HEADERS,
    xContentSha256,
  ].join('\n')

  const credentialScope = `${shortDate}/${input.region}/${service}/request`
  const stringToSign = [
    'HMAC-SHA256',
    xDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n')

  // Volcengine V4 derives kDate directly from the bare SecretAccessKey (no "AWS4" prefix).
  const kDate = hmacSha256(input.secretAccessKey, shortDate)
  const kRegion = hmacSha256(kDate, input.region)
  const kService = hmacSha256(kRegion, service)
  const kSigning = hmacSha256(kService, 'request')
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex')

  const authorization =
    `HMAC-SHA256 Credential=${input.accessKeyId}/${credentialScope}, `
    + `SignedHeaders=${VOLCENGINE_SIGNED_HEADERS}, `
    + `Signature=${signature}`

  return {
    authorization,
    xDate,
    xContentSha256,
    contentType,
  }
}
