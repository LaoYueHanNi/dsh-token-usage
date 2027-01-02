/**
 * Browser-safe wire vocabulary of the token-usage plugin: the stats endpoint
 * path and the JSON shapes the web settings page consumes. No runtime imports
 * and no I/O, so the host half (route handler) and the browser half (settings
 * page) share one vocabulary, and the client bundle can inline this module.
 *
 * @module token-usage/wire
 */

import type { AuxKind, UsageRecord, WebTool } from './usage-record.ts'
import type { CompactionAttributionItem } from './compaction-attribution.ts'
import type { CacheSurvivalOverviewRow, PreSendCacheSnapshot } from './cache-survival.ts'

export type { AuxKind, UsageFields, UsageRecord, WebTool } from './usage-record.ts'
export type { CompactionAttributionItem, CompactionSourceKind } from './compaction-attribution.ts'
export type {
  CacheIdleWindow,
  CachePredictionMeta,
  CachePredictionReason,
  CachePredictionTier,
  CachePredictionVerdict,
  CacheSurvivalModel,
  CacheSurvivalOverviewRow,
  PreSendCacheSnapshot,
  PreSendCacheStatus,
  SessionCacheAnchor,
} from './cache-survival.ts'

/**
 * Normalize a list of excluded-cost provider route keys: drop non-strings and
 * empty strings (`''`), deduplicate, and sort lexicographically while preserving
 * exact route-key characters (whitespace is not trimmed).
 * @param list - optional raw provider route-key list.
 * @returns normalized, deduplicated, lexicographically sorted route keys.
 */
export function normalizeExcludedCostProviders(list?: readonly string[] | undefined): string[] {
  if (!Array.isArray(list) || list.length === 0) return []
  const seen = new Set<string>()
  for (const item of list) {
    if (typeof item === 'string' && item !== '') {
      seen.add(item)
    }
  }
  return [...seen].sort()
}

/**
 * Construct a read-only set of excluded-cost provider route keys from a raw list.
 * @param list - optional raw provider route-key list.
 * @returns normalized set of non-empty provider route keys.
 */
export function excludedCostProviderSet(list?: readonly string[] | undefined): ReadonlySet<string> {
  return new Set(normalizeExcludedCostProviders(list))
}

/**
 * Check whether a record/row's provider route key is excluded from cost calculation.
 * Missing or empty (`''`) provider keys always return `false`.
 * @param provider - route key on the record or aggregate cell.
 * @param excluded - normalized set of excluded provider route keys.
 * @returns `true` only when `provider` is non-empty and present in `excluded`.
 */
export function isProviderCostExcluded(
  provider: string | undefined,
  excluded: ReadonlySet<string> | undefined,
): boolean {
  if (provider === undefined || provider === '' || excluded === undefined || excluded.size === 0) {
    return false
  }
  return excluded.has(provider)
}

/**
 * Compare two excluded-cost provider configurations by their effective normalized
 * sets (deduplicated, sorted, ignoring empty/non-string entries). Treats `undefined`
 * and `[]` as equivalent (no excluded providers), suitable for runtime change
 * detection such as volatile config update checks.
 *
 * Use {@link excludedCostProvidersExactEqual} when persistence read-after-write
 * verification must distinguish `undefined` (unset) from an explicit `[]` override.
 */
export function excludedCostProvidersEqual(a: unknown, b: unknown): boolean {
  const na = Array.isArray(a) ? normalizeExcludedCostProviders(a as readonly string[]) : []
  const nb = Array.isArray(b) ? normalizeExcludedCostProviders(b as readonly string[]) : []
  if (na.length !== nb.length) return false
  for (let i = 0; i < na.length; i += 1) {
    if (na[i] !== nb[i]) return false
  }
  return true
}

/**
 * Compare two excluded-cost provider values strictly for settings persistence
 * read-after-write verification: `undefined` matches only `undefined` (never `[]`),
 * and arrays must contain only non-empty strings with identical normalized contents.
 */
export function excludedCostProvidersExactEqual(a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined) return a === b
  if (!Array.isArray(a) || !Array.isArray(b)) return false
  if (a.some(item => typeof item !== 'string' || item === '')) return false
  if (b.some(item => typeof item !== 'string' || item === '')) return false
  return excludedCostProvidersEqual(a, b)
}

/** Inclusive minimum value allowed for a custom provider cost multiplier. */
export const PROVIDER_COST_MULTIPLIER_MIN = 0.001

/** Inclusive maximum value allowed for a custom provider cost multiplier. */
export const PROVIDER_COST_MULTIPLIER_MAX = 100

/** Floating-point tolerance when treating a multiplier as equivalent to `1` or equal to another. */
const PROVIDER_COST_MULTIPLIER_EPS = 1e-9

/** Quick preset multipliers offered in the provider cost settings dialog. */
export const PROVIDER_COST_MULTIPLIER_PRESETS = [0.3, 0.5, 0.8, 1] as const

/** Return true when `value` is a finite number inside `[0.001, 100]`. */
export function isValidProviderCostMultiplier(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isFinite(value)
    && value >= PROVIDER_COST_MULTIPLIER_MIN
    && value <= PROVIDER_COST_MULTIPLIER_MAX
}

/**
 * Validate a raw `providerCostMultipliers` config field. Rejects non-objects,
 * blank/whitespace-only keys, non-numbers, `NaN`/`Infinity`, and values outside
 * `[0.001, 100]`.
 */
export function validateProviderCostMultipliers(raw: unknown): void {
  if (raw === undefined) return
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('TokenUsageConfig: "providerCostMultipliers" must be an object mapping provider route keys to numbers')
  }
  for (const [rawKey, value] of Object.entries(raw)) {
    const key = rawKey.trim()
    if (key === '') {
      throw new Error('TokenUsageConfig: "providerCostMultipliers" keys must be non-empty strings')
    }
    if (!isValidProviderCostMultiplier(value)) {
      throw new Error(
        `TokenUsageConfig: "providerCostMultipliers[${rawKey}]" must be a finite number within ${String(PROVIDER_COST_MULTIPLIER_MIN)}–${String(PROVIDER_COST_MULTIPLIER_MAX)}`,
      )
    }
  }
}

/**
 * Normalize a provider-cost multiplier record: trim keys, drop blank/invalid
 * entries, omit redundant `1` entries (`|v - 1| < 1e-9`), and sort keys stably.
 */
