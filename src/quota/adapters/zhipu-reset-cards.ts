/**
 * Zhipu GLM Coding Plan reset-card inventory lookup, candidate selection, and
 * explicit-`recordId` redemption.
 *
 * Upstream endpoints (same domestic/international stations and Bearer-less
 * `Authorization` header as the main quota limit endpoint):
 * - `GET  /api/biz/customer-package-reset/list?targetType=PERSONAL`
 * - `POST /api/biz/customer-package-reset/use`
 *
 * Safety invariants:
 * 1. Inventory reads are best-effort and silently degrade to `undefined` on
 *    any transport, HTTP, auth, or shape error so the main quota query is
 *    never impacted.
 * 2. Redemption MUST carry a positive-integer `recordId`. Upstream treats a
 *    missing id as "spend the first available card", so any missing, zero,
 *    negative, or non-integer `recordId` is rejected BEFORE any network call.
 * 3. Tie-breaking on equal expiry prefers `WEEK` over `FIVE_HOUR` because a
 *    weekly reset card restores the broader allowance.
 *
 * @module token-usage/quota/adapters/zhipu-reset-cards
 */

import type { GlmResetCardItem, GlmResetCardKind, QuotaResetCardsSummary } from '../../wire.ts'
import type { QuotaQueryContext } from '../types.ts'

/** Upstream personal reset-card inventory path. */
export const GLM_RESET_CARD_LIST_PATH = '/api/biz/customer-package-reset/list?targetType=PERSONAL'

/** Upstream personal reset-card redemption path. */
export const GLM_RESET_CARD_USE_PATH = '/api/biz/customer-package-reset/use'

/** Console wall-clock timestamps arrive in UTC+8 without a zone suffix. */
const GLM_UTC_OFFSET_MS = 8 * 60 * 60_000

/** Shorter deadline for the auxiliary inventory read so it never slows down the main quota read. */
const RESET_CARD_LIST_TIMEOUT_MS = 4_000

/** Deadline for the irreversible redeem call. */
const RESET_CARD_USE_TIMEOUT_MS = 15_000

/** Reset type string sent to the upstream `/use` endpoint. */
export type GlmResetType = 'WEEK' | 'FIVE_HOUR'

/** A validated, redeemable reset card candidate selected by {@link pickExpiringGlmResetCard}. */
export interface ExpiringGlmResetCard {
  kind: GlmResetCardKind
  resetType: GlmResetType
  recordId: number
  grantType: string
  expireTime: string
  expireAt: number
}

/** Input parameters for {@link useGlmResetCard}. */
export interface UseGlmResetCardInput {
  fetchFn: typeof fetch
  baseUrl: string
  apiKey: string
  card: {
    recordId: unknown
    resetType: GlmResetType
    grantType?: string
  }
  requestId: string
  signal?: AbortSignal
}

/** Strip an accidental `Bearer ` prefix — GLM Coding Plan endpoints require the raw key. */
export function stripBearerPrefix(token: string): string {
  return token.replace(/^Bearer\s+/iu, '').trim()
}

/** Validate a base URL (`http:` or `https:` with a non-empty host). */
export function isValidHttpBaseUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (trimmed === '') return false
  try {
    const parsed = new URL(trimmed)
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname !== ''
  } catch {
    return false
  }
}

/**
 * Validate a reset-card `recordId`: strictly a positive safe integer.
 * Returns `null` for missing, zero, negative, fractional, or non-numeric values.
 */
export function usableRecordId(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null
  }
  if (typeof value === 'string' && /^\d+$/u.test(value.trim())) {
    const parsed = Number(value.trim())
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
  }
  return null
}

/**
 * Parse a GLM console wall-clock timestamp (`YYYY-MM-DD HH:mm:ss`, UTC+8) into
 * epoch ms. Rejects impossible calendar dates (e.g. Feb 31) by round-tripping
 * through `Date.UTC`. Also tolerates finite positive epoch-ms numbers.
 */
export function parseGlmWallClockMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e11 ? value * 1000 : value
  }
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  // Explicit ISO-8601 timezone suffix (`Z` or `±HH:MM` / `±HHMM`): trust the offset.
  if (/(?:Z|[+-]\d{2}:?\d{2})$/iu.test(trimmed)) {
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?)?$/u.exec(trimmed)
  if (match === null) return undefined
  const y = Number(match[1])
  const mo = Number(match[2])
  const d = Number(match[3])
  const h = Number(match[4] ?? '0')
  const mi = Number(match[5] ?? '0')
  const s = Number(match[6] ?? '0')
  const msFrac = match[7] !== undefined ? Number(match[7].padEnd(3, '0')) : 0
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return undefined
  const ms = Date.UTC(y, mo - 1, d, h, mi, s, msFrac)
  const check = new Date(ms)
  if (
    check.getUTCFullYear() !== y
    || check.getUTCMonth() !== mo - 1
    || check.getUTCDate() !== d
    || check.getUTCHours() !== h
    || check.getUTCMinutes() !== mi
    || check.getUTCSeconds() !== s
  ) {
    return undefined
  }
  return ms - GLM_UTC_OFFSET_MS
}

