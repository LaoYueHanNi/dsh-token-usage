/**
 * Live provider tracking (node half): which LLM provider route the active
 * session is using, fed from the session events the host already emits.
 * `request/context` arrives when a request dispatches (provider known
 * before the first token); `assistant/message` re-confirms it from the
 * message provenance. The map is deliberately in-memory: quota is about
 * the provider in use NOW, and a restart re-seeds from the next event or
 * the default-model selection.
 *
 * @module token-usage/quota/provider-tracking
 */

/** One observed provider use of a session. */
export interface ProviderSighting {
  /** Provider route key (`zai-coding-cn`, `deepseek-official`, …). */
  provider: string
  /** Model id the request used. */
  model: string
  /** When the sighting happened, epoch ms. */
  at: number
}

/** Maximum number of per-session sightings retained in memory (LRU). */
export const PROVIDER_TRACKER_MAX_SESSIONS = 500

/** In-memory session → latest sighting map with bounded LRU eviction and a global fallback. */
export class ProviderTracker {
  readonly #bySession = new Map<string, ProviderSighting>()
  #last: ProviderSighting | undefined

  /** Record that a session used a provider (later sightings win). */
  observe(sessionId: string, provider: string, model: string, at: number = Date.now()): void {
    if (sessionId === '' || provider === '') return
    const sighting: ProviderSighting = { provider, model, at }
    if (this.#bySession.has(sessionId)) {
      this.#bySession.delete(sessionId)
    }
    this.#bySession.set(sessionId, sighting)
    while (this.#bySession.size > PROVIDER_TRACKER_MAX_SESSIONS) {
      const oldestKey = this.#bySession.keys().next().value
      if (oldestKey === undefined) break
      this.#bySession.delete(oldestKey)
    }
    this.#last = sighting
  }

  /** The session's latest sighting, else the most recent sighting of any
   * session (a brand-new session inherits the last provider in use — the
   * shell's own default-then-remembered behavior). */
  sightingOf(sessionId: string | undefined): ProviderSighting | undefined {
    if (sessionId !== undefined && sessionId !== '') {
      const scoped = this.#bySession.get(sessionId)
      if (scoped !== undefined) {
        this.#bySession.delete(sessionId)
        this.#bySession.set(sessionId, scoped)
        return scoped
      }
    }
    return this.#last
  }
}

/**
 * Resolve the provider sighting a quota query should target: the
 * tracker's latest (the active session's or the global last), else the
 * host's default model selection (the `agent-default-model` settings
 * section — what a brand-new, never-requesting session would use) as a
 * model-less sighting.
 * @param input - the tracker, the asking session, and a thunk reading the
 * default selection's `provider` (undefined when no default is stored).
 * @returns the sighting (its model scopes gateway adapters' cards), or
 * undefined when nothing determinable exists.
 */
export function resolveCurrentSighting(input: {
  tracker: ProviderTracker
  sessionId?: string
  defaultProvider?: () => string | undefined
}): ProviderSighting | undefined {
  const sighting = input.tracker.sightingOf(input.sessionId)
  if (sighting !== undefined) return sighting
  const fallback = input.defaultProvider?.()
  return fallback !== undefined && fallback !== ''
    ? { provider: fallback, model: '', at: 0 }
    : undefined
}

/**
 * Resolve the provider ROUTE KEY alone — the key-only projection of
 * {@link resolveCurrentSighting} for callers that do not scope by model.
 */
export function resolveCurrentProvider(input: {
  tracker: ProviderTracker
  sessionId?: string
  defaultProvider?: () => string | undefined
}): string | undefined {
  return resolveCurrentSighting(input)?.provider
}
