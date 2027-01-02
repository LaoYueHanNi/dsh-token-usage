/**
 * Stats computation of the token-usage plugin: read the day files and fold
 * the records into totals, per-day rows, per-model rows, and a bounded recent
 * window — keeping one row per (day, model, rate identity) so every record
 * is billed at the rate its own timestamp resolved through (see
 * pricing.resolveRate). Frozen (pre-today) day files are served from the
 * on-disk rollup (see rollup.ts); only today's file is read on every call.
 * Pure aggregation lives apart from the file walk so the web route and tests
 * share one implementation.
 *
 * @module token-usage/stats
 */

import { canonicalName, costBucketsOf, ratesForKey, resolveRate } from './pricing.ts'
import type { PricingContext } from './pricing.ts'
import { modelKey } from './model-resolution.ts'
import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { fileDay, listDayFiles, readDayFile, readDayFileChecked } from './record-cache.ts'
import { consoleLogger, type LoggerLike } from './log.ts'
import type { AuxKind, UsageRecord, WebTool } from './usage-record.ts'
import { AUX_KINDS, effectiveModelOf, isWebTool, WEB_SEARCH_TOOL, WEB_TOOLS } from './usage-record.ts'
import { readRollup, withRollupLock, writeRollup, ROLLUP_FILE_NAME, ROLLUP_TMP_FILE_NAME, ROLLUP_AGGREGATE_FORMAT } from './rollup.ts'
import { buildGlobalToolAttributionOverview } from './tool-attribution.ts'
import type { RollupFile } from './rollup.ts'
import type { SessionMeta } from './session-meta.ts'
import type {
  AuxSummary,
  BucketCosts,
  ChildGroup,
  ChildTiming,
  ContextHealthRollupSummary,
  ContextHealthTriggerReason,
  CostedModelRow,
  CostedProviderRow,
  CostedSessionCell,
  CostedSummary,
  CostState,
  DisplayCurrency,
  GlobalAbnormalSessionRow,
  GlobalContextHealthOverview,
  GlobalExtraLossBucket,
  GlobalModelTrailSegment,
  ModelSwitchSegment,
  ModelProviderPerf,
  ModelProviderUsage,
  StatsScope,
  ModelPerf,
  ModelRates,
  PricingTable,
  RateKey,
  RequestAuxDetail,
  RequestPoint,
  ParentSessionRef,
  SessionAuxSummary,
  SessionUsageRow,
  SideConversationIdentity,
  SubagentIdentity,
  SubagentRoster,
  TokenSummary,
  UsageAuxRow,
  UsageDayRow,
  UsageHeatmapDay,
  UsageHourRateRow,
  UsageHourRow,
  UsageModelRow,
  UsageProviderRow,
  UsageRateRow,
  UsageSessionRow,
  UsageTotals,
  UsageWebRow,
  WebSearchSummary,
} from './wire.ts'
import { isProviderCostExcluded, MISSING_PROVIDER_KEY, resolveProviderCostMultiplier, UNPRICED_KEY } from './wire.ts'
import { mergeAuxDetails } from './trend-bucket.ts'

/** Bounded recent window length: only the newest records cross the wire. */
export const RECENT_LIMIT = 20

/**
 * Resolves the rate identity one record was billed at. The route builds this
 * from the pricing table (pricing.resolveRate over the record's model, time,
 * and input-side tokens); the neutral default leaves every record unpriced.
 */
export type RateResolver = (record: UsageRecord) => RateKey

/** Empty rollup used as the merge base when no rollup exists on disk yet. */
function emptyRollup(): RollupFile & TokenSummary {
  return { upto: '', total: emptyTotals(), byDay: [], byHour: [], hourRateRows: [], byModel: [], byProvider: [], rateRows: [], auxRows: [], bySession: [], webRows: [], recent: [] }
}

/** Zeroed totals; requests counts rows, the token buckets sum reported usage. */
export function emptyTotals(): UsageTotals {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    compactions: 0,
    failures: 0,
  }
}

/**
 * Add one totals row into another, field by field. `compactions` and
 * `failures` merge with a `?? 0` fallback so a legacy rollup (no key) folds
 * into new aggregates without NaN; `failuresByCode` merges key-wise with
 * the same absent-reads-as-empty rule; the performance accumulators follow
 * the same fallback (a legacy shape has no timing to contribute).
 */
function addTotals(target: UsageTotals, source: UsageTotals): void {
  target.requests += source.requests
  target.inputTokens += source.inputTokens
  target.outputTokens += source.outputTokens
  target.cacheReadTokens += source.cacheReadTokens
  target.cacheWriteTokens += source.cacheWriteTokens
  target.compactions = (target.compactions ?? 0) + (source.compactions ?? 0)
  target.failures = (target.failures ?? 0) + (source.failures ?? 0)
  const codes = source.failuresByCode
  if (codes !== undefined) {
    const merged = target.failuresByCode ?? {}
    for (const [code, count] of Object.entries(codes)) {
      merged[code] = (merged[code] ?? 0) + count
    }
    target.failuresByCode = merged
  }
  // Performance accumulators merge only when a side carries timing data —
  // a timing-less totals stays without the keys, so legacy rollups and
  // timing-free windows never grow zero-valued noise.
  if (source.perfLatencyMsSum !== undefined) {
    target.perfLatencyMsSum = (target.perfLatencyMsSum ?? 0) + source.perfLatencyMsSum
  }
  if (source.perfLatencyCount !== undefined) {
    target.perfLatencyCount = (target.perfLatencyCount ?? 0) + source.perfLatencyCount
  }
  if (source.perfStreamCount !== undefined) {
    target.perfStreamCount = (target.perfStreamCount ?? 0) + source.perfStreamCount
    target.perfStreamTpsSum = (target.perfStreamTpsSum ?? 0) + (source.perfStreamTpsSum ?? 0)
    target.perfStreamFirstMsSum = (target.perfStreamFirstMsSum ?? 0) + (source.perfStreamFirstMsSum ?? 0)
  }
  if (source.perfStreamOutputSum !== undefined) {
    target.perfStreamOutputSum = (target.perfStreamOutputSum ?? 0) + source.perfStreamOutputSum
  }
  if (source.perfStreamLatencyMsSum !== undefined) {
    target.perfStreamLatencyMsSum = (target.perfStreamLatencyMsSum ?? 0) + source.perfStreamLatencyMsSum
  }
}

/** Sort a day row map ascending by day, matching {@link summarizeRecords}. */
function dayRows(days: Map<string, UsageTotals>): UsageDayRow[] {
  return [...days.entries()]
    .map(([day, totals]) => ({ day, totals }))
    .sort((left, right) => left.day < right.day ? -1 : 1)
}

/** Sort a model row map by requests descending then model name, matching {@link summarizeRecords}. */
function modelRows(models: Map<string, UsageTotals>): UsageModelRow[] {
  return [...models.entries()]
    .map(([model, totals]) => ({ model, totals }))
    .sort((left, right) =>
      right.totals.requests - left.totals.requests || left.model.localeCompare(right.model))
}

/** Sort provider rows by requests descending then route key; the
 * unattributed group (`''`) always sinks to the bottom so named routes
 * lead the table whatever their volume. */
function providerRows(providers: Map<string, UsageTotals>): UsageProviderRow[] {
  return [...providers.entries()]
    .map(([provider, totals]) => ({ provider, totals }))
    .sort((left, right) =>
      (left.provider === '' ? 1 : 0) - (right.provider === '' ? 1 : 0)
        || right.totals.requests - left.totals.requests
        || left.provider.localeCompare(right.provider))
}

/** Deterministic rate-identity order: rule window, tier, slot. */
function compareKeys(left: RateKey, right: RateKey): number {
  return left.ruleStart - right.ruleStart || left.ruleEnd - right.ruleEnd
    || left.tier - right.tier || left.slot - right.slot
}

/** Sort rate rows day ascending, then model name, then route key, then rate identity. */
function rateRowsSorted(rows: Iterable<UsageRateRow>): UsageRateRow[] {
  return [...rows].sort((left, right) =>
    left.day < right.day ? -1 : left.day > right.day ? 1
      : left.model < right.model ? -1 : left.model > right.model ? 1
        : (left.provider ?? '') < (right.provider ?? '') ? -1 : (left.provider ?? '') > (right.provider ?? '') ? 1
          : compareKeys(left.rate, right.rate))
}

/** Map key of one (day or hour, model, rate, provider) cell; an absent provider is
 * the unattributed group, the same key an explicit `''` produces. */
function rateRowKey(period: string, model: string, rate: RateKey, provider = ''): string {
  return `${period}\n${model}\n${rateKeyText(rate)}\n${provider}`
}

/** Deterministic session-cell order: session id, day, model, route key, rate identity. */
function sessionRowsSorted(rows: Iterable<UsageSessionRow>): UsageSessionRow[] {
  return [...rows].sort((left, right) =>
    left.sessionId < right.sessionId ? -1 : left.sessionId > right.sessionId ? 1
      : left.day < right.day ? -1 : left.day > right.day ? 1
        : left.model < right.model ? -1 : left.model > right.model ? 1
          : (left.provider ?? '') < (right.provider ?? '') ? -1 : (left.provider ?? '') > (right.provider ?? '') ? 1
            : compareKeys(left.rate, right.rate))
}

/** Map key of one (sessionId, day, model, rate, provider) cell. */
function sessionRowKey(row: UsageSessionRow): string {
  return `${row.sessionId}\n${row.day}\n${row.model}\n${rateKeyText(row.rate)}\n${row.provider ?? ''}`
}

/** Text form of a rate identity for composite map keys. */
function rateKeyText(rate: RateKey): string {
  return `${rate.ruleStart}-${rate.ruleEnd}-${rate.tier}-${rate.slot}`
}

/** Fixed display order of the auxiliary kinds (the recorder vocabulary). */
const AUX_ORDER = new Map<AuxKind, number>(AUX_KINDS.map((kind, index) => [kind, index]))

/** Deterministic auxiliary-cell order: kind, day, model, route key, rate identity. */
function auxRowsSorted(rows: Iterable<UsageAuxRow>): UsageAuxRow[] {
  return [...rows].sort((left, right) =>
    (AUX_ORDER.get(left.auxKind) ?? 0) - (AUX_ORDER.get(right.auxKind) ?? 0)
      || (left.day < right.day ? -1 : left.day > right.day ? 1
        : left.model < right.model ? -1 : left.model > right.model ? 1
          : (left.provider ?? '') < (right.provider ?? '') ? -1 : (left.provider ?? '') > (right.provider ?? '') ? 1
            : compareKeys(left.rate, right.rate)))
}

/** Map key of one (kind, day, model, rate, provider) auxiliary cell. */
function auxRowKey(auxKind: AuxKind, day: string, model: string, rate: RateKey, provider = ''): string {
  return `${auxKind}\n${day}\n${model}\n${rateKeyText(rate)}\n${provider}`
}

/** Map key of one (day, model, tool) web-tool cell. */
function webRowKey(day: string, model: string, tool: WebTool): string {
  return `${day}\n${model}\n${tool}`
}

/** Deterministic web-cell order: day, tool, then model. */
function webRowsSorted(rows: Iterable<UsageWebRow>): UsageWebRow[] {
  return [...rows].sort((left, right) =>
    left.day < right.day ? -1 : left.day > right.day ? 1
      : left.tool < right.tool ? -1 : left.tool > right.tool ? 1
        : left.model < right.model ? -1 : left.model > right.model ? 1 : 0)
}

/** The recorded web tool of one record; a legacy or hand-built row defaults to search. */
function webToolOfRecord(record: UsageRecord): WebTool {
  return isWebTool(record.web?.tool) ? record.web.tool : WEB_SEARCH_TOOL
}

/** The auxiliary kind of one record; a hand-built aux row may omit it. */
function auxKindOfRecord(record: UsageRecord): AuxKind {
  return record.auxKind ?? 'other'
}

/** Smallest generation span (latency − first token) a request must show to
 * count as a streaming sample for the performance accumulators: a shorter
 * span means the response landed in one shot (non-streaming), and its
 * "speed" — thousands of tokens over a few ms — is pure noise. The request
 * pool's settled-speed gate shares the gate (request-details.ts), so one
 * threshold cannot drift between the model table and the request rows. */
export const PERF_STREAM_MIN_GEN_MS = 500

/**
 * Fold one record into totals; a record without provider usage still counts a
 * request, and a compaction record additionally counts the `compactions`
 * dimension (absent kind reads as a plain request). A failure record counts
 * only the `failures` dimension — it bills no tokens and never joins
 * `requests`, so the requests figure stays "successful requests" — and its
 * `failureCode` folds into the per-code breakdown the failure pill's
 * tooltip renders.
 *
 * A successful request with timing folds its end-to-end `latencyMs` into the
 * performance accumulators and increments the valid timing count, and
 * when its generation span marks it streaming (see
 * {@link PERF_STREAM_MIN_GEN_MS}) its tokens-per-second and first-token
 * latency join the streaming means too. Defensive guards on the recorder's
 * optional figures keep a malformed row out of the means.
 */
function addUsage(totals: UsageTotals, record: UsageRecord): void {
  if (record.kind === 'web') {
    // Only a metered search reaches the totals (summarizeRecords skips the
    // rest): its reported tokens fold in, and it counts the model rounds it
    // spent — at least one, since a usage figure implies a billed turn.
    const usage = record.usage
    if (usage === undefined) return
    totals.requests += Math.max(record.web?.rounds ?? 0, 1)
    totals.inputTokens += usage.inputTokens
    totals.outputTokens += usage.outputTokens
    if (usage.cacheReadTokens !== undefined) totals.cacheReadTokens += usage.cacheReadTokens
    if (usage.cacheWriteTokens !== undefined) totals.cacheWriteTokens += usage.cacheWriteTokens
    return
  }
  if (record.kind === 'failure' || record.failureCode !== undefined) {
    totals.failures = (totals.failures ?? 0) + 1
    const code = record.failureCode ?? 'UNKNOWN'
    const byCode = totals.failuresByCode ?? {}
    byCode[code] = (byCode[code] ?? 0) + 1
    totals.failuresByCode = byCode
    // Failures never increment `requests` or timing stats, but billed tokens
    // emitted before a refusal (e.g. CONTENT_REFUSED) still enter token/cost totals.
    const usage = record.usage
    if (usage === undefined) return
    totals.inputTokens += usage.inputTokens
    totals.outputTokens += usage.outputTokens
    if (usage.cacheReadTokens !== undefined) totals.cacheReadTokens += usage.cacheReadTokens
    if (usage.cacheWriteTokens !== undefined) totals.cacheWriteTokens += usage.cacheWriteTokens
    return
  }
  totals.requests += 1
  if (record.kind === 'compaction') {
    totals.compactions = (totals.compactions ?? 0) + 1
  }
  const latency = record.latencyMs
  if (typeof latency === 'number' && Number.isFinite(latency) && latency >= 0) {
    totals.perfLatencyMsSum = (totals.perfLatencyMsSum ?? 0) + latency
    totals.perfLatencyCount = (totals.perfLatencyCount ?? 0) + 1
    const first = record.firstTokenLatencyMs
    if (typeof first === 'number' && Number.isFinite(first) && first >= 0) {
      const genMs = latency - first
      const output = record.usage?.outputTokens ?? 0
      if (genMs >= PERF_STREAM_MIN_GEN_MS && output > 0) {
        totals.perfStreamTpsSum = (totals.perfStreamTpsSum ?? 0) + output / (genMs / 1000)
        totals.perfStreamFirstMsSum = (totals.perfStreamFirstMsSum ?? 0) + first
        totals.perfStreamOutputSum = (totals.perfStreamOutputSum ?? 0) + output
        totals.perfStreamLatencyMsSum = (totals.perfStreamLatencyMsSum ?? 0) + latency
        totals.perfStreamCount = (totals.perfStreamCount ?? 0) + 1
      }
    }
  }
  const usage = record.usage
  if (usage === undefined) return
  totals.inputTokens += usage.inputTokens
  totals.outputTokens += usage.outputTokens
  if (usage.cacheReadTokens !== undefined) totals.cacheReadTokens += usage.cacheReadTokens
  if (usage.cacheWriteTokens !== undefined) totals.cacheWriteTokens += usage.cacheWriteTokens
}