export function normalizeProviderCostMultipliers(
  raw?: Readonly<Record<string, number>> | undefined,
): Record<string, number> {
  if (raw === undefined || typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const deduped = new Map<string, number>()
  for (const [rawKey, value] of Object.entries(raw)) {
    const key = rawKey.trim()
    if (key === '' || !isValidProviderCostMultiplier(value)) continue
    if (Math.abs(value - 1) < PROVIDER_COST_MULTIPLIER_EPS) {
      deduped.delete(key)
      continue
    }
    deduped.set(key, value)
  }
  const sortedKeys = [...deduped.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const out: Record<string, number> = {}
  for (const key of sortedKeys) {
    out[key] = deduped.get(key)!
  }
  return out
}

/** Build a read-only lookup map from a raw `providerCostMultipliers` object. */
export function providerCostMultiplierMap(
  raw?: Readonly<Record<string, number>> | undefined,
): ReadonlyMap<string, number> {
  const normalized = normalizeProviderCostMultipliers(raw)
  return new Map(Object.entries(normalized))
}

/**
 * Serialize a multiplier map or record to a sorted plain object, returning
 * `undefined` when empty so wire payloads stay lean when unused.
 */
export function serializeProviderCostMultipliers(
  source?: ReadonlyMap<string, number> | Readonly<Record<string, number>> | undefined,
): Record<string, number> | undefined {
  if (source === undefined) return undefined
  const entries = source instanceof Map ? [...source.entries()] : Object.entries(source)
  const raw: Record<string, number> = {}
  for (const [k, v] of entries) raw[k] = v
  const normalized = normalizeProviderCostMultipliers(raw)
  return Object.keys(normalized).length > 0 ? normalized : undefined
}

/**
 * Compare two `providerCostMultipliers` values by their effective normalized
 * maps (omitting redundant `1` entries, sorting keys). Treats `undefined` and
 * `{}` as equivalent.
 */
export function providerCostMultipliersEqual(a: unknown, b: unknown): boolean {
  const na = normalizeProviderCostMultipliers(a as Readonly<Record<string, number>> | undefined)
  const nb = normalizeProviderCostMultipliers(b as Readonly<Record<string, number>> | undefined)
  const ka = Object.keys(na)
  const kb = Object.keys(nb)
  if (ka.length !== kb.length) return false
  for (let i = 0; i < ka.length; i += 1) {
    const key = ka[i]!
    if (key !== kb[i]) return false
    if (Math.abs(na[key]! - nb[key]!) >= PROVIDER_COST_MULTIPLIER_EPS) return false
  }
  return true
}

/**
 * Strict comparison for persistence read-after-write verification:
 * `undefined` matches only `undefined`, and every entry must be valid.
 */
export function providerCostMultipliersExactEqual(a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined) return a === b
  if (typeof a !== 'object' || a === null || Array.isArray(a)) return false
  if (typeof b !== 'object' || b === null || Array.isArray(b)) return false
  for (const [k, v] of Object.entries(a)) {
    if (k.trim() === '' || !isValidProviderCostMultiplier(v)) return false
  }
  for (const [k, v] of Object.entries(b)) {
    if (k.trim() === '' || !isValidProviderCostMultiplier(v)) return false
  }
  return providerCostMultipliersEqual(a, b)
}

/**
 * Resolve the effective billing multiplier for one provider route key.
 * Exclusion always takes precedence (`0`), then a valid custom multiplier,
 * otherwise `1`.
 */
export function resolveProviderCostMultiplier(
  provider: string | undefined,
  excluded: ReadonlySet<string> | undefined,
  multipliers: ReadonlyMap<string, number> | undefined,
): number {
  if (isProviderCostExcluded(provider, excluded)) return 0
  if (provider === undefined || provider === '' || multipliers === undefined || multipliers.size === 0) {
    return 1
  }
  const value = multipliers.get(provider)
  if (value !== undefined && isValidProviderCostMultiplier(value)) {
    return value
  }
  return 1
}

/** Format a cost multiplier without trailing zeroes (e.g. `0.5`, `1.25`, `0.333`). */
export function formatCostMultiplier(value: number): string {
  if (!Number.isFinite(value)) return '1'
  return Number(value.toFixed(3)).toString()
}

/** The stats endpoint path, served by the host half's webServer route. */
export const STATS_PATH = '/token-usage/stats'

/**
 * The request-image compression preview endpoint path: an admission-guarded
 * `GET ?sessionId=&variantId=&kind=original|compressed` serving one recorded
 * side of a compressed image for the comparison dialog.
 */
export const IMAGE_PREVIEW_PATH = '/token-usage/image-preview'

/** The CSV export endpoint path, served by the host half's webServer route. */
export const EXPORT_PATH = '/token-usage/export'

/** The annual report JSON endpoint path, served by the host half's webServer route. */
export const ANNUAL_REPORT_PATH = '/token-usage/annual-report'

/** The range bill-share snapshot endpoint path, served by the host half's webServer route. */
export const BILL_SHARE_PATH = '/token-usage/bill-share'

/** Maximum inclusive day span accepted by {@link BILL_SHARE_PATH}. */
export const BILL_SHARE_MAX_DAYS = 366

/** Export dimensions accepted by {@link EXPORT_PATH}. */
export const EXPORT_KINDS = ['daily', 'project', 'model', 'session', 'provider', 'records'] as const

/** One of {@link EXPORT_KINDS}. */
export type ExportKind = typeof EXPORT_KINDS[number]

/** Supported CSV export header/value languages. */
export type ExportLang = 'zh' | 'en'

/** Whether a value is one of {@link EXPORT_KINDS}. */
export function isExportKind(value: unknown): value is ExportKind {
  return (EXPORT_KINDS as readonly unknown[]).includes(value)
}

/** The pricing-overview endpoint path: the full cloud-mirror model list,
 * filter-free by design — the overview is not a filtered usage view. */
export const PRICING_PATH = '/token-usage/pricing'
export const PRICING_SYNC_PATH = '/token-usage/pricing-sync'
export const ASSOCIATIONS_PATH = '/token-usage/pricing-associations'
export const CUSTOM_PRICING_PATH = '/token-usage/custom-pricing'

/** Returned only after a validated pricing mirror has been saved. */
export interface PricingSyncResult {
  version: number
  updatedAt: number
  models: number
  aliasPatterns: number
  usdExchangeRate: number
}

/** How much of the stats payload a consumer asked for. `full` is the
 * settings page's whole CostedSummary; `session` is the usage tab; `chip`
 * is the header strip (totals only); `providers` is the lightweight whole-ledger
 * provider list for settings; `alerts` is the lightweight budget + peak-schedule
 * snapshot for proactive reminders; `sidebar-summary` is the today-only lean
 * summary backing the resident left-sidebar mini card. */
export type StatsFields = 'chip' | 'session' | 'full' | 'providers' | 'alerts' | 'cache-survival' | 'sidebar-summary'

/**
 * How a session-scoped read describes its range. `self` is the root session
 * alone; `subtree` folds the root and every subagent descendant. The host
 * expands the range from its own session-metadata lineage index, so a scope
 * read's URL stays a constant length no matter how large the subtree is —
 * the reason this vocabulary replaced explicit `sessionId` lists.
 */
export type StatsScope = 'self' | 'subtree'

/** Query key carrying the scope's root session id. */
export const ROOT_PARAM = 'root'
/** Query key carrying the scope kind; omitted means `self`. */
export const SCOPE_PARAM = 'scope'

/** Lifecycle modes the host's `subagent/catalog` (v0–v3) and
 * `subagent/descriptor` state for a child. `external` only ever comes from a
 * catalog entry: an external child runs elsewhere and has no local session,
 * hence no descriptor of its own. */
export const SUBAGENT_MODES = ['one-shot', 'continuable', 'external'] as const

/** One of {@link SUBAGENT_MODES}. */
export type SubagentMode = typeof SUBAGENT_MODES[number]

/** Whether a value is one of {@link SUBAGENT_MODES} (the tolerant read every
 * duck-typed catalog / descriptor field goes through). */
export function isSubagentMode(value: unknown): value is SubagentMode {
  return (SUBAGENT_MODES as readonly unknown[]).includes(value)
}

/** Encode one repeated query key (`sessionId=a&sessionId=b`). Empty list yields ''. */
export function encodeRepeatedParam(key: string, values: readonly string[]): string {
  return values.map(value => `${key}=${encodeURIComponent(value)}`).join('&')
}

/**
 * Parse every occurrence of `key` off a URL or `URLSearchParams`, dropping
 * blanks and duplicates, preserving first-seen order.
 */
export function decodeRepeatedParam(source: URL | URLSearchParams, key: string): string[] {
  const params = source instanceof URL ? source.searchParams : source
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of params.getAll(key)) {
    if (value === '' || seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

/**
 * One child-row group: the row's id (first token) plus every session id
 * folded into that row. Tree scope sends `[child, ...descendants]`; session
 * scope sends `[child]` alone. Tokens are comma-joined on the wire.
 */
export interface ChildGroup {
  id: string
  sessionIds: readonly string[]
}

/** Encode child groups as repeated `childId=<id>[,member…]` parameters. */
export function encodeChildGroups(groups: readonly (readonly string[])[]): string {
  return groups
    .filter(group => group.length > 0 && group[0] !== '')
    .map(group => `childId=${encodeURIComponent(group.join(','))}`)
    .join('&')
}

/** Parse `childId=` groups; the first comma-separated token is the row id. */
export function decodeChildGroups(source: URL | URLSearchParams): ChildGroup[] {
  const params = source instanceof URL ? source.searchParams : source
  const seen = new Set<string>()
  const out: ChildGroup[] = []
  for (const value of params.getAll('childId')) {
    if (value === '') continue
    const sessionIds = value.split(',').filter(id => id !== '')
    const id = sessionIds[0]
    if (id === undefined || seen.has(id)) continue
    seen.add(id)
    out.push({ id, sessionIds })
  }
  return out
}

/**
 * Build the stats query string (including the leading `?`, or '' when
 * unconstrained). A `root` request describes a RANGE RULE: the host expands
 * `scope` from its session-metadata lineage index, so the URL never grows
 * with the number of subagents — a subtree of 150+ sessions used to push the
 * request line past Node's 16 KiB header limit (HTTP 431). `scope=self` is
 * the default and is omitted from the wire.
 *
 * The explicit `sessionIds` / `childGroups` form is retained for legacy
 * callers (older browser bundles, hand-written URLs and tests); new client
 * code must use `root`, and the two forms are mutually exclusive.
 * `fields: 'full'` is omitted — that is the default the settings page hits.
 */
export function encodeStatsQuery(options: {
  root?: string
  scope?: StatsScope
  sessionIds?: readonly string[]
  childGroups?: readonly (readonly string[])[]
  fields?: StatsFields
  model?: string
  provider?: string
}): string {
  const parts: string[] = []
  if (options.root !== undefined && options.root !== '') {
    parts.push(`${ROOT_PARAM}=${encodeURIComponent(options.root)}`)
    if (options.scope === 'subtree') parts.push(`${SCOPE_PARAM}=subtree`)
  } else {
    // Legacy explicit-id form. Never produced by the browser half.
    if (options.sessionIds !== undefined && options.sessionIds.length > 0) {
      parts.push(encodeRepeatedParam('sessionId', options.sessionIds))
    }
    const children = options.childGroups !== undefined ? encodeChildGroups(options.childGroups) : ''
    if (children !== '') parts.push(children)
  }
  if (options.fields !== undefined && options.fields !== 'full') {
    parts.push(`fields=${options.fields}`)
  }
  if (options.model !== undefined && options.model !== '') {
    parts.push(`model=${encodeURIComponent(options.model)}`)
  }
  if (options.provider !== undefined && options.provider !== '') {
    parts.push(`provider=${encodeURIComponent(options.provider)}`)
  }
  return parts.length === 0 ? '' : `?${parts.join('&')}`
}

/**
 * Encode a session-scope id list as a `sessionId=` query fragment pair:
 * every id becomes its own `sessionId=<encoded>` parameter (RFC-style
 * `?a=1&a=2`), so a parent-and-children fetch aggregates the whole subtree
 * in one request. The empty list yields '' (no query string at all).
 * @param ids - the session ids to filter by.
 */
export function encodeSessionScope(ids: readonly string[]): string {
  return encodeStatsQuery({ sessionIds: ids })
}

/**
 * Parse the `sessionId=` parameters off a URL or a parsed `URLSearchParams`:
 * every occurrence of the key becomes one entry, in URL order (so a parent
 * + children fetch preserves the caller-supplied order). Empty values are
 * dropped (defensive: a `?sessionId=` blank yields no entry) and duplicates
 * are deduped.
 * @param source - the URL or its parsed params.
 * @returns the deduplicated id list.
 */
export function decodeSessionScope(source: URL | URLSearchParams): string[] {
  return decodeRepeatedParam(source, 'sessionId')
}

/**
 * Parse a scope-rule read off a URL or its parsed params. Returns undefined
 * when no `root` is present — a whole-log read, or a legacy explicit-id read
 * that still carries `sessionId` / `childId` parameters. A missing or
 * unrecognized `scope` means `self`.
 */
export function decodeStatsScope(source: URL | URLSearchParams): { root: string; scope: StatsScope } | undefined {
  const params = source instanceof URL ? source.searchParams : source
  const root = params.get(ROOT_PARAM)
  if (root === null || root === '') return undefined
  return { root, scope: params.get(SCOPE_PARAM) === 'subtree' ? 'subtree' : 'self' }
}

/**
 * The quota endpoint path: the input-bar quota button polls this for the
 * current provider's rate-limit / balance snapshot. Served by the host
 * half's quota route; the query carries `?session=<id>` so the host can
 * resolve the provider the ACTIVE session is using.
 */
export const QUOTA_PATH = '/token-usage/quota'

/**
 * The aggregated quota overview endpoint path: serves every configured,
 * adapter-backed provider's quota snapshot in one response for the global
 * Subscriptions tab. Unconfigured and unsupported providers are omitted.
 */
export const QUOTAS_PATH = '/token-usage/quotas'

/**
 * Custom per-provider quota configuration endpoint path (`GET`/`PUT`/`DELETE`).
 * Served by `token-usage-quota`: returns active DSH providers, declarative
 * template metadata, and saved rules (with boolean secret presence flags only —
 * never raw secret values), and persists non-secret rules into settings while
 * routing secrets exclusively to the host's `credentials` service.
 */
export const QUOTA_CUSTOM_CONFIG_PATH = '/token-usage/quota/custom'

/**
 * Custom per-provider quota live connectivity test endpoint (`POST`).
 * Evaluates draft or stored credentials on the host without persisting secrets
 * or polluting the quota cache, returning normalized windows or a friendly error.
 */
export const QUOTA_CUSTOM_TEST_PATH = '/token-usage/quota/custom/test'

/**
 * Zhipu GLM Coding Plan reset-card auto-redeem configuration endpoint (`GET`/`PUT`).
 * Served by `token-usage-quota`: reads and persists the non-secret `{ enabled, before }`
 * knobs under the quota sub-component settings namespace.
 */
export const QUOTA_GLM_AUTO_REDEEM_PATH = '/token-usage/quota/glm-auto-redeem'

/** The migration-progress endpoint path, polled by the browser card. */
export const MIGRATION_PATH = '/token-usage/migration'

/**
 * The directory-guard endpoint path, consulted by the browser card before a
 * staged directory save commits. The settings wire swallows a refused write
 * (the bound scope recovers silently and never rejects), so this route is the
 * one channel that can tell the card WHY a save would not land.
 */
export const DIR_GUARD_PATH = '/token-usage/dir-guard'

/**
 * The full-sync endpoint path: the card's manual "scan again" affordance.
 * `POST` starts one full scan over every session log (the same scan the
 * one-shot startup sync ran on first install — list + read + dedupe), and
 * `GET` returns the live progress. The scan is fire-and-forget on the host
 * side, so the card polls while it runs.
 */
export const FULL_SYNC_PATH = '/token-usage/full-sync'

/** The guard's verdict for one would-be directory save. */
export interface DirectoryGuardView {
  /** True when the Host's section validator would refuse the save right now. */
  blocked: boolean
  /** Sessions mid-conversation (an open turn) at verdict time, for the notice's number. */
  interactingSessions: number
}

/**
 * The view of one full-sync run: what the route returns to a poll, and what
 * the card's section reads. `idle` means no run has been triggered (or the
 * last one settled and the card cleared it); `running` carries the live
 * counts the card renders as a progress bar; `done` and `failed` are the
 * terminal states the card holds on screen until the next run.
 * `ignoredImported` counts DeepSeek chat imported events the scan skipped;
 * it is omitted while zero (and by hosts that predate it).
 */
export type FullSyncView =
  | { status: 'idle' }
  | { status: 'running'; processed: number; total: number; added: number; skipped: number; removed: number; failedSessions: number; ignoredImported?: number; contextHealthScanned?: number }
  | { status: 'done'; processed: number; total: number; added: number; skipped: number; removed: number; failedSessions: number; ignoredImported?: number; contextHealthScanned?: number }
  | { status: 'failed'; error: string }

/** Aggregated token counts over one group of records. */
export interface UsageTotals {
  /** Number of recorded provider-billed calls: plain requests plus
   * compaction summarize requests (records without provider usage count
   * here). Failed requests never join this count — see {@link failures}. */
  requests: number
  /** Uncached input tokens; billed input = input + cacheRead + cacheWrite. */
  inputTokens: number
  /** Output tokens. */
  outputTokens: number
  /** Cache-hit input tokens. */
  cacheReadTokens: number
  /** Cache-write input tokens. */
  cacheWriteTokens: number
  /** Compaction summarize requests in this group; absent on legacy rollups
   * (reads as 0). Plain requests = `requests - (compactions ?? 0)`. */
  compactions?: number
  /** Failed model requests in this group (`turn/end` LLM errors plus
   * `llm/retry` scheduled after a failed attempt); absent on legacy
   * rollups and pre-failure shapes (reads as 0). Success rate =
   * requests / (requests + failures) is attempt-level, not turn-level. */
  failures?: number
  /** Failure counts by the provider-neutral `LlmFailure.code`
   * (`{ RATE_LIMIT: 16, TRANSPORT: 2, … }`); absent when the
   * group holds no failures or the shape predates the key (reads as an
   * empty map). Sums to `failures` when present. Codes are an open set:
   * unknown future codes read verbatim. */
  failuresByCode?: Record<string, number>
  /** Internal accumulators behind the model card's performance view: the
   * streaming samples' tokens-per-second and first-token-latency sums with
   * their count, the same samples' output-token and end-to-end latency sums
   * (for the effective speed), plus the end-to-end latency sum and valid
   * timing count over all successful requests. Requests without timing never
   * contribute to a performance mean.
   * Absent on legacy rollups and
   * pre-timing shapes (reads as no samples) — the means are derived at the
   * cost layer, never stored. Timing figures follow the records' own
   * `latencyMs` / `firstTokenLatencyMs`; a streaming sample is one whose
   * generation span (latency − first token) reached the recorder's
   * streaming threshold, so non-streaming one-shot responses never poison
   * the speed mean. */
  perfStreamTpsSum?: number
  perfStreamFirstMsSum?: number
  perfStreamOutputSum?: number
  perfStreamLatencyMsSum?: number
  perfStreamCount?: number
  perfLatencyMsSum?: number
  perfLatencyCount?: number
}

/** Per-model performance means the model card's performance view renders.
 * Derived at the cost layer from the totals' timing accumulators — never
 * persisted itself, so a filter/merge re-derivation stays exact. */
export interface ModelPerf {
  /** Mean decode-only output speed over the streaming samples, tokens per
   * second (the per-request token rate averaged across samples). */
  tokensPerSec: number
  /** End-to-end effective output speed over the same streaming samples:
   * their total output tokens divided by their total elapsed time (first-token
   * wait + generation), tokens per second. The performance view ranks and
   * scales bars by this measure so a long first-token wait counts against a
   * route; absent only on legacy payloads lacking the token/elapsed sums. */
  effectiveTokensPerSec?: number
  /** Mean first-token latency over the same streaming samples, ms. */
  firstTokenMs: number
  /** Mean end-to-end latency over successful requests with valid timing, ms. */
  latencyMs: number
  /** Successful requests with valid latency; untimed requests are excluded. */
  timedRequests: number
  /** Streaming sample count the speed/first-token means fold from; below
   * {@link MIN_PERF_SAMPLES} the row reads 「样本不足」 instead of a full
   * figures cell. */
  samples: number
}

/** One provider route's slice of a model's performance means: the model
 * card's speed view expands a multi-provider model into these subrows so a
 * fast and a slow route are never averaged into one figure. Derived at the
 * cost layer from the provider-tagged rate rows; never persisted. */
export interface ModelProviderPerf {
  /** Route key; `''` is the unattributed group (never merged into a named route). */
  provider: string
  /** The route's own means. Hosts omit routes without valid timing; the
   * optional shape keeps clients tolerant of hand-built or legacy payloads. */
  perf?: ModelPerf
}

/** Smallest streaming sample count a performance figures cell trusts; below
 * it the row still shows its mean speed but annotated 「样本不足」. */
export const MIN_PERF_SAMPLES = 5

/** Per-bucket billed costs (¥) matching the four token buckets. */
export interface BucketCosts {
  inputCost: number
  outputCost: number
  cacheReadCost: number
  cacheWriteCost: number
}

/** One per-day aggregation row, keyed by local date `YYYY-MM-DD`. */
export interface UsageDayRow {
  day: string
  totals: UsageTotals
  /** Billed cost (¥) of this day under the active pricing table; attached
   * at the cost layer (`attachCosts`) when pricing is ready, never persisted
   * in the rollup file. */
  cost?: number
  /** Per-bucket billed costs (¥) when pricing is ready. */
  inputCost?: number
  outputCost?: number
  cacheReadCost?: number
  cacheWriteCost?: number
  /** Billed cost (¥) of peak-slot requests (`rate.slot >= 0`) on this day;
   * present only when pricing is ready and at least one peak request billed > 0. */
  peakCost?: number
  /** Estimated cost saved (¥) by cache reads relative to input rates on this day;
   * present only when pricing is ready and saving > 0. */
  cacheSavedCost?: number
}

/** One active calendar day cell in the trend card's multi-week heatmap. */
export interface UsageHeatmapDay {
  /** Local calendar day key `YYYY-MM-DD`. */
  day: string
  /** Total tokens across all four buckets on this day. */
  tokens: number
  /** Completed request count on this day. */
  requests: number
  /** Billed cost (¥) of this day under the active pricing, exclusion, and
   * multiplier rules; omitted when `costState !== 'ready'`. */
  cost?: number
}

/** Optional comparison-period alignment strategy for bounded whole-scope queries. */
export type PeriodCompareMode = 'contiguous' | 'prev-week' | 'prev-month'

/** Equal-length previous-period aggregate backing KPI delta (%) and daily
 * average captions on the whole-scope dashboard. */
export interface PeriodComparison {
  /** Inclusive start day (`YYYY-MM-DD`) of the active window. */
  currentFrom: string
  /** Inclusive end day (`YYYY-MM-DD`) of the active window. */
  currentTo: string
  /** Inclusive calendar day count of the active window (`>= 1`). */
  spanDays: number
  /** Inclusive start day (`YYYY-MM-DD`) of the equal-length previous window. */
  previousFrom: string
  /** Inclusive end day (`YYYY-MM-DD`) of the equal-length previous window. */
  previousTo: string
  /** Aggregated token and request totals for the previous period. */
  previousTotal: UsageTotals
  /** Billed cost (¥) of the previous period under the active pricing,
   * exclusion, and multiplier rules; omitted when `costState !== 'ready'`. */
  previousCost?: number
}

/** Folded summary of auxiliary (bypass) model calls grouped by {@link AuxKind}.
 * Attached to nearby main-conversation points when aux bars are hidden, or to
 * folded buckets/bars when aux calls are displayed inline. */
export interface RequestAuxDetail {
  kind: AuxKind
  count: number
  tokens: number
  cost?: number
}

/** Session-wide count and token/cost total of auxiliary (bypass) calls in the
 * scoped window, so the single-session trend header can expose an opt-in
 * "include aux" toggle without hiding billed totals. */
export interface SessionAuxSummary {
  count: number
  tokens: number
  cost?: number
}

/** One per-request token total in time order (session-scoped reads only).
 * The usage tab's `fields=session` response is already time-bucketed: `count`
 * and `end` are set, and the chart plots the points without folding again.
 * A raw (unbucketed) point has only `time` + `tokens` plus optional detail
 * fields (four buckets, billed cost, failure/compaction markers, models). */
/** One image-compression anchor attached to a trend-chart request point/bucket. */
export interface RequestImageCompressionMarker {
  /** Attachment id (used for per-point deduplication). */
  attachmentId: string
  /** Whether the compressed image originated from a user upload or tool output. */
  source: 'user' | 'tool'
  /** Active compression preset when this record was written. */
  preset: 'compact' | 'balanced' | 'quality'
  originalBytes: number
  compressedBytes: number
  savedBytes: number
  /** Loop turn index from `llm/stream` options when available. */
  turn?: number
  /** Loop step index from `llm/stream` options when available. */
  step?: number
  /** Optional display filename of the compressed image. */
  name?: string
}

export interface RequestPoint {
  /** Session-event wall time, or the bucket start when `count` is set. */
  time: number
  /** Total tokens across the four buckets (0 for a request without usage). */
  tokens: number
  /** Requests folded into this bucket; absent on a raw per-request point. */
  count?: number
  /** Bucket end (exclusive), epoch ms; absent on a raw per-request point. */
  end?: number
  /** Uncached input tokens in this point/bucket (optional for legacy shapes). */
  inputTokens?: number
  /** Output tokens in this point/bucket (optional for legacy shapes). */
  outputTokens?: number
  /** Cache-read tokens in this point/bucket (optional for legacy shapes). */
  cacheReadTokens?: number
  /** Cache-write tokens in this point/bucket (optional for legacy shapes). */
  cacheWriteTokens?: number
  /** Billed cost (¥) of this point/bucket when pricing is ready. */
  cost?: number
  /** Per-bucket billed costs (¥) when pricing is ready (optional for legacy shapes). */
  inputCost?: number
  outputCost?: number
  cacheReadCost?: number
  cacheWriteCost?: number
  /** Billed cost (¥) from peak-slot calls in this point/bucket; present only when > 0. */
  peakCost?: number
  /** True when every priced request in this point/bucket hit a peak slot (`rate.slot >= 0`). */
  peak?: true
  /** Failed attempt count associated with this point/bucket (for baseline markers). */
  failures?: number
  /** Compaction summarize requests in this point/bucket (for baseline markers). */
  compactions?: number
  /** Canonical model names participating in this point/bucket (for highlight linking). */
  models?: readonly string[]
  /** True when every call represented by this point/bar is an auxiliary bypass
   * call (renders visually de-emphasized when "include aux" is enabled). */
  isAux?: true
  /** Auxiliary call kind when this point represents a single auxiliary kind. */
  auxKind?: AuxKind
  /** Auxiliary call breakdown attached to this point (folded from nearby bypass
   * calls in main-only mode, or merged across folded bars in include-aux mode). */
  auxDetails?: readonly RequestAuxDetail[]
  /** Active-compaction advisory/decision events anchored to this point/bucket
   * (baseline markers + hover tooltip details). */
  advisories?: readonly RequestAdvisoryMarker[]
  /** First-time request-image compression events anchored to this point/bucket. */
  imageCompressions?: readonly RequestImageCompressionMarker[]
}

/** Per-child row the usage tab's subagent table reads (no chart / pricing). */
export interface ChildUsageSummary {
  costState?: CostState
  total: UsageTotals
  totalCost: number
  unpricedModels: string[]
  /** Timing aggregates derived server-side from this group's usage records.
   * Absent when no request in the group carried timing. Covers only
   * post-install recorded requests, unlike the header's projection figures. */
  timing?: ChildTiming
}

/** The buckets the usage view's TTFT / throughput cells read. Same shape as
 * the framework's `SessionStatsProjection` aggregates, but computed by the
 * host from persisted records instead of the runtime session mirror. */
export interface ChildTiming {
  /** Summed first-token latency over `ttftSteps`. */
  ttftMs: number
  /** Steps carrying a recorded first token. */
  ttftSteps: number
  /** Summed decode wall time (first token → message). */
  decodeMs: number
  /** Summed provider output tokens over the same steps. */
  decodeTokens: number
}

/**
 * Host-authoritative execution duration and active-turn summary over a session
 * or subtree (`self` / `subtree`). Folded from own session events (skipping
 * fork-inherited prefixes and imported-history events) so every KPI tile in the
 * session view shares one ownership boundary and one `asOf` snapshot cut.
 */
export interface ExecutionTimingSummary {
  /** Summed model wall time (`step/start` → `assistant/message`) across scoped sessions, ms. */
  llmMs: number
  /** Summed matched `tool/call` → `tool/result` wall time across scoped sessions, ms
   * (includes parallel overlap and approval / user-question wait). */
  toolMs: number
  /** Summed first-token latency across steps that emitted a first token, ms. */
  ttftMs: number
  /** Summed decode wall time (`firstToken` → `assistant/message`) across steps reporting output tokens, ms. */
  decodeMs: number
  /** Distinct turns with at least one closed non-imported `step/end` across scoped sessions. */
  turns: number
  /** Closed non-imported `step/end` count across scoped sessions. */
  steps: number
  /** Distinct turns belonging to the focused root session alone (emitted on `subtree` scopes with >1 session). */
  selfTurns?: number
  /** Merged union wall-clock duration (ms) of all turns across scoped sessions at snapshot time `asOf`. */
  wallMs: number
  /** Number of currently open live turns across scoped sessions at snapshot time (`> 0` drives popover ticking). */
  activeTurnCount: number
  /** Number of scoped sessions whose logs were readable and folded into this summary. */
  contributingSessions: number
  /** Number of scoped sessions whose logs failed to open or validate. */
  missingSessions?: number
}

/** One direct child's identity as the usage tab's subagent table renders
 * its name column. Every field but `id` is absent when the session logs
 * never stated it (children created before DSH 0.2.2 have no name). */
export interface SubagentIdentity {
  /** The child's id — a local session id, or the provider-assigned id of an
   * external child (which owns no local session and no usage). */
  id: string
  /** Semantic name (`researcher`, `agent-1`, …) from the parent's
   * `subagent/catalog`; the row's name badge. */
  name?: string
  /** Delegation label: the short description the child was created with. */
  label?: string
  /** Lifecycle mode; `external` rows are listed but never drilled into and
   * contribute nothing to the ledger. */
  mode?: SubagentMode
  /** The child's latest `session/title` text, when its log carried one. */
  title?: string
}

/**
 * The subagent table's identity block of one `fields=session` read. The
 * browser's session mirror cannot supply it: that mirror skips external
 * children outright and carries neither a child's name nor its label as
 * separate fields, so the host states the roster from its folded catalog
 * facts. The table still lists LOCAL rows from the mirror (that is what
 * makes them drillable) and reads this block for their name / label; rows
 * marked external exist only here.
 */
export interface SubagentRoster {
  /** Whether the lineage root's `team/mode` selection is on. Omitted when
   * the root's log never recorded a selection. */
  teamMode?: boolean
  /** Every direct child the metadata index knows, in index order. */
  children: readonly SubagentIdentity[]
}

/** One direct side-conversation child's identity as the usage tab's side
 * conversation table renders its title column and drills into it. */
export interface SideConversationIdentity {
  /** The side conversation's local session id. */
  id: string
  /** The side conversation's latest `session/title` text, when recorded. */
  title?: string
}

/** Immediate parent session identity for drilling back from a subagent or
 * side conversation (even when archived and absent from the client mirror). */
export interface ParentSessionRef {
  id: string
  title?: string
}

/** One per-hour × per-model × per-provider aggregation row, keyed by local `YYYY-MM-DDTHH`. */
export interface UsageHourRow {
  hour: string
  model: string
  /** Route key of the requests in this cell; absent when unattributed. */
  provider?: string
  totals: UsageTotals
  /** Billed cost (¥) under the active pricing table when hourly rates are available. */
  cost?: number
  /** Per-bucket billed costs (¥) when hourly rates are available. */
  inputCost?: number
  outputCost?: number
  cacheReadCost?: number
  cacheWriteCost?: number
  /** Billed cost (¥) of peak-slot requests in this row, present only when > 0. */
  peakCost?: number
}

/** A token-only hourly cell with the rate identity shared by its requests. */
export interface UsageHourRateRow extends Pick<UsageHourRow, 'hour' | 'model' | 'provider' | 'totals'> {
  rate: RateKey
}

/** One per-model aggregation row (token counts only; see the cost layer below). */
export interface UsageModelRow {
  model: string
  totals: UsageTotals
}

/**
 * One per-provider aggregation row, keyed by the route key (`provider`) the
 * records carried. `''` is the unattributed group — pre-field history and
 * auxiliary rows whose route never landed in a session log. It is listed as
 * its own row (never folded into a named provider, never dropped), so the
 * dimension's totals reconcile with the top line.
 */
export interface UsageProviderRow {
  /** Route key; `''` groups every unattributed record. */
  provider: string
  totals: UsageTotals
}

/** Per-million-token prices of one rate node, in ¥ (RMB). */
export interface ModelPricing {
  /** Uncached input price, ¥ per million tokens. */
  inputPerMillion: number
  /** Output price, ¥ per million tokens. */
  outputPerMillion: number
  /** Cache-hit input price, ¥ per million tokens. */
  cacheReadPerMillion?: number
  /** Cache-write input price, ¥ per million tokens. */
  cacheWritePerMillion?: number
}

/** One peak window of a day, half-open [startMinute, endMinute) in local minutes. */
export interface RateWindow {
  startMinute: number
  endMinute: number
  /**
   * True for the post-midnight tail (`[0, end)`) split from an overnight peak
   * window (`start > end`): date/weekday filters (`daysOfWeek`, `offDays`,
   * `workDays`) evaluate against the previous calendar day when true.
   */
  inheritedFromPreviousDay?: boolean
}

/** Named holiday/exception calendar from the cloud pricing feed. */
export interface PricingCalendar {
  /** Optional display label. */
  label?: string
  /** Optional IANA time zone (defaults to Asia/Shanghai / UTC+8). */
  timeZone?: string
  /** Dates (`YYYY-MM-DD`) forced all-day off-peak (highest priority). */
  offDays?: string[]
  /** Dates (`YYYY-MM-DD`) that bypass `daysOfWeek` and apply windows. */
  workDays?: string[]
}

/** A peak-pricing slot: the rates that apply inside its windows. */
export interface DailySlot {
  /** Optional display label. */
  label?: string
  windows: RateWindow[]
  /** ISO weekdays (1=Monday … 7=Sunday) the slot applies to, as validated at
   * coercion; absent or empty = every day. */
  daysOfWeek?: number[]
  /** Optional key in top-level `calendars` referenced by this slot. */
  calendar?: string
  /** Expanded `YYYY-MM-DD` dates forced all-day off-peak from the referenced calendar. */
  offDays?: string[]
  /** Expanded `YYYY-MM-DD` dates bypassing `daysOfWeek` from the referenced calendar. */
  workDays?: string[]
  /** Optional fixed UTC offset in hours (e.g. `0`, `8`, `5.5`, `-5`) governing
   * this slot's windows and dates; absent defaults to {@link SLOT_TZ_OFFSET_HOURS} (UTC+8). */
  tzOffsetHours?: number
  rates: ModelPricing
}

/** One user-configured peak window inside a day (outside = off-peak). */
export interface PeakRuleWindow {
  /** Inclusive start minute in `[0, 1439]`. */
  startMinute: number
  /** Exclusive end minute in `[1, 1440]`; when `startMinute > endMinute`, treated as cross-midnight and split on resolution. */
  endMinute: number
}

/** User-configured scoped override for peak pricing windows, UTC offset, and off-peak dates. */
export interface PeakRuleOverride {
  /** Stable rule identifier unique within `peakRules`. */
  id: string
  /** Optional provider route key; omitted matches all providers. */
  provider?: string
  /** Optional model identifier (canonical modelId or raw name, case-insensitive); omitted matches all models. */
  model?: string
  /** Optional fixed UTC offset in hours within `[-12, 14]` (15-minute increments); omitted inherits official UTC+8. */
  tzOffsetHours?: number
  /** Peak-only daily time windows; omitted inherits official model windows. */
  windows?: PeakRuleWindow[]
  /** ISO weekdays `1..7` on which peak applies; omitted inherits official weekdays. */
  daysOfWeek?: number[]
  /** Whether to inherit cloud calendar `offDays`/`workDays` (defaults to `true`). */
  inheritOfficialCalendar?: boolean
  /** Additional full-day off-peak dates (`YYYY-MM-DD`). */
  offDays?: string[]
  /** Optional explicit workday overrides (`YYYY-MM-DD`). */
  workDays?: string[]
  /** Optional custom peak multiplier applied to base rates (`[0.01, 20]`); omitted retains official peak slot prices. */
  peakMultiplier?: number
  /** Keep rule stored without applying it. */
  disabled?: boolean
}

/** A context tier: the rates that apply once the context reaches the threshold. */
export interface ContextTier {
  /** Context size (tokens) at and above which this tier applies. */
  threshold: number
  rates: ModelPricing
  /** Tiers may carry their own peak slots (mirrors the analyzer's node chain). */
  dailySlots?: DailySlot[]
}

/** A time rule: the container whose rates (and tiers/slots) apply inside its window. */
export interface TimeRule {
  /** Optional display label. */
  label?: string
  /** Inclusive window bounds, Unix seconds. */
  startTime: number
  endTime: number
  rates: ModelPricing
  contextTiers?: ContextTier[]
  dailySlots?: DailySlot[]
}

/**
 * The full pricing of one model: the base rates plus the rule chain the
 * analyzer resolves per request — time-rule container first, then context
 * tier, then peak slot.
 */
export interface ModelRates {
  base: ModelPricing
  contextTiers: ContextTier[]
  dailySlots: DailySlot[]
  timeRules: TimeRule[]
}

/** True when any rule dimension exists beyond the flat base rates. */
export function hasRateRules(rates: ModelRates): boolean {
  return rates.contextTiers.length > 0 || rates.dailySlots.length > 0 || rates.timeRules.length > 0
}

/** True when any node of the model (root, context tier, or time rule) defines
 * at least one peak/off-peak daily slot. */
export function hasDailySlots(rates: ModelRates): boolean {
  if (rates.dailySlots.length > 0) return true
  if (rates.contextTiers.some(tier => (tier.dailySlots?.length ?? 0) > 0)) return true
  return rates.timeRules.some(rule =>
    (rule.dailySlots?.length ?? 0) > 0
    || (rule.contextTiers?.some(tier => (tier.dailySlots?.length ?? 0) > 0) ?? false))
}

/**
 * Default timezone offset (hours from UTC) for daily peak/off-peak windows:
 * UTC+8 (Asia/Shanghai / Beijing time). This plugin consumes RMB cloud feeds
 * whose daily slot schedules (e.g. DeepSeek V4 weekday peak hours) are
 * defined in Beijing time rather than the host machine's local clock.
 */
export const SLOT_TZ_OFFSET_HOURS = 8

/** The minute-of-day (0..1439) of a Unix-seconds timestamp under a fixed UTC
 * offset in hours. */
export function localMinuteOfDay(epochSeconds: number, tzOffsetHours: number = SLOT_TZ_OFFSET_HOURS): number {
  const local = epochSeconds + tzOffsetHours * 3600
  const secondOfDay = ((local % 86400) + 86400) % 86400
  return Math.floor(secondOfDay / 60)
}

/** The ISO weekday (1=Monday … 7=Sunday) of a Unix-seconds timestamp under a
 * fixed UTC offset in hours: 1970-01-01 was a Thursday, so local day 0 maps to 4. */
export function localWeekday(epochSeconds: number, tzOffsetHours: number = SLOT_TZ_OFFSET_HOURS): number {
  const localDay = Math.floor((epochSeconds + tzOffsetHours * 3600) / 86400)
  return (((localDay + 3) % 7) + 7) % 7 + 1
}

/** Format a UTC-offset integer day number (days since 1970-01-01) as `YYYY-MM-DD`. */
export function dayKeyFromLocalDayNumber(localDay: number): string {
  const dt = new Date(localDay * 86_400_000)
  const y = dt.getUTCFullYear()
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const d = String(dt.getUTCDate()).padStart(2, '0')
  return `${String(y).padStart(4, '0')}-${m}-${d}`
}

/** The `YYYY-MM-DD` calendar date of a Unix-seconds timestamp under a fixed UTC
 * offset in hours (defaults to {@link SLOT_TZ_OFFSET_HOURS}, UTC+8). */
export function localDayKey(epochSeconds: number, tzOffsetHours: number = SLOT_TZ_OFFSET_HOURS): string {
  const localDay = Math.floor((epochSeconds + tzOffsetHours * 3600) / 86400)
  return dayKeyFromLocalDayNumber(localDay)
}

/** Whether a daily peak slot applies on a calendar date (`offDays` > `workDays` > `daysOfWeek`). */
export function slotAppliesOnDay(slot: DailySlot, dayKey: string, weekday: number): boolean {
  if (slot.offDays !== undefined && slot.offDays.length > 0 && slot.offDays.includes(dayKey)) return false
  if (slot.workDays !== undefined && slot.workDays.length > 0 && slot.workDays.includes(dayKey)) return true
  const days = slot.daysOfWeek
  return days === undefined || days.length === 0 || days.includes(weekday)
}

/** Resolve the effective UTC offset (hours) of one slot, falling back to `fallback`. */
export function slotTzOffsetHours(
  slot: { readonly tzOffsetHours?: number } | undefined,
  fallback: number = SLOT_TZ_OFFSET_HOURS,
): number {
  const value = slot?.tzOffsetHours
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** Format a UTC offset in hours as `UTC+8`, `UTC+0`, `UTC-5`, `UTC+5:30`. */
export function formatUtcOffset(tzOffsetHours: number = SLOT_TZ_OFFSET_HOURS): string {
  const safe = Number.isFinite(tzOffsetHours) ? tzOffsetHours : SLOT_TZ_OFFSET_HOURS
  const sign = safe >= 0 ? '+' : '-'
  const totalMinutes = Math.round(Math.abs(safe) * 60)
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return minutes === 0
    ? `UTC${sign}${String(hours)}`
    : `UTC${sign}${String(hours)}:${String(minutes).padStart(2, '0')}`
}

/** Whether any slot in `slots` applies on the UTC+offset calendar day containing `epochSeconds`. */
export function scheduleAppliesOnEpochDay(
  slots: readonly DailySlot[],
  epochSeconds: number,
  tzOffsetHours: number = SLOT_TZ_OFFSET_HOURS,
): boolean {
  if (slots.length === 0) return false
  for (const slot of slots) {
    const tz = slotTzOffsetHours(slot, tzOffsetHours)
    const dayKey = localDayKey(epochSeconds, tz)
    const weekday = localWeekday(epochSeconds, tz)
    if (slot.windows.some(w => w.inheritedFromPreviousDay !== true) && slotAppliesOnDay(slot, dayKey, weekday)) {
      return true
    }
    if (slot.windows.some(w => w.inheritedFromPreviousDay === true)) {
      const prevEpoch = epochSeconds - 86400
      if (slotAppliesOnDay(slot, localDayKey(prevEpoch, tz), localWeekday(prevEpoch, tz))) {
        return true
      }
    }
  }
  return false
}

/**
 * The first peak slot that applies to the timestamp — its windows contain the
 * offset-adjusted minute and its date filter (`offDays` > `workDays` > `daysOfWeek`,
 * absent = every day) allows the matching calendar day; -1 when off-peak. Slots
 * skipped on the date check do not stop the search, so a weekend or public holiday
 * inside a weekday-only window still bills off-peak. Each slot honors its own
 * `tzOffsetHours` when set, falling back to `tzOffsetHours` (UTC+8).
 * @param slots - candidate peak slots on the resolved rate node.
 * @param epochSeconds - request or wall-clock Unix seconds.
 * @param tzOffsetHours - default UTC offset in hours (defaults to {@link SLOT_TZ_OFFSET_HOURS}).
 * @returns matching slot index, or -1 when off-peak.
 */
export function matchingDailySlot(
  slots: readonly DailySlot[] | undefined,
  epochSeconds: number,
  tzOffsetHours: number = SLOT_TZ_OFFSET_HOURS,
): number {
  if (slots === undefined || slots.length === 0) return -1
  let cachedTz: number | undefined
  let minute = 0
  let weekday = 1
  let dayKey = ''
  let prevWeekday = 1
  let prevDayKey = ''
  for (let index = 0; index < slots.length; index++) {
    const slot = slots[index]!
    const tz = slotTzOffsetHours(slot, tzOffsetHours)
    if (cachedTz !== tz) {
      cachedTz = tz
      minute = localMinuteOfDay(epochSeconds, tz)
      weekday = localWeekday(epochSeconds, tz)
      dayKey = localDayKey(epochSeconds, tz)
      const prevEpoch = epochSeconds - 86400
      prevWeekday = localWeekday(prevEpoch, tz)
      prevDayKey = localDayKey(prevEpoch, tz)
    }
    let todayAllowed: boolean | undefined
    let prevDayAllowed: boolean | undefined
    for (const window of slot.windows) {
      if (window.startMinute > minute || minute >= window.endMinute) continue
      if (window.inheritedFromPreviousDay === true) {
        if (prevDayAllowed === undefined) prevDayAllowed = slotAppliesOnDay(slot, prevDayKey, prevWeekday)
        if (prevDayAllowed) return index
      } else {
        if (todayAllowed === undefined) todayAllowed = slotAppliesOnDay(slot, dayKey, weekday)
        if (todayAllowed) return index
      }
    }
  }
  return -1
}

/**
 * Lightweight active peak-pricing schedule of one model, shipped on session
 * stats responses (`chip` and `session`) ONLY when the session's active model
 * defines daily peak/off-peak slots. Flat-rate models omit this field entirely.
 */
export interface ActivePeakSchedule {
  /** Canonical model id (or effective model name) owning this schedule. */
  model: string
  /** Optional provider route key when resolved under a provider-scoped context/override. */
  provider?: string
  /** Effective UTC offset (hours) for display/countdowns; absent defaults to UTC+8. */
  tzOffsetHours?: number
  /** Active rate node's off-peak base prices, used to compute the peak multiplier. */
  base: ModelPricing
  /** Active rate node's daily peak slots. */
  slots: DailySlot[]
}

/** One concrete peak-pricing epoch span `[startMs, endMs)`, merged across
 * overlapping or abutting daily slots. */
export interface PeakEpochSpan {
  startMs: number
  endMs: number
}

/** Next peak ↔ off-peak transition event computed from an {@link ActivePeakSchedule}. */
export interface PeakScheduleTransition {
  /** Exact epoch ms when the transition happens. */
  atMs: number
  /** True when transitioning into peak; false when transitioning into off-peak. */
  toPeak: boolean
  /** Minute of day (0..1439) in slot timezone (UTC+8) at the transition. */
  minuteOfDay: number
  /** ISO weekday (1=Mon … 7=Sun) in slot timezone (UTC+8) at the transition. */
  weekday: number
  /** Milliseconds remaining until `atMs` (`>= 0`). */
  deltaMs: number
}

/** Live peak/off-peak evaluation at a wall-clock instant. */
export interface PeakScheduleStatus {
  isPeak: boolean
  slotIndex: number
  /** Peak-to-off-peak price ratio (rounded to 1 decimal, > 1) when applicable. */
  multiplier?: number
  /** Next transition within the next 15 days; omitted for 24/7 peak schedules. */
  nextTransition?: PeakScheduleTransition
}

/**
 * Derive the peak-to-off-peak price multiplier (e.g. `2` for 2× peak) from
 * one peak slot's rates relative to its node's off-peak base rates. Returns
 * `undefined` when rates are equal, discounted, or incomparable.
 */
export function peakMultiplierOf(slotRates: ModelPricing, baseRates: ModelPricing): number | undefined {
  const ratios: number[] = []
  if (baseRates.inputPerMillion > 0 && slotRates.inputPerMillion > 0) {
    ratios.push(slotRates.inputPerMillion / baseRates.inputPerMillion)
  }
  if (baseRates.outputPerMillion > 0 && slotRates.outputPerMillion > 0) {
    ratios.push(slotRates.outputPerMillion / baseRates.outputPerMillion)
  }
  if (ratios.length === 0) return undefined
  const first = Math.round(ratios[0]! * 10) / 10
  if (first <= 1) return undefined
  const aligned = ratios.every(r => Math.abs(r - ratios[0]!) < 0.05)
  const chosen = aligned ? first : Math.round(Math.max(...ratios) * 10) / 10
  return chosen > 1 ? chosen : undefined
}

/**
 * Extract the active peak-pricing schedule of `rules` at `nowMs`. Follows the
 * same time-rule containment check as the pricing resolver and returns
 * `undefined` when no daily peak slots exist on the active node.
 */
export function activePeakScheduleOf(
  model: string,
  rules: ModelRates,
  nowMs: number,
  provider?: string,
): ActivePeakSchedule | undefined {
  if (rules.base === undefined) return undefined
  const sec = Math.floor(nowMs / 1000)
  let base: ModelPricing = rules.base
  let slots: readonly DailySlot[] = rules.dailySlots ?? []
  let tiers: readonly ContextTier[] = rules.contextTiers ?? []
  for (const rule of rules.timeRules ?? []) {
    if (rule.startTime <= sec && sec <= rule.endTime) {
      base = rule.rates
      slots = rule.dailySlots ?? []
      tiers = rule.contextTiers ?? []
      break
    }
  }
  if (slots.length === 0) {
    const tierWithSlots = tiers.find(tier => (tier.dailySlots?.length ?? 0) > 0)
    if (tierWithSlots !== undefined && tierWithSlots.dailySlots !== undefined) {
      base = tierWithSlots.rates
      slots = tierWithSlots.dailySlots
    }
  }
  if (slots.length === 0) return undefined
  const tzOffsetHours = slots[0]?.tzOffsetHours
  return {
    model,
    ...(provider !== undefined && provider !== '' ? { provider } : {}),
    ...(tzOffsetHours !== undefined ? { tzOffsetHours } : {}),
    base,
    slots: [...slots],
  }
}

/**
 * Expand `slots` into sorted, merged epoch-ms spans intersecting `[startMs, endMs)`.
 * Each slot uses its own `tzOffsetHours` (falling back to `tzOffsetHours`, default UTC+8),
 * so callers in any host timezone and charts mixing different rule timezones merge cleanly.
 */
export function peakWindowsInEpochSpan(
  slots: readonly DailySlot[],
  startMs: number,
  endMs: number,
  tzOffsetHours: number = SLOT_TZ_OFFSET_HOURS,
): PeakEpochSpan[] {
  if (slots.length === 0 || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return []
  }
  const raw: PeakEpochSpan[] = []
  for (const slot of slots) {
    const tz = slotTzOffsetHours(slot, tzOffsetHours)
    const offsetSec = tz * 3600
    const startDay = Math.floor((Math.floor(startMs / 1000) + offsetSec) / 86400)
    const endDay = Math.floor((Math.ceil(endMs / 1000) + offsetSec) / 86400)
    for (let day = startDay; day <= endDay; day++) {
      const weekday = (((day + 3) % 7) + 7) % 7 + 1
      const dayKey = dayKeyFromLocalDayNumber(day)
      const prevDay = day - 1
      const prevWeekday = (((prevDay + 3) % 7) + 7) % 7 + 1
      const prevDayKey = dayKeyFromLocalDayNumber(prevDay)
      let todayAllowed: boolean | undefined
      let prevDayAllowed: boolean | undefined
      for (const win of slot.windows) {
        if (win.endMinute <= win.startMinute) continue
        if (win.inheritedFromPreviousDay === true) {
          if (prevDayAllowed === undefined) prevDayAllowed = slotAppliesOnDay(slot, prevDayKey, prevWeekday)
          if (!prevDayAllowed) continue
        } else {
          if (todayAllowed === undefined) todayAllowed = slotAppliesOnDay(slot, dayKey, weekday)
          if (!todayAllowed) continue
        }
        const winStartMs = (day * 86400 + win.startMinute * 60 - offsetSec) * 1000
        const winEndMs = (day * 86400 + win.endMinute * 60 - offsetSec) * 1000
        const s = Math.max(startMs, winStartMs)
        const e = Math.min(endMs, winEndMs)
        if (e > s) raw.push({ startMs: s, endMs: e })
      }
    }
  }
  if (raw.length <= 1) return raw
  raw.sort((left, right) => left.startMs - right.startMs || left.endMs - right.endMs)
  const merged: PeakEpochSpan[] = [raw[0]!]
  for (let i = 1; i < raw.length; i++) {
    const next = raw[i]!
    const prev = merged[merged.length - 1]!
    if (next.startMs <= prev.endMs) {
      if (next.endMs > prev.endMs) prev.endMs = next.endMs
    } else {
      merged.push({ ...next })
    }
  }
  return merged
}

/**
 * Project peak slots onto one host-local calendar day (`YYYY-MM-DD`) as
 * fractional minute intervals in `[0, 1440]`. Aligns 24-hour trend chart peak
 * bands across all host timezones (and DST).
 */
export function peakWindowsOnLocalDay(
  slots: readonly DailySlot[],
  localDayKey: string,
  tzOffsetHours: number = SLOT_TZ_OFFSET_HOURS,
): RateWindow[] {
  if (slots.length === 0) return []
  const parts = localDayKey.split('-').map(Number)
  if (parts.length !== 3 || parts.some(n => !Number.isFinite(n))) return []
  const dayStartMs = new Date(parts[0]!, parts[1]! - 1, parts[2]!, 0, 0, 0, 0).getTime()
  const dayEndMs = new Date(parts[0]!, parts[1]! - 1, parts[2]! + 1, 0, 0, 0, 0).getTime()
  const span = dayEndMs - dayStartMs
  if (!Number.isFinite(span) || span <= 0) return []
  return peakWindowsInEpochSpan(slots, dayStartMs, dayEndMs, tzOffsetHours).map(item => ({
    startMinute: Math.max(0, Math.min(1440, ((item.startMs - dayStartMs) / span) * 1440)),
    endMinute: Math.max(0, Math.min(1440, ((item.endMs - dayStartMs) / span) * 1440)),
  })).filter(win => win.endMinute > win.startMinute)
}

/**
 * Evaluate the live peak/off-peak state and next transition of `schedule` at
 * `nowMs`. Scans up to 15 days ahead so weekend and extended holiday breaks
 * (e.g. 9-day Spring Festival) resolve cleanly to the next peak start.
 */
export function peakScheduleStatus(
  schedule: ActivePeakSchedule,
  nowMs: number,
  tzOffsetHours?: number,
): PeakScheduleStatus {
  const defaultTz = tzOffsetHours ?? schedule.tzOffsetHours ?? slotTzOffsetHours(schedule.slots[0], SLOT_TZ_OFFSET_HOURS)
  const horizonEnd = nowMs + 15 * 86_400_000
  const spans = peakWindowsInEpochSpan(schedule.slots, nowMs - 86_400_000, horizonEnd, defaultTz)
  const activeSpan = spans.find(span => span.startMs <= nowMs && nowMs < span.endMs)
  const slotIndex = matchingDailySlot(schedule.slots, Math.floor(nowMs / 1000), defaultTz)
  if (activeSpan !== undefined) {
    const slot = slotIndex >= 0 ? schedule.slots[slotIndex] : schedule.slots[0]
    const activeTz = slotTzOffsetHours(slot, defaultTz)
    const multiplier = slot !== undefined ? peakMultiplierOf(slot.rates, schedule.base) : undefined
    const transition: PeakScheduleTransition | undefined = activeSpan.endMs < horizonEnd
      ? {
          atMs: activeSpan.endMs,
          toPeak: false,
          minuteOfDay: localMinuteOfDay(Math.floor(activeSpan.endMs / 1000), activeTz),
          weekday: localWeekday(Math.floor(activeSpan.endMs / 1000), activeTz),
          deltaMs: Math.max(0, activeSpan.endMs - nowMs),
        }
      : undefined
    return {
      isPeak: true,
      slotIndex,
      ...(multiplier !== undefined ? { multiplier } : {}),
      ...(transition !== undefined ? { nextTransition: transition } : {}),
    }
  }
  const nextSpan = spans.find(span => span.startMs > nowMs)
  const nextSlotIdx = nextSpan !== undefined
    ? matchingDailySlot(schedule.slots, Math.floor(nextSpan.startMs / 1000), defaultTz)
    : -1
  const nextSlot = nextSlotIdx >= 0 ? schedule.slots[nextSlotIdx] : schedule.slots[0]
  const nextTz = slotTzOffsetHours(nextSlot, defaultTz)
  const multiplier = nextSlot !== undefined ? peakMultiplierOf(nextSlot.rates, schedule.base) : undefined
  const transition: PeakScheduleTransition | undefined = nextSpan !== undefined
    ? {
        atMs: nextSpan.startMs,
        toPeak: true,
        minuteOfDay: localMinuteOfDay(Math.floor(nextSpan.startMs / 1000), nextTz),
        weekday: localWeekday(Math.floor(nextSpan.startMs / 1000), nextTz),
        deltaMs: Math.max(0, nextSpan.startMs - nowMs),
      }
    : undefined
  return {
    isPeak: false,
    slotIndex: -1,
    ...(multiplier !== undefined ? { multiplier } : {}),
    ...(transition !== undefined ? { nextTransition: transition } : {}),
  }
}

/**
 * The identity of the rate one record was billed at: which time rule (by its
 * window), which context tier (by its threshold), and which peak slot (by
 * its index into the node's slots). Holds rule identity, never price
 * numbers, so a price update re-prices history without a rollup rebuild.
 */
export interface RateKey {
  /** Time-rule window start (Unix seconds); 0 when no rule matched. */
  ruleStart: number
  /** Time-rule window end (Unix seconds); 0 when no rule matched. */
  ruleEnd: number
  /** Context-tier threshold; 0 when no tier matched. */
  tier: number
  /** Peak-slot index into the resolved node's slots; -1 when off-peak. */
  slot: number
}

/** The neutral key of an unpriced model's rows. */
export const UNPRICED_KEY: RateKey = { ruleStart: 0, ruleEnd: 0, tier: 0, slot: -1 }

/** Whether a key is the neutral unpriced one. */
export function isUnpricedKey(key: RateKey): boolean {
  return key.ruleStart === 0 && key.ruleEnd === 0 && key.tier === 0 && key.slot === -1
}

/**
 * The pricing table: model id → full rule set, loaded from
 * `<data dir>/pricing.ccsa.json` (the cloud mirror; see pricing.ts).
 * Models absent from the table are unpriced: their cost counts as 0 and they
 * surface in {@link UsageSummary.unpricedModels}.
 */
export type PricingTable = Record<string, ModelRates>

export type CostState = 'ready' | 'pricing-unavailable' | 'history-incomplete'
export type PricingUnavailableReason = 'missing' | 'unreadable' | 'invalid-json' | 'invalid-feed'
export type AssociationStorageError = 'unreadable' | 'invalid-json' | 'invalid-file'
export type CustomPricingStorageError = AssociationStorageError

export interface CustomModelPrice {
  modelId: string
  currency: DisplayCurrency
  inputPerMillion: number
  outputPerMillion: number
  cacheReadPerMillion?: number
  cacheWritePerMillion?: number
}

export type CustomModelPriceState = 'active' | 'cloud-available' | 'shadowed-by-association' | 'pricing-unavailable'

export interface CustomModelPriceStatus extends CustomModelPrice {
  state: CustomModelPriceState
  cloudModelId?: string
}

export interface CustomPricingPayload {
  feedVersion?: number
  directoryToken: string
  revision: number | null
  storageState: 'ready' | 'unavailable'
  storageError?: CustomPricingStorageError
  pricingAvailable: boolean
  pricingUnavailableReason?: PricingUnavailableReason
  writesPaused: boolean
  currency: DisplayCurrency
  usdExchangeRate: number
  prices: CustomModelPriceStatus[]
  resolution?: ModelResolution
}

export interface SaveCustomModelPrice extends CustomModelPrice {
  revision: number
  directoryToken: string
}

export interface DeleteCustomModelPrice {
  modelId: string
  revision: number
  directoryToken: string
}

export interface PricingAssociation {
  sourceModel: string
  targetModelId: string
}

export interface PricingAssociationStatus extends PricingAssociation {
  state: 'active' | 'automatic-takeover' | 'target-missing' | 'pricing-unavailable'
  resolvedTargetModelId?: string
  automaticModelId?: string
  targetDiffers?: boolean
}

export interface PricingAssociationsPayload {
  feedVersion?: number
  directoryToken: string
  revision: number | null
  storageState: 'ready' | 'unavailable'
  storageError?: AssociationStorageError
  pricingAvailable: boolean
  pricingUnavailableReason?: PricingUnavailableReason
  writesPaused: boolean
  associations: PricingAssociationStatus[]
  resolution?: ModelResolution
}

export interface SavePricingAssociation extends PricingAssociation {
  revision: number
  directoryToken: string
}

export interface DeletePricingAssociation {
  sourceModel: string
  revision: number
  directoryToken: string
}

export type ProviderPricingKind = 'official' | 'gateway' | 'host' | 'subscription'

export interface ProviderPricingMeta {
  label: string
  kind?: ProviderPricingKind
  aliases?: readonly string[]
  url?: string
}

export interface ProviderModelRates {
  providerId: string
  rules: ModelRates
}

export interface ModelResolution {
  rawName: string
  status: 'matched' | 'provider-required' | 'unmatched' | 'ambiguous'
  modelId?: string
  /** Canonical provider ID selected from the model's `providers[]` list when provider-specific pricing matched. */
  providerId?: string
  /** Available canonical provider IDs when `status === 'provider-required'`. */
  availableProviders?: readonly string[]
  method?: 'id' | 'normalized-id' | 'pattern' | 'manual' | 'custom'
  strippedPrefix: boolean
  candidates: string[]
  association?: PricingAssociationStatus
  customPrice?: CustomModelPriceStatus
  /** Preserves the unmatched/ambiguous/provider-required reason when a manual choice is active. */
  automatic?: ModelResolution
}

/**
 * One model row of the pricing overview: the shape the cloud feed carries
 * (modelId + alias patterns + upstream family) plus the full rule set.
 * The overview keeps one row per model rather than enumerating aliases.
 */
export interface PricingOverviewModel {
  modelId: string
  /** Validated full-name regexes; empty when the feed carries none. */
  aliasPatterns: readonly string[]
  /** The feed's upstream family grouping; absent rows group under `other`. */
  family?: string
  /** True when the model has no official root pricing and only prices through `providers`. */
  providerOnly?: true
  /** Optional per-provider / subscription pricing overrides. */
  providers?: readonly ProviderModelRates[]
  rules: ModelRates
}

/** The payload served at {@link PRICING_PATH}: every cloud-mirror model row
 * plus the display-currency stamps the settings page converts with (same
 * region source as the stats payload). */
export interface PricingOverviewPayload {
  feedVersion?: number
  pricingUnavailableReason?: PricingUnavailableReason
  costState?: CostState
  /** Optional canonical provider/subscription metadata from the cloud feed. */
  providers?: Readonly<Record<string, ProviderPricingMeta>>
  models: readonly PricingOverviewModel[]
  /** The display currency the page converts rate figures into. Amounts on
   * the wire (rules rates) remain RMB. */
  currency: DisplayCurrency
  /** Effective RMB-per-USD rate (feed value, else the built-in default);
   * the divisor when `currency` is USD. */
  usdExchangeRate: number
}

/** One per-day × per-model × per-rate × per-provider aggregation row. The
 * route re-aggregates any filter from these cells and re-prices history
 * under the current table; `provider` is the route key the record carried
 * (absent/empty = pre-field history that could not be attributed). */
export interface UsageRateRow {
  day: string
  model: string
  rate: RateKey
  /** Route key of the requests in this cell; absent when unattributed. */
  provider?: string
  totals: UsageTotals
}

/**
 * One per-(kind, day, model, rate) aggregation row of the auxiliary (bypass)
 * model requests: Auto review, session-title generation, timeline report
 * synthesis, and translation.
 * These calls are not part of any conversation turn. The auxiliary dimension
 * intentionally stays keyed only by kind/day/model/rate even when a newer
 * host supplies an owning session id; that keeps the settings page's
 * "runtime overhead" breakdown independent of the per-session table. They
 * still fold into `rateRows` / `byModel` / the totals as provider-billed
 * requests of a concrete model.
 */
export interface UsageAuxRow {
  /** Which bypass call produced the rows folded into this cell. */
  auxKind: AuxKind
  day: string
  model: string
  rate: RateKey
  /** Route key of the requests in this cell; absent when unattributed. */
  provider?: string
  totals: UsageTotals
}

/**
 * One per-(day, model, tool) cell of web-tool invocations (`web_search` or
 * `web_fetch`). The counters are invocation facts, not billing units; a
 * search's reported tokens fold into the ordinary request dimensions instead,
 * and an unmetered call contributes nothing there.
 */
export interface UsageWebRow {
  day: string
  /** Model that served the search rounds; '' when none was observed. */
  model: string
  /** Which web tool made these calls (`web_search` or `web_fetch`). */
  tool: WebTool
  /** Tool calls in this cell (one per invocation). */
  calls: number
  /** Calls whose `tool/result` reported an error. */
  failures: number
}

/** Per-tool breakdown nested under the web-tools overhead row. */
export interface UsageWebToolRow {
  tool: WebTool
  calls: number
  failures: number
}

/**
 * The web-tools layer of the stats payload: the settings page's
 * "runtime overhead" block renders one collapsible row beside the auxiliary
 * kinds, breaking down `web_search` and `web_fetch` calls. Calls are recorded
 * from the session log's `tool/call` + `tool/result` pair, so `calls` is the
 * truthful invocation count even when the host reported no token figure.
 */
export interface WebSearchSummary {
  /** Total web-tool calls (`web_search` + `web_fetch`). */
  calls: number
  /** Calls whose result reported an error. */
  failures: number
  /** Per-tool rows in fixed display order (`web_search`, `web_fetch`), non-empty tools only. */
  byTool: UsageWebToolRow[]
}

/** One per-model row nested under an auxiliary kind: the model's share of one
 * bypass-request kind, keyed by the canonical id (a priced alias family folds
 * onto its modelId, unpriced names keep their spelling). The runtime-overhead
 * tab renders these one line each beneath their kind's aggregate row. */
export interface UsageAuxModelRow {
  model: string
  totals: UsageTotals
  /** Billed cost (¥) of this model's requests of the kind; 0 when unpriced. */
  cost: number
}

/** One per-kind aggregate of the auxiliary requests, priced at the rate
 * identities its cells resolved through. */
export interface UsageAuxKindRow {
  auxKind: AuxKind
  totals: UsageTotals
  /** Billed cost (¥) of this kind; 0 when its model is unpriced. */
  cost: number
  /** Per-model rows of this kind, request-count descending then model name. */
  byModel: UsageAuxModelRow[]
}

/**
 * The auxiliary-request layer of the stats payload: the settings page's
 * "runtime overhead" block renders the per-kind rows, and the total reconciles
 * with the share of the top-line totals those bypass calls contributed.
 */
export interface AuxSummary {
  /** Totals over every recorded auxiliary request. */
  total: UsageTotals
  /** Billed cost (¥) of the auxiliary requests under the current table. */
  cost: number
  /** Per-kind rows in the fixed display order, kinds without data omitted. */
  byKind: UsageAuxKindRow[]
}

/**
 * One per-session × per-day × per-model × per-rate aggregation row: the
 * session dimension the settings page's cross-session table folds from.
 * Every granule pulls its weight — a session usually spans days (the day
 * key keeps a date-filtered row to the window's share), the model key keeps
 * a model-filtered row honest, the rate identity keeps cost re-pricing
 * free, and `lastTime` sorts the table by recent activity. Failure rows
 * (`model === ''`) fold in like every other record: the session dimension
 * keeps the same totals semantics as rateRows, so request counts reconcile.
 */
export interface UsageSessionRow {
  sessionId: string
  day: string
  model: string
  rate: RateKey
  /** Route key of the requests in this cell; absent when unattributed.
   * Keeps the session dimension at the same granule width rateRows carry,
   * so a session-scoped read rebuilds the provider dimension from cells. */
  provider?: string
  /** Newest record time folded into this cell (max over the fold); the
   * session table's "last active" column. */
  lastTime: number
  totals: UsageTotals
}

/**
 * One final row of the settings page's session table: the server-side fold
 * of {@link UsageSessionRow} cells over one top-level session plus its
 * whole subtree, sorted by cost and truncated top-N before it crosses the
 * wire. Subagents never surface as rows of their own — the row's
 * `childCount` badge is their only visibility here. Identity fields ride
 * in the row — the server folds, sorts, and truncates, so the client never
 * reassembles titles or directories.
 */
export interface SessionUsageRow {
  sessionId: string
  /** Log-backed latest-wins title; omitted when no `session/title` event
   * ever landed (the client falls back to a short session id + times). */
  title?: string
  /** The session header's working directory, verbatim; omitted when the
   * header carried none. The client derives the tail segment and grouping. */
  cwd?: string
  /** How many subagent descendant sessions folded into this row (the
   * subagent badge); omitted when the subtree holds none. */
  childCount?: number
  /** How many side conversations folded into this row; omitted when none. */
  sideCount?: number
  /** Summed billed cost (¥) of folded side conversations when `sideCount > 0`. */
  sideCost?: number
  /** Present (`'side'`) only when an orphaned or single-window side
   * conversation surfaces as its own top-level row. */
  origin?: 'side'
  totals: UsageTotals
  /** Billed cost (¥) over the row's cells under the current table. */
  cost: number
  /** Start of the local day of the row's earliest cell — the fallback
   * identity's "from" bound (day granularity; titles cover the rest). */
  firstTime: number
  /** Newest record time in the row (max over every folded cell). */
  lastTime: number
  /** Compact pricing-matched model label derived from the session's dominant
   * model(s) in the active filter window; omitted when no model cells exist. */
  modelSummary?: string
  /** Raw request model label when it differs from `modelSummary` (used for
   * hover provenance fallback when no persisted `modelTrail` exists yet). */
  rawModelSummary?: string
  /** Persisted lightweight context health rollup summary for this root session;
   * absent when the session has not been scanned yet. Never carries tool text. */
  contextHealth?: ContextHealthRollupSummary
  /** Host-authoritative merged execution timing for this session subtree
   * (omitted when timing logs are unavailable or not hydrated). */
  executionTiming?: ExecutionTimingSummary
}

/**
 * The token-only aggregation shape: what the aggregation functions produce
 * and the rollup persists. No currency — cost is an additive layer computed
 * from the pricing table when the route serves the summary (attachCosts),
 * re-priced from the rate identities on every read.
 */
export interface TokenSummary {
  /** Totals over every recorded request. */
  total: UsageTotals
  /** Per-local-day rows, ascending by day. */
  byDay: UsageDayRow[]
  /** Per-hour × per-model × per-provider rows, sorted by those keys. */
  byHour: UsageHourRow[]
  /** Hourly pricing cells for the server. Absent when a legacy aggregate lacks them. */
  hourRateRows?: UsageHourRateRow[]
  /** Per-model rows, descending by request count. */
  byModel: UsageModelRow[]
  /** Per-provider rows (route key → totals; `''` = unattributed), descending
   * by request count. Rebuilt from the same granules rateRows carry. */
  byProvider: UsageProviderRow[]
  /** Per-day × per-model × per-rate rows, day then model then rate ascending;
   * lets the route re-aggregate any day range × model filter without
   * rereading files, and re-price history under the current table. */
  rateRows: UsageRateRow[]
  /** Per-(kind, day, model, rate) rows of the auxiliary bypass requests
   * (Auto review / session title / timeline report / translation / other).
   * Their usage also folds into the totals, byDay, byHour, byModel, rateRows,
   * and recent window; this dimension only backs the runtime-overhead
   * breakdown. A summary read without raw history carries an empty list. */
  auxRows: UsageAuxRow[]
  /** Per-session × per-day × per-model × per-rate rows, session then day
   * then model then rate ascending; the settings page's session table folds
   * from these (see {@link UsageSessionRow}). */
  bySession: UsageSessionRow[]
  /** Per-(day, model) invocation counters of the recorded web searches.
   * Metered searches also fold their tokens and rounds into the totals,
   * byDay, byModel, rateRows and bySession; unmetered searches appear only
   * here. A summary read without raw history carries no rows (absent on
   * legacy-shaped payloads). */
  webRows?: UsageWebRow[]
  /** The most recent records, descending by time. */
  recent: UsageRecord[]
}

/** Per-provider cost and usage split beneath a {@link CostedModelRow}. */
export interface ModelProviderUsage {
  /** Provider route key (`''` for unattributed legacy rows). */
  provider: string
  /** Request and token totals for this `(model, provider)` pair. */
  totals: UsageTotals
  /** Billed cost (¥) for this `(model, provider)` pair; 0 when unpriced or excluded. */
  cost: number
  /** True when at least one non-excluded request on this route lacked pricing rules. */
  unpriced?: true
  /** Reference catalog cost (¥) when this provider is excluded from billing. */
  excludedCost?: number
  /** True when this provider matches the active excluded-cost provider set. */
  costExcluded?: true
}

/** A per-model row carrying its billed cost (¥); 0 when the model is unpriced or excluded. */
export type CostedModelRow = UsageModelRow & {
  cost: number
  /** Aggregate means over every provider route of the model (sample-weighted
   * across routes, the existing model-level semantics). */
  perf?: ModelPerf
  /** Per-provider split behind `perf`: present only when the model has at
   * least two data-bearing named/unattributed routes (routes without
   * performance data are omitted, not rendered as empty subrows); absent on
   * legacy payloads, single-route models, and models where only one route
   * has timing data. Route-key ordered with the unattributed group (`''`)
   * last. */
  perfByProvider?: ModelProviderPerf[]
  /** Per-provider usage and cost breakdown for multi-route or provider-scoped
   * models. Present when the model has at least two provider routes, or when
   * it resolves as a provider-scoped (`providerOnly`) model without root pricing. */
  byProvider?: ModelProviderUsage[]
  /** Reference catalog cost (¥) from excluded-cost providers on this model, when present. */
  excludedCost?: number
  /** True when every request on this model came from excluded-cost providers. */
  allCostExcluded?: true
  /** Estimated cost saved (¥) by cache reads relative to input rates on this model;
   * present only when pricing is ready and saving > 0. */
  cacheSavedCost?: number
}

/** A per-provider row carrying its billed cost (¥), folded from the rate
 * rows that carry the same provider key; the unattributed group keeps its
 * own row so the provider table's cost column reconciles with the summary
 * card for free. */
export type CostedProviderRow = UsageProviderRow & {
  cost: number
  /** Reference catalog cost (¥) when this provider is excluded from billing. */
  excludedCost?: number
  /** True when this named provider matches the active excluded-cost provider set. */
  costExcluded?: true
  /** Estimated cost saved (¥) by cache reads relative to input rates on this provider;
   * present only when pricing is ready and saving > 0. */
  cacheSavedCost?: number
}

/** A per-session aggregation cell carrying its billed cost (¥); 0 when the
 * model is unpriced — priced from the same rate identity the per-model cost
 * folds from, so the session table's cost column reconciles with the
 * summary card for free. */
export type CostedSessionCell = UsageSessionRow & { cost: number }

/** One project fold over all root-session rows, before the session list's
 * top-N cut. Directory tails remain the display grouping key. */
export interface ProjectUsageRow {
  name: string
  cwd?: string
  sessionCount: number
  totals: UsageTotals
  cost: number
}

/** The currency the stats page renders cost figures in. The amounts on the
 * wire stay RMB — this only names the display convention. */
export type DisplayCurrency = 'CNY' | 'USD'

/**
 * The RMB-per-USD rate used for display conversion when the cloud feed's
 * envelope does not carry a usable `usdExchangeRate` (older mirrors). The
 * feed owns the number; this is only the stand-in until it lands.
 */
export const DEFAULT_USD_EXCHANGE_RATE = 7

/** Default ratio (`spent / limit`) at which a budget period enters `warn`. */
export const BUDGET_WARN_RATIO_DEFAULT = 0.8

/** Lower bound (inclusive) of configurable budget warning ratios. */
export const BUDGET_WARN_RATIO_MIN = 0.5

/** Upper bound (inclusive) of configurable budget warning ratios. */
export const BUDGET_WARN_RATIO_MAX = 0.99

/** Machine-routable LlmFailure code emitted when the budget hard block trips. */
export const BUDGET_EXCEEDED_CODE = 'BUDGET_EXCEEDED'

/** Per-currency spending limit amounts (`0` explicitly disables the cap). */
export interface BudgetAmountByCurrency {
  cny?: number
  usd?: number
}

/** Per-provider spending limit and optional policy overrides. */
export interface ProviderBudgetConfig {
  daily?: BudgetAmountByCurrency
  monthly?: BudgetAmountByCurrency
  warnRatio?: number
  hardBlock?: boolean
}

/** User-configurable spending budget limits and hard-block policy. */
export interface BudgetConfig {
  daily?: BudgetAmountByCurrency
  monthly?: BudgetAmountByCurrency
  warnRatio?: number
  hardBlock?: boolean
  /** Per-provider spending budgets keyed by provider route key. */
  providers?: Readonly<Record<string, ProviderBudgetConfig>>
}

/** Budget evaluation period kind (`daily` always precedes `monthly`). */
export type BudgetPeriodKind = 'daily' | 'monthly'

/** Budget consumption severity level for one period or the overall snapshot. */
export type BudgetLevel = 'ok' | 'warn' | 'exceeded'

/** Evaluation status of one configured budget period. */
export interface BudgetPeriodStatus {
  period: BudgetPeriodKind
  /** Local natural key: `YYYY-MM-DD` for `daily`, `YYYY-MM` for `monthly`. */
  key: string
  /** Positive configured limit in `BudgetSnapshot.currency`. */
  limit: number
  /** Spent amount in `BudgetSnapshot.currency`, or `null` when pricing is unavailable. */
  spent: number | null
  /** Utilization ratio (`spent / limit`), or `null` when pricing is unavailable. */
  ratio: number | null
  /** Period status level, or `null` when pricing is unavailable. */
  level: BudgetLevel | null
}

/** Per-provider spending budget evaluation status attached to {@link BudgetSnapshot}. */
export interface ProviderBudgetStatus {
  provider: string
  displayName?: string
  warnRatio: number
  hardBlock: boolean
  excludedFromCost: boolean
  periods: readonly BudgetPeriodStatus[]
  overall: BudgetLevel | null
  blocked: boolean
}

/** Global and per-provider spending budget evaluation snapshot attached to stats payloads. */
export interface BudgetSnapshot {
  currency: DisplayCurrency
  warnRatio: number
  hardBlock: boolean
  costReady: boolean
  periods: readonly BudgetPeriodStatus[]
  overall: BudgetLevel | null
  blocked: boolean
  providers?: readonly ProviderBudgetStatus[]
}

/** Supported advance notice options (minutes) before a peak window opens. */
export const PEAK_ALERT_LEAD_OPTIONS = [5, 10, 15] as const

/** Advance notice lead time (minutes) before entering peak pricing. */
export type PeakAlertLeadMinutes = typeof PEAK_ALERT_LEAD_OPTIONS[number]

/** Default advance notice lead time (minutes) before entering peak pricing. */
export const PEAK_ALERT_LEAD_DEFAULT: PeakAlertLeadMinutes = 10

/** DeepSeek peak/off-peak transition reminder settings. */
export interface PeakAlertConfig {
  enabled?: boolean
  leadMinutes?: PeakAlertLeadMinutes
  notifyOffPeak?: boolean
}

/** Spending budget threshold crossing reminder settings. */
export interface BudgetAlertConfig {
  enabled?: boolean
}

/** Configuration for proactive cache-collapse / context anomaly alerts. */
export interface ContextAnomalyAlertConfig {
  enabled?: boolean
}

/** User-configurable proactive light-reminder settings. */
export interface AlertsConfig {
  enabled?: boolean
  inAppToast?: boolean
  osNotification?: boolean
  peak?: PeakAlertConfig
  budget?: BudgetAlertConfig
  contextAnomaly?: ContextAnomalyAlertConfig
}

/** Fully resolved proactive alert settings with all defaults applied. */
export interface ResolvedAlertsConfig {
  enabled: boolean
  inAppToast: boolean
  osNotification: boolean
  peak: {
    enabled: boolean
    leadMinutes: PeakAlertLeadMinutes
    notifyOffPeak: boolean
  }
  budget: {
    enabled: boolean
  }
  contextAnomaly: {
    enabled: boolean
  }
}

/** Default resolved proactive alert configuration (non-intrusive by default). */
export const DEFAULT_ALERTS_CONFIG: ResolvedAlertsConfig = {
  enabled: true,
  inAppToast: true,
  osNotification: false,
  peak: {
    enabled: true,
    leadMinutes: PEAK_ALERT_LEAD_DEFAULT,
    notifyOffPeak: true,
  },
  budget: {
    enabled: true,
  },
  contextAnomaly: {
    enabled: true,
  },
}

/**
 * The display currency a mirror region implies: `overseas` (GitHub) shows
 * USD, `domestic` (Gitee) and the unset default show CNY. Only the region
 * pick decides — an explicit `pricingUrl` never changes the display.
 * @param region - the effective `pricingRegion` (undefined when unset).
 * @returns the display currency of the stats page.
 */
export function currencyOfRegion(region: 'domestic' | 'overseas' | undefined): DisplayCurrency {
  return region === 'overseas' ? 'USD' : 'CNY'
}

/**
 * Peak vs. off-peak cost breakdown over the active filter window (RMB).
 * Present on a summary only when at least one rate row was billed under a
 * peak slot (`rate.slot >= 0`) and `costState === 'ready'`, so flat-rate
 * workloads stay uncluttered.
 */
export interface PeakCostBreakdown {
  /** Billed cost (¥) of requests that hit a peak slot (`rate.slot >= 0`). */
  peakCost: number
  /** Billed cost (¥) of requests billed outside peak slots (`rate.slot < 0`). */
  offPeakCost: number
  /** Successful request count billed at peak rates. */
  peakRequests: number
  /** Total tokens (input + output + cacheRead + cacheWrite) billed at peak rates. */
  peakTokens: number
  /** Estimated savings (¥) had every peak-billed row been billed at its own
   * node's off-peak rate (`ratesForKey(rules, { ...rate, slot: -1 })`),
   * clamped at 0 so discount slots never report negative savings. */
  offPeakSaving: number
}

/**
 * The token aggregation plus the cost layer — what {@link attachCosts}
 * produces before the route stamps the display-currency metadata.
 */
export interface CostedSummary extends Omit<TokenSummary, 'hourRateRows'> {
  feedVersion?: number
  associationStorageError?: AssociationStorageError
  customPricingStorageError?: CustomPricingStorageError
  cloudCoveredCustomPrices?: CustomModelPriceStatus[]
  pricingUnavailableReason?: PricingUnavailableReason
  costState: CostState
  modelResolutions: ModelResolution[]
  /** Absolute data directory the summary was computed from. */
  dataDir: string
  /** Billed cost (¥); unpriced models count 0. Trust only when costState is ready. */
  totalCost: number
  /** Reference catalog cost (¥) of requests from excluded-cost providers in this window; omitted when none exist or pricing is not ready. */
  excludedCost?: number
  /** Number of distinct named providers excluded from billing in this window; omitted when none exist. */
  excludedProviderCount?: number
  /** Per-bucket billed costs (¥) over the active window when `costState === 'ready'`. */
  bucketCosts?: BucketCosts
  /** Peak vs. off-peak split over the active window; absent when no request hit a peak slot. */
  peakBreakdown?: PeakCostBreakdown
  /** Models with usage but no entry in the pricing table, byModel order. */
  unpricedModels: string[]
  /** The snapshot pricing dictionary, including resolved names for details. */
  pricing: PricingTable
  /** Per-model rows with their billed cost attached. */
  byModel: CostedModelRow[]
  /** Per-provider rows with their billed cost attached (see
   * {@link CostedProviderRow}); the unattributed group (`''`) included. */
  byProvider: CostedProviderRow[]
  /** Per-session cells with their billed cost attached (see
   * {@link CostedSessionCell}); the route folds these into
   * {@link SessionUsageRow}s for the session table. */
  bySession: CostedSessionCell[]
  /** The auxiliary (bypass) request layer: the settings page's runtime-overhead
   * block. Its usage is already included in the totals above; this field only
   * splits it out by kind and prices it for display. */
  aux: AuxSummary
  /** The web-search layer: recorded `web_search` invocation counts. Reported
   * search tokens are already inside the totals above; these counters are
   * never billing units. */
  web: WebSearchSummary
  /** Estimated cost saved (¥) by cache reads relative to input rates over the active window;
   * omitted when pricing is not ready or saving is 0. */
  cacheSavedCost?: number
}

/** The full stats payload served at {@link STATS_PATH}. A discriminated
 * union over the two scope modes the route serves:
 * - `'whole'`: the settings page's whole-log read. The `requestSeries`
 *   field is absent (the page plots hours/days), so its `TrendChart`
 *   falls back to the `byDay` / `byHour` rows. The session table reads
 *   `sessionRows` — the server-side folded, sorted, truncated final
 *   rows (always folded over subagent subtrees); the granular
 *   `bySession` cells stay behind the route (sending them would only
 *   duplicate the fold on the wire).
 * - `'session'`: the conversation view tab's session-scoped read. The
 *   `sessionIds` field lists every requested id (the parent + its
 *   subagent children when the scope is "tree"), and `requestSeries`
 *   is the per-request series the chart plots at request granularity.
 *
 * Both branches share every {@link CostedSummary} field except the
 * granular `bySession` (stripped from the wire) plus the
 * display-currency metadata, so a consumer can read `total` /
 * `totalCost` / `pricing` without narrowing first.
 */
/** Shared pricing and cost availability metadata across costed stats payloads. */
export interface StatsPricingStatusFields {
  feedVersion?: number
  associationStorageError?: AssociationStorageError
  customPricingStorageError?: CustomPricingStorageError
  cloudCoveredCustomPrices?: CustomModelPriceStatus[]
  pricingUnavailableReason?: PricingUnavailableReason
  costState: CostState
}

/** Shared cost totals and display-currency metadata across stats payloads. */
export interface StatsCostTotalsFields extends StatsPricingStatusFields {
  total: UsageTotals
  totalCost: number
  excludedCost?: number
  excludedProviderCount?: number
  unpricedModels: string[]
  currency: DisplayCurrency
  usdExchangeRate: number
}

/** Sentinel query value representing records without a provider route key. */
export const MISSING_PROVIDER_KEY = '__missing__'

/** One provider filter candidate returned on whole-scope stats payloads. */
export interface AvailableProviderOption {
  /** Provider route key, or {@link MISSING_PROVIDER_KEY} for unattributed records. */
  id: string
  /** Latest display name when known from the host registry. */
  name?: string
}

/** Per-model provider-pricing metadata attached to whole-scope stats so
 * `PricingDialog` opened from the main dashboard renders provider tabs and
 * supports `providerOnly` models without a second round trip. */
export interface ModelPricingDetail {
  readonly rules: ModelRates
  readonly providerOnly?: boolean
  readonly providers?: readonly ProviderModelRates[]
}

/** Whole-log analytics payload (`fields=full`, no session selector). */
type CostedSummaryWire = Omit<CostedSummary, 'bySession'>
export type WholeStatsPayload = CostedSummaryWire & {
  scope: 'whole'
  /** Optional provider-scoped pricing details for models appearing in `byModel`
   * (covers `providerOnly` models absent from root `pricing` and multi-provider tabs). */
  pricingModels?: Readonly<Record<string, ModelPricingDetail>>
  /** Provider metadata (display labels / aliases) referenced by `pricingModels`. */
  pricingProviders?: Readonly<Record<string, ProviderPricingMeta>>
  /** The session table's final rows: folded over subagent subtrees,
   * cost-sorted, top-N truncated, metadata attached. */
  sessionRows: readonly SessionUsageRow[]
  /** Complete project aggregates, independent of the session top-N cut. */
  projectRows: readonly ProjectUsageRow[]
  /** Provider filter options ordered by pre-provider-filter token usage
   * descending, including {@link MISSING_PROVIDER_KEY} when present. */
  availableProviders?: readonly AvailableProviderOption[]
  /** The display currency the page converts cost figures into. Amounts on
   * the wire (totalCost, byModel[].cost, pricing rates) remain RMB. */
  currency: DisplayCurrency
  /** Effective RMB-per-USD rate (feed value, else the built-in default);
   * the divisor when `currency` is USD. */
  usdExchangeRate: number
  /** Route key → latest display name for the provider dimension; absent
   * when the host has no registry seam (the client falls back to keys). */
  providerNames?: Readonly<Record<string, string>>
  /** Active non-1 custom billing multipliers keyed by provider route key. */
  providerCostMultipliers?: Readonly<Record<string, number>>
  /** Global context health aggregation computed over every root session in
   * the active filter window before `sessionRows` top-N truncation. */
  contextHealthOverview?: GlobalContextHealthOverview
  /** Global spending budget evaluation snapshot; omitted when no positive
   * limit is configured for the active display currency. */
  budget?: BudgetSnapshot
  /** Whole-scope usage habit insights (24-hour distribution, streaks, peak
   * affinity, weekday/weekend and subagent delegation); absent on session/chip
   * reads and older host payloads. */
  activity?: ActivityInsights
  /** Effective daily peak slots resolved for the active whole-scope filter
   * window (honoring `(provider, model)` peak overrides); absent when flat-rate
   * or on legacy host payloads. */
  activePeakSlots?: readonly DailySlot[]
  /** Active calendar day rows across up to 53 recent weeks (aligned to the
   * active project/provider/model filters and exclusion/multiplier rules),
   * backing the trend card's multi-week heatmap; absent on legacy host payloads. */
  heatmapDays?: readonly UsageHeatmapDay[]
  /** Inclusive right-end local day (`YYYY-MM-DD`) of `heatmapDays`. */
  heatmapEndDay?: string
  /** Equal-length previous-period totals and cost for KPI delta (%) and daily
   * average display; present when both `from` and `to` define a bounded window
   * (`1..366` days), omitted for `all` and legacy host payloads. */
  periodComparison?: PeriodComparison
}

/** Client-decoded whole-log payload preserving the legacy fallback when an
 * older host omits `projectRows`. */
export type WholeStatsView = Omit<WholeStatsPayload, 'projectRows'> & {
  projectRows?: readonly ProjectUsageRow[]
}

/** Provider-picker payload (`fields=providers`): whole-log provider rows,
 * optional display-name registry, and currently active host providers. */
export interface ProvidersStatsPayload {
  scope: 'whole'
  byProvider: CostedProviderRow[]
  providerNames?: Readonly<Record<string, string>>
  /** Route keys currently configured and active in the host LLM directory. */
  activeProviders?: readonly string[]
}

/** Compact per-image compression summary for the composer-dock pill (`fields=chip`). */
export interface SessionImageCompressionSummaryItem {
  readonly ts: number
  readonly attachmentId: string
  readonly variantId: string
  readonly source: 'user' | 'tool'
  readonly preset: 'compact' | 'balanced' | 'quality'
  readonly originalWidth: number
  readonly originalHeight: number
  readonly originalBytes: number
  readonly compressedWidth: number
  readonly compressedHeight: number
  readonly compressedBytes: number
  readonly mediaType: string
  readonly name?: string
  /** Number of model requests in this session that actually carried this image. */
  readonly sendCount?: number
  /** Cumulative bytes saved across all recorded sends of this image in this session. */
  readonly cumulativeSavedBytes?: number
}

/** Lightweight composer-pill payload (`fields=chip` with a session selector):
 * totals, billed/reference cost, pricing state, and optional schedule/budget. */
export interface SessionChipStatsPayload extends StatsCostTotalsFields {
  scope: 'session'
  /** The session ids aggregated to produce this payload, in URL order. */
  sessionIds: readonly string[]
  /** Direct-child breakdown when requested via legacy `childId` groups. */
  children?: Readonly<Record<string, ChildUsageSummary>>
  /** Active model's daily peak/off-peak schedule; omitted for flat-rate models
   * or when pricing is unavailable. */
  peakSchedule?: ActivePeakSchedule
  /** Route key of the latest recorded request in this session when available. */
  activeProvider?: string
  /** Global spending budget evaluation snapshot; omitted when no positive
   * limit is configured for the active display currency. */
  budget?: BudgetSnapshot
  /** Deduplicated (latest per `attachmentId`) request-image compression items
   * for the focused root session; omitted when none exist. */
  imageCompressions?: readonly SessionImageCompressionSummaryItem[]
  /** Pre-send prompt-cache survival anchor and hierarchical prediction for the
   * focused root session (`fields=chip`); omitted when the session has no valid anchor. */
  cacheSurvival?: PreSendCacheSnapshot
  /** Estimated cost saved (¥) by cache reads relative to input rates;
   * omitted when pricing is not ready or saving is 0. */
  cacheSavedCost?: number
}

/** Session-detail payload (`fields=session` with a session selector): extends
 * the chip totals with model/day/provider breakdowns, pre-bucketed request
 * series, live request pool, subagent roster, and context health. */
export interface SessionDetailStatsPayload extends SessionChipStatsPayload {
  bucketCosts?: BucketCosts
  peakBreakdown?: PeakCostBreakdown
  byModel: CostedModelRow[]
  modelResolutions: ModelResolution[]
  byDay: UsageDayRow[]
  byProvider: CostedProviderRow[]
  providerNames?: Readonly<Record<string, string>>
  /** Active non-1 custom billing multipliers keyed by provider route key. */
  providerCostMultipliers?: Readonly<Record<string, number>>
  /** Pre-bucketed (≤ 60 points) per-request series for the usage tab chart. */
  requestSeries: readonly RequestPoint[]
  /** Request-sequence series (bounded to ≤ 160 bars) in invocation order. */
  requestSequence?: readonly RequestPoint[]
  /** Main-conversation-only time-bucketed series with aux calls folded. */
  mainRequestSeries?: readonly RequestPoint[]
  /** Main-conversation-only request-sequence series with aux calls folded. */
  mainRequestSequence?: readonly RequestPoint[]
  /** Auxiliary call count and token/cost totals in this session scope. */
  auxSummary?: SessionAuxSummary
  /** Scope-wide timing buckets aggregated over scoped records. */
  timing?: ChildTiming
  /** Host-authoritative execution stage durations, active turns, and merged wall clock. */
  executionTiming?: ExecutionTimingSummary
  /** Live + settled request pool (`最新请求` / `实时请求`). */
  requestDetails?: SessionRequestDetails
  /** Direct-child identity block and lineage team-mode selection. */
  subagents?: SubagentRoster
  /** Direct side-conversation children belonging to this session (authoritative
   * from server metadata, so archived side chats remain drillable). */
  sideConversations?: readonly SideConversationIdentity[]
  /** Parent session identity when the focused session is a subagent or side
   * conversation, enabling back navigation even when archived. */
  parentSession?: ParentSessionRef
  /** Single-session runtime context health snapshot. */
  contextHealth?: SessionContextHealthSnapshot
}

/** Legacy full session-scoped payload (`fields=full` with a session selector):
 * retains the unbucketed `requestSeries` and full `CostedSummaryWire` fields
 * for older clients while omitting `fields=session`-only runtime blocks. */
export type SessionFullStatsPayload = CostedSummaryWire & {
  scope: 'session'
  /** The session ids aggregated to produce this payload, in URL order. */
  sessionIds: readonly string[]
  /** Unbucketed per-request token totals in time order. */
  requestSeries: readonly RequestPoint[]
  /** The display currency the page converts cost figures into. */
  currency: DisplayCurrency
  /** Effective RMB-per-USD rate (the divisor when `currency` is USD). */
  usdExchangeRate: number
  /** Route key → latest display name for the provider dimension. */
  providerNames?: Readonly<Record<string, string>>
  /** Active non-1 custom billing multipliers keyed by provider route key. */
  providerCostMultipliers?: Readonly<Record<string, number>>
  /** Direct-child breakdown keyed by child id. */
  children?: Readonly<Record<string, ChildUsageSummary>>
  /** Scope-wide timing buckets aggregated over scoped records. */
  timing?: ChildTiming
  /** Host-authoritative execution stage durations, active turns, and merged wall clock. */
  executionTiming?: ExecutionTimingSummary
  /** Active model's daily peak/off-peak schedule. */
  peakSchedule?: ActivePeakSchedule
  /** Global spending budget evaluation snapshot. */
  budget?: BudgetSnapshot
}

/** Lightweight cache-collapse anomaly signal carried by `fields=alerts` when
 * the caller supplies an active `root` session id. */
export interface ContextAnomalySignal {
  dedupeKey: string
  cycleKey: string
  sessionId: string
  consecutiveTurns: number
  avgHitRatePct: number
  baselineHitRatePct: number | null
  promptTokens: number
  model: string
}

/** Lightweight alerts-state payload (`fields=alerts`): wall-clock timestamp,
 * current global/provider budget snapshot, active/recent peak schedules, and
 * optional active-session cache-collapse signal. */
export interface AlertsStatsPayload {
  scope: 'alerts'
  asOf: number
  budget?: BudgetSnapshot
  peakSchedules: readonly ActivePeakSchedule[]
  contextAnomaly?: ContextAnomalySignal
}

/** Lightweight cache-expiry observation overview (`fields=cache-survival`):
 * filter-free rolling-window summary across every observed `(provider, modelFamily)`. */
export interface CacheSurvivalOverviewPayload {
  scope: 'cache-survival'
  asOf: number
  windowDays: number
  minHits: number
  minMisses: number
  strategy: string
  rows: readonly CacheSurvivalOverviewRow[]
  providerNames?: Readonly<Record<string, string>>
}

/** One top-provider summary item carried by `fields=sidebar-summary`. */
export interface SidebarSummaryProviderItem {
  provider: string
  displayName?: string
  tokens: number
  cost: number
  excluded?: true
}

/** Lightweight today-only summary (`fields=sidebar-summary`) backing the
 * resident left-sidebar mini summary card: today's totals and cost, global
 * budget snapshot, active peak schedule, and top providers for HoverHint. */
export interface SidebarSummaryPayload {
  scope: 'sidebar-summary'
  asOf: number
  /** Local calendar day key (`YYYY-MM-DD`) evaluated on the host. */
  day: string
  total: UsageTotals
  totalCost: number
  excludedCost?: number
  excludedProviderCount?: number
  costState: CostState
  currency: DisplayCurrency
  usdExchangeRate: number
  budget?: BudgetSnapshot
  peakSchedule?: ActivePeakSchedule
  topProviders: readonly SidebarSummaryProviderItem[]
  totalProviderCount: number
}

/** Exact union of every response shape served at {@link STATS_PATH}. */
export type StatsPayload =
  | WholeStatsPayload
  | ProvidersStatsPayload
  | AlertsStatsPayload
  | CacheSurvivalOverviewPayload
  | SidebarSummaryPayload
  | SessionChipStatsPayload
  | SessionDetailStatsPayload
  | SessionFullStatsPayload

/** Runtime context health severity level. */
export type HealthLevel = 'ok' | 'warn' | 'critical'

/** Configurable thresholds of the orthogonal context health model (ADR-0001). */
export interface ContextHealthConfig {
  /** Working-set grace window in user conversation turns (default 3, allowed range [1, 10]). */
  workingSetGraceTurns: number
  /** Materiality gate: minimum steady turns before non-page-fault alerts fire (default 6). */
  materialityMinSteadyTurns: number
  /** Materiality gate: maximum effective pressure ratio for silent suppression (default 0.40). */
  materialityMaxEffectivePressure: number
  /** Materiality gate: minimum avoidable waste threshold by currency (default CNY 0.05 / USD 0.01). */
  materialityMinWasteAmount: { cny: number; usd: number }
  /** Intra-turn step-age rot clock: minimum elapsed main requests before a tool result counts as stale (default 10). */
  intraTurnStepAgeTurns?: number
  /** Intra-turn step-age rot clock: minimum estimated tokens for an individual tool result to qualify (default 500). */
  intraTurnMinItemTokens?: number
  /** Intra-turn step-age rot clock: stale token ratio threshold for `warn` (default 0.45). */
  intraTurnWarnRatio?: number
  /** Intra-turn step-age rot clock: stale token ratio threshold for `critical` (default 0.65). */
  intraTurnCriticalRatio?: number
}

/** One over-age tool result contributing to working-set rot (metadata only, never body text). */
export interface StaleToolDragItem {
  /** Durable tool-call identifier for jumping to the host's official Trajectory inspector, when available. */
  callId?: string
  /** Durable session event sequence number so the client can page older history before focusing Trajectory. */
  seq?: number
  toolName: string
  /** Sanitized/truncated target summary (e.g. file path or command <= 180 chars); never tool body. */
  targetSummary: string
  estimatedTokens: number
  /** Main model requests elapsed since entering the active context. */
  stayedTurns: number
  /** Model requests elapsed after leaving the working-set grace window (used for re-read cost). */
  overAgeTurns: number
  /** Accumulated over-age re-read cost in snapshot currency; null when pricing is unavailable/unreliable. */
  dragCost: number | null
}

/** Rolling real net savings and working-set page-fault audit for one completed compaction. */
export interface CompactionRoiRecord {
  /** Associated compaction request/attempt id (`compaction:<sessionId>:<seq>`). */
  attemptId: string
  beforePromptTokens: number
  afterPromptTokens: number
  droppedTokens: number
  /** Main conversation turns completed after this compaction (up to next compaction or now). */
  subsequentTurns: number
  /** Actual summarization call cost in snapshot currency; null when unpriced. */
  compactionCallCost: number | null
  /** Rolling real net savings = droppedTokens * subsequentTurns * P_cr - compactionCallCost. */
  netSavings: number | null
  /** Deduplicated read-only file paths read within 10 turns before and re-read within 3 turns after compaction. */
  workingSetPageFaultFiles: string[]
  /** Transparent cache-read unit price per million tokens in snapshot currency; null when unpriced. */
  cacheReadUnitPricePerM: number | null
}

/** Tool definition origin group: built-in core tools / one MCP server (folded by
 * `serverName`) / any other plugin-provided tool. */
export type ToolDefGroupKind = 'builtin' | 'mcp' | 'plugin'

/** One metadata-only breakdown entry (tool name, section name, skill name or display path — never body prose). */
export interface BreakdownDetailEntry {
  /** Single-line sanitized identifier or display path. */
  label: string
  /** Optional normalized token estimate for this entry; omitted for pure lists without per-item weights. */
  tokens?: number
}

/** One origin group of tool definition schemas (metadata only, never schema text). */
export interface ToolDefGroupItem {
  /** Stable group key: `builtin`, `mcp:<serverName>` or `plugin`. */
  id: string
  kind: ToolDefGroupKind
  /** Carried only when `kind === 'mcp'`; sanitized to one line and truncated to <= 64 chars. */
  serverName?: string
  /** Number of tool definitions folded into this group. */
  count: number
  /** Estimated tokens normalized against `buckets.toolsDefTokens`. */
  tokens: number
  /** Per-tool breakdown inside this group, ordered by `tokens` descending (capped; metadata only). */
  tools?: readonly BreakdownDetailEntry[]
}

/** One of the heaviest tool definitions (tool name and estimated tokens only —
 * never a description, parameters or any other schema body). */
export interface HeavyToolDefItem {
  /** Tool name, sanitized to one line and truncated to <= 80 chars. */
  name: string
  groupKind: ToolDefGroupKind
  /** Carried only when `groupKind === 'mcp'`. */
  serverName?: string
  /** Estimated tokens normalized against `buckets.toolsDefTokens`. */
  tokens: number
}

/** Fixed base — system prompt detail. */
export interface SystemPromptBreakdown {
  /** Strictly equal to `buckets.systemPromptTokens`. */
  tokens: number
  /** Estimated share of an in-prompt skill index (a `skill-catalog` section or an
   * `<available_skills>` block) inside the system prompt; always `<= tokens`. */
  skillCatalogTokens?: number
  /** Active section count of the live `system/message` nodes; carried only when
   * structured `source.sections` exist. */
  sectionCount?: number
  /** Active section names (and normalized token shares when measurable) of live `system/message` nodes. */
  sections?: readonly BreakdownDetailEntry[]
}

/** Fixed base — tool definition schema detail. */
export interface ToolsDefBreakdown {
  /** Strictly equal to `buckets.toolsDefTokens`. */
  tokens: number
  /** Number of tools in the latest `request/header.tools`. */
  totalCount: number
  /** Non-empty groups ordered by `tokens` descending (ties by `id`); their
   * `tokens` sum strictly equals `tokens` whenever `totalCount > 0`. */
  groups: readonly ToolDefGroupItem[]
  /** Heaviest tools ordered by `tokens` descending (ties by `name`), at most 5. */
  topTools: readonly HeavyToolDefItem[]
}

/** Stable semantic category of host-injected context inside the dynamic window. */
export type InjectedContextCategory =
  | 'agent-instructions'
  | 'skill-catalog'
  | 'skill-invocation'
  | 'runtime-snapshot'
  | 'developer'
  | 'notice-and-other'

/** Node count and estimated tokens of one injected-context category. */
export interface InjectedContextCategoryItem {
  category: InjectedContextCategory
  /** Number of live surface nodes of this category. */
  count: number
  /** Estimated tokens after normalization. */
  tokens: number
  /** Optional metadata-only entries (instruction paths, skill names, snapshot section names or source kinds). */
  entries?: readonly BreakdownDetailEntry[]
}

/** Dynamic window detail; its three parts sum strictly to
 * `buckets.conversationAndInjectedTokens`. */
export interface DynamicContextBreakdown {
  /** Real human input plus assistant reply text. */
  conversationTokens: number
  /** Total of host-injected context and developer messages. */
  injectedTokens: number
  /** Non-empty injected categories ordered by `tokens` descending (ties by
   * category order); their `tokens` sum strictly equals `injectedTokens`. */
  injectedByCategory: readonly InjectedContextCategoryItem[]
  /** Tokens held by compaction summary checkpoints in the live surface. */
  summaryTokens: number
  /** Number of compaction summary checkpoints in the live surface. */
  summaryCount: number
}

/** Why the static base (or a live injected block) last jumped significantly. */
export type ContextStaticShiftReason =
  | 'tools-changed'
  | 'system-changed'
  | 'skill-injected'
  | 'skill-catalog-changed'
  | 'instructions-changed'
  | 'compaction'

/** Direction of one concrete change item inside {@link ContextStaticShift}. */
export type ContextStaticShiftItemAction = 'add' | 'remove' | 'update'

/** One concrete metadata-only item explaining what changed in a static shift
 * (tool name, system section name, skill name, or instruction file path). */
export interface ContextStaticShiftItem {
  action: ContextStaticShiftItemAction
  /** Sanitized single-line identifier or path (never prompt/file/schema body). */
  label: string
  /** Optional signed token delta for this item (when measurable). */
  deltaTokens?: number
}

/** The latest significant base change — the explanation for a sudden input jump
 * or a broken prefix cache. */
export interface ContextStaticShift {
  reason: ContextStaticShiftReason
  /** Session event seq the change belongs to. */
  seq: number
  /** Estimated token delta (may be negative). */
  deltaTokens: number
  /** Tool count delta (e.g. +14 / -6); carried only for `tools-changed`. */
  toolCountDelta?: number
  /** Concrete metadata-only items that changed (added/removed/updated names or paths). */
  items?: readonly ContextStaticShiftItem[]
  /** Total changed item count before capping `items`, when greater than `items.length`. */
  totalItemCount?: number
}

/** Second-level context composition detail. Pure statistical metadata: it never
 * carries prompt text, tool schema bodies or file content. */
export interface ContextCompositionBreakdown {
  /** Measurement basis of the first-level `systemPromptTokens` / `toolsDefTokens`. */
  staticBasis: 'official-projection' | 'heuristic-fallback'
  /** Fixed startup overhead paid by every request. */
  fixed: {
    system: SystemPromptBreakdown
    tools: ToolsDefBreakdown
  }
  /** Conversation / injected / summary detail of the dynamic window. */
  dynamic: DynamicContextBreakdown
  /** Latest significant base or large-injection change; omitted when none. */
  lastStaticShift?: ContextStaticShift
}

/** Active context occupancy and composition aligned with host projection / compaction trigger. */
export interface ContextCompositionSnapshot {
  /** Measurement source: host official tokenMeter projection or fallback heuristic over session surface. */
  source: 'official-projection' | 'heuristic-fallback'
  contextWindow: number
  activeTokens: number
  /** Effective compaction trigger threshold T_trigger aligned with dsh-compaction-basic. */
  compactionTriggerTokens: number
  /** Effective compaction threshold ratio in (0, 1] used to compute `compactionTriggerTokens` (defaults to 0.8 when absent). */
  compactionThresholdRatio?: number
  /** Automatic compaction headroom reserve (headroomTokens). */
  compactionHeadroomTokens: number
  /** Reserved completion output window (maxOutputTokens). */
  outputReserveTokens: number
  /** Whether `compactionTriggerTokens` deducts `outputReserveTokens` (true on DSH 0.2/0.3, false on DSH 0.4+; absent defaults to true). */
  compactionDeductsOutputReserve?: boolean
  buckets: {
    /** Kept for compatibility: strictly equal to `(systemPromptTokens ?? 0) + (toolsDefTokens ?? 0)`. */
    systemAndToolsDefTokens: number
    /** Detail: system prompt (`system/message`) tokens; produced since R2-a. */
    systemPromptTokens?: number
    /** Detail: tool definition schema (`request/header.tools`) tokens; produced since R2-a. */
    toolsDefTokens?: number
    /** Kept for compatibility: conversation + injected context + compaction
     * summary; the three dynamic parts sum strictly to this value. */
    conversationAndInjectedTokens: number
    activeReasoningTokens: number
    toolCallsAndResultsTokens: number
  }
  /** R2 second-level composition detail (statistical metadata only, never any
   * prompt / schema / file body); absent on snapshots that predate R2-a. */
  breakdown?: ContextCompositionBreakdown
}

/** Trigger attribution code for the session's overall context health verdict. */
export type ContextHealthTriggerReason =
  | 'healthy'
  | 'materiality-gated'
  | 'axis-locality'
  | 'axis-rot'
  | 'axis-pressure'
  | 'multiplier-pressure-x-locality'
  | 'compaction-page-fault'

/** Zero-loss compaction window state when idle duration has crossed the route's fitted cache expiry threshold. */
export interface PainlessCompactionWindow {
  /** True when the session is idle past its fitted `missFromMs` and marginal cache rebuild penalty is ~0. */
  active: boolean
  /** Fitted `(provider, model)` cache expiry threshold (ms) that qualified this window. */
  missFromMs: number
  /** Observed idle silence duration (ms) at `computedAt`. */
  idleMs: number
  /** Settlement timestamp (epoch ms) of the last main request used as the idle anchor. */
  lastTurnEndedAt: number
}

/** Full single-session context health diagnostic snapshot served on `fields=session`. */
export interface SessionContextHealthSnapshot {
  sessionId: string
  computedAt: number
  /** Last durable session event sequence number used for LRU cache invalidation. */
  lastSeq: number
  /** True when the session is currently streaming (snapshot reflects the last settled turn). */
  isStreamingStale: boolean
  /** Currency unit of every monetary field in this snapshot; null when pricing is unavailable. */
  currency: 'CNY' | 'USD' | null
  pricingReliable: boolean

  level: HealthLevel
  /** True when the materiality gate suppressed alerts to `ok`. */
  materialityGateApplied: boolean
  triggerReason: ContextHealthTriggerReason

  composition: ContextCompositionSnapshot

  /** Unified avoidable waste metric (null fields when pricingReliable is false). */
  avoidableWaste: {
    total: number | null
    shareOfSessionCost: number | null
    cacheWasteCost: number | null
    staleDragCost: number | null
    failedRetryCost: number | null
  }

  /** Marginal turn floor cost and compaction CapEx/OpEx break-even economics. */
  economics: {
    turnFloorCost: number | null
    tokensToTrigger: number
    estimatedTurnsToTrigger: number | null
    breakEvenTurns: number | null
    breakEvenBreakdown: {
      estimatedPostTokens: number
      estimatedCapex: number | null
      estimatedSavingPerTurn: number | null
      retainRatioSource: 'session-history' | 'default-basic'
      /** True when marginal cache-write rebuild penalty was waived because prefix cache already expired naturally. */
      cachePenaltyWaived?: boolean
    } | null
    /** Active zero-loss compaction window when session idle exceeded the route's fitted cache expiry threshold. */
    painlessCompactionWindow?: PainlessCompactionWindow
  }

  /** Three orthogonal diagnostic axes. */
  axes: {
    locality: {
      level: HealthLevel
      steadyTurnCount: number
      recentAvgPrefixRetention: number | null
      cacheWasteCost: number | null
      /** Effective cache idle expiry threshold (ms) applied to the active route. */
      cacheIdleExpiryMs?: number
      /** Provenance of `cacheIdleExpiryMs`: fitted from survival history or 5-minute default fallback. */
      cacheIdleExpirySource?: 'fitted' | 'default-5m'
    }
    rot: {
      level: HealthLevel
      graceTurnsTau: number
      /** Which clock produced this rot evaluation (`'user-turn'` or `'intra-turn'`). Absent on legacy snapshots (treated as `'user-turn'`). */
      basis?: 'user-turn' | 'intra-turn'
      /** Step-age threshold (main model requests) used by the intra-turn rot clock. */
      intraTurnStepAgeTurns?: number
      /** Total number of active tool results past the working-set grace window. */
      staleCount: number
      staleTokens: number
      rotRatio: number
      staleTaxRatio: number | null
      staleDragCost: number | null
      /** Up to top 10 over-age tool results ordered by re-read cost (metadata only). */
      topStaleItems: StaleToolDragItem[]
    }
    pressure: {
      level: HealthLevel
      effectivePressure: number
      latestCompactionPageFaults: number
    }
  }

  /** Completed compaction ROI and page-fault audit records in this session. */
  compactionRois: CompactionRoiRecord[]
  /** Sanitized tool & MCP consumption attribution summary; absent on legacy snapshots. */
  toolAttribution?: SessionToolAttributionSnapshot
}

/** Four-bucket per-call output volume histogram: `[<2K, 2–8K, 8–20K, 20K+]`. */
export type ToolAttributionSizeBuckets = readonly [number, number, number, number]

/** Token cutoffs partitioning tool result outputs into the four attribution histogram buckets. */
export const TOOL_ATTRIBUTION_BUCKET_LIMITS = [2_000, 8_000, 20_000] as const

/** Upper bound of distinct tools persisted per session inside {@link PersistedSessionToolAttribution.tools}. */
export const MAX_PERSISTED_TOOL_ATTRIBUTIONS = 30

/** Upper bound of distinct local calendar days persisted inside {@link PersistedSessionToolAttribution.byDay}. */
export const MAX_PERSISTED_TOOL_ATTRIBUTION_DAYS = 90

/** Upper bound of high-cost calls or associated sessions kept per tool/source attribution entry. */
export const MAX_TOOL_ATTRIBUTION_TOP_REFS = 3

/** Sanitized metadata for one high-cost tool call/turn in a session (zero arguments, paths, or output bodies). */
export interface ToolAttributionCallRef {
  /** 1-based user conversation turn index (falls back to assistant step index when no user message precedes it). */
  turnNumber: number
  /** Durable session event sequence number when available for Trajectory inspection. */
  seq?: number
  /** Opaque durable tool-call identifier when recorded (never includes arguments or paths). */
  callId?: string
  /** Estimated output tokens returned by this call (pre-prune initial size). */
  outTokens: number
  /** Total request steps across which this call's output remained on the context surface. */
  retainedTurns: number
  /** Total cache re-read tokens accumulated across surviving spans (`sum(spanTokens * retainedSteps)`). */
  rereadTokens: number
  /** Estimated cache re-read cost in snapshot currency; `null` when pricing is unavailable or unreliable. */
  rereadCost: number | null
}

/** Sanitized reference to one top-consuming session for a tool or origin group in the global overview. */
export interface ToolAttributionSessionRef {
  sessionId: string
  /** Sanitized single-line session title when present; absent when untitled. */
  title?: string
  /** Tool or source call count contributed by this session. */
  calls: number
  /** Re-read tokens contributed by this tool or source in this session. */
  rereadTokens: number
  /** Maximum single-call re-read tokens observed for this tool or source in this session. */
  peakRereadTokens?: number
  /** Estimated re-read cost in the global overview display currency; `null` when unpriced. */
  rereadCost: number | null
}

/** Sanitized tool consumption attribution row (single-session or global). Zero tool arguments, paths, or output bodies. */
export interface ToolAttributionItem {
  /** Sanitized single-line tool name (`<= 80` chars). */
  toolName: string
  /** Origin category aligned with `ToolsDefBreakdown` (`mcp` | `builtin` | `plugin`). */
  sourceKind: ToolDefGroupKind
  /** Canonical origin id (`builtin`, `plugin`, or `mcp:<serverName>`). */
  sourceId: string
  /** Sanitized display source label (`MCP · <serverName>`, `builtin`, or `plugin`). */
  sourceName: string
  /** Sanitized MCP server name (`<= 64` chars); present only when `sourceKind === 'mcp'`. */
  serverName?: string
  /** Total invocation count across own events (excluding fork-inherited prefixes). */
  calls: number
  /** Estimated static tool schema tokens from `request/header.tools` when known. */
  schemaTokens?: number
  /** Cumulative pre-prune output tokens emitted by this tool. */
  totalOutTokens: number
  /** Mean output tokens per call (`round(totalOutTokens / calls)`). */
  avgOutTokens: number
  /** Maximum single-call output tokens observed. */
  peakOutTokens: number
  /** Sum of retained turn counts across calls (supports exact cross-session weighted averages). */
  retainedTurnsSum: number
  /** Mean retained request steps per call (`retainedTurnsSum / calls`). */
  avgRetainedTurns: number
  /** Maximum single-call retained request steps observed. */
  peakRetainedTurns?: number
  /** Total re-read tokens weighted across post-call survival spans. */
  rereadTokens: number
  /** Maximum single-call re-read tokens observed (`max(spanTokens * retainedSteps)`). */
  peakRereadTokens?: number
  /** Initial output tokens of the single call that produced `peakRereadTokens`. */
  peakRereadOutTokens?: number
  /** Retained request steps of the single call that produced `peakRereadTokens`. */
  peakRereadTurns?: number
  /** Estimated cache re-read cost; `null` when unpriced or unreliable. */
  rereadCost: number | null
  /** Number of calls whose re-read cost is unpriced in cross-session global aggregation. */
  unpricedCalls?: number
  /** Per-call initial output distribution across `[<2K, 2–8K, 8–20K, 20K+]`. */
  sizeBuckets: ToolAttributionSizeBuckets
  /** Single-session detail: up to top 3 heavy calls/turns ordered by re-read impact. */
  topCalls?: readonly ToolAttributionCallRef[]
  /** Global overview detail: up to top 3 contributing sessions ordered by re-read impact. */
  topSessions?: readonly ToolAttributionSessionRef[]
}

/** Single-session sanitized tool/MCP token attribution attached to {@link SessionContextHealthSnapshot}. */
export interface SessionToolAttributionSnapshot {
  totalCalls: number
  totalOutTokens: number
  rereadTokens: number
  /** Estimated total cache re-read cost across all tool calls in snapshot currency; `null` when unpriced. */
  rereadCost: number | null
  /** Static schema token totals indexed by canonical `sourceId` (includes enabled unused tools of an MCP server). */
  schemaTokensBySource?: Readonly<Record<string, number>>
  /** Per-tool attribution items ordered by re-read tokens descending. */
  items: readonly ToolAttributionItem[]
  /** Single local calendar day (`YYYY-MM-DD`) when all recorded calls and re-reads fall on one day. */
  day?: string
  /** Per-day attribution slices indexed by local `YYYY-MM-DD`; populated only when a session spans multiple days. */
  byDay?: Readonly<Record<string, PersistedSessionToolAttributionDay>>
}

/** Compact per-tool scalar attribution persisted in `sessions.json` / `rollup.json` (zero arguments, paths, or output text). */
export interface PersistedToolAttributionEntry {
  toolName: string
  sourceKind: ToolDefGroupKind
  sourceId: string
  sourceName: string
  serverName?: string
  calls: number
  schemaTokens?: number
  totalOutTokens: number
  peakOutTokens: number
  retainedTurnsSum: number
  peakRetainedTurns?: number
  rereadTokens: number
  peakRereadTokens?: number
  peakRereadOutTokens?: number
  peakRereadTurns?: number
  rereadCost: number | null
  sizeBuckets: ToolAttributionSizeBuckets
}

/** One local calendar day's compact tool/MCP attribution slice for multi-day sessions. */
export interface PersistedSessionToolAttributionDay {
  totalCalls: number
  totalOutTokens: number
  rereadTokens: number
  rereadCost: number | null
  tools: readonly PersistedToolAttributionEntry[]
}

/** Compact session-level sanitized tool/MCP attribution summary persisted alongside health rollup scalars. */
export interface PersistedSessionToolAttribution {
  totalCalls: number
  totalOutTokens: number
  rereadTokens: number
  rereadCost: number | null
  schemaTokensBySource?: Readonly<Record<string, number>>
  tools: readonly PersistedToolAttributionEntry[]
  /** Single local calendar day (`YYYY-MM-DD`) when all recorded calls and re-reads fall on one day. */
  day?: string
  /** Per-day attribution slices indexed by local `YYYY-MM-DD`; populated only when a session spans multiple days. */
  byDay?: Readonly<Record<string, PersistedSessionToolAttributionDay>>
}

/** Cross-session sanitized tool/MCP consumption ranking served inside {@link GlobalContextHealthOverview}. */
export interface GlobalToolAttributionOverview {
  /** Active display currency into which priced re-read costs were normalized. */
  currency: DisplayCurrency
  scannedSessionsWithTools: number
  totalCalls: number
  totalOutTokens: number
  rereadTokens: number
  /** Sum of priced re-read costs in `currency`; `null` when no tool calls carry reliable pricing. */
  rereadCost: number | null
  /** Number of tool calls whose session lacked reliable pricing and were omitted from `rereadCost`. */
  unpricedCalls: number
  /** Static schema token totals indexed by canonical `sourceId` (combining distinct tools cleanly across sessions). */
  schemaTokensBySource?: Readonly<Record<string, number>>
  /** Global per-tool attribution items with top 3 contributing sessions each. */
  items: readonly ToolAttributionItem[]
  /** Top 3 contributing sessions aggregated by canonical `sourceId` for source-grouped inspection. */
  sourceTopSessions?: Readonly<Record<string, readonly ToolAttributionSessionRef[]>>
}

/** Upper bound on contiguous `(model, provider)` segments persisted per session. */
export const MAX_PERSISTED_MODEL_TRAIL_SEGMENTS = 16

/** One contiguous run of main-session requests on the same `(model, provider)`. */
export interface ModelSwitchSegment {
  /** Raw effective request model name recorded for this segment. */
  model: string
  /** Optional route/provider key recorded alongside `model`. */
  provider?: string
  /** Number of consecutive main-session turns in this segment. */
  turns: number
}

/** Server-resolved model switch segment carrying both the pricing-matched ID
 * for display and the original request model for hover provenance. */
export interface GlobalModelTrailSegment {
  /** Pricing-matched canonical model ID (falls back to `rawModel` when unpriced). */
  model: string
  /** Original effective request model name shown on hover. */
  rawModel: string
  /** Optional route/provider key for cross-provider provenance on hover. */
  provider?: string
  /** Number of consecutive main-session turns in this segment. */
  turns: number
}

/** Lightweight scalars persisted per session for global context health
 * aggregation (Step 1 6-scalar baseline + Step 2A optional fields).
 * Strictly scalar metadata — never carries tool bodies or file path arrays. */
export interface ContextHealthRollupSummary {
  /** Schema tag for Step 2A extended scalars; absent on legacy Step 1 6-scalar rows. */
  version?: 1
  /** Unix timestamp (ms) when this summary was computed. */
  scannedAt?: number
  peakContextTokens: number
  avoidableWaste: number | null
  prefixRetention: number | null
  staleDragCost: number | null
  effectivePressure: number
  healthLevel: HealthLevel
  /** Primary trigger attribution from the Step 1 four-step aggregator. */
  triggerReason?: ContextHealthTriggerReason
  /** Currency unit of all monetary fields in this summary; null when unpriced. */
  currency?: DisplayCurrency | null
  /** False when the session had missing/unreliable pricing during evaluation. */
  pricingReliable?: boolean
  /** Cache miss spread portion of avoidableWaste (same currency); null when unpriced. */
  cacheWasteCost?: number | null
  /** Failed/retried attempt cost portion of avoidableWaste (same currency); null when unpriced. */
  failedRetryCost?: number | null
  /** Active model context window (tokens) at evaluation time. */
  contextWindow?: number
  /** Active prompt surface tokens at evaluation time. */
  activeContextTokens?: number
  /** Share of active context occupied by over-age tool outputs, in [0, 1]. */
  oldToolRatio?: number
  /** Working-set page-fault file count on the latest compaction (0 when none). */
  latestCompactionPageFaults?: number
  /** Number of mid-session model or provider route switches observed across
   * consecutive main requests (a primary cause of full prefix-cache invalidation). */
  modelSwitchCount?: number
  /** Chronological contiguous `(model, provider)` segments of main-session turns
   * (capped at {@link MAX_PERSISTED_MODEL_TRAIL_SEGMENTS}). */
  modelTrail?: ModelSwitchSegment[]
  /** Compact sanitized tool/MCP attribution scalars (capped at {@link MAX_PERSISTED_TOOL_ATTRIBUTIONS};
   * zero arguments, paths, or output text). Absent on legacy rows. */
  toolAttribution?: PersistedSessionToolAttribution
}

/** One currency bucket of accumulated avoidable waste across scanned priced sessions. */
export interface GlobalExtraLossBucket {
  currency: DisplayCurrency
  total: number
  oldToolReread: number
  cacheMissDiff: number
  retry: number
  pricedSessionCount: number
  /** Total billed cost (in `currency`) across scanned priced sessions in this bucket. */
  scannedSessionCost: number
}

/** One abnormal (`warn` or `critical`) root session in the global health triage list. */
export interface GlobalAbnormalSessionRow {
  sessionId: string
  title?: string
  cwd?: string
  modelSummary: string
  /** Raw request model label when it differs from `modelSummary` (hover fallback). */
  rawModelSummary?: string
  /** Server-resolved chronological main-session model sequence with source provenance. */
  modelTrail?: GlobalModelTrailSegment[]
  /** Whether `modelTrail` came from exact persisted turn logs or timestamp-ordered ledger fallback. */
  modelTrailSource?: 'persisted' | 'fallback'
  healthLevel: 'warn' | 'critical'
  triggerReason: ContextHealthTriggerReason
  currency: DisplayCurrency | null
  pricingReliable: boolean
  extraLossTotal: number | null
  oldToolReread: number | null
  cacheMissDiff: number | null
  retryCost: number | null
  activeContextTokens: number
  contextWindow: number
  effectivePressure: number
  oldToolRatio: number | null
  prefixRetention: number | null
  latestCompactionPageFaults: number
  /** Mid-session model or provider route switches observed in this session. */
  modelSwitchCount: number
  lastTime: number
}

/** Outcome of one active-compaction advisory interaction with the model. */
export type ContextAdvisoryOutcome =
  | 'pending'
  | 'accepted'
  | 'declined'
  | 'ignored'
  | 'turn-ended'
  | 'advisory-only'

/** Execution status after the model accepted compaction. */
export type ContextAdvisoryCompactionStatus =
  | 'scheduled'
  | 'succeeded'
  | 'failed'
  | 'skipped'

/** Severity level of an active-compaction advisory. */
export type ContextAdvisoryLevel = 'warn' | 'critical'

/** Compact advisory event marker attached to a trend chart point or bucket. */
export interface RequestAdvisoryMarker {
  id: string
  ts: number
  level: ContextAdvisoryLevel
  triggerReason: string
  occupancyPct: number
  outcome: ContextAdvisoryOutcome
  reason?: string
  savedTokens?: number
}

/** Inline advisory & model-decision view embedded under its corresponding request in RequestPool. */
export interface RequestAdvisoryView {
  id: string
  ts: number
  level: ContextAdvisoryLevel
  triggerReason: string
  occupancyPct: number
  activeTokens: number
  outcome: ContextAdvisoryOutcome
  reason?: string
  retainMode?: 'normal' | 'aggressive'
  cooldownSteps?: number
  compactionStatus?: ContextAdvisoryCompactionStatus
  savedTokens?: number
  proactive?: true
}

/** One row in the global Context Checkup advisory interaction table. */
export interface GlobalAdvisoryRow {
  id: string
  ts: number
  sessionId: string
  sessionTitle?: string
  cwd?: string
  model?: string
  level: ContextAdvisoryLevel
  triggerReason: string
  occupancyPct: number
  activeTokens: number
  outcome: ContextAdvisoryOutcome
  reason?: string
  retainMode?: 'normal' | 'aggressive'
  cooldownSteps?: number
  compactionStatus?: ContextAdvisoryCompactionStatus
  savedTokens?: number
  proactive?: true
}

/** Aggregated active-compaction advisory KPIs & recent rows for the global Context Checkup tab. */
export interface GlobalAdvisoryOverview {
  total: number
  warnCount: number
  criticalCount: number
  accepted: number
  declined: number
  ignored: number
  /** Advisories closed cleanly because the model ended the turn with a plain-text reply (excluded from `ignored` and `acceptanceRate`). */
  turnEnded?: number
  advisoryOnly: number
  pending: number
  /** Accepted / (accepted + declined + ignored), null when denominator is 0. */
  acceptanceRate: number | null
  totalSavedTokens: number
  rows: readonly GlobalAdvisoryRow[]
}

/** Per-source (`user` upload vs `tool` output) image compression aggregate. */
export interface GlobalImageCompressionSourceStats {
  /** Number of first-time compression events (`kind === 'compressed'`). */
  compressedCount: number
  /** Number of cross-turn cached variant reuses (`kind === 'reused'`). */
  reusedCount: number
  /** Bytes saved across first-time compressions only. */
  firstSavedBytes: number
  /** Bytes saved across subsequent cached reuses. */
  reusedSavedBytes: number
  /** Cumulative upload bandwidth saved (`firstSavedBytes + reusedSavedBytes`). */
  totalSavedBytes: number
}

/** Whole-scope request-image compression aggregation derived from `image-compressions.jsonl`. */
export interface GlobalImageCompressionOverview {
  compressedCount: number
  reusedCount: number
  /** Share of cached reuses over total compression/reuse reads (`0..1`), or `null` when empty. */
  reuseRatio: number | null
  firstSavedBytes: number
  reusedSavedBytes: number
  totalSavedBytes: number
  /** Distinct session count with at least one compression/reuse record in the window. */
  sessionCount: number
  bySource: {
    user: GlobalImageCompressionSourceStats
    tool: GlobalImageCompressionSourceStats
  }
}

/** Whole-scope global context health aggregation derived from persisted session
 * summaries before the session list top-N truncation. */
export interface GlobalContextHealthOverview {
  totalSessions: number
  scannedSessions: number
  unscannedSessions: number
  /** Distinguishes sessions awaiting a first Step 2A scan (`needs-scan`) from
   * historical rows whose source logs were deleted/corrupted (`unavailable-logs`). */
  unscannedReason?: 'needs-scan' | 'unavailable-logs'
  distribution: {
    ok: number
    warn: number
    critical: number
  }
  /** Separate currency buckets (CNY / USD) — never mixed across currencies. */
  extraLossByCurrency: readonly GlobalExtraLossBucket[]
  /** Abnormal (`warn` / `critical`) sessions whose monetary waste is unpriced. */
  unpricedAbnormalCount: number
  aggregates: {
    avgOldToolRatio: number | null
    avgCacheReuseRate: number | null
    highPressureSessionCount: number
    modelSwitchSessionCount?: number
  }
  /** Top abnormal sessions ordered by severity/loss priority (bounded by `abnormalLimit`, default 500). */
  abnormalSessions: readonly GlobalAbnormalSessionRow[]
  /** Total number of abnormal (`warn` + `critical`) sessions in the window. */
  abnormalTotalCount: number
  /** Active-compaction advisory/decision interaction summary for the active filter window. */
  advisories?: GlobalAdvisoryOverview
  /** Cross-session sanitized tool & MCP token consumption ranking for the active filter window. */
  toolAttribution?: GlobalToolAttributionOverview
  /** Request-image compression bandwidth savings & reuse breakdown for the active filter window. */
  imageCompressions?: GlobalImageCompressionOverview
}

/** Whether a persisted session context health summary carries a reliable
 * monetary avoidable-waste figure in a known currency (or legacy Step 1 scalar). */
export function hasReliableContextLoss(ch: ContextHealthRollupSummary | undefined): boolean {
  return ch !== undefined
    && ch.pricingReliable !== false
    && ch.currency !== null
    && ch.avoidableWaste !== null
}

/**
 * Deterministic 4-tier sort for session rows under `sort === 'loss'`:
 * 1. Scanned priced sessions with positive extra overhead (`avoidableWaste > 0`),
 *    grouped with `displayCurrency` first when multiple currencies coexist,
 *    descending by `avoidableWaste`.
 * 2. Scanned unpriced (or zero-amount) abnormal (`warn` / `critical`) sessions,
 *    descending by severity (`critical > warn`), then `oldToolRatio`, then
 *    `effectivePressure`.
 * 3. Remaining scanned healthy sessions (descending by `lastTime`).
 * 4. Unscanned sessions pinned at the bottom (descending by `lastTime`).
 */
export function sortSessionRowsByLoss(
  rows: readonly SessionUsageRow[],
  displayCurrency: DisplayCurrency,
): SessionUsageRow[] {
  const tierOf = (row: SessionUsageRow): number => {
    const ch = row.contextHealth
    if (ch === undefined) return 3
    if (hasReliableContextLoss(ch) && (ch.avoidableWaste ?? 0) > 0) return 0
    if (ch.healthLevel !== 'ok') return 1
    return 2
  }
  const severityOf = (ch: ContextHealthRollupSummary | undefined): number =>
    ch?.healthLevel === 'critical' ? 2 : ch?.healthLevel === 'warn' ? 1 : 0
  return [...rows].sort((left, right) => {
    const tierDiff = tierOf(left) - tierOf(right)
    if (tierDiff !== 0) return tierDiff
    const tier = tierOf(left)
    const lch = left.contextHealth
    const rch = right.contextHealth
    if (tier === 0 && lch !== undefined && rch !== undefined) {
      const lCur = lch.currency ?? displayCurrency
      const rCur = rch.currency ?? displayCurrency
      if (lCur !== rCur) {
        if (lCur === displayCurrency) return -1
        if (rCur === displayCurrency) return 1
      }
      const lossDiff = (rch.avoidableWaste ?? 0) - (lch.avoidableWaste ?? 0)
      if (lossDiff !== 0) return lossDiff
    }
    if (tier === 1 && lch !== undefined && rch !== undefined) {
      const sevDiff = severityOf(rch) - severityOf(lch)
      if (sevDiff !== 0) return sevDiff
      const rotDiff = (rch.oldToolRatio ?? -1) - (lch.oldToolRatio ?? -1)
      if (rotDiff !== 0) return rotDiff
      const pressureDiff = rch.effectivePressure - lch.effectivePressure
      if (pressureDiff !== 0) return pressureDiff
    }
    return right.lastTime - left.lastTime || (left.sessionId < right.sessionId ? -1 : 1)
  })
}

/**
 * 会话用量页「最新请求 / 实时请求」区的请求池默认上限。池包含顶部最新一条
 * 与下方最多 19 条历史；上限只约束展示，从不截断日志、汇总或趋势。
 */
export const REQUEST_POOL_LIMIT = 20

/** 插件配置允许设置的请求池上限下界与上界（闭区间）。 */
export const REQUEST_POOL_LIMIT_MIN = 1
export const REQUEST_POOL_LIMIT_MAX = 1000

/**
 * 将请求池上限解析为合法整数，缺失或越界时回退到默认值 {@link REQUEST_POOL_LIMIT}。
 * @param value - 来自配置或参数的可选数值。
 * @returns 落在 `[1, 1000]` 内的整数上限。
 */
export function resolveRequestPoolLimit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) return REQUEST_POOL_LIMIT
  if (value < REQUEST_POOL_LIMIT_MIN || value > REQUEST_POOL_LIMIT_MAX) return REQUEST_POOL_LIMIT
  return value
}

/** 一次 provider 请求尝试的生命周期状态。`interrupted` 是取消时已交付部分
 * 用量的结算（宿主 `assistant/message` 的 `interrupted` 事实）；`cancelled`
 * 是未结算任何用量的取消。 */
export type RequestDetailState = 'waiting' | 'streaming' | 'completed' | 'failed' | 'cancelled' | 'interrupted'

/**
 * 「缓存过低」标签的低命中启发式为何不适用于该请求。稳定枚举值，客户端
 * 本地化；绝不携带 prompt 或正文。优先级即评估顺序：状态排除 → 数据有效性
 * → 序列排除 → 输入资格。
 * - `cold-start`：该会话的首条请求（全量记录序列判定，不看 20 条窗口行号）。
 * - `model-switch`：同会话相邻前一条请求的模型不同（切回旧模型同样保守排除）。
 * - `in-flight`：等待首 token 或生成中，尚未完成。
 * - `not-success`：失败 / 取消 / 中断，终态并非成功完成。
 * - `compaction`：压缩 summarize 请求，输入特征特殊，不做性能诊断。
 * - `auxiliary`：已归属会话的辅助请求（如标题生成 / 审查），用途开销
 *   与主请求不同，不做缓存性能诊断。
 * - `cache-unreported`：provider 未显式报告缓存读（缺失不当 0%）。
 * - `insufficient-input`：输入不满足该路由的缓存条件（按适配语义推导）。
 * - `invalid-data`：分母为零、负值、NaN/Infinity 或计数矛盾。
 */
export type RequestCacheExclusion =
  | 'cold-start'
  | 'model-switch'
  | 'in-flight'
  | 'not-success'
  | 'compaction'
  | 'auxiliary'
  | 'cache-unreported'
  | 'insufficient-input'
  | 'invalid-data'

/** 单次请求的缓存命中评估。`rate` 是原始精度 [0,1]（绝不传格式化字符串）；
 * band 是请求区域专用的三档策略（<50% loss / <80% low / 其余 normal），
 * 排除与未知分别落 `excluded` / `unknown`，不改全局色阶。 */
export interface RequestDetailCache {
  rate?: number
  /** Whether valid reported data is available, not a provider allowlist. */
  eligibility: 'eligible' | 'ineligible' | 'unknown'
  band: 'normal' | 'low' | 'loss' | 'excluded' | 'unknown'
  reason?: RequestCacheExclusion
}

/** 一次真实 provider 请求尝试的展示明细：会话用量页请求池的一行。列表单位
 * 是「一次尝试」，不是一条消息或一个 turn；自动重试的失败尝试与重试成功的
 * 尝试各自成行。运行态与持久化记录原位合并（`durableRequestId` 关联），
 * 终态不被迟到的进度降级。 */
export interface RequestDetailView {
  /** 一次真实尝试的稳定 UI 身份（process epoch + session + turn/step +
   * attempt，或持久化 request id），从不用数组下标。 */
  id: string
  /** 对应持久化 UsageRecord 的 request id；合并锚点，缺失时该行只存在于
   * 运行态。 */
  durableRequestId?: string
  sessionId: string
  state: RequestDetailState
  kind: 'request' | 'compaction' | 'failure' | 'aux'
  /** Auxiliary subtype when the host proved this request belongs to the
   * current session (for example `session-title`, `auto-review`, or
   * `timeline-report`). */
  auxKind?: AuxKind
  /** Plain-request rows only: the compaction events (prune clusters and
   * summaries) that landed since the session's previous plain request — the
   * hit-cell tooltip's rewrite explanation. Annotation only: it never enters
   * {@link RequestDetailCache} or moves any cache band. Absent on legacy
   * rows and unattributed requests. */
  compactionAttribution?: readonly CompactionAttributionItem[]
  /** Canonical model id after the pricing table's alias / regex resolution. */
  modelId?: string
  /** 请求路由的模型（计费身份）。 */
  requestedModel: string
  /** provider 实际响应的模型（别名路由可不同）；缺失时以请求模型展示。 */
  responseModel?: string
  /** 实时观察到的尝试开始时刻（epoch ms）；历史行缺失。 */
  startedAt?: number
  /** 实时观察到的结算时刻（epoch ms）；历史行缺失。 */
  settledAt?: number
  /** 持久化记录的会话事件时间；旧记录只有它时保留其原义（非启动时刻）。 */
  recordTime?: number
  /** 展示排序锚点：实时行取 startedAt，历史行取 recordTime。 */
  orderAt: number
  orderBasis: 'start' | 'record'
  /** 未缓存输入 token；绝不改写成总 prompt。 */
  inputTokens?: number
  /** 输出 token：`streaming` 态且 `outputEstimated: true` 时为流式增量实时估算；结算后为服务端实际用量。 */
  outputTokens?: number
  /** 仅 `streaming` 态为 `true`：表示 `outputTokens` 来自流式增量实时估算，完成后切回服务端实际用量。 */
  outputEstimated?: true
  /** 缓存读；显式 0 保留为 0，未报告时缺失（与 0 严格区分）。 */
  cacheReadTokens?: number
  cacheWriteTokens?: number
  /** 请求发出至结算的耗时（成功/失败尝试的独立计时；step 级历史计时时为
   * 该记录的原口径）。 */
  latencyMs?: number
  /** 首个非空模型增量（含推理/工具参数）距开始的毫秒；整包返回或缺失时无。 */
  firstTokenLatencyMs?: number
  /** 运行中请求的已耗时，锚定服务端快照（asOf - startedAt），客户端不跑秒表。 */
  elapsedMs?: number
  /** 输出解码速度（tokens/s）：`streaming` 态且 `speedEstimated: true` 时为近 3 秒滑动窗口实时估算；完成后切回服务端按生成时长 ≥500ms 门槛结算的全段速度，客户端绝不用会话均值补位。 */
  speed?: number
  /** 仅 `streaming` 态为 `true`：表示 `speed` 来自近 3 秒滑动窗口实时估算，完成后切回全段结算速度。 */
  speedEstimated?: true
  /** 失败行 provider 中立的失败码（LlmFailure.code）。 */
  failureCode?: string
  /** 本请求计费（¥，wire 币种不变）；未定价或排除计费时缺失。 */
  cost?: number
  /** 命中供应商排除计费时保留的目录参考价（¥，wire 币种不变）；未定价或正常计费时缺失。 */
  excludedCost?: number
  /** 本请求是否命中峰时定价槽位（`rate.slot >= 0`）；仅已定价且命中峰时为 `true`。 */
  peak?: true
  /** 命中的峰时槽位相对谷时的倍率（如 `2` 表示 ×2）；仅 > 1 时携带。 */
  peakMultiplier?: number
  pricingStatus: 'priced' | 'unpriced' | 'unknown' | 'excluded'
  cache: RequestDetailCache
  /** Active-compaction advisory & model decision anchored to this main request (when present). */
  advisory?: RequestAdvisoryView
  /** Agent-loop turn index (1-based) that issued this request, when available;
   * enables direct jump to Trajectory via `ConvViewOwnerProps.inspectRequest(turn, step)`. */
  turn?: number
  /** Agent-loop step index (0-based) within {@link turn} that issued this request. */
  step?: number
  /** Provider-issued request identifier (`finish.requestId` or `LlmFailure.requestId`). */
  providerRequestId?: string
  /** Provider-issued trace identifier (`finish.traceId` or `LlmFailure.traceId`). */
  providerTraceId?: string
  /** Valid HTTP status observed on a failed provider response (`LlmFailure.status`). */
  httpStatus?: number
  /** Provider-requested retry backoff in milliseconds (`LlmFailure.providerRetryAfterMs`). */
  providerRetryAfterMs?: number
  /** True when the model response stopped due to `max-tokens` output cap truncation. */
  truncated?: true
  /** Effective output cap (`FinishReason('max-tokens').maxTokens`) when lowered by `LlmRuntime`. */
  finishMaxTokens?: number
}

/**
 * 会话级对话状态：最新一轮 turn 的收尾情况。它描述「对话现在走到哪了」，
 * 而不是某一次请求的生命周期。
 * - `awaiting-tool`：模型已发起工具调用、结果尚未回来（对话未完，正在等工具）。
 * - `turn-complete`：本轮 turn 已正常结束且没有待返回的工具结果（本轮对话已完成）。
 * - `retrying`：上一次请求失败，系统正在退避后重试（对话未完，还在重试）。
 */
export type ConversationState = 'awaiting-tool' | 'turn-complete' | 'retrying'

/**
 * 会话级对话状态及其细节。状态是稳定枚举，细节只带计数与失败码这类
 * 无载荷事实，绝不携带 prompt 或正文。
 */
export interface ConversationStatus {
  state: ConversationState
  /** 仅 `retrying`：第几次重试、共几次、退避时长与失败码。 */
  retry?: {
    count: number
    max: number
    delayMs: number
    code?: string
  }
}

/** 会话用量页请求池快照：已按范围过滤、去重后选取的最多 20 条请求。
 * `items[0]` 优先取当前范围最新发起的活动请求（waiting / streaming），
 * 无活动请求时取最新发起的一条；选取在截断前完成。
 * `items.slice(1)` 按开始时间倒序，且不重复顶部请求。
 * `activeCount` 是当前范围全部进行中的请求数，可能超过展示窗。 */
export interface SessionRequestDetails {
  items: readonly RequestDetailView[]
  limit: number
  /** 本次快照的服务端时间（epoch ms），不是请求发起时间。 */
  asOf: number
  activeCount: number
  /** 实时能力档位：`lifecycle` = 可见等待/生成中生命周期与完成后可信单次
   * 速度；`token-progress` = 另有生成中可信累计 token 计数（当前协议无此
   * 路由，运行中行恒无 token/速度）；`settled-only` = 仅结算记录。 */
  liveCapability: 'lifecycle' | 'token-progress' | 'settled-only'
  /** 头条请求（`items[0]`）所属会话的对话状态；缺失表示没有结论（本轮仍在
   * 进行中，或插件进程尚未观察到该会话的事件）。 */
  conversation?: ConversationStatus
}

/**
 * Default shape for code that doesn't need to discriminate the scope —
 * mostly test fixtures and the `chip` and `section` summary readers.
 * Adds `requestSeries?` as an optional field so legacy callers can read
 * either branch without narrowing first. Uses a base cost layer plus the
 * display metadata; for new code, narrow on `StatsPayload` instead.
 */
export interface UsageSummary extends Omit<CostedSummary, 'bySession'> {
  currency: DisplayCurrency
  usdExchangeRate: number
  /** Route key → latest display name from the data directory's
   * `providers.json` registry; a key with no entry (or a missing registry)
   * displays as the key itself. Absent on older host payloads. */
  providerNames?: Readonly<Record<string, string>>
  /** Whole-scope payloads only: the settings page's session table rows
   * (see {@link SessionUsageRow}); absent on session-scoped reads. */
  sessionRows?: readonly SessionUsageRow[]
  /** Whole-scope complete projects; absent on older host payloads. */
  projectRows?: readonly ProjectUsageRow[]
  requestSeries?: readonly RequestPoint[]
  /** Bounded per-request sequence for single-session request-order chart mode. */
  requestSequence?: readonly RequestPoint[]
  /** Main-conversation-only time-bucketed series with aux calls folded as markers. */
  mainRequestSeries?: readonly RequestPoint[]
  /** Main-conversation-only request-sequence series with aux calls folded as markers. */
  mainRequestSequence?: readonly RequestPoint[]
  /** Auxiliary call totals for the session trend header toggle. */
  auxSummary?: SessionAuxSummary
  children?: Readonly<Record<string, ChildUsageSummary>>
  /** Session-scoped `fields=session` reads only: scope-wide timing buckets
   * matching DSH's `SessionStatsProjection` (`ttftMs / ttftSteps`,
   * `decodeTokens / (decodeMs / 1_000)`). */
  timing?: ChildTiming
  sessionIds?: readonly string[]
  /** Session-scoped `fields=session` reads only: the live request pool
   * (最新请求 / 实时请求). Absent on `chip` and whole-log `full` reads —
   * the pool is the usage tab's view, never a settings-page concern. */
  requestDetails?: SessionRequestDetails
  /** Session-scoped `fields=session` reads only: the subagent table's
   * identity block (see {@link SubagentRoster}). Absent on older hosts. */
  subagents?: SubagentRoster
  /** Session-scoped `fields=session` reads only: the main session's runtime
   * context health diagnostic snapshot (see {@link SessionContextHealthSnapshot}). */
  contextHealth?: SessionContextHealthSnapshot
  /** Whole-scope payloads only: global context health summary across all root
   * sessions in the active filter window. */
  contextHealthOverview?: GlobalContextHealthOverview
  /** Session-scoped reads only: active model's daily peak/off-peak schedule
   * (omitted for flat-rate models or when pricing is unavailable). */
  peakSchedule?: ActivePeakSchedule
  /** Global spending budget evaluation snapshot; omitted when no positive
   * limit is configured for the active display currency. */
  budget?: BudgetSnapshot
  /** Whole-scope usage habit insights; absent on session/chip reads and older
   * host payloads. */
  activity?: ActivityInsights
}

/** One local-hour activity bucket of {@link ActivityInsights}. */
export interface ActivityHourBucket {
  /** Local hour of day, 0–23. */
  hour: number
  /** Completed non-aux/non-failure requests starting in this local hour. */
  requests: number
  /** Total tokens (input + output + cacheRead + cacheWrite) in this hour. */
  tokens: number
  /** Requests in this hour billed under a peak daily slot. */
  peakRequests: number
}

/**
 * Aggregated usage habits for the main page's Activity Insights card.
 * Filtered dimensions follow the active date/project/model filters, while
 * `streak` always spans the full local ledger so a `1d` filter never resets
 * consecutive-day progress.
 */
export interface ActivityInsights {
  /** Completed main/compaction requests within the active filter window. */
  totalRequests: number
  /** Distinct active local calendar days (`requests > 0`) in the filter window. */
  activeDays: number
  /** Consecutive-day streak across the full unfiltered ledger. */
  streak: {
    /** Consecutive active days ending today (or yesterday when today is idle). */
    current: number
    /** Longest consecutive active-day run ever recorded in the ledger. */
    longest: number
    /** Total distinct active days across the full ledger. */
    totalActiveDays: number
  }
  /** Fixed 24-element local-hour distribution (index `0..23`). */
  hours: readonly ActivityHourBucket[]
  /** Contiguous 3-hour (or narrower when sparse) peak activity span; omitted when `totalRequests === 0`. */
  peakWindow?: {
    /** Inclusive start hour (0–23). */
    startHour: number
    /** Exclusive end hour (1–24, linear `startHour < endHour <= 24`). */
    endHour: number
    /** Completed requests falling in this window. */
    requests: number
  }
  /** Local hours (0–23, ascending) overlapping active workday peak pricing windows. */
  peakScheduleHours: readonly number[]
  /** Peak vs off-peak request split across requests whose model uses peak/off-peak pricing; omitted when none. */
  peakSplit?: {
    peakRequests: number
    offPeakRequests: number
  }
  /** Weekday (Mon–Fri) vs weekend (Sat–Sun) split in local calendar time. */
  dayKind: {
    weekdayRequests: number
    weekendRequests: number
  }
  /** Main-session vs subagent delegation split resolved from session lineage metadata. */
  delegation: {
    mainRequests: number
    subagentRequests: number
  }
  /** Most frequently called model (by request count) in the filtered window; omitted when `totalRequests === 0`. */
  topModel?: {
    model: string
    requests: number
    /** Share in `(0, 1]` of `totalRequests`. */
    share: number
  }
}

/** One normalized quota window tier, mirroring the tier vocabulary the
 * cc-switch research normalized providers onto: time-boxed windows for
 * coding-plan subscriptions, an open-ended balance tier for pay-as-you-go
 * accounts. `other` carries a window whose name fits no known period (a
 * gateway's open window vocabulary: "Credits", "Allowance") — display
 * leans on {@link QuotaWindow.name}, and only the granularity rank treats
 * it generically. Display adapts by tier (progress bar vs amount). */
export type QuotaTier = 'five_hour' | 'weekly' | 'monthly' | 'other' | 'balance'

/**
 * One provider quota window as the panel renders it. Percent fields carry
 * the two directions providers report (most coding plans report used,
 * MiniMax reports remaining); the panel derives whichever is missing.
 * Absolute amounts are balance semantics: `remainingValue` is what the
 * user cares about, `maxValue` (when known) enables a spend-progress bar.
 */
export interface QuotaWindow {
  tier: QuotaTier
  /** Used share of the window, 0–100; preferred over `remainingPercent`. */
  usedPercent?: number
  /** Remaining share of the window, 0–100. */
  remainingPercent?: number
  /** Consumed absolute units/credits in this window, when reported. */
  used?: number
  /** Total absolute units/credits allocated to this window, when reported. */
  total?: number
  /** When the window resets, epoch ms; absent for balances. */
  resetAt?: number
  /** Remaining absolute amount (a balance, or a USD-metered quota). */
  remainingValue?: number
  /** Total absolute amount, when the provider reports one. */
  maxValue?: number
  /** Currency of the absolute fields. */
  unit?: 'usd' | 'cny'
  /** Which DeepSeek account purse a balance window came from. Absent on
   * API-key balances, which stay a single unlabeled amount. */
  balanceKind?: 'recharge' | 'bonus'
  /** The vendor's own name of the window ("Credits", "Allowance"), when it
   * fits no known period tier; the panel's column label prefers it over
   * the generic `other` copy. Absent on windows a tier already names. */
  name?: string
  /** The quota CARD a window belongs to when one payload aggregates
   * several (a gateway summarizing its whole upstream fleet): the card's
   * display title (vendor · plan · account), which the panel renders as a
   * section heading. Absent on single-source payloads. */
  card?: string
  /** The quota POOL a window belongs to: windows sharing a pool draw on
   * interchangeable budgets of ONE vendor family (a gateway's several keys
   * of the same account family, each with its own meter but serving the
   * same traffic). Only same-pool windows may be pooled into one water
   * level — two vendors' same-named windows are not the same budget.
   * Absent on single-source payloads (nothing to pool). */
  pool?: string
}

/** Why a quota query failed, normalized so the panel can pick friendly copy. */
export type QuotaErrorKind = 'auth' | 'no-credential' | 'signed-out' | 'http' | 'network' | 'parse'

/** Granular, stable failure cause paired with {@link QuotaErrorKind} for actionable UI copy. */
export type QuotaErrorReason =
  | 'missing-credential'
  | 'signed-out'
  | 'unauthorized'
  | 'forbidden'
  | 'aliyun-ram-policy-missing'
  | 'aliyun-bailian-permission-denied'
  | 'rate-limited'
  | 'endpoint-not-found'
  | 'server-error'
  | 'provider-error'
  | 'timeout'
  | 'unreachable'
  | 'account-service-failed'
  | 'invalid-json'
  | 'unexpected-shape'
  | 'internal'

/** The error face of a quota response. */
export interface QuotaError {
  kind: QuotaErrorKind
  /** Technical detail (status code, thrown message); the panel wraps it in
   * kind-specific locale copy. */
  message: string
  /** Granular cause for user-facing error copy; absent on legacy host payloads. */
  reason?: QuotaErrorReason
  /** Upstream HTTP status code when an HTTP response failed. */
  httpStatus?: number
  /** Upstream business error code when the provider returned one. */
  providerCode?: string | number
  /** Credential environment variable name when missing-credential applies. */
  credentialEnv?: string
}

/** The poll cadence the host asks the client to follow (seconds); stamped
 * on every payload variant so the button adapts to the plugin config. */
interface QuotaCadence {
  intervalSec: number
}

/** A successful quota read: the normalized windows of the current
 * provider, ready for the panel's adaptive grid. */
export interface QuotaSnapshot extends QuotaCadence {
  status: 'ok'
  /** Provider route key, exactly as session events carry it. */
  provider: string
  /** Human-readable provider name when one is resolvable. */
  providerName?: string
  /** Which adapter produced the windows (diagnostics). */
  adapterId: string
  /** When the snapshot was fetched, epoch ms. */
  fetchedAt: number
  /** Plan tier label when the provider reports one (e.g. Zhipu `data.level`). */
  planTier?: string
  windows: QuotaWindow[]
  /** Optional reset-card inventory and auto-redeem summary (Zhipu GLM Coding Plan). */
  resetCards?: QuotaResetCardsSummary
}

// ---------------------------------------------------------------------------
// Zhipu GLM Coding Plan reset cards & expiring auto-redeem
// ---------------------------------------------------------------------------

/** Allowed lead-time keys for GLM reset-card auto-redeem. */
export const GLM_AUTO_REDEEM_BEFORE_KEYS = ['5m', '1h', '6h', '24h', '72h'] as const

/** One allowed lead-time key for GLM reset-card auto-redeem. */
export type GlmAutoRedeemBefore = typeof GLM_AUTO_REDEEM_BEFORE_KEYS[number]

/** Default lead-time key for GLM reset-card auto-redeem (`5m`). */
export const GLM_AUTO_REDEEM_DEFAULT_BEFORE: GlmAutoRedeemBefore = '5m'

/** Lead-time durations (ms) indexed by {@link GlmAutoRedeemBefore}. */
export const GLM_AUTO_REDEEM_BEFORE_MS: Readonly<Record<GlmAutoRedeemBefore, number>> = {
  '5m': 5 * 60_000,
  '1h': 60 * 60_000,
  '6h': 6 * 60 * 60_000,
  '24h': 24 * 60 * 60_000,
  '72h': 72 * 60 * 60_000,
}

/** Non-secret configuration for GLM reset-card auto-redeem (default disabled). */
export interface GlmAutoRedeemConfig {
  /** Master switch; default `false` until explicitly enabled by the user. */
  enabled: boolean
  /** How far before expiry an available reset card becomes eligible for auto-redeem. */
  before: GlmAutoRedeemBefore
}

/** Default GLM reset-card auto-redeem settings (disabled by default). */
export const DEFAULT_GLM_AUTO_REDEEM_CONFIG: Readonly<GlmAutoRedeemConfig> = {
  enabled: false,
  before: GLM_AUTO_REDEEM_DEFAULT_BEFORE,
}

/** Whether a value is one of {@link GLM_AUTO_REDEEM_BEFORE_KEYS}. */
export function isGlmAutoRedeemBefore(value: unknown): value is GlmAutoRedeemBefore {
  return typeof value === 'string' && (GLM_AUTO_REDEEM_BEFORE_KEYS as readonly string[]).includes(value)
}

/** Normalize raw GLM auto-redeem settings onto safe defaults (`enabled: false, before: '5m'`). */
export function normalizeGlmAutoRedeemConfig(raw: unknown): GlmAutoRedeemConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ...DEFAULT_GLM_AUTO_REDEEM_CONFIG }
  }
  const obj = raw as Record<string, unknown>
  return {
    enabled: obj['enabled'] === true,
    before: isGlmAutoRedeemBefore(obj['before']) ? obj['before'] : GLM_AUTO_REDEEM_DEFAULT_BEFORE,
  }
}

