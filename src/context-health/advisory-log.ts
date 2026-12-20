/**
 * Persistent append-only ledger (`<dataDir>/context-advisories.jsonl`) for
 * active-compaction advisories and explicit model decisions (`compact_context`
 * / `defer_compaction` / silent ignore).
 *
 * Kept strictly separate from billing `usage-*.jsonl` shards so advisory
 * telemetry never pollutes token/cost accounting or rollups. Subsequent
 * updates for the same `id` (e.g. `pending` -> `accepted` -> `succeeded` with
 * `savedTokens`) append a newer JSONL line and fold by `id` on read.
 *
 * @module token-usage/context-health/advisory-log
 */

import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { consoleLogger, type LoggerLike } from '../log.ts'
import type { SessionMeta } from '../session-meta.ts'
import type {
  ContextAdvisoryCompactionStatus,
  ContextAdvisoryLevel,
  ContextAdvisoryOutcome,
  GlobalAdvisoryOverview,
  GlobalAdvisoryRow,
  RequestAdvisoryMarker,
  RequestAdvisoryView,
  RequestDetailView,
  RequestPoint,
} from '../wire.ts'

/** File name under `<dataDir>` storing active-compaction interaction records. */
export const CONTEXT_ADVISORIES_FILE = 'context-advisories.jsonl'

const MAX_GLOBAL_ADVISORY_ROWS = 200

/** Durable record persisted in `context-advisories.jsonl`. */
export interface ContextAdvisoryRecord {
  id: string
  sessionId: string
  /** Wall time (epoch ms) when the advisory was emitted (or proactive call occurred). */
  ts: number
  /** Local date key `YYYY-MM-DD` derived from `ts` for fast day-range filtering. */
  day: string
  step: number
  model?: string
  level: ContextAdvisoryLevel
  triggerReason: string
  occupancyPct: number
  activeTokens: number
  outcome: ContextAdvisoryOutcome
  decisionAt?: number
  reason?: string
  retainMode?: 'normal' | 'aggressive'
  cooldownSteps?: number
  compactionStatus?: ContextAdvisoryCompactionStatus
  tokensBefore?: number
  tokensAfter?: number
  savedTokens?: number
  proactive?: true
}

