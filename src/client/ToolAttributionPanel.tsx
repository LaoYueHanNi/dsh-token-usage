/**
 * Minimal Tool / MCP context re-read token ranking panel with on-demand
 * deep-dive modal on row click.
 *
 * Shared by the Global Context Checkup overview and single-session
 * `ContextHealthCard`. The card itself renders only sanitized tool/source names
 * and cumulative context re-read tokens; clicking any row opens a compact
 * `<dialog>` showing single-call peak re-read, output/retention stats, size
 * distribution, and top contributing sessions or turns.
 *
 * @module token-usage/client/ToolAttributionPanel
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  DisplayCurrency,
  ToolAttributionCallRef,
  ToolAttributionItem,
  ToolAttributionSessionRef,
  ToolAttributionSizeBuckets,
  ToolDefGroupKind,
} from '../wire.ts'
import { COST_SUB_CENT_THRESHOLD, COST_ZERO_EPSILON, formatTokens } from './format.ts'
import { HoverHint } from './HoverHint.tsx'
import { useFloatingOverlay } from './use-floating-overlay.ts'
import shared from './PricingDialog.module.css'
import styles from './ToolAttributionPanel.module.css'

/** Grouping mode inside the ranking list. */
export type ToolAttributionGroupBy = 'tool' | 'source'

/** Source origin filter chip. */
export type ToolAttributionSourceFilter = 'all' | ToolDefGroupKind

interface RankedCallRef extends ToolAttributionCallRef {
  readonly toolName?: string
}

interface RankedRereadRow {
  readonly key: string
  readonly displayName: string
  readonly sourceKind: ToolDefGroupKind
  readonly sourceLabel: string
  readonly calls: number
  readonly schemaTokens?: number
  readonly rereadTokens: number
  readonly rereadCost: number | null
  readonly peakRereadTokens?: number
  readonly peakRereadOutTokens?: number
  readonly peakRereadTurns?: number
  readonly totalOutTokens: number
  readonly avgOutTokens: number
  readonly peakOutTokens: number
  readonly avgRetainedTurns: number
  readonly peakRetainedTurns?: number
  readonly sizeBuckets: ToolAttributionSizeBuckets
  readonly topCalls?: readonly RankedCallRef[]
  readonly topSessions?: readonly ToolAttributionSessionRef[]
}

const FILTER_OPTIONS: readonly ToolAttributionSourceFilter[] = ['all', 'mcp', 'builtin', 'plugin']
const BUCKET_LABELS = ['<2K', '2–8K', '8–20K', '20K+'] as const
const GLOBAL_DEFAULT_LIMIT = 10
const SESSION_DEFAULT_LIMIT = 8

function formatCostAmount(amount: number | null, currency: DisplayCurrency | null, preciseSmall: boolean): string | null {
  if (amount === null || currency === null || !Number.isFinite(amount)) return null
  const symbol = currency === 'USD' ? '$' : '￥'
  const abs = Math.abs(amount)
  if (abs <= COST_ZERO_EPSILON) return `${symbol}0.00`
  if (preciseSmall) {
    if (abs < 0.001) return `<${symbol}0.001`
    const digits = abs < 0.1 ? 3 : 2
    return `${symbol}${abs.toFixed(digits)}`
  }
  if (abs < COST_SUB_CENT_THRESHOLD) return `<${symbol}0.01`
  return `${symbol}${abs.toFixed(2)}`
}

function formatOneDecimal(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  const fixed = value.toFixed(1)
  return fixed.endsWith('.0') ? fixed.slice(0, -2) : fixed
}

function shortSessionId(sessionId: string): string {
  return sessionId.length > 8 ? `${sessionId.slice(0, 8)}…` : sessionId
}

function sourceLabelOf(
  row: { readonly sourceKind: ToolDefGroupKind; readonly serverName?: string | undefined },
  t: TranslateNS<'token-usage'>,
): string {
  if (row.sourceKind === 'mcp') {
    return row.serverName !== undefined && row.serverName !== ''
      ? t('toolAttr.source.mcpPrefix', { server: row.serverName })
      : t('toolAttr.source.mcpUnknown')
  }
  if (row.sourceKind === 'builtin') return t('toolAttr.source.builtin')
  return t('toolAttr.source.plugin')
}

function sourceDotClassOf(kind: ToolDefGroupKind): string {
  if (kind === 'mcp') return styles['dotMcp'] ?? ''
  if (kind === 'plugin') return styles['dotPlugin'] ?? ''
  return styles['dotBuiltin'] ?? ''
}

function sourceBarClassOf(kind: ToolDefGroupKind): string {
  if (kind === 'mcp') return styles['barMcp'] ?? ''
  if (kind === 'plugin') return styles['barPlugin'] ?? ''
  return styles['barBuiltin'] ?? ''
}

