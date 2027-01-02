import { describe, expect, it } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { currencyViewOf, failuresTooltip, formatBudgetAmount, formatBudgetNumber, formatBudgetPair, formatCompactBytes, formatCost, formatCostAxisTick, formatCostExact, formatDuration, formatRate, formatRateWithSymbol, formatRequestDay, formatTtft, isSubCentCost, overheadTooltip, providerLabel, requestDayKey } from '../src/client/format.ts'
import { en, zh } from '../src/client/locales.ts'

const t = ((key: string): string => (zh as Record<string, string>)[key] ?? key) as TranslateNS<'token-usage'>
const tEn = ((key: string): string => (en as Record<string, string>)[key] ?? key) as TranslateNS<'token-usage'>

describe('formatCost', () => {
  it('formats with two decimals and the suffixed ¥ symbol (number-first idiom)', () => {
    expect(formatCost(1.25)).toBe('1.25￥')
    expect(formatCost(0)).toBe('0.00￥')
    expect(formatCost(123.456)).toBe('123.46￥')
    expect(formatCost(12345.6)).toBe('12345.60￥')
  })

  it('converts through a USD view, dividing by the exchange rate', () => {
    const usd = currencyViewOf({ currency: 'USD', usdExchangeRate: 7 })
    expect(formatCost(0, usd)).toBe('0.00$')
    // 1.4 RMB ÷ 7 = 0.20$.
    expect(formatCost(1.4, usd)).toBe('0.20$')
    // 7 RMB ÷ 7 = 1.00$.
    expect(formatCost(7, usd)).toBe('1.00$')
    // 123.45 RMB ÷ 7 = 17.6357… → 17.64$.
    expect(formatCost(123.45, usd)).toBe('17.64$')
  })

  it('shows <0.01 for genuine positive charges strictly below 0.01 in display currency', () => {
    // Sub-cent CNY charges (including the 0.005 rounding boundary) stay '<0.01￥'.
    expect(formatCost(0.00001)).toBe('<0.01￥')
    expect(formatCost(0.0049)).toBe('<0.01￥')
    expect(formatCost(0.005)).toBe('<0.01￥')
    expect(formatCost(0.00999)).toBe('<0.01￥')
    expect(formatCost(0.01)).toBe('0.01￥')

    // Zero, non-positive, non-finite, and IEEE-754 subtraction residue stay '0.00'.
    expect(formatCost(0)).toBe('0.00￥')
    expect(formatCost(-0.002)).toBe('0.00￥')
    expect(formatCost(Number.NaN)).toBe('0.00￥')
    expect(formatCost(1e-16)).toBe('0.00￥')
    expect(formatCost(1e-9)).toBe('0.00￥')

    // Threshold applies AFTER currency conversion.
    const usd = currencyViewOf({ currency: 'USD', usdExchangeRate: 7 })
    expect(formatCost(0.05, usd)).toBe('<0.01$') // 0.00714…$
    expect(formatCost(0.069, usd)).toBe('<0.01$') // 0.00985…$
    expect(formatCost(0.07, usd)).toBe('0.01$') // 0.01$
  })
})

