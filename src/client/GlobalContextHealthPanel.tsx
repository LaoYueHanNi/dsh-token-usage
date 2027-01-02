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
import { createPortal } from 'react-dom'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { useFloatingOverlay } from './use-floating-overlay.ts'
import type {
  ContextAdvisoryLevel,
  ContextAdvisoryOutcome,
  ContextHealthTriggerReason,
  DisplayCurrency,
  GlobalAbnormalSessionRow,
  GlobalAdvisoryOverview,
  GlobalAdvisoryRow,
  GlobalContextHealthOverview,
  GlobalImageCompressionOverview,
} from '../wire.ts'
import { COST_SUB_CENT_THRESHOLD, COST_ZERO_EPSILON, formatCompactBytes, formatTimeOfDay, formatTokens } from './format.ts'
import { HoverHint } from './HoverHint.tsx'
import { MenuSelect } from './MenuSelect.tsx'
import { belongedCwdOf, dirTailOf } from './project-rows.ts'
import { ToolAttributionPanel } from './ToolAttributionPanel.tsx'
import shared from './PricingDialog.module.css'
import surface from './surface.module.css'
import styles from './GlobalContextHealthPanel.module.css'

type AbnormalFilter = 'all' | 'critical' | 'warn'
type AdvisoryOutcomeFilter = 'all' | 'accepted' | 'declined' | 'ignored' | 'turn-ended' | 'advisory-only'

function advisoryTriggerText(trigger: string, t: TranslateNS<'token-usage'>): string {
  switch (trigger) {
    case 'host-prune-only': return t('advisory.trigger.host-prune-only')
    case 'painless-compaction-window': return t('advisory.trigger.painless-compaction-window')
    case 'intra-turn-step-rot': return t('advisory.trigger.intra-turn-step-rot')
    case 'axis-rot': return t('advisory.trigger.axis-rot')
    case 'axis-pressure': return t('advisory.trigger.axis-pressure')
    case 'multiplier-pressure-x-locality': return t('advisory.trigger.multiplier-pressure-x-locality')
    case 'model-initiated': return t('advisory.trigger.model-initiated')
    case 'model-deferred': return t('advisory.trigger.model-deferred')
    default: return trigger
  }
}

function formatAdvisoryStamp(ts: number): string {
  const date = new Date(ts)
  const now = new Date()
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate()
  if (sameDay) return formatTimeOfDay(ts)
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  return `${mm}-${dd} ${formatTimeOfDay(ts)}`
}

function advisoryResultText(row: GlobalAdvisoryRow, t: TranslateNS<'token-usage'>): { text: string; tone: 'success' | 'muted' } {
  if (row.outcome === 'accepted') {
    if (row.compactionStatus === 'succeeded' && row.savedTokens !== undefined && row.savedTokens > 0) {
      return { text: t('advisory.tail.saved', { tokens: formatTokens(row.savedTokens) }), tone: 'success' }
    }
    if (row.compactionStatus === 'failed') return { text: t('advisory.tail.failed'), tone: 'muted' }
    if (row.compactionStatus === 'skipped') return { text: t('advisory.tail.skipped'), tone: 'muted' }
    return { text: t('advisory.tail.scheduled', { mode: row.retainMode ?? 'normal' }), tone: 'muted' }
  }
  if (row.outcome === 'declined' && row.cooldownSteps !== undefined && row.cooldownSteps > 0) {
    return { text: t('advisory.tail.cooldown', { steps: String(row.cooldownSteps) }), tone: 'muted' }
  }
  if (row.outcome === 'advisory-only') return { text: t('advisory.tail.advisoryOnly'), tone: 'muted' }
  if (row.outcome === 'turn-ended') return { text: t('advisory.tail.turnEnded'), tone: 'muted' }
  if (row.outcome === 'ignored') return { text: t('advisory.tail.ignored'), tone: 'muted' }
  return { text: t('advisory.outcome.pending'), tone: 'muted' }
}

/** Max session groups on one advisory page: collapsed group headers line up with
 * the 10-row abnormal-session page so the equal-height row stays filled. */
const ADVISORY_GROUP_PAGE_SIZE = 9
/** Fixed display order for the per-group outcome tally badges. */
const ADVISORY_OUTCOME_TALLY_ORDER: readonly ContextAdvisoryOutcome[] = [
  'accepted',
  'declined',
  'ignored',
  'turn-ended',
  'advisory-only',
  'pending',
]
const ADVISORY_LEVEL_TALLY_ORDER: readonly ContextAdvisoryLevel[] = ['critical', 'warn']
const ADVISORY_OUTCOME_TALLY_SET = new Set<ContextAdvisoryOutcome>(ADVISORY_OUTCOME_TALLY_ORDER)
const ADVISORY_LEVEL_TALLY_SET = new Set<ContextAdvisoryLevel>(ADVISORY_LEVEL_TALLY_ORDER)
type AdvisoryGroupTallyItem =
  | { readonly kind: 'level'; readonly level: ContextAdvisoryLevel; readonly count: number }
  | { readonly kind: 'outcome'; readonly outcome: ContextAdvisoryOutcome; readonly count: number }

