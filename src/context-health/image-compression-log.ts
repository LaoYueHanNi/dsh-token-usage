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

import { appendFile, mkdir, readFile, stat } from 'node:fs/promises'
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

interface LedgerFileStat {
  readonly ino: number
  readonly size: number
  readonly mtimeMs: number
}

function statSignatureOf(st: { ino: number; size: number; mtimeMs: number }): LedgerFileStat {
  return {
    ino: st.ino,
    size: st.size,
    mtimeMs: st.mtimeMs,
  }
}

function statSignatureEquals(left: LedgerFileStat | undefined, right: LedgerFileStat | undefined): boolean {
  return left !== undefined
    && right !== undefined
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs
}

/**
 * Directory-aware, serialized append-only JSONL ledger under
 * `<dataDir>/image-compressions.jsonl` with an in-memory record cache and
 * per-session index validated by lightweight `stat()` signatures (`ino`,
 * `size`, `mtimeMs`). Safe across directory relocations, concurrent calls,
 * and external writes; disk errors are logged and swallowed so telemetry
 * never blocks model requests.
 */
export class ImageCompressionLog {
  private writeChain: Promise<void> = Promise.resolve()
  private readonly logger: LoggerLike
  private cachedDir: string | undefined
  private cachedState: 'missing' | 'loaded' | undefined
  private cachedStat: LedgerFileStat | undefined
  private cachedRecords: ImageCompressionLogRecord[] = []
  private cachedBySession = new Map<string, ImageCompressionLogRecord[]>()
  private inFlightLoad: {
    readonly dir: string
    readonly sig: LedgerFileStat
    readonly promise: Promise<readonly ImageCompressionLogRecord[]>
  } | undefined
  private mutationEpoch = 0

  constructor(
    private readonly currentDir: () => string,
    logger?: LoggerLike,
  ) {
    this.logger = logger ?? consoleLogger
  }

  /** Clear in-memory cache (directory relocation or invalidation). */
  clear(): void {
    this.mutationEpoch += 1
    this.cachedDir = undefined
    this.cachedState = undefined
    this.cachedStat = undefined
    this.cachedRecords = []
    this.cachedBySession.clear()
    this.inFlightLoad = undefined
  }

  private resetForDir(dir: string): void {
    this.cachedDir = dir
    this.cachedState = undefined
    this.cachedStat = undefined
    this.cachedRecords = []
    this.cachedBySession.clear()
    this.inFlightLoad = undefined
  }

  private indexRecord(record: ImageCompressionLogRecord): void {
    this.cachedRecords.push(record)
    let bucket = this.cachedBySession.get(record.sessionId)
    if (bucket === undefined) {
      bucket = []
      this.cachedBySession.set(record.sessionId, bucket)
    }
    bucket.push(record)
  }

