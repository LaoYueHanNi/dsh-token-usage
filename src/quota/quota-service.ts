/**
 * Quota orchestration service (node half): resolve the current provider,
 * route it through the adapter registry, resolve credentials, and serve
 * normalized {@link QuotaPayload}s with a per-provider TTL cache and
 * in-flight dedupe so N open sessions polling never hammer a provider's
 * quota endpoint.
 *
 * Cache policy: ok results cache per provider for `cacheTtlMs` (default
 * 45s — under the client's poll cadence, so a poll usually hits memory).
 * Error results do not cache, so the panel's retry / open-to-refresh
 * actually re-queries; in-flight callers still collapse into one outbound
 * request. `no-provider` / `unsupported` resolutions are pure settings
 * reads and never cache. A provider CHANGE invalidates by key (cache is
 * keyed by route), so switching providers serves fresh at once.
 *
 * @module token-usage/quota/quota-service
 */

import type {
  CustomQuotaRuleConfig, QuotaError, QuotaFailure, QuotaOverviewItem, QuotaOverviewPayload, QuotaPayload, QuotaResetCardsSummary, QuotaSnapshot,
} from '../wire.ts'
import { normalizeProviderName } from '../provider-label.ts'
import {
  invalidateCustomQuotaTokenCache,
  resolveCustomQuotaTemplate,
  type CustomQuotaTemplateDefinition,
} from './custom-templates.ts'
import type { CustomQuotaSecretPayload } from './custom-store.ts'
import { resolveQuotaAdapter } from './registry.ts'
import { magpieAdapter, MagpieDetector, magpieQuotaUrl } from './adapters/magpie.ts'
import type { ProviderSighting } from './provider-tracking.ts'
import type { QuotaAdapter } from './types.ts'
import { QuotaQueryError } from './types.ts'
import { settingsNsOfProvider, withCatalogBaseUrl, type ResolvedQuotaCredentials } from './credentials.ts'
import type { AccountBalanceReader } from './types.ts'

/** Default cache lifetime of one provider's ok result. */
const DEFAULT_CACHE_TTL_MS = 45_000
/** Per-query deadline: quota endpoints are small; anything slower is dead. */
const QUERY_TIMEOUT_MS = 10_000
/** The gateway probe's own deadline — a hello that takes longer than this
 * is a dead route, not a magpie. */
const PROBE_TIMEOUT_MS = 5_000

/** One provider route candidate considered by the global quota overview. */
export interface QuotaProviderCandidate {
  /** Provider route key (e.g. `zai-coding-cn`, `deepseek-account`, `magpie`). */
  provider: string
  /** True when the route is currently active in `llm.listProviders()` or
   * explicitly user-declared; gates gateway probing so unconfigured catalog
   * entries never trigger outbound `/v1` probes. */
  active?: boolean
  /** True when the route is user-declared/custom-configured (`declared: true`
   * in `llm.listConfigurableProviders()`) rather than a built-in DSH catalog route. */
  declared?: boolean
}

/** Options for {@link QuotaService.snapshotAll}. */
export interface QuotaOverviewOptions {
  /** Bypass the per-provider TTL cache (in-flight dedupe still applies). */
  forceRefresh?: boolean
  /** Restrict the query to one provider route (used by single-card refresh/retry). */
  provider?: string
}

