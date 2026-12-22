/**
 * Secondary management dialog for scoped peak-pricing window, UTC offset,
 * and extra full-day off-peak date overrides opened from `TokenUsageCard`.
 *
 * Uses a native `<dialog>` (Esc closes, focus returns to opener, backdrop dims)
 * with single-layer navigation between the rules list (+ read-only cloud defaults
 * loaded lazily from `/token-usage/pricing`) and the rule editor form.
 *
 * @module token-usage/client/PeakRulesDialog
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import {
  PEAK_RULE_COMMON_TZ_OFFSETS,
  PEAK_RULE_MULTIPLIER_MAX,
  PEAK_RULE_MULTIPLIER_MIN,
  PEAK_RULE_MULTIPLIER_PRESETS,
  expandPeakWindows,
  isValidPeakRuleMultiplier,
  normalizePeakRulesConfig,
  peakRuleScopeKey,
  peakRuleScopeLevel,
  peakRulesEqual,
} from '../peak-rules.ts'
import {
  PRICING_PATH,
  SLOT_TZ_OFFSET_HOURS,
  activePeakScheduleOf,
  formatCostMultiplier,
  formatUtcOffset,
  hasDailySlots,
  peakMultiplierOf,
  type DailySlot,
  type PeakRuleOverride,
  type PeakRuleWindow,
  type PricingOverviewModel,
  type PricingOverviewPayload,
} from '../wire.ts'
import { localizedProviderLabel } from './format.ts'
import { HoverHint } from './HoverHint.tsx'
import { MenuSelect, type MenuOption } from './MenuSelect.tsx'
import { OffDayPicker } from './OffDayPicker.tsx'
import { TimePicker } from './TimePicker.tsx'
import { fetchStats } from './stats-client.ts'
import shared from './PricingDialog.module.css'
import css from './PeakRulesDialog.module.css'

const CUSTOM_OPTION = '__custom__'
const PINNED_CUSTOM: readonly string[] = [CUSTOM_OPTION]

const WEEKDAY_KEYS = [
  'pricing.weekday.1',
  'pricing.weekday.2',
  'pricing.weekday.3',
  'pricing.weekday.4',
  'pricing.weekday.5',
  'pricing.weekday.6',
  'pricing.weekday.7',
] as const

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

function fmtMinute(minute: number): string {
  if (minute >= 1440) return '24:00'
  const clamped = ((Math.floor(minute) % 1440) + 1440) % 1440
  const h = Math.floor(clamped / 60)
  const m = clamped % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

function formatDaysLabel(days: readonly number[] | undefined, t: TranslateNS<'token-usage'>): string {
  if (days === undefined) return t('card.peakRules.days.everyday')
  if (days.length === 0) return t('card.peakRules.days.none')
  const sorted = [...days].sort((a, b) => a - b)
  if (sorted.length === 7) return t('card.peakRules.days.everyday')
  if (sorted.join(',') === '1,2,3,4,5') {
    return t('pricing.weekdayRange', { start: t('pricing.weekday.1'), end: t('pricing.weekday.5') })
  }
  if (sorted.join(',') === '6,7') return t('card.peakRules.days.weekend')
  return sorted.map(d => t(WEEKDAY_KEYS[d - 1]!)).join(t('pricing.windowSep'))
}

function formatScopeTitle(
  rule: Pick<PeakRuleOverride, 'provider' | 'model'>,
  providerNames: Readonly<Record<string, string>>,
  t: TranslateNS<'token-usage'>,
): string {
  const hasP = typeof rule.provider === 'string' && rule.provider !== ''
  const hasM = typeof rule.model === 'string' && rule.model !== ''
  const pLabel = hasP ? localizedProviderLabel(rule.provider!, providerNames[rule.provider!], t) : ''
  if (hasP && hasM) return `${pLabel} · ${rule.model}`
  if (hasP) return `${pLabel} · ${t('card.peakRules.scope.allModels')}`
  if (hasM) return `${t('card.peakRules.scope.allProviders')} · ${rule.model}`
  return t('card.peakRules.scope.globalLabel')
}

function scopeLevelLabel(level: 1 | 2 | 3 | 4, t: TranslateNS<'token-usage'>): string {
  switch (level) {
    case 1: return t('card.peakRules.scope.level1')
    case 2: return t('card.peakRules.scope.level2')
    case 3: return t('card.peakRules.scope.level3')
    case 4: return t('card.peakRules.scope.level4')
  }
}

/** Single-line summary shared by `TokenUsageCard` and tests. */
export function summarizePeakRules(
  rules: readonly PeakRuleOverride[],
  t: TranslateNS<'token-usage'>,
): string {
  const normalized = normalizePeakRulesConfig(rules)
  if (normalized.length === 0) return t('card.peakRules.summaryDefault')
  const enabled = normalized.filter(r => r.disabled !== true).length
  return t('card.peakRules.summaryCount', {
    total: String(normalized.length),
    enabled: String(enabled),
  })
}

interface CloudDefaultGroup {
  key: string
  models: string[]
  slot: DailySlot
  multiplier?: number
  hasHolidayCalendar: boolean
}

