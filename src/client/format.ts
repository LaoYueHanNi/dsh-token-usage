/**
 * Browser-side display formatting of the token-usage settings page: token
 * abbreviation (K/M/B), the cache hit rate, the cost/rate figures of the
 * pricing layer (wire amounts are RMB; the currency view converts them to
 * the region-picked display currency, ¥ or $), and the failure-pill
 * tooltip labels. Pure functions only, shared by the section and the
 * trend chart.
 *
 * @module token-usage/client/format
 */

import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { DisplayCurrency, UsageAuxKindRow, UsageSummary, UsageTotals } from '../wire.ts'
import type { TokenUsageKey } from './locales.ts'

/** Known `LlmFailure.code`s that have a `fail.*` locale label. An unknown
 * future code is not in this map and the tooltip renders it verbatim. */
const FAILURE_CODE_LABEL_KEYS = {
  ABORTED: 'fail.ABORTED',
  ACCOUNT_QUOTA: 'fail.ACCOUNT_QUOTA',
  ACCOUNT_SIGN_IN_REQUIRED: 'fail.ACCOUNT_SIGN_IN_REQUIRED',
  ACCOUNT_TOKEN_INVALID: 'fail.ACCOUNT_TOKEN_INVALID',
  AUTH: 'fail.AUTH',
  BUDGET_EXCEEDED: 'fail.BUDGET_EXCEEDED',
  CLIENT_UPGRADE_REQUIRED: 'fail.CLIENT_UPGRADE_REQUIRED',
  CONTENT_REFUSED: 'fail.CONTENT_REFUSED',
  CONTEXT_WINDOW_EXCEEDED: 'fail.CONTEXT_WINDOW_EXCEEDED',
  EMPTY_RESPONSE: 'fail.EMPTY_RESPONSE',
  FILES_API: 'fail.FILES_API',
  IMAGE_OFFLOAD_REQUIRED: 'fail.IMAGE_OFFLOAD_REQUIRED',
  INVALID_CREDENTIAL: 'fail.INVALID_CREDENTIAL',
  INVALID_REQUEST: 'fail.INVALID_REQUEST',
  INVALID_RESPONSE: 'fail.INVALID_RESPONSE',
  MALFORMED_RESPONSE: 'fail.MALFORMED_RESPONSE',
  MISSING_CREDENTIAL: 'fail.MISSING_CREDENTIAL',
  MODEL_SWITCH_COMPACTION_FAILED: 'fail.MODEL_SWITCH_COMPACTION_FAILED',
  MODEL_UNSUPPORTED: 'fail.MODEL_UNSUPPORTED',
  NO_ADAPTER: 'fail.NO_ADAPTER',
  PI_AI_ERROR: 'fail.PI_AI_ERROR',
  QUOTA: 'fail.QUOTA',
  RATE_LIMIT: 'fail.RATE_LIMIT',
  REQUEST_EXTENSION: 'fail.REQUEST_EXTENSION',
  REQUEST_HEADERS: 'fail.REQUEST_HEADERS',
  SERVER: 'fail.SERVER',
  STREAM_CLOSED: 'fail.STREAM_CLOSED',
  TIMEOUT: 'fail.TIMEOUT',
  TRANSPORT: 'fail.TRANSPORT',
  UNKNOWN: 'fail.UNKNOWN',
  UNKNOWN_MODEL: 'fail.UNKNOWN_MODEL',
  UNSUPPORTED_CONTENT: 'fail.UNSUPPORTED_CONTENT',
  UNSUPPORTED_OPTION: 'fail.UNSUPPORTED_OPTION',
  UNSUPPORTED_REASONING_EFFORT: 'fail.UNSUPPORTED_REASONING_EFFORT',
} as const satisfies Record<string, TokenUsageKey>

/** Display label of a provider route key: the payload's name registry
 * (route key → latest display name) wins; a missing or empty entry falls
 * back to the key itself, so a route the registry never saw still shows.
 * The rule is shared with the host side (`src/provider-label.ts`). */
