/**
 * Activity insights computation for whole-scope stats responses: 24-hour
 * distribution, contiguous 3-hour peak window, global active-day streak,
 * workday peak-schedule hours, peak/off-peak split, weekday/weekend split,
 * subagent delegation split, and top model.
 *
 * @module token-usage/activity-insights
 */

import { localDayAndMonthKeys } from './budget.ts'
import { modelKey } from './model-resolution.ts'
import { canonicalName, resolveRate, type PricingContext } from './pricing.ts'
import { buildLineageIndex, dayRangeFilter, filterRecordsByRange, type SessionMetaEntry } from './stats.ts'
import { effectiveModelOf, type UsageRecord } from './usage-record.ts'
import {
  activePeakScheduleOf,
  hasDailySlots,
  localDayKey,
  localWeekday,
  peakWindowsOnLocalDay,
  SLOT_TZ_OFFSET_HOURS,
  slotTzOffsetHours,
  type ActivePeakSchedule,
  type ActivityHourBucket,
  type ActivityInsights,
  type UsageDayRow,
} from './wire.ts'

const DAY_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/u
const MS_PER_DAY = 86_400_000
const HOURS_PER_DAY = 24
const PEAK_WINDOW_SPAN = 3
const WORKDAY_SEARCH_RADIUS_DAYS = 31

/**
 * Parse a valid Gregorian `YYYY-MM-DD` key into UTC integer day number
 * (days since 1970-01-01), avoiding local DST 23h/25h arithmetic errors.
 */
function parseUtcDayNumber(day: string): number | undefined {
  const match = DAY_KEY_RE.exec(day)
  if (match === null) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const date = Number(match[3])
  const dt = new Date(Date.UTC(year, month - 1, date))
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() + 1 !== month || dt.getUTCDate() !== date) {
    return undefined
  }
  return Math.floor(dt.getTime() / MS_PER_DAY)
}

/**
 * Compute consecutive active-day streaks and total distinct active days across
 * the full unfiltered ledger. Uses `Date.UTC` integer day numbers so local DST
 * transitions (23h / 25h days) never break day-difference `=== 1` checks.
 *
 * @param byDay - unfiltered `whole.byDay` rows.
 * @param nowMs - wall-clock timestamp in epoch milliseconds.
 * @returns global `current`, `longest`, and `totalActiveDays` streak metrics.
 */
export function computeGlobalStreak(
  byDay: readonly UsageDayRow[],
  nowMs: number,
): ActivityInsights['streak'] {
  const activeDayNums = new Set<number>()
  for (const row of byDay) {
    if (row.totals.requests <= 0) continue
    const dayNum = parseUtcDayNumber(row.day)
    if (dayNum !== undefined) activeDayNums.add(dayNum)
  }

  const totalActiveDays = activeDayNums.size
  if (totalActiveDays === 0) {
    return { current: 0, longest: 0, totalActiveDays: 0 }
  }

  const sorted = [...activeDayNums].sort((left, right) => left - right)
  let longest = 0
  let run = 0
  for (let i = 0; i < sorted.length; i += 1) {
    if (i === 0 || sorted[i]! - sorted[i - 1]! !== 1) {
      run = 1
    } else {
      run += 1
    }
    if (run > longest) longest = run
  }

  const todayKey = localDayAndMonthKeys(nowMs).day
  const todayNum = parseUtcDayNumber(todayKey)
  let current = 0
  if (todayNum !== undefined) {
    let cursor: number | undefined
    if (activeDayNums.has(todayNum)) {
      cursor = todayNum
    } else if (activeDayNums.has(todayNum - 1)) {
      cursor = todayNum - 1
    }
    while (cursor !== undefined && activeDayNums.has(cursor)) {
      current += 1
      cursor -= 1
    }
  }

  return { current, longest, totalActiveDays }
}

type CandidateModelEntry = string | { readonly model: string; readonly provider?: string }

