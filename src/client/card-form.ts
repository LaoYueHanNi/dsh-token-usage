/**
 * Staged form over the `token-usage` settings namespace's fields: the data
 * directory and the mirror region pick.
 *
 * A settings write is a durable, revision-fenced document mutation, so the
 * controls stage what the user picks and commit them only on save: what is on
 * screen is exactly what a save would store. Each field shows its effective
 * value (user layer over composition layer over schema default) and whether
 * the user layer carries it — key presence, not a value comparison, marks an
 * override. The namespace has no secret fields, so there is no write-only
 * control here.
 *
 * Self-contained on purpose: the client bundle-purity rule forbids value
 * imports across plugins, so this package stages and fences its own form
 * (and its own snapshot store) rather than importing the settings section's
 * shared model.
 *
 * @module token-usage/client/card-form
 */

import {
  findProviderBudgetExceedances,
  type ProviderLimitConflict,
} from '../budget.ts'
import {
  alertsConfigEquals,
  resolveAlertsConfig,
  serializeAlertsConfig,
} from '../alerts.ts'
import {
  normalizePeakRulesConfig,
  peakRulesEqual,
  peakRulesExactEqual,
  validatePeakRulesConfig,
} from '../peak-rules.ts'
import {
  BUDGET_WARN_RATIO_DEFAULT, BUDGET_WARN_RATIO_MAX, BUDGET_WARN_RATIO_MIN,
  DEFAULT_ALERTS_CONFIG, DIR_GUARD_PATH, MIGRATION_PATH, REQUEST_POOL_LIMIT_MAX, REQUEST_POOL_LIMIT_MIN,
  excludedCostProvidersEqual, excludedCostProvidersExactEqual, normalizeExcludedCostProviders,
  isValidProviderCostMultiplier, normalizeProviderCostMultipliers,
  providerCostMultipliersEqual, providerCostMultipliersExactEqual,
  type AlertsConfig, type BudgetAmountByCurrency, type BudgetConfig, type BudgetPeriodKind,
  type DirectoryGuardView, type DisplayCurrency, type PeakAlertLeadMinutes, type PeakRuleOverride,
  type ProviderBudgetConfig, type ResolvedAlertsConfig,
} from '../wire.ts'
import { excludedCostProvidersChanged, peakRulesChanged, pricingTableChanged, providerCostMultipliersChanged } from './pricing-associations.ts'

/** Window event emitted when proactive-alert settings commit cleanly through CardForm. */
export const ALERTS_CONFIG_CHANGED_EVENT = 'token-usage:alerts-config-changed'

/** Window event emitted when the update-channel preference commits cleanly through CardForm. */
export const UPDATE_CHANNEL_CHANGED_EVENT = 'token-usage:update-channel-changed'

/** Notify mounted proactive-alert monitors that persisted alert settings changed. */
export function alertsConfigChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(ALERTS_CONFIG_CHANGED_EVENT))
  }
}

/** Notify mounted update badges that the preferred update channel changed. */
export function updateChannelChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(UPDATE_CHANNEL_CHANGED_EVENT))
  }
}

/**
 * Minimal snapshot contract of a configuration form (the host's
 * ConfigFormSnapshot shape, as this package consumes it).
 */
export interface CardFormTargetSnapshot<T = SectionValue> {
  /** Loading, ready, or unavailable state. */
  status: 'loading' | 'ready' | 'unavailable'
  /** Resolved section value. */
  value?: T
  /** Composition layer, when exposed by the host. */
  base?: unknown
  /** Raw user override layer, if present. */
  user?: unknown
  /** Whether the scope accepts writes. */
  writable: boolean
}

/**
 * The configuration source backing the card: the host's `ConfigForm<T>` for
 * the `token-usage` namespace.
 */
export interface CardFormTarget<T = SectionValue> {
  /** Current snapshot view. */
  getSnapshot(): CardFormTargetSnapshot<T>
  /** Subscribe to snapshot changes. Returns disposer. */
  subscribe(listener: () => void): () => void
  /** Write one scalar field. Legacy targets can resolve without an acceptance flag. */
  set(field: string, value: unknown): Promise<boolean | void>
  /** Clear one scalar field back to inherited configuration. Legacy targets can resolve void. */
  unset(field: string): Promise<boolean | void>
}

/** Read-only observable flag source backing live Beta feature gating in UI slots. */
export interface ContextHealthFeatureSource {
  getSnapshot(): boolean
  subscribe(listener: () => void): () => void
}

/** Resolved active-compaction switch stored under `token-usage-context-health`. */
export interface ActiveCompactionSectionValue {
  enabled?: boolean
  toolEnabled?: boolean
  advisoryEnabled?: boolean
}

/** Preset tiers for opt-in request-image compression stored under `token-usage-context-health`. */
export type ImageCompressionPreset = 'compact' | 'balanced' | 'quality'

/** Default preset shown when image compression has no explicit preset stored. */
export const DEFAULT_IMAGE_COMPRESSION_PRESET: ImageCompressionPreset = 'balanced'

function isImageCompressionPreset(value: unknown): value is ImageCompressionPreset {
  return value === 'compact' || value === 'balanced' || value === 'quality'
}

/** Resolved request-image compression settings stored under `token-usage-context-health`. */
export interface ImageCompressionSectionValue {
  enabled?: boolean
  preset?: ImageCompressionPreset
  maxLongEdge?: number
  targetBytes?: number
  maxBytes?: number
}

/** Resolved settings section of the `token-usage-context-health` sub-component. */
export interface ContextHealthSectionValue {
  contextHealthEnabled?: boolean
  activeCompaction?: ActiveCompactionSectionValue
  imageCompression?: ImageCompressionSectionValue
}

/** Placeholder target while the configForms service has not mounted (or its
 * describe mirror does not serve this namespace yet); the card renders
 * nothing and never throws. */
export function createFallbackTarget<T = SectionValue>(): CardFormTarget<T> {
  return {
    getSnapshot: () => ({
      status: 'unavailable',
      writable: false,
    }),
    subscribe: () => () => {},
    set: async () => false,
    unset: async () => false,
  }
}

/** The fields this card edits. */
export const CARD_FIELDS = ['path', 'pricingRegion', 'updateChannel'] as const

/** One editable field of the token-usage settings section. */
export type CardField = typeof CARD_FIELDS[number]

/** Mutually exclusive sidebar entry mode shown in the settings card. */
export type SidebarEntryMode = 'more' | 'pinned' | 'summary'

/** The resolved user-facing section this card edits. */
export interface SectionValue {
  path?: string
  pricingRegion?: string
  updateChannel?: string
  sidebarPinned?: boolean
  sidebarSummaryEnabled?: boolean
  settingsSectionEnabled?: boolean
  contextHealthEnabled?: boolean
  activeCompaction?: ActiveCompactionSectionValue
  imageCompression?: ImageCompressionSectionValue
  agentToolEnabled?: boolean
  requestPoolLimit?: number
  budget?: BudgetConfig
  excludedCostProviders?: string[]
  providerCostMultipliers?: Record<string, number>
  peakRules?: PeakRuleOverride[]
  alerts?: AlertsConfig
}

type ExcludedProviderWrite =
  | { action: 'set'; value: string[] }
  | { action: 'unset' }

function hasInheritedExcludedCostProviders(snapshot: CardFormTargetSnapshot<SectionValue>): boolean {
  const rawBase = snapshot.base
  if (isPlainRecord(rawBase)) {
    return normalizeExcludedCostProviders(rawBase['excludedCostProviders'] as readonly string[] | undefined).length > 0
  }
  return !Object.hasOwn(snapshot, 'base')
}

function resolveExcludedProviderWrite(
  snapshot: CardFormTargetSnapshot<SectionValue>,
  nextList: readonly string[],
): ExcludedProviderWrite {
  const normalized = normalizeExcludedCostProviders(nextList)
  if (normalized.length > 0) return { action: 'set', value: normalized }
  return hasInheritedExcludedCostProviders(snapshot)
    ? { action: 'set', value: [] }
    : { action: 'unset' }
}

function verifyExcludedProviderWrite(
  snapshot: CardFormTargetSnapshot<SectionValue>,
  write: ExcludedProviderWrite,
  expected: readonly string[],
): boolean {
  if (snapshot.status !== 'ready' || snapshot.value === undefined) return false
  if (!excludedCostProvidersEqual(snapshot.value.excludedCostProviders, expected)) return false
  const userLayer = isPlainRecord(snapshot.user) ? snapshot.user : undefined
  const hasKey = userLayer !== undefined && Object.hasOwn(userLayer, 'excludedCostProviders')
  if (write.action === 'unset') return !hasKey
  return hasKey && excludedCostProvidersExactEqual(userLayer?.['excludedCostProviders'], write.value)
}

const excludedProviderWriteQueues = new WeakMap<CardFormTarget<SectionValue>, Promise<void>>()

type ProviderCostMultipliersWrite =
  | { action: 'set'; value: Record<string, number> }
  | { action: 'unset' }

function hasInheritedProviderCostMultipliers(snapshot: CardFormTargetSnapshot<SectionValue>): boolean {
  const rawBase = snapshot.base
  if (isPlainRecord(rawBase)) {
    return Object.keys(normalizeProviderCostMultipliers(rawBase['providerCostMultipliers'] as Readonly<Record<string, number>> | undefined)).length > 0
  }
  return !Object.hasOwn(snapshot, 'base')
}

function resolveProviderCostMultipliersWrite(
  snapshot: CardFormTargetSnapshot<SectionValue>,
  nextMap: Readonly<Record<string, number>>,
): ProviderCostMultipliersWrite {
  const normalized = normalizeProviderCostMultipliers(nextMap)
  if (Object.keys(normalized).length > 0) return { action: 'set', value: normalized }
  return hasInheritedProviderCostMultipliers(snapshot)
    ? { action: 'set', value: {} }
    : { action: 'unset' }
}

function verifyProviderCostMultipliersWrite(
  snapshot: CardFormTargetSnapshot<SectionValue>,
  write: ProviderCostMultipliersWrite,
  expected: Readonly<Record<string, number>>,
): boolean {
  if (snapshot.status !== 'ready' || snapshot.value === undefined) return false
  if (!providerCostMultipliersEqual(snapshot.value.providerCostMultipliers, expected)) return false
  const userLayer = isPlainRecord(snapshot.user) ? snapshot.user : undefined
  const hasKey = userLayer !== undefined && Object.hasOwn(userLayer, 'providerCostMultipliers')
  if (write.action === 'unset') return !hasKey
  return hasKey && providerCostMultipliersExactEqual(userLayer?.['providerCostMultipliers'], write.value)
}

function hasInvalidMultiplierEntry(raw: Readonly<Record<string, number>>): boolean {
  for (const [key, value] of Object.entries(raw)) {
    if (key.trim() === '' || !isValidProviderCostMultiplier(value)) return true
  }
  return false
}

/** Replace the entire custom provider cost multiplier map in the shared write queue. */
export function saveProviderCostMultipliers(
  target: CardFormTarget<SectionValue>,
  nextMultipliers: Readonly<Record<string, number>>,
): Promise<boolean> {
  if (hasInvalidMultiplierEntry(nextMultipliers)) return Promise.resolve(false)
  const normalizedNext = normalizeProviderCostMultipliers(nextMultipliers)
  const tail = excludedProviderWriteQueues.get(target) ?? Promise.resolve()
  const result = tail.then(async () => {
    try {
      const snapshot = target.getSnapshot()
      if (snapshot.status !== 'ready' || !snapshot.writable || snapshot.value === undefined) return false
      const current = normalizeProviderCostMultipliers(snapshot.value.providerCostMultipliers)
      if (providerCostMultipliersEqual(current, normalizedNext)) return true
      const write = resolveProviderCostMultipliersWrite(snapshot, normalizedNext)
      const ok = write.action === 'set'
        ? await target.set('providerCostMultipliers', write.value)
        : await target.unset('providerCostMultipliers')
      if (ok === false || !verifyProviderCostMultipliersWrite(target.getSnapshot(), write, normalizedNext)) return false
    } catch {
      return false
    }
    providerCostMultipliersChanged()
    return true
  })
  excludedProviderWriteQueues.set(target, result.then(() => undefined, () => undefined))
  return result
}

