/**
 * Pricing vocabulary and store of the token-usage plugin: the per-model
 * price rules (¥ per million tokens) backing the cost figures of the stats
 * page. The single source is the cloud feed mirrored on every dsh startup
 * into `<data dir>/pricing.ccsa.json` (the same model-price-table source
 * cc-switch-analyzer pulls); an absent or malformed mirror reports costs
 * unavailable while usage remains readable. Pricing
 * data used to layer a hand-edited `pricing.json` on top, but that path was
 * removed (see docs/decisions/implemented/2026-09-05-abolish-manual-pricing-json.md):
 * no UI entry point, wholesale-replace semantics silently drop time rules
 * and tiers, and corrections belong upstream in the model-price-table feed.
 *
 * Every record is priced individually through the analyzer's rule chain —
 * time-rule container first, then context tier, then peak slot (a slot may be
 * restricted to ISO weekdays via `daysOfWeek`, matched on the request's local
 * day) — and the aggregation keeps rows per (day, model, rate identity), so
 * a pricing-context change rebuilds stored identities from raw history.
 * Context size is approximated by the request's input-side tokens (input +
 * cacheRead + cacheWrite): the log does not carry the raw context size.
 *
 * @module token-usage/pricing
 */

import { access, link, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { createModelResolver, modelKey, validateModelIdentities } from './model-resolution.ts'
import { AssociationError, associationWritesPaused, pricingDirectoryEpoch, readAssociations, withPricingDirectoryRead, withPricingDirectoryWrite, type AssociationSnapshot } from './pricing-associations.ts'
import { readCustomPricing, type CustomPricingSnapshot } from './custom-pricing.ts'
import { consoleLogger, type LoggerLike } from './log.ts'
import {
  applyPeakRuleToModelRates,
  normalizePeakRulesConfig,
  peakRulesFingerprintInput,
  resolvePeakRuleFor,
} from './peak-rules.ts'
import { DEFAULT_USD_EXCHANGE_RATE, matchingDailySlot, SLOT_TZ_OFFSET_HOURS } from './wire.ts'
export { DEFAULT_USD_EXCHANGE_RATE } from './wire.ts'
import type {
  BucketCosts,
  ContextTier,
  CustomModelPrice,
  CustomModelPriceStatus,
  DailySlot,
  ModelPricing,
  ModelRates,
  ModelResolution,
  PeakRuleOverride,
  PricingOverviewModel,
  PricingTable,
  PricingUnavailableReason,
  PricingAssociationStatus,
  PricingSyncResult,
  ProviderModelRates,
  ProviderPricingKind,
  ProviderPricingMeta,
  RateKey,
  TimeRule,
  UsageTotals,
} from './wire.ts'

export type { BucketCosts } from './wire.ts'

/** The cloud-feed mirror written on every startup. */
export const PRICING_CCSA_FILE = 'pricing.ccsa.json'

/**
 * The default domestic (China) cloud pricing feed: the model-price-table
 * repository the analyzer also pulls from (¥ per million tokens, currency
 * RMB). Overridden through the `pricingUrlDomestic` config key.
 */
export const DEFAULT_PRICING_URL_DOMESTIC = 'https://gitee.com/oyw125/model-price-table/raw/master/model_pricing.json'

/**
 * The default overseas cloud pricing feed: the same model-price-table,
 * mirrored to GitHub because the gitee CDN is slow or unreliable outside
 * mainland China. Overridden through the `pricingUrlOverseas` config key.
 */
export const DEFAULT_PRICING_URL_OVERSEAS = 'https://raw.githubusercontent.com/LaoYueHanNi/model-price-table/master/model_pricing.json'

/** Backward-compatible alias: the domestic (gitee) default feed. */
export const DEFAULT_PRICING_URL = DEFAULT_PRICING_URL_DOMESTIC

/** Per-mirror HTTP timeout for cloud pricing fetches (Gitee redirects through CDN/WAF). */
export const PRICING_SYNC_TIMEOUT_MS = 10_000

/** Bundled offline seed mirror packaged alongside the plugin (same upstream RMB schema). */
export const BUNDLED_PRICING_URL = new URL('../assets/pricing.default.json', import.meta.url)

/** Which cloud mirror the pricing sync prefers when no explicit URL is set. */
export type PricingRegion = 'domestic' | 'overseas'

/** The URL inputs of the pricing sync: an explicit single feed, or the
 * per-region mirrors plus the chosen region. */
export interface PricingSourceInput {
  /** Explicit single feed URL; wins over every region/mirror setting. */
  pricingUrl?: string
  /** Domestic mirror override; defaults to the gitee feed. */
  pricingUrlDomestic?: string
  /** Overseas mirror override; defaults to the github feed. */
  pricingUrlOverseas?: string
  /** Which mirror to pull when `pricingUrl` is unset; defaults to `domestic`. */
  pricingRegion?: PricingRegion
}

/**
 * Resolve the feed URL to fetch: an explicit `pricingUrl` wins outright;
 * otherwise `pricingRegion` picks the domestic (default) or overseas mirror,
 * each overridable through its own key. Deliberately no IP sniffing — the
 * deployer sets the region once in the profile config, so the choice is
 * predictable and never depends on a third-party geo lookup.
 */
export function resolvePricingUrl(input: PricingSourceInput = {}): string {
  if (input.pricingUrl !== undefined) return input.pricingUrl
  if (input.pricingRegion === 'overseas') {
    return input.pricingUrlOverseas ?? DEFAULT_PRICING_URL_OVERSEAS
  }
  return input.pricingUrlDomestic ?? DEFAULT_PRICING_URL_DOMESTIC
}

/**
 * Resolve the ordered list of feed URLs to try during one sync:
 * - An explicit `pricingUrl` stays single-source (no unexpected fallback).
 * - Otherwise the preferred region mirror goes first, and the alternate region
 *   mirror follows as an automatic fallback when distinct.
 */
export function resolvePricingUrls(input: PricingSourceInput = {}): string[] {
  if (input.pricingUrl !== undefined) return [input.pricingUrl]
  const domestic = input.pricingUrlDomestic ?? DEFAULT_PRICING_URL_DOMESTIC
  const overseas = input.pricingUrlOverseas ?? DEFAULT_PRICING_URL_OVERSEAS
  const ordered = input.pricingRegion === 'overseas' ? [overseas, domestic] : [domestic, overseas]
  return ordered[0] === ordered[1] ? [ordered[0]!] : ordered
}

/** True when no custom feed URL overrides are configured (official upstream mirrors only). */
export function usesDefaultPricingSource(input: PricingSourceInput = {}): boolean {
  return input.pricingUrl === undefined
    && input.pricingUrlDomestic === undefined
    && input.pricingUrlOverseas === undefined
}

/** A positive (or zero) finite number; rates may be 0 but never negative. */
function isRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

// ---------------------------------------------------------------------------
// Cloud feed shapes (raw, as served by the model-price-table repository)
// ---------------------------------------------------------------------------

/** One raw rate node of the cloud feed. */
interface CloudRates {
  inputCostPerMillion: number
  outputCostPerMillion: number
  cacheReadCostPerMillion?: number
  cacheCreationCostPerMillion?: number
  dailySlots?: CloudSlot[]
}

/** One raw context tier of the cloud feed. */
interface CloudTier extends CloudRates {
  threshold: number
}

/** One raw time rule of the cloud feed. */
interface CloudTimeRule extends CloudRates {
  label?: string
  startTime: number
  endTime: number
  contextTiers?: CloudTier[]
}

/** One raw holiday/exception calendar of the cloud feed. */
export interface CloudCalendar {
  label?: string
  timeZone?: string
  offDays?: string[]
  workDays?: string[]
}

/** One raw peak slot of the cloud feed. */
interface CloudSlot {
  label?: string
  windows: Array<{ startMinute: number; endMinute: number }>
  /** ISO weekdays 1..7 the slot applies to; absent = every day. */
  daysOfWeek?: number[]
  /** Optional key in top-level `calendars` overriding `daysOfWeek`. */
  calendar?: string
  inputCostPerMillion: number
  outputCostPerMillion: number
  cacheReadCostPerMillion?: number
  cacheCreationCostPerMillion?: number
}

/** One raw provider metadata entry in the top-level `providers` registry. */
export interface CloudProviderMeta {
  label: string
  kind?: ProviderPricingKind
  aliases?: string[]
  url?: string
}

/** One raw per-provider pricing override inside a model row. */
export interface CloudProviderPricing extends CloudRates {
  providerId: string
  contextTiers?: CloudTier[]
  timeRules?: CloudTimeRule[]
}

/** One raw model row of the cloud feed. */
export interface CloudPricingModel extends CloudRates {
  modelId: string
  /** Upstream family grouping (the feed's authoritative classification);
   * absent when the feed row carries none or a non-string value. */
  family?: string
  contextTiers?: CloudTier[]
  timeRules?: CloudTimeRule[]
  aliasPatterns?: string[]
  providerOnly?: boolean
  providers?: CloudProviderPricing[]
}

/** The cloud feed envelope. */
export interface CloudPricingData {
  version: number
  updatedAt: number
  currency: string
  /** RMB per USD for display conversion; absent when the feed omits it or
   * the value is not a positive finite number. */
  usdExchangeRate?: number
  /** Optional named holiday/exception calendars referenced by `dailySlots[].calendar`. */
  calendars?: Record<string, CloudCalendar>
  /** Optional canonical provider/channel/subscription registry. */
  providers?: Record<string, CloudProviderMeta>
  models: CloudPricingModel[]
}

/** A usable exchange rate: finite and strictly positive (0 would divide by zero). */
function isExchangeRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

const CALENDAR_KEY_RE = /^[a-z0-9-]+$/
const PROVIDER_KEY_RE = /^[a-z0-9][a-z0-9-]*$/
const PROVIDER_KINDS = new Set<ProviderPricingKind>(['official', 'gateway', 'host', 'subscription'])
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/

/** True when `value` is a real Gregorian `YYYY-MM-DD` calendar date string. */
function isValidDateKey(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_KEY_RE.test(value)) return false
  const [y, m, d] = value.split('-').map(Number)
  if (y === undefined || m === undefined || d === undefined) return false
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d
}

