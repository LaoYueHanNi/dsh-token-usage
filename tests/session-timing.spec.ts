import { describe, expect, it, vi } from 'vitest'
import type { SessionEvent, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SyncSessionHandle } from '../src/sync.ts'
import {
  SessionTimingStore,
  aggregateSessionTimings,
  applySessionTimingEvent,
  createEmptySessionTimingState,
  foldOwnSessionEvents,
  mergeIntervals,
  sumIntervalsMs,
  type LiveTimingSessionLike,
} from '../src/session-timing.ts'

function seq(n: number): SessionSeq {
  return n as SessionSeq
}

function ev(type: string, n: number, time: number, data: Record<string, unknown>): SessionEvent {
  return { type, seq: seq(n), time, data } as unknown as SessionEvent
}

function assistantMsg(
  n: number,
  time: number,
  turn: number,
  step: number,
  options: {
    firstTokenTime?: number
    outputTokens?: number
    provider?: string
  } = {},
): SessionEvent {
  const stream = options.firstTokenTime !== undefined
    ? [{ type: 'chunk', time: options.firstTokenTime, chunk: { type: 'text-delta', index: 0, text: 'hi' } }]
    : []
  return ev('assistant/message', n, time, {
    turn,
    step,
    message: {
      id: `m-${String(n)}`,
      role: 'assistant',
      content: [{ type: 'text', text: 'hi' }],
      source: { provider: options.provider ?? 'deepseek-official', model: 'deepseek-chat' },
    },
    ...(options.outputTokens !== undefined ? { usage: { inputTokens: 10, outputTokens: options.outputTokens } } : {}),
    stream,
  })
}

function toolResult(n: number, time: number, turn: number, step: number, callId: string): SessionEvent {
  return ev('tool/result', n, time, {
    turn,
    step,
    message: {
      id: `tr-${String(n)}`,
      role: 'tool',
      toolCallId: callId,
      isError: false,
      source: { kind: 'tool', callId },
      content: [{ type: 'text', text: 'ok' }],
    },
  })
}

describe('mergeIntervals & sumIntervalsMs', () => {
  it('merges overlapping, touching, unsorted, and degenerate intervals accurately', () => {
    expect(mergeIntervals([
      [2000, 5000],
      [1000, 3000],
      [5000, 7000],
      [9000, 9000],
      [9500, 8000],
      [10000, 12000],
    ])).toEqual([
      [1000, 7000],
      [10000, 12000],
    ])
    expect(sumIntervalsMs([
      [1000, 4000],
      [2000, 6000],
      [8000, 9500],
    ])).toBe(6500)
  })
})

