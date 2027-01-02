/**
 * In-memory memo of extracted `CacheTransitionSample[]` over the recent
 * rolling window. Records come from the shared `record-cache` (frozen day
 * files parsed once, today's file re-read on change), so a refresh after a
 * new request re-extracts from memory instead of re-reading history from
 * disk. The data stays 100% rebuildable from `usage-YYYY-MM-DD.jsonl`.
 *
 * @module token-usage/cache-survival-store
 */

import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  DEFAULT_SAMPLE_MAX_AGE_DAYS,
  extractCacheTransitionSamples,
  type CacheImageCompressionEvent,
  type CacheTransitionSample,
} from './cache-survival.ts'
import { IMAGE_COMPRESSIONS_FILE } from './context-health/image-compression-log.ts'
import { consoleLogger, type LoggerLike } from './log.ts'
import { readCachedRecords, recordCacheGeneration } from './record-cache.ts'

interface SampleCacheEntry {
  readonly fingerprint: string
  readonly samples: readonly CacheTransitionSample[]
}

interface ImageCompressionFileCacheEntry {
  readonly sig: string
  readonly events: readonly CacheImageCompressionEvent[]
}

const dirCaches = new Map<string, SampleCacheEntry>()
const imgFileCaches = new Map<string, ImageCompressionFileCacheEntry>()

function localDayKey(ms: number): string {
  const date = new Date(ms)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

function parseImageCompressionEventLine(raw: string): CacheImageCompressionEvent | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const r = parsed as Record<string, unknown>
  if (typeof r['ts'] !== 'number' || !Number.isFinite(r['ts'])) return undefined
  if (typeof r['sessionId'] !== 'string' || r['sessionId'] === '') return undefined
  if (typeof r['attachmentId'] !== 'string' || r['attachmentId'] === '') return undefined
  if (typeof r['variantId'] !== 'string' || r['variantId'] === '') return undefined
  return {
    sessionId: r['sessionId'],
    ts: r['ts'],
    attachmentId: r['attachmentId'],
    variantId: r['variantId'],
    ...(typeof r['preset'] === 'string' && r['preset'] !== '' ? { preset: r['preset'] } : {}),
    kind: r['kind'] === 'reused' ? 'reused' : 'compressed',
  }
}

async function readImageCompressionEventsCached(
  dir: string,
  logger: LoggerLike,
): Promise<{ sig: string; events: readonly CacheImageCompressionEvent[] }> {
  const path = join(dir, IMAGE_COMPRESSIONS_FILE)
  let sig: string
  try {
    const st = await stat(path)
    sig = `${String(st.ino)}:${String(st.size)}:${String(st.mtimeMs)}`
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      imgFileCaches.delete(dir)
      return { sig: 'missing', events: [] }
    }
    logger.warn(`[token-usage] failed to stat ${IMAGE_COMPRESSIONS_FILE}:`, err)
    return { sig: 'error', events: [] }
  }
  const cached = imgFileCaches.get(dir)
  if (cached !== undefined && cached.sig === sig) {
    return cached
  }
  try {
    const raw = await readFile(path, 'utf8')
    const events: CacheImageCompressionEvent[] = []
    for (const line of raw.split('\n')) {
      const ev = parseImageCompressionEventLine(line)
      if (ev !== undefined) events.push(ev)
    }
    const entry: ImageCompressionFileCacheEntry = { sig, events }
    imgFileCaches.set(dir, entry)
    return entry
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      imgFileCaches.delete(dir)
      return { sig: 'missing', events: [] }
    }
    logger.warn(`[token-usage] failed to read ${IMAGE_COMPRESSIONS_FILE}:`, err)
    return { sig: 'error', events: [] }
  }
}

/** Drop cached transition samples (test seam or data-directory relocation). */
export function clearCacheSurvivalStore(dir?: string): void {
  if (dir === undefined) {
    dirCaches.clear()
    imgFileCaches.clear()
  } else {
    dirCaches.delete(dir)
    imgFileCaches.delete(dir)
  }
}

/** Options for {@link readRecentCacheSamples}. */
export interface ReadRecentSamplesOptions {
  readonly maxAgeDays?: number
  readonly nowMs?: number
  readonly canonicalModel?: (model: string) => string
  /** Changes whenever `canonicalModel` maps differently, forcing re-extraction. */
  readonly canonicalVersion?: string
  /** Optional explicit image compression events (defaults to reading `<dir>/image-compressions.jsonl`). */
  readonly imageCompressions?: readonly CacheImageCompressionEvent[]
  readonly logger?: LoggerLike
}

/**
 * Load recent `CacheTransitionSample[]` for `dir`, re-extracting only when the
 * shared record cache changed, the image-compression ledger changed, the local
 * day rolled over, or the canonical-model version changed.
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

  const [records, imgLoaded] = await Promise.all([
    readCachedRecords(dir, () => new Date(nowMs), logger),
    options.imageCompressions !== undefined
      ? Promise.resolve({
        sig: `explicit:${String(options.imageCompressions.length)}:${String(options.imageCompressions[options.imageCompressions.length - 1]?.ts ?? 0)}`,
        events: options.imageCompressions,
      })
      : readImageCompressionEventsCached(dir, logger),
  ])
  const fingerprint = [
    String(recordCacheGeneration(dir) ?? ''),
    String(maxAgeDays),
    localDayKey(nowMs),
    options.canonicalVersion ?? '',
    imgLoaded.sig,
  ].join('|')

  const cached = dirCaches.get(dir)
  if (cached !== undefined && cached.fingerprint === fingerprint) {
    return cached.samples
  }

  const samples = extractCacheTransitionSamples(records, {
    maxAgeDays,
    nowMs,
    ...(options.canonicalModel !== undefined ? { canonicalModel: options.canonicalModel } : {}),
    ...(imgLoaded.events.length > 0 ? { imageCompressions: imgLoaded.events } : {}),
  })
  dirCaches.set(dir, { fingerprint, samples })
  return samples
}
