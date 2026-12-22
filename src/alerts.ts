/**
 * Shared proactive light-reminder configuration validation, pure DeepSeek
 * peak/off-peak & holiday transition evaluators, spending-budget crossing
 * evaluators, and day-scoped localStorage dedupe/mute persistence.
 *
 * Zero Node I/O so both the host plugin (`src/index.ts`, `src/stats-route.ts`)
 * and the browser runtime (`src/client/*`) share one deterministic module.
 *
 * @module token-usage/alerts
 */

import { localDayAndMonthKeys } from './budget.ts'
import {
  DEFAULT_ALERTS_CONFIG,
  localDayKey,
  localMinuteOfDay,
  matchingDailySlot,
  PEAK_ALERT_LEAD_OPTIONS,
  peakMultiplierOf,
  peakWindowsInEpochSpan,
  SLOT_TZ_OFFSET_HOURS,
  slotTzOffsetHours,
  type ActivePeakSchedule,
  type AlertsConfig,
  type BudgetPeriodKind,
  type BudgetSnapshot,
  type DisplayCurrency,
  type PeakAlertLeadMinutes,
  type RequestPoint,
  type ResolvedAlertsConfig,
} from './wire.ts'

/** Grace window after entering off-peak (`[endMs, endMs + grace]`) so a brief
 * refresh or focus return right around switchover still delivers once. */
export const OFFPEAK_ENTRY_GRACE_MS = 5 * 60_000

/** Horizon scanned for upcoming peak/off-peak transitions (matches `peakScheduleStatus`). */
const PEAK_HORIZON_MS = 15 * 86_400_000

/** Versioned `localStorage` key storing cycle dedupe keys & "mute today" categories. */
export const ALERTS_LEDGER_STORAGE_KEY = 'dsh-token-usage:alerts-ledger:v1'

/** All supported proactive alert categories used for per-category "Mute today". */
export const PROACTIVE_ALERT_CATEGORIES = ['peak', 'budget', 'context'] as const

/** Alert category identifier used for "Mute today" suppression. */
export type ProactiveAlertCategory = (typeof PROACTIVE_ALERT_CATEGORIES)[number]

/** Semantic severity controlling status dot color & progress accent. */
export type ProactiveAlertSeverity = 'warning' | 'success' | 'error'

/** Action affordance carried only when genuinely actionable. */
export type ProactiveAlertAction = 'open-budget-settings' | 'open-context-health'

/** Minimum consecutive main requests required to evaluate cache-collapse anomalies. */
export const CACHE_COLLAPSE_WINDOW = 3
/** Minimum prompt token volume (`input + cacheRead + cacheWrite`) per turn to avoid noise on tiny contexts. */
export const CACHE_COLLAPSE_MIN_PROMPT_TOKENS = 16_000
/** Absolute hit-rate ceiling considered collapsed when no healthy baseline exists. */
export const CACHE_COLLAPSE_LOW_HIT_RATE = 0.15
/** Minimum healthy prior baseline hit rate to flag a sudden drop ("avalanche"). */
export const CACHE_COLLAPSE_BASELINE_MIN_HIT_RATE = 0.50
/** Post-drop window average ceiling for sudden-drop detection. */
export const CACHE_COLLAPSE_DROP_AVG_MAX = 0.25
/** Minimum drop magnitude (`baseline - currentAvg`) for sudden-drop detection. */
export const CACHE_COLLAPSE_DROP_DELTA_MIN = 0.35

/** Peak warning candidate triggered `<= leadMinutes` before entering `>1x` peak pricing. */
export interface PeakUpcomingAlertCandidate {
  kind: 'peak-upcoming'
  dedupeKey: string
  cycleKey: string
  category: 'peak'
  severity: 'warning'
  brandKey: string
  brandLabel: string
  /** Optional provider route key when driven by a provider-scoped override. */
  provider?: string
  /** Effective UTC offset (hours) of the transition clock; omitted when UTC+8. */
  tzOffsetHours?: number
  multiplier: number
  leadMinutes: PeakAlertLeadMinutes
  remainingMinutes: number
  windowStartMinute: number
  windowEndMinute: number
  transitionAtMs: number
}

/** Off-peak entry candidate triggered right when switching back into `1x` base pricing. */
export interface OffPeakStartAlertCandidate {
  kind: 'offpeak-start'
  dedupeKey: string
  cycleKey: string
  category: 'peak'
  severity: 'success'
  brandKey: string
  brandLabel: string
  /** Optional provider route key when driven by a provider-scoped override. */
  provider?: string
  /** Effective UTC offset (hours) of the transition clock; omitted when UTC+8. */
  tzOffsetHours?: number
  offPeakStartMinute: number
  offPeakEndMinute: number | null
  transitionAtMs: number
}

/** Spending budget crossing candidate (`warn` or `exceeded` / `blocked`). */
export interface BudgetCrossedAlertCandidate {
  kind: 'budget-crossed'
  dedupeKey: string
  cycleKey: string
  category: 'budget'
  severity: 'warning' | 'error'
  level: 'warn' | 'exceeded'
  blocked: boolean
  scope: 'global' | 'provider'
  provider?: string
  providerDisplayName?: string
  period: BudgetPeriodKind
  currency: DisplayCurrency
  spent: number
  limit: number
  ratio: number
  pct: number
  action: ProactiveAlertAction
}

