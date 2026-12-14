/**
 * Bounded module-level LRU snapshot cache for `UsageView` and `CostPill`.
 * `UsageView` keys entries by `${focusId}|${scope}` (`session` or `tree`) so
 * switching back and forth between Chat and Usage (or revisiting a recently
 * viewed session/scope) paints the last known summary on the very first frame
 * while a silent background fetch refreshes it. `CostPill` shares the `tree`
 * (`fields=session`) entries for its per-model breakdown and keeps a companion
 * LRU cache for its solo-session `self` (`fields=chip`) read.
 *
 * @module token-usage/client/usage-view-cache
 */

import type { SessionChipStatsPayload, SessionDetailStatsPayload } from '../wire.ts'

/** Maximum number of entries retained in each in-memory LRU cache. */
export const USAGE_VIEW_CACHE_MAX_ENTRIES = 32

/** Cache key scope dimension (`session` alone vs `tree` subtree). */
export type UsageViewCacheScope = 'session' | 'tree'

/** Cached summary payload paired with its client-side settle timestamp. */
export interface UsageViewCacheEntry<T = SessionDetailStatsPayload> {
  summary: T
  fetchedAt: number
}

interface SummaryLruCache<T> {
  get(key: string): UsageViewCacheEntry<T> | undefined
  set(key: string, summary: T, fetchedAt: number): void
  delete(key: string): void
  clear(): void
}

function createSummaryLruCache<T>(maxEntries: number): SummaryLruCache<T> {
  const entries = new Map<string, UsageViewCacheEntry<T>>()
  return {
    get(key) {
      const entry = entries.get(key)
      if (entry === undefined) return undefined
      entries.delete(key)
      entries.set(key, entry)
      return entry
    },
    set(key, summary, fetchedAt) {
      if (entries.has(key)) entries.delete(key)
      entries.set(key, { summary, fetchedAt })
      while (entries.size > maxEntries) {
        const oldestKey = entries.keys().next().value
        if (oldestKey === undefined) break
        entries.delete(oldestKey)
      }
    },
    delete(key) {
      entries.delete(key)
    },
    clear() {
      entries.clear()
    },
  }
}

const viewCache = createSummaryLruCache<SessionDetailStatsPayload>(USAGE_VIEW_CACHE_MAX_ENTRIES)
const costPillSelfCache = createSummaryLruCache<SessionChipStatsPayload>(USAGE_VIEW_CACHE_MAX_ENTRIES)

/** Build the stable LRU key `${focusId}|${scope}`. */
export function usageViewCacheKey(focusId: string, scope: UsageViewCacheScope): string {
  return `${focusId}|${scope}`
}

/** Read a cached session-detail snapshot and promote it to most-recently-used. */
export function getUsageViewCache(
  focusId: string,
  scope: UsageViewCacheScope,
): UsageViewCacheEntry<SessionDetailStatsPayload> | undefined {
  return viewCache.get(usageViewCacheKey(focusId, scope))
}

/** Store or refresh a session-detail snapshot, evicting the least-recently-used entry if full. */
export function setUsageViewCache(
  focusId: string,
  scope: UsageViewCacheScope,
  summary: SessionDetailStatsPayload,
  fetchedAt: number = Date.now(),
): void {
  viewCache.set(usageViewCacheKey(focusId, scope), summary, fetchedAt)
}

/** Remove one `(focusId, scope)` snapshot (e.g. on explicit user retry). */
export function deleteUsageViewCache(focusId: string, scope: UsageViewCacheScope): void {
  viewCache.delete(usageViewCacheKey(focusId, scope))
}

/** Read a cached solo-session (`fields=chip`) snapshot for `CostPill`, promoting it in LRU order. */
export function getCostPillSelfCache(sessionId: string): UsageViewCacheEntry<SessionChipStatsPayload> | undefined {
  return costPillSelfCache.get(sessionId)
}

/** Store or refresh a solo-session (`fields=chip`) snapshot for `CostPill`. */
export function setCostPillSelfCache(
  sessionId: string,
  summary: SessionChipStatsPayload,
  fetchedAt: number = Date.now(),
): void {
  costPillSelfCache.set(sessionId, summary, fetchedAt)
}

/** Clear all cached snapshots (pricing/association invalidation & test isolation). */
export function clearUsageViewCache(): void {
  viewCache.clear()
  costPillSelfCache.clear()
}