/** Kind of a GLM Coding Plan reset card. */
export type GlmResetCardKind = 'five-hour' | 'week'

/** One available GLM reset card parsed from the personal inventory endpoint. */
export interface GlmResetCardItem {
  /** Positive integer record id; `null` when upstream omitted or sent a non-positive value. */
  recordId: number | null
  kind: GlmResetCardKind
  /** Upstream grant type passed through on redeem when present. */
  grantType?: string
  /** Upstream unzoned UTC+8 expiry timestamp (`YYYY-MM-DD HH:mm:ss`). */
  expireTime: string
  /** Parsed epoch ms of `expireTime`; absent when unparseable. */
  expireAt?: number
}

/** Most recent automatic redeem recorded within the 24-hour display window. */
export interface GlmAutoRedeemRecentUse {
  at: number
  kind: GlmResetCardKind
}

/** Most recent automatic redeem failure recorded within the 24-hour display window. */
export interface GlmAutoRedeemRecentError {
  at: number
  message: string
  recordId: number
}

/** Live status view attached by the auto-redeem scheduler to a GLM snapshot. */
export interface GlmAutoRedeemStatusView {
  enabled: boolean
  before: GlmAutoRedeemBefore
  /** Next eligible card inside the configured lead window, or `null` when none is due yet. */
  next: {
    kind: GlmResetCardKind
    recordId: number
    expireTime: string
    expireAt: number
  } | null
  /** Cards automatically redeemed in the last 24 hours, or `null` when none. */
  used: {
    count: number
    last: GlmAutoRedeemRecentUse
  } | null
  /** Most recent failure in the last 24 hours, or `null` when none. */
  error: GlmAutoRedeemRecentError | null
}