describe('isSubCentCost & formatCostExact & formatCostAxisTick', () => {
  it('identifies sub-cent positive charges consistently with formatCost', () => {
    const usd = currencyViewOf({ currency: 'USD', usdExchangeRate: 7 })
    expect(isSubCentCost(0)).toBe(false)
    expect(isSubCentCost(1e-16)).toBe(false)
    expect(isSubCentCost(0.0034)).toBe(true)
    expect(isSubCentCost(0.00999)).toBe(true)
    expect(isSubCentCost(0.01)).toBe(false)
    expect(isSubCentCost(0.05, usd)).toBe(true)
    expect(isSubCentCost(0.07, usd)).toBe(false)
  })

  it('formats exact hover values without rounding up to 0.0100 or collapsing to 0.0000', () => {
    expect(formatCostExact(0)).toBe('0.00￥')
    expect(formatCostExact(0.0034)).toBe('0.0034￥')
    expect(formatCostExact(0.005)).toBe('0.0050￥')
    expect(formatCostExact(0.00994)).toBe('0.0099￥')
    expect(formatCostExact(0.00995)).toBe('0.00995￥')
    expect(formatCostExact(0.0099999)).toBe('0.009999￥')
    expect(formatCostExact(0.00004)).toBe('0.00004￥')
    expect(formatCostExact(5e-8)).toBe('<0.000001￥')
    expect(formatCostExact(0.01)).toBe('0.01￥')
    const usd = currencyViewOf({ currency: 'USD', usdExchangeRate: 7 })
    expect(formatCostExact(0.028, usd)).toBe('0.0040$')
  })

  it('keeps sub-cent chart Y-axis ticks distinct instead of repeating <0.01', () => {
    expect(formatCostAxisTick(0)).toBe('0.00￥')
    expect(formatCostAxisTick(0.001)).toBe('0.001￥')
    expect(formatCostAxisTick(0.0025)).toBe('0.0025￥')
    expect(formatCostAxisTick(0.005)).toBe('0.005￥')
    expect(formatCostAxisTick(0.0004)).toBe('0.0004￥')
    expect(formatCostAxisTick(0.01)).toBe('0.01￥')
    const usd = currencyViewOf({ currency: 'USD', usdExchangeRate: 7 })
    expect(formatCostAxisTick(0.014, usd)).toBe('0.002$')
  })
})

describe('formatRate', () => {
  it('keeps integral rates bare', () => {
    expect(formatRate(2)).toBe('2')
    expect(formatRate(16)).toBe('16')
  })

  it('keeps a two-decimal minimum for fractional rates', () => {
    expect(formatRate(0.5)).toBe('0.50')
    expect(formatRate(1.5)).toBe('1.50')
  })

  it('keeps exact fractional rates up to four decimals', () => {
    expect(formatRate(0.25)).toBe('0.25')
    expect(formatRate(2.1)).toBe('2.10')
    expect(formatRate(0.025)).toBe('0.025')
  })

  it('converts through a USD view before formatting', () => {
    const usd = currencyViewOf({ currency: 'USD', usdExchangeRate: 7 })
    // 14 ÷ 7 = 2 stays integral and bare.
    expect(formatRate(14, usd)).toBe('2')
    // 8 ÷ 7 = 1.142857… → four decimals.
    expect(formatRate(8, usd)).toBe('1.1429')
    // 3.5 ÷ 7 = 0.5 → two-decimal minimum.
    expect(formatRate(3.5, usd)).toBe('0.50')
  })
})

describe('formatRateWithSymbol', () => {
  it('prefixes the view symbol onto the converted rate', () => {
    expect(formatRateWithSymbol(8)).toBe('￥8')
    expect(formatRateWithSymbol(0.5)).toBe('￥0.50')
    const usd = currencyViewOf({ currency: 'USD', usdExchangeRate: 7 })
    expect(formatRateWithSymbol(8, usd)).toBe('$1.1429')
    expect(formatRateWithSymbol(14, usd)).toBe('$2')
  })
})

describe('currencyViewOf', () => {
  it('returns the RMB pass-through view for CNY summaries', () => {
    expect(currencyViewOf({ currency: 'CNY', usdExchangeRate: 7 })).toEqual({ symbol: '￥', rate: 1 })
  })

  it('carries the wire exchange rate for USD summaries', () => {
    expect(currencyViewOf({ currency: 'USD', usdExchangeRate: 7.25 })).toEqual({ symbol: '$', rate: 7.25 })
  })
})

