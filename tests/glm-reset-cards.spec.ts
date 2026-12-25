import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { zhipuAdapter } from '../src/quota/adapters/zhipu.ts'
import {
  fetchGlmResetCards,
  GLM_RESET_CARD_LIST_PATH,
  GLM_RESET_CARD_USE_PATH,
  parseGlmWallClockMs,
  pickExpiringGlmResetCard,
  usableRecordId,
  useGlmResetCard,
} from '../src/quota/adapters/zhipu-reset-cards.ts'
import {
  createGlmAutoRedeemJournal,
  createGlmAutoRedeemLock,
  createGlmAutoRedeemScheduler,
  GLM_AUTO_REDEEM_INITIAL_DELAY_MS,
  GLM_AUTO_REDEEM_JOURNAL_FILE,
  GLM_AUTO_REDEEM_LOCK_FILE,
  GLM_AUTO_REDEEM_LOCK_STALE_MS,
  GLM_AUTO_REDEEM_MAX_ATTEMPTS,
  GLM_AUTO_REDEEM_RETRY_MIN_MS,
  type GlmInventoryTarget,
} from '../src/quota/glm-auto-redeem.ts'
import { createGlmAutoRedeemConfigRoute } from '../src/quota/quota-route.ts'
import type { QuotaQueryContext } from '../src/quota/types.ts'
import { DEFAULT_GLM_AUTO_REDEEM_CONFIG, QUOTA_GLM_AUTO_REDEEM_PATH, type GlmAutoRedeemConfig, type QuotaResetCardsSummary } from '../src/wire.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-glm-reset-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup failures on Windows
    }
  }
  vi.restoreAllMocks()
})

function makeSummary(
  cards: {
    fiveHour?: Array<{ recordId: number | null; expireTime: string; grantType?: string }>
    week?: Array<{ recordId: number | null; expireTime: string; grantType?: string }>
  },
): QuotaResetCardsSummary {
  const toItem = (kind: 'five-hour' | 'week') => (row: { recordId: number | null; expireTime: string; grantType?: string }) => {
    const expireAt = parseGlmWallClockMs(row.expireTime)
    return {
      recordId: row.recordId,
      kind,
      ...(row.grantType !== undefined ? { grantType: row.grantType } : {}),
      expireTime: row.expireTime,
      ...(expireAt !== undefined ? { expireAt } : {}),
    }
  }
  const fiveHour = (cards.fiveHour ?? []).map(toItem('five-hour'))
  const week = (cards.week ?? []).map(toItem('week'))
  const all = [...week, ...fiveHour].sort((a, b) => (a.expireAt ?? 0) - (b.expireAt ?? 0))
  const earliest = all[0]
  return {
    fiveHourCount: fiveHour.length,
    weekCount: week.length,
    ...(earliest?.expireAt !== undefined ? { earliestExpireAt: earliest.expireAt } : {}),
    ...(earliest !== undefined ? { earliestExpireTime: earliest.expireTime } : {}),
    fiveHour,
    week,
  }
}

