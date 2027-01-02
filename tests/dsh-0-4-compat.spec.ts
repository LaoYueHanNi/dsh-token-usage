/**
 * DSH 0.4.0-alpha.2 compatibility regression suite (host / pure logic):
 * 1. Auto-compaction trigger formula (`deductOutputReserve: false`, 0.9 / 32768 defaults)
 *    & `isV04CompactionConfig` feature detection across 0.4 vs 0.2/0.3 hosts;
 * 2. `retainTail: false` selection alignment in `selectCompactionRange`;
 * 3. Same-step `max-tokens` compaction-resend `assistant/attempt` independent
 *    billing (`recordOfEvent`, `syncHistory`, and `RequestObserver`, matching
 *    host `token-meter` v3);
 * 4. Mid-turn fork (`subagent-fork-step`) inheriting an open parent turn.
 */
import { describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { SessionSeq, type Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import {
  DEFAULT_COMPACTION_HEADROOM_TOKENS,
  DEFAULT_COMPACTION_THRESHOLD_RATIO,
  DSH_0_4_COMPACTION_HEADROOM_TOKENS,
  DSH_0_4_COMPACTION_THRESHOLD_RATIO,
  computeCompactionTriggerTokens,
  explainCompactionTriggerTokens,
  isV04CompactionConfig,
} from '../src/context-health.ts'
import { ContextHealthService } from '../src/context-health-service.ts'
import { selectCompactionRange } from '../src/context-health/coordinator.ts'
import { RequestObserver } from '../src/request-observe.ts'
import { syncHistory, type SyncLog, type SyncPersistence } from '../src/sync.ts'
import {
  extractFinishFromStream,
  isBilledFinishedAttempt,
  recordFromFinishedAttempt,
  recordOfEvent,
  type UsageRecord,
} from '../src/usage-record.ts'
import { compactionEvent, messageEvent, turnEndEvent, turnStartEvent } from './helpers.ts'

class MemorySyncLog implements SyncLog {
  readonly rows: UsageRecord[] = []
  private readonly idSet = new Set<string>()

  async scan(): Promise<void> {}

  ids(): Set<string> {
    return new Set(this.idSet)
  }

  async record(row: UsageRecord): Promise<boolean> {
    if (this.idSet.has(row.requestId)) return false
    this.idSet.add(row.requestId)
    this.rows.push(row)
    return true
  }

  async reconcile(): Promise<number> {
    return 0
  }
}

class MockLlm extends Service {
  constructor(ctx: Context) {
    super(ctx, 'llm')
  }
}

function makePersistence(
  sessions: Array<{
    id: string
    events: SessionEvent[]
    inheritedEventCount?: number
    header?: { cwd?: string; origin?: 'subagent'; parentSession?: string }
  }>,
): SyncPersistence {
  return {
    async list() {
      return sessions.map(s => ({ header: { id: s.id as SessionId } }))
    },
    async open(id) {
      const target = sessions.find(s => s.id === id)
      if (target === undefined) throw new Error(`missing session ${id}`)
      return {
        header: target.header,
        ...(target.inheritedEventCount !== undefined ? { inheritedEventCount: target.inheritedEventCount } : {}),
        read: async () => ({ events: target.events }),
        close: async () => {},
      }
    },
  }
}

function makeAttemptEvent(input: {
  seq: number
  time: number
  turn?: number
  step?: number
  finishKind?: string
  usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number }
  replayState?: unknown
  includeTextDeltaAt?: number
}): SessionEvent<'assistant/attempt'> {
  const stream: unknown[] = []
  if (input.includeTextDeltaAt !== undefined) {
    stream.push({
      type: 'chunk',
      time: input.includeTextDeltaAt,
      chunk: { type: 'text-delta', index: 0, text: 'partial' },
    })
  }
  if (input.usage !== undefined) {
    stream.push({
      type: 'chunk',
      time: input.time - 10,
      chunk: { type: 'usage', usage: input.usage },
    })
  }
  if (input.finishKind !== undefined) {
    stream.push({
      type: 'chunk',
      time: input.time,
      chunk: {
        type: 'finish',
        reason: input.finishKind === 'error'
          ? { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'limited' } }
          : input.finishKind === 'aborted'
            ? { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } }
            : { kind: input.finishKind },
        ...(input.replayState !== undefined ? { replayState: input.replayState } : {}),
      },
    })
  }
  return {
    type: 'assistant/attempt',
    seq: SessionSeq(input.seq),
    time: input.time,
    data: {
      turn: input.turn ?? 1,
      step: input.step ?? 0,
      stream,
    },
  } as unknown as SessionEvent<'assistant/attempt'>
}

