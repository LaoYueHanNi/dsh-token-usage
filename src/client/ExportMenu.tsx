/**
 * CSV export dropdown (browser half): a borderless trigger matching the
 * filter bar's pricing overview link, opening a grouped menu over the six
 * export dimensions (`EXPORT_KINDS`) with full keyboard navigation and
 * programmatic Blob download.
 *
 * @module token-usage/client/ExportMenu
 */

import { useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { EXPORT_PATH, type ExportKind, type ExportLang } from '../wire.ts'
import { useDropdownClamp } from './use-dropdown-clamp.ts'
import { registerOverlayEscape } from './use-floating-overlay.ts'
import styles from './ExportMenu.module.css'

/** Summary dimensions shown in the first menu group, in display order. */
const SUMMARY_KINDS: readonly ExportKind[] = ['daily', 'project', 'model', 'session', 'provider']
/** Raw detail dimension shown in the second menu group. */
const RAW_KINDS: readonly ExportKind[] = ['records']
type MenuAction = { type: 'share' } | { type: 'export'; kind: ExportKind }

const SHARE_ACTION: MenuAction = { type: 'share' }
const SUMMARY_ACTIONS: readonly MenuAction[] = SUMMARY_KINDS.map(kind => ({ type: 'export', kind }))
const RAW_ACTIONS: readonly MenuAction[] = RAW_KINDS.map(kind => ({ type: 'export', kind }))
/** Flat ordered list matching the rendered menuitem indices for keyboard roaming. */
const MENU_ACTIONS: readonly MenuAction[] = [SHARE_ACTION, ...SUMMARY_ACTIONS, ...RAW_ACTIONS]

/** Props accepted by {@link ExportMenu}. */
export interface ExportMenuProps {
  from: string
  to: string
  project: string
  model: string
  provider?: string | undefined
  /** Active narrow-panel detail tab when applicable, tagged beside its matching entry. */
  activeTab?: ExportKind
  /** Opens the range bill-share dialog with the same filters as the CSV exports. */
  onOpenShare: () => void
  onError: (message: string) => void
  onNotice?: (message: string) => void
  t: TranslateNS<'token-usage'>
}

function labelKeyOf(kind: ExportKind):
  | 'export.kind.daily'
  | 'export.kind.project'
  | 'export.kind.model'
  | 'export.kind.session'
  | 'export.kind.provider'
  | 'export.kind.records' {
  switch (kind) {
    case 'daily': return 'export.kind.daily'
    case 'project': return 'export.kind.project'
    case 'model': return 'export.kind.model'
    case 'session': return 'export.kind.session'
    case 'provider': return 'export.kind.provider'
    case 'records': return 'export.kind.records'
  }
}

/**
 * Parse `filename="..."` (or unquoted `filename=...`) from Content-Disposition,
 * falling back to `token-usage-<kind>.csv` when absent or empty.
 */
function parseDownloadFilename(headerValue: string | null, kind: ExportKind): string {
  const fallback = `token-usage-${kind}.csv`
  if (headerValue === null || headerValue === '') return fallback
  const quoted = /filename="([^"]+)"/i.exec(headerValue)
  if (quoted?.[1] !== undefined && quoted[1].trim() !== '') return quoted[1].trim()
  const bare = /filename=([^;\s]+)/i.exec(headerValue)
  if (bare?.[1] !== undefined && bare[1].trim() !== '') return bare[1].trim()
  return fallback
}

/**
 * Build the `/token-usage/export` URL carrying active non-empty filters and language.
 */
function buildExportUrl(
  kind: ExportKind,
  lang: ExportLang,
  filters: { from: string; to: string; project: string; model: string; provider?: string | undefined },
): string {
  const params = new URLSearchParams({ kind, lang })
  if (filters.from !== '') params.set('from', filters.from)
  if (filters.to !== '') params.set('to', filters.to)
  if (filters.project !== '') params.set('project', filters.project)
  if (filters.model !== '') params.set('model', filters.model)
  if (filters.provider !== undefined && filters.provider !== '') params.set('provider', filters.provider)
  return `${EXPORT_PATH}?${params.toString()}`
}

/**
 * Render the lightweight CSV export trigger and grouped dropdown menu.
 * @param props - active filters, optional active tab badge, callbacks, and translator.
 * @returns the wrapper containing the trigger and, while open, the menu popover.
 */
