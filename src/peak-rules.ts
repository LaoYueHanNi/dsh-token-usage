/**
 * Shared validation, normalization, scope matching, and rate-tree overlay for
 * user-configured peak-pricing overrides (`peakRules`).
 *
 * Zero Node I/O so both the host plugin (`src/index.ts`, `src/pricing.ts`,
 * `src/stats-route.ts`) and the browser runtime (`src/client/*`) share one
 * deterministic source of truth.
 *
 * Scope precedence (highest to lowest):
 *   1. `provider` + `model`
 *   2. `provider` only (all models on that provider)
 *   3. `model` only (all providers for that model)
 *   4. global override (neither `provider` nor `model`)
 *   5. cloud pricing table defaults (UTC+8)
 *
 * @module token-usage/peak-rules
 */

import type {
  ContextTier,
  DailySlot,
  ModelPricing,
  ModelRates,
  PeakRuleOverride,
  PeakRuleWindow,
  RateWindow,
  TimeRule,
} from './wire.ts'

/** Inclusive minimum fixed UTC offset in hours (`UTC-12`). */
export const PEAK_RULE_TZ_MIN = -12

/** Inclusive maximum fixed UTC offset in hours (`UTC+14`). */
export const PEAK_RULE_TZ_MAX = 14

/** Inclusive minimum custom peak multiplier relative to base rates. */
export const PEAK_RULE_MULTIPLIER_MIN = 0.01

/** Inclusive maximum custom peak multiplier relative to base rates. */
export const PEAK_RULE_MULTIPLIER_MAX = 20

/** Hard cap on rule count to keep config files and lookups bounded. */
export const PEAK_RULE_MAX_COUNT = 64

/** Quick preset peak multipliers offered inside the collapsed advanced section. */
export const PEAK_RULE_MULTIPLIER_PRESETS = [0.5, 1.5, 2] as const

/** Common UTC offset choices offered in the peak-rule editor dropdown. */
export const PEAK_RULE_COMMON_TZ_OFFSETS = [-12, -8, -7, -6, -5, -4, -3, 0, 1, 2, 3, 5.5, 7, 8, 9, 9.5, 10, 12] as const

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/
const MULTIPLIER_EPS = 1e-9
const TZ_STEP_MINUTES = 15

const ALLOWED_RULE_KEYS = new Set([
  'id',
  'provider',
  'model',
  'tzOffsetHours',
  'windows',
  'daysOfWeek',
  'inheritOfficialCalendar',
  'offDays',
  'workDays',
  'peakMultiplier',
  'disabled',
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** True when `value` is a real Gregorian `YYYY-MM-DD` calendar date string. */
export function isValidPeakRuleDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_KEY_RE.test(value)) return false
  const [y, m, d] = value.split('-').map(Number)
  if (y === undefined || m === undefined || d === undefined) return false
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d
}

/** True when `value` is a finite UTC offset in `[-12, 14]` aligned to 15-minute increments. */
export function isValidPeakRuleTzOffset(value: unknown): value is number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false
  if (value < PEAK_RULE_TZ_MIN || value > PEAK_RULE_TZ_MAX) return false
  const mins = value * 60
  return Math.abs(mins - Math.round(mins)) < 1e-6 && Math.round(mins) % TZ_STEP_MINUTES === 0
}

/** True when `value` is a finite peak multiplier within `[0.01, 20]`. */
export function isValidPeakRuleMultiplier(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isFinite(value)
    && value >= PEAK_RULE_MULTIPLIER_MIN
    && value <= PEAK_RULE_MULTIPLIER_MAX
}

/** True when `value` is a valid non-zero-length daily peak window (cross-midnight allowed). */
export function isValidPeakRuleWindow(value: unknown): value is PeakRuleWindow {
  if (!isPlainObject(value)) return false
  const keys = Object.keys(value)
  if (keys.some(k => k !== 'startMinute' && k !== 'endMinute')) return false
  const start = value['startMinute']
  const end = value['endMinute']
  if (typeof start !== 'number' || !Number.isInteger(start) || start < 0 || start > 1439) return false
  if (typeof end !== 'number' || !Number.isInteger(end) || end < 1 || end > 1440) return false
  return start !== end
}

/** Compute the canonical scope key used to reject duplicate `(provider, model)` rules. */
export function peakRuleScopeKey(provider?: string, model?: string): string {
  const p = provider?.trim() ?? ''
  const m = model?.trim().toLowerCase() ?? ''
  return `${p}\0${m}`
}

