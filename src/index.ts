/**
 * Token-usage local plugin: a live hook persisting one JSONL row per
 * successful model request. On the FIRST startup the plugin auto-syncs the
 * historical session logs once (requests recorded before the plugin was
 * installed). When a webServer exists, the plugin also serves the stats
 * route backing the web settings page (browser half in `src/client`).
 *
 * The user-editable Config fields (`path`, `pricingRegion`) are declared
 * `.volatile()` so the settings service projects them into the
 * `token-usage` settings form (the browser card edits them through
 * `configForms`; saves land in the profile patch and commit live through
 * the loader without a plugin reload). A region pick re-resolves the feed
 * URL and re-syncs the mirror; a data directory change switches writes to
 * the new location and migrates every row and companion file across
 * (verbatim file copy, then source cleanup), so no restart and no manual
 * data move is needed.
 *
 * @module token-usage
 */

import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Service, type Context, type Volatile } from '@deepseek-ai/cordis'
// Type-only: pulls the ctx.settings declaration merge (SettingsForms:
// configure/describe) and the `loader/volatile-update` event declaration
// into this program.
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import z from '@deepseek-ai/schemastery'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
// Type-only: pulls the ctx.sessionPersistence declaration merge into the program.
import type {} from '@deepseek-ai/dsh-session-persistence'
// Type-only: pulls the merged `compaction/*` event payloads into the program.
import type {} from '@deepseek-ai/dsh-compaction/types'
// Type-only: pulls the merged `llm/retry` event payload into the program.
import type {} from '@deepseek-ai/dsh-llm-retry/types'
// Type-only: pulls the ctx.webServer declaration merge into the program.
import type {} from '@deepseek-ai/dsh-host-webserver'
// Type-only: pulls the ctx.llm declaration merge (the provider directory) and
// the `llm/stream` event payload types into this program.
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { UsageLog } from './usage-log.ts'
import { SessionMetaStore } from './session-meta.ts'
import { ProviderNameStore } from './provider-names.ts'
import { FIELD_COMPLETERS } from './field-completion.ts'
import { cleanSource, copyData, isSameDirectory, type MigrationProgress } from './migrate.ts'
import { PRICING_CCSA_FILE, readPricingContext, resolvePricingUrls, seedBundledPricingIfMissing, syncCloudPricing, usesDefaultPricingSource, type CloudSyncResult, type PricingSourceInput } from './pricing.ts'
import { inferProviderPricingAliases } from './provider-pricing-aliases.ts'
import { PricingAssociationService } from './pricing-association-service.ts'
import { createPricingAssociationsRoute } from './pricing-associations-route.ts'
import { CustomPricingService } from './custom-pricing-service.ts'
import { createCustomPricingRoute } from './custom-pricing-route.ts'
import { AssociationError, withPricingDirectoryMigration } from './pricing-associations.ts'
import { extractFinishChunkDiagnostics, extractFirstTokenTimeFromStream, extractUsageFromStream, isBilledFinishedAttempt, modelOfEvent, projectUsage, providerOfEvent, recordOfEvent, responseModelOfReplay, type RequestDiagnosticFields, type RequestTiming, type UsageFields } from './usage-record.ts'
import { RequestObserver } from './request-observe.ts'
import { SessionTimingStore } from './session-timing.ts'
import { CompactionAttributionWindow } from './compaction-attribution.ts'
import { WebCallTracker } from './web-call.ts'
import { classifyAuxRequest, recordFromAuxRequest } from './aux-request.ts'
import { markContextHealthSynced, markFieldCompletionOutcome, markTimingSynced, pendingCompleterIds, readSyncState } from './sync-state.ts'
import { autoSyncIfNeeded, isOwnSessionEvent, subagentCatalogOfEvent, subagentDescriptorOfEvent, syncHistory, teamModeOfEvent, titleOfEvent } from './sync.ts'
import { clearRecordCache, readCachedRecords, warmRecordCache } from './record-cache.ts'
import { clearCacheSurvivalStore } from './cache-survival-store.ts'
import { invalidateSummary } from './stats.ts'
import { createDirectoryGuardRoute, createFullSyncRoute, createMigrationRoute, createPricingRoute, createPricingSyncRoute, createStatsRoute, type FullSyncTrigger } from './stats-route.ts'
import { createExportRoute } from './export-route.ts'
import { createImageCompressionPreviewRoute } from './image-compression-preview-route.ts'
import type { PreviewAttachmentStoreLike } from './context-health/image-compression-preview.ts'
import { createAnnualReportRoute } from './annual-report-route.ts'
import { createBillShareRoute } from './bill-share-route.ts'
import { createUpdateChecker } from './update-check.ts'
import { createUpdateCheckRoute } from './update-check-route.ts'
import { createTokenUsageStatsTool } from './agent-tool.ts'
import { consoleLogger, type LoggerLike } from './log.ts'
import { mountDshGo } from './dsh-go/mount.ts'
import type { DshGoBridge } from './dsh-go/types.ts'
import { connectionAdmissionOf } from './route-admission.ts'
import { patchRollupContextHealth, withRollupLock } from './rollup.ts'
import type { SessionEventLike } from './context-health-service.ts'
import { WORKING_SET_GRACE_MAX, WORKING_SET_GRACE_MIN } from './context-health.ts'
import type {
  ContextHealthProvider,
  LegacyContextHealthConfig,
  QuotaSnapshotProvider,
  TokenUsageCoreService,
} from './context-health/contract.ts'
import type { UsageRecord } from './usage-record.ts'
import { hasAnyHardBlockEnabled, validateBudgetConfig } from './budget.ts'
import { validateAlertsConfig } from './alerts.ts'
import {
  normalizePeakRulesConfig,
  PEAK_RULE_MULTIPLIER_MAX,
  PEAK_RULE_MULTIPLIER_MIN,
  PEAK_RULE_TZ_MAX,
  PEAK_RULE_TZ_MIN,
  peakRulesEqual,
  validatePeakRulesConfig,
} from './peak-rules.ts'
import { BudgetGuard, createBudgetExceededError } from './budget-guard.ts'
import {
  BUDGET_WARN_RATIO_MAX, BUDGET_WARN_RATIO_MIN,
  PEAK_ALERT_LEAD_OPTIONS,
  REQUEST_POOL_LIMIT_MAX, REQUEST_POOL_LIMIT_MIN, currencyOfRegion,
  excludedCostProviderSet, excludedCostProvidersEqual, normalizeExcludedCostProviders,
  normalizeProviderCostMultipliers, providerCostMultiplierMap, providerCostMultipliersEqual,
  validateProviderCostMultipliers,
  resolveRequestPoolLimit,
  type AlertsConfig, type BudgetConfig, type ContextHealthConfig, type ContextHealthRollupSummary, type CostState, type DirectoryGuardView, type DisplayCurrency, type FullSyncView, type PeakRuleOverride, type UpdateChannelPreference,
} from './wire.ts'

/**
 * Read through the volatile wrapper the loader places over `.volatile()`
 * Config fields: volatile commits swap the snapshot in place without a
 * reload, so every read resolves at call time. A bare value (test doubles,
 * the pre-wrap apply argument) passes through unchanged.
 */
function readVolatile<T>(value: Volatile<T> | T | undefined): T | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'object' && value !== null && 'get' in value && typeof (value as { get: unknown }).get === 'function') {
    return (value as Volatile<T>).get() as T
  }
  return value as T
}

export interface Config {
  /** Data directory; defaults to `$DSH_HOME/token-usage` (`~/.dsh/token-usage`). */
  path?: Volatile<string | undefined> | string
  /** Explicit cloud pricing feed URL mirrored on every startup; wins over
   * every region setting. Defaults to the model-price-table repository the
   * analyzer also pulls from. Composition-only — never projected into the
   * settings form. */
  pricingUrl?: string
  /** Domestic (China) mirror; defaults to the gitee model-price-table feed.
   * Composition-only. */
  pricingUrlDomestic?: string
  /** Overseas mirror; defaults to the github model-price-table feed.
   * Composition-only. */
  pricingUrlOverseas?: string
  /** Which mirror to pull when `pricingUrl` is unset: `domestic` (default,
   * gitee) or `overseas` (github). Set once per install — no IP sniffing. */
  pricingRegion?: Volatile<'domestic' | 'overseas' | undefined> | 'domestic' | 'overseas'
  /**
   * @deprecated Quota lookup now runs as the standalone `token-usage-quota`
   * sub-component. Accepted here only for backward compatibility with older
   * `cordis.yml` files and ignored at runtime.
   */
  quota?: QuotaConfig
  /** Whether compaction summarize requests (`compaction/summary` events)
   * are recorded and billed like plain requests (default `true`). `false`
   * skips them in both the live hook and the history sync. Composition-only. */
  recordCompaction?: boolean
  /** Whether auxiliary (bypass) model requests — Auto review authorization,
   * session-title generation, timeline report synthesis, reasoning translation
   * — are recorded and billed like plain requests (default `true`). Those
   * calls never produce a conversation event, so they are captured on the
   * `llm/stream` waterfall; `false` skips the capture. Composition-only. */
  recordAux?: boolean
  /** Whether the usage dashboard entry is pinned as a resident row in the
   * client sidebar (default `false`: the entry lives in the sidebar More
   * menu). Volatile so a settings toggle commits live and the browser half
   * registers/unregisters the `sidebar.panellist` row without a reload; the
   * host only stores the field. */
  sidebarPinned?: Volatile<boolean | undefined> | boolean
  /** Whether the resident left-sidebar mini summary card is shown in
   * `sidebar.footer.action` (default `false`). Volatile so a settings save
   * commits live without reloading the plugin; the host only stores the field. */
  sidebarSummaryEnabled?: Volatile<boolean | undefined> | boolean
  /** Whether the Token Usage section is shown inside the Settings panel
   * (default `true`). Volatile so a settings toggle commits live and the
   * browser half registers/unregisters the `settings.section` entry without
   * a reload; the host only stores the field. */
  settingsSectionEnabled?: Volatile<boolean | undefined> | boolean
  /** Whether the Beta Context Checkup features (single-session context health
   * diagnostics and the global Context Checkup analysis view) are enabled
   * (default `false`). Volatile so toggling in plugin settings takes effect
   * without a reload. */
  contextHealthEnabled?: Volatile<boolean | undefined> | boolean
  /** Maximum number of requests retained in the session usage request pool
   * (default `20`, integer within `1–1000`). Volatile so a settings edit
   * commits live and the next stats fetch uses it without a reload. */
  requestPoolLimit?: Volatile<number | undefined> | number
  /** Optional overrides for the single-session context health diagnostic model
   * (ADR-0001). Composition-only. */
  contextHealth?: Partial<ContextHealthConfig>
  /** Spending budget limits (daily / monthly in CNY or USD), warning ratio,
   * and optional hard block. Volatile so settings form updates commit live. */
  budget?: Volatile<BudgetConfig | undefined> | BudgetConfig
  /** Whether the read-only `token_usage_stats` agent tool is exposed to models
   * (default `false`). Volatile so toggling in plugin settings takes effect
   * without a reload. */
  agentToolEnabled?: Volatile<boolean | undefined> | boolean
  /** Provider route keys whose token usage is excluded from billing / cost
   * calculations (e.g. flat-rate coding-plan subscriptions). Volatile so
   * settings toggles apply live without a reload. */
  excludedCostProviders?: Volatile<string[] | undefined> | string[]
  /** Custom billing multipliers keyed by provider route key (e.g. `0.5` for a
   * 50% discount). Volatile so updates apply live without a reload. */
  providerCostMultipliers?: Volatile<Record<string, number> | undefined> | Record<string, number>
  /** Scoped overrides for peak pricing windows, UTC timezone offset, and extra
   * full-day off-peak dates (`provider` + `model` > `provider` > `model` > global).
   * Volatile so settings saves apply live without a reload. */
  peakRules?: Volatile<PeakRuleOverride[] | undefined> | PeakRuleOverride[]
  /** Proactive light-reminder preferences (DeepSeek peak/off-peak transitions
   * and spending budget threshold crossings). Volatile so settings saves apply
   * live without a reload. */
  alerts?: Volatile<AlertsConfig | undefined> | AlertsConfig
  /** Preferred update channel for the in-plugin update badge (`auto` by default,
   * following the installed version track; `latest` for stable only; `alpha` to
   * include alpha previews). Volatile so settings saves apply live without a reload. */
  updateChannel?: Volatile<UpdateChannelPreference | undefined> | UpdateChannelPreference
}

/** Composition knobs of the quota feature (cordis.yml level). */
export interface QuotaConfig {
  /** Master switch; `false` stops serving the quota route (the button hides). */
  enabled?: boolean
  /** Poll cadence the payload stamps (seconds); clamped to 15–3600. */
  intervalSec?: number
}

/**
 * Loading-time schema of the composition config (the official Cordis shape:
 * a `Config` type plus a same-named standard schema, validated by the loader
 * before `apply` runs). The `.volatile()` fields (`path`, `pricingRegion`)
 * are what the settings service projects into the settings form — a
 * namespace with no volatile field is skipped by `settings.describe()` and
 * its browser card never appears. Keys stay optional — absent keys stay
 * absent, because the plugin's own resolution (`validateConfig` +
 * section-based defaults) is where defaults and unknown-key rejection live.
 * Schemastery's object keeps unknown keys in non-strict mode, so
 * `validateConfig` remains the loud rejection point for misspelled keys.
 */
