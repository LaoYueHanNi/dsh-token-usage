/**
 * Host-authoritative session execution duration, active-turn count, and merged
 * wall-clock tracker.
 *
 * Folds own session events (`turn/start`, `turn/end`, `step/start`,
 * `assistant/attempt`, `assistant/message`, `tool/call`, `tool/result`,
 * `step/end`) while skipping fork-inherited prefixes (`inheritedEventCount` /
 * `session/end-seed { inherited: true }`) and DeepSeek Chat importer events so
 * duration / turn metrics match the ownership boundary of requests, tokens, and
 * cost on the Usage tab.
 *
 * Persistence-free by design: holds a bounded in-memory LRU cache (256 sessions)
 * fed incrementally from live `session/event` callbacks and lazily hydrated on
 * demand via `sessionPersistence.open(id, 'read')` for cold or restarted sessions.
 *
 * @module token-usage/session-timing
 */

import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { findLastInheritedSeedIndex, isOwnSessionEvent, type SyncSessionHandle } from './sync.ts'
import { extractFirstTokenTimeFromStream, isImportedHistoryEvent } from './usage-record.ts'
import type { ExecutionTimingSummary } from './wire.ts'

/** One half-open/closed wall-clock interval `[startMs, endMs]` with `endMs >= startMs`. */
export type TimeInterval = readonly [number, number]

/** Incremental fold state for one session's own events. */
export interface SessionTimingFoldState {
  llmMs: number
  toolMs: number
  ttftMs: number
  decodeMs: number
  turns: number
  steps: number
  lastTurn: number | null
  openStep: {
    turn: number
    step: number
    startTime: number
    firstTokenTime: number | null
    imported: boolean
  } | null
  pendingCalls: Record<string, number>
  /** Sorted, non-overlapping merged settled turn intervals `[startMs, endMs]`. */
  settledIntervals: Array<[number, number]>
  /** Timestamp of an unclosed `turn/start`, or `null` outside an open turn. */
  openTurnStart: number | null
  /** True when the open turn has observed at least one non-imported step/message/tool event. */
  openTurnHasRealWork: boolean
  /** True when the open turn observed an imported-history event. */
  openTurnSawImported: boolean
  /** Highest finite event timestamp seen across own events; caps crashed unclosed turns. */
  lastEventTime: number | null
  /** Highest processed event seq (`-1` for an empty own suffix). */
  watermarkSeq: number
}

/** One session's resolved timing entry ready for single-session or subtree aggregation. */
export interface SessionTimingEntry {
  sessionId: string
  state: SessionTimingFoldState
  /** True ONLY when this session is currently live in-process with an actively open turn
   * observed by the running host (prevents extrapolating crashed offline logs to `asOf`). */
  isLiveOpen: boolean
}

/** Duck-typed live session surface read by {@link SessionTimingStore}. */
export interface LiveTimingSessionLike {
  readonly id: string
  readonly seq?: number | undefined
  readonly inheritedEventCount?: number | undefined
  readonly firstLiveSeq?: number | undefined
  isOwnSeq?(seq: SessionEvent['seq']): boolean
  snapshotEvents?(): readonly SessionEvent[]
}

/** Duck-typed persistence surface for lazy cold-session hydration. */
export interface SessionTimingPersistence {
  open(id: SessionId, access: 'read', options?: { signal?: AbortSignal }): Promise<SyncSessionHandle>
}

/** Duck-typed live session directory. */
export interface SessionTimingDirectory {
  get(id: SessionId): LiveTimingSessionLike | undefined
}

const MAX_CACHED_SESSIONS = 256
const HYDRATE_CONCURRENCY = 6

/** Create an empty incremental fold state. */
export function createEmptySessionTimingState(): SessionTimingFoldState {
  return {
    llmMs: 0,
    toolMs: 0,
    ttftMs: 0,
    decodeMs: 0,
    turns: 0,
    steps: 0,
    lastTurn: null,
    openStep: null,
    pendingCalls: {},
    settledIntervals: [],
    openTurnStart: null,
    openTurnHasRealWork: false,
    openTurnSawImported: false,
    lastEventTime: null,
    watermarkSeq: -1,
  }
}

