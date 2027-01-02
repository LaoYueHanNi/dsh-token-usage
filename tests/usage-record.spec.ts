import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import {
  extractFirstTokenTimeFromStream,
  extractUsageFromStream,
  extractWebUsage,
  isImportedHistoryEvent,
  isReconcilableKind,
  isTokenDelta,
  modelOfEvent,
  parseRecord,
  projectUsage,
  providerOfEvent,
  recordFromCompaction,
  recordFromEvent,
  recordFromRetry,
  recordFromTurnEnd,
  recordFromWebCall,
  recordOfEvent,
  responseModelOfReplay,
  serializeRecord,
} from '../src/usage-record.ts'
import { compactionEvent, messageEvent, retryEvent, turnEndEvent } from './helpers.ts'

describe('projectUsage', () => {
  it('renders an absent usage record as undefined', () => {
    expect(projectUsage(undefined)).toBeUndefined()
  })

  it('omits absent optional buckets entirely', () => {
    expect(projectUsage({ inputTokens: 10, outputTokens: 5 })).toEqual({
      inputTokens: 10,
      outputTokens: 5,
    })
  })

  it('passes reported optional buckets through', () => {
    expect(projectUsage({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 900,
      cacheWriteTokens: 2,
    })).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 900,
      cacheWriteTokens: 2,
    })
  })

  it('rejects an invalid required bucket as a whole', () => {
    expect(projectUsage({ inputTokens: NaN, outputTokens: 5 })).toBeUndefined()
    expect(projectUsage({ inputTokens: -1, outputTokens: 5 })).toBeUndefined()
    expect(projectUsage({ inputTokens: 10, outputTokens: 'x' as unknown as number })).toBeUndefined()
  })

  it('omits an invalid optional bucket field-wise', () => {
    expect(projectUsage({ inputTokens: 10, outputTokens: 5, cacheReadTokens: -3 })).toEqual({
      inputTokens: 10,
      outputTokens: 5,
    })
  })
})