/** Compact reset-card summary attached to a GLM {@link QuotaSnapshot}. */
export interface QuotaResetCardsSummary {
  /** Available 5-hour reset cards count. */
  fiveHourCount: number
  /** Available weekly reset cards count. */
  weekCount: number
  /** Earliest expiry timestamp across available cards (epoch ms). */
  earliestExpireAt?: number
  /** Raw upstream expiry string of the earliest-expiring card. */
  earliestExpireTime?: string
  /** Available 5-hour reset cards sorted by expiry ascending. */
  fiveHour: readonly GlmResetCardItem[]
  /** Available weekly reset cards sorted by expiry ascending. */
  week: readonly GlmResetCardItem[]
  /** Auto-redeem scheduler status when available. */
  autoRedeem?: GlmAutoRedeemStatusView
}

/** Payload served by `GET`/`PUT /token-usage/quota/glm-auto-redeem`. */
export type GlmAutoRedeemConfigPayload =
  | {
    status: 'ok'
    settingsWritable: boolean
    config: GlmAutoRedeemConfig
  }
  | {
    status: 'disabled'
  }

/** A failed quota read: the provider matched an adapter but the query
 * failed. The button stays visible (the provider IS supported) and the
 * panel shows the error with a retry. */
export interface QuotaFailure extends QuotaCadence {
  status: 'error'
  provider: string
  providerName?: string
  adapterId: string
  fetchedAt: number
  error: QuotaError
}

