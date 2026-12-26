/**
 * Resident left-sidebar mini summary card (browser half): registered into
 * `sidebar.footer.action` while `sidebarSummaryEnabled` is on. Renders a
 * restrained two-row summary when the sidebar is expanded (`wide === true`)
 * and degrades cleanly to a 36×36 status-ring icon on the 56px collapsed rail
 * (`wide === false`). Clicking opens the Token Usage main panel; hovering
 * reuses the shared `HoverHint` to show today's cache hit rate, next peak
 * transition countdown, budget progress, and top providers.
 *
 * @module token-usage/client/SidebarSummaryCard
 */

import { useSyncExternalStore, type ReactNode } from 'react'
import { IconGaugeOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: pulls the `sidebar.footer.action` SlotMap key.
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import {
  formatUtcOffset,
  localDayKey,
  localWeekday,
  peakScheduleStatus,
  SLOT_TZ_OFFSET_HOURS,
  slotTzOffsetHours,
  type BudgetLevel,
  type PeakScheduleStatus,
  type PeakScheduleTransition,
  type SidebarSummaryPayload,
} from '../wire.ts'
import { formatPeakCountdown } from './CostPill.tsx'
import { totalTokens } from './day.ts'
import { costCardDisplay } from './ExcludedCostText.tsx'
import {
  currencyViewOf,
  formatBudgetPair,
  formatCost,
  formatTokens,
  hitRateDisplay,
  localizedProviderLabel,
} from './format.ts'
import { HoverHint, type HoverHintTone } from './HoverHint.tsx'
import { costsAvailable } from './PricingStatus.tsx'
import type { SidebarSummaryController } from './sidebar-summary-controller.ts'
import css from './SidebarSummaryCard.module.css'

export type SidebarSummarySignalTone = 'exceeded' | 'warn' | 'peak' | 'offpeak' | 'none'

export interface SidebarSummarySignal {
  readonly tone: SidebarSummarySignalTone
  readonly shortLabel: string
  readonly hintTone: HoverHintTone
}

type WeekdayKey =
  | 'pricing.weekday.1' | 'pricing.weekday.2' | 'pricing.weekday.3'
  | 'pricing.weekday.4' | 'pricing.weekday.5' | 'pricing.weekday.6' | 'pricing.weekday.7'

const WEEKDAY_KEYS: readonly WeekdayKey[] = [
  'pricing.weekday.1',
  'pricing.weekday.2',
  'pricing.weekday.3',
  'pricing.weekday.4',
  'pricing.weekday.5',
  'pricing.weekday.6',
  'pricing.weekday.7',
]

function formatSlotMinute(minute: number): string {
  const h = Math.floor(minute / 60)
  const m = minute % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

function formatTransitionClock(
  transition: PeakScheduleTransition,
  nowMs: number,
  t: TranslateNS<'token-usage'>,
  tzOffsetHours: number,
): string {
  const clock = formatSlotMinute(transition.minuteOfDay)
  const tzSuffix = tzOffsetHours !== SLOT_TZ_OFFSET_HOURS ? ` (${formatUtcOffset(tzOffsetHours)})` : ''
  if (transition.deltaMs >= 6 * 86_400_000) {
    const md = localDayKey(Math.floor(transition.atMs / 1000), tzOffsetHours).slice(5)
    return `${md} ${clock}${tzSuffix}`
  }
  const todayWeekday = localWeekday(Math.floor(nowMs / 1000), tzOffsetHours)
  if (transition.weekday !== todayWeekday || transition.deltaMs >= 20 * 3_600_000) {
    const dayKey = WEEKDAY_KEYS[transition.weekday - 1]
    if (dayKey !== undefined) return `${t(dayKey)} ${clock}${tzSuffix}`
  }
  return `${clock}${tzSuffix}`
}

function formatPeakNextText(
  next: PeakScheduleTransition,
  nowMs: number,
  tzOffsetHours: number,
  t: TranslateNS<'token-usage'>,
): string {
  const time = formatTransitionClock(next, nowMs, t, tzOffsetHours)
  const transHead = next.toPeak ? t('panel.peak.toPeak', { time }) : t('panel.peak.toOffPeak', { time })
  if (next.deltaMs < 24 * 3_600_000) {
    return `${transHead} · ${t('panel.peak.remaining', { duration: formatPeakCountdown(next.deltaMs) })}`
  }
  return transHead
}

function formatSharePct(part: number, whole: number): string {
  if (whole <= 0 || part <= 0) return '0%'
  const pct = (part / whole) * 100
  if (pct < 1) return `${pct.toFixed(1)}%`
  return `${Math.round(pct)}%`
}

function resolveBudgetAlertLevel(
  data: SidebarSummaryPayload | null,
  selectedProvider: string | undefined,
): BudgetLevel | null {
  const budget = data?.budget
  if (budget === undefined) return null
  const providerItem = selectedProvider !== undefined
    ? budget.providers?.find(item => item.provider === selectedProvider)
    : undefined
  if (budget.overall === 'exceeded' || providerItem?.overall === 'exceeded') return 'exceeded'
  if (budget.overall === 'warn' || providerItem?.overall === 'warn') return 'warn'
  return budget.overall
}

/**
 * Resolve the single visual status slot using strict urgency precedence:
 * `budget exceeded > budget warn > peak > off-peak > none`.
 */
export function resolveSidebarSummarySignal(
  data: SidebarSummaryPayload | null,
  peakStatus: PeakScheduleStatus | undefined,
  selectedProvider: string | undefined,
  t: TranslateNS<'token-usage'>,
): SidebarSummarySignal {
  const budgetLevel = resolveBudgetAlertLevel(data, selectedProvider)
  if (budgetLevel === 'exceeded') {
    return { tone: 'exceeded', shortLabel: t('sidebarSummary.status.exceeded'), hintTone: 'error' }
  }
  if (budgetLevel === 'warn') {
    return { tone: 'warn', shortLabel: t('sidebarSummary.status.warn'), hintTone: 'amber' }
  }
  if (peakStatus !== undefined) {
    return peakStatus.isPeak
      ? { tone: 'peak', shortLabel: t('sidebarSummary.status.peak'), hintTone: 'amber' }
      : { tone: 'offpeak', shortLabel: t('sidebarSummary.status.offPeak'), hintTone: 'neutral' }
  }
  return { tone: 'none', shortLabel: '', hintTone: 'neutral' }
}

function toneClassOf(tone: SidebarSummarySignalTone): string {
  switch (tone) {
    case 'exceeded': return css.toneExceeded!
    case 'warn': return css.toneWarn!
    case 'peak': return css.tonePeak!
    case 'offpeak': return css.toneOffPeak!
    case 'none': return css.toneNone!
  }
}

export type SidebarSummaryCardProps =
  PropsRuntime<'sidebar.footer.action'>
  & PropsLocale<'token-usage'>
  & {
    controller: SidebarSummaryController
    openPanel: () => void
    isPanelActive?: (() => boolean) | undefined
    subscribePanelActive?: ((listener: () => void) => () => void) | undefined
  }

const NOOP_SUBSCRIBE = (): (() => void) => () => {}

/**
 * Render the dual-state resident left-sidebar mini summary card.
 */
export function SidebarSummaryCard({
  wide,
  controller,
  openPanel,
  isPanelActive,
  subscribePanelActive,
  t,
}: SidebarSummaryCardProps): ReactNode {
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)
  const active = useSyncExternalStore(
    subscribePanelActive ?? NOOP_SUBSCRIBE,
    isPanelActive ?? (() => false),
    () => false,
  )

  const data = snap.data
  const nowMs = snap.clockMs
  const peakSchedule = data?.peakSchedule
  const peakTz = peakSchedule !== undefined
    ? (peakSchedule.tzOffsetHours ?? slotTzOffsetHours(peakSchedule.slots[0], SLOT_TZ_OFFSET_HOURS))
    : SLOT_TZ_OFFSET_HOURS
  const peakStatus = data !== null && peakSchedule !== undefined && costsAvailable(data.costState)
    ? peakScheduleStatus(peakSchedule, nowMs)
    : undefined

  const signal = resolveSidebarSummarySignal(data, peakStatus, snap.selectedProvider, t)
  const toneClass = toneClassOf(signal.tone)

  const view = currencyViewOf(data ?? { currency: 'CNY', usdExchangeRate: 1 })
  const costDisplay = data !== null
    ? costCardDisplay({
      totalCost: data.totalCost,
      excludedCost: data.excludedCost,
      excludedProviderCount: data.excludedProviderCount,
      costState: data.costState,
      view,
    })
    : { value: '—', valueMuted: true }
  // 按钮内与 aria-label 仅用纯文本：costDisplay.value 可能是 HoverHint/Fragment，
  // 插值会变成 [object Object]，且 <button> 内不应嵌套可聚焦的 HoverHint。
  const costPlainText = data !== null && costsAvailable(data.costState)
    ? formatCost(data.totalCost, view)
    : '—'

  const tokensCount = data !== null ? totalTokens(data.total) : 0
  const tokensText = data !== null ? formatTokens(tokensCount) : '—'

  const dailyBudget = data?.budget?.periods.find(item => item.period === 'daily')
  const monthlyBudget = data?.budget?.periods.find(item => item.period === 'monthly')
  const showDailyBar = dailyBudget !== undefined && dailyBudget.ratio !== null
  const dailyPct = dailyBudget !== undefined && dailyBudget.ratio !== null
    ? Math.round(dailyBudget.ratio * 100)
    : null
  const dailyBarWidth = dailyBudget !== undefined && dailyBudget.ratio !== null
    ? (dailyBudget.ratio > 0 ? Math.max(2, Math.min(100, dailyBudget.ratio * 100)) : 0)
    : 0
  const dailyBarHasFill = dailyBudget !== undefined && dailyBudget.ratio !== null && dailyBudget.ratio > 0
  const barToneClass = dailyBudget?.level === 'exceeded'
    ? css.toneExceeded!
    : dailyBudget?.level === 'warn'
      ? css.toneWarn!
      : css.toneOffPeak!

  const activeBudget = dailyBudget ?? monthlyBudget
  const activeBudgetLabel = dailyBudget !== undefined
    ? t('sidebarSummary.popover.dailyBudget')
    : t('sidebarSummary.popover.monthlyBudget')
  const activeBudgetToneClass = activeBudget?.level === 'exceeded'
    ? css.toneExceeded!
    : activeBudget?.level === 'warn'
      ? css.toneWarn!
      : css.toneOffPeak!

  const hitRate = data !== null && data.total.requests > 0 ? hitRateDisplay(data.total) : null
  const hitRateRatio = data !== null && (data.total.inputTokens + data.total.cacheReadTokens) > 0
    ? data.total.cacheReadTokens / (data.total.inputTokens + data.total.cacheReadTokens)
    : 0
  const hitRateText = hitRate !== null ? hitRate.text : '—'

  // Token composition breakdown (cache = cacheRead + cacheWrite, input, output).
  const cacheTokens = data !== null ? data.total.cacheReadTokens + data.total.cacheWriteTokens : 0
  const inputTokens = data !== null ? data.total.inputTokens : 0
  const outputTokens = data !== null ? data.total.outputTokens : 0
  const compositionTotal = cacheTokens + inputTokens + outputTokens

  const topProvider = data !== null && data.topProviders.length > 0 ? data.topProviders[0] : undefined
  const topProviderLabel = topProvider !== undefined
    ? localizedProviderLabel(topProvider.provider, topProvider.displayName, t)
    : undefined
  const topProviderUseCost = topProvider !== undefined
    && topProvider.excluded !== true
    && data !== null
    && costsAvailable(data.costState)
  const topProviderMetric = topProvider !== undefined
    ? (topProviderUseCost ? formatCost(topProvider.cost, view) : formatTokens(topProvider.tokens))
    : undefined
  const topProviderShare = topProvider !== undefined && data !== null
    ? (data.totalProviderCount <= 1
      ? 100
      : topProviderUseCost && data.totalCost > 0
        ? Math.max(4, Math.min(100, (topProvider.cost / data.totalCost) * 100))
        : tokensCount > 0
          ? Math.max(4, Math.min(100, (topProvider.tokens / tokensCount) * 100))
          : 100)
    : 0

  const popoverContent: ReactNode = data === null
    ? (
      <div className={css.popoverFallback}>
        <div className={css.popoverTitle}>{t('sidebarSummary.popover.fallbackTitle')}</div>
        <div className={css.popoverFallbackSub}>{t('sidebarSummary.popover.clickAction')}</div>
      </div>
    )
    : (
      <div className={css.popoverCard} data-sidebar-summary-popover data-popover-mode={wide ? 'wide' : 'rail'}>
        {/* Header: title + request count + peak/off-peak status pill */}
        <div className={css.popoverHeader}>
          <div className={css.popoverTitleGroup}>
            <span className={css.popoverTitle}>{t('sidebarSummary.popover.title')}</span>
            <span className={css.popoverReqs}>
              {t('sidebarSummary.popover.requests', { count: String(data.total.requests) })}
            </span>
          </div>
          {peakStatus !== undefined && (
            <span
              className={css.popoverPeakBadge}
              data-peak={peakStatus.isPeak ? 'peak' : 'offpeak'}
            >
              <span className={css.popoverPeakDot} aria-hidden="true" />
              <span>
                {t(peakStatus.isPeak ? 'sidebarSummary.popover.peakBadge' : 'sidebarSummary.popover.offPeakBadge')}
                {peakStatus.isPeak && peakStatus.multiplier !== undefined ? ` ×${peakStatus.multiplier}` : ''}
              </span>
            </span>
          )}
        </div>

        {/* 3-column KPI strip */}
        <div className={css.popoverKpiGrid}>
          <div className={css.popoverKpiBox}>
            <span className={css.popoverKpiLabel}>{t('sidebarSummary.popover.cost')}</span>
            <span className={costDisplay.valueMuted ? `${css.popoverKpiValue} ${css.costMuted}` : css.popoverKpiValue}>
              {costDisplay.value}
            </span>
          </div>
          <div className={css.popoverKpiBox}>
            <span className={css.popoverKpiLabel}>{t('sidebarSummary.popover.tokens')}</span>
            <span className={css.popoverKpiValue}>{tokensText}</span>
          </div>
          <div className={css.popoverKpiBox}>
            <span className={css.popoverKpiLabel}>{t('sidebarSummary.popover.hitRate')}</span>
            <span
              className={css.popoverKpiValue}
              data-hit-high={hitRate !== null && hitRateRatio >= 0.7 ? 'true' : undefined}
            >
              {hitRateText}
            </span>
          </div>
        </div>

        {/* Multi-segment token composition bar (cache / input / output) */}
        {compositionTotal > 0 && (
          <div className={css.popoverComposition} data-sidebar-summary-composition>
            <div className={css.compositionTrack} aria-hidden="true">
              {cacheTokens > 0 && (
                <span
                  className={`${css.compositionSeg} ${css.compositionCache}`}
                  style={{ width: `${String((cacheTokens / compositionTotal) * 100)}%` }}
                />
              )}
              {inputTokens > 0 && (
                <span
                  className={`${css.compositionSeg} ${css.compositionInput}`}
                  style={{ width: `${String((inputTokens / compositionTotal) * 100)}%` }}
                />
              )}
              {outputTokens > 0 && (
                <span
                  className={`${css.compositionSeg} ${css.compositionOutput}`}
                  style={{ width: `${String((outputTokens / compositionTotal) * 100)}%` }}
                />
              )}
            </div>
            <div className={css.compositionLegend}>
              <span className={css.compositionItem}>
                <span className={`${css.compositionDot} ${css.compositionCache}`} aria-hidden="true" />
                <span>{t('sidebarSummary.popover.cache')}</span>
                <span className={css.compositionPct}>{formatSharePct(cacheTokens, compositionTotal)}</span>
              </span>
              <span className={css.compositionItem}>
                <span className={`${css.compositionDot} ${css.compositionInput}`} aria-hidden="true" />
                <span>{t('sidebarSummary.popover.input')}</span>
                <span className={css.compositionPct}>{formatSharePct(inputTokens, compositionTotal)}</span>
              </span>
              <span className={css.compositionItem}>
                <span className={`${css.compositionDot} ${css.compositionOutput}`} aria-hidden="true" />
                <span>{t('sidebarSummary.popover.output')}</span>
                <span className={css.compositionPct}>{formatSharePct(outputTokens, compositionTotal)}</span>
              </span>
            </div>
          </div>
        )}

        {/* Next peak/off-peak shift */}
        {peakStatus?.nextTransition !== undefined && (
          <div className={css.popoverPeakShift}>
            <span className={css.popoverMuted}>{t('sidebarSummary.popover.nextSwitch')}</span>
            <span className={css.popoverPeakShiftValue}>
              {formatPeakNextText(peakStatus.nextTransition, nowMs, peakTz, t)}
            </span>
          </div>
        )}

        {/* Budget progress block (daily preferred, monthly fallback) */}
        {activeBudget !== undefined && (
          <div className={`${css.popoverSection} ${activeBudgetToneClass}`}>
            <div className={css.popoverSectionRow}>
              <span className={css.popoverMuted}>{activeBudgetLabel}</span>
              <span className={css.popoverBudgetPair}>
                <span>{formatBudgetPair(activeBudget.spent, activeBudget.limit, data.budget!.currency)}</span>
                {activeBudget.ratio !== null && (
                  <span className={css.popoverBudgetBadge} data-level={activeBudget.level}>
                    {`${String(Math.round(activeBudget.ratio * 100))}%`}
                  </span>
                )}
              </span>
            </div>
            {activeBudget.ratio !== null && (
              <div className={css.popoverBarTrack} aria-hidden="true">
                <div
                  className={css.popoverBarFill}
                  style={{
                    width: `${String(activeBudget.ratio > 0 ? Math.max(3, Math.min(100, activeBudget.ratio * 100)) : 0)}%`,
                  }}
                />
              </div>
            )}
          </div>
        )}

        {/* Top 1 provider only */}
        {topProvider !== undefined && topProviderLabel !== undefined && topProviderMetric !== undefined && (
          <div className={css.popoverSection} data-sidebar-summary-top-provider>
            <div className={css.popoverSectionRow}>
              <span className={css.popoverMuted}>{t('sidebarSummary.popover.topProvider')}</span>
              {data.totalProviderCount > 1 && (
                <span className={css.popoverMuted}>
                  {t('sidebarSummary.popover.providerCount', { count: String(data.totalProviderCount) })}
                </span>
              )}
            </div>
            <div className={css.popoverProviderRow}>
              <span className={css.popoverProviderName}>{topProviderLabel}</span>
              <span className={css.popoverProviderMetric}>{topProviderMetric}</span>
            </div>
            <div className={css.popoverProviderTrack} aria-hidden="true">
              <div
                className={css.popoverProviderFill}
                style={{ width: `${String(topProviderShare)}%` }}
              />
            </div>
          </div>
        )}

        {/* Footer action button */}
        <button
          type="button"
          className={css.popoverFooterButton}
          data-sidebar-summary-popover-open
          onClick={openPanel}
        >
          <span>{t('sidebarSummary.popover.clickAction')}</span>
          <span aria-hidden="true">→</span>
        </button>
      </div>
    )

  const ariaLabel = data !== null
    ? t('sidebarSummary.ariaWithData', {
      cost: costPlainText,
      tokens: tokensText,
      ...(signal.shortLabel !== '' ? { status: ` · ${signal.shortLabel}` } : { status: '' }),
    })
    : t('sidebarSummary.ariaFallback')

  const handleClockSync = (): void => {
    controller.refreshClock()
  }

  if (!wide) {
    return (
      <div className={`${css.rootRail} ${toneClass}`} data-sidebar-summary-mode="rail">
        <HoverHint content={popoverContent} side="right" align="center" tone={signal.hintTone} maxWidth={280} interactive>
          <button
            type="button"
            className={css.railButton}
            data-sidebar-summary-trigger="rail"
            data-tone={signal.tone}
            data-active={active ? 'true' : undefined}
            aria-label={ariaLabel}
            aria-current={active ? 'page' : undefined}
            onMouseEnter={handleClockSync}
            onFocus={handleClockSync}
            onClick={openPanel}
          >
            <span className={css.railRing} aria-hidden="true" />
            <IconGaugeOutlineRegular size={18} />
          </button>
        </HoverHint>
      </div>
    )
  }

  return (
    <div className={`${css.root} ${toneClass}`} data-sidebar-summary-mode="wide">
      <HoverHint
        content={popoverContent}
        side="top"
        align="start"
        tone={signal.hintTone}
        matchAnchorWidth
        minWidth={160}
        maxWidth={520}
        interactive
      >
        <button
          type="button"
          className={css.card}
          data-sidebar-summary-trigger="wide"
          data-tone={signal.tone}
          data-active={active ? 'true' : undefined}
          aria-label={ariaLabel}
          aria-current={active ? 'page' : undefined}
          onMouseEnter={handleClockSync}
          onFocus={handleClockSync}
          onClick={openPanel}
        >
          <span className={css.topRow}>
            <span className={css.costGroup}>
              <span className={css.glyph} aria-hidden="true">
                <IconGaugeOutlineRegular size={15} />
              </span>
              <span className={costDisplay.valueMuted ? `${css.cost} ${css.costMuted}` : css.cost} data-sidebar-summary-cost>
                {costPlainText}
              </span>
            </span>
            {signal.tone !== 'none' && (
              <span className={css.status} data-tone={signal.tone} data-sidebar-summary-status={signal.tone}>
                <span className={css.dot} aria-hidden="true" />
                <span className={css.statusLabel}>{signal.shortLabel}</span>
              </span>
            )}
          </span>
          <span className={css.bottomRow}>
            <span className={css.tokens} data-sidebar-summary-tokens>
              {tokensText}
              {data !== null && <span className={css.tokensUnit}> tokens</span>}
            </span>
            {dailyPct !== null && (
              <span className={css.budgetPct} data-sidebar-summary-budget-pct>
                {`${String(dailyPct)}%`}
              </span>
            )}
          </span>
          {showDailyBar && (
            <span className={`${css.progressTrack} ${barToneClass}`} aria-hidden="true" data-sidebar-summary-progress>
              <span
                className={css.progressFill}
                data-has-fill={dailyBarHasFill ? 'true' : undefined}
                style={{ width: `${String(dailyBarWidth)}%` }}
              />
            </span>
          )}
        </button>
      </HoverHint>
    </div>
  )
}
