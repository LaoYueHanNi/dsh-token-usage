/**
 * Single-session context health model (ADR-0001) unit & integration tests:
 * covers acceptance matrix T1–T7 plus event-stream extraction, streaming LRU
 * cache stability, and stats-route `fields=session` wiring.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import {
  CACHE_IDLE_EXPIRY_MS,
  computeCompactionTriggerTokens,
  computeSessionContextHealth,
  explainCompactionTriggerTokens,
  type ActiveToolResultItem,
  type CompactionEventSample,
  type ContextHealthTurnSample,
  type ContextHealthUnitRates,
} from '../src/context-health.ts'
import { ContextHealthService, extractSessionContextFacts, type SessionEventLike } from '../src/context-health-service.ts'
import { PRICING_CCSA_FILE } from '../src/pricing.ts'
import { patchRollupContextHealth, readRollup, writeRollup, type RollupFile } from '../src/rollup.ts'
import { SessionMetaStore } from '../src/session-meta.ts'
import { createStatsRoute } from '../src/stats-route.ts'
import { summarizeRecords } from '../src/stats.ts'
import type { UsageRecord } from '../src/usage-record.ts'
import type { ContextCompositionSnapshot, SessionContextHealthSnapshot } from '../src/wire.ts'

/** DeepSeek-chat-like RMB pricing (per million tokens). */
const DEEPSEEK_CNY_RATES: ContextHealthUnitRates = {
  inputPerM: 2.0,
  outputPerM: 8.0,
  cacheReadPerM: 0.2,
  cacheWritePerM: 2.0,
}

function makeComposition(overrides: Partial<ContextCompositionSnapshot> = {}): ContextCompositionSnapshot {
  const contextWindow = overrides.contextWindow ?? 1_048_576
  const outputReserveTokens = overrides.outputReserveTokens ?? 8_192
  const compactionHeadroomTokens = overrides.compactionHeadroomTokens ?? 65_536
  const compactionTriggerTokens = overrides.compactionTriggerTokens ?? computeCompactionTriggerTokens({
    contextWindow,
    thresholdRatio: 0.8,
    headroomTokens: compactionHeadroomTokens,
    outputReserveTokens,
  })
  return {
    source: 'official-projection',
    contextWindow,
    activeTokens: 100_000,
    compactionTriggerTokens,
    compactionHeadroomTokens,
    outputReserveTokens,
    buckets: {
      systemAndToolsDefTokens: 14_000,
      conversationAndInjectedTokens: 20_000,
      activeReasoningTokens: 4_000,
      toolCallsAndResultsTokens: 62_000,
    },
    ...overrides,
  }
}