/** Local date key of a record time, matching the day-file naming convention. */
function dayKey(time: number): string {
  const date = new Date(time)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

/** Local `YYYY-MM-DDTHH` key of a record time, the byHour row key. */
function hourKey(time: number): string {
  const date = new Date(time)
  const hour = String(date.getHours()).padStart(2, '0')
  return `${dayKey(time)}T${hour}`
}

/** Map key of one (hour, model, provider) cell. */
function hourRowKey(hour: string, model: string, provider = ''): string {
  return `${hour}\n${model}\n${provider}`
}

function compareHourRows(left: UsageHourRow, right: UsageHourRow): number {
  return left.hour < right.hour ? -1 : left.hour > right.hour ? 1
    : left.model < right.model ? -1 : left.model > right.model ? 1
      : (left.provider ?? '') < (right.provider ?? '') ? -1 : (left.provider ?? '') > (right.provider ?? '') ? 1
        : 0
}

function hourRateRowsSorted(rows: Iterable<UsageHourRateRow>): UsageHourRateRow[] {
  return [...rows].sort((left, right) => compareHourRows(left, right) || compareKeys(left.rate, right.rate))
}

function foldHourRows(rows: Iterable<UsageHourRow>): UsageHourRow[] {
  const hours = new Map<string, UsageHourRow>()
  for (const { hour, model, provider, totals } of rows) {
    const key = hourRowKey(hour, model, provider)
    const cell = hours.get(key) ?? { hour, model, ...(provider ? { provider } : {}), totals: emptyTotals() }
    addTotals(cell.totals, totals)
    hours.set(key, cell)
  }
  return [...hours.values()].sort(compareHourRows)
}

/**
 * Fold records into the token summary shape, one rate row per (day, model,
 * rate identity) the resolver assigns. Every model-scoped dimension keys on
 * the record's effective model name ({@link effectiveModelOf}: the
 * provider-reported response model when present, the routed name otherwise),
 * so pricing resolution and canonical folding see the name the provider
 * itself reported. The recent window keeps the last {@link RECENT_LIMIT}
 * records in input order (day files are chronological) and then sorts them
 * by time descending.
 * @param records - parsed records in day-file order.
 * @param resolve - the rate resolver; defaults to leaving every record unpriced.
 * @returns totals, day rows, model rows, rate rows, and the recent window.
 */
export function summarizeRecords(records: readonly UsageRecord[], resolve: RateResolver = () => UNPRICED_KEY): TokenSummary {
  const total = emptyTotals()
  const days = new Map<string, UsageTotals>()
  const hourlyRated = new Map<string, UsageHourRateRow>()
  const models = new Map<string, UsageTotals>()
  const providers = new Map<string, UsageTotals>()
  const rated = new Map<string, UsageRateRow>()
  const aux = new Map<string, UsageAuxRow>()
  const sessions = new Map<string, UsageSessionRow>()
  const web = new Map<string, UsageWebRow>()
  const recent: UsageRecord[] = []
  for (const record of records) {
    const model = effectiveModelOf(record)
    const day = dayKey(record.time)
    // The web dimension keeps every recorded call as an invocation fact. Only
    // a search whose host reported tokens joins the request dimensions; an
    // unmetered one adds no request, token, day, model or session row, so an
    // unknown cost never reads as a free request.
    if (record.kind === 'web') {
      const tool = webToolOfRecord(record)
      const key = webRowKey(day, model, tool)
      const cell = web.get(key) ?? { day, model, tool, calls: 0, failures: 0 }
      cell.calls += 1
      if (record.web?.failed === true) cell.failures += 1
      web.set(key, cell)
      if (record.usage === undefined) continue
    }
    // Route key of the row; absent means pre-field history or an auxiliary
    // call whose route never landed in a session log — its own group (''),
    // never folded into a named provider.
    const provider = record.provider ?? ''
    addUsage(total, record)
    const dayTotals = days.get(day) ?? emptyTotals()
    addUsage(dayTotals, record)
    days.set(day, dayTotals)
    // The provider dimension keeps every record, attributed or not: request
    // counts must reconcile with the top line, and the unattributed group
    // is exactly the "cannot be split further" remainder.
    const providerTotals = providers.get(provider) ?? emptyTotals()
    addUsage(providerTotals, record)
    providers.set(provider, providerTotals)
    const rate = resolve(record)
    // An unattributed failure (`model === ''`) still folds into totals,
    // byDay, and rateRows (so a day-range filter keeps the count). It
    // stays out of byModel / byHour — a blank table row would pretend
    // we know the route. The session dimension keeps it too: request
    // counts must reconcile per session, and a failure belongs to its
    // session even when no model was ever observed.
    if (model !== '') {
      const hour = hourKey(record.time)
      const hourlyRateKey = rateRowKey(hour, model, rate, provider)
      const hourlyRateCell = hourlyRated.get(hourlyRateKey)
        ?? { hour, model, rate, ...(provider !== '' ? { provider } : {}), totals: emptyTotals() }
      addUsage(hourlyRateCell.totals, record)
      hourlyRated.set(hourlyRateKey, hourlyRateCell)
      const modelTotals = models.get(model) ?? emptyTotals()
      addUsage(modelTotals, record)
      models.set(model, modelTotals)
    }
    const rowKey = rateRowKey(day, model, rate, provider)
    const cell = rated.get(rowKey)
      ?? { day, model, rate, ...(provider !== '' ? { provider } : {}), totals: emptyTotals() }
    addUsage(cell.totals, record)
    rated.set(rowKey, cell)
    // Unowned auxiliary calls (the legacy Auto-review/translation shape)
    // never enter the per-session dimension. A host-attributed auxiliary
    // call, such as the current session-title request carrying sessionId,
    // does: the session view must reconcile every billable call it can prove.
    if (record.kind === 'aux') {
      const auxKind = auxKindOfRecord(record)
      const key = auxRowKey(auxKind, day, model, rate, provider)
      const auxCell = aux.get(key)
        ?? { auxKind, day, model, rate, ...(provider !== '' ? { provider } : {}), totals: emptyTotals() }
      addUsage(auxCell.totals, record)
      aux.set(key, auxCell)
    }
    if (record.kind !== 'aux' || record.sessionId !== '') {
      const sessionCell: UsageSessionRow = {
        sessionId: record.sessionId,
        day,
        model,
        rate,
        ...(provider !== '' ? { provider } : {}),
        lastTime: record.time,
        totals: emptyTotals(),
      }
      const sessionKey = sessionRowKey(sessionCell)
      const folded = sessions.get(sessionKey) ?? sessionCell
      addUsage(folded.totals, record)
      sessions.set(sessionKey, folded)
      if (record.time > folded.lastTime) folded.lastTime = record.time
    }
    // Search calls are tool invocations, not model requests: they never enter
    // the request pool / latest-request window.
    if (record.kind !== 'web') {
      if (recent.length === RECENT_LIMIT) recent.shift()
      recent.push(record)
    }
  }
  const byDay: UsageDayRow[] = dayRows(days)
  const hourRateRows = hourRateRowsSorted(hourlyRated.values())
  const byModel: UsageModelRow[] = modelRows(models)
  const byProvider: UsageProviderRow[] = providerRows(providers)
  recent.sort((left, right) => right.time - left.time)
  return {
    total,
    byDay,
    byHour: foldHourRows(hourRateRows),
    hourRateRows,
    byModel,
    byProvider,
    rateRows: rateRowsSorted(rated.values()),
    auxRows: auxRowsSorted(aux.values()),
    webRows: webRowsSorted(web.values()),
    bySession: sessionRowsSorted(sessions.values()),
    recent,
  }
}

/**
 * Keep only the records owned by one of the listed sessions. The rollup
 * carries no session dimension (its rows are (day, model, rate) cells), so a
 * session-scoped read cannot reuse it and must fold the filtered raw records
 * instead — cheap in practice (the JSONL day files are a few hundred KB) and
 * only triggered by per-session fetches (view switches), never the settings
 * page's whole-log read.
 * @param records - parsed records in day-file order.
 * @param sessionIds - the sessions whose requests stay; [] yields no records.
 * @returns the records owned by those sessions, in the original order.
 */
export function filterRecordsBySessions(
  records: readonly UsageRecord[],
  sessionIds: readonly string[],
): UsageRecord[] {
  const wanted = new Set(sessionIds)
  return records.filter(record => wanted.has(record.sessionId))
}

/**
 * Fold first-token latency and decode throughput over a set of records into
 * the same buckets the framework's `sessionStats` projection uses. Unlike
 * the projection this sees only requests the plugin recorded — no
 * pre-install history — which is what a per-child breakdown can honestly
 * report for sessions the runtime mirror no longer retains.
 *
 * A record contributes only when it carries a first-token figure, a positive
 * output token count and a positive decode window; a whole-body (non-streaming)
 * response with no first token must not fabricate an enormous tok/s. The
 * exact `attemptTiming.firstTokenAt → settledAt` clock wins over the legacy
 * `latencyMs - firstTokenLatencyMs` estimate when both exist.
 * @param records - the scoped records (already filtered to one child group).
 * @returns the summed buckets, or undefined when no record qualified.
 */
export function aggregateRequestTiming(
  records: readonly UsageRecord[],
): ChildTiming | undefined {
  let ttftMs = 0
  let ttftSteps = 0
  let decodeMs = 0
  let decodeTokens = 0
  for (const record of records) {
    if (record.kind === 'failure' || record.kind === 'web' || record.failureCode !== undefined) continue
    const firstToken = record.firstTokenLatencyMs
    const output = record.usage?.outputTokens ?? 0
    if (firstToken === undefined || !Number.isFinite(firstToken) || firstToken < 0) continue
    if (!Number.isFinite(output) || output <= 0) continue
    const clock = record.attemptTiming
    const genMs = clock?.firstTokenAt !== undefined
      ? clock.settledAt - clock.firstTokenAt
      : record.latencyMs !== undefined ? record.latencyMs - firstToken : undefined
    if (genMs === undefined || !Number.isFinite(genMs) || genMs <= 0) continue
    ttftMs += firstToken
    ttftSteps += 1
    decodeMs += genMs
    decodeTokens += output
  }
  return ttftSteps > 0 ? { ttftMs, ttftSteps, decodeMs, decodeTokens } : undefined
}

/** Inclusive day-range bounds derived from optional day keys; the window
 * covers `[from 00:00, to 23:59:59.999]` local time on the boundary days. */
export interface DayRangeFilter {
  /** Inclusive lower bound, epoch ms; undefined when unconstrained. */
  start?: number
  /** Inclusive upper bound (with the day's millisecond span folded in), epoch ms. */
  end?: number
  /** Selected model id (or a priced alias of it); undefined matches any model. */
  model?: string
  /** Alias → modelId map; when present, `model` matches the whole priced family. */
  canonical?: ReadonlyMap<string, string>
  /** Selected provider route key (or {@link MISSING_PROVIDER_KEY}); undefined matches any provider. */
  provider?: string
}

/**
 * Whether `name` belongs to the selected model under an optional canonical
 * map: priced aliases of the same feed row match each other and the
 * modelId; an unpriced name matches only itself.
 */
function matchesModel(
  name: string,
  selected: string | undefined,
  canonical?: ReadonlyMap<string, string>,
): boolean {
  return selected === undefined || modelKey(canonicalName(name, canonical)) === modelKey(canonicalName(selected, canonical))
}

/**
 * Whether a record or cell provider route key matches the selected provider
 * filter. Empty / undefined selects all providers; {@link MISSING_PROVIDER_KEY}
 * selects records lacking a provider route key.
 */
export function matchesProvider(
  recordProvider: string | undefined,
  selected: string | undefined,
): boolean {
  if (selected === undefined || selected === '') return true
  if (selected === MISSING_PROVIDER_KEY) return recordProvider === undefined || recordProvider === ''
  return recordProvider === selected
}

/**
 * Derive the half-open day-range bounds from optional `YYYY-MM-DD` keys. A
 * missing key leaves that side unbounded; the upper bound inherits the day's
 * full millisecond span (the day-key convention used everywhere else).
 * @param from - first day key (`YYYY-MM-DD`), inclusive; '' ignores both ends.
 * @param to - last day key (`YYYY-MM-DD`), inclusive.
 * @param model - selected model id (or alias); undefined matches any model.
 * @param canonical - alias → modelId map so a priced family matches as one.
 * @param provider - selected provider route key (or {@link MISSING_PROVIDER_KEY}); undefined matches any provider.
 * @returns the bounds (every field may be undefined).
 */
export function dayRangeFilter(
  from?: string,
  to?: string,
  model?: string,
  canonical?: ReadonlyMap<string, string>,
  provider?: string,
): DayRangeFilter {
  const filter: DayRangeFilter = {}
  if (from !== undefined && from !== '') filter.start = dayStart(from)
  if (to !== undefined && to !== '') filter.end = dayStart(to) + 86_399_999
  if (model !== undefined && model !== '') filter.model = model
  if (canonical !== undefined) filter.canonical = canonical
  if (provider !== undefined && provider !== '') filter.provider = provider
  return filter
}

/**
 * Combine a day-range filter with a session-id filter. The session ids are
 * applied first (cheap, preroll), the day-range second (per-record); the
 * model id and provider key, if any, are per-record too. Returns the records passing all.
 * @param records - parsed records in chronological order.
 * @param sessions - the session ids whose records stay; undefined skips that
 * dimension.
 * @param range - the day-range + model + provider filter; undefined skips every dimension.
 */
export function filterRecordsByRange(
  records: readonly UsageRecord[],
  sessions: readonly string[] | undefined,
  range: DayRangeFilter = {},
): UsageRecord[] {
  const wanted = sessions !== undefined ? new Set(sessions) : undefined
  const { start, end, model, canonical, provider } = range
  return records.filter(record =>
    (wanted === undefined || wanted.has(record.sessionId))
    && (start === undefined || record.time >= start)
    && (end === undefined || record.time <= end)
    // The model filter matches the effective name (response model first),
    // the same key every aggregated dimension groups under.
    && matchesModel(effectiveModelOf(record), model, canonical)
    && matchesProvider(record.provider, provider))
}

/**
 * The per-request token series of a record set, in time order — one point
 * per request, so a 55-request session plots 55 points. Failed requests are
 * excluded: they carry no token figure, and a zero-token point per failure
 * would only sawtooth the curve. The conversation view tab draws this at
 * request granularity; the settings page's hourly aggregation is unchanged
 * (this field is session-scope only).
 * @param records - the scoped records (day-file order is chronological).
 * @param from - optional inclusive day key; the series keeps those requests.
 * @param to - optional inclusive day key.
 * @param model - optional selected model id (or a priced alias of it).
 * @param canonical - alias → modelId map so a priced family matches as one.
 * @returns one point per kept request, in the original time order.
 */
/** Session request series split between all non-web calls and main-conversation
 * calls only (with nearby auxiliary bypass calls folded onto `auxDetails`). */
export interface SplitRequestSeries {
  all: RequestPoint[]
  main: RequestPoint[]
  auxSummary?: SessionAuxSummary
}

function foldNearestIndex(points: readonly RequestPoint[], targetTime: number): number {
  let best = 0
  let bestDiff = Math.abs(points[0]!.time - targetTime)
  for (let i = 1; i < points.length; i += 1) {
    const diff = Math.abs(points[i]!.time - targetTime)
    if (diff < bestDiff) {
      bestDiff = diff
      best = i
    }
  }
  return best
}

/**
 * Compute both the complete non-web request series (`all`, carrying `isAux`
 * markers on bypass calls) and the main-conversation-only series (`main`,
 * excluding `kind === 'aux'` bars while folding each bypass call onto the
 * temporally nearest main point's `auxDetails`).
 */
export function requestSeriesSplitOf(
  records: readonly UsageRecord[],
  from?: string,
  to?: string,
  model?: string,
  canonical?: ReadonlyMap<string, string>,
  pricing?: PricingContext,
  excludedCostProviders?: ReadonlySet<string>,
  providerCostMultipliers?: ReadonlyMap<string, number>,
): SplitRequestSeries {
  const kept = filterRecordsByRange(records, undefined, dayRangeFilter(from, to, model, canonical))
    // Web searches are tool invocations, not conversation requests: their
    // model rounds belong to the totals, never to the request series.
    .filter(record => record.kind !== 'web')
  const all: RequestPoint[] = []
  const main: RequestPoint[] = []
  const failureTimes: number[] = []
  const auxEvents: { time: number; detail: RequestAuxDetail }[] = []
  let auxCount = 0
  let auxTokens = 0
  let auxCost = 0
  let hasAuxCost = false

  for (const record of kept) {
    const isFailure = record.kind === 'failure' || record.failureCode !== undefined
    if (isFailure && record.usage === undefined) {
      failureTimes.push(record.time)
      continue
    }
    const usage = record.usage
    const inputTokens = usage?.inputTokens ?? 0
    const outputTokens = usage?.outputTokens ?? 0
    const cacheReadTokens = usage?.cacheReadTokens ?? 0
    const cacheWriteTokens = usage?.cacheWriteTokens ?? 0
    const tokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
    const rawModel = effectiveModelOf(record)
    const resolvedModel = rawModel !== '' ? canonicalName(rawModel, canonical ?? new Map()) : ''
    let cost: number | undefined
    let costBuckets: BucketCosts | undefined
    let isPeak = false
    const costExcluded = isProviderCostExcluded(record.provider, excludedCostProviders)
    const multiplier = resolveProviderCostMultiplier(record.provider, excludedCostProviders, providerCostMultipliers)
    if (pricing !== undefined && pricing.available) {
      if (costExcluded) {
        cost = 0
        costBuckets = { inputCost: 0, outputCost: 0, cacheReadCost: 0, cacheWriteCost: 0 }
      } else {
        const rules = rawModel !== '' ? pricing.ratesForModel(rawModel, record.provider) : undefined
        if (rules !== undefined && usage !== undefined) {
          const contextTokens = inputTokens + cacheReadTokens + cacheWriteTokens
          const resolved = resolveRate(rules, record.time, contextTokens)
          isPeak = resolved.key.slot >= 0
          costBuckets = scaleBucketCosts(costBucketsOf({
            requests: 1,
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
          }, resolved.prices), multiplier)
          cost = costBuckets.inputCost + costBuckets.outputCost + costBuckets.cacheReadCost + costBuckets.cacheWriteCost
        } else {
          cost = 0
          costBuckets = { inputCost: 0, outputCost: 0, cacheReadCost: 0, cacheWriteCost: 0 }
        }
      }
    }
    const basePoint: RequestPoint = {
      time: record.time,
      tokens,
      ...(usage !== undefined
        ? { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }
        : {}),
      ...(cost !== undefined ? { cost } : {}),
      ...(costBuckets !== undefined ? costBuckets : {}),
      ...(isPeak && cost !== undefined && cost > 0 ? { peakCost: cost } : {}),
      ...(isPeak ? { peak: true as const } : {}),
      ...(isFailure ? { failures: 1 } : {}),
      ...(record.kind === 'compaction' ? { compactions: 1 } : {}),
      ...(resolvedModel !== '' ? { models: [resolvedModel] } : {}),
    }
    if (record.kind === 'aux') {
      const kind = auxKindOfRecord(record)
      const detail: RequestAuxDetail = {
        kind,
        count: 1,
        tokens,
        ...(cost !== undefined ? { cost } : {}),
      }
      all.push({
        ...basePoint,
        isAux: true,
        auxKind: kind,
        auxDetails: [detail],
      })
      auxEvents.push({ time: record.time, detail })
      auxCount += 1
      auxTokens += tokens
      if (cost !== undefined) {
        auxCost += cost
        hasAuxCost = true
      }
    } else {
      all.push({ ...basePoint })
      main.push({ ...basePoint })
    }
  }

  // Fold zero-usage failed attempts onto the temporally nearest plotted point.
  if (failureTimes.length > 0) {
    if (all.length > 0) {
      for (const failTime of failureTimes) {
        const idx = foldNearestIndex(all, failTime)
        all[idx]!.failures = (all[idx]!.failures ?? 0) + 1
      }
    }
    if (main.length > 0) {
      for (const failTime of failureTimes) {
        const idx = foldNearestIndex(main, failTime)
        main[idx]!.failures = (main[idx]!.failures ?? 0) + 1
      }
    }
  }

  // Fold auxiliary bypass calls onto the temporally nearest main-conversation
  // point so baseline diamond markers and hover cards retain full visibility.
  if (main.length > 0 && auxEvents.length > 0) {
    for (const event of auxEvents) {
      const idx = foldNearestIndex(main, event.time)
      const current = main[idx]!.auxDetails !== undefined ? [...main[idx]!.auxDetails!] : undefined
      const merged = mergeAuxDetails(current, [event.detail])
      if (merged !== undefined) main[idx]!.auxDetails = merged
    }
  }

  return {
    all,
    main,
    ...(auxCount > 0
      ? {
          auxSummary: {
            count: auxCount,
            tokens: auxTokens,
            ...(hasAuxCost ? { cost: auxCost } : {}),
          },
        }
      : {}),
  }
}

export function requestSeriesOf(
  records: readonly UsageRecord[],
  from?: string,
  to?: string,
  model?: string,
  canonical?: ReadonlyMap<string, string>,
  pricing?: PricingContext,
  excludedCostProviders?: ReadonlySet<string>,
  providerCostMultipliers?: ReadonlyMap<string, number>,
): RequestPoint[] {
  return requestSeriesSplitOf(records, from, to, model, canonical, pricing, excludedCostProviders, providerCostMultipliers).all
}

/**
 * Merge two summaries into one: totals and model rows add up, day rows fold
 * by day key (a same-day record set landing in a later file must join the
 * earlier bucket, never replace it), rate rows fold by their (day, model,
 * rate) key, and the recent window keeps the newest {@link RECENT_LIMIT}
 * records across both sides. Order-independent and associative: merging
 * partial summaries equals summarizing the concatenated records.
 * @param left - one partial summary.
 * @param right - the other partial summary.
 * @returns the folded summary.
 */
export function mergeSummaries(
  left: TokenSummary,
  right: TokenSummary,
): TokenSummary {
  const total = emptyTotals()
  addTotals(total, left.total)
  addTotals(total, right.total)
  const days = new Map<string, UsageTotals>()
  const hourlyRated = (left.byHour.length > 0 && !left.hourRateRows?.length)
    || (right.byHour.length > 0 && !right.hourRateRows?.length)
    ? undefined
    : new Map<string, UsageHourRateRow>()
  const models = new Map<string, UsageTotals>()
  const providers = new Map<string, UsageTotals>()
  const rated = new Map<string, UsageRateRow>()
  const aux = new Map<string, UsageAuxRow>()
  const web = new Map<string, UsageWebRow>()
  const sessions = new Map<string, UsageSessionRow>()
  for (const row of [...left.byDay, ...right.byDay]) {
    const day = days.get(row.day) ?? emptyTotals()
    addTotals(day, row.totals)
    days.set(row.day, day)
  }
  if (hourlyRated !== undefined) {
    for (const row of [...left.hourRateRows ?? [], ...right.hourRateRows ?? []]) {
      const key = rateRowKey(row.hour, row.model, row.rate, row.provider)
      const cell = hourlyRated.get(key) ?? { ...row, totals: emptyTotals() }
      addTotals(cell.totals, row.totals)
      hourlyRated.set(key, cell)
    }
  }
  for (const row of [...left.byModel, ...right.byModel]) {
    const model = models.get(row.model) ?? emptyTotals()
    addTotals(model, row.totals)
    models.set(row.model, model)
  }
  for (const row of [...left.rateRows, ...right.rateRows]) {
    const key = rateRowKey(row.day, row.model, row.rate, row.provider)
    const cell = rated.get(key)
      ?? { day: row.day, model: row.model, rate: row.rate, ...(row.provider !== undefined && row.provider !== '' ? { provider: row.provider } : {}), totals: emptyTotals() }
    addTotals(cell.totals, row.totals)
    rated.set(key, cell)
  }
  // The provider dimension has ONE source of truth: the rate rows. Folding
  // the two sides' `byProvider` arrays instead would let a legacy-shaped
  // side (a rollup written before the dimension existed) contribute to
  // `total` and `rateRows` while staying out of the provider dimension —
  // the vendor table would then disagree with the top line, and adding a
  // date filter (which rebuilds from the rate rows) would show a different
  // table for the same data. Every record reaches a rate row (see
  // `summarizeRecords`), so folding the rate rows reproduces the provider
  // groups exactly, including the unattributed remainder.
  for (const cell of rated.values()) {
    const provider = cell.provider ?? ''
    const perProvider = providers.get(provider) ?? emptyTotals()
    addTotals(perProvider, cell.totals)
    providers.set(provider, perProvider)
  }
  // `?? []`: a hand-built or legacy-shaped summary without the auxiliary
  // dimension folds as if it had none (on-disk rollups are normalized when
  // read, so only in-memory shapes need the leniency).
  for (const row of [...(left.auxRows ?? []), ...(right.auxRows ?? [])]) {
    const provider = row.provider ?? ''
    const key = auxRowKey(row.auxKind, row.day, row.model, row.rate, provider)
    const cell = aux.get(key)
      ?? { auxKind: row.auxKind, day: row.day, model: row.model, rate: row.rate, ...(provider !== '' ? { provider } : {}), totals: emptyTotals() }
    addTotals(cell.totals, row.totals)
    aux.set(key, cell)
  }
  // `?? []`: a hand-built or legacy-shaped summary without the web-search
  // dimension folds as if it had none (on-disk rollups written before the
  // dimension existed carry no search rows, so nothing is lost).
  for (const row of [...(left.webRows ?? []), ...(right.webRows ?? [])]) {
    const tool = isWebTool(row.tool) ? row.tool : WEB_SEARCH_TOOL
    const key = webRowKey(row.day, row.model, tool)
    const cell = web.get(key) ?? { day: row.day, model: row.model, tool, calls: 0, failures: 0 }
    cell.calls += row.calls
    cell.failures += row.failures
    web.set(key, cell)
  }
  // `?? []`: a hand-built or legacy-shaped summary without the session
  // dimension folds as if it had none — on-disk rollups fail validation
  // instead (isRollupFile), so this leniency only serves in-memory shapes.
  for (const row of [...(left.bySession ?? []), ...(right.bySession ?? [])]) {
    const key = sessionRowKey(row)
    const cell = sessions.get(key)
      ?? { ...row, totals: emptyTotals() }
    addTotals(cell.totals, row.totals)
    if (row.lastTime > cell.lastTime) cell.lastTime = row.lastTime
    sessions.set(key, cell)
  }
  const recent = [...left.recent, ...right.recent]
    .sort((a, b) => b.time - a.time)
    .slice(0, RECENT_LIMIT)
  const hourRateRows = hourlyRated !== undefined ? hourRateRowsSorted(hourlyRated.values()) : undefined
  return {
    total,
    byDay: dayRows(days),
    byHour: foldHourRows(hourRateRows ?? [...left.byHour, ...right.byHour]),
    ...(hourRateRows !== undefined ? { hourRateRows } : {}),
    byModel: modelRows(models),
    byProvider: providerRows(providers),
    rateRows: rateRowsSorted(rated.values()),
    auxRows: auxRowsSorted(aux.values()),
    webRows: webRowsSorted(web.values()),
    bySession: sessionRowsSorted(sessions.values()),
    recent,
  }
}

/** Local-midnight epoch of a day key, matching the day-file convention. */
function dayStart(day: string): number {
  const [year, month, date] = day.split('-').map(Number)
  return new Date(year!, month! - 1, date!).getTime()
}

/**
 * Re-aggregate a summary under an optional inclusive day range and model
 * filter, drawing every dimension from the rate rows so no file is reread.
 * The recent window filters on its record timestamps
 * ([from 00:00, to 23:59:59.999] local). No filters returns the input as-is.
 * With a canonical map, `model` matches the priced family (the modelId and
 * every identified name of the same feed row); unpriced full names ignore case.
 * byModel rows stay keyed by the effective name (response model when the
 * adapter reported one, the routed name otherwise) — {@link attachCosts}
 * folds them.
 * @param summary - the unfiltered summary.
 * @param from - first day key (`YYYY-MM-DD`), inclusive.
 * @param to - last day key (`YYYY-MM-DD`), inclusive.
 * @param model - selected model id (or a priced alias of it).
 * @param canonical - alias → modelId map so a priced family matches as one.
 * @returns the filtered summary.
 */
export function filterSummary(
  summary: TokenSummary & { dataDir: string },
  from?: string,
  to?: string,
  model?: string,
  canonical?: ReadonlyMap<string, string>,
  provider?: string,
): TokenSummary & { dataDir: string } {
  const activeProvider = provider !== undefined && provider !== '' ? provider : undefined
  if (from === undefined && to === undefined && model === undefined && activeProvider === undefined) return summary
  const rows = summary.rateRows.filter(row =>
    (from === undefined || row.day >= from)
    && (to === undefined || row.day <= to)
    && matchesModel(row.model, model, canonical)
    && matchesProvider(row.provider, activeProvider))
  // Hour rows filter on their day prefix (the `YYYY-MM-DD` part of the key).
  const matchesHour = (row: UsageHourRow): boolean =>
    (from === undefined || row.hour.slice(0, 10) >= from)
    && (to === undefined || row.hour.slice(0, 10) <= to)
    && matchesModel(row.model, model, canonical)
    && matchesProvider(row.provider, activeProvider)
  const byHour = summary.byHour.filter(matchesHour)
  const hourRateRows = summary.hourRateRows?.filter(matchesHour)
  // Session cells keep the same granule the rate rows carry (day × model ×
  // rate per session), so the filtered fold stays the exact source the cost
  // layer bills from — same pattern as `rows`, one dimension wider.
  const bySession = summary.bySession.filter(row =>
    (from === undefined || row.day >= from)
    && (to === undefined || row.day <= to)
    && matchesModel(row.model, model, canonical)
    && matchesProvider(row.provider, activeProvider))
  // The auxiliary cells follow the same date/model/provider filter as the rate rows:
  // a filter selects the bypass calls that ran on that slice too, so
  // the runtime-overhead block reconciles with the filtered totals.
  const auxRows = summary.auxRows.filter(row =>
    (from === undefined || row.day >= from)
    && (to === undefined || row.day <= to)
    && matchesModel(row.model, model, canonical)
    && matchesProvider(row.provider, activeProvider))
  // Web-search cells carry no provider route key; when filtering by a specific
  // provider, omit unattributed web rows so counts do not leak across providers.
  const webRows = activeProvider !== undefined
    ? []
    : (summary.webRows ?? []).filter(row =>
      (from === undefined || row.day >= from)
      && (to === undefined || row.day <= to)
      && matchesModel(row.model, model, canonical))
  const total = emptyTotals()
  const days = new Map<string, UsageTotals>()
  const models = new Map<string, UsageTotals>()
  const providers = new Map<string, UsageTotals>()
  for (const row of rows) {
    addTotals(total, row.totals)
    const day = days.get(row.day) ?? emptyTotals()
    addTotals(day, row.totals)
    days.set(row.day, day)
    if (row.model !== '') {
      const perModel = models.get(row.model) ?? emptyTotals()
      addTotals(perModel, row.totals)
      models.set(row.model, perModel)
    }
    const rowProvider = row.provider ?? ''
    const perProvider = providers.get(rowProvider) ?? emptyTotals()
    addTotals(perProvider, row.totals)
    providers.set(rowProvider, perProvider)
  }
  const recent = filterRecordsByRange(summary.recent, undefined, dayRangeFilter(from, to, model, canonical, activeProvider))
  return { dataDir: summary.dataDir, total, byDay: dayRows(days), byHour,
    ...(hourRateRows !== undefined ? { hourRateRows } : {}), byModel: modelRows(models), byProvider: providerRows(providers), rateRows: rateRowsSorted(rows), auxRows: auxRowsSorted(auxRows), webRows: webRowsSorted(webRows), bySession, recent }
}

/** Available cached session cells retain usage even if raw history is lost.
 * Hourly/request timestamps cannot be recovered from these cells. */
export function summaryForSessions(summary: TokenSummary, sessionIds: readonly string[]): TokenSummary {
  const wanted = new Set(sessionIds)
  const bySession = summary.bySession.filter(row => wanted.has(row.sessionId))
  const total = emptyTotals()
  const days = new Map<string, UsageTotals>()
  const models = new Map<string, UsageTotals>()
  const providers = new Map<string, UsageTotals>()
  const rated = new Map<string, UsageRateRow>()
  for (const row of bySession) {
    addTotals(total, row.totals)
    const day = days.get(row.day) ?? emptyTotals()
    addTotals(day, row.totals); days.set(row.day, day)
    if (row.model !== '') {
      const model = models.get(row.model) ?? emptyTotals()
      addTotals(model, row.totals); models.set(row.model, model)
    }
    const provider = row.provider ?? ''
    const perProvider = providers.get(provider) ?? emptyTotals()
    addTotals(perProvider, row.totals); providers.set(provider, perProvider)
    const key = rateRowKey(row.day, row.model, row.rate, provider)
    const cell = rated.get(key) ?? { day: row.day, model: row.model, rate: row.rate, ...(provider !== '' ? { provider } : {}), totals: emptyTotals() }
    addTotals(cell.totals, row.totals); rated.set(key, cell)
  }
  return { total, byDay: dayRows(days), byHour: [], byModel: modelRows(models), byProvider: providerRows(providers), rateRows: rateRowsSorted(rated.values()), auxRows: [], webRows: [], bySession,
    recent: summary.recent.filter(row => wanted.has(row.sessionId)) }
}

/**
 * Derive the model card's performance means from one folded totals row:
 * decode speed, effective (first-token-inclusive) speed and first token over
 * the streaming samples, end-to-end latency over successful requests with
 * valid timing only. No streaming samples (or no timed requests at all)
 * yields `undefined` — the row renders 「无计时数据」 rather than a fabricated
 * mean.
 */
function perfOf(totals: UsageTotals): ModelPerf | undefined {
  const samples = totals.perfStreamCount ?? 0
  const latencySum = totals.perfLatencyMsSum
  const timedRequests = totals.perfLatencyCount ?? 0
  if (samples <= 0 || timedRequests <= 0 || latencySum === undefined) return undefined
  // Effective speed folds the first-token wait back in: over the same
  // streaming samples, total output tokens ÷ total elapsed time (first token
  // + generation). Legacy totals without the two sums keep only the
  // decode-only mean and let the client fall back to it.
  const streamedOutput = totals.perfStreamOutputSum
  const streamedLatency = totals.perfStreamLatencyMsSum
  const effectiveTokensPerSec = streamedOutput !== undefined && streamedLatency !== undefined && streamedLatency > 0
    ? streamedOutput / (streamedLatency / 1000)
    : undefined
  return {
    tokensPerSec: (totals.perfStreamTpsSum ?? 0) / samples,
    ...(effectiveTokensPerSec !== undefined ? { effectiveTokensPerSec } : {}),
    firstTokenMs: (totals.perfStreamFirstMsSum ?? 0) / samples,
    latencyMs: latencySum / timedRequests,
    timedRequests,
    samples,
  }
}

function emptyBucketCosts(): BucketCosts {
  return { inputCost: 0, outputCost: 0, cacheReadCost: 0, cacheWriteCost: 0 }
}

function addBucketCosts(target: BucketCosts, source: BucketCosts): void {
  target.inputCost += source.inputCost
  target.outputCost += source.outputCost
  target.cacheReadCost += source.cacheReadCost
  target.cacheWriteCost += source.cacheWriteCost
}

function scaleBucketCosts(buckets: BucketCosts, multiplier: number): BucketCosts {
  if (multiplier === 1) return buckets
  return {
    inputCost: buckets.inputCost * multiplier,
    outputCost: buckets.outputCost * multiplier,
    cacheReadCost: buckets.cacheReadCost * multiplier,
    cacheWriteCost: buckets.cacheWriteCost * multiplier,
  }
}

function totalBucketCost(buckets: BucketCosts): number {
  return buckets.inputCost + buckets.outputCost + buckets.cacheReadCost + buckets.cacheWriteCost
}

/**
 * Attach the cost layer to a token-only summary: each rate row is priced at
 * the prices its rate identity resolves to under the current table, folded
 * into per-model costs, the total, the unpriced model list, and the table
 * itself. Purely additive — totals, day rows, and the recent window are
 * returned untouched, so the token aggregation (and the rollup format)
 * never carries currency. Stored identities must match the current context.
 *
 * With a canonical map, byModel rows and the aux per-kind detail lines that
 * hit the same feed model (the modelId or any of its aliases) fold onto that
 * modelId; unpriced names group by their complete case-insensitive name,
 * retaining display spelling. rateRows / byHour / bySession keep the
 * effective name (response model when the adapter reported one, the routed
 * name otherwise) so a later pricing update can regroup without rebuild.
 * @param summary - the aggregated summary (build or filtered).
 * @param pricing - the active pricing table.
 * @param canonical - alias → modelId map; empty / omitted leaves raw names.
 * @returns the same summary plus the cost fields.
 */
export function attachCosts(
  summary: TokenSummary & { dataDir: string; costState?: CostState },
  pricing: PricingTable,
  canonical: ReadonlyMap<string, string> = new Map(),
  context?: PricingContext,
  excludedCostProviders?: ReadonlySet<string>,
  providerCostMultipliers?: ReadonlyMap<string, number>,
): CostedSummary {
  const requestedCostState = summary.costState
    ?? (context?.available === false ? 'pricing-unavailable' : 'ready')
  const costState = requestedCostState === 'ready' && summary.byHour.length > 0 && !summary.hourRateRows?.length
    ? 'history-incomplete'
    : requestedCostState
  const rulesOf = (name: string, provider?: string): ModelRates | undefined => costState !== 'ready' ? undefined
    : context !== undefined ? context.ratesForModel(name, provider) : pricing[name]
  const costs = new Map<string, number>()
  const modelExcludedCosts = new Map<string, number>()
  const pricedExcludedModelKeys = new Set<string>()
  const billedModelKeys = new Set<string>()
  const unpricedModelKeys = new Set<string>()
  const pricedModelProvider = new Map<string, string>()
  const excludedModelKeys = new Set<string>()
  const dayCosts = new Map<string, number>()
  const dayBucketCosts = new Map<string, BucketCosts>()
  const dayPeakCosts = new Map<string, number>()
  const dayCacheSavedCosts = new Map<string, number>()
  const modelCacheSavedCosts = new Map<string, number>()
  const providerCosts = new Map<string, number>()
  const providerCacheSavedCosts = new Map<string, number>()
  const providerExcludedCosts = new Map<string, number>()
  const pricedExcludedProviders = new Set<string>()
  const excludedProvidersInWindow = new Set<string>()
  const bucketCosts = emptyBucketCosts()
  let totalCost = 0
  let cacheSavedCost = 0
  let excludedCost = 0
  let peakCost = 0
  let offPeakCost = 0
  let peakRequests = 0
  let peakTokens = 0
  let offPeakSaving = 0
  // Provider performance splits: byModel folds every route's timing
  // accumulators into one mean, while the model card's speed view wants each
  // (canonical model, route key) cell on its own. Every rate row already
  // carries its provider and the performance accumulators, so the split is
  // derived here with the same canonical folding (and rides every summary
  // source — summarize, merge, filter and session refolds). Only successful
  // requests contribute a cell: a failure-only route has no performance
  // figure to show and would just add an empty subrow.
  const modelProviderTotals = new Map<string, {
    model: string
    provider: string
    totals: UsageTotals
    cost: number
    excludedCost: number
    unpriced: boolean
    costExcluded: boolean
    pricedExcluded: boolean
  }>()
  for (const row of summary.rateRows) {
    const provider = row.provider ?? ''
    const excluded = isProviderCostExcluded(row.provider, excludedCostProviders)
    const rules = rulesOf(row.model, row.provider)
    const canonicalModelKey = row.model !== '' ? modelKey(canonicalName(row.model, canonical)) : ''
    const rawModelKey = row.model !== '' ? modelKey(row.model) : ''
    let splitCell: {
      model: string
      provider: string
      totals: UsageTotals
      cost: number
      excludedCost: number
      unpriced: boolean
      costExcluded: boolean
      pricedExcluded: boolean
    } | undefined
    const rowTokens = row.totals.inputTokens + row.totals.outputTokens + row.totals.cacheReadTokens + row.totals.cacheWriteTokens
    if (canonicalModelKey !== '' && (row.totals.requests > 0 || rowTokens > 0)) {
      const splitKey = `${canonicalModelKey}\n${provider}`
      splitCell = modelProviderTotals.get(splitKey) ?? {
        model: canonicalModelKey,
        provider,
        totals: emptyTotals(),
        cost: 0,
        excludedCost: 0,
        unpriced: false,
        costExcluded: false,
        pricedExcluded: false,
      }
      addTotals(splitCell.totals, row.totals)
      modelProviderTotals.set(splitKey, splitCell)
    }
    if (excluded) {
      excludedProvidersInWindow.add(provider)
      if (canonicalModelKey !== '') excludedModelKeys.add(canonicalModelKey)
      if (splitCell !== undefined) splitCell.costExcluded = true
      if (rules === undefined) continue
      const rowBuckets = costBucketsOf(row.totals, ratesForKey(rules, row.rate))
      const refCost = totalBucketCost(rowBuckets)
      excludedCost += refCost
      providerExcludedCosts.set(provider, (providerExcludedCosts.get(provider) ?? 0) + refCost)
      pricedExcludedProviders.add(provider)
      modelExcludedCosts.set(row.model, (modelExcludedCosts.get(row.model) ?? 0) + refCost)
      if (canonicalModelKey !== '') pricedExcludedModelKeys.add(canonicalModelKey)
      if (splitCell !== undefined) {
        splitCell.excludedCost += refCost
        splitCell.pricedExcluded = true
      }
      continue
    }
    if (canonicalModelKey !== '') billedModelKeys.add(canonicalModelKey)
    if (rules === undefined) {
      if (canonicalModelKey !== '') unpricedModelKeys.add(canonicalModelKey)
      if (rawModelKey !== '' && rawModelKey !== canonicalModelKey) unpricedModelKeys.add(rawModelKey)
      if (splitCell !== undefined) splitCell.unpriced = true
      continue
    }
    if (row.provider !== undefined && row.provider !== '') {
      if (canonicalModelKey !== '' && !pricedModelProvider.has(canonicalModelKey)) {
        pricedModelProvider.set(canonicalModelKey, row.provider)
      }
      if (rawModelKey !== '' && rawModelKey !== canonicalModelKey && !pricedModelProvider.has(rawModelKey)) {
        pricedModelProvider.set(rawModelKey, row.provider)
      }
    }
    const multiplier = resolveProviderCostMultiplier(row.provider, excludedCostProviders, providerCostMultipliers)
    const rowRates = ratesForKey(rules, row.rate)
    const rowBuckets = scaleBucketCosts(costBucketsOf(row.totals, rowRates), multiplier)
    const cost = totalBucketCost(rowBuckets)
    if (splitCell !== undefined) splitCell.cost += cost
    addBucketCosts(bucketCosts, rowBuckets)
    costs.set(row.model, (costs.get(row.model) ?? 0) + cost)
    dayCosts.set(row.day, (dayCosts.get(row.day) ?? 0) + cost)
    const dayBuckets = dayBucketCosts.get(row.day) ?? emptyBucketCosts()
    addBucketCosts(dayBuckets, rowBuckets)
    dayBucketCosts.set(row.day, dayBuckets)
    providerCosts.set(provider, (providerCosts.get(provider) ?? 0) + cost)
    totalCost += cost
    const cacheReadRate = rowRates.cacheReadPerMillion
    if (row.totals.cacheReadTokens > 0 && cacheReadRate !== undefined && rowRates.inputPerMillion > cacheReadRate && multiplier > 0) {
      const saved = ((row.totals.cacheReadTokens * (rowRates.inputPerMillion - cacheReadRate)) / 1_000_000) * multiplier
      cacheSavedCost += saved
      modelCacheSavedCosts.set(row.model, (modelCacheSavedCosts.get(row.model) ?? 0) + saved)
      dayCacheSavedCosts.set(row.day, (dayCacheSavedCosts.get(row.day) ?? 0) + saved)
      providerCacheSavedCosts.set(provider, (providerCacheSavedCosts.get(provider) ?? 0) + saved)
    }
    if (row.rate.slot >= 0) {
      peakCost += cost
      dayPeakCosts.set(row.day, (dayPeakCosts.get(row.day) ?? 0) + cost)
      peakRequests += row.totals.requests
      peakTokens += row.totals.inputTokens + row.totals.outputTokens + row.totals.cacheReadTokens + row.totals.cacheWriteTokens
      const offPeakRowCost = totalBucketCost(scaleBucketCosts(costBucketsOf(row.totals, ratesForKey(rules, { ...row.rate, slot: -1 })), multiplier))
      offPeakSaving += Math.max(0, cost - offPeakRowCost)
    } else {
      offPeakCost += cost
    }
  }
  const peakBreakdown = costState === 'ready' && peakRequests > 0
    ? { peakCost, offPeakCost, peakRequests, peakTokens, offPeakSaving }
    : undefined
  // Session cells bill from their own rate identity — the same units the
  // per-model cost folds from, so the session table's cost column and the
  // summary card reconcile without any extra plumbing. An unpriced model's
  // cells stay 0 and surface through unpricedModels as before.
  const bySession: CostedSessionCell[] = summary.bySession.map(row => {
    if (isProviderCostExcluded(row.provider, excludedCostProviders)) {
      return { ...row, cost: 0 }
    }
    const rules = rulesOf(row.model, row.provider)
    const multiplier = resolveProviderCostMultiplier(row.provider, excludedCostProviders, providerCostMultipliers)
    return {
      ...row,
      cost: rules === undefined ? 0 : totalBucketCost(scaleBucketCosts(costBucketsOf(row.totals, ratesForKey(rules, row.rate)), multiplier)),
    }
  })
  // The auxiliary layer: the same rate identity pricing as the model rows,
  // folded per kind for the settings page's runtime-overhead tab, and per
  // model inside each kind (the tab renders one detail line per model,
  // keyed by the canonical id exactly like the byModel table — a priced
  // alias family renders as one row, not one line per raw route name). Its
  // token totals are already inside the rate rows (so totalCost/cost-per-model
  // include it); this split must never be added to `totalCost` again.
  const auxTotals = emptyTotals()
  let auxTotalCost = 0
  const auxByKind = new Map<AuxKind, {
    totals: UsageTotals
    cost: number
    byModel: Map<string, { totals: UsageTotals, cost: number }>
  }>()
  for (const row of summary.auxRows ?? []) {
    addTotals(auxTotals, row.totals)
    const excluded = isProviderCostExcluded(row.provider, excludedCostProviders)
    const rules = excluded ? undefined : rulesOf(row.model, row.provider)
    const multiplier = excluded ? 0 : resolveProviderCostMultiplier(row.provider, excludedCostProviders, providerCostMultipliers)
    const cost = rules === undefined ? 0 : totalBucketCost(scaleBucketCosts(costBucketsOf(row.totals, ratesForKey(rules, row.rate)), multiplier))
    auxTotalCost += cost
    const kindCell = auxByKind.get(row.auxKind)
      ?? { totals: emptyTotals(), cost: 0, byModel: new Map() }
    addTotals(kindCell.totals, row.totals)
    kindCell.cost += cost
    const name = canonicalName(row.model, canonical)
    const modelCell = kindCell.byModel.get(name) ?? { totals: emptyTotals(), cost: 0 }
    addTotals(modelCell.totals, row.totals)
    modelCell.cost += cost
    kindCell.byModel.set(name, modelCell)
    auxByKind.set(row.auxKind, kindCell)
  }
  const aux: AuxSummary = {
    total: auxTotals,
    cost: auxTotalCost,
    byKind: AUX_KINDS
      .filter(kind => auxByKind.has(kind))
      .map(kind => {
        const cell = auxByKind.get(kind)!
        const byModel = [...cell.byModel.entries()]
          .map(([model, value]) => ({ model, totals: value.totals, cost: value.cost }))
          .sort((left, right) =>
            (right.totals.requests + (right.totals.failures ?? 0)) - (left.totals.requests + (left.totals.failures ?? 0))
              || left.model.localeCompare(right.model))
        return { auxKind: kind, totals: cell.totals, cost: cell.cost, byModel }
      }),
  }
  // The web-tools layer: invocation counters total + per-tool breakdown.
  // Reported search tokens are already inside `rateRows` and priced with
  // every other request.
  const webByTool = new Map<WebTool, { calls: number, failures: number }>()
  let webCalls = 0
  let webFailures = 0
  for (const row of summary.webRows ?? []) {
    const tool = isWebTool(row.tool) ? row.tool : WEB_SEARCH_TOOL
    webCalls += row.calls
    webFailures += row.failures
    const cell = webByTool.get(tool) ?? { calls: 0, failures: 0 }
    cell.calls += row.calls
    cell.failures += row.failures
    webByTool.set(tool, cell)
  }
  const web: WebSearchSummary = {
    calls: webCalls,
    failures: webFailures,
    byTool: WEB_TOOLS
      .filter(tool => (webByTool.get(tool)?.calls ?? 0) > 0)
      .map(tool => {
        const cell = webByTool.get(tool)!
        return { tool, calls: cell.calls, failures: cell.failures }
      }),
  }
  const folded = new Map<string, { model: string, totals: UsageTotals, cost: number, excludedCost: number, cacheSavedCost: number }>()
  for (const row of summary.byModel) {
    const name = canonicalName(row.model, canonical)
    const key = modelKey(name)
    const existing = folded.get(key)
    if (existing === undefined) {
      const totals = emptyTotals()
      addTotals(totals, row.totals)
      folded.set(key, {
        model: name,
        totals,
        cost: costs.get(row.model) ?? 0,
        excludedCost: modelExcludedCosts.get(row.model) ?? 0,
        cacheSavedCost: modelCacheSavedCosts.get(row.model) ?? 0,
      })
    } else {
      addTotals(existing.totals, row.totals)
      existing.cost += costs.get(row.model) ?? 0
      existing.excludedCost += modelExcludedCosts.get(row.model) ?? 0
      existing.cacheSavedCost += modelCacheSavedCosts.get(row.model) ?? 0
    }
  }
  // Group the provider cells that carry performance means under their
  // canonical model; route-key order (unattributed last) keeps the wire
  // deterministic — the speed view applies its own ranked/low-sample
  // ordering when it renders the subrows. A provider with successful but
  // untimed requests has no performance figure to show, so it is omitted
  // rather than rendered as an empty subrow.
  const providerPerf = new Map<string, ModelProviderPerf[]>()
  const providerUsage = new Map<string, ModelProviderUsage[]>()
  for (const cell of modelProviderTotals.values()) {
    const key = modelKey(cell.model)
    const perf = perfOf(cell.totals)
    if (perf !== undefined) {
      const list = providerPerf.get(key) ?? []
      list.push({ provider: cell.provider, perf })
      providerPerf.set(key, list)
    }
    const usageList = providerUsage.get(key) ?? []
    const isExcludedOnly = cell.costExcluded && !cell.unpriced && cell.cost === 0
    const hasExcludedRefCost = cell.excludedCost > 0 || (isExcludedOnly && costState === 'ready' && cell.pricedExcluded)
    usageList.push({
      provider: cell.provider,
      totals: cell.totals,
      cost: cell.cost,
      ...(cell.unpriced && costState === 'ready' ? { unpriced: true as const } : {}),
      ...(hasExcludedRefCost ? { excludedCost: cell.excludedCost } : {}),
      ...(isExcludedOnly ? { costExcluded: true as const } : {}),
    })
    providerUsage.set(key, usageList)
  }
  for (const list of providerPerf.values()) {
    list.sort((left, right) =>
      (left.provider === '' ? 1 : 0) - (right.provider === '' ? 1 : 0)
      || (left.provider < right.provider ? -1 : left.provider > right.provider ? 1 : 0))
  }
  for (const list of providerUsage.values()) {
    list.sort((left, right) =>
      (left.provider === '' ? 1 : 0) - (right.provider === '' ? 1 : 0)
      || right.cost - left.cost
      || right.totals.requests - left.totals.requests
      || (left.provider < right.provider ? -1 : left.provider > right.provider ? 1 : 0))
  }
  // The performance means derive once per folded model row, after every
  // same-family row's accumulators merged — a per-row derivation would
  // average the aliases separately and disagree with the folded tokens.
  // A model with more than one contributing route also carries its
  // per-provider split; single-route models stay a single compact line.
  const byModel: CostedModelRow[] = [...folded.values()].map(row => {
    const perf = perfOf(row.totals)
    const key = modelKey(row.model)
    const providers = providerPerf.get(key)
    const perfByProvider = providers !== undefined && providers.length > 1 ? providers : undefined
    const usageRoutes = providerUsage.get(key)
    const isProviderScoped = context !== undefined && context.resolveModel(row.model).status === 'provider-required'
    const hasPartialUnpriced = usageRoutes !== undefined && usageRoutes.some(r => r.unpriced === true) && usageRoutes.some(r => !r.unpriced)
    const byProviderSplit = usageRoutes !== undefined && (usageRoutes.length > 1 || isProviderScoped || hasPartialUnpriced)
      ? usageRoutes
      : undefined
    const hasExcluded = excludedModelKeys.has(key)
    const allCostExcluded = hasExcluded && !billedModelKeys.has(key)
    const hasExcludedRefCost = row.excludedCost > 0
      || (allCostExcluded && costState === 'ready' && pricedExcludedModelKeys.has(key))
    return {
      model: row.model,
      totals: row.totals,
      cost: row.cost,
      ...(perf !== undefined ? { perf } : {}),
      ...(perfByProvider !== undefined ? { perfByProvider } : {}),
      ...(byProviderSplit !== undefined ? { byProvider: byProviderSplit } : {}),
      ...(hasExcludedRefCost ? { excludedCost: row.excludedCost } : {}),
      ...(allCostExcluded ? { allCostExcluded: true as const } : {}),
      ...(costState === 'ready' && row.cacheSavedCost > 0 ? { cacheSavedCost: row.cacheSavedCost } : {}),
    }
  })
    .sort((left, right) =>
      right.totals.requests - left.totals.requests || left.model.localeCompare(right.model))
  const unpricedModels = costState !== 'ready'
    ? []
    : byModel
      .filter(row => {
        if (row.allCostExcluded === true) return false
        const key = modelKey(row.model)
        if (billedModelKeys.has(key)) return unpricedModelKeys.has(key)
        return context !== undefined ? context.resolveModel(row.model).status !== 'matched' : pricing[row.model] === undefined
      })
      .map(row => row.model)
  // The provider table: token rows from the summary's provider dimension,
  // each billed at the cost its own rate rows accumulated — the unattributed
  // group included, so the column sums to the summary card.
  const byProvider: CostedProviderRow[] = (summary.byProvider ?? [])
    .map(row => {
      const excluded = isProviderCostExcluded(row.provider, excludedCostProviders)
      if (!excluded) {
        const saved = providerCacheSavedCosts.get(row.provider) ?? 0
        return {
          ...row,
          cost: providerCosts.get(row.provider) ?? 0,
          ...(costState === 'ready' && saved > 0 ? { cacheSavedCost: saved } : {}),
        }
      }
      const refCost = providerExcludedCosts.get(row.provider) ?? 0
      const hasRefCost = refCost > 0 || (costState === 'ready' && pricedExcludedProviders.has(row.provider))
      return {
        ...row,
        cost: 0,
        costExcluded: true as const,
        ...(hasRefCost ? { excludedCost: refCost } : {}),
      }
    })
  const byDay: UsageDayRow[] = costState === 'ready'
    ? summary.byDay.map(row => {
      const peak = dayPeakCosts.get(row.day) ?? 0
      const saved = dayCacheSavedCosts.get(row.day) ?? 0
      const dayBuckets = dayBucketCosts.get(row.day)
      return {
        ...row,
        cost: dayCosts.get(row.day) ?? 0,
        inputCost: dayBuckets?.inputCost ?? 0,
        outputCost: dayBuckets?.outputCost ?? 0,
        cacheReadCost: dayBuckets?.cacheReadCost ?? 0,
        cacheWriteCost: dayBuckets?.cacheWriteCost ?? 0,
        ...(peak > 0 ? { peakCost: peak } : {}),
        ...(saved > 0 ? { cacheSavedCost: saved } : {}),
      }
    })
    : summary.byDay
  let byHour = summary.byHour
  if (costState === 'ready' && summary.hourRateRows !== undefined) {
    const hourlyCosts = new Map<string, { buckets: BucketCosts; peakCost: number }>()
    for (const row of summary.hourRateRows) {
      const key = hourRowKey(row.hour, row.model, row.provider)
      const cell = hourlyCosts.get(key) ?? { buckets: emptyBucketCosts(), peakCost: 0 }
      hourlyCosts.set(key, cell)
      if (isProviderCostExcluded(row.provider, excludedCostProviders)) continue
      const rules = rulesOf(row.model, row.provider)
      if (rules === undefined) continue
      const multiplier = resolveProviderCostMultiplier(row.provider, excludedCostProviders, providerCostMultipliers)
      const buckets = scaleBucketCosts(costBucketsOf(row.totals, ratesForKey(rules, row.rate)), multiplier)
      addBucketCosts(cell.buckets, buckets)
      if (row.rate.slot >= 0) cell.peakCost += totalBucketCost(buckets)
    }
    byHour = summary.byHour.map(row => {
      const cell = hourlyCosts.get(hourRowKey(row.hour, row.model, row.provider))
      if (cell === undefined) return row
      return {
        ...row,
        cost: totalBucketCost(cell.buckets),
        ...cell.buckets,
        ...(cell.peakCost > 0 ? { peakCost: cell.peakCost } : {}),
      }
    })
  }
  const hasExcludedInWindow = excludedProvidersInWindow.size > 0
  return {
    dataDir: summary.dataDir,
    total: summary.total,
    totalCost,
    ...(hasExcludedInWindow ? {
      ...(costState === 'ready' ? { excludedCost } : {}),
      excludedProviderCount: excludedProvidersInWindow.size,
    } : {}),
    ...(costState === 'ready' ? { bucketCosts } : {}),
    ...(peakBreakdown !== undefined ? { peakBreakdown } : {}),
    costState,
    ...(context?.feedVersion !== undefined ? { feedVersion: context.feedVersion } : {}),
    ...(context?.associations.state === 'unavailable' ? { associationStorageError: context.associations.error } : {}),
    ...(context?.customPricing.state === 'unavailable' ? { customPricingStorageError: context.customPricing.error } : {}),
    ...(() => {
      const covered = context?.customPriceStatuses.filter(item => item.state === 'cloud-available') ?? []
      return covered.length > 0 ? { cloudCoveredCustomPrices: covered } : {}
    })(),
    ...(context?.unavailableReason !== undefined ? { pricingUnavailableReason: context.unavailableReason } : {}),
    modelResolutions: context === undefined ? [] : summary.byModel.map(row => {
      const rawKey = modelKey(row.model)
      const canonicalKey = modelKey(canonicalName(row.model, canonical))
      if (!unpricedModelKeys.has(rawKey) && !unpricedModelKeys.has(canonicalKey)) {
        const provider = pricedModelProvider.get(rawKey) ?? pricedModelProvider.get(canonicalKey)
        if (provider !== undefined) return context.resolveModel(row.model, provider)
      }
      return context.resolveModel(row.model)
    }),
    unpricedModels,
    pricing,
    byDay,
    byHour,
    byModel,
    byProvider,
    bySession,
    rateRows: summary.rateRows,
    auxRows: summary.auxRows,
    ...(summary.webRows !== undefined ? { webRows: summary.webRows } : {}),
    aux,
    web,
    recent: summary.recent,
    ...(costState === 'ready' && cacheSavedCost > 0 ? { cacheSavedCost } : {}),
  }
}

/** How many session rows the route sends, counted after the fold — the
 * truncation that makes folding a server-side concern in the first place. */
export const SESSION_ROW_LIMIT = 1000

/** One entry of the session-metadata index the fold reads identities from:
 * the store's own row type, so the two can never drift apart. */
export type SessionMetaEntry = SessionMeta

/**
 * Build the child → parent lineage index from the session-metadata index.
 * Strictly admits only sessions tagged `origin === 'subagent'` or
 * `origin === 'side'`; ordinary forks (including historical forks retaining
 * `parentSession`) never collapse into a parent. Shared by the session-table
 * fold and the scope-rule expansion so both see exactly the same ancestry (a
 * parent the index never saw is a root). An external subagent never joins
 * either: its row carries the listing parent but no `origin`.
 */
export interface BuildHeatmapDaysOptions {
  rateRows: readonly UsageRateRow[]
  from: string
  to: string
  costState: CostState
  pricing: PricingTable
  canonical?: ReadonlyMap<string, string>
  context?: PricingContext
  model?: string
  provider?: string
  excludedCostProviders?: ReadonlySet<string>
  providerCostMultipliers?: ReadonlyMap<string, number>
}

/**
 * Aggregate per-day token, request, and billed-cost totals over a multi-week
 * window directly from `rateRows`, honoring the same model/provider filters,
 * cost exclusions, and custom multipliers as {@link attachCosts}.
 *
 * Returns only active days (`tokens > 0 || requests > 0`) sorted ascending by
 * day key so the wire payload stays compact.
 */
export function buildHeatmapDays(options: BuildHeatmapDaysOptions): UsageHeatmapDay[] {
  const {
    rateRows,
    from,
    to,
    costState,
    pricing,
    canonical = new Map(),
    context,
    model,
    provider,
    excludedCostProviders,
    providerCostMultipliers,
  } = options
  const activeModel = model !== undefined && model !== '' ? model : undefined
  const activeProvider = provider !== undefined && provider !== '' ? provider : undefined
  const rulesOf = (name: string, routeProvider?: string): ModelRates | undefined => costState !== 'ready' ? undefined
    : context !== undefined ? context.ratesForModel(name, routeProvider) : pricing[name]

  const byDay = new Map<string, { tokens: number; requests: number; cost: number }>()
  for (const row of rateRows) {
    if (row.day < from || row.day > to) continue
    if (!matchesModel(row.model, activeModel, canonical)) continue
    if (!matchesProvider(row.provider, activeProvider)) continue
    const tokens = row.totals.inputTokens
      + row.totals.outputTokens
      + row.totals.cacheReadTokens
      + row.totals.cacheWriteTokens
    const requests = row.totals.requests
    if (tokens <= 0 && requests <= 0) continue
    const cell = byDay.get(row.day) ?? { tokens: 0, requests: 0, cost: 0 }
    cell.tokens += tokens
    cell.requests += requests
    if (costState === 'ready' && !isProviderCostExcluded(row.provider, excludedCostProviders)) {
      const rules = rulesOf(row.model, row.provider)
      if (rules !== undefined) {
        const multiplier = resolveProviderCostMultiplier(row.provider, excludedCostProviders, providerCostMultipliers)
        cell.cost += totalBucketCost(scaleBucketCosts(costBucketsOf(row.totals, ratesForKey(rules, row.rate)), multiplier))
      }
    }
    byDay.set(row.day, cell)
  }

  return [...byDay.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([day, cell]) => (
      costState === 'ready'
        ? { day, tokens: cell.tokens, requests: cell.requests, cost: cell.cost }
        : { day, tokens: cell.tokens, requests: cell.requests }
    ))
}

/**
 * Aggregate token totals and billed cost over one inclusive day range directly
 * from `rateRows`, honoring the exact same model/provider filters, cost
 * exclusions, and custom multipliers as {@link attachCosts}.
 * Used for equal-length previous-period KPI comparisons without duplicating
 * full session/hourly/auxiliary folding.
 */
export function buildPeriodTotals(options: BuildHeatmapDaysOptions): {
  total: UsageTotals
  cost?: number
} {
  const {
    rateRows,
    from,
    to,
    costState,
    pricing,
    canonical = new Map(),
    context,
    model,
    provider,
    excludedCostProviders,
    providerCostMultipliers,
  } = options
  const activeModel = model !== undefined && model !== '' ? model : undefined
  const activeProvider = provider !== undefined && provider !== '' ? provider : undefined
  const rulesOf = (name: string, routeProvider?: string): ModelRates | undefined => costState !== 'ready' ? undefined
    : context !== undefined ? context.ratesForModel(name, routeProvider) : pricing[name]

  const total = emptyTotals()
  let cost = 0
  for (const row of rateRows) {
    if (row.day < from || row.day > to) continue
    if (!matchesModel(row.model, activeModel, canonical)) continue
    if (!matchesProvider(row.provider, activeProvider)) continue
    addTotals(total, row.totals)
    if (costState === 'ready' && !isProviderCostExcluded(row.provider, excludedCostProviders)) {
      const rules = rulesOf(row.model, row.provider)
      if (rules !== undefined) {
        const multiplier = resolveProviderCostMultiplier(row.provider, excludedCostProviders, providerCostMultipliers)
        cost += totalBucketCost(scaleBucketCosts(costBucketsOf(row.totals, ratesForKey(rules, row.rate)), multiplier))
      }
    }
  }
  return costState === 'ready' ? { total, cost } : { total }
}

export function buildLineageIndex(
  meta: ReadonlyMap<string, SessionMetaEntry>,
): Map<string, string> {
  const parentOf = new Map<string, string>()
  for (const [id, entry] of meta) {
    if ((entry.origin === 'subagent' || entry.origin === 'side')
      && entry.parentSession !== undefined
      && entry.parentSession !== '') {
      parentOf.set(id, entry.parentSession)
    }
  }
  return parentOf
}

/**
 * The topmost ancestor of `id` along the lineage index — `id` itself for a
 * root. A `seen` guard stops a cyclic or self-referential lineage at the
 * first repeated node instead of looping. Only the strict subagent lineage
 * counts, so an ordinary fork is its own root.
 */
export function lineageRootOf(parentOf: ReadonlyMap<string, string>, id: string): string {
  let current = id
  const seen = new Set<string>([id])
  for (;;) {
    const parent = parentOf.get(current)
    if (parent === undefined || seen.has(parent)) return current
    seen.add(parent)
    current = parent
  }
}

/**
 * The subagent-table identity block of one session: every direct child the
 * metadata index knows (local subagents AND external ones, in index order)
 * plus the team-mode selection of the lineage root. The browser's session
 * mirror carries neither — it skips external children entirely and never
 * carries a child's semantic name — so the server states them here, once
 * per `fields=session` read, from the catalog facts the sync folded.
 *
 * A row joins the roster when it names `id` as its parent and is either a
 * tagged subagent or an external entry; a historical ordinary fork that
 * merely retains `parentSession` does not. The root's team mode is omitted
 * when its log never recorded one (sessions older than the team package).
 */
export function buildSubagentRoster(
  meta: ReadonlyMap<string, SessionMetaEntry>,
  id: string,
): SubagentRoster {
  const children: SubagentIdentity[] = []
  for (const [childId, entry] of meta) {
    if (childId === id || entry.parentSession !== id) continue
    if (entry.origin !== 'subagent' && entry.subagentMode !== 'external') continue
    children.push({
      id: childId,
      ...(entry.subagentName !== undefined ? { name: entry.subagentName } : {}),
      ...(entry.subagentLabel !== undefined ? { label: entry.subagentLabel } : {}),
      ...(entry.subagentMode !== undefined ? { mode: entry.subagentMode } : {}),
      ...(entry.title !== undefined ? { title: entry.title } : {}),
    })
  }
  const teamMode = meta.get(lineageRootOf(buildLineageIndex(meta), id))?.teamMode
  return {
    ...(teamMode !== undefined ? { teamMode } : {}),
    children,
  }
}

/**
 * Direct side-conversation children of `id` from the metadata index, in index
 * order. Authoritative even when a side conversation has been archived and is
 * no longer present in the client's live session mirror.
 */
export function buildSideConversationRoster(
  meta: ReadonlyMap<string, SessionMetaEntry>,
  id: string,
): SideConversationIdentity[] {
  const out: SideConversationIdentity[] = []
  for (const [childId, entry] of meta) {
    if (childId === id || entry.parentSession !== id) continue
    if (entry.origin !== 'side') continue
    out.push({
      id: childId,
      ...(entry.title !== undefined ? { title: entry.title } : {}),
    })
  }
  return out
}

/**
 * Resolve the immediate parent session reference when `id` is a subagent or
 * side conversation, so the usage view can navigate back even if `id` is
 * archived and absent from the client session mirror.
 */
export function resolveParentSessionRef(
  meta: ReadonlyMap<string, SessionMetaEntry>,
  id: string,
): ParentSessionRef | undefined {
  const entry = meta.get(id)
  if (entry === undefined || (entry.origin !== 'subagent' && entry.origin !== 'side')) return undefined
  const parentId = entry.parentSession
  if (parentId === undefined || parentId === '' || parentId === id) return undefined
  const parentTitle = meta.get(parentId)?.title
  return {
    id: parentId,
    ...(parentTitle !== undefined ? { title: parentTitle } : {}),
  }
}

/** Invert a child → parent index into parent → direct-children buckets,
 * preserving the metadata file's insertion order. */
function childBucketsOf(parentOf: ReadonlyMap<string, string>): Map<string, string[]> {
  const buckets = new Map<string, string[]>()
  for (const [id, parent] of parentOf) {
    const bucket = buckets.get(parent)
    if (bucket === undefined) buckets.set(parent, [id])
    else bucket.push(id)
  }
  return buckets
}

/** Depth-first walk of one subtree, root first, with a `seen` guard so a
 * cyclic or self-referential lineage can never loop. Optional `exclude`
 * prevents a child subtree from folding its enclosing parent back in if
 * corrupt metadata forms a cycle through the parent. */
function subtreeOf(
  root: string,
  childrenOf: ReadonlyMap<string, readonly string[]>,
  exclude?: string,
): string[] {
  const out = [root]
  const seen = new Set<string>(exclude !== undefined ? [root, exclude] : [root])
  const stack: string[] = [...(childrenOf.get(root) ?? [])].reverse()
  while (stack.length > 0) {
    const current = stack.pop()!
    if (seen.has(current)) continue
    seen.add(current)
    out.push(current)
    const children = childrenOf.get(current) ?? []
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]!)
  }
  return out
}

