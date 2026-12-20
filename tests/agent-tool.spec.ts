import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import {
  assertObjectJsonSchema,
  ToolArgsError,
  validateJsonSchemaValue,
  type JsonSchemaNode,
  type ToolDefinition,
  type ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import { createTokenUsageStatsTool, TOKEN_USAGE_STATS_TOOL_NAME } from '../src/agent-tool.ts'
import * as plugin from '../src/index.ts'
import type { SessionContextHealthSnapshot } from '../src/wire.ts'

class MockSessions extends Service {
  constructor(ctx: Context) {
    super(ctx, 'sessions')
  }

  list(): Array<{ id: string; snapshotEvents(): unknown[] }> {
    return []
  }
}

class MockSessionPersistence extends Service {
  constructor(ctx: Context) {
    super(ctx, 'sessionPersistence')
  }

  async list(): Promise<Array<{ header: { id: string } }>> {
    return []
  }
}

class MockTools extends Service {
  readonly definitions = new Map<string, ToolDefinition>()
  readonly disposes: string[] = []

  constructor(ctx: Context) {
    super(ctx, 'tools')
  }

  register(def: ToolDefinition): () => void {
    this.definitions.set(def.name, def)
    return () => {
      this.disposes.push(def.name)
      this.definitions.delete(def.name)
    }
  }
}

function makeExec(overrides: {
  signal?: AbortSignal
  agentId?: string
} = {}): ToolRunContext {
  const controller = new AbortController()
  return {
    callId: 'call-1' as ToolRunContext['callId'],
    rootCallId: 'call-1' as ToolRunContext['rootCallId'],
    name: TOKEN_USAGE_STATS_TOOL_NAME,
    arguments: {},
    token: Symbol('token') as ToolRunContext['token'],
    signal: overrides.signal ?? controller.signal,
    ...(overrides.agentId !== undefined
      ? { agent: { id: overrides.agentId } as unknown as NonNullable<ToolRunContext['agent']> }
      : {}),
    deferContext: () => {},
    concludeTurn: () => {},
  }
}

function updateVolatileConfig(ctx: Context, update: Partial<plugin.Config>): void {
  const runtime = ctx.registry.get(plugin) as { fibers?: Iterable<{ config?: plugin.Config }> } | undefined
  const fiber = runtime?.fibers ? Array.from(runtime.fibers)[0] : undefined
  if (fiber) {
    fiber.config = { ...fiber.config, ...update }
  }
  ctx.emit('loader/volatile-update', [Object.keys(update)])
}

async function seedToolDataDir(): Promise<{ dir: string; nowMs: number }> {
  const dir = await mkdtemp(join(tmpdir(), 'token-usage-agent-tool-'))
  // 2026-12-06 15:00 UTC+8 (peak window 14:00-18:00)
  const todayPeakMs = Date.UTC(2026, 11, 6, 7, 0, 0)
  const todayOffMs = Date.UTC(2026, 11, 6, 1, 0, 0)
  const twoDaysAgoMs = Date.UTC(2026, 11, 4, 4, 0, 0)
  const fortyDaysAgoMs = Date.UTC(2026, 9, 25, 4, 0, 0)

  const records = [
    {
      requestId: 'r-today-root',
      time: todayOffMs,
      sessionId: 'sess-a',
      model: 'deepseek-chat',
      provider: 'ds-main',
      usage: { inputTokens: 1_000_000, outputTokens: 250_000, cacheReadTokens: 1_000_000 },
    },
    {
      requestId: 'r-today-child',
      time: todayPeakMs,
      sessionId: 'sess-a-child',
      model: 'ds-alias',
      provider: 'ds-main',
      usage: { inputTokens: 500_000, outputTokens: 0, cacheReadTokens: 500_000 },
    },
    {
      requestId: 'r-today-b',
      time: todayOffMs + 60_000,
      sessionId: 'sess-b',
      model: 'deepseek-reasoner',
      provider: 'ds-alt',
      usage: { inputTokens: 200_000, outputTokens: 100_000, cacheReadTokens: 0 },
    },
    {
      requestId: 'r-2d',
      time: twoDaysAgoMs,
      sessionId: 'sess-c',
      model: 'deepseek-chat',
      usage: { inputTokens: 100_000, outputTokens: 50_000 },
    },
    {
      requestId: 'r-40d',
      time: fortyDaysAgoMs,
      sessionId: 'sess-old',
      model: 'deepseek-chat',
      usage: { inputTokens: 300_000, outputTokens: 100_000 },
    },
  ]

  const byDay = new Map<string, string[]>()
  for (const row of records) {
    const dt = new Date(row.time)
    const day = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
    const list = byDay.get(day) ?? []
    list.push(JSON.stringify(row))
    byDay.set(day, list)
  }
  for (const [day, lines] of byDay) {
    await writeFile(join(dir, `usage-${day}.jsonl`), lines.join('\n') + '\n')
  }

  await writeFile(join(dir, 'sessions.json'), JSON.stringify({
    'sess-a': { title: 'Main Alpha', cwd: 'D:/Code/proj-alpha' },
    'sess-a-child': { parentSession: 'sess-a', origin: 'subagent' },
    'sess-b': { title: 'Beta Work', cwd: 'D:/Code/proj-beta' },
    'sess-c': { title: 'Gamma Work', cwd: 'D:/Code/proj-gamma' },
    'sess-old': { title: 'Old Archive' },
  }))

  await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
    version: 1,
    updatedAt: 1_780_000_000,
    currency: 'RMB',
    usdExchangeRate: 8,
    models: [
      {
        modelId: 'deepseek-chat',
        aliasPatterns: ['^ds-alias$'],
        inputCostPerMillion: 2,
        outputCostPerMillion: 4,
        cacheReadCostPerMillion: 0.5,
        dailySlots: [
          {
            windows: [{ startMinute: 14 * 60, endMinute: 18 * 60 }],
            inputCostPerMillion: 4,
            outputCostPerMillion: 8,
            cacheReadCostPerMillion: 1,
          },
        ],
      },
      {
        modelId: 'deepseek-reasoner',
        inputCostPerMillion: 4,
        outputCostPerMillion: 16,
      },
    ],
  }))

  return { dir, nowMs: todayPeakMs }
}

