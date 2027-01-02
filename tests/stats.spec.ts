import { mkdtemp, readFile, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readRollup, writeRollup, ROLLUP_AGGREGATE_FORMAT } from '../src/rollup.ts'
import { clearRecordCache, readCachedRecords } from '../src/record-cache.ts'
import { RECENT_LIMIT, attachCosts, buildSummary, filterRecordsBySessions, filterSummary, mergeSummaries, readAllRecords, requestSeriesOf, requestSeriesSplitOf, summarizeRecords, summaryForSessions } from '../src/stats.ts'
import { coerceCloudPricing, pricingContextOf, resolveRate } from '../src/pricing.ts'
import { hourSeries } from '../src/client/day.ts'
import { SessionMetaStore } from '../src/session-meta.ts'
import { createPricingRateResolver, loadCostedStats } from '../src/stats-query.ts'
import type { RateResolver } from '../src/stats.ts'
import type { PricingTable } from '../src/wire.ts'
import { localMinuteOfDay } from '../src/wire.ts'
import type { UsageRecord } from '../src/usage-record.ts'

/** One record with the given time and usage buckets (usage optional); pass
 * `kind: 'compaction'` for a compaction summarize row, `kind: 'failure'`
 * for a failed-request row (no usage by construction); `provider` stamps a
 * route key exactly the way the live recorder does (empty omitted). */
function record(time: number, model: string, usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }, kind?: 'compaction' | 'failure', provider?: string): UsageRecord {
  return {
    requestId: kind === 'compaction' ? `compaction-${time}`
      : kind === 'failure' ? `failure-${time}-${model}`
        : `req-${time}-${model}`,
    time,
    sessionId: 's1',
    model,
    ...(kind !== undefined ? { kind } : {}),
    ...(provider !== undefined && provider !== '' ? { provider } : {}),
    ...usage === undefined || kind === 'failure' ? {} : {
      usage: {
        inputTokens: usage.input ?? 0,
        outputTokens: usage.output ?? 0,
        ...usage.cacheRead === undefined ? {} : { cacheReadTokens: usage.cacheRead },
        ...usage.cacheWrite === undefined ? {} : { cacheWriteTokens: usage.cacheWrite },
      },
    },
  }
}

describe('summarizeRecords', () => {
  it('folds a host-attributed auxiliary request into its session while keeping unowned aux global', () => {
    const owned: UsageRecord = {
      requestId: 'aux:session-title:1:1', time: 1_700_000_000_000, sessionId: 's1', model: 'title-model',
      kind: 'aux', auxKind: 'session-title', usage: { inputTokens: 20, outputTokens: 4 },
    }
    const unowned: UsageRecord = { ...owned, requestId: 'aux:auto-review:1:2', sessionId: '', auxKind: 'auto-review' }
    const summary = summarizeRecords([owned, unowned])
    expect(summary.total.requests).toBe(2)
    expect(summary.bySession).toHaveLength(1)
    expect(summary.bySession[0]!.sessionId).toBe('s1')
    expect(summary.bySession[0]!.totals.requests).toBe(1)
    expect(summary.auxRows).toHaveLength(2)
  })

  it('groups every model dimension under the provider-reported response model first', () => {
    const at = new Date(2026, 0, 15, 12).getTime()
    const summary = summarizeRecords([
      { ...record(at, 'auto/GLM-5.3-Flash', { input: 10, output: 5 }), responseModel: 'glm-5.3-flash' },
      { ...record(at + 1, 'zcode/GLM-5.3-Flash', { input: 1, output: 1 }), responseModel: 'glm-5.3-flash' },
    ])
    // Both routed aliases fold onto one row under the reported name — no
    // provider-prefix stripping or alias regex needed for the grouping key.
    expect(summary.byModel.map(row => row.model)).toEqual(['glm-5.3-flash'])
    expect(summary.byModel[0]!.totals.requests).toBe(2)
    expect(summary.byHour[0]!.model).toBe('glm-5.3-flash')
    expect(summary.rateRows[0]!.model).toBe('glm-5.3-flash')
    expect(summary.bySession[0]!.model).toBe('glm-5.3-flash')
    // The recent window keeps the raw record untouched (both names present).
    expect(summary.recent[0]).toMatchObject({ model: 'zcode/GLM-5.3-Flash', responseModel: 'glm-5.3-flash' })
  })

  it('falls back to the routed name when the adapter reported no response model', () => {
    const at = new Date(2026, 0, 15, 12).getTime()
    const summary = summarizeRecords([
      record(at, 'auto/GLM-5.3-Flash', { input: 10, output: 5 }),
    ])
    expect(summary.byModel.map(row => row.model)).toEqual(['auto/GLM-5.3-Flash'])
  })

  it('matches the model filter against the effective name on record-filtered reads', () => {
    const at = new Date(2026, 0, 15, 12).getTime()
    const records: UsageRecord[] = [
      { ...record(at, 'auto/GLM-5.3-Flash', { input: 10, output: 5 }), responseModel: 'glm-5.3-flash' },
      record(at + 1, 'deepseek-chat', { input: 1, output: 1 }),
    ]
    const summary = summarizeRecords(records)
    const filtered = filterSummary({ dataDir: '/x', ...summary }, undefined, undefined, 'glm-5.3-flash')
    expect(filtered.byModel.map(row => row.model)).toEqual(['glm-5.3-flash'])
    expect(filtered.total.requests).toBe(1)
    // The recent window's record-level filter walks the same effective name.
    expect(requestSeriesOf(records, undefined, undefined, 'glm-5.3-flash')).toHaveLength(1)
  })

  it('folds a failure record into the failures dimension only, never requests', () => {
    const summary = summarizeRecords([
      record(1_700_000_000_000, 'deepseek-chat', { input: 10, output: 5 }),
      { ...record(1_700_000_000_001, 'deepseek-chat', undefined, 'failure'), failureCode: 'RATE_LIMIT' },
      record(1_700_000_000_002, 'deepseek-reasoner', { input: 1, output: 1 }),
    ])
    // requests stays the successful count; failures counts its own rows.
    expect(summary.total.requests).toBe(2)
    expect(summary.total.failures).toBe(1)
    expect(summary.total.inputTokens).toBe(11)
    // The failure code folds into the per-code breakdown.
    expect(summary.total.failuresByCode).toEqual({ RATE_LIMIT: 1 })
    // Every dimension carries the failure count alongside its rows.
    expect(summary.byDay[0]!.totals.failures).toBe(1)
    expect(summary.byHour[0]!.totals.failures).toBe(1)
    expect(summary.byModel.find(row => row.model === 'deepseek-chat')!.totals.failures).toBe(1)
    expect(summary.rateRows[0]!.totals.failures).toBe(1)
    // The recent window carries the failure row verbatim (newest first).
    expect(summary.recent[1]).toMatchObject({ kind: 'failure', model: 'deepseek-chat' })
  })

  it('keeps an unattributed failure out of byModel and byHour', () => {
    const at = new Date(2026, 0, 15, 12).getTime()
    const summary = summarizeRecords([
      record(at, 'deepseek-chat', { input: 10, output: 5 }),
      { ...record(at + 1, '', undefined, 'failure'), failureCode: 'RATE_LIMIT' },
    ])
    expect(summary.total.failures).toBe(1)
    expect(summary.byDay[0]!.totals.failures).toBe(1)
    expect(summary.byModel.map(row => row.model)).toEqual(['deepseek-chat'])
    expect(summary.byHour).toHaveLength(1)
    expect(summary.rateRows.some(row => row.model === '')).toBe(true)
    // Day-range filter rebuilds totals from rateRows, so the unattributed
    // failure must still be in rateRows or the count would vanish.
    const filtered = filterSummary({ dataDir: '/x', ...summary }, '2026-01-15', '2026-01-15')
    expect(filtered.total.failures).toBe(1)
    expect(filtered.byModel.map(row => row.model)).toEqual(['deepseek-chat'])
  })

  it('breaks failures down by code, defaulting a missing code to UNKNOWN', () => {
    const summary = summarizeRecords([
      { ...record(1_700_000_000_000, 'deepseek-chat', undefined, 'failure'), failureCode: 'RATE_LIMIT' },
      { ...record(1_700_000_000_001, 'deepseek-chat', undefined, 'failure'), failureCode: 'RATE_LIMIT' },
      { ...record(1_700_000_000_002, 'deepseek-chat', undefined, 'failure'), failureCode: 'TRANSPORT' },
      record(1_700_000_000_003, 'deepseek-chat', undefined, 'failure'),
    ])
    expect(summary.total.failures).toBe(4)
    expect(summary.total.failuresByCode).toEqual({ RATE_LIMIT: 2, TRANSPORT: 1, UNKNOWN: 1 })
    // The breakdown rides every dimension row, not just the total.
    expect(summary.byDay[0]!.totals.failuresByCode).toEqual({ RATE_LIMIT: 2, TRANSPORT: 1, UNKNOWN: 1 })
    expect(summary.byModel[0]!.totals.failuresByCode).toEqual({ RATE_LIMIT: 2, TRANSPORT: 1, UNKNOWN: 1 })
  })

  it('bills failure rows that carry pre-failure usage without counting them as successful requests', () => {
    const at = new Date(2026, 0, 15, 12).getTime()
    const refusedRow: UsageRecord = {
      requestId: 'failure:s1:2',
      time: at + 1,
      sessionId: 's1',
      model: 'deepseek-chat',
      provider: 'deepseek-official',
      kind: 'failure',
      failureCode: 'CONTENT_REFUSED',
      usage: { inputTokens: 500_000, outputTokens: 100_000, cacheReadTokens: 200_000 },
    }
    const plainFailure = { ...record(at + 2, 'deepseek-chat', undefined, 'failure'), failureCode: 'RATE_LIMIT' }
    const okRow = record(at, 'deepseek-chat', { input: 500_000, output: 100_000 })
    const summary = summarizeRecords([okRow, refusedRow, plainFailure])
    expect(summary.total.requests).toBe(1)
    expect(summary.total.failures).toBe(2)
    expect(summary.total.failuresByCode).toEqual({ CONTENT_REFUSED: 1, RATE_LIMIT: 1 })
    expect(summary.total.inputTokens).toBe(1_000_000)
    expect(summary.total.outputTokens).toBe(200_000)
    expect(summary.total.cacheReadTokens).toBe(200_000)
    const series = requestSeriesOf([okRow, refusedRow, plainFailure])
    expect(series).toHaveLength(2)
    expect(series[1]!.tokens).toBe(800_000)

    const pricing = {
      'deepseek-chat': {
        base: { inputPerMillion: 2, outputPerMillion: 3, cacheReadPerMillion: 0.5 },
        contextTiers: [],
        dailySlots: [],
        timeRules: [],
      },
    }
    const costed = attachCosts({ dataDir: '/x', ...summary }, pricing, new Map())
    // okRow: 0.5*2 + 0.1*3 = 1.3; refusedRow: 0.5*2 + 0.1*3 + 0.2*0.5 = 1.4; total = 2.7
    expect(costed.totalCost).toBeCloseTo(2.7, 6)
  })

  it('merges per-code failure maps key-wise across summaries', () => {
    const at = new Date(2026, 0, 15, 12).getTime()
    const left = summarizeRecords([
      { ...record(at, 'deepseek-chat', undefined, 'failure'), failureCode: 'RATE_LIMIT' },
      { ...record(at + 1, 'deepseek-chat', undefined, 'failure'), failureCode: 'RATE_LIMIT' },
    ])
    const right = summarizeRecords([
      { ...record(at + 2, 'deepseek-chat', undefined, 'failure'), failureCode: 'RATE_LIMIT' },
      { ...record(at + 3, 'deepseek-chat', undefined, 'failure'), failureCode: 'TRANSPORT' },
    ])
    const merged = mergeSummaries(left, right)
    expect(merged.total.failures).toBe(4)
    expect(merged.total.failuresByCode).toEqual({ RATE_LIMIT: 3, TRANSPORT: 1 })
  })

  it('reads a failure-less legacy totals row as zero failures on merge', () => {
    const withFailures = summarizeRecords([
      record(1_700_000_000_000, 'deepseek-chat', undefined, 'failure'),
    ])
    // A legacy rollup side: totals written before the key existed.
    const legacyTotals = { requests: 1, inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }
    const legacy: Parameters<typeof mergeSummaries>[0] = {
      total: legacyTotals,
      byDay: [{ day: '2026-01-14', totals: legacyTotals }],
      byHour: [],
      byModel: [{ model: 'deepseek-chat', totals: legacyTotals }],
      rateRows: [],
      recent: [],
    }
    const merged = mergeSummaries(legacy, withFailures)
    expect(merged.total.requests).toBe(1)
    expect(merged.total.failures).toBe(1)
    expect(Number.isNaN(merged.total.inputTokens)).toBe(false)
  })

  it('folds totals over records, counting requests without usage', () => {
    const summary = summarizeRecords([
      record(1_700_000_000_000, 'deepseek-chat', { input: 10, output: 5, cacheRead: 3 }),
      record(1_700_000_000_001, 'deepseek-chat', { input: 20, output: 7, cacheWrite: 2 }),
      record(1_700_000_000_002, 'deepseek-reasoner'),
    ])
    expect(summary.total).toEqual({
      requests: 3,
      inputTokens: 30,
      outputTokens: 12,
      cacheReadTokens: 3,
      cacheWriteTokens: 2,
      compactions: 0, failures: 0,
    })
  })

  it('folds a compaction record into every dimension and counts it', () => {
    const summary = summarizeRecords([
      record(1_700_000_000_000, 'deepseek-chat', { input: 10, output: 5 }),
      record(1_700_000_000_001, 'deepseek-chat', { input: 280_000, output: 400, cacheRead: 274_000 }, 'compaction'),
      record(1_700_000_000_002, 'deepseek-reasoner', { input: 1, output: 1 }),
    ])
    // requests counts every provider-billed call; compactions singles out the
    // summarize calls (plain requests = 2 here).
    expect(summary.total.requests).toBe(3)
    expect(summary.total.compactions).toBe(1)
    expect(summary.total.inputTokens).toBe(280_011)
    expect(summary.total.outputTokens).toBe(406)
    expect(summary.total.cacheReadTokens).toBe(274_000)
    expect(summary.byModel[0]!.totals.compactions).toBe(1)
    expect(summary.byModel[1]!.totals.compactions).toBe(0)
    expect(summary.rateRows[0]!.totals.compactions).toBe(1)
    // The recent window carries the compaction row verbatim (newest first).
    expect(summary.recent[1]).toMatchObject({ kind: 'compaction', model: 'deepseek-chat' })
  })

  it('bills a compaction record through the same rate chain by its input-side tokens', () => {
    const at = new Date(2026, 0, 15, 10).getTime()
    const summary = summarizeRecords([
      record(at, 'deepseek-chat', { input: 10, output: 5 }),
      record(at, 'deepseek-chat', { input: 540_000, output: 400 }, 'compaction'),
    ], rec => (rec.usage?.inputTokens ?? 0) > 500_000
      ? { ruleStart: 0, ruleEnd: 0, tier: 512_000, slot: -1 }
      : { ruleStart: 0, ruleEnd: 0, tier: 0, slot: -1 })
    // The compaction's huge input lands in the high tier, the plain one does not.
    expect(summary.rateRows.map(row => row.rate.tier)).toEqual([0, 512_000])
    expect(summary.rateRows[1]!.totals.compactions).toBe(1)
  })

  it('groups by local day ascending and by model descending on requests', () => {
    const first = new Date(2026, 0, 15, 12).getTime()
    const second = new Date(2026, 0, 16, 12).getTime()
    const summary = summarizeRecords([
      record(second, 'deepseek-chat', { input: 1, output: 1 }),
      record(second, 'deepseek-reasoner'),
      record(first, 'deepseek-chat', { input: 1, output: 1 }),
    ])
    expect(summary.byDay.map(row => row.day)).toEqual(['2026-01-15', '2026-01-16'])
    expect(summary.byDay[1]!.totals.requests).toBe(2)
    expect(summary.byModel.map(row => row.model)).toEqual(['deepseek-chat', 'deepseek-reasoner'])
    expect(summary.byModel[0]!.totals.requests).toBe(2)
  })

  it('caps the recent window and sorts it descending by time', () => {
    const records = Array.from({ length: RECENT_LIMIT + 5 }, (_, index) =>
      record(1_700_000_000_000 + index, 'deepseek-chat', { input: 1, output: 1 }))
    const summary = summarizeRecords(records)
    expect(summary.recent).toHaveLength(RECENT_LIMIT)
    expect(summary.recent[0]!.time).toBe(records[records.length - 1]!.time)
    const times = summary.recent.map(row => row.time)
    expect([...times].sort((a, b) => b - a)).toEqual(times)
  })

  it('crosses day, model, and rate into rate rows, day then model then rate ascending', () => {
    const first = new Date(2026, 0, 15, 12).getTime()
    const second = new Date(2026, 0, 16, 12).getTime()
    const summary = summarizeRecords([
      record(first, 'deepseek-reasoner', { input: 1, output: 1 }),
      record(first, 'deepseek-chat', { input: 10, output: 5 }),
      record(first, 'deepseek-chat', { input: 1, output: 1 }),
      record(second, 'deepseek-chat', { input: 2, output: 2 }),
    ])
    // Unresolved records fold into the neutral unpriced rate per (day, model).
    const neutral = { ruleStart: 0, ruleEnd: 0, tier: 0, slot: -1 }
    expect(summary.rateRows).toEqual([
      { day: '2026-01-15', model: 'deepseek-chat', rate: neutral, totals: { requests: 2, inputTokens: 11, outputTokens: 6, cacheReadTokens: 0, cacheWriteTokens: 0, compactions: 0, failures: 0 } },
      { day: '2026-01-15', model: 'deepseek-reasoner', rate: neutral, totals: { requests: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, compactions: 0, failures: 0 } },
      { day: '2026-01-16', model: 'deepseek-chat', rate: neutral, totals: { requests: 1, inputTokens: 2, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, compactions: 0, failures: 0 } },
    ])
  })

  it('splits one model\'s day across the rates the resolver assigns per record', () => {
    const at = new Date(2026, 0, 15, 10).getTime()
    // Even-index records price at tier 0, odd ones at tier 512000.
    const summary = summarizeRecords([
      record(at, 'deepseek-chat', { input: 10, output: 5 }),
      record(at, 'deepseek-chat', { input: 1, output: 1 }),
    ], rec => (rec.usage?.inputTokens ?? 0) > 5
      ? { ruleStart: 0, ruleEnd: 0, tier: 512_000, slot: -1 }
      : { ruleStart: 0, ruleEnd: 0, tier: 0, slot: -1 })
    expect(summary.rateRows).toHaveLength(2)
    expect(summary.rateRows.map(row => row.rate.tier)).toEqual([0, 512_000])
    // The token dimensions still fold the model into one row.
    expect(summary.byModel).toHaveLength(1)
    expect(summary.byModel[0]!.totals.requests).toBe(2)
  })

  it('groups by local hour and model, ascending hour then model', () => {
    const morning = new Date(2026, 0, 15, 9, 30).getTime()
    const noon = new Date(2026, 0, 15, 12).getTime()
    const summary = summarizeRecords([
      record(noon, 'deepseek-chat', { input: 2, output: 2 }),
      record(morning, 'deepseek-reasoner', { input: 1, output: 1 }),
      record(morning, 'deepseek-chat', { input: 10, output: 5 }),
    ])
    expect(summary.byHour).toEqual([
      { hour: '2026-01-15T09', model: 'deepseek-chat', totals: { requests: 1, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, compactions: 0, failures: 0 } },
      { hour: '2026-01-15T09', model: 'deepseek-reasoner', totals: { requests: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, compactions: 0, failures: 0 } },
      { hour: '2026-01-15T12', model: 'deepseek-chat', totals: { requests: 1, inputTokens: 2, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, compactions: 0, failures: 0 } },
    ])
    // The same record folds into its day bucket as well.
    expect(summary.byDay[0]!.totals.requests).toBe(3)
  })
})

