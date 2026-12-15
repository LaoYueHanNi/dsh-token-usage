/**
 * Pure-vector SVG renderer for the range bill-share card.
 *
 * Shapes, text truncation, pills, the DSH icon and offscreen-canvas
 * rasterization are shared with the annual-report engine
 * (`annual-share-svg.ts`). The data layer supplies the aggregated
 * `BillShareSummary`; this file only draws it.
 *
 * Like the annual cards it avoids `<foreignObject>`, external fonts, CSS
 * custom properties, and nested `<svg>` elements so the browser and desktop
 * canvas can rasterize it safely. The card uses one 560 × 940 sheet (2× PNG
 * export = 1120 × 1880), putting total tokens front and center above a 2×2
 * summary grid (cost, AI duration, calls, cache hit), daily token bars, and
 * the top 3 models by tokens.
 *
 * @module token-usage/client/bill-share-svg
 */

import {
  escapeXml,
  renderDshIconGroup,
  renderPill,
  truncateText,
  type AnnualShareTheme,
  type RenderedAnnualSvg,
} from './annual-share-svg.ts'
import { formatCost, formatHitRate, type CurrencyView } from './format.ts'
import type { BillShareModelRow, BillShareSummary } from '../wire.ts'

/** Display language of the card text; mirrors the annual report's `lang`. */
export type BillShareLang = 'zh' | 'en'

/** Options for {@link renderBillShareSvg}. */
export interface RenderBillShareSvgOptions {
  theme: AnnualShareTheme
  /** Card text language, defaulting to simplified Chinese. */
  lang?: BillShareLang
  /** The range's display label (for example `近 7 天` or `12.01 — 12.10`). */
  label: string
  /** Display currency for money fields, defaulting to CNY. */
  view?: CurrencyView
}

const CARD_W = 560
const CARD_H = 940

const PAPER_X = 24
const PAPER_Y = 24
const PAPER_W = 512
const PAPER_H = 892

const PAD = 56
const RIGHT = CARD_W - PAD
const INNER_W = RIGHT - PAD

const FONT_SANS =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif"
const FONT_MONO =
  "'SF Mono', ui-monospace, Menlo, Monaco, Consolas, 'Liberation Mono', monospace"

const MODEL_COLORS = ['#4A65E8', '#8b5cf6', '#38bdf8', '#34d399', '#94a3b8'] as const
const FALLBACK_MODEL_COLOR = '#94a3b8'

const CNY: CurrencyView = { symbol: '￥', rate: 1 }

function textOf(lang: BillShareLang) {
  const zh = lang === 'zh'
  return {
    cardTitle: zh ? 'AI 账单' : 'AI Bill',
    headerBill: zh ? 'AI 账单' : 'AI BILL',
    heroLabel: zh ? '本期总 Token' : 'Tokens this period',
    totalCost: zh ? '总费用' : 'Total cost',
    aiDuration: zh ? 'AI 总时长' : 'AI duration',
    calls: zh ? '调用' : 'Calls',
    callsValue: (value: string): string => (zh ? `${value} 次` : `${value} calls`),
    cacheHit: zh ? '缓存命中率' : 'Cache hit',
    dailyTokens: zh ? '每日 Token' : 'Daily tokens',
    peak: zh ? '峰值' : 'Peak',
    topModels: zh ? 'Top 3 模型' : 'Top 3 models',
    byTokens: zh ? '按 Token 排序' : 'By tokens',
    noModels: zh ? '本期还没有模型调用记录' : 'No model calls in this period',
    otherModels: (count: number): string => (
      zh ? `其余 ${count} 个模型` : (count === 1 ? '1 other model' : `${count} other models`)
    ),
    modelsUsed: (count: number): string => (zh ? `本期共使用 ${count} 个模型` : `${count} models used`),
    topProject: zh ? '主力项目' : 'Top project',
    untitledProject: zh ? '未命名目录' : 'Untitled',
    generated: zh ? '生成于' : 'Generated',
    onlyLocal: zh ? '仅本机生成' : 'Generated on this device',
    noUsage: zh ? '这段时间还没有用量记录' : 'No usage recorded in this period',
    tryRange: zh ? '换一个筛选区间试试。' : 'Try another date range.',
    sublineDays: (days: number, average: string): string => (
      zh ? `${days} 天 · 日均 ${average} tokens` : `${days} days · avg ${average} tokens/day`
    ),
    vsPreviousSpend: zh ? '较上期花费' : 'vs prev cost',
  }
}

