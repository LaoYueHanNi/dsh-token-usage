import { useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { CUSTOM_PRICING_PATH } from '../wire.ts'
import type { CustomModelPrice, CustomModelPriceStatus, CustomPricingPayload, DisplayCurrency } from '../wire.ts'
import { modelKey } from '../model-resolution.ts'
import { useAsyncResource } from './async-resource.ts'
import type { CurrencyView } from './format.ts'
import { formatRate } from './format.ts'
import { CustomPricingRequestError, customPricingChanged } from './pricing-associations.ts'
import shared from './PricingDialog.module.css'
import assocStyles from './PricingAssociations.module.css'
import styles from './CustomPricing.module.css'

async function readJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { ...(signal !== undefined ? { signal } : {}), cache: 'no-store' })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.json() as Promise<T>
}

function checkCustomPricing(value: CustomPricingPayload): CustomPricingPayload {
  if (value === null || typeof value !== 'object' || typeof value.directoryToken !== 'string'
    || !['ready', 'unavailable'].includes(value.storageState) || !Array.isArray(value.prices)
    || typeof value.pricingAvailable !== 'boolean' || typeof value.writesPaused !== 'boolean'
    || (value.storageState === 'ready' && (!Number.isSafeInteger(value.revision) || value.revision! < 0))) {
    throw new Error('unexpected custom pricing response')
  }
  return value
}

function requestMessage(error: unknown, t: TranslateNS<'token-usage'>): string {
  if (!(error instanceof CustomPricingRequestError)) return t('customPricing.writeFailed')
  switch (error.code) {
    case 'revision-conflict':
    case 'directory-conflict':
      return t('customPricing.conflict')
    case 'migration-in-progress':
      return t('customPricing.migrating')
    case 'source-automatically-priced':
      return t('customPricing.automaticOnly')
    case 'source-already-associated':
      return t('customPricing.alreadyAssociated')
    case 'pricing-unavailable':
      return t('pricing.unavailable')
    case 'custom-pricing-storage-unavailable':
      return t('customPricing.storageUnavailable')
    default:
      return t('customPricing.writeFailed')
  }
}

function parseOptionalRate(text: string): number | undefined | null {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  const num = Number(trimmed)
  if (!Number.isFinite(num) || num < 0) return null
  return num
}

function parseRequiredRate(text: string): number | null {
  const trimmed = text.trim()
  if (trimmed === '') return null
  const num = Number(trimmed)
  if (!Number.isFinite(num) || num < 0) return null
  return num
}

export function formatCustomPriceSummary(price: CustomModelPrice): string {
  const sym = price.currency === 'USD' ? '$' : '¥'
  const parts = [`${sym}${formatRate(price.inputPerMillion)}`, `${sym}${formatRate(price.outputPerMillion)}`]
  if (price.cacheReadPerMillion !== undefined) parts.push(`R:${sym}${formatRate(price.cacheReadPerMillion)}`)
  if (price.cacheWritePerMillion !== undefined) parts.push(`W:${sym}${formatRate(price.cacheWritePerMillion)}`)
  return `${parts.join(' / ')} / 1M`
}

