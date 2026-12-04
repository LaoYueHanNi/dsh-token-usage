/**
 * Bounded module-level LRU snapshot cache for `UsageView`.
 * Keys entries by `${focusId}|${scope}` so switching back and forth between
 * Chat and Usage (or revisiting a recently viewed session/scope) paints the
 * last known summary on the very first frame while a silent background fetch
 * refreshes it.
 *
 * @module token-usage/client/usage-view-cache
 */

import type { UsageSummary } from '../wire.ts'

/** Maximum number of `(focusId, scope)` snapshots retained in memory. */
export const USAGE_VIEW_CACHE_MAX_ENTRIES = 32

/** Cache key scope dimension (`session` alone vs `tree` subtree). */
export type UsageViewCacheScope = 'session' | 'tree'

/** Cached summary payload paired with its client-side settle timestamp. */
export interface UsageViewCacheEntry {
  summary: UsageSummary
  fetchedAt: number
}

const cache = new Map<string, UsageViewCacheEntry>()

/** Build the stable LRU key `${focusId}|${scope}`. */
export function usageViewCacheKey(focusId: string, scope: UsageViewCacheScope): string {
  return `${focusId}|${scope}`
}

/** Read a cached snapshot and promote it to most-recently-used. */
export function getUsageViewCache(
  focusId: string,
  scope: UsageViewCacheScope,
): UsageViewCacheEntry | undefined {
  const key = usageViewCacheKey(focusId, scope)
  const entry = cache.get(key)
  if (entry === undefined) return undefined
  cache.delete(key)
  cache.set(key, entry)
  return entry
}

/** Store or refresh a snapshot, evicting the least-recently-used entry if full. */
export function setUsageViewCache(
  focusId: string,
  scope: UsageViewCacheScope,
  summary: UsageSummary,
  fetchedAt: number = Date.now(),
): void {
  const key = usageViewCacheKey(focusId, scope)
  if (cache.has(key)) cache.delete(key)
  cache.set(key, { summary, fetchedAt })
  while (cache.size > USAGE_VIEW_CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value
    if (oldestKey === undefined) break
    cache.delete(oldestKey)
  }
}

/** Remove one `(focusId, scope)` snapshot (e.g. on explicit user retry). */
export function deleteUsageViewCache(focusId: string, scope: UsageViewCacheScope): void {
  cache.delete(usageViewCacheKey(focusId, scope))
}

/** Clear all cached snapshots (pricing/association invalidation & test isolation). */
export function clearUsageViewCache(): void {
  cache.clear()
}