describe('recordFromEvent', () => {
  it('projects the minimal record', () => {
    const record = recordFromEvent(messageEvent(), 'session-1')
    expect(record).toEqual({
      requestId: 'msg-1',
      time: 1_700_000_000_000,
      sessionId: 'session-1',
      model: 'deepseek-chat',
      provider: 'deepseek',
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 3 },
    })
  })

  it('omits usage for a usage-less request', () => {
    const record = recordFromEvent(messageEvent({ usage: undefined }), 'session-1')
    expect('usage' in record).toBe(false)
  })

  it('attaches latencyMs, firstTokenLatencyMs, and the start anchor when provided', () => {
    const record = recordFromEvent(messageEvent(), 'session-1', {
      startedAt: 1_700_000_000_000 - 3200,
      latencyMs: 3200,
      firstTokenLatencyMs: 420,
    })
    expect(record.latencyMs).toBe(3200)
    expect(record.firstTokenLatencyMs).toBe(420)
    // The start anchor rides along: the pool's start-order key survives the
    // log (a reload sorts by when requests BEGAN, not when they settled).
    expect(record.startedAt).toBe(1_700_000_000_000 - 3200)
  })

  it('omits invalid or negative timing figures', () => {
    const record = recordFromEvent(messageEvent(), 'session-1', {
      startedAt: 1_700_000_000_000,
      latencyMs: -10,
      firstTokenLatencyMs: NaN,
    })
    expect('latencyMs' in record).toBe(false)
    expect('firstTokenLatencyMs' in record).toBe(false)
    expect(record.startedAt).toBe(1_700_000_000_000)
  })

  it('carries the provider-reported response model from the replay envelope', () => {
    const record = recordFromEvent(messageEvent({
      model: 'auto/GLM-5.3-Flash',
      replayState: {
        response: { kind: 'pi-ai', version: 2, api: 'openai-completions', provider: 'magpie', model: 'auto/GLM-5.3-Flash', responseModel: 'glm-5.3-flash', stopReason: 'stop' },
        blocks: [],
      },
    }), 'session-1')
    expect(record.model).toBe('auto/GLM-5.3-Flash')
    expect(record.responseModel).toBe('glm-5.3-flash')
  })

  it('omits responseModel when the envelope names none or is unrecognized', () => {
    const noField = recordFromEvent(messageEvent({
      replayState: { response: { kind: 'pi-ai', version: 2, api: 'openai-completions', provider: 'p', model: 'm', stopReason: 'stop' }, blocks: [] },
    }), 's')
    expect('responseModel' in noField).toBe(false)
    const official = recordFromEvent(messageEvent({
      replayState: { response: { kind: 'deepseek-messages', version: 1, model: 'm' }, blocks: [] },
    }), 's')
    expect('responseModel' in official).toBe(false)
    const opaque = recordFromEvent(messageEvent({ replayState: { unexpected: true } }), 's')
    expect('responseModel' in opaque).toBe(false)
    const absent = recordFromEvent(messageEvent(), 's')
    expect('responseModel' in absent).toBe(false)
  })

  it('round-trips the response model through serialize/parse', () => {
    const record = recordFromEvent(messageEvent({
      model: 'zcode/GLM-5.3-Flash-Trial',
      replayState: { response: { kind: 'pi-ai', version: 2, api: 'openai-completions', provider: 'p', model: 'zcode/GLM-5.3-Flash-Trial', responseModel: 'glm-5.3-flash', stopReason: 'stop' }, blocks: [] },
    }), 'session-1')
    expect(parseRecord(serializeRecord(record))).toEqual(record)
  })

  it('carries the request-pool evidence fields: provider key and the interrupted hint', () => {
    const record = recordFromEvent(messageEvent({ provider: 'deepseek-official' }), 'session-1')
    expect(record.provider).toBe('deepseek-official')
    expect('interrupted' in record).toBe(false)
    // An interrupted settlement keeps its kind/usage (billing facts) and
    // adds only the display hint.
    const interrupted = messageEvent({ provider: 'deepseek-official' }) as SessionEvent<'assistant/message'> & { data: { interrupted?: true } }
    interrupted.data.interrupted = true
    const row = recordFromEvent(interrupted, 'session-1')
    expect(row.interrupted).toBe(true)
    expect(row.usage).toEqual({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 3 })
    expect(parseRecord(serializeRecord(row)).interrupted).toBe(true)
    expect(parseRecord(serializeRecord(record)).provider).toBe('deepseek-official')
  })

  it('round-trips the start anchor through serialize/parse and omits it on legacy rows', () => {
    const started = recordFromEvent(messageEvent(), 'session-1', { startedAt: 1_700_123_456_789, latencyMs: 900 })
    const parsed = parseRecord(serializeRecord(started))
    expect(parsed?.startedAt).toBe(1_700_123_456_789)
    // A legacy row (or any row without one) reads back without the field.
    const bare = parseRecord(serializeRecord(recordFromEvent(messageEvent(), 'session-1')))
    expect('startedAt' in bare!).toBe(false)
    // A corrupted anchor normalizes to omission, never to a bogus time.
    const corrupt = parseRecord(JSON.stringify({ ...JSON.parse(serializeRecord(started)), startedAt: 'yesterday' }))
    expect('startedAt' in corrupt!).toBe(false)
  })
})

describe('responseModelOfReplay', () => {
  it('reads the pi-ai v2 envelope response model', () => {
    expect(responseModelOfReplay({
      response: { kind: 'pi-ai', version: 2, api: 'openai-completions', provider: 'p', model: 'auto/m', responseModel: 'real-m', stopReason: 'stop' },
      blocks: [],
    })).toBe('real-m')
  })

  it('reads absence as undefined without guessing', () => {
    expect(responseModelOfReplay(undefined)).toBeUndefined()
    expect(responseModelOfReplay('x')).toBeUndefined()
    expect(responseModelOfReplay({})).toBeUndefined()
    expect(responseModelOfReplay({ response: null })).toBeUndefined()
    expect(responseModelOfReplay({ response: { kind: 'pi-ai' } })).toBeUndefined()
    expect(responseModelOfReplay({
      response: { kind: 'pi-ai', version: 2, api: 'a', provider: 'p', model: 'm', stopReason: 'stop' },
    })).toBeUndefined()
    // The official adapter's envelope carries no response model by design.
    expect(responseModelOfReplay({ response: { kind: 'deepseek-messages', version: 1, model: 'm' } })).toBeUndefined()
  })

  it('rejects non-string or empty reported models', () => {
    expect(responseModelOfReplay({
      response: { kind: 'pi-ai', version: 2, api: 'a', provider: 'p', model: 'm', responseModel: 7, stopReason: 'stop' },
    })).toBeUndefined()
    expect(responseModelOfReplay({
      response: { kind: 'pi-ai', version: 2, api: 'a', provider: 'p', model: 'm', responseModel: '', stopReason: 'stop' },
    })).toBeUndefined()
  })
})

