/**
 * Host & pure-logic test suite for Step 2A Global Context Health Summary:
 * - T1: Upgrade compatibility (legacy 6-scalar summaries, missing summaries -> unscanned,
 *       no forced full-scan on startup when metaSyncedAt already exists);
 * - T2: Single-pass history sync backfill (`syncHistory` evaluates non-subagent sessions
 *       in-memory, strips unknown/body fields physically, skips subagents, and isolates
 *       individual evaluation failures without aborting sync);
 * - T3: Unpriced model compatibility (abnormal unpriced sessions never zeroed or dropped,
 *       counted in `unpricedAbnormalCount` and surfaced in `abnormalSessions`);
 * - T4: Multi-currency separation (`CNY` and `USD` extra losses stay in independent buckets
 *       and are never summed together);
 * - T5: Deterministic 4-tier `sortSessionRowsByLoss` ordering (priced loss desc -> unpriced
 *       abnormal by severity & oldToolRatio -> scanned ok -> unscanned at bottom);
 * - Plus `getSnapshot` lazy backfill and `stats-route` pre-truncation global overview.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ContextHealthService } from '../src/context-health-service.ts'
import { coerceContextHealthRollupSummary, ROLLUP_AGGREGATE_FORMAT, writeRollup } from '../src/rollup.ts'
import { SessionMetaStore } from '../src/session-meta.ts'
import { buildGlobalContextHealthOverview, buildSessionRows, emptyTotals } from '../src/stats.ts'
import { autoSyncIfNeeded, syncHistory, type SyncLog, type SyncPersistence } from '../src/sync.ts'
import { markInitialized } from '../src/sync-state.ts'
import { PRICING_CCSA_FILE, readPricingContext } from '../src/pricing.ts'
import { sortSessionRowsByLoss } from '../src/wire.ts'
import type { ContextHealthRollupSummary, SessionUsageRow, UsageTotals } from '../src/wire.ts'
import type { UsageRecord } from '../src/usage-record.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-usage-step2a-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})

function makeTotals(overrides: Partial<UsageTotals> = {}): UsageTotals {
  return {
    ...emptyTotals(),
    requests: 4,
    inputTokens: 10_000,
    outputTokens: 2_000,
    cacheReadTokens: 40_000,
    ...overrides,
  }
}

function makeRow(
  sessionId: string,
  overrides: Partial<SessionUsageRow> = {},
): SessionUsageRow {
  return {
    sessionId,
    title: `Session ${sessionId}`,
    cwd: `/repo/${sessionId}`,
    totals: makeTotals(),
    cost: 1.0,
    firstTime: 1_700_000_000_000,
    lastTime: 1_700_000_100_000,
    modelSummary: 'deepseek-chat',
    ...overrides,
  }
}

function makeMemoryLog(): SyncLog & { records: UsageRecord[] } {
  const records: UsageRecord[] = []
  const ids = new Set<string>()
  return {
    records,
    async scan() {},
    ids() { return new Set(ids) },
    async record(row) {
      if (ids.has(row.requestId)) return false
      ids.add(row.requestId)
      records.push(row)
      return true
    },
    async reconcile() { return 0 },
  }
}

function makeAssistantEvent(
  seq: number,
  time: number,
  model: string,
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number },
): SessionEvent {
  return {
    seq,
    type: 'assistant/message',
    time,
    data: {
      turn: seq,
      step: 1,
      message: {
        id: `msg-${String(seq)}`,
        source: { provider: 'deepseek', model },
        content: [{ type: 'text', text: 'ok' }],
      },
      stream: [],
      usage,
    },
  } as unknown as SessionEvent
}

describe('Step 2A Global Context Health — Host & Pure Logic', () => {
  it('T1: upgrades smoothly with legacy 6-scalar summaries, unscanned rows, and zero forced startup rescan', async () => {
    const dir = await makeTempDir()
    // Mark an existing upgraded install where both initializedAt and metaSyncedAt are set.
    await markInitialized(dir, undefined, true, true)

    // Step 2A did not require a rollup format bump at the time (was 4, later bumped to 5).
    expect(ROLLUP_AGGREGATE_FORMAT).toBeGreaterThanOrEqual(4)

    // Write a legacy Step 1 6-scalar summary plus an extra forbidden field to prove sanitization.
    const coerced = coerceContextHealthRollupSummary({
      peakContextTokens: 82_000,
      avoidableWaste: 0.25,
      prefixRetention: 0.62,
      staleDragCost: 0.12,
      effectivePressure: 0.78,
      healthLevel: 'warn',
      toolBodyLeak: 'SHOULD_BE_STRIPPED',
      topStaleItems: [{ targetSummary: '/secret/file.ts' }],
    })
    expect(coerced).toEqual({
      peakContextTokens: 82_000,
      avoidableWaste: 0.25,
      prefixRetention: 0.62,
      staleDragCost: 0.12,
      effectivePressure: 0.78,
      healthLevel: 'warn',
    })
    expect('toolBodyLeak' in (coerced as unknown as Record<string, unknown>)).toBe(false)
    expect('topStaleItems' in (coerced as unknown as Record<string, unknown>)).toBe(false)

    // Verify autoSyncIfNeeded does NOT rescan on upgraded installs.
    const listSpy = vi.fn(async () => [])
    const persistence: SyncPersistence = {
      list: listSpy,
      open: vi.fn(),
    }
    const syncResult = await autoSyncIfNeeded({
      persistence,
      log: makeMemoryLog(),
      meta: new SessionMetaStore(dir),
      evaluateContextHealth: vi.fn(),
    }, dir)
    expect(syncResult).toBeNull()
    expect(listSpy).not.toHaveBeenCalled()

    // Legacy 6-scalar session + unscanned session aggregate cleanly without errors.
    const overview = buildGlobalContextHealthOverview([
      makeRow('legacy-warn', { cost: 2.0, contextHealth: coerced! }),
      makeRow('unscanned-old', { cost: 5.0 }),
    ], { displayCurrency: 'CNY', usdExchangeRate: 7.2 })

    expect(overview.totalSessions).toBe(2)
    expect(overview.scannedSessions).toBe(1)
    expect(overview.unscannedSessions).toBe(1)
    expect(overview.distribution).toEqual({ ok: 0, warn: 1, critical: 0 })
    expect(overview.extraLossByCurrency).toHaveLength(1)
    expect(overview.extraLossByCurrency[0]?.currency).toBe('CNY')
    expect(overview.extraLossByCurrency[0]?.total).toBeCloseTo(0.25, 6)
    expect(overview.abnormalSessions).toHaveLength(1)
    expect(overview.abnormalSessions[0]?.sessionId).toBe('legacy-warn')
  })

  it('T1b: falls back to rollup contextHealthBySession when sessions.json lacks the entry', async () => {
    const dir = await makeTempDir()
    const legacySummary: ContextHealthRollupSummary = {
      peakContextTokens: 64_000,
      avoidableWaste: 0.18,
      prefixRetention: 0.71,
      staleDragCost: 0.10,
      effectivePressure: 0.52,
      healthLevel: 'warn',
    }
    await writeRollup(dir, {
      upto: '2026-11-27',
      aggregateFormat: ROLLUP_AGGREGATE_FORMAT,
      total: makeTotals(),
      byDay: [],
      byHour: [],
      byModel: [],
      byProvider: [],
      rateRows: [],
      auxRows: [],
      bySession: [],
      recent: [],
      contextHealthBySession: { 'from-rollup': legacySummary },
    })

    const rows = buildSessionRows({
      total: makeTotals(),
      byDay: [],
      byHour: [],
      byModel: [],
      byProvider: [],
      rateRows: [],
      auxRows: [],
      bySession: [{
        sessionId: 'from-rollup',
        day: '2026-11-27',
        model: 'deepseek-chat',
        rate: { ruleStart: 0, ruleEnd: 0, tier: 0, slot: 0 },
        lastTime: 1_700_000_000_000,
        totals: makeTotals(),
        cost: 1.5,
      }],
      recent: [],
      costState: 'ready',
      modelResolutions: [],
      dataDir: dir,
      totalCost: 1.5,
      unpricedModels: [],
      pricing: {},
      aux: { total: emptyTotals(), totalCost: 0, byKind: [] },
      web: { calls: 0, failures: 0, byTool: [] },
    }, new Map(), Infinity, { 'from-rollup': legacySummary })

    expect(rows).toHaveLength(1)
    expect(rows[0]?.contextHealth).toEqual(legacySummary)
    expect(rows[0]?.modelSummary).toBe('deepseek-chat')
  })

  it('T1b: modelSummary resolves canonical pricing modelIds and falls back to raw request names on same-model multi-supplier switches', () => {
    const canonical = new Map<string, string>([
      ['remote-magpie/zhipu/glm-5.4', 'glm-5.4'],
      ['zhipu-coding/glm-5.4', 'glm-5.4'],
      ['remote-magpie/qwen/deepseek-v4.1-flash', 'deepseek-v4.1-flash'],
    ])
    const baseTotals = (inputTokens: number) => ({
      requests: 1,
      inputTokens,
      outputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    })
    const summaryInput = {
      total: makeTotals(),
      byDay: [],
      byHour: [],
      byModel: [],
      byProvider: [],
      rateRows: [],
      auxRows: [],
      bySession: [
        // 1. Single supplier -> displays canonical pricing modelId.
        {
          sessionId: 's-single',
          day: '2026-11-28',
          model: 'remote-magpie/zhipu/glm-5.4',
          provider: 'remote-magpie',
          rate: { ruleStart: 0, ruleEnd: 0, tier: 0, slot: 0 },
          lastTime: 100,
          totals: baseTotals(10_000),
          cost: 1,
        },
        // Same supplier repeated across days -> still single supplier -> canonical id.
        {
          sessionId: 's-single',
          day: '2026-11-29',
          model: 'remote-magpie/zhipu/glm-5.4',
          provider: 'remote-magpie',
          rate: { ruleStart: 0, ruleEnd: 0, tier: 0, slot: 0 },
          lastTime: 200,
          totals: baseTotals(5_000),
          cost: 0.5,
        },
        // 2. Switched across different pricing modelIds -> displays dominant canonical modelId +1.
        {
          sessionId: 's-diff-priced',
          day: '2026-11-29',
          model: 'remote-magpie/zhipu/glm-5.4',
          provider: 'remote-magpie',
          rate: { ruleStart: 0, ruleEnd: 0, tier: 0, slot: 0 },
          lastTime: 300,
          totals: baseTotals(20_000),
          cost: 2,
        },
        {
          sessionId: 's-diff-priced',
          day: '2026-11-29',
          model: 'remote-magpie/qwen/deepseek-v4.1-flash',
          provider: 'remote-magpie',
          rate: { ruleStart: 0, ruleEnd: 0, tier: 0, slot: 0 },
          lastTime: 400,
          totals: baseTotals(5_000),
          cost: 0.2,
        },
        // 3. Switched between two suppliers mapping to the SAME canonical modelId -> preserves raw model names.
        {
          sessionId: 's-same-matched-diff-supplier',
          day: '2026-11-29',
          model: 'remote-magpie/zhipu/glm-5.4',
          provider: 'remote-magpie',
          rate: { ruleStart: 0, ruleEnd: 0, tier: 0, slot: 0 },
          lastTime: 500,
          totals: baseTotals(30_000),
          cost: 3,
        },
        {
          sessionId: 's-same-matched-diff-supplier',
          day: '2026-11-29',
          model: 'zhipu-coding/glm-5.4',
          provider: 'zhipu-coding',
          rate: { ruleStart: 0, ruleEnd: 0, tier: 0, slot: 0 },
          lastTime: 600,
          totals: baseTotals(10_000),
          cost: 1,
        },
        // 4. Unpriced raw name remains raw.
        {
          sessionId: 's-unpriced',
          day: '2026-11-29',
          model: 'local/custom-vllm-70b',
          rate: { ruleStart: 0, ruleEnd: 0, tier: 0, slot: 0 },
          lastTime: 700,
          totals: baseTotals(8_000),
          cost: 0,
        },
      ],
      recent: [],
      costState: 'ready' as const,
      modelResolutions: [],
      dataDir: '/tmp',
      totalCost: 7.7,
      unpricedModels: ['local/custom-vllm-70b'],
      pricing: {},
      aux: { total: emptyTotals(), totalCost: 0, byKind: [] },
      web: { calls: 0, failures: 0, byTool: [] },
    }

    const rows = buildSessionRows(summaryInput, new Map(), Infinity, undefined, canonical)
    const byId = new Map(rows.map(r => [r.sessionId, r]))
    expect(byId.get('s-single')?.modelSummary).toBe('glm-5.4')
    expect(byId.get('s-single')?.rawModelSummary).toBe('remote-magpie/zhipu/glm-5.4')
    expect(byId.get('s-diff-priced')?.modelSummary).toBe('glm-5.4 +1')
    expect(byId.get('s-diff-priced')?.rawModelSummary).toBe('remote-magpie/zhipu/glm-5.4 +1')
    expect(byId.get('s-same-matched-diff-supplier')?.modelSummary).toBe('glm-5.4')
    expect(byId.get('s-same-matched-diff-supplier')?.rawModelSummary).toBe('remote-magpie/zhipu/glm-5.4 +1')
    expect(byId.get('s-unpriced')?.modelSummary).toBe('local/custom-vllm-70b')
    expect(byId.get('s-unpriced')?.rawModelSummary).toBeUndefined()

    // Persisted modelTrail is resolved with pricing canonical IDs while retaining rawModel + turns provenance.
    const overview = buildGlobalContextHealthOverview([
      makeRow('s-trail', {
        modelSummary: 'glm-5.4 +1',
        rawModelSummary: 'remote-magpie/zhipu/glm-5.4 +1',
        contextHealth: {
          version: 1,
          peakContextTokens: 80_000,
          avoidableWaste: 1.2,
          prefixRetention: 0.7,
          staleDragCost: 0.8,
          effectivePressure: 0.6,
          healthLevel: 'warn',
          currency: 'CNY',
          pricingReliable: true,
          modelSwitchCount: 2,
          modelTrail: [
            { model: 'remote-magpie/qwen/deepseek-v4.1-flash', provider: 'remote-magpie', turns: 4 },
            { model: 'remote-magpie/zhipu/glm-5.4', provider: 'remote-magpie', turns: 8 },
            { model: 'zhipu-coding/glm-5.4', provider: 'zhipu-coding', turns: 3 },
          ],
        },
      }),
    ], { displayCurrency: 'CNY', usdExchangeRate: 7.2, canonical })

    expect(overview.abnormalSessions[0]?.modelTrail).toEqual([
      { model: 'deepseek-v4.1-flash', rawModel: 'remote-magpie/qwen/deepseek-v4.1-flash', provider: 'remote-magpie', turns: 4 },
      { model: 'glm-5.4', rawModel: 'remote-magpie/zhipu/glm-5.4', provider: 'remote-magpie', turns: 8 },
      { model: 'glm-5.4', rawModel: 'zhipu-coding/glm-5.4', provider: 'zhipu-coding', turns: 3 },
    ])

    // Legacy meta entries without persisted `modelTrail` fall back to root `bySession` spans ordered by lastTime.
    const legacyRows = buildSessionRows(
      summaryInput,
      new Map(),
      Infinity,
      {
        's-same-matched-diff-supplier': {
          version: 1,
          peakContextTokens: 60_000,
          avoidableWaste: 0.5,
          prefixRetention: 0.8,
          staleDragCost: 0.3,
          effectivePressure: 0.5,
          healthLevel: 'warn',
          currency: 'CNY',
          pricingReliable: true,
          modelSwitchCount: 1,
        },
      },
      canonical,
    )
    const legacyOverview = buildGlobalContextHealthOverview(
      legacyRows,
      { displayCurrency: 'CNY', usdExchangeRate: 7.2, canonical },
    )
    const legacyRow = legacyOverview.abnormalSessions.find(s => s.sessionId === 's-same-matched-diff-supplier')
    expect(legacyRow?.modelTrail).toEqual([
      { model: 'glm-5.4', rawModel: 'remote-magpie/zhipu/glm-5.4', provider: 'remote-magpie', turns: 1 },
      { model: 'glm-5.4', rawModel: 'zhipu-coding/glm-5.4', provider: 'zhipu-coding', turns: 1 },
    ])

    // `unscannedReason` distinguishes pre-scan pending sessions from permanently unreadable/deleted ones.
    const needsScanOverview = buildGlobalContextHealthOverview([makeRow('unscanned-only')], {
      displayCurrency: 'CNY',
      usdExchangeRate: 7.2,
      contextHealthSynced: false,
    })
    expect(needsScanOverview.unscannedReason).toBe('needs-scan')

    const postScanOverview = buildGlobalContextHealthOverview([makeRow('unscanned-only')], {
      displayCurrency: 'CNY',
      usdExchangeRate: 7.2,
      contextHealthSynced: true,
    })
    expect(postScanOverview.unscannedReason).toBe('unavailable-logs')

    // With contextHealthSyncedAt timestamp: an unscanned session created while Beta was off
    // (lastTime > syncedAt) must still report 'needs-scan' even when older unavailable logs exist.
    const syncedAt = 5_000_000
    const mixedAfterBetaReenable = buildGlobalContextHealthOverview([
      { ...makeRow('old-missing-log'), lastTime: syncedAt - 10_000 },
      { ...makeRow('new-while-beta-off'), lastTime: syncedAt + 10_000 },
    ], {
      displayCurrency: 'CNY',
      usdExchangeRate: 7.2,
      contextHealthSynced: true,
      contextHealthSyncedAt: syncedAt,
    })
    expect(mixedAfterBetaReenable.unscannedReason).toBe('needs-scan')

    const onlyOlderMissing = buildGlobalContextHealthOverview([
      { ...makeRow('old-missing-log'), lastTime: syncedAt - 10_000 },
    ], {
      displayCurrency: 'CNY',
      usdExchangeRate: 7.2,
      contextHealthSynced: true,
      contextHealthSyncedAt: syncedAt,
    })
    expect(onlyOlderMissing.unscannedReason).toBe('unavailable-logs')
  })

  it('T2: syncHistory evaluates non-subagent sessions in one pass, skips subagents, isolates failures, and strips tool text', async () => {
    const dir = await makeTempDir()
    const metaStore = new SessionMetaStore(dir)
    const log = makeMemoryLog()

    const rootEvents: SessionEvent[] = [
      { seq: 0, type: 'request/header', time: 1_000, data: { model: 'deepseek-chat', provider: 'deepseek' } } as unknown as SessionEvent,
      makeAssistantEvent(1, 2_000, 'deepseek-chat', { inputTokens: 12_000, outputTokens: 500, cacheReadTokens: 0 }),
      makeAssistantEvent(2, 3_000, 'deepseek-chat', { inputTokens: 8_000, outputTokens: 500, cacheReadTokens: 4_000 }),
    ]
    const subEvents: SessionEvent[] = [
      makeAssistantEvent(0, 4_000, 'deepseek-chat', { inputTokens: 5_000, outputTokens: 200 }),
    ]
    const badEvents: SessionEvent[] = [
      makeAssistantEvent(0, 5_000, 'deepseek-chat', { inputTokens: 3_000, outputTokens: 100 }),
    ]

    const openCalls: string[] = []
    const persistence: SyncPersistence = {
      async list() {
        return [
          { header: { id: 'root-1' as SessionId } },
          { header: { id: 'sub-1' as SessionId } },
          { header: { id: 'bad-health' as SessionId } },
        ]
      },
      async open(id) {
        openCalls.push(id)
        if (id === 'root-1') {
          return {
            header: { cwd: '/repo/app' },
            inheritedEventCount: 0,
            async read() { return { events: rootEvents } },
            async close() {},
          }
        }
        if (id === 'sub-1') {
          return {
            header: { cwd: '/repo/app', origin: 'subagent', parentSession: 'root-1' },
            inheritedEventCount: 0,
            async read() { return { events: subEvents } },
            async close() {},
          }
        }
        return {
          header: { cwd: '/repo/bad' },
          inheritedEventCount: 0,
          async read() { return { events: badEvents } },
          async close() {},
        }
      },
    }

    const evaluatedIds: string[] = []
    const healthFailures: string[] = []
    const result = await syncHistory({
      persistence,
      log,
      meta: metaStore,
      evaluateContextHealth: ({ sessionId, events, records }) => {
        evaluatedIds.push(sessionId)
        if (sessionId === 'bad-health') throw new Error('corrupt health sample')
        expect(events.length).toBeGreaterThan(0)
        expect(records.length).toBeGreaterThan(0)
        // Return a summary with extra forbidden keys to confirm physical stripping on persist.
        return {
          version: 1,
          scannedAt: 1_700_000_000_000,
          peakContextTokens: 24_000,
          avoidableWaste: 0.42,
          prefixRetention: 0.33,
          staleDragCost: 0.30,
          cacheWasteCost: 0.12,
          failedRetryCost: 0,
          effectivePressure: 0.55,
          healthLevel: 'warn',
          triggerReason: 'axis-rot',
          currency: 'CNY',
          pricingReliable: true,
          contextWindow: 128_000,
          activeContextTokens: 24_000,
          oldToolRatio: 0.52,
          latestCompactionPageFaults: 0,
          toolOutputBody: 'SECRET_TOOL_OUTPUT_MUST_NOT_BE_SAVED',
        } as ContextHealthRollupSummary
      },
      onContextHealthFailure: (id) => { healthFailures.push(id) },
    })

    // Single pass: each session opened exactly once.
    expect(openCalls).toEqual(['root-1', 'sub-1', 'bad-health'])
    // Subagent skipped; root & bad-health evaluated; bad-health failure did not abort sync.
    expect(evaluatedIds).toEqual(['root-1', 'bad-health'])
    expect(healthFailures).toEqual(['bad-health'])
    expect(result.failedSessions).toBe(0)
    expect(result.contextHealthScanned).toBe(1)

    const saved = await metaStore.read()
    expect(saved['root-1']?.contextHealth?.healthLevel).toBe('warn')
    expect(saved['root-1']?.contextHealth?.version).toBe(1)
    expect('toolOutputBody' in (saved['root-1']?.contextHealth as unknown as Record<string, unknown>)).toBe(false)
    expect(saved['sub-1']?.contextHealth).toBeUndefined()
    expect(saved['bad-health']?.contextHealth).toBeUndefined()
  })

  it('T3: preserves unpriced abnormal sessions without zeroing money or dropping them from triage', () => {
    const unpricedCritical: ContextHealthRollupSummary = {
      version: 1,
      peakContextTokens: 118_000,
      avoidableWaste: null,
      prefixRetention: 0.88,
      staleDragCost: null,
      cacheWasteCost: null,
      failedRetryCost: null,
      effectivePressure: 0.92,
      healthLevel: 'critical',
      triggerReason: 'axis-rot',
      currency: null,
      pricingReliable: false,
      contextWindow: 128_000,
      activeContextTokens: 118_000,
      oldToolRatio: 0.82,
      latestCompactionPageFaults: 0,
    }
    const pricedWarn: ContextHealthRollupSummary = {
      version: 1,
      peakContextTokens: 80_000,
      avoidableWaste: 0.35,
      prefixRetention: 0.70,
      staleDragCost: 0.25,
      cacheWasteCost: 0.10,
      failedRetryCost: 0,
      effectivePressure: 0.62,
      healthLevel: 'warn',
      triggerReason: 'axis-rot',
      currency: 'CNY',
      pricingReliable: true,
      contextWindow: 128_000,
      activeContextTokens: 80_000,
      oldToolRatio: 0.50,
      latestCompactionPageFaults: 0,
    }

    const overview = buildGlobalContextHealthOverview([
      makeRow('custom-unpriced', { cost: 0, modelSummary: 'custom-vllm-70b', contextHealth: unpricedCritical }),
      makeRow('priced-cny', { cost: 2.0, modelSummary: 'deepseek-chat', contextHealth: pricedWarn }),
    ], { displayCurrency: 'CNY', usdExchangeRate: 7.2 })

    expect(overview.distribution).toEqual({ ok: 0, warn: 1, critical: 1 })
    expect(overview.unpricedAbnormalCount).toBe(1)
    expect(overview.extraLossByCurrency).toHaveLength(1)
    expect(overview.extraLossByCurrency[0]?.pricedSessionCount).toBe(1)
    expect(overview.extraLossByCurrency[0]?.total).toBeCloseTo(0.35, 6)
    expect(overview.abnormalSessions.map(r => r.sessionId)).toEqual(['priced-cny', 'custom-unpriced'])
    expect(overview.abnormalSessions[1]?.extraLossTotal).toBeNull()
    expect(overview.abnormalSessions[1]?.pricingReliable).toBe(false)
    expect(overview.abnormalSessions[1]?.oldToolRatio).toBeCloseTo(0.82, 6)
  })

  it('T4: keeps CNY and USD extra losses in separate currency buckets and never mixes them', () => {
    const cnySummary: ContextHealthRollupSummary = {
      version: 1,
      peakContextTokens: 60_000,
      avoidableWaste: 1.50,
      prefixRetention: 0.65,
      staleDragCost: 1.00,
      cacheWasteCost: 0.40,
      failedRetryCost: 0.10,
      effectivePressure: 0.55,
      healthLevel: 'warn',
      triggerReason: 'axis-rot',
      currency: 'CNY',
      pricingReliable: true,
      oldToolRatio: 0.48,
    }
    const usdSummary: ContextHealthRollupSummary = {
      version: 1,
      peakContextTokens: 90_000,
      avoidableWaste: 0.80,
      prefixRetention: 0.45,
      staleDragCost: 0.30,
      cacheWasteCost: 0.50,
      failedRetryCost: 0,
      effectivePressure: 0.81,
      healthLevel: 'critical',
      triggerReason: 'multiplier-pressure-x-locality',
      currency: 'USD',
      pricingReliable: true,
      oldToolRatio: 0.35,
    }

    const overview = buildGlobalContextHealthOverview([
      makeRow('s-cny', { cost: 10.0, contextHealth: cnySummary }),
      makeRow('s-usd', { cost: 14.4, contextHealth: usdSummary }),
    ], { displayCurrency: 'CNY', usdExchangeRate: 7.2 })

    expect(overview.extraLossByCurrency).toHaveLength(2)
    const [cnyBucket, usdBucket] = overview.extraLossByCurrency
    expect(cnyBucket?.currency).toBe('CNY')
    expect(cnyBucket?.total).toBeCloseTo(1.50, 6)
    expect(cnyBucket?.oldToolReread).toBeCloseTo(1.00, 6)
    expect(cnyBucket?.cacheMissDiff).toBeCloseTo(0.40, 6)
    expect(cnyBucket?.retry).toBeCloseTo(0.10, 6)
    expect(cnyBucket?.scannedSessionCost).toBeCloseTo(10.0, 6)

    expect(usdBucket?.currency).toBe('USD')
    expect(usdBucket?.total).toBeCloseTo(0.80, 6)
    expect(usdBucket?.oldToolReread).toBeCloseTo(0.30, 6)
    expect(usdBucket?.cacheMissDiff).toBeCloseTo(0.50, 6)
    expect(usdBucket?.scannedSessionCost).toBeCloseTo(2.0, 6)
  })

  it('T5: sortSessionRowsByLoss preserves strict 4-tier order', () => {
    const pricedHigh = makeRow('priced-high', {
      lastTime: 100,
      contextHealth: {
        version: 1,
        peakContextTokens: 80_000,
        avoidableWaste: 0.90,
        prefixRetention: 0.60,
        staleDragCost: 0.70,
        effectivePressure: 0.65,
        healthLevel: 'critical',
        currency: 'CNY',
        pricingReliable: true,
      },
    })
    const pricedLow = makeRow('priced-low', {
      lastTime: 200,
      contextHealth: {
        version: 1,
        peakContextTokens: 40_000,
        avoidableWaste: 0.20,
        prefixRetention: 0.72,
        staleDragCost: 0.15,
        effectivePressure: 0.45,
        healthLevel: 'warn',
        currency: 'CNY',
        pricingReliable: true,
      },
    })
    const unpricedCritHighRot = makeRow('unpriced-crit-82', {
      lastTime: 50,
      contextHealth: {
        version: 1,
        peakContextTokens: 100_000,
        avoidableWaste: null,
        prefixRetention: 0.90,
        staleDragCost: null,
        effectivePressure: 0.85,
        healthLevel: 'critical',
        currency: null,
        pricingReliable: false,
        oldToolRatio: 0.82,
      },
    })
    const unpricedCritLowRot = makeRow('unpriced-crit-68', {
      lastTime: 300,
      contextHealth: {
        version: 1,
        peakContextTokens: 90_000,
        avoidableWaste: null,
        prefixRetention: 0.90,
        staleDragCost: null,
        effectivePressure: 0.80,
        healthLevel: 'critical',
        currency: null,
        pricingReliable: false,
        oldToolRatio: 0.68,
      },
    })
    const unpricedWarn = makeRow('unpriced-warn', {
      lastTime: 400,
      contextHealth: {
        version: 1,
        peakContextTokens: 70_000,
        avoidableWaste: null,
        prefixRetention: 0.70,
        staleDragCost: null,
        effectivePressure: 0.55,
        healthLevel: 'warn',
        currency: null,
        pricingReliable: false,
        oldToolRatio: 0.50,
      },
    })
    const scannedOk = makeRow('scanned-ok', {
      lastTime: 500,
      contextHealth: {
        version: 1,
        peakContextTokens: 20_000,
        avoidableWaste: 0,
        prefixRetention: 0.95,
        staleDragCost: 0,
        effectivePressure: 0.15,
        healthLevel: 'ok',
        currency: 'CNY',
        pricingReliable: true,
      },
    })
    const unscannedRecent = makeRow('unscanned-new', { lastTime: 999 })
    const unscannedOld = makeRow('unscanned-old', { lastTime: 10 })

    const sorted = sortSessionRowsByLoss([
      unscannedOld,
      scannedOk,
      unpricedWarn,
      pricedLow,
      unscannedRecent,
      unpricedCritLowRot,
      pricedHigh,
      unpricedCritHighRot,
    ], 'CNY')

    expect(sorted.map(row => row.sessionId)).toEqual([
      'priced-high',
      'priced-low',
      'unpriced-crit-82',
      'unpriced-crit-68',
      'unpriced-warn',
      'scanned-ok',
      'unscanned-new',
      'unscanned-old',
    ])
  })

  it('ContextHealthService.getSnapshot lazily backfills Step 2A scalars into sessions.json for main sessions', async () => {
    const dir = await makeTempDir()
    const metaStore = new SessionMetaStore(dir)
    await writeFile(join(dir, PRICING_CCSA_FILE), JSON.stringify({
      version: 1,
      updatedAt: 1_700_000_000,
      currency: 'RMB',
      usdExchangeRate: 7.2,
      models: [{
        modelId: 'deepseek-chat',
        inputCostPerMillion: 2,
        outputCostPerMillion: 8,
        cacheReadCostPerMillion: 0.2,
        cacheCreationCostPerMillion: 2,
      }],
    }), 'utf8')
    const pricing = await readPricingContext(dir)

    const fakeCtx = {
      sessions: { list: () => [] },
      sessionPersistence: {
        load: async () => ({
          events: [
            makeAssistantEvent(1, 1_000, 'deepseek-chat', { inputTokens: 10_000, outputTokens: 400 }),
            makeAssistantEvent(2, 2_000, 'deepseek-chat', { inputTokens: 2_000, outputTokens: 400, cacheReadTokens: 8_000 }),
          ],
        }),
      },
    }
    const service = new ContextHealthService({
      ctx: fakeCtx as unknown as import('@deepseek-ai/cordis').Context,
      currentDir: () => dir,
      currentMeta: () => metaStore,
      currency: () => 'CNY',
      config: () => ({}),
      isSessionStreaming: () => false,
    })

    const records: UsageRecord[] = [
      {
        requestId: 'r1',
        sessionId: 'main-lazy',
        time: 1_000,
        model: 'deepseek-chat',
        provider: 'deepseek',
        usage: { inputTokens: 10_000, outputTokens: 400, cacheReadTokens: 0 },
      },
      {
        requestId: 'r2',
        sessionId: 'main-lazy',
        time: 2_000,
        model: 'deepseek-chat',
        provider: 'deepseek',
        usage: { inputTokens: 2_000, outputTokens: 400, cacheReadTokens: 8_000 },
      },
    ]

    const snap = await service.getSnapshot({
      sessionId: 'main-lazy',
      records,
      pricing,
      currency: 'CNY',
      costState: 'ready',
    })
    expect(snap).toBeDefined()

    // Wait for best-effort background backfill to settle.
    await vi.waitFor(async () => {
      await metaStore.flush()
      const index = await metaStore.read()
      expect(index['main-lazy']?.contextHealth?.version).toBe(1)
      expect(index['main-lazy']?.contextHealth?.currency).toBe('CNY')
      expect(index['main-lazy']?.contextHealth?.pricingReliable).toBe(true)
    }, { timeout: 5_000 })
  })

  it('calibrates historical contextWindow from request/context, avoids 54K fallback false positives, and counts model switches', async () => {
    const dir = await makeTempDir()
    await writeFile(join(dir, PRICING_CCSA_FILE), JSON.stringify({
      version: 1,
      updatedAt: 1_700_000_000,
      currency: 'RMB',
      usdExchangeRate: 7.2,
      models: [
        { modelId: 'glm-5.3', inputCostPerMillion: 2, outputCostPerMillion: 8, cacheReadCostPerMillion: 0.2 },
        { modelId: 'deepseek-chat', inputCostPerMillion: 2, outputCostPerMillion: 8, cacheReadCostPerMillion: 0.2 },
      ],
    }), 'utf8')
    const pricing = await readPricingContext(dir)

    const service = new ContextHealthService({
      ctx: { sessions: { list: () => [] } } as unknown as import('@deepseek-ai/cordis').Context,
      currentDir: () => dir,
      currentMeta: () => undefined,
      currency: () => 'CNY',
      config: () => ({}),
      isSessionStreaming: () => false,
    })

    // Case A: request/context supplies 1M window + 1 mid-session model switch.
    const withWindowEvents = [
      { seq: 0, type: 'request/context', time: 1_000, data: { provider: 'zhipu', model: 'glm-5.3', contextWindow: 1_000_000 } },
      makeAssistantEvent(1, 2_000, 'glm-5.3', { inputTokens: 60_000, outputTokens: 400, cacheReadTokens: 0 }),
      makeAssistantEvent(2, 3_000, 'deepseek-chat', { inputTokens: 62_000, outputTokens: 400, cacheReadTokens: 0 }),
    ]
    const withWindowRecords: UsageRecord[] = [
      { requestId: 'a1', sessionId: 'hist-1m', time: 2_000, model: 'glm-5.3', provider: 'zhipu', usage: { inputTokens: 60_000, outputTokens: 400, cacheReadTokens: 0 } },
      { requestId: 'a2', sessionId: 'hist-1m', time: 3_000, model: 'deepseek-chat', provider: 'deepseek', usage: { inputTokens: 62_000, outputTokens: 400, cacheReadTokens: 0 } },
    ]
    const summary1m = service.evaluateHistoricalSession({
      sessionId: 'hist-1m',
      events: withWindowEvents,
      records: withWindowRecords,
      pricing,
      currency: 'CNY',
      costState: 'ready',
    })
    expect(summary1m?.contextWindow).toBe(1_000_000)
    expect(summary1m?.effectivePressure).toBeLessThan(0.15)
    expect(summary1m?.healthLevel).toBe('ok')
    expect(summary1m?.modelSwitchCount).toBe(1)

    // Case B: legacy session without request/context (falls back to 128K);
    // 60K prompt must NOT be crushed into >=90% critical by a 65K default headroom.
    const fallbackEvents = [
      makeAssistantEvent(1, 1_000, 'deepseek-chat', { inputTokens: 60_000, outputTokens: 300, cacheReadTokens: 0 }),
      makeAssistantEvent(2, 2_000, 'deepseek-chat', { inputTokens: 1_000, outputTokens: 300, cacheReadTokens: 59_000 }),
    ]
    const fallbackRecords: UsageRecord[] = [
      { requestId: 'b1', sessionId: 'hist-fallback', time: 1_000, model: 'deepseek-chat', provider: 'deepseek', usage: { inputTokens: 60_000, outputTokens: 300, cacheReadTokens: 0 } },
      { requestId: 'b2', sessionId: 'hist-fallback', time: 2_000, model: 'deepseek-chat', provider: 'deepseek', usage: { inputTokens: 1_000, outputTokens: 300, cacheReadTokens: 59_000 } },
    ]
    const summaryFallback = service.evaluateHistoricalSession({
      sessionId: 'hist-fallback',
      events: fallbackEvents,
      records: fallbackRecords,
      pricing,
      currency: 'CNY',
      costState: 'ready',
    })
    expect(summaryFallback?.contextWindow).toBe(128_000)
    expect(summaryFallback?.effectivePressure).toBeLessThan(0.75)
    expect(summaryFallback?.healthLevel).toBe('ok')

    // Case C: 128K window with large maxTokens (65536) + host default headroom (65536):
    // must NOT collapse compactionTriggerTokens to 1 (which previously produced 3,282,300%).
    const serviceWithHostCompaction = new ContextHealthService({
      ctx: {
        sessions: { list: () => [] },
        get: (name: string) => name === 'compaction'
          ? { config: { thresholdRatio: 0.8, headroomTokens: 65_536, retainRatio: 0.16 } }
          : undefined,
      } as unknown as import('@deepseek-ai/cordis').Context,
      currentDir: () => dir,
      currentMeta: () => undefined,
      currency: () => 'CNY',
      config: () => ({}),
      isSessionStreaming: () => false,
    })
    const largeMaxTokensEvents = [
      { seq: 0, type: 'request/header', time: 500, data: { header: { config: { provider: 'qwen', model: 'deepseek-chat', maxTokens: 65_536 } } } },
      makeAssistantEvent(1, 1_000, 'deepseek-chat', { inputTokens: 32_823, outputTokens: 300, cacheReadTokens: 0 }),
      makeAssistantEvent(2, 2_000, 'deepseek-chat', { inputTokens: 823, outputTokens: 300, cacheReadTokens: 32_000 }),
    ]
    const largeMaxTokensRecords: UsageRecord[] = [
      { requestId: 'c1', sessionId: 'hist-big-max', time: 1_000, model: 'deepseek-chat', provider: 'qwen', usage: { inputTokens: 32_823, outputTokens: 300, cacheReadTokens: 0 } },
      { requestId: 'c2', sessionId: 'hist-big-max', time: 2_000, model: 'deepseek-chat', provider: 'qwen', usage: { inputTokens: 823, outputTokens: 300, cacheReadTokens: 32_000 } },
    ]
    const summaryBigMax = serviceWithHostCompaction.evaluateHistoricalSession({
      sessionId: 'hist-big-max',
      events: largeMaxTokensEvents,
      records: largeMaxTokensRecords,
      pricing,
      currency: 'CNY',
      costState: 'ready',
    })
    expect(summaryBigMax?.effectivePressure).toBeGreaterThan(0.25)
    expect(summaryBigMax?.effectivePressure).toBeLessThan(0.40)
    expect(summaryBigMax?.healthLevel).toBe('ok')
  })
})