/** Scope specificity level: 1 (`provider + model`), 2 (`provider`), 3 (`model`), 4 (`global`). */
export function peakRuleScopeLevel(rule: Pick<PeakRuleOverride, 'provider' | 'model'>): 1 | 2 | 3 | 4 {
  const hasP = typeof rule.provider === 'string' && rule.provider.trim() !== ''
  const hasM = typeof rule.model === 'string' && rule.model.trim() !== ''
  if (hasP && hasM) return 1
  if (hasP) return 2
  if (hasM) return 3
  return 4
}

/**
 * Strictly validate a raw `peakRules` configuration value. Rejects unknown keys,
 * duplicate IDs, duplicate `(provider, model)` scopes, invalid dates/offsets/windows,
 * and overlapping `offDays`/`workDays`.
 * @param raw - raw `peakRules` config field after volatile unwrap.
 */
export function validatePeakRulesConfig(raw: unknown): void {
  if (raw === undefined) return
  if (!Array.isArray(raw)) {
    throw new Error('TokenUsageConfig: "peakRules" must be an array of peak rule objects')
  }
  if (raw.length > PEAK_RULE_MAX_COUNT) {
    throw new Error(`TokenUsageConfig: "peakRules" cannot exceed ${String(PEAK_RULE_MAX_COUNT)} rules`)
  }
  const seenIds = new Set<string>()
  const seenScopes = new Set<string>()
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i]
    const prefix = `TokenUsageConfig: peakRules[${String(i)}]`
    if (!isPlainObject(entry)) {
      throw new Error(`${prefix} must be an object`)
    }
    const unknownKey = Object.keys(entry).find(key => !ALLOWED_RULE_KEYS.has(key))
    if (unknownKey !== undefined) {
      throw new Error(`${prefix}: unknown key "${unknownKey}"`)
    }
    const idRaw = entry['id']
    if (typeof idRaw !== 'string' || idRaw.trim() === '') {
      throw new Error(`${prefix} "id" must be a non-empty string`)
    }
    const id = idRaw.trim()
    if (seenIds.has(id)) {
      throw new Error(`${prefix}: duplicate rule id "${id}"`)
    }
    seenIds.add(id)

    const providerRaw = entry['provider']
    if (providerRaw !== undefined && (typeof providerRaw !== 'string' || providerRaw.trim() === '')) {
      throw new Error(`${prefix} "provider" must be a non-empty string when provided`)
    }
    const modelRaw = entry['model']
    if (modelRaw !== undefined && (typeof modelRaw !== 'string' || modelRaw.trim() === '')) {
      throw new Error(`${prefix} "model" must be a non-empty string when provided`)
    }
    const scopeKey = peakRuleScopeKey(providerRaw as string | undefined, modelRaw as string | undefined)
    if (seenScopes.has(scopeKey)) {
      throw new Error(`${prefix}: duplicate scope for provider="${providerRaw ?? '*'}" model="${modelRaw ?? '*'}"`)
    }
    seenScopes.add(scopeKey)

    const tz = entry['tzOffsetHours']
    if (tz !== undefined && !isValidPeakRuleTzOffset(tz)) {
      throw new Error(
        `${prefix} "tzOffsetHours" must be a 15-minute increment within ${String(PEAK_RULE_TZ_MIN)}–${String(PEAK_RULE_TZ_MAX)}`,
      )
    }

    const windows = entry['windows']
    if (windows !== undefined) {
      if (!Array.isArray(windows)) {
        throw new Error(`${prefix} "windows" must be an array`)
      }
      for (let w = 0; w < windows.length; w += 1) {
        if (!isValidPeakRuleWindow(windows[w])) {
          throw new Error(`${prefix} "windows[${String(w)}]" must have integer startMinute (0–1439) != endMinute (1–1440)`)
        }
      }
    }

    const days = entry['daysOfWeek']
    if (days !== undefined) {
      if (!Array.isArray(days) || days.some(d => typeof d !== 'number' || !Number.isInteger(d) || d < 1 || d > 7)) {
        throw new Error(`${prefix} "daysOfWeek" must be an array of integers 1–7`)
      }
    }

    const inherit = entry['inheritOfficialCalendar']
    if (inherit !== undefined && typeof inherit !== 'boolean') {
      throw new Error(`${prefix} "inheritOfficialCalendar" must be a boolean`)
    }

    const offDaysRaw = entry['offDays']
    const offSet = new Set<string>()
    if (offDaysRaw !== undefined) {
      if (!Array.isArray(offDaysRaw) || offDaysRaw.some(d => !isValidPeakRuleDate(d))) {
        throw new Error(`${prefix} "offDays" must be an array of valid YYYY-MM-DD dates`)
      }
      for (const d of offDaysRaw as string[]) offSet.add(d)
    }

    const workDaysRaw = entry['workDays']
    if (workDaysRaw !== undefined) {
      if (!Array.isArray(workDaysRaw) || workDaysRaw.some(d => !isValidPeakRuleDate(d))) {
        throw new Error(`${prefix} "workDays" must be an array of valid YYYY-MM-DD dates`)
      }
      for (const d of workDaysRaw as string[]) {
        if (offSet.has(d)) {
          throw new Error(`${prefix}: date "${d}" cannot appear in both offDays and workDays`)
        }
      }
    }

    const mult = entry['peakMultiplier']
    if (mult !== undefined && !isValidPeakRuleMultiplier(mult)) {
      throw new Error(
        `${prefix} "peakMultiplier" must be a finite number within ${String(PEAK_RULE_MULTIPLIER_MIN)}–${String(PEAK_RULE_MULTIPLIER_MAX)}`,
      )
    }

    const disabled = entry['disabled']
    if (disabled !== undefined && typeof disabled !== 'boolean') {
      throw new Error(`${prefix} "disabled" must be a boolean`)
    }
  }
}

