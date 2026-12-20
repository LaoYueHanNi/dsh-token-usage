/**
 * Zero-dependency pure vector SVG renderer and 2x Retina PNG rasterizer for
 * the annual report share cards. Strictly avoids `<foreignObject>`, external
 * fonts, CSS custom properties, and nested `<svg>` elements so the generated
 * SVG rasterizes cleanly onto an offscreen `<canvas>` across Safari, Chrome,
 * and Electron without tainting or clipping.
 *
 * @module token-usage/client/annual-share-svg
 */

import {
  applyAnnualReportPrivacy,
  type AnnualComputeTitleId,
  type AnnualExportLayout,
  type AnnualHeatmapDay,
  type AnnualReportPayload,
  type AnnualRhythmTitleId,
  type AnnualTitle,
} from '../wire.ts'
import { currencyViewOf, formatCost, formatSpeed, formatTokens, formatTtft, type CurrencyView } from './format.ts'

/** Resolved color palette consumed by {@link renderAnnualShareSvg}. */
export interface AnnualShareTheme {
  dark: boolean
  bg: string
  surface: string
  surfaceAlt: string
  border: string
  text: string
  textSecondary: string
  textMuted: string
  accent: string
  accentSoft: string
  gold: string
  purple: string
  green: string
  heatmap: readonly [string, string, string, string, string]
}

/** Options controlling layout, card selection, language, and theme. */
export interface RenderAnnualSvgOptions {
  layout: AnnualExportLayout
  cardIndex?: 0 | 1 | 2 | 3
  lang: 'zh' | 'en'
  theme: AnnualShareTheme
}

/** Rendered vector SVG string together with its logical CSS pixel size. */
export interface RenderedAnnualSvg {
  svg: string
  width: number
  height: number
}

const FONT_SANS =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif"
const FONT_MONO =
  "'SF Mono', ui-monospace, Menlo, Monaco, Consolas, 'Liberation Mono', monospace"

const CARD_W = 560
const CARD_H = 510

const MODEL_BAR_COLORS = ['#4A65E8', '#8b5cf6', '#38bdf8', '#34d399', '#94a3b8'] as const
const BUCKET_COLORS = {
  input: '#4A65E8',
  output: '#8b5cf6',
  cacheRead: '#16a34a',
  cacheWrite: '#d97706',
} as const

const LIGHT_HEATMAP: readonly [string, string, string, string, string] = [
  '#ebedf0',
  '#9be9a8',
  '#40c463',
  '#30a14e',
  '#216e39',
]

const DARK_HEATMAP: readonly [string, string, string, string, string] = [
  '#202025',
  '#0e4429',
  '#006d32',
  '#26a641',
  '#39d353',
]

const LIGHT_THEME: AnnualShareTheme = {
  dark: false,
  bg: '#f6f6f7',
  surface: '#ffffff',
  surfaceAlt: '#f4f4f6',
  border: '#e4e4e7',
  text: '#18181b',
  textSecondary: '#52525b',
  textMuted: '#71717a',
  accent: '#52525b',
  accentSoft: '#f4f4f6',
  gold: '#b45309',
  purple: '#7c3aed',
  green: '#16a34a',
  heatmap: LIGHT_HEATMAP,
}

const DARK_THEME: AnnualShareTheme = {
  dark: true,
  bg: '#0c0c0e',
  surface: '#141417',
  surfaceAlt: '#1a1a1e',
  border: '#27272c',
  text: '#f4f4f5',
  textSecondary: '#a1a1aa',
  textMuted: '#71717a',
  accent: '#a1a1aa',
  accentSoft: '#1f1f24',
  gold: '#e5a03b',
  purple: '#a78bfa',
  green: '#34d399',
  heatmap: DARK_HEATMAP,
}

const RHYTHM_TITLES: Record<AnnualRhythmTitleId, { zh: string; en: string }> = {
  'night-builder': { zh: '夜间构建者', en: 'Night Builder' },
  'early-builder': { zh: '晨间开发者', en: 'Early Builder' },
  'weekend-builder': { zh: '周末构建者', en: 'Weekend Builder' },
  'steady-streaker': { zh: '持续日更者', en: 'Steady Streaker' },
  'workday-core': { zh: '工作日主力', en: 'Workday Core' },
  'all-day-builder': { zh: '全天候构建者', en: 'All-Day Builder' },
}

const COMPUTE_TITLES: Record<AnnualComputeTitleId, { zh: string; en: string }> = {
  'flat-rate-pro': { zh: '订阅主力', en: 'Flat-Rate Pro' },
  'high-cache': { zh: '高缓存复用', en: 'High Cache' },
  'multi-agent': { zh: '多代理编排', en: 'Multi-Agent' },
  'off-peak-pro': { zh: '错峰效率派', en: 'Off-Peak Pro' },
  'multi-model': { zh: '多模型探索', en: 'Multi-Model' },
  'deep-context': { zh: '深上下文', en: 'Deep Context' },
  'focused-stack': { zh: '专一模型派', en: 'Focused Stack' },
  'high-volume': { zh: '高吞吐主力', en: 'High Volume' },
  'lean-usage': { zh: '精简务实派', en: 'Lean Usage' },
}

const MONTH_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const
const WEEKDAY_ZH = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] as const
const WEEKDAY_EN = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const

/** Escape XML special characters and strip disallowed XML 1.0 control characters. */
export function escapeXml(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (
      code < 0x20
      && code !== 0x09
      && code !== 0x0a
      && code !== 0x0d
    ) {
      continue
    }
    const ch = value[i]!
    if (ch === '&') out += '&amp;'
    else if (ch === '<') out += '&lt;'
    else if (ch === '>') out += '&gt;'
    else if (ch === '"') out += '&quot;'
    else if (ch === "'") out += '&#39;'
    else out += ch
  }
  return out
}

function charDisplayWidth(codePoint: number): number {
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f)
    || (codePoint >= 0x2e80 && codePoint <= 0xa4cf)
    || (codePoint >= 0xac00 && codePoint <= 0xd7a3)
    || (codePoint >= 0xf900 && codePoint <= 0xfaff)
    || (codePoint >= 0xfe10 && codePoint <= 0xfe6f)
    || (codePoint >= 0xff00 && codePoint <= 0xff60)
    || (codePoint >= 0xffe0 && codePoint <= 0xffe6)
    || codePoint >= 0x1f300
  ) {
    return 2
  }
  return 1
}

/**
 * Truncate text by estimated display column units (CJK/wide glyphs = 2, ASCII = 1),
 * appending `…` when truncated. Safe across Unicode surrogate pairs.
 */
export function truncateText(text: string, maxUnits: number): string {
  if (maxUnits <= 0 || text === '') return ''
  let totalWidth = 0
  const glyphs: Array<{ ch: string; w: number }> = []
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    const w = charDisplayWidth(cp)
    totalWidth += w
    glyphs.push({ ch, w })
  }
  if (totalWidth <= maxUnits) return text

  const budget = Math.max(0, maxUnits - 1)
  let used = 0
  let out = ''
  for (const glyph of glyphs) {
    if (used + glyph.w > budget) break
    out += glyph.ch
    used += glyph.w
  }
  return `${out}…`
}

function parseOpaqueRgbLuminance(color: string): number | null {
  const match = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i.exec(
    color.trim(),
  )
  if (match === null) return null
  const r = Number(match[1])
  const g = Number(match[2])
  const b = Number(match[3])
  const a = match[4] !== undefined ? Number(match[4]) : 1
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) {
    return null
  }
  if (a <= 0.05) return null
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255
}

/**
 * Resolve the effective light/dark share card theme from the host DOM element
 * via `window.getComputedStyle`, falling back to dark mode in SSR/Node.
 */
export function resolveAnnualShareTheme(root?: Element | null): AnnualShareTheme {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return DARK_THEME
  }

  const docEl = document.documentElement
  const target = root ?? docEl

  if (target.classList.contains('light')) return LIGHT_THEME
  if (target.classList.contains('dark')) return DARK_THEME

  const inlineScheme = (target instanceof HTMLElement ? target.style.colorScheme : '') || docEl.style.colorScheme
  if (inlineScheme === 'light') return LIGHT_THEME
  if (inlineScheme === 'dark') return DARK_THEME

  if (typeof window.getComputedStyle === 'function') {
    const candidates: Element[] = [target]
    if (document.body !== null && document.body !== target) candidates.push(document.body)
    if (docEl !== target) candidates.push(docEl)

    for (const el of candidates) {
      const style = window.getComputedStyle(el)
      const bgLum = parseOpaqueRgbLuminance(style.backgroundColor)
      if (bgLum !== null) {
        return bgLum < 0.5 ? DARK_THEME : LIGHT_THEME
      }
    }

    const targetStyle = window.getComputedStyle(target)
    if (targetStyle.colorScheme === 'light') return LIGHT_THEME
    if (targetStyle.colorScheme === 'dark') return DARK_THEME

    const fgLum = parseOpaqueRgbLuminance(targetStyle.color)
    if (fgLum !== null) {
      return fgLum > 0.5 ? DARK_THEME : LIGHT_THEME
    }
  }

  if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: light)').matches) {
    return LIGHT_THEME
  }

  return DARK_THEME
}

