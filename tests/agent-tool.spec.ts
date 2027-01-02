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
import * as quotaPlugin from '../src/quota/plugin.ts'
import type { QuotaOverviewPayload, SessionContextHealthSnapshot } from '../src/wire.ts'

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

  it('validates and applies project, provider, and model filters accurately', async () => {
    const { dir, nowMs } = await seedToolDataDir()
    const tool = createTokenUsageStatsTool({
      dir: () => dir,
      currency: () => 'CNY',
      now: () => nowMs,
    })

    // Validation guards
    await expect(tool.execute({ project: '   ' }, makeExec())).rejects.toMatchObject({
      violations: ['project must be a non-empty string'],
    })
    await expect(tool.execute({ provider: '' }, makeExec())).rejects.toMatchObject({
      violations: ['provider must be a non-empty string'],
    })
    await expect(tool.execute({ model: '  ' }, makeExec())).rejects.toMatchObject({
      violations: ['model must be a non-empty string'],
    })
    await expect(
      tool.execute({ scope: 'current_session', project: 'proj-alpha' }, makeExec({ agentId: 'sess-a' })),
    ).rejects.toMatchObject({
      violations: ['project filter is only supported when scope is global'],
    })

    // Filter by project (includes subagent subtree of sess-a)
    const byProject = await tool.execute({ range: 'today', project: 'proj-alpha' }, makeExec()) as Record<string, unknown>
    assertValidOutput(tool, byProject)
    expect(byProject).toMatchObject({
      filters: { project: 'proj-alpha' },
      totals: { requests: 2, cost: 6, peakCost: 2.5 },
    })

    // Filter by untitled project (__untitled__) across all time
    const untitled = await tool.execute({ range: 'all', project: '__untitled__' }, makeExec()) as Record<string, unknown>
    assertValidOutput(tool, untitled)
    expect(untitled).toMatchObject({
      filters: { project: '__untitled__' },
      totals: { requests: 1, totalTokens: 400_000 },
    })

    // Filter by provider + canonical model alias resolution (ds-alias folds into deepseek-chat)
    const byProviderModel = await tool.execute(
      { range: 'today', provider: 'ds-main', model: 'deepseek-chat', groupBy: 'model' },
      makeExec(),
    ) as Record<string, unknown>
    assertValidOutput(tool, byProviderModel)
    expect(byProviderModel).toMatchObject({
      filters: { provider: 'ds-main', model: 'deepseek-chat' },
      totals: { requests: 2, cost: 6 },
      groups: [{ key: 'deepseek-chat', requests: 2, cost: 6 }],
    })

    // Filter by missing provider (__missing__)
    const missingProvider = await tool.execute({ range: 'all', provider: '__missing__' }, makeExec()) as Record<string, unknown>
    assertValidOutput(tool, missingProvider)
    expect(missingProvider).toMatchObject({
      filters: { provider: '__missing__' },
      totals: { requests: 2 },
    })

    // presentCall echoes active filters concisely
    const callView = tool.presentCall?.({ range: '7d', groupBy: 'model', project: 'proj-alpha', provider: 'ds-main' })
    expect(callView?.title).toContain('project=proj-alpha')
    expect(callView?.title).toContain('provider=ds-main')
  })

  it('queries sanitized provider quotas only when requested, respects filters/limits, and degrades safely', async () => {
    const { dir, nowMs } = await seedToolDataDir()
    const quotaPayload: QuotaOverviewPayload = {
      status: 'ok',
      fetchedAt: nowMs,
      intervalSec: 60,
      items: [
        {
          status: 'ok',
          provider: 'zai-coding-cn',
          providerName: '智谱 GLM',
          adapterId: 'zhipu',
          fetchedAt: nowMs,
          intervalSec: 60,
          planTier: 'Max',
          mergedProviders: ['zai-anthropic'],
          windows: [
            { tier: 'five_hour', usedPercent: 32.5, remainingPercent: 67.5, resetAt: nowMs + 3_600_000, pool: 'internal-pool' },
            { tier: 'weekly', usedPercent: 18, resetAt: nowMs + 86_400_000 },
          ],
        },
        {
          status: 'ok',
          provider: 'deepseek-official',
          providerName: 'DeepSeek API',
          adapterId: 'deepseek-balance',
          fetchedAt: nowMs,
          intervalSec: 60,
          windows: [
            { tier: 'balance', remainingValue: 42.56789, unit: 'cny', balanceKind: 'recharge' },
          ],
        },
        {
          status: 'error',
          provider: 'openrouter',
          providerName: 'OpenRouter',
          adapterId: 'openrouter',
          fetchedAt: nowMs,
          intervalSec: 60,
          error: {
            kind: 'auth',
            reason: 'unauthorized',
            httpStatus: 401,
            message: 'secret upstream body with sk-12345',
            providerCode: 'ERR_RAW_KEY',
            credentialEnv: 'OPENROUTER_API_KEY',
          },
        },
      ],
    }
    const quotaSpy = vi.fn(async (_opts?: { provider?: string }) => quotaPayload)
    const tool = createTokenUsageStatsTool({
      dir: () => dir,
      currency: () => 'CNY',
      quotaOverview: quotaSpy,
      now: () => nowMs,
    })

    // 1. Default summary call must NOT invoke quotaOverview
    const plain = await tool.execute({ range: 'today' }, makeExec()) as Record<string, unknown>
    assertValidOutput(tool, plain)
    expect(quotaSpy).not.toHaveBeenCalled()
    expect('quota' in plain).toBe(false)

    // 2. groupBy='quota' with limit=2 truncates, strips pool & error secrets, omits groups
    const quotaOnly = await tool.execute({ groupBy: 'quota', limit: 2 }, makeExec()) as Record<string, unknown>
    assertValidOutput(tool, quotaOnly)
    expect(quotaSpy).toHaveBeenCalledTimes(1)
    expect(quotaSpy).toHaveBeenLastCalledWith(undefined)
    expect('groups' in quotaOnly).toBe(false)
    expect(quotaOnly.quota).toEqual({
      status: 'ok',
      fetchedAt: nowMs,
      totalItems: 3,
      truncated: true,
      items: [
        {
          provider: 'zai-coding-cn',
          label: '智谱 GLM',
          adapterId: 'zhipu',
          planTier: 'Max',
          mergedProviders: ['zai-anthropic'],
          status: 'ok',
          fetchedAt: nowMs,
          windows: [
            { tier: 'five_hour', usedPercent: 32.5, remainingPercent: 67.5, resetAt: nowMs + 3_600_000 },
            { tier: 'weekly', usedPercent: 18, resetAt: nowMs + 86_400_000 },
          ],
        },
        {
          provider: 'deepseek-official',
          label: 'DeepSeek API',
          adapterId: 'deepseek-balance',
          status: 'ok',
          fetchedAt: nowMs,
          windows: [
            { tier: 'balance', remainingValue: 42.5679, unit: 'cny', balanceKind: 'recharge' },
          ],
        },
      ],
    })
    const meta = tool.output.presentationMeta?.({ groupBy: 'quota' }, quotaOnly as never)
    expect(tool.presentResult?.({ groupBy: 'quota' }, { content: [], isError: false, meta })?.title)
      .toBe('Provider quotas: 2 configured')

    // 3. Error item exposes only normalized kind/reason/httpStatus — never raw message/credentialEnv
    const allQuotas = await tool.execute({ groupBy: 'quota', limit: 10 }, makeExec()) as {
      quota: { items: Array<Record<string, unknown>> }
    }
    assertValidOutput(tool, allQuotas)
    const errItem = allQuotas.quota.items.find(item => item.provider === 'openrouter')!
    expect(errItem).toEqual({
      provider: 'openrouter',
      label: 'OpenRouter',
      adapterId: 'openrouter',
      status: 'error',
      fetchedAt: nowMs,
      errorKind: 'auth',
      errorReason: 'unauthorized',
      httpStatus: 401,
    })
    expect(JSON.stringify(allQuotas)).not.toContain('sk-12345')
    expect(JSON.stringify(allQuotas)).not.toContain('OPENROUTER_API_KEY')
    expect(JSON.stringify(allQuotas)).not.toContain('internal-pool')

    // 4. Provider filter narrows quota lookup (including mergedProviders match) and includeQuota combines with groups
    const mergedFilter = await tool.execute(
      { range: 'today', groupBy: 'provider', provider: 'zai-anthropic', includeQuota: true },
      makeExec(),
    ) as { groups: unknown[]; quota: { items: Array<{ provider: string }>; totalItems: number } }
    assertValidOutput(tool, mergedFilter)
    expect(quotaSpy).toHaveBeenLastCalledWith({ provider: 'zai-anthropic' })
    expect(mergedFilter.quota.totalItems).toBe(1)
    expect(mergedFilter.quota.items[0]!.provider).toBe('zai-coding-cn')

    // 5. Missing-provider sentinel short-circuits quota lookup without hitting quotaOverview
    const callsBefore = quotaSpy.mock.calls.length
    const missingQuota = await tool.execute({ groupBy: 'quota', provider: '__missing__' }, makeExec()) as {
      quota: { status: string; items: unknown[]; totalItems: number; truncated: boolean }
    }
    assertValidOutput(tool, missingQuota)
    expect(quotaSpy.mock.calls.length).toBe(callsBefore)
    expect(missingQuota.quota).toEqual({
      status: 'ok',
      fetchedAt: nowMs,
      items: [],
      totalItems: 0,
      truncated: false,
    })

    // 6. Disabled & unavailable fallback + abort propagation
    const disabledTool = createTokenUsageStatsTool({ dir: () => dir, now: () => nowMs })
    const disabledRes = await disabledTool.execute({ groupBy: 'quota' }, makeExec()) as Record<string, unknown>
    assertValidOutput(disabledTool, disabledRes)
    expect(disabledRes.quota).toEqual({ status: 'disabled' })

    const failingTool = createTokenUsageStatsTool({
      dir: () => dir,
      now: () => nowMs,
      quotaOverview: async () => { throw new Error('network boom') },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    })
    const unavailableRes = await failingTool.execute({ groupBy: 'quota' }, makeExec()) as Record<string, unknown>
    assertValidOutput(failingTool, unavailableRes)
    expect(unavailableRes.quota).toEqual({ status: 'unavailable' })

    const ac = new AbortController()
    const abortingTool = createTokenUsageStatsTool({
      dir: () => dir,
      now: () => nowMs,
      quotaOverview: async () => {
        ac.abort(new Error('quota aborted'))
        throw new Error('aborted')
      },
    })
    await expect(abortingTool.execute({ groupBy: 'quota' }, makeExec({ signal: ac.signal }))).rejects.toThrow('quota aborted')
  })

  it('returns sanitized global and single-session tool_reread attribution respecting date slices, currency, and opt-in gate', async () => {
    const { dir, nowMs } = await seedToolDataDir()
    // Seed persisted contextHealth.toolAttribution with multi-day byDay slices in sessions.json
    await writeFile(join(dir, 'sessions.json'), JSON.stringify({
      'sess-a': {
        title: 'Main Alpha',
        cwd: 'D:/Code/proj-alpha',
        contextHealth: {
          version: 1,
          scannedAt: nowMs,
          healthLevel: 'warn',
          peakContextTokens: 80_000,
          avoidableWaste: 1.2,
          currency: 'CNY',
          prefixRetention: 0.72,
          staleDragCost: 0.8,
          effectivePressure: 0.65,
          toolAttribution: {
            version: 1,
            totalCalls: 5,
            totalOutTokens: 30_000,
            rereadTokens: 120_000,
            rereadCost: 0.8,
            tools: [
              {
                toolName: 'mcp_github__search_code',
                sourceKind: 'mcp',
                sourceId: 'mcp:github',
                sourceName: 'MCP · github',
                serverName: 'github',
                calls: 3,
                schemaTokens: 1_200,
                totalOutTokens: 24_000,
                peakOutTokens: 12_000,
                retainedTurnsSum: 15,
                peakRetainedTurns: 7,
                rereadTokens: 100_000,
                peakRereadTokens: 60_000,
                rereadCost: 0.64,
                sizeBuckets: [0, 1, 2, 0],
              },
              {
                toolName: 'read_file',
                sourceKind: 'builtin',
                sourceId: 'builtin',
                sourceName: 'builtin',
                calls: 2,
                totalOutTokens: 6_000,
                peakOutTokens: 4_000,
                retainedTurnsSum: 6,
                peakRetainedTurns: 4,
                rereadTokens: 20_000,
                peakRereadTokens: 12_000,
                rereadCost: 0.16,
                sizeBuckets: [1, 1, 0, 0],
              },
            ],
            byDay: {
              '2026-12-06': {
                totalCalls: 3,
                totalOutTokens: 20_000,
                rereadTokens: 80_000,
                rereadCost: 0.48,
                tools: [
                  {
                    toolName: 'mcp_github__search_code',
                    sourceKind: 'mcp',
                    sourceId: 'mcp:github',
                    sourceName: 'MCP · github',
                    serverName: 'github',
                    calls: 2,
                    schemaTokens: 1_200,
                    totalOutTokens: 16_000,
                    peakOutTokens: 10_000,
                    retainedTurnsSum: 10,
                    peakRetainedTurns: 6,
                    rereadTokens: 70_000,
                    peakRereadTokens: 45_000,
                    rereadCost: 0.4,
                    sizeBuckets: [0, 1, 1, 0],
                  },
                  {
                    toolName: 'read_file',
                    sourceKind: 'builtin',
                    sourceId: 'builtin',
                    sourceName: 'builtin',
                    calls: 1,
                    totalOutTokens: 4_000,
                    peakOutTokens: 4_000,
                    retainedTurnsSum: 3,
                    peakRetainedTurns: 3,
                    rereadTokens: 10_000,
                    peakRereadTokens: 10_000,
                    rereadCost: 0.08,
                    sizeBuckets: [0, 1, 0, 0],
                  },
                ],
              },
              '2026-12-04': {
                totalCalls: 2,
                totalOutTokens: 10_000,
                rereadTokens: 40_000,
                rereadCost: 0.32,
                tools: [
                  {
                    toolName: 'mcp_github__search_code',
                    sourceKind: 'mcp',
                    sourceId: 'mcp:github',
                    sourceName: 'MCP · github',
                    serverName: 'github',
                    calls: 1,
                    totalOutTokens: 8_000,
                    peakOutTokens: 8_000,
                    retainedTurnsSum: 5,
                    rereadTokens: 30_000,
                    rereadCost: 0.24,
                    sizeBuckets: [0, 0, 1, 0],
                  },
                ],
              },
            },
          },
        },
      },
      'sess-a-child': { parentSession: 'sess-a', origin: 'subagent' },
      'sess-b': { title: 'Beta Work', cwd: 'D:/Code/proj-beta' },
      'sess-c': { title: 'Gamma Work', cwd: 'D:/Code/proj-gamma' },
      'sess-old': { title: 'Old Archive' },
    }))

    const sessionHealthSpy = vi.fn(async (): Promise<SessionContextHealthSnapshot> => ({
      sessionId: 'sess-a',
      computedAt: nowMs,
      lastSeq: 20,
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
      avoidableWaste: { total: 0.8, shareOfSessionCost: 0.13, cacheWasteCost: 0.1, staleDragCost: 0.7, failedRetryCost: 0 },
      economics: { turnFloorCost: 0.1, tokensToTrigger: 32_000, estimatedTurnsToTrigger: 8, breakEvenTurns: 4, breakEvenBreakdown: null },
      axes: {
        locality: { level: 'ok', steadyTurnCount: 5, recentAvgPrefixRetention: 0.9, cacheWasteCost: 0.1 },
        rot: { level: 'warn', graceTurnsTau: 3, staleCount: 2, staleTokens: 8_000, rotRatio: 0.125, staleTaxRatio: 0.2, staleDragCost: 0.7, topStaleItems: [] },
        pressure: { level: 'ok', effectivePressure: 0.667, latestCompactionPageFaults: 0 },
      },
      compactionRois: [],
      toolAttribution: {
        totalCalls: 2,
        totalOutTokens: 18_000,
        rereadTokens: 72_000,
        rereadCost: 0.42,
        items: [
          {
            toolName: 'mcp_github__search_code',
            sourceKind: 'mcp',
            sourceId: 'mcp:github',
            sourceName: 'MCP · github',
            serverName: 'github',
            calls: 2,
            schemaTokens: 1_200,
            totalOutTokens: 18_000,
            avgOutTokens: 9_000,
            peakOutTokens: 11_000,
            retainedTurnsSum: 8,
            avgRetainedTurns: 4,
            peakRetainedTurns: 5,
            rereadTokens: 72_000,
            peakRereadTokens: 44_000,
            rereadCost: 0.42,
            sizeBuckets: [0, 1, 1, 0],
            topCalls: [{ turnNumber: 2, seq: 10, callId: 'secret-call-id', outTokens: 11_000, retainedTurns: 5, rereadTokens: 44_000, rereadCost: 0.26 }],
          },
        ],
      },
    }))

    let healthEnabled = false
    let currency: 'CNY' | 'USD' = 'CNY'
    const tool = createTokenUsageStatsTool({
      dir: () => dir,
      currency: () => currency,
      contextHealthEnabled: () => healthEnabled,
      contextHealth: sessionHealthSpy,
      now: () => nowMs,
    })

    // 1. Disabled gate returns status='disabled' in both global & session scope
    const disabledGlobal = await tool.execute({ groupBy: 'tool_reread' }, makeExec()) as Record<string, unknown>
    assertValidOutput(tool, disabledGlobal)
    expect(disabledGlobal.toolReread).toEqual({ status: 'disabled' })
    expect(sessionHealthSpy).not.toHaveBeenCalled()

    // 2. Global scope respects date-sliced byDay (today only) and limit truncation
    healthEnabled = true
    const globalToday = await tool.execute({ range: 'today', groupBy: 'tool_reread', limit: 1 }, makeExec()) as {
      toolReread: {
        status: string
        scannedSessions: number
        totalCalls: number
        totalRereadTokens: number
        totalRereadCost: number
        totalItems: number
        truncated: boolean
        items: Array<Record<string, unknown>>
      }
    }
    assertValidOutput(tool, globalToday)
    expect(globalToday.toolReread).toMatchObject({
      status: 'ok',
      scannedSessions: 1,
      totalCalls: 3,
      totalRereadTokens: 80_000,
      totalRereadCost: 0.48,
      totalItems: 2,
      truncated: true,
      items: [
        {
          toolName: 'mcp_github__search_code',
          sourceKind: 'mcp',
          sourceId: 'mcp:github',
          sourceName: 'MCP · github',
          serverName: 'github',
          calls: 2,
          schemaTokens: 1_200,
          rereadTokens: 70_000,
          rereadCost: 0.4,
        },
      ],
    })
    const meta = tool.output.presentationMeta?.({ groupBy: 'tool_reread' }, globalToday as never)
    expect(tool.presentResult?.({ groupBy: 'tool_reread' }, { content: [], isError: false, meta })?.title)
      .toBe('Tool re-reads: 1 tools, 80000 reread tokens')

    // 3. USD currency converts global rereadCost cleanly, and project filter excludes non-matching sessions
    currency = 'USD'
    const globalUsd = await tool.execute({ range: 'today', groupBy: 'tool_reread', project: 'proj-alpha' }, makeExec()) as {
      toolReread: { totalRereadCost: number; items: Array<{ rereadCost: number }> }
    }
    assertValidOutput(tool, globalUsd)
    expect(globalUsd.toolReread.totalRereadCost).toBe(0.06) // 0.48 / 8
    expect(globalUsd.toolReread.items[0]!.rereadCost).toBe(0.05) // 0.4 / 8

    const emptyProject = await tool.execute({ range: 'today', groupBy: 'tool_reread', project: 'proj-beta' }, makeExec()) as {
      toolReread: { status: string; totalCalls: number; items: unknown[] }
    }
    assertValidOutput(tool, emptyProject)
    expect(emptyProject.toolReread).toMatchObject({ status: 'ok', totalCalls: 0, items: [] })

    // 4. current_session reuses single contextHealth snapshot once and never emits topCalls/callId
    currency = 'CNY'
    const sessionReread = await tool.execute(
      { scope: 'current_session', groupBy: 'tool_reread', range: 'today' },
      makeExec({ agentId: 'sess-a' }),
    ) as { toolReread: Record<string, unknown>; contextHealth: Record<string, unknown> }
    assertValidOutput(tool, sessionReread)
    expect(sessionHealthSpy).toHaveBeenCalledTimes(1)
    expect(sessionReread.contextHealth).toMatchObject({ status: 'warn' })
    expect(sessionReread.toolReread).toMatchObject({
      status: 'ok',
      totalCalls: 2,
      totalOutTokens: 18_000,
      totalRereadTokens: 72_000,
      totalRereadCost: 0.42,
      totalItems: 1,
      truncated: false,
    })
    expect(JSON.stringify(sessionReread)).not.toContain('secret-call-id')
  })

  it('bridges token-usage-quota into token_usage_stats via tokenUsageCore and falls back to disabled when unloaded', async () => {
    const home = await mkdtemp(join(tmpdir(), 'token-usage-tool-quota-bridge-'))
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('DEEPSEEK_API_KEY', 'sk-test-never-leaked')
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
      if (url.includes('api.deepseek.com/user/balance')) {
        return new Response(JSON.stringify({
          is_available: true,
          balance_infos: [{ currency: 'CNY', total_balance: '88.50', granted_balance: '0.00', topped_up_balance: '88.50' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('', { status: 404 })
    }))

    class MockSettings extends Service {
      constructor(c: Context) {
        super(c, 'settings')
      }

      describe() {
        return [{ ns: 'llm-deepseek', value: { apiKeyEnv: 'DEEPSEEK_API_KEY', baseURL: 'https://api.deepseek.com' } }]
      }

      configure() {
        return () => {}
      }
    }

    class MockLlm extends Service {
      constructor(c: Context) {
        super(c, 'llm')
      }

      listProviders() {
        return [{ id: 'deepseek-official', name: 'DeepSeek' }]
      }

      listConfigurableProviders() {
        return [{ provider: 'deepseek-official', settingsNs: 'llm-deepseek', settingsPath: [], displayName: 'DeepSeek', declared: true }]
      }
    }

    ctx = new Context()
    await ctx.plugin(MockSessions)
    await ctx.plugin(MockSessionPersistence)
    await ctx.plugin(MockTools)
    await ctx.plugin(MockSettings)
    await ctx.plugin(MockLlm)
    await ctx.plugin(plugin, { agentToolEnabled: true })

    const tools = ctx.get('tools') as unknown as MockTools
    const tool = tools.definitions.get(TOKEN_USAGE_STATS_TOOL_NAME)!
    expect(tool).toBeDefined()

    // Before quota sub-component mounts -> disabled
    const beforeQuota = await tool.execute({ groupBy: 'quota' }, makeExec()) as { quota: { status: string } }
    assertValidOutput(tool, beforeQuota)
    expect(beforeQuota.quota).toEqual({ status: 'disabled' })

    // Mount quota sub-component -> bridged cleanly through tokenUsageCore
    await ctx.plugin(quotaPlugin, { enabled: true })
    const liveQuota = await tool.execute({ groupBy: 'quota' }, makeExec()) as {
      quota: { status: string; items: Array<{ provider: string; status: string; windows?: Array<{ remainingValue?: number }> }> }
    }
    assertValidOutput(tool, liveQuota)
    expect(liveQuota.quota.status).toBe('ok')
    expect(liveQuota.quota.items.length).toBe(1)
    expect(liveQuota.quota.items[0]).toMatchObject({
      provider: 'deepseek-official',
      status: 'ok',
      windows: [{ tier: 'balance', remainingValue: 88.5, unit: 'cny' }],
    })
    expect(JSON.stringify(liveQuota)).not.toContain('sk-test-never-leaked')

    // Unload quota sub-component -> disposer resets bridge back to disabled
    ctx.registry.delete(quotaPlugin)
    const afterUnload = await tool.execute({ groupBy: 'quota' }, makeExec()) as { quota: { status: string } }
    assertValidOutput(tool, afterUnload)
    expect(afterUnload.quota).toEqual({ status: 'disabled' })
  })

  it('resolves natural calendar range presets (yesterday/this_week/last_week/this_month/last_month) and computes summary comparisons on demand', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-tool-ranges-comp-'))
    // Wednesday 2026-12-09 15:00 local time
    const nowMs = new Date(2026, 11, 9, 15, 0, 0).getTime()
    const mkTime = (year: number, month: number, day: number, hour = 10) =>
      new Date(year, month - 1, day, hour, 0, 0).getTime()

    const records = [
      // Current week Mon 2026-12-07..Wed 2026-12-09 (3 days): 2 reqs, 300k tokens, ¥1.0, cacheHitRate = 100k / 200k = 0.5
      {
        requestId: 'r-this-week-1',
        time: mkTime(2026, 12, 9, 10),
        sessionId: 'sess-w',
        model: 'deepseek-chat',
        provider: 'ds-main',
        usage: { inputTokens: 50_000, outputTokens: 50_000, cacheReadTokens: 50_000 },
      },
      {
        requestId: 'r-yesterday',
        time: mkTime(2026, 12, 8, 10),
        sessionId: 'sess-w',
        model: 'deepseek-chat',
        provider: 'ds-main',
        usage: { inputTokens: 50_000, outputTokens: 50_000, cacheReadTokens: 50_000 },
      },
      // Last week Mon 2026-11-30..Sun 2026-12-06 (7 days): 1 req on 2026-12-02, 200k tokens, cacheHitRate = 40k / 160k = 0.25
      {
        requestId: 'r-last-week',
        time: mkTime(2026, 12, 2, 10),
        sessionId: 'sess-lw',
        model: 'deepseek-chat',
        provider: 'ds-main',
        usage: { inputTokens: 120_000, outputTokens: 40_000, cacheReadTokens: 40_000 },
      },
      // Previous week Mon 2026-11-23..Sun 2026-11-29 (7 days) — also inside last_month (2026-11)
      {
        requestId: 'r-prev-week-nov',
        time: mkTime(2026, 11, 25, 10),
        sessionId: 'sess-nov',
        model: 'deepseek-chat',
        provider: 'ds-main',
        usage: { inputTokens: 200_000, outputTokens: 100_000, cacheReadTokens: 0 },
      },
      // October 2026 (prev-month baseline for last_month 2026-11)
      {
        requestId: 'r-oct',
        time: mkTime(2026, 10, 15, 10),
        sessionId: 'sess-oct',
        model: 'deepseek-chat',
        provider: 'ds-main',
        usage: { inputTokens: 100_000, outputTokens: 50_000, cacheReadTokens: 100_000 },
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
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      version: 1,
      updatedAt: 1_780_000_000,
      currency: 'RMB',
      usdExchangeRate: 8,
      models: [
        {
          modelId: 'deepseek-chat',
          inputCostPerMillion: 2,
          outputCostPerMillion: 4,
          cacheReadCostPerMillion: 1,
        },
      ],
    }))

    let currency: 'CNY' | 'USD' = 'CNY'
    let excluded = new Set<string>()
    const tool = createTokenUsageStatsTool({
      dir: () => dir,
      currency: () => currency,
      excludedCostProviders: () => excluded,
      now: () => nowMs,
    })

    // 1. yesterday -> [2026-12-08, 2026-12-08], contiguous vs 2026-12-07 (empty baseline -> omits delta pct/pp)
    const yest = await tool.execute({ range: 'yesterday' }, makeExec()) as Record<string, unknown>
    assertValidOutput(tool, yest)
    expect(yest).toMatchObject({
      range: { preset: 'yesterday', scope: 'global', from: '2026-12-08', to: '2026-12-08' },
      totals: { requests: 1, totalTokens: 150_000, cost: 0.35 },
      comparison: {
        mode: 'contiguous',
        spanDays: 1,
        previousFrom: '2026-12-07',
        previousTo: '2026-12-07',
        previousSpanDays: 1,
        previous: { requests: 0, failures: 0, totalTokens: 0, cost: 0 },
        delta: {},
        dailyAvg: {
          current: { requests: 1, totalTokens: 150_000, cost: 0.35 },
          previous: { requests: 0, totalTokens: 0, cost: 0 },
        },
      },
    })
    expect('cacheHitRate' in ((yest.comparison as { previous: Record<string, unknown> }).previous)).toBe(false)

    // 2. this_week -> [2026-12-07, 2026-12-09] (3d) vs full prev-week [2026-11-30, 2026-12-06] (7d)
    const thisWeek = await tool.execute({ range: 'this_week' }, makeExec()) as Record<string, unknown>
    assertValidOutput(tool, thisWeek)
    // Current: 2 reqs, 300k tokens, cost = 0.70, hit = 0.5
    // Prev week: 1 req, 200k tokens, cost = 0.12*2 + 0.04*4 + 0.04*1 = 0.44, hit = 40/160 = 0.25
    expect(thisWeek).toMatchObject({
      range: { preset: 'this_week', scope: 'global', from: '2026-12-07', to: '2026-12-09' },
      totals: { requests: 2, totalTokens: 300_000, cacheHitRate: 0.5, cost: 0.7 },
      comparison: {
        mode: 'prev-week',
        spanDays: 3,
        previousFrom: '2026-11-30',
        previousTo: '2026-12-06',
        previousSpanDays: 7,
        previous: { requests: 1, failures: 0, totalTokens: 200_000, cacheHitRate: 0.25, cost: 0.44 },
        delta: {
          requestsPct: 100,
          totalTokensPct: 50,
          costPct: 59.1,
          cacheHitRatePp: 25,
        },
        dailyAvg: {
          current: { requests: 0.67, totalTokens: 100_000, cost: 0.2333 },
          previous: { requests: 0.14, totalTokens: 28_571, cost: 0.0629 },
        },
      },
    })

    // 3. last_week -> [2026-11-30, 2026-12-06] (7d) vs contiguous [2026-11-23, 2026-11-29] (7d)
    const lastWeek = await tool.execute({ range: 'last_week' }, makeExec()) as Record<string, unknown>
    assertValidOutput(tool, lastWeek)
    expect(lastWeek).toMatchObject({
      range: { preset: 'last_week', from: '2026-11-30', to: '2026-12-06' },
      comparison: {
        mode: 'contiguous',
        spanDays: 7,
        previousFrom: '2026-11-23',
        previousTo: '2026-11-29',
        previousSpanDays: 7,
        previous: { requests: 1, totalTokens: 300_000, cacheHitRate: 0, cost: 0.8 },
        delta: {
          requestsPct: 0,
          totalTokensPct: -33.3,
          costPct: -45,
          cacheHitRatePp: 25,
        },
      },
    })

    // 4. this_month -> [2026-12-01, 2026-12-09] (9d) vs full prev-month [2026-11-01, 2026-11-30] (30d)
    const thisMonth = await tool.execute({ range: 'this_month' }, makeExec()) as Record<string, unknown>
    assertValidOutput(tool, thisMonth)
    expect(thisMonth).toMatchObject({
      range: { preset: 'this_month', from: '2026-12-01', to: '2026-12-09' },
      comparison: {
        mode: 'prev-month',
        spanDays: 9,
        previousFrom: '2026-11-01',
        previousTo: '2026-11-30',
        previousSpanDays: 30,
        previous: { requests: 1, totalTokens: 300_000, cost: 0.8 },
      },
    })

    // 5. last_month -> [2026-11-01, 2026-11-30] (30d) vs full prev-month [2026-10-01, 2026-10-31] (31d)
    const lastMonth = await tool.execute({ range: 'last_month' }, makeExec()) as Record<string, unknown>
    assertValidOutput(tool, lastMonth)
    expect(lastMonth).toMatchObject({
      range: { preset: 'last_month', from: '2026-11-01', to: '2026-11-30' },
      comparison: {
        mode: 'prev-month',
        spanDays: 30,
        previousFrom: '2026-10-01',
        previousTo: '2026-10-31',
        previousSpanDays: 31,
        previous: { requests: 1, totalTokens: 250_000, cacheHitRate: 0.5, cost: 0.5 },
        delta: {
          requestsPct: 0,
          totalTokensPct: 20,
          costPct: 60,
          cacheHitRatePp: -50,
        },
      },
    })

    // 6. USD conversion on comparison cost & dailyAvg
    currency = 'USD'
    const thisWeekUsd = await tool.execute({ range: 'this_week' }, makeExec()) as Record<string, unknown>
    assertValidOutput(tool, thisWeekUsd)
    expect(thisWeekUsd.comparison).toMatchObject({
      previous: { cost: 0.055 }, // 0.44 / 8
      delta: { costPct: 59.1 },
      dailyAvg: {
        current: { cost: 0.0292 }, // (0.7 / 3) / 8
        previous: { cost: 0.0079 }, // (0.44 / 7) / 8
      },
    })

    // 7. All-excluded provider omits comparison cost fields while keeping token/request deltas
    currency = 'CNY'
    excluded = new Set(['ds-main'])
    const allExcluded = await tool.execute({ range: 'this_week' }, makeExec()) as {
      comparison: {
        previous: Record<string, unknown>
        delta: Record<string, unknown>
        dailyAvg: { current: Record<string, unknown>; previous: Record<string, unknown> }
      }
    }
    assertValidOutput(tool, allExcluded)
    expect('cost' in allExcluded.comparison.previous).toBe(false)
    expect('costPct' in allExcluded.comparison.delta).toBe(false)
    expect('cost' in allExcluded.comparison.dailyAvg.current).toBe(false)
    expect('cost' in allExcluded.comparison.dailyAvg.previous).toBe(false)
    expect(allExcluded.comparison.delta.requestsPct).toBe(100)

    // 8. Non-summary groupBy, current_session scope, and unbounded 'all' omit comparison completely
    excluded = new Set()
    const byModel = await tool.execute({ range: 'this_week', groupBy: 'model' }, makeExec()) as Record<string, unknown>
    assertValidOutput(tool, byModel)
    expect('comparison' in byModel).toBe(false)

    const sessionSummary = await tool.execute(
      { range: 'this_week', scope: 'current_session', sessionId: 'sess-w' },
      makeExec(),
    ) as Record<string, unknown>
    assertValidOutput(tool, sessionSummary)
    expect('comparison' in sessionSummary).toBe(false)

    const unboundedAll = await tool.execute({ range: 'all' }, makeExec()) as Record<string, unknown>
    assertValidOutput(tool, unboundedAll)
    expect('comparison' in unboundedAll).toBe(false)

    // 9. Explicit bound inversion with preset rejects cleanly
    await expect(tool.execute({ range: 'yesterday', from: '2026-12-10' }, makeExec())).rejects.toMatchObject({
      violations: ['from must not be after to'],
    })
  })

  it('supports groupBy=cache_survival with provider/model filters, limit truncation, and current_session idle status', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-tool-cache-surv-'))
    const baseMs = new Date(2026, 11, 20, 12, 0, 0).getTime()
    const min = 60_000

    // Route 1: deepseek-official / deepseek-v4.1-flash (snapshots -1017 & -1214 merge into one family)
    // Hits at 1m, 2m, 3m; timeout misses at 30m, 45m -> fitted missFromMs = 30m (1_800_000)
    const records: Array<Record<string, unknown>> = []
    let t = baseMs - 6 * 3_600_000
    const pushReq = (id: string, sessionId: string, provider: string, model: string, idleMs: number, cacheRead: number) => {
      t += idleMs
      records.push({
        requestId: id,
        time: t,
        startedAt: t,
        sessionId,
        provider,
        model,
        usage: {
          inputTokens: 10_000 - cacheRead,
          outputTokens: 500,
          cacheReadTokens: cacheRead,
        },
      })
    }

    // Session 1: deepseek-v4.1-flash-1017 (3 hits at 1m/2m/3m, 1 miss at 30m)
    pushReq('ds-0', 'sess-ds-1', 'deepseek-official', 'deepseek-v4.1-flash-1017', 0, 0)
    pushReq('ds-1', 'sess-ds-1', 'deepseek-official', 'deepseek-v4.1-flash-1017', 1 * min, 9_000)
    pushReq('ds-2', 'sess-ds-1', 'deepseek-official', 'deepseek-v4.1-flash-1017', 2 * min, 9_000)
    pushReq('ds-3', 'sess-ds-1', 'deepseek-official', 'deepseek-v4.1-flash-1017', 3 * min, 9_000)
    pushReq('ds-4', 'sess-ds-1', 'deepseek-official', 'deepseek-v4.1-flash-1017', 30 * min, 0)

    // Session 2: deepseek-v4.1-flash-1214 (1 hit at 2m, 1 miss at 45m -> ends 40m before nowMs so current_session is expired)
    t = baseMs - 90 * min
    pushReq('ds-5', 'sess-ds-2', 'deepseek-official', 'deepseek-v4.1-flash-1214', 0, 0)
    pushReq('ds-6', 'sess-ds-2', 'deepseek-official', 'deepseek-v4.1-flash-1214', 2 * min, 9_000)
    pushReq('ds-7', 'sess-ds-2', 'deepseek-official', 'deepseek-v4.1-flash-1214', 45 * min, 0)

    // Route 2: openrouter / claude-sonnet-4 (only 2 hits, 0 misses -> status='collecting')
    t = baseMs - 20 * min
    pushReq('or-0', 'sess-or', 'openrouter', 'claude-sonnet-4-20250514', 0, 0)
    pushReq('or-1', 'sess-or', 'openrouter', 'claude-sonnet-4-20250514', 1 * min, 9_000)
    pushReq('or-2', 'sess-or', 'openrouter', 'claude-sonnet-4-20250514', 2 * min, 9_000)

    const dt = new Date(baseMs)
    const dayKey = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
    await writeFile(join(dir, `usage-${dayKey}.jsonl`), records.map(r => JSON.stringify(r)).join('\n') + '\n')

    const tool = createTokenUsageStatsTool({
      dir: () => dir,
      providerNames: async () => ({ 'deepseek-official': 'DeepSeek Official', openrouter: 'OpenRouter' }),
      now: () => baseMs,
    })

    // 1. Global cache_survival lists fitted routes before collecting routes
    const allRes = await tool.execute({ groupBy: 'cache_survival' }, makeExec()) as {
      cacheSurvival: {
        windowDays: number
        minHits: number
        minMisses: number
        strategy: string
        fittedCount: number
        totalItems: number
        truncated: boolean
        items: Array<Record<string, unknown>>
      }
    }
    assertValidOutput(tool, allRes)
    expect('groups' in allRes).toBe(false)
    expect('comparison' in allRes).toBe(false)
    expect(allRes.cacheSurvival).toMatchObject({
      windowDays: 45,
      minHits: 3,
      minMisses: 2,
      fittedCount: 1,
      totalItems: 2,
      truncated: false,
      items: [
        {
          provider: 'deepseek-official',
          providerLabel: 'DeepSeek Official',
          model: 'deepseek-v4.1-flash',
          status: 'fitted',
          missFromMs: 30 * min,
          hitCount: 4,
          missCount: 2,
          expiredMissCount: 2,
          absorbedMissCount: 0,
          maxHitIdleMs: 3 * min,
          minExpiredMissIdleMs: 30 * min,
          maxExpiredMissIdleMs: 45 * min,
        },
        {
          provider: 'openrouter',
          providerLabel: 'OpenRouter',
          model: 'claude-sonnet-4',
          status: 'collecting',
          hitCount: 2,
          missCount: 0,
          expiredMissCount: 0,
          absorbedMissCount: 0,
          maxHitIdleMs: 2 * min,
        },
      ],
    })
    const meta = tool.output.presentationMeta?.({ groupBy: 'cache_survival' }, allRes as never)
    expect(tool.presentResult?.({ groupBy: 'cache_survival' }, { content: [], isError: false, meta })?.title)
      .toBe('Cache survival: 2 routes (1 fitted)')

    // 2. Filter by snapshot model id matches normalized model family, limit truncates, and __missing__ yields empty
    const bySnapshot = await tool.execute(
      { groupBy: 'cache_survival', model: 'deepseek-v4.1-flash-1214', limit: 1 },
      makeExec(),
    ) as { cacheSurvival: { fittedCount: number; totalItems: number; items: Array<{ model: string }> } }
    assertValidOutput(tool, bySnapshot)
    expect(bySnapshot.cacheSurvival.totalItems).toBe(1)
    expect(bySnapshot.cacheSurvival.fittedCount).toBe(1)
    expect(bySnapshot.cacheSurvival.items[0]!.model).toBe('deepseek-v4.1-flash')

    const missingProv = await tool.execute(
      { groupBy: 'cache_survival', provider: '__missing__' },
      makeExec(),
    ) as { cacheSurvival: { fittedCount: number; totalItems: number; items: unknown[] } }
    assertValidOutput(tool, missingProv)
    expect(missingProv.cacheSurvival).toMatchObject({ fittedCount: 0, totalItems: 0, items: [] })

    // 3. current_session attaches live idle-expired evaluation against fitted missFromMs
    const sessionCache = await tool.execute(
      { scope: 'current_session', sessionId: 'sess-ds-2', groupBy: 'cache_survival' },
      makeExec(),
    ) as { cacheSurvival: { currentSession?: Record<string, unknown> } }
    assertValidOutput(tool, sessionCache)
    expect(sessionCache.cacheSurvival.currentSession).toMatchObject({
      provider: 'deepseek-official',
      providerLabel: 'DeepSeek Official',
      model: 'deepseek-v4.1-flash',
      requestModel: 'deepseek-v4.1-flash-1214',
      idleMs: 43 * min,
      verdict: 'miss',
      reason: 'idle-expired',
      missFromMs: 30 * min,
    })
  })

  it('surfaces sideConversations counts and sanitized GLM resetCards inventory without leaking secrets', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-tool-side-reset-'))
    const nowMs = new Date(2026, 11, 20, 12, 0, 0).getTime()
    const dt = new Date(nowMs)
    const dayKey = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`

    await writeFile(join(dir, `usage-${dayKey}.jsonl`), [
      JSON.stringify({
        requestId: 'r-main',
        time: nowMs - 60_000,
        sessionId: 'sess-main',
        model: 'deepseek-chat',
        provider: 'ds-main',
        usage: { inputTokens: 1_000_000, outputTokens: 0 },
      }),
      JSON.stringify({
        requestId: 'r-sub',
        time: nowMs - 40_000,
        sessionId: 'sess-sub',
        model: 'deepseek-chat',
        provider: 'ds-main',
        usage: { inputTokens: 500_000, outputTokens: 0 },
      }),
      JSON.stringify({
        requestId: 'r-side-1',
        time: nowMs - 30_000,
        sessionId: 'sess-side-1',
        model: 'deepseek-chat',
        provider: 'ds-main',
        usage: { inputTokens: 250_000, outputTokens: 0 },
      }),
      JSON.stringify({
        requestId: 'r-side-2',
        time: nowMs - 20_000,
        sessionId: 'sess-side-2',
        model: 'deepseek-chat',
        provider: 'ds-main',
        usage: { inputTokens: 250_000, outputTokens: 0 },
      }),
    ].join('\n') + '\n')

    await writeFile(join(dir, 'sessions.json'), JSON.stringify({
      'sess-main': { title: 'Main Feature', cwd: '/work/app' },
      'sess-sub': { parentSession: 'sess-main', origin: 'subagent' },
      'sess-side-1': { parentSession: 'sess-main', origin: 'side', title: 'Quick question 1' },
      'sess-side-2': { parentSession: 'sess-main', origin: 'side', title: 'Quick question 2' },
    }))
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      version: 1,
      updatedAt: 1_780_000_000,
      currency: 'RMB',
      usdExchangeRate: 8,
      models: [{ modelId: 'deepseek-chat', inputCostPerMillion: 2, outputCostPerMillion: 4 }],
    }))

    const quotaPayload: QuotaOverviewPayload = {
      status: 'ok',
      fetchedAt: nowMs,
      intervalSec: 60,
      items: [
        {
          status: 'ok',
          provider: 'zai-coding-cn',
          providerName: '智谱 GLM',
          adapterId: 'zhipu',
          fetchedAt: nowMs,
          intervalSec: 60,
          planTier: 'Max',
          windows: [{ tier: 'five_hour', usedPercent: 40, remainingPercent: 60 }],
          resetCards: {
            fiveHourCount: 2,
            weekCount: 1,
            earliestExpireAt: nowMs + 3_600_000,
            earliestExpireTime: '2026-12-20 13:00:00',
            fiveHour: [
              { recordId: 987654, kind: 'five-hour', grantType: 'INTERNAL_SECRET_GRANT', expireTime: '2026-12-20 13:00:00', expireAt: nowMs + 3_600_000 },
            ],
            week: [
              { recordId: 987655, kind: 'week', grantType: 'INTERNAL_WEEK_GRANT', expireTime: '2026-12-25 13:00:00', expireAt: nowMs + 5 * 86_400_000 },
            ],
            autoRedeem: {
              enabled: true,
              before: '1h',
              next: { kind: 'five-hour', recordId: 987654, expireTime: '2026-12-20 13:00:00', expireAt: nowMs + 3_600_000 },
              used: { count: 1, last: { at: nowMs - 7_200_000, kind: 'week' } },
              error: { at: nowMs - 1_800_000, message: 'raw upstream error with token-secret', recordId: 987654 },
            },
          },
        },
      ],
    }

    const tool = createTokenUsageStatsTool({
      dir: () => dir,
      currency: () => 'CNY',
      quotaOverview: async () => quotaPayload,
      now: () => nowMs,
    })

    // 1. groupBy='session' distinguishes subagentCount vs sideConversationCount/Cost
    const bySession = await tool.execute({ range: 'today', groupBy: 'session' }, makeExec()) as {
      groups: Array<Record<string, unknown>>
    }
    assertValidOutput(tool, bySession)
    expect(bySession.groups).toHaveLength(1)
    expect(bySession.groups[0]).toMatchObject({
      key: 'sess-main',
      label: 'Main Feature',
      subagentCount: 1,
      sideConversationCount: 2,
      sideConversationCost: 1, // (250k + 250k) * 2 / 1M = 1.0
      cost: 4,
    })

    // 2. current_session surfaces top-level sideConversations count
    const currentRes = await tool.execute(
      { scope: 'current_session', sessionId: 'sess-main', range: 'today' },
      makeExec(),
    ) as Record<string, unknown>
    assertValidOutput(tool, currentRes)
    expect(currentRes.sideConversations).toBe(2)

    // 3. quota surfaces sanitized GLM resetCards summary and strips recordId / grantType / raw error message
    const quotaRes = await tool.execute({ groupBy: 'quota' }, makeExec()) as {
      quota: { items: Array<{ resetCards?: Record<string, unknown> }> }
    }
    assertValidOutput(tool, quotaRes)
    expect(quotaRes.quota.items[0]!.resetCards).toEqual({
      fiveHourCount: 2,
      weekCount: 1,
      earliestExpireAt: nowMs + 3_600_000,
      earliestExpireTime: '2026-12-20 13:00:00',
      autoRedeem: {
        enabled: true,
        before: '1h',
        nextKind: 'five-hour',
        nextExpireAt: nowMs + 3_600_000,
        recentUsedCount: 1,
        recentUsedKind: 'week',
        recentUsedAt: nowMs - 7_200_000,
        hasRecentError: true,
      },
    })
    const rawJson = JSON.stringify(quotaRes)
    expect(rawJson).not.toContain('987654')
    expect(rawJson).not.toContain('987655')
    expect(rawJson).not.toContain('INTERNAL_SECRET_GRANT')
    expect(rawJson).not.toContain('token-secret')
  })

  it('surfaces cacheSavedCost in totals and day/model/provider groups when pricing is ready', async () => {
    const nowMs = new Date(2026, 11, 20, 12, 0, 0).getTime()
    const dt = new Date(nowMs)
    const dayKey = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
    const dir = await mkdtemp(join(tmpdir(), 'dtu-agent-cache-saved-'))
    await writeFile(join(dir, 'pricing.ccsa.json'), JSON.stringify({
      version: 1,
      updatedAt: 1,
      currency: 'RMB',
      models: [{
        modelId: 'deepseek-chat',
        inputCostPerMillion: 4,
        outputCostPerMillion: 8,
        cacheReadCostPerMillion: 1,
      }],
    }))
    await writeFile(join(dir, `usage-${dayKey}.jsonl`), JSON.stringify({
      requestId: 'r-saved-1',
      sessionId: 's-saved',
      time: nowMs,
      model: 'deepseek-chat',
      provider: 'ds-official',
      usage: { inputTokens: 100_000, outputTokens: 50_000, cacheReadTokens: 2_000_000 },
    }) + '\n')

    const tool = createTokenUsageStatsTool({
      dir: () => dir,
      currency: () => 'CNY',
      now: () => nowMs,
    })

    const summaryRes = await tool.execute({ range: 'today', groupBy: 'summary' }, makeExec()) as {
      totals: { cacheSavedCost?: number }
    }
    assertValidOutput(tool, summaryRes)
    expect(summaryRes.totals.cacheSavedCost).toBeCloseTo(6, 4)

    for (const groupBy of ['day', 'model', 'provider'] as const) {
      const groupRes = await tool.execute({ range: 'today', groupBy }, makeExec()) as {
        groups: Array<{ cacheSavedCost?: number }>
      }
      assertValidOutput(tool, groupRes)
      expect(groupRes.groups[0]?.cacheSavedCost).toBeCloseTo(6, 4)
    }

    const noPriceDir = await mkdtemp(join(tmpdir(), 'dtu-agent-cache-saved-noprice-'))
    await writeFile(join(noPriceDir, `usage-${dayKey}.jsonl`), JSON.stringify({
      requestId: 'r-saved-2',
      sessionId: 's-saved',
      time: nowMs,
      model: 'deepseek-chat',
      usage: { inputTokens: 100_000, outputTokens: 50_000, cacheReadTokens: 2_000_000 },
    }) + '\n')
    const noPriceTool = createTokenUsageStatsTool({
      dir: () => noPriceDir,
      currency: () => 'CNY',
      now: () => nowMs,
    })
    const noPriceRes = await noPriceTool.execute({ range: 'today', groupBy: 'model' }, makeExec()) as {
      totals: { cacheSavedCost?: number }
      groups: Array<{ cacheSavedCost?: number }>
    }
    assertValidOutput(noPriceTool, noPriceRes)
    expect(noPriceRes.totals.cacheSavedCost).toBeUndefined()
    expect(noPriceRes.groups[0]?.cacheSavedCost).toBeUndefined()
  })

  it('exposes merged executionTiming and UI-consistent avgTtftMs on current_session, session groups, and model groups', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-tool-exec-timing-'))
    const nowMs = new Date(2026, 11, 20, 14, 0, 0).getTime()
    await writeFile(
      join(dir, 'pricing.ccsa.json'),
      JSON.stringify({
        version: 1,
        updatedAt: 1_780_000_000,
        currency: 'RMB',
        usdExchangeRate: 8,
        models: [
          {
            modelId: 'deepseek-chat',
            inputCostPerMillion: 2,
            outputCostPerMillion: 8,
            cacheReadCostPerMillion: 0.2,
          },
        ],
      }),
      'utf8',
    )
    await writeFile(
      join(dir, 'sessions.json'),
      JSON.stringify({
        'sess-root': { title: 'Root Session', cwd: '/repo/demo' },
        'sess-child': { parentSession: 'sess-root', origin: 'subagent' },
      }),
      'utf8',
    )
    const dayRecords = [
      {
        requestId: 'r1',
        time: nowMs - 10_000,
        sessionId: 'sess-root',
        provider: 'ds-main',
        model: 'deepseek-chat',
        latencyMs: 2_000,
        firstTokenLatencyMs: 400,
        usage: { inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 2_000 },
      },
      {
        requestId: 'r2',
        time: nowMs - 5_000,
        sessionId: 'sess-child',
        provider: 'ds-main',
        model: 'deepseek-chat',
        latencyMs: 2_500,
        firstTokenLatencyMs: 600,
        usage: { inputTokens: 1_000, outputTokens: 300, cacheReadTokens: 1_000 },
      },
    ]
    await writeFile(
      join(dir, 'usage-2026-12-20.jsonl'),
      `${dayRecords.map(r => JSON.stringify(r)).join('\n')}\n`,
      'utf8',
    )

    const tool = createTokenUsageStatsTool({
      dir: () => dir,
      currency: () => 'CNY',
      now: () => nowMs,
      executionTiming: async ({ sessionIds, rootSessionId }) => {
        expect(rootSessionId).toBe('sess-root')
        expect(new Set(sessionIds)).toEqual(new Set(['sess-root', 'sess-child']))
        return {
          wallMs: 32_000,
          llmMs: 40_000,
          toolMs: 12_000,
          ttftMs: 1_000,
          decodeMs: 39_000,
          turns: 5,
          steps: 7,
          selfTurns: 3,
          activeTurnCount: 0,
          contributingSessions: 2,
        }
      },
    })

    // 1. current_session surfaces executionTiming block & totals.avgTtftMs (500ms = mean of 400ms & 600ms)
    const currRes = await tool.execute(
      { scope: 'current_session', sessionId: 'sess-root', range: 'today' },
      makeExec({ agentId: 'sess-root' }),
    ) as {
      totals: { avgTtftMs?: number }
      executionTiming?: Record<string, unknown>
    }
    assertValidOutput(tool, currRes)
    expect(currRes.totals.avgTtftMs).toBe(500)
    expect(currRes.executionTiming).toEqual({
      wallMs: 32_000,
      llmMs: 40_000,
      toolMs: 12_000,
      ttftMs: 1_000,
      avgTtftMs: 500,
      decodeMs: 39_000,
      turns: 5,
      steps: 7,
      selfTurns: 3,
      activeTurnCount: 0,
    })

    // 2. groupBy='session' surfaces wallMs, llmMs, toolMs, turns, avgTtftMs on each session row
    const sessGroupsRes = await tool.execute(
      { range: 'today', groupBy: 'session' },
      makeExec(),
    ) as {
      groups: Array<Record<string, unknown>>
    }
    assertValidOutput(tool, sessGroupsRes)
    expect(sessGroupsRes.groups).toHaveLength(1)
    expect(sessGroupsRes.groups[0]).toMatchObject({
      key: 'sess-root',
      wallMs: 32_000,
      llmMs: 40_000,
      toolMs: 12_000,
      turns: 5,
      avgTtftMs: 500,
    })

    // 3. groupBy='model' surfaces avgTtftMs matching UI model perf
    const modelGroupsRes = await tool.execute(
      { range: 'today', groupBy: 'model' },
      makeExec(),
    ) as {
      groups: Array<Record<string, unknown>>
    }
    assertValidOutput(tool, modelGroupsRes)
    expect(modelGroupsRes.groups[0]).toMatchObject({
      key: 'deepseek-chat',
      avgTtftMs: 500,
    })
  })
})