describe('computeSessionContextHealth — Acceptance Matrix T1–T6', () => {
  it('T1: short session false-positive guard (4 turns, 45K file = 72% tools, 99% steady retention)', () => {
    // Turn 1 cold start (0% cache) pulls naive cumulative hit rate to ~48%,
    // while turns 2–4 retain 99% of previous prefix and the 45K tool result is only 2 turns old (<= tau=6).
    const turns: ContextHealthTurnSample[] = [
      { promptTokens: 13_000, inputTokens: 13_000, cacheReadTokens: 0, model: 'deepseek-chat', provider: 'deepseek' },
      { promptTokens: 58_000, inputTokens: 45_130, cacheReadTokens: 12_870, model: 'deepseek-chat', provider: 'deepseek' },
      { promptTokens: 60_000, inputTokens: 2_580, cacheReadTokens: 57_420, model: 'deepseek-chat', provider: 'deepseek' },
      { promptTokens: 62_400, inputTokens: 3_000, cacheReadTokens: 59_400, model: 'deepseek-chat', provider: 'deepseek' },
    ]
    const hotToolItems: ActiveToolResultItem[] = [
      { toolName: 'read_file', targetSummary: 'src/rollup.ts', estimatedTokens: 45_000, stayedTurns: 2 },
    ]

    const snap = computeSessionContextHealth({
      sessionId: 's-t1',
      computedAt: 1_700_000_000_000,
      lastSeq: 12,
      isStreamingStale: false,
      currency: 'CNY',
      pricingReliable: true,
      sessionTotalCost: 0.09,
      failedRetryCost: 0,
      activeRates: DEEPSEEK_CNY_RATES,
      composition: makeComposition({
        activeTokens: 62_400,
        buckets: {
          systemAndToolsDefTokens: 12_600,
          conversationAndInjectedTokens: 4_800,
          activeReasoningTokens: 0,
          toolCallsAndResultsTokens: 45_000,
        },
      }),
      mainTurns: turns,
      activeToolItems: hotToolItems,
      compactions: [],
    })

    expect(snap.axes.locality.steadyTurnCount).toBe(3)
    expect(snap.axes.locality.recentAvgPrefixRetention).not.toBeNull()
    expect(snap.axes.locality.recentAvgPrefixRetention!).toBeGreaterThanOrEqual(0.98)
    expect(snap.axes.rot.staleDragCost).toBe(0)
    expect(snap.axes.rot.topStaleItems).toEqual([])
    expect(snap.materialityGateApplied).toBe(true)
    expect(snap.triggerReason).toBe('healthy')
    expect(snap.level).toBe('ok')
  })

  it('fixes cacheWrite spread, orthogonal staleDragCost, low-pressure page-fault multiplier, and unpriced materiality gate', () => {
    // 1. Anthropic-like cacheWrite premium must be billed even when curr.inputTokens > 0.
    const claudeRates: ContextHealthUnitRates = {
      inputPerM: 3.0,
      outputPerM: 15.0,
      cacheReadPerM: 0.3,
      cacheWritePerM: 3.75,
    }
    const cwSnap = computeSessionContextHealth({
      sessionId: 's-cw',
      computedAt: 1_700_000_000_000,
      lastSeq: 10,
      isStreamingStale: false,
      currency: 'USD',
      pricingReliable: true,
      sessionTotalCost: 1.0,
      failedRetryCost: 0,
      activeRates: claudeRates,
      composition: makeComposition({ activeTokens: 120_000 }),
      mainTurns: [
        { promptTokens: 100_000, inputTokens: 100_000, cacheReadTokens: 0, model: 'claude-sonnet', provider: 'anthropic' },
        // 100K missed: 80K rewritten via cacheWrite (spread 3.45/M) + 20K plain input (spread 2.70/M)
        // => (80_000 * 3.45 + 20_000 * 2.70) / 1M = 0.276 + 0.054 = 0.33
        { promptTokens: 120_000, inputTokens: 40_000, cacheReadTokens: 0, cacheWriteTokens: 80_000, model: 'claude-sonnet', provider: 'anthropic' },
      ],
      activeToolItems: [
        // 50K over-age for 4 requests at baseline cacheReadPerM (0.3/M) = 0.06 (no double-count of miss spread).
        { toolName: 'read_file', targetSummary: 'src/old.ts', estimatedTokens: 50_000, stayedTurns: 7 },
      ],
      compactions: [],
    })
    expect(cwSnap.axes.locality.cacheWasteCost!).toBeCloseTo(0.33, 5)
    expect(cwSnap.axes.rot.staleDragCost!).toBeCloseTo(0.06, 5)
    expect(cwSnap.avoidableWaste.total!).toBeCloseTo(0.39, 5)

    // 2. Low-pressure page fault (20% full) + locality warn must NOT trigger "context almost full" multiplier.
    const lowPressureFault = computeSessionContextHealth({
      sessionId: 's-low-fault',
      computedAt: 1_700_000_000_000,
      lastSeq: 20,
      isStreamingStale: false,
      currency: 'CNY',
      pricingReliable: true,
      sessionTotalCost: 100,
      failedRetryCost: 0,
      activeRates: DEEPSEEK_CNY_RATES,
      composition: makeComposition({
        contextWindow: 1_000_000,
        compactionTriggerTokens: 800_000,
        activeTokens: 160_000, // U_eff = 0.20 (well below 0.75)
      }),
      mainTurns: [
        { promptTokens: 100_000, inputTokens: 100_000, cacheReadTokens: 0, model: 'deepseek-chat', provider: 'deepseek' },
        { promptTokens: 110_000, inputTokens: 48_000, cacheReadTokens: 62_000, model: 'deepseek-chat', provider: 'deepseek' },
      ],
      activeToolItems: [],
      compactions: [
        {
          attemptId: 'compaction:s-low-fault:5',
          beforePromptTokens: 200_000,
          afterPromptTokens: 60_000,
          subsequentTurns: 2,
          compactionCallCost: 0.05,
          cacheReadUnitPricePerM: 0.2,
          preReadFiles: ['src/a.ts', 'src/b.ts'],
          postReadFiles: ['src/a.ts', 'src/b.ts'],
        },
      ],
    })
    expect(lowPressureFault.axes.pressure.level).toBe('warn')
    expect(lowPressureFault.axes.locality.level).toBe('warn')
    expect(lowPressureFault.level).toBe('warn')
    expect(lowPressureFault.triggerReason).toBe('compaction-page-fault')

    // 3. Unpriced short session with severe structural rot (>= 65%) must NOT be silenced by materiality gate.
    const unpricedSevere = computeSessionContextHealth({
      sessionId: 's-unpriced-severe',
      computedAt: 1_700_000_000_000,
      lastSeq: 12,
      isStreamingStale: false,
      currency: null,
      pricingReliable: false,
      sessionTotalCost: null,
      failedRetryCost: null,
      activeRates: null,
      composition: makeComposition({
        contextWindow: 1_000_000,
        compactionTriggerTokens: 800_000,
        activeTokens: 100_000, // U_eff = 0.125 < 0.40
      }),
      mainTurns: [
        { promptTokens: 50_000, inputTokens: 50_000, cacheReadTokens: 0, model: 'local-unpriced' },
        { promptTokens: 100_000, inputTokens: 52_000, cacheReadTokens: 48_000, model: 'local-unpriced' },
      ],
      activeToolItems: [
        { toolName: 'read_file', targetSummary: 'src/huge.ts', estimatedTokens: 70_000, stayedTurns: 8 }, // rotRatio = 0.70 -> critical
      ],
      compactions: [],
    })
    expect(unpricedSevere.materialityGateApplied).toBe(false)
    expect(unpricedSevere.level).toBe('critical')
    expect(unpricedSevere.triggerReason).toBe('axis-rot')
  })

  it('T1b: excludes >5 min idle TTL cache expiry from prefix-locality waste while still catching back-to-back misses', () => {
    const t0 = 1_700_000_000_000
    // Turn 2 arrives 6 minutes after Turn 1 and misses cache (natural server TTL expiry -> ignored);
    // Turn 3 arrives 30s after Turn 2 and hits 98% of prefix -> locality stays healthy with ~0 waste.
    const idleExpiryTurns: ContextHealthTurnSample[] = [
      { time: t0, promptTokens: 100_000, inputTokens: 100_000, cacheReadTokens: 0, model: 'deepseek-chat', provider: 'deepseek' },
      { time: t0 + 6 * 60_000, promptTokens: 105_000, inputTokens: 105_000, cacheReadTokens: 0, model: 'deepseek-chat', provider: 'deepseek' },
      { time: t0 + 6 * 60_000 + 30_000, promptTokens: 110_000, inputTokens: 7_100, cacheReadTokens: 102_900, model: 'deepseek-chat', provider: 'deepseek' },
    ]
    const idleSnap = computeSessionContextHealth({
      sessionId: 's-idle-ttl',
      computedAt: t0 + 7 * 60_000,
      lastSeq: 10,
      isStreamingStale: false,
      currency: 'CNY',
      pricingReliable: true,
      sessionTotalCost: 0.4,
      failedRetryCost: 0,
      activeRates: DEEPSEEK_CNY_RATES,
      composition: makeComposition({ activeTokens: 110_000 }),
      mainTurns: idleExpiryTurns,
      activeToolItems: [],
      compactions: [],
    })
    expect(idleSnap.axes.locality.steadyTurnCount).toBe(1)
    expect(idleSnap.axes.locality.recentAvgPrefixRetention!).toBeCloseTo(0.98, 2)
    expect(idleSnap.axes.locality.cacheWasteCost!).toBeLessThan(0.01)
    expect(idleSnap.axes.locality.level).toBe('ok')

    // Back-to-back turn (30s gap) dropping cache to 0% IS counted as real prefix instability.
    const rapidMissTurns: ContextHealthTurnSample[] = [
      { time: t0, promptTokens: 100_000, inputTokens: 100_000, cacheReadTokens: 0, model: 'deepseek-chat', provider: 'deepseek' },
      { time: t0 + 30_000, promptTokens: 105_000, inputTokens: 105_000, cacheReadTokens: 0, model: 'deepseek-chat', provider: 'deepseek' },
    ]
    const rapidSnap = computeSessionContextHealth({
      sessionId: 's-rapid-miss',
      computedAt: t0 + 60_000,
      lastSeq: 10,
      isStreamingStale: false,
      currency: 'CNY',
      pricingReliable: true,
      sessionTotalCost: 0.4,
      failedRetryCost: 0,
      activeRates: DEEPSEEK_CNY_RATES,
      composition: makeComposition({ activeTokens: 105_000 }),
      mainTurns: rapidMissTurns,
      activeToolItems: [],
      compactions: [],
    })
    expect(rapidSnap.axes.locality.steadyTurnCount).toBe(1)
    expect(rapidSnap.axes.locality.recentAvgPrefixRetention).toBe(0)
    expect(rapidSnap.axes.locality.cacheWasteCost!).toBeCloseTo(0.18, 2)
    expect(rapidSnap.axes.locality.level).toBe('critical')
  })

  it('T2: over-age working-set rot (20 turns, 3 large tools stayed 9–14 turns, stable cache)', () => {
    // 20 stable turns with ~98% prefix retention so locality stays `ok`.
    const turns: ContextHealthTurnSample[] = []
    let prompt = 20_000
    for (let i = 0; i < 20; i += 1) {
      const prev = prompt
      prompt = 20_000 + i * 8_000
      const cacheRead = i === 0 ? 0 : Math.round(prev * 0.98)
      turns.push({
        promptTokens: prompt,
        inputTokens: Math.max(0, prompt - cacheRead),
        cacheReadTokens: cacheRead,
        model: 'deepseek-chat',
        provider: 'deepseek',
      })
    }

    // 4 over-age items (to verify staleCount + descending sort) + 1 hot item (stayed 2 <= default tau=3, exempt).
    const activeToolItems: ActiveToolResultItem[] = [
      { toolName: 'grep', targetSummary: 'packages/compaction', estimatedTokens: 19_200, stayedTurns: 9 }, // overAge 6
      { toolName: 'read_file', targetSummary: 'src/client/dashboard.tsx', estimatedTokens: 42_100, stayedTurns: 14 }, // overAge 11
      { toolName: 'bash', targetSummary: 'pnpm test --run (stdout)', estimatedTokens: 28_400, stayedTurns: 11 }, // overAge 8
      { toolName: 'read_file', targetSummary: 'src/small-old.ts', estimatedTokens: 2_000, stayedTurns: 8 }, // overAge 5
      { toolName: 'read_file', targetSummary: 'src/hot-working-file.ts', estimatedTokens: 25_000, stayedTurns: 2 }, // hot <= 3
    ]

    const snap = computeSessionContextHealth({
      sessionId: 's-t2',
      computedAt: 1_700_000_000_000,
      lastSeq: 80,
      isStreamingStale: false,
      currency: 'CNY',
      pricingReliable: true,
      sessionTotalCost: 1.0,
      failedRetryCost: 0,
      activeRates: DEEPSEEK_CNY_RATES,
      composition: makeComposition({
        activeTokens: 168_400,
        buckets: {
          systemAndToolsDefTokens: 14_600,
          conversationAndInjectedTokens: 35_800,
          activeReasoningTokens: 6_400,
          toolCallsAndResultsTokens: 111_600,
        },
      }),
      mainTurns: turns,
      activeToolItems,
      compactions: [],
    })

    // staleTokens = 42_100 + 28_400 + 19_200 + 2_000 = 91_700 => rotRatio = 91_700 / 168_400 = 0.5445 (>= 0.45, < 0.65 => warn)
    expect(snap.axes.locality.level).toBe('ok')
    expect(snap.axes.pressure.level).toBe('ok')
    expect(snap.axes.rot.level).toBe('warn')
    expect(snap.axes.rot.staleCount).toBe(4)
    expect(snap.axes.rot.topStaleItems).toHaveLength(4)
    expect(snap.axes.rot.topStaleItems.map(item => item.overAgeTurns)).toEqual([11, 8, 6, 5])
    expect(snap.axes.rot.topStaleItems[0]!.targetSummary).toBe('src/client/dashboard.tsx')
    expect(snap.axes.rot.topStaleItems[0]!.dragCost!).toBeGreaterThan(snap.axes.rot.topStaleItems[1]!.dragCost!)
    expect(snap.axes.rot.topStaleItems[1]!.dragCost!).toBeGreaterThan(snap.axes.rot.topStaleItems[2]!.dragCost!)
    // Hot item (stayed 2 <= 3) must not appear in topStaleItems or staleTokens.
    expect(snap.axes.rot.staleTokens).toBe(91_700)
    expect(snap.level).toBe('warn')
    expect(snap.triggerReason).toBe('axis-rot')
  })

  it('T2b: evaluates working-set grace in real user conversation turns while pricing re-read cost by subsequent model requests', () => {
    // User turn 1: agent runs 15 tool-loop model steps — tool output stays hot (0 user turns elapsed <= tau=3).
    const eventsSameTurn: SessionEventLike[] = [
      { seq: 0, type: 'user/message', surfaceOp: 'append', data: { content: 'implement feature' } },
      { seq: 1, type: 'tool/call', data: { callId: 'c-hot', name: 'read_file', arguments: { path: 'src/hot.ts' } } },
      { seq: 2, type: 'tool/result', surfaceOp: 'append', data: { message: { source: { callId: 'c-hot' }, content: 'a'.repeat(16_000) } } },
    ]
    for (let i = 0; i < 15; i += 1) {
      eventsSameTurn.push({
        seq: 3 + i,
        type: 'assistant/message',
        surfaceOp: 'append',
        data: { message: { source: { model: 'deepseek-chat' } }, usage: { inputTokens: 20_000, outputTokens: 200 } },
      })
    }
    const factsHot = extractSessionContextFacts('sess-user-turn', eventsSameTurn, undefined, 3)
    expect(factsHot.activeToolItems).toHaveLength(1)
    expect(factsHot.activeToolItems[0]!.callId).toBe('c-hot')
    expect(factsHot.activeToolItems[0]!.stayedTurns).toBe(15)
    expect(factsHot.activeToolItems[0]!.stayedUserTurns).toBe(0)
    expect(factsHot.activeToolItems[0]!.overAgeRequests).toBeUndefined()

    const hotSnap = computeSessionContextHealth({
      sessionId: 'sess-user-turn',
      computedAt: 1_700_000_000_000,
      lastSeq: 17,
      isStreamingStale: false,
      currency: 'CNY',
      pricingReliable: true,
      sessionTotalCost: 0.5,
      failedRetryCost: 0,
      activeRates: DEEPSEEK_CNY_RATES,
      composition: makeComposition({ activeTokens: 40_000 }),
      mainTurns: [],
      activeToolItems: factsHot.activeToolItems,
      compactions: [],
    })
    expect(hotSnap.axes.rot.staleCount).toBe(0)
    expect(hotSnap.axes.rot.staleDragCost).toBe(0)

    // Now add 4 more user turns (turns 2, 3, 4, 5) with 2 requests in turns 2..4 and 6 requests in turn 5.
    // Turn 5 is the first turn past tau=3 (stayedUserTurns = 4 > 3), so overAgeRequests = 6 (not 15 + 6 + 6).
    const eventsAged = [...eventsSameTurn]
    let seq = eventsAged.length
    for (const [turnIdx, reqCount] of [[2, 2], [3, 2], [4, 2], [5, 6]] as const) {
      eventsAged.push({ seq: seq++, type: 'user/message', surfaceOp: 'append', data: { content: `follow-up ${turnIdx}` } })
      for (let r = 0; r < reqCount; r += 1) {
        eventsAged.push({
          seq: seq++,
          type: 'assistant/message',
          surfaceOp: 'append',
          data: { message: { source: { model: 'deepseek-chat' } }, usage: { inputTokens: 25_000, outputTokens: 200 } },
        })
      }
    }
    const factsAged = extractSessionContextFacts('sess-user-turn', eventsAged, undefined, 3)
    expect(factsAged.activeToolItems[0]!.stayedTurns).toBe(27)
    expect(factsAged.activeToolItems[0]!.stayedUserTurns).toBe(4)
    expect(factsAged.activeToolItems[0]!.overAgeRequests).toBe(6)
  })

  it('T3: high pressure (U_eff=0.80 warn) × cache instability (retention=0.62 warn) upgrades to critical', () => {
    const turns: ContextHealthTurnSample[] = [
      { promptTokens: 500_000, inputTokens: 500_000, cacheReadTokens: 0, model: 'claude-sonnet', provider: 'anthropic' },
    ]
    for (let i = 1; i <= 7; i += 1) {
      const prevPrompt = turns[i - 1]!.promptTokens
      const nextPrompt = prevPrompt + 20_000
      const cacheRead = Math.round(prevPrompt * 0.62)
      turns.push({
        promptTokens: nextPrompt,
        inputTokens: nextPrompt - cacheRead,
        cacheReadTokens: cacheRead,
        model: 'claude-sonnet',
        provider: 'anthropic',
      })
    }

    const snap = computeSessionContextHealth({
      sessionId: 's-t3',
      computedAt: 1_700_000_000_000,
      lastSeq: 50,
      isStreamingStale: false,
      currency: 'CNY',
      pricingReliable: true,
      // Keep sessionTotalCost high enough so cacheWasteShare < 0.25 (locality stays 'warn', not already 'critical').
      sessionTotalCost: 100,
      failedRetryCost: 0,
      activeRates: DEEPSEEK_CNY_RATES,
      composition: makeComposition({
        contextWindow: 1_000_000,
        compactionTriggerTokens: 800_000,
        activeTokens: 640_000, // U_eff = 640_000 / 800_000 = 0.80 -> warn
      }),
      mainTurns: turns,
      activeToolItems: [],
      compactions: [],
    })

    expect(snap.axes.pressure.effectivePressure).toBeCloseTo(0.80, 4)
    expect(snap.axes.pressure.level).toBe('warn')
    expect(snap.axes.locality.recentAvgPrefixRetention).toBeCloseTo(0.62, 2)
    expect(snap.axes.locality.level).toBe('warn')
    expect(snap.level).toBe('critical')
    expect(snap.triggerReason).toBe('multiplier-pressure-x-locality')
  })

  it('T4: compaction break-even N_be economics (50K light >= 12 turns vs 300K heavy <= 5 turns)', () => {
    const light = computeSessionContextHealth({
      sessionId: 's-t4-light',
      computedAt: 1_700_000_000_000,
      lastSeq: 10,
      isStreamingStale: false,
      currency: 'CNY',
      pricingReliable: true,
      sessionTotalCost: 0.2,
      failedRetryCost: 0,
      activeRates: DEEPSEEK_CNY_RATES,
      composition: makeComposition({
        activeTokens: 50_000,
        buckets: {
          systemAndToolsDefTokens: 14_000,
          conversationAndInjectedTokens: 16_000,
          activeReasoningTokens: 0,
          toolCallsAndResultsTokens: 20_000,
        },
      }),
      mainTurns: [],
      activeToolItems: [],
      compactions: [],
    })

    const heavy = computeSessionContextHealth({
      sessionId: 's-t4-heavy',
      computedAt: 1_700_000_000_000,
      lastSeq: 60,
      isStreamingStale: false,
      currency: 'CNY',
      pricingReliable: true,
      sessionTotalCost: 5.0,
      failedRetryCost: 0,
      activeRates: DEEPSEEK_CNY_RATES,
      composition: makeComposition({
        activeTokens: 300_000,
        buckets: {
          systemAndToolsDefTokens: 14_000,
          conversationAndInjectedTokens: 66_000,
          activeReasoningTokens: 10_000,
          toolCallsAndResultsTokens: 210_000,
        },
      }),
      mainTurns: [],
      activeToolItems: [],
      compactions: [],
    })

    expect(light.economics.breakEvenTurns).not.toBeNull()
    expect(heavy.economics.breakEvenTurns).not.toBeNull()
    expect(light.economics.breakEvenTurns!).toBeGreaterThanOrEqual(12)
    expect(heavy.economics.breakEvenTurns!).toBeLessThanOrEqual(5)
    expect(light.economics.breakEvenBreakdown?.retainRatioSource).toBe('default-basic')
    expect(heavy.economics.breakEvenBreakdown?.retainRatioSource).toBe('default-basic')

    // Post-compaction light session (33K with 15K fixed system/tools): historical 5% ratio must NOT
    // predict shrinking below system+tools + summary output (e.g. 33K -> 1.6K).
    const postCompactLight = computeSessionContextHealth({
      sessionId: 's-t4-floor',
      computedAt: 1_700_000_000_000,
      lastSeq: 60,
      isStreamingStale: false,
      currency: 'CNY',
      pricingReliable: true,
      sessionTotalCost: 3.3,
      failedRetryCost: 0,
      activeRates: DEEPSEEK_CNY_RATES,
      composition: makeComposition({
        activeTokens: 33_000,
        buckets: {
          systemAndToolsDefTokens: 15_000,
          conversationAndInjectedTokens: 5_000,
          activeReasoningTokens: 900,
          toolCallsAndResultsTokens: 12_100,
        },
      }),
      mainTurns: [],
      activeToolItems: [],
      compactions: [
        {
          attemptId: 'compaction:s-t4-floor:40',
          beforePromptTokens: 400_000,
          afterPromptTokens: 20_000,
          subsequentTurns: 5,
          compactionCallCost: 0.1,
          cacheReadUnitPricePerM: 0.2,
          summaryOutputTokens: 2_000,
        },
      ],
    })
    expect(postCompactLight.economics.breakEvenBreakdown?.estimatedPostTokens).toBeGreaterThanOrEqual(17_000)
    expect(postCompactLight.economics.breakEvenTurns!).toBeGreaterThanOrEqual(15)
  })

  it('T5: compaction real ROI (positive vs negative) and working-set page-fault detection', () => {
    const compactions: CompactionEventSample[] = [
      {
        attemptId: 'compaction:s-t5:20',
        beforePromptTokens: 210_000,
        afterPromptTokens: 68_000, // dropped 142_000
        subsequentTurns: 18,
        compactionCallCost: 0.13,
        cacheReadUnitPricePerM: 0.77,
        preReadFiles: ['src/old.ts'],
        postReadFiles: ['src/brand-new.ts'],
      },
      {
        attemptId: 'compaction:s-t5:45',
        beforePromptTokens: 78_000,
        afterPromptTokens: 34_000, // dropped 44_000
        subsequentTurns: 2,
        compactionCallCost: 0.08,
        cacheReadUnitPricePerM: 0.20,
        preReadFiles: ['./src/rollup.ts', 'src\\pricing.ts', 'src/other.ts'],
        postReadFiles: ['src/rollup.ts', 'src/pricing.ts', 'src/rollup.ts'], // duplicate should be deduped to 2
      },
    ]

    const snap = computeSessionContextHealth({
      sessionId: 's-t5',
      computedAt: 1_700_000_000_000,
      lastSeq: 55,
      isStreamingStale: false,
      currency: 'CNY',
      pricingReliable: true,
      sessionTotalCost: 2.5,
      failedRetryCost: 0,
      activeRates: DEEPSEEK_CNY_RATES,
      composition: makeComposition({ activeTokens: 58_000 }),
      mainTurns: [],
      activeToolItems: [],
      compactions,
    })

    expect(snap.compactionRois).toHaveLength(2)
    // Positive compaction: 142K * 18 * 0.77 / 1M - 0.13 = 1.96812 - 0.13 = 1.83812
    expect(snap.compactionRois[0]!.droppedTokens).toBe(142_000)
    expect(snap.compactionRois[0]!.netSavings).toBeCloseTo(1.83812, 4)
    expect(snap.compactionRois[0]!.workingSetPageFaultFiles).toEqual([])

    // Negative compaction: 44K * 2 * 0.20 / 1M - 0.08 = 0.0176 - 0.08 = -0.0624
    expect(snap.compactionRois[1]!.droppedTokens).toBe(44_000)
    expect(snap.compactionRois[1]!.netSavings).toBeCloseTo(-0.0624, 4)
    expect(snap.compactionRois[1]!.workingSetPageFaultFiles).toEqual(['src/rollup.ts', 'src/pricing.ts'])
    // Page fault >= 2 triggers pressure warn and bypasses materiality gate.
    expect(snap.axes.pressure.latestCompactionPageFaults).toBe(2)
    expect(snap.axes.pressure.level).toBe('warn')
    expect(snap.materialityGateApplied).toBe(false)
    expect(snap.level).toBe('warn')
    expect(snap.triggerReason).toBe('compaction-page-fault')
  })

  it('T6: unpriced model graceful degradation (null monetary fields, no NaN, structural diagnostics intact)', () => {
    const turns: ContextHealthTurnSample[] = [
      { promptTokens: 40_000, inputTokens: 40_000, cacheReadTokens: 0, model: 'custom-unpriced' },
    ]
    for (let i = 1; i <= 8; i += 1) {
      turns.push({
        promptTokens: 50_000 + i * 15_000,
        inputTokens: 15_000,
        cacheReadTokens: Math.round(turns[i - 1]!.promptTokens * 0.92),
        model: 'custom-unpriced',
      })
    }

    const snap = computeSessionContextHealth({
      sessionId: 's-t6',
      computedAt: 1_700_000_000_000,
      lastSeq: 30,
      isStreamingStale: false,
      currency: null,
      pricingReliable: false,
      sessionTotalCost: null,
      failedRetryCost: null,
      activeRates: null,
      composition: makeComposition({
        contextWindow: 200_000,
        compactionTriggerTokens: 150_000,
        activeTokens: 120_000, // U_eff = 0.80 -> warn
      }),
      mainTurns: turns,
      activeToolItems: [
        { toolName: 'read_file', targetSummary: 'src/big.ts', estimatedTokens: 60_000, stayedTurns: 10 }, // rotRatio 0.50 -> warn
      ],
      compactions: [
        {
          attemptId: 'compaction:s-t6:5',
          beforePromptTokens: 100_000,
          afterPromptTokens: 40_000,
          subsequentTurns: 4,
          compactionCallCost: null,
          cacheReadUnitPricePerM: null,
          preReadFiles: ['a.ts'],
          postReadFiles: ['b.ts'],
        },
      ],
    })

    expect(snap.pricingReliable).toBe(false)
    expect(snap.currency).toBeNull()
    expect(snap.avoidableWaste.total).toBeNull()
    expect(snap.avoidableWaste.shareOfSessionCost).toBeNull()
    expect(snap.avoidableWaste.cacheWasteCost).toBeNull()
    expect(snap.avoidableWaste.staleDragCost).toBeNull()
    expect(snap.avoidableWaste.failedRetryCost).toBeNull()
    expect(snap.economics.turnFloorCost).toBeNull()
    expect(snap.economics.breakEvenTurns).toBeNull()
    expect(snap.axes.locality.cacheWasteCost).toBeNull()
    expect(snap.axes.rot.staleDragCost).toBeNull()
    expect(snap.axes.rot.staleTaxRatio).toBeNull()
    expect(snap.axes.rot.topStaleItems[0]!.dragCost).toBeNull()
    expect(snap.compactionRois[0]!.netSavings).toBeNull()

    // Structural metrics and health verdict still work cleanly without any NaN.
    expect(JSON.stringify(snap)).not.toContain('NaN')
    expect(snap.axes.pressure.effectivePressure).toBeCloseTo(0.80, 4)
    expect(snap.axes.rot.rotRatio).toBeCloseTo(0.50, 4)
    expect(snap.axes.rot.staleCount).toBe(1)
    expect(snap.axes.rot.topStaleItems[0]!.overAgeTurns).toBe(7)
    expect(snap.axes.locality.recentAvgPrefixRetention).toBeCloseTo(0.92, 2)
    expect(snap.level).toBe('warn')
  })
})

