/**
 * Second-level context composition UI (pure presentation on top of the
 * `composition.breakdown` contract):
 * - {@link LastStaticShiftBanner}: one-line explanation of the latest
 *   significant static-base / large-injection change;
 * - {@link ContextCompositionDetailPanel}: single-surface two-column breakdown
 *   separated by a 1px hairline — fixed startup overhead on the left (system
 *   prompt, tool-schema origin mix bar, top heaviest tools) and dynamic session
 *   content on the right (largest-first, aligned numeric columns, micro bars).
 *
 * Rows that carry concrete metadata lists (system prompt sections, tool origin
 * groups, loaded instruction paths, skill names, snapshot sections) open a
 * lightweight portal popover on click — never on hover — so the main panel
 * stays uncluttered while every item remains inspectable.
 *
 * @module token-usage/client/ContextCompositionBreakdown
 */

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  BreakdownDetailEntry,
  ContextCompositionBreakdown,
  ContextCompositionSnapshot,
  ContextStaticShift,
  ContextStaticShiftItem,
  ContextStaticShiftItemAction,
  ContextStaticShiftReason,
  InjectedContextCategory,
  ToolDefGroupItem,
} from '../wire.ts'
import { formatTokens } from './format.ts'
import styles from './ContextHealthCard.module.css'

/** Column briefly tinted after a main-legend click. */
export type BreakdownColumn = 'fixed' | 'dynamic'

/** Window-share threshold from which the fixed-overhead header appends a window-share tag. */
const NOTABLE_FIXED_WINDOW_RATIO = 0.10

/** Upper bound of merged all-tools entries shown in the top-level "Tool definitions" popover. */
const MAX_ALL_TOOLS_POPOVER_ENTRIES = 120

/**
 * Share of `tokens` in `total` as display text. An empty or non-finite
 * denominator yields `0%`, so a cold session never renders `NaN` / `Infinity`.
 */
function sharePct(tokens: number, total: number): string {
  if (!(total > 0) || !Number.isFinite(tokens) || !Number.isFinite(total)) return '0%'
  const pct = (tokens / total) * 100
  if (!Number.isFinite(pct)) return '0%'
  const text = pct.toFixed(1)
  return `${text.endsWith('.0') ? text.slice(0, -2) : text}%`
}

/** Numeric ratio (`0..1`) with safe guards against zero or non-finite inputs. */
function safeRatio(tokens: number, total: number): number {
  if (!(total > 0) || !Number.isFinite(tokens) || !Number.isFinite(total)) return 0
  return Math.min(1, Math.max(0, tokens / total))
}

/** Micro bar width (`0%`..`100%`) of `tokens` in `total`; `0%` for an empty denominator. */
function barWidth(tokens: number, total: number): string {
  return `${(safeRatio(tokens, total) * 100).toFixed(2)}%`
}

/** Token delta with an explicit sign; negative deltas use the typographic minus (U+2212). */
function formatSignedTokens(delta: number): string {
  if (delta > 0) return `+${formatTokens(delta)}`
  if (delta < 0) return `−${formatTokens(Math.abs(delta))}`
  return '0'
}

/** Tool-count delta with an explicit sign (`+14` / `−6` / `0`). */
function formatSignedCount(delta: number): string {
  if (delta > 0) return `+${String(delta)}`
  if (delta < 0) return `−${String(Math.abs(delta))}`
  return '0'
}

/** Origin-group display name; the three `ToolDefGroupKind` values are exhaustively mapped. */
function groupLabelOf(group: ToolDefGroupItem, t: TranslateNS<'token-usage'>): string {
  switch (group.kind) {
    case 'builtin':
      return t('contextHealth.breakdown.groupBuiltin')
    case 'mcp':
      return group.serverName !== undefined && group.serverName !== ''
        ? t('contextHealth.breakdown.groupMcp', { server: group.serverName })
        : t('contextHealth.breakdown.groupMcpUnknown')
    case 'plugin':
      return t('contextHealth.breakdown.groupPlugin')
    default: {
      const neverKind: never = group.kind
      return neverKind
    }
  }
}

/** Display name of one injected-context category; all six categories are exhaustively mapped. */
function injectedCategoryLabelOf(category: InjectedContextCategory, t: TranslateNS<'token-usage'>): string {
  switch (category) {
    case 'agent-instructions':
      return t('contextHealth.breakdown.injected.agent-instructions')
    case 'skill-catalog':
      return t('contextHealth.breakdown.injected.skill-catalog')
    case 'skill-invocation':
      return t('contextHealth.breakdown.injected.skill-invocation')
    case 'runtime-snapshot':
      return t('contextHealth.breakdown.injected.runtime-snapshot')
    case 'developer':
      return t('contextHealth.breakdown.injected.developer')
    case 'notice-and-other':
      return t('contextHealth.breakdown.injected.notice-and-other')
    default: {
      const neverCategory: never = category
      return neverCategory
    }
  }
}

/** Max items previewed inline inside {@link LastStaticShiftBanner}. */
const MAX_INLINE_SHIFT_ITEMS = 2

/** Max characters per item label in the inline shift banner preview (full text lives in popover). */
const MAX_INLINE_SHIFT_LABEL_CHARS = 36