function fmtPercent(fraction: number): string {
  if (!Number.isFinite(fraction) || fraction <= 0) return '0%'
  const pct = Math.min(100, Math.max(0, fraction * 100))
  const oneDec = pct.toFixed(1)
  return `${oneDec.endsWith('.0') ? oneDec.slice(0, -2) : oneDec}%`
}

function fmtMoney(
  amount: number,
  view: CurrencyView,
  hideCost: boolean,
): string {
  if (hideCost) {
    return view.symbol === '$' ? '$***' : '￥***'
  }
  const safe = Number.isFinite(amount) && amount > 0 ? amount : 0
  const raw = formatCost(safe, view)
  return raw.replace(/(\d+)(?=\.\d+|\s*[￥$¥]|$)/u, (digits) => Number(digits).toLocaleString('en-US'))
}

function fmtTitleBadge(title: AnnualTitle, lang: 'zh' | 'en'): string {
  if (title.gettingStarted) {
    return lang === 'zh' ? '年度启程' : 'Getting Started'
  }
  const left = title.rhythmId !== undefined ? RHYTHM_TITLES[title.rhythmId][lang] : ''
  const right = title.computeId !== undefined ? COMPUTE_TITLES[title.computeId][lang] : ''
  if (left !== '' && right !== '') return `${left} · ${right}`
  if (left !== '') return left
  if (right !== '') return right
  return lang === 'zh' ? '年度同行' : 'Year in Review'
}

function fmtTotalDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  if (ms >= 3_600_000) return `${(ms / 3_600_000).toFixed(1)}h`
  if (ms >= 60_000) return `${Math.round(ms / 60_000)}m`
  return `${(ms / 1000).toFixed(1)}s`
}

function fmtPeakDurationParts(ms: number, lang: 'zh' | 'en'): { num: string; unit: string } {
  if (!Number.isFinite(ms) || ms <= 0) {
    return { num: '0', unit: lang === 'zh' ? '分钟' : 'mins' }
  }
  if (ms >= 3_600_000) {
    return { num: (ms / 3_600_000).toFixed(1), unit: lang === 'zh' ? '小时' : 'hrs' }
  }
  if (ms >= 60_000) {
    return { num: String(Math.round(ms / 60_000)), unit: lang === 'zh' ? '分钟' : 'mins' }
  }
  return { num: (ms / 1000).toFixed(1), unit: lang === 'zh' ? '秒' : 's' }
}

function fmtSingleDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)}m`
  return `${(ms / 1000).toFixed(1)}s`
}

function pad2(n: number): string {
  return String(Math.max(0, Math.floor(n))).padStart(2, '0')
}

function fmtMonthLabel(month: number, lang: 'zh' | 'en'): string {
  const m = Math.max(1, Math.min(12, Math.round(month)))
  if (lang === 'zh') return `${m} 月`
  return MONTH_EN[m - 1] ?? `M${m}`
}

function fmtWeekdayLabel(weekday: number, lang: 'zh' | 'en'): string {
  const idx = Math.max(1, Math.min(7, Math.round(weekday))) - 1
  return lang === 'zh' ? (WEEKDAY_ZH[idx] ?? '—') : (WEEKDAY_EN[idx] ?? '—')
}

function fmtProjectName(name: string, lang: 'zh' | 'en'): string {
  if (name === '') return lang === 'zh' ? '未归因项目' : 'Unattributed'
  return name
}

export function renderDshIconGroup(x: number, y: number, size: number, theme: AnnualShareTheme): string {
  const s = size / 36
  return [
    `<g transform="translate(${x}, ${y}) scale(${s.toFixed(4)})">`,
    `<circle cx="18" cy="18" r="15" fill="${theme.surfaceAlt}" stroke="${theme.border}" stroke-width="1.5" />`,
    `<path d="M10 23.2A9.5 9.5 0 1 1 26 23.2" fill="none" stroke="${theme.text}" stroke-opacity="0.24" stroke-width="2.2" stroke-linecap="round" />`,
    `<path d="M10 23.2A9.5 9.5 0 0 1 25 13" fill="none" stroke="${theme.green}" stroke-width="2.2" stroke-linecap="round" />`,
    `<path d="M18 19.3L22.4 14.9" fill="none" stroke="${theme.text}" stroke-width="2.2" stroke-linecap="round" />`,
    `<circle cx="18" cy="19.3" r="1.9" fill="${theme.text}" />`,
    '</g>',
  ].join('')
}

function renderSmallIcon(
  kind: 'clock' | 'spend' | 'moon' | 'pulse' | 'swarm' | 'shield',
  x: number,
  y: number,
  color: string,
): string {
  const s = (13 / 16).toFixed(4)
  let paths = ''
  if (kind === 'clock') {
    paths = '<circle cx="8" cy="8" r="6" /><path d="M8 4.8V8l2.2 1.4" />'
  } else if (kind === 'spend') {
    paths = '<path d="M2.5 11.5l3.5-3.5 2.5 2.5 5-6" /><path d="M10.5 4.5h3v3" />'
  } else if (kind === 'moon') {
    paths = '<path d="M13 9.8A5.5 5.5 0 0 1 6.2 3a5.5 5.5 0 1 0 6.8 6.8z" />'
  } else if (kind === 'pulse') {
    paths = '<path d="M1.5 8.5h3l2-5 3 9 2-4h3" />'
  } else if (kind === 'swarm') {
    paths =
      '<circle cx="8" cy="3.5" r="1.8" /><circle cx="3.5" cy="11.5" r="1.8" /><circle cx="12.5" cy="11.5" r="1.8" /><path d="M6.9 5L4.5 9.8M9.1 5l2.4 4.8M5.3 11.5h5.4" />'
  } else {
    paths =
      '<path d="M8 2l5.5 2.5v3.8c0 3.2-2.3 5.3-5.5 6.2-3.2-.9-5.5-3-5.5-6.2V4.5L8 2z" /><path d="M8 5.5v3.2" /><circle cx="8" cy="10.8" r="0.6" fill="' + color + '" stroke="none" />'
  }
  return `<g transform="translate(${x}, ${y}) scale(${s})" fill="none" stroke="${color}" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${paths}</g>`
}

export function renderPill(
  x: number,
  y: number,
  label: string,
  opts: {
    bg: string
    border: string
    color: string
    font?: string
    fontSize?: number
    height?: number
    padX?: number
    anchorRight?: boolean
  },
): { svg: string; width: number } {
  const fontSize = opts.fontSize ?? 11
  const height = opts.height ?? 22
  const padX = opts.padX ?? 9
  let textUnits = 0
  for (const ch of label) {
    textUnits += charDisplayWidth(ch.codePointAt(0) ?? 0)
  }
  const estTextW = Math.ceil(textUnits * (fontSize * 0.58))
  const width = Math.max(36, estTextW + padX * 2)
  const rx = Math.round(height / 2)
  const boxX = opts.anchorRight === true ? x - width : x
  const textX = boxX + width / 2
  const textY = y + height / 2 + fontSize * 0.34
  const font = opts.font ?? FONT_SANS
  const svg = [
    `<rect x="${boxX}" y="${y}" width="${width}" height="${height}" rx="${rx}" fill="${opts.bg}" stroke="${opts.border}" stroke-width="1" />`,
    `<text x="${textX}" y="${textY.toFixed(1)}" text-anchor="middle" font-family="${font}" font-size="${fontSize}" font-weight="600" fill="${opts.color}">${escapeXml(label)}</text>`,
  ].join('')
  return { svg, width }
}

type CardTone = 'emerald' | 'blue' | 'amber' | 'purple' | 'rose'

function toneStyle(theme: AnnualShareTheme, tone: CardTone): {
  bg: string
  border: string
  fg: string
} {
  if (tone === 'blue') {
    return theme.dark
      ? { bg: '#161b2a', border: '#27314e', fg: '#7c93ff' }
      : { bg: '#f3f6ff', border: '#d8e1fb', fg: '#3b55d9' }
  }
  if (tone === 'amber') {
    return theme.dark
      ? { bg: '#211b13', border: '#3e301c', fg: '#f5b452' }
      : { bg: '#fff9ef', border: '#f5dfb8', fg: '#b45309' }
  }
  if (tone === 'emerald') {
    return theme.dark
      ? { bg: '#13211c', border: '#1f3b31', fg: '#34d399' }
      : { bg: '#f1fcf6', border: '#c7edd8', fg: '#15803d' }
  }
  if (tone === 'purple') {
    return theme.dark
      ? { bg: '#1c1728', border: '#34294d', fg: '#b794f4' }
      : { bg: '#f7f4ff', border: '#e1d6fb', fg: '#6d28d9' }
  }
  return theme.dark
    ? { bg: '#26151b', border: '#47232f', fg: '#fb7185' }
    : { bg: '#fff3f6', border: '#f8cfd9', fg: '#be123c' }
}

function renderCardShell(
  x: number,
  y: number,
  theme: AnnualShareTheme,
  header: string,
  body: string,
  accentGradId: string,
): string {
  return [
    `<g transform="translate(${x}, ${y})">`,
    `<rect x="0" y="0" width="${CARD_W}" height="${CARD_H}" rx="20" fill="${theme.surface}" stroke="${theme.border}" stroke-width="1" />`,
    `<rect x="1" y="1" width="${CARD_W - 2}" height="120" rx="19" fill="url(#${accentGradId})" />`,
    header,
    `<line x1="22" y1="70" x2="${CARD_W - 22}" y2="70" stroke="${theme.border}" stroke-width="1" stroke-dasharray="4 3" />`,
    body,
    '</g>',
  ].join('')
}

function renderStepCardHeader(
  step: string,
  title: string,
  period: string,
  theme: AnnualShareTheme,
  compact: boolean,
): string {
  const pill = renderPill(CARD_W - 22, compact ? 23 : 22, `${step} / 04`, {
    bg: theme.surfaceAlt,
    border: theme.border,
    color: theme.textSecondary,
    font: FONT_MONO,
    fontSize: 11,
    height: 24,
    padX: 10,
    anchorRight: true,
  })
  if (compact) {
    return [
      `<text x="22" y="40" font-family="${FONT_SANS}" font-size="15" font-weight="700" fill="${theme.text}">${escapeXml(truncateText(title, 32))}</text>`,
      pill.svg,
    ].join('')
  }
  return [
    renderDshIconGroup(22, 19, 28, theme),
    `<text x="60" y="32" font-family="${FONT_SANS}" font-size="15" font-weight="700" fill="${theme.text}">${escapeXml(truncateText(title, 28))}</text>`,
    `<text x="60" y="50" font-family="${FONT_MONO}" font-size="11.5" fill="${theme.textMuted}">${escapeXml(period)}</text>`,
    pill.svg,
  ].join('')
}

function buildYearGrid(
  year: number,
  heatmap: readonly AnnualHeatmapDay[],
): Array<{ col: number; row: number; day: string; level: 0 | 1 | 2 | 3 | 4 }> {
  const byDay = new Map<string, AnnualHeatmapDay>()
  for (const item of heatmap) {
    byDay.set(item.day, item)
  }

  const jan1 = new Date(Date.UTC(year, 0, 1))
  const firstOffset = jan1.getUTCDay()
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const totalDays = isLeap ? 366 : 365

  const cells: Array<{ col: number; row: number; day: string; level: 0 | 1 | 2 | 3 | 4 }> = []
  for (let i = 0; i < totalDays; i += 1) {
    const dt = new Date(Date.UTC(year, 0, 1 + i))
    const key = `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`
    const slot = firstOffset + i
    const col = Math.floor(slot / 7)
    const row = slot % 7
    const entry = byDay.get(key)
    cells.push({
      col,
      row,
      day: key,
      level: entry?.level ?? 0,
    })
  }
  return cells
}

function renderCard1Overview(
  payload: AnnualReportPayload,
  lang: 'zh' | 'en',
  theme: AnnualShareTheme,
  view: CurrencyView,
  compactHeader: boolean,
): string {
  const { overview, spend, workflow, privacy } = payload
  const period = `${payload.from} — ${payload.to}`
  const cardTitle = lang === 'zh' ? '年度总览' : 'Year Overview'
  let header: string
  if (compactHeader) {
    header = renderStepCardHeader('01', cardTitle, period, theme, true)
  } else {
    const titleBadge = truncateText(fmtTitleBadge(payload.title, lang), 26)
    const emerald = toneStyle(theme, 'emerald')
    const badgePill = renderPill(CARD_W - 22, 22, titleBadge, {
      bg: emerald.bg,
      border: emerald.border,
      color: emerald.fg,
      font: FONT_SANS,
      fontSize: 11,
      height: 24,
      padX: 10,
      anchorRight: true,
    })
    header = [
      renderDshIconGroup(22, 19, 30, theme),
      `<text x="61" y="33" font-family="${FONT_SANS}" font-size="15" font-weight="700" fill="${theme.text}">${escapeXml(cardTitle)} / <tspan font-family="${FONT_MONO}" fill="${theme.textSecondary}">${payload.year}</tspan></text>`,
      `<text x="61" y="51" font-family="${FONT_MONO}" font-size="11.5" fill="${theme.textMuted}">${escapeXml(period)}</text>`,
      badgePill.svg,
    ].join('')
  }

  // 4-column overview tiles
  const tileW = 121.5
  const tileGap = 10
  const kpis: Array<{ label: string; value: string; color: string }> = [
    {
      label: lang === 'zh' ? '全年总用量' : 'Total Tokens',
      value: formatTokens(Math.round(overview.totalTokens)),
      color: theme.text,
    },
    {
      label: lang === 'zh' ? '总请求数' : 'Requests',
      value: overview.requests.toLocaleString('en-US'),
      color: theme.text,
    },
    {
      label: overview.isSubscriptionOnly
        ? (lang === 'zh' ? '参考价值' : 'Ref Value')
        : (lang === 'zh' ? '全年支出' : 'Annual Spend'),
      value: fmtMoney(
        overview.isSubscriptionOnly ? overview.referenceCost : overview.billedCost,
        view,
        privacy.hideCost,
      ),
      color: theme.gold,
    },
    {
      label: lang === 'zh' ? '活跃天数' : 'Active Days',
      value: `${overview.activeDays}d`,
      color: theme.green,
    },
  ]

  const kpiSvg = kpis
    .map((kpi, idx) => {
      const tx = 22 + idx * (tileW + tileGap)
      let valueUnits = 0
      for (const ch of kpi.value) valueUnits += charDisplayWidth(ch.codePointAt(0) ?? 0)
      const valFontSize = valueUnits > 10 ? 15.5 : valueUnits > 8 ? 17 : 19
      return [
        `<rect x="${tx}" y="84" width="${tileW}" height="74" rx="12" fill="${theme.surfaceAlt}" stroke="${theme.border}" stroke-width="1" />`,
        `<text x="${tx + 10}" y="106" font-family="${FONT_SANS}" font-size="11.5" fill="${theme.textMuted}">${escapeXml(kpi.label)}</text>`,
        `<text x="${tx + 10}" y="138" font-family="${FONT_MONO}" font-size="${valFontSize}" font-weight="700" fill="${kpi.color}">${escapeXml(truncateText(kpi.value, 14))}</text>`,
      ].join('')
    })
    .join('')

  // GitHub 53x7 heatmap box (y = 170 .. 356, h = 186)
  const cells = buildYearGrid(payload.year, overview.heatmap)
  const cellSize = 7.4
  const cellGap = 1.8
  const step = cellSize + cellGap
  const gridX = 36
  const gridY = 228

  const peakUsageDay = workflow.peakUsageDay?.day
  const peakSpendDay = spend.peakSpendDay?.day
  const normalRects: string[] = []
  const highlightRects: string[] = []

  const monthFirstCol = new Map<number, number>()
  for (const c of cells) {
    const m = Number(c.day.slice(5, 7))
    if (!monthFirstCol.has(m)) monthFirstCol.set(m, c.col)
    const rx = (gridX + c.col * step).toFixed(1)
    const ry = (gridY + c.row * step).toFixed(1)
    const fill = theme.heatmap[c.level]
    const isUsagePeak = peakUsageDay !== undefined && c.day === peakUsageDay
    const isSpendPeak = peakSpendDay !== undefined && c.day === peakSpendDay
    normalRects.push(`<rect x="${rx}" y="${ry}" width="${cellSize}" height="${cellSize}" rx="1.6" fill="${fill}" />`)
    if (isUsagePeak && isSpendPeak) {
      highlightRects.push(
        `<rect x="${rx}" y="${ry}" width="${cellSize}" height="${cellSize}" rx="1.5" fill="none" stroke="${theme.gold}" stroke-width="1.8" />`,
        `<rect x="${(Number(rx) - 1.5).toFixed(1)}" y="${(Number(ry) - 1.5).toFixed(1)}" width="${(cellSize + 3).toFixed(1)}" height="${(cellSize + 3).toFixed(1)}" rx="2.2" fill="none" stroke="${theme.accent}" stroke-width="1.1" />`,
      )
    } else if (isUsagePeak) {
      highlightRects.push(
        `<rect x="${rx}" y="${ry}" width="${cellSize}" height="${cellSize}" rx="1.5" fill="none" stroke="${theme.accent}" stroke-width="1.7" />`,
      )
    } else if (isSpendPeak) {
      highlightRects.push(
        `<rect x="${rx}" y="${ry}" width="${cellSize}" height="${cellSize}" rx="1.5" fill="none" stroke="${theme.gold}" stroke-width="1.7" />`,
      )
    }
  }

  let monthLabels = ''
  for (let m = 1; m <= 12; m += 1) {
    const col = monthFirstCol.get(m)
    if (col === undefined) continue
    // Skip crowding December label near right edge if col >= 51
    if (m === 12 && col >= 51) continue
    const lx = (gridX + col * step).toFixed(1)
    const label = lang === 'zh' ? `${m}月` : (MONTH_EN[m - 1] ?? '')
    monthLabels += `<text x="${lx}" y="218" font-family="${FONT_SANS}" font-size="9.5" fill="${theme.textMuted}">${label}</text>`
  }

  // Peak day legend + Less/More scale at bottom of heatmap card (y = 326)
  const usageTag = peakUsageDay !== undefined
    ? `${lang === 'zh' ? '用量峰值' : 'Peak Tok'} ${peakUsageDay.slice(5)}`
    : (lang === 'zh' ? '用量峰值 —' : 'Peak Tok —')
  const spendTag = peakSpendDay !== undefined
    ? `${lang === 'zh' ? '消费峰值' : 'Peak Cost'} ${peakSpendDay.slice(5)}`
    : (lang === 'zh' ? '消费峰值 —' : 'Peak Cost —')

  const scaleStartX = 434
  const scaleRects = theme.heatmap
    .map((color, idx) => {
      const sx = scaleStartX + idx * 11
      return `<rect x="${sx}" y="317" width="8.5" height="8.5" rx="1.5" fill="${color}" stroke="${theme.border}" stroke-opacity="0.4" stroke-width="0.6" />`
    })
    .join('')

  const heatmapBox = [
    `<rect x="22" y="170" width="516" height="180" rx="12" fill="${theme.surfaceAlt}" stroke="${theme.border}" stroke-width="1" />`,
    `<text x="36" y="194" font-family="${FONT_SANS}" font-size="12" font-weight="600" fill="${theme.textSecondary}">${lang === 'zh' ? '全年活跃热力图' : '365-Day Activity Heatmap'}</text>`,
    `<text x="524" y="194" text-anchor="end" font-family="${FONT_MONO}" font-size="11.5" fill="${theme.textMuted}">${lang === 'zh' ? '最长连续' : 'Longest streak'} <tspan font-weight="700" fill="${theme.text}">${overview.longestStreak}d</tspan></text>`,
    monthLabels,
    normalRects.join(''),
    highlightRects.join(''),
    `<rect x="36" y="317" width="8.5" height="8.5" rx="1.5" fill="${theme.heatmap[4]}" stroke="${theme.accent}" stroke-width="1.5" />`,
    `<text x="49" y="325" font-family="${FONT_MONO}" font-size="10.5" fill="${theme.textMuted}">${escapeXml(usageTag)}</text>`,
    `<rect x="174" y="317" width="8.5" height="8.5" rx="1.5" fill="${theme.heatmap[4]}" stroke="${theme.gold}" stroke-width="1.5" />`,
    `<text x="187" y="325" font-family="${FONT_MONO}" font-size="10.5" fill="${theme.textMuted}">${escapeXml(spendTag)}</text>`,
    `<text x="428" y="325" text-anchor="end" font-family="${FONT_SANS}" font-size="10" fill="${theme.textMuted}">${lang === 'zh' ? '少' : 'Less'}</text>`,
    scaleRects,
    `<text x="494" y="325" font-family="${FONT_SANS}" font-size="10" fill="${theme.textMuted}">${lang === 'zh' ? '多' : 'More'}</text>`,
  ].join('')

  // Bottom 2 cards: first record & busiest month (y = 364, h = 124)
  const firstDay = overview.firstRecord?.day ?? '—'
  const firstModel = overview.firstRecord !== null
    ? truncateText(overview.firstRecord.model, 24)
    : (lang === 'zh' ? '暂无记录' : 'No records')
  const busiestTitle = overview.busiestMonth !== null
    ? fmtMonthLabel(overview.busiestMonth.month, lang)
    : '—'
  const busiestSub = overview.busiestMonth !== null
    ? `${formatTokens(Math.round(overview.busiestMonth.tokens))} · ${overview.busiestMonth.requests.toLocaleString('en-US')} reqs`
    : (lang === 'zh' ? '暂无月度数据' : 'No monthly data')

  const bottomBoxes = [
    `<rect x="22" y="364" width="252" height="124" rx="12" fill="${theme.surfaceAlt}" stroke="${theme.border}" stroke-width="1" />`,
    `<text x="36" y="390" font-family="${FONT_SANS}" font-size="12" fill="${theme.textMuted}">${lang === 'zh' ? '年度首条记录' : 'First Request'}</text>`,
    `<text x="36" y="426" font-family="${FONT_MONO}" font-size="20" font-weight="700" fill="${theme.text}">${escapeXml(firstDay)}</text>`,
    `<text x="36" y="456" font-family="${FONT_MONO}" font-size="12" fill="${theme.textSecondary}">${escapeXml(firstModel)}</text>`,

    `<rect x="286" y="364" width="252" height="124" rx="12" fill="${theme.surfaceAlt}" stroke="${theme.border}" stroke-width="1" />`,
    `<text x="300" y="390" font-family="${FONT_SANS}" font-size="12" fill="${theme.textMuted}">${lang === 'zh' ? '最忙月份' : 'Busiest Month'}</text>`,
    `<text x="300" y="426" font-family="${FONT_SANS}" font-size="20" font-weight="700" fill="${theme.text}">${escapeXml(busiestTitle)}</text>`,
    `<text x="300" y="456" font-family="${FONT_MONO}" font-size="12" fill="${theme.textSecondary}">${escapeXml(truncateText(busiestSub, 28))}</text>`,
  ].join('')

  return renderCardShell(0, 0, theme, header, kpiSvg + heatmapBox + bottomBoxes, 'dsh-grad-c1')
}

function renderCard2Habits(
  payload: AnnualReportPayload,
  lang: 'zh' | 'en',
  theme: AnnualShareTheme,
  compactHeader: boolean,
): string {
  const { habits, overview } = payload
  const period = `${payload.from} — ${payload.to}`
  const header = renderStepCardHeader(
    '02',
    lang === 'zh' ? '习惯与耗时' : 'Habits & Duration',
    period,
    theme,
    compactHeader,
  )

  const blueTone = toneStyle(theme, 'blue')
  // Highlight block: peak duration day or graceful habit fallback (y = 84, h = 122)
  let heroBox = ''
  if (habits.hasLatency && habits.peakDurationDay !== null) {
    const dur = fmtPeakDurationParts(habits.peakDurationDay.totalMs, lang)
    const maxSingle = fmtSingleDuration(habits.peakDurationDay.maxSingleMs)
    const metrics: string[] = [
      `${lang === 'zh' ? '全年累计生成耗时' : 'Total generation'} ${fmtTotalDuration(habits.totalLatencyMs)}`,
    ]
    if (habits.avgOutputTokPerSec !== null) {
      metrics.push(`${formatSpeed(habits.avgOutputTokPerSec)} tok/s`)
    }
    if (habits.avgTtftMs !== null) {
      metrics.push(`${lang === 'zh' ? '首字' : 'TTFT'} ${formatTtft(habits.avgTtftMs)}`)
    }
    heroBox = [
      `<rect x="22" y="84" width="516" height="122" rx="14" fill="${blueTone.bg}" stroke="${blueTone.border}" stroke-width="1" />`,
      renderSmallIcon('clock', 36, 100, blueTone.fg),
      `<text x="54" y="111" font-family="${FONT_SANS}" font-size="12.5" font-weight="600" fill="${blueTone.fg}">${lang === 'zh' ? '耗时最长日' : 'Peak Duration Day'}</text>`,
      `<text x="524" y="111" text-anchor="end" font-family="${FONT_MONO}" font-size="12" fill="${theme.textMuted}">${escapeXml(habits.peakDurationDay.day)}</text>`,
      `<text x="36" y="158" font-family="${FONT_MONO}" font-size="32" font-weight="700" fill="${theme.text}">${escapeXml(dur.num)} <tspan font-family="${FONT_SANS}" font-size="14" font-weight="400" fill="${theme.textMuted}">${escapeXml(dur.unit)}</tspan></text>`,
      `<text x="524" y="156" text-anchor="end" font-family="${FONT_MONO}" font-size="12" fill="${theme.textSecondary}">${lang === 'zh' ? '最长单次' : 'Max single'} ${escapeXml(maxSingle)} · ${habits.peakDurationDay.requests} reqs</text>`,
      `<text x="36" y="187" font-family="${FONT_MONO}" font-size="11.5" fill="${theme.textMuted}">${escapeXml(truncateText(metrics.join(' · '), 56))}</text>`,
    ].join('')
  } else {
    const windowStr = habits.peakWindow !== null
      ? `${pad2(habits.peakWindow.startHour)}:00–${pad2(habits.peakWindow.endHour)}:00`
      : (lang === 'zh' ? '全天均衡' : 'Balanced')
    heroBox = [
      `<rect x="22" y="84" width="516" height="122" rx="14" fill="${blueTone.bg}" stroke="${blueTone.border}" stroke-width="1" />`,
      renderSmallIcon('clock', 36, 100, blueTone.fg),
      `<text x="54" y="111" font-family="${FONT_SANS}" font-size="12.5" font-weight="600" fill="${blueTone.fg}">${lang === 'zh' ? '活跃节奏主卡' : 'Activity Rhythm'}</text>`,
      `<text x="524" y="111" text-anchor="end" font-family="${FONT_MONO}" font-size="12" fill="${theme.textMuted}">${overview.activeDays} ${lang === 'zh' ? '天活跃' : 'active days'}</text>`,
      `<text x="36" y="158" font-family="${FONT_MONO}" font-size="28" font-weight="700" fill="${theme.text}">${escapeXml(windowStr)}</text>`,
      `<text x="524" y="156" text-anchor="end" font-family="${FONT_MONO}" font-size="12" fill="${theme.textSecondary}">${lang === 'zh' ? '工作日占比' : 'Weekday'} ${fmtPercent(habits.weekdayShare)}</text>`,
      `<text x="36" y="187" font-family="${FONT_SANS}" font-size="11.5" fill="${theme.textMuted}">${lang === 'zh' ? '当前数据不含生成耗时指标，已自动展示活跃时段与习惯' : 'Latency timing unavailable; showing active rhythm stats.'}</text>`,
    ].join('')
  }

  // 3 habit tiles (y = 220, h = 88)
  const tileW = 165.3
  const tileGap = 10
  const peakWindowStr = habits.peakWindow !== null
    ? `${pad2(habits.peakWindow.startHour)}:00–${pad2(habits.peakWindow.endHour)}:00`
    : '—'
  const peakWindowSub = habits.peakWindow !== null
    ? `${lang === 'zh' ? '请求占比' : 'Share'} ${fmtPercent(habits.peakWindow.share)}`
    : (lang === 'zh' ? '暂无数据' : 'No data')

  const weekdayVal = habits.busiestWeekday !== null
    ? fmtWeekdayLabel(habits.busiestWeekday.weekday, lang)
    : '—'
  const weekdaySub = `${lang === 'zh' ? '工作日' : 'Workday'} ${fmtPercent(habits.weekdayShare)}`

  const latestVal = habits.latestActive !== null
    ? `${pad2(habits.latestActive.hour)}:${pad2(habits.latestActive.minute)}`
    : (lang === 'zh' ? '无深夜' : 'None')
  const latestSub = habits.latestActive !== null
    ? habits.latestActive.day.slice(5)
    : (lang === 'zh' ? '00:00–05:00 未活跃' : 'No 00:00–05:00')

  const habitTiles = [
    { label: lang === 'zh' ? '最常用 3h 时段' : 'Peak 3h Window', val: peakWindowStr, sub: peakWindowSub },
    { label: lang === 'zh' ? '最活跃星期' : 'Top Weekday', val: weekdayVal, sub: weekdaySub },
    { label: lang === 'zh' ? '最晚活跃' : 'Latest Active', val: latestVal, sub: latestSub },
  ]
    .map((tile, idx) => {
      const tx = 22 + idx * (tileW + tileGap)
      return [
        `<rect x="${tx}" y="220" width="${tileW}" height="88" rx="12" fill="${theme.surfaceAlt}" stroke="${theme.border}" stroke-width="1" />`,
        `<text x="${tx + 12}" y="242" font-family="${FONT_SANS}" font-size="11.5" fill="${theme.textMuted}">${escapeXml(tile.label)}</text>`,
        `<text x="${tx + 12}" y="272" font-family="${FONT_MONO}" font-size="17" font-weight="700" fill="${theme.text}">${escapeXml(truncateText(tile.val, 14))}</text>`,
        `<text x="${tx + 12}" y="294" font-family="${FONT_MONO}" font-size="11" fill="${theme.textSecondary}">${escapeXml(truncateText(tile.sub, 18))}</text>`,
      ].join('')
    })
    .join('')

  // Top models horizontal language bar + legend (y = 322, h = 166)
  const rawModels = habits.topModels.slice(0, 4)
  const shownShare = rawModels.reduce((sum, m) => sum + Math.max(0, m.share), 0)
  const remainderShare = Math.max(0, 1 - shownShare)
  const remainderCount = Math.max(0, habits.totalModels - rawModels.length)

  const segments: Array<{ label: string; share: number; color: string; tokens?: number }> = rawModels.map((m, idx) => ({
    label: m.model,
    share: Math.max(0, m.share),
    color: MODEL_BAR_COLORS[idx] ?? MODEL_BAR_COLORS[4],
    tokens: m.tokens,
  }))
  if (remainderCount > 0 && remainderShare > 0.005) {
    segments.push({
      label: lang === 'zh' ? `其他 ${remainderCount} 款` : `${remainderCount} others`,
      share: remainderShare,
      color: MODEL_BAR_COLORS[4],
    })
  }

  const topModelName = habits.topModels[0]?.model ?? '—'
  const totalShare = segments.reduce((s, seg) => s + seg.share, 0)
  const legendItems = segments.slice(0, 5)
  const rankBarX = 36
  const rankBarW = 488
  const legendSvg = legendItems
    .map((seg, idx) => {
      const top = 352 + idx * 26
      const shareStr = fmtPercent(seg.share)
      const tokenStr = seg.tokens !== undefined ? ` · ${formatTokens(Math.round(seg.tokens))}` : ''
      const rightText = `${shareStr}${tokenStr}`
      const fillW = totalShare > 0 ? Math.max(4, Math.round((seg.share / totalShare) * rankBarW)) : 0
      return [
        `<rect x="${rankBarX}" y="${top}" width="16" height="14" rx="4" fill="${theme.bg}" />`,
        `<text x="${rankBarX + 8}" y="${top + 10.5}" text-anchor="middle" font-family="${FONT_MONO}" font-size="9" font-weight="600" fill="${theme.textMuted}">${idx + 1}</text>`,
        `<text x="${rankBarX + 23}" y="${top + 11}" font-family="${FONT_MONO}" font-size="11" fill="${theme.text}">${escapeXml(truncateText(seg.label, 34))}</text>`,
        `<text x="524" y="${top + 11}" text-anchor="end" font-family="${FONT_MONO}" font-size="10.5" font-weight="600" fill="${theme.textSecondary}">${escapeXml(rightText)}</text>`,
        `<rect x="${rankBarX}" y="${top + 17}" width="${rankBarW}" height="4" rx="2" fill="${theme.bg}" />`,
        fillW > 0 ? `<rect x="${rankBarX}" y="${top + 17}" width="${fillW}" height="4" rx="2" fill="${seg.color}" />` : '',
      ].join('')
    })
    .join('')

  const emptyModelsHint = legendItems.length === 0
    ? `<text x="36" y="410" font-family="${FONT_SANS}" font-size="12" fill="${theme.textMuted}">${lang === 'zh' ? '暂无模型调用记录' : 'No model usage recorded'}</text>`
    : ''

  const modelsBox = [
    `<rect x="22" y="322" width="516" height="166" rx="14" fill="${theme.surfaceAlt}" stroke="${theme.border}" stroke-width="1" />`,
    `<text x="36" y="342" font-family="${FONT_SANS}" font-size="12" font-weight="600" fill="${theme.textSecondary}">${lang === 'zh' ? `最常用模型（共 ${habits.totalModels} 款）` : `Top Models (${habits.totalModels} total)`}</text>`,
    `<text x="524" y="342" text-anchor="end" font-family="${FONT_MONO}" font-size="12" font-weight="700" fill="${theme.text}">${escapeXml(truncateText(topModelName, 24))}</text>`,
    legendSvg,
    emptyModelsHint,
  ].join('')

  return renderCardShell(0, 0, theme, header, heroBox + habitTiles + modelsBox, 'dsh-grad-c2')
}

function renderCard3Spend(
  payload: AnnualReportPayload,
  lang: 'zh' | 'en',
  theme: AnnualShareTheme,
  view: CurrencyView,
  compactHeader: boolean,
): string {
  const { spend, overview, privacy } = payload
  const period = `${payload.from} — ${payload.to}`
  const header = renderStepCardHeader(
    '03',
    lang === 'zh' ? '费用与节省' : 'Spend & Savings',
    period,
    theme,
    compactHeader,
  )

  // Peak spend day highlight box (y = 84, h = 132)
  const peak = spend.peakSpendDay
  const peakTitle = spend.peakSpendIsReference
    ? (lang === 'zh' ? '参考价值最高日' : 'Peak Value Day')
    : (lang === 'zh' ? '消费最高日' : 'Peak Spend Day')
  const dualPeakX = lang === 'zh'
    ? (spend.peakSpendIsReference ? 168 : 144)
    : 162
  const dualPeakBadge = peak?.sameAsOtherPeak === true
    ? renderPill(dualPeakX, 95, lang === 'zh' ? '同日双峰' : 'Dual Peak', {
      bg: theme.surface,
      border: theme.border,
      color: theme.textSecondary,
      font: FONT_SANS,
      fontSize: 10.5,
      height: 20,
      padX: 7,
    }).svg
    : ''

  const peakVal = peak !== null
    ? fmtMoney(peak.cost, view, privacy.hideCost)
    : '—'
  const peakRight = peak !== null
    ? `${peak.requests.toLocaleString('en-US')} reqs · ${truncateText(peak.topModel, 20)}`
    : (lang === 'zh' ? '暂无计费记录' : 'No billed records')

  let subSpendLine: string
  if (overview.isSubscriptionOnly) {
    const zeroCost = fmtMoney(0, view, privacy.hideCost)
    const refCost = fmtMoney(overview.referenceCost, view, privacy.hideCost)
    subSpendLine = lang === 'zh'
      ? `全年订阅实付 ${zeroCost}，目录参考价约 ${refCost}`
      : `Flat-rate billed ${zeroCost} · Catalog value ~${refCost}`
  } else if (overview.referenceCost > 0) {
    subSpendLine = lang === 'zh'
      ? `全年实付 ${fmtMoney(overview.billedCost, view, privacy.hideCost)}（另含订阅参考 ${fmtMoney(overview.referenceCost, view, privacy.hideCost)}）`
      : `Annual spend ${fmtMoney(overview.billedCost, view, privacy.hideCost)} (+ ref ${fmtMoney(overview.referenceCost, view, privacy.hideCost)})`
  } else {
    subSpendLine = lang === 'zh'
      ? `全年实付 ${fmtMoney(overview.billedCost, view, privacy.hideCost)}`
      : `Annual billed spend ${fmtMoney(overview.billedCost, view, privacy.hideCost)}`
  }

  const amberTone = toneStyle(theme, 'amber')
  const emeraldTone = toneStyle(theme, 'emerald')
  const blueTone = toneStyle(theme, 'blue')

  const spendHero = [
    `<rect x="22" y="84" width="516" height="132" rx="14" fill="${amberTone.bg}" stroke="${amberTone.border}" stroke-width="1" />`,
    renderSmallIcon('spend', 36, 100, amberTone.fg),
    `<text x="54" y="111" font-family="${FONT_SANS}" font-size="12.5" font-weight="600" fill="${amberTone.fg}">${escapeXml(peakTitle)}</text>`,
    dualPeakBadge,
    `<text x="524" y="111" text-anchor="end" font-family="${FONT_MONO}" font-size="12" fill="${theme.textMuted}">${escapeXml(peak?.day ?? '—')}</text>`,
    `<text x="36" y="162" font-family="${FONT_MONO}" font-size="32" font-weight="700" fill="${amberTone.fg}">${escapeXml(peakVal)}</text>`,
    `<text x="524" y="158" text-anchor="end" font-family="${FONT_MONO}" font-size="12" fill="${theme.textSecondary}">${escapeXml(peakRight)}</text>`,
    `<text x="36" y="195" font-family="${FONT_SANS}" font-size="11.5" fill="${theme.textMuted}">${escapeXml(truncateText(subSpendLine, 56))}</text>`,
  ].join('')

  // 2 savings cards (y = 230, h = 104)
  const cacheHitStr = fmtPercent(spend.cacheHitRate)
  const cacheSub = overview.isSubscriptionOnly
    ? (lang === 'zh' ? '高上下文复用' : 'High context reuse')
    : (lang === 'zh'
      ? `缓存节省 ${fmtMoney(spend.cacheSavedCost, view, privacy.hideCost)}`
      : `Saved ${fmtMoney(spend.cacheSavedCost, view, privacy.hideCost)}`)

  const hasOffPeak = spend.hasPeakRules && spend.offPeakShare !== null
  const offPeakVal = hasOffPeak ? fmtPercent(spend.offPeakShare ?? 0) : '—'
  const offPeakSub = hasOffPeak
    ? (spend.offPeakSavedCost > 0 && !overview.isSubscriptionOnly
      ? (lang === 'zh'
        ? `闲时节省 ${fmtMoney(spend.offPeakSavedCost, view, privacy.hideCost)}`
        : `Saved ${fmtMoney(spend.offPeakSavedCost, view, privacy.hideCost)}`)
      : (lang === 'zh' ? '错峰低价时段占优' : 'Off-peak friendly'))
    : (lang === 'zh' ? '所用模型无峰谷规则' : 'No peak/off-peak rules')

  const savingsCards = [
    `<rect x="22" y="230" width="252" height="104" rx="14" fill="${emeraldTone.bg}" stroke="${emeraldTone.border}" stroke-width="1" />`,
    `<text x="36" y="254" font-family="${FONT_SANS}" font-size="12" fill="${theme.textMuted}">${lang === 'zh' ? '缓存命中率' : 'Cache Hit Rate'}</text>`,
    `<text x="36" y="292" font-family="${FONT_MONO}" font-size="26" font-weight="700" fill="${emeraldTone.fg}">${escapeXml(cacheHitStr)}</text>`,
    `<text x="36" y="318" font-family="${FONT_SANS}" font-size="11.5" fill="${theme.textSecondary}">${escapeXml(truncateText(cacheSub, 26))}</text>`,

    `<rect x="286" y="230" width="252" height="104" rx="14" fill="${blueTone.bg}" stroke="${blueTone.border}" stroke-width="1" />`,
    renderSmallIcon('moon', 300, 243, blueTone.fg),
    `<text x="317" y="254" font-family="${FONT_SANS}" font-size="12" fill="${theme.textMuted}">${lang === 'zh' ? '闲时占比' : 'Off-Peak Share'}</text>`,
    `<text x="300" y="292" font-family="${FONT_MONO}" font-size="26" font-weight="700" fill="${hasOffPeak ? blueTone.fg : theme.textMuted}">${escapeXml(offPeakVal)}</text>`,
    `<text x="300" y="318" font-family="${FONT_SANS}" font-size="11.5" fill="${theme.textSecondary}">${escapeXml(truncateText(offPeakSub, 26))}</text>`,
  ].join('')

  // 4-bucket breakdown bar (y = 348, h = 140)
  const b = spend.buckets
  const totalBucketTok = Math.max(
    0,
    b.inputTokens + b.outputTokens + b.cacheReadTokens + b.cacheWriteTokens,
  )
  const bucketRows = [
    { label: lang === 'zh' ? '输入' : 'Input', tokens: b.inputTokens, color: BUCKET_COLORS.input },
    { label: lang === 'zh' ? '输出' : 'Output', tokens: b.outputTokens, color: BUCKET_COLORS.output },
    { label: lang === 'zh' ? '缓存读' : 'Cache Read', tokens: b.cacheReadTokens, color: BUCKET_COLORS.cacheRead },
    { label: lang === 'zh' ? '缓存写' : 'Cache Write', tokens: b.cacheWriteTokens, color: BUCKET_COLORS.cacheWrite },
  ]

  const barX = 36
  const barY = 388
  const barW = 488
  const barH = 12
  let bucketBar = `<rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" rx="6" fill="${theme.bg}" />`
  if (totalBucketTok > 0) {
    let curX = barX
    const parts = bucketRows.map((row, idx) => {
      const isLast = idx === bucketRows.length - 1
      const w = isLast ? Math.max(0, barX + barW - curX) : (row.tokens / totalBucketTok) * barW
      const rect = `<rect x="${curX.toFixed(1)}" y="${barY}" width="${Math.max(0, w).toFixed(1)}" height="${barH}" fill="${row.color}" />`
      curX += w
      return rect
    })
    bucketBar += `<g clip-path="url(#dsh-clip-buckets)">${parts.join('')}</g>`
  }

  const bucketLegend = bucketRows
    .map((row, idx) => {
      const col = idx % 2
      const rowIdx = Math.floor(idx / 2)
      const lx = 36 + col * 246
      const ly = 428 + rowIdx * 28
      const share = totalBucketTok > 0 ? fmtPercent(row.tokens / totalBucketTok) : '0%'
      const text = `${row.label} ${share} · ${formatTokens(Math.round(row.tokens))}`
      return [
        `<circle cx="${lx + 5}" cy="${ly - 4}" r="4.2" fill="${row.color}" />`,
        `<text x="${lx + 15}" y="${ly}" font-family="${FONT_MONO}" font-size="11.5" fill="${theme.textSecondary}">${escapeXml(truncateText(text, 26))}</text>`,
      ].join('')
    })
    .join('')

  const maxCtxText = `${lang === 'zh' ? '单次最大上下文' : 'Max context'} ${formatTokens(Math.round(spend.maxContextTokens))}`
  const bucketBox = [
    `<rect x="22" y="348" width="516" height="140" rx="12" fill="${theme.surfaceAlt}" stroke="${theme.border}" stroke-width="1" />`,
    `<text x="36" y="372" font-family="${FONT_SANS}" font-size="12" font-weight="600" fill="${theme.textSecondary}">${lang === 'zh' ? 'Token 构成' : 'Token Breakdown'}</text>`,
    `<text x="524" y="372" text-anchor="end" font-family="${FONT_MONO}" font-size="11.5" fill="${theme.textMuted}">${escapeXml(maxCtxText)}</text>`,
    bucketBar,
    bucketLegend,
  ].join('')

  return renderCardShell(0, 0, theme, header, spendHero + savingsCards + bucketBox, 'dsh-grad-c3')
}