describe('performance accumulators', () => {
  const at = new Date(2026, 0, 15, 12).getTime()
  /** A streaming sample: 100 output tokens over 1.5s of generation. */
  const stream = { latencyMs: 2000, firstTokenLatencyMs: 500 }

  it('folds timing into the accumulators: streaming samples rank, one-shot rows only count latency', () => {
    const summary = summarizeRecords([
      { ...record(at, 'm1', { input: 10, output: 100 }), ...stream },
      // A second streaming sample: 50 tokens over 0.5s, first token at 1s.
      { ...record(at + 1, 'm1', { input: 10, output: 50 }), latencyMs: 1500, firstTokenLatencyMs: 1000 },
      // Non-streaming: the whole response landed inside the threshold —
      // the latency mean takes it, the speed mean never sees it.
      { ...record(at + 2, 'm1', { input: 10, output: 500 }), latencyMs: 3000, firstTokenLatencyMs: 2900 },
      // No timing at all moves nothing.
      record(at + 3, 'm1', { input: 10, output: 10 }),
      // A failure row never joins a mean.
      record(at + 4, 'm1', undefined, 'failure'),
    ])
    const totals = summary.byModel[0]!.totals
    expect(totals.perfStreamCount).toBe(2)
    expect(totals.perfLatencyMsSum).toBe(2000 + 1500 + 3000)
    expect(totals.perfLatencyCount).toBe(3)
    expect(totals.perfStreamTpsSum).toBeCloseTo(100 / 1.5 + 50 / 0.5, 6)
    expect(totals.perfStreamFirstMsSum).toBe(500 + 1000)
    // The effective-speed accumulators cover the same two streaming samples:
    // total output tokens (150) and total elapsed time (2000 + 1500 ms).
    expect(totals.perfStreamOutputSum).toBe(150)
    expect(totals.perfStreamLatencyMsSum).toBe(3500)
  })

  it('leaves the performance keys unwritten when no record carries timing', () => {
    const summary = summarizeRecords([
      record(at, 'm1', { input: 1, output: 1 }),
      record(at + 1, 'm1', undefined, 'failure'),
    ])
    const totals = summary.byModel[0]!.totals
    expect(totals.perfStreamCount).toBeUndefined()
    expect(totals.perfLatencyMsSum).toBeUndefined()
    expect(totals.perfLatencyCount).toBeUndefined()
  })

  it('merges across summaries and survives the rate-row re-fold of filterSummary', () => {
    const left = summarizeRecords([{ ...record(at, 'm1', { input: 10, output: 100 }), ...stream }])
    const right = summarizeRecords([
      { ...record(at + 86_400_000, 'm1', { input: 10, output: 100 }), ...stream },
      record(at + 86_400_000 + 1, 'm2', { input: 1, output: 1 }),
    ])
    const merged = mergeSummaries(left, right)
    expect(merged.byModel.find(row => row.model === 'm1')!.totals.perfStreamCount).toBe(2)
    // filterSummary rebuilds byModel from the rate rows — the accumulators
    // survive because they ride inside every cell's totals.
    const filtered = filterSummary({ dataDir: '/x', ...merged }, '2026-01-16', '2026-01-16')
    const cell = filtered.byModel.find(row => row.model === 'm1')!.totals
    expect(cell.perfStreamCount).toBe(1)
    expect(cell.perfLatencyMsSum).toBe(2000)
    expect(cell.perfLatencyCount).toBe(1)
    expect(merged.byModel.find(row => row.model === 'm1')!.totals.perfLatencyCount).toBe(2)
  })

  it('derives per-model perf means at the cost layer, over the folded family', () => {
    const summary = summarizeRecords([
      { ...record(at, 'auto/GLM-5.3', { input: 10, output: 100 }), responseModel: 'glm-5.3', ...stream },
      { ...record(at + 1, 'glm-5.3', { input: 10, output: 50 }), latencyMs: 1500, firstTokenLatencyMs: 1000 },
      // One-shot latency joins only the request-latency mean.
      { ...record(at + 2, 'glm-5.3', { input: 10, output: 500 }), latencyMs: 3000, firstTokenLatencyMs: 2900 },
      // No streaming samples → no perf at all.
      record(at + 3, 'cold-model', { input: 1, output: 1 }),
    ])
    // An empty pricing table: perf derives from the timing accumulators,
    // never from prices — the rows all read unpriced and that is fine.
    const costed = attachCosts({ dataDir: '/x', ...summary }, {})
    const glm = costed.byModel.find(row => row.model === 'glm-5.3')!
    expect(glm.perf).toEqual({
      tokensPerSec: (100 / 1.5 + 50 / 0.5) / 2,
      effectiveTokensPerSec: 150 / 3.5,
      firstTokenMs: (500 + 1000) / 2,
      latencyMs: (2000 + 1500 + 3000) / 3,
      timedRequests: 3,
      samples: 2,
    })
    expect(costed.byModel.find(row => row.model === 'cold-model')!.perf).toBeUndefined()
  })

  it('excludes untimed and invalid-timing requests from every performance mean and count', () => {
    const timed = Array.from({ length: 5 }, (_, i) => ({
      ...record(at + i, 'm1', { input: 10, output: 100 }),
      latencyMs: 10_000, firstTokenLatencyMs: 1000,
    }))
    const untimed = Array.from({ length: 95 }, (_, i) => record(at + 5 + i, 'm1', { input: 10, output: 100 }))
    const summary = summarizeRecords([
      ...timed, ...untimed,
      { ...record(at + 100, 'm1'), latencyMs: -1 },
      { ...record(at + 101, 'm1'), latencyMs: NaN },
      { ...record(at + 102, 'm1', undefined, 'failure'), latencyMs: 10_000 },
    ])
    const model = attachCosts({ dataDir: '/x', ...summary }, {}).byModel[0]!
    expect(model.totals.requests).toBe(102)
    expect(model.perf).toEqual({
      tokensPerSec: 100 / 9, effectiveTokensPerSec: 10, firstTokenMs: 1000, latencyMs: 10_000,
      samples: 5, timedRequests: 5,
    })
  })

  it('derives an effective speed that penalizes a long first-token wait at equal decode speed', () => {
    const summary = summarizeRecords([
      // Same 100 tok/s decode and 100 output tokens; only the first-token
      // wait differs (200ms vs 5000ms).
      { ...record(at, 'quick-ttft', { input: 10, output: 100 }), latencyMs: 1200, firstTokenLatencyMs: 200 },
      { ...record(at + 1, 'slow-ttft', { input: 10, output: 100 }), latencyMs: 6000, firstTokenLatencyMs: 5000 },
    ])
    const costed = attachCosts({ dataDir: '/x', ...summary }, {})
    const quick = costed.byModel.find(row => row.model === 'quick-ttft')!.perf!
    const slow = costed.byModel.find(row => row.model === 'slow-ttft')!.perf!
    expect(quick.tokensPerSec).toBeCloseTo(100, 6)
    expect(slow.tokensPerSec).toBeCloseTo(100, 6)
    expect(quick.effectiveTokensPerSec).toBeCloseTo(100 / 1.2, 6)
    expect(slow.effectiveTokensPerSec).toBeCloseTo(100 / 6, 6)
    expect(quick.effectiveTokensPerSec!).toBeGreaterThan(slow.effectiveTokensPerSec!)
  })

  it('derives a per-provider performance split beside the sample-weighted model mean', () => {
    const sample = (offset: number, model: string, provider: string | undefined, output: number, genMs: number) => ({
      ...record(at + offset, model, { input: 10, output }, undefined, provider),
      latencyMs: genMs + 500,
      firstTokenLatencyMs: 500,
    })
    const summary = summarizeRecords([
      // fast: five streaming samples at 100 tok/s.
      ...Array.from({ length: 5 }, (_, i) => sample(i, 'shared-model', 'fast', 100, 1000)),
      // slow: five streaming samples at 50 tok/s.
      ...Array.from({ length: 5 }, (_, i) => sample(10 + i, 'shared-model', 'slow', 50, 1000)),
      // Untimed successful requests carry no performance figure and never
      // surface as an empty provider subrow.
      ...Array.from({ length: 2 }, (_, i) => record(at + 50 + i, 'shared-model', { input: 10, output: 10 }, undefined, 'untimed')),
      // One provider only: no split; the line stays compact.
      ...Array.from({ length: 5 }, (_, i) => sample(20 + i, 'solo-model', 'fast', 100, 1000)),
      ...Array.from({ length: 2 }, (_, i) => record(at + 60 + i, 'solo-model', { input: 10, output: 10 }, undefined, 'solo-untimed')),
      // The unattributed remainder rides beside a named route on the same model.
      ...Array.from({ length: 5 }, (_, i) => sample(30 + i, 'legacy-model', 'fast', 100, 1000)),
      ...Array.from({ length: 5 }, (_, i) => sample(40 + i, 'legacy-model', undefined, 50, 1000)),
    ])
    const costed = attachCosts({ dataDir: '/x', ...summary }, {})
    const shared = costed.byModel.find(row => row.model === 'shared-model')!
    // The aggregate stays the sample-weighted decode mean across routes, and
    // the effective speed folds the streaming samples' first-token wait in.
    expect(shared.perf).toMatchObject({ tokensPerSec: 75, effectiveTokensPerSec: 50, samples: 10, timedRequests: 10 })
    expect(shared.perfByProvider).toEqual([
      { provider: 'fast', perf: { tokensPerSec: 100, effectiveTokensPerSec: 500 / 7.5, firstTokenMs: 500, latencyMs: 1500, timedRequests: 5, samples: 5 } },
      { provider: 'slow', perf: { tokensPerSec: 50, effectiveTokensPerSec: 250 / 7.5, firstTokenMs: 500, latencyMs: 1500, timedRequests: 5, samples: 5 } },
    ])
    const solo = costed.byModel.find(row => row.model === 'solo-model')!
    expect(solo.perfByProvider).toBeUndefined()
    const legacy = costed.byModel.find(row => row.model === 'legacy-model')!
    expect(legacy.perfByProvider?.map(row => row.provider)).toEqual(['fast', ''])
    expect(legacy.perfByProvider?.[1]?.perf?.tokensPerSec).toBe(50)
    // Once a provider filter leaves one route, the split disappears and the
    // aggregate becomes that route's own mean.
    const filtered = filterSummary({ dataDir: '/x', ...summary }, undefined, undefined, undefined, undefined, 'fast')
    const sharedFiltered = attachCosts(filtered, {}).byModel.find(row => row.model === 'shared-model')!
    expect(sharedFiltered.perfByProvider).toBeUndefined()
    expect(sharedFiltered.perf?.tokensPerSec).toBe(100)
    expect(sharedFiltered.perf?.effectiveTokensPerSec).toBeCloseTo(500 / 7.5, 6)
    // Canonical alias folding merges the same provider under two aliases of
    // one priced family into one provider cell.
    const aliased = summarizeRecords([
      ...Array.from({ length: 5 }, (_, i) => sample(i, 'glm-5.3', 'fast', 100, 1000)),
      ...Array.from({ length: 5 }, (_, i) => sample(10 + i, 'glm-alias', 'fast', 50, 1000)),
    ])
    const canonical = new Map([['glm-alias', 'glm-5.3']])
    const merged = attachCosts({ dataDir: '/x', ...aliased }, {}, canonical).byModel
    expect(merged).toHaveLength(1)
    expect(merged[0]!.model).toBe('glm-5.3')
    expect(merged[0]!.perfByProvider).toBeUndefined()
    expect(merged[0]!.perf).toMatchObject({ tokensPerSec: 75, samples: 10 })
  })
})

