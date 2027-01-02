/**
 * Shared "stat card" primitive: label on top, value underneath. Used by the
 * settings section (primary cards + four token-bucket cards) and the Usage
 * view tab (six cards: requests-with-failure-pill / cost / total tokens /
 * hit rate / TTFT / token speed). Centralising the markup + styling means
 * the two surfaces read as one family without each one carrying its own
 * copy of the label-on-top / value-below rule.
 *
 * {@link FailurePill} is the compact failed-count chip the requests card
 * uses; {@link OverheadPill} is its neutral sibling for the recorded
 * auxiliary-request count, wired to jump to the runtime-overhead section.
 * Per-model tables use {@link RequestsCell} (`A/B`, B in the error
 * color) instead — a pill is too much chrome for a numeric column.
 *
 * @module token-usage/client/StatCard
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { PeakCostBreakdown, UsageAuxKindRow } from '../wire.ts'
import type { CurrencyView } from './format.ts'
import { failuresTooltip, formatCost, formatTokens, overheadTooltip } from './format.ts'
import { HoverHint } from './HoverHint.tsx'
import { useFloatingOverlay } from './use-floating-overlay.ts'
import styles from './StatCard.module.css'
import surface from './surface.module.css'

/** Shared 12px linear icons for headline KPI cards across both the session
 * view and the cross-session overview board (inline SVG, theme-inherited). */
const KPI_ICON_PROPS = {
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: '1.5',
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
}

export const KPI_ICONS = {
  requests: <svg {...KPI_ICON_PROPS}><path d="M2 8h2.5l1.8-4.2 3.2 8.4L11.5 8H14" /></svg>,
  cost: <svg {...KPI_ICON_PROPS}><circle cx="8" cy="8" r="5.5" /><path d="M8 5v6M6.2 6.8h3.1a1.2 1.2 0 0 1 0 2.4H6.5" /></svg>,
  tokens: <svg {...KPI_ICON_PROPS}><path d="M8 2.5 13.5 5.5 8 8.5 2.5 5.5 8 2.5Z" /><path d="M2.5 8.5 8 11.5l5.5-3" /><path d="M2.5 11.2 8 14.2l5.5-3" /></svg>,
  hit: <svg {...KPI_ICON_PROPS}><path d="M9 1.8 3.5 9h4.2L7 14.2 12.5 7H8.3L9 1.8Z" /></svg>,
  ttft: <svg {...KPI_ICON_PROPS}><circle cx="8" cy="9" r="5" /><path d="M8 6.5V9l1.8 1.2M6.2 2h3.6" /></svg>,
  speed: <svg {...KPI_ICON_PROPS}><path d="M3 11.5a5.5 5.5 0 1 1 10 0" /><path d="m8 9.5 2.6-2.8" /><circle cx="8" cy="10" r="1" fill="currentColor" stroke="none" /></svg>,
  duration: <svg {...KPI_ICON_PROPS}><path d="M4.5 2.5h7M4.5 13.5h7M5.5 2.5v2.2c0 1.4 2.5 2.3 2.5 3.3s-2.5 1.9-2.5 3.3v2.2M10.5 2.5v2.2c0 1.4-2.5 2.3-2.5 3.3s2.5 1.9 2.5 3.3v2.2" /></svg>,
} as const

/** Quiet 5px semantic dots for the four token-bucket cards on the overview board. */
export const BUCKET_DOTS = {
  input: <span className={`${styles['bucketDot']} ${styles['bucketDotInput']}`} />,
  output: <span className={`${styles['bucketDot']} ${styles['bucketDotOutput']}`} />,
  cacheRead: <span className={`${styles['bucketDot']} ${styles['bucketDotCacheRead']}`} />,
  cacheWrite: <span className={`${styles['bucketDot']} ${styles['bucketDotCacheWrite']}`} />,
} as const

