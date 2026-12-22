/**
 * Annual report computation for a target calendar year: aggregates completed
 * conversation & compaction requests (plus compaction, web-tool, and
 * RATE_LIMIT failure counters) into overview, habits, spend, workflow, and
 * two-segment developer title sections matching {@link AnnualReportPayload}.
 *
 * @module token-usage/annual-report
 */

import { canonicalName, costOf, resolveRate, type PricingContext } from './pricing.ts'
import { buildLineageIndex, lineageRootOf, type SessionMetaEntry } from './stats.ts'
import { sessionProjectName } from './stats-query.ts'
import { effectiveModelOf, type UsageRecord } from './usage-record.ts'
import {
  applyAnnualReportPrivacy,
  DEFAULT_USD_EXCHANGE_RATE,
  isProviderCostExcluded,
  resolveProviderCostMultiplier,
  type AnnualComputeTitleId,
  type AnnualDurationPeakDay,
  type AnnualHeatmapDay,
  type AnnualModelShare,
  type AnnualPeakDay,
  type AnnualRateLimitPeakDay,
  type AnnualReportPayload,
  type AnnualReportPrivacy,
  type AnnualRhythmTitleId,
  type AnnualSwarmSession,
  type AnnualTitle,
  type AnnualTopProject,
  type ContextTier,
  type CostState,
  type DailySlot,
  type DisplayCurrency,
  type ModelRates,
  type UsageTotals,
} from './wire.ts'

/** Input parameters for {@link computeAnnualReport}. */
export interface ComputeAnnualReportInput {
  year: number
  records: readonly UsageRecord[]
  meta: ReadonlyMap<string, SessionMetaEntry>
  pricing: PricingContext
  currency: DisplayCurrency
  costState: CostState
  excludedCostProviders?: ReadonlySet<string>
  providerCostMultipliers?: ReadonlyMap<string, number>
  privacy?: Partial<AnnualReportPrivacy>
  /** 当前本地时间（用于判断 isYtd 以及 `to` 日期），默认 `new Date()` */
  now?: Date
}

const DAY_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/u
const MS_PER_DAY = 86_400_000
const HOURS_PER_DAY = 24
const PEAK_WINDOW_SPAN = 3
const TOP_MODEL_LIMIT = 5
const SUBSCRIPTION_EPS = 1e-9

interface DayAccumulator {
  day: string
  tokens: number
  requests: number
  billedCost: number
  refCost: number
  modelTokens: Map<string, number>
  latencyMsSum: number
  maxSingleLatencyMs: number
  latencyRequests: number
}

interface ModelAccumulator {
  model: string
  tokens: number
  requests: number
  billedCost: number
  refCost: number
}

interface SwarmAccumulator {
  rootSessionId: string
  tokens: number
  subagents: Set<string>
  dayTokens: Map<string, number>
}

interface ProjectAccumulator {
  name: string
  tokens: number
  requests: number
}

