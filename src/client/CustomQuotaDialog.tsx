/**
 * Secondary management dialog for custom per-provider quota lookup rules
 * ("自定义配额查询" / "Custom quota lookup"), opened from `TokenUsageCard`.
 *
 * Follows the plugin's compact dialog design: explanatory copy stays tucked
 * inside shared `HoverHint` `?` badges rather than inline helper paragraphs,
 * and the dialog scales its width/layout to match active content density
 * (compact single column when idle, expanded split view when editing a rule).
 *
 * @module token-usage/client/CustomQuotaDialog
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import {
  QUOTA_CUSTOM_CONFIG_PATH,
  QUOTA_CUSTOM_TEST_PATH,
  type CustomQuotaConfigPayload,
  type CustomQuotaEntryView,
  type CustomQuotaProviderOption,
  type CustomQuotaSaveRequest,
  type CustomQuotaTemplateDescriptor,
  type CustomQuotaTestPayload,
} from '../wire.ts'
import { localizedProviderLabel } from './format.ts'
import { HoverHint } from './HoverHint.tsx'
import { clearGlobalQuotaCache } from './quota-overview.ts'
import { errorText, formatQuotaClock, formatQuotaPercent } from './quota-format.ts'
import { MenuSelect } from './MenuSelect.tsx'
import shared from './PricingDialog.module.css'
import css from './CustomQuotaDialog.module.css'

export interface CustomQuotaDialogProps {
  /** Called whenever rules/credentials change so the settings card summary refreshes. */
  onConfigChanged?: ((payload: CustomQuotaConfigPayload) => void) | undefined
  /** Called once the native `<dialog>` closes. */
  onClose: () => void
  /** Localized translator for the `token-usage` namespace. */
  t: TranslateNS<'token-usage'>
}

interface EditorDraft {
  provider: string
  isNew: boolean
  template: string
  enabled: boolean
  params: Record<string, string>
  secrets: Record<string, string>
}

function HelpBadge({ label, ariaLabel }: { label: string; ariaLabel: string }): ReactNode {
  return (
    <HoverHint label={label} side="top" align="start" maxWidth={360}>
      <span
        className={css.helpBadge}
        tabIndex={0}
        role="note"
        aria-label={ariaLabel}
        onClick={event => {
          event.preventDefault()
          event.stopPropagation()
        }}
      >
        ?
      </span>
    </HoverHint>
  )
}

/** Shared summary copy for the settings card row. */
export function formatCustomQuotaSummary(
  payload: CustomQuotaConfigPayload | null,
  t: TranslateNS<'token-usage'>,
): string {
  if (payload === null) return t('card.customQuota.summaryNone')
  if (payload.status === 'disabled') return t('card.customQuota.summaryDisabled')
  const total = payload.entries.length
  if (total === 0) return t('card.customQuota.summaryNone')
  const enabledCount = payload.entries.filter(entry => entry.enabled).length
  if (enabledCount === total) {
    return t('card.customQuota.summaryActive', { count: String(enabledCount) })
  }
  return t('card.customQuota.summaryMixed', {
    enabled: String(enabledCount),
    total: String(total),
  })
}

function templateDisplayName(templateId: string, t: TranslateNS<'token-usage'>): string {
  if (templateId === 'volcengine-coding-plan') return t('customQuota.template.volcengineCodingPlan')
  if (templateId === 'volcengine-agent-plan') return t('customQuota.template.volcengineAgentPlan')
  return templateId
}

function fieldLabel(key: string, t: TranslateNS<'token-usage'>): string {
  if (key === 'accessKeyId') return t('customQuota.field.accessKeyId')
  if (key === 'secretAccessKey') return t('customQuota.field.secretAccessKey')
  if (key === 'region') return t('customQuota.field.region')
  return key
}

function windowTierLabel(tier: string, fallbackName: string | undefined, t: TranslateNS<'token-usage'>): string {
  if (tier === 'five_hour') return t('quota.tier.fiveHour')
  if (tier === 'weekly') return t('quota.tier.weekly')
  if (tier === 'monthly') return t('quota.tier.monthly')
  return fallbackName ?? t('quota.tier.other')
}