export { providerLabel } from '../provider-label.ts'

/**
 * Locale-aware provider display label for client UI surfaces: aligns
 * `deepseek-account` with DSH 0.3's localized label ("DeepSeek 账号" /
 * "DeepSeek Account") and `deepseek-official` with "DeepSeek API".
 */
export function localizedProviderLabel(
  id: string,
  rawName: string | undefined,
  t: TranslateNS<'token-usage'>,
): string {
  if (id === 'deepseek-account' && (rawName === undefined || rawName === '' || rawName === 'DeepSeek Account' || rawName === 'DeepSeek')) {
    return t('byProvider.deepseekAccount')
  }
  if (id === 'deepseek-official' && (rawName === undefined || rawName === '' || rawName === 'DeepSeek' || rawName === 'DeepSeek ApiKey')) {
    return 'DeepSeek API'
  }
  return rawName !== undefined && rawName !== '' ? rawName : id
}

/** One decimal below 10, integer otherwise, trailing `.0` stripped. */
function scale(value: number): string {
  if (value >= 10) return String(Math.round(value))
  const oneDecimal = value.toFixed(1)
  return oneDecimal.endsWith('.0') ? oneDecimal.slice(0, -2) : oneDecimal
}

/**
 * Abbreviate a token count: raw below 1K, `xxK` below 1M, `xxM` below 10 亿
 * (1e9) — 1 亿 is `100M`, 2.5 亿 is `250M`, 9.5 亿 is `950M` — and `xxB`
 * only from 10 亿 up (B = 10 亿, no fractional-B tier): `1B`, `1.5B`, `3B`.
 * One decimal while the scaled value is below 10, integer otherwise —
 * `950K`, `1.5M`, `950M`, `3B`.
 * @param count - a non-negative token count.
 * @returns the compact display string.
 */
export function formatTokens(count: number): string {
  if (count < 1_000) return String(count)
  if (count < 1_000_000) return scale(count / 1_000) + 'K'
  if (count < 1_000_000_000) return scale(count / 1_000_000) + 'M'
  return scale(count / 1_000_000_000) + 'B'
}

/** Always one decimal (stripped when `.0`), unlike {@link scale}: percentages keep their precision. */
function percent(value: number): string {
  const oneDecimal = value.toFixed(1)
  return oneDecimal.endsWith('.0') ? oneDecimal.slice(0, -2) : oneDecimal
}

/**
 * Cache hit rate as display text: cache reads over served input
 * (missed input + cache reads). `—` when nothing was served.
 * @param totals - the aggregated totals.
 * @returns e.g. `87.5%`, or `—` for an empty denominator.
 */
export function formatHitRate(totals: UsageTotals): string {
  return hitRateDisplay(totals).text
}

/**
 * The threshold bucket the chip color picks from. Four levels (worst →
 * best) along one warm→cool traffic-light arc:
 *   <60%  `critical` (red)
 *   60–80% `amber`   (orange-yellow — "needs attention")
 *   80–95% `lime`    (yellow-green — "almost there")
 *   ≥95%  `healthy` (green)
 *
 * Violet/teal were tried earlier to dodge the cost cell's warn accent,
 * but they sit on opposite sides of the hue wheel so the middle two
 * stops never read as a progression. Cost figures are now uncolored,
 * so the classic red→amber→lime→green scale is free again.
 *
 * The empty-denominator path lands in `amber` so a brand-new session
 * neither alarms (`critical`) nor celebrates (`healthy`).
 */
export type HitRateBand = 'critical' | 'amber' | 'lime' | 'healthy'

/** Hit-rate thresholds (inclusive lower bound, exclusive upper). Boundary
 * values sit in the higher tier: 0.60 is `amber`, 0.80 is `lime`, 0.95
 * is `healthy`. The numbers are guideposts, not hard cutoffs — a 78%
 * cache hit rate is still in `amber`, exactly because cache misses at
 * ~1/5 of requests is worth flagging. */