/** One labelled figure inside a card. */
export interface StatCardProps {
  /** The small secondary line ("token cost", "hit rate", "总 token"). */
  label: string
  /** The bold tabular-numeric value (`1.5M`, `¥12.34`, `0.5s`). A
   * node is accepted so the hit-rate card can wrap {@link HitRateText}
   * and inherit the four-bucket colour without a second card variant. */
  value: ReactNode
  /** Settings uses `'sm'` for a fixed four-by-two overview (16px figures).
   * The wide-column variant (`'lg'`): the v3 demo's figures — 20px
   * value over a 12px label in a roomier tile. The page's nine-track
   * row renders it; the Usage view keeps the default figures. */
  size?: 'sm' | 'lg' | undefined
  /** A node riding beside the label (not below it): the compact lead
   * card's overhead pill. The narrow tile would wrap a pill on the
   * value line and stretch the whole grid row; up here it fits. */
  labelExtra?: ReactNode | undefined
  /** Optional subtle 12px linear icon leading the label line. */
  icon?: ReactNode | undefined
  /** Optional subtle visual hierarchy accent for primary KPI cards. */
  accent?: 'cost' | 'hit' | undefined
  /** Optional muted secondary caption below the value (omitted renders nothing). */
  subline?: ReactNode | undefined
  /** Optional multi-line HoverHint bound to the secondary caption (avoids colliding
   * with interactive pills inside the main value/label rows). */
  sublineTooltip?: string | undefined
  /** Dim the main value ink (e.g. when every billed route is excluded from cost). */
  valueMuted?: boolean | undefined
  /** Optional rich HoverHint popover attached directly to the card root (keeps grid geometry untouched). */
  tooltipContent?: ReactNode | undefined
  /** Optional max width (px) for `tooltipContent`. */
  tooltipMaxWidth?: number | undefined
  /** Optional `data-kpi-card` test/style marker on the card root. */
  cardId?: string | undefined
}

/**
 * Render one stat card. The value uses the standard label-primary color.
 * The label clamps to one line and ellipsizes if the column is squeezed.
 */
export function StatCard({ label, value, size, labelExtra, icon, accent, subline, sublineTooltip, valueMuted, tooltipContent, tooltipMaxWidth, cardId }: StatCardProps): ReactNode {
  const sizeClass = size === 'lg' ? styles['cardLg']
    : size === 'sm' ? styles['cardSm'] : undefined
  const accentClass = accent === 'cost' ? styles['cardAccentCost']
    : accent === 'hit' ? styles['cardAccentHit'] : undefined
  const hasTooltip = tooltipContent !== undefined && tooltipContent !== null && tooltipContent !== false
  const card = [surface['surface'], styles['card'], sizeClass, accentClass, hasTooltip ? styles['cardInteractive'] : undefined].filter(Boolean).join(' ')
  const valueClass = valueMuted === true ? `${styles['cardValue']} ${styles['cardValueMuted']}` : styles['cardValue']
  const labelNode = (
    <span className={styles['cardLabel']}>
      {icon !== undefined && <span className={styles['cardLabelIcon']} data-kpi-label-icon="true" aria-hidden="true">{icon}</span>}
      {label}
    </span>
  )
  const sublineNode = subline === undefined
    ? null
    : sublineTooltip !== undefined && sublineTooltip !== ''
      ? (
        <HoverHint label={sublineTooltip} side="bottom" tone="neutral">
          <span className={`${styles['cardSubline']} ${styles['cardSublineHint']}`}>{subline}</span>
        </HoverHint>
      )
      : <span className={styles['cardSubline']}>{subline}</span>
  const cardElement = (
    <div className={card} data-kpi-card={cardId}>
      {labelExtra === undefined
        ? labelNode
        : (
          <span className={styles['cardLabelRow']}>
            {labelNode}
            {labelExtra}
          </span>
        )}
      <span className={valueClass}>{value}</span>
      {sublineNode}
    </div>
  )
  if (!hasTooltip) return cardElement
  return (
    <HoverHint
      content={tooltipContent}
      side="bottom"
      tone="neutral"
      {...(tooltipMaxWidth !== undefined ? { maxWidth: tooltipMaxWidth } : {})}
    >
      {cardElement}
    </HoverHint>
  )
}