describe('mergeSummaries', () => {
  it('adds totals and folds per-day and per-model rows by key', () => {
    const dayOne = new Date(2026, 0, 15, 12).getTime()
    const dayTwo = new Date(2026, 0, 16, 12).getTime()
    const left = summarizeRecords([
      record(dayOne, 'deepseek-chat', { input: 10, output: 5 }),
      record(dayOne, 'deepseek-reasoner', { input: 1, output: 1 }),
    ])
    const right = summarizeRecords([
      record(dayOne, 'deepseek-chat', { input: 20, output: 7 }),
      record(dayTwo, 'deepseek-chat', { input: 2, output: 2 }),
    ])
    const merged = mergeSummaries(left, right)
    expect(merged.total).toEqual({
      requests: 4,
      inputTokens: 33,
      outputTokens: 15,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      compactions: 0, failures: 0,
    })
    expect(merged.byDay).toEqual([
      { day: '2026-01-15', totals: { requests: 3, inputTokens: 31, outputTokens: 13, cacheReadTokens: 0, cacheWriteTokens: 0, compactions: 0, failures: 0 } },
      { day: '2026-01-16', totals: { requests: 1, inputTokens: 2, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, compactions: 0, failures: 0 } },
    ])
    expect(merged.byModel).toEqual([
      { model: 'deepseek-chat', totals: { requests: 3, inputTokens: 32, outputTokens: 14, cacheReadTokens: 0, cacheWriteTokens: 0, compactions: 0, failures: 0 } },
      { model: 'deepseek-reasoner', totals: { requests: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, compactions: 0, failures: 0 } },
    ])
  })

  it('merges a compaction-carrying side with a legacy side missing the key', () => {
    const at = new Date(2026, 0, 15, 12).getTime()
    const withCompactions = summarizeRecords([
      record(at, 'deepseek-chat', { input: 280_000, output: 400 }, 'compaction'),
    ])
    // A legacy rollup side: totals written before the key existed.
    const legacyTotals = { requests: 1, inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }
    const legacy: Parameters<typeof mergeSummaries>[0] = {
      total: legacyTotals,
      byDay: [{ day: '2026-01-14', totals: legacyTotals }],
      byHour: [{ hour: '2026-01-14T12', model: 'deepseek-chat', totals: legacyTotals }],
      byModel: [{ model: 'deepseek-chat', totals: legacyTotals }],
      rateRows: [{ day: '2026-01-14', model: 'deepseek-chat', rate: { ruleStart: 0, ruleEnd: 0, tier: 0, slot: -1 }, totals: legacyTotals }],
      recent: [],
    }
    const merged = mergeSummaries(legacy, withCompactions)
    expect(merged.total.requests).toBe(2)
    expect(merged.total.compactions).toBe(1)
    expect(Number.isNaN(merged.total.inputTokens)).toBe(false)
    expect(merged.total.inputTokens).toBe(280_005)
    expect(merged.byModel[0]!.totals.compactions).toBe(1)
  })

  it('keeps only the newest records across both recent windows', () => {
    const leftTimes = Array.from({ length: RECENT_LIMIT }, (_, index) => 1_700_000_000_000 + index)
    const rightTimes = Array.from({ length: RECENT_LIMIT }, (_, index) => 1_700_000_000_100 + index)
    const left = summarizeRecords(leftTimes.map(time => record(time, 'deepseek-chat')))
    const right = summarizeRecords(rightTimes.map(time => record(time, 'deepseek-chat')))
    const merged = mergeSummaries(left, right)
    expect(merged.recent).toHaveLength(RECENT_LIMIT)
    expect(merged.recent.map(row => row.time)).toEqual(
      [...rightTimes].sort((a, b) => b - a))
  })

  it('matches summarizing the concatenated records', () => {
    const records = [
      record(new Date(2026, 0, 14, 23, 59, 59, 999).getTime(), 'deepseek-chat', { input: 3, output: 1, cacheRead: 4 }),
      record(new Date(2026, 0, 15, 0, 0, 0, 1).getTime(), 'deepseek-reasoner', { input: 5, output: 2 }),
      record(new Date(2026, 0, 15, 12).getTime(), 'deepseek-chat', { input: 7, output: 3, cacheWrite: 6 }),
      record(new Date(2026, 0, 16, 12).getTime(), 'deepseek-chat'),
    ]
    const left = summarizeRecords(records.slice(0, 2))
    const right = summarizeRecords(records.slice(2))
    expect(mergeSummaries(left, right)).toEqual(summarizeRecords(records))
  })
})

describe('filterSummary', () => {
  /** Three days (01-14..01-16) × two models, recent spanning all three days. */
  function fixture(): ReturnType<typeof summarizeRecords> & { dataDir: string } {
    const rows: UsageRecord[] = [
      record(new Date(2026, 0, 14, 10).getTime(), 'deepseek-chat', { input: 1, output: 1 }),
      record(new Date(2026, 0, 14, 11).getTime(), 'deepseek-reasoner', { input: 2, output: 2 }),
      record(new Date(2026, 0, 15, 10).getTime(), 'deepseek-chat', { input: 10, output: 10 }),
      record(new Date(2026, 0, 15, 23, 59, 59, 999).getTime(), 'deepseek-chat', { input: 20, output: 20 }),
      record(new Date(2026, 0, 16, 10).getTime(), 'deepseek-reasoner', { input: 100, output: 100 }),
    ]
    return { dataDir: 'C:/data', ...summarizeRecords(rows) }
  }

  it('returns the summary unchanged without filters', () => {
    const summary = fixture()
    expect(filterSummary(summary)).toEqual(summary)
  })

  it('keeps only the requested inclusive day range', () => {
    const filtered = filterSummary(fixture(), '2026-01-15', '2026-01-15')
    expect(filtered.total).toEqual({
      requests: 2, inputTokens: 30, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0, compactions: 0, failures: 0,
    })
    expect(filtered.byDay.map(row => row.day)).toEqual(['2026-01-15'])
    // Per-model rows re-aggregate from the crossed rows, not copied whole.
    expect(filtered.byModel).toEqual([
      { model: 'deepseek-chat', totals: { requests: 2, inputTokens: 30, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0, compactions: 0, failures: 0 } },
    ])
  })

  it('keeps only the requested model', () => {
    const filtered = filterSummary(fixture(), undefined, undefined, 'deepseek-reasoner')
    expect(filtered.total.requests).toBe(2)
    expect(filtered.byDay.map(row => row.day)).toEqual(['2026-01-14', '2026-01-16'])
    expect(filtered.byModel.map(row => row.model)).toEqual(['deepseek-reasoner'])
  })

  it('combines the day range with the model', () => {
    const filtered = filterSummary(fixture(), '2026-01-14', '2026-01-15', 'deepseek-reasoner')
    expect(filtered.total.inputTokens).toBe(2)
    expect(filtered.byDay.map(row => row.day)).toEqual(['2026-01-14'])
  })

  it('filters the recent window by the day range and model', () => {
    const filtered = filterSummary(fixture(), '2026-01-15', '2026-01-16', 'deepseek-chat')
    expect(filtered.recent).toHaveLength(2)
    for (const row of filtered.recent) {
      expect(row.model).toBe('deepseek-chat')
      expect(row.time).toBeGreaterThanOrEqual(new Date(2026, 0, 15).getTime())
      expect(row.time).toBeLessThanOrEqual(new Date(2026, 0, 16, 23, 59, 59, 999).getTime())
    }
  })

  it('filters the hour rows by the day range and model', () => {
    const filtered = filterSummary(fixture(), '2026-01-15', '2026-01-15', 'deepseek-chat')
    expect(filtered.byHour).toEqual([
      { hour: '2026-01-15T10', model: 'deepseek-chat', totals: { requests: 1, inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, compactions: 0, failures: 0 } },
      { hour: '2026-01-15T23', model: 'deepseek-chat', totals: { requests: 1, inputTokens: 20, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, compactions: 0, failures: 0 } },
    ])
    // A model filter drops the other model's hours entirely.
    const reasoner = filterSummary(fixture(), '2026-01-14', '2026-01-16', 'deepseek-reasoner')
    expect(reasoner.byHour.map(row => row.hour)).toEqual(['2026-01-14T11', '2026-01-16T10'])
  })

  it('matches priced aliases of the selected model when a canonical map is given', () => {
    const at = (hour: number): number => new Date(2026, 0, 15, hour).getTime()
    const summary = {
      dataDir: 'C:/data',
      ...summarizeRecords([
        record(at(10), 'deepseek-v4-flash', { input: 10, output: 1 }),
        record(at(11), 'deepseek-v4-flash-0731', { input: 20, output: 2 }),
        record(at(12), 'glm-5.3', { input: 5, output: 1 }),
      ]),
    }
    const canonical = new Map([
      ['deepseek-v4-flash', 'deepseek-v4-flash'],
      ['deepseek-v4-flash-0731', 'deepseek-v4-flash'],
    ])
    const byId = filterSummary(summary, undefined, undefined, 'deepseek-v4-flash', canonical)
    expect(byId.total.requests).toBe(2)
    expect(byId.total.inputTokens).toBe(30)
    expect(byId.byModel.map(row => row.model).sort()).toEqual(['deepseek-v4-flash', 'deepseek-v4-flash-0731'])
    expect(byId.recent).toHaveLength(2)
    // Selecting an alias query also covers the whole family.
    const byAlias = filterSummary(summary, undefined, undefined, 'deepseek-v4-flash-0731', canonical)
    expect(byAlias.total.requests).toBe(2)
    // An unpriced name still matches only itself.
    const unpriced = filterSummary(summary, undefined, undefined, 'glm-5.3', canonical)
    expect(unpriced.total.requests).toBe(1)
    expect(unpriced.byModel.map(row => row.model)).toEqual(['glm-5.3'])
  })
})

describe('filterRecordsBySessions', () => {
  /** Three records: two sessions share a day; one has no usage at all. */
  function fixture(): UsageRecord[] {
    return [
      { ...record(100, 'deepseek-chat', { input: 1 }), sessionId: 'alpha' },
      { ...record(200, 'deepseek-reasoner', { input: 2 }), sessionId: 'alpha' },
      { ...record(300, 'deepseek-chat', { input: 3 }), sessionId: 'child' },
      { ...record(400, 'deepseek-chat'), sessionId: 'child' },
    ]
  }

  it('keeps only the listed sessions, preserving input order', () => {
    const kept = filterRecordsBySessions(fixture(), ['alpha'])
    expect(kept.map(row => row.sessionId)).toEqual(['alpha', 'alpha'])
    expect(kept.every(row => row.requestId !== 'req-300-deepseek-chat')).toBe(true)
  })

  it('aggregates a parent with its children from one id list', () => {
    const kept = filterRecordsBySessions(fixture(), ['alpha', 'child'])
    expect(kept).toHaveLength(4)
  })

  it('returns no records for an unknown session or an empty list', () => {
    expect(filterRecordsBySessions(fixture(), ['nobody'])).toEqual([])
    expect(filterRecordsBySessions(fixture(), [])).toEqual([])
  })
})

describe('requestSeriesOf', () => {
  /** Three records on two days, one without usage. */
  function fixture(): UsageRecord[] {
    return [
      { ...record(new Date(2026, 0, 14, 10).getTime(), 'deepseek-chat', { input: 10, output: 5, cacheRead: 3 }), sessionId: 's1' },
      { ...record(new Date(2026, 0, 15, 11).getTime(), 'deepseek-reasoner', { input: 2, output: 2, cacheWrite: 1 }), sessionId: 's1' },
      { ...record(new Date(2026, 0, 15, 12).getTime(), 'deepseek-chat'), sessionId: 's1' },
    ]
  }

  it('emits one point per request in time order with the summed buckets', () => {
    const series = requestSeriesOf(fixture())
    expect(series).toEqual([
      {
        time: new Date(2026, 0, 14, 10).getTime(),
        tokens: 18,
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 3,
        cacheWriteTokens: 0,
        models: ['deepseek-chat'],
      },
      {
        time: new Date(2026, 0, 15, 11).getTime(),
        tokens: 5,
        inputTokens: 2,
        outputTokens: 2,
        cacheReadTokens: 0,
        cacheWriteTokens: 1,
        models: ['deepseek-reasoner'],
      },
      // A request without usage counts a point with zero tokens.
      { time: new Date(2026, 0, 15, 12).getTime(), tokens: 0, models: ['deepseek-chat'] },
    ])
  })

  it('honours the day range and model filters', () => {
    const series = requestSeriesOf(fixture(), '2026-01-15', '2026-01-15', 'deepseek-reasoner')
    expect(series).toEqual([{
      time: new Date(2026, 0, 15, 11).getTime(),
      tokens: 5,
      inputTokens: 2,
      outputTokens: 2,
      cacheReadTokens: 0,
      cacheWriteTokens: 1,
      models: ['deepseek-reasoner'],
    }])
    expect(requestSeriesOf(fixture(), '2026-01-16')).toEqual([])
  })

  it('excludes failure rows — a failed request plots no token point', () => {
    const withFailure = [
      ...fixture(),
      record(new Date(2026, 0, 15, 13).getTime(), 'deepseek-chat', undefined, 'failure'),
    ]
    const series = requestSeriesOf(withFailure)
    expect(series).toHaveLength(3)
    expect(series.some(point => point.time === new Date(2026, 0, 15, 13).getTime())).toBe(false)
    // The failed attempt folds onto the temporally nearest plotted point for baseline markers.
    expect(series[2]?.failures).toBe(1)
  })

  it('splits auxiliary bypass calls out of main series and folds them onto nearest main points', () => {
    const t0 = new Date(2026, 0, 15, 10, 0).getTime()
    const tAux1 = new Date(2026, 0, 15, 10, 1).getTime()
    const tAux2 = new Date(2026, 0, 15, 10, 2).getTime()
    const t1 = new Date(2026, 0, 15, 10, 10).getTime()
    const records: UsageRecord[] = [
      record(t0, 'deepseek-chat', { inputTokens: 2000, outputTokens: 200, cacheReadTokens: 10000 }),
      {
        requestId: 'aux-title-1',
        time: tAux1,
        sessionId: 's1',
        model: 'deepseek-chat',
        kind: 'aux',
        auxKind: 'session-title',
        usage: { inputTokens: 400, outputTokens: 20 },
      },
      {
        requestId: 'aux-review-1',
        time: tAux2,
        sessionId: 's1',
        model: 'deepseek-chat',
        kind: 'aux',
        auxKind: 'auto-review',
        usage: { inputTokens: 1000, outputTokens: 80, cacheReadTokens: 8000 },
      },
      record(t1, 'deepseek-chat', { inputTokens: 3000, outputTokens: 300, cacheReadTokens: 20000 }),
    ]
    const split = requestSeriesSplitOf(records)
    expect(split.all).toHaveLength(4)
    expect(split.all[1]?.isAux).toBe(true)
    expect(split.all[1]?.auxKind).toBe('session-title')
    expect(split.all[2]?.isAux).toBe(true)
    expect(split.all[2]?.auxKind).toBe('auto-review')

    expect(split.main).toHaveLength(2)
    expect(split.main[0]?.auxDetails).toEqual([
      { kind: 'session-title', count: 1, tokens: 420 },
      { kind: 'auto-review', count: 1, tokens: 9080 },
    ])
    expect(split.main[1]?.auxDetails).toBeUndefined()
    expect(split.auxSummary).toEqual({ count: 2, tokens: 9500 })
  })
})

