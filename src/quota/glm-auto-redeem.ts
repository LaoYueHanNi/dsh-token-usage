/**
 * Automatic redemption scheduler for expiring Zhipu GLM Coding Plan reset cards.
 *
 * This is the only component in `dsh-token-usage` that mutates upstream vendor
 * account state, so every guard is enforced here:
 * - Disabled by default (`enabled: false`) until explicitly opted in by the user.
 * - Cross-process exclusive lock (`glm-auto-redeem.lock`, 3-minute stale takeover
 *   with atomic rename + token-checked release) paired with a `0o600` atomic
 *   persistent journal (`glm-auto-redeem.json`) in the plugin data directory.
 * - Mandatory fresh inventory re-read before every redemption (confirming the
 *   target `recordId` is still available) and post-redeem verification read.
 * - Monotonic clock (`performance.now()`) for refresh/retry/cache intervals;
 *   wall clock (`Date.now()`) exclusively for upstream expiry comparison and
 *   human-readable journal timestamps.
 * - Exponential backoff (`1m, 2m, 4m, 8m`) capped at 5 attempts per card
 *   (shared across instances via the journal).
 *
 * @module token-usage/quota/glm-auto-redeem
 */

import { randomUUID } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import {
  GLM_AUTO_REDEEM_BEFORE_MS,
  GLM_AUTO_REDEEM_DEFAULT_BEFORE,
  normalizeGlmAutoRedeemConfig,
  type GlmAutoRedeemConfig,
  type GlmAutoRedeemStatusView,
  type GlmResetCardItem,
  type GlmResetCardKind,
  type QuotaResetCardsSummary,
  type QuotaSnapshot,
} from '../wire.ts'
import {
  isValidHttpBaseUrl,
  pickExpiringGlmResetCard,
  useGlmResetCard,
  type ExpiringGlmResetCard,
} from './adapters/zhipu-reset-cards.ts'

/** Heartbeat cadence (ms). A quiet tick issues zero network requests. */
export const GLM_AUTO_REDEEM_HEARTBEAT_MS = 30_000
/** First inventory check delay after startup so an immediate UI poll can be adopted. */
export const GLM_AUTO_REDEEM_INITIAL_DELAY_MS = 30_000
/** Periodic inventory refresh interval when no card is due (1 hour, monotonic). */
export const GLM_AUTO_REDEEM_REFRESH_MS = 60 * 60_000
/** First retry delay after a failed attempt; doubles on each retry (1m, 2m, 4m, 8m). */
export const GLM_AUTO_REDEEM_RETRY_MIN_MS = 60_000
/** Maximum attempts per card before giving up (shared via journal). */
export const GLM_AUTO_REDEEM_MAX_ATTEMPTS = 5
/** Window during which recent uses / last failure stay visible in the UI (24h). */
export const GLM_AUTO_REDEEM_RECENT_MS = 24 * 60 * 60_000
/** Persistent journal filename under the plugin data directory. */
export const GLM_AUTO_REDEEM_JOURNAL_FILE = 'glm-auto-redeem.json'
/** Cross-process lock filename adjacent to the journal. */
export const GLM_AUTO_REDEEM_LOCK_FILE = 'glm-auto-redeem.lock'
/** Lock age threshold (3 minutes) past which an abandoned lock is taken over. */
export const GLM_AUTO_REDEEM_LOCK_STALE_MS = 3 * 60_000

const JOURNAL_VERSION = 1
const JOURNAL_KEEP = 10
const JOURNAL_KEEP_MS = 7 * 24 * 60 * 60_000
const CONFIG_CACHE_MS = 60_000
const EVERY_CARD_MS = Number.MAX_SAFE_INTEGER

/** One successful auto-redeem entry stored in the persistent journal. */
export interface GlmAutoRedeemUseEntry {
  at: number
  kind: GlmResetCardKind
  recordId: number
  expireTime: string
  provider?: string
}

/** Last failed auto-redeem attempt stored in the persistent journal. */
export interface GlmAutoRedeemErrorEntry {
  at: number
  recordId: number
  kind: GlmResetCardKind
  expireTime: string
  message: string
  attempts: number
  provider?: string
}

/** Persistent journal state. */
interface JournalState {
  uses: GlmAutoRedeemUseEntry[]
  lastError: GlmAutoRedeemErrorEntry | null
  failedAttempts: Record<string, number>
}

/** Cross-process lock handle. */
export interface GlmAutoRedeemLock {
  readonly file: string | null
  /** Acquire the lock; returns a release callback or `null` if held by another live process. */
  acquire(): (() => void) | null
}