export function FailureHint({ label, children, className, accessibleName, side = 'bottom', tone = 'error' }: {
  label: string
  children: ReactNode
  className?: string | undefined
  accessibleName?: string
  side?: 'top' | 'bottom'
  tone?: 'error' | 'pending' | 'neutral'
}): ReactNode {
  const anchor = useRef<HTMLSpanElement>(null)
  const bubble = useRef<HTMLDivElement>(null)
  const hovered = useRef(false)
  const focused = useRef(false)
  const id = useId()
  const [open, setOpen] = useState(false)
  const visible = open && label !== ''
  const dismiss = useCallback(() => {
    hovered.current = false
    setOpen(false)
  }, [])
  const overlay = useFloatingOverlay({
    open: visible,
    anchor,
    panelRef: bubble,
    preferredSide: side,
    align: 'center',
    gap: 8,
    margin: 12,
    estimatedWidth: 260,
    estimatedHeight: 40,
    onOutsideScroll: 'close',
    onResize: 'close',
    onDismiss: dismiss,
    layoutDeps: [label],
  })
  return (
    <span
      ref={anchor}
      className={[className, label && styles['failureAnchor']].filter(Boolean).join(' ')}
      tabIndex={label ? 0 : undefined}
      aria-label={accessibleName}
      aria-describedby={visible ? id : undefined}
      onMouseEnter={() => {
        hovered.current = true
        setOpen(true)
      }}
      onMouseLeave={() => {
        hovered.current = false
        if (!focused.current) setOpen(false)
      }}
      onFocus={() => {
        focused.current = true
        setOpen(true)
      }}
      onBlur={() => {
        focused.current = false
        if (!hovered.current) setOpen(false)
      }}
    >
      {children}
      {visible && overlay.portalTarget !== null && createPortal(
        <div
          ref={bubble}
          id={id}
          role="tooltip"
          data-side={overlay.side}
          className={styles['failurePopover']}
          data-tone={tone}
          style={{ left: `${overlay.left}px`, top: `${overlay.top}px` }}
        >
          {label}
        </div>,
        overlay.portalTarget,
      )}
    </span>
  )
}

/** Props for the shared failure-count pill. */
export interface FailurePillProps {
  /** Failed provider attempts; 0 renders nothing. */
  failures: number
  /** Per-code breakdown driving the tooltip. */
  failuresByCode: Record<string, number> | undefined
  /** Locale function (`stat.failuresPill` / `fail.*`). */
  t: TranslateNS<'token-usage'>
  /** Render as bare red text instead of the capsule: the compact lead
   * card's value line fits a six-digit count plus the breakdown only
   * without the pill chrome — a capsule there wraps to a third line and
   * stretches the whole grid row. Same tooltip and keyboard focus. */
  bare?: boolean | undefined
}

/**
 * Compact "失败 n" chip for the requests **card** only. Hovering or focusing
 * it lists `限流 ×count` per class. Zero failures render nothing. Per-model
 * tables do not use this — they print `A/B` via {@link RequestsCell}.
 */
export function FailurePill({
  failures,
  failuresByCode,
  t,
  bare = false,
}: FailurePillProps): ReactNode {
  if (failures === 0) return null
  return (
    <span className={styles['pillWrap']}>
      <FailureHint
        label={failuresTooltip(failuresByCode, t)}
        className={bare ? styles['failBare'] : styles['pill']}
        accessibleName={t('stat.failuresPill', { count: failures.toLocaleString() })}
      >
        {t('stat.failuresPill', { count: failures.toLocaleString() })}
      </FailureHint>
    </span>
  )
}

