/**
 * Pure orthogonal single-session context health diagnostic engine (ADR-0001).
 *
 * Evaluates three independent axes — Prefix Locality, Working-Set Rot (default
 * tau=3 user turns), and Effective Pressure & Compaction Break-Even (N_be) —
 * then applies the four-step ordered aggregation (axis evaluation -> worst-axis
 * -> high-pressure × locality multiplicative upgrade -> materiality gate). Zero
 * I/O and zero side effects, so unit tests and the host projection service
 * share one deterministic implementation.
 *
 * @module token-usage/context-health
 */

import type {
  CompactionRoiRecord,
  ContextCompositionSnapshot,
  ContextHealthConfig,
  ContextHealthRollupSummary,
  ContextHealthTriggerReason,
  HealthLevel,
  ModelSwitchSegment,
  PainlessCompactionWindow,
  SessionContextHealthSnapshot,
  SessionToolAttributionSnapshot,
  StaleToolDragItem,
} from './wire.ts'
import { MAX_PERSISTED_MODEL_TRAIL_SEGMENTS } from './wire.ts'
import { toPersistedToolAttribution } from './tool-attribution.ts'

/** Allowed bounds for the working-set grace window `tau` (user conversation turns). */
export const WORKING_SET_GRACE_MIN = 1
export const WORKING_SET_GRACE_MAX = 10

/** Maximum over-age tool result metadata items returned in the snapshot (UI shows top 3 by default with expand). */
export const MAX_STALE_TOOL_ITEMS = 10

/** Idle gap beyond which a cache miss is treated as natural server TTL expiry rather than prefix instability. */
export const CACHE_IDLE_EXPIRY_MS = 5 * 60 * 1_000

/** Default intra-turn step-age rot clock parameters (shared with active-compaction gating). */
export const DEFAULT_INTRA_TURN_STEP_AGE_TURNS = 10
export const DEFAULT_INTRA_TURN_MIN_ITEM_TOKENS = 500
export const DEFAULT_INTRA_TURN_WARN_RATIO = 0.45
export const DEFAULT_INTRA_TURN_CRITICAL_RATIO = 0.65

/** Fully resolved {@link ContextHealthConfig} with validated dual-clock defaults. */
export interface ResolvedContextHealthConfig extends ContextHealthConfig {
  intraTurnStepAgeTurns: number
  intraTurnMinItemTokens: number
  intraTurnWarnRatio: number
  intraTurnCriticalRatio: number
}

/** Default ADR-0001 thresholds. */
export const DEFAULT_CONTEXT_HEALTH_CONFIG: ResolvedContextHealthConfig = {
  workingSetGraceTurns: 3,
  materialityMinSteadyTurns: 6,
  materialityMaxEffectivePressure: 0.40,
  materialityMinWasteAmount: { cny: 0.05, usd: 0.01 },
  intraTurnStepAgeTurns: DEFAULT_INTRA_TURN_STEP_AGE_TURNS,
  intraTurnMinItemTokens: DEFAULT_INTRA_TURN_MIN_ITEM_TOKENS,
  intraTurnWarnRatio: DEFAULT_INTRA_TURN_WARN_RATIO,
  intraTurnCriticalRatio: DEFAULT_INTRA_TURN_CRITICAL_RATIO,
}

/** Default compaction policy values aligned with `@deepseek-ai/dsh-compaction-basic` (DSH 0.2 / 0.3). */
export const DEFAULT_COMPACTION_THRESHOLD_RATIO = 0.8
export const DEFAULT_COMPACTION_HEADROOM_TOKENS = 65_536
export const DEFAULT_COMPACTION_RETAIN_RATIO = 0.16

/** Default compaction policy values aligned with `@deepseek-ai/dsh-compaction-basic` (DSH 0.4.0+). */
export const DSH_0_4_COMPACTION_THRESHOLD_RATIO = 0.9
export const DSH_0_4_COMPACTION_HEADROOM_TOKENS = 32_768
export const DSH_0_4_COMPACTION_QUOTE_RATIO = 0.16
export const DSH_0_4_COMPACTION_QUOTE_TOKENS = 32_768

/**
 * Feature probe for `@deepseek-ai/dsh-compaction-basic` v0.4.0+ configs.
 * DSH 0.4.0 always materializes `minSummaryTokens`, `retainTail`, `quoteRatio`,
 * and `quoteTokens` on its resolved config (and accepts `retainTail` /
 * `quoteRatio` / `quoteTokens` on `modelPolicies`), whereas DSH 0.2/0.3 never
 * expose any of those keys.
 */
export function isV04CompactionConfig(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null) return false
  const cfg = raw as Record<string, unknown>
  if (
    typeof cfg['minSummaryTokens'] === 'number'
    || typeof cfg['retainTail'] === 'boolean'
    || typeof cfg['quoteTokens'] === 'number'
    || typeof cfg['quoteRatio'] === 'number'
  ) {
    return true
  }
  const policies = cfg['modelPolicies']
  if (Array.isArray(policies)) {
    for (const item of policies) {
      if (typeof item !== 'object' || item === null) continue
      const p = item as Record<string, unknown>
      if (
        typeof p['retainTail'] === 'boolean'
        || typeof p['quoteTokens'] === 'number'
        || typeof p['quoteRatio'] === 'number'
      ) {
        return true
      }
    }
  }
  return false
}

/** Default effective-read cache retention prior when a session has no steady turns yet. */
const DEFAULT_STEADY_RETENTION_PRIOR = 0.85

/** Per-million-token prices already converted into the snapshot's display currency. */
export interface ContextHealthUnitRates {
  inputPerM: number
  outputPerM: number
  cacheReadPerM: number
  cacheWritePerM?: number
}

/** One chronological main-conversation request sample for locality and growth calculation. */
export interface ContextHealthTurnSample {
  /** Unix timestamp (ms) of request settlement; used to exclude natural TTL expirations from cache-miss waste. */
  time?: number
  /** Optional Unix timestamp (ms) when this request started; yields exact idle gap (`startedAt - prev.time`). */
  startedAt?: number
  /** Total prompt tokens of this request (input + cacheRead + cacheWrite). */
  promptTokens: number
  /** Uncached input tokens. */
  inputTokens: number
  /** Cache-read input tokens; undefined when the provider did not report cache reads. */
  cacheReadTokens?: number
  /** Cache-write input tokens; optional. */
  cacheWriteTokens?: number
  /** Provider route key (used for switch detection). */
  provider?: string
  /** Effective model id (used for switch detection). */
  model: string
  /** True when this turn is the first main request after a compaction/end event. */
  afterCompaction?: boolean
  /** Per-turn unit rates in snapshot currency; falls back to `activeRates` when omitted. */
  rates?: ContextHealthUnitRates | null
}

