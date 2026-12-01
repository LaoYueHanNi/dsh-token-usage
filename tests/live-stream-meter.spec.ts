/**
 * Streaming token & rolling-window speed meter coverage: unrounded linear
 * delta estimation, tool-call name deduplication, 3s rolling-window bucket
 * interpolation & stall decay, and bounded per-model EMA calibration.
 */
import { describe, expect, it } from 'vitest'
import {
  CALIBRATION_ALPHA,
  CALIBRATION_MAX_FACTOR,
  CALIBRATION_MAX_KEYS,
  CALIBRATION_MIN_FACTOR,
  estimateRawTextTokens,
  extractChunkDeltaText,
  LIVE_SPEED_BUCKET_MS,
  LIVE_SPEED_WINDOW_MS,
  LiveStreamMeter,
  ModelTokenCalibrator,
} from '../src/live-stream-meter.ts'

describe('estimateRawTextTokens & extractChunkDeltaText', () => {
  it('sums single-character streamed chunks identically to whole-string estimation (ASCII + CJK)', () => {
    const sample = 'Hello, 世界！这是一个 mixed 12345 测试。'
    const whole = estimateRawTextTokens(sample)
    let perCharSum = 0
    for (const ch of sample) {
      perCharSum += estimateRawTextTokens(ch)
    }
    expect(perCharSum).toBeCloseTo(whole, 12)
  })

  it('deduplicates repeated tool-call name across tool-call-delta chunks', () => {
    const seen = new Set<string>()
    const first = extractChunkDeltaText({
      type: 'tool-call-delta',
      index: 0,
      id: 'call-1',
      name: 'read_file',
      argumentsDelta: '{"path":',
    }, seen)
    const second = extractChunkDeltaText({
      type: 'tool-call-delta',
      index: 0,
      id: 'call-1',
      name: 'read_file',
      argumentsDelta: '"a.ts"}',
    }, seen)
    expect(first).toBe('read_file{"path":')
    expect(second).toBe('"a.ts"}')
  })

  it('extracts text-delta and reasoning-delta while ignoring non-delta chunks', () => {
    const seen = new Set<string>()
    expect(extractChunkDeltaText({ type: 'text-delta', index: 0, text: 'abc' }, seen)).toBe('abc')
    expect(extractChunkDeltaText({ type: 'reasoning-delta', index: 0, text: '思考' }, seen)).toBe('思考')
    expect(extractChunkDeltaText({ type: 'block-start', index: 0, blockType: 'text' }, seen)).toBe('')
    expect(extractChunkDeltaText({ type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } }, seen)).toBe('')
  })
})

describe('LiveStreamMeter', () => {
  it('gates liveSpeed behind the 500ms first-token span while surfacing output estimate early', () => {
    const meter = new LiveStreamMeter()
    meter.recordChunk({ type: 'text-delta', index: 0, text: 'a'.repeat(40) }, 1_000)

    const tooEarly = meter.snapshot(1_300)
    expect(tooEarly.estimatedOutputTokens).toBe(10)
    expect(tooEarly.liveSpeed).toBeUndefined()

    const eligible = meter.snapshot(1_500)
    expect(eligible.estimatedOutputTokens).toBe(10)
    // 10 tokens over 0.5s => 20 tok/s
    expect(eligible.liveSpeed).toBeCloseTo(20, 6)
  })

  it('computes instantaneous speed over the rolling 3s window rather than cumulative average', () => {
    const meter = new LiveStreamMeter()
    // 0s..3s: slow generation (10 tokens/s => 40 ASCII chars/s)
    for (let sec = 0; sec < 3; sec += 1) {
      meter.recordChunk({ type: 'text-delta', index: 0, text: 'a'.repeat(40) }, 1_000 + sec * 1_000)
    }
    // 3s..6s: burst generation (80 tokens/s => 320 ASCII chars/s)
    for (let sec = 3; sec < 6; sec += 1) {
      meter.recordChunk({ type: 'text-delta', index: 0, text: 'a'.repeat(320) }, 1_000 + sec * 1_000)
    }

    const snap = meter.snapshot(7_000)
    // Cumulative total: 3*10 + 3*80 = 270 tokens
    expect(snap.estimatedOutputTokens).toBe(270)
    // Rolling 3s window [4_000, 7_000] covers the 3 burst seconds at 4000, 5000, 6000 => ~80 tok/s
    expect(snap.liveSpeed).toBeCloseTo(80, 1)
  })

  it('interpolates partial left-boundary buckets smoothly and decays to 0 after a 3s stall', () => {
    const meter = new LiveStreamMeter()
    // First token at t=1_000 (400 chars = 100 tokens inside bucket [1000, 1250))
    meter.recordChunk({ type: 'text-delta', index: 0, text: 'a'.repeat(400) }, 1_000)
    // At t=4_125: window is [1_125, 4_125], which covers the second half of [1000, 1250)
    const halfwayOut = meter.snapshot(1_000 + LIVE_SPEED_WINDOW_MS + LIVE_SPEED_BUCKET_MS / 2)
    expect(halfwayOut.liveSpeed).toBeCloseTo((100 * 0.5) / 3, 6)

    // After t=4_250: the entire bucket has left the 3s rolling window -> speed decays to 0
    const stalled = meter.snapshot(1_000 + LIVE_SPEED_WINDOW_MS + LIVE_SPEED_BUCKET_MS)
    expect(stalled.estimatedOutputTokens).toBe(100)
    expect(stalled.liveSpeed).toBe(0)
  })

  it('applies calibration factor to both estimatedOutputTokens and liveSpeed', () => {
    const meter = new LiveStreamMeter()
    meter.recordChunk({ type: 'text-delta', index: 0, text: 'a'.repeat(160) }, 1_000) // raw = 40
    const snap = meter.snapshot(2_000, 1.25)
    expect(snap.estimatedOutputTokens).toBe(50)
    expect(snap.liveSpeed).toBeCloseTo(50, 6)
  })

  it('preserves full first-bucket tokens during the initial 3s when firstTokenAt is unaligned with 250ms buckets', () => {
    const meter = new LiveStreamMeter()
    // First token arrives near the end of bucket [1000, 1250) at t=1_240 (100 raw tokens)
    meter.recordChunk({ type: 'text-delta', index: 0, text: 'a'.repeat(400) }, 1_240)
    // At t=1_740 (sinceFirstMs = 500ms): all 100 tokens belong inside [1240, 1740] -> 200 tok/s
    const early = meter.snapshot(1_740)
    expect(early.estimatedOutputTokens).toBe(100)
    expect(early.liveSpeed).toBeCloseTo(200, 6)
    // At t=4_240 (sinceFirstMs = 3_000ms): still fully inside [1240, 4240] -> 100 / 3 tok/s
    const edge = meter.snapshot(4_240)
    expect(edge.liveSpeed).toBeCloseTo(100 / 3, 6)
    // At t=4_245: half of effective span [1240, 1250) remains -> 50 / 3 tok/s
    const halfOut = meter.snapshot(4_245)
    expect(halfOut.liveSpeed).toBeCloseTo(50 / 3, 6)
    // At t=4_250: exited -> 0 tok/s
    expect(meter.snapshot(4_250).liveSpeed).toBe(0)
  })

  it('keeps buckets monotonic and bounded if wall clock jumps backwards', () => {
    const meter = new LiveStreamMeter()
    meter.recordChunk({ type: 'text-delta', index: 0, text: 'a'.repeat(160) }, 2_000) // 40 raw
    // Simulated NTP backwards jump
    meter.recordChunk({ type: 'text-delta', index: 0, text: 'a'.repeat(160) }, 1_500) // +40 raw into tail
    const snap = meter.snapshot(3_000)
    expect(snap.estimatedOutputTokens).toBe(80)
    expect(snap.liveSpeed).toBeCloseTo(80, 6)
  })
})

