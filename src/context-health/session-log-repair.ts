/**
 * Targeted, idempotent startup repair for legacy DSH session logs affected by
 * the historical bug where `token-usage/image-compressed` was appended via
 * `session.append(..., { ignorable: true })` and the host silently stripped the
 * `ignorable` envelope marker.
 *
 * Uses the plugin's own `image-compressions.jsonl` ledger to locate candidate
 * session ids (zero full-disk scan when empty), mutates ONLY offending JSONL
 * lines to add `"ignorable": true`, leaves every other line byte-for-byte
 * unchanged, backs up each modified file once to `.pre-ignorable-repair.bak`,
 * and swaps atomically via same-directory temp file + `rename`.
 *
 * @module token-usage/context-health/session-log-repair
 */

import { constants } from 'node:fs'
import { copyFile, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import * as zlib from 'node:zlib'
import { consoleLogger, type LoggerLike } from '../log.ts'
import type { ImageCompressionLog } from './image-compression-log.ts'
import { IMAGE_COMPRESSED_EVENT_TYPE } from './request-image-compression.ts'

/** Backup suffix written once before repairing a damaged session log file. */
export const IGNORABLE_REPAIR_BACKUP_SUFFIX = '.pre-ignorable-repair.bak'

const CANDIDATE_LOG_FILES = ['session.v4.jsonl.zstd', 'session.v4.jsonl'] as const
const ZSTD_MAGIC = 0xFD2FB528
const ZSTD_SKIPPABLE_MAGIC_MASK = 0xFFFFFFF0
const ZSTD_SKIPPABLE_MAGIC_BASE = 0x184D2A50

type ZstdDecompress = (input: zlib.InputType) => Promise<Buffer>
type ZstdCompress = (input: zlib.InputType, options?: Record<string, unknown>) => Promise<Buffer>

/**
 * Split a concatenated RFC 8878 Zstandard byte stream into individual frame
 * slices (skipping skippable frames). Node 22's single-shot `zlib.zstdDecompress`
 * stops after the first frame, so DSH's append-framed `.jsonl.zstd` logs MUST
 * be split and decompressed frame by frame to stay compatible across Node 22–26.
 */
export function splitZstdFrames(buf: Buffer): readonly Buffer[] | undefined {
  if (buf.length === 0) return []
  const frames: Buffer[] = []
  let offset = 0
  while (offset < buf.length) {
    if (offset + 4 > buf.length) return undefined
    const magic = buf.readUInt32LE(offset)
    if ((magic & ZSTD_SKIPPABLE_MAGIC_MASK) === ZSTD_SKIPPABLE_MAGIC_BASE) {
      if (offset + 8 > buf.length) return undefined
      const skipSize = buf.readUInt32LE(offset + 4)
      offset += 8 + skipSize
      if (offset > buf.length) return undefined
      continue
    }
    if (magic !== ZSTD_MAGIC) return undefined
    const start = offset
    offset += 4
    if (offset >= buf.length) return undefined
    const descriptor = buf.readUInt8(offset++)
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictFlag = descriptor & 3
    const dictBytes = dictFlag === 3 ? 4 : dictFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : (1 << contentSizeFlag)
    offset += (singleSegment ? 0 : 1) + dictBytes + contentSizeBytes
    if (offset > buf.length) return undefined
    for (;;) {
      if (offset + 3 > buf.length) return undefined
      const blockHeader = buf.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      if (blockType === 3) return undefined
      const blockSize = blockHeader >>> 3
      offset += blockType === 1 ? 1 : blockSize
      if (offset > buf.length) return undefined
      if (lastBlock) break
    }
    if (checksum) {
      offset += 4
      if (offset > buf.length) return undefined
    }
    frames.push(buf.subarray(start, offset))
  }
  return frames
}

/** Decompress a single- or multi-frame Zstandard buffer across all Node 22+ runtimes. */
export async function decompressZstdMultiFrame(
  buf: Buffer,
  rawDecompress: ZstdDecompress,
): Promise<Buffer> {
  const frames = splitZstdFrames(buf)
  if (frames === undefined) {
    return rawDecompress(buf)
  }
  if (frames.length === 0) {
    return Buffer.alloc(0)
  }
  if (frames.length === 1) {
    return rawDecompress(frames[0]!)
  }
  const chunks: Buffer[] = []
  for (const frame of frames) {
    chunks.push(await rawDecompress(frame))
  }
  return Buffer.concat(chunks)
}

function resolveZstdTransforms(): { decompress: ZstdDecompress; compress: ZstdCompress } | undefined {
  const mod = zlib as unknown as {
    zstdDecompress?: (buf: zlib.InputType, cb: (err: Error | null, res: Buffer) => void) => void
    zstdCompress?: (
      buf: zlib.InputType,
      options: Record<string, unknown>,
      cb: (err: Error | null, res: Buffer) => void,
    ) => void
  }
  if (typeof mod.zstdDecompress !== 'function' || typeof mod.zstdCompress !== 'function') {
    return undefined
  }
  const checksumFlag = (zlib.constants as Record<string, unknown>)['ZSTD_c_checksumFlag']
  const compressOptions = typeof checksumFlag === 'number'
    ? { params: { [checksumFlag]: 1 } }
    : undefined
  const rawDecompress = promisify(mod.zstdDecompress) as ZstdDecompress
  const rawCompress = promisify(mod.zstdCompress) as ZstdCompress
  return {
    decompress: (input: zlib.InputType) => {
      const buf = Buffer.isBuffer(input) ? input : Buffer.from(input as Uint8Array)
      return decompressZstdMultiFrame(buf, rawDecompress)
    },
    compress: (input: zlib.InputType) => (
      compressOptions !== undefined ? rawCompress(input, compressOptions) : rawCompress(input)
    ),
  }
}

/**
 * Re-encode a patched JSONL session log into DSH's multi-frame Zstandard layout:
 * frame 1 MUST contain strictly the single header line ending in `\n`
 * (`assertIndependentHeaderFrame` in `@deepseek-ai/dsh-session-persistence-jsonl`),
 * followed by a checksummed frame carrying the remaining event lines.
 */
async function encodeZstdSessionLog(text: string, compress: ZstdCompress): Promise<Buffer> {
  const headerEnd = text.indexOf('\n')
  if (headerEnd === -1) {
    return compress(Buffer.from(`${text}\n`, 'utf8'))
  }
  const headerSlice = text.slice(0, headerEnd + 1)
  const restSlice = text.slice(headerEnd + 1)
  const headerFrame = await compress(Buffer.from(headerSlice, 'utf8'))
  if (restSlice.length === 0) return headerFrame
  const normalizedRest = restSlice.endsWith('\n') ? restSlice : `${restSlice}\n`
  const eventsFrame = await compress(Buffer.from(normalizedRest, 'utf8'))
  return Buffer.concat([headerFrame, eventsFrame])
}

function isSafeSessionSegment(sessionId: string): boolean {
  return sessionId !== ''
    && sessionId !== '.'
    && sessionId !== '..'
    && !sessionId.includes('/')
    && !sessionId.includes('\\')
    && !sessionId.includes('\0')
}

export interface RepairLegacySessionLogsResult {
  readonly scanned: number
  readonly repaired: number
  readonly repairedEvents: number
}

export interface RepairLegacySessionLogsOptions {
  /** Plugin ledger listing sessions that previously recorded image compression. */
  readonly compressionLog: Pick<ImageCompressionLog, 'readAll'>
  /** Optional DSH home directory override (defaults to `process.env.DSH_HOME || ~/.dsh`). */
  readonly dshHome?: string
  /** Optional direct `sessions` directory override (defaults to `<dshHome>/sessions`). */
  readonly sessionsDir?: string
  /** Optional diagnostic logger. */
  readonly logger?: Pick<LoggerLike, 'info' | 'warn'>
}

interface PatchJsonlResult {
  readonly text: string
  readonly repairedEvents: number
}

function patchImageCompressedLines(raw: string): PatchJsonlResult {
  if (!raw.includes(IMAGE_COMPRESSED_EVENT_TYPE)) {
    return { text: raw, repairedEvents: 0 }
  }
  // Split while preserving exact line separators (`\n`, `\r\n`, and trailing newline absence).
  const parts = raw.split(/(\r?\n)/)
  let repairedEvents = 0
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i]!
    if (line === '' || !line.includes(IMAGE_COMPRESSED_EVENT_TYPE)) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
    const obj = parsed as Record<string, unknown>
    if (obj['type'] !== IMAGE_COMPRESSED_EVENT_TYPE || obj['ignorable'] === true) continue
    parts[i] = JSON.stringify({ ...obj, ignorable: true })
    repairedEvents += 1
  }
  if (repairedEvents === 0) {
    return { text: raw, repairedEvents: 0 }
  }
  return { text: parts.join(''), repairedEvents }
}