describe('GLM reset-card parsing, selection and safe redemption', () => {
  it('parses UTC+8 wall-clock timestamps and rejects impossible dates', () => {
    // 2026-12-22 10:00:00 UTC+8 === 2026-12-22 02:00:00 UTC
    expect(parseGlmWallClockMs('2026-12-22 10:00:00')).toBe(Date.UTC(2026, 11, 22, 2, 0, 0))
    expect(parseGlmWallClockMs('2026-02-31 10:00:00')).toBeUndefined()
    expect(parseGlmWallClockMs('not-a-date')).toBeUndefined()
  })

  it('validates recordId strictly as positive safe integers', () => {
    expect(usableRecordId(42)).toBe(42)
    expect(usableRecordId('108')).toBe(108)
    expect(usableRecordId(0)).toBeNull()
    expect(usableRecordId(-5)).toBeNull()
    expect(usableRecordId(1.5)).toBeNull()
    expect(usableRecordId(null)).toBeNull()
    expect(usableRecordId(undefined)).toBeNull()
    expect(usableRecordId('')).toBeNull()
  })

  it('prefers weekly card on equal expiry and skips cards without a valid recordId', () => {
    const now = Date.UTC(2026, 11, 22, 1, 56, 0) // 09:56:00 UTC+8
    const summary = makeSummary({
      fiveHour: [
        { recordId: null, expireTime: '2026-12-22 09:57:00' }, // earliest, but missing id → skipped
        { recordId: 101, expireTime: '2026-12-22 10:00:00' },
      ],
      week: [
        { recordId: 202, expireTime: '2026-12-22 10:00:00', grantType: 'ACTIVITY' },
      ],
    })
    const picked = pickExpiringGlmResetCard(summary, 5 * 60_000, now)
    expect(picked).not.toBeNull()
    expect(picked?.kind).toBe('week')
    expect(picked?.resetType).toBe('WEEK')
    expect(picked?.recordId).toBe(202)
    expect(picked?.grantType).toBe('ACTIVITY')
  })

  it('picks earliest expiring card when expiries differ and ignores cards outside lead window', () => {
    const now = Date.UTC(2026, 11, 22, 1, 0, 0) // 09:00:00 UTC+8
    const summary = makeSummary({
      fiveHour: [{ recordId: 11, expireTime: '2026-12-22 09:04:00' }],
      week: [{ recordId: 22, expireTime: '2026-12-22 09:05:00' }],
    })
    // Outside 3m lead → none
    expect(pickExpiringGlmResetCard(summary, 3 * 60_000, now)).toBeNull()
    // Inside 5m lead → 5-hour expires 1m earlier than weekly
    const picked = pickExpiringGlmResetCard(summary, 5 * 60_000, now)
    expect(picked?.recordId).toBe(11)
    expect(picked?.resetType).toBe('FIVE_HOUR')
  })

  it('parses ISO-8601 timestamps with offsets/ms and skips already-expired cards', () => {
    expect(parseGlmWallClockMs('2026-12-22T01:05:00.000Z')).toBe(Date.UTC(2026, 11, 22, 1, 5, 0))
    expect(parseGlmWallClockMs('2026-12-22 09:05:00.500')).toBe(Date.UTC(2026, 11, 22, 1, 5, 0, 500))

    const now = Date.UTC(2026, 11, 22, 1, 5, 0) // 09:05:00 UTC+8
    const summary = makeSummary({
      fiveHour: [{ recordId: 11, expireTime: '2026-12-22 09:04:59' }], // already expired
      week: [{ recordId: 22, expireTime: '2026-12-22 09:07:00' }],
    })
    const picked = pickExpiringGlmResetCard(summary, 5 * 60_000, now)
    expect(picked?.recordId).toBe(22)
  })

  it('refuses to call upstream when recordId is missing or non-positive', async () => {
    const fetchFn = vi.fn()
    for (const badId of [undefined, null, 0, -1, 1.5, 'abc']) {
      await expect(useGlmResetCard({
        fetchFn: fetchFn as unknown as typeof fetch,
        baseUrl: 'https://open.bigmodel.cn',
        apiKey: 'secret-key',
        card: { recordId: badId, resetType: 'WEEK' },
        requestId: 'req-1',
      })).rejects.toThrow(/recordId/iu)
    }
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('sends Bearer-less authorization header and explicit recordId, and redacts key on error', async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = []
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      })
      return Response.json({ success: true, code: 200, data: { ok: true } })
    })

    await useGlmResetCard({
      fetchFn: fetchFn as unknown as typeof fetch,
      baseUrl: 'https://open.bigmodel.cn',
      apiKey: 'Bearer sk-zhipu-secret',
      card: { recordId: 303, resetType: 'WEEK', grantType: 'GRANT' },
      requestId: 'req-uuid',
    })

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe(`https://open.bigmodel.cn${GLM_RESET_CARD_USE_PATH}`)
    expect(calls[0]?.headers['authorization']).toBe('sk-zhipu-secret')
    expect(calls[0]?.body).toEqual({
      targetType: 'PERSONAL',
      resetType: 'WEEK',
      recordId: 303,
      grantType: 'GRANT',
      requestId: 'req-uuid',
    })

    // Business error containing API key must be redacted
    const failFetch = vi.fn(async () => Response.json({
      success: false,
      code: 400,
      msg: 'invalid token sk-zhipu-secret rejected',
    }))
    await expect(useGlmResetCard({
      fetchFn: failFetch as unknown as typeof fetch,
      baseUrl: 'https://open.bigmodel.cn',
      apiKey: 'sk-zhipu-secret',
      card: { recordId: 303, resetType: 'FIVE_HOUR' },
      requestId: 'req-uuid-2',
    })).rejects.toThrow(/\[REDACTED\]/u)
  })

  it('degrades silently when reset-card inventory endpoint fails without affecting main quota', async () => {
    const fetchFn = vi.fn(async (url: string | URL | Request) => {
      const href = String(url)
      if (href.includes(GLM_RESET_CARD_LIST_PATH)) {
        return new Response('Internal Server Error', { status: 500 })
      }
      return Response.json({
        data: {
          level: 'Pro',
          limits: [
            { type: 'TOKENS_LIMIT', unit: 3, percentage: 25, nextResetTime: 1_780_000_000_000 },
            { type: 'TOKENS_LIMIT', unit: 6, percentage: 10, nextResetTime: 1_780_400_000_000 },
          ],
        },
      })
    })
    const ctx: QuotaQueryContext = {
      provider: 'zai-coding-cn',
      apiKey: 'sk-zhipu',
      fetchFn: fetchFn as unknown as typeof fetch,
    }
    const result = await zhipuAdapter.query(ctx)
    expect(result.planTier).toBe('Pro')
    expect(result.windows).toHaveLength(2)
    expect(result.resetCards).toBeUndefined()
  })

  it('attaches sorted available reset cards from zhipuAdapter.query', async () => {
    const fetchFn = vi.fn(async (url: string | URL | Request) => {
      const href = String(url)
      if (href.includes(GLM_RESET_CARD_LIST_PATH)) {
        return Response.json({
          success: true,
          data: {
            fiveHourResets: [
              { recordId: 10, available: false, expireTime: '2026-12-22 08:00:00' },
              { recordId: 12, available: true, expireTime: '2026-12-22 12:00:00' },
              { recordId: 11, available: true, expireTime: '2026-12-22 10:00:00' },
            ],
            weekResets: [
              { recordId: 21, available: true, expireTime: '2026-12-22 09:30:00', grantType: 'COMP' },
            ],
          },
        })
      }
      return Response.json({
        data: {
          level: 'Max',
          limits: [{ type: 'TOKENS_LIMIT', unit: 3, percentage: 50, nextResetTime: 1_780_000_000_000 }],
        },
      })
    })
    const result = await zhipuAdapter.query({
      provider: 'zai-coding-cn',
      apiKey: 'sk-zhipu',
      fetchFn: fetchFn as unknown as typeof fetch,
    })
    expect(result.resetCards?.fiveHourCount).toBe(2)
    expect(result.resetCards?.weekCount).toBe(1)
    expect(result.resetCards?.fiveHour.map(c => c.recordId)).toEqual([11, 12])
    expect(result.resetCards?.week.map(c => c.recordId)).toEqual([21])
    expect(result.resetCards?.earliestExpireTime).toBe('2026-12-22 09:30:00')
  })

  it('returns undefined from fetchGlmResetCards on network exception', async () => {
    const fetchFn = vi.fn(async () => { throw new Error('ECONNRESET') })
    const summary = await fetchGlmResetCards(
      { apiKey: 'sk-zhipu', fetchFn: fetchFn as unknown as typeof fetch },
      'https://open.bigmodel.cn',
    )
    expect(summary).toBeUndefined()
  })
})