/**
 * Atomically queue updates to both `excludedCostProviders` and
 * `providerCostMultipliers` from the provider management dialog.
 */
export function saveProviderCostSettings(
  target: CardFormTarget<SectionValue>,
  nextExcluded: readonly string[],
  nextMultipliers: Readonly<Record<string, number>>,
): Promise<boolean> {
  if (hasInvalidMultiplierEntry(nextMultipliers)) return Promise.resolve(false)
  const normalizedExcluded = normalizeExcludedCostProviders(nextExcluded)
  const normalizedMultipliers = normalizeProviderCostMultipliers(nextMultipliers)
  const tail = excludedProviderWriteQueues.get(target) ?? Promise.resolve()
  const result = tail.then(async () => {
    let excludedChanged = false
    let multipliersChanged = false
    try {
      const snapshot = target.getSnapshot()
      if (snapshot.status !== 'ready' || !snapshot.writable || snapshot.value === undefined) return false
      const curExcluded = normalizeExcludedCostProviders(snapshot.value.excludedCostProviders)
      const curMultipliers = normalizeProviderCostMultipliers(snapshot.value.providerCostMultipliers)
      excludedChanged = !excludedCostProvidersEqual(curExcluded, normalizedExcluded)
      multipliersChanged = !providerCostMultipliersEqual(curMultipliers, normalizedMultipliers)
      if (!excludedChanged && !multipliersChanged) return true

      if (excludedChanged) {
        const exWrite = resolveExcludedProviderWrite(snapshot, normalizedExcluded)
        const ok = exWrite.action === 'set'
          ? await target.set('excludedCostProviders', exWrite.value)
          : await target.unset('excludedCostProviders')
        if (ok === false || !verifyExcludedProviderWrite(target.getSnapshot(), exWrite, normalizedExcluded)) return false
      }
      if (multipliersChanged) {
        const mulWrite = resolveProviderCostMultipliersWrite(target.getSnapshot(), normalizedMultipliers)
        const ok = mulWrite.action === 'set'
          ? await target.set('providerCostMultipliers', mulWrite.value)
          : await target.unset('providerCostMultipliers')
        if (ok === false || !verifyProviderCostMultipliersWrite(target.getSnapshot(), mulWrite, normalizedMultipliers)) return false
      }
    } catch {
      return false
    }
    if (excludedChanged) excludedCostProvidersChanged()
    if (multipliersChanged) providerCostMultipliersChanged()
    return true
  })
  excludedProviderWriteQueues.set(target, result.then(() => undefined, () => undefined))
  return result
}

function hasInheritedNonDefaultAlerts(snapshot: CardFormTargetSnapshot<SectionValue>): boolean {
  const rawBase = (snapshot as { base?: SectionValue }).base?.alerts
  const baseAlerts = isPlainRecord(rawBase) ? (rawBase as AlertsConfig) : undefined
  if (baseAlerts !== undefined) {
    return !alertsConfigEquals(baseAlerts, DEFAULT_ALERTS_CONFIG)
  }
  const userLayer = isPlainRecord(snapshot.user) ? snapshot.user : undefined
  const hasUserKey = userLayer !== undefined && Object.hasOwn(userLayer, 'alerts')
  if (!Object.hasOwn(snapshot, 'base') && !hasUserKey && snapshot.value?.alerts !== undefined) {
    return !alertsConfigEquals(snapshot.value.alerts, DEFAULT_ALERTS_CONFIG)
  }
  return false
}

const alertsWriteQueues = new WeakMap<CardFormTarget<SectionValue>, Promise<void>>()

type PeakRulesWrite =
  | { action: 'set'; value: PeakRuleOverride[] }
  | { action: 'unset' }

function hasInheritedPeakRules(snapshot: CardFormTargetSnapshot<SectionValue>): boolean {
  const rawBase = snapshot.base
  if (isPlainRecord(rawBase)) {
    return normalizePeakRulesConfig(rawBase['peakRules'] as readonly PeakRuleOverride[] | undefined).length > 0
  }
  return !Object.hasOwn(snapshot, 'base')
}

function resolvePeakRulesWrite(
  snapshot: CardFormTargetSnapshot<SectionValue>,
  nextRules: readonly PeakRuleOverride[],
): PeakRulesWrite {
  const normalized = normalizePeakRulesConfig(nextRules)
  if (normalized.length > 0) return { action: 'set', value: normalized }
  return hasInheritedPeakRules(snapshot)
    ? { action: 'set', value: [] }
    : { action: 'unset' }
}

function verifyPeakRulesWrite(
  snapshot: CardFormTargetSnapshot<SectionValue>,
  write: PeakRulesWrite,
  expected: readonly PeakRuleOverride[],
): boolean {
  if (snapshot.status !== 'ready' || snapshot.value === undefined) return false
  if (!peakRulesEqual(snapshot.value.peakRules, expected)) return false
  const userLayer = isPlainRecord(snapshot.user) ? snapshot.user : undefined
  const hasKey = userLayer !== undefined && Object.hasOwn(userLayer, 'peakRules')
  if (write.action === 'unset') return !hasKey
  return hasKey && peakRulesExactEqual(userLayer?.['peakRules'], write.value)
}

const peakRulesWriteQueues = new WeakMap<CardFormTarget<SectionValue>, Promise<void>>()

/** Replace the entire custom peak-pricing override list in a serialized write queue. */
export function savePeakRules(
  target: CardFormTarget<SectionValue>,
  nextRules: readonly PeakRuleOverride[],
): Promise<boolean> {
  try {
    validatePeakRulesConfig(nextRules)
  } catch {
    return Promise.resolve(false)
  }
  const normalizedNext = normalizePeakRulesConfig(nextRules)
  const tail = peakRulesWriteQueues.get(target) ?? Promise.resolve()
  const result = tail.then(async () => {
    try {
      const snapshot = target.getSnapshot()
      if (snapshot.status !== 'ready' || !snapshot.writable || snapshot.value === undefined) return false
      const current = normalizePeakRulesConfig(snapshot.value.peakRules)
      if (peakRulesEqual(current, normalizedNext)) return true
      const write = resolvePeakRulesWrite(snapshot, normalizedNext)
      const ok = write.action === 'set'
        ? await target.set('peakRules', write.value)
        : await target.unset('peakRules')
      if (ok === false || !verifyPeakRulesWrite(target.getSnapshot(), write, normalizedNext)) return false
    } catch {
      return false
    }
    peakRulesChanged()
    return true
  })
  peakRulesWriteQueues.set(target, result.then(() => undefined, () => undefined))
  return result
}

/**
 * Persist proactive light-reminder settings immediately through a serialized
 * write queue. Clears the user override with `unset('alerts')` when reverting
 * to defaults without a non-default inherited base layer.
 */
export function saveAlerts(
  target: CardFormTarget<SectionValue>,
  nextInput: AlertsConfig | ResolvedAlertsConfig,
): Promise<boolean> {
  const tail = alertsWriteQueues.get(target) ?? Promise.resolve()
  const result = tail.then(async () => {
    try {
      const snapshot = target.getSnapshot()
      if (snapshot.status !== 'ready' || !snapshot.writable || snapshot.value === undefined) return false
      const resolved = resolveAlertsConfig(nextInput)
      const shouldUnset = !hasInheritedNonDefaultAlerts(snapshot)
        && alertsConfigEquals(resolved, DEFAULT_ALERTS_CONFIG)
      const nextSerialized = shouldUnset ? undefined : serializeAlertsConfig(resolved)
      const userLayer = isPlainRecord(snapshot.user) ? snapshot.user : undefined
      const hasUserKey = userLayer !== undefined && Object.hasOwn(userLayer, 'alerts')
      if (shouldUnset && !hasUserKey) return true
      if (!shouldUnset && hasUserKey && alertsConfigEquals(userLayer?.['alerts'], nextSerialized)) return true

      const ok = shouldUnset
        ? await target.unset('alerts')
        : await target.set('alerts', nextSerialized)
      if (ok === false) return false

      const after = target.getSnapshot()
      if (after.status !== 'ready') return false
      const afterUser = isPlainRecord(after.user) ? after.user : undefined
      const afterHasKey = afterUser !== undefined && Object.hasOwn(afterUser, 'alerts')
      const verified = shouldUnset
        ? !afterHasKey
        : (afterHasKey && alertsConfigEquals(afterUser?.['alerts'], nextSerialized))
      if (!verified) return false
    } catch {
      return false
    }
    alertsConfigChanged()
    return true
  })
  alertsWriteQueues.set(target, result.then(() => undefined, () => undefined))
  return result
}

function queueExcludedProviderWrite(
  target: CardFormTarget<SectionValue>,
  update: (current: readonly string[]) => readonly string[],
): Promise<boolean> {
  const tail = excludedProviderWriteQueues.get(target) ?? Promise.resolve()
  const result = tail.then(async () => {
    try {
      const snapshot = target.getSnapshot()
      if (snapshot.status !== 'ready' || !snapshot.writable || snapshot.value === undefined) return false
      const current = normalizeExcludedCostProviders(snapshot.value.excludedCostProviders)
      const next = update(current)
      if (excludedCostProvidersEqual(current, next)) return true
      const write = resolveExcludedProviderWrite(snapshot, next)
      const ok = write.action === 'set'
        ? await target.set('excludedCostProviders', write.value)
        : await target.unset('excludedCostProviders')
      if (ok === false || !verifyExcludedProviderWrite(target.getSnapshot(), write, next)) return false
    } catch {
      return false
    }
    excludedCostProvidersChanged()
    return true
  })
  excludedProviderWriteQueues.set(target, result.then(() => undefined, () => undefined))
  return result
}

/** Replace the entire exclusion list in the shared write queue. */
export function saveExcludedCostProviders(
  target: CardFormTarget<SectionValue>,
  nextList: readonly string[],
): Promise<boolean> {
  const normalizedNext = normalizeExcludedCostProviders(nextList)
  return queueExcludedProviderWrite(target, () => normalizedNext)
}

/** Update all route keys of a provider in one settings mutation. */
export function toggleExcludedCostProviders(
  target: CardFormTarget<SectionValue>,
  providerKeys: readonly string[],
  includeInCost: boolean,
): Promise<boolean> {
  if (providerKeys.length === 0 || providerKeys.some(key => typeof key !== 'string' || key === '')) {
    return Promise.resolve(false)
  }
  const keys = new Set(providerKeys)
  return queueExcludedProviderWrite(target, current => includeInCost
    ? current.filter(key => !keys.has(key))
    : [...current, ...keys])
}

/** Update one provider route in the shared write queue. */
export function toggleExcludedCostProvider(
  target: CardFormTarget<SectionValue>,
  providerKey: string,
  includeInCost: boolean,
): Promise<boolean> {
  return toggleExcludedCostProviders(target, [providerKey], includeInCost)
}

/** Create a serialized toggle callback bound to a single configuration target. */
export function createExcludedProviderToggleWriter(
  target: CardFormTarget<SectionValue>,
): (providerKey: string, includeInCost: boolean) => Promise<boolean> {
  return (providerKey, includeInCost) => toggleExcludedCostProvider(target, providerKey, includeInCost)
}

const BUDGET_WARN_PCT_MIN = Math.round(BUDGET_WARN_RATIO_MIN * 100)
const BUDGET_WARN_PCT_MAX = Math.round(BUDGET_WARN_RATIO_MAX * 100)

interface BudgetDrafts {
  dailyCny?: string
  dailyUsd?: string
  monthlyCny?: string
  monthlyUsd?: string
  warnPct?: string
  hardBlock?: boolean
}