/** Props for the shared successful-requests card with a failure pill. */
export interface RequestsStatCardProps {
  /** Successful (billed) request count. */
  requests: number
  /** Failed provider attempts. */
  failures: number
  /** Per-code breakdown driving the pill tooltip. */
  failuresByCode: Record<string, number> | undefined
  /** Locale function (zh/en `stat.requests` / `stat.failuresPill`). */
  t: TranslateNS<'token-usage'>
  /** Recorded auxiliary request count; > 0 shows the neutral pill. */
  overheadRequests?: number | undefined
  /** Per-kind split driving the overhead pill's tooltip. */
  overheadByKind?: readonly UsageAuxKindRow[] | undefined
  /** Click on the overhead pill: the dashboards scroll to / switch to the
   * runtime-overhead section. Omitted hosts keep the pill inert. */
  onOverheadActivate?: (() => void) | undefined
  /** Stat-card pass-throughs: the page's `'lg'` figures, and a node on
   * the label row (the compact lead card parks the overhead pill there —
   * on the value line it would wrap and stretch the grid row). */
  size?: 'sm' | 'lg' | undefined
  labelExtra?: ReactNode | undefined
  /** Bare-text failure count (no capsule): the compact lead card's value
   * line — a six-digit count plus a capsule overruns the narrow tile. */
  failureBare?: boolean | undefined
  /** Optional subtle 12px linear icon leading the label line. */
  icon?: ReactNode | undefined
  /** Optional muted secondary caption below the value (e.g. delta & daily average). */
  subline?: ReactNode | undefined
  /** Optional HoverHint bound to the secondary caption. */
  sublineTooltip?: string | undefined
}

/**
 * The requests tile both dashboards share: hero figure is the successful
 * count; a compact pill to its right carries the failure count, and — when
 * auxiliary requests were recorded — a neutral pill carries the runtime-
 * overhead count (hover for the per-kind split, click to jump there).
 */
export function RequestsStatCard({
  requests,
  failures,
  failuresByCode,
  t,
  overheadRequests,
  overheadByKind,
  onOverheadActivate,
  size,
  labelExtra,
  failureBare = false,
  icon,
  subline,
  sublineTooltip,
}: RequestsStatCardProps): ReactNode {
  return (
    <StatCard
      label={t('stat.requests')}
      size={size}
      labelExtra={labelExtra}
      icon={icon}
      subline={subline}
      sublineTooltip={sublineTooltip}
      value={(
        <>
          <span className={styles['cardValueMain']}>{requests.toLocaleString()}</span>
          <FailurePill failures={failures} failuresByCode={failuresByCode} t={t} {...(failureBare ? { bare: true } : {})} />
          <OverheadPill
            requests={overheadRequests}
            byKind={overheadByKind}
            onActivate={onOverheadActivate}
            t={t}
          />
        </>
      )}
    />
  )
}

/** Props for the shared overhead pill: a neutral count chip that lists the
 * per-kind split on hover and activates the overhead section on click. */
export interface OverheadPillProps {
  /** Recorded auxiliary request count; 0 or undefined renders nothing. */
  requests: number | undefined
  /** Per-kind breakdown driving the tooltip. */
  byKind: readonly UsageAuxKindRow[] | undefined
  /** Click callback (scroll-to on the page, tab-switch on the panel). */
  onActivate?: (() => void) | undefined
  /** Locale function (`stat.overheadPill` / `aux.kind.*`). */
  t: TranslateNS<'token-usage'>
}

/**
 * Compact "开销 n" chip beside the hero request count. Mirrors
 * {@link FailurePill} in neutral ink and is a real button — the dashboards
 * wire it to scroll-to (page) or switch-to (panel) the runtime-overhead
 * section. Zero recorded overhead renders nothing.
 */