/**
 * Expand cross-midnight peak windows (`startMinute > endMinute`) into half-open
 * `[start, end)` intra-day intervals, then sort and merge overlapping/abutting spans.
 */
export function expandPeakWindows(windows: readonly PeakRuleWindow[]): RateWindow[] {
  const expanded: RateWindow[] = []
  for (const win of windows) {
    if (!Number.isFinite(win.startMinute) || !Number.isFinite(win.endMinute)) continue
    const start = Math.max(0, Math.min(1439, Math.floor(win.startMinute)))
    const end = Math.max(1, Math.min(1440, Math.floor(win.endMinute)))
    if (start === end) continue
    if (start < end) {
      expanded.push({ startMinute: start, endMinute: end })
    } else {
      expanded.push({ startMinute: start, endMinute: 1440 })
      if (end > 0) expanded.push({ startMinute: 0, endMinute: end, inheritedFromPreviousDay: true })
    }
  }
  if (expanded.length <= 1) return expanded
  expanded.sort((a, b) =>
    Number(a.inheritedFromPreviousDay === true) - Number(b.inheritedFromPreviousDay === true)
    || a.startMinute - b.startMinute
    || a.endMinute - b.endMinute,
  )
  const merged: RateWindow[] = [{ ...expanded[0]! }]
  for (let i = 1; i < expanded.length; i += 1) {
    const next = expanded[i]!
    const prev = merged[merged.length - 1]!
    const sameOrigin = Boolean(prev.inheritedFromPreviousDay) === Boolean(next.inheritedFromPreviousDay)
    if (sameOrigin && next.startMinute <= prev.endMinute) {
      if (next.endMinute > prev.endMinute) prev.endMinute = next.endMinute
    } else {
      merged.push({ ...next })
    }
  }
  merged.sort((a, b) => a.startMinute - b.startMinute || a.endMinute - b.endMinute)
  return merged
}

/** Normalize one date list: keep valid `YYYY-MM-DD`, deduplicate, sort ascending. */
function normalizeDateList(list?: readonly string[]): string[] {
  if (!Array.isArray(list) || list.length === 0) return []
  const seen = new Set<string>()
  for (const item of list) {
    if (isValidPeakRuleDate(item)) seen.add(item)
  }
  return [...seen].sort()
}

/**
 * Normalize a raw `peakRules` list into canonical, deterministic form:
 * trims strings, deduplicates/sorts dates and weekdays, omits redundant default
 * fields (`inheritOfficialCalendar: true`, `disabled: false`, empty date arrays),
 * drops invalid or duplicate-scope/id entries defensively.
 */
