/**
 * The per-day rollup store of the token-usage plugin: an on-disk aggregate of
 * every frozen (pre-today) day file. Live appends go to the event's own day
 * file, so a history sync or refile can write through a frozen file; the
 * stats read drops the rollup after those writes (see index.ts) and rebuilds
 * it. The stats read also advances the rollup lazily: whenever unabsorbed
 * frozen files exist, they are folded in and the rollup is rewritten
 * atomically (temp file + rename, like the sync marker). A missing or
 * malformed rollup simply reads as absent and is rebuilt from the day files.
 *
 * @module token-usage/rollup
 */

import { readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { consoleLogger, type LoggerLike } from './log.ts'
import { coerceRecord, AUX_KINDS, isWebTool, WEB_SEARCH_TOOL } from './usage-record.ts'
import type { AuxKind, UsageRecord } from './usage-record.ts'
import type { ContextHealthRollupSummary, ContextHealthTriggerReason, DisplayCurrency, HealthLevel, ModelSwitchSegment, RateKey, UsageAuxRow, UsageDayRow, UsageHourRateRow, UsageHourRow, UsageModelRow, UsageProviderRow, UsageRateRow, UsageSessionRow, UsageTotals, UsageWebRow } from './wire.ts'
import { MAX_PERSISTED_MODEL_TRAIL_SEGMENTS } from './wire.ts'
import { coercePersistedToolAttribution } from './tool-attribution.ts'

const ROLLUP_FILE = 'rollup.json'
const TMP_FILE = 'rollup.json.tmp'

const rollupQueues = new Map<string, Promise<unknown>>()
let rollupTmpSeq = 0

/**
 * Serialize every read-modify-write and invalidation of `<dir>/rollup.json`
 * within this process so concurrent settlements, summary rebuilds, and
 * invalidations never interleave writes or race on temp files.
 */
export async function withRollupLock<T>(dir: string, task: () => Promise<T>): Promise<T> {
  const previous = rollupQueues.get(dir) ?? Promise.resolve()
  const run = previous.catch(() => undefined).then(task)
  rollupQueues.set(dir, run)
  try {
    return await run
  } finally {
    if (rollupQueues.get(dir) === run) rollupQueues.delete(dir)
  }
}

/**
 * The aggregate shape this build writes and expects. Bump when a totals
 * dimension gains a field the folding must carry (the timing accumulators
 * behind the performance view made shape 2, its valid latency count made
 * shape 3, the provider route key on rate/session cells plus the
 * byProvider dimension made shape 4, and the provider route key on
 * byHour/auxRows made shape 5, hourly rate cells made shape 6, and the
 * streaming output/elapsed accumulators behind the effective speed made
 * shape 7).
 * An older shape rebuilds from the day files on the next stats read, through
 * the same path as a pricing-fingerprint change. If the source is unavailable,
 * the previous aggregate still supplies usage.
 */
export const ROLLUP_AGGREGATE_FORMAT = 7

/** The rollup file name, exported so callers (e.g. the post-sync
 * invalidation in index.ts) can drop the derived state by one authority. */
export { ROLLUP_FILE as ROLLUP_FILE_NAME }
export { TMP_FILE as ROLLUP_TMP_FILE_NAME }

/** The on-disk rollup: the aggregate of every day file named ≤ {@link RollupFile.upto}. */
export interface RollupFile {
  /** Marker for readable aggregates missing a dimension needed for billing. */
  requiresRebuild?: true
  /** Identification algorithm and feed rules used to select stored RateKeys. */
  pricingFingerprint?: string
  /** Aggregate-shape version the rollup was written under
   * ({@link ROLLUP_AGGREGATE_FORMAT}). Absent on rollups written before the
   * field existed (shape 1: totals without the timing accumulators) — a
   * mismatch makes the next stats read rebuild the rollup from the day
   * files, so a new aggregate dimension backfills over the absorbed
   * history without waiting for every frozen file to age past `upto`. */
  aggregateFormat?: number
  /** Files absorbed into this snapshot, used to detect unavailable history. */
  sourceFiles?: string[]
  /** Inclusive upper date (`YYYY-MM-DD`) of the day files already absorbed. */
  upto: string
  /** Totals over every absorbed record. */
  total: UsageTotals
  /** Per-local-day rows of the absorbed records, ascending by day. */
  byDay: UsageDayRow[]
  /** Legacy hourly usage, kept when the rate cells needed to derive it are unavailable. */
  byHour?: UsageHourRow[]
  /** Per-hour × model × provider × rate identity cells, with token totals only.
   * When requiresRebuild is set, these cells can supply available usage. */
  hourRateRows?: UsageHourRateRow[]
  /** Per-model rows of the absorbed records, descending on request count. */
  byModel: UsageModelRow[]
  /** Per-provider rows of the absorbed records (route key → totals; `''` =
   * unattributed), descending on request count with the unattributed group
   * last. A legacy rollup predating the dimension reads as an empty list
   * and rebuilds through `aggregateFormat`. */
  byProvider: UsageProviderRow[]
  /** Per-(day, model, rate identity) rows of the absorbed records — rule
   * identities, never prices; a changed pricing fingerprint rebuilds them
   * from raw records before repricing the absorbed history. */
  rateRows: UsageRateRow[]
  /** Per-(kind, day, model, rate identity) rows of the absorbed auxiliary
   * (bypass) requests — the settings page's runtime-overhead dimension. A
   * legacy rollup predating the dimension reads as an empty list: the
   * version that wrote it could not have recorded an auxiliary row, so no
   * absorbed usage is lost. */
  auxRows: UsageAuxRow[]
  /** Per-(session, day, model, rate identity) rows of the absorbed records
   * — the session dimension the settings page's session table folds from.
   * A legacy rollup missing this dimension retains usable totals but
   * requires a rebuild; unavailable source history hides unreliable costs. */
  bySession: UsageSessionRow[]
  /** Per-(day, model) invocation counters of the absorbed web searches —
   * the settings page's runtime-overhead dimension. A legacy rollup predating
   * the dimension reads as an empty list: the writing version recorded no
   * web calls, so no absorbed usage is lost. */
  webRows?: UsageWebRow[]
  /** The newest absorbed records, descending by time (bounded window). */
  recent: UsageRecord[]
  /** Per-session 6-scalar context health rollup summaries (ADR-0001 / Step 2 contract).
   * Strictly scalar metadata — never carries tool bodies or prompt text. */
  contextHealthBySession?: Record<string, ContextHealthRollupSummary>
}

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/u

function isTotals(value: unknown): value is UsageTotals {
  if (typeof value !== 'object' || value === null) return false
  const totals = value as Record<string, unknown>
  return ['requests', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
    .every(key => typeof totals[key] === 'number' && Number.isFinite(totals[key]))
}

function isDayRow(value: unknown): value is UsageDayRow {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Record<string, unknown>
  return typeof row.day === 'string' && DAY_KEY.test(row.day) && isTotals(row.totals)
}

const HOUR_KEY = /^\d{4}-\d{2}-\d{2}T\d{2}$/u

function isHourRow(value: unknown): value is UsageHourRow {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Record<string, unknown>
  return typeof row.hour === 'string' && HOUR_KEY.test(row.hour)
    && typeof row.model === 'string' && isTotals(row.totals)
    && (row.provider === undefined || typeof row.provider === 'string')
}

function isModelRow(value: unknown): value is UsageModelRow {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Record<string, unknown>
  return typeof row.model === 'string' && isTotals(row.totals)
}

function isProviderRow(value: unknown): value is UsageProviderRow {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Record<string, unknown>
  return typeof row.provider === 'string' && isTotals(row.totals)
}

function isRateKey(value: unknown): value is RateKey {
  if (typeof value !== 'object' || value === null) return false
  const key = value as Record<string, unknown>
  return ['ruleStart', 'ruleEnd', 'tier', 'slot'].every(field => typeof key[field] === 'number' && Number.isFinite(key[field]))
}

function isHourRateRow(value: unknown): value is UsageHourRateRow {
  return isHourRow(value) && 'rate' in value && isRateKey(value.rate)
}

function isRateRow(value: unknown): value is UsageRateRow {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Record<string, unknown>
  return typeof row.day === 'string' && DAY_KEY.test(row.day)
    && typeof row.model === 'string' && isRateKey(row.rate) && isTotals(row.totals)
    && (row.provider === undefined || typeof row.provider === 'string')
}

function modeledActivityCount(rows: readonly (UsageHourRateRow | UsageRateRow)[]): number {
  let count = 0
  for (const row of rows) {
    if (row.model !== '') count += row.totals.requests + (row.totals.failures ?? 0)
  }
  return count
}

function isSessionRow(value: unknown): value is UsageSessionRow {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Record<string, unknown>
  return typeof row.sessionId === 'string'
    && typeof row.day === 'string' && DAY_KEY.test(row.day)
    && typeof row.model === 'string' && isRateKey(row.rate)
    && (row.provider === undefined || typeof row.provider === 'string')
    && typeof row.lastTime === 'number' && Number.isFinite(row.lastTime)
    && isTotals(row.totals)
}

const AUX_KIND_SET = new Set<string>(AUX_KINDS)

function isAuxKind(value: unknown): value is AuxKind {
  return typeof value === 'string' && AUX_KIND_SET.has(value)
}

function isAuxRow(value: unknown): value is UsageAuxRow {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Record<string, unknown>
  return isAuxKind(row.auxKind)
    && typeof row.day === 'string' && DAY_KEY.test(row.day)
    && typeof row.model === 'string' && isRateKey(row.rate) && isTotals(row.totals)
    && (row.provider === undefined || typeof row.provider === 'string')
}

function isNonNegative(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isHealthLevel(value: unknown): value is HealthLevel {
  return value === 'ok' || value === 'warn' || value === 'critical'
}

const TRIGGER_REASON_SET = new Set<string>([
  'healthy',
  'materiality-gated',
  'axis-locality',
  'axis-rot',
  'axis-pressure',
  'multiplier-pressure-x-locality',
  'compaction-page-fault',
])

function isTriggerReason(value: unknown): value is ContextHealthTriggerReason {
  return typeof value === 'string' && TRIGGER_REASON_SET.has(value)
}

function isDisplayCurrency(value: unknown): value is DisplayCurrency {
  return value === 'CNY' || value === 'USD'
}

/** Validate and strip any unknown keys from a persisted context health summary.
 * Accepts both the legacy 6-scalar Step 1 shape and the extended Step 2A shape,
 * physically dropping any unexpected keys (tool outputs, file lists, etc.). */
export function coerceContextHealthRollupSummary(value: unknown): ContextHealthRollupSummary | null {
  if (typeof value !== 'object' || value === null) return null
  const raw = value as Record<string, unknown>
  if (!isNonNegative(raw.peakContextTokens)) return null
  if (raw.avoidableWaste !== null && !isNonNegative(raw.avoidableWaste)) return null
  if (raw.prefixRetention !== null && (typeof raw.prefixRetention !== 'number' || !Number.isFinite(raw.prefixRetention) || raw.prefixRetention < 0 || raw.prefixRetention > 1)) return null
  if (raw.staleDragCost !== null && !isNonNegative(raw.staleDragCost)) return null
  if (!isNonNegative(raw.effectivePressure)) return null
  if (!isHealthLevel(raw.healthLevel)) return null
  const out: ContextHealthRollupSummary = {
    peakContextTokens: raw.peakContextTokens as number,
    avoidableWaste: raw.avoidableWaste as number | null,
    prefixRetention: raw.prefixRetention as number | null,
    staleDragCost: raw.staleDragCost as number | null,
    effectivePressure: raw.effectivePressure as number,
    healthLevel: raw.healthLevel,
  }
  if (raw.version === 1) out.version = 1
  if (typeof raw.scannedAt === 'number' && Number.isFinite(raw.scannedAt) && raw.scannedAt > 0) {
    out.scannedAt = Math.round(raw.scannedAt)
  }
  if (isTriggerReason(raw.triggerReason)) out.triggerReason = raw.triggerReason
  if (raw.currency === null || isDisplayCurrency(raw.currency)) out.currency = raw.currency
  if (typeof raw.pricingReliable === 'boolean') out.pricingReliable = raw.pricingReliable
  if (raw.cacheWasteCost === null || isNonNegative(raw.cacheWasteCost)) {
    out.cacheWasteCost = raw.cacheWasteCost as number | null
  }
  if (raw.failedRetryCost === null || isNonNegative(raw.failedRetryCost)) {
    out.failedRetryCost = raw.failedRetryCost as number | null
  }
  if (isNonNegative(raw.contextWindow)) out.contextWindow = Math.round(raw.contextWindow as number)
  if (isNonNegative(raw.activeContextTokens)) out.activeContextTokens = Math.round(raw.activeContextTokens as number)
  if (typeof raw.oldToolRatio === 'number' && Number.isFinite(raw.oldToolRatio) && raw.oldToolRatio >= 0 && raw.oldToolRatio <= 1) {
    out.oldToolRatio = raw.oldToolRatio
  }
  if (isNonNegative(raw.latestCompactionPageFaults)) {
    out.latestCompactionPageFaults = Math.floor(raw.latestCompactionPageFaults as number)
  }
  if (isNonNegative(raw.modelSwitchCount) && (raw.modelSwitchCount as number) > 0) {
    out.modelSwitchCount = Math.floor(raw.modelSwitchCount as number)
  }
  if (Array.isArray(raw.modelTrail)) {
    const trail: ModelSwitchSegment[] = []
    for (const item of raw.modelTrail) {
      if (typeof item !== 'object' || item === null) continue
      const seg = item as Record<string, unknown>
      if (typeof seg.model !== 'string' || seg.model === '') continue
      if (typeof seg.turns !== 'number' || !Number.isFinite(seg.turns) || seg.turns < 1) continue
      trail.push({
        model: seg.model,
        ...(typeof seg.provider === 'string' && seg.provider !== '' ? { provider: seg.provider } : {}),
        turns: Math.floor(seg.turns),
      })
      if (trail.length >= MAX_PERSISTED_MODEL_TRAIL_SEGMENTS) break
    }
    if (trail.length > 0) out.modelTrail = trail
  }
  if (raw.toolAttribution !== undefined) {
    const toolAttribution = coercePersistedToolAttribution(raw.toolAttribution)
    if (toolAttribution !== undefined) out.toolAttribution = toolAttribution
  }
  return out
}

function coerceContextHealthMap(value: unknown): Record<string, ContextHealthRollupSummary> | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const out: Record<string, ContextHealthRollupSummary> = {}
  for (const [sessionId, entry] of Object.entries(value as Record<string, unknown>)) {
    if (sessionId === '') continue
    const summary = coerceContextHealthRollupSummary(entry)
    if (summary !== null) out[sessionId] = summary
  }
  return Object.keys(out).length > 0 ? out : undefined
}

type StoredWebRow = Omit<UsageWebRow, 'tool'> & { tool?: UsageWebRow['tool'] }

function isWebRow(value: unknown): value is StoredWebRow {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Record<string, unknown>
  return typeof row.day === 'string' && DAY_KEY.test(row.day)
    && typeof row.model === 'string'
    && (row.tool === undefined || isWebTool(row.tool))
    && isNonNegative(row.calls) && isNonNegative(row.failures)
}

/** The stored shape: a rollup written before the auxiliary or provider
 * dimensions existed omits `auxRows` / `byProvider`. Both still read as
 * valid — the writing version could not have recorded those rows, so the
 * empty dimensions lose no usage; the provider-keyed cells inside
 * `rateRows` / `bySession` likewise read as the unattributed group. A
 * missing provider dimension asks for a rebuild (the vendor table would
 * otherwise be empty next to whole totals); `aggregateFormat` sends the
 * whole rollup through that rebuild anyway. */
type StoredRollupFile = Omit<RollupFile, 'auxRows' | 'byProvider' | 'hourRateRows' | 'webRows'> & {
  auxRows?: UsageAuxRow[]
  byProvider?: UsageProviderRow[]
  hourRateRows?: unknown
  webRows?: StoredWebRow[]
}

function isRollupFile(value: unknown): value is StoredRollupFile {
  if (typeof value !== 'object' || value === null) return false
  const rollup = value as Record<string, unknown>
  return typeof rollup.upto === 'string' && DAY_KEY.test(rollup.upto)
    && (rollup.pricingFingerprint === undefined || typeof rollup.pricingFingerprint === 'string')
    && (rollup.aggregateFormat === undefined || (typeof rollup.aggregateFormat === 'number' && Number.isInteger(rollup.aggregateFormat)))
    && (rollup.sourceFiles === undefined || (Array.isArray(rollup.sourceFiles)
      && rollup.sourceFiles.every(name => typeof name === 'string' && /^usage-\d{4}-\d{2}-\d{2}\.jsonl$/u.test(name))))
    && isTotals(rollup.total)
    && Array.isArray(rollup.byDay) && rollup.byDay.every(isDayRow)
    && (rollup.byHour === undefined ? typeof rollup.aggregateFormat === 'number' && rollup.aggregateFormat >= 6
      : Array.isArray(rollup.byHour) && rollup.byHour.every(isHourRow))
    && Array.isArray(rollup.byModel) && rollup.byModel.every(isModelRow)
    && (rollup.byProvider === undefined || (Array.isArray(rollup.byProvider) && rollup.byProvider.every(isProviderRow)))
    && Array.isArray(rollup.rateRows) && rollup.rateRows.every(isRateRow)
    && (rollup.auxRows === undefined || (Array.isArray(rollup.auxRows) && rollup.auxRows.every(isAuxRow)))
    && (rollup.webRows === undefined || (Array.isArray(rollup.webRows) && rollup.webRows.every(isWebRow)))
    // A missing legacy dimension requires a rebuild, but usable totals
    // must survive when the raw history needed for that rebuild is lost.
    && (rollup.bySession === undefined || (Array.isArray(rollup.bySession) && rollup.bySession.every(isSessionRow)))
    && Array.isArray(rollup.recent)
}

/**
 * Load the rollup of one data directory. A missing, malformed, or
 * structurally invalid rollup reads as null — the caller then rebuilds it
 * from the day files, so corruption never blocks the stats read. Invalid
 * entries inside the recent window are dropped instead of failing the whole
 * rollup, mirroring how malformed JSONL lines are skipped.
 * @param dir - the plugin's data directory.
 */
export async function readRollup(dir: string, logger: LoggerLike = consoleLogger): Promise<RollupFile | null> {
  let text: string
  try {
    text = await readFile(join(dir, ROLLUP_FILE), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    logger.error('[token-usage] cannot read rollup:', error)
    return null
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    // A torn or hand-edited rollup rebuilds from the day files.
    return null
  }
  if (!isRollupFile(value)) return null
  const recent = (value.recent as unknown[])
    .map(coerceRecord)
    .filter((record): record is UsageRecord => record !== null)
  const contextHealthBySession = coerceContextHealthMap((value as Record<string, unknown>).contextHealthBySession)
  const { contextHealthBySession: _rawContextHealth, hourRateRows, ...rest } = value
  const validHourRates = Array.isArray(hourRateRows) && hourRateRows.every(isHourRateRow)
    && (hourRateRows.length > 0 || (value.byModel.length === 0 && !value.byHour?.length))
  const completeHourRates = validHourRates && (value.aggregateFormat !== ROLLUP_AGGREGATE_FORMAT
    || modeledActivityCount(hourRateRows) === modeledActivityCount(value.rateRows))
  return {
    ...rest,
    recent,
    auxRows: value.auxRows ?? [],
    webRows: (value.webRows ?? []).map(row => ({ ...row, tool: row.tool ?? WEB_SEARCH_TOOL })),
    byProvider: value.byProvider ?? [],
    ...(contextHealthBySession !== undefined ? { contextHealthBySession } : {}),
    ...(validHourRates ? { hourRateRows } : {}),
    ...(!completeHourRates ? { requiresRebuild: true as const } : {}),
    // A missing provider dimension needs the rebuild, like the missing
    // session dimension: the aggregate rebuilds from the day files, so the
    // dimension backfills over the absorbed history. Reading it as an empty
    // dimension instead would serve a vendor table that is empty while the
    // totals stay whole — the two would no longer reconcile.
    ...(value.byProvider === undefined ? { requiresRebuild: true as const } : {}),
    ...(value.bySession === undefined ? { bySession: [], requiresRebuild: true as const } : {}),
  }
}

/**
 * Persist the rollup atomically (temp file + rename), so a crash mid-write
 * leaves either the old or the new rollup, never a torn one.
 * @param dir - the plugin's data directory.
 * @param rollup - the rollup to persist.
 */
export async function writeRollup(dir: string, rollup: RollupFile): Promise<void> {
  const target = join(dir, ROLLUP_FILE)
  rollupTmpSeq += 1
  const tmp = join(dir, `${TMP_FILE}.${String(process.pid)}.${String(rollupTmpSeq)}`)
  const sanitizedHealth = coerceContextHealthMap(rollup.contextHealthBySession)
  const { byHour, contextHealthBySession: _dropped, ...plain } = rollup
  const deriveHours = rollup.aggregateFormat === ROLLUP_AGGREGATE_FORMAT && !rollup.requiresRebuild && rollup.hourRateRows !== undefined
    && (rollup.hourRateRows.length > 0 || (rollup.byModel.length === 0 && !byHour?.length))
  const toWrite: RollupFile = {
    ...plain,
    ...(!deriveHours && byHour !== undefined ? { byHour } : {}),
    ...(sanitizedHealth !== undefined ? { contextHealthBySession: sanitizedHealth } : {}),
  }
  try {
    await writeFile(tmp, JSON.stringify(toWrite), 'utf8')
    await rename(tmp, target)
  } catch (error: unknown) {
    await unlink(tmp).catch(() => undefined)
    throw error
  }
}

/**
 * Patch one session's 6-scalar context health summary into an existing on-disk
 * rollup when one is present. Serialized via {@link withRollupLock} so
 * concurrent settlements never race with `buildSummary` or `invalidateSummary`.
 * No-op when `rollup.json` does not exist yet (same-day sessions persist
 * immediately through `SessionMetaStore` and merge once the rollup is written).
 */
export async function patchRollupContextHealth(
  dir: string,
  sessionId: string,
  summary: ContextHealthRollupSummary,
  logger: LoggerLike = consoleLogger,
): Promise<boolean> {
  if (sessionId === '') return false
  const clean = coerceContextHealthRollupSummary(summary)
  if (clean === null) return false
  return withRollupLock(dir, async () => {
    const rollup = await readRollup(dir, logger)
    if (rollup === null) return false
    const prev = rollup.contextHealthBySession?.[sessionId]
    const merged: ContextHealthRollupSummary = {
      ...clean,
      peakContextTokens: Math.max(prev?.peakContextTokens ?? 0, clean.peakContextTokens),
    }
    await writeRollup(dir, {
      ...rollup,
      contextHealthBySession: {
        ...(rollup.contextHealthBySession ?? {}),
        [sessionId]: merged,
      },
    })
    return true
  })
}
