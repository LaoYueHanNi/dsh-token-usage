/**
 * Self-contained standalone HTML renderer for the annual report easter egg.
 * Zero external CDN/CSS/JS/image dependencies: embeds DSH vector icons,
 * GitHub-green 365-day heatmap, DSH light/dark theme tokens, and interactive
 * fanned card-deck controls in one offline-ready HTML document.
 *
 * @module token-usage/annual-report-html
 */

import {
  applyAnnualReportPrivacy,
  DEFAULT_USD_EXCHANGE_RATE,
  type AnnualComputeTitleId,
  type AnnualHeatmapDay,
  type AnnualPeakDay,
  type AnnualReportPayload,
  type AnnualRhythmTitleId,
  type AnnualTitle,
} from './wire.ts'

/** Options controlling initial language and color theme of the exported HTML. */
export interface RenderAnnualHtmlOptions {
  lang: 'zh' | 'en'
  theme: 'light' | 'dark'
}

type Lang = RenderAnnualHtmlOptions['lang']

interface BilingualLabel {
  zh: string
  en: string
}

const RHYTHM_TITLE_LABELS = {
  'night-builder': { zh: '夜间构建者', en: 'Night Builder' },
  'early-builder': { zh: '清晨先驱者', en: 'Early Builder' },
  'weekend-builder': { zh: '周末创作者', en: 'Weekend Builder' },
  'steady-streaker': { zh: '稳健连击者', en: 'Steady Streaker' },
  'workday-core': { zh: '工作日主力', en: 'Workday Core' },
  'all-day-builder': { zh: '全天候建造者', en: 'All-Day Builder' },
} as const satisfies Record<AnnualRhythmTitleId, BilingualLabel>

const COMPUTE_TITLE_LABELS = {
  'flat-rate-pro': { zh: '订阅主力', en: 'Flat-Rate Pro' },
  'high-cache': { zh: '高缓存复用', en: 'High Cache' },
  'multi-agent': { zh: '蜂群指挥官', en: 'Multi-Agent' },
  'off-peak-pro': { zh: '闲时行家', en: 'Off-Peak Pro' },
  'multi-model': { zh: '多模型协奏', en: 'Multi-Model' },
  'deep-context': { zh: '深上下文', en: 'Deep Context' },
  'focused-stack': { zh: '专注单栈', en: 'Focused Stack' },
  'high-volume': { zh: '高吞吐量', en: 'High Volume' },
  'lean-usage': { zh: '轻量精简', en: 'Lean Usage' },
} as const satisfies Record<AnnualComputeTitleId, BilingualLabel>

const GETTING_STARTED_LABEL: BilingualLabel = {
  zh: '年度启程',
  en: 'Getting Started',
}

const EN_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const
const ZH_WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] as const
const EN_WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const
const MODEL_PALETTE = ['#4A65E8', '#8b5cf6', '#38bdf8', '#34d399', '#f59e0b', '#fb7185'] as const
const OTHER_MODEL_COLOR = '#94a3b8'

const ICONS = {
  pulse: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 8.5h3l2-5 3 9 2-4h3"/></svg>',
  spend: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 11.5l3.5-3.5 2.5 2.5 5-6"/><path d="M10.5 4.5h3v3"/></svg>',
  clock: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 4.8V8l2.2 1.4"/></svg>',
  swarm: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="3.5" r="1.8"/><circle cx="3.5" cy="11.5" r="1.8"/><circle cx="12.5" cy="11.5" r="1.8"/><path d="M6.9 5L4.5 9.8M9.1 5l2.4 4.8M5.3 11.5h5.4"/></svg>',
  shield: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2l5.5 2.5v3.8c0 3.2-2.3 5.3-5.5 6.2-3.2-.9-5.5-3-5.5-6.2V4.5L8 2z"/><path d="M8 5.5v3.2M8 10.8h.01"/></svg>',
  moon: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 9.8A5.5 5.5 0 0 1 6.2 3a5.5 5.5 0 1 0 6.8 6.8z"/></svg>',
  sun: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="3"/><path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1"/></svg>',
} as const

/** Escape text for safe interpolation inside HTML text nodes and double/single-quoted attributes. */
function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/**
 * Serialize JSON safely for embedding inside an HTML `<script>` element.
 * Escapes `<`, `>`, `&`, and Unicode line separators to prevent `</script>` breakout and XSS.
 */
function serializeJsonForScript(value: unknown): string {
  const json = JSON.stringify(value) ?? 'null'
  return json
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
}

function pick(lang: Lang, zh: string, en: string): string {
  return lang === 'zh' ? zh : en
}

function formatNumber(n: number): string {
  if (!Number.isFinite(n)) return '0'
  return Math.round(n).toLocaleString('en-US')
}

function formatTokens(n: number, lang: Lang): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1e9 && lang === 'en') return `${(n / 1e9).toFixed(2)}B`
  if (n >= 1e8 && lang === 'zh') return `${(n / 1e8).toFixed(2)} 亿`
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`
  return String(Math.round(n))
}

function formatCost(amountCny: number, payload: AnnualReportPayload): string {
  if (payload.privacy.hideCost) return '***'
  const safeAmount = Number.isFinite(amountCny) ? amountCny : 0
  if (payload.currency === 'USD') {
    const rate = Number.isFinite(payload.usdExchangeRate) && payload.usdExchangeRate > 0
      ? payload.usdExchangeRate
      : DEFAULT_USD_EXCHANGE_RATE
    return `$${(safeAmount / rate).toFixed(2)}`
  }
  return `¥${safeAmount.toFixed(2)}`
}

function formatTitle(title: AnnualTitle, lang: Lang): string {
  if (title.gettingStarted) {
    return GETTING_STARTED_LABEL[lang]
  }
  const rhythm = title.rhythmId !== undefined ? RHYTHM_TITLE_LABELS[title.rhythmId]?.[lang] : undefined
  const compute = title.computeId !== undefined ? COMPUTE_TITLE_LABELS[title.computeId]?.[lang] : undefined
  if (rhythm !== undefined && compute !== undefined) return `${rhythm} · ${compute}`
  if (rhythm !== undefined) return rhythm
  if (compute !== undefined) return compute
  return GETTING_STARTED_LABEL[lang]
}

function formatPeriod(from: string, to: string): string {
  return `${from.replaceAll('-', '.')} — ${to.replaceAll('-', '.')}`
}

function formatMonth(month: number, lang: Lang): string {
  if (lang === 'zh') return `${month} 月`
  return EN_MONTHS[month - 1] ?? `M${month}`
}

function formatWeekday(weekday: number, lang: Lang): string {
  const idx = weekday - 1
  return (lang === 'zh' ? ZH_WEEKDAYS[idx] : EN_WEEKDAYS[idx]) ?? '—'
}

function pad2(value: number): string {
  return String(Math.max(0, Math.floor(value))).padStart(2, '0')
}

function formatHourWindow(startHour: number, endHour: number): string {
  return `${pad2(startHour)}:00–${pad2(endHour)}:00`
}

function formatLatestActive(latest: { day: string; hour: number; minute: number }): string {
  const md = latest.day.length >= 10 ? latest.day.slice(5) : latest.day
  return `${md} ${pad2(latest.hour)}:${pad2(latest.minute)}`
}

function formatMaxSingleLatency(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)}m`
  return `${(ms / 1_000).toFixed(1)}s`
}