/** One surviving tool result in the active surface after the latest compaction/end. */
export interface ActiveToolResultItem {
  /** Durable tool-call identifier when recorded on the surface event. */
  callId?: string
  /** Durable session event sequence number for client history paging before Trajectory focus. */
  seq?: number
  toolName: string
  /** Raw target descriptor (file path, command, pattern); sanitized & truncated to 180 chars. */
  targetSummary: string
  estimatedTokens: number
  /** Number of main model requests elapsed since this result entered the surface. */
  stayedTurns: number
  /**
   * Number of real user conversation turns (`user/message`) elapsed since this result entered.
   * When present, working-set grace (`tau`) is evaluated in user turns instead of raw model steps.
   */
  stayedUserTurns?: number
  /**
   * Exact number of main model requests that ran after this result left the user-turn grace window.
   * Used for re-read cost accounting when `stayedUserTurns` is supplied.
   */
  overAgeRequests?: number
}

/** One completed compaction event with before/after prompt sizes and read-file sets. */
export interface CompactionEventSample {
  attemptId: string
  beforePromptTokens: number
  afterPromptTokens: number
  subsequentTurns: number
  compactionCallCost: number | null
  cacheReadUnitPricePerM: number | null
  /** Output tokens produced by the summarization call (improves N_be summary estimate). */
  summaryOutputTokens?: number
  /** File paths read by read-only tools in the 10 turns before this compaction. */
  preReadFiles?: readonly string[]
  /** File paths read by read-only tools in the first 3 turns after this compaction. */
  postReadFiles?: readonly string[]
}

/** Complete input for {@link computeSessionContextHealth}. */
export interface ComputeSessionContextHealthInput {
  sessionId: string
  computedAt: number
  lastSeq: number
  isStreamingStale: boolean
  currency: 'CNY' | 'USD' | null
  pricingReliable: boolean
  /** Total session billed cost in snapshot currency; null when unpriced. */
  sessionTotalCost: number | null
  /** Cost attributed to failed/retried attempts in snapshot currency; null when unpriced. */
  failedRetryCost: number | null
  /** Current active model's unit rates in snapshot currency; null when unpriced. */
  activeRates: ContextHealthUnitRates | null
  composition: ContextCompositionSnapshot
  /** Effective `retainRatio` from dsh-compaction-basic (default 0.16). */
  compactionRetainRatio?: number
  /** Explicit absolute `retainTokens` from dsh-compaction-basic (overrides `compactionRetainRatio` when present). */
  compactionRetainTokens?: number
  mainTurns: readonly ContextHealthTurnSample[]
  activeToolItems: readonly ActiveToolResultItem[]
  compactions: readonly CompactionEventSample[]
  config?: Partial<ContextHealthConfig>
  /** Optional sanitized tool & MCP consumption attribution computed alongside surface extraction. */
  toolAttribution?: SessionToolAttributionSnapshot
  /**
   * Optional per-route cache expiry threshold resolver (`(provider, model) -> missFromMs`).
   * Returning `undefined` or a non-positive value falls back to {@link CACHE_IDLE_EXPIRY_MS} (5 minutes).
   */
  resolveCacheIdleExpiryMs?: (provider: string | undefined, model: string) => number | undefined
  /** True when a completed compaction occurred after the latest main turn (prefix was already compacted). */
  lastEventWasCompaction?: boolean
}