/** The full quota endpoint vocabulary. The hidden variants:
 * - `no-provider` — no provider in use is determinable yet (no activity,
 *   no default selection); the button hides until one appears.
 * - `unsupported` — the provider in use has no quota adapter; the button
 *   hides (switching providers brings it back).
 * - `disabled` — the quota feature is off in plugin config.
 */
export type QuotaPayload =
  | QuotaSnapshot
  | QuotaFailure
  | (QuotaCadence & { status: 'no-provider' })
  | (QuotaCadence & { status: 'unsupported'; provider: string; providerName?: string })
  | (QuotaCadence & { status: 'disabled' })

/** The windows of a payload, empty for every non-ok variant — the helper
 * the panel reuses for the trigger icon's color. */
export function quotaWindowsOf(payload: QuotaPayload): readonly QuotaWindow[] {
  return payload.status === 'ok' ? payload.windows : []
}

/** One provider entry inside the aggregated global quota overview. */
export type QuotaOverviewItem = (QuotaSnapshot | QuotaFailure) & {
  /** Additional provider route keys deduplicated into this card (e.g. a
   * gateway configured under both Chat and Responses routes). */
  mergedProviders?: string[]
}

/**
 * Aggregated quota overview payload served at {@link QUOTAS_PATH}.
 * Unconfigured (`no-credential` / `signed-out`) and unsupported providers are
 * omitted so the global view only lists active subscriptions and real runtime
 * failures.
 */