/** Context cache-collapse anomaly candidate triggered after consecutive low-hit turns. */
export interface CacheCollapseAlertCandidate {
  kind: 'cache-collapse'
  dedupeKey: string
  cycleKey: string
  category: 'context'
  severity: 'warning'
  sessionId: string
  consecutiveTurns: number
  avgHitRatePct: number
  baselineHitRatePct: number | null
  promptTokens: number
  model: string
  action: 'open-context-health'
}

/** Discriminated union of all proactive alert candidates. */
export type ProactiveAlertCandidate =
  | PeakUpcomingAlertCandidate
  | OffPeakStartAlertCandidate
  | BudgetCrossedAlertCandidate
  | CacheCollapseAlertCandidate

/** Minimal storage interface matching `window.localStorage`. */
export interface AlertStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isLeadMinutes(value: unknown): value is PeakAlertLeadMinutes {
  return (PEAK_ALERT_LEAD_OPTIONS as readonly unknown[]).includes(value)
}

/**
 * Validate raw `alerts` plugin configuration strictly, throwing actionable
 * errors on unknown keys, wrong types, or unsupported `leadMinutes` options.
 * @param value - raw `alerts` field (after volatile unwrap).
 */
export function validateAlertsConfig(value: unknown): void {
  if (value === undefined) return
  if (!isPlainObject(value)) {
    throw new Error('TokenUsageConfig: "alerts" must be an object')
  }
  const unknown = Object.keys(value).find(
    key => key !== 'enabled'
      && key !== 'inAppToast'
      && key !== 'osNotification'
      && key !== 'peak'
      && key !== 'budget'
      && key !== 'contextAnomaly',
  )
  if (unknown !== undefined) {
    throw new Error(`TokenUsageConfig: unknown alerts key "${unknown}"`)
  }
  for (const flagKey of ['enabled', 'inAppToast', 'osNotification'] as const) {
    const flag = value[flagKey]
    if (flag !== undefined && typeof flag !== 'boolean') {
      throw new Error(`TokenUsageConfig: alerts "${flagKey}" must be a boolean`)
    }
  }
  const peak = value['peak']
  if (peak !== undefined) {
    if (!isPlainObject(peak)) {
      throw new Error('TokenUsageConfig: alerts "peak" must be an object')
    }
    const peakUnknown = Object.keys(peak).find(
      key => key !== 'enabled' && key !== 'leadMinutes' && key !== 'notifyOffPeak',
    )
    if (peakUnknown !== undefined) {
      throw new Error(`TokenUsageConfig: unknown alerts.peak key "${peakUnknown}"`)
    }
    if (peak['enabled'] !== undefined && typeof peak['enabled'] !== 'boolean') {
      throw new Error('TokenUsageConfig: alerts.peak "enabled" must be a boolean')
    }
    if (peak['notifyOffPeak'] !== undefined && typeof peak['notifyOffPeak'] !== 'boolean') {
      throw new Error('TokenUsageConfig: alerts.peak "notifyOffPeak" must be a boolean')
    }
    if (peak['leadMinutes'] !== undefined && !isLeadMinutes(peak['leadMinutes'])) {
      throw new Error(
        `TokenUsageConfig: alerts.peak "leadMinutes" must be one of ${PEAK_ALERT_LEAD_OPTIONS.join(', ')}`,
      )
    }
  }
  const budget = value['budget']
  if (budget !== undefined) {
    if (!isPlainObject(budget)) {
      throw new Error('TokenUsageConfig: alerts "budget" must be an object')
    }
    const budgetUnknown = Object.keys(budget).find(key => key !== 'enabled')
    if (budgetUnknown !== undefined) {
      throw new Error(`TokenUsageConfig: unknown alerts.budget key "${budgetUnknown}"`)
    }
    if (budget['enabled'] !== undefined && typeof budget['enabled'] !== 'boolean') {
      throw new Error('TokenUsageConfig: alerts.budget "enabled" must be a boolean')
    }
  }
  const contextAnomaly = value['contextAnomaly']
  if (contextAnomaly !== undefined) {
    if (!isPlainObject(contextAnomaly)) {
      throw new Error('TokenUsageConfig: alerts "contextAnomaly" must be an object')
    }
    const caUnknown = Object.keys(contextAnomaly).find(key => key !== 'enabled')
    if (caUnknown !== undefined) {
      throw new Error(`TokenUsageConfig: unknown alerts.contextAnomaly key "${caUnknown}"`)
    }
    if (contextAnomaly['enabled'] !== undefined && typeof contextAnomaly['enabled'] !== 'boolean') {
      throw new Error('TokenUsageConfig: alerts.contextAnomaly "enabled" must be a boolean')
    }
  }
}

/**
 * Resolve partial or missing `alerts` config into full concrete defaults.
 * Missing or malformed fields fall back cleanly to {@link DEFAULT_ALERTS_CONFIG}.
 */