type ParsedBudgetLimit =
  | { kind: 'clear' }
  | { kind: 'invalid' }
  | { kind: 'value'; value: number }

function parseBudgetLimitInput(raw: string): ParsedBudgetLimit {
  const trimmed = raw.trim()
  if (trimmed === '') return { kind: 'clear' }
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) return { kind: 'invalid' }
  const value = Number(trimmed)
  if (!Number.isFinite(value) || value < 0) return { kind: 'invalid' }
  return value === 0 ? { kind: 'clear' } : { kind: 'value', value }
}

type ParsedBudgetWarnPct =
  | { kind: 'default' }
  | { kind: 'invalid' }
  | { kind: 'value'; value: number }

function parseBudgetWarnPctInput(raw: string): ParsedBudgetWarnPct {
  const trimmed = raw.trim()
  if (trimmed === '') return { kind: 'default' }
  if (!/^\d+$/.test(trimmed)) return { kind: 'invalid' }
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value < BUDGET_WARN_PCT_MIN || value > BUDGET_WARN_PCT_MAX) {
    return { kind: 'invalid' }
  }
  return { kind: 'value', value }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function budgetAmountsEqual(a: unknown, b: unknown): boolean {
  if (a === undefined && b === undefined) return true
  if (!isPlainRecord(a) || !isPlainRecord(b)) return false
  for (const key of Object.keys(a)) {
    if (key !== 'cny' && key !== 'usd') return false
  }
  for (const key of Object.keys(b)) {
    if (key !== 'cny' && key !== 'usd') return false
  }
  return a['cny'] === b['cny'] && a['usd'] === b['usd']
}

function providerBudgetEntryEquals(a: unknown, b: unknown): boolean {
  if (a === undefined && b === undefined) return true
  if (!isPlainRecord(a) || !isPlainRecord(b)) return false
  for (const key of Object.keys(a)) {
    if (key !== 'daily' && key !== 'monthly' && key !== 'warnRatio' && key !== 'hardBlock') return false
  }
  for (const key of Object.keys(b)) {
    if (key !== 'daily' && key !== 'monthly' && key !== 'warnRatio' && key !== 'hardBlock') return false
  }
  return budgetAmountsEqual(a['daily'], b['daily'])
    && budgetAmountsEqual(a['monthly'], b['monthly'])
    && a['warnRatio'] === b['warnRatio']
    && a['hardBlock'] === b['hardBlock']
}

function normalizeProviderMap(raw: unknown): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined
  if (!isPlainRecord(raw)) return undefined
  const entries = Object.entries(raw)
  if (entries.length === 0) return undefined
  const out: Record<string, unknown> = {}
  for (const [k, v] of entries) {
    out[k] = v
  }
  return out
}

function providerMapsEqual(a: unknown, b: unknown): boolean {
  if (a !== undefined && !isPlainRecord(a)) return false
  if (b !== undefined && !isPlainRecord(b)) return false
  const mapA = normalizeProviderMap(a)
  const mapB = normalizeProviderMap(b)
  if (mapA === undefined && mapB === undefined) return true
  if (mapA === undefined || mapB === undefined) return false
  const keysA = Object.keys(mapA)
  const keysB = Object.keys(mapB)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!Object.hasOwn(mapB, key)) return false
    if (!providerBudgetEntryEquals(mapA[key], mapB[key])) return false
  }
  return true
}

/**
 * Deep field-by-field comparison of two {@link BudgetConfig} objects (used
 * for settings write read-back verification instead of reference equality).
 * @param a - stored budget object.
 * @param b - expected budget object.
 */
export function budgetEquals(a: unknown, b: unknown): boolean {
  if (a === undefined && b === undefined) return true
  if (!isPlainRecord(a) || !isPlainRecord(b)) return false
  for (const key of Object.keys(a)) {
    if (key !== 'daily' && key !== 'monthly' && key !== 'warnRatio' && key !== 'hardBlock' && key !== 'providers') return false
  }
  for (const key of Object.keys(b)) {
    if (key !== 'daily' && key !== 'monthly' && key !== 'warnRatio' && key !== 'hardBlock' && key !== 'providers') return false
  }
  return budgetAmountsEqual(a['daily'], b['daily'])
    && budgetAmountsEqual(a['monthly'], b['monthly'])
    && a['warnRatio'] === b['warnRatio']
    && a['hardBlock'] === b['hardBlock']
    && providerMapsEqual(a['providers'], b['providers'])
}

const budgetWriteQueues = new WeakMap<CardFormTarget<SectionValue>, Promise<void>>()