export function normalizePeakRulesConfig(
  raw?: readonly PeakRuleOverride[] | undefined,
): PeakRuleOverride[] {
  if (!Array.isArray(raw) || raw.length === 0) return []
  const out: PeakRuleOverride[] = []
  const seenIds = new Set<string>()
  const seenScopes = new Set<string>()
  for (const item of raw) {
    if (!isPlainObject(item)) continue
    const idRaw = item.id
    if (typeof idRaw !== 'string' || idRaw.trim() === '') continue
    const id = idRaw.trim()
    if (seenIds.has(id)) continue
    const provider = typeof item.provider === 'string' && item.provider.trim() !== ''
      ? item.provider.trim()
      : undefined
    const model = typeof item.model === 'string' && item.model.trim() !== ''
      ? item.model.trim()
      : undefined
    const scopeKey = peakRuleScopeKey(provider, model)
    if (seenScopes.has(scopeKey)) continue

    const tzOffsetHours = item.tzOffsetHours !== undefined && isValidPeakRuleTzOffset(item.tzOffsetHours)
      ? Math.round(item.tzOffsetHours * 4) / 4
      : undefined

    const windows = Array.isArray(item.windows)
      ? item.windows
        .filter(isValidPeakRuleWindow)
        .map(w => ({ startMinute: w.startMinute, endMinute: w.endMinute }))
      : undefined

    const daysOfWeek = Array.isArray(item.daysOfWeek)
      ? [...new Set(item.daysOfWeek.filter((d): d is number => typeof d === 'number' && Number.isInteger(d) && d >= 1 && d <= 7))]
        .sort((a, b) => a - b)
      : undefined

    const inheritOfficialCalendar = item['inheritOfficialCalendar'] === false ? false : undefined
    const offDays = normalizeDateList(Array.isArray(item['offDays']) ? item['offDays'] as readonly string[] : undefined)
    const offSet = new Set(offDays)
    const workDays = normalizeDateList(Array.isArray(item['workDays']) ? item['workDays'] as readonly string[] : undefined).filter(d => !offSet.has(d))
    const peakMultiplier = item['peakMultiplier'] !== undefined && isValidPeakRuleMultiplier(item['peakMultiplier'])
      ? Number(item['peakMultiplier'].toFixed(6))
      : undefined
    const disabled = item['disabled'] === true ? true : undefined

    seenIds.add(id)
    seenScopes.add(scopeKey)
    out.push({
      id,
      ...(provider !== undefined ? { provider } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(tzOffsetHours !== undefined ? { tzOffsetHours } : {}),
      ...(windows !== undefined && windows.length > 0 ? { windows } : {}),
      ...(daysOfWeek !== undefined ? { daysOfWeek } : {}),
      ...(inheritOfficialCalendar !== undefined ? { inheritOfficialCalendar } : {}),
      ...(offDays.length > 0 ? { offDays } : {}),
      ...(workDays.length > 0 ? { workDays } : {}),
      ...(peakMultiplier !== undefined ? { peakMultiplier } : {}),
      ...(disabled !== undefined ? { disabled } : {}),
    })
    if (out.length >= PEAK_RULE_MAX_COUNT) break
  }
  return out
}

function canonicalRuleSignature(rule: PeakRuleOverride): string {
  return JSON.stringify({
    id: rule.id,
    provider: rule.provider ?? null,
    model: rule.model ?? null,
    tzOffsetHours: rule.tzOffsetHours ?? null,
    windows: rule.windows ?? null,
    daysOfWeek: rule.daysOfWeek ?? null,
    inheritOfficialCalendar: rule.inheritOfficialCalendar !== false,
    offDays: rule.offDays ?? [],
    workDays: rule.workDays ?? [],
    peakMultiplier: rule.peakMultiplier !== undefined ? Number(rule.peakMultiplier.toFixed(6)) : null,
    disabled: rule.disabled === true,
  })
}

/** Semantic comparison of two `peakRules` values (`undefined` and `[]` are equal). */
export function peakRulesEqual(a: unknown, b: unknown): boolean {
  const na = normalizePeakRulesConfig(a as readonly PeakRuleOverride[] | undefined)
  const nb = normalizePeakRulesConfig(b as readonly PeakRuleOverride[] | undefined)
  if (na.length !== nb.length) return false
  for (let i = 0; i < na.length; i += 1) {
    if (canonicalRuleSignature(na[i]!) !== canonicalRuleSignature(nb[i]!)) return false
  }
  return true
}

/** Strict comparison for settings read-after-write verification. */
export function peakRulesExactEqual(a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined) return a === b
  if (!Array.isArray(a) || !Array.isArray(b)) return false
  try {
    validatePeakRulesConfig(a)
    validatePeakRulesConfig(b)
  } catch {
    return false
  }
  return peakRulesEqual(a, b)
}

/**
 * Deterministic semantic payload of active (enabled) peak rules for hashing into
 * `PricingContext.fingerprint`. Rule display IDs and disabled rules do not affect
 * billing and are excluded so toggling/renaming IDs never forces unnecessary rebuilds.
 */
