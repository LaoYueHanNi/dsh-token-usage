import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildCacheExpiryThresholdMap,
  cacheIdleVerdict,
  createSurvivalCurvePredictor,
  evaluatePreSendCacheStatus,
  extractCacheTransitionSamples,
  extractSessionCacheAnchor,
  fitCacheSurvival,
  lookupRouteCacheExpiryMs,
  normalizeCacheModelFamily,
  summarizeCacheSurvivalOverview,
  SURVIVAL_CURVE_STRATEGY,
  type CacheHitPredictor,
  type CacheImageCompressionEvent,
  type CacheTransitionSample,
  type PreSendCacheSnapshot,
  type SessionCacheAnchor,
} from '../src/cache-survival.ts'
import { clearCacheSurvivalStore, readRecentCacheSamples } from '../src/cache-survival-store.ts'
import type { UsageRecord } from '../src/usage-record.ts'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

function makeRecord(overrides: Partial<UsageRecord> & { requestId: string; time: number }): UsageRecord {
  return {
    sessionId: 's1',
    provider: 'deepseek-official',
    model: 'deepseek-chat',
    usage: {
      inputTokens: 1_000,
      outputTokens: 200,
      cacheReadTokens: 0,
    },
    ...overrides,
  }
}

describe('normalizeCacheModelFamily', () => {
  it('strips trailing calendar snapshot suffixes while keeping gateway prefixes and version numbers intact', () => {
    expect(normalizeCacheModelFamily('remote-magpie/qwen-token-plan/deepseek-v4.1-flash-1017'))
      .toBe('remote-magpie/qwen-token-plan/deepseek-v4.1-flash')
    expect(normalizeCacheModelFamily('remote-magpie/qwen-token-plan/deepseek-v4.1-flash-1214'))
      .toBe('remote-magpie/qwen-token-plan/deepseek-v4.1-flash')
    expect(normalizeCacheModelFamily('claude-sonnet-4-20250514')).toBe('claude-sonnet-4')
    expect(normalizeCacheModelFamily('gpt-4o-2024-08-06')).toBe('gpt-4o')
    expect(normalizeCacheModelFamily('deepseek-chat-202505')).toBe('deepseek-chat')
    expect(normalizeCacheModelFamily('remote-magpie/minimax-cn/MiniMax-M4'))
      .toBe('remote-magpie/minimax-cn/MiniMax-M4')
    expect(normalizeCacheModelFamily('qwen3-235b')).toBe('qwen3-235b')
    expect(normalizeCacheModelFamily('deepseek-flash')).toBe('deepseek-flash')
  })
})