describe('failuresTooltip', () => {
  it('renders one label ×count line per class, largest first', () => {
    expect(failuresTooltip({ RATE_LIMIT: 16, TRANSPORT: 2 }, t)).toBe('限流 ×16\n网络异常 ×2')
    // Ties break on the code name ascending (RATE_LIMIT before TRANSPORT).
    expect(failuresTooltip({ TRANSPORT: 1, RATE_LIMIT: 1 }, t)).toBe('限流 ×1\n网络异常 ×1')
  })

  it('maps every tracked provider code to a Chinese label', () => {
    expect(failuresTooltip({ INVALID_REQUEST: 2, AUTH: 1 }, t)).toBe('请求无效 ×2\n鉴权失败 ×1')
  })

  it('localizes CONTENT_REFUSED and account/model failure codes in both zh and en', () => {
    expect(failuresTooltip({
      CONTENT_REFUSED: 3,
      ACCOUNT_QUOTA: 2,
      ACCOUNT_SIGN_IN_REQUIRED: 1,
      ACCOUNT_TOKEN_INVALID: 1,
    }, t)).toBe('内容安全拒绝 ×3\n账号余额不足 ×2\n需要登录账号 ×1\n账号凭证无效 ×1')
    expect(failuresTooltip({
      CONTENT_REFUSED: 3,
      ACCOUNT_QUOTA: 2,
      ACCOUNT_SIGN_IN_REQUIRED: 1,
      ACCOUNT_TOKEN_INVALID: 1,
    }, tEn)).toBe('Content refused ×3\nAccount quota exceeded ×2\nSign-in required ×1\nAccount token invalid ×1')
  })

  it('falls back to the raw code when the locale has no label', () => {
    expect(failuresTooltip({ BRAND_NEW_CODE: 3 }, t)).toBe('BRAND_NEW_CODE ×3')
  })

  it('yields an empty string for nothing to show', () => {
    expect(failuresTooltip(undefined, t)).toBe('')
    expect(failuresTooltip({}, t)).toBe('')
    expect(failuresTooltip({ RATE_LIMIT: 0 }, t)).toBe('')
  })
})

describe('providerLabel', () => {
  it('prefers the registry name and falls back to the route key', () => {
    expect(providerLabel('zai-coding-cn', { 'zai-coding-cn': '智谱 Coding' })).toBe('智谱 Coding')
    // A route the registry never saw still displays — the key is the identity.
    expect(providerLabel('gone', { 'zai-coding-cn': '智谱 Coding' })).toBe('gone')
    expect(providerLabel('gone')).toBe('gone')
    expect(providerLabel('gone', {})).toBe('gone')
  })

  it('treats an empty registry entry as no name', () => {
    expect(providerLabel('zai-coding-cn', { 'zai-coding-cn': '' })).toBe('zai-coding-cn')
  })
})

