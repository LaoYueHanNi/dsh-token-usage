/**
 * Persistent append-only ledger (`<dataDir>/image-compressions.jsonl`) for
 * plugin-driven request-image compressions and cross-turn cache reuses.
 *
 * Kept strictly separate from billing `usage-*.jsonl` shards so image
 * compression telemetry never pollutes token/cost accounting or rollups, while
 * carrying `ts`, `day`, `sessionId`, `turn`, `step`, `provider`, and `model`
 * so future single-session and global views can anchor the first compression
 * between exact requests and aggregate cumulative bandwidth savings.
 *
 * @module token-usage/context-health/image-compression-log
 */

import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { consoleLogger, type LoggerLike } from '../log.ts'
import { localDayKeyOf } from './advisory-log.ts'
import type { ImageCompressionPreset } from './contract.ts'
import type { CompressedImageSource } from './request-image-compression.ts'
import type {
  GlobalImageCompressionOverview,
  GlobalImageCompressionSourceStats,
  RequestImageCompressionMarker,
  RequestPoint,
} from '../wire.ts'

/** File name under `<dataDir>` storing request-image compression records. */
export const IMAGE_COMPRESSIONS_FILE = 'image-compressions.jsonl'

/** Whether this entry represents the first compression in the session or a cached reuse on a later turn. */
export type ImageCompressionEventKind = 'compressed' | 'reused'

/** Durable record persisted in `image-compressions.jsonl`. */
export interface ImageCompressionLogRecord {
  /** Wall time (epoch ms) when the model request read this compressed image. */
  readonly ts: number
  /** Local date key `YYYY-MM-DD` derived from `ts` for day-range filtering. */
  readonly day: string
  readonly sessionId: string
  /** Loop turn index from `llm/stream` options when available, for request anchoring. */
  readonly turn?: number
  /** Loop step index from `llm/stream` options when available, for request anchoring. */
  readonly step?: number
  readonly provider?: string
  readonly model?: string
  readonly attachmentId: string
  readonly variantId: string
  readonly source: CompressedImageSource
  readonly preset: ImageCompressionPreset
  readonly originalWidth: number
  readonly originalHeight: number
  readonly originalBytes: number
  readonly compressedWidth: number
  readonly compressedHeight: number
  readonly compressedBytes: number
  readonly savedBytes: number
  readonly mediaType: string
  /** Media type of the durable original attachment before request encoding (newer rows only). */
  readonly originalMediaType?: string
  readonly name?: string
  readonly kind: ImageCompressionEventKind
}

function isPreset(value: unknown): value is ImageCompressionPreset {
  return value === 'compact' || value === 'balanced' || value === 'quality'
}

function parseLine(raw: string): ImageCompressionLogRecord | undefined {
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
  if (!isPreset(r['preset'])) return undefined
  if (typeof r['originalWidth'] !== 'number' || typeof r['originalHeight'] !== 'number') return undefined
  if (typeof r['originalBytes'] !== 'number' || typeof r['compressedBytes'] !== 'number') return undefined
  if (typeof r['compressedWidth'] !== 'number' || typeof r['compressedHeight'] !== 'number') return undefined

  const ts = r['ts']
  const day = typeof r['day'] === 'string' && r['day'] !== '' ? r['day'] : localDayKeyOf(ts)
  const savedBytes = typeof r['savedBytes'] === 'number' && Number.isFinite(r['savedBytes'])
    ? r['savedBytes']
    : Math.max(0, r['originalBytes'] - r['compressedBytes'])

  return {
    ts,
    day,
    sessionId: r['sessionId'],
    ...(typeof r['turn'] === 'number' && Number.isFinite(r['turn']) ? { turn: r['turn'] } : {}),
    ...(typeof r['step'] === 'number' && Number.isFinite(r['step']) ? { step: r['step'] } : {}),
    ...(typeof r['provider'] === 'string' && r['provider'] !== '' ? { provider: r['provider'] } : {}),
    ...(typeof r['model'] === 'string' && r['model'] !== '' ? { model: r['model'] } : {}),
    attachmentId: r['attachmentId'],
    variantId: r['variantId'],
    source: r['source'] === 'tool' ? 'tool' : 'user',
    preset: r['preset'],
    originalWidth: r['originalWidth'],
    originalHeight: r['originalHeight'],
    originalBytes: r['originalBytes'],
    compressedWidth: r['compressedWidth'],
    compressedHeight: r['compressedHeight'],
    compressedBytes: r['compressedBytes'],
    savedBytes,
    mediaType: typeof r['mediaType'] === 'string' ? r['mediaType'] : 'image/jpeg',
    ...(typeof r['originalMediaType'] === 'string' && r['originalMediaType'] !== ''
      ? { originalMediaType: r['originalMediaType'] }
      : {}),
    ...(typeof r['name'] === 'string' && r['name'] !== '' ? { name: r['name'] } : {}),
    kind: r['kind'] === 'reused' ? 'reused' : 'compressed',
  }
}