describe('DSH 0.4.0-alpha.2 compaction trigger formula & feature probe', () => {
  it('detects 0.4+ compaction-basic configs via materialized v0.4 keys and ignores 0.2/0.3 configs', () => {
    expect(isV04CompactionConfig(undefined)).toBe(false)
    expect(isV04CompactionConfig({ thresholdRatio: 0.8, headroomTokens: 65_536, retainRatio: 0.16 })).toBe(false)
    expect(isV04CompactionConfig({ minSummaryTokens: 16_384 })).toBe(true)
    expect(isV04CompactionConfig({ retainTail: false })).toBe(true)
    expect(isV04CompactionConfig({ quoteRatio: 0.16 })).toBe(true)
    expect(isV04CompactionConfig({ quoteTokens: 32_768 })).toBe(true)
    expect(isV04CompactionConfig({
      modelPolicies: [{ provider: 'deepseek', model: 'deepseek-chat', retainTail: true }],
    })).toBe(true)
  })

  it('computes DeepSeek 1M window trigger as 943,718 under DSH 0.4 without deducting outputReserveTokens', () => {
    // DSH 0.4.0 default DeepSeek 1M (1,048,576) window with maxTokens=65,536:
    // floor(min(1_048_576 * 0.9, 1_048_576 - 32_768)) = floor(min(943_718.4, 1_015_808)) = 943_718.
    const v04 = explainCompactionTriggerTokens({
      contextWindow: 1_048_576,
      outputReserveTokens: 65_536,
      deductOutputReserve: false,
    })
    expect(v04.deductOutputReserve).toBe(false)
    expect(v04.thresholdRatio).toBe(DSH_0_4_COMPACTION_THRESHOLD_RATIO)
    expect(v04.headroomTokens).toBe(DSH_0_4_COMPACTION_HEADROOM_TOKENS)
    expect(v04.remainingBudget).toBe(1_048_576 - 32_768)
    expect(v04.effectiveTriggerTokens).toBe(943_718)
    expect(v04.winningBranch).toBe('ratio')

    // DSH 0.4.0 on 128K window (131,072) with maxTokens=65,536:
    // min(131_072 * 0.9 = 117_964, 131_072 - 32_768 = 98_304) = 98_304 (no safeguard collapse).
    expect(computeCompactionTriggerTokens({
      contextWindow: 131_072,
      outputReserveTokens: 65_536,
      deductOutputReserve: false,
    })).toBe(98_304)

    // DSH 0.2/0.3 legacy default behavior remains intact when deductOutputReserve is omitted/true.
    const legacy = explainCompactionTriggerTokens({
      contextWindow: 1_048_576,
      outputReserveTokens: 65_536,
    })
    expect(legacy.deductOutputReserve).toBe(true)
    expect(legacy.thresholdRatio).toBe(DEFAULT_COMPACTION_THRESHOLD_RATIO)
    expect(legacy.headroomTokens).toBe(DEFAULT_COMPACTION_HEADROOM_TOKENS)
    expect(legacy.remainingBudget).toBe(1_048_576 - 65_536 - 65_536)
    expect(legacy.effectiveTriggerTokens).toBe(Math.floor(1_048_576 * 0.8))
  })

  it('auto-switches ContextHealthService trigger formula and retain estimate between 0.4 and 0.3 hosts', async () => {
    const baseEvents = [
      {
        seq: 0,
        type: 'request/context',
        time: 1_000,
        data: { provider: 'deepseek-official', model: 'deepseek-chat', contextWindow: 1_048_576, maxTokens: 65_536 },
      },
      {
        seq: 1,
        type: 'assistant/message',
        time: 2_000,
        data: {
          turn: 1,
          step: 0,
          message: { id: 'm1', role: 'assistant', content: [], source: { provider: 'deepseek-official', model: 'deepseek-chat' } },
          usage: { inputTokens: 120_000, outputTokens: 1_000, cacheReadTokens: 0 },
        },
      },
    ]
    const records: UsageRecord[] = [{
      requestId: 'm1',
      time: 2_000,
      sessionId: 's-1m',
      model: 'deepseek-chat',
      provider: 'deepseek-official',
      usage: { inputTokens: 120_000, outputTokens: 1_000 },
    }]
    const pricing = {
      available: true,
      fingerprint: 'p1',
      usdExchangeRate: 7,
      ratesForModel: () => ({
        timeRules: [],
        contextTiers: [],
        dailySlots: [],
        base: { inputPerMillion: 2, outputPerMillion: 8, cacheReadPerMillion: 0.2 },
      }),
    } as never

    const runWithCompactionConfig = async (compactionConfig: Record<string, unknown>) => {
      const ctx = new Context()
      ;(ctx as unknown as { get: (name: string) => unknown }).get = (name: string) => {
        if (name === 'compaction') return { config: compactionConfig }
        if (name === 'sessionPersistence') {
          return {
            load: async () => ({ events: baseEvents }),
          }
        }
        return undefined
      }
      const svc = new ContextHealthService({
        ctx,
        currentDir: () => 'C:/tmp/token-usage',
        currentMeta: () => undefined,
        currency: () => 'CNY',
        config: () => ({}),
        isSessionStreaming: () => false,
      })
      return svc.getSnapshot({
        sessionId: 's-1m',
        records,
        pricing,
        currency: 'CNY',
        costState: 'ready',
      })
    }

    const v04Snap = await runWithCompactionConfig({
      thresholdRatio: 0.9,
      headroomTokens: 32_768,
      retainTail: false,
      minSummaryTokens: 16_384,
      quoteRatio: 0.16,
      quoteTokens: 32_768,
    })
    expect(v04Snap?.composition.compactionTriggerTokens).toBe(943_718)
    expect(v04Snap?.composition.compactionThresholdRatio).toBe(0.9)
    expect(v04Snap?.composition.compactionHeadroomTokens).toBe(32_768)
    expect(v04Snap?.composition.compactionDeductsOutputReserve).toBe(false)

    const v03Snap = await runWithCompactionConfig({
      thresholdRatio: 0.8,
      headroomTokens: 65_536,
      retainRatio: 0.16,
    })
    expect(v03Snap?.composition.compactionTriggerTokens).toBe(Math.floor(1_048_576 * 0.8))
    expect(v03Snap?.composition.compactionDeductsOutputReserve).toBeUndefined()

    // Cold session whose inactive preset only has an unmaterialized raw Loader
    // override (missing v0.4 default keys like `retainTail`/`minSummaryTokens`)
    // must still detect DSH 0.4 via live host/peer compaction services.
    const coldCtx = new Context()
    const peerCtx = new Context()
    ;(peerCtx as unknown as { get: (name: string) => unknown }).get = (name: string) => (
      name === 'compaction'
        ? { config: { thresholdRatio: 0.9, headroomTokens: 32_768, retainTail: false, minSummaryTokens: 16_384 } }
        : undefined
    )
    ;(coldCtx as unknown as { get: (name: string) => unknown }).get = (name: string) => {
      if (name === 'agents') return { list: () => [{ id: 'other-live', ctx: peerCtx }] }
      if (name === 'agentPresets') return { composedPreset: () => 'active-preset', serviceFor: () => undefined }
      if (name === 'loader') {
        return {
          entries: () => [{
            options: {
              name: '@deepseek-ai/dsh-agent-preset',
              config: {
                id: 'inactive-preset',
                plugins: [{ name: '@deepseek-ai/dsh-compaction-basic', config: { thresholdRatio: 0.85 } }],
              },
            },
          }],
        }
      }
      if (name === 'sessionPersistence') {
        return {
          load: async () => ({
            header: { agentPreset: 'inactive-preset' },
            events: baseEvents,
          }),
        }
      }
      return undefined
    }
    const coldSvc = new ContextHealthService({
      ctx: coldCtx,
      currentDir: () => 'C:/tmp/token-usage',
      currentMeta: () => undefined,
      currency: () => 'CNY',
      config: () => ({}),
      isSessionStreaming: () => false,
    })
    const coldSnap = await coldSvc.getSnapshot({
      sessionId: 's-1m',
      records,
      pricing,
      currency: 'CNY',
      costState: 'ready',
    })
    expect(coldSnap?.composition.compactionDeductsOutputReserve).toBe(false)
    expect(coldSnap?.composition.compactionThresholdRatio).toBe(0.85)
    expect(coldSnap?.composition.compactionHeadroomTokens).toBe(32_768)
  })
})

