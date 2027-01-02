/**
 * Bilingual copy, numeric formatting, and quota error localization for the
 * `dsh-go` native UI surfaces.
 *
 * Pure and zero-dependency; safe for both runtime and offline `check.mjs`.
 *
 * @module token-usage/dsh-go/i18n
 */

import type {
  DisplayCurrency,
  HealthLevel,
  QuotaError,
  QuotaWindow,
} from '../wire.ts'

export type DshGoLocale = 'zh' | 'en'

export interface DshGoStrings {
  usageTitle: string
  sessionDetailTitle: string
  quotaTitle: string
  tabUsage: string
  tabQuota: string

  rangeLabel: string
  rangeSession: string
  rangeToday: string
  range7d: string
  range30d: string

  kpiCost: string
  kpiTokens: string
  kpiCacheHit: string
  kpiLiveSpeed: string
  kpiLastSpeed: string
  kpiUnpricedHint: string
  kpiPricingUnavailableHint: string
  requestsCaption: (count: number) => string

  dockSessionCost: string
  dockTodayCost: string
  dockWeekCost: string
  dockTotalTokens: string
  dockOpenSessionDetail: string
  dockOpenGlobalDetail: string
  dockDetailTrailing: string

  overviewTopModel: string
  overviewCalls: string
  overviewSpeed: string
  overviewOpenDetail: string

  sectionBreakdownTitle: string

  breakdownInput: string
  breakdownCacheRead: string
  breakdownCacheWrite: string
  breakdownOutput: string
  breakdownRequests: string
  breakdownRegion: string
  regionDomestic: string
  regionOverseas: string

  modelsHeading: string
  modelSubtitle: (tokens: string, requests: number) => string
  noModelsTitle: string
  noModelsSubtitle: string

  actionCopySummary: string
  actionRefreshQuota: string
  toastCopied: string
  toastRefreshed: string
  toastRefreshFailed: string
  pendingRefreshing: string

  healthSummary: (pressurePct: number, level: HealthLevel) => string

  quotaEmptyTitle: string
  quotaEmptyMessage: string
  quotaLoadingTitle: string
  quotaLoadingMessage: string
  quotaDisabledTitle: string
  quotaDisabledMessage: string
  quotaNoWindows: string
  quotaBadgeError: string
  quotaMoreProviders: (omitted: number) => string
  quotaUpdatedAt: (hhmm: string) => string
  quotaRemainingPct: (pct: number) => string
  quotaResetIn: (duration: string) => string
  quotaResetLabel: (windowLabel: string) => string

  copyHeader: (rangeLabel: string) => string
  copyCostLine: (cost: string) => string
  copyTokensLine: (tokens: string, requests: number, cacheHit: string) => string
  copyTopModelLine: (model: string, cost: string) => string
}

