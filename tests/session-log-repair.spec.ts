import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as zlib from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import * as dshSession from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import {
  IGNORABLE_REPAIR_BACKUP_SUFFIX,
  repairLegacyImageCompressedSessionLogs,
  splitZstdFrames,
} from '../src/context-health/session-log-repair.ts'
import type { ImageCompressionLogRecord } from '../src/context-health/image-compression-log.ts'
import { IMAGE_COMPRESSED_EVENT_TYPE } from '../src/context-health/request-image-compression.ts'

function makeLedgerRecord(sessionId: string): ImageCompressionLogRecord {
  return {
    ts: 1_700_000_000_000,
    day: '2026-12-19',
    sessionId,
    attachmentId: 'sha256:img-1',
    variantId: 'var-1',
    source: 'user',
    preset: 'balanced',
    originalWidth: 2560,
    originalHeight: 1440,
    originalBytes: 1_200_000,
    compressedWidth: 1280,
    compressedHeight: 720,
    compressedBytes: 120_000,
    savedBytes: 1_080_000,
    mediaType: 'image/jpeg',
    kind: 'compressed',
  }
}

const KNOWN_TYPES: ReadonlySet<string> = (
  dshSession as unknown as { KNOWN_SESSION_EVENT_TYPES?: ReadonlySet<string> }
).KNOWN_SESSION_EVENT_TYPES ?? new Set(['user/message', 'assistant/message'])

function hostWouldRejectLog(events: readonly { type: string; ignorable?: boolean }[]): boolean {
  return events.some(e => !KNOWN_TYPES.has(e.type) && e.ignorable !== true)
}

function buildLegacySessionLines(sessionId: string, withIgnorable: boolean): { headerLine: string; eventLines: string[] } {
  const buildHeaderFn = (
    dshSession as unknown as {
      buildSessionHeader?: (id: SessionId, opts: { createdAt: number }) => unknown
    }
  ).buildSessionHeader
  const header = typeof buildHeaderFn === 'function'
    ? buildHeaderFn(sessionId as SessionId, { createdAt: 1_700_000_000_000 })
    : { version: 4, sessionId, createdAt: 1_700_000_000_000 }
  const headerLine = JSON.stringify(header)
  const userLine = JSON.stringify({
    seq: 0,
    time: 1_700_000_000_001,
    type: 'user/message',
    data: {
      id: 'm-1',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'hello' }],
    },
  })
  const badObj: Record<string, unknown> = {
    seq: 1,
    time: 1_700_000_000_002,
    type: IMAGE_COMPRESSED_EVENT_TYPE,
    data: {
      attachmentId: 'sha256:img-1',
      variantId: 'var-1',
      source: 'user',
      preset: 'balanced',
      originalWidth: 2560,
      originalHeight: 1440,
      originalBytes: 1_200_000,
      compressedWidth: 1280,
      compressedHeight: 720,
      compressedBytes: 120_000,
      mediaType: 'image/jpeg',
    },
  }
  if (withIgnorable) {
    badObj['ignorable'] = true
  }
  const imgLine = JSON.stringify(badObj)
  const assistantLine = JSON.stringify({
    seq: 2,
    time: 1_700_000_000_003,
    type: 'assistant/message',
    data: {
      turn: 0,
      step: 0,
      stream: [],
      message: {
        id: 'm-2',
        role: 'assistant',
        source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
        content: [{ type: 'text', text: 'hi' }],
      },
    },
  })
  return { headerLine, eventLines: [userLine, imgLine, assistantLine] }
}