export function peakRulesFingerprintInput(rules: readonly PeakRuleOverride[] | undefined): unknown[] {
  const normalized = normalizePeakRulesConfig(rules)
  return normalized
    .filter(rule => rule.disabled !== true)
    .map(rule => ({
      provider: rule.provider ?? null,
      model: rule.model?.toLowerCase() ?? null,
      tzOffsetHours: rule.tzOffsetHours ?? null,
      windows: rule.windows !== undefined ? expandPeakWindows(rule.windows) : null,
      daysOfWeek: rule.daysOfWeek ?? null,
      inheritOfficialCalendar: rule.inheritOfficialCalendar !== false,
      offDays: rule.offDays ?? [],
      workDays: rule.workDays ?? [],
      peakMultiplier: rule.peakMultiplier !== undefined ? Number(rule.peakMultiplier.toFixed(6)) : null,
    }))
    .sort((left, right) => {
      const lp = left.provider ?? ''
      const rp = right.provider ?? ''
      if (lp !== rp) return lp < rp ? -1 : 1
      const lm = left.model ?? ''
      const rm = right.model ?? ''
      return lm < rm ? -1 : lm > rm ? 1 : 0
    })
}

function modelMatchesRule(
  ruleModel: string | undefined,
  canonicalModelId: string | undefined,
  rawModel: string | undefined,
): boolean {
  if (ruleModel === undefined) return false
  const target = ruleModel.trim().toLowerCase()
  if (target === '') return false
  if (canonicalModelId !== undefined && canonicalModelId.trim().toLowerCase() === target) return true
  if (rawModel !== undefined && rawModel.trim().toLowerCase() === target) return true
  return false
}

/**
 * Resolve the single highest-precedence enabled override matching `(provider, model)`:
 *   1. `provider` + `model`
 *   2. `provider` only
 *   3. `model` only
 *   4. global override
 * Returns `undefined` when no enabled override matches.
 */
export function resolvePeakRuleFor(
  rules: readonly PeakRuleOverride[] | undefined,
  provider?: string,
  canonicalModelId?: string,
  rawModel?: string,
): PeakRuleOverride | undefined {
  if (rules === undefined || rules.length === 0) return undefined
  const cleanProvider = provider !== undefined && provider.trim() !== '' ? provider.trim() : undefined

  let providerOnly: PeakRuleOverride | undefined
  let modelOnly: PeakRuleOverride | undefined
  let globalRule: PeakRuleOverride | undefined

  for (const rule of rules) {
    if (rule.disabled === true) continue
    const hasP = rule.provider !== undefined && rule.provider !== ''
    const hasM = rule.model !== undefined && rule.model !== ''
    if (hasP && hasM) {
      if (cleanProvider !== undefined && rule.provider === cleanProvider && modelMatchesRule(rule.model, canonicalModelId, rawModel)) {
        return rule
      }
      continue
    }
    if (hasP && !hasM) {
      if (providerOnly === undefined && cleanProvider !== undefined && rule.provider === cleanProvider) {
        providerOnly = rule
      }
      continue
    }
    if (!hasP && hasM) {
      if (modelOnly === undefined && modelMatchesRule(rule.model, canonicalModelId, rawModel)) {
        modelOnly = rule
      }
      continue
    }
    if (globalRule === undefined) {
      globalRule = rule
    }
  }

  return providerOnly ?? modelOnly ?? globalRule
}

function scaleModelPricing(base: ModelPricing, multiplier: number): ModelPricing {
  if (Math.abs(multiplier - 1) < MULTIPLIER_EPS) return { ...base }
  return {
    inputPerMillion: base.inputPerMillion * multiplier,
    outputPerMillion: base.outputPerMillion * multiplier,
    ...(base.cacheReadPerMillion !== undefined ? { cacheReadPerMillion: base.cacheReadPerMillion * multiplier } : {}),
    ...(base.cacheWritePerMillion !== undefined ? { cacheWritePerMillion: base.cacheWritePerMillion * multiplier } : {}),
  }
}