const ZH_STRINGS: DshGoStrings = {
  usageTitle: 'Token 用量',
  sessionDetailTitle: '本对话用量',
  quotaTitle: '供应商额度',
  tabUsage: '用量统计',
  tabQuota: '供应商额度',

  rangeLabel: '统计周期',
  rangeSession: '本对话',
  rangeToday: '今日',
  range7d: '7 天',
  range30d: '30 天',

  kpiCost: '费用',
  kpiTokens: 'Token',
  kpiCacheHit: '缓存命中',
  kpiLiveSpeed: '实时速率',
  kpiLastSpeed: '最近速率',
  kpiUnpricedHint: '含未定价模型',
  kpiPricingUnavailableHint: '价目表未就绪',
  requestsCaption: count => `${String(count)} 次调用`,

  dockSessionCost: '本对话',
  dockTodayCost: '今日费用',
  dockWeekCost: '7 天费用',
  dockTotalTokens: '总 Token',
  dockOpenSessionDetail: '查看当前会话详情',
  dockOpenGlobalDetail: '查看全局用量与额度',
  dockDetailTrailing: '详情',

  overviewTopModel: '主力模型',
  overviewCalls: '调用次数',
  overviewSpeed: '输出速率',
  overviewOpenDetail: '查看本对话详情',

  sectionBreakdownTitle: 'Token 构成明细',

  breakdownInput: '输入 Token',
  breakdownCacheRead: '缓存读取',
  breakdownCacheWrite: '缓存写入',
  breakdownOutput: '输出 Token',
  breakdownRequests: '请求次数',
  breakdownRegion: '计价币种',
  regionDomestic: 'CNY (¥)',
  regionOverseas: 'USD ($)',

  modelsHeading: '模型费用',
  modelSubtitle: (tokens, requests) => `${tokens} tok · ${String(requests)} 次`,
  noModelsTitle: '暂无记录',
  noModelsSubtitle: '当前周期内没有模型调用',

  actionCopySummary: '复制摘要',
  actionRefreshQuota: '刷新额度',
  toastCopied: '已复制用量摘要',
  toastRefreshed: '额度已更新',
  toastRefreshFailed: '额度刷新失败，请稍后重试',
  pendingRefreshing: '正在刷新额度…',

  healthSummary: (pressurePct, level) => {
    const label = level === 'critical' ? '需关注' : level === 'warn' ? '偏高' : '状态良好'
    return `上下文占用 ${String(pressurePct)}% · ${label}`
  },

  quotaEmptyTitle: '暂无可展示的供应商额度',
  quotaEmptyMessage: '尚未配置支持额度查询的供应商凭据，可在 DSH 设置中配置。',
  quotaLoadingTitle: '正在加载供应商额度',
  quotaLoadingMessage: '正在读取已配置供应商的额度信息，请稍候或点击刷新。',
  quotaDisabledTitle: '供应商额度未启用',
  quotaDisabledMessage: '未启用供应商额度模块，当前仅提供 Token 用量统计。',
  quotaNoWindows: '该供应商暂未返回额度窗口',
  quotaBadgeError: '异常',
  quotaMoreProviders: omitted => `其余 ${String(omitted)} 个供应商请在网页端查看`,
  quotaUpdatedAt: hhmm => `更新于 ${hhmm}`,
  quotaRemainingPct: pct => `剩余 ${String(pct)}%`,
  quotaResetIn: duration => `${duration}后重置`,
  quotaResetLabel: label => `${label}重置`,

  copyHeader: rangeLabel => `[Token 用量 · ${rangeLabel}]`,
  copyCostLine: cost => `费用：${cost}`,
  copyTokensLine: (tokens, requests, cacheHit) => `Token：${tokens}（${String(requests)} 次调用，缓存命中 ${cacheHit}）`,
  copyTopModelLine: (model, cost) => `主力模型：${model}（${cost}）`,
}

