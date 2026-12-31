/**
 * Conversation UI surfaces for opt-in request-image compression:
 * 1. `ImageCompressedNodeView`: compact inline notice rendered under the
 *    originating user bubble (right-aligned) or tool result row (left-aligned)
 *    via `conversation.chat.node` for each `token-usage/image-compressed` event.
 * 2. `ImageCompressionPill`: composer-dock summary pill beside `CostPill`
 *    (`conversation.composer.dock`, order 12) backed by the plugin-owned
 *    `image-compressions.jsonl` ledger published via `fields=chip` (zero extra
 *    HTTP polling), while merging any legacy session-log events for backward
 *    compatibility.
 *
 * @module token-usage/client/ImageCompressedViews
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-client-connection/client'
import type { SessionImageCompressionSummaryItem } from '../wire.ts'
import type { ImageCompressionPreset } from './card-form.ts'
import { useComposerPortalPanel } from './use-composer-portal-panel.ts'
import { ImageCompressionCompareDialog } from './ImageCompressionCompareDialog.tsx'
import css from './ImageCompressedViews.module.css'

/** Session event type and chat-node kind for plugin request-image compression notices. */
export const IMAGE_COMPRESSED_EVENT_TYPE = 'token-usage/image-compressed' as const

/** Parsed image-compression record carried on a `token-usage/image-compressed` event. */
export interface ImageCompressedRecord {
  readonly seq: number
  readonly time: number
  readonly attachmentId: string
  readonly variantId: string
  readonly source: 'user' | 'tool'
  readonly preset: ImageCompressionPreset
  readonly originalWidth: number
  readonly originalHeight: number
  readonly originalBytes: number
  readonly compressedWidth: number
  readonly compressedHeight: number
  readonly compressedBytes: number
  readonly mediaType: string
  readonly name?: string
  readonly sendCount?: number
  readonly cumulativeSavedBytes?: number
}

/** Structural subset of `SessionEventSource` read from `ctx.sessions.binding(sessionId)?.events`. */
export interface SessionEventSourceLike {
  getSnapshot(): {
    readonly entries: readonly {
      readonly type?: string
      readonly event?: {
        readonly type?: string
        readonly seq?: number
        readonly time?: number
        readonly data?: unknown
      }
    }[]
  }
  subscribe(listener: () => void): () => void
}