describe('GLM auto-redeem lock contention and stale takeover', () => {
  it('blocks concurrent contender while holder is alive and within 3-minute stale window', () => {
    const dir = makeTempDir()
    const lockFile = join(dir, GLM_AUTO_REDEEM_LOCK_FILE)
    let wallNow = 1_000_000

    const lockA = createGlmAutoRedeemLock(lockFile, null, { now: () => wallNow, isPidAlive: () => true })
    const lockB = createGlmAutoRedeemLock(lockFile, null, { now: () => wallNow, isPidAlive: () => true })

    const releaseA = lockA.acquire()
    expect(releaseA).not.toBeNull()

    // Within 3 minutes: lockB is blocked
    wallNow += GLM_AUTO_REDEEM_LOCK_STALE_MS - 1000
    expect(lockB.acquire()).toBeNull()

    // Past 3 minutes: lockB takes over the stale lock
    wallNow += 2000
    const releaseB = lockB.acquire()
    expect(releaseB).not.toBeNull()

    // Stale holder releasing must NOT remove lockB's lock
    releaseA!()
    const lockC = createGlmAutoRedeemLock(lockFile, null, { now: () => wallNow, isPidAlive: () => true })
    expect(lockC.acquire()).toBeNull()

    // Real holder releasing unlocks cleanly
    releaseB!()
    const releaseC = lockC.acquire()
    expect(releaseC).not.toBeNull()
    releaseC!()
  })

  it('takes over immediately when lock owner PID is dead', () => {
    const dir = makeTempDir()
    const lockFile = join(dir, GLM_AUTO_REDEEM_LOCK_FILE)
    writeFileSync(lockFile, JSON.stringify({ pid: 999_999, at: Date.now(), token: 'dead-token' }))

    const lock = createGlmAutoRedeemLock(lockFile, null, {
      isPidAlive: pid => pid === process.pid,
    })
    const release = lock.acquire()
    expect(release).not.toBeNull()
    release!()
  })
})