describe('recordFromCompaction', () => {
  it('projects the summarize call with the compaction kind', () => {
    const record = recordFromCompaction(compactionEvent(), 'session-1')
    expect(record).toEqual({
      requestId: 'compaction:session-1:7',
      time: 1_700_000_000_000,
      sessionId: 'session-1',
      model: 'deepseek-chat',
      usage: { inputTokens: 100_000, outputTokens: 500, cacheReadTokens: 3_000 },
      kind: 'compaction',
      provider: 'deepseek',
    })
  })

  it('omits an empty compaction route key', () => {
    const record = recordFromCompaction(compactionEvent({ provider: '' }), 'session-1')
    expect(record).not.toBeNull()
    expect('provider' in record!).toBe(false)
  })

  it('keys the row on the event seq, not the compactionId', () => {
    const first = recordFromCompaction(compactionEvent({ seq: 7, compactionId: 'cmp-x' }), 's1')
    const second = recordFromCompaction(compactionEvent({ seq: 8, compactionId: 'cmp-x' }), 's1')
    expect(first!.requestId).toBe('compaction:s1:7')
    expect(second!.requestId).toBe('compaction:s1:8')
    // A different session at the same seq stays distinct.
    const other = recordFromCompaction(compactionEvent({ seq: 7 }), 's2')
    expect(other!.requestId).toBe('compaction:s2:7')
  })

  it('returns null when the event carries no usage', () => {
    expect(recordFromCompaction(compactionEvent({ usage: undefined }), 'session-1')).toBeNull()
  })

  it('returns null when the usage is invalid', () => {
    expect(recordFromCompaction(compactionEvent({
      usage: { inputTokens: NaN, outputTokens: 5 },
    }), 'session-1')).toBeNull()
  })
})

describe('recordFromTurnEnd', () => {
  it('projects an errored turn as a failure row with the failure code', () => {
    const record = recordFromTurnEnd(turnEndEvent(), 'session-1', 'deepseek-chat')
    expect(record).toEqual({
      requestId: 'failure:session-1:9',
      time: 1_700_000_000_000,
      sessionId: 'session-1',
      model: 'deepseek-chat',
      kind: 'failure',
      failureCode: 'RATE_LIMIT',
      httpStatus: 429,
    })
  })

  it('names the last known route and omits an empty one', () => {
    expect(recordFromTurnEnd(turnEndEvent(), 'session-1', 'deepseek-chat', 'kimi')!.provider).toBe('kimi')
    expect('provider' in recordFromTurnEnd(turnEndEvent(), 'session-1', 'deepseek-chat', '')!).toBe(false)
  })

  it('omits failureCode when the classifier names none', () => {
    const record = recordFromTurnEnd(turnEndEvent({
      reason: { kind: 'error', error: { message: 'boom', code: '' } },
    }), 'session-1', 'm')
    expect('failureCode' in record!).toBe(false)
  })

  it('returns null for every non-error ending', () => {
    expect(recordFromTurnEnd(turnEndEvent({ reason: { kind: 'completed' } }), 's', 'm')).toBeNull()
    expect(recordFromTurnEnd(turnEndEvent({ reason: { kind: 'blocked' } }), 's', 'm')).toBeNull()
    expect(recordFromTurnEnd(turnEndEvent({ reason: { kind: 'max-tokens' } }), 's', 'm')).toBeNull()
    expect(recordFromTurnEnd(turnEndEvent({ reason: { kind: 'interrupted' } }), 's', 'm')).toBeNull()
    expect(recordFromTurnEnd(turnEndEvent({
      reason: { kind: 'aborted', reason: { kind: 'user' } },
    }), 's', 'm')).toBeNull()
  })

  it('keys the row on the event seq, not the turn number', () => {
    const first = recordFromTurnEnd(turnEndEvent({ seq: 11, turn: 3 }), 's1', 'm')
    const second = recordFromTurnEnd(turnEndEvent({ seq: 12, turn: 3 }), 's1', 'm')
    expect(first!.requestId).toBe('failure:s1:11')
    expect(second!.requestId).toBe('failure:s1:12')
    // A different session at the same seq stays distinct.
    expect(recordFromTurnEnd(turnEndEvent({ seq: 11 }), 's2', 'm')!.requestId).toBe('failure:s2:11')
  })

  it('round-trips a failure record with its code through serialize/parse', () => {
    const record = recordFromTurnEnd(turnEndEvent(), 'session-1', '')
    expect(parseRecord(serializeRecord(record!))).toEqual(record)
  })
})

