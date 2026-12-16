/**
 * Conversation UI surfaces for opt-in request-image compression:
 * 1. `ImageCompressedNodeView`: compact inline notice rendered under the
 *    originating user bubble (right-aligned) or tool result row (left-aligned)
 *    via `conversation.chat.node` for each `token-usage/image-compressed` event.
 * 2. `ImageCompressionPill`: composer-dock summary pill beside `CostPill`
 *    (`conversation.composer.dock`, order 12) backed directly by the session's
 *    live event window (zero extra HTTP polling), opening an upward popover
 *    with per-image compression details.
 *
 * @module token-usage/client/ImageCompressedViews
 */

import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-client-connection/client'
import type { ImageCompressionPreset } from './card-form.ts'
import { useComposerPortalPanel } from './use-composer-portal-panel.ts'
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
const NOOP_SUBSCRIBE = (): (() => void) => () => {}
const PANEL_WIDTH = 316
const PANEL_VIEWPORT_MARGIN = 16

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
 * shows aggregate compression savings and opens an upward detail popover.
 */
export function ImageCompressionPill(props: ImageCompressionPillProps): ReactNode {
  const { sessionId, t, getSessionEvents } = props
  const [open, setOpen] = useState(false)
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

  // Deduplicate by attachmentId keeping the latest variant so preset switches
  // reflect the active per-turn payload size accurately.
  const items = useMemo(() => {
    const byAttachment = new Map<string, ImageCompressedRecord>()
    for (const entry of windowSnapshot.entries) {
      if (entry.type !== 'event') continue
      const parsed = parseImageCompressedEvent(entry.event)
      if (parsed !== undefined) {
        byAttachment.set(parsed.attachmentId, parsed)
      }
    }
    return [...byAttachment.values()]
  }, [windowSnapshot])

  const panelStyle = useComposerPortalPanel({
    open: open && items.length > 0,
    anchorRef: triggerRef,
    panelRef,
    width: PANEL_WIDTH,
    margin: PANEL_VIEWPORT_MARGIN,
    onClose: () => { setOpen(false) },
  })

  if (items.length === 0) return null

  const totalOrig = items.reduce((sum, it) => sum + it.originalBytes, 0)
  const totalComp = items.reduce((sum, it) => sum + it.compressedBytes, 0)
  const latestPreset = items[items.length - 1]!.preset
  const pillText = items.length === 1
    ? t('imageComp.pill.single', {
      orig: formatCompactBytes(totalOrig),
      comp: formatCompactBytes(totalComp),
    })
    : t('imageComp.pill.multi', {
      count: String(items.length),
      orig: formatCompactBytes(totalOrig),
      comp: formatCompactBytes(totalComp),
    })

  return (
    <span className={css.pillWrap}>
      <button
        ref={triggerRef}
        type="button"
        className={css.pillButton}
        aria-expanded={open}
        aria-haspopup="dialog"
        data-token-usage-image-compression-pill="true"
        onClick={() => { setOpen(prev => !prev) }}
      >
        <ImageIcon />
        <span className={css.pillLabel}>{pillText}</span>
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
            <div className={css.summaryRow}>
              <span className={css.summaryKey}>{t('imageComp.popover.perTurn')}</span>
              <span className={css.summaryVal}>
                {formatCompactBytes(totalOrig)} → <strong>{formatCompactBytes(totalComp)}</strong>
              </span>
            </div>
            <div className={css.itemList}>
              {items.map((item) => {
                const title = item.name !== undefined
                  ? `${sourceLabel(t, item.source)} · ${item.name}`
                  : sourceLabel(t, item.source)
                return (
                  <div key={`${item.attachmentId}:${item.variantId}`} className={css.itemRow}>
                    <div className={css.itemTop}>
                      <span className={css.itemTitle} title={title}>{title}</span>
                    </div>
                    <div className={css.itemMeta}>
                      <span>
                        {`${String(item.originalWidth)}×${String(item.originalHeight)} (${formatCompactBytes(item.originalBytes)}) → ${String(item.compressedWidth)}×${String(item.compressedHeight)} (${formatCompactBytes(item.compressedBytes)})`}
                      </span>
                    </div>
                  </div>
                )
              })}
            </div>
            <p className={css.panelFoot}>{t('imageComp.popover.footnote')}</p>
          </div>,
          document.body,
        )
        : null}
    </span>
  )
}