export type QuotaOverviewPayload =
  | (QuotaCadence & {
    status: 'ok'
    fetchedAt: number
    items: QuotaOverviewItem[]
  })
  | (QuotaCadence & {
    status: 'disabled'
  })

// ---------------------------------------------------------------------------
// Custom per-provider quota lookup (volcengine & extensible templates)
// ---------------------------------------------------------------------------

/** Built-in custom quota template ids shipped by `token-usage-quota`. */
export type CustomQuotaTemplateId =
  | 'volcengine-coding-plan'
  | 'volcengine-agent-plan'
  | 'aliyun-bailian-token-plan'

/** Declarative input field metadata exposed by a custom quota template. */
export interface CustomQuotaFieldDescriptor {
  /** Stable field key inside `params` or `secrets`. */
  key: string
  /** Input presentation kind (`secret` values are write-only and never echoed). */
  kind: 'secret' | 'text'
  /** Whether a value must be present before querying. */
  required?: boolean
  /** Default value applied when omitted (non-secret fields only). */
  defaultValue?: string
}

/** Declarative metadata for one custom quota template rendered in the dialog. */
export interface CustomQuotaTemplateDescriptor {
  /** Stable template identifier (e.g. `volcengine-coding-plan`). */
  id: CustomQuotaTemplateId
  /** Adapter id stamped onto resulting `QuotaSnapshot` / `QuotaFailure` payloads. */
  adapterId: string
  /** Non-secret configuration parameters rendered as text inputs. */
  paramFields: readonly CustomQuotaFieldDescriptor[]
  /** Sensitive credential fields rendered as write-only secret inputs. */
  secretFields: readonly CustomQuotaFieldDescriptor[]
}