function formatTotalHours(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0.0h'
  if (ms >= 360_000) return `${(ms / 3_600_000).toFixed(1)}h`
  return `${(ms / 60_000).toFixed(1)}m`
}

function formatTtft(ms: number): string {
  const s = ms / 1000
  if (!Number.isFinite(s) || s < 0) return '0s'
  if (s < 60) return `${s.toFixed(1)}s`
  const whole = Math.round(s)
  return `${Math.floor(whole / 60)}m${whole % 60}s`
}

function formatSpeed(tokPerSec: number): string {
  const clamped = Math.max(0, Number.isFinite(tokPerSec) ? tokPerSec : 0)
  return clamped >= 10 ? clamped.toFixed(1) : clamped.toFixed(2)
}

function renderDshIcon(idSuffix: string, size: number): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 36 36" fill="none" aria-hidden="true" class="dsh-icon">
    <circle cx="18" cy="18" r="14" fill="url(#dsh_bg_${idSuffix})" />
    <path d="M10.3 23.2A9.2 9.2 0 1 1 25.7 23.2" stroke="#FFFFFF" stroke-opacity="0.34" stroke-width="2.2" stroke-linecap="round" />
    <path d="M10.3 23.2A9.2 9.2 0 0 1 24.8 13.2" stroke="url(#dsh_arc_${idSuffix})" stroke-width="2.2" stroke-linecap="round" />
    <path d="M18 19.2L22.2 15.0" stroke="#FFFFFF" stroke-width="2.2" stroke-linecap="round" />
    <circle cx="18" cy="19.2" r="1.8" fill="#FFFFFF" />
    <defs>
      <linearGradient id="dsh_bg_${idSuffix}" x1="18" y1="4" x2="18" y2="32" gradientUnits="userSpaceOnUse">
        <stop stop-color="#7AC2FF" /><stop offset="1" stop-color="#4A65E8" />
      </linearGradient>
      <linearGradient id="dsh_arc_${idSuffix}" x1="10.3" y1="23.2" x2="24.8" y2="13.2" gradientUnits="userSpaceOnUse">
        <stop stop-color="#62F2B6" /><stop offset="1" stop-color="#FFFFFF" />
      </linearGradient>
    </defs>
  </svg>`
}

function renderCardHeader(stepNum: string, title: string, period: string, idSuffix: string): string {
  return `<div class="card-header">
    <div class="card-header-left">
      ${renderDshIcon(idSuffix, 28)}
      <div class="card-header-meta">
        <div class="card-title">${escapeHtml(title)}</div>
        <div class="card-period">${escapeHtml(period)}</div>
      </div>
    </div>
    <span class="step-badge">${escapeHtml(stepNum)} / 04</span>
  </div>`
}

function weekdayOffsetSunFirst(dayStr: string): number {
  const parts = dayStr.split('-').map(Number)
  const y = parts[0]
  const m = parts[1]
  const d = parts[2]
  if (y === undefined || m === undefined || d === undefined || Number.isNaN(y) || Number.isNaN(m) || Number.isNaN(d)) {
    return 0
  }
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay()
}

function renderGithubHeatmap(
  heatmap: readonly AnnualHeatmapDay[],
  peakUsageDay: string | null,
  peakSpendDay: string | null,
  lang: Lang,
): string {
  const cell = 6.8
  const gap = 1.6
  const step = cell + gap
  const firstDay = heatmap[0]

  const rects: string[] = []
  let cols = 52

  if (firstDay === undefined) {
    for (let c = 0; c < cols; c += 1) {
      for (let r = 0; r < 7; r += 1) {
        const x = (c * step + 1).toFixed(1)
        const y = (r * step + 1).toFixed(1)
        rects.push(`<rect x="${x}" y="${y}" width="${cell}" height="${cell}" rx="1.4" fill="var(--hm-0)" />`)
      }
    }
  } else {
    const startOffset = weekdayOffsetSunFirst(firstDay.day)
    cols = Math.max(1, Math.ceil((startOffset + heatmap.length) / 7))
    for (let i = 0; i < heatmap.length; i += 1) {
      const cellDay = heatmap[i]!
      const slot = startOffset + i
      const col = Math.floor(slot / 7)
      const row = slot % 7
      const x = (col * step + 1).toFixed(1)
      const y = (row * step + 1).toFixed(1)
      const lv = Math.min(4, Math.max(0, cellDay.level))
      const isUsagePeak = peakUsageDay !== null && cellDay.day === peakUsageDay
      const isSpendPeak = peakSpendDay !== null && cellDay.day === peakSpendDay

      let strokeAttr = ''
      if (isSpendPeak) {
        strokeAttr = ' stroke="var(--hm-peak-spend)" stroke-width="1.6"'
      } else if (isUsagePeak) {
        strokeAttr = ' stroke="var(--hm-peak-token)" stroke-width="1.6"'
      }

      const tip = `${cellDay.day} · ${formatTokens(cellDay.tokens, lang)} · ${formatNumber(cellDay.requests)} ${pick(lang, '次', 'reqs')}`
      rects.push(
        `<rect x="${x}" y="${y}" width="${cell}" height="${cell}" rx="1.4" fill="var(--hm-${lv})"${strokeAttr}><title>${escapeHtml(tip)}</title></rect>`,
      )
    }
  }

  const w = (cols * step + 2).toFixed(1)
  const h = (7 * step + 2).toFixed(1)
  const aria = pick(lang, '全年 365 天活跃热力图', 'GitHub 365-day activity heatmap')
  return `<svg viewBox="0 0 ${w} ${h}" class="heatmap-svg" role="img" aria-label="${escapeHtml(aria)}">${rects.join('')}</svg>`
}

function renderDualPeakBadge(lang: Lang, toneClass: 'badge-amber' | 'badge-blue'): string {
  return `<span class="dual-badge ${toneClass}">${escapeHtml(pick(lang, '同日双峰', 'Dual Peak'))}</span>`
}

function renderCardOverview(payload: AnnualReportPayload, lang: Lang, period: string): string {
  const { overview, title, year } = payload
  const titleLabel = formatTitle(title, lang)
  const costLabel = overview.isSubscriptionOnly
    ? pick(lang, '参考价值', 'Ref Value')
    : pick(lang, '全年支出', 'Spend')
  const costValue = overview.isSubscriptionOnly
    ? formatCost(overview.referenceCost, payload)
    : formatCost(overview.billedCost, payload)

  const firstDay = overview.firstRecord !== null ? overview.firstRecord.day : '—'
  const firstModel = overview.firstRecord !== null
    ? overview.firstRecord.model
    : pick(lang, '暂无记录', 'No records')

  const busiestMonthName = overview.busiestMonth !== null
    ? formatMonth(overview.busiestMonth.month, lang)
    : '—'
  const busiestMonthSub = overview.busiestMonth !== null
    ? formatTokens(overview.busiestMonth.tokens, lang)
    : pick(lang, '暂无数据', 'No data')

  const heatmapSvg = renderGithubHeatmap(
    overview.heatmap,
    payload.workflow.peakUsageDay?.day ?? null,
    payload.spend.peakSpendDay?.day ?? null,
    lang,
  )

  return `<div class="dsh-card-face card-body">
    <div class="card-header">
      <div class="card-header-left">
        ${renderDshIcon('c1', 30)}
        <div class="card-header-meta">
          <div class="brand-heading">dsh-token-usage / <span class="tone-brand">${escapeHtml(String(year))}</span></div>
          <div class="card-period">${escapeHtml(period)}</div>
        </div>
      </div>
      <span class="title-pill">${escapeHtml(titleLabel)}</span>
    </div>

    <div class="grid-4">
      <div class="dsh-tile stat-tile">
        <div class="stat-label">${escapeHtml(pick(lang, '全年总用量', 'Tokens'))}</div>
        <div class="stat-val mono">${escapeHtml(formatTokens(overview.totalTokens, lang))}</div>
      </div>
      <div class="dsh-tile stat-tile">
        <div class="stat-label">${escapeHtml(pick(lang, '总请求数', 'Requests'))}</div>
        <div class="stat-val mono">${escapeHtml(formatNumber(overview.requests))}</div>
      </div>
      <div class="dsh-tile stat-tile">
        <div class="stat-label">${escapeHtml(costLabel)}</div>
        <div class="stat-val mono tone-cost">${escapeHtml(costValue)}</div>
      </div>
      <div class="dsh-tile stat-tile">
        <div class="stat-label">${escapeHtml(pick(lang, '活跃天数', 'Active'))}</div>
        <div class="stat-val mono tone-green">${escapeHtml(String(overview.activeDays))}d</div>
      </div>
    </div>

    <div class="dsh-tile heatmap-box">
      <div class="heatmap-head">
        <span>${escapeHtml(pick(lang, '全年活跃热力图', '365-Day Activity'))}</span>
        <span class="mono">${escapeHtml(pick(lang, '最长连续', 'Streak'))} <strong class="fg-strong">${escapeHtml(String(overview.longestStreak))}d</strong></span>
      </div>
      ${heatmapSvg}
    </div>

    <div class="grid-2">
      <div class="dsh-tile sub-tile">
        <div class="stat-label">${escapeHtml(pick(lang, '年度首条记录', 'First Request'))}</div>
        <div class="sub-val mono">${escapeHtml(firstDay)}</div>
        <div class="sub-meta mono truncate">${escapeHtml(firstModel)}</div>
      </div>
      <div class="dsh-tile sub-tile">
        <div class="stat-label">${escapeHtml(pick(lang, '最忙月份', 'Busiest Month'))}</div>
        <div class="sub-val">${escapeHtml(busiestMonthName)}</div>
        <div class="sub-meta mono">${escapeHtml(busiestMonthSub)}</div>
      </div>
    </div>
  </div>`
}

function renderLatencyBlock(payload: AnnualReportPayload, lang: Lang): string {
  const { habits } = payload
  if (!habits.hasLatency) return ''

  const peak = habits.peakDurationDay
  const peakDate = peak !== null ? peak.day : '—'

  let peakMainHtml: string
  if (peak !== null) {
    if (peak.totalMs >= 360_000) {
      peakMainHtml = `${escapeHtml((peak.totalMs / 3_600_000).toFixed(1))} <span class="unit-sm">${escapeHtml(pick(lang, '小时', 'hrs'))}</span>`
    } else {
      peakMainHtml = `${escapeHtml((peak.totalMs / 60_000).toFixed(1))} <span class="unit-sm">${escapeHtml(pick(lang, '分钟', 'mins'))}</span>`
    }
  } else {
    peakMainHtml = escapeHtml(formatTotalHours(habits.totalLatencyMs))
  }

  const maxSingleText = peak !== null
    ? `${pick(lang, '最长单次', 'Max single')} ${formatMaxSingleLatency(peak.maxSingleMs)}`
    : ''

  const metrics: string[] = [
    `${pick(lang, '全年累计生成耗时', 'Total generation time:')} <strong class="mono fg-strong">${escapeHtml(formatTotalHours(habits.totalLatencyMs))}</strong>`,
  ]
  if (habits.avgOutputTokPerSec !== null) {
    metrics.push(`${escapeHtml(formatSpeed(habits.avgOutputTokPerSec))} tok/s`)
  }
  if (habits.avgTtftMs !== null) {
    metrics.push(`${escapeHtml(pick(lang, '首字', 'TTFT'))} ${escapeHtml(formatTtft(habits.avgTtftMs))}`)
  }

  return `<div class="dsh-box-blue highlight-box">
    <div class="box-head">
      <span class="box-title tone-brand">${ICONS.clock} ${escapeHtml(pick(lang, '耗时最长日', 'Peak Duration Day'))}</span>
      <span class="mono muted">${escapeHtml(peakDate)}</span>
    </div>
    <div class="box-main-row">
      <div class="hero-num mono">${peakMainHtml}</div>
      ${maxSingleText !== '' ? `<span class="mono muted xs">${escapeHtml(maxSingleText)}</span>` : ''}
    </div>
    <div class="muted xs">${metrics.join(' · ')}</div>
  </div>`
}

interface ModelBarSegment {
  label: string
  pct: number
  color: string
}

function buildModelSegments(payload: AnnualReportPayload, lang: Lang): ModelBarSegment[] {
  const { topModels, totalModels } = payload.habits
  const segments: ModelBarSegment[] = []
  let shareSum = 0

  for (let i = 0; i < topModels.length; i += 1) {
    const row = topModels[i]!
    const clampedShare = Math.max(0, Math.min(1, row.share))
    shareSum += clampedShare
    const color = MODEL_PALETTE[i % MODEL_PALETTE.length] ?? OTHER_MODEL_COLOR
    segments.push({
      label: row.model,
      pct: Math.round(clampedShare * 1000) / 10,
      color,
    })
  }

  const remainingModels = totalModels - topModels.length
  const remainingShare = 1 - shareSum
  if (remainingModels > 0 && remainingShare > 0.005) {
    segments.push({
      label: pick(lang, `其他 ${remainingModels} 款`, `${remainingModels} others`),
      pct: Math.round(remainingShare * 1000) / 10,
      color: OTHER_MODEL_COLOR,
    })
  }

  return segments
}

function renderCardHabits(payload: AnnualReportPayload, lang: Lang, period: string): string {
  const { habits } = payload
  const latencyHtml = renderLatencyBlock(payload, lang)

  const peakWindowText = habits.peakWindow !== null
    ? formatHourWindow(habits.peakWindow.startHour, habits.peakWindow.endHour)
    : '—'

  const weekdayName = habits.busiestWeekday !== null
    ? formatWeekday(habits.busiestWeekday.weekday, lang)
    : '—'
  const weekdayPctText = `${Math.round(Math.max(0, Math.min(1, habits.weekdayShare)) * 100)}%`

  const latestText = habits.latestActive !== null
    ? formatLatestActive(habits.latestActive)
    : pick(lang, '无熬夜记录', 'None')

  const segments = buildModelSegments(payload, lang)
  const leadModel = habits.topModels[0]?.model ?? '—'

  const barHtml = segments.length > 0
    ? `<div class="stacked-bar">${segments.map(seg => `<div style="width:${seg.pct}%;background:${seg.color};"></div>`).join('')}</div>
       <div class="legend-wrap">${segments.map(seg => `<span class="legend-item mono"><span class="dot" style="background:${seg.color};"></span><span class="truncate-model">${escapeHtml(seg.label)}</span><span class="fg-strong">${escapeHtml(String(seg.pct))}%</span></span>`).join('')}</div>`
    : `<div class="stacked-bar"></div><div class="muted xs">${escapeHtml(pick(lang, '暂无模型数据', 'No model data'))}</div>`

  return `<div class="dsh-card-face card-body">
    ${renderCardHeader('02', pick(lang, '习惯与耗时', 'Habits & Duration'), period, 'c2')}
    ${latencyHtml}
    <div class="grid-3">
      <div class="dsh-tile stat-tile">
        <div class="stat-label">${escapeHtml(pick(lang, '最常用时段', 'Peak Hours'))}</div>
        <div class="mini-val mono">${escapeHtml(peakWindowText)}</div>
      </div>
      <div class="dsh-tile stat-tile">
        <div class="stat-label">${escapeHtml(pick(lang, '最活跃星期', 'Top Day'))}</div>
        <div class="mini-val">${escapeHtml(weekdayName)} <span class="mono normal muted" title="${escapeHtml(pick(lang, '工作日占比', 'Workday share'))}">${escapeHtml(weekdayPctText)}</span></div>
      </div>
      <div class="dsh-tile stat-tile">
        <div class="stat-label">${escapeHtml(pick(lang, '最晚活跃', 'Latest'))}</div>
        <div class="mini-val mono">${escapeHtml(latestText)}</div>
      </div>
    </div>

    <div class="dsh-tile breakdown-box">
      <div class="box-head">
        <span class="muted">${escapeHtml(pick(lang, '最常用模型', 'Top Models'))} (${escapeHtml(String(habits.totalModels))} ${escapeHtml(pick(lang, '款', 'models'))})</span>
        <span class="mono bold truncate-lead">${escapeHtml(leadModel)}</span>
      </div>
      ${barHtml}
    </div>
  </div>`
}

function renderPeakSpendSummary(payload: AnnualReportPayload, lang: Lang): string {
  const { overview } = payload
  if (overview.isSubscriptionOnly) {
    return pick(
      lang,
      `全年订阅实付 ${formatCost(0, payload)}，目录参考价约 ${formatCost(overview.referenceCost, payload)}`,
      `Flat-rate billed ${formatCost(0, payload)} · Catalog value ~${formatCost(overview.referenceCost, payload)}`,
    )
  }
  if (overview.referenceCost > overview.billedCost) {
    return pick(
      lang,
      `全年实付 ${formatCost(overview.billedCost, payload)}（另含订阅参考 ${formatCost(overview.referenceCost, payload)}）`,
      `Annual spend ${formatCost(overview.billedCost, payload)} (+ ref ${formatCost(overview.referenceCost, payload)})`,
    )
  }
  return pick(
    lang,
    `全年实付 ${formatCost(overview.billedCost, payload)}`,
    `Annual spend ${formatCost(overview.billedCost, payload)}`,
  )
}

function renderPeakDayMeta(peak: AnnualPeakDay | null, lang: Lang): string {
  if (peak === null) return ''
  return `${formatNumber(peak.requests)} ${pick(lang, '次', 'reqs')} · ${peak.topModel}`
}

function renderCardSpend(payload: AnnualReportPayload, lang: Lang, period: string): string {
  const { overview, spend } = payload
  const peak = spend.peakSpendDay
  const peakHeading = spend.peakSpendIsReference
    ? pick(lang, '参考价值最高日', 'Peak Value Day')
    : pick(lang, '消费最高日', 'Peak Spend Day')
  const dualBadge = peak?.sameAsOtherPeak === true ? renderDualPeakBadge(lang, 'badge-amber') : ''
  const peakAmount = peak !== null ? formatCost(peak.cost, payload) : '—'

  const cacheHitPct = `${(Math.max(0, Math.min(1, spend.cacheHitRate)) * 100).toFixed(1)}%`
  const cacheSub = overview.isSubscriptionOnly
    ? pick(lang, '高上下文复用', 'High context reuse')
    : pick(lang, `缓存节省 ${formatCost(spend.cacheSavedCost, payload)}`, `Saved ${formatCost(spend.cacheSavedCost, payload)}`)

  let offPeakVal = '—'
  let offPeakSub = pick(lang, '无峰谷时段规则', 'No peak/off-peak rules')
  if (spend.hasPeakRules && spend.offPeakShare !== null) {
    offPeakVal = `${Math.round(Math.max(0, Math.min(1, spend.offPeakShare)) * 100)}%`
    if (!overview.isSubscriptionOnly && (spend.offPeakSavedCost > 0 || payload.privacy.hideCost)) {
      offPeakSub = pick(
        lang,
        `闲时节省 ${formatCost(spend.offPeakSavedCost, payload)}`,
        `Saved ${formatCost(spend.offPeakSavedCost, payload)}`,
      )
    } else {
      offPeakSub = pick(lang, '低价时段占优', 'Off-peak friendly')
    }
  }

  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = spend.buckets
  const totalBucket = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
  const pctOf = (v: number): string => (totalBucket > 0 ? ((v / totalBucket) * 100).toFixed(1) : '0.0')
  const inPct = pctOf(inputTokens)
  const outPct = pctOf(outputTokens)
  const crPct = pctOf(cacheReadTokens)
  const cwPct = pctOf(cacheWriteTokens)

  return `<div class="dsh-card-face card-body">
    ${renderCardHeader('03', pick(lang, '费用与节省', 'Spend & Savings'), period, 'c3')}

    <div class="dsh-box-amber highlight-box">
      <div class="box-head">
        <div class="box-title-group">
          <span class="box-title tone-cost">${ICONS.spend} ${escapeHtml(peakHeading)}</span>
          ${dualBadge}
        </div>
        <span class="mono muted">${escapeHtml(peak?.day ?? '—')}</span>
      </div>
      <div class="box-main-row">
        <div class="hero-num mono tone-cost">${escapeHtml(peakAmount)}</div>
        <span class="mono muted xs truncate-lead">${escapeHtml(renderPeakDayMeta(peak, lang))}</span>
      </div>
      <div class="muted xs">${escapeHtml(renderPeakSpendSummary(payload, lang))}</div>
    </div>

    <div class="grid-2">
      <div class="dsh-box-green highlight-box">
        <div class="stat-label">${escapeHtml(pick(lang, '缓存命中率', 'Cache Hit'))}</div>
        <div class="mid-val mono tone-green">${escapeHtml(cacheHitPct)}</div>
        <div class="muted xs">${escapeHtml(cacheSub)}</div>
      </div>
      <div class="dsh-box-green highlight-box">
        <div class="stat-label inline-icon">${ICONS.moon} ${escapeHtml(pick(lang, '闲时占比', 'Off-Peak Share'))}</div>
        <div class="mid-val mono tone-green">${escapeHtml(offPeakVal)}</div>
        <div class="muted xs">${escapeHtml(offPeakSub)}</div>
      </div>
    </div>

    <div class="dsh-tile breakdown-box">
      <div class="box-head">
        <span class="muted">${escapeHtml(pick(lang, 'Token 构成', 'Token Breakdown'))}</span>
        <span class="mono muted">${escapeHtml(pick(lang, '单次最大上下文', 'Max ctx'))} <strong class="fg-strong">${escapeHtml(formatTokens(spend.maxContextTokens, lang))}</strong></span>
      </div>
      <div class="stacked-bar">
        <div style="width:${inPct}%;background:#4A65E8;"></div>
        <div style="width:${outPct}%;background:#8b5cf6;"></div>
        <div style="width:${crPct}%;background:#16a34a;"></div>
        <div style="width:${cwPct}%;background:#d97706;"></div>
      </div>
      <div class="bucket-legend mono muted">
        <span><span class="dot" style="background:#4A65E8;"></span>${escapeHtml(pick(lang, '输入', 'In'))} ${escapeHtml(inPct)}%</span>
        <span><span class="dot" style="background:#8b5cf6;"></span>${escapeHtml(pick(lang, '输出', 'Out'))} ${escapeHtml(outPct)}%</span>
        <span><span class="dot" style="background:#16a34a;"></span>${escapeHtml(pick(lang, '缓存读', 'CacheR'))} ${escapeHtml(crPct)}%</span>
        <span><span class="dot" style="background:#d97706;"></span>${escapeHtml(pick(lang, '缓存写', 'CacheW'))} ${escapeHtml(cwPct)}%</span>
      </div>
    </div>
  </div>`
}

function renderCardWorkflow(payload: AnnualReportPayload, lang: Lang, period: string): string {
  const { workflow } = payload
  const peakUsage = workflow.peakUsageDay
  const dualBadge = peakUsage?.sameAsOtherPeak === true ? renderDualPeakBadge(lang, 'badge-blue') : ''
  const usageVal = peakUsage !== null ? formatTokens(peakUsage.tokens, lang) : '—'

  const swarm = workflow.peakSwarmSession
  const swarmDate = swarm !== null ? swarm.day : '—'
  const swarmCountHtml = swarm !== null
    ? `${escapeHtml(String(swarm.subagentCount))} <span class="unit-xs">${escapeHtml(pick(lang, '个子代理', 'subagents'))}</span>`
    : `0 <span class="unit-xs">${escapeHtml(pick(lang, '个子代理', 'subagents'))}</span>`
  const swarmMeta = swarm !== null
    ? `${formatTokens(swarm.tokens, lang)}${swarm.project !== '' ? ` · ${swarm.project}` : ''}`
    : pick(lang, '暂无多子代理会话', 'No swarm sessions')

  const subagentPct = Math.round(Math.max(0, Math.min(1, workflow.subagentShare)) * 100)
  const workflowSummary = pick(
    lang,
    `子代理请求 ${formatNumber(workflow.subagentRequests)} 次（占 ${subagentPct}%）· 压缩 ${formatNumber(workflow.compactionCount)} 次 · 联网 ${formatNumber(workflow.webSearchCount)} 次`,
    `${formatNumber(workflow.subagentRequests)} subagent reqs (${subagentPct}%) · ${formatNumber(workflow.compactionCount)} compactions · ${formatNumber(workflow.webSearchCount)} web`,
  )

  const hasRateLimits = workflow.rateLimitTotal > 0 && workflow.peakRateLimitDay !== null
  const rateLimitHtml = hasRateLimits && workflow.peakRateLimitDay !== null
    ? `<div class="dsh-box-rose highlight-box">
        <div class="box-title tone-rose">${ICONS.shield} ${escapeHtml(pick(lang, '限流最多日', 'Peak Rate-Limit Day'))}</div>
        <div class="sub-val-lg mono">${escapeHtml(String(workflow.peakRateLimitDay.count))} <span class="unit-xs">${escapeHtml(pick(lang, '次', 'hits'))}</span></div>
        <div class="sub-meta mono">${escapeHtml(workflow.peakRateLimitDay.day)} · ${escapeHtml(pick(lang, `全年 ${formatNumber(workflow.rateLimitTotal)} 次`, `${formatNumber(workflow.rateLimitTotal)} total`))}</div>
      </div>`
    : `<div class="dsh-box-green highlight-box">
        <div class="box-title tone-green">${ICONS.shield} ${escapeHtml(pick(lang, '限流记录', 'Rate Limits'))}</div>
        <div class="sub-val-lg">${escapeHtml(pick(lang, '全年零限流', '0 Hits'))}</div>
        <div class="sub-meta">${escapeHtml(pick(lang, '全天候稳定响应', 'Smooth all year'))}</div>
      </div>`

  const topProj = workflow.topProject
  const topProjName = topProj !== null
    ? (topProj.name !== '' ? topProj.name : pick(lang, '未归因项目', 'Unattributed'))
    : '—'
  const topProjMeta = topProj !== null
    ? `${formatTokens(topProj.tokens, lang)} (${Math.round(Math.max(0, Math.min(1, topProj.share)) * 100)}%)`
    : pick(lang, '暂无项目归因', 'No project data')

  return `<div class="dsh-card-face card-body">
    ${renderCardHeader('04', pick(lang, '协作与峰值', 'Workflow & Peaks'), period, 'c4')}

    <div class="dsh-box-blue highlight-box">
      <div class="box-head">
        <div class="box-title-group">
          <span class="box-title tone-brand">${ICONS.pulse} ${escapeHtml(pick(lang, '用量最高日', 'Peak Usage Day'))}</span>
          ${dualBadge}
        </div>
        <span class="mono muted">${escapeHtml(peakUsage?.day ?? '—')}</span>
      </div>
      <div class="box-main-row">
        <div class="sub-val-xl mono">${escapeHtml(usageVal)}</div>
        <span class="mono muted xs truncate-lead">${escapeHtml(renderPeakDayMeta(peakUsage, lang))}</span>
      </div>
    </div>

    <div class="dsh-box-purple highlight-box">
      <div class="box-head">
        <span class="box-title tone-purple">${ICONS.swarm} ${escapeHtml(pick(lang, '最大蜂群会话', 'Peak Swarm Session'))}</span>
        <span class="mono muted">${escapeHtml(swarmDate)}</span>
      </div>
      <div class="box-main-row">
        <div class="sub-val-xl mono tone-purple">${swarmCountHtml}</div>
        <span class="mono muted xs truncate-lead">${escapeHtml(swarmMeta)}</span>
      </div>
      <div class="muted xs">${escapeHtml(workflowSummary)}</div>
    </div>

    <div class="grid-2">
      ${rateLimitHtml}
      <div class="dsh-tile sub-tile">
        <div class="stat-label">${escapeHtml(pick(lang, '年度主力项目', 'Top Project'))}</div>
        <div class="sub-val mono truncate">${escapeHtml(topProjName)}</div>
        <div class="sub-meta mono">${escapeHtml(topProjMeta)}</div>
      </div>
    </div>
  </div>`
}

const ANNUAL_REPORT_CSS = `
:root,
html[data-theme="dark"] {
  --background: #0d1117;
  --card: #161b22;
  --border: #30363d;
  --card-border: #21262d;
  --foreground: #e6edf3;
  --muted-foreground: #8b949e;
  --primary: #4A65E8;
  --primary-foreground: #ffffff;
  --accent: #21262d;
  --c-brand: #60a5fa;
  --c-cost: #f59e0b;
  --c-green: #34d399;
  --c-purple: #a78bfa;
  --c-rose: #fb7185;
  --hm-0: #161b22;
  --hm-1: #0e4429;
  --hm-2: #006d32;
  --hm-3: #26a641;
  --hm-4: #39d353;
  --hm-peak-token: #60a5fa;
  --hm-peak-spend: #fbbf24;
  --card-shadow: 0 18px 40px -14px rgba(0, 0, 0, 0.52);
}