/** The seams the service runs over (index.ts wires the host services in). */
export interface QuotaServiceDeps {
  /** Route key + model of the provider the asking session uses, if
   * determinable (the request tracker's latest sighting, else the default
   * selection). The model rides along for adapters that scope a whole
   * gateway's report by it (magpie). */
  resolveSighting: (sessionId: string | undefined) => ProviderSighting | undefined
  /** Credential chain seam; see credentials.ts. */
  resolveCredentials: (provider: string) => Promise<ResolvedQuotaCredentials>
  /** All known provider route candidates for the global overview. Absent yields an empty list. */
  listProviders?: () => readonly QuotaProviderCandidate[]
  /** Transport (global fetch in production, a stub in tests). */
  fetchFn?: typeof fetch
  /** The poll cadence stamped on every payload (seconds). */
  intervalSec?: number
  /** Ok-result cache lifetime; tests shrink it. Errors never cache. */
  cacheTtlMs?: number
  /** Clock seam; tests freeze it. */
  now?: () => number
  /** DeepSeek account wallets. Absent readers make that route `signed-out`. */
  readAccountBalance?: AccountBalanceReader
  /** The magpie-gateway probe consulted when no registry adapter matches
   * a route; tests stub it. Defaults to a plain detector instance. */
  magpieDetector?: MagpieDetector
  /** Resolve a user-configured custom quota rule for one provider route, if any. */
  resolveCustomRule?: (provider: string) => CustomQuotaRuleConfig | undefined
  /** List provider route keys that currently carry a custom quota rule. */
  listCustomProviders?: () => readonly string[]
  /** Read host-stored secrets for a custom quota provider (called ONLY when enabled). */
  readCustomSecrets?: (provider: string) => Promise<CustomQuotaSecretPayload | undefined>
  /** Optional resolver returning the settings namespace owning one provider route (used for targeted cache invalidation). */
  resolveSettingsNs?: (provider: string) => string | undefined
  /** Optional hook decorating a cached/fresh ok snapshot right before returning it. */
  decorateSnapshot?: (snapshot: QuotaSnapshot) => QuotaSnapshot
}

/** One cached provider ok result. */
interface CacheEntry {
  at: number
  provider: string
  usesApiKey: boolean
  apiKeyEnv?: string
  settingsNs?: string
  payload: QuotaSnapshot
}

/** Map any thrown adapter failure onto the wire's error vocabulary. */
function toQuotaFailure(
  provider: string,
  providerName: string | undefined,
  adapter: QuotaAdapter,
  error: unknown,
  intervalSec: number,
  now: number,
): QuotaFailure {
  let normalized: QuotaError
  if (error instanceof QuotaQueryError) {
    const reason = error.reason ?? (error.kind === 'parse' ? 'unexpected-shape' : undefined)
    normalized = {
      kind: error.kind,
      message: error.message,
      ...(reason !== undefined ? { reason } : {}),
      ...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
      ...(error.providerCode !== undefined ? { providerCode: error.providerCode } : {}),
      ...(error.credentialEnv !== undefined ? { credentialEnv: error.credentialEnv } : {}),
    }
  } else {
    normalized = {
      kind: 'parse',
      message: error instanceof Error ? error.message : String(error),
      reason: 'internal',
    }
  }
  return {
    status: 'error',
    provider,
    ...(providerName !== undefined ? { providerName } : {}),
    adapterId: adapter.id,
    fetchedAt: now,
    intervalSec,
    error: normalized,
  }
}

/**
 * The display name for a resolved adapter: the route's own name when the
 * route key is one of the adapter's catalog routes; a host-matched custom
 * route keeps its user-chosen alias but qualified by the adapter's family
 * label — the quota belongs to the family, and an alias like "OpenAI"
 * must not claim OpenCode Go windows as its own.
 */
function displayNameOf(
  provider: string,
  credentials: ResolvedQuotaCredentials,
  adapter: QuotaAdapter,
): string | undefined {
  const name = normalizeProviderName(provider, credentials.displayName)
  if (provider === 'deepseek-official' && name !== credentials.displayName) return name
  if (adapter.routes === undefined || adapter.routes.includes(provider)) return name
  return `${name ?? provider} · ${adapter.label}`
}

/** Whether a quota failure represents an unconfigured/unauthenticated route
 * that the global overview hides completely. */
function isSetupFailure(item: QuotaFailure): boolean {
  return item.error.kind === 'no-credential'
    || item.error.kind === 'signed-out'
    || item.error.reason === 'missing-credential'
    || item.error.reason === 'signed-out'
}

/** Whether a base URL points to a loopback host (safe to probe for a local gateway). */
function isLoopbackBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

/** Whether a route key explicitly names a Magpie gateway (case-insensitive). */
function isMagpieRouteKey(provider: string): boolean {
  return provider.toLowerCase().includes('magpie')
}

/** Whether an unmatched route may be probed as a Magpie gateway: only loopback
 * base URLs or routes explicitly named for Magpie. Unknown public hosts fail
 * fast as `unsupported` instead of receiving blind hello probes. */
function shouldProbeMagpie(provider: string, baseUrl: string): boolean {
  return isLoopbackBaseUrl(baseUrl) || isMagpieRouteKey(provider)
}

