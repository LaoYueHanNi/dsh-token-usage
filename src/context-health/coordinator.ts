/**
 * Active compaction coordinator: enforces root-main-session isolation,
 * cache-first Tool Catalog Stability, Preset-isolated service resolution,
 * balanced range selection, and post-`next()` inter-step compaction &
 * `<system-reminder>` advisory injection inside `agent/pre-step`.
 *
 * @module token-usage/context-health/coordinator
 */

import type { Context } from '@deepseek-ai/cordis'
import { boundContextSummary, createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm/types'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { estimateHeuristicTokens } from '../context-composition.ts'
import { DEFAULT_COMPACTION_RETAIN_RATIO, isV04CompactionConfig } from '../context-health.ts'
import type { ContextHealthService } from '../context-health-service.ts'
import { consoleLogger, type LoggerLike } from '../log.ts'
import type { CostState } from '../wire.ts'
import {
  CONTEXT_ADVISORY_SOURCE_KIND,
  createEmptySessionCompactionState,
  evaluateActiveCompactionGate,
  renderCompactionFailureNotice,
  renderContextAdvisory,
  type ContextAdvisorySourceMeta,
  type HostPruneEscalationSignal,
  type ResolvedActiveCompactionPolicy,
  type SessionCompactionMemoryState,
} from './active-compaction-policy.ts'
import {
  COMPACT_CONTEXT_TOOL_NAME,
  createCompactContextTool,
  type CompactContextRequest,
  type CompactContextToolOutput,
  type CompactRetainMode,
} from './compact-tool.ts'
import {
  DEFER_COMPACTION_TOOL_NAME,
  createDeferCompactionTool,
  type DeferCompactionRequest,
  type DeferCompactionToolOutput,
} from './defer-tool.ts'
import {
  localDayKeyOf,
  type ContextAdvisoryLog,
  type ContextAdvisoryRecord,
} from './advisory-log.ts'
import type { TokenUsageCoreService } from './contract.ts'

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'token-usage-context-advisory': {
      readonly kind: 'token-usage-context-advisory'
      readonly form: 'notice'
      readonly summary: string
      readonly advisory?: ContextAdvisorySourceMeta
    }
  }
}

/** Structural duck-type for a host live Agent (compatible across DSH versions). */
export interface CoordinatorAgentLike {
  readonly id?: string
  readonly session: Session
  readonly ctx?: Context
  readonly options?: {
    provider?: string
    model?: string
  }
}

/** Structural duck-type for `agent/pre-step` decision payloads. */
export interface PreStepDecisionLike {
  readonly kind: 'continue' | 'reject'
  readonly messages?: readonly UserMessage[]
  readonly reason?: string
  readonly [key: string]: unknown
}

interface CompactionEngineLike {
  config?: {
    retainRatio?: number
    retainTokens?: number
    retainTail?: boolean
    minSummaryTokens?: number
    quoteRatio?: number
    quoteTokens?: number
    modelPolicies?: readonly {
      provider?: string
      model?: string
      retainRatio?: number
      retainTokens?: number
      retainTail?: boolean
      quoteRatio?: number
      quoteTokens?: number
    }[]
  }
  compactRegion?: (
    start: SessionSeq,
    end: SessionSeq,
    agent: CoordinatorAgentLike,
    signal?: AbortSignal,
  ) => Promise<unknown>
}

interface TokenMeterLike {
  measure?: (session: Session) => {
    totalTokens?: number
    nodes?: readonly { seq: number; tokens: number }[]
  }
  contextPressure?: (session: Session) => {
    contextWindow?: number
    pressureTokens?: number
    projectedTokens?: number
  }
}

interface ToolsRegistryLike {
  register?: (tool: ToolDefinition) => () => void
  get?: (name: string, agent?: unknown) => unknown
}

interface PendingCompactionIntent {
  request: CompactContextRequest
  scheduledAtStep: number
  advisoryRecord?: ContextAdvisoryRecord
}

interface SessionToolHandle {
  dispose: () => void | Promise<unknown>
  softDisabled: boolean
  ready?: Promise<unknown>
  settled: boolean
}

interface HostPreStepCompactionOutcome {
  /** True iff host committed a real summary compaction (pressure, model switch, or prune+summary). */
  hostSummarized: boolean
  /** True iff host only pruned tool results without committing a summary compaction. */
  hostPrunedOnly: boolean
  /** True iff host attempted a summary compaction during `next()` and recorded an error. */
  hostSummaryFailed: boolean
  /** Prune telemetry when `hostPrunedOnly` is true. */
  hostPrune?: HostPruneEscalationSignal
}

function sessionHeaderIncludesActiveCompactionTool(session: Session): boolean {
  const candidate = session as { requestHeader?: () => { tools?: readonly { name?: unknown }[] } | undefined }
  if (typeof candidate.requestHeader !== 'function') return false
  try {
    const tools = candidate.requestHeader()?.tools
    return Array.isArray(tools) && tools.some(
      tool => tool?.name === COMPACT_CONTEXT_TOOL_NAME || tool?.name === DEFER_COMPACTION_TOOL_NAME,
    )
  } catch {
    return false
  }
}

/**
 * Inspect events appended during `await next()` in `agent/pre-step` to distinguish
 * a committed host summary compaction (`compaction/end` without error) from a
 * prune-only rewrite (`compaction/prune` with no committed summary).
 */
export function inspectHostPreStepCompaction(
  session: Session,
  seqBefore: number | undefined,
  genBefore: number,
): HostPreStepCompactionOutcome {
  const genAfter = session.surface?.replaceGeneration ?? genBefore
  if (genAfter <= genBefore) {
    return { hostSummarized: false, hostPrunedOnly: false, hostSummaryFailed: false }
  }

  const candidate = session as unknown as {
    seq?: unknown
    eventAt?: (seq: number) => SessionEvent | undefined
  }
  if (seqBefore === undefined || typeof candidate.seq !== 'number' || typeof candidate.eventAt !== 'function') {
    return { hostSummarized: true, hostPrunedOnly: false, hostSummaryFailed: false }
  }

  let sawSuccessfulSummary = false
  let sawSummaryFailure = false
  let prunedCount = 0
  let prunedShadowedTokens = 0
  for (let s = seqBefore; s < candidate.seq; s += 1) {
    const ev = candidate.eventAt(s)
    if (ev === undefined) continue
    if (ev.type === 'compaction/end') {
      const data = asRecord(ev.data)
      const failed = typeof data?.error === 'string' && data.error !== ''
      if (failed) {
        sawSummaryFailure = true
      } else {
        sawSuccessfulSummary = true
      }
    } else if (ev.type === 'compaction/prune') {
      prunedCount += 1
      const data = asRecord(ev.data)
      if (typeof data?.shadowedTokenCount === 'number' && Number.isFinite(data.shadowedTokenCount) && data.shadowedTokenCount > 0) {
        prunedShadowedTokens += Math.round(data.shadowedTokenCount)
      }
    }
  }

  if (sawSuccessfulSummary) {
    return { hostSummarized: true, hostPrunedOnly: false, hostSummaryFailed: false }
  }
  if (prunedCount > 0) {
    return {
      hostSummarized: false,
      hostPrunedOnly: true,
      hostSummaryFailed: sawSummaryFailure,
      hostPrune: { prunedCount, shadowedTokens: prunedShadowedTokens },
    }
  }
  // Fallback for custom surface replacements or minimal test doubles that bump
  // `replaceGeneration` without appending `compaction/*` events.
  return {
    hostSummarized: !sawSummaryFailure,
    hostPrunedOnly: false,
    hostSummaryFailed: sawSummaryFailure,
  }
}