describe('buildSummary rollup (cold/hot split)', () => {
  /** Fixed clock: today is 2026-01-16 local. */
  const today = (): Date => new Date(2026, 0, 16, 12)

  async function writeDayFile(dir: string, name: string, records: readonly UsageRecord[]): Promise<void> {
    await writeFile(join(dir, name), records.map(row => JSON.stringify(row)).join('\n') + '\n')
  }

  it('absorbs frozen files into a rollup and matches a full read', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-split-'))
    await writeDayFile(dir, 'usage-2026-01-14.jsonl', [record(new Date(2026, 0, 14, 12).getTime(), 'deepseek-chat')])
    await writeDayFile(dir, 'usage-2026-01-15.jsonl', [record(new Date(2026, 0, 15, 12).getTime(), 'deepseek-chat')])
    await writeDayFile(dir, 'usage-2026-01-16.jsonl', [record(new Date(2026, 0, 16, 12).getTime(), 'deepseek-chat')])
    const summary = await buildSummary(dir, today)
    expect(summary).toEqual({ dataDir: dir, ...summarizeRecords(await readAllRecords(dir)) })
    const stored = await readRollup(dir)
    expect(stored?.upto).toBe('2026-01-15')
    expect(stored?.total.requests).toBe(2)
  })

  it('does not reread absorbed files on the next call', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-split-'))
    await writeDayFile(dir, 'usage-2026-01-14.jsonl', [record(new Date(2026, 0, 14, 12).getTime(), 'deepseek-chat')])
    await writeDayFile(dir, 'usage-2026-01-16.jsonl', [record(new Date(2026, 0, 16, 12).getTime(), 'deepseek-chat')])
    const first = await buildSummary(dir, today)
    // Corrupt an absorbed file: the next read must still come from the rollup.
    await writeFile(join(dir, 'usage-2026-01-14.jsonl'), 'garbage that would parse to nothing')
    await expect(buildSummary(dir, today)).resolves.toEqual(first)
  })

  it('advances the rollup over newly frozen files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-split-'))
    await writeDayFile(dir, 'usage-2026-01-14.jsonl', [record(new Date(2026, 0, 14, 12).getTime(), 'deepseek-chat')])
    await buildSummary(dir, today)
    await writeDayFile(dir, 'usage-2026-01-15.jsonl', [record(new Date(2026, 0, 15, 12).getTime(), 'deepseek-chat')])
    const summary = await buildSummary(dir, today)
    expect(summary.total.requests).toBe(2)
    await expect(readRollup(dir)).resolves.toMatchObject({ upto: '2026-01-15', total: { requests: 2 } })
  })

  it('persists the provider dimension and provider-keyed rate rows in the rollup', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-split-'))
    await writeDayFile(dir, 'usage-2026-01-14.jsonl', [
      record(new Date(2026, 0, 14, 12).getTime(), 'deepseek-chat', { input: 1 }, undefined, 'deepseek-official'),
      record(new Date(2026, 0, 14, 13).getTime(), 'deepseek-chat', { input: 2 }),
    ])
    const summary = await buildSummary(dir, today)
    expect(summary.byProvider.map(row => [row.provider, row.totals.requests])).toEqual([
      ['deepseek-official', 1],
      ['', 1],
    ])
    const stored = await readRollup(dir)
    expect(stored?.byProvider).toEqual(summary.byProvider)
    // Same day × model × rate splits per provider; the absent key stays absent.
    expect(stored?.rateRows.map(row => row.provider)).toEqual([undefined, 'deepseek-official'])
  })

  it.each([undefined, 2])('rebuilds aggregate format %s so valid timing counts backfill over history', async (aggregateFormat) => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-split-'))
    const frozenAt = new Date(2026, 0, 15, 12).getTime()
    await writeDayFile(dir, 'usage-2026-01-15.jsonl', [
      { ...record(frozenAt, 'deepseek-chat', { input: 10, output: 100 }), latencyMs: 2000, firstTokenLatencyMs: 500 },
    ])
    await writeDayFile(dir, 'usage-2026-01-16.jsonl', [record(new Date(2026, 0, 16, 12).getTime(), 'deepseek-chat')])
    // A rollup written before the performance feature existed: shape 1 —
    // no aggregateFormat key, no timing accumulators, valid otherwise.
    await writeFile(join(dir, 'rollup.json'), JSON.stringify({
      upto: '2026-01-15',
      ...summarizeRecords([record(frozenAt, 'deepseek-chat', { input: 10, output: 100 })]),
      ...(aggregateFormat === undefined ? {} : { aggregateFormat }),
    }))
    await buildSummary(dir, today)
    const stored = await readRollup(dir)
    // The rebuild rewrites the rollup under the new format with the timing
    // the day files carried all along.
    expect(stored?.aggregateFormat).toBe(ROLLUP_AGGREGATE_FORMAT)
    expect(stored?.total.perfStreamCount).toBe(1)
    expect(stored?.total.perfLatencyCount).toBe(1)
  })

  it('rebuilds the provider dimension out of a format-3 rollup', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-split-'))
    await writeDayFile(dir, 'usage-2026-01-15.jsonl', [
      record(new Date(2026, 0, 15, 12).getTime(), 'deepseek-chat', { input: 10 }, undefined, 'deepseek-official'),
    ])
    await writeDayFile(dir, 'usage-2026-01-16.jsonl', [record(new Date(2026, 0, 16, 12).getTime(), 'deepseek-chat', { input: 5 })])
    // The rollup 0.4.13 wrote: the previous aggregate format, and no
    // provider dimension at all — the format every upgrading user carries.
    const { byProvider: _absent, ...legacy } = summarizeRecords([
      record(new Date(2026, 0, 15, 12).getTime(), 'deepseek-chat', { input: 10 }, undefined, 'deepseek-official'),
    ])
    await writeFile(join(dir, 'rollup.json'), JSON.stringify({
      upto: '2026-01-15',
      ...legacy,
      aggregateFormat: 3,
      sourceFiles: ['usage-2026-01-15.jsonl'],
    }))
    const summary = await buildSummary(dir, today)
    expect(summary.byProvider.map(row => [row.provider, row.totals.requests])).toEqual([
      ['deepseek-official', 1],
      ['', 1],
    ])
    const stored = await readRollup(dir)
    expect(stored?.aggregateFormat).toBe(ROLLUP_AGGREGATE_FORMAT)
    // The rebuilt rollup carries the provider dimension over the absorbed
    // history; today's file is folded in on top of it and is not stored.
    expect(stored?.byProvider.map(row => [row.provider, row.totals.requests])).toEqual([
      ['deepseek-official', 1],
    ])
  })

  it('keeps the vendor table whole when the absorbed history is incomplete', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-split-'))
    await writeDayFile(dir, 'usage-2026-01-16.jsonl', [record(new Date(2026, 0, 16, 12).getTime(), 'deepseek-chat', { input: 5 })])
    // A format-3 rollup whose absorbed day file is gone: the history is
    // incomplete, so the totals survive and the costs hide — but the
    // vendor table must still account for every request, the absorbed
    // half landing in the unattributed group.
    const { byProvider: _absent, ...legacy } = summarizeRecords([
      record(new Date(2026, 0, 15, 12).getTime(), 'deepseek-chat', { input: 10 }),
    ])
    await writeFile(join(dir, 'rollup.json'), JSON.stringify({
      upto: '2026-01-15',
      ...legacy,
      aggregateFormat: 3,
      sourceFiles: ['usage-2026-01-14.jsonl', 'usage-2026-01-15.jsonl'],
    }))
    const summary = await buildSummary(dir, today)
    expect(summary.total.requests).toBe(2)
    expect(summary.byProvider.reduce((sum, row) => sum + row.totals.requests, 0)).toBe(summary.total.requests)
  })

  it('keeps a current-format rollup: absorbed files stay unread, timing intact', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-split-'))
    await writeDayFile(dir, 'usage-2026-01-15.jsonl', [
      { ...record(new Date(2026, 0, 15, 12).getTime(), 'deepseek-chat', { input: 10, output: 100 }), latencyMs: 2000, firstTokenLatencyMs: 500 },
    ])
    await writeDayFile(dir, 'usage-2026-01-16.jsonl', [record(new Date(2026, 0, 16, 12).getTime(), 'deepseek-chat')])
    await buildSummary(dir, today)
    // Corrupt an absorbed frozen file: a current-format rollup must serve
    // from the rollup alone and keep its backfilled timing.
    await writeFile(join(dir, 'usage-2026-01-15.jsonl'), 'garbage that would parse to nothing')
    const summary = await buildSummary(dir, today)
    expect(summary.total.perfStreamCount).toBe(1)
  })

  it('folds a yesterday-keyed record from today’s file into yesterday’s bucket', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-split-'))
    await writeDayFile(dir, 'usage-2026-01-15.jsonl', [record(new Date(2026, 0, 15, 12).getTime(), 'deepseek-chat', { input: 1, output: 1 })])
    await writeDayFile(dir, 'usage-2026-01-16.jsonl', [record(new Date(2026, 0, 15, 23, 59, 59, 999).getTime(), 'deepseek-chat', { input: 1, output: 1 })])
    const summary = await buildSummary(dir, today)
    expect(summary.byDay).toEqual([
      { day: '2026-01-15', totals: { requests: 2, inputTokens: 2, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, compactions: 0, failures: 0 } },
    ])
  })

  it.each([
    { aggregateFormat: 5 },
    { aggregateFormat: ROLLUP_AGGREGATE_FORMAT },
    { aggregateFormat: ROLLUP_AGGREGATE_FORMAT, hourRateRows: [] },
  ])('rebuilds hourly rates and bills the same hour across frozen and live files at each context tier (%o)', async shape => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-hourly-rates-'))
    const frozenName = 'usage-2026-01-15.jsonl'
    const hotName = 'usage-2026-01-16.jsonl'
    const at = new Date(2026, 0, 15, 10).getTime()
    const short = record(at, 'tiered', { input: 20_000 }, undefined, 'api')
    const long = record(at + 1000, 'tiered', { input: 160_000 }, undefined, 'api')
    const context = pricingContextOf(coerceCloudPricing({
      currency: 'RMB',
      models: [{
        modelId: 'tiered', inputCostPerMillion: 10, outputCostPerMillion: 10,
        contextTiers: [{ threshold: 100_000, inputCostPerMillion: 20, outputCostPerMillion: 20 }],
      }],
    }))
    const resolve = createPricingRateResolver(context)
    const options = { fingerprint: context.fingerprint, isCurrent: async () => true }
    await writeDayFile(dir, frozenName, [short])
    await writeDayFile(dir, hotName, [long])
    const { hourRateRows: _rates, ...legacy } = summarizeRecords([short], resolve)
    await writeRollup(dir, { upto: '2026-01-15', ...legacy, ...shape, pricingFingerprint: context.fingerprint, sourceFiles: [frozenName] })

    const built = await buildSummary(dir, today, resolve, undefined, options)
    expect(built.hourRateRows?.map(row => row.rate.tier)).toEqual([0, 100_000])
    const costed = attachCosts(filterSummary(built, '2026-01-15', '2026-01-15', 'tiered'), context.table)
    expect(costed.byHour).toHaveLength(1)
    expect(costed.byHour[0]?.totals).toMatchObject({ requests: 2, inputTokens: 180_000 })
    expect(costed.byHour[0]?.cost).toBeCloseTo(3.4, 12)
    expect(costed.byHour[0]?.inputCost).toBeCloseTo(3.4, 12)
    expect(costed.totalCost).toBeCloseTo(3.4, 12)
    const persisted = JSON.parse(await readFile(join(dir, 'rollup.json'), 'utf8'))
    expect(persisted).toMatchObject({ aggregateFormat: ROLLUP_AGGREGATE_FORMAT, hourRateRows: [{ rate: { tier: 0 } }] })
    expect(persisted).not.toHaveProperty('byHour')
    await expect(readFile(join(dir, frozenName), 'utf8')).resolves.toBe(`${JSON.stringify(short)}\n`)
    await expect(readFile(join(dir, hotName), 'utf8')).resolves.toBe(`${JSON.stringify(long)}\n`)
    await unlink(join(dir, frozenName))
    await expect(buildSummary(dir, today, resolve, undefined, options)).resolves.toEqual(built)
    const tomorrow = (): Date => new Date(2026, 0, 17, 12)
    await expect(buildSummary(dir, tomorrow, resolve, undefined, options)).resolves.toEqual(built)
    const frozen = await readRollup(dir)
    expect(frozen?.hourRateRows?.map(row => row.rate.tier)).toEqual([0, 100_000])
  })

  it.each([
    { aggregateFormat: 5 },
    { aggregateFormat: ROLLUP_AGGREGATE_FORMAT },
    { aggregateFormat: ROLLUP_AGGREGATE_FORMAT, hourRateRows: [] },
  ])('keeps cached hourly usage and hides costs when hourly rates cannot be recovered (%o)', async shape => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-hourly-incomplete-'))
    const at = new Date(2026, 0, 15, 10).getTime()
    const { hourRateRows: _rates, ...legacy } = summarizeRecords([record(at, 'm', { input: 20_000 })])
    const rollup = { upto: '2026-01-15', ...legacy, ...shape, pricingFingerprint: 'same' }
    await writeRollup(dir, rollup)
    const path = join(dir, 'rollup.json')
    const original = await readFile(path, 'utf8')
    await writeDayFile(dir, 'usage-2026-01-16.jsonl', [record(at + 1000, 'm', { input: 160_000 })])

    const built = await buildSummary(dir, today, undefined, undefined, { fingerprint: 'same', isCurrent: async () => true })
    expect(built.costState).toBe('history-incomplete')
    expect(built.hourRateRows).toBeUndefined()
    const costed = attachCosts(built, { m: { base: { inputPerMillion: 10, outputPerMillion: 10 }, contextTiers: [], dailySlots: [], timeRules: [] } })
    expect(costed.byHour).toHaveLength(1)
    expect(costed.byHour[0]?.totals.inputTokens).toBe(180_000)
    expect(costed.byHour[0]).not.toHaveProperty('cost')
    expect(costed.byHour[0]).not.toHaveProperty('inputCost')
    expect(costed.byHour[0]).not.toHaveProperty('peakCost')
    expect(costed.bucketCosts).toBeUndefined()
    await expect(readFile(path, 'utf8')).resolves.toBe(original)
  })

  it.each([true, false])('handles a partially missing current-format hourly cache (source available: %s)', async sourceAvailable => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-hourly-partial-'))
    const frozenName = 'usage-2026-01-15.jsonl'
    const path = join(dir, 'rollup.json')
    const records = [9, 10].map(hour => record(new Date(2026, 0, 15, hour).getTime(), 'm', { input: 100_000 }))
    const options = { fingerprint: 'same', isCurrent: async () => true }
    await writeDayFile(dir, frozenName, records)
    const initial = await buildSummary(dir, today, undefined, undefined, options)
    const stored = JSON.parse(await readFile(path, 'utf8')) as { hourRateRows: unknown[] }
    expect(stored.hourRateRows).toHaveLength(2)
    stored.hourRateRows.pop()
    const partial = JSON.stringify(stored)
    await writeFile(path, partial)
    if (!sourceAvailable) await unlink(join(dir, frozenName))

    const summary = await buildSummary(dir, today, undefined, undefined, options)
    const costed = attachCosts(summary, { m: {
      base: { inputPerMillion: 10, outputPerMillion: 10 }, contextTiers: [], dailySlots: [], timeRules: [],
    } })
    expect(summary.total).toEqual(initial.total)
    if (sourceAvailable) {
      expect(costed.costState).toBe('ready')
      expect(costed.byDay[0]?.cost).toBe(2)
      expect(costed.byHour.map(row => row.cost)).toEqual([1, 1])
      expect((await readRollup(dir))?.hourRateRows).toEqual(initial.hourRateRows)
    } else {
      expect(costed.costState).toBe('history-incomplete')
      expect(costed.byDay).toEqual(initial.byDay)
      expect(costed.byHour).toEqual(initial.byHour.slice(0, 1))
      expect(summary.hourRateRows).toBeUndefined()
      await expect(readFile(path, 'utf8')).resolves.toBe(partial)
    }
  })

  it('rebuilds a corrupt rollup from the day files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-split-'))
    await writeDayFile(dir, 'usage-2026-01-14.jsonl', [record(new Date(2026, 0, 14, 12).getTime(), 'deepseek-chat')])
    await writeDayFile(dir, 'usage-2026-01-16.jsonl', [record(new Date(2026, 0, 16, 12).getTime(), 'deepseek-chat')])
    await writeFile(join(dir, 'rollup.json'), 'not json')
    const summary = await buildSummary(dir, today)
    expect(summary.total.requests).toBe(2)
    await expect(readRollup(dir)).resolves.toMatchObject({ upto: '2026-01-14' })
  })

  it('writes no rollup while only today’s file exists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-split-'))
    await writeDayFile(dir, 'usage-2026-01-16.jsonl', [record(new Date(2026, 0, 16, 12).getTime(), 'deepseek-chat')])
    const summary = await buildSummary(dir, today)
    expect(summary.total.requests).toBe(1)
    await expect(readRollup(dir)).resolves.toBeNull()
  })

  it('does not recount absorbed files when the clock steps back', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-split-'))
    const absorbed = record(new Date(2026, 0, 17, 12).getTime(), 'deepseek-chat')
    await writeDayFile(dir, 'usage-2026-01-17.jsonl', [absorbed])
    await writeRollup(dir, { upto: '2026-01-18', ...summarizeRecords([absorbed]) })
    const summary = await buildSummary(dir, today)
    expect(summary.total.requests).toBe(1)
  })

  it('skips rows appended to an already-absorbed frozen file until the rollup is dropped', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-split-'))
    await writeDayFile(dir, 'usage-2026-01-14.jsonl', [record(new Date(2026, 0, 14, 12).getTime(), 'deepseek-chat', { input: 1, output: 1 })])
    // Absorb the frozen file: the rollup now covers 2026-01-14.
    await buildSummary(dir, today)
    // A sync backfills another row into that same frozen file — the
    // cross-midnight shape: the sync's clock still names an absorbed day.
    await writeDayFile(dir, 'usage-2026-01-14.jsonl', [
      record(new Date(2026, 0, 14, 12).getTime(), 'deepseek-chat', { input: 1, output: 1 }),
      record(new Date(2026, 0, 14, 13).getTime(), 'deepseek-chat', { input: 280_000, output: 400 }, 'compaction'),
    ])
    // The absorbed file is not re-read, so the appended row is invisible…
    const stale = await buildSummary(dir, today)
    expect(stale.total.requests).toBe(1)
    // …until the derived rollup is dropped — what the post-sync invalidation
    // does. The rebuild reads every day file again and the backfilled
    // compaction lands in the totals.
    await unlink(join(dir, 'rollup.json'))
    clearRecordCache(dir)
    const rebuilt = await buildSummary(dir, today)
    expect(rebuilt.total.requests).toBe(2)
    expect(rebuilt.total.compactions).toBe(1)
    expect(rebuilt.total.inputTokens).toBe(280_001)
  })
})