function shiftActionSymbol(action: ContextStaticShiftItemAction): string {
  switch (action) {
    case 'add': return '+'
    case 'remove': return '−'
    case 'update': return '~'
    default: {
      const neverAction: never = action
      return neverAction
    }
  }
}

function shiftActionLabel(action: ContextStaticShiftItemAction, t: TranslateNS<'token-usage'>): string {
  switch (action) {
    case 'add': return t('contextHealth.shift.action.add')
    case 'remove': return t('contextHealth.shift.action.remove')
    case 'update': return t('contextHealth.shift.action.update')
    default: {
      const neverAction: never = action
      return neverAction
    }
  }
}

function shiftDetailTitleOf(reason: ContextStaticShiftReason, t: TranslateNS<'token-usage'>): string {
  switch (reason) {
    case 'tools-changed': return t('contextHealth.shift.detailTitle.toolsChanged')
    case 'system-changed': return t('contextHealth.shift.detailTitle.systemChanged')
    case 'skill-injected': return t('contextHealth.shift.detailTitle.skillInjected')
    case 'skill-catalog-changed': return t('contextHealth.shift.detailTitle.skillCatalogChanged')
    case 'instructions-changed': return t('contextHealth.shift.detailTitle.instructionsChanged')
    case 'compaction': return t('contextHealth.shift.detailTitle.compaction')
    default: {
      const neverReason: never = reason
      return neverReason
    }
  }
}

function shortenInlineLabel(label: string): string {
  if (label.length <= MAX_INLINE_SHIFT_LABEL_CHARS) return label
  const normalized = label.replace(/\\/g, '/')
  if (normalized.includes('/')) {
    const parts = normalized.split('/').filter(Boolean)
    if (parts.length >= 2) {
      const tail = `…/${parts.slice(-2).join('/')}`
      if (tail.length <= MAX_INLINE_SHIFT_LABEL_CHARS) return tail
    }
    const last = parts[parts.length - 1]
    if (last !== undefined && last.length + 2 <= MAX_INLINE_SHIFT_LABEL_CHARS) {
      return `…/${last}`
    }
  }
  return `${label.slice(0, MAX_INLINE_SHIFT_LABEL_CHARS - 1)}…`
}

function formatInlineShiftItems(
  items: readonly ContextStaticShiftItem[],
  totalItemCount: number | undefined,
  t: TranslateNS<'token-usage'>,
  withActionPrefix: boolean,
): string {
  const preview = items.slice(0, MAX_INLINE_SHIFT_ITEMS).map((item) => {
    const label = shortenInlineLabel(item.label)
    return withActionPrefix ? `${shiftActionSymbol(item.action)}${label}` : label
  })
  const total = Math.max(items.length, totalItemCount ?? items.length)
  const extra = total - preview.length
  if (extra > 0) {
    return `${preview.join(', ')} ${t('contextHealth.shift.moreItems', { count: String(extra) })}`
  }
  return preview.join(', ')
}

/**
 * Click-triggered popover showing every concrete added/removed/updated item
 * inside a {@link ContextStaticShift}. Shares the visual language and dismissal
 * semantics of {@link DetailPopover}.
 */