/**
 * Expand a `root` + `scope` read into the concrete session id set and the
 * direct-child groups the subagent table reads, entirely server-side. Nothing
 * derived here goes back on the request URL, so the request stays O(1) even
 * for a subtree of hundreds of sessions.
 *
 * `self` keeps the root alone; `subtree` folds the root and every subagent
 * descendant. `includeChildren` controls whether child groups are derived —
 * only `fields=session` (the usage tab) needs them. A root absent from the
 * metadata, or a metadata file with no lineage at all, degrades to the root
 * alone rather than erroring: the range is still meaningful, just narrower.
 */
export function resolveSessionScope(
  meta: ReadonlyMap<string, SessionMetaEntry>,
  root: string,
  scope: StatsScope,
  includeChildren: boolean,
): { sessionIds: string[]; childGroups: ChildGroup[] } {
  const childrenOf = childBucketsOf(buildLineageIndex(meta))
  const sessionIds = scope === 'subtree' ? subtreeOf(root, childrenOf) : [root]
  const direct = childrenOf.get(root) ?? []
  const childGroups: ChildGroup[] = includeChildren
    ? direct.map(id => ({
      id,
      sessionIds: scope === 'subtree' ? subtreeOf(id, childrenOf, root) : [id],
    }))
    : []
  return { sessionIds, childGroups }
}

