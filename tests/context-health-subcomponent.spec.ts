/**
 * Integration tests for the `token-usage-context-health` sub-component:
 * - Unidirectional `ctx.tokenUsageCore` service & hot-plug enable/disable without deadlocks
 * - Legacy `contextHealthEnabled` migration bridge
 * - Strict config validation
 * - Root-main-session isolation (root & user-forked main allowed; subagent & side excluded)
 * - Cache-first Tool Catalog Stability (warm soft-disable vs cold immediate dispose, deferred mount)
 * - Preset-isolated `agentPresets.serviceFor(agent, 'compaction')` resolution
 * - `agent/pre-step` `await next()` ordering (respects `reject`, `signal.aborted`, host `replaceGeneration`)
 * - Dual-mode `compact_context` (`normal` vs `aggressive`), silent success, non-blocking failure notice
 * - Live in-memory record buffer eliminating async UsageLog lag
 */
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { SessionSeq, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as mainPlugin from '../src/index.ts'
import * as contextHealthPlugin from '../src/context-health/plugin.ts'
import {
  inspectHostPreStepCompaction,
  isRootMainSession,
  resolveAgentScopedService,
  selectCompactionRange,
  type CoordinatorAgentLike,
  type PreStepDecisionLike,
} from '../src/context-health/coordinator.ts'
import { COMPACT_CONTEXT_TOOL_NAME } from '../src/context-health/compact-tool.ts'
import { DEFER_COMPACTION_TOOL_NAME } from '../src/context-health/defer-tool.ts'
import { ContextAdvisoryLog } from '../src/context-health/advisory-log.ts'
import { CONTEXT_ADVISORY_SOURCE_KIND } from '../src/context-health/active-compaction-policy.ts'
import { validateContextHealthPluginConfig } from '../src/context-health/plugin.ts'

class MockSessions extends Service {
  public items: Session[] = []
  constructor(ctx: Context) {
    super(ctx, 'sessions')
  }
  list(): Session[] {
    return this.items
  }
}

class MockPersistence extends Service {
  constructor(ctx: Context) {
    super(ctx, 'sessionPersistence')
  }
  async list(): Promise<Array<{ header: { id: string } }>> {
    return []
  }
  async open(): Promise<never> {
    throw new Error('not persisted')
  }
}

class MockAgents extends Service {
  public items: CoordinatorAgentLike[] = []
  constructor(ctx: Context) {
    super(ctx, 'agents')
  }
  list(): readonly CoordinatorAgentLike[] {
    return this.items
  }
  get(id: string): CoordinatorAgentLike | undefined {
    return this.items.find(a => a.id === id || a.session.id === id)
  }
}

class MockScopedTools {
  public readonly tools = new Map<string, ToolDefinition>()
  public readonly disposeSpy = vi.fn()
  register(tool: ToolDefinition): () => void {
    this.tools.set(tool.name, tool)
    return () => {
      this.disposeSpy(tool.name)
      this.tools.delete(tool.name)
    }
  }
  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name)
  }
}

interface FakeSessionHandle {
  session: Session
  events: SessionEvent[]
  surfaceNodes: SessionSeq[]
  replaceGeneration: number
  headerValue: unknown
  setWarm(header?: unknown): void
  pushEvent(ev: Omit<SessionEvent, 'seq'>, surface?: boolean): SessionEvent
}

function createFakeSession(opts: {
  id: string
  origin?: 'subagent' | 'side'
  delegationDepth?: number
  parentSession?: string
  warm?: boolean
}): FakeSessionHandle {
  const events: SessionEvent[] = []
  const surfaceNodes: SessionSeq[] = []
  let replaceGeneration = 0
  let headerValue: unknown = opts.warm === true ? { config: { provider: 'deepseek', model: 'deepseek-chat' } } : undefined

  const session = {
    id: opts.id,
    header: {
      version: 4,
      id: opts.id,
      createdAt: 1_700_000_000_000,
      isSeeded: false,
      ...(opts.origin !== undefined ? { origin: opts.origin } : {}),
      ...(opts.delegationDepth !== undefined ? { delegationDepth: opts.delegationDepth } : {}),
      ...(opts.parentSession !== undefined ? { parentSession: opts.parentSession } : {}),
    },
    get seq() {
      return events.length
    },
    eventAt(seq: number) {
      return events[seq]
    },
    snapshotEvents() {
      return [...events]
    },
    requestHeader() {
      return headerValue
    },
    surface: {
      get nodes() {
        return surfaceNodes
      },
      get replaceGeneration() {
        return replaceGeneration
      },
      get contentGeneration() {
        return replaceGeneration
      },
    },
  } as unknown as Session

  return {
    session,
    events,
    surfaceNodes,
    get replaceGeneration() {
      return replaceGeneration
    },
    set replaceGeneration(val: number) {
      replaceGeneration = val
    },
    get headerValue() {
      return headerValue
    },
    setWarm(header = { config: { provider: 'deepseek', model: 'deepseek-chat' } }) {
      headerValue = header
    },
    pushEvent(ev, surface = true) {
      const full = { ...ev, seq: SessionSeq(events.length) } as SessionEvent
      events.push(full)
      if (surface) surfaceNodes.push(full.seq)
      return full
    },
  }
}

function createFakeAgent(
  sessionHandle: FakeSessionHandle,
  opts: { scopedTools?: MockScopedTools; scopedCompaction?: unknown; provider?: string; model?: string } = {},
): { agent: CoordinatorAgentLike; tools: MockScopedTools } {
  const tools = opts.scopedTools ?? new MockScopedTools()
  const agentCtx = {
    get(name: string) {
      if (name === 'tools') return tools
      if (name === 'compaction') return opts.scopedCompaction
      return undefined
    },
  } as unknown as Context
  const agent: CoordinatorAgentLike = {
    id: sessionHandle.session.id,
    session: sessionHandle.session,
    ctx: agentCtx,
    options: {
      provider: opts.provider ?? 'deepseek',
      model: opts.model ?? 'deepseek-chat',
    },
  }
  return { agent, tools }
}

/** Populate a realistic multi-step balanced session surface with large stale tool outputs. */
function seedHeavyRootSession(handle: FakeSessionHandle, stepCount = 12): Map<number, number> {
  const nodeTokens = new Map<number, number>()
  const sysEv = handle.pushEvent({
    type: 'system/message',
    time: 1_700_000_000_000,
    surfaceOp: 'append',
    data: { message: { role: 'system', content: [{ type: 'text', text: 'You are a helpful assistant.' }] } },
  } as unknown as Omit<SessionEvent, 'seq'>)
  nodeTokens.set(sysEv.seq, 8_000)

  const userEv = handle.pushEvent({
    type: 'user/message',
    time: 1_700_000_001_000,
    surfaceOp: 'append',
    data: {
      source: { kind: 'user' },
      message: { role: 'user', content: [{ type: 'text', text: 'Investigate the codebase thoroughly.' }] },
    },
  } as unknown as Omit<SessionEvent, 'seq'>)
  nodeTokens.set(userEv.seq, 500)

  for (let i = 0; i < stepCount; i += 1) {
    const callId = `call-${String(i)}`
    const asstEv = handle.pushEvent({
      type: 'assistant/message',
      time: 1_700_000_002_000 + i * 2_000,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: i + 1,
        usage: { inputTokens: 8_000, outputTokens: 200, cacheReadTokens: 10_000 + i * 5_000 },
        message: {
          id: `msg-${String(i)}`,
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
          content: [{ type: 'tool-call', id: callId, name: 'read_file', arguments: { path: `src/file-${String(i)}.ts` } }],
        },
      },
    } as unknown as Omit<SessionEvent, 'seq'>)
    nodeTokens.set(asstEv.seq, 300)

    const toolEv = handle.pushEvent({
      type: 'tool/result',
      time: 1_700_000_003_000 + i * 2_000,
      surfaceOp: 'append',
      data: {
        callId,
        name: 'read_file',
        message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: 'x'.repeat(200) }] },
      },
    } as unknown as Omit<SessionEvent, 'seq'>)
    nodeTokens.set(toolEv.seq, 6_000)
  }
  return nodeTokens
}

function updateSubVolatileConfig(
  ctx: Context,
  update: Partial<contextHealthPlugin.ContextHealthPluginConfig>,
): void {
  const runtime = ctx.registry.get(contextHealthPlugin) as {
    fibers?: Iterable<{ config?: contextHealthPlugin.ContextHealthPluginConfig }>
  } | undefined
  const fiber = runtime?.fibers ? Array.from(runtime.fibers)[0] : undefined
  if (fiber) {
    fiber.config = { ...fiber.config, ...update }
  }
  ;(ctx.emit as (event: string, ...args: unknown[]) => void)('loader/volatile-update', [Object.keys(update)])
}

const activeContexts: Context[] = []
afterEach(async () => {
  while (activeContexts.length > 0) {
    const c = activeContexts.pop()!
    await c.fiber?.dispose?.().catch(() => {})
  }
  vi.restoreAllMocks()
})