function renderCard4Workflow(
  payload: AnnualReportPayload,
  lang: 'zh' | 'en',
  theme: AnnualShareTheme,
  compactHeader: boolean,
): string {
  const { workflow } = payload
  const period = `${payload.from} — ${payload.to}`
  const header = renderStepCardHeader(
    '04',
    lang === 'zh' ? '协作与峰值' : 'Workflow & Peaks',
    period,
    theme,
    compactHeader,
  )

  // Peak usage day (y = 84, h = 104)
  const peakUsage = workflow.peakUsageDay
  const dualBadge = peakUsage?.sameAsOtherPeak === true
    ? renderPill(lang === 'zh' ? 144 : 162, 95, lang === 'zh' ? '同日双峰' : 'Dual Peak', {
      bg: theme.surface,
      border: theme.border,
      color: theme.textSecondary,
      font: FONT_SANS,
      fontSize: 10.5,
      height: 20,
      padX: 7,
    }).svg
    : ''
  const usageVal = peakUsage !== null ? formatTokens(Math.round(peakUsage.tokens)) : '—'
  const usageRight = peakUsage !== null
    ? `${peakUsage.requests.toLocaleString('en-US')} reqs · ${truncateText(peakUsage.topModel, 22)}`
    : (lang === 'zh' ? '暂无用量数据' : 'No usage records')

  const blueTone = toneStyle(theme, 'blue')
  const purpleTone = toneStyle(theme, 'purple')
  const emeraldTone = toneStyle(theme, 'emerald')
  const roseTone = toneStyle(theme, 'rose')

  const usageBox = [
    `<rect x="22" y="84" width="516" height="104" rx="14" fill="${blueTone.bg}" stroke="${blueTone.border}" stroke-width="1" />`,
    renderSmallIcon('pulse', 36, 100, blueTone.fg),
    `<text x="54" y="111" font-family="${FONT_SANS}" font-size="12.5" font-weight="600" fill="${blueTone.fg}">${lang === 'zh' ? '用量最高日' : 'Peak Usage Day'}</text>`,
    dualBadge,
    `<text x="524" y="111" text-anchor="end" font-family="${FONT_MONO}" font-size="12" fill="${theme.textMuted}">${escapeXml(peakUsage?.day ?? '—')}</text>`,
    `<text x="36" y="160" font-family="${FONT_MONO}" font-size="30" font-weight="700" fill="${theme.text}">${escapeXml(usageVal)}</text>`,
    `<text x="524" y="156" text-anchor="end" font-family="${FONT_MONO}" font-size="12" fill="${theme.textSecondary}">${escapeXml(usageRight)}</text>`,
  ].join('')

  // Peak swarm session + 3 micro stats (y = 202, h = 132)
  const swarm = workflow.peakSwarmSession
  const swarmNum = swarm !== null ? String(swarm.subagentCount) : '0'
  const swarmUnit = lang === 'zh' ? '个子代理' : 'subagents'
  const swarmRight = swarm !== null
    ? `${formatTokens(Math.round(swarm.tokens))} · ${fmtProjectName(swarm.project, lang)}`
    : (lang === 'zh' ? '未触发子代理协作' : 'Single-agent workflow')

  const microSub = lang === 'zh'
    ? `子代理 ${workflow.subagentRequests.toLocaleString('en-US')} 次 (${fmtPercent(workflow.subagentShare)})`
    : `Subagents ${workflow.subagentRequests.toLocaleString('en-US')} (${fmtPercent(workflow.subagentShare)})`
  const microCompact = lang === 'zh'
    ? `上下文压缩 ${workflow.compactionCount.toLocaleString('en-US')} 次`
    : `Compactions ${workflow.compactionCount.toLocaleString('en-US')}`
  const microWeb = lang === 'zh'
    ? `联网检索 ${workflow.webSearchCount.toLocaleString('en-US')} 次`
    : `Web calls ${workflow.webSearchCount.toLocaleString('en-US')}`

  const swarmBox = [
    `<rect x="22" y="202" width="516" height="132" rx="14" fill="${purpleTone.bg}" stroke="${purpleTone.border}" stroke-width="1" />`,
    renderSmallIcon('swarm', 36, 218, purpleTone.fg),
    `<text x="54" y="229" font-family="${FONT_SANS}" font-size="12.5" font-weight="600" fill="${purpleTone.fg}">${lang === 'zh' ? '最大蜂群会话' : 'Peak Swarm Session'}</text>`,
    `<text x="524" y="229" text-anchor="end" font-family="${FONT_MONO}" font-size="12" fill="${theme.textMuted}">${escapeXml(swarm?.day ?? '—')}</text>`,
    `<text x="36" y="274" font-family="${FONT_MONO}" font-size="26" font-weight="700" fill="${purpleTone.fg}">${escapeXml(swarmNum)} <tspan font-family="${FONT_SANS}" font-size="13" font-weight="400" fill="${theme.textMuted}">${escapeXml(swarmUnit)}</tspan></text>`,
    `<text x="524" y="272" text-anchor="end" font-family="${FONT_MONO}" font-size="12" fill="${theme.textSecondary}">${escapeXml(truncateText(swarmRight, 28))}</text>`,
    `<line x1="36" y1="294" x2="524" y2="294" stroke="${purpleTone.border}" stroke-width="1" />`,
    `<text x="36" y="316" font-family="${FONT_MONO}" font-size="11" fill="${theme.textMuted}">${escapeXml(microSub)}</text>`,
    `<text x="278" y="316" text-anchor="middle" font-family="${FONT_MONO}" font-size="11" fill="${theme.textMuted}">${escapeXml(microCompact)}</text>`,
    `<text x="524" y="316" text-anchor="end" font-family="${FONT_MONO}" font-size="11" fill="${theme.textMuted}">${escapeXml(microWeb)}</text>`,
  ].join('')

  // Bottom 2 cards: Rate limit peak day (or zero) & Top project (y = 348, h = 140)
  const hasLimits = workflow.rateLimitTotal > 0 && workflow.peakRateLimitDay !== null
  const limitMain = hasLimits
    ? `${workflow.peakRateLimitDay!.count}`
    : '0'
  const limitUnit = lang === 'zh' ? '次' : 'hits'
  const limitSub = hasLimits
    ? `${workflow.peakRateLimitDay!.day} · ${lang === 'zh' ? `全年 ${workflow.rateLimitTotal} 次` : `${workflow.rateLimitTotal} total`}`
    : (lang === 'zh' ? '全年零限流 · 一路畅通' : 'Zero rate limits all year')

  const topProj = workflow.topProject
  const projName = topProj !== null ? fmtProjectName(topProj.name, lang) : '—'
  const projSub = topProj !== null
    ? `${formatTokens(Math.round(topProj.tokens))} (${fmtPercent(topProj.share)})`
    : (lang === 'zh' ? '暂无项目归因' : 'No project attribution')
  const projCountNote = lang === 'zh'
    ? `共活跃 ${workflow.totalProjects} 个项目`
    : `${workflow.totalProjects} active projects`

  const limitTone = hasLimits ? roseTone : emeraldTone
  const bottomGrid = [
    `<rect x="22" y="348" width="252" height="140" rx="14" fill="${limitTone.bg}" stroke="${limitTone.border}" stroke-width="1" />`,
    renderSmallIcon('shield', 36, 366, limitTone.fg),
    `<text x="54" y="377" font-family="${FONT_SANS}" font-size="12" font-weight="600" fill="${limitTone.fg}">${lang === 'zh' ? '限流最多日' : 'Peak Rate-Limit Day'}</text>`,
    `<text x="36" y="424" font-family="${FONT_MONO}" font-size="26" font-weight="700" fill="${limitTone.fg}">${escapeXml(limitMain)} <tspan font-family="${FONT_SANS}" font-size="13" font-weight="400" fill="${theme.textMuted}">${escapeXml(limitUnit)}</tspan></text>`,
    `<text x="36" y="460" font-family="${FONT_MONO}" font-size="11.5" fill="${theme.textSecondary}">${escapeXml(truncateText(limitSub, 28))}</text>`,

    `<rect x="286" y="348" width="252" height="140" rx="14" fill="${theme.surfaceAlt}" stroke="${theme.border}" stroke-width="1" />`,
    `<text x="300" y="377" font-family="${FONT_SANS}" font-size="12" fill="${theme.textMuted}">${lang === 'zh' ? '年度主力项目' : 'Top Project'}</text>`,
    `<text x="300" y="418" font-family="${FONT_MONO}" font-size="18" font-weight="700" fill="${theme.text}">${escapeXml(truncateText(projName, 19))}</text>`,
    `<text x="300" y="446" font-family="${FONT_MONO}" font-size="12" fill="${theme.textSecondary}">${escapeXml(truncateText(projSub, 28))}</text>`,
    `<text x="300" y="468" font-family="${FONT_SANS}" font-size="11" fill="${theme.textMuted}">${escapeXml(projCountNote)}</text>`,
  ].join('')

  return renderCardShell(0, 0, theme, header, usageBox + swarmBox + bottomGrid, 'dsh-grad-c4')
}