describe('T7: Rollup 6-scalar persistence contract & host integration', () => {
  it('T7: persists only the 6 ContextHealthRollupSummary scalars to sessions.json and rollup.json without any tool body', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-context-health-t7-'))
    const secretToolBody = 'SECRET_RAW_TOOL_OUTPUT_BODY_NEVER_PERSIST_987654321'

    // Seed cloud pricing mirror for deepseek-chat.
    await writeFile(join(dir, PRICING_CCSA_FILE), JSON.stringify({
      version: 1,
      updatedAt: 1_700_000_000,
      currency: 'RMB',
      usdExchangeRate: 7,
      models: [{
        modelId: 'deepseek-chat',
        inputCostPerMillion: 2,
        outputCostPerMillion: 8,
        cacheReadCostPerMillion: 0.2,
        cacheCreationCostPerMillion: 2,
      }],
    }), 'utf8')

    // Seed an existing rollup.json so patchRollupContextHealth updates it too.
    const baseRollup: RollupFile = {
      upto: '2026-01-01',
      ...summarizeRecords([]),
    }
    await writeRollup(dir, baseRollup)

    const meta = new SessionMetaStore(dir)
    const events: SessionEventLike[] = [
      {
        seq: 0,
        type: 'request/header',
        time: 1_700_000_000_000,
        data: { header: { config: { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 8192 }, tools: [] } },
      },
      {
        seq: 1,
        type: 'tool/call',
        time: 1_700_000_001_000,
        data: { callId: 'call-1', name: 'read_file', arguments: { path: 'src/secret.ts' } },
      },
      {
        seq: 2,
        type: 'tool/result',
        time: 1_700_000_002_000,
        surfaceOp: 'append',
        data: { callId: 'call-1', name: 'read_file', content: secretToolBody.repeat(200) },
      },
    ]
    // Append 10 main assistant turns so the tool result ages past tau=6.
    const records: UsageRecord[] = []
    for (let i = 0; i < 10; i += 1) {
      const seq = 3 + i
      const time = 1_700_000_003_000 + i * 1000
      const promptTokens = 30_000 + i * 2_000
      const cacheReadTokens = i === 0 ? 0 : Math.round((promptTokens - 2_000) * 0.95)
      const inputTokens = promptTokens - cacheReadTokens
      events.push({
        seq,
        type: 'assistant/message',
        time,
        surfaceOp: 'append',
        data: {
          message: { id: `m-${i}`, source: { provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: 'ok' }] },
          usage: { inputTokens, outputTokens: 500, cacheReadTokens },
        },
      })
      records.push({
        requestId: `m-${i}`,
        time,
        sessionId: 'sess-t7',
        model: 'deepseek-chat',
        provider: 'deepseek',
        usage: { inputTokens, outputTokens: 500, cacheReadTokens },
      })
    }

    const fakeSession = {
      id: 'sess-t7',
      seq: events.length,
      eventAt: (i: number) => events[i],
      requestHeader: () => ({ config: { maxTokens: 8192 } }),
    } as unknown as Session

    const fakeCtx = {
      sessions: { list: () => [fakeSession] },
      get: (name: string) => {
        if (name === 'tokenMeter') {
          return {
            contextPressure: () => ({ pressureTokens: 48_000, contextWindow: 128_000 }),
          }
        }
        return undefined
      },
    } as unknown as Context

    const service = new ContextHealthService({
      ctx: fakeCtx,
      currentDir: () => dir,
      currentMeta: () => meta,
      currency: () => 'CNY',
      config: () => undefined,
      isSessionStreaming: () => false,
    })

    const snap = await service.onSessionSettled(fakeSession, records)
    expect(snap).toBeDefined()
    expect(snap!.composition.source).toBe('official-projection')
    expect(snap!.axes.rot.topStaleItems[0]?.callId).toBe('call-1')
    expect(snap!.axes.rot.topStaleItems[0]?.seq).toBe(1)
    expect(snap!.axes.rot.topStaleItems[0]?.targetSummary).toBe('src/secret.ts')

    // Verify sessions.json persists strictly the whitelisted lightweight scalars and zero tool body / file path.
    const sessionsRaw = await readFile(join(dir, 'sessions.json'), 'utf8')
    expect(sessionsRaw).not.toContain(secretToolBody)
    expect(sessionsRaw).not.toContain('src/secret.ts')
    const metaIndex = await meta.read()
    const savedMetaHealth = metaIndex['sess-t7']?.contextHealth
    expect(savedMetaHealth).toBeDefined()
    expect(Object.keys(savedMetaHealth!).sort()).toEqual([
      'activeContextTokens',
      'avoidableWaste',
      'cacheWasteCost',
      'contextWindow',
      'currency',
      'effectivePressure',
      'failedRetryCost',
      'healthLevel',
      'latestCompactionPageFaults',
      'modelTrail',
      'oldToolRatio',
      'peakContextTokens',
      'prefixRetention',
      'pricingReliable',
      'scannedAt',
      'staleDragCost',
      'toolAttribution',
      'triggerReason',
      'version',
    ])
    expect(savedMetaHealth!.peakContextTokens).toBe(48_000)

    // Verify rollup.json also persists strictly the whitelisted scalars and zero tool body / file path.
    const rollupRaw = await readFile(join(dir, 'rollup.json'), 'utf8')
    expect(rollupRaw).not.toContain(secretToolBody)
    expect(rollupRaw).not.toContain('src/secret.ts')
    const loadedRollup = await readRollup(dir)
    const savedRollupHealth = loadedRollup?.contextHealthBySession?.['sess-t7']
    expect(savedRollupHealth).toEqual(savedMetaHealth)
  })

  it('extractSessionContextFacts tracks post-compaction surface, page-fault files, and stats route fields=session wiring', async () => {
    const events: SessionEventLike[] = [
      { seq: 0, type: 'tool/call', data: { callId: 'c1', name: 'read_file', arguments: { path: 'src/a.ts' } } },
      { seq: 1, type: 'tool/result', surfaceOp: 'append', data: { callId: 'c1', name: 'read_file', content: 'x'.repeat(4000) } },
      { seq: 2, type: 'assistant/message', surfaceOp: 'append', data: { message: { source: { model: 'deepseek-chat' } }, usage: { inputTokens: 80_000, outputTokens: 200 } } },
      { seq: 3, type: 'compaction/summary', data: { shadowedTokenCount: 45_000, usage: { inputTokens: 80_000, outputTokens: 1_500 } } },
      { seq: 4, type: 'user/message', surfaceOp: { startSeq: 1, endSeq: 2 }, data: { content: 'summary' } },
      { seq: 5, type: 'compaction/end', data: { compactionId: 'cmp-1' } },
      { seq: 6, type: 'assistant/message', surfaceOp: 'append', data: { message: { source: { model: 'deepseek-chat' } }, usage: { inputTokens: 35_000, outputTokens: 300 } } },
      { seq: 7, type: 'tool/call', data: { callId: 'c2', name: 'read_file', arguments: { path: './src/a.ts' } } },
      { seq: 8, type: 'tool/result', surfaceOp: 'append', data: { callId: 'c2', name: 'read_file', content: 'y'.repeat(800) } },
    ]

    const facts = extractSessionContextFacts('s-extract', events)
    expect(facts.lastSeq).toBe(8)
    // Pre-compaction tool/result (seq 1) is shadowed and excluded; only post-compaction seq 8 remains.
    expect(facts.activeToolItems).toHaveLength(1)
    expect(facts.activeToolItems[0]?.targetSummary).toBe('src/a.ts')
    expect(facts.compactions).toHaveLength(1)
    expect(facts.compactions[0]?.attemptId).toBe('compaction:s-extract:3')
    expect(facts.compactions[0]?.preReadFiles).toContain('src/a.ts')
    expect(facts.compactions[0]?.postReadFiles).toContain('src/a.ts')

    // Verify stats-route attaches contextHealth ONLY on fields=session (not chip or whole).
    const dir = await mkdtemp(join(tmpdir(), 'dsh-context-health-route-'))
    const stubSnapshot: SessionContextHealthSnapshot = computeSessionContextHealth({
      sessionId: 's-route',
      computedAt: 1_700_000_000_000,
      lastSeq: 8,
      isStreamingStale: false,
      currency: 'CNY',
      pricingReliable: true,
      sessionTotalCost: 1,
      failedRetryCost: 0,
      activeRates: DEEPSEEK_CNY_RATES,
      composition: makeComposition({ activeTokens: 50_000 }),
      mainTurns: [],
      activeToolItems: [],
      compactions: [],
    })
    const route = createStatsRoute(() => dir, {
      contextHealth: async () => stubSnapshot,
    })

    const invoke = async (url: string): Promise<Record<string, unknown>> => {
      let body = ''
      const res = {
        writeHead: () => res,
        end: (chunk?: string) => { if (chunk !== undefined) body += chunk },
      } as unknown as ServerResponse
      await route.handler({ method: 'GET', url, headers: {} } as unknown as IncomingMessage, res)
      return JSON.parse(body) as Record<string, unknown>
    }

    const sessionPayload = await invoke('/token-usage/stats?root=s-route&fields=session')
    expect(sessionPayload.contextHealth).toEqual(stubSnapshot)

    const chipPayload = await invoke('/token-usage/stats?root=s-route&fields=chip')
    expect(chipPayload.contextHealth).toBeUndefined()

    const wholePayload = await invoke('/token-usage/stats')
    expect(wholePayload.contextHealth).toBeUndefined()

    // Verify contextHealthEnabled Beta gate: when false, both session contextHealth and
    // whole contextHealthOverview (+ row contextHealth) are omitted without invoking compute.
    const metaStore = new SessionMetaStore(dir)
    await metaStore.upsert('s-route', {
      contextHealth: {
        peakContextTokens: 80_000,
        avoidableWaste: 1.2,
        prefixRetention: 0.7,
        staleDragCost: 0.8,
        effectivePressure: 0.65,
        healthLevel: 'warn',
      },
    })
    let enabledFlag = false
    const computeSpy = vi.fn(async () => stubSnapshot)
    const gatedRoute = createStatsRoute(() => dir, {
      contextHealthEnabled: () => enabledFlag,
      contextHealth: computeSpy,
    })
    const invokeGated = async (url: string): Promise<Record<string, unknown>> => {
      let body = ''
      const res = {
        writeHead: () => res,
        end: (chunk?: string) => { if (chunk !== undefined) body += chunk },
      } as unknown as ServerResponse
      await gatedRoute.handler({ method: 'GET', url, headers: {} } as unknown as IncomingMessage, res)
      return JSON.parse(body) as Record<string, unknown>
    }

    const gatedSessionOff = await invokeGated('/token-usage/stats?root=s-route&fields=session')
    expect(gatedSessionOff.contextHealth).toBeUndefined()
    expect(computeSpy).not.toHaveBeenCalled()
    const gatedWholeOff = await invokeGated('/token-usage/stats')
    expect(gatedWholeOff.contextHealthOverview).toBeUndefined()
    expect((gatedWholeOff.sessionRows as Array<{ contextHealth?: unknown }> | undefined)?.every(r => r.contextHealth === undefined)).toBe(true)

    enabledFlag = true
    const gatedSessionOn = await invokeGated('/token-usage/stats?root=s-route&fields=session')
    expect(gatedSessionOn.contextHealth).toEqual(stubSnapshot)
    expect(computeSpy).toHaveBeenCalledTimes(1)
    const gatedWholeOn = await invokeGated('/token-usage/stats')
    expect(gatedWholeOn.contextHealthOverview).toBeDefined()
  })

  it('filters injected user/messages, preserves pruned tool age, splits assistant buckets by block, reads sessionProjections.snapshot, and serializes concurrent rollup patches', async () => {
    // 1. Injected user/message (non-'user' source.kind) must NOT increment userTurnCount;
    //    single-node tool/result prune replacement must preserve original enteredUserTurn;
    //    assistant/message with thinking + text + tool-call splits into all three buckets;
    //    compaction/prune marks the following assistant/message id in postRewriteRequestIds.
    const events: SessionEventLike[] = [
      { seq: 0, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'start' }] } },
      { seq: 1, type: 'tool/call', data: { callId: 'c-old', name: 'read_file', arguments: '{"path":"src/work.ts"}' } },
      { seq: 2, type: 'tool/result', surfaceOp: 'append', data: { message: { role: 'tool', source: { kind: 'tool', callId: 'c-old' }, content: [{ type: 'text', text: 'x'.repeat(2000) }] } } },
      // 5 synthetic injected user/messages in the same turn must NOT age out c-old.
      { seq: 3, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: 'AGENTS.md' }] } },
      { seq: 4, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'file-change' }, content: [{ type: 'text', text: 'changed' }] } },
      { seq: 5, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'skill' }, content: [{ type: 'text', text: 'skill' }] } },
      { seq: 6, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'schedule' }, content: [{ type: 'text', text: 'cron' }] } },
      {
        seq: 7,
        type: 'assistant/message',
        surfaceOp: 'append',
        data: {
          message: {
            id: 'm-1',
            source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
            content: [
              { type: 'thinking', text: 't'.repeat(800) },
              { type: 'text', text: 'a'.repeat(400) },
              { type: 'tool-call', id: 'c-2', name: 'grep', arguments: { pattern: 'foo' } },
            ],
          },
          usage: { inputTokens: 20_000, outputTokens: 300 },
        },
      },
      // Add 4 genuine human turns so c-old ages past tau=3.
      { seq: 8, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'u2' }] } },
      { seq: 9, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'u3' }] } },
      { seq: 10, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'u4' }] } },
      { seq: 11, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'u5' }] } },
      // Tool-result pruner shrinks seq 2 in place: must preserve enteredUserTurn=1 and flag next assistant message.
      { seq: 12, type: 'compaction/prune', data: { shadowedRange: { start: 2, end: 2 }, shadowedSeqs: [2], shadowedTokenCount: 400 } },
      { seq: 13, type: 'tool/result', surfaceOp: { startSeq: 2, endSeq: 2 }, data: { message: { role: 'tool', source: { kind: 'tool', callId: 'c-old' }, content: [{ type: 'text', text: 'x'.repeat(200) }] } } },
      {
        seq: 14,
        type: 'assistant/message',
        surfaceOp: 'append',
        data: {
          message: { id: 'm-post-prune', source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: 'done' }] },
          usage: { inputTokens: 18_000, outputTokens: 100, cacheReadTokens: 0 },
        },
      },
    ]

    const facts = extractSessionContextFacts('s-host-fixes', events, undefined, 3)
    expect(facts.activeToolItems).toHaveLength(1)
    // 5 total real user turns (seqs 0, 8, 9, 10, 11); injected seqs 3..6 ignored; prune at seq 13 kept enteredUserTurn=1.
    expect(facts.activeToolItems[0]?.stayedUserTurns).toBe(4)
    expect(facts.activeToolItems[0]?.stayedTurns).toBe(2)
    expect(facts.postRewriteRequestIds.has('m-post-prune')).toBe(true)
    expect(facts.postRewriteRequestIds.has('m-1')).toBe(false)
    // Assistant message at seq 7 contributed to all three buckets (not winner-takes-all).
    expect(facts.heuristicBuckets.activeReasoningTokens).toBeGreaterThan(0)
    expect(facts.heuristicBuckets.conversationAndInjectedTokens).toBeGreaterThan(0)
    expect(facts.heuristicBuckets.toolCallsAndResultsTokens).toBeGreaterThan(0)

    // 2. Host `sessionProjections.snapshot(session, keys).values` is read for projectedTokens & contextBreakdown,
    //    and config changes invalidate the LRU cache.
    const dir = await mkdtemp(join(tmpdir(), 'dsh-context-health-fixes-'))
    await writeFile(join(dir, PRICING_CCSA_FILE), JSON.stringify({
      version: 1,
      updatedAt: 1_700_000_000,
      currency: 'RMB',
      usdExchangeRate: 7,
      models: [{
        modelId: 'deepseek-chat',
        inputCostPerMillion: 2,
        outputCostPerMillion: 8,
        cacheReadCostPerMillion: 0.2,
        cacheCreationCostPerMillion: 2,
      }],
    }), 'utf8')
    await writeRollup(dir, { upto: '2026-01-01', ...summarizeRecords([]) })

    let graceTurns = 3
    const fakeSession = {
      id: 's-host-fixes',
      seq: events.length,
      eventAt: (i: number) => events[i],
      requestHeader: () => ({ config: { maxTokens: 8192 } }),
    } as unknown as Session

    const fakeCtx = {
      sessions: { list: () => [fakeSession] },
      get: (name: string) => {
        if (name === 'tokenMeter') {
          return {
            contextPressure: () => ({ pressureTokens: 80_000, contextWindow: 200_000 }),
          }
        }
        if (name === 'sessionProjections') {
          return {
            snapshot: () => ({
              asOfSeq: events.length - 1,
              values: {
                contextPressure: { pressureTokens: 80_000, projectedTokens: 42_000, contextWindow: 200_000 },
                contextBreakdown: { systemTokens: 8_000, toolsTokens: 4_000, messageTokens: 30_000 },
              },
            }),
          }
        }
        return undefined
      },
    } as unknown as Context

    const service = new ContextHealthService({
      ctx: fakeCtx,
      currentDir: () => dir,
      currentMeta: () => new SessionMetaStore(dir),
      currency: () => 'CNY',
      config: () => ({ workingSetGraceTurns: graceTurns }),
      isSessionStreaming: () => false,
    })

    const records: UsageRecord[] = [
      { requestId: 'm-1', time: 1_700_000_001_000, sessionId: 's-host-fixes', model: 'deepseek-chat', provider: 'deepseek', usage: { inputTokens: 20_000, outputTokens: 300, cacheReadTokens: 0 } },
      { requestId: 'm-post-prune', time: 1_700_000_010_000, sessionId: 's-host-fixes', model: 'deepseek-chat', provider: 'deepseek', usage: { inputTokens: 18_000, outputTokens: 100, cacheReadTokens: 0 } },
    ]
    const snap1 = await service.onSessionSettled(fakeSession, records)
    expect(snap1).toBeDefined()
    // Read projectedTokens (42K) instead of stale pressureTokens (80K), and official system+tools (12K).
    expect(snap1!.composition.activeTokens).toBe(42_000)
    expect(snap1!.composition.buckets.systemAndToolsDefTokens).toBe(12_000)
    // m-post-prune was exempt from steady locality check due to compaction/prune.
    expect(snap1!.axes.locality.steadyTurnCount).toBe(0)
    expect(snap1!.axes.rot.staleCount).toBe(1)

    // Changing workingSetGraceTurns to 5 must invalidate LRU cache and treat stayedUserTurns=4 as hot.
    graceTurns = 5
    const snap2 = await service.onSessionSettled(fakeSession, records)
    expect(snap2!.axes.rot.graceTurnsTau).toBe(5)
    expect(snap2!.axes.rot.staleCount).toBe(0)

    // 3. Concurrent patchRollupContextHealth writes across sessions must serialize without lost updates.
    await Promise.all([
      patchRollupContextHealth(dir, 'sess-a', { peakContextTokens: 10_000, avoidableWaste: 0.1, prefixRetention: 0.9, staleDragCost: 0.02, effectivePressure: 0.2, healthLevel: 'ok' }),
      patchRollupContextHealth(dir, 'sess-b', { peakContextTokens: 20_000, avoidableWaste: 0.2, prefixRetention: 0.8, staleDragCost: 0.05, effectivePressure: 0.4, healthLevel: 'warn' }),
      patchRollupContextHealth(dir, 'sess-c', { peakContextTokens: 30_000, avoidableWaste: 0.3, prefixRetention: 0.7, staleDragCost: 0.08, effectivePressure: 0.6, healthLevel: 'critical' }),
    ])
    const finalRollup = await readRollup(dir)
    expect(finalRollup?.contextHealthBySession?.['sess-a']?.peakContextTokens).toBe(10_000)
    expect(finalRollup?.contextHealthBySession?.['sess-b']?.peakContextTokens).toBe(20_000)
    expect(finalRollup?.contextHealthBySession?.['sess-c']?.peakContextTokens).toBe(30_000)
  })

  it('skips subagent settlement, bypasses streaming LRU on compaction/end, guards NaN trigger inputs, and ignores 0 over-age requests', async () => {
    // 1. computeCompactionTriggerTokens rejects NaN/non-positive values cleanly.
    expect(computeCompactionTriggerTokens({ contextWindow: Number.NaN })).toBe(1)
    expect(computeCompactionTriggerTokens({
      contextWindow: 128_000,
      thresholdRatio: Number.NaN,
      headroomTokens: Number.NaN,
      outputReserveTokens: Number.NaN,
    })).toBe(128_000 - 65_536)

    // 2. When a tool output just crossed graceUserTurns on user/message before any model request ran,
    //    overAgeRequests is 0 and staleDragCost stays 0 (not inflated to 1 request).
    const beforeReqFacts = extractSessionContextFacts('s-zero-req', [
      { seq: 0, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: 'u1' } },
      { seq: 1, type: 'tool/call', data: { callId: 'c1', name: 'read_file', arguments: { path: 'src/x.ts' } } },
      { seq: 2, type: 'tool/result', surfaceOp: 'append', data: { callId: 'c1', name: 'read_file', content: 'x'.repeat(2000) } },
      { seq: 3, type: 'assistant/message', surfaceOp: 'append', data: { message: { source: { model: 'deepseek-chat' } }, usage: { inputTokens: 10_000, outputTokens: 200 } } },
      { seq: 4, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: 'u2' } },
      { seq: 5, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: 'u3' } },
      { seq: 6, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: 'u4' } },
      { seq: 7, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: 'u5' } },
    ])
    expect(beforeReqFacts.activeToolItems[0]?.overAgeRequests).toBe(0)
    const zeroOverAgeSnap = computeSessionContextHealth({
      sessionId: 's-zero-req',
      computedAt: 1_700_000_000_000,
      lastSeq: beforeReqFacts.lastSeq,
      isStreamingStale: false,
      currency: 'CNY',
      pricingReliable: true,
      sessionTotalCost: 0.1,
      failedRetryCost: 0,
      activeRates: DEEPSEEK_CNY_RATES,
      composition: makeComposition({ activeTokens: 20_000 }),
      mainTurns: [],
      activeToolItems: beforeReqFacts.activeToolItems,
      compactions: [],
    })
    expect(zeroOverAgeSnap.axes.rot.staleCount).toBe(0)

    // 3. Subagent settlement skips computation/persistence, while root compaction/end settlement
    //    bypasses streaming LRU shortcut even when recordCount stays unchanged.
    const dir = await mkdtemp(join(tmpdir(), 'dsh-context-health-settle-'))
    const meta = new SessionMetaStore(dir)
    const rootEvents: SessionEventLike[] = [
      { seq: 0, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: 'hi' } },
      { seq: 1, type: 'tool/call', data: { callId: 'c1', name: 'read_file', arguments: { path: 'src/big.ts' } } },
      { seq: 2, type: 'tool/result', surfaceOp: 'append', data: { callId: 'c1', name: 'read_file', content: 'z'.repeat(8000) } },
      { seq: 3, type: 'assistant/message', surfaceOp: 'append', data: { message: { id: 'm1', source: { model: 'deepseek-chat' } }, usage: { inputTokens: 80_000, outputTokens: 500 } } },
    ]
    const subSession = {
      id: 'sub-skip',
      header: { origin: 'subagent', parentSession: 'root-settle' },
      snapshotEvents: () => rootEvents,
    } as unknown as Session
    const rootSession = {
      id: 'root-settle',
      header: { origin: 'user' },
      snapshotEvents: () => rootEvents,
    } as unknown as Session

    const service = new ContextHealthService({
      ctx: { sessions: { list: () => [subSession, rootSession] }, get: () => undefined } as unknown as Context,
      currentDir: () => dir,
      currentMeta: () => meta,
      currency: () => 'CNY',
      config: () => undefined,
      isSessionStreaming: () => true,
    })

    const records: UsageRecord[] = [
      { requestId: 'm1', time: 1_700_000_001_000, sessionId: 'root-settle', model: 'deepseek-chat', provider: 'deepseek', usage: { inputTokens: 80_000, outputTokens: 500 } },
    ]
    expect(await service.onSessionSettled(subSession, records)).toBeUndefined()
    expect((await meta.read())['sub-skip']).toBeUndefined()

    const preCompaction = await service.onSessionSettled(rootSession, records)
    expect(preCompaction?.compactionRois).toHaveLength(0)

    // Append compaction events without changing root UsageRecord count while streaming flag is true.
    rootEvents.push(
      { seq: 4, type: 'compaction/summary', data: { shadowedTokenCount: 60_000, usage: { inputTokens: 80_000, outputTokens: 1_000 } } },
      { seq: 5, type: 'user/message', surfaceOp: { startSeq: 0, endSeq: 3 }, data: { content: 'summary' } },
      { seq: 6, type: 'compaction/end', data: { compactionId: 'cmp-live' } },
    )
    const postCompaction = await service.onSessionSettled(rootSession, records)
    expect(postCompaction?.compactionRois).toHaveLength(1)
  })

  it('resolves compaction policies across live Agent scope, Preset Loader entries, and Host fallback with cache invalidation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-context-health-presets-'))
    const meta = new SessionMetaStore(dir)
    const events: SessionEventLike[] = [
      { seq: 0, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: 'hi' } },
      {
        seq: 1,
        type: 'request/context',
        data: { provider: 'magpie-responses', model: 'grok/grok-4.7', contextWindow: 256_000 },
      },
      {
        seq: 2,
        type: 'request/header',
        data: { header: { config: { provider: 'magpie-responses', model: 'grok/grok-4.7', maxTokens: 32_000 } } },
      },
      {
        seq: 3,
        type: 'assistant/message',
        surfaceOp: 'append',
        data: {
          message: { id: 'm1', source: { kind: 'model', provider: 'magpie-responses', model: 'grok/grok-4.7' } },
          usage: { inputTokens: 19_000, outputTokens: 200 },
        },
      },
    ]
    const records: UsageRecord[] = [
      { requestId: 'm1', time: 1_700_000_001_000, sessionId: 'sess-preset', model: 'grok/grok-4.7', provider: 'magpie-responses', usage: { inputTokens: 19_000, outputTokens: 200 } },
    ]
    const pricing = {
      available: true,
      fingerprint: 'p1',
      usdExchangeRate: 7,
      ratesForModel: () => undefined,
    } as const

    // 1. Live Agent's preset-isolated serviceFor overrides Host global compaction, and mutations invalidate LRU cache.
    let presetCompactionConfig: Record<string, unknown> = {
      thresholdRatio: 0.8,
      headroomTokens: 65_536,
    }
    const liveSession = {
      id: 'sess-preset',
      seq: events.length,
      header: { agentPreset: 'baiyun-developer' },
      eventAt: (i: number) => events[i],
      requestHeader: () => ({ config: { provider: 'magpie-responses', model: 'grok/grok-4.7', maxTokens: 32_000 } }),
    } as unknown as Session
    const liveAgent = { id: 'sess-preset', ctx: { get: () => undefined } }
    const ctxLive = {
      sessions: { list: () => [liveSession] },
      get: (name: string) => {
        if (name === 'agents') return { get: (id: string) => (id === 'sess-preset' ? liveAgent : undefined) }
        if (name === 'agentPresets') {
          return {
            serviceFor: (_agent: unknown, svc: string) => (svc === 'compaction' ? { config: presetCompactionConfig } : undefined),
          }
        }
        // Host global policy has a lower priority than preset-isolated serviceFor.
        if (name === 'compaction') return { config: { thresholdRatio: 0.7, headroomTokens: 65_536 } }
        return undefined
      },
    } as unknown as Context

    const serviceLive = new ContextHealthService({
      ctx: ctxLive,
      currentDir: () => dir,
      currentMeta: () => meta,
      currency: () => 'CNY',
      config: () => undefined,
      isSessionStreaming: () => false,
    })

    const snapDefault = await serviceLive.getSnapshot({
      sessionId: 'sess-preset',
      records,
      pricing,
      currency: 'CNY',
      costState: 'ready',
    })
    // 256,000 - 32,000 - 65,536 = 158,464
    expect(snapDefault?.composition.compactionTriggerTokens).toBe(158_464)
    expect(snapDefault?.composition.compactionThresholdRatio).toBe(0.8)

    // Update preset modelPolicies in-place without advancing lastSeq -> LRU must detect policyFingerprint change.
    presetCompactionConfig = {
      thresholdRatio: 0.8,
      headroomTokens: 65_536,
      retainRatio: 0.16,
      modelPolicies: [
        {
          provider: 'magpie-responses',
          model: 'grok/grok-4.7',
          thresholdRatio: 0.95,
          headroomTokens: 0,
          retainTokens: 2_048,
        },
      ],
    }
    const snapUpdated = await serviceLive.getSnapshot({
      sessionId: 'sess-preset',
      records,
      pricing,
      currency: 'CNY',
      costState: 'ready',
    })
    // min(256,000 * 0.95, 256,000 - 32,000 - 0) = 224,000
    expect(snapUpdated?.composition.compactionTriggerTokens).toBe(224_000)
    expect(snapUpdated?.composition.compactionThresholdRatio).toBe(0.95)
    expect(snapUpdated?.composition.compactionHeadroomTokens).toBe(0)
    // retainTokens: 2048 overrides retainRatio: 0.16 -> estimatedPostTokens uses min(collapsible, 2048).
    expect(snapUpdated?.economics.breakEvenBreakdown?.estimatedPostTokens).toBeLessThan(20_000)

    // 2. Cold session (no live session/agent): persistence.open provides header.agentPreset and Loader provides nested preset config.
    const loaderEntries = [
      // Disabled Host row (as in web-app) must be ignored.
      {
        disabled: true,
        options: { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: { thresholdRatio: 0.5, headroomTokens: 1_000 } },
      },
      {
        disabled: false,
        options: {
          id: 'preset-standard',
          name: '@deepseek-ai/dsh-agent-preset',
          config: {
            id: 'standard',
            plugins: [
              {
                id: 'compaction',
                name: 'cordis:group',
                group: true,
                config: [
                  { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
                ],
              },
            ],
          },
        },
      },
      {
        disabled: false,
        options: {
          id: 'preset-baiyun-developer',
          name: '@deepseek-ai/dsh-agent-preset',
          config: {
            id: 'baiyun-developer',
            plugins: [
              {
                id: 'compaction',
                name: 'cordis:group',
                group: true,
                config: [
                  {
                    id: 'compaction-basic',
                    name: '@deepseek-ai/dsh-compaction-basic',
                    config: {
                      modelPolicies: [
                        { provider: 'magpie-responses', model: 'grok/grok-4.7', thresholdRatio: 0.95, headroomTokens: 0 },
                      ],
                    },
                  },
                ],
              },
            ],
          },
        },
      },
    ]

    let coldHeaderPreset = 'baiyun-developer'
    let coldEvents: SessionEventLike[] = [...events]
    const ctxCold = {
      sessions: { list: () => [] },
      sessionPersistence: {
        open: async () => ({
          header: { agentPreset: coldHeaderPreset },
          read: async () => ({ events: coldEvents }),
          close: async () => {},
        }),
      },
      get: (name: string) => {
        if (name === 'loader') return { entries: () => loaderEntries }
        if (name === 'agentPresets') return { defaultId: 'standard' }
        return undefined
      },
    } as unknown as Context

    const serviceCold = new ContextHealthService({
      ctx: ctxCold,
      currentDir: () => dir,
      currentMeta: () => meta,
      currency: () => 'CNY',
      config: () => undefined,
      isSessionStreaming: () => false,
    })

    const coldBaiyun = await serviceCold.getSnapshot({
      sessionId: 'sess-preset',
      records,
      pricing,
      currency: 'CNY',
      costState: 'ready',
    })
    expect(coldBaiyun?.composition.compactionTriggerTokens).toBe(224_000)

    // `agent-preset/selected` event overrides initial header.agentPreset.
    serviceCold.clear()
    coldEvents = [
      { seq: 0, type: 'agent-preset/selected', data: { agentPreset: 'standard' } },
      ...events.map(ev => ({ ...ev, seq: ev.seq + 1 })),
    ]
    const coldSwitched = await serviceCold.getSnapshot({
      sessionId: 'sess-preset',
      records,
      pricing,
      currency: 'CNY',
      costState: 'ready',
    })
    expect(coldSwitched?.composition.compactionTriggerTokens).toBe(158_464)

    // 3. Historical evaluator honors `agentPreset` and latest event route even when record omits provider.
    const bareRecords: UsageRecord[] = [
      { requestId: 'm1', time: 1_700_000_001_000, sessionId: 'sess-hist', model: 'grok/grok-4.7', usage: { inputTokens: 19_000, outputTokens: 200 } },
    ]
    const histRollup = serviceCold.evaluateHistoricalSession({
      sessionId: 'sess-hist',
      events,
      records: bareRecords,
      pricing,
      currency: 'CNY',
      costState: 'ready',
      agentPreset: 'baiyun-developer',
    })
    expect(histRollup).not.toBeNull()
    expect(histRollup!.effectivePressure).toBeCloseTo(19_000 / 224_000, 3)

    // 4. When sessionRecords still hold an old model while requestHeader already switched to grok/grok-4.7, route follows requestHeader.
    coldHeaderPreset = 'baiyun-developer'
    const switchedHeaderSession = {
      id: 'sess-switch',
      seq: events.length,
      header: { agentPreset: 'baiyun-developer' },
      eventAt: (i: number) => events[i],
      requestHeader: () => ({ config: { provider: 'magpie-responses', model: 'grok/grok-4.7', maxTokens: 32_000 } }),
    } as unknown as Session
    const oldRecords: UsageRecord[] = [
      { requestId: 'm0', time: 1_700_000_000_000, sessionId: 'sess-switch', model: 'other-model', provider: 'other-provider', usage: { inputTokens: 19_000, outputTokens: 200 } },
    ]
    const serviceSwitched = new ContextHealthService({
      ctx: {
        sessions: { list: () => [switchedHeaderSession] },
        get: (name: string) => (name === 'loader' ? { entries: () => loaderEntries } : undefined),
      } as unknown as Context,
      currentDir: () => dir,
      currentMeta: () => meta,
      currency: () => 'CNY',
      config: () => undefined,
      isSessionStreaming: () => false,
    })
    const switchedSnap = await serviceSwitched.getSnapshot({
      sessionId: 'sess-switch',
      records: oldRecords,
      pricing,
      currency: 'CNY',
      costState: 'ready',
    })
    expect(switchedSnap?.composition.compactionTriggerTokens).toBe(224_000)
  })

  it('explainCompactionTriggerTokens returns exact breakdown across ratio, budget, equal, and small-window safeguard branches', () => {
    const budgetWins = explainCompactionTriggerTokens({
      contextWindow: 1_048_576,
      thresholdRatio: 0.8,
      outputReserveTokens: 384_000,
      headroomTokens: 65_536,
    })
    expect(budgetWins).toMatchObject({
      windowTokens: 1_048_576,
      thresholdRatio: 0.8,
      outputReserveTokens: 384_000,
      headroomTokens: 65_536,
      ratioLimit: 838_860,
      remainingBudget: 599_040,
      usedSmallWindowSafeguard: false,
      winningBranch: 'budget',
      effectiveTriggerTokens: 599_040,
    })

    const ratioWins = explainCompactionTriggerTokens({
      contextWindow: 1_048_576,
      thresholdRatio: 0.8,
      outputReserveTokens: 8_192,
      headroomTokens: 65_536,
    })
    expect(ratioWins).toMatchObject({
      ratioLimit: 838_860,
      remainingBudget: 974_848,
      usedSmallWindowSafeguard: false,
      winningBranch: 'ratio',
      effectiveTriggerTokens: 838_860,
    })

    const equalBranch = explainCompactionTriggerTokens({
      contextWindow: 200_000,
      thresholdRatio: 0.8,
      outputReserveTokens: 20_000,
      headroomTokens: 20_000,
    })
    expect(equalBranch.winningBranch).toBe('equal')
    expect(equalBranch.effectiveTriggerTokens).toBe(160_000)

    const safeguard = explainCompactionTriggerTokens({
      contextWindow: 128_000,
      thresholdRatio: 0.8,
      outputReserveTokens: 65_536,
      headroomTokens: 65_536,
    })
    expect(safeguard).toMatchObject({
      ratioLimit: 102_400,
      remainingBudget: -3_072,
      minSaneBudget: 19_200,
      usedSmallWindowSafeguard: true,
      winningBranch: 'safeguard',
      effectiveTriggerTokens: 102_400,
    })
  })
})