describe('recordFromRetry', () => {
  it('projects an llm/retry as a failure row with the failure code', () => {
    const record = recordFromRetry(retryEvent(), 'session-1', 'deepseek-chat')
    expect(record).toEqual({
      requestId: 'failure:session-1:8',
      time: 1_700_000_000_000,
      sessionId: 'session-1',
      model: 'deepseek-chat',
      kind: 'failure',
      failureCode: 'RATE_LIMIT',
      provider: 'deepseek',
      httpStatus: 429,
    })
  })

  it('omits an empty retry route key instead of storing it', () => {
    const record = recordFromRetry(retryEvent({ provider: '' }), 'session-1', 'deepseek-chat')
    expect('provider' in record).toBe(false)
  })

  it('omits failureCode when the classifier names none', () => {
    const record = recordFromRetry(retryEvent({
      failure: { message: 'boom', code: '' },
    }), 's', 'm')
    expect('failureCode' in record).toBe(false)
  })

  it('keys the row on the event seq, distinct from a turn/end at another seq', () => {
    const retried = recordFromRetry(retryEvent({ seq: 8 }), 's1', 'm')
    const terminal = recordFromTurnEnd(turnEndEvent({ seq: 12 }), 's1', 'm')
    expect(retried.requestId).toBe('failure:s1:8')
    expect(terminal!.requestId).toBe('failure:s1:12')
  })
})

describe('recordOfEvent', () => {
  it('projects each recorded origin and skips the rest', () => {
    expect(recordOfEvent(messageEvent(), 's1', '')?.requestId).toBe('msg-1')
    expect(recordOfEvent(compactionEvent({ seq: 4 }), 's1', '')?.requestId).toBe('compaction:s1:4')
    expect(recordOfEvent(turnEndEvent({ seq: 9 }), 's1', 'm')?.requestId).toBe('failure:s1:9')
    expect(recordOfEvent(retryEvent({ seq: 8 }), 's1', 'm')?.requestId).toBe('failure:s1:8')
    expect(recordOfEvent(retryEvent({ seq: 8, provider: 'zai' }), 's1', 'm', true, undefined, 'deepseek')?.provider).toBe('zai')
    expect(recordOfEvent(turnEndEvent({ seq: 9 }), 's1', 'm', true, undefined, 'kimi')?.provider).toBe('kimi')
    expect(recordOfEvent(turnEndEvent({ seq: 9 }), 's1', 'm')?.provider).toBeUndefined()
    expect(recordOfEvent(turnEndEvent({ reason: { kind: 'completed' } }), 's1', 'm')).toBeNull()
    expect(recordOfEvent(
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } } as SessionEvent,
      's1', '',
    )).toBeNull()
  })

  it('honours the compaction recording switch', () => {
    expect(recordOfEvent(compactionEvent({ seq: 4 }), 's1', '', false)).toBeNull()
  })
})

describe('modelOfEvent', () => {
  it('reads the model off a request/context route change', () => {
    const event = {
      type: 'request/context',
      seq: 1,
      time: 1,
      data: { provider: 'deepseek', model: 'deepseek-reasoner' },
    } as unknown as SessionEvent
    expect(modelOfEvent(event)).toBe('deepseek-reasoner')
  })

  it('reads the model off an assistant message source', () => {
    expect(modelOfEvent(messageEvent({ model: 'kimi-k2' }))).toBe('kimi-k2')
  })

  it('returns undefined for events that carry no model', () => {
    expect(modelOfEvent(compactionEvent())).toBeUndefined()
    expect(modelOfEvent(turnEndEvent())).toBeUndefined()
  })
})

