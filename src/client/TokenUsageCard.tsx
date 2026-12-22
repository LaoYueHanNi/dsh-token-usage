/**
 * The token-usage card on the Plugins configuration tab: a collapsible row
 * whose header names the plugin over a one-line description of what its
 * settings govern, disclosing the data-directory control and the mirror
 * region pick (`domestic` gitee / `overseas` github) when open. The card owns
 * everything inside it — chrome, controls, and copy — per the keyed-slot
 * contract; the tab only dispatches it under the `token-usage` namespace key.
 *
 * Renders nothing while the namespace is unavailable: a deployment that did
 * not compose the host half shows no trace of the card. A region change takes
 * effect live (the host re-syncs the pricing mirror); a directory change the
 * guard refuses while conversations run shows the wait-for-them notice on the
 * failure line, and one that lands migrates the data across under a live
 * progress bar that locks the controls until it settles.
 *
 * @module token-usage/client/TokenUsageCard
 */

import type { ReactNode } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { IconChevronDownOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { CardActions, CardStore, ImageCompressionPreset } from './card-form.ts'
import {
  BUDGET_WARN_RATIO_DEFAULT,
  DEFAULT_GLM_AUTO_REDEEM_CONFIG,
  FULL_SYNC_PATH,
  GLM_AUTO_REDEEM_BEFORE_KEYS,
  PRICING_SYNC_PATH,
  QUOTA_CUSTOM_CONFIG_PATH,
  QUOTA_GLM_AUTO_REDEEM_PATH,
  REQUEST_POOL_LIMIT, REQUEST_POOL_LIMIT_MAX, REQUEST_POOL_LIMIT_MIN,
  type CustomQuotaConfigPayload,
  type FullSyncView,
  type GlmAutoRedeemBefore,
  type GlmAutoRedeemConfig,
  type GlmAutoRedeemConfigPayload,
  type PricingSyncResult,
} from '../wire.ts'
import { CustomQuotaDialog, formatCustomQuotaSummary } from './CustomQuotaDialog.tsx'
import { ExcludedProvidersDialog, formatProviderCostSummary } from './ExcludedProvidersDialog.tsx'
import { HoverHint } from './HoverHint.tsx'
import { MenuSelect } from './MenuSelect.tsx'
import { PeakRulesDialog, summarizePeakRules } from './PeakRulesDialog.tsx'
import { ProactiveAlertsDialog, summarizeAlerts } from './ProactiveAlertsDialog.tsx'
import { ProviderBudgetDialog } from './ProviderBudgetDialog.tsx'
import { pricingTableChanged } from './pricing-associations.ts'
import { clearGlobalQuotaCache } from './quota-overview.ts'
import css from './TokenUsageCard.module.css'

/** Public issues list. Viewing does not require a GitHub login; opening a new issue still does. */
const CONTEXT_HEALTH_ISSUE_URL = 'https://github.com/LaoYueHanNi/dsh-token-usage/issues'

function SettingHint({ label, ariaLabel }: { label: string; ariaLabel: string }): ReactNode {
  return (
    <HoverHint label={label} side="top" align="start" maxWidth={560}>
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

/** The view the Plugins page asks for under `plugins.bundle.config`. */
export interface PluginConfigViewProps {
  /** `summary` renders the one-liner; `page` renders the form. */
  readonly view?: 'summary' | 'page'
}

/** Props the renderer binds for the token-usage settings card. */
export type TokenUsageCardProps =
  PluginConfigViewProps
  & PropsLocale<'token-usage'>
  & InjectFace<TokenUsageCardFace>

/** The registration-side face this card's slot entry injects. */
export interface TokenUsageCardFace extends CardActions {
  hooks: {
    /** Card snapshot bound by the renderer as useTokenUsageCard. */
    tokenUsageCard: CardStore
  }
  /**
   * The shell's native directory picker (the workspace flows' chooser):
   * resolves the chosen absolute path, or null when the user dismisses the
   * dialog.
   */
  pickDirectory: () => Promise<string | null>
}

/**
 * Render the token-usage settings card.
 * @param props - locale copy, the card snapshot, and its form actions.
 * @returns the card, or nothing when the namespace is unavailable.
 */
export function TokenUsageCard(props: TokenUsageCardProps) {
  const [open, setOpen] = useState(props.view === 'page')
  const [picking, setPicking] = useState(false)
  const [providersDialogOpen, setProvidersDialogOpen] = useState(false)
  const [customQuotaDialogOpen, setCustomQuotaDialogOpen] = useState(false)
  const [customQuotaSummary, setCustomQuotaSummary] = useState<CustomQuotaConfigPayload | null>(null)
  const [glmAutoRedeem, setGlmAutoRedeem] = useState<GlmAutoRedeemConfigPayload | null>(null)
  const [glmAutoRedeemSaving, setGlmAutoRedeemSaving] = useState(false)
  const [glmAutoRedeemError, setGlmAutoRedeemError] = useState(false)
  const [peakRulesDialogOpen, setPeakRulesDialogOpen] = useState(false)
  const [providerBudgetDialogOpen, setProviderBudgetDialogOpen] = useState(false)
  const [alertsDialogOpen, setAlertsDialogOpen] = useState(false)
  const { t } = props
  const state = props.useTokenUsageCard(snapshot => snapshot)

  useEffect(() => {
    if (!open || !state.available) return
    let cancelled = false
    const loadSummary = async (): Promise<void> => {
      try {
        const response = await fetch(QUOTA_CUSTOM_CONFIG_PATH, {
          headers: { accept: 'application/json' },
          cache: 'no-store',
        })
        if (!response.ok) return
        const data = (await response.json()) as CustomQuotaConfigPayload
        if (!cancelled && (data.status === 'ok' || data.status === 'disabled')) {
          setCustomQuotaSummary(data)
        }
      } catch {
        // Ignore when quota sub-component route is absent in minimal/test environments.
      }
    }
    const loadGlmAutoRedeem = async (): Promise<void> => {
      try {
        const response = await fetch(QUOTA_GLM_AUTO_REDEEM_PATH, {
          headers: { accept: 'application/json' },
          cache: 'no-store',
        })
        if (!response.ok) return
        const data = (await response.json()) as GlmAutoRedeemConfigPayload
        if (!cancelled && (data.status === 'ok' || data.status === 'disabled')) {
          setGlmAutoRedeem(data)
        }
      } catch {
        // Ignore when quota sub-component route is absent in minimal/test environments.
      }
    }
    void loadSummary()
    void loadGlmAutoRedeem()
    return () => { cancelled = true }
  }, [open, state.available])

  const saveGlmAutoRedeem = useCallback(async (next: GlmAutoRedeemConfig): Promise<void> => {
    setGlmAutoRedeemSaving(true)
    setGlmAutoRedeemError(false)
    try {
      const response = await fetch(QUOTA_GLM_AUTO_REDEEM_PATH, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(next),
      })
      if (!response.ok) {
        setGlmAutoRedeemError(true)
        return
      }
      const data = (await response.json()) as GlmAutoRedeemConfigPayload
      if (data.status === 'ok' || data.status === 'disabled') {
        setGlmAutoRedeem(data)
        clearGlobalQuotaCache()
      } else {
        setGlmAutoRedeemError(true)
      }
    } catch {
      setGlmAutoRedeemError(true)
    } finally {
      setGlmAutoRedeemSaving(false)
    }
  }, [])

  // Discard unstaged changes when navigating away from the page.
  const discardRef = useRef(props.discard)
  discardRef.current = props.discard
  useEffect(() => () => { discardRef.current() }, [])

  // Track the last committed pricingRegion so an unsaved region switch draft
  // can surface a gentle notice inside the budget management dialog.
  const committedRegionRef = useRef<string>(state.fields.pricingRegion)
  if (state.available && !state.textDirty) {
    committedRegionRef.current = state.fields.pricingRegion
  }
  const regionDraftPending = state.available && state.textDirty && state.fields.pricingRegion !== committedRegionRef.current

  if (!state.available) return null
  if (props.view === 'summary') {
    return <span className={css.description}>{t('card.description')}</span>
  }
  const migrating = state.migration !== undefined
  const lockInput = !state.writable || migrating
  const lockHealthInput = !state.contextHealthWritable || migrating
  const contextHealthChecked = state.contextHealthDraft ?? state.contextHealthEnabled
  const activeCompactionChecked = state.activeCompactionDraft ?? state.activeCompactionEnabled
  const lockActiveCompaction = lockHealthInput || !contextHealthChecked
  const imageCompressionChecked = state.imageCompressionEnabledDraft ?? state.imageCompressionEnabled
  const imageCompressionPreset = state.imageCompressionPresetDraft ?? state.imageCompressionPreset
  const lockDiscard = !state.dirty || state.saving || migrating
  const lockSave = lockDiscard || state.requestPoolLimitInvalid || state.budget.invalid
  const budgetCurrency = state.budget.currency
  const budgetSymbol = budgetCurrency === 'USD' ? '$' : '￥'
  const budgetCurrencyKey = budgetCurrency === 'USD' ? 'usd' : 'cny'
  const warnPctDefault = Math.round(BUDGET_WARN_RATIO_DEFAULT * 100)

  /**
   * Open the shell's native folder dialog and stage the chosen path — the
   * same picker the workspace flows use, driven through the injected
   * workspace service. A dismissal leaves the staged draft exactly as it
   * was; the text input stays the fallback either way.
   */
  const browse = async (): Promise<void> => {
    if (picking || lockInput) return
    setPicking(true)
    try {
      const picked = await props.pickDirectory()
      if (picked !== null && picked !== '') props.editField('path', picked)
    } catch (_pickFailure) {
      // Leave the draft untouched; typing the path remains available.
    } finally {
      setPicking(false)
    }
  }

  // Manual full-sync state, polled from the host route while a scan runs.
  // The default `idle` matches the host's default; a card opening with a
  // terminal `done` / `failed` keeps it on screen until the next click.
  const [fullSync, setFullSync] = useState<FullSyncView>({ status: 'idle' })
  const fullSyncRunning = fullSync.status === 'running'

  /**
   * Fetch the current full-sync status from the host. A transport failure
   * keeps the previous view (a transient miss never blanks the bar).
   */
  const fetchFullSync = useCallback(async (): Promise<FullSyncView | null> => {
    try {
      const response = await fetch(FULL_SYNC_PATH, { headers: { accept: 'application/json' } })
      if (!response.ok) return null
      const body = (await response.json()) as FullSyncView
      // Trust nothing that does not match the typed shape — a host running an
      // older build may answer a different status set.
      if (body.status === 'idle') return { status: 'idle' }
      if (body.status === 'running' || body.status === 'done') {
        if (typeof body.processed === 'number' && typeof body.total === 'number'
            && typeof body.added === 'number' && typeof body.skipped === 'number') {
          return {
            status: body.status,
            processed: body.processed,
            total: body.total,
            added: body.added,
            skipped: body.skipped,
            removed: typeof body.removed === 'number' ? body.removed : 0,
            failedSessions: typeof body.failedSessions === 'number' ? body.failedSessions : 0,
            ...(typeof body.ignoredImported === 'number' && body.ignoredImported > 0
              ? { ignoredImported: body.ignoredImported } : {}),
            ...(typeof body.contextHealthScanned === 'number' && body.contextHealthScanned > 0
              ? { contextHealthScanned: body.contextHealthScanned } : {}),
          }
        }
        return null
      }
      if (body.status === 'failed' && typeof body.error === 'string') {
        return { status: 'failed', error: body.error }
      }
      return null
    } catch (_pollFailure) {
      return null
    }
  }, [])

  // Poll while a scan is in flight; the route answers 200 + status, and the
  // poll tears itself down the moment the status leaves `running`.
  useEffect(() => {
    if (!fullSyncRunning) return
    let cancelled = false
    const tick = async (): Promise<void> => {
      const next = await fetchFullSync()
      if (cancelled || next === null) return
      setFullSync(next)
    }
    void tick()
    const timer = setInterval(() => { void tick() }, 300)
    return () => { cancelled = true; clearInterval(timer) }
  }, [fullSyncRunning, fetchFullSync])

  /**
   * Kick off one full scan. The button shows the request as soon as the
   * POST returns 202; the polling effect above then drives the bar until
   * the host settles into `done` or `failed`. A 409 (already running) is
   * a no-op — the polling will already see the running state.
   */
  const startFullSync = useCallback(async (): Promise<void> => {
    try {
      const response = await fetch(FULL_SYNC_PATH, { method: 'POST' })
      if (response.status === 202) {
        setFullSync({ status: 'running', processed: 0, total: 0, added: 0, skipped: 0, removed: 0, failedSessions: 0 })
        return
      }
      if (response.status === 409) {
        // A scan is already running on the host; the next poll will pick it
        // up. The button is disabled while running, so this branch only
        // fires on a race the host already accepted.
        const next = await fetchFullSync()
        if (next !== null) setFullSync(next)
      }
    } catch (_triggerFailure) {
      // The next open of the section re-tries; a transient POST failure
      // does not need its own error line.
    }
  }, [fetchFullSync])

  return (
    <li className={open ? `${css.card} ${css.cardOpen}` : css.card}>
      <button
        type="button"
        className={css.header}
        aria-expanded={open}
        aria-label={`${t(open ? 'card.collapse' : 'card.expand')}: ${t('card.title')}`}
        onClick={() => { setOpen(!open) }}
      >
        <span className={css.headText}>
          <span className={css.name}>{t('card.title')}</span>
          <span className={css.description}>{t('card.description')}</span>
        </span>
        {state.dirty ? <span className={css.pending}>{t('card.unsaved')}</span> : null}
        <IconChevronDownOutlineMedium className={open ? `${css.chevron} ${css.chevronOpen}` : css.chevron} />
      </button>
      {open
        ? (
          <div className={css.body}>
            {!state.writable ? <p className={css.note} role="status">{t('card.readOnly')}</p> : null}
            <div className={css.field}>
              <div className={css.labelRow}>
                <label className={css.fieldLabel} htmlFor="token-usage-card-path">{t('card.pathLabel')}</label>
                <SettingHint label={t('card.pathHint')} ariaLabel={t('card.hintBadgeAria')} />
              </div>
              <span className={css.inputRow}>
                <input
                  id="token-usage-card-path"
                  className={css.input}
                  type="text"
                  spellCheck={false}
                  value={state.fields.path}
                  disabled={lockInput}
                  onChange={event => { props.editField('path', event.target.value) }}
                />
                <button
                  type="button"
                  className={css.browse}
                  disabled={lockInput || picking}
                  onClick={() => { void browse() }}
                >
                  {t(picking ? 'card.picking' : 'card.browse')}
                </button>
              </span>
            </div>
            <div className={css.field}>
              <div className={css.labelRow}>
                <label className={css.fieldLabel} htmlFor="token-usage-card-region">{t('card.regionLabel')}</label>
                <SettingHint label={t('card.hint')} ariaLabel={t('card.hintBadgeAria')} />
                {state.overridden.pricingRegion ? <span className={css.codeTag}>{t('card.overridden')}</span> : null}
              </div>
              <div className={css.regionRow}>
                <MenuSelect
                  id="token-usage-card-region"
                  ariaLabel={t('card.regionLabel')}
                  value={state.fields.pricingRegion}
                  disabled={lockInput}
                  fullWidth
                  options={[
                    { value: '', label: t('card.regionDefault') },
                    { value: 'domestic', label: t('card.region.domestic') },
                    { value: 'overseas', label: t('card.region.overseas') },
                  ]}
                  onChange={next => { props.editField('pricingRegion', next) }}
                />
                <PricingSyncButton disabled={lockInput || state.saving || state.textDirty} dirty={state.textDirty} t={t} />
              </div>
            </div>
            <div className={css.field}>
              <label className={css.pinRow} htmlFor="token-usage-card-pin">
                <input
                  id="token-usage-card-pin"
                  type="checkbox"
                  className={css.pinCheck}
                  checked={state.pinnedDraft ?? state.sidebarPinned}
                  disabled={lockInput}
                  onChange={event => { props.editPinned(event.target.checked) }}
                />
                <span className={css.fieldLabel}>{t('card.sidebarPinned.label')}</span>
              </label>
            </div>
            <div className={css.field}>
              <label className={css.pinRow} htmlFor="token-usage-card-settings-section">
                <input
                  id="token-usage-card-settings-section"
                  type="checkbox"
                  className={css.pinCheck}
                  checked={state.settingsSectionDraft ?? state.settingsSectionEnabled}
                  disabled={lockInput}
                  onChange={event => { props.editSettingsSection(event.target.checked) }}
                />
                <span className={css.fieldLabel}>{t('card.settingsSectionEnabled.label')}</span>
              </label>
            </div>
            <div className={css.contextHealthSection}>
              <div className={css.budgetHead}>
                <span className={css.budgetTitle}>
                  {t('card.contextHealthSection.title')}
                </span>
                {state.contextHealthSubcomponentAvailable
                  ? (
                    <span className={css.betaNotice}>
                      {t('card.contextHealthSection.previewBefore')}
                      <a
                        className={css.betaNoticeLink}
                        href={CONTEXT_HEALTH_ISSUE_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {t('card.contextHealthSection.previewIssue')}
                      </a>
                      {t('card.contextHealthSection.previewAfter')}
                    </span>
                  )
                  : null}
                <span className={css.betaBadge}>{t('card.betaBadge')}</span>
              </div>
              {state.contextHealthSubcomponentAvailable
                ? (
                  <>
                    <div className={css.field}>
                      <div className={css.checkFieldRow}>
                        <label className={css.pinRow} htmlFor="token-usage-card-context-health">
                          <input
                            id="token-usage-card-context-health"
                            type="checkbox"
                            className={css.pinCheck}
                            checked={contextHealthChecked}
                            disabled={lockHealthInput}
                            onChange={event => { props.editContextHealth(event.target.checked) }}
                          />
                          <span className={css.fieldLabel}>{t('card.contextHealthEnabled.label')}</span>
                        </label>
                        <SettingHint label={t('card.contextHealthEnabled.hint')} ariaLabel={t('card.hintBadgeAria')} />
                      </div>
                    </div>
                    <div className={contextHealthChecked ? css.nestedToggles : `${css.nestedToggles} ${css.nestedTogglesDisabled}`}>
                      <p className={css.nestedSectionLead}>
                        {t(contextHealthChecked ? 'card.activeCompaction.lead' : 'card.activeCompaction.requiresHealth')}
                      </p>
                      <div className={css.field}>
                        <div className={css.checkFieldRow}>
                          <label className={css.pinRow} htmlFor="token-usage-card-active-compaction">
                            <input
                              id="token-usage-card-active-compaction"
                              type="checkbox"
                              className={css.pinCheck}
                              checked={activeCompactionChecked}
                              disabled={lockActiveCompaction}
                              onChange={event => { props.editActiveCompaction(event.target.checked) }}
                            />
                            <span className={css.fieldLabel}>{t('card.activeCompaction.enabled.label')}</span>
                            <span className={css.codeTag}>compact_context</span>
                            <span className={css.codeTag}>defer_compaction</span>
                          </label>
                          <SettingHint label={t('card.activeCompaction.enabled.hint')} ariaLabel={t('card.hintBadgeAria')} />
                        </div>
                      </div>
                    </div>
                    <div className={css.independentSubBlock}>
                      <div className={css.field}>
                        <div className={css.checkFieldRow}>
                          <label className={css.pinRow} htmlFor="token-usage-card-image-compression">
                            <input
                              id="token-usage-card-image-compression"
                              type="checkbox"
                              className={css.pinCheck}
                              checked={imageCompressionChecked}
                              disabled={lockHealthInput}
                              onChange={event => { props.editImageCompressionEnabled(event.target.checked) }}
                            />
                            <span className={css.fieldLabel}>{t('card.imageCompression.enabled.label')}</span>
                          </label>
                          <SettingHint label={t('card.imageCompression.enabled.hint')} ariaLabel={t('card.hintBadgeAria')} />
                        </div>
                      </div>
                      {imageCompressionChecked
                        ? (
                          <div className={css.nestedToggles}>
                            <div className={css.field}>
                              <div className={css.labelRow}>
                                <label className={css.fieldLabel} htmlFor="token-usage-card-image-compression-preset">
                                  {t('card.imageCompression.preset.label')}
                                </label>
                                <SettingHint label={t('card.imageCompression.preset.hint')} ariaLabel={t('card.hintBadgeAria')} />
                              </div>
                              <MenuSelect
                                id="token-usage-card-image-compression-preset"
                                ariaLabel={t('card.imageCompression.preset.label')}
                                value={imageCompressionPreset}
                                disabled={lockHealthInput}
                                fullWidth
                                options={[
                                  { value: 'compact', label: t('card.imageCompression.preset.compact') },
                                  { value: 'balanced', label: t('card.imageCompression.preset.balanced') },
                                  { value: 'quality', label: t('card.imageCompression.preset.quality') },
                                ]}
                                onChange={next => {
                                  props.editImageCompressionPreset(next as ImageCompressionPreset)
                                }}
                              />
                            </div>
                          </div>
                        )
                        : null}
                    </div>
                  </>
                )
                : (
                  <p className={css.note} role="status">{t('card.contextHealthSection.subcomponentDisabled')}</p>
                )}
            </div>
            <div className={css.field}>
              <div className={css.checkFieldRow}>
                <label className={css.pinRow} htmlFor="token-usage-card-agent-tool">
                  <input
                    id="token-usage-card-agent-tool"
                    type="checkbox"
                    className={css.pinCheck}
                    checked={state.agentToolDraft ?? state.agentToolEnabled}
                    disabled={lockInput}
                    onChange={event => { props.editAgentTool(event.target.checked) }}
                  />
                  <span className={css.fieldLabel}>{t('card.agentToolEnabled.label')}</span>
                  <span className={css.codeTag}>token_usage_stats</span>
                </label>
                <SettingHint label={t('card.agentToolEnabled.hint')} ariaLabel={t('card.hintBadgeAria')} />
              </div>
            </div>
            <div className={css.field}>
              <div className={css.labelRow}>
                <label className={css.fieldLabel} htmlFor="token-usage-card-pool-limit">{t('card.requestPoolLimit.label')}</label>
                <SettingHint
                  label={t('card.requestPoolLimit.hint', {
                    default: String(REQUEST_POOL_LIMIT),
                    min: String(REQUEST_POOL_LIMIT_MIN),
                    max: String(REQUEST_POOL_LIMIT_MAX),
                  })}
                  ariaLabel={t('card.hintBadgeAria')}
                />
                {state.requestPoolLimitOverridden ? <span className={css.codeTag}>{t('card.overridden')}</span> : null}
              </div>
              <input
                id="token-usage-card-pool-limit"
                className={css.input}
                type="number"
                min={REQUEST_POOL_LIMIT_MIN}
                max={REQUEST_POOL_LIMIT_MAX}
                step={1}
                placeholder={String(REQUEST_POOL_LIMIT)}
                value={state.requestPoolLimitText}
                disabled={lockInput}
                aria-invalid={state.requestPoolLimitInvalid || undefined}
                onChange={event => { props.editRequestPoolLimit(event.target.value) }}
              />
            </div>
            {state.requestPoolLimitInvalid
              ? (
                <p className={css.failed} role="alert">
                  {t('card.requestPoolLimit.invalid', {
                    min: String(REQUEST_POOL_LIMIT_MIN),
                    max: String(REQUEST_POOL_LIMIT_MAX),
                  })}
                </p>
              )
              : null}
            <div className={css.budgetSection} data-budget-section="true">
              <div className={css.budgetHead}>
                <span className={css.titleWithHint}>
                  <span className={css.budgetTitle}>{t('card.budget.title')}</span>
                  <SettingHint label={t(budgetCurrency === 'USD' ? 'card.budget.currencyUsd' : 'card.budget.currencyCny')} ariaLabel={t('card.hintBadgeAria')} />
                </span>
              </div>
              <div className={css.excludedSummaryRow} data-provider-budgets-summary="true">
                <span className={css.excludedSummaryText}>
                  {(() => {
                    const g = state.budget.globalLimits
                    const dailyCap = g.daily?.[budgetCurrencyKey]
                    const monthlyCap = g.monthly?.[budgetCurrencyKey]
                    const hasDaily = typeof dailyCap === 'number' && Number.isFinite(dailyCap) && dailyCap > 0
                    const hasMonthly = typeof monthlyCap === 'number' && Number.isFinite(monthlyCap) && monthlyCap > 0
                    const warnPct = typeof g.warnRatio === 'number' && Number.isFinite(g.warnRatio)
                      ? Math.round(g.warnRatio * 100)
                      : undefined
                    const hasCustomWarn = warnPct !== undefined && warnPct !== warnPctDefault
                    const hasHardBlock = g.hardBlock === true
                    const providerCount = Object.keys(state.budget.providerBudgets).length
                    if (!hasDaily && !hasMonthly && !hasCustomWarn && !hasHardBlock && providerCount === 0) {
                      return t('card.budget.summaryNone')
                    }
                    const parts: string[] = []
                    if (hasDaily) parts.push(t('card.budget.summaryDaily', { limit: `${budgetSymbol}${String(dailyCap)}` }))
                    if (hasMonthly) parts.push(t('card.budget.summaryMonthly', { limit: `${budgetSymbol}${String(monthlyCap)}` }))
                    if (!hasDaily && !hasMonthly) parts.push(t('card.budget.summaryGlobalUnlimited'))
                    if (hasCustomWarn) parts.push(t('card.budget.summaryWarn', { pct: String(warnPct) }))
                    if (hasHardBlock) parts.push(t('card.budget.summaryHardBlock'))
                    if (providerCount > 0) parts.push(t('card.budget.summaryProviders', { count: String(providerCount) }))
                    return parts.join(' · ')
                  })()}
                </span>
                <button
                  type="button"
                  className={css.browse}
                  aria-haspopup="dialog"
                  data-provider-budgets-manage
                  onClick={() => { setProviderBudgetDialogOpen(true) }}
                >
                  {t('card.budget.manage')}
                </button>
              </div>
            </div>
            {providerBudgetDialogOpen
              ? (
                <ProviderBudgetDialog
                  currency={budgetCurrency}
                  globalLimits={state.budget.globalLimits}
                  providerBudgets={state.budget.providerBudgets}
                  excludedCostProviders={state.excludedCostProviders}
                  locked={lockInput}
                  readOnly={!state.writable}
                  regionDraftPending={regionDraftPending}
                  onSaveBudget={nextBudget => props.saveBudget?.(nextBudget) ?? Promise.resolve(false)}
                  onClose={() => { setProviderBudgetDialogOpen(false) }}
                  t={t}
                />
              )
              : null}
            <div className={css.budgetSection} data-excluded-providers-section="true">
              <div className={css.budgetHead}>
                <span className={css.titleWithHint}>
                  <span className={css.budgetTitle}>{t('card.excludedProviders.title')}</span>
                  <SettingHint label={t('card.excludedProviders.hint')} ariaLabel={t('card.hintBadgeAria')} />
                </span>
              </div>
              <div className={css.excludedSummaryRow}>
                <span className={css.excludedSummaryText}>
                  {formatProviderCostSummary(state.excludedCostProviders, state.providerCostMultipliers, t)}
                </span>
                <button
                  type="button"
                  className={css.browse}
                  aria-haspopup="dialog"
                  onClick={() => { setProvidersDialogOpen(true) }}
                >
                  {t('card.excludedProviders.manage')}
                </button>
              </div>
            </div>
            {providersDialogOpen
              ? (
                <ExcludedProvidersDialog
                  excludedCostProviders={state.excludedCostProviders}
                  providerCostMultipliers={state.providerCostMultipliers}
                  locked={lockInput}
                  readOnly={!state.writable}
                  onSave={nextList => props.saveExcludedCostProviders?.(nextList) ?? Promise.resolve(false)}
                  onSaveAll={(nextExcluded, nextMultipliers) => (
                    props.saveProviderCostSettings?.(nextExcluded, nextMultipliers)
                      ?? props.saveExcludedCostProviders?.(nextExcluded)
                      ?? Promise.resolve(false)
                  )}
                  onClose={() => { setProvidersDialogOpen(false) }}
                  t={t}
                />
              )
              : null}
            <div className={css.budgetSection} data-custom-quota-section="true">
              <div className={css.budgetHead}>
                <span className={css.titleWithHint}>
                  <span className={css.budgetTitle}>{t('card.customQuota.title')}</span>
                  <SettingHint label={t('card.customQuota.hint')} ariaLabel={t('card.hintBadgeAria')} />
                </span>
              </div>
              <div className={css.excludedSummaryRow} data-custom-quota-summary="true">
                <span className={css.excludedSummaryText}>
                  {formatCustomQuotaSummary(customQuotaSummary, t)}
                </span>
                <button
                  type="button"
                  className={css.browse}
                  aria-haspopup="dialog"
                  data-custom-quota-manage
                  onClick={() => { setCustomQuotaDialogOpen(true) }}
                >
                  {t('card.customQuota.manage')}
                </button>
              </div>
            </div>
            {customQuotaDialogOpen
              ? (
                <CustomQuotaDialog
                  onConfigChanged={next => { setCustomQuotaSummary(next) }}
                  onClose={() => { setCustomQuotaDialogOpen(false) }}
                  t={t}
                />
              )
              : null}
            <div className={css.budgetSection} data-glm-auto-redeem-section="true">
              <div className={css.budgetHead}>
                <span className={css.titleWithHint}>
                  <span className={css.budgetTitle}>{t('card.glmAutoRedeem.title')}</span>
                  <SettingHint label={t('card.glmAutoRedeem.hint')} ariaLabel={t('card.hintBadgeAria')} />
                </span>
              </div>
              {glmAutoRedeem?.status === 'disabled'
                ? (
                  <span className={css.excludedSummaryText}>{t('card.glmAutoRedeem.disabled')}</span>
                )
                : (
                  (() => {
                    const effective = glmAutoRedeem?.status === 'ok'
                      ? glmAutoRedeem.config
                      : DEFAULT_GLM_AUTO_REDEEM_CONFIG
                    const canWrite = (glmAutoRedeem?.status === 'ok' ? glmAutoRedeem.settingsWritable : state.writable)
                      && !migrating
                      && !glmAutoRedeemSaving
                    const beforeOptions = GLM_AUTO_REDEEM_BEFORE_KEYS.map(key => ({
                      value: key,
                      label: t('card.glmAutoRedeem.beforeOption', {
                        before: t(`quota.resetCards.before.${key}` as Parameters<typeof t>[0]),
                      }),
                    }))
                    return (
                      <>
                        <div className={css.glmAutoRedeemRow}>
                          <label className={css.pinRow} htmlFor="token-usage-card-glm-auto-redeem">
                            <input
                              id="token-usage-card-glm-auto-redeem"
                              type="checkbox"
                              className={css.pinCheck}
                              checked={effective.enabled}
                              disabled={!canWrite}
                              onChange={event => {
                                void saveGlmAutoRedeem({
                                  enabled: event.target.checked,
                                  before: effective.before,
                                })
                              }}
                            />
                            <span className={css.fieldLabel}>{t('card.glmAutoRedeem.enableLabel')}</span>
                          </label>
                          <div className={css.glmAutoRedeemSelect}>
                            <MenuSelect
                              id="token-usage-card-glm-auto-redeem-before"
                              ariaLabel={t('card.glmAutoRedeem.beforeLabel')}
                              value={effective.before}
                              disabled={!canWrite || !effective.enabled}
                              options={beforeOptions}
                              onChange={next => {
                                void saveGlmAutoRedeem({
                                  enabled: effective.enabled,
                                  before: next as GlmAutoRedeemBefore,
                                })
                              }}
                            />
                          </div>
                        </div>
                        {glmAutoRedeemError
                          ? <p className={css.failed} role="alert">{t('card.glmAutoRedeem.saveFailed')}</p>
                          : null}
                      </>
                    )
                  })()
                )}
            </div>
            <div className={css.budgetSection} data-peak-rules-section="true">
              <div className={css.budgetHead}>
                <span className={css.titleWithHint}>
                  <span className={css.budgetTitle}>{t('card.peakRules.title')}</span>
                  <SettingHint label={t('card.peakRules.hint')} ariaLabel={t('card.hintBadgeAria')} />
                  {state.peakRulesOverridden ? <span className={css.codeTag}>{t('card.overridden')}</span> : null}
                </span>
              </div>
              <div className={css.excludedSummaryRow} data-peak-rules-summary="true">
                <span className={css.excludedSummaryText}>
                  {summarizePeakRules(state.peakRules ?? [], t)}
                </span>
                <button
                  type="button"
                  className={css.browse}
                  aria-haspopup="dialog"
                  data-peak-rules-manage
                  onClick={() => { setPeakRulesDialogOpen(true) }}
                >
                  {t('card.peakRules.manage')}
                </button>
              </div>
            </div>
            {peakRulesDialogOpen
              ? (
                <PeakRulesDialog
                  peakRules={state.peakRules ?? []}
                  locked={lockInput}
                  readOnly={!state.writable}
                  onSave={nextRules => props.savePeakRules?.(nextRules) ?? Promise.resolve(false)}
                  onClose={() => { setPeakRulesDialogOpen(false) }}
                  t={t}
                />
              )
              : null}
            <div className={css.budgetSection} data-alerts-section="true">
              <div className={css.budgetHead}>
                <span className={css.titleWithHint}>
                  <span className={css.budgetTitle}>{t('card.alerts.title')}</span>
                  <SettingHint label={t('card.alerts.hint')} ariaLabel={t('card.hintBadgeAria')} />
                  {state.alertsOverridden ? <span className={css.codeTag}>{t('card.overridden')}</span> : null}
                </span>
              </div>
              <div className={css.excludedSummaryRow} data-alerts-summary="true">
                <span className={css.excludedSummaryText}>
                  {summarizeAlerts(state.alerts, t)}
                </span>
                <button
                  type="button"
                  className={css.browse}
                  aria-haspopup="dialog"
                  data-alerts-manage
                  onClick={() => { setAlertsDialogOpen(true) }}
                >
                  {t('card.alerts.manage')}
                </button>
              </div>
            </div>
            {alertsDialogOpen
              ? (
                <ProactiveAlertsDialog
                  alerts={state.alerts}
                  locked={lockInput}
                  readOnly={!state.writable}
                  onSave={nextAlerts => props.saveAlerts?.(nextAlerts) ?? Promise.resolve(false)}
                  onClose={() => { setAlertsDialogOpen(false) }}
                  t={t}
                />
              )
              : null}
            {state.migration !== undefined
              ? (
                <div className={css.migration} role="status">
                  <span className={css.migrationLabel}>
                    {t(state.migration.phase === 'copying' ? 'card.migratingCopy' : 'card.migratingClean')
                      .replace('{done}', String(state.migration.done))
                      .replace('{total}', String(state.migration.total))}
                  </span>
                  <span className={css.migrationBar}>
                    <span
                      className={css.migrationFill}
                      style={{ width: `${String(Math.round((state.migration.done / Math.max(state.migration.total, 1)) * 100))}%` }}
                    />
                  </span>
                </div>
              )
              : null}
            <div className={css.fullSync}>
              <div className={css.fullSyncHeader}>
                <span className={css.fullSyncTitle}>{t('card.fullSync.title')}</span>
                <SettingHint label={t('card.fullSync.hint')} ariaLabel={t('card.hintBadgeAria')} />
              </div>
              <button
                type="button"
                className={css.fullSyncButton}
                disabled={fullSyncRunning}
                onClick={() => { void startFullSync() }}
              >
                {t(fullSyncRunning ? 'card.fullSync.running' : 'card.fullSync.button')}
              </button>
              {fullSync.status === 'running'
                ? (
                  <div className={css.fullSyncProgress} role="status">
                    <span className={css.fullSyncProgressLabel}>
                      {t('card.fullSync.progress', {
                        processed: String(fullSync.processed),
                        total: String(fullSync.total),
                        added: String(fullSync.added),
                        skipped: String(fullSync.skipped),
                        removed: String(fullSync.removed),
                      })}
                      {fullSync.contextHealthScanned !== undefined && fullSync.contextHealthScanned > 0
                        ? t('card.fullSync.contextHealthNote', { count: String(fullSync.contextHealthScanned) })
                        : ''}
                      {fullSync.failedSessions > 0
                        ? t('card.fullSync.failuresNote', { count: String(fullSync.failedSessions) })
                        : ''}
                      {fullSync.ignoredImported !== undefined
                        ? t('card.fullSync.importedNote', { count: String(fullSync.ignoredImported) })
                        : ''}
                    </span>
                    <span className={css.fullSyncBar}>
                      <span
                        className={css.fullSyncFill}
                        style={{ width: `${String(Math.round((fullSync.processed / Math.max(fullSync.total, 1)) * 100))}%` }}
                      />
                    </span>
                  </div>
                )
                : null}
              {fullSync.status === 'done'
                ? (
                  <p className={css.fullSyncResult} role="status">
                    {t('card.fullSync.done', {
                      added: String(fullSync.added),
                      skipped: String(fullSync.skipped),
                      removed: String(fullSync.removed),
                    })}
                    {fullSync.contextHealthScanned !== undefined && fullSync.contextHealthScanned > 0
                      ? t('card.fullSync.contextHealthNote', { count: String(fullSync.contextHealthScanned) })
                      : ''}
                    {fullSync.failedSessions > 0
                      ? t('card.fullSync.failuresNote', { count: String(fullSync.failedSessions) })
                      : ''}
                    {fullSync.ignoredImported !== undefined
                      ? t('card.fullSync.importedNote', { count: String(fullSync.ignoredImported) })
                      : ''}
                  </p>
                )
                : null}
              {fullSync.status === 'failed'
                ? (
                  <p className={css.fullSyncError} role="status">
                    {t('card.fullSync.failed', { error: fullSync.error })}
                  </p>
                )
                : null}
            </div>
            {/*
             * 布局约定（强制）：「更新通道」必须始终保持为设置卡片的最后一个设置项。
             * 后续新增任何设置项时，请务必插入到此区块之前，不要放到此项之后。
             */}
            <div className={css.budgetSection} data-update-channel-section="true">
              <div className={css.labelRow}>
                <label className={css.fieldLabel} htmlFor="token-usage-card-update-channel">
                  {t('card.updateChannel.label')}
                </label>
                <SettingHint label={t('card.updateChannel.hint')} ariaLabel={t('card.hintBadgeAria')} />
                {state.overridden.updateChannel ? <span className={css.codeTag}>{t('card.overridden')}</span> : null}
              </div>
              <MenuSelect
                id="token-usage-card-update-channel"
                ariaLabel={t('card.updateChannel.label')}
                value={state.fields.updateChannel === 'auto' ? '' : state.fields.updateChannel}
                disabled={lockInput}
                fullWidth
                options={[
                  { value: '', label: t('card.updateChannel.auto') },
                  { value: 'latest', label: t('card.updateChannel.latest') },
                  { value: 'alpha', label: t('card.updateChannel.alpha') },
                ]}
                onChange={next => { props.editField('updateChannel', next) }}
              />
            </div>
            <div className={css.footer}>
              {state.failed
                ? (
                  <p className={css.failed} role="status">
                    {state.refusal !== undefined
                      ? t('card.saveBlockedSessions').replace('{count}', String(state.refusal.interactingSessions))
                      : t('card.saveFailed')}
                  </p>
                )
                : null}
              <button
                type="button"
                className={css.discard}
                disabled={lockDiscard}
                onClick={props.discard}
              >
                {t('card.discard')}
              </button>
              <button
                type="button"
                className={css.save}
                disabled={lockSave}
                onClick={props.save}
              >
                {t(state.saving ? 'card.saving' : 'card.save')}
              </button>
            </div>
          </div>
        )
        : null}
    </li>
  )
}

function PricingSyncButton({ disabled, dirty, t }: {
  disabled: boolean; dirty: boolean; t: TranslateNS<'token-usage'>
}) {
  const [status, setStatus] = useState<'idle' | 'running' | 'done' | 'failed' | 'changed' | 'migrating'>('idle')
  const [result, setResult] = useState<PricingSyncResult | null>(null)
  const running = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const sync = async (): Promise<void> => {
    if (running.current || disabled || dirty) return
    running.current = true
    setStatus('running'); setResult(null)
    try {
      const response = await fetch(PRICING_SYNC_PATH, { method: 'POST', cache: 'no-store' })
      if (!response.ok) {
        const body = await response.json() as { error?: string }
        if (mounted.current) setStatus(body.error === 'migration-in-progress' ? 'migrating'
          : body.error === 'directory-conflict' || body.error === 'pricing-source-changed' ? 'changed' : 'failed')
        return
      }
      const body = await response.json() as PricingSyncResult
      if (body === null || typeof body !== 'object'
        || ![body.version, body.updatedAt, body.models, body.aliasPatterns, body.usdExchangeRate].every(value => typeof value === 'number' && Number.isFinite(value))) {
        throw new Error('unexpected pricing sync response')
      }
      pricingTableChanged()
      if (mounted.current) { setResult(body); setStatus('done') }
    } catch {
      if (mounted.current) setStatus('failed')
    } finally { running.current = false }
  }

  return <>
    <button type="button" className={css.browse} disabled={disabled || dirty || status === 'running'}
      onClick={() => { void sync() }}>{t(status === 'running' ? 'card.pricingSync.running' : 'card.pricingSync.button')}</button>
    {dirty ? <p className={`${css.hint} ${css.syncFeedback}`}>{t('card.pricingSync.unsaved')}</p>
      : status === 'done' && result !== null ? <p className={`${css.note} ${css.syncFeedback}`} role="status">
        {t('card.pricingSync.done', { version: String(result.version), models: String(result.models) })}</p>
      : status === 'failed' || status === 'changed' || status === 'migrating' ? <p className={`${css.failed} ${css.syncFeedback}`} role="alert">
        {t(`card.pricingSync.${status}`)}</p> : null}
  </>
}