function mergeSlotCalendars(
  officialSlots: readonly DailySlot[],
  rule: PeakRuleOverride,
): { offDays?: string[]; workDays?: string[] } {
  const offSet = new Set<string>()
  const workSet = new Set<string>()
  if (rule.inheritOfficialCalendar !== false) {
    for (const slot of officialSlots) {
      for (const d of slot.offDays ?? []) offSet.add(d)
      for (const d of slot.workDays ?? []) workSet.add(d)
    }
  }
  const userOff = new Set(rule.offDays ?? [])
  const userWork = new Set(rule.workDays ?? [])
  // Explicit user offDays win over inherited official workDays and vice versa.
  for (const d of userOff) {
    workSet.delete(d)
    offSet.add(d)
  }
  for (const d of userWork) {
    offSet.delete(d)
    workSet.add(d)
  }
  const offDays = [...offSet].sort()
  const workDays = [...workSet].sort()
  return {
    ...(offDays.length > 0 ? { offDays } : {}),
    ...(workDays.length > 0 ? { workDays } : {}),
  }
}

function overrideNodeSlots(
  nodeBaseRates: ModelPricing,
  officialSlots: readonly DailySlot[],
  rule: PeakRuleOverride,
): DailySlot[] {
  const hasOfficial = officialSlots.length > 0
  const hasCustomMult = rule.peakMultiplier !== undefined && isValidPeakRuleMultiplier(rule.peakMultiplier)
  // Flat-rate nodes without an explicit peakMultiplier remain flat-rate.
  if (!hasOfficial && !hasCustomMult) return []

  const rates = hasCustomMult
    ? scaleModelPricing(nodeBaseRates, rule.peakMultiplier!)
    : officialSlots[0]!.rates

  const windows = rule.windows !== undefined && rule.windows.length > 0
    ? expandPeakWindows(rule.windows)
    : hasOfficial
      ? expandPeakWindows(officialSlots.flatMap(s => s.windows))
      : []
  if (windows.length === 0) return []

  // Explicit empty `daysOfWeek: []` means no weekday is peak (all-week off-peak).
  if (rule.daysOfWeek !== undefined && rule.daysOfWeek.length === 0) return []
  const daysOfWeek = rule.daysOfWeek !== undefined
    ? [...rule.daysOfWeek]
    : officialSlots[0]?.daysOfWeek !== undefined
      ? [...officialSlots[0].daysOfWeek]
      : undefined

  const calendar = mergeSlotCalendars(officialSlots, rule)
  const tzOffsetHours = rule.tzOffsetHours ?? officialSlots[0]?.tzOffsetHours
  const label = officialSlots[0]?.label

  const slot: DailySlot = {
    windows,
    ...(daysOfWeek !== undefined && daysOfWeek.length > 0 && daysOfWeek.length < 7 ? { daysOfWeek } : {}),
    ...(calendar.offDays !== undefined ? { offDays: calendar.offDays } : {}),
    ...(calendar.workDays !== undefined ? { workDays: calendar.workDays } : {}),
    ...(tzOffsetHours !== undefined ? { tzOffsetHours } : {}),
    ...(label !== undefined ? { label } : {}),
    rates,
  }
  return [slot]
}

function applyRuleToTiers(tiers: readonly ContextTier[], rule: PeakRuleOverride): ContextTier[] {
  return tiers.map(tier => {
    const slots = overrideNodeSlots(tier.rates, tier.dailySlots ?? [], rule)
    return {
      threshold: tier.threshold,
      rates: tier.rates,
      ...(slots.length > 0 ? { dailySlots: slots } : {}),
    }
  })
}

function applyRuleToTimeRules(timeRules: readonly TimeRule[], rule: PeakRuleOverride): TimeRule[] {
  return timeRules.map(tr => {
    const slots = overrideNodeSlots(tr.rates, tr.dailySlots ?? [], rule)
    const tiers = tr.contextTiers !== undefined ? applyRuleToTiers(tr.contextTiers, rule) : undefined
    return {
      startTime: tr.startTime,
      endTime: tr.endTime,
      rates: tr.rates,
      ...(tr.label !== undefined ? { label: tr.label } : {}),
      ...(tiers !== undefined ? { contextTiers: tiers } : {}),
      ...(slots.length > 0 ? { dailySlots: slots } : {}),
    }
  })
}

/**
 * Derive an effective {@link ModelRates} tree by applying a matched
 * {@link PeakRuleOverride} onto the cloud feed's base `ModelRates`.
 * Never mutates the source `ModelRates`.
 */
export function applyPeakRuleToModelRates(baseRates: ModelRates, rule: PeakRuleOverride): ModelRates {
  return {
    base: baseRates.base,
    dailySlots: overrideNodeSlots(baseRates.base, baseRates.dailySlots, rule),
    contextTiers: applyRuleToTiers(baseRates.contextTiers, rule),
    timeRules: applyRuleToTimeRules(baseRates.timeRules, rule),
  }
}