export function resolveAlertsConfig(raw: unknown): ResolvedAlertsConfig {
  const root = isPlainObject(raw) ? raw : undefined
  const peakRaw = root !== undefined && isPlainObject(root['peak']) ? root['peak'] : undefined
  const budgetRaw = root !== undefined && isPlainObject(root['budget']) ? root['budget'] : undefined
  const caRaw = root !== undefined && isPlainObject(root['contextAnomaly']) ? root['contextAnomaly'] : undefined
  return {
    enabled: typeof root?.['enabled'] === 'boolean' ? root['enabled'] : DEFAULT_ALERTS_CONFIG.enabled,
    inAppToast: typeof root?.['inAppToast'] === 'boolean' ? root['inAppToast'] : DEFAULT_ALERTS_CONFIG.inAppToast,
    osNotification: typeof root?.['osNotification'] === 'boolean'
      ? root['osNotification']
      : DEFAULT_ALERTS_CONFIG.osNotification,
    peak: {
      enabled: typeof peakRaw?.['enabled'] === 'boolean'
        ? peakRaw['enabled']
        : DEFAULT_ALERTS_CONFIG.peak.enabled,
      leadMinutes: isLeadMinutes(peakRaw?.['leadMinutes'])
        ? peakRaw['leadMinutes']
        : DEFAULT_ALERTS_CONFIG.peak.leadMinutes,
      notifyOffPeak: typeof peakRaw?.['notifyOffPeak'] === 'boolean'
        ? peakRaw['notifyOffPeak']
        : DEFAULT_ALERTS_CONFIG.peak.notifyOffPeak,
    },
    budget: {
      enabled: typeof budgetRaw?.['enabled'] === 'boolean'
        ? budgetRaw['enabled']
        : DEFAULT_ALERTS_CONFIG.budget.enabled,
    },
    contextAnomaly: {
      enabled: typeof caRaw?.['enabled'] === 'boolean'
        ? caRaw['enabled']
        : DEFAULT_ALERTS_CONFIG.contextAnomaly.enabled,
    },
  }
}

/** Serialize a resolved config into a plain object ready for settings persistence. */
export function serializeAlertsConfig(resolved: ResolvedAlertsConfig): AlertsConfig {
  return {
    enabled: resolved.enabled,
    inAppToast: resolved.inAppToast,
    osNotification: resolved.osNotification,
    peak: {
      enabled: resolved.peak.enabled,
      leadMinutes: resolved.peak.leadMinutes,
      notifyOffPeak: resolved.peak.notifyOffPeak,
    },
    budget: {
      enabled: resolved.budget.enabled,
    },
    contextAnomaly: {
      enabled: resolved.contextAnomaly.enabled,
    },
  }
}

/** Compare two raw `alerts` settings values after default resolution. */
export function alertsConfigEquals(left: unknown, right: unknown): boolean {
  const a = resolveAlertsConfig(left)
  const b = resolveAlertsConfig(right)
  return a.enabled === b.enabled
    && a.inAppToast === b.inAppToast
    && a.osNotification === b.osNotification
    && a.peak.enabled === b.peak.enabled
    && a.peak.leadMinutes === b.peak.leadMinutes
    && a.peak.notifyOffPeak === b.peak.notifyOffPeak
    && a.budget.enabled === b.budget.enabled
    && a.contextAnomaly.enabled === b.contextAnomaly.enabled
}