/** Validate an optional date-key array: unique real dates, returned sorted for stable fingerprinting. */
function coerceCalendarDateList(value: unknown): string[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value)) return null
  const seen = new Set<string>()
  for (const item of value) {
    if (!isValidDateKey(item) || seen.has(item)) return null
    seen.add(item)
  }
  return [...seen].sort()
}

/** Validate top-level `calendars`: valid keys, valid disjoint date lists. Returns null on any violation. */
function coerceCalendars(value: unknown): Record<string, CloudCalendar> | null {
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const out: Record<string, CloudCalendar> = {}
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!CALENDAR_KEY_RE.test(id)) return null
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
    const entry = raw as Record<string, unknown>
    if (entry.label !== undefined && (typeof entry.label !== 'string' || entry.label === '')) return null
    if (entry.timeZone !== undefined && (typeof entry.timeZone !== 'string' || entry.timeZone === '')) return null
    const offDays = coerceCalendarDateList(entry.offDays)
    const workDays = coerceCalendarDateList(entry.workDays)
    if (offDays === null || workDays === null) return null
    const offSet = new Set(offDays)
    for (const day of workDays) {
      if (offSet.has(day)) return null
    }
    out[id] = {
      ...(typeof entry.label === 'string' ? { label: entry.label } : {}),
      ...(typeof entry.timeZone === 'string' ? { timeZone: entry.timeZone } : {}),
      ...(offDays.length > 0 ? { offDays } : {}),
      ...(workDays.length > 0 ? { workDays } : {}),
    }
  }
  return out
}

/** Validate top-level `providers`: valid keys, labels, optional kind/url, globally unique aliases. */
function coerceProviders(value: unknown): Record<string, CloudProviderMeta> | null {
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const out: Record<string, CloudProviderMeta> = {}
  const owners = new Map<string, string>()
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!PROVIDER_KEY_RE.test(id)) return null
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
    const entry = raw as Record<string, unknown>
    if (typeof entry.label !== 'string' || entry.label === '') return null
    if (entry.kind !== undefined && (typeof entry.kind !== 'string' || !PROVIDER_KINDS.has(entry.kind as ProviderPricingKind))) return null
    if (entry.url !== undefined && (typeof entry.url !== 'string' || !entry.url.startsWith('https://'))) return null
    const foldedId = modelKey(id)
    if (owners.has(foldedId)) return null
    owners.set(foldedId, id)
    let aliases: string[] | undefined
    if (entry.aliases !== undefined) {
      if (!Array.isArray(entry.aliases)) return null
      aliases = []
      for (const alias of entry.aliases as unknown[]) {
        if (typeof alias !== 'string' || alias === '' || /[\/\s]/.test(alias)) return null
        const foldedAlias = modelKey(alias)
        if (owners.has(foldedAlias)) return null
        owners.set(foldedAlias, id)
        aliases.push(alias)
      }
    }
    out[id] = {
      label: entry.label,
      ...(typeof entry.kind === 'string' ? { kind: entry.kind as ProviderPricingKind } : {}),
      ...(aliases !== undefined && aliases.length > 0 ? { aliases } : {}),
      ...(typeof entry.url === 'string' ? { url: entry.url } : {}),
    }
  }
  return out
}

/** Verify every `dailySlots[].calendar` reference under one raw model/rule/tier node resolves in `calendars`. */
function validateNodeCalendarRefs(raw: unknown, calendars: Readonly<Record<string, CloudCalendar>>): boolean {
  if (typeof raw !== 'object' || raw === null) return true
  const node = raw as Record<string, unknown>
  if (Array.isArray(node.dailySlots)) {
    for (const slot of node.dailySlots as unknown[]) {
      if (typeof slot !== 'object' || slot === null) continue
      const cal = (slot as Record<string, unknown>).calendar
      if (cal !== undefined && (typeof cal !== 'string' || !Object.hasOwn(calendars, cal))) return false
    }
  }
  if (Array.isArray(node.contextTiers)) {
    for (const tier of node.contextTiers as unknown[]) {
      if (!validateNodeCalendarRefs(tier, calendars)) return false
    }
  }
  if (Array.isArray(node.timeRules)) {
    for (const rule of node.timeRules as unknown[]) {
      if (!validateNodeCalendarRefs(rule, calendars)) return false
    }
  }
  return true
}

function coerceRates(value: unknown): CloudRates | null {
  if (typeof value !== 'object' || value === null) return null
  const node = value as Record<string, unknown>
  if (!isRate(node.inputCostPerMillion) || !isRate(node.outputCostPerMillion)) return null
  return {
    inputCostPerMillion: node.inputCostPerMillion,
    outputCostPerMillion: node.outputCostPerMillion,
    ...(isRate(node.cacheReadCostPerMillion) ? { cacheReadCostPerMillion: node.cacheReadCostPerMillion } : {}),
    ...(isRate(node.cacheCreationCostPerMillion) ? { cacheCreationCostPerMillion: node.cacheCreationCostPerMillion } : {}),
    ...(Array.isArray(node.dailySlots)
      ? { dailySlots: (node.dailySlots as unknown[]).map(coerceSlot).filter((slot): slot is CloudSlot => slot !== null) }
      : {}),
  }
}

function coerceTier(value: unknown): CloudTier | null {
  if (typeof value !== 'object' || value === null) return null
  const tier = value as Record<string, unknown>
  if (!isRate(tier.threshold)) return null
  const rates = coerceRates(value)
  return rates === null ? null : { ...rates, threshold: tier.threshold }
}