const LEVEL_RANK: Record<HealthLevel, number> = {
  ok: 0,
  warn: 1,
  critical: 2,
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/**
 * Resolve partial user config into a validated {@link ContextHealthConfig},
 * clamping `workingSetGraceTurns` to `[1, 10]`.
 * @param partial - optional overrides from plugin config.
 * @returns normalized thresholds.
 */
export function resolveContextHealthConfig(partial?: Partial<ContextHealthConfig>): ResolvedContextHealthConfig {
  const rawGrace = partial?.workingSetGraceTurns
  const workingSetGraceTurns = typeof rawGrace === 'number' && Number.isFinite(rawGrace)
    ? clamp(Math.round(rawGrace), WORKING_SET_GRACE_MIN, WORKING_SET_GRACE_MAX)
    : DEFAULT_CONTEXT_HEALTH_CONFIG.workingSetGraceTurns
  const rawMinSteady = partial?.materialityMinSteadyTurns
  const materialityMinSteadyTurns = typeof rawMinSteady === 'number' && Number.isFinite(rawMinSteady) && rawMinSteady >= 0
    ? Math.round(rawMinSteady)
    : DEFAULT_CONTEXT_HEALTH_CONFIG.materialityMinSteadyTurns
  const rawMaxPressure = partial?.materialityMaxEffectivePressure
  const materialityMaxEffectivePressure = typeof rawMaxPressure === 'number' && Number.isFinite(rawMaxPressure) && rawMaxPressure > 0 && rawMaxPressure <= 1
    ? rawMaxPressure
    : DEFAULT_CONTEXT_HEALTH_CONFIG.materialityMaxEffectivePressure
  const rawCny = partial?.materialityMinWasteAmount?.cny
  const rawUsd = partial?.materialityMinWasteAmount?.usd
  const rawStepAge = partial?.intraTurnStepAgeTurns
  const intraTurnStepAgeTurns = typeof rawStepAge === 'number' && Number.isFinite(rawStepAge) && Math.round(rawStepAge) >= 2
    ? Math.round(rawStepAge)
    : DEFAULT_INTRA_TURN_STEP_AGE_TURNS
  const rawMinItem = partial?.intraTurnMinItemTokens
  const intraTurnMinItemTokens = typeof rawMinItem === 'number' && Number.isFinite(rawMinItem) && rawMinItem >= 0
    ? Math.round(rawMinItem)
    : DEFAULT_INTRA_TURN_MIN_ITEM_TOKENS
  const rawWarnRatio = partial?.intraTurnWarnRatio
  const intraTurnWarnRatio = typeof rawWarnRatio === 'number' && Number.isFinite(rawWarnRatio) && rawWarnRatio >= 0.05 && rawWarnRatio <= 0.95
    ? rawWarnRatio
    : DEFAULT_INTRA_TURN_WARN_RATIO
  const rawCritRatio = partial?.intraTurnCriticalRatio
  const intraTurnCriticalRatio = Math.max(
    intraTurnWarnRatio,
    typeof rawCritRatio === 'number' && Number.isFinite(rawCritRatio) && rawCritRatio >= 0.10 && rawCritRatio <= 1
      ? rawCritRatio
      : DEFAULT_INTRA_TURN_CRITICAL_RATIO,
  )
  return {
    workingSetGraceTurns,
    materialityMinSteadyTurns,
    materialityMaxEffectivePressure,
    materialityMinWasteAmount: {
      cny: isFiniteNonNegative(rawCny) ? rawCny : DEFAULT_CONTEXT_HEALTH_CONFIG.materialityMinWasteAmount.cny,
      usd: isFiniteNonNegative(rawUsd) ? rawUsd : DEFAULT_CONTEXT_HEALTH_CONFIG.materialityMinWasteAmount.usd,
    },
    intraTurnStepAgeTurns,
    intraTurnMinItemTokens,
    intraTurnWarnRatio,
    intraTurnCriticalRatio,
  }
}

/** Detailed step-by-step breakdown of how `compactionTriggerTokens` is derived. */
export interface CompactionTriggerBreakdown {
  /** Sanitized model context window W (>= 1). */
  windowTokens: number
  /** Sanitized threshold ratio in (0, 1]. */
  thresholdRatio: number
  /** Sanitized output completion reserve (maxTokens >= 0). */
  outputReserveTokens: number
  /** Whether `outputReserveTokens` is subtracted in `remainingBudget` (false on DSH 0.4+). */
  deductOutputReserve: boolean
  /** Sanitized automatic compaction headroom (headroomTokens >= 0). */
  headroomTokens: number
  /** Candidate 1: floor(W * thresholdRatio). */
  ratioLimit: number
  /** Candidate 2: W - (deductOutputReserve ? outputReserveTokens : 0) - headroomTokens (may be <= 0 on tiny windows). */
  remainingBudget: number
  /** Minimum budget floor (floor(W * 0.15)) below which fixed reserve deduction is ignored. */
  minSaneBudget: number
  /** True when `remainingBudget < minSaneBudget` and the safeguard fell back to `ratioLimit`. */
  usedSmallWindowSafeguard: boolean
  /** Which candidate determined the final trigger line. */
  winningBranch: 'ratio' | 'budget' | 'equal' | 'safeguard'
  /** Final positive integer trigger threshold in tokens. */
  effectiveTriggerTokens: number
}

/**
 * Compute and explain the effective compaction trigger limit `T_trigger` aligned
 * with `@deepseek-ai/dsh-compaction-basic`:
 * - DSH 0.2/0.3 (`deductOutputReserve !== false`): `max(1, floor(min(W * thresholdRatio, W - outputReserveTokens - headroomTokens)))`
 * - DSH 0.4.0+ (`deductOutputReserve === false`): `max(1, floor(min(W * thresholdRatio, W - headroomTokens)))`
 * with the small-window safeguard when `remainingBudget < floor(W * 0.15)`.
 * @param params - window, reserve, and compaction policy parameters.
 * @returns full arithmetic breakdown and winning branch.
 */
export function explainCompactionTriggerTokens(params: {
  contextWindow: number
  thresholdRatio?: number | undefined
  headroomTokens?: number | undefined
  outputReserveTokens?: number | undefined
  deductOutputReserve?: boolean | undefined
}): CompactionTriggerBreakdown {
  const safeWindow = Number.isFinite(params.contextWindow) && params.contextWindow > 0 ? params.contextWindow : 1
  const windowTokens = Math.max(1, Math.floor(safeWindow))
  const deductOutputReserve = params.deductOutputReserve !== false
  const rawRatio = params.thresholdRatio
  const thresholdRatio = typeof rawRatio === 'number' && Number.isFinite(rawRatio) && rawRatio > 0
    ? Math.min(1, rawRatio)
    : (deductOutputReserve ? DEFAULT_COMPACTION_THRESHOLD_RATIO : DSH_0_4_COMPACTION_THRESHOLD_RATIO)
  const rawHeadroom = params.headroomTokens
  const headroomTokens = typeof rawHeadroom === 'number' && Number.isFinite(rawHeadroom) && rawHeadroom >= 0
    ? Math.floor(rawHeadroom)
    : (deductOutputReserve ? DEFAULT_COMPACTION_HEADROOM_TOKENS : DSH_0_4_COMPACTION_HEADROOM_TOKENS)
  const rawOutputReserve = params.outputReserveTokens
  const outputReserveTokens = typeof rawOutputReserve === 'number' && Number.isFinite(rawOutputReserve) && rawOutputReserve >= 0
    ? Math.floor(rawOutputReserve)
    : 0
  const effectiveOutputReserve = deductOutputReserve ? outputReserveTokens : 0
  const ratioLimit = Math.floor(windowTokens * thresholdRatio)
  const remainingBudget = windowTokens - effectiveOutputReserve - headroomTokens
  // When reserves exhaust or leave less than 15% of the window
  // (e.g. a 128K window with maxTokens=65536 + default headroom=65536 = -3072),
  // compaction-basic treats the fixed headroom as inapplicable rather than
  // collapsing the trigger line to 1 token. Fall back to the window ratio limit.
  const minSaneBudget = Math.floor(windowTokens * 0.15)
  const usedSmallWindowSafeguard = remainingBudget < minSaneBudget
  const effectiveTrigger = usedSmallWindowSafeguard
    ? ratioLimit
    : Math.min(ratioLimit, remainingBudget)
  const winningBranch: CompactionTriggerBreakdown['winningBranch'] = usedSmallWindowSafeguard
    ? 'safeguard'
    : ratioLimit < remainingBudget
      ? 'ratio'
      : remainingBudget < ratioLimit
        ? 'budget'
        : 'equal'
  return {
    windowTokens,
    thresholdRatio,
    outputReserveTokens,
    deductOutputReserve,
    headroomTokens,
    ratioLimit,
    remainingBudget,
    minSaneBudget,
    usedSmallWindowSafeguard,
    winningBranch,
    effectiveTriggerTokens: Math.max(1, effectiveTrigger),
  }
}

/**
 * Compute the effective compaction trigger limit `T_trigger` aligned with
 * `@deepseek-ai/dsh-compaction-basic`.
 * @param params - window, reserve, and compaction policy parameters.
 * @returns positive integer trigger threshold in tokens.
 */
export function computeCompactionTriggerTokens(params: {
  contextWindow: number
  thresholdRatio?: number | undefined
  headroomTokens?: number | undefined
  outputReserveTokens?: number | undefined
  deductOutputReserve?: boolean | undefined
}): number {
  return explainCompactionTriggerTokens(params).effectiveTriggerTokens
}

/**
 * Normalize a file path for working-set page-fault intersection: unify
 * separators, collapse duplicate slashes, strip leading `./` and whitespace.
 * @param raw - raw path argument extracted from a read-only tool call.
 * @returns normalized path, or `''` when unusable.
 */
export function normalizeAuditFilePath(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '')
  return trimmed
}