/**
 * Fold the costed per-session cells into the final rows the settings page's
 * session table renders: one row per top-level session with its whole
 * subtree merged in, priced, sorted by cost descending, and truncated to
 * `limit` — the fold changes ranking (a parent row ranks by its subtree's
 * cost), so the cut must see the folded order or it would drop the wrong
 * rows. Subagents never surface as rows of their own; the row's
 * `childCount` badge is their only visibility here (the conversation view's
 * subagent table owns the per-child drill-down).
 *
 * Fold rules all converge on "the sum never changes": a session without a
 * `parentSession` is a root, a parent missing from the cells (or from the
 * index) leaves the child a top-level row, nested subagents walk to the
 * topmost root, and a defensive cut on a parent cycle keeps every row as
 * its own root rather than dropping one. Identity fields (title, cwd) come
 * from the metadata index — the server attaches them so the wire carries
 * final rows and the client never reassembles anything.
 * @param summary - the (already filtered) costed summary.
 * @param meta - the session-metadata index (id → identity fields).
 * @param limit - maximum rows returned.
 * @returns the truncated, cost-descending session rows.
 */
interface SessionModelAccumulator {
  rawModel: string
  weight: number
  providers: Set<string>
}

function addSessionModelUsage(
  target: Map<string, SessionModelAccumulator>,
  rawModel: string,
  provider: string | undefined,
  weight: number,
  extraProviders?: ReadonlySet<string>,
): void {
  if (rawModel === '') return
  let entry = target.get(rawModel)
  if (entry === undefined) {
    entry = { rawModel, weight: 0, providers: new Set<string>() }
    target.set(rawModel, entry)
  }
  entry.weight += weight
  if (provider !== undefined && provider !== '') {
    entry.providers.add(provider)
  }
  if (extraProviders !== undefined) {
    for (const p of extraProviders) entry.providers.add(p)
  }
}