function num(value: number, digits = 0): string {
  if (!Number.isFinite(value)) return '0'
  return value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

/** 0.424 -> `42.4%`; strips a trailing `.0`. */
function pct(fraction: number): string {
  if (!Number.isFinite(fraction) || fraction <= 0) return '0%'
  const value = Math.min(100, Math.max(0, fraction * 100))
  const fixed = value.toFixed(1)
  return `${fixed.endsWith('.0') ? fixed.slice(0, -2) : fixed}%`
}

function money(amount: number, view: CurrencyView): string {
  return formatCost(Math.max(0, Number.isFinite(amount) ? amount : 0), view)
}

function trimZeroes(value: number, digits: number): string {
  const fixed = value.toFixed(digits)
  return fixed.includes('.') ? fixed.replace(/0+$/u, '').replace(/\.$/u, '') : fixed
}

/** Hero-token formatting that keeps one meaningful decimal (`46.7M`). */
function tokenAmount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1_000_000_000) return `${trimZeroes(value / 1_000_000_000, 2)}B`
  if (value >= 1_000_000) return `${trimZeroes(value / 1_000_000, 1)}M`
  if (value >= 1_000) return `${trimZeroes(value / 1_000, 1)}K`
  return String(Math.round(value))
}

/** Mirrors the annual report's total-duration formatting (`12.4h`, `42m`, `18.5s`). */
function formatTotalDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  if (ms >= 3_600_000) return `${(ms / 3_600_000).toFixed(1)}h`
  if (ms >= 60_000) return `${Math.round(ms / 60_000)}m`
  return `${(ms / 1000).toFixed(1)}s`
}

function hitText(summary: BillShareSummary): string {
  return formatHitRate({
    requests: summary.requests,
    inputTokens: summary.inputTokens,
    outputTokens: summary.outputTokens,
    cacheReadTokens: summary.cacheReadTokens,
    cacheWriteTokens: summary.cacheWriteTokens,
  })
}

function compactRange(from: string, to: string): string {
  if (from === to) return from.replaceAll('-', '.')
  const left = from.replaceAll('-', '.')
  const right = from.slice(0, 4) === to.slice(0, 4)
    ? to.slice(5).replaceAll('-', '.')
    : to.replaceAll('-', '.')
  return `${left} — ${right}`
}