describe('serialize/parse round trip', () => {
  it('round-trips a full record', () => {
    const record = recordFromEvent(messageEvent(), 'session-1')
    expect(parseRecord(serializeRecord(record))).toEqual(record)
  })

  it('round-trips a usage-less record', () => {
    const record = recordFromEvent(messageEvent({ usage: undefined }), 'session-1')
    expect(parseRecord(serializeRecord(record))).toEqual(record)
  })

  it('round-trips CJK and special characters', () => {
    const record = recordFromEvent(messageEvent({
      messageId: '浼氳瘽-1/\u0000',
      model: 'model "x" \n',
    }), 'sess/1')
    expect(parseRecord(serializeRecord(record))).toEqual(record)
  })

  it('round-trips a compaction record with its kind', () => {
    const record = recordFromCompaction(compactionEvent(), 'session-1')
    expect(parseRecord(serializeRecord(record!))).toEqual(record)
  })
})

describe('parseRecord', () => {
  const valid = serializeRecord(recordFromEvent(messageEvent(), 'session-1'))

  it('rejects malformed JSON', () => {
    expect(parseRecord('{not json')).toBeNull()
    expect(parseRecord('')).toBeNull()
  })

  it('rejects missing or mistyped required fields', () => {
    expect(parseRecord(valid.replace('"msg-1"', '1'))).toBeNull()
    expect(parseRecord(valid.replace('"session-1"', 'null'))).toBeNull()
    expect(parseRecord(valid.replace('"deepseek-chat"', '{}'))).toBeNull()
    expect(parseRecord(valid.replace('"time":1700000000000', '"time":"x"'))).toBeNull()
  })

  it('rejects invalid usage buckets', () => {
    const withBadUsage = valid.replace('"inputTokens":10', '"inputTokens":-10')
    expect(parseRecord(withBadUsage)).toBeNull()
  })

  it('accepts a legacy row with the old field set', () => {
    const legacy = JSON.stringify({
      requestId: 'legacy-1',
      time: 1_700_000_000_000,
      seq: 42,
      sessionId: 's1',
      turn: 3,
      step: 1,
      providerHint: 'deepseek',
      model: 'deepseek-chat',
      origin: 'live',
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: null,
        cacheWriteTokens: 2,
        reasoningTokens: null,
      },
    })
    expect(parseRecord(legacy)).toEqual({
      requestId: 'legacy-1',
      time: 1_700_000_000_000,
      sessionId: 's1',
      model: 'deepseek-chat',
      usage: { inputTokens: 10, outputTokens: 5, cacheWriteTokens: 2 },
    })
  })

  it('accepts a legacy row with null usage', () => {
    const legacy = JSON.stringify({
      requestId: 'legacy-2',
      time: 1_700_000_000_000,
      sessionId: 's1',
      model: 'deepseek-chat',
      usage: null,
    })
    expect(parseRecord(legacy)).toEqual({
      requestId: 'legacy-2',
      time: 1_700_000_000_000,
      sessionId: 's1',
      model: 'deepseek-chat',
    })
  })

  it('normalizes an absent or unknown kind to a plain request', () => {
    const legacy = JSON.stringify({
      requestId: 'legacy-3',
      time: 1_700_000_000_000,
      sessionId: 's1',
      model: 'deepseek-chat',
      usage: { inputTokens: 10, outputTokens: 5 },
    })
    // No kind key at all (a pre-compaction row).
    expect('kind' in parseRecord(legacy)!).toBe(false)
    // An unknown kind value (a future row kind) keeps the row as a request.
    const future = JSON.parse(legacy) as Record<string, unknown>
    future.kind = 'rebalance'
    expect('kind' in parseRecord(JSON.stringify(future))!).toBe(false)
  })

  it('keeps the compaction kind through coercion', () => {
    const row = JSON.stringify({
      requestId: 'compaction:s1:7',
      time: 1_700_000_000_000,
      sessionId: 's1',
      model: 'deepseek-chat',
      kind: 'compaction',
      usage: { inputTokens: 100, outputTokens: 5 },
    })
    expect(parseRecord(row)).toEqual({
      requestId: 'compaction:s1:7',
      time: 1_700_000_000_000,
      sessionId: 's1',
      model: 'deepseek-chat',
      kind: 'compaction',
      usage: { inputTokens: 100, outputTokens: 5 },
    })
  })

  it('keeps the failure kind through coercion', () => {
    const row = JSON.stringify({
      requestId: 'failure:s1:9',
      time: 1_700_000_000_000,
      sessionId: 's1',
      model: 'deepseek-chat',
      kind: 'failure',
    })
    expect(parseRecord(row)).toEqual({
      requestId: 'failure:s1:9',
      time: 1_700_000_000_000,
      sessionId: 's1',
      model: 'deepseek-chat',
      kind: 'failure',
    })
  })

  it('keeps the failure code on failure rows and drops it elsewhere', () => {
    const failure = JSON.stringify({
      requestId: 'failure:s1:9',
      time: 1_700_000_000_000,
      sessionId: 's1',
      model: 'deepseek-chat',
      kind: 'failure',
      failureCode: 'TRANSPORT',
    })
    expect(parseRecord(failure)).toMatchObject({ kind: 'failure', failureCode: 'TRANSPORT' })
    // A non-string code normalizes to omission.
    const badCode = JSON.stringify({ ...JSON.parse(failure), failureCode: 42 })
    expect('failureCode' in parseRecord(badCode)!).toBe(false)
    // A failure code on a plain request row never survives coercion.
    const foreign = JSON.stringify({
      requestId: 'r1',
      time: 1_700_000_000_000,
      sessionId: 's1',
      model: 'm',
      failureCode: 'TRANSPORT',
      usage: { inputTokens: 1, outputTokens: 1 },
    })
    expect('failureCode' in parseRecord(foreign)!).toBe(false)
  })

  it('preserves valid timing fields through parsing and drops invalid ones', () => {
    const valid = JSON.stringify({
      requestId: 'r1',
      time: 1_700_000_000_000,
      sessionId: 's1',
      model: 'm',
      latencyMs: 3200,
      firstTokenLatencyMs: 420,
    })
    expect(parseRecord(valid)).toEqual({
      requestId: 'r1',
      time: 1_700_000_000_000,
      sessionId: 's1',
      model: 'm',
      latencyMs: 3200,
      firstTokenLatencyMs: 420,
    })

    const invalid = JSON.stringify({
      requestId: 'r1',
      time: 1_700_000_000_000,
      sessionId: 's1',
      model: 'm',
      latencyMs: 'fast',
      firstTokenLatencyMs: -50,
    })
    const parsed = parseRecord(invalid)
    expect('latencyMs' in parsed!).toBe(false)
    expect('firstTokenLatencyMs' in parsed!).toBe(false)
  })
})