export function OverheadPill({
  requests,
  byKind,
  onActivate,
  t,
}: OverheadPillProps): ReactNode {
  if (requests === undefined || requests === 0) return null
  return (
    <span className={styles['pillWrap']}>
      <HoverHint label={overheadTooltip(byKind, t)} side="bottom" tone="neutral">
        <button
          type="button"
          className={styles['pillNeutral']}
          onClick={onActivate}
        >
          {t('stat.overheadPill', { count: requests.toLocaleString() })}
        </button>
      </HoverHint>
    </span>
  )
}

/** Props for the compact peak-share pill parked on the cost card's label row. */
export interface PeakCostPillProps {
  breakdown: PeakCostBreakdown | undefined
  totalCost: number
  view: CurrencyView
  t: TranslateNS<'token-usage'>
}

const PEAK_POPOVER_WIDTH = 276
const PEAK_POPOVER_MARGIN = 12
const PEAK_POPOVER_GAP = 8

/**
 * Compact amber "峰 74%" pill parked on the cost card's label row (same height
 * budget as the compact lead card's overhead pill so sibling cards never grow).
 * Hovering, focusing, or clicking opens a rich body-portaled card with the
 * two-tone peak/off-peak split bar, cost breakdown, call volume, and estimated
 * off-peak saving — avoiding a redundant full-width strip beneath the KPI row.
 */
export function PeakCostPill({ breakdown, totalCost, view, t }: PeakCostPillProps): ReactNode {
  if (breakdown === undefined || breakdown.peakCost <= 0 || totalCost <= 0) return null
  return <PeakCostPillInner breakdown={breakdown} totalCost={totalCost} view={view} t={t} />
}