async function ensureBackupOnce(filePath: string): Promise<void> {
  const backupPath = `${filePath}${IGNORABLE_REPAIR_BACKUP_SUFFIX}`
  try {
    await copyFile(filePath, backupPath, constants.COPYFILE_EXCL)
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'EEXIST') {
      throw err
    }
  }
}

async function atomicWriteFile(filePath: string, data: Buffer): Promise<void> {
  const tmpPath = `${filePath}.repair-${String(process.pid)}-${String(Date.now())}.tmp`
  try {
    await writeFile(tmpPath, data)
    await rename(tmpPath, filePath)
  } catch (err) {
    await unlink(tmpPath).catch(() => {})
    throw err
  }
}

async function repairSingleFile(
  filePath: string,
  isZstd: boolean,
  zstd: { decompress: ZstdDecompress; compress: ZstdCompress } | undefined,
  logger: Pick<LoggerLike, 'info' | 'warn'>,
  warnedMissingZstd: { value: boolean },
): Promise<{ exists: boolean; repairedEvents: number }> {
  let rawBytes: Buffer
  try {
    rawBytes = await readFile(filePath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return { exists: false, repairedEvents: 0 }
    }
    throw err
  }

  if (isZstd && zstd === undefined) {
    if (!warnedMissingZstd.value) {
      warnedMissingZstd.value = true
      logger.warn(
        '[token-usage] node:zlib zstd support unavailable in this runtime; skipping legacy .zstd session log repair.',
      )
    }
    return { exists: true, repairedEvents: 0 }
  }

  const decoded = isZstd ? (await zstd!.decompress(rawBytes)).toString('utf8') : rawBytes.toString('utf8')
  const patched = patchImageCompressedLines(decoded)
  if (patched.repairedEvents === 0) {
    return { exists: true, repairedEvents: 0 }
  }

  await ensureBackupOnce(filePath)
  const nextBytes = isZstd
    ? await encodeZstdSessionLog(patched.text, zstd!.compress)
    : Buffer.from(patched.text, 'utf8')
  await atomicWriteFile(filePath, nextBytes)
  return { exists: true, repairedEvents: patched.repairedEvents }
}