html[data-theme="light"] {
  --background: #f6f8fa;
  --card: #ffffff;
  --border: #d0d7de;
  --card-border: #e5e7eb;
  --foreground: #1f2328;
  --muted-foreground: #57606a;
  --primary: #2563eb;
  --primary-foreground: #ffffff;
  --accent: #eef2f6;
  --c-brand: #2563eb;
  --c-cost: #b45309;
  --c-green: #16a34a;
  --c-purple: #7c3aed;
  --c-rose: #e11d48;
  --hm-0: #ebedf0;
  --hm-1: #9be9a8;
  --hm-2: #40c463;
  --hm-3: #30a14e;
  --hm-4: #216e39;
  --hm-peak-token: #2563eb;
  --hm-peak-spend: #d97706;
  --card-shadow: 0 18px 40px -14px rgba(15, 23, 42, 0.14);
}

*, *::before, *::after { box-sizing: border-box; }

body {
  margin: 0;
  padding: 0;
  min-height: 100vh;
  background: var(--background);
  color: var(--foreground);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", Roboto, sans-serif;
  -webkit-font-smoothing: antialiased;
  display: flex;
  flex-direction: column;
  justify-content: center;
}

.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
  font-variant-numeric: tabular-nums;
}

.page-shell {
  width: 100%;
  max-width: 980px;
  margin: 0 auto;
  padding: 20px 16px 28px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.topbar-brand {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
  color: var(--foreground);
}

.topbar-sub {
  font-size: 12px;
  color: var(--muted-foreground);
  font-weight: 400;
}

.theme-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 11px;
  border-radius: 9999px;
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--foreground);
  font-size: 12px;
  cursor: pointer;
  transition: background-color 0.16s ease, border-color 0.16s ease;
}
.theme-toggle:hover { background: var(--accent); }