function sanitizeProviderBudgets(
  raw: Readonly<Record<string, ProviderBudgetConfig>> | undefined,
): Record<string, ProviderBudgetConfig> | undefined {
  if (raw === undefined) return undefined
  const out: Record<string, ProviderBudgetConfig> = {}
  for (const [key, entry] of Object.entries(raw)) {
    const provider = key.trim()
    if (provider === '' || entry === undefined) continue
    const clean: ProviderBudgetConfig = {}
    if (entry.daily !== undefined) {
      const daily: BudgetAmountByCurrency = {}
      if (typeof entry.daily.cny === 'number' && Number.isFinite(entry.daily.cny) && entry.daily.cny > 0) {
        daily.cny = entry.daily.cny
      }
      if (typeof entry.daily.usd === 'number' && Number.isFinite(entry.daily.usd) && entry.daily.usd > 0) {
        daily.usd = entry.daily.usd
      }
      if (daily.cny !== undefined || daily.usd !== undefined) clean.daily = daily
    }
    if (entry.monthly !== undefined) {
      const monthly: BudgetAmountByCurrency = {}
      if (typeof entry.monthly.cny === 'number' && Number.isFinite(entry.monthly.cny) && entry.monthly.cny > 0) {
        monthly.cny = entry.monthly.cny
      }
      if (typeof entry.monthly.usd === 'number' && Number.isFinite(entry.monthly.usd) && entry.monthly.usd > 0) {
        monthly.usd = entry.monthly.usd
      }
      if (monthly.cny !== undefined || monthly.usd !== undefined) clean.monthly = monthly
    }
    if (typeof entry.warnRatio === 'number' && Number.isFinite(entry.warnRatio)) {
      clean.warnRatio = entry.warnRatio
    }
    if (typeof entry.hardBlock === 'boolean') {
      clean.hardBlock = entry.hardBlock
    }
    if (clean.daily !== undefined || clean.monthly !== undefined) {
      out[provider] = clean
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Persist updated per-provider budget map in a serialized write queue without
 * altering top-level global budget limits or policy fields.
 */
export function saveProviderBudgets(
  target: CardFormTarget<SectionValue>,
  nextProviders: Readonly<Record<string, ProviderBudgetConfig>>,
): Promise<boolean> {
  const tail = budgetWriteQueues.get(target) ?? Promise.resolve()
  const result = tail.then(async () => {
    try {
      const snapshot = target.getSnapshot()
      if (snapshot.status !== 'ready' || !snapshot.writable || snapshot.value === undefined) return false
      const effectiveBudget = isPlainRecord(snapshot.value.budget)
        ? (snapshot.value.budget as BudgetConfig)
        : undefined
      const userLayer = isPlainRecord(snapshot.user) ? snapshot.user : undefined
      const userBudget = userLayer !== undefined && isPlainRecord(userLayer['budget'])
        ? (userLayer['budget'] as BudgetConfig)
        : undefined

      const cleanProviders = sanitizeProviderBudgets(nextProviders)
      const candidateForValidation: BudgetConfig = {
        ...(effectiveBudget?.daily !== undefined ? { daily: effectiveBudget.daily } : {}),
        ...(effectiveBudget?.monthly !== undefined ? { monthly: effectiveBudget.monthly } : {}),
        ...(cleanProviders !== undefined ? { providers: cleanProviders } : {}),
      }
      if (findProviderBudgetExceedances(candidateForValidation).length > 0) {
        return false
      }

      const nextBudget: BudgetConfig = {}
      if (userBudget?.daily !== undefined) nextBudget.daily = userBudget.daily
      if (userBudget?.monthly !== undefined) nextBudget.monthly = userBudget.monthly
      if (typeof userBudget?.warnRatio === 'number' && Number.isFinite(userBudget.warnRatio)) {
        nextBudget.warnRatio = userBudget.warnRatio
      }
      if (typeof userBudget?.hardBlock === 'boolean') {
        nextBudget.hardBlock = userBudget.hardBlock
      }
      if (cleanProviders !== undefined) {
        nextBudget.providers = cleanProviders
      }

      const hasAnyField = nextBudget.daily !== undefined
        || nextBudget.monthly !== undefined
        || nextBudget.warnRatio !== undefined
        || nextBudget.hardBlock !== undefined
        || nextBudget.providers !== undefined

      const ok = hasAnyField
        ? await target.set('budget', nextBudget)
        : await target.unset('budget')
      if (ok === false) return false

      const after = target.getSnapshot()
      if (after.status !== 'ready') return false
      const afterUser = isPlainRecord(after.user) ? after.user : undefined
      const afterStored = afterUser !== undefined ? afterUser['budget'] : undefined
      const verified = hasAnyField
        ? budgetEquals(afterStored, nextBudget)
        : (afterUser === undefined || !Object.hasOwn(afterUser, 'budget'))
      if (!verified) return false
    } catch {
      return false
    }
    pricingTableChanged()
    return true
  })
  budgetWriteQueues.set(target, result.then(() => undefined, () => undefined))
  return result
}

/**
 * Persist a full spending budget (global caps, warn threshold, hard-block flag,
 * and per-provider caps) through the serialized write queue.
 */
export function saveBudget(
  target: CardFormTarget<SectionValue>,
  nextInput: BudgetConfig | undefined,
): Promise<boolean> {
  const tail = budgetWriteQueues.get(target) ?? Promise.resolve()
  const result = tail.then(async () => {
    try {
      const snapshot = target.getSnapshot()
      if (snapshot.status !== 'ready' || !snapshot.writable || snapshot.value === undefined) return false
      const baseRaw = (snapshot as { base?: SectionValue }).base?.budget
      const baseBudget = isPlainRecord(baseRaw) ? (baseRaw as BudgetConfig) : undefined

      const cleanProviders = sanitizeProviderBudgets(nextInput?.providers)
      const resolvePeriod = (period: BudgetPeriodKind): { cny?: number; usd?: number } | undefined => {
        const out: { cny?: number; usd?: number } = {}
        for (const key of ['cny', 'usd'] as const) {
          const v = nextInput?.[period]?.[key]
          if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
            out[key] = v
          } else {
            const baseVal = baseBudget?.[period]?.[key]
            if (typeof baseVal === 'number' && Number.isFinite(baseVal) && baseVal > 0) {
              out[key] = 0
            }
          }
        }
        return out.cny !== undefined || out.usd !== undefined ? out : undefined
      }

      const nextBudget: BudgetConfig = {}
      const nextDaily = resolvePeriod('daily')
      const nextMonthly = resolvePeriod('monthly')
      if (nextDaily !== undefined) nextBudget.daily = nextDaily
      if (nextMonthly !== undefined) nextBudget.monthly = nextMonthly

      const inputWarn = nextInput?.warnRatio
      if (
        typeof inputWarn === 'number'
        && Number.isFinite(inputWarn)
        && inputWarn >= BUDGET_WARN_RATIO_MIN
        && inputWarn <= BUDGET_WARN_RATIO_MAX
      ) {
        nextBudget.warnRatio = inputWarn
      } else if (
        typeof baseBudget?.warnRatio === 'number'
        && Number.isFinite(baseBudget.warnRatio)
        && Math.abs(baseBudget.warnRatio - BUDGET_WARN_RATIO_DEFAULT) > 1e-9
      ) {
        nextBudget.warnRatio = BUDGET_WARN_RATIO_DEFAULT
      }

      if (nextInput?.hardBlock === true) {
        nextBudget.hardBlock = true
      } else if (baseBudget?.hardBlock === true) {
        nextBudget.hardBlock = false
      }

      if (cleanProviders !== undefined) {
        nextBudget.providers = cleanProviders
      }

      if (findProviderBudgetExceedances(nextBudget).length > 0) {
        return false
      }

      const hasAnyField = nextBudget.daily !== undefined
        || nextBudget.monthly !== undefined
        || nextBudget.warnRatio !== undefined
        || nextBudget.hardBlock !== undefined
        || nextBudget.providers !== undefined

      const ok = hasAnyField
        ? await target.set('budget', nextBudget)
        : await target.unset('budget')
      if (ok === false) return false

      const after = target.getSnapshot()
      if (after.status !== 'ready') return false
      const afterUser = isPlainRecord(after.user) ? after.user : undefined
      const afterStored = afterUser !== undefined ? afterUser['budget'] : undefined
      const verified = hasAnyField
        ? budgetEquals(afterStored, nextBudget)
        : (afterUser === undefined || !Object.hasOwn(afterUser, 'budget'))
      if (!verified) return false
    } catch {
      return false
    }
    pricingTableChanged()
    return true
  })
  budgetWriteQueues.set(target, result.then(() => undefined, () => undefined))
  return result
}

function budgetLimitSlotKey(period: BudgetPeriodKind, currency: DisplayCurrency): keyof Pick<
  BudgetDrafts,
  'dailyCny' | 'dailyUsd' | 'monthlyCny' | 'monthlyUsd'
> {
  if (period === 'daily') return currency === 'USD' ? 'dailyUsd' : 'dailyCny'
  return currency === 'USD' ? 'monthlyUsd' : 'monthlyCny'
}

type ParsedPoolLimit =
  | { kind: 'unset' }
  | { kind: 'invalid' }
  | { kind: 'value'; value: number }

/** Parse the request-pool limit input: blank clears the override back to the
 * default; otherwise an integer inside `[1, 1000]` is accepted. */
function parseRequestPoolLimitInput(raw: string): ParsedPoolLimit {
  const trimmed = raw.trim()
  if (trimmed === '') return { kind: 'unset' }
  if (!/^\d+$/.test(trimmed)) return { kind: 'invalid' }
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value < REQUEST_POOL_LIMIT_MIN || value > REQUEST_POOL_LIMIT_MAX) {
    return { kind: 'invalid' }
  }
  return { kind: 'value', value }
}

/** Live migration progress the card polls after saving a directory change. */
export interface MigrationView {
  /** Files finished so far. */
  done: number
  /** Total files this migration touches. */
  total: number
  /** Phase label for the progress line. */
  phase: 'copying' | 'cleaning'
}

/**
 * Minimal observable snapshot source: the stable-reference discipline the
 * shell's stores follow (same snapshot object until the fact moves), with
 * nothing the multi-field form does not use.
 */
export interface CardStore {
  /** @returns the current snapshot (stable reference until the next change). */
  getSnapshot(): CardState
  /** @param listener - invoked after each snapshot change. @returns the disposer. */
  subscribe(listener: () => void): () => void
  /** @param next - the new snapshot; replaces the reference only on a real change. */
  set(next: CardState): void
}

/**
 * Why the Host refused the last save, in a shape the card's locale renders.
 * The settings wire never delivers a refused write's reason (the bound scope
 * recovers silently and resolves), so the form asks the plugin's own guard
 * route and reports the verdict itself.
 */
export interface SaveRefusal {
  /** The mid-conversation veto on a directory change. */
  kind: 'sessions-interacting'
  /** Sessions mid-conversation at refusal time, for the notice's number. */
  interactingSessions: number
}

/** Budget section projection for the active display currency. */
export interface BudgetFormState {
  currency: DisplayCurrency
  dailyText: string
  monthlyText: string
  warnPctText: string
  hardBlock: boolean
  dailyInvalid: boolean
  monthlyInvalid: boolean
  warnPctInvalid: boolean
  invalid: boolean
  overridden: boolean
  /** Active effective per-provider budget map. */
  providerBudgets: Readonly<Record<string, ProviderBudgetConfig>>
  /** Effective global limits for cross-checking in secondary dialog. */
  globalLimits: Pick<BudgetConfig, 'daily' | 'monthly' | 'warnRatio' | 'hardBlock'>
  /** Same-period conflicts where a configured provider limit exceeds the staged global limit. */
  providerConflicts: readonly ProviderLimitConflict[]
}

/** What the token-usage settings card renders. */
export interface CardState {
  /** False while the namespace is not served to this client; the card renders nothing. */
  available: boolean
  /** Whether the Host document accepts writes. */
  writable: boolean
  /** Whether the usage entry is pinned as a resident sidebar row: the
   * effective (resolved) value the checkbox shows when untouched. */
  sidebarPinned: boolean
  /** Staged pin toggle; undefined while untouched. A staged edit shows in
   * the checkbox and commits only on save. */
  pinnedDraft: boolean | undefined
  /** Whether the resident left-sidebar mini summary card is enabled (default false). */
  sidebarSummaryEnabled: boolean
  /** Staged sidebar mini summary toggle; undefined while untouched. */
  sidebarSummaryDraft: boolean | undefined
  /** Resolved + staged mutually exclusive sidebar entry mode. */
  sidebarEntryMode: SidebarEntryMode
  /** Whether the Token Usage section is shown inside the Settings panel: the
   * effective (resolved) value the checkbox shows when untouched (default true). */
  settingsSectionEnabled: boolean
  /** Staged settings-section toggle; undefined while untouched. A staged edit
   * shows in the checkbox and commits only on save. */
  settingsSectionDraft: boolean | undefined
  /** Whether the `token-usage-context-health` sub-component is enabled and served. */
  contextHealthSubcomponentAvailable: boolean
  /** Whether the `token-usage-context-health` settings document accepts writes. */
  contextHealthWritable: boolean
  /** Whether the Beta Context Checkup features are enabled (default false). */
  contextHealthEnabled: boolean
  /** Staged Context Checkup toggle; undefined while untouched. */
  contextHealthDraft: boolean | undefined
  /** Whether root-session active compaction collaboration (`compact_context` + `defer_compaction` + tiered advisories) is enabled (default false). */
  activeCompactionEnabled: boolean
  /** Staged active-compaction collaboration toggle; undefined while untouched. */
  activeCompactionDraft: boolean | undefined
  /** Whether independent request-image compression is enabled (default false). */
  imageCompressionEnabled: boolean
  /** Staged request-image compression toggle; undefined while untouched. */
  imageCompressionEnabledDraft: boolean | undefined
  /** Effective request-image compression preset tier (default `'balanced'`). */
  imageCompressionPreset: ImageCompressionPreset
  /** Staged request-image compression preset tier; undefined while untouched. */
  imageCompressionPresetDraft: ImageCompressionPreset | undefined
  /** Whether the Agent read-only stats tool (`token_usage_stats`) is enabled (default false). */
  agentToolEnabled: boolean
  /** Staged Agent tool toggle; undefined while untouched. */
  agentToolDraft: boolean | undefined
  /** Draft or resolved text for the request-pool display cap ('' means default). */
  requestPoolLimitText: string
  /** Whether saving the current request-pool cap leaves a user override. */
  requestPoolLimitOverridden: boolean
  /** Whether the staged request-pool cap text is outside `[1, 1000]` or non-integer. */
  requestPoolLimitInvalid: boolean
  /** Draft text per field ('' marks the inherited/default option). */
  fields: Record<CardField, string>
  /** Spending budget projection synchronized with the active pricing region. */
  budget: BudgetFormState
  /** Normalized provider route keys currently excluded from billing (effective). */
  excludedCostProviders: string[]
  /** Whether the user layer carries an explicit `excludedCostProviders` entry. */
  excludedCostProvidersOverridden: boolean
  /** Normalized non-1 custom billing multipliers keyed by provider route key. */
  providerCostMultipliers: Record<string, number>
  /** Whether the user layer carries an explicit `providerCostMultipliers` entry. */
  providerCostMultipliersOverridden: boolean
  /** Normalized custom peak-pricing override rules. */
  peakRules: PeakRuleOverride[]
  /** Whether the user layer carries an explicit `peakRules` entry. */
  peakRulesOverridden: boolean
  /** Effective + staged proactive light-reminder configuration. */
  alerts: ResolvedAlertsConfig
  /** Whether the user layer holds (or a save will leave) an explicit `alerts` override. */
  alertsOverridden: boolean
  /** Whether saving each field would leave a user-layer entry. */
  overridden: Record<CardField, boolean>
  /** Whether the form holds an edit that a save would write. */
  dirty: boolean
  /** Whether a TEXT field holds an unsaved edit. */
  textDirty: boolean
  /** Whether a pricing-source field (`path` or `pricingRegion`) holds an unsaved
   * edit; gates the manual pricing-sync button without false positives from
   * unrelated fields such as `updateChannel`. */
  pricingSyncDirty?: boolean
  /** Whether a save is crossing the wire. */
  saving: boolean
  /** Whether the last save did not land as staged; cleared by the next edit or save. */
  failed: boolean
  /** The Host's refusal of the last save, when the guard named one; cleared
   * by the next edit or save. */
  refusal: SaveRefusal | undefined
  /** Migration progress while the Host relocates the data directory. */
  migration: MigrationView | undefined
}

/** Partial draft patch for proactive-alert controls inside TokenUsageCard. */
export interface AlertsDraftPatch {
  enabled?: boolean
  inAppToast?: boolean
  osNotification?: boolean
  peakEnabled?: boolean
  peakLeadMinutes?: PeakAlertLeadMinutes
  peakNotifyOffPeak?: boolean
  budgetEnabled?: boolean
  contextAnomalyEnabled?: boolean
}

/** The form actions the card's slot entry injects. */
export interface CardActions {
  /** Stage draft text for one field. */
  editField: (field: CardField, text: string) => void
  /** Stage the sidebar-pin toggle; it commits only on save. */
  editPinned: (value: boolean) => void
  /** Stage the mutually exclusive sidebar entry mode (`more` / `pinned` / `summary`). */
  editSidebarEntryMode: (mode: SidebarEntryMode) => void
  /** Stage the settings-section toggle; it commits only on save. */
  editSettingsSection: (value: boolean) => void
  /** Stage the Beta Context Checkup toggle; it commits only on save. */
  editContextHealth: (value: boolean) => void
  /** Stage the unified active-compaction collaboration toggle; commits on save. */
  editActiveCompaction: (value: boolean) => void
  /** Stage the independent request-image compression toggle; commits on save. */
  editImageCompressionEnabled: (value: boolean) => void
  /** Stage the request-image compression preset tier; commits on save. */
  editImageCompressionPreset: (preset: ImageCompressionPreset) => void
  /** Stage the Agent usage tool toggle; it commits only on save. */
  editAgentTool: (value: boolean) => void
  /** Stage draft text for the request-pool display cap ('' restores default). */
  editRequestPoolLimit: (text: string) => void
  /** Stage draft limit text for one period and currency ('' clears limit). */
  editBudgetLimit: (period: 'daily' | 'monthly', currency: DisplayCurrency, text: string) => void
  /** Stage draft warning percentage text ('' restores default 80). */
  editBudgetWarnPct: (text: string) => void
  /** Stage the over-budget pause toggle; commits only on save. */
  editBudgetHardBlock: (value: boolean) => void
  /** Stage proactive light-reminder preferences; commits only on save. */
  editAlerts: (patch: AlertsDraftPatch) => void
  /** Commit proactive light-reminder preferences immediately from the secondary dialog. */
  saveAlerts: (nextAlerts: AlertsConfig | ResolvedAlertsConfig) => Promise<boolean>
  /** Commit the full excluded-cost provider list from the secondary management dialog. */
  saveExcludedCostProviders: (nextList: readonly string[]) => Promise<boolean>
  /** Commit the custom provider billing multiplier map from the secondary management dialog. */
  saveProviderCostMultipliers: (nextMultipliers: Readonly<Record<string, number>>) => Promise<boolean>
  /** Commit both excluded providers and custom multipliers together from the dialog. */
  saveProviderCostSettings: (
    nextExcluded: readonly string[],
    nextMultipliers: Readonly<Record<string, number>>,
  ) => Promise<boolean>
  /** Commit the full custom peak-pricing rule list from the peak-rules dialog. */
  savePeakRules: (nextRules: readonly PeakRuleOverride[]) => Promise<boolean>
  /** Commit the full per-provider spending budget map from the secondary dialog. */
  saveProviderBudgets: (nextProviders: Readonly<Record<string, ProviderBudgetConfig>>) => Promise<boolean>
  /** Commit the complete spending budget (global + per-provider) from the budget dialog. */
  saveBudget: (nextBudget: BudgetConfig | undefined) => Promise<boolean>
  /** Stage a clear for one field, so saving lets it re-inherit the composition layer. */
  clearField: (field: CardField) => void
  /** Write every staged edit, then re-seed from what the Host accepted. */
  save: () => void
  /** Drop every staged edit. */
  discard: () => void
}

/**
 * Stages the settings edits over the `token-usage` scope.
 *
 * The form publishes through a snapshot store because the slot component
 * reads through a snapshot selector while both the scope and the local drafts
 * change underneath; every projection is rebuilt from the two together. Only
 * fields the user touched are staged, so a save writes a sparse patch and
 * never restates fields it did not see.
 */
export class CardForm {
  private snapshotValue: CardState
  private readonly listeners = new Set<() => void>()
  private drafts: Partial<Record<CardField, string>> = {}
  /** Staged sidebar-pin toggle; undefined while untouched. */
  private draftPinned: boolean | undefined
  /** Staged sidebar mini summary toggle; undefined while untouched. */
  private draftSidebarSummary: boolean | undefined
  /** Staged settings-section toggle; undefined while untouched. */
  private draftSettingsSection: boolean | undefined
  /** Staged Beta Context Checkup toggle; undefined while untouched. */
  private draftContextHealth: boolean | undefined
  /** Staged unified active-compaction toggle; undefined while untouched. */
  private draftActiveCompaction: boolean | undefined
  /** Staged request-image compression toggle; undefined while untouched. */
  private draftImageCompressionEnabled: boolean | undefined
  /** Staged request-image compression preset tier; undefined while untouched. */
  private draftImageCompressionPreset: ImageCompressionPreset | undefined
  /** Staged Agent usage tool toggle; undefined while untouched. */
  private draftAgentTool: boolean | undefined
  /** Staged request-pool cap text; undefined while untouched. */
  private draftPoolLimit: string | undefined
  /** Staged budget fields tracked independently across CNY and USD. */
  private budgetDrafts: BudgetDrafts = {}
  /** Staged proactive-alert edits; undefined while untouched. */
  private alertsDraft: AlertsDraftPatch | undefined
  private saving = false
  private failed = false
  private refusal: SaveRefusal | undefined
  private migrationView: MigrationView | undefined
  private pollTimer: ReturnType<typeof setInterval> | undefined

  /**
   * @param target - the configuration source backing the main `token-usage` namespace.
   * @param contextHealthTarget - optional configuration source backing the `token-usage-context-health` sub-component.
   */
  constructor(
    private readonly target: CardFormTarget<SectionValue>,
    private readonly contextHealthTarget?: CardFormTarget<ContextHealthSectionValue>,
  ) {
    this.snapshotValue = this.project()
    target.subscribe(() => { this.publish() })
    contextHealthTarget?.subscribe(() => { this.publish() })
    // A relocation another surface started (or one left over from a boot)
    // shows its progress here too.
    void this.pollMigration()
  }

  /** @returns the store the card's component reads through its bound selector. */
  bind(): CardStore {
    return {
      getSnapshot: () => this.snapshotValue,
      subscribe: (listener) => {
        this.listeners.add(listener)
        return () => { this.listeners.delete(listener) }
      },
      set: (next) => { this.store(next) },
    }
  }

  /** @returns the edit, clear, save, and discard actions bound to this form. */
  actions(): CardActions {
    return {
      editField: (field, text) => {
        this.drafts[field] = text
        this.failed = false
        this.refusal = undefined
        this.publish()
      },
      editPinned: (value) => {
        this.draftPinned = value
        this.failed = false
        this.refusal = undefined
        this.publish()
      },
      editSidebarEntryMode: (mode) => {
        if (mode === 'summary') {
          this.draftPinned = false
          this.draftSidebarSummary = true
        } else if (mode === 'pinned') {
          this.draftPinned = true
          this.draftSidebarSummary = false
        } else {
          this.draftPinned = false
          this.draftSidebarSummary = false
        }
        this.failed = false
        this.refusal = undefined
        this.publish()
      },
      editSettingsSection: (value) => {
        this.draftSettingsSection = value
        this.failed = false
        this.refusal = undefined
        this.publish()
      },
      editContextHealth: (value) => {
        this.draftContextHealth = value
        this.failed = false
        this.refusal = undefined
        this.publish()
      },
      editActiveCompaction: (value) => {
        this.draftActiveCompaction = value
        this.failed = false
        this.refusal = undefined
        this.publish()
      },
      editImageCompressionEnabled: (value) => {
        this.draftImageCompressionEnabled = value
        this.failed = false
        this.refusal = undefined
        this.publish()
      },
      editImageCompressionPreset: (preset) => {
        this.draftImageCompressionPreset = preset
        this.failed = false
        this.refusal = undefined
        this.publish()
      },
      editAgentTool: (value) => {
        this.draftAgentTool = value
        this.failed = false
        this.refusal = undefined
        this.publish()
      },
      editRequestPoolLimit: (text) => {
        this.draftPoolLimit = text
        this.failed = false
        this.refusal = undefined
        this.publish()
      },
      editBudgetLimit: (period, currency, text) => {
        this.budgetDrafts[budgetLimitSlotKey(period, currency)] = text
        this.failed = false
        this.refusal = undefined
        this.publish()
      },
      editBudgetWarnPct: (text) => {
        this.budgetDrafts.warnPct = text
        this.failed = false
        this.refusal = undefined
        this.publish()
      },
      editBudgetHardBlock: (value) => {
        this.budgetDrafts.hardBlock = value
        this.failed = false
        this.refusal = undefined
        this.publish()
      },
      editAlerts: (patch) => {
        this.alertsDraft = { ...this.alertsDraft, ...patch }
        this.failed = false
        this.refusal = undefined
        this.publish()
      },
      saveAlerts: async (nextAlerts) => {
        const ok = await saveAlerts(this.target, nextAlerts)
        if (ok) {
          this.alertsDraft = undefined
          this.failed = false
          this.refusal = undefined
          this.publish()
        }
        return ok
      },
      saveExcludedCostProviders: (nextList) => saveExcludedCostProviders(this.target, nextList),
      saveProviderCostMultipliers: (nextMultipliers) => saveProviderCostMultipliers(this.target, nextMultipliers),
      saveProviderCostSettings: (nextExcluded, nextMultipliers) =>
        saveProviderCostSettings(this.target, nextExcluded, nextMultipliers),
      savePeakRules: (nextRules) => savePeakRules(this.target, nextRules),
      saveProviderBudgets: (nextProviders) => saveProviderBudgets(this.target, nextProviders),
      saveBudget: (nextBudget) => saveBudget(this.target, nextBudget),
      clearField: (field) => {
        this.drafts[field] = ''
        this.failed = false
        this.refusal = undefined
        this.publish()
      },
      save: () => { void this.save() },
      discard: () => {
        if (Object.keys(this.drafts).length === 0
          && this.draftPinned === undefined
          && this.draftSidebarSummary === undefined
          && this.draftSettingsSection === undefined
          && this.draftContextHealth === undefined
          && this.draftActiveCompaction === undefined
          && this.draftImageCompressionEnabled === undefined
          && this.draftImageCompressionPreset === undefined
          && this.draftAgentTool === undefined
          && this.draftPoolLimit === undefined
          && Object.keys(this.budgetDrafts).length === 0
          && this.alertsDraft === undefined
          && !this.failed) return
        this.drafts = {}
        this.draftPinned = undefined
        this.draftSidebarSummary = undefined
        this.draftSettingsSection = undefined
        this.draftContextHealth = undefined
        this.draftActiveCompaction = undefined
        this.draftImageCompressionEnabled = undefined
        this.draftImageCompressionPreset = undefined
        this.draftAgentTool = undefined
        this.draftPoolLimit = undefined
        this.budgetDrafts = {}
        this.alertsDraft = undefined
        this.failed = false
        this.refusal = undefined
        this.publish()
      },
    }
  }

  /**
   * Write the staged edits, then re-seed from what the Host accepted.
   *
   * The Host is the only authority on acceptance — an empty draft clears the
   * field, anything else stores the trimmed text (so blanking a control and
   * saving is the same gesture as clearing it). A save that did not land keeps
   * its drafts so the user can correct it instead of retyping. A landed save
   * that moved the data directory starts the migration poll: the Host
   * relocates as a two-phase commit and the card shows the file progress
   * until it settles.
   *
   * A staged directory edit is vetted through the plugin's guard route
   * before anything writes, and re-checked when the write did not land: the
   * settings wire swallows a refused write (the bound scope recovers
   * silently), so the guard is the only channel that can name the refusal —
   * otherwise the card could only say "did not land".
   */
  private async save(): Promise<void> {
    const edited = CARD_FIELDS.filter(field => this.drafts[field] !== undefined)
    // The staged pin and settings-section toggles ride the same save; each
    // writes an explicit true/false (never unset) so a composition-layer value
    // can still be switched from the card.
    const pinnedEffective = this.snapshot().value?.sidebarPinned === true
    const pinEdit = this.draftPinned !== undefined && this.draftPinned !== pinnedEffective
      ? this.draftPinned
      : undefined
    const summaryEffective = this.snapshot().value?.sidebarSummaryEnabled === true
    const summaryEdit = this.draftSidebarSummary !== undefined && this.draftSidebarSummary !== summaryEffective
      ? this.draftSidebarSummary
      : undefined
    const sectionEdit = this.draftSettingsSection
    const chAvailable = this.isContextHealthSubcomponentAvailable()
    const chEffective = this.effectiveContextHealthEnabled()
    const contextHealthEdit = chAvailable && this.draftContextHealth !== undefined && this.draftContextHealth !== chEffective
      ? this.draftContextHealth
      : undefined
    const activeEffective = this.effectiveActiveCompactionEnabled()
    const activeChanged = chAvailable && this.draftActiveCompaction !== undefined
      && this.draftActiveCompaction !== activeEffective
    const nextActiveCompaction: ActiveCompactionSectionValue | undefined = activeChanged
      ? {
        enabled: this.draftActiveCompaction!,
        toolEnabled: this.draftActiveCompaction!,
        advisoryEnabled: this.draftActiveCompaction!,
      }
      : undefined
    const imageCompEnabledEffective = this.effectiveImageCompressionEnabled()
    const imageCompPresetEffective = this.effectiveImageCompressionPreset()
    const imageCompEnabledChanged = chAvailable
      && this.draftImageCompressionEnabled !== undefined
      && this.draftImageCompressionEnabled !== imageCompEnabledEffective
    const imageCompPresetChanged = chAvailable
      && this.draftImageCompressionPreset !== undefined
      && this.draftImageCompressionPreset !== imageCompPresetEffective
    const nextImageCompression: ImageCompressionSectionValue | undefined = (imageCompEnabledChanged || imageCompPresetChanged)
      ? (() => {
        const stored = this.contextHealthStoredValue('imageCompression')
        const preserved: ImageCompressionSectionValue = isPlainRecord(stored)
          ? {
            ...(typeof stored['maxLongEdge'] === 'number' ? { maxLongEdge: stored['maxLongEdge'] } : {}),
            ...(typeof stored['targetBytes'] === 'number' ? { targetBytes: stored['targetBytes'] } : {}),
            ...(typeof stored['maxBytes'] === 'number' ? { maxBytes: stored['maxBytes'] } : {}),
          }
          : {}
        return {
          ...preserved,
          enabled: this.draftImageCompressionEnabled ?? imageCompEnabledEffective,
          preset: this.draftImageCompressionPreset ?? imageCompPresetEffective,
        }
      })()
      : undefined
    const agentToolEffective = this.snapshot().value?.agentToolEnabled === true
    const agentToolEdit = this.draftAgentTool !== undefined && this.draftAgentTool !== agentToolEffective
      ? this.draftAgentTool
      : undefined
    const agentToolAction = agentToolEdit === undefined
      ? undefined
      : agentToolEdit
        ? 'set-true'
        : this.inheritedAgentToolEnabled()
          ? 'set-false'
          : 'unset'
    const poolEffective = this.effectivePoolLimit()
    const poolChanged = this.draftPoolLimit !== undefined && this.draftPoolLimit.trim() !== poolEffective
    const poolEdit = poolChanged ? parseRequestPoolLimitInput(this.draftPoolLimit!) : undefined
    const budgetState = this.evaluateBudgetDrafts()
    const alertsEval = this.evaluateAlertsDraft()
    if ((edited.length === 0
        && pinEdit === undefined
        && summaryEdit === undefined
        && sectionEdit === undefined
        && contextHealthEdit === undefined
        && nextActiveCompaction === undefined
        && nextImageCompression === undefined
        && agentToolAction === undefined
        && poolEdit === undefined
        && !budgetState.dirty
        && !alertsEval.dirty)
      || this.saving) return
    if (poolEdit?.kind === 'invalid' || budgetState.anyInvalid) {
      this.failed = true
      this.refusal = undefined
      this.publish()
      return
    }
    const nextBudget = budgetState.dirty ? this.buildNextBudget() : undefined
    // Snapshot the intended writes: a keystroke mid-await must not change what
    // this save commits.
    const intended = edited.map(field => [field, this.drafts[field]!.trim()] as const)
    this.saving = true
    this.failed = false
    this.refusal = undefined
    this.publish()
    const pathEdit = intended.find(([field]) => field === 'path')
    if (pathEdit !== undefined) {
      const blocked = await this.guard(pathEdit[1])
      if (blocked !== undefined) {
        // Refused up front: nothing writes, the drafts stay staged, and the
        // notice says exactly what to end before saving again.
        this.saving = false
        this.failed = true
        this.refusal = blocked
        this.publish()
        return
      }
    }
    let landed = true
    try {
      for (const [field, text] of intended) {
        if (text === '') await this.target.unset(field)
        else await this.target.set(field, text)
      }
      if (pinEdit !== undefined) await this.target.set('sidebarPinned', pinEdit)
      if (summaryEdit !== undefined) await this.target.set('sidebarSummaryEnabled', summaryEdit)
      if (sectionEdit !== undefined) await this.target.set('settingsSectionEnabled', sectionEdit)
      const chWriteTarget = this.contextHealthWriteTarget()
      if (contextHealthEdit !== undefined) await chWriteTarget.set('contextHealthEnabled', contextHealthEdit)
      if (nextActiveCompaction !== undefined) await chWriteTarget.set('activeCompaction', nextActiveCompaction)
      if (nextImageCompression !== undefined) await chWriteTarget.set('imageCompression', nextImageCompression)
      if (agentToolAction === 'set-true') await this.target.set('agentToolEnabled', true)
      else if (agentToolAction === 'set-false') await this.target.set('agentToolEnabled', false)
      else if (agentToolAction === 'unset') await this.target.unset('agentToolEnabled')
      if (poolEdit?.kind === 'unset') await this.target.unset('requestPoolLimit')
      else if (poolEdit?.kind === 'value') await this.target.set('requestPoolLimit', poolEdit.value)
      if (budgetState.dirty) {
        if (nextBudget === undefined) await this.target.unset('budget')
        else await this.target.set('budget', nextBudget)
      }
      const nextAlerts = alertsEval.dirty
        ? (!this.hasInheritedNonDefaultAlerts() && alertsConfigEquals(alertsEval.staged, DEFAULT_ALERTS_CONFIG)
          ? undefined
          : serializeAlertsConfig(alertsEval.staged))
        : undefined
      if (alertsEval.dirty) {
        if (nextAlerts === undefined) await this.target.unset('alerts')
        else await this.target.set('alerts', nextAlerts)
      }
      // Read back: the Host's validators own the constraints no schema
      // expresses, so acceptance is judged from the stored layers.
      for (const [field, text] of intended) {
        if (text === '' ? this.stored(field) : this.storedValue(field) !== text) {
          landed = false
          break
        }
      }
      if (pinEdit !== undefined && this.storedValue('sidebarPinned') !== pinEdit) landed = false
      if (summaryEdit !== undefined && this.storedValue('sidebarSummaryEnabled') !== summaryEdit) landed = false
      if (sectionEdit !== undefined && this.storedValue('settingsSectionEnabled') !== sectionEdit) landed = false
      if (contextHealthEdit !== undefined && this.contextHealthStoredValue('contextHealthEnabled') !== contextHealthEdit) {
        landed = false
      }
      if (nextActiveCompaction !== undefined) {
        const storedActive = this.contextHealthStoredValue('activeCompaction')
        if (!isPlainRecord(storedActive)
          || storedActive['enabled'] !== nextActiveCompaction.enabled
          || storedActive['toolEnabled'] !== nextActiveCompaction.toolEnabled
          || storedActive['advisoryEnabled'] !== nextActiveCompaction.advisoryEnabled) {
          landed = false
        }
      }
      if (nextImageCompression !== undefined) {
        const storedImageComp = this.contextHealthStoredValue('imageCompression')
        if (!isPlainRecord(storedImageComp)
          || storedImageComp['enabled'] !== nextImageCompression.enabled
          || storedImageComp['preset'] !== nextImageCompression.preset) {
          landed = false
        }
      }
      if (agentToolAction === 'set-true' && this.storedValue('agentToolEnabled') !== true) landed = false
      else if (agentToolAction === 'set-false' && this.storedValue('agentToolEnabled') !== false) landed = false
      else if (agentToolAction === 'unset' && this.stored('agentToolEnabled')) landed = false
      if (poolEdit?.kind === 'unset' && this.stored('requestPoolLimit')) landed = false
      if (poolEdit?.kind === 'value' && this.storedValue('requestPoolLimit') !== poolEdit.value) landed = false
      if (budgetState.dirty) {
        if (nextBudget === undefined ? this.stored('budget') : !budgetEquals(this.storedValue('budget'), nextBudget)) {
          landed = false
        }
      }
      if (alertsEval.dirty) {
        if (nextAlerts === undefined
          ? this.stored('alerts')
          : !alertsConfigEquals(this.storedValue('alerts'), nextAlerts)) {
          landed = false
        }
      }
    } catch (_settingsWriteFailure) {
      landed = false
    }
    // A directory write that did not land is usually the Host's validator
    // refusing between the pre-check and the write (a session started
    // mid-save); ask the guard again so the notice still names it.
    if (!landed && pathEdit !== undefined) {
      const blocked = await this.guard(pathEdit[1])
      if (blocked !== undefined) this.refusal = blocked
    }
    if (landed) {
      for (const [field, _text] of intended) delete this.drafts[field]
      this.draftPinned = undefined
      this.draftSidebarSummary = undefined
      this.draftSettingsSection = undefined
      this.draftContextHealth = undefined
      this.draftActiveCompaction = undefined
      this.draftImageCompressionEnabled = undefined
      this.draftImageCompressionPreset = undefined
      this.draftAgentTool = undefined
      if (poolChanged) this.draftPoolLimit = undefined
      if (budgetState.dirty) this.budgetDrafts = {}
      if (alertsEval.dirty) this.alertsDraft = undefined
    }
    this.saving = false
    this.failed = !landed
    if (landed && intended.some(([field]) => field === 'path')) void this.pollMigration()
    if (landed && (budgetState.dirty || intended.some(([field]) => field === 'pricingRegion' || field === 'path'))) {
      pricingTableChanged()
    }
    if (landed && alertsEval.dirty) {
      alertsConfigChanged()
    }
    if (landed && intended.some(([field]) => field === 'updateChannel')) {
      updateChannelChanged()
    }
    this.publish()
  }

  /**
   * Ask the Host's guard route whether saving this directory would be refused
   * right now; a transport failure stays advisory (the write path's own
   * read-back still governs acceptance).
   * @param path - the staged path text ('' for the clear-to-default gesture).
   * @returns the refusal to show, or undefined when the save may proceed.
   */
  private async guard(path: string): Promise<SaveRefusal | undefined> {
    try {
      const response = await fetch(`${DIR_GUARD_PATH}?path=${encodeURIComponent(path)}`)
      if (!response.ok) return undefined
      const body = await response.json() as DirectoryGuardView
      if (body.blocked === true && typeof body.interactingSessions === 'number' && body.interactingSessions > 0) {
        return { kind: 'sessions-interacting', interactingSessions: body.interactingSessions }
      }
    } catch (_guardFailure) {
      // Unreachable guard: proceed to the write and let acceptance speak.
    }
    return undefined
  }

  /**
   * Poll the Host's migration endpoint until it answers null (no migration
   * running), publishing each progress step.
   */
  private async pollMigration(): Promise<void> {
    if (this.pollTimer !== undefined) return
    const tick = async (): Promise<void> => {
      let view: MigrationView | undefined
      try {
        const response = await fetch(MIGRATION_PATH)
        if (response.ok) {
          const body = await response.json() as MigrationView | null
          if (body !== null
            && (body.phase === 'copying' || body.phase === 'cleaning')
            && typeof body.done === 'number' && typeof body.total === 'number') {
            view = body
          }
        }
      } catch (_migrationPollFailure) {
        // The next tick retries; a transient read must not end the poll.
      }
      if (view === undefined && this.migrationView === undefined) {
        this.stopPolling()
        return
      }
      const settled = view === undefined
      if (settled) this.stopPolling()
      this.migrationView = view
      this.publish()
    }
    await tick()
    if (this.pollTimer === undefined && this.migrationView !== undefined) {
      this.pollTimer = setInterval(() => { void tick() }, 300)
    }
  }

  /** Stop the poll timer; the progress line leaves with the next publish. */
  private stopPolling(): void {
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    }
  }

  private snapshot(): CardFormTargetSnapshot<SectionValue> {
    return this.target.getSnapshot()
  }

  private contextHealthWriteTarget(): CardFormTarget<ContextHealthSectionValue> {
    return this.contextHealthTarget ?? (this.target as unknown as CardFormTarget<ContextHealthSectionValue>)
  }

  private isContextHealthSubcomponentAvailable(): boolean {
    if (this.contextHealthTarget === undefined) return true
    return this.contextHealthTarget.getSnapshot().status === 'ready'
  }

  private isContextHealthWritable(): boolean {
    if (this.contextHealthTarget === undefined) return this.snapshot().writable
    const snap = this.contextHealthTarget.getSnapshot()
    return snap.status === 'ready' && snap.writable
  }

  private effectiveContextHealthEnabled(): boolean {
    if (this.contextHealthTarget !== undefined) {
      const snap = this.contextHealthTarget.getSnapshot()
      if (snap.status !== 'ready') return false
      if (snap.value?.contextHealthEnabled !== undefined) {
        return snap.value.contextHealthEnabled === true
      }
      return this.snapshot().value?.contextHealthEnabled === true
    }
    return this.snapshot().value?.contextHealthEnabled === true
  }

  private effectiveActiveCompactionEnabled(): boolean {
    const raw = this.contextHealthTarget !== undefined
      ? (() => {
        const snap = this.contextHealthTarget.getSnapshot()
        return snap.status === 'ready' ? snap.value?.activeCompaction : undefined
      })()
      : this.snapshot().value?.activeCompaction
    if (raw === undefined) return false
    if (raw.enabled !== undefined) return raw.enabled === true
    return raw.toolEnabled === true || raw.advisoryEnabled === true
  }

  private effectiveImageCompression(): ImageCompressionSectionValue | undefined {
    if (this.contextHealthTarget !== undefined) {
      const snap = this.contextHealthTarget.getSnapshot()
      return snap.status === 'ready' ? snap.value?.imageCompression : undefined
    }
    return this.snapshot().value?.imageCompression
  }

  private effectiveImageCompressionEnabled(): boolean {
    return this.effectiveImageCompression()?.enabled === true
  }

  private effectiveImageCompressionPreset(): ImageCompressionPreset {
    const raw = this.effectiveImageCompression()?.preset
    return isImageCompressionPreset(raw) ? raw : DEFAULT_IMAGE_COMPRESSION_PRESET
  }

  private contextHealthStoredValue(field: string): unknown {
    const rawUser = this.contextHealthTarget !== undefined
      ? this.contextHealthTarget.getSnapshot().user
      : this.snapshot().user
    return isPlainRecord(rawUser) ? rawUser[field] : undefined
  }

  /** The raw user layer narrowed to a record; the wire answer is `unknown`. */
  private userLayer(): Record<string, unknown> | undefined {
    const user = this.snapshot().user
    return typeof user === 'object' && user !== null ? user as Record<string, unknown> : undefined
  }

  private storedValue(field: string): unknown {
    return this.userLayer()?.[field]
  }

  private stored(field: string): boolean {
    const user = this.userLayer()
    return user !== undefined && Object.hasOwn(user, field)
  }

  private inheritedAgentToolEnabled(): boolean {
    const baseVal = (this.snapshot() as { base?: SectionValue }).base?.agentToolEnabled
    if (typeof baseVal === 'boolean') return baseVal
    return !this.stored('agentToolEnabled') && this.snapshot().value?.agentToolEnabled === true
  }

  /** The resolved (draft-free) request-pool display cap text; '' means default. */
  private effectivePoolLimit(): string {
    const value = this.snapshot().value?.requestPoolLimit
    return typeof value === 'number' && Number.isInteger(value) ? String(value) : ''
  }

  /** The resolved (draft-free) text of one field; '' means inherited. */
  private effectiveOf(field: CardField): string {
    const value = this.snapshot().value?.[field]
    if (typeof value !== 'string') return ''
    if (field === 'updateChannel' && value === 'auto') return ''
    return value
  }

  /** The effective (draft-or-resolved) text of one field; '' means inherited. */
  private textOf(field: CardField): string {
    return this.drafts[field] ?? this.effectiveOf(field)
  }

  private effectiveBudgetConfig(): BudgetConfig | undefined {
    const raw = this.snapshot().value?.budget
    return isPlainRecord(raw) ? raw : undefined
  }

  private userBudgetConfig(): BudgetConfig | undefined {
    const raw = this.storedValue('budget')
    return isPlainRecord(raw) ? raw as BudgetConfig : undefined
  }

  private baseBudgetConfig(): BudgetConfig | undefined {
    const raw = (this.snapshot() as { base?: SectionValue }).base?.budget
    return isPlainRecord(raw) ? raw : undefined
  }

  private effectiveBudgetLimitText(period: BudgetPeriodKind, currency: DisplayCurrency): string {
    const key = currency === 'USD' ? 'usd' : 'cny'
    const raw = this.effectiveBudgetConfig()?.[period]?.[key]
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? String(raw) : ''
  }

  private effectiveBudgetWarnPctText(): string {
    const raw = this.effectiveBudgetConfig()?.warnRatio
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return ''
    if (raw < BUDGET_WARN_RATIO_MIN || raw > BUDGET_WARN_RATIO_MAX) return ''
    return String(Math.round(raw * 100))
  }

  private effectiveBudgetHardBlock(): boolean {
    return this.effectiveBudgetConfig()?.hardBlock === true
  }

  private effectiveExcludedCostProviders(): string[] {
    return normalizeExcludedCostProviders(this.snapshot().value?.excludedCostProviders)
  }

  private effectiveProviderCostMultipliers(): Record<string, number> {
    return normalizeProviderCostMultipliers(this.snapshot().value?.providerCostMultipliers)
  }

  private effectivePeakRules(): PeakRuleOverride[] {
    return normalizePeakRulesConfig(this.snapshot().value?.peakRules)
  }

  private hasInheritedNonDefaultAlerts(): boolean {
    return hasInheritedNonDefaultAlerts(this.snapshot())
  }

  private evaluateAlertsDraft(): {
    effective: ResolvedAlertsConfig
    staged: ResolvedAlertsConfig
    dirty: boolean
    overridden: boolean
  } {
    const effective = resolveAlertsConfig(this.snapshot().value?.alerts)
    const draft = this.alertsDraft
    const staged: ResolvedAlertsConfig = draft === undefined
      ? effective
      : {
          enabled: draft.enabled ?? effective.enabled,
          inAppToast: draft.inAppToast ?? effective.inAppToast,
          osNotification: draft.osNotification ?? effective.osNotification,
          peak: {
            enabled: draft.peakEnabled ?? effective.peak.enabled,
            leadMinutes: draft.peakLeadMinutes ?? effective.peak.leadMinutes,
            notifyOffPeak: draft.peakNotifyOffPeak ?? effective.peak.notifyOffPeak,
          },
          budget: {
            enabled: draft.budgetEnabled ?? effective.budget.enabled,
          },
          contextAnomaly: {
            enabled: draft.contextAnomalyEnabled ?? effective.contextAnomaly.enabled,
          },
        }
    const dirty = !alertsConfigEquals(staged, effective)
    const overridden = dirty
      ? (this.hasInheritedNonDefaultAlerts() || !alertsConfigEquals(staged, DEFAULT_ALERTS_CONFIG))
      : this.stored('alerts')
    return { effective, staged, dirty, overridden }
  }

  private evaluateBudgetDrafts(): {
    dirty: boolean
    anyInvalid: boolean
    dailyCnyInvalid: boolean
    dailyUsdInvalid: boolean
    monthlyCnyInvalid: boolean
    monthlyUsdInvalid: boolean
    warnPctInvalid: boolean
    providerConflicts: readonly ProviderLimitConflict[]
  } {
    const effDailyCny = this.effectiveBudgetLimitText('daily', 'CNY')
    const effDailyUsd = this.effectiveBudgetLimitText('daily', 'USD')
    const effMonthlyCny = this.effectiveBudgetLimitText('monthly', 'CNY')
    const effMonthlyUsd = this.effectiveBudgetLimitText('monthly', 'USD')
    const effWarnPct = this.effectiveBudgetWarnPctText()
    const effHardBlock = this.effectiveBudgetHardBlock()

    const { dailyCny, dailyUsd, monthlyCny, monthlyUsd, warnPct, hardBlock } = this.budgetDrafts
    const dailyCnySyntaxInvalid = dailyCny !== undefined && parseBudgetLimitInput(dailyCny).kind === 'invalid'
    const dailyUsdSyntaxInvalid = dailyUsd !== undefined && parseBudgetLimitInput(dailyUsd).kind === 'invalid'
    const monthlyCnySyntaxInvalid = monthlyCny !== undefined && parseBudgetLimitInput(monthlyCny).kind === 'invalid'
    const monthlyUsdSyntaxInvalid = monthlyUsd !== undefined && parseBudgetLimitInput(monthlyUsd).kind === 'invalid'
    const warnPctInvalid = warnPct !== undefined && parseBudgetWarnPctInput(warnPct).kind === 'invalid'

    const effBudget = this.effectiveBudgetConfig()
    const resolveEffectiveAmount = (
      period: BudgetPeriodKind,
      currency: DisplayCurrency,
      draft: string | undefined,
      syntaxInvalid: boolean,
    ): number | undefined => {
      if (syntaxInvalid) return undefined
      if (draft !== undefined) {
        const parsed = parseBudgetLimitInput(draft)
        if (parsed.kind === 'value') return parsed.value
        if (parsed.kind === 'clear') return undefined
      }
      const key = currency === 'USD' ? 'usd' : 'cny'
      const raw = effBudget?.[period]?.[key]
      return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : undefined
    }
    const dCny = resolveEffectiveAmount('daily', 'CNY', dailyCny, dailyCnySyntaxInvalid)
    const dUsd = resolveEffectiveAmount('daily', 'USD', dailyUsd, dailyUsdSyntaxInvalid)
    const mCny = resolveEffectiveAmount('monthly', 'CNY', monthlyCny, monthlyCnySyntaxInvalid)
    const mUsd = resolveEffectiveAmount('monthly', 'USD', monthlyUsd, monthlyUsdSyntaxInvalid)
    const stagedGlobal: BudgetConfig = {
      ...(dCny !== undefined || dUsd !== undefined ? {
        daily: {
          ...(dCny !== undefined ? { cny: dCny } : {}),
          ...(dUsd !== undefined ? { usd: dUsd } : {}),
        },
      } : {}),
      ...(mCny !== undefined || mUsd !== undefined ? {
        monthly: {
          ...(mCny !== undefined ? { cny: mCny } : {}),
          ...(mUsd !== undefined ? { usd: mUsd } : {}),
        },
      } : {}),
      ...(effBudget?.providers !== undefined ? { providers: effBudget.providers } : {}),
    }
    const providerConflicts = findProviderBudgetExceedances(stagedGlobal)
    const dailyCnyInvalid = dailyCnySyntaxInvalid
      || providerConflicts.some(c => c.period === 'daily' && c.currency === 'CNY')
    const dailyUsdInvalid = dailyUsdSyntaxInvalid
      || providerConflicts.some(c => c.period === 'daily' && c.currency === 'USD')
    const monthlyCnyInvalid = monthlyCnySyntaxInvalid
      || providerConflicts.some(c => c.period === 'monthly' && c.currency === 'CNY')
    const monthlyUsdInvalid = monthlyUsdSyntaxInvalid
      || providerConflicts.some(c => c.period === 'monthly' && c.currency === 'USD')

    const dirty = (dailyCny !== undefined && dailyCny.trim() !== effDailyCny)
      || (dailyUsd !== undefined && dailyUsd.trim() !== effDailyUsd)
      || (monthlyCny !== undefined && monthlyCny.trim() !== effMonthlyCny)
      || (monthlyUsd !== undefined && monthlyUsd.trim() !== effMonthlyUsd)
      || (warnPct !== undefined && warnPct.trim() !== effWarnPct)
      || (hardBlock !== undefined && hardBlock !== effHardBlock)

    return {
      dirty,
      anyInvalid: dailyCnyInvalid || dailyUsdInvalid || monthlyCnyInvalid || monthlyUsdInvalid || warnPctInvalid,
      dailyCnyInvalid,
      dailyUsdInvalid,
      monthlyCnyInvalid,
      monthlyUsdInvalid,
      warnPctInvalid,
      providerConflicts,
    }
  }

  private hasInheritedPositiveLimit(period: BudgetPeriodKind, currency: DisplayCurrency): boolean {
    const key = currency === 'USD' ? 'usd' : 'cny'
    const base = this.baseBudgetConfig()
    if (base !== undefined) {
      const baseVal = base[period]?.[key]
      return typeof baseVal === 'number' && Number.isFinite(baseVal) && baseVal > 0
    }
    const userVal = this.userBudgetConfig()?.[period]?.[key]
    const effVal = this.effectiveBudgetConfig()?.[period]?.[key]
    if (userVal === undefined && typeof effVal === 'number' && Number.isFinite(effVal) && effVal > 0) {
      return true
    }
    // Preserve an existing explicit 0 override in user layer when base layer is omitted on the snapshot.
    return userVal === 0 && effVal === 0
  }

  private resolvePeriodForSave(period: BudgetPeriodKind): BudgetAmountByCurrency | undefined {
    const userAmounts = this.userBudgetConfig()?.[period]
    const out: BudgetAmountByCurrency = {}
    for (const currency of ['CNY', 'USD'] as const) {
      const key = currency === 'USD' ? 'usd' : 'cny'
      const draft = this.budgetDrafts[budgetLimitSlotKey(period, currency)]
      if (draft === undefined) {
        const prev = userAmounts?.[key]
        if (typeof prev === 'number' && Number.isFinite(prev) && prev >= 0) {
          out[key] = prev
        }
        continue
      }
      const parsed = parseBudgetLimitInput(draft)
      if (parsed.kind === 'value') {
        out[key] = parsed.value
      } else if (parsed.kind === 'clear' && this.hasInheritedPositiveLimit(period, currency)) {
        out[key] = 0
      }
    }
    return out.cny !== undefined || out.usd !== undefined ? out : undefined
  }

  private buildNextBudget(): BudgetConfig | undefined {
    const next: BudgetConfig = {}
    const daily = this.resolvePeriodForSave('daily')
    const monthly = this.resolvePeriodForSave('monthly')
    if (daily !== undefined) next.daily = daily
    if (monthly !== undefined) next.monthly = monthly

    const userBudget = this.userBudgetConfig()
    const baseBudget = this.baseBudgetConfig()
    const effBudget = this.effectiveBudgetConfig()

    if (this.budgetDrafts.warnPct === undefined) {
      const prevWarn = userBudget?.warnRatio
      if (typeof prevWarn === 'number' && Number.isFinite(prevWarn)) {
        next.warnRatio = prevWarn
      }
    } else {
      const parsed = parseBudgetWarnPctInput(this.budgetDrafts.warnPct)
      if (parsed.kind === 'value') {
        next.warnRatio = Number((parsed.value / 100).toFixed(2))
      } else if (parsed.kind === 'default') {
        const inheritedWarn = baseBudget !== undefined
          ? baseBudget.warnRatio
          : (userBudget?.warnRatio === undefined ? effBudget?.warnRatio : undefined)
        if (typeof inheritedWarn === 'number' && inheritedWarn !== BUDGET_WARN_RATIO_DEFAULT) {
          next.warnRatio = BUDGET_WARN_RATIO_DEFAULT
        }
      }
    }

    if (this.budgetDrafts.hardBlock === undefined) {
      if (typeof userBudget?.hardBlock === 'boolean') {
        next.hardBlock = userBudget.hardBlock
      }
    } else if (this.budgetDrafts.hardBlock) {
      next.hardBlock = true
    } else {
      const inheritedHardBlock = baseBudget !== undefined
        ? baseBudget.hardBlock === true
        : (userBudget?.hardBlock === undefined && effBudget?.hardBlock === true)
      if (inheritedHardBlock) {
        next.hardBlock = false
      }
    }

    const preservedProviders = sanitizeProviderBudgets(userBudget?.providers)
    if (preservedProviders !== undefined) {
      next.providers = preservedProviders
    }

    return next.daily !== undefined
      || next.monthly !== undefined
      || next.warnRatio !== undefined
      || next.hardBlock !== undefined
      || next.providers !== undefined
      ? next
      : undefined
  }

  private project(): CardState {
    const snapshot = this.snapshot()
    const pinnedEffective = snapshot.value?.sidebarPinned === true
    const summaryEffective = snapshot.value?.sidebarSummaryEnabled === true
    const effectiveSummaryStaged = this.draftSidebarSummary ?? summaryEffective
    const effectivePinnedStaged = this.draftPinned ?? pinnedEffective
    const sidebarEntryMode: SidebarEntryMode = effectiveSummaryStaged
      ? 'summary'
      : effectivePinnedStaged
        ? 'pinned'
        : 'more'
    const sectionEffective = snapshot.value?.settingsSectionEnabled !== false
    const contextHealthSubcomponentAvailable = this.isContextHealthSubcomponentAvailable()
    const contextHealthWritable = this.isContextHealthWritable()
    const contextHealthEffective = this.effectiveContextHealthEnabled()
    const activeCompactionEffective = this.effectiveActiveCompactionEnabled()
    const imageCompressionEnabledEffective = this.effectiveImageCompressionEnabled()
    const imageCompressionPresetEffective = this.effectiveImageCompressionPreset()
    const agentToolEffective = snapshot.value?.agentToolEnabled === true
    const poolEffective = this.effectivePoolLimit()
    const poolText = this.draftPoolLimit ?? poolEffective
    const poolDirty = this.draftPoolLimit !== undefined && this.draftPoolLimit.trim() !== poolEffective
    const poolInvalid = this.draftPoolLimit !== undefined && parseRequestPoolLimitInput(this.draftPoolLimit).kind === 'invalid'
    const poolOverridden = this.draftPoolLimit !== undefined
      ? this.draftPoolLimit.trim() !== ''
      : this.stored('requestPoolLimit')
    const fields = {} as Record<CardField, string>
    const overridden = {} as Record<CardField, boolean>
    let textDirty = false
    let pricingSyncDirty = false
    for (const field of CARD_FIELDS) {
      fields[field] = this.textOf(field)
      // A staged edit answers for itself, so the override badge previews the
      // save rather than reporting a state the pending edit contradicts.
      overridden[field] = this.drafts[field] !== undefined
        ? this.drafts[field]!.trim() !== ''
        : this.stored(field)
      if (this.drafts[field] !== undefined && this.drafts[field] !== this.effectiveOf(field)) {
        textDirty = true
        if (field === 'path' || field === 'pricingRegion') pricingSyncDirty = true
      }
    }
    const activeCurrency: DisplayCurrency = fields.pricingRegion === 'overseas' ? 'USD' : 'CNY'
    const budgetEval = this.evaluateBudgetDrafts()
    const dailyDraft = this.budgetDrafts[budgetLimitSlotKey('daily', activeCurrency)]
    const monthlyDraft = this.budgetDrafts[budgetLimitSlotKey('monthly', activeCurrency)]
    const dailyInvalid = activeCurrency === 'USD' ? budgetEval.dailyUsdInvalid : budgetEval.dailyCnyInvalid
    const monthlyInvalid = activeCurrency === 'USD' ? budgetEval.monthlyUsdInvalid : budgetEval.monthlyCnyInvalid
    const budgetOverridden = budgetEval.dirty
      ? (!budgetEval.anyInvalid && this.buildNextBudget() !== undefined)
      : this.stored('budget')
    const excludedCostProviders = this.effectiveExcludedCostProviders()
    const excludedCostProvidersOverridden = this.stored('excludedCostProviders')
    const providerCostMultipliers = this.effectiveProviderCostMultipliers()
    const providerCostMultipliersOverridden = this.stored('providerCostMultipliers')
    const peakRules = this.effectivePeakRules()
    const peakRulesOverridden = this.stored('peakRules')
    const alertsEval = this.evaluateAlertsDraft()
    const effBudget = this.effectiveBudgetConfig()
    const providerBudgets = sanitizeProviderBudgets(effBudget?.providers) ?? {}
    const budgetState: BudgetFormState = {
      currency: activeCurrency,
      dailyText: dailyDraft ?? this.effectiveBudgetLimitText('daily', activeCurrency),
      monthlyText: monthlyDraft ?? this.effectiveBudgetLimitText('monthly', activeCurrency),
      warnPctText: this.budgetDrafts.warnPct ?? this.effectiveBudgetWarnPctText(),
      hardBlock: this.budgetDrafts.hardBlock ?? this.effectiveBudgetHardBlock(),
      dailyInvalid,
      monthlyInvalid,
      warnPctInvalid: budgetEval.warnPctInvalid,
      invalid: budgetEval.anyInvalid,
      overridden: budgetOverridden,
      providerBudgets,
      globalLimits: {
        ...(effBudget?.daily !== undefined ? { daily: effBudget.daily } : {}),
        ...(effBudget?.monthly !== undefined ? { monthly: effBudget.monthly } : {}),
        ...(typeof effBudget?.warnRatio === 'number' ? { warnRatio: effBudget.warnRatio } : {}),
        ...(typeof effBudget?.hardBlock === 'boolean' ? { hardBlock: effBudget.hardBlock } : {}),
      },
      providerConflicts: budgetEval.providerConflicts,
    }
    return {
      available: snapshot.status === 'ready',
      writable: snapshot.writable,
      sidebarPinned: pinnedEffective,
      pinnedDraft: this.draftPinned,
      sidebarSummaryEnabled: summaryEffective,
      sidebarSummaryDraft: this.draftSidebarSummary,
      sidebarEntryMode,
      settingsSectionEnabled: sectionEffective,
      settingsSectionDraft: this.draftSettingsSection,
      contextHealthSubcomponentAvailable,
      contextHealthWritable,
      contextHealthEnabled: contextHealthEffective,
      contextHealthDraft: contextHealthSubcomponentAvailable ? this.draftContextHealth : undefined,
      activeCompactionEnabled: activeCompactionEffective,
      activeCompactionDraft: contextHealthSubcomponentAvailable ? this.draftActiveCompaction : undefined,
      imageCompressionEnabled: imageCompressionEnabledEffective,
      imageCompressionEnabledDraft: contextHealthSubcomponentAvailable ? this.draftImageCompressionEnabled : undefined,
      imageCompressionPreset: imageCompressionPresetEffective,
      imageCompressionPresetDraft: contextHealthSubcomponentAvailable ? this.draftImageCompressionPreset : undefined,
      agentToolEnabled: agentToolEffective,
      agentToolDraft: this.draftAgentTool,
      requestPoolLimitText: poolText,
      requestPoolLimitOverridden: poolOverridden,
      requestPoolLimitInvalid: poolInvalid,
      fields,
      budget: budgetState,
      excludedCostProviders,
      excludedCostProvidersOverridden,
      providerCostMultipliers,
      providerCostMultipliersOverridden,
      peakRules,
      peakRulesOverridden,
      alerts: alertsEval.staged,
      alertsOverridden: alertsEval.overridden,
      overridden,
      dirty: textDirty
        || (this.draftPinned !== undefined && this.draftPinned !== pinnedEffective)
        || (this.draftSidebarSummary !== undefined && this.draftSidebarSummary !== summaryEffective)
        || (this.draftSettingsSection !== undefined && this.draftSettingsSection !== sectionEffective)
        || (contextHealthSubcomponentAvailable && this.draftContextHealth !== undefined && this.draftContextHealth !== contextHealthEffective)
        || (contextHealthSubcomponentAvailable && this.draftActiveCompaction !== undefined && this.draftActiveCompaction !== activeCompactionEffective)
        || (contextHealthSubcomponentAvailable && this.draftImageCompressionEnabled !== undefined && this.draftImageCompressionEnabled !== imageCompressionEnabledEffective)
        || (contextHealthSubcomponentAvailable && this.draftImageCompressionPreset !== undefined && this.draftImageCompressionPreset !== imageCompressionPresetEffective)
        || (this.draftAgentTool !== undefined && this.draftAgentTool !== agentToolEffective)
        || poolDirty
        || budgetEval.dirty
        || alertsEval.dirty,
      textDirty,
      pricingSyncDirty,
      saving: this.saving,
      failed: this.failed,
      refusal: this.refusal,
      migration: this.migrationView,
    }
  }

  /** Replace the snapshot reference and notify, only when the fact moved. */
  private store(next: CardState): void {
    if (next === this.snapshotValue) return
    this.snapshotValue = next
    for (const listener of this.listeners) listener()
  }

  private publish(): void {
    this.store(this.project())
  }
}