function coerceSlot(value: unknown): CloudSlot | null {
  if (typeof value !== 'object' || value === null) return null
  const slot = value as Record<string, unknown>
  if (!Array.isArray(slot.windows)) return null
  const windows: Array<{ startMinute: number; endMinute: number }> = []
  for (const window of slot.windows) {
    if (typeof window !== 'object' || window === null) continue
    const w = window as Record<string, unknown>
    if (isRate(w.startMinute) && isRate(w.endMinute)) windows.push({ startMinute: w.startMinute, endMinute: w.endMinute })
  }
  if (windows.length === 0) return null
  const rates = coerceRates(value)
  if (rates === null) return null
  // ISO weekdays 1..7 only; anything else degrades to "every day" (omit),
  // never to a slot that matches nothing.
  const days = Array.isArray(slot.daysOfWeek)
    ? [...new Set(slot.daysOfWeek.filter((day): day is number => typeof day === 'number' && Number.isInteger(day) && day >= 1 && day <= 7))]
    : []
  return {
    windows,
    inputCostPerMillion: rates.inputCostPerMillion,
    outputCostPerMillion: rates.outputCostPerMillion,
    ...(rates.cacheReadCostPerMillion !== undefined ? { cacheReadCostPerMillion: rates.cacheReadCostPerMillion } : {}),
    ...(rates.cacheCreationCostPerMillion !== undefined ? { cacheCreationCostPerMillion: rates.cacheCreationCostPerMillion } : {}),
    ...(days.length > 0 ? { daysOfWeek: days } : {}),
    ...(typeof slot.calendar === 'string' && slot.calendar !== '' ? { calendar: slot.calendar } : {}),
    ...(typeof slot.label === 'string' ? { label: slot.label } : {}),
  }
}

function coerceTimeRule(value: unknown): CloudTimeRule | null {
  if (typeof value !== 'object' || value === null) return null
  const rule = value as Record<string, unknown>
  if (!isRate(rule.startTime) || !isRate(rule.endTime)) return null
  // (0, 0) is reserved as the no-time-rule sentinel in persisted RateKey rows;
  // also drop inverted windows that can never match any timestamp.
  if (rule.endTime <= 0 || rule.startTime > rule.endTime) return null
  const rates = coerceRates(value)
  if (rates === null) return null
  const tiers = Array.isArray(rule.contextTiers)
    ? (rule.contextTiers as unknown[]).map(coerceTier).filter((tier): tier is CloudTier => tier !== null)
    : []
  return {
    ...rates,
    startTime: rule.startTime,
    endTime: rule.endTime,
    ...(typeof rule.label === 'string' ? { label: rule.label } : {}),
    ...(tiers.length > 0 ? { contextTiers: tiers } : {}),
  }
}

/**
 * Coerce an unknown value into the cloud feed shape, dropping invalid model
 * rows. A wrong envelope (non-array models, non-object) reads as null, and
 * so does a non-RMB `currency` — this plugin bills in ¥ only.
 * @param value - the parsed `pricing.ccsa.json` content.
 * @returns the feed, or null when the value is not a usable RMB feed.
 */
export function coerceCloudPricing(value: unknown): CloudPricingData | null {
  if (typeof value !== 'object' || value === null) return null
  const feed = value as Record<string, unknown>
  if (!Array.isArray(feed.models)) return null
  if (typeof feed.currency !== 'string' || feed.currency !== 'RMB') return null
  const calendars = coerceCalendars(feed.calendars)
  if (calendars === null) return null
  const providers = coerceProviders(feed.providers)
  if (providers === null) return null
  const models: CloudPricingModel[] = []
  const identities: CanonicalModelRef[] = []
  for (const raw of feed.models as unknown[]) {
    if (typeof raw !== 'object' || raw === null) continue
    if (!validateNodeCalendarRefs(raw, calendars)) return null
    const row = raw as Record<string, unknown>
    // Upstream retains deprecated aliases; only aliasPatterns owns alias identity here.
    if (row.aliasPatterns !== undefined && (!Array.isArray(row.aliasPatterns)
      || !row.aliasPatterns.every(pattern => typeof pattern === 'string' && pattern !== ''))) return null
    if (row.providerOnly !== undefined && typeof row.providerOnly !== 'boolean') return null
    let modelProviders: CloudProviderPricing[] | undefined
    if (row.providers !== undefined) {
      if (!Array.isArray(row.providers)) return null
      const seenProviders = new Set<string>()
      modelProviders = []
      for (const rawProvider of row.providers as unknown[]) {
        if (typeof rawProvider !== 'object' || rawProvider === null || Array.isArray(rawProvider)) return null
        if (!validateNodeCalendarRefs(rawProvider, calendars)) return null
        const pRow = rawProvider as Record<string, unknown>
        if (typeof pRow.providerId !== 'string' || !Object.hasOwn(providers, pRow.providerId)) return null
        if (seenProviders.has(pRow.providerId)) return null
        seenProviders.add(pRow.providerId)
        const pRates = coerceRates(rawProvider)
        if (pRates === null) return null
        modelProviders.push({
          ...pRates,
          providerId: pRow.providerId,
          ...(Array.isArray(pRow.contextTiers)
            ? {
              contextTiers: (pRow.contextTiers as unknown[]).map(coerceTier)
                .filter((tier): tier is CloudTier => tier !== null),
            }
            : {}),
          ...(Array.isArray(pRow.timeRules)
            ? {
              timeRules: (pRow.timeRules as unknown[]).map(coerceTimeRule)
                .filter((rule): rule is CloudTimeRule => rule !== null),
            }
            : {}),
        })
      }
    }
    if (typeof row.modelId === 'string' && row.modelId !== '') {
      identities.push({ modelId: row.modelId, ...(Array.isArray(row.aliasPatterns) ? { aliasPatterns: row.aliasPatterns as string[] } : {}) })
    } else if (row.aliasPatterns !== undefined) return null
    const rates = coerceRates(raw)
    if (rates === null || typeof row.modelId !== 'string' || row.modelId === '') continue
    const contextTiers = Array.isArray(row.contextTiers)
      ? (row.contextTiers as unknown[]).map(coerceTier).filter((tier): tier is CloudTier => tier !== null)
      : undefined
    const timeRules = Array.isArray(row.timeRules)
      ? (row.timeRules as unknown[]).map(coerceTimeRule).filter((rule): rule is CloudTimeRule => rule !== null)
      : undefined
    if (row.providerOnly === true) {
      if (modelProviders === undefined || modelProviders.length === 0) return null
      if (rates.inputCostPerMillion !== 0 || rates.outputCostPerMillion !== 0
        || (rates.cacheReadCostPerMillion ?? 0) !== 0 || (rates.cacheCreationCostPerMillion ?? 0) !== 0) return null
      if ((rates.dailySlots?.length ?? 0) > 0 || (contextTiers?.length ?? 0) > 0 || (timeRules?.length ?? 0) > 0) return null
    }
    models.push({
      ...rates,
      modelId: row.modelId,
      ...(typeof row.family === 'string' && row.family !== '' ? { family: row.family } : {}),
      ...(contextTiers !== undefined ? { contextTiers } : {}),
      ...(timeRules !== undefined ? { timeRules } : {}),
      ...(Array.isArray(row.aliasPatterns) ? { aliasPatterns: row.aliasPatterns as string[] } : {}),
      ...(row.providerOnly === true ? { providerOnly: true } : {}),
      ...(modelProviders !== undefined && modelProviders.length > 0 ? { providers: modelProviders } : {}),
    })
  }
  try { validateModelIdentities(identities) } catch { return null }
  return {
    version: typeof feed.version === 'number' ? feed.version : 0,
    updatedAt: typeof feed.updatedAt === 'number' ? feed.updatedAt : 0,
    currency: feed.currency,
    ...(isExchangeRate(feed.usdExchangeRate) ? { usdExchangeRate: feed.usdExchangeRate } : {}),
    ...(Object.keys(calendars).length > 0 ? { calendars } : {}),
    ...(Object.keys(providers).length > 0 ? { providers } : {}),
    models,
  }
}