function unwrapAgentPayload(payload: unknown): CoordinatorAgentLike | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  if ('agent' in payload) {
    const inner = (payload as { agent?: unknown }).agent
    if (typeof inner === 'object' && inner !== null && 'session' in inner) {
      return inner as CoordinatorAgentLike
    }
  }
  if ('session' in payload) return payload as CoordinatorAgentLike
  return undefined
}

/** Selected balanced compaction span on a session's current surface. */
export interface SelectedCompactionRange {
  startSeq: SessionSeq
  endSeq: SessionSeq
  nodeCount: number
  estimatedCompactableTokens: number
  retainedTailTokens: number
  totalSurfaceTokens: number
}

/**
 * Authoritative root-main-session predicate: excludes subagent children
 * (`origin === 'subagent'` or `delegationDepth > 0`) and side sessions
 * (`origin === 'side'`). User-forked main sessions remain eligible.
 */
export function isRootMainSession(
  session: { header?: { origin?: unknown; delegationDepth?: unknown } } | undefined,
): boolean {
  if (session === undefined) return false
  const header = session.header
  const origin = header?.origin
  const depth = typeof header?.delegationDepth === 'number' && Number.isFinite(header.delegationDepth)
    ? header.delegationDepth
    : 0
  return origin === undefined && depth === 0
}

/**
 * Resolve an agent-scoped host service in strict precedence order:
 * 1. Preset-isolated service via `ctx.agentPresets.serviceFor(agent, name)` (Web / Desktop)
 * 2. Agent-local context via `agent.ctx.get(name)`
 * 3. Root host context via `ctx.get(name)` (CLI / Headless)
 */
