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
import { normalizeProviderName } from '../provider-label.ts'
import type { DisplayCurrency, StatsCostTotalsFields, UsageAuxKindRow, UsageTotals } from '../wire.ts'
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
  const name = normalizeProviderName(id, rawName)
  if (id === 'deepseek-account' && name === 'DeepSeek Account') {
    return t('byProvider.deepseekAccount')
  }
  return name || id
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

const BYTE_UNITS = ['MB', 'GB', 'TB', 'PB'] as const

/**
 * Format raw bytes compactly with binary (1024-based) units: `71 KB`,
 * `1.55 MB`, `1.78 GB`. KB stays an integer; MB and above keep two decimals.
 * Once the rounded display value reaches 1024 the figure steps up a unit, so
 * large totals never print as `1024.00 MB`.
 * @param bytes - a non-negative byte count.
 * @returns the compact display string, or `0 B` for non-positive/non-finite input.
 */
export function formatCompactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (Math.round(bytes) < 1024) return `${Math.round(bytes)} B`
  const kb = bytes / 1024
  if (Math.round(kb) < 1024) return `${Math.round(kb)} KB`
  let value = kb / 1024
  let unit = 0
  while (unit < BYTE_UNITS.length - 1 && Number(value.toFixed(2)) >= 1024) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(2)} ${BYTE_UNITS[unit]}`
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
export function currencyViewOf(summary: Pick<StatsCostTotalsFields, 'currency' | 'usdExchangeRate'>): CurrencyView {
  return summary.currency === 'USD' ? { symbol: '$', rate: summary.usdExchangeRate } : CNY_VIEW
}

/**
 * Floor below which a converted monetary figure is treated as exact zero,
 * filtering IEEE-754 subtraction noise (e.g. `tree.totalCost - self.totalCost`)
 * while preserving every genuine 1-token charge (>= ~1e-8 even after USD FX).
 */
export const COST_ZERO_EPSILON = 1e-9

/**
 * Smallest two-decimal monetary display unit (`0.01` in the active display
 * currency). Positive converted amounts strictly below this render as `<0.01`.
 */
export const COST_SUB_CENT_THRESHOLD = 0.01

/** Convert a wire RMB cost into a non-negative finite display-currency amount,
 * clamping floating-point residue at `<= COST_ZERO_EPSILON` to exact `0`. */
function convertedCostOf(cost: number, view: CurrencyView): number {
  if (!Number.isFinite(cost) || !Number.isFinite(view.rate) || view.rate <= 0) return 0
  const converted = cost / view.rate
  if (!Number.isFinite(converted) || converted <= COST_ZERO_EPSILON) return 0
  return converted
}

/** Strip trailing fractional zeroes while keeping at least `minDecimals` digits. */
function trimFractionalZeroes(fixed: string, minDecimals: number): string {
  const dot = fixed.indexOf('.')
  if (dot < 0) return fixed
  let end = fixed.length
  const floor = dot + 1 + minDecimals
  while (end > floor && fixed.charCodeAt(end - 1) === 48) {
    end -= 1
  }
  return fixed.slice(0, end)
}

/**
 * Whether `cost` is a genuine positive charge strictly below one display cent
 * (`COST_ZERO_EPSILON < cost / view.rate < 0.01`). Single source of truth used
 * by UI surfaces to decide whether to attach an exact-precision hover hint.
 * @param cost - a non-negative cost in ¥ (as carried on the wire).
 * @param view - the display currency view.
 */
export function isSubCentCost(cost: number, view: CurrencyView = CNY_VIEW): boolean {
  const converted = convertedCostOf(cost, view)
  return converted > 0 && converted < COST_SUB_CENT_THRESHOLD
}

/**
 * Cost as display text: two decimals plus the view's symbol SUFFIXED —
 * `1.25￥` — matching the dock row's number-first unit idiom (`12.2M tok`,
 * `98%`), where every reading leads with its magnitude. USD divides the
 * wire's RMB amount by the exchange rate (`0.18$` under a rate-7 view).
 * Genuine positive charges strictly below `0.01` in the active display
 * currency render as `<0.01￥` / `<0.01$` so tiny billed requests never masquerade
 * as zero-cost or excluded rows; exact zero (and floating-point residue at
 * `<= COST_ZERO_EPSILON`) stays `0.00￥` / `0.00$`.
 * @param cost - a non-negative cost in ¥ (as carried on the wire).
 * @param view - the display currency view.
 * @returns e.g. `1.25￥`, `<0.01￥`, or `0.18$` under a rate-7 USD view.
 */
export function formatCost(cost: number, view: CurrencyView = CNY_VIEW): string {
  const converted = convertedCostOf(cost, view)
  if (converted === 0) return `0.00${view.symbol}`
  if (converted < COST_SUB_CENT_THRESHOLD) return `<0.01${view.symbol}`
  return `${converted.toFixed(2)}${view.symbol}`
}

/**
 * Higher-precision cost text for hover hints on sub-cent figures:
 * - Zero / `>= 0.01`: matches {@link formatCost}.
 * - `[0.0001, 0.00995)`: four decimals (`0.0034￥`).
 * - `[0.00995, 0.01)`: up to six decimals without rounding up to `0.0100`, so
 *   the tooltip never contradicts the `<0.01` main label.
 * - `(COST_ZERO_EPSILON, 0.0001)`: up to six decimals stripped of trailing
 *   zeroes, or `<0.000001` below `1e-6` so tiny billed charges never read `0.0000`.
 * @param cost - a non-negative cost in ¥ (as carried on the wire).
 * @param view - the display currency view.
 */
export function formatCostExact(cost: number, view: CurrencyView = CNY_VIEW): string {
  const converted = convertedCostOf(cost, view)
  if (converted === 0) return `0.00${view.symbol}`
  if (converted >= COST_SUB_CENT_THRESHOLD) return `${converted.toFixed(2)}${view.symbol}`
  if (converted < 1e-6) return `<0.000001${view.symbol}`
  if (converted < 0.0001) {
    return `${trimFractionalZeroes(converted.toFixed(6), 4)}${view.symbol}`
  }
  const fourDec = converted.toFixed(4)
  if (Number(fourDec) < COST_SUB_CENT_THRESHOLD) {
    return `${fourDec}${view.symbol}`
  }
  const sixDec = converted.toFixed(6)
  if (Number(sixDec) < COST_SUB_CENT_THRESHOLD) {
    return `${trimFractionalZeroes(sixDec, 4)}${view.symbol}`
  }
  return `0.009999${view.symbol}`
}

/**
 * Compact cost label for chart Y-axis ticks and average-line annotations.
 * Unlike {@link formatCost}, positive sub-cent tick values render with 3–4
 * fractional digits (e.g. `0.002￥`, `0.0025￥`) instead of collapsing multiple
 * ticks into duplicate `<0.01￥` labels.
 * @param cost - a non-negative cost in ¥ (as carried on the wire).
 * @param view - the display currency view.
 */
export function formatCostAxisTick(cost: number, view: CurrencyView = CNY_VIEW): string {
  const converted = convertedCostOf(cost, view)
  if (converted === 0) return `0.00${view.symbol}`
  if (converted >= COST_SUB_CENT_THRESHOLD) return `${converted.toFixed(2)}${view.symbol}`
  if (converted >= 0.001) {
    const fixed = converted.toFixed(4)
    if (Number(fixed) >= COST_SUB_CENT_THRESHOLD) return `0.0099${view.symbol}`
    return `${trimFractionalZeroes(fixed, 3)}${view.symbol}`
  }
  if (converted >= 0.0001) {
    return `${trimFractionalZeroes(converted.toFixed(4), 4)}${view.symbol}`
  }
  if (converted >= 1e-6) {
    return `${trimFractionalZeroes(converted.toFixed(6), 4)}${view.symbol}`
  }
  return `<0.000001${view.symbol}`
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
  if (!Number.isFinite(ms) || ms < 0) return '—'
  const s = ms / 1000
  if (s < 59.95) return `${String(Math.round(s * 10) / 10)}s`
  const whole = Math.round(s)
  return `${Math.floor(whole / 60)}m${whole % 60}s`
}

/**
 * Compact stage / wall-clock duration text for the Usage view's execution KPI
 * card and hover breakdown:
 * - `0` → `0s`
 * - `(0, 100ms)` → `<0.1s` (never hides positive durations behind `0s`)
 * - `< 60s` → one decimal with `.0` stripped (`0.4s`, `12.3s`, `45s`)
 * - `< 1h` → whole minutes & seconds (`2m42s`, `3m`)
 * - `>= 1h` → whole hours & minutes (`1h12m`, `2h`)
 * @param ms - non-negative duration in milliseconds.
 * @returns compact formatted duration string.
 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  if (ms < 100) return '<0.1s'
  const secs = ms / 1000
  if (secs < 59.95) {
    const rounded = Math.round(secs * 10) / 10
    return `${String(rounded)}s`
  }
  const wholeSecs = Math.round(secs)
  if (wholeSecs < 3_600) {
    const mins = Math.floor(wholeSecs / 60)
    const remSecs = wholeSecs % 60
    return remSecs === 0 ? `${String(mins)}m` : `${String(mins)}m${String(remSecs)}s`
  }
  const wholeMins = Math.round(wholeSecs / 60)
  const hours = Math.floor(wholeMins / 60)
  const remMins = wholeMins % 60
  return remMins === 0 ? `${String(hours)}h` : `${String(hours)}h${String(remMins)}m`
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

/** Local calendar weekdays, Monday-first, aligned with `pricing.weekday.*`. */
const REQUEST_DAY_WEEKDAY_KEYS = [
  'pricing.weekday.1',
  'pricing.weekday.2',
  'pricing.weekday.3',
  'pricing.weekday.4',
  'pricing.weekday.5',
  'pricing.weekday.6',
  'pricing.weekday.7',
] as const

/** Local calendar months, aligned with `chart.heatmap.month.*`. */
const REQUEST_DAY_MONTH_KEYS = [
  'chart.heatmap.month.1',
  'chart.heatmap.month.2',
  'chart.heatmap.month.3',
  'chart.heatmap.month.4',
  'chart.heatmap.month.5',
  'chart.heatmap.month.6',
  'chart.heatmap.month.7',
  'chart.heatmap.month.8',
  'chart.heatmap.month.9',
  'chart.heatmap.month.10',
  'chart.heatmap.month.11',
  'chart.heatmap.month.12',
] as const

/** UTC-midnight encoding of a local calendar date, for whole-day arithmetic. */
function localDayNumber(ms: number): number {
  const date = new Date(ms)
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())
}

/**
 * Local calendar-day key for grouping request rows by day. Uses the browser's
 * local timezone, matching the `formatTimeOfDay` column beside it.
 * @param ms - epoch milliseconds.
 */
export function requestDayKey(ms: number): string {
  const date = new Date(ms)
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
}

/**
 * Date-divider label for the request-pool history table: e.g.
 * `12月27日 周日` / `2025年12月27日 周六`, prefixed with `昨天 · ` or `前天 · `
 * when the local calendar day sits 1 or 2 days before `now`. The year appears
 * only when it differs from `now`'s year; a request from today carries the
 * plain date (today groups never render a divider).
 * @param ms - the first request's display time in the group, epoch ms.
 * @param now - reference "today" epoch ms (the render time).
 * @param t - locale lookup for the weekday and month names.
 */
export function formatRequestDay(ms: number, now: number, t: TranslateNS<'token-usage'>): string {
  const date = new Date(ms)
  const month = t(REQUEST_DAY_MONTH_KEYS[date.getMonth()]!)
  const weekday = t(REQUEST_DAY_WEEKDAY_KEYS[(date.getDay() + 6) % 7]!)
  const day = String(date.getDate())
  const year = date.getFullYear()
  const dateText = year === new Date(now).getFullYear()
    ? t('pool.dayDivider.date', { month, day, weekday })
    : t('pool.dayDivider.dateWithYear', { year: String(year), month, day, weekday })
  const daysAgo = Math.round((localDayNumber(now) - localDayNumber(ms)) / 86_400_000)
  if (daysAgo === 1) return t('pool.dayDivider.yesterday', { date: dateText })
  if (daysAgo === 2) return t('pool.dayDivider.dayBeforeYesterday', { date: dateText })
  return dateText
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
 * Format a compact budget number with thousand separators: non-finite or
 * `<= COST_ZERO_EPSILON` yields `'0'`, genuine positive values `< 0.01` yield
 * `'<0.01'` (unless `allowSubCent: false`, used for configured limits),
 * `>= 100` rounds to integer, `>= 10` keeps at most 1 decimal, and `< 10`
 * keeps up to 2 decimals.
 * @param amount - budget spent or limit value.
 * @param options - pass `{ allowSubCent: false }` for configured budget limits.
 */
export function formatBudgetNumber(
  amount: number,
  options?: { allowSubCent?: boolean },
): string {
  if (!Number.isFinite(amount) || amount <= COST_ZERO_EPSILON) return '0'
  if (amount < COST_SUB_CENT_THRESHOLD) {
    if (options?.allowSubCent !== false) return '<0.01'
    return Number(amount.toFixed(4)).toLocaleString('en-US', { maximumFractionDigits: 4 })
  }
  if (amount >= 100) return Math.round(amount).toLocaleString('en-US')
  if (amount >= 10) return Number(amount.toFixed(1)).toLocaleString('en-US', { maximumFractionDigits: 1 })
  return Number(amount.toFixed(2)).toLocaleString('en-US', { maximumFractionDigits: 2 })
}

/**
 * Format a compact budget figure for the given display currency with a suffixed
 * symbol matching {@link formatCost} (`200￥`, `6,000￥`, `55.6￥`, `5$`, `<0.01￥`).
 * @param amount - non-negative amount in `currency`.
 * @param currency - active display currency (`'CNY'` or `'USD'`).
 */
export function formatBudgetAmount(amount: number, currency: DisplayCurrency): string {
  return `${formatBudgetNumber(amount)}${currency === 'USD' ? '$' : '￥'}`
}

/**
 * Format a budget `spent / limit` pair with a single trailing currency symbol.
 * Sub-cent positive `spent` values render as `<0.01`, while configured `limit`
 * values never collapse into `<0.01`.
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
  return `${left}${sep}${formatBudgetNumber(limit, { allowSubCent: false })}${sym}`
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