describe('GLM auto-redeem scheduler, journal, backoff and second-confirm', () => {
  it('does nothing while disabled by default', async () => {
    const readFreshInventory = vi.fn()
    const scheduler = createGlmAutoRedeemScheduler({
      getConfig: () => ({ ...DEFAULT_GLM_AUTO_REDEEM_CONFIG }),
      readFreshInventory,
    })
    expect(await scheduler.heartbeat()).toBeNull()
    expect(readFreshInventory).not.toHaveBeenCalled()
  })

  it('performs confirming read, redeems expiring card, persists journal and decorates snapshot', async () => {
    const dir = makeTempDir()
    const journalPath = join(dir, GLM_AUTO_REDEEM_JOURNAL_FILE)
    const journal = createGlmAutoRedeemJournal(journalPath)

    const wallNow = Date.UTC(2026, 11, 22, 1, 57, 0) // 09:57:00 UTC+8
    let monoNow = 0
    let inventory: QuotaResetCardsSummary | undefined = makeSummary({
      week: [{ recordId: 501, expireTime: '2026-12-22 10:00:00' }],
    })
    const useCalls: number[] = []
    const onRedeemed = vi.fn()

    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { recordId: number }
      useCalls.push(body.recordId)
      inventory = undefined
      return Response.json({ success: true, code: 200, data: {} })
    })

    const readFreshInventory = vi.fn(async (): Promise<GlmInventoryTarget> => ({
      provider: 'zai-coding-cn',
      baseUrl: 'https://open.bigmodel.cn',
      apiKey: 'sk-zhipu',
      resetCards: inventory,
    }))

    const scheduler = createGlmAutoRedeemScheduler({
      getConfig: () => ({ enabled: true, before: '5m' }),
      readFreshInventory,
      onRedeemed,
      journal,
      fetchFn: fetchFn as unknown as typeof fetch,
      now: () => wallNow,
      mono: () => monoNow,
    })

    // Advance monotonic clock past initial delay
    monoNow += GLM_AUTO_REDEEM_INITIAL_DELAY_MS
    const outcome = await scheduler.heartbeat()
    expect(outcome).toMatchObject({ outcome: 'used', card: { recordId: 501, kind: 'week' } })
    expect(useCalls).toEqual([501])
    // 1 confirming read + 1 post-redeem verification read
    expect(readFreshInventory).toHaveBeenCalledTimes(2)
    expect(onRedeemed).toHaveBeenCalledTimes(1)

    // Journal persisted to disk
    const persisted = JSON.parse(readFileSync(journalPath, 'utf8')) as { uses: Array<{ recordId: number }> }
    expect(persisted.uses[0]?.recordId).toBe(501)

    // Decorated snapshot carries recent use even when inventory is now empty
    const decorated = scheduler.decorateSnapshot({
      status: 'ok',
      provider: 'zai-coding-cn',
      adapterId: 'zhipu-coding-plan',
      fetchedAt: wallNow,
      intervalSec: 60,
      windows: [{ tier: 'five_hour', usedPercent: 0 }],
    })
    expect(decorated.resetCards?.autoRedeem?.used?.count).toBe(1)
    expect(decorated.resetCards?.autoRedeem?.used?.last.kind).toBe('week')
  })

  it('retries with exponential backoff on monotonic clock and stops after 5 attempts', async () => {
    const dir = makeTempDir()
    const journal = createGlmAutoRedeemJournal(join(dir, GLM_AUTO_REDEEM_JOURNAL_FILE))
    let wallNow = Date.UTC(2026, 11, 22, 1, 57, 0)
    let monoNow = 0

    const inventory = makeSummary({
      fiveHour: [{ recordId: 777, expireTime: '2026-12-22 10:00:00' }],
    })
    const fetchFn = vi.fn(async () => Response.json({ success: false, code: 500, msg: 'upstream busy' }))

    const scheduler = createGlmAutoRedeemScheduler({
      getConfig: () => ({ enabled: true, before: '5m' }),
      readFreshInventory: async () => ({
        provider: 'zai-coding-cn',
        baseUrl: 'https://open.bigmodel.cn',
        apiKey: 'sk-zhipu',
        resetCards: inventory,
      }),
      journal,
      fetchFn: fetchFn as unknown as typeof fetch,
      now: () => wallNow,
      mono: () => monoNow,
    })

    // Attempt 1
    monoNow += GLM_AUTO_REDEEM_INITIAL_DELAY_MS
    expect(await scheduler.heartbeat()).toMatchObject({ outcome: 'failed' })
    expect(fetchFn).toHaveBeenCalledTimes(1)

    // Roll wall clock backward — monotonic retry schedule must remain unaffected
    wallNow -= 10_000
    monoNow += GLM_AUTO_REDEEM_RETRY_MIN_MS - 1_000
    expect(await scheduler.heartbeat()).toBeNull()
    expect(fetchFn).toHaveBeenCalledTimes(1)

    // Attempts 2..5 at exponential backoff intervals: 1m, 2m, 4m, 8m
    const expectedDelays = [1, 2, 4, 8].map(mult => mult * GLM_AUTO_REDEEM_RETRY_MIN_MS)
    for (let i = 0; i < expectedDelays.length; i += 1) {
      monoNow += expectedDelays[i]! + 1_000
      const res = await scheduler.heartbeat()
      expect(res).toMatchObject({ outcome: 'failed' })
      expect(fetchFn).toHaveBeenCalledTimes(i + 2)
    }

    expect(fetchFn).toHaveBeenCalledTimes(GLM_AUTO_REDEEM_MAX_ATTEMPTS)

    // After 5 failures, card is exhausted and never retried again even after long wait
    monoNow += 24 * 60 * 60_000
    const afterCap = await scheduler.heartbeat()
    expect(afterCap).toEqual({ outcome: 'idle' })
    expect(fetchFn).toHaveBeenCalledTimes(GLM_AUTO_REDEEM_MAX_ATTEMPTS)
  })

  it('marks card as used when redeem throws on network but verification read shows card gone', async () => {
    const wallNow = Date.UTC(2026, 11, 22, 1, 57, 0)
    let monoNow = 0
    let inventory: QuotaResetCardsSummary | undefined = makeSummary({
      fiveHour: [{ recordId: 888, expireTime: '2026-12-22 10:00:00' }],
    })

    const fetchFn = vi.fn(async () => {
      // Simulate upstream spending the card before response drops
      inventory = undefined
      throw new Error('socket hang up')
    })

    const scheduler = createGlmAutoRedeemScheduler({
      getConfig: () => ({ enabled: true, before: '5m' }),
      readFreshInventory: async () => ({
        provider: 'zai-coding-cn',
        baseUrl: 'https://open.bigmodel.cn',
        apiKey: 'sk-zhipu',
        resetCards: inventory,
      }),
      fetchFn: fetchFn as unknown as typeof fetch,
      now: () => wallNow,
      mono: () => monoNow,
    })

    monoNow += GLM_AUTO_REDEEM_INITIAL_DELAY_MS
    const outcome = await scheduler.heartbeat()
    expect(outcome).toMatchObject({ outcome: 'used', verified: true, card: { recordId: 888 } })
  })
})