describe('extractCacheTransitionSamples', () => {
  it('computes retention relative to prevPrompt (input + cacheRead + cacheWrite) and idleMs from prev settledAt to curr startedAt', () => {
    const base = 1_700_000_000_000
    const records: UsageRecord[] = [
      makeRecord({
        requestId: 'r1',
        time: base,
        attemptTiming: { startedAt: base - 2_000, settledAt: base },
        usage: { inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 2_000, cacheWriteTokens: 1_000 }, // prevPrompt = 4000
      }),
      makeRecord({
        requestId: 'r2',
        time: base + 2 * MIN + 3_000,
        attemptTiming: { startedAt: base + 2 * MIN, settledAt: base + 2 * MIN + 3_000 },
        usage: { inputTokens: 1_200, outputTokens: 150, cacheReadTokens: 3_600 }, // retention = 3600 / 4000 = 0.9
      }),
    ]

    const samples = extractCacheTransitionSamples(records, { nowMs: base + 5 * MIN })
    expect(samples).toHaveLength(1)
    expect(samples[0]).toEqual({
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      at: base + 2 * MIN + 3_000,
      idleMs: 2 * MIN,
      prevPrompt: 4_000,
      retention: 0.9,
    })
  })

  it('keys samples by normalized model family across sessions while refusing to pair different raw snapshots mid-session', () => {
    const base = 1_700_000_000_000
    const records: UsageRecord[] = [
      // Session 1: snapshot -1017 consecutive pair -> emitted under normalized family
      makeRecord({
        requestId: 's1-r1',
        sessionId: 's1',
        provider: 'magpie',
        model: 'remote-magpie/qwen/deepseek-v4.1-flash-1017',
        time: base,
        usage: { inputTokens: 3_000, outputTokens: 100, cacheReadTokens: 2_000 },
      }),
      makeRecord({
        requestId: 's1-r2',
        sessionId: 's1',
        provider: 'magpie',
        model: 'remote-magpie/qwen/deepseek-v4.1-flash-1017',
        time: base + 10 * MIN,
        usage: { inputTokens: 5_200, outputTokens: 100, cacheReadTokens: 0 },
      }),
      // Mid-session switch from -1017 to -1214 must NOT emit a fake idle timeout sample
      makeRecord({
        requestId: 's1-r3',
        sessionId: 's1',
        provider: 'magpie',
        model: 'remote-magpie/qwen/deepseek-v4.1-flash-1214',
        time: base + 11 * MIN,
        usage: { inputTokens: 5_400, outputTokens: 100, cacheReadTokens: 0 },
      }),
      // Next -1214 consecutive pair -> emitted under the same normalized family
      makeRecord({
        requestId: 's1-r4',
        sessionId: 's1',
        provider: 'magpie',
        model: 'remote-magpie/qwen/deepseek-v4.1-flash-1214',
        time: base + 12 * MIN,
        usage: { inputTokens: 600, outputTokens: 100, cacheReadTokens: 5_000 },
      }),
    ]

    const samples = extractCacheTransitionSamples(records, { nowMs: base + 20 * MIN })
    expect(samples).toHaveLength(2)
    expect(samples[0]!.model).toBe('remote-magpie/qwen/deepseek-v4.1-flash')
    expect(samples[0]!.idleMs).toBe(10 * MIN)
    expect(samples[1]!.model).toBe('remote-magpie/qwen/deepseek-v4.1-flash')
    expect(samples[1]!.idleMs).toBe(1 * MIN)
  })

  it('treats omitted cacheReadTokens as 0 (clear miss) for cache-capable routes (llm-pi-ai compatibility)', () => {
    const base = 1_700_000_000_000
    const records: UsageRecord[] = [
      makeRecord({
        requestId: 'r1',
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        time: base,
        usage: { inputTokens: 500, outputTokens: 100, cacheWriteTokens: 3_000 }, // prevPrompt = 3500, hasCacheSignal
      }),
      makeRecord({
        requestId: 'r2',
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        time: base + 10 * MIN,
        // llm-pi-ai omits cacheReadTokens when provider reports 0
        usage: { inputTokens: 4_000, outputTokens: 100 },
      }),
    ]

    const samples = extractCacheTransitionSamples(records, { nowMs: base + 15 * MIN })
    expect(samples).toHaveLength(1)
    expect(samples[0]!.retention).toBe(0)
    expect(samples[0]!.idleMs).toBe(10 * MIN)
  })

  it('skips providers that never reported any cache capability when cacheReadTokens is undefined', () => {
    const base = 1_700_000_000_000
    const records: UsageRecord[] = [
      makeRecord({
        requestId: 'r1',
        provider: 'plain-gateway',
        model: 'plain-model',
        time: base,
        usage: { inputTokens: 3_000, outputTokens: 100 },
      }),
      makeRecord({
        requestId: 'r2',
        provider: 'plain-gateway',
        model: 'plain-model',
        time: base + 5 * MIN,
        usage: { inputTokens: 3_500, outputTokens: 100 },
      }),
    ]

    const samples = extractCacheTransitionSamples(records, { nowMs: base + 10 * MIN })
    expect(samples).toHaveLength(0)
  })

  it('ignores aux/web/failure records, breaks chain on compaction, skips compactionAttribution pairs, and skips prompt truncation', () => {
    const base = 1_700_000_000_000
    const records: UsageRecord[] = [
      makeRecord({
        requestId: 'r1',
        time: base,
        usage: { inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 1_000 }, // prompt = 2000
      }),
      // aux record between r1 and r2 should not break main chain
      makeRecord({
        requestId: 'aux-1',
        kind: 'aux',
        time: base + 30_000,
        usage: { inputTokens: 200, outputTokens: 50 },
      }),
      makeRecord({
        requestId: 'r2',
        time: base + 2 * MIN,
        usage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 1_800 }, // prompt = 2300, retention = 1800/2000 = 0.9
      }),
      // compaction record breaks chain before r3
      makeRecord({
        requestId: 'cmp-1',
        kind: 'compaction',
        time: base + 3 * MIN,
        usage: { inputTokens: 2_500, outputTokens: 300 },
      }),
      makeRecord({
        requestId: 'r3',
        time: base + 4 * MIN,
        usage: { inputTokens: 2_000, outputTokens: 100, cacheReadTokens: 0 }, // prompt = 2000 (no sample from cmp-1)
      }),
      // compactionAttribution skips r3 -> r4 pair, but r4 becomes new prev
      makeRecord({
        requestId: 'r4',
        time: base + 5 * MIN,
        compactionAttribution: [{ kind: 'prune', messages: 2, shadowTokens: 800 }],
        usage: { inputTokens: 2_400, outputTokens: 100, cacheReadTokens: 200 }, // prompt = 2600
      }),
      // truncation (>15% prompt drop: 1000 < 2600 * 0.85 = 2210) skips r4 -> r5
      makeRecord({
        requestId: 'r5',
        time: base + 6 * MIN,
        usage: { inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 0 }, // prompt = 1000
      }),
      // r5 -> r6 is clean again
      makeRecord({
        requestId: 'r6',
        time: base + 7 * MIN,
        usage: { inputTokens: 200, outputTokens: 100, cacheReadTokens: 900 }, // prompt = 1100, retention = 0.9
      }),
    ]

    const samples = extractCacheTransitionSamples(records, { nowMs: base + 10 * MIN })
    expect(samples.map(s => ({ at: s.at, idleMs: s.idleMs, retention: s.retention }))).toEqual([
      { at: base + 2 * MIN, idleMs: 2 * MIN, retention: 0.9 },
      { at: base + 7 * MIN, idleMs: 1 * MIN, retention: 0.9 },
    ])
  })
})