// (No `z<Config>` annotation: the `.volatile()` wrappers widen the schema's
// inferred type past the plain `Config` shape, exactly as the reference
// migration in dsh-git-worktree does it.)
export const Config: z<any> = z.object({
  path: z.string().volatile(),
  pricingUrl: z.string(),
  pricingUrlDomestic: z.string(),
  pricingUrlOverseas: z.string(),
  pricingRegion: z.union([z.const('domestic'), z.const('overseas')]).volatile(),
  recordCompaction: z.boolean(),
  recordAux: z.boolean(),
  sidebarPinned: z.boolean().volatile(),
  sidebarSummaryEnabled: z.boolean().volatile(),
  settingsSectionEnabled: z.boolean().volatile(),
  contextHealthEnabled: z.boolean().volatile(),
  requestPoolLimit: z.number().min(REQUEST_POOL_LIMIT_MIN).max(REQUEST_POOL_LIMIT_MAX).volatile(),
  quota: z.object({
    enabled: z.boolean(),
    intervalSec: z.number().min(15).max(3600),
  }),
  contextHealth: z.object({
    workingSetGraceTurns: z.number().min(WORKING_SET_GRACE_MIN).max(WORKING_SET_GRACE_MAX),
    materialityMinSteadyTurns: z.number().min(0),
    materialityMaxEffectivePressure: z.number().min(0).max(1),
    materialityMinWasteAmount: z.object({
      cny: z.number().min(0),
      usd: z.number().min(0),
    }),
  }),
  budget: z.object({
    daily: z.object({
      cny: z.number().min(0),
      usd: z.number().min(0),
    }),
    monthly: z.object({
      cny: z.number().min(0),
      usd: z.number().min(0),
    }),
    warnRatio: z.number().min(BUDGET_WARN_RATIO_MIN).max(BUDGET_WARN_RATIO_MAX),
    hardBlock: z.boolean(),
    providers: z.dict(z.object({
      daily: z.object({
        cny: z.number().min(0),
        usd: z.number().min(0),
      }),
      monthly: z.object({
        cny: z.number().min(0),
        usd: z.number().min(0),
      }),
      warnRatio: z.number().min(BUDGET_WARN_RATIO_MIN).max(BUDGET_WARN_RATIO_MAX),
      hardBlock: z.boolean(),
    })),
  }).volatile(),
  agentToolEnabled: z.boolean().volatile(),
  excludedCostProviders: z.array(z.string()).volatile(),
  providerCostMultipliers: z.dict(z.number()).volatile(),
  peakRules: z.array(z.object({
    id: z.string(),
    provider: z.string(),
    model: z.string(),
    tzOffsetHours: z.number().min(PEAK_RULE_TZ_MIN).max(PEAK_RULE_TZ_MAX),
    windows: z.array(z.object({
      startMinute: z.number().min(0).max(1439),
      endMinute: z.number().min(1).max(1440),
    })),
    daysOfWeek: z.array(z.number().min(1).max(7)),
    inheritOfficialCalendar: z.boolean(),
    offDays: z.array(z.string()),
    workDays: z.array(z.string()),
    peakMultiplier: z.number().min(PEAK_RULE_MULTIPLIER_MIN).max(PEAK_RULE_MULTIPLIER_MAX),
    disabled: z.boolean(),
  })).volatile(),
  alerts: z.object({
    enabled: z.boolean(),
    inAppToast: z.boolean(),
    osNotification: z.boolean(),
    peak: z.object({
      enabled: z.boolean(),
      leadMinutes: z.union(PEAK_ALERT_LEAD_OPTIONS.map(v => z.const(v))),
      notifyOffPeak: z.boolean(),
    }),
    budget: z.object({
      enabled: z.boolean(),
    }),
    contextAnomaly: z.object({
      enabled: z.boolean(),
    }),
  }).volatile(),
  updateChannel: z.union([z.const('auto'), z.const('latest'), z.const('alpha')]).volatile(),
})

/** Reject stale or misspelled config keys before defaults can hide them. */
export function validateConfig(config: Config): void {
  const unknown = Object.keys(config).find(key =>
    key !== 'path' && key !== 'pricingUrl' && key !== 'pricingUrlDomestic'
    && key !== 'pricingUrlOverseas' && key !== 'pricingRegion'
    && key !== 'recordCompaction' && key !== 'recordAux'
    && key !== 'sidebarPinned' && key !== 'sidebarSummaryEnabled' && key !== 'settingsSectionEnabled'
    && key !== 'contextHealthEnabled'
    && key !== 'requestPoolLimit'
    && key !== 'quota'
    && key !== 'contextHealth'
    && key !== 'budget'
    && key !== 'agentToolEnabled'
    && key !== 'excludedCostProviders'
    && key !== 'providerCostMultipliers'
    && key !== 'peakRules'
    && key !== 'alerts'
    && key !== 'updateChannel')
  if (unknown !== undefined) {
    throw new Error(`TokenUsageConfig: unknown key "${unknown}"`)
  }
  const path = readVolatile(config.path)
  if (path !== undefined && (typeof path !== 'string' || path.length === 0)) {
    throw new Error('TokenUsageConfig: "path" must be a non-empty string')
  }
  if (config.pricingUrl !== undefined && (typeof config.pricingUrl !== 'string' || config.pricingUrl.length === 0)) {
    throw new Error('TokenUsageConfig: "pricingUrl" must be a non-empty string')
  }
  if (config.pricingUrlDomestic !== undefined
      && (typeof config.pricingUrlDomestic !== 'string' || config.pricingUrlDomestic.length === 0)) {
    throw new Error('TokenUsageConfig: "pricingUrlDomestic" must be a non-empty string')
  }
  if (config.pricingUrlOverseas !== undefined
      && (typeof config.pricingUrlOverseas !== 'string' || config.pricingUrlOverseas.length === 0)) {
    throw new Error('TokenUsageConfig: "pricingUrlOverseas" must be a non-empty string')
  }
  const pricingRegion = readVolatile(config.pricingRegion)
  if (pricingRegion !== undefined
      && pricingRegion !== 'domestic' && pricingRegion !== 'overseas') {
    throw new Error('TokenUsageConfig: "pricingRegion" must be "domestic" or "overseas"')
  }
  if (config.recordCompaction !== undefined && typeof config.recordCompaction !== 'boolean') {
    throw new Error('TokenUsageConfig: "recordCompaction" must be a boolean')
  }
  if (config.recordAux !== undefined && typeof config.recordAux !== 'boolean') {
    throw new Error('TokenUsageConfig: "recordAux" must be a boolean')
  }
  const sidebarPinned = readVolatile(config.sidebarPinned)
  if (sidebarPinned !== undefined && typeof sidebarPinned !== 'boolean') {
    throw new Error('TokenUsageConfig: "sidebarPinned" must be a boolean')
  }
  const sidebarSummaryEnabled = readVolatile(config.sidebarSummaryEnabled)
  if (sidebarSummaryEnabled !== undefined && typeof sidebarSummaryEnabled !== 'boolean') {
    throw new Error('TokenUsageConfig: "sidebarSummaryEnabled" must be a boolean')
  }
  const settingsSectionEnabled = readVolatile(config.settingsSectionEnabled)
  if (settingsSectionEnabled !== undefined && typeof settingsSectionEnabled !== 'boolean') {
    throw new Error('TokenUsageConfig: "settingsSectionEnabled" must be a boolean')
  }
  const contextHealthEnabled = readVolatile(config.contextHealthEnabled)
  if (contextHealthEnabled !== undefined && typeof contextHealthEnabled !== 'boolean') {
    throw new Error('TokenUsageConfig: "contextHealthEnabled" must be a boolean')
  }
  const agentToolEnabled = readVolatile(config.agentToolEnabled)
  if (agentToolEnabled !== undefined && typeof agentToolEnabled !== 'boolean') {
    throw new Error('TokenUsageConfig: "agentToolEnabled" must be a boolean')
  }
  const requestPoolLimit = readVolatile(config.requestPoolLimit)
  if (requestPoolLimit !== undefined
      && (typeof requestPoolLimit !== 'number' || !Number.isInteger(requestPoolLimit)
        || requestPoolLimit < REQUEST_POOL_LIMIT_MIN || requestPoolLimit > REQUEST_POOL_LIMIT_MAX)) {
    throw new Error(
      `TokenUsageConfig: "requestPoolLimit" must be an integer within ${String(REQUEST_POOL_LIMIT_MIN)}–${String(REQUEST_POOL_LIMIT_MAX)}`,
    )
  }
  if (config.quota !== undefined) {
    if (typeof config.quota !== 'object' || config.quota === null) {
      throw new Error('TokenUsageConfig: "quota" must be an object')
    }
    const quotaUnknown = Object.keys(config.quota).find(key => key !== 'enabled' && key !== 'intervalSec')
    if (quotaUnknown !== undefined) {
      throw new Error(`TokenUsageConfig: unknown quota key "${quotaUnknown}"`)
    }
    const { enabled, intervalSec } = config.quota
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      throw new Error('TokenUsageConfig: quota "enabled" must be a boolean')
    }
    if (intervalSec !== undefined
        && (!Number.isFinite(intervalSec) || intervalSec < 15 || intervalSec > 3600)) {
      throw new Error('TokenUsageConfig: quota "intervalSec" must be a number within 15–3600')
    }
  }
  if (config.contextHealth !== undefined) {
    if (typeof config.contextHealth !== 'object' || config.contextHealth === null) {
      throw new Error('TokenUsageConfig: "contextHealth" must be an object')
    }
    const chUnknown = Object.keys(config.contextHealth).find(key =>
      key !== 'workingSetGraceTurns'
      && key !== 'materialityMinSteadyTurns'
      && key !== 'materialityMaxEffectivePressure'
      && key !== 'materialityMinWasteAmount')
    if (chUnknown !== undefined) {
      throw new Error(`TokenUsageConfig: unknown contextHealth key "${chUnknown}"`)
    }
    const {
      workingSetGraceTurns,
      materialityMinSteadyTurns,
      materialityMaxEffectivePressure,
      materialityMinWasteAmount,
    } = config.contextHealth
    if (workingSetGraceTurns !== undefined
        && (!Number.isInteger(workingSetGraceTurns)
          || workingSetGraceTurns < WORKING_SET_GRACE_MIN
          || workingSetGraceTurns > WORKING_SET_GRACE_MAX)) {
      throw new Error(
        `TokenUsageConfig: contextHealth "workingSetGraceTurns" must be an integer within ${String(WORKING_SET_GRACE_MIN)}–${String(WORKING_SET_GRACE_MAX)}`,
      )
    }
    if (materialityMinSteadyTurns !== undefined
        && (typeof materialityMinSteadyTurns !== 'number'
          || !Number.isFinite(materialityMinSteadyTurns)
          || materialityMinSteadyTurns < 0)) {
      throw new Error('TokenUsageConfig: contextHealth "materialityMinSteadyTurns" must be a non-negative number')
    }
    if (materialityMaxEffectivePressure !== undefined
        && (typeof materialityMaxEffectivePressure !== 'number'
          || !Number.isFinite(materialityMaxEffectivePressure)
          || materialityMaxEffectivePressure < 0
          || materialityMaxEffectivePressure > 1)) {
      throw new Error('TokenUsageConfig: contextHealth "materialityMaxEffectivePressure" must be a number within 0–1')
    }
    if (materialityMinWasteAmount !== undefined) {
      if (typeof materialityMinWasteAmount !== 'object' || materialityMinWasteAmount === null) {
        throw new Error('TokenUsageConfig: contextHealth "materialityMinWasteAmount" must be an object')
      }
      const wasteUnknown = Object.keys(materialityMinWasteAmount).find(key => key !== 'cny' && key !== 'usd')
      if (wasteUnknown !== undefined) {
        throw new Error(`TokenUsageConfig: unknown contextHealth.materialityMinWasteAmount key "${wasteUnknown}"`)
      }
      const { cny, usd } = materialityMinWasteAmount
      if (cny !== undefined && (typeof cny !== 'number' || !Number.isFinite(cny) || cny < 0)) {
        throw new Error('TokenUsageConfig: contextHealth.materialityMinWasteAmount "cny" must be a non-negative number')
      }
      if (usd !== undefined && (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0)) {
        throw new Error('TokenUsageConfig: contextHealth.materialityMinWasteAmount "usd" must be a non-negative number')
      }
    }
  }
  validateBudgetConfig(readVolatile(config.budget))
  validateAlertsConfig(readVolatile(config.alerts))
  const excludedCostProviders = readVolatile(config.excludedCostProviders)
  if (excludedCostProviders !== undefined) {
    if (!Array.isArray(excludedCostProviders)
        || excludedCostProviders.some(item => typeof item !== 'string' || item.length === 0)) {
      throw new Error('TokenUsageConfig: "excludedCostProviders" must be an array of non-empty strings')
    }
  }
  validateProviderCostMultipliers(readVolatile(config.providerCostMultipliers))
  validatePeakRulesConfig(readVolatile(config.peakRules))
  const updateChannel = readVolatile(config.updateChannel)
  if (updateChannel !== undefined && updateChannel !== 'auto' && updateChannel !== 'latest' && updateChannel !== 'alpha') {
    throw new Error('TokenUsageConfig: "updateChannel" must be "auto", "latest", or "alpha"')
  }
}

/**
 * Resolve the data directory: an explicit `path` wins; otherwise
 * `$DSH_HOME/token-usage` (a blank `$DSH_HOME` counts as unset), else
 * `~/.dsh/token-usage`.
 */
export function resolveDataDir(configPath: string | undefined): string {
  if (configPath !== undefined) return configPath
  const envHome = process.env.DSH_HOME
  const base = typeof envHome === 'string' && envHome.trim() !== ''
    ? envHome
    : join(homedir(), '.dsh')
  return join(base, 'token-usage')
}

export const name = 'token-usage'
export const inject = ['sessions', 'sessionPersistence']

/**
 * Coalescing window for pricing re-sync requests. Startup arrives as several
 * near-simultaneous requests (the entry-config fallback and the settings
 * attach's change callback, order not guaranteed); collapsing them into one
 * fetch means a restart logs a single "pricing sync" line at the effective
 * URL even when the user picked a region.
 */
const PRICING_SYNC_COALESCE_MS = 250

/**
 * Startup grace period: within it, a re-published section that resolves to the
 * URL the startup already synced is not fetched again. The file settings
 * provider can re-commit the same section during boot (a watcher reconcile),
 * and such a transient must never turn one startup sync into two.
 */
const PRICING_SYNC_STARTUP_GRACE_MS = 5_000

/** Backoff delays for automatic retries when startup/background cloud pricing sync fails. */
const PRICING_SYNC_RETRY_DELAYS_MS = [5_000, 15_000, 60_000] as const

/** Short upper bound that first-read routes wait for an in-flight sync when no local mirror exists yet. */
const PRICING_FIRST_READ_WAIT_MS = 1_500