function formatLocalDay(dt: Date): string {
  const y = String(dt.getFullYear()).padStart(4, '0')
  const m = String(dt.getMonth() + 1).padStart(2, '0')
  const d = String(dt.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function formatUtcDay(dt: Date): string {
  const y = String(dt.getUTCFullYear()).padStart(4, '0')
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const d = String(dt.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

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

function computeLongestStreak(activeDays: ReadonlySet<string>): number {
  if (activeDays.size === 0) return 0
  const nums: number[] = []
  for (const day of activeDays) {
    const num = parseUtcDayNumber(day)
    if (num !== undefined) nums.push(num)
  }
  if (nums.length === 0) return 0
  nums.sort((a, b) => a - b)
  let longest = 0
  let run = 0
  for (let i = 0; i < nums.length; i += 1) {
    if (i === 0 || nums[i]! - nums[i - 1]! !== 1) {
      run = 1
    } else {
      run += 1
    }
    if (run > longest) longest = run
  }
  return longest
}

function buildYearCalendarDays(year: number): string[] {
  const days: string[] = []
  const cursor = new Date(Date.UTC(year, 0, 1))
  while (cursor.getUTCFullYear() === year) {
    days.push(formatUtcDay(cursor))
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return days
}

function isCompletedConversationOrCompaction(record: UsageRecord): boolean {
  return (record.kind === undefined || record.kind === 'request' || record.kind === 'compaction')
    && record.failureCode === undefined
}

/** Resolve the daily peak slots for the same rule/tier node `resolveRate` picks. */
export function resolveNodeSlots(
  rates: ModelRates,
  timeMs: number,
  contextTokens: number,
): readonly DailySlot[] {
  const seconds = Math.floor(timeMs / 1000)
  const rule = rates.timeRules.find(
    r => (r.startTime !== 0 || r.endTime !== 0) && seconds >= r.startTime && seconds <= r.endTime,
  ) ?? null
  const tiers = rule?.contextTiers ?? rates.contextTiers
  let bestTier: ContextTier | null = null
  for (const tier of tiers) {
    if (tier.threshold <= contextTokens && (bestTier === null || tier.threshold > bestTier.threshold)) {
      bestTier = tier
    }
  }
  if (bestTier !== null) return bestTier.dailySlots ?? []
  if (rule !== null) return rule.dailySlots ?? []
  return rates.dailySlots
}

/** Highest catalog cost among a node's daily peak slots for one totals row. */
export function maxPeakSlotCost(totals: UsageTotals, slots: readonly DailySlot[]): number {
  let maxCost = 0
  for (const slot of slots) {
    const cost = costOf(totals, slot.rates)
    if (cost > maxCost) maxCost = cost
  }
  return maxCost
}

function topModelOfDay(modelTokens: ReadonlyMap<string, number>): string {
  let bestModel = ''
  let bestTokens = -1
  for (const [model, tokens] of modelTokens) {
    if (tokens > bestTokens || (tokens === bestTokens && model < bestModel)) {
      bestModel = model
      bestTokens = tokens
    }
  }
  return bestModel
}

function heatmapLevelOf(tokens: number, scaleMax: number): 0 | 1 | 2 | 3 | 4 {
  if (tokens <= 0 || scaleMax <= 0) return 0
  const ratio = tokens / scaleMax
  if (ratio <= 0.25) return 1
  if (ratio <= 0.50) return 2
  if (ratio <= 0.75) return 3
  return 4
}

function buildHeatmap(
  year: number,
  dayMap: ReadonlyMap<string, DayAccumulator>,
  isSubscriptionOnly: boolean,
): AnnualHeatmapDay[] {
  const calendarDays = buildYearCalendarDays(year)
  const nonZero: number[] = []
  for (const day of calendarDays) {
    const acc = dayMap.get(day)
    if (acc !== undefined && acc.tokens > 0) nonZero.push(acc.tokens)
  }
  nonZero.sort((a, b) => a - b)
  const p95Index = nonZero.length > 0
    ? Math.min(nonZero.length - 1, Math.floor((nonZero.length - 1) * 0.95))
    : -1
  const scaleMax = p95Index >= 0 ? nonZero[p95Index]! : 0

  return calendarDays.map((day) => {
    const acc = dayMap.get(day)
    if (acc === undefined) {
      return { day, tokens: 0, requests: 0, cost: 0, level: 0 }
    }
    return {
      day,
      tokens: acc.tokens,
      requests: acc.requests,
      cost: isSubscriptionOnly ? acc.refCost : acc.billedCost,
      level: heatmapLevelOf(acc.tokens, scaleMax),
    }
  })
}

function computePeakWindow(
  hourCounts: readonly number[],
  totalRequests: number,
): AnnualReportPayload['habits']['peakWindow'] {
  if (totalRequests <= 0) return null
  let bestStart = 0
  let bestCount = -1
  for (let start = 0; start < HOURS_PER_DAY; start += 1) {
    const count =
      hourCounts[start]!
      + hourCounts[(start + 1) % HOURS_PER_DAY]!
      + hourCounts[(start + 2) % HOURS_PER_DAY]!
    if (count > bestCount) {
      bestStart = start
      bestCount = count
    }
  }
  return {
    startHour: bestStart,
    endHour: (bestStart + PEAK_WINDOW_SPAN) % HOURS_PER_DAY,
    share: bestCount / totalRequests,
  }
}

function computeBusiestWeekday(
  weekdayCounts: readonly number[],
  totalRequests: number,
): AnnualReportPayload['habits']['busiestWeekday'] {
  if (totalRequests <= 0) return null
  let bestWeekday = 1
  let bestRequests = -1
  for (let wd = 1; wd <= 7; wd += 1) {
    const count = weekdayCounts[wd] ?? 0
    if (count > bestRequests) {
      bestWeekday = wd
      bestRequests = count
    }
  }
  return {
    weekday: bestWeekday,
    share: bestRequests / totalRequests,
    requests: bestRequests,
  }
}

function resolveRhythmTitle(params: {
  requests: number
  nightRequests: number
  earlyRequests: number
  weekendRequests: number
  workdayCoreRequests: number
  longestStreak: number
  activeDays: number
}): AnnualRhythmTitleId {
  const {
    requests,
    nightRequests,
    earlyRequests,
    weekendRequests,
    workdayCoreRequests,
    longestStreak,
    activeDays,
  } = params
  if (nightRequests / requests >= 0.30) return 'night-builder'
  if (earlyRequests / requests >= 0.25) return 'early-builder'
  if (weekendRequests / requests >= 0.40) return 'weekend-builder'
  if (longestStreak >= 21 || activeDays >= 180) return 'steady-streaker'
  if (workdayCoreRequests / requests >= 0.60) return 'workday-core'
  return 'all-day-builder'
}

function resolveComputeTitle(params: {
  requests: number
  excludedRequests: number
  cacheHitRate: number
  subagentShare: number
  hasPeakRules: boolean
  offPeakShare: number | null
  totalModels: number
  topModelShare: number
  avgInputSide: number
  compactionCount: number
  totalTokens: number
}): AnnualComputeTitleId {
  const {
    requests,
    excludedRequests,
    cacheHitRate,
    subagentShare,
    hasPeakRules,
    offPeakShare,
    totalModels,
    topModelShare,
    avgInputSide,
    compactionCount,
    totalTokens,
  } = params
  if (excludedRequests / requests >= 0.70) return 'flat-rate-pro'
  if (cacheHitRate >= 0.70 && requests >= 50) return 'high-cache'
  if (subagentShare >= 0.20) return 'multi-agent'
  if (hasPeakRules && (offPeakShare ?? 0) >= 0.60) return 'off-peak-pro'
  if (totalModels >= 6 && topModelShare < 0.60) return 'multi-model'
  if (avgInputSide >= 32_000 || compactionCount >= 30) return 'deep-context'
  if (topModelShare >= 0.75) return 'focused-stack'
  if (totalTokens >= 50_000_000) return 'high-volume'
  return 'lean-usage'
}

function computeAnnualTitle(params: {
  requests: number
  nightRequests: number
  earlyRequests: number
  weekendRequests: number
  workdayCoreRequests: number
  longestStreak: number
  activeDays: number
  excludedRequests: number
  cacheHitRate: number
  subagentShare: number
  hasPeakRules: boolean
  offPeakShare: number | null
  totalModels: number
  topModelShare: number
  avgInputSide: number
  compactionCount: number
  totalTokens: number
}): AnnualTitle {
  if (params.requests < 20) {
    return { gettingStarted: true }
  }
  return {
    gettingStarted: false,
    rhythmId: resolveRhythmTitle(params),
    computeId: resolveComputeTitle(params),
  }
}

function mostActiveDayOfSwarm(dayTokens: ReadonlyMap<string, number>): string {
  let bestDay = ''
  let bestTokens = -1
  for (const [day, tokens] of dayTokens) {
    if (tokens > bestTokens || (tokens === bestTokens && (bestDay === '' || day < bestDay))) {
      bestDay = day
      bestTokens = tokens
    }
  }
  return bestDay
}

/**
 * Compute the complete annual report payload for `input.year` from raw usage
 * records, session metadata, and pricing context.
 */
export function computeAnnualReport(input: ComputeAnnualReportInput): AnnualReportPayload {
  const { year, records, meta, pricing, currency, costState, excludedCostProviders, providerCostMultipliers } = input
  const now = input.now ?? new Date()
  const yearStr = String(year).padStart(4, '0')
  const from = `${yearStr}-01-01`
  const yearEnd = `${yearStr}-12-31`
  const isYtd = now.getFullYear() === year && !(now.getMonth() === 11 && now.getDate() === 31)
  const to = now.getFullYear() === year ? formatLocalDay(now) : yearEnd
  const usdExchangeRate = Number.isFinite(pricing.usdExchangeRate) && pricing.usdExchangeRate > 0
    ? pricing.usdExchangeRate
    : DEFAULT_USD_EXCHANGE_RATE

  const parentOf = buildLineageIndex(meta)

  const activeDaySet = new Set<string>()
  const dayMap = new Map<string, DayAccumulator>()
  const monthBuckets = Array.from({ length: 12 }, (_, idx) => ({
    month: idx + 1,
    tokens: 0,
    requests: 0,
  }))
  const hourCounts = new Array<number>(HOURS_PER_DAY).fill(0)
  const weekdayCounts = new Array<number>(8).fill(0)
  const modelMap = new Map<string, ModelAccumulator>()
  const swarmMap = new Map<string, SwarmAccumulator>()
  const projectMap = new Map<string, ProjectAccumulator>()
  const rateLimitByDay = new Map<string, number>()

  let totalInputTokens = 0
  let totalOutputTokens = 0
  let totalCacheReadTokens = 0
  let totalCacheWriteTokens = 0
  let totalTokens = 0
  let requests = 0
  let billedCost = 0
  let referenceCost = 0
  let billedCacheSaved = 0
  let refCacheSaved = 0
  let billedOffPeakSaved = 0
  let refOffPeakSaved = 0
  let peakRuledRequests = 0
  let offPeakRequests = 0
  let maxContextTokens = 0

  let latencyCount = 0
  let totalLatencyMs = 0
  let speedOutputTokens = 0
  let speedLatencyMs = 0
  let ttftSum = 0
  let ttftCount = 0

  let weekdayRequests = 0
  let weekendRequests = 0
  let nightRequests = 0
  let earlyRequests = 0
  let workdayCoreRequests = 0
  let excludedRequests = 0

  let firstRecord: AnnualReportPayload['overview']['firstRecord'] = null
  let latestActive: AnnualReportPayload['habits']['latestActive'] = null
  let latestActiveMinute = -1

  let subagentRequests = 0
  let compactionCount = 0
  let webSearchCount = 0
  let rateLimitTotal = 0

  for (const rec of records) {
    if (!Number.isFinite(rec.time)) continue
    const dt = new Date(rec.time)
    if (Number.isNaN(dt.getTime())) continue
    const day = formatLocalDay(dt)
    if (day < from || day > to) continue

    if (rec.kind === 'failure') {
      if (rec.failureCode === 'RATE_LIMIT') {
        rateLimitTotal += 1
        rateLimitByDay.set(day, (rateLimitByDay.get(day) ?? 0) + 1)
      }
      continue
    }
    if (rec.kind === 'web') {
      webSearchCount += 1
      continue
    }
    if (rec.kind === 'compaction') {
      compactionCount += 1
    }
    if (!isCompletedConversationOrCompaction(rec)) continue

    requests += 1
    activeDaySet.add(day)

    const inputTokens = rec.usage?.inputTokens ?? 0
    const outputTokens = rec.usage?.outputTokens ?? 0
    const cacheReadTokens = rec.usage?.cacheReadTokens ?? 0
    const cacheWriteTokens = rec.usage?.cacheWriteTokens ?? 0
    const recTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
    const contextSize = inputTokens + cacheReadTokens + cacheWriteTokens

    totalInputTokens += inputTokens
    totalOutputTokens += outputTokens
    totalCacheReadTokens += cacheReadTokens
    totalCacheWriteTokens += cacheWriteTokens
    totalTokens += recTokens
    if (contextSize > maxContextTokens) maxContextTokens = contextSize

    const rawModel = effectiveModelOf(rec)
    const model = rawModel === '' ? '' : canonicalName(rawModel, pricing.canonical)

    if (firstRecord === null || rec.time < firstRecord.timeMs) {
      firstRecord = { day, timeMs: rec.time, model }
    }

    const hour = dt.getHours()
    const minute = dt.getMinutes()
    const dow = dt.getDay()
    const isoWeekday = dow === 0 ? 7 : dow

    hourCounts[hour] = (hourCounts[hour] ?? 0) + 1
    weekdayCounts[isoWeekday] = (weekdayCounts[isoWeekday] ?? 0) + 1
    if (dow === 0 || dow === 6) {
      weekendRequests += 1
    } else {
      weekdayRequests += 1
      if (hour >= 9 && hour < 19) workdayCoreRequests += 1
    }
    if (hour >= 22 || hour < 5) nightRequests += 1
    if (hour >= 5 && hour < 10) earlyRequests += 1

    if (hour < 5) {
      const minuteOfDay = hour * 60 + minute
      if (
        latestActive === null
        || minuteOfDay > latestActiveMinute
        || (minuteOfDay === latestActiveMinute && rec.time > latestActive.timeMs)
      ) {
        latestActiveMinute = minuteOfDay
        latestActive = { day, hour, minute, timeMs: rec.time }
      }
    }

    const monthEntry = monthBuckets[dt.getMonth()]
    if (monthEntry !== undefined) {
      monthEntry.tokens += recTokens
      monthEntry.requests += 1
    }

    let dayAcc = dayMap.get(day)
    if (dayAcc === undefined) {
      dayAcc = {
        day,
        tokens: 0,
        requests: 0,
        billedCost: 0,
        refCost: 0,
        modelTokens: new Map(),
        latencyMsSum: 0,
        maxSingleLatencyMs: 0,
        latencyRequests: 0,
      }
      dayMap.set(day, dayAcc)
    }
    dayAcc.tokens += recTokens
    dayAcc.requests += 1
    if (model !== '') {
      dayAcc.modelTokens.set(model, (dayAcc.modelTokens.get(model) ?? 0) + recTokens)
    }

    if (typeof rec.latencyMs === 'number' && Number.isFinite(rec.latencyMs) && rec.latencyMs > 0) {
      latencyCount += 1
      totalLatencyMs += rec.latencyMs
      dayAcc.latencyMsSum += rec.latencyMs
      dayAcc.latencyRequests += 1
      if (rec.latencyMs > dayAcc.maxSingleLatencyMs) {
        dayAcc.maxSingleLatencyMs = rec.latencyMs
      }
      if (outputTokens > 0) {
        speedOutputTokens += outputTokens
        speedLatencyMs += rec.latencyMs
      }
    }
    if (
      typeof rec.firstTokenLatencyMs === 'number'
      && Number.isFinite(rec.firstTokenLatencyMs)
      && rec.firstTokenLatencyMs > 0
    ) {
      ttftSum += rec.firstTokenLatencyMs
      ttftCount += 1
    }

    const excluded = isProviderCostExcluded(rec.provider, excludedCostProviders)
    if (excluded) excludedRequests += 1
    const multiplier = resolveProviderCostMultiplier(rec.provider, excludedCostProviders, providerCostMultipliers)

    let recRefCost = 0
    let recBilledCost = 0
    if (pricing.available && rawModel !== '') {
      const rules = pricing.ratesForModel(rawModel, rec.provider)
      if (rules !== undefined) {
        const recTotals: UsageTotals = {
          requests: 1,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
        }
        const resolved = resolveRate(rules, rec.time, contextSize)
        recRefCost = costOf(recTotals, resolved.prices)
        recBilledCost = excluded ? 0 : recRefCost * multiplier

        if (
          cacheReadTokens > 0
          && resolved.prices.cacheReadPerMillion !== undefined
          && resolved.prices.inputPerMillion > resolved.prices.cacheReadPerMillion
        ) {
          const cacheSaved =
            (cacheReadTokens * (resolved.prices.inputPerMillion - resolved.prices.cacheReadPerMillion)) / 1_000_000
          refCacheSaved += cacheSaved
          if (!excluded) billedCacheSaved += cacheSaved * multiplier
        }

        const slots = resolveNodeSlots(rules, rec.time, contextSize)
        if (slots.length > 0) {
          peakRuledRequests += 1
          if (resolved.key.slot < 0) {
            offPeakRequests += 1
            const peakCost = maxPeakSlotCost(recTotals, slots)
            const offPeakSaved = Math.max(0, peakCost - recRefCost)
            refOffPeakSaved += offPeakSaved
            if (!excluded) billedOffPeakSaved += offPeakSaved * multiplier
          }
        }
      }
    }

    referenceCost += recRefCost
    billedCost += recBilledCost
    dayAcc.refCost += recRefCost
    dayAcc.billedCost += recBilledCost

    if (model !== '') {
      let modelAcc = modelMap.get(model)
      if (modelAcc === undefined) {
        modelAcc = { model, tokens: 0, requests: 0, billedCost: 0, refCost: 0 }
        modelMap.set(model, modelAcc)
      }
      modelAcc.tokens += recTokens
      modelAcc.requests += 1
      modelAcc.billedCost += recBilledCost
      modelAcc.refCost += recRefCost
    }

    if (rec.sessionId !== '') {
      const rootSessionId = lineageRootOf(parentOf, rec.sessionId)
      let swarmAcc = swarmMap.get(rootSessionId)
      if (swarmAcc === undefined) {
        swarmAcc = {
          rootSessionId,
          tokens: 0,
          subagents: new Set(),
          dayTokens: new Map(),
        }
        swarmMap.set(rootSessionId, swarmAcc)
      }
      swarmAcc.tokens += recTokens
      swarmAcc.dayTokens.set(day, (swarmAcc.dayTokens.get(day) ?? 0) + recTokens)

      if (meta.get(rec.sessionId)?.origin === 'subagent' && rootSessionId !== rec.sessionId) {
        subagentRequests += 1
        swarmAcc.subagents.add(rec.sessionId)
      }

      const projectName = sessionProjectName(rec.sessionId, parentOf, meta)
      if (projectName !== '') {
        let projAcc = projectMap.get(projectName)
        if (projAcc === undefined) {
          projAcc = { name: projectName, tokens: 0, requests: 0 }
          projectMap.set(projectName, projAcc)
        }
        projAcc.tokens += recTokens
        projAcc.requests += 1
      }
    }
  }

  const hasData = requests > 0
  const isSubscriptionOnly = billedCost <= SUBSCRIPTION_EPS && referenceCost > 0
  const activeDays = activeDaySet.size
  const longestStreak = computeLongestStreak(activeDaySet)

  let busiestMonth: AnnualReportPayload['overview']['busiestMonth'] = null
  for (const entry of monthBuckets) {
    if (entry.requests <= 0) continue
    if (
      busiestMonth === null
      || entry.tokens > busiestMonth.tokens
      || (entry.tokens === busiestMonth.tokens && entry.requests > busiestMonth.requests)
    ) {
      busiestMonth = { month: entry.month, tokens: entry.tokens, requests: entry.requests }
    }
  }

  const heatmap = buildHeatmap(year, dayMap, isSubscriptionOnly)

  const hasLatency = latencyCount > 0
  const avgOutputTokPerSec = speedLatencyMs > 0 ? speedOutputTokens / (speedLatencyMs / 1000) : null
  const avgTtftMs = ttftCount > 0 ? ttftSum / ttftCount : null

  let peakDurationDay: AnnualDurationPeakDay | null = null
  for (const dayAcc of dayMap.values()) {
    if (dayAcc.latencyRequests <= 0) continue
    if (
      peakDurationDay === null
      || dayAcc.latencyMsSum > peakDurationDay.totalMs
      || (dayAcc.latencyMsSum === peakDurationDay.totalMs && dayAcc.maxSingleLatencyMs > peakDurationDay.maxSingleMs)
      || (
        dayAcc.latencyMsSum === peakDurationDay.totalMs
        && dayAcc.maxSingleLatencyMs === peakDurationDay.maxSingleMs
        && dayAcc.day < peakDurationDay.day
      )
    ) {
      peakDurationDay = {
        day: dayAcc.day,
        totalMs: dayAcc.latencyMsSum,
        maxSingleMs: dayAcc.maxSingleLatencyMs,
        requests: dayAcc.latencyRequests,
      }
    }
  }

  const peakWindow = computePeakWindow(hourCounts, requests)
  const busiestWeekday = computeBusiestWeekday(weekdayCounts, requests)
  const weekdayShare = requests > 0 ? weekdayRequests / requests : 0

  const sortedModels = [...modelMap.values()].sort(
    (a, b) => b.tokens - a.tokens || b.requests - a.requests || a.model.localeCompare(b.model),
  )
  const totalModels = sortedModels.length
  const topModels: AnnualModelShare[] = sortedModels.slice(0, TOP_MODEL_LIMIT).map(entry => ({
    model: entry.model,
    tokens: entry.tokens,
    requests: entry.requests,
    share: totalTokens > 0 ? entry.tokens / totalTokens : 0,
    cost: isSubscriptionOnly ? entry.refCost : entry.billedCost,
  }))

  let bestUsageDayAcc: DayAccumulator | null = null
  let bestSpendDayAcc: DayAccumulator | null = null
  let bestSpendValue = 0

  for (const dayAcc of dayMap.values()) {
    if (
      dayAcc.tokens > 0
      && (
        bestUsageDayAcc === null
        || dayAcc.tokens > bestUsageDayAcc.tokens
        || (dayAcc.tokens === bestUsageDayAcc.tokens && dayAcc.day < bestUsageDayAcc.day)
      )
    ) {
      bestUsageDayAcc = dayAcc
    }

    const dayCost = isSubscriptionOnly ? dayAcc.refCost : dayAcc.billedCost
    if (
      dayCost > 0
      && (
        bestSpendDayAcc === null
        || dayCost > bestSpendValue
        || (dayCost === bestSpendValue && dayAcc.tokens > bestSpendDayAcc.tokens)
        || (dayCost === bestSpendValue && dayAcc.tokens === bestSpendDayAcc.tokens && dayAcc.day < bestSpendDayAcc.day)
      )
    ) {
      bestSpendDayAcc = dayAcc
      bestSpendValue = dayCost
    }
  }

  const sameAsOtherPeak =
    bestUsageDayAcc !== null && bestSpendDayAcc !== null && bestUsageDayAcc.day === bestSpendDayAcc.day

  const peakUsageDay: AnnualPeakDay | null = bestUsageDayAcc === null
    ? null
    : {
        day: bestUsageDayAcc.day,
        tokens: bestUsageDayAcc.tokens,
        requests: bestUsageDayAcc.requests,
        cost: isSubscriptionOnly ? bestUsageDayAcc.refCost : bestUsageDayAcc.billedCost,
        topModel: topModelOfDay(bestUsageDayAcc.modelTokens),
        sameAsOtherPeak,
      }

  const peakSpendDay: AnnualPeakDay | null = bestSpendDayAcc === null
    ? null
    : {
        day: bestSpendDayAcc.day,
        tokens: bestSpendDayAcc.tokens,
        requests: bestSpendDayAcc.requests,
        cost: bestSpendValue,
        topModel: topModelOfDay(bestSpendDayAcc.modelTokens),
        sameAsOtherPeak,
      }

  const inputSide = totalInputTokens + totalCacheReadTokens + totalCacheWriteTokens
  const cacheHitRate = inputSide > 0 ? totalCacheReadTokens / inputSide : 0
  const cacheSavedCost = isSubscriptionOnly ? refCacheSaved : billedCacheSaved
  const hasPeakRules = peakRuledRequests > 0
  const offPeakShare = hasPeakRules ? offPeakRequests / peakRuledRequests : null
  const offPeakSavedCost = isSubscriptionOnly ? refOffPeakSaved : billedOffPeakSaved

  let bestSwarm: SwarmAccumulator | null = null
  for (const swarmAcc of swarmMap.values()) {
    if (swarmAcc.subagents.size < 1) continue
    if (
      bestSwarm === null
      || swarmAcc.subagents.size > bestSwarm.subagents.size
      || (swarmAcc.subagents.size === bestSwarm.subagents.size && swarmAcc.tokens > bestSwarm.tokens)
      || (
        swarmAcc.subagents.size === bestSwarm.subagents.size
        && swarmAcc.tokens === bestSwarm.tokens
        && swarmAcc.rootSessionId < bestSwarm.rootSessionId
      )
    ) {
      bestSwarm = swarmAcc
    }
  }

  const peakSwarmSession: AnnualSwarmSession | null = bestSwarm === null
    ? null
    : {
        rootSessionId: bestSwarm.rootSessionId,
        day: mostActiveDayOfSwarm(bestSwarm.dayTokens),
        subagentCount: bestSwarm.subagents.size,
        tokens: bestSwarm.tokens,
        project: sessionProjectName(bestSwarm.rootSessionId, parentOf, meta),
      }

  const subagentShare = requests > 0 ? subagentRequests / requests : 0

  let peakRateLimitDay: AnnualRateLimitPeakDay | null = null
  for (const [day, count] of rateLimitByDay) {
    if (count <= 0) continue
    if (
      peakRateLimitDay === null
      || count > peakRateLimitDay.count
      || (count === peakRateLimitDay.count && day < peakRateLimitDay.day)
    ) {
      peakRateLimitDay = { day, count }
    }
  }

  const sortedProjects = [...projectMap.values()].sort(
    (a, b) => b.tokens - a.tokens || b.requests - a.requests || a.name.localeCompare(b.name),
  )
  const totalProjects = sortedProjects.length
  const topProjectEntry = sortedProjects[0]
  const topProject: AnnualTopProject | null = topProjectEntry === undefined
    ? null
    : {
        name: topProjectEntry.name,
        tokens: topProjectEntry.tokens,
        requests: topProjectEntry.requests,
        share: totalTokens > 0 ? topProjectEntry.tokens / totalTokens : 0,
      }

  const title = computeAnnualTitle({
    requests,
    nightRequests,
    earlyRequests,
    weekendRequests,
    workdayCoreRequests,
    longestStreak,
    activeDays,
    excludedRequests,
    cacheHitRate,
    subagentShare,
    hasPeakRules,
    offPeakShare,
    totalModels,
    topModelShare: topModels[0]?.share ?? 0,
    avgInputSide: requests > 0 ? inputSide / requests : 0,
    compactionCount,
    totalTokens,
  })

  const payload: AnnualReportPayload = {
    year,
    from,
    to,
    isYtd,
    generatedAt: now.getTime(),
    currency,
    usdExchangeRate,
    costState,
    hasData,
    privacy: { anonProject: false, hideCost: false },
    title,
    overview: {
      totalTokens,
      requests,
      billedCost,
      referenceCost,
      isSubscriptionOnly,
      activeDays,
      longestStreak,
      firstRecord,
      busiestMonth,
      heatmap,
    },
    habits: {
      hasLatency,
      totalLatencyMs,
      avgOutputTokPerSec,
      avgTtftMs,
      peakDurationDay,
      peakWindow,
      busiestWeekday,
      weekdayShare,
      latestActive,
      topModels,
      totalModels,
    },
    spend: {
      peakSpendDay,
      peakSpendIsReference: isSubscriptionOnly,
      cacheHitRate,
      cacheSavedCost,
      hasPeakRules,
      offPeakShare,
      offPeakSavedCost,
      buckets: {
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        cacheReadTokens: totalCacheReadTokens,
        cacheWriteTokens: totalCacheWriteTokens,
      },
      maxContextTokens,
    },
    workflow: {
      peakUsageDay,
      peakSwarmSession,
      subagentRequests,
      subagentShare,
      compactionCount,
      webSearchCount,
      rateLimitTotal,
      peakRateLimitDay,
      topProject,
      totalProjects,
    },
  }

  if (input.privacy !== undefined) {
    return applyAnnualReportPrivacy(payload, {
      anonProject: Boolean(input.privacy.anonProject),
      hideCost: Boolean(input.privacy.hideCost),
    })
  }
  return payload
}