const EN_STRINGS: DshGoStrings = {
  usageTitle: 'Token Usage',
  sessionDetailTitle: 'Chat usage',
  quotaTitle: 'Provider quota',
  tabUsage: 'Usage',
  tabQuota: 'Quotas',

  rangeLabel: 'Range',
  rangeSession: 'Chat',
  rangeToday: 'Today',
  range7d: '7d',
  range30d: '30d',

  kpiCost: 'Cost',
  kpiTokens: 'Tokens',
  kpiCacheHit: 'Cache hit',
  kpiLiveSpeed: 'Live speed',
  kpiLastSpeed: 'Last speed',
  kpiUnpricedHint: 'Unpriced models',
  kpiPricingUnavailableHint: 'Pricing unavailable',
  requestsCaption: count => (count === 1 ? '1 call' : `${String(count)} calls`),

  dockSessionCost: 'Chat',
  dockTodayCost: 'Today',
  dockWeekCost: '7d cost',
  dockTotalTokens: 'Tokens',
  dockOpenSessionDetail: 'Open chat usage details',
  dockOpenGlobalDetail: 'Open global usage & quotas',
  dockDetailTrailing: 'Details',

  overviewTopModel: 'Top model',
  overviewCalls: 'Calls',
  overviewSpeed: 'Output speed',
  overviewOpenDetail: 'View chat details',

  sectionBreakdownTitle: 'Token breakdown',

  breakdownInput: 'Input tokens',
  breakdownCacheRead: 'Cache read',
  breakdownCacheWrite: 'Cache write',
  breakdownOutput: 'Output tokens',
  breakdownRequests: 'Requests',
  breakdownRegion: 'Currency',
  regionDomestic: 'CNY (¥)',
  regionOverseas: 'USD ($)',

  modelsHeading: 'Top models',
  modelSubtitle: (tokens, requests) => `${tokens} tok · ${String(requests)} ${requests === 1 ? 'call' : 'calls'}`,
  noModelsTitle: 'No usage yet',
  noModelsSubtitle: 'No model calls in this range',

  actionCopySummary: 'Copy summary',
  actionRefreshQuota: 'Refresh',
  toastCopied: 'Usage summary copied',
  toastRefreshed: 'Quotas refreshed',
  toastRefreshFailed: 'Failed to refresh quotas',
  pendingRefreshing: 'Refreshing quotas…',

  healthSummary: (pressurePct, level) => {
    const label = level === 'critical' ? 'Critical' : level === 'warn' ? 'Elevated' : 'Healthy'
    return `Context ${String(pressurePct)}% · ${label}`
  },

  quotaEmptyTitle: 'No provider quotas yet',
  quotaEmptyMessage: 'No supported provider credentials are configured yet.',
  quotaLoadingTitle: 'Loading provider quotas',
  quotaLoadingMessage: 'Fetching quota snapshots from configured providers.',
  quotaDisabledTitle: 'Provider quota disabled',
  quotaDisabledMessage: 'Enable the provider quota module to inspect quotas here.',
  quotaNoWindows: 'No quota windows reported',
  quotaBadgeError: 'Error',
  quotaMoreProviders: omitted => (
    omitted === 1
      ? '1 more provider available on web'
      : `${String(omitted)} more providers available on web`
  ),
  quotaUpdatedAt: hhmm => `Updated ${hhmm}`,
  quotaRemainingPct: pct => `${String(pct)}% left`,
  quotaResetIn: duration => `Resets in ${duration}`,
  quotaResetLabel: label => `${label} reset`,

  copyHeader: rangeLabel => `[Token Usage · ${rangeLabel}]`,
  copyCostLine: cost => `Cost: ${cost}`,
  copyTokensLine: (tokens, requests, cacheHit) => `Tokens: ${tokens} (${String(requests)} ${requests === 1 ? 'call' : 'calls'}, cache hit ${cacheHit})`,
  copyTopModelLine: (model, cost) => `Top model: ${model} (${cost})`,
}

/** Resolve a BCP-47 locale tag from `dsh-go` onto `'zh'` or `'en'`. */
export function resolveDshGoLocale(locale?: string): DshGoLocale {
  if (typeof locale === 'string' && locale.toLowerCase().startsWith('en')) {
    return 'en'
  }
  return 'zh'
}

/** Fetch the localized string table for `locale`. */
export function getDshGoStrings(locale?: string): DshGoStrings {
  return resolveDshGoLocale(locale) === 'en' ? EN_STRINGS : ZH_STRINGS
}

/** Convert an internal CNY amount to the active display currency. */
export function convertCnyToCurrency(
  cnyAmount: number,
  currency: DisplayCurrency,
  usdExchangeRate: number,
): number {
  if (!Number.isFinite(cnyAmount) || cnyAmount <= 0) return 0
  if (currency === 'USD') {
    const rate = Number.isFinite(usdExchangeRate) && usdExchangeRate > 0 ? usdExchangeRate : 7.2
    return cnyAmount / rate
  }
  return cnyAmount
}

