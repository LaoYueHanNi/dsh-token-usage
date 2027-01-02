/**
 * Pure policy tests for active context compaction: dual-clock intra-turn
 * step-age rot, actionability whitelist, pricing-independent physical floor,
 * prefix-cache ROI break-even guard, cooldown/escalation/circuit-breaker FSM,
 * and anti-anxiety `<system-reminder>` rendering.
 */
import { describe, expect, it } from 'vitest'
import type { ActiveToolResultItem } from '../src/context-health.ts'
import {
  createEmptySessionCompactionState,
  DEFAULT_ACTIVE_COMPACTION_POLICY,
  estimatePhysicalCompactable,
  evaluateActiveCompactionGate,
  evaluateIntraTurnStepRot,
  renderCompactionFailureNotice,
  renderContextAdvisory,
  resolveActiveCompactionPolicy,
} from '../src/context-health/active-compaction-policy.ts'
import type { SessionContextHealthSnapshot } from '../src/wire.ts'

function makeSnapshot(overrides: {
  level?: 'ok' | 'warn' | 'critical'
  triggerReason?: SessionContextHealthSnapshot['triggerReason']
  activeTokens?: number
  contextWindow?: number
  compactionTriggerTokens?: number
  systemAndToolsDefTokens?: number
  effectivePressure?: number
  breakEvenTurns?: number | null
  recentAvgPrefixRetention?: number | null
  rotRatio?: number
  staleCount?: number
  staleTokens?: number
} = {}): SessionContextHealthSnapshot {
  const activeTokens = overrides.activeTokens ?? 120_000
  const contextWindow = overrides.contextWindow ?? 200_000
  const compactionTriggerTokens = overrides.compactionTriggerTokens ?? 160_000
  const base = overrides.systemAndToolsDefTokens ?? 15_000
  const tools = Math.max(0, activeTokens - base - 20_000)
  return {
    sessionId: 's-1',
    computedAt: 1_700_000_000_000,
    lastSeq: 80,
    isStreamingStale: false,
    level: overrides.level ?? 'warn',
    triggerReason: overrides.triggerReason ?? 'axis-rot',
    materialityGateApplied: false,
    currency: 'CNY',
    pricingReliable: true,
    composition: {
      source: 'official-projection',
      contextWindow,
      activeTokens,
      compactionTriggerTokens,
      compactionHeadroomTokens: 32_000,
      outputReserveTokens: 8_192,
      buckets: {
        systemAndToolsDefTokens: base,
        conversationAndInjectedTokens: 16_000,
        activeReasoningTokens: 4_000,
        toolCallsAndResultsTokens: tools,
      },
    },
    axes: {
      locality: {
        level: 'ok',
        steadyTurnCount: 15,
        recentAvgPrefixRetention: overrides.recentAvgPrefixRetention === undefined ? 0.94 : overrides.recentAvgPrefixRetention,
        latestPrefixRetention: 0.95,
        retentionTrend: [],
        cacheWasteCost: 0.01,
        cacheWasteRatio: 0.02,
      },
      rot: {
        level: overrides.level ?? 'warn',
        graceTurnsTau: 3,
        staleCount: overrides.staleCount ?? 4,
        staleTokens: overrides.staleTokens ?? 55_000,
        rotRatio: overrides.rotRatio ?? 0.46,
        staleTaxRatio: 0.3,
        staleDragCost: 0.12,
        topStaleItems: [
          {
            toolName: 'read_file',
            targetSummary: 'src/index.ts',
            estimatedTokens: 25_000,
            stayedTurns: 12,
            overAgeTurns: 3,
            dragCost: 0.06,
          },
        ],
      },
      pressure: {
        level: overrides.level === 'critical' ? 'critical' : 'warn',
        effectivePressure: overrides.effectivePressure ?? 0.75,
        avgGrowthTokensPerTurn: 4_000,
        estimatedTurnsToCompaction: 10,
      },
    },
    economics: {
      compactionCount: 0,
      breakEvenTurns: overrides.breakEvenTurns === undefined ? 6 : overrides.breakEvenTurns,
      avgNetSavingsPerCompaction: null,
      avoidableWasteTotal: 0.13,
      avoidableWasteShare: 0.25,
      compactions: [],
    },
  }
}