function formatWeightSummary(weights: ReadonlyMap<string, number>): string | undefined {
  if (weights.size === 0) return undefined
  const ordered = [...weights.entries()]
    .filter(([model]) => model !== '')
    .sort((left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : 1))
  if (ordered.length === 0) return undefined
  if (ordered.length === 1) return ordered[0]![0]
  return `${ordered[0]![0]} +${String(ordered.length - 1)}`
}

function formatSessionModelSummaries(
  modelUsage: ReadonlyMap<string, SessionModelAccumulator>,
  canonical?: ReadonlyMap<string, string>,
): { modelSummary?: string; rawModelSummary?: string } {
  if (modelUsage.size === 0) return {}
  const canonicalWeights = new Map<string, number>()
  const rawWeights = new Map<string, number>()
  for (const entry of modelUsage.values()) {
    const matchedId = canonicalName(entry.rawModel, canonical)
    canonicalWeights.set(matchedId, (canonicalWeights.get(matchedId) ?? 0) + entry.weight)
    rawWeights.set(entry.rawModel, (rawWeights.get(entry.rawModel) ?? 0) + entry.weight)
  }
  const modelSummary = formatWeightSummary(canonicalWeights)
  const rawSummary = formatWeightSummary(rawWeights)
  return {
    ...(modelSummary !== undefined ? { modelSummary } : {}),
    ...(rawSummary !== undefined && rawSummary !== modelSummary ? { rawModelSummary: rawSummary } : {}),
  }
}

