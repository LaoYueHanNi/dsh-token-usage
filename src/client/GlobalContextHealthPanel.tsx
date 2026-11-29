/**
 * Global context health summary panel (Step 2A): renders cross-session health
 * distribution, currency-separated extra overhead breakdown, structural
 * averages, and a triage list of heavy / action-advised sessions. Shared by
 * the main page's full-width 6th card and Settings → Context tab.
 *
 * Strictly read-only — never mutates compaction config, never mixes currencies,
 * and never triggers automatic full scans on load.
 *
 * @module token-usage/client/GlobalContextHealthPanel
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  ContextHealthTriggerReason,
  DisplayCurrency,
  GlobalAbnormalSessionRow,
  GlobalContextHealthOverview,
} from '../wire.ts'
import { formatTokens } from './format.ts'
import { belongedCwdOf, dirTailOf } from './project-rows.ts'
import shared from './PricingDialog.module.css'
import styles from './GlobalContextHealthPanel.module.css'

type AbnormalFilter = 'all' | 'critical' | 'warn'

/** Issue-cause filter dedicated to the global Context Analysis view. */
export type ContextReasonFilter =
  | ''
  | 'axis-rot'
  | 'axis-pressure'
  | 'axis-locality'
  | 'multiplier-pressure-x-locality'
  | 'compaction-page-fault'
  | 'model-switch'

/** Review list sort mode inside Context Analysis. */
export type ContextReviewSort = 'loss' | 'pressure' | 'rot' | 'recent'

/** Page size for the abnormal sessions triage list. */
export const ABNORMAL_REVIEW_PAGE_SIZE = 10

const REVIEW_SORTS: readonly ContextReviewSort[] = ['loss', 'pressure', 'rot', 'recent']

type PageItem = number | 'ellipsis-left' | 'ellipsis-right'

function buildPageItems(currentPage: number, totalPages: number): readonly PageItem[] {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, idx) => idx + 1)
  }
  if (currentPage <= 4) {
    return [1, 2, 3, 4, 5, 'ellipsis-right', totalPages]
  }
  if (currentPage >= totalPages - 3) {
    return [1, 'ellipsis-left', totalPages - 4, totalPages - 3, totalPages - 2, totalPages - 1, totalPages]
  }
  return [1, 'ellipsis-left', currentPage - 1, currentPage, currentPage + 1, 'ellipsis-right', totalPages]
}

/** Format a monetary figure already denominated in `currency` (no FX division). */
export function formatHealthAmount(amount: number, currency: DisplayCurrency): string {
  const symbol = currency === 'USD' ? '$' : '￥'
  if (amount > 0 && amount < 0.005) return `<${symbol}0.01`
  return `${symbol}${amount.toFixed(2)}`
}

function shortSessionId(sessionId: string): string {
  return sessionId.length > 8 ? `${sessionId.slice(0, 8)}…` : sessionId
}

function pctInt(ratio: number): string {
  return String(Math.round(Math.max(0, ratio) * 100))
}

function reasonCopy(
  reason: ContextHealthTriggerReason,
  pageFaults: number,
  t: TranslateNS<'token-usage'>,
): string {
  switch (reason) {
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
      return t('contextHealth.reason.compaction-page-fault', { count: String(Math.max(1, pageFaults)) })
  }
}

function reasonTagCopy(
  reason: ContextHealthTriggerReason,
  pageFaults: number,
  t: TranslateNS<'token-usage'>,
): string {
  switch (reason) {
    case 'healthy':
      return t('globalContext.reasonTag.healthy')
    case 'materiality-gated':
      return t('globalContext.reasonTag.materiality-gated')
    case 'axis-locality':
      return t('globalContext.reasonTag.axis-locality')
    case 'axis-rot':
      return t('globalContext.reasonTag.axis-rot')
    case 'axis-pressure':
      return t('globalContext.reasonTag.axis-pressure')
    case 'multiplier-pressure-x-locality':
      return t('globalContext.reasonTag.multiplier-pressure-x-locality')
    case 'compaction-page-fault':
      return t('globalContext.reasonTag.compaction-page-fault', { count: String(Math.max(1, pageFaults)) })
  }
}

function reasonFilterOf(reason: ContextHealthTriggerReason): ContextReasonFilter | null {
  switch (reason) {
    case 'axis-rot':
    case 'axis-pressure':
    case 'axis-locality':
    case 'multiplier-pressure-x-locality':
    case 'compaction-page-fault':
      return reason
    case 'healthy':
    case 'materiality-gated':
      return null
  }
}