function assertStrictObjectClosure(node: JsonSchemaNode, path = '$'): void {
  if (node.oneOf !== undefined) {
    node.oneOf.forEach((branch, index) => {
      assertStrictObjectClosure(branch, `${path}.oneOf[${String(index)}]`)
    })
  }
  if (node.type === 'object') {
    expect(node.additionalProperties, `${path} must set additionalProperties: false`).toBe(false)
    for (const [key, child] of Object.entries(node.properties ?? {})) {
      assertStrictObjectClosure(child, `${path}.${key}`)
    }
  }
  if (node.type === 'array' && node.items !== undefined) {
    assertStrictObjectClosure(node.items, `${path}[]`)
  }
}

function assertValidOutput(tool: ToolDefinition, value: unknown): void {
  assertObjectJsonSchema(tool.output.schema)
  assertStrictObjectClosure(tool.output.schema)
  const violations = validateJsonSchemaValue(tool.output.schema, value, '$')
  expect(violations).toEqual([])
}

describe('token_usage_stats agent tool', () => {
  let ctx: Context | undefined

  afterEach(() => {
    if (ctx !== undefined) {
      ctx.registry.delete(plugin)
      ctx = undefined
    }
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('validates invalid arguments with ToolArgsError and handles AbortSignal cancellation', async () => {
    const { dir, nowMs } = await seedToolDataDir()
    const tool = createTokenUsageStatsTool({ dir: () => dir, now: () => nowMs })

    await expect(tool.execute({ range: 'custom', from: '2026-12-01' }, makeExec())).rejects.toMatchObject({
      violations: ['from and to are required when range is custom'],
    })
    await expect(tool.execute({ range: 'custom', from: '2026-02-31', to: '1900-02-29' }, makeExec())).rejects.toMatchObject({
      violations: ['from must be a valid YYYY-MM-DD date', 'to must be a valid YYYY-MM-DD date'],
    })
    await expect(tool.execute({ range: 'custom', from: '2026-12-06', to: '2026-12-01' }, makeExec())).rejects.toMatchObject({
      violations: ['from must not be after to'],
    })
    await expect(tool.execute({ range: 'all', from: '' }, makeExec())).rejects.toMatchObject({
      violations: ['from must be a valid YYYY-MM-DD date'],
    })
    await expect(tool.execute({ limit: 0 }, makeExec())).rejects.toBeInstanceOf(ToolArgsError)
    await expect(tool.execute({ limit: 21 }, makeExec())).rejects.toBeInstanceOf(ToolArgsError)
    await expect(tool.execute({ limit: 2.5 }, makeExec())).rejects.toBeInstanceOf(ToolArgsError)
    await expect(tool.execute({ scope: 'current_session' }, makeExec())).rejects.toBeInstanceOf(ToolArgsError)
    await expect(tool.execute({ sessionId: '   ' }, makeExec())).rejects.toBeInstanceOf(ToolArgsError)

    const ac = new AbortController()
    ac.abort(new Error('cancelled by caller'))
    await expect(tool.execute({}, makeExec({ signal: ac.signal }))).rejects.toThrow('cancelled by caller')
  })

  it('accepts leap days and preserves omitted range bounds for the all preset', async () => {
    const { dir, nowMs } = await seedToolDataDir()
    const tool = createTokenUsageStatsTool({ dir: () => dir, now: () => nowMs })

    const from = await tool.execute({ range: 'all', from: '0004-02-29' }, makeExec())
    const to = await tool.execute({ range: 'all', to: '2028-02-29' }, makeExec())
    expect(from).toMatchObject({ range: { preset: 'all', scope: 'global', from: '0004-02-29' }, totals: { requests: 5 } })
    expect(from).not.toHaveProperty('range.to')
    expect(to).toMatchObject({ range: { preset: 'all', scope: 'global', to: '2028-02-29' }, totals: { requests: 5 } })
    expect(to).not.toHaveProperty('range.from')
  })

  it('produces schema-valid compact JSON across ranges, groupBy dimensions, budget, and contextHealth', async () => {
    const { dir, nowMs } = await seedToolDataDir()
    const fakeHealth: SessionContextHealthSnapshot = {
      sessionId: 'sess-a',
      computedAt: nowMs,
      lastSeq: 12,
      isStreamingStale: false,
      currency: 'CNY',
      pricingReliable: true,
      level: 'warn',
      materialityGateApplied: false,
      triggerReason: 'axis-rot',
      composition: {
        source: 'official-projection',
        contextWindow: 128_000,
        activeTokens: 64_000,
        compactionTriggerTokens: 96_000,
        compactionHeadroomTokens: 20_000,
        outputReserveTokens: 8_192,
        buckets: {
          systemAndToolsDefTokens: 10_000,
          conversationAndInjectedTokens: 40_000,
          activeReasoningTokens: 4_000,
          toolCallsAndResultsTokens: 10_000,
        },
      },
      avoidableWaste: {
        total: 0.5,
        shareOfSessionCost: 0.1,
        cacheWasteCost: 0.1,
        staleDragCost: 0.4,
        failedRetryCost: 0,
      },
      economics: {
        turnFloorCost: 0.1,
        tokensToTrigger: 32_000,
        estimatedTurnsToTrigger: 8,
        breakEvenTurns: 4,
        breakEvenBreakdown: null,
      },
      axes: {
        locality: { level: 'ok', steadyTurnCount: 5, recentAvgPrefixRetention: 0.9, cacheWasteCost: 0.1 },
        rot: { level: 'warn', graceTurnsTau: 3, staleCount: 4, staleTokens: 8_000, rotRatio: 0.125, staleTaxRatio: 0.2, staleDragCost: 0.4, topStaleItems: [] },
        pressure: { level: 'ok', effectivePressure: 0.667, latestCompactionPageFaults: 0 },
      },
      compactionRois: [],
    }

    let healthEnabled = true
    const tool = createTokenUsageStatsTool({
      dir: () => dir,
      currency: () => 'CNY',
      providerNames: async () => ({ 'ds-main': 'DeepSeek Official', 'ds-alt': 'Backup Route' }),
      budgetConfig: () => ({ daily: { cny: 10 }, monthly: { cny: 100 }, warnRatio: 0.8, hardBlock: true }),
      contextHealthEnabled: () => healthEnabled,
      contextHealth: async () => fakeHealth,
      now: () => nowMs,
    })

    expect(tool.name).toBe(TOKEN_USAGE_STATS_TOOL_NAME)
    expect(tool.timeoutMs).toBe(10_000)
    expect(tool.isConcurrencySafe?.({})).toBe(true)

    // 1. Default today + summary + global (no contextHealth in global scope, budget present)
    const todaySummary = await tool.execute({}, makeExec()) as Record<string, unknown>
    assertValidOutput(tool, todaySummary)
    expect(todaySummary).toMatchObject({
      currency: 'CNY',
      costState: 'ready',
      range: { preset: 'today', scope: 'global', from: '2026-12-06', to: '2026-12-06' },
      totals: {
        requests: 3,
        failures: 0,
        cost: 8.4, // 3.5 + 2.5 (peak) + 2.4
        peakCost: 2.5,
      },
      budget: {
        hardBlock: true,
        costReady: true,
        daily: { spent: 8.4, limit: 10, ratio: 0.84, status: 'warn' },
        monthly: { spent: 8.8, limit: 100, ratio: 0.088, status: 'ok' },
      },
    })
    expect(todaySummary.contextHealth).toBeUndefined()
    expect(todaySummary.groups).toBeUndefined()

    // 2. Render & presentation hooks
    const rendered = tool.output.render({}, todaySummary as never)
    expect(rendered).toEqual([{ type: 'text', text: JSON.stringify(todaySummary) }])
    const meta = tool.output.presentationMeta?.({}, todaySummary as never)
    const callView = tool.presentCall?.({ range: '7d', groupBy: 'model' })
    expect(callView).toMatchObject({ card: 'generic', kind: 'read' })
    const resView = tool.presentResult?.({}, { content: rendered, isError: false, meta })
    expect(resView).toMatchObject({ card: 'generic' })

    // 3. current_session from exec.agent.id with contextHealthEnabled = true -> folds subtree + attaches contextHealth
    const sessionRes = await tool.execute(
      { scope: 'current_session', range: 'today' },
      makeExec({ agentId: 'sess-a' }),
    ) as Record<string, unknown>
    assertValidOutput(tool, sessionRes)
    expect(sessionRes).toMatchObject({
      range: { preset: 'today', scope: 'current_session', sessionId: 'sess-a' },
      totals: { requests: 2, cost: 6, peakCost: 2.5 },
      contextHealth: {
        status: 'warn',
        activeTokens: 64_000,
        contextLimit: 128_000,
        utilization: 0.5,
        staleToolsCount: 4,
      },
    })

    // Explicit sessionId overrides scope='global', and contextHealthEnabled=false hides contextHealth
    healthEnabled = false
    const overrideRes = await tool.execute(
      { scope: 'global', sessionId: 'sess-a', range: 'today' },
      makeExec(),
    ) as Record<string, unknown>
    assertValidOutput(tool, overrideRes)
    expect(overrideRes.range).toMatchObject({ scope: 'current_session', sessionId: 'sess-a' })
    expect(overrideRes.contextHealth).toBeUndefined()

    // 4. All groupBy dimensions + limit truncation + range presets
    for (const groupBy of ['day', 'project', 'model', 'session', 'provider'] as const) {
      const grouped = await tool.execute({ range: 'all', groupBy, limit: 2 }, makeExec()) as {
        groups: Array<{ key: string; cost?: number; totalTokens: number }>
        totalGroups: number
        truncated: boolean
      }
      assertValidOutput(tool, grouped)
      expect(grouped.groups.length).toBeLessThanOrEqual(2)
      expect(grouped.totalGroups).toBeGreaterThanOrEqual(grouped.groups.length)
      if (grouped.groups.length === 2) {
        const first = grouped.groups[0]!
        const second = grouped.groups[1]!
        expect((first.cost ?? 0) >= (second.cost ?? 0)).toBe(true)
      }
    }

    // 5. 7d / 30d / custom presets
    for (const args of [
      { range: '7d' as const },
      { range: '30d' as const },
      { range: 'custom' as const, from: '2026-12-04', to: '2026-12-06' },
    ]) {
      const res = await tool.execute(args, makeExec())
      assertValidOutput(tool, res)
    }

    // 6. USD currency conversion & pricing-unavailable budget null fields
    const usdDir = await mkdtemp(join(tmpdir(), 'token-usage-tool-noprice-'))
    const usdTool = createTokenUsageStatsTool({
      dir: () => usdDir,
      currency: () => 'USD',
      budgetConfig: () => ({ daily: { usd: 5 }, hardBlock: false }),
      now: () => nowMs,
    })
    const unready = await usdTool.execute({}, makeExec()) as Record<string, unknown>
    assertValidOutput(usdTool, unready)
    expect(unready).toMatchObject({
      currency: 'USD',
      costState: 'pricing-unavailable',
      budget: {
        hardBlock: false,
        costReady: false,
        daily: { spent: null, limit: 5, ratio: null, status: null },
      },
    })
  })

  it('registers token_usage_stats only when agentToolEnabled is true and hot-swaps via loader/volatile-update', async () => {
    const home = await mkdtemp(join(tmpdir(), 'token-usage-tool-hot-'))
    vi.stubEnv('DSH_HOME', home)
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })))

    ctx = new Context()
    await ctx.plugin(MockSessions)
    await ctx.plugin(MockSessionPersistence)
    await ctx.plugin(MockTools)
    const tools = ctx.get('tools') as unknown as MockTools
    await ctx.plugin(plugin, {})

    // Default: disabled -> tool must not be registered
    expect(tools.definitions.has(TOKEN_USAGE_STATS_TOOL_NAME)).toBe(false)

    // Flip on via volatile update
    updateVolatileConfig(ctx, { agentToolEnabled: true })
    expect(tools.definitions.has(TOKEN_USAGE_STATS_TOOL_NAME)).toBe(true)

    // Repeated volatile update while enabled should not double-register
    updateVolatileConfig(ctx, { agentToolEnabled: true })
    expect(tools.definitions.size).toBe(1)

    // Flip off via volatile update -> exact disposer removes tool
    updateVolatileConfig(ctx, { agentToolEnabled: false })
    expect(tools.definitions.has(TOKEN_USAGE_STATS_TOOL_NAME)).toBe(false)
    expect(tools.disposes).toEqual([TOKEN_USAGE_STATS_TOOL_NAME])

    // Fresh mount with agentToolEnabled: true registers immediately
    ctx.registry.delete(plugin)
    await ctx.plugin(plugin, { agentToolEnabled: true })
    expect(tools.definitions.has(TOKEN_USAGE_STATS_TOOL_NAME)).toBe(true)
  })

  it('excludes configured providers from cost & budget while surfacing schema-valid excludedCost, excludedProviders, and costExcluded', async () => {
    const { dir, nowMs } = await seedToolDataDir()
    let excluded = new Set(['ds-main', 'unused-plan'])
    let currency: 'CNY' | 'USD' = 'CNY'

    const tool = createTokenUsageStatsTool({
      dir: () => dir,
      currency: () => currency,
      providerNames: async () => ({ 'ds-main': 'DeepSeek Official', 'ds-alt': 'Backup Route' }),
      budgetConfig: () => ({ daily: { cny: 10, usd: 2 }, monthly: { cny: 100, usd: 20 }, warnRatio: 0.8, hardBlock: true }),
      excludedCostProviders: () => excluded,
      now: () => nowMs,
    })

    // 1. CNY: ds-main (3.5 + 2.5 = 6.0) excluded, ds-alt (2.4) remains billed; monthly has 0.4 unattributed + 2.4 = 2.8
    const summaryCny = await tool.execute({ range: 'today', groupBy: 'provider' }, makeExec()) as Record<string, unknown>
    assertValidOutput(tool, summaryCny)
    expect(summaryCny).toMatchObject({
      currency: 'CNY',
      costState: 'ready',
      excludedProviders: ['ds-main', 'unused-plan'],
      totals: {
        requests: 3,
        cost: 2.4,
        excludedCost: 6,
      },
      budget: {
        hardBlock: true,
        costReady: true,
        daily: { spent: 2.4, limit: 10, ratio: 0.24, status: 'ok' },
        monthly: { spent: 2.8, limit: 100, ratio: 0.028, status: 'ok' },
      },
    })
    expect((summaryCny.totals as Record<string, unknown>).peakCost).toBeUndefined()
    const providerGroups = summaryCny.groups as Array<{ key: string; cost?: number; costExcluded?: boolean }>
    const dsMain = providerGroups.find(g => g.key === 'ds-main')!
    const dsAlt = providerGroups.find(g => g.key === 'ds-alt')!
    expect(dsMain).toMatchObject({ key: 'ds-main', label: 'DeepSeek Official', cost: 0, costExcluded: true })
    expect(dsAlt).toMatchObject({ key: 'ds-alt', label: 'Backup Route', cost: 2.4 })
    expect('costExcluded' in dsAlt).toBe(false)

    // 2. USD conversion on excludedCost
    currency = 'USD'
    const summaryUsd = await tool.execute({ range: 'today' }, makeExec()) as Record<string, unknown>
    assertValidOutput(tool, summaryUsd)
    expect(summaryUsd.totals).toMatchObject({
      cost: 0.3, // 2.4 / 8
      excludedCost: 0.75, // 6 / 8
    })

    // 3. Configured excluded provider with no matching records in window -> keeps excludedProviders, omits totals.excludedCost
    currency = 'CNY'
    excluded = new Set(['unused-plan'])
    const noHit = await tool.execute({ range: 'today' }, makeExec()) as Record<string, unknown>
    assertValidOutput(tool, noHit)
    expect(noHit.excludedProviders).toEqual(['unused-plan'])
    expect((noHit.totals as Record<string, unknown>).excludedCost).toBeUndefined()
    expect(noHit.totals).toMatchObject({ cost: 8.4, peakCost: 2.5 })

    // 4. Empty excluded set -> omits excludedProviders and excludedCost
    excluded = new Set()
    const clean = await tool.execute({ range: 'today' }, makeExec()) as Record<string, unknown>
    assertValidOutput(tool, clean)
    expect('excludedProviders' in clean).toBe(false)
    expect((clean.totals as Record<string, unknown>).excludedCost).toBeUndefined()
  })

  it('declares budget.providers strictly in outputSchema and validates provider budget payloads recursively', async () => {
    const { dir, nowMs } = await seedToolDataDir()
    const tool = createTokenUsageStatsTool({
      dir: () => dir,
      currency: () => 'CNY',
      providerNames: async () => ({ 'ds-main': 'DeepSeek Official' }),
      budgetConfig: () => ({
        daily: { cny: 20 },
        monthly: { cny: 200 },
        warnRatio: 0.8,
        hardBlock: false,
        providers: {
          'ds-main': {
            daily: { cny: 5 },
            monthly: { cny: 50 },
            hardBlock: true,
          },
          'ds-alt': {
            daily: { cny: 10 },
            hardBlock: false,
          },
        },
      }),
      excludedCostProviders: () => new Set(['ds-alt']),
      now: () => nowMs,
    })

    const res = await tool.execute({ range: 'today' }, makeExec()) as Record<string, unknown>
    assertValidOutput(tool, res)
    expect(res.budget).toMatchObject({
      hardBlock: false,
      costReady: true,
      daily: { spent: 6, limit: 20, ratio: 0.3, status: 'ok' },
      monthly: { spent: 6.4, limit: 200, ratio: 0.032, status: 'ok' },
      providers: [
        {
          provider: 'ds-alt',
          hardBlock: false,
          excludedFromCost: true,
          overall: 'ok',
          blocked: false,
          daily: { spent: 0, limit: 10, ratio: 0, status: 'ok' },
        },
        {
          provider: 'ds-main',
          displayName: 'DeepSeek Official',
          hardBlock: true,
          excludedFromCost: false,
          overall: 'exceeded',
          blocked: true,
          daily: { spent: 6, limit: 5, ratio: 1.2, status: 'exceeded' },
          monthly: { spent: 6, limit: 50, ratio: 0.12, status: 'ok' },
        },
      ],
    })
    const providers = (res.budget as { providers: Array<Record<string, unknown>> }).providers
    expect('displayName' in providers[0]!).toBe(false)
    expect('monthly' in providers[0]!).toBe(false)

    // pricing-unavailable: nullable overall & period fields stay strictly schema-valid
    const emptyDir = await mkdtemp(join(tmpdir(), 'token-usage-tool-prov-noprice-'))
    const unreadyTool = createTokenUsageStatsTool({
      dir: () => emptyDir,
      currency: () => 'CNY',
      providerNames: async () => ({ 'ds-main': 'DeepSeek Official' }),
      budgetConfig: () => ({
        providers: {
          'ds-main': {
            daily: { cny: 5 },
            monthly: { cny: 50 },
            hardBlock: true,
          },
        },
      }),
      now: () => nowMs,
    })
    const unready = await unreadyTool.execute({}, makeExec()) as Record<string, unknown>
    assertValidOutput(unreadyTool, unready)
    expect(unready.budget).toMatchObject({
      hardBlock: false,
      costReady: false,
      providers: [
        {
          provider: 'ds-main',
          displayName: 'DeepSeek Official',
          hardBlock: true,
          excludedFromCost: false,
          overall: null,
          blocked: false,
          daily: { spent: null, limit: 5, ratio: null, status: null },
          monthly: { spent: null, limit: 50, ratio: null, status: null },
        },
      ],
    })

    // Reject an undeclared field under budget.providers[0] to confirm strict additionalProperties: false enforcement
    const withExtra = structuredClone(res) as { budget: { providers: Array<Record<string, unknown>> } }
    withExtra.budget.providers[0]!.unexpected = true
    expect(validateJsonSchemaValue(tool.output.schema, withExtra, '$')).toContain(
      '"$.budget.providers[0].unexpected" is not a declared property (additionalProperties: false)',
    )
  })
})
