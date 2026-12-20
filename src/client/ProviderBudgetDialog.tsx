/**
 * Secondary management dialog for per-provider spending budgets opened from
 * the `TokenUsageCard` settings form.
 *
 * Persists immediately on Save via the shared budget write queue while
 * enforcing same-period, same-currency bounds against the global limits.
 *
 * @module token-usage/client/ProviderBudgetDialog
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import {
  BUDGET_WARN_RATIO_DEFAULT,
  BUDGET_WARN_RATIO_MAX,
  BUDGET_WARN_RATIO_MIN,
  type BudgetConfig,
  type BudgetPeriodKind,
  type DisplayCurrency,
  type ProviderBudgetConfig,
} from '../wire.ts'
import { localizedProviderLabel } from './format.ts'
import { MenuSelect } from './MenuSelect.tsx'
import { fetchStats } from './stats-client.ts'
import shared from './PricingDialog.module.css'
import css from './ProviderBudgetDialog.module.css'

export interface ProviderBudgetDialogProps {
  /** Active display currency (`CNY` or `USD`). */
  currency: DisplayCurrency
  /** Effective global limits for same-period bound validation. */
  globalLimits: Pick<BudgetConfig, 'daily' | 'monthly' | 'warnRatio' | 'hardBlock'>
  /** Currently effective per-provider budgets. */
  providerBudgets: Readonly<Record<string, ProviderBudgetConfig>>
  /** Providers currently excluded from billing (shown with an informational badge). */
  excludedCostProviders: readonly string[]
  /** Whether edits are locked (read-only host document or active migration). */
  locked: boolean
  /** Whether the settings document is read-only (shows notice and hides save). */
  readOnly?: boolean
  /** Whether the parent card has an unsaved `pricingRegion` draft change. */
  regionDraftPending?: boolean
  /** Commit the full per-provider budget map immediately (legacy callback). */
  onSave?: (nextProviders: Readonly<Record<string, ProviderBudgetConfig>>) => Promise<boolean>
  /** Commit the complete spending budget (global + per-provider) immediately. */
  onSaveBudget?: (nextBudget: BudgetConfig | undefined) => Promise<boolean>
  /** Called once the native `<dialog>` closes. */
  onClose: () => void
  /** Localized translator for the `token-usage` namespace. */
  t: TranslateNS<'token-usage'>
}

type PolicyMode = 'follow' | 'block' | 'warn'

interface RowDraft {
  dailyText: string
  monthlyText: string
  policy: PolicyMode
  clearedOther: boolean
}

interface LedgerProvidersState {
  status: 'loading' | 'loaded' | 'failed'
  keys: readonly string[]
  names: Readonly<Record<string, string>>
  activeProviders: readonly string[] | undefined
}

function currencyKeyOf(currency: DisplayCurrency): 'cny' | 'usd' {
  return currency === 'USD' ? 'usd' : 'cny'
}

function currencySymbolOf(currency: DisplayCurrency): string {
  return currency === 'USD' ? '$' : '￥'
}

function isPositiveAmount(amount: number | undefined): amount is number {
  return typeof amount === 'number' && Number.isFinite(amount) && amount > 0
}

function formatLimitText(amount: number | undefined): string {
  return isPositiveAmount(amount) ? String(amount) : ''
}

function formatPeriodSummary(
  daily: number | undefined,
  monthly: number | undefined,
  symbol: string,
  t: TranslateNS<'token-usage'>,
): string {
  const parts: string[] = []
  if (isPositiveAmount(daily)) {
    parts.push(t('card.budget.summaryDaily', { limit: `${symbol}${String(daily)}` }))
  }
  if (isPositiveAmount(monthly)) {
    parts.push(t('card.budget.summaryMonthly', { limit: `${symbol}${String(monthly)}` }))
  }
  return parts.join(' · ')
}

function formatWarnPctText(ratio: number | undefined): string {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return ''
  if (ratio < BUDGET_WARN_RATIO_MIN || ratio > BUDGET_WARN_RATIO_MAX) return ''
  return String(Math.round(ratio * 100))
}

function parseWarnPctField(
  raw: string,
): { kind: 'empty' } | { kind: 'value'; ratio: number } | { kind: 'invalid' } {
  const trimmed = raw.trim()
  if (trimmed === '') return { kind: 'empty' }
  if (!/^\d+$/.test(trimmed)) return { kind: 'invalid' }
  const pct = Number(trimmed)
  const minPct = Math.round(BUDGET_WARN_RATIO_MIN * 100)
  const maxPct = Math.round(BUDGET_WARN_RATIO_MAX * 100)
  if (!Number.isSafeInteger(pct) || pct < minPct || pct > maxPct) return { kind: 'invalid' }
  return { kind: 'value', ratio: pct / 100 }
}

function policyOf(entry: ProviderBudgetConfig | undefined): PolicyMode {
  if (entry?.hardBlock === true) return 'block'
  if (entry?.hardBlock === false) return 'warn'
  return 'follow'
}

function parseLimitField(
  raw: string,
  globalCap: number | undefined,
): { kind: 'empty' } | { kind: 'value'; value: number } | { kind: 'invalidSyntax' } | { kind: 'exceedsGlobal'; limit: number } {
  const trimmed = raw.trim()
  if (trimmed === '') return { kind: 'empty' }
  const num = Number(trimmed)
  if (!Number.isFinite(num) || num < 0) return { kind: 'invalidSyntax' }
  if (num === 0) return { kind: 'empty' }
  if (globalCap !== undefined && num > globalCap) {
    return { kind: 'exceedsGlobal', limit: globalCap }
  }
  return { kind: 'value', value: num }
}

/**
 * Secondary `<dialog>` for configuring per-provider daily/monthly caps and
 * over-budget policy overrides (`follow` / `block` / `warn`).
 */
