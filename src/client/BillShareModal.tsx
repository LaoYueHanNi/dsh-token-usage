/**
 * Range bill-share dialog: a live card preview on the left, and a compact
 * control rail on the right (date range, temporary include-excluded-providers
 * switch, and single-row copy / download PNG actions). Data follows the
 * project/model filters that opened the dialog.
 *
 * @module token-usage/client/BillShareModal
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import {
  BILL_SHARE_MAX_DAYS,
  applyBillSharePrivacy,
  type BillSharePrivacy,
  type BillShareSummary,
} from '../wire.ts'
import { resolveAnnualShareTheme, svgToPngBlob } from './annual-share-svg.ts'
import { renderBillShareSvg } from './bill-share-svg.ts'
import {
  BILL_SHARE_RANGE_IDS,
  billShareDays,
  billSharePresetRange,
  compactBillShareRange,
  initialBillShareSelection,
  isBillShareDay,
  shortBillShareRange,
  type BillShareRangeId,
  type BillShareRangeSelection,
} from './bill-share-ranges.ts'
import { DateRangePicker } from './DateRangePicker.tsx'
import { dayKeyOf } from './day.ts'
import type { CurrencyView } from './format.ts'
import type { TokenUsageKey } from './locales.ts'
import { fetchBillShare } from './stats-client.ts'
import { useColorSchemeMirror, useIsLightMode } from './use-color-scheme.ts'
import { registerOverlayEscape } from './use-floating-overlay.ts'
import css from './BillShareModal.module.css'

export interface BillShareModalProps {
  /** The exporter's current inclusive date filter; matched to a preset or used as custom. */
  initialFrom: string
  initialTo: string
  /** Active project filter as sent to the stats endpoint ('' = all projects). */
  project: string
  /** Active model filter ('' = all models). */
  model: string
  /** Active provider filter ('' = all providers). */
  provider?: string | undefined
  /** Display label for the active project filter, when one is applied. */
  projectLabel?: string | undefined
  /** Display label for the active provider filter, when one is applied. */
  providerLabel?: string | undefined
  /** Display currency view of the stats page that opened the dialog. */
  view: CurrencyView
  onClose: () => void
  t: TranslateNS<'token-usage'>
  /** Test seam for the panel's local "today" day key. */
  todayKey?: string | undefined
}

const RANGE_LABEL_KEYS: Readonly<Record<Exclude<BillShareRangeId, 'custom'>, TokenUsageKey>> = {
  today: 'billShare.range.today',
  '7d': 'billShare.range.7d',
  '30d': 'billShare.range.30d',
}

type StatusKind = 'idle' | 'ok' | 'warn' | 'error'

interface StatusState {
  kind: StatusKind
  text: string
}

interface LoadResult {
  key: string
  summary?: BillShareSummary
  error?: string
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function CopyIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="5.25" y="5.25" width="8.25" height="8.25" rx="1.7" />
      <path d="M10.75 5.25V4.2A1.2 1.2 0 0 0 9.55 3H3.95a1.2 1.2 0 0 0-1.2 1.2v5.6a1.2 1.2 0 0 0 1.2 1.2h1.05" />
    </svg>
  )
}

function DownloadIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 2.5v7.1m0 0L5.35 6.95M8 9.6l2.65-2.65M2.75 12.3v.35a1.1 1.1 0 0 0 1.1 1.1h8.3a1.1 1.1 0 0 0 1.1-1.1v-.35" />
    </svg>
  )
}

function CloseIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
      <path d="M3.25 3.25l9.5 9.5m0-9.5l-9.5 9.5" />
    </svg>
  )
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const objectUrl = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = objectUrl
  anchor.download = filename
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => { URL.revokeObjectURL(objectUrl) }, 1000)
}

/**
 * Render the bill-share dialog for the stats filter that opened it.
 */