export function resolveAgentScopedService<T = unknown>(
  ctx: Context,
  agent: CoordinatorAgentLike | undefined,
  serviceName: string,
): T | undefined {
  if (agent !== undefined) {
    try {
      const presets = ctx.get?.('agentPresets' as never) as {
        serviceFor?: (target: unknown, name: string) => unknown
      } | undefined
      if (typeof presets?.serviceFor === 'function') {
        const fromPreset = presets.serviceFor(agent, serviceName)
        if (fromPreset !== undefined) return fromPreset as T
      }
    } catch {
      // Optional preset isolation seam unavailable.
    }
    try {
      const fromAgentCtx = agent.ctx?.get?.(serviceName as never)
      if (fromAgentCtx !== undefined) return fromAgentCtx as T
    } catch {
      // Inactive or absent agent ctx.
    }
  }
  try {
    return ctx.get?.(serviceName as never) as T | undefined
  } catch {
    return undefined
  }
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function assistantMessageHasToolCall(event: SessionEvent, toolName: string): boolean {
  if (event.type !== 'assistant/message') return false
  const data = asRecord(event.data)
  const msg = asRecord(data?.message)
  const content = Array.isArray(msg?.content) ? msg.content : undefined
  if (content === undefined) return false
  for (const block of content) {
    const b = asRecord(block)
    if ((b?.type === 'tool-call' || b?.type === 'tool_use') && b?.name === toolName) {
      return true
    }
  }
  return false
}

function eventToolBalanceDelta(event: SessionEvent): number {
  if (event.type === 'assistant/message') {
    const data = asRecord(event.data)
    const msg = asRecord(data?.message)
    const content = Array.isArray(msg?.content) ? msg.content : undefined
    if (content === undefined) return 0
    let count = 0
    for (const block of content) {
      const b = asRecord(block)
      if (b?.type === 'tool-call' || b?.type === 'tool_use') count += 1
    }
    return count
  }
  if (event.type === 'tool/result') return -1
  return 0
}

/**
 * Compute per-cut tool-pairing balance over `session.surface.nodes` using the
 * exact algorithm of `@deepseek-ai/dsh-compaction`'s `tool-pairing.ts`.
 * Returns `undefined` if the surface is empty or corrupted.
 */
function computeSurfaceCutBalance(
  session: Session,
  nodes: readonly SessionSeq[],
): { cutBalanced: boolean[]; events: SessionEvent[] } | undefined {
  if (nodes.length === 0) return undefined
  const cutBalanced: boolean[] = [true]
  const events: SessionEvent[] = []
  let openToolCalls = 0
  for (const seq of nodes) {
    const ev = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined
    if (ev === undefined || ev.seq !== seq) return undefined
    events.push(ev)
    openToolCalls += eventToolBalanceDelta(ev)
    if (openToolCalls < 0) return undefined
    cutBalanced.push(openToolCalls === 0)
  }
  return { cutBalanced, events }
}

/**
 * Detect whether a leading surface checkpoint node is a frozen recall index
 * stub (forward compatibility with future `dsh-compact-recallable` hosts).
 */
function isFrozenRecallIndexNode(event: SessionEvent, totalCheckpoints: number): boolean {
  if (event.type !== 'user/message') return false
  const data = asRecord(event.data)
  const source = asRecord(data?.source) ?? asRecord(asRecord(data?.message)?.source)
  if (source === undefined) return false
  if (source.kind === 'compact-recall-index') return true
  if (source.kind === 'compact-checkpoint' && totalCheckpoints > 1) {
    if (source.frozenIndex === true || source.recallIndex === true || source.pinnedIndex === true) {
      return true
    }
  }
  return false
}

function resolveRetainBudgetTokens(input: {
  compaction?: CompactionEngineLike
  contextWindow: number
  provider?: string
  model?: string
}): number {
  const cfg = input.compaction?.config
  const policies = Array.isArray(cfg?.modelPolicies) ? cfg.modelPolicies : undefined
  const override = input.provider !== undefined && input.model !== undefined
    ? policies?.find(p => p.provider === input.provider && p.model === input.model)
    : undefined
  // DSH 0.4.0+ defaults `retainTail` to `false`: the host passes `retainTokens = 0`
  // with `keepUnread = true` and embeds recent dialogue quotes in the summary
  // instead of holding back verbatim tail turns. Match that selection budget so
  // active `compact_context(normal)` does not stay artificially more conservative.
  if (isV04CompactionConfig(cfg)) {
    const retainTail = typeof override?.retainTail === 'boolean'
      ? override.retainTail
      : typeof cfg?.retainTail === 'boolean'
        ? cfg.retainTail
        : false
    if (!retainTail) return 0
  }
  const retainTokens = override?.retainTokens ?? cfg?.retainTokens
  if (typeof retainTokens === 'number' && Number.isFinite(retainTokens) && retainTokens >= 0) {
    return Math.round(retainTokens)
  }
  const retainRatio = override?.retainRatio ?? cfg?.retainRatio ?? DEFAULT_COMPACTION_RETAIN_RATIO
  const safeRatio = typeof retainRatio === 'number' && Number.isFinite(retainRatio) && retainRatio >= 0 && retainRatio <= 0.8
    ? retainRatio
    : DEFAULT_COMPACTION_RETAIN_RATIO
  return Math.round(Math.max(1, input.contextWindow) * safeRatio)
}

/**
 * Select a tool-pairing balanced inclusive surface span `[startSeq, endSeq]`
 * for `compaction.compactRegion()`.
 */
export function selectCompactionRange(input: {
  session: Session
  mode: CompactRetainMode
  minCompactableTokens: number
  tokenMeter?: TokenMeterLike
  compaction?: CompactionEngineLike
  provider?: string
  model?: string
  /** Optional fallback context window when tokenMeter does not expose one. */
  fallbackContextWindow?: number
}): SelectedCompactionRange | undefined {
  const surface = input.session.surface
  const nodes = surface?.nodes
  if (!Array.isArray(nodes) || nodes.length < 3) return undefined

  const balanced = computeSurfaceCutBalance(input.session, nodes)
  if (balanced === undefined) return undefined
  const { cutBalanced, events } = balanced

  const measured = typeof input.tokenMeter?.measure === 'function'
    ? (() => {
      try { return input.tokenMeter.measure!(input.session) } catch { return undefined }
    })()
    : undefined
  const nodeTokenMap = new Map<number, number>()
  if (Array.isArray(measured?.nodes)) {
    for (const item of measured.nodes) {
      if (typeof item.seq === 'number' && typeof item.tokens === 'number' && item.tokens >= 0) {
        nodeTokenMap.set(item.seq, Math.round(item.tokens))
      }
    }
  }
  const nodeTokens: number[] = events.map((ev) => {
    const official = nodeTokenMap.get(ev.seq)
    return official !== undefined ? official : estimateHeuristicTokens(ev.data)
  })
  const totalSurfaceTokens = typeof measured?.totalTokens === 'number' && Number.isFinite(measured.totalTokens)
    ? Math.max(0, Math.round(measured.totalTokens))
    : nodeTokens.reduce((sum, n) => sum + n, 0)

  let checkpointCount = 0
  for (const ev of events) {
    const data = asRecord(ev.data)
    const source = asRecord(data?.source) ?? asRecord(asRecord(data?.message)?.source)
    if (source?.kind === 'compact-checkpoint') checkpointCount += 1
  }

  // Start index: skip leading system/message and any frozen recall-index stubs.
  let startIdx = 0
  while (startIdx < events.length) {
    const ev = events[startIdx]!
    if (ev.type === 'system/message' || isFrozenRecallIndexNode(ev, checkpointCount)) {
      startIdx += 1
      continue
    }
    break
  }
  while (startIdx < events.length && cutBalanced[startIdx] !== true) {
    startIdx += 1
  }
  if (startIdx >= events.length - 1) return undefined

  let endIdx = -1
  if (input.mode === 'aggressive') {
    for (let idx = events.length - 1; idx >= startIdx + 1; idx -= 1) {
      if (cutBalanced[idx + 1] === true) {
        endIdx = idx
        break
      }
    }
  } else {
    // 'normal' mode: preserve host retain window (and at least the latest balanced unit).
    const pressureInfo = typeof input.tokenMeter?.contextPressure === 'function'
      ? (() => {
        try { return input.tokenMeter.contextPressure!(input.session) } catch { return undefined }
      })()
      : undefined
    const contextWindow = typeof pressureInfo?.contextWindow === 'number' && pressureInfo.contextWindow > 0
      ? pressureInfo.contextWindow
      : (input.fallbackContextWindow ?? 128_000)
    const hostRetainTokens = resolveRetainBudgetTokens({
      ...(input.compaction !== undefined ? { compaction: input.compaction } : {}),
      contextWindow,
      ...(input.provider !== undefined ? { provider: input.provider } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
    })

    // Walk backward accumulating retained tail until we satisfy both hostRetainTokens
    // and at least one trailing balanced unit (covering the compact_context turn).
    let retained = 0
    let seenTrailingBalancedUnit = false
    for (let idx = events.length - 1; idx >= startIdx + 1; idx -= 1) {
      retained += nodeTokens[idx] ?? 0
      if (cutBalanced[idx] === true) {
        if (!seenTrailingBalancedUnit) {
          seenTrailingBalancedUnit = true
        }
        if (retained >= hostRetainTokens) {
          endIdx = idx - 1
          break
        }
      }
    }
  }

  if (endIdx < startIdx + 1) return undefined
  if (cutBalanced[startIdx] !== true || cutBalanced[endIdx + 1] !== true) return undefined

  let estimatedCompactableTokens = 0
  for (let idx = startIdx; idx <= endIdx; idx += 1) {
    estimatedCompactableTokens += nodeTokens[idx] ?? 0
  }
  let retainedTailTokens = 0
  for (let idx = endIdx + 1; idx < events.length; idx += 1) {
    retainedTailTokens += nodeTokens[idx] ?? 0
  }

  if (estimatedCompactableTokens < input.minCompactableTokens) return undefined

  return {
    startSeq: nodes[startIdx]!,
    endSeq: nodes[endIdx]!,
    nodeCount: endIdx - startIdx + 1,
    estimatedCompactableTokens,
    retainedTailTokens,
    totalSurfaceTokens,
  }
}

function isColdMainSession(session: Session): boolean {
  const candidate = session as { requestHeader?: () => unknown }
  if (typeof candidate.requestHeader !== 'function') return true
  try {
    return candidate.requestHeader() === undefined
  } catch {
    return true
  }
}

function countMainStepsOnSession(session: Session): number {
  const candidate = session as unknown as {
    seq?: number
    eventAt?: (seq: number) => SessionEvent | undefined
  }
  if (typeof candidate.seq !== 'number' || typeof candidate.eventAt !== 'function') return 0
  let steps = 0
  for (let i = 0; i < candidate.seq; i += 1) {
    if (candidate.eventAt(i)?.type === 'assistant/message') steps += 1
  }
  return steps
}

/** Options wiring {@link ActiveCompactionCoordinator} into `token-usage-context-health`. */
export interface ActiveCompactionCoordinatorOptions {
  ctx: Context
  core: TokenUsageCoreService
  healthService: ContextHealthService
  advisoryLog?: ContextAdvisoryLog
  isHealthEnabled: () => boolean
  isToolEnabled: () => boolean
  isAdvisoryEnabled: () => boolean
  getPolicy: () => ResolvedActiveCompactionPolicy
  logger?: LoggerLike
}

/**
 * Runtime coordinator for root-session active compaction tool mounting
 * (`compact_context` + `defer_compaction`), inter-step deferred `compactRegion()`
 * execution, tiered advisory injection, and advisory decision ledger tracking.
 */
export class ActiveCompactionCoordinator {
  private readonly logger: LoggerLike
  private readonly toolDef: ToolDefinition
  private readonly deferToolDef: ToolDefinition
  private readonly toolHandles = new Map<string, SessionToolHandle>()
  private readonly pendingIntents = new Map<string, PendingCompactionIntent>()
  private readonly activeAdvisories = new Map<string, ContextAdvisoryRecord>()
  private readonly advisoryRetryGrace = new Set<string>()
  private readonly lastAssistantHadToolCalls = new Map<string, boolean>()
  private readonly sessionMemory = new Map<string, SessionCompactionMemoryState>()
  private readonly mainStepCounts = new Map<string, number>()
  private advisorySeq = 0

  constructor(private readonly options: ActiveCompactionCoordinatorOptions) {
    this.logger = options.logger ?? consoleLogger
    this.toolDef = createCompactContextTool({
      scheduleCompaction: (agent, request) => this.handleToolSchedule(agent as CoordinatorAgentLike | undefined, request),
      onArgsRejected: (agent) => this.handleCompactArgsRejected(agent as CoordinatorAgentLike | undefined),
    })
    this.deferToolDef = createDeferCompactionTool({
      recordDeferral: (agent, request) => this.handleToolDefer(agent as CoordinatorAgentLike | undefined, request),
    })
  }

  /** Attach all lifecycle listeners via `ctx.effect()` and sync existing live agents. */
  mount(): () => void {
    const { ctx } = this.options
    const disposers: (() => void)[] = []

    const registerAgents = (): void => {
      const agents = this.listLiveAgents()
      for (const agent of agents) {
        this.syncAgentToolRegistration(agent, { allowHotMutation: false })
      }
    }

    // Track agent creation and disposal. Host `agent/created` is a serial
    // event carrying `{ agent, source, signal }` and awaits async listeners
    // before the agent dispatches its first request.
    disposers.push((ctx.on as (event: string, listener: (...args: any[]) => any) => () => void)(
      'agent/created',
      async (payload: unknown) => {
        const agent = unwrapAgentPayload(payload)
        if (agent?.session !== undefined) {
          await this.syncAgentToolRegistration(agent, { allowHotMutation: false })
        }
      },
    ))
    disposers.push((ctx.on as (event: string, listener: (...args: any[]) => any) => () => void)(
      'agent/disposed',
      (payload: unknown) => {
        const agent = unwrapAgentPayload(payload)
        const sid = agent?.session?.id ?? agent?.id
        if (typeof sid === 'string') this.cleanupSession(sid)
      },
    ))
    disposers.push(ctx.on('session/disposed', (session: Session) => {
      this.cleanupSession(session.id)
    }))

    // Track step counts, clear stale intents on turn/end, and record host compactions.
    disposers.push(ctx.on('session/event', (session: Session, event: SessionEvent) => {
      if (!isRootMainSession(session)) return
      const sid = session.id
      if (event.type === 'assistant/message') {
        const prev = this.mainStepCounts.get(sid) ?? Math.max(0, countMainStepsOnSession(session) - 1)
        this.mainStepCounts.set(sid, prev + 1)
        this.lastAssistantHadToolCalls.set(sid, eventToolBalanceDelta(event) > 0)
        // If the model explicitly called `compact_context`, arm a 1-step retry grace
        // so even a schema-level ToolArgsError before `execute()` won't misreport
        // the pending advisory as `ignored`. Successful scheduling clears the grace.
        if (this.activeAdvisories.has(sid) && assistantMessageHasToolCall(event, COMPACT_CONTEXT_TOOL_NAME)) {
          this.advisoryRetryGrace.add(sid)
        }
      } else if (event.type === 'turn/end') {
        // Stale intents must never leak into a later turn. When the model ended the
        // turn cleanly with a plain-text reply (no tool calls), it followed our
        // instruction not to call `defer_compaction` on final replies — settle as
        // `turn-ended` instead of misreporting `ignored`.
        this.pendingIntents.delete(sid)
        this.advisoryRetryGrace.delete(sid)
        const hadTools = this.lastAssistantHadToolCalls.get(sid) === true
        this.lastAssistantHadToolCalls.delete(sid)
        if (hadTools) {
          this.settlePendingAdvisoryAsIgnored(sid)
        } else {
          this.settlePendingAdvisoryAsTurnEnded(sid)
        }
      } else if (event.type === 'compaction/end') {
        const data = asRecord(event.data)
        const failed = typeof data?.error === 'string' && data.error !== ''
        if (!failed) {
          const step = this.currentStepOf(session)
          const mem = this.memoryOf(sid)
          mem.lastCompactionStep = step
          mem.lastAdvisoryLevel = null
          mem.lastDeclineStep = null
          mem.consecutiveIgnored = 0
          mem.consecutiveDeclined = 0
        }
      }
    }))

    // Outermost `agent/pre-step` waterfall listener; ALWAYS awaits `next()` before acting.
    disposers.push((ctx.on as (
      event: string,
      listener: (payload: { agent: CoordinatorAgentLike; signal?: AbortSignal }, next: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>,
      options?: { prepend?: boolean },
    ) => () => void)(
      'agent/pre-step',
      async ({ agent, signal }, next) => this.handlePreStep(agent, signal, next),
      { prepend: true },
    ))

    registerAgents()

    return () => {
      for (const dispose of disposers) {
        try { dispose() } catch { /* ignore cleanup error */ }
      }
      this.disposeAllTools()
      this.pendingIntents.clear()
      this.activeAdvisories.clear()
      this.advisoryRetryGrace.clear()
      this.lastAssistantHadToolCalls.clear()
      this.sessionMemory.clear()
      this.mainStepCounts.clear()
    }
  }

  /**
   * Re-sync all live agents after a volatile configuration change while
   * respecting KV-Cache Tool Catalog Stability on warm sessions.
   */
  syncConfig(): void {
    if (!this.options.isHealthEnabled() || !this.options.isToolEnabled()) {
      this.pendingIntents.clear()
    }
    for (const agent of this.listLiveAgents()) {
      this.syncAgentToolRegistration(agent, { allowHotMutation: false })
    }
  }

  /** Inspect whether `compact_context` is currently exposed and active for an agent. */
  isToolVisibleForAgent(agent: CoordinatorAgentLike): boolean {
    if (!this.options.isHealthEnabled() || !this.options.isToolEnabled()) return false
    const handle = this.toolHandles.get(agent.session.id)
    if (handle === undefined || handle.softDisabled) return false
    const present = this.isCompactToolPresentInRegistry(agent)
    if (present !== undefined) return present
    return true
  }

  private isCompactToolPresentInRegistry(agent: CoordinatorAgentLike): boolean | undefined {
    const tools = resolveAgentScopedService<ToolsRegistryLike>(this.options.ctx, agent, 'tools')
    if (typeof tools?.get !== 'function') return undefined
    try {
      return tools.get(COMPACT_CONTEXT_TOOL_NAME, agent) !== undefined
        && tools.get(DEFER_COMPACTION_TOOL_NAME, agent) !== undefined
    } catch {
      return undefined
    }
  }

  /** Cache-first tool registration for one agent, with reload & drift recovery. */
  syncAgentToolRegistration(
    agent: CoordinatorAgentLike,
    opts: { allowHotMutation: boolean },
  ): Promise<void> | void {
    const session = agent.session
    const sid = session.id
    let existing = this.toolHandles.get(sid)

    if (!isRootMainSession(session)) {
      if (existing !== undefined) {
        this.toolHandles.delete(sid)
        this.safeDisposeHandle(existing)
      }
      return
    }

    const wantEnabled = this.options.isHealthEnabled() && this.options.isToolEnabled()
    const isCold = isColdMainSession(session)

    if (wantEnabled) {
      if (existing !== undefined) {
        // Re-enable locally; if the settled registration vanished from the host
        // registry (runtime drift), drop the stale handle and re-register below.
        existing.softDisabled = false
        if (!existing.settled) {
          return existing.ready !== undefined ? existing.ready.then(() => undefined) : undefined
        }
        if (this.isCompactToolPresentInRegistry(agent) !== false) {
          return
        }
        this.toolHandles.delete(sid)
        this.safeDisposeHandle(existing)
        existing = undefined
      }

      // Warm session without a local handle: allow immediate re-registration ONLY
      // when its latest request header already exposed an active compaction tool
      // (reload recovery), or at a compaction boundary (`allowHotMutation`).
      // Never mutate a never-mounted warm session on first hot-enable.
      const recoverAfterReload = !isCold && sessionHeaderIncludesActiveCompactionTool(session)
      if (!isCold && !opts.allowHotMutation && !recoverAfterReload) return

      const agentCtx = agent.ctx
      if (agentCtx === undefined) return

      // Official DSH pattern: register per-agent tools via `agent.ctx.inject(['tools'], scope => ...)`
      // so `scope.tools.register()` binds to the agent's scoped layer (`scopeOf(this.ctx)`).
      if (typeof agentCtx.inject === 'function') {
        try {
          let registeredInScope = false
          const fiber = agentCtx.inject(['tools'], (scopeCtx) => {
            const scopeTools = (scopeCtx as unknown as { tools?: ToolsRegistryLike }).tools
            if (typeof scopeTools?.register !== 'function') return
            const hasCompact = (() => {
              if (typeof scopeTools.get !== 'function') return false
              try { return scopeTools.get(COMPACT_CONTEXT_TOOL_NAME, agent) !== undefined } catch { return false }
            })()
            const hasDefer = (() => {
              if (typeof scopeTools.get !== 'function') return false
              try { return scopeTools.get(DEFER_COMPACTION_TOOL_NAME, agent) !== undefined } catch { return false }
            })()
            if (!hasCompact) {
              scopeCtx.effect(
                () => scopeTools.register!(this.toolDef),
                'token-usage-context-health: compact_context',
              )
            }
            if (!hasDefer) {
              scopeCtx.effect(
                () => scopeTools.register!(this.deferToolDef),
                'token-usage-context-health: defer_compaction',
              )
            }
            registeredInScope = true
          })
          const handle: SessionToolHandle = {
            dispose: () => fiber.dispose(),
            softDisabled: false,
            settled: registeredInScope,
          }
          const ready = Promise.resolve(fiber)
            .then(() => {
              handle.settled = true
            })
            .catch((error: unknown) => {
              if (this.toolHandles.get(sid) === handle) {
                this.toolHandles.delete(sid)
              }
              this.logger.warn('[token-usage-context-health] failed to register active compaction tools:', error)
            })
          handle.ready = ready
          this.toolHandles.set(sid, handle)
          return ready
        } catch (error: unknown) {
          this.logger.warn('[token-usage-context-health] failed to inject tools on agent context:', error)
          return
        }
      }

      // Fallback for minimal test doubles without `agent.ctx.inject`.
      const agentTools = agentCtx.get?.('tools' as never) as ToolsRegistryLike | undefined
      if (typeof agentTools?.register !== 'function') return
      const disposers: (() => void)[] = []
      const tryRegister = (def: ToolDefinition): void => {
        if (typeof agentTools.get === 'function') {
          try {
            if (agentTools.get(def.name, agent) !== undefined) return
          } catch {
            // Proceed when get() throws on optional scope.
          }
        }
        disposers.push(agentTools.register!(def))
      }
      try {
        tryRegister(this.toolDef)
        tryRegister(this.deferToolDef)
        if (disposers.length > 0) {
          this.toolHandles.set(sid, {
            dispose: () => {
              for (const fn of disposers) {
                try { fn() } catch { /* ignore */ }
              }
            },
            softDisabled: false,
            settled: true,
          })
        }
      } catch (error: unknown) {
        for (const fn of disposers) {
          try { fn() } catch { /* ignore */ }
        }
        this.logger.warn('[token-usage-context-health] failed to register active compaction tools:', error)
      }
      return
    }

    // `wantEnabled === false`
    if (existing === undefined) return
    if (isCold || opts.allowHotMutation) {
      this.toolHandles.delete(sid)
      this.safeDisposeHandle(existing)
    } else {
      // Warm session: soft-disable only, keeping the tool catalog intact to preserve KV-Cache.
      existing.softDisabled = true
    }
  }

  private handleToolSchedule(
    agent: CoordinatorAgentLike | undefined,
    request: CompactContextRequest,
  ): CompactContextToolOutput {
    if (agent === undefined || agent.session === undefined) {
      return {
        status: 'unavailable',
        note: 'Active compaction is unavailable because no active agent session was attached to this tool call.',
      }
    }
    const session = agent.session
    if (!isRootMainSession(session)) {
      return {
        status: 'disabled',
        note: 'Active compaction is restricted to root main sessions; subagent and side sessions are excluded.',
      }
    }
    const sid = session.id
    const handle = this.toolHandles.get(sid)
    if (!this.options.isHealthEnabled() || !this.options.isToolEnabled() || handle?.softDisabled === true) {
      return {
        status: 'disabled',
        note: 'Active compaction tool has been disabled in settings; continue your task normally.',
      }
    }

    const compaction = resolveAgentScopedService<CompactionEngineLike>(this.options.ctx, agent, 'compaction')
    if (typeof compaction?.compactRegion !== 'function') {
      return {
        status: 'unavailable',
        note: 'Host compaction service is unavailable in this runtime; continue your task normally.',
      }
    }

    if (this.pendingIntents.has(sid)) {
      return {
        status: 'skipped',
        mode: request.retainRecent,
        note: 'A compaction is already scheduled before the next reasoning step; do not call compact_context again.',
      }
    }

    const policy = this.options.getPolicy()
    const currentStep = this.currentStepOf(session)
    const mem = this.memoryOf(sid)
    if (mem.lastCompactionStep !== null
      && currentStep - mem.lastCompactionStep < 2
      && mem.lastAdvisoryLevel !== 'critical') {
      return {
        status: 'skipped',
        mode: request.retainRecent,
        note: 'Context was just compacted; continue your task instead of compacting again immediately.',
      }
    }

    const tokenMeter = resolveAgentScopedService<TokenMeterLike>(this.options.ctx, agent, 'tokenMeter')
    const range = selectCompactionRange({
      session,
      mode: request.retainRecent,
      minCompactableTokens: policy.minCompactableTokens,
      ...(tokenMeter !== undefined ? { tokenMeter } : {}),
      compaction,
      ...(agent.options?.provider !== undefined ? { provider: agent.options.provider } : {}),
      ...(agent.options?.model !== undefined ? { model: agent.options.model } : {}),
    })

    const hasInspectableSurface = Array.isArray(session.surface?.nodes) && session.surface.nodes.length >= 3
    const measuredTotal = range?.totalSurfaceTokens
      ?? (typeof tokenMeter?.measure === 'function'
        ? (() => {
          try { return Math.max(0, Math.round(tokenMeter.measure!(session)?.totalTokens ?? 0)) } catch { return 0 }
        })()
        : 0)

    if (range === undefined) {
      if (measuredTotal > 0 && measuredTotal < policy.minCompactableTokens) {
        return {
          status: 'skipped',
          mode: request.retainRecent,
          activeTokensBefore: measuredTotal,
          estimatedCompactableTokens: 0,
          note: `Compactable history is below the minimum threshold (${String(policy.minCompactableTokens)} tokens); skipping compaction to preserve prefix cache.`,
        }
      }
      // Pre-check balanced compactable range before enqueuing pending intent so
      // fixed-base + retain-window limits return `skipped` immediately without
      // triggering step-boundary failure backoff. Keep empty/uninitialized test
      // stubs (no surface nodes and no meter reading) passing through.
      if (hasInspectableSurface || measuredTotal > 0) {
        return {
          status: 'skipped',
          mode: request.retainRecent,
          ...(measuredTotal > 0 ? { activeTokensBefore: measuredTotal } : {}),
          estimatedCompactableTokens: 0,
          note: request.retainRecent === 'normal'
            ? `No balanced compactable span is currently available after keeping fixed base context and the recent retention window (minimum ${String(policy.minCompactableTokens)} compactable tokens); skipping compaction. Continue your task normally, or use retain_recent: "aggressive" at a clean phase handoff if needed.`
            : `No balanced compactable span is currently available after keeping fixed base context (minimum ${String(policy.minCompactableTokens)} compactable tokens); skipping compaction. Continue your task normally.`,
        }
      }
    }

    const now = Date.now()
    this.advisoryRetryGrace.delete(sid)
    const existingAdv = this.activeAdvisories.get(sid)
    let advisoryRecord: ContextAdvisoryRecord
    if (existingAdv !== undefined) {
      this.activeAdvisories.delete(sid)
      advisoryRecord = {
        ...existingAdv,
        outcome: 'accepted',
        decisionAt: now,
        reason: request.reason,
        retainMode: request.retainRecent,
        compactionStatus: 'scheduled',
        ...(measuredTotal > 0 ? { tokensBefore: measuredTotal } : {}),
      }
    } else {
      advisoryRecord = {
        id: this.nextAdvisoryId(now),
        sessionId: sid,
        ts: now,
        day: localDayKeyOf(now),
        step: currentStep,
        ...(typeof agent.options?.model === 'string' && agent.options.model !== '' ? { model: agent.options.model } : {}),
        level: 'warn',
        triggerReason: 'model-initiated',
        occupancyPct: 0,
        activeTokens: measuredTotal,
        outcome: 'accepted',
        decisionAt: now,
        reason: request.reason,
        retainMode: request.retainRecent,
        compactionStatus: 'scheduled',
        ...(measuredTotal > 0 ? { tokensBefore: measuredTotal } : {}),
        proactive: true,
      }
    }
    void this.options.advisoryLog?.upsert(advisoryRecord)

    this.pendingIntents.set(sid, {
      request,
      scheduledAtStep: currentStep,
      advisoryRecord,
    })

    return {
      status: 'scheduled',
      mode: request.retainRecent,
      note: 'Compaction is scheduled and will execute silently before your next reasoning step. Proceed directly with your next step once the compacted summary appears; do NOT call compact_context again.',
      ...(measuredTotal > 0 ? { activeTokensBefore: measuredTotal } : {}),
      ...(range !== undefined
        ? {
          estimatedCompactableTokens: range.estimatedCompactableTokens,
          retainedTailTokens: range.retainedTailTokens,
        }
        : {}),
    }
  }

  private handleToolDefer(
    agent: CoordinatorAgentLike | undefined,
    request: DeferCompactionRequest,
  ): DeferCompactionToolOutput {
    if (agent === undefined || agent.session === undefined) {
      return {
        status: 'unavailable',
        reason: request.reason,
        note: 'Active compaction deferral is unavailable because no active agent session was attached.',
      }
    }
    const session = agent.session
    if (!isRootMainSession(session)) {
      return {
        status: 'disabled',
        reason: request.reason,
        note: 'Active compaction deferral is restricted to root main sessions.',
      }
    }
    const sid = session.id
    const handle = this.toolHandles.get(sid)
    if (!this.options.isHealthEnabled() || !this.options.isToolEnabled() || handle?.softDisabled === true) {
      return {
        status: 'disabled',
        reason: request.reason,
        note: 'Active compaction collaboration is currently disabled in settings; continue your task normally.',
      }
    }

    const policy = this.options.getPolicy()
    const currentStep = this.currentStepOf(session)
    const mem = this.memoryOf(sid)
    mem.lastDeclineStep = currentStep
    mem.consecutiveDeclined += 1

    const now = Date.now()
    this.advisoryRetryGrace.delete(sid)
    const cooldownSteps = policy.declineCooldownSteps
    const existingAdv = this.activeAdvisories.get(sid)
    let advisoryLevel: 'warn' | 'critical' | undefined
    let advisoryTrigger: string | undefined
    let occupancyPct: number | undefined

    if (existingAdv !== undefined) {
      this.activeAdvisories.delete(sid)
      advisoryLevel = existingAdv.level
      advisoryTrigger = existingAdv.triggerReason
      occupancyPct = existingAdv.occupancyPct
      const updated: ContextAdvisoryRecord = {
        ...existingAdv,
        outcome: 'declined',
        decisionAt: now,
        reason: request.reason,
        cooldownSteps,
      }
      void this.options.advisoryLog?.upsert(updated)
    } else {
      const record: ContextAdvisoryRecord = {
        id: this.nextAdvisoryId(now),
        sessionId: sid,
        ts: now,
        day: localDayKeyOf(now),
        step: currentStep,
        ...(typeof agent.options?.model === 'string' && agent.options.model !== '' ? { model: agent.options.model } : {}),
        level: mem.lastAdvisoryLevel ?? 'warn',
        triggerReason: 'model-deferred',
        occupancyPct: 0,
        activeTokens: 0,
        outcome: 'declined',
        decisionAt: now,
        reason: request.reason,
        cooldownSteps,
      }
      advisoryLevel = record.level
      advisoryTrigger = record.triggerReason
      void this.options.advisoryLog?.upsert(record)
    }

    return {
      status: 'recorded',
      reason: request.reason,
      cooldownSteps,
      ...(advisoryLevel !== undefined ? { advisoryLevel } : {}),
      ...(advisoryTrigger !== undefined ? { advisoryTrigger } : {}),
      ...(occupancyPct !== undefined ? { occupancyPct } : {}),
      note: `Deferral recorded ("${request.reason}"). Context health advisories are paused for ${String(cooldownSteps)} steps unless severity escalates or the host prunes tool outputs.`,
    }
  }

  private async handlePreStep(
    agent: CoordinatorAgentLike,
    signal: AbortSignal | undefined,
    next: () => Promise<PreStepDecisionLike>,
  ): Promise<PreStepDecisionLike> {
    if (agent?.session === undefined || !isRootMainSession(agent.session)) {
      return next()
    }

    const session = agent.session
    const sid = session.id

    // Self-heal any missing tool registration (e.g. runtime handle drift).
    // Note: host `preStep` captures `ToolStep` before dispatching `agent/pre-step`,
    // so a recovery here takes effect starting from the next step.
    let recoveredInCurrentPreStep = false
    if (this.options.isHealthEnabled() && this.options.isToolEnabled() && !this.isToolVisibleForAgent(agent)) {
      const recovery = this.syncAgentToolRegistration(agent, { allowHotMutation: false })
      if (recovery !== undefined) await recovery
      if (this.toolHandles.has(sid)) {
        recoveredInCurrentPreStep = true
      }
    }

    const genBefore = session.surface?.replaceGeneration ?? 0
    const seqBefore = typeof (session as { seq?: unknown }).seq === 'number'
      ? (session as { seq: number }).seq
      : undefined

    // Invariant: ALWAYS delegate to downstream listeners (ArchivedSessionGate,
    // budget guards, model-switch / automatic pressure compaction) FIRST.
    const decision = await next()

    if (decision.kind === 'reject' || signal?.aborted === true) {
      return decision
    }

    const hostOutcome = inspectHostPreStepCompaction(session, seqBefore, genBefore)
    const pending = this.pendingIntents.get(sid)

    if (hostOutcome.hostSummarized) {
      this.pendingIntents.delete(sid)
      this.advisoryRetryGrace.delete(sid)
      this.settlePendingAdvisoryAsIgnored(sid)
      const step = this.currentStepOf(session)
      const mem = this.memoryOf(sid)
      mem.lastCompactionStep = step
      mem.lastAdvisoryLevel = null
      mem.lastDeclineStep = null
      mem.consecutiveIgnored = 0
      mem.consecutiveDeclined = 0
      this.options.healthService.clear()
      this.syncAgentToolRegistration(agent, { allowHotMutation: true })
      return decision
    }

    if (hostOutcome.hostPrunedOnly) {
      // Tool-result pruning rewrote surface nodes and already paid the prefix-cache
      // invalidation cost. Do NOT force an immediate second rewrite/summary mid-task;
      // clear cached health snapshots, honor any explicit pending `compact_context`,
      // and otherwise escalate a clear advisory so the model finishes its
      // current unit and decides whether to compact cleanly.
      this.options.healthService.clear()
      if (hostOutcome.hostSummaryFailed) {
        this.memoryOf(sid).lastFailureStep = this.currentStepOf(session)
      }
    }

    if (pending !== undefined) {
      this.pendingIntents.delete(sid)
      this.advisoryRetryGrace.delete(sid)
      return this.executePendingCompaction(agent, pending, decision, signal)
    }

    // If the model just attempted `compact_context` on the previous step but hit
    // argument validation, keep the active advisory alive for one retry step so
    // it is not prematurely marked as ignored before the model can correct args.
    if (this.advisoryRetryGrace.delete(sid) && this.activeAdvisories.has(sid)) {
      return decision
    }

    // Any previous advisory still pending at the next pre-step received neither
    // `compact_context` nor `defer_compaction` — settle it as silently ignored.
    this.settlePendingAdvisoryAsIgnored(sid)

    if (!this.options.isHealthEnabled() || !this.options.isAdvisoryEnabled()) {
      return decision
    }

    return this.evaluateAndMaybeInjectAdvisory(
      agent,
      decision,
      signal,
      recoveredInCurrentPreStep,
      hostOutcome.hostPrunedOnly ? hostOutcome.hostPrune : undefined,
    )
  }

  private async executePendingCompaction(
    agent: CoordinatorAgentLike,
    pending: PendingCompactionIntent,
    decision: PreStepDecisionLike,
    signal: AbortSignal | undefined,
  ): Promise<PreStepDecisionLike> {
    const session = agent.session
    const sid = session.id
    const policy = this.options.getPolicy()
    const step = this.currentStepOf(session)
    const mem = this.memoryOf(sid)

    const compaction = resolveAgentScopedService<CompactionEngineLike>(this.options.ctx, agent, 'compaction')
    if (typeof compaction?.compactRegion !== 'function') {
      mem.lastFailureStep = step
      this.recordCompactionOutcome(pending.advisoryRecord, { compactionStatus: 'failed' })
      return this.appendNotice(decision, renderCompactionFailureNotice('host compaction service unavailable'))
    }

    const tokenMeter = resolveAgentScopedService<TokenMeterLike>(this.options.ctx, agent, 'tokenMeter')
    const range = selectCompactionRange({
      session,
      mode: pending.request.retainRecent,
      minCompactableTokens: policy.minCompactableTokens,
      ...(tokenMeter !== undefined ? { tokenMeter } : {}),
      compaction,
      ...(agent.options?.provider !== undefined ? { provider: agent.options.provider } : {}),
      ...(agent.options?.model !== undefined ? { model: agent.options.model } : {}),
    })
    if (range === undefined) {
      mem.lastFailureStep = step
      this.recordCompactionOutcome(pending.advisoryRecord, { compactionStatus: 'skipped' })
      return this.appendNotice(
        decision,
        renderCompactionFailureNotice('insufficient balanced compactable history at step boundary'),
      )
    }

    const tokensBefore = range.totalSurfaceTokens
    try {
      await compaction.compactRegion(range.startSeq, range.endSeq, agent, signal)
      mem.lastCompactionStep = step
      mem.lastAdvisoryLevel = null
      mem.lastDeclineStep = null
      mem.consecutiveIgnored = 0
      mem.consecutiveDeclined = 0
      this.options.healthService.clear()
      const tokensAfter = (() => {
        if (typeof tokenMeter?.measure !== 'function') return undefined
        try {
          const m = tokenMeter.measure(session)
          return typeof m?.totalTokens === 'number' && Number.isFinite(m.totalTokens)
            ? Math.max(0, Math.round(m.totalTokens))
            : undefined
        } catch {
          return undefined
        }
      })()
      const savedTokens = tokensAfter !== undefined && tokensBefore > tokensAfter
        ? tokensBefore - tokensAfter
        : range.estimatedCompactableTokens
      this.recordCompactionOutcome(pending.advisoryRecord, {
        compactionStatus: 'succeeded',
        tokensBefore,
        ...(tokensAfter !== undefined ? { tokensAfter } : {}),
        savedTokens,
      })
      // Prefix cache is rebuilding after compaction — safe window to realize any
      // deferred tool-catalog additions or soft-disabled removals.
      this.syncAgentToolRegistration(agent, { allowHotMutation: true })
      // Success is intentionally silent: the new `<compacted-summary>` and
      // forward-consistent tool result already instruct the model cleanly.
      return decision
    } catch (error: unknown) {
      if (signal?.aborted === true) {
        throw error
      }
      mem.lastFailureStep = step
      const msg = error instanceof Error ? error.message : String(error)
      this.recordCompactionOutcome(pending.advisoryRecord, { compactionStatus: 'failed' })
      this.logger.warn(`[token-usage-context-health] active compaction failed for session ${sid}:`, msg)
      return this.appendNotice(decision, renderCompactionFailureNotice(msg))
    }
  }

  private async evaluateAndMaybeInjectAdvisory(
    agent: CoordinatorAgentLike,
    decision: PreStepDecisionLike,
    signal: AbortSignal | undefined,
    recoveredInCurrentPreStep = false,
    hostPrune?: HostPruneEscalationSignal,
  ): Promise<PreStepDecisionLike> {
    const session = agent.session
    const sid = session.id
    const policy = this.options.getPolicy()
    const currentStep = this.currentStepOf(session)
    const mem = this.memoryOf(sid)

    // O(1) fast short-circuit checks before touching records or scanning events.
    // Bypassed when host just performed a prune-only rewrite so the model always
    // receives the direct critical escalation notice on this step.
    if (hostPrune === undefined) {
      if (mem.lastFailureStep !== null && currentStep - mem.lastFailureStep < policy.failureBackoffSteps) {
        return decision
      }
      if (mem.lastCompactionStep !== null && currentStep - mem.lastCompactionStep < 2) {
        return decision
      }

      const tokenMeter = resolveAgentScopedService<TokenMeterLike>(this.options.ctx, agent, 'tokenMeter')
      if (typeof tokenMeter?.measure === 'function') {
        try {
          const measured = tokenMeter.measure(session)
          if (typeof measured?.totalTokens === 'number' && measured.totalTokens < policy.minCompactableTokens) {
            return decision
          }
        } catch {
          // Fall through to full snapshot evaluation.
        }
      }
    }

    try {
      const [records, pricing] = await Promise.all([
        this.options.core.getSessionLiveRecords(sid),
        this.options.core.getPricingContext(),
      ])
      if (isAborted(signal)) return decision

      const currency = this.options.core.getCurrency()
      const costState: CostState = pricing.available ? 'ready' : 'pricing-unavailable'
      const liveContext = await this.options.healthService.getLivePolicyContext({
        session,
        records,
        pricing,
        currency,
        costState,
      })
      if (liveContext === undefined || isAborted(signal)) return decision

      // Hydrate memory anchors from durable session events after restart/resume.
      this.syncMemoryFromDurableFacts(mem, liveContext)
      const effectiveStep = Math.max(currentStep, liveContext.mainTurnCount)
      this.mainStepCounts.set(sid, effectiveStep)

      const gate = evaluateActiveCompactionGate({
        snapshot: liveContext.snapshot,
        activeToolItems: liveContext.activeToolItems,
        currentStep: effectiveStep,
        memory: mem,
        compactionRetainRatio: liveContext.compactionRetainRatio,
        ...(liveContext.compactionRetainTokens !== undefined
          ? { compactionRetainTokens: liveContext.compactionRetainTokens }
          : {}),
        ...(hostPrune !== undefined ? { hostPrune } : {}),
        policy,
      })

      if (!gate.allow) return decision

      const toolAvailable = !recoveredInCurrentPreStep && this.isToolVisibleForAgent(agent)
      const rendered = renderContextAdvisory({
        snapshot: liveContext.snapshot,
        gate,
        toolAvailable,
      })

      mem.lastAdvisoryStep = effectiveStep
      if (gate.escalated) {
        mem.consecutiveIgnored = 1
      } else {
        mem.consecutiveIgnored += 1
      }
      mem.lastAdvisoryLevel = rendered.level

      const now = Date.now()
      const occupancyPct = Math.round(Math.max(0, liveContext.snapshot.axes.pressure.effectivePressure) * 100)
      const advRecord: ContextAdvisoryRecord = {
        id: this.nextAdvisoryId(now),
        sessionId: sid,
        ts: now,
        day: localDayKeyOf(now),
        step: effectiveStep,
        ...(typeof agent.options?.model === 'string' && agent.options.model !== '' ? { model: agent.options.model } : {}),
        level: rendered.level,
        triggerReason: gate.effectiveReason,
        occupancyPct,
        activeTokens: liveContext.snapshot.composition.activeTokens,
        outcome: toolAvailable ? 'pending' : 'advisory-only',
      }
      if (toolAvailable) {
        this.activeAdvisories.set(sid, advRecord)
        this.lastAssistantHadToolCalls.delete(sid)
      }
      void this.options.advisoryLog?.upsert(advRecord)

      return this.appendNotice(decision, rendered)
    } catch (error: unknown) {
      this.logger.warn(`[token-usage-context-health] pre-step advisory evaluation skipped for ${sid}:`, error)
      return decision
    }
  }

  private appendNotice(
    decision: PreStepDecisionLike,
    notice: { summary: string; text: string; meta?: ContextAdvisorySourceMeta },
  ): PreStepDecisionLike {
    const existing = Array.isArray(decision.messages) ? decision.messages : []
    const message = createUserMessage({
      content: [{ type: 'text', text: notice.text }],
      source: {
        kind: CONTEXT_ADVISORY_SOURCE_KIND,
        form: 'notice',
        summary: boundContextSummary(notice.summary),
        ...(notice.meta !== undefined ? { advisory: notice.meta } : {}),
      },
    })
    return {
      ...decision,
      messages: [...existing, message],
    }
  }

  private syncMemoryFromDurableFacts(
    mem: SessionCompactionMemoryState,
    facts: {
      lastCompactionMainTurn: number | null
      lastAdvisoryMainTurn: number | null
      lastAdvisoryLevel: 'warn' | 'critical' | null
      advisoriesSinceLastCompaction: number
    },
  ): void {
    if (facts.lastCompactionMainTurn !== null) {
      if (mem.lastCompactionStep === null || facts.lastCompactionMainTurn > mem.lastCompactionStep) {
        mem.lastCompactionStep = facts.lastCompactionMainTurn
        mem.lastAdvisoryLevel = null
        mem.consecutiveIgnored = 0
      }
    }
    if (facts.lastAdvisoryMainTurn !== null) {
      if (mem.lastAdvisoryStep === null || facts.lastAdvisoryMainTurn > mem.lastAdvisoryStep) {
        mem.lastAdvisoryStep = facts.lastAdvisoryMainTurn
        mem.lastAdvisoryLevel = facts.lastAdvisoryLevel
        mem.consecutiveIgnored = Math.max(mem.consecutiveIgnored, facts.advisoriesSinceLastCompaction)
      }
    }
  }

  private memoryOf(sessionId: string): SessionCompactionMemoryState {
    let mem = this.sessionMemory.get(sessionId)
    if (mem === undefined) {
      mem = createEmptySessionCompactionState()
      this.sessionMemory.set(sessionId, mem)
    }
    return mem
  }

  private currentStepOf(session: Session): number {
    const cached = this.mainStepCounts.get(session.id)
    if (cached !== undefined) return cached
    const counted = countMainStepsOnSession(session)
    this.mainStepCounts.set(session.id, counted)
    return counted
  }

  private listLiveAgents(): readonly CoordinatorAgentLike[] {
    try {
      const agents = this.options.ctx.get?.('agents' as never) as {
        list?: () => readonly CoordinatorAgentLike[]
      } | undefined
      return typeof agents?.list === 'function' ? agents.list() : []
    } catch {
      return []
    }
  }

  private safeDisposeHandle(handle: SessionToolHandle): void {
    try {
      const result = handle.dispose()
      if (result !== undefined && typeof (result as Promise<unknown>).catch === 'function') {
        void (result as Promise<unknown>).catch(() => {})
      }
    } catch {
      // ignore cleanup error
    }
  }

  private nextAdvisoryId(now: number): string {
    this.advisorySeq += 1
    return `adv_${String(now)}_${String(this.advisorySeq)}`
  }

  private handleCompactArgsRejected(agent: CoordinatorAgentLike | undefined): void {
    const sid = agent?.session?.id
    if (typeof sid !== 'string' || sid === '') return
    if (this.activeAdvisories.has(sid)) {
      this.advisoryRetryGrace.add(sid)
    }
  }

  private settlePendingAdvisoryAsIgnored(sessionId: string): void {
    const active = this.activeAdvisories.get(sessionId)
    if (active === undefined) return
    this.activeAdvisories.delete(sessionId)
    if (active.outcome !== 'pending') return
    void this.options.advisoryLog?.upsert({
      ...active,
      outcome: 'ignored',
      decisionAt: Date.now(),
    })
  }

  private settlePendingAdvisoryAsTurnEnded(sessionId: string): void {
    const active = this.activeAdvisories.get(sessionId)
    if (active === undefined) return
    this.activeAdvisories.delete(sessionId)
    if (active.outcome !== 'pending') return
    const mem = this.sessionMemory.get(sessionId)
    if (mem !== undefined && mem.consecutiveIgnored > 0) {
      mem.consecutiveIgnored -= 1
    }
    void this.options.advisoryLog?.upsert({
      ...active,
      outcome: 'turn-ended',
      decisionAt: Date.now(),
    })
  }

  private recordCompactionOutcome(
    record: ContextAdvisoryRecord | undefined,
    patch: {
      compactionStatus: 'succeeded' | 'failed' | 'skipped'
      tokensBefore?: number
      tokensAfter?: number
      savedTokens?: number
    },
  ): void {
    if (record === undefined) return
    void this.options.advisoryLog?.upsert({
      ...record,
      compactionStatus: patch.compactionStatus,
      ...(patch.tokensBefore !== undefined ? { tokensBefore: patch.tokensBefore } : {}),
      ...(patch.tokensAfter !== undefined ? { tokensAfter: patch.tokensAfter } : {}),
      ...(patch.savedTokens !== undefined ? { savedTokens: patch.savedTokens } : {}),
    })
  }

  private cleanupSession(sessionId: string): void {
    this.advisoryRetryGrace.delete(sessionId)
    this.lastAssistantHadToolCalls.delete(sessionId)
    this.settlePendingAdvisoryAsIgnored(sessionId)
    const handle = this.toolHandles.get(sessionId)
    if (handle !== undefined) {
      this.toolHandles.delete(sessionId)
      this.safeDisposeHandle(handle)
    }
    this.pendingIntents.delete(sessionId)
    this.sessionMemory.delete(sessionId)
    this.mainStepCounts.delete(sessionId)
  }

  private disposeAllTools(): void {
    for (const handle of this.toolHandles.values()) {
      this.safeDisposeHandle(handle)
    }
    this.toolHandles.clear()
  }
}
