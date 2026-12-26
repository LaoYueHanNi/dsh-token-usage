/**
 * Shared local calendar day-key and quick-range helpers reused by both the
 * browser dashboard (`src/client/day.ts`) and the read-only `token_usage_stats`
 * agent tool (`src/agent-tool.ts`) so natural week/month boundaries never drift.
 *
 * Pure and browser-safe (no Node built-in imports).
 *
 * @module token-usage/date-range
 */

/** Inclusive local `YYYY-MM-DD` date range. */
export interface LocalDayRange {
  from: string
  to: string
}

/** Local `YYYY-MM-DD` key of a date, matching the host's day-file convention. */
export function dayKeyOf(date: Date): string {
  const year = String(date.getFullYear()).padStart(4, '0')
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/** Local day key of today shifted by whole days (test seam on `now`). */
export function shiftedDayKey(deltaDays: number, now: () => Date = () => new Date()): string {
  const date = now()
  const shifted = new Date(date.getFullYear(), date.getMonth(), date.getDate() + deltaDays)
  return dayKeyOf(shifted)
}

/** Local `[yesterday, yesterday]` inclusive day range (test seam on `now`). */
export function yesterdayRange(now: () => Date = () => new Date()): LocalDayRange {
  const day = shiftedDayKey(-1, now)
  return { from: day, to: day }
}

/** Local month-to-date `[YYYY-MM-01, today]` inclusive day range (test seam on `now`). */
export function monthToDateRange(now: () => Date = () => new Date()): LocalDayRange {
  const today = now()
  const first = new Date(today.getFullYear(), today.getMonth(), 1)
  return { from: dayKeyOf(first), to: dayKeyOf(today) }
}

/** Local week-to-date `[this Monday, today]` inclusive day range (test seam on `now`). */
export function weekToDateRange(now: () => Date = () => new Date()): LocalDayRange {
  const today = now()
  const dowMon = (today.getDay() + 6) % 7 // Mon = 0 .. Sun = 6
  const monday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - dowMon)
  return { from: dayKeyOf(monday), to: dayKeyOf(today) }
}

/** Local previous calendar week `[last Monday, last Sunday]` inclusive day range (test seam on `now`). */
export function lastWeekRange(now: () => Date = () => new Date()): LocalDayRange {
  const today = now()
  const dowMon = (today.getDay() + 6) % 7 // Mon = 0 .. Sun = 6
  const lastMon = new Date(today.getFullYear(), today.getMonth(), today.getDate() - dowMon - 7)
  const lastSun = new Date(today.getFullYear(), today.getMonth(), today.getDate() - dowMon - 1)
  return { from: dayKeyOf(lastMon), to: dayKeyOf(lastSun) }
}

/** Local previous calendar month `[prev-YYYY-MM-01, prev-YYYY-MM-last]` inclusive day range (test seam on `now`). */
export function lastMonthRange(now: () => Date = () => new Date()): LocalDayRange {
  const today = now()
  const first = new Date(today.getFullYear(), today.getMonth() - 1, 1)
  const last = new Date(today.getFullYear(), today.getMonth(), 0)
  return { from: dayKeyOf(first), to: dayKeyOf(last) }
}