interface SelfSupplierSpan {
  model: string
  provider?: string
  turns: number
  firstTime: number
  lastTime: number
}

/** In-process side-channel carrying chronological root-session supplier order
 * derived from `bySession` cells when legacy metadata lacks a persisted `modelTrail`. */
const fallbackTrailByRow = new WeakMap<SessionUsageRow, readonly ModelSwitchSegment[]>()

export function buildSessionRows(
  summary: CostedSummary,
  meta: ReadonlyMap<string, SessionMetaEntry>,
  limit: number,
  rollupContextHealth?: Readonly<Record<string, ContextHealthRollupSummary>>,
  canonical?: ReadonlyMap<string, string>,
  includeContextHealth = true,
): SessionUsageRow[] {
  interface Accum {
    totals: UsageTotals
    cost: number
    firstTime: number
    lastTime: number
    modelUsage: Map<string, SessionModelAccumulator>
    selfSuppliers: Map<string, SelfSupplierSpan>
  }
  const cells = new Map<string, Accum>()
  for (const cell of summary.bySession) {
    const bucket = cells.get(cell.sessionId) ?? {
      totals: emptyTotals(),
      cost: 0,
      firstTime: dayStart(cell.day),
      lastTime: cell.lastTime,
      modelUsage: new Map<string, SessionModelAccumulator>(),
      selfSuppliers: new Map<string, SelfSupplierSpan>(),
    }
    addTotals(bucket.totals, cell.totals)
    bucket.cost += cell.cost
    if (cell.model !== '') {
      const weight = cell.totals.inputTokens
        + cell.totals.outputTokens
        + cell.totals.cacheReadTokens
        + cell.totals.cacheWriteTokens
        + cell.totals.requests
      addSessionModelUsage(bucket.modelUsage, cell.model, cell.provider, weight)
      const supplierKey = `${cell.model}\0${cell.provider ?? ''}`
      const existingSpan = bucket.selfSuppliers.get(supplierKey)
      const cellTurns = Math.max(1, cell.totals.requests)
      if (existingSpan === undefined) {
        bucket.selfSuppliers.set(supplierKey, {
          model: cell.model,
          ...(cell.provider !== undefined && cell.provider !== '' ? { provider: cell.provider } : {}),
          turns: cellTurns,
          firstTime: cell.lastTime,
          lastTime: cell.lastTime,
        })
      } else {
        existingSpan.turns += cellTurns
        if (cell.lastTime < existingSpan.firstTime) existingSpan.firstTime = cell.lastTime
        if (cell.lastTime > existingSpan.lastTime) existingSpan.lastTime = cell.lastTime
      }
    }
    const dayStartMs = dayStart(cell.day)
    if (dayStartMs < bucket.firstTime) bucket.firstTime = dayStartMs
    if (cell.lastTime > bucket.lastTime) bucket.lastTime = cell.lastTime
    cells.set(cell.sessionId, bucket)
  }
  // Lineage index: a parent the index never saw is the same as no parent.
  // Shared with resolveSessionScope so the table's fold and a scope-rule
  // read cannot disagree about ancestry.
  const parentOf = buildLineageIndex(meta)
  // Walk up the lineage to the topmost ancestor that holds cells; a parent
  // outside the cells (no usage in the window, or an orphan) ends the walk,
  // and a `seen` guard turns a pathological cycle into a top-level row.
  const rootOf = (id: string): string => {
    let current = id
    const seen = new Set<string>([id])
    for (;;) {
      const parent = parentOf.get(current)
      if (parent === undefined || seen.has(parent) || !cells.has(parent)) return current
      seen.add(parent)
      current = parent
    }
  }
  // Two-pass fold: group every session's accumulation under its root
  // first, then merge each group — order-independent, so iteration order
  // cannot double-count a root or drop a child that landed first.
  const grouped = new Map<string, Array<{ id: string; accum: Accum }>>()
  for (const [id, accum] of cells) {
    const root = rootOf(id)
    const bucket = grouped.get(root) ?? []
    bucket.push({ id, accum })
    grouped.set(root, bucket)
  }
  const rows = new Map<string, {
    accum: Accum
    childCount: number
    sideCount: number
    sideCost: number
    selfSuppliers: Map<string, SelfSupplierSpan> | undefined
  }>()
  for (const [root, members] of grouped) {
    const first = members[0]!.accum
    const merged: Accum = {
      totals: emptyTotals(),
      cost: 0,
      firstTime: first.firstTime,
      lastTime: first.lastTime,
      modelUsage: new Map<string, SessionModelAccumulator>(),
      selfSuppliers: new Map<string, SelfSupplierSpan>(),
    }
    let childCount = 0
    let sideCount = 0
    let sideCost = 0
    for (const { id: memberId, accum } of members) {
      addTotals(merged.totals, accum.totals)
      merged.cost += accum.cost
      for (const entry of accum.modelUsage.values()) {
        addSessionModelUsage(merged.modelUsage, entry.rawModel, undefined, entry.weight, entry.providers)
      }
      if (accum.firstTime < merged.firstTime) merged.firstTime = accum.firstTime
      if (accum.lastTime > merged.lastTime) merged.lastTime = accum.lastTime
      if (memberId !== root) {
        if (meta.get(memberId)?.origin === 'side') {
          sideCount += 1
          sideCost += accum.cost
        } else {
          childCount += 1
        }
      }
    }
    // The root itself is one of the group's sessions (rootOf always lands
    // on a session that holds cells); the rest are its folded descendants.
    rows.set(root, {
      accum: merged,
      childCount,
      sideCount,
      sideCost,
      selfSuppliers: cells.get(root)?.selfSuppliers,
    })
  }
  const entryOf = (id: string): Pick<SessionMetaEntry, 'title' | 'cwd'> | undefined => {
    const entry = meta.get(id)
    return entry !== undefined && (entry.title !== undefined || entry.cwd !== undefined)
      ? { ...(entry.title !== undefined ? { title: entry.title } : {}), ...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}) }
      : undefined
  }
  const out: SessionUsageRow[] = [...rows.entries()].map(([sessionId, { accum, childCount, sideCount, sideCost, selfSuppliers }]) => {
    const entry = entryOf(sessionId)
    const rootOrigin = meta.get(sessionId)?.origin
    const contextHealth = includeContextHealth
      ? (meta.get(sessionId)?.contextHealth ?? rollupContextHealth?.[sessionId])
      : undefined
    const { modelSummary, rawModelSummary } = formatSessionModelSummaries(accum.modelUsage, canonical)
    const row: SessionUsageRow = {
      sessionId,
      ...(entry !== undefined ? entry : {}),
      // The folded-descendants badges (count 0 omits each key entirely).
      ...(childCount > 0 ? { childCount } : {}),
      ...(sideCount > 0 ? { sideCount, ...(sideCost > 0 ? { sideCost } : {}) } : {}),
      ...(rootOrigin === 'side' ? { origin: 'side' as const } : {}),
      totals: accum.totals,
      cost: accum.cost,
      firstTime: accum.firstTime,
      lastTime: accum.lastTime,
      ...(modelSummary !== undefined ? { modelSummary } : {}),
      ...(rawModelSummary !== undefined ? { rawModelSummary } : {}),
      ...(contextHealth !== undefined ? { contextHealth } : {}),
    }
    if (selfSuppliers !== undefined && selfSuppliers.size > 0) {
      const orderedTrail = [...selfSuppliers.values()]
        .sort((left, right) => left.lastTime - right.lastTime || left.firstTime - right.firstTime || left.model.localeCompare(right.model))
        .map<ModelSwitchSegment>(seg => ({
          model: seg.model,
          ...(seg.provider !== undefined ? { provider: seg.provider } : {}),
          turns: seg.turns,
        }))
      fallbackTrailByRow.set(row, orderedTrail)
    }
    return row
  })
  out.sort((left, right) =>
    right.cost - left.cost || right.lastTime - left.lastTime
      || (left.sessionId < right.sessionId ? -1 : 1))
  return out.length > limit ? out.slice(0, limit) : out
}