// ---------------------------------------------------------------------------
// Cloud feed → ModelRates
// ---------------------------------------------------------------------------

/** Map one raw rate node onto the wire's per-million prices. */
function toPricing(rates: CloudRates): ModelPricing {
  return {
    inputPerMillion: rates.inputCostPerMillion,
    outputPerMillion: rates.outputCostPerMillion,
    ...(rates.cacheReadCostPerMillion !== undefined ? { cacheReadPerMillion: rates.cacheReadCostPerMillion } : {}),
    ...(rates.cacheCreationCostPerMillion !== undefined ? { cacheWritePerMillion: rates.cacheCreationCostPerMillion } : {}),
  }
}

function toSlots(
  slots: CloudSlot[] | undefined,
  calendars?: Readonly<Record<string, CloudCalendar>>,
): DailySlot[] {
  return slots?.map(slot => {
    const cal = slot.calendar !== undefined ? calendars?.[slot.calendar] : undefined
    return {
      windows: slot.windows,
      ...(slot.daysOfWeek !== undefined ? { daysOfWeek: slot.daysOfWeek } : {}),
      ...(slot.calendar !== undefined ? { calendar: slot.calendar } : {}),
      ...(cal?.offDays !== undefined && cal.offDays.length > 0 ? { offDays: [...cal.offDays] } : {}),
      ...(cal?.workDays !== undefined && cal.workDays.length > 0 ? { workDays: [...cal.workDays] } : {}),
      rates: toPricing(slot),
      ...(slot.label !== undefined ? { label: slot.label } : {}),
    }
  }) ?? []
}

function toTiers(
  tiers: CloudTier[] | undefined,
  calendars?: Readonly<Record<string, CloudCalendar>>,
): ContextTier[] {
  return tiers?.map(tier => ({
    threshold: tier.threshold,
    rates: toPricing(tier),
    ...(tier.dailySlots !== undefined ? { dailySlots: toSlots(tier.dailySlots, calendars) } : {}),
  })) ?? []
}

function toTimeRules(
  rules: CloudTimeRule[] | undefined,
  calendars?: Readonly<Record<string, CloudCalendar>>,
): TimeRule[] {
  return rules?.map(rule => ({
    startTime: rule.startTime,
    endTime: rule.endTime,
    rates: toPricing(rule),
    ...(rule.contextTiers !== undefined ? { contextTiers: toTiers(rule.contextTiers, calendars) } : {}),
    ...(rule.dailySlots !== undefined ? { dailySlots: toSlots(rule.dailySlots, calendars) } : {}),
    ...(rule.label !== undefined ? { label: rule.label } : {}),
  })) ?? []
}

/** The full rule set of one raw cloud model or provider pricing row. */
function cloudModelRates(
  model: CloudRates & { contextTiers?: CloudTier[]; timeRules?: CloudTimeRule[] },
  calendars?: Readonly<Record<string, CloudCalendar>>,
): ModelRates {
  return {
    base: toPricing(model),
    contextTiers: toTiers(model.contextTiers, calendars),
    dailySlots: toSlots(model.dailySlots, calendars),
    timeRules: toTimeRules(model.timeRules, calendars),
  }
}

/**
 * Seed model IDs and resolve observed regex/provider names on demand.
 * Patterns cannot be expanded into a finite list of dictionary keys.
 * @param feed - the coerced cloud feed.
 * @returns a table keyed by model IDs and successfully looked-up names.
 */
export function cloudToTable(feed: CloudPricingData): PricingTable {
  const identify = createModelResolver(feed.models, feed.providers)
  const providerRates = new Map<string, Map<string, ModelRates>>()
  const entries: PricingTable = Object.create(null)
  for (const model of feed.models) {
    if (model.providerOnly !== true) {
      entries[model.modelId] = cloudModelRates(model, feed.calendars)
    }
    if (model.providers !== undefined && model.providers.length > 0) {
      const map = new Map<string, ModelRates>()
      for (const entry of model.providers) {
        map.set(entry.providerId, cloudModelRates(entry, feed.calendars))
      }
      providerRates.set(model.modelId, map)
    }
  }
  return new Proxy(entries, {
    get(target, key: string | symbol): unknown {
      if (typeof key !== 'string' || Object.hasOwn(target, key)) return Reflect.get(target, key)
      const res = identify(key)
      if (res.status !== 'matched' || res.modelId === undefined) return undefined
      const rules = res.providerId !== undefined
        ? providerRates.get(res.modelId)?.get(res.providerId)
        : target[res.modelId]
      if (rules !== undefined) target[key] = rules
      return rules
    },
  })
}

function resolvedTable(lookup: (name: string) => ModelRates | undefined): PricingTable {
  const entries: PricingTable = Object.create(null)
  return new Proxy(entries, {
    get(target, key: string | symbol): unknown {
      if (typeof key !== 'string' || Object.hasOwn(target, key)) return Reflect.get(target, key)
      const rules = lookup(key)
      if (rules !== undefined) target[key] = rules
      return rules
    },
  })
}

/** One model row's identity for alias → modelId folding. */
export interface CanonicalModelRef {
  modelId: string
  aliasPatterns?: readonly string[]
}

/**
 * Resolve names lazily through the same ID/regex chain as pricing.
 * Only IDs and observed matches are enumerated; ambiguous names stay absent.
 * @param models - the feed's model rows (or the overview projection).
 * @returns name → modelId; unpriced names are not keys.
 */
export function canonicalMapOf(models: readonly CanonicalModelRef[]): Map<string, string> {
  const identify = createModelResolver(models)
  class CanonicalIndex extends Map<string, string> {
    override get(name: string): string | undefined {
      const id = identify(name).modelId
      if (id !== undefined) this.set(name, id)
      return id
    }
    override has(name: string): boolean { return this.get(name) !== undefined }
  }
  const map = new CanonicalIndex()
  for (const model of models) {
    map.get(model.modelId)
  }
  return map
}

/**
 * The canonical model-id of one usage name under a {@link canonicalMapOf}
 * map: a priced alias (or the modelId itself) resolves to the feed's
 * modelId; an unpriced name is returned unchanged.
 * @param name - the raw model string on a record or row.
 * @param map - the alias → modelId map; undefined / missing key → `name`.
 * @returns the name the byModel table should fold onto.
 */
export function canonicalName(name: string, map?: ReadonlyMap<string, string>): string {
  return map?.get(name) ?? map?.get(modelKey(name)) ?? name
}

// ---------------------------------------------------------------------------
// Per-record rate resolution (the analyzer's rule chain)
// ---------------------------------------------------------------------------

/** The context tier matching a context size: the highest threshold it reaches. */
function resolveTier(tiers: ContextTier[], contextSize: number): ContextTier | null {
  let best: ContextTier | null = null
  for (const tier of tiers) {
    if (tier.threshold <= contextSize && (best === null || tier.threshold > best.threshold)) best = tier
  }
  return best
}

/** One resolved node of the rule chain: its rates and its peak slots. */
interface RateNode {
  rates: ModelPricing
  slots: DailySlot[]
}

/**
 * Resolve the rate one request was billed at, mirroring the analyzer's chain:
 * the time rule covering the timestamp first (its tiers, its slots), else
 * the model root (its tiers, its slots), else the base rates.
 * @param rates - the model's full rule set.
 * @param timeMs - the request's epoch milliseconds.
 * @param contextTokens - the request's input-side tokens (tier approximation).
 * @param tzOffsetHours - timezone offset in hours for peak windows
 * (defaults to {@link SLOT_TZ_OFFSET_HOURS}, UTC+8 Beijing time).
 * @returns the billed prices plus the identity they resolved through.
 */