describe('foldOwnSessionEvents', () => {
  it('computes llmMs, ttftMs, decodeMs, toolMs, turns, steps, and settled turn intervals', () => {
    const events: SessionEvent[] = [
      ev('turn/start', 0, 1_000, { turn: 1 }),
      ev('step/start', 1, 1_100, { turn: 1, step: 1 }),
      assistantMsg(2, 3_600, 1, 1, { firstTokenTime: 1_600, outputTokens: 120 }),
      // Two overlapping parallel tool calls: [3650..5650] (2s) + [3700..6700] (3s) => toolMs = 5s
      ev('tool/call', 3, 3_650, { turn: 1, step: 1, callId: 'c1', name: 'read_file', arguments: '{}' }),
      ev('tool/call', 4, 3_700, { turn: 1, step: 1, callId: 'c2', name: 'grep', arguments: '{}' }),
      toolResult(5, 5_650, 1, 1, 'c1'),
      toolResult(6, 6_700, 1, 1, 'c2'),
      ev('step/end', 7, 6_750, { turn: 1, step: 1 }),
      // Second step in same turn: no usage reported -> decodeMs stays 0, remaining time falls into otherLlmMs
      ev('step/start', 8, 6_800, { turn: 1, step: 2 }),
      assistantMsg(9, 8_000, 1, 2, { firstTokenTime: 7_200 }),
      ev('step/end', 10, 8_050, { turn: 1, step: 2 }),
      ev('turn/end', 11, 8_100, { turn: 1, reason: { kind: 'completed' } }),
    ]
    const state = foldOwnSessionEvents(events)
    expect(state.llmMs).toBe(2_500 + 1_200)
    expect(state.ttftMs).toBe(500 + 400)
    expect(state.decodeMs).toBe(2_000)
    expect(state.toolMs).toBe(2_000 + 3_000)
    expect(state.turns).toBe(1)
    expect(state.steps).toBe(2)
    expect(state.settledIntervals).toEqual([[1_000, 8_100]])
    expect(state.openTurnStart).toBeNull()
  })

  it('preserves first non-empty delta across an in-step retry attempt', () => {
    const events: SessionEvent[] = [
      ev('turn/start', 0, 10_000, { turn: 1 }),
      ev('step/start', 1, 10_000, { turn: 1, step: 1 }),
      ev('assistant/attempt', 2, 12_000, {
        turn: 1,
        step: 1,
        stream: [{ type: 'chunk', time: 10_400, chunk: { type: 'text-delta', index: 0, text: 'a' } }],
      }),
      assistantMsg(3, 15_000, 1, 1, { firstTokenTime: 14_000, outputTokens: 80 }),
      ev('step/end', 4, 15_010, { turn: 1, step: 1 }),
      ev('turn/end', 5, 15_020, { turn: 1, reason: { kind: 'completed' } }),
    ]
    const state = foldOwnSessionEvents(events)
    expect(state.llmMs).toBe(5_000)
    expect(state.ttftMs).toBe(400)
    expect(state.decodeMs).toBe(4_600)
  })

  it('drops unmatched tool calls on turn/end and guards prototype property names', () => {
    const events: SessionEvent[] = [
      ev('turn/start', 0, 1_000, { turn: 1 }),
      ev('tool/call', 1, 1_200, { turn: 1, step: 1, callId: 'unmatched', name: 'bash', arguments: '{}' }),
      toolResult(2, 1_500, 1, 1, 'toString'),
      ev('turn/end', 3, 2_000, { turn: 1, reason: { kind: 'aborted' } }),
      ev('turn/start', 4, 5_000, { turn: 2 }),
      toolResult(5, 6_000, 2, 1, 'unmatched'),
      ev('turn/end', 6, 6_500, { turn: 2, reason: { kind: 'completed' } }),
    ]
    const state = foldOwnSessionEvents(events)
    expect(state.toolMs).toBe(0)
    expect(Object.keys(state.pendingCalls)).toHaveLength(0)
  })

  it('skips fork-inherited prefixes via inheritedEventCount or end-seed marker', () => {
    const events: SessionEvent[] = [
      ev('turn/start', 0, 1_000, { turn: 1 }),
      ev('step/start', 1, 1_000, { turn: 1, step: 1 }),
      assistantMsg(2, 5_000, 1, 1, { firstTokenTime: 2_000, outputTokens: 100 }),
      ev('step/end', 3, 5_000, { turn: 1, step: 1 }),
      ev('turn/end', 4, 5_000, { turn: 1, reason: { kind: 'completed' } }),
      ev('session/end-seed', 5, 5_001, { inherited: true }),
      ev('turn/start', 6, 10_000, { turn: 2 }),
      ev('step/start', 7, 10_000, { turn: 2, step: 1 }),
      assistantMsg(8, 12_000, 2, 1, { firstTokenTime: 10_500, outputTokens: 50 }),
      ev('step/end', 9, 12_000, { turn: 2, step: 1 }),
      ev('turn/end', 10, 12_100, { turn: 2, reason: { kind: 'completed' } }),
    ]
    const viaMarker = foldOwnSessionEvents(events)
    const viaCount = foldOwnSessionEvents(events, 6)
    for (const state of [viaMarker, viaCount]) {
      expect(state.llmMs).toBe(2_000)
      expect(state.ttftMs).toBe(500)
      expect(state.decodeMs).toBe(1_500)
      expect(state.turns).toBe(1)
      expect(state.steps).toBe(1)
      expect(state.settledIntervals).toEqual([[10_000, 12_100]])
    }
  })

  it('ignores DeepSeek Chat importer events so imported history yields no fake duration or turns', () => {
    const events: SessionEvent[] = [
      ev('turn/start', 0, 1_000, { turn: 1 }),
      ev('step/start', 1, 1_000, { turn: 1, step: 1 }),
      assistantMsg(2, 4_000, 1, 1, { provider: 'deepseek-chat-export' }),
      ev('step/end', 3, 4_000, { turn: 1, step: 1 }),
      ev('turn/end', 4, 4_000, { turn: 1, reason: { kind: 'completed' } }),
    ]
    const state = foldOwnSessionEvents(events)
    const summary = aggregateSessionTimings([{ sessionId: 'imported', state, isLiveOpen: false }], { asOf: 10_000 })
    expect(summary).toBeUndefined()
  })
})