function collectPeakSchedules(
  pricing: PricingContext,
  nowMs: number,
  candidateModels?: readonly CandidateModelEntry[],
): ActivePeakSchedule[] {
  if (!pricing.available) return []
  if (candidateModels === undefined || candidateModels.length === 0) return []

  const seenKeys = new Set<string>()
  const schedules: ActivePeakSchedule[] = []
  for (const entry of candidateModels) {
    const raw = typeof entry === 'string' ? entry : entry.model
    const provider = typeof entry === 'string' ? undefined : entry.provider
    if (raw === '') continue
    const rules = pricing.ratesForModel(raw, provider)
    if (rules === undefined || !hasDailySlots(rules)) continue
    const resolvedId = pricing.resolveModel(raw).modelId ?? raw
    const key = `${provider ?? ''}\0${modelKey(resolvedId)}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    const schedule = activePeakScheduleOf(resolvedId, rules, nowMs, provider)
    if (schedule !== undefined) schedules.push(schedule)
  }
  return schedules
}

function isRegularWorkdayCandidate(
  date: Date,
  offDays: ReadonlySet<string>,
  requireFullSlotWorkday: boolean,
  tzOffsets: readonly number[],
): string | undefined {
  const dow = date.getDay()
  if (dow === 0 || dow === 6) return undefined
  const key = localDayAndMonthKeys(date.getTime()).day
  if (offDays.has(key)) return undefined
  if (requireFullSlotWorkday) {
    const startSec = Math.floor(new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 30, 0, 0).getTime() / 1000)
    const endSec = Math.floor(new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 30, 0, 0).getTime() / 1000)
    for (const tz of tzOffsets) {
      const startWd = localWeekday(startSec, tz)
      const endWd = localWeekday(endSec, tz)
      if (startWd === 6 || startWd === 7 || endWd === 6 || endWd === 7) return undefined
      if (offDays.has(localDayKey(startSec, tz)) || offDays.has(localDayKey(endSec, tz))) {
        return undefined
      }
    }
  }
  return key
}

function findReferenceWorkday(nowMs: number, schedules: readonly ActivePeakSchedule[]): string {
  const offDays = new Set<string>()
  const tzSet = new Set<number>()
  for (const schedule of schedules) {
    for (const slot of schedule.slots) {
      tzSet.add(slotTzOffsetHours(slot, schedule.tzOffsetHours ?? SLOT_TZ_OFFSET_HOURS))
      if (slot.offDays !== undefined) {
        for (const day of slot.offDays) offDays.add(day)
      }
    }
  }
  const tzOffsets = tzSet.size > 0 ? [...tzSet] : [SLOT_TZ_OFFSET_HOURS]

  const base = new Date(nowMs)
  const offsets: number[] = [0]
  for (let d = 1; d <= WORKDAY_SEARCH_RADIUS_DAYS; d += 1) {
    offsets.push(-d, d)
  }

  for (const requireFullSlotWorkday of [true, false]) {
    for (const offset of offsets) {
      const candidate = new Date(base.getFullYear(), base.getMonth(), base.getDate() + offset, 12, 0, 0, 0)
      const matched = isRegularWorkdayCandidate(candidate, offDays, requireFullSlotWorkday, tzOffsets)
      if (matched !== undefined) return matched
    }
  }

  return localDayAndMonthKeys(nowMs).day
}

/**
 * Derive sorted unique local hour indices (`0..23`) that fall inside active
 * peak pricing slots for the observed `candidateModels`. Never falls back to
 * unrelated pricing-table models when the observed traffic is flat-rate. When
 * `singleDayKey` is provided (a single-day filter such as `1d`), evaluates that
 * exact calendar day so weekends and holidays naturally return `[]`.
 *
 * @param pricing - loaded pricing context.
 * @param nowMs - reference wall-clock timestamp in epoch milliseconds.
 * @param candidateModels - observed model names (or `(model, provider)` pairs) in the active filter window.
 * @param singleDayKey - optional `YYYY-MM-DD` when `from === to`.
 * @returns deduplicated ascending local hours (`0..23`), or `[]` when flat-rate / off-day / unavailable.
 */
export function resolvePeakScheduleHours(
  pricing: PricingContext,
  nowMs: number,
  candidateModels?: readonly CandidateModelEntry[],
  singleDayKey?: string,
): number[] {
  const schedules = collectPeakSchedules(pricing, nowMs, candidateModels)
  if (schedules.length === 0) return []

  const dayKey = singleDayKey !== undefined && DAY_KEY_RE.test(singleDayKey)
    ? singleDayKey
    : findReferenceWorkday(nowMs, schedules)
  const peakHours = new Set<number>()

  for (const schedule of schedules) {
    const windows = peakWindowsOnLocalDay(schedule.slots, dayKey, schedule.tzOffsetHours ?? SLOT_TZ_OFFSET_HOURS)
    if (windows.length === 0) continue
    for (let hour = 0; hour < HOURS_PER_DAY; hour += 1) {
      const midMinute = hour * 60 + 30
      if (windows.some(win => win.startMinute <= midMinute && midMinute < win.endMinute)) {
        peakHours.add(hour)
      }
    }
  }

  return [...peakHours].sort((left, right) => left - right)
}

/** Input parameters for {@link computeActivityInsights}. */
export interface ComputeActivityInsightsInput {
  /** Raw usage records (unfiltered or pre-loaded whole-ledger records). */
  records: readonly UsageRecord[]
  /** Unfiltered whole-ledger `byDay` rows for global streak calculation. */
  wholeByDay: readonly UsageDayRow[]
  /** Session metadata index used to separate main vs. subagent requests. */
  meta: ReadonlyMap<string, SessionMetaEntry>
  /** Loaded pricing context for canonical model folding and peak evaluation. */
  pricing: PricingContext
  /** Reference wall-clock timestamp in epoch milliseconds (defaults to `Date.now()`). */
  nowMs?: number | undefined
  /** Optional inclusive start day filter (`YYYY-MM-DD`). */
  from?: string | undefined
  /** Optional inclusive end day filter (`YYYY-MM-DD`). */
  to?: string | undefined
  /** Optional model filter (raw or canonical id). */
  model?: string | undefined
  /** Optional session id filter (from project resolution). */
  projectSessionIds?: readonly string[] | undefined
}

function isCompletedConversationOrCompaction(record: UsageRecord): boolean {
  return (record.kind === undefined || record.kind === 'request' || record.kind === 'compaction')
    && record.failureCode === undefined
}

function computePeakWindow(
  hours: readonly ActivityHourBucket[],
  totalRequests: number,
): ActivityInsights['peakWindow'] {
  if (totalRequests === 0) return undefined

  let bestH = 0
  let bestRequests = -1
  let bestTokens = -1

  for (let h = 0; h <= HOURS_PER_DAY - PEAK_WINDOW_SPAN; h += 1) {
    let sumRequests = 0
    let sumTokens = 0
    for (let offset = 0; offset < PEAK_WINDOW_SPAN; offset += 1) {
      const bucket = hours[h + offset]!
      sumRequests += bucket.requests
      sumTokens += bucket.tokens
    }
    if (
      sumRequests > bestRequests
      || (sumRequests === bestRequests && sumTokens > bestTokens)
    ) {
      bestH = h
      bestRequests = sumRequests
      bestTokens = sumTokens
    }
  }

  if (bestRequests <= 0) return undefined

  let startHour = bestH
  let endHour = bestH + PEAK_WINDOW_SPAN
  while (startHour < endHour && hours[startHour]!.requests === 0) startHour += 1
  while (endHour > startHour && hours[endHour - 1]!.requests === 0) endHour -= 1

  return {
    startHour,
    endHour,
    requests: bestRequests,
  }
}

/**
 * Aggregate whole-scope usage habits (`ActivityInsights`) over completed main
 * and compaction requests matching the active date, project, and model filters,
 * while computing `streak` across the full unfiltered ledger.
 *
 * @param input - raw records, unfiltered `whole.byDay`, session metadata, pricing, and active filters.
 * @returns complete {@link ActivityInsights} payload.
 */
export function computeActivityInsights(input: ComputeActivityInsightsInput): ActivityInsights {
  const nowMs = input.nowMs ?? Date.now()
  const range = dayRangeFilter(input.from, input.to, input.model, input.pricing.canonical)
  const filtered = filterRecordsByRange(input.records, input.projectSessionIds, range)
    .filter(isCompletedConversationOrCompaction)

  const hours: ActivityHourBucket[] = Array.from({ length: HOURS_PER_DAY }, (_, hour) => ({
    hour,
    requests: 0,
    tokens: 0,
    peakRequests: 0,
  }))

  const parentOf = buildLineageIndex(input.meta)
  const activeDaySet = new Set<string>()
  const observedModelEntries = new Map<string, { model: string; provider?: string }>()
  const modelCounts = new Map<string, { model: string; requests: number }>()

  let totalRequests = 0
  let peakSplitPeak = 0
  let peakSplitOffPeak = 0
  let weekdayRequests = 0
  let weekendRequests = 0
  let mainRequests = 0
  let subagentRequests = 0

  for (const rec of filtered) {
    totalRequests += 1
    const dt = new Date(rec.time)
    const hour = dt.getHours()
    const bucket = hours[hour]!

    const inputTokens = rec.usage?.inputTokens ?? 0
    const outputTokens = rec.usage?.outputTokens ?? 0
    const cacheReadTokens = rec.usage?.cacheReadTokens ?? 0
    const cacheWriteTokens = rec.usage?.cacheWriteTokens ?? 0
    const tokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens

    bucket.requests += 1
    bucket.tokens += tokens

    activeDaySet.add(localDayAndMonthKeys(rec.time).day)

    const dow = dt.getDay()
    if (dow === 0 || dow === 6) {
      weekendRequests += 1
    } else {
      weekdayRequests += 1
    }

    if (parentOf.has(rec.sessionId)) {
      subagentRequests += 1
    } else {
      mainRequests += 1
    }

    const rawModel = effectiveModelOf(rec)
    if (rawModel !== '') {
      const obsKey = `${rec.provider ?? ''}\0${rawModel}`
      if (!observedModelEntries.has(obsKey)) {
        observedModelEntries.set(obsKey, {
          model: rawModel,
          ...(rec.provider !== undefined && rec.provider !== '' ? { provider: rec.provider } : {}),
        })
      }
      const resolvedModel = canonicalName(rawModel, input.pricing.canonical)
      const key = modelKey(resolvedModel)
      const existing = modelCounts.get(key)
      if (existing === undefined) {
        modelCounts.set(key, { model: resolvedModel, requests: 1 })
      } else {
        existing.requests += 1
      }

      if (input.pricing.available) {
        const rules = input.pricing.ratesForModel(rawModel, rec.provider)
        if (rules !== undefined && hasDailySlots(rules)) {
          const contextTokens = inputTokens + cacheReadTokens + cacheWriteTokens
          const resolved = resolveRate(rules, rec.time, contextTokens)
          if (resolved.key.slot >= 0) {
            peakSplitPeak += 1
            bucket.peakRequests += 1
          } else {
            peakSplitOffPeak += 1
          }
        }
      }
    }
  }

  let topModel: ActivityInsights['topModel']
  if (totalRequests > 0 && modelCounts.size > 0) {
    let best: { model: string; requests: number } | undefined
    for (const entry of modelCounts.values()) {
      if (
        best === undefined
        || entry.requests > best.requests
        || (entry.requests === best.requests && entry.model.localeCompare(best.model) < 0)
      ) {
        best = entry
      }
    }
    if (best !== undefined) {
      topModel = {
        model: best.model,
        requests: best.requests,
        share: best.requests / totalRequests,
      }
    }
  }

  const peakWindow = computePeakWindow(hours, totalRequests)
  const hasPeakSplit = peakSplitPeak + peakSplitOffPeak > 0
  const singleDayKey = input.from !== undefined && input.to !== undefined && input.from === input.to
    ? input.from
    : undefined
  const peakScheduleHours = hasPeakSplit
    ? resolvePeakScheduleHours(input.pricing, nowMs, [...observedModelEntries.values()], singleDayKey)
    : []
  const streak = computeGlobalStreak(input.wholeByDay, nowMs)

  return {
    totalRequests,
    activeDays: activeDaySet.size,
    streak,
    hours,
    ...(peakWindow !== undefined ? { peakWindow } : {}),
    peakScheduleHours,
    ...(hasPeakSplit
      ? { peakSplit: { peakRequests: peakSplitPeak, offPeakRequests: peakSplitOffPeak } }
      : {}),
    dayKind: {
      weekdayRequests,
      weekendRequests,
    },
    delegation: {
      mainRequests,
      subagentRequests,
    },
    ...(topModel !== undefined ? { topModel } : {}),
  }
}