/**
 * Sanitize and truncate a tool target summary to at most `maxLen` characters
 * on one line, guaranteeing no tool body or multiline source leaks out.
 * @param raw - target descriptor such as a path or command string.
 * @param maxLen - maximum length (default 180).
 * @returns clean single-line summary.
 */
export function truncateTargetSummary(raw: string, maxLen = 180): string {
  const compact = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  if (compact.length <= maxLen) return compact
  if (maxLen <= 1) return compact.slice(0, maxLen)
  return `${compact.slice(0, maxLen - 1)}…`
}

function sanitizeModelTrail(
  segments: readonly ModelSwitchSegment[] | undefined,
): ModelSwitchSegment[] | undefined {
  if (segments === undefined || segments.length === 0) return undefined
  const clean: ModelSwitchSegment[] = []
  for (const seg of segments) {
    if (typeof seg.model !== 'string' || seg.model === '') continue
    const turns = isFiniteNonNegative(seg.turns) ? Math.max(1, Math.floor(seg.turns)) : 1
    clean.push({
      model: seg.model,
      ...(typeof seg.provider === 'string' && seg.provider !== '' ? { provider: seg.provider } : {}),
      turns,
    })
  }
  if (clean.length === 0) return undefined
  if (clean.length <= MAX_PERSISTED_MODEL_TRAIL_SEGMENTS) return clean
  // Keep initial segment + most recent N-1 segments so origin and recent hops survive.
  return [clean[0]!, ...clean.slice(-(MAX_PERSISTED_MODEL_TRAIL_SEGMENTS - 1))]
}

/** Extract lightweight rollup scalars, physically excluding tool text and file lists. */
export function sanitizeContextHealthRollup(
  snapshot: Pick<
    SessionContextHealthSnapshot,
    'composition' | 'avoidableWaste' | 'axes' | 'level'
  > & Partial<Pick<
    SessionContextHealthSnapshot,
    'computedAt' | 'triggerReason' | 'currency' | 'pricingReliable' | 'toolAttribution'
  >>,
  previousPeakTokens = 0,
  extra?: {
    modelSwitchCount?: number | undefined
    modelTrail?: readonly ModelSwitchSegment[] | undefined
  },
): ContextHealthRollupSummary {
  const activeTokens = isFiniteNonNegative(snapshot.composition.activeTokens)
    ? Math.round(snapshot.composition.activeTokens)
    : 0
  const contextWindow = isFiniteNonNegative(snapshot.composition.contextWindow)
    ? Math.round(snapshot.composition.contextWindow)
    : 0
  const peakContextTokens = Math.max(
    isFiniteNonNegative(previousPeakTokens) ? Math.round(previousPeakTokens) : 0,
    activeTokens,
  )
  const avoidableWaste = isFiniteNonNegative(snapshot.avoidableWaste.total) ? snapshot.avoidableWaste.total : null
  const cacheWasteCost = isFiniteNonNegative(snapshot.avoidableWaste.cacheWasteCost)
    ? snapshot.avoidableWaste.cacheWasteCost
    : null
  const failedRetryCost = isFiniteNonNegative(snapshot.avoidableWaste.failedRetryCost)
    ? snapshot.avoidableWaste.failedRetryCost
    : null
  const prefixRetention = typeof snapshot.axes.locality.recentAvgPrefixRetention === 'number'
    && Number.isFinite(snapshot.axes.locality.recentAvgPrefixRetention)
    ? clamp(snapshot.axes.locality.recentAvgPrefixRetention, 0, 1)
    : null
  const staleDragCost = isFiniteNonNegative(snapshot.axes.rot.staleDragCost) ? snapshot.axes.rot.staleDragCost : null
  const oldToolRatio = typeof snapshot.axes.rot.rotRatio === 'number'
    && Number.isFinite(snapshot.axes.rot.rotRatio)
    ? clamp(snapshot.axes.rot.rotRatio, 0, 1)
    : 0
  const effectivePressure = isFiniteNonNegative(snapshot.axes.pressure.effectivePressure)
    ? snapshot.axes.pressure.effectivePressure
    : 0
  const latestCompactionPageFaults = isFiniteNonNegative(snapshot.axes.pressure.latestCompactionPageFaults)
    ? Math.floor(snapshot.axes.pressure.latestCompactionPageFaults)
    : 0
  const pricingReliable = typeof snapshot.pricingReliable === 'boolean'
    ? snapshot.pricingReliable
    : avoidableWaste !== null
  const currency = pricingReliable && (snapshot.currency === 'CNY' || snapshot.currency === 'USD')
    ? snapshot.currency
    : null
  const scannedAt = typeof snapshot.computedAt === 'number' && Number.isFinite(snapshot.computedAt) && snapshot.computedAt > 0
    ? Math.round(snapshot.computedAt)
    : undefined
  const modelSwitchCount = extra?.modelSwitchCount !== undefined && isFiniteNonNegative(extra.modelSwitchCount)
    ? Math.floor(extra.modelSwitchCount)
    : undefined
  const modelTrail = sanitizeModelTrail(extra?.modelTrail)
  const toolAttribution = toPersistedToolAttribution(snapshot.toolAttribution)
  return {
    version: 1,
    ...(scannedAt !== undefined ? { scannedAt } : {}),
    peakContextTokens,
    avoidableWaste,
    prefixRetention,
    staleDragCost,
    effectivePressure,
    healthLevel: snapshot.level,
    ...(snapshot.triggerReason !== undefined ? { triggerReason: snapshot.triggerReason } : {}),
    currency,
    pricingReliable,
    cacheWasteCost,
    failedRetryCost,
    contextWindow,
    activeContextTokens: activeTokens,
    oldToolRatio,
    latestCompactionPageFaults,
    ...(modelSwitchCount !== undefined && modelSwitchCount > 0 ? { modelSwitchCount } : {}),
    ...(modelTrail !== undefined ? { modelTrail } : {}),
    ...(toolAttribution !== undefined ? { toolAttribution } : {}),
  }
}