/** Local `YYYY-MM-DD` key matching `stats.ts` day bucketing. */
export function localDayKeyOf(time: number): string {
  const date = new Date(time)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${String(date.getFullYear())}-${month}-${day}`
}

function isValidLevel(value: unknown): value is ContextAdvisoryLevel {
  return value === 'warn' || value === 'critical'
}

function isValidOutcome(value: unknown): value is ContextAdvisoryOutcome {
  return value === 'pending'
    || value === 'accepted'
    || value === 'declined'
    || value === 'ignored'
    || value === 'turn-ended'
    || value === 'advisory-only'
}

function isValidCompactionStatus(value: unknown): value is ContextAdvisoryCompactionStatus {
  return value === 'scheduled'
    || value === 'succeeded'
    || value === 'failed'
    || value === 'skipped'
}

function parseAdvisoryLine(raw: string): ContextAdvisoryRecord | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const obj = parsed as Record<string, unknown>
  if (
    typeof obj['id'] !== 'string' || obj['id'] === ''
    || typeof obj['sessionId'] !== 'string' || obj['sessionId'] === ''
    || typeof obj['ts'] !== 'number' || !Number.isFinite(obj['ts'])
    || !isValidLevel(obj['level'])
    || typeof obj['triggerReason'] !== 'string' || obj['triggerReason'] === ''
    || !isValidOutcome(obj['outcome'])
  ) {
    return undefined
  }
  const ts = Math.round(obj['ts'])
  const day = typeof obj['day'] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(obj['day'])
    ? obj['day']
    : localDayKeyOf(ts)
  const step = typeof obj['step'] === 'number' && Number.isFinite(obj['step']) ? Math.max(0, Math.round(obj['step'])) : 0
  const occupancyPct = typeof obj['occupancyPct'] === 'number' && Number.isFinite(obj['occupancyPct'])
    ? Math.max(0, Math.round(obj['occupancyPct']))
    : 0
  const activeTokens = typeof obj['activeTokens'] === 'number' && Number.isFinite(obj['activeTokens'])
    ? Math.max(0, Math.round(obj['activeTokens']))
    : 0
  const rec: ContextAdvisoryRecord = {
    id: obj['id'],
    sessionId: obj['sessionId'],
    ts,
    day,
    step,
    level: obj['level'],
    triggerReason: obj['triggerReason'],
    occupancyPct,
    activeTokens,
    outcome: obj['outcome'],
  }
  if (typeof obj['model'] === 'string' && obj['model'] !== '') rec.model = obj['model']
  if (typeof obj['decisionAt'] === 'number' && Number.isFinite(obj['decisionAt'])) rec.decisionAt = Math.round(obj['decisionAt'])
  if (typeof obj['reason'] === 'string' && obj['reason'].trim() !== '') rec.reason = obj['reason'].trim()
  if (obj['retainMode'] === 'normal' || obj['retainMode'] === 'aggressive') rec.retainMode = obj['retainMode']
  if (typeof obj['cooldownSteps'] === 'number' && Number.isFinite(obj['cooldownSteps']) && obj['cooldownSteps'] >= 0) {
    rec.cooldownSteps = Math.round(obj['cooldownSteps'])
  }
  if (isValidCompactionStatus(obj['compactionStatus'])) rec.compactionStatus = obj['compactionStatus']
  if (typeof obj['tokensBefore'] === 'number' && Number.isFinite(obj['tokensBefore']) && obj['tokensBefore'] >= 0) {
    rec.tokensBefore = Math.round(obj['tokensBefore'])
  }
  if (typeof obj['tokensAfter'] === 'number' && Number.isFinite(obj['tokensAfter']) && obj['tokensAfter'] >= 0) {
    rec.tokensAfter = Math.round(obj['tokensAfter'])
  }
  if (typeof obj['savedTokens'] === 'number' && Number.isFinite(obj['savedTokens']) && obj['savedTokens'] >= 0) {
    rec.savedTokens = Math.round(obj['savedTokens'])
  }
  if (obj['proactive'] === true) rec.proactive = true
  return rec
}

/**
 * Directory-aware, serialized append-only store with an in-memory folded map
 * keyed by advisory `id`. Safe across directory relocations and concurrent calls.
 */
export class ContextAdvisoryLog {
  private readonly logger: LoggerLike
  private cachedDir: string | undefined
  private byId = new Map<string, ContextAdvisoryRecord>()
  private loaded = false
  private loadPromise: Promise<void> | undefined
  private writeChain: Promise<void> = Promise.resolve()

  constructor(
    private readonly currentDir: () => string,
    logger: LoggerLike = consoleLogger,
  ) {
    this.logger = logger
  }

  /** Clear in-memory cache (directory relocation or invalidation). */
  clear(): void {
    this.cachedDir = undefined
    this.byId.clear()
    this.loaded = false
    this.loadPromise = undefined
  }

  private async ensureLoaded(): Promise<void> {
    await this.writeChain.catch(() => {})
    const dir = this.currentDir()
    if (this.cachedDir !== dir) {
      this.cachedDir = dir
      this.byId.clear()
      this.loaded = false
      this.loadPromise = undefined
    }
    if (this.loaded) return
    if (this.loadPromise !== undefined) return this.loadPromise
    const targetDir = dir
    this.loadPromise = (async () => {
      const file = join(targetDir, CONTEXT_ADVISORIES_FILE)
      let content: string
      try {
        content = await readFile(file, 'utf8')
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          if (this.cachedDir === targetDir) this.loaded = true
          return
        }
        this.logger.warn('[token-usage-context-health] failed to read context-advisories.jsonl:', error)
        if (this.cachedDir === targetDir) this.loaded = true
        return
      }
      if (this.cachedDir !== targetDir) return
      const loadedMap = new Map<string, ContextAdvisoryRecord>()
      for (const line of content.split('\n')) {
        const parsed = parseAdvisoryLine(line)
        if (parsed !== undefined) {
          loadedMap.set(parsed.id, parsed)
        }
      }
      // Preserve any newer in-memory records written while the initial disk load was in flight.
      for (const [id, rec] of this.byId) {
        loadedMap.set(id, rec)
      }
      this.byId = loadedMap
      this.loaded = true
    })().finally(() => {
      if (this.cachedDir === targetDir) this.loadPromise = undefined
    })
    return this.loadPromise
  }

  /** Record or update one advisory lifecycle snapshot (sync in-memory + serialized disk append). */
  upsert(record: ContextAdvisoryRecord): Promise<void> {
    const dir = this.currentDir()
    if (this.cachedDir !== dir) {
      this.cachedDir = dir
      this.byId.clear()
      this.loaded = false
      this.loadPromise = undefined
    }
    const copy: ContextAdvisoryRecord = { ...record }
    this.byId.set(copy.id, copy)
    const line = `${JSON.stringify(copy)}\n`
    const next = this.writeChain.then(async () => {
      try {
        const targetDir = this.currentDir()
        const file = join(targetDir, CONTEXT_ADVISORIES_FILE)
        await mkdir(targetDir, { recursive: true })
        await appendFile(file, line, 'utf8')
      } catch (error: unknown) {
        this.logger.warn('[token-usage-context-health] failed to persist advisory record:', error)
      }
    })
    this.writeChain = next.catch(() => {})
    return next
  }

  /** Wait for any pending disk writes to settle (used by tests, relocation, and clean shutdown). */
  async flush(): Promise<void> {
    await this.writeChain.catch(() => {})
  }

  /** Read all folded advisory records ordered by `ts` ascending. */
  async readAll(): Promise<readonly ContextAdvisoryRecord[]> {
    await this.ensureLoaded()
    return [...this.byId.values()].sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1))
  }

  /** Read folded advisory records for one session (or set of sessions), ordered by `ts` ascending. */
  async readForSessions(sessionIds: readonly string[]): Promise<readonly ContextAdvisoryRecord[]> {
    if (sessionIds.length === 0) return []
    await this.ensureLoaded()
    const set = new Set(sessionIds)
    const out: ContextAdvisoryRecord[] = []
    for (const rec of this.byId.values()) {
      if (set.has(rec.sessionId)) out.push(rec)
    }
    return out.sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1))
  }
}

/** Convert a durable advisory record to a compact inline view for `RequestPool`. */
export function toRequestAdvisoryView(rec: ContextAdvisoryRecord): RequestAdvisoryView {
  return {
    id: rec.id,
    ts: rec.ts,
    level: rec.level,
    triggerReason: rec.triggerReason,
    occupancyPct: rec.occupancyPct,
    activeTokens: rec.activeTokens,
    outcome: rec.outcome,
    ...(rec.reason !== undefined ? { reason: rec.reason } : {}),
    ...(rec.retainMode !== undefined ? { retainMode: rec.retainMode } : {}),
    ...(rec.cooldownSteps !== undefined ? { cooldownSteps: rec.cooldownSteps } : {}),
    ...(rec.compactionStatus !== undefined ? { compactionStatus: rec.compactionStatus } : {}),
    ...(rec.savedTokens !== undefined ? { savedTokens: rec.savedTokens } : {}),
    ...(rec.proactive === true ? { proactive: true } : {}),
  }
}

/** Convert a durable advisory record to a compact baseline marker for `TrendChart`. */
export function toRequestAdvisoryMarker(rec: ContextAdvisoryRecord): RequestAdvisoryMarker {
  return {
    id: rec.id,
    ts: rec.ts,
    level: rec.level,
    triggerReason: rec.triggerReason,
    occupancyPct: rec.occupancyPct,
    outcome: rec.outcome,
    ...(rec.reason !== undefined ? { reason: rec.reason } : {}),
    ...(rec.savedTokens !== undefined ? { savedTokens: rec.savedTokens } : {}),
  }
}

/**
 * Attach advisory interactions onto the corresponding main-request rows inside
 * `RequestPool` by anchoring each advisory timestamp `ts` to the earliest main
 * request whose `orderAt` starts at/after `ts - 1500ms` (with a bounded
 * fallback to the nearest main request within 60s when only `recordTime` exists).
 */
export function attachAdvisoriesToRequestDetails(
  items: readonly RequestDetailView[],
  advisories: readonly ContextAdvisoryRecord[],
): RequestDetailView[] {
  if (items.length === 0 || advisories.length === 0) return [...items]
  const out = items.map(item => ({ ...item }))

  // Main requests sorted chronologically (ascending) for deterministic matching.
  const mainIndices = out
    .map((item, idx) => ({ item, idx }))
    .filter(entry => entry.item.kind === 'request')
    .sort((a, b) => a.item.orderAt - b.item.orderAt)

  if (mainIndices.length === 0) return out

  for (const adv of advisories) {
    let bestIdx: number | undefined
    const sameSession = mainIndices.filter(entry => entry.item.sessionId === adv.sessionId)
    if (sameSession.length === 0) continue

    // Primary match: first main request starting right after the pre-step advisory.
    for (const entry of sameSession) {
      const anchor = entry.item.startedAt ?? entry.item.orderAt
      if (anchor >= adv.ts - 1_500 && anchor - adv.ts <= 180_000 && out[entry.idx]!.advisory === undefined) {
        bestIdx = entry.idx
        break
      }
    }
    // Fallback for recordTime-only rows (settlement time is after startedAt):
    // pick the closest unassigned main request within 180s.
    if (bestIdx === undefined) {
      let bestDelta = Infinity
      for (const entry of sameSession) {
        if (out[entry.idx]!.advisory !== undefined) continue
        const delta = Math.abs(entry.item.orderAt - adv.ts)
        if (delta <= 180_000 && delta < bestDelta) {
          bestDelta = delta
          bestIdx = entry.idx
        }
      }
    }
    if (bestIdx !== undefined) {
      out[bestIdx] = {
        ...out[bestIdx]!,
        advisory: toRequestAdvisoryView(adv),
      }
    }
  }
  return out
}

/**
 * Attach advisory markers onto raw per-request trend points (time-ascending)
 * before bucketing/sequencing so every trend view (time or sequence) renders
 * baseline markers and tooltips accurately.
 */
export function attachAdvisoriesToRequestPoints(
  points: readonly RequestPoint[],
  advisories: readonly ContextAdvisoryRecord[],
): RequestPoint[] {
  if (points.length === 0 || advisories.length === 0) return [...points]
  const out = points.map(point => ({ ...point }))
  const nonAuxIndices = out
    .map((point, idx) => ({ point, idx }))
    .filter(entry => entry.point.isAux !== true)

  const candidates = nonAuxIndices.length > 0
    ? nonAuxIndices
    : out.map((point, idx) => ({ point, idx }))

  for (const adv of advisories) {
    let chosenIdx = candidates[candidates.length - 1]!.idx
    let bestDelta = Infinity
    for (const entry of candidates) {
      // Prefer the first point at or after advisory timestamp; fall back to nearest.
      const diff = entry.point.time - adv.ts
      if (diff >= -1_500 && diff <= 180_000) {
        chosenIdx = entry.idx
        bestDelta = Math.abs(diff)
        break
      }
      const abs = Math.abs(diff)
      if (abs < bestDelta) {
        bestDelta = abs
        chosenIdx = entry.idx
      }
    }
    if (bestDelta > 600_000) continue
    const target = out[chosenIdx]!
    const marker = toRequestAdvisoryMarker(adv)
    out[chosenIdx] = {
      ...target,
      advisories: target.advisories !== undefined ? [...target.advisories, marker] : [marker],
    }
  }
  return out
}

/**
 * Build the global Context Checkup advisory overview filtered by the active
 * day range, optional project session subset, and optional model filter.
 */
export function buildGlobalAdvisoryOverview(
  records: readonly ContextAdvisoryRecord[],
  options: {
    from?: string
    to?: string
    model?: string
    projectSessionIds?: ReadonlySet<string>
    meta?: ReadonlyMap<string, SessionMeta> | Readonly<Record<string, SessionMeta>>
  } = {},
): GlobalAdvisoryOverview {
  const { from, to, model, projectSessionIds, meta } = options
  const filtered: ContextAdvisoryRecord[] = []
  for (const rec of records) {
    if (from !== undefined && rec.day < from) continue
    if (to !== undefined && rec.day > to) continue
    if (projectSessionIds !== undefined && !projectSessionIds.has(rec.sessionId)) continue
    if (model !== undefined && model !== '' && rec.model !== model) continue
    filtered.push(rec)
  }

  let warnCount = 0
  let criticalCount = 0
  let accepted = 0
  let declined = 0
  let ignored = 0
  let turnEnded = 0
  let advisoryOnly = 0
  let pending = 0
  let totalSavedTokens = 0

  for (const rec of filtered) {
    if (rec.level === 'critical') criticalCount += 1
    else warnCount += 1
    switch (rec.outcome) {
      case 'accepted':
        accepted += 1
        break
      case 'declined':
        declined += 1
        break
      case 'ignored':
        ignored += 1
        break
      case 'turn-ended':
        turnEnded += 1
        break
      case 'advisory-only':
        advisoryOnly += 1
        break
      case 'pending':
        pending += 1
        break
    }
    if (typeof rec.savedTokens === 'number' && rec.savedTokens > 0) {
      totalSavedTokens += rec.savedTokens
    }
  }

  const actionableDecided = accepted + declined + ignored
  const acceptanceRate = actionableDecided > 0 ? accepted / actionableDecided : null

  const lookupMeta = (sid: string): SessionMeta | undefined => {
    if (meta === undefined) return undefined
    if (meta instanceof Map) return meta.get(sid)
    return (meta as Readonly<Record<string, SessionMeta>>)[sid]
  }

  const rows: GlobalAdvisoryRow[] = [...filtered]
    .sort((a, b) => b.ts - a.ts || (a.id < b.id ? 1 : -1))
    .slice(0, MAX_GLOBAL_ADVISORY_ROWS)
    .map(rec => {
      const m = lookupMeta(rec.sessionId)
      return {
        id: rec.id,
        ts: rec.ts,
        sessionId: rec.sessionId,
        ...(m?.title !== undefined && m.title !== '' ? { sessionTitle: m.title } : {}),
        ...(m?.cwd !== undefined && m.cwd !== '' ? { cwd: m.cwd } : {}),
        ...(rec.model !== undefined ? { model: rec.model } : {}),
        level: rec.level,
        triggerReason: rec.triggerReason,
        occupancyPct: rec.occupancyPct,
        activeTokens: rec.activeTokens,
        outcome: rec.outcome,
        ...(rec.reason !== undefined ? { reason: rec.reason } : {}),
        ...(rec.retainMode !== undefined ? { retainMode: rec.retainMode } : {}),
        ...(rec.cooldownSteps !== undefined ? { cooldownSteps: rec.cooldownSteps } : {}),
        ...(rec.compactionStatus !== undefined ? { compactionStatus: rec.compactionStatus } : {}),
        ...(rec.savedTokens !== undefined ? { savedTokens: rec.savedTokens } : {}),
        ...(rec.proactive === true ? { proactive: true } : {}),
      }
    })

  return {
    total: filtered.length,
    warnCount,
    criticalCount,
    accepted,
    declined,
    ignored,
    ...(turnEnded > 0 ? { turnEnded } : {}),
    advisoryOnly,
    pending,
    acceptanceRate,
    totalSavedTokens,
    rows,
  }
}