export function resolveRate(
  rates: ModelRates,
  timeMs: number,
  contextTokens: number,
  tzOffsetHours: number = SLOT_TZ_OFFSET_HOURS,
): { prices: ModelPricing; key: RateKey } {
  const seconds = Math.floor(timeMs / 1000)
  // Keep (0, 0) reserved as the persisted RateKey sentinel for "no time rule"
  // so resolveRate and ratesForKey always agree even on synthetic ModelRates.
  const rule = rates.timeRules.find(r => (r.startTime !== 0 || r.endTime !== 0) && seconds >= r.startTime && seconds <= r.endTime) ?? null
  const tiers = rule?.contextTiers ?? rates.contextTiers
  const tier = resolveTier(tiers, contextTokens)
  // Peak slots hang on each node itself (the rule's, the tier's, or the
  // model root's) — a rule without slots bills flat inside its window, they
  // never inherit down from the root.
  const node: RateNode = tier !== null
    ? { rates: tier.rates, slots: tier.dailySlots ?? [] }
    : rule !== null
      ? { rates: rule.rates, slots: rule.dailySlots ?? [] }
      : { rates: rates.base, slots: rates.dailySlots }
  const slot = matchingDailySlot(node.slots, seconds, tzOffsetHours)
  return {
    prices: slot >= 0 ? node.slots[slot]!.rates : node.rates,
    key: {
      ruleStart: rule?.startTime ?? 0,
      ruleEnd: rule?.endTime ?? 0,
      tier: tier?.threshold ?? 0,
      slot,
    },
  }
}

/**
 * Look the prices of a rate identity back up under the current rule set —
 * the re-pricing path for aggregated rows. Structural drift (a rule window
 * or tier threshold that no longer exists) falls back toward the base rates,
 * so an edited table degrades gracefully instead of mis-billing.
 * A zero tier key selects the zero-threshold tier if the active rules have one.
 * For non-negative context sizes, that tier always matches below higher tiers.
 * @param rates - the model's full rule set.
 * @param key - the identity one aggregation row carries.
 * @returns the prices the key resolves to.
 */
export function ratesForKey(rates: ModelRates, key: RateKey): ModelPricing {
  const rule = key.ruleStart !== 0 || key.ruleEnd !== 0
    ? rates.timeRules.find(r => r.startTime === key.ruleStart && r.endTime === key.ruleEnd) ?? null
    : null
  const tiers = rule?.contextTiers ?? rates.contextTiers
  const tier = tiers.find(tier => tier.threshold === key.tier) ?? null
  // Same node chain as resolveRate: peak slots hang on the node itself.
  const node: RateNode = tier !== null
    ? { rates: tier.rates, slots: tier.dailySlots ?? [] }
    : rule !== null
      ? { rates: rule.rates, slots: rule.dailySlots ?? [] }
      : { rates: rates.base, slots: rates.dailySlots }
  return key.slot >= 0 ? node.slots[key.slot]?.rates ?? node.rates : node.rates
}

/**
 * Per-bucket billed costs (¥) of one totals row at resolved prices: each
 * bucket billed at its own per-million rate, with cache buckets falling back
 * to the plain input rate when their own rate is omitted.
 * @param totals - the aggregated token buckets.
 * @param prices - the resolved per-million prices.
 * @returns the four bucket costs in ¥.
 */
export function costBucketsOf(totals: UsageTotals, prices: ModelPricing): BucketCosts {
  const M = 1_000_000
  const cacheRead = prices.cacheReadPerMillion ?? prices.inputPerMillion
  const cacheWrite = prices.cacheWritePerMillion ?? prices.inputPerMillion
  return {
    inputCost: (totals.inputTokens * prices.inputPerMillion) / M,
    outputCost: (totals.outputTokens * prices.outputPerMillion) / M,
    cacheReadCost: (totals.cacheReadTokens * cacheRead) / M,
    cacheWriteCost: (totals.cacheWriteTokens * cacheWrite) / M,
  }
}

/**
 * Billed cost of one totals row at resolved prices: sum of {@link costBucketsOf}
 * so scalar totals and four-bucket splits never diverge.
 * @param totals - the aggregated token buckets.
 * @param prices - the resolved per-million prices.
 * @returns the cost in ¥.
 */
export function costOf(totals: UsageTotals, prices: ModelPricing): number {
  const buckets = costBucketsOf(totals, prices)
  return buckets.inputCost + buckets.outputCost + buckets.cacheReadCost + buckets.cacheWriteCost
}

// ---------------------------------------------------------------------------
// File store: cloud mirror
// ---------------------------------------------------------------------------