function PeakCostPillInner({
  breakdown,
  totalCost,
  view,
  t,
}: {
  breakdown: PeakCostBreakdown
  totalCost: number
  view: CurrencyView
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const popoverId = useId()
  const anchorRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [pinned, setPinned] = useState(false)

  const open = hovered || focused || pinned

  const cancelClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  const scheduleClose = useCallback(() => {
    cancelClose()
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null
      setHovered(false)
    }, 140)
  }, [cancelClose])

  useEffect(() => cancelClose, [cancelClose])

  const dismiss = useCallback(() => {
    cancelClose()
    setHovered(false)
    setFocused(false)
    setPinned(false)
  }, [cancelClose])

  const overlay = useFloatingOverlay({
    open,
    anchor: anchorRef,
    panelRef: popoverRef,
    preferredSide: 'bottom',
    align: 'center',
    gap: PEAK_POPOVER_GAP,
    margin: PEAK_POPOVER_MARGIN,
    estimatedWidth: PEAK_POPOVER_WIDTH,
    estimatedHeight: 196,
    constrainHeight: true,
    onOutsideScroll: pinned || focused ? 'reposition' : 'close',
    dismissOnOutsidePointer: pinned,
    onDismiss: dismiss,
    layoutDeps: [breakdown, totalCost],
  })

  const ratio = Math.min(1, Math.max(0, breakdown.peakCost / totalCost))
  const pct = Math.round(ratio * 100)
  const pillLabel = pct < 1 ? t('peak.pillLt1') : t('peak.pill', { pct: String(pct) })
  const peakPctText = pct < 1 ? '<1%' : `${String(pct)}%`
  const offPctText = pct < 1 ? '>99%' : `${String(Math.max(0, 100 - pct))}%`
  const showOffPeakSeg = ratio < 0.995
  const peakSegWidth = `${Math.max(4, Math.min(100, ratio * 100)).toFixed(1)}%`

  const popover = open
    ? (
        <div
          ref={popoverRef}
          id={popoverId}
          role="tooltip"
          data-placement={overlay.side}
          className={styles['peakPopover']}
          style={{
            left: `${overlay.left}px`,
            top: `${overlay.top}px`,
            ...(overlay.maxHeight !== undefined ? { maxHeight: `${overlay.maxHeight}px` } : {}),
          }}
          onMouseEnter={() => {
            cancelClose()
            setHovered(true)
          }}
          onMouseLeave={scheduleClose}
        >
          <div className={styles['peakPopHead']}>
            <span className={styles['peakPopTitle']}>{t('peak.popover.title')}</span>
            <span className={styles['peakPopTotal']}>{formatCost(totalCost, view)}</span>
          </div>

          <div className={styles['peakPopTrack']} aria-hidden="true">
            <span
              className={styles['peakPopSegPeak']}
              style={{ width: showOffPeakSeg ? peakSegWidth : '100%' }}
            />
            {showOffPeakSeg ? <span className={styles['peakPopSegOffPeak']} /> : null}
          </div>

          <div className={styles['peakPopRows']}>
            <div className={styles['peakPopRowGroup']}>
              <div className={styles['peakPopRow']}>
                <span className={styles['peakPopLabel']}>
                  <span className={`${styles['peakDot']} ${styles['peakDotPeak']}`} aria-hidden="true" />
                  <span className={styles['peakPopName']}>{t('peak.popover.peak')}</span>
                  <span className={styles['peakPopPctPeak']}>{peakPctText}</span>
                </span>
                <span className={styles['peakPopCost']}>{formatCost(breakdown.peakCost, view)}</span>
              </div>
              <div className={styles['peakPopMeta']}>
                {t('peak.popover.peakMeta', {
                  requests: breakdown.peakRequests.toLocaleString(),
                  tokens: formatTokens(breakdown.peakTokens),
                })}
              </div>
            </div>

            <div className={styles['peakPopRow']}>
              <span className={styles['peakPopLabel']}>
                <span className={`${styles['peakDot']} ${styles['peakDotOffPeak']}`} aria-hidden="true" />
                <span className={styles['peakPopNameMuted']}>{t('peak.popover.offPeak')}</span>
                <span className={styles['peakPopPctMuted']}>{offPctText}</span>
              </span>
              <span className={styles['peakPopCostMuted']}>{formatCost(breakdown.offPeakCost, view)}</span>
            </div>
          </div>

          {breakdown.offPeakSaving > 0
            ? (
                <div className={styles['peakPopSaving']}>
                  <span className={styles['peakPopSavingLabel']}>
                    <svg className={styles['peakPopSavingIcon']} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M2.5 5.2 6.8 9.5 9.2 7.1 13.5 11.4" />
                      <path d="M10.2 11.4h3.3V8.1" />
                    </svg>
                    {t('peak.popover.saving')}
                  </span>
                  <span className={styles['peakPopSavingAmount']}>{formatCost(breakdown.offPeakSaving, view)}</span>
                </div>
              )
            : null}

          <div className={styles['peakPopFoot']}>{t('pricing.tzNote')}</div>
        </div>
      )
    : null

  return (
    <span className={styles['pillWrap']}>
      <button
        ref={anchorRef}
        type="button"
        className={styles['pillPeak']}
        aria-expanded={open}
        aria-describedby={open ? popoverId : undefined}
        onMouseEnter={() => {
          cancelClose()
          setHovered(true)
        }}
        onMouseLeave={scheduleClose}
        onFocus={() => {
          cancelClose()
          setFocused(true)
        }}
        onBlur={() => {
          setFocused(false)
        }}
        onClick={() => {
          cancelClose()
          setPinned(prev => {
            if (prev) {
              setHovered(false)
              setFocused(false)
            }
            return !prev
          })
        }}
      >
        {pillLabel}
      </button>
      {popover !== null && (overlay.portalTarget !== null ? createPortal(popover, overlay.portalTarget) : popover)}
    </span>
  )
}

/** Props for the compact cache-savings pill parked on the hit-rate card's label row. */
export interface CacheSavedPillProps {
  cacheSavedCost: number | undefined
  totalCost: number
  cacheReadTokens: number
  view: CurrencyView
  t: TranslateNS<'token-usage'>
}

