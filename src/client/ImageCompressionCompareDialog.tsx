/**
 * Before/after comparison dialog for one compressed request image, opened
 * from the composer pill's detail popover.
 *
 * Both sides are served by `/token-usage/image-preview` (ledger-gated). The
 * default side-by-side layout renders the original and compressed image in
 * equal-width panes at the same display box, so a legibility comparison is
 * not distorted by resolution differences; the slider layout overlays both at
 * one size and reveals the original left of a draggable divider. The enlarge
 * toggle makes the dialog fill the viewport for either layout; it is a pure
 * in-page layout and never calls the browser's Fullscreen API.
 *
 * @module token-usage/client/ImageCompressionCompareDialog
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { IMAGE_PREVIEW_PATH } from '../wire.ts'
import type { ImageCompressedRecord } from './ImageCompressedViews.tsx'
import { formatCompactBytes } from './format.ts'
import { HoverHint } from './HoverHint.tsx'
import shared from './PricingDialog.module.css'
import css from './ImageCompressionCompareDialog.module.css'

/** Which side of a compression record a preview URL asks for. */
export type ImageCompressionPreviewSide = 'original' | 'compressed'

/** Build the preview-route URL for one side of a recorded compression. */
export function imageCompressionPreviewUrl(
  sessionId: string,
  variantId: string,
  side: ImageCompressionPreviewSide,
): string {
  const params = new URLSearchParams({ sessionId, variantId, kind: side })
  return `${IMAGE_PREVIEW_PATH}?${params.toString()}`
}

function presetLabel(t: TranslateNS<'token-usage'>, preset: ImageCompressedRecord['preset']): string {
  if (preset === 'compact') return t('imageComp.preset.compact')
  if (preset === 'quality') return t('imageComp.preset.quality')
  return t('imageComp.preset.balanced')
}

function sourceLabel(t: TranslateNS<'token-usage'>, source: ImageCompressedRecord['source']): string {
  return source === 'tool' ? t('imageComp.source.tool') : t('imageComp.source.user')
}

function EnlargeIcon({ exit }: { readonly exit: boolean }): ReactNode {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      {exit
        ? <path d="M6 2v4H2M10 2v4h4M6 14v-4H2M10 14v-4h4" strokeLinecap="round" strokeLinejoin="round" />
        : <path d="M2 6V2h4M14 6V2h-4M2 10v4h4M14 10v4h-4" strokeLinecap="round" strokeLinejoin="round" />}
    </svg>
  )
}

/** Props of {@link ImageCompressionCompareDialog}. */
export interface ImageCompressionCompareDialogProps {
  /** The recorded compression row being compared. */
  readonly record: ImageCompressedRecord
  /** Session that owns the record; the preview route gates access by it. */
  readonly sessionId: string
  readonly t: TranslateNS<'token-usage'>
  /** Called once the native dialog has closed (close button, Escape, or backdrop). */
  readonly onClose: () => void
}