/** Compute deduplicated working-set page-fault intersection preserving post-read order. */
function computePageFaults(
  preReadFiles: readonly string[] | undefined,
  postReadFiles: readonly string[] | undefined,
): string[] {
  if (preReadFiles === undefined || postReadFiles === undefined) return []
  const preSet = new Set<string>()
  for (const file of preReadFiles) {
    const normalized = normalizeAuditFilePath(file)
    if (normalized !== '') preSet.add(normalized)
  }
  if (preSet.size === 0) return []
  const faults: string[] = []
  const seen = new Set<string>()
  for (const file of postReadFiles) {
    const normalized = normalizeAuditFilePath(file)
    if (normalized === '' || seen.has(normalized) || !preSet.has(normalized)) continue
    seen.add(normalized)
    faults.push(normalized)
  }
  return faults
}

/** Estimate average per-turn prompt growth after the latest compaction (last <= 5 deltas). */
function estimateRecentTurnGrowth(turns: readonly ContextHealthTurnSample[]): number | null {
  if (turns.length < 2) return null
  let startIndex = 0
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (turns[i]?.afterCompaction === true) {
      startIndex = i
      break
    }
  }
  const deltas: number[] = []
  for (let i = Math.max(1, startIndex + 1); i < turns.length; i += 1) {
    const prev = turns[i - 1]!
    const curr = turns[i]!
    if (curr.afterCompaction === true) continue
    deltas.push(curr.promptTokens - prev.promptTokens)
  }
  if (deltas.length === 0) return null
  const recent = deltas.slice(-5)
  const avg = recent.reduce((sum, delta) => sum + delta, 0) / recent.length
  return avg > 0 ? avg : null
}

/**
 * Evaluate the three orthogonal context health axes and synthesize the final
 * single-session diagnostic snapshot per ADR-0001.
 * @param input - session turns, active surface composition, tool items, compactions, and rates.
 * @returns deterministic {@link SessionContextHealthSnapshot}.
 */