const HIT_RATE_AMBER = 0.60
const HIT_RATE_LIME = 0.80
const HIT_RATE_HEALTHY = 0.95

/** Map a 0-1 fraction to one of the four chip color buckets. */
export function bandOf(hitRate: number): HitRateBand {
  if (hitRate >= HIT_RATE_HEALTHY) return 'healthy'
  if (hitRate >= HIT_RATE_LIME) return 'lime'
  if (hitRate >= HIT_RATE_AMBER) return 'amber'
  return 'critical'
}

/** Cache hit rate broken out into a display shape: the text the user sees
 * plus the color bucket the UI maps onto it. Sessions with no served input
 * read `—` in the `amber` bucket so a fresh session never paints cold. */
export interface HitRateDisplay {
  text: string
  band: HitRateBand
}

/**
 * Compute the cache hit rate's display shape in one pass.
 * @param totals - the aggregated totals.
 * @returns `{ text, band }` — `text` is `—` for an empty denominator,
 * `band` defaults to `amber` so an unused session reads as a mild
 * "no signal yet" (neither alarming nor celebratory).
 */
export function hitRateDisplay(totals: UsageTotals): HitRateDisplay {
  const served = totals.inputTokens + totals.cacheReadTokens
  if (served === 0) return { text: '—', band: 'amber' }
  const rate = totals.cacheReadTokens / served
  return {
    text: `${percent(rate * 100)}%`,
    band: bandOf(rate),
  }
}

/**
 * How cost figures render: the symbol plus, for USD, the RMB-per-USD
 * divisor every wire amount (always RMB) divides by for display.
 */
export interface CurrencyView {
  symbol: '￥' | '$'
  /** RMB per USD; 1 in the CNY view (amounts pass through untouched). */
  rate: number
}

/** The RMB display view: amounts render as stored. The CNY sign is the
 * fullwidth ￥ (U+FFE5) — the standard RMB glyph in a Chinese UI, and the
 * suffix the number-first cost idiom reads naturally with. */
const CNY_VIEW: CurrencyView = { symbol: '￥', rate: 1 }

/**
 * The display view of one stats summary: USD when the region pick says so
 * (amounts ÷ `usdExchangeRate`, `$` prefix), else RMB as stored.
 * @param summary - the stats payload (its `currency`/`usdExchangeRate` fields).
 * @returns the view the format functions render through.
 */
export function currencyViewOf(summary: Pick<UsageSummary, 'currency' | 'usdExchangeRate'>): CurrencyView {
  return summary.currency === 'USD' ? { symbol: '$', rate: summary.usdExchangeRate } : CNY_VIEW
}

/**
 * Cost as display text: two decimals plus the view's symbol SUFFIXED —
 * `1.25¥` — matching the dock row's number-first unit idiom (`12.2M tok`,
 * `98%`), where every reading leads with its magnitude. USD divides the
 * wire's RMB amount by the exchange rate (`0.18$` under a rate-7 view).
 * A cost is always shown, never omitted.
 * @param cost - a non-negative cost in ¥ (as carried on the wire).
 * @param view - the display currency view.
 * @returns e.g. `1.25¥`, or `0.18$` under a rate-7 USD view.
 */
export function formatCost(cost: number, view: CurrencyView = CNY_VIEW): string {
  return `${(cost / view.rate).toFixed(2)}${view.symbol}`
}

/**
 * A per-million-token rate as display text, converted through the view:
 * integral rates stay bare (`8`, `$1.14`-style conversion applied first for
 * USD), fractional ones keep up to four decimals with trailing zeros
 * stripped and a two-decimal minimum (`0.50`, `0.25`, `0.025`). The caller
 * appends the `/M` unit and the view's symbol where needed.
 * @param rate - a non-negative rate in ¥ per million tokens.
 * @param view - the display currency view.
 * @returns the display string (symbol-less, converted for USD).
 */