/** Persistent journal handle. */
export interface GlmAutoRedeemJournal {
  readonly file: string | null
  uses(): readonly GlmAutoRedeemUseEntry[]
  lastError(): GlmAutoRedeemErrorEntry | null
  /** Persisted per-card failure counts keyed by `String(recordId)` across restarts. */
  failedAttempts?(): Readonly<Record<string, number>>
  /** Re-read disk when modified by another instance (single `statSync` when unchanged). */
  refresh(): void
  recordUse(entry: GlmAutoRedeemUseEntry): void
  recordError(entry: GlmAutoRedeemErrorEntry): void
}

/** One fresh GLM inventory + credential snapshot supplied by the host to the scheduler. */
export interface GlmInventoryTarget {
  provider: string
  baseUrl: string
  apiKey: string
  resetCards: QuotaResetCardsSummary | undefined
}

/** Result of one scheduler heartbeat evaluation. */
export type GlmAutoRedeemHeartbeatResult =
  | null
  | { outcome: 'disabled' }
  | { outcome: 'busy' }
  | { outcome: 'unreadable' }
  | { outcome: 'idle' }
  | { outcome: 'skipped' }
  | { outcome: 'used'; card: ExpiringGlmResetCard; verified?: boolean }
  | { outcome: 'failed'; message: string }

/** Options for {@link createGlmAutoRedeemScheduler}. */
export interface GlmAutoRedeemSchedulerOptions {
  /** Read current normalized auto-redeem config (`{ enabled, before }`). */
  getConfig: () => GlmAutoRedeemConfig | null
  /** Force a fresh upstream GLM inventory + credential read (never cached). */
  readFreshInventory: () => Promise<GlmInventoryTarget | null>
  /** Optional multi-account GLM inventory reader; when supplied, every distinct account is evaluated. */
  readFreshInventories?: () => Promise<readonly GlmInventoryTarget[]>
  /** Peek the latest cached GLM snapshot produced by UI polling (zero network). */
  peekResetCards?: () => QuotaResetCardsSummary | undefined
  /** Called after a successful redemption so cached quota snapshots refresh. */
  onRedeemed?: () => void
  /** Persistent journal (defaults to in-memory journal when omitted). */
  journal?: GlmAutoRedeemJournal
  /** Cross-process lock path, `null` to disable, or omitted to derive from `journal.file`. */
  lockFile?: string | null
  /** Optional logger for diagnostic info/warn messages. */
  logger?: { info?: (message: string) => void; warn?: (message: string) => void } | null
  /** Transport override for tests (defaults to `globalThis.fetch`). */
  fetchFn?: typeof fetch
  /** Wall-clock seam for expiry comparison and timestamps (defaults to `Date.now`). */
  now?: () => number
  /** Monotonic-clock seam for refresh/retry intervals (defaults to `performance.now`). */
  mono?: () => number
}

/** Public scheduler handle returned by {@link createGlmAutoRedeemScheduler}. */
export interface GlmAutoRedeemScheduler {
  heartbeat(): Promise<GlmAutoRedeemHeartbeatResult>
  view(resetCards: QuotaResetCardsSummary | undefined, provider?: string): GlmAutoRedeemStatusView
  decorateSnapshot(snapshot: QuotaSnapshot): QuotaSnapshot
  invalidateConfig(): void
  start(): void
  stop(): void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function briefMessage(error: unknown): string {
  const text = errorMessage(error).replace(/\s+/gu, ' ').trim()
  return text.length > 200 ? `${text.slice(0, 199)}…` : text
}

/**
 * Create a cross-process lock file using `O_EXCL` (`wx`) with stale-lock
 * takeover after {@link GLM_AUTO_REDEEM_LOCK_STALE_MS} (3 minutes) or when the
 * holder PID is no longer alive.
 */
export function createGlmAutoRedeemLock(
  file: string | null | undefined,
  warn?: ((message: string) => void) | null,
  options: { now?: () => number; isPidAlive?: (pid: number) => boolean } = {},
): GlmAutoRedeemLock {
  const target = typeof file === 'string' && file.trim() !== '' ? file.trim() : null
  const now = options.now ?? Date.now
  const isPidAlive = options.isPidAlive ?? ((pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return (error as { code?: string })?.code === 'EPERM'
    }
  })

  let warned = false
  const warnOnce = (message: string): void => {
    if (warned) return
    warned = true
    try {
      warn?.(message)
    } catch {
      // logging is best-effort
    }
  }
  const note = (message: string): void => {
    try {
      warn?.(message)
    } catch {
      // logging is best-effort
    }
  }