describe('readAllRecords / buildSummary', () => {
  it('reads day files in order, skipping malformed lines and foreign files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-stats-'))
    await writeFile(join(dir, 'usage-2026-01-15.jsonl'), [
      JSON.stringify(record(1, 'deepseek-chat', { input: 1, output: 1 })),
      'not json',
      '',
    ].join('\n'))
    await writeFile(join(dir, 'usage-2026-01-16.jsonl'), JSON.stringify(record(2, 'deepseek-chat')))
    await writeFile(join(dir, 'notes.txt'), 'ignored')
    const records = await readAllRecords(dir)
    expect(records.map(row => row.requestId)).toEqual(['req-1-deepseek-chat', 'req-2-deepseek-chat'])
    const summary = await buildSummary(dir)
    expect(summary.dataDir).toBe(dir)
    expect(summary.total.requests).toBe(2)
    expect(summary.total.inputTokens).toBe(1)
  })

  it('returns an empty summary for an absent data directory', async () => {
    const dir = join(tmpdir(), `token-usage-absent-${Date.now()}`)
    const records = await readAllRecords(dir)
    expect(records).toEqual([])
    const summary = await buildSummary(dir)
    expect(summary.total.requests).toBe(0)
    expect(summary.byDay).toEqual([])
    expect(summary.byHour).toEqual([])
    expect(summary.byModel).toEqual([])
    expect(summary.recent).toEqual([])
  })
})

describe('provider dimension', () => {
  const at = new Date(2026, 0, 15, 10).getTime()

  it('groups by route key, keeps the unattributed remainder as its own sinking row, and splits rate rows per provider', () => {
    const rows: UsageRecord[] = [
      record(at, 'deepseek-chat', { input: 10 }, undefined, 'deepseek-official'),
      record(at + 1, 'deepseek-chat', { input: 20 }, undefined, 'deepseek-official'),
      record(at + 2, 'deepseek-chat', { input: 30 }, undefined, 'zai-coding-cn'),
      // Pre-field history and an unowned auxiliary call: no route key.
      record(at + 3, 'deepseek-chat', { input: 40 }),
      { requestId: 'aux:session-title:1:1', time: at + 4, sessionId: '', model: 'deepseek-chat', kind: 'aux', auxKind: 'session-title', usage: { inputTokens: 50, outputTokens: 5 } },
    ]
    const summary = summarizeRecords(rows)
    // Requests descending; the unattributed group sinks below named routes
    // whatever its volume (aux rows count into their provider group too).
    expect(summary.byProvider.map(row => [row.provider, row.totals.requests])).toEqual([
      ['deepseek-official', 2],
      ['zai-coding-cn', 1],
      ['', 2],
    ])
    expect(summary.byProvider[2].totals.inputTokens).toBe(90)
    // Same day × model × rate splits per provider; absent key stays absent.
    expect(summary.rateRows.map(row => row.provider)).toEqual([
      undefined, 'deepseek-official', 'zai-coding-cn',
    ])
  })

  it('merges provider rows key-wise, folding both sides\' unattributed groups', () => {
    const attributed = summarizeRecords([record(at, 'deepseek-chat', { input: 1 }, undefined, 'deepseek-official')])
    const legacy = summarizeRecords([record(at + 1, 'deepseek-chat', { input: 2 })])
    const merged = mergeSummaries(attributed, legacy)
    expect(merged.byProvider.map(row => [row.provider, row.totals.requests])).toEqual([
      ['deepseek-official', 1],
      ['', 1],
    ])
    // A hand-built in-memory side without the dimension still reconciles:
    // the provider rows are rebuilt from the rate rows, so the legacy
    // side's usage lands in the unattributed group instead of vanishing
    // from the vendor table while it stays in the totals.
    const bare = mergeSummaries(attributed, { ...legacy, byProvider: undefined } as typeof legacy)
    expect(bare.byProvider.map(row => [row.provider, row.totals.requests])).toEqual([
      ['deepseek-official', 1],
      ['', 1],
    ])
    expect(merged.rateRows.map(row => row.provider)).toEqual([undefined, 'deepseek-official'])
  })

  it('keeps the provider rows summing to the top line on every path', () => {
    const records = [
      record(at, 'deepseek-chat', { input: 1 }, undefined, 'deepseek-official'),
      record(at + 1, 'deepseek-chat', { input: 2 }),
      record(at + 2, 'deepseek-chat', { input: 4 }, undefined, 'zai-coding-cn'),
    ]
    const summed = (rows: readonly { totals: { requests: number } }[]): number =>
      rows.reduce((sum, row) => sum + row.totals.requests, 0)
    const summary = summarizeRecords(records)
    expect(summed(summary.byProvider)).toBe(summary.total.requests)
    // The same invariant under a merge, under a day-range filter, and under
    // the session-scoped fold: the vendor table and the top line always
    // describe the same usage.
    const merged = mergeSummaries(summary, summarizeRecords([record(at + 3, 'deepseek-chat', { input: 8 })]))
    expect(summed(merged.byProvider)).toBe(merged.total.requests)
    const filtered = filterSummary({ dataDir: 'C:/data', ...merged }, '2026-01-15', '2026-01-15')
    expect(summed(filtered.byProvider)).toBe(filtered.total.requests)
    const scoped = summaryForSessions(merged, ['s1'])
    expect(summed(scoped.byProvider)).toBe(scoped.total.requests)
  })

  it('re-aggregates the provider dimension under a day-range filter', () => {
    const summary = { dataDir: 'C:/data', ...summarizeRecords([
      record(new Date(2026, 0, 14, 10).getTime(), 'deepseek-chat', { input: 1 }, undefined, 'deepseek-official'),
      record(new Date(2026, 0, 15, 10).getTime(), 'deepseek-chat', { input: 10 }, undefined, 'zai-coding-cn'),
      record(new Date(2026, 0, 15, 11).getTime(), 'deepseek-chat', { input: 20 }),
    ]) }
    const filtered = filterSummary(summary, '2026-01-15', '2026-01-15')
    expect(filtered.byProvider.map(row => [row.provider, row.totals.requests])).toEqual([
      ['zai-coding-cn', 1],
      ['', 1],
    ])
  })

  it('rebuilds provider rows from session cells on the cached fallback', () => {
    const summary = summarizeRecords([
      record(at, 'deepseek-chat', { input: 1 }, undefined, 'deepseek-official'),
      record(at + 1, 'deepseek-chat', { input: 2 }),
      record(at + 2, 'deepseek-chat', { input: 4 }, undefined, 'zai-coding-cn'),
    ])
    const other = summarizeRecords([record(at + 3, 'deepseek-chat', { input: 8 }, undefined, 'kimi-coding')])
    const whole = mergeSummaries(summary, { ...other, bySession: other.bySession.map(row => ({ ...row, sessionId: 's2' })) })
    const scoped = summaryForSessions(whole, ['s1'])
    expect(scoped.byProvider.map(row => [row.provider, row.totals.requests])).toEqual([
      ['deepseek-official', 1],
      ['zai-coding-cn', 1],
      ['', 1],
    ])
  })

  it('bills per-provider costs from the same rate rows as byModel', () => {
    const pricing: PricingTable = {
      'deepseek-chat': {
        base: { inputPerMillion: 2, outputPerMillion: 8, cacheReadPerMillion: 0.5 },
        contextTiers: [], dailySlots: [], timeRules: [],
      },
    }
    const summary = { dataDir: 'C:/data', ...summarizeRecords([
      record(at, 'deepseek-chat', { input: 1_000_000, output: 500_000, cacheRead: 250_000 }, undefined, 'deepseek-official'),
      record(at + 1, 'deepseek-chat', { input: 1_000_000 }, undefined, 'deepseek-official'),
      record(at + 2, 'deepseek-chat', { input: 1_000_000 }),
    ]) }
    const costed = attachCosts(summary, pricing)
    // deepseek-official: (2+4+0.125) + 2; unattributed: 2 — the column sums
    // to the summary card, and the unpriced remainder is billed as its own
    // group rather than dropped.
    expect(costed.byProvider.map(row => [row.provider, row.cost])).toEqual([
      ['deepseek-official', 2 + 4 + 0.125 + 2],
      ['', 2],
    ])
    expect(costed.byProvider.reduce((sum, row) => sum + row.cost, 0)).toBe(costed.totalCost)
  })
})