/**
 * Compact green "省 ¥1.23" pill parked on the hit-rate card's label row (same
 * height budget and popover interaction as {@link PeakCostPill}).
 */
export function CacheSavedPill({ cacheSavedCost, totalCost, cacheReadTokens, view, t }: CacheSavedPillProps): ReactNode {
  if (cacheSavedCost === undefined || cacheSavedCost <= 0) return null
  return <CacheSavedPillInner cacheSavedCost={cacheSavedCost} totalCost={totalCost} cacheReadTokens={cacheReadTokens} view={view} t={t} />
}

function CacheSavedPillInner({
  cacheSavedCost,
  totalCost,
  cacheReadTokens,
  view,
  t,
}: {
  cacheSavedCost: number
  totalCost: number
  cacheReadTokens: number
  view: CurrencyView
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const popoverId = useId()
  const anchorRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [pinned, setPinned] = useState(false)

  const open = hovered || focused || pinned

  const cancelClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  const scheduleClose = useCallback(() => {
    cancelClose()
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null
      setHovered(false)
    }, 140)
  }, [cancelClose])

  useEffect(() => cancelClose, [cancelClose])

  const dismiss = useCallback(() => {
    cancelClose()
    setHovered(false)
    setFocused(false)
    setPinned(false)
  }, [cancelClose])

  const overlay = useFloatingOverlay({
    open,
    anchor: anchorRef,
    panelRef: popoverRef,
    preferredSide: 'bottom',
    align: 'center',
    gap: PEAK_POPOVER_GAP,
    margin: PEAK_POPOVER_MARGIN,
    estimatedWidth: PEAK_POPOVER_WIDTH,
    estimatedHeight: 180,
    constrainHeight: true,
    onOutsideScroll: pinned || focused ? 'reposition' : 'close',
    dismissOnOutsidePointer: pinned,
    onDismiss: dismiss,
    layoutDeps: [cacheSavedCost, totalCost, cacheReadTokens],
  })

  const savedAmount = formatCost(cacheSavedCost, view)
  const pillLabel = t('cacheSaved.pill', { amount: savedAmount })
  const hasBilledTotal = totalCost > 0
  const baselineCost = hasBilledTotal ? totalCost + cacheSavedCost : cacheSavedCost
  const savedRatio = baselineCost > 0 ? Math.min(1, Math.max(0, cacheSavedCost / baselineCost)) : 0
  const savedPctText = `${Math.round(savedRatio * 100)}%`
  const billedWidth = `${Math.max(4, Math.min(96, (1 - savedRatio) * 100)).toFixed(1)}%`

  const popover = open
    ? (
        <div
          ref={popoverRef}
          id={popoverId}
          role="tooltip"
          data-placement={overlay.side}
          className={`${styles['peakPopover']} ${styles['savedPopover']}`}
          style={{
            left: `${overlay.left}px`,
            top: `${overlay.top}px`,
            ...(overlay.maxHeight !== undefined ? { maxHeight: `${overlay.maxHeight}px` } : {}),
          }}
          onMouseEnter={() => {
            cancelClose()
            setHovered(true)
          }}
          onMouseLeave={scheduleClose}
        >
          <div className={styles['peakPopHead']}>
            <span className={styles['peakPopTitle']}>{t('cacheSaved.popover.title')}</span>
            <span className={styles['savedPopTotal']}>{savedAmount}</span>
          </div>

          {hasBilledTotal
            ? (
                <div className={styles['peakPopTrack']} aria-hidden="true">
                  <span className={styles['savedPopSegBilled']} style={{ width: billedWidth }} />
                  <span className={styles['peakPopSegOffPeak']} />
                </div>
              )
            : null}

          <div className={styles['peakPopRows']}>
            <div className={styles['peakPopRow']}>
              <span className={styles['peakPopLabel']}>
                <span className={`${styles['peakDot']} ${styles['peakDotOffPeak']}`} aria-hidden="true" />
                <span className={styles['peakPopName']}>{t('cacheSaved.popover.saved')}</span>
                {hasBilledTotal ? <span className={styles['savedPopPct']}>{savedPctText}</span> : null}
              </span>
              <span className={styles['savedPopAmount']}>{savedAmount}</span>
            </div>

            {hasBilledTotal
              ? (
                  <>
                    <div className={styles['peakPopRow']}>
                      <span className={styles['peakPopLabel']}>
                        <span className={`${styles['peakDot']} ${styles['savedDotBilled']}`} aria-hidden="true" />
                        <span className={styles['peakPopNameMuted']}>{t('cacheSaved.popover.billed')}</span>
                      </span>
                      <span className={styles['peakPopCostMuted']}>{formatCost(totalCost, view)}</span>
                    </div>
                    <div className={styles['peakPopRow']}>
                      <span className={styles['peakPopLabel']}>
                        <span className={styles['peakPopNameMuted']}>{t('cacheSaved.popover.withoutCache')}</span>
                      </span>
                      <span className={styles['peakPopCostMuted']}>{formatCost(baselineCost, view)}</span>
                    </div>
                  </>
                )
              : null}

            <div className={styles['peakPopRow']}>
              <span className={styles['peakPopNameMuted']}>{t('cacheSaved.popover.cacheRead')}</span>
              <span className={styles['peakPopCostMuted']}>{`${formatTokens(cacheReadTokens)} tok`}</span>
            </div>
          </div>

          <div className={styles['peakPopFoot']}>{t('cacheSaved.popover.note')}</div>
        </div>
      )
    : null

  return (
    <span className={styles['pillWrap']}>
      <button
        ref={anchorRef}
        type="button"
        className={styles['pillSaved']}
        aria-expanded={open}
        aria-describedby={open ? popoverId : undefined}
        onMouseEnter={() => {
          cancelClose()
          setHovered(true)
        }}
        onMouseLeave={scheduleClose}
        onFocus={() => {
          cancelClose()
          setFocused(true)
        }}
        onBlur={() => {
          setFocused(false)
        }}
        onClick={() => {
          cancelClose()
          setPinned(prev => {
            if (prev) {
              setHovered(false)
              setFocused(false)
            }
            return !prev
          })
        }}
      >
        {pillLabel}
      </button>
      {popover !== null && (overlay.portalTarget !== null ? createPortal(popover, overlay.portalTarget) : popover)}
    </span>
  )
}