function ShiftDetailPopover(props: {
  anchor: HTMLElement
  shift: ContextStaticShift
  popoverId: string
  onClose: () => void
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const { anchor, shift, popoverId, onClose, t } = props
  const items = shift.items ?? []
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const [coords, setCoords] = useState<{ left: number; top: number }>({ left: 12, top: 12 })

  const updatePosition = useCallback(() => {
    const rect = anchor.getBoundingClientRect()
    const vw = window.innerWidth || 1024
    const vh = window.innerHeight || 768
    const margin = 12
    const gap = 6
    const popRect = popoverRef.current?.getBoundingClientRect()
    const popW = popRect !== undefined && popRect.width > 0 ? popRect.width : Math.min(380, vw - margin * 2)
    const popH = popRect !== undefined && popRect.height > 0 ? popRect.height : 240

    const preferredLeft = rect.left
    const left = Math.max(margin, Math.min(preferredLeft, vw - popW - margin))

    const spaceBelow = vh - rect.bottom - margin - gap
    const spaceAbove = rect.top - margin - gap
    const preferredTop = spaceBelow >= popH || spaceBelow >= spaceAbove
      ? rect.bottom + gap
      : rect.top - gap - popH
    const top = Math.max(margin, Math.min(preferredTop, vh - popH - margin))

    setCoords(prev => (
      Math.abs(prev.left - left) < 0.5 && Math.abs(prev.top - top) < 0.5
        ? prev
        : { left, top }
    ))
  }, [anchor])

  useLayoutEffect(() => {
    updatePosition()
    let rafId: number | null = null
    const scheduleReflow = (): void => {
      if (typeof window.requestAnimationFrame !== 'function') {
        updatePosition()
        return
      }
      if (rafId !== null) return
      rafId = window.requestAnimationFrame(() => {
        rafId = null
        updatePosition()
      })
    }
    const onScroll = (event: Event): void => {
      const target = event.target
      if (target instanceof Node && popoverRef.current?.contains(target)) return
      scheduleReflow()
    }
    window.addEventListener('resize', scheduleReflow)
    window.addEventListener('scroll', onScroll, { capture: true, passive: true })
    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined' && popoverRef.current !== null) {
      observer = new ResizeObserver(scheduleReflow)
      observer.observe(popoverRef.current)
    }
    return () => {
      if (rafId !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId)
      }
      window.removeEventListener('resize', scheduleReflow)
      window.removeEventListener('scroll', onScroll, { capture: true })
      observer?.disconnect()
    }
  }, [updatePosition, shift.seq, items.length])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target === null) return
      if (anchor.contains(target) || popoverRef.current?.contains(target)) return
      onClose()
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [anchor, onClose])

  const title = shiftDetailTitleOf(shift.reason, t)
  const totalCount = Math.max(items.length, shift.totalItemCount ?? items.length)
  const omittedCount = Math.max(0, totalCount - items.length)
  const hasDeltas = items.some(item => item.deltaTokens !== undefined)

  const actionClass = (action: ContextStaticShiftItemAction): string => {
    if (action === 'add') return styles['shiftActionAdd'] ?? ''
    if (action === 'remove') return styles['shiftActionRemove'] ?? ''
    return styles['shiftActionUpdate'] ?? ''
  }

  const dialog = (
    <div
      ref={popoverRef}
      id={popoverId}
      role="dialog"
      aria-label={title}
      className={styles['detailPopover']}
      style={{ left: `${coords.left}px`, top: `${coords.top}px` }}
    >
      <div className={styles['detailPopHead']}>
        <div className={styles['detailPopTitleGroup']}>
          <span className={styles['detailPopTitle']}>{title}</span>
          <span className={styles['detailPopMeta']}>
            {`· ${t('contextHealth.breakdown.popoverCount', { count: String(totalCount) })}`}
          </span>
        </div>
        <div className={styles['detailPopHeadRight']}>
          <span className={styles['detailPopTotal']}>{formatSignedTokens(shift.deltaTokens)}</span>
          <button
            type="button"
            className={styles['detailPopClose']}
            aria-label={t('contextHealth.breakdown.popoverClose')}
            onClick={onClose}
          >
            ×
          </button>
        </div>
      </div>

      <div className={styles['detailPopList']}>
        {items.map((item, idx) => (
          <div
            key={`${item.action}-${item.label}-${String(idx)}`}
            className={hasDeltas ? styles['detailPopRowDelta'] : styles['detailPopRowPlain']}
          >
            <span
              className={`${styles['shiftActionBadge'] ?? ''} ${actionClass(item.action)}`}
              title={shiftActionLabel(item.action, t)}
              aria-label={shiftActionLabel(item.action, t)}
            >
              {shiftActionSymbol(item.action)}
            </span>
            <span
              className={`${styles['detailPopLabel'] ?? ''} ${styles['detailPopMono'] ?? ''}`}
              title={item.label}
            >
              {item.label}
            </span>
            {hasDeltas && (
              <span className={styles['bdSubNumCol']}>
                {item.deltaTokens !== undefined ? formatSignedTokens(item.deltaTokens) : '—'}
              </span>
            )}
          </div>
        ))}
      </div>

      {omittedCount > 0 && (
        <div className={styles['detailPopFoot']}>
          {t('contextHealth.breakdown.popoverOmitted', { count: String(omittedCount) })}
        </div>
      )}
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(dialog, document.body) : dialog
}

/**
 * One-line explanation of the latest significant static-base or live-injection
 * change. Rendered independently of the detail panel's fold state, right below
 * the main legend. When concrete changed items are available, previews them
 * inline and opens a click-triggered detail popover for the full list.
 */