function buildSharedDefs(theme: AnnualShareTheme): string {
  const op = theme.dark ? '0.08' : '0.07'
  return [
    '<defs>',
    '<clipPath id="dsh-clip-buckets"><rect x="36" y="388" width="488" height="12" rx="6" /></clipPath>',
    `<linearGradient id="dsh-grad-c1" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#34d399" stop-opacity="${op}" /><stop offset="100%" stop-color="#34d399" stop-opacity="0" /></linearGradient>`,
    `<linearGradient id="dsh-grad-c2" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#6082ff" stop-opacity="${op}" /><stop offset="100%" stop-color="#6082ff" stop-opacity="0" /></linearGradient>`,
    `<linearGradient id="dsh-grad-c3" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#e5a03b" stop-opacity="${op}" /><stop offset="100%" stop-color="#e5a03b" stop-opacity="0" /></linearGradient>`,
    `<linearGradient id="dsh-grad-c4" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#a78bfa" stop-opacity="${op}" /><stop offset="100%" stop-color="#a78bfa" stop-opacity="0" /></linearGradient>`,
    '</defs>',
  ].join('')
}

function renderPosterHeader(
  payload: AnnualReportPayload,
  lang: 'zh' | 'en',
  theme: AnnualShareTheme,
  padX: number,
  contentW: number,
): string {
  const titleText = lang === 'zh'
    ? `${payload.year} 年度报告`
    : `${payload.year} Year in Review`
  const subText = `${payload.from} — ${payload.to}${payload.isYtd ? (lang === 'zh' ? ' · 年内迄今' : ' · YTD') : ''}`
  const badgeText = truncateText(fmtTitleBadge(payload.title, lang), 28)
  const pill = renderPill(padX + contentW, 28, badgeText, {
    bg: theme.surface,
    border: theme.border,
    color: theme.textSecondary,
    font: FONT_SANS,
    fontSize: 12,
    height: 28,
    padX: 12,
    anchorRight: true,
  })
  return [
    renderDshIconGroup(padX, 24, 36, theme),
    `<text x="${padX + 46}" y="39" font-family="${FONT_SANS}" font-size="18" font-weight="700" fill="${theme.text}">${escapeXml(titleText)}</text>`,
    `<text x="${padX + 46}" y="58" font-family="${FONT_MONO}" font-size="12" fill="${theme.textMuted}">${escapeXml(subText)}</text>`,
    pill.svg,
  ].join('')
}