/** The settings namespace this plugin serves; its browser card spells the same string. */
export const TOKEN_USAGE_NS = 'token-usage'

/**
 * The settings-facing subset of the config: the data directory and the mirror
 * region pick. `pricingUrlDomestic` / `pricingUrlOverseas` stay
 * composition-entry keys — the plugin still honors them from cordis.yml for
 * self-maintained forks, but a user-facing card should not restate raw feed
 * URLs. A descriptive line about this section lives in the card's copy, not
 * in the document.
 */
export interface SectionConfig {
  /** Data directory; resolved through `resolveDataDir` when absent. */
  path?: string
  /** Mirror to pull when no explicit `pricingUrl` is set: `domestic` (default) or `overseas`. */
  pricingRegion?: 'domestic' | 'overseas'
}

/** The section-shaped view of a config: absent keys stay absent
 * (`exactOptionalPropertyTypes`); volatile fields resolve at call time. */
function sectionOf(config: Config): SectionConfig {
  const path = readVolatile(config.path)
  const pricingRegion = readVolatile(config.pricingRegion)
  return {
    ...(path === undefined ? {} : { path }),
    ...(pricingRegion === undefined ? {} : { pricingRegion }),
  }
}

/** Minimal `ctx.agents` face for O(1) open-turn projection reads (DSH 0.2.2+). */
interface AgentsTurnBoundaryLike {
  turnBoundaryOf?(session: Session): { readonly openTurnStartSeq: number | null }
}

/** Live facts a section write is vetted against. */
export interface SectionGuard {
  /** Directory currently in force; undefined before the first start. */
  runningDir: string | undefined
  /** Sessions mid-conversation (an open turn) at validation time. */
  interactingSessions: number
}

/**
 * Count the sessions still mid-conversation: a session whose event log ends
 * inside an open turn (its last turn event is a `turn/start` with no closing
 * `turn/end`). Existence alone must not count — an idle open tab stays in the
 * store while its conversation ended, and events only append while a turn is
 * open, which is exactly the window that makes a migration unsafe.
 * Callers pass each session's `snapshotEvents()` snapshot so this stays a
 * plain duck type.
 * @param eventLogs - each live session's event snapshot (order irrelevant).
 * @returns how many of them are mid-conversation right now.
 */
export function countInteractingSessions(eventLogs: readonly (readonly { type: string }[])[]): number {
  let interacting = 0
  for (const events of eventLogs) {
    // The turn a log ends in is the one that matters; scan back to its edge.
    for (let i = events.length - 1; i >= 0; i--) {
      const type = events[i]?.type
      if (type === 'turn/start') {
        interacting++
        break
      }
      if (type === 'turn/end') break
    }
  }
  return interacting
}

/**
 * The refusal facts of one would-be directory save: `blocked` says the
 * section validator would refuse that save right now (a directory change
 * while any session is mid-conversation), `interactingSessions` counts those
 * sessions for the card's notice. The write veto ({@link validateSectionChange})
 * and the browser card's pre-save check (the `dir-guard` route) both answer
 * through this function, so the two can never disagree.
 * @param proposed - the stored path the save would land (`undefined` when the
 * save clears the override back to the default location).
 * @param guard - the running directory and mid-conversation session count.
 * @returns the verdict the card renders.
 */
export function directoryGuard(proposed: string | undefined, guard: SectionGuard): DirectoryGuardView {
  if (guard.runningDir === undefined) return { blocked: false, interactingSessions: guard.interactingSessions }
  if (resolveDataDir(proposed) === guard.runningDir) return { blocked: false, interactingSessions: guard.interactingSessions }
  return { blocked: guard.interactingSessions > 0, interactingSessions: guard.interactingSessions }
}

const MAX_LIVE_RECORD_SESSIONS = 64
const MAX_LIVE_RECORDS_PER_SESSION = 400

class TokenUsageCoreHostService extends Service implements TokenUsageCoreService {
  constructor(
    ctx: Context,
    private readonly impl: TokenUsageCoreService,
  ) {
    super(ctx, 'tokenUsageCore')
  }

  getDataDir(): string {
    return this.impl.getDataDir()
  }

  getCurrency(): DisplayCurrency {
    return this.impl.getCurrency()
  }

  getSessionMetaStore(): SessionMetaStore | undefined {
    return this.impl.getSessionMetaStore()
  }

  getPricingContext() {
    return this.impl.getPricingContext()
  }

  getSessionLiveRecords(sessionId: string): Promise<readonly UsageRecord[]> {
    return this.impl.getSessionLiveRecords(sessionId)
  }

  isSessionStreaming(sessionId: string): boolean {
    return this.impl.isSessionStreaming(sessionId)
  }

  persistSessionContextHealth(sessionId: string, summary: ContextHealthRollupSummary): Promise<void> {
    return this.impl.persistSessionContextHealth(sessionId, summary)
  }

  getLegacyContextHealthConfig(): LegacyContextHealthConfig {
    return this.impl.getLegacyContextHealthConfig()
  }

  registerContextHealthProvider(provider: ContextHealthProvider): () => void {
    return this.impl.registerContextHealthProvider(provider)
  }

  registerQuotaProvider(provider: QuotaSnapshotProvider): () => void {
    return this.impl.registerQuotaProvider(provider)
  }

  onInvalidated(listener: () => void): () => void {
    return this.impl.onInvalidated(listener)
  }
}