export function CustomPricingDialog({
  initialModel,
  view,
  t,
  onClose,
  returnFocus,
}: {
  initialModel: string | null
  view: CurrencyView
  t: TranslateNS<'token-usage'>
  onClose: () => void
  returnFocus?: HTMLElement | null
}): ReactNode {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const idPrefix = useId()
  const backdropPress = useRef(false)
  const mounted = useRef(true)
  const writing = useRef(false)
  const opener = useRef<HTMLElement | null>(returnFocus ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null))

  const [editingModel, setEditingModel] = useState<string | null>(initialModel)
  const defaultCurrency: DisplayCurrency = view.symbol === '$' ? 'USD' : 'CNY'
  const [currency, setCurrency] = useState<DisplayCurrency>(defaultCurrency)
  const [inputRate, setInputRate] = useState('')
  const [outputRate, setOutputRate] = useState('')
  const [cacheReadRate, setCacheReadRate] = useState('')
  const [cacheWriteRate, setCacheWriteRate] = useState('')
  const [formInitializedFor, setFormInitializedFor] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [override, setOverride] = useState<CustomPricingPayload | null>(null)

  const [state, retry] = useAsyncResource<{ payload: CustomPricingPayload; model: string | null }>(async signal => {
    const url = CUSTOM_PRICING_PATH + (editingModel !== null ? `?modelId=${encodeURIComponent(editingModel)}` : '')
    const payload = await readJson<CustomPricingPayload>(url, signal).then(checkCustomPricing)
    return { payload, model: editingModel }
  }, [editingModel], { retryToken: 0 })

  useEffect(() => {
    const dialog = dialogRef.current
    dialog?.showModal()
    const parent = dialog?.parentElement
    mounted.current = true
    return () => {
      mounted.current = false
      if (opener.current?.isConnected) opener.current.focus()
      else (parent?.querySelector<HTMLButtonElement>('[data-custom-pricing-manager]')
        ?? parent?.querySelector<HTMLButtonElement>('[data-pricing-overview-trigger]')
        ?? parent?.querySelector<HTMLButtonElement>('button'))?.focus()
    }
  }, [])

  const ready = state.status === 'ready' && state.value.model === editingModel
  const snapshot = override ?? (ready ? state.value.payload : null)
  const currentEntry = editingModel !== null
    ? snapshot?.prices.find(row => modelKey(row.modelId) === modelKey(editingModel))
    : undefined

  useEffect(() => {
    if (editingModel === null || snapshot === null) return
    if (formInitializedFor === editingModel) return
    setFormInitializedFor(editingModel)
    if (currentEntry !== undefined) {
      setCurrency(currentEntry.currency)
      setInputRate(String(currentEntry.inputPerMillion))
      setOutputRate(String(currentEntry.outputPerMillion))
      setCacheReadRate(currentEntry.cacheReadPerMillion !== undefined ? String(currentEntry.cacheReadPerMillion) : '')
      setCacheWriteRate(currentEntry.cacheWritePerMillion !== undefined ? String(currentEntry.cacheWritePerMillion) : '')
    } else {
      setCurrency(snapshot.currency)
      setInputRate('')
      setOutputRate('')
      setCacheReadRate('')
      setCacheWriteRate('')
    }
  }, [editingModel, snapshot, currentEntry, formInitializedFor])

  const resolution = snapshot?.resolution
  const cloudMatched = resolution?.automatic !== undefined
    ? resolution.automatic.status === 'matched'
    : (resolution?.status === 'matched' && resolution.method !== 'custom' && resolution.method !== 'manual')
  const writable = ready && snapshot?.storageState === 'ready' && !snapshot.writesPaused && !pending
  const canSave = writable && snapshot?.pricingAvailable && editingModel !== null
    && !cloudMatched && resolution?.association?.state !== 'active'

  const reload = (): void => {
    setOverride(null)
    setError(null)
    retry()
  }

  const startEdit = (entry: CustomModelPriceStatus): void => {
    setOverride(null)
    setError(null)
    setNotice(null)
    setFormInitializedFor(null)
    setEditingModel(entry.modelId)
  }

  const backToList = (): void => {
    setOverride(null)
    setError(null)
    setNotice(null)
    setFormInitializedFor(null)
    setEditingModel(null)
  }

  const save = async (): Promise<void> => {
    if (writing.current || snapshot === null || snapshot.revision === null || editingModel === null) return
    const parsedInput = parseRequiredRate(inputRate)
    const parsedOutput = parseRequiredRate(outputRate)
    const parsedCacheRead = parseOptionalRate(cacheReadRate)
    const parsedCacheWrite = parseOptionalRate(cacheWriteRate)
    if (parsedInput === null || parsedOutput === null || parsedCacheRead === null || parsedCacheWrite === null) {
      setError(t('customPricing.invalidRates'))
      return
    }
    writing.current = true
    setPending(true)
    setError(null)
    setNotice(null)
    try {
      const response = await fetch(CUSTOM_PRICING_PATH, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          modelId: editingModel,
          currency,
          inputPerMillion: parsedInput,
          outputPerMillion: parsedOutput,
          ...(parsedCacheRead !== undefined ? { cacheReadPerMillion: parsedCacheRead } : {}),
          ...(parsedCacheWrite !== undefined ? { cacheWritePerMillion: parsedCacheWrite } : {}),
          revision: snapshot.revision,
          directoryToken: snapshot.directoryToken,
        }),
      })
      const result = await response.json() as CustomPricingPayload & { error?: string; current?: CustomPricingPayload }
      if (!response.ok) throw new CustomPricingRequestError(result.error ?? 'write-failed', result.current)
      checkCustomPricing(result)
      customPricingChanged()
      if (!mounted.current) return
      if (initialModel !== null) {
        dialogRef.current?.close()
        return
      }
      setOverride(result)
      setFormInitializedFor(null)
      setEditingModel(null)
    } catch (failure) {
      if (!mounted.current) return
      if (failure instanceof CustomPricingRequestError && failure.current !== undefined) {
        setOverride(failure.current)
        if (failure.code === 'directory-conflict') {
          setOverride(null)
          retry()
          customPricingChanged()
        }
      }
      setError(requestMessage(failure, t))
    } finally {
      writing.current = false
      if (mounted.current) setPending(false)
    }
  }

  const remove = async (modelId: string): Promise<void> => {
    if (writing.current || snapshot === null || snapshot.revision === null) return
    writing.current = true
    setPending(true)
    setError(null)
    setNotice(null)
    try {
      const response = await fetch(CUSTOM_PRICING_PATH, {
        method: 'DELETE',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          modelId,
          revision: snapshot.revision,
          directoryToken: snapshot.directoryToken,
        }),
      })
      const result = await response.json() as CustomPricingPayload & { error?: string; current?: CustomPricingPayload }
      if (!response.ok) throw new CustomPricingRequestError(result.error ?? 'write-failed', result.current)
      checkCustomPricing(result)
      customPricingChanged()
      if (!mounted.current) return
      if (initialModel !== null) {
        dialogRef.current?.close()
        return
      }
      setOverride(result)
      setNotice(t('customPricing.removed'))
    } catch (failure) {
      if (!mounted.current) return
      if (failure instanceof CustomPricingRequestError && failure.current !== undefined) {
        setOverride(failure.current)
        if (failure.code === 'directory-conflict') {
          setOverride(null)
          retry()
          customPricingChanged()
        }
      }
      setError(requestMessage(failure, t))
    } finally {
      writing.current = false
      if (mounted.current) setPending(false)
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className={`${shared.dialog} ${assocStyles.dialog}`}
      aria-label={t('customPricing.title')}
      onClose={event => { if (event.target === dialogRef.current) onClose() }}
      onCancel={event => { if (event.target === dialogRef.current && writing.current) event.preventDefault() }}
      onMouseDown={event => { backdropPress.current = event.target === dialogRef.current }}
      onClick={event => { if (event.target === dialogRef.current && backdropPress.current && !writing.current) dialogRef.current?.close() }}
      onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
    >
      <div className={shared.dialogHead}>
        <h2 className={shared.dialogTitle}>{t('customPricing.title')}</h2>
        <button
          type="button"
          className={shared.dialogClose}
          aria-label={t('customPricing.close')}
          disabled={pending}
          onClick={() => dialogRef.current?.close()}
        >
          ✕
        </button>
      </div>
      {state.status === 'loading' && <p>{t('loading')}</p>}
      {state.status === 'error' && (
        <>
          <p role="alert">{t('customPricing.loadFailed')}</p>
          <button type="button" className={assocStyles.button} onClick={reload}>{t('retry')}</button>
        </>
      )}
      {error !== null && (
        <p role="alert" className={assocStyles.error}>
          {error}{' '}
          <button type="button" className={assocStyles.button} disabled={pending} onClick={reload}>
            {t('association.refresh')}
          </button>
        </p>
      )}
      {notice !== null && <p role="status">{notice}</p>}
      {snapshot !== null && (
        <>
          {snapshot.storageState !== 'ready' && <p role="alert">{t('customPricing.storageUnavailable')}</p>}
          {snapshot.writesPaused && <p role="status">{t('customPricing.migrating')}</p>}
          {!snapshot.pricingAvailable && <p role="status">{t('pricing.unavailable')}</p>}
          {editingModel === null ? (
            <>
              <p className={assocStyles.note}>{t('customPricing.allHint')}</p>
              {snapshot.prices.length === 0 && <p className={assocStyles.note}>{t('customPricing.empty')}</p>}
              {snapshot.prices.map(entry => (
                <section key={modelKey(entry.modelId)} className={styles.rowItem}>
                  <div className={styles.rowHead}>
                    <div className={styles.rowInfo}>
                      <span className={assocStyles.name}>{entry.modelId}</span>
                      <span className={styles.rowRates}>{formatCustomPriceSummary(entry)}</span>
                    </div>
                    <div className={styles.rowActions}>
                      {entry.state === 'active' && (
                        <button type="button" className={assocStyles.button} disabled={!writable} onClick={() => startEdit(entry)}>
                          {t('customPricing.edit')}
                        </button>
                      )}
                      <button
                        type="button"
                        className={assocStyles.button}
                        disabled={!writable}
                        onClick={() => { void remove(entry.modelId) }}
                      >
                        {t(entry.state === 'cloud-available' ? 'customPricing.removeOverride' : 'customPricing.remove')}
                      </button>
                    </div>
                  </div>
                  {entry.state === 'cloud-available' ? (
                    <div className={styles.cloudNotice} role="status">
                      {t('customPricing.state.cloud-available', { model: entry.cloudModelId ?? entry.modelId })}
                    </div>
                  ) : (
                    <span className={assocStyles.note}>{t(`customPricing.state.${entry.state}`)}</span>
                  )}
                </section>
              ))}
            </>
          ) : (
            <>
              {initialModel === null && (
                <div className={assocStyles.actions}>
                  <button type="button" className={assocStyles.button} disabled={pending} onClick={backToList}>
                    ← {t('customPricing.back')}
                  </button>
                </div>
              )}
              <p className={`${assocStyles.name} ${assocStyles.source}`}>{editingModel}</p>
              {currentEntry?.state === 'cloud-available' && (
                <div className={styles.cloudNotice} role="status">
                  {t('customPricing.state.cloud-available', { model: currentEntry.cloudModelId ?? editingModel })}
                </div>
              )}
              {cloudMatched ? (
                <div className={assocStyles.actions}>
                  <p className={assocStyles.note}>{t('customPricing.automaticOnly')}</p>
                  {currentEntry !== undefined && (
                    <button
                      type="button"
                      className={assocStyles.button}
                      disabled={!writable}
                      onClick={() => { void remove(currentEntry.modelId) }}
                    >
                      {t('customPricing.removeOverride')}
                    </button>
                  )}
                </div>
              ) : snapshot.resolution?.association?.state === 'active' ? (
                <p className={assocStyles.note}>{t('customPricing.alreadyAssociated')}</p>
              ) : (
                <form
                  className={styles.form}
                  onSubmit={event => {
                    event.preventDefault()
                    void save()
                  }}
                >
                  <div className={styles.currencyRow}>
                    <span className={styles.fieldLabel}>{t('customPricing.currency')}</span>
                    <div className={styles.currencyToggle} role="group" aria-label={t('customPricing.currency')}>
                      <button
                        type="button"
                        className={styles.currencyBtn}
                        aria-pressed={currency === 'CNY'}
                        disabled={pending}
                        onClick={() => setCurrency('CNY')}
                      >
                        {t('customPricing.currencyCny')}
                      </button>
                      <button
                        type="button"
                        className={styles.currencyBtn}
                        aria-pressed={currency === 'USD'}
                        disabled={pending}
                        onClick={() => setCurrency('USD')}
                      >
                        {t('customPricing.currencyUsd')}
                      </button>
                    </div>
                  </div>
                  <div className={styles.fieldGrid}>
                    <label className={styles.field} htmlFor={`${idPrefix}-input`}>
                      <span className={styles.fieldLabel}>{t('customPricing.inputRate')}</span>
                      <input
                        id={`${idPrefix}-input`}
                        type="number"
                        min={0}
                        step="any"
                        className={styles.input}
                        value={inputRate}
                        disabled={pending}
                        onChange={event => setInputRate(event.target.value)}
                      />
                    </label>
                    <label className={styles.field} htmlFor={`${idPrefix}-output`}>
                      <span className={styles.fieldLabel}>{t('customPricing.outputRate')}</span>
                      <input
                        id={`${idPrefix}-output`}
                        type="number"
                        min={0}
                        step="any"
                        className={styles.input}
                        value={outputRate}
                        disabled={pending}
                        onChange={event => setOutputRate(event.target.value)}
                      />
                    </label>
                    <label className={styles.field} htmlFor={`${idPrefix}-cache-read`}>
                      <span className={styles.fieldLabel}>{t('customPricing.cacheReadRate')}</span>
                      <input
                        id={`${idPrefix}-cache-read`}
                        type="number"
                        min={0}
                        step="any"
                        className={styles.input}
                        placeholder={t('customPricing.optionalPlaceholder')}
                        value={cacheReadRate}
                        disabled={pending}
                        onChange={event => setCacheReadRate(event.target.value)}
                      />
                    </label>
                    <label className={styles.field} htmlFor={`${idPrefix}-cache-write`}>
                      <span className={styles.fieldLabel}>{t('customPricing.cacheWriteRate')}</span>
                      <input
                        id={`${idPrefix}-cache-write`}
                        type="number"
                        min={0}
                        step="any"
                        className={styles.input}
                        placeholder={t('customPricing.optionalPlaceholder')}
                        value={cacheWriteRate}
                        disabled={pending}
                        onChange={event => setCacheWriteRate(event.target.value)}
                      />
                    </label>
                  </div>
                  <p className={assocStyles.note}>{t('customPricing.impact')}</p>
                  <div className={assocStyles.actions}>
                    <button
                      type="submit"
                      className={`${assocStyles.button} ${assocStyles.save}`}
                      disabled={!canSave}
                    >
                      {t(pending ? 'customPricing.saving' : 'customPricing.save')}
                    </button>
                    {currentEntry !== undefined && (
                      <button
                        type="button"
                        className={assocStyles.button}
                        disabled={!writable}
                        onClick={() => { void remove(currentEntry.modelId) }}
                      >
                        {t('customPricing.remove')}
                      </button>
                    )}
                  </div>
                </form>
              )}
            </>
          )}
        </>
      )}
    </dialog>
  )
}