describe('R2-a: second-level context composition breakdown', () => {
  const SECRET_SYSTEM = 'SECRET_SYSTEM_PROMPT_BODY'
  const SECRET_TOOL = 'SECRET_TOOL_SCHEMA_DESC'
  const SECRET_AGENTS = 'SECRET_AGENTS_MD_BODY'
  const SECRET_SKILL = 'SECRET_SKILL_BODY'
  const SECRETS = [SECRET_SYSTEM, SECRET_TOOL, SECRET_AGENTS, SECRET_SKILL]

  /** The five conservation invariants, asserted on a served snapshot. */
  function expectSnapshotConservation(snapshot: SessionContextHealthSnapshot): void {
    const { activeTokens, buckets, breakdown } = snapshot.composition
    expect(breakdown).toBeDefined()
    const detail = breakdown!
    expect(buckets.systemAndToolsDefTokens)
      .toBe((buckets.systemPromptTokens ?? 0) + (buckets.toolsDefTokens ?? 0))
    expect(
      buckets.systemAndToolsDefTokens
      + buckets.conversationAndInjectedTokens
      + buckets.activeReasoningTokens
      + buckets.toolCallsAndResultsTokens,
    ).toBe(activeTokens)
    expect(detail.fixed.system.tokens).toBe(buckets.systemPromptTokens)
    if (detail.fixed.system.skillCatalogTokens !== undefined) {
      expect(detail.fixed.system.skillCatalogTokens).toBeGreaterThan(0)
      expect(detail.fixed.system.skillCatalogTokens).toBeLessThanOrEqual(detail.fixed.system.tokens)
    }
    expect(detail.fixed.tools.tokens).toBe(buckets.toolsDefTokens)
    if (detail.fixed.tools.totalCount > 0) {
      expect(detail.fixed.tools.groups.reduce((sum, group) => sum + group.tokens, 0))
        .toBe(detail.fixed.tools.tokens)
    }
    expect(detail.fixed.tools.topTools.length).toBeLessThanOrEqual(5)
    for (const tool of detail.fixed.tools.topTools) {
      expect(tool.tokens).toBeLessThanOrEqual(detail.fixed.tools.tokens)
    }
    expect(detail.dynamic.conversationTokens + detail.dynamic.injectedTokens + detail.dynamic.summaryTokens)
      .toBe(buckets.conversationAndInjectedTokens)
    expect(detail.dynamic.injectedByCategory.reduce((sum, item) => sum + item.tokens, 0))
      .toBe(detail.dynamic.injectedTokens)
  }

  function categoryOf(
    facts: ReturnType<typeof extractSessionContextFacts>,
    category: string,
  ): { count: number; tokens: number } | undefined {
    return facts.compositionFacts.dynamic.injectedByCategory.find(item => item.category === category)
  }

  it('classifies every dynamic category, keeps developer/message on implicit and explicit surfaces, and drops compacted nodes', () => {
    const events: SessionEventLike[] = [
      {
        seq: 0,
        type: 'request/header',
        data: {
          header: {
            config: { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 8_192 },
            tools: [
              { name: 'read', description: 'read a file' },
              { name: 'mcp__github__list_issues', description: 'list issues' },
            ],
          },
        },
      },
      {
        seq: 1,
        type: 'system/message',
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'system',
            source: {
              kind: 'system-prompt',
              sections: [
                { name: 'base', state: 'active', order: 0, contentIndex: 0 },
                { name: 'skill-catalog', state: 'active', order: 1, contentIndex: 1 },
              ],
            },
            content: [
              { type: 'text', text: 'base instructions' },
              { type: 'text', text: '<available_skills>catalog entries</available_skills>' },
            ],
          },
        },
      },
      { seq: 2, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } },
      { seq: 3, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'agent-instructions', form: 'instructions' }, content: [{ type: 'text', text: 'AGENTS.md body' }] } },
      { seq: 4, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'skill-catalog', form: 'catalog' }, content: [{ type: 'text', text: 'catalog' }] } },
      { seq: 5, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'skill-invocation', form: 'instructions' }, content: [{ type: 'text', text: 'skill body' }] } },
      { seq: 6, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'runtime-context', form: 'snapshot' }, content: [{ type: 'text', text: 'snapshot' }] } },
      { seq: 7, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'goal' }, content: [{ type: 'text', text: 'goal continuation' }] } },
      // Explicit surface op.
      { seq: 8, type: 'developer/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: { role: 'developer', content: [{ type: 'text', text: 'tool registry update' }] } } },
      // Implicit surface op (no `surfaceOp` at all) must still reach the surface.
      { seq: 9, type: 'developer/message', data: { turn: 1, step: 1, message: { role: 'developer', content: [{ type: 'text', text: 'implicit developer note' }] } } },
      {
        seq: 10,
        type: 'assistant/message',
        surfaceOp: 'append',
        data: {
          message: {
            id: 'm1',
            source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
            content: [{ type: 'thinking', text: 't'.repeat(400) }, { type: 'text', text: 'reply' }],
          },
          usage: { inputTokens: 20_000, outputTokens: 200 },
        },
      },
    ]

    const facts = extractSessionContextFacts('sess-r2a', events)
    // Backward-compatible first-level facts stay in place.
    expect(facts.heuristicBuckets.conversationAndInjectedTokens).toBeGreaterThan(0)
    expect(facts.heuristicBuckets.activeReasoningTokens).toBeGreaterThan(0)

    const dynamic = facts.compositionFacts.dynamic
    expect(dynamic.summaryCount).toBe(0)
    expect(dynamic.summaryTokens).toBe(0)
    expect(dynamic.conversationTokens).toBeGreaterThan(0)
    for (const category of ['agent-instructions', 'skill-catalog', 'skill-invocation', 'runtime-snapshot', 'notice-and-other']) {
      expect(categoryOf(facts, category)?.count).toBe(1)
      expect(categoryOf(facts, category)?.tokens).toBeGreaterThan(0)
    }
    expect(categoryOf(facts, 'developer')?.count).toBe(2)

    // System prompt detail: structured sections plus the in-prompt skill index.
    expect(facts.compositionFacts.system.sectionCount).toBe(2)
    expect(facts.compositionFacts.system.rawSkillCatalogTokens).toBeGreaterThan(0)
    expect(facts.compositionFacts.system.rawTokens).toBeGreaterThan(0)

    // Tool definitions: sanitized weights only, grouped by origin.
    expect(facts.compositionFacts.toolDefs).toHaveLength(2)
    expect(facts.compositionFacts.toolDefs.map(item => item.groupId).sort()).toEqual(['builtin', 'mcp:github'])

    // Compaction replaces the whole conversation window with one checkpoint node.
    const compacted = extractSessionContextFacts('sess-r2a', [
      ...events,
      { seq: 11, type: 'compaction/summary', data: { shadowedTokenCount: 12_000, usage: { inputTokens: 20_000, outputTokens: 900 } } },
      {
        seq: 12,
        type: 'user/message',
        surfaceOp: { startSeq: 2, endSeq: 7 },
        data: {
          role: 'user',
          source: { kind: 'compact-checkpoint', compactionId: 'cmp-1' },
          content: [{ type: 'text', text: 'compacted summary' }],
        },
      },
      { seq: 13, type: 'compaction/end', data: { compactionId: 'cmp-1' } },
    ])
    expect(compacted.compositionFacts.dynamic.summaryCount).toBe(1)
    expect(compacted.compositionFacts.dynamic.summaryTokens).toBeGreaterThan(0)
    // Every replaced injected node is gone; only the two developer messages survive.
    expect(compacted.compositionFacts.dynamic.injectedByCategory).toHaveLength(1)
    expect(categoryOf(compacted, 'developer')?.count).toBe(2)
    expect(compacted.compositionFacts.lastStaticShift).toEqual({
      reason: 'compaction',
      seq: 13,
      deltaTokens: -12_000,
    })
  })

  it('tracks tools-changed, system-changed, skill-injected, catalog and instructions shifts without cold-start noise', () => {
    const base: SessionEventLike[] = [
      { seq: 0, type: 'request/header', data: { header: { tools: [{ name: 'read' }] } } },
      { seq: 1, type: 'system/message', surfaceOp: 'append', data: { message: { role: 'system', content: [{ type: 'text', text: 'a'.repeat(4_000) }] } } },
      {
        seq: 2,
        type: 'user/message',
        surfaceOp: 'append',
        data: {
          source: {
            kind: 'skill-catalog',
            form: 'catalog',
            entries: [{ name: 'commit-style', description: 'desc'.repeat(500) }],
          },
          content: [{ type: 'text', text: 'catalog '.repeat(400) }],
        },
      },
      {
        seq: 3,
        type: 'user/message',
        surfaceOp: 'append',
        data: {
          source: {
            kind: 'agent-instructions',
            baseline: true,
            changes: [{ action: 'set', path: 'AGENTS.md' }],
          },
          content: [{ type: 'text', text: 'rules '.repeat(400) }],
        },
      },
      { seq: 4, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' }, content: 'hi' } },
      { seq: 5, type: 'request/header', data: { header: { tools: [{ name: 'read' }, { name: 'bash' }, { name: 'mcp__github__search' }] } } },
      { seq: 6, type: 'system/message', surfaceOp: 'append', data: { message: { role: 'system', content: [{ type: 'text', text: 'b'.repeat(8_000) }] } } },
      {
        seq: 7,
        type: 'user/message',
        surfaceOp: 'append',
        data: {
          source: { kind: 'skill-catalog', form: 'catalog', update: true, entries: [{ name: 'commit-style' }, { name: 'new-skill' }] },
          content: [{ type: 'text', text: 'catalog update' }],
        },
      },
      {
        seq: 8,
        type: 'user/message',
        surfaceOp: 'append',
        data: {
          source: { kind: 'agent-instructions', changes: [{ action: 'set', path: 'packages/sub/AGENTS.md' }] },
          content: [{ type: 'text', text: 'nested rules' }],
        },
      },
      {
        seq: 9,
        type: 'user/message',
        surfaceOp: 'append',
        data: {
          source: { kind: 'skill-invocation', name: 'oyw-commit-style' },
          content: [{ type: 'text', text: 's'.repeat(8_000) }],
        },
      },
    ]

    // Cold start: initial tools, system prompt, skill catalog and baseline AGENTS.md only set baselines.
    expect(extractSessionContextFacts('s-shift', base.slice(0, 5)).compositionFacts.lastStaticShift).toBeUndefined()
    expect(extractSessionContextFacts('s-shift', base.slice(0, 6)).compositionFacts.lastStaticShift).toMatchObject({
      reason: 'tools-changed',
      seq: 5,
      toolCountDelta: 2,
      items: expect.arrayContaining([
        expect.objectContaining({ action: 'add', label: 'bash' }),
        expect.objectContaining({ action: 'add', label: 'mcp__github__search' }),
      ]),
    })
    expect(extractSessionContextFacts('s-shift', base.slice(0, 7)).compositionFacts.lastStaticShift).toMatchObject({
      reason: 'system-changed',
      seq: 6,
    })
    expect(extractSessionContextFacts('s-shift', base.slice(0, 8)).compositionFacts.lastStaticShift).toMatchObject({
      reason: 'skill-catalog-changed',
      seq: 7,
      items: [{ action: 'add', label: 'new-skill' }],
    })
    expect(extractSessionContextFacts('s-shift', base.slice(0, 9)).compositionFacts.lastStaticShift).toMatchObject({
      reason: 'instructions-changed',
      seq: 8,
      items: [{ action: 'add', label: 'packages/sub/AGENTS.md' }],
    })
    const latest = extractSessionContextFacts('s-shift', base).compositionFacts.lastStaticShift
    expect(latest).toMatchObject({
      reason: 'skill-injected',
      seq: 9,
      items: [expect.objectContaining({ action: 'add', label: 'oyw-commit-style' })],
    })
    expect(latest!.deltaTokens).toBeGreaterThanOrEqual(500)
  })

  it('serves the breakdown on fields=session, keeps the persisted rollup untouched, and leaks no prompt / schema / file body', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-context-health-r2a-'))
    await writeFile(join(dir, PRICING_CCSA_FILE), JSON.stringify({
      version: 1,
      updatedAt: 1_700_000_000,
      currency: 'RMB',
      usdExchangeRate: 7,
      models: [{
        modelId: 'deepseek-chat',
        inputCostPerMillion: 2,
        outputCostPerMillion: 8,
        cacheReadCostPerMillion: 0.2,
        cacheCreationCostPerMillion: 2,
      }],
    }), 'utf8')
    await writeRollup(dir, { upto: '2026-01-01', ...summarizeRecords([]) })

    const time = 1_700_000_000_000
    const events: SessionEventLike[] = [
      {
        seq: 0,
        type: 'request/header',
        time,
        data: {
          header: {
            config: { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 8_192 },
            tools: [
              { name: 'read', description: SECRET_TOOL, parameters: { type: 'object', properties: { path: { type: 'string' } } } },
              { name: 'bash', description: SECRET_TOOL, parameters: { type: 'object' } },
              { name: 'glob', description: SECRET_TOOL, parameters: { type: 'object' } },
              { name: 'grep', description: SECRET_TOOL, parameters: { type: 'object' } },
              { name: 'skill', description: SECRET_TOOL, parameters: { type: 'object' } },
              { name: 'todo_write', description: SECRET_TOOL, parameters: { type: 'object' } },
              { name: 'mcp__github__list_issues', description: SECRET_TOOL, parameters: { type: 'object' } },
              { name: 'mcp__github__create_pr', description: SECRET_TOOL, parameters: { type: 'object' } },
              { name: 'mcp__linear__search', description: SECRET_TOOL, parameters: { type: 'object' } },
              { name: 'my_custom_tool', description: SECRET_TOOL, parameters: { type: 'object' } },
            ],
          },
        },
      },
      {
        seq: 1,
        type: 'system/message',
        time: time + 1_000,
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'system',
            source: {
              kind: 'system-prompt',
              sections: [
                { name: 'base', state: 'active', order: 0, contentIndex: 0 },
                { name: 'skill-catalog', state: 'active', order: 1, contentIndex: 1 },
              ],
            },
            content: [
              { type: 'text', text: SECRET_SYSTEM.repeat(40) },
              { type: 'text', text: `<available_skills>${SECRET_SKILL.repeat(40)}</available_skills>` },
            ],
          },
        },
      },
      { seq: 2, type: 'user/message', time: time + 2_000, surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } },
      { seq: 3, type: 'user/message', time: time + 3_000, surfaceOp: 'append', data: { role: 'user', source: { kind: 'agent-instructions', form: 'instructions' }, content: [{ type: 'text', text: SECRET_AGENTS.repeat(40) }] } },
      { seq: 4, type: 'user/message', time: time + 4_000, surfaceOp: 'append', data: { role: 'user', source: { kind: 'skill-catalog', form: 'catalog' }, content: [{ type: 'text', text: 'catalog entries' }] } },
      { seq: 5, type: 'user/message', time: time + 5_000, surfaceOp: 'append', data: { role: 'user', source: { kind: 'skill-invocation', form: 'instructions' }, content: [{ type: 'text', text: SECRET_SKILL.repeat(400) }] } },
      { seq: 6, type: 'user/message', time: time + 6_000, surfaceOp: 'append', data: { role: 'user', source: { kind: 'time-context', form: 'snapshot' }, content: [{ type: 'text', text: 'current time' }] } },
      { seq: 7, type: 'user/message', time: time + 7_000, surfaceOp: 'append', data: { role: 'user', source: { kind: 'im' }, content: [{ type: 'text', text: 'notice' }] } },
      { seq: 8, type: 'developer/message', time: time + 8_000, surfaceOp: 'append', data: { turn: 1, step: 1, message: { role: 'developer', content: [{ type: 'text', text: 'tool registry update' }] } } },
      { seq: 9, type: 'tool/call', time: time + 9_000, data: { callId: 'c1', name: 'read_file', arguments: { path: 'src/a.ts' } } },
      { seq: 10, type: 'tool/result', time: time + 10_000, surfaceOp: 'append', data: { callId: 'c1', name: 'read_file', content: 'x'.repeat(2_000) } },
      {
        seq: 11,
        type: 'assistant/message',
        time: time + 11_000,
        surfaceOp: 'append',
        data: {
          message: {
            id: 'm1',
            source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
            content: [{ type: 'thinking', text: 't'.repeat(400) }, { type: 'text', text: 'done' }],
          },
          usage: { inputTokens: 60_000, outputTokens: 500, cacheReadTokens: 0 },
        },
      },
    ]

    const fakeSession = {
      id: 'sess-r2a',
      seq: events.length,
      eventAt: (i: number) => events[i],
      requestHeader: () => ({ config: { maxTokens: 8_192 } }),
    } as unknown as Session

    const fakeCtx = {
      sessions: { list: () => [fakeSession] },
      get: (name: string) => {
        if (name === 'tokenMeter') {
          return { contextPressure: () => ({ pressureTokens: 60_000, contextWindow: 200_000 }) }
        }
        if (name === 'sessionProjections') {
          return {
            snapshot: () => ({
              asOfSeq: events.length - 1,
              values: {
                contextPressure: { pressureTokens: 60_000, projectedTokens: 60_000, contextWindow: 200_000 },
                contextBreakdown: { systemTokens: 9_000, toolsTokens: 5_000, messageTokens: 46_000 },
              },
            }),
          }
        }
        return undefined
      },
    } as unknown as Context

    const meta = new SessionMetaStore(dir)
    const service = new ContextHealthService({
      ctx: fakeCtx,
      currentDir: () => dir,
      currentMeta: () => meta,
      currency: () => 'CNY',
      config: () => undefined,
      isSessionStreaming: () => false,
    })
    const records: UsageRecord[] = [
      {
        requestId: 'm1',
        time: time + 11_000,
        sessionId: 'sess-r2a',
        model: 'deepseek-chat',
        provider: 'deepseek',
        usage: { inputTokens: 60_000, outputTokens: 500, cacheReadTokens: 0 },
      },
    ]

    const snapshot = await service.onSessionSettled(fakeSession, records)
    expect(snapshot).toBeDefined()
    const composition = snapshot!.composition
    expect(composition.activeTokens).toBe(60_000)
    expect(composition.breakdown?.staticBasis).toBe('official-projection')
    expect(composition.buckets.systemPromptTokens).toBe(9_000)
    expect(composition.buckets.toolsDefTokens).toBe(5_000)
    expect(composition.buckets.systemAndToolsDefTokens).toBe(14_000)
    expectSnapshotConservation(snapshot!)

    const tools = composition.breakdown!.fixed.tools
    expect(tools.totalCount).toBe(10)
    const groupById = new Map(tools.groups.map(group => [group.id, group]))
    expect(groupById.get('builtin')?.count).toBe(6)
    expect(groupById.get('mcp:github')?.count).toBe(2)
    expect(groupById.get('mcp:linear')?.count).toBe(1)
    expect(groupById.get('plugin')?.count).toBe(1)
    expect(tools.topTools).toHaveLength(5)

    expect(composition.breakdown!.fixed.system.sectionCount).toBe(2)
    expect(composition.breakdown!.fixed.system.skillCatalogTokens).toBeGreaterThan(0)
    expect(composition.breakdown!.dynamic.injectedByCategory.map(item => item.category).sort()).toEqual([
      'agent-instructions',
      'developer',
      'notice-and-other',
      'runtime-snapshot',
      'skill-catalog',
      'skill-invocation',
    ])
    expect(composition.breakdown!.dynamic.summaryCount).toBe(0)
    expect(composition.breakdown!.lastStaticShift).toMatchObject({ reason: 'skill-injected', seq: 5 })

    // Privacy red line: the whole served snapshot carries no prompt / schema / file body.
    const serialized = JSON.stringify(snapshot)
    for (const secret of SECRETS) expect(serialized).not.toContain(secret)

    // Persistence boundary: the rollup summary stays the untouched scalar shape.
    const savedHealth = (await meta.read())['sess-r2a']?.contextHealth
    expect(savedHealth).toBeDefined()
    expect(Object.keys(savedHealth!)).not.toContain('breakdown')
    expect(Object.keys(savedHealth!)).not.toContain('systemPromptTokens')
    const sessionsRaw = await readFile(join(dir, 'sessions.json'), 'utf8')
    const rollupRaw = await readFile(join(dir, 'rollup.json'), 'utf8')
    for (const secret of SECRETS) {
      expect(sessionsRaw).not.toContain(secret)
      expect(rollupRaw).not.toContain(secret)
    }

    // `fields=session` carries the breakdown; chip / whole reads still omit contextHealth.
    const route = createStatsRoute(() => dir, { contextHealth: async () => snapshot! })
    const invoke = async (url: string): Promise<Record<string, unknown>> => {
      let body = ''
      const res = {
        writeHead: () => res,
        end: (chunk?: string) => { if (chunk !== undefined) body += chunk },
      } as unknown as ServerResponse
      await route.handler({ method: 'GET', url, headers: {} } as unknown as IncomingMessage, res)
      return JSON.parse(body) as Record<string, unknown>
    }
    const sessionPayload = await invoke('/token-usage/stats?root=sess-r2a&fields=session')
    const served = sessionPayload.contextHealth as SessionContextHealthSnapshot
    expect(served.composition.breakdown).toEqual(composition.breakdown)
    expectSnapshotConservation(served)
    const chipPayload = await invoke('/token-usage/stats?root=sess-r2a&fields=chip')
    expect(chipPayload.contextHealth).toBeUndefined()
  })

  it('unifies dual-clock intra-turn step-age rot into UI context health while preserving short-session immunity', () => {
    const steadyTurns = Array.from({ length: 12 }, (_, idx) => ({
      time: 1_700_000_000_000 + idx * 10_000,
      promptTokens: 80_000 + idx * 5_000,
      inputTokens: 3_000,
      cacheReadTokens: 77_000 + idx * 5_000,
      model: 'deepseek-chat',
    }))

    // Single user turn (stayedUserTurns === 0), but 2 tool outputs lingered >= 10 steps and occupy 55% of active tokens.
    const warnSnap = computeSessionContextHealth({
      sessionId: 's-intra-turn-warn',
      computedAt: 1_700_000_200_000,
      lastSeq: 60,
      isStreamingStale: false,
      currency: 'CNY',
      pricingReliable: true,
      sessionTotalCost: 2.0,
      failedRetryCost: 0,
      activeRates: DEEPSEEK_CNY_RATES,
      composition: makeComposition({ activeTokens: 160_000, compactionTriggerTokens: 224_000 }),
      mainTurns: steadyTurns,
      activeToolItems: [
        { toolName: 'read_file', targetSummary: 'src/a.ts', estimatedTokens: 50_000, stayedTurns: 18, stayedUserTurns: 0, overAgeRequests: 0 },
        { toolName: 'read_file', targetSummary: 'src/b.ts', estimatedTokens: 38_000, stayedTurns: 12, stayedUserTurns: 0, overAgeRequests: 0 },
        { toolName: 'read_file', targetSummary: 'src/recent.ts', estimatedTokens: 20_000, stayedTurns: 4, stayedUserTurns: 0, overAgeRequests: 0 },
        { toolName: 'read_file', targetSummary: 'src/tiny.ts', estimatedTokens: 300, stayedTurns: 15, stayedUserTurns: 0, overAgeRequests: 0 },
      ],
      compactions: [],
    })
    expect(warnSnap.level).toBe('warn')
    expect(warnSnap.triggerReason).toBe('axis-rot')
    expect(warnSnap.axes.rot.level).toBe('warn')
    expect(warnSnap.axes.rot.basis).toBe('intra-turn')
    expect(warnSnap.axes.rot.intraTurnStepAgeTurns).toBe(10)
    expect(warnSnap.axes.rot.staleCount).toBe(2)
    expect(warnSnap.axes.rot.staleTokens).toBe(88_000)
    expect(warnSnap.axes.rot.rotRatio).toBeCloseTo(0.55, 4)
    expect(warnSnap.axes.rot.staleDragCost).not.toBeNull()
    expect(warnSnap.axes.rot.staleDragCost!).toBeGreaterThan(0)
    expect(warnSnap.axes.rot.topStaleItems.map(item => item.targetSummary)).toEqual(['src/a.ts', 'src/b.ts'])
    expect(warnSnap.axes.rot.topStaleItems[0]?.overAgeTurns).toBe(9)
    expect(warnSnap.axes.rot.topStaleItems[1]?.overAgeTurns).toBe(3)

    // Short-session immunity: a large recent file read 4 steps ago does not trigger intra-turn rot.
    const shortSnap = computeSessionContextHealth({
      sessionId: 's-short-hot-file',
      computedAt: 1_700_000_200_000,
      lastSeq: 12,
      isStreamingStale: false,
      currency: 'CNY',
      pricingReliable: true,
      sessionTotalCost: 0.2,
      failedRetryCost: 0,
      activeRates: DEEPSEEK_CNY_RATES,
      composition: makeComposition({ activeTokens: 60_000, compactionTriggerTokens: 224_000 }),
      mainTurns: steadyTurns.slice(0, 4),
      activeToolItems: [
        { toolName: 'read_file', targetSummary: 'src/hot.ts', estimatedTokens: 45_000, stayedTurns: 4, stayedUserTurns: 0, overAgeRequests: 0 },
      ],
      compactions: [],
    })
    expect(shortSnap.level).toBe('ok')
    expect(shortSnap.triggerReason).toBe('healthy')
    expect(shortSnap.axes.rot.basis).toBe('user-turn')
    expect(shortSnap.axes.rot.staleCount).toBe(0)
  })

  it('skips redundant readHostProjection calls on the liveSeq fast-path cache hit', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-context-health-fastpath-'))
    try {
      const meta = new SessionMetaStore(dir)
      const events: SessionEventLike[] = [
        { seq: 0, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: 'hi' } },
        {
          seq: 1,
          type: 'assistant/message',
          surfaceOp: 'append',
          data: {
            message: { id: 'm1', source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' } },
            usage: { inputTokens: 12_000, outputTokens: 200 },
          },
        },
      ]
      const records: UsageRecord[] = [
        { requestId: 'm1', time: 1_700_000_001_000, sessionId: 'sess-fast', model: 'deepseek-chat', provider: 'deepseek', usage: { inputTokens: 12_000, outputTokens: 200 } },
      ]
      const pricing = {
        available: true,
        fingerprint: 'p-fast',
        usdExchangeRate: 7,
        ratesForModel: () => undefined,
      } as const
      const liveSession = {
        id: 'sess-fast',
        seq: events.length,
        eventAt: (i: number) => events[i],
        requestHeader: () => ({ config: { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 8_192 } }),
      } as unknown as Session

      let pressureCalls = 0
      let snapshotCalls = 0
      const ctx = {
        sessions: { list: () => [liveSession] },
        get: (name: string) => {
          if (name === 'tokenMeter') {
            return {
              contextPressure: () => {
                pressureCalls += 1
                return { pressureTokens: 12_000, contextWindow: 128_000 }
              },
            }
          }
          if (name === 'sessionProjections') {
            return {
              snapshot: () => {
                snapshotCalls += 1
                return { asOfSeq: events.length - 1, values: {} }
              },
            }
          }
          return undefined
        },
      } as unknown as Context

      const service = new ContextHealthService({
        ctx,
        currentDir: () => dir,
        currentMeta: () => meta,
        currency: () => 'CNY',
        config: () => undefined,
        isSessionStreaming: () => false,
        // Fast-path cache test does not assert disk backfill; avoid racing fire-and-forget writes against temp dir cleanup.
        persistRollup: async () => {},
      })

      const first = await service.getSnapshot({
        sessionId: 'sess-fast',
        records,
        pricing,
        currency: 'CNY',
        costState: 'ready',
      })
      expect(first).toBeDefined()
      expect(pressureCalls).toBe(1)
      expect(snapshotCalls).toBe(1)

      // Same liveSeq, records, pricing, and compaction policy -> fast path skips readHostProjection.
      const second = await service.getSnapshot({
        sessionId: 'sess-fast',
        records,
        pricing,
        currency: 'CNY',
        costState: 'ready',
      })
      expect(second).toBeDefined()
      expect(pressureCalls).toBe(1)
      expect(snapshotCalls).toBe(1)
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('uses fitted per-(provider, model) missFromMs instead of hardcoded 5m TTL and gracefully falls back to 5m', () => {
    const baseTime = 1_770_000_000_000
    const MIN = 60_000
    const baseInput = {
      sessionId: 'sess-ttl',
      computedAt: baseTime + 11 * MIN,
      lastSeq: 10,
      isStreamingStale: false,
      currency: 'CNY' as const,
      pricingReliable: true,
      sessionTotalCost: 1.0,
      failedRetryCost: 0,
      activeRates: { inputPerM: 2, outputPerM: 8, cacheReadPerM: 0.2 },
      composition: {
        source: 'heuristic-fallback' as const,
        contextWindow: 128_000,
        activeTokens: 50_000,
        compactionTriggerTokens: 100_000,
        compactionHeadroomTokens: 28_000,
        outputReserveTokens: 8_192,
        buckets: {
          systemAndToolsDefTokens: 8_000,
          conversationAndInjectedTokens: 22_000,
          activeReasoningTokens: 5_000,
          toolCallsAndResultsTokens: 15_000,
        },
      },
      mainTurns: [
        { time: baseTime, promptTokens: 40_000, inputTokens: 40_000, cacheReadTokens: 0, provider: 'ds', model: 'deepseek-chat' },
        // 10-minute idle gap with a cache miss: >5m default (excluded), but <= 20m fitted TTL (counted as real instability)
        { time: baseTime + 10 * MIN, promptTokens: 45_000, inputTokens: 40_000, cacheReadTokens: 5_000, provider: 'ds', model: 'deepseek-chat' },
      ],
      activeToolItems: [],
      compactions: [],
    }

    // Fallback (no fitted threshold): 10m > default 5m -> excluded as natural TTL expiry
    const fallbackSnap = computeSessionContextHealth(baseInput)
    expect(fallbackSnap.axes.locality.steadyTurnCount).toBe(0)
    expect(fallbackSnap.axes.locality.cacheIdleExpiryMs).toBe(CACHE_IDLE_EXPIRY_MS)
    expect(fallbackSnap.axes.locality.cacheIdleExpirySource).toBe('default-5m')

    // Fitted 20m TTL: 10m <= 20m -> counted as a steady turn with low retention (5k/40k = 12.5%)
    const longTtlSnap = computeSessionContextHealth({
      ...baseInput,
      resolveCacheIdleExpiryMs: (provider, model) =>
        provider === 'ds' && model === 'deepseek-chat' ? 20 * MIN : undefined,
    })
    expect(longTtlSnap.axes.locality.steadyTurnCount).toBe(1)
    expect(longTtlSnap.axes.locality.recentAvgPrefixRetention).toBeCloseTo(0.125, 4)
    expect(longTtlSnap.axes.locality.cacheIdleExpiryMs).toBe(20 * MIN)
    expect(longTtlSnap.axes.locality.cacheIdleExpirySource).toBe('fitted')

    // Fitted 2m short TTL: a 3m gap is excluded as natural expiry even though 3m < default 5m
    const shortTtlSnap = computeSessionContextHealth({
      ...baseInput,
      mainTurns: [
        { time: baseTime, promptTokens: 40_000, inputTokens: 40_000, cacheReadTokens: 0, provider: 'relay', model: 'claude-sonnet-4' },
        { time: baseTime + 3 * MIN, promptTokens: 45_000, inputTokens: 40_000, cacheReadTokens: 5_000, provider: 'relay', model: 'claude-sonnet-4' },
      ],
      resolveCacheIdleExpiryMs: (provider, model) =>
        provider === 'relay' && model === 'claude-sonnet-4' ? 2 * MIN : undefined,
    })
    expect(shortTtlSnap.axes.locality.steadyTurnCount).toBe(0)
    expect(shortTtlSnap.axes.locality.cacheIdleExpiryMs).toBe(2 * MIN)
    expect(shortTtlSnap.axes.locality.cacheIdleExpirySource).toBe('fitted')
  })

  it('detects zero-loss compaction window when idle crosses fitted missFromMs and waives cache-rebuild penalty', () => {
    const baseTime = 1_770_000_000_000
    const MIN = 60_000
    const common = {
      sessionId: 'sess-painless',
      lastSeq: 12,
      isStreamingStale: false,
      currency: 'USD' as const,
      pricingReliable: true,
      sessionTotalCost: 2.0,
      failedRetryCost: 0,
      activeRates: { inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.3, cacheWritePerM: 3.75 },
      composition: {
        source: 'official-projection' as const,
        contextWindow: 200_000,
        activeTokens: 120_000,
        compactionTriggerTokens: 160_000,
        compactionHeadroomTokens: 32_768,
        outputReserveTokens: 8_192,
        buckets: {
          systemAndToolsDefTokens: 10_000,
          conversationAndInjectedTokens: 50_000,
          activeReasoningTokens: 10_000,
          toolCallsAndResultsTokens: 50_000,
        },
      },
      mainTurns: [
        { time: baseTime - 2 * MIN, promptTokens: 100_000, inputTokens: 10_000, cacheReadTokens: 90_000, provider: 'anthropic', model: 'claude-sonnet-4' },
        { time: baseTime, promptTokens: 120_000, inputTokens: 20_000, cacheReadTokens: 100_000, provider: 'anthropic', model: 'claude-sonnet-4' },
      ],
      activeToolItems: [],
      compactions: [],
      resolveCacheIdleExpiryMs: () => 15 * MIN,
    }

    // Still warm (idle 5m < fitted 15m): no zero-loss window, cache rebuild penalty included
    const warmSnap = computeSessionContextHealth({ ...common, computedAt: baseTime + 5 * MIN })
    expect(warmSnap.economics.painlessCompactionWindow).toBeUndefined()
    expect(warmSnap.economics.breakEvenBreakdown?.cachePenaltyWaived).toBeUndefined()

    // Idle 16m >= fitted 15m: zero-loss window active, rebuild penalty waived -> strictly lower CapEx and break-even
    const painlessSnap = computeSessionContextHealth({ ...common, computedAt: baseTime + 16 * MIN })
    expect(painlessSnap.economics.painlessCompactionWindow).toEqual({
      active: true,
      missFromMs: 15 * MIN,
      idleMs: 16 * MIN,
      lastTurnEndedAt: baseTime,
    })
    expect(painlessSnap.economics.breakEvenBreakdown?.cachePenaltyWaived).toBe(true)
    expect(painlessSnap.economics.breakEvenBreakdown!.estimatedCapex!).toBeLessThan(
      warmSnap.economics.breakEvenBreakdown!.estimatedCapex!,
    )
    expect(painlessSnap.economics.breakEvenTurns!).toBeLessThanOrEqual(warmSnap.economics.breakEvenTurns!)

    // Default 5m fallback (no fitted threshold) NEVER activates zero-loss window even after 30m idle
    const unfittedSnap = computeSessionContextHealth({
      ...common,
      computedAt: baseTime + 30 * MIN,
      resolveCacheIdleExpiryMs: () => undefined,
    })
    expect(unfittedSnap.economics.painlessCompactionWindow).toBeUndefined()

    // Streaming or just compacted sessions suppress zero-loss window
    const streamingSnap = computeSessionContextHealth({ ...common, computedAt: baseTime + 16 * MIN, isStreamingStale: true })
    expect(streamingSnap.economics.painlessCompactionWindow).toBeUndefined()
    const compactedSnap = computeSessionContextHealth({ ...common, computedAt: baseTime + 16 * MIN, lastEventWasCompaction: true })
    expect(compactedSnap.economics.painlessCompactionWindow).toBeUndefined()
  })

  it('keeps LRU cache hit on recently compacted idle sessions past fitted missFromMs without thrashing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-ctx-painless-lru-'))
    try {
      const meta = new SessionMetaStore(dir)
      const now = Date.now()
      const MIN = 60_000
      const events: SessionEventLike[] = [
        { seq: 0, time: now - 30 * MIN, type: 'user/message', data: { message: { content: 'hello' } } },
        {
          seq: 1,
          time: now - 29 * MIN,
          type: 'assistant/message',
          data: {
            message: { id: 'req-1', content: 'world', source: { model: 'deepseek-chat', provider: 'ds' } },
            usage: { inputTokens: 20_000, outputTokens: 500, cacheReadTokens: 0 },
          },
        },
        {
          seq: 2,
          time: now - 28 * MIN,
          type: 'compaction/end',
          data: {},
        },
      ]
      const records: UsageRecord[] = [
        {
          requestId: 'req-1',
          sessionId: 'sess-compacted-idle',
          time: now - 29 * MIN,
          provider: 'ds',
          model: 'deepseek-chat',
          usage: { inputTokens: 20_000, outputTokens: 500, cacheReadTokens: 0 },
        },
      ]
      const liveSession = {
        id: 'sess-compacted-idle',
        seq: events.length,
        eventAt: (idx: number) => events[idx],
        requestHeader: () => ({ config: { model: 'deepseek-chat', provider: 'ds', maxTokens: 8_192 } }),
      } as unknown as Session

      let pressureCalls = 0
      let snapshotCalls = 0
      const ctx = {
        sessions: { list: () => [liveSession] },
        get: (name: string) => {
          if (name === 'sessions') return { list: () => [liveSession] }
          if (name === 'tokenMeter') {
            return {
              contextPressure: () => {
                pressureCalls += 1
                return { pressureTokens: 12_000, contextWindow: 128_000 }
              },
            }
          }
          if (name === 'sessionProjections') {
            return {
              snapshot: () => {
                snapshotCalls += 1
                return { asOfSeq: events.length - 1, values: {} }
              },
            }
          }
          return undefined
        },
      } as unknown as Context

      const pricing = {
        available: true,
        fingerprint: 'fp-1',
        usdExchangeRate: 7.2,
        canonical: new Map<string, string>(),
        peakRules: [],
        models: [],
        providers: {},
        resolveModel: (m: string) => ({ modelId: m, status: 'matched' as const, strippedPrefix: false, candidates: [] }),
        ratesForModel: () => ({
          base: {
            inputPerMillion: 2,
            outputPerMillion: 8,
            cacheReadPerMillion: 0.2,
          },
          timeRules: [],
          contextTiers: [],
        }),
      }

      const service = new ContextHealthService({
        ctx,
        currentDir: () => dir,
        currentMeta: () => meta,
        currency: () => 'CNY',
        config: () => undefined,
        isSessionStreaming: () => false,
        persistRollup: async () => {},
        // Fitted 10m threshold; session has been idle 29m (> 10m) right after compaction/end.
        getCacheExpiryResolver: async () => () => 10 * MIN,
      })

      const first = await service.getSnapshot({
        sessionId: 'sess-compacted-idle',
        records,
        pricing: pricing as unknown as Parameters<ContextHealthService['getSnapshot']>[0]['pricing'],
        currency: 'CNY',
        costState: 'ready',
      })
      expect(first).toBeDefined()
      expect(first?.axes.locality.cacheIdleExpirySource).toBe('fitted')
      expect(first?.economics.painlessCompactionWindow).toBeUndefined()
      expect(pressureCalls).toBe(1)
      expect(snapshotCalls).toBe(1)

      // Repeat read MUST hit LRU cache instead of recomputing every time.
      const second = await service.getSnapshot({
        sessionId: 'sess-compacted-idle',
        records,
        pricing: pricing as unknown as Parameters<ContextHealthService['getSnapshot']>[0]['pricing'],
        currency: 'CNY',
        costState: 'ready',
      })
      expect(second).toBeDefined()
      expect(pressureCalls).toBe(1)
      expect(snapshotCalls).toBe(1)
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