describe('active-compaction-policy', () => {
  it('resolves and clamps policy overrides safely', () => {
    const resolved = resolveActiveCompactionPolicy({
      intraTurnStepAgeTurns: 12,
      intraTurnWarnRatio: 0.5,
      intraTurnCriticalRatio: 0.4, // clamped up to warnRatio
      minCompactableTokens: 10_000,
      warnMaxBreakEvenTurns: 8,
    })
    expect(resolved.intraTurnStepAgeTurns).toBe(12)
    expect(resolved.intraTurnWarnRatio).toBe(0.5)
    expect(resolved.intraTurnCriticalRatio).toBe(0.5)
    expect(resolved.minCompactableTokens).toBe(10_000)
    expect(resolved.warnMaxBreakEvenTurns).toBe(8)
  })

  it('closes the single-turn autonomous loop blind spot via intra-turn step-age rot', () => {
    const items: ActiveToolResultItem[] = [
      // Tiny metadata result (< 500 tokens) must be ignored.
      { toolName: 'ls', targetSummary: '.', estimatedTokens: 200, stayedTurns: 25, stayedUserTurns: 0 },
      // Two large stale outputs inside a single user turn (stayedUserTurns === 0, stayedTurns >= 10).
      { toolName: 'read_file', targetSummary: 'src/large-a.ts', estimatedTokens: 32_000, stayedTurns: 14, stayedUserTurns: 0 },
      { toolName: 'read_file', targetSummary: 'src/large-b.ts', estimatedTokens: 28_000, stayedTurns: 11, stayedUserTurns: 0 },
      // Fresh tool output (stayedTurns < 10) must not count.
      { toolName: 'read_file', targetSummary: 'src/hot.ts', estimatedTokens: 20_000, stayedTurns: 3, stayedUserTurns: 0 },
    ]
    const evalRot = evaluateIntraTurnStepRot(items, 100_000)
    expect(evalRot.staleCount).toBe(2)
    expect(evalRot.staleTokens).toBe(60_000)
    expect(evalRot.rotRatio).toBeCloseTo(0.60, 4)
    expect(evalRot.level).toBe('warn')

    // Even though UI snapshot is 'ok' because stayedUserTurns === 0, the dual-clock gate elevates to warn + intra-turn-step-rot.
    const snap = makeSnapshot({
      level: 'ok',
      triggerReason: 'healthy',
      activeTokens: 100_000,
      contextWindow: 200_000,
      systemAndToolsDefTokens: 12_000,
      effectivePressure: 0.55,
      staleCount: 0,
      staleTokens: 0,
      rotRatio: 0,
      breakEvenTurns: 7,
    })
    const gate = evaluateActiveCompactionGate({
      snapshot: snap,
      activeToolItems: items,
      currentStep: 15,
      memory: createEmptySessionCompactionState(),
      compactionRetainRatio: 0.16,
    })
    expect(gate.allow).toBe(true)
    expect(gate.effectiveLevel).toBe('warn')
    expect(gate.effectiveReason).toBe('intra-turn-step-rot')
    expect(gate.staleBasis).toBe('intra-turn')
    expect(gate.topStaleItems[0]?.targetSummary).toBe('src/large-a.ts')
    const advisory = renderContextAdvisory({ snapshot: snap, gate, toolAvailable: true })
    expect(advisory.text).toContain('Stale tool outputs (intra-turn >= 10 steps)')
    expect(advisory.text).toContain('age=14 steps')

    // When the unified UI snapshot itself already escalated via intra-turn step-age rot,
    // the gate preserves `intra-turn-step-rot` instead of flattening it to `axis-rot`.
    const unifiedSnap = makeSnapshot({
      level: 'warn',
      triggerReason: 'axis-rot',
      activeTokens: 100_000,
      contextWindow: 200_000,
      systemAndToolsDefTokens: 12_000,
      effectivePressure: 0.55,
      staleCount: 2,
      staleTokens: 60_000,
      rotRatio: 0.60,
      breakEvenTurns: 7,
    })
    unifiedSnap.axes.rot.basis = 'intra-turn'
    unifiedSnap.axes.rot.intraTurnStepAgeTurns = 10
    const alignedGate = evaluateActiveCompactionGate({
      snapshot: unifiedSnap,
      activeToolItems: items,
      currentStep: 15,
      memory: createEmptySessionCompactionState(),
      compactionRetainRatio: 0.16,
    })
    expect(alignedGate.allow).toBe(true)
    expect(alignedGate.effectiveLevel).toBe('warn')
    expect(alignedGate.effectiveReason).toBe('intra-turn-step-rot')
    expect(alignedGate.staleBasis).toBe('intra-turn')

    // When the unified engine explicitly suppressed the alert via the materiality gate on a light
    // session, active compaction must respect that suppression instead of disagreeing with the card.
    const gatedSnap = makeSnapshot({
      level: 'ok',
      triggerReason: 'materiality-gated',
      activeTokens: 100_000,
      contextWindow: 200_000,
      systemAndToolsDefTokens: 12_000,
      effectivePressure: 0.35,
      staleCount: 2,
      staleTokens: 60_000,
      rotRatio: 0.60,
      breakEvenTurns: 7,
    })
    gatedSnap.materialityGateApplied = true
    gatedSnap.axes.rot.basis = 'intra-turn'
    const gatedResult = evaluateActiveCompactionGate({
      snapshot: gatedSnap,
      activeToolItems: items,
      currentStep: 15,
      memory: createEmptySessionCompactionState(),
      compactionRetainRatio: 0.16,
    })
    expect(gatedResult.allow).toBe(false)
    expect(gatedResult.effectiveLevel).toBe('ok')
    expect(gatedResult.suppressionReason).toBe('healthy')
  })

  describe.each([
    { mode: 'ordinary', hostPrune: undefined },
    { mode: 'host prune', hostPrune: { prunedCount: 2, shadowedTokens: 30_000 } },
  ])('$mode stale telemetry', ({ hostPrune }) => {
    it.each([
      { basis: 'intra-turn', stepAge: 11, trigger: 'axis-rot', reason: 'intra-turn-step-rot', window: 'intra-turn >= 11 steps' },
      { basis: 'intra-turn', stepAge: undefined, trigger: 'axis-pressure', reason: 'axis-pressure', window: 'intra-turn >= 10 steps' },
      { basis: 'user-turn', stepAge: undefined, trigger: 'axis-rot', reason: 'axis-rot', window: '> 3 user turns' },
      { basis: undefined, stepAge: undefined, trigger: 'axis-rot', reason: 'axis-rot', window: '> 3 user turns' },
    ] as const)('uses snapshot basis $basis with trigger $trigger', ({ basis, stepAge, trigger, reason, window }) => {
      const snapshot = makeSnapshot({ triggerReason: trigger })
      if (basis !== undefined) snapshot.axes.rot.basis = basis
      if (stepAge !== undefined) snapshot.axes.rot.intraTurnStepAgeTurns = stepAge
      const gate = evaluateActiveCompactionGate({
        snapshot,
        activeToolItems: [
          { toolName: 'read_file', targetSummary: 'live.ts', estimatedTokens: 58_000, stayedTurns: 18, stayedUserTurns: 0 },
        ],
        currentStep: 24,
        memory: createEmptySessionCompactionState(),
        compactionRetainRatio: 0.16,
        ...(hostPrune === undefined ? {} : { hostPrune }),
      })

      expect(gate).toMatchObject({
        allow: true,
        effectiveLevel: hostPrune === undefined ? 'warn' : 'critical',
        effectiveReason: hostPrune === undefined ? reason : 'host-prune-only',
        staleBasis: basis ?? 'user-turn',
        staleCount: 4,
        staleTokens: 55_000,
        staleRatio: 0.46,
        topStaleItems: [{ targetSummary: 'src/index.ts', ageDescriptor: '12 steps' }],
      })
      const advisory = renderContextAdvisory({ snapshot, gate, toolAvailable: true })
      expect(advisory.text).toContain(`Stale tool outputs (${window})`)
      expect(advisory.text).toContain('age=12 steps')
      expect(advisory.text).not.toContain('live.ts')
      expect(advisory.meta).toMatchObject({ staleCount: 4, staleTokens: 55_000, staleRatioPct: 46 })
    })

    it('uses live step-age data for an empty legacy snapshot without changing the trigger', () => {
      const snapshot = makeSnapshot({ triggerReason: 'axis-pressure', staleCount: 0, staleTokens: 0, rotRatio: 0 })
      snapshot.axes.rot.topStaleItems = []
      const policy = resolveActiveCompactionPolicy({ intraTurnStepAgeTurns: 12 })
      const gate = evaluateActiveCompactionGate({
        snapshot,
        activeToolItems: [
          { toolName: 'read_file', targetSummary: 'live.ts', estimatedTokens: 12_000, stayedTurns: 12, stayedUserTurns: 0 },
        ],
        currentStep: 24,
        memory: createEmptySessionCompactionState(),
        compactionRetainRatio: 0.16,
        policy,
        ...(hostPrune === undefined ? {} : { hostPrune }),
      })

      expect(gate).toMatchObject({
        allow: true,
        effectiveReason: hostPrune === undefined ? 'axis-pressure' : 'host-prune-only',
        staleBasis: 'intra-turn',
        staleCount: 1,
        staleTokens: 12_000,
        staleRatio: 0.10,
        topStaleItems: [{ targetSummary: 'live.ts', ageDescriptor: '12 steps' }],
      })
      const advisory = renderContextAdvisory({ snapshot, gate, toolAvailable: true })
      expect(advisory.text).toContain('Stale tool outputs (intra-turn >= 12 steps)')
      expect(advisory.text).toContain('age=12 steps')
    })

    it('uses the live threshold only when live step-age takes over the snapshot', () => {
      const snapshot = makeSnapshot()
      snapshot.axes.rot.basis = 'intra-turn'
      snapshot.axes.rot.intraTurnStepAgeTurns = 10
      const policy = resolveActiveCompactionPolicy({ intraTurnStepAgeTurns: 12 })
      const gate = evaluateActiveCompactionGate({
        snapshot,
        activeToolItems: [
          { toolName: 'read_file', targetSummary: 'live.ts', estimatedTokens: 80_000, stayedTurns: 12, stayedUserTurns: 0 },
        ],
        currentStep: 24,
        memory: createEmptySessionCompactionState(),
        compactionRetainRatio: 0.16,
        policy,
        ...(hostPrune === undefined ? {} : { hostPrune }),
      })

      const usesLive = hostPrune === undefined
      expect(gate).toMatchObject({
        allow: true,
        effectiveLevel: 'critical',
        effectiveReason: usesLive ? 'intra-turn-step-rot' : 'host-prune-only',
        staleBasis: 'intra-turn',
        staleCount: usesLive ? 1 : 4,
        staleTokens: usesLive ? 80_000 : 55_000,
        topStaleItems: [{ targetSummary: usesLive ? 'live.ts' : 'src/index.ts', ageDescriptor: '12 steps' }],
      })
      const advisory = renderContextAdvisory({ snapshot, gate, toolAvailable: true })
      expect(advisory.text).toContain(`Stale tool outputs (intra-turn >= ${usesLive ? 12 : 10} steps)`)
    })
  })

  it('filters out non-actionable trigger reasons (compaction-page-fault and low-pressure axis-locality)', () => {
    const pageFault = evaluateActiveCompactionGate({
      snapshot: makeSnapshot({ level: 'warn', triggerReason: 'compaction-page-fault' }),
      activeToolItems: [],
      currentStep: 20,
      memory: createEmptySessionCompactionState(),
      compactionRetainRatio: 0.16,
    })
    expect(pageFault.allow).toBe(false)
    expect(pageFault.suppressionReason).toBe('non-actionable-reason')

    const localityOnly = evaluateActiveCompactionGate({
      snapshot: makeSnapshot({ level: 'critical', triggerReason: 'axis-locality' }),
      activeToolItems: [],
      currentStep: 20,
      memory: createEmptySessionCompactionState(),
      compactionRetainRatio: 0.16,
    })
    expect(localityOnly.allow).toBe(false)
    expect(localityOnly.suppressionReason).toBe('non-actionable-reason')
  })

  it('enforces the pricing-independent physical compactable floor even on unpriced critical sessions', () => {
    // Huge system+MCP base leaves only ~3K compactable tokens (< 8K floor).
    const snap = makeSnapshot({
      level: 'critical',
      triggerReason: 'axis-pressure',
      activeTokens: 90_000,
      contextWindow: 128_000,
      systemAndToolsDefTokens: 67_000,
      breakEvenTurns: null,
    })
    const phys = estimatePhysicalCompactable({
      snapshot: snap,
      compactionRetainRatio: 0.16,
    })
    expect(phys.compactableTokens).toBeLessThan(DEFAULT_ACTIVE_COMPACTION_POLICY.minCompactableTokens)
    expect(phys.passesGuard).toBe(false)

    const gate = evaluateActiveCompactionGate({
      snapshot: snap,
      activeToolItems: [],
      currentStep: 30,
      memory: createEmptySessionCompactionState(),
      compactionRetainRatio: 0.16,
    })
    expect(gate.allow).toBe(false)
    expect(gate.suppressionReason).toBe('physical-floor')
  })

  it('applies prefix-cache ROI break-even guard to warn while letting critical and high-pressure warn through', () => {
    const lowPressureBadRoi = evaluateActiveCompactionGate({
      snapshot: makeSnapshot({
        level: 'warn',
        triggerReason: 'axis-rot',
        effectivePressure: 0.50,
        breakEvenTurns: 18,
      }),
      activeToolItems: [],
      currentStep: 20,
      memory: createEmptySessionCompactionState(),
      compactionRetainRatio: 0.16,
    })
    expect(lowPressureBadRoi.allow).toBe(false)
    expect(lowPressureBadRoi.suppressionReason).toBe('economics-roi')

    // Pressure >= 0.65 overrides slow break-even.
    const highPressureWarn = evaluateActiveCompactionGate({
      snapshot: makeSnapshot({
        level: 'warn',
        triggerReason: 'axis-pressure',
        effectivePressure: 0.70,
        breakEvenTurns: 18,
      }),
      activeToolItems: [],
      currentStep: 20,
      memory: createEmptySessionCompactionState(),
      compactionRetainRatio: 0.16,
    })
    expect(highPressureWarn.allow).toBe(true)

    // Unpriced session (breakEvenTurns === null) passes economics guard when physical floor passes.
    const unpricedWarn = evaluateActiveCompactionGate({
      snapshot: makeSnapshot({
        level: 'warn',
        triggerReason: 'axis-rot',
        effectivePressure: 0.50,
        breakEvenTurns: null,
      }),
      activeToolItems: [],
      currentStep: 20,
      memory: createEmptySessionCompactionState(),
      compactionRetainRatio: 0.16,
    })
    expect(unpricedWarn.allow).toBe(true)

    // Critical bypasses warn economics guard.
    const criticalBadRoi = evaluateActiveCompactionGate({
      snapshot: makeSnapshot({
        level: 'critical',
        triggerReason: 'axis-pressure',
        effectivePressure: 0.50,
        breakEvenTurns: 25,
      }),
      activeToolItems: [],
      currentStep: 20,
      memory: createEmptySessionCompactionState(),
      compactionRetainRatio: 0.16,
    })
    expect(criticalBadRoi.allow).toBe(true)
  })

  it('enforces cooldowns, warn->critical escalation bypass (with >= 2-step floor), and ignored circuit breaker', () => {
    const warnSnap = makeSnapshot({ level: 'warn', triggerReason: 'axis-rot', breakEvenTurns: 5 })
    const critSnap = makeSnapshot({ level: 'critical', triggerReason: 'axis-pressure', breakEvenTurns: 5 })

    // Failure backoff blocks both warn and critical for K_fail = 4 steps.
    const afterFail = evaluateActiveCompactionGate({
      snapshot: critSnap,
      activeToolItems: [],
      currentStep: 22,
      memory: { ...createEmptySessionCompactionState(), lastFailureStep: 20 },
      compactionRetainRatio: 0.16,
    })
    expect(afterFail.allow).toBe(false)
    expect(afterFail.suppressionReason).toBe('failure-backoff')

    // Warn cooldown (K_warn = 10).
    const warnCooling = evaluateActiveCompactionGate({
      snapshot: warnSnap,
      activeToolItems: [],
      currentStep: 15,
      memory: { ...createEmptySessionCompactionState(), lastAdvisoryStep: 10, lastAdvisoryLevel: 'warn', consecutiveIgnored: 1 },
      compactionRetainRatio: 0.16,
    })
    expect(warnCooling.allow).toBe(false)
    expect(warnCooling.suppressionReason).toBe('advisory-cooldown')

    // Escalation warn -> critical breaks through warn cooldown if sinceCompaction >= 2.
    const escalated = evaluateActiveCompactionGate({
      snapshot: critSnap,
      activeToolItems: [],
      currentStep: 15,
      memory: {
        ...createEmptySessionCompactionState(),
        lastCompactionStep: 12,
        lastAdvisoryStep: 14,
        lastAdvisoryLevel: 'warn',
        consecutiveIgnored: 3, // even after warn circuit breaker hit!
      },
      compactionRetainRatio: 0.16,
    })
    expect(escalated.allow).toBe(true)
    expect(escalated.escalated).toBe(true)

    // Escalation still respects the 2-step post-compaction floor.
    const escalatedTooSoon = evaluateActiveCompactionGate({
      snapshot: critSnap,
      activeToolItems: [],
      currentStep: 13,
      memory: { ...createEmptySessionCompactionState(), lastCompactionStep: 12, lastAdvisoryLevel: 'warn' },
      compactionRetainRatio: 0.16,
    })
    expect(escalatedTooSoon.allow).toBe(false)
    expect(escalatedTooSoon.suppressionReason).toBe('post-compaction-cooldown')

    // Critical circuit breaker stops after 3 consecutive ignored critical advisories.
    const critBreaker = evaluateActiveCompactionGate({
      snapshot: critSnap,
      activeToolItems: [],
      currentStep: 40,
      memory: {
        ...createEmptySessionCompactionState(),
        lastAdvisoryStep: 30,
        lastAdvisoryLevel: 'critical',
        consecutiveIgnored: 3,
      },
      compactionRetainRatio: 0.16,
    })
    expect(critBreaker.allow).toBe(false)
    expect(critBreaker.suppressionReason).toBe('ignored-circuit-breaker')
  })

  it('renders SelfCompact anti-anxiety advisories cleanly and omits compact_context when tool is unavailable', () => {
    const snap = makeSnapshot({ level: 'warn', triggerReason: 'axis-rot', breakEvenTurns: 6 })
    const gate = evaluateActiveCompactionGate({
      snapshot: snap,
      activeToolItems: [],
      currentStep: 20,
      memory: createEmptySessionCompactionState(),
      compactionRetainRatio: 0.16,
    })

    const withTool = renderContextAdvisory({ snapshot: snap, gate, toolAvailable: true })
    expect(withTool.level).toBe('warn')
    expect(withTool.summary).toContain('[WARN]')
    expect(withTool.text).toContain('<system-reminder>')
    expect(withTool.text).toContain('unlimited continuation')
    expect(withTool.text).toContain('C1 Closed-Unit')
    expect(withTool.text).toContain('NOT N1 Not-Stuck')
    expect(withTool.text).toContain('`compact_context`')
    expect(withTool.text).toContain('`defer_compaction`')
    expect(withTool.text).toContain('retain_recent: "normal"')
    expect(withTool.text).toContain('"aggressive"')
    expect(withTool.text).not.toContain('preserve_notes')

    const advisoryOnly = renderContextAdvisory({ snapshot: snap, gate, toolAvailable: false })
    expect(advisoryOnly.text).toContain('<system-reminder>')
    expect(advisoryOnly.text).toContain('unlimited continuation')
    expect(advisoryOnly.text).not.toContain('compact_context')
    expect(advisoryOnly.text).not.toContain('defer_compaction')

    const critSnap = makeSnapshot({ level: 'critical', triggerReason: 'axis-pressure', breakEvenTurns: 4 })
    const critGate = evaluateActiveCompactionGate({
      snapshot: critSnap,
      activeToolItems: [],
      currentStep: 20,
      memory: createEmptySessionCompactionState(),
      compactionRetainRatio: 0.16,
    })
    const critWithTool = renderContextAdvisory({ snapshot: critSnap, gate: critGate, toolAvailable: true })
    expect(critWithTool.level).toBe('critical')
    expect(critWithTool.summary).toContain('[CRITICAL]')
    expect(critWithTool.text).toContain('do NOT rush to finish early')
    expect(critWithTool.text).toContain('retain_recent: "normal"')
    expect(critWithTool.text).toContain('`defer_compaction`')
    expect(critWithTool.text).not.toContain('preserve_notes')

    const failNotice = renderCompactionFailureNotice('range did not shrink')
    expect(failNotice.summary.toLowerCase()).toContain('failed')
    expect(failNotice.text).toContain('range did not shrink')
  })

  it('grades host prune-only rewrites by residual pressure, respects physical floor, and bypasses cooldowns', () => {
    const busyMemory = {
      ...createEmptySessionCompactionState(),
      lastAdvisoryStep: 24,
      lastAdvisoryLevel: 'critical' as const,
      lastCompactionStep: 24,
      lastFailureStep: 24,
      lastDeclineStep: 24,
      consecutiveIgnored: 5,
    }

    // 1. Residual pressure still >= 70% after prune -> CRITICAL escalation bypassing breakers.
    const highPostPruneSnap = makeSnapshot({
      level: 'ok',
      triggerReason: 'healthy',
      effectivePressure: 0.78,
      activeTokens: 150_000,
    })
    const critGate = evaluateActiveCompactionGate({
      snapshot: highPostPruneSnap,
      activeToolItems: [],
      currentStep: 25,
      memory: busyMemory,
      compactionRetainRatio: 0.16,
      hostPrune: { prunedCount: 13, shadowedTokens: 42_710 },
    })
    expect(critGate.allow).toBe(true)
    expect(critGate.effectiveLevel).toBe('critical')
    expect(critGate.effectiveReason).toBe('host-prune-only')
    expect(critGate.escalated).toBe(true)

    const withTool = renderContextAdvisory({ snapshot: highPostPruneSnap, gate: critGate, toolAvailable: true })
    expect(withTool.level).toBe('critical')
    expect(withTool.summary).toContain('[CRITICAL] Host pruned 13 tool result(s)')
    expect(withTool.text).toContain('CRITICAL — host tool-result pruning')
    expect(withTool.text).toContain('13 oversized tool result(s)')
    expect(withTool.text).toContain('~42.7K tokens shadowed')
    expect(withTool.text).toContain('Finish your current coherent step or sub-task cleanly first')
    expect(withTool.text).not.toContain('preserve_notes')
    expect(withTool.text).toContain('`compact_context`')
    expect(withTool.text).toContain('`defer_compaction`')
    expect(withTool.text).toContain('Required: if this step calls any other tool without `compact_context`, you MUST call `defer_compaction` in parallel')
    expect(withTool.text.indexOf('MUST call `defer_compaction` in parallel')).toBeLessThan(
      withTool.text.indexOf('When you call `compact_context`'),
    )
    expect(withTool.text).not.toContain('If you choose NOT to compact on this step')

    const withoutTool = renderContextAdvisory({ snapshot: highPostPruneSnap, gate: critGate, toolAvailable: false })
    expect(withoutTool.level).toBe('critical')
    expect(withoutTool.text).toContain('13 oversized tool result(s)')
    expect(withoutTool.text).not.toContain('compact_context')
    expect(withoutTool.text).not.toContain('defer_compaction')

    // 2. Post-prune occupancy restored to comfortable headroom (< 70%, ok) -> demotes to WARN.
    const calmPostPruneSnap = makeSnapshot({
      level: 'ok',
      triggerReason: 'healthy',
      effectivePressure: 0.59,
      activeTokens: 90_000,
    })
    const warnGate = evaluateActiveCompactionGate({
      snapshot: calmPostPruneSnap,
      activeToolItems: [],
      currentStep: 25,
      memory: busyMemory,
      compactionRetainRatio: 0.16,
      hostPrune: { prunedCount: 13, shadowedTokens: 67_918 },
    })
    expect(warnGate.allow).toBe(true)
    expect(warnGate.effectiveLevel).toBe('warn')
    expect(warnGate.effectiveReason).toBe('host-prune-only')
    expect(warnGate.escalated).toBe(false)

    const warnRendered = renderContextAdvisory({ snapshot: calmPostPruneSnap, gate: warnGate, toolAvailable: true })
    expect(warnRendered.level).toBe('warn')
    expect(warnRendered.summary).toContain('[WARN] Host pruned 13 tool result(s)')
    expect(warnRendered.text).toContain('WARNING — host tool-result pruning')
    expect(warnRendered.text).toContain('Post-prune headroom is healthy right now')
    expect(warnRendered.text).toContain('If you choose NOT to compact on this step and are continuing with other tool calls, call `defer_compaction` in parallel')
    expect(warnRendered.text).not.toContain('Required: if this step calls any other tool')

    // 3. Post-prune compactable history below physical floor -> suppressed cleanly.
    const floorPostPruneSnap = makeSnapshot({
      level: 'ok',
      triggerReason: 'healthy',
      effectivePressure: 0.45,
      activeTokens: 60_000,
      contextWindow: 128_000,
      systemAndToolsDefTokens: 38_000,
    })
    const floorGate = evaluateActiveCompactionGate({
      snapshot: floorPostPruneSnap,
      activeToolItems: [],
      currentStep: 25,
      memory: busyMemory,
      compactionRetainRatio: 0.16,
      hostPrune: { prunedCount: 4, shadowedTokens: 35_000 },
    })
    expect(floorGate.allow).toBe(false)
    expect(floorGate.suppressionReason).toBe('physical-floor')
  })

  it('enforces decline-cooldown after explicit deferral while allowing warn->critical escalation', () => {
    const warnSnap = makeSnapshot({ level: 'warn', triggerReason: 'axis-rot', breakEvenTurns: 5 })
    const critSnap = makeSnapshot({ level: 'critical', triggerReason: 'axis-pressure', breakEvenTurns: 5 })

    const cooling = evaluateActiveCompactionGate({
      snapshot: warnSnap,
      activeToolItems: [],
      currentStep: 24,
      memory: {
        ...createEmptySessionCompactionState(),
        lastAdvisoryStep: 10,
        lastAdvisoryLevel: 'warn',
        lastDeclineStep: 20,
        consecutiveDeclined: 1,
      },
      compactionRetainRatio: 0.16,
    })
    expect(cooling.allow).toBe(false)
    expect(cooling.suppressionReason).toBe('decline-cooldown')

    // After declineCooldownSteps (default 6), warn is allowed again.
    const expired = evaluateActiveCompactionGate({
      snapshot: warnSnap,
      activeToolItems: [],
      currentStep: 26,
      memory: {
        ...createEmptySessionCompactionState(),
        lastAdvisoryStep: 10,
        lastAdvisoryLevel: 'warn',
        lastDeclineStep: 20,
        consecutiveDeclined: 1,
      },
      compactionRetainRatio: 0.16,
    })
    expect(expired.allow).toBe(true)

    // Escalation warn -> critical bypasses decline-cooldown immediately.
    const escalated = evaluateActiveCompactionGate({
      snapshot: critSnap,
      activeToolItems: [],
      currentStep: 21,
      memory: {
        ...createEmptySessionCompactionState(),
        lastAdvisoryStep: 20,
        lastAdvisoryLevel: 'warn',
        lastDeclineStep: 20,
        consecutiveDeclined: 1,
      },
      compactionRetainRatio: 0.16,
    })
    expect(escalated.allow).toBe(true)
    expect(escalated.escalated).toBe(true)
  })

  it('bypasses economics-roi suppression and promotes moderate-pressure healthy sessions during a zero-loss compaction window', () => {
    const painlessWindow = {
      active: true,
      missFromMs: 15 * 60_000,
      idleMs: 18 * 60_000,
      lastTurnEndedAt: 1_770_000_000_000,
    }

    // 1. Warn with slow break-even (25 > 12) normally suppressed by economics-roi, but allowed in zero-loss window
    const slowWarn = makeSnapshot({
      level: 'warn',
      triggerReason: 'axis-rot',
      effectivePressure: 0.50,
      breakEvenTurns: 25,
    })
    const blockedWithoutWindow = evaluateActiveCompactionGate({
      snapshot: slowWarn,
      activeToolItems: [],
      currentStep: 15,
      memory: createEmptySessionCompactionState(),
      compactionRetainRatio: 0.16,
    })
    expect(blockedWithoutWindow.allow).toBe(false)
    expect(blockedWithoutWindow.suppressionReason).toBe('economics-roi')

    const allowedWithWindow = evaluateActiveCompactionGate({
      snapshot: {
        ...slowWarn,
        economics: { ...slowWarn.economics, painlessCompactionWindow: painlessWindow },
      },
      activeToolItems: [],
      currentStep: 15,
      memory: createEmptySessionCompactionState(),
      compactionRetainRatio: 0.16,
    })
    expect(allowedWithWindow.allow).toBe(true)
    expect(allowedWithWindow.painlessCompactionWindow).toEqual(painlessWindow)

    // 2. Healthy session at 55% pressure promoted to priority zero-loss compaction window
    const moderateOk = makeSnapshot({
      level: 'ok',
      triggerReason: 'healthy',
      effectivePressure: 0.55,
      activeTokens: 88_000,
      breakEvenTurns: 18,
    })
    const promoted = evaluateActiveCompactionGate({
      snapshot: {
        ...moderateOk,
        economics: { ...moderateOk.economics, painlessCompactionWindow: painlessWindow },
      },
      activeToolItems: [],
      currentStep: 15,
      memory: createEmptySessionCompactionState(),
      compactionRetainRatio: 0.16,
    })
    expect(promoted.allow).toBe(true)
    expect(promoted.effectiveLevel).toBe('warn')
    expect(promoted.effectiveReason).toBe('painless-compaction-window')

    const rendered = renderContextAdvisory({
      snapshot: {
        ...moderateOk,
        economics: { ...moderateOk.economics, painlessCompactionWindow: painlessWindow },
      },
      gate: promoted,
      toolAvailable: true,
    })
    expect(rendered.text).toContain('zero-loss compaction window')
    expect(rendered.text).toContain('ZERO-LOSS WINDOW active')
    expect(rendered.meta.kind === 'advisory' && rendered.meta.painlessWindow).toBe(true)

    // 3. Light healthy session (30% pressure, 0% rot) is NOT promoted even in zero-loss window
    const lightOk = makeSnapshot({
      level: 'ok',
      triggerReason: 'healthy',
      effectivePressure: 0.30,
      activeTokens: 48_000,
    })
    const stayedHealthy = evaluateActiveCompactionGate({
      snapshot: {
        ...lightOk,
        economics: { ...lightOk.economics, painlessCompactionWindow: painlessWindow },
      },
      activeToolItems: [],
      currentStep: 15,
      memory: createEmptySessionCompactionState(),
      compactionRetainRatio: 0.16,
    })
    expect(stayedHealthy.allow).toBe(false)
    expect(stayedHealthy.suppressionReason).toBe('healthy')
  })
})