function foldItemsBySource(
  items: readonly ToolAttributionItem[],
  schemaTokensBySource: Readonly<Record<string, number>> | undefined,
  sourceTopSessions: Readonly<Record<string, readonly ToolAttributionSessionRef[]>> | undefined,
  t: TranslateNS<'token-usage'>,
): RankedRereadRow[] {
  const bySource = new Map<string, {
    sourceId: string
    sourceKind: ToolDefGroupKind
    serverName?: string
    calls: number
    schemaSum: number
    rereadTokens: number
    pricedCostSum: number
    hasPricedCost: boolean
    peakRereadTokens?: number
    peakRereadOutTokens?: number
    peakRereadTurns?: number
    totalOutTokens: number
    peakOutTokens: number
    retainedTurnsSum: number
    peakRetainedTurns?: number
    buckets: [number, number, number, number]
    callsList: RankedCallRef[]
    sessionMap: Map<string, {
      sessionId: string
      title?: string
      calls: number
      rereadTokens: number
      peakRereadTokens?: number
      pricedCostSum: number
      hasPricedCost: boolean
    }>
  }>()

  for (const item of items) {
    let acc = bySource.get(item.sourceId)
    if (acc === undefined) {
      acc = {
        sourceId: item.sourceId,
        sourceKind: item.sourceKind,
        ...(item.serverName !== undefined ? { serverName: item.serverName } : {}),
        calls: 0,
        schemaSum: 0,
        rereadTokens: 0,
        pricedCostSum: 0,
        hasPricedCost: false,
        totalOutTokens: 0,
        peakOutTokens: 0,
        retainedTurnsSum: 0,
        buckets: [0, 0, 0, 0],
        callsList: [],
        sessionMap: new Map(),
      }
      bySource.set(item.sourceId, acc)
    }

    acc.calls += item.calls
    acc.schemaSum += item.schemaTokens ?? 0
    acc.rereadTokens += item.rereadTokens
    if (item.rereadCost !== null) {
      acc.pricedCostSum += item.rereadCost
      acc.hasPricedCost = true
    }
    if (item.peakRereadTokens !== undefined && (
      acc.peakRereadTokens === undefined
      || item.peakRereadTokens > acc.peakRereadTokens
      || (item.peakRereadTokens === acc.peakRereadTokens && (item.peakRereadOutTokens ?? 0) > (acc.peakRereadOutTokens ?? 0))
    )) {
      acc.peakRereadTokens = item.peakRereadTokens
      if (item.peakRereadOutTokens !== undefined) {
        acc.peakRereadOutTokens = item.peakRereadOutTokens
      } else {
        delete acc.peakRereadOutTokens
      }
      if (item.peakRereadTurns !== undefined) {
        acc.peakRereadTurns = item.peakRereadTurns
      } else {
        delete acc.peakRereadTurns
      }
    }
    acc.totalOutTokens += item.totalOutTokens
    if (item.peakOutTokens > acc.peakOutTokens) acc.peakOutTokens = item.peakOutTokens
    acc.retainedTurnsSum += item.retainedTurnsSum
    if (item.peakRetainedTurns !== undefined && (acc.peakRetainedTurns === undefined || item.peakRetainedTurns > acc.peakRetainedTurns)) {
      acc.peakRetainedTurns = item.peakRetainedTurns
    }
    acc.buckets[0] += item.sizeBuckets[0]
    acc.buckets[1] += item.sizeBuckets[1]
    acc.buckets[2] += item.sizeBuckets[2]
    acc.buckets[3] += item.sizeBuckets[3]
    if (item.topCalls !== undefined) {
      for (const call of item.topCalls) {
        acc.callsList.push({ ...call, toolName: item.toolName })
      }
    }
    if (item.topSessions !== undefined) {
      for (const ref of item.topSessions) {
        const prev = acc.sessionMap.get(ref.sessionId)
        if (prev === undefined) {
          acc.sessionMap.set(ref.sessionId, {
            sessionId: ref.sessionId,
            ...(ref.title !== undefined ? { title: ref.title } : {}),
            calls: ref.calls,
            rereadTokens: ref.rereadTokens,
            ...(ref.peakRereadTokens !== undefined ? { peakRereadTokens: ref.peakRereadTokens } : {}),
            pricedCostSum: ref.rereadCost ?? 0,
            hasPricedCost: ref.rereadCost !== null,
          })
        } else {
          prev.calls += ref.calls
          prev.rereadTokens += ref.rereadTokens
          if (ref.peakRereadTokens !== undefined && (prev.peakRereadTokens === undefined || ref.peakRereadTokens > prev.peakRereadTokens)) {
            prev.peakRereadTokens = ref.peakRereadTokens
          }
          if (ref.rereadCost !== null) {
            prev.pricedCostSum += ref.rereadCost
            prev.hasPricedCost = true
          }
        }
      }
    }
  }

  return [...bySource.values()].map((acc): RankedRereadRow => {
    const label = sourceLabelOf({ sourceKind: acc.sourceKind, serverName: acc.serverName }, t)
    const schemaOverride = schemaTokensBySource?.[acc.sourceId]
    const resolvedSchema = schemaOverride !== undefined && schemaOverride > 0
      ? schemaOverride
      : (acc.schemaSum > 0 ? acc.schemaSum : undefined)
    const topCalls = acc.callsList.length > 0
      ? acc.callsList
          .slice()
          .sort((a, b) => (b.rereadTokens - a.rereadTokens) || (b.outTokens - a.outTokens))
          .slice(0, 3)
      : undefined
    const authoritativeSessions = sourceTopSessions?.[acc.sourceId]
    const topSessions: readonly ToolAttributionSessionRef[] | undefined = authoritativeSessions !== undefined && authoritativeSessions.length > 0
      ? authoritativeSessions
      : acc.sessionMap.size > 0
        ? [...acc.sessionMap.values()]
            .map((s): ToolAttributionSessionRef => ({
              sessionId: s.sessionId,
              ...(s.title !== undefined ? { title: s.title } : {}),
              calls: s.calls,
              rereadTokens: s.rereadTokens,
              ...(s.peakRereadTokens !== undefined ? { peakRereadTokens: s.peakRereadTokens } : {}),
              rereadCost: s.hasPricedCost ? s.pricedCostSum : null,
            }))
            .sort((a, b) => (b.rereadTokens - a.rereadTokens) || (b.calls - a.calls))
            .slice(0, 3)
        : undefined

    return {
      key: `src:${acc.sourceId}`,
      displayName: label,
      sourceKind: acc.sourceKind,
      sourceLabel: label,
      calls: acc.calls,
      ...(resolvedSchema !== undefined ? { schemaTokens: resolvedSchema } : {}),
      rereadTokens: acc.rereadTokens,
      rereadCost: acc.hasPricedCost ? acc.pricedCostSum : null,
      ...(acc.peakRereadTokens !== undefined ? { peakRereadTokens: acc.peakRereadTokens } : {}),
      ...(acc.peakRereadOutTokens !== undefined ? { peakRereadOutTokens: acc.peakRereadOutTokens } : {}),
      ...(acc.peakRereadTurns !== undefined ? { peakRereadTurns: acc.peakRereadTurns } : {}),
      totalOutTokens: acc.totalOutTokens,
      avgOutTokens: acc.calls > 0 ? Math.round(acc.totalOutTokens / acc.calls) : 0,
      peakOutTokens: acc.peakOutTokens,
      avgRetainedTurns: acc.calls > 0 ? acc.retainedTurnsSum / acc.calls : 0,
      ...(acc.peakRetainedTurns !== undefined ? { peakRetainedTurns: acc.peakRetainedTurns } : {}),
      sizeBuckets: [acc.buckets[0], acc.buckets[1], acc.buckets[2], acc.buckets[3]],
      ...(topCalls !== undefined ? { topCalls } : {}),
      ...(topSessions !== undefined ? { topSessions } : {}),
    }
  })
}

