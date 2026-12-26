import { describe, expect, it } from 'vitest'
import { resolveAnnualShareTheme } from '../src/client/annual-share-svg.ts'
import { renderBillShareSvg } from '../src/client/bill-share-svg.ts'
import { applyBillSharePrivacy, type BillShareSummary } from '../src/wire.ts'

function weekSummary(): BillShareSummary {
  const totalCost = 210.65
  const totalTokens = 47_000_000
  const costs = [90, 55, 30, 18, 12, 5.65]
  const tokens = [10_000_000, 26_000_000, 5_000_000, 3_000_000, 2_000_000, 1_000_000]
  const names = ['deepseek-v4-pro', 'deepseek-v4.1-flash', 'glm-5.4', 'MiniMax-M4', 'qwen-3-max', 'claude-sonnet']
  const requests = [180, 140, 85, 45, 35, 20]
  const models = names.map((model, index) => ({
    model,
    requests: requests[index]!,
    tokens: tokens[index]!,
    cost: costs[index]!,
    tokenShare: tokens[index]! / totalTokens,
    costShare: costs[index]! / totalCost,
  }))
  const dailyTokens = [4, 5, 6, 7, 8, 8, 9]
  const dailyCosts = [20, 25, 30, 45, 35, 25.65, 30]
  const dailyRequests = [60, 65, 70, 80, 75, 75, 80]
  const daily = dailyTokens.map((value, index) => ({
    day: `2026-12-${String(9 + index).padStart(2, '0')}`,
    requests: dailyRequests[index]!,
    tokens: value * 1_000_000,
    cost: dailyCosts[index]!,
    costShare: dailyCosts[index]! / totalCost,
  }))
  return {
    from: '2026-12-09',
    to: '2026-12-15',
    days: 7,
    generatedAt: Date.UTC(2026, 11, 15, 4, 5),
    hasData: true,
    privacy: { anonProject: false, hideCost: false },
    totalCost,
    totalTokens,
    totalLatencyMs: 12_960_000,
    requests: 505,
    inputTokens: 2_000_000,
    outputTokens: 1_000_000,
    cacheReadTokens: 44_000_000,
    cacheWriteTokens: 0,
    cacheHitRate: 0.936,
    cacheSavedCost: 161.84,
    offPeakSavedCost: 42.86,
    offPeakShare: 0.388,
    previousCost: 170.13,
    previousCostDelta: 0.238,
    models,
    topModels: models.slice(0, 5),
    otherModels: {
      count: 1,
      tokens: 1_000_000,
      cost: 5.65,
      tokenShare: 1_000_000 / totalTokens,
      costShare: 5.65 / totalCost,
    },
    topProject: { name: 'dsh-token-usage', share: 0.8 },
    daily,
    peakDay: daily[3]!,
    activeDays: 7,
  }
}

const theme = resolveAnnualShareTheme()
const week = weekSummary()