export function formatRate(rate: number, view: CurrencyView = CNY_VIEW): string {
  const converted = rate / view.rate
  if (Number.isInteger(converted)) return String(converted)
  let s = converted.toFixed(4)
  const dot = s.indexOf('.')
  s = s.replace(/0+$/u, '')
  if (s.endsWith('.')) s += '00'
  const minEnd = dot + 3
  while (s.length < minEnd) s += '0'
  return s
}

/**
 * A per-million-token rate as complete display text: the view's symbol plus
 * {@link formatRate}'s converted number — what the pricing table cells render.
 * @param rate - a non-negative rate in ¥ per million tokens.
 * @param view - the display currency view.
 * @returns e.g. `¥8`, or `$1.1429` under a rate-7 USD view.
 */
export function formatRateWithSymbol(rate: number, view: CurrencyView = CNY_VIEW): string {
  return `${view.symbol}${formatRate(rate, view)}`
}

/**
 * Average first-token latency in the shell's compact duration shape:
 * one decimal under a minute (`45.2s`), `2m42s` from there on.
 * @param ms - total first-token latency.
 * @returns the display string.
 */
export function formatTtft(ms: number): string {
  const s = ms / 1000
  if (s < 60) return `${String(Math.round(s * 10) / 10)}s`
  const whole = Math.round(s)
  return `${Math.floor(whole / 60)}m${whole % 60}s`
}

/**
 * Decode-throughput display figure in the shell's shape: whole tokens from
 * ten up, one decimal below (the `tok/s` unit lives in the locale template).
 * @param tokensPerSecond - tokens per second.
 * @returns the display number.
 */
export function formatSpeed(tokensPerSecond: number): string {
  const clamped = Math.max(0, tokensPerSecond)
  return clamped >= 10 ? String(Math.round(clamped)) : String(Math.round(clamped * 10) / 10)
}

/**
 * One request's cache-hit rate as display text, for the usage tab's request
 * pool ONLY: at most one decimal (`49.96%` → `50%` — the rounding that the
 * raw-value-first policy must see through). Undefined renders `—` (unknown,
 * never 0%). The global `hitRateDisplay` keeps summarizing whole sessions.
 * @param rate - the raw [0,1] rate, or undefined when unknown.
 */
export function formatRequestRate(rate: number | undefined): string {
  if (rate === undefined || !Number.isFinite(rate)) return '—'
  return `${percent(rate * 100)}%`
}

/**
 * A full-precision rate text for tooltips: two decimals (`49.96%`), so a
 * displayed `50%` that is actually below the threshold can explain itself.
 */
export function formatRequestRateExact(rate: number): string {
  return `${(rate * 100).toFixed(2)}%`
}

/**
 * Time-of-day text for a request-pool row (`15:45:08`, locale-independent
 * zero-padded) — the compact column form the 11-column table needs.
 * @param ms - epoch milliseconds.
 */
export function formatTimeOfDay(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * The failure pill's hover tooltip text: one `label ×count` line per failure
 * class, largest count first (code name ascending breaks ties), newline-joined —
 * the shell Tooltip renders `pre-line`, so each line lands on its own row.
 * Known `LlmFailure.code`s map through `fail.*` locale keys (限流 / Rate
 * limited); an unknown future code renders verbatim. A legacy shape without
 * the breakdown, or an empty map, yields '' and the caller suppresses the
 * tooltip.
 * @param byCode - the per-code failure counts from the totals (may be undefined).
 * @param t - locale lookup; codes without a `fail.*` key stay verbatim.
 * @returns the multi-line tooltip label, or '' when there is nothing to show.
 */
export function failuresTooltip(
  byCode: Record<string, number> | undefined,
  t: TranslateNS<'token-usage'>,
): string {
  if (byCode === undefined) return ''
  return Object.entries(byCode)
    .filter(([, count]) => count > 0)
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([code, count]) => `${failureCodeLabel(code, t)} ×${count}`)
    .join('\n')
}