async function createRuntime(opts: {
  mainConfig?: Partial<mainPlugin.Config>
  subConfig?: contextHealthPlugin.ContextHealthPluginConfig
  mountSubcomponent?: boolean
  presetCompaction?: unknown
  rootCompaction?: unknown
  tokenMeter?: unknown
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ch-sub-'))
  const ctx = new Context()
  activeContexts.push(ctx)
  const sessions = new MockSessions(ctx)
  new MockPersistence(ctx)
  const agents = new MockAgents(ctx)

  if (opts.presetCompaction !== undefined) {
    new (class extends Service {
      constructor(c: Context) { super(c, 'agentPresets') }
      serviceFor(_agent: unknown, name: string) {
        return name === 'compaction' ? opts.presetCompaction : undefined
      }
    })(ctx)
  }
  if (opts.rootCompaction !== undefined) {
    new (class extends Service {
      constructor(c: Context) { super(c, 'compaction') }
      config = (opts.rootCompaction as { config?: unknown }).config
      compactRegion = (opts.rootCompaction as { compactRegion?: unknown }).compactRegion
    })(ctx)
  }
  if (opts.tokenMeter !== undefined) {
    new (class extends Service {
      constructor(c: Context) { super(c, 'tokenMeter') }
      measure = (opts.tokenMeter as { measure?: unknown }).measure
      contextPressure = (opts.tokenMeter as { contextPressure?: unknown }).contextPressure
    })(ctx)
  }

  await ctx.plugin(mainPlugin, { path: dir, ...(opts.mainConfig ?? {}) })
  let subFork: ReturnType<Context['plugin']> | undefined
  if (opts.mountSubcomponent !== false) {
    subFork = ctx.plugin(contextHealthPlugin, opts.subConfig ?? {})
    await subFork
  }
  await vi.waitFor(() => {
    expect(ctx.tokenUsageCore).toBeDefined()
  }, { timeout: 5_000 })

  return { ctx, dir, sessions, agents, subFork }
}

describe('context-health sub-component config validation & helpers', () => {
  it('validates ContextHealthPluginConfig strictly and rejects unknown keys or invalid types', () => {
    expect(() => validateContextHealthPluginConfig({})).not.toThrow()
    expect(() => validateContextHealthPluginConfig({
      contextHealthEnabled: true,
      activeCompaction: { toolEnabled: true, advisoryEnabled: true },
      activeCompactionPolicy: { minCompactableTokens: 10_000, warnCooldownSteps: 12 },
    })).not.toThrow()

    expect(() => validateContextHealthPluginConfig({ nope: 1 } as never)).toThrow(/unknown key/)
    expect(() => validateContextHealthPluginConfig({ contextHealthEnabled: 'yes' } as never)).toThrow(/boolean/)
    expect(() => validateContextHealthPluginConfig({ activeCompaction: { bogus: true } as never })).toThrow(/unknown activeCompaction/)
    expect(() => validateContextHealthPluginConfig({ activeCompaction: { toolEnabled: 1 } as never })).toThrow(/toolEnabled/)
    expect(() => validateContextHealthPluginConfig({ activeCompactionPolicy: { unknownKnob: 5 } as never })).toThrow(/unknown activeCompactionPolicy/)
  })

  it('classifies root main, forked main, subagent, and side sessions accurately', () => {
    expect(isRootMainSession({ header: {} })).toBe(true)
    expect(isRootMainSession({ header: { delegationDepth: 0 } })).toBe(true)
    expect(isRootMainSession({ header: { origin: 'subagent', delegationDepth: 1 } })).toBe(false)
    expect(isRootMainSession({ header: { origin: 'side' } })).toBe(false)
    expect(isRootMainSession({ header: { delegationDepth: 2 } })).toBe(false)
    expect(isRootMainSession(undefined)).toBe(false)
  })

  it('resolves services in Preset -> agent.ctx -> root precedence order', () => {
    const presetSvc = { tag: 'preset' }
    const agentSvc = { tag: 'agent' }
    const rootSvc = { tag: 'root' }
    const ctxWithPreset = {
      get: (k: string) => k === 'agentPresets'
        ? { serviceFor: (_a: unknown, name: string) => name === 'compaction' ? presetSvc : undefined }
        : k === 'compaction' ? rootSvc : undefined,
    } as unknown as Context
    const agent = { session: {} as Session, ctx: { get: (k: string) => k === 'compaction' ? agentSvc : undefined } as unknown as Context }
    expect(resolveAgentScopedService(ctxWithPreset, agent, 'compaction')).toBe(presetSvc)

    const ctxWithoutPreset = { get: (k: string) => k === 'compaction' ? rootSvc : undefined } as unknown as Context
    expect(resolveAgentScopedService(ctxWithoutPreset, agent, 'compaction')).toBe(agentSvc)
    expect(resolveAgentScopedService(ctxWithoutPreset, { session: {} as Session }, 'compaction')).toBe(rootSvc)
  })

  it('selects balanced normal & aggressive ranges while skipping system/message and frozen recall index stubs', () => {
    const handle = createFakeSession({ id: 'range-s1' })
    const nodeTokens = new Map<number, number>()
    const sys = handle.pushEvent({ type: 'system/message', time: 1, surfaceOp: 'append', data: {} } as never)
    nodeTokens.set(sys.seq, 5_000)
    const frozen = handle.pushEvent({
      type: 'user/message',
      time: 2,
      surfaceOp: 'append',
      data: { source: { kind: 'compact-checkpoint', frozenIndex: true } },
    } as never)
    nodeTokens.set(frozen.seq, 1_000)
    const cp2 = handle.pushEvent({
      type: 'user/message',
      time: 3,
      surfaceOp: 'append',
      data: { source: { kind: 'compact-checkpoint' } },
    } as never)
    nodeTokens.set(cp2.seq, 3_000)
    for (let i = 0; i < 6; i += 1) {
      const a = handle.pushEvent({
        type: 'assistant/message',
        time: 10 + i * 2,
        surfaceOp: 'append',
        data: { message: { content: [{ type: 'tool-call', id: `c${String(i)}`, name: 'read_file' }] } },
      } as never)
      const t = handle.pushEvent({
        type: 'tool/result',
        time: 11 + i * 2,
        surfaceOp: 'append',
        data: { callId: `c${String(i)}` },
      } as never)
      nodeTokens.set(a.seq, 500)
      nodeTokens.set(t.seq, 5_000)
    }

    const tokenMeter = {
      measure: () => ({
        totalTokens: [...nodeTokens.values()].reduce((s, n) => s + n, 0),
        nodes: [...nodeTokens.entries()].map(([seq, tokens]) => ({ seq, tokens })),
      }),
      contextPressure: () => ({ contextWindow: 100_000 }),
    }

    const normal = selectCompactionRange({
      session: handle.session,
      mode: 'normal',
      minCompactableTokens: 8_000,
      tokenMeter,
      compaction: { config: { retainTokens: 12_000 } },
    })
    expect(normal).toBeDefined()
    expect(normal!.startSeq).toBe(cp2.seq) // skipped system/message AND frozen recall index stub
    expect(normal!.endSeq).toBeLessThan(handle.surfaceNodes[handle.surfaceNodes.length - 1]!)
    expect(normal!.retainedTailTokens).toBeGreaterThanOrEqual(12_000)

    const aggressive = selectCompactionRange({
      session: handle.session,
      mode: 'aggressive',
      minCompactableTokens: 8_000,
      tokenMeter,
    })
    expect(aggressive).toBeDefined()
    expect(aggressive!.startSeq).toBe(cp2.seq)
    expect(aggressive!.endSeq).toBe(handle.surfaceNodes[handle.surfaceNodes.length - 1]!)
    expect(aggressive!.retainedTailTokens).toBe(0)
  })
})

describe('context-health sub-component lifecycle, Tool Catalog Stability & pre-step coordination', () => {
  it('supports unidirectional hot-plug mount/unmount and legacy config inheritance', async () => {
    const { ctx, subFork } = await createRuntime({
      mainConfig: { contextHealthEnabled: true },
      subConfig: {}, // no explicit contextHealthEnabled -> inherits legacy true
    })

    expect(ctx.tokenUsageCore).toBeDefined()
    expect(ctx.tokenUsageCore.getLegacyContextHealthConfig().enabled).toBe(true)

    // Unmounting sub-component cleanly removes provider without harming main component.
    await subFork?.dispose()
    expect(ctx.tokenUsageCore).toBeDefined()
  })

  it('isolates root main sessions from subagent/side sessions and preserves KV-Cache via soft-disable on warm sessions', async () => {
    const { ctx, agents } = await createRuntime({
      subConfig: {
        contextHealthEnabled: true,
        activeCompaction: { toolEnabled: true, advisoryEnabled: true },
      },
      presetCompaction: { compactRegion: vi.fn(async () => ({})) },
    })

    const rootCold = createFakeSession({ id: 'root-cold', warm: false })
    const rootWarm = createFakeSession({ id: 'root-warm', warm: false })
    const subSession = createFakeSession({ id: 'sub-1', origin: 'subagent', delegationDepth: 1, warm: false })
    const sideSession = createFakeSession({ id: 'side-1', origin: 'side', warm: false })

    const rootColdAgent = createFakeAgent(rootCold)
    const rootWarmAgent = createFakeAgent(rootWarm)
    const subAgent = createFakeAgent(subSession)
    const sideAgent = createFakeAgent(sideSession)

    // Register rootWarm while still cold so it mounts compact_context, then make it warm.
    agents.items.push(rootColdAgent.agent, rootWarmAgent.agent, subAgent.agent, sideAgent.agent)
    for (const a of agents.items) {
      ;(ctx.emit as (e: string, ...args: unknown[]) => void)('agent/created', a)
    }
    rootWarm.setWarm()

    expect(rootColdAgent.tools.get(COMPACT_CONTEXT_TOOL_NAME)).toBeDefined()
    expect(rootWarmAgent.tools.get(COMPACT_CONTEXT_TOOL_NAME)).toBeDefined()
    expect(subAgent.tools.get(COMPACT_CONTEXT_TOOL_NAME)).toBeUndefined()
    expect(sideAgent.tools.get(COMPACT_CONTEXT_TOOL_NAME)).toBeUndefined()

    // Hot-disable toolEnabled (simulate volatile in-place config commit):
    // cold session disposes immediately; warm session keeps schema (soft-disabled)!
    updateSubVolatileConfig(ctx, {
      contextHealthEnabled: true,
      activeCompaction: { toolEnabled: false, advisoryEnabled: true },
    })

    expect(rootColdAgent.tools.get(COMPACT_CONTEXT_TOOL_NAME)).toBeUndefined()
    expect(rootWarmAgent.tools.get(COMPACT_CONTEXT_TOOL_NAME)).toBeDefined()
    expect(rootWarmAgent.tools.disposeSpy).not.toHaveBeenCalled()

    // Calling the soft-disabled tool on the warm session returns status='disabled' cleanly.
    const tool = rootWarmAgent.tools.get(COMPACT_CONTEXT_TOOL_NAME)!
    const res = await tool.execute({ reason: 'phase complete' }, { agent: rootWarmAgent.agent } as never)
    expect(res).toMatchObject({ status: 'disabled' })

    // Re-enabling toolEnabled restores the warm session without touching the tool catalog.
    updateSubVolatileConfig(ctx, {
      contextHealthEnabled: true,
      activeCompaction: { toolEnabled: true, advisoryEnabled: true },
    })
    const scheduled = await tool.execute({ reason: 'phase complete' }, { agent: rootWarmAgent.agent } as never)
    expect(scheduled).toMatchObject({ status: 'scheduled', mode: 'normal' })
  })

  it('executes Preset-isolated compactRegion after next() silently, respects reject/replaceGeneration, and recovers gracefully on failure', async () => {
    const compactRegion = vi.fn(async () => ({}))
    const rootHandle = createFakeSession({ id: 'root-main-1', warm: false })
    const nodeTokens = seedHeavyRootSession(rootHandle, 12)
    const tokenMeter = {
      measure: () => ({
        totalTokens: [...nodeTokens.values()].reduce((s, n) => s + n, 0),
        nodes: [...nodeTokens.entries()].map(([seq, tokens]) => ({ seq, tokens })),
      }),
      contextPressure: () => ({
        contextWindow: 120_000,
        projectedTokens: [...nodeTokens.values()].reduce((s, n) => s + n, 0),
      }),
    }

    const { ctx, agents, sessions } = await createRuntime({
      subConfig: {
        contextHealthEnabled: true,
        activeCompaction: { toolEnabled: true, advisoryEnabled: true },
      },
      presetCompaction: { config: { retainTokens: 10_000 }, compactRegion },
      tokenMeter,
    })

    sessions.items.push(rootHandle.session)
    const { agent, tools } = createFakeAgent(rootHandle)
    agents.items.push(agent)
    ;(ctx.emit as (e: string, ...args: unknown[]) => void)('agent/created', agent)
    rootHandle.setWarm()

    const tool = tools.get(COMPACT_CONTEXT_TOOL_NAME)!
    expect(tool).toBeDefined()

    // 1. Schedule aggressive compaction -> next() rejects -> MUST NOT call compactRegion!
    const sched1 = await tool.execute({ reason: 'cleanup', retain_recent: 'aggressive' }, { agent } as never)
    expect(sched1).toMatchObject({ status: 'scheduled', mode: 'aggressive' })

    const rejectDecision = await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent, signal: new AbortController().signal },
      async () => ({ kind: 'reject', reason: 'archived' }),
    )
    expect(rejectDecision.kind).toBe('reject')
    expect(compactRegion).not.toHaveBeenCalled()

    // 2. Host compacts during next() (replaceGeneration increments) -> MUST NOT double-compact!
    const hostCompactedDecision = await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent, signal: new AbortController().signal },
      async () => {
        rootHandle.replaceGeneration += 1
        return { kind: 'continue', messages: [] }
      },
    )
    expect(hostCompactedDecision.kind).toBe('continue')
    expect(compactRegion).not.toHaveBeenCalled()

    // 3. Schedule normal compaction on a clean step -> executes compactRegion silently (NO extra user message).
    // Advance step past 2-step post-compaction floor.
    const extraAsst = rootHandle.pushEvent({
      type: 'assistant/message',
      time: 1_700_000_090_000,
      surfaceOp: 'append',
      data: {
        turn: 2,
        step: 1,
        usage: { inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 80_000 },
        message: {
          id: 'extra-1',
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
          content: [{ type: 'text', text: 'step 1' }],
        },
      },
    } as never)
    nodeTokens.set(extraAsst.seq, 400)
    ctx.emit('session/event', rootHandle.session, extraAsst)
    const extraAsst2 = rootHandle.pushEvent({
      type: 'assistant/message',
      time: 1_700_000_091_000,
      surfaceOp: 'append',
      data: {
        turn: 2,
        step: 2,
        usage: { inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 80_000 },
        message: {
          id: 'extra-2',
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
          content: [{ type: 'text', text: 'step 2' }],
        },
      },
    } as never)
    nodeTokens.set(extraAsst2.seq, 400)
    ctx.emit('session/event', rootHandle.session, extraAsst2)

    const sched2 = await tool.execute({ reason: 'done phase 1', retain_recent: 'normal' }, { agent } as never)
    expect(sched2).toMatchObject({ status: 'scheduled', mode: 'normal' })

    const okDecision = await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent, signal: new AbortController().signal },
      async () => ({ kind: 'continue', messages: [] }),
    )
    expect(compactRegion).toHaveBeenCalledTimes(1)
    expect(okDecision.messages).toEqual([]) // silent success: zero extra chat-flow noise

    // 4. Compaction failure appends a concise recovery notice without crashing the turn.
    compactRegion.mockRejectedValueOnce(new Error('range did not shrink'))
    for (let i = 0; i < 2; i += 1) {
      const a = rootHandle.pushEvent({
        type: 'assistant/message',
        time: 1_700_000_095_000 + i * 1_000,
        surfaceOp: 'append',
        data: {
          turn: 3,
          step: i + 1,
          usage: { inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 80_000 },
          message: {
            id: `extra-f-${String(i)}`,
            role: 'assistant',
            source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
            content: [{ type: 'text', text: 'continue' }],
          },
        },
      } as never)
      nodeTokens.set(a.seq, 300)
      ctx.emit('session/event', rootHandle.session, a)
    }
    const sched3 = await tool.execute({ reason: 'retry' }, { agent } as never)
    expect(sched3).toMatchObject({ status: 'scheduled' })

    const failDecision = await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent, signal: new AbortController().signal },
      async () => ({ kind: 'continue', messages: [] }),
    )
    expect(failDecision.kind).toBe('continue')
    expect(failDecision.messages).toHaveLength(1)
    expect(failDecision.messages![0]!.source).toMatchObject({
      kind: CONTEXT_ADVISORY_SOURCE_KIND,
      form: 'notice',
    })
    expect((failDecision.messages![0]!.content[0] as { text: string }).text).toContain('range did not shrink')
  })

  it('injects tiered <system-reminder> advisory in pre-step on intra-turn rot and uses live record buffer', async () => {
    const rootHandle = createFakeSession({ id: 'root-adv-1', warm: false })
    const nodeTokens = seedHeavyRootSession(rootHandle, 14)
    const totalTokens = [...nodeTokens.values()].reduce((s, n) => s + n, 0)
    const tokenMeter = {
      measure: () => ({
        totalTokens,
        nodes: [...nodeTokens.entries()].map(([seq, tokens]) => ({ seq, tokens })),
      }),
      contextPressure: () => ({
        contextWindow: 120_000,
        projectedTokens: totalTokens,
      }),
    }

    const { ctx, agents, sessions } = await createRuntime({
      subConfig: {
        contextHealthEnabled: true,
        activeCompaction: { toolEnabled: false, advisoryEnabled: true },
      },
      tokenMeter,
    })

    sessions.items.push(rootHandle.session)
    const { agent } = createFakeAgent(rootHandle)
    agents.items.push(agent)

    // Emit the latest assistant/message through session/event so live buffer captures it synchronously.
    const latestAsst = rootHandle.events.filter(e => e.type === 'assistant/message').at(-1)!
    ctx.emit('session/event', rootHandle.session, latestAsst)
    const liveRecords = await ctx.tokenUsageCore.getSessionLiveRecords(rootHandle.session.id)
    expect(liveRecords.length).toBeGreaterThan(0)

    const decision = await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent, signal: new AbortController().signal },
      async () => ({ kind: 'continue', messages: [] }),
    )

    expect(decision.kind).toBe('continue')
    expect(decision.messages).toHaveLength(1)
    const injected = decision.messages![0]!
    expect(injected.source).toMatchObject({
      kind: CONTEXT_ADVISORY_SOURCE_KIND,
      form: 'notice',
    })
    const text = (injected.content[0] as { text: string }).text
    expect(text).toContain('<system-reminder>')
    expect(text).toContain('do NOT rush to finish early')
    expect(text).toContain('intra-turn >= 10 steps')
    // toolEnabled is false -> MUST NOT mention compact_context!
    expect(text).not.toContain('compact_context')

    // Immediate next step is suppressed by cooldown (no repeated nagging).
    const decision2 = await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent, signal: new AbortController().signal },
      async () => ({ kind: 'continue', messages: [] }),
    )
    expect(decision2.messages).toEqual([])
  })

  it('reads live session request/header tools and official contextBreakdown through the sub-component without falling back to readSurface', async () => {
    const rootHandle = createFakeSession({ id: 'root-tools-check', warm: true })
    rootHandle.pushEvent({
      type: 'request/header',
      time: 1_700_000_000_000,
      data: {
        reason: 'initial',
        header: {
          config: { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 8_192 },
          tools: [
            { name: 'read_file', description: 'Read a file from disk', parameters: { type: 'object' } },
            { name: 'bash', description: 'Run a shell command', parameters: { type: 'object' } },
            { name: 'mcp__github__search_code', description: 'Search code on GitHub', parameters: { type: 'object' } },
          ],
        },
      },
    } as never, false)
    rootHandle.pushEvent({
      type: 'system/message',
      time: 1_700_000_000_100,
      surfaceOp: 'append',
      data: { message: { role: 'system', content: [{ type: 'text', text: 'System prompt text' }] } },
    } as never)
    rootHandle.pushEvent({
      type: 'user/message',
      time: 1_700_000_000_200,
      surfaceOp: 'append',
      data: { source: { kind: 'user' }, message: { role: 'user', content: [{ type: 'text', text: 'Hello' }] } },
    } as never)
    rootHandle.pushEvent({
      type: 'assistant/message',
      time: 1_700_000_000_300,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        usage: { inputTokens: 12_000, outputTokens: 150, cacheReadTokens: 0 },
        message: {
          id: 'm-tools-1',
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
          content: [{ type: 'text', text: 'Hi!' }],
        },
      },
    } as never)

    const readSurfaceSpy = vi.fn(async () => ({
      events: rootHandle.events.filter(e => e.type !== 'request/header'),
    }))

    const { ctx, sessions } = await createRuntime({
      subConfig: { contextHealthEnabled: true },
      tokenMeter: {
        contextPressure: () => ({ contextWindow: 128_000, projectedTokens: 12_000 }),
      },
    })
    new (class extends Service {
      constructor(c: Context) { super(c, 'sessionQuery') }
      readSurface = readSurfaceSpy
    })(ctx)
    new (class extends Service {
      constructor(c: Context) { super(c, 'sessionProjections') }
      snapshot() {
        return {
          values: {
            contextPressure: { contextWindow: 128_000, projectedTokens: 12_000 },
            contextBreakdown: { systemTokens: 2_000, toolsTokens: 8_500, messageTokens: 1_500 },
          },
        }
      }
    })(ctx)
    sessions.items.push(rootHandle.session)

    // Spy on the registered provider through a second sub-component lookup via register hook:
    // invoke stats route indirectly by capturing the registered provider via tokenUsageCore.
    const origRegister = ctx.tokenUsageCore.registerContextHealthProvider.bind(ctx.tokenUsageCore)
    let capturedProvider: import('../src/context-health/contract.ts').ContextHealthProvider | undefined
    ctx.tokenUsageCore.registerContextHealthProvider = (provider) => {
      capturedProvider = provider
      return origRegister(provider)
    }
    const extraFork = ctx.plugin(contextHealthPlugin, { contextHealthEnabled: true })
    await extraFork
    await vi.waitFor(() => {
      expect(capturedProvider).toBeDefined()
    }, { timeout: 5_000 })
    const pricing = await ctx.tokenUsageCore.getPricingContext()
    const snap = await capturedProvider!.getSnapshot({
      sessionId: rootHandle.session.id,
      records: [],
      pricing,
      currency: 'CNY',
      costState: pricing.available ? 'ready' : 'pricing-unavailable',
    })

    expect(readSurfaceSpy).not.toHaveBeenCalled()
    expect(snap).toBeDefined()
    expect(snap!.composition.source).toBe('official-projection')
    expect(snap!.composition.buckets.toolsDefTokens).toBe(8_500)
    expect(snap!.composition.breakdown?.fixed.tools.totalCount).toBe(3)
    expect(snap!.composition.breakdown?.fixed.tools.topTools.map(t => t.name)).toContain('mcp__github__search_code')

    await extraFork.dispose()
  })

  it('registers compact_context via real Cordis agent.ctx.inject(["tools"]) on host-shaped { agent, source } agent/created payloads and disposes on { agent } agent/disposed', async () => {
    const { ctx, agents } = await createRuntime({
      subConfig: {
        contextHealthEnabled: true,
        activeCompaction: { toolEnabled: true, advisoryEnabled: true },
      },
      presetCompaction: { compactRegion: vi.fn(async () => ({})) },
    })

    // Provide a real Cordis `tools` service on a child agent Context (matching real DSH host).
    const agentCtx = new Context()
    activeContexts.push(agentCtx)
    const registered = new Map<string, ToolDefinition>()
    const disposeSpy = vi.fn()
    new (class extends Service {
      constructor(c: Context) { super(c, 'tools') }
      register(tool: ToolDefinition) {
        registered.set(tool.name, tool)
        return () => {
          disposeSpy(tool.name)
          registered.delete(tool.name)
        }
      }
      get(name: string) { return registered.get(name) }
    })(agentCtx)

    const rootHandle = createFakeSession({ id: 'root-real-cordis', warm: false })
    const agent: CoordinatorAgentLike = {
      id: rootHandle.session.id,
      session: rootHandle.session,
      ctx: agentCtx,
      options: { provider: 'deepseek', model: 'deepseek-chat' },
    }
    agents.items.push(agent)

    // Host emits serial `agent/created` with `{ agent, source }` payload.
    await (ctx.serial as (e: string, payload: unknown) => Promise<void>)('agent/created', {
      agent,
      source: 'startup',
    })
    expect(registered.get(COMPACT_CONTEXT_TOOL_NAME)).toBeDefined()

    // Host emits `agent/disposed` with `{ agent }` payload -> cleanly disposes the injected fiber & tool.
    ;(ctx.emit as (e: string, payload: unknown) => void)('agent/disposed', { agent })
    await vi.waitFor(() => {
      expect(disposeSpy).toHaveBeenCalledWith(COMPACT_CONTEXT_TOOL_NAME)
      expect(registered.get(COMPACT_CONTEXT_TOOL_NAME)).toBeUndefined()
    }, { timeout: 5_000 })
  })

  it('re-mounts compact_context on a warm root session after sub-component reload without touching never-mounted warm sessions', async () => {
    const { ctx, agents, sessions, subFork } = await createRuntime({
      subConfig: {
        contextHealthEnabled: true,
        activeCompaction: { toolEnabled: true, advisoryEnabled: true },
      },
      presetCompaction: { compactRegion: vi.fn(async () => ({})) },
    })

    // Helper to build a real Cordis agent context with a live `tools` service.
    const makeCordisAgent = (handle: FakeSessionHandle) => {
      const agentCtx = new Context()
      activeContexts.push(agentCtx)
      const registered = new Map<string, ToolDefinition>()
      const disposeSpy = vi.fn()
      new (class extends Service {
        constructor(c: Context) { super(c, 'tools') }
        register(tool: ToolDefinition) {
          registered.set(tool.name, tool)
          return () => {
            disposeSpy(tool.name)
            registered.delete(tool.name)
          }
        }
        get(name: string) { return registered.get(name) }
      })(agentCtx)
      const agent: CoordinatorAgentLike = {
        id: handle.session.id,
        session: handle.session,
        ctx: agentCtx,
        options: { provider: 'deepseek', model: 'deepseek-chat' },
      }
      return { agent, registered, disposeSpy }
    }

    // 1. Mounted root session: starts cold -> receives compact_context -> warms up with header listing compact_context.
    const mountedHandle = createFakeSession({ id: 'root-reload-mounted', warm: false })
    const mounted = makeCordisAgent(mountedHandle)
    // 2. Never-mounted warm root session: already warm without compact_context in header.
    const neverMountedHandle = createFakeSession({ id: 'root-reload-never', warm: false })
    neverMountedHandle.setWarm({
      config: { provider: 'deepseek', model: 'deepseek-chat' },
      tools: [{ name: 'read_file', description: 'Read file', parameters: { type: 'object' } }],
    })
    const neverMounted = makeCordisAgent(neverMountedHandle)
    // 3. Subagent & side sessions must never mount even if warm.
    const subHandle = createFakeSession({ id: 'sub-reload', origin: 'subagent', delegationDepth: 1, warm: false })
    subHandle.setWarm({
      config: { provider: 'deepseek', model: 'deepseek-chat' },
      tools: [{ name: COMPACT_CONTEXT_TOOL_NAME, description: 'spoof', parameters: { type: 'object' } }],
    })
    const sub = makeCordisAgent(subHandle)

    sessions.items.push(mountedHandle.session, neverMountedHandle.session, subHandle.session)
    agents.items.push(mounted.agent, neverMounted.agent, sub.agent)

    await (ctx.serial as (e: string, payload: unknown) => Promise<void>)('agent/created', {
      agent: mounted.agent,
      source: 'startup',
    })
    expect(mounted.registered.get(COMPACT_CONTEXT_TOOL_NAME)).toBeDefined()
    mountedHandle.setWarm({
      config: { provider: 'deepseek', model: 'deepseek-chat' },
      tools: [
        { name: 'read_file', description: 'Read file', parameters: { type: 'object' } },
        { name: COMPACT_CONTEXT_TOOL_NAME, description: 'Compact context', parameters: { type: 'object' } },
      ],
    })

    // Simulate profile reconcile / HMR reload: dispose old sub-component fiber, then mount fresh instance.
    await subFork?.dispose()
    await vi.waitFor(() => {
      expect(mounted.registered.get(COMPACT_CONTEXT_TOOL_NAME)).toBeUndefined()
    }, { timeout: 5_000 })

    const reloadedFork = ctx.plugin(contextHealthPlugin, {
      contextHealthEnabled: true,
      activeCompaction: { toolEnabled: true, advisoryEnabled: true },
    })
    await reloadedFork

    // Warm session that previously mounted compact_context is IMMEDIATELY restored on mount().
    await vi.waitFor(() => {
      expect(mounted.registered.get(COMPACT_CONTEXT_TOOL_NAME)).toBeDefined()
    }, { timeout: 5_000 })
    // Never-mounted warm session keeps its tool catalog intact (defers until next compaction boundary).
    expect(neverMounted.registered.get(COMPACT_CONTEXT_TOOL_NAME)).toBeUndefined()
    // Subagent stays excluded.
    expect(sub.registered.get(COMPACT_CONTEXT_TOOL_NAME)).toBeUndefined()

    // Now simulate a real host compaction on neverMounted -> deferred mount realizes at compaction boundary.
    await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent: neverMounted.agent, signal: new AbortController().signal },
      async () => {
        neverMountedHandle.pushEvent({
          type: 'compaction/end',
          time: 1_700_000_050_000,
          data: { compactionId: 'cmp-never-1', turn: 1 },
        } as never, false)
        neverMountedHandle.replaceGeneration += 1
        return { kind: 'continue', messages: [] }
      },
    )
    await vi.waitFor(() => {
      expect(neverMounted.registered.get(COMPACT_CONTEXT_TOOL_NAME)).toBeDefined()
    }, { timeout: 5_000 })

    await reloadedFork.dispose()
  })

  it('recovers from runtime handle/registry drift in pre-step and keeps current-step advisory aligned with actual visibility', async () => {
    const rootHandle = createFakeSession({ id: 'root-drift-1', warm: false })
    const nodeTokens = seedHeavyRootSession(rootHandle, 14)
    const totalTokens = [...nodeTokens.values()].reduce((s, n) => s + n, 0)
    const tokenMeter = {
      measure: () => ({
        totalTokens,
        nodes: [...nodeTokens.entries()].map(([seq, tokens]) => ({ seq, tokens })),
      }),
      contextPressure: () => ({ contextWindow: 120_000, projectedTokens: totalTokens }),
    }

    const { ctx, agents, sessions } = await createRuntime({
      subConfig: {
        contextHealthEnabled: true,
        activeCompaction: { toolEnabled: true, advisoryEnabled: true },
      },
      presetCompaction: { compactRegion: vi.fn(async () => ({})) },
      tokenMeter,
    })

    sessions.items.push(rootHandle.session)
    const { agent, tools } = createFakeAgent(rootHandle)
    agents.items.push(agent)
    ;(ctx.emit as (e: string, ...args: unknown[]) => void)('agent/created', { agent, source: 'startup' })
    rootHandle.setWarm({
      config: { provider: 'deepseek', model: 'deepseek-chat' },
      tools: [{ name: COMPACT_CONTEXT_TOOL_NAME, description: 'Compact', parameters: { type: 'object' } }],
    })
    expect(tools.get(COMPACT_CONTEXT_TOOL_NAME)).toBeDefined()

    // Record live usage so advisory gate has live records.
    const latestAsst = rootHandle.events.filter(e => e.type === 'assistant/message').at(-1)!
    ctx.emit('session/event', rootHandle.session, latestAsst)

    // Simulate unexpected registry drift while local handle still exists.
    tools.tools.delete(COMPACT_CONTEXT_TOOL_NAME)
    expect(tools.get(COMPACT_CONTEXT_TOOL_NAME)).toBeUndefined()

    const decision = await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent, signal: new AbortController().signal },
      async () => ({ kind: 'continue', messages: [] }),
    )

    // Tool is re-registered for the next step.
    expect(tools.get(COMPACT_CONTEXT_TOOL_NAME)).toBeDefined()
    // Because host ToolStep.capture ran before pre-step, this step's advisory does NOT tell model to call compact_context yet.
    expect(decision.messages).toHaveLength(1)
    const text = (decision.messages![0]!.content[0] as { text: string }).text
    expect(text).not.toContain('compact_context')
  })

  it('distinguishes host prune-only from committed summary compaction, preserves pending compact_context, and escalates a CRITICAL notice without forcing immediate compaction', async () => {
    const compactRegion = vi.fn(async () => ({}))
    const rootHandle = createFakeSession({ id: 'root-prune-1', warm: false })
    const nodeTokens = seedHeavyRootSession(rootHandle, 12)
    const totalTokens = () => [...nodeTokens.values()].reduce((s, n) => s + n, 0)
    const tokenMeter = {
      measure: () => ({
        totalTokens: totalTokens(),
        nodes: [...nodeTokens.entries()].map(([seq, tokens]) => ({ seq, tokens })),
      }),
      contextPressure: () => ({
        contextWindow: 120_000,
        projectedTokens: totalTokens(),
      }),
    }

    const { ctx, agents, sessions } = await createRuntime({
      subConfig: {
        contextHealthEnabled: true,
        activeCompaction: { toolEnabled: true, advisoryEnabled: true },
      },
      presetCompaction: { config: { retainTokens: 10_000 }, compactRegion },
      tokenMeter,
    })

    sessions.items.push(rootHandle.session)
    const { agent, tools } = createFakeAgent(rootHandle)
    agents.items.push(agent)
    ;(ctx.emit as (e: string, ...args: unknown[]) => void)('agent/created', { agent, source: 'startup' })
    rootHandle.setWarm({
      config: { provider: 'deepseek', model: 'deepseek-chat' },
      tools: [{ name: COMPACT_CONTEXT_TOOL_NAME, description: 'Compact', parameters: { type: 'object' } }],
    })
    const latestAsst = rootHandle.events.filter(e => e.type === 'assistant/message').at(-1)!
    ctx.emit('session/event', rootHandle.session, latestAsst)

    const tool = tools.get(COMPACT_CONTEXT_TOOL_NAME)!
    expect(tool).toBeDefined()

    const simulateHostPruneOnly = () => {
      rootHandle.pushEvent({
        type: 'compaction/prune',
        time: 1_700_000_100_000,
        data: { shadowedRange: { start: 3, end: 3 }, shadowedSeqs: [3], shadowedTokenCount: 4_000 },
      } as never, false)
      rootHandle.pushEvent({
        type: 'compaction/prune',
        time: 1_700_000_100_001,
        data: { shadowedRange: { start: 5, end: 5 }, shadowedSeqs: [5], shadowedTokenCount: 6_500 },
      } as never, false)
      rootHandle.replaceGeneration += 2
    }

    // 1. Model scheduled compact_context(aggressive) -> host only pruned during next() -> MUST NOT drop pending!
    const sched = await tool.execute({ reason: 'phase done', retain_recent: 'aggressive' }, { agent } as never)
    expect(sched).toMatchObject({ status: 'scheduled', mode: 'aggressive' })

    const afterPendingPrune = await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent, signal: new AbortController().signal },
      async () => {
        simulateHostPruneOnly()
        return { kind: 'continue', messages: [] }
      },
    )
    expect(compactRegion).toHaveBeenCalledTimes(1)
    // Aggressive mode compacts up to the final balanced surface node.
    expect(compactRegion.mock.calls[0]![1]).toBe(rootHandle.surfaceNodes[rootHandle.surfaceNodes.length - 1])
    expect(afterPendingPrune.messages).toEqual([])

    // 2. No pending compact_context + host only pruned -> do NOT auto-compact immediately;
    //    let the model finish the current unit and directly escalate a CRITICAL prune notice!
    compactRegion.mockClear()
    const afterPruneOnly = await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent, signal: new AbortController().signal },
      async () => {
        simulateHostPruneOnly()
        return { kind: 'continue', messages: [] }
      },
    )
    expect(compactRegion).not.toHaveBeenCalled()
    expect(afterPruneOnly.messages).toHaveLength(1)
    const pruneNoticeText = (afterPruneOnly.messages![0]!.content[0] as { text: string }).text
    expect(pruneNoticeText).toContain('CRITICAL — host tool-result pruning')
    expect(pruneNoticeText).toContain('2 oversized tool result(s)')
    expect(pruneNoticeText).toContain('~10.5K tokens shadowed')
    expect(pruneNoticeText).toContain('`compact_context`')

    // 3. Host pruned AND committed real summary compaction (compaction/end without error) -> MUST NOT double-compact or emit prune notice!
    compactRegion.mockClear()
    const afterHostSummary = await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent, signal: new AbortController().signal },
      async () => {
        simulateHostPruneOnly()
        rootHandle.pushEvent({
          type: 'compaction/end',
          time: 1_700_000_120_000,
          data: { compactionId: 'host-summary-1', turn: 1 },
        } as never, false)
        rootHandle.replaceGeneration += 1
        return { kind: 'continue', messages: [] }
      },
    )
    expect(compactRegion).not.toHaveBeenCalled()
    expect(afterHostSummary.messages).toEqual([])

    // 4. Model-switch summary (compaction/end without compaction/prune) -> also recognized as host summarized.
    const seqBeforeSwitch = rootHandle.session.seq
    const genBeforeSwitch = rootHandle.replaceGeneration
    rootHandle.pushEvent({
      type: 'compaction/end',
      time: 1_700_000_130_000,
      data: { compactionId: 'host-switch-1', turn: 1 },
    } as never, false)
    rootHandle.replaceGeneration += 1
    expect(inspectHostPreStepCompaction(rootHandle.session, seqBeforeSwitch, genBeforeSwitch)).toEqual({
      hostSummarized: true,
      hostPrunedOnly: false,
      hostSummaryFailed: false,
    })
  })

  it('keeps host prune-only behavior when toolEnabled is false without resetting compaction cooldown or suppressing advisories, and excludes subagents', async () => {
    const compactRegion = vi.fn(async () => ({}))
    const rootHandle = createFakeSession({ id: 'root-prune-adv-only', warm: false })
    const nodeTokens = seedHeavyRootSession(rootHandle, 14)
    const totalTokens = [...nodeTokens.values()].reduce((s, n) => s + n, 0)
    const tokenMeter = {
      measure: () => ({
        totalTokens,
        nodes: [...nodeTokens.entries()].map(([seq, tokens]) => ({ seq, tokens })),
      }),
      contextPressure: () => ({ contextWindow: 120_000, projectedTokens: totalTokens }),
    }

    const { ctx, agents, sessions } = await createRuntime({
      subConfig: {
        contextHealthEnabled: true,
        activeCompaction: { toolEnabled: false, advisoryEnabled: true },
      },
      presetCompaction: { config: { retainTokens: 10_000 }, compactRegion },
      tokenMeter,
    })

    sessions.items.push(rootHandle.session)
    const { agent } = createFakeAgent(rootHandle)
    const subHandle = createFakeSession({ id: 'sub-prune-excluded', origin: 'subagent', delegationDepth: 1, warm: true })
    seedHeavyRootSession(subHandle, 12)
    const { agent: subAgent } = createFakeAgent(subHandle)
    agents.items.push(agent, subAgent)

    const latestAsst = rootHandle.events.filter(e => e.type === 'assistant/message').at(-1)!
    ctx.emit('session/event', rootHandle.session, latestAsst)

    // Host prunes only during next(): with toolEnabled=false, MUST NOT call compactRegion,
    // and MUST NOT reset lastCompactionStep or suppress the advisory on this step!
    const decision = await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent, signal: new AbortController().signal },
      async () => {
        rootHandle.pushEvent({
          type: 'compaction/prune',
          time: 1_700_000_200_000,
          data: { shadowedRange: { start: 3, end: 3 }, shadowedSeqs: [3], shadowedTokenCount: 4_000 },
        } as never, false)
        rootHandle.replaceGeneration += 1
        return { kind: 'continue', messages: [] }
      },
    )

    expect(compactRegion).not.toHaveBeenCalled()
    expect(decision.messages).toHaveLength(1)
    const advOnlyText = (decision.messages![0]!.content[0] as { text: string }).text
    expect(advOnlyText).toContain('<system-reminder>')
    expect(advOnlyText).toContain('CRITICAL — host tool-result pruning')
    expect(advOnlyText).toContain('1 oversized tool result(s)')
    expect(advOnlyText).not.toContain('compact_context')

    // Subagent experiencing compaction/prune is never touched even if toolEnabled is turned on.
    updateSubVolatileConfig(ctx, {
      contextHealthEnabled: true,
      activeCompaction: { toolEnabled: true, advisoryEnabled: true },
    })
    const subDecision = await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent: subAgent, signal: new AbortController().signal },
      async () => {
        subHandle.pushEvent({
          type: 'compaction/prune',
          time: 1_700_000_210_000,
          data: { shadowedRange: { start: 3, end: 3 }, shadowedSeqs: [3], shadowedTokenCount: 4_000 },
        } as never, false)
        subHandle.replaceGeneration += 1
        return { kind: 'continue', messages: [] }
      },
    )
    expect(compactRegion).not.toHaveBeenCalled()
    expect(subDecision.messages).toEqual([])
  })

  it('supports unified activeCompaction.enabled, mounts defer_compaction alongside compact_context, and records declined/accepted/ignored lifecycle to context-advisories.jsonl', async () => {
    let totalSurfaceTokens = 96_000
    const compactRegion = vi.fn(async () => {
      totalSurfaceTokens = 28_000
      return {}
    })
    const rootHandle = createFakeSession({ id: 'root-defer-1', warm: false })
    const nodeTokens = seedHeavyRootSession(rootHandle, 14)
    totalSurfaceTokens = [...nodeTokens.values()].reduce((s, n) => s + n, 0)
    const tokenMeter = {
      measure: () => ({
        totalTokens: totalSurfaceTokens,
        nodes: [...nodeTokens.entries()].map(([seq, tokens]) => ({ seq, tokens })),
      }),
      contextPressure: () => ({ contextWindow: 120_000, projectedTokens: totalSurfaceTokens }),
    }

    const { ctx, agents, sessions, dir } = await createRuntime({
      subConfig: {
        contextHealthEnabled: true,
        activeCompaction: { enabled: true },
      },
      presetCompaction: { config: { retainTokens: 10_000 }, compactRegion },
      tokenMeter,
    })

    sessions.items.push(rootHandle.session)
    const { agent, tools } = createFakeAgent(rootHandle)
    agents.items.push(agent)
    ;(ctx.emit as (e: string, ...args: unknown[]) => void)('agent/created', { agent, source: 'startup' })
    rootHandle.setWarm({
      config: { provider: 'deepseek', model: 'deepseek-chat' },
      tools: [
        { name: COMPACT_CONTEXT_TOOL_NAME, description: 'Compact', parameters: { type: 'object' } },
        { name: DEFER_COMPACTION_TOOL_NAME, description: 'Defer', parameters: { type: 'object' } },
      ],
    })

    // Both tools are mounted together when unified `enabled: true` is active.
    const compactTool = tools.get(COMPACT_CONTEXT_TOOL_NAME)!
    const deferTool = tools.get(DEFER_COMPACTION_TOOL_NAME)!
    expect(compactTool).toBeDefined()
    expect(deferTool).toBeDefined()
    expect(deferTool.isConcurrencySafe?.({ reason: '正在收尾单测' })).toBe(true)

    // Seed live usage record.
    const latestAsst = rootHandle.events.filter(e => e.type === 'assistant/message').at(-1)!
    ctx.emit('session/event', rootHandle.session, latestAsst)

    // Step 1: advisory triggers and includes defer_compaction guidance.
    const dec1 = await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent, signal: new AbortController().signal },
      async () => ({ kind: 'continue', messages: [] }),
    )
    expect(dec1.messages).toHaveLength(1)
    expect((dec1.messages![0]!.content[0] as { text: string }).text).toContain('defer_compaction')

    // Model explicitly defers compaction with a concise reason.
    const deferRes = await deferTool.execute(
      { reason: '正在收尾单测' },
      { agent, signal: new AbortController().signal } as never,
    ) as { status: string; reason: string; cooldownSteps: number }
    expect(deferRes.status).toBe('recorded')
    expect(deferRes.reason).toBe('正在收尾单测')
    expect(deferRes.cooldownSteps).toBe(6)

    // Next step inside decline cooldown: suppressed (no repeated reminder).
    const dec2 = await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent, signal: new AbortController().signal },
      async () => ({ kind: 'continue', messages: [] }),
    )
    expect(dec2.messages).toEqual([])

    // Host prune-only bypasses decline cooldown and emits direct CRITICAL escalation.
    const dec3 = await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent, signal: new AbortController().signal },
      async () => {
        rootHandle.pushEvent({
          type: 'compaction/prune',
          time: 1_700_000_300_000,
          data: { shadowedRange: { start: 3, end: 3 }, shadowedSeqs: [3], shadowedTokenCount: 12_000 },
        } as never, false)
        rootHandle.replaceGeneration += 1
        return { kind: 'continue', messages: [] }
      },
    )
    expect(dec3.messages).toHaveLength(1)

    // Model accepts compaction via compact_context and compaction executes on next pre-step.
    const acceptRes = await compactTool.execute(
      { reason: '单测全绿', retain_recent: 'normal' },
      { agent, signal: new AbortController().signal } as never,
    ) as { status: string }
    expect(acceptRes.status).toBe('scheduled')

    await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent, signal: new AbortController().signal },
      async () => ({ kind: 'continue', messages: [] }),
    )
    expect(compactRegion).toHaveBeenCalledTimes(1)

    // Verify persisted ledger contains both declined and accepted(+savedTokens) records.
    let saved: Awaited<ReturnType<ContextAdvisoryLog['readForSessions']>> = []
    await vi.waitFor(async () => {
      saved = await new ContextAdvisoryLog(() => dir).readForSessions(['root-defer-1'])
      expect(saved).toHaveLength(2)
      expect(saved[1]!.compactionStatus).toBe('succeeded')
    }, { timeout: 2000, interval: 15 })
    expect(saved[0]!.outcome).toBe('declined')
    expect(saved[0]!.reason).toBe('正在收尾单测')
    expect(saved[0]!.cooldownSteps).toBe(6)
    expect(saved[1]!.outcome).toBe('accepted')
    expect(saved[1]!.reason).toBe('单测全绿')
    expect(saved[1]!.savedTokens).toBeGreaterThan(0)
  })

  it('exposes minimal compact_context schema (reason + retain_recent), truncates oversized reason safely, preserves retry grace on ToolArgsError, and settles plain-text turn/end as turn-ended rather than ignored', async () => {
    const compactRegion = vi.fn(async () => ({}))
    const rootHandle = createFakeSession({ id: 'root-grace-turn-end', warm: false })
    const nodeTokens = seedHeavyRootSession(rootHandle, 14)
    const totalTokens = [...nodeTokens.values()].reduce((s, n) => s + n, 0)
    const tokenMeter = {
      measure: () => ({
        totalTokens,
        nodes: [...nodeTokens.entries()].map(([seq, tokens]) => ({ seq, tokens })),
      }),
      contextPressure: () => ({ contextWindow: 120_000, projectedTokens: totalTokens }),
    }

    const { ctx, agents, sessions, dir } = await createRuntime({
      subConfig: {
        contextHealthEnabled: true,
        activeCompaction: { enabled: true },
      },
      presetCompaction: { config: { retainTokens: 10_000 }, compactRegion },
      tokenMeter,
    })

    sessions.items.push(rootHandle.session)
    const { agent, tools } = createFakeAgent(rootHandle)
    agents.items.push(agent)
    ;(ctx.emit as (e: string, ...args: unknown[]) => void)('agent/created', { agent, source: 'startup' })
    rootHandle.setWarm({
      config: { provider: 'deepseek', model: 'deepseek-chat' },
      tools: [
        { name: COMPACT_CONTEXT_TOOL_NAME, description: 'Compact', parameters: { type: 'object' } },
        { name: DEFER_COMPACTION_TOOL_NAME, description: 'Defer', parameters: { type: 'object' } },
      ],
    })

    const compactTool = tools.get(COMPACT_CONTEXT_TOOL_NAME)!
    const latestAsst = rootHandle.events.filter(e => e.type === 'assistant/message').at(-1)!
    ctx.emit('session/event', rootHandle.session, latestAsst)

    // 1. Advisory injected -> model calls `compact_context` in assistant/message and hits schema ToolArgsError (invalid retain_recent)
    //    -> next pre-step keeps advisory alive for one retry instead of marking it ignored.
    const dec1 = await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent, signal: new AbortController().signal },
      async () => ({ kind: 'continue', messages: [] }),
    )
    expect(dec1.messages).toHaveLength(1)

    const failedAttemptMsg = rootHandle.pushEvent({
      type: 'assistant/message',
      time: 1_700_000_350_000,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 15,
        usage: { inputTokens: 1_000, outputTokens: 120, cacheReadTokens: 80_000 },
        message: {
          id: 'compact-attempt-err',
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
          content: [{ type: 'tool-call', id: 'tc-err-1', name: COMPACT_CONTEXT_TOOL_NAME, args: { reason: 'bad mode', retain_recent: 'invalid' } }],
        },
      },
    } as never)
    ctx.emit('session/event', rootHandle.session, failedAttemptMsg)
    const failedAttemptRes = rootHandle.pushEvent({
      type: 'tool/result',
      time: 1_700_000_350_050,
      surfaceOp: 'append',
      data: { toolCallId: 'tc-err-1', toolName: COMPACT_CONTEXT_TOOL_NAME, isError: true, content: [{ type: 'text', text: 'invalid arguments' }] },
    } as never)
    ctx.emit('session/event', rootHandle.session, failedAttemptRes)

    await expect(
      compactTool.execute(
        { reason: 'bad mode', retain_recent: 'invalid' as never },
        { agent, signal: new AbortController().signal } as never,
      ),
    ).rejects.toThrow(/retain_recent/)

    const decGrace = await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent, signal: new AbortController().signal },
      async () => ({ kind: 'continue', messages: [] }),
    )
    expect(decGrace.messages).toEqual([])

    // Model retries with oversized reason (300 chars) -> safely truncated & scheduled (no preserve_notes required)!
    expect(compactTool.parameters).not.toHaveProperty('preserve_notes')
    const retryRes = await compactTool.execute(
      {
        reason: 'r'.repeat(300),
        retain_recent: 'normal',
      },
      { agent, signal: new AbortController().signal } as never,
    ) as { status: string; note: string }
    expect(retryRes.status).toBe('scheduled')
    expect(retryRes.note).not.toContain('preserve_notes')

    await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent, signal: new AbortController().signal },
      async () => ({ kind: 'continue', messages: [] }),
    )
    expect(compactRegion).toHaveBeenCalledTimes(1)

    // 2. Host prune emits a second advisory -> model outputs a plain-text final reply (no tool calls) and ends the turn.
    const dec2 = await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent, signal: new AbortController().signal },
      async () => {
        rootHandle.pushEvent({
          type: 'compaction/prune',
          time: 1_700_000_400_000,
          data: { shadowedRange: { start: 3, end: 3 }, shadowedSeqs: [3], shadowedTokenCount: 15_000 },
        } as never, false)
        rootHandle.replaceGeneration += 1
        return { kind: 'continue', messages: [] }
      },
    )
    expect(dec2.messages).toHaveLength(1)

    const plainFinal = rootHandle.pushEvent({
      type: 'assistant/message',
      time: 1_700_000_401_000,
      surfaceOp: 'append',
      data: {
        turn: 2,
        step: 1,
        usage: { inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 30_000 },
        message: {
          id: 'plain-final-1',
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
          content: [{ type: 'text', text: 'Here is the complete final answer.' }],
        },
      },
    } as never)
    ctx.emit('session/event', rootHandle.session, plainFinal)
    ctx.emit('session/event', rootHandle.session, {
      type: 'turn/end',
      seq: plainFinal.seq + 1,
      time: 1_700_000_402_000,
      data: { turn: 2, reason: { kind: 'completed' } },
    } as never)

    let saved: Awaited<ReturnType<ContextAdvisoryLog['readForSessions']>> = []
    await vi.waitFor(async () => {
      saved = await new ContextAdvisoryLog(() => dir).readForSessions(['root-grace-turn-end'])
      expect(saved).toHaveLength(2)
      expect(saved[1]!.outcome).toBe('turn-ended')
    }, { timeout: 2000, interval: 15 })
    // First advisory was NOT misattributed as ignored during retry grace — it settled cleanly as accepted!
    expect(saved[0]!.outcome).toBe('accepted')
    expect(saved[0]!.compactionStatus).toBe('succeeded')
    // Second advisory settled cleanly as `turn-ended` instead of `ignored`!
    expect(saved[1]!.outcome).toBe('turn-ended')
  })

  it('pre-checks selectCompactionRange in compact_context and skips immediately without pending intent or failure backoff when fixed base + retain window leave no compactable span', async () => {
    const compactRegion = vi.fn(async () => ({}))
    const rootHandle = createFakeSession({ id: 'root-unsplittable-normal', warm: false })
    const nodeTokens = new Map<number, number>()
    const sysEv = rootHandle.pushEvent({
      type: 'system/message',
      time: 1_700_000_000_000,
      surfaceOp: 'append',
      data: { message: { role: 'system', content: [{ type: 'text', text: 'You are a helpful assistant.' }] } },
    } as never)
    nodeTokens.set(sysEv.seq, 15_000)

    const userEv = rootHandle.pushEvent({
      type: 'user/message',
      time: 1_700_000_001_000,
      surfaceOp: 'append',
      data: {
        source: { kind: 'user' },
        message: { role: 'user', content: [{ type: 'text', text: 'Inspect this module.' }] },
      },
    } as never)
    nodeTokens.set(userEv.seq, 500)

    const pushToolStep = (step: number, toolTokens: number, cacheReadTokens: number) => {
      const callId = `unsplittable-call-${String(step)}`
      const asstEv = rootHandle.pushEvent({
        type: 'assistant/message',
        time: 1_700_000_002_000 + step * 2_000,
        surfaceOp: 'append',
        data: {
          turn: 1,
          step,
          usage: { inputTokens: 15_000, outputTokens: 300, cacheReadTokens },
          message: {
            id: `unsplittable-msg-${String(step)}`,
            role: 'assistant',
            source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
            content: [{ type: 'tool-call', id: callId, name: 'read_file', arguments: { path: `src/u-${String(step)}.ts` } }],
          },
        },
      } as never)
      nodeTokens.set(asstEv.seq, 300)

      const toolEv = rootHandle.pushEvent({
        type: 'tool/result',
        time: 1_700_000_003_000 + step * 2_000,
        surfaceOp: 'append',
        data: {
          callId,
          name: 'read_file',
          message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: 'x'.repeat(200) }] },
        },
      } as never)
      nodeTokens.set(toolEv.seq, toolTokens)
      return asstEv
    }

    pushToolStep(1, 3_000, 15_000)
    const step2Asst = pushToolStep(2, 14_000, 18_000)

    const totalTokens = () => [...nodeTokens.values()].reduce((s, n) => s + n, 0)
    const tokenMeter = {
      measure: () => ({
        totalTokens: totalTokens(),
        nodes: [...nodeTokens.entries()].map(([seq, tokens]) => ({ seq, tokens })),
      }),
      contextPressure: () => ({
        contextWindow: 56_000,
        projectedTokens: totalTokens(),
      }),
    }

    const { ctx, agents, sessions, dir } = await createRuntime({
      subConfig: {
        contextHealthEnabled: true,
        activeCompaction: { enabled: true },
      },
      presetCompaction: { config: { retainTokens: 12_000 }, compactRegion },
      tokenMeter,
    })

    sessions.items.push(rootHandle.session)
    const { agent, tools } = createFakeAgent(rootHandle)
    agents.items.push(agent)
    ;(ctx.emit as (e: string, ...args: unknown[]) => void)('agent/created', { agent, source: 'startup' })
    rootHandle.setWarm({
      config: { provider: 'deepseek', model: 'deepseek-chat' },
      tools: [
        { name: COMPACT_CONTEXT_TOOL_NAME, description: 'Compact', parameters: { type: 'object' } },
        { name: DEFER_COMPACTION_TOOL_NAME, description: 'Defer', parameters: { type: 'object' } },
      ],
    })
    ctx.emit('session/event', rootHandle.session, step2Asst)

    // Precondition: totalTokens (33_100) >= minCompactableTokens (8_000),
    // yet fixed base (15_000) + retain window (14_300) leave only 3_800 (< 8_000).
    expect(totalTokens()).toBe(33_100)
    expect(selectCompactionRange({
      session: rootHandle.session,
      mode: 'normal',
      minCompactableTokens: 8_000,
      tokenMeter,
      compaction: { config: { retainTokens: 12_000 } },
    })).toBeUndefined()

    const compactTool = tools.get(COMPACT_CONTEXT_TOOL_NAME)!
    const skipped = await compactTool.execute(
      { reason: 'try compact too early', retain_recent: 'normal' },
      { agent, signal: new AbortController().signal } as never,
    ) as { status: string; mode?: string; activeTokensBefore?: number; estimatedCompactableTokens?: number; note: string }
    expect(skipped.status).toBe('skipped')
    expect(skipped.mode).toBe('normal')
    expect(skipped.activeTokensBefore).toBe(33_100)
    expect(skipped.estimatedCompactableTokens).toBe(0)
    expect(skipped.note).toContain('retention window')

    // Next pre-step must NOT execute compaction or emit a failure notice (no pending intent queued).
    const afterSkip = await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent, signal: new AbortController().signal },
      async () => ({ kind: 'continue', messages: [] }),
    )
    expect(compactRegion).not.toHaveBeenCalled()
    expect(afterSkip.messages).toEqual([])
    const persistedAfterSkip = await new ContextAdvisoryLog(() => dir).readForSessions(['root-unsplittable-normal'])
    expect(persistedAfterSkip).toHaveLength(0)

    // Grow conversation by just 1 step (still < default failureBackoffSteps = 4) so it becomes splittable.
    const step3Asst = pushToolStep(3, 16_000, 34_000)
    ctx.emit('session/event', rootHandle.session, step3Asst)
    expect(totalTokens()).toBe(49_400)

    // Advisory triggers immediately (proving lastFailureStep was NOT polluted by the pre-check skip).
    const advDecision = await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent, signal: new AbortController().signal },
      async () => ({ kind: 'continue', messages: [] }),
    )
    expect(advDecision.messages).toHaveLength(1)
    expect((advDecision.messages![0]!.content[0] as { text: string }).text).toContain('<system-reminder>')

    // Calling compact_context now immediately schedules and executes silently.
    const scheduled = await compactTool.execute(
      { reason: 'now splittable', retain_recent: 'normal' },
      { agent, signal: new AbortController().signal } as never,
    ) as { status: string; mode?: string }
    expect(scheduled).toMatchObject({ status: 'scheduled', mode: 'normal' })

    const execDecision = await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent, signal: new AbortController().signal },
      async () => ({ kind: 'continue', messages: [] }),
    )
    expect(compactRegion).toHaveBeenCalledTimes(1)
    expect(execDecision.messages).toEqual([])
  })

  it('pre-checks selectCompactionRange in aggressive mode and returns skipped without queuing pending when fixed base leaves too little history', async () => {
    const compactRegion = vi.fn(async () => ({}))
    const rootHandle = createFakeSession({ id: 'root-unsplittable-aggressive', warm: false })
    const nodeTokens = new Map<number, number>()
    const sysEv = rootHandle.pushEvent({
      type: 'system/message',
      time: 1_700_000_000_000,
      surfaceOp: 'append',
      data: { message: { role: 'system', content: [{ type: 'text', text: 'System base prompt.' }] } },
    } as never)
    nodeTokens.set(sysEv.seq, 20_000)
    const userEv = rootHandle.pushEvent({
      type: 'user/message',
      time: 1_700_000_001_000,
      surfaceOp: 'append',
      data: { source: { kind: 'user' }, message: { role: 'user', content: [{ type: 'text', text: 'Hi.' }] } },
    } as never)
    nodeTokens.set(userEv.seq, 500)
    const asstEv = rootHandle.pushEvent({
      type: 'assistant/message',
      time: 1_700_000_002_000,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        usage: { inputTokens: 20_500, outputTokens: 100, cacheReadTokens: 0 },
        message: {
          id: 'agg-m-1',
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
          content: [{ type: 'tool-call', id: 'agg-c-1', name: 'read_file', arguments: { path: 'a.ts' } }],
        },
      },
    } as never)
    nodeTokens.set(asstEv.seq, 300)
    const toolEv = rootHandle.pushEvent({
      type: 'tool/result',
      time: 1_700_000_003_000,
      surfaceOp: 'append',
      data: { callId: 'agg-c-1', name: 'read_file', message: { role: 'tool', toolCallId: 'agg-c-1', content: [{ type: 'text', text: 'ok' }] } },
    } as never)
    nodeTokens.set(toolEv.seq, 3_200)

    const tokenMeter = {
      measure: () => ({
        totalTokens: [...nodeTokens.values()].reduce((s, n) => s + n, 0),
        nodes: [...nodeTokens.entries()].map(([seq, tokens]) => ({ seq, tokens })),
      }),
      contextPressure: () => ({ contextWindow: 120_000, projectedTokens: 24_000 }),
    }

    const { ctx, agents, sessions } = await createRuntime({
      subConfig: {
        contextHealthEnabled: true,
        activeCompaction: { enabled: true },
      },
      presetCompaction: { config: { retainTokens: 10_000 }, compactRegion },
      tokenMeter,
    })
    sessions.items.push(rootHandle.session)
    const { agent, tools } = createFakeAgent(rootHandle)
    agents.items.push(agent)
    ;(ctx.emit as (e: string, ...args: unknown[]) => void)('agent/created', { agent, source: 'startup' })

    const compactTool = tools.get(COMPACT_CONTEXT_TOOL_NAME)!
    const skipped = await compactTool.execute(
      { reason: 'try aggressive early', retain_recent: 'aggressive' },
      { agent, signal: new AbortController().signal } as never,
    ) as { status: string; mode?: string; activeTokensBefore?: number; estimatedCompactableTokens?: number; note: string }
    expect(skipped.status).toBe('skipped')
    expect(skipped.mode).toBe('aggressive')
    expect(skipped.activeTokensBefore).toBe(24_000)
    expect(skipped.estimatedCompactableTokens).toBe(0)
    expect(skipped.note).toContain('fixed base context')
    expect(skipped.note).not.toContain('use retain_recent: "aggressive"')

    const afterSkip = await (ctx.waterfall as (e: string, p: unknown, fallback: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>)(
      'agent/pre-step',
      { agent, signal: new AbortController().signal },
      async () => ({ kind: 'continue', messages: [] }),
    )
    expect(compactRegion).not.toHaveBeenCalled()
    expect(afterSkip.messages).toEqual([])
  })
})
