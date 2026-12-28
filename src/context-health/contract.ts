/**
 * Unidirectional service contract between the read-only `token-usage` main
 * component and the `token-usage-context-health` sub-component.
 *
 * The main component registers `ctx.tokenUsageCore` independently on startup
 * with zero dependency on context health. When `token-usage-context-health` is
 * enabled, it injects `tokenUsageCore` one-way and registers its provider via
 * `ctx.effect()`, avoiding any Cordis circular-dependency deadlock and ensuring
 * clean fallback to pure billing mode when the sub-component is disabled.
 *
 * @module token-usage/context-health/contract
 */

import type { Volatile } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { SessionEventLike } from '../context-health-service.ts'
import type { PricingContext } from '../pricing.ts'
import type { SessionMeta } from '../session-meta.ts'
import type { SessionMetaStore } from '../session-meta.ts'
import type { UsageRecord } from '../usage-record.ts'
import type {
  ContextHealthConfig,
  ContextHealthRollupSummary,
  CostState,
  DisplayCurrency,
  GlobalAdvisoryOverview,
  GlobalImageCompressionOverview,
  QuotaOverviewPayload,
  SessionContextHealthSnapshot,
} from '../wire.ts'
import type { ContextAdvisoryRecord } from './advisory-log.ts'
import type { ImageCompressionLogRecord } from './image-compression-log.ts'

/** Settings namespace and Cordis entry id of the context-health sub-component. */
export const TOKEN_USAGE_CONTEXT_HEALTH_NS = 'token-usage-context-health'

/** User-facing Beta switches for active context compaction (requires `contextHealthEnabled === true`). */
export interface ActiveCompactionToggleConfig {
  /** Unified switch enabling both root-session compaction tools (`compact_context` + `defer_compaction`) and tiered advisories (default `false`). */
  enabled?: boolean
  /** Legacy split toggle: expose active-compaction tools (retained for backward compatibility with older configs). */
  toolEnabled?: boolean
  /** Legacy split toggle: inject tiered advisories (retained for backward compatibility with older configs). */
  advisoryEnabled?: boolean
}

/** Composition-only tuning knobs for the active-compaction gating policy and cooldown FSM. */
export interface ActiveCompactionPolicyConfig {
  /** Intra-turn step-age threshold `tau_step` (model steps, default `10`). */
  intraTurnStepAgeTurns?: number
  /** Minimum estimated tokens for a single tool result to count toward intra-turn step rot (default `500`). */
  intraTurnMinItemTokens?: number
  /** Intra-turn step rot ratio warning threshold (default `0.45`). */
  intraTurnWarnRatio?: number
  /** Intra-turn step rot ratio critical threshold (default `0.65`). */
  intraTurnCriticalRatio?: number
  /** Minimum physical compactable tokens `C_min` required for advisory or compaction (default `8_000`). */
  minCompactableTokens?: number
  /** Minimum physical compactable share `rho_min` of active context (default `0.20`). */
  minCompactableRatio?: number
  /** Effective pressure floor above which `warn` bypasses break-even ROI suppression (default `0.65`). */
  warnPressureOverride?: number
  /** Maximum break-even steps `N_be^max` allowed for `warn` advisory when priced (default `12`). */
  warnMaxBreakEvenTurns?: number
  /** Post-compaction cooldown in main steps `K_post` (default `6`). */
  postCompactionCooldownSteps?: number
  /** Failure backoff cooldown in main steps `K_fail` (default `4`). */
  failureBackoffSteps?: number
  /** Cooldown between `warn` advisories in main steps `K_warn` (default `10`). */
  warnCooldownSteps?: number
  /** Cooldown between `critical` advisories in main steps `K_crit` (default `4`). */
  criticalCooldownSteps?: number
  /** Cooldown in main steps after an explicit `defer_compaction` deferral (default `6`). */
  declineCooldownSteps?: number
  /** Maximum consecutive ignored `warn` advisories before circuit-breaking `M_ign^warn` (default `3`). */
  maxIgnoredWarn?: number
  /** Maximum consecutive ignored `critical` advisories before circuit-breaking `M_ign^crit` (default `3`). */
  maxIgnoredCritical?: number
}

/** Preset tiers for opt-in request-image compression before model dispatch. */
export type ImageCompressionPreset = 'compact' | 'balanced' | 'quality'

/**
 * Independent Beta settings for compressing model-bound request images via
 * `ctx.attachments.readImageRequest` (not gated on `contextHealthEnabled`).
 */
export interface ImageCompressionConfig {
  /** Whether request-image compression is active (default `false`). */
  enabled?: boolean
  /** Selected preset tier controlling long-edge and byte budgets (default `'balanced'`). */
  preset?: ImageCompressionPreset
  /** Optional composition override for maximum long-edge pixels. */
  maxLongEdge?: number
  /** Optional composition override for preferred encoded-byte target. */
  targetBytes?: number
  /** Optional composition override for hard encoded-byte cap (`>= targetBytes`). */
  maxBytes?: number
}

/** Configuration schema of the `token-usage-context-health` sub-component. */
export interface ContextHealthPluginConfig {
  /** Beta master switch for single-session & global context health checkup (default `false`). */
  contextHealthEnabled?: Volatile<boolean | undefined> | boolean
  /** Beta tiered switches for active compaction (strictly gated on `contextHealthEnabled === true`). */
  activeCompaction?: Volatile<ActiveCompactionToggleConfig | undefined> | ActiveCompactionToggleConfig
  /** Independent Beta switch & tier for compressing model-bound request images (default disabled). */
  imageCompression?: Volatile<ImageCompressionConfig | undefined> | ImageCompressionConfig
  /** Optional overrides for the orthogonal context health diagnostic model (composition-only). */
  contextHealth?: Partial<ContextHealthConfig>
  /** Optional overrides for active compaction gating & cooldowns (composition-only). */
  activeCompactionPolicy?: Partial<ActiveCompactionPolicyConfig>
}