/** Currency symbol for CNY or USD. */
export function currencySymbol(currency: DisplayCurrency): string {
  return currency === 'USD' ? '$' : '¥'
}

/** Floating-point residue cutoff aligned with `format.ts`'s `COST_ZERO_EPSILON`. */
const MONEY_ZERO_EPSILON = 1e-9

/**
 * Format a monetary value preserving sub-cent precision when positive and tiny
 * (aligned with the web UI's sub-cent precision rules).
 */
export function formatDisplayMoney(
  amount: number,
  currency: DisplayCurrency,
  compact = false,
): string {
  const sym = currencySymbol(currency)
  if (!Number.isFinite(amount) || amount <= MONEY_ZERO_EPSILON) return `${sym}0.00`
  if (amount < 0.0001) return `<${sym}0.0001`
  if (amount < 0.01) {
    const fixed = amount.toFixed(compact ? 3 : 4)
    if (Number(fixed) >= 0.01) {
      return `${sym}${compact ? '0.009' : '0.0099'}`
    }
    return `${sym}${fixed.replace(/\.?0+$/, '')}`
  }
  if (compact && amount >= 100) {
    return `${sym}${Math.round(amount)}`
  }
  if (compact && amount >= 10) {
    return `${sym}${amount.toFixed(1)}`
  }
  return `${sym}${amount.toFixed(2)}`
}

/** Format a CNY-denominated cost directly in the active display currency. */
export function formatCnyCost(
  cnyAmount: number,
  currency: DisplayCurrency,
  usdExchangeRate: number,
  compact = false,
): string {
  const converted = convertCnyToCurrency(cnyAmount, currency, usdExchangeRate)
  return formatDisplayMoney(converted, currency, compact)
}

/** Format a raw balance amount in its own unit (`cny` / `usd`). */
export function formatBalanceAmount(value: number, unit?: 'usd' | 'cny'): string {
  const sym = unit === 'usd' ? '$' : unit === 'cny' ? '¥' : ''
  if (!Number.isFinite(value)) return `${sym}0`
  if (Math.abs(value) >= 100) return `${sym}${value.toFixed(0)}`
  return `${sym}${value.toFixed(2)}`
}

/** Compact token formatting (`980`, `12.4K`, `2.31M`, `1.05B`). */
export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  const abs = Math.abs(tokens)
  if (abs >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2).replace(/\.?0+$/, '')}B`
  if (abs >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`
  if (abs >= 1_000) return `${(tokens / 1_000).toFixed(1).replace(/\.0$/, '')}K`
  return String(Math.round(tokens))
}

/** Format output throughput (`109 tok/s`, `4.2 tok/s`). */
export function formatTokenSpeed(tokensPerSec: number): string {
  if (!Number.isFinite(tokensPerSec) || tokensPerSec <= 0) return '—'
  if (tokensPerSec >= 10) return `${String(Math.round(tokensPerSec))} tok/s`
  return `${tokensPerSec.toFixed(1).replace(/\.0$/, '')} tok/s`
}

/** Format a 0..1 ratio as an integer percentage (`74%`). */
export function formatPercentRatio(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return '0%'
  const clamped = Math.min(100, Math.max(0, Math.round(ratio * 100)))
  return `${String(clamped)}%`
}