export function apply(ctx: Context, config: Config = {}) {
  validateConfig(config)
  // The plugin's named logger: every diagnostic joins the framework's log
  // pipeline instead of raw console output (the Cordis logging service).
  // Also tolerates object-shaped loggers supplied by offline verification hosts
  // such as `dsh-go`'s `sdk/plugin-kit/bin/check.mjs --load`.
  const rawLogger = (ctx as unknown as { logger?: unknown }).logger
  const logger: LoggerLike = typeof rawLogger === 'function'
    ? (rawLogger as (scope: string) => LoggerLike)('token-usage')
    : (rawLogger !== undefined && rawLogger !== null ? rawLogger as LoggerLike : consoleLogger)
  const currentConfig = (): Config => (ctx.fiber?.config as Config | undefined) ?? config

  // Offline verification host (`check.mjs --load`) does not populate Cordis's
  // `sessions` / `sessionPersistence` services because it skips static `inject`.
  // Mount only the read-only `dshGo` native surfaces in empty mode and return
  // without touching disk or scheduling background work.
  if (ctx.sessions === undefined || ctx.sessionPersistence === undefined) {
    ctx.inject(['dshGo'], (dshGoCtx) => {
      const bridge = (dshGoCtx as unknown as { dshGo?: DshGoBridge }).dshGo
      if (bridge === undefined) return
      const mount = () => mountDshGo(bridge, {
        isOfflineCheck: true,
        dir: () => resolveDataDir(sectionOf(currentConfig()).path),
        currency: () => currencyOfRegion(sectionOf(currentConfig()).pricingRegion),
        excludedCostProviders: () => new Set(),
        providerCostMultipliers: () => new Map(),
        peakRules: () => [],
        readQuotaOverview: () => Promise.resolve({ status: 'disabled', intervalSec: 60 }),
        onUsageRecorded: () => () => {},
        onInvalidated: () => () => {},
        logger,
      })
      if (typeof dshGoCtx.effect === 'function') {
        dshGoCtx.effect(mount, 'token-usage: dsh-go native surface (offline check)')
      } else {
        mount()
      }
    })
    return
  }

  const updateChecker = createUpdateChecker({
    logger,
    updateChannel: () => readVolatile(currentConfig().updateChannel) ?? 'auto',
  })
  if (config.quota !== undefined) {
    logger.warn(
      '[token-usage] config.quota on the main entry is deprecated and has no effect; '
      + 'toggle the "token-usage-quota" component in Plugins or move settings to the "token-usage-quota" entry.',
    )
  }

  // Live open-turn tracking: when `ctx.agents.turnBoundaryOf` is available,
  // read the projection in O(1); otherwise maintain an incremental Set from
  // `turn/start` / `turn/end` events without calling `session.snapshotEvents()`.
  const openTurns = new Set<string>()
  const readTurnBoundaryOf = (): ((session: Session) => { readonly openTurnStartSeq: number | null }) | undefined => {
    const agents = ctx.get?.('agents') as AgentsTurnBoundaryLike | undefined
    return typeof agents?.turnBoundaryOf === 'function' ? agents.turnBoundaryOf.bind(agents) : undefined
  }
  {
    const turnBoundaryOf = readTurnBoundaryOf()
    if (turnBoundaryOf !== undefined) {
      for (const session of ctx.sessions.list()) {
        if (typeof session.id !== 'string') continue
        if (turnBoundaryOf(session).openTurnStartSeq !== null) openTurns.add(session.id)
      }
    }
  }
  const countLiveInteractingSessions = (): number => {
    const sessions = ctx.sessions.list()
    const turnBoundaryOf = readTurnBoundaryOf()
    if (turnBoundaryOf !== undefined) {
      let interacting = 0
      for (const session of sessions) {
        if (turnBoundaryOf(session).openTurnStartSeq !== null) interacting++
      }
      return interacting
    }
    const liveIds = new Set<string>()
    for (const session of sessions) {
      if (typeof session.id === 'string') liveIds.add(session.id)
    }
    for (const id of openTurns) {
      if (!liveIds.has(id)) openTurns.delete(id)
    }
    return openTurns.size
  }
  // The live entry config (`currentConfig`) is declared above so offline checks
  // and full runtime share the same reader.
  let contextHealthProvider: ContextHealthProvider | undefined
  let quotaProvider: QuotaSnapshotProvider | undefined
  const invalidationListeners = new Set<() => void>()
  const usageRecordedListeners = new Set<(sessionId?: string) => void>()
  const notifyUsageRecorded = (sessionId?: string): void => {
    for (const listener of [...usageRecordedListeners]) {
      try {
        listener(sessionId)
      } catch (error: unknown) {
        logger.warn('[token-usage] usage-recorded listener failed:', error)
      }
    }
  }
  const notifyInvalidated = (): void => {
    contextHealthProvider?.clear()
    for (const listener of [...invalidationListeners]) {
      try {
        listener()
      } catch (error: unknown) {
        logger.warn('[token-usage] invalidation listener failed:', error)
      }
    }
  }
  const isContextHealthEnabled = (): boolean => contextHealthProvider?.isEnabled() === true
  const isAgentToolEnabled = (): boolean => readVolatile(currentConfig().agentToolEnabled) === true
  // Synchronous in-memory live usage buffer per session (bounded LRU):
  // bridges the gap between `session/event` observation and `UsageLog`'s async
  // JSONL append queue so `agent/pre-step` reads never lag by one step.
  const liveSessionRecords = new Map<string, UsageRecord[]>()
  const bufferLiveRecord = (record: UsageRecord): void => {
    const sid = record.sessionId
    if (sid === '') return
    let bucket = liveSessionRecords.get(sid)
    if (bucket === undefined) {
      bucket = []
      liveSessionRecords.set(sid, bucket)
      while (liveSessionRecords.size > MAX_LIVE_RECORD_SESSIONS) {
        const oldest = liveSessionRecords.keys().next().value
        if (oldest === undefined) break
        liveSessionRecords.delete(oldest)
      }
    } else {
      // Refresh LRU order.
      liveSessionRecords.delete(sid)
      liveSessionRecords.set(sid, bucket)
    }
    const existingIdx = bucket.findIndex(item => item.requestId === record.requestId)
    if (existingIdx >= 0) {
      bucket[existingIdx] = record
    } else {
      bucket.push(record)
      if (bucket.length > MAX_LIVE_RECORDS_PER_SESSION) {
        bucket.splice(0, bucket.length - MAX_LIVE_RECORDS_PER_SESSION)
      }
    }
  }
  // The section source, as a thunk: reads see the current resolution at
  // call time, so both the pricing region and the data directory follow a
  // stored edit the moment the loader commits it.
  const sectionSource: () => SectionConfig = () => sectionOf(currentConfig())
  // The directory, log, and metadata index currently in force. Registrations
  // below read them per event and per request, so a settings-driven move
  // swaps the running directory without re-registering anything.
  let current: { dir: string; log: UsageLog; meta: SessionMetaStore; names: ProviderNameStore } | undefined
  /** Last provider directory this process could read. A bypass callback
   * often runs after the llm context has gone inactive, and touching the
   * service then throws; the refresh below keeps this snapshot instead. */
  let namedProviders: readonly { provider: string; displayName?: string }[] = []
  /** Replaced while the llm service is attached. Never throws. */
  let refreshNamedProviders: () => void = () => {}
  /** Returns currently registered/active provider route ids from `llm.listProviders()`. */
  let readActiveProviders: () => readonly string[] | undefined = () => undefined
  /** When the provider directory was last read. Every recorded row asks for
   * the display names, so the host directory is consulted at most once per
   * interval instead of once per request. */
  let namedProvidersAt = 0
  const PROVIDER_REFRESH_MS = 1_000
  /** Snapshot display names. With `only`, just the route keys a new row named.
   * `force` reads the directory right away — the startup and the llm attach
   * path use it so a rename lands on disk without waiting for a request. */
  const rememberProviderNames = (only?: readonly string[], force = false): void => {
    const target = current
    if (target === undefined || target.dir === relocatingSourceDir) return
    const store = target.names
    const now = Date.now()
    if (force || now - namedProvidersAt >= PROVIDER_REFRESH_MS) {
      namedProvidersAt = now
      refreshNamedProviders()
    }
    const patch: Record<string, string> = {}
    for (const entry of namedProviders) {
      if (typeof entry.displayName !== 'string' || entry.displayName === '') continue
      if (only !== undefined && !only.includes(entry.provider)) continue
      patch[entry.provider] = entry.displayName
    }
    if (Object.keys(patch).length === 0) return
    void store.upsert(patch).catch((error: unknown) => {
      logger.warn('[token-usage] provider name upsert failed:', error)
    })
  }
  // Serialized relocations: a move runs to settlement before the next begins,
  // so two quick edits cannot interleave two migrations of the same files.
  let relocating: Promise<void> = Promise.resolve()
  // Latest requested target directory (tracks rapid A -> B -> A switches while
  // the first relocation is still running).
  let desiredDir: string | undefined
  // Non-undefined while a relocation is actively copying/cleaning this source
  // directory, blocking concurrent manual full-syncs and late background writes
  // to the outgoing source directory.
  let relocatingSourceDir: string | undefined
  // Live migration progress, polled by the browser card while a move runs.
  let migration: MigrationProgress | undefined
  // Live full-sync state, polled by the browser card while a manual scan runs.
  // The default `idle` means "never triggered" (or "the last run settled and
  // the card cleared it"); a card opening this section does not auto-clear
  // a terminal `done` / `failed` — those linger so the user can read the
  // result, and the next `triggerFullSync` overwrites them.
  let fullSyncStatus: FullSyncView = { status: 'idle' }
  // At most one manual scan at a time: a second POST returns 409 and the card
  // shows the button as disabled until the running scan settles.
  let fullSyncRunning = false
  let fullSyncPromise: Promise<void> | undefined

  /**
   * The directory currently in force; before the first start it resolves
   * through the section source, matching the directory `start` is about to
   * open (and the one the startup pricing sync targets).
   */
  const currentDir = (): string => current?.dir ?? resolveDataDir(sectionSource().path)

  /**
   * The startup chain: the first-run history sync and the marker writes
   * that follow it. A relocation waits for it — the chain writes the sync
   * markers into the directory it started in, and a marker written after
   * the copy would leave the source with a file the target never received.
   * The source would then keep a stale copy and never be emptied.
   */
  let startup: Promise<void> = Promise.resolve()

  /**
   * Move the running data directory as a two-phase commit: refuse while any
   * session is live (their events append to the source mid-copy), copy every
   * owned file verbatim with size verification, flip the running directory,
   * and only then remove the source files that verifiably landed. A failure
   * at any point leaves the source intact — data exists in both places or
   * only in the source, never only in the target.
   * @param nextDir - the resolved directory to move to.
   */
  const relocateTo = async (nextDir: string): Promise<void> => {
    const previous = current
    if (previous === undefined || previous.dir === nextDir || await isSameDirectory(previous.dir, nextDir)) return

    // A mid-conversation session's events append to the source while the copy
    // runs; a copied file would then be stale the moment it lands. Refuse the
    // move and keep the current directory — the user lets the conversation
    // finish and retries.
    const interacting = countLiveInteractingSessions()
    if (interacting > 0) {
      throw new Error(`cannot move the data directory while ${String(interacting)} session(s) are mid-conversation; let them finish and save again`)
    }

    relocatingSourceDir = previous.dir
    try {
      await withPricingDirectoryMigration(previous.dir, nextDir, async () => {
        // Quiesce the source: drain queued appends so the files on disk are final.
        await previous.log.flush()
        // The metadata index writes on its own queue; drain it too, so the
        // sessions.json that migrates is final.
        await previous.meta.flush()
        await previous.names.flush()
        // The startup chain writes the sync markers into the directory it
        // started in. It must finish before the copy: a marker written
        // afterwards lands in the source only, and the size check would then
        // refuse to delete it — the source directory would keep a stale
        // marker and never be emptied.
        await startup
        await fullSyncPromise
        // Drain context-health telemetry ledgers (image compressions & advisories)
        // right before copying so queued appends land in the source before the
        // snapshot is taken and never create orphan files after cleanup.
        await contextHealthProvider?.flushLogs?.()

        await withRollupLock(previous.dir, async () => {
          migration = { phase: 'copying', done: 0, total: 0 }
          const report = (progress: MigrationProgress): void => {
            migration = { ...progress }
            logger.info(`[token-usage] moving ${String(progress.done)}/${String(progress.total)} (${progress.phase})`)
          }
          // Phase 1: copy everything, verbatim. An existing same-named target file
          // wins (live data or a user placement); a failure aborts before the flip.
          await copyData(previous.dir, nextDir, report)

          // Phase 2: flip the running configuration. A fresh log knows the rows the
          // target already holds, so post-flip events dedupe against them; a fresh
          // metadata index points at the copied sessions.json (mtime-stamped).
          const log = new UsageLog(nextDir, logger)
          await log.scan()
          const moved = await log.refileByEventDay()
          current = { dir: nextDir, log, meta: new SessionMetaStore(nextDir, logger), names: new ProviderNameStore(nextDir, logger) }
          rememberProviderNames(undefined, true)
          associations.directoryChanged()
          customPricing.directoryChanged()
          liveSessionRecords.clear()
          notifyInvalidated()
          budgetGuard.clear()
          clearRecordCache(previous.dir)
          clearCacheSurvivalStore(previous.dir)
          if (moved > 0) invalidateDerivedState(nextDir)
          void warmRecordCache(nextDir, undefined, logger)

          // Phase 3: remove the source files that verifiably landed, then the
          // emptied directory. Nothing unknown is touched.
          migration = { phase: 'cleaning', done: 0, total: 0 }
          const result = await cleanSource(previous.dir, nextDir, report, logger)
          migration = undefined
          logger.info(`[token-usage] data directory moved to ${nextDir} (${String(result.cleaned)} files relocated)`)
        })
      })
    } finally {
      relocatingSourceDir = undefined
      migration = undefined
    }
    // A download bound to the old directory is now stale. Refresh after the
    // pause ends, so a first mirror or simultaneous region edit reaches the
    // directory that is actually in force.
    syncPricing({ scheduleRetry: true })
    refreshBudgetGuardIfNeeded()
  }

  // The feed URL the latest dispatch targeted; the startup gate reads only
  // its presence (the first sync has gone out), not the URL itself.
  let lastSyncedUrl: string | undefined
  // Coalescing handle for post-startup volatile edits so rapid bursts collapse
  // into one fetch at the latest effective URL.
  let pendingSync: ReturnType<typeof setTimeout> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryAttempt = 0
  let disposed = false
  const clearRetryTimer = (): void => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
  }
  // Within this window a section re-published to an already-synced URL is a
  // boot transient, not an edit, and must not re-fetch.
  const startupUntil = Date.now() + PRICING_SYNC_STARTUP_GRACE_MS

  /**
   * The effective URL inputs: the composition URL overrides and explicit
   * `pricingUrl`, plus the settings-resolved region pick. The section's URL
   * fields are composition-only now the card exposes just the switch, so
   * they ride on `config`; only `pricingRegion` crosses the settings wire
   * into the URL resolution (`path` is a directory concern, not a URL one).
   * Conditional spreads keep absent keys absent under
   * `exactOptionalPropertyTypes`.
   */
  const effectiveInput = (): PricingSourceInput => ({
    ...(config.pricingUrlDomestic !== undefined ? { pricingUrlDomestic: config.pricingUrlDomestic } : {}),
    ...(config.pricingUrlOverseas !== undefined ? { pricingUrlOverseas: config.pricingUrlOverseas } : {}),
    ...(sectionSource().pricingRegion !== undefined ? { pricingRegion: sectionSource().pricingRegion } : {}),
    ...(config.pricingUrl !== undefined ? { pricingUrl: config.pricingUrl } : {}),
  })

  /**
   * Refresh the cloud pricing mirror at the currently resolved feed URL(s):
   * preferred region first with automatic fallback to the alternate official
   * mirror when no explicit `pricingUrl` override is set. On failure under the
   * default official source, seeds the bundled snapshot only when no local
   * mirror file exists yet so fresh installs never stall on `Unknown` pricing.
   */
  const pricingSyncs = new Map<string, { dir: string; task: Promise<CloudSyncResult> }>()
  const runPricingSync = (options?: { scheduleRetry?: boolean }): Promise<CloudSyncResult> => {
    const input = effectiveInput()
    const urls = resolvePricingUrls(input)
    const primaryUrl = urls[0]!
    const dir = currentDir()
    const urlsKey = JSON.stringify(urls)
    const key = JSON.stringify([dir, urls])
    const running = pricingSyncs.get(key)
    if (running !== undefined) return running.task
    lastSyncedUrl = primaryUrl
    const isCurrent = (): boolean => !disposed
      && currentDir() === dir
      && JSON.stringify(resolvePricingUrls(effectiveInput())) === urlsKey
    const task = syncCloudPricing(dir, urls, isCurrent, logger)
      .then(async (result) => {
        retryAttempt = 0
        clearRetryTimer()
        if (!disposed && currentDir() === dir) {
          const context = await readPricingContext(dir, logger, effectivePeakRules(), effectiveProviderPricingAliases())
          if (!disposed && currentDir() === dir) {
            budgetGuard.invalidateChangedPricing(context)
            refreshBudgetGuardIfNeeded()
            notifyInvalidated()
          }
        }
        logger.info(`[token-usage] pricing sync (${primaryUrl}): version ${result.version} (${result.models} models, ${result.aliasPatterns} alias patterns, USD rate ${result.usdExchangeRate})`)
        return result
      })
      .catch(async (error: unknown) => {
        // Offline or a slow network must never break the plugin: retain any
        // existing mirror, seed the bundled official snapshot on a fresh
        // default-source install, and retry with bounded backoff when requested.
        logger.warn('[token-usage] pricing sync failed:', error instanceof Error ? error.message : String(error))
        if (!disposed && !(error instanceof AssociationError) && currentDir() === dir) {
          if (usesDefaultPricingSource(effectiveInput())) {
            const seeded = await seedBundledPricingIfMissing(
              dir,
              logger,
              () => !disposed && currentDir() === dir && usesDefaultPricingSource(effectiveInput()),
            )
            if (seeded && !disposed && currentDir() === dir) {
              const context = await readPricingContext(dir, logger, effectivePeakRules(), effectiveProviderPricingAliases())
              if (!disposed && currentDir() === dir) {
                budgetGuard.invalidateChangedPricing(context)
                refreshBudgetGuardIfNeeded()
                notifyInvalidated()
              }
            }
          }
          if (options?.scheduleRetry === true && retryAttempt < PRICING_SYNC_RETRY_DELAYS_MS.length) {
            const delayMs = PRICING_SYNC_RETRY_DELAYS_MS[retryAttempt++]!
            clearRetryTimer()
            retryTimer = setTimeout(() => {
              retryTimer = undefined
              if (!disposed) syncPricing({ scheduleRetry: true })
            }, delayMs)
            retryTimer.unref?.()
          }
        }
        throw error
      })
      .finally(() => { pricingSyncs.delete(key) })
    pricingSyncs.set(key, { dir, task })
    return task
  }
  const syncPricing = (options?: { scheduleRetry?: boolean }): void => {
    void runPricingSync(options).catch(() => {})
  }

  /**
   * Ensure a first-launch stats/pricing read does not flash `pricing-unavailable`
   * while the startup fetch is still in flight: fast-returns when the mirror
   * file already exists, otherwise waits briefly for any in-flight sync on
   * `dir` and seeds the bundled snapshot on timeout when using default sources.
   */
  const ensurePricingReady = async (dir: string): Promise<void> => {
    const mirrorPath = join(dir, PRICING_CCSA_FILE)
    try {
      await access(mirrorPath)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return
    }
    const inFlight = [...pricingSyncs.values()].filter(entry => entry.dir === dir).map(entry => entry.task)
    if (inFlight.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.allSettled(inFlight),
          new Promise<void>(resolve => {
            timer = setTimeout(resolve, PRICING_FIRST_READ_WAIT_MS)
            timer.unref?.()
          }),
        ])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }
    try {
      await access(mirrorPath)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return
    }
    if (!disposed && currentDir() === dir && usesDefaultPricingSource(effectiveInput())) {
      await seedBundledPricingIfMissing(
        dir,
        logger,
        () => !disposed && currentDir() === dir && usesDefaultPricingSource(effectiveInput()),
      )
    }
  }

  /**
   * Request a refresh of the mirror at the currently effective URL. Two
   * constraints keep one restart to exactly one fetch:
   *
   * - **Startup gate**: once the first sync has been dispatched, every request
   *   until `PRICING_SYNC_STARTUP_GRACE_MS` passes is a boot transient (the
   *   settings attach's callback, the file provider's watcher reconcile, a
   *   transient value flap) and is dropped.
   * - **Coalescing**: bursts of requests collapse into one fetch at the latest
   *   effective URL, so post-startup edits re-sync at most once per burst.
   */
  const requestSync = (): void => {
    const nextUrl = resolvePricingUrls(effectiveInput())[0]
    if (lastSyncedUrl !== undefined && lastSyncedUrl === nextUrl && Date.now() < startupUntil) return
    if (pendingSync !== undefined) return
    retryAttempt = 0
    clearRetryTimer()
    pendingSync = setTimeout(() => {
      pendingSync = undefined
      syncPricing()
    }, PRICING_SYNC_COALESCE_MS)
  }
  // Drop queued sync/retry timers when this plugin's fiber disposes so no stray
  // fetch or seed write outlives a reload.
  ctx.effect(() => () => {
    disposed = true
    if (pendingSync !== undefined) clearTimeout(pendingSync)
    clearRetryTimer()
  }, 'token-usage: pricing sync coalescer')

  /**
   * Kick off one full scan over every persisted session log and stream the
   * live counts into {@link fullSyncStatus}. The scan is the same shape as
   * the one-shot startup sync (list + per-session read + UsageLog dedupe) — there is
   * no watermark shortcut here, so the user gets a guarantee that every
   * persisted request row the log does not yet hold will land. The run is
   * fire-and-forget: a second trigger while one is in flight returns
   * `{ started: false, reason: 'already-running' }` and the route answers
   * 409 so the card can keep its button disabled.
   */
  const buildHistoricalHealthEvaluator = async (dir: string) => {
    const provider = contextHealthProvider
    if (provider === undefined || !provider.isEnabled()) return undefined
    const pricing = await readPricingContext(dir, logger, effectivePeakRules(), effectiveProviderPricingAliases())
    const currency = currencyOfRegion(effectiveInput().pricingRegion)
    const costState: CostState = pricing.available ? 'ready' : 'pricing-unavailable'
    return ({ sessionId, events, records, agentPreset }: {
      sessionId: string
      events: readonly SessionEvent[]
      records: readonly UsageRecord[]
      agentPreset?: string
    }) => provider.evaluateHistoricalSession({
      sessionId,
      events: events as unknown as readonly SessionEventLike[],
      records,
      pricing,
      currency,
      costState,
      ...(agentPreset !== undefined ? { agentPreset } : {}),
    })
  }

  const triggerFullSync = (): FullSyncTrigger => {
    if (fullSyncRunning) return { started: false, reason: 'already-running' }
    if (relocatingSourceDir !== undefined || migration !== undefined) {
      return { started: false, reason: 'migration-in-progress' }
    }
    const target = current
    if (target === undefined) return { started: false, reason: 'already-running' }
    fullSyncRunning = true
    fullSyncStatus = { status: 'running', processed: 0, total: 0, added: 0, skipped: 0, removed: 0, failedSessions: 0 }
    fullSyncPromise = (isContextHealthEnabled()
      ? buildHistoricalHealthEvaluator(target.dir).catch(() => undefined)
      : Promise.resolve(undefined))
      .then(async (evaluateContextHealth) => {
        const result = await syncHistory({
          persistence: ctx.sessionPersistence,
          log: target.log,
          meta: target.meta,
          recordCompaction,
          ...(evaluateContextHealth !== undefined ? { evaluateContextHealth } : {}),
          onSessionFailure: (id, error) => {
            logger.warn(`[token-usage] session ${id} unreadable, skipped:`, error instanceof Error ? error.message : String(error))
          },
          onContextHealthFailure: (id, error) => {
            logger.warn(`[token-usage] session ${id} context health evaluation skipped:`, error instanceof Error ? error.message : String(error))
          },
        },
        (tick) => {
          // The route's status thunk reads `fullSyncStatus` by reference, so each
          // tick is visible to the next poll without any other wiring.
          fullSyncStatus = { status: 'running', ...tick }
        })
        if (evaluateContextHealth !== undefined && current?.dir === target.dir) {
          await markContextHealthSynced(target.dir).catch(() => undefined)
        }
        return result
      })
      .then(async (result) => {
        // `syncHistory` always emits a final tick at `processed: total`, but
        // we re-stamp the done state from the resolved result so the
        // `added` / `skipped` totals match the function's return exactly
        // (the last tick carries the in-loop counters; this stamp aligns
        // them with the result in case of any trailing read).
        const last = fullSyncStatus.status === 'running' ? fullSyncStatus
          : { processed: 0, total: 0, added: 0, skipped: 0, removed: 0, failedSessions: 0 }
        fullSyncStatus = {
          status: 'done',
          processed: last.processed,
          total: last.total,
          added: result.added,
          skipped: result.skipped,
          removed: result.removed,
          failedSessions: result.failedSessions,
          ...(result.ignoredImported !== undefined ? { ignoredImported: result.ignoredImported } : {}),
          ...(result.contextHealthScanned !== undefined ? { contextHealthScanned: result.contextHealthScanned } : {}),
        }
        // A manual scan usually backfills compactions this version just
        // learned to record (or rows a crash dropped): drop the derived
        // stats state so the next read aggregates over the appended rows.
        // Skip post-processing if the data directory relocated mid-scan so a
        // retired directory is never recreated.
        let moved = 0
        if (current?.dir === target.dir) {
          moved = await target.log.refileByEventDay()
          const reassigned = result.reassigned ?? 0
          if (result.added > 0 || result.removed > 0 || reassigned > 0 || moved > 0) invalidateDerivedState(target.dir)
          refreshBudgetGuardIfNeeded()
        }
        const reassigned = result.reassigned ?? 0
        if (moved > 0) {
          logger.info(`[token-usage] refiled ${String(moved)} rows onto event-day files`)
        }
        const reassignedNote = reassigned > 0 ? `, ${String(reassigned)} reassigned` : ''
        const importedNote = result.ignoredImported !== undefined ? `, ${String(result.ignoredImported)} DeepSeek chat imported events ignored` : ''
        const contextHealthNote = result.contextHealthScanned !== undefined ? `, ${String(result.contextHealthScanned)} sessions context-health scanned` : ''
        logger.info(`[token-usage] full sync done: ${String(result.added)} added, ${String(result.skipped)} skipped, ${String(result.removed)} removed${reassignedNote}${importedNote}${contextHealthNote}, ${String(result.failedSessions)} failed sessions`)
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        fullSyncStatus = { status: 'failed', error: message }
        logger.error('[token-usage] full sync failed:', error)
      })
      .finally(() => {
        fullSyncRunning = false
        fullSyncPromise = undefined
      })
    return { started: true }
  }

  const sessionTimingStore = new SessionTimingStore({
    sessions: () => ctx.sessions,
    persistence: () => ctx.sessionPersistence,
    isLiveSessionOpen: (session) => {
      const turnBoundaryOf = readTurnBoundaryOf()
      if (turnBoundaryOf === undefined) return undefined
      try {
        return turnBoundaryOf(session as Session).openTurnStartSeq !== null
      } catch {
        return undefined
      }
    },
  })

  ctx.on('session/event', (session: Session, event: SessionEvent) => {
    sessionTimingStore.observeEvent(session, event)
    if (!isOwnSessionEvent(session, event)) return
    if (event.type === 'turn/start') {
      openTurns.add(session.id)
      return
    }
    if (event.type === 'turn/end') {
      openTurns.delete(session.id)
    }
  })
  ;(ctx.on as (event: string, listener: (session: Session) => void) => void)('session/disposed', (session: Session) => {
    if (typeof session?.id === 'string') {
      openTurns.delete(session.id)
      sessionTimingStore.observeDisposed(session.id)
    }
  })

  ctx.inject(['llm'], (llmCtx) => {
    llmCtx.effect(() => {
      refreshNamedProviders = () => {
        try {
          const merged = new Map<string, { provider: string; displayName?: string; defaultBaseURL?: unknown }>()
          for (const entry of llmCtx.llm.listConfigurableProviders()) {
            if (typeof entry?.provider !== 'string' || entry.provider === '') continue
            merged.set(entry.provider, {
              provider: entry.provider,
              ...(typeof entry.displayName === 'string' && entry.displayName !== '' ? { displayName: entry.displayName } : {}),
              ...((entry as { defaultBaseURL?: unknown }).defaultBaseURL !== undefined
                ? { defaultBaseURL: (entry as { defaultBaseURL?: unknown }).defaultBaseURL } : {}),
            })
          }
          const activeList = typeof llmCtx.llm.listProviders === 'function'
            ? llmCtx.llm.listProviders()
            : undefined
          if (Array.isArray(activeList)) {
            for (const entry of activeList) {
              if (typeof entry?.id !== 'string' || entry.id === '') continue
              const existing = merged.get(entry.id)
              const activeName = typeof entry.name === 'string' && entry.name !== '' ? entry.name : undefined
              if (existing === undefined) {
                merged.set(entry.id, {
                  provider: entry.id,
                  ...(activeName !== undefined ? { displayName: activeName } : {}),
                })
              } else if (activeName !== undefined && existing.displayName === undefined) {
                existing.displayName = activeName
              }
            }
          }
          namedProviders = [...merged.values()]
        } catch {
          // Inactive context: the last snapshot still names the routes.
        }
      }
      readActiveProviders = () => {
        try {
          const list = typeof llmCtx.llm.listProviders === 'function'
            ? llmCtx.llm.listProviders()
            : undefined
          if (!Array.isArray(list)) return undefined
          const seen = new Set<string>()
          for (const entry of list) {
            if (typeof entry?.id === 'string' && entry.id !== '') seen.add(entry.id)
          }
          return [...seen]
        } catch {
          return undefined
        }
      }
      // The llm service is attached: read the directory right away, so the
      // names land on disk without waiting for the next recorded row.
      rememberProviderNames(undefined, true)
      return () => {
        refreshNamedProviders = () => {}
        readActiveProviders = () => undefined
        namedProviders = []
      }
    }, 'token-usage: provider directory')
  })

  /**
   * Live request observation for the conversation usage tab's request pool
   * (最新请求 / 实时请求). Registered independently of `recordAux` — the
   * pool is a display feature, not an auxiliary-billing one, so turning
   * auxiliary recording off must not silently disable it. The host always
   * ships the llm service, so the route always reports the `lifecycle`
   * capability.
   */
  const requestObserver = new RequestObserver(Date.now())
  ctx.inject(['llm'], (llmCtx) => {
    llmCtx.effect(() => requestObserver.attachLlm(llmCtx), 'token-usage: live request observer')
  })
  requestObserver.attachSessions(ctx)
  ctx.effect(() => () => requestObserver.dispose(), 'token-usage: live request observer dispose')

  const isSessionStreaming = (sessionId: string): boolean => requestObserver.snapshot([sessionId]).attempts.some(
    attempt => (attempt.state === 'waiting' || attempt.state === 'streaming') && attempt.auxKind === undefined,
  )

  const getSessionLiveRecords = async (sessionId: string): Promise<readonly UsageRecord[]> => {
    const dir = currentDir()
    const diskAll = await readCachedRecords(dir, undefined, logger).catch(() => [] as readonly UsageRecord[])
    const diskSession = diskAll.filter(r => r.sessionId === sessionId)
    const mem = liveSessionRecords.get(sessionId)
    if (mem === undefined || mem.length === 0) return diskSession
    const byId = new Map<string, UsageRecord>()
    for (const row of diskSession) byId.set(row.requestId, row)
    for (const row of mem) byId.set(row.requestId, row)
    return [...byId.values()].sort((a, b) => a.time - b.time)
  }

  const readExcludedCostProviders = (): readonly string[] | undefined => readVolatile(currentConfig().excludedCostProviders)
  const effectiveExcludedCostProviders = (): ReadonlySet<string> => excludedCostProviderSet(readExcludedCostProviders())
  let lastExcludedProviders = normalizeExcludedCostProviders(readExcludedCostProviders())
  const readProviderCostMultipliers = (): Readonly<Record<string, number>> | undefined => readVolatile(currentConfig().providerCostMultipliers)
  const effectiveProviderCostMultipliers = (): ReadonlyMap<string, number> => providerCostMultiplierMap(readProviderCostMultipliers())
  let lastProviderCostMultipliers = normalizeProviderCostMultipliers(readProviderCostMultipliers())
  const readPeakRules = (): readonly PeakRuleOverride[] | undefined => readVolatile(currentConfig().peakRules)
  const effectivePeakRules = (): readonly PeakRuleOverride[] => normalizePeakRulesConfig(readPeakRules())
  let lastPeakRules = normalizePeakRulesConfig(readPeakRules())

  let readPiAiSettings: () => unknown = () => undefined
  const effectiveProviderPricingAliases = (): Readonly<Record<string, string>> => {
    refreshNamedProviders()
    return inferProviderPricingAliases({
      piAiSettings: readPiAiSettings(),
      configurableProviders: namedProviders.map(entry => ({
        id: entry.provider,
        ...((entry as { defaultBaseURL?: unknown }).defaultBaseURL !== undefined
          ? { defaultBaseURL: (entry as { defaultBaseURL?: unknown }).defaultBaseURL } : {}),
      })),
    })
  }
  let lastProviderPricingAliasesSig: string | undefined
  const syncProviderTopologyChanges = (only?: readonly string[]): void => {
    namedProvidersAt = 0
    rememberProviderNames(only, true)
    const nextSig = JSON.stringify(effectiveProviderPricingAliases())
    if (nextSig !== lastProviderPricingAliasesSig) {
      lastProviderPricingAliasesSig = nextSig
      budgetGuard.clear()
      if (current !== undefined) {
        void invalidateSummary(current.dir).catch(error => logger.error('[token-usage] cannot invalidate rollup:', error))
      }
      refreshBudgetGuardIfNeeded()
    }
    notifyInvalidated()
  }

  new TokenUsageCoreHostService(ctx, {
    getDataDir: currentDir,
    getCurrency: () => currencyOfRegion(effectiveInput().pricingRegion),
    getSessionMetaStore: () => current?.meta,
    getPricingContext: () => readPricingContext(currentDir(), logger, effectivePeakRules(), effectiveProviderPricingAliases()),
    getSessionLiveRecords,
    isSessionStreaming,
    persistSessionContextHealth: async (sessionId, summary) => {
      const target = current
      if (target === undefined || target.dir === relocatingSourceDir) return
      const dir = target.dir
      await target.meta.upsert(sessionId, { contextHealth: summary }).catch((error: unknown) => {
        logger.warn('[token-usage] context health session-meta upsert failed:', error)
      })
      if (current?.dir !== dir || dir === relocatingSourceDir) return
      await patchRollupContextHealth(dir, sessionId, summary, logger).catch((error: unknown) => {
        logger.warn('[token-usage] context health rollup patch failed:', error)
      })
    },
    getLegacyContextHealthConfig: (): LegacyContextHealthConfig => {
      const cfg = currentConfig()
      const enabled = readVolatile(cfg.contextHealthEnabled)
      return {
        ...(enabled !== undefined ? { enabled } : {}),
        ...(cfg.contextHealth !== undefined ? { config: cfg.contextHealth } : {}),
      }
    },
    registerContextHealthProvider: (provider: ContextHealthProvider) => {
      contextHealthProvider = provider
      return () => {
        if (contextHealthProvider === provider) {
          contextHealthProvider = undefined
        }
      }
    },
    registerQuotaProvider: (provider: QuotaSnapshotProvider) => {
      quotaProvider = provider
      return () => {
        if (quotaProvider === provider) {
          quotaProvider = undefined
        }
      }
    },
    onInvalidated: (listener: () => void) => {
      invalidationListeners.add(listener)
      return () => { invalidationListeners.delete(listener) }
    },
  })

  const budgetGuard = new BudgetGuard({
    dir: currentDir,
    config: () => readVolatile(currentConfig().budget),
    currency: () => currencyOfRegion(effectiveInput().pricingRegion),
    excludedCostProviders: effectiveExcludedCostProviders,
    providerCostMultipliers: effectiveProviderCostMultipliers,
    peakRules: effectivePeakRules,
    providerPricingAliases: effectiveProviderPricingAliases,
    providerNames: () => current?.names.read() ?? Promise.resolve({}),
    logger,
  })
  const refreshBudgetGuardIfNeeded = (): void => {
    const cfg = readVolatile(currentConfig().budget)
    const cur = currencyOfRegion(effectiveInput().pricingRegion)
    if (hasAnyHardBlockEnabled(cfg, cur)) {
      budgetGuard.scheduleRefresh()
    }
  }
  const invalidateBudgetPricing = (): void => {
    budgetGuard.clear()
    refreshBudgetGuardIfNeeded()
  }
  const associations = new PricingAssociationService(currentDir, logger, invalidateBudgetPricing)
  const customPricing = new CustomPricingService(
    currentDir,
    () => currencyOfRegion(effectiveInput().pricingRegion),
    logger,
    invalidateBudgetPricing,
  )
  const recordAndRefreshBudget = (log: UsageLog, row: import('./usage-record.ts').UsageRecord): Promise<boolean> =>
    log.record(row).then((appended) => {
      if (appended) {
        refreshBudgetGuardIfNeeded()
        notifyUsageRecorded(row.sessionId !== '' ? row.sessionId : undefined)
      }
      return appended
    })

  // Synchronous spending-budget hard block on main conversation and subagent
  // streams. Compaction and auxiliary bypass calls pass through untouched.
  ctx.inject(['llm'], (llmCtx) => {
    llmCtx.effect(() => llmCtx.on('llm/stream', (options, next) => {
      const purpose: string | undefined = options.purpose
      if (purpose === 'compaction' || classifyAuxRequest(options) !== undefined) {
        return next()
      }
      const verdict = budgetGuard.checkBlock(
        readVolatile(currentConfig().budget),
        currencyOfRegion(effectiveInput().pricingRegion),
        Date.now(),
        options.provider,
      )
      if (verdict !== undefined) {
        throw createBudgetExceededError(verdict.message)
      }
      return next()
    }), 'token-usage: budget guard')
  })

  // Whether compaction summarize requests join the billing chain. Resolved
  // once at apply: the composition config is immutable for the runtime.
  const recordCompaction = config.recordCompaction !== false
  // Whether auxiliary (bypass) model requests join the billing chain. Same
  // resolution rule; see the llm/stream recorder below.
  const recordAux = config.recordAux !== false
  // Monotonic suffix of the auxiliary request ids. It only has to keep ids
  // unique inside one process: the stream start time (millisecond) plus this
  // counter cannot collide, and a restarted process starts at a new time.
  let auxSeq = 0
  // One diagnostic per process for the defensive bucket: a new host feature
  // that issues a bypass call lands in "other" instead of disappearing, and
  // the first occurrence tells the maintainer to name it.
  let auxUnknownSeen = false

  /**
   * Record auxiliary (bypass) model requests: the Auto review authorization
   * gate, session-title generation, timeline report synthesis, and reasoning
   * translation. Those calls are issued through `ctx.llm.stream()` by their
   * owning host packages and do not produce an `assistant/message` usage
   * event, so the conversation recorder above cannot see their provider
   * usage — the `llm/stream` waterfall every streaming call passes through is
   * the one capture point.
   *
   * The listener is a pass-through wrapper: it yields every chunk unchanged,
   * remembers the `usage` chunk and the terminal `finish`, and appends one
   * JSONL row after a successful finish. The wording intentionally avoids
   * blocking the stream: the append is fire-and-forget on the log's own
   * queue. A failed or aborted stream billed no usage, so it is logged (with
   * its failure code) and never recorded. Requests the conversation loop or
   * the compaction summary already log are classified out untouched.
   */
  ctx.inject(['llm'], (llmCtx) => {
    llmCtx.effect(() => llmCtx.on('llm/stream', (options, next) => {
      if (!recordAux) return next()
      const auxKind = classifyAuxRequest(options)
      if (auxKind === undefined) return next()
      if (auxKind === 'other' && !auxUnknownSeen) {
        auxUnknownSeen = true
        logger.warn('[token-usage] unrecognized bypass model request recorded as "other"; the host may have added an auxiliary call site')
      }
      const startedAt = Date.now()
      const model = options.model
      const upstream = next()
      // A synchronous waterfall: the listener hands back the AsyncIterable
      // itself, so the wrapper must be a plain generator object.
      return (async function* () {
        let usage: TokenUsage | undefined
        let responseModel: string | undefined
        let settled = false
        let failure: { code: string, message: string } | undefined
        let diagnostics: RequestDiagnosticFields = {}
        try {
          for await (const chunk of upstream) {
            if (chunk.type === 'usage') usage = chunk.usage
            else if (chunk.type === 'finish') {
              settled = true
              diagnostics = extractFinishChunkDiagnostics(chunk)
              // The provider-reported model rides the successful finish's
              // adapter-private replay envelope; an error finish has none.
              if (chunk.replayState !== undefined) responseModel = responseModelOfReplay(chunk.replayState)
              if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') failure = chunk.reason.failure
            }
            yield chunk
          }
        } catch (error: unknown) {
          if (failure === undefined && typeof error === 'object' && error !== null && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
            failure = {
              code: (error as { code: string }).code,
              message: error instanceof Error ? error.message : String(error),
            }
          }
          throw error
        } finally {
          const refusedBilled = failure !== undefined
            && failure.code === 'CONTENT_REFUSED'
            && projectUsage(usage) !== undefined
          if (failure !== undefined && !refusedBilled) {
            logger.warn(`[token-usage] auxiliary ${auxKind} request failed (${failure.code}); usage not recorded: ${failure.message}`)
          } else if (settled || refusedBilled) {
            if (refusedBilled) {
              logger.warn(`[token-usage] auxiliary ${auxKind} request refused (CONTENT_REFUSED); retaining billed usage`)
            }
            const target = current
            if (target !== undefined) {
              auxSeq += 1
              const requestId = `aux:${auxKind}:${String(startedAt)}:${String(auxSeq)}`
              const sessionId = options.sessionId !== undefined && String(options.sessionId) !== ''
                ? String(options.sessionId)
                : undefined
              if (sessionId !== undefined) {
                requestObserver.linkAuxAttempt({
                  sessionId,
                  auxKind,
                  startedAt,
                  provider: options.provider,
                  model,
                  requestId,
                })
              }
              const row = recordFromAuxRequest({
                auxKind,
                requestId,
                time: startedAt,
                model,
                ...(sessionId !== undefined ? { sessionId } : {}),
                ...(responseModel !== undefined ? { responseModel } : {}),
                ...(usage !== undefined ? { usage } : {}),
                ...(refusedBilled && failure !== undefined ? { failureCode: failure.code } : {}),
                ...(options.provider !== undefined && options.provider !== '' ? { provider: options.provider } : {}),
                ...diagnostics,
              })
              if (row.provider !== undefined) rememberProviderNames([row.provider])
              bufferLiveRecord(row)
              void recordAndRefreshBudget(target.log, row)
            }
          }
        }
      })()
    }), 'token-usage: auxiliary request recorder')
  })

  /**
   * Drop the derived stats state after a sync appended rows or a refile
   * moved rows onto a different day file. Frozen day files are no longer
   * immutable — history sync and refile write through them — so a rollup
   * whose `upto` already covers that day would skip the new contents, and
   * the record cache may hold a stale parse. Both are derived state: the
   * next stats read rebuilds them, so dropping them is lossless.
   */
  const invalidateDerivedState = (dir: string): void => {
    clearRecordCache(dir)
    clearCacheSurvivalStore(dir)
    void invalidateSummary(dir).catch(error => logger.error('[token-usage] cannot invalidate rollup:', error))
  }

  /**
   * Open (or move) the running data directory at the section-resolved
   * location. Idempotent: the first call opens the directory and registers
   * the listeners and routes; a later call with a different resolved
   * directory enqueues a serialized relocation, and one with the same
   * directory is a no-op. A refusal (active sessions) or a migration
   * failure leaves the running directory unchanged.
   */
  const start = (): void => {
    const resolved = resolveDataDir(sectionSource().path)
    if (current !== undefined) {
      const expected = desiredDir ?? current.dir
      if (resolved !== expected) {
        desiredDir = resolved
        relocating = relocating
          .then(() => relocateTo(resolved))
          .catch((error: unknown) => {
            migration = undefined
            if (desiredDir === resolved) {
              desiredDir = current?.dir
            }
            logger.error('[token-usage] data directory move failed:', error)
          })
      }
      return
    }
    desiredDir = resolved
    const dir = resolved
    const log = new UsageLog(dir, logger)
    const meta = new SessionMetaStore(dir, logger)
    current = { dir, log, meta, names: new ProviderNameStore(dir, logger) }
    rememberProviderNames(undefined, true)
    associations.directoryChanged()
    customPricing.directoryChanged()
    void warmRecordCache(dir, undefined, logger)

    // Last-known route model per session: failure rows need a model to
    // attribute while turn/end names none, so the recorder follows the same
    // events the sync walk does (request/context route changes, then
    // assistant/message confirmations). Bounded by the session count.
    const lastModel = new Map<string, string>()
    const lastProvider = new Map<string, string>()
    // Per-session compaction attribution windows (the shared implementation
    // the history rescan also drives): compaction events since the session's
    // last plain request, attached to the next plain-request row. Bounded by
    // the session count, same as the route maps above.
    const attributionWindows = new Map<string, CompactionAttributionWindow>()
    const attributionWindowOf = (sessionId: string): CompactionAttributionWindow => {
      let window = attributionWindows.get(sessionId)
      if (window === undefined) {
        window = new CompactionAttributionWindow()
        attributionWindows.set(sessionId, window)
      }
      return window
    }
    interface ActiveStepTiming {
      turn: number
      step: number
      startTime: number
    }
    const activeSteps = new Map<string, ActiveStepTiming>()
    const pendingAttemptUsage = new Map<string, { turn: number; step: number; usage: UsageFields }>()
    // Header facts are immutable, so one upsert per session is enough even
    // though events keep arriving; the index store dedupes the write anyway.
    const headerSeen = new Set<string>()
    // Per-session web-search pairing state. The tracker class is shared with
    // the history sync, so a live observation and a rescan emit identical rows.
    const webCallTrackers = new Map<string, WebCallTracker>()
    const webCallTrackerOf = (sessionId: string): WebCallTracker => {
      let tracker = webCallTrackers.get(sessionId)
      if (tracker === undefined) {
        tracker = new WebCallTracker(sessionId)
        webCallTrackers.set(sessionId, tracker)
      }
      return tracker
    }
    const fallbackRouteOfSession = (session: unknown): { model?: string; provider?: string } => {
      if (typeof session !== 'object' || session === null) return {}
      const candidate = session as {
        requestContext?: () => { provider?: unknown; model?: unknown } | undefined
        requestHeader?: () => { config?: { provider?: unknown; model?: unknown } } | undefined
      }
      const context = typeof candidate.requestContext === 'function' ? candidate.requestContext() : undefined
      const headerConfig = typeof candidate.requestHeader === 'function' ? candidate.requestHeader()?.config : undefined
      const model = typeof context?.model === 'string' && context.model !== ''
        ? context.model
        : typeof headerConfig?.model === 'string' && headerConfig.model !== ''
          ? headerConfig.model
          : undefined
      const provider = typeof context?.provider === 'string' && context.provider !== ''
        ? context.provider
        : typeof headerConfig?.provider === 'string' && headerConfig.provider !== ''
          ? headerConfig.provider
          : undefined
      return {
        ...(model !== undefined ? { model } : {}),
        ...(provider !== undefined ? { provider } : {}),
      }
    }
    ctx.on('session/event', (session: Session, event: SessionEvent) => {
      const ownEvent = isOwnSessionEvent(session, event)
      // Session-table identity capture, alongside the usage rows: the
      // latest-wins title fold (a rename, an auto-generated title, and a
      // fallback all append the same `session/title` event — who is last
      // wins) and the session header's cwd / subagent lineage, read off the
      // callback's session the first time it is seen.
      const title = titleOfEvent(event)
      // Fire-and-forget with a logged catch: a failed write must degrade to
      // "stale identity" (the index rebuilds from logs), not crash the host.
      if (title !== undefined) void meta.upsert(session.id, { title }).catch(error => logger.warn('[token-usage] session title upsert failed:', error))
      if (!headerSeen.has(session.id)) {
        headerSeen.add(session.id)
        // Duck-typed: a session without a header (host versions, test
        // doubles) simply contributes no identity fields.
        const header = (session as { header?: Session['header'] }).header
        const patch = header === undefined ? {} : {
          ...(typeof header.cwd === 'string' && header.cwd !== '' ? { cwd: header.cwd } : {}),
          ...(header.origin === 'subagent' || header.origin === 'side' ? { origin: header.origin } : {}),
          ...(typeof header.parentSession === 'string' && header.parentSession !== ''
            ? { parentSession: header.parentSession } : {}),
        }
        if (Object.keys(patch).length > 0) void meta.upsert(session.id, patch).catch(error => logger.warn('[token-usage] session header upsert failed:', error))
      }
      const revealed = modelOfEvent(event)
      if (revealed !== undefined) lastModel.set(session.id, revealed)
      const revealedProvider = providerOfEvent(event)
      if (revealedProvider !== undefined) lastProvider.set(session.id, revealedProvider)
      // Inherited prefix events never persist rows, never move active step
      // timings, and never feed compaction attribution into the child.
      if (!ownEvent) return
      // Subagent identity capture, same own-events-only rule as the usage
      // rows (the host's own projections skip an inherited prefix for these
      // events too): a parent's catalog entry lands on the CHILD's row, a
      // child's own descriptor fills its row in without overriding what the
      // catalog already stated, and a root's team-mode toggle lands on the
      // root itself. One small upsert each — a burst of spawns costs one
      // write per child, the order a title fold costs.
      const eventType: string = event.type
      if (eventType === 'subagent/catalog') {
        const fact = subagentCatalogOfEvent(event)
        if (fact !== undefined) {
          const { childId, ...identity } = fact
          if (Object.keys(identity).length > 0) {
            void meta.upsert(childId, { parentSession: session.id, ...identity })
              .catch(error => logger.warn('[token-usage] subagent catalog upsert failed:', error))
          }
        }
      } else if (eventType === 'subagent/descriptor') {
        const fact = subagentDescriptorOfEvent(event)
        if (fact !== undefined) {
          void meta.upsert(session.id, fact, { fillOnly: true })
            .catch(error => logger.warn('[token-usage] subagent descriptor upsert failed:', error))
        }
      } else if (eventType === 'team/mode') {
        const enabled = teamModeOfEvent(event)
        if (enabled !== undefined) {
          void meta.upsert(session.id, { teamMode: enabled })
            .catch(error => logger.warn('[token-usage] team mode upsert failed:', error))
        }
      } else if (eventType === 'agent-preset/selected') {
        notifyInvalidated()
      }
      // Web searches settle outside the model-call fold: the tracker pairs
      // `tool/call` + the recorded search rounds + `tool/result` and emits at
      // most one row per settled call. Record it directly — the request
      // observer decorates model requests, not tool invocations.
      const webRecord = webCallTrackerOf(session.id).observe(event)
      if (webRecord !== null && current !== undefined) void recordAndRefreshBudget(current.log, webRecord)
      if (event.type === 'step/start') {
        activeSteps.set(session.id, {
          turn: event.data.turn,
          step: event.data.step,
          startTime: event.time,
        })
        pendingAttemptUsage.delete(session.id)
      } else if (event.type === 'assistant/attempt') {
        if (isBilledFinishedAttempt(event)) {
          pendingAttemptUsage.delete(session.id)
        } else {
          const usage = extractUsageFromStream(event.data.stream)
          if (usage !== undefined) {
            pendingAttemptUsage.set(session.id, { turn: event.data.turn, step: event.data.step, usage })
          } else {
            pendingAttemptUsage.delete(session.id)
          }
        }
      }
      let timing: RequestTiming | undefined
      let failureUsage: UsageFields | undefined
      if (event.type === 'assistant/attempt' && isBilledFinishedAttempt(event)) {
        const currentStep = activeSteps.get(session.id)
        if (currentStep !== undefined
            && currentStep.turn === event.data.turn
            && currentStep.step === event.data.step) {
          const latencyMs = Math.max(0, event.time - currentStep.startTime)
          const firstTokenTime = extractFirstTokenTimeFromStream(event.data.stream)
          const firstTokenLatencyMs = firstTokenTime !== undefined
            ? Math.max(0, firstTokenTime - currentStep.startTime)
            : undefined
          timing = {
            startedAt: currentStep.startTime,
            latencyMs,
            ...(firstTokenLatencyMs !== undefined ? { firstTokenLatencyMs } : {}),
          }
          activeSteps.set(session.id, { ...currentStep, startTime: event.time })
        }
      } else if (event.type === 'assistant/message') {
        pendingAttemptUsage.delete(session.id)
        const currentStep = activeSteps.get(session.id)
        if (currentStep !== undefined
            && currentStep.turn === event.data.turn
            && currentStep.step === event.data.step) {
          const latencyMs = Math.max(0, event.time - currentStep.startTime)
          // The timed model stream embedded in assistant/message carries
          // the first token delta's timestamp.
          const firstTokenTime = extractFirstTokenTimeFromStream(event.data.stream)
          const firstTokenLatencyMs = firstTokenTime !== undefined
            ? Math.max(0, firstTokenTime - currentStep.startTime)
            : undefined
          timing = {
            startedAt: currentStep.startTime,
            latencyMs,
            ...(firstTokenLatencyMs !== undefined ? { firstTokenLatencyMs } : {}),
          }
          activeSteps.delete(session.id)
        }
      } else if (event.type === 'llm/retry') {
        const pending = pendingAttemptUsage.get(session.id)
        if (pending !== undefined && pending.turn === event.data.turn && pending.step === event.data.step) {
          failureUsage = pending.usage
        }
        pendingAttemptUsage.delete(session.id)
      } else if (event.type === 'step/end') {
        activeSteps.delete(session.id)
      } else if (event.type === 'turn/end') {
        activeSteps.delete(session.id)
        const pending = pendingAttemptUsage.get(session.id)
        if (event.data.reason.kind === 'error' && pending !== undefined && pending.turn === event.data.turn) {
          failureUsage = pending.usage
        }
        pendingAttemptUsage.delete(session.id)
      }
      const attributionWindow = attributionWindowOf(session.id)
      attributionWindow.observe(event)
      let resolvedModel = lastModel.get(session.id)
      let resolvedProvider = lastProvider.get(session.id)
      if (resolvedModel === undefined || resolvedModel === ''
        || resolvedProvider === undefined || resolvedProvider === '') {
        const fallback = fallbackRouteOfSession(session)
        if ((resolvedModel === undefined || resolvedModel === '') && fallback.model !== undefined) {
          resolvedModel = fallback.model
          lastModel.set(session.id, resolvedModel)
        }
        if ((resolvedProvider === undefined || resolvedProvider === '') && fallback.provider !== undefined) {
          resolvedProvider = fallback.provider
          lastProvider.set(session.id, resolvedProvider)
        }
      }
      const record = recordOfEvent(
        event, session.id, resolvedModel ?? '', recordCompaction, timing,
        resolvedProvider ?? '', failureUsage,
      )
      if (record !== null) {
        // The attribution lands only on plain-request rows: the compaction
        // row is the rewrite's own billing row, a failure row has no cache
        // figures to explain, and the window then survives to the next plain
        // request, whose prefix the rewrite still precedes.
        if (record.kind === undefined || record.kind === 'request') {
          const attribution = attributionWindow.consumeForRequest()
          if (attribution !== undefined) record.compactionAttribution = attribution
        }
        if (record.provider !== undefined) rememberProviderNames([record.provider])
        // Fire-and-forget: the log serializes appends and reports its own failures.
        const decorated = requestObserver.decorateRecord(record)
        bufferLiveRecord(decorated)
        const recorded = current !== undefined ? recordAndRefreshBudget(current.log, decorated) : undefined
        const header = (session as { header?: { origin?: string; delegationDepth?: number } }).header
        const isRootMain = header?.origin === undefined && (header?.delegationDepth ?? 0) === 0
        if (event.type === 'assistant/message' && isContextHealthEnabled() && isRootMain) {
          const provider = contextHealthProvider
          void (recorded ?? Promise.resolve()).then(async () => {
            if (provider === undefined || !provider.isEnabled()) return
            const liveRecords = await getSessionLiveRecords(session.id)
            await provider.onSessionSettled(session, liveRecords)
          }).catch((error: unknown) => {
            logger.warn('[token-usage] context health settlement refresh failed:', error)
          })
        }
      } else if (event.type === 'compaction/end' && isContextHealthEnabled()) {
        const header = (session as { header?: { origin?: string; delegationDepth?: number } }).header
        const isRootMain = header?.origin === undefined && (header?.delegationDepth ?? 0) === 0
        const provider = contextHealthProvider
        if (isRootMain && provider !== undefined) {
          void (async () => {
            if (!provider.isEnabled()) return
            const liveRecords = await getSessionLiveRecords(session.id)
            await provider.onSessionSettled(session, liveRecords)
          })().catch((error: unknown) => {
            logger.warn('[token-usage] context health compaction refresh failed:', error)
          })
        }
      }
    })

    // Refile rows that an older build parked in the sync-day file, then the
    // one-shot backfill. Both share the log's append queue, so a live write
    // cannot interleave with the rewrite. History sync then lands each new
    // row on the event's own day.
    startup = log.refileByEventDay()
      .then((moved) => {
        if (moved > 0) {
          logger.info(`[token-usage] refiled ${String(moved)} rows onto event-day files`)
          invalidateDerivedState(dir)
        }
        return (async () => {
          // Only prepare the historical context-health evaluator when a fresh
          // install (or pre-meta install) actually needs the one-shot sync.
          // Existing upgraded installs already carry `metaSyncedAt` and skip
          // startup full-scans completely.
          const syncState = await readSyncState(dir, logger)
          const evaluateContextHealth = isContextHealthEnabled()
            && (syncState === null || syncState.metaSyncedAt === undefined)
            ? await buildHistoricalHealthEvaluator(dir).catch(() => undefined)
            : undefined
          return autoSyncIfNeeded({
            persistence: ctx.sessionPersistence,
            log,
            meta,
            recordCompaction,
            ...(evaluateContextHealth !== undefined ? { evaluateContextHealth } : {}),
            onSessionFailure: (id, error) => {
              logger.warn(`[token-usage] session ${id} unreadable, skipped:`, error instanceof Error ? error.message : String(error))
            },
            onContextHealthFailure: (id, error) => {
              logger.warn(`[token-usage] session ${id} context health evaluation skipped:`, error instanceof Error ? error.message : String(error))
            },
          }, dir)
        })()
      })
      .then(async (result) => {
        // The directory may have moved while the first-run sync ran: the
        // markers below belong to the directory now in force. Writing them
        // into the directory that just moved would leave a stray marker —
        // and, mid-write, its temp file — behind in the source.
        const liveDir = current?.dir ?? dir
        const liveLog = current?.log ?? log
        if (result !== null) {
          logger.info(`[token-usage] first-run sync: ${result.added} added, ${result.skipped} skipped, ${String(result.removed)} removed, ${String(result.failedSessions)} failed sessions`)
          // Appended rows (compactions backfilled by an upgrade, or requests
          // a previous run missed) and rows the reconcile pass dropped both
          // invalidate the derived stats state before the cache re-warms over
          // the new contents — including writes into frozen day files the
          // rollup may already have absorbed.
          if (result.added > 0 || result.removed > 0) invalidateDerivedState(liveDir)
        }
        const state = await readSyncState(liveDir, logger)
        if (state !== null && state.timingSyncedAt === undefined && ctx.sessionPersistence !== undefined) {
          const patched = await liveLog.backfillTiming(ctx.sessionPersistence)
          if (patched > 0) {
            logger.info(`[token-usage] backfilled timing figures for ${String(patched)} historical records`)
            invalidateDerivedState(liveDir)
          }
          await markTimingSynced(liveDir)
        }
        const pending = pendingCompleterIds(await readSyncState(liveDir, logger), FIELD_COMPLETERS.map(completer => completer.id))
        if (pending.length > 0 && ctx.sessionPersistence !== undefined) {
          const completion = await liveLog.completeFields(
            ctx.sessionPersistence,
            FIELD_COMPLETERS.filter(completer => pending.includes(completer.id)),
          )
          if (completion.patched > 0) {
            logger.info(`[token-usage] completed fields on ${String(completion.patched)} historical records`)
            invalidateDerivedState(liveDir)
          }
          const settled = await markFieldCompletionOutcome(liveDir, {
            cleanIds: completion.cleanIds,
            retriedIds: completion.retriedIds,
          })
          const abandoned = settled.filter(id => completion.retriedIds.includes(id))
          if (abandoned.length > 0) {
            logger.warn(`[token-usage] field completion gave up on unreadable sessions for: ${abandoned.join(', ')}`)
          }
        }
        return warmRecordCache(liveDir, undefined, logger)
      })
      .then(() => {
        refreshBudgetGuardIfNeeded()
      })
      .catch((error: unknown) => {
        logger.error('[token-usage] first-run sync failed:', error)
      })

    // The stats endpoint backing the web settings page. Optional by design:
    // profiles without a webserver (headless runs) keep the logging plugin
    // and simply never mount the route; the browser half of this package
    // shows the page only when the host half serves the route. Both routes
    // read the running state per request, so a relocation serves from the
    // new location and reports its own progress without re-registering.
    //
    // The routes mount only on a fiber that has BOTH the webserver and the
    // host's admission service: `client-connection` mounts asynchronously
    // (its `apply` awaits `BrowserAuth.create`), and a route registered
    // before that would answer with no admission available. A composition
    // without `connection` therefore serves none of these routes (404)
    // rather than unguarded ones.
    ctx.inject(['webServer', 'connection'], (webCtx) => {
      const admission = connectionAdmissionOf(webCtx)
      // The display currency follows the region pick live: the thunk reads the
      // settings-resolved section at request time, so a saved region switch
      // re-prices the page's currency on the next fetch without a restart.
      webCtx.effect(() => webCtx.webServer.register(
        createStatsRoute(currentDir, {
          admission,
          currency: () => currencyOfRegion(effectiveInput().pricingRegion),
          requestPoolLimit: () => resolveRequestPoolLimit(readVolatile(currentConfig().requestPoolLimit)),
          // The provider dimension's display names: the running directory's
          // registry, read per request so a relocation serves the moved file.
          providerNames: () => current?.names.read() ?? Promise.resolve({}),
          activeProviders: () => {
            rememberProviderNames(undefined, false)
            return readActiveProviders()
          },
          logger,
          live: () => ({
            snapshot: (sessionIds, asOf) => {
              requestObserver.cleanup()
              return requestObserver.snapshot(sessionIds, asOf)
            },
            capability: 'lifecycle',
          }),
          contextHealthEnabled: isContextHealthEnabled,
          contextHealth: input => contextHealthProvider?.getSnapshot(input) ?? Promise.resolve(undefined),
          sessionAdvisories: sessionIds => contextHealthProvider?.getSessionAdvisories?.(sessionIds) ?? Promise.resolve([]),
          globalAdvisoryOverview: options => contextHealthProvider?.getGlobalAdvisoryOverview?.(options) ?? Promise.resolve(undefined),
          sessionImageCompressions: sessionIds => contextHealthProvider?.getSessionImageCompressions?.(sessionIds) ?? Promise.resolve([]),
          globalImageCompressionOverview: options => contextHealthProvider?.getGlobalImageCompressionOverview?.(options) ?? Promise.resolve(undefined),
          budgetConfig: () => readVolatile(currentConfig().budget),
          excludedCostProviders: effectiveExcludedCostProviders,
          providerCostMultipliers: effectiveProviderCostMultipliers,
          peakRules: effectivePeakRules,
          providerPricingAliases: effectiveProviderPricingAliases,
          ensurePricingReady,
          executionTiming: input => sessionTimingStore.summarize(input.sessionIds, {
            ...(input.rootSessionId !== undefined ? { rootSessionId: input.rootSessionId } : {}),
            asOf: input.asOf,
            ...(input.hydrate !== undefined ? { hydrate: input.hydrate } : {}),
          }),
        }),
      ), 'token-usage: stats route')
      webCtx.effect(() => webCtx.webServer.register(
        createMigrationRoute(() => migration, { admission }),
      ), 'token-usage: migration route')
      // The card's pre-save check for a staged directory edit: the settings
      // wire never delivers a refused write's reason (the bound scope recovers
      // silently), so this route answers the same verdict the validator will
      // enforce — before the write, with the mid-conversation count to show.
      webCtx.effect(() => webCtx.webServer.register(
        createDirectoryGuardRoute((proposed): DirectoryGuardView => directoryGuard(proposed, {
          runningDir: current?.dir,
          interactingSessions: countLiveInteractingSessions(),
        }), { admission }),
      ), 'token-usage: directory guard route')
      // The card's manual "scan again" affordance: `POST` kicks off a run,
      // `GET` returns the live progress. The route is read-only over the
      // shared status; the actual scan runs as the closure above.
      webCtx.effect(() => webCtx.webServer.register(
        createFullSyncRoute(() => fullSyncStatus, triggerFullSync, { admission }),
      ), 'token-usage: full sync route')
      // The settings page's pricing-overview dialog: the full cloud-mirror
      // model list in model-row shape, filter-free by design (the overview is
      // not a filtered usage view, so it never rides the stats response).
      webCtx.effect(() => webCtx.webServer.register(
        createPricingRoute(currentDir, { admission, currency: () => currencyOfRegion(effectiveInput().pricingRegion), logger, ensurePricingReady }),
      ), 'token-usage: pricing route')
      webCtx.effect(() => webCtx.webServer.register(
        createPricingSyncRoute(runPricingSync, { admission }),
      ), 'token-usage: pricing sync route')
      webCtx.effect(() => webCtx.webServer.register(
        createPricingAssociationsRoute(associations, logger, { admission }),
      ), 'token-usage: pricing associations route')
      webCtx.effect(() => webCtx.webServer.register(
        createCustomPricingRoute(customPricing, logger, { admission }),
      ), 'token-usage: custom pricing route')
      webCtx.effect(() => webCtx.webServer.register(
        createExportRoute(currentDir, {
          admission,
          currency: () => currencyOfRegion(effectiveInput().pricingRegion),
          providerNames: () => current?.names.read() ?? Promise.resolve({}),
          excludedCostProviders: effectiveExcludedCostProviders,
          providerCostMultipliers: effectiveProviderCostMultipliers,
          peakRules: effectivePeakRules,
          providerPricingAliases: effectiveProviderPricingAliases,
          executionTiming: input => sessionTimingStore.summarize(input.sessionIds, {
            ...(input.rootSessionId !== undefined ? { rootSessionId: input.rootSessionId } : {}),
            asOf: input.asOf,
            ...(input.hydrate !== undefined ? { hydrate: input.hydrate } : {}),
          }),
          logger,
        }),
      ), 'token-usage: export route')
      webCtx.effect(() => webCtx.webServer.register(
        createAnnualReportRoute(currentDir, {
          admission,
          currency: () => currencyOfRegion(effectiveInput().pricingRegion),
          excludedCostProviders: effectiveExcludedCostProviders,
          providerCostMultipliers: effectiveProviderCostMultipliers,
          peakRules: effectivePeakRules,
          providerPricingAliases: effectiveProviderPricingAliases,
          logger,
        }),
      ), 'token-usage: annual report route')
      webCtx.effect(() => webCtx.webServer.register(
        createBillShareRoute(currentDir, {
          admission,
          excludedCostProviders: effectiveExcludedCostProviders,
          providerCostMultipliers: effectiveProviderCostMultipliers,
          peakRules: effectivePeakRules,
          providerPricingAliases: effectiveProviderPricingAliases,
          executionTiming: input => sessionTimingStore.summarize(input.sessionIds, {
            asOf: input.asOf,
            ...(input.window !== undefined ? { window: input.window } : {}),
          }),
          logger,
        }),
      ), 'token-usage: bill share route')
      webCtx.effect(() => webCtx.webServer.register(
        createUpdateCheckRoute(updateChecker, { admission, logger }),
      ), 'token-usage: update check route')
      // Before/after comparison previews for the composer pill's detail popover:
      // serves one recorded side of a compressed request image. The ledger gates
      // access by (sessionId, variantId) and the host attachment store supplies
      // the original bytes, so the route never exposes arbitrary files.
      webCtx.effect(() => webCtx.webServer.register(
        createImageCompressionPreviewRoute({
          admission,
          dataDir: currentDir,
          attachments: () => ctx.get?.('attachments') as PreviewAttachmentStoreLike | undefined,
          records: sessionIds => contextHealthProvider?.getSessionImageCompressions?.(sessionIds) ?? Promise.resolve([]),
          logger,
        }),
      ), 'token-usage: image compression preview route')
    })

    logger.info(`[token-usage] plugin loaded (data dir: ${dir})`)
    refreshBudgetGuardIfNeeded()
  }

  let syncAgentTool: () => void = () => {}
  ctx.inject(['tools'], (toolCtx) => {
    let disposeAgentTool: (() => void) | undefined
    const toolDef = createTokenUsageStatsTool({
      dir: currentDir,
      currency: () => currencyOfRegion(effectiveInput().pricingRegion),
      providerNames: () => current?.names.read() ?? Promise.resolve({}),
      budgetConfig: () => readVolatile(currentConfig().budget),
      excludedCostProviders: effectiveExcludedCostProviders,
      providerCostMultipliers: effectiveProviderCostMultipliers,
      peakRules: effectivePeakRules,
      providerPricingAliases: effectiveProviderPricingAliases,
      contextHealthEnabled: isContextHealthEnabled,
      contextHealth: input => contextHealthProvider?.getSnapshot(input) ?? Promise.resolve(undefined),
      quotaOverview: options => quotaProvider !== undefined
        ? quotaProvider.getOverview(options)
        : Promise.resolve({ status: 'disabled', intervalSec: 60 }),
      executionTiming: input => sessionTimingStore.summarize(input.sessionIds, {
        ...(input.rootSessionId !== undefined ? { rootSessionId: input.rootSessionId } : {}),
        asOf: input.asOf,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      }),
      logger,
    })
    const sync = (): void => {
      if (isAgentToolEnabled()) {
        if (disposeAgentTool === undefined) {
          disposeAgentTool = toolCtx.tools.register(toolDef)
        }
      } else if (disposeAgentTool !== undefined) {
        const dispose = disposeAgentTool
        disposeAgentTool = undefined
        dispose()
      }
    }
    syncAgentTool = sync
    sync()
    toolCtx.effect(() => () => {
      syncAgentTool = () => {}
      const dispose = disposeAgentTool
      disposeAgentTool = undefined
      dispose?.()
    }, 'token-usage: agent tool')
  })

  // Optional `dsh-go` native UI surfaces (`composer.docks`, `overview.cards`,
  // and `usage-panel`). Only activates on hosts that ship `dsh-go-bridge`;
  // standard DSH Web / CLI hosts never enter this callback.
  const readLiveSessionForDshGo = (sessionId: string) => {
    const snap = requestObserver.snapshot([sessionId])
    const mainAttempts = snap.attempts.filter(a => a.auxKind === undefined)
    const active = mainAttempts.filter(a => a.state === 'streaming' || a.state === 'waiting')
    if (active.length > 0) {
      let inFlightOutputTokens = 0
      let liveSpeed: number | undefined
      for (const a of active) {
        if (typeof a.estimatedOutputTokens === 'number' && Number.isFinite(a.estimatedOutputTokens)) {
          inFlightOutputTokens += a.estimatedOutputTokens
        }
        if (typeof a.liveSpeed === 'number' && Number.isFinite(a.liveSpeed) && a.liveSpeed > 0) {
          liveSpeed = a.liveSpeed
        }
      }
      return {
        streaming: true,
        inFlightOutputTokens,
        ...(liveSpeed !== undefined ? { tokensPerSec: liveSpeed } : {}),
      }
    }
    for (let i = mainAttempts.length - 1; i >= 0; i -= 1) {
      const a = mainAttempts[i]!
      if (
        a.state === 'completed'
        && a.usage !== undefined
        && a.usage.outputTokens > 0
        && a.firstTokenAt !== undefined
        && a.settledAt !== undefined
        && a.settledAt > a.firstTokenAt
      ) {
        const secs = (a.settledAt - a.firstTokenAt) / 1000
        if (secs > 0) {
          return {
            streaming: false,
            inFlightOutputTokens: 0,
            tokensPerSec: a.usage.outputTokens / secs,
          }
        }
      }
    }
    return undefined
  }

  ctx.inject(['dshGo'], (dshGoCtx) => {
    const bridge = (dshGoCtx as unknown as { dshGo?: DshGoBridge }).dshGo
    if (bridge === undefined) return
    dshGoCtx.effect(() => mountDshGo(bridge, {
      dir: currentDir,
      currency: () => currencyOfRegion(effectiveInput().pricingRegion),
      excludedCostProviders: effectiveExcludedCostProviders,
      providerCostMultipliers: effectiveProviderCostMultipliers,
      peakRules: effectivePeakRules,
      providerPricingAliases: effectiveProviderPricingAliases,
      ensurePricingReady,
      contextHealthEnabled: isContextHealthEnabled,
      readContextHealth: input => contextHealthProvider?.getSnapshot(input) ?? Promise.resolve(undefined),
      getSessionLiveRecords,
      readLiveSession: readLiveSessionForDshGo,
      readQuotaOverview: options => quotaProvider !== undefined
        ? quotaProvider.getOverview(options)
        : Promise.resolve({ status: 'disabled', intervalSec: 60 }),
      onUsageRecorded: (listener) => {
        usageRecordedListeners.add(listener)
        return () => { usageRecordedListeners.delete(listener) }
      },
      onInvalidated: (listener) => {
        invalidationListeners.add(listener)
        return () => { invalidationListeners.delete(listener) }
      },
      logger,
    }), 'token-usage: dsh-go native surface')
  })

  // First startup launches the pricing sync immediately (0ms) because the
  // loader has already resolved entry config before `apply` runs; subsequent
  // `loader/volatile-update` events still ride the 250ms coalescer.
  const startFromSource = (): void => { start(); syncPricing({ scheduleRetry: true }) }

  // Settings wiring. The volatile Config fields above are what the
  // settings service projects into the `token-usage` form; `auto: false`
  // declares that this plugin renders its own card (the browser half's
  // `plugins.bundle.config` entry) rather than a schema-generated page.
  ctx.inject(['settings'], (settingsCtx) => {
    settingsCtx.effect(() => {
      readPiAiSettings = () => {
        try {
          return settingsCtx.settings.describe().find(entry => entry.ns === 'llm-pi-ai')?.value
        } catch {
          return undefined
        }
      }
      const disposePolicy = settingsCtx.settings?.configure?.({ auto: false }, ctx.fiber)
      return () => {
        readPiAiSettings = () => undefined
        disposePolicy?.()
      }
    }, 'token-usage: settings presentation policy')
  })

  // The loader resolves the composition entry's config (composition layer
  // under the profile patch) before apply runs, so the first start reads the
  // final values directly — no deferred settings-attach wait. Saves from the
  // browser card commit volatile fields in place without a reload;
  // `loader/volatile-update` (dispatched to this fiber only) re-runs the
  // section-driven start: a directory change relocates, a region switch
  // re-syncs the pricing mirror.
  startFromSource()
  ctx.on('loader/volatile-update', () => {
    const nextExcludedRaw = readExcludedCostProviders()
    if (!excludedCostProvidersEqual(lastExcludedProviders, nextExcludedRaw)) {
      lastExcludedProviders = normalizeExcludedCostProviders(nextExcludedRaw)
      budgetGuard.clear()
    }
    const nextMultipliersRaw = readProviderCostMultipliers()
    if (!providerCostMultipliersEqual(lastProviderCostMultipliers, nextMultipliersRaw)) {
      lastProviderCostMultipliers = normalizeProviderCostMultipliers(nextMultipliersRaw)
      budgetGuard.clear()
      if (current !== undefined) {
        void invalidateSummary(current.dir).catch(error => logger.error('[token-usage] cannot invalidate rollup:', error))
      }
    }
    const nextPeakRulesRaw = readPeakRules()
    if (!peakRulesEqual(lastPeakRules, nextPeakRulesRaw)) {
      lastPeakRules = normalizePeakRulesConfig(nextPeakRulesRaw)
      budgetGuard.clear()
      if (current !== undefined) {
        void invalidateSummary(current.dir).catch(error => logger.error('[token-usage] cannot invalidate rollup:', error))
      }
    }
    if (!hasAnyHardBlockEnabled(
      readVolatile(currentConfig().budget),
      currencyOfRegion(effectiveInput().pricingRegion),
    )) {
      budgetGuard.clear()
    }
    notifyInvalidated()
    start()
    requestSync()
    refreshBudgetGuardIfNeeded()
    syncAgentTool()
  })
  // DSH 0.4+ (and 0.3.0-rc.4+) live provider/settings events: refresh cached
  // provider names and URL-inferred pricing aliases immediately on rename or
  // adapter/profile updates without waiting for the next recorded request.
  const onHostEvent = (event: string, listener: (...args: unknown[]) => void): (() => void) => {
    if (typeof ctx.on !== 'function') return () => {}
    return (ctx.on as (name: string, cb: (...args: unknown[]) => void) => () => void)(event, listener)
  }
  ctx.effect(() => {
    const disposers: Array<() => void> = [
      onHostEvent('llm/adapters-updated', () => {
        syncProviderTopologyChanges()
      }),
      onHostEvent('llm/models-updated', (rawProvider) => {
        const provider = typeof rawProvider === 'string' && rawProvider !== '' ? rawProvider : undefined
        syncProviderTopologyChanges(provider !== undefined ? [provider] : undefined)
      }),
      onHostEvent('settings/document-updated', (rawNs) => {
        const ns = typeof rawNs === 'string' ? rawNs : ''
        if (ns === '' || (ns !== 'llm-pi-ai' && !ns.startsWith('llm-'))) return
        syncProviderTopologyChanges()
      }),
    ]
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'token-usage: host topology/settings cache invalidation')

  // Drop cached context-health snapshots whenever HMR reloads modules/patches.
  ;(ctx.on as (event: string, listener: () => void) => void)('hmr/reload', () => {
    sessionTimingStore.invalidate()
    notifyInvalidated()
  })
}
