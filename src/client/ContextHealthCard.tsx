/**
 * Single-session runtime context health UI components (ADR-0001 / Step 1):
 * - {@link ContextHealthPill}: lightweight top-toolbar anchor capsule;
 * - {@link CompactionRoiInline}: expandable real ROI + working-set page-fault
 *   audit badge attached to Compaction rows in the live request pool;
 * - {@link ContextHealthCard}: standalone orthogonal health diagnostic card
 *   mounted directly below the live request pool.
 *
 * All monetary figures carried by `SessionContextHealthSnapshot` are already
 * expressed in `snapshot.currency` (`'CNY' | 'USD'`), or `null` when unpriced.
 *
 * @module token-usage/client/ContextHealthCard
 */

import { memo, useCallback, useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { HoverHint } from './HoverHint.tsx'
import { useFloatingOverlay } from './use-floating-overlay.ts'
import { explainCompactionTriggerTokens } from '../context-health.ts'
import type {
  CompactionRoiRecord,
  ContextCompositionSnapshot,
  HealthLevel,
  SessionContextHealthSnapshot,
} from '../wire.ts'
import {
  ContextCompositionDetailPanel,
  LastStaticShiftBanner,
} from './ContextCompositionBreakdown.tsx'
import type { BreakdownColumn } from './ContextCompositionBreakdown.tsx'
import { COST_SUB_CENT_THRESHOLD, COST_ZERO_EPSILON, formatDuration, formatTokens } from './format.ts'
import { ToolAttributionPanel } from './ToolAttributionPanel.tsx'
import styles from './ContextHealthCard.module.css'
import surface from './surface.module.css'

/** Anchor id of the bottom context health section for smooth jump scrolling. */
export const CONTEXT_HEALTH_SECTION_ID = 'context-health-section'

/** Above this break-even turn count, show low-payback state instead of a turn estimate. */
const BREAK_EVEN_DISPLAY_MAX_TURNS = 20
/** Below this effective pressure, `axis-rot`-only sessions get soft timing advice. */
const LOW_PRESSURE_ROT_ADVICE_THRESHOLD = 0.4
/** Below this collapsible history size on a healthy session, never advise manual compaction. */
const MIN_COLLAPSIBLE_TOKENS_FOR_COMPACT_ADVICE = 50_000
/** Below this effective trigger pressure on a healthy session, never advise manual compaction. */
const MIN_PRESSURE_FOR_HEALTHY_COMPACT_ADVICE = 0.25
/** Above this remaining-turn estimate, omit the noisy "in ~N turns" forecast suffix. */
const TURNS_TO_TRIGGER_DISPLAY_MAX = 30
/** Minimum rounded monetary amount considered non-zero at 2 decimal places. */
const MIN_VISIBLE_WASTE = 0.005
/** Static-base share of the context window from which the composition breakdown auto-expands. */
const HEAVY_STATIC_BASE_WINDOW_RATIO = 0.25
/** How long a legend-clicked breakdown column keeps its highlight tint. */
const BREAKDOWN_HIGHLIGHT_MS = 1_500

/**
 * Default fold state of the composition breakdown panel: expanded only when a
 * second-level breakdown exists and the static base alone already eats at
 * least {@link HEAVY_STATIC_BASE_WINDOW_RATIO} of the context window.
 */
function defaultBreakdownOpen(snapshot: SessionContextHealthSnapshot | undefined): boolean {
  if (snapshot?.composition.breakdown === undefined) return false
  const windowTokens = snapshot.composition.contextWindow
  if (windowTokens <= 0) return false
  return snapshot.composition.buckets.systemAndToolsDefTokens / windowTokens >= HEAVY_STATIC_BASE_WINDOW_RATIO
}

/** Format a snapshot-currency amount (already converted by the host) with 2–3 decimals. */
export function formatHealthAmount(
  amount: number | null,
  currency: 'CNY' | 'USD' | null,
  options?: { signed?: boolean; preciseSmall?: boolean },
): string {
  if (amount === null || currency === null || !Number.isFinite(amount)) return '—'
  const sym = currency === 'USD' ? '$' : '￥'
  const abs = Math.abs(amount)
  if (abs <= COST_ZERO_EPSILON) return `${sym}0.00`
  const sign = amount < 0 ? '−' : options?.signed === true && amount > 0 ? '+' : ''
  if (options?.preciseSmall === true) {
    if (abs < 0.001) return `${sign}<${sym}0.001`
    const digits = abs < 0.1 ? 3 : 2
    return `${sign}${sym}${abs.toFixed(digits)}`
  }
  if (abs < COST_SUB_CENT_THRESHOLD) return `${sign}<${sym}0.01`
  return `${sign}${sym}${abs.toFixed(2)}`
}

function formatPct(ratio: number): string {
  const pct = ratio * 100
  const text = pct.toFixed(1)
  return text.endsWith('.0') ? text.slice(0, -2) : text
}

function formatSignedInt(value: number): string {
  const rounded = Math.round(value)
  if (rounded < 0) return `−${Math.abs(rounded).toLocaleString('en-US')}`
  return rounded.toLocaleString('en-US')
}

function formatRatioPct(ratio: number): string {
  const pct = ratio * 100
  if (Math.abs(pct - Math.round(pct)) < 1e-6) return `${Math.round(pct)}%`
  return `${Number(pct.toFixed(2))}%`
}

/** Hover/focus/click-pinnable compact academic formula card for the auto-compact trigger line. */
function CompactionTriggerLabel(props: {
  composition: ContextCompositionSnapshot
  windowTokens: number
  triggerPct: number
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const { composition, windowTokens, triggerPct, t } = props
  const tooltipId = useId()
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
    preferredSide: 'top',
    align: 'center',
    gap: 8,
    margin: 12,
    estimatedWidth: 460,
    estimatedHeight: 260,
    constrainHeight: true,
    onOutsideScroll: pinned || focused ? 'reposition' : 'close',
    dismissOnOutsidePointer: pinned,
    onDismiss: dismiss,
    layoutDeps: [composition],
  })

  const deductOutputReserve = composition.compactionDeductsOutputReserve !== false
  const breakdown = explainCompactionTriggerTokens({
    contextWindow: composition.contextWindow,
    thresholdRatio: composition.compactionThresholdRatio,
    headroomTokens: composition.compactionHeadroomTokens,
    outputReserveTokens: composition.outputReserveTokens,
    deductOutputReserve,
  })
  const triggerTokens = composition.compactionTriggerTokens
  const triggerShort = formatTokens(triggerTokens)
  const triggerPctText = String(Math.round((triggerTokens / windowTokens) * 100))
  const ratioPctText = formatRatioPct(breakdown.thresholdRatio)
  const wText = formatSignedInt(breakdown.windowTokens)
  const oText = formatSignedInt(breakdown.outputReserveTokens)
  const hText = formatSignedInt(breakdown.headroomTokens)
  const formulaMatchesDisplayed = Math.abs(breakdown.effectiveTriggerTokens - triggerTokens) <= 1

  const formulaResultTokens = formulaMatchesDisplayed ? triggerTokens : breakdown.effectiveTriggerTokens
  const formulaResultShort = formatTokens(formulaResultTokens)
  const formulaResultPct = String(Math.round((formulaResultTokens / windowTokens) * 100))
  const formulaResultText = `${formatSignedInt(formulaResultTokens)} tokens → ${formulaResultShort} (${formulaResultPct}%)`

  const ratioActive = formulaMatchesDisplayed
    && (breakdown.winningBranch === 'ratio' || breakdown.winningBranch === 'equal' || breakdown.winningBranch === 'safeguard')
  const budgetActive = formulaMatchesDisplayed
    && (breakdown.winningBranch === 'budget' || breakdown.winningBranch === 'equal')

  const popover = open
    ? (
        <div
          ref={popoverRef}
          id={tooltipId}
          role="tooltip"
          className={styles['triggerPopover']}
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
          <div className={styles['triggerPopHead']}>
            <span className={styles['triggerPopTitle']}>{t('contextHealth.bar.triggerFormula.title')}</span>
            <span className={styles['triggerPopBadge']}>{`${triggerShort} (${triggerPctText}%)`}</span>
          </div>

          <div className={styles['triggerFormulaBox']}>
            <div className={styles['triggerFormulaMath']}>
              <span className={styles['triggerMathVar']}>T</span>
              <span className={styles['triggerMathOp']}> = ⌊</span>
              <span> min(</span>
              <span className={styles['triggerMathVar']}>W</span>
              <span> · </span>
              <span className={styles['triggerMathVar']}>R</span>
              <span>, </span>
              <span className={styles['triggerMathVar']}>W</span>
              {deductOutputReserve && (
                <>
                  <span> − </span>
                  <span className={styles['triggerMathVar']}>O</span>
                </>
              )}
              <span> − </span>
              <span className={styles['triggerMathVar']}>H</span>
              <span>) </span>
              <span className={styles['triggerMathOp']}>⌋</span>
            </div>
            {breakdown.usedSmallWindowSafeguard && (
              <div className={styles['triggerSafeguardNote']}>
                {t('contextHealth.bar.triggerFormula.safeguardNote')}
              </div>
            )}
          </div>

          <ul className={styles['triggerParamList']}>
            <li className={styles['triggerParamRow']}>
              <span className={styles['triggerParamSym']}>W</span>
              <span className={styles['triggerParamDesc']}>{t('contextHealth.bar.triggerFormula.paramW')}</span>
              <span className={styles['triggerParamVal']}>{wText}</span>
            </li>
            <li className={styles['triggerParamRow']}>
              <span className={styles['triggerParamSym']}>R</span>
              <span className={styles['triggerParamDesc']}>{t('contextHealth.bar.triggerFormula.paramR')}</span>
              <span className={styles['triggerParamVal']}>{ratioPctText}</span>
            </li>
            {deductOutputReserve && (
              <li className={styles['triggerParamRow']}>
                <span className={styles['triggerParamSym']}>O</span>
                <span className={styles['triggerParamDesc']}>{t('contextHealth.bar.triggerFormula.paramO')}</span>
                <span className={styles['triggerParamVal']}>{oText}</span>
              </li>
            )}
            <li className={styles['triggerParamRow']}>
              <span className={styles['triggerParamSym']}>H</span>
              <span className={styles['triggerParamDesc']}>{t('contextHealth.bar.triggerFormula.paramH')}</span>
              <span className={styles['triggerParamVal']}>{hText}</span>
            </li>
          </ul>

          <div className={styles['triggerCalcSection']}>
            <div className={styles['triggerCalcTitle']}>{t('contextHealth.bar.triggerFormula.calcTitle')}</div>
            <div className={styles['triggerCalcLines']}>
              {breakdown.usedSmallWindowSafeguard ? (
                <>
                  <div className={styles['triggerCalcLine']}>
                    <span className={styles['triggerCalcVar']}>T</span>
                    <span>{` = ⌊ ${wText} × ${ratioPctText} ⌋`}</span>
                  </div>
                  <div className={styles['triggerCalcLine']}>
                    <span className={styles['triggerCalcGhost']} aria-hidden="true">T</span>
                    <span>{' = '}</span>
                    <span className={formulaMatchesDisplayed ? styles['triggerCalcHit'] : undefined}>{formulaResultText}</span>
                  </div>
                </>
              ) : (
                <>
                  <div className={styles['triggerCalcLine']}>
                    <span className={styles['triggerCalcVar']}>T</span>
                    <span>
                      {deductOutputReserve
                        ? ` = ⌊ min( ${wText} × ${ratioPctText}, ${wText} − ${oText} − ${hText} ) ⌋`
                        : ` = ⌊ min( ${wText} × ${ratioPctText}, ${wText} − ${hText} ) ⌋`}
                    </span>
                  </div>
                  <div className={styles['triggerCalcLine']}>
                    <span className={styles['triggerCalcGhost']} aria-hidden="true">T</span>
                    <span>{' = min( '}</span>
                    <span className={ratioActive ? styles['triggerCalcHit'] : undefined}>{formatSignedInt(breakdown.ratioLimit)}</span>
                    <span>{', '}</span>
                    <span className={budgetActive ? styles['triggerCalcHit'] : undefined}>{formatSignedInt(breakdown.remainingBudget)}</span>
                    <span>{' )'}</span>
                  </div>
                  <div className={styles['triggerCalcLine']}>
                    <span className={styles['triggerCalcGhost']} aria-hidden="true">T</span>
                    <span>{' = '}</span>
                    <span className={formulaMatchesDisplayed ? styles['triggerCalcHit'] : undefined}>{formulaResultText}</span>
                  </div>
                </>
              )}
              {!formulaMatchesDisplayed && (
                <div className={styles['triggerCalcOverride']}>
                  {t('contextHealth.bar.triggerFormula.resultOverride', {
                    exact: formatSignedInt(triggerTokens),
                    tokens: triggerShort,
                    pct: triggerPctText,
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )
    : null

  const alignClass = triggerPct <= 22
    ? (styles['triggerLabelStart'] ?? '')
    : triggerPct >= 78
      ? (styles['triggerLabelEnd'] ?? '')
      : ''

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={[styles['triggerLabel'], alignClass, open ? (styles['triggerLabelOpen'] ?? '') : ''].filter(Boolean).join(' ')}
        style={{ left: `${Math.min(92, Math.max(8, triggerPct)).toFixed(1)}%` }}
        aria-describedby={open ? tooltipId : undefined}
        aria-expanded={open}
        onMouseEnter={() => {
          cancelClose()
          setHovered(true)
        }}
        onMouseLeave={scheduleClose}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onClick={() => {
          cancelClose()
          if (pinned) {
            setPinned(false)
            setHovered(false)
            setFocused(false)
          } else {
            setPinned(true)
          }
        }}
      >
        {t('contextHealth.bar.triggerLine', {
          tokens: triggerShort,
          pct: triggerPctText,
        })}
      </button>
      {popover !== null && (overlay.portalTarget !== null ? createPortal(popover, overlay.portalTarget) : popover)}
    </>
  )
}

/** Split the localized methodology brief into individual bullet items. */
function basisItemsOf(raw: string): string[] {
  return raw
    .split('\n')
    .map(line => line.replace(/^\s*•\s*/u, '').trim())
    .filter(line => line.length > 0)
}

/** Hover/focus methodology card attached to the footer "口径说明" link. */
function BasisMethodologyHint(props: {
  tau: string
  steps: string
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const { tau, steps, t } = props
  const tooltipId = useId()
  const anchorRef = useRef<HTMLSpanElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const open = hovered || focused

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
  }, [cancelClose])

  const overlay = useFloatingOverlay({
    open,
    anchor: anchorRef,
    panelRef: popoverRef,
    preferredSide: 'top',
    align: 'center',
    gap: 8,
    margin: 12,
    estimatedWidth: 348,
    estimatedHeight: 160,
    constrainHeight: true,
    maxHeightCap: 280,
    onOutsideScroll: 'close',
    onResize: 'close',
    onDismiss: dismiss,
    layoutDeps: [tau, steps, t],
  })

  const label = t('contextHealth.footer.basis')
  const items = basisItemsOf(t('contextHealth.footer.basisTooltip', { tau, steps }))

  const popover = open
    ? (
        <div
          ref={popoverRef}
          id={tooltipId}
          role="tooltip"
          data-side={overlay.side}
          className={styles['basisPopover']}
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
          <div className={styles['basisPopHead']}>
            <span className={styles['basisPopTitle']}>{label}</span>
          </div>
          <ul className={styles['basisPopList']}>
            {items.map((item, idx) => (
              <li key={idx} className={styles['basisPopItem']}>{item}</li>
            ))}
          </ul>
        </div>
      )
    : null

  return (
    <>
      <span
        ref={anchorRef}
        className={styles['basis']}
        tabIndex={0}
        aria-describedby={open ? tooltipId : undefined}
        onMouseEnter={() => {
          cancelClose()
          setHovered(true)
        }}
        onMouseLeave={scheduleClose}
        onFocus={() => {
          cancelClose()
          setFocused(true)
        }}
        onBlur={() => setFocused(false)}
      >
        {label}
      </span>
      {popover !== null && (overlay.portalTarget !== null ? createPortal(popover, overlay.portalTarget) : popover)}
    </>
  )
}

function badgeClassOf(level: HealthLevel): string {
  if (level === 'critical') return styles['badgeCritical'] ?? ''
  if (level === 'warn') return styles['badgeWarn'] ?? ''
  return styles['badgeOk'] ?? ''
}

function toneClassOf(level: HealthLevel): string {
  if (level === 'critical') return styles['toneCritical'] ?? ''
  if (level === 'warn') return styles['toneWarn'] ?? ''
  return styles['toneOk'] ?? ''
}

function reasonTextOf(
  snapshot: SessionContextHealthSnapshot,
  t: TranslateNS<'token-usage'>,
): string {
  switch (snapshot.triggerReason) {
    case 'healthy':
      return t('contextHealth.reason.healthy')
    case 'materiality-gated':
      return t('contextHealth.reason.materiality-gated')
    case 'axis-locality':
      return t('contextHealth.reason.axis-locality')
    case 'axis-rot':
      return t('contextHealth.reason.axis-rot')
    case 'axis-pressure':
      return t('contextHealth.reason.axis-pressure')
    case 'multiplier-pressure-x-locality':
      return t('contextHealth.reason.multiplier-pressure-x-locality')
    case 'compaction-page-fault':
      return t('contextHealth.reason.compaction-page-fault', {
        count: String(snapshot.axes.pressure.latestCompactionPageFaults),
      })
  }
}

function adviceTextOf(
  snapshot: SessionContextHealthSnapshot,
  t: TranslateNS<'token-usage'>,
): string {
  switch (snapshot.triggerReason) {
    case 'healthy':
      return t('contextHealth.advice.healthy')
    case 'materiality-gated':
      return t('contextHealth.advice.gated')
    case 'axis-rot': {
      const isManySmall = snapshot.axes.rot.staleCount >= 6
        && (snapshot.axes.rot.topStaleItems[0]?.estimatedTokens ?? 0) < 8_000
      const isLowPressure = snapshot.axes.pressure.effectivePressure < LOW_PRESSURE_ROT_ADVICE_THRESHOLD
      if (isManySmall) {
        return isLowPressure
          ? t('contextHealth.advice.rotSnowballLowPressure', {
              count: String(snapshot.axes.rot.staleCount),
            })
          : t('contextHealth.advice.rotSnowball', {
              count: String(snapshot.axes.rot.staleCount),
            })
      }
      return isLowPressure
        ? t('contextHealth.advice.rotLowPressure')
        : t('contextHealth.advice.rot')
    }
    case 'axis-locality':
      return t('contextHealth.advice.locality')
    case 'axis-pressure':
      return t('contextHealth.advice.pressure')
    case 'multiplier-pressure-x-locality':
      return t('contextHealth.advice.multiplier')
    case 'compaction-page-fault':
      return t('contextHealth.advice.pageFault', {
        count: String(snapshot.axes.pressure.latestCompactionPageFaults),
      })
  }
}

/**
 * Addition #1: Top-toolbar lightweight context health capsule.
 * Hidden for cold / zero-request sessions; subdued grey-green when `level === 'ok'`.
 */
export function ContextHealthPill(props: {
  snapshot: SessionContextHealthSnapshot | undefined
  hasRequests: boolean
  isTreeScope: boolean
  onJump: () => void
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const { snapshot, hasRequests, isTreeScope, onJump, t } = props
  if (!hasRequests || snapshot === undefined) return null

  const pillTone = snapshot.level === 'critical'
    ? styles['healthPillCritical']
    : snapshot.level === 'warn'
      ? styles['healthPillWarn']
      : styles['healthPillOk']
  const dotTone = snapshot.level === 'critical'
    ? styles['dotCritical']
    : snapshot.level === 'warn'
      ? styles['dotWarn']
      : styles['dotOk']

  let label: string
  if (snapshot.level === 'ok') {
    label = t('contextHealth.pill.ok')
  } else if (snapshot.triggerReason === 'compaction-page-fault') {
    label = `${t('contextHealth.pill.warn')} · ${t('contextHealth.pill.pageFault', {
      count: String(snapshot.axes.pressure.latestCompactionPageFaults),
    })}`
  } else {
    const base = snapshot.level === 'critical'
      ? t('contextHealth.pill.critical')
      : t('contextHealth.pill.warn')
    const wasteStr = snapshot.pricingReliable && snapshot.avoidableWaste.total !== null
      ? t('contextHealth.pill.waste', {
          amount: formatHealthAmount(snapshot.avoidableWaste.total, snapshot.currency),
        })
      : t('contextHealth.kpi.effectivePressure', {
          pct: formatPct(snapshot.axes.pressure.effectivePressure),
        })
    label = `${base} · ${wasteStr}`
  }

  return (
    <button
      type="button"
      className={`${styles['healthPill']} ${pillTone ?? ''}`}
      title={t('contextHealth.pill.title')}
      onClick={onJump}
    >
      <span className={`${styles['healthDot']} ${dotTone ?? ''}`} aria-hidden="true" />
      <span>{label}</span>
      {isTreeScope && (
        <span className={styles['pillMainTag']}>{t('contextHealth.pill.mainSessionNote')}</span>
      )}
      <span className={styles['pillJump']} aria-hidden="true">{t('contextHealth.pill.jump')}</span>
    </button>
  )
}

/**
 * Addition #2: Expandable real ROI + working-set page-fault audit badge for a
 * Compaction row in the live request pool.
 */
export function CompactionRoiInline(props: {
  roi: CompactionRoiRecord
  currency: 'CNY' | 'USD' | null
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const { roi, currency, t } = props
  const [expanded, setExpanded] = useState(false)
  const faults = roi.workingSetPageFaultFiles.length
  const hasFault = faults > 0
  const isPositive = roi.netSavings !== null && roi.netSavings >= 0 && !hasFault
  const isWarn = (roi.netSavings !== null && roi.netSavings < 0) || hasFault

  const badgeTone = isWarn
    ? styles['roiBadgeWarn']
    : isPositive
      ? styles['roiBadgePositive']
      : styles['roiBadgeNeutral']

  const baseBadgeText = roi.netSavings !== null && currency !== null
    ? (roi.netSavings >= 0
        ? t('contextHealth.roi.badgePositive', {
            dropped: formatTokens(roi.droppedTokens),
            amount: formatHealthAmount(roi.netSavings, currency),
            turns: String(roi.subsequentTurns),
          })
        : t('contextHealth.roi.badgeNegative', {
            amount: formatHealthAmount(Math.abs(roi.netSavings), currency),
            turns: String(roi.subsequentTurns),
          }))
    : t('contextHealth.roi.badgeUnpriced', {
        dropped: formatTokens(roi.droppedTokens),
        turns: String(roi.subsequentTurns),
      })
  const badgeText = hasFault
    ? `${baseBadgeText}${t('contextHealth.roi.badgeFaultSuffix', { faults: String(faults) })}`
    : baseBadgeText

  const formulaText = roi.netSavings !== null
    && roi.compactionCallCost !== null
    && roi.cacheReadUnitPricePerM !== null
    && currency !== null
    ? t('contextHealth.roi.formulaValue', {
        dropped: formatTokens(roi.droppedTokens),
        turns: String(roi.subsequentTurns),
        unitPrice: formatHealthAmount(roi.cacheReadUnitPricePerM, currency, { preciseSmall: true }),
        callCost: formatHealthAmount(roi.compactionCallCost, currency, { preciseSmall: true }),
        net: formatHealthAmount(roi.netSavings, currency, { signed: true }),
      })
    : t('contextHealth.roi.formulaUnpriced', {
        before: formatTokens(roi.beforePromptTokens),
        after: formatTokens(roi.afterPromptTokens),
        dropped: formatTokens(roi.droppedTokens),
        turns: String(roi.subsequentTurns),
      })

  const auditText = hasFault
    ? t('contextHealth.roi.auditFault', {
        count: String(faults),
        files: roi.workingSetPageFaultFiles.join(', '),
      })
    : t('contextHealth.roi.auditPass')

  return (
    <div className={styles['roiRowWrap']}>
      <button
        type="button"
        className={`${styles['roiBadgeBtn']} ${badgeTone ?? ''}`}
        aria-expanded={expanded}
        onClick={() => setExpanded(prev => !prev)}
      >
        <span>{badgeText}</span>
        <span aria-hidden="true">{expanded ? '▴' : '▾'}</span>
      </button>
      {expanded && (
        <div className={styles['roiDetailsBox']}>
          <div>
            <span className={styles['roiFormulaLabel']}>{t('contextHealth.roi.formulaLabel')}</span>
            <span className={styles['roiFormulaCode']}>{formulaText}</span>
          </div>
          <div>
            <span className={styles['roiAuditLabel']}>{t('contextHealth.roi.auditLabel')}</span>
            <span>{auditText}</span>
          </div>
        </div>
      )}
    </div>
  )
}

/** Result returned by a one-click manual `/compact` trigger from the health card. */
export interface ManualCompactResult {
  readonly ok: boolean
  readonly error?: string
}

/**
 * Whether the current health snapshot warrants offering a direct one-click
 * manual `/compact` action in the card footer.
 *
 * Offered whenever the footer explicitly recommends `/compact` (pressure
 * approaching auto-compaction, high-pressure + cache-miss multiplier, or
 * stale-tool rot at >= 40% pressure) and the snapshot is not streaming-stale.
 */
export function shouldOfferManualCompact(snapshot: SessionContextHealthSnapshot | undefined): boolean {
  if (snapshot === undefined || snapshot.isStreamingStale) return false
  if (
    snapshot.economics.painlessCompactionWindow?.active === true
    && snapshot.economics.breakEvenBreakdown !== null
    && snapshot.economics.breakEvenBreakdown.estimatedPostTokens < snapshot.composition.activeTokens
  ) {
    return true
  }
  if (snapshot.level === 'ok') return false
  switch (snapshot.triggerReason) {
    case 'axis-pressure':
    case 'multiplier-pressure-x-locality':
      return true
    case 'axis-rot':
      return snapshot.axes.pressure.effectivePressure >= LOW_PRESSURE_ROT_ADVICE_THRESHOLD
    case 'healthy':
    case 'materiality-gated':
    case 'axis-locality':
    case 'compaction-page-fault':
      return false
  }
}

/**
 * Addition #3: Standalone context burden & orthogonal health card placed
 * immediately below the live request pool.
 */
export const ContextHealthCard = memo(function ContextHealthCard(props: {
  snapshot: SessionContextHealthSnapshot | undefined
  hasRequests: boolean
  isTreeScope: boolean
  /** Incremented when the top health pill is clicked to expand axes & highlight the card. */
  expandSignal: number
  /** Optional host callback to jump to a tool call inside the official Trajectory view and open its details drawer. */
  onInspectCall?: (callId: string, seq?: number) => void
  /**
   * Optional callback to execute `/compact` on the active root session.
   * Omitted whenever the session is busy/running, is a subagent, or lacks a live command seam.
   */
  onCompactNow?: () => Promise<ManualCompactResult>
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const { snapshot, hasRequests, isTreeScope, expandSignal, onInspectCall, onCompactNow, t } = props
  const level = snapshot?.level ?? 'ok'
  const hasStaleItems = (snapshot?.axes.rot.topStaleItems.length ?? 0) > 0

  const [axesOpen, setAxesOpen] = useState(level !== 'ok')
  const [staleOpen, setStaleOpen] = useState(level !== 'ok' && hasStaleItems)
  const [toolsOpen, setToolsOpen] = useState(false)
  const [staleExpandedAll, setStaleExpandedAll] = useState(false)
  const [formulaOpen, setFormulaOpen] = useState(false)
  const [flash, setFlash] = useState(false)
  const [breakdownOpen, setBreakdownOpen] = useState(() => defaultBreakdownOpen(snapshot))
  const [highlightColumn, setHighlightColumn] = useState<BreakdownColumn | null>(null)
  const [compacting, setCompacting] = useState(false)
  const [compactError, setCompactError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  // Preserve manual expand/collapse toggles within the same session; only reset
  // unconditionally on session switch, or auto-sync untouched panels on severity change.
  const prevSessionIdRef = useRef(snapshot?.sessionId ?? '')
  const prevLevelRef = useRef<HealthLevel | undefined>(snapshot?.level)
  const userToggledAxesRef = useRef(false)
  const userToggledStaleRef = useRef(false)
  const userToggledBreakdownRef = useRef(false)
  const highlightTimerRef = useRef<number | null>(null)
  const toolsPanelRef = useRef<HTMLDivElement | null>(null)
  const pendingToolsScrollRef = useRef(false)

  useEffect(() => {
    if (!toolsOpen || !pendingToolsScrollRef.current) return
    pendingToolsScrollRef.current = false
    const frame = window.requestAnimationFrame(() => {
      const el = toolsPanelRef.current
      if (el !== null && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      }
    })
    return () => { window.cancelAnimationFrame(frame) }
  }, [toolsOpen])

  const clearHighlightTimer = useCallback(() => {
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current)
      highlightTimerRef.current = null
    }
  }, [])

  useEffect(() => clearHighlightTimer, [clearHighlightTimer])

  /** Open the breakdown panel and briefly tint the column a main-legend item maps to. */
  const openBreakdownColumn = useCallback((column: BreakdownColumn) => {
    userToggledBreakdownRef.current = true
    setBreakdownOpen(true)
    clearHighlightTimer()
    setHighlightColumn(column)
    highlightTimerRef.current = window.setTimeout(() => {
      highlightTimerRef.current = null
      setHighlightColumn(null)
    }, BREAKDOWN_HIGHLIGHT_MS)
  }, [clearHighlightTimer])

  useEffect(() => {
    if (snapshot === undefined) return
    if (prevSessionIdRef.current !== snapshot.sessionId) {
      prevSessionIdRef.current = snapshot.sessionId
      prevLevelRef.current = snapshot.level
      userToggledAxesRef.current = false
      userToggledStaleRef.current = false
      userToggledBreakdownRef.current = false
      clearHighlightTimer()
      setAxesOpen(snapshot.level !== 'ok')
      setStaleOpen(snapshot.level !== 'ok' && snapshot.axes.rot.topStaleItems.length > 0)
      setToolsOpen(false)
      setStaleExpandedAll(false)
      setFormulaOpen(false)
      setBreakdownOpen(defaultBreakdownOpen(snapshot))
      setHighlightColumn(null)
      setCompacting(false)
      setCompactError(null)
      return
    }
    if (snapshot.level === 'ok' && compactError !== null) {
      setCompactError(null)
    }
    if (prevLevelRef.current !== snapshot.level) {
      prevLevelRef.current = snapshot.level
      if (!userToggledAxesRef.current) setAxesOpen(snapshot.level !== 'ok')
      if (!userToggledStaleRef.current) setStaleOpen(snapshot.level !== 'ok' && snapshot.axes.rot.topStaleItems.length > 0)
    }
    // An untouched panel follows the heavy-base threshold upward only, so an
    // auto-expanded panel never collapses under the reader; a manual toggle wins.
    if (!userToggledBreakdownRef.current && defaultBreakdownOpen(snapshot)) setBreakdownOpen(true)
  }, [snapshot, clearHighlightTimer, compactError])

  const handleCompactNow = useCallback(async () => {
    if (compacting || onCompactNow === undefined) return
    setCompacting(true)
    setCompactError(null)
    try {
      const result = await onCompactNow()
      if (!mountedRef.current) return
      if (!result.ok) {
        setCompactError(
          result.error !== undefined && result.error.trim() !== ''
            ? t('contextHealth.footer.compactError', { message: result.error.trim() })
            : t('contextHealth.footer.compactUnavailable'),
        )
      }
    } catch (error: unknown) {
      if (!mountedRef.current) return
      const msg = error instanceof Error ? error.message : String(error)
      setCompactError(
        msg.trim() !== ''
          ? t('contextHealth.footer.compactError', { message: msg.trim() })
          : t('contextHealth.footer.compactUnavailable'),
      )
    } finally {
      if (mountedRef.current) setCompacting(false)
    }
  }, [compacting, onCompactNow, t])

  // Expand 3-axis diagnostics & briefly highlight border on top pill jump.
  useEffect(() => {
    if (expandSignal <= 0) return
    userToggledAxesRef.current = true
    setAxesOpen(true)
    setFlash(true)
    const timer = window.setTimeout(() => setFlash(false), 1_100)
    return () => { window.clearTimeout(timer) }
  }, [expandSignal])

  if (!hasRequests || snapshot === undefined) {
    return (
      <section
        id={CONTEXT_HEALTH_SECTION_ID}
        className={`${surface['surface']} ${styles['card']}`}
        aria-label={t('contextHealth.card.title')}
      >
        <div className={styles['cardHead']}>
          <h3 className={styles['cardTitle']}>{t('contextHealth.card.title')}</h3>
        </div>
        <p className={styles['emptyState']}>{t('contextHealth.card.empty')}</p>
      </section>
    )
  }

  const { composition, avoidableWaste, economics, axes, currency, pricingReliable } = snapshot
  const breakdown = composition.breakdown
  const windowTokens = Math.max(1, composition.contextWindow)
  const activePct = Math.min(100, (composition.activeTokens / windowTokens) * 100)
  // R2-a snapshots split the static base into system prompt + tool schemas (5 buckets);
  // older snapshots keep the merged system-and-tools bucket (4 buckets).
  const hasSplitStatic = composition.buckets.systemPromptTokens !== undefined
    && composition.buckets.toolsDefTokens !== undefined
  const sysPromptTokens = composition.buckets.systemPromptTokens ?? 0
  const toolsDefTokens = composition.buckets.toolsDefTokens ?? 0
  const sysPromptPct = hasSplitStatic ? Math.min(100, (sysPromptTokens / windowTokens) * 100) : 0
  const toolsDefPct = hasSplitStatic ? Math.min(100, (toolsDefTokens / windowTokens) * 100) : 0
  const sysPct = hasSplitStatic ? 0 : Math.min(100, (composition.buckets.systemAndToolsDefTokens / windowTokens) * 100)
  const chatPct = Math.min(100, (composition.buckets.conversationAndInjectedTokens / windowTokens) * 100)
  const reasoningPct = Math.min(100, (composition.buckets.activeReasoningTokens / windowTokens) * 100)
  const toolsPct = Math.min(100, (composition.buckets.toolCallsAndResultsTokens / windowTokens) * 100)
  const usedSumPct = sysPromptPct + toolsDefPct + sysPct + chatPct + reasoningPct + toolsPct
  const compactReservePct = Math.min(Math.max(0, 100 - usedSumPct), (composition.compactionHeadroomTokens / windowTokens) * 100)
  const outputReservePct = composition.compactionDeductsOutputReserve === false
    ? 0
    : Math.min(Math.max(0, 100 - usedSumPct - compactReservePct), (composition.outputReserveTokens / windowTokens) * 100)
  const freePct = Math.max(0, 100 - usedSumPct - compactReservePct - outputReservePct)
  const triggerPct = Math.min(96, Math.max(4, (composition.compactionTriggerTokens / windowTokens) * 100))

  const shareOfActive = (tokens: number): string =>
    composition.activeTokens > 0 ? `${formatPct(tokens / composition.activeTokens)}%` : '0%'

  const hasAvoidableWaste = pricingReliable
    && avoidableWaste.total !== null
    && avoidableWaste.total >= MIN_VISIBLE_WASTE
  const hasCacheWaste = pricingReliable
    && axes.locality.cacheWasteCost !== null
    && axes.locality.cacheWasteCost >= MIN_VISIBLE_WASTE

  const collapsibleTokens = composition.buckets.conversationAndInjectedTokens
    + composition.buckets.activeReasoningTokens
    + composition.buckets.toolCallsAndResultsTokens
  const isHealthyLightContext = level === 'ok'
    && (collapsibleTokens < MIN_COLLAPSIBLE_TOKENS_FOR_COMPACT_ADVICE
      || axes.pressure.effectivePressure < MIN_PRESSURE_FOR_HEALTHY_COMPACT_ADVICE)

  const painlessWindow = economics.painlessCompactionWindow?.active === true
    ? economics.painlessCompactionWindow
    : undefined

  const actionableBreakEvenTurns = !snapshot.materialityGateApplied
    && (!isHealthyLightContext || painlessWindow !== undefined)
    && economics.breakEvenTurns !== null
    && economics.breakEvenTurns <= BREAK_EVEN_DISPLAY_MAX_TURNS
    ? economics.breakEvenTurns
    : null

  const breakEvenHeadline = !pricingReliable && economics.breakEvenTurns === null
    ? (level === 'ok'
        ? t('contextHealth.kpi.breakEvenNa')
        : t('contextHealth.kpi.breakEvenUnpricedVal'))
    : actionableBreakEvenTurns === null
      ? t('contextHealth.kpi.breakEvenNa')
      : actionableBreakEvenTurns <= 5
        ? t('contextHealth.kpi.breakEvenFastVal', { turns: String(actionableBreakEvenTurns) })
        : t('contextHealth.kpi.breakEvenMediumVal', { turns: String(actionableBreakEvenTurns) })

  const breakEvenAdvice = !pricingReliable && economics.breakEvenTurns === null
    ? t('contextHealth.kpi.breakEvenUnpriced')
    : actionableBreakEvenTurns === null
      ? t('contextHealth.kpi.breakEvenSlow')
      : actionableBreakEvenTurns <= 5
        ? t('contextHealth.kpi.breakEvenFast', { turns: String(actionableBreakEvenTurns) })
        : t('contextHealth.kpi.breakEvenMedium', { turns: String(actionableBreakEvenTurns) })

  const sourceLabel = economics.breakEvenBreakdown?.retainRatioSource === 'session-history'
    ? t('contextHealth.kpi.sourceHistory')
    : t('contextHealth.kpi.sourceDefault')

  const formulaText = economics.breakEvenBreakdown === null
    ? ''
    : economics.breakEvenTurns !== null
      && economics.breakEvenBreakdown.estimatedCapex !== null
      && economics.breakEvenBreakdown.estimatedSavingPerTurn !== null
      && currency !== null
      ? t('contextHealth.kpi.formulaDetail', {
          capex: formatHealthAmount(economics.breakEvenBreakdown.estimatedCapex, currency, { preciseSmall: true }),
          saving: formatHealthAmount(economics.breakEvenBreakdown.estimatedSavingPerTurn, currency, { preciseSmall: true }),
          turns: String(economics.breakEvenTurns),
          active: formatTokens(composition.activeTokens),
          post: formatTokens(economics.breakEvenBreakdown.estimatedPostTokens),
          source: sourceLabel,
        })
      : t('contextHealth.kpi.formulaUnpriced', {
          active: formatTokens(composition.activeTokens),
          post: formatTokens(economics.breakEvenBreakdown.estimatedPostTokens),
          source: sourceLabel,
        })

  const localityDetail = axes.locality.level === 'critical'
    ? t('contextHealth.axis.locality.detailCritical')
    : axes.locality.level === 'warn'
      ? t('contextHealth.axis.locality.detailWarn')
      : t('contextHealth.axis.locality.detailOk')

  const isIntraTurnRot = axes.rot.basis === 'intra-turn'
  const intraTurnSteps = axes.rot.intraTurnStepAgeTurns ?? 10

  const rotDetail = axes.rot.level === 'critical'
    ? (isIntraTurnRot
        ? t('contextHealth.axis.rot.detailCriticalIntraTurn', { steps: String(intraTurnSteps) })
        : t('contextHealth.axis.rot.detailCritical'))
    : axes.rot.level === 'warn'
      ? (isIntraTurnRot
          ? t('contextHealth.axis.rot.detailWarnIntraTurn', { steps: String(intraTurnSteps) })
          : t('contextHealth.axis.rot.detailWarn', { tau: String(axes.rot.graceTurnsTau) }))
      : t('contextHealth.axis.rot.detailOk', {
          tau: String(axes.rot.graceTurnsTau),
          steps: String(intraTurnSteps),
        })

  const pressureDetail = axes.pressure.level === 'critical'
    ? t('contextHealth.axis.pressure.detailCritical')
    : axes.pressure.level === 'warn'
      ? (axes.pressure.latestCompactionPageFaults >= 2 && axes.pressure.effectivePressure < 0.75
          ? t('contextHealth.axis.pressure.detailWarnFault', { count: String(axes.pressure.latestCompactionPageFaults) })
          : t('contextHealth.axis.pressure.detailWarnPressure'))
      : t('contextHealth.axis.pressure.detailOk')

  const pressureSecondary = axes.pressure.latestCompactionPageFaults >= 2
    ? t('contextHealth.axis.pressure.secondaryFaults', { count: String(axes.pressure.latestCompactionPageFaults) })
    : t('contextHealth.axis.pressure.secondarySpare', { tokens: formatTokens(economics.tokensToTrigger) })

  const isLowPressureRotOnly = snapshot.triggerReason === 'axis-rot'
    && axes.pressure.effectivePressure < LOW_PRESSURE_ROT_ADVICE_THRESHOLD
  const adviceToneClass = toneClassOf(isLowPressureRotOnly && level === 'critical' ? 'warn' : level)

  /**
   * One main-legend entry. With a second-level breakdown available it becomes a
   * lightweight button that opens the panel and highlights the matching column;
   * without one it stays a plain span so no dead control is rendered.
   */
  const legendItem = (
    dotClass: string,
    label: string,
    tokens: number,
    column: BreakdownColumn,
  ): ReactNode => {
    const content = (
      <>
        <span className={`${styles['legendDot'] ?? ''} ${dotClass}`} aria-hidden="true" />
        {label} <b>{formatTokens(tokens)}</b> ({shareOfActive(tokens)})
      </>
    )
    if (breakdown === undefined) {
      return <span className={styles['legendItem']}>{content}</span>
    }
    return (
      <button
        type="button"
        className={`${styles['legendItem'] ?? ''} ${styles['legendBtn'] ?? ''}`}
        onClick={() => { openBreakdownColumn(column) }}
      >
        {content}
      </button>
    )
  }

  return (
    <section
      id={CONTEXT_HEALTH_SECTION_ID}
      className={`${surface['surface']} ${styles['card']} ${flash ? (styles['cardFlash'] ?? '') : ''}`}
      aria-label={t('contextHealth.card.title')}
    >
      {/* Header row */}
      <div className={styles['cardHead']}>
        <div className={styles['cardTitleGroup']}>
          <h3 className={styles['cardTitle']}>
            {t('contextHealth.card.headingWithUsage', {
              active: formatTokens(composition.activeTokens),
              window: formatTokens(composition.contextWindow),
              pct: activePct.toFixed(1),
            })}
          </h3>
          <span className={`${styles['levelBadge']} ${badgeClassOf(level)}`}>
            {t(`contextHealth.level.${level}`)}
          </span>
          <span className={styles['reasonChip']}>{reasonTextOf(snapshot, t)}</span>
          {snapshot.isStreamingStale && (
            <span className={styles['metaTag']}>{t('contextHealth.card.streamingStale')}</span>
          )}
          {composition.source === 'heuristic-fallback' && (
            <span className={styles['metaTag']}>{t('contextHealth.card.heuristicFallback')}</span>
          )}
        </div>

        <div className={styles['cardActions']}>
          {breakdown !== undefined && (
            <button
              type="button"
              className={styles['toggleBtn']}
              aria-expanded={breakdownOpen}
              onClick={() => {
                userToggledBreakdownRef.current = true
                setBreakdownOpen(prev => !prev)
              }}
            >
              <span>{t('contextHealth.toggle.breakdown')}</span>
              <span aria-hidden="true">{breakdownOpen ? '▴' : '▾'}</span>
            </button>
          )}
          <button
            type="button"
            className={styles['toggleBtn']}
            aria-expanded={axesOpen}
            onClick={() => {
              userToggledAxesRef.current = true
              setAxesOpen(prev => !prev)
            }}
          >
            <span>{t('contextHealth.toggle.axes')}</span>
            <span aria-hidden="true">{axesOpen ? '▴' : '▾'}</span>
          </button>
          <button
            type="button"
            className={styles['toggleBtn']}
            aria-expanded={staleOpen}
            onClick={() => {
              userToggledStaleRef.current = true
              setStaleOpen(prev => !prev)
            }}
          >
            <span>{t('contextHealth.toggle.staleTop', { count: String(axes.rot.staleCount) })}</span>
            <span aria-hidden="true">{staleOpen ? '▴' : '▾'}</span>
          </button>
          {snapshot.toolAttribution !== undefined && (snapshot.toolAttribution.totalCalls > 0 || snapshot.toolAttribution.items.length > 0) && (
            <button
              type="button"
              className={styles['toggleBtn']}
              aria-expanded={toolsOpen}
              data-context-health-tools-toggle
              onClick={() => {
                setToolsOpen(prev => {
                  const next = !prev
                  if (next) pendingToolsScrollRef.current = true
                  return next
                })
              }}
            >
              <span>{t('contextHealth.toggle.tools', { count: String(snapshot.toolAttribution.totalCalls) })}</span>
              <span aria-hidden="true">{toolsOpen ? '▴' : '▾'}</span>
            </button>
          )}
        </div>
      </div>

      {isTreeScope && (
        <p className={styles['scopeBanner']}>{t('contextHealth.card.mainSessionScopeNote')}</p>
      )}

      {/* 1. Stacked context occupancy bar with T_trigger dashed marker and reserve hatches */}
      <div className={styles['barWrap']}>
        <CompactionTriggerLabel
          composition={composition}
          windowTokens={windowTokens}
          triggerPct={triggerPct}
          t={t}
        />
        <div className={styles['barTrack']} role="img" aria-label={t('contextHealth.card.title')}>
          {hasSplitStatic ? (
            <>
              <div className={styles['segSystemPrompt']} style={{ width: `${sysPromptPct.toFixed(2)}%` }} title={t('contextHealth.bar.systemPrompt')} />
              <div className={styles['segToolsDef']} style={{ width: `${toolsDefPct.toFixed(2)}%` }} title={t('contextHealth.bar.toolsDef')} />
              <div className={styles['segChat']} style={{ width: `${chatPct.toFixed(2)}%` }} title={t('contextHealth.bar.chatAndInjected')} />
              <div className={styles['segReasoning']} style={{ width: `${reasoningPct.toFixed(2)}%` }} title={t('contextHealth.bar.reasoning')} />
              <div className={styles['segTools']} style={{ width: `${toolsPct.toFixed(2)}%` }} title={t('contextHealth.bar.tools')} />
            </>
          ) : (
            <>
              <div className={styles['segSystem']} style={{ width: `${sysPct.toFixed(2)}%` }} title={t('contextHealth.bar.system')} />
              <div className={styles['segChat']} style={{ width: `${chatPct.toFixed(2)}%` }} title={t('contextHealth.bar.chat')} />
              <div className={styles['segReasoning']} style={{ width: `${reasoningPct.toFixed(2)}%` }} title={t('contextHealth.bar.reasoning')} />
              <div className={styles['segTools']} style={{ width: `${toolsPct.toFixed(2)}%` }} title={t('contextHealth.bar.tools')} />
            </>
          )}
          <div className={styles['segFree']} style={{ width: `${freePct.toFixed(2)}%` }} title={t('contextHealth.bar.free')} />
          <div className={styles['segCompactReserve']} style={{ width: `${compactReservePct.toFixed(2)}%` }} title={t('contextHealth.bar.reserve')} />
          <div className={styles['segOutputReserve']} style={{ width: `${outputReservePct.toFixed(2)}%` }} title={t('contextHealth.bar.reserve')} />
        </div>
        <div className={styles['triggerLine']} style={{ left: `${triggerPct.toFixed(1)}%` }} aria-hidden="true" />
      </div>

      {/* Composition legend */}
      <div className={styles['legend']}>
        {hasSplitStatic ? (
          <>
            {legendItem(styles['segSystemPrompt'] ?? '', t('contextHealth.bar.systemPrompt'), sysPromptTokens, 'fixed')}
            {legendItem(styles['segToolsDef'] ?? '', t('contextHealth.bar.toolsDef'), toolsDefTokens, 'fixed')}
            {legendItem(styles['segChat'] ?? '', t('contextHealth.bar.chatAndInjected'), composition.buckets.conversationAndInjectedTokens, 'dynamic')}
            {composition.buckets.activeReasoningTokens > 0
              && legendItem(styles['segReasoning'] ?? '', t('contextHealth.bar.reasoning'), composition.buckets.activeReasoningTokens, 'dynamic')}
            {legendItem(styles['segTools'] ?? '', t('contextHealth.bar.tools'), composition.buckets.toolCallsAndResultsTokens, 'dynamic')}
          </>
        ) : (
          <>
            {legendItem(styles['segSystem'] ?? '', t('contextHealth.bar.system'), composition.buckets.systemAndToolsDefTokens, 'fixed')}
            {legendItem(styles['segChat'] ?? '', t('contextHealth.bar.chat'), composition.buckets.conversationAndInjectedTokens, 'dynamic')}
            {composition.buckets.activeReasoningTokens > 0
              && legendItem(styles['segReasoning'] ?? '', t('contextHealth.bar.reasoning'), composition.buckets.activeReasoningTokens, 'dynamic')}
            {legendItem(styles['segTools'] ?? '', t('contextHealth.bar.tools'), composition.buckets.toolCallsAndResultsTokens, 'dynamic')}
          </>
        )}
        <span className={styles['legendItem']}>
          <span className={`${styles['legendSwatch']} ${styles['segCompactReserve']}`} aria-hidden="true" />
          {t('contextHealth.bar.reserve')}
        </span>
      </div>

      {/* Latest significant static-base change — always visible, independent of the fold state */}
      {breakdown?.lastStaticShift !== undefined && (
        <LastStaticShiftBanner shift={breakdown.lastStaticShift} t={t} />
      )}

      {/* Second-level composition breakdown (two columns) */}
      {breakdownOpen && breakdown !== undefined && (
        <ContextCompositionDetailPanel
          key={snapshot.sessionId}
          composition={composition}
          breakdown={breakdown}
          staleCount={axes.rot.staleCount}
          staleTokens={axes.rot.staleTokens}
          highlightColumn={highlightColumn}
          {...(axes.rot.staleCount > 0
            ? {
                onOpenStale: (): void => {
                  userToggledStaleRef.current = true
                  setStaleOpen(true)
                },
              }
            : {})}
          t={t}
        />
      )}

      {/* 2. Three decision KPI cards */}
      <div className={styles['kpiGrid']}>
        <div className={styles['kpiCard']}>
          <div className={styles['kpiTop']}>
            <span>{t('contextHealth.kpi.avoidableWaste')}</span>
            {hasAvoidableWaste && avoidableWaste.shareOfSessionCost !== null && (
              <span className={`${styles['axisPrimary']} ${badgeClassOf(level)}`}>
                {t('contextHealth.kpi.wasteShare', { pct: formatPct(avoidableWaste.shareOfSessionCost) })}
              </span>
            )}
          </div>
          <div className={`${styles['kpiValue']} ${toneClassOf(level)}`}>
            {pricingReliable ? formatHealthAmount(avoidableWaste.total, currency) : '—'}
          </div>
          <div className={styles['kpiSub']}>
            {pricingReliable
              ? (hasAvoidableWaste
                  ? t('contextHealth.kpi.wasteBreak', {
                      cache: formatHealthAmount(avoidableWaste.cacheWasteCost, currency),
                      stale: formatHealthAmount(avoidableWaste.staleDragCost, currency),
                      retry: formatHealthAmount(avoidableWaste.failedRetryCost, currency),
                    })
                  : t('contextHealth.kpi.wasteNone'))
              : t('contextHealth.kpi.unpriced')}
          </div>
        </div>

        <div className={styles['kpiCard']}>
          <div className={styles['kpiTop']}>
            <span>
              {pricingReliable && economics.turnFloorCost !== null
                ? t('contextHealth.kpi.turnFloor')
                : t('contextHealth.kpi.turnFloorTokens')}
            </span>
            <span className={styles['metaTag']}>
              {t('contextHealth.kpi.effectivePressure', { pct: formatPct(axes.pressure.effectivePressure) })}
            </span>
          </div>
          <div className={`${styles['kpiValue']} ${toneClassOf(axes.pressure.level)}`}>
            {pricingReliable && economics.turnFloorCost !== null
              ? t('contextHealth.kpi.perTurn', {
                  amount: formatHealthAmount(economics.turnFloorCost, currency, { preciseSmall: true }),
                })
              : t('contextHealth.kpi.perTurnTokens', {
                  tokens: formatTokens(composition.activeTokens),
                })}
          </div>
          <div className={styles['kpiSub']}>
            {t('contextHealth.kpi.tokensToTrigger', { tokens: formatTokens(economics.tokensToTrigger) })}
            {economics.estimatedTurnsToTrigger !== null
              && economics.estimatedTurnsToTrigger <= TURNS_TO_TRIGGER_DISPLAY_MAX
              ? t('contextHealth.kpi.turnsToTrigger', { turns: String(economics.estimatedTurnsToTrigger) })
              : ''}
          </div>
        </div>

        <div className={styles['kpiCard']}>
          <div className={styles['kpiTop']}>
            <span className={styles['kpiTitleGroup']}>
              <span>{t('contextHealth.kpi.breakEven')}</span>
              {painlessWindow !== undefined && (
                <>
                  <span
                    className={styles['painlessBadge']}
                    data-painless-compaction-window="active"
                  >
                    {t('contextHealth.kpi.painlessBadge')}
                  </span>
                  <HoverHint
                    label={t('contextHealth.kpi.painlessHint', {
                      idle: formatDuration(painlessWindow.idleMs),
                      threshold: formatDuration(painlessWindow.missFromMs),
                    })}
                    side="top"
                    maxWidth={300}
                  >
                    <button
                      type="button"
                      className={styles['inlineHelpBtn']}
                      aria-label={t('contextHealth.kpi.painlessHintAria')}
                    >
                      ?
                    </button>
                  </HoverHint>
                </>
              )}
            </span>
            {economics.breakEvenBreakdown !== null && (
              <button
                type="button"
                className={styles['formulaBtn']}
                aria-expanded={formulaOpen}
                onClick={() => setFormulaOpen(prev => !prev)}
              >
                {t('contextHealth.kpi.formulaToggle')} {formulaOpen ? '▴' : '▾'}
              </button>
            )}
          </div>
          <div className={styles['kpiValue']}>
            {breakEvenHeadline}
          </div>
          <div className={styles['kpiSub']}>{breakEvenAdvice}</div>
        </div>
      </div>

      {/* Expandable break-even estimate breakdown */}
      {formulaOpen && formulaText !== '' && (
        <div className={styles['formulaBox']}>
          {formulaText}
          {economics.breakEvenBreakdown?.cachePenaltyWaived === true && (
            <> · {t('contextHealth.kpi.formulaPainlessWaived')}</>
          )}
        </div>
      )}

      {/* 3. Collapsible diagnostic details */}
      {axesOpen && (
        <div className={styles['axesGrid']}>
          <div className={styles['axisCard']}>
            <div className={styles['axisHead']}>
              <span className={styles['axisTitleGroup']}>
                <span className={styles['axisTitle']}>{t('contextHealth.axis.locality.title')}</span>
                {axes.locality.cacheIdleExpiryMs !== undefined && (
                  <HoverHint
                    label={axes.locality.cacheIdleExpirySource === 'fitted'
                      ? t('contextHealth.axis.locality.ttlFittedHint', {
                          threshold: formatDuration(axes.locality.cacheIdleExpiryMs),
                        })
                      : t('contextHealth.axis.locality.ttlFallbackHint', {
                          threshold: formatDuration(axes.locality.cacheIdleExpiryMs),
                        })}
                    side="top"
                    maxWidth={280}
                  >
                    <button
                      type="button"
                      className={styles['inlineHelpBtn']}
                      aria-label={t('contextHealth.axis.locality.ttlHintAria')}
                    >
                      ?
                    </button>
                  </HoverHint>
                )}
              </span>
              <span className={`${styles['axisPrimary']} ${badgeClassOf(axes.locality.level)}`}>
                {axes.locality.recentAvgPrefixRetention !== null
                  ? t('contextHealth.axis.locality.primary', { pct: formatPct(axes.locality.recentAvgPrefixRetention) })
                  : t('contextHealth.axis.locality.primaryNone')}
              </span>
            </div>
            <div className={`${styles['axisSecondary']} ${toneClassOf(axes.locality.level)}`}>
              {pricingReliable
                ? (hasCacheWaste
                    ? t('contextHealth.axis.locality.secondary', {
                        amount: formatHealthAmount(axes.locality.cacheWasteCost, currency),
                      })
                    : t('contextHealth.axis.locality.secondaryNone'))
                : t('contextHealth.axis.locality.secondaryTurns', { count: String(axes.locality.steadyTurnCount) })}
            </div>
            <p className={styles['axisDetail']}>{localityDetail}</p>
          </div>

          <div className={styles['axisCard']}>
            <div className={styles['axisHead']}>
              <span className={styles['axisTitle']}>
                {t('contextHealth.axis.rot.title')}
              </span>
              <span className={`${styles['axisPrimary']} ${badgeClassOf(axes.rot.level)}`}>
                {axes.rot.staleTaxRatio !== null
                  ? t('contextHealth.axis.rot.primaryTax', { pct: formatPct(axes.rot.staleTaxRatio) })
                  : t('contextHealth.axis.rot.primaryRot', { pct: formatPct(axes.rot.rotRatio) })}
              </span>
            </div>
            <div className={`${styles['axisSecondary']} ${toneClassOf(axes.rot.level)}`}>
              {axes.rot.staleTokens > 0
                ? (axes.rot.staleTaxRatio !== null
                    ? t('contextHealth.axis.rot.secondary', {
                        pct: formatPct(axes.rot.rotRatio),
                        tokens: formatTokens(axes.rot.staleTokens),
                      })
                    : t('contextHealth.axis.rot.secondaryTokens', {
                        tokens: formatTokens(axes.rot.staleTokens),
                      }))
                : t('contextHealth.axis.rot.secondaryNone')}
            </div>
            <p className={styles['axisDetail']}>{rotDetail}</p>
          </div>

          <div className={styles['axisCard']}>
            <div className={styles['axisHead']}>
              <span className={styles['axisTitle']}>{t('contextHealth.axis.pressure.title')}</span>
              <span className={`${styles['axisPrimary']} ${badgeClassOf(axes.pressure.level)}`}>
                {t('contextHealth.axis.pressure.primary', { pct: formatPct(axes.pressure.effectivePressure) })}
              </span>
            </div>
            <div className={`${styles['axisSecondary']} ${toneClassOf(axes.pressure.level)}`}>
              {pressureSecondary}
            </div>
            <p className={styles['axisDetail']}>{pressureDetail}</p>
          </div>
        </div>
      )}

      {/* 4. Collapsible heavy old tool outputs (metadata only, zero body) */}
      {staleOpen && (
        <div className={styles['stalePanel']}>
          <div className={styles['staleHeader']}>
            <span>
              {isIntraTurnRot
                ? t('contextHealth.stale.headerIntraTurn', {
                    steps: String(intraTurnSteps),
                    count: String(axes.rot.staleCount),
                  })
                : t('contextHealth.stale.header', {
                    tau: String(axes.rot.graceTurnsTau),
                    count: String(axes.rot.staleCount),
                  })}
            </span>
            <span className={`${styles['staleTotal']} ${toneClassOf(axes.rot.level)}`}>
              {pricingReliable && axes.rot.staleDragCost !== null
                ? t('contextHealth.stale.totalCost', {
                    amount: formatHealthAmount(axes.rot.staleDragCost, currency),
                  })
                : t('contextHealth.stale.totalTokens', { tokens: formatTokens(axes.rot.staleTokens) })}
            </span>
          </div>
          {axes.rot.topStaleItems.length === 0
            ? (
                <div className={styles['staleEmpty']}>
                  {t('contextHealth.stale.empty', {
                    tau: String(axes.rot.graceTurnsTau),
                    steps: String(intraTurnSteps),
                  })}
                </div>
              )
            : (
                <>
                  <div className={styles['staleList']}>
                    {(staleExpandedAll ? axes.rot.topStaleItems : axes.rot.topStaleItems.slice(0, 3)).map((item, idx) => {
                      const callId = item.callId
                      const canInspect = onInspectCall !== undefined && callId !== undefined && callId !== ''
                      return (
                        <div key={`${callId ?? item.toolName}-${item.targetSummary}-${String(idx)}`} className={styles['staleRow']}>
                          <div className={styles['staleLeft']}>
                            <span className={styles['staleRank']}>{idx + 1}</span>
                            <span className={styles['staleTool']}>{item.toolName}</span>
                            <HoverHint label={item.targetSummary} side="top" maxWidth={420}>
                              <span className={styles['staleTarget']}>{item.targetSummary}</span>
                            </HoverHint>
                          </div>
                          <div className={styles['staleRight']}>
                            <span className={styles['staleMeta']}>
                              {item.overAgeTurns < item.stayedTurns
                                ? t('contextHealth.stale.metaBilled', {
                                    size: formatTokens(item.estimatedTokens),
                                    stayed: String(item.stayedTurns),
                                    overAge: String(item.overAgeTurns),
                                  })
                                : t('contextHealth.stale.meta', {
                                    size: formatTokens(item.estimatedTokens),
                                    stayed: String(item.stayedTurns),
                                  })}
                            </span>
                            {pricingReliable && item.dragCost !== null && (
                              <span className={`${styles['staleCost']} ${toneClassOf(axes.rot.level)}`}>
                                {t('contextHealth.stale.dragCost', {
                                  amount: formatHealthAmount(item.dragCost, currency),
                                })}
                              </span>
                            )}
                            {canInspect && (
                              <button
                                type="button"
                                className={styles['staleInspectBtn']}
                                title={t('contextHealth.stale.inspectTitle')}
                                onClick={() => onInspectCall(callId, item.seq)}
                              >
                                {t('contextHealth.stale.inspect')}
                              </button>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                  {axes.rot.topStaleItems.length > 3 && (
                    <div className={styles['staleFooter']}>
                      <button
                        type="button"
                        className={styles['staleMoreBtn']}
                        aria-expanded={staleExpandedAll}
                        onClick={() => setStaleExpandedAll(prev => !prev)}
                      >
                        {staleExpandedAll
                          ? t('contextHealth.stale.showLess')
                          : (axes.rot.staleCount > axes.rot.topStaleItems.length
                              ? t('contextHealth.stale.showMoreCapped', {
                                  shown: String(axes.rot.topStaleItems.length),
                                  total: String(axes.rot.staleCount),
                                })
                              : t('contextHealth.stale.showMore', {
                                  rest: String(axes.rot.topStaleItems.length - 3),
                                }))}
                      </button>
                    </div>
                  )}
                </>
              )}
        </div>
      )}

      {/* 5. Expandable per-session Tool / MCP context re-read token ranking */}
      {toolsOpen && snapshot.toolAttribution !== undefined && (
        <div ref={toolsPanelRef} className={styles['toolsSectionWrap']}>
          <ToolAttributionPanel
            variant="session"
            resetKey={snapshot.sessionId}
            currency={currency}
            items={snapshot.toolAttribution.items}
            rereadTokens={snapshot.toolAttribution.rereadTokens}
            {...(snapshot.toolAttribution.schemaTokensBySource !== undefined
              ? { schemaTokensBySource: snapshot.toolAttribution.schemaTokensBySource }
              : {})}
            {...(onInspectCall !== undefined ? { onInspectCall } : {})}
            t={t}
          />
        </div>
      )}

      {/* Footer action advice */}
      <div className={styles['footer']}>
        <div className={styles['footerMain']}>
          <span className={`${styles['advice']} ${adviceToneClass}`}>{adviceTextOf(snapshot, t)}</span>
          {compactError !== null && (
            <span className={styles['compactError']} role="alert">{compactError}</span>
          )}
        </div>
        <div className={styles['footerActions']}>
          {(compacting || (onCompactNow !== undefined && shouldOfferManualCompact(snapshot))) && (
            <button
              type="button"
              className={`${styles['compactNowBtn']} ${level === 'critical' ? (styles['compactNowBtnCritical'] ?? '') : (styles['compactNowBtnWarn'] ?? '')}`}
              title={t('contextHealth.footer.compactNowTitle')}
              disabled={compacting}
              aria-busy={compacting || undefined}
              onClick={() => { void handleCompactNow() }}
            >
              {compacting ? t('contextHealth.footer.compacting') : t('contextHealth.footer.compactNow')}
            </button>
          )}
          <BasisMethodologyHint
            tau={String(axes.rot.graceTurnsTau)}
            steps={String(intraTurnSteps)}
            t={t}
          />
        </div>
      </div>
    </section>
  )
})