function renderPosterFooter(
  payload: AnnualReportPayload,
  lang: 'zh' | 'en',
  theme: AnnualShareTheme,
  width: number,
  y: number,
  padX: number,
): string {
  const left = 'dsh-token-usage · DeepSeek Shell'
  const right = lang === 'zh'
    ? `${payload.year} 年度算力纪念`
    : `${payload.year} Annual Usage Snapshot`
  return [
    `<text x="${padX}" y="${y}" font-family="${FONT_MONO}" font-size="11.5" fill="${theme.textMuted}">${escapeXml(left)}</text>`,
    `<text x="${width - padX}" y="${y}" text-anchor="end" font-family="${FONT_SANS}" font-size="11.5" fill="${theme.textMuted}">${escapeXml(right)}</text>`,
  ].join('')
}

/**
 * Render the annual report cards as a self-contained pure vector SVG string
 * according to the requested layout (`grid2x2`, `vertical`, or `single`).
 */
export function renderAnnualShareSvg(
  payload: AnnualReportPayload,
  options: RenderAnnualSvgOptions,
): RenderedAnnualSvg {
  const safePayload = payload.privacy.anonProject || payload.privacy.hideCost
    ? applyAnnualReportPrivacy(payload, payload.privacy)
    : payload
  const { layout, lang, theme } = options
  const view = currencyViewOf(safePayload)

  const compactHeader = layout !== 'single'
  const cards = [
    renderCard1Overview(safePayload, lang, theme, view, compactHeader),
    renderCard2Habits(safePayload, lang, theme, compactHeader),
    renderCard3Spend(safePayload, lang, theme, view, compactHeader),
    renderCard4Workflow(safePayload, lang, theme, compactHeader),
  ]

  let width: number
  let height: number
  let body = ''

  if (layout === 'grid2x2') {
    const padX = 28
    const gap = 24
    const topH = 92
    const footerH = 48
    width = padX * 2 + CARD_W * 2 + gap
    height = topH + CARD_H * 2 + 20 + footerH

    const positions: ReadonlyArray<readonly [number, number]> = [
      [padX, topH],
      [padX + CARD_W + gap, topH],
      [padX, topH + CARD_H + 20],
      [padX + CARD_W + gap, topH + CARD_H + 20],
    ]
    const cardsSvg = cards
      .map((card, i) => {
        const pos = positions[i]!
        return `<g transform="translate(${pos[0]}, ${pos[1]})">${card}</g>`
      })
      .join('')
    body = [
      renderPosterHeader(safePayload, lang, theme, padX, width - padX * 2),
      cardsSvg,
      renderPosterFooter(safePayload, lang, theme, width, height - 20, padX),
    ].join('')
  } else if (layout === 'vertical') {
    const padX = 40
    const gap = 20
    const topH = 92
    const footerH = 48
    width = padX * 2 + CARD_W
    height = topH + CARD_H * 4 + gap * 3 + footerH
    const cardsSvg = cards
      .map((card, i) => `<g transform="translate(${padX}, ${topH + i * (CARD_H + gap)})">${card}</g>`)
      .join('')
    body = [
      renderPosterHeader(safePayload, lang, theme, padX, CARD_W),
      cardsSvg,
      renderPosterFooter(safePayload, lang, theme, width, height - 20, padX),
    ].join('')
  } else {
    const padX = 40
    const topH = 66
    const footerH = 44
    width = padX * 2 + CARD_W
    height = topH + CARD_H + footerH
    const idx = options.cardIndex ?? 0
    const chosenCard = cards[idx] ?? cards[0]!
    const singleTitle = lang === 'zh'
      ? `dsh-token-usage · ${safePayload.year} 年度报告`
      : `dsh-token-usage · ${safePayload.year} Year in Review`
    body = [
      renderDshIconGroup(padX, 20, 28, theme),
      `<text x="${padX + 38}" y="39" font-family="${FONT_SANS}" font-size="15" font-weight="700" fill="${theme.text}">${escapeXml(singleTitle)}</text>`,
      `<text x="${width - padX}" y="39" text-anchor="end" font-family="${FONT_MONO}" font-size="11.5" fill="${theme.textMuted}">${escapeXml(`${safePayload.from} — ${safePayload.to}`)}</text>`,
      `<g transform="translate(${padX}, ${topH})">${chosenCard}</g>`,
      renderPosterFooter(safePayload, lang, theme, width, height - 18, padX),
    ].join('')
  }

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    buildSharedDefs(theme),
    `<rect x="0" y="0" width="${width}" height="${height}" fill="${theme.bg}" />`,
    body,
    '</svg>',
  ].join('')

  return { svg, width, height }
}