/** Format local `HH:mm` clock timestamp. */
export function formatClockHm(ts: number): string {
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

/** Format a reset timestamp as a compact countdown (`1h 20m` / `3 小时`). */
export function formatResetRemaining(resetAt: number, nowMs: number, locale?: string): string | undefined {
  const diffMs = resetAt - nowMs
  if (!Number.isFinite(diffMs) || diffMs <= 0) return undefined
  const totalMinutes = Math.max(1, Math.round(diffMs / 60_000))
  const lang = resolveDshGoLocale(locale)
  if (totalMinutes < 60) {
    return lang === 'en' ? `${String(totalMinutes)}m` : `${String(totalMinutes)} 分钟`
  }
  const totalHours = Math.floor(totalMinutes / 60)
  const remMinutes = totalMinutes % 60
  if (totalHours < 48) {
    if (remMinutes >= 10 && totalHours < 10) {
      return lang === 'en'
        ? `${String(totalHours)}h ${String(remMinutes)}m`
        : `${String(totalHours)} 小时 ${String(remMinutes)} 分`
    }
    return lang === 'en' ? `${String(totalHours)}h` : `${String(totalHours)} 小时`
  }
  const days = Math.round(totalHours / 24)
  return lang === 'en' ? `${String(days)}d` : `${String(days)} 天`
}

/** Human-readable quota window label. */
export function quotaWindowLabel(window: QuotaWindow, locale?: string): string {
  const lang = resolveDshGoLocale(locale)
  if (window.tier === 'other' && typeof window.name === 'string' && window.name.trim() !== '') {
    return window.name.trim()
  }
  if (window.tier === 'balance') {
    if (window.balanceKind === 'recharge') return lang === 'en' ? 'Top-up balance' : '充值余额'
    if (window.balanceKind === 'bonus') return lang === 'en' ? 'Bonus balance' : '赠金余额'
    return lang === 'en' ? 'Balance' : '账户余额'
  }
  switch (window.tier) {
    case 'five_hour':
      return lang === 'en' ? '5-hour' : '5 小时'
    case 'weekly':
      return lang === 'en' ? 'Weekly' : '每周'
    case 'monthly':
      return lang === 'en' ? 'Monthly' : '每月'
    default:
      return lang === 'en' ? 'Quota' : '额度'
  }
}

/**
 * Localized, safe error message for a failed provider quota lookup.
 * Never exposes raw credentials or internal stack traces.
 */
export function quotaErrorText(error: QuotaError, locale?: string): string {
  const lang = resolveDshGoLocale(locale)
  switch (error.reason) {
    case 'missing-credential':
      return lang === 'en' ? 'API key or credentials not configured' : '未配置 API Key 或凭据'
    case 'signed-out':
      return lang === 'en' ? 'Account signed out; please sign in again' : '账号未登录，请重新登录'
    case 'unauthorized':
    case 'forbidden':
      return lang === 'en' ? 'Authentication failed; check credentials' : '鉴权失败，请检查凭据或权限'
    case 'aliyun-ram-policy-missing':
    case 'aliyun-bailian-permission-denied':
      return lang === 'en' ? 'Aliyun RAM permission denied' : '阿里云 RAM 权限不足'
    case 'rate-limited':
      return lang === 'en' ? 'Rate limited by provider; try later' : '上游请求限流，请稍后再试'
    case 'timeout':
      return lang === 'en' ? 'Provider request timed out' : '上游请求超时'
    case 'unreachable':
      return lang === 'en' ? 'Provider endpoint unreachable' : '网络不可用或无法连接上游'
    case 'server-error':
      return lang === 'en' ? 'Provider service temporarily unavailable' : '供应商服务暂时不可用'
    default:
      break
  }
  switch (error.kind) {
    case 'no-credential':
      return lang === 'en' ? 'API key or credentials not configured' : '未配置 API Key 或凭据'
    case 'signed-out':
      return lang === 'en' ? 'Account signed out' : '账号未登录'
    case 'auth':
      return lang === 'en' ? 'Authentication failed' : '鉴权失败，请检查凭据'
    case 'network':
      return lang === 'en' ? 'Network error while fetching quota' : '网络异常，无法拉取额度'
    case 'parse':
      return lang === 'en' ? 'Unexpected response format from provider' : '上游返回格式无法解析'
    case 'http':
    default:
      return lang === 'en' ? 'Quota query failed; please retry' : '额度查询失败，请稍后重试'
  }
}