export function BillShareModal({
  initialFrom,
  initialTo,
  project,
  model,
  provider = '',
  projectLabel,
  providerLabel,
  view,
  onClose,
  t,
  todayKey: todayKeyProp,
}: BillShareModalProps): ReactNode {
  const lang = t('export.lang') === 'en' ? 'en' : 'zh'
  const [todayKey] = useState(() => todayKeyProp ?? dayKeyOf(new Date()))
  const [initial] = useState<BillShareRangeSelection>(() => (
    initialBillShareSelection(initialFrom, initialTo, todayKey)
  ))
  const [rangeId, setRangeId] = useState<BillShareRangeId>(initial.rangeId)
  const [customFrom, setCustomFrom] = useState(initial.customFrom)
  const [customTo, setCustomTo] = useState(initial.customTo)
  const [includeExcluded, setIncludeExcluded] = useState(false)
  const [privacy, setPrivacy] = useState<BillSharePrivacy>({
    anonProject: false,
    hideCost: false,
  })
  const [result, setResult] = useState<LoadResult | null>(null)
  const [retryToken, setRetryToken] = useState(0)
  const [exporting, setExporting] = useState<'copy' | 'download' | null>(null)
  const [status, setStatus] = useState<StatusState>(() => ({
    kind: 'idle',
    text: t('billShare.defaultStatus'),
  }))

  const customTouchedRef = useRef(initial.rangeId === 'custom')
  const exportingRef = useRef(false)
  const mountedRef = useRef(true)
  const backdropRef = useRef<HTMLDivElement>(null)
  const modalRef = useRef<HTMLDivElement>(null)
  const backdropPressRef = useRef(false)
  const titleId = useId()

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useColorSchemeMirror(backdropRef)
  const isLight = useIsLightMode()

  useEffect(() => {
    if (typeof document === 'undefined') return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    modalRef.current?.focus({ preventScroll: true })
    return () => {
      document.body.style.overflow = previousOverflow
      if (opener?.isConnected === true) opener.focus()
    }
  }, [])

  useEffect(() => {
    return registerOverlayEscape({ panelRef: modalRef, onEscape: onClose })
  }, [onClose])

  const resetStatus = useCallback(() => {
    setStatus({ kind: 'idle', text: t('billShare.defaultStatus') })
  }, [t])

  const presetRange = rangeId === 'custom'
    ? { from: customFrom, to: customTo }
    : billSharePresetRange(rangeId, todayKey)
  const from = presetRange.from
  const to = presetRange.to
  const rangeDays = billShareDays(from, to)
  const tooLong = rangeDays > BILL_SHARE_MAX_DAYS
  const rangeUsable = rangeDays > 0 && !tooLong
  const requestKey = `${from}|${to}|${project}|${model}|${provider}|${includeExcluded ? '1' : '0'}`

  useEffect(() => {
    if (!rangeUsable) {
      setResult(null)
      return
    }
    const controller = new AbortController()
    const key = requestKey
    void fetchBillShare(
      {
        from,
        to,
        ...(project !== '' ? { project } : {}),
        ...(model !== '' ? { model } : {}),
        ...(provider !== '' ? { provider } : {}),
        ...(includeExcluded ? { includeExcluded: true } : {}),
      },
      { signal: controller.signal },
    )
      .then((summary) => {
        if (!controller.signal.aborted) setResult({ key, summary })
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setResult({ key, error: errorMessageOf(error) })
      })
    return () => { controller.abort() }
  }, [requestKey, retryToken, rangeUsable])

  const currentResult = result?.key === requestKey ? result : null
  const summary = currentResult?.summary ?? null
  const error = currentResult?.error ?? null
  const loading = rangeUsable && currentResult === null
  const retry = useCallback(() => {
    setResult(null)
    setRetryToken(previous => previous + 1)
  }, [])

  const cardLabel = rangeId === 'custom'
    ? compactBillShareRange(from, to)
    : t(RANGE_LABEL_KEYS[rangeId])
  const theme = useMemo(
    () => resolveAnnualShareTheme(typeof document === 'undefined' ? null : document.documentElement),
    // The host rewrites the document colour scheme; `isLight` is the reactive trigger.
    [isLight],
  )
  const rendered = useMemo(
    () => (summary === null
      ? null
      : renderBillShareSvg(applyBillSharePrivacy(summary, privacy), {
          theme,
          lang,
          label: cardLabel,
          view,
        })),
    [summary, privacy, theme, lang, cardLabel, view],
  )

  const selectRange = useCallback((next: BillShareRangeId): void => {
    if (next === rangeId) return
    if (next === 'custom' && !customTouchedRef.current) {
      const active = rangeId === 'custom'
        ? { from: customFrom, to: customTo }
        : billSharePresetRange(rangeId, todayKey)
      setCustomFrom(active.from)
      setCustomTo(active.to)
      customTouchedRef.current = true
    }
    setRangeId(next)
    resetStatus()
  }, [rangeId, customFrom, customTo, todayKey, resetStatus])

  const onCustomRangeChange = useCallback((next: { from: string; to: string }): void => {
    if (!isBillShareDay(next.from) || !isBillShareDay(next.to)) return
    const nextFrom = next.from <= next.to ? next.from : next.to
    const nextTo = next.from <= next.to ? next.to : next.from
    customTouchedRef.current = true
    setCustomFrom(nextFrom)
    setCustomTo(nextTo)
    setRangeId('custom')
    resetStatus()
  }, [resetStatus])

  const onRangeTabsKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    const currentIndex = tabs.findIndex(tab => tab.getAttribute('aria-selected') === 'true')
    if (currentIndex < 0) return
    const delta = event.key === 'ArrowRight' ? 1 : -1
    const next = tabs[(currentIndex + delta + tabs.length) % tabs.length]
    const nextId = next?.dataset['range']
    if (next === undefined || nextId === undefined) return
    event.preventDefault()
    selectRange(nextId as BillShareRangeId)
    next.focus()
  }

  const setStatusSafe = (next: StatusState): void => {
    if (mountedRef.current) setStatus(next)
  }

  const runExport = async (mode: 'copy' | 'download'): Promise<void> => {
    if (exportingRef.current || rendered === null || summary === null) return
    exportingRef.current = true
    setExporting(mode)
    setStatus({ kind: 'idle', text: t('billShare.working') })
    const fromDay = summary.from
    const toDay = summary.to
    try {
      const blob = await svgToPngBlob(rendered, 2)
      const filename = `dsh-token-usage-bill-${fromDay}_${toDay}.png`
      if (mode === 'copy') {
        if (
          navigator.clipboard !== undefined
          && typeof navigator.clipboard.write === 'function'
          && typeof ClipboardItem !== 'undefined'
        ) {
          try {
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
            setStatusSafe({ kind: 'ok', text: t('billShare.copy.ok', { from: fromDay, to: toDay }) })
            return
          } catch {
            // Clipboard permission denied or image write unsupported: fall back to download.
          }
        }
        triggerBlobDownload(blob, filename)
        setStatusSafe({ kind: 'warn', text: t('billShare.copy.fallback') })
        return
      }
      triggerBlobDownload(blob, filename)
      setStatusSafe({ kind: 'ok', text: t('billShare.download.ok', { from: fromDay, to: toDay }) })
    } catch {
      setStatusSafe({ kind: 'error', text: t('billShare.export.failed') })
    } finally {
      exportingRef.current = false
      if (mountedRef.current) setExporting(null)
    }
  }

  const filterBits: string[] = []
  if (project !== '') {
    filterBits.push(t('billShare.filters.project', { name: projectLabel ?? project }))
  }
  if (model !== '') filterBits.push(t('billShare.filters.model', { name: model }))
  if (provider !== '') {
    filterBits.push(t('billShare.filters.provider', { name: providerLabel ?? provider }))
  }
  const subtitle = t('billShare.subtitle', {
    range: compactBillShareRange(from, to),
    days: String(rangeDays),
  })
  const actionsDisabled = rendered === null || exporting !== null
  const handleBackdropPointerDown = (): void => {
    backdropPressRef.current = true
  }
  const handleBackdropPointerUp = (target: EventTarget): void => {
    if (backdropPressRef.current && target === backdropRef.current) onClose()
    backdropPressRef.current = false
  }

  const modalContent = (
    <div
      ref={backdropRef}
      className={css['backdrop']}
      onPointerDown={(event) => {
        if (event.target === backdropRef.current) handleBackdropPointerDown()
      }}
      onPointerUp={(event) => { handleBackdropPointerUp(event.target) }}
    >
      <div
        ref={modalRef}
        className={css['modal']}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <header className={css['topBar']}>
          <div>
            <h1 id={titleId} className={css['title']}>{t('billShare.title')}</h1>
            <p className={css['subtitle']}>
              {subtitle}
              {filterBits.length > 0 ? ` · ${filterBits.join(' · ')}` : ''}
            </p>
          </div>
          <div className={css['topRight']}>
            {rendered !== null ? (
              <span className={css['dimensions']}>
                {t('billShare.preview.dimensions', {
                  width: String(rendered.width * 2),
                  height: String(rendered.height * 2),
                })}
              </span>
            ) : null}
            <button
              type="button"
              className={css['closeButton']}
              aria-label={t('billShare.close')}
              title={t('billShare.close')}
              onClick={onClose}
            >
              <CloseIcon />
            </button>
          </div>
        </header>

        <div className={css['body']}>
          <div className={css['previewArea']} aria-busy={loading}>
            {tooLong ? (
              <div className={css['previewMessage']} role="status">
                {t('billShare.rangeTooLong')}
              </div>
            ) : error !== null ? (
              <div className={css['previewMessage']}>
                <p>{t('billShare.loadFailed', { message: error })}</p>
                <button type="button" className={css['retryButton']} onClick={retry}>
                  {t('billShare.retry')}
                </button>
              </div>
            ) : rendered === null ? (
              <div className={css['previewMessage']} role="status">{t('billShare.loading')}</div>
            ) : (
              <div
                className={css['cardPreview']}
                // The SVG is generated locally from an escaped snapshot (no user HTML).
                dangerouslySetInnerHTML={{ __html: rendered.svg }}
              />
            )}
          </div>

          <aside className={css['optionsPanel']} aria-label={t('billShare.options')}>
            <div className={css['controlSection']}>
              <div className={css['sectionLabel']}>{t('billShare.range')}</div>
              <div
                className={css['rangeTabs']}
                role="tablist"
                aria-label={t('billShare.range')}
                onKeyDown={onRangeTabsKeyDown}
              >
                {BILL_SHARE_RANGE_IDS.map((id) => {
                  const active = rangeId === id
                  const range = id === 'custom' ? null : billSharePresetRange(id, todayKey)
                  return (
                    <button
                      key={id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      tabIndex={active ? 0 : -1}
                      className={css['rangeTab']}
                      data-range={id}
                      onClick={() => selectRange(id)}
                    >
                      <strong>{t(id === 'custom' ? 'billShare.range.custom' : RANGE_LABEL_KEYS[id])}</strong>
                      {range === null ? null : <span>{shortBillShareRange(range.from, range.to)}</span>}
                    </button>
                  )
                })}
              </div>
              {rangeId === 'custom' ? (
                <div className={css['customRange']}>
                  <DateRangePicker
                    from={customFrom}
                    to={customTo}
                    onChange={onCustomRangeChange}
                    t={t}
                    placement="bottom"
                    clearable={false}
                    todayKey={todayKey}
                  />
                </div>
              ) : null}
            </div>

            <div className={css['controlSection']}>
              <label className={css['checkChip']}>
                <input
                  type="checkbox"
                  checked={privacy.hideCost}
                  onChange={(event) => {
                    const checked = event.target.checked
                    setPrivacy(previous => ({ ...previous, hideCost: checked }))
                    resetStatus()
                  }}
                />
                <span className={css['checkBox']} aria-hidden="true" />
                <span>{t('annual.privacy.hideCost')}</span>
              </label>
              <label className={css['checkChip']}>
                <input
                  type="checkbox"
                  checked={privacy.anonProject}
                  onChange={(event) => {
                    const checked = event.target.checked
                    setPrivacy(previous => ({ ...previous, anonProject: checked }))
                    resetStatus()
                  }}
                />
                <span className={css['checkBox']} aria-hidden="true" />
                <span>{t('annual.privacy.anonProject')}</span>
              </label>
              <label
                className={css['checkChip']}
                title={t('billShare.includeExcludedTooltip')}
              >
                <input
                  type="checkbox"
                  checked={includeExcluded}
                  disabled={loading}
                  onChange={(event) => {
                    setIncludeExcluded(event.target.checked)
                    resetStatus()
                  }}
                />
                <span className={css['checkBox']} aria-hidden="true" />
                <span>{t('billShare.includeExcluded')}</span>
              </label>
            </div>

            <div className={css['actionsSection']}>
              <div className={css['exportActions']}>
                <button
                  type="button"
                  className={`${css['button']} ${css['buttonPrimary']}`}
                  disabled={actionsDisabled}
                  onClick={() => { void runExport('copy') }}
                >
                  <CopyIcon />
                  <span>{exporting === 'copy' ? t('billShare.working') : t('billShare.copy')}</span>
                </button>
                <button
                  type="button"
                  className={css['button']}
                  disabled={actionsDisabled}
                  onClick={() => { void runExport('download') }}
                >
                  <DownloadIcon />
                  <span>{exporting === 'download' ? t('billShare.working') : t('billShare.download')}</span>
                </button>
              </div>
              <p className={css['status']} role="status" aria-live="polite" data-kind={status.kind}>
                {status.text}
              </p>
            </div>
          </aside>
        </div>
      </div>
    </div>
  )

  if (typeof document !== 'undefined') return createPortal(modalContent, document.body)
  return modalContent
}