/** Format a local minute of day (`0..1440`) as `HH:MM`. */
export function formatAlertClockMinute(minute: number): string {
  if (minute >= 1440) return '24:00'
  const clamped = Math.max(0, Math.floor(minute))
  const h = Math.floor(clamped / 60)
  const m = clamped % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

/** Derive unified brand identity from a canonical model name so sibling models
 * (e.g. `deepseek-chat` and `deepseek-reasoner`) share one alert per transition. */
export function peakBrandOfModel(model: string): { brandKey: string; brandLabel: string } {
  const trimmed = model.trim()
  if (trimmed.toLowerCase().includes('deepseek')) {
    return { brandKey: 'deepseek', brandLabel: 'DeepSeek' }
  }
  const fallback = trimmed === '' ? 'Model' : trimmed
  return { brandKey: fallback.toLowerCase(), brandLabel: fallback }
}

function resolveSpanEndMinute(startMs: number, endMs: number, tzOffsetHours: number): number {
  const endMinute = localMinuteOfDay(Math.floor(endMs / 1000), tzOffsetHours)
  if (endMinute === 0 && endMs > startMs) {
    const startDay = localDayKey(Math.floor(startMs / 1000), tzOffsetHours)
    const beforeEndDay = localDayKey(Math.floor((endMs - 1) / 1000), tzOffsetHours)
    if (startDay === beforeEndDay) return 1440
  }
  return endMinute
}

/**
 * Evaluate DeepSeek (or any slotted model's) peak/off-peak transitions at `nowMs`:
 * - Fires `peak-upcoming` when currently off-peak on an active schedule day and
 *   within `(0, leadMinutes]` before a `>1x` peak span opens.
 * - Fires `offpeak-start` when `notifyOffPeak` is true and `nowMs` is within
 *   `[endMs, endMs + OFFPEAK_ENTRY_GRACE_MS]` after a peak span ended on an
 *   active schedule day.
 * - Remains completely silent on weekends and statutory holidays where no slot
 *   applies on the UTC+8 calendar day (`offDays` > `workDays` > `daysOfWeek`).
 */
export function evaluatePeakAlerts(
  schedules: readonly ActivePeakSchedule[],
  nowMs: number,
  config: ResolvedAlertsConfig,
  tzOffsetHours: number = SLOT_TZ_OFFSET_HOURS,
): Array<PeakUpcomingAlertCandidate | OffPeakStartAlertCandidate> {
  if (!config.enabled || !config.peak.enabled || schedules.length === 0 || !Number.isFinite(nowMs)) {
    return []
  }

  const out: Array<PeakUpcomingAlertCandidate | OffPeakStartAlertCandidate> = []
  const seenKeys = new Set<string>()

  for (const schedule of schedules) {
    if (schedule.slots.length === 0) continue
    const effectiveTz = schedule.tzOffsetHours ?? slotTzOffsetHours(schedule.slots[0], tzOffsetHours)

    const spans = peakWindowsInEpochSpan(schedule.slots, nowMs - 86_400_000, nowMs + PEAK_HORIZON_MS, effectiveTz)
    if (spans.length === 0) continue

    const activeSpan = spans.find(span => span.startMs <= nowMs && nowMs < span.endMs)
    if (activeSpan !== undefined) continue

    const baseBrand = peakBrandOfModel(schedule.model)
    const scopedProvider = schedule.provider !== undefined && schedule.provider !== '' ? schedule.provider : undefined
    const brandKey = scopedProvider !== undefined ? `${baseBrand.brandKey}@${scopedProvider}` : baseBrand.brandKey
    const brandLabel = scopedProvider !== undefined ? `${baseBrand.brandLabel} (${scopedProvider})` : baseBrand.brandLabel
    const nextSpan = spans.find(span => span.startMs > nowMs)

    if (nextSpan !== undefined) {
      const deltaMs = nextSpan.startMs - nowMs
      if (deltaMs > 0 && deltaMs <= config.peak.leadMinutes * 60_000) {
        const startSec = Math.floor(nextSpan.startMs / 1000)
        const slotIdx = matchingDailySlot(schedule.slots, startSec, effectiveTz)
        const slot = slotIdx >= 0 ? schedule.slots[slotIdx] : schedule.slots[0]
        const spanTz = slotTzOffsetHours(slot, effectiveTz)
        const multiplier = slot !== undefined ? peakMultiplierOf(slot.rates, schedule.base) : undefined
        if (multiplier !== undefined && multiplier > 1) {
          const cycleKey = localDayKey(startSec, spanTz)
          const windowStartMinute = localMinuteOfDay(startSec, spanTz)
          const windowEndMinute = resolveSpanEndMinute(nextSpan.startMs, nextSpan.endMs, spanTz)
          const startClock = formatAlertClockMinute(windowStartMinute)
          const dedupeKey = `peak:upcoming:${brandKey}:${cycleKey}:${startClock}:x${String(multiplier)}`
          if (!seenKeys.has(dedupeKey)) {
            seenKeys.add(dedupeKey)
            out.push({
              kind: 'peak-upcoming',
              dedupeKey,
              cycleKey,
              category: 'peak',
              severity: 'warning',
              brandKey,
              brandLabel,
              ...(scopedProvider !== undefined ? { provider: scopedProvider } : {}),
              ...(spanTz !== SLOT_TZ_OFFSET_HOURS ? { tzOffsetHours: spanTz } : {}),
              multiplier,
              leadMinutes: config.peak.leadMinutes,
              remainingMinutes: Math.max(1, Math.ceil(deltaMs / 60_000)),
              windowStartMinute,
              windowEndMinute,
              transitionAtMs: nextSpan.startMs,
            })
          }
        }
      }
    }

    if (config.peak.notifyOffPeak) {
      let prevSpan: (typeof spans)[number] | undefined
      for (let i = spans.length - 1; i >= 0; i -= 1) {
        if (spans[i]!.endMs <= nowMs) {
          prevSpan = spans[i]
          break
        }
      }
      if (prevSpan !== undefined) {
        const elapsedMs = nowMs - prevSpan.endMs
        if (elapsedMs >= 0 && elapsedMs <= OFFPEAK_ENTRY_GRACE_MS) {
          const offPeakStartSec = Math.floor(prevSpan.endMs / 1000)
          const cycleKey = localDayKey(offPeakStartSec, effectiveTz)
          const offPeakStartMinute = localMinuteOfDay(offPeakStartSec, effectiveTz)
          const startClock = formatAlertClockMinute(offPeakStartMinute)
          const offPeakEndMinute = nextSpan !== undefined && (nextSpan.startMs - prevSpan.endMs) < 24 * 3_600_000
            ? localMinuteOfDay(Math.floor(nextSpan.startMs / 1000), effectiveTz)
            : null
          const dedupeKey = `peak:offpeak:${brandKey}:${cycleKey}:${startClock}`
          if (!seenKeys.has(dedupeKey)) {
            seenKeys.add(dedupeKey)
            out.push({
              kind: 'offpeak-start',
              dedupeKey,
              cycleKey,
              category: 'peak',
              severity: 'success',
              brandKey,
              brandLabel,
              ...(scopedProvider !== undefined ? { provider: scopedProvider } : {}),
              ...(effectiveTz !== SLOT_TZ_OFFSET_HOURS ? { tzOffsetHours: effectiveTz } : {}),
              offPeakStartMinute,
              offPeakEndMinute,
              transitionAtMs: prevSpan.endMs,
            })
          }
        }
      }
    }
  }

  return out
}

/**
 * Compute the earliest future epoch timestamp (`> nowMs`) at which a peak
 * warning or off-peak transition notification should wake up and evaluate.
 * Returns `null` when alerts or peak notifications are disabled or no schedule
 * is active (preserving zero-idle-timer operation for flat-rate users).
 */
export function nextPeakAlertWakeMs(
  schedules: readonly ActivePeakSchedule[],
  nowMs: number,
  config: ResolvedAlertsConfig,
  dedupedKeys?: ReadonlySet<string>,
  tzOffsetHours: number = SLOT_TZ_OFFSET_HOURS,
): number | null {
  if (!config.enabled || !config.peak.enabled || schedules.length === 0 || !Number.isFinite(nowMs)) {
    return null
  }
  let earliest: number | null = null
  const consider = (candidateMs: number): void => {
    if (candidateMs <= nowMs) return
    if (earliest === null || candidateMs < earliest) earliest = candidateMs
  }
  const leadMs = config.peak.leadMinutes * 60_000

  for (const schedule of schedules) {
    if (schedule.slots.length === 0) continue
    const effectiveTz = schedule.tzOffsetHours ?? slotTzOffsetHours(schedule.slots[0], tzOffsetHours)
    const spans = peakWindowsInEpochSpan(schedule.slots, nowMs, nowMs + PEAK_HORIZON_MS, effectiveTz)
    const baseBrand = peakBrandOfModel(schedule.model)
    const scopedProvider = schedule.provider !== undefined && schedule.provider !== '' ? schedule.provider : undefined
    const brandKey = scopedProvider !== undefined ? `${baseBrand.brandKey}@${scopedProvider}` : baseBrand.brandKey

    for (const span of spans) {
      if (span.startMs > nowMs) {
        const startSec = Math.floor(span.startMs / 1000)
        const warnAt = span.startMs - leadMs
        if (warnAt > nowMs) {
          const slotIdx = matchingDailySlot(schedule.slots, startSec, effectiveTz)
          const slot = slotIdx >= 0 ? schedule.slots[slotIdx] : schedule.slots[0]
          const spanTz = slotTzOffsetHours(slot, effectiveTz)
          const multiplier = slot !== undefined ? peakMultiplierOf(slot.rates, schedule.base) : undefined
          if (multiplier !== undefined && multiplier > 1) {
            const cycleKey = localDayKey(startSec, spanTz)
            const startClock = formatAlertClockMinute(localMinuteOfDay(startSec, spanTz))
            const dedupeKey = `peak:upcoming:${brandKey}:${cycleKey}:${startClock}:x${String(multiplier)}`
            if (dedupedKeys?.has(dedupeKey) !== true) {
              consider(warnAt)
            }
          }
        }
      }

      if (config.peak.notifyOffPeak && span.endMs > nowMs) {
        const endSec = Math.floor(span.endMs / 1000)
        const cycleKey = localDayKey(endSec, effectiveTz)
        const startClock = formatAlertClockMinute(localMinuteOfDay(endSec, effectiveTz))
        const dedupeKey = `peak:offpeak:${brandKey}:${cycleKey}:${startClock}`
        if (dedupedKeys?.has(dedupeKey) !== true) {
          consider(span.endMs)
        }
      }
    }
  }

  return earliest
}

function formatBudgetLimitKey(limit: number): string {
  return Number.isFinite(limit) ? String(Number(limit.toFixed(6))) : String(limit)
}

/**
 * Evaluate global and per-provider spending budget crossings (`warn` and
 * `exceeded` / `blocked`). Jumps directly from `ok` to `exceeded` emit only
 * the `exceeded` alert without back-firing `warn`.
 */
export function evaluateBudgetAlerts(
  budget: BudgetSnapshot | undefined,
  config: ResolvedAlertsConfig,
): BudgetCrossedAlertCandidate[] {
  if (!config.enabled || !config.budget.enabled || budget === undefined || !budget.costReady) {
    return []
  }

  const out: BudgetCrossedAlertCandidate[] = []

  for (const period of budget.periods) {
    if (period.level === null || period.level === 'ok' || period.spent === null || period.ratio === null) continue
    const level = period.level
    const limitKey = formatBudgetLimitKey(period.limit)
    out.push({
      kind: 'budget-crossed',
      dedupeKey: `budget:${period.period}:global:${level}:${period.key}:${limitKey}`,
      cycleKey: period.key,
      category: 'budget',
      severity: level === 'exceeded' ? 'error' : 'warning',
      level,
      blocked: level === 'exceeded' && budget.hardBlock,
      scope: 'global',
      period: period.period,
      currency: budget.currency,
      spent: period.spent,
      limit: period.limit,
      ratio: period.ratio,
      pct: Math.round(period.ratio * 100),
      action: 'open-budget-settings',
    })
  }

  for (const provider of budget.providers ?? []) {
    if (provider.excludedFromCost) continue
    for (const period of provider.periods) {
      if (period.level === null || period.level === 'ok' || period.spent === null || period.ratio === null) continue
      const level = period.level
      const limitKey = formatBudgetLimitKey(period.limit)
      out.push({
        kind: 'budget-crossed',
        dedupeKey: `budget:${period.period}:provider:${provider.provider}:${level}:${period.key}:${limitKey}`,
        cycleKey: period.key,
        category: 'budget',
        severity: level === 'exceeded' ? 'error' : 'warning',
        level,
        blocked: level === 'exceeded' && provider.hardBlock,
        scope: 'provider',
        provider: provider.provider,
        ...(provider.displayName !== undefined && provider.displayName !== ''
          ? { providerDisplayName: provider.displayName }
          : {}),
        period: period.period,
        currency: budget.currency,
        spent: period.spent,
        limit: period.limit,
        ratio: period.ratio,
        pct: Math.round(period.ratio * 100),
        action: 'open-budget-settings',
      })
    }
  }

  // Prioritize hard-blocked / exceeded before warnings, global before provider, daily before monthly.
  out.sort((left, right) => {
    if (left.blocked !== right.blocked) return left.blocked ? -1 : 1
    if (left.level !== right.level) return left.level === 'exceeded' ? -1 : 1
    if (left.scope !== right.scope) return left.scope === 'global' ? -1 : 1
    if (left.period !== right.period) return left.period === 'daily' ? -1 : 1
    return (left.provider ?? '').localeCompare(right.provider ?? '')
  })

  return out
}

function promptTokensOfPoint(point: RequestPoint): number {
  return (point.inputTokens ?? 0) + (point.cacheReadTokens ?? 0) + (point.cacheWriteTokens ?? 0)
}

function primaryModelOfPoint(point: RequestPoint): string {
  const first = point.models?.[0]?.trim()
  return first !== undefined ? first : ''
}

function hasExpectedCacheResetMarker(point: RequestPoint): boolean {
  return (point.compactions ?? 0) > 0 || (point.imageCompressions?.length ?? 0) > 0
}

/**
 * Evaluate whether a session's recent main-conversation requests exhibit a
 * prefix-cache collapse / sustained low hit-rate anomaly.
 *
 * Strictly filters out expected cache invalidations to avoid false positives:
 * - ignores auxiliary calls (`isAux === true`) and failed attempts;
 * - skips tiny contexts (`promptTokens < 16k`);
 * - requires uniform model across the trailing window (ignores model switches);
 * - requires no compaction or first-time image compression in the trailing window;
 * - requires at least one earlier same-model main turn (ignores cold session starts).
 *
 * Dedupes by the start timestamp of the current anomalous run so a continuous
 * outage alerts only once until hit rate recovers or context is reset.
 */
export function evaluateCacheCollapseAlert(
  points: readonly RequestPoint[],
  options: {
    sessionId: string
    nowMs: number
    config: ResolvedAlertsConfig
  },
): CacheCollapseAlertCandidate | undefined {
  const { sessionId, nowMs, config } = options
  if (!config.enabled || !config.contextAnomaly.enabled || sessionId === '' || points.length < CACHE_COLLAPSE_WINDOW + 1) {
    return undefined
  }

  // Only inspect single-request (or non-aux) main conversation turns in time order.
  const mainPoints = points
    .filter(p => p.isAux !== true && (p.failures ?? 0) === 0 && (p.count ?? 1) === 1)
    .sort((a, b) => a.time - b.time)
  if (mainPoints.length < CACHE_COLLAPSE_WINDOW + 1) return undefined

  const tailStart = mainPoints.length - CACHE_COLLAPSE_WINDOW
  const tail = mainPoints.slice(tailStart)
  const model = primaryModelOfPoint(tail[0]!)
  if (model === '') return undefined

  const tailRates: number[] = []
  for (const point of tail) {
    if (primaryModelOfPoint(point) !== model) return undefined
    if (hasExpectedCacheResetMarker(point)) return undefined
    const promptTokens = promptTokensOfPoint(point)
    if (promptTokens < CACHE_COLLAPSE_MIN_PROMPT_TOKENS) return undefined
    const cacheRead = point.cacheReadTokens ?? 0
    tailRates.push(Math.max(0, Math.min(1, cacheRead / promptTokens)))
  }

  // Must have at least one earlier same-model main turn to avoid cold-start noise.
  let hasPriorSameModel = false
  for (let i = tailStart - 1; i >= 0; i -= 1) {
    if (primaryModelOfPoint(mainPoints[i]!) === model) {
      hasPriorSameModel = true
      break
    }
  }
  if (!hasPriorSameModel) return undefined

  const avgHitRate = tailRates.reduce((sum, r) => sum + r, 0) / tailRates.length

  // Collect up to 3 immediately preceding healthy same-model turns as baseline.
  const baselineRates: number[] = []
  for (let i = tailStart - 1; i >= 0 && baselineRates.length < CACHE_COLLAPSE_WINDOW; i -= 1) {
    const prev = mainPoints[i]!
    if (primaryModelOfPoint(prev) !== model) break
    if (hasExpectedCacheResetMarker(prev)) break
    const promptTokens = promptTokensOfPoint(prev)
    if (promptTokens < CACHE_COLLAPSE_MIN_PROMPT_TOKENS) continue
    baselineRates.push(Math.max(0, Math.min(1, (prev.cacheReadTokens ?? 0) / promptTokens)))
  }
  const baselineAvg = baselineRates.length > 0
    ? baselineRates.reduce((sum, r) => sum + r, 0) / baselineRates.length
    : null

  const isSuddenDrop = baselineAvg !== null
    && baselineAvg >= CACHE_COLLAPSE_BASELINE_MIN_HIT_RATE
    && avgHitRate <= CACHE_COLLAPSE_DROP_AVG_MAX
    && (baselineAvg - avgHitRate) >= CACHE_COLLAPSE_DROP_DELTA_MIN
  const isSustainedLow = tailRates.every(rate => rate <= CACHE_COLLAPSE_LOW_HIT_RATE)

  if (!isSuddenDrop && !isSustainedLow) return undefined

  // Walk back to find the contiguous anomalous run start so dedupe stays stable across subsequent turns.
  let runStartIdx = tailStart
  let consecutiveTurns = CACHE_COLLAPSE_WINDOW
  const runCeiling = isSuddenDrop ? CACHE_COLLAPSE_DROP_AVG_MAX : CACHE_COLLAPSE_LOW_HIT_RATE
  for (let i = tailStart - 1; i >= 0; i -= 1) {
    const prev = mainPoints[i]!
    if (primaryModelOfPoint(prev) !== model) break
    if (hasExpectedCacheResetMarker(prev)) break
    const promptTokens = promptTokensOfPoint(prev)
    if (promptTokens < CACHE_COLLAPSE_MIN_PROMPT_TOKENS) break
    const rate = Math.max(0, Math.min(1, (prev.cacheReadTokens ?? 0) / promptTokens))
    if (rate > runCeiling) break
    runStartIdx = i
    consecutiveTurns += 1
  }

  const runStartTs = Math.floor(mainPoints[runStartIdx]!.time)
  const { day: cycleKey } = localDayAndMonthKeys(nowMs)
  const latestPrompt = promptTokensOfPoint(tail[tail.length - 1]!)
  return {
    kind: 'cache-collapse',
    dedupeKey: `context:cache-collapse:${sessionId}:${String(runStartTs)}`,
    cycleKey,
    category: 'context',
    severity: 'warning',
    sessionId,
    consecutiveTurns,
    avgHitRatePct: Math.round(avgHitRate * 100),
    baselineHitRatePct: baselineAvg !== null ? Math.round(baselineAvg * 100) : null,
    promptTokens: latestPrompt,
    model,
    action: 'open-context-health',
  }
}

interface PersistedAlertsLedger {
  v: 1
  deduped: Record<string, string>
  muted: Partial<Record<ProactiveAlertCategory, string>>
}

function emptyLedger(): PersistedAlertsLedger {
  return { v: 1, deduped: {}, muted: {} }
}

function parseLedger(raw: unknown): PersistedAlertsLedger {
  if (!isPlainObject(raw)) return emptyLedger()
  const deduped: Record<string, string> = {}
  if (isPlainObject(raw['deduped'])) {
    for (const [k, v] of Object.entries(raw['deduped'])) {
      if (typeof k === 'string' && k !== '' && typeof v === 'string' && /^\d{4}-\d{2}(?:-\d{2})?$/.test(v)) {
        deduped[k] = v
      }
    }
  }
  const muted: Partial<Record<ProactiveAlertCategory, string>> = {}
  if (isPlainObject(raw['muted'])) {
    for (const cat of PROACTIVE_ALERT_CATEGORIES) {
      const day = raw['muted'][cat]
      if (typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day)) {
        muted[cat] = day
      }
    }
  }
  return { v: 1, deduped, muted }
}