/** Extract normalized host (origin) for deduplicating routes hitting the same upstream. */
function normalizedEndpointKey(adapter: QuotaAdapter, baseUrl: string | undefined): string {
  if (adapter.id === magpieAdapter.id) return magpieQuotaUrl(baseUrl)
  if (baseUrl === undefined || baseUrl === '') return ''
  try {
    return new URL(baseUrl).host.toLowerCase()
  } catch {
    return baseUrl.toLowerCase()
  }
}

/** Resolved candidate ready for deduplication and querying in the global overview. */
interface ResolvedOverviewCandidate {
  provider: string
  credentials: ResolvedQuotaCredentials
  adapter: QuotaAdapter
  canonicalRoute: boolean
  dedupeKey: string
  mergedProviders: string[]
}

/** Build a lightweight QuotaAdapter wrapping one resolved custom template + secrets. */
function buildCustomTemplateAdapter(
  provider: string,
  template: CustomQuotaTemplateDefinition,
  params: Readonly<Record<string, string>>,
  secrets: Readonly<Record<string, string>>,
): QuotaAdapter {
  return {
    id: template.adapterId,
    label: template.label,
    routes: [provider],
    usesApiKey: false,
    ...(template.queryTimeoutMs !== undefined ? { queryTimeoutMs: template.queryTimeoutMs } : {}),
    matches: () => true,
    query: ctx => template.query({
      provider,
      params,
      secrets,
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      fetchFn: ctx.fetchFn,
    }),
  }
}

function hasAllRequiredSecrets(
  template: CustomQuotaTemplateDefinition,
  secrets: Readonly<Record<string, string>>,
): boolean {
  return template.secretFields.every((field) => {
    if (field.required === false) return true
    const val = secrets[field.key]
    return typeof val === 'string' && val.trim() !== ''
  })
}

function customDedupeKey(
  template: CustomQuotaTemplateDefinition,
  params: Readonly<Record<string, string>>,
  secrets: Readonly<Record<string, string>>,
): string {
  const paramPart = template.paramFields
    .map(field => `${field.key}=${params[field.key] ?? field.defaultValue ?? ''}`)
    .join('&')
  const secretPart = template.secretFields
    .map(field => secrets[field.key] ?? '')
    .join('\u0001')
  return `custom:${template.id}\u0000${paramPart}\u0000${secretPart}`
}

/** Stable alphabetical ordering for overview cards by display label, then route key. */
function compareOverviewItems(left: QuotaOverviewItem, right: QuotaOverviewItem): number {
  const leftLabel = left.providerName ?? left.provider
  const rightLabel = right.providerName ?? right.provider
  return leftLabel.localeCompare(rightLabel) || left.provider.localeCompare(right.provider)
}

/** The quota orchestration service. */
export class QuotaService {
  readonly #deps: QuotaServiceDeps
  readonly #cache = new Map<string, CacheEntry>()
  readonly #inflight = new Map<string, Promise<QuotaSnapshot | QuotaFailure>>()
  readonly #magpieDetector: MagpieDetector

  constructor(deps: QuotaServiceDeps) {
    this.#deps = deps
    this.#magpieDetector = deps.magpieDetector ?? new MagpieDetector(deps.now ?? Date.now)
  }

  /** The poll cadence every payload carries. */
  get intervalSec(): number {
    return this.#deps.intervalSec ?? 60
  }

  /** Clear cached quota snapshots (called when custom rules, adapters, or global credentials change). */
  clearCache(): void {
    this.#cache.clear()
    this.#magpieDetector.clear()
    invalidateCustomQuotaTokenCache()
  }