/**
 * Rasterize a rendered vector SVG onto an offscreen `<canvas>` at the requested
 * pixel scale (default 2x Retina) and encode as a PNG `Blob`.
 */
export async function svgToPngBlob(rendered: RenderedAnnualSvg, scale = 2): Promise<Blob> {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof Image === 'undefined') {
    throw new Error('PNG rasterization requires a browser DOM environment')
  }

  const svgBlob = new Blob([rendered.svg], { type: 'image/svg+xml;charset=utf-8' })
  const svgUrl = URL.createObjectURL(svgBlob)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.decoding = 'async'
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('Failed to load rendered SVG image'))
      el.src = svgUrl
    })

    const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 2
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(rendered.width * safeScale))
    canvas.height = Math.max(1, Math.round(rendered.height * safeScale))
    const ctx = canvas.getContext('2d')
    if (ctx === null) {
      throw new Error('2D canvas context unavailable')
    }
    ctx.scale(safeScale, safeScale)
    ctx.drawImage(img, 0, 0, rendered.width, rendered.height)

    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => {
        if (blob !== null) resolve(blob)
        else reject(new Error('Failed to encode PNG blob'))
      }, 'image/png')
    })
  } finally {
    URL.revokeObjectURL(svgUrl)
  }
}

function defaultPngFilename(payload: AnnualReportPayload, options: RenderAnnualSvgOptions): string {
  const suffix = options.layout === 'single'
    ? `card${(options.cardIndex ?? 0) + 1}`
    : options.layout
  return `dsh-token-usage-${payload.year}-${suffix}.png`
}