function activeCycleKeysAt(nowMs: number, tzOffsetHours: number): {
  localDay: string
  localMonth: string
  slotDay: string
} {
  const { day, month } = localDayAndMonthKeys(nowMs)
  const slotDay = localDayKey(Math.floor(nowMs / 1000), tzOffsetHours)
  return { localDay: day, localMonth: month, slotDay }
}

/** Return the calendar day key governing "Mute today" for one alert category:
 * `peak` aligns with the peak evaluator's UTC+8 calendar day, while `budget`
 * and `context` follow the user's local calendar day. */
export function muteDayKeyFor(
  category: ProactiveAlertCategory,
  nowMs: number,
  tzOffsetHours: number = SLOT_TZ_OFFSET_HOURS,
): string {
  const keys = activeCycleKeysAt(nowMs, tzOffsetHours)
  return category === 'peak' ? keys.slotDay : keys.localDay
}

/**
 * Local-storage backed + in-memory idempotency ledger storing cycle dedupe
 * entries and per-category "Mute today" flags with automatic cross-day cleanup.
 */
export class AlertsLedgerStore {
  private ledger: PersistedAlertsLedger
  private readonly storage: AlertStorageLike | undefined

  constructor(storage?: AlertStorageLike) {
    this.storage = storage ?? (typeof window !== 'undefined' ? safeLocalStorage() : undefined)
    this.ledger = this.readFromStorage() ?? emptyLedger()
  }