  /** Enqueue one record for append-only persistence. */
  append(record: ImageCompressionLogRecord): Promise<void> {
    const copy: ImageCompressionLogRecord = { ...record }
    const line = `${JSON.stringify(copy)}\n`
    const lineBytes = Buffer.byteLength(line, 'utf8')
    const next = this.writeChain.then(async () => {
      try {
        const dir = this.currentDir()
        const path = join(dir, IMAGE_COMPRESSIONS_FILE)
        await mkdir(dir, { recursive: true })
        await appendFile(path, line, 'utf8')
        this.mutationEpoch += 1
        if (this.cachedDir === dir && this.cachedState !== undefined) {
          const st = await stat(path).catch(() => undefined)
          if (st !== undefined) {
            const nextSig = statSignatureOf(st)
            if (this.cachedState === 'missing' && nextSig.size === lineBytes) {
              this.cachedState = 'loaded'
              this.cachedStat = nextSig
              this.cachedRecords = []
              this.cachedBySession.clear()
              this.indexRecord(copy)
            } else if (
              this.cachedState === 'loaded'
              && this.cachedStat !== undefined
              && nextSig.ino === this.cachedStat.ino
              && nextSig.size === this.cachedStat.size + lineBytes
            ) {
              this.cachedStat = nextSig
              this.indexRecord(copy)
            } else {
              // Concurrent external write or truncation: force a clean reload on next read.
              this.cachedState = undefined
              this.cachedStat = undefined
              this.cachedRecords = []
              this.cachedBySession.clear()
            }
          } else {
            this.cachedState = undefined
            this.cachedStat = undefined
            this.cachedRecords = []
            this.cachedBySession.clear()
          }
        }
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

  private async ensureLoaded(): Promise<readonly ImageCompressionLogRecord[]> {
    await this.writeChain.catch(() => {})
    const dir = this.currentDir()
    if (this.cachedDir !== dir) {
      this.resetForDir(dir)
    }
    const path = join(dir, IMAGE_COMPRESSIONS_FILE)
    let st: { ino: number; size: number; mtimeMs: number }
    try {
      st = await stat(path)
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        if (this.cachedDir === dir) {
          this.cachedState = 'missing'
          this.cachedStat = undefined
          this.cachedRecords = []
          this.cachedBySession.clear()
        }
        return []
      }
      this.logger.warn(
        `[token-usage-context-health] failed to read ${IMAGE_COMPRESSIONS_FILE}: ${err instanceof Error ? err.message : String(err)}`,
      )
      return []
    }

    const sig = statSignatureOf(st)
    if (
      this.cachedDir === dir
      && this.cachedState === 'loaded'
      && statSignatureEquals(this.cachedStat, sig)
    ) {
      return this.cachedRecords
    }

    if (
      this.inFlightLoad !== undefined
      && this.inFlightLoad.dir === dir
      && statSignatureEquals(this.inFlightLoad.sig, sig)
    ) {
      return this.inFlightLoad.promise
    }

    const epochAtStart = this.mutationEpoch
    const loadTask = (async (): Promise<readonly ImageCompressionLogRecord[]> => {
      let raw: string
      try {
        raw = await readFile(path, 'utf8')
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
          if (this.cachedDir === dir && this.mutationEpoch === epochAtStart) {
            this.cachedState = 'missing'
            this.cachedStat = undefined
            this.cachedRecords = []
            this.cachedBySession.clear()
          }
          return []
        }
        this.logger.warn(
          `[token-usage-context-health] failed to read ${IMAGE_COMPRESSIONS_FILE}: ${err instanceof Error ? err.message : String(err)}`,
        )
        return []
      }
      const out: ImageCompressionLogRecord[] = []
      const bySession = new Map<string, ImageCompressionLogRecord[]>()
      for (const line of raw.split('\n')) {
        const record = parseLine(line)
        if (record !== undefined) {
          out.push(record)
          let bucket = bySession.get(record.sessionId)
          if (bucket === undefined) {
            bucket = []
            bySession.set(record.sessionId, bucket)
          }
          bucket.push(record)
        }
      }
      if (this.cachedDir === dir && this.mutationEpoch === epochAtStart) {
        this.cachedState = 'loaded'
        this.cachedStat = sig
        this.cachedRecords = out
        this.cachedBySession = bySession
      }
      return out
    })()

    const entry = { dir, sig, promise: loadTask }
    this.inFlightLoad = entry
    void loadTask.finally(() => {
      if (this.inFlightLoad === entry) {
        this.inFlightLoad = undefined
      }
    })
    return loadTask
  }

  /** Read all valid compression records in append order. */
  async readAll(): Promise<readonly ImageCompressionLogRecord[]> {
    const records = await this.ensureLoaded()
    return records.slice()
  }

  /** Read all compression records belonging to the given session ids. */
  async readForSessions(sessionIds: readonly string[]): Promise<readonly ImageCompressionLogRecord[]> {
    if (sessionIds.length === 0) return []
    const dirBefore = this.currentDir()
    const records = await this.ensureLoaded()
    if (
      sessionIds.length === 1
      && this.cachedDir === dirBefore
      && this.cachedState === 'loaded'
      && records === this.cachedRecords
    ) {
      const bucket = this.cachedBySession.get(sessionIds[0]!)
      return bucket !== undefined ? bucket.slice() : []
    }
    const wanted = new Set(sessionIds)
    return records.filter(rec => wanted.has(rec.sessionId))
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