/** Locale label for one failure code; unknown codes stay verbatim. */
export function failureCodeLabel(code: string, t: TranslateNS<'token-usage'>): string {
  if (Object.hasOwn(FAILURE_CODE_LABEL_KEYS, code)) {
    return t(FAILURE_CODE_LABEL_KEYS[code as keyof typeof FAILURE_CODE_LABEL_KEYS])
  }
  return code
}

/**
 * The overhead pill's hover tooltip text: one `label ×count` line per
/**
 * Total auxiliary (bypass) call count: completed requests plus recorded
 * failures (for example `CONTENT_REFUSED` aux calls that billed before
 * refusal). Kept shared so the overhead pill, card rows, tooltip and detail
 * tab gate stay aligned.
 * @param totals - the totals bucket (usually `aux.total` or a kind row's totals).
 * @returns completed requests plus failures (treating absent failures as 0).
 */
export function auxCallCount(totals: Pick<UsageTotals, 'requests' | 'failures'>): number {
  return totals.requests + (totals.failures ?? 0)
}

/**
 * Format a compact budget number with thousand separators: non-finite or `<= 0`
 * yields `'0'`, `>= 100` rounds to integer, `>= 10` keeps at most 1 decimal,
 * and `< 10` keeps up to 2 decimals.
 * @param amount - budget spent or limit value.
 */
export function formatBudgetNumber(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '0'
  if (amount >= 100) return Math.round(amount).toLocaleString('en-US')
  if (amount >= 10) return Number(amount.toFixed(1)).toLocaleString('en-US', { maximumFractionDigits: 1 })
  return Number(amount.toFixed(2)).toLocaleString('en-US', { maximumFractionDigits: 2 })
}

/**
 * Format a compact budget figure for the given display currency with a suffixed
 * symbol matching {@link formatCost} (`200￥`, `6,000￥`, `55.6￥`, `5$`).
 * @param amount - non-negative amount in `currency`.
 * @param currency - active display currency (`'CNY'` or `'USD'`).
 */
export function formatBudgetAmount(amount: number, currency: DisplayCurrency): string {
  return `${formatBudgetNumber(amount)}${currency === 'USD' ? '$' : '￥'}`
}

/**
 * Format a budget `spent / limit` pair with a single trailing currency symbol.
 * @param spent - spent amount in `currency`, or `null` when pricing is unavailable.
 * @param limit - positive budget limit in `currency`.
 * @param currency - active display currency (`'CNY'` or `'USD'`).
 * @param compact - omit spaces around `/` when true (e.g. `0/200￥` vs `0 / 200￥`).
 */
export function formatBudgetPair(
  spent: number | null,
  limit: number,
  currency: DisplayCurrency,
  compact = false,
): string {
  const sym = currency === 'USD' ? '$' : '￥'
  const sep = compact ? '/' : ' / '
  const left = spent === null ? '—' : formatBudgetNumber(spent)
  return `${left}${sep}${formatBudgetNumber(limit)}${sym}`
}

/**
 * Multi-line tooltip text for the overview card's `OverheadPill`: one line per
 * auxiliary kind, count descending, newline-joined — the same shape as
 * {@link failuresTooltip}. An absent breakdown yields '' and the caller
 * suppresses the tooltip (the pill itself still shows its count).
 * @param byKind - the per-kind rows of the aux summary (may be undefined).
 * @param t - locale lookup (`aux.kind.*`; the kind is a closed union, so
 *   every value has a key).
 * @returns the multi-line tooltip label, or '' when there is nothing to show.
 */
export function overheadTooltip(
  byKind: readonly UsageAuxKindRow[] | undefined,
  t: TranslateNS<'token-usage'>,
): string {
  if (byKind === undefined) return ''
  return byKind
    .filter(row => auxCallCount(row.totals) > 0)
    .sort((left, right) => auxCallCount(right.totals) - auxCallCount(left.totals))
    .map(row => `${t(`aux.kind.${row.auxKind}`)} ×${auxCallCount(row.totals).toLocaleString()}`)
    .join('\n')
}