function usageOutputTokens(usage: unknown): number | null {
  if (typeof usage !== 'object' || usage === null) return null
  const value = (usage as { outputTokens?: unknown }).outputTokens
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function finiteTime(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function pushMergedInterval(target: Array<[number, number]>, start: number, end: number): void {
  if (!Number.isFinite(start) || !Number.isFinite(end)) return
  const clampedEnd = Math.max(start, end)
  if (clampedEnd <= start) return
  const last = target[target.length - 1]
  if (last === undefined || start > last[1]) {
    target.push([start, clampedEnd])
    return
  }
  if (start >= last[0]) {
    if (clampedEnd > last[1]) last[1] = clampedEnd
    return
  }
  target.push([start, clampedEnd])
  const merged = mergeIntervals(target)
  target.length = 0
  for (const pair of merged) target.push(pair)
}

/**
 * Merge arbitrary `[start, end]` intervals into sorted, disjoint, positive-length intervals.
 * @param intervals - raw wall-clock intervals across one or many sessions.
 * @returns sorted non-overlapping intervals with strictly positive duration.
 */
export function mergeIntervals(intervals: readonly TimeInterval[]): Array<[number, number]> {
  const valid: Array<[number, number]> = []
  for (const pair of intervals) {
    const start = pair[0]
    const end = pair[1]
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue
    if (end > start) valid.push([start, end])
  }
  if (valid.length <= 1) return valid
  valid.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged: Array<[number, number]> = [valid[0]!]
  for (let i = 1; i < valid.length; i += 1) {
    const [start, end] = valid[i]!
    const prev = merged[merged.length - 1]!
    if (start <= prev[1]) {
      if (end > prev[1]) prev[1] = end
    } else {
      merged.push([start, end])
    }
  }
  return merged
}

/** Total union duration in milliseconds across raw or merged intervals. */
export function sumIntervalsMs(intervals: readonly TimeInterval[]): number {
  const merged = mergeIntervals(intervals)
  let total = 0
  for (const [start, end] of merged) {
    total += end - start
  }
  return total
}

/**
 * Advance `state` in place with one committed own-session event.
 * Mirrors DSH `sessionStats` semantics for `llmMs`, `toolMs`, `ttftMs`,
 * `decodeMs`, `turns`, and `steps`, while also tracking turn wall-clock
 * intervals and excluding DeepSeek Chat importer events.
 */
export function applySessionTimingEvent(state: SessionTimingFoldState, event: SessionEvent): void {
  const time = finiteTime(event.time)
  const seq = typeof event.seq === 'number' && Number.isSafeInteger(event.seq) ? event.seq : undefined
  if (seq !== undefined && seq > state.watermarkSeq) {
    state.watermarkSeq = seq
  }
  const prevLastEventTime = state.lastEventTime
  if (time !== undefined) {
    state.lastEventTime = state.lastEventTime === null ? time : Math.max(state.lastEventTime, time)
  }

  switch (event.type) {
    case 'turn/start': {
      if (state.openTurnStart !== null) {
        // Close an unclosed prior turn at the last event seen before this new
        // turn rather than `time`, so idle offline gaps never inflate wallMs.
        const cap = Math.max(state.openTurnStart, prevLastEventTime ?? state.openTurnStart)
        if (!state.openTurnSawImported || state.openTurnHasRealWork) {
          pushMergedInterval(state.settledIntervals, state.openTurnStart, cap)
        }
      }
      state.openTurnStart = time ?? null
      state.openTurnHasRealWork = false
      state.openTurnSawImported = false
      state.openStep = null
      if (Object.keys(state.pendingCalls).length > 0) {
        state.pendingCalls = {}
      }
      break
    }
    case 'step/start': {
      if (time !== undefined) {
        state.openStep = {
          turn: event.data.turn,
          step: event.data.step,
          startTime: time,
          firstTokenTime: null,
          imported: false,
        }
      }
      break
    }
    case 'assistant/attempt': {
      const open = state.openStep
      if (open === null || open.turn !== event.data.turn || open.step !== event.data.step) break
      if (open.firstTokenTime !== null) break
      const first = extractFirstTokenTimeFromStream(event.data.stream)
      if (first !== undefined) open.firstTokenTime = first
      break
    }
    case 'assistant/message': {
      const open = state.openStep
      if (isImportedHistoryEvent(event)) {
        state.openTurnSawImported = true
        if (open !== null && open.turn === event.data.turn && open.step === event.data.step) {
          open.imported = true
        }
        break
      }
      state.openTurnHasRealWork = true
      if (open === null || open.turn !== event.data.turn || open.step !== event.data.step) break
      if (time === undefined) {
        state.openStep = null
        break
      }
      const firstToken = open.firstTokenTime ?? extractFirstTokenTimeFromStream(event.data.stream) ?? null
      state.llmMs += Math.max(0, time - open.startTime)
      if (firstToken !== null) {
        state.ttftMs += Math.max(0, firstToken - open.startTime)
        const outputTokens = usageOutputTokens(event.data.usage)
        if (outputTokens !== null) {
          state.decodeMs += Math.max(0, time - firstToken)
        }
      }
      // Keep `openStep = null` so a defensive duplicate message cannot accrue twice.
      state.openStep = null
      break
    }
    case 'tool/call': {
      if (time === undefined) break
      const callId = event.data.callId
      if (typeof callId === 'string' && callId !== '') {
        state.openTurnHasRealWork = true
        state.pendingCalls[callId] = time
      }
      break
    }
    case 'tool/result': {
      if (time === undefined) break
      const callId = event.data.message?.source?.callId
      if (typeof callId !== 'string' || !Object.hasOwn(state.pendingCalls, callId)) break
      const dispatched = state.pendingCalls[callId]!
      delete state.pendingCalls[callId]
      state.openTurnHasRealWork = true
      state.toolMs += Math.max(0, time - dispatched)
      break
    }
    case 'step/end': {
      const open = state.openStep
      const wasImported = isImportedHistoryEvent(event)
        || (open !== null
          && open.turn === event.data.turn
          && open.step === event.data.step
          && open.imported)
        || (open === null && state.openTurnSawImported && !state.openTurnHasRealWork)
      state.openStep = null
      if (wasImported) break
      if (state.lastTurn !== event.data.turn) {
        state.turns += 1
        state.lastTurn = event.data.turn
      }
      state.steps += 1
      break
    }
    case 'turn/end': {
      const importedEnd = isImportedHistoryEvent(event)
      if (importedEnd) state.openTurnSawImported = true
      if (state.openTurnStart !== null) {
        const end = time !== undefined && time >= state.openTurnStart
          ? time
          : Math.max(state.openTurnStart, prevLastEventTime ?? state.openTurnStart)
        if (!state.openTurnSawImported || state.openTurnHasRealWork) {
          pushMergedInterval(state.settledIntervals, state.openTurnStart, end)
        }
      }
      state.openTurnStart = null
      state.openTurnHasRealWork = false
      state.openTurnSawImported = false
      state.openStep = null
      if (Object.keys(state.pendingCalls).length > 0) {
        state.pendingCalls = {}
      }
      break
    }
    default:
      break
  }
}

/**
 * Fold a full or already-sliced session event array into {@link SessionTimingFoldState},
 * skipping any fork-inherited prefix identified by `inheritedEventCount` or the
 * last `session/end-seed { inherited: true }` marker.
 */
export function foldOwnSessionEvents(
  events: readonly SessionEvent[],
  inheritedEventCount?: number,
): SessionTimingFoldState {
  const state = createEmptySessionTimingState()
  let startIndex = 0
  if (typeof inheritedEventCount === 'number' && Number.isSafeInteger(inheritedEventCount) && inheritedEventCount > 0) {
    // Support both full logs (seq 0..N) and already-sliced suffixes (seq inheritedEventCount..N).
    while (startIndex < events.length) {
      const ev = events[startIndex]
      if (ev !== undefined && typeof ev.seq === 'number' && ev.seq >= inheritedEventCount) break
      startIndex += 1
    }
  } else {
    const markerIndex = findLastInheritedSeedIndex(events)
    if (markerIndex >= 0) startIndex = markerIndex + 1
  }

  for (let i = startIndex; i < events.length; i += 1) {
    const event = events[i]
    if (event !== undefined) applySessionTimingEvent(state, event)
  }
  if (state.settledIntervals.length > 1) {
    state.settledIntervals = mergeIntervals(state.settledIntervals)
  }
  return state
}

/** Optional inclusive epoch-ms clipping window for wall-clock interval union. */
export interface TimingWallWindow {
  readonly startMs?: number
  readonly endMs?: number
}

function clipIntervalToWindow(
  start: number,
  end: number,
  window?: TimingWallWindow,
): [number, number] | undefined {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return undefined
  const lo = window?.startMs !== undefined && Number.isFinite(window.startMs)
    ? Math.max(start, window.startMs)
    : start
  const hi = window?.endMs !== undefined && Number.isFinite(window.endMs)
    ? Math.min(end, window.endMs)
    : end
  return hi > lo ? [lo, hi] : undefined
}

/**
 * Combine one or more per-session fold entries into the wire
 * {@link ExecutionTimingSummary}. Stage durations and turn/step counts sum
 * across the scope, while wall clock merges all settled and active turn
 * intervals via union so concurrent subagents / side chats never double-count.
 * When `options.window` is supplied, every interval is clipped to
 * `[window.startMs, window.endMs]` before unioning.
 */
export function aggregateSessionTimings(
  entries: readonly SessionTimingEntry[],
  options: {
    rootSessionId?: string
    asOf: number
    missingSessions?: number
    window?: TimingWallWindow
  },
): ExecutionTimingSummary | undefined {
  if (entries.length === 0) return undefined
  let llmMs = 0
  let toolMs = 0
  let ttftMs = 0
  let decodeMs = 0
  let turns = 0
  let steps = 0
  let activeTurnCount = 0
  let selfTurns: number | undefined
  const allIntervals: Array<[number, number]> = []

  for (const entry of entries) {
    const { state } = entry
    llmMs += state.llmMs
    toolMs += state.toolMs
    ttftMs += state.ttftMs
    decodeMs += state.decodeMs
    turns += state.turns
    steps += state.steps
    if (options.rootSessionId !== undefined && entry.sessionId === options.rootSessionId) {
      selfTurns = state.turns
    }
    for (const pair of state.settledIntervals) {
      const clipped = clipIntervalToWindow(pair[0], pair[1], options.window)
      if (clipped !== undefined) allIntervals.push(clipped)
    }
    if (state.openTurnStart !== null && (!state.openTurnSawImported || state.openTurnHasRealWork)) {
      if (entry.isLiveOpen) {
        const end = Math.max(state.openTurnStart, options.asOf)
        const clipped = clipIntervalToWindow(state.openTurnStart, end, options.window)
        if (clipped !== undefined) allIntervals.push(clipped)
        activeTurnCount += 1
      } else {
        // Offline/crashed log with an unclosed turn/start: cap at the session's
        // last real event timestamp instead of extrapolating to `asOf`.
        const cap = Math.max(state.openTurnStart, state.lastEventTime ?? state.openTurnStart)
        const clipped = clipIntervalToWindow(state.openTurnStart, cap, options.window)
        if (clipped !== undefined) allIntervals.push(clipped)
      }
    }
  }

  const wallMs = sumIntervalsMs(allIntervals)
  const hasAnySignal = llmMs > 0 || toolMs > 0 || turns > 0 || steps > 0 || wallMs > 0 || activeTurnCount > 0
  if (!hasAnySignal) return undefined

  const missingSessions = options.missingSessions ?? 0
  return {
    llmMs,
    toolMs,
    ttftMs,
    decodeMs,
    turns,
    steps,
    ...(entries.length > 1 && selfTurns !== undefined ? { selfTurns } : {}),
    wallMs,
    activeTurnCount,
    contributingSessions: entries.length,
    ...(missingSessions > 0 ? { missingSessions } : {}),
  }
}

interface CacheRecord {
  state: SessionTimingFoldState
  /** True when the entry was hydrated from persisted storage while the session was not live. */
  cold: boolean
}

const MAX_EPOCH_ENTRIES = MAX_CACHED_SESSIONS * 4

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.resolve(undefined)
  return new Promise<T | undefined>((resolve, reject) => {
    const onAbort = (): void => {
      resolve(undefined)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/**
 * Bounded in-memory LRU cache + live event observer for session execution
 * timing. Never writes to disk and always releases persistence read handles.
 */
export class SessionTimingStore {
  private readonly cache = new Map<string, CacheRecord>()
  /** Session ids that observed a live `turn/start` in this process without a matching `turn/end`. */
  private readonly liveOpenTurns = new Set<string>()
  private readonly inFlightHydrations = new Map<string, Promise<SessionTimingFoldState | undefined>>()
  /** Monotonic per-session mutation counter preventing stale disk hydrations from overwriting live updates. */
  private eventEpoch = 0
  private invalidationEpoch = 0
  private readonly lastEventEpoch = new Map<string, number>()

  constructor(private readonly deps: {
    sessions?: () => SessionTimingDirectory | undefined
    persistence?: () => SessionTimingPersistence | undefined
    /** Optional authoritative host live-turn check (e.g. `ctx.agents.turnBoundaryOf`). */
    isLiveSessionOpen?: (session: LiveTimingSessionLike) => boolean | undefined
  } = {}) {}

  private bumpSessionEpoch(id: string): void {
    this.eventEpoch += 1
    this.lastEventEpoch.delete(id)
    this.lastEventEpoch.set(id, this.eventEpoch)
    while (this.lastEventEpoch.size > MAX_EPOCH_ENTRIES) {
      const oldest = this.lastEventEpoch.keys().next().value
      if (oldest === undefined) break
      this.lastEventEpoch.delete(oldest)
    }
  }

  /** Observe one committed live session event (called from `ctx.on('session/event')`). */
  observeEvent(session: LiveTimingSessionLike, event: SessionEvent): void {
    if (!isOwnSessionEvent(session, event)) return
    const id = session.id
    this.bumpSessionEpoch(id)
    if (event.type === 'turn/end') {
      this.liveOpenTurns.delete(id)
    } else if (
      event.type === 'turn/start'
      || event.type === 'step/start'
      || event.type === 'assistant/attempt'
      || event.type === 'assistant/message'
      || event.type === 'tool/call'
      || event.type === 'tool/result'
      || event.type === 'step/end'
    ) {
      this.liveOpenTurns.add(id)
    }

    const existing = this.cache.get(id)
    if (existing === undefined) return
    existing.cold = false
    const seq = typeof event.seq === 'number' && Number.isSafeInteger(event.seq) ? event.seq : undefined
    if (seq !== undefined) {
      if (seq <= existing.state.watermarkSeq) return
      const inherited = typeof session.inheritedEventCount === 'number'
        && Number.isSafeInteger(session.inheritedEventCount)
        && session.inheritedEventCount >= 0
        ? session.inheritedEventCount
        : undefined
      if (
        (existing.state.watermarkSeq >= 0 && seq !== existing.state.watermarkSeq + 1)
        || (existing.state.watermarkSeq === -1 && inherited !== undefined && seq > inherited)
      ) {
        // Gap detected (e.g. cold cache missed intermediate events): drop so next read re-folds cleanly.
        this.cache.delete(id)
        return
      }
    }
    applySessionTimingEvent(existing.state, event)
    this.touch(id, existing)
  }

  /** Clear live open-turn tracking on session disposal while keeping its settled cache entry. */
  observeDisposed(sessionId: string): void {
    this.liveOpenTurns.delete(sessionId)
    const existing = this.cache.get(sessionId)
    if (existing !== undefined) {
      existing.cold = true
    }
  }

  /** Invalidate one session or the entire cache (e.g. HMR reload or full sync). */
  invalidate(sessionId?: string): void {
    if (sessionId === undefined) {
      this.invalidationEpoch += 1
      this.cache.clear()
      this.liveOpenTurns.clear()
      this.lastEventEpoch.clear()
      return
    }
    this.bumpSessionEpoch(sessionId)
    this.cache.delete(sessionId)
    this.liveOpenTurns.delete(sessionId)
  }

  /** Compute the execution-timing summary over `sessionIds` at snapshot cut `asOf`. */
  async summarize(
    sessionIds: readonly string[],
    options: {
      rootSessionId?: string
      asOf: number
      window?: TimingWallWindow
      /** When false, reads only live sessions and warm LRU entries without touching disk persistence. Defaults to true. */
      hydrate?: boolean
      signal?: AbortSignal
    },
  ): Promise<ExecutionTimingSummary | undefined> {
    const uniqueIds: string[] = []
    const seen = new Set<string>()
    for (const id of sessionIds) {
      if (typeof id === 'string' && id !== '' && !seen.has(id)) {
        seen.add(id)
        uniqueIds.push(id)
      }
    }
    if (uniqueIds.length === 0) return undefined

    const allowHydrate = options.hydrate !== false
    const entries: SessionTimingEntry[] = []
    let missingSessions = 0

    let cursor = 0
    const workerCount = Math.min(HYDRATE_CONCURRENCY, uniqueIds.length)
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < uniqueIds.length) {
        if (options.signal?.aborted) return
        const id = uniqueIds[cursor]!
        cursor += 1
        const entry = await this.resolveSession(id, allowHydrate, options.signal)
        if (entry === undefined) {
          missingSessions += 1
        } else {
          entries.push(entry)
        }
      }
    })
    await Promise.all(workers)
    if (options.signal?.aborted) return undefined

    return aggregateSessionTimings(entries, {
      ...(options.rootSessionId !== undefined ? { rootSessionId: options.rootSessionId } : {}),
      asOf: options.asOf,
      ...(options.window !== undefined ? { window: options.window } : {}),
      missingSessions,
    })
  }

  private async resolveSession(id: string, allowHydrate: boolean, signal?: AbortSignal): Promise<SessionTimingEntry | undefined> {
    const liveSession = this.deps.sessions?.()?.get(id as SessionId)
    if (liveSession !== undefined) {
      const liveSeq = typeof liveSession.seq === 'number' && Number.isSafeInteger(liveSession.seq)
        ? liveSession.seq
        : undefined
      const cached = this.cache.get(id)
      if (cached !== undefined && !cached.cold && (liveSeq === undefined || cached.state.watermarkSeq >= liveSeq - 1)) {
        this.touch(id, cached)
          return {
            sessionId: id,
            state: cached.state,
            isLiveOpen: this.isLiveOpenTurn(liveSession, cached.state),
          }
      }

      // Live session with complete in-memory event log: fold synchronously without disk I/O.
      const inherited = typeof liveSession.inheritedEventCount === 'number' && Number.isSafeInteger(liveSession.inheritedEventCount)
        ? liveSession.inheritedEventCount
        : undefined
      const firstLive = typeof liveSession.firstLiveSeq === 'number' ? liveSession.firstLiveSeq : 0
      if (typeof liveSession.snapshotEvents === 'function' && firstLive <= (inherited ?? 0)) {
        try {
          const events = liveSession.snapshotEvents()
          const state = foldOwnSessionEvents(events, inherited)
          if (liveSeq !== undefined && liveSeq > 0 && state.watermarkSeq < liveSeq - 1) {
            state.watermarkSeq = liveSeq - 1
          }
          const rec: CacheRecord = { state, cold: false }
          this.put(id, rec)
          return {
            sessionId: id,
            state,
            isLiveOpen: this.isLiveOpenTurn(liveSession, state),
          }
        } catch {
          // Fall through to persistence hydration when live snapshot is unavailable.
        }
      }

      if (!allowHydrate) return undefined
      const hydrated = await this.hydrateFromPersistence(id, false, signal)
      if (hydrated === undefined) return undefined
      return {
        sessionId: id,
        state: hydrated,
        isLiveOpen: this.isLiveOpenTurn(liveSession, hydrated),
      }
    }

    // Cold session: reuse cached fold when present, else hydrate once from persistence.
    const cached = this.cache.get(id)
    if (cached !== undefined) {
      this.touch(id, cached)
      return { sessionId: id, state: cached.state, isLiveOpen: false }
    }
    if (!allowHydrate) return undefined
    const hydrated = await this.hydrateFromPersistence(id, true, signal)
    if (hydrated === undefined) return undefined
    return { sessionId: id, state: hydrated, isLiveOpen: false }
  }

  private isLiveOpenTurn(session: LiveTimingSessionLike, state: SessionTimingFoldState): boolean {
    if (state.openTurnStart === null) return false
    const hostVerdict = this.deps.isLiveSessionOpen?.(session)
    if (typeof hostVerdict === 'boolean') return hostVerdict
    return this.liveOpenTurns.has(session.id)
  }

  private async hydrateFromPersistence(
    id: string,
    cold: boolean,
    signal?: AbortSignal,
  ): Promise<SessionTimingFoldState | undefined> {
    if (signal?.aborted) return undefined
    const existing = this.inFlightHydrations.get(id)
    if (existing !== undefined) return raceWithAbort(existing, signal)

    const persistence = this.deps.persistence?.()
    if (persistence === undefined) return undefined

    const epochBefore = this.lastEventEpoch.get(id) ?? 0
    const invBefore = this.invalidationEpoch

    // Do not bind a single caller's AbortSignal to the shared persistence read:
    // if caller A aborts, caller B coalesced onto the same task must still finish.
    const task = (async (): Promise<SessionTimingFoldState | undefined> => {
      let handle: SyncSessionHandle | undefined
      try {
        handle = await persistence.open(id as SessionId, 'read')
        const inherited = typeof handle.inheritedEventCount === 'number'
          && Number.isSafeInteger(handle.inheritedEventCount)
          && handle.inheritedEventCount >= 0
          ? handle.inheritedEventCount
          : undefined
        const readResult = inherited !== undefined && inherited > 0
          ? await handle.read(inherited, undefined, undefined)
          : await handle.read(undefined, undefined, undefined)
        const state = foldOwnSessionEvents(readResult.events, inherited)
        if (this.invalidationEpoch === invBefore && (this.lastEventEpoch.get(id) ?? 0) === epochBefore) {
          this.put(id, { state, cold })
        }
        return state
      } catch {
        return undefined
      } finally {
        await handle?.close().catch(() => {})
      }
    })()

    this.inFlightHydrations.set(id, task)
    void task.finally(() => {
      if (this.inFlightHydrations.get(id) === task) {
        this.inFlightHydrations.delete(id)
      }
    })
    return raceWithAbort(task, signal)
  }

  private touch(id: string, record: CacheRecord): void {
    this.cache.delete(id)
    this.cache.set(id, record)
  }

  private put(id: string, record: CacheRecord): void {
    this.cache.delete(id)
    this.cache.set(id, record)
    while (this.cache.size > MAX_CACHED_SESSIONS) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
  }
}