/** Non-secret per-provider custom quota rule stored under `token-usage-quota`. */
export interface CustomQuotaRuleConfig {
  /** Selected custom quota template id. */
  template: string
  /** When `false`, the host skips credential reads and outbound requests for this provider. */
  enabled: boolean
  /** Non-secret template parameters (e.g. `{ region: 'cn-beijing' }`). */
  params?: Record<string, string>
}

/** Map of provider route key → non-secret custom quota rule. */
export type CustomQuotaConfigMap = Record<string, CustomQuotaRuleConfig>

/** Active DSH model provider option surfaced in the custom quota configuration dialog. */
export interface CustomQuotaProviderOption {
  /** Provider route key from DSH's active model configuration. */
  provider: string
  /** Human-readable provider display name when known. */
  displayName?: string
  /** Configured inference base URL when resolvable (used for hints/suggestions). */
  baseUrl?: string
  /** Suggested template id when the provider's base URL matches a known plan endpoint. */
  suggestedTemplate?: CustomQuotaTemplateId
  /** Suggested default parameter overrides inferred from the provider's base URL. */
  suggestedParams?: Record<string, string>
}

/** Client-safe view of one configured custom quota entry (secrets are boolean flags only). */
export interface CustomQuotaEntryView {
  provider: string
  template: string
  enabled: boolean
  params: Record<string, string>
  /** Per-secret-field presence flags (`true` means stored in host credentials; never raw values). */
  secretsConfigured: Record<string, boolean>
}