describe('extractFirstTokenTimeFromStream', () => {
  it('returns undefined for non-array or empty stream', () => {
    expect(extractFirstTokenTimeFromStream(undefined)).toBeUndefined()
    expect(extractFirstTokenTimeFromStream(null)).toBeUndefined()
    expect(extractFirstTokenTimeFromStream([])).toBeUndefined()
  })

  it('extracts from text-chunks run with dt offset', () => {
    const stream = [
      {
        type: 'text-chunks',
        time0: 1000,
        index: 0,
        dt: [50, 40],
        texts: ['', 'hello', 'world'],
      },
    ]
    expect(extractFirstTokenTimeFromStream(stream)).toBe(1050)
  })

  it('extracts from reasoning-chunks run', () => {
    const stream = [
      {
        type: 'reasoning-chunks',
        time0: 2000,
        index: 0,
        dt: [100],
        texts: ['Thinking...'],
      },
    ]
    expect(extractFirstTokenTimeFromStream(stream)).toBe(2000)
  })

  it('extracts from tool-call-chunks with name', () => {
    const stream = [
      {
        type: 'tool-call-chunks',
        time0: 3000,
        index: 0,
        dt: [],
        id: 'call_1',
        name: 'grep_search',
        args: [],
      },
    ]
    expect(extractFirstTokenTimeFromStream(stream)).toBe(3000)
  })

  it('extracts from tool-call-chunks with args', () => {
    const stream = [
      {
        type: 'tool-call-chunks',
        time0: 3000,
        index: 0,
        dt: [25],
        id: 'call_1',
        args: ['', '{"query": "foo"}'],
      },
    ]
    expect(extractFirstTokenTimeFromStream(stream)).toBe(3025)
  })

  it('extracts from raw chunk record', () => {
    const stream = [
      {
        type: 'chunk',
        time: 4000,
        chunk: { type: 'text-delta', index: 0, text: 'Hi' },
      },
    ]
    expect(extractFirstTokenTimeFromStream(stream)).toBe(4000)
  })
})