interface AdvisorySessionGroup {
  readonly sessionId: string
  readonly sessionTitle: string
  readonly latestTs: number
  readonly rows: readonly GlobalAdvisoryRow[]
}

function formatAdvisoryFullStamp(ts: number): string {
  const date = new Date(ts)
  const yyyy = String(date.getFullYear())
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd} ${formatTimeOfDay(ts)}`
}

function groupAdvisoriesBySession(rows: readonly GlobalAdvisoryRow[]): readonly AdvisorySessionGroup[] {
  const map = new Map<string, { sessionId: string; sessionTitle: string; latestTs: number; rows: GlobalAdvisoryRow[] }>()
  for (const row of rows) {
    const existing = map.get(row.sessionId)
    if (existing !== undefined) {
      existing.rows.push(row)
      if (row.ts > existing.latestTs) existing.latestTs = row.ts
      if (existing.sessionTitle === shortSessionId(row.sessionId) && row.sessionTitle !== undefined && row.sessionTitle !== '') {
        existing.sessionTitle = row.sessionTitle
      }
    } else {
      map.set(row.sessionId, {
        sessionId: row.sessionId,
        sessionTitle: row.sessionTitle !== undefined && row.sessionTitle !== '' ? row.sessionTitle : shortSessionId(row.sessionId),
        latestTs: row.ts,
        rows: [row],
      })
    }
  }
  return Array.from(map.values())
    .map(group => ({
      ...group,
      rows: group.rows.sort((a, b) => b.ts - a.ts),
    }))
    .sort((a, b) => b.latestTs - a.latestTs)
}

/** Split grouped advisories into pages without splitting a session group across pages. */
export function paginateAdvisoryGroups(
  groups: readonly AdvisorySessionGroup[],
): readonly (readonly AdvisorySessionGroup[])[] {
  const pages: AdvisorySessionGroup[][] = []
  for (let start = 0; start < groups.length; start += ADVISORY_GROUP_PAGE_SIZE) {
    pages.push(groups.slice(start, start + ADVISORY_GROUP_PAGE_SIZE))
  }
  return pages
}

/** Count each non-zero severity level and outcome inside one session group, in fixed display order. */
function tallyAdvisoryGroup(
  rows: readonly GlobalAdvisoryRow[],
): readonly AdvisoryGroupTallyItem[] {
  const levelCounts = new Map<ContextAdvisoryLevel, number>()
  const outcomeCounts = new Map<ContextAdvisoryOutcome, number>()
  for (const row of rows) {
    if (ADVISORY_LEVEL_TALLY_SET.has(row.level)) {
      levelCounts.set(row.level, (levelCounts.get(row.level) ?? 0) + 1)
    }
    if (ADVISORY_OUTCOME_TALLY_SET.has(row.outcome)) {
      outcomeCounts.set(row.outcome, (outcomeCounts.get(row.outcome) ?? 0) + 1)
    }
  }
  return [
    ...ADVISORY_LEVEL_TALLY_ORDER.flatMap(level => {
      const count = levelCounts.get(level) ?? 0
      return count > 0 ? [{ kind: 'level' as const, level, count }] : []
    }),
    ...ADVISORY_OUTCOME_TALLY_ORDER.flatMap(outcome => {
      const count = outcomeCounts.get(outcome) ?? 0
      return count > 0 ? [{ kind: 'outcome' as const, outcome, count }] : []
    }),
  ]
}

function tallyToneClass(item: AdvisoryGroupTallyItem): string {
  if (item.kind === 'level') {
    return item.level === 'critical'
      ? styles['advGroupTallyCritical'] ?? ''
      : styles['advGroupTallyWarn'] ?? ''
  }
  if (item.outcome === 'accepted') return styles['advGroupTallyAccepted'] ?? ''
  if (item.outcome === 'declined') return styles['advGroupTallyDeclined'] ?? ''
  return ''
}

function GlobalImageCompressionSection({
  overview,
  compact,
  t,
}: {
  overview: GlobalImageCompressionOverview
  compact: boolean
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const totalOps = overview.compressedCount + overview.reusedCount
  if (totalOps === 0 && compact) return null
  const reusePct = overview.reuseRatio !== null ? `${Math.round(overview.reuseRatio * 100)}%` : '—'
  const userBytes = overview.bySource.user.totalSavedBytes
  const toolBytes = overview.bySource.tool.totalSavedBytes
  const totalSourceBytes = userBytes + toolBytes
  const userShare = totalSourceBytes > 0 ? Math.round((userBytes / totalSourceBytes) * 100) : 0
  const toolShare = totalSourceBytes > 0 ? 100 - userShare : 0

  return (
    <section
      className={`${surface['surface']} ${styles['card']}`}
      data-global-image-compression-section
      aria-label={t('globalContext.imageCompression.title')}
    >
      <div className={styles['imgCompHeader']}>
        <div className={styles['imgCompTitleRow']}>
          <span className={styles['imgCompTitle']}>{t('globalContext.imageCompression.title')}</span>
          <HoverHint label={t('globalContext.imageCompression.helpTip')} side="top" align="start" maxWidth={380}>
            <span
              className={styles['imgCompHelpBadge']}
              tabIndex={0}
              role="note"
              aria-label={t('globalContext.imageCompression.helpLabel')}
              data-image-compression-help
            >
              ?
            </span>
          </HoverHint>
        </div>
        <span className={styles['imgCompSub']}>
          {totalOps > 0
            ? t('globalContext.imageCompression.subtitle', { sessions: String(overview.sessionCount) })
            : t('globalContext.imageCompression.empty')}
        </span>
      </div>
      {totalOps > 0 && (
        <div className={styles['imgCompGrid']}>
          <div className={styles['imgCompMetric']}>
            <span className={styles['imgCompLabel']}>{t('globalContext.imageCompression.kpi.saved')}</span>
            <strong className={`${styles['imgCompValue']} ${styles['imgCompAccent']}`}>
              {formatCompactBytes(overview.totalSavedBytes)}
            </strong>
            <span className={styles['imgCompHint']}>
              {t('globalContext.imageCompression.kpi.savedSplit', {
                first: formatCompactBytes(overview.firstSavedBytes),
                reused: formatCompactBytes(overview.reusedSavedBytes),
              })}
            </span>
          </div>
          <div className={styles['imgCompMetric']}>
            <span className={styles['imgCompLabel']}>{t('globalContext.imageCompression.kpi.reuse')}</span>
            <strong className={styles['imgCompValue']}>{reusePct}</strong>
            <span className={styles['imgCompHint']}>
              {t('globalContext.imageCompression.kpi.reuseSplit', {
                compressed: String(overview.compressedCount),
                reused: String(overview.reusedCount),
              })}
            </span>
          </div>
          <div className={styles['imgCompMetric']}>
            <span className={styles['imgCompLabel']}>{t('globalContext.imageCompression.kpi.source')}</span>
            <div className={styles['imgCompSourceBar']} aria-hidden="true">
              {userShare > 0 && (
                <div className={styles['imgCompSourceUser']} style={{ width: `${userShare}%` }} />
              )}
              {toolShare > 0 && (
                <div className={styles['imgCompSourceTool']} style={{ width: `${toolShare}%` }} />
              )}
            </div>
            <div className={styles['imgCompSourceLegend']}>
              <span>
                <span className={`${styles['imgCompSwatch']} ${styles['imgCompSwatchUser']}`} aria-hidden="true" />
                {t('globalContext.imageCompression.source.user', {
                  bytes: formatCompactBytes(userBytes),
                  count: String(overview.bySource.user.compressedCount),
                })}
              </span>
              <span>
                <span className={`${styles['imgCompSwatch']} ${styles['imgCompSwatchTool']}`} aria-hidden="true" />
                {t('globalContext.imageCompression.source.tool', {
                  bytes: formatCompactBytes(toolBytes),
                  count: String(overview.bySource.tool.compressedCount),
                })}
              </span>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}

function AdvisoryDetailPopover({
  row,
  anchorEl,
  canOpen,
  onSessionOpen,
  onClose,
  t,
}: {
  row: GlobalAdvisoryRow
  anchorEl: HTMLElement
  canOpen: boolean
  onSessionOpen?: ((sessionId: string) => void) | undefined
  onClose: () => void
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const overlay = useFloatingOverlay({
    open: true,
    anchor: anchorEl,
    panelRef: popoverRef,
    preferredSide: 'bottom',
    align: 'center',
    gap: 8,
    margin: 12,
    estimatedWidth: 380,
    estimatedHeight: 260,
    constrainHeight: true,
    maxHeightCap: 420,
    onOutsideScroll: 'reposition',
    dismissOnOutsidePointer: true,
    restoreFocusOnDismiss: true,
    onDismiss: onClose,
    layoutDeps: [row],
  })

  const label = row.sessionTitle !== undefined && row.sessionTitle !== ''
    ? row.sessionTitle
    : shortSessionId(row.sessionId)
  const res = advisoryResultText(row, t)
  const badgeTone = row.outcome === 'accepted'
    ? styles['advBadgeAccepted'] ?? ''
    : row.outcome === 'declined'
      ? styles['advBadgeDeclined'] ?? ''
      : styles['advBadgeMuted'] ?? ''
  const levelBadgeTone = row.level === 'critical'
    ? styles['advLevelBadgeCritical'] ?? ''
    : styles['advLevelBadgeWarn'] ?? ''
  const triggerDetail = `${advisoryTriggerText(row.triggerReason, t)}${row.occupancyPct > 0 ? ` · ${String(row.occupancyPct)}%` : ''}`
  const hasReason = row.reason !== undefined && row.reason.trim() !== ''

  const popover = (
    <div
      ref={popoverRef}
      role="dialog"
      aria-modal="false"
      aria-label={t('globalContext.advisories.detail.title')}
      className={styles['advDetailPopover']}
      style={{
        left: `${overlay.left}px`,
        top: `${overlay.top}px`,
        ...(overlay.maxHeight !== undefined ? { maxHeight: `${overlay.maxHeight}px` } : {}),
      }}
      data-advisory-detail-dialog
    >
      <div className={styles['advDetailHead']}>
        <span className={styles['advDetailTitle']}>{t('globalContext.advisories.detail.title')}</span>
        <button
          type="button"
          className={shared['dialogClose']}
          aria-label={t('globalContext.advisories.detail.close')}
          onClick={overlay.dismissWithFocus}
        >
          ✕
        </button>
      </div>

      <div className={styles['advDetailHeader']}>
        <div className={styles['advDetailSessionRow']}>
          <span className={styles['advDetailSession']} title={label}>{label}</span>
          {canOpen && (
            <button
              type="button"
              className={styles['openBtn']}
              onClick={() => {
                onClose()
                onSessionOpen?.(row.sessionId)
              }}
            >
              {t('globalContext.list.openSession')}
            </button>
          )}
        </div>
        <div className={styles['advDetailTags']}>
          <span className={`${styles['advLevelBadge']} ${levelBadgeTone}`}>
            {t(row.level === 'critical' ? 'advisory.level.critical' : 'advisory.level.warn')}
          </span>
          <span className={`${styles['advBadge']} ${badgeTone}`}>
            {t(`advisory.outcome.${row.outcome}`)}
          </span>
          {row.proactive === true && (
            <span className={`${styles['advBadge']} ${styles['advBadgeMuted']}`}>
              {t('globalContext.advisories.detail.proactive')}
            </span>
          )}
          <span className={styles['advDetailStamp']}>{formatAdvisoryFullStamp(row.ts)}</span>
        </div>
      </div>

      <dl className={styles['advDetailList']}>
        <div className={styles['advDetailRow']}>
          <dt className={styles['advDetailLabel']}>{t('globalContext.advisories.detail.trigger')}</dt>
          <dd className={styles['advDetailValue']}>{triggerDetail}</dd>
        </div>
        <div className={styles['advDetailRow']}>
          <dt className={styles['advDetailLabel']}>{t('globalContext.advisories.detail.result')}</dt>
          <dd className={res.tone === 'success' ? `${styles['advDetailValue']} ${styles['advToneAccepted']} ${styles['advMono']}` : styles['advDetailValue']}>
            {res.text}
          </dd>
        </div>
        <div className={styles['advDetailRow']}>
          <dt className={styles['advDetailLabel']}>{t('globalContext.advisories.detail.reason')}</dt>
          <dd className={hasReason ? `${styles['advDetailValue']} ${styles['advDetailReason']}` : `${styles['advDetailValue']} ${styles['advMuted']}`}>
            {hasReason ? row.reason : t('globalContext.advisories.detail.reasonEmpty')}
          </dd>
        </div>
        {row.activeTokens > 0 && (
          <div className={styles['advDetailRow']}>
            <dt className={styles['advDetailLabel']}>{t('globalContext.advisories.detail.context')}</dt>
            <dd className={`${styles['advDetailValue']} ${styles['advMono']}`}>
              {formatTokens(row.activeTokens)} tokens{row.occupancyPct > 0 ? ` (${String(row.occupancyPct)}%)` : ''}
            </dd>
          </div>
        )}
        {row.model !== undefined && row.model !== '' && (
          <div className={styles['advDetailRow']}>
            <dt className={styles['advDetailLabel']}>{t('globalContext.advisories.detail.model')}</dt>
            <dd className={styles['advDetailValue']}>{row.model}</dd>
          </div>
        )}
        {row.cwd !== undefined && row.cwd !== '' && (
          <div className={styles['advDetailRow']}>
            <dt className={styles['advDetailLabel']}>{t('globalContext.advisories.detail.project')}</dt>
            <dd className={styles['advDetailValue']} title={row.cwd}>{dirTailOf(belongedCwdOf(row.cwd))}</dd>
          </div>
        )}
      </dl>
    </div>
  )

  return overlay.portalTarget !== null ? createPortal(popover, overlay.portalTarget) : popover
}

export function GlobalAdvisorySection({
  advisories,
  compact,
  canOpen,
  onSessionOpen,
  t,
}: {
  advisories: GlobalAdvisoryOverview
  compact: boolean
  canOpen: (sessionId: string) => boolean
  onSessionOpen?: ((sessionId: string) => void) | undefined
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const [filter, setFilter] = useState<AdvisoryOutcomeFilter>('all')
  const [page, setPage] = useState(1)
  const [expandedSessions, setExpandedSessions] = useState<ReadonlySet<string>>(() => new Set())
  const [detailState, setDetailState] = useState<{ row: GlobalAdvisoryRow; anchorEl: HTMLElement } | null>(null)
  const advGroupsRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setPage(1)
    setDetailState(null)
    setExpandedSessions(new Set())
    if (advGroupsRef.current !== null) advGroupsRef.current.scrollTop = 0
  }, [filter, advisories])

  const filtered = useMemo(() => {
    if (filter === 'all') return advisories.rows
    return advisories.rows.filter(row => row.outcome === filter)
  }, [advisories.rows, filter])

  const groups = useMemo(() => groupAdvisoriesBySession(filtered), [filtered])
  const pages = useMemo(() => paginateAdvisoryGroups(groups), [groups])

  if (compact && advisories.total === 0) return null
  const totalPages = Math.max(1, pages.length)
  const currentPage = Math.min(page, totalPages)
  const visibleGroups = pages[currentPage - 1] ?? []
  const groupsBeforePage = pages
    .slice(0, currentPage - 1)
    .reduce((sum, p) => sum + p.length, 0)
  const acceptPctText = advisories.acceptanceRate !== null
    ? `${String(Math.round(advisories.acceptanceRate * 100))}%`
    : '—'

  const toggleGroup = (sessionId: string): void => {
    setExpandedSessions(prev => {
      const next = new Set(prev)
      if (next.has(sessionId)) {
        next.delete(sessionId)
        setDetailState(curr => (curr?.row.sessionId === sessionId ? null : curr))
      } else {
        next.add(sessionId)
      }
      return next
    })
  }

  const filterChips: readonly { key: AdvisoryOutcomeFilter; label: string; count: number }[] = [
    { key: 'all', label: t('globalContext.advisories.filter.all'), count: advisories.total },
    { key: 'accepted', label: t('advisory.outcome.accepted'), count: advisories.accepted },
    { key: 'declined', label: t('advisory.outcome.declined'), count: advisories.declined },
    { key: 'ignored', label: t('advisory.outcome.ignored'), count: advisories.ignored },
    ...((advisories.turnEnded ?? 0) > 0
      ? [{ key: 'turn-ended' as const, label: t('advisory.outcome.turn-ended'), count: advisories.turnEnded ?? 0 }]
      : []),
    ...(advisories.advisoryOnly > 0
      ? [{ key: 'advisory-only' as const, label: t('advisory.outcome.advisory-only'), count: advisories.advisoryOnly }]
      : []),
  ]

  const badgeToneClass = (outcome: ContextAdvisoryOutcome): string => {
    if (outcome === 'accepted') return styles['advBadgeAccepted'] ?? ''
    if (outcome === 'declined') return styles['advBadgeDeclined'] ?? ''
    return styles['advBadgeMuted'] ?? ''
  }

  return (
    <section
      className={`${surface['surface']} ${styles['card']} ${styles['advisorySection']}`}
      data-global-advisory-section
    >
      <div className={styles['advisoryHead']}>
        <div className={styles['advisoryTitleGroup']}>
          <span className={styles['advisoryTitle']}>{t('globalContext.advisories.title')}</span>
          <span className={styles['advisorySub']}>{t('globalContext.advisories.subtitle')}</span>
        </div>
        {advisories.total > 0 && (
          <div className={styles['advisoryFilters']} role="group" aria-label={t('globalContext.advisories.title')}>
            {filterChips.map(chip => (
              <button
                key={chip.key}
                type="button"
                className={filter === chip.key ? `${styles['advFilterBtn']} ${styles['advFilterBtnActive']}` : styles['advFilterBtn']}
                aria-pressed={filter === chip.key}
                onClick={() => setFilter(chip.key)}
              >
                {chip.label} ({chip.count})
              </button>
            ))}
          </div>
        )}
      </div>

      <div className={styles['advKpiGrid']}>
        <div className={styles['advKpiCard']}>
          <span className={styles['advKpiLabel']}>{t('globalContext.advisories.kpi.total')}</span>
          <div className={styles['advKpiValueRow']}>
            <strong className={styles['advKpiValue']}>{advisories.total.toLocaleString()}</strong>
            <span className={styles['advKpiMeta']}>
              {t('globalContext.advisories.kpi.split', {
                warn: String(advisories.warnCount),
                critical: String(advisories.criticalCount),
              })}
            </span>
          </div>
        </div>
        <div className={styles['advKpiCard']}>
          <span className={styles['advKpiLabel']}>{t('globalContext.advisories.kpi.accepted')}</span>
          <div className={styles['advKpiValueRow']}>
            <strong className={`${styles['advKpiValue']} ${styles['advToneAccepted']}`}>{advisories.accepted.toLocaleString()}</strong>
            <span className={styles['advKpiMeta']}>
              {t('globalContext.advisories.kpi.rate', { rate: acceptPctText })}
            </span>
          </div>
        </div>
        <div className={styles['advKpiCard']}>
          <span className={styles['advKpiLabel']}>{t('globalContext.advisories.kpi.declined')}</span>
          <div className={styles['advKpiValueRow']}>
            <strong className={`${styles['advKpiValue']} ${styles['advToneDeclined']}`}>{advisories.declined.toLocaleString()}</strong>
            <span className={styles['advKpiMeta']}>
              {t('globalContext.advisories.kpi.ignoredCount', { count: String(advisories.ignored) })}
            </span>
          </div>
        </div>
        <div className={styles['advKpiCard']}>
          <span className={styles['advKpiLabel']}>{t('globalContext.advisories.kpi.saved')}</span>
          <div className={styles['advKpiValueRow']}>
            <strong className={styles['advKpiValue']}>
              {advisories.totalSavedTokens > 0 ? formatTokens(advisories.totalSavedTokens) : '—'}
            </strong>
            <span className={styles['advKpiMeta']}>tokens</span>
          </div>
        </div>
      </div>

      {visibleGroups.length === 0
        ? (
          <div className={styles['advEmpty']}>
            {t(advisories.total === 0 ? 'globalContext.advisories.empty' : 'globalContext.advisories.emptyFilter')}
          </div>
        )
        : (
          <>
            <div
              ref={advGroupsRef}
              className={styles['advGroups']}
              role="list"
              aria-label={t('globalContext.advisories.title')}
            >
              {visibleGroups.map(group => {
                const openable = canOpen(group.sessionId)
                const expanded = expandedSessions.has(group.sessionId)
                const groupTally = tallyAdvisoryGroup(group.rows)
                return (
                  <div
                    key={group.sessionId}
                    className={styles['advGroup']}
                    role="listitem"
                    data-advisory-session-group={group.sessionId}
                  >
                    <div className={styles['advGroupHead']}>
                      <button
                        type="button"
                        className={styles['advGroupToggle']}
                        aria-expanded={expanded}
                        onClick={() => toggleGroup(group.sessionId)}
                      >
                        <span className={styles['advGroupArrow']} aria-hidden="true">{expanded ? '▾' : '▸'}</span>
                        <span className={styles['advGroupTitle']} title={group.sessionTitle}>{group.sessionTitle}</span>
                        <span className={styles['advGroupCount']}>
                          {t('globalContext.advisories.groupCount', { count: String(group.rows.length) })}
                        </span>
                        <span className={styles['advGroupTally']} data-advisory-group-tally>
                          {groupTally.map(item => (
                            <span
                              key={item.kind === 'level' ? `level-${item.level}` : `outcome-${item.outcome}`}
                              className={`${styles['advGroupTallyItem']} ${tallyToneClass(item)}`}
                            >
                              {item.kind === 'level'
                                ? `${t(item.level === 'critical' ? 'advisory.level.critical' : 'advisory.level.warn')} ${item.count}`
                                : `${t(`advisory.outcome.${item.outcome}`)} ${item.count}`}
                            </span>
                          ))}
                        </span>
                      </button>
                      {openable && (
                        <button
                          type="button"
                          className={styles['openBtn']}
                          onClick={() => onSessionOpen?.(group.sessionId)}
                        >
                          {t('globalContext.list.openSession')}
                        </button>
                      )}
                    </div>
                    {expanded && (
                      <div className={styles['advGroupRows']}>
                        {group.rows.map(row => {
                          const levelBadgeTone = row.level === 'critical'
                            ? styles['advLevelBadgeCritical'] ?? ''
                            : styles['advLevelBadgeWarn'] ?? ''
                          const isSelected = detailState?.row.id === row.id
                          return (
                            <button
                              key={row.id}
                              type="button"
                              className={isSelected ? `${styles['advRowBtn']} ${styles['advRowBtnActive']}` : styles['advRowBtn']}
                              aria-haspopup="dialog"
                              aria-expanded={isSelected}
                              data-advisory-row={row.id}
                              onClick={event => {
                                const anchorEl = event.currentTarget
                                setDetailState(prev => (prev?.row.id === row.id ? null : { row, anchorEl }))
                              }}
                            >
                              <span className={styles['advRowLeft']}>
                                <span className={`${styles['advLevelBadge']} ${levelBadgeTone}`}>
                                  {t(row.level === 'critical' ? 'advisory.level.critical' : 'advisory.level.warn')}
                                </span>
                                <span className={`${styles['advBadge']} ${badgeToneClass(row.outcome)}`}>
                                  {t(`advisory.outcome.${row.outcome}`)}
                                </span>
                              </span>
                              <span className={styles['advRowRight']}>
                                <span className={styles['advMono']}>{formatAdvisoryStamp(row.ts)}</span>
                                <span className={styles['advRowChevron']} aria-hidden="true">›</span>
                              </span>
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
            {totalPages > 1 && (
              <div className={styles['pagination']}>
                <span className={styles['paginationInfo']}>
                  {t('globalContext.advisories.groupSummary', {
                    from: String(groupsBeforePage + 1),
                    to: String(groupsBeforePage + visibleGroups.length),
                    total: String(groups.length),
                  })}
                </span>
                <div className={styles['paginationControls']}>
                  <button
                    type="button"
                    className={styles['pageBtn']}
                    disabled={currentPage <= 1}
                    onClick={() => {
                      setDetailState(null)
                      setExpandedSessions(new Set())
                      setPage(p => Math.max(1, p - 1))
                      if (advGroupsRef.current !== null) advGroupsRef.current.scrollTop = 0
                    }}
                  >
                    {t('globalContext.list.prevPage')}
                  </button>
                  <button
                    type="button"
                    className={styles['pageBtn']}
                    disabled={currentPage >= totalPages}
                    onClick={() => {
                      setDetailState(null)
                      setExpandedSessions(new Set())
                      setPage(p => Math.min(totalPages, p + 1))
                      if (advGroupsRef.current !== null) advGroupsRef.current.scrollTop = 0
                    }}
                  >
                    {t('globalContext.list.nextPage')}
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      {detailState !== null && (
        <AdvisoryDetailPopover
          row={detailState.row}
          anchorEl={detailState.anchorEl}
          canOpen={canOpen(detailState.row.sessionId)}
          onSessionOpen={onSessionOpen}
          onClose={() => setDetailState(null)}
          t={t}
        />
      )}
    </section>
  )
}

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
/** Select value for rows without a cwd; distinct from the empty "all projects" value. */
const UNASSIGNED_PROJECT_KEY = '\u0000untitled'

export interface AbnormalProjectGroup {
  readonly key: string
  readonly label: string | undefined
  readonly title: string | undefined
  readonly rows: readonly GlobalAbnormalSessionRow[]
}

/** Project bucket of one abnormal row: directory tail after worktree folding. */
function abnormalProjectKeyOf(row: GlobalAbnormalSessionRow): string {
  if (row.cwd === undefined || row.cwd.trim() === '') return UNASSIGNED_PROJECT_KEY
  const tail = dirTailOf(belongedCwdOf(row.cwd))
  return tail === '' ? UNASSIGNED_PROJECT_KEY : tail
}

/** Group abnormal sessions by project, preserving each group's first-seen order
 * and the row order (sort order) inside it. Worktree checkouts fold onto their
 * repository and paths sharing a directory tail merge, matching the dashboard's
 * project dimension. Rows without a cwd share the untitled bucket. */
export function groupAbnormalRowsByProject(
  rows: readonly GlobalAbnormalSessionRow[],
): readonly AbnormalProjectGroup[] {
  const groups = new Map<string, { key: string; label: string | undefined; title: string | undefined; rows: GlobalAbnormalSessionRow[] }>()
  for (const row of rows) {
    const hasCwd = row.cwd !== undefined && row.cwd.trim() !== ''
    const owned = hasCwd ? belongedCwdOf(row.cwd!) : undefined
    const rawLabel = owned === undefined ? undefined : dirTailOf(owned)
    const label = rawLabel !== undefined && rawLabel !== '' ? rawLabel : undefined
    const key = abnormalProjectKeyOf(row)
    let group = groups.get(key)
    if (group === undefined) {
      group = { key, label, title: label !== undefined ? owned : undefined, rows: [] }
      groups.set(key, group)
    }
    group.rows.push(row)
  }
  return Array.from(groups.values())
}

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
  if (!Number.isFinite(amount) || amount <= COST_ZERO_EPSILON) return `${symbol}0.00`
  if (amount < COST_SUB_CENT_THRESHOLD) return `<${symbol}0.01`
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
      onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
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
  const [projectFilter, setProjectFilter] = useState('')
  const [page, setPage] = useState(1)
  const [switchDialogRow, setSwitchDialogRow] = useState<GlobalAbnormalSessionRow | null>(null)
  const listSectionRef = useRef<HTMLElement | null>(null)
  const rowsListRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setPage(1)
    if (rowsListRef.current !== null) rowsListRef.current.scrollTop = 0
  }, [overview, reasonFilter, severityFilter, reviewSort, projectFilter])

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

  const projectOptions = useMemo(() => {
    const groups = groupAbnormalRowsByProject(reasonMatchedRows)
    return groups
      .map(group => ({ value: group.key, label: group.label ?? t('session.untitledDir') }))
      .sort((a, b) => a.label.localeCompare(b.label))
  }, [reasonMatchedRows, t])

  const effectiveProjectFilter = projectFilter !== '' && projectOptions.some(option => option.value === projectFilter)
    ? projectFilter
    : ''

  useEffect(() => {
    if (projectFilter !== '' && effectiveProjectFilter === '') {
      setProjectFilter('')
    }
  }, [projectFilter, effectiveProjectFilter])

  const projectMatchedRows = useMemo<readonly GlobalAbnormalSessionRow[]>(() => {
    if (effectiveProjectFilter === '') return reasonMatchedRows
    return reasonMatchedRows.filter(row => abnormalProjectKeyOf(row) === effectiveProjectFilter)
  }, [reasonMatchedRows, effectiveProjectFilter])

  const filteredRows = useMemo<readonly GlobalAbnormalSessionRow[]>(() => {
    const base = severityFilter === 'all'
      ? projectMatchedRows
      : projectMatchedRows.filter(row => row.healthLevel === severityFilter)
    if (reviewSort === 'loss') return base
    const copy = [...base]
    if (reviewSort === 'pressure') {
      return copy.sort((a, b) => b.effectivePressure - a.effectivePressure || b.lastTime - a.lastTime)
    }
    if (reviewSort === 'rot') {
      return copy.sort((a, b) => (b.oldToolRatio ?? -1) - (a.oldToolRatio ?? -1) || b.lastTime - a.lastTime)
    }
    return copy.sort((a, b) => b.lastTime - a.lastTime)
  }, [projectMatchedRows, severityFilter, reviewSort])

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
    if (rowsListRef.current !== null) rowsListRef.current.scrollTop = 0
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

  const showAdvisories = overview?.advisories !== undefined
    && (!compact || overview.advisories.total > 0)

  return (
    <div className={compact ? `${styles['root']} ${styles['compact']}` : styles['root']} data-global-context-health-panel>
      <section className={`${surface['surface']} ${styles['card']} ${styles['summaryCard']}`} data-context-health-summary-card>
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
      </section>

      <div
        className={`${showAdvisories ? styles['detailGrid'] : `${styles['detailGrid']} ${styles['detailGridSingle']}`}${fullPage ? ` ${styles['detailGridFullPage'] ?? ''}` : ''}`}
        data-context-health-detail-grid
      >
      {/* Heavy / action-advised sessions list */}
      <section
        className={`${surface['surface']} ${styles['card']} ${styles['listSection']}`}
        ref={listSectionRef}
        data-abnormal-review-card
      >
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
              <MenuSelect
                ariaLabel={t('globalContext.list.projectFilter')}
                grow
                compact
                floating
                searchable
                searchPlaceholder={t('globalContext.list.projectSearch')}
                emptyText={t('globalContext.list.projectSearchEmpty')}
                value={effectiveProjectFilter}
                options={[{ value: '', label: t('filter.allProjects') }, ...projectOptions]}
                onChange={setProjectFilter}
              />
              <div className={styles['filterGroup']} role="group" aria-label={t('globalContext.list.title')}>
                <button
                  type="button"
                  className={severityFilter === 'all' ? `${styles['filterBtn']} ${styles['filterBtnActive']}` : styles['filterBtn']}
                  aria-pressed={severityFilter === 'all'}
                  onClick={() => setSeverityFilter('all')}
                >
                  {t('globalContext.list.filterAll', { count: String(projectMatchedRows.length) })}
                </button>
                <button
                  type="button"
                  className={severityFilter === 'critical' ? `${styles['filterBtn']} ${styles['filterBtnActive']}` : styles['filterBtn']}
                  aria-pressed={severityFilter === 'critical'}
                  onClick={() => setSeverityFilter('critical')}
                >
                  {t('globalContext.list.filterCritical', {
                    count: String(projectMatchedRows.filter(r => r.healthLevel === 'critical').length),
                  })}
                </button>
                <button
                  type="button"
                  className={severityFilter === 'warn' ? `${styles['filterBtn']} ${styles['filterBtnActive']}` : styles['filterBtn']}
                  aria-pressed={severityFilter === 'warn'}
                  onClick={() => setSeverityFilter('warn')}
                >
                  {t('globalContext.list.filterWarn', {
                    count: String(projectMatchedRows.filter(r => r.healthLevel === 'warn').length),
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
                    ref={rowsListRef}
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
      </section>
      {showAdvisories && overview?.advisories !== undefined && (
        <GlobalAdvisorySection
          advisories={overview.advisories}
          compact={compact}
          canOpen={canOpen}
          onSessionOpen={onSessionOpen}
          t={t}
        />
      )}
      </div>
      {(() => {
        const showImageCompression = overview?.imageCompressions !== undefined
          && (!compact || (overview.imageCompressions.compressedCount + overview.imageCompressions.reusedCount) > 0)
        const showToolAttribution = overview?.toolAttribution !== undefined
          && (!compact || overview.toolAttribution.totalCalls > 0 || overview.toolAttribution.rereadTokens > 0)
        if (!showImageCompression && !showToolAttribution) return null
        const gridClass = showImageCompression && showToolAttribution
          ? styles['detailGrid']
          : `${styles['detailGrid']} ${styles['detailGridSingle']}`
        return (
          <div className={gridClass} data-global-tool-attribution-row>
            {showImageCompression && overview?.imageCompressions !== undefined && (
              <GlobalImageCompressionSection
                overview={overview.imageCompressions}
                compact={compact}
                t={t}
              />
            )}
            {showToolAttribution && overview?.toolAttribution !== undefined && (
              <section
                className={`${surface['surface']} ${styles['card']}`}
                data-global-tool-attribution-section
              >
                <ToolAttributionPanel
                  variant="global"
                  currency={overview.toolAttribution.currency}
                  items={overview.toolAttribution.items}
                  rereadTokens={overview.toolAttribution.rereadTokens}
                  {...(overview.toolAttribution.schemaTokensBySource !== undefined
                    ? { schemaTokensBySource: overview.toolAttribution.schemaTokensBySource }
                    : {})}
                  {...(overview.toolAttribution.sourceTopSessions !== undefined
                    ? { sourceTopSessions: overview.toolAttribution.sourceTopSessions }
                    : {})}
                  {...(sessionListed !== undefined ? { sessionListed } : {})}
                  {...(onSessionOpen !== undefined ? { onSessionOpen } : {})}
                  t={t}
                />
              </section>
            )}
          </div>
        )
      })()}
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