describe('attachCosts', () => {
  const pricing: PricingTable = {
    'deepseek-chat': {
      base: { inputPerMillion: 2, outputPerMillion: 8, cacheReadPerMillion: 0.5 },
      contextTiers: [],
      dailySlots: [],
      timeRules: [],
    },
  }

  function tokenSummary(): ReturnType<typeof summarizeRecords> & { dataDir: string } {
    return {
      dataDir: 'C:/data',
      ...summarizeRecords([
        record(1, 'deepseek-chat', { input: 1_000_000, output: 500_000, cacheRead: 250_000 }),
        record(2, 'deepseek-reasoner', { input: 1_000_000, output: 1_000_000 }),
      ]),
    }
  }

  it('bills per-model costs, the total, and the pricing table', () => {
    const summary = attachCosts(tokenSummary(), pricing)
    expect(summary.byModel).toEqual([
      {
        model: 'deepseek-chat',
        totals: expect.objectContaining({ requests: 1 }),
        cost: 2 + 4 + 0.125,
        cacheSavedCost: 0.375,
      },
      {
        model: 'deepseek-reasoner',
        totals: expect.objectContaining({ requests: 1 }),
        cost: 0,
      },
    ])
    expect(summary.cacheSavedCost).toBeCloseTo(0.375, 10)
    expect(summary.totalCost).toBe(2 + 4 + 0.125)
    expect(summary.unpricedModels).toEqual(['deepseek-reasoner'])
    expect(summary.pricing).toEqual(pricing)
  })

  it('prices each rate row through its identity and re-prices after an update', () => {
    // One record at the rule rate, one at the base rate: same model, same day.
    const at = new Date(2026, 0, 15, 10).getTime()
    const resolve: RateResolver = rec => rec.requestId.endsWith('r1')
      ? { ruleStart: 0, ruleEnd: 4_102_415_999, tier: 0, slot: -1 }
      : { ruleStart: 0, ruleEnd: 0, tier: 0, slot: -1 }
    const r1 = { ...record(at, 'deepseek-chat', { input: 1_000_000, output: 0 }), requestId: 'r1' }
    const r2 = { ...record(at, 'deepseek-chat', { input: 1_000_000, output: 0 }), requestId: 'r2' }
    const base = {
      dataDir: 'C:/data',
      ...summarizeRecords([r1, r2], resolve),
    }
    const discounted: PricingTable = {
      'deepseek-chat': {
        base: { inputPerMillion: 2, outputPerMillion: 8 },
        contextTiers: [],
        dailySlots: [],
        timeRules: [{ startTime: 0, endTime: 4_102_415_999, rates: { inputPerMillion: 1, outputPerMillion: 4 } }],
      },
    }
    // Row r1 billed at the rule rate (¥1), row r2 at the base rate (¥2).
    const summary = attachCosts(base, discounted)
    expect(summary.byModel[0]!.cost).toBe(1 + 2)
    expect(summary.totalCost).toBe(3)
    // A price update re-prices the same identities with no re-aggregation.
    const repriced = attachCosts(base, {
      'deepseek-chat': {
        ...discounted['deepseek-chat']!,
        timeRules: [{ startTime: 0, endTime: 4_102_415_999, rates: { inputPerMillion: 0.5, outputPerMillion: 2 } }],
      },
    })
    expect(repriced.totalCost).toBe(0.5 + 2)
  })

  it('leaves the token aggregation untouched while deriving per-day and per-hour costs', () => {
    const before = tokenSummary()
    const summary = attachCosts(before, pricing)
    expect(summary.total).toEqual(before.total)
    expect(summary.byDay.map(({ day, totals }) => ({ day, totals }))).toEqual(before.byDay)
    expect(summary.byHour.map(({ hour, model, totals }) => ({ hour, model, totals }))).toEqual(before.byHour)
    expect(summary.byDay.reduce((sum, row) => sum + (row.cost ?? 0), 0)).toBeCloseTo(summary.totalCost)
    expect(before.byDay.every(row => row.cost === undefined)).toBe(true)
    expect(summary.rateRows).toEqual(before.rateRows)
    expect(summary.recent).toEqual(before.recent)
    expect(summary.dataDir).toBe(before.dataDir)
  })

  it('folds alias usage onto the priced model-id', () => {
    const rates = {
      base: { inputPerMillion: 1, outputPerMillion: 2 },
      contextTiers: [],
      dailySlots: [],
      timeRules: [],
    }
    const table: PricingTable = {
      'deepseek-v4-flash': rates,
      'deepseek-v4-flash-0731': rates,
    }
    const canonical = new Map([
      ['deepseek-v4-flash', 'deepseek-v4-flash'],
      ['deepseek-v4-flash-0731', 'deepseek-v4-flash'],
    ])
    const summary = attachCosts({
      dataDir: 'C:/data',
      ...summarizeRecords([
        record(1, 'deepseek-v4-flash', { input: 1_000_000, output: 0 }),
        record(2, 'deepseek-v4-flash-0731', { input: 1_000_000, output: 0 }),
      ]),
    }, table, canonical)
    expect(summary.byModel).toEqual([
      {
        model: 'deepseek-v4-flash',
        totals: expect.objectContaining({ requests: 2, inputTokens: 2_000_000 }),
        cost: 2,
      },
    ])
    expect(summary.totalCost).toBe(2)
    expect(summary.unpricedModels).toEqual([])
    // rateRows stay keyed by the raw name so a later feed can regroup.
    expect(summary.rateRows.map(row => row.model).sort()).toEqual([
      'deepseek-v4-flash',
      'deepseek-v4-flash-0731',
    ])
  })

  it('bills through the reported response model without any alias pattern', () => {
    // The feed only names the canonical id; the routed alias resolves only
    // because the record carries the provider-reported response model.
    const table: PricingTable = {
      'glm-5.3-flash': {
        base: { inputPerMillion: 1, outputPerMillion: 2 },
        contextTiers: [],
        dailySlots: [],
        timeRules: [],
      },
    }
    const summary = attachCosts({
      dataDir: 'C:/data',
      ...summarizeRecords([
        { ...record(1, 'zcode/GLM-5.3-Flash-Trial', { input: 1_000_000 }), responseModel: 'glm-5.3-flash' },
      ]),
    }, table)
    expect(summary.byModel).toEqual([
      { model: 'glm-5.3-flash', totals: expect.objectContaining({ requests: 1 }), cost: 1 },
    ])
    expect(summary.totalCost).toBe(1)
    expect(summary.unpricedModels).toEqual([])
  })

  it('leaves unpriced names unmerged', () => {
    const summary = attachCosts({
      dataDir: 'C:/data',
      ...summarizeRecords([
        record(1, 'foo-model', { input: 1 }),
        record(2, 'bar-model', { input: 1 }),
      ]),
    }, {}, new Map())
    expect(summary.byModel.map(row => row.model)).toEqual(['bar-model', 'foo-model'])
    expect(summary.unpricedModels).toEqual(['bar-model', 'foo-model'])
  })
})

describe('readCachedRecords', () => {
  afterEach(() => { clearRecordCache() })

  /** Fixed clock: today is 2026-01-16 local, so the 14th/15th files are frozen. */
  const today = (): Date => new Date(2026, 0, 16, 12)

  async function writeDay(dir: string, name: string, records: readonly UsageRecord[]): Promise<void> {
    await writeFile(join(dir, name), records.map(row => JSON.stringify(row)).join('\n') + '\n')
  }

  it('does not reread a frozen day file on the next call', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-cache-cold-'))
    await writeDay(dir, 'usage-2026-01-14.jsonl', [record(new Date(2026, 0, 14, 12).getTime(), 'deepseek-chat', { input: 1, output: 1 })])
    const first = await readCachedRecords(dir, today)
    expect(first).toHaveLength(1)
    expect(first[0]!.usage?.inputTokens).toBe(1)
    // Corrupt the frozen file: the next read must still come from memory.
    await writeFile(join(dir, 'usage-2026-01-14.jsonl'), 'garbage that would parse to nothing')
    const second = await readCachedRecords(dir, today)
    expect(second).toEqual(first)
  })

  it('re-reads today\'s file after it grows', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-cache-hot-'))
    const noon = new Date(2026, 0, 16, 12).getTime()
    await writeDay(dir, 'usage-2026-01-16.jsonl', [record(noon, 'deepseek-chat', { input: 1, output: 1 })])
    expect(await readCachedRecords(dir, today)).toHaveLength(1)
    await writeDay(dir, 'usage-2026-01-16.jsonl', [
      record(noon, 'deepseek-chat', { input: 1, output: 1 }),
      record(noon + 1, 'deepseek-chat', { input: 2, output: 2 }),
    ])
    const second = await readCachedRecords(dir, today)
    expect(second).toHaveLength(2)
    expect(second[1]!.usage?.inputTokens).toBe(2)
  })

  it('shares one in-flight load across concurrent readers of the same directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-cache-fly-'))
    await writeDay(dir, 'usage-2026-01-14.jsonl', [record(new Date(2026, 0, 14, 12).getTime(), 'deepseek-chat')])
    const [left, right] = await Promise.all([readCachedRecords(dir, today), readCachedRecords(dir, today)])
    expect(left).toEqual(right)
    expect(left).toHaveLength(1)
  })
})

describe('web search rows', () => {
  const at = new Date(2026, 0, 15, 12).getTime()
  const webRow = (overrides: {
    requestId?: string
    time?: number
    model?: string
    tool?: 'web_search' | 'web_fetch'
    usage?: { inputTokens: number; outputTokens: number }
    rounds?: number
    failed?: boolean
  } = {}): UsageRecord => ({
    requestId: overrides.requestId ?? 'web:s1:1',
    time: overrides.time ?? at,
    sessionId: 's1',
    model: overrides.model ?? 'deepseek-v4-flash',
    kind: 'web',
    ...(overrides.usage !== undefined ? { usage: overrides.usage } : {}),
    web: {
      tool: overrides.tool ?? 'web_search',
      callId: 'c1',
      ...(overrides.rounds !== undefined ? { rounds: overrides.rounds } : {}),
      ...(overrides.failed === true ? { failed: true as const } : {}),
    },
  })

  it('folds a metered search into the request dimensions by round and keeps it out of recent', () => {
    const summary = summarizeRecords([webRow({ usage: { inputTokens: 100, outputTokens: 20 }, rounds: 2 })])

    expect(summary.total.requests).toBe(2)
    expect(summary.total.inputTokens).toBe(100)
    expect(summary.total.outputTokens).toBe(20)
    expect(summary.byModel[0]!.totals.requests).toBe(2)
    expect(summary.byDay[0]!.totals.requests).toBe(2)
    expect(summary.bySession[0]!.totals.requests).toBe(2)
    expect(summary.webRows).toEqual([{ day: '2026-01-15', model: 'deepseek-v4-flash', tool: 'web_search', calls: 1, failures: 0 }])
    expect(summary.recent).toHaveLength(0)
  })

  it('counts a metered search without observed rounds as one request', () => {
    const summary = summarizeRecords([webRow({ usage: { inputTokens: 10, outputTokens: 2 } })])
    expect(summary.total.requests).toBe(1)
  })

  it('keeps an unmetered search out of every request dimension, even with observed rounds', () => {
    const summary = summarizeRecords([
      webRow({ requestId: 'web:s1:1', rounds: 2 }),
      webRow({ requestId: 'web:s1:2', model: '', tool: 'web_fetch' }),
    ])

    expect(summary.total.requests).toBe(0)
    expect(summary.byDay).toHaveLength(0)
    expect(summary.byModel).toHaveLength(0)
    expect(summary.bySession).toHaveLength(0)
    expect(summary.rateRows).toHaveLength(0)
    expect(summary.webRows.reduce((sum, row) => sum + row.calls, 0)).toBe(2)
  })

  it('folds same-cell calls and counts failures', () => {
    const summary = summarizeRecords([
      webRow({ requestId: 'web:s1:1', usage: { inputTokens: 10, outputTokens: 2 }, rounds: 1 }),
      webRow({ requestId: 'web:s1:2', failed: true }),
    ])

    expect(summary.webRows).toEqual([{ day: '2026-01-15', model: 'deepseek-v4-flash', tool: 'web_search', calls: 2, failures: 1 }])
    expect(summary.total.requests).toBe(1)
  })

  it('merges web cells across summaries', () => {
    const left = summarizeRecords([webRow({ requestId: 'web:s1:1' })])
    const right = summarizeRecords([
      webRow({ requestId: 'web:s1:2', failed: true }),
      webRow({ requestId: 'web:s1:3', tool: 'web_fetch', model: '' }),
    ])
    expect(mergeSummaries(left, right).webRows).toEqual([
      { day: '2026-01-15', model: '', tool: 'web_fetch', calls: 1, failures: 0 },
      { day: '2026-01-15', model: 'deepseek-v4-flash', tool: 'web_search', calls: 2, failures: 1 },
    ])
  })

  it('exposes per-tool invocation counters in fixed order and prices metered tokens with the totals', () => {
    const pricing: PricingTable = {
      'deepseek-v4-flash': {
        base: { inputPerMillion: 2, outputPerMillion: 8 },
        contextTiers: [], dailySlots: [], timeRules: [],
      },
    }
    const summary = summarizeRecords([
      webRow({ requestId: 'web:s1:1', usage: { inputTokens: 100, outputTokens: 20 }, rounds: 1 }),
      webRow({ requestId: 'web:s1:2', failed: true }),
      webRow({ requestId: 'web:s1:3', tool: 'web_fetch', model: '' }),
    ])
    const costed = attachCosts({ dataDir: '/x', ...summary }, pricing)

    expect(costed.web).toEqual({
      calls: 3,
      failures: 1,
      byTool: [
        { tool: 'web_search', calls: 2, failures: 1 },
        { tool: 'web_fetch', calls: 1, failures: 0 },
      ],
    })
    expect(costed.totalCost).toBeCloseTo(100 / 1_000_000 * 2 + 20 / 1_000_000 * 8, 12)
  })

  it('round-trips the web rows through a range filter', () => {
    const summary = summarizeRecords([webRow()])
    const filtered = filterSummary({ dataDir: '/x', ...summary }, '2026-01-15', '2026-01-15')
    expect(filtered.webRows).toHaveLength(1)
    const outside = filterSummary({ dataDir: '/x', ...summary }, '2026-01-16', '2026-01-16')
    expect(outside.webRows).toHaveLength(0)
  })
})

describe('attachCosts peakBreakdown', () => {
  const peakModelPricing: PricingTable = {
    'deepseek-v4-flash': {
      base: { inputPerMillion: 1, outputPerMillion: 4, cacheReadPerMillion: 0.02 },
      contextTiers: [],
      dailySlots: [{
        label: '工作日高峰时段',
        windows: [{ startMinute: 540, endMinute: 720 }],
        daysOfWeek: [1, 2, 3, 4, 5],
        rates: { inputPerMillion: 2, outputPerMillion: 8, cacheReadPerMillion: 0.04 },
      }],
      timeRules: [],
    },
    'flat-model': {
      base: { inputPerMillion: 10, outputPerMillion: 20 },
      contextTiers: [],
      dailySlots: [],
      timeRules: [],
    },
  }

  it('omits peakBreakdown when no rate row hit a peak slot', () => {
    const summary = summarizeRecords([
      record(Date.UTC(2026, 0, 15, 12), 'deepseek-v4-flash', { input: 1_000_000, output: 0 }),
    ], () => ({ ruleStart: 0, ruleEnd: 0, tier: 0, slot: -1 }))
    const costed = attachCosts({ dataDir: '/x', ...summary }, peakModelPricing)
    expect(costed.peakBreakdown).toBeUndefined()
  })

  it('splits peak vs off-peak cost and computes off-peak savings against slot -1', () => {
    const peakTime = Date.UTC(2026, 0, 15, 2)
    const offTime = Date.UTC(2026, 0, 15, 12)
    const summary = summarizeRecords([
      record(peakTime, 'deepseek-v4-flash', { input: 1_000_000, output: 500_000 }),
      record(offTime, 'deepseek-v4-flash', { input: 1_000_000, output: 0 }),
      record(offTime + 1000, 'flat-model', { input: 1_000_000, output: 0 }),
    ], row => ({
      ruleStart: 0,
      ruleEnd: 0,
      tier: 0,
      slot: row.time === peakTime ? 0 : -1,
    }))
    const costed = attachCosts({ dataDir: '/x', ...summary }, peakModelPricing)
    // Peak row: 1M*2 + 0.5M*8 = ¥6; if billed at off-peak (slot -1): 1M*1 + 0.5M*4 = ¥3 → saving ¥3.
    // Off-peak + flat rows: ¥1 + ¥10 = ¥11; total = ¥17.
    expect(costed.totalCost).toBeCloseTo(17, 12)
    expect(costed.peakBreakdown).toEqual({
      peakCost: 6,
      offPeakCost: 11,
      peakRequests: 1,
      peakTokens: 1_500_000,
      offPeakSaving: 3,
    })
    // Daily row attaches peakCost matching the day's peak rate rows.
    const peakDayRow = costed.byDay.find(d => (d.peakCost ?? 0) > 0)
    expect(peakDayRow?.peakCost).toBeCloseTo(6, 12)
    // Hourly row at Beijing 10:00 (02:00 UTC) resolves peak slot; Beijing 20:00 (12:00 UTC) stays off-peak.
    const peakHourRows = costed.byHour.filter(h => (h.peakCost ?? 0) > 0)
    expect(peakHourRows).toHaveLength(1)
    expect(peakHourRows[0]!.model).toBe('deepseek-v4-flash')
    expect(peakHourRows[0]!.peakCost).toBeCloseTo(6, 12)
    expect(costed.byHour.filter(h => h.model === 'flat-model').every(h => h.peakCost === undefined)).toBe(true)
  })

  it('clamps offPeakSaving at 0 for discount slots and omits breakdown when costState is not ready', () => {
    const discountPricing: PricingTable = {
      'promo-model': {
        base: { inputPerMillion: 4, outputPerMillion: 8 },
        contextTiers: [],
        dailySlots: [{
          windows: [{ startMinute: 0, endMinute: 60 }],
          rates: { inputPerMillion: 2, outputPerMillion: 4 },
        }],
        timeRules: [],
      },
    }
    const summary = summarizeRecords([
      record(Date.UTC(2026, 0, 15, 2), 'promo-model', { input: 1_000_000, output: 0 }),
    ], () => ({ ruleStart: 0, ruleEnd: 0, tier: 0, slot: 0 }))
    const costed = attachCosts({ dataDir: '/x', ...summary }, discountPricing)
    expect(costed.peakBreakdown?.offPeakSaving).toBe(0)

    const unavailable = attachCosts({ dataDir: '/x', ...summary, costState: 'pricing-unavailable' }, discountPricing)
    expect(unavailable.peakBreakdown).toBeUndefined()
    expect(unavailable.cacheSavedCost).toBeUndefined()
    expect(unavailable.bucketCosts).toBeUndefined()
    expect(unavailable.byDay[0]!.inputCost).toBeUndefined()
    expect(unavailable.byHour[0]!.inputCost).toBeUndefined()
  })
})