/**
 * Resolve every top-level session's folded member session IDs (itself plus all
 * descendants present in `summary.bySession`) using the exact same lineage
 * grouping algorithm as {@link buildSessionRows}.
 */
export function collectSessionSubtreeIds(
  summary: Pick<CostedSummary, 'bySession'>,
  meta: ReadonlyMap<string, SessionMetaEntry>,
): Map<string, string[]> {
  const present = new Set<string>()
  for (const cell of summary.bySession) {
    if (cell.sessionId !== '') present.add(cell.sessionId)
  }
  const parentOf = buildLineageIndex(meta)
  const rootOf = (id: string): string => {
    let current = id
    const seen = new Set<string>([id])
    for (;;) {
      const parent = parentOf.get(current)
      if (parent === undefined || seen.has(parent) || !present.has(parent)) return current
      seen.add(parent)
      current = parent
    }
  }
  const grouped = new Map<string, string[]>()
  for (const id of present) {
    const root = rootOf(id)
    let members = grouped.get(root)
    if (members === undefined) {
      members = []
      grouped.set(root, members)
    }
    members.push(id)
  }
  return grouped
}

/** Default maximum number of abnormal sessions returned in the global overview triage list. */
export const GLOBAL_ABNORMAL_SESSION_LIMIT = 500

function inferFallbackTriggerReason(summary: ContextHealthRollupSummary): ContextHealthTriggerReason {
  if (summary.triggerReason !== undefined) return summary.triggerReason
  if (summary.healthLevel === 'ok') return 'healthy'
  if (summary.effectivePressure >= 0.75 && summary.prefixRetention !== null && summary.prefixRetention < 0.75) {
    return 'multiplier-pressure-x-locality'
  }
  if (summary.effectivePressure >= 0.75) return 'axis-pressure'
  if (summary.prefixRetention !== null && summary.prefixRetention < 0.75) return 'axis-locality'
  if ((summary.latestCompactionPageFaults ?? 0) >= 2) return 'compaction-page-fault'
  return 'axis-rot'
}

/**
 * Aggregate persisted per-session context health summaries across all root
 * sessions in the active filter window (prior to top-N session list truncation).
 *
 * Strictly separates monetary waste by currency (`CNY` / `USD`), preserves
 * unpriced abnormal sessions in `unpricedAbnormalCount` and `abnormalSessions`,
 * and treats sessions without a persisted summary as `unscanned`.
 */