/** Payload served by `GET /token-usage/quota/custom`. */
export type CustomQuotaConfigPayload =
  | {
    status: 'ok'
    /** Whether non-secret rules can be persisted to settings. */
    settingsWritable: boolean
    /** Whether secrets can be securely persisted via DSH `credentials` records. */
    credentialsWritable: boolean
    /** Declarative template catalog available for selection. */
    templates: readonly CustomQuotaTemplateDescriptor[]
    /** Providers currently active in DSH's model configuration. */
    providers: readonly CustomQuotaProviderOption[]
    /** Saved per-provider custom quota rules with secret presence flags. */
    entries: readonly CustomQuotaEntryView[]
  }
  | {
    status: 'disabled'
  }

/** Request payload accepted by `PUT /token-usage/quota/custom`. */
export interface CustomQuotaSaveRequest {
  provider: string
  template: string
  enabled: boolean
  params?: Record<string, string>
  /** Optional write-only secret updates; omitted/blank keys keep existing stored values unless `clearSecrets` is true. */
  secrets?: Record<string, string>
  /** When true, deletes the provider's stored secret record in `credentials`. */
  clearSecrets?: boolean
}

/** Request payload accepted by `POST /token-usage/quota/custom/test`. */
export interface CustomQuotaTestRequest {
  provider: string
  template: string
  params?: Record<string, string>
  /** Optional draft secrets; omitted/blank fields fall back to stored secrets for `provider`. */
  secrets?: Record<string, string>
}

/** Response payload returned by `POST /token-usage/quota/custom/test`. */
export type CustomQuotaTestPayload =
  | {
    status: 'ok'
    provider: string
    adapterId: string
    planTier?: string
    windows: QuotaWindow[]
  }
  | {
    status: 'error'
    provider: string
    adapterId: string
    error: QuotaError
  }

// ---------------------------------------------------------------------------
// Annual report easter egg
// ---------------------------------------------------------------------------

/** Export PNG layout modes selectable in the annual report modal. */
export type AnnualExportLayout = 'grid2x2' | 'vertical' | 'single'

/** Left-half persona id: time-rhythm dimension (6 deterministic buckets). */
export type AnnualRhythmTitleId =
  | 'night-builder'
  | 'early-builder'
  | 'weekend-builder'
  | 'steady-streaker'
  | 'workday-core'
  | 'all-day-builder'

/** Right-half persona id: compute/usage dimension (9 deterministic buckets). */
export type AnnualComputeTitleId =
  | 'flat-rate-pro'
  | 'high-cache'
  | 'multi-agent'
  | 'off-peak-pro'
  | 'multi-model'
  | 'deep-context'
  | 'focused-stack'
  | 'high-volume'
  | 'lean-usage'

/** Two-segment developer title derived deterministically from annual stats. */
export interface AnnualTitle {
  /** True when valid requests in the target year are below 20 (shows Getting Started). */
  gettingStarted: boolean
  rhythmId?: AnnualRhythmTitleId
  computeId?: AnnualComputeTitleId
}

/** Privacy redaction toggles applied consistently to preview, PNG and HTML export. */
export interface AnnualReportPrivacy {
  anonProject: boolean
  hideCost: boolean
}

/** One calendar day cell in the 365/366-day GitHub-green activity heatmap. */
export interface AnnualHeatmapDay {
  day: string
  tokens: number
  requests: number
  /** Billed cost in CNY, or catalog reference value when subscription-only; 0 when `hideCost` is active. */
  cost: number
  level: 0 | 1 | 2 | 3 | 4
}

/** One model row in the annual top-models bar. */
export interface AnnualModelShare {
  model: string
  tokens: number
  requests: number
  /** Share of annual total tokens in [0, 1]. */
  share: number
  /** Cost in CNY (0 when `hideCost` is active). */
  cost: number
}

/** Peak day summary shared by Peak Usage Day and Peak Spend Day. */
export interface AnnualPeakDay {
  day: string
  tokens: number
  requests: number
  /** Cost in CNY (billed or reference value when subscription-only; 0 when `hideCost` is active). */
  cost: number
  topModel: string
  /** True when Peak Usage Day and Peak Spend Day fall on the same calendar day. */
  sameAsOtherPeak: boolean
}

/** Peak generation-duration day summary. */
export interface AnnualDurationPeakDay {
  day: string
  totalMs: number
  maxSingleMs: number
  requests: number
}

/** Root session with the highest distinct subagent fan-out in the target year. */
export interface AnnualSwarmSession {
  rootSessionId: string
  day: string
  subagentCount: number
  tokens: number
  /** Project tail name, `''` when unattributed, or anonymized label when `anonProject` is active. */
  project: string
}

/** Calendar day with the most upstream RATE_LIMIT failures. */
export interface AnnualRateLimitPeakDay {
  day: string
  count: number
}

/** Top project attribution summary for the target year. */
export interface AnnualTopProject {
  /** Project tail name, `''` when unattributed, or anonymized label when `anonProject` is active. */
  name: string
  tokens: number
  requests: number
  /** Share of annual total tokens in [0, 1]. */
  share: number
}

/** Full annual report wire payload served at {@link ANNUAL_REPORT_PATH}. */
export interface AnnualReportPayload {
  year: number
  from: string
  to: string
  isYtd: boolean
  generatedAt: number
  currency: DisplayCurrency
  usdExchangeRate: number
  costState: CostState
  hasData: boolean
  privacy: AnnualReportPrivacy
  title: AnnualTitle
  overview: {
    totalTokens: number
    requests: number
    /** Actual billed spend in CNY (excluding flat-rate excluded providers). */
    billedCost: number
    /** Catalog reference value in CNY across all priced requests (including excluded providers). */
    referenceCost: number
    /** True when billed cost is 0 (or negligible/all-excluded) while catalog reference value is positive. */
    isSubscriptionOnly: boolean
    activeDays: number
    longestStreak: number
    firstRecord: { day: string; timeMs: number; model: string } | null
    busiestMonth: { month: number; tokens: number; requests: number } | null
    heatmap: AnnualHeatmapDay[]
  }
  habits: {
    hasLatency: boolean
    totalLatencyMs: number
    avgOutputTokPerSec: number | null
    avgTtftMs: number | null
    peakDurationDay: AnnualDurationPeakDay | null
    /** Continuous 3-hour window with highest request share (`startHour` in 0..23, `endHour` = `(startHour + 3) % 24`). */
    peakWindow: { startHour: number; endHour: number; share: number } | null
    /** ISO weekday (`1 = Mon .. 7 = Sun`) with most requests. */
    busiestWeekday: { weekday: number; share: number; requests: number } | null
    /** Share of requests falling on Mon–Fri in [0, 1]. */
    weekdayShare: number
    /** Latest activity inside the 00:00–05:00 late-night window. */
    latestActive: { day: string; hour: number; minute: number; timeMs: number } | null
    topModels: AnnualModelShare[]
    totalModels: number
  }
  spend: {
    peakSpendDay: AnnualPeakDay | null
    /** True when `peakSpendDay` fell back to catalog reference value (subscription-only). */
    peakSpendIsReference: boolean
    /** `cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens)` in [0, 1]. */
    cacheHitRate: number
    /** Estimated cache savings in CNY (`cacheReadTokens * (inputRate - cacheReadRate) / 1M`). */
    cacheSavedCost: number
    /** True when at least one priced request in the year matched a model with daily peak slots. */
    hasPeakRules: boolean
    /** Off-peak request share among peak-ruled requests in [0, 1], or null when `hasPeakRules` is false. */
    offPeakShare: number | null
    /** Estimated off-peak savings in CNY compared against peak slot rates. */
    offPeakSavedCost: number
    buckets: {
      inputTokens: number
      outputTokens: number
      cacheReadTokens: number
      cacheWriteTokens: number
    }
    maxContextTokens: number
  }
  workflow: {
    peakUsageDay: AnnualPeakDay | null
    peakSwarmSession: AnnualSwarmSession | null
    subagentRequests: number
    subagentShare: number
    compactionCount: number
    webSearchCount: number
    rateLimitTotal: number
    peakRateLimitDay: AnnualRateLimitPeakDay | null
    topProject: AnnualTopProject | null
    totalProjects: number
  }
}

/**
 * Apply privacy redaction flags (`anonProject`, `hideCost`) deterministically
 * without mutating the source {@link AnnualReportPayload}.
 */
export function applyAnnualReportPrivacy(
  payload: AnnualReportPayload,
  privacy: AnnualReportPrivacy,
): AnnualReportPayload {
  const { anonProject, hideCost } = privacy
  if (!anonProject && !hideCost && !payload.privacy.anonProject && !payload.privacy.hideCost) {
    return payload
  }

  const projectMap = new Map<string, string>()
  const anonymizeProject = (name: string): string => {
    if (!anonProject || name === '') return name
    let mapped = projectMap.get(name)
    if (mapped === undefined) {
      mapped = `Project #${String(projectMap.size + 1)}`
      projectMap.set(name, mapped)
    }
    return mapped
  }

  // Reserve Project #1 for the annual top project so it stays stable across cards.
  const topProjectName = payload.workflow.topProject?.name ?? ''
  if (anonProject && topProjectName !== '') anonymizeProject(topProjectName)

  const redactPeak = (peak: AnnualPeakDay | null): AnnualPeakDay | null => {
    if (peak === null) return null
    return hideCost ? { ...peak, cost: 0 } : peak
  }

  return {
    ...payload,
    privacy: { anonProject, hideCost },
    overview: {
      ...payload.overview,
      billedCost: hideCost ? 0 : payload.overview.billedCost,
      referenceCost: hideCost ? 0 : payload.overview.referenceCost,
      heatmap: hideCost
        ? payload.overview.heatmap.map(day => ({ ...day, cost: 0 }))
        : payload.overview.heatmap,
    },
    habits: {
      ...payload.habits,
      topModels: hideCost
        ? payload.habits.topModels.map(row => ({ ...row, cost: 0 }))
        : payload.habits.topModels,
    },
    spend: {
      ...payload.spend,
      peakSpendDay: redactPeak(payload.spend.peakSpendDay),
      cacheSavedCost: hideCost ? 0 : payload.spend.cacheSavedCost,
      offPeakSavedCost: hideCost ? 0 : payload.spend.offPeakSavedCost,
    },
    workflow: {
      ...payload.workflow,
      peakUsageDay: redactPeak(payload.workflow.peakUsageDay),
      peakSwarmSession: payload.workflow.peakSwarmSession === null
        ? null
        : {
          ...payload.workflow.peakSwarmSession,
          rootSessionId: anonProject ? 'session-redacted' : payload.workflow.peakSwarmSession.rootSessionId,
          project: anonymizeProject(payload.workflow.peakSwarmSession.project),
        },
      topProject: payload.workflow.topProject === null
        ? null
        : {
          ...payload.workflow.topProject,
          name: anonymizeProject(payload.workflow.topProject.name),
        },
    },
  }
}

/** One model row of a range bill-share snapshot. */
export interface BillShareModelRow {
  model: string
  requests: number
  tokens: number
  cost: number
  tokenShare: number
  costShare: number
}

/** One day of a range bill-share snapshot; days without records stay as zero rows. */
export interface BillShareDailyPoint {
  day: string
  requests: number
  tokens: number
  cost: number
  /** Share of the range's total cost, kept when the amount is hidden. */
  costShare: number
}

/** Two independent redaction switches shared by the preview and the PNG. */
export interface BillSharePrivacy {
  anonProject: boolean
  hideCost: boolean
}

/** Full range bill-share payload served at {@link BILL_SHARE_PATH}. */
export interface BillShareSummary {
  from: string
  to: string
  days: number
  generatedAt: number
  hasData: boolean
  privacy: BillSharePrivacy
  totalCost: number
  totalTokens: number
  /** Sum of positive end-to-end request latencies in ms across completed requests. */
  totalLatencyMs: number
  requests: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** `cacheRead / (input + cacheRead + cacheWrite)` in [0, 1]. */
  cacheHitRate: number
  /** Estimated cache savings in CNY. */
  cacheSavedCost: number
  /** Estimated off-peak savings in CNY. */
  offPeakSavedCost: number
  /** Off-peak request share among peak-ruled requests in [0, 1]. */
  offPeakShare: number
  /** Cost of an equal-length range immediately before `from`, or null when it has no usage. */
  previousCost: number | null
  /** `(totalCost - previousCost) / previousCost` when the previous range has a positive cost. */
  previousCostDelta: number | null
  /** Every model, token-descending; `topModels` is its first three rows. */
  models: BillShareModelRow[]
  topModels: BillShareModelRow[]
  otherModels: { count: number; tokens: number; cost: number; tokenShare: number; costShare: number }
  topProject: { name: string; share: number } | null
  daily: BillShareDailyPoint[]
  peakDay: BillShareDailyPoint | null
  activeDays: number
}

/**
 * Apply the bill-share privacy switches without mutating the source snapshot:
 * `anonProject` maps the top project to `Project #1`; `hideCost` zeroes every
 * money field while keeping ratios and token counts intact.
 */
export function applyBillSharePrivacy(
  summary: BillShareSummary,
  privacy: BillSharePrivacy,
): BillShareSummary {
  const { anonProject, hideCost } = privacy
  if (
    !anonProject
    && !hideCost
    && !summary.privacy.anonProject
    && !summary.privacy.hideCost
  ) {
    return summary
  }
  const zero = (value: number): number => (hideCost ? 0 : value)
  const topProject = summary.topProject === null
    ? null
    : {
        ...summary.topProject,
        name: anonProject && summary.topProject.name !== '' ? 'Project #1' : summary.topProject.name,
      }
  return {
    ...summary,
    privacy: { anonProject, hideCost },
    totalCost: zero(summary.totalCost),
    previousCost: summary.previousCost === null ? null : zero(summary.previousCost),
    cacheSavedCost: zero(summary.cacheSavedCost),
    offPeakSavedCost: zero(summary.offPeakSavedCost),
    models: summary.models.map(row => ({ ...row, cost: zero(row.cost) })),
    topModels: summary.topModels.map(row => ({ ...row, cost: zero(row.cost) })),
    otherModels: { ...summary.otherModels, cost: zero(summary.otherModels.cost) },
    topProject,
    daily: summary.daily.map(row => ({ ...row, cost: zero(row.cost) })),
    peakDay: summary.peakDay === null ? null : { ...summary.peakDay, cost: zero(summary.peakDay.cost) },
  }
}

/** HTTP path serving the host-side plugin update check snapshot. */
export const UPDATE_CHECK_PATH = '/token-usage/update-check'

/** Release channel derived from a package version or npm dist-tag. */
export type ReleaseChannel = 'latest' | 'alpha' | 'next'

/**
 * User-configurable update channel preference stored in plugin settings:
 * - `'auto'` (default): follow the track inferred from the installed version
 * - `'latest'`: stable releases only (never suggests prereleases, never downgrades)
 * - `'alpha'`: include `alpha` previews alongside `latest` (higher semver wins, never downgrades)
 */
export type UpdateChannelPreference = 'auto' | 'latest' | 'alpha'

/**
 * Minimal update-check metadata served by `GET /token-usage/update-check`.
 * Exposes only the version/channel facts needed by the header update badge.
 */
export interface UpdateCheckPayload {
  /** Currently running package.json version. */
  readonly currentVersion: string
  /** Release track inferred from `currentVersion`. */
  readonly currentChannel: ReleaseChannel
  /** Upgrade target version when a strictly newer candidate exists, else `null`. */
  readonly candidateVersion: string | null
  /** Target channel of `candidateVersion` (e.g. `'latest'` when an alpha track graduates), else `null`. */
  readonly targetChannel: ReleaseChannel | null
  /** Epoch milliseconds when this check snapshot was produced. */
  readonly checkedAt: number
}