describe('attachCosts cacheSavedCost', () => {
  it('computes cache savings per rate row with multiplier, skips excluded providers and non-discount cache rates, and omits when costState is not ready', () => {
    const pricing: PricingTable = {
      'm-discount': {
        base: { inputPerMillion: 4, outputPerMillion: 8, cacheReadPerMillion: 1 },
        contextTiers: [],
        dailySlots: [],
        timeRules: [],
      },
      'm-flat-cache': {
        base: { inputPerMillion: 4, outputPerMillion: 8, cacheReadPerMillion: 4 },
        contextTiers: [],
        dailySlots: [],
        timeRules: [],
      },
      'm-no-cache-rate': {
        base: { inputPerMillion: 4, outputPerMillion: 8 },
        contextTiers: [],
        dailySlots: [],
        timeRules: [],
      },
    }
    const baseTime = Date.UTC(2026, 0, 15, 2)
    const raw = summarizeRecords([
      { ...record(baseTime, 'm-discount', { input: 100_000, cacheRead: 2_000_000 }), provider: 'p-main' },
      { ...record(baseTime + 1000, 'm-discount', { input: 100_000, cacheRead: 1_000_000 }), provider: 'p-half' },
      { ...record(baseTime + 2000, 'm-discount', { input: 100_000, cacheRead: 5_000_000 }), provider: 'p-excl' },
      { ...record(baseTime + 3000, 'm-flat-cache', { input: 100_000, cacheRead: 1_000_000 }), provider: 'p-main' },
      { ...record(baseTime + 4000, 'm-no-cache-rate', { input: 100_000, cacheRead: 1_000_000 }), provider: 'p-main' },
    ])
    const costed = attachCosts(
      { dataDir: '/x', ...raw },
      pricing,
      new Map(),
      undefined,
      new Set(['p-excl']),
      new Map([['p-half', 0.5]]),
    )
    // p-main: 2M * (4 - 1) / 1M * 1 = 6; p-half: 1M * (4 - 1) / 1M * 0.5 = 1.5; p-excl excluded; flat/no-cache-rate = 0
    expect(costed.cacheSavedCost).toBeCloseTo(7.5, 10)
    expect(costed.byDay[0]!.cacheSavedCost).toBeCloseTo(7.5, 10)
    expect(costed.byModel.find(r => r.model === 'm-discount')?.cacheSavedCost).toBeCloseTo(7.5, 10)
    expect(costed.byModel.find(r => r.model === 'm-flat-cache')?.cacheSavedCost).toBeUndefined()
    expect(costed.byModel.find(r => r.model === 'm-no-cache-rate')?.cacheSavedCost).toBeUndefined()
    expect(costed.byProvider.find(r => r.provider === 'p-main')?.cacheSavedCost).toBeCloseTo(6, 10)
    expect(costed.byProvider.find(r => r.provider === 'p-half')?.cacheSavedCost).toBeCloseTo(1.5, 10)
    expect(costed.byProvider.find(r => r.provider === 'p-excl')?.cacheSavedCost).toBeUndefined()

    const unready = attachCosts(
      { dataDir: '/x', ...raw, costState: 'history-incomplete' },
      pricing,
      new Map(),
      undefined,
      new Set(['p-excl']),
      new Map([['p-half', 0.5]]),
    )
    expect(unready.cacheSavedCost).toBeUndefined()
    expect(unready.byDay[0]!.cacheSavedCost).toBeUndefined()
    expect(unready.byModel.every(r => r.cacheSavedCost === undefined)).toBe(true)
    expect(unready.byProvider.every(r => r.cacheSavedCost === undefined)).toBe(true)
  })
})

describe('four-bucket cost split across attachCosts and requestSeriesSplitOf', () => {
  it('treats missing or empty hourly rates as incomplete when hourly usage exists', () => {
    const pricing: PricingTable = {
      m: { base: { inputPerMillion: 10, outputPerMillion: 10 }, contextTiers: [], dailySlots: [], timeRules: [] },
    }
    const { hourRateRows: _rates, ...usage } = summarizeRecords([record(new Date(2026, 0, 15, 10).getTime(), 'm', { input: 20_000 })])
    for (const summary of [usage, { ...usage, hourRateRows: [] }]) {
      const costed = attachCosts({ ...summary, dataDir: '/x', costState: 'ready' }, pricing)
      expect(costed.costState).toBe('history-incomplete')
      expect(costed.byHour).toEqual(usage.byHour)
      expect(hourSeries(costed.byHour)[0]).not.toHaveProperty('cost')
    }
  })

  it('folds half-hour slots and time-rule changes into the legacy hourly chart fields', () => {
    const start = new Date(Date.UTC(2026, 0, 15, 2))
    start.setMinutes(0, 0, 0)
    const timeAt = (minute: number): number => start.getTime() + minute * 60_000
    const peakStart = localMinuteOfDay(timeAt(30) / 1000)
    const pricesAt = (factor: number) => ({
      inputPerMillion: 10 * factor, outputPerMillion: 20 * factor,
      cacheReadPerMillion: 30 * factor, cacheWritePerMillion: 40 * factor,
    })
    const rules = {
      base: pricesAt(1),
      contextTiers: [],
      dailySlots: [{ windows: [{ startMinute: peakStart, endMinute: peakStart + 20 }], rates: pricesAt(2) }],
      timeRules: [{ startTime: timeAt(50) / 1000, endTime: timeAt(59) / 1000, rates: pricesAt(3) }],
    }
    const tokens = { input: 100_000, output: 100_000, cacheRead: 100_000, cacheWrite: 100_000 }
    const records = [
      record(timeAt(5), 'm', tokens, undefined, 'api'),
      record(timeAt(35), 'm', tokens, undefined, 'api'),
      record(timeAt(36), 'm', tokens, undefined, 'subscription'),
      record(timeAt(55), 'm', tokens, undefined, 'api'),
    ]
    const raw = summarizeRecords(records, row => resolveRate(rules, row.time, 300_000).key)
    const costed = attachCosts({ dataDir: '/x', ...raw }, { m: rules }, new Map(), undefined, new Set(['subscription']))
    const buckets = { inputCost: 6, outputCost: 12, cacheReadCost: 18, cacheWriteCost: 24 }
    expect(costed.totalCost).toBe(60)
    expect(costed.excludedCost).toBe(20)
    expect(costed.bucketCosts).toEqual(buckets)
    expect(costed.byDay).toEqual([expect.objectContaining({ cost: 60, peakCost: 20, ...buckets })])
    expect(costed.peakBreakdown).toMatchObject({ peakCost: 20, offPeakCost: 40, peakRequests: 1 })
    expect(costed.byHour).toEqual([
      { ...raw.byHour[0], cost: 60, peakCost: 20, ...buckets },
      { ...raw.byHour[1], cost: 0, inputCost: 0, outputCost: 0, cacheReadCost: 0, cacheWriteCost: 0 },
    ])
    expect(hourSeries(costed.byHour)).toEqual([
      expect.objectContaining({ cost: 60, peakCost: 20, ...buckets, requests: 4, tokens: 1_600_000 }),
    ])
    expect(costed).not.toHaveProperty('hourRateRows')
  })

  it('accumulates bucketCosts, byDay, and byHour four-bucket costs and zeroes unpriced models', () => {
    const pricing: PricingTable = {
      'deepseek-chat': {
        base: { inputPerMillion: 2, outputPerMillion: 8, cacheReadPerMillion: 0.5, cacheWritePerMillion: 1 },
        contextTiers: [],
        dailySlots: [],
        timeRules: [],
      },
    }
    const t1 = new Date(2026, 0, 15, 10, 0).getTime()
    const t2 = new Date(2026, 0, 16, 11, 0).getTime()
    const records: UsageRecord[] = [
      record(t1, 'deepseek-chat', { input: 500_000, output: 250_000, cacheRead: 1_000_000, cacheWrite: 100_000 }),
      record(t2, 'unpriced-model', { input: 1_000_000, output: 500_000, cacheRead: 0, cacheWrite: 0 }),
    ]
    const costed = attachCosts({ dataDir: '/x', ...summarizeRecords(records) }, pricing)
    expect(costed.bucketCosts).toEqual({
      inputCost: 1,
      outputCost: 2,
      cacheReadCost: 0.5,
      cacheWriteCost: 0.1,
    })
    expect(
      costed.bucketCosts!.inputCost
      + costed.bucketCosts!.outputCost
      + costed.bucketCosts!.cacheReadCost
      + costed.bucketCosts!.cacheWriteCost,
    ).toBeCloseTo(costed.totalCost, 12)

    expect(costed.byDay[0]).toMatchObject({
      day: '2026-01-15',
      cost: 3.6,
      inputCost: 1,
      outputCost: 2,
      cacheReadCost: 0.5,
      cacheWriteCost: 0.1,
    })
    expect(costed.byDay[1]).toMatchObject({
      day: '2026-01-16',
      cost: 0,
      inputCost: 0,
      outputCost: 0,
      cacheReadCost: 0,
      cacheWriteCost: 0,
    })
    expect(costed.byHour[0]).toMatchObject({
      model: 'deepseek-chat',
      cost: 3.6,
      inputCost: 1,
      outputCost: 2,
      cacheReadCost: 0.5,
      cacheWriteCost: 0.1,
    })
    expect(costed.byHour[1]).toMatchObject({
      model: 'unpriced-model',
      cost: 0,
      inputCost: 0,
      outputCost: 0,
      cacheReadCost: 0,
      cacheWriteCost: 0,
    })

    const incomplete = attachCosts({ dataDir: '/x', ...summarizeRecords(records), costState: 'history-incomplete' }, pricing)
    expect(incomplete.bucketCosts).toBeUndefined()
    expect(incomplete.byDay[0]!.inputCost).toBeUndefined()
    expect(incomplete.byHour[0]!.inputCost).toBeUndefined()
  })

  it('writes four-bucket costs onto RequestPoint in requestSeriesSplitOf (all and main) when pricing is ready', () => {
    const feed = coerceCloudPricing({
      version: 1,
      updatedAt: 1,
      currency: 'RMB',
      models: [{
        modelId: 'deepseek-chat',
        inputCostPerMillion: 2,
        outputCostPerMillion: 8,
        cacheReadCostPerMillion: 0.5,
        cacheCreationCostPerMillion: 1,
      }],
    })
    const ctx = pricingContextOf(feed)
    const t0 = new Date(2026, 0, 15, 10, 0).getTime()
    const tAux = new Date(2026, 0, 15, 10, 1).getTime()
    const tUnpriced = new Date(2026, 0, 15, 10, 2).getTime()
    const records: UsageRecord[] = [
      record(t0, 'deepseek-chat', { input: 500_000, output: 250_000, cacheRead: 1_000_000, cacheWrite: 100_000 }),
      {
        requestId: 'aux-1',
        time: tAux,
        sessionId: 's1',
        model: 'deepseek-chat',
        kind: 'aux',
        auxKind: 'session-title',
        usage: { inputTokens: 100_000, outputTokens: 50_000 },
      },
      record(tUnpriced, 'unpriced-model', { input: 100_000, output: 50_000 }),
    ]

    const split = requestSeriesSplitOf(records, undefined, undefined, undefined, ctx.canonical, ctx)
    expect(split.all).toHaveLength(3)
    expect(split.main).toHaveLength(2)
    expect(split.all[0]).toMatchObject({
      cost: 3.6,
      inputCost: 1,
      outputCost: 2,
      cacheReadCost: 0.5,
      cacheWriteCost: 0.1,
    })
    expect(split.main[0]).toMatchObject({
      cost: 3.6,
      inputCost: 1,
      outputCost: 2,
      cacheReadCost: 0.5,
      cacheWriteCost: 0.1,
    })
    expect(split.all[1]).toMatchObject({
      isAux: true,
      inputCost: 0.2,
      outputCost: 0.4,
      cacheReadCost: 0,
      cacheWriteCost: 0,
    })
    expect(split.all[1]!.cost).toBeCloseTo(0.6, 12)
    expect(split.all[2]).toMatchObject({
      cost: 0,
      inputCost: 0,
      outputCost: 0,
      cacheReadCost: 0,
      cacheWriteCost: 0,
    })
    expect(split.main[1]).toMatchObject({
      cost: 0,
      inputCost: 0,
      outputCost: 0,
      cacheReadCost: 0,
      cacheWriteCost: 0,
    })

    const unavailableCtx = pricingContextOf(null)
    const noPricing = requestSeriesSplitOf(records, undefined, undefined, undefined, undefined, unavailableCtx)
    expect(noPricing.all[0]!.inputCost).toBeUndefined()
    expect(noPricing.main[0]!.inputCost).toBeUndefined()
  })
})