describe('createSurvivalCurvePredictor', () => {
  const predictor = createSurvivalCurvePredictor()
  const nowMs = 1_700_000_000_000

  function sample(idleMin: number, retention: number, ageDays = 0): CacheTransitionSample {
    return {
      provider: 'magpie',
      model: 'minimax-m4',
      at: nowMs - ageDays * DAY,
      idleMs: idleMin * MIN,
      prevPrompt: 10_000,
      retention,
    }
  }

  it('emits missFromMs at the left edge of the first expired PAVA block, resists short-idle jitter, and never guarantees warm cache', () => {
    const samples: CacheTransitionSample[] = [
      sample(0.2, 0.95),
      sample(0.5, 0.94),
      sample(1, 0.95),
      sample(2, 0.92),
      sample(2.5, 0.0), // short-idle jitter miss absorbed into alive block
      sample(3, 0.9),
      sample(4, 0.88),
      sample(4.5, 0.85),
      sample(6, 0.05),
      sample(8, 0.0),
      sample(12, 0.0),
      sample(20, 0.0),
    ]

    const fit = predictor.fit(
      { provider: 'magpie', model: 'minimax-m4', nowMs },
      samples,
    )
    expect(fit.status).toBe('fitted')
    if (fit.status !== 'fitted') throw new Error('expected fitted')
    expect(fit.meta.strategy).toBe(SURVIVAL_CURVE_STRATEGY)
    expect(fit.meta.expiredMissCount).toBe(4)
    expect(fit.window).toEqual({ missFromMs: 6 * MIN })
    // Below missFromMs stays unknown (one-way warning only, never 'hit')
    expect(cacheIdleVerdict(fit.window, 3 * MIN)).toBe('unknown')
    expect(cacheIdleVerdict(fit.window, 6 * MIN)).toBe('miss')
  })

  it('fits with 2 clean timeout misses (left edge = earliest timeout miss, not dragged by late checks)', () => {
    // Mirrors real MiniMax-M4 data: dense <2.5m hits + 2 timeout misses at 28m and 187m
    const samples: CacheTransitionSample[] = [
      sample(0.05, 0.96),
      sample(0.3, 0.95),
      sample(2.4, 0.92),
      sample(28, 0.003),
      sample(187, 0.002),
    ]

    const fit = predictor.fit(
      { provider: 'magpie', model: 'minimax-m4', nowMs },
      samples,
    )
    expect(fit.status).toBe('fitted')
    if (fit.status !== 'fitted') throw new Error('expected fitted')
    expect(fit.window).toEqual({ missFromMs: 28 * MIN })
    expect(fit.meta.expiredMissCount).toBe(2)
    expect(cacheIdleVerdict(fit.window, 20 * MIN)).toBe('unknown')
    expect(cacheIdleVerdict(fit.window, 28 * MIN)).toBe('miss')
  })

  it('self-corrects when a later real hit lands beyond an early timeout miss', () => {
    // 28m was an early eviction; later hits at 40m and 50m push the expired threshold out to 187m
    const samples: CacheTransitionSample[] = [
      sample(1, 0.95),
      sample(2, 0.94),
      sample(3, 0.92),
      sample(28, 0.0, 10),
      sample(40, 0.92, 1),
      sample(50, 0.9, 0),
      sample(187, 0.0, 0),
      sample(240, 0.0, 0),
    ]

    const fit = predictor.fit(
      { provider: 'magpie', model: 'minimax-m4', nowMs },
      samples,
    )
    expect(fit.status).toBe('fitted')
    if (fit.status !== 'fitted') throw new Error('expected fitted')
    expect(fit.window).toEqual({ missFromMs: 187 * MIN })
    expect(cacheIdleVerdict(fit.window, 60 * MIN)).toBe('unknown')
    expect(cacheIdleVerdict(fit.window, 187 * MIN)).toBe('miss')
  })

  it('adapts from a 5m policy to a 60m policy via exponential recency decay', () => {
    const samples: CacheTransitionSample[] = [
      // Old 5m policy (35 days ago — heavily decayed with 14-day half-life)
      sample(2, 0.9, 35),
      sample(3, 0.9, 35),
      sample(8, 0.0, 35),
      sample(10, 0.0, 35),
      sample(15, 0.0, 35),
      sample(20, 0.0, 35),
      // Recent 60m policy (today)
      sample(10, 0.92, 0),
      sample(25, 0.9, 0),
      sample(45, 0.88, 0),
      sample(55, 0.85, 0),
      sample(65, 0.0, 0),
      sample(75, 0.0, 0),
      sample(90, 0.0, 0),
    ]

    const fit = predictor.fit(
      { provider: 'magpie', model: 'minimax-m4', nowMs },
      samples,
    )
    expect(fit.status).toBe('fitted')
    if (fit.status !== 'fitted') throw new Error('expected fitted')
    expect(fit.window).toEqual({ missFromMs: 65 * MIN })
    expect(cacheIdleVerdict(fit.window, 30 * MIN)).toBe('unknown')
    expect(cacheIdleVerdict(fit.window, 65 * MIN)).toBe('miss')
  })

  it('reports insufficient-data when short-idle jitter misses do not leave enough post-alive timeout misses', () => {
    const samples: CacheTransitionSample[] = []
    for (let i = 0; i < 50; i += 1) {
      samples.push(sample(0.2 + (i % 10) * 0.15, 0.95))
    }
    // 2 short-idle jitter misses (absorbed into alive blocks) + only 1 real timeout miss
    samples.push(sample(0.1, 0.0))
    samples.push(sample(0.3, 0.0))
    samples.push(sample(10, 0.9))
    samples.push(sample(120, 0.0))

    const fit = predictor.fit(
      { provider: 'magpie', model: 'minimax-m4', nowMs },
      samples,
    )
    expect(fit.status).toBe('insufficient-data')
    expect(fit.meta?.expiredMissCount).toBe(1)
  })

  it('never trusts a single lucky 23h hit as a warm guarantee and stays silent when only 1 miss remains beyond it', () => {
    const samples: CacheTransitionSample[] = [
      sample(1, 0.96, 5),
      sample(4, 0.95, 5),
      sample(8, 0.94, 5),
      sample(20.5 * 60, 0.0, 13), // older miss before today's 23h hit
      sample(23 * 60, 0.999, 0),  // lucky 23h hit today absorbs 20.5h miss
      sample(28.6 * 60, 0.0, 4),  // only 1 miss strictly beyond alive regime
    ]

    const fit = predictor.fit(
      { provider: 'magpie', model: 'deepseek-v4.1-flash', nowMs },
      samples,
    )
    expect(fit.status).toBe('insufficient-data')
    expect(fit.meta?.expiredMissCount).toBe(1)
  })

  it('handles heavy hit:miss imbalance and rare tail hits without collapsing the expired boundary', () => {
    const samples: CacheTransitionSample[] = []
    for (let i = 0; i < 120; i += 1) {
      samples.push(sample(0.5 + (i % 9) * 0.5, 0.92))
    }
    for (const m of [6, 8, 12, 18, 25, 30]) {
      samples.push(sample(m, 0.0))
    }
    // 2 rare elastic tail hits hours later
    samples.push(sample(180, 0.85))
    samples.push(sample(360, 0.8))

    const fit = predictor.fit(
      { provider: 'magpie', model: 'minimax-m4', nowMs },
      samples,
    )
    expect(fit.status).toBe('fitted')
    if (fit.status !== 'fitted') throw new Error('expected fitted')
    expect(fit.window.missFromMs).toBe(6 * MIN)
    expect(cacheIdleVerdict(fit.window, 10 * MIN)).toBe('miss')
  })

  it('does not collapse to early jitter when dense <2m agent tool-loop hits overwhelm 2m-28m hits', () => {
    const samples: CacheTransitionSample[] = []
    for (let i = 0; i < 1850; i += 1) {
      samples.push(sample(0.1 + (i % 18) * 0.1, 0.96))
    }
    for (let i = 0; i < 50; i += 1) {
      samples.push(sample(2 + i * 0.52, 0.9))
    }
    samples.push(sample(2.2, 0.0))
    samples.push(sample(4.5, 0.0))
    for (let i = 0; i < 25; i += 1) {
      samples.push(sample(35 + i * 2, 0.0))
    }

    const fit = predictor.fit(
      { provider: 'deepseek-official', model: 'deepseek-chat', nowMs },
      samples,
    )
    expect(fit.status).toBe('fitted')
    if (fit.status !== 'fitted') throw new Error('expected fitted')
    expect(fit.window.missFromMs).toBe(35 * MIN)
    expect(cacheIdleVerdict(fit.window, 5 * MIN)).toBe('unknown')
    expect(cacheIdleVerdict(fit.window, 35 * MIN)).toBe('miss')
  })
})