  private readFromStorage(): PersistedAlertsLedger | undefined {
    if (this.storage === undefined) return undefined
    try {
      const raw = this.storage.getItem(ALERTS_LEDGER_STORAGE_KEY)
      if (raw === null) return undefined
      return parseLedger(JSON.parse(raw))
    } catch {
      return undefined
    }
  }

  /** Merge latest persisted keys from shared `localStorage` so sibling tabs stay coordinated. */
  syncFromStorage(): void {
    const persisted = this.readFromStorage()
    if (persisted === undefined) return
    for (const [key, cycleKey] of Object.entries(persisted.deduped)) {
      const existing = this.ledger.deduped[key]
      if (existing === undefined || cycleKey > existing) {
        this.ledger.deduped[key] = cycleKey
      }
    }
    for (const cat of PROACTIVE_ALERT_CATEGORIES) {
      const persistedDay = persisted.muted[cat]
      if (persistedDay === undefined) continue
      const currentDay = this.ledger.muted[cat]
      if (currentDay === undefined || persistedDay > currentDay) {
        this.ledger.muted[cat] = persistedDay
      }
    }
  }

  /** Re-sync ledger from shared `localStorage` after a `storage` event or
   * explicit unmute action: merges `deduped` monotonically while replacing
   * `muted` verbatim so cross-tab unmute/clear operations propagate. */
  reloadFromStorage(cleared: boolean = false): void {
    if (cleared) {
      this.ledger = emptyLedger()
      return
    }
    const persisted = this.readFromStorage()
    if (persisted === undefined) {
      if (this.storage !== undefined) {
        try {
          if (this.storage.getItem(ALERTS_LEDGER_STORAGE_KEY) === null) {
            this.ledger = emptyLedger()
          }
        } catch {
          // Keep existing in-memory ledger when storage read fails.
        }
      }
      return
    }
    for (const [key, cycleKey] of Object.entries(persisted.deduped)) {
      const existing = this.ledger.deduped[key]
      if (existing === undefined || cycleKey > existing) {
        this.ledger.deduped[key] = cycleKey
      }
    }
    this.ledger.muted = { ...persisted.muted }
  }