/** Modal dialog comparing one recorded request image before and after compression. */
export function ImageCompressionCompareDialog({
  record,
  sessionId,
  t,
  onClose,
}: ImageCompressionCompareDialogProps): ReactNode {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const backdropPress = useRef(false)
  const [mode, setMode] = useState<'side' | 'slider'>('side')
  const [split, setSplit] = useState(50)
  const [maximized, setMaximized] = useState(false)
  const [failed, setFailed] = useState<{ original: boolean; compressed: boolean }>({
    original: false,
    compressed: false,
  })

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog === null) return
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal()
      else dialog.setAttribute('open', '')
    }
    // Focus the container itself so the title's `?` hint does not open on mount.
    dialog.focus({ preventScroll: true })
  }, [])

  const originalUrl = useMemo(
    () => imageCompressionPreviewUrl(sessionId, record.variantId, 'original'),
    [sessionId, record.variantId],
  )
  const compressedUrl = useMemo(
    () => imageCompressionPreviewUrl(sessionId, record.variantId, 'compressed'),
    [sessionId, record.variantId],
  )

  const markFailed = (side: ImageCompressionPreviewSide): void => {
    setFailed(prev => (prev[side] ? prev : { ...prev, [side]: true }))
  }
  const close = (): void => {
    const dialog = dialogRef.current
    if (dialog !== null && typeof dialog.close === 'function') dialog.close()
    else onClose()
  }

  const toggleEnlarged = (): void => {
    // Pure in-page layout: fill the viewport without entering browser fullscreen.
    setMaximized(prev => !prev)
  }

  const title = record.name !== undefined
    ? `${sourceLabel(t, record.source)} · ${record.name}`
    : sourceLabel(t, record.source)
  const originalMeta = `${String(record.originalWidth)}×${String(record.originalHeight)} · ${formatCompactBytes(record.originalBytes)}`
  const compressedMeta = `${String(record.compressedWidth)}×${String(record.compressedHeight)} · ${formatCompactBytes(record.compressedBytes)}`
  const originalAlt = t('imageComp.compare.imageAltOriginal', { title })
  const compressedAlt = t('imageComp.compare.imageAltCompressed', { title })
  const sliderBlocked = failed.original || failed.compressed
  const hasNaturalDims = record.originalWidth > 0 && record.originalHeight > 0
  // Cap both side-by-side images to the original's natural pixels while still
  // letting a downscaled compressed image match the original's display box.
  const sideImageCapStyle: CSSProperties | undefined = hasNaturalDims
    ? { maxWidth: `min(100%, ${String(record.originalWidth)}px)`, maxHeight: `min(100%, ${String(record.originalHeight)}px)` }
    : undefined
  const sliderBoxStyle: CSSProperties | undefined = hasNaturalDims
    ? ({
      '--img-ratio': String(record.originalWidth / record.originalHeight),
      maxWidth: `min(100%, ${String(record.originalWidth)}px)`,
      maxHeight: `min(100%, ${String(record.originalHeight)}px)`,
    } as CSSProperties)
    : undefined

  return (
    <dialog
      ref={dialogRef}
      tabIndex={-1}
      className={`${shared['dialog']} ${css['dialog']}${maximized ? ` ${css['dialogMaximized']}` : ''}`}
      aria-label={t('imageComp.compare.title')}
      data-token-usage-image-compare-dialog=""
      data-maximized={maximized ? 'true' : 'false'}
      onClose={event => { if (event.target === dialogRef.current) onClose() }}
      onCancel={event => {
        // First Escape leaves the enlarged layout; a second one closes the dialog.
        event.preventDefault()
        if (maximized) setMaximized(false)
        else close()
      }}
      onMouseDown={event => { backdropPress.current = event.target === dialogRef.current }}
      onClick={event => {
        if (event.target === dialogRef.current && backdropPress.current) close()
      }}
      onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
    >
      <div className={shared['dialogHead']}>
        <div className={css['titleGroup']}>
          <span className={shared['dialogTitle']}>{t('imageComp.compare.title')}</span>
          <HoverHint label={t('imageComp.compare.hint')} side="bottom" align="start" maxWidth={320}>
            <button
              type="button"
              className={shared['helpBadge']}
              aria-label={t('card.hintBadgeAria')}
            >
              ?
            </button>
          </HoverHint>
          <span className={css['presetBadge']}>{presetLabel(t, record.preset)}</span>
        </div>
        <button
          type="button"
          className={shared['dialogClose']}
          aria-label={t('pricing.close')}
          onClick={close}
        >
          ✕
        </button>
      </div>

      <div className={css['subject']} title={title}>{title}</div>

      <div className={css['toolbar']}>
        <div className={css['modeGroup']} role="group" aria-label={t('imageComp.compare.modeLabel')}>
          <button
            type="button"
            className={mode === 'side' ? `${css['modeBtn']} ${css['modeBtnActive']}` : css['modeBtn']}
            aria-pressed={mode === 'side'}
            onClick={() => { setMode('side') }}
          >
            {t('imageComp.compare.modeSide')}
          </button>
          <button
            type="button"
            className={mode === 'slider' ? `${css['modeBtn']} ${css['modeBtnActive']}` : css['modeBtn']}
            aria-pressed={mode === 'slider'}
            onClick={() => { setMode('slider') }}
          >
            {t('imageComp.compare.modeSlider')}
          </button>
        </div>
        <div className={css['toolbarRight']}>
          <div className={css['metrics']}>
            <span>{`${t('imageComp.compare.original')} ${originalMeta}`}</span>
            <span className={css['metricsArrow']} aria-hidden="true">→</span>
            <span>{`${t('imageComp.compare.compressed')} ${compressedMeta}`}</span>
          </div>
          <button
            type="button"
            className={maximized ? `${css['enlargeBtn']} ${css['enlargeBtnActive']}` : css['enlargeBtn']}
            aria-pressed={maximized}
            onClick={toggleEnlarged}
          >
            <EnlargeIcon exit={maximized} />
            <span>{maximized ? t('imageComp.compare.exitFullscreen') : t('imageComp.compare.fullscreen')}</span>
          </button>
        </div>
      </div>

      {mode === 'side'
        ? (
          <div className={css['sideBySide']} data-compare-mode="side">
            <figure className={css['pane']}>
              <figcaption className={css['caption']}>
                <span className={css['captionLabel']}>{t('imageComp.compare.original')}</span>
                <span className={css['captionMeta']}>{originalMeta}</span>
              </figcaption>
              <div className={css['imageBox']}>
                {failed.original
                  ? <span className={css['unavailable']}>{t('imageComp.compare.unavailable')}</span>
                  : (
                    <img
                      className={css['image']}
                      src={originalUrl}
                      alt={originalAlt}
                      draggable={false}
                      style={sideImageCapStyle}
                      onError={() => { markFailed('original') }}
                    />
                  )}
              </div>
            </figure>
            <figure className={css['pane']}>
              <figcaption className={css['caption']}>
                <span className={css['captionLabel']}>{t('imageComp.compare.compressed')}</span>
                <span className={css['captionMeta']}>{compressedMeta}</span>
              </figcaption>
              <div className={css['imageBox']}>
                {failed.compressed
                  ? <span className={css['unavailable']}>{t('imageComp.compare.unavailable')}</span>
                  : (
                    <img
                      className={css['image']}
                      src={compressedUrl}
                      alt={compressedAlt}
                      draggable={false}
                      style={sideImageCapStyle}
                      onError={() => { markFailed('compressed') }}
                    />
                  )}
              </div>
            </figure>
          </div>
        )
        : (
          <div className={css['sliderStage']} data-compare-mode="slider">
            {sliderBlocked
              ? <span className={css['unavailable']}>{t('imageComp.compare.unavailable')}</span>
              : (
                <div className={css['sliderBox']} style={sliderBoxStyle}>
                  <img
                    className={css['sliderImage']}
                    src={compressedUrl}
                    alt={compressedAlt}
                    draggable={false}
                    style={{ clipPath: `inset(0 0 0 ${String(split)}%)` }}
                    onError={() => { markFailed('compressed') }}
                  />
                  <img
                    className={css['sliderImage']}
                    src={originalUrl}
                    alt={originalAlt}
                    draggable={false}
                    style={{ clipPath: `inset(0 ${String(100 - split)}% 0 0)` }}
                    onError={() => { markFailed('original') }}
                  />
                  <span className={css['badgeLeft']} aria-hidden="true">{t('imageComp.compare.original')}</span>
                  <span className={css['badgeRight']} aria-hidden="true">{t('imageComp.compare.compressed')}</span>
                  <span
                    className={css['divider']}
                    style={{ left: `${String(split)}%` }}
                    aria-hidden="true"
                  />
                  <input
                    type="range"
                    className={css['sliderInput']}
                    min={0}
                    max={100}
                    step={1}
                    value={split}
                    aria-label={t('imageComp.compare.sliderAria')}
                    onChange={event => { setSplit(Number(event.currentTarget.value)) }}
                  />
                </div>
              )}
          </div>
        )}
    </dialog>
  )
}