describe('overheadTooltip', () => {
  it('includes refused billed aux failures alongside successful calls', () => {
    expect(overheadTooltip([
      {
        auxKind: 'session-title',
        totals: { requests: 0, failures: 2, inputTokens: 20, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        cost: 0.01,
        byModel: [],
      },
      {
        auxKind: 'auto-review',
        totals: { requests: 1, inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
        cost: 0.005,
        byModel: [],
      },
    ], t)).toBe('标题生成 ×2\n自动审查 ×1')
  })
})

describe('overheadTooltip', () => {
  it('localizes every AuxKind including timeline-report in zh and en', () => {
    const byKind = [
      { auxKind: 'auto-review' as const, totals: { requests: 2, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: 0, byModel: [] },
      { auxKind: 'timeline-report' as const, totals: { requests: 3, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: 0, byModel: [] },
    ]
    expect(overheadTooltip(byKind, t)).toBe('时间线报告 ×3\n自动审查 ×2')
    expect(overheadTooltip(byKind, tEn)).toBe('Timeline reports ×3\nAuto review ×2')
  })
})

describe('budget formatting', () => {
  it('formats numbers with precision tiers and thousand separators', () => {
    expect(formatBudgetNumber(Number.NaN)).toBe('0')
    expect(formatBudgetNumber(Number.POSITIVE_INFINITY)).toBe('0')
    expect(formatBudgetNumber(-5)).toBe('0')
    expect(formatBudgetNumber(0)).toBe('0')
    expect(formatBudgetNumber(200)).toBe('200')
    expect(formatBudgetNumber(6000)).toBe('6,000')
    expect(formatBudgetNumber(55.6)).toBe('55.6')
    expect(formatBudgetNumber(16.4)).toBe('16.4')
    expect(formatBudgetNumber(20)).toBe('20')
    expect(formatBudgetNumber(3.84)).toBe('3.84')
    expect(formatBudgetNumber(5)).toBe('5')
  })

  it('suffixes fullwidth ￥ for CNY and $ for USD in formatBudgetAmount', () => {
    expect(formatBudgetAmount(200, 'CNY')).toBe('200￥')
    expect(formatBudgetAmount(6000, 'CNY')).toBe('6,000￥')
    expect(formatBudgetAmount(55.6, 'CNY')).toBe('55.6￥')
    expect(formatBudgetAmount(5, 'USD')).toBe('5$')
  })

  it('formats standard and compact spent/limit pairs with a single trailing symbol', () => {
    expect(formatBudgetPair(55.6, 6000, 'CNY')).toBe('55.6 / 6,000￥')
    expect(formatBudgetPair(null, 200, 'CNY')).toBe('— / 200￥')
    expect(formatBudgetPair(0, 200, 'CNY', true)).toBe('0/200￥')
    expect(formatBudgetPair(55.6, 6000, 'CNY', true)).toBe('55.6/6,000￥')
    expect(formatBudgetPair(0.25, 100, 'USD')).toBe('0.25 / 100$')
    expect(formatBudgetPair(null, 50, 'USD', true)).toBe('—/50$')
  })

  it('formats sub-cent positive spent/projected figures as <0.01 while preserving configured limits', () => {
    expect(formatBudgetNumber(1e-12)).toBe('0')
    expect(formatBudgetNumber(0.003)).toBe('<0.01')
    expect(formatBudgetNumber(0.005)).toBe('<0.01')
    expect(formatBudgetNumber(0.01)).toBe('0.01')
    expect(formatBudgetNumber(0.005, { allowSubCent: false })).toBe('0.005')
    expect(formatBudgetAmount(0.003, 'CNY')).toBe('<0.01￥')
    expect(formatBudgetAmount(0.003, 'USD')).toBe('<0.01$')
    expect(formatBudgetPair(0.003, 200, 'CNY')).toBe('<0.01 / 200￥')
    expect(formatBudgetPair(0.003, 200, 'CNY', true)).toBe('<0.01/200￥')
    expect(formatBudgetPair(0.002, 0.005, 'CNY')).toBe('<0.01 / 0.005￥')
  })
})

describe('request day divider formatting', () => {
  const at = (year: number, month: number, day: number, hour = 12, minute = 0): number =>
    new Date(year, month - 1, day, hour, minute).getTime()
  const translate = (dict: Record<string, string>): TranslateNS<'token-usage'> =>
    ((key: string, params?: Record<string, unknown>): string =>
      (dict[key] ?? key).replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))) as TranslateNS<'token-usage'>
  const zhT = translate(zh as Record<string, string>)
  const enT = translate(en as Record<string, string>)
  const now = at(2026, 12, 28)

  it('groups by local calendar day', () => {
    expect(requestDayKey(at(2026, 12, 28, 0, 1))).toBe('2026-12-28')
    expect(requestDayKey(at(2026, 12, 27, 23, 59))).toBe('2026-12-27')
    expect(requestDayKey(at(2025, 12, 31, 23, 59))).toBe('2025-12-31')
  })

  it('labels older days with 昨天/前天 and the weekday, keeping today plain', () => {
    expect(formatRequestDay(at(2026, 12, 28, 0, 5), now, zhT)).toBe('12月28日 周一')
    expect(formatRequestDay(at(2026, 12, 27, 23, 59), now, zhT)).toBe('昨天 · 12月27日 周日')
    expect(formatRequestDay(at(2026, 12, 26, 10), now, zhT)).toBe('前天 · 12月26日 周六')
    expect(formatRequestDay(at(2026, 12, 24, 10), now, zhT)).toBe('12月24日 周四')
  })

  it('uses calendar-day boundaries rather than 24-hour spans', () => {
    expect(formatRequestDay(at(2026, 12, 27, 23, 59), at(2026, 12, 28, 0, 1), zhT))
      .toBe('昨天 · 12月27日 周日')
    expect(formatRequestDay(at(2026, 12, 27, 0, 1), at(2026, 12, 28, 23, 59), zhT))
      .toBe('昨天 · 12月27日 周日')
  })

  it('adds the year when it differs from the reference year and drops relative wording', () => {
    expect(formatRequestDay(at(2025, 12, 27, 10), now, zhT)).toBe('2025年12月27日 周六')
    expect(formatRequestDay(at(2025, 12, 31, 23, 59), at(2026, 1, 2), zhT))
      .toBe('前天 · 2025年12月31日 周三')
  })

  it('localizes the label for English', () => {
    expect(formatRequestDay(at(2026, 12, 28, 0, 5), now, enT)).toBe('Mon, Dec 28')
    expect(formatRequestDay(at(2026, 12, 27, 23, 59), now, enT)).toBe('Yesterday · Sun, Dec 27')
    expect(formatRequestDay(at(2026, 12, 26, 10), now, enT)).toBe('2 days ago · Sat, Dec 26')
    expect(formatRequestDay(at(2025, 12, 27, 10), now, enT)).toBe('Sat, Dec 27, 2025')
  })
})

describe('formatDuration', () => {
  it('formats zero, sub-100ms, sub-minute, minute, hour, and carry boundaries compactly', () => {
    expect(formatDuration(Number.NaN)).toBe('0s')
    expect(formatDuration(-50)).toBe('0s')
    expect(formatDuration(0)).toBe('0s')
    expect(formatDuration(1)).toBe('<0.1s')
    expect(formatDuration(99)).toBe('<0.1s')
    expect(formatDuration(100)).toBe('0.1s')
    expect(formatDuration(450)).toBe('0.5s')
    expect(formatDuration(12_000)).toBe('12s')
    expect(formatDuration(12_340)).toBe('12.3s')
    expect(formatDuration(59_940)).toBe('59.9s')
    expect(formatDuration(59_960)).toBe('1m')
    expect(formatDuration(60_000)).toBe('1m')
    expect(formatDuration(162_000)).toBe('2m42s')
    expect(formatDuration(3_599_600)).toBe('1h')
    expect(formatDuration(3_600_000)).toBe('1h')
    expect(formatDuration(4_320_000)).toBe('1h12m')
  })
})

describe('formatCompactBytes', () => {
  const KB = 1024
  const MB = 1024 ** 2
  const GB = 1024 ** 3
  const TB = 1024 ** 4

  it('returns 0 B for non-positive and non-finite input', () => {
    expect(formatCompactBytes(Number.NaN)).toBe('0 B')
    expect(formatCompactBytes(Number.POSITIVE_INFINITY)).toBe('0 B')
    expect(formatCompactBytes(-1)).toBe('0 B')
    expect(formatCompactBytes(0)).toBe('0 B')
  })

  it('formats bytes and integer KB below one MB', () => {
    expect(formatCompactBytes(512)).toBe('512 B')
    expect(formatCompactBytes(1024)).toBe('1 KB')
    expect(formatCompactBytes(71 * KB)).toBe('71 KB')
    expect(formatCompactBytes(1023.4 * KB)).toBe('1023 KB')
  })

  it('formats MB with two decimals', () => {
    expect(formatCompactBytes(1023.4 * KB)).toBe('1023 KB')
    expect(formatCompactBytes(1.55 * MB)).toBe('1.55 MB')
    expect(formatCompactBytes(4.24 * MB)).toBe('4.24 MB')
    expect(formatCompactBytes(1023.99 * MB)).toBe('1023.99 MB')
  })

  it('carries into GB once the rounded MB value reaches 1024', () => {
    expect(formatCompactBytes(1024 * MB - 1)).toBe('1.00 GB')
    expect(formatCompactBytes(1024 * MB)).toBe('1.00 GB')
    expect(formatCompactBytes(1818.06 * MB)).toBe('1.78 GB')
    expect(formatCompactBytes(1536 * MB)).toBe('1.50 GB')
  })

  it('carries KB rounding into MB and GB rounding into TB', () => {
    expect(formatCompactBytes(1023.6)).toBe('1 KB')
    expect(formatCompactBytes(1023.6 * KB)).toBe('1.00 MB')
    expect(formatCompactBytes(1023.999 * GB)).toBe('1.00 TB')
    expect(formatCompactBytes(1024 * GB)).toBe('1.00 TB')
    expect(formatCompactBytes(2.5 * TB)).toBe('2.50 TB')
  })
})

describe('formatTtft', () => {
  it('guards invalid inputs and carries 59.95s+ into minute notation instead of 60s', () => {
    expect(formatTtft(Number.NaN)).toBe('—')
    expect(formatTtft(-10)).toBe('—')
    expect(formatTtft(59_940)).toBe('59.9s')
    expect(formatTtft(59_960)).toBe('1m0s')
    expect(formatTtft(162_000)).toBe('2m42s')
  })
})
