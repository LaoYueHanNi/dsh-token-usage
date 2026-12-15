/**
 * Fullscreen immersive Annual Report modal featuring a 4-card fanned deck stage
 * with pointer-drag, side-card click, and keyboard navigation, real-time privacy
 * redaction, and 2x Retina PNG / offline HTML export controls.
 *
 * @module token-usage/client/AnnualReportModal
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import {
  applyAnnualReportPrivacy,
  type AnnualExportLayout,
  type AnnualHeatmapDay,
  type AnnualReportPayload,
  type AnnualReportPrivacy,
  type AnnualTitle,
} from '../wire.ts'
import { copyAnnualPng, downloadAnnualPng, resolveAnnualShareTheme } from './annual-share-svg.ts'
import { currencyViewOf, formatCost, formatSpeed, formatTokens, formatTtft, type CurrencyView } from './format.ts'
import type { TokenUsageKey } from './locales.ts'
import { annualReportHtmlUrl } from './stats-client.ts'
import { useColorSchemeMirror } from './use-color-scheme.ts'
import { registerOverlayEscape } from './use-floating-overlay.ts'
import surfaceCss from './surface.module.css'
import css from './AnnualReportModal.module.css'

export interface AnnualReportModalProps {
  year: number
  payload: AnnualReportPayload | null
  loading: boolean
  refreshing?: boolean | undefined
  includeExcluded?: boolean | undefined
  onToggleIncludeExcluded?: (checked: boolean) => void
  error: string | null
  onRetry: () => void
  onClose: () => void
  onNotice?: (message: string) => void
  onError?: (message: string) => void
  t: TranslateNS<'token-usage'>
}

type CardIndex = 0 | 1 | 2 | 3

const DRAG_THRESHOLD_PX = 60
const CLICK_JITTER_PX = 8

const MODEL_BAR_COLORS = ['#4A65E8', '#8b5cf6', '#38bdf8', '#34d399', '#94a3b8'] as const
const BUCKET_COLORS = {
  input: '#4A65E8',
  output: '#8b5cf6',
  cacheRead: '#16a34a',
  cacheWrite: '#d97706',
} as const

const MONTH_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

const EXPORT_LAYOUTS: readonly AnnualExportLayout[] = ['grid2x2', 'vertical', 'single']

const LAYOUT_KEYS: Record<AnnualExportLayout, TokenUsageKey> = {
  grid2x2: 'annual.export.layout.grid2x2',
  vertical: 'annual.export.layout.vertical',
  single: 'annual.export.layout.single',
}

const CARD_META: ReadonlyArray<{ num: string; titleKey: TokenUsageKey }> = [
  { num: '01', titleKey: 'annual.card.01.title' },
  { num: '02', titleKey: 'annual.card.02.title' },
  { num: '03', titleKey: 'annual.card.03.title' },
  { num: '04', titleKey: 'annual.card.04.title' },
]

function pad2(value: number): string {
  return String(Math.max(0, Math.floor(value))).padStart(2, '0')
}

function fmtPercent(fraction: number): string {
  if (!Number.isFinite(fraction) || fraction <= 0) return '0%'
  const pct = Math.min(100, Math.max(0, fraction * 100))
  const fixed = pct.toFixed(1)
  return `${fixed.endsWith('.0') ? fixed.slice(0, -2) : fixed}%`
}

function fmtPercentPlain(fraction: number): string {
  if (!Number.isFinite(fraction) || fraction <= 0) return '0'
  const pct = Math.min(100, Math.max(0, fraction * 100))
  const fixed = pct.toFixed(1)
  return fixed.endsWith('.0') ? fixed.slice(0, -2) : fixed
}

function fmtMoney(amount: number, view: CurrencyView, hideCost: boolean): string {
  if (hideCost) {
    return view.symbol === '$' ? '$***' : '￥***'
  }
  const safe = Number.isFinite(amount) && amount > 0 ? amount : 0
  return formatCost(safe, view)
}

function fmtTotalDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  if (ms >= 3_600_000) return `${(ms / 3_600_000).toFixed(1)}h`
  if (ms >= 60_000) return `${Math.round(ms / 60_000)}m`
  return `${(ms / 1000).toFixed(1)}s`
}

function fmtSingleDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)}m`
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

function fmtMonthLabel(month: number, lang: 'zh' | 'en', t: TranslateNS<'token-usage'>): string {
  const m = Math.max(1, Math.min(12, Math.round(month)))
  if (lang === 'zh') {
    return t('annual.metric.monthLabel', { month: String(m) })
  }
  return MONTH_EN[m - 1] ?? `M${m}`
}

function fmtTitleBadge(title: AnnualTitle, t: TranslateNS<'token-usage'>): string {
  if (title.gettingStarted) {
    return t('annual.title.gettingStarted')
  }
  const rhythm = title.rhythmId !== undefined
    ? t(`annual.title.rhythm.${title.rhythmId}` as TokenUsageKey)
    : ''
  const compute = title.computeId !== undefined
    ? t(`annual.title.compute.${title.computeId}` as TokenUsageKey)
    : ''
  if (rhythm !== '' && compute !== '') return `${rhythm} · ${compute}`
  return rhythm || compute || t('annual.title.gettingStarted')
}

function buildHeatmapYearCells(
  year: number,
  heatmap: readonly AnnualHeatmapDay[],
): {
  leadingEmpty: number
  totalCols: number
  monthColumns: Array<{ month: number; col: number }>
  days: AnnualHeatmapDay[]
} {
  const byDay = new Map<string, AnnualHeatmapDay>()
  for (const item of heatmap) {
    byDay.set(item.day, item)
  }

  const jan1 = new Date(Date.UTC(year, 0, 1))
  const leadingEmpty = jan1.getUTCDay()
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const totalDays = isLeap ? 366 : 365

  const days: AnnualHeatmapDay[] = []
  const monthFirstCol = new Map<number, number>()
  for (let i = 0; i < totalDays; i += 1) {
    const dt = new Date(Date.UTC(year, 0, 1 + i))
    const month = dt.getUTCMonth() + 1
    const col = Math.floor((leadingEmpty + i) / 7)
    if (!monthFirstCol.has(month)) {
      monthFirstCol.set(month, col)
    }
    const key = `${dt.getUTCFullYear()}-${pad2(month)}-${pad2(dt.getUTCDate())}`
    const existing = byDay.get(key)
    days.push(existing ?? {
      day: key,
      tokens: 0,
      requests: 0,
      cost: 0,
      level: 0,
    })
  }
  const totalCols = Math.ceil((leadingEmpty + totalDays) / 7)
  const monthColumns: Array<{ month: number; col: number }> = []
  for (let m = 1; m <= 12; m += 1) {
    const col = monthFirstCol.get(m)
    if (col === undefined) continue
    if (m === 12 && col >= 51) continue
    monthColumns.push({ month: m, col })
  }
  return { leadingEmpty, totalCols, monthColumns, days }
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return target.closest('button, a, input, select, textarea, label, [role="button"], [data-interactive="true"]') !== null
}

function parseContentDispositionFilename(header: string | null): string | null {
  if (header === null || header === '') return null
  const utfMatch = /filename\*=UTF-8''([^;]+)/i.exec(header)
  if (utfMatch?.[1] !== undefined) {
    try {
      return decodeURIComponent(utfMatch[1].trim())
    } catch {
      return utfMatch[1].trim()
    }
  }
  const plainMatch = /filename="?([^";]+)"?/i.exec(header)
  return plainMatch?.[1]?.trim() ?? null
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => {
    URL.revokeObjectURL(url)
  }, 1000)
}

function fanCardStyle(offset: number, dragDx: number): {
  style: CSSProperties
  side: 'center' | 'side' | 'hidden'
} {
  if (offset === 0) {
    const shiftX = dragDx * 0.72
    const shiftY = Math.abs(dragDx) * 0.05
    const rot = dragDx * 0.028
    return {
      style: {
        transform: `translate3d(${shiftX.toFixed(1)}px, ${shiftY.toFixed(1)}px, 0) rotate(${rot.toFixed(2)}deg) scale(1)`,
        opacity: 1,
        zIndex: 20,
        pointerEvents: 'auto',
      },
      side: 'center',
    }
  }

  const dir = offset > 0 ? 1 : -1
  const abs = Math.abs(offset)

  if (abs === 1) {
    const shiftX = dragDx * 0.42
    const rot = dir * 7.5 + dragDx * 0.014
    return {
      style: {
        transform: `translate3d(calc(${dir * 58}% + ${shiftX.toFixed(1)}px), 22px, 0) rotate(${rot.toFixed(2)}deg) scale(0.9)`,
        opacity: 1,
        zIndex: 10,
        pointerEvents: 'auto',
      },
      side: 'side',
    }
  }

  if (abs === 2) {
    const shiftX = dragDx * 0.2
    const rot = dir * 14 + dragDx * 0.008
    return {
      style: {
        transform: `translate3d(calc(${dir * 98}% + ${shiftX.toFixed(1)}px), 58px, 0) rotate(${rot.toFixed(2)}deg) scale(0.82)`,
        opacity: 1,
        zIndex: 5,
        pointerEvents: 'auto',
      },
      side: 'side',
    }
  }

  return {
    style: {
      transform: `translate3d(${dir * 124}%, 88px, 0) rotate(${dir * 19}deg) scale(0.74)`,
      opacity: 0,
      zIndex: 1,
      pointerEvents: 'none',
    },
    side: 'hidden',
  }
}

// ---------------------------------------------------------------------------
// Thin-line SVG icons (zero emojis)
// ---------------------------------------------------------------------------

function DshGaugeIcon({ size = 28 }: { size?: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 36 36" fill="none" aria-hidden="true" style={{ flex: 'none' }}>
      <circle
        cx="18"
        cy="18"
        r="15"
        fill="color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent)"
        stroke="var(--dsw-alias-border-l2)"
        strokeWidth="1.4"
      />
      <path d="M10 23.2A9.5 9.5 0 1 1 26 23.2" stroke="currentColor" strokeOpacity="0.24" strokeWidth="2.2" strokeLinecap="round" />
      <path d="M10 23.2A9.5 9.5 0 0 1 25 13" stroke="light-dark(#10b981, #34d399)" strokeWidth="2.2" strokeLinecap="round" />
      <path d="M18 19.3L22.4 14.9" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
      <circle cx="18" cy="19.3" r="1.9" fill="currentColor" />
    </svg>
  )
}

function CloseIcon(): ReactNode {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  )
}

function ChevronIcon({ dir }: { dir: 'left' | 'right' }): ReactNode {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {dir === 'left' ? <path d="M9.8 3.5L5.3 8l4.5 4.5" /> : <path d="M6.2 3.5L10.7 8l-4.5 4.5" />}
    </svg>
  )
}

function ClockIcon(): ReactNode {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="6" />
      <path d="M8 4.8V8l2.2 1.4" />
    </svg>
  )
}

function SpendIcon(): ReactNode {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 11.5l3.5-3.5 2.5 2.5 5-6" />
      <path d="M10.5 4.5h3v3" />
    </svg>
  )
}

function MoonIcon(): ReactNode {
  return (
    <svg width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13 9.8A5.5 5.5 0 0 1 6.2 3a5.5 5.5 0 1 0 6.8 6.8z" />
    </svg>
  )
}

function PulseIcon(): ReactNode {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M1.5 8.5h3l2-5 3 9 2-4h3" />
    </svg>
  )
}

function SwarmIcon(): ReactNode {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="3.5" r="1.8" />
      <circle cx="3.5" cy="11.5" r="1.8" />
      <circle cx="12.5" cy="11.5" r="1.8" />
      <path d="M6.9 5L4.5 9.8M9.1 5l2.4 4.8M5.3 11.5h5.4" />
    </svg>
  )
}

function ShieldIcon(): ReactNode {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 2l5.5 2.5v3.8c0 3.2-2.3 5.3-5.5 6.2-3.2-.9-5.5-3-5.5-6.2V4.5L8 2z" />
      <path d="M8 5.5v3.2" />
      <circle cx="8" cy="10.9" r="0.7" fill="currentColor" stroke="none" />
    </svg>
  )
}

function CopyIcon(): ReactNode {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 5.5V3.8A1.3 1.3 0 0 0 9.2 2.5H3.8A1.3 1.3 0 0 0 2.5 3.8v5.4a1.3 1.3 0 0 0 1.3 1.3h1.7" />
    </svg>
  )
}

function DownloadIcon(): ReactNode {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 2.5v7.5M5 7.5L8 10.5l3-3M2.5 12.8h11" />
    </svg>
  )
}

function GlobeIcon(): ReactNode {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="5.8" />
      <path d="M2.5 8h11M8 2.2a8.5 8.5 0 0 1 0 11.6M8 2.2a8.5 8.5 0 0 0 0 11.6" />
    </svg>
  )
}

// ---------------------------------------------------------------------------
// Card components
// ---------------------------------------------------------------------------

function CardStepHeader({
  step,
  title,
  period,
}: {
  step: string
  title: string
  period: string
}): ReactNode {
  return (
    <div className={css.cardHeader}>
      <div className={css.cardHeaderLeft}>
        <DshGaugeIcon size={28} />
        <div style={{ minWidth: 0 }}>
          <div className={css.cardTitleText}>{title}</div>
          <div className={css.cardPeriod}>{period}</div>
        </div>
      </div>
      <span className={css.stepPill}>{step} / 04</span>
    </div>
  )
}

function Card01Overview({
  payload,
  lang,
  view,
  t,
}: {
  payload: AnnualReportPayload
  lang: 'zh' | 'en'
  view: CurrencyView
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const { overview, spend, workflow, privacy } = payload
  const period = `${payload.from} — ${payload.to}`
  const titleBadge = fmtTitleBadge(payload.title, t)
  const costLabel = overview.isSubscriptionOnly
    ? t('annual.metric.referenceCost')
    : t('annual.metric.billedCost')
  const costValue = fmtMoney(
    overview.isSubscriptionOnly ? overview.referenceCost : overview.billedCost,
    view,
    privacy.hideCost,
  )

  const { leadingEmpty, totalCols, monthColumns, days } = useMemo(
    () => buildHeatmapYearCells(payload.year, overview.heatmap),
    [payload.year, overview.heatmap],
  )
  const peakUsageDay = workflow.peakUsageDay?.day
  const peakSpendDay = spend.peakSpendDay?.day

  const heatLevelClasses = [css.heatLv0, css.heatLv1, css.heatLv2, css.heatLv3, css.heatLv4] as const

  const firstDay = overview.firstRecord?.day ?? '—'
  const firstModel = overview.firstRecord !== null
    ? overview.firstRecord.model
    : (lang === 'zh' ? '暂无记录' : 'No records')

  const busiestTitle = overview.busiestMonth !== null
    ? fmtMonthLabel(overview.busiestMonth.month, lang, t)
    : '—'
  const busiestSub = overview.busiestMonth !== null
    ? `${formatTokens(Math.round(overview.busiestMonth.tokens))} · ${t('annual.metric.requestsCount', {
        count: overview.busiestMonth.requests.toLocaleString('en-US'),
      })}`
    : '—'

  return (
    <>
      <div className={css.cardHeader}>
        <div className={css.cardHeaderLeft}>
          <DshGaugeIcon size={30} />
          <div style={{ minWidth: 0 }}>
            <div className={css.cardTitleText}>
              {t('annual.card.01.title')} / <span className={`${css.cardTitleMono} ${css.cardTitleYear}`}>{payload.year}</span>
            </div>
            <div className={css.cardPeriod}>{period}</div>
          </div>
        </div>
        <span className={css.personaPill}>{titleBadge}</span>
      </div>

      <div className={css.kpiGrid4}>
        <div className={css.tile}>
          <div className={css.metricLabel}>{t('annual.metric.totalTokens')}</div>
          <div className={css.metricValue}>{formatTokens(Math.round(overview.totalTokens))}</div>
        </div>
        <div className={css.tile}>
          <div className={css.metricLabel}>{t('annual.metric.requests')}</div>
          <div className={css.metricValue}>{overview.requests.toLocaleString('en-US')}</div>
        </div>
        <div className={css.tile}>
          <div className={css.metricLabel}>{costLabel}</div>
          <div
            className={`${css.metricValue} ${css.metricValueGold}`}
            aria-label={privacy.hideCost ? t('annual.metric.costHidden') : undefined}
          >
            {costValue}
          </div>
        </div>
        <div className={css.tile}>
          <div className={css.metricLabel}>{t('annual.metric.activeDays')}</div>
          <div className={`${css.metricValue} ${css.metricValueGreen}`}>
            {t('annual.metric.daysUnit', { count: String(overview.activeDays) })}
          </div>
        </div>
      </div>

      <div className={`${css.tile} ${css.heatmapCard}`}>
        <div className={css.heatmapHead}>
          <span>{t('annual.metric.heatmapTitle')}</span>
          <span className={css.heatmapStreak}>
            {t('annual.metric.longestStreak', { count: String(overview.longestStreak) })}
          </span>
        </div>

        <div
          className={css.heatmapMonths}
          style={{ gridTemplateColumns: `repeat(${totalCols}, minmax(0, 1fr))` }}
          aria-hidden="true"
        >
          {monthColumns.map(({ month, col }) => (
            <span
              key={month}
              className={css.heatmapMonthLabel}
              style={{ gridColumnStart: col + 1 }}
            >
              {lang === 'zh' ? `${month}月` : (MONTH_EN[month - 1] ?? '')}
            </span>
          ))}
        </div>

        <div className={css.heatmapGrid} role="img" aria-label={t('annual.metric.heatmapTitle')}>
          {Array.from({ length: leadingEmpty }, (_, i) => (
            <span key={`pad-${i}`} className={css.heatPad} aria-hidden="true" />
          ))}
          {days.map(cell => {
            const isUsage = peakUsageDay !== undefined && cell.day === peakUsageDay
            const isSpend = peakSpendDay !== undefined && cell.day === peakSpendDay
            const peakClass = isUsage && isSpend
              ? css.heatPeakBoth
              : isUsage
                ? css.heatPeakUsage
                : isSpend
                  ? css.heatPeakSpend
                  : ''
            const levelClass = heatLevelClasses[cell.level] ?? css.heatLv0
            const tip = cell.requests > 0
              ? `${cell.day} · ${formatTokens(Math.round(cell.tokens))} tok (${t('annual.metric.requestsCount', { count: cell.requests.toLocaleString('en-US') })})`
              : `${cell.day} · 0 tok`
            return (
              <span
                key={cell.day}
                className={`${css.heatCell} ${levelClass} ${peakClass}`}
                title={tip}
              />
            )
          })}
        </div>

        <div className={css.heatmapLegend}>
          <span className={css.legendPeakGroup}>
            <span className={css.legendItem}>
              <span className={`${css.legendSwatch} ${css.heatLv4} ${css.heatPeakUsage}`} />
              <span>{t('annual.metric.heatmapLegendUsagePeak')}</span>
            </span>
            <span className={css.legendItem}>
              <span className={`${css.legendSwatch} ${css.heatLv4} ${css.heatPeakSpend}`} />
              <span>{t('annual.metric.heatmapLegendSpendPeak')}</span>
            </span>
          </span>
          <span className={css.legendScaleGroup}>
            <span>{t('annual.metric.heatmapLegendLess')}</span>
            {heatLevelClasses.map((lvClass, idx) => (
              <span key={idx} className={`${css.legendSwatch} ${lvClass}`} />
            ))}
            <span>{t('annual.metric.heatmapLegendMore')}</span>
          </span>
        </div>
      </div>

      <div className={css.grid2}>
        <div className={css.tile}>
          <div className={css.metricLabel}>{t('annual.metric.firstRecord')}</div>
          <div className={css.metricValue}>{firstDay}</div>
          <div className={css.subLine} title={firstModel}>{firstModel}</div>
        </div>
        <div className={css.tile}>
          <div className={css.metricLabel}>{t('annual.metric.busiestMonth')}</div>
          <div className={css.metricValue}>{busiestTitle}</div>
          <div className={css.subLine}>{busiestSub}</div>
        </div>
      </div>
    </>
  )
}

function Card02Habits({
  payload,
  lang,
  t,
}: {
  payload: AnnualReportPayload
  lang: 'zh' | 'en'
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const { habits } = payload
  const period = `${payload.from} — ${payload.to}`

  const peakWindowVal = habits.peakWindow !== null
    ? `${pad2(habits.peakWindow.startHour)}:00–${pad2(habits.peakWindow.endHour)}:00`
    : '—'
  const peakWindowSub = habits.peakWindow !== null
    ? fmtPercent(habits.peakWindow.share)
    : '—'

  const weekdayVal = habits.busiestWeekday !== null
    ? t(`annual.weekday.${habits.busiestWeekday.weekday}` as TokenUsageKey)
    : '—'
  const weekdaySub = t('annual.metric.weekdayShare', { pct: fmtPercentPlain(habits.weekdayShare) })

  const latestVal = habits.latestActive !== null
    ? `${pad2(habits.latestActive.hour)}:${pad2(habits.latestActive.minute)}`
    : '—'
  const latestSub = habits.latestActive !== null
    ? habits.latestActive.day.slice(5)
    : t('annual.metric.latestActiveNone')

  const rawModels = habits.topModels.slice(0, 4)
  const shownShare = rawModels.reduce((sum, item) => sum + Math.max(0, item.share), 0)
  const remainderShare = Math.max(0, 1 - shownShare)
  const remainderCount = Math.max(0, habits.totalModels - rawModels.length)

  const segments: Array<{ label: string; share: number; color: string; tokens?: number }> = rawModels.map((m, idx) => ({
    label: m.model,
    share: Math.max(0, m.share),
    color: MODEL_BAR_COLORS[idx] ?? '#94a3b8',
    tokens: m.tokens,
  }))
  if (remainderCount > 0 && remainderShare > 0.005) {
    segments.push({
      label: t('annual.metric.otherModels'),
      share: remainderShare,
      color: MODEL_BAR_COLORS[4],
    })
  }
  const totalShare = segments.reduce((sum, s) => sum + s.share, 0)

  return (
    <>
      <CardStepHeader step="02" title={t('annual.card.02.title')} period={period} />

      {habits.hasLatency ? (
        <div className={css.boxBlue}>
          <div className={css.heroTop}>
            <span className={`${css.heroTag} ${css.metricValueBlue}`}>
              <ClockIcon />
              <span>{t('annual.metric.peakDurationDay')}</span>
            </span>
            <span className={css.heroDate}>{habits.peakDurationDay?.day ?? '—'}</span>
          </div>

          {habits.peakDurationDay !== null ? (() => {
            const parts = fmtPeakDurationParts(habits.peakDurationDay.totalMs, lang)
            const maxSingle = fmtSingleDuration(habits.peakDurationDay.maxSingleMs)
            return (
              <div className={css.heroBody}>
                <div className={css.heroNumber}>
                  {parts.num}
                  <span className={css.heroUnit}>{parts.unit}</span>
                </div>
                <div className={css.heroMetaRight}>
                  {t('annual.metric.maxSingleDuration', { duration: maxSingle })} ·{' '}
                  {t('annual.metric.requestsCount', { count: habits.peakDurationDay.requests.toLocaleString('en-US') })}
                </div>
              </div>
            )
          })() : null}

          <div className={css.latencyStatsRow}>
            <div>
              <div className={css.microLabel}>{t('annual.metric.totalDuration')}</div>
              <div className={css.microVal}>{fmtTotalDuration(habits.totalLatencyMs)}</div>
            </div>
            <div>
              <div className={css.microLabel}>{t('annual.metric.avgSpeed')}</div>
              <div className={css.microVal}>
                {habits.avgOutputTokPerSec !== null ? `${formatSpeed(habits.avgOutputTokPerSec)} tok/s` : '—'}
              </div>
            </div>
            <div>
              <div className={css.microLabel}>{t('annual.metric.avgTtft')}</div>
              <div className={css.microVal}>
                {habits.avgTtftMs !== null ? formatTtft(habits.avgTtftMs) : '—'}
              </div>
            </div>
          </div>
        </div>
      ) : null}

      <div className={css.grid3}>
        <div className={css.tile}>
          <div className={css.metricLabel}>{t('annual.metric.peakWindow')}</div>
          <div className={css.metricValue}>{peakWindowVal}</div>
          <div className={css.subLine}>{peakWindowSub}</div>
        </div>
        <div className={css.tile}>
          <div className={css.metricLabel}>{t('annual.metric.busiestWeekday')}</div>
          <div className={css.metricValue}>{weekdayVal}</div>
          <div className={css.subLine}>{weekdaySub}</div>
        </div>
        <div className={css.tile}>
          <div className={css.metricLabel}>{t('annual.metric.latestActive')}</div>
          <div className={css.metricValue}>{latestVal}</div>
          <div className={css.subLine} title={latestSub}>{latestSub}</div>
        </div>
      </div>

      <div className={css.tile}>
        <div className={css.barHead}>
          <span className={css.metricLabel}>{t('annual.metric.topModels')}</span>
          <span className={css.subLine} style={{ marginTop: 0 }}>
            {t('annual.metric.totalModels', { count: String(habits.totalModels) })}
          </span>
        </div>

        <div className={css.barTrack}>
          {totalShare > 0 ? segments.map((seg, idx) => (
            <span
              key={`${seg.label}-${idx}`}
              className={css.barSegment}
              style={{
                width: `${((seg.share / totalShare) * 100).toFixed(2)}%`,
                backgroundColor: seg.color,
              }}
              title={`${seg.label} ${fmtPercent(seg.share)}`}
            />
          )) : null}
        </div>

        <div className={css.modelLegend}>
          {segments.map((seg, idx) => (
            <div key={`${seg.label}-${idx}`} className={css.legendRow} title={seg.label}>
              <span className={css.legendNameWrap}>
                <span className={css.legendDot} style={{ backgroundColor: seg.color }} />
                <span className={css.legendName}>{seg.label}</span>
              </span>
              <span className={css.legendPct}>
                {fmtPercent(seg.share)}
                {seg.tokens !== undefined ? ` · ${formatTokens(Math.round(seg.tokens))}` : ''}
              </span>
            </div>
          ))}
        </div>
      </div>
    </>
  )
}

function Card03Spend({
  payload,
  lang,
  view,
  t,
}: {
  payload: AnnualReportPayload
  lang: 'zh' | 'en'
  view: CurrencyView
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const { spend, overview, privacy } = payload
  const period = `${payload.from} — ${payload.to}`
  const peak = spend.peakSpendDay
  const peakTitle = spend.peakSpendIsReference
    ? t('annual.metric.peakReferenceDay')
    : t('annual.metric.peakSpendDay')

  const peakCostVal = peak !== null ? fmtMoney(peak.cost, view, privacy.hideCost) : '—'
  const peakMeta = peak !== null
    ? `${t('annual.metric.requestsCount', { count: peak.requests.toLocaleString('en-US') })} · ${peak.topModel}`
    : '—'

  let spendFootnote: string
  if (overview.isSubscriptionOnly) {
    spendFootnote = `${t('annual.metric.billedCost')} ${fmtMoney(0, view, privacy.hideCost)} · ${t('annual.metric.referenceCost')} ${fmtMoney(overview.referenceCost, view, privacy.hideCost)}`
  } else if (overview.referenceCost > 0) {
    spendFootnote = `${t('annual.metric.billedCost')} ${fmtMoney(overview.billedCost, view, privacy.hideCost)} · ${t('annual.metric.referenceCost')} ${fmtMoney(overview.referenceCost, view, privacy.hideCost)}`
  } else {
    spendFootnote = `${t('annual.metric.billedCost')} ${fmtMoney(overview.billedCost, view, privacy.hideCost)}`
  }

  const hasOffPeak = spend.hasPeakRules && spend.offPeakShare !== null
  const offPeakVal = hasOffPeak ? fmtPercent(spend.offPeakShare ?? 0) : '—'
  const offPeakSub = hasOffPeak
    ? t('annual.metric.offPeakSaved', { amount: fmtMoney(spend.offPeakSavedCost, view, privacy.hideCost) })
    : t('annual.metric.offPeakNoRules')

  const b = spend.buckets
  const totalBucket = Math.max(0, b.inputTokens + b.outputTokens + b.cacheReadTokens + b.cacheWriteTokens)
  const bucketRows = [
    { key: 'input', label: t('annual.metric.bucketInput'), tokens: b.inputTokens, color: BUCKET_COLORS.input },
    { key: 'output', label: t('annual.metric.bucketOutput'), tokens: b.outputTokens, color: BUCKET_COLORS.output },
    { key: 'cacheRead', label: t('annual.metric.bucketCacheRead'), tokens: b.cacheReadTokens, color: BUCKET_COLORS.cacheRead },
    { key: 'cacheWrite', label: t('annual.metric.bucketCacheWrite'), tokens: b.cacheWriteTokens, color: BUCKET_COLORS.cacheWrite },
  ] as const

  return (
    <>
      <CardStepHeader step="03" title={t('annual.card.03.title')} period={period} />

      <div className={css.boxAmber}>
        <div className={css.heroTop}>
          <span className={css.heroTag}>
            <SpendIcon />
            <span>{peakTitle}</span>
            {peak?.sameAsOtherPeak ? (
              <span className={`${css.dualPeakBadge} ${css.dualPeakAmber}`}>
                {t('annual.metric.sameDayPeak')}
              </span>
            ) : null}
          </span>
          <span className={css.heroDate}>{peak?.day ?? '—'}</span>
        </div>

        <div className={css.heroBody}>
          <div
            className={`${css.heroNumber} ${css.metricValueGold}`}
            aria-label={privacy.hideCost ? t('annual.metric.costHidden') : undefined}
          >
            {peakCostVal}
          </div>
          <div className={css.heroMetaRight} title={peakMeta}>{peakMeta}</div>
        </div>

        <div className={css.heroFooter}>{spendFootnote}</div>
      </div>

      <div className={css.grid2}>
        <div className={css.boxGreen}>
          <div className={css.metricLabel}>{t('annual.metric.cacheHitRate')}</div>
          <div className={`${css.metricValue} ${css.metricValueGreen}`} style={{ fontSize: '21px', lineHeight: '26px', marginTop: '4px' }}>
            {fmtPercent(spend.cacheHitRate)}
          </div>
          <div className={css.subLine}>
            {t('annual.metric.cacheSaved', { amount: fmtMoney(spend.cacheSavedCost, view, privacy.hideCost) })}
          </div>
        </div>

        <div className={css.boxGreen}>
          <div className={css.metricLabel} style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
            <MoonIcon />
            <span>{t('annual.metric.offPeakShare')}</span>
          </div>
          <div
            className={css.metricValue}
            style={{
              fontSize: '21px',
              lineHeight: '26px',
              marginTop: '4px',
              color: hasOffPeak ? undefined : 'var(--dsw-alias-label-secondary)',
            }}
          >
            {offPeakVal}
          </div>
          <div className={css.subLine} title={offPeakSub}>
            {hasOffPeak && spend.offPeakSavedCost <= 0 && overview.isSubscriptionOnly
              ? (lang === 'zh' ? '全订阅错峰' : 'Off-peak')
              : offPeakSub}
          </div>
        </div>
      </div>

      <div className={css.tile}>
        <div className={css.barHead}>
          <span className={css.metricLabel}>{t('annual.metric.tokenBuckets')}</span>
          <span className={css.subLine} style={{ marginTop: 0 }}>
            {t('annual.metric.maxContext')}{' '}
            <strong style={{ color: 'var(--dsw-alias-label-primary)' }}>
              {formatTokens(Math.round(spend.maxContextTokens))}
            </strong>
          </span>
        </div>

        <div className={css.barTrack}>
          {totalBucket > 0 ? bucketRows.map(row => (
            row.tokens > 0 ? (
              <span
                key={row.key}
                className={css.barSegment}
                style={{
                  width: `${((row.tokens / totalBucket) * 100).toFixed(2)}%`,
                  backgroundColor: row.color,
                }}
                title={`${row.label} ${fmtPercent(row.tokens / totalBucket)}`}
              />
            ) : null
          )) : null}
        </div>

        <div className={css.barLegend}>
          {bucketRows.map(row => {
            const share = totalBucket > 0 ? fmtPercent(row.tokens / totalBucket) : '0%'
            return (
              <div key={row.key} className={css.legendRow}>
                <span className={css.legendNameWrap}>
                  <span className={css.legendDot} style={{ backgroundColor: row.color }} />
                  <span className={css.legendName}>{row.label}</span>
                </span>
                <span className={css.legendPct}>
                  {share} · {formatTokens(Math.round(row.tokens))}
                </span>
              </div>
            )
          })}
        </div>
      </div>
    </>
  )
}

function Card04Workflow({
  payload,
  t,
}: {
  payload: AnnualReportPayload
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const { workflow } = payload
  const period = `${payload.from} — ${payload.to}`
  const peakUsage = workflow.peakUsageDay
  const swarm = workflow.peakSwarmSession

  const peakUsageVal = peakUsage !== null ? formatTokens(Math.round(peakUsage.tokens)) : '—'
  const peakUsageRight = peakUsage !== null
    ? `${t('annual.metric.requestsCount', { count: peakUsage.requests.toLocaleString('en-US') })} · ${peakUsage.topModel}`
    : '—'

  const swarmProject = swarm !== null && swarm.project !== ''
    ? swarm.project
    : t('annual.metric.topProjectNone')

  const hasLimits = workflow.rateLimitTotal > 0 && workflow.peakRateLimitDay !== null

  const topProj = workflow.topProject
  const hasTopProj = topProj !== null && topProj.name !== ''

  return (
    <>
      <CardStepHeader step="04" title={t('annual.card.04.title')} period={period} />

      <div className={css.boxBlue}>
        <div className={css.heroTop}>
          <span className={`${css.heroTag} ${css.metricValueBlue}`}>
            <PulseIcon />
            <span>{t('annual.metric.peakUsageDay')}</span>
            {peakUsage?.sameAsOtherPeak ? (
              <span className={`${css.dualPeakBadge} ${css.dualPeakBlue}`}>
                {t('annual.metric.sameDayPeak')}
              </span>
            ) : null}
          </span>
          <span className={css.heroDate}>{peakUsage?.day ?? '—'}</span>
        </div>
        <div className={css.heroBody}>
          <div className={css.heroNumber}>{peakUsageVal}</div>
          <div className={css.heroMetaRight} title={peakUsageRight}>{peakUsageRight}</div>
        </div>
      </div>

      <div className={css.boxPurple}>
        <div className={css.heroTop}>
          <span className={`${css.heroTag} ${css.metricValuePurple}`}>
            <SwarmIcon />
            <span>{t('annual.metric.peakSwarm')}</span>
          </span>
          <span className={css.heroDate}>{swarm?.day ?? '—'}</span>
        </div>

        {swarm !== null ? (
          <div className={css.heroBody}>
            <div className={css.heroNumber} style={{ fontSize: '21px', lineHeight: '26px' }}>
              {t('annual.metric.swarmSubagents', { count: String(swarm.subagentCount) })}
            </div>
            <div className={css.heroMetaRight} title={`${formatTokens(Math.round(swarm.tokens))} · ${swarmProject}`}>
              {formatTokens(Math.round(swarm.tokens))} · {swarmProject}
            </div>
          </div>
        ) : (
          <div className={css.heroFooter} style={{ color: 'var(--dsw-alias-label-secondary)' }}>
            {t('annual.metric.swarmNone')}
          </div>
        )}

        <div className={css.swarmMicroGrid}>
          <div>
            <div className={css.microLabel}>{t('annual.metric.subagents')}</div>
            <div className={css.microVal}>
              {workflow.subagentRequests.toLocaleString('en-US')} ({fmtPercent(workflow.subagentShare)})
            </div>
          </div>
          <div>
            <div className={css.microLabel}>{t('annual.metric.compactions')}</div>
            <div className={css.microVal}>{workflow.compactionCount.toLocaleString('en-US')}</div>
          </div>
          <div>
            <div className={css.microLabel}>{t('annual.metric.webSearches')}</div>
            <div className={css.microVal}>{workflow.webSearchCount.toLocaleString('en-US')}</div>
          </div>
        </div>
      </div>

      <div className={css.grid2}>
        <div className={hasLimits ? css.boxRose : css.boxGreen}>
          <div
            className={css.heroTag}
            style={{ fontSize: '11.5px' }}
          >
            <ShieldIcon />
            <span>{t('annual.metric.peakRateLimit')}</span>
          </div>
          {hasLimits ? (
            <>
              <div className={css.metricValue} style={{ marginTop: '5px' }}>
                {workflow.peakRateLimitDay!.count.toLocaleString('en-US')}
              </div>
              <div className={css.subLine}>
                {workflow.peakRateLimitDay!.day} ·{' '}
                {t('annual.metric.rateLimitTotal', {
                  total: String(workflow.rateLimitTotal),
                })}
              </div>
            </>
          ) : (
            <>
              <div className={`${css.metricValue} ${css.metricValueGreen}`} style={{ marginTop: '5px' }}>
                0
              </div>
              <div className={`${css.subLine} ${css.metricValueGreen}`}>
                {t('annual.metric.rateLimitZero')}
              </div>
            </>
          )}
        </div>

        <div className={css.tile}>
          <div className={css.metricLabel}>{t('annual.metric.topProject')}</div>
          {hasTopProj ? (
            <>
              <div className={css.metricValue} title={topProj.name}>{topProj.name}</div>
              <div className={css.subLine}>
                {formatTokens(Math.round(topProj.tokens))} ·{' '}
                {t('annual.metric.topProjectShare', {
                  pct: fmtPercentPlain(topProj.share),
                  count: String(workflow.totalProjects),
                })}
              </div>
            </>
          ) : (
            <>
              <div className={css.metricValue}>—</div>
              <div className={css.subLine}>{t('annual.metric.topProjectNone')}</div>
            </>
          )}
        </div>
      </div>
    </>
  )
}

// ---------------------------------------------------------------------------
// Main modal component
// ---------------------------------------------------------------------------

export function AnnualReportModal({
  year,
  payload,
  loading,
  refreshing = false,
  includeExcluded = false,
  onToggleIncludeExcluded,
  error,
  onRetry,
  onClose,
  onNotice,
  onError,
  t,
}: AnnualReportModalProps): ReactNode {
  const lang: 'zh' | 'en' = t('export.lang') === 'en' ? 'en' : 'zh'

  const backdropRef = useRef<HTMLDivElement>(null)
  const modalRef = useRef<HTMLDivElement>(null)
  const backdropPressRef = useRef(false)

  const [activeIndex, setActiveIndex] = useState<CardIndex>(0)
  const [layout, setLayout] = useState<AnnualExportLayout>('grid2x2')
  const [privacy, setPrivacy] = useState<AnnualReportPrivacy>(() => ({
    anonProject: payload?.privacy.anonProject ?? false,
    hideCost: payload?.privacy.hideCost ?? false,
  }))
  const [exporting, setExporting] = useState<'copy' | 'png' | 'html' | null>(null)
  const [statusBanner, setStatusBanner] = useState<{ kind: 'notice' | 'error'; text: string } | null>(null)

  const [dragDx, setDragDx] = useState(0)
  const [dragging, setDragging] = useState(false)
  const dragStateRef = useRef<{
    active: boolean
    pointerId: number | null
    startX: number
    moved: boolean
  }>({
    active: false,
    pointerId: null,
    startX: 0,
    moved: false,
  })

  useColorSchemeMirror(backdropRef)

  // Synchronize privacy defaults once when payload first resolves if user hasn't toggled yet.
  const privacyTouchedRef = useRef(false)
  useEffect(() => {
    if (payload !== null && !privacyTouchedRef.current) {
      setPrivacy({
        anonProject: payload.privacy.anonProject,
        hideCost: payload.privacy.hideCost,
      })
    }
  }, [payload])

  const effectivePayload = useMemo(
    () => (payload !== null ? applyAnnualReportPrivacy(payload, privacy) : null),
    [payload, privacy],
  )

  const showBanner = useCallback((kind: 'notice' | 'error', text: string) => {
    setStatusBanner({ kind, text })
    if (kind === 'notice') {
      onNotice?.(text)
    } else {
      onError?.(text)
    }
  }, [onNotice, onError])

  useEffect(() => {
    if (statusBanner === null) return
    const timer = window.setTimeout(() => setStatusBanner(null), 3200)
    return () => window.clearTimeout(timer)
  }, [statusBanner])

  // Lock background document scrolling & restore focus on unmount.
  useEffect(() => {
    if (typeof document === 'undefined') return
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    modalRef.current?.focus({ preventScroll: true })
    return () => {
      document.body.style.overflow = prevOverflow
      if (opener?.isConnected) opener.focus()
    }
  }, [])

  // LIFO Escape stack registration.
  useEffect(() => {
    return registerOverlayEscape({
      panelRef: modalRef,
      onEscape: onClose,
    })
  }, [onClose])

  // Keyboard ArrowLeft / ArrowRight navigation.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      const target = event.target
      if (target instanceof HTMLElement) {
        const tag = target.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) {
          return
        }
        const activeDialog = target.closest('dialog[open]')
        if (activeDialog !== null && (modalRef.current === null || !activeDialog.contains(modalRef.current))) {
          return
        }
      }
      if (effectivePayload === null || !effectivePayload.hasData) return
      event.preventDefault()
      if (event.key === 'ArrowLeft') {
        setActiveIndex(prev => (prev > 0 ? ((prev - 1) as CardIndex) : prev))
      } else {
        setActiveIndex(prev => (prev < 3 ? ((prev + 1) as CardIndex) : prev))
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [effectivePayload])

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || effectivePayload === null || !effectivePayload.hasData) return
    if (isInteractiveTarget(event.target)) return
    dragStateRef.current = {
      active: true,
      pointerId: event.pointerId,
      startX: event.clientX,
      moved: false,
    }
    setDragDx(0)
  }

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const state = dragStateRef.current
    if (!state.active || state.pointerId !== event.pointerId) return
    const dx = event.clientX - state.startX
    if (!state.moved && Math.abs(dx) > CLICK_JITTER_PX) {
      state.moved = true
      setDragging(true)
      try {
        event.currentTarget.setPointerCapture(event.pointerId)
      } catch {
        // Ignore if pointer capture is unsupported on synthetic events.
      }
    }
    if (state.moved) {
      setDragDx(dx)
    }
  }

  const finishDrag = (event: PointerEvent<HTMLDivElement>): void => {
    const state = dragStateRef.current
    if (!state.active || state.pointerId !== event.pointerId) return
    const dx = event.clientX - state.startX
    state.active = false
    state.pointerId = null
    setDragging(false)
    setDragDx(0)

    if (dx < -DRAG_THRESHOLD_PX) {
      setActiveIndex(prev => (prev < 3 ? ((prev + 1) as CardIndex) : prev))
    } else if (dx > DRAG_THRESHOLD_PX) {
      setActiveIndex(prev => (prev > 0 ? ((prev - 1) as CardIndex) : prev))
    }
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      // Ignore release errors.
    }
  }

  const handleCardClick = (index: CardIndex): void => {
    if (dragStateRef.current.moved) {
      dragStateRef.current.moved = false
      return
    }
    if (index !== activeIndex) {
      setActiveIndex(index)
    }
  }

  const handleCopyPng = async (): Promise<void> => {
    if (effectivePayload === null || exporting !== null) return
    setExporting('copy')
    try {
      const theme = resolveAnnualShareTheme(backdropRef.current)
      const outcome = await copyAnnualPng(effectivePayload, {
        layout,
        cardIndex: activeIndex,
        lang,
        theme,
      })
      showBanner(
        'notice',
        outcome === 'copied'
          ? t('annual.export.copied')
          : t('annual.export.downloadedFallback'),
      )
    } catch {
      showBanner('error', t('annual.export.failed'))
    } finally {
      setExporting(null)
    }
  }

  const handleDownloadPng = async (): Promise<void> => {
    if (effectivePayload === null || exporting !== null) return
    setExporting('png')
    try {
      const theme = resolveAnnualShareTheme(backdropRef.current)
      await downloadAnnualPng(effectivePayload, {
        layout,
        cardIndex: activeIndex,
        lang,
        theme,
      })
      showBanner('notice', t('annual.export.downloadedPng'))
    } catch {
      showBanner('error', t('annual.export.failed'))
    } finally {
      setExporting(null)
    }
  }

  const handleDownloadHtml = async (): Promise<void> => {
    if (effectivePayload === null || exporting !== null) return
    setExporting('html')
    try {
      const theme = resolveAnnualShareTheme(backdropRef.current)
      const url = annualReportHtmlUrl({
        year: effectivePayload.year,
        lang,
        theme: theme.dark ? 'dark' : 'light',
        anonProject: privacy.anonProject,
        hideCost: privacy.hideCost,
        includeExcluded,
      })
      const response = await fetch(url)
      if (!response.ok) {
        throw new Error(`HTTP ${String(response.status)}`)
      }
      const blob = await response.blob()
      const filename =
        parseContentDispositionFilename(response.headers.get('content-disposition'))
        ?? `dsh-token-usage-${effectivePayload.year}.html`
      triggerBlobDownload(blob, filename)
      showBanner('notice', t('annual.export.downloadedHtml'))
    } catch {
      showBanner('error', t('annual.export.failed'))
    } finally {
      setExporting(null)
    }
  }

  const togglePrivacy = (key: keyof AnnualReportPrivacy, checked: boolean): void => {
    privacyTouchedRef.current = true
    setPrivacy(prev => ({ ...prev, [key]: checked }))
  }

  const view = effectivePayload !== null ? currencyViewOf(effectivePayload) : null

  const cards: ReactNode[] = effectivePayload !== null && view !== null && effectivePayload.hasData
    ? [
        <Card01Overview key="01" payload={effectivePayload} lang={lang} view={view} t={t} />,
        <Card02Habits key="02" payload={effectivePayload} lang={lang} t={t} />,
        <Card03Spend key="03" payload={effectivePayload} lang={lang} view={view} t={t} />,
        <Card04Workflow key="04" payload={effectivePayload} t={t} />,
      ]
    : []

  const modalContent = (
    <div
      ref={backdropRef}
      className={css.backdrop}
      onMouseDown={event => {
        backdropPressRef.current = event.target === backdropRef.current || event.target === modalRef.current
      }}
      onClick={event => {
        if (
          backdropPressRef.current
          && (event.target === backdropRef.current || event.target === modalRef.current)
        ) {
          onClose()
        }
      }}
    >
      <div
        ref={modalRef}
        className={css.modalShell}
        role="dialog"
        aria-modal="true"
        aria-label={t('annual.modal.title', { year: String(year) })}
        tabIndex={-1}
      >
        <header className={css.topBar}>
          <div className={css.brandGroup}>
            <DshGaugeIcon size={26} />
            <h2 className={css.topTitle}>
              {t('annual.modal.title', { year: String(year) })}
            </h2>
            {effectivePayload?.isYtd ? (
              <span className={css.ytdBadge}>
                {t('annual.modal.ytdBadge', { to: effectivePayload.to })}
              </span>
            ) : null}
          </div>

          <div className={css.topRight}>
            {statusBanner !== null ? (
              <span
                className={
                  statusBanner.kind === 'error'
                    ? `${css.statusToast} ${css.statusToastError}`
                    : css.statusToast
                }
                role="status"
              >
                {statusBanner.text}
              </span>
            ) : null}
            <button
              type="button"
              className={css.closeBtn}
              aria-label={t('annual.modal.close')}
              title={t('annual.modal.close')}
              onClick={onClose}
            >
              <CloseIcon />
            </button>
          </div>
        </header>

        <main className={css.stageArea}>
          {loading && payload === null ? (
            <div className={`${surfaceCss.surface} ${css.stateCard}`} role="status">
              <span className={css.spinner} aria-hidden="true" />
              <div className={css.stateTitle}>{t('annual.modal.loading')}</div>
            </div>
          ) : error !== null && payload === null ? (
            <div className={`${surfaceCss.surface} ${css.stateCard}`} role="alert">
              <div className={css.stateTitle}>{t('annual.modal.loadFailed')}</div>
              {error !== '' ? <div className={css.stateSub}>{error}</div> : null}
              <button type="button" className={css.retryBtn} onClick={onRetry}>
                {t('annual.modal.retry')}
              </button>
            </div>
          ) : effectivePayload !== null && !effectivePayload.hasData ? (
            <div className={`${surfaceCss.surface} ${css.stateCard}`} role="status">
              <DshGaugeIcon size={34} />
              <div className={css.stateTitle}>
                {t('annual.modal.empty', { year: String(year) })}
              </div>
            </div>
          ) : effectivePayload !== null && effectivePayload.hasData ? (
            <div
              className={dragging ? `${css.fanStage} ${css.fanStageDragging}` : css.fanStage}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={finishDrag}
              onPointerCancel={finishDrag}
            >
              {cards.map((cardContent, idx) => {
                const index = idx as CardIndex
                const offset = index - activeIndex
                const { style, side } = fanCardStyle(offset, dragging ? dragDx : 0)
                return (
                  <article
                    key={CARD_META[index]?.num ?? idx}
                    className={dragging ? `${css.fanCard} ${css.fanCardDragging}` : css.fanCard}
                    style={style}
                    data-side={side}
                    data-distance={Math.abs(offset)}
                    aria-hidden={side === 'hidden' || undefined}
                    onClick={() => handleCardClick(index)}
                  >
                    <div className={`${surfaceCss.surface} ${css.fanCardInner}`}>
                      {cardContent}
                    </div>
                  </article>
                )
              })}
            </div>
          ) : null}
        </main>

        {effectivePayload !== null && effectivePayload.hasData ? (
          <footer className={css.bottomBar}>
            <div className={css.navRow}>
              <button
                type="button"
                className={css.navArrowBtn}
                aria-label={t('annual.modal.prev')}
                title={t('annual.modal.prev')}
                disabled={activeIndex === 0}
                onClick={() => setActiveIndex(prev => (prev > 0 ? ((prev - 1) as CardIndex) : prev))}
              >
                <ChevronIcon dir="left" />
              </button>

              <div className={css.deckPills} role="tablist" aria-label={t('annual.modal.title', { year: String(year) })}>
                {CARD_META.map((meta, idx) => {
                  const index = idx as CardIndex
                  const active = index === activeIndex
                  return (
                    <button
                      key={meta.num}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      className={active ? `${css.deckPill} ${css.deckPillActive}` : css.deckPill}
                      onClick={() => setActiveIndex(index)}
                    >
                      <span className={css.deckPillNum}>{meta.num}</span>
                      <span className={css.deckPillText}>{t(meta.titleKey)}</span>
                    </button>
                  )
                })}
              </div>

              <button
                type="button"
                className={css.navArrowBtn}
                aria-label={t('annual.modal.next')}
                title={t('annual.modal.next')}
                disabled={activeIndex === 3}
                onClick={() => setActiveIndex(prev => (prev < 3 ? ((prev + 1) as CardIndex) : prev))}
              >
                <ChevronIcon dir="right" />
              </button>
            </div>

            <div className={css.cardHint}>{t('annual.modal.cardHint')}</div>

            <div className={css.toolsRow}>
              <div className={css.privacyGroup}>
                <label className={css.privacyPill}>
                  <input
                    type="checkbox"
                    className={css.privacyCheckbox}
                    checked={privacy.anonProject}
                    onChange={event => togglePrivacy('anonProject', event.target.checked)}
                  />
                  <span>{t('annual.privacy.anonProject')}</span>
                </label>
                <label className={css.privacyPill}>
                  <input
                    type="checkbox"
                    className={css.privacyCheckbox}
                    checked={privacy.hideCost}
                    onChange={event => togglePrivacy('hideCost', event.target.checked)}
                  />
                  <span>{t('annual.privacy.hideCost')}</span>
                </label>
                {onToggleIncludeExcluded !== undefined ? (
                  <label
                    className={css.privacyPill}
                    title={t('annual.privacy.includeExcludedTooltip')}
                  >
                    <input
                      type="checkbox"
                      className={css.privacyCheckbox}
                      checked={includeExcluded}
                      disabled={refreshing}
                      onChange={event => onToggleIncludeExcluded(event.target.checked)}
                    />
                    <span>{t('annual.privacy.includeExcluded')}</span>
                  </label>
                ) : null}
              </div>

              <div className={css.exportGroup}>
                <div className={css.layoutSegment} role="radiogroup" aria-label={t('annual.export.label')}>
                  {EXPORT_LAYOUTS.map(option => {
                    const active = layout === option
                    return (
                      <button
                        key={option}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        className={active ? `${css.layoutBtn} ${css.layoutBtnActive}` : css.layoutBtn}
                        onClick={() => setLayout(option)}
                      >
                        {t(LAYOUT_KEYS[option])}
                      </button>
                    )
                  })}
                </div>

                <div className={css.actionBtns}>
                  <button
                    type="button"
                    className={css.actionBtn}
                    disabled={exporting !== null}
                    onClick={() => { void handleCopyPng() }}
                  >
                    <CopyIcon />
                    <span>{exporting === 'copy' ? t('annual.export.working') : t('annual.export.copyPng')}</span>
                  </button>

                  <button
                    type="button"
                    className={css.actionBtn}
                    disabled={exporting !== null}
                    onClick={() => { void handleDownloadPng() }}
                  >
                    <DownloadIcon />
                    <span>{exporting === 'png' ? t('annual.export.working') : t('annual.export.downloadPng')}</span>
                  </button>

                  <button
                    type="button"
                    className={css.actionBtnPrimary}
                    disabled={exporting !== null}
                    onClick={() => { void handleDownloadHtml() }}
                  >
                    <GlobeIcon />
                    <span>{exporting === 'html' ? t('annual.export.working') : t('annual.export.downloadHtml')}</span>
                  </button>
                </div>
              </div>
            </div>
          </footer>
        ) : null}
      </div>
    </div>
  )

  if (typeof document !== 'undefined') {
    return createPortal(modalContent, document.body)
  }
  return modalContent
}