  const readOwner = (): { pid: number; at: number; token?: string } | null => {
    if (target === null) return null
    try {
      const parsed: unknown = JSON.parse(readFileSync(target, 'utf8'))
      if (!isRecord(parsed)) return null
      const pid = parsed['pid']
      const at = parsed['at']
      const token = parsed['token']
      if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null
      return {
        pid,
        at: typeof at === 'number' && Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY,
        ...(typeof token === 'string' ? { token } : {}),
      }
    } catch {
      return null
    }
  }

  const claimStale = (): boolean => {
    if (target === null) return false
    const trash = `${target}.${String(process.pid)}.${randomUUID()}.stale`
    try {
      renameSync(target, trash)
    } catch {
      return false
    }
    try {
      unlinkSync(trash)
    } catch {
      // stray temp file harms nothing
    }
    return true
  }

  const createLockFile = (): string => {
    if (target === null) return ''
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    const token = randomUUID()
    const temp = `${target}.${String(process.pid)}.${token}.tmp`
    const fd = openSync(temp, 'wx', 0o600)
    try {
      writeSync(fd, `${JSON.stringify({ pid: process.pid, at: now(), token })}\n`, undefined, 'utf8')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    try {
      linkSync(temp, target)
    } finally {
      try {
        unlinkSync(temp)
      } catch {
        // best-effort temp link cleanup
      }
    }
    return token
  }

  return {
    file: target,
    acquire(): (() => void) | null {
      if (target === null) return () => {}
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let token: string
        try {
          token = createLockFile()
        } catch (error) {
          if ((error as { code?: string })?.code !== 'EEXIST') {
            warnOnce(`cannot lock ${target}: ${errorMessage(error)}; continuing without cross-process lock`)
            return () => {}
          }
          const owner = readOwner()
          const age = owner !== null ? now() - owner.at : Number.POSITIVE_INFINITY
          if (owner !== null && isPidAlive(owner.pid) && age <= GLM_AUTO_REDEEM_LOCK_STALE_MS) {
            return null
          }
          note(`took over stale GLM auto-redeem lock ${target} (pid ${String(owner?.pid ?? '?')})`)
          if (!claimStale()) return null
          continue
        }
        return () => {
          const current = readOwner()
          if (current === null || current.token !== token) return
          claimStale()
        }
      }
      return null
    },
  }
}

function normalizeUses(value: unknown): GlmAutoRedeemUseEntry[] {
  if (!Array.isArray(value)) return []
  const out: GlmAutoRedeemUseEntry[] = []
  for (const raw of value) {
    if (!isRecord(raw)) continue
    const at = raw['at']
    const kind = raw['kind']
    const recordId = raw['recordId']
    const expireTime = raw['expireTime']
    const provider = typeof raw['provider'] === 'string' && raw['provider'].trim() !== ''
      ? raw['provider'].trim()
      : undefined
    if (
      typeof at === 'number'
      && Number.isFinite(at)
      && (kind === 'week' || kind === 'five-hour')
      && typeof recordId === 'number'
      && Number.isSafeInteger(recordId)
      && recordId > 0
      && typeof expireTime === 'string'
    ) {
      out.push({ at, kind, recordId, expireTime, ...(provider !== undefined ? { provider } : {}) })
    }
  }
  out.sort((left, right) => right.at - left.at)
  return out
}

function normalizeErrorEntry(raw: unknown): GlmAutoRedeemErrorEntry | null {
  if (!isRecord(raw)) return null
  const at = raw['at']
  const recordId = raw['recordId']
  const kind = raw['kind']
  const expireTime = raw['expireTime']
  const message = raw['message']
  const attempts = raw['attempts']
  const provider = typeof raw['provider'] === 'string' && raw['provider'].trim() !== ''
    ? raw['provider'].trim()
    : undefined
  if (
    typeof at !== 'number'
    || !Number.isFinite(at)
    || typeof recordId !== 'number'
    || !Number.isSafeInteger(recordId)
    || recordId <= 0
    || (kind !== 'week' && kind !== 'five-hour')
    || typeof expireTime !== 'string'
    || typeof message !== 'string'
    || typeof attempts !== 'number'
    || !Number.isInteger(attempts)
    || attempts < 1
  ) {
    return null
  }
  return { at, recordId, kind, expireTime, message, attempts, ...(provider !== undefined ? { provider } : {}) }
}