export function LastStaticShiftBanner(props: {
  shift: ContextStaticShift
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const { shift, t } = props
  const popoverId = useId()
  const [openAnchor, setOpenAnchor] = useState<HTMLElement | null>(null)
  const items = shift.items
  const hasItems = items !== undefined && items.length > 0

  useEffect(() => {
    setOpenAnchor(null)
  }, [shift.seq, shift.reason])

  const tokenDelta = formatSignedTokens(shift.deltaTokens)
  const countDelta = shift.toolCountDelta

  let text: string
  let inlineDetail: string | undefined
  switch (shift.reason) {
    case 'tools-changed':
      text = countDelta !== undefined && countDelta !== 0
        ? t('contextHealth.shift.toolsChangedWithCount', {
            countDelta: formatSignedCount(countDelta),
            tokenDelta,
          })
        : t('contextHealth.shift.toolsChanged', { tokenDelta })
      if (hasItems) inlineDetail = formatInlineShiftItems(items, shift.totalItemCount, t, true)
      break
    case 'system-changed':
      text = t('contextHealth.shift.systemChanged', { tokenDelta })
      if (hasItems) inlineDetail = formatInlineShiftItems(items, shift.totalItemCount, t, true)
      break
    case 'skill-injected':
      text = hasItems
        ? t('contextHealth.shift.skillInjectedNamed', {
            names: formatInlineShiftItems(items, shift.totalItemCount, t, false),
            tokenDelta,
          })
        : t('contextHealth.shift.skillInjected', { tokenDelta })
      break
    case 'skill-catalog-changed':
      text = t('contextHealth.shift.skillCatalogChanged', { tokenDelta })
      if (hasItems) inlineDetail = formatInlineShiftItems(items, shift.totalItemCount, t, true)
      break
    case 'instructions-changed':
      text = t('contextHealth.shift.instructionsChanged', { tokenDelta })
      if (hasItems) inlineDetail = formatInlineShiftItems(items, shift.totalItemCount, t, true)
      break
    case 'compaction':
      text = t('contextHealth.shift.compaction', { tokenDelta })
      break
    default: {
      const neverReason: never = shift.reason
      text = neverReason
    }
  }

  const toneClass = shift.deltaTokens > 0
    ? (styles['shiftBannerGrow'] ?? '')
    : (styles['shiftBannerNeutral'] ?? '')
  const isOpen = hasItems && openAnchor !== null

  const body = (
    <>
      <span className={styles['shiftDot']} aria-hidden="true" />
      <span className={styles['shiftText']}>
        {text}
        {inlineDetail !== undefined && (
          <>
            {' · '}
            <span className={styles['shiftDetailSummary']}>{inlineDetail}</span>
          </>
        )}
      </span>
      {hasItems && (
        <span
          className={`${styles['shiftChevron'] ?? ''} ${isOpen ? (styles['shiftChevronOpen'] ?? '') : ''}`}
          aria-hidden="true"
        >
          ›
        </span>
      )}
    </>
  )

  if (!hasItems) {
    return (
      <div className={`${styles['shiftBanner'] ?? ''} ${toneClass}`}>
        {body}
      </div>
    )
  }

  return (
    <>
      <button
        type="button"
        className={`${styles['shiftBanner'] ?? ''} ${styles['shiftBannerInteractive'] ?? ''} ${toneClass}`}
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        aria-controls={isOpen ? popoverId : undefined}
        onClick={(event) => {
          const el = event.currentTarget
          setOpenAnchor(prev => (prev !== null ? null : el))
        }}
      >
        {body}
      </button>
      {isOpen && (
        <ShiftDetailPopover
          anchor={openAnchor}
          shift={shift}
          popoverId={popoverId}
          onClose={() => setOpenAnchor(null)}
          t={t}
        />
      )}
    </>
  )
}

/** Resolved payload for the click-triggered secondary detail popover. */
interface DetailPopoverPayload {
  id: string
  title: string
  meta?: string | undefined
  totalTokens: number
  /** Total upstream count when entries were capped (e.g. > 120 tools). */
  totalCount?: number | undefined
  entries: readonly BreakdownDetailEntry[]
  /** Use monospace font for identifiers/paths (tools, `AGENTS.md` paths, skill names). */
  mono: boolean
}

/**
 * Compact click-triggered detail popover (portal-mounted, viewport-clamped).
 * Dismissed via Escape, outside pointerdown, close button, or re-clicking its
 * trigger row. Never opens on hover so scanning the panel stays quiet.
 */
function DetailPopover(props: {
  anchor: HTMLElement
  payload: DetailPopoverPayload
  popoverId: string
  onClose: () => void
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const { anchor, payload, popoverId, onClose, t } = props
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const [coords, setCoords] = useState<{ left: number; top: number }>({ left: 12, top: 12 })

  const updatePosition = useCallback(() => {
    const rect = anchor.getBoundingClientRect()
    const vw = window.innerWidth || 1024
    const vh = window.innerHeight || 768
    const margin = 12
    const gap = 6
    const popRect = popoverRef.current?.getBoundingClientRect()
    const popW = popRect !== undefined && popRect.width > 0 ? popRect.width : Math.min(360, vw - margin * 2)
    const popH = popRect !== undefined && popRect.height > 0 ? popRect.height : 240

    const preferredLeft = rect.left
    const left = Math.max(margin, Math.min(preferredLeft, vw - popW - margin))

    const spaceBelow = vh - rect.bottom - margin - gap
    const spaceAbove = rect.top - margin - gap
    const preferredTop = spaceBelow >= popH || spaceBelow >= spaceAbove
      ? rect.bottom + gap
      : rect.top - gap - popH
    const top = Math.max(margin, Math.min(preferredTop, vh - popH - margin))

    setCoords(prev => (
      Math.abs(prev.left - left) < 0.5 && Math.abs(prev.top - top) < 0.5
        ? prev
        : { left, top }
    ))
  }, [anchor])

  useLayoutEffect(() => {
    updatePosition()
    let rafId: number | null = null
    const scheduleReflow = (): void => {
      if (typeof window.requestAnimationFrame !== 'function') {
        updatePosition()
        return
      }
      if (rafId !== null) return
      rafId = window.requestAnimationFrame(() => {
        rafId = null
        updatePosition()
      })
    }
    const onScroll = (event: Event): void => {
      const target = event.target
      if (target instanceof Node && popoverRef.current?.contains(target)) return
      scheduleReflow()
    }
    window.addEventListener('resize', scheduleReflow)
    window.addEventListener('scroll', onScroll, { capture: true, passive: true })
    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined' && popoverRef.current !== null) {
      observer = new ResizeObserver(scheduleReflow)
      observer.observe(popoverRef.current)
    }
    return () => {
      if (rafId !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId)
      }
      window.removeEventListener('resize', scheduleReflow)
      window.removeEventListener('scroll', onScroll, { capture: true })
      observer?.disconnect()
    }
  }, [updatePosition, payload.id, payload.entries.length])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target === null) return
      if (anchor.contains(target) || popoverRef.current?.contains(target)) return
      onClose()
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [anchor, onClose])

  const hasTokens = payload.entries.some(entry => entry.tokens !== undefined)
  const omittedCount = payload.totalCount !== undefined && payload.totalCount > payload.entries.length
    ? payload.totalCount - payload.entries.length
    : 0

  const dialog = (
    <div
      ref={popoverRef}
      id={popoverId}
      role="dialog"
      aria-label={payload.title}
      className={styles['detailPopover']}
      style={{ left: `${coords.left}px`, top: `${coords.top}px` }}
    >
      <div className={styles['detailPopHead']}>
        <div className={styles['detailPopTitleGroup']}>
          <span className={styles['detailPopTitle']}>{payload.title}</span>
          {payload.meta !== undefined && (
            <span className={styles['detailPopMeta']}>{`· ${payload.meta}`}</span>
          )}
        </div>
        <div className={styles['detailPopHeadRight']}>
          <span className={styles['detailPopTotal']}>{formatTokens(payload.totalTokens)}</span>
          <button
            type="button"
            className={styles['detailPopClose']}
            aria-label={t('contextHealth.breakdown.popoverClose')}
            onClick={onClose}
          >
            ×
          </button>
        </div>
      </div>

      <div className={styles['detailPopList']}>
        {payload.entries.map((entry, idx) => (
          <div
            key={`${entry.label}-${String(idx)}`}
            className={hasTokens ? styles['detailPopRowWeighted'] : styles['detailPopRowPlain']}
          >
            <span className={styles['detailPopRank']}>{idx + 1}</span>
            <span
              className={`${styles['detailPopLabel'] ?? ''} ${payload.mono ? (styles['detailPopMono'] ?? '') : ''}`}
              title={entry.label}
            >
              {entry.label}
            </span>
            {hasTokens && (
              <>
                <span className={styles['bdSubNumCol']}>
                  {entry.tokens !== undefined ? formatTokens(entry.tokens) : '—'}
                </span>
                <span className={styles['bdPctCol']}>
                  {entry.tokens !== undefined ? sharePct(entry.tokens, payload.totalTokens) : ''}
                </span>
              </>
            )}
          </div>
        ))}
      </div>

      {omittedCount > 0 && (
        <div className={styles['detailPopFoot']}>
          {t('contextHealth.breakdown.popoverOmitted', { count: String(omittedCount) })}
        </div>
      )}
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(dialog, document.body) : dialog
}

