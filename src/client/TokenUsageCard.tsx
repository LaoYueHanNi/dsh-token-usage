/**
 * The token-usage bundle configuration view on the Plugins page. The host page
 * owns the title, icon, tabs, and version sidebar; this component answers the
 * slot's owner props — `view: 'summary'` renders one descriptive line on the
 * bundle row, `view: 'page'` renders the flat configuration form directly on
 * the panel surface without an outer card wrapper.
 *
 * Renders nothing while the namespace is unavailable: a deployment that did
 * not compose the host half shows no trace of the settings. A region change
 * takes effect live (the host re-syncs the pricing mirror); a directory change
 * the guard refuses while conversations run shows the wait-for-them notice on
 * the failure line, and one that lands migrates the data across under a live
 * progress bar that locks the controls until it settles.
 *
 * @module token-usage/client/TokenUsageCard
 */

import type { ReactNode } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { CardActions, CardStore, ImageCompressionPreset, SidebarEntryMode } from './card-form.ts'
import {
  BUDGET_WARN_RATIO_DEFAULT,
  FULL_SYNC_PATH,
  PRICING_SYNC_PATH,
  QUOTA_CUSTOM_CONFIG_PATH,
  REQUEST_POOL_LIMIT, REQUEST_POOL_LIMIT_MAX, REQUEST_POOL_LIMIT_MIN,
  type CustomQuotaConfigPayload,
  type FullSyncView,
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
  const [picking, setPicking] = useState(false)
  const [providersDialogOpen, setProvidersDialogOpen] = useState(false)
  const [customQuotaDialogOpen, setCustomQuotaDialogOpen] = useState(false)
  const [customQuotaSummary, setCustomQuotaSummary] = useState<CustomQuotaConfigPayload | null>(null)
  const [peakRulesDialogOpen, setPeakRulesDialogOpen] = useState(false)
  const [providerBudgetDialogOpen, setProviderBudgetDialogOpen] = useState(false)
  const [alertsDialogOpen, setAlertsDialogOpen] = useState(false)
  const { t } = props
  const state = props.useTokenUsageCard(snapshot => snapshot)
  const onPage = props.view !== 'summary'

  useEffect(() => {
    if (!onPage || !state.available) return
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
    void loadSummary()
    return () => { cancelled = true }
  }, [onPage, state.available])

  // Discard unstaged changes when navigating away from the page.
  const discardRef = useRef(props.discard)
  discardRef.current = props.discard
  useEffect(() => () => { discardRef.current() }, [])

  // Track the last committed pricingRegion so an unsaved region switch draft
  // can surface a gentle notice inside the budget management dialog.
  const pricingSyncDirty = state.pricingSyncDirty ?? state.textDirty
  const committedRegionRef = useRef<string>(state.fields.pricingRegion)
  if (state.available && !pricingSyncDirty) {
    committedRegionRef.current = state.fields.pricingRegion
  }
  const regionDraftPending = state.available && pricingSyncDirty && state.fields.pricingRegion !== committedRegionRef.current

  if (!state.available) return null
  if (!onPage) {
    return <p className={css.summary}>{t('card.description')}</p>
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
    <div className={css.page}>
      {!state.writable ? <p className={css.note} role="status">{t('card.readOnly')}</p> : null}

      <div className={css.sectionTitle}>{t('card.section.general')}</div>
      <div className={css.field}>
        <div className={css.labelRow}>
          <label className={css.fieldLabel} htmlFor="token-usage-card-path">{t('card.pathLabel')}</label>
          <SettingHint label={t('card.pathHint')} ariaLabel={`${t('card.hintBadgeAria')} · ${t('card.pathLabel')}`} />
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
            className={css.actionButton}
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
          <SettingHint label={t('card.hint')} ariaLabel={`${t('card.hintBadgeAria')} · ${t('card.regionLabel')}`} />
          {state.overridden.pricingRegion ? <span className={css.codeTag}>{t('card.overridden')}</span> : null}
        </div>
        <div className={css.regionRow}>
          <MenuSelect
            id="token-usage-card-region"
            ariaLabel={t('card.regionLabel')}
            value={state.fields.pricingRegion}
            disabled={lockInput}
            fullWidth
            floating
            options={[
              { value: '', label: t('card.regionDefault') },
              { value: 'domestic', label: t('card.region.domestic') },
              { value: 'overseas', label: t('card.region.overseas') },
            ]}
            onChange={next => { props.editField('pricingRegion', next) }}
          />
          <PricingSyncButton disabled={lockInput || state.saving || pricingSyncDirty} dirty={pricingSyncDirty} t={t} />
        </div>
      </div>
      <div className={css.field}>
        <div className={css.labelRow}>
          <label className={css.fieldLabel} htmlFor="token-usage-card-sidebar-entry">
            {t('card.sidebarEntry.label')}
          </label>
          <SettingHint label={t('card.sidebarEntry.hint')} ariaLabel={`${t('card.hintBadgeAria')} · ${t('card.sidebarEntry.label')}`} />
        </div>
        <MenuSelect
          id="token-usage-card-sidebar-entry"
          ariaLabel={t('card.sidebarEntry.label')}
          value={state.sidebarEntryMode}
          disabled={lockInput}
          fullWidth
          floating
          options={[
            { value: 'more', label: t('card.sidebarEntry.more') },
            { value: 'pinned', label: t('card.sidebarEntry.pinned') },
            { value: 'summary', label: t('card.sidebarEntry.summary') },
          ]}
          onChange={next => { props.editSidebarEntryMode(next as SidebarEntryMode) }}
        />
      </div>
      <div className={css.toggleRow}>
        <span className={css.toggleText}>
          <span className={css.toggleLabel}>{t('card.settingsSectionEnabled.label')}</span>
        </span>
        <span className={css.toggleControl}>
          <Switch
            label={t('card.settingsSectionEnabled.label')}
            disabled={lockInput}
            checked={state.settingsSectionDraft ?? state.settingsSectionEnabled}
            onChange={next => { props.editSettingsSection(next) }}
          />
        </span>
      </div>

      <div className={css.sectionTitle}>
        <span className={css.sectionTitleText}>{t('card.contextHealthSection.title')}</span>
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
          <div className={css.groupStack}>
            <div className={css.toggleRow}>
              <span className={css.toggleText}>
                <span className={css.labelRow}>
                  <span className={css.toggleLabel}>{t('card.contextHealthEnabled.label')}</span>
                  <SettingHint label={t('card.contextHealthEnabled.hint')} ariaLabel={`${t('card.hintBadgeAria')} · ${t('card.contextHealthEnabled.label')}`} />
                </span>
              </span>
              <span className={css.toggleControl}>
                <Switch
                  label={t('card.contextHealthEnabled.label')}
                  disabled={lockHealthInput}
                  checked={contextHealthChecked}
                  onChange={next => { props.editContextHealth(next) }}
                />
              </span>
            </div>
            <div className={contextHealthChecked ? css.nestedToggles : `${css.nestedToggles} ${css.nestedTogglesDisabled}`}>
              {!contextHealthChecked
                ? (
                  <p className={css.nestedSectionLead}>
                    {t('card.activeCompaction.requiresHealth')}
                  </p>
                )
                : null}
              <div className={css.toggleRow}>
                <span className={css.toggleText}>
                  <span className={css.labelRow}>
                    <span className={css.toggleLabel}>{t('card.activeCompaction.enabled.label')}</span>
                    <span className={css.codeTag}>compact_context</span>
                    <span className={css.codeTag}>defer_compaction</span>
                    <SettingHint label={t('card.activeCompaction.enabled.hint')} ariaLabel={`${t('card.hintBadgeAria')} · ${t('card.activeCompaction.enabled.label')}`} />
                  </span>
                </span>
                <span className={css.toggleControl}>
                  <Switch
                    label={t('card.activeCompaction.enabled.label')}
                    disabled={lockActiveCompaction}
                    checked={activeCompactionChecked}
                    onChange={next => { props.editActiveCompaction(next) }}
                  />
                </span>
              </div>
            </div>
            <div className={css.independentSubBlock}>
              <div className={css.toggleRow}>
                <span className={css.toggleText}>
                  <span className={css.labelRow}>
                    <span className={css.toggleLabel}>{t('card.imageCompression.enabled.label')}</span>
                    <SettingHint label={t('card.imageCompression.enabled.hint')} ariaLabel={`${t('card.hintBadgeAria')} · ${t('card.imageCompression.enabled.label')}`} />
                  </span>
                </span>
                <span className={css.toggleControl}>
                  <Switch
                    label={t('card.imageCompression.enabled.label')}
                    disabled={lockHealthInput}
                    checked={imageCompressionChecked}
                    onChange={next => { props.editImageCompressionEnabled(next) }}
                  />
                </span>
              </div>
              {imageCompressionChecked
                ? (
                  <div className={css.nestedToggles}>
                    <div className={css.field}>
                      <div className={css.labelRow}>
                        <label className={css.fieldLabel} htmlFor="token-usage-card-image-compression-preset">
                          {t('card.imageCompression.preset.label')}
                        </label>
                        <SettingHint label={t('card.imageCompression.preset.hint')} ariaLabel={`${t('card.hintBadgeAria')} · ${t('card.imageCompression.preset.label')}`} />
                      </div>
                      <MenuSelect
                        id="token-usage-card-image-compression-preset"
                        ariaLabel={t('card.imageCompression.preset.label')}
                        value={imageCompressionPreset}
                        disabled={lockHealthInput}
                        fullWidth
                        floating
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
          </div>
        )
        : (
          <p className={css.note} role="status">{t('card.contextHealthSection.subcomponentDisabled')}</p>
        )}

      <div className={css.sectionTitle}>{t('card.section.features')}</div>
      <div className={css.toggleRow}>
        <span className={css.toggleText}>
          <span className={css.labelRow}>
            <span className={css.toggleLabel}>{t('card.agentToolEnabled.label')}</span>
            <span className={css.codeTag}>token_usage_stats</span>
            <SettingHint label={t('card.agentToolEnabled.hint')} ariaLabel={`${t('card.hintBadgeAria')} · ${t('card.agentToolEnabled.label')}`} />
          </span>
        </span>
        <span className={css.toggleControl}>
          <Switch
            label={t('card.agentToolEnabled.label')}
            disabled={lockInput}
            checked={state.agentToolDraft ?? state.agentToolEnabled}
            onChange={next => { props.editAgentTool(next) }}
          />
        </span>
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
            ariaLabel={`${t('card.hintBadgeAria')} · ${t('card.requestPoolLimit.label')}`}
          />
          {state.requestPoolLimitOverridden ? <span className={css.codeTag}>{t('card.overridden')}</span> : null}
        </div>
        <input
          id="token-usage-card-pool-limit"
          className={`${css.input} ${css.compactNumberInput}`}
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

      <div className={css.actionRow} data-budget-section="true">
        <div className={css.actionRowText}>
          <span className={css.titleWithHint}>
            <span className={css.toggleLabel}>{t('card.budget.title')}</span>
            <SettingHint label={t(budgetCurrency === 'USD' ? 'card.budget.currencyUsd' : 'card.budget.currencyCny')} ariaLabel={`${t('card.hintBadgeAria')} · ${t('card.budget.title')}`} />
          </span>
          <span className={css.rowSummary} data-provider-budgets-summary="true">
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
        </div>
        <button
          type="button"
          className={css.actionButton}
          aria-haspopup="dialog"
          data-provider-budgets-manage
          onClick={() => { setProviderBudgetDialogOpen(true) }}
        >
          {t('card.budget.manage')}
        </button>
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

      <div className={css.actionRow} data-excluded-providers-section="true">
        <div className={css.actionRowText}>
          <span className={css.titleWithHint}>
            <span className={css.toggleLabel}>{t('card.excludedProviders.title')}</span>
            <SettingHint label={t('card.excludedProviders.hint')} ariaLabel={`${t('card.hintBadgeAria')} · ${t('card.excludedProviders.title')}`} />
          </span>
          <span className={css.rowSummary}>
            {formatProviderCostSummary(state.excludedCostProviders, state.providerCostMultipliers, t)}
          </span>
        </div>
        <button
          type="button"
          className={css.actionButton}
          aria-haspopup="dialog"
          onClick={() => { setProvidersDialogOpen(true) }}
        >
          {t('card.excludedProviders.manage')}
        </button>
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

      <div className={css.actionRow} data-custom-quota-section="true">
        <div className={css.actionRowText}>
          <span className={css.titleWithHint}>
            <span className={css.toggleLabel}>{t('card.customQuota.title')}</span>
            <SettingHint label={t('card.customQuota.hint')} ariaLabel={`${t('card.hintBadgeAria')} · ${t('card.customQuota.title')}`} />
          </span>
          <span className={css.rowSummary} data-custom-quota-summary="true">
            {formatCustomQuotaSummary(customQuotaSummary, t)}
          </span>
        </div>
        <button
          type="button"
          className={css.actionButton}
          aria-haspopup="dialog"
          data-custom-quota-manage
          onClick={() => { setCustomQuotaDialogOpen(true) }}
        >
          {t('card.customQuota.manage')}
        </button>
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

      <div className={css.actionRow} data-peak-rules-section="true">
        <div className={css.actionRowText}>
          <span className={css.titleWithHint}>
            <span className={css.toggleLabel}>{t('card.peakRules.title')}</span>
            <SettingHint label={t('card.peakRules.hint')} ariaLabel={`${t('card.hintBadgeAria')} · ${t('card.peakRules.title')}`} />
            {state.peakRulesOverridden ? <span className={css.codeTag}>{t('card.overridden')}</span> : null}
          </span>
          <span className={css.rowSummary} data-peak-rules-summary="true">
            {summarizePeakRules(state.peakRules ?? [], t)}
          </span>
        </div>
        <button
          type="button"
          className={css.actionButton}
          aria-haspopup="dialog"
          data-peak-rules-manage
          onClick={() => { setPeakRulesDialogOpen(true) }}
        >
          {t('card.peakRules.manage')}
        </button>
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

      <div className={css.actionRow} data-alerts-section="true">
        <div className={css.actionRowText}>
          <span className={css.titleWithHint}>
            <span className={css.toggleLabel}>{t('card.alerts.title')}</span>
            <SettingHint label={t('card.alerts.hint')} ariaLabel={`${t('card.hintBadgeAria')} · ${t('card.alerts.title')}`} />
            {state.alertsOverridden ? <span className={css.codeTag}>{t('card.overridden')}</span> : null}
          </span>
          <span className={css.rowSummary} data-alerts-summary="true">
            {summarizeAlerts(state.alerts, t)}
          </span>
        </div>
        <button
          type="button"
          className={css.actionButton}
          aria-haspopup="dialog"
          data-alerts-manage
          onClick={() => { setAlertsDialogOpen(true) }}
        >
          {t('card.alerts.manage')}
        </button>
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
          <div className={css.progressBlock} role="status">
            <span className={css.progressLabel}>
              {t(state.migration.phase === 'copying' ? 'card.migratingCopy' : 'card.migratingClean')
                .replace('{done}', String(state.migration.done))
                .replace('{total}', String(state.migration.total))}
            </span>
            <span className={css.progressBar}>
              <span
                className={css.progressFill}
                style={{ width: `${String(Math.round((state.migration.done / Math.max(state.migration.total, 1)) * 100))}%` }}
              />
            </span>
          </div>
        )
        : null}

      <div className={css.fullSyncRow}>
        <div className={css.actionRow}>
          <div className={css.actionRowText}>
            <span className={css.titleWithHint}>
              <span className={css.toggleLabel}>{t('card.fullSync.title')}</span>
              <SettingHint label={t('card.fullSync.hint')} ariaLabel={`${t('card.hintBadgeAria')} · ${t('card.fullSync.title')}`} />
            </span>
          </div>
          <button
            type="button"
            className={css.actionButton}
            disabled={fullSyncRunning || migrating}
            onClick={() => { void startFullSync() }}
          >
            {t(fullSyncRunning ? 'card.fullSync.running' : 'card.fullSync.button')}
          </button>
        </div>
        {fullSync.status === 'running'
          ? (
            <div className={css.progressBlock} role="status">
              <span className={css.progressLabel}>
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
              <span className={css.progressBar}>
                <span
                  className={css.progressFill}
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
            <p className={css.failed} role="status">
              {t('card.fullSync.failed', { error: fullSync.error })}
            </p>
          )
          : null}
      </div>

      {/*
       * 布局约定（强制）：「更新通道」必须始终保持为设置页面的最后一个设置项。
       * 后续新增任何设置项时，请务必插入到此区块之前，不要放到此项之后。
       */}
      <div className={css.field} data-update-channel-section="true">
        <div className={css.labelRow}>
          <label className={css.fieldLabel} htmlFor="token-usage-card-update-channel">
            {t('card.updateChannel.label')}
          </label>
          <SettingHint label={t('card.updateChannel.hint')} ariaLabel={`${t('card.hintBadgeAria')} · ${t('card.updateChannel.label')}`} />
          {state.overridden.updateChannel ? <span className={css.codeTag}>{t('card.overridden')}</span> : null}
        </div>
        <MenuSelect
          id="token-usage-card-update-channel"
          ariaLabel={t('card.updateChannel.label')}
          value={state.fields.updateChannel === 'auto' ? '' : state.fields.updateChannel}
          disabled={lockInput}
          fullWidth
          floating
          options={[
            { value: '', label: t('card.updateChannel.auto') },
            { value: 'latest', label: t('card.updateChannel.latest') },
            { value: 'alpha', label: t('card.updateChannel.alpha') },
          ]}
          onChange={next => { props.editField('updateChannel', next) }}
        />
      </div>

      <div className={css.footer}>
        <div className={css.footerStatus}>
          {state.failed
            ? (
              <p className={css.failed} role="status">
                {state.refusal !== undefined
                  ? t('card.saveBlockedSessions').replace('{count}', String(state.refusal.interactingSessions))
                  : t('card.saveFailed')}
              </p>
            )
            : state.dirty
              ? <span className={css.pending}>{t('card.unsaved')}</span>
              : null}
        </div>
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
    <button type="button" className={css.actionButton} disabled={disabled || dirty || status === 'running'}
      onClick={() => { void sync() }}>{t(status === 'running' ? 'card.pricingSync.running' : 'card.pricingSync.button')}</button>
    {dirty ? <p className={`${css.hint} ${css.syncFeedback}`}>{t('card.pricingSync.unsaved')}</p>
      : status === 'done' && result !== null ? <p className={`${css.note} ${css.syncFeedback}`} role="status">
        {t('card.pricingSync.done', { version: String(result.version), models: String(result.models) })}</p>
      : status === 'failed' || status === 'changed' || status === 'migrating' ? <p className={`${css.failed} ${css.syncFeedback}`} role="alert">
        {t(`card.pricingSync.${status}`)}</p> : null}
  </>
}