export function ProviderBudgetDialog({
  currency,
  globalLimits,
  providerBudgets,
  excludedCostProviders,
  locked,
  readOnly,
  regionDraftPending,
  onSave,
  onSaveBudget,
  onClose,
  t,
}: ProviderBudgetDialogProps): ReactNode {
  const effectiveLocked = locked || readOnly === true
  const dialogRef = useRef<HTMLDialogElement>(null)
  const backdropPress = useRef(false)
  const mounted = useRef(true)
  const savingRef = useRef(false)
  const opener = useRef<HTMLElement | null>(
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  )

  const currencyKey = currencyKeyOf(currency)
  const currencySymbol = currencySymbolOf(currency)
  const otherKey: 'cny' | 'usd' = currencyKey === 'usd' ? 'cny' : 'usd'
  const otherCurrencyLabel = otherKey === 'usd' ? 'USD' : 'CNY'
  const otherCurrencySymbol = otherKey === 'usd' ? '$' : '￥'
  const warnPctDefault = Math.round(BUDGET_WARN_RATIO_DEFAULT * 100)
  const warnPctMin = Math.round(BUDGET_WARN_RATIO_MIN * 100)
  const warnPctMax = Math.round(BUDGET_WARN_RATIO_MAX * 100)

  const [globalDailyText, setGlobalDailyText] = useState(() => formatLimitText(globalLimits.daily?.[currencyKey]))
  const [globalMonthlyText, setGlobalMonthlyText] = useState(() => formatLimitText(globalLimits.monthly?.[currencyKey]))
  const [globalWarnPctText, setGlobalWarnPctText] = useState(() => formatWarnPctText(globalLimits.warnRatio))
  const [globalHardBlock, setGlobalHardBlock] = useState(() => globalLimits.hardBlock === true)
  const [globalClearedOther, setGlobalClearedOther] = useState(false)

  const globalDailyParsed = useMemo(() => parseLimitField(globalDailyText, undefined), [globalDailyText])
  const globalMonthlyParsed = useMemo(() => parseLimitField(globalMonthlyText, undefined), [globalMonthlyText])
  const globalWarnParsed = useMemo(() => parseWarnPctField(globalWarnPctText), [globalWarnPctText])

  const globalDailyCap = globalDailyParsed.kind === 'value' ? globalDailyParsed.value : undefined
  const globalMonthlyCap = globalMonthlyParsed.kind === 'value' ? globalMonthlyParsed.value : undefined
  const globalInvalid = globalDailyParsed.kind === 'invalidSyntax'
    || globalMonthlyParsed.kind === 'invalidSyntax'
    || globalWarnParsed.kind === 'invalid'
  const globalOtherSummary = globalClearedOther
    ? ''
    : formatPeriodSummary(globalLimits.daily?.[otherKey], globalLimits.monthly?.[otherKey], otherCurrencySymbol, t)
  const hasGlobalOther = globalOtherSummary !== ''
  const hasGlobalLimits = globalDailyParsed.kind === 'value'
    || globalMonthlyParsed.kind === 'value'
    || hasGlobalOther
  const hasGlobalValue = globalDailyText.trim() !== ''
    || globalMonthlyText.trim() !== ''
    || globalWarnPctText.trim() !== ''
    || globalHardBlock
    || hasGlobalOther

  const excludedSet = useMemo(() => new Set(excludedCostProviders), [excludedCostProviders])

  const [ledger, setLedger] = useState<LedgerProvidersState>({
    status: 'loading',
    keys: [],
    names: {},
    activeProviders: undefined,
  })
  const [query, setQuery] = useState('')
  const [removedRetired, setRemovedRetired] = useState<readonly string[]>([])
  const [retiredExpanded, setRetiredExpanded] = useState(false)
  const [retiredOverrides, setRetiredOverrides] = useState<Record<string, ProviderBudgetConfig>>({})
  const [drafts, setDrafts] = useState<Record<string, RowDraft>>(() => {
    const initial: Record<string, RowDraft> = {}
    for (const [key, entry] of Object.entries(providerBudgets)) {
      initial[key] = {
        dailyText: formatLimitText(entry.daily?.[currencyKey]),
        monthlyText: formatLimitText(entry.monthly?.[currencyKey]),
        policy: policyOf(entry),
        clearedOther: false,
      }
    }
    return initial
  })
  const [saving, setSaving] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)

  useEffect(() => {
    mounted.current = true
    const dialog = dialogRef.current
    if (dialog !== null && !dialog.open) dialog.showModal()
    return () => {
      mounted.current = false
      if (opener.current?.isConnected) opener.current.focus()
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void (async () => {
      try {
        const payload = await fetchStats({ intent: 'providers' }, { signal: controller.signal })
        if (controller.signal.aborted) return
        const keys: string[] = []
        for (const row of payload.byProvider) {
          if (row.provider !== '' && !keys.includes(row.provider)) keys.push(row.provider)
        }
        const names: Record<string, string> = payload.providerNames !== undefined
          ? { ...payload.providerNames }
          : {}
        for (const key of Object.keys(names)) {
          if (key !== '' && !keys.includes(key)) keys.push(key)
        }
        setLedger({
          status: 'loaded',
          keys,
          names,
          activeProviders: payload.activeProviders,
        })
      } catch {
        if (!controller.signal.aborted) {
          setLedger({ status: 'failed', keys: [], names: {}, activeProviders: undefined })
        }
      }
    })()
    return () => { controller.abort() }
  }, [])

  const { activeKeys, retiredKeys } = useMemo(() => {
    if (ledger.activeProviders !== undefined) {
      const activeSet = new Set(ledger.activeProviders)
      // Keep configured active providers at the top, followed by remaining active providers.
      const configuredActive: string[] = []
      const unconfiguredActive: string[] = []
      for (const key of ledger.activeProviders) {
        if (key === '') continue
        if (Object.hasOwn(providerBudgets, key)) configuredActive.push(key)
        else unconfiguredActive.push(key)
      }
      const retired: string[] = []
      for (const key of Object.keys(providerBudgets)) {
        if (key !== '' && !activeSet.has(key)) retired.push(key)
      }
      return {
        activeKeys: [...configuredActive, ...unconfiguredActive],
        retiredKeys: retired,
      }
    }
    const keys: string[] = []
    const push = (key: string): void => {
      if (key !== '' && !keys.includes(key)) keys.push(key)
    }
    for (const key of Object.keys(providerBudgets)) push(key)
    for (const key of ledger.keys) push(key)
    return { activeKeys: keys, retiredKeys: [] as string[] }
  }, [providerBudgets, ledger.activeProviders, ledger.keys])

  const removedRetiredSet = useMemo(() => new Set(removedRetired), [removedRetired])

  const normalizedQuery = query.trim().toLowerCase()
  const visibleKeys = useMemo(() => {
    if (normalizedQuery === '') return activeKeys
    return activeKeys.filter(key => {
      const displayName = localizedProviderLabel(key, ledger.names[key], t).toLowerCase()
      return displayName.includes(normalizedQuery) || key.toLowerCase().includes(normalizedQuery)
    })
  }, [normalizedQuery, activeKeys, ledger.names, t])

  const rowDraftOf = (key: string): RowDraft => {
    const existing = drafts[key]
    if (existing !== undefined) return existing
    const entry = providerBudgets[key]
    return {
      dailyText: formatLimitText(entry?.daily?.[currencyKey]),
      monthlyText: formatLimitText(entry?.monthly?.[currencyKey]),
      policy: policyOf(entry),
      clearedOther: false,
    }
  }

  const otherSummaryOf = (entry: ProviderBudgetConfig | undefined, clearedOther: boolean): string => {
    if (clearedOther) return ''
    return formatPeriodSummary(entry?.daily?.[otherKey], entry?.monthly?.[otherKey], otherCurrencySymbol, t)
  }

  const effectiveRetiredEntry = (key: string): ProviderBudgetConfig | undefined =>
    retiredOverrides[key] ?? providerBudgets[key]

  const updateRow = (key: string, patch: Partial<RowDraft>): void => {
    if (effectiveLocked || savingRef.current) return
    setDrafts(prev => ({
      ...prev,
      [key]: { ...rowDraftOf(key), ...patch },
    }))
    setSaveFailed(false)
  }

  const clearRow = (key: string): void => {
    updateRow(key, { dailyText: '', monthlyText: '', policy: 'follow', clearedOther: true })
  }

  const toggleRetiredRemoval = (key: string): void => {
    if (effectiveLocked || savingRef.current) return
    setRemovedRetired(prev => (prev.includes(key) ? prev.filter(item => item !== key) : [...prev, key]))
    setSaveFailed(false)
  }

  const rowValidations = useMemo(() => {
    const map = new Map<string, {
      dailyError: string | undefined
      monthlyError: string | undefined
    }>()
    const conflictKeys: string[] = []
    const retiredConflictKeys: string[] = []
    let anyInvalid = false
    for (const key of activeKeys) {
      const row = rowDraftOf(key)
      const d = parseLimitField(row.dailyText, globalDailyCap)
      const m = parseLimitField(row.monthlyText, globalMonthlyCap)
      let dailyError: string | undefined
      let hasExceeds = false
      if (d.kind === 'invalidSyntax') {
        dailyError = t('card.providerBudgets.invalidNumber')
      } else if (d.kind === 'exceedsGlobal') {
        hasExceeds = true
        dailyError = t('card.providerBudgets.exceedsGlobalDaily', {
          limit: `${currencySymbol}${String(d.limit)}`,
        })
      }
      let monthlyError: string | undefined
      if (m.kind === 'invalidSyntax') {
        monthlyError = t('card.providerBudgets.invalidNumber')
      } else if (m.kind === 'exceedsGlobal') {
        hasExceeds = true
        monthlyError = t('card.providerBudgets.exceedsGlobalMonthly', {
          limit: `${currencySymbol}${String(m.limit)}`,
        })
      }
      if (dailyError !== undefined || monthlyError !== undefined) anyInvalid = true
      if (hasExceeds) conflictKeys.push(key)
      map.set(key, { dailyError, monthlyError })
    }
    for (const key of retiredKeys) {
      if (removedRetiredSet.has(key)) continue
      const entry = retiredOverrides[key] ?? providerBudgets[key]
      const d = parseLimitField(formatLimitText(entry?.daily?.[currencyKey]), globalDailyCap)
      const m = parseLimitField(formatLimitText(entry?.monthly?.[currencyKey]), globalMonthlyCap)
      const dailyError = d.kind === 'exceedsGlobal'
        ? t('card.providerBudgets.exceedsGlobalDaily', { limit: `${currencySymbol}${String(d.limit)}` })
        : undefined
      const monthlyError = m.kind === 'exceedsGlobal'
        ? t('card.providerBudgets.exceedsGlobalMonthly', { limit: `${currencySymbol}${String(m.limit)}` })
        : undefined
      if (dailyError !== undefined || monthlyError !== undefined) {
        anyInvalid = true
        conflictKeys.push(key)
        retiredConflictKeys.push(key)
      }
      map.set(key, { dailyError, monthlyError })
    }
    return { map, anyInvalid, conflictKeys, retiredConflictKeys }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKeys, retiredKeys, removedRetiredSet, retiredOverrides, drafts, providerBudgets, globalDailyCap, globalMonthlyCap, currencyKey, currencySymbol, t])

  // Auto-expand retired section whenever any non-removed historical config exceeds global caps.
  useEffect(() => {
    if (rowValidations.retiredConflictKeys.length > 0) {
      setRetiredExpanded(true)
    }
  }, [rowValidations.retiredConflictKeys.length])

  const clampProvidersToGlobal = (): void => {
    if (effectiveLocked || savingRef.current) return
    if (globalDailyCap === undefined && globalMonthlyCap === undefined) return
    const nextDraftPatches: Record<string, RowDraft> = {}
    for (const key of activeKeys) {
      const row = rowDraftOf(key)
      const d = parseLimitField(row.dailyText, globalDailyCap)
      const m = parseLimitField(row.monthlyText, globalMonthlyCap)
      if (d.kind === 'exceedsGlobal' || m.kind === 'exceedsGlobal') {
        nextDraftPatches[key] = {
          ...row,
          dailyText: d.kind === 'exceedsGlobal' ? String(d.limit) : row.dailyText,
          monthlyText: m.kind === 'exceedsGlobal' ? String(m.limit) : row.monthlyText,
        }
      }
    }
    if (Object.keys(nextDraftPatches).length > 0) {
      setDrafts(prev => ({ ...prev, ...nextDraftPatches }))
    }
    const nextRetiredPatches: Record<string, ProviderBudgetConfig> = {}
    for (const key of retiredKeys) {
      if (removedRetiredSet.has(key)) continue
      const entry = retiredOverrides[key] ?? providerBudgets[key]
      if (entry === undefined) continue
      const d = parseLimitField(formatLimitText(entry.daily?.[currencyKey]), globalDailyCap)
      const m = parseLimitField(formatLimitText(entry.monthly?.[currencyKey]), globalMonthlyCap)
      if (d.kind === 'exceedsGlobal' || m.kind === 'exceedsGlobal') {
        nextRetiredPatches[key] = {
          ...entry,
          ...(d.kind === 'exceedsGlobal' && entry.daily !== undefined
            ? { daily: { ...entry.daily, [currencyKey]: d.limit } }
            : {}),
          ...(m.kind === 'exceedsGlobal' && entry.monthly !== undefined
            ? { monthly: { ...entry.monthly, [currencyKey]: m.limit } }
            : {}),
        }
      }
    }
    if (Object.keys(nextRetiredPatches).length > 0) {
      setRetiredOverrides(prev => ({ ...prev, ...nextRetiredPatches }))
    }
    setSaveFailed(false)
  }

  const buildNextProviders = (): Record<string, ProviderBudgetConfig> => {
    const out: Record<string, ProviderBudgetConfig> = {}
    for (const key of activeKeys) {
      const prev = providerBudgets[key]
      const row = rowDraftOf(key)
      const d = parseLimitField(row.dailyText, globalDailyCap)
      const m = parseLimitField(row.monthlyText, globalMonthlyCap)

      const nextDaily: { cny?: number; usd?: number } = {}
      if (!row.clearedOther && isPositiveAmount(prev?.daily?.[otherKey])) {
        nextDaily[otherKey] = prev.daily[otherKey]
      }
      if (d.kind === 'value') nextDaily[currencyKey] = d.value

      const nextMonthly: { cny?: number; usd?: number } = {}
      if (!row.clearedOther && isPositiveAmount(prev?.monthly?.[otherKey])) {
        nextMonthly[otherKey] = prev.monthly[otherKey]
      }
      if (m.kind === 'value') nextMonthly[currencyKey] = m.value

      const hasDaily = nextDaily.cny !== undefined || nextDaily.usd !== undefined
      const hasMonthly = nextMonthly.cny !== undefined || nextMonthly.usd !== undefined
      if (!hasDaily && !hasMonthly) continue

      const entry: ProviderBudgetConfig = {}
      if (hasDaily) entry.daily = nextDaily
      if (hasMonthly) entry.monthly = nextMonthly
      if (typeof prev?.warnRatio === 'number' && Number.isFinite(prev.warnRatio)) {
        entry.warnRatio = prev.warnRatio
      }
      if (row.policy === 'block') entry.hardBlock = true
      else if (row.policy === 'warn') entry.hardBlock = false
      out[key] = entry
    }
    for (const key of retiredKeys) {
      if (removedRetiredSet.has(key)) continue
      const prev = effectiveRetiredEntry(key)
      if (prev !== undefined) out[key] = prev
    }
    return out
  }

  const buildNextBudget = (): BudgetConfig | undefined => {
    const next: BudgetConfig = {}

    const nextDaily: { cny?: number; usd?: number } = {}
    if (!globalClearedOther && isPositiveAmount(globalLimits.daily?.[otherKey])) {
      nextDaily[otherKey] = globalLimits.daily[otherKey]
    }
    if (globalDailyParsed.kind === 'value') nextDaily[currencyKey] = globalDailyParsed.value
    if (nextDaily.cny !== undefined || nextDaily.usd !== undefined) next.daily = nextDaily

    const nextMonthly: { cny?: number; usd?: number } = {}
    if (!globalClearedOther && isPositiveAmount(globalLimits.monthly?.[otherKey])) {
      nextMonthly[otherKey] = globalLimits.monthly[otherKey]
    }
    if (globalMonthlyParsed.kind === 'value') nextMonthly[currencyKey] = globalMonthlyParsed.value
    if (nextMonthly.cny !== undefined || nextMonthly.usd !== undefined) next.monthly = nextMonthly

    if (globalWarnParsed.kind === 'value') {
      next.warnRatio = globalWarnParsed.ratio
    }
    if (globalHardBlock) {
      next.hardBlock = true
    }

    const nextProviders = buildNextProviders()
    if (Object.keys(nextProviders).length > 0) {
      next.providers = nextProviders
    }

    return next.daily !== undefined
      || next.monthly !== undefined
      || next.warnRatio !== undefined
      || next.hardBlock !== undefined
      || next.providers !== undefined
      ? next
      : undefined
  }

  const handleSave = async (): Promise<void> => {
    if (effectiveLocked || globalInvalid || savingRef.current) return
    if (rowValidations.retiredConflictKeys.length > 0) {
      setRetiredExpanded(true)
      return
    }
    if (rowValidations.anyInvalid) return
    savingRef.current = true
    setSaving(true)
    setSaveFailed(false)
    try {
      const ok = onSaveBudget !== undefined
        ? await onSaveBudget(buildNextBudget())
        : onSave !== undefined
          ? await onSave(buildNextProviders())
          : false
      if (!mounted.current) return
      if (ok) {
        savingRef.current = false
        setSaving(false)
        dialogRef.current?.close()
        return
      }
      setSaveFailed(true)
    } catch {
      if (mounted.current) setSaveFailed(true)
    } finally {
      savingRef.current = false
      if (mounted.current) setSaving(false)
    }
  }

  const closeDialog = (): void => {
    if (savingRef.current) return
    dialogRef.current?.close()
  }

  const clearGlobal = (): void => {
    if (effectiveLocked || savingRef.current) return
    setGlobalDailyText('')
    setGlobalMonthlyText('')
    setGlobalWarnPctText('')
    setGlobalHardBlock(false)
    setGlobalClearedOther(true)
    setSaveFailed(false)
  }

  const periodLabel = (period: BudgetPeriodKind): string =>
    t(period === 'daily' ? 'card.providerBudgets.dailyLabel' : 'card.providerBudgets.monthlyLabel', {
      symbol: currencySymbol,
    })

  const configuredKeys = useMemo(() => {
    const out: string[] = []
    for (const key of activeKeys) {
      const row = rowDraftOf(key)
      const d = parseLimitField(row.dailyText, undefined)
      const m = parseLimitField(row.monthlyText, undefined)
      const hasOther = otherSummaryOf(providerBudgets[key], row.clearedOther) !== ''
      if (d.kind === 'value' || m.kind === 'value' || hasOther) out.push(key)
    }
    for (const key of retiredKeys) {
      if (!removedRetiredSet.has(key)) out.push(key)
    }
    return out
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKeys, retiredKeys, removedRetiredSet, drafts, providerBudgets, otherKey, otherCurrencySymbol, t])

  const formatRetiredSummary = (entry: ProviderBudgetConfig | undefined): string => {
    if (entry === undefined) return ''
    const parts: string[] = []
    const currentSummary = formatPeriodSummary(entry.daily?.[currencyKey], entry.monthly?.[currencyKey], currencySymbol, t)
    const otherSummary = formatPeriodSummary(entry.daily?.[otherKey], entry.monthly?.[otherKey], otherCurrencySymbol, t)
    if (currentSummary !== '') parts.push(currentSummary)
    if (otherSummary !== '') parts.push(otherSummary)
    if (entry.hardBlock === true) parts.push(t('card.providerBudgets.policyBlock'))
    else if (entry.hardBlock === false) parts.push(t('card.providerBudgets.policyWarnOnly'))
    return parts.join(' · ')
  }

  return (
    <dialog
      ref={dialogRef}
      className={`${shared.dialog} ${css.dialog}`}
      aria-label={t('card.providerBudgets.dialogTitle')}
      data-provider-budget-dialog="true"
      onClose={event => { if (event.target === dialogRef.current) onClose() }}
      onCancel={event => { if (event.target === dialogRef.current && savingRef.current) event.preventDefault() }}
      onMouseDown={event => { backdropPress.current = event.target === dialogRef.current }}
      onClick={event => {
        if (event.target === dialogRef.current && backdropPress.current && !savingRef.current) {
          dialogRef.current?.close()
        }
      }}
      onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
    >
      <div className={css.shell}>
        <div className={css.header}>
          <div className={css.headerText}>
            <h2 className={css.title}>{t('card.providerBudgets.dialogTitle')}</h2>
            <p className={css.intro}>{t('card.providerBudgets.dialogHint')}</p>
          </div>
          <button
            type="button"
            className={css.closeBtn}
            aria-label={t('card.excludedProviders.close')}
            onClick={closeDialog}
            disabled={saving}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M4 4l8 8M12 4l-8 8"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>

        <div className={css.toolbar}>
          {readOnly === true && (
            <p className={css.readOnlyNote} role="status" data-provider-budget-readonly="true">
              {t('card.readOnly')}
            </p>
          )}
          {regionDraftPending === true && (
            <p className={css.infoNote} role="status" data-provider-budget-region-pending="true">
              {t('card.providerBudgets.regionDraftPending', { currency })}
            </p>
          )}
          <div
            className={`${css.globalCard} ${globalInvalid ? css.globalCardInvalid : ''}`}
            data-provider-budget-global-section
          >
            <div className={css.globalHead}>
              <div className={css.globalTitleRow}>
                <span className={css.sectionTitle}>{t('card.budget.globalSectionTitle')}</span>
                <span className={css.currencyTag}>{currency}</span>
                {hasGlobalOther && (
                  <span
                    className={css.excludedBadge}
                    title={t('card.providerBudgets.otherCurrencyHint', {
                      currency: otherCurrencyLabel,
                      summary: globalOtherSummary,
                    })}
                    data-budget-global-other-currency={otherCurrencyLabel}
                  >
                    {t('card.providerBudgets.otherCurrencyBadge', { currency: otherCurrencyLabel })}
                  </span>
                )}
              </div>
              {hasGlobalValue && (
                <button
                  type="button"
                  className={css.globalResetBtn}
                  title={hasGlobalOther
                    ? t('card.providerBudgets.clearBothTitle', { currency: otherCurrencyLabel })
                    : t('card.providerBudgets.clearRow')}
                  aria-label={hasGlobalOther
                    ? t('card.providerBudgets.clearBothTitle', { currency: otherCurrencyLabel })
                    : t('card.providerBudgets.clearRow')}
                  disabled={effectiveLocked || saving}
                  data-budget-global-clear
                  onClick={clearGlobal}
                >
                  {t('card.providerBudgets.clearRow')}
                </button>
              )}
            </div>

            <div className={css.globalGrid}>
              <label className={css.globalField}>
                <span className={css.globalFieldLabel}>{periodLabel('daily')}</span>
                <span className={css.inputWrap}>
                  <span className={css.inputPrefix} aria-hidden="true">{currencySymbol}</span>
                  <input
                    type="text"
                    inputMode="decimal"
                    className={`${css.input} ${globalDailyParsed.kind === 'invalidSyntax' ? css.inputInvalid : ''}`}
                    placeholder={t('card.budget.placeholder')}
                    value={globalDailyText}
                    disabled={effectiveLocked || saving}
                    data-budget-global-daily
                    onChange={event => { setGlobalDailyText(event.target.value); setSaveFailed(false) }}
                  />
                </span>
              </label>

              <label className={css.globalField}>
                <span className={css.globalFieldLabel}>{periodLabel('monthly')}</span>
                <span className={css.inputWrap}>
                  <span className={css.inputPrefix} aria-hidden="true">{currencySymbol}</span>
                  <input
                    type="text"
                    inputMode="decimal"
                    className={`${css.input} ${globalMonthlyParsed.kind === 'invalidSyntax' ? css.inputInvalid : ''}`}
                    placeholder={t('card.budget.placeholder')}
                    value={globalMonthlyText}
                    disabled={effectiveLocked || saving}
                    data-budget-global-monthly
                    onChange={event => { setGlobalMonthlyText(event.target.value); setSaveFailed(false) }}
                  />
                </span>
              </label>

              <label className={css.globalField}>
                <span className={css.globalFieldLabel}>{t('card.budget.warnLabel')}</span>
                <span className={css.inputWrap}>
                  <input
                    type="text"
                    inputMode="numeric"
                    className={`${css.input} ${css.inputWarn} ${globalWarnParsed.kind === 'invalid' ? css.inputInvalid : ''}`}
                    placeholder={String(warnPctDefault)}
                    value={globalWarnPctText}
                    disabled={effectiveLocked || saving}
                    data-budget-global-warn
                    onChange={event => { setGlobalWarnPctText(event.target.value); setSaveFailed(false) }}
                  />
                  <span className={css.inputSuffix} aria-hidden="true">%</span>
                </span>
              </label>

              <div className={css.globalField}>
                <label className={css.globalFieldLabel} htmlFor="budget-global-policy">
                  {t('card.providerBudgets.policyLabel')}
                </label>
                <div className={css.policyCell} data-budget-global-policy>
                  <MenuSelect
                    id="budget-global-policy"
                    value={globalHardBlock ? 'block' : 'warn'}
                    fullWidth
                    disabled={effectiveLocked || saving}
                    ariaLabel={t('card.providerBudgets.policyLabel')}
                    options={[
                      { value: 'warn', label: t('card.providerBudgets.policyWarnOnly') },
                      { value: 'block', label: t('card.providerBudgets.policyBlock') },
                    ]}
                    onChange={next => { setGlobalHardBlock(next === 'block'); setSaveFailed(false) }}
                  />
                </div>
              </div>
            </div>

            {globalInvalid && (
              <div className={css.rowErrors} role="alert">
                {(globalDailyParsed.kind === 'invalidSyntax' || globalMonthlyParsed.kind === 'invalidSyntax') && (
                  <span className={css.fieldError}>{t('card.budget.limitInvalid')}</span>
                )}
                {globalWarnParsed.kind === 'invalid' && (
                  <span className={css.fieldError}>
                    {t('card.budget.warnInvalid', { min: String(warnPctMin), max: String(warnPctMax) })}
                  </span>
                )}
              </div>
            )}
            {!globalInvalid && rowValidations.conflictKeys.length > 0 && (
              <div className={css.conflictBar} role="alert" data-budget-conflict-bar>
                <span className={css.conflictText}>
                  {t('card.providerBudgets.globalConflictSummary', { count: String(rowValidations.conflictKeys.length) })}
                  {rowValidations.retiredConflictKeys.length > 0
                    ? ` · ${t('card.providerBudgets.retiredConflictHint', { count: String(rowValidations.retiredConflictKeys.length) })}`
                    : ''}
                </span>
                <button
                  type="button"
                  className={css.clampBtn}
                  disabled={effectiveLocked || saving}
                  data-budget-clamp-providers
                  onClick={clampProvidersToGlobal}
                >
                  {t('card.providerBudgets.clampToGlobal')}
                </button>
              </div>
            )}
            {!globalInvalid && !hasGlobalLimits && (globalWarnParsed.kind === 'value' || globalHardBlock) && (
              <div className={css.rowErrors} data-budget-global-policy-hint>
                <span className={css.globalFieldLabel}>{t('card.budget.globalPolicyRequiresLimit')}</span>
              </div>
            )}
          </div>

          <div className={css.providerBar}>
            <span className={css.sectionTitle}>{t('card.budget.providerSectionTitle')}</span>
            <div className={css.searchWrap}>
              <svg className={css.searchIcon} width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <circle cx="7" cy="7" r="4.75" stroke="currentColor" strokeWidth="1.5" />
                <path d="M10.75 10.75L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
              <input
                type="text"
                className={css.searchInput}
                placeholder={t('card.excludedProviders.searchPlaceholder')}
                aria-label={t('card.excludedProviders.searchPlaceholder')}
                value={query}
                data-provider-budget-search
                onChange={event => { setQuery(event.target.value) }}
              />
              {query !== '' && (
                <button
                  type="button"
                  className={css.searchClear}
                  aria-label={t('card.providerBudgets.clearRow')}
                  onClick={() => { setQuery('') }}
                >
                  <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
                  </svg>
                </button>
              )}
            </div>
          </div>
        </div>

        {activeKeys.length > 0 && (
          <div className={css.listHeader} aria-hidden="true">
            <span>{t('board.providers')}</span>
            <span>{periodLabel('daily')}</span>
            <span>{periodLabel('monthly')}</span>
            <span>{t('card.providerBudgets.policyLabel')}</span>
            <span />
          </div>
        )}

        <div className={css.list}>
          {activeKeys.length === 0 ? (
            <div className={css.empty}>
              {ledger.status === 'loading'
                ? t('card.excludedProviders.loading')
                : t('card.providerBudgets.empty')}
            </div>
          ) : visibleKeys.length === 0 ? (
            <div className={css.empty}>
              {t('card.excludedProviders.noMatch')}
            </div>
          ) : visibleKeys.map((key) => {
            const row = rowDraftOf(key)
            const validation = rowValidations.map.get(key)
            const label = localizedProviderLabel(key, ledger.names[key], t)
            const isExcluded = excludedSet.has(key)
            const otherSummary = otherSummaryOf(providerBudgets[key], row.clearedOther)
            const hasOther = otherSummary !== ''
            const dailyParsed = parseLimitField(row.dailyText, undefined)
            const monthlyParsed = parseLimitField(row.monthlyText, undefined)
            const hasPositiveLimit = dailyParsed.kind === 'value' || monthlyParsed.kind === 'value' || hasOther
            const hasValue = hasPositiveLimit
            const canClear = row.dailyText.trim() !== '' || row.monthlyText.trim() !== '' || hasOther
            const policyDisabledHint = hasPositiveLimit ? undefined : t('card.providerBudgets.policyRequiresLimit')
            const clearLabel = hasOther
              ? t('card.providerBudgets.clearBothTitle', { currency: otherCurrencyLabel })
              : t('card.providerBudgets.clearRow')
            const hasError = validation?.dailyError !== undefined || validation?.monthlyError !== undefined
            const rowClass = [
              css.row,
              isExcluded ? css.rowExcluded : '',
              hasError ? css.rowInvalid : hasValue ? css.rowConfigured : '',
            ].filter(Boolean).join(' ')
            const showMeta = label !== key || isExcluded || hasOther
            return (
              <div key={key} className={rowClass} data-provider-budget-row={key}>
                <div className={css.rowIdentity}>
                  <div className={css.rowTitleLine}>
                    <span className={css.providerName} title={label}>{label}</span>
                  </div>
                  {showMeta && (
                    <div className={css.rowMetaLine}>
                      {label !== key && <span className={css.providerKey} title={key}>{key}</span>}
                      {isExcluded && (
                        <span className={css.excludedBadge} data-provider-budget-excluded={key}>
                          {t('card.providerBudgets.excludedBadge')}
                        </span>
                      )}
                      {hasOther && (
                        <span
                          className={css.excludedBadge}
                          title={t('card.providerBudgets.otherCurrencyHint', {
                            currency: otherCurrencyLabel,
                            summary: otherSummary,
                          })}
                          data-provider-budget-other-currency={key}
                        >
                          {t('card.providerBudgets.otherCurrencyBadge', { currency: otherCurrencyLabel })}
                        </span>
                      )}
                    </div>
                  )}
                </div>

                <span className={css.inputWrap}>
                  <span className={css.inputPrefix} aria-hidden="true">{currencySymbol}</span>
                  <input
                    type="text"
                    inputMode="decimal"
                    className={`${css.input} ${validation?.dailyError !== undefined ? css.inputInvalid : ''}`}
                    placeholder={t('card.budget.placeholder')}
                    aria-label={`${label} ${periodLabel('daily')}`}
                    value={row.dailyText}
                    disabled={effectiveLocked || saving}
                    data-provider-budget-daily={key}
                    onChange={event => updateRow(key, { dailyText: event.target.value })}
                  />
                </span>

                <span className={css.inputWrap}>
                  <span className={css.inputPrefix} aria-hidden="true">{currencySymbol}</span>
                  <input
                    type="text"
                    inputMode="decimal"
                    className={`${css.input} ${validation?.monthlyError !== undefined ? css.inputInvalid : ''}`}
                    placeholder={t('card.budget.placeholder')}
                    aria-label={`${label} ${periodLabel('monthly')}`}
                    value={row.monthlyText}
                    disabled={effectiveLocked || saving}
                    data-provider-budget-monthly={key}
                    onChange={event => updateRow(key, { monthlyText: event.target.value })}
                  />
                </span>

                <div
                  className={css.policyCell}
                  data-provider-budget-policy={key}
                  title={policyDisabledHint}
                >
                  <MenuSelect
                    id={`provider-budget-policy-${key}`}
                    value={hasPositiveLimit ? row.policy : 'follow'}
                    fullWidth
                    disabled={effectiveLocked || saving || !hasPositiveLimit}
                    ariaLabel={policyDisabledHint !== undefined
                      ? `${label} ${t('card.providerBudgets.policyLabel')} (${policyDisabledHint})`
                      : `${label} ${t('card.providerBudgets.policyLabel')}`}
                    options={[
                      { value: 'follow', label: t('card.providerBudgets.policyFollow') },
                      { value: 'block', label: t('card.providerBudgets.policyBlock') },
                      { value: 'warn', label: t('card.providerBudgets.policyWarnOnly') },
                    ]}
                    onChange={next => updateRow(key, { policy: next as PolicyMode })}
                  />
                </div>

                <div className={css.clearCell}>
                  {canClear && (
                    <button
                      type="button"
                      className={css.clearBtn}
                      title={clearLabel}
                      aria-label={`${clearLabel} ${label}`}
                      disabled={effectiveLocked || saving}
                      data-provider-budget-clear={key}
                      onClick={() => clearRow(key)}
                    >
                      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                        <path
                          d="M4.5 4.5l7 7M11.5 4.5l-7 7"
                          stroke="currentColor"
                          strokeWidth="1.5"
                          strokeLinecap="round"
                        />
                      </svg>
                    </button>
                  )}
                </div>

                {hasError && (
                  <div className={css.rowErrors}>
                    {validation?.dailyError !== undefined && (
                      <span className={css.fieldError}>{validation.dailyError}</span>
                    )}
                    {validation?.monthlyError !== undefined && (
                      <span className={css.fieldError}>{validation.monthlyError}</span>
                    )}
                  </div>
                )}
              </div>
            )
          })}

          {retiredKeys.length > 0 && (
            <div className={css.retiredSection} data-provider-budget-retired-section>
              <button
                type="button"
                className={css.retiredHeaderBtn}
                aria-expanded={retiredExpanded}
                data-provider-budget-retired-header
                onClick={() => { setRetiredExpanded(prev => !prev) }}
              >
                <svg
                  className={`${css.retiredChevron} ${retiredExpanded ? css.retiredChevronOpen : ''}`}
                  width="12"
                  height="12"
                  viewBox="0 0 16 16"
                  fill="none"
                  aria-hidden="true"
                >
                  <path d="M6 4l4 4-4 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <span className={css.retiredTitle}>
                  {t('card.providerBudgets.retiredToggle', { count: String(retiredKeys.length) })}
                </span>
                {rowValidations.retiredConflictKeys.length > 0 && (
                  <span className={css.retiredConflictBadge} data-provider-budget-retired-conflict-badge>
                    {t('card.providerBudgets.retiredConflictHint', { count: String(rowValidations.retiredConflictKeys.length) })}
                  </span>
                )}
              </button>
              {retiredExpanded && retiredKeys.map(key => {
                const entry = effectiveRetiredEntry(key)
                const label = localizedProviderLabel(key, ledger.names[key], t)
                const isRemoved = removedRetiredSet.has(key)
                const isExcluded = excludedSet.has(key)
                const validation = rowValidations.map.get(key)
                const hasError = !isRemoved && (validation?.dailyError !== undefined || validation?.monthlyError !== undefined)
                const summary = formatRetiredSummary(entry)
                const rowClass = [
                  css.retiredRow,
                  isExcluded ? css.retiredRowExcluded : '',
                  hasError ? css.retiredRowInvalid : '',
                  isRemoved ? css.retiredRowRemoved : '',
                ].filter(Boolean).join(' ')
                return (
                  <div key={key} className={rowClass} data-provider-budget-retired-row={key}>
                    <div className={css.retiredInfo}>
                      <div className={css.retiredMain}>
                        <span className={`${css.providerName} ${isRemoved ? css.retiredRemovedText : ''}`}>
                          {label}
                        </span>
                        {label !== key && <span className={css.providerKey}>{key}</span>}
                        {isExcluded && (
                          <span className={css.excludedBadge} data-provider-budget-excluded={key}>
                            {t('card.providerBudgets.excludedBadge')}
                          </span>
                        )}
                        {summary !== '' && (
                          <span className={`${css.retiredSummary} ${isRemoved ? css.retiredRemovedText : ''}`}>
                            {summary}
                          </span>
                        )}
                        {isRemoved && (
                          <span className={css.retiredSummary}>{t('card.providerBudgets.retiredRemoved')}</span>
                        )}
                      </div>
                      {hasError && (
                        <div className={css.rowErrors}>
                          {validation?.dailyError !== undefined && (
                            <span className={css.fieldError}>{validation.dailyError}</span>
                          )}
                          {validation?.monthlyError !== undefined && (
                            <span className={css.fieldError}>{validation.monthlyError}</span>
                          )}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      className={css.retiredActionBtn}
                      disabled={effectiveLocked || saving}
                      data-provider-budget-retired-toggle={key}
                      onClick={() => toggleRetiredRemoval(key)}
                    >
                      {isRemoved ? t('card.providerBudgets.undoRemove') : t('card.providerBudgets.removeRetired')}
                    </button>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        <div className={css.footer}>
          {saveFailed ? (
            <span className={css.saveError}>{t('card.excludedProviders.saveFailed')}</span>
          ) : (
            <span className={css.footerSummary}>
              {configuredKeys.length > 0
                ? t('card.providerBudgets.summaryConfigured', {
                  count: String(configuredKeys.length),
                  names: configuredKeys.slice(0, 3).map(k => localizedProviderLabel(k, ledger.names[k], t)).join(', ')
                    + (configuredKeys.length > 3 ? '…' : ''),
                })
                : t('card.providerBudgets.summaryNone')}
            </span>
          )}
          {effectiveLocked ? (
            <div className={css.actions}>
              <button
                type="button"
                className={css.cancelBtn}
                onClick={closeDialog}
              >
                {t('card.excludedProviders.close')}
              </button>
            </div>
          ) : (
            <div className={css.actions}>
              <button
                type="button"
                className={css.cancelBtn}
                onClick={closeDialog}
                disabled={saving}
              >
                {t('card.excludedProviders.cancel')}
              </button>
              <button
                type="button"
                className={css.saveBtn}
                disabled={saving || globalInvalid || rowValidations.anyInvalid}
                data-provider-budget-save
                onClick={() => { void handleSave() }}
              >
                {saving ? t('card.excludedProviders.saving') : t('card.excludedProviders.save')}
              </button>
            </div>
          )}
        </div>
      </div>
    </dialog>
  )
}