describe('DSH 0.4.0-alpha.2 retainTail: false in selectCompactionRange', () => {
  function makeBalancedSession(turnCount: number): Session {
    const events: SessionEvent[] = [
      { type: 'system/message', seq: SessionSeq(0), time: 1, data: { text: 'sys' } } as unknown as SessionEvent,
    ]
    let seq = 1
    for (let i = 0; i < turnCount; i += 1) {
      events.push({
        type: 'user/message',
        seq: SessionSeq(seq++),
        time: 10 + i * 2,
        data: { message: { role: 'user', content: [{ type: 'text', text: `u${i}` }] } },
      } as unknown as SessionEvent)
      events.push({
        type: 'assistant/message',
        seq: SessionSeq(seq++),
        time: 11 + i * 2,
        data: { message: { role: 'assistant', content: [{ type: 'text', text: `a${i}` }] } },
      } as unknown as SessionEvent)
    }
    const nodes = events.map(e => e.seq)
    return {
      id: 's-retain' as SessionId,
      surface: { nodes },
      eventAt: (s: number) => events.find(e => e.seq === s),
    } as unknown as Session
  }

  it('retains only the trailing balanced unit when DSH 0.4 compaction has retainTail: false', () => {
    const session = makeBalancedSession(6) // 1 system + 12 user/assistant nodes (seq 0..12)
    const tokenMeter = {
      measure: () => ({
        totalTokens: 13_000,
        nodes: Array.from({ length: 13 }, (_, i) => ({ seq: i, tokens: 1_000 })),
      }),
      contextPressure: () => ({ contextWindow: 50_000 }),
    }

    // Legacy 0.3 config: retainRatio=0.16 of 50_000 = 8_000 tokens retained -> leaves only small prefix.
    const legacyRange = selectCompactionRange({
      session,
      mode: 'normal',
      minCompactableTokens: 1_000,
      tokenMeter,
      compaction: { config: { retainRatio: 0.16 } },
    })

    // DSH 0.4 config with retainTail: false -> host retainTokens = 0, keeps only final balanced node.
    const v04Range = selectCompactionRange({
      session,
      mode: 'normal',
      minCompactableTokens: 1_000,
      tokenMeter,
      compaction: { config: { minSummaryTokens: 16_384, retainTail: false, retainRatio: 0.16 } },
    })

    expect(legacyRange).toBeDefined()
    expect(v04Range).toBeDefined()
    expect(v04Range!.estimatedCompactableTokens).toBeGreaterThan(legacyRange!.estimatedCompactableTokens)
    expect(v04Range!.retainedTailTokens).toBe(1_000)

    // DSH 0.4 with explicit retainTail: true falls back to configured retainTokens.
    const v04ExplicitRetain = selectCompactionRange({
      session,
      mode: 'normal',
      minCompactableTokens: 1_000,
      tokenMeter,
      compaction: { config: { minSummaryTokens: 16_384, retainTail: true, retainTokens: 5_000 } },
    })
    expect(v04ExplicitRetain?.retainedTailTokens).toBeGreaterThanOrEqual(5_000)
  })
})