describe('GLM auto-redeem config route', () => {
  it('validates PUT payload and serves GET/PUT', async () => {
    let stored: GlmAutoRedeemConfig = { ...DEFAULT_GLM_AUTO_REDEEM_CONFIG }
    const route = createGlmAutoRedeemConfigRoute({
      getConfig: async () => ({ status: 'ok', settingsWritable: true, config: stored }),
      saveConfig: async (next) => {
        stored = next
        return { status: 'ok', settingsWritable: true, config: stored }
      },
    })

    const runReq = async (method: string, body?: string) => {
      let status = 0
      let raw = ''
      const chunks = body !== undefined ? [Buffer.from(body, 'utf8')] : []
      const req = {
        method,
        url: QUOTA_GLM_AUTO_REDEEM_PATH,
        headers: { host: 'localhost:3000', origin: 'http://localhost:3000' },
        [Symbol.asyncIterator]: async function* () {
          for (const chunk of chunks) yield chunk
        },
      }
      const res = {
        writeHead(code: number) { status = code },
        end(data?: string) { raw = data ?? '' },
      }
      await route.handler(req as never, res as never)
      return { status, body: raw ? JSON.parse(raw) as unknown : null }
    }

    const getRes = await runReq('GET')
    expect(getRes.status).toBe(200)
    expect(getRes.body).toEqual({ status: 'ok', settingsWritable: true, config: { enabled: false, before: '5m' } })

    const badRes = await runReq('PUT', JSON.stringify({ enabled: true, before: '99h' }))
    expect(badRes.status).toBe(400)

    const putRes = await runReq('PUT', JSON.stringify({ enabled: true, before: '6h' }))
    expect(putRes.status).toBe(200)
    expect(putRes.body).toEqual({ status: 'ok', settingsWritable: true, config: { enabled: true, before: '6h' } })
  })
})