function normalizeFailedAttempts(raw: unknown, lastError: GlmAutoRedeemErrorEntry | null): Record<string, number> {
  const out: Record<string, number> = {}
  if (isRecord(raw)) {
    for (const [key, val] of Object.entries(raw)) {
      const id = Number(key)
      if (
        Number.isSafeInteger(id)
        && id > 0
        && String(id) === key
        && typeof val === 'number'
        && Number.isInteger(val)
        && val >= 1
      ) {
        out[key] = val
      }
    }
  }
  if (lastError !== null) {
    const key = String(lastError.recordId)
    out[key] = Math.max(out[key] ?? 0, lastError.attempts)
  }
  return out
}

function pruneUses(uses: GlmAutoRedeemUseEntry[]): GlmAutoRedeemUseEntry[] {
  const newest = uses[0]?.at ?? 0
  return uses.filter(entry => newest - entry.at <= JOURNAL_KEEP_MS).slice(0, JOURNAL_KEEP)
}

/**
 * Create a persistent journal (`0o600`, atomic temp-file + fsync + rename)
 * tracking recent auto-redeem successes and the last failure across restarts
 * and concurrent instances. Pass `null` for an in-memory journal (tests).
 */
export function createGlmAutoRedeemJournal(
  file: string | null | undefined,
  warn?: ((message: string) => void) | null,
): GlmAutoRedeemJournal {
  const target = typeof file === 'string' && file.trim() !== '' ? file.trim() : null
  const empty = (): JournalState => ({ uses: [], lastError: null, failedAttempts: {} })
  let stamp = ''
  let warned = false

  const warnOnce = (message: string): void => {
    if (warned) return
    warned = true
    try {
      warn?.(message)
    } catch {
      // logging is best-effort
    }
  }

  const stampOf = (): string => {
    if (target === null) return ''
    try {
      const stats = statSync(target)
      return `${String(stats.size)}@${String(stats.mtimeMs)}`
    } catch {
      return ''
    }
  }

  const load = (): JournalState => {
    if (target === null) return empty()
    stamp = stampOf()
    let text: string
    try {
      text = readFileSync(target, 'utf8')
    } catch (error) {
      if ((error as { code?: string })?.code !== 'ENOENT') {
        warnOnce(`cannot read ${target}: ${errorMessage(error)}`)
      }
      return empty()
    }
    try {
      const parsed: unknown = JSON.parse(text)
      if (!isRecord(parsed)) return empty()
      const lastError = normalizeErrorEntry(parsed['lastError'])
      return {
        uses: pruneUses(normalizeUses(parsed['uses'])),
        lastError,
        failedAttempts: normalizeFailedAttempts(parsed['failedAttempts'], lastError),
      }
    } catch (error) {
      warnOnce(`ignoring corrupt ${target}: ${errorMessage(error)}`)
      return empty()
    }
  }

  let state: JournalState = load()

  const merge = (disk: JournalState): JournalState => {
    const own = new Set(state.uses.map(use => `${String(use.recordId)}@${String(use.at)}`))
    const uses = pruneUses(
      [
        ...state.uses,
        ...disk.uses.filter(use => !own.has(`${String(use.recordId)}@${String(use.at)}`)),
      ].sort((left, right) => right.at - left.at),
    )
    const ours = state.lastError
    const theirs = disk.lastError
    const lastError = theirs !== null && (ours === null || theirs.at > ours.at) ? theirs : ours
    const failedAttempts: Record<string, number> = { ...disk.failedAttempts }
    for (const [key, count] of Object.entries(state.failedAttempts)) {
      failedAttempts[key] = Math.max(failedAttempts[key] ?? 0, count)
    }
    for (const use of uses) {
      delete failedAttempts[String(use.recordId)]
    }
    return { uses, lastError, failedAttempts }
  }

  const save = (): void => {
    if (target === null) return
    const merged = merge(load())
    state = { ...merged, lastError: state.lastError }
    let temp: string | null = null
    let fd: number | null = null
    try {
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
      temp = `${target}.${String(process.pid)}.${randomUUID()}.tmp`
      fd = openSync(temp, 'wx', 0o600)
      writeSync(
        fd,
        `${JSON.stringify({ version: JOURNAL_VERSION, savedAt: Date.now(), ...state }, null, 2)}\n`,
        undefined,
        'utf8',
      )
      fsyncSync(fd)
      closeSync(fd)
      fd = null
      renameSync(temp, target)
      temp = null
    } catch (error) {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          // descriptor is already unusable
        }
      }
      if (temp !== null) {
        try {
          rmSync(temp, { force: true })
        } catch {
          // stray temp file cleanup is best-effort
        }
      }
      warnOnce(`cannot write ${target}: ${errorMessage(error)}`)
      return
    }
    stamp = stampOf()
  }

  return {
    file: target,
    uses: () => state.uses,
    lastError: () => state.lastError,
    failedAttempts: () => state.failedAttempts,
    refresh(): void {
      if (target === null || stampOf() === stamp) return
      state = merge(load())
    },
    recordUse(entry: GlmAutoRedeemUseEntry): void {
      const others = state.uses.filter(use => use.recordId !== entry.recordId || use.at !== entry.at)
      const lastError = state.lastError !== null && state.lastError.recordId === entry.recordId
        ? null
        : state.lastError
      const failedAttempts = { ...state.failedAttempts }
      delete failedAttempts[String(entry.recordId)]
      state = { uses: pruneUses([entry, ...others]), lastError, failedAttempts }
      save()
    },
    recordError(entry: GlmAutoRedeemErrorEntry): void {
      const failedAttempts = {
        ...state.failedAttempts,
        [String(entry.recordId)]: Math.max(state.failedAttempts[String(entry.recordId)] ?? 0, entry.attempts),
      }
      state = { ...state, lastError: entry, failedAttempts }
      save()
    },
  }
}