/** One primary row aligned to the shared right numeric grid (`[56px bar] [48px tokens] [44px pct]`). */
function PrimaryRow(props: {
  dotClass: string
  label: string
  meta?: string | undefined
  tokens: number
  activeTokens: number
  /** When set, clicking the row toggles its secondary detail popover. */
  onToggleDetail?: ((anchor: HTMLElement) => void) | undefined
  detailOpen?: boolean | undefined
  detailControls?: string | undefined
  children?: ReactNode
}): ReactNode {
  const {
    dotClass,
    label,
    meta,
    tokens,
    activeTokens,
    onToggleDetail,
    detailOpen,
    detailControls,
    children,
  } = props
  const hasTokens = tokens > 0
  const interactive = onToggleDetail !== undefined

  const inner = (
    <>
      <div className={styles['bdNameCell']}>
        <span className={`${styles['bdDot'] ?? ''} ${dotClass}`} aria-hidden="true" />
        <span className={styles['bdLabel']}>{label}</span>
        {meta !== undefined && (
          <span className={styles['bdInlineMeta']}>{`· ${meta}`}</span>
        )}
        {interactive && (
          <span className={`${styles['bdChevron'] ?? ''} ${detailOpen === true ? (styles['bdChevronOpen'] ?? '') : ''}`} aria-hidden="true">›</span>
        )}
      </div>
      <span className={styles['bdMiniBar']} aria-hidden="true">
        <span
          className={`${styles['bdMiniBarFill'] ?? ''} ${dotClass} ${hasTokens ? (styles['bdMiniBarNonZero'] ?? '') : ''}`}
          style={{ width: barWidth(tokens, activeTokens) }}
        />
      </span>
      <span className={styles['bdNumCol']}>{formatTokens(tokens)}</span>
      <span className={styles['bdPctCol']}>{sharePct(tokens, activeTokens)}</span>
    </>
  )

  return (
    <div className={styles['bdGroup']}>
      {interactive ? (
        <button
          type="button"
          className={`${styles['bdPrimaryRow'] ?? ''} ${styles['bdRowBtn'] ?? ''} ${detailOpen === true ? (styles['bdRowActive'] ?? '') : ''}`}
          aria-expanded={detailOpen === true}
          aria-haspopup="dialog"
          aria-controls={detailOpen === true ? detailControls : undefined}
          onClick={event => onToggleDetail(event.currentTarget)}
        >
          {inner}
        </button>
      ) : (
        <div className={styles['bdPrimaryRow']}>{inner}</div>
      )}
      {children}
    </div>
  )
}

interface DynamicRowEntry {
  key: string
  /** Tie-break priority when two dynamic buckets have equal tokens. */
  order: number
  tokens: number
  render: () => ReactNode
}

/**
 * Single-surface two-column composition breakdown panel:
 * - Left column: fixed startup overhead (system prompt + tool definition
 *   origin mix bar + top heaviest tools exposed immediately).
 * - Right column: dynamic session content ordered largest-first so the real
 *   context drivers lead visually, with aligned numeric columns and subtle
 *   tree hairlines for sub-items.
 * - Any row with concrete metadata entries opens a compact click popover.
 */