function generatedText(ms: number): string {
  const dt = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${dt.getFullYear()}.${pad(dt.getMonth() + 1)}.${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}`
}

function divider(y: number, theme: AnnualShareTheme, dashed = false): string {
  return `<line x1="${PAD}" y1="${y}" x2="${RIGHT}" y2="${y}" stroke="${theme.border}" stroke-width="1"${dashed ? ' stroke-dasharray="3 4"' : ''} />`
}

function renderHeader(summary: BillShareSummary, theme: AnnualShareTheme, lang: BillShareLang): string {
  const text = textOf(lang)
  const pill = renderPill(RIGHT, 50, compactRange(summary.from, summary.to), {
    bg: theme.surfaceAlt,
    border: theme.border,
    color: theme.textSecondary,
    font: FONT_MONO,
    fontSize: 10.5,
    height: 25,
    padX: 10,
    anchorRight: true,
  })
  return [
    renderDshIconGroup(PAD, 51, 26, theme),
    `<text x="${PAD + 34}" y="69" font-family="${FONT_MONO}" font-size="10.5" font-weight="600" fill="${theme.textMuted}" letter-spacing="1.1">DSH TOKEN USAGE</text>`,
    pill.svg,
    divider(93, theme),
    `<text x="${PAD}" y="120" font-family="${FONT_MONO}" font-size="10.5" font-weight="600" fill="${theme.textMuted}" letter-spacing="1.2">${escapeXml(`${text.headerBill} · ${summary.from.slice(0, 4)}`)}</text>`,
  ].join('')
}

function deltaTspan(delta: number | null, theme: AnnualShareTheme, label: string): string {
  if (delta === null || !Number.isFinite(delta)) return ''
  const absPct = Math.abs(delta * 100)
  const flat = absPct < 0.05
  const arrow = flat ? '→' : delta > 0 ? '↑' : '↓'
  const color = flat ? theme.textMuted : delta > 0 ? theme.gold : theme.green
  const fixed = absPct.toFixed(1)
  const amount = fixed.endsWith('.0') ? fixed.slice(0, -2) : fixed
  return `<tspan dx="0" fill="${color}"> · ${escapeXml(label)} ${arrow}${flat ? '0' : amount}%</tspan>`
}

function renderHero(
  summary: BillShareSummary,
  theme: AnnualShareTheme,
  lang: BillShareLang,
  label: string,
): string {
  const text = textOf(lang)
  const days = Math.max(1, summary.days)
  const head = text.sublineDays(summary.days, tokenAmount(summary.totalTokens / days))
  const delta = deltaTspan(summary.previousCostDelta, theme, text.vsPreviousSpend)
  return [
    `<text x="${PAD}" y="156" font-family="${FONT_SANS}" font-size="30" font-weight="700" fill="${theme.text}">${escapeXml(`${label} ${text.cardTitle}`)}</text>`,
    `<text x="${PAD}" y="186" font-family="${FONT_SANS}" font-size="12" font-weight="500" fill="${theme.textMuted}">${escapeXml(text.heroLabel)}</text>`,
    `<text x="${PAD}" y="252" font-family="${FONT_SANS}" font-size="64" font-weight="700" fill="${theme.text}">${escapeXml(tokenAmount(summary.totalTokens))}</text>`,
    `<text x="${PAD}" y="282" font-family="${FONT_SANS}" font-size="12" font-weight="500" fill="${theme.textMuted}">${escapeXml(head)}${delta}</text>`,
    divider(302, theme),
  ].join('')
}

function renderStats(
  summary: BillShareSummary,
  theme: AnnualShareTheme,
  lang: BillShareLang,
  view: CurrencyView,
): string {
  const text = textOf(lang)
  const colRight = 296
  const midX = 276
  const cells: ReadonlyArray<{ x: number; labelY: number; valueY: number; label: string; value: string; color: string }> = [
    { x: PAD, labelY: 328, valueY: 358, label: text.totalCost, value: money(summary.totalCost, view), color: theme.text },
    { x: colRight, labelY: 328, valueY: 358, label: text.aiDuration, value: formatTotalDuration(summary.totalLatencyMs), color: theme.text },
    { x: PAD, labelY: 400, valueY: 430, label: text.calls, value: text.callsValue(num(summary.requests)), color: theme.text },
    {
      x: colRight,
      labelY: 400,
      valueY: 430,
      label: text.cacheHit,
      value: hitText(summary),
      color: summary.cacheHitRate >= 0.8 ? theme.green : theme.gold,
    },
  ]
  const parts: string[] = [
    `<line x1="${midX}" y1="316" x2="${midX}" y2="438" stroke="${theme.border}" stroke-width="1" />`,
    `<line x1="${PAD}" y1="378" x2="${RIGHT}" y2="378" stroke="${theme.border}" stroke-width="1" stroke-dasharray="3 4" />`,
  ]
  for (const cell of cells) {
    parts.push(
      `<text x="${cell.x}" y="${cell.labelY}" font-family="${FONT_SANS}" font-size="11.5" font-weight="500" fill="${theme.textMuted}">${escapeXml(cell.label)}</text>`,
      `<text x="${cell.x}" y="${cell.valueY}" font-family="${FONT_SANS}" font-size="24" font-weight="600" fill="${cell.color}">${escapeXml(cell.value)}</text>`,
    )
  }
  parts.push(divider(454, theme))
  return parts.join('')
}

function renderDaily(
  summary: BillShareSummary,
  theme: AnnualShareTheme,
  lang: BillShareLang,
): string {
  const text = textOf(lang)
  const days = summary.daily
  const maxValue = days.reduce((max, day) => Math.max(max, day.tokens), 0)
  const blue = theme.dark ? '#7c8cff' : '#4A65E8'
  const parts: string[] = []

  parts.push(`<text x="${PAD}" y="480" font-family="${FONT_SANS}" font-size="11.5" font-weight="600" fill="${theme.textSecondary}">${escapeXml(text.dailyTokens)}</text>`)

  const peak = days.reduce<BillShareSummary['daily'][number] | null>(
    (best, day) => (day.tokens > (best?.tokens ?? 0) ? day : best),
    null,
  )
  if (peak !== null && peak.tokens > 0) {
    parts.push(`<text x="${RIGHT}" y="480" text-anchor="end" font-family="${FONT_SANS}" font-size="11" fill="${theme.textMuted}">${escapeXml(`${text.peak} ${peak.day.slice(5).replace('-', '.')} · ${tokenAmount(peak.tokens)}`)}</text>`)
  }

  const count = Math.max(1, days.length)
  // A one-day range must not stretch into a full-width colour band; longer
  // custom ranges also need narrower gaps and capped widths to stay inside.
  const gap = count > 60 ? 0 : count > 30 ? 1 : 4
  const rawBarW = (INNER_W - gap * (count - 1)) / count
  const barW = Math.max(0.5, Math.min(60, rawBarW))
  const groupW = count * barW + gap * (count - 1)
  const startX = PAD + Math.max(0, (INNER_W - groupW) / 2)
  const baseline = 542
  const maxH = 44
  for (const [index, day] of days.entries()) {
    const height = day.tokens > 0 && maxValue > 0 ? Math.max(2, Math.round((day.tokens / maxValue) * maxH)) : 0
    if (height === 0) continue
    const isPeak = day.tokens > 0 && day.tokens === maxValue
    parts.push(
      `<rect x="${(startX + index * (barW + gap)).toFixed(2)}" y="${baseline - height}" width="${barW.toFixed(2)}" height="${height}" rx="${Math.min(2.5, barW / 2).toFixed(2)}" fill="${blue}" fill-opacity="${isPeak ? '1' : '0.34'}" />`,
    )
  }
  parts.push(divider(564, theme))
  return parts.join('')
}

function modelSectionOf(summary: BillShareSummary): {
  rows: BillShareModelRow[]
  other: { count: number; tokens: number; share: number }
} {
  const sorted = [...summary.models].sort(
    (a, b) => b.tokens - a.tokens || b.costShare - a.costShare || a.model.localeCompare(b.model),
  )
  const rest = sorted.slice(3)
  return {
    rows: sorted.slice(0, 3),
    other: {
      count: rest.length,
      tokens: rest.reduce((sum, row) => sum + row.tokens, 0),
      share: rest.reduce((sum, row) => sum + row.tokenShare, 0),
    },
  }
}

function modelColor(rows: readonly BillShareModelRow[], model: string): string {
  const index = rows.findIndex(row => row.model === model)
  return index < 0 ? FALLBACK_MODEL_COLOR : MODEL_COLORS[index % MODEL_COLORS.length] ?? FALLBACK_MODEL_COLOR
}

function renderTopModels(
  summary: BillShareSummary,
  theme: AnnualShareTheme,
  lang: BillShareLang,
): string {
  const text = textOf(lang)
  const section = modelSectionOf(summary)
  const parts: string[] = []
  parts.push(
    `<text x="${PAD}" y="596" font-family="${FONT_SANS}" font-size="14" font-weight="700" fill="${theme.text}">${escapeXml(text.topModels)}</text>`,
    `<text x="${RIGHT}" y="596" text-anchor="end" font-family="${FONT_SANS}" font-size="11" fill="${theme.textMuted}">${escapeXml(text.byTokens)}</text>`,
  )

  if (section.rows.length === 0) {
    parts.push(`<text x="${PAD}" y="644" font-family="${FONT_SANS}" font-size="13" fill="${theme.textMuted}">${escapeXml(text.noModels)}</text>`)
  }

  for (const [index, row] of section.rows.entries()) {
    const top = 616 + index * 56
    const color = modelColor(section.rows, row.model)
    const share = row.tokenShare
    const width = Math.max(4, Math.round(Math.min(1, Math.max(0, share)) * (RIGHT - 86)))
    const value = tokenAmount(row.tokens)
    parts.push(
      `<rect x="${PAD}" y="${top}" width="20" height="20" rx="6" fill="${theme.surfaceAlt}" />`,
      `<text x="${PAD + 10}" y="${top + 14}" text-anchor="middle" font-family="${FONT_MONO}" font-size="10.5" font-weight="600" fill="${theme.textMuted}">${index + 1}</text>`,
      `<text x="86" y="${top + 14.5}" font-family="${FONT_SANS}" font-size="13.5" font-weight="600" fill="${theme.text}">${escapeXml(truncateText(row.model, 42))}</text>`,
      `<text x="${RIGHT}" y="${top + 14.5}" text-anchor="end" font-family="${FONT_SANS}" font-size="12.5" fill="${theme.textMuted}"><tspan font-weight="600" fill="${theme.text}">${escapeXml(value)}</tspan> · ${pct(share)}</text>`,
      `<rect x="86" y="${top + 24}" width="${RIGHT - 86}" height="5" rx="2.5" fill="${theme.surfaceAlt}" />`,
      `<rect x="86" y="${top + 24}" width="${width}" height="5" rx="2.5" fill="${color}" />`,
    )
  }

  if (section.other.count > 0) {
    const otherValue = `${tokenAmount(section.other.tokens)} · ${pct(section.other.share)}`
    parts.push(
      `<text x="${PAD}" y="794" font-family="${FONT_SANS}" font-size="11.5" fill="${theme.textMuted}">${escapeXml(text.otherModels(section.other.count))}</text>`,
      `<text x="${RIGHT}" y="794" text-anchor="end" font-family="${FONT_SANS}" font-size="11.5" fill="${theme.textMuted}">${escapeXml(otherValue)}</text>`,
    )
  } else {
    parts.push(`<text x="${PAD}" y="794" font-family="${FONT_SANS}" font-size="11.5" fill="${theme.textMuted}">${escapeXml(text.modelsUsed(section.rows.length))}</text>`)
  }
  parts.push(divider(818, theme))
  return parts.join('')
}

function renderFooter(summary: BillShareSummary, theme: AnnualShareTheme, lang: BillShareLang): string {
  const text = textOf(lang)
  const parts: string[] = []
  const project = summary.topProject
  if (project !== null) {
    const name = project.name === '' ? text.untitledProject : project.name
    parts.push(
      `<text x="${PAD}" y="852" font-family="${FONT_SANS}" font-size="11" fill="${theme.textMuted}">${escapeXml(text.topProject)} <tspan dx="3" font-weight="600" fill="${theme.textSecondary}">${escapeXml(truncateText(name, 28))}</tspan><tspan dx="3" fill="${theme.textMuted}">${pct(project.share)}</tspan></text>`,
    )
  }
  parts.push(
    `<text x="${RIGHT}" y="852" text-anchor="end" font-family="${FONT_MONO}" font-size="10" fill="${theme.textMuted}">dsh-token-usage</text>`,
    `<text x="${PAD}" y="878" font-family="${FONT_MONO}" font-size="9.5" fill="${theme.textMuted}">${escapeXml(`${text.generated} ${generatedText(summary.generatedAt)}`)}</text>`,
    `<text x="${RIGHT}" y="878" text-anchor="end" font-family="${FONT_SANS}" font-size="10" fill="${theme.textMuted}">${escapeXml(text.onlyLocal)}</text>`,
  )
  return parts.join('')
}

function renderEmpty(
  theme: AnnualShareTheme,
  lang: BillShareLang,
  label: string,
): string {
  const text = textOf(lang)
  return [
    renderDshIconGroup(PAD, 51, 26, theme),
    `<text x="${PAD + 34}" y="69" font-family="${FONT_MONO}" font-size="10.5" font-weight="600" fill="${theme.textMuted}" letter-spacing="1.1">DSH TOKEN USAGE</text>`,
    divider(93, theme),
    `<text x="${PAD}" y="156" font-family="${FONT_SANS}" font-size="30" font-weight="700" fill="${theme.text}">${escapeXml(`${label} ${text.cardTitle}`)}</text>`,
    `<text x="${PAD}" y="300" font-family="${FONT_SANS}" font-size="17" font-weight="600" fill="${theme.textSecondary}">${escapeXml(text.noUsage)}</text>`,
    `<text x="${PAD}" y="330" font-family="${FONT_SANS}" font-size="12" fill="${theme.textMuted}">${escapeXml(text.tryRange)}</text>`,
    `<text x="${RIGHT}" y="880" text-anchor="end" font-family="${FONT_MONO}" font-size="9.5" fill="${theme.textMuted}">dsh-token-usage</text>`,
  ].join('')
}

/**
 * Render one range snapshot as a pure-vector SVG.
 */
export function renderBillShareSvg(
  summary: BillShareSummary,
  options: RenderBillShareSvgOptions,
): RenderedAnnualSvg {
  const { theme } = options
  const lang = options.lang ?? 'zh'
  const view = options.view ?? CNY
  const body = summary.hasData
    ? [
        renderHeader(summary, theme, lang),
        renderHero(summary, theme, lang, options.label),
        renderStats(summary, theme, lang, view),
        renderDaily(summary, theme, lang),
        renderTopModels(summary, theme, lang),
        renderFooter(summary, theme, lang),
      ].join('')
    : renderEmpty(theme, lang, options.label)

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_W}" height="${CARD_H}" viewBox="0 0 ${CARD_W} ${CARD_H}">`,
    `<rect x="0" y="0" width="${CARD_W}" height="${CARD_H}" fill="${theme.bg}" />`,
    `<rect x="${PAPER_X}" y="${PAPER_Y}" width="${PAPER_W}" height="${PAPER_H}" rx="28" fill="${theme.surface}" stroke="${theme.border}" stroke-width="1" />`,
    body,
    '</svg>',
  ].join('')

  return { svg, width: CARD_W, height: CARD_H }
}