/** Read one JSON file of a data directory, or null when absent/unreadable. */
async function readJsonFile(dir: string, name: string, logger: LoggerLike = consoleLogger): Promise<unknown> {
  let text: string
  try {
    text = await readFile(join(dir, name), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    logger.error(`[token-usage] cannot read ${name}:`, error)
    return null
  }
  try {
    return JSON.parse(text)
  } catch {
    logger.error(`[token-usage] ${name} is not valid JSON; treating as absent`)
    return null
  }
}

/**
 * The synced cloud table of one data directory plus the alias → modelId
 * lookup, compiled identity resolver, exchange rate and history fingerprint
 * from one validated feed and association snapshot.
 * @param dir - the plugin's data directory.
 * @param logger - diagnostic sink (defaults to console).
 * @returns the flat table and the canonical map (both empty when absent).
 */
export interface PricingContext {
  feedVersion?: number
  associations: AssociationSnapshot
  associationStatuses: PricingAssociationStatus[]
  customPricing: CustomPricingSnapshot
  customPriceStatuses: CustomModelPriceStatus[]
  unavailableReason?: PricingUnavailableReason
  table: PricingTable
  canonical: Map<string, string>
  available: boolean
  fingerprint: string
  usdExchangeRate: number
  /** Canonical provider/subscription metadata from the cloud feed (empty when absent). */
  providers: Readonly<Record<string, ProviderPricingMeta>>
  models: PricingOverviewModel[]
  /** Active normalized user peak-pricing overrides (empty when using cloud defaults). */
  peakRules: readonly PeakRuleOverride[]
  resolveModel(name: string, provider?: string): ModelResolution
  resolveAutomatic(name: string, provider?: string): ModelResolution
  /** Resolve effective rate rules for `(name, provider?)`, applying the highest-precedence peak override if any. */
  ratesForModel(name: string, provider?: string): ModelRates | undefined
}

/** Normalize optional runtime provider alias mappings (`routeKey -> canonicalProviderId`). */
function normalizeRuntimeProviderAliases(
  aliases?: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  if (aliases === undefined) return {}
  const entries = Object.entries(aliases)
    .filter(([route, target]) => route !== '' && target !== '')
    .sort(([a], [b]) => a.localeCompare(b))
  return Object.fromEntries(entries)
}

/** Convert one local custom price entry into RMB flat ModelRates using the active exchange rate. */
function customModelRates(entry: CustomModelPrice, usdExchangeRate: number): ModelRates {
  const factor = entry.currency === 'USD' ? usdExchangeRate : 1
  return {
    base: {
      inputPerMillion: entry.inputPerMillion * factor,
      outputPerMillion: entry.outputPerMillion * factor,
      ...(entry.cacheReadPerMillion !== undefined ? { cacheReadPerMillion: entry.cacheReadPerMillion * factor } : {}),
      ...(entry.cacheWritePerMillion !== undefined ? { cacheWritePerMillion: entry.cacheWritePerMillion * factor } : {}),
    },
    contextTiers: [],
    dailySlots: [],
    timeRules: [],
  }
}

/** One immutable feed snapshot; its indexes are private and resolutions lazy. */
export function pricingContextOf(feed: CloudPricingData | null, unavailableReason: PricingUnavailableReason = 'invalid-feed',
  associations: AssociationSnapshot = { state: 'ready', source: null, file: { version: 1, revision: 0, associations: [] } },
  peakRules?: readonly PeakRuleOverride[],
  customPricing: CustomPricingSnapshot = { state: 'ready', source: null, file: { version: 1, revision: 0, prices: [] } },
  runtimeProviderAliases?: Readonly<Record<string, string>>,
): PricingContext {
  const normalizedPeakRules = normalizePeakRulesConfig(peakRules)
  const normalizedRuntimeAliases = normalizeRuntimeProviderAliases(runtimeProviderAliases)
  const usdExchangeRate = feed?.usdExchangeRate ?? DEFAULT_USD_EXCHANGE_RATE
  const providers: Readonly<Record<string, ProviderPricingMeta>> = feed?.providers ?? {}
  const identify = createModelResolver(feed?.models ?? [], providers, normalizedRuntimeAliases)
  const rates = new Map<string, ModelRates>()
  const providerRates = new Map<string, Map<string, ModelRates>>()
  const models: PricingOverviewModel[] = (feed?.models ?? []).map(model => {
    const rules = cloudModelRates(model, feed?.calendars)
    const providerList: ProviderModelRates[] = (model.providers ?? []).map(entry => ({
      providerId: entry.providerId,
      rules: cloudModelRates(entry, feed?.calendars),
    }))
    if (model.providerOnly !== true) {
      rates.set(model.modelId, rules)
    }
    if (providerList.length > 0) {
      const map = new Map<string, ModelRates>()
      for (const entry of providerList) map.set(entry.providerId, entry.rules)
      providerRates.set(model.modelId, map)
    }
    return {
      modelId: model.modelId,
      aliasPatterns: [...model.aliasPatterns ?? []],
      ...(model.family !== undefined ? { family: model.family } : {}),
      ...(model.providerOnly === true ? { providerOnly: true as const } : {}),
      ...(providerList.length > 0 ? { providers: providerList } : {}),
      rules,
    }
  })
  const defaultTargetIds = new Map(
    models.filter(model => model.providerOnly !== true).map(model => [modelKey(model.modelId), model.modelId]),
  )
  const associationStatuses: PricingAssociationStatus[] = (associations.state === 'ready' ? associations.file.associations : []).map(saved => {
    const automatic = identify(saved.sourceModel)
    const target = defaultTargetIds.get(modelKey(saved.targetModelId))
    const common = { ...saved, ...(target !== undefined ? { resolvedTargetModelId: target } : {}) }
    if (automatic.status === 'matched' && automatic.modelId !== undefined) return { ...common, state: 'automatic-takeover', automaticModelId: automatic.modelId,
      targetDiffers: modelKey(automatic.modelId) !== modelKey(saved.targetModelId) }
    return { ...common, state: feed === null ? 'pricing-unavailable' : target === undefined ? 'target-missing' : 'active' }
  })
  const savedByName = new Map(associationStatuses.map(saved => [modelKey(saved.sourceModel), saved]))
  const customPriceStatuses: CustomModelPriceStatus[] = (customPricing.state === 'ready' ? customPricing.file.prices : []).map(saved => {
    const automatic = identify(saved.modelId)
    if (automatic.status === 'matched' && automatic.modelId !== undefined) {
      return { ...saved, state: 'cloud-available', cloudModelId: automatic.modelId }
    }
    if (savedByName.get(modelKey(saved.modelId))?.state === 'active') {
      return { ...saved, state: 'shadowed-by-association' }
    }
    return { ...saved, state: 'active' }
  })
  const customByName = new Map(customPriceStatuses.map(saved => [modelKey(saved.modelId), saved]))
  const customRatesByName = new Map<string, ModelRates>()
  for (const saved of customPriceStatuses) {
    if (saved.state === 'active') {
      const rules = customModelRates(saved, usdExchangeRate)
      customRatesByName.set(modelKey(saved.modelId), rules)
    }
  }
  const baseRulesOfResolution = (resolution: ModelResolution): ModelRates | undefined => {
    if (resolution.status !== 'matched' || resolution.modelId === undefined) return undefined
    if (resolution.method === 'custom') return customRatesByName.get(modelKey(resolution.modelId))
    if (resolution.providerId !== undefined) {
      return providerRates.get(resolution.modelId)?.get(resolution.providerId)
    }
    return rates.get(resolution.modelId)
  }
  const resolutions = new Map<string, ModelResolution>()
  const table = resolvedTable(name => baseRulesOfResolution(resolveModel(name)))
  for (const model of models) {
    if (model.providerOnly !== true) table[model.modelId] = model.rules
  }
  for (const saved of customPriceStatuses) {
    if (saved.state === 'active') {
      const rules = customRatesByName.get(modelKey(saved.modelId))
      if (rules !== undefined) table[saved.modelId] = rules
    }
  }
  const resolveModel = (name: string, provider?: string): ModelResolution => {
    const cacheKey = provider === undefined || provider === '' ? name : `${name}\0${provider}`
    const cached = resolutions.get(cacheKey)
    if (cached !== undefined) return cached
    const key = modelKey(name)
    const automatic = identify(name, provider)
    const association = savedByName.get(key)
    const customPrice = customByName.get(key)
    let result: ModelResolution
    if (automatic.status === 'matched') {
      result = {
        ...automatic,
        ...(association !== undefined ? { association } : {}),
        ...(customPrice !== undefined ? { customPrice } : {}),
      }
    } else if (association?.state === 'active') {
      result = {
        rawName: name,
        status: 'matched',
        modelId: association.resolvedTargetModelId!,
        method: 'manual',
        strippedPrefix: false,
        candidates: [],
        association,
        ...(customPrice !== undefined ? { customPrice } : {}),
        automatic,
      }
    } else if (customPrice?.state === 'active') {
      result = {
        rawName: name,
        status: 'matched',
        modelId: customPrice.modelId,
        method: 'custom',
        strippedPrefix: false,
        candidates: [],
        ...(association !== undefined ? { association } : {}),
        customPrice,
        automatic,
      }
    } else {
      result = {
        ...automatic,
        ...(association !== undefined ? { association } : {}),
        ...(customPrice !== undefined ? { customPrice } : {}),
      }
    }
    if (provider === undefined || provider === '') {
      const resolvedRates = baseRulesOfResolution(result)
      if (resolvedRates !== undefined) table[name] = resolvedRates
    }
    resolutions.set(cacheKey, result)
    return result
  }
  const overriddenRatesCache = new Map<string, ModelRates>()
  const ratesForModel = (name: string, provider?: string): ModelRates | undefined => {
    const resolution = resolveModel(name, provider)
    const id = resolution.modelId
    const baseRules = baseRulesOfResolution(resolution)
    if (id === undefined || baseRules === undefined) return undefined
    if (normalizedPeakRules.length === 0) return baseRules
    const matched = resolvePeakRuleFor(normalizedPeakRules, provider, id, name)
    if (matched === undefined) return baseRules
    const cacheKey = `${matched.id}\0${resolution.method ?? ''}\0${resolution.providerId ?? ''}\0${id}`
    let derived = overriddenRatesCache.get(cacheKey)
    if (derived === undefined) {
      derived = applyPeakRuleToModelRates(baseRules, matched)
      overriddenRatesCache.set(cacheKey, derived)
    }
    return derived
  }
  class CanonicalIndex extends Map<string, string> {
    override get(name: string): string | undefined {
      const id = resolveModel(name).modelId
      if (id !== undefined) this.set(name, id)
      return id
    }
    override has(name: string): boolean { return this.get(name) !== undefined }
  }
  const canonical = new CanonicalIndex()
  // Regex names enter the dictionary/index only when observed.
  for (const model of models) canonical.get(model.modelId)
  // Display labels, family, feed version/timestamp and exchange rate cannot
  // change RateKey. Slot order is retained because RateKey uses slot indexes.
  const semantic = models.map(model => ({
    modelId: modelKey(model.modelId),
    aliasPatterns: [...model.aliasPatterns ?? []],
    ...(model.providerOnly === true ? { providerOnly: true } : {}),
    ...(model.providers !== undefined && model.providers.length > 0
      ? {
        providers: [...model.providers]
          .map(entry => ({ providerId: entry.providerId, rules: entry.rules }))
          .sort((a, b) => a.providerId.localeCompare(b.providerId)),
      }
      : {}),
    rules: model.rules,
  })).sort((a, b) => a.modelId.localeCompare(b.modelId))
  const providerIdentityKey = Object.entries(providers)
    .map(([id, meta]) => [id, [...(meta.aliases ?? [])].map(modelKey).sort()] as const)
    .sort((a, b) => a[0].localeCompare(b[0]))
  const runtimeAliasesKey = Object.entries(normalizedRuntimeAliases)
    .filter(([, target]) => Object.hasOwn(providers, target))
  const associationsKey = associations.state === 'ready'
    ? associations.file.associations.map(saved => [modelKey(saved.sourceModel), modelKey(saved.targetModelId)]).sort((a, b) => a[0]!.localeCompare(b[0]!))
    : null
  const customPricingKey = customPricing.state === 'ready'
    ? customPriceStatuses
      .filter(saved => saved.state === 'active')
      .map(saved => [modelKey(saved.modelId), customRatesByName.get(modelKey(saved.modelId))!.base] as const)
      .sort((a, b) => a[0].localeCompare(b[0]))
    : null
  const activePeakRulesFp = peakRulesFingerprintInput(normalizedPeakRules)
  const fingerprintPayload = {
    algorithm: 6,
    available: feed !== null,
    models: semantic,
    ...(providerIdentityKey.length > 0 ? { providers: providerIdentityKey } : {}),
    ...(runtimeAliasesKey.length > 0 ? { runtimeProviderAliases: runtimeAliasesKey } : {}),
    associations: associationsKey,
    ...(activePeakRulesFp.length > 0 ? { peakRules: activePeakRulesFp } : {}),
    ...(customPricingKey === null || customPricingKey.length > 0 ? { customPricing: customPricingKey } : {}),
  }
  const fingerprint = createHash('sha256').update(JSON.stringify(fingerprintPayload,
    (key, value: unknown) => key === 'label' ? undefined : value)).digest('hex')
  return {
    ...(feed !== null ? { feedVersion: feed.version } : {}),
    ...(feed === null ? { unavailableReason } : {}),
    table, canonical, available: feed !== null, fingerprint,
    usdExchangeRate, providers,
    associations, associationStatuses, customPricing, customPriceStatuses, models, peakRules: normalizedPeakRules,
    resolveModel, resolveAutomatic: identify,
    ratesForModel,
  }
}

const contextCache = new Map<string, {
  source: string | null
  reason: PricingUnavailableReason
  associationKey: string
  customPricingKey: string
  peakRulesKey: string
  runtimeAliasesKey: string
  context: PricingContext
}>()

export async function readPricingContext(
  dir: string,
  logger: LoggerLike = consoleLogger,
  peakRules?: readonly PeakRuleOverride[],
  runtimeProviderAliases?: Readonly<Record<string, string>>,
): Promise<PricingContext> {
  return withPricingDirectoryRead(dir, () => readPricingContextLocked(dir, logger, peakRules, runtimeProviderAliases))
}

/** Internal seam for association/custom-pricing mutations that already hold the directory queue. */
export async function readPricingContextLocked(
  dir: string,
  logger: LoggerLike = consoleLogger,
  peakRules?: readonly PeakRuleOverride[],
  runtimeProviderAliases?: Readonly<Record<string, string>>,
): Promise<PricingContext> {
  let reason: PricingUnavailableReason = 'invalid-feed'
  const [source, associations, customPricing] = await Promise.all([readFile(join(dir, PRICING_CCSA_FILE), 'utf8').catch((error: unknown) => {
    reason = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable'
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logger.error('[token-usage] cannot read pricing mirror:', error)
    return null
  }), readAssociations(dir), readCustomPricing(dir)])
  const associationKey = JSON.stringify([associations.source, associations.state === 'unavailable' ? associations.error : null])
  const customPricingKey = JSON.stringify([customPricing.source, customPricing.state === 'unavailable' ? customPricing.error : null])
  const normalizedPeakRules = normalizePeakRulesConfig(peakRules)
  const peakRulesKey = JSON.stringify(peakRulesFingerprintInput(normalizedPeakRules))
  const normalizedRuntimeAliases = normalizeRuntimeProviderAliases(runtimeProviderAliases)
  const runtimeAliasesKey = JSON.stringify(normalizedRuntimeAliases)
  const cached = contextCache.get(dir)
  if (cached !== undefined && cached.source === source && cached.associationKey === associationKey
    && cached.customPricingKey === customPricingKey
    && cached.peakRulesKey === peakRulesKey
    && cached.runtimeAliasesKey === runtimeAliasesKey
    && (source !== null || cached.reason === reason)) return cached.context
  let value: unknown = null
  if (source !== null) {
    try { value = JSON.parse(source) } catch { reason = 'invalid-json'; logger.error('[token-usage] pricing mirror is not valid JSON') }
  }
  const context = pricingContextOf(coerceCloudPricing(value), reason, associations, normalizedPeakRules, customPricing, normalizedRuntimeAliases)
  contextCache.set(dir, { source, reason, associationKey, customPricingKey, peakRulesKey, runtimeAliasesKey, context })
  return context
}

async function readSyncedPricing(dir: string, logger: LoggerLike = consoleLogger): Promise<PricingTable> {
  const feed = coerceCloudPricing(await readJsonFile(dir, PRICING_CCSA_FILE, logger))
  return feed === null ? {} : cloudToTable(feed)
}

/**
 * Load the pricing table of one data directory: the synced cloud mirror
 * flattened through {@link cloudToTable}. Absent or malformed mirrors read
 * as empty so the stats route stays alive while the user retries the sync.
 * @param dir - the plugin's data directory.
 * @param logger - diagnostic sink (defaults to console).
 * @returns the validated table (possibly empty).
 */
export async function readPricingTable(dir: string, logger: LoggerLike = consoleLogger): Promise<PricingTable> {
  return readSyncedPricing(dir, logger)
}

/**
 * The effective USD conversion rate (RMB per USD) of one data directory:
 * the cloud feed envelope's `usdExchangeRate` when it carries a usable one,
 * else {@link DEFAULT_USD_EXCHANGE_RATE}. Absent, malformed, or non-RMB
 * mirrors fall back the same way — display conversion never blocks on a
 * broken feed.
 * @param dir - the plugin's data directory.
 * @param logger - diagnostic sink (defaults to console).
 * @returns the positive rate the stats page converts display costs with.
 */
export async function readUsdExchangeRate(dir: string, logger: LoggerLike = consoleLogger): Promise<number> {
  const feed = coerceCloudPricing(await readJsonFile(dir, PRICING_CCSA_FILE, logger))
  return feed?.usdExchangeRate ?? DEFAULT_USD_EXCHANGE_RATE
}

/**
 * The cloud feed of one data directory in its model-row shape (not flattened
 * through {@link cloudToTable}): one row per model carrying the modelId, the
 * alias patterns, upstream family, and full rule set — one row per model.
 * Absent, malformed, or non-RMB mirrors read as an
 * empty list, matching {@link readPricingTable}'s stay-alive semantics.
 * @param dir - the plugin's data directory.
 * @param logger - diagnostic sink (defaults to console).
 * @returns the model rows (possibly empty).
 */
export async function readPricingOverview(dir: string, logger: LoggerLike = consoleLogger): Promise<PricingOverviewModel[]> {
  return (await readPricingContext(dir, logger)).models
}

/** The outcome of one successful cloud sync, for the command's reply. */
export type CloudSyncResult = PricingSyncResult

let cachedBundledSeed: { text: string; version: number; models: number } | undefined

/** Load and validate the bundled offline pricing snapshot once per process. */
export async function readBundledPricingSeed(): Promise<{ text: string; version: number; models: number }> {
  if (cachedBundledSeed !== undefined) return cachedBundledSeed
  const text = await readFile(BUNDLED_PRICING_URL, 'utf8')
  const feed = coerceCloudPricing(JSON.parse(text))
  if (feed === null || feed.models.length === 0) {
    throw new Error('bundled pricing seed is invalid')
  }
  cachedBundledSeed = {
    text: text.endsWith('\n') ? text : `${text}\n`,
    version: feed.version,
    models: feed.models.length,
  }
  return cachedBundledSeed
}

/**
 * Write the bundled official snapshot into `<data dir>/pricing.ccsa.json` only
 * when no local mirror file exists yet. Existing mirrors — including freshly
 * synced cloud copies or corrupt files — are never overwritten.
 */
export async function seedBundledPricingIfMissing(
  dir: string,
  logger: LoggerLike = consoleLogger,
  isCurrent: () => boolean = () => true,
): Promise<boolean> {
  if (associationWritesPaused(dir) || !isCurrent()) return false
  const target = join(dir, PRICING_CCSA_FILE)
  try {
    await access(target)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false
  }
  let seed: { text: string; version: number; models: number }
  try {
    seed = await readBundledPricingSeed()
  } catch (error) {
    logger.warn('[token-usage] cannot read bundled pricing seed:', error instanceof Error ? error.message : String(error))
    return false
  }
  const epoch = pricingDirectoryEpoch(dir)
  let seeded = false
  try {
    await withPricingDirectoryWrite(dir, async () => {
      if (pricingDirectoryEpoch(dir) !== epoch || !isCurrent()) return
      try {
        await access(target)
        return
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return
      }
      const tmp = join(dir, `${PRICING_CCSA_FILE}.seed.tmp`)
      await mkdir(dirname(target), { recursive: true })
      try {
        await writeFile(tmp, seed.text, 'utf8')
        if (pricingDirectoryEpoch(dir) !== epoch || !isCurrent()) return
        try {
          // Hard-linking a completed temp file is both atomic (no partial file)
          // and exclusive (never overwrites a concurrently written mirror).
          await link(tmp, target)
          seeded = true
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code === 'EEXIST') return
          if (code === 'EPERM' || code === 'ENOSYS' || code === 'EXDEV' || code === 'EACCES') {
            try {
              await writeFile(target, seed.text, { encoding: 'utf8', flag: 'wx' })
              seeded = true
            } catch (wxError) {
              if ((wxError as NodeJS.ErrnoException).code === 'EEXIST') return
              throw wxError
            }
          } else {
            throw error
          }
        }
      } finally { await unlink(tmp).catch(() => undefined) }
    })
  } catch (error) {
    if (error instanceof AssociationError) return false
    logger.warn('[token-usage] failed to seed bundled pricing table:', error instanceof Error ? error.message : String(error))
    return false
  }
  if (seeded) {
    logger.info(`[token-usage] seeded bundled pricing table: version ${seed.version} (${seed.models} models)`)
  }
  return seeded
}