  /** Precisely invalidate every cached snapshot belonging to one provider route. */
  invalidateProvider(provider: string): void {
    if (provider === '') return
    const prefix = `${provider}\u0000`
    for (const key of [...this.#cache.keys()]) {
      if (key.startsWith(prefix)) {
        this.#cache.delete(key)
      }
    }
    invalidateCustomQuotaTokenCache()
  }

  /**
   * Precisely invalidate cached snapshots whose resolved credential reference
   * matches `ref` (plus any API-key-backed entry whose reference was not recorded).
   */
  invalidateByCredentialRef(ref: string): void {
    if (ref === '') return
    for (const [key, entry] of [...this.#cache.entries()]) {
      if (entry.apiKeyEnv === ref || (entry.usesApiKey && entry.apiKeyEnv === undefined)) {
        this.#cache.delete(key)
      }
    }
    invalidateCustomQuotaTokenCache()
  }

  /**
   * Precisely invalidate cached snapshots whose provider profile belongs to
   * `settingsNs` (or whose provider is listed in `affectedProviders`).
   */
  invalidateBySettingsNamespace(settingsNs: string, affectedProviders?: readonly string[]): void {
    if (settingsNs === '') return
    const affected = affectedProviders !== undefined ? new Set(affectedProviders) : undefined
    let removedAny = false
    for (const [key, entry] of [...this.#cache.entries()]) {
      if (entry.settingsNs === settingsNs || (affected !== undefined && affected.has(entry.provider))) {
        this.#cache.delete(key)
        removedAny = true
      }
    }
    if (removedAny || settingsNs === 'llm-pi-ai') {
      this.#magpieDetector.clear()
    }
  }

  /** Peek the newest cached reset-card summary for one adapter id (zero network). */
  peekResetCardsByAdapter(adapterId: string): QuotaResetCardsSummary | undefined {
    let newestAt = -1
    let result: QuotaResetCardsSummary | undefined
    for (const entry of this.#cache.values()) {
      if (entry.payload.adapterId !== adapterId) continue
      if (entry.at > newestAt) {
        newestAt = entry.at
        result = entry.payload.resetCards
      }
    }
    return result
  }

  /**
   * The payload for one asking session: hidden variants short-circuit
   * without any network; a supported provider serves its cached window
   * set or queries it (deduped per provider while in flight).
   * @param sessionId - the asking conversation session ('' / undefined
   * when the caller has no session context).
   * @param providerHint - the provider the session's model chip currently
   * selects (the host-reported NEXT selection), when the browser could read
   * one. It wins over the request tracker: the chip is the user's live
   * intent.
   * @param modelHint - that chip selection's model, paired with the live
   * provider. Without a provider hint, only the tracker's model is trusted.
   */
  async snapshot(sessionId?: string, providerHint?: string, modelHint?: string): Promise<QuotaPayload> {
    const sighting = this.#deps.resolveSighting(sessionId)
    const hintLive = providerHint !== undefined && providerHint !== ''
    const provider = hintLive ? providerHint : sighting?.provider
    if (provider === undefined) {
      return { status: 'no-provider', intervalSec: this.intervalSec }
    }
    const model = hintLive && modelHint !== undefined && modelHint !== ''
      ? modelHint
      : sighting !== undefined && sighting.provider === provider ? sighting.model : undefined

    // Custom per-provider quota rules take precedence over built-in discovery.
    // When explicitly disabled, short-circuit immediately WITHOUT reading any
    // credentials or issuing any outbound request.
    const customRule = this.#deps.resolveCustomRule?.(provider)
    if (customRule !== undefined) {
      if (!customRule.enabled) {
        return {
          status: 'unsupported',
          provider,
          intervalSec: this.intervalSec,
        }
      }
      const template = resolveCustomQuotaTemplate(customRule.template)
      if (template !== undefined) {
        const credentials = withCatalogBaseUrl(provider, await this.#deps.resolveCredentials(provider))
        const stored = await this.#deps.readCustomSecrets?.(provider)
        const secrets = stored !== undefined && (stored.template === '' || stored.template === template.id)
          ? stored.secrets
          : {}
        const adapter = buildCustomTemplateAdapter(provider, template, customRule.params ?? {}, secrets)
        const providerName = displayNameOf(provider, credentials, adapter)
        if (!hasAllRequiredSecrets(template, secrets)) {
          return {
            status: 'error',
            provider,
            ...(providerName !== undefined ? { providerName } : {}),
            adapterId: adapter.id,
            fetchedAt: this.#now(),
            intervalSec: this.intervalSec,
            error: {
              kind: 'no-credential',
              message: provider,
              reason: 'missing-credential',
            },
          }
        }
        return this.#queryCached(provider, model, providerName, credentials, adapter, false)
      }
    }

    const credentials = withCatalogBaseUrl(provider, await this.#deps.resolveCredentials(provider))
    let adapter = resolveQuotaAdapter({
      provider,
      ...(credentials.baseUrl !== undefined ? { baseUrl: credentials.baseUrl } : {}),
    })
    if (
      adapter === undefined
      && credentials.baseUrl !== undefined
      && shouldProbeMagpie(provider, credentials.baseUrl)
    ) {
      // Only probe routes pointing at a loopback gateway or explicitly named
      // for magpie; never probe unknown public cloud hosts. Credentials are
      // withheld from the hello probe and only attached once magpie is matched.
      const hit = await this.#magpieDetector.detect({
        baseUrl: credentials.baseUrl,
        fetchFn: this.#deps.fetchFn ?? globalThis.fetch,
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      })
      if (hit) adapter = magpieAdapter
    }
    if (adapter === undefined) {
      return {
        status: 'unsupported',
        provider,
        ...(credentials.displayName !== undefined ? { providerName: credentials.displayName } : {}),
        intervalSec: this.intervalSec,
      }
    }
    const providerName = displayNameOf(provider, credentials, adapter)
    if (adapter.usesApiKey !== false && credentials.apiKey === undefined) {
      return {
        status: 'error',
        provider,
        ...(providerName !== undefined ? { providerName } : {}),
        adapterId: adapter.id,
        fetchedAt: this.#now(),
        intervalSec: this.intervalSec,
        error: {
          kind: 'no-credential',
          message: credentials.apiKeyEnv ?? provider,
          reason: 'missing-credential',
          ...(credentials.apiKeyEnv !== undefined && credentials.apiKeyEnv !== ''
            ? { credentialEnv: credentials.apiKeyEnv }
            : {}),
        },
      }
    }

    return this.#queryCached(provider, model, providerName, credentials, adapter, false)
  }

  /**
   * Aggregated overview across every configured, adapter-backed provider route.
   * Unconfigured (`no-credential` / `signed-out`) and unsupported routes are
   * omitted completely; real runtime failures stay as error cards so the user
   * can inspect and retry them.
   */
  async snapshotAll(options: QuotaOverviewOptions = {}): Promise<QuotaOverviewPayload> {
    const { forceRefresh = false, provider: targetProvider } = options
    const rawCandidates = this.#deps.listProviders?.() ?? []
    const byKey = new Map<string, QuotaProviderCandidate>()
    for (const candidate of rawCandidates) {
      if (candidate.provider === '') continue
      const existing = byKey.get(candidate.provider)
      if (existing === undefined) {
        byKey.set(candidate.provider, {
          provider: candidate.provider,
          ...(candidate.active === true ? { active: true } : {}),
        })
      } else if (candidate.active === true && existing.active !== true) {
        existing.active = true
      }
    }
    for (const customProvider of this.#deps.listCustomProviders?.() ?? []) {
      if (customProvider !== '' && !byKey.has(customProvider)) {
        byKey.set(customProvider, { provider: customProvider, active: true })
      }
    }
    if (targetProvider !== undefined && targetProvider !== '' && !byKey.has(targetProvider)) {
      byKey.set(targetProvider, { provider: targetProvider, active: true })
    }
    const candidates = targetProvider !== undefined && targetProvider !== ''
      ? [...byKey.values()].filter(item => item.provider === targetProvider)
      : [...byKey.values()]

    const resolvedList = await Promise.allSettled(
      candidates.map(candidate => this.#resolveOverviewCandidate(candidate)),
    )
    // Deduplicate routes that resolve to the exact same adapter + endpoint +
    // credential (e.g. a Magpie gateway configured under both Chat and
    // Responses routes, or two aliases sharing one API key). Prefer the
    // adapter's canonical route key so the card keeps its clean display name.
    const deduped = new Map<string, ResolvedOverviewCandidate>()
    for (const outcome of resolvedList) {
      if (outcome.status !== 'fulfilled' || outcome.value === undefined) continue
      const entry = outcome.value
      const existing = deduped.get(entry.dedupeKey)
      if (existing === undefined) {
        deduped.set(entry.dedupeKey, entry)
      } else if (entry.canonicalRoute && !existing.canonicalRoute) {
        entry.mergedProviders = [...existing.mergedProviders, existing.provider]
        deduped.set(entry.dedupeKey, entry)
      } else {
        existing.mergedProviders.push(entry.provider)
      }
    }

    const settled = await Promise.allSettled(
      [...deduped.values()].map(entry => this.#queryOverviewCandidate(entry, forceRefresh)),
    )
    const items: QuotaOverviewItem[] = []
    for (const outcome of settled) {
      if (outcome.status === 'fulfilled' && outcome.value !== undefined) {
        items.push(outcome.value)
      }
    }
    items.sort(compareOverviewItems)
    return {
      status: 'ok',
      fetchedAt: this.#now(),
      intervalSec: this.intervalSec,
      items,
    }
  }

  /** Resolve credentials + adapter for one overview candidate; undefined means hidden. */
  async #resolveOverviewCandidate(
    candidate: QuotaProviderCandidate,
  ): Promise<ResolvedOverviewCandidate | undefined> {
    const { provider } = candidate
    const customRule = this.#deps.resolveCustomRule?.(provider)
    if (customRule !== undefined) {
      // Disabled custom rule: skip credential reads and outbound requests completely.
      if (!customRule.enabled) return undefined
      const template = resolveCustomQuotaTemplate(customRule.template)
      if (template !== undefined) {
        const stored = await this.#deps.readCustomSecrets?.(provider)
        const secrets = stored !== undefined && (stored.template === '' || stored.template === template.id)
          ? stored.secrets
          : {}
        if (!hasAllRequiredSecrets(template, secrets)) return undefined
        const credentials = withCatalogBaseUrl(provider, await this.#deps.resolveCredentials(provider))
        const adapter = buildCustomTemplateAdapter(provider, template, customRule.params ?? {}, secrets)
        return {
          provider,
          credentials,
          adapter,
          canonicalRoute: true,
          dedupeKey: customDedupeKey(template, customRule.params ?? {}, secrets),
          mergedProviders: [],
        }
      }
    }

    const credentials = withCatalogBaseUrl(provider, await this.#deps.resolveCredentials(provider))
    let adapter = resolveQuotaAdapter({
      provider,
      ...(credentials.baseUrl !== undefined ? { baseUrl: credentials.baseUrl } : {}),
    })
    if (
      adapter === undefined
      && credentials.baseUrl !== undefined
      && shouldProbeMagpie(provider, credentials.baseUrl)
    ) {
      const hit = await this.#magpieDetector.detect({
        baseUrl: credentials.baseUrl,
        fetchFn: this.#deps.fetchFn ?? globalThis.fetch,
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      })
      if (hit) adapter = magpieAdapter
    }
    if (adapter === undefined) return undefined
    if (adapter.usesApiKey !== false && credentials.apiKey === undefined) return undefined

    const endpoint = normalizedEndpointKey(adapter, credentials.baseUrl)
    const keyPart = adapter.usesApiKey !== false ? (credentials.apiKey ?? '') : (credentials.apiKey ?? '')
    const canonicalRoute = adapter.routes !== undefined && adapter.routes.includes(provider)
    return {
      provider,
      credentials,
      adapter,
      canonicalRoute,
      dedupeKey: `${adapter.id}\u0000${endpoint}\u0000${keyPart}`,
      mergedProviders: [],
    }
  }

  /** Query one deduplicated overview candidate; undefined hides setup failures. */
  async #queryOverviewCandidate(
    entry: ResolvedOverviewCandidate,
    forceRefresh: boolean,
  ): Promise<QuotaOverviewItem | undefined> {
    const providerName = displayNameOf(entry.provider, entry.credentials, entry.adapter)
    const result = await this.#queryCached(
      entry.provider,
      undefined,
      providerName,
      entry.credentials,
      entry.adapter,
      forceRefresh,
    )
    if (result.status === 'error' && isSetupFailure(result)) return undefined
    if (entry.mergedProviders.length === 0) return result
    return {
      ...result,
      mergedProviders: [...new Set(entry.mergedProviders)].sort(),
    }
  }

  /** Serve a cached/in-flight/fresh query for one resolved provider + adapter. */
  async #queryCached(
    provider: string,
    model: string | undefined,
    providerName: string | undefined,
    credentials: ResolvedQuotaCredentials,
    adapter: QuotaAdapter,
    forceRefresh: boolean,
  ): Promise<QuotaSnapshot | QuotaFailure> {
    // The cache key includes the model: a gateway adapter's windows are a
    // function of both (the model scopes the cards), so two sessions on
    // the same route but different models keep their own snapshots.
    const cacheKey = `${provider}\u0000${model ?? ''}`
    if (forceRefresh) {
      this.#cache.delete(cacheKey)
    } else {
      const cached = this.#cached(cacheKey)
      if (cached !== undefined) return this.#present(cached)
    }
    const running = this.#inflight.get(cacheKey)
    if (running !== undefined) return this.#presentResult(await running)

    const query = this.#query(provider, model, providerName, credentials, adapter)
    this.#inflight.set(cacheKey, query)
    try {
      return this.#presentResult(await query)
    } finally {
      this.#inflight.delete(cacheKey)
    }
  }

  /** The fresh-or-cached ok result, or a live error, of one provider query. */
  async #query(
    provider: string,
    model: string | undefined,
    providerName: string | undefined,
    credentials: ResolvedQuotaCredentials,
    adapter: QuotaAdapter,
  ): Promise<QuotaSnapshot | QuotaFailure> {
    try {
      const result = await adapter.query({
        provider,
        ...(credentials.baseUrl !== undefined ? { baseUrl: credentials.baseUrl } : {}),
        apiKey: credentials.apiKey ?? '',
        ...(model !== undefined && model !== '' ? { model } : {}),
        signal: AbortSignal.timeout(adapter.queryTimeoutMs ?? QUERY_TIMEOUT_MS),
        ...(this.#deps.fetchFn !== undefined ? { fetchFn: this.#deps.fetchFn } : { fetchFn: globalThis.fetch }),
        ...(this.#deps.readAccountBalance !== undefined ? { readAccountBalance: this.#deps.readAccountBalance } : {}),
      })
      const payload: QuotaSnapshot = {
        status: 'ok',
        provider,
        ...(providerName !== undefined ? { providerName } : {}),
        adapterId: adapter.id,
        fetchedAt: this.#now(),
        intervalSec: this.intervalSec,
        ...(result.planTier !== undefined ? { planTier: result.planTier } : {}),
        windows: result.windows,
        ...(result.resetCards !== undefined ? { resetCards: result.resetCards } : {}),
      }
      const settingsNs = this.#deps.resolveSettingsNs?.(provider) ?? settingsNsOfProvider(provider)
      this.#cache.set(`${provider}\u0000${model ?? ''}`, {
        at: this.#now(),
        provider,
        usesApiKey: adapter.usesApiKey !== false,
        ...(credentials.apiKeyEnv !== undefined && credentials.apiKeyEnv !== '' ? { apiKeyEnv: credentials.apiKeyEnv } : {}),
        ...(settingsNs !== '' ? { settingsNs } : {}),
        payload,
      })
      return payload
    } catch (error) {
      // Errors do not cache: the panel's retry must actually re-query.
      this.#cache.delete(`${provider}\u0000${model ?? ''}`)
      return toQuotaFailure(
        provider, providerName, adapter, error, this.intervalSec, this.#now(),
      )
    }
  }

  /** The unexpired ok cache entry of a provider, if one exists. */
  #cached(provider: string): QuotaSnapshot | undefined {
    const entry = this.#cache.get(provider)
    if (entry === undefined) return undefined
    const ttl = this.#deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
    if (this.#now() - entry.at >= ttl) {
      this.#cache.delete(provider)
      return undefined
    }
    return entry.payload
  }

  /** Apply the optional snapshot decorator (e.g. live auto-redeem status). */
  #present(snapshot: QuotaSnapshot): QuotaSnapshot {
    return this.#deps.decorateSnapshot !== undefined
      ? this.#deps.decorateSnapshot(snapshot)
      : snapshot
  }

  /** Apply `#present` only to ok snapshots. */
  #presentResult(result: QuotaSnapshot | QuotaFailure): QuotaSnapshot | QuotaFailure {
    return result.status === 'ok' ? this.#present(result) : result
  }

  /** The service clock. */
  #now(): number {
    return this.#deps.now?.() ?? Date.now()
  }
}