/** Props for the per-model requests cell: `success/fail` as `A/B`.
 * Tables pass the row's own totals so a session-scoped or date-filtered
 * summary cannot leak another row's failures into this cell. */
export interface RequestsCellProps {
  requests: number
  failures: number
  failuresByCode: Record<string, number> | undefined
  t: TranslateNS<'token-usage'>
}

/** One table cell: the successful count, and when failures > 0 the
 * failure count after a slash, in the error color and hoverable for the
 * per-code breakdown.
 *
 * The column is ONE plain column: the figures are plain inline text, so
 * the head above them inherits the same alignment and the two share one
 * edge — no tracks, no grid, no placeholder. Zero failures print only
 * the successful count (no slash, no `0`). */
export function RequestsCell({
  requests,
  failures,
  failuresByCode,
  t,
}: RequestsCellProps): ReactNode {
  const ok = requests.toLocaleString()
  if (failures === 0) {
    return <span>{ok}</span>
  }
  const fail = failures.toLocaleString()
  return (
    <span>
      <span>{ok}</span>
      <span className={styles['splitSep']} aria-hidden>/</span>
      <span className={styles['failWrap']}>
        <FailureHint
          label={failuresTooltip(failuresByCode, t)}
          className={styles['splitFail']}
          accessibleName={t('stat.failuresPill', { count: fail })}
        >
          {fail}
        </FailureHint>
      </span>
    </span>
  )
}