function groupCloudPeakDefaults(models: readonly PricingOverviewModel[], nowMs: number): CloudDefaultGroup[] {
  const groups = new Map<string, CloudDefaultGroup>()
  for (const model of models) {
    if (!hasDailySlots(model.rules)) continue
    const schedule = activePeakScheduleOf(model.modelId, model.rules, nowMs)
    if (schedule === undefined || schedule.slots.length === 0) continue
    const slot = schedule.slots[0]!
    const mult = peakMultiplierOf(slot.rates, schedule.base)
    const hasCal = (slot.offDays?.length ?? 0) > 0 || (slot.workDays?.length ?? 0) > 0
    const sig = JSON.stringify({
      w: slot.windows,
      d: slot.daysOfWeek ?? null,
      tz: slot.tzOffsetHours ?? SLOT_TZ_OFFSET_HOURS,
      m: mult ?? null,
      c: hasCal,
    })
    const existing = groups.get(sig)
    if (existing !== undefined) {
      existing.models.push(model.modelId)
    } else {
      groups.set(sig, {
        key: sig,
        models: [model.modelId],
        slot,
        ...(mult !== undefined ? { multiplier: mult } : {}),
        hasHolidayCalendar: hasCal,
      })
    }
  }
  return [...groups.values()]
}

export interface PeakRulesDialogProps {
  /** Currently effective normalized custom peak rules. */
  peakRules: readonly PeakRuleOverride[]
  /** Whether edits are locked (read-only host document or active migration). */
  locked: boolean
  /** Whether the settings document is read-only. */
  readOnly: boolean
  /** Persist the full custom peak-rules list immediately. */
  onSave: (nextRules: readonly PeakRuleOverride[]) => Promise<boolean>
  /** Called once the native `<dialog>` closes. */
  onClose: () => void
  /** Localized translator for the `token-usage` namespace. */
  t: TranslateNS<'token-usage'>
}

interface ProvidersCatalog {
  keys: readonly string[]
  names: Readonly<Record<string, string>>
}

interface CloudPricingCatalog {
  status: 'loading' | 'ready' | 'unavailable'
  feedVersion?: number
  models: readonly PricingOverviewModel[]
}

/**
 * Secondary `<dialog>` managing scoped peak-pricing rules (`provider` + `model`)
 * and displaying read-only cloud default schedules below the custom list.
 */