function formatAbnormalRowModelDisplay(
  row: GlobalAbnormalSessionRow,
  t: TranslateNS<'token-usage'>,
): {
  modelText: string
  modelTitle?: string
  hasSwitchDetails: boolean
  switchTitle: string
} {
  const trail = row.modelTrail
  if (trail !== undefined && trail.length > 0) {
    const buildStepTooltip = (seg: NonNullable<GlobalAbnormalSessionRow['modelTrail']>[number]): string => {
      const provenance = seg.rawModel !== seg.model
        ? seg.rawModel
        : seg.provider !== undefined && seg.provider !== ''
          ? seg.provider
          : undefined
      const turnsLabel = t('globalContext.list.switchStepTurns', { count: String(seg.turns) })
      return provenance !== undefined
        ? `${seg.model} (${t('globalContext.list.sourceModelShort', { model: provenance })} · ${turnsLabel})`
        : `${seg.model} (${turnsLabel})`
    }

    const latest = trail[trail.length - 1]!
    if (trail.length >= 2 || (row.modelSwitchCount ?? 0) > 0) {
      const distinctSuppliers = new Set(
        trail.map(seg => `${seg.model}\0${seg.rawModel}\0${seg.provider ?? ''}`),
      ).size
      const extraCount = Math.max(1, distinctSuppliers - 1)
      const modelText = `${latest.model} +${String(extraCount)}`
      const switchTitle = trail.length >= 2
        ? `${t('globalContext.list.switchTooltipHeader')}${trail.map(buildStepTooltip).join(' → ')}`
        : t('globalContext.list.switchRescanHint')
      const modelTitle = latest.rawModel !== latest.model
        ? `${t('globalContext.list.sourceModelHover', { model: latest.rawModel })} · ${t('globalContext.list.modelClickHint')}`
        : t('globalContext.list.modelClickHint')
      return {
        modelText,
        modelTitle,
        hasSwitchDetails: true,
        switchTitle,
      }
    }

    const singleSourceTitle = latest.rawModel !== latest.model
      ? t('globalContext.list.sourceModelHover', { model: latest.rawModel })
      : latest.provider !== undefined && latest.provider !== ''
        ? t('globalContext.list.sourceModelHover', { model: `${latest.provider}/${latest.rawModel}` })
        : undefined
    return {
      modelText: latest.model,
      ...(singleSourceTitle !== undefined ? { modelTitle: singleSourceTitle } : {}),
      hasSwitchDetails: false,
      switchTitle: t('globalContext.list.switchRescanHint'),
    }
  }

  const hasSwitches = (row.modelSwitchCount ?? 0) > 0 || row.modelSummary.includes(' +')
  const fallbackTitle = row.rawModelSummary !== undefined && row.rawModelSummary !== row.modelSummary
    ? (hasSwitches
        ? `${t('globalContext.list.sourceModelHover', { model: row.rawModelSummary })} · ${t('globalContext.list.modelClickHint')}`
        : t('globalContext.list.sourceModelHover', { model: row.rawModelSummary }))
    : (hasSwitches ? t('globalContext.list.modelClickHint') : undefined)
  return {
    modelText: row.modelSummary,
    ...(fallbackTitle !== undefined ? { modelTitle: fallbackTitle } : {}),
    hasSwitchDetails: hasSwitches,
    switchTitle: t('globalContext.list.switchRescanHint'),
  }
}