/** Snapshot lookup input passed from the main stats route and agent tool. */
export interface ContextHealthSnapshotRequest {
  sessionId: string
  records: readonly UsageRecord[]
  pricing: PricingContext
  currency: DisplayCurrency
  costState: CostState
}

/** Historical single-pass evaluation input used during history sync / full scan. */
export interface ContextHealthHistoricalRequest {
  sessionId: string
  events: readonly SessionEventLike[]
  records: readonly UsageRecord[]
  pricing: PricingContext
  currency: DisplayCurrency
  costState: CostState
  agentPreset?: string
}

/** Hot-pluggable context-health provider registered by `token-usage-context-health` into `tokenUsageCore`. */
export interface ContextHealthProvider {
  /** Whether the user-level context-health Beta master switch is currently active. */
  isEnabled(): boolean
  /** Read or lazily compute a single-session health snapshot. */
  getSnapshot(input: ContextHealthSnapshotRequest): Promise<SessionContextHealthSnapshot | undefined>
  /** Pure in-memory historical session evaluation for full/first-run scans. */
  evaluateHistoricalSession(input: ContextHealthHistoricalRequest): ContextHealthRollupSummary | null
  /** Refresh LRU and persist scalar rollup after a settled assistant/compaction event. */
  onSessionSettled(session: Session, records: readonly UsageRecord[]): Promise<SessionContextHealthSnapshot | undefined>
  /** Read persisted active-compaction advisory/decision records for the scoped sessions. */
  getSessionAdvisories?(sessionIds: readonly string[]): Promise<readonly ContextAdvisoryRecord[]>
  /** Aggregate active-compaction advisory KPIs & recent rows for the global Context Checkup view. */
  getGlobalAdvisoryOverview?(options: {
    from?: string
    to?: string
    model?: string
    projectSessionIds?: ReadonlySet<string>
    meta?: ReadonlyMap<string, SessionMeta> | Readonly<Record<string, SessionMeta>>
  }): Promise<GlobalAdvisoryOverview>
  /** Read persisted request-image compression records for the scoped sessions. */
  getSessionImageCompressions?(sessionIds: readonly string[]): Promise<readonly ImageCompressionLogRecord[]>
  /** Aggregate request-image compression bandwidth savings & reuse split for the global Context Checkup view. */
  getGlobalImageCompressionOverview?(options: {
    from?: string
    to?: string
    model?: string
    projectSessionIds?: ReadonlySet<string>
  }): Promise<GlobalImageCompressionOverview>
  /** Flush pending context-health telemetry log appends (advisories & image compressions). */
  flushLogs?(): Promise<void>
  /** Clear any cached snapshots (directory move, preset change, HMR reload). */
  clear(): void
}

/**
 * Hot-pluggable read-only quota provider registered by `token-usage-quota`
 * into `tokenUsageCore`. Never exposes credentials to the main component.
 */
export interface QuotaSnapshotProvider {
  /** Read aggregated quota overview across configured providers (optionally scoped to one route). */
  getOverview(options?: {
    provider?: string
    forceRefresh?: boolean
    signal?: AbortSignal
  }): Promise<QuotaOverviewPayload>
}

/** Legacy main-entry context-health configuration bridged for seamless upgrades. */
export interface LegacyContextHealthConfig {
  enabled?: boolean
  config?: Partial<ContextHealthConfig>
}

/**
 * Unidirectional host service published by `token-usage` as `ctx.tokenUsageCore`.
 */
export interface TokenUsageCoreService {
  /** Active data directory path. */
  getDataDir(): string
  /** Active display currency derived from the effective pricing region. */
  getCurrency(): DisplayCurrency
  /** Active session metadata store (undefined before startup completes). */
  getSessionMetaStore(): SessionMetaStore | undefined
  /** Read the current cloud/override pricing context for the active data directory. */
  getPricingContext(): Promise<PricingContext>
  /**
   * Read the up-to-date usage records for one session by merging cached on-disk
   * records with the synchronous in-memory live record buffer (eliminating
   * async JSONL append queue lag in `agent/pre-step`).
   */
  getSessionLiveRecords(sessionId: string): Promise<readonly UsageRecord[]>
  /** Whether the given session currently has an in-flight non-auxiliary model stream. */
  isSessionStreaming(sessionId: string): boolean
  /** Persist one session's sanitized scalar context-health rollup summary. */
  persistSessionContextHealth(sessionId: string, summary: ContextHealthRollupSummary): Promise<void>
  /** Read legacy `contextHealthEnabled` / `contextHealth` fields configured on the main entry. */
  getLegacyContextHealthConfig(): LegacyContextHealthConfig
  /**
   * Register the active {@link ContextHealthProvider}. Follows Cordis
   * registration-as-effect discipline and returns a disposer that removes only
   * the registered provider.
   */
  registerContextHealthProvider(provider: ContextHealthProvider): () => void
  /**
   * Register the active {@link QuotaSnapshotProvider}. Follows Cordis
   * registration-as-effect discipline and returns a disposer that removes only
   * the registered provider.
   */
  registerQuotaProvider(provider: QuotaSnapshotProvider): () => void
  /**
   * Subscribe to main-plugin cache invalidations (directory relocation, preset
   * switches, HMR reloads, or legacy config updates). Returns a disposer.
   */
  onInvalidated(listener: () => void): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    tokenUsageCore: TokenUsageCoreService
  }
}