  private writeToStorage(): void {
    if (this.storage === undefined) return
    try {
      this.storage.setItem(ALERTS_LEDGER_STORAGE_KEY, JSON.stringify(this.ledger))
    } catch {
      // Ignore storage write failures (private browsing / quota full); in-memory state keeps working.
    }
  }

  /**
   * Drop expired `muted` categories (`mutedDay !== today`) and expired cycle
   * dedupe keys (keeping active/upcoming daily/slot-day and monthly cycle keys).
   * Returns true if any expired entry was removed.
   */
  prune(nowMs: number, tzOffsetHours: number = SLOT_TZ_OFFSET_HOURS): boolean {
    const { localDay, localMonth, slotDay } = activeCycleKeysAt(nowMs, tzOffsetHours)
    let changed = false

    for (const cat of PROACTIVE_ALERT_CATEGORIES) {
      const mutedDay = this.ledger.muted[cat]
      const expectedDay = cat === 'peak' ? slotDay : localDay
      if (mutedDay !== undefined && mutedDay !== expectedDay) {
        delete this.ledger.muted[cat]
        changed = true
      }
    }

    for (const [key, cycleKey] of Object.entries(this.ledger.deduped)) {
      const alive = cycleKey.length === 7
        ? cycleKey >= localMonth
        : cycleKey >= localDay || cycleKey >= slotDay
      if (!alive) {
        delete this.ledger.deduped[key]
        changed = true
      }
    }

    if (changed) this.writeToStorage()
    return changed
  }