describe('fitCacheSurvival', () => {
  const nowMs = 1_700_000_000_000
  const anchor: SessionCacheAnchor = {
    endedAt: nowMs - 40 * MIN,
    provider: 'magpie',
    model: 'remote-magpie/qwen/deepseek-v4.1-flash',
    requestModel: 'remote-magpie/qwen/deepseek-v4.1-flash-1214',
    promptTokens: 12_000,
  }

  function routeSamples(provider: string, model: string, expiryMin: number): CacheTransitionSample[] {
    return [
      { provider, model, at: nowMs - MIN, idleMs: 1 * MIN, prevPrompt: 10_000, retention: 0.95 },
      { provider, model, at: nowMs - MIN, idleMs: 2 * MIN, prevPrompt: 10_000, retention: 0.92 },
      { provider, model, at: nowMs - MIN, idleMs: 3 * MIN, prevPrompt: 10_000, retention: 0.9 },
      { provider, model, at: nowMs - MIN, idleMs: expiryMin * MIN, prevPrompt: 10_000, retention: 0.0 },
      { provider, model, at: nowMs - MIN, idleMs: (expiryMin + 20) * MIN, prevPrompt: 10_000, retention: 0.0 },
    ]
  }

  it('does NOT cross-contaminate different models on the same multi-vendor gateway provider', () => {
    // MiniMax expires at 28m on `magpie`, while deepseek-v4.1-flash has no timeout misses yet.
    const samples = routeSamples('magpie', 'remote-magpie/minimax-cn/MiniMax-M4', 28)
    const survival = fitCacheSurvival({ anchor, nowMs, samples })
    expect(survival).toEqual({ kind: 'insufficient-data' })

    const status = evaluatePreSendCacheStatus({ anchor, survival }, nowMs)
    expect(status?.verdict).toBe('unknown')
    expect(status?.tier).toBe('none')
    expect(status?.reason).toBe('insufficient-data')
  })

  it('pools timeout evidence across date-suffixed snapshots of the same model family', () => {
    const samples: CacheTransitionSample[] = [
      { provider: 'magpie', model: 'remote-magpie/qwen/deepseek-v4.1-flash-1017', at: nowMs - 2 * DAY, idleMs: 2 * MIN, prevPrompt: 10_000, retention: 0.95 },
      { provider: 'magpie', model: 'remote-magpie/qwen/deepseek-v4.1-flash-1017', at: nowMs - 2 * DAY, idleMs: 4 * MIN, prevPrompt: 10_000, retention: 0.92 },
      { provider: 'magpie', model: 'remote-magpie/qwen/deepseek-v4.1-flash-1214', at: nowMs - DAY, idleMs: 5 * MIN, prevPrompt: 10_000, retention: 0.9 },
      { provider: 'magpie', model: 'remote-magpie/qwen/deepseek-v4.1-flash-1017', at: nowMs - 2 * DAY, idleMs: 30 * MIN, prevPrompt: 10_000, retention: 0.0 },
      { provider: 'magpie', model: 'remote-magpie/qwen/deepseek-v4.1-flash-1214', at: nowMs - DAY, idleMs: 60 * MIN, prevPrompt: 10_000, retention: 0.0 },
    ]
    const survival = fitCacheSurvival({ anchor, nowMs, samples })
    expect(survival.kind).toBe('fitted')
    if (survival.kind !== 'fitted') throw new Error('expected fitted')
    expect(survival.tier).toBe('provider-model')
    expect(survival.window).toEqual({ missFromMs: 30 * MIN })

    const status = evaluatePreSendCacheStatus({ anchor, survival }, nowMs)
    expect(status?.verdict).toBe('miss')
    expect(status?.tier).toBe('provider-model')
    expect(status?.reason).toBe('idle-expired')
  })

  it('short-circuits deterministically on post-compaction invalidation', () => {
    const samples = routeSamples('magpie', 'remote-magpie/qwen/deepseek-v4.1-flash', 120)
    const compactedAnchor: SessionCacheAnchor = { ...anchor, invalidatedByCompaction: true }
    const survival = fitCacheSurvival({ anchor: compactedAnchor, nowMs, samples })
    expect(survival).toEqual({ kind: 'compaction' })

    const status = evaluatePreSendCacheStatus({ anchor: compactedAnchor, survival }, nowMs)
    expect(status).toEqual({
      verdict: 'miss',
      tier: 'deterministic',
      reason: 'compaction',
    })
  })

  it('supports injecting a custom CacheHitPredictor (e.g. peak/off-peak time-sliced strategy)', () => {
    const peakHourUtc = Date.UTC(2026, 11, 24, 12, 0, 0) // 12:00 UTC -> peak (2m expiry)
    const offPeakHourUtc = Date.UTC(2026, 11, 24, 3, 0, 0) // 03:00 UTC -> off-peak (20m expiry)
    const peakAwarePredictor: CacheHitPredictor = {
      name: 'peak-aware-custom',
      fit(ctx, samples) {
        if (samples.length === 0) return { status: 'insufficient-data' }
        const hour = new Date(ctx.nowMs).getUTCHours()
        const missFromMs = hour >= 10 && hour < 16 ? 2 * MIN : 20 * MIN
        return {
          status: 'fitted',
          window: { missFromMs },
          meta: { sampleCount: samples.length, hitCount: samples.length, missCount: 0, strategy: 'peak-aware-custom' },
        }
      },
    }
    const dummySample: CacheTransitionSample = {
      provider: 'magpie',
      model: 'remote-magpie/qwen/deepseek-v4.1-flash',
      at: peakHourUtc - MIN,
      idleMs: MIN,
      prevPrompt: 10_000,
      retention: 0.9,
    }

    const peakAnchor: SessionCacheAnchor = { ...anchor, endedAt: peakHourUtc - 5 * MIN }
    const peakSurvival = fitCacheSurvival({
      anchor: peakAnchor,
      nowMs: peakHourUtc,
      samples: [dummySample],
      predictor: peakAwarePredictor,
    })
    const peakStatus = evaluatePreSendCacheStatus({ anchor: peakAnchor, survival: peakSurvival }, peakHourUtc)
    expect(peakStatus?.verdict).toBe('miss')
    expect(peakStatus?.tier).toBe('provider-model')

    const offPeakAnchor: SessionCacheAnchor = { ...anchor, endedAt: offPeakHourUtc - 5 * MIN }
    const offPeakSurvival = fitCacheSurvival({
      anchor: offPeakAnchor,
      nowMs: offPeakHourUtc,
      samples: [dummySample],
      predictor: peakAwarePredictor,
    })
    const offPeakStatus = evaluatePreSendCacheStatus({ anchor: offPeakAnchor, survival: offPeakSurvival }, offPeakHourUtc)
    expect(offPeakStatus?.verdict).toBe('unknown')
    expect(offPeakStatus?.reason).toBe('idle-uncertain')
    expect(offPeakStatus?.nextCheckAtMs).toBe(offPeakHourUtc + 15 * MIN)
  })
})