function rowsOf(cards: QuotaResetCardsSummary | undefined): GlmResetCardItem[] {
  if (cards === undefined) return []
  return [...cards.week, ...cards.fiveHour]
}

function listsCard(cards: QuotaResetCardsSummary | undefined, recordId: number): boolean {
  return rowsOf(cards).some(row => row.recordId === recordId)
}

/**
 * Create the GLM reset-card auto-redeem scheduler.
 */
export function createGlmAutoRedeemScheduler(
  options: GlmAutoRedeemSchedulerOptions,
): GlmAutoRedeemScheduler {
  const now = options.now ?? Date.now
  const mono = options.mono ?? (options.now === undefined ? () => performance.now() : options.now)
  const journal = options.journal ?? createGlmAutoRedeemJournal(null, null)
  const logger = options.logger ?? null
  const info = (message: string): void => {
    try {
      logger?.info?.(message)
    } catch {
      // logging is best-effort
    }
  }
  const warn = (message: string): void => {
    try {
      logger?.warn?.(message)
    } catch {
      // logging is best-effort
    }
  }

  const lock: GlmAutoRedeemLock | null = options.lockFile === undefined
    ? (journal.file !== null
        ? createGlmAutoRedeemLock(join(dirname(journal.file), GLM_AUTO_REDEEM_LOCK_FILE), warn, { now })
        : null)
    : options.lockFile === null
      ? null
      : createGlmAutoRedeemLock(options.lockFile, warn, { now })

  let timer: ReturnType<typeof setInterval> | null = null
  let disposed = false
  let busy = false
  let nextRefreshAt = mono() + GLM_AUTO_REDEEM_INITIAL_DELAY_MS
  let blockedUntil = 0
  let knownInventory: QuotaResetCardsSummary | undefined
  let lastPeeked: QuotaResetCardsSummary | undefined
  let pendingUnknown: { card: ExpiringGlmResetCard; entry: GlmAutoRedeemUseEntry } | null = null
  const exhausted = new Set<number>()
  const attempts = new Map<number, { count: number; nextAt: number }>()
  let cachedConfig: GlmAutoRedeemConfig | null = null
  let cachedConfigAt = Number.NEGATIVE_INFINITY

  const readConfig = (): GlmAutoRedeemConfig | null => {
    try {
      const raw = options.getConfig()
      return raw === null ? null : normalizeGlmAutoRedeemConfig(raw)
    } catch {
      return null
    }
  }

  const cachedSettings = (): GlmAutoRedeemConfig | null => {
    const at = mono()
    if (cachedConfig === null || at - cachedConfigAt >= CONFIG_CACHE_MS || at < cachedConfigAt) {
      cachedConfig = readConfig()
      cachedConfigAt = at
    }
    return cachedConfig
  }

  const withoutExhausted = (cards: QuotaResetCardsSummary | undefined): QuotaResetCardsSummary | undefined => {
    if (cards === undefined || exhausted.size === 0) return cards
    const fiveHour = cards.fiveHour.filter(row => row.recordId === null || !exhausted.has(row.recordId))
    const week = cards.week.filter(row => row.recordId === null || !exhausted.has(row.recordId))
    return {
      ...cards,
      fiveHour,
      week,
      fiveHourCount: fiveHour.length,
      weekCount: week.length,
    }
  }

  const waitingForRetry = (recordId: number | null, monoAt: number): boolean => {
    if (recordId === null) return false
    const entry = attempts.get(recordId)
    return entry !== undefined && entry.nextAt > monoAt
  }

  const withoutRetry = (
    cards: QuotaResetCardsSummary | undefined,
    monoAt: number,
  ): QuotaResetCardsSummary | undefined => {
    if (cards === undefined || attempts.size === 0) return cards
    const fiveHour = cards.fiveHour.filter(row => !waitingForRetry(row.recordId, monoAt))
    const week = cards.week.filter(row => !waitingForRetry(row.recordId, monoAt))
    return {
      ...cards,
      fiveHour,
      week,
      fiveHourCount: fiveHour.length,
      weekCount: week.length,
    }
  }

  const forgetMissing = (cards: QuotaResetCardsSummary | undefined): void => {
    const present = new Set<number>()
    for (const row of rowsOf(cards)) {
      if (row.recordId !== null) present.add(row.recordId)
    }
    for (const recordId of [...exhausted, ...attempts.keys()]) {
      if (!present.has(recordId)) {
        exhausted.delete(recordId)
        attempts.delete(recordId)
      }
    }
  }

  const adopt = (cards: QuotaResetCardsSummary | undefined): void => {
    forgetMissing(cards)
    knownInventory = cards
  }

  const nextTriggerAt = (beforeMs: number, wallAt: number, monoAt: number): number | null => {
    const earliest = pickExpiringGlmResetCard(
      withoutRetry(withoutExhausted(knownInventory), monoAt),
      EVERY_CARD_MS,
      wallAt,
    )
    return earliest === null ? null : earliest.expireAt - beforeMs
  }

  const nextRetryAt = (): number | null => {
    let retry: number | null = null
    const elapsed = mono()
    for (const entry of attempts.values()) {
      if (entry.nextAt > elapsed && (retry === null || entry.nextAt < retry)) {
        retry = entry.nextAt
      }
    }
    return retry
  }

  const learnFromPeek = (): void => {
    if (typeof options.peekResetCards !== 'function') return
    let peeked: QuotaResetCardsSummary | undefined
    try {
      peeked = options.peekResetCards()
    } catch {
      return
    }
    if (peeked === lastPeeked) return
    lastPeeked = peeked
    if (peeked !== undefined) {
      nextRefreshAt = mono() + GLM_AUTO_REDEEM_REFRESH_MS
      adopt(peeked)
    }
  }

  const recordUse = (entry: GlmAutoRedeemUseEntry): void => {
    attempts.delete(entry.recordId)
    exhausted.delete(entry.recordId)
    journal.recordUse(entry)
    options.onRedeemed?.()
    info(
      `auto-redeemed GLM ${entry.kind === 'week' ? 'weekly' : '5-hour'} reset card (recordId=${String(entry.recordId)}, expireTime=${entry.expireTime})`,
    )
  }

  const recordFailure = (entry: GlmAutoRedeemUseEntry, message: string): void => {
    const count = (attempts.get(entry.recordId)?.count ?? 0) + 1
    const delay = GLM_AUTO_REDEEM_RETRY_MIN_MS * (2 ** (count - 1))
    attempts.set(entry.recordId, { count, nextAt: mono() + delay })
    if (count >= GLM_AUTO_REDEEM_MAX_ATTEMPTS) {
      exhausted.add(entry.recordId)
    }
    journal.recordError({ ...entry, message, attempts: count })
    warn(
      `GLM reset card ${String(entry.recordId)} auto-redeem failed (attempt ${String(count)}/${String(GLM_AUTO_REDEEM_MAX_ATTEMPTS)}): ${message}`,
    )
  }

  const readInventoriesSafe = async (): Promise<readonly GlmInventoryTarget[] | null> => {
    try {
      if (typeof options.readFreshInventories === 'function') {
        const list = await options.readFreshInventories()
        return list.length > 0 ? list : null
      }
      const single = await options.readFreshInventory()
      return single === null ? null : [single]
    } catch {
      return null
    }
  }

  const readSingleInventorySafe = async (provider?: string): Promise<GlmInventoryTarget | null> => {
    const list = await readInventoriesSafe()
    if (list === null || list.length === 0) return null
    if (provider !== undefined) {
      const found = list.find(item => item.provider === provider)
      if (found !== undefined) return found
    }
    return list[0] ?? null
  }

  const spend = async (
    target: GlmInventoryTarget,
    card: ExpiringGlmResetCard,
  ): Promise<GlmAutoRedeemHeartbeatResult> => {
    if (disposed) return { outcome: 'skipped' }
    if (!isValidHttpBaseUrl(target.baseUrl) || target.apiKey.trim() === '') {
      blockedUntil = mono() + GLM_AUTO_REDEEM_RETRY_MIN_MS
      return { outcome: 'skipped' }
    }
    // Second confirmation guard: target card must be present in the freshly-read inventory.
    if (!listsCard(target.resetCards, card.recordId)) {
      return { outcome: 'skipped' }
    }

    const entry: GlmAutoRedeemUseEntry = {
      at: now(),
      kind: card.kind,
      recordId: card.recordId,
      expireTime: card.expireTime,
      ...(target.provider !== '' ? { provider: target.provider } : {}),
    }

    let failure: unknown = null
    try {
      await useGlmResetCard({
        fetchFn: options.fetchFn ?? globalThis.fetch,
        baseUrl: target.baseUrl,
        apiKey: target.apiKey,
        card: {
          recordId: card.recordId,
          resetType: card.resetType,
          ...(card.grantType !== '' ? { grantType: card.grantType } : {}),
        },
        requestId: randomUUID(),
      })
    } catch (error) {
      failure = error
    }

    const after = disposed ? null : await readSingleInventorySafe(target.provider)
    if (after !== null) adopt(after.resetCards)

    if (failure === null) {
      recordUse(entry)
      return { outcome: 'used', card }
    }

    const message = briefMessage(failure)
    if (after !== null && !listsCard(after.resetCards, card.recordId)) {
      // Upstream spent the card before the response was lost.
      recordUse(entry)
      return { outcome: 'used', card, verified: true }
    }

    recordFailure(entry, message)
    if (after === null) {
      pendingUnknown = { card, entry }
    }
    return { outcome: 'failed', message }
  }

  const mergeResetCards = (targets: readonly GlmInventoryTarget[]): QuotaResetCardsSummary | undefined => {
    const fiveHour: GlmResetCardItem[] = []
    const week: GlmResetCardItem[] = []
    for (const target of targets) {
      if (target.resetCards === undefined) continue
      fiveHour.push(...target.resetCards.fiveHour)
      week.push(...target.resetCards.week)
    }
    if (fiveHour.length === 0 && week.length === 0) return undefined
    return {
      fiveHourCount: fiveHour.length,
      weekCount: week.length,
      fiveHour,
      week,
    }
  }

  const syncPersistedAttempts = (cards: QuotaResetCardsSummary | undefined): void => {
    const persisted = journal.failedAttempts?.() ?? {}
    for (const [key, count] of Object.entries(persisted)) {
      const id = Number(key)
      if (!Number.isSafeInteger(id) || id <= 0 || !listsCard(cards, id)) continue
      if (count >= GLM_AUTO_REDEEM_MAX_ATTEMPTS) {
        exhausted.add(id)
      } else {
        const current = attempts.get(id)
        if (current === undefined || current.count < count) {
          attempts.set(id, { count, nextAt: current?.nextAt ?? 0 })
        }
      }
    }
    const givenUp = journal.lastError()
    if (givenUp !== null && listsCard(cards, givenUp.recordId)) {
      if (givenUp.attempts >= GLM_AUTO_REDEEM_MAX_ATTEMPTS) {
        exhausted.add(givenUp.recordId)
      } else {
        const current = attempts.get(givenUp.recordId)
        if (current === undefined || current.count < givenUp.attempts) {
          attempts.set(givenUp.recordId, { count: givenUp.attempts, nextAt: current?.nextAt ?? 0 })
        }
      }
    }
  }

  const run = async (): Promise<GlmAutoRedeemHeartbeatResult> => {
    if (disposed) return { outcome: 'skipped' }
    const config = readConfig()
    if (config === null || !config.enabled) return { outcome: 'disabled' }

    journal.refresh()

    // Mandatory confirming read before any redemption decision.
    const targets = await readInventoriesSafe()
    if (disposed) return { outcome: 'skipped' }
    if (targets === null || targets.length === 0) {
      blockedUntil = mono() + GLM_AUTO_REDEEM_RETRY_MIN_MS
      return { outcome: 'unreadable' }
    }

    nextRefreshAt = mono() + GLM_AUTO_REDEEM_REFRESH_MS
    const combinedCards = mergeResetCards(targets)
    adopt(combinedCards)
    syncPersistedAttempts(combinedCards)

    if (pendingUnknown !== null) {
      const pending = pendingUnknown
      pendingUnknown = null
      if (!listsCard(combinedCards, pending.card.recordId)) {
        recordUse(pending.entry)
        return { outcome: 'used', card: pending.card, verified: true }
      }
    }

    const wallAt = now()
    const monoAt = mono()
    const beforeMs = GLM_AUTO_REDEEM_BEFORE_MS[config.before]
    for (const target of targets) {
      if (disposed) return { outcome: 'skipped' }
      const card = pickExpiringGlmResetCard(
        withoutRetry(withoutExhausted(target.resetCards), monoAt),
        beforeMs,
        wallAt,
      )
      if (card !== null) {
        return spend(target, card)
      }
    }
    return { outcome: 'idle' }
  }

  async function heartbeat(): Promise<GlmAutoRedeemHeartbeatResult> {
    if (disposed || busy) return null
    const config = cachedSettings()
    if (config === null || !config.enabled) return null
    learnFromPeek()

    const elapsed = mono()
    if (elapsed < blockedUntil) return null

    if (elapsed < nextRefreshAt) {
      const wallAt = now()
      const beforeMs = GLM_AUTO_REDEEM_BEFORE_MS[config.before]
      const triggerAt = nextTriggerAt(beforeMs, wallAt, elapsed)
      const retryAt = nextRetryAt()
      if ((triggerAt === null || wallAt < triggerAt) && (retryAt === null || elapsed < retryAt)) {
        return null
      }
    }

    busy = true
    const release = lock === null ? () => {} : lock.acquire()
    if (release === null) {
      busy = false
      return { outcome: 'busy' }
    }
    try {
      return await run()
    } finally {
      busy = false
      release()
    }
  }

  function view(resetCards: QuotaResetCardsSummary | undefined, provider?: string): GlmAutoRedeemStatusView {
    journal.refresh()
    const config = cachedSettings()
    const enabled = config?.enabled === true
    const before = config?.before ?? GLM_AUTO_REDEEM_DEFAULT_BEFORE
    const wallAt = now()
    const beforeMs = GLM_AUTO_REDEEM_BEFORE_MS[before]
    const next = enabled
      ? pickExpiringGlmResetCard(withoutExhausted(resetCards), beforeMs, wallAt)
      : null
    const matchesProvider = (entryProvider: string | undefined): boolean =>
      provider === undefined || entryProvider === undefined || entryProvider === provider
    const uses = journal.uses().filter(use =>
      wallAt - use.at < GLM_AUTO_REDEEM_RECENT_MS && matchesProvider(use.provider),
    )
    const rawFailure = journal.lastError()
    const failure = rawFailure !== null && matchesProvider(rawFailure.provider) ? rawFailure : null
    return {
      enabled,
      before,
      next: next === null
        ? null
        : {
            kind: next.kind,
            recordId: next.recordId,
            expireTime: next.expireTime,
            expireAt: next.expireAt,
          },
      used: uses.length === 0
        ? null
        : {
            count: uses.length,
            last: { at: uses[0]!.at, kind: uses[0]!.kind },
          },
      error: failure !== null && wallAt - failure.at < GLM_AUTO_REDEEM_RECENT_MS
        ? { at: failure.at, message: failure.message, recordId: failure.recordId }
        : null,
    }
  }

  function decorateSnapshot(snapshot: QuotaSnapshot): QuotaSnapshot {
    if (snapshot.adapterId !== 'zhipu-coding-plan') return snapshot
    const autoRedeem = view(snapshot.resetCards, snapshot.provider)
    if (snapshot.resetCards === undefined && autoRedeem.used === null && autoRedeem.error === null) {
      return snapshot
    }
    const base: QuotaResetCardsSummary = snapshot.resetCards ?? {
      fiveHourCount: 0,
      weekCount: 0,
      fiveHour: [],
      week: [],
    }
    return {
      ...snapshot,
      resetCards: {
        ...base,
        autoRedeem,
      },
    }
  }

  return {
    heartbeat,
    view,
    decorateSnapshot,
    invalidateConfig(): void {
      cachedConfig = null
    },
    start(): void {
      if (disposed || timer !== null) return
      timer = setInterval(() => {
        void heartbeat().catch(() => {
          // failed evaluation retries on next heartbeat
        })
      }, GLM_AUTO_REDEEM_HEARTBEAT_MS)
      timer.unref?.()
    },
    stop(): void {
      disposed = true
      if (timer === null) return
      clearInterval(timer)
      timer = null
    },
  }
}