function triggerPngDownload(blob: Blob, filename: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    throw new Error('File download requires a browser DOM environment')
  }
  const objectUrl = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = objectUrl
  anchor.download = filename
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => {
    URL.revokeObjectURL(objectUrl)
  }, 1000)
}

/**
 * Render the annual report as a 2x Retina PNG and trigger a browser file download.
 */
export async function downloadAnnualPng(
  payload: AnnualReportPayload,
  options: RenderAnnualSvgOptions,
  filename?: string,
): Promise<void> {
  const rendered = renderAnnualShareSvg(payload, options)
  const pngBlob = await svgToPngBlob(rendered, 2)
  triggerPngDownload(pngBlob, filename ?? defaultPngFilename(payload, options))
}

/**
 * Render the annual report as a 2x Retina PNG and copy it to the system clipboard,
 * automatically falling back to file download when clipboard image write is
 * unsupported or denied.
 */
export async function copyAnnualPng(
  payload: AnnualReportPayload,
  options: RenderAnnualSvgOptions,
  filename?: string,
): Promise<'copied' | 'downloaded'> {
  const rendered = renderAnnualShareSvg(payload, options)
  const pngBlob = await svgToPngBlob(rendered, 2)

  if (
    typeof navigator !== 'undefined'
    && navigator.clipboard !== undefined
    && typeof navigator.clipboard.write === 'function'
    && typeof ClipboardItem !== 'undefined'
  ) {
    try {
      const item = new ClipboardItem({ 'image/png': pngBlob })
      await navigator.clipboard.write([item])
      return 'copied'
    } catch {
      // Fall back to file download on permission denial or unsupported MIME type.
    }
  }

  triggerPngDownload(pngBlob, filename ?? defaultPngFilename(payload, options))
  return 'downloaded'
}