describe('extractSessionCacheAnchor & evaluatePreSendCacheStatus', () => {
  it('normalizes model family on anchor while preserving raw requestModel and tracking post-compaction invalidation', () => {
    const base = 1_700_000_000_000
    const records: UsageRecord[] = [
      makeRecord({
        requestId: 'r1',
        sessionId: 's1',
        model: 'claude-sonnet-4',
        responseModel: 'claude-sonnet-4-20250514',
        time: base,
        usage: { inputTokens: 1_500, outputTokens: 100, cacheReadTokens: 500 },
      }),
      makeRecord({ requestId: 'cmp', sessionId: 's1', kind: 'compaction', time: base + MIN, usage: { inputTokens: 1_000, outputTokens: 200 } }),
    ]

    const afterCompaction = extractSessionCacheAnchor(records, 's1')
    expect(afterCompaction).toEqual({
      endedAt: base,
      provider: 'deepseek-official',
      model: 'claude-sonnet-4',
      requestModel: 'claude-sonnet-4',
      promptTokens: 2_000,
      invalidatedByCompaction: true,
    })

    const withNext = [
      ...records,
      makeRecord({ requestId: 'r2', sessionId: 's1', time: base + 2 * MIN, usage: { inputTokens: 1_200, outputTokens: 100, cacheReadTokens: 0 } }),
    ]
    const recovered = extractSessionCacheAnchor(withNext, 's1')
    expect(recovered).toEqual({
      endedAt: base + 2 * MIN,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      requestModel: 'deepseek-chat',
      promptTokens: 1_200,
    })
  })

  it('compares composer selection against exact requestModel so snapshot switches trigger deterministic model-switch while aliases do not false-trigger', () => {
    const base = 1_700_000_000_000
    const snapshot: PreSendCacheSnapshot = {
      anchor: {
        endedAt: base,
        provider: 'magpie',
        model: 'remote-magpie/qwen/deepseek-v4.1-flash',
        requestModel: 'remote-magpie/qwen/deepseek-v4.1-flash-1214',
        promptTokens: 5_000,
      },
      survival: {
        kind: 'fitted',
        tier: 'provider-model',
        window: { missFromMs: 30 * MIN },
        meta: { sampleCount: 10, hitCount: 8, missCount: 2, expiredMissCount: 2, strategy: SURVIVAL_CURVE_STRATEGY },
      },
    }

    // Same exact requestModel before missFromMs -> stays unknown (no warm guarantee), schedules single wake at missFromMs
    const same = evaluatePreSendCacheStatus(snapshot, base + 5 * MIN, {
      provider: 'magpie',
      model: 'remote-magpie/qwen/deepseek-v4.1-flash-1214',
    })
    expect(same?.verdict).toBe('unknown')
    expect(same?.reason).toBe('idle-uncertain')
    expect(same?.nextCheckAtMs).toBe(base + 30 * MIN)

    // Switching to sibling snapshot -1017 triggers deterministic model-switch immediately
    const siblingSwitch = evaluatePreSendCacheStatus(snapshot, base + 5 * MIN, {
      provider: 'magpie',
      model: 'remote-magpie/qwen/deepseek-v4.1-flash-1017',
    })
    expect(siblingSwitch).toEqual({
      verdict: 'miss',
      tier: 'deterministic',
      reason: 'model-switch',
    })

    // Switching provider also triggers deterministic model-switch immediately
    const providerSwitch = evaluatePreSendCacheStatus(snapshot, base + 5 * MIN, {
      provider: 'openrouter',
      model: 'remote-magpie/qwen/deepseek-v4.1-flash-1214',
    })
    expect(providerSwitch).toEqual({
      verdict: 'miss',
      tier: 'deterministic',
      reason: 'model-switch',
    })

    // Crossing missFromMs flips unknown -> miss with no further timer
    const expired = evaluatePreSendCacheStatus(snapshot, base + 30 * MIN, {
      provider: 'magpie',
      model: 'remote-magpie/qwen/deepseek-v4.1-flash-1214',
    })
    expect(expired?.verdict).toBe('miss')
    expect(expired?.reason).toBe('idle-expired')
    expect(expired?.tier).toBe('provider-model')
    expect(expired?.nextCheckAtMs).toBeUndefined()
  })
})