function sortByRereadTokens(rows: readonly RankedRereadRow[]): RankedRereadRow[] {
  return rows.slice().sort((left, right) => {
    if (right.rereadTokens !== left.rereadTokens) return right.rereadTokens - left.rereadTokens
    if (right.totalOutTokens !== left.totalOutTokens) return right.totalOutTokens - left.totalOutTokens
    if (right.calls !== left.calls) return right.calls - left.calls
    return left.displayName < right.displayName ? -1 : left.displayName > right.displayName ? 1 : 0
  })
}

const MIX_SEG_CLASSES = [
  styles['mixSeg0'] ?? '',
  styles['mixSeg1'] ?? '',
  styles['mixSeg2'] ?? '',
  styles['mixSeg3'] ?? '',
] as const

/** Uniform reference height (px) so sibling rows flip monotonically instead of alternating by per-row card height. */
const UNIFORM_POPOVER_FLIP_HEIGHT = 320

function resolveComposerClearance(anchorEl: HTMLElement, variant: 'global' | 'session'): number {
  if (variant !== 'session' || typeof window === 'undefined') return 0
  const overlayHost = anchorEl.closest('[data-usage-view-host], [data-conversation-composer-overlay]')
  if (
    overlayHost === null
    || overlayHost.getAttribute('data-dock-mode') === 'rail'
    || overlayHost.getAttribute('data-usage-view-host') === 'rail'
  ) {
    return 0
  }
  const raw = window.getComputedStyle(overlayHost).getPropertyValue('--dsh-composer-height').trim()
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 152
}

function resolveUniformPopoverSide(anchorEl: HTMLElement | null, variant: 'global' | 'session'): 'top' | 'bottom' {
  if (anchorEl === null || typeof window === 'undefined') return 'bottom'
  const rect = anchorEl.getBoundingClientRect()
  const vh = window.innerHeight || 768
  const bottomOcclusion = resolveComposerClearance(anchorEl, variant)
  const spaceAbove = rect.top - 18
  const spaceBelow = vh - bottomOcclusion - rect.bottom - 18
  if (spaceBelow >= UNIFORM_POPOVER_FLIP_HEIGHT || spaceBelow >= spaceAbove) return 'bottom'
  return 'top'
}