describe('DeepSeek chat imported history', () => {
  const importedReply = (): SessionEvent<'assistant/message'> => messageEvent({
    provider: 'deepseek-chat-export', model: 'deepseek-chat-export', usage: undefined,
  })
  const exportFailure = (code: string): SessionEvent<'turn/end'> => turnEndEvent({
    reason: { kind: 'error', error: { code, message: 'excluded reply' } },
  })

  it('classifies importer replies and importer turn errors as imported history', () => {
    expect(isImportedHistoryEvent(importedReply())).toBe(true)
    expect(isImportedHistoryEvent(exportFailure('DEEPSEEK_EXPORT_NO_REPLY'))).toBe(true)
    expect(isImportedHistoryEvent(exportFailure('DEEPSEEK_EXPORT_TEMPLATE_RESPONSE'))).toBe(true)
  })

  it('keeps real calls, real failures, and other events out of imported history', () => {
    expect(isImportedHistoryEvent(messageEvent())).toBe(false)
    // A reply under the importer key that carries real usage is billed.
    expect(isImportedHistoryEvent(messageEvent({ provider: 'deepseek-chat-export' }))).toBe(false)
    expect(isImportedHistoryEvent(turnEndEvent())).toBe(false)
    expect(isImportedHistoryEvent(turnEndEvent({ reason: { kind: 'completed' } }))).toBe(false)
    expect(isImportedHistoryEvent(retryEvent())).toBe(false)
  })

  it('records no row for imported history', () => {
    expect(recordOfEvent(importedReply(), 's', '')).toBeNull()
    expect(recordOfEvent(exportFailure('DEEPSEEK_EXPORT_FAILED'), 's', 'deepseek-chat')).toBeNull()
    expect(recordOfEvent(turnEndEvent(), 's', 'deepseek-chat')?.kind).toBe('failure')
  })

  it('reveals no route from an imported reply', () => {
    expect(modelOfEvent(importedReply())).toBeUndefined()
    expect(providerOfEvent(importedReply())).toBeUndefined()
    expect(modelOfEvent(messageEvent())).toBe('deepseek-chat')
    expect(providerOfEvent(messageEvent())).toBe('deepseek')
  })
})

describe('refusal failure billing (extractUsageFromStream & failure usage)', () => {
  it('extracts the last valid usage chunk from a compact assistant stream', () => {
    const stream = [
      { type: 'text-chunks', time0: 1000, index: 0, dt: [], texts: ['partial'] },
      { type: 'chunk', time: 1100, chunk: { type: 'usage', usage: { inputTokens: 120, outputTokens: 15, cacheReadTokens: 64 } } },
    ]
    expect(extractUsageFromStream(stream)).toEqual({ inputTokens: 120, outputTokens: 15, cacheReadTokens: 64 })
    expect(extractUsageFromStream([{ type: 'chunk', time: 1100, chunk: { type: 'usage', usage: { inputTokens: -1, outputTokens: 5 } } }])).toBeUndefined()
    expect(extractUsageFromStream(undefined)).toBeUndefined()
  })

  it('attaches optional billed usage to failure rows and survives JSONL round-trip', () => {
    const row = recordOfEvent(
      turnEndEvent({ reason: { kind: 'error', error: { code: 'CONTENT_REFUSED', message: 'blocked' } } }),
      's1',
      'deepseek-chat',
      true,
      undefined,
      'deepseek-official',
      { inputTokens: 200, outputTokens: 18, cacheReadTokens: 128 },
    )
    expect(row).toMatchObject({
      kind: 'failure',
      failureCode: 'CONTENT_REFUSED',
      model: 'deepseek-chat',
      provider: 'deepseek-official',
      usage: { inputTokens: 200, outputTokens: 18, cacheReadTokens: 128 },
    })
    expect(parseRecord(serializeRecord(row!))).toEqual(row)
  })

  it('preserves failureCode on billed refused aux rows across JSONL round-trip', () => {
    const auxRefused = {
      requestId: 'aux:session-title:1:1',
      time: 1000,
      sessionId: 's1',
      model: 'deepseek-chat',
      kind: 'aux' as const,
      auxKind: 'session-title' as const,
      failureCode: 'CONTENT_REFUSED',
      usage: { inputTokens: 80, outputTokens: 10 },
    }
    expect(parseRecord(serializeRecord(auxRefused))).toEqual(auxRefused)
  })
})