function compareResetCards(left: GlmResetCardItem, right: GlmResetCardItem): number {
  if (left.expireAt !== undefined && right.expireAt !== undefined && left.expireAt !== right.expireAt) {
    return left.expireAt - right.expireAt
  }
  return left.expireTime.localeCompare(right.expireTime)
}

function collectResetCards(rows: unknown, kind: GlmResetCardKind): GlmResetCardItem[] {
  if (!Array.isArray(rows)) return []
  const items: GlmResetCardItem[] = []
  for (const raw of rows) {
    if (typeof raw !== 'object' || raw === null) continue
    const row = raw as Record<string, unknown>
    if (row['available'] !== true) continue
    const rawExpire = row['expireTime']
    if (typeof rawExpire !== 'string' || rawExpire.trim() === '') continue
    const expireTime = rawExpire.trim()
    const expireAt = parseGlmWallClockMs(expireTime)
    const grantType = typeof row['grantType'] === 'string' && row['grantType'].trim() !== ''
      ? row['grantType'].trim()
      : undefined
    items.push({
      recordId: usableRecordId(row['recordId']),
      kind,
      ...(grantType !== undefined ? { grantType } : {}),
      expireTime,
      ...(expireAt !== undefined ? { expireAt } : {}),
    })
  }
  items.sort(compareResetCards)
  return items
}

/**
 * Parse a raw `/api/biz/customer-package-reset/list` response body into a
 * normalized {@link QuotaResetCardsSummary}, or `undefined` when empty/unusable.
 */
export function parseGlmResetCardsResponse(body: unknown): QuotaResetCardsSummary | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const envelope = body as Record<string, unknown>
  if (envelope['success'] === false) return undefined
  const data = envelope['data']
  if (typeof data !== 'object' || data === null) return undefined
  const record = data as Record<string, unknown>
  const fiveHour = collectResetCards(record['fiveHourResets'], 'five-hour')
  const week = collectResetCards(record['weekResets'], 'week')
  if (fiveHour.length === 0 && week.length === 0) return undefined

  const all = [...week, ...fiveHour].sort(compareResetCards)
  const earliest = all[0]
  return {
    fiveHourCount: fiveHour.length,
    weekCount: week.length,
    ...(earliest?.expireAt !== undefined ? { earliestExpireAt: earliest.expireAt } : {}),
    ...(earliest !== undefined ? { earliestExpireTime: earliest.expireTime } : {}),
    fiveHour,
    week,
  }
}

/** Combine an optional parent AbortSignal with a local timeout signal. */
function combinedSignal(parent: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const local = AbortSignal.timeout(timeoutMs)
  if (parent === undefined) return local
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([parent, local])
  }
  return parent.aborted ? parent : local
}

/**
 * Best-effort query of the personal GLM reset-card inventory.
 * Any network, HTTP, timeout, or schema failure silently degrades to `undefined`.
 */
export async function fetchGlmResetCards(
  ctx: Pick<QuotaQueryContext, 'apiKey' | 'fetchFn' | 'signal'>,
  baseUrl: string,
  timeoutMs: number = RESET_CARD_LIST_TIMEOUT_MS,
): Promise<QuotaResetCardsSummary | undefined> {
  if (!isValidHttpBaseUrl(baseUrl)) return undefined
  const token = stripBearerPrefix(ctx.apiKey)
  if (token === '') return undefined
  const normalizedBase = baseUrl.trim().replace(/\/+$/u, '')
  try {
    const response = await ctx.fetchFn(`${normalizedBase}${GLM_RESET_CARD_LIST_PATH}`, {
      method: 'GET',
      headers: {
        authorization: token,
        accept: 'application/json',
        'accept-language': 'en-US,en',
      },
      signal: combinedSignal(ctx.signal, timeoutMs),
    })
    if (!response.ok) return undefined
    const body: unknown = await response.json()
    return parseGlmResetCardsResponse(body)
  } catch {
    // Non-public console contract: silently degrade and never impact main quota lookup.
    return undefined
  }
}

/**
 * Pick the single highest-priority expiring reset card within `beforeMs` of
 * expiry, or `null` when none is due.
 *
 * Selection rules:
 * 1. Only cards with a valid positive-integer `recordId` and parseable expiry
 *    with `expireAt - now <= beforeMs` are eligible.
 * 2. Earliest `expireAt` wins.
 * 3. On equal `expireAt`, `week` beats `five-hour`.
 * 4. Deterministic fallback by `recordId` ascending.
 */