describe('aggregateSessionTimings & SessionTimingStore', () => {
  it('caps crashed offline unclosed turns at lastEventTime instead of extrapolating to asOf', () => {
    const crashed = foldOwnSessionEvents([
      ev('turn/start', 0, 1_000, { turn: 1 }),
      ev('step/start', 1, 1_050, { turn: 1, step: 1 }),
      assistantMsg(2, 3_050, 1, 1, { firstTokenTime: 1_550, outputTokens: 20 }),
      // Process crashed before step/end and turn/end
    ])
    const daysLater = 1_000 + 72 * 3_600_000
    const summary = aggregateSessionTimings(
      [{ sessionId: 'crashed', state: crashed, isLiveOpen: false }],
      { rootSessionId: 'crashed', asOf: daysLater },
    )
    expect(summary).toBeDefined()
    expect(summary!.wallMs).toBe(2_050)
    expect(summary!.activeTurnCount).toBe(0)
  })

  it('merges overlapping wall-clock intervals across parent, subagent, and side chats while reporting selfTurns', () => {
    const parent = foldOwnSessionEvents([
      ev('turn/start', 0, 1_000, { turn: 1 }),
      ev('step/start', 1, 1_000, { turn: 1, step: 1 }),
      assistantMsg(2, 2_000, 1, 1, { firstTokenTime: 1_200, outputTokens: 10 }),
      ev('tool/call', 3, 2_000, { turn: 1, step: 1, callId: 'wait-child', name: 'subagent', arguments: '{}' }),
      toolResult(4, 10_000, 1, 1, 'wait-child'),
      ev('step/end', 5, 10_000, { turn: 1, step: 1 }),
      ev('turn/end', 6, 10_000, { turn: 1, reason: { kind: 'completed' } }),
    ])
    const child = foldOwnSessionEvents([
      ev('turn/start', 0, 2_500, { turn: 1 }),
      ev('step/start', 1, 2_500, { turn: 1, step: 1 }),
      assistantMsg(2, 8_500, 1, 1, { firstTokenTime: 3_000, outputTokens: 200 }),
      ev('step/end', 3, 8_500, { turn: 1, step: 1 }),
      ev('turn/end', 4, 9_500, { turn: 1, reason: { kind: 'completed' } }),
    ])
    const side = foldOwnSessionEvents([
      ev('turn/start', 0, 9_000, { turn: 1 }),
      ev('step/start', 1, 9_000, { turn: 1, step: 1 }),
      assistantMsg(2, 12_000, 1, 1, { firstTokenTime: 9_500, outputTokens: 40 }),
      ev('step/end', 3, 12_000, { turn: 1, step: 1 }),
      ev('turn/end', 4, 13_000, { turn: 1, reason: { kind: 'completed' } }),
    ])
    const summary = aggregateSessionTimings([
      { sessionId: 'root', state: parent, isLiveOpen: false },
      { sessionId: 'child', state: child, isLiveOpen: false },
      { sessionId: 'side', state: side, isLiveOpen: false },
    ], { rootSessionId: 'root', asOf: 20_000 })
    expect(summary).toEqual({
      llmMs: 1_000 + 6_000 + 3_000,
      toolMs: 8_000,
      ttftMs: 200 + 500 + 500,
      decodeMs: 800 + 5_500 + 2_500,
      turns: 3,
      steps: 3,
      selfTurns: 1,
      // Union of [1000..10000], [2500..9500], [9000..13000] = [1000..13000] => 12000ms
      wallMs: 12_000,
      activeTurnCount: 0,
      contributingSessions: 3,
    })
  })

  it('hydrates cold sessions once, closes read handles, and advances live sessions incrementally', async () => {
    const closeSpy = vi.fn(async () => {})
    const readSpy = vi.fn(async (offset?: number) => {
      const all = [
        ev('turn/start', 0, 1_000, { turn: 1 }),
        ev('step/start', 1, 1_000, { turn: 1, step: 1 }),
        assistantMsg(2, 2_000, 1, 1, { firstTokenTime: 1_200, outputTokens: 20 }),
        ev('step/end', 3, 2_000, { turn: 1, step: 1 }),
        ev('turn/end', 4, 2_000, { turn: 1, reason: { kind: 'completed' } }),
        ev('session/end-seed', 5, 2_001, { inherited: true }),
        ev('turn/start', 6, 5_000, { turn: 2 }),
        ev('step/start', 7, 5_000, { turn: 2, step: 1 }),
        assistantMsg(8, 7_500, 2, 1, { firstTokenTime: 5_500, outputTokens: 50 }),
        ev('step/end', 9, 7_500, { turn: 2, step: 1 }),
        ev('turn/end', 10, 7_500, { turn: 2, reason: { kind: 'completed' } }),
      ]
      return { events: offset !== undefined ? all.slice(offset) : all }
    })
    const openSpy = vi.fn(async (_id: SessionId): Promise<SyncSessionHandle> => ({
      inheritedEventCount: 6,
      read: readSpy,
      close: closeSpy,
    }))

    const liveEvents: SessionEvent[] = [
      ev('turn/start', 0, 10_000, { turn: 1 }),
    ]
    const liveSession: LiveTimingSessionLike = {
      id: 'live-1',
      get seq() { return liveEvents.length },
      inheritedEventCount: 0,
      firstLiveSeq: 0,
      snapshotEvents: () => liveEvents,
    }
    const store = new SessionTimingStore({
      sessions: () => ({ get: id => (id === 'live-1' ? liveSession : undefined) }),
      persistence: () => ({ open: openSpy }),
    })

    // Cold session hydrates via inheritedEventCount slice and caches on repeat calls.
    const cold1 = await store.summarize(['cold-1'], { rootSessionId: 'cold-1', asOf: 20_000 })
    const cold2 = await store.summarize(['cold-1'], { rootSessionId: 'cold-1', asOf: 25_000 })
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(readSpy).toHaveBeenCalledWith(6, undefined, undefined)
    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(cold1?.llmMs).toBe(2_500)
    expect(cold1?.wallMs).toBe(2_500)
    expect(cold2).toEqual(cold1)

    // Live session extrapolates open turn to asOf once observed live, then settles on turn/end.
    store.observeEvent(liveSession, liveEvents[0]!)
    const liveRunning = await store.summarize(['live-1'], { rootSessionId: 'live-1', asOf: 13_500 })
    expect(liveRunning?.activeTurnCount).toBe(1)
    expect(liveRunning?.wallMs).toBe(3_500)

    const stepStart = ev('step/start', 1, 10_200, { turn: 1, step: 1 })
    const msg = assistantMsg(2, 12_200, 1, 1, { firstTokenTime: 10_700, outputTokens: 30 })
    const stepEnd = ev('step/end', 3, 12_250, { turn: 1, step: 1 })
    const turnEnd = ev('turn/end', 4, 12_300, { turn: 1, reason: { kind: 'completed' } })
    for (const next of [stepStart, msg, stepEnd, turnEnd]) {
      liveEvents.push(next)
      store.observeEvent(liveSession, next)
    }
    const liveDone = await store.summarize(['live-1'], { rootSessionId: 'live-1', asOf: 20_000 })
    expect(liveDone).toEqual({
      llmMs: 2_000,
      toolMs: 0,
      ttftMs: 500,
      decodeMs: 1_500,
      turns: 1,
      steps: 1,
      wallMs: 2_300,
      activeTurnCount: 0,
      contributingSessions: 1,
    })
  })

  it('handles incremental applySessionTimingEvent matching full fold', () => {
    const events: SessionEvent[] = [
      ev('turn/start', 0, 100, { turn: 1 }),
      ev('step/start', 1, 100, { turn: 1, step: 1 }),
      assistantMsg(2, 600, 1, 1, { firstTokenTime: 250, outputTokens: 15 }),
      ev('step/end', 3, 610, { turn: 1, step: 1 }),
      ev('turn/end', 4, 650, { turn: 1, reason: { kind: 'completed' } }),
    ]
    const inc = createEmptySessionTimingState()
    for (const e of events) applySessionTimingEvent(inc, e)
    expect(inc).toEqual(foldOwnSessionEvents(events))
  })

  it('caps unclosed turns at prevLastEventTime on next turn/start, handles clock skew, and ignores imported step/end', () => {
    const events: SessionEvent[] = [
      // Turn 1 crashes without turn/end after a step at t=3_000 and an orphan tool/call.
      ev('turn/start', 0, 1_000, { turn: 1 }),
      ev('step/start', 1, 1_000, { turn: 1, step: 1 }),
      assistantMsg(2, 3_000, 1, 1, { firstTokenTime: 1_500, outputTokens: 10 }),
      ev('tool/call', 3, 3_000, { callId: 'orphan-call' }),
      // Next day turn/start arrives at t=1_000_000: must cap turn 1 at t=3_000 (not 1_000_000) and drop orphan-call.
      ev('turn/start', 4, 1_000_000, { turn: 2 }),
      ev('tool/result', 5, 1_000_500, { message: { source: { callId: 'orphan-call' } } }),
      ev('step/start', 6, 1_001_000, { turn: 2, step: 1 }),
      assistantMsg(7, 1_004_000, 2, 1, { firstTokenTime: 1_001_500, outputTokens: 20 }),
      ev('step/end', 8, 1_004_000, { turn: 2, step: 1 }),
      // Clock rollback on turn/end (999_500 < openTurnStart 1_000_000): must fall back to prevLastEventTime (1_004_000).
      ev('turn/end', 9, 999_500, { turn: 2, reason: { kind: 'completed' } }),
      // Imported turn with imported step/end (no openStep) must not inflate turns or steps.
      ev('turn/start', 10, 2_000_000, { turn: 3 }),
      ev('assistant/message', 11, 2_001_000, { turn: 3, step: 1, message: { source: { provider: 'deepseek-chat-export' } } }),
      ev('step/end', 12, 2_001_000, { turn: 3, step: 1 }),
      ev('turn/end', 13, 2_001_000, { turn: 3, reason: { kind: 'completed' } }),
    ]

    const folded = foldOwnSessionEvents(events)
    expect(folded.settledIntervals).toEqual([[1_000, 3_000], [1_000_000, 1_004_000]])
    expect(folded.toolMs).toBe(0)
    expect(folded.turns).toBe(1)
    expect(folded.steps).toBe(1)
  })

  it('isolates caller AbortSignal during shared hydration and refuses stale writes after live events or invalidate', async () => {
    let resolveRead!: (res: { events: SessionEvent[] }) => void
    const readPromise = new Promise<{ events: SessionEvent[] }>(resolve => { resolveRead = resolve })
    const openSpy = vi.fn(async (_id: SessionId): Promise<SyncSessionHandle> => ({
      inheritedEventCount: 0,
      read: () => readPromise,
      close: async () => {},
    }))
    const liveSession: LiveTimingSessionLike = {
      id: 'shared-1',
      inheritedEventCount: 0,
    }
    const store = new SessionTimingStore({
      sessions: () => ({ get: () => undefined }),
      persistence: () => ({ open: openSpy }),
    })

    const acA = new AbortController()
    const callerA = store.summarize(['shared-1'], { rootSessionId: 'shared-1', asOf: 10_000, signal: acA.signal })
    const callerB = store.summarize(['shared-1'], { rootSessionId: 'shared-1', asOf: 10_000 })

    // Caller A aborts while the shared disk read is still in flight; caller B must still succeed.
    acA.abort()
    expect(await callerA).toBeUndefined()

    // A live event arrives before the slow disk read finishes, so the stale snapshot must not pollute cache.
    store.observeEvent(liveSession, ev('turn/start', 0, 5_000, { turn: 1 }))
    resolveRead({
      events: [
        ev('turn/start', 0, 1_000, { turn: 1 }),
        ev('turn/end', 1, 2_000, { turn: 1, reason: { kind: 'completed' } }),
      ],
    })
    const resB = await callerB
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(resB?.wallMs).toBe(1_000)

    // Subsequent summarize re-hydrates because the stale read was not cached after the live event.
    store.invalidate('shared-1')
    const storeLiveOnly = new SessionTimingStore({
      sessions: () => ({ get: () => liveSession }),
      persistence: () => ({ open: openSpy }),
    })
    storeLiveOnly.observeEvent(liveSession, ev('turn/start', 0, 10_000, { turn: 1 }))
    storeLiveOnly.invalidate()
    // After invalidate(), liveOpenTurns is cleared so an offline unclosed turn won't be treated as live open.
    const afterInvalidate = await storeLiveOnly.summarize(['shared-1'], { rootSessionId: 'shared-1', asOf: 50_000 })
    expect(afterInvalidate?.activeTurnCount).toBe(0)
  })

  it('clips wall-clock union intervals to an explicit time window and respects hydrate=false zero-I/O mode', async () => {
    const eventsById = new Map<string, SessionEvent[]>([
      ['root', [
        // Yesterday turn: 0..60_000
        ev('turn/start', 0, 0, { turn: 1 }),
        ev('step/start', 1, 0, { turn: 1, step: 1 }),
        assistantMsg(2, 10_000, 1, 1),
        ev('step/end', 3, 10_000, { turn: 1, step: 1 }),
        ev('turn/end', 4, 60_000, { turn: 1, reason: { kind: 'completed' } }),
        // Today turn: 100_000..130_000 (30s)
        ev('turn/start', 5, 100_000, { turn: 2 }),
        ev('step/start', 6, 100_000, { turn: 2, step: 1 }),
        assistantMsg(7, 120_000, 2, 1),
        ev('step/end', 8, 120_000, { turn: 2, step: 1 }),
        ev('turn/end', 9, 130_000, { turn: 2, reason: { kind: 'completed' } }),
      ]],
      ['sub', [
        // Concurrent subagent inside today turn: 110_000..140_000 -> union with root today is 100_000..140_000 (40s, not 60s)
        ev('turn/start', 0, 110_000, { turn: 1 }),
        ev('step/start', 1, 110_000, { turn: 1, step: 1 }),
        assistantMsg(2, 135_000, 1, 1),
        ev('step/end', 3, 135_000, { turn: 1, step: 1 }),
        ev('turn/end', 4, 140_000, { turn: 1, reason: { kind: 'completed' } }),
      ]],
    ])
    const openSpy = vi.fn(async (id: SessionId): Promise<SyncSessionHandle> => ({
      inheritedEventCount: 0,
      read: async () => ({ events: eventsById.get(id) ?? [] }),
      close: async () => {},
    }))
    const store = new SessionTimingStore({
      sessions: () => ({ get: () => undefined }),
      persistence: () => ({ open: openSpy }),
    })

    // Cold read with hydrate: false performs zero persistence I/O
    const coldSkipped = await store.summarize(['root', 'sub'], { asOf: 200_000, hydrate: false })
    expect(coldSkipped).toBeUndefined()
    expect(openSpy).not.toHaveBeenCalled()

    // Windowed read clips out yesterday's 60s and merges today's overlapping subagent into 40s
    const todayOnly = await store.summarize(['root', 'sub'], {
      rootSessionId: 'root',
      asOf: 200_000,
      window: { startMs: 90_000, endMs: 180_000 },
    })
    expect(openSpy).toHaveBeenCalledTimes(2)
    expect(todayOnly?.wallMs).toBe(40_000)

    // Subsequent hydrate: false hits warm LRU with zero additional disk opens
    const warmHit = await store.summarize(['root', 'sub'], {
      rootSessionId: 'root',
      asOf: 200_000,
      hydrate: false,
    })
    expect(openSpy).toHaveBeenCalledTimes(2)
    expect(warmHit?.wallMs).toBe(100_000) // 60s + 40s
  })
})