  hasDeduped(dedupeKey: string, nowMs: number): boolean {
    this.syncFromStorage()
    this.prune(nowMs)
    return Object.hasOwn(this.ledger.deduped, dedupeKey)
  }

  markDeduped(dedupeKey: string, cycleKey: string, nowMs: number): void {
    this.syncFromStorage()
    this.prune(nowMs)
    if (this.ledger.deduped[dedupeKey] === cycleKey) return
    this.ledger.deduped[dedupeKey] = cycleKey
    this.writeToStorage()
  }

  dedupedKeySet(nowMs: number): Set<string> {
    this.syncFromStorage()
    this.prune(nowMs)
    return new Set(Object.keys(this.ledger.deduped))
  }

  isMutedToday(
    category: ProactiveAlertCategory,
    nowMs: number,
    tzOffsetHours: number = SLOT_TZ_OFFSET_HOURS,
  ): boolean {
    this.syncFromStorage()
    this.prune(nowMs, tzOffsetHours)
    return this.ledger.muted[category] === muteDayKeyFor(category, nowMs, tzOffsetHours)
  }

  muteToday(
    category: ProactiveAlertCategory,
    nowMs: number,
    tzOffsetHours: number = SLOT_TZ_OFFSET_HOURS,
  ): void {
    this.syncFromStorage()
    this.prune(nowMs, tzOffsetHours)
    const dayKey = muteDayKeyFor(category, nowMs, tzOffsetHours)
    if (this.ledger.muted[category] === dayKey) return
    this.ledger.muted[category] = dayKey
    this.writeToStorage()
  }

  /** Return all categories actively muted for their respective calendar day (`UTC+8` for `peak`, local for `budget`/`context`). */
  listMutedToday(
    nowMs: number = Date.now(),
    tzOffsetHours: number = SLOT_TZ_OFFSET_HOURS,
  ): ProactiveAlertCategory[] {
    this.reloadFromStorage()
    this.prune(nowMs, tzOffsetHours)
    return PROACTIVE_ALERT_CATEGORIES.filter(
      cat => this.ledger.muted[cat] === muteDayKeyFor(cat, nowMs, tzOffsetHours),
    )
  }

  /** Remove "Mute today" suppression for one alert category and persist immediately. */
  unmuteToday(
    category: ProactiveAlertCategory,
    nowMs: number = Date.now(),
    tzOffsetHours: number = SLOT_TZ_OFFSET_HOURS,
  ): void {
    this.reloadFromStorage()
    this.prune(nowMs, tzOffsetHours)
    if (this.ledger.muted[category] === undefined) return
    delete this.ledger.muted[category]
    this.writeToStorage()
  }

  /** Clear all active "Mute today" flags and persist immediately. */
  clearMutedToday(
    nowMs: number = Date.now(),
    tzOffsetHours: number = SLOT_TZ_OFFSET_HOURS,
  ): void {
    this.reloadFromStorage()
    this.prune(nowMs, tzOffsetHours)
    if (Object.keys(this.ledger.muted).length === 0) return
    this.ledger.muted = {}
    this.writeToStorage()
  }

  clear(): void {
    this.ledger = emptyLedger()
    if (this.storage !== undefined) {
      try {
        this.storage.removeItem?.(ALERTS_LEDGER_STORAGE_KEY)
      } catch {
        // Ignore removal errors.
      }
    }
  }
}

function safeLocalStorage(): AlertStorageLike | undefined {
  try {
    if (typeof window === 'undefined') return undefined
    const storage = window.localStorage as Partial<AlertStorageLike> | undefined
    return storage !== undefined
      && typeof storage.getItem === 'function'
      && typeof storage.setItem === 'function'
      ? (storage as AlertStorageLike)
      : undefined
  } catch {
    return undefined
  }
}