export function buildGlobalContextHealthOverview(
  allSessionRows: readonly SessionUsageRow[],
  options: {
    displayCurrency: DisplayCurrency
    usdExchangeRate: number
    abnormalLimit?: number
    canonical?: ReadonlyMap<string, string>
    contextHealthSynced?: boolean
    /** Epoch ms of the most recent historical context-health scan (`state.json`).
     * Used to distinguish pre-scan unreadable logs (`lastTime <= syncedAt`) from
     * newer sessions recorded after a scan or while Beta was disabled (`lastTime > syncedAt`). */
    contextHealthSyncedAt?: number
    /** Optional inclusive local `YYYY-MM-DD` start bound for per-day tool attribution filtering. */
    from?: string
    /** Optional inclusive local `YYYY-MM-DD` end bound for per-day tool attribution filtering. */
    to?: string
  },
): GlobalContextHealthOverview {
  const totalSessions = allSessionRows.length
  let scannedSessions = 0
  let unscannedSessions = 0
  let hasNewerUnscanned = false
  const distribution = { ok: 0, warn: 0, critical: 0 }
  let unpricedAbnormalCount = 0

  const buckets = new Map<DisplayCurrency, {
    currency: DisplayCurrency
    total: number
    oldToolReread: number
    cacheMissDiff: number
    retry: number
    pricedSessionCount: number
    scannedSessionCost: number
  }>()

  let oldToolRatioSum = 0
  let oldToolRatioCount = 0
  let cacheReuseSum = 0
  let cacheReuseCount = 0
  let highPressureSessionCount = 0
  let modelSwitchSessionCount = 0

  const abnormalList: GlobalAbnormalSessionRow[] = []

  for (const row of allSessionRows) {
    const ch = row.contextHealth
    if (ch === undefined) {
      unscannedSessions += 1
      if (options.contextHealthSyncedAt !== undefined && row.lastTime > options.contextHealthSyncedAt) {
        hasNewerUnscanned = true
      }
      continue
    }
    scannedSessions += 1
    distribution[ch.healthLevel] += 1

    if (typeof ch.oldToolRatio === 'number' && Number.isFinite(ch.oldToolRatio)) {
      oldToolRatioSum += ch.oldToolRatio
      oldToolRatioCount += 1
    }
    if (typeof ch.prefixRetention === 'number' && Number.isFinite(ch.prefixRetention)) {
      cacheReuseSum += ch.prefixRetention
      cacheReuseCount += 1
    }
    if (ch.effectivePressure >= 0.75) {
      highPressureSessionCount += 1
    }
    if ((ch.modelSwitchCount ?? 0) > 0) {
      modelSwitchSessionCount += 1
    }

    // Monetary waste bucketing: legacy 6-scalar records lack `currency` and
    // `pricingReliable`; when they carry a non-null `avoidableWaste`, fall back
    // to the active display currency so upgrades remain readable without ever
    // mixing explicit CNY and USD summaries.
    const explicitCurrency = ch.currency
    const hasReliableWaste = ch.pricingReliable !== false
      && ch.avoidableWaste !== null
      && explicitCurrency !== null
    const resolvedCurrency: DisplayCurrency | null = hasReliableWaste
      ? (explicitCurrency ?? options.displayCurrency)
      : null

    if (resolvedCurrency !== null && ch.avoidableWaste !== null) {
      let bucket = buckets.get(resolvedCurrency)
      if (bucket === undefined) {
        bucket = {
          currency: resolvedCurrency,
          total: 0,
          oldToolReread: 0,
          cacheMissDiff: 0,
          retry: 0,
          pricedSessionCount: 0,
          scannedSessionCost: 0,
        }
        buckets.set(resolvedCurrency, bucket)
      }
      bucket.total += ch.avoidableWaste
      bucket.oldToolReread += ch.staleDragCost ?? 0
      bucket.cacheMissDiff += ch.cacheWasteCost ?? 0
      bucket.retry += ch.failedRetryCost ?? 0
      bucket.pricedSessionCount += 1
      const rowCostInCurrency = resolvedCurrency === 'USD'
        ? (options.usdExchangeRate > 0 ? row.cost / options.usdExchangeRate : 0)
        : row.cost
      bucket.scannedSessionCost += rowCostInCurrency
    } else if (ch.healthLevel !== 'ok') {
      unpricedAbnormalCount += 1
    }

    if (ch.healthLevel === 'warn' || ch.healthLevel === 'critical') {
      const hasPersistedTrail = ch.modelTrail !== undefined && ch.modelTrail.length > 0
      const rawTrail = hasPersistedTrail ? ch.modelTrail : fallbackTrailByRow.get(row)
      const modelTrailSource: 'persisted' | 'fallback' | undefined = hasPersistedTrail
        ? 'persisted'
        : rawTrail !== undefined && rawTrail.length > 0
          ? 'fallback'
          : undefined
      const modelTrail: GlobalModelTrailSegment[] | undefined = rawTrail !== undefined && rawTrail.length > 0
        ? rawTrail.map(seg => ({
          model: canonicalName(seg.model, options.canonical),
          rawModel: seg.model,
          ...(seg.provider !== undefined ? { provider: seg.provider } : {}),
          turns: seg.turns,
        }))
        : undefined
      abnormalList.push({
        sessionId: row.sessionId,
        ...(row.title !== undefined ? { title: row.title } : {}),
        ...(row.cwd !== undefined ? { cwd: row.cwd } : {}),
        modelSummary: row.modelSummary ?? '',
        ...(row.rawModelSummary !== undefined ? { rawModelSummary: row.rawModelSummary } : {}),
        ...(modelTrail !== undefined ? { modelTrail } : {}),
        ...(modelTrailSource !== undefined ? { modelTrailSource } : {}),
        healthLevel: ch.healthLevel,
        triggerReason: inferFallbackTriggerReason(ch),
        currency: resolvedCurrency,
        pricingReliable: resolvedCurrency !== null,
        extraLossTotal: resolvedCurrency !== null ? ch.avoidableWaste : null,
        oldToolReread: resolvedCurrency !== null ? ch.staleDragCost : null,
        cacheMissDiff: resolvedCurrency !== null ? (ch.cacheWasteCost ?? null) : null,
        retryCost: resolvedCurrency !== null ? (ch.failedRetryCost ?? null) : null,
        activeContextTokens: ch.activeContextTokens ?? ch.peakContextTokens,
        contextWindow: ch.contextWindow ?? 0,
        effectivePressure: ch.effectivePressure,
        oldToolRatio: ch.oldToolRatio ?? null,
        prefixRetention: ch.prefixRetention,
        latestCompactionPageFaults: ch.latestCompactionPageFaults ?? 0,
        modelSwitchCount: ch.modelSwitchCount ?? 0,
        lastTime: row.lastTime,
      })
    }
  }

  const currencyOrder: DisplayCurrency[] = options.displayCurrency === 'USD'
    ? ['USD', 'CNY']
    : ['CNY', 'USD']
  const extraLossByCurrency: GlobalExtraLossBucket[] = []
  for (const cur of currencyOrder) {
    const bucket = buckets.get(cur)
    if (bucket !== undefined) extraLossByCurrency.push(bucket)
  }

  const severityRank = (level: 'warn' | 'critical'): number => (level === 'critical' ? 2 : 1)
  abnormalList.sort((left, right) => {
    const leftHasLoss = left.pricingReliable && left.extraLossTotal !== null && left.extraLossTotal > 0
    const rightHasLoss = right.pricingReliable && right.extraLossTotal !== null && right.extraLossTotal > 0
    if (leftHasLoss !== rightHasLoss) return leftHasLoss ? -1 : 1
    if (leftHasLoss && rightHasLoss) {
      if (left.currency !== right.currency) {
        if (left.currency === options.displayCurrency) return -1
        if (right.currency === options.displayCurrency) return 1
      }
      const diff = (right.extraLossTotal ?? 0) - (left.extraLossTotal ?? 0)
      if (diff !== 0) return diff
    }
    const sevDiff = severityRank(right.healthLevel) - severityRank(left.healthLevel)
    if (sevDiff !== 0) return sevDiff
    const rotDiff = (right.oldToolRatio ?? -1) - (left.oldToolRatio ?? -1)
    if (rotDiff !== 0) return rotDiff
    const pressureDiff = right.effectivePressure - left.effectivePressure
    if (pressureDiff !== 0) return pressureDiff
    return right.lastTime - left.lastTime || (left.sessionId < right.sessionId ? -1 : 1)
  })

  const limit = options.abnormalLimit ?? GLOBAL_ABNORMAL_SESSION_LIMIT
  const unscannedReason = unscannedSessions > 0
    ? options.contextHealthSyncedAt !== undefined
      ? (hasNewerUnscanned ? 'needs-scan' as const : 'unavailable-logs' as const)
      : options.contextHealthSynced !== undefined
        ? (options.contextHealthSynced ? 'unavailable-logs' as const : 'needs-scan' as const)
        : undefined
    : undefined
  const toolAttribution = buildGlobalToolAttributionOverview(allSessionRows, {
    displayCurrency: options.displayCurrency,
    usdExchangeRate: options.usdExchangeRate,
    ...(options.from !== undefined ? { from: options.from } : {}),
    ...(options.to !== undefined ? { to: options.to } : {}),
  })
  return {
    totalSessions,
    scannedSessions,
    unscannedSessions,
    ...(unscannedReason !== undefined ? { unscannedReason } : {}),
    distribution,
    extraLossByCurrency,
    unpricedAbnormalCount,
    aggregates: {
      avgOldToolRatio: oldToolRatioCount > 0 ? oldToolRatioSum / oldToolRatioCount : null,
      avgCacheReuseRate: cacheReuseCount > 0 ? cacheReuseSum / cacheReuseCount : null,
      highPressureSessionCount,
      ...(modelSwitchSessionCount > 0 ? { modelSwitchSessionCount } : {}),
    },
    abnormalSessions: abnormalList.slice(0, limit),
    abnormalTotalCount: abnormalList.length,
    ...(toolAttribution !== undefined ? { toolAttribution } : {}),
  }
}

/**
 * Read every day file into records, in day-file order. An absent data
 * directory (nothing written yet) yields an empty list. Uncached — the
 * session-scoped route uses `readCachedRecords` so repeated chip /
 * usage-tab polls do not re-parse frozen files.
 * @param dir - the plugin's data directory.
 * @returns parsed records, or [] when the directory does not exist.
 */export async function readAllRecords(dir: string, logger: LoggerLike = consoleLogger): Promise<UsageRecord[]> {
  const records: UsageRecord[] = []
  for (const name of await listDayFiles(dir)) {
    records.push(...await readDayFile(dir, name, logger))
  }
  return records
}

/**
 * Build the full stats payload for one data directory: the rollup over every
 * frozen day file (advanced lazily and rewritten atomically when unabsorbed
 * frozen files appear) merged with a fresh read of today's file. Day files
 * named at or after today but already absorbed by a later rollup `upto` are
 * skipped, so a clock stepping back cannot count an absorbed file twice.
 * A failed rollup write logs and does not block the response — the next read
 * retries the absorption. The resolver prices each record as it is absorbed,
 * so the rollup carries rate identities (never prices). Changed pricing
 * fingerprints rebuild those identities from the original records.
 * @param dir - the plugin's data directory.
 * @param now - clock source for the frozen/today boundary (test seam).
 * @param resolve - the rate resolver (see {@link RateResolver}).
 * @returns the summary served to the web settings page.
 */
interface PricingBuildOptions {
  fingerprint: string
  /** Checked immediately before publishing derived state. */
  isCurrent: () => Promise<boolean>
}

/** History sync invalidations share the rollup lock queue, including temp files. */
export async function invalidateSummary(dir: string): Promise<void> {
  return withRollupLock(dir, async () => {
    for (const name of [ROLLUP_FILE_NAME, ROLLUP_TMP_FILE_NAME]) {
      await unlink(join(dir, name)).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      })
    }
  })
}

export async function buildSummary(
  dir: string,
  now: () => Date = () => new Date(),
  resolve: RateResolver = () => UNPRICED_KEY,
  logger: LoggerLike = consoleLogger,
  pricing?: PricingBuildOptions,
): Promise<TokenSummary & {
  dataDir: string
  costState?: CostState
  contextHealthBySession?: Record<string, ContextHealthRollupSummary>
}> {
  return withRollupLock(dir, () => buildSummaryLocked(dir, now, resolve, logger, pricing))
}

async function buildSummaryLocked(
  dir: string, now: () => Date, resolve: RateResolver, logger: LoggerLike,
  pricing: PricingBuildOptions | undefined,
): Promise<TokenSummary & {
  dataDir: string
  costState?: CostState
  contextHealthBySession?: Record<string, ContextHealthRollupSummary>
}> {
  const today = dayKey(now().getTime())
  const cached = (await readRollup(dir, logger)) ?? emptyRollup()
  const stored = { ...cached, byHour: cached.byHour ?? [] }
  // A stale aggregate shape rebuilds exactly like a pricing-fingerprint
  // change: the day files are re-absorbed so dimensions the old shape never
  // carried backfill over the whole history.
  // The rebuild runs once — the rewritten rollup carries the new format.
  const rebuild = stored.requiresRebuild === true
    || (pricing !== undefined && stored.pricingFingerprint !== pricing.fingerprint)
    || (stored.aggregateFormat ?? 1) !== ROLLUP_AGGREGATE_FORMAT
  const rollup = rebuild ? emptyRollup() : stored
  const names = await listDayFiles(dir)
  const cold: string[] = []
  const hot: string[] = []
  for (const name of names) {
    const day = fileDay(name)!
    if (day <= rollup.upto) continue
    if (day < today || (rebuild && day <= stored.upto)) cold.push(name)
    else hot.push(name)
  }
  let absorbed = rollup
  const usageFields = ['requests', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'failures', 'compactions'] as const
  const incomplete = async (): Promise<TokenSummary & { dataDir: string; costState: CostState }> => {
    logger.warn('[token-usage] historical source records are incomplete; retaining usage and hiding costs')
    const newer: UsageRecord[] = []
    for (const name of names) if (fileDay(name)! > stored.upto) newer.push(...await readDayFile(dir, name, logger))
    const { hourRateRows, ...cachedUsage } = stored
    cachedUsage.byHour = cached.byHour ?? foldHourRows(hourRateRows ?? [])
    return {
      dataDir: dir,
      ...mergeSummaries(cachedUsage, summarizeRecords(newer, resolve)),
      costState: 'history-incomplete',
      ...(stored.contextHealthBySession !== undefined ? { contextHealthBySession: stored.contextHealthBySession } : {}),
    }
  }
  if (rebuild && stored.sourceFiles?.some(name => !names.includes(name))) return incomplete()
  if (cold.length > 0) {
    // names are date-ascending, so the last cold file carries the new upto
    const records: UsageRecord[] = []
    const oldRecords: UsageRecord[] = []
    for (const name of cold) {
      const parsed = await readDayFileChecked(dir, name, logger)
      if (!parsed.complete && (pricing !== undefined || (rebuild && stored.upto !== ''))) return incomplete()
      const rows = parsed.records
      records.push(...rows)
      if (fileDay(name)! <= stored.upto) oldRecords.push(...rows)
    }
    if (rebuild && stored.upto !== '') {
      const recovered = summarizeRecords(oldRecords).total
      if (usageFields.some(field => (recovered[field] ?? 0) < (stored.total[field] ?? 0))) {
        return incomplete()
      }
    }
    absorbed = {
      upto: fileDay(cold[cold.length - 1]!)!,
      ...mergeSummaries(rollup, summarizeRecords(records, resolve)),
      aggregateFormat: ROLLUP_AGGREGATE_FORMAT,
      ...(pricing !== undefined ? { pricingFingerprint: pricing.fingerprint } : {}),
      sourceFiles: [...new Set([...rollup.sourceFiles ?? [], ...cold])].sort(),
      ...(stored.contextHealthBySession !== undefined ? { contextHealthBySession: stored.contextHealthBySession } : {}),
    }
    if (pricing === undefined || await pricing.isCurrent()) {
      await writeRollup(dir, absorbed).catch((error: unknown) => {
        logger.error('[token-usage] cannot write rollup:', error)
      })
    }
  } else if (rebuild && usageFields.some(field => (stored.total[field] ?? 0) > 0)) {
    return incomplete()
  }
  const fresh: UsageRecord[] = []
  let complete = true
  for (const name of hot) {
    const parsed = await readDayFileChecked(dir, name, logger)
    fresh.push(...parsed.records)
    complete &&= parsed.complete
  }
  const contextHealthBySession = absorbed.contextHealthBySession ?? stored.contextHealthBySession
  return {
    dataDir: dir,
    ...mergeSummaries(absorbed, summarizeRecords(fresh, resolve)),
    ...(pricing !== undefined && !complete ? { costState: 'history-incomplete' as const } : {}),
    ...(contextHealthBySession !== undefined ? { contextHealthBySession } : {}),
  }
}