/** Fetch, parse, and validate one candidate pricing feed URL. */
async function fetchCloudFeed(url: string): Promise<{ text: string; feed: CloudPricingData }> {
  const response = await fetch(url, { signal: AbortSignal.timeout(PRICING_SYNC_TIMEOUT_MS) })
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
  const text = await response.text()
  // Mirror the analyzer's payload cap: refuse feeds too big to be sane.
  if (text.length > 1_048_576) throw new Error('feed exceeds the 1MB limit')
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error('feed is not valid JSON')
  }
  const feed = coerceCloudPricing(value)
  if (feed === null) throw new Error('feed is not a valid RMB pricing table')
  return { text, feed }
}

/**
 * Fetch the cloud pricing feed and mirror it verbatim into
 * `<data dir>/pricing.ccsa.json` (atomically: temp file + rename). When given
 * multiple candidate URLs (primary + fallback mirror), falls back on network,
 * HTTP, timeout, JSON, or schema failures while never masking concurrency or
 * source-change aborts.
 * @param dir - the plugin's data directory.
 * @param url - one feed URL or an ordered primary/fallback list.
 * @param isCurrent - guard confirming directory & source have not changed.
 * @param logger - diagnostic sink for fallback warnings.
 * @returns the sync summary.
 */
export async function syncCloudPricing(
  dir: string,
  url: string | readonly string[],
  isCurrent: () => boolean = () => true,
  logger: LoggerLike = consoleLogger,
): Promise<CloudSyncResult> {
  if (associationWritesPaused(dir)) throw new AssociationError('migration-in-progress')
  const urls = typeof url === 'string' ? [url] : url
  if (urls.length === 0) throw new Error('no pricing feed URL configured')
  const epoch = pricingDirectoryEpoch(dir)
  let fetched: { text: string; feed: CloudPricingData } | undefined
  let lastError: unknown
  for (let idx = 0; idx < urls.length; idx += 1) {
    const candidate = urls[idx]!
    try {
      fetched = await fetchCloudFeed(candidate)
      break
    } catch (error) {
      lastError = error
      if (pricingDirectoryEpoch(dir) !== epoch) throw new AssociationError('directory-conflict')
      if (!isCurrent()) throw new AssociationError('pricing-source-changed')
      if (idx + 1 < urls.length) {
        logger.warn(`[token-usage] pricing sync (${candidate}) failed (${error instanceof Error ? error.message : String(error)}), falling back to ${urls[idx + 1]!}`)
      }
    }
  }
  if (fetched === undefined) throw lastError instanceof Error ? lastError : new Error(String(lastError))
  // Check epoch/source before entering the write queue so a fetch that started
  // prior to a directory migration deterministically reports directory-conflict
  // rather than racing with paused => migration-in-progress.
  if (pricingDirectoryEpoch(dir) !== epoch) throw new AssociationError('directory-conflict')
  if (!isCurrent()) throw new AssociationError('pricing-source-changed')
  const { text, feed } = fetched
  const target = join(dir, PRICING_CCSA_FILE)
  const tmp = join(dir, `${PRICING_CCSA_FILE}.tmp`)
  // A fresh install may not have recorded any usage yet, so the data dir can
  // legitimately not exist — create it (idempotent) before the mirror lands.
  await withPricingDirectoryWrite(dir, async () => {
    if (pricingDirectoryEpoch(dir) !== epoch) throw new AssociationError('directory-conflict')
    if (!isCurrent()) throw new AssociationError('pricing-source-changed')
    await mkdir(dirname(target), { recursive: true })
    try {
      await writeFile(tmp, text.endsWith('\n') ? text : `${text}\n`, 'utf8')
      if (pricingDirectoryEpoch(dir) !== epoch) throw new AssociationError('directory-conflict')
      if (!isCurrent()) throw new AssociationError('pricing-source-changed')
      await rename(tmp, target)
    } finally { await unlink(tmp).catch(() => undefined) }
  })
  return {
    version: feed.version,
    updatedAt: feed.updatedAt,
    models: feed.models.length,
    aliasPatterns: feed.models.reduce((sum, model) => sum + (model.aliasPatterns?.length ?? 0), 0),
    usdExchangeRate: feed.usdExchangeRate ?? DEFAULT_USD_EXCHANGE_RATE,
  }
}