export function PeakRulesDialog({
  peakRules,
  locked,
  readOnly,
  onSave,
  onClose,
  t,
}: PeakRulesDialogProps): ReactNode {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const backdropPress = useRef(false)
  const mounted = useRef(true)
  const savingRef = useRef(false)
  const opener = useRef<HTMLElement | null>(
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  )

  const [draftRules, setDraftRules] = useState<PeakRuleOverride[]>(() => normalizePeakRulesConfig(peakRules))
  const [mode, setMode] = useState<'list' | 'edit'>('list')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)

  // Editor state
  const [providerSelect, setProviderSelect] = useState<string>('')
  const [providerCustom, setProviderCustom] = useState<string>('')
  const [modelSelect, setModelSelect] = useState<string>('')
  const [modelCustom, setModelCustom] = useState<string>('')
  const [tzSelect, setTzSelect] = useState<string>('inherit')
  const [windows, setWindows] = useState<PeakRuleWindow[]>([])
  const [daysOfWeek, setDaysOfWeek] = useState<number[]>([1, 2, 3, 4, 5])
  const [inheritCalendar, setInheritCalendar] = useState<boolean>(true)
  const [offDays, setOffDays] = useState<string[]>([])
  const [multiplierText, setMultiplierText] = useState<string>('')
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(false)
  const [editorError, setEditorError] = useState<string | null>(null)

  const [providersCatalog, setProvidersCatalog] = useState<ProvidersCatalog>({ keys: [], names: {} })
  const [cloudCatalog, setCloudCatalog] = useState<CloudPricingCatalog>({ status: 'loading', models: [] })

  useEffect(() => {
    mounted.current = true
    const dialog = dialogRef.current
    if (dialog !== null && !dialog.open) {
      dialog.showModal()
      // Move initial focus onto the dialog container itself instead of the
      // header `?` HelpBadge (first tabbable node), preventing HoverHint from
      // auto-opening on modal mount while keeping Esc and Tab traversal intact.
      dialog.focus({ preventScroll: true })
    }

    const controller = new AbortController()
    void fetchStats({ intent: 'providers' }, { signal: controller.signal })
      .then(payload => {
        if (!mounted.current) return
        const keys = new Set<string>()
        for (const row of payload.byProvider) {
          if (row.provider !== '') keys.add(row.provider)
        }
        for (const key of payload.activeProviders ?? []) {
          if (key !== '') keys.add(key)
        }
        setProvidersCatalog({
          keys: [...keys].sort(),
          names: payload.providerNames ?? {},
        })
      })
      .catch(() => { /* optional catalog; manual input remains available */ })

    void fetch(PRICING_PATH, { headers: { accept: 'application/json' }, signal: controller.signal })
      .then(async response => {
        if (!response.ok) return null
        return (await response.json()) as PricingOverviewPayload
      })
      .then(payload => {
        if (!mounted.current) return
        if (payload === null || payload.costState !== 'ready' || !Array.isArray(payload.models)) {
          setCloudCatalog({ status: 'unavailable', models: [] })
          return
        }
        setCloudCatalog({
          status: 'ready',
          ...(payload.feedVersion !== undefined ? { feedVersion: payload.feedVersion } : {}),
          models: payload.models,
        })
      })
      .catch(() => {
        if (mounted.current) setCloudCatalog({ status: 'unavailable', models: [] })
      })

    return () => {
      mounted.current = false
      controller.abort()
      if (opener.current?.isConnected) opener.current.focus()
    }
  }, [])

  const dirty = useMemo(() => !peakRulesEqual(draftRules, peakRules), [draftRules, peakRules])
  const sortedDraftRules = useMemo(
    () => [...draftRules].sort((a, b) => peakRuleScopeLevel(a) - peakRuleScopeLevel(b)),
    [draftRules],
  )
  const cloudDefaults = useMemo(
    () => groupCloudPeakDefaults(cloudCatalog.models, Date.now()),
    [cloudCatalog.models],
  )
  const modelIdSet = useMemo(() => {
    const map = new Map<string, PricingOverviewModel>()
    for (const m of cloudCatalog.models) map.set(m.modelId.toLowerCase(), m)
    return map
  }, [cloudCatalog.models])

  const effectiveProvider = providerSelect === CUSTOM_OPTION ? providerCustom.trim() : providerSelect
  const effectiveModel = modelSelect === CUSTOM_OPTION ? modelCustom.trim() : modelSelect
  const editorScopeLevel = peakRuleScopeLevel({
    ...(effectiveProvider !== '' ? { provider: effectiveProvider } : {}),
    ...(effectiveModel !== '' ? { model: effectiveModel } : {}),
  })
  const editorScopeKey = peakRuleScopeKey(effectiveProvider || undefined, effectiveModel || undefined)
  const conflictingRule = useMemo(
    () => draftRules.find(r => r.id !== editingId && peakRuleScopeKey(r.provider, r.model) === editorScopeKey),
    [draftRules, editingId, editorScopeKey],
  )
  const selectedCloudModel = effectiveModel !== '' ? modelIdSet.get(effectiveModel.toLowerCase()) : undefined
  const isFlatSelectedModel = selectedCloudModel !== undefined && !hasDailySlots(selectedCloudModel.rules)
  const normalizedPreviewWindows = useMemo(() => expandPeakWindows(windows), [windows])

  const tzOptions = useMemo(() => {
    const set = new Set<number>(PEAK_RULE_COMMON_TZ_OFFSETS)
    if (tzSelect !== 'inherit') {
      const parsed = Number(tzSelect)
      if (Number.isFinite(parsed)) set.add(parsed)
    }
    return [...set].sort((a, b) => a - b)
  }, [tzSelect])

  const providerMenuOptions = useMemo<MenuOption[]>(() => [
    { value: '', label: t('card.peakRules.scope.allProviders') },
    ...providersCatalog.keys.map(key => ({
      value: key,
      label: `${localizedProviderLabel(key, providersCatalog.names[key], t)} (${key})`,
    })),
    { value: CUSTOM_OPTION, label: t('card.peakRules.scope.customOption') },
  ], [providersCatalog, t])

  const modelMenuOptions = useMemo<MenuOption[]>(() => [
    { value: '', label: t('card.peakRules.scope.allModels') },
    ...cloudCatalog.models.map(m => ({ value: m.modelId, label: m.modelId })),
    { value: CUSTOM_OPTION, label: t('card.peakRules.scope.customOption') },
  ], [cloudCatalog.models, t])

  const tzMenuOptions = useMemo<MenuOption[]>(() => [
    { value: 'inherit', label: t('card.peakRules.tz.inherit') },
    ...tzOptions.map(offset => ({ value: String(offset), label: formatUtcOffset(offset) })),
  ], [tzOptions, t])

  const openEditor = (existing: PeakRuleOverride | null): void => {
    setEditingId(existing?.id ?? null)
    const pVal = existing?.provider ?? ''
    if (pVal === '' || providersCatalog.keys.includes(pVal)) {
      setProviderSelect(pVal)
      setProviderCustom('')
    } else {
      setProviderSelect(CUSTOM_OPTION)
      setProviderCustom(pVal)
    }

    const mVal = existing?.model ?? ''
    if (mVal === '' || cloudCatalog.models.some(m => m.modelId === mVal)) {
      setModelSelect(mVal)
      setModelCustom('')
    } else {
      setModelSelect(CUSTOM_OPTION)
      setModelCustom(mVal)
    }

    setTzSelect(existing?.tzOffsetHours !== undefined ? String(existing.tzOffsetHours) : 'inherit')
    setWindows(existing?.windows !== undefined ? existing.windows.map(w => ({ ...w })) : [{ startMinute: 540, endMinute: 1080 }])
    setDaysOfWeek(existing?.daysOfWeek !== undefined ? [...existing.daysOfWeek] : [1, 2, 3, 4, 5])
    setInheritCalendar(existing?.inheritOfficialCalendar !== false)
    setOffDays(existing?.offDays !== undefined ? [...existing.offDays] : [])
    setMultiplierText(existing?.peakMultiplier !== undefined ? formatCostMultiplier(existing.peakMultiplier) : '')
    setAdvancedOpen(existing?.peakMultiplier !== undefined)
    setEditorError(null)
    setMode('edit')
  }

  const applyEditorSubmit = (event?: FormEvent): void => {
    event?.preventDefault()
    if (locked || saving) return
    if (conflictingRule !== undefined) {
      setEditorError(t('card.peakRules.scope.conflict', {
        scope: formatScopeTitle(conflictingRule, providersCatalog.names, t),
      }))
      return
    }
    if (windows.some(w => w.startMinute === w.endMinute || w.startMinute < 0 || w.startMinute > 1439 || w.endMinute < 1 || w.endMinute > 1440)) {
      setEditorError(t('card.peakRules.error.windowInvalid'))
      return
    }
    let peakMultiplier: number | undefined
    const trimmedMult = multiplierText.trim()
    if (trimmedMult !== '') {
      const parsed = Number(trimmedMult)
      if (!isValidPeakRuleMultiplier(parsed)) {
        setEditorError(t('card.peakRules.advanced.invalid', {
          min: String(PEAK_RULE_MULTIPLIER_MIN),
          max: String(PEAK_RULE_MULTIPLIER_MAX),
        }))
        return
      }
      peakMultiplier = parsed
    }

    const tzOffsetHours = tzSelect === 'inherit' ? undefined : Number(tzSelect)
    const id = editingId ?? `peak-${String(Date.now()).slice(-6)}-${String(Math.floor(Math.random() * 1000))}`
    const existing = editingId !== null ? draftRules.find(r => r.id === editingId) : undefined
    const nextRule: PeakRuleOverride = {
      id,
      ...(effectiveProvider !== '' ? { provider: effectiveProvider } : {}),
      ...(effectiveModel !== '' ? { model: effectiveModel } : {}),
      ...(tzOffsetHours !== undefined && Number.isFinite(tzOffsetHours) ? { tzOffsetHours } : {}),
      ...(windows.length > 0 ? { windows: windows.map(w => ({ ...w })) } : {}),
      daysOfWeek: [...daysOfWeek].sort((a, b) => a - b),
      ...(inheritCalendar ? {} : { inheritOfficialCalendar: false }),
      ...(offDays.length > 0 ? { offDays: [...offDays].sort() } : {}),
      ...(existing?.workDays !== undefined && existing.workDays.length > 0 ? { workDays: [...existing.workDays] } : {}),
      ...(peakMultiplier !== undefined ? { peakMultiplier } : {}),
      ...(existing?.disabled === true ? { disabled: true } : {}),
    }

    setDraftRules(prev => editingId !== null
      ? prev.map(item => (item.id === editingId ? nextRule : item))
      : [...prev, nextRule])
    setSaveFailed(false)
    setMode('list')
  }

  const handleSaveDialog = async (): Promise<void> => {
    if (locked || !dirty || savingRef.current) return
    savingRef.current = true
    setSaving(true)
    setSaveFailed(false)
    try {
      const ok = await onSave(draftRules)
      if (!mounted.current) return
      if (ok) {
        savingRef.current = false
        setSaving(false)
        dialogRef.current?.close()
        return
      }
      setSaveFailed(true)
    } finally {
      savingRef.current = false
      if (mounted.current) setSaving(false)
    }
  }

  const activeDraftRules = useMemo(() => draftRules.filter(r => r.disabled !== true), [draftRules])

  return (
    <dialog
      ref={dialogRef}
      tabIndex={-1}
      autoFocus
      className={`${shared['dialog']} ${css.dialog}`}
      aria-labelledby="token-usage-peak-rules-title"
      data-peak-rules-dialog="true"
      onClose={event => { if (event.target === dialogRef.current) onClose() }}
      onCancel={event => { if (event.target === dialogRef.current && savingRef.current) event.preventDefault() }}
      onMouseDown={event => { backdropPress.current = event.target === dialogRef.current }}
      onClick={event => {
        if (backdropPress.current && event.target === dialogRef.current && !savingRef.current) {
          dialogRef.current?.close()
        }
        backdropPress.current = false
      }}
      onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
    >
      <div className={shared['dialogHead']}>
        <div className={css.headerLeft}>
          {mode === 'edit' ? (
            <button
              type="button"
              className={css.smallBtn}
              onClick={() => { setMode('list') }}
            >
              {t('card.peakRules.backList')}
            </button>
          ) : null}
          <span className={css.titleWithHint}>
            <h2 id="token-usage-peak-rules-title" className={`${shared['dialogTitle']} ${css.dialogHeading}`}>
              {mode === 'edit'
                ? t(editingId !== null ? 'card.peakRules.editorEditTitle' : 'card.peakRules.editorAddTitle')
                : t('card.peakRules.dialogTitle')}
            </h2>
            {mode === 'list' ? (
              <HelpBadge label={t('card.peakRules.dialogHint')} ariaLabel={t('card.hintBadgeAria')} />
            ) : null}
          </span>
        </div>
        <div className={css.headerActions}>
          {mode === 'list' ? (
            <button
              type="button"
              className={css.addRuleBtn}
              disabled={locked || saving}
              data-peak-rules-add
              onClick={() => { openEditor(null) }}
            >
              {t('card.peakRules.addRule')}
            </button>
          ) : null}
          <button
            type="button"
            className={shared['dialogClose']}
            aria-label={t('card.peakRules.action.close')}
            disabled={saving}
            onClick={() => { dialogRef.current?.close() }}
          >
            ✕
          </button>
        </div>
      </div>

      {readOnly ? <p className={css.note}>{t('card.readOnly')}</p> : null}

      <div className={css.body}>
        {mode === 'list' ? (
          <>
            {sortedDraftRules.length === 0 ? (
              <div className={css.emptyBox} data-peak-rules-empty="true">
                <span className={css.emptyTitle}>{t('card.peakRules.emptyTitle')}</span>
                <button
                  type="button"
                  className={css.smallBtn}
                  disabled={locked || saving}
                  onClick={() => { openEditor(null) }}
                >
                  {t('card.peakRules.emptyAdd')}
                </button>
              </div>
            ) : (
              <div className={css.ruleList} data-peak-rules-list="true">
                {sortedDraftRules.map(rule => {
                  const level = peakRuleScopeLevel(rule)
                  const scopeTitle = formatScopeTitle(rule, providersCatalog.names, t)
                  const winText = rule.windows !== undefined && rule.windows.length > 0
                    ? t('card.peakRules.windows.peakPrefix', {
                      windows: rule.windows.map(w => `${fmtMinute(w.startMinute)}–${fmtMinute(w.endMinute)}`).join(', '),
                    })
                    : t('card.peakRules.windows.inheritShort')
                  const offText = rule.offDays !== undefined && rule.offDays.length > 0
                    ? t('card.peakRules.days.offDaysCount', { count: String(rule.offDays.length) })
                    : rule.inheritOfficialCalendar !== false
                      ? t('card.peakRules.days.calendarInherited')
                      : t('card.peakRules.days.noOffDays')
                  return (
                    <div
                      key={rule.id}
                      className={rule.disabled === true ? `${css.ruleCard} ${css.ruleCardDisabled}` : css.ruleCard}
                      data-peak-rule-row={rule.id}
                    >
                      <div className={css.ruleTop}>
                        <div className={css.ruleIdentity}>
                          <span className={css.scopeBadge}>{scopeLevelLabel(level, t)}</span>
                          <span className={css.ruleTitle}>{scopeTitle}</span>
                          {rule.peakMultiplier !== undefined ? (
                            <span className={css.peakBadge}>
                              {t('card.peakRules.advanced.customTag', { mult: formatCostMultiplier(rule.peakMultiplier) })}
                            </span>
                          ) : null}
                        </div>
                        <div className={css.ruleControls}>
                          <Switch
                            checked={rule.disabled !== true}
                            disabled={locked || saving}
                            className={css.compactSwitch}
                            label={t('card.peakRules.action.toggleAria', { scope: scopeTitle })}
                            onChange={checked => {
                              setDraftRules(prev => prev.map(item => (
                                item.id === rule.id
                                  ? (checked
                                      ? (() => { const { disabled: _d, ...rest } = item; return rest })()
                                      : { ...item, disabled: true })
                                  : item
                              )))
                              setSaveFailed(false)
                            }}
                          />
                          <button
                            type="button"
                            className={css.smallBtn}
                            disabled={locked || saving}
                            onClick={() => { openEditor(rule) }}
                          >
                            {t('card.peakRules.action.edit')}
                          </button>
                          <button
                            type="button"
                            className={`${css.smallBtn} ${css.smallBtnDanger}`}
                            disabled={locked || saving}
                            onClick={() => {
                              setDraftRules(prev => prev.filter(item => item.id !== rule.id))
                              setSaveFailed(false)
                            }}
                          >
                            {t('card.peakRules.action.delete')}
                          </button>
                        </div>
                      </div>
                      <div className={css.ruleMeta}>
                        <span>{formatUtcOffset(rule.tzOffsetHours ?? SLOT_TZ_OFFSET_HOURS)}</span>
                        <span>·</span>
                        <span className={css.ruleMetaStrong}>{winText}</span>
                        <span>·</span>
                        <span>{formatDaysLabel(rule.daysOfWeek, t)}</span>
                        <span>·</span>
                        <span>{offText}</span>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}

            {/* Read-only cloud default schedules */}
            <div className={css.cloudSection} data-peak-rules-cloud="true">
              <div className={css.cloudHead}>
                <span className={css.titleWithHint}>
                  <span className={css.cloudTitle}>{t('card.peakRules.cloudTitle')}</span>
                  <span className={css.mutedBadge}>{t('card.peakRules.cloudReadOnly')}</span>
                  <HelpBadge label={t('card.peakRules.cloudHint')} ariaLabel={t('card.hintBadgeAria')} />
                </span>
                {cloudCatalog.feedVersion !== undefined ? (
                  <span className={css.cloudVersion}>
                    {t('card.peakRules.cloudVersion', { version: String(cloudCatalog.feedVersion) })}
                  </span>
                ) : null}
              </div>

              {cloudCatalog.status === 'loading' ? (
                <p className={css.cloudEmpty}>{t('card.peakRules.cloudLoading')}</p>
              ) : cloudCatalog.status === 'unavailable' ? (
                <p className={css.cloudEmpty}>{t('card.peakRules.cloudUnavailable')}</p>
              ) : cloudDefaults.length === 0 ? (
                <p className={css.cloudEmpty}>{t('card.peakRules.cloudNone')}</p>
              ) : (
                cloudDefaults.map(group => {
                  const affecting = activeDraftRules.filter(
                    rule => rule.model === undefined || group.models.some(m => m.toLowerCase() === rule.model!.toLowerCase()),
                  )
                  const overriddenAll = affecting.some(r => r.provider === undefined && r.model === undefined)
                  const overrideBadgeText = overriddenAll
                    ? t('card.peakRules.cloudOverriddenAll')
                    : affecting.length > 0
                      ? t('card.peakRules.cloudOverriddenPartial')
                      : null
                  const overrideTip = overriddenAll
                    ? t('card.peakRules.cloudOverriddenAllTip')
                    : t('card.peakRules.cloudOverriddenPartialTip', {
                      scopes: affecting.map(r => formatScopeTitle(r, providersCatalog.names, t)).join(t('pricing.windowSep')),
                    })
                  const windowsText = group.slot.windows
                    .map(w => `${fmtMinute(w.startMinute)}–${fmtMinute(w.endMinute)}`)
                    .join(', ')
                  return (
                    <div key={group.key} className={css.cloudCard} aria-readonly="true" data-cloud-default-group="true">
                      <div className={css.ruleTop}>
                        <div className={css.ruleIdentity}>
                          {group.models.map(modelId => (
                            <code key={modelId} className={css.modelCodeBadge}>{modelId}</code>
                          ))}
                          {overrideBadgeText !== null ? (
                            <HoverHint label={overrideTip} side="top" align="start" maxWidth={340}>
                              <span className={css.mutedBadge} tabIndex={0} role="note">{overrideBadgeText}</span>
                            </HoverHint>
                          ) : null}
                        </div>
                        {group.multiplier !== undefined ? (
                          <span className={css.peakBadge}>
                            {t('card.peakRules.advanced.customTag', { mult: formatCostMultiplier(group.multiplier) })}
                          </span>
                        ) : null}
                      </div>
                      <div className={css.ruleMeta}>
                        <span>{formatUtcOffset(group.slot.tzOffsetHours ?? SLOT_TZ_OFFSET_HOURS)}</span>
                        <span>·</span>
                        <span className={css.ruleMetaStrong}>{t('card.peakRules.windows.peakPrefix', { windows: windowsText })}</span>
                        <span>·</span>
                        <span>{formatDaysLabel(group.slot.daysOfWeek, t)}</span>
                        {group.hasHolidayCalendar ? (
                          <>
                            <span>·</span>
                            <span>{t('card.peakRules.cloudHolidays')}</span>
                          </>
                        ) : null}
                      </div>
                      <div className={css.miniBarTrack} aria-hidden="true">
                        {group.slot.windows.map((win, idx) => (
                          <div
                            key={idx}
                            className={css.miniBarPeak}
                            style={{
                              left: `${String((win.startMinute / 1440) * 100)}%`,
                              width: `${String(((win.endMinute - win.startMinute) / 1440) * 100)}%`,
                            }}
                          />
                        ))}
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          </>
        ) : (
          <form id="token-usage-peak-rule-form" className={css.form} onSubmit={applyEditorSubmit}>
            {/* 1. Scope */}
            <div className={`${css.section} ${css.sectionFirst}`}>
              <div className={css.sectionHead}>
                <span className={css.sectionTitle}>{t('card.peakRules.scope.section')}</span>
                <span className={css.scopeBadge}>
                  {t('card.peakRules.scope.levelBadge', {
                    level: String(editorScopeLevel),
                    label: scopeLevelLabel(editorScopeLevel, t),
                  })}
                </span>
              </div>
              <div className={css.twoCol}>
                <div className={css.fieldCol}>
                  <label className={css.fieldLabel} htmlFor="peak-rule-provider">{t('card.peakRules.scope.providerLabel')}</label>
                  <div className={css.selectWrap}>
                    <MenuSelect
                      id="peak-rule-provider"
                      ariaLabel={t('card.peakRules.scope.providerLabel')}
                      value={providerSelect}
                      options={providerMenuOptions}
                      fullWidth
                      floating
                      searchable
                      searchPlaceholder={t('card.peakRules.scope.providerSearch')}
                      emptyText={t('card.peakRules.searchEmpty')}
                      pinnedBottomValues={PINNED_CUSTOM}
                      onChange={next => { setProviderSelect(next); setEditorError(null) }}
                    />
                  </div>
                  {providerSelect === CUSTOM_OPTION ? (
                    <input
                      type="text"
                      className={css.input}
                      value={providerCustom}
                      placeholder={t('card.peakRules.scope.providerPlaceholder')}
                      onChange={e => { setProviderCustom(e.target.value); setEditorError(null) }}
                    />
                  ) : null}
                </div>
                <div className={css.fieldCol}>
                  <label className={css.fieldLabel} htmlFor="peak-rule-model">{t('card.peakRules.scope.modelLabel')}</label>
                  <div className={css.selectWrap}>
                    <MenuSelect
                      id="peak-rule-model"
                      ariaLabel={t('card.peakRules.scope.modelLabel')}
                      value={modelSelect}
                      options={modelMenuOptions}
                      fullWidth
                      floating
                      searchable
                      searchPlaceholder={t('card.peakRules.scope.modelSearch')}
                      emptyText={t('card.peakRules.searchEmpty')}
                      pinnedBottomValues={PINNED_CUSTOM}
                      onChange={next => { setModelSelect(next); setEditorError(null) }}
                    />
                  </div>
                  {modelSelect === CUSTOM_OPTION ? (
                    <input
                      type="text"
                      className={css.input}
                      value={modelCustom}
                      placeholder={t('card.peakRules.scope.modelPlaceholder')}
                      onChange={e => { setModelCustom(e.target.value); setEditorError(null) }}
                    />
                  ) : null}
                </div>
              </div>
              {conflictingRule !== undefined ? (
                <p className={css.errorText} role="alert">
                  {t('card.peakRules.scope.conflict', {
                    scope: formatScopeTitle(conflictingRule, providersCatalog.names, t),
                  })}
                </p>
              ) : null}
            </div>

            {/* 2. Timezone */}
            <div className={css.section}>
              <div className={css.sectionHead}>
                <label className={css.sectionTitle} htmlFor="peak-rule-tz">{t('card.peakRules.tz.section')}</label>
                <button
                  type="button"
                  className={css.linkBtn}
                  onClick={() => {
                    const localOffset = Math.round((-new Date().getTimezoneOffset() / 60) * 4) / 4
                    setTzSelect(String(localOffset))
                  }}
                >
                  {t('card.peakRules.tz.useLocal')}
                </button>
              </div>
              <div className={css.selectWrap}>
                <MenuSelect
                  id="peak-rule-tz"
                  ariaLabel={t('card.peakRules.tz.section')}
                  value={tzSelect}
                  options={tzMenuOptions}
                  fullWidth
                  floating
                  searchable
                  searchPlaceholder={t('card.peakRules.tz.search')}
                  emptyText={t('card.peakRules.searchEmpty')}
                  onChange={next => { setTzSelect(next) }}
                />
              </div>
            </div>

            {/* 3. Peak windows (peak-only) */}
            <div className={css.section}>
              <div className={css.sectionHead}>
                <span className={css.titleWithHint}>
                  <span className={css.sectionTitle}>{t('card.peakRules.windows.section')}</span>
                  <HelpBadge label={t('card.peakRules.windows.hint')} ariaLabel={t('card.hintBadgeAria')} />
                </span>
                <button
                  type="button"
                  className={css.smallBtn}
                  onClick={() => {
                    setWindows(prev => [...prev, { startMinute: 1140, endMinute: 1320 }])
                    setEditorError(null)
                  }}
                >
                  {t('card.peakRules.windows.add')}
                </button>
              </div>
              {windows.length === 0 ? (
                <div className={css.windowEmpty}>{t('card.peakRules.windows.empty')}</div>
              ) : (
                windows.map((win, idx) => (
                  <div key={idx} className={css.windowRow}>
                    <TimePicker
                      valueMinute={win.startMinute}
                      ariaLabel={`${t('card.peakRules.windows.startAria')} #${String(idx + 1)}`}
                      hourLabel={t('card.peakRules.time.hour')}
                      minuteLabel={t('card.peakRules.time.minute')}
                      doneLabel={t('card.peakRules.time.done')}
                      onChange={next => {
                        setWindows(prev => prev.map((item, i) => (i === idx ? { ...item, startMinute: next } : item)))
                        setEditorError(null)
                      }}
                    />
                    <span className={css.windowSep}>{t('card.peakRules.windows.to')}</span>
                    <TimePicker
                      valueMinute={win.endMinute}
                      allowEndOfDay
                      ariaLabel={`${t('card.peakRules.windows.endAria')} #${String(idx + 1)}`}
                      hourLabel={t('card.peakRules.time.hour')}
                      minuteLabel={t('card.peakRules.time.minute')}
                      doneLabel={t('card.peakRules.time.done')}
                      onChange={next => {
                        const normalizedEnd = next === 0 ? 1440 : next
                        setWindows(prev => prev.map((item, i) => (i === idx ? { ...item, endMinute: normalizedEnd } : item)))
                        setEditorError(null)
                      }}
                    />
                    {win.startMinute > win.endMinute ? (
                      <span className={css.peakBadge}>{t('card.peakRules.windows.crossMidnight')}</span>
                    ) : null}
                    <button
                      type="button"
                      className={`${css.smallBtn} ${css.smallBtnDanger}`}
                      onClick={() => {
                        setWindows(prev => prev.filter((_, i) => i !== idx))
                        setEditorError(null)
                      }}
                    >
                      {t('card.peakRules.windows.remove')}
                    </button>
                  </div>
                ))
              )}

              <div className={css.previewMeta}>
                <span>{t('card.peakRules.windows.previewTitle')}</span>
                <span className={css.legendGroup}>
                  <span className={css.legendItem}>
                    <span className={css.legendSwatchPeak} />
                    {t('card.peakRules.windows.legendPeak')}
                  </span>
                  <span className={css.legendItem}>
                    <span className={css.legendSwatchOffPeak} />
                    {t('card.peakRules.windows.legendOffPeak')}
                  </span>
                </span>
              </div>
              <div className={css.miniBarTrackEditor} aria-hidden="true">
                {normalizedPreviewWindows.map((win, idx) => (
                  <div
                    key={idx}
                    className={css.miniBarPeak}
                    style={{
                      left: `${String((win.startMinute / 1440) * 100)}%`,
                      width: `${String(((win.endMinute - win.startMinute) / 1440) * 100)}%`,
                    }}
                  />
                ))}
              </div>
              <div className={css.miniBarAxis} aria-hidden="true">
                <span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>24:00</span>
              </div>
            </div>

            {/* 4. Weekdays & off-days */}
            <div className={css.section}>
              <div className={css.sectionHead}>
                <span className={css.titleWithHint}>
                  <span className={css.sectionTitle}>{t('card.peakRules.days.section')}</span>
                  <HelpBadge label={t('card.peakRules.days.hint')} ariaLabel={t('card.hintBadgeAria')} />
                </span>
                <div className={css.chipRow}>
                  <button type="button" className={css.smallBtn} onClick={() => { setDaysOfWeek([1, 2, 3, 4, 5]) }}>
                    {t('card.peakRules.days.workdays')}
                  </button>
                  <button type="button" className={css.smallBtn} onClick={() => { setDaysOfWeek([1, 2, 3, 4, 5, 6, 7]) }}>
                    {t('card.peakRules.days.everyday')}
                  </button>
                </div>
              </div>
              <div className={css.chipRow}>
                {[1, 2, 3, 4, 5, 6, 7].map(day => {
                  const active = daysOfWeek.includes(day)
                  return (
                    <button
                      key={day}
                      type="button"
                      className={active ? `${css.dayBtn} ${css.dayBtnActive}` : css.dayBtn}
                      aria-pressed={active}
                      onClick={() => {
                        setDaysOfWeek(prev => prev.includes(day)
                          ? prev.filter(d => d !== day)
                          : [...prev, day].sort((a, b) => a - b))
                      }}
                    >
                      {t(WEEKDAY_KEYS[day - 1]!)}
                    </button>
                  )
                })}
              </div>
              <label className={css.checkRow}>
                <input
                  type="checkbox"
                  checked={inheritCalendar}
                  onChange={e => { setInheritCalendar(e.target.checked) }}
                />
                <span>{t('card.peakRules.days.inheritCalendar')}</span>
              </label>
              <div className={css.chipRow}>
                <OffDayPicker
                  selectedDays={offDays}
                  triggerLabel={t('card.peakRules.days.addOffDay')}
                  ariaLabel={t('card.peakRules.days.pickDateAria')}
                  todayLabel={t('card.peakRules.days.today')}
                  doneLabel={t('card.peakRules.time.done')}
                  t={t}
                  onToggleDay={day => {
                    setOffDays(prev => (
                      prev.includes(day)
                        ? prev.filter(item => item !== day)
                        : [...prev, day].sort()
                    ))
                  }}
                />
                {offDays.map(date => (
                  <span key={date} className={css.dateChip}>
                    {date}
                    <button
                      type="button"
                      className={css.dateChipRemove}
                      aria-label={t('card.peakRules.days.removeDateAria', { date })}
                      onClick={() => { setOffDays(prev => prev.filter(item => item !== date)) }}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            </div>

            {/* 5. Retreating Advanced: custom peak multiplier */}
            <div className={css.section}>
              {isFlatSelectedModel && multiplierText.trim() === '' && !advancedOpen ? (
                <div className={css.flatHintBar} data-flat-model-hint="true">
                  <span>{t('card.peakRules.advanced.flatModelHint')}</span>
                  <button type="button" className={css.linkBtn} onClick={() => { setAdvancedOpen(true) }}>
                    {t('card.peakRules.advanced.flatModelAction')}
                  </button>
                </div>
              ) : null}
              <div className={css.advancedToggleRow}>
                <button
                  type="button"
                  className={css.advancedToggle}
                  aria-expanded={advancedOpen}
                  data-peak-rules-advanced-toggle
                  onClick={() => { setAdvancedOpen(prev => !prev) }}
                >
                  <span>{advancedOpen ? '▾' : '▸'}</span>
                  <span>{t('card.peakRules.advanced.title')}</span>
                  <span className={multiplierText.trim() !== '' ? css.peakBadge : css.mutedBadge}>
                    {multiplierText.trim() !== ''
                      ? t('card.peakRules.advanced.customTag', { mult: multiplierText.trim() })
                      : t('card.peakRules.advanced.defaultTag')}
                  </span>
                </button>
                <HelpBadge label={t('card.peakRules.advanced.hint')} ariaLabel={t('card.hintBadgeAria')} />
              </div>
              {advancedOpen ? (
                <div className={css.advancedBox} data-peak-rules-advanced-box="true">
                  <button
                    type="button"
                    className={multiplierText.trim() === '' ? `${css.smallBtn} ${css.smallBtnActive}` : css.smallBtn}
                    onClick={() => { setMultiplierText(''); setEditorError(null) }}
                  >
                    {t('card.peakRules.advanced.inheritOfficial')}
                  </button>
                  {PEAK_RULE_MULTIPLIER_PRESETS.map(preset => {
                    const text = formatCostMultiplier(preset)
                    const active = multiplierText.trim() === text
                    return (
                      <button
                        key={preset}
                        type="button"
                        className={active ? `${css.smallBtn} ${css.smallBtnActive}` : css.smallBtn}
                        onClick={() => { setMultiplierText(text); setEditorError(null) }}
                      >
                        {`${text}×`}
                      </button>
                    )
                  })}
                  <input
                    type="text"
                    inputMode="decimal"
                    className={css.multInput}
                    placeholder={t('card.peakRules.advanced.placeholder')}
                    value={multiplierText}
                    onChange={e => { setMultiplierText(e.target.value); setEditorError(null) }}
                  />
                </div>
              ) : null}
            </div>

            {editorError !== null ? (
              <p className={css.errorText} role="alert">{editorError}</p>
            ) : null}
          </form>
        )}
      </div>

      {saveFailed && mode === 'list' ? (
        <p className={css.errorText} role="alert">{t('card.peakRules.saveFailed')}</p>
      ) : null}

      <div className={css.footer}>
        {mode === 'list' ? (
          <>
            {draftRules.length > 0 ? (
              <button
                type="button"
                className={css.smallBtn}
                disabled={locked || saving}
                onClick={() => { setDraftRules([]); setSaveFailed(false) }}
              >
                {t('card.peakRules.action.clearAll')}
              </button>
            ) : <span />}
            <div className={css.footerActions}>
              <button
                type="button"
                className={css.cancelBtn}
                disabled={saving}
                onClick={() => { dialogRef.current?.close() }}
              >
                {t('card.peakRules.action.cancel')}
              </button>
              <button
                type="button"
                className={css.saveBtn}
                disabled={locked || saving || !dirty}
                data-peak-rules-save
                onClick={() => { void handleSaveDialog() }}
              >
                {saving ? t('card.peakRules.action.saving') : t('card.peakRules.action.save')}
              </button>
            </div>
          </>
        ) : (
          <div className={css.footerActions}>
            <button
              type="button"
              className={css.cancelBtn}
              onClick={() => { setMode('list') }}
            >
              {t('card.peakRules.action.cancel')}
            </button>
            <button
              type="button"
              className={css.saveBtn}
              disabled={locked || saving || conflictingRule !== undefined}
              data-peak-rules-apply
              onClick={() => { applyEditorSubmit() }}
            >
              {t('card.peakRules.action.apply')}
            </button>
          </div>
        )}
      </div>
    </dialog>
  )
}