describe('ModelTokenCalibrator', () => {
  it('updates EMA factor per (provider, model), clamps extremes, and skips tiny samples', () => {
    const cal = new ModelTokenCalibrator()
    expect(cal.factorOf('p', 'm1')).toBe(1)

    // Tiny sample (<20 actual or <10 raw) is ignored
    cal.observeSettlement('p', 'm1', 15, 10)
    expect(cal.factorOf('p', 'm1')).toBe(1)
    cal.observeSettlement('p', 'm1', 30, 5)
    expect(cal.factorOf('p', 'm1')).toBe(1)

    // First valid observation seeds the factor (ratio = 1.5)
    cal.observeSettlement('p', 'm1', 150, 100)
    expect(cal.factorOf('p', 'm1')).toBeCloseTo(1.5, 6)

    // Second observation blends via EMA (ratio = 1.0)
    cal.observeSettlement('p', 'm1', 100, 100)
    const expectedSecond = 1.5 * (1 - CALIBRATION_ALPHA) + 1.0 * CALIBRATION_ALPHA
    expect(cal.factorOf('p', 'm1')).toBeCloseTo(expectedSecond, 6)

    // Clamps extreme ratios to [CALIBRATION_MIN_FACTOR, CALIBRATION_MAX_FACTOR]
    cal.observeSettlement('p', 'high', 10_000, 100)
    expect(cal.factorOf('p', 'high')).toBe(CALIBRATION_MAX_FACTOR)
    cal.observeSettlement('p', 'low', 20, 10_000)
    expect(cal.factorOf('p', 'low')).toBe(CALIBRATION_MIN_FACTOR)

    // Different provider keeps an isolated entry
    expect(cal.factorOf('other-p', 'm1')).toBe(1)
  })

  it('evicts the least-recently-used key when exceeding CALIBRATION_MAX_KEYS', () => {
    const cal = new ModelTokenCalibrator()
    for (let i = 0; i < CALIBRATION_MAX_KEYS; i += 1) {
      cal.observeSettlement('p', `m-${String(i)}`, 150, 100)
    }
    expect(cal.factorOf('p', 'm-0')).toBeCloseTo(1.5, 6)
    // Touch m-0 so m-1 becomes oldest
    cal.observeSettlement('p', 'm-0', 150, 100)
    cal.observeSettlement('p', 'm-overflow', 150, 100)
    expect(cal.factorOf('p', 'm-1')).toBe(1)
    expect(cal.factorOf('p', 'm-0')).toBeCloseTo(1.5, 6)
    expect(cal.factorOf('p', 'm-overflow')).toBeCloseTo(1.5, 6)
  })
})