describe('repairLegacyImageCompressedSessionLogs', () => {
  it('performs zero disk scans when the image compression ledger is empty', async () => {
    const missingSessionsDir = join(tmpdir(), `dsh-nonexistent-sessions-${String(Date.now())}`)
    const info = vi.fn()
    const warn = vi.fn()

    const result = await repairLegacyImageCompressedSessionLogs({
      compressionLog: { readAll: async () => [] },
      sessionsDir: missingSessionsDir,
      logger: { info, warn },
    })

    expect(result).toEqual({ scanned: 0, repaired: 0, repairedEvents: 0 })
    expect(info).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })

  it('repairs legacy session.v4.jsonl.zstd atomically, creates backup, preserves untouched lines verbatim, passes checkSessionLog, and is idempotent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-repair-zstd-'))
    const sessionsDir = join(root, 'sessions')
    const sessionId = 'sess-broken-1'
    const sessionDir = join(sessionsDir, 'proj-alpha', sessionId)
    const logPath = join(sessionDir, 'session.v4.jsonl.zstd')
    const backupPath = `${logPath}${IGNORABLE_REPAIR_BACKUP_SUFFIX}`
    const info = vi.fn()
    const warn = vi.fn()

    try {
      await mkdir(sessionDir, { recursive: true })
      const { headerLine, eventLines } = buildLegacySessionLines(sessionId, false)
      const originalEvents = eventLines.map(line => JSON.parse(line) as { type: string; ignorable?: boolean })
      // Confirm the fixture triggers the exact host rejection condition before repair.
      expect(hostWouldRejectLog(originalEvents)).toBe(true)

      // Multi-frame DSH `.jsonl.zstd` fixture (frame 1 = header, frame 2 = events)
      // to cover Node 22 where single-shot zstdDecompress stops after frame 1.
      const compressed = Buffer.concat([
        zlib.zstdCompressSync(Buffer.from(`${headerLine}\n`, 'utf8')),
        zlib.zstdCompressSync(Buffer.from(`${eventLines.join('\n')}\n`, 'utf8')),
      ])
      await writeFile(logPath, compressed)

      const first = await repairLegacyImageCompressedSessionLogs({
        compressionLog: { readAll: async () => [makeLedgerRecord(sessionId)] },
        sessionsDir,
        logger: { info, warn },
      })

      expect(first).toEqual({ scanned: 1, repaired: 1, repairedEvents: 1 })
      expect(warn).not.toHaveBeenCalled()
      expect(info).toHaveBeenCalledTimes(1)
      expect(info.mock.calls[0]?.[0]).toContain('repaired 1 legacy session log(s)')

      // Original bytes backed up verbatim.
      expect(existsSync(backupPath)).toBe(true)
      expect(await readFile(backupPath)).toEqual(compressed)

      // Repaired file MUST use DSH's multi-frame checksummed Zstd layout:
      // frame 1 = single header line ending in `\n` (`assertIndependentHeaderFrame`).
      const repairedBytes = await readFile(logPath)
      const ZSTD_MAGIC = 0xFD2FB528
      const frames: Array<{ start: number; end: number; checksum: boolean }> = []
      let offset = 0
      while (offset < repairedBytes.length) {
        const start = offset
        expect(repairedBytes.readUInt32LE(offset)).toBe(ZSTD_MAGIC)
        offset += 4
        const descriptor = repairedBytes.readUInt8(offset++)
        const contentSizeFlag = descriptor >>> 6
        const singleSegment = (descriptor & 32) !== 0
        const checksum = (descriptor & 4) !== 0
        const dictFlag = descriptor & 3
        const dictBytes = dictFlag === 3 ? 4 : dictFlag
        const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : (1 << contentSizeFlag)
        offset += (singleSegment ? 0 : 1) + dictBytes + contentSizeBytes
        for (;;) {
          const blockHeader = repairedBytes.readUIntLE(offset, 3)
          offset += 3
          const lastBlock = (blockHeader & 1) !== 0
          const blockType = (blockHeader >>> 1) & 3
          const blockSize = blockHeader >>> 3
          offset += blockType === 1 ? 1 : blockSize
          if (lastBlock) break
        }
        if (checksum) offset += 4
        frames.push({ start, end: offset, checksum })
      }
      expect(frames).toHaveLength(2)
      expect(frames.every(f => f.checksum)).toBe(true)
      const frame1Text = zlib.zstdDecompressSync(repairedBytes.subarray(frames[0]!.start, frames[0]!.end)).toString('utf8')
      expect(frame1Text).toBe(`${headerLine}\n`)
      expect(frame1Text.indexOf('\n')).toBe(frame1Text.length - 1)

      // Repaired file decompresses cleanly across all frames (Node 22 & 26), preserves untouched lines byte-for-byte, and ends with `\n`.
      const splitFrames = splitZstdFrames(repairedBytes)
      expect(splitFrames).toHaveLength(2)
      const repairedRaw = Buffer.concat(
        splitFrames!.map(frame => zlib.zstdDecompressSync(frame)),
      ).toString('utf8')
      expect(repairedRaw.endsWith('\n')).toBe(true)
      const repairedLines = repairedRaw.slice(0, -1).split('\n')
      expect(repairedLines).toHaveLength(4)
      expect(repairedLines[0]).toBe(headerLine)
      expect(repairedLines[1]).toBe(eventLines[0])
      expect(repairedLines[3]).toBe(eventLines[2])

      const parsedHeader = JSON.parse(repairedLines[0]!) as Record<string, unknown>
      const parsedEvents = repairedLines.slice(1).map(l => JSON.parse(l) as SessionEvent)
      expect(parsedEvents[1]).toMatchObject({
        seq: 1,
        type: IMAGE_COMPRESSED_EVENT_TYPE,
        ignorable: true,
      })
      expect(hostWouldRejectLog(parsedEvents as unknown as readonly { type: string; ignorable?: boolean }[])).toBe(false)

      // Must pass @deepseek-ai/dsh-session's strict `checkSessionLog` when available (DSH 0.3.x+).
      const checkLogFn = (
        dshSession as unknown as {
          checkSessionLog?: (
            id: SessionId,
            header: unknown,
            events: readonly SessionEvent[],
            opts: undefined,
            mode: 'restore',
          ) => { events: readonly SessionEvent[] }
        }
      ).checkSessionLog
      if (typeof checkLogFn === 'function') {
        const checked = checkLogFn(sessionId as SessionId, parsedHeader, parsedEvents, undefined, 'restore')
        expect(checked.events).toHaveLength(3)
      }

      // Second run is strictly idempotent.
      const second = await repairLegacyImageCompressedSessionLogs({
        compressionLog: { readAll: async () => [makeLedgerRecord(sessionId)] },
        sessionsDir,
        logger: { info, warn },
      })
      expect(second).toEqual({ scanned: 1, repaired: 0, repairedEvents: 0 })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('does not touch disk or create backup for healthy sessions that already carry ignorable: true', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-repair-healthy-'))
    const sessionsDir = join(root, 'sessions')
    const sessionId = 'sess-healthy-1'
    const sessionDir = join(sessionsDir, 'proj-beta', sessionId)
    const logPath = join(sessionDir, 'session.v4.jsonl')
    const backupPath = `${logPath}${IGNORABLE_REPAIR_BACKUP_SUFFIX}`
    const info = vi.fn()
    const warn = vi.fn()

    try {
      await mkdir(sessionDir, { recursive: true })
      const { headerLine, eventLines } = buildLegacySessionLines(sessionId, true)
      const content = [headerLine, ...eventLines].join('\n')
      await writeFile(logPath, content, 'utf8')

      const result = await repairLegacyImageCompressedSessionLogs({
        compressionLog: { readAll: async () => [makeLedgerRecord(sessionId)] },
        sessionsDir,
        logger: { info, warn },
      })

      expect(result).toEqual({ scanned: 1, repaired: 0, repairedEvents: 0 })
      expect(existsSync(backupPath)).toBe(false)
      expect(await readFile(logPath, 'utf8')).toBe(content)
      expect(info).not.toHaveBeenCalled()
      expect(warn).not.toHaveBeenCalled()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