function ModelSwitchTrailDialog({ row, onClose, t }: {
  row: GlobalAbnormalSessionRow
  onClose: () => void
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const backdropPress = useRef(false)
  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog === null) return
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal()
    } else {
      dialog.setAttribute('open', '')
    }
  }, [])

  const closeDialog = (): void => {
    const dialog = dialogRef.current
    if (dialog !== null && typeof dialog.close === 'function' && dialog.open) {
      dialog.close()
    } else {
      onClose()
    }
  }

  const trail = row.modelTrail ?? []
  const isTruncated = row.modelTrailSource === 'persisted'
    && trail.length > 0
    && (row.modelSwitchCount ?? 0) + 1 > trail.length
  const isExactTurns = row.modelTrailSource === 'persisted'
    && trail.length > 0
    && !isTruncated
  const totalMainTurns = isExactTurns
    ? trail.reduce((sum, seg) => sum + seg.turns, 0)
    : undefined
  const omittedSteps = isTruncated
    ? Math.max(1, (row.modelSwitchCount ?? 0) + 1 - trail.length)
    : 0
  const switchDisplayCount = Math.max(
    row.modelSwitchCount ?? 0,
    trail.length > 1 ? trail.length - 1 : 0,
  )

  let cumTurns = 0
  return (
    <dialog
      ref={dialogRef}
      className={`${shared['dialog']} ${styles['switchDialog']}`}
      aria-label={t('globalContext.list.switchModalTitle')}
      data-model-switch-dialog
      onClose={event => { if (event.target === dialogRef.current) onClose() }}
      onMouseDown={event => { backdropPress.current = event.target === dialogRef.current }}
      onClick={event => {
        if (event.target === dialogRef.current && backdropPress.current) closeDialog()
      }}
    >
      <div className={shared['dialogHead']}>
        <span className={shared['dialogTitle']}>{t('globalContext.list.switchModalTitle')}</span>
        <button
          type="button"
          className={shared['dialogClose']}
          aria-label={t('globalContext.list.switchModalClose')}
          onClick={closeDialog}
        >
          ✕
        </button>
      </div>
      <div className={styles['switchSessionName']}>{row.title ?? shortSessionId(row.sessionId)}</div>
      <div className={styles['switchSub']}>
        {totalMainTurns !== undefined
          ? t('globalContext.list.switchModalSub', {
            switches: String(switchDisplayCount),
            turns: String(totalMainTurns),
          })
          : t('globalContext.list.switchModalSubApprox', {
            switches: String(switchDisplayCount),
          })}
      </div>

      {row.modelTrailSource === 'fallback' && (
        <p className={styles['switchNote']}>{t('globalContext.list.switchModalFallbackNote')}</p>
      )}
      {isTruncated && (
        <p className={styles['switchNote']}>{t('globalContext.list.switchModalTruncatedNote')}</p>
      )}

      {trail.length === 0
        ? <p className={styles['switchNote']}>{t('globalContext.list.switchModalNoTrail')}</p>
        : (
          <div className={styles['switchTimeline']} role="list">
            {trail.map((seg, idx) => {
              const startTurn = cumTurns + 1
              const endTurn = cumTurns + seg.turns
              cumTurns = endTurn
              const isLatest = idx === trail.length - 1
              const timingLabel = isExactTurns
                ? (idx === 0
                    ? (endTurn === 1
                        ? t('globalContext.list.switchModalStepInitSingle')
                        : t('globalContext.list.switchModalStepInit', {
                          end: String(endTurn),
                          turns: String(seg.turns),
                        }))
                    : (seg.turns === 1
                        ? t('globalContext.list.switchModalStepAtSingle', { start: String(startTurn) })
                        : t('globalContext.list.switchModalStepAt', {
                          start: String(startTurn),
                          end: String(endTurn),
                          turns: String(seg.turns),
                        })))
                : (idx === 0 && isTruncated
                    ? t('globalContext.list.switchModalStepInit', {
                      end: String(endTurn),
                      turns: String(seg.turns),
                    })
                    : t('globalContext.list.switchModalStepTurnsOnly', { turns: String(seg.turns) }))

              const showProviderSeparate = seg.provider !== undefined
                && seg.provider !== ''
                && !seg.rawModel.startsWith(`${seg.provider}/`)

              return (
                <div key={`${seg.rawModel}-${String(idx)}`}>
                  {isTruncated && idx === 1 && (
                    <div className={styles['switchOmitted']}>
                      {t('globalContext.list.switchModalOmitted', { count: String(omittedSteps) })}
                    </div>
                  )}
                  <div className={isLatest ? `${styles['switchStep']} ${styles['switchStepLatest']}` : styles['switchStep']} role="listitem">
                    <span className={styles['switchStepIdx']}>{idx + 1}</span>
                    <div className={styles['switchStepBody']}>
                      <div className={styles['switchStepHead']}>
                        <span className={styles['switchStepModel']}>{seg.model}</span>
                        {isLatest && (
                          <span className={styles['switchStepCurrent']}>{t('globalContext.list.switchModalCurrent')}</span>
                        )}
                      </div>
                      <div className={styles['switchStepTiming']}>{timingLabel}</div>
                      {(seg.rawModel !== seg.model || showProviderSeparate) && (
                        <div className={styles['switchStepSource']}>
                          {t('globalContext.list.sourceModelHover', { model: seg.rawModel })}
                          {showProviderSeparate ? ` · ${t('globalContext.list.switchModalProvider', { provider: seg.provider! })}` : ''}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
    </dialog>
  )
}

export interface GlobalContextHealthPanelProps {
  overview: GlobalContextHealthOverview | undefined
  t: TranslateNS<'token-usage'>
  /** Compact spacing for narrower containers. */
  compact?: boolean | undefined
  /** Dedicated full-page view: lifts the triage list height cap so rows flow naturally. */
  fullPage?: boolean | undefined
  /** Optional issue-cause filter controlled by the Context Analysis filter bar. */
  reasonFilter?: ContextReasonFilter | undefined
  /** Optional callback to toggle `reasonFilter` when clicking row cause/model-switch tags. */
  onReasonFilterChange?: ((reason: ContextReasonFilter) => void) | undefined
  sessionListed?: ((id: string) => boolean) | undefined
  onSessionOpen?: ((id: string) => void) | undefined
  /** Navigates to the plugin settings card where the user can run a full scan. */
  onOpenPluginSettings?: (() => void) | undefined
}

export function GlobalContextHealthPanel({
  overview,
  t,
  compact = false,
  fullPage = false,
  reasonFilter = '',
  onReasonFilterChange,
  sessionListed,
  onSessionOpen,
  onOpenPluginSettings,
}: GlobalContextHealthPanelProps): ReactNode {
  const [severityFilter, setSeverityFilter] = useState<AbnormalFilter>('all')
  const [reviewSort, setReviewSort] = useState<ContextReviewSort>('loss')
  const [page, setPage] = useState(1)
  const [switchDialogRow, setSwitchDialogRow] = useState<GlobalAbnormalSessionRow | null>(null)
  const listSectionRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setPage(1)
  }, [overview, reasonFilter, severityFilter, reviewSort])

  const total = overview?.totalSessions ?? 0
  const scanned = overview?.scannedSessions ?? 0
  const unscanned = overview?.unscannedSessions ?? 0
  const dist = overview?.distribution ?? { ok: 0, warn: 0, critical: 0 }
  const abnormalTotal = overview?.abnormalTotalCount ?? (dist.warn + dist.critical)
  const abnormalRows = overview?.abnormalSessions ?? []
  const buckets = overview?.extraLossByCurrency ?? []
  const unpricedAbnormal = overview?.unpricedAbnormalCount ?? 0
  const aggregates = overview?.aggregates ?? {
    avgOldToolRatio: null,
    avgCacheReuseRate: null,
    highPressureSessionCount: 0,
  }

  const reasonMatchedRows = useMemo<readonly GlobalAbnormalSessionRow[]>(() => {
    if (reasonFilter === '') return abnormalRows
    if (reasonFilter === 'model-switch') {
      return abnormalRows.filter(row => (row.modelSwitchCount ?? 0) > 0)
    }
    return abnormalRows.filter(row => row.triggerReason === reasonFilter)
  }, [abnormalRows, reasonFilter])

  const filteredRows = useMemo<readonly GlobalAbnormalSessionRow[]>(() => {
    const base = severityFilter === 'all'
      ? reasonMatchedRows
      : reasonMatchedRows.filter(row => row.healthLevel === severityFilter)
    if (reviewSort === 'loss') return base
    const copy = [...base]
    if (reviewSort === 'pressure') {
      return copy.sort((a, b) => b.effectivePressure - a.effectivePressure || b.lastTime - a.lastTime)
    }
    if (reviewSort === 'rot') {
      return copy.sort((a, b) => (b.oldToolRatio ?? -1) - (a.oldToolRatio ?? -1) || b.lastTime - a.lastTime)
    }
    return copy.sort((a, b) => b.lastTime - a.lastTime)
  }, [reasonMatchedRows, severityFilter, reviewSort])

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / ABNORMAL_REVIEW_PAGE_SIZE))
  const currentPage = Math.min(page, totalPages)
  const pageStartIndex = (currentPage - 1) * ABNORMAL_REVIEW_PAGE_SIZE
  const visibleRows = filteredRows.slice(pageStartIndex, pageStartIndex + ABNORMAL_REVIEW_PAGE_SIZE)
  const rangeFrom = filteredRows.length > 0 ? pageStartIndex + 1 : 0
  const rangeTo = pageStartIndex + visibleRows.length
  const pageItems = useMemo(() => buildPageItems(currentPage, totalPages), [currentPage, totalPages])

  const goToPage = (next: number): void => {
    const clamped = Math.min(Math.max(1, next), totalPages)
    if (clamped === currentPage) return
    setPage(clamped)
    listSectionRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
  }

  const hasRatioData = aggregates.avgOldToolRatio !== null
    || aggregates.avgCacheReuseRate !== null
    || aggregates.highPressureSessionCount > 0

  const toggleSeverity = (next: AbnormalFilter): void => {
    setSeverityFilter(current => (current === next ? 'all' : next))
  }

  const canOpen = (sessionId: string): boolean =>
    onSessionOpen !== undefined && (sessionListed === undefined || sessionListed(sessionId))

  return (
    <div className={compact ? `${styles['root']} ${styles['compact']}` : styles['root']} data-global-context-health-panel>
      <div className={styles['header']}>
        <div className={styles['headerLeft']}>
          <span className={styles['title']}>{t('globalContext.title')}</span>
          <span className={styles['scannedBadge']}>
            {t('globalContext.scannedBadge', {
              scanned: scanned.toLocaleString(),
              total: total.toLocaleString(),
            })}
          </span>
        </div>
        <span className={styles['basisNote']}>{t('globalContext.basisNote')}</span>
      </div>

      {unscanned > 0 && (
        overview?.unscannedReason === 'unavailable-logs'
          ? (
            <div className={`${styles['noticeBar']} ${styles['noticeBarNeutral']}`} data-unscanned-notice="unavailable-logs">
              <span className={styles['noticeText']}>
                <span className={`${styles['noticeDot']} ${styles['noticeDotNeutral']}`} aria-hidden={true} />
                {t('globalContext.unavailableNotice', { count: unscanned.toLocaleString() })}
              </span>
            </div>
          )
          : (
            <div className={styles['noticeBar']} data-unscanned-notice="needs-scan">
              <span className={styles['noticeText']}>
                <span className={styles['noticeDot']} aria-hidden={true} />
                {t('globalContext.unscannedNotice', { count: unscanned.toLocaleString() })}
              </span>
              {onOpenPluginSettings !== undefined && (
                <button
                  type="button"
                  className={styles['noticeAction']}
                  onClick={onOpenPluginSettings}
                >
                  {t('globalContext.goScan')}
                </button>
              )}
            </div>
          )
      )}

      {/* Health distribution bar */}
      {total > 0 && (
        <div className={styles['distBlock']}>
          <div className={styles['distTrack']} role="img" aria-label={t('globalContext.dist.title')}>
            {dist.ok > 0 && <span className={styles['segOk']} style={{ flexGrow: dist.ok }} />}
            {dist.warn > 0 && <span className={styles['segWarn']} style={{ flexGrow: dist.warn }} />}
            {dist.critical > 0 && <span className={styles['segCritical']} style={{ flexGrow: dist.critical }} />}
            {unscanned > 0 && <span className={styles['segUnscanned']} style={{ flexGrow: unscanned }} />}
          </div>
          <div className={styles['distLegend']}>
            <span className={styles['legendItem']}>
              <span className={`${styles['dot']} ${styles['dotOk']}`} aria-hidden={true} />
              {t('globalContext.dist.ok', { count: dist.ok.toLocaleString() })}
            </span>
            <button
              type="button"
              className={[
                styles['legendItem'],
                styles['legendClickable'],
                severityFilter === 'warn' ? styles['legendActive'] : '',
              ].filter(Boolean).join(' ')}
              aria-pressed={severityFilter === 'warn'}
              onClick={() => toggleSeverity('warn')}
            >
              <span className={`${styles['dot']} ${styles['dotWarn']}`} aria-hidden={true} />
              {t('globalContext.dist.warn', { count: dist.warn.toLocaleString() })}
            </button>
            <button
              type="button"
              className={[
                styles['legendItem'],
                styles['legendClickable'],
                severityFilter === 'critical' ? styles['legendActive'] : '',
              ].filter(Boolean).join(' ')}
              aria-pressed={severityFilter === 'critical'}
              onClick={() => toggleSeverity('critical')}
            >
              <span className={`${styles['dot']} ${styles['dotCritical']}`} aria-hidden={true} />
              {t('globalContext.dist.critical', { count: dist.critical.toLocaleString() })}
            </button>
            {unscanned > 0 && (
              <span className={styles['legendItem']}>
                <span className={`${styles['dot']} ${styles['dotUnscanned']}`} aria-hidden={true} />
                {t('globalContext.dist.unscanned', { count: unscanned.toLocaleString() })}
              </span>
            )}
          </div>
        </div>
      )}

      {/* Three summary mini-cards */}
      <div className={styles['kpiGrid']}>
        <div className={styles['kpiCard']} data-kpi="extra-loss">
          <span className={styles['kpiLabel']}>{t('globalContext.kpi.extraLoss')}</span>
          {buckets.length === 0
            ? (
              <>
                <span className={styles['kpiValueMuted']}>{t('globalContext.kpi.extraLossEmpty')}</span>
                <span className={styles['kpiMuted']}>
                  {scanned > 0 ? t('globalContext.kpi.extraLossUnpricedSub') : t('globalContext.kpi.noStructureData')}
                </span>
              </>
            )
            : (
              <div className={styles['currencyBuckets']}>
                {buckets.map(bucket => {
                  const sharePct = bucket.scannedSessionCost > 0
                    ? Math.round((bucket.total / bucket.scannedSessionCost) * 100)
                    : null
                  return (
                    <div key={bucket.currency} className={styles['currencyRow']} data-currency-bucket={bucket.currency}>
                      <div className={styles['currencyTop']}>
                        <span className={styles['kpiValue']}>
                          {formatHealthAmount(bucket.total, bucket.currency)}
                        </span>
                        {sharePct !== null && (
                          <span className={styles['kpiMuted']}>
                            {t('globalContext.kpi.extraLossShare', { pct: String(sharePct) })}
                          </span>
                        )}
                      </div>
                      <span className={styles['kpiSub']}>
                        {t('globalContext.kpi.extraLossBreak', {
                          stale: formatHealthAmount(bucket.oldToolReread, bucket.currency),
                          cache: formatHealthAmount(bucket.cacheMissDiff, bucket.currency),
                          retry: formatHealthAmount(bucket.retry, bucket.currency),
                        })}
                      </span>
                    </div>
                  )
                })}
                {buckets.length > 1 && (
                  <span className={styles['kpiMuted']}>{t('globalContext.kpi.extraLossMultiCurrencyNote')}</span>
                )}
              </div>
            )}
        </div>

        <div className={styles['kpiCard']} data-kpi="attention">
          <span className={styles['kpiLabel']}>{t('globalContext.kpi.attention')}</span>
          <span className={[
            styles['kpiValue'],
            dist.critical > 0 ? styles['kpiValueCritical'] : dist.warn > 0 ? styles['kpiValueWarn'] : '',
          ].filter(Boolean).join(' ')}>
            {t('globalContext.kpi.attentionCount', { count: abnormalTotal.toLocaleString() })}
          </span>
          {abnormalTotal > 0
            ? (
              <>
                <span className={styles['kpiSub']}>
                  {t('globalContext.kpi.attentionBreak', {
                    critical: dist.critical.toLocaleString(),
                    warn: dist.warn.toLocaleString(),
                  })}
                </span>
                {unpricedAbnormal > 0 && (
                  <span className={styles['kpiMuted']}>
                    {t('globalContext.kpi.attentionUnpriced', { count: unpricedAbnormal.toLocaleString() })}
                  </span>
                )}
              </>
            )
            : (
              <span className={styles['kpiMuted']}>
                {scanned > 0 ? t('globalContext.kpi.attentionClean') : t('globalContext.kpi.noStructureData')}
              </span>
            )}
        </div>

        <div className={styles['kpiCard']} data-kpi="structure">
          <span className={styles['kpiLabel']}>{t('globalContext.kpi.structure')}</span>
          {scanned === 0 || !hasRatioData
            ? (
              <span className={styles['kpiMuted']}>{t('globalContext.kpi.noStructureData')}</span>
            )
            : (
              <>
                <span className={styles['kpiSub']}>
                  {aggregates.avgOldToolRatio !== null
                    ? t('globalContext.kpi.avgOldTool', { pct: pctInt(aggregates.avgOldToolRatio) })
                    : '—'}
                  {' · '}
                  {aggregates.avgCacheReuseRate !== null
                    ? t('globalContext.kpi.avgCacheReuse', { pct: pctInt(aggregates.avgCacheReuseRate) })
                    : '—'}
                </span>
                <span className={styles['kpiMuted']}>
                  {t('globalContext.kpi.highPressure', {
                    count: aggregates.highPressureSessionCount.toLocaleString(),
                  })}
                  {(aggregates.modelSwitchSessionCount ?? 0) > 0
                    ? t('globalContext.kpi.modelSwitches', {
                      count: (aggregates.modelSwitchSessionCount ?? 0).toLocaleString(),
                    })
                    : ''}
                </span>
              </>
            )}
        </div>
      </div>

      {/* Heavy / action-advised sessions list */}
      <div className={styles['listSection']} ref={listSectionRef}>
        <div className={styles['listHead']}>
          <div className={styles['listHeadLeft']}>
            <span className={styles['listTitle']}>{t('globalContext.list.title')}</span>
            {totalPages > 1 && (
              <span className={styles['listCap']}>
                {t('globalContext.list.rangeSummary', {
                  from: rangeFrom.toLocaleString(),
                  to: rangeTo.toLocaleString(),
                  total: filteredRows.length.toLocaleString(),
                })}
              </span>
            )}
          </div>
          {abnormalTotal > 0 && (
            <div className={styles['listControls']}>
              <div className={styles['filterGroup']} role="group" aria-label={t('globalContext.list.title')}>
                <button
                  type="button"
                  className={severityFilter === 'all' ? `${styles['filterBtn']} ${styles['filterBtnActive']}` : styles['filterBtn']}
                  aria-pressed={severityFilter === 'all'}
                  onClick={() => setSeverityFilter('all')}
                >
                  {t('globalContext.list.filterAll', { count: String(reasonMatchedRows.length) })}
                </button>
                <button
                  type="button"
                  className={severityFilter === 'critical' ? `${styles['filterBtn']} ${styles['filterBtnActive']}` : styles['filterBtn']}
                  aria-pressed={severityFilter === 'critical'}
                  onClick={() => setSeverityFilter('critical')}
                >
                  {t('globalContext.list.filterCritical', {
                    count: String(reasonMatchedRows.filter(r => r.healthLevel === 'critical').length),
                  })}
                </button>
                <button
                  type="button"
                  className={severityFilter === 'warn' ? `${styles['filterBtn']} ${styles['filterBtnActive']}` : styles['filterBtn']}
                  aria-pressed={severityFilter === 'warn'}
                  onClick={() => setSeverityFilter('warn')}
                >
                  {t('globalContext.list.filterWarn', {
                    count: String(reasonMatchedRows.filter(r => r.healthLevel === 'warn').length),
                  })}
                </button>
              </div>
              <div className={styles['filterGroup']} role="group" aria-label={t('globalContext.sort.label')}>
                {REVIEW_SORTS.map(sortOption => (
                  <button
                    key={sortOption}
                    type="button"
                    className={reviewSort === sortOption ? `${styles['filterBtn']} ${styles['filterBtnActive']}` : styles['filterBtn']}
                    aria-pressed={reviewSort === sortOption}
                    onClick={() => setReviewSort(sortOption)}
                  >
                    {t(`globalContext.sort.${sortOption}`)}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {scanned === 0
          ? <div className={styles['empty']}>{t('globalContext.empty.noneScanned')}</div>
          : abnormalTotal === 0
            ? <div className={styles['empty']}>{t('globalContext.empty.allHealthy')}</div>
            : filteredRows.length === 0
              ? <div className={styles['empty']}>{t('globalContext.empty.filteredNone')}</div>
              : (
                <>
                  <div
                    className={fullPage ? `${styles['rows']} ${styles['rowsExpanded']}` : styles['rows']}
                    role="list"
                    aria-label={t('globalContext.list.title')}
                  >
                    {visibleRows.map(row => {
                      const openable = canOpen(row.sessionId)
                      const levelLabel = row.healthLevel === 'critical'
                        ? t('globalContext.level.critical')
                        : t('globalContext.level.warn')
                      const levelClass = row.healthLevel === 'critical'
                        ? `${styles['levelBadge']} ${styles['levelCritical']}`
                        : `${styles['levelBadge']} ${styles['levelWarn']}`
                      const occupancy = row.contextWindow > 0
                        ? t('globalContext.list.contextOccupancy', {
                          active: formatTokens(row.activeContextTokens),
                          window: formatTokens(row.contextWindow),
                          pct: pctInt(row.effectivePressure),
                        })
                        : t('globalContext.list.contextOccupancyNoWindow', {
                          active: formatTokens(row.activeContextTokens),
                          pct: pctInt(row.effectivePressure),
                        })
                      const hasLoss = row.pricingReliable && row.currency !== null && row.extraLossTotal !== null
                      const structuralFallback = row.oldToolRatio !== null && row.oldToolRatio > 0
                        ? t('globalContext.list.oldToolShare', { pct: pctInt(row.oldToolRatio) })
                        : row.prefixRetention !== null
                          ? t('globalContext.list.cacheReuse', { pct: pctInt(row.prefixRetention) })
                          : `${pctInt(row.effectivePressure)}%`
                      const reasonFilterVal = reasonFilterOf(row.triggerReason)
                      const reasonTagActive = reasonFilterVal !== null && reasonFilter === reasonFilterVal
                      const reasonInteractive = onReasonFilterChange !== undefined && reasonFilterVal !== null
                      const switchInteractive = onReasonFilterChange !== undefined
                      const switchActive = reasonFilter === 'model-switch'
                      const modelDisplay = formatAbnormalRowModelDisplay(row, t)
                      return (
                        <div key={row.sessionId} className={styles['item']} role="listitem" data-abnormal-session={row.sessionId}>
                          <div className={styles['itemMain']}>
                            <div className={styles['itemTop']}>
                              <span className={levelClass}>{levelLabel}</span>
                              <span
                                className={styles['itemTitle']}
                                title={row.title ?? row.sessionId}
                              >
                                {row.title ?? shortSessionId(row.sessionId)}
                              </span>
                              <button
                                type="button"
                                className={[
                                  styles['reasonTagBtn'],
                                  reasonInteractive ? styles['reasonTagClickable'] : '',
                                  reasonTagActive ? styles['reasonTagActive'] : '',
                                ].filter(Boolean).join(' ')}
                                aria-pressed={reasonInteractive ? reasonTagActive : undefined}
                                title={reasonCopy(row.triggerReason, row.latestCompactionPageFaults, t)}
                                data-reason-tag={row.triggerReason}
                                onClick={reasonInteractive
                                  ? () => onReasonFilterChange(reasonTagActive ? '' : reasonFilterVal)
                                  : undefined}
                              >
                                {reasonTagCopy(row.triggerReason, row.latestCompactionPageFaults, t)}
                              </button>
                              {(row.modelSwitchCount ?? 0) > 0 && (
                                <button
                                  type="button"
                                  className={[
                                    styles['reasonTagBtn'],
                                    switchInteractive ? styles['reasonTagClickable'] : '',
                                    switchActive ? styles['reasonTagActive'] : '',
                                  ].filter(Boolean).join(' ')}
                                  aria-pressed={switchInteractive ? switchActive : undefined}
                                  title={modelDisplay.switchTitle}
                                  data-model-switch-tag
                                  onClick={switchInteractive
                                    ? () => onReasonFilterChange(switchActive ? '' : 'model-switch')
                                    : undefined}
                                >
                                  {t('globalContext.list.modelSwitches', { count: String(row.modelSwitchCount) })}
                                </button>
                              )}
                            </div>
                            <div className={styles['itemMeta']}>
                              <span>{row.cwd === undefined ? t('session.untitledDir') : dirTailOf(belongedCwdOf(row.cwd))}</span>
                              {modelDisplay.modelText !== '' && (
                                modelDisplay.hasSwitchDetails
                                  ? (
                                    <span className={styles['modelMetaGroup']}>
                                      <span>·</span>
                                      <button
                                        type="button"
                                        className={styles['modelTriggerBtn']}
                                        aria-haspopup="dialog"
                                        title={modelDisplay.modelTitle}
                                        data-row-model-summary
                                        onClick={() => setSwitchDialogRow(row)}
                                      >
                                        {modelDisplay.modelText}
                                      </button>
                                    </span>
                                  )
                                  : (
                                    <span
                                      className={modelDisplay.modelTitle !== undefined ? styles['modelMetaHover'] : undefined}
                                      title={modelDisplay.modelTitle}
                                      data-row-model-summary
                                    >
                                      · {modelDisplay.modelText}
                                    </span>
                                  )
                              )}
                              <span>· {occupancy}</span>
                            </div>
                          </div>
                          <div className={styles['itemRight']}>
                            <div className={styles['itemMetric']}>
                              {hasLoss
                                ? (
                                  <span className={[
                                    styles['lossAmount'],
                                    row.healthLevel === 'critical' ? styles['lossAmountCritical'] : styles['lossAmountWarn'],
                                  ].join(' ')}>
                                    {formatHealthAmount(row.extraLossTotal!, row.currency!)}
                                  </span>
                                )
                                : (
                                  <>
                                    <span className={styles['unpricedMetric']}>{structuralFallback}</span>
                                    <span className={styles['metricSub']}>{t('globalContext.list.unpricedTag')}</span>
                                  </>
                                )}
                            </div>
                            {openable && (
                              <button
                                type="button"
                                className={styles['openBtn']}
                                onClick={() => onSessionOpen?.(row.sessionId)}
                              >
                                {t('globalContext.list.openSession')}
                              </button>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                  {totalPages > 1 && (
                    <nav className={styles['pagination']} aria-label={t('globalContext.list.paginationAria')}>
                      <span className={styles['paginationInfo']}>
                        {t('globalContext.list.rangeSummary', {
                          from: rangeFrom.toLocaleString(),
                          to: rangeTo.toLocaleString(),
                          total: filteredRows.length.toLocaleString(),
                        })}
                      </span>
                      <div className={styles['paginationControls']}>
                        <button
                          type="button"
                          className={styles['pageBtn']}
                          disabled={currentPage <= 1}
                          onClick={() => goToPage(currentPage - 1)}
                        >
                          {t('globalContext.list.prevPage')}
                        </button>
                        {pageItems.map(item => (
                          typeof item === 'number'
                            ? (
                              <button
                                key={item}
                                type="button"
                                className={item === currentPage ? `${styles['pageBtn']} ${styles['pageBtnActive']}` : styles['pageBtn']}
                                aria-label={t('globalContext.list.pageLabel', { page: String(item) })}
                                aria-current={item === currentPage ? 'page' : undefined}
                                onClick={() => goToPage(item)}
                              >
                                {item}
                              </button>
                            )
                            : (
                              <span key={item} className={styles['pageEllipsis']} aria-hidden="true">…</span>
                            )
                        ))}
                        <button
                          type="button"
                          className={styles['pageBtn']}
                          disabled={currentPage >= totalPages}
                          onClick={() => goToPage(currentPage + 1)}
                        >
                          {t('globalContext.list.nextPage')}
                        </button>
                      </div>
                    </nav>
                  )}
                </>
              )}
      </div>
      {switchDialogRow !== null && (
        <ModelSwitchTrailDialog
          row={switchDialogRow}
          onClose={() => setSwitchDialogRow(null)}
          t={t}
        />
      )}
    </div>
  )
}