describe('DSH 0.4.0-alpha.2 same-step max-tokens compaction resend billing (token-meter v3)', () => {
  it('projects finished non-error assistant/attempt into an independent idempotent row while leaving error/aborted attempts to failure rows', () => {
    const maxTokensAttempt = makeAttemptEvent({
      seq: 5,
      time: 2_500,
      turn: 1,
      step: 0,
      finishKind: 'max-tokens',
      usage: { inputTokens: 1_000, outputTokens: 500, cacheReadTokens: 200 },
      replayState: { response: { kind: 'pi-ai', version: 2, responseModel: 'deepseek-chat-v4' } },
      includeTextDeltaAt: 1_300,
    })
    expect(extractFinishFromStream(maxTokensAttempt.data.stream)).toMatchObject({ reasonKind: 'max-tokens' })
    expect(isBilledFinishedAttempt(maxTokensAttempt)).toBe(true)

    const row = recordFromFinishedAttempt(
      maxTokensAttempt,
      's-resend',
      'deepseek-chat',
      { startedAt: 1_000, latencyMs: 1_500, firstTokenLatencyMs: 300 },
      'deepseek-official',
    )
    expect(row).toEqual({
      requestId: 'attempt:s-resend:5',
      time: 2_500,
      sessionId: 's-resend',
      model: 'deepseek-chat',
      responseModel: 'deepseek-chat-v4',
      provider: 'deepseek-official',
      usage: { inputTokens: 1_000, outputTokens: 500, cacheReadTokens: 200 },
      startedAt: 1_000,
      latencyMs: 1_500,
      firstTokenLatencyMs: 300,
    })

    const errorAttempt = makeAttemptEvent({
      seq: 6,
      time: 2_600,
      finishKind: 'error',
      usage: { inputTokens: 500, outputTokens: 10 },
    })
    expect(isBilledFinishedAttempt(errorAttempt)).toBe(false)
    expect(recordOfEvent(errorAttempt, 's-resend', 'deepseek-chat')).toBeNull()

    const abortedAttempt = makeAttemptEvent({
      seq: 7,
      time: 2_700,
      finishKind: 'aborted',
      usage: { inputTokens: 500, outputTokens: 10 },
    })
    expect(isBilledFinishedAttempt(abortedAttempt)).toBe(false)
    expect(recordOfEvent(abortedAttempt, 's-resend', 'deepseek-chat')).toBeNull()

    const unfinishedAttempt = makeAttemptEvent({
      seq: 8,
      time: 2_800,
      usage: { inputTokens: 500, outputTokens: 10 },
    })
    expect(isBilledFinishedAttempt(unfinishedAttempt)).toBe(false)
    expect(recordOfEvent(unfinishedAttempt, 's-resend', 'deepseek-chat')).toBeNull()
  })

  it('syncHistory records both the truncated assistant/attempt and the resending assistant/message idempotently without double counting', async () => {
    const events: SessionEvent[] = [
      turnStartEvent({ seq: 0, time: 900, turn: 1 }),
      {
        type: 'request/context',
        seq: SessionSeq(1),
        time: 950,
        data: { provider: 'deepseek-official', model: 'deepseek-chat' },
      } as unknown as SessionEvent,
      { type: 'step/start', seq: SessionSeq(2), time: 1_000, data: { turn: 1, step: 0 } } as SessionEvent,
      makeAttemptEvent({
        seq: 3,
        time: 2_200,
        turn: 1,
        step: 0,
        finishKind: 'max-tokens',
        usage: { inputTokens: 80_000, outputTokens: 8_000, cacheReadTokens: 50_000 },
        includeTextDeltaAt: 1_250,
      }),
      compactionEvent({
        seq: 4,
        time: 3_000,
        model: 'deepseek-chat',
        provider: 'deepseek-official',
        usage: { inputTokens: 82_000, outputTokens: 2_000 },
      }),
      messageEvent({
        messageId: 'msg-resent',
        seq: 5,
        time: 4_500,
        turn: 1,
        step: 0,
        provider: 'deepseek-official',
        model: 'deepseek-chat',
        usage: { inputTokens: 18_000, outputTokens: 4_000, cacheReadTokens: 0 },
      }),
      turnEndEvent({ seq: 6, time: 4_600, turn: 1, reason: { kind: 'completed' } }),
    ]

    const log = new MemorySyncLog()
    const persistence = makePersistence([{ id: 's-max-tokens', events }])
    const first = await syncHistory({ persistence, log })
    expect(first).toEqual({ added: 3, skipped: 0, removed: 0, failedSessions: 0 })
    expect(log.rows.map(r => r.requestId)).toEqual([
      'attempt:s-max-tokens:3',
      'compaction:s-max-tokens:4',
      'msg-resent',
    ])
    expect(log.rows[0]?.usage).toEqual({ inputTokens: 80_000, outputTokens: 8_000, cacheReadTokens: 50_000 })
    expect(log.rows[0]?.latencyMs).toBe(1_200)
    expect(log.rows[0]?.firstTokenLatencyMs).toBe(250)
    expect(log.rows[2]?.usage).toEqual({ inputTokens: 18_000, outputTokens: 4_000, cacheReadTokens: 0 })

    // Re-running syncHistory is strictly idempotent.
    const second = await syncHistory({ persistence, log })
    expect(second).toEqual({ added: 0, skipped: 3, removed: 0, failedSessions: 0 })
  })

  it('RequestObserver links finished max-tokens attempt and same-step resend separately without compaction interference', async () => {
    const ctx = new Context()
    await ctx.plugin(MockLlm)
    const observer = new RequestObserver(7)
    observer.attachLlm(ctx)
    observer.attachSessions(ctx)

    const runStream = async (options: Record<string, unknown>, chunks: readonly unknown[]): Promise<void> => {
      const llm = ctx.get('llm')
      const waterfall = ctx.waterfall.bind(ctx) as (
        thisArg: unknown,
        name: string,
        opts: unknown,
        provider: () => AsyncIterable<unknown>,
      ) => AsyncIterable<unknown>
      for await (const _chunk of waterfall(llm, 'llm/stream', options, () => (async function* () {
        for (const chunk of chunks) yield chunk
      })())) {
        // drain
      }
    }

    ctx.emit('session/event', { id: 's1' }, { type: 'step/start', seq: SessionSeq(1), time: 1_000, data: { turn: 1, step: 0 } } as SessionEvent)

    // 1. Truncated attempt hits max-tokens, settles as assistant/attempt (no llm/retry).
    await runStream({ sessionId: 's1', provider: 'deepseek-official', model: 'deepseek-chat' }, [
      { type: 'text-delta', index: 0, text: 'a' },
      { type: 'usage', usage: { inputTokens: 100, outputTokens: 50 } },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ])
    ctx.emit('session/event', { id: 's1' }, makeAttemptEvent({
      seq: 2,
      time: 1_200,
      turn: 1,
      step: 0,
      finishKind: 'max-tokens',
      usage: { inputTokens: 100, outputTokens: 50 },
    }))

    // 2. Compaction runs inside the same (turn=1, step=0).
    ctx.emit('session/event', { id: 's1' }, {
      type: 'compaction/start',
      seq: SessionSeq(3),
      time: 1_250,
      data: { compactionId: 'cmp-1' },
    } as unknown as SessionEvent)
    await runStream({ sessionId: 's1', provider: 'deepseek-official', model: 'deepseek-chat', purpose: 'compaction' }, [
      { type: 'usage', usage: { inputTokens: 120, outputTokens: 30 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    ctx.emit('session/event', { id: 's1' }, compactionEvent({
      seq: 4,
      time: 1_300,
      compactionId: 'cmp-1',
      usage: { inputTokens: 120, outputTokens: 30 },
    }))
    ctx.emit('session/event', { id: 's1' }, {
      type: 'compaction/end',
      seq: SessionSeq(5),
      time: 1_310,
      data: { compactionId: 'cmp-1' },
    } as unknown as SessionEvent)

    // 3. Resent attempt finishes and settles as assistant/message in the same (turn=1, step=0).
    await runStream({ sessionId: 's1', provider: 'deepseek-official', model: 'deepseek-chat' }, [
      { type: 'text-delta', index: 0, text: 'b' },
      { type: 'usage', usage: { inputTokens: 40, outputTokens: 20 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    ctx.emit('session/event', { id: 's1' }, messageEvent({
      messageId: 'msg-final',
      seq: 6,
      time: 1_500,
      turn: 1,
      step: 0,
      usage: { inputTokens: 40, outputTokens: 20 },
    }))

    const snap = observer.snapshot(['s1'])
    const linkedIds = snap.attempts.map(a => ({ kind: a.kind, durable: a.durableRequestId }))
    expect(linkedIds).toEqual([
      { kind: 'request', durable: 'attempt:s1:2' },
      { kind: 'compaction', durable: 'compaction:s1:4' },
      { kind: 'request', durable: 'msg-final' },
    ])
  })
})

describe('DSH 0.4.0-alpha.2 mid-turn fork (subagent-fork-step) regression', () => {
  it('folds route context across an unclosed inherited parent turn without duplicating parent messages', async () => {
    const parentEvents: SessionEvent[] = [
      turnStartEvent({ seq: 0, time: 1_000, turn: 1 }),
      {
        type: 'request/context',
        seq: SessionSeq(1),
        time: 1_010,
        data: { provider: 'deepseek-official', model: 'deepseek-chat' },
      } as unknown as SessionEvent,
      { type: 'step/start', seq: SessionSeq(2), time: 1_020, data: { turn: 1, step: 0 } } as SessionEvent,
      messageEvent({
        messageId: 'parent-step-0',
        seq: 3,
        time: 1_500,
        turn: 1,
        step: 0,
        provider: 'deepseek-official',
        model: 'deepseek-chat',
        usage: { inputTokens: 1_000, outputTokens: 200 },
      }),
      // Parent turn 1 stays open here when the child forks mid-turn (0.4.0-alpha.2).
      { type: 'step/start', seq: SessionSeq(4), time: 2_000, data: { turn: 1, step: 1 } } as SessionEvent,
      messageEvent({
        messageId: 'parent-step-1',
        seq: 5,
        time: 2_500,
        turn: 1,
        step: 1,
        provider: 'deepseek-official',
        model: 'deepseek-chat',
        usage: { inputTokens: 1_500, outputTokens: 300 },
      }),
      turnEndEvent({ seq: 6, time: 2_600, turn: 1, reason: { kind: 'completed' } }),
    ]

    // Child inherited seq 0..3 (unclosed turn 1 with completed step 0), then runs its own step 1.
    const forkChildEvents: SessionEvent[] = [
      ...parentEvents.slice(0, 4),
      { type: 'step/start', seq: SessionSeq(4), time: 1_600, data: { turn: 1, step: 1 } } as SessionEvent,
      messageEvent({
        messageId: 'child-step-1',
        seq: 5,
        time: 1_900,
        turn: 1,
        step: 1,
        provider: 'deepseek-official',
        model: 'deepseek-chat',
        usage: { inputTokens: 1_200, outputTokens: 150 },
      }),
      turnEndEvent({ seq: 6, time: 1_950, turn: 1, reason: { kind: 'completed' } }),
    ]

    const log = new MemorySyncLog()
    const persistence = makePersistence([
      { id: 'parent-1', events: parentEvents },
      {
        id: 'fork-child-1',
        events: forkChildEvents,
        inheritedEventCount: 4,
        header: { origin: 'subagent', parentSession: 'parent-1' },
      },
    ])

    const result = await syncHistory({ persistence, log })
    expect(result).toEqual({ added: 3, skipped: 0, removed: 0, failedSessions: 0 })
    expect(log.rows.map(r => [r.sessionId, r.requestId])).toEqual([
      ['parent-1', 'parent-step-0'],
      ['parent-1', 'parent-step-1'],
      ['fork-child-1', 'child-step-1'],
    ])
  })
})