.deck-container {
  border-radius: 16px;
  border: 1px solid var(--border);
  background: var(--card);
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.fan-stage {
  position: relative;
  width: 100%;
  height: 500px;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: clip;
  border-radius: 12px;
  border: 1px solid var(--card-border);
  background: var(--background);
  touch-action: pan-y;
  user-select: none;
}

.fan-card {
  position: absolute;
  width: min(460px, calc(100% - 28px));
  transform-origin: 50% 115%;
  transition: transform 0.42s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.36s ease, filter 0.36s ease;
  will-change: transform, opacity;
}
.fan-card.is-dragging { transition: none !important; }
.fan-card[data-side="side"] { cursor: pointer; }
.fan-card[data-side="side"]:hover { filter: brightness(1.06); }

.dsh-card-face {
  background:
    linear-gradient(180deg, color-mix(in srgb, var(--foreground) 3.2%, transparent) 0%, transparent 48%),
    var(--card);
  border: 1px solid var(--border);
  border-radius: 16px;
  box-shadow:
    var(--card-shadow),
    inset 0 1px 0 color-mix(in srgb, var(--foreground) 5%, transparent);
}

.card-body {
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 10px;
  border-bottom: 1px dashed var(--border);
}

.card-header-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.dsh-icon { flex-shrink: 0; display: block; }

.card-header-meta { min-width: 0; }

.card-title {
  font-size: 14px;
  font-weight: 700;
  letter-spacing: -0.01em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.brand-heading {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 14px;
  font-weight: 700;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.card-period {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  color: var(--muted-foreground);
  margin-top: 1px;
}

.step-badge {
  flex-shrink: 0;
  padding: 2px 8px;
  border-radius: 9999px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  border: 1px solid rgba(74, 101, 232, 0.30);
  color: var(--c-brand);
  background: rgba(74, 101, 232, 0.08);
}

.title-pill {
  flex-shrink: 0;
  padding: 2px 10px;
  border-radius: 9999px;
  font-size: 12px;
  font-weight: 500;
  border: 1px solid rgba(74, 101, 232, 0.28);
  background: rgba(74, 101, 232, 0.09);
  color: var(--c-brand);
  max-width: 190px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.grid-4 { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
.grid-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }

.dsh-tile {
  background: color-mix(in srgb, var(--foreground) 2.5%, transparent);
  border: 1px solid var(--card-border);
  border-radius: 12px;
}

.stat-tile { padding: 10px; }
.sub-tile { padding: 10px; display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.heatmap-box { padding: 11px 12px; display: flex; flex-direction: column; gap: 6px; }
.breakdown-box { padding: 12px; display: flex; flex-direction: column; gap: 8px; font-size: 12px; }

.stat-label { font-size: 12px; color: var(--muted-foreground); line-height: 1.35; }
.stat-val { font-size: 16px; font-weight: 700; margin-top: 2px; line-height: 1.25; }
.mini-val { font-size: 13px; font-weight: 700; margin-top: 3px; line-height: 1.3; }
.sub-val { font-size: 13px; font-weight: 600; line-height: 1.35; }
.sub-val-lg { font-size: 16px; font-weight: 700; line-height: 1.25; }
.sub-val-xl { font-size: 20px; font-weight: 700; line-height: 1.2; }
.mid-val { font-size: 20px; font-weight: 700; line-height: 1.25; }
.hero-num { font-size: 24px; font-weight: 700; line-height: 1.15; }
.sub-meta { font-size: 12px; color: var(--muted-foreground); line-height: 1.35; }
.normal { font-weight: 400; }
.bold { font-weight: 600; }
.xs { font-size: 12px; line-height: 1.4; }
.muted { color: var(--muted-foreground); }
.fg-strong { color: var(--foreground); }
.unit-sm { font-size: 14px; font-weight: 400; color: var(--muted-foreground); }
.unit-xs { font-size: 12px; font-weight: 400; color: var(--muted-foreground); }
.inline-icon { display: inline-flex; align-items: center; gap: 4px; }

.truncate { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.truncate-lead { max-width: 185px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.truncate-model { max-width: 130px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

.heatmap-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  color: var(--muted-foreground);
}
.heatmap-svg { width: 100%; height: auto; display: block; }

.highlight-box {
  border-radius: 12px;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.dsh-box-blue {
  background: radial-gradient(160px 70px at 12% 0%, rgba(74, 101, 232, 0.12), transparent 76%), color-mix(in srgb, var(--foreground) 2%, transparent);
  border: 1px solid rgba(74, 101, 232, 0.32);
}
.dsh-box-amber {
  background: radial-gradient(160px 70px at 12% 0%, rgba(217, 119, 6, 0.12), transparent 76%), color-mix(in srgb, var(--foreground) 2%, transparent);
  border: 1px solid rgba(217, 119, 6, 0.34);
}
.dsh-box-green {
  background: radial-gradient(160px 70px at 12% 0%, rgba(22, 163, 74, 0.11), transparent 76%), color-mix(in srgb, var(--foreground) 2%, transparent);
  border: 1px solid rgba(22, 163, 74, 0.32);
}
.dsh-box-rose {
  background: radial-gradient(160px 70px at 12% 0%, rgba(225, 29, 72, 0.10), transparent 76%), color-mix(in srgb, var(--foreground) 2%, transparent);
  border: 1px solid rgba(225, 29, 72, 0.30);
}
.dsh-box-purple {
  background: radial-gradient(160px 70px at 12% 0%, rgba(124, 58, 237, 0.11), transparent 76%), color-mix(in srgb, var(--foreground) 2%, transparent);
  border: 1px solid rgba(124, 58, 237, 0.32);
}

.box-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
}
.box-title-group { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
.box-title { display: inline-flex; align-items: center; gap: 4px; font-weight: 600; font-size: 12px; }
.box-main-row { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }

.dual-badge {
  padding: 0 6px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 500;
  line-height: 1.5;
}
.badge-amber { border: 1px solid rgba(217, 119, 6, 0.35); color: var(--c-cost); }
.badge-blue { border: 1px solid rgba(74, 101, 232, 0.35); color: var(--c-brand); }

.tone-brand { color: var(--c-brand); }
.tone-cost { color: var(--c-cost); }
.tone-green { color: var(--c-green); }
.tone-purple { color: var(--c-purple); }
.tone-rose { color: var(--c-rose); }

.stacked-bar {
  height: 8px;
  width: 100%;
  border-radius: 9999px;
  overflow: hidden;
  display: flex;
  gap: 2px;
  background: var(--background);
}

.legend-wrap {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  color: var(--muted-foreground);
}
.legend-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.bucket-legend {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 6px;
}
.bucket-legend > span {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.dot {
  width: 8px;
  height: 8px;
  border-radius: 9999px;
  display: inline-block;
  flex-shrink: 0;
}

.deck-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 2px;
  font-size: 12px;
}

.nav-btn {
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--background);
  color: var(--foreground);
  font-size: 12px;
  cursor: pointer;
  transition: background-color 0.16s ease, opacity 0.16s ease;
}
.nav-btn:hover:not(:disabled) { background: var(--accent); }
.nav-btn:disabled { opacity: 0.35; cursor: not-allowed; }

.deck-tabs {
  display: flex;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
  white-space: nowrap;
  max-width: 100%;
}

.deck-tab-btn {
  padding: 5px 11px;
  border-radius: 9999px;
  font-size: 12px;
  cursor: pointer;
  transition: background-color 0.16s ease, color 0.16s ease, border-color 0.16s ease;
  border: 1px solid var(--border);
  background: var(--background);
  color: var(--muted-foreground);
}
.deck-tab-btn:hover { color: var(--foreground); }
.deck-tab-btn.is-active {
  border-color: transparent;
  background: var(--primary);
  color: var(--primary-foreground);
  font-weight: 600;
}

.gesture-hint {
  text-align: center;
  font-size: 12px;
  color: var(--muted-foreground);
}

@media (max-width: 560px) {
  .grid-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .card-body { padding: 14px; }
  .fan-stage { height: 530px; }
  .deck-controls { justify-content: center; }
}

@media (prefers-reduced-motion: reduce) {
  .fan-card { transition: opacity 0.18s ease !important; }
}

@media print {
  .topbar-actions, .deck-controls, .gesture-hint { display: none !important; }
  .fan-stage {
    height: auto !important;
    overflow: visible !important;
    display: grid !important;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 16px;
    border: none !important;
    padding: 0;
  }
  .fan-card {
    position: static !important;
    width: 100% !important;
    transform: none !important;
    opacity: 1 !important;
  }
}
`

function renderClientScript(lang: Lang, safeDataJson: string): string {
  const lightLabel = pick(lang, '浅色模式', 'Light')
  const darkLabel = pick(lang, '深色模式', 'Dark')

  return `
  window.__ANNUAL_REPORT_DATA__ = ${safeDataJson};
  (function() {
    var stage = document.getElementById('fan-stage');
    var prevBtn = document.getElementById('btn-prev');
    var nextBtn = document.getElementById('btn-next');
    var tabBtns = Array.prototype.slice.call(document.querySelectorAll('.deck-tab-btn'));
    var cards = Array.prototype.slice.call(stage.querySelectorAll('.fan-card'));
    var themeBtn = document.getElementById('theme-toggle');
    var themeIconSun = document.getElementById('theme-icon-sun');
    var themeIconMoon = document.getElementById('theme-icon-moon');
    var themeText = document.getElementById('theme-toggle-text');

    var activeIndex = 0;
    var dragDx = 0;
    var dragging = false;
    var pointerActive = false;
    var pointerStartX = 0;
    var lastDragDx = 0;

    function fanTransform(offset, dx) {
      var dragShift = dx * 0.65;
      var dragRot = dx * 0.03;
      if (offset === 0) {
        return {
          transform: 'translate3d(' + dragShift + 'px, ' + (Math.abs(dx) * 0.06) + 'px, 0) rotate(' + dragRot + 'deg) scale(1)',
          opacity: 1,
          zIndex: 30,
          side: 'center',
          pe: 'auto'
        };
      }
      var dir = offset > 0 ? 1 : -1;
      var abs = Math.abs(offset);
      if (abs === 1) {
        return {
          transform: 'translate3d(calc(' + (dir * 54) + '% + ' + (dragShift * 0.5) + 'px), 24px, 0) rotate(' + (dir * 7.5 + dragRot * 0.4) + 'deg) scale(0.90)',
          opacity: 0.72,
          zIndex: 20,
          side: 'side',
          pe: 'auto'
        };
      }
      if (abs === 2) {
        return {
          transform: 'translate3d(calc(' + (dir * 92) + '% + ' + (dragShift * 0.25) + 'px), 62px, 0) rotate(' + (dir * 14.5) + 'deg) scale(0.80)',
          opacity: 0.36,
          zIndex: 10,
          side: 'side',
          pe: 'auto'
        };
      }
      return {
        transform: 'translate3d(' + (dir * 120) + '%, 96px, 0) rotate(' + (dir * 20) + 'deg) scale(0.72)',
        opacity: 0,
        zIndex: 1,
        side: 'hidden',
        pe: 'none'
      };
    }

    function updatePositions() {
      var dx = dragging ? dragDx : 0;
      for (var i = 0; i < cards.length; i++) {
        var el = cards[i];
        var pos = fanTransform(i - activeIndex, dx);
        el.style.transform = pos.transform;
        el.style.opacity = String(pos.opacity);
        el.style.zIndex = String(pos.zIndex);
        el.style.pointerEvents = pos.pe;
        el.setAttribute('data-side', pos.side);
        el.classList.toggle('is-dragging', dragging);
      }
      prevBtn.disabled = activeIndex === 0;
      nextBtn.disabled = activeIndex === cards.length - 1;
      for (var j = 0; j < tabBtns.length; j++) {
        tabBtns[j].classList.toggle('is-active', j === activeIndex);
      }
    }

    function syncThemeUi() {
      var theme = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
      if (themeIconSun && themeIconMoon && themeText) {
        themeIconSun.style.display = theme === 'dark' ? 'inline-flex' : 'none';
        themeIconMoon.style.display = theme === 'light' ? 'inline-flex' : 'none';
        themeText.textContent = theme === 'dark' ? ${JSON.stringify(lightLabel)} : ${JSON.stringify(darkLabel)};
      }
    }

    cards.forEach(function(el, idx) {
      el.addEventListener('click', function() {
        if (idx !== activeIndex && Math.abs(lastDragDx) < 8) {
          activeIndex = idx;
          updatePositions();
        }
      });
    });

    tabBtns.forEach(function(btn, idx) {
      btn.addEventListener('click', function() {
        activeIndex = idx;
        updatePositions();
      });
    });

    prevBtn.addEventListener('click', function() {
      if (activeIndex > 0) {
        activeIndex--;
        updatePositions();
      }
    });

    nextBtn.addEventListener('click', function() {
      if (activeIndex < cards.length - 1) {
        activeIndex++;
        updatePositions();
      }
    });

    stage.addEventListener('pointerdown', function(e) {
      if (e.button !== 0) return;
      pointerActive = true;
      pointerStartX = e.clientX;
      dragging = true;
      dragDx = 0;
      lastDragDx = 0;
    });

    window.addEventListener('pointermove', function(e) {
      if (!pointerActive) return;
      dragDx = e.clientX - pointerStartX;
      lastDragDx = dragDx;
      updatePositions();
    });

    function finishDrag() {
      if (!pointerActive) return;
      pointerActive = false;
      var dx = dragDx;
      dragging = false;
      dragDx = 0;
      if (dx < -48 && activeIndex < cards.length - 1) activeIndex++;
      else if (dx > 48 && activeIndex > 0) activeIndex--;
      updatePositions();
      setTimeout(function() { lastDragDx = 0; }, 0);
    }

    window.addEventListener('pointerup', finishDrag);
    window.addEventListener('pointercancel', finishDrag);

    window.addEventListener('keydown', function(e) {
      if (e.key === 'ArrowRight' && activeIndex < cards.length - 1) {
        activeIndex++;
        updatePositions();
      } else if (e.key === 'ArrowLeft' && activeIndex > 0) {
        activeIndex--;
        updatePositions();
      }
    });

    if (themeBtn) {
      themeBtn.addEventListener('click', function() {
        var cur = document.documentElement.getAttribute('data-theme');
        document.documentElement.setAttribute('data-theme', cur === 'light' ? 'dark' : 'light');
        syncThemeUi();
      });
    }

    syncThemeUi();
    updatePositions();
  })();
  `
}

/**
 * Render an offline, zero-dependency, XSS-safe standalone HTML annual report
 * featuring the 4 fanned interactive cards and GitHub-green activity heatmap.
 */
export function renderAnnualReportHtml(
  rawPayload: AnnualReportPayload,
  options: RenderAnnualHtmlOptions,
): string {
  const payload = applyAnnualReportPrivacy(rawPayload, rawPayload.privacy)
  const lang: Lang = options.lang === 'en' ? 'en' : 'zh'
  const theme: 'light' | 'dark' = options.theme === 'light' ? 'light' : 'dark'
  const htmlLang = lang === 'zh' ? 'zh-CN' : 'en'
  const period = formatPeriod(payload.from, payload.to)

  const cards = [
    {
      tab: pick(lang, '01 年度总览', '01 Overview'),
      html: renderCardOverview(payload, lang, period),
      initStyle: 'transform:translate3d(0,0,0) scale(1);opacity:1;z-index:30;',
      side: 'center',
    },
    {
      tab: pick(lang, '02 习惯与耗时', '02 Habits'),
      html: renderCardHabits(payload, lang, period),
      initStyle: 'transform:translate3d(54%,24px,0) rotate(7.5deg) scale(0.90);opacity:0.72;z-index:20;',
      side: 'side',
    },
    {
      tab: pick(lang, '03 费用与节省', '03 Spend'),
      html: renderCardSpend(payload, lang, period),
      initStyle: 'transform:translate3d(92%,62px,0) rotate(14.5deg) scale(0.80);opacity:0.36;z-index:10;',
      side: 'side',
    },
    {
      tab: pick(lang, '04 协作与峰值', '04 Workflow'),
      html: renderCardWorkflow(payload, lang, period),
      initStyle: 'transform:translate3d(120%,96px,0) rotate(20deg) scale(0.72);opacity:0;z-index:1;pointer-events:none;',
      side: 'hidden',
    },
  ]

  const docTitle = pick(
    lang,
    `dsh-token-usage ${payload.year} 年度报告`,
    `dsh-token-usage ${payload.year} Year in Review`,
  )
  const topbarSub = pick(
    lang,
    `${payload.year} 年度报告`,
    `${payload.year} Year in Review`,
  )
  const prevLabel = pick(lang, '上一张', 'Prev')
  const nextLabel = pick(lang, '下一张', 'Next')
  const hintLabel = pick(
    lang,
    '支持点击左右露出的牌面、鼠标/触屏左右滑动、或键盘 ← → 切牌',
    'Click side cards, swipe left/right, or press ← → keys to fan through cards',
  )

  const cardsMarkup = cards.map((c, idx) =>
    `<div class="fan-card" data-idx="${idx}" data-side="${c.side}" style="${c.initStyle}">${c.html}</div>`,
  ).join('')

  const tabsMarkup = cards.map((c, idx) =>
    `<button type="button" class="deck-tab-btn${idx === 0 ? ' is-active' : ''}" data-idx="${idx}">${escapeHtml(c.tab)}</button>`,
  ).join('')

  const safeDataJson = serializeJsonForScript({
    lang,
    theme,
    payload,
  })

  return `<!DOCTYPE html>
<html lang="${htmlLang}" data-theme="${theme}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(docTitle)}</title>
  <style>${ANNUAL_REPORT_CSS}</style>
</head>
<body>
  <main class="page-shell">
    <header class="topbar">
      <div class="topbar-brand">
        ${renderDshIcon('top', 24)}
        <span>dsh-token-usage</span>
        <span class="topbar-sub">· ${escapeHtml(topbarSub)}</span>
      </div>
      <div class="topbar-actions">
        <button id="theme-toggle" type="button" class="theme-toggle" aria-label="Toggle color theme">
          <span id="theme-icon-sun" style="display:none;">${ICONS.sun}</span>
          <span id="theme-icon-moon" style="display:none;">${ICONS.moon}</span>
          <span id="theme-toggle-text"></span>
        </button>
      </div>
    </header>

    <section class="deck-container">
      <div id="fan-stage" class="fan-stage">${cardsMarkup}</div>

      <div class="deck-controls">
        <button id="btn-prev" type="button" class="nav-btn" disabled>← ${escapeHtml(prevLabel)}</button>
        <div id="deck-tabs" class="deck-tabs">${tabsMarkup}</div>
        <button id="btn-next" type="button" class="nav-btn">${escapeHtml(nextLabel)} →</button>
      </div>

      <div class="gesture-hint">${escapeHtml(hintLabel)}</div>
    </section>
  </main>

  <script>${renderClientScript(lang, safeDataJson)}</script>
</body>
</html>
`
}