export function ContextCompositionDetailPanel(props: {
  composition: ContextCompositionSnapshot
  breakdown: ContextCompositionBreakdown
  /** Stale tool-output count of the rot axis; drives the linkage row. */
  staleCount: number
  /** Stale tool-output tokens of the rot axis. */
  staleTokens: number
  /** Column briefly tinted after a main-legend click. */
  highlightColumn: BreakdownColumn | null
  /** Opens the heavy stale tool-output panel below; omitted when there is nothing to open. */
  onOpenStale?: (() => void) | undefined
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const { composition, breakdown, staleCount, staleTokens, highlightColumn, onOpenStale, t } = props
  const { buckets } = composition
  const { fixed, dynamic } = breakdown
  const activeTokens = composition.activeTokens
  const windowTokens = composition.contextWindow
  const tools = fixed.tools
  const popoverId = useId()

  // The parent keys this panel by `sessionId`, so session switches dismiss any open popover.
  const [openPopover, setOpenPopover] = useState<{ id: string; anchor: HTMLElement } | null>(null)

  const closePopover = useCallback(() => {
    setOpenPopover(null)
  }, [])

  const togglePopover = useCallback((id: string, anchor: HTMLElement) => {
    setOpenPopover(prev => (prev?.id === id ? null : { id, anchor }))
  }, [])

  const fixedTotal = fixed.system.tokens + tools.tokens
  const fixedWindowRatio = safeRatio(fixedTotal, windowTokens)
  const dynamicTotal = buckets.conversationAndInjectedTokens
    + buckets.activeReasoningTokens
    + buckets.toolCallsAndResultsTokens
  const injectedNodeCount = dynamic.injectedByCategory.reduce((sum, item) => sum + item.count, 0)
  const skillCatalogTokens = fixed.system.skillCatalogTokens
  const showSkillCatalog = skillCatalogTokens !== undefined && skillCatalogTokens > 0
  const showSummary = dynamic.summaryCount > 0 || dynamic.summaryTokens > 0

  // Build the live popover lookup map from the current snapshot so open popovers
  // reflect fresh data without freezing stale arrays in component state.
  const popovers = new Map<string, DetailPopoverPayload>()
  if (fixed.system.sections !== undefined && fixed.system.sections.length > 0) {
    popovers.set('system', {
      id: 'system',
      title: t('contextHealth.bar.systemPrompt'),
      meta: t('contextHealth.breakdown.popoverCount', { count: String(fixed.system.sections.length) }),
      totalTokens: fixed.system.tokens,
      entries: fixed.system.sections,
      mono: true,
    })
  }
  const allGroupTools: BreakdownDetailEntry[] = []
  for (const group of tools.groups) {
    if (group.tools !== undefined && group.tools.length > 0) {
      allGroupTools.push(...group.tools)
      const id = `tool-group:${group.id}`
      popovers.set(id, {
        id,
        title: groupLabelOf(group, t),
        meta: t('contextHealth.breakdown.groupCount', { count: String(group.count) }),
        totalTokens: group.tokens,
        totalCount: group.count,
        entries: group.tools,
        mono: true,
      })
    }
  }
  if (allGroupTools.length > 0) {
    const sortedAllTools = allGroupTools
      .sort((left, right) => ((right.tokens ?? 0) - (left.tokens ?? 0))
        || (left.label < right.label ? -1 : left.label > right.label ? 1 : 0))
      .slice(0, MAX_ALL_TOOLS_POPOVER_ENTRIES)
    popovers.set('tools-all', {
      id: 'tools-all',
      title: t('contextHealth.breakdown.toolsDefTitle'),
      meta: t('contextHealth.breakdown.toolCount', { count: String(tools.totalCount) }),
      totalTokens: tools.tokens,
      totalCount: tools.totalCount,
      entries: sortedAllTools,
      mono: true,
    })
  }
  for (const item of dynamic.injectedByCategory) {
    if (item.entries !== undefined && item.entries.length > 0) {
      const id = `injected:${item.category}`
      popovers.set(id, {
        id,
        title: injectedCategoryLabelOf(item.category, t),
        meta: t('contextHealth.breakdown.popoverCount', { count: String(item.entries.length) }),
        totalTokens: item.tokens,
        entries: item.entries,
        mono: true,
      })
    }
  }
  const activePopoverPayload = openPopover !== null ? popovers.get(openPopover.id) : undefined

  const dynamicEntries: DynamicRowEntry[] = [
    {
      key: 'tools',
      order: 0,
      tokens: buckets.toolCallsAndResultsTokens,
      render: () => (
        <PrimaryRow
          key="tools"
          dotClass={styles['segTools'] ?? ''}
          label={t('contextHealth.bar.tools')}
          tokens={buckets.toolCallsAndResultsTokens}
          activeTokens={activeTokens}
        >
          {staleCount > 0 && onOpenStale !== undefined && (
            <div className={styles['bdTree']}>
              <button type="button" className={styles['staleLinkRow']} onClick={onOpenStale}>
                <span className={styles['staleLinkDot']} aria-hidden="true" />
                <span className={styles['staleLinkLabel']}>
                  {t('contextHealth.breakdown.staleLink', {
                    count: String(staleCount),
                    tokens: formatTokens(staleTokens),
                  })}
                </span>
                <span className={styles['staleLinkArrow']} aria-hidden="true">↓</span>
              </button>
            </div>
          )}
        </PrimaryRow>
      ),
    },
    {
      key: 'conversation',
      order: 2,
      tokens: dynamic.conversationTokens,
      render: () => (
        <PrimaryRow
          key="conversation"
          dotClass={styles['segChat'] ?? ''}
          label={t('contextHealth.breakdown.conversation')}
          tokens={dynamic.conversationTokens}
          activeTokens={activeTokens}
        />
      ),
    },
    {
      key: 'injected',
      order: 3,
      tokens: dynamic.injectedTokens,
      render: () => (
        <PrimaryRow
          key="injected"
          dotClass={styles['segInjected'] ?? ''}
          label={t('contextHealth.breakdown.injected')}
          {...(injectedNodeCount > 0
            ? { meta: t('contextHealth.breakdown.injectedCount', { count: String(injectedNodeCount) }) }
            : {})}
          tokens={dynamic.injectedTokens}
          activeTokens={activeTokens}
        >
          {dynamic.injectedByCategory.length > 0 && (
            <div className={styles['bdTree']}>
              {dynamic.injectedByCategory.map((item) => {
                const detailId = `injected:${item.category}`
                const hasDetail = popovers.has(detailId)
                const isOpen = openPopover?.id === detailId
                const rowContent = (
                  <>
                    <div className={styles['bdSubNameCell']}>
                      <span className={styles['bdSubLabel']}>{injectedCategoryLabelOf(item.category, t)}</span>
                      <span className={styles['bdInlineMeta']}>
                        {`· ${t('contextHealth.breakdown.itemCount', { count: String(item.count) })}`}
                      </span>
                      {hasDetail && (
                        <span className={`${styles['bdChevron'] ?? ''} ${isOpen ? (styles['bdChevronOpen'] ?? '') : ''}`} aria-hidden="true">›</span>
                      )}
                    </div>
                    <span className={styles['bdSubNumCol']}>{formatTokens(item.tokens)}</span>
                    <span className={styles['bdPctCol']}>{sharePct(item.tokens, activeTokens)}</span>
                  </>
                )
                return hasDetail ? (
                  <button
                    key={item.category}
                    type="button"
                    className={`${styles['bdSubRow'] ?? ''} ${styles['bdRowBtn'] ?? ''} ${isOpen ? (styles['bdRowActive'] ?? '') : ''}`}
                    aria-expanded={isOpen}
                    aria-haspopup="dialog"
                    aria-controls={isOpen ? popoverId : undefined}
                    onClick={event => togglePopover(detailId, event.currentTarget)}
                  >
                    {rowContent}
                  </button>
                ) : (
                  <div key={item.category} className={styles['bdSubRow']}>
                    {rowContent}
                  </div>
                )
              })}
            </div>
          )}
        </PrimaryRow>
      ),
    },
  ]

  if (buckets.activeReasoningTokens > 0) {
    dynamicEntries.push({
      key: 'reasoning',
      order: 1,
      tokens: buckets.activeReasoningTokens,
      render: () => (
        <PrimaryRow
          key="reasoning"
          dotClass={styles['segReasoning'] ?? ''}
          label={t('contextHealth.bar.reasoning')}
          tokens={buckets.activeReasoningTokens}
          activeTokens={activeTokens}
        />
      ),
    })
  }

  if (showSummary) {
    dynamicEntries.push({
      key: 'summary',
      order: 4,
      tokens: dynamic.summaryTokens,
      render: () => (
        <PrimaryRow
          key="summary"
          dotClass={styles['segSummary'] ?? ''}
          label={t('contextHealth.breakdown.summary')}
          {...(dynamic.summaryCount > 0
            ? { meta: t('contextHealth.breakdown.summaryCount', { count: String(dynamic.summaryCount) }) }
            : {})}
          tokens={dynamic.summaryTokens}
          activeTokens={activeTokens}
        />
      ),
    })
  }

  dynamicEntries.sort((left, right) => (right.tokens - left.tokens) || (left.order - right.order))

  const systemHasDetail = popovers.has('system')
  const systemDetailOpen = openPopover?.id === 'system'
  const allToolsHasDetail = popovers.has('tools-all')
  const allToolsDetailOpen = openPopover?.id === 'tools-all'

  return (
    <div className={styles['breakdownPanel']} role="group" aria-label={t('contextHealth.breakdown.title')}>
      <div className={styles['breakdownHeader']}>
        <span className={styles['breakdownTitle']}>{t('contextHealth.breakdown.title')}</span>
        <span className={styles['estimateTag']}>{t('contextHealth.breakdown.estimateTag')}</span>
      </div>

      <div className={styles['breakdownGrid']}>
        {/* Left column: fixed startup overhead paid by every request */}
        <div className={`${styles['breakdownPane'] ?? ''} ${highlightColumn === 'fixed' ? (styles['breakdownPaneHighlight'] ?? '') : ''}`}>
          <div className={styles['paneHead']}>
            <div className={styles['paneHeadLeft']}>
              <span className={styles['paneTitle']}>{t('contextHealth.breakdown.fixedTitle')}</span>
              {fixedWindowRatio >= NOTABLE_FIXED_WINDOW_RATIO && (
                <span className={styles['paneWindowTag']}>
                  {t('contextHealth.breakdown.fixedWindowTag', { pct: sharePct(fixedTotal, windowTokens) })}
                </span>
              )}
            </div>
            <span className={styles['bdNumCol']}>{formatTokens(fixedTotal)}</span>
            <span className={styles['bdPctCol']}>{sharePct(fixedTotal, activeTokens)}</span>
          </div>

          <PrimaryRow
            dotClass={styles['segSystemPrompt'] ?? ''}
            label={t('contextHealth.bar.systemPrompt')}
            {...(fixed.system.sections !== undefined && fixed.system.sections.length > 0
              ? { meta: t('contextHealth.breakdown.sectionCount', { count: String(fixed.system.sections.length) }) }
              : {})}
            tokens={fixed.system.tokens}
            activeTokens={activeTokens}
            {...(systemHasDetail
              ? {
                  onToggleDetail: (anchor: HTMLElement) => togglePopover('system', anchor),
                  detailOpen: systemDetailOpen,
                  detailControls: popoverId,
                }
              : {})}
          >
            {showSkillCatalog && (
              <div className={styles['bdTree']}>
                <div className={styles['bdNoteLine']}>
                  {t('contextHealth.breakdown.systemSkillCatalog', {
                    tokens: formatTokens(skillCatalogTokens),
                  })}
                </div>
              </div>
            )}
          </PrimaryRow>

          <PrimaryRow
            dotClass={styles['segToolsDef'] ?? ''}
            label={t('contextHealth.breakdown.toolsDefTitle')}
            {...(tools.totalCount > 0
              ? { meta: t('contextHealth.breakdown.toolCount', { count: String(tools.totalCount) }) }
              : {})}
            tokens={tools.tokens}
            activeTokens={activeTokens}
            {...(allToolsHasDetail
              ? {
                  onToggleDetail: (anchor: HTMLElement) => togglePopover('tools-all', anchor),
                  detailOpen: allToolsDetailOpen,
                  detailControls: popoverId,
                }
              : {})}
          >
            <div className={styles['bdTree']}>
              {tools.groups.length > 0 ? (
                <>
                  <div className={styles['bdSubSectionHead']}>
                    <span>{t('contextHealth.breakdown.toolGroupsLabel')}</span>
                    <span>{t('contextHealth.breakdown.toolShareBasis')}</span>
                  </div>
                  <div className={styles['bdSubRows']}>
                    {tools.groups.map((group) => {
                      const detailId = `tool-group:${group.id}`
                      const hasDetail = popovers.has(detailId)
                      const isOpen = openPopover?.id === detailId
                      const rowContent = (
                        <>
                          <div className={styles['bdSubNameCell']}>
                            <span className={styles['bdSubLabel']}>{groupLabelOf(group, t)}</span>
                            <span className={styles['bdInlineMeta']}>
                              {`· ${t('contextHealth.breakdown.groupCount', { count: String(group.count) })}`}
                            </span>
                            {hasDetail && (
                              <span className={`${styles['bdChevron'] ?? ''} ${isOpen ? (styles['bdChevronOpen'] ?? '') : ''}`} aria-hidden="true">›</span>
                            )}
                          </div>
                          <span className={styles['bdSubNumCol']}>{formatTokens(group.tokens)}</span>
                          <span className={styles['bdPctCol']}>{sharePct(group.tokens, tools.tokens)}</span>
                        </>
                      )
                      return hasDetail ? (
                        <button
                          key={group.id}
                          type="button"
                          className={`${styles['bdSubRow'] ?? ''} ${styles['bdRowBtn'] ?? ''} ${isOpen ? (styles['bdRowActive'] ?? '') : ''}`}
                          aria-expanded={isOpen}
                          aria-haspopup="dialog"
                          aria-controls={isOpen ? popoverId : undefined}
                          onClick={event => togglePopover(detailId, event.currentTarget)}
                        >
                          {rowContent}
                        </button>
                      ) : (
                        <div key={group.id} className={styles['bdSubRow']}>
                          {rowContent}
                        </div>
                      )
                    })}
                  </div>
                </>
              ) : (
                <div className={styles['bdNoteLine']}>
                  {tools.tokens > 0
                    ? t('contextHealth.breakdown.toolsListUnavailable')
                    : t('contextHealth.breakdown.toolsEmpty')}
                </div>
              )}
            </div>
          </PrimaryRow>
        </div>

        {/* Right column: dynamic session content ordered largest-first */}
        <div className={`${styles['breakdownPane'] ?? ''} ${styles['breakdownPaneRight'] ?? ''} ${highlightColumn === 'dynamic' ? (styles['breakdownPaneHighlight'] ?? '') : ''}`}>
          <div className={styles['paneHead']}>
            <div className={styles['paneHeadLeft']}>
              <span className={styles['paneTitle']}>{t('contextHealth.breakdown.dynamicTitle')}</span>
            </div>
            <span className={styles['bdNumCol']}>{formatTokens(dynamicTotal)}</span>
            <span className={styles['bdPctCol']}>{sharePct(dynamicTotal, activeTokens)}</span>
          </div>

          {dynamicEntries.map(entry => entry.render())}
        </div>
      </div>

      {openPopover !== null && activePopoverPayload !== undefined && (
        <DetailPopover
          anchor={openPopover.anchor}
          payload={activePopoverPayload}
          popoverId={popoverId}
          onClose={closePopover}
          t={t}
        />
      )}
    </div>
  )
}