function ToolDetailPopover({
  row,
  anchorEl,
  variant,
  currency,
  sessionListed,
  onSessionOpen,
  onInspectCall,
  onClose,
  t,
}: {
  row: RankedRereadRow
  anchorEl: HTMLElement | null
  variant: 'global' | 'session'
  currency: DisplayCurrency | null
  sessionListed?: ((id: string) => boolean) | undefined
  onSessionOpen?: ((sessionId: string) => void) | undefined
  onInspectCall?: ((callId: string, seq?: number) => void) | undefined
  onClose: () => void
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const popoverRef = useRef<HTMLDivElement>(null)
  const preferredSide = resolveUniformPopoverSide(anchorEl, variant)

  const overlay = useFloatingOverlay({
    open: true,
    anchor: anchorEl,
    panelRef: popoverRef,
    preferredSide,
    align: 'start',
    gap: 6,
    margin: 12,
    estimatedWidth: 352,
    estimatedHeight: 280,
    constrainHeight: true,
    maxHeightCap: 440,
    onOutsideScroll: 'close',
    dismissOnOutsidePointer: true,
    restoreFocusOnDismiss: true,
    onDismiss: onClose,
    layoutDeps: [row, preferredSide],
  })

  const preciseSmall = variant === 'session'
  const costText = formatCostAmount(row.rereadCost, currency, preciseSmall)
  const topCallFallback = row.topCalls?.[0]
  const peakReread = row.peakRereadTokens ?? topCallFallback?.rereadTokens
  const peakRereadOut = row.peakRereadOutTokens ?? (row.peakRereadTokens === undefined ? topCallFallback?.outTokens : undefined)
  const peakRereadTurns = row.peakRereadTurns ?? (row.peakRereadTokens === undefined ? topCallFallback?.retainedTurns : undefined)
  const isPriorCarryOver = row.calls === 0 && row.rereadTokens > 0
  // When a date-filtered window includes re-reads of prior-day tool results alongside fresh calls,
  // `retainedTurnsSum / calls` and `rereadTokens / totalOutTokens` mix denominators across cohorts.
  const hasMixedPriorCarryOver = !isPriorCarryOver
    && row.calls > 0
    && row.peakRetainedTurns !== undefined
    && row.peakRetainedTurns > 0
    && (
      row.avgRetainedTurns > row.peakRetainedTurns + 0.05
      || (row.totalOutTokens > 0 && row.rereadTokens > row.totalOutTokens * row.peakRetainedTurns * 1.05)
    )
  const ampRatio = !hasMixedPriorCarryOver && row.totalOutTokens > 0 && row.rereadTokens > 0
    ? `×${formatOneDecimal(row.rereadTokens / row.totalOutTokens)}`
    : null
  const singleTurns = row.peakRetainedTurns ?? row.avgRetainedTurns
  const ampDisplay = hasMixedPriorCarryOver && row.peakRetainedTurns !== undefined
    ? t('toolAttr.modal.mixedRetentionValue', { max: String(row.peakRetainedTurns) })
    : row.calls === 1
      ? ampRatio !== null
        ? singleTurns > 0
          ? t('toolAttr.modal.ampWithSingleTurns', { ratio: ampRatio, turns: formatOneDecimal(singleTurns) })
          : ampRatio
        : singleTurns > 0
          ? t('toolAttr.modal.ampSubSingle', { turns: formatOneDecimal(singleTurns) })
          : '—'
      : ampRatio !== null
        ? row.peakRetainedTurns !== undefined && row.peakRetainedTurns > 0
          ? t('toolAttr.modal.ampWithMaxTurns', { ratio: ampRatio, max: String(row.peakRetainedTurns) })
          : ampRatio
        : row.peakRetainedTurns !== undefined && row.peakRetainedTurns > 0
          ? t('toolAttr.modal.ampSubMaxOnly', { max: String(row.peakRetainedTurns) })
          : '—'
  const peakRereadWasPruned = peakReread !== undefined
    && peakRereadOut !== undefined
    && peakRereadTurns !== undefined
    && peakRereadTurns > 0
    && peakRereadOut > 0
    && peakReread < peakRereadOut * peakRereadTurns * 0.9
  const bucketTotal = row.sizeBuckets[0] + row.sizeBuckets[1] + row.sizeBuckets[2] + row.sizeBuckets[3]
  const canOpenSession = (sessionId: string): boolean =>
    onSessionOpen !== undefined && (sessionListed === undefined || sessionListed(sessionId))

  const popover = (
    <div
      ref={popoverRef}
      role="dialog"
      aria-modal="false"
      aria-label={row.displayName}
      className={styles['detailPopover']}
      data-source-kind={row.sourceKind}
      data-tool-attr-dialog
      style={{
        left: `${overlay.left}px`,
        top: `${overlay.top}px`,
        ...(overlay.maxHeight !== undefined ? { maxHeight: `${overlay.maxHeight}px` } : {}),
      }}
    >
      <div className={styles['popoverHead']}>
        <div className={styles['dialogTitleWrap']}>
          <span className={`${styles['sourceDot']} ${sourceDotClassOf(row.sourceKind)}`} aria-hidden="true" />
          <span className={styles['popoverTitle']} title={row.displayName}>{row.displayName}</span>
          {row.sourceLabel !== row.displayName && (
            <span className={styles['dialogSourceTag']}>{row.sourceLabel}</span>
          )}
        </div>
        <button
          type="button"
          className={shared['dialogClose']}
          aria-label={t('toolAttr.modal.close')}
          onClick={overlay.dismissWithFocus}
        >
          ✕
        </button>
      </div>

      <div className={styles['detailBody']}>
        <div className={styles['heroStrip']}>
          <div className={styles['heroCol']} data-tool-metric="reread-total">
            <span className={styles['metricLabel']}>{t('toolAttr.modal.rereadTotal')}</span>
            <div className={styles['metricValRow']}>
              <strong className={styles['metricVal']}>{formatTokens(row.rereadTokens)} tok</strong>
              {costText !== null && <span className={styles['metricSub']}>{costText}</span>}
            </div>
          </div>

          <div className={`${styles['heroCol']} ${styles['heroColPeak']}`} data-tool-metric="peak-reread">
            <span className={styles['metricLabel']}>{t('toolAttr.modal.peakReread')}</span>
            <strong className={peakReread !== undefined ? `${styles['metricVal']} ${styles['metricValPeak']}` : styles['metricVal']}>
              {peakReread !== undefined ? `${formatTokens(peakReread)} tok` : '—'}
            </strong>
            {peakReread !== undefined && peakRereadOut !== undefined && peakRereadTurns !== undefined && peakRereadTurns > 0 && (
              <span className={styles['metricSub']}>
                {t(peakRereadWasPruned ? 'toolAttr.modal.peakRereadSubPruned' : 'toolAttr.modal.peakRereadSub', {
                  out: formatTokens(peakRereadOut),
                  turns: String(peakRereadTurns),
                })}
              </span>
            )}
          </div>
        </div>

        <dl className={styles['kvList']}>
          {isPriorCarryOver
            ? (
              <>
                <div className={styles['kvRow']} data-tool-metric="prior-source">
                  <dt className={styles['kvLabel']}>{t('toolAttr.modal.priorSourceLabel')}</dt>
                  <dd className={`${styles['kvValue']} ${styles['kvMuted']}`}>{t('toolAttr.modal.priorSourceValue')}</dd>
                </div>
                {row.peakRetainedTurns !== undefined && row.peakRetainedTurns > 0 && (
                  <div className={styles['kvRow']} data-tool-metric="amp">
                    <dt className={styles['kvLabel']}>{t('toolAttr.modal.priorRetentionLabel')}</dt>
                    <dd className={styles['kvValue']}>
                      {t('toolAttr.modal.priorRetentionValue', { max: String(row.peakRetainedTurns) })}
                    </dd>
                  </div>
                )}
              </>
            )
            : (
              <>
                <div className={styles['kvRow']} data-tool-metric="output-total">
                  <dt className={styles['kvLabel']}>{t('toolAttr.modal.outputTotal')}</dt>
                  <dd className={styles['kvValue']}>
                    {row.calls === 1
                      ? t('toolAttr.modal.outputSummarySingle', { total: formatTokens(row.totalOutTokens) })
                      : t('toolAttr.modal.outputSummary', {
                          total: formatTokens(row.totalOutTokens),
                          calls: row.calls.toLocaleString(),
                          avg: formatTokens(row.avgOutTokens),
                          peak: formatTokens(row.peakOutTokens),
                        })}
                  </dd>
                </div>
                <div className={styles['kvRow']} data-tool-metric="amp">
                  <dt className={styles['kvLabel']}>
                    {t(hasMixedPriorCarryOver ? 'toolAttr.modal.priorRetentionLabel' : 'toolAttr.modal.amp')}
                  </dt>
                  <dd className={styles['kvValue']}>{ampDisplay}</dd>
                </div>
              </>
            )}

          {row.schemaTokens !== undefined && row.schemaTokens > 0 && (
            <div className={styles['kvRow']} data-tool-metric="schema">
              <dt className={styles['kvLabel']}>{t('toolAttr.modal.schema')}</dt>
              <dd className={`${styles['kvValue']} ${styles['kvMuted']}`}>~{formatTokens(row.schemaTokens)} tok</dd>
            </div>
          )}
        </dl>

        {bucketTotal > 0 && (
          <div className={styles['detailSection']} data-tool-attr-buckets>
            <span className={styles['detailSectionTitle']}>{t('toolAttr.modal.bucketsTitle')}</span>
            <div className={styles['mixBar']} aria-hidden="true">
              {row.sizeBuckets.map((count, idx) => {
                if (count <= 0) return null
                const pct = (count / bucketTotal) * 100
                return (
                  <div
                    key={idx}
                    className={`${styles['mixSeg']} ${MIX_SEG_CLASSES[idx]}`}
                    style={{ width: `${pct.toFixed(2)}%` }}
                  />
                )
              })}
            </div>
            <div className={styles['mixLegend']}>
              {row.sizeBuckets.map((count, idx) => (
                <span
                  key={idx}
                  className={count > 0 ? styles['mixItem'] : `${styles['mixItem']} ${styles['mixItemZero']}`}
                  data-size-bucket={String(idx)}
                >
                  <span>{BUCKET_LABELS[idx]}</span>
                  <span className={idx === 3 && count > 0 ? `${styles['mixItemCount']} ${styles['mixItemSpike']}` : styles['mixItemCount']}>
                    {t('toolAttr.modal.bucketCount', { count: String(count) })}
                  </span>
                </span>
              ))}
            </div>
          </div>
        )}

        {variant === 'global' && row.topSessions !== undefined && row.topSessions.length > 0 && (
          <div className={styles['detailSection']} data-tool-attr-top-sessions>
            <span className={styles['detailSectionTitle']}>
              {t('toolAttr.modal.topSessions', { count: String(row.topSessions.length) })}
            </span>
            <div className={styles['refList']}>
              {row.topSessions.map((ref) => {
                const displayTitle = ref.title !== undefined && ref.title !== ''
                  ? ref.title
                  : shortSessionId(ref.sessionId)
                const openable = canOpenSession(ref.sessionId)
                const hasPeak = ref.peakRereadTokens !== undefined && ref.peakRereadTokens > 0
                const metaText = ref.calls === 0
                  ? (hasPeak
                      ? t('toolAttr.modal.sessionMetaPriorPeak', { peak: formatTokens(ref.peakRereadTokens!) })
                      : t('toolAttr.modal.sessionMetaPrior'))
                  : (hasPeak
                      ? t('toolAttr.modal.sessionMetaPeak', { calls: String(ref.calls), peak: formatTokens(ref.peakRereadTokens!) })
                      : t('toolAttr.modal.sessionMeta', { calls: String(ref.calls) }))
                return (
                  <div key={ref.sessionId} className={styles['refRow']} data-tool-attr-session={ref.sessionId}>
                    <div className={styles['refMain']}>
                      <span className={styles['refTitle']} title={displayTitle}>{displayTitle}</span>
                      <span className={styles['refMeta']}>{metaText}</span>
                    </div>
                    <div className={styles['refRight']}>
                      <span className={styles['refVal']}>{formatTokens(ref.rereadTokens)} tok</span>
                      {openable && (
                        <button
                          type="button"
                          className={styles['refActionBtn']}
                          onClick={() => {
                            onClose()
                            onSessionOpen?.(ref.sessionId)
                          }}
                        >
                          {t('toolAttr.modal.openSession')}
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {variant === 'session' && row.topCalls !== undefined && row.topCalls.length > 0 && (
          <div className={styles['detailSection']} data-tool-attr-top-calls>
            <span className={styles['detailSectionTitle']}>
              {t('toolAttr.modal.topCalls', { count: String(row.topCalls.length) })}
            </span>
            <div className={styles['refList']}>
              {row.topCalls.map((call, cIdx) => {
                const inspectable = onInspectCall !== undefined && call.callId !== undefined && call.callId !== ''
                return (
                  <div
                    key={`${call.callId ?? String(call.seq ?? cIdx)}-${String(cIdx)}`}
                    className={styles['refRow']}
                    data-tool-attr-call={call.callId ?? String(call.turnNumber)}
                  >
                    <div className={styles['refMain']}>
                      <span className={styles['refTitle']}>
                        {call.toolName !== undefined && call.toolName !== row.displayName
                          ? t('toolAttr.modal.turnLabelWithTool', { turn: String(call.turnNumber), tool: call.toolName })
                          : t('toolAttr.modal.turnLabel', { turn: String(call.turnNumber) })}
                      </span>
                      <span className={styles['refMeta']}>
                        {t('toolAttr.modal.callMeta', {
                          out: formatTokens(call.outTokens),
                          turns: String(call.retainedTurns),
                        })}
                      </span>
                    </div>
                    <div className={styles['refRight']}>
                      <span className={styles['refVal']}>{formatTokens(call.rereadTokens)} tok</span>
                      {inspectable && (
                        <button
                          type="button"
                          className={styles['refActionBtn']}
                          onClick={() => {
                            onClose()
                            onInspectCall(call.callId!, call.seq)
                          }}
                        >
                          {t('toolAttr.modal.inspectCall')}
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  )

  return overlay.portalTarget !== null ? createPortal(popover, overlay.portalTarget) : popover
}

/** Props for {@link ToolAttributionPanel}. */
export interface ToolAttributionPanelProps {
  variant: 'global' | 'session'
  items: readonly ToolAttributionItem[]
  rereadTokens: number
  currency?: DisplayCurrency | null | undefined
  schemaTokensBySource?: Readonly<Record<string, number>> | undefined
  sourceTopSessions?: Readonly<Record<string, readonly ToolAttributionSessionRef[]>> | undefined
  /** Optional reset anchor (e.g. `sessionId`) to reset filter/expansion on session switch. */
  resetKey?: string | undefined
  sessionListed?: ((id: string) => boolean) | undefined
  onSessionOpen?: ((sessionId: string) => void) | undefined
  onInspectCall?: ((callId: string, seq?: number) => void) | undefined
  t: TranslateNS<'token-usage'>
}

/**
 * Compact Tool / MCP context re-read token ranking list with on-demand modal analysis.
 */
export function ToolAttributionPanel(props: ToolAttributionPanelProps): ReactNode {
  const {
    variant,
    items,
    rereadTokens,
    currency = null,
    schemaTokensBySource,
    sourceTopSessions,
    resetKey,
    sessionListed,
    onSessionOpen,
    onInspectCall,
    t,
  } = props

  const [groupBy, setGroupBy] = useState<ToolAttributionGroupBy>('tool')
  const [sourceFilter, setSourceFilter] = useState<ToolAttributionSourceFilter>('all')
  const [expanded, setExpanded] = useState(false)
  const [activeDetail, setActiveDetail] = useState<{ key: string; anchor: HTMLElement | null } | null>(null)

  useEffect(() => {
    setSourceFilter('all')
    setExpanded(false)
    setActiveDetail(null)
  }, [resetKey])

  const toolRows = useMemo<readonly RankedRereadRow[]>(() => items.map((item) => ({
    key: `tool:${item.toolName}`,
    displayName: item.toolName,
    sourceKind: item.sourceKind,
    sourceLabel: sourceLabelOf({ sourceKind: item.sourceKind, serverName: item.serverName }, t),
    calls: item.calls,
    ...(item.schemaTokens !== undefined ? { schemaTokens: item.schemaTokens } : {}),
    rereadTokens: item.rereadTokens,
    rereadCost: item.rereadCost,
    ...(item.peakRereadTokens !== undefined ? { peakRereadTokens: item.peakRereadTokens } : {}),
    ...(item.peakRereadOutTokens !== undefined ? { peakRereadOutTokens: item.peakRereadOutTokens } : {}),
    ...(item.peakRereadTurns !== undefined ? { peakRereadTurns: item.peakRereadTurns } : {}),
    totalOutTokens: item.totalOutTokens,
    avgOutTokens: item.avgOutTokens,
    peakOutTokens: item.peakOutTokens,
    avgRetainedTurns: item.avgRetainedTurns,
    ...(item.peakRetainedTurns !== undefined ? { peakRetainedTurns: item.peakRetainedTurns } : {}),
    sizeBuckets: item.sizeBuckets,
    ...(item.topCalls !== undefined ? { topCalls: item.topCalls } : {}),
    ...(item.topSessions !== undefined ? { topSessions: item.topSessions } : {}),
  })), [items, t])

  const sourceRows = useMemo<readonly RankedRereadRow[]>(() => (
    foldItemsBySource(items, schemaTokensBySource, sourceTopSessions, t)
  ), [items, schemaTokensBySource, sourceTopSessions, t])

  const activeCollection = groupBy === 'tool' ? toolRows : sourceRows

  const availableKinds = useMemo(() => {
    const kinds = new Set<ToolDefGroupKind>()
    for (const row of activeCollection) kinds.add(row.sourceKind)
    return kinds
  }, [activeCollection])

  const effectiveSourceFilter: ToolAttributionSourceFilter =
    sourceFilter !== 'all' && !availableKinds.has(sourceFilter) ? 'all' : sourceFilter

  useEffect(() => {
    if (sourceFilter !== 'all' && !availableKinds.has(sourceFilter)) {
      setSourceFilter('all')
      setExpanded(false)
    }
  }, [availableKinds, sourceFilter])

  const visibleRows = useMemo(() => {
    const filtered = effectiveSourceFilter === 'all'
      ? activeCollection
      : activeCollection.filter(row => row.sourceKind === effectiveSourceFilter)
    return sortByRereadTokens(filtered)
  }, [activeCollection, effectiveSourceFilter])

  const activeRow = useMemo(() => (
    activeDetail !== null ? activeCollection.find(r => r.key === activeDetail.key) ?? null : null
  ), [activeCollection, activeDetail])

  const defaultLimit = variant === 'session' ? SESSION_DEFAULT_LIMIT : GLOBAL_DEFAULT_LIMIT
  const renderedRows = expanded ? visibleRows : visibleRows.slice(0, defaultLimit)
  const hasMore = visibleRows.length > defaultLimit

  const totalDisplayedTokens = useMemo(
    () => visibleRows.reduce((sum, row) => sum + row.rereadTokens, 0),
    [visibleRows],
  )
  const headerTotalTokens = effectiveSourceFilter === 'all' ? rereadTokens : totalDisplayedTokens
  const shareDenominator = totalDisplayedTokens > 0 ? totalDisplayedTokens : rereadTokens
  const maxRereadTokens = visibleRows[0]?.rereadTokens ?? 1

  const rootClass = variant === 'session' ? styles['sessionEmbed'] : styles['panel']

  return (
    <div className={rootClass} data-tool-attribution-panel={variant}>
      <div className={styles['head']}>
        <div className={styles['titleGroup']}>
          <span className={styles['title']}>{t('toolAttr.title')}</span>
          <HoverHint label={t('toolAttr.helpTip')} side="top" align="start" maxWidth={380}>
            <span
              className={styles['helpBadge']}
              tabIndex={0}
              role="note"
              aria-label={t('toolAttr.helpLabel')}
              data-tool-attr-help
            >
              ?
            </span>
          </HoverHint>
          {items.length > 0 && (
            <span className={styles['totalBadge']} data-tool-attr-total>
              {formatTokens(headerTotalTokens)} tok
            </span>
          )}
        </div>

        {items.length > 0 && (
          <div className={styles['segmented']} role="group" aria-label={t('toolAttr.title')}>
            <button
              type="button"
              className={groupBy === 'tool' ? `${styles['segBtn']} ${styles['segBtnActive']}` : styles['segBtn']}
              aria-pressed={groupBy === 'tool'}
              data-tool-attr-group="tool"
              onClick={() => {
                setGroupBy('tool')
                setActiveDetail(null)
              }}
            >
              {t('toolAttr.group.tool')}
            </button>
            <button
              type="button"
              className={groupBy === 'source' ? `${styles['segBtn']} ${styles['segBtnActive']}` : styles['segBtn']}
              aria-pressed={groupBy === 'source'}
              data-tool-attr-group="source"
              onClick={() => {
                setGroupBy('source')
                setActiveDetail(null)
              }}
            >
              {t('toolAttr.group.source')}
            </button>
          </div>
        )}
      </div>

      {items.length === 0
        ? (
          <div className={styles['empty']}>{t('toolAttr.empty.noTools')}</div>
        )
        : (
          <>
            {availableKinds.size > 1 && (
              <div className={styles['filterGroup']} role="group" aria-label={t('toolAttr.filter.all')}>
                {FILTER_OPTIONS.map((filterKey) => {
                  if (filterKey !== 'all' && !availableKinds.has(filterKey)) return null
                  return (
                    <button
                      key={filterKey}
                      type="button"
                      className={effectiveSourceFilter === filterKey ? `${styles['chipBtn']} ${styles['chipBtnActive']}` : styles['chipBtn']}
                      aria-pressed={effectiveSourceFilter === filterKey}
                      data-tool-attr-filter={filterKey}
                      onClick={() => {
                        setSourceFilter(filterKey)
                        setExpanded(false)
                      }}
                    >
                      {t(`toolAttr.filter.${filterKey}`)}
                    </button>
                  )
                })}
              </div>
            )}

            {visibleRows.length === 0
              ? (
                <div className={styles['empty']}>{t('toolAttr.empty.noMatch')}</div>
              )
              : (
                <>
                  <div className={styles['rankList']} role="list" aria-label={t('toolAttr.title')}>
                    {renderedRows.map((row, index) => {
                      const rank = index + 1
                      const barPct = maxRereadTokens > 0 && row.rereadTokens > 0
                        ? Math.max(3, Math.min(100, Math.round((row.rereadTokens / maxRereadTokens) * 100)))
                        : 0
                      const sharePct = shareDenominator > 0
                        ? Math.round((row.rereadTokens / shareDenominator) * 100)
                        : 0

                      const isActive = activeDetail?.key === row.key

                      return (
                        <button
                          key={row.key}
                          type="button"
                          role="listitem"
                          className={isActive ? `${styles['rowBtn']} ${styles['rowBtnActive']}` : styles['rowBtn']}
                          aria-haspopup="dialog"
                          aria-expanded={isActive}
                          data-tool-attr-row={row.key}
                          onClick={(event) => {
                            const target = event.currentTarget
                            setActiveDetail(curr => (curr?.key === row.key ? null : { key: row.key, anchor: target }))
                          }}
                        >
                          <div className={styles['rowLine']}>
                            <div className={styles['rowLeft']}>
                              <span className={styles['rankNum']}>{rank}</span>
                              <span className={`${styles['sourceDot']} ${sourceDotClassOf(row.sourceKind)}`} aria-hidden="true" />
                              <span
                                className={styles['rowName']}
                                title={groupBy === 'tool' ? `${row.displayName} (${row.sourceLabel})` : row.displayName}
                              >
                                {row.displayName}
                              </span>
                            </div>
                            <div className={styles['rowRight']}>
                              <span className={styles['tokenVal']}>{formatTokens(row.rereadTokens)} tok</span>
                              <span className={styles['shareVal']}>{sharePct}%</span>
                            </div>
                          </div>
                          <div className={styles['barTrack']} aria-hidden="true">
                            <div
                              className={`${styles['barFill']} ${sourceBarClassOf(row.sourceKind)}`}
                              style={{ width: `${String(barPct)}%` }}
                            />
                          </div>
                        </button>
                      )
                    })}
                  </div>

                  {hasMore && (
                    <button
                      type="button"
                      className={styles['moreBtn']}
                      data-tool-attr-toggle-more
                      onClick={() => setExpanded(prev => !prev)}
                    >
                      {expanded
                        ? t('toolAttr.showLess')
                        : t('toolAttr.showAll', { count: String(visibleRows.length) })}
                    </button>
                  )}
                </>
              )}
          </>
        )}

      {activeRow !== null && (
        <ToolDetailPopover
          row={activeRow}
          anchorEl={activeDetail?.anchor ?? null}
          variant={variant}
          currency={currency}
          sessionListed={sessionListed}
          onSessionOpen={onSessionOpen}
          onInspectCall={onInspectCall}
          onClose={() => setActiveDetail(null)}
          t={t}
        />
      )}
    </div>
  )
}