export function ExportMenu({
  from,
  to,
  project,
  model,
  provider,
  activeTab,
  onOpenShare,
  onError,
  onNotice,
  t,
}: ExportMenuProps): ReactNode {
  const rootRef = useRef<HTMLSpanElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])
  const focusIndexRef = useRef(0)
  const mountedRef = useRef(true)
  const exportingRef = useRef(false)
  const summaryLabelId = useId()
  const rawLabelId = useId()
  const shareLabelId = useId()

  const [open, setOpen] = useState(false)
  const [exporting, setExporting] = useState(false)
  const shiftX = useDropdownClamp(open, panelRef)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const closeAndRefocus = (): void => {
    setOpen(false)
    triggerRef.current?.focus()
  }

  const openMenu = (initialIndex = 0): void => {
    if (exportingRef.current) return
    focusIndexRef.current = Math.max(0, Math.min(MENU_ACTIONS.length - 1, initialIndex))
    setOpen(true)
  }

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && rootRef.current?.contains(event.target) === true) return
      setOpen(false)
    }
    const unregisterEscape = registerOverlayEscape({
      panelRef,
      onEscape: closeAndRefocus,
    })
    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      unregisterEscape()
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    itemRefs.current[focusIndexRef.current]?.focus()
  }, [open])

  const moveFocus = (index: number): void => {
    const next = Math.max(0, Math.min(MENU_ACTIONS.length - 1, index))
    focusIndexRef.current = next
    itemRefs.current[next]?.focus()
  }

  const activateAction = (action: MenuAction): void => {
    if (action.type === 'share') {
      setOpen(false)
      // Keep the trigger as the focus opener so closing the dialog can return to it.
      triggerRef.current?.focus()
      onOpenShare()
      return
    }
    void triggerDownload(action.kind)
  }

  const triggerDownload = async (kind: ExportKind): Promise<void> => {
    setOpen(false)
    if (exportingRef.current) return
    exportingRef.current = true
    setExporting(true)

    const lang: ExportLang = t('export.lang') === 'en' ? 'en' : 'zh'
    const url = buildExportUrl(kind, lang, { from, to, project, model, provider })
    let objectUrl: string | undefined
    try {
      const response = await fetch(url, { cache: 'no-store' })
      if (!response.ok) {
        onError(t('export.failed'))
        return
      }
      if (response.headers.get('x-token-usage-truncated') === 'true') {
        onNotice?.(t('export.truncated'))
      }
      const filename = parseDownloadFilename(response.headers.get('content-disposition'), kind)
      const blob = await response.blob()
      objectUrl = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = objectUrl
      anchor.download = filename
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
    } catch {
      onError(t('export.failed'))
    } finally {
      if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl)
      exportingRef.current = false
      if (mountedRef.current) setExporting(false)
    }
  }

  const onTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (exportingRef.current) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (!open) openMenu(0)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open) openMenu(MENU_ACTIONS.length - 1)
    }
  }

  const onPanelKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      moveFocus(focusIndexRef.current + 1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      moveFocus(focusIndexRef.current - 1)
    } else if (event.key === 'Home') {
      event.preventDefault()
      moveFocus(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      moveFocus(MENU_ACTIONS.length - 1)
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      const action = MENU_ACTIONS[focusIndexRef.current]
      if (action !== undefined) activateAction(action)
    }
  }

  const renderAction = (action: MenuAction, index: number): ReactNode => {
    const isShare = action.type === 'share'
    const isCurrent = !isShare && activeTab !== undefined && activeTab === action.kind
    return (
      <button
        key={isShare ? 'share' : action.kind}
        type="button"
        role="menuitem"
        tabIndex={-1}
        ref={element => { itemRefs.current[index] = element }}
        className={styles['item']}
        onClick={() => { activateAction(action) }}
      >
        <span className={styles['itemLabel']}>
          {isShare ? t('billShare.entry.label') : t(labelKeyOf(action.kind))}
        </span>
        {isCurrent ? <span className={styles['currentTag']}>{t('export.currentTab')}</span> : null}
      </button>
    )
  }

  return (
    <span ref={rootRef} className={styles['wrapper']}>
      <button
        ref={triggerRef}
        type="button"
        className={styles['trigger']}
        disabled={exporting}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={exporting ? t('export.exporting') : t('export.button')}
        onClick={() => { (open ? closeAndRefocus() : openMenu(0)) }}
        onKeyDown={onTriggerKeyDown}
      >
        <svg
          className={styles['triggerIcon']}
          width="13"
          height="13"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M8 2.5v7.25m0 0L5.25 7m2.75 2.75L10.75 7M3 12.25v.5A1.25 1.25 0 0 0 4.25 14h7.5A1.25 1.25 0 0 0 13 12.75v-.5"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        <span>{exporting ? t('export.exporting') : t('export.button')}</span>
        <svg
          className={styles['triggerCaret']}
          width="10"
          height="10"
          viewBox="0 0 12 12"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M3.25 4.75L6 7.5l2.75-2.75"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
      {open
        ? (
          <div
            ref={panelRef}
            className={styles['panel']}
            style={shiftX !== 0 ? { transform: `translateX(${String(shiftX)}px)` } : undefined}
            role="menu"
            aria-label={t('export.menuLabel')}
            onKeyDown={onPanelKeyDown}
          >
            <div role="group" aria-labelledby={shareLabelId}>
              <div id={shareLabelId} className={styles['groupLabel']}>
                {t('billShare.entry.group')}
              </div>
              {renderAction(SHARE_ACTION, 0)}
            </div>
            <div className={styles['separator']} role="separator" />
            <div role="group" aria-labelledby={summaryLabelId}>
              <div id={summaryLabelId} className={styles['groupLabel']}>
                {t('export.group.summary')}
              </div>
              {SUMMARY_ACTIONS.map((action, idx) => renderAction(action, 1 + idx))}
            </div>
            <div className={styles['separator']} role="separator" />
            <div role="group" aria-labelledby={rawLabelId}>
              <div id={rawLabelId} className={styles['groupLabel']}>
                {t('export.group.raw')}
              </div>
              {RAW_ACTIONS.map((action, idx) => renderAction(action, 1 + SUMMARY_ACTIONS.length + idx))}
            </div>
          </div>
        )
        : null}
    </span>
  )
}