export function CloudCoveredCustomPricingNotice({
  items,
  onManage,
  t,
}: {
  items?: readonly CustomModelPriceStatus[] | undefined
  onManage?: () => void
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const [removing, setRemoving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (items === undefined || items.length === 0) return null

  const removeAll = async (): Promise<void> => {
    if (removing) return
    setRemoving(true)
    setError(null)
    try {
      let current = await readJson<CustomPricingPayload>(CUSTOM_PRICING_PATH).then(checkCustomPricing)
      const covered = current.prices.filter(item => item.state === 'cloud-available')
      for (const item of covered) {
        if (current.revision === null) break
        const response = await fetch(CUSTOM_PRICING_PATH, {
          method: 'DELETE',
          cache: 'no-store',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            modelId: item.modelId,
            revision: current.revision,
            directoryToken: current.directoryToken,
          }),
        })
        const result = await response.json() as CustomPricingPayload & { error?: string; current?: CustomPricingPayload }
        if (!response.ok) throw new CustomPricingRequestError(result.error ?? 'write-failed', result.current)
        current = checkCustomPricing(result)
      }
      customPricingChanged()
    } catch (failure) {
      setError(requestMessage(failure, t))
    } finally {
      setRemoving(false)
    }
  }

  return (
    <div className={styles.banner} role="status">
      <span className={styles.bannerText}>
        {t('customPricing.cloudCoveredBanner', { models: items.map(item => item.modelId).join(', ') })}
        {error !== null ? ` ${error}` : ''}
      </span>
      <span className={styles.bannerActions}>
        <button type="button" className={styles.bannerBtn} disabled={removing} onClick={() => { void removeAll() }}>
          {t(removing ? 'customPricing.removing' : 'customPricing.removeAllCovered')}
        </button>
        {onManage !== undefined && (
          <button type="button" className={styles.bannerBtn} disabled={removing} onClick={onManage}>
            {t('customPricing.manage')}
          </button>
        )}
      </span>
    </div>
  )
}