describe('bill-share SVG cards', () => {
  it('renders a 560 × 940 pure-vector card with no external resources', () => {
    const rendered = renderBillShareSvg(week, { theme, label: '近 7 天' })
    expect(rendered.width).toBe(560)
    expect(rendered.height).toBe(940)
    expect(rendered.svg.startsWith('<svg ')).toBe(true)
    expect(rendered.svg).not.toContain('<foreignObject')
    expect(rendered.svg).not.toContain('<script')
    expect(rendered.svg).not.toContain('https://')
    expect(rendered.svg).not.toContain('href=')
    expect(rendered.svg).toContain('xmlns="http://www.w3.org/2000/svg"')
    expect(rendered.svg.replace('xmlns="http://www.w3.org/2000/svg"', '')).not.toContain('http://')
  })

  it('puts tokens as the hero metric, renders AI duration, daily tokens, top 5 models by tokens, and minimal footer', () => {
    const svg = renderBillShareSvg(week, { theme, label: '近 7 天' }).svg
    expect(svg).toContain('近 7 天 AI 账单')
    expect(svg).toContain('本期总 Token')
    expect(svg).toContain('>47M<')
    expect(svg).toContain('总费用')
    expect(svg).toContain('210.65￥')
    expect(svg).toContain('AI 总时长')
    expect(svg).toContain('3.6h')
    expect(svg).toContain('505 次')
    expect(svg).toContain('95.7%')
    expect(svg).toContain('每日 Token')
    expect(svg).toContain('峰值 12.15 · 9M')
    expect(svg).toContain('Top 5 模型')
    expect(svg).toContain('按 Token 排序')
    expect(svg.indexOf('deepseek-v4.1-flash')).toBeLessThan(svg.indexOf('deepseek-v4-pro'))
    expect(svg).toContain('glm-5.4')
    expect(svg).toContain('MiniMax-M4')
    expect(svg).toContain('qwen-3-max')
    expect(svg).not.toContain('claude-sonnet')
    expect(svg).toContain('其余 1 个模型')
    expect(svg).toContain('较上期花费 ↑23.8%')
    expect(svg).toContain('主力项目')
    expect(svg).toContain('dsh-token-usage')
    expect(svg).toContain('37.6M · 80%')
    expect(svg).toContain('生成于 ')
    expect(svg).not.toContain('仅本机生成')
  })

  it('omits the top project section when topProject is null or blank', () => {
    const withoutProject = renderBillShareSvg({ ...week, topProject: null }, { theme, label: '近 7 天' }).svg
    expect(withoutProject).not.toContain('主力项目')
    expect(withoutProject).not.toContain('bill-share-top-project-clip')

    const blankProject = renderBillShareSvg(
      { ...week, topProject: { name: '   ', share: 0.8 } },
      { theme, label: '近 7 天' },
    ).svg
    expect(blankProject).not.toContain('主力项目')
    expect(blankProject).not.toContain('bill-share-top-project-clip')
  })

  it('redacts cost, currency symbols, and previous-spend delta when hideCost is active', () => {
    const redacted = applyBillSharePrivacy(week, { hideCost: true, anonProject: false })
    const zhSvg = renderBillShareSvg(redacted, { theme, label: '近 7 天', lang: 'zh', view: { symbol: '￥', rate: 1 } }).svg
    expect(zhSvg).toContain('>***<')
    expect(zhSvg).not.toContain('210.65')
    expect(zhSvg).not.toContain('￥')
    expect(zhSvg).not.toContain('¥')
    expect(zhSvg).not.toContain('$')
    expect(zhSvg).not.toContain('较上期花费')
    expect(zhSvg).toContain('dsh-token-usage')

    const enSvg = renderBillShareSvg(redacted, { theme, label: 'Last 7 days', lang: 'en', view: { symbol: '$', rate: 7 } }).svg
    expect(enSvg).toContain('>***<')
    expect(enSvg).not.toContain('30.09')
    expect(enSvg).not.toContain('$')
    expect(enSvg).not.toContain('￥')
    expect(enSvg).not.toContain('vs prev cost')
  })

  it('renders anonymized top project label when anonProject is active', () => {
    const redacted = applyBillSharePrivacy(week, { hideCost: false, anonProject: true })
    const svg = renderBillShareSvg(redacted, { theme, label: '近 7 天' }).svg
    expect(svg).toContain('主力项目')
    expect(svg).toContain('Project #1')
    expect(svg).not.toContain('dsh-token-usage')
  })

  it('adds SVG clipPath bounds and truncates extra-long mixed CJK/ASCII model and project names', () => {
    const longModel = 'provider-gateway/超级长模型路由名称-ABCDEFGHIJKLMNOPQRSTUVWXYZ-0123456789'
    const longProject = '我的超长项目仓库-enterprise-monorepo-billing-share-card-overflow-guard'
    const custom: BillShareSummary = {
      ...week,
      models: [{
        ...week.models[0]!,
        model: longModel,
        tokens: week.totalTokens,
        tokenShare: 1,
      }],
      topModels: [{
        ...week.models[0]!,
        model: longModel,
        tokens: week.totalTokens,
        tokenShare: 1,
      }],
      otherModels: { count: 0, tokens: 0, cost: 0, tokenShare: 0, costShare: 0 },
      topProject: { name: longProject, share: 0.92 },
    }
    const svg = renderBillShareSvg(custom, { theme, label: '近 7 天' }).svg
    expect(svg).toContain('<defs>')
    expect(svg).toContain('id="bill-share-model-clip-0"')
    expect(svg).toContain('clip-path="url(#bill-share-model-clip-0)"')
    expect(svg).toContain('id="bill-share-top-project-clip"')
    expect(svg).toContain('clip-path="url(#bill-share-top-project-clip)"')
    expect(svg).not.toContain(longModel)
    expect(svg).not.toContain(longProject)
    expect(svg).toContain('…')

    const modelClipMatch = /<clipPath id="bill-share-model-clip-0"><rect x="(\d+)" y="\d+" width="(\d+)" height="\d+" \/><\/clipPath>/u.exec(svg)
    expect(modelClipMatch).not.toBeNull()
    const modelClipRight = Number(modelClipMatch![1]) + Number(modelClipMatch![2])
    expect(modelClipRight).toBeLessThan(504 - 80)

    const projClipMatch = /<clipPath id="bill-share-top-project-clip"><rect x="(\d+)" y="\d+" width="(\d+)" height="\d+" \/><\/clipPath>/u.exec(svg)
    expect(projClipMatch).not.toBeNull()
    const projClipRight = Number(projClipMatch![1]) + Number(projClipMatch![2])
    expect(projClipRight).toBeLessThanOrEqual(490)
  })

  it('formats AI duration across hours, minutes, seconds, and empty fallback', () => {
    expect(renderBillShareSvg({ ...week, totalLatencyMs: 2_520_000 }, { theme, label: '近 7 天' }).svg).toContain('42m')
    expect(renderBillShareSvg({ ...week, totalLatencyMs: 18_500 }, { theme, label: '近 7 天' }).svg).toContain('18.5s')
    expect(renderBillShareSvg({ ...week, totalLatencyMs: 0 }, { theme, label: '近 7 天' }).svg).toContain('>—<')
  })

  it('escapes XML special characters in model names', () => {
    const evil = structuredClone(week)
    evil.models[1]!.model = '<script>"&'
    const svg = renderBillShareSvg(evil, { theme, label: '近 7 天' }).svg
    expect(svg).not.toContain('<script>')
    expect(svg).toContain('&lt;script&gt;&quot;&amp;')
  })

  it('escapes sub-cent <0.01 total cost safely in bill-share SVG', () => {
    const tiny = { ...week, totalCost: 0.0042 }
    const svg = renderBillShareSvg(tiny, { theme, label: '近 7 天' }).svg
    expect(svg).toContain('&lt;0.01￥')
  })

  it('renders an empty-state card for a range without usage', () => {
    const empty: BillShareSummary = {
      ...week,
      from: '2030-01-01',
      to: '2030-01-02',
      days: 2,
      hasData: false,
      totalCost: 0,
      totalTokens: 0,
      totalLatencyMs: 0,
      requests: 0,
      models: [],
      topModels: [],
      otherModels: { count: 0, tokens: 0, cost: 0, tokenShare: 0, costShare: 0 },
      daily: [],
      peakDay: null,
      topProject: null,
      activeDays: 0,
    }
    const svg = renderBillShareSvg(empty, { theme, label: '空白期' }).svg
    expect(svg).toContain('这段时间还没有用量记录')
    expect(svg).toContain('空白期')
  })

  it('renders the empty-state card even if a stale snapshot sets hasData=true with zero requests and zero tokens', () => {
    const staleFailureOnly: BillShareSummary = {
      ...week,
      hasData: true,
      totalCost: 0,
      totalTokens: 0,
      totalLatencyMs: 0,
      requests: 0,
      models: [],
      topModels: [],
      otherModels: { count: 0, tokens: 0, cost: 0, tokenShare: 0, costShare: 0 },
      daily: [],
      peakDay: null,
      topProject: null,
      activeDays: 0,
    }
    const svg = renderBillShareSvg(staleFailureOnly, { theme, label: '仅失败' }).svg
    expect(svg).toContain('这段时间还没有用量记录')
    expect(svg).not.toContain('本期总 Token')
    expect(svg).not.toContain('0 个模型')
  })

  it('renders English copy and converts money into a USD view', () => {
    const svg = renderBillShareSvg(week, {
      theme,
      label: 'Last 7 days',
      lang: 'en',
      view: { symbol: '$', rate: 7 },
    }).svg
    expect(svg).toContain('Last 7 days AI Bill')
    expect(svg).toContain('Tokens this period')
    expect(svg).toContain('AI duration')
    expect(svg).toContain('3.6h')
    expect(svg).toContain('30.09$')
    expect(svg).toContain('Top 5 models')
    expect(svg).toContain('By tokens')
    expect(svg).toContain('Top project')
    expect(svg).toContain('dsh-token-usage')
    expect(svg).not.toContain('Generated on this device')
  })
})