export function pickExpiringGlmResetCard(
  resetCards: Pick<QuotaResetCardsSummary, 'fiveHour' | 'week'> | null | undefined,
  beforeMs: number,
  now: number = Date.now(),
): ExpiringGlmResetCard | null {
  if (resetCards === null || resetCards === undefined) return null
  if (!Number.isFinite(beforeMs) || beforeMs < 0) return null

  const specs: ReadonlyArray<{
    list: readonly GlmResetCardItem[] | undefined
    kind: GlmResetCardKind
    resetType: GlmResetType
  }> = [
    { list: resetCards.week, kind: 'week', resetType: 'WEEK' },
    { list: resetCards.fiveHour, kind: 'five-hour', resetType: 'FIVE_HOUR' },
  ]

  const candidates: ExpiringGlmResetCard[] = []
  for (const spec of specs) {
    if (!Array.isArray(spec.list)) continue
    for (const row of spec.list) {
      if (typeof row !== 'object' || row === null) continue
      const recordId = usableRecordId(row.recordId)
      if (recordId === null) continue
      const expireAt = row.expireAt ?? parseGlmWallClockMs(row.expireTime)
      if (expireAt === undefined || !Number.isFinite(expireAt)) continue
      if (expireAt <= now || expireAt - now > beforeMs) continue
      candidates.push({
        kind: spec.kind,
        resetType: spec.resetType,
        recordId,
        grantType: typeof row.grantType === 'string' ? row.grantType.trim() : '',
        expireTime: row.expireTime,
        expireAt,
      })
    }
  }

  candidates.sort((left, right) =>
    left.expireAt - right.expireAt
    || (left.kind === right.kind ? 0 : left.kind === 'week' ? -1 : 1)
    || left.recordId - right.recordId,
  )
  return candidates[0] ?? null
}

function resetUseSucceeded(payload: unknown): boolean {
  if (typeof payload !== 'object' || payload === null) return false
  const obj = payload as Record<string, unknown>
  if (obj['success'] !== true) return false
  const code = obj['code']
  return code === undefined || code === 200 || code === 0
}

function redactAndBoundMessage(raw: string, secrets: readonly string[]): string {
  let text = raw.replace(/\s+/gu, ' ').trim()
  for (const secret of secrets) {
    if (secret !== '' && text.includes(secret)) {
      text = text.split(secret).join('[REDACTED]')
    }
  }
  return text.length > 200 ? `${text.slice(0, 199)}…` : text
}

/**
 * Redeem one specific GLM reset card by its positive-integer `recordId`.
 *
 * Refuses immediately (before calling `fetchFn`) if `baseUrl`, `apiKey`,
 * `recordId`, `resetType`, or `requestId` is invalid.
 */
export async function useGlmResetCard(input: UseGlmResetCardInput): Promise<unknown> {
  const host = typeof input.baseUrl === 'string' ? input.baseUrl.trim().replace(/\/+$/u, '') : ''
  if (!isValidHttpBaseUrl(host)) {
    throw new Error('GLM reset card use: invalid base URL')
  }
  const token = stripBearerPrefix(input.apiKey)
  if (token === '') {
    throw new Error('GLM reset card use: missing API key')
  }
  const recordId = usableRecordId(input.card?.recordId)
  const resetType = input.card?.resetType
  if (recordId === null || (resetType !== 'WEEK' && resetType !== 'FIVE_HOUR')) {
    throw new Error('GLM reset card use: positive integer recordId and valid resetType are required')
  }
  if (typeof input.requestId !== 'string' || input.requestId.trim() === '') {
    throw new Error('GLM reset card use: missing requestId')
  }
  const grantType = typeof input.card.grantType === 'string' ? input.card.grantType.trim() : ''

  const response = await input.fetchFn(`${host}${GLM_RESET_CARD_USE_PATH}`, {
    method: 'POST',
    headers: {
      authorization: token,
      'content-type': 'application/json',
      accept: 'application/json',
      'accept-language': 'en-US,en',
    },
    body: JSON.stringify({
      targetType: 'PERSONAL',
      resetType,
      recordId,
      ...(grantType !== '' ? { grantType } : {}),
      requestId: input.requestId.trim(),
    }),
    signal: combinedSignal(input.signal, RESET_CARD_USE_TIMEOUT_MS),
  })

  if (!response.ok) {
    throw new Error(`GLM reset card use: HTTP ${String(response.status)}`)
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new Error('GLM reset card use: invalid JSON response')
  }

  if (resetUseSucceeded(payload)) {
    return (payload as Record<string, unknown>)['data'] ?? null
  }

  const obj = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {}
  const rawMsg = typeof obj['msg'] === 'string' && obj['msg'].trim() !== ''
    ? obj['msg']
    : typeof obj['message'] === 'string' && obj['message'].trim() !== ''
      ? obj['message']
      : 'request unsuccessful'
  const safeMsg = redactAndBoundMessage(rawMsg, [token, input.apiKey]) || 'request unsuccessful'
  throw new Error(`GLM reset card use: ${safeMsg}`)
}