/** Format raw bytes compactly as `71 KB` or `1.55 MB`. */
export function formatCompactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${Math.round(kb)} KB`
  return `${(kb / 1024).toFixed(2)} MB`
}

/** Compute integer percentage reduction clamped to `[0, 99]`. */
export function savedPercent(originalBytes: number, compressedBytes: number): number {
  if (!Number.isFinite(originalBytes) || originalBytes <= 0) return 0
  const raw = Math.round((1 - compressedBytes / originalBytes) * 100)
  return Math.max(0, Math.min(99, raw))
}

function isPreset(value: unknown): value is ImageCompressionPreset {
  return value === 'compact' || value === 'balanced' || value === 'quality'
}

/** Narrow an untrusted session event payload into a typed {@link ImageCompressedRecord}. */
export function parseImageCompressedEvent(
  event: { readonly type?: unknown; readonly seq?: unknown; readonly time?: unknown; readonly data?: unknown } | undefined,
): ImageCompressedRecord | undefined {
  if (event?.type !== IMAGE_COMPRESSED_EVENT_TYPE) return undefined
  const raw = event.data
  if (typeof raw !== 'object' || raw === null) return undefined
  const d = raw as Record<string, unknown>
  if (typeof d['attachmentId'] !== 'string' || d['attachmentId'] === '') return undefined
  if (typeof d['variantId'] !== 'string' || d['variantId'] === '') return undefined
  if (typeof d['originalWidth'] !== 'number' || typeof d['originalHeight'] !== 'number') return undefined
  if (typeof d['originalBytes'] !== 'number' || typeof d['compressedBytes'] !== 'number') return undefined
  if (typeof d['compressedWidth'] !== 'number' || typeof d['compressedHeight'] !== 'number') return undefined
  return {
    seq: typeof event.seq === 'number' ? event.seq : 0,
    time: typeof event.time === 'number' ? event.time : 0,
    attachmentId: d['attachmentId'],
    variantId: d['variantId'],
    source: d['source'] === 'tool' ? 'tool' : 'user',
    preset: isPreset(d['preset']) ? d['preset'] : 'balanced',
    originalWidth: d['originalWidth'],
    originalHeight: d['originalHeight'],
    originalBytes: d['originalBytes'],
    compressedWidth: d['compressedWidth'],
    compressedHeight: d['compressedHeight'],
    compressedBytes: d['compressedBytes'],
    mediaType: typeof d['mediaType'] === 'string' ? d['mediaType'] : 'image/jpeg',
    ...(typeof d['name'] === 'string' && d['name'] !== '' ? { name: d['name'] } : {}),
  }
}

function presetShortLabel(t: TranslateNS<'token-usage'>, preset: ImageCompressionPreset): string {
  if (preset === 'compact') return t('imageComp.preset.compact')
  if (preset === 'quality') return t('imageComp.preset.quality')
  return t('imageComp.preset.balanced')
}

function sourceLabel(t: TranslateNS<'token-usage'>, source: 'user' | 'tool'): string {
  return source === 'tool' ? t('imageComp.source.tool') : t('imageComp.source.user')
}

/** Props bound by the host's `conversation.chat.node` slot for `ImageCompressedNodeView`. */
export interface ImageCompressedNodeViewProps {
  readonly node: { readonly data: ImageCompressedRecord }
  readonly t: TranslateNS<'token-usage'>
}

/**
 * Native-rhythm 24px left-aligned process row rendered inside the turn's
 * analysis/process group (matching `ContextInjectionRow` and `ToolRow`).
 */
export function ImageCompressedNodeView({ node, t }: ImageCompressedNodeViewProps): ReactNode {
  const data = node.data
  const origText = formatCompactBytes(data.originalBytes)
  const compText = formatCompactBytes(data.compressedBytes)
  const presetText = presetShortLabel(t, data.preset)
  const dimsText = `${String(data.compressedWidth)}×${String(data.compressedHeight)}`
  const origDimsText = `${String(data.originalWidth)}×${String(data.originalHeight)}`
  const tooltip = t('imageComp.inline.tooltip', {
    source: sourceLabel(t, data.source),
    preset: presetText,
    origDims: origDimsText,
    origSize: origText,
    compDims: dimsText,
    compSize: compText,
  })

  return (
    <div
      className={css.processRow}
      data-token-usage-image-compressed={data.attachmentId}
      data-source={data.source}
      title={tooltip}
    >
      <span className={css.processIcon}><ImageIcon /></span>
      <span className={css.processTitle}>{t('imageComp.inline.title')}</span>
      <span className={css.processSep} aria-hidden="true" />
      <span className={css.processDetail}>
        {`${presetText} · ${origText} → `}
        <strong className={css.processStrong}>{compText}</strong>
        {` (${dimsText})`}
      </span>
    </div>
  )
}

/** Props bound for the composer-dock image compression summary pill. */
export type ImageCompressionPillProps =
  PropsRuntime<'conversation.composer.dock'>
  & PropsLocale<'token-usage'>
  & {
    /** Lookup the live event source for the active session. */
    readonly getSessionEvents?: (sessionId: SessionId) => SessionEventSourceLike | undefined
  }

const EMPTY_WINDOW = Object.freeze({ entries: [] as readonly [] })
const EMPTY_RECORDS: readonly ImageCompressedRecord[] = Object.freeze([])
const NOOP_SUBSCRIBE = (): (() => void) => () => {}
const PANEL_MAX_WIDTH = 280
const PANEL_VIEWPORT_MARGIN = 16
const COMPACT_DOCK_CONTAINER_WIDTH_PX = 460
const SESSION_IMAGE_COMPRESSION_CACHE_MAX = 64

const ledgerCache = new Map<string, readonly ImageCompressedRecord[]>()
const ledgerListeners = new Map<string, Set<() => void>>()

function summaryItemsEqual(
  prev: readonly ImageCompressedRecord[],
  next: readonly ImageCompressedRecord[],
): boolean {
  if (prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]!
    const b = next[i]!
    if (
      a.time !== b.time
      || a.attachmentId !== b.attachmentId
      || a.variantId !== b.variantId
      || a.source !== b.source
      || a.preset !== b.preset
      || a.originalWidth !== b.originalWidth
      || a.originalHeight !== b.originalHeight
      || a.originalBytes !== b.originalBytes
      || a.compressedWidth !== b.compressedWidth
      || a.compressedHeight !== b.compressedHeight
      || a.compressedBytes !== b.compressedBytes
      || a.mediaType !== b.mediaType
      || a.name !== b.name
      || a.sendCount !== b.sendCount
      || a.cumulativeSavedBytes !== b.cumulativeSavedBytes
    ) {
      return false
    }
  }
  return true
}

function notifyLedgerListeners(sessionId: string): void {
  const listeners = ledgerListeners.get(sessionId)
  if (listeners === undefined) return
  for (const listener of [...listeners]) {
    listener()
  }
}

/**
 * Publish the latest plugin-ledger image compression summary for a session
 * (piggybacking on `fields=chip` responses so the pill needs zero extra polling).
 */
export function publishSessionImageCompressions(
  sessionId: string,
  items: readonly SessionImageCompressionSummaryItem[],
): void {
  if (sessionId === '') return
  const existing = ledgerCache.get(sessionId)
  if (items.length === 0) {
    if (existing !== undefined) {
      ledgerCache.delete(sessionId)
      notifyLedgerListeners(sessionId)
    }
    return
  }
  const normalized: ImageCompressedRecord[] = items.map(item => ({
    seq: 0,
    time: item.ts,
    attachmentId: item.attachmentId,
    variantId: item.variantId,
    source: item.source,
    preset: item.preset,
    originalWidth: item.originalWidth,
    originalHeight: item.originalHeight,
    originalBytes: item.originalBytes,
    compressedWidth: item.compressedWidth,
    compressedHeight: item.compressedHeight,
    compressedBytes: item.compressedBytes,
    mediaType: item.mediaType,
    ...(item.name !== undefined && item.name !== '' ? { name: item.name } : {}),
    ...(item.sendCount !== undefined ? { sendCount: item.sendCount } : {}),
    ...(item.cumulativeSavedBytes !== undefined ? { cumulativeSavedBytes: item.cumulativeSavedBytes } : {}),
  }))
  if (existing !== undefined && summaryItemsEqual(existing, normalized)) {
    ledgerCache.delete(sessionId)
    ledgerCache.set(sessionId, existing)
    return
  }
  if (ledgerCache.has(sessionId)) {
    ledgerCache.delete(sessionId)
  }
  ledgerCache.set(sessionId, Object.freeze(normalized))
  while (ledgerCache.size > SESSION_IMAGE_COMPRESSION_CACHE_MAX) {
    const oldest = ledgerCache.keys().next().value
    if (oldest === undefined) break
    ledgerCache.delete(oldest)
  }
  notifyLedgerListeners(sessionId)
}

/** Clear the module-level session image compression cache (used by tests and resets). */
export function clearSessionImageCompressionsCache(): void {
  const keys = [...ledgerCache.keys()]
  ledgerCache.clear()
  for (const key of keys) {
    notifyLedgerListeners(key)
  }
}

function subscribeSessionImageCompressions(sessionId: string, listener: () => void): () => void {
  if (sessionId === '') return NOOP_SUBSCRIBE()
  let listeners = ledgerListeners.get(sessionId)
  if (listeners === undefined) {
    listeners = new Set<() => void>()
    ledgerListeners.set(sessionId, listeners)
  }
  listeners.add(listener)
  return () => {
    listeners!.delete(listener)
    if (listeners!.size === 0) {
      ledgerListeners.delete(sessionId)
    }
  }
}

function readSessionImageCompressions(sessionId: string): readonly ImageCompressedRecord[] {
  if (sessionId === '') return EMPTY_RECORDS
  return ledgerCache.get(sessionId) ?? EMPTY_RECORDS
}

function ImageIcon(): ReactNode {
  return (
    <svg className={css.pillIcon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <path d="M4.5 10.5l2.2-2.2 2 2 2.3-2.6 1.5 2.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/**
 * Composer-dock summary pill beside `CostPill`.
 * Renders nothing for sessions without plugin-compressed images; when active,
 * shows a compact native-family savings readout (collapsing to an icon-only
 * button inside narrow composer columns) and opens an upward detail popover.
 */
export function ImageCompressionPill(props: ImageCompressionPillProps): ReactNode {
  const { sessionId, t, getSessionEvents } = props
  const [open, setOpen] = useState(false)
  const [comparing, setComparing] = useState<ImageCompressedRecord | undefined>(undefined)
  const [compact, setCompact] = useState(false)
  const wrapRef = useRef<HTMLSpanElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  const eventSource = useMemo(
    () => (getSessionEvents !== undefined ? getSessionEvents(sessionId) : undefined),
    [getSessionEvents, sessionId],
  )

  const subscribe = useCallback(
    (listener: () => void) => (eventSource !== undefined ? eventSource.subscribe(listener) : NOOP_SUBSCRIBE()),
    [eventSource],
  )
  const getSnapshot = useCallback(
    () => (eventSource !== undefined ? eventSource.getSnapshot() : EMPTY_WINDOW),
    [eventSource],
  )

  const windowSnapshot = useSyncExternalStore(
    subscribe,
    getSnapshot,
    () => EMPTY_WINDOW,
  )

  const subscribeLedger = useCallback(
    (listener: () => void) => subscribeSessionImageCompressions(sessionId, listener),
    [sessionId],
  )
  const getLedgerSnapshot = useCallback(
    () => readSessionImageCompressions(sessionId),
    [sessionId],
  )
  const ledgerItems = useSyncExternalStore(
    subscribeLedger,
    getLedgerSnapshot,
    () => EMPTY_RECORDS,
  )

  // Merge legacy session events with the plugin-owned ledger cache, deduplicating
  // by `attachmentId` and keeping the latest record (preferring ledger on ties).
  const items = useMemo(() => {
    const byAttachment = new Map<string, ImageCompressedRecord>()
    for (const entry of windowSnapshot.entries) {
      if (entry.type !== 'event') continue
      const parsed = parseImageCompressedEvent(entry.event)
      if (parsed !== undefined) {
        const existing = byAttachment.get(parsed.attachmentId)
        if (existing === undefined || parsed.time >= existing.time) {
          byAttachment.set(parsed.attachmentId, parsed)
        }
      }
    }
    for (const item of ledgerItems) {
      const existing = byAttachment.get(item.attachmentId)
      if (existing === undefined || item.time >= existing.time) {
        byAttachment.set(item.attachmentId, item)
      } else if (item.sendCount !== undefined || item.cumulativeSavedBytes !== undefined) {
        byAttachment.set(item.attachmentId, {
          ...existing,
          ...(item.sendCount !== undefined ? { sendCount: item.sendCount } : {}),
          ...(item.cumulativeSavedBytes !== undefined ? { cumulativeSavedBytes: item.cumulativeSavedBytes } : {}),
        })
      }
    }
    return [...byAttachment.values()]
  }, [windowSnapshot, ledgerItems])

  const hasItems = items.length > 0

  // Dropping the last item (session reset / ledger cleared) also dismisses an
  // open comparison dialog so it never floats over an empty pill.
  useEffect(() => {
    if (!hasItems) setComparing(undefined)
  }, [hasItems])

  // Observe the composer column container (parent of `[data-composer-dock]`,
  // since `.dock` itself shrink-wraps its children) and collapse to an
  // icon-only trigger in narrow columns so peer StatsPills / CostPill stay clear.
  useEffect(() => {
    if (!hasItems) {
      setCompact(false)
      return
    }
    const wrap = wrapRef.current
    if (wrap === null) return
    const dock = wrap.closest('[data-composer-dock]')
    const container = dock?.parentElement ?? wrap.parentElement
    if (container === null) return

    const syncCompact = (width: number): void => {
      if (!Number.isFinite(width) || width <= 0) return
      setCompact(width < COMPACT_DOCK_CONTAINER_WIDTH_PX)
    }

    syncCompact(container.getBoundingClientRect().width)

    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (entry === undefined) return
      syncCompact(entry.contentRect.width)
    })
    observer.observe(container)
    return () => {
      observer.disconnect()
    }
  }, [hasItems])

  const panelStyle = useComposerPortalPanel({
    open: open && hasItems,
    anchorRef: triggerRef,
    panelRef,
    maxWidth: PANEL_MAX_WIDTH,
    margin: PANEL_VIEWPORT_MARGIN,
    onClose: () => { setOpen(false) },
  })

  if (!hasItems) return null

  const totalOrig = items.reduce((sum, it) => sum + it.originalBytes, 0)
  const totalComp = items.reduce((sum, it) => sum + it.compressedBytes, 0)
  const totalSaved = items.reduce(
    (sum, it) => sum + (it.cumulativeSavedBytes ?? Math.max(0, it.originalBytes - it.compressedBytes)),
    0,
  )
  const latestPreset = items[items.length - 1]!.preset
  const pct = savedPercent(totalOrig, totalComp)
  const fullSummary = items.length === 1
    ? t('imageComp.pill.single', {
      orig: formatCompactBytes(totalOrig),
      comp: formatCompactBytes(totalComp),
    })
    : t('imageComp.pill.multi', {
      count: String(items.length),
      orig: formatCompactBytes(totalOrig),
      comp: formatCompactBytes(totalComp),
    })
  const shortLabel = pct > 0
    ? (items.length === 1 ? `-${String(pct)}%` : `${String(items.length)} · -${String(pct)}%`)
    : (items.length === 1 ? formatCompactBytes(totalComp) : `${String(items.length)} · ${formatCompactBytes(totalComp)}`)

  return (
    <span ref={wrapRef} className={compact ? `${css.pillWrap} ${css.pillWrapCompact}` : css.pillWrap}>
      <button
        ref={triggerRef}
        type="button"
        className={compact ? `${css.pillButton} ${css.pillButtonCompact}` : css.pillButton}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={fullSummary}
        title={fullSummary}
        data-token-usage-image-compression-pill="true"
        data-compact={compact ? 'true' : 'false'}
        onClick={() => { setOpen(prev => !prev) }}
      >
        <ImageIcon />
        {!compact ? <span className={css.pillLabel}>{shortLabel}</span> : null}
      </button>
      {open
        ? createPortal(
          <div
            ref={panelRef}
            className={css.panel}
            style={panelStyle}
            role="dialog"
            aria-label={t('imageComp.popover.title')}
          >
            <div className={css.panelHead}>
              <span className={css.panelTitle}>{t('imageComp.popover.title')}</span>
              <span className={css.panelPreset}>{presetShortLabel(t, latestPreset)}</span>
            </div>
            <div className={css.summaryCard}>
              <div className={css.summaryRow}>
                <span className={css.summaryKey}>{t('imageComp.popover.perTurn')}</span>
                <span className={css.summaryVal}>
                  {formatCompactBytes(totalOrig)} → <strong>{formatCompactBytes(totalComp)}</strong>
                </span>
              </div>
              <div className={css.summaryRow}>
                <span className={css.summaryKey}>{t('imageComp.popover.totalSaved')}</span>
                <span className={css.summarySaved}>{formatCompactBytes(totalSaved)}</span>
              </div>
            </div>
            <div className={css.itemList}>
              {items.map((item) => {
                const title = item.name !== undefined
                  ? `${sourceLabel(t, item.source)} · ${item.name}`
                  : sourceLabel(t, item.source)
                const count = Math.max(1, Math.round(item.sendCount ?? 1))
                const itemSaved = item.cumulativeSavedBytes ?? Math.max(0, item.originalBytes - item.compressedBytes)
                const countTooltip = t('imageComp.popover.itemCountTooltip', {
                  count: String(count),
                  saved: formatCompactBytes(itemSaved),
                })
                return (
                  <div key={`${item.attachmentId}:${item.variantId}`} className={css.itemRow}>
                    <div className={css.itemTop}>
                      <span className={css.itemTitle} title={title}>{title}</span>
                      <span className={css.itemCount} title={countTooltip}>{`×${String(count)}`}</span>
                    </div>
                    <div className={css.itemMeta}>
                      <span>
                        {`${formatCompactBytes(item.originalBytes)} → ${formatCompactBytes(item.compressedBytes)}`}
                      </span>
                      <button
                        type="button"
                        className={css.itemCompare}
                        aria-label={t('imageComp.popover.compareAria', { title })}
                        data-token-usage-image-compare={`${item.attachmentId}:${item.variantId}`}
                        onClick={() => {
                          setOpen(false)
                          setComparing(item)
                        }}
                      >
                        {t('imageComp.popover.compare')}
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>,
          document.body,
        )
        : null}
      {comparing !== undefined
        ? createPortal(
          <ImageCompressionCompareDialog
            record={comparing}
            sessionId={sessionId}
            t={t}
            onClose={() => { setComparing(undefined) }}
          />,
          document.body,
        )
        : null}
    </span>
  )
}