describe('provider-keyed byHour, rollup upgrade, and excludedCostProviders', () => {
  it('splits, merges, and filters byHour rows by provider route key', () => {
    const t = new Date(2026, 0, 15, 10, 0).getTime()
    const t2 = new Date(2026, 0, 16, 10, 0).getTime()
    const records: UsageRecord[] = [
      record(t, 'deepseek-chat', { input: 100 }, undefined, 'zai-coding-cn'),
      record(t + 1_000, 'deepseek-chat', { input: 200 }, undefined, 'deepseek-official'),
      record(t + 2_000, 'deepseek-chat', { input: 300 }),
      record(t2, 'deepseek-chat', { input: 400 }, undefined, 'zai-coding-cn'),
    ]
    const merged = mergeSummaries(
      summarizeRecords(records.slice(0, 2)),
      summarizeRecords(records.slice(2)),
    )
    expect(merged).toEqual(summarizeRecords(records))
    expect(merged.byHour.map(row => [row.hour, row.provider, row.totals.inputTokens])).toEqual([
      ['2026-01-15T10', undefined, 300],
      ['2026-01-15T10', 'deepseek-official', 200],
      ['2026-01-15T10', 'zai-coding-cn', 100],
      ['2026-01-16T10', 'zai-coding-cn', 400],
    ])
    const filtered = filterSummary({ dataDir: '/x', ...merged }, '2026-01-15', '2026-01-15')
    expect(filtered.byHour.map(row => row.provider)).toEqual([undefined, 'deepseek-official', 'zai-coding-cn'])
  })

  it('rebuilds a format-4 rollup so hourly rate cells and auxRows backfill provider route keys', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-provider-upgrade-'))
    const frozenAt = new Date(2026, 0, 15, 10).getTime()
    const today = (): Date => new Date(2026, 0, 16, 12)
    const frozenRecords: UsageRecord[] = [
      record(frozenAt, 'deepseek-chat', { input: 100 }, undefined, 'zai-coding-cn'),
      record(frozenAt + 1_000, 'deepseek-chat', { input: 200 }, undefined, 'deepseek-official'),
      {
        requestId: 'aux:auto-review:1',
        time: frozenAt + 2_000,
        sessionId: '',
        model: 'deepseek-chat',
        kind: 'aux',
        auxKind: 'auto-review',
        provider: 'zai-coding-cn',
        usage: { inputTokens: 50, outputTokens: 10 },
      },
    ]
    await writeFile(join(dir, 'usage-2026-01-15.jsonl'), frozenRecords.map(r => JSON.stringify(r)).join('\n') + '\n')
    await writeFile(join(dir, 'usage-2026-01-16.jsonl'), JSON.stringify(record(new Date(2026, 0, 16, 12).getTime(), 'deepseek-chat')) + '\n')
    const { hourRateRows: _rates, ...legacy } = summarizeRecords(frozenRecords)
    // Strip provider from byHour & auxRows to simulate format-4 rollup.
    const v4 = {
      upto: '2026-01-15',
      ...legacy,
      byHour: legacy.byHour.map(({ provider: _p, ...rest }) => rest),
      auxRows: legacy.auxRows.map(({ provider: _p, ...rest }) => rest),
      aggregateFormat: 4,
      sourceFiles: ['usage-2026-01-15.jsonl'],
    }
    await writeFile(join(dir, 'rollup.json'), JSON.stringify(v4))

    const summary = await buildSummary(dir, today)
    expect(summary.byHour.filter(r => r.hour === '2026-01-15T10').map(r => r.provider)).toEqual([
      'deepseek-official',
      'zai-coding-cn',
    ])
    expect(summary.auxRows.map(r => r.provider)).toEqual(['zai-coding-cn'])
    const stored = await readRollup(dir)
    expect(stored?.aggregateFormat).toBe(ROLLUP_AGGREGATE_FORMAT)
    expect(stored?.hourRateRows?.map(r => r.provider)).toEqual(['deepseek-official', 'zai-coding-cn'])
    expect(stored?.auxRows.map(r => r.provider)).toEqual(['zai-coding-cn'])
  })

  it('zeroes all billed dimensions for excluded providers, keeps tokens/reference cost, and excludes peakBreakdown/unpricedModels cleanly', () => {
    const peakTime = Date.UTC(2026, 0, 15, 2) // 10:00 Beijing (weekday peak)
    const offTime = Date.UTC(2026, 0, 15, 12) // 20:00 Beijing (off-peak)
    const pricing: PricingTable = {
      'glm-5': {
        base: { inputPerMillion: 1, outputPerMillion: 2, cacheReadPerMillion: 0.5 },
        contextTiers: [],
        dailySlots: [{
          label: 'peak',
          windows: [{ startMinute: 540, endMinute: 720 }],
          daysOfWeek: [1, 2, 3, 4, 5],
          rates: { inputPerMillion: 3, outputPerMillion: 6, cacheReadPerMillion: 1 },
        }],
        timeRules: [],
      },
      'deepseek-chat': {
        base: { inputPerMillion: 2, outputPerMillion: 4 },
        contextTiers: [],
        dailySlots: [],
        timeRules: [],
      },
    }
    const records: UsageRecord[] = [
      // Excluded provider hits peak slot on glm-5: catalog ref = 1M*3 = ¥3.
      { ...record(peakTime, 'glm-5', { input: 1_000_000, output: 0 }, undefined, 'zai-coding-cn'), sessionId: 's-excluded' },
      // Unattributed ('') on glm-5 off-peak: MUST NOT be excluded, billed = 1M*1 = ¥1.
      { ...record(offTime, 'glm-5', { input: 1_000_000, output: 0 }), sessionId: 's-unattributed' },
      // Billed named provider on deepseek-chat: 1M*2 = ¥2.
      { ...record(offTime + 1_000, 'deepseek-chat', { input: 1_000_000, output: 0 }, undefined, 'deepseek-official'), sessionId: 's-billed' },
      // Excluded provider aux call on deepseek-chat: catalog ref = 0.5M*2 = ¥1, excluded from aux.cost.
      {
        requestId: 'aux:auto-review:1',
        time: offTime + 2_000,
        sessionId: '',
        model: 'deepseek-chat',
        kind: 'aux',
        auxKind: 'auto-review',
        provider: 'zai-coding-cn',
        usage: { inputTokens: 500_000, outputTokens: 0 },
      },
      // Unpriced model appearing ONLY under excluded provider: must NOT enter unpricedModels.
      { ...record(offTime + 3_000, 'sub-only-unpriced', { input: 100 }, undefined, 'zai-coding-cn'), sessionId: 's-excluded' },
      // Unpriced model appearing under both excluded and billed providers: MUST enter unpricedModels.
      { ...record(offTime + 4_000, 'mixed-unpriced', { input: 100 }, undefined, 'zai-coding-cn'), sessionId: 's-excluded' },
      { ...record(offTime + 5_000, 'mixed-unpriced', { input: 100 }, undefined, 'deepseek-official'), sessionId: 's-billed' },
    ]
    const raw = {
      dataDir: '/x',
      ...summarizeRecords(records, rec => {
        if (rec.model === 'glm-5' && rec.time === peakTime) return { ruleStart: 0, ruleEnd: 0, tier: 0, slot: 0 }
        return { ruleStart: 0, ruleEnd: 0, tier: 0, slot: -1 }
      }),
    }

    // Empty exclusion produces no exclusion fields at all.
    const baseline = attachCosts(raw, pricing, new Map(), undefined, new Set())
    expect('excludedCost' in baseline).toBe(false)
    expect('excludedProviderCount' in baseline).toBe(false)
    expect(baseline.totalCost).toBeCloseTo(7, 12) // 3 + 1 + 2 + 1
    expect(baseline.peakBreakdown).toBeDefined()

    // Exclude zai-coding-cn AND unused 'kimi-coding' (and empty string '' which must be ignored).
    const excludedSet = new Set(['zai-coding-cn', 'kimi-coding', ''])
    const costed = attachCosts(raw, pricing, new Map(), undefined, excludedSet)

    expect(costed.totalCost).toBeCloseTo(3, 12) // ¥1 (glm-5 '') + ¥2 (deepseek-official)
    expect(costed.excludedCost).toBeCloseTo(4, 12) // ¥3 (glm-5 peak) + ¥1 (aux deepseek-chat)
    expect(costed.excludedProviderCount).toBe(1) // only zai-coding-cn appeared in window
    expect(costed.bucketCosts).toEqual({
      inputCost: 3,
      outputCost: 0,
      cacheReadCost: 0,
      cacheWriteCost: 0,
    })
    // Peak request was on excluded provider only -> peakBreakdown must be omitted.
    expect(costed.peakBreakdown).toBeUndefined()
    expect(costed.byDay[0]!.cost).toBeCloseTo(3, 12)
    expect(costed.byDay[0]!.peakCost).toBeUndefined()

    // byHour zeroes excluded provider's hour row & omits peakCost, preserves tokens.
    const excludedHourRow = costed.byHour.find(h => h.model === 'glm-5' && h.provider === 'zai-coding-cn')!
    expect(excludedHourRow.totals.inputTokens).toBe(1_000_000)
    expect(excludedHourRow.cost).toBe(0)
    expect(excludedHourRow.inputCost).toBe(0)
    expect(excludedHourRow.peakCost).toBeUndefined()

    // bySession zeroes excluded provider cells.
    expect(costed.bySession.filter(c => c.sessionId === 's-excluded').every(c => c.cost === 0)).toBe(true)
    expect(costed.bySession.find(c => c.sessionId === 's-unattributed')!.cost).toBeCloseTo(1, 12)

    // aux preserves tokens but zeroes cost for excluded provider.
    expect(costed.aux.total.inputTokens).toBe(500_000)
    expect(costed.aux.cost).toBe(0)

    // byProvider: excluded keeps reference excludedCost & costExcluded: true; '' is never excluded.
    const byProv = Object.fromEntries(costed.byProvider.map(r => [r.provider, r]))
    expect(byProv['zai-coding-cn']).toMatchObject({ cost: 0, costExcluded: true, excludedCost: 4 })
    expect(byProv['']).toMatchObject({ cost: 1 })
    expect(byProv['']!.costExcluded).toBeUndefined()
    expect(byProv['deepseek-official']).toMatchObject({ cost: 2 })

    // byModel: mixed glm-5, mixed deepseek-chat, pure excluded sub-only-unpriced (no excludedCost since unpriced).
    const byMod = Object.fromEntries(costed.byModel.map(r => [r.model, r]))
    expect(byMod['glm-5']).toMatchObject({ cost: 1, excludedCost: 3 })
    expect(byMod['glm-5']!.allCostExcluded).toBeUndefined()
    expect(byMod['deepseek-chat']).toMatchObject({ cost: 2, excludedCost: 1 })
    expect(byMod['sub-only-unpriced']).toMatchObject({ cost: 0, allCostExcluded: true })
    expect(byMod['sub-only-unpriced']!.excludedCost).toBeUndefined()
    expect(costed.unpricedModels).toEqual(['mixed-unpriced'])

    // When pricing is unavailable, omit excludedCost but keep excludedProviderCount & costExcluded.
    const unready = attachCosts({ ...raw, costState: 'pricing-unavailable' }, pricing, new Map(), undefined, excludedSet)
    expect('excludedCost' in unready).toBe(false)
    expect(unready.excludedProviderCount).toBe(1)
    expect(unready.byProvider.find(p => p.provider === 'zai-coding-cn')?.costExcluded).toBe(true)
    expect(unready.byProvider.find(p => p.provider === 'zai-coding-cn')?.excludedCost).toBeUndefined()
  })

  it('zeroes cost, buckets, and peak flags for excluded providers in requestSeriesSplitOf while conserving mainCost = totalCost - auxCost', () => {
    const feed = coerceCloudPricing({
      version: 1,
      updatedAt: 1,
      currency: 'RMB',
      models: [{
        modelId: 'glm-5',
        inputCostPerMillion: 1,
        outputCostPerMillion: 2,
        dailySlots: [{
          label: 'peak',
          windows: [{ startMinute: 540, endMinute: 720 }],
          daysOfWeek: [1, 2, 3, 4, 5],
          inputCostPerMillion: 3,
          outputCostPerMillion: 6,
        }],
      }],
    })
    const ctx = pricingContextOf(feed)
    const peakTime = Date.UTC(2026, 0, 15, 2) // weekday peak UTC+8 10:00
    const records: UsageRecord[] = [
      // Excluded main request during peak: must zero cost & clear peak/peakCost.
      record(peakTime, 'glm-5', { input: 1_000_000, output: 0 }, undefined, 'zai-coding-cn'),
      // Billed main request during peak: cost ¥3, peak: true.
      record(peakTime + 1_000, 'glm-5', { input: 1_000_000, output: 0 }, undefined, 'deepseek-official'),
      // Excluded aux request: cost 0.
      {
        requestId: 'aux-excluded',
        time: peakTime + 2_000,
        sessionId: 's1',
        model: 'glm-5',
        kind: 'aux',
        auxKind: 'session-title',
        provider: 'zai-coding-cn',
        usage: { inputTokens: 1_000_000, outputTokens: 0 },
      },
      // Billed aux request: cost ¥3.
      {
        requestId: 'aux-billed',
        time: peakTime + 3_000,
        sessionId: 's1',
        model: 'glm-5',
        kind: 'aux',
        auxKind: 'auto-review',
        provider: 'deepseek-official',
        usage: { inputTokens: 1_000_000, outputTokens: 0 },
      },
    ]

    const split = requestSeriesSplitOf(records, undefined, undefined, undefined, ctx.canonical, ctx, new Set(['zai-coding-cn']))
    expect(split.all).toHaveLength(4)
    expect(split.all[0]).toMatchObject({ cost: 0, inputCost: 0, outputCost: 0, cacheReadCost: 0, cacheWriteCost: 0 })
    expect(split.all[0]!.peak).toBeUndefined()
    expect(split.all[0]!.peakCost).toBeUndefined()

    expect(split.all[1]).toMatchObject({ cost: 3, peak: true, peakCost: 3 })
    expect(split.all[2]).toMatchObject({ isAux: true, cost: 0 })
    expect(split.all[3]).toMatchObject({ isAux: true, cost: 3 })

    expect(split.auxSummary).toEqual({ count: 2, tokens: 2_000_000, cost: 3 })
    const allTotalCost = split.all.reduce((sum, p) => sum + (p.cost ?? 0), 0)
    const mainTotalCost = split.main.reduce((sum, p) => sum + (p.cost ?? 0), 0)
    expect(mainTotalCost).toBeCloseTo(allTotalCost - split.auxSummary!.cost!, 12)
  })

  it('passes excludedCostProviders through loadCostedStats', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-query-excl-'))
    const day = '2026-01-15'
    const at = new Date(2026, 0, 15, 10).getTime()
    await writeFile(join(dir, `usage-${day}.jsonl`), [
      JSON.stringify(record(at, 'deepseek-chat', { input: 1_000_000 }, undefined, 'zai-coding-cn')),
      JSON.stringify(record(at + 1_000, 'deepseek-chat', { input: 1_000_000 }, undefined, 'deepseek-official')),
    ].join('\n') + '\n')
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      currency: 'RMB',
      usdExchangeRate: 7,
      models: [{ modelId: 'deepseek-chat', inputCostPerMillion: 2, outputCostPerMillion: 4 }],
    }))
    const loaded = await loadCostedStats({
      dataDir: dir,
      isCurrentDir: () => true,
      metaStoreOf: d => new SessionMetaStore(d),
      excludedCostProviders: new Set(['zai-coding-cn']),
    })
    expect(loaded.summary.totalCost).toBeCloseTo(2, 12)
    expect(loaded.summary.excludedCost).toBeCloseTo(2, 12)
    expect(loaded.summary.excludedProviderCount).toBe(1)
  })
})