function defaultParamsOf(
  template: CustomQuotaTemplateDescriptor | undefined,
  suggested?: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const field of template?.paramFields ?? []) {
    out[field.key] = suggested?.[field.key] ?? field.defaultValue ?? ''
  }
  return out
}

function buildDraftFromEntry(
  entry: CustomQuotaEntryView,
  template: CustomQuotaTemplateDescriptor | undefined,
): EditorDraft {
  return {
    provider: entry.provider,
    isNew: false,
    template: entry.template,
    enabled: entry.enabled,
    params: {
      ...defaultParamsOf(template),
      ...entry.params,
    },
    secrets: {},
  }
}

function buildNewDraft(
  provider: string,
  templates: readonly CustomQuotaTemplateDescriptor[],
  option?: CustomQuotaProviderOption,
): EditorDraft {
  const initialTemplateId = option?.suggestedTemplate ?? templates[0]?.id ?? 'volcengine-coding-plan'
  const template = templates.find(item => item.id === initialTemplateId) ?? templates[0]
  return {
    provider,
    isNew: true,
    template: template?.id ?? initialTemplateId,
    enabled: true,
    params: defaultParamsOf(template, option?.suggestedParams),
    secrets: {},
  }
}

export function CustomQuotaDialog({
  onConfigChanged,
  onClose,
  t,
}: CustomQuotaDialogProps): ReactNode {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const backdropPress = useRef(false)
  const mounted = useRef(true)
  const onConfigChangedRef = useRef(onConfigChanged)
  onConfigChangedRef.current = onConfigChanged
  const opener = useRef<HTMLElement | null>(
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  )

  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [payload, setPayload] = useState<CustomQuotaConfigPayload | null>(null)
  const [draft, setDraft] = useState<EditorDraft | null>(null)
  const [manualProvider, setManualProvider] = useState('')
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<CustomQuotaTestPayload | null>(null)
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'error'; message: string } | null>(null)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog === null) return
    if (typeof dialog.showModal === 'function' && !dialog.open) {
      dialog.showModal()
    }
    return () => {
      if (dialog.open) dialog.close()
      opener.current?.focus()
    }
  }, [])

  const applyLoadedPayload = useCallback((next: CustomQuotaConfigPayload, preferredProvider?: string) => {
    setPayload(next)
    onConfigChangedRef.current?.(next)
    if (next.status !== 'ok') {
      setDraft(null)
      return
    }
    const targetKey = preferredProvider ?? next.entries[0]?.provider
    if (targetKey !== undefined) {
      const existing = next.entries.find(item => item.provider === targetKey)
      if (existing !== undefined) {
        const tmpl = next.templates.find(item => item.id === existing.template)
        setDraft(buildDraftFromEntry(existing, tmpl))
        return
      }
    }
    setDraft(null)
  }, [])

  const loadConfig = useCallback(async (preferredProvider?: string) => {
    setLoading(true)
    setLoadError(null)
    try {
      const response = await fetch(QUOTA_CUSTOM_CONFIG_PATH, {
        headers: { accept: 'application/json' },
        cache: 'no-store',
      })
      if (!response.ok) {
        throw new Error(`HTTP ${String(response.status)}`)
      }
      const data = (await response.json()) as CustomQuotaConfigPayload
      if (!mounted.current) return
      applyLoadedPayload(data, preferredProvider)
    } catch (error) {
      if (!mounted.current) return
      setLoadError(error instanceof Error ? error.message : String(error))
    } finally {
      if (mounted.current) setLoading(false)
    }
  }, [applyLoadedPayload])

  useEffect(() => {
    void loadConfig()
  }, [loadConfig])

  const okPayload = payload?.status === 'ok' ? payload : null

  const providerMap = useMemo(() => {
    const map = new Map<string, CustomQuotaProviderOption>()
    for (const item of okPayload?.providers ?? []) {
      map.set(item.provider, item)
    }
    return map
  }, [okPayload])

  const entryMap = useMemo(() => {
    const map = new Map<string, CustomQuotaEntryView>()
    for (const entry of okPayload?.entries ?? []) {
      map.set(entry.provider, entry)
    }
    return map
  }, [okPayload])

  const unconfiguredActiveProviders = useMemo(() => {
    return (okPayload?.providers ?? []).filter(item => !entryMap.has(item.provider))
  }, [okPayload, entryMap])

  const activeTemplate = useMemo(() => {
    if (okPayload === null || draft === null) return undefined
    return okPayload.templates.find(item => item.id === draft.template)
  }, [okPayload, draft])

  const activeSavedEntry = draft !== null ? entryMap.get(draft.provider) : undefined
  const activeProviderOption = draft !== null ? providerMap.get(draft.provider) : undefined

  const selectExistingEntry = (entry: CustomQuotaEntryView): void => {
    if (okPayload === null) return
    const tmpl = okPayload.templates.find(item => item.id === entry.template)
    setDraft(buildDraftFromEntry(entry, tmpl))
    setTestResult(null)
    setFeedback(null)
  }

  const startAddingProvider = (providerKey: string): void => {
    const trimmed = providerKey.trim()
    if (trimmed === '' || okPayload === null) return
    const existing = entryMap.get(trimmed)
    if (existing !== undefined) {
      selectExistingEntry(existing)
      return
    }
    const option = providerMap.get(trimmed)
    setDraft(buildNewDraft(trimmed, okPayload.templates, option))
    setManualProvider('')
    setTestResult(null)
    setFeedback(null)
  }

  const changeTemplate = (nextTemplateId: string): void => {
    if (draft === null || okPayload === null) return
    const nextTemplate = okPayload.templates.find(item => item.id === nextTemplateId)
    const option = providerMap.get(draft.provider)
    setDraft({
      ...draft,
      template: nextTemplateId,
      params: {
        ...defaultParamsOf(nextTemplate, option?.suggestedParams),
        ...draft.params,
      },
      secrets: {},
    })
    setTestResult(null)
    setFeedback(null)
  }

  const hasTypedSecrets = useMemo(() => {
    if (draft === null) return false
    return Object.values(draft.secrets).some(val => val.trim() !== '')
  }, [draft])

  const hasEnoughSecretsToTest = useMemo(() => {
    if (draft === null || activeTemplate === undefined) return false
    return activeTemplate.secretFields.every((field) => {
      if (field.required === false) return true
      const typed = (draft.secrets[field.key] ?? '').trim()
      if (typed !== '') return true
      const storedSameTemplate = activeSavedEntry !== undefined && activeSavedEntry.template === draft.template
      return storedSameTemplate && activeSavedEntry.secretsConfigured[field.key] === true
    })
  }, [draft, activeTemplate, activeSavedEntry])

  const handleTest = async (): Promise<void> => {
    if (draft === null || testing || saving || deleting) return
    setTesting(true)
    setTestResult(null)
    setFeedback(null)
    try {
      const secretsPayload: Record<string, string> = {}
      for (const [key, value] of Object.entries(draft.secrets)) {
        const trimmed = value.trim()
        if (trimmed !== '') secretsPayload[key] = trimmed
      }
      const response = await fetch(QUOTA_CUSTOM_TEST_PATH, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        cache: 'no-store',
        body: JSON.stringify({
          provider: draft.provider,
          template: draft.template,
          params: draft.params,
          ...(Object.keys(secretsPayload).length > 0 ? { secrets: secretsPayload } : {}),
        }),
      })
      const body = (await response.json()) as CustomQuotaTestPayload | { error?: string }
      if (!mounted.current) return
      if (!response.ok || !('status' in body)) {
        const message = 'error' in body && typeof body.error === 'string'
          ? body.error
          : `HTTP ${String(response.status)}`
        setFeedback({ kind: 'error', message })
        return
      }
      setTestResult(body)
    } catch (error) {
      if (!mounted.current) return
      setFeedback({
        kind: 'error',
        message: error instanceof Error ? error.message : String(error),
      })
    } finally {
      if (mounted.current) setTesting(false)
    }
  }

  const handleSave = async (): Promise<void> => {
    if (draft === null || okPayload === null || saving || deleting || testing) return
    if (!okPayload.settingsWritable) return
    if (hasTypedSecrets && !okPayload.credentialsWritable) {
      setFeedback({ kind: 'error', message: t('customQuota.credentialsUnwritable') })
      return
    }
    setSaving(true)
    setFeedback(null)
    try {
      const secretsPayload: Record<string, string> = {}
      for (const [key, value] of Object.entries(draft.secrets)) {
        const trimmed = value.trim()
        if (trimmed !== '') secretsPayload[key] = trimmed
      }
      const requestBody: CustomQuotaSaveRequest = {
        provider: draft.provider,
        template: draft.template,
        enabled: draft.enabled,
        params: draft.params,
        ...(Object.keys(secretsPayload).length > 0 ? { secrets: secretsPayload } : {}),
      }
      const response = await fetch(QUOTA_CUSTOM_CONFIG_PATH, {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        cache: 'no-store',
        body: JSON.stringify(requestBody),
      })
      const body = (await response.json()) as CustomQuotaConfigPayload | { code?: string; error?: string }
      if (!mounted.current) return
      if (!response.ok || !('status' in body)) {
        const message = 'code' in body && body.code === 'credentials-unwritable'
          ? t('customQuota.credentialsUnwritable')
          : 'error' in body && typeof body.error === 'string'
            ? body.error
            : t('customQuota.saveFailed')
        setFeedback({ kind: 'error', message })
        return
      }
      clearGlobalQuotaCache()
      applyLoadedPayload(body, draft.provider)
      setFeedback({ kind: 'ok', message: t('customQuota.saved') })
    } catch (error) {
      if (!mounted.current) return
      setFeedback({
        kind: 'error',
        message: error instanceof Error ? error.message : t('customQuota.saveFailed'),
      })
    } finally {
      if (mounted.current) setSaving(false)
    }
  }

  const handleDelete = async (): Promise<void> => {
    if (draft === null || okPayload === null || deleting || saving || testing) return
    if (draft.isNew) {
      setDraft(null)
      setTestResult(null)
      setFeedback(null)
      return
    }
    setDeleting(true)
    setFeedback(null)
    setTestResult(null)
    try {
      const response = await fetch(
        `${QUOTA_CUSTOM_CONFIG_PATH}?provider=${encodeURIComponent(draft.provider)}`,
        {
          method: 'DELETE',
          headers: { accept: 'application/json' },
          cache: 'no-store',
        },
      )
      const body = (await response.json()) as CustomQuotaConfigPayload | { error?: string }
      if (!mounted.current) return
      if (!response.ok || !('status' in body)) {
        setFeedback({
          kind: 'error',
          message: 'error' in body && typeof body.error === 'string' ? body.error : t('customQuota.deleteFailed'),
        })
        return
      }
      clearGlobalQuotaCache()
      applyLoadedPayload(body)
      setFeedback({ kind: 'ok', message: t('customQuota.deleted') })
    } catch (error) {
      if (!mounted.current) return
      setFeedback({
        kind: 'error',
        message: error instanceof Error ? error.message : t('customQuota.deleteFailed'),
      })
    } finally {
      if (mounted.current) setDeleting(false)
    }
  }

  const labelForProvider = (providerKey: string): string => {
    const option = providerMap.get(providerKey)
    return localizedProviderLabel(providerKey, option?.displayName, t)
  }

  const settingsReadOnly = okPayload !== null && !okPayload.settingsWritable
  const credentialsReadOnly = okPayload !== null && !okPayload.credentialsWritable
  const expanded = okPayload !== null && draft !== null

  return (
    <dialog
      ref={dialogRef}
      className={expanded ? `${shared.dialog} ${css.dialog} ${css.dialogExpanded}` : `${shared.dialog} ${css.dialog}`}
      aria-labelledby="custom-quota-dialog-title"
      onCancel={event => {
        event.preventDefault()
        onClose()
      }}
      onPointerDown={event => {
        backdropPress.current = event.target === dialogRef.current
      }}
      onClick={event => {
        if (backdropPress.current && event.target === dialogRef.current) onClose()
        backdropPress.current = false
      }}
    >
      <div className={shared.dialogHead}>
        <span className={css.titleWithHint}>
          <span id="custom-quota-dialog-title" className={shared.dialogTitle}>
            {t('customQuota.dialogTitle')}
          </span>
          <HelpBadge label={t('customQuota.dialogHint')} ariaLabel={t('card.hintBadgeAria')} />
        </span>
        <button
          type="button"
          className={shared.dialogClose}
          aria-label={t('customQuota.close')}
          onClick={onClose}
        >
          {t('customQuota.close')}
        </button>
      </div>

      {loading
        ? <p className={css.note} role="status">{t('customQuota.loading')}</p>
        : loadError !== null
          ? (
            <div className={css.note} role="alert">
              <p className={`${css.feedback} ${css.feedbackError}`}>
                {t('customQuota.loadFailed', { message: loadError })}
              </p>
              <button type="button" className={css.btn} onClick={() => { void loadConfig() }}>
                {t('customQuota.retry')}
              </button>
            </div>
          )
          : payload?.status === 'disabled'
            ? <p className={css.note} role="status">{t('customQuota.subcomponentDisabled')}</p>
            : okPayload !== null
              ? (
                <>
                  {settingsReadOnly
                    ? <p className={css.note} role="status">{t('customQuota.settingsReadOnly')}</p>
                    : null}
                  {credentialsReadOnly
                    ? <p className={css.note} role="status">{t('customQuota.credentialsUnwritable')}</p>
                    : null}
                  <div className={expanded ? css.layoutSplit : css.layoutCompact}>
                    <div className={css.sidebar}>
                      <span className={css.sidebarGroupTitle}>{t('customQuota.configuredList')}</span>
                      <div className={css.entryList}>
                        {okPayload.entries.length === 0
                          ? <p className={css.emptyLine}>{t('customQuota.emptyList')}</p>
                          : okPayload.entries.map(entry => {
                            const selected = draft?.provider === entry.provider
                            return (
                              <button
                                key={entry.provider}
                                type="button"
                                className={selected ? `${css.entryBtn} ${css.entryBtnActive}` : css.entryBtn}
                                onClick={() => { selectExistingEntry(entry) }}
                              >
                                <span className={css.entryHead}>
                                  <span className={entry.enabled ? `${css.statusDot} ${css.statusDotOn}` : css.statusDot} />
                                  <span className={css.entryName}>{labelForProvider(entry.provider)}</span>
                                </span>
                                <span className={css.entrySub}>
                                  {templateDisplayName(entry.template, t)}
                                </span>
                              </button>
                            )
                          })}
                      </div>

                      {!expanded && feedback !== null
                        ? (
                          <p
                            className={`${css.feedback} ${feedback.kind === 'error' ? css.feedbackError : css.feedbackOk}`}
                            role={feedback.kind === 'error' ? 'alert' : 'status'}
                          >
                            {feedback.message}
                          </p>
                        )
                        : null}

                      <div className={css.addBlock}>
                        <span className={css.sidebarGroupTitle}>{t('customQuota.addProvider')}</span>
                        {unconfiguredActiveProviders.length > 0
                          ? (
                            <MenuSelect
                              id="custom-quota-provider-select"
                              ariaLabel={t('customQuota.selectProviderAria')}
                              value=""
                              disabled={settingsReadOnly}
                              fullWidth
                              options={[
                                { value: '', label: t('customQuota.selectProviderPlaceholder') },
                                ...unconfiguredActiveProviders.map(item => ({
                                  value: item.provider,
                                  label: item.suggestedTemplate !== undefined
                                    ? `${labelForProvider(item.provider)} · ${templateDisplayName(item.suggestedTemplate, t)}`
                                    : labelForProvider(item.provider),
                                })),
                              ]}
                              onChange={next => {
                                if (next !== '') startAddingProvider(next)
                              }}
                            />
                          )
                          : null}

                        <div className={css.manualRow}>
                          <input
                            type="text"
                            className={css.input}
                            placeholder={t('customQuota.manualProviderPlaceholder')}
                            aria-label={t('customQuota.manualProviderPlaceholder')}
                            value={manualProvider}
                            disabled={settingsReadOnly}
                            onChange={event => { setManualProvider(event.target.value) }}
                            onKeyDown={event => {
                              if (event.key === 'Enter') {
                                event.preventDefault()
                                startAddingProvider(manualProvider)
                              }
                            }}
                          />
                          <button
                            type="button"
                            className={css.btn}
                            disabled={settingsReadOnly || manualProvider.trim() === ''}
                            onClick={() => { startAddingProvider(manualProvider) }}
                          >
                            {t('customQuota.addButton')}
                          </button>
                        </div>
                      </div>
                    </div>

                    {draft !== null
                      ? (
                        <div className={css.editor}>
                          <div className={css.editorHeader}>
                            <div className={css.editorIdentity}>
                              <span className={css.editorProviderName}>{labelForProvider(draft.provider)}</span>
                              <span className={css.editorProviderKeyRow}>
                                <span className={css.editorProviderKey}>{draft.provider}</span>
                                {activeProviderOption?.baseUrl !== undefined
                                  ? (
                                    <HelpBadge
                                      label={t('customQuota.detectedBaseUrl', { baseUrl: activeProviderOption.baseUrl })}
                                      ariaLabel={t('card.hintBadgeAria')}
                                    />
                                  )
                                  : null}
                              </span>
                            </div>
                            <div className={css.toggleWrap}>
                              <span aria-hidden="true">{t('customQuota.enabledToggle')}</span>
                              <Switch
                                checked={draft.enabled}
                                label={t('customQuota.enabledToggle')}
                                disabled={settingsReadOnly || saving || deleting}
                                onChange={checked => {
                                  setDraft(prev => prev === null ? null : { ...prev, enabled: checked })
                                  setFeedback(null)
                                }}
                              />
                            </div>
                          </div>

                          <div className={css.field}>
                            <span className={css.titleWithHint}>
                              <label className={css.fieldLabel} htmlFor="custom-quota-template-select">
                                {t('customQuota.templateLabel')}
                              </label>
                              <HelpBadge label={t('customQuota.volcengineSecurityTip')} ariaLabel={t('card.hintBadgeAria')} />
                            </span>
                            <MenuSelect
                              id="custom-quota-template-select"
                              ariaLabel={t('customQuota.templateLabel')}
                              value={draft.template}
                              disabled={settingsReadOnly || saving || deleting}
                              fullWidth
                              options={okPayload.templates.map(item => ({
                                value: item.id,
                                label: templateDisplayName(item.id, t),
                              }))}
                              onChange={changeTemplate}
                            />
                          </div>

                          {activeTemplate?.secretFields.map(field => {
                            const savedSameTemplate = activeSavedEntry !== undefined && activeSavedEntry.template === draft.template
                            const configured = savedSameTemplate && activeSavedEntry.secretsConfigured[field.key] === true
                            return (
                              <div key={field.key} className={css.field}>
                                <div className={css.fieldLabelRow}>
                                  <label className={css.fieldLabel} htmlFor={`custom-quota-secret-${field.key}`}>
                                    {fieldLabel(field.key, t)}
                                  </label>
                                  {configured ? <span className={css.savedBadge}>{t('customQuota.secretSavedBadge')}</span> : null}
                                </div>
                                <input
                                  id={`custom-quota-secret-${field.key}`}
                                  type="password"
                                  autoComplete="off"
                                  spellCheck={false}
                                  className={css.input}
                                  value={draft.secrets[field.key] ?? ''}
                                  placeholder={t(configured ? 'customQuota.secretPlaceholderSaved' : 'customQuota.secretPlaceholderNew')}
                                  disabled={settingsReadOnly || credentialsReadOnly || saving || deleting}
                                  onChange={event => {
                                    const nextVal = event.target.value
                                    setDraft(prev => prev === null ? null : {
                                      ...prev,
                                      secrets: { ...prev.secrets, [field.key]: nextVal },
                                    })
                                    setTestResult(null)
                                    setFeedback(null)
                                  }}
                                />
                              </div>
                            )
                          })}

                          {activeTemplate?.paramFields.map(field => (
                            <div key={field.key} className={css.field}>
                              <label className={css.fieldLabel} htmlFor={`custom-quota-param-${field.key}`}>
                                {fieldLabel(field.key, t)}
                              </label>
                              <input
                                id={`custom-quota-param-${field.key}`}
                                type="text"
                                spellCheck={false}
                                className={css.input}
                                value={draft.params[field.key] ?? ''}
                                placeholder={field.defaultValue ?? ''}
                                disabled={settingsReadOnly || saving || deleting}
                                onChange={event => {
                                  const nextVal = event.target.value
                                  setDraft(prev => prev === null ? null : {
                                    ...prev,
                                    params: { ...prev.params, [field.key]: nextVal },
                                  })
                                  setTestResult(null)
                                  setFeedback(null)
                                }}
                              />
                            </div>
                          ))}

                          {testResult !== null
                            ? (
                              <div
                                className={`${css.testBox} ${testResult.status === 'ok' ? css.testBoxOk : css.testBoxErr}`}
                                role="status"
                              >
                                {testResult.status === 'ok'
                                  ? (
                                    <>
                                      <span className={css.testTitle}>
                                        {testResult.planTier !== undefined
                                          ? t('customQuota.testOkWithTier', { tier: testResult.planTier })
                                          : t('customQuota.testOk')}
                                      </span>
                                      <div className={css.testWindows}>
                                        {testResult.windows.map((win, idx) => (
                                          <span key={`${win.tier}-${String(idx)}`} className={css.testWindowPill}>
                                            {windowTierLabel(win.tier, win.name, t)}
                                            {win.usedPercent !== undefined ? ` ${formatQuotaPercent(win.usedPercent)}` : ''}
                                            {win.resetAt !== undefined ? ` · ${formatQuotaClock(win.resetAt)}` : ''}
                                          </span>
                                        ))}
                                      </div>
                                    </>
                                  )
                                  : (
                                    <span className={css.testErrorText}>
                                      {errorText(testResult.error, t)}
                                    </span>
                                  )}
                              </div>
                            )
                            : null}

                          {feedback !== null
                            ? (
                              <p
                                className={`${css.feedback} ${feedback.kind === 'error' ? css.feedbackError : css.feedbackOk}`}
                                role={feedback.kind === 'error' ? 'alert' : 'status'}
                              >
                                {feedback.message}
                              </p>
                            )
                            : null}

                          <div className={css.actions}>
                            <div className={css.actionsLeft}>
                              <button
                                type="button"
                                className={`${css.btn} ${css.btnDanger}`}
                                disabled={settingsReadOnly || deleting || saving || testing}
                                onClick={() => { void handleDelete() }}
                              >
                                {t(draft.isNew
                                  ? 'customQuota.cancelDraft'
                                  : deleting ? 'customQuota.deleting' : 'customQuota.deleteRule')}
                              </button>
                            </div>
                            <div className={css.actionsRight}>
                              <button
                                type="button"
                                className={css.btn}
                                disabled={!hasEnoughSecretsToTest || testing || saving || deleting}
                                onClick={() => { void handleTest() }}
                              >
                                {t(testing ? 'customQuota.testing' : 'customQuota.testConnection')}
                              </button>
                              <button
                                type="button"
                                className={`${css.btn} ${css.btnPrimary}`}
                                disabled={settingsReadOnly || saving || deleting || testing || (hasTypedSecrets && credentialsReadOnly)}
                                onClick={() => { void handleSave() }}
                              >
                                {t(saving ? 'customQuota.saving' : 'customQuota.saveRule')}
                              </button>
                            </div>
                          </div>
                        </div>
                      )
                      : null}
                  </div>
                </>
              )
              : null}
    </dialog>
  )
}
