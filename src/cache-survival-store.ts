/**
 * In-memory memo of extracted `CacheTransitionSample[]` over the recent
 * rolling window. Records come from the shared `record-cache` (frozen day
 * files parsed once, today's file re-read on change), so a refresh after a
 * new request re-extracts from memory instead of re-reading history from
 * disk. The data stays 100% rebuildable from `usage-YYYY-MM-DD.jsonl`.
 *
 * @module token-usage/cache-survival-store
 */

import {
  DEFAULT_SAMPLE_MAX_AGE_DAYS,
  extractCacheTransitionSamples,
  type CacheTransitionSample,
} from './cache-survival.ts'
import { consoleLogger, type LoggerLike } from './log.ts'
import { readCachedRecords, recordCacheGeneration } from './record-cache.ts'

interface SampleCacheEntry {
  readonly fingerprint: string
  readonly samples: readonly CacheTransitionSample[]
}

const dirCaches = new Map<string, SampleCacheEntry>()

function localDayKey(ms: number): string {
  const date = new Date(ms)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

/** Drop cached transition samples (test seam or data-directory relocation). */
export function clearCacheSurvivalStore(dir?: string): void {
  if (dir === undefined) dirCaches.clear()
  else dirCaches.delete(dir)
}

/** Options for {@link readRecentCacheSamples}. */
export interface ReadRecentSamplesOptions {
  readonly maxAgeDays?: number
  readonly nowMs?: number
  readonly canonicalModel?: (model: string) => string
  /** Changes whenever `canonicalModel` maps differently, forcing re-extraction. */
  readonly canonicalVersion?: string
  readonly logger?: LoggerLike
}

/**
 * Load recent `CacheTransitionSample[]` for `dir`, re-extracting only when the
 * shared record cache changed, the local day rolled over, or the
 * canonical-model version changed.
 * @param dir - the plugin's data directory.
 * @param options - window, clock, canonicalizer, and logger.
 * @returns transition samples sorted by settlement time.
 */
export async function readRecentCacheSamples(
  dir: string,
  options: ReadRecentSamplesOptions = {},
): Promise<readonly CacheTransitionSample[]> {
  const nowMs = options.nowMs ?? Date.now()
  const maxAgeDays = options.maxAgeDays ?? DEFAULT_SAMPLE_MAX_AGE_DAYS
  const logger = options.logger ?? consoleLogger

  const records = await readCachedRecords(dir, () => new Date(nowMs), logger)
  const fingerprint = [
    String(recordCacheGeneration(dir) ?? ''),
    String(maxAgeDays),
    localDayKey(nowMs),
    options.canonicalVersion ?? '',
  ].join('|')

  const cached = dirCaches.get(dir)
  if (cached !== undefined && cached.fingerprint === fingerprint) {
    return cached.samples
  }

  const samples = extractCacheTransitionSamples(records, {
    maxAgeDays,
    nowMs,
    ...(options.canonicalModel !== undefined ? { canonicalModel: options.canonicalModel } : {}),
  })
  dirCaches.set(dir, { fingerprint, samples })
  return samples
}