/**
 * Scan ONLY the sessions recorded in `image-compressions.jsonl` and restore
 * `"ignorable": true` on any historical `token-usage/image-compressed` lines
 * missing that marker. Safe to run repeatedly (idempotent) and non-throwing.
 */
export async function repairLegacyImageCompressedSessionLogs(
  options: RepairLegacySessionLogsOptions,
): Promise<RepairLegacySessionLogsResult> {
  const logger = options.logger ?? consoleLogger
  let sessionIds: Set<string>
  try {
    const records = await options.compressionLog.readAll()
    sessionIds = new Set<string>()
    for (const rec of records) {
      if (isSafeSessionSegment(rec.sessionId)) {
        sessionIds.add(rec.sessionId)
      }
    }
  } catch (err) {
    logger.warn(
      `[token-usage] failed to read image compression ledger for legacy session repair: ${err instanceof Error ? err.message : String(err)}`,
    )
    return { scanned: 0, repaired: 0, repairedEvents: 0 }
  }

  if (sessionIds.size === 0) {
    return { scanned: 0, repaired: 0, repairedEvents: 0 }
  }

  const dshHome = options.dshHome ?? (process.env['DSH_HOME'] || join(homedir(), '.dsh'))
  const sessionsDir = options.sessionsDir ?? join(dshHome, 'sessions')

  let projectEntries
  try {
    projectEntries = await readdir(sessionsDir, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      logger.warn(
        `[token-usage] failed to list sessions directory "${sessionsDir}" for legacy session repair: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    return { scanned: 0, repaired: 0, repairedEvents: 0 }
  }

  const zstd = resolveZstdTransforms()
  const warnedMissingZstd = { value: false }
  let scanned = 0
  let repaired = 0
  let repairedEvents = 0

  for (const entry of projectEntries) {
    if (!entry.isDirectory()) continue
    const projectDir = join(sessionsDir, entry.name)
    for (const sessionId of sessionIds) {
      const sessionDir = join(projectDir, sessionId)
      for (const fileName of CANDIDATE_LOG_FILES) {
        const filePath = join(sessionDir, fileName)
        const isZstd = fileName.endsWith('.zstd')
        try {
          const outcome = await repairSingleFile(filePath, isZstd, zstd, logger, warnedMissingZstd)
          if (!outcome.exists) continue
          scanned += 1
          if (outcome.repairedEvents > 0) {
            repaired += 1
            repairedEvents += outcome.repairedEvents
          }
        } catch (err) {
          logger.warn(
            `[token-usage] failed to repair legacy session log "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }
    }
  }

  if (repaired > 0) {
    logger.info(
      `[token-usage] repaired ${String(repaired)} legacy session log(s) (${String(repairedEvents)} event(s)) missing ignorable marker on image-compressed events`,
    )
  }

  return { scanned, repaired, repairedEvents }
}