describe('web call rows', () => {
  it('builds a metered row and round-trips it through JSONL', () => {
    const row = recordFromWebCall({
      sessionId: 's1',
      time: 1000,
      seq: 7,
      tool: 'web_search',
      callId: 'call-1',
      queryCount: 2,
      rounds: 2,
      durationMs: 900,
      model: 'deepseek-v4-flash',
      usage: { inputTokens: 300, outputTokens: 50, cacheReadTokens: 7 },
    })
    expect(row).toEqual({
      requestId: 'web:s1:7',
      time: 1000,
      sessionId: 's1',
      model: 'deepseek-v4-flash',
      kind: 'web',
      usage: { inputTokens: 300, outputTokens: 50, cacheReadTokens: 7 },
      web: {
        tool: 'web_search',
        callId: 'call-1',
        queryCount: 2,
        rounds: 2,
        durationMs: 900,
      },
    })
    expect(parseRecord(serializeRecord(row))).toEqual(row)
  })

  it('keeps an unmetered per-search call free of usage, rounds and model', () => {
    const row = recordFromWebCall({
      sessionId: 's1', time: 1000, seq: 3, tool: 'web_search', callId: 'call-1',
    })
    expect(row).toMatchObject({ requestId: 'web:s1:3', kind: 'web', model: '' })
    expect(row.usage).toBeUndefined()
    expect(row.web?.rounds).toBeUndefined()
    expect(parseRecord(serializeRecord(row))).toEqual(row)
  })

  it('records a failed call with its error code', () => {
    const row = recordFromWebCall({
      sessionId: 's1', time: 1000, seq: 3, tool: 'web_search', callId: 'call-1',
      failed: true, errorCode: 'WEB_PROVIDER_ERROR',
    })
    expect(parseRecord(serializeRecord(row))?.web).toMatchObject({
      failed: true,
      errorCode: 'WEB_PROVIDER_ERROR',
    })
  })

  it('normalizes a stored descriptor and drops malformed optional facts', () => {
    const parsed = parseRecord(JSON.stringify({
      requestId: 'web:s1:3',
      time: 1000,
      sessionId: 's1',
      model: '',
      kind: 'web',
      web: { tool: 'web_search', callId: 'call-1', queryCount: 'many', rounds: -1, durationMs: -5 },
    }))
    expect(parsed?.kind).toBe('web')
    expect(parsed?.web).toEqual({ tool: 'web_search', callId: 'call-1' })
  })

  it('reads both usage spellings and rejects an incomplete one', () => {
    expect(extractWebUsage({ input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 2 })).toEqual({
      inputTokens: 10,
      outputTokens: 4,
      cacheReadTokens: 2,
    })
    expect(extractWebUsage({ inputTokens: 10, outputTokens: 4 })).toEqual({ inputTokens: 10, outputTokens: 4 })
    expect(extractWebUsage({ input_tokens: 10 })).toBeUndefined()
    expect(extractWebUsage(undefined)).toBeUndefined()
  })

  it('is a reconcilable, session-log-derived kind', () => {
    expect(isReconcilableKind('web')).toBe(true)
    expect(isReconcilableKind('aux')).toBe(false)
  })
})
