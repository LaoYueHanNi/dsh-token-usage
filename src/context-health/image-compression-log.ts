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
    const dir = this.currentDir()
    const path = join(dir, IMAGE_COMPRESSIONS_FILE)
    const line = `${JSON.stringify(record)}\n`
    const next = this.writeChain.then(async () => {
      try {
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

  /** Flush pending writes (primarily for tests). */
  flush(): Promise<void> {
    return this.writeChain
  }

  /** Read all valid compression records in append order. */
  async readAll(): Promise<readonly ImageCompressionLogRecord[]> {
    await this.writeChain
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