/**
 * Append-only JSONL ledger under `<dataDir>/image-compressions.jsonl`.
 * Serializes appends through a promise chain and swallows disk errors after
 * logging so telemetry never blocks model requests.
 */
export class ImageCompressionLog {
  private writeChain: Promise<void> = Promise.resolve()
  private readonly logger: LoggerLike

  constructor(
    private readonly currentDir: () => string,
    logger?: LoggerLike,
  ) {
    this.logger = logger ?? consoleLogger
  }

  private filePath(): string {
    return join(this.currentDir(), IMAGE_COMPRESSIONS_FILE)
  }

  /** Enqueue one record for append-only persistence. */
  append(record: ImageCompressionLogRecord): Promise<void> {
    const line = `${JSON.stringify(record)}\n`
    const next = this.writeChain.then(async () => {
      try {
        const dir = this.currentDir()
        const path = join(dir, IMAGE_COMPRESSIONS_FILE)
        await mkdir(dir, { recursive: true })
        await appendFile(path, line, 'utf8')
      } catch (err) {
        this.logger.warn(
          `[token-usage-context-health] failed to append ${IMAGE_COMPRESSIONS_FILE}: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    })
    this.writeChain = next.catch(() => {})
    return next
  }

  /** Flush pending writes so relocation and reads observe a settled ledger. */
  async flush(): Promise<void> {
    await this.writeChain.catch(() => {})
  }

  /** Read all valid compression records in append order. */
  async readAll(): Promise<readonly ImageCompressionLogRecord[]> {
    await this.writeChain.catch(() => {})
    let raw: string
    try {
      raw = await readFile(this.filePath(), 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return []
      this.logger.warn(
        `[token-usage-context-health] failed to read ${IMAGE_COMPRESSIONS_FILE}: ${err instanceof Error ? err.message : String(err)}`,
      )
      return []
    }
    const out: ImageCompressionLogRecord[] = []
    for (const line of raw.split('\n')) {
      const record = parseLine(line)
      if (record !== undefined) out.push(record)
    }
    return out
  }

  /** Read all compression records belonging to the given session ids. */
  async readForSessions(sessionIds: readonly string[]): Promise<readonly ImageCompressionLogRecord[]> {
    if (sessionIds.length === 0) return []
    const wanted = new Set(sessionIds)
    const all = await this.readAll()
    return all.filter(rec => wanted.has(rec.sessionId))
  }
}

function toCompressionMarker(rec: ImageCompressionLogRecord): RequestImageCompressionMarker {
  return {
    attachmentId: rec.attachmentId,
    source: rec.source,
    preset: rec.preset,
    originalBytes: rec.originalBytes,
    compressedBytes: rec.compressedBytes,
    savedBytes: rec.savedBytes,
    ...(rec.turn !== undefined ? { turn: rec.turn } : {}),
    ...(rec.step !== undefined ? { step: rec.step } : {}),
    ...(rec.name !== undefined ? { name: rec.name } : {}),
  }
}

const PRE_START_TOLERANCE_MS = 10_000
const POST_END_TOLERANCE_MS = 1_500
const FORWARD_WINDOW_MS = 600_000

function pickCompressionTargetIndex(
  candidates: readonly { readonly point: RequestPoint; readonly idx: number }[],
  recTs: number,
  durationByTime?: ReadonlyMap<number, number>,
): number | undefined {
  if (candidates.length === 0) return undefined

  // 1. Prefer the exact in-flight window `[end - duration, end]` when duration
  //    is known, falling back to a slightly padded window for queue/clock skew.
  if (durationByTime !== undefined && durationByTime.size > 0) {
    let exactIdx: number | undefined
    let exactStartGap = Infinity
    let tolIdx: number | undefined
    let tolBeforeEnd = false
    let tolGap = Infinity

    for (const entry of candidates) {
      const duration = durationByTime.get(entry.point.time)
      if (duration === undefined || !Number.isFinite(duration) || duration <= 0) continue
      const start = entry.point.time - duration
      const end = entry.point.time

      if (recTs >= start && recTs <= end) {
        const startGap = Math.abs(recTs - start)
        if (startGap < exactStartGap) {
          exactStartGap = startGap
          exactIdx = entry.idx
        }
        continue
      }

      if (recTs >= start - PRE_START_TOLERANCE_MS && recTs <= end + POST_END_TOLERANCE_MS) {
        const beforeEnd = recTs <= end
        const gap = recTs < start ? start - recTs : recTs - end
        const better = tolIdx === undefined
          || (beforeEnd && !tolBeforeEnd)
          || (beforeEnd === tolBeforeEnd && gap < tolGap)
        if (better) {
          tolIdx = entry.idx
          tolBeforeEnd = beforeEnd
          tolGap = gap
        }
      }
    }

    if (exactIdx !== undefined) return exactIdx
    if (tolIdx !== undefined) return tolIdx
  }

  // 2. Without duration (or when no window matched), attach to the first request
  //    completing at or after `rec.ts` within the forward window; never snap
  //    backward onto an already-finished request.
  for (const entry of candidates) {
    const diff = entry.point.time - recTs
    if (diff >= -POST_END_TOLERANCE_MS && diff <= FORWARD_WINDOW_MS) {
      return entry.idx
    }
  }
  return undefined
}

/**
 * Attach first-time request-image compression markers (`kind === 'compressed'`)
 * onto raw per-request trend points (time-ascending) before bucketing so every
 * trend view (time or sequence) renders anchors and tooltip details accurately.
 */
export function attachImageCompressionsToRequestPoints(
  points: readonly RequestPoint[],
  records: readonly ImageCompressionLogRecord[],
  durationByTime?: ReadonlyMap<number, number>,
): RequestPoint[] {
  if (points.length === 0 || records.length === 0) return [...points]
  const firstOnly = records.filter(rec => rec.kind === 'compressed')
  if (firstOnly.length === 0) return [...points]

  const out = points.map(point => ({ ...point }))
  const nonAuxIndices = out
    .map((point, idx) => ({ point, idx }))
    .filter(entry => entry.point.isAux !== true)
  const candidates = nonAuxIndices.length > 0
    ? nonAuxIndices
    : out.map((point, idx) => ({ point, idx }))

  for (const rec of firstOnly) {
    const chosenIdx = pickCompressionTargetIndex(candidates, rec.ts, durationByTime)
    if (chosenIdx === undefined) continue
    const target = out[chosenIdx]!
    const existing = target.imageCompressions ?? []
    if (existing.some(item => item.attachmentId === rec.attachmentId)) continue
    out[chosenIdx] = {
      ...target,
      imageCompressions: [...existing, toCompressionMarker(rec)],
    }
  }
  return out
}

function emptySourceStats(): GlobalImageCompressionSourceStats {
  return {
    compressedCount: 0,
    reusedCount: 0,
    firstSavedBytes: 0,
    reusedSavedBytes: 0,
    totalSavedBytes: 0,
  }
}

/**
 * Aggregate global request-image compression savings, reuse ratio, and
 * `user` vs `tool` source split filtered by the active date range, optional
 * project session subset, and optional model filter.
 */
export function buildGlobalImageCompressionOverview(
  records: readonly ImageCompressionLogRecord[],
  options: {
    from?: string
    to?: string
    model?: string
    projectSessionIds?: ReadonlySet<string>
  } = {},
): GlobalImageCompressionOverview {
  const { from, to, model, projectSessionIds } = options
  const modelFilter = model !== undefined && model.trim() !== '' ? model.trim().toLowerCase() : undefined

  let compressedCount = 0
  let reusedCount = 0
  let firstSavedBytes = 0
  let reusedSavedBytes = 0
  const sessions = new Set<string>()
  const bySource = {
    user: emptySourceStats(),
    tool: emptySourceStats(),
  }

  for (const rec of records) {
    if (from !== undefined && rec.day < from) continue
    if (to !== undefined && rec.day > to) continue
    if (projectSessionIds !== undefined && !projectSessionIds.has(rec.sessionId)) continue
    if (modelFilter !== undefined) {
      const recModel = rec.model?.toLowerCase() ?? ''
      if (recModel === '' || !recModel.includes(modelFilter)) continue
    }

    sessions.add(rec.sessionId)
    const saved = Math.max(0, Number.isFinite(rec.savedBytes) ? rec.savedBytes : 0)
    const bucket = rec.source === 'tool' ? bySource.tool : bySource.user
    if (rec.kind === 'reused') {
      reusedCount += 1
      reusedSavedBytes += saved
      bucket.reusedCount += 1
      bucket.reusedSavedBytes += saved
    } else {
      compressedCount += 1
      firstSavedBytes += saved
      bucket.compressedCount += 1
      bucket.firstSavedBytes += saved
    }
    bucket.totalSavedBytes = bucket.firstSavedBytes + bucket.reusedSavedBytes
  }

  const totalOps = compressedCount + reusedCount
  return {
    compressedCount,
    reusedCount,
    reuseRatio: totalOps > 0 ? reusedCount / totalOps : null,
    firstSavedBytes,
    reusedSavedBytes,
    totalSavedBytes: firstSavedBytes + reusedSavedBytes,
    sessionCount: sessions.size,
    bySource,
  }
}