export function computeSessionContextHealth(
  input: ComputeSessionContextHealthInput,
): SessionContextHealthSnapshot {
  const cfg = resolveContextHealthConfig(input.config)
  const pricingReliable = input.pricingReliable && input.currency !== null
  const currency = pricingReliable ? input.currency : null
  const sessionTotalCost = pricingReliable && isFiniteNonNegative(input.sessionTotalCost)
    ? input.sessionTotalCost
    : null
  const activeRates = pricingReliable ? input.activeRates : null

  // ---- Axis 1: Prefix Locality (steady turns only) ----
  const resolveIdleExpiryForRoute = (
    provider: string | undefined,
    model: string,
  ): { ms: number; source: 'fitted' | 'default-5m' } => {
    const fitted = input.resolveCacheIdleExpiryMs?.(provider, model)
    if (typeof fitted === 'number' && Number.isFinite(fitted) && fitted > 0) {
      return { ms: Math.round(fitted), source: 'fitted' }
    }
    return { ms: CACHE_IDLE_EXPIRY_MS, source: 'default-5m' }
  }

  const steadyRetentions: number[] = []
  let cacheWasteAcc = 0
  let cacheWastePriced = pricingReliable

  for (let i = 1; i < input.mainTurns.length; i += 1) {
    const prev = input.mainTurns[i - 1]!
    const curr = input.mainTurns[i]!
    // Exclude natural cold-start turns: post-compaction first turn, provider/model switch,
    // or idle gap exceeding the route's fitted cache expiry threshold (fallback 5 min).
    if (curr.afterCompaction === true) continue
    if (curr.model !== prev.model) continue
    if ((curr.provider ?? '') !== (prev.provider ?? '')) continue
    if (
      typeof prev.time === 'number' && Number.isFinite(prev.time)
      && typeof curr.time === 'number' && Number.isFinite(curr.time)
    ) {
      const idleGapMs = typeof curr.startedAt === 'number' && Number.isFinite(curr.startedAt)
        ? Math.max(0, curr.startedAt - prev.time)
        : curr.time - prev.time
      const { ms: expiryMs } = resolveIdleExpiryForRoute(curr.provider, curr.model)
      if (idleGapMs > expiryMs) continue
    }
    if (!isFiniteNonNegative(prev.promptTokens) || prev.promptTokens <= 0) continue
    if (!isFiniteNonNegative(curr.cacheReadTokens)) continue

    const retention = clamp(curr.cacheReadTokens / prev.promptTokens, 0, 1)
    steadyRetentions.push(retention)

    if (cacheWastePriced) {
      const rates = curr.rates ?? activeRates
      if (rates !== null) {
        const missTokens = Math.max(0, prev.promptTokens - curr.cacheReadTokens)
        const cacheWriteTokens = isFiniteNonNegative(curr.cacheWriteTokens) ? curr.cacheWriteTokens : 0
        const writeMissTokens = rates.cacheWritePerM !== undefined
          ? Math.min(missTokens, cacheWriteTokens)
          : 0
        const inputMissTokens = missTokens - writeMissTokens
        const writeSpread = rates.cacheWritePerM !== undefined
          ? Math.max(0, rates.cacheWritePerM - rates.cacheReadPerM)
          : 0
        const inputSpread = Math.max(0, rates.inputPerM - rates.cacheReadPerM)
        cacheWasteAcc += (writeMissTokens * writeSpread + inputMissTokens * inputSpread) / 1_000_000
      } else {
        cacheWastePriced = false
      }
    }
  }

  const steadyTurnCount = steadyRetentions.length
  const recentWindow = steadyRetentions.slice(-5)
  const recentAvgPrefixRetention = recentWindow.length > 0
    ? recentWindow.reduce((sum, value) => sum + value, 0) / recentWindow.length
    : null
  const cacheWasteCost = pricingReliable && cacheWastePriced ? cacheWasteAcc : null

  let localityLevel: HealthLevel = 'ok'
  const cacheWasteShare = cacheWasteCost !== null && sessionTotalCost !== null && sessionTotalCost > 0
    ? cacheWasteCost / sessionTotalCost
    : null
  if (
    (recentAvgPrefixRetention !== null && recentAvgPrefixRetention < 0.50)
    || (cacheWasteShare !== null && cacheWasteShare >= 0.25)
  ) {
    localityLevel = 'critical'
  } else if (recentAvgPrefixRetention !== null && recentAvgPrefixRetention < 0.75) {
    localityLevel = 'warn'
  }

  // ---- Axis 2: Dual-Clock Working-Set Rot (user-turn tau + intra-turn step-age) ----
  const tau = cfg.workingSetGraceTurns
  const intraTurnStepAgeTurns = cfg.intraTurnStepAgeTurns
  const steadyRetentionH = recentAvgPrefixRetention ?? DEFAULT_STEADY_RETENTION_PRIOR
  const effectiveReadPerM = activeRates !== null
    ? steadyRetentionH * activeRates.cacheReadPerM + (1 - steadyRetentionH) * activeRates.inputPerM
    : null
  // Price over-age working-set retention at the baseline cache-read rate so
  // `staleDragCost` stays strictly orthogonal to `cacheWasteCost` (which
  // already accounts for any uncached miss spread) when summed into `avoidableWaste.total`.
  const staleHoldingReadPerM = activeRates !== null ? activeRates.cacheReadPerM : null

  const activeTokens = isFiniteNonNegative(input.composition.activeTokens)
    ? Math.round(input.composition.activeTokens)
    : 0

  const sortStaleCandidates = (items: StaleToolDragItem[]): void => {
    items.sort((left, right) => {
      if (left.dragCost !== null && right.dragCost !== null && right.dragCost !== left.dragCost) {
        return right.dragCost - left.dragCost
      }
      const rightSpaceTime = right.estimatedTokens * right.overAgeTurns
      const leftSpaceTime = left.estimatedTokens * left.overAgeTurns
      if (rightSpaceTime !== leftSpaceTime) return rightSpaceTime - leftSpaceTime
      return right.estimatedTokens - left.estimatedTokens
    })
  }

  let userStaleTokens = 0
  let userStaleDragAcc = 0
  const userStaleCandidates: StaleToolDragItem[] = []

  let intraStaleTokens = 0
  let intraStaleDragAcc = 0
  const intraStaleCandidates: StaleToolDragItem[] = []

  for (const item of input.activeToolItems) {
    const estimatedTokens = isFiniteNonNegative(item.estimatedTokens) ? Math.round(item.estimatedTokens) : 0
    const stayedTurns = isFiniteNonNegative(item.stayedTurns) ? Math.floor(item.stayedTurns) : 0
    const baseMeta = {
      ...(item.callId !== undefined && item.callId !== '' ? { callId: item.callId } : {}),
      ...(typeof item.seq === 'number' && Number.isFinite(item.seq) && item.seq >= 0 ? { seq: Math.floor(item.seq) } : {}),
      toolName: item.toolName,
      targetSummary: truncateTargetSummary(item.targetSummary, 180),
      estimatedTokens,
      stayedTurns,
    }

    // Clock 1: cross-user-turn rot (or raw model-turn fallback when `stayedUserTurns` is omitted).
    let userOverAgeTurns: number
    if (isFiniteNonNegative(item.stayedUserTurns)) {
      const stayedUserTurns = Math.floor(item.stayedUserTurns)
      if (stayedUserTurns > tau) {
        userOverAgeTurns = isFiniteNonNegative(item.overAgeRequests)
          ? Math.floor(item.overAgeRequests)
          : Math.max(1, stayedTurns)
      } else {
        userOverAgeTurns = 0
      }
    } else {
      userOverAgeTurns = Math.max(0, stayedTurns - tau)
    }
    if (userOverAgeTurns > 0) {
      userStaleTokens += estimatedTokens
      const dragCost = staleHoldingReadPerM !== null
        ? (estimatedTokens * userOverAgeTurns * staleHoldingReadPerM) / 1_000_000
        : null
      if (dragCost !== null) userStaleDragAcc += dragCost
      userStaleCandidates.push({ ...baseMeta, overAgeTurns: userOverAgeTurns, dragCost })
    }

    // Clock 2: intra-turn step-age rot for long autonomous single-turn tool loops.
    if (stayedTurns >= intraTurnStepAgeTurns && estimatedTokens >= cfg.intraTurnMinItemTokens) {
      const intraOverAgeTurns = Math.max(1, stayedTurns - intraTurnStepAgeTurns + 1)
      intraStaleTokens += estimatedTokens
      const dragCost = staleHoldingReadPerM !== null
        ? (estimatedTokens * intraOverAgeTurns * staleHoldingReadPerM) / 1_000_000
        : null
      if (dragCost !== null) intraStaleDragAcc += dragCost
      intraStaleCandidates.push({ ...baseMeta, overAgeTurns: intraOverAgeTurns, dragCost })
    }
  }

  const userRotRatio = activeTokens > 0 ? clamp(userStaleTokens / activeTokens, 0, 1) : 0
  const userStaleDragCost = pricingReliable && staleHoldingReadPerM !== null ? userStaleDragAcc : null
  const userStaleTaxRatio = userStaleDragCost !== null && sessionTotalCost !== null && sessionTotalCost > 0
    ? userStaleDragCost / sessionTotalCost
    : null
  let userRotLevel: HealthLevel = 'ok'
  if ((userStaleTaxRatio !== null && userStaleTaxRatio >= 0.30) || userRotRatio >= 0.65) {
    userRotLevel = 'critical'
  } else if ((userStaleTaxRatio !== null && userStaleTaxRatio >= 0.15) || userRotRatio >= 0.45) {
    userRotLevel = 'warn'
  }

  const intraRotRatio = activeTokens > 0 ? clamp(intraStaleTokens / activeTokens, 0, 1) : 0
  const intraStaleDragCost = pricingReliable && staleHoldingReadPerM !== null ? intraStaleDragAcc : null
  const intraStaleTaxRatio = intraStaleDragCost !== null && sessionTotalCost !== null && sessionTotalCost > 0
    ? intraStaleDragCost / sessionTotalCost
    : null
  const intraRotLevel: HealthLevel = intraRotRatio >= cfg.intraTurnCriticalRatio
    ? 'critical'
    : intraRotRatio >= cfg.intraTurnWarnRatio
      ? 'warn'
      : 'ok'

  const useIntraTurnClock = LEVEL_RANK[intraRotLevel] > LEVEL_RANK[userRotLevel]
  const rotBasis: 'user-turn' | 'intra-turn' = useIntraTurnClock ? 'intra-turn' : 'user-turn'
  const rotLevel: HealthLevel = useIntraTurnClock ? intraRotLevel : userRotLevel
  const staleTokens = useIntraTurnClock ? intraStaleTokens : userStaleTokens
  const rotRatio = useIntraTurnClock ? intraRotRatio : userRotRatio
  const staleDragCost = useIntraTurnClock ? intraStaleDragCost : userStaleDragCost
  const staleTaxRatio = useIntraTurnClock ? intraStaleTaxRatio : userStaleTaxRatio
  const activeStaleCandidates = useIntraTurnClock ? intraStaleCandidates : userStaleCandidates
  sortStaleCandidates(activeStaleCandidates)
  const staleCount = activeStaleCandidates.length
  const topStaleItems = activeStaleCandidates.slice(0, MAX_STALE_TOOL_ITEMS)

  // ---- Axis 3: Effective Pressure, Compaction ROI, Page Faults & Break-Even (N_be) ----
  const triggerTokens = Math.max(1, Math.round(input.composition.compactionTriggerTokens))
  const effectivePressure = activeTokens / triggerTokens
  const tokensToTrigger = Math.max(0, triggerTokens - activeTokens)
  const avgTurnGrowth = estimateRecentTurnGrowth(input.mainTurns)
  const estimatedTurnsToTrigger = avgTurnGrowth !== null && tokensToTrigger > 0
    ? Math.ceil(tokensToTrigger / avgTurnGrowth)
    : avgTurnGrowth !== null && tokensToTrigger === 0
      ? 0
      : null

  const compactionRois: CompactionRoiRecord[] = input.compactions.map((sample) => {
    const before = isFiniteNonNegative(sample.beforePromptTokens) ? Math.round(sample.beforePromptTokens) : 0
    const after = isFiniteNonNegative(sample.afterPromptTokens) ? Math.round(sample.afterPromptTokens) : 0
    const droppedTokens = Math.max(0, before - after)
    const subsequentTurns = isFiniteNonNegative(sample.subsequentTurns) ? Math.floor(sample.subsequentTurns) : 0
    const cacheReadUnitPricePerM = pricingReliable && isFiniteNonNegative(sample.cacheReadUnitPricePerM)
      ? sample.cacheReadUnitPricePerM
      : null
    const compactionCallCost = pricingReliable && isFiniteNonNegative(sample.compactionCallCost)
      ? sample.compactionCallCost
      : null
    const netSavings = cacheReadUnitPricePerM !== null && compactionCallCost !== null
      ? (droppedTokens * subsequentTurns * cacheReadUnitPricePerM) / 1_000_000 - compactionCallCost
      : null
    const workingSetPageFaultFiles = computePageFaults(sample.preReadFiles, sample.postReadFiles)
    return {
      attemptId: sample.attemptId,
      beforePromptTokens: before,
      afterPromptTokens: after,
      droppedTokens,
      subsequentTurns,
      compactionCallCost,
      netSavings,
      workingSetPageFaultFiles,
      cacheReadUnitPricePerM,
    }
  })

  const latestCompactionPageFaults = compactionRois.length > 0
    ? compactionRois[compactionRois.length - 1]!.workingSetPageFaultFiles.length
    : 0

  let pressureLevel: HealthLevel = 'ok'
  if (effectivePressure >= 0.90) {
    pressureLevel = 'critical'
  } else if (effectivePressure >= 0.75 || latestCompactionPageFaults >= 2) {
    pressureLevel = 'warn'
  }

  // Compaction Break-Even N_be (CapEx vs. OpEx)
  const historicalRatios = input.compactions
    .filter(c => c.beforePromptTokens > 0 && c.afterPromptTokens > 0 && c.afterPromptTokens < c.beforePromptTokens)
    .map(c => clamp(c.afterPromptTokens / c.beforePromptTokens, 0.05, 0.95))
  const retainRatioSource: 'session-history' | 'default-basic' = historicalRatios.length > 0
    ? 'session-history'
    : 'default-basic'
  const retainRatio = input.compactionRetainRatio ?? DEFAULT_COMPACTION_RETAIN_RATIO
  const buckets = input.composition.buckets
  const collapsibleTokens = buckets.conversationAndInjectedTokens
    + buckets.activeReasoningTokens
    + buckets.toolCallsAndResultsTokens
  const historySummaryOuts = input.compactions
    .map(c => c.summaryOutputTokens)
    .filter((v): v is number => isFiniteNonNegative(v) && v > 0)
  const estimatedSummaryOut = historySummaryOuts.length > 0
    ? Math.round(historySummaryOuts.reduce((s, v) => s + v, 0) / historySummaryOuts.length)
    : clamp(Math.round(activeTokens * 0.015), 3_000, 4_096)
  // Physical floor: compaction can never shrink fixed system/tool definitions or erase the summary itself.
  const minPostTokens = Math.round(
    buckets.systemAndToolsDefTokens + Math.min(collapsibleTokens, estimatedSummaryOut),
  )
  const retainTokens = isFiniteNonNegative(input.compactionRetainTokens) ? input.compactionRetainTokens : undefined
  const rawEstimatedPost = retainRatioSource === 'session-history'
    ? Math.round(activeTokens * (historicalRatios.reduce((s, r) => s + r, 0) / historicalRatios.length))
    : retainTokens !== undefined
      ? Math.round(buckets.systemAndToolsDefTokens + Math.min(collapsibleTokens, retainTokens))
      : Math.round(buckets.systemAndToolsDefTokens + retainRatio * collapsibleTokens)
  const estimatedPostTokens = Math.max(rawEstimatedPost, minPostTokens)

  const lastMainTurn = input.mainTurns.length > 0
    ? input.mainTurns[input.mainTurns.length - 1]
    : undefined
  const activeRouteExpiry = lastMainTurn !== undefined
    ? resolveIdleExpiryForRoute(lastMainTurn.provider, lastMainTurn.model)
    : undefined

  // Zero-loss compaction window: active ONLY when the current route has a real
  // fitted `missFromMs` (never on the 5-minute default fallback), the session is
  // idle (not streaming and not just compacted), context can actually shrink,
  // and idle silence has reached or passed `missFromMs` (marginal cache penalty ~ 0).
  const painlessCompactionWindow: PainlessCompactionWindow | undefined = (() => {
    if (activeRouteExpiry === undefined || activeRouteExpiry.source !== 'fitted') return undefined
    if (input.isStreamingStale || input.lastEventWasCompaction === true) return undefined
    if (activeTokens <= 0 || estimatedPostTokens >= activeTokens) return undefined
    const endedAt = lastMainTurn?.time
    if (typeof endedAt !== 'number' || !Number.isFinite(endedAt)) return undefined
    const idleMs = Math.max(0, Math.round(input.computedAt - endedAt))
    if (idleMs < activeRouteExpiry.ms) return undefined
    return {
      active: true,
      missFromMs: activeRouteExpiry.ms,
      idleMs,
      lastTurnEndedAt: endedAt,
    }
  })()

  let breakEvenTurns: number | null = null
  let breakEvenBreakdown: SessionContextHealthSnapshot['economics']['breakEvenBreakdown'] = null
  if (activeTokens > 0 && estimatedPostTokens < activeTokens) {
    if (activeRates !== null) {
      const cacheWritePerM = activeRates.cacheWritePerM ?? activeRates.inputPerM
      const cachePenaltyWaived = painlessCompactionWindow?.active === true
      const cacheRebuildPenalty = cachePenaltyWaived
        ? 0
        : estimatedPostTokens * Math.max(0, cacheWritePerM - activeRates.cacheReadPerM)
      const estimatedCapex = (
        activeTokens * activeRates.cacheReadPerM
        + estimatedSummaryOut * activeRates.outputPerM
        + cacheRebuildPenalty
      ) / 1_000_000
      const estimatedSavingPerTurn = ((activeTokens - estimatedPostTokens) * activeRates.cacheReadPerM) / 1_000_000
      breakEvenTurns = estimatedSavingPerTurn > 0 ? Math.ceil(estimatedCapex / estimatedSavingPerTurn) : null
      breakEvenBreakdown = {
        estimatedPostTokens,
        estimatedCapex,
        estimatedSavingPerTurn,
        retainRatioSource,
        ...(cachePenaltyWaived ? { cachePenaltyWaived: true } : {}),
      }
    } else {
      breakEvenBreakdown = {
        estimatedPostTokens,
        estimatedCapex: null,
        estimatedSavingPerTurn: null,
        retainRatioSource,
        ...(painlessCompactionWindow?.active === true ? { cachePenaltyWaived: true } : {}),
      }
    }
  }

  const turnFloorCost = effectiveReadPerM !== null && activeTokens > 0
    ? (activeTokens * effectiveReadPerM) / 1_000_000
    : pricingReliable && effectiveReadPerM !== null
      ? 0
      : null

  // ---- Avoidable Waste ----
  const failedRetryCost = pricingReliable && isFiniteNonNegative(input.failedRetryCost)
    ? input.failedRetryCost
    : pricingReliable
      ? 0
      : null
  const avoidableWasteTotal = pricingReliable && cacheWasteCost !== null && staleDragCost !== null && failedRetryCost !== null
    ? cacheWasteCost + staleDragCost + failedRetryCost
    : null
  const shareOfSessionCost = avoidableWasteTotal !== null && sessionTotalCost !== null && sessionTotalCost > 0
    ? avoidableWasteTotal / sessionTotalCost
    : avoidableWasteTotal !== null
      ? 0
      : null

  // ---- Four-step ordered aggregation (ADR-0001 §4) ----
  // Step 1 & 2: worst-axis (barrel bottleneck)
  let level: HealthLevel = 'ok'
  let triggerReason: ContextHealthTriggerReason = 'healthy'

  const axisPairs: Array<{ level: HealthLevel; reason: ContextHealthTriggerReason }> = [
    {
      level: pressureLevel,
      reason: pressureLevel === 'warn' && effectivePressure < 0.75 && latestCompactionPageFaults >= 2
        ? 'compaction-page-fault'
        : 'axis-pressure',
    },
    { level: rotLevel, reason: 'axis-rot' },
    { level: localityLevel, reason: 'axis-locality' },
  ]
  for (const axis of axisPairs) {
    if (LEVEL_RANK[axis.level] > LEVEL_RANK[level]) {
      level = axis.level
      triggerReason = axis.reason
    }
  }

  // Step 3: multiplicative hazard (high pressure >= 0.75 && locality >= warn -> critical)
  // Low-pressure page-fault warnings must not trigger the "context almost full" multiplier.
  if (effectivePressure >= 0.75 && LEVEL_RANK[localityLevel] >= LEVEL_RANK.warn) {
    level = 'critical'
    triggerReason = 'multiplier-pressure-x-locality'
  }

  // Step 4: materiality gate (suppress noise on short, light, low-waste sessions unless page faults exist).
  // Never suppress an unpriced non-ok structural alert by treating null waste as 0,
  // and preserve `triggerReason = 'healthy'` when all axes are already `ok`.
  const wasteThreshold = currency === 'USD'
    ? cfg.materialityMinWasteAmount.usd
    : cfg.materialityMinWasteAmount.cny
  const wasteBelowThreshold = avoidableWasteTotal !== null && avoidableWasteTotal < wasteThreshold
  const qualifiesMaterialityGate = latestCompactionPageFaults < 2
    && steadyTurnCount < cfg.materialityMinSteadyTurns
    && effectivePressure < cfg.materialityMaxEffectivePressure
    && (level === 'ok' ? (avoidableWasteTotal === null || wasteBelowThreshold) : wasteBelowThreshold)

  let materialityGateApplied = false
  if (qualifiesMaterialityGate) {
    const suppressedAlert = level !== 'ok'
    level = 'ok'
    materialityGateApplied = true
    if (suppressedAlert) triggerReason = 'materiality-gated'
  }

  return {
    sessionId: input.sessionId,
    computedAt: input.computedAt,
    lastSeq: input.lastSeq,
    isStreamingStale: input.isStreamingStale,
    currency,
    pricingReliable,
    level,
    materialityGateApplied,
    triggerReason,
    composition: input.composition,
    avoidableWaste: {
      total: avoidableWasteTotal,
      shareOfSessionCost,
      cacheWasteCost,
      staleDragCost,
      failedRetryCost,
    },
    economics: {
      turnFloorCost,
      tokensToTrigger,
      estimatedTurnsToTrigger,
      breakEvenTurns,
      breakEvenBreakdown,
      ...(painlessCompactionWindow !== undefined ? { painlessCompactionWindow } : {}),
    },
    axes: {
      locality: {
        level: localityLevel,
        steadyTurnCount,
        recentAvgPrefixRetention,
        cacheWasteCost,
        ...(activeRouteExpiry !== undefined
          ? {
            cacheIdleExpiryMs: activeRouteExpiry.ms,
            cacheIdleExpirySource: activeRouteExpiry.source,
          }
          : {}),
      },
      rot: {
        level: rotLevel,
        graceTurnsTau: tau,
        basis: rotBasis,
        intraTurnStepAgeTurns,
        staleCount,
        staleTokens,
        rotRatio,
        staleTaxRatio,
        staleDragCost,
        topStaleItems,
      },
      pressure: {
        level: pressureLevel,
        effectivePressure,
        latestCompactionPageFaults,
      },
    },
    compactionRois,
    ...(input.toolAttribution !== undefined ? { toolAttribution: input.toolAttribution } : {}),
  }
}