describe('summarizeCacheSurvivalOverview', () => {
  it('groups by provider + normalized model family, sorts fitted routes first, and separates absorbed misses from expired misses', () => {
    const nowMs = 1_700_000_000_000
    const samples: CacheTransitionSample[] = [
      // MiniMax-M4: fitted with 2 clean timeout misses (28m and 187m)
      { provider: 'magpie', model: 'remote-magpie/minimax-cn/MiniMax-M4', at: nowMs - 2 * DAY, idleMs: 1 * MIN, prevPrompt: 10_000, retention: 0.95 },
      { provider: 'magpie', model: 'remote-magpie/minimax-cn/MiniMax-M4', at: nowMs - 2 * DAY, idleMs: 2 * MIN, prevPrompt: 10_000, retention: 0.94 },
      { provider: 'magpie', model: 'remote-magpie/minimax-cn/MiniMax-M4', at: nowMs - 2 * DAY, idleMs: 2.4 * MIN, prevPrompt: 10_000, retention: 0.92 },
      { provider: 'magpie', model: 'remote-magpie/minimax-cn/MiniMax-M4', at: nowMs - 2 * DAY, idleMs: 28 * MIN, prevPrompt: 10_000, retention: 0.0 },
      { provider: 'magpie', model: 'remote-magpie/minimax-cn/MiniMax-M4', at: nowMs - DAY, idleMs: 187 * MIN, prevPrompt: 10_000, retention: 0.0 },
      // deepseek-v4.1-flash (-1017 & -1214 pooled): 1 jitter miss + 1 superseded 20h miss + 1 today 23h hit + 1 28h miss -> collecting (1/2)
      { provider: 'magpie', model: 'remote-magpie/qwen/deepseek-v4.1-flash-1017', at: nowMs - 5 * DAY, idleMs: 0.3 * MIN, prevPrompt: 10_000, retention: 0.0 },
      { provider: 'magpie', model: 'remote-magpie/qwen/deepseek-v4.1-flash-1017', at: nowMs - 5 * DAY, idleMs: 1 * MIN, prevPrompt: 10_000, retention: 0.96 },
      { provider: 'magpie', model: 'remote-magpie/qwen/deepseek-v4.1-flash-1214', at: nowMs - 5 * DAY, idleMs: 4 * MIN, prevPrompt: 10_000, retention: 0.95 },
      { provider: 'magpie', model: 'remote-magpie/qwen/deepseek-v4.1-flash-1017', at: nowMs - 13 * DAY, idleMs: 20 * HOUR, prevPrompt: 10_000, retention: 0.0 },
      { provider: 'magpie', model: 'remote-magpie/qwen/deepseek-v4.1-flash-1214', at: nowMs, idleMs: 23 * HOUR, prevPrompt: 10_000, retention: 0.99 },
      { provider: 'magpie', model: 'remote-magpie/qwen/deepseek-v4.1-flash-1214', at: nowMs - 4 * DAY, idleMs: 28 * HOUR, prevPrompt: 10_000, retention: 0.0 },
      // deepseek-flash: 0 expired misses, 1 zero-second jitter miss
      { provider: 'deepseek-account', model: 'deepseek-flash', at: nowMs - DAY, idleMs: 0, prevPrompt: 10_000, retention: 0.0 },
      { provider: 'deepseek-account', model: 'deepseek-flash', at: nowMs - DAY, idleMs: 1 * MIN, prevPrompt: 10_000, retention: 0.95 },
      { provider: 'deepseek-account', model: 'deepseek-flash', at: nowMs - DAY, idleMs: 2 * MIN, prevPrompt: 10_000, retention: 0.95 },
      { provider: 'deepseek-account', model: 'deepseek-flash', at: nowMs - DAY, idleMs: 16 * MIN, prevPrompt: 10_000, retention: 0.95 },
    ]

    const rows = summarizeCacheSurvivalOverview(samples, { nowMs })
    expect(rows).toHaveLength(3)
    expect(rows[0]).toMatchObject({
      provider: 'magpie',
      model: 'remote-magpie/minimax-cn/MiniMax-M4',
      status: 'fitted',
      missFromMs: 28 * MIN,
      hitCount: 3,
      missCount: 2,
      expiredMissCount: 2,
      absorbedMissCount: 0,
      minExpiredMissIdleMs: 28 * MIN,
      maxExpiredMissIdleMs: 187 * MIN,
    })
    expect(rows[1]).toMatchObject({
      provider: 'magpie',
      model: 'remote-magpie/qwen/deepseek-v4.1-flash',
      status: 'collecting',
      hitCount: 3,
      missCount: 3,
      expiredMissCount: 1,
      absorbedMissCount: 2,
      maxHitIdleMs: 23 * HOUR,
      minExpiredMissIdleMs: 28 * HOUR,
      maxExpiredMissIdleMs: 28 * HOUR,
    })
    expect(rows[1]!.missFromMs).toBeUndefined()
    expect(rows[2]).toMatchObject({
      provider: 'deepseek-account',
      model: 'deepseek-flash',
      status: 'collecting',
      hitCount: 3,
      missCount: 1,
      expiredMissCount: 0,
      absorbedMissCount: 1,
    })
  })

  it('counts a single post-alive timeout miss accurately instead of reporting it as absorbed jitter', () => {
    const nowMs = 1_700_000_000_000
    const samples: CacheTransitionSample[] = [
      // 4 short hits + 1 clean 60m timeout miss (below minMisses=2, still collecting 1/2)
      { provider: 'p1', model: 'm-one-miss', at: nowMs - DAY, idleMs: 1 * MIN, prevPrompt: 10_000, retention: 0.96 },
      { provider: 'p1', model: 'm-one-miss', at: nowMs - DAY, idleMs: 2 * MIN, prevPrompt: 10_000, retention: 0.95 },
      { provider: 'p1', model: 'm-one-miss', at: nowMs - DAY, idleMs: 3 * MIN, prevPrompt: 10_000, retention: 0.94 },
      { provider: 'p1', model: 'm-one-miss', at: nowMs - DAY, idleMs: 4 * MIN, prevPrompt: 10_000, retention: 0.93 },
      { provider: 'p1', model: 'm-one-miss', at: nowMs - DAY, idleMs: 60 * MIN, prevPrompt: 10_000, retention: 0.0 },
      // 2 short hits (< minHits=3) + 2 long misses: stays collecting, reports both timeout misses honestly
      { provider: 'p2', model: 'm-low-hits', at: nowMs - DAY, idleMs: 1 * MIN, prevPrompt: 10_000, retention: 0.96 },
      { provider: 'p2', model: 'm-low-hits', at: nowMs - DAY, idleMs: 2 * MIN, prevPrompt: 10_000, retention: 0.95 },
      { provider: 'p2', model: 'm-low-hits', at: nowMs - DAY, idleMs: 40 * MIN, prevPrompt: 10_000, retention: 0.0 },
      { provider: 'p2', model: 'm-low-hits', at: nowMs - DAY, idleMs: 90 * MIN, prevPrompt: 10_000, retention: 0.0 },
    ]
    const rows = summarizeCacheSurvivalOverview(samples, { nowMs })
    const oneMiss = rows.find(r => r.model === 'm-one-miss')
    expect(oneMiss).toMatchObject({
      status: 'collecting',
      hitCount: 4,
      missCount: 1,
      expiredMissCount: 1,
      absorbedMissCount: 0,
      maxHitIdleMs: 4 * MIN,
      minExpiredMissIdleMs: 60 * MIN,
      maxExpiredMissIdleMs: 60 * MIN,
    })
    expect(oneMiss?.missFromMs).toBeUndefined()

    const lowHits = rows.find(r => r.model === 'm-low-hits')
    expect(lowHits).toMatchObject({
      status: 'collecting',
      hitCount: 2,
      missCount: 2,
      expiredMissCount: 2,
      absorbedMissCount: 0,
      minExpiredMissIdleMs: 40 * MIN,
      maxExpiredMissIdleMs: 90 * MIN,
    })
    expect(lowHits?.missFromMs).toBeUndefined()
  })

  it('excludes misses caused by enabling, switching preset, or disabling request-image compression while keeping clean hits', () => {
    const base = 1_770_000_000_000
    const records: UsageRecord[] = [
      // Session A: user enables image compression mid-session -> historical image rewritten -> short-idle miss
      {
        requestId: 'a1',
        sessionId: 'sess-enable',
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        startedAt: base,
        time: base + 2_000,
        usage: { inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 8_000 },
      },
      {
        requestId: 'a2',
        sessionId: 'sess-enable',
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        startedAt: base + 12_000,
        time: base + 15_000,
        usage: { inputTokens: 9_500, outputTokens: 200, cacheReadTokens: 0 },
      },
      // Session B: switches image compression preset (variantId changes) -> drops transition regardless of retention
      {
        requestId: 'b1',
        sessionId: 'sess-switch',
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        startedAt: base,
        time: base + 2_000,
        usage: { inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 8_000 },
      },
      {
        requestId: 'b2',
        sessionId: 'sess-switch',
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        startedAt: base + 22_000,
        time: base + 25_000,
        usage: { inputTokens: 9_200, outputTokens: 200, cacheReadTokens: 0 },
      },
      // Session C: compression stays on, brand-new trailing image compressed -> still hits cache -> kept
      {
        requestId: 'c1',
        sessionId: 'sess-clean-hit',
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        startedAt: base,
        time: base + 2_000,
        usage: { inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 8_000 },
      },
      {
        requestId: 'c2',
        sessionId: 'sess-clean-hit',
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        startedAt: base + 32_000,
        time: base + 35_000,
        usage: { inputTokens: 1_500, outputTokens: 200, cacheReadTokens: 8_500 },
      },
      // Session D: compression disabled mid-session -> prev had compressed image, curr has none -> miss dropped
      {
        requestId: 'd1',
        sessionId: 'sess-disable',
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        startedAt: base,
        time: base + 2_000,
        usage: { inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 8_000 },
      },
      {
        requestId: 'd2',
        sessionId: 'sess-disable',
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        startedAt: base + 42_000,
        time: base + 45_000,
        usage: { inputTokens: 9_500, outputTokens: 200, cacheReadTokens: 0 },
      },
    ]

    const imageCompressions: CacheImageCompressionEvent[] = [
      { sessionId: 'sess-enable', ts: base + 12_100, attachmentId: 'att-a', variantId: 'balanced:1280', preset: 'balanced', kind: 'compressed' },
      { sessionId: 'sess-switch', ts: base + 100, attachmentId: 'att-b', variantId: 'balanced:1280', preset: 'balanced', kind: 'compressed' },
      { sessionId: 'sess-switch', ts: base + 22_100, attachmentId: 'att-b', variantId: 'compact:1024', preset: 'compact', kind: 'compressed' },
      { sessionId: 'sess-clean-hit', ts: base + 100, attachmentId: 'att-c1', variantId: 'balanced:1280', preset: 'balanced', kind: 'compressed' },
      { sessionId: 'sess-clean-hit', ts: base + 32_050, attachmentId: 'att-c1', variantId: 'balanced:1280', preset: 'balanced', kind: 'reused' },
      { sessionId: 'sess-clean-hit', ts: base + 32_100, attachmentId: 'att-c2', variantId: 'balanced:1280', preset: 'balanced', kind: 'compressed' },
      { sessionId: 'sess-disable', ts: base + 100, attachmentId: 'att-d', variantId: 'balanced:1280', preset: 'balanced', kind: 'compressed' },
    ]

    const unfiltered = extractCacheTransitionSamples(records, { nowMs: base + 60_000 })
    expect(unfiltered).toHaveLength(4)

    const filtered = extractCacheTransitionSamples(records, {
      nowMs: base + 60_000,
      imageCompressions,
    })
    expect(filtered).toHaveLength(1)
    expect(filtered[0]!.idleMs).toBe(30_000)
    expect(filtered[0]!.retention).toBeGreaterThan(0.9)
  })

  it('auto-loads image-compressions.jsonl in readRecentCacheSamples and exposes fitted route threshold map', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-cache-img-filter-'))
    try {
      const now = new Date(2026, 11, 24, 14, 0, 0).getTime()
      const day = '2026-12-24'
      const rows: UsageRecord[] = [
        { requestId: 'r1', sessionId: 's1', provider: 'ds', model: 'deepseek-chat-1214', startedAt: now - 4 * HOUR, time: now - 4 * HOUR + 2_000, usage: { inputTokens: 4_000, outputTokens: 100, cacheReadTokens: 0 } },
        { requestId: 'r2', sessionId: 's1', provider: 'ds', model: 'deepseek-chat-1214', startedAt: now - 4 * HOUR + 12_000, time: now - 4 * HOUR + 14_000, usage: { inputTokens: 200, outputTokens: 100, cacheReadTokens: 3_800 } },
        { requestId: 'r3', sessionId: 's1', provider: 'ds', model: 'deepseek-chat-1214', startedAt: now - 4 * HOUR + 34_000, time: now - 4 * HOUR + 36_000, usage: { inputTokens: 200, outputTokens: 100, cacheReadTokens: 3_900 } },
        { requestId: 'r4', sessionId: 's1', provider: 'ds', model: 'deepseek-chat-1214', startedAt: now - 4 * HOUR + 66_000, time: now - 4 * HOUR + 68_000, usage: { inputTokens: 200, outputTokens: 100, cacheReadTokens: 4_000 } },
        { requestId: 'r5', sessionId: 's1', provider: 'ds', model: 'deepseek-chat-1214', startedAt: now - 4 * HOUR + 68_000 + 30 * MIN, time: now - 4 * HOUR + 70_000 + 30 * MIN, usage: { inputTokens: 4_500, outputTokens: 100, cacheReadTokens: 0 } },
        { requestId: 'r6', sessionId: 's1', provider: 'ds', model: 'deepseek-chat-1214', startedAt: now - 4 * HOUR + 70_000 + 75 * MIN, time: now - 4 * HOUR + 72_000 + 75 * MIN, usage: { inputTokens: 4_800, outputTokens: 100, cacheReadTokens: 0 } },
        { requestId: 'p1', sessionId: 's2', provider: 'ds', model: 'deepseek-chat-1214', startedAt: now - 10 * MIN, time: now - 10 * MIN + 2_000, usage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 4_000 } },
        { requestId: 'p2', sessionId: 's2', provider: 'ds', model: 'deepseek-chat-1214', startedAt: now - 10 * MIN + 17_000, time: now - 10 * MIN + 19_000, usage: { inputTokens: 4_600, outputTokens: 100, cacheReadTokens: 0 } },
      ]
      await writeFile(join(dir, `usage-${day}.jsonl`), `${rows.map(r => JSON.stringify(r)).join('\n')}\n`, 'utf8')
      await writeFile(
        join(dir, 'image-compressions.jsonl'),
        `${JSON.stringify({
          ts: now - 10 * MIN + 17_100,
          day,
          sessionId: 's2',
          attachmentId: 'img-1',
          variantId: 'balanced:1280',
          source: 'user',
          preset: 'balanced',
          originalWidth: 2000,
          originalHeight: 1000,
          originalBytes: 500_000,
          compressedWidth: 1280,
          compressedHeight: 640,
          compressedBytes: 120_000,
          savedBytes: 380_000,
          mediaType: 'image/jpeg',
          kind: 'compressed',
        })}\n`,
        'utf8',
      )

      const samples = await readRecentCacheSamples(dir, { nowMs: now })
      expect(samples).toHaveLength(5)
      expect(samples.every(s => s.idleMs !== 15_000)).toBe(true)

      const thresholds = buildCacheExpiryThresholdMap(samples, { nowMs: now })
      expect(lookupRouteCacheExpiryMs(thresholds, 'ds', 'deepseek-chat-1214')).toBe(30 * MIN)
      expect(lookupRouteCacheExpiryMs(thresholds, 'ds', 'deepseek-chat-1230')).toBe(30 * MIN)
      expect(lookupRouteCacheExpiryMs(thresholds, 'other', 'deepseek-chat')).toBeUndefined()
    } finally {
      clearCacheSurvivalStore(dir)
      await rm(dir, { recursive: true, force: true })
    }
  })
})
