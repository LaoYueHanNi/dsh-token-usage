/**
 * Host-side context health projection service: reads official host projections
 * (`ctx.tokenMeter`, `ctx.sessionProjections`, `ctx.compaction`) with graceful
 * fallback to `ctx.sessionQuery.readSurface` / `ctx.sessionPersistence.load`,
 * caches snapshots by `(sessionId, lastSeq)` in an in-memory LRU (max 50), and
 * persists the 6 scalar rollup fields on request settlement / compaction end.
 *
 * Never recalculates during streaming deltas and never persists tool bodies.
 *
 * @module token-usage/context-health-service
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import {
  buildCacheExpiryThresholdMap,
  lookupRouteCacheExpiryMs,
  type CacheTransitionSample,
} from './cache-survival.ts'
import { readRecentCacheSamples } from './cache-survival-store.ts'
import {
  computeCompactionTriggerTokens,
  computeSessionContextHealth,
  DEFAULT_COMPACTION_HEADROOM_TOKENS,
  DEFAULT_COMPACTION_RETAIN_RATIO,
  DEFAULT_COMPACTION_THRESHOLD_RATIO,
  DEFAULT_CONTEXT_HEALTH_CONFIG,
  DSH_0_4_COMPACTION_HEADROOM_TOKENS,
  DSH_0_4_COMPACTION_QUOTE_RATIO,
  DSH_0_4_COMPACTION_QUOTE_TOKENS,
  DSH_0_4_COMPACTION_THRESHOLD_RATIO,
  isV04CompactionConfig,
  normalizeAuditFilePath,
  resolveContextHealthConfig,
  sanitizeContextHealthRollup,
  truncateTargetSummary,
  type ActiveToolResultItem,
  type CompactionEventSample,
  type ContextHealthTurnSample,
  type ContextHealthUnitRates,
} from './context-health.ts'
import {
  allocateSurfaceNode,
  analyzeSystemNode,
  buildContextComposition,
  classifySurfaceNode,
  detectCompactionShift,
  detectInjectedSkillShift,
  detectInstructionsShift,
  detectSkillCatalogShift,
  detectSystemShift,
  detectToolsShift,
  estimateHeuristicTokens,
  extractInjectedDetailFacts,
  observeHeaderTools,
  observeSystemShift,
  parseHeaderToolDefs,
  scaleStaticShift,
  selectLastStaticShift,
  type AgentInstructionsObservation,
  type CompositionDynamicFacts,
  type CompositionHeuristicBuckets,
  type CompositionSystemFacts,
  type HeaderToolsObservation,
  type InjectedDetailFact,
  type RawToolDefItem,
  type SkillCatalogObservation,
  type SystemSectionFact,
  type SystemShiftObservation,
} from './context-composition.ts'
import { consoleLogger, type LoggerLike } from './log.ts'
import { canonicalName, costOf, readPricingContext, resolveRate, type PricingContext } from './pricing.ts'
import { patchRollupContextHealth } from './rollup.ts'
import type { SessionMetaStore } from './session-meta.ts'
import { effectiveModelOf, IMPORTED_CHAT_EXPORT_PROVIDER, type UsageRecord } from './usage-record.ts'
import {
  buildSessionToolAttribution,
  buildToolSourceMeta,
  localDayKeyOfMs,
  samePersistedToolAttribution,
  sanitizeToolCallId,
  type ExtractedToolAttributionFacts,
  type RawToolAttributionCallFact,
  type RawToolAttributionSpan,
  type RawToolAttributionStepFact,
} from './tool-attribution.ts'
import type {
  ContextCompositionSnapshot,
  ContextHealthConfig,
  ContextHealthRollupSummary,
  ContextStaticShift,
  CostState,
  DisplayCurrency,
  InjectedContextCategory,
  ModelSwitchSegment,
  SessionContextHealthSnapshot,
} from './wire.ts'
import { MAX_PERSISTED_MODEL_TRAIL_SEGMENTS } from './wire.ts'

/** Re-exported for callers that estimated surface tokens before the composition engine existed. */
export { estimateHeuristicTokens } from './context-composition.ts'

/** Maximum number of sessions held in the in-memory LRU snapshot cache. */
export const CONTEXT_HEALTH_LRU_CAPACITY = 50

const DEFAULT_FALLBACK_CONTEXT_WINDOW = 128_000
const DEFAULT_FALLBACK_OUTPUT_RESERVE = 8_192

const READ_ONLY_FILE_TOOLS = new Set([
  'read_file',
  'view_file',
  'file_read',
  'read',
  'read_text_file',
  'open_file',
  'cat',
  'view_file_outline',
  'view_code_item',
])

const FILE_PATH_ARG_KEYS = [
  'path',
  'file_path',
  'filePath',
  'AbsolutePath',
  'absolute_path',
  'target_file',
  'targetFile',
  'filename',
  'file',
] as const

const TARGET_SUMMARY_ARG_KEYS = [
  ...FILE_PATH_ARG_KEYS,
  'command',
  'cmd',
  'CommandLine',
  'pattern',
  'query',
  'Query',
  'url',
  'Url',
] as const

/** Minimal structural shape of a session event for pure log/surface analysis. */
export interface SessionEventLike {
  seq: number
  type: string
  time?: number
  data?: unknown
  surfaceOp?: 'append' | { startSeq: number; endSeq: number }
}

/** Optional host projection inputs discovered via feature detection. */
export interface HostProjectionData {
  source: 'official-projection' | 'heuristic-fallback'
  contextWindow?: number
  activeTokens?: number
  systemTokens?: number
  toolsTokens?: number
  messageTokens?: number
  outputReserveTokens?: number
  compactionThresholdRatio?: number
  compactionHeadroomTokens?: number
  compactionRetainRatio?: number
  compactionRetainTokens?: number
  /** False on DSH 0.4.0+ compaction-basic (trigger formula omits outputReserveTokens). */
  compactionDeductsOutputReserve?: boolean
  /** Resolved `retainTail` on DSH 0.4.0+ compaction-basic (false uses recent-dialogue quotes instead of verbatim tail). */
  compactionRetainTail?: boolean
  /** Quote-window fraction on DSH 0.4.0+ when `compactionRetainTail === false`. */
  compactionQuoteRatio?: number
  /** Quote-token absolute cap on DSH 0.4.0+ when `compactionRetainTail === false`. */
  compactionQuoteTokens?: number
  /** Per-seq node tokens from `tokenMeter.measure(session).nodes` when available. */
  nodeTokensBySeq?: ReadonlyMap<number, number>
}

interface ExtractedCompactionFact {
  attemptId: string
  summarySeq: number
  endSeq: number
  compactionTurn: number
  shadowedTokenCount: number
  beforePromptTokens: number
  afterPromptTokens: number
  subsequentTurns: number
  summaryOutputTokens?: number
  preReadFiles: string[]
  postReadFiles: string[]
}

/** Pure intermediate facts extracted from a session's event stream. */
export interface ExtractedSessionContextFacts {
  lastSeq: number
  activeToolItems: ActiveToolResultItem[]
  compactions: ExtractedCompactionFact[]
  /** Message ids of the first `assistant/message` following a committed compaction or tool-result prune. */
  postRewriteRequestIds: ReadonlySet<string>
  heuristicBuckets: ContextCompositionSnapshot['buckets']
  /** Second-level composition facts: integer metadata and sanitized tool names only. */
  compositionFacts: ExtractedCompositionFacts
  latestPromptTokens: number
  latestModel?: string
  latestProvider?: string
  latestMaxTokens?: number
  /** Last positive `contextWindow` reported on a durable `request/context` event. */
  latestContextWindow?: number
  /** Total main assistant requests observed in this session log. */
  mainTurnCount: number
  /** Sanitized tool invocation & residency span facts for post-fork own events. */
  toolAttribution: ExtractedToolAttributionFacts
  /** Main-step index of the latest committed `compaction/end`, or null when none. */
  lastCompactionMainTurn: number | null
  /** Main-step index of the latest `token-usage-context-advisory` injection, or null when none. */
  lastAdvisoryMainTurn: number | null
  /** Severity of the latest `token-usage-context-advisory` injection, or null when none. */
  lastAdvisoryLevel: 'warn' | 'critical' | null
  /** Count of `token-usage-context-advisory` injections since the latest committed compaction. */
  advisoriesSinceLastCompaction: number
}

/** Second-level composition facts of one session's live surface. */
export interface ExtractedCompositionFacts {
  heuristic: CompositionHeuristicBuckets
  dynamic: CompositionDynamicFacts
  system: CompositionSystemFacts
  /** Sanitized per-tool definition weights of the latest `request/header.tools`. */
  toolDefs: readonly RawToolDefItem[]
  /** Latest significant static base / large injection change; absent when none. */
  lastStaticShift?: ContextStaticShift
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function extractStringArg(args: unknown, keys: readonly string[]): string | undefined {
  let obj = asRecord(args)
  if (obj === undefined && typeof args === 'string' && args.trim().startsWith('{')) {
    try { obj = asRecord(JSON.parse(args)) } catch { obj = undefined }
  }
  if (obj === undefined) return undefined
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim() !== '') return val.trim()
  }
  return undefined
}

function extractToolCallMeta(
  toolName: string,
  args: unknown,
): { toolName: string; targetSummary: string; readFilePath?: string } {
  const lower = toolName.toLowerCase()
  const rawFilePath = READ_ONLY_FILE_TOOLS.has(lower) ? extractStringArg(args, FILE_PATH_ARG_KEYS) : undefined
  const readFilePath = rawFilePath !== undefined ? normalizeAuditFilePath(rawFilePath) : undefined
  const rawSummary = (readFilePath !== undefined && readFilePath !== '' ? readFilePath : undefined)
    ?? extractStringArg(args, TARGET_SUMMARY_ARG_KEYS)
    ?? toolName
  return {
    toolName,
    targetSummary: truncateTargetSummary(rawSummary, 180),
    ...(readFilePath !== undefined && readFilePath !== '' ? { readFilePath } : {}),
  }
}

function extractMessageUsagePrompt(data: Record<string, unknown>): number | undefined {
  const usage = asRecord(data.usage)
  if (usage === undefined) return undefined
  const input = typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens) ? usage.inputTokens : undefined
  if (input === undefined) return undefined
  const cacheRead = typeof usage.cacheReadTokens === 'number' && Number.isFinite(usage.cacheReadTokens) ? usage.cacheReadTokens : 0
  const cacheWrite = typeof usage.cacheWriteTokens === 'number' && Number.isFinite(usage.cacheWriteTokens) ? usage.cacheWriteTokens : 0
  return Math.max(0, input + cacheRead + cacheWrite)
}

/**
 * Whether an event represents a genuine human user turn rather than synthetic
 * `agent.inject()` context, goal continuation, or a compaction checkpoint.
 */
function isRealUserMessage(event: SessionEventLike): boolean {
  if (event.type !== 'user/message') return false
  if (event.surfaceOp !== 'append' && event.surfaceOp !== undefined) return false
  const data = asRecord(event.data)
  const source = asRecord(data?.source) ?? asRecord(asRecord(data?.message)?.source)
  if (source !== undefined && typeof source.kind === 'string' && source.kind !== '') {
    return source.kind === 'user'
  }
  return true
}

function extractToolResultIdentity(event: SessionEventLike): {
  toolCallId?: string
  toolName?: string
} {
  if (event.type !== 'tool/result') return {}
  const data = asRecord(event.data)
  const message = asRecord(data?.message)
  const source = asRecord(message?.source)
  const callId = typeof data?.callId === 'string'
    ? data.callId
    : typeof data?.toolCallId === 'string'
      ? data.toolCallId
      : typeof source?.callId === 'string'
        ? source.callId
        : typeof message?.toolCallId === 'string'
          ? message.toolCallId
          : undefined
  const toolName = typeof data?.name === 'string'
    ? data.name
    : typeof data?.toolName === 'string'
      ? data.toolName
      : typeof message?.toolName === 'string'
        ? message.toolName
        : undefined
  return {
    ...(callId !== undefined ? { toolCallId: callId } : {}),
    ...(toolName !== undefined ? { toolName } : {}),
  }
}

/**
 * Walk a chronological session event stream to extract active surface buckets,
 * post-compaction surviving tool results, and compaction before/after/page-fault facts.
 * Never retains raw tool output bodies.
 */
export function extractSessionContextFacts(
  sessionId: string,
  events: readonly SessionEventLike[],
  nodeTokensBySeq?: ReadonlyMap<number, number>,
  graceUserTurns = DEFAULT_CONTEXT_HEALTH_CONFIG.workingSetGraceTurns,
): ExtractedSessionContextFacts {
  interface PendingSurfaceNode {
    seq: number
    event: SessionEventLike
    enteredMainTurn: number
    enteredUserTurn: number
    fallbackToolCallId?: string
    fallbackToolName?: string
  }

  const surface: PendingSurfaceNode[] = []
  const callRegistry = new Map<string, { toolName: string; targetSummary: string; readFilePath?: string; callSeq?: number }>()
  const readFilesByTurn = new Map<number, string[]>()
  const userTurnStartRequest = new Map<number, number>()
  const postRewriteRequestIds = new Set<string>()

  let lastSeq = -1
  let mainTurnCount = 0
  let userTurnCount = 0
  let lastCompactionMainTurn: number | null = null
  let lastAdvisoryMainTurn: number | null = null
  let lastAdvisoryLevel: 'warn' | 'critical' | null = null
  let advisoriesSinceLastCompaction = 0
  let latestPromptTokens = 0
  let latestModel: string | undefined
  let latestProvider: string | undefined
  let latestMaxTokens: number | undefined
  let latestContextWindow: number | undefined
  let latestHeaderTools: unknown
  let hasHeaderTools = false
  let previousHeaderTools: HeaderToolsObservation | undefined
  let previousSystemShift: SystemShiftObservation | undefined
  let previousSkillCatalog: SkillCatalogObservation | undefined
  let previousInstructions: AgentInstructionsObservation | undefined
  const staticShiftCandidates: ContextStaticShift[] = []
  let latestCompactionEndSeq = -1
  let pendingPostRewrite = false

  let lastInheritedSeedIdx = -1
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev?.type === 'session/end-seed' && asRecord(ev.data)?.inherited === true) {
      lastInheritedSeedIdx = i
      break
    }
  }

  interface MutableSpan extends RawToolAttributionSpan {
    startStep: number
    endStep: number
    tokens: number
    nodeSeq?: number
    wasPruned?: boolean
  }
  interface MutableCallFact {
    toolName: string
    turnNumber: number
    seq: number
    time?: number
    callId?: string
    rawOutTokens: number
    spans: MutableSpan[]
    activeSpanIdx: number | null
  }
  const attrSteps: RawToolAttributionStepFact[] = []
  const attrCalls: MutableCallFact[] = []
  const activeCallBySurfaceSeq = new Map<number, number>()

  interface PendingCompaction {
    compactionId?: string
    summarySeq: number
    shadowedTokenCount: number
    beforePromptTokens: number
    compactionTurn: number
    summaryOutputTokens?: number
  }
  let pendingCompaction: PendingCompaction | undefined
  const compactions: ExtractedCompactionFact[] = []

  const recordReadFile = (turn: number, filePath: string | undefined): void => {
    if (filePath === undefined || filePath === '') return
    const list = readFilesByTurn.get(turn)
    if (list === undefined) readFilesByTurn.set(turn, [filePath])
    else list.push(filePath)
  }

  const registerToolCall = (callId: string | undefined, toolName: string, args: unknown, callSeq?: number): void => {
    const meta = extractToolCallMeta(toolName, args)
    if (callId !== undefined && callId !== '') {
      callRegistry.set(callId, {
        ...meta,
        ...(typeof callSeq === 'number' && Number.isFinite(callSeq) && callSeq >= 0 ? { callSeq } : {}),
      })
    }
    recordReadFile(mainTurnCount, meta.readFilePath)
  }

  for (let eventIdx = 0; eventIdx < events.length; eventIdx += 1) {
    const event = events[eventIdx]!
    const isOwnEvent = eventIdx > lastInheritedSeedIdx
    if (typeof event.seq === 'number' && event.seq > lastSeq) lastSeq = event.seq
    const data = asRecord(event.data)

    if (event.type === 'request/header') {
      const header = asRecord(data?.header)
      const config = asRecord(header?.config)
      if (typeof config?.model === 'string' && config.model !== '') latestModel = config.model
      if (typeof config?.provider === 'string' && config.provider !== '') latestProvider = config.provider
      if (typeof config?.maxTokens === 'number' && Number.isFinite(config.maxTokens) && config.maxTokens > 0) {
        latestMaxTokens = Math.round(config.maxTokens)
      }
      if (header?.tools !== undefined) {
        latestHeaderTools = header.tools
        hasHeaderTools = true
        const observation = observeHeaderTools(header.tools)
        const shift = detectToolsShift(previousHeaderTools, observation, event.seq)
        if (shift !== undefined) staticShiftCandidates.push(shift)
        previousHeaderTools = observation
      }
    } else if (event.type === 'request/context') {
      if (typeof data?.model === 'string' && data.model !== '') latestModel = data.model
      if (typeof data?.provider === 'string' && data.provider !== '') latestProvider = data.provider
      if (typeof data?.contextWindow === 'number' && Number.isFinite(data.contextWindow) && data.contextWindow > 0) {
        latestContextWindow = Math.round(data.contextWindow)
      }
    } else if (event.type === 'system/message') {
      const observation = observeSystemShift(data)
      const shift = detectSystemShift(previousSystemShift, observation, event.seq)
      if (shift !== undefined) staticShiftCandidates.push(shift)
      if (observation.tokens > 0) previousSystemShift = observation
    } else if (event.type === 'user/message') {
      const officialNodeTokens = nodeTokensBySeq?.get(event.seq)
      const shiftOpts = officialNodeTokens !== undefined ? { officialNodeTokens } : undefined
      const skillShift = detectInjectedSkillShift(event, event.seq, shiftOpts)
      if (skillShift !== undefined) staticShiftCandidates.push(skillShift)
      const catalogResult = detectSkillCatalogShift(previousSkillCatalog, event, event.seq, shiftOpts)
      previousSkillCatalog = catalogResult.next
      if (catalogResult.shift !== undefined) staticShiftCandidates.push(catalogResult.shift)
      const instructionsResult = detectInstructionsShift(previousInstructions, event, event.seq, shiftOpts)
      previousInstructions = instructionsResult.next
      if (instructionsResult.shift !== undefined) staticShiftCandidates.push(instructionsResult.shift)
      const source = asRecord(data?.source) ?? asRecord(asRecord(data?.message)?.source)
      if (source?.kind === 'token-usage-context-advisory') {
        const summary = typeof source.summary === 'string' ? source.summary.toLowerCase() : ''
        // Only track advisory reminders (skip failure-correction notices whose summary mentions failed/skipped).
        if (!summary.includes('failed') && !summary.includes('skipped')) {
          const level: 'warn' | 'critical' = summary.includes('critical') ? 'critical' : 'warn'
          lastAdvisoryMainTurn = mainTurnCount
          if (level === 'critical' && lastAdvisoryLevel !== 'critical') {
            advisoriesSinceLastCompaction = 1
          } else {
            advisoriesSinceLastCompaction += 1
          }
          lastAdvisoryLevel = level
        }
      }
    } else if (event.type === 'tool/call') {
      const toolName = typeof data?.name === 'string'
        ? data.name
        : typeof data?.toolName === 'string'
          ? data.toolName
          : 'tool'
      const callId = typeof data?.callId === 'string'
        ? data.callId
        : typeof data?.id === 'string'
          ? data.id
          : undefined
      registerToolCall(callId, toolName, data?.arguments ?? data?.input ?? data?.args, event.seq)
    } else if (event.type === 'assistant/message') {
      mainTurnCount += 1
      const message = asRecord(data?.message)
      if (pendingPostRewrite) {
        const messageId = typeof message?.id === 'string' && message.id !== '' ? message.id : undefined
        if (messageId !== undefined) postRewriteRequestIds.add(messageId)
        pendingPostRewrite = false
      }
      const source = asRecord(message?.source)
      if (typeof source?.model === 'string' && source.model !== '') latestModel = source.model
      if (typeof source?.provider === 'string' && source.provider !== '') latestProvider = source.provider
      const prompt = data !== undefined ? extractMessageUsagePrompt(data) : undefined
      if (prompt !== undefined && prompt > 0) {
        // Fill afterPromptTokens on the latest compaction if not yet anchored.
        const lastComp = compactions[compactions.length - 1]
        if (lastComp !== undefined && lastComp.subsequentTurns === 0 && lastComp.afterPromptTokens === 0) {
          lastComp.afterPromptTokens = prompt
        }
        latestPromptTokens = prompt
      }
      const lastComp = compactions[compactions.length - 1]
      if (lastComp !== undefined) lastComp.subsequentTurns += 1

      if (isOwnEvent) {
        const isImported = source?.provider === IMPORTED_CHAT_EXPORT_PROVIDER && prompt === undefined
        if (!isImported) {
          const stepModel = typeof source?.model === 'string' && source.model !== '' ? source.model : latestModel
          attrSteps.push({
            ...(typeof message?.id === 'string' && message.id !== '' ? { messageId: message.id } : {}),
            ...(stepModel !== undefined && stepModel !== '' ? { model: stepModel } : {}),
            ...(typeof event.time === 'number' && Number.isFinite(event.time) ? { time: event.time } : {}),
            ...(prompt !== undefined ? { promptTokens: prompt } : {}),
          })
        }
      }

      // Also scan embedded tool-call blocks inside assistant messages.
      const content = Array.isArray(message?.content) ? message.content : undefined
      if (content !== undefined) {
        for (const block of content) {
          const b = asRecord(block)
          if (b === undefined) continue
          if (b.type === 'tool-call' || b.type === 'tool_use') {
            const toolName = typeof b.name === 'string' ? b.name : 'tool'
            const callId = typeof b.id === 'string'
              ? b.id
              : typeof b.callId === 'string'
                ? b.callId
                : undefined
            registerToolCall(callId, toolName, b.arguments ?? b.input ?? b.args, event.seq)
          }
        }
      }
    } else if (event.type === 'compaction/summary') {
      const shadowedTokenCount = typeof data?.shadowedTokenCount === 'number' && Number.isFinite(data.shadowedTokenCount)
        ? Math.max(0, Math.round(data.shadowedTokenCount))
        : 0
      const usage = asRecord(data?.usage)
      const summaryOutputTokens = typeof usage?.outputTokens === 'number' && Number.isFinite(usage.outputTokens)
        ? Math.round(usage.outputTokens)
        : undefined
      pendingCompaction = {
        ...(typeof data?.compactionId === 'string' ? { compactionId: data.compactionId } : {}),
        summarySeq: event.seq,
        shadowedTokenCount,
        beforePromptTokens: latestPromptTokens > 0 ? latestPromptTokens : shadowedTokenCount,
        compactionTurn: mainTurnCount,
        ...(summaryOutputTokens !== undefined ? { summaryOutputTokens } : {}),
      }
    } else if (event.type === 'compaction/prune') {
      pendingPostRewrite = true
    } else if (event.type === 'compaction/end') {
      const failed = typeof data?.error === 'string' && data.error !== ''
      if (!failed) {
        latestCompactionEndSeq = event.seq
        lastCompactionMainTurn = mainTurnCount
        lastAdvisoryLevel = null
        advisoriesSinceLastCompaction = 0
        pendingPostRewrite = true
        if (pendingCompaction !== undefined) {
          const compactionShift = detectCompactionShift(event.seq, pendingCompaction.shadowedTokenCount)
          if (compactionShift !== undefined) staticShiftCandidates.push(compactionShift)
          compactions.push({
            attemptId: `compaction:${sessionId}:${String(pendingCompaction.summarySeq)}`,
            summarySeq: pendingCompaction.summarySeq,
            endSeq: event.seq,
            compactionTurn: pendingCompaction.compactionTurn,
            shadowedTokenCount: pendingCompaction.shadowedTokenCount,
            beforePromptTokens: pendingCompaction.beforePromptTokens,
            afterPromptTokens: 0,
            subsequentTurns: 0,
            ...(pendingCompaction.summaryOutputTokens !== undefined ? { summaryOutputTokens: pendingCompaction.summaryOutputTokens } : {}),
            preReadFiles: [],
            postReadFiles: [],
          })
        }
      }
      pendingCompaction = undefined
    }

    // Track surface mutations (append or replace).
    const op = event.surfaceOp
    const isImplicitSurface = op === undefined && (
      event.type === 'system/message'
      || event.type === 'user/message'
      || event.type === 'developer/message'
      || event.type === 'assistant/message'
      || event.type === 'tool/result'
    )
    if (isRealUserMessage(event)) {
      userTurnCount += 1
      userTurnStartRequest.set(userTurnCount, mainTurnCount)
    }
    const currentOwnStep = attrSteps.length
    if (op === 'append' || isImplicitSurface) {
      surface.push({
        seq: event.seq,
        event,
        enteredMainTurn: mainTurnCount,
        enteredUserTurn: userTurnCount,
      })
      if (isOwnEvent && event.type === 'tool/result') {
        const identity = extractToolResultIdentity(event)
        const rawCallId = identity.toolCallId
        const callMeta = rawCallId !== undefined ? callRegistry.get(rawCallId) : undefined
        const rawToolName = callMeta?.toolName ?? identity.toolName ?? 'tool'
        const toolName = buildToolSourceMeta(rawToolName).toolName
        const callId = sanitizeToolCallId(rawCallId)
        const anchorSeq = callMeta?.callSeq !== undefined && event.seq >= 0
          ? Math.min(callMeta.callSeq, event.seq)
          : (callMeta?.callSeq ?? event.seq)
        const rawOutTokens = classifySurfaceNode(event).tokens
        const turnNumber = userTurnCount > 0 ? userTurnCount : Math.max(1, mainTurnCount)
        const callIndex = attrCalls.length
        attrCalls.push({
          toolName,
          turnNumber,
          seq: anchorSeq,
          ...(typeof event.time === 'number' && Number.isFinite(event.time) ? { time: event.time } : {}),
          ...(callId !== undefined ? { callId } : {}),
          rawOutTokens,
          spans: [{
            startStep: currentOwnStep,
            endStep: currentOwnStep,
            tokens: rawOutTokens,
            nodeSeq: event.seq,
          }],
          activeSpanIdx: 0,
        })
        activeCallBySurfaceSeq.set(event.seq, callIndex)
      }
    } else if (op !== undefined && typeof op === 'object') {
      let startIdx = surface.findIndex(node => node.seq === op.startSeq)
      let endIdx = surface.findIndex(node => node.seq === op.endSeq)
      // Fallback range match when start/end seqs were partially shadowed or sliced.
      if (startIdx < 0 || endIdx < startIdx) {
        startIdx = surface.findIndex(node => node.seq >= op.startSeq && node.seq <= op.endSeq)
        endIdx = -1
        if (startIdx >= 0) {
          for (let idx = surface.length - 1; idx >= startIdx; idx -= 1) {
            if (surface[idx]!.seq <= op.endSeq) {
              endIdx = idx
              break
            }
          }
        }
      }
      const priorSingle = startIdx >= 0 && startIdx === endIdx ? surface[startIdx] : undefined
      // Single-node tool-result replacement (e.g. `compaction/prune`) shrinks content
      // in place without making an old tool result young again.
      const preserveToolAge = priorSingle !== undefined
        && event.type === 'tool/result'
        && priorSingle.event.type === 'tool/result'
      const priorIdentity = preserveToolAge ? extractToolResultIdentity(priorSingle.event) : undefined
      const fallbackToolCallId = priorSingle?.fallbackToolCallId ?? priorIdentity?.toolCallId
      const fallbackToolName = priorSingle?.fallbackToolName ?? priorIdentity?.toolName
      const replacement: PendingSurfaceNode = {
        seq: event.seq,
        event,
        enteredMainTurn: preserveToolAge ? priorSingle.enteredMainTurn : mainTurnCount,
        enteredUserTurn: preserveToolAge ? priorSingle.enteredUserTurn : userTurnCount,
        ...(fallbackToolCallId !== undefined ? { fallbackToolCallId } : {}),
        ...(fallbackToolName !== undefined ? { fallbackToolName } : {}),
      }
      if (startIdx >= 0 && endIdx >= startIdx) {
        if (preserveToolAge && priorSingle !== undefined) {
          const callIndex = activeCallBySurfaceSeq.get(priorSingle.seq)
          if (callIndex !== undefined) {
            const tracked = attrCalls[callIndex]!
            if (tracked.activeSpanIdx !== null) {
              tracked.spans[tracked.activeSpanIdx]!.endStep = currentOwnStep
            }
            activeCallBySurfaceSeq.delete(priorSingle.seq)
            const prunedTokens = classifySurfaceNode(event).tokens
            tracked.spans.push({
              startStep: currentOwnStep,
              endStep: currentOwnStep,
              tokens: prunedTokens,
              nodeSeq: event.seq,
              wasPruned: true,
            })
            tracked.activeSpanIdx = tracked.spans.length - 1
            activeCallBySurfaceSeq.set(event.seq, callIndex)
          }
        } else {
          for (let idx = startIdx; idx <= endIdx; idx += 1) {
            const removed = surface[idx]!
            const callIndex = activeCallBySurfaceSeq.get(removed.seq)
            if (callIndex !== undefined) {
              const tracked = attrCalls[callIndex]!
              if (tracked.activeSpanIdx !== null) {
                tracked.spans[tracked.activeSpanIdx]!.endStep = currentOwnStep
                tracked.activeSpanIdx = null
              }
              activeCallBySurfaceSeq.delete(removed.seq)
            }
          }
        }
        surface.splice(startIdx, endIdx - startIdx + 1, replacement)
      } else if (surface.length === 0) {
        surface.push(replacement)
      }
    }
  }

  for (const tracked of attrCalls) {
    if (tracked.activeSpanIdx !== null) {
      tracked.spans[tracked.activeSpanIdx]!.endStep = attrSteps.length
      tracked.activeSpanIdx = null
    }
  }

  const normalizedAttrCalls: RawToolAttributionCallFact[] = attrCalls.map((tracked) => ({
    toolName: tracked.toolName,
    turnNumber: tracked.turnNumber,
    seq: tracked.seq,
    ...(tracked.time !== undefined ? { time: tracked.time } : {}),
    ...(tracked.callId !== undefined ? { callId: tracked.callId } : {}),
    rawOutTokens: tracked.rawOutTokens,
    spans: tracked.spans,
  }))

  const toolsDefTokens = hasHeaderTools ? estimateHeuristicTokens(latestHeaderTools) : 0

  // Finalize compaction before/after fallback and pre/post read-file sets.
  for (const comp of compactions) {
    if (comp.afterPromptTokens === 0 && comp.beforePromptTokens > 0) {
      comp.afterPromptTokens = Math.max(0, comp.beforePromptTokens - comp.shadowedTokenCount)
    }
    const pre: string[] = []
    for (let t = Math.max(0, comp.compactionTurn - 9); t <= comp.compactionTurn; t += 1) {
      const files = readFilesByTurn.get(t)
      if (files !== undefined) pre.push(...files)
    }
    const post: string[] = []
    for (let t = comp.compactionTurn + 1; t <= comp.compactionTurn + 3; t += 1) {
      const files = readFilesByTurn.get(t)
      if (files !== undefined) post.push(...files)
    }
    comp.preReadFiles = pre
    comp.postReadFiles = post
  }

  // Aggregate surface buckets & post-compaction surviving tool results.
  let systemTokens = 0
  let conversationTokens = 0
  let reasoningTokens = 0
  let toolTokens = 0
  const activeToolItems: ActiveToolResultItem[] = []

  // Second-level composition facts: dynamic sub-buckets and system-prompt detail.
  let dynamicConversationTokens = 0
  let dynamicSummaryTokens = 0
  let dynamicSummaryCount = 0
  const injectedByCategory = new Map<InjectedContextCategory, { count: number; tokens: number; details: InjectedDetailFact[] }>()
  let systemRawTokens = 0
  let systemSkillCatalogTokens = 0
  let systemSectionCount: number | undefined
  const systemSections: SystemSectionFact[] = []

  for (const node of surface) {
    // Classify & estimate tokens only on nodes that survived compaction splicing.
    const classified = classifySurfaceNode(node.event)
    const officialNodeTokens = nodeTokensBySeq?.get(node.seq)
    const nodeTokens = officialNodeTokens ?? classified.tokens
    const allocated = allocateSurfaceNode(classified, officialNodeTokens)
    const nodeBuckets = allocated.buckets
    const nodeDynamic = allocated.dynamic

    systemTokens += nodeBuckets.system
    conversationTokens += nodeBuckets.conversation
    reasoningTokens += nodeBuckets.reasoning
    toolTokens += nodeBuckets.tool

    dynamicConversationTokens += nodeDynamic.conversation
    dynamicSummaryTokens += nodeDynamic.summary
    if (nodeDynamic.isSummary) dynamicSummaryCount += 1
    if (nodeDynamic.injectedCategory !== undefined) {
      const extracted = extractInjectedDetailFacts(node.event, nodeDynamic.injectedCategory, nodeDynamic.injected)
      const category = injectedByCategory.get(nodeDynamic.injectedCategory)
      if (category === undefined) {
        injectedByCategory.set(nodeDynamic.injectedCategory, {
          count: 1,
          tokens: nodeDynamic.injected,
          details: [...extracted.items],
        })
      } else {
        category.count += 1
        category.tokens += nodeDynamic.injected
        if (extracted.replace === true) category.details = [...extracted.items]
        else if (extracted.items.length > 0) category.details.push(...extracted.items)
      }
    }

    if (node.event.type === 'system/message') {
      const analysis = analyzeSystemNode(node.event.data)
      systemRawTokens += analysis.tokens
      systemSkillCatalogTokens += analysis.skillCatalogTokens
      if (analysis.sectionCount !== undefined) {
        systemSectionCount = (systemSectionCount ?? 0) + analysis.sectionCount
      }
      if (analysis.sections !== undefined && analysis.sections.length > 0) {
        systemSections.push(...analysis.sections)
      }
    }

    // ADR-0001 §3.2: only scan tool results surviving AFTER the latest compaction/end.
    if (node.event.type === 'tool/result' && node.seq > latestCompactionEndSeq) {
      const identity = extractToolResultIdentity(node.event)
      const toolCallId = identity.toolCallId ?? node.fallbackToolCallId
      const callMeta = toolCallId !== undefined ? callRegistry.get(toolCallId) : undefined
      const toolName = callMeta?.toolName ?? identity.toolName ?? node.fallbackToolName ?? 'tool'
      const targetSummary = callMeta?.targetSummary ?? truncateTargetSummary(toolName, 180)
      const stayedTurns = Math.max(0, mainTurnCount - node.enteredMainTurn)
      const anchorSeq = callMeta?.callSeq !== undefined ? Math.min(callMeta.callSeq, node.seq) : node.seq
      let stayedUserTurns: number | undefined
      let overAgeRequests: number | undefined
      if (userTurnCount > 0 && node.enteredUserTurn > 0) {
        stayedUserTurns = Math.max(0, userTurnCount - node.enteredUserTurn)
        if (stayedUserTurns > graceUserTurns) {
          const graceEndTurn = node.enteredUserTurn + graceUserTurns + 1
          const graceEndReq = userTurnStartRequest.get(graceEndTurn) ?? node.enteredMainTurn
          overAgeRequests = Math.max(0, mainTurnCount - graceEndReq)
        }
      }
      activeToolItems.push({
        ...(toolCallId !== undefined && toolCallId !== '' ? { callId: toolCallId } : {}),
        ...(anchorSeq >= 0 ? { seq: anchorSeq } : {}),
        toolName,
        targetSummary,
        estimatedTokens: nodeTokens,
        stayedTurns,
        ...(stayedUserTurns !== undefined ? { stayedUserTurns } : {}),
        ...(overAgeRequests !== undefined ? { overAgeRequests } : {}),
      })
    }
  }

  const lastStaticShift = selectLastStaticShift(staticShiftCandidates, latestCompactionEndSeq)
  const toolDefs = hasHeaderTools ? parseHeaderToolDefs(latestHeaderTools) : []

  return {
    lastSeq,
    activeToolItems,
    compactions,
    postRewriteRequestIds,
    heuristicBuckets: {
      systemAndToolsDefTokens: systemTokens + toolsDefTokens,
      conversationAndInjectedTokens: conversationTokens,
      activeReasoningTokens: reasoningTokens,
      toolCallsAndResultsTokens: toolTokens,
    },
    compositionFacts: {
      heuristic: {
        systemTokens,
        toolsDefTokens,
        conversationTokens,
        reasoningTokens,
        toolTokens,
      },
      dynamic: {
        conversationTokens: dynamicConversationTokens,
        summaryTokens: dynamicSummaryTokens,
        summaryCount: dynamicSummaryCount,
        injectedByCategory: [...injectedByCategory.entries()].map(([category, fact]) => ({
          category,
          count: fact.count,
          tokens: fact.tokens,
          ...(fact.details.length > 0 ? { details: fact.details } : {}),
        })),
      },
      system: {
        rawTokens: systemRawTokens,
        rawSkillCatalogTokens: systemSkillCatalogTokens,
        ...(systemSectionCount !== undefined ? { sectionCount: systemSectionCount } : {}),
        ...(systemSections.length > 0 ? { sections: systemSections } : {}),
      },
      toolDefs,
      ...(lastStaticShift !== undefined ? { lastStaticShift } : {}),
    },
    latestPromptTokens,
    ...(latestModel !== undefined ? { latestModel } : {}),
    ...(latestProvider !== undefined ? { latestProvider } : {}),
    ...(latestMaxTokens !== undefined ? { latestMaxTokens } : {}),
    ...(latestContextWindow !== undefined ? { latestContextWindow } : {}),
    mainTurnCount,
    toolAttribution: {
      mainSteps: attrSteps,
      calls: normalizedAttrCalls,
    },
    lastCompactionMainTurn,
    lastAdvisoryMainTurn,
    lastAdvisoryLevel,
    advisoriesSinceLastCompaction,
  }
}

function fingerprintConfig(cfg: ReturnType<typeof resolveContextHealthConfig>): string {
  return [
    cfg.workingSetGraceTurns,
    cfg.materialityMinSteadyTurns,
    cfg.materialityMaxEffectivePressure,
    cfg.materialityMinWasteAmount.cny,
    cfg.materialityMinWasteAmount.usd,
    cfg.intraTurnStepAgeTurns,
    cfg.intraTurnMinItemTokens,
    cfg.intraTurnWarnRatio,
    cfg.intraTurnCriticalRatio,
  ].join('|')
}

function extractModelTrailFromTurns(
  turns: readonly ContextHealthTurnSample[],
): { modelSwitchCount: number; modelTrail: ModelSwitchSegment[] } {
  const segments: ModelSwitchSegment[] = []
  let prevModel = ''
  let prevProvider = ''
  let modelSwitchCount = 0
  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i]!
    const model = turn.model
    const provider = turn.provider ?? ''
    if (i > 0 && (model !== prevModel || provider !== prevProvider)) {
      modelSwitchCount += 1
    }
    prevModel = model
    prevProvider = provider
    if (model === '') continue
    const last = segments[segments.length - 1]
    if (last !== undefined && last.model === model && (last.provider ?? '') === provider) {
      last.turns += 1
    } else {
      segments.push({
        model,
        ...(provider !== '' ? { provider } : {}),
        turns: 1,
      })
    }
  }
  const modelTrail = segments.length <= MAX_PERSISTED_MODEL_TRAIL_SEGMENTS
    ? segments
    : [segments[0]!, ...segments.slice(-(MAX_PERSISTED_MODEL_TRAIL_SEGMENTS - 1))]
  return { modelSwitchCount, modelTrail }
}

interface CompactionPolicyFieldsLike {
  thresholdRatio?: unknown
  headroomTokens?: unknown
  retainRatio?: unknown
  retainTokens?: unknown
  retainTail?: unknown
  quoteRatio?: unknown
  quoteTokens?: unknown
}

interface CompactionModelPolicyLike extends CompactionPolicyFieldsLike {
  provider?: unknown
  model?: unknown
}

interface CompactionConfigLike extends CompactionPolicyFieldsLike {
  minSummaryTokens?: unknown
  modelPolicies?: readonly CompactionModelPolicyLike[]
}

interface CompactionServiceLike {
  config?: CompactionConfigLike
}

interface AgentLike {
  id?: string
  ctx?: Context
}

interface AgentsRegistryLike {
  get?: (id: string) => AgentLike | undefined
  list?: () => readonly AgentLike[]
}

interface AgentPresetsRegistryLike {
  defaultId?: string
  config?: { default?: string; selectedDefault?: string | { get?: () => string | undefined } }
  presetForSession?: (session: Session) => string | null | undefined
  composedPreset?: (ctx: Context) => string | undefined
  serviceFor?: (agent: { ctx: Context }, name: string) => unknown
}

interface LoaderEntryLike {
  disabled?: boolean
  parent?: LoaderEntryLike
  options?: {
    id?: string
    name?: string
    config?: unknown
  }
}

interface LoaderLike {
  entries?: () => Iterable<LoaderEntryLike>
}

function asFiniteRatio(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1 ? value : undefined
}

function asFiniteNonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined
}

function asCompactionConfigLike(raw: unknown): CompactionConfigLike | undefined {
  return asRecord(raw) as CompactionConfigLike | undefined
}

/**
 * Resolve effective compaction policy fields for one `(provider, model)` route,
 * matching `@deepseek-ai/dsh-compaction-basic`'s `resolveTargetPolicy` precedence:
 * exact `modelPolicies` override wins over top-level defaults, and explicit
 * `retainTokens` / `retainRatio` overrides any inherited retention form.
 */
function resolveCompactionPolicyFields(
  cfg: CompactionConfigLike | undefined,
  route: { provider?: string; model?: string },
  hostIsV04 = false,
): {
  compactionThresholdRatio?: number
  compactionHeadroomTokens?: number
  compactionRetainRatio?: number
  compactionRetainTokens?: number
  compactionDeductsOutputReserve?: boolean
  compactionRetainTail?: boolean
  compactionQuoteRatio?: number
  compactionQuoteTokens?: number
} {
  if (cfg === undefined) return {}
  const isV04 = isV04CompactionConfig(cfg) || hostIsV04
  const policies = Array.isArray(cfg.modelPolicies) ? cfg.modelPolicies : undefined
  const override = route.provider !== undefined && route.provider !== ''
    && route.model !== undefined && route.model !== ''
    ? policies?.find(p => p.provider === route.provider && p.model === route.model)
    : undefined

  const compactionThresholdRatio = asFiniteRatio(override?.thresholdRatio)
    ?? asFiniteRatio(cfg.thresholdRatio)
    ?? (isV04 ? DSH_0_4_COMPACTION_THRESHOLD_RATIO : undefined)
  const compactionHeadroomTokens = asFiniteNonNegativeInt(override?.headroomTokens)
    ?? asFiniteNonNegativeInt(cfg.headroomTokens)
    ?? (isV04 ? DSH_0_4_COMPACTION_HEADROOM_TOKENS : undefined)

  const compactionRetainTail = isV04
    ? (typeof override?.retainTail === 'boolean'
        ? override.retainTail
        : typeof cfg.retainTail === 'boolean'
          ? cfg.retainTail
          : false)
    : undefined

  let compactionRetainRatio: number | undefined
  let compactionRetainTokens: number | undefined
  if (compactionRetainTail !== false) {
    const overrideRetainTokens = asFiniteNonNegativeInt(override?.retainTokens)
    const overrideRetainRatio = asFiniteRatio(override?.retainRatio)
    const baseRetainTokens = asFiniteNonNegativeInt(cfg.retainTokens)
    const baseRetainRatio = asFiniteRatio(cfg.retainRatio)

    if (overrideRetainTokens !== undefined) compactionRetainTokens = overrideRetainTokens
    else if (overrideRetainRatio !== undefined) compactionRetainRatio = overrideRetainRatio
    else if (baseRetainTokens !== undefined) compactionRetainTokens = baseRetainTokens
    else if (baseRetainRatio !== undefined) compactionRetainRatio = baseRetainRatio
  }

  const compactionQuoteRatio = isV04 && compactionRetainTail === false
    ? (asFiniteRatio(override?.quoteRatio) ?? asFiniteRatio(cfg.quoteRatio) ?? DSH_0_4_COMPACTION_QUOTE_RATIO)
    : undefined
  const compactionQuoteTokens = isV04 && compactionRetainTail === false
    ? (asFiniteNonNegativeInt(override?.quoteTokens) ?? asFiniteNonNegativeInt(cfg.quoteTokens) ?? DSH_0_4_COMPACTION_QUOTE_TOKENS)
    : undefined

  return {
    ...(compactionThresholdRatio !== undefined ? { compactionThresholdRatio } : {}),
    ...(compactionHeadroomTokens !== undefined ? { compactionHeadroomTokens } : {}),
    ...(compactionRetainRatio !== undefined ? { compactionRetainRatio } : {}),
    ...(compactionRetainTokens !== undefined ? { compactionRetainTokens } : {}),
    ...(isV04 ? { compactionDeductsOutputReserve: false } : {}),
    ...(compactionRetainTail !== undefined ? { compactionRetainTail } : {}),
    ...(compactionQuoteRatio !== undefined ? { compactionQuoteRatio } : {}),
    ...(compactionQuoteTokens !== undefined ? { compactionQuoteTokens } : {}),
  }
}

/** Walk a declared Cordis plugin row tree (supporting `cordis:group`) for the last enabled `compaction-basic` config. */
function extractCompactionConfigFromPluginRows(rows: unknown): CompactionConfigLike | undefined {
  if (!Array.isArray(rows)) return undefined
  let found: CompactionConfigLike | undefined
  for (const rawRow of rows) {
    const row = asRecord(rawRow)
    if (row === undefined) continue
    if (row.disabled === true) continue
    const isGroup = row.group === true || row.name === 'cordis:group'
    if (isGroup) {
      const nested = extractCompactionConfigFromPluginRows(row.config)
      if (nested !== undefined) found = nested
      continue
    }
    if (row.name === '@deepseek-ai/dsh-compaction-basic' || row.id === 'compaction-basic') {
      found = asCompactionConfigLike(row.config) ?? {}
    }
  }
  return found
}

function isLoaderEntryEnabled(entry: LoaderEntryLike): boolean {
  let cursor: LoaderEntryLike | undefined = entry
  while (cursor !== undefined) {
    if (cursor.disabled === true) return false
    cursor = cursor.parent
  }
  return true
}

function readPresetCompactionConfigFromLoader(ctx: Context, presetId: string): CompactionConfigLike | undefined {
  try {
    const loader = ctx.get?.('loader' as never) as LoaderLike | undefined
    if (typeof loader?.entries !== 'function') return undefined
    let matched: CompactionConfigLike | undefined
    for (const entry of loader.entries()) {
      if (!isLoaderEntryEnabled(entry)) continue
      if (entry.options?.name !== '@deepseek-ai/dsh-agent-preset') continue
      const cfg = asRecord(entry.options.config)
      if (cfg === undefined || cfg.id !== presetId) continue
      const found = extractCompactionConfigFromPluginRows(cfg.plugins)
      if (found !== undefined) matched = found
    }
    return matched
  } catch {
    return undefined
  }
}

function readStandaloneCompactionConfigFromLoader(ctx: Context): CompactionConfigLike | undefined {
  try {
    const loader = ctx.get?.('loader' as never) as LoaderLike | undefined
    if (typeof loader?.entries !== 'function') return undefined
    let matched: CompactionConfigLike | undefined
    for (const entry of loader.entries()) {
      if (!isLoaderEntryEnabled(entry)) continue
      if (entry.options?.name === '@deepseek-ai/dsh-compaction-basic' || entry.options?.id === 'compaction-basic') {
        matched = asCompactionConfigLike(entry.options?.config) ?? {}
      }
    }
    return matched
  } catch {
    return undefined
  }
}

function extractLatestRouteAndPresetFromEvents(events: readonly SessionEventLike[] | undefined): {
  provider?: string
  model?: string
  agentPreset?: string
} {
  if (events === undefined || events.length === 0) return {}
  let provider: string | undefined
  let model: string | undefined
  let agentPreset: string | undefined
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev === undefined) continue
    const data = asRecord(ev.data)
    if (data === undefined) continue
    if (agentPreset === undefined && ev.type === 'agent-preset/selected') {
      if (typeof data.agentPreset === 'string' && data.agentPreset !== '') {
        agentPreset = data.agentPreset
      }
    } else if (ev.type === 'request/header') {
      const cfg = asRecord(asRecord(data.header)?.config)
      if (model === undefined && typeof cfg?.model === 'string' && cfg.model !== '') model = cfg.model
      if (provider === undefined && typeof cfg?.provider === 'string' && cfg.provider !== '') provider = cfg.provider
    } else if (ev.type === 'request/context') {
      if (model === undefined && typeof data.model === 'string' && data.model !== '') model = data.model
      if (provider === undefined && typeof data.provider === 'string' && data.provider !== '') provider = data.provider
    } else if (ev.type === 'assistant/message') {
      const source = asRecord(asRecord(data.message)?.source)
      if (model === undefined && typeof source?.model === 'string' && source.model !== '') model = source.model
      if (provider === undefined && typeof source?.provider === 'string' && source.provider !== '') provider = source.provider
    }
    if (provider !== undefined && model !== undefined && agentPreset !== undefined) break
  }
  return {
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(agentPreset !== undefined ? { agentPreset } : {}),
  }
}

function resolveEffectiveRoute(
  liveSession: Session | undefined,
  eventRoute: { provider?: string; model?: string },
  sessionRecords: readonly UsageRecord[],
): { provider?: string; model?: string } {
  let liveProvider: string | undefined
  let liveModel: string | undefined
  try {
    const cfg = (liveSession as { requestHeader?: () => { config?: { provider?: unknown; model?: unknown } } | undefined } | undefined)
      ?.requestHeader?.()?.config
    if (typeof cfg?.provider === 'string' && cfg.provider !== '') liveProvider = cfg.provider
    if (typeof cfg?.model === 'string' && cfg.model !== '') liveModel = cfg.model
  } catch {
    // Ignore optional requestHeader failure.
  }
  if (liveProvider !== undefined && liveModel !== undefined) {
    return { provider: liveProvider, model: liveModel }
  }
  if (eventRoute.provider !== undefined && eventRoute.model !== undefined) {
    return { provider: eventRoute.provider, model: eventRoute.model }
  }
  const ordered = [...sessionRecords].sort((a, b) => a.time - b.time)
  const lastMain = [...ordered].reverse().find(r => r.kind === undefined || r.kind === 'request')
  const recordProvider = typeof lastMain?.provider === 'string' && lastMain.provider !== '' ? lastMain.provider : undefined
  const recordModel = lastMain !== undefined ? effectiveModelOf(lastMain) : ''
  const resolvedModel = liveModel ?? eventRoute.model ?? (recordModel !== '' ? recordModel : undefined)
  const resolvedProvider = liveProvider ?? eventRoute.provider ?? recordProvider
  return {
    ...(resolvedProvider !== undefined ? { provider: resolvedProvider } : {}),
    ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
  }
}

function defaultAgentPresetId(presets: AgentPresetsRegistryLike | undefined): string | undefined {
  if (presets === undefined) return undefined
  if (typeof presets.defaultId === 'string' && presets.defaultId !== '') return presets.defaultId
  const selected = presets.config?.selectedDefault
  if (typeof selected === 'string' && selected !== '') return selected
  if (typeof selected === 'object' && selected !== null && typeof selected.get === 'function') {
    const val = selected.get()
    if (typeof val === 'string' && val !== '') return val
  }
  const fallback = presets.config?.default
  return typeof fallback === 'string' && fallback !== '' ? fallback : undefined
}

function resolveSessionPresetId(
  ctx: Context,
  input: {
    liveSession?: Session
    events?: readonly SessionEventLike[]
    headerAgentPreset?: string
    eventAgentPreset?: string
    hasHostCompaction: boolean
  },
): string | undefined {
  const presets = ctx.get?.('agentPresets' as never) as AgentPresetsRegistryLike | undefined
  if (input.liveSession !== undefined && typeof presets?.presetForSession === 'function') {
    try {
      const fromProj = presets.presetForSession(input.liveSession)
      if (typeof fromProj === 'string' && fromProj !== '') return fromProj
    } catch {
      // Fall through to event/header sources.
    }
  }
  const fromEvents = input.eventAgentPreset ?? extractLatestRouteAndPresetFromEvents(input.events).agentPreset
  if (typeof fromEvents === 'string' && fromEvents !== '') return fromEvents
  const liveHeaderPreset = (input.liveSession as { header?: { agentPreset?: unknown } } | undefined)?.header?.agentPreset
  if (typeof liveHeaderPreset === 'string' && liveHeaderPreset !== '') return liveHeaderPreset
  if (typeof input.headerAgentPreset === 'string' && input.headerAgentPreset !== '') return input.headerAgentPreset
  // Only fall back to the registry default when the Host has no global compaction
  // service (preset-isolated deployment such as Web/Desktop).
  if (!input.hasHostCompaction) return defaultAgentPresetId(presets)
  return undefined
}

/**
 * Resolve the effective `compaction` configuration for one session in strict
 * precedence order:
 * 1. Live Agent's preset-isolated `compaction` (`agentPresets.serviceFor(agent, 'compaction')`)
 * 2. Live Agent's own scoped `compaction` (`agent.ctx.get('compaction')`)
 * 3. Any live peer Agent running the session's `presetId` (`serviceFor(peer, 'compaction')`)
 * 4. Merged `ctx.loader` entry for the session's `presetId` (`@deepseek-ai/dsh-agent-preset`)
 * 5. Host global `ctx.get('compaction')`
 * 6. Merged `ctx.loader` standalone `compaction-basic` entry (when Host lookup is unavailable)
 */
/**
 * Detect whether the running host ships DSH 0.4.0+ compaction by inspecting
 * materialized live compaction service configs. Unmaterialized raw Loader
 * entries (used for cold sessions of inactive presets) often omit default
 * v0.4 keys such as `retainTail` / `minSummaryTokens`; checking live host/peer
 * compaction instances prevents misclassifying those cold sessions as v0.2/0.3.
 */
function isHostV04Compaction(ctx: Context): boolean {
  try {
    const hostCompaction = ctx.get?.('compaction' as never) as CompactionServiceLike | undefined
    if (isV04CompactionConfig(hostCompaction?.config)) return true
  } catch {
    // Ignore optional service lookup failure.
  }
  try {
    const presets = ctx.get?.('agentPresets' as never) as AgentPresetsRegistryLike | undefined
    const agents = ctx.get?.('agents' as never) as AgentsRegistryLike | undefined
    const peers = typeof agents?.list === 'function' ? agents.list() : []
    for (const peer of peers) {
      if (peer.ctx === undefined) continue
      const fromPreset = presets?.serviceFor?.({ ctx: peer.ctx }, 'compaction') as CompactionServiceLike | undefined
      if (isV04CompactionConfig(fromPreset?.config)) return true
      const fromPeer = peer.ctx.get?.('compaction' as never) as CompactionServiceLike | undefined
      if (isV04CompactionConfig(fromPeer?.config)) return true
    }
  } catch {
    // Ignore optional registry lookup failure.
  }
  return false
}

function resolveEffectiveCompactionConfig(
  ctx: Context,
  input: {
    sessionId: string
    liveSession?: Session
    events?: readonly SessionEventLike[]
    headerAgentPreset?: string
    eventAgentPreset?: string
  },
): CompactionConfigLike | undefined {
  let presets: AgentPresetsRegistryLike | undefined
  try { presets = ctx.get?.('agentPresets' as never) as AgentPresetsRegistryLike | undefined } catch { presets = undefined }
  let agents: AgentsRegistryLike | undefined
  try { agents = ctx.get?.('agents' as never) as AgentsRegistryLike | undefined } catch { agents = undefined }
  let hostCompaction: CompactionServiceLike | undefined
  try { hostCompaction = ctx.get?.('compaction' as never) as CompactionServiceLike | undefined } catch { hostCompaction = undefined }

  // 1 & 2. Live Agent scoped compaction (preset-isolated first, then direct ctx).
  try {
    const liveAgent = agents?.get?.(input.sessionId)
    if (liveAgent !== undefined) {
      const fromPreset = presets?.serviceFor?.(liveAgent as { ctx: Context }, 'compaction') as CompactionServiceLike | undefined
      if (fromPreset?.config !== undefined) return fromPreset.config
      const fromAgentCtx = liveAgent.ctx?.get?.('compaction' as never) as CompactionServiceLike | undefined
      if (fromAgentCtx?.config !== undefined) return fromAgentCtx.config
    }
  } catch {
    // Fall through to cold preset / Host lookup.
  }

  // 3 & 4. Cold/historical session resolved via its Agent preset id.
  const presetId = resolveSessionPresetId(ctx, {
    ...(input.liveSession !== undefined ? { liveSession: input.liveSession } : {}),
    ...(input.events !== undefined ? { events: input.events } : {}),
    ...(input.headerAgentPreset !== undefined ? { headerAgentPreset: input.headerAgentPreset } : {}),
    ...(input.eventAgentPreset !== undefined ? { eventAgentPreset: input.eventAgentPreset } : {}),
    hasHostCompaction: hostCompaction !== undefined,
  })
  if (presetId !== undefined) {
    try {
      const peerAgents = typeof agents?.list === 'function' ? agents.list() : []
      for (const peer of peerAgents) {
        if (peer.ctx === undefined) continue
        if (presets?.composedPreset?.(peer.ctx) !== presetId) continue
        const peerCompaction = presets?.serviceFor?.({ ctx: peer.ctx }, 'compaction') as CompactionServiceLike | undefined
        if (peerCompaction?.config !== undefined) return peerCompaction.config
      }
    } catch {
      // Fall through to loader entry lookup.
    }
    const fromLoaderPreset = readPresetCompactionConfigFromLoader(ctx, presetId)
    if (fromLoaderPreset !== undefined) return fromLoaderPreset
  }

  // 5 & 6. Host global compaction service, or standalone Loader entry fallback.
  if (hostCompaction?.config !== undefined) return hostCompaction.config
  return readStandaloneCompactionConfigFromLoader(ctx)
}

function fingerprintHostPolicy(hostProj: HostProjectionData): string {
  return [
    hostProj.contextWindow ?? '',
    hostProj.outputReserveTokens ?? '',
    hostProj.compactionThresholdRatio ?? '',
    hostProj.compactionHeadroomTokens ?? '',
    hostProj.compactionRetainRatio ?? '',
    hostProj.compactionRetainTokens ?? '',
    hostProj.compactionDeductsOutputReserve ?? '',
    hostProj.compactionRetainTail ?? '',
    hostProj.compactionQuoteRatio ?? '',
    hostProj.compactionQuoteTokens ?? '',
  ].join('|')
}

function readLiveRequestHeaderConfig(liveSession: Session | undefined): {
  provider?: string
  model?: string
  maxTokens?: number
} {
  try {
    const cfg = (liveSession as {
      requestHeader?: () => { config?: { provider?: unknown; model?: unknown; maxTokens?: unknown } } | undefined
    } | undefined)?.requestHeader?.()?.config
    const provider = typeof cfg?.provider === 'string' && cfg.provider !== '' ? cfg.provider : undefined
    const model = typeof cfg?.model === 'string' && cfg.model !== '' ? cfg.model : undefined
    const maxTokens = typeof cfg?.maxTokens === 'number' && cfg.maxTokens > 0 ? Math.round(cfg.maxTokens) : undefined
    return {
      ...(provider !== undefined ? { provider } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
    }
  } catch {
    return {}
  }
}

function fingerprintQuickPolicy(
  route: { provider?: string; model?: string },
  outputReserveTokens: number | undefined,
  policy: Pick<
    HostProjectionData,
    | 'compactionThresholdRatio'
    | 'compactionHeadroomTokens'
    | 'compactionRetainRatio'
    | 'compactionRetainTokens'
    | 'compactionDeductsOutputReserve'
    | 'compactionRetainTail'
    | 'compactionQuoteRatio'
    | 'compactionQuoteTokens'
  >,
): string {
  return [
    route.provider ?? '',
    route.model ?? '',
    outputReserveTokens ?? '',
    policy.compactionThresholdRatio ?? '',
    policy.compactionHeadroomTokens ?? '',
    policy.compactionRetainRatio ?? '',
    policy.compactionRetainTokens ?? '',
    policy.compactionDeductsOutputReserve ?? '',
    policy.compactionRetainTail ?? '',
    policy.compactionQuoteRatio ?? '',
    policy.compactionQuoteTokens ?? '',
  ].join('|')
}

interface CacheEntry {
  lastSeq: number
  pricingFingerprint: string
  configFingerprint: string
  policyFingerprint: string
  quickPolicyFingerprint: string
  cacheExpiryFingerprint: string
  route: { provider?: string; model?: string }
  currency: DisplayCurrency
  costState: CostState
  recordCount: number
  isStreamingStale: boolean
  lastMainTurnEndedAt?: number
  /** Whether idle duration had already reached the fitted route `missFromMs` when this snapshot was computed. */
  crossedIdleExpiry: boolean
  snapshot: SessionContextHealthSnapshot
  activeToolItems: readonly ActiveToolResultItem[]
  mainTurnCount: number
  lastCompactionMainTurn: number | null
  lastAdvisoryMainTurn: number | null
  lastAdvisoryLevel: 'warn' | 'critical' | null
  advisoriesSinceLastCompaction: number
  compactionRetainRatio: number
  compactionRetainTokens?: number
  modelSwitchCount?: number
  modelTrail?: ModelSwitchSegment[]
}

/** Policy-ready live evaluation context for active compaction gating. */
export interface LiveContextHealthPolicyContext {
  snapshot: SessionContextHealthSnapshot
  activeToolItems: readonly ActiveToolResultItem[]
  mainTurnCount: number
  lastCompactionMainTurn: number | null
  lastAdvisoryMainTurn: number | null
  lastAdvisoryLevel: 'warn' | 'critical' | null
  advisoriesSinceLastCompaction: number
  compactionRetainRatio: number
  compactionRetainTokens?: number
}

/** Options wiring {@link ContextHealthService} into the host runtime. */
export interface ContextHealthServiceOptions {
  ctx: Context
  currentDir: () => string
  currentMeta: () => SessionMetaStore | undefined
  currency: () => DisplayCurrency
  config: () => Partial<ContextHealthConfig> | undefined
  isSessionStreaming: (sessionId: string) => boolean
  /** Optional persistence sink (delegated to `tokenUsageCore` by the sub-component). */
  persistRollup?: (sessionId: string, summary: ContextHealthRollupSummary) => Promise<void>
  /** Optional host pricing-context reader carrying active peak rules and runtime provider aliases. */
  getPricingContext?: () => Promise<PricingContext>
  /** Optional custom resolver for per-route fitted cache idle expiry thresholds (`(provider, model) -> missFromMs`). */
  getCacheExpiryResolver?: (nowMs: number) => Promise<((provider: string | undefined, model: string) => number | undefined) | undefined>
  logger?: LoggerLike
}

/**
 * Host service owning LRU caching, feature-detected projection reads, and
 * 6-scalar rollup persistence for single-session context health.
 */
export class ContextHealthService {
  private readonly cache = new Map<string, CacheEntry>()
  private readonly logger: LoggerLike
  private cachedThresholds: {
    readonly dir: string
    readonly samples: readonly CacheTransitionSample[]
    readonly map: ReadonlyMap<string, number>
    readonly fingerprint: string
  } | undefined

  constructor(private readonly options: ContextHealthServiceOptions) {
    this.logger = options.logger ?? consoleLogger
  }

  /** Drop cached snapshots (e.g. after data-directory relocation). */
  clear(): void {
    this.cache.clear()
    this.cachedThresholds = undefined
  }

  private async resolveCacheExpiry(
    nowMs: number,
    canonical?: ReadonlyMap<string, string>,
  ): Promise<{
    resolver?: (provider: string | undefined, model: string) => number | undefined
    fingerprint: string
  }> {
    if (this.options.getCacheExpiryResolver !== undefined) {
      try {
        const resolver = await this.options.getCacheExpiryResolver(nowMs)
        return {
          ...(resolver !== undefined ? { resolver } : {}),
          fingerprint: resolver !== undefined ? 'custom:active' : 'custom:none',
        }
      } catch (error: unknown) {
        this.logger.warn('[token-usage] custom cache expiry resolver failed:', error)
        return { fingerprint: 'custom:error' }
      }
    }
    const canonicalizer = canonical !== undefined && canonical.size > 0
      ? (raw: string) => canonicalName(raw, canonical)
      : undefined
    try {
      const dir = this.options.currentDir()
      const samples = await readRecentCacheSamples(dir, { nowMs, logger: this.logger })
      if (samples.length === 0) {
        return { fingerprint: 'fitted:empty' }
      }
      if (this.cachedThresholds !== undefined
        && this.cachedThresholds.dir === dir
        && this.cachedThresholds.samples === samples) {
        const map = this.cachedThresholds.map
        return {
          resolver: (provider, model) => lookupRouteCacheExpiryMs(map, provider, model, canonicalizer),
          fingerprint: this.cachedThresholds.fingerprint,
        }
      }
      const map = buildCacheExpiryThresholdMap(samples, { nowMs })
      const fingerprint = map.size === 0
        ? 'fitted:none'
        : `fitted:${[...map.entries()].map(([k, v]) => `${k}=${String(v)}`).join(',')}`
      this.cachedThresholds = { dir, samples, map, fingerprint }
      return {
        resolver: (provider, model) => lookupRouteCacheExpiryMs(map, provider, model, canonicalizer),
        fingerprint,
      }
    } catch (error: unknown) {
      this.logger.warn('[token-usage] cache survival expiry lookup failed:', error)
      return { fingerprint: 'fitted:error' }
    }
  }

  /**
   * Called on settled `assistant/message` or `compaction/end` events (never on
   * streaming deltas). Computes the snapshot, refreshes the LRU, and persists
   * the 6 scalar rollup fields without blocking the event loop.
   */
  async onSessionSettled(
    session: Session,
    records: readonly UsageRecord[],
  ): Promise<SessionContextHealthSnapshot | undefined> {
    if ((session as { header?: { origin?: string } }).header?.origin === 'subagent') return undefined
    try {
      const dir = this.options.currentDir()
      const pricing = this.options.getPricingContext !== undefined
        ? await this.options.getPricingContext()
        : await readPricingContext(dir, this.logger)
      const currency = this.options.currency()
      const costState: CostState = pricing.available ? 'ready' : 'pricing-unavailable'
      const snapshot = await this.computeForSession({
        sessionId: session.id,
        liveSession: session,
        records,
        pricing,
        currency,
        costState,
        bypassStreamingLru: true,
      })
      if (snapshot === undefined) return undefined
      await this.persistRollupScalars(dir, session.id, snapshot)
      return snapshot
    } catch (error: unknown) {
      this.logger.warn('[token-usage] context health settlement update failed:', error)
      return undefined
    }
  }

  /**
   * Read (or lazily compute and cache) one session's context health snapshot
   * for `fields=session` stats responses. Also backfills lightweight summary
   * scalars into `sessions.json` when this root session has not yet persisted
   * a Step 2A summary, without blocking the HTTP response.
   */
  async getSnapshot(input: {
    sessionId: string
    records: readonly UsageRecord[]
    pricing: PricingContext
    currency: DisplayCurrency
    costState: CostState
  }): Promise<SessionContextHealthSnapshot | undefined> {
    const liveSession = this.findLiveSession(input.sessionId)
    const entry = await this.computeEntryForSession({ ...input, liveSession })
    if (entry !== undefined) {
      void this.persistIfMissingOrStale(input.sessionId, entry.snapshot)
    }
    return entry?.snapshot
  }

  /**
   * Read or compute the policy-ready live context for one root main session
   * (used in `agent/pre-step` after O(1) short-circuit checks pass).
   */
  async getLivePolicyContext(input: {
    session: Session
    records: readonly UsageRecord[]
    pricing: PricingContext
    currency: DisplayCurrency
    costState: CostState
  }): Promise<LiveContextHealthPolicyContext | undefined> {
    const entry = await this.computeEntryForSession({
      sessionId: input.session.id,
      liveSession: input.session,
      records: input.records,
      pricing: input.pricing,
      currency: input.currency,
      costState: input.costState,
      bypassStreamingLru: true,
    })
    if (entry === undefined) return undefined
    return {
      snapshot: entry.snapshot,
      activeToolItems: entry.activeToolItems,
      mainTurnCount: entry.mainTurnCount,
      lastCompactionMainTurn: entry.lastCompactionMainTurn,
      lastAdvisoryMainTurn: entry.lastAdvisoryMainTurn,
      lastAdvisoryLevel: entry.lastAdvisoryLevel,
      advisoriesSinceLastCompaction: entry.advisoriesSinceLastCompaction,
      compactionRetainRatio: entry.compactionRetainRatio,
      ...(entry.compactionRetainTokens !== undefined ? { compactionRetainTokens: entry.compactionRetainTokens } : {}),
    }
  }

  /**
   * Pure in-memory evaluation used by the history sync single-pass walk.
   * Reuses the exact Step 1 algorithm without touching disk, live sessions,
   * or the 50-slot real-time LRU cache.
   */
  evaluateHistoricalSession(input: {
    sessionId: string
    events: readonly SessionEventLike[]
    records: readonly UsageRecord[]
    pricing: PricingContext
    currency: DisplayCurrency
    costState: CostState
    agentPreset?: string
  }): ContextHealthRollupSummary | null {
    const sessionRecords = input.records.filter(r => r.sessionId === input.sessionId)
    if (sessionRecords.length === 0 && input.events.length === 0) return null
    const resolvedCfg = resolveContextHealthConfig(this.options.config())
    const eventMeta = extractLatestRouteAndPresetFromEvents(input.events)
    const route = resolveEffectiveRoute(undefined, eventMeta, sessionRecords)
    // Read scoped/preset/host compaction policy without touching any live session or disk state.
    const hostProj = this.readCompactionPolicyOnly({
      sessionId: input.sessionId,
      route,
      events: input.events,
      ...(input.agentPreset !== undefined ? { headerAgentPreset: input.agentPreset } : {}),
      ...(eventMeta.agentPreset !== undefined ? { eventAgentPreset: eventMeta.agentPreset } : {}),
    })
    const { snapshot, modelSwitchCount, modelTrail } = this.computeSnapshotFromEvents({
      sessionId: input.sessionId,
      events: input.events,
      sessionRecords,
      hostProj,
      isStreamingStale: false,
      pricing: input.pricing,
      currency: input.currency,
      costState: input.costState,
      resolvedCfg,
    })
    return sanitizeContextHealthRollup(snapshot, 0, { modelSwitchCount, modelTrail })
  }

  private findLiveSession(sessionId: string): Session | undefined {
    try {
      const sessions = (this.options.ctx.get?.('sessions' as never) as Context['sessions'] | undefined)
        ?? this.options.ctx.sessions
      if (typeof sessions?.list === 'function') {
        return sessions.list().find(item => item.id === sessionId)
      }
    } catch {
      // Inactive context: degrade to persisted session log reads.
    }
    return undefined
  }

  /** Read compaction policy across live Agent scope, Preset scope/Loader, and Host without requiring a live Session. */
  private readCompactionPolicyOnly(input: {
    sessionId: string
    route: { provider?: string; model?: string }
    liveSession?: Session
    events?: readonly SessionEventLike[]
    headerAgentPreset?: string
    eventAgentPreset?: string
  }): HostProjectionData {
    const compactionCfg = resolveEffectiveCompactionConfig(this.options.ctx, {
      sessionId: input.sessionId,
      ...(input.liveSession !== undefined ? { liveSession: input.liveSession } : {}),
      ...(input.events !== undefined ? { events: input.events } : {}),
      ...(input.headerAgentPreset !== undefined ? { headerAgentPreset: input.headerAgentPreset } : {}),
      ...(input.eventAgentPreset !== undefined ? { eventAgentPreset: input.eventAgentPreset } : {}),
    })
    const hostIsV04 = compactionCfg !== undefined && !isV04CompactionConfig(compactionCfg)
      ? isHostV04Compaction(this.options.ctx)
      : false
    return {
      source: 'heuristic-fallback',
      ...resolveCompactionPolicyFields(compactionCfg, input.route, hostIsV04),
    }
  }

  private readHostProjection(
    session: Session | undefined,
    route: { provider?: string; model?: string },
    context: {
      sessionId: string
      events?: readonly SessionEventLike[]
      headerAgentPreset?: string
      eventAgentPreset?: string
    },
  ): HostProjectionData {
    if (session === undefined) {
      return this.readCompactionPolicyOnly({
        sessionId: context.sessionId,
        route,
        ...(context.events !== undefined ? { events: context.events } : {}),
        ...(context.headerAgentPreset !== undefined ? { headerAgentPreset: context.headerAgentPreset } : {}),
        ...(context.eventAgentPreset !== undefined ? { eventAgentPreset: context.eventAgentPreset } : {}),
      })
    }
    const ctx = this.options.ctx
    let source: 'official-projection' | 'heuristic-fallback' = 'heuristic-fallback'
    let contextWindow: number | undefined
    let activeTokens: number | undefined
    let systemTokens: number | undefined
    let toolsTokens: number | undefined
    let messageTokens: number | undefined
    let outputReserveTokens: number | undefined
    let nodeTokensBySeq: Map<number, number> | undefined

    try {
      const tokenMeter = ctx.get?.('tokenMeter' as never) as {
        contextPressure?: (s: Session) => { pressureTokens?: number; projectedTokens?: number; contextWindow?: number }
        measure?: (s: Session) => { totalTokens?: number; nodes?: readonly { seq: number; tokens: number }[] }
      } | undefined
      if (tokenMeter !== undefined) {
        if (typeof tokenMeter.contextPressure === 'function') {
          const cp = tokenMeter.contextPressure(session)
          if (typeof cp?.contextWindow === 'number' && cp.contextWindow > 0) contextWindow = cp.contextWindow
          const pressure = typeof cp?.projectedTokens === 'number' && cp.projectedTokens >= 0
            ? cp.projectedTokens
            : typeof cp?.pressureTokens === 'number' && cp.pressureTokens >= 0
              ? cp.pressureTokens
              : undefined
          if (pressure !== undefined) {
            activeTokens = pressure
            source = 'official-projection'
          }
        }
        if (typeof tokenMeter.measure === 'function') {
          const measured = tokenMeter.measure(session)
          if (activeTokens === undefined && typeof measured?.totalTokens === 'number' && measured.totalTokens >= 0) {
            activeTokens = measured.totalTokens
            source = 'official-projection'
          }
          if (Array.isArray(measured?.nodes)) {
            nodeTokensBySeq = new Map()
            for (const node of measured.nodes) {
              if (typeof node.seq === 'number' && typeof node.tokens === 'number' && node.tokens >= 0) {
                nodeTokensBySeq.set(node.seq, node.tokens)
              }
            }
          }
        }
      }
    } catch {
      // Optional host seam unavailable or inactive: fall back gracefully.
    }

    try {
      const projections = ctx.get?.('sessionProjections' as never) as {
        snapshot?: (s: Session, keys?: readonly string[]) => { values?: Record<string, unknown> }
        viewOf?: (key: string, s: Session) => unknown
        stateOf?: (key: string, s: Session) => unknown
      } | undefined
      const snapValues = typeof projections?.snapshot === 'function'
        ? asRecord(projections.snapshot(session, ['contextPressure', 'contextBreakdown'])?.values)
        : undefined
      const readProj = (key: string): Record<string, unknown> | undefined => {
        if (snapValues !== undefined) return asRecord(snapValues[key])
        if (typeof projections?.viewOf === 'function') return asRecord(projections.viewOf(key, session))
        if (typeof projections?.stateOf === 'function') return asRecord(projections.stateOf(key, session))
        return undefined
      }
      const pressureProj = readProj('contextPressure')
      if (pressureProj !== undefined) {
        if (typeof pressureProj.contextWindow === 'number' && pressureProj.contextWindow > 0) {
          contextWindow = pressureProj.contextWindow
        }
        if (typeof pressureProj.projectedTokens === 'number' && pressureProj.projectedTokens >= 0) {
          activeTokens = pressureProj.projectedTokens
          source = 'official-projection'
        } else if (activeTokens === undefined && typeof pressureProj.pressureTokens === 'number' && pressureProj.pressureTokens >= 0) {
          activeTokens = pressureProj.pressureTokens
          source = 'official-projection'
        }
      }
      const breakdownProj = readProj('contextBreakdown')
      const breakdown = asRecord(breakdownProj?.breakdown) ?? breakdownProj
      if (breakdown !== undefined
        && typeof breakdown.systemTokens === 'number'
        && typeof breakdown.toolsTokens === 'number'
        && typeof breakdown.messageTokens === 'number') {
        systemTokens = breakdown.systemTokens
        toolsTokens = breakdown.toolsTokens
        messageTokens = breakdown.messageTokens
        source = 'official-projection'
      }
    } catch {
      // Optional projection seam unavailable.
    }

    // Read effective compaction-basic policy across Agent/Preset isolation and Host fallback.
    const compactionCfg = resolveEffectiveCompactionConfig(ctx, {
      sessionId: context.sessionId,
      liveSession: session,
      ...(context.events !== undefined ? { events: context.events } : {}),
      ...(context.headerAgentPreset !== undefined ? { headerAgentPreset: context.headerAgentPreset } : {}),
      ...(context.eventAgentPreset !== undefined ? { eventAgentPreset: context.eventAgentPreset } : {}),
    })
    const hostIsV04 = compactionCfg !== undefined && !isV04CompactionConfig(compactionCfg)
      ? isHostV04Compaction(ctx)
      : false
    const compactionPolicy = resolveCompactionPolicyFields(compactionCfg, route, hostIsV04)

    // Read request header maxTokens as output reserve if available.
    try {
      const header = (session as { requestHeader?: () => { config?: { maxTokens?: number } } | undefined }).requestHeader?.()
      if (typeof header?.config?.maxTokens === 'number' && header.config.maxTokens > 0) {
        outputReserveTokens = Math.round(header.config.maxTokens)
      }
    } catch {
      // Ignore optional method failure.
    }

    return {
      source,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(activeTokens !== undefined ? { activeTokens } : {}),
      ...(systemTokens !== undefined ? { systemTokens } : {}),
      ...(toolsTokens !== undefined ? { toolsTokens } : {}),
      ...(messageTokens !== undefined ? { messageTokens } : {}),
      ...(outputReserveTokens !== undefined ? { outputReserveTokens } : {}),
      ...compactionPolicy,
      ...(nodeTokensBySeq !== undefined ? { nodeTokensBySeq } : {}),
    }
  }

  private async loadSessionEvents(
    sessionId: string,
    liveSession: Session | undefined,
  ): Promise<{ events: readonly SessionEventLike[]; headerAgentPreset?: string }> {
    const readPresetField = (headerLike: unknown): string | undefined => {
      const val = asRecord(headerLike)?.agentPreset
      return typeof val === 'string' && val !== '' ? val : undefined
    }
    const readPersistence = (): Context['sessionPersistence'] | undefined => {
      try {
        return (this.options.ctx.get?.('sessionPersistence' as never) as Context['sessionPersistence'] | undefined)
          ?? this.options.ctx.sessionPersistence
      } catch {
        return undefined
      }
    }
    const statHeaderPreset = async (): Promise<string | undefined> => {
      try {
        const persistence = readPersistence()
        if (typeof persistence?.stat === 'function') {
          const snap = await persistence.stat(sessionId as SessionId)
          return readPresetField(snap?.header)
        }
      } catch {
        // Optional stat failure.
      }
      return undefined
    }

    // 1. Live session in memory (zero disk I/O).
    if (liveSession !== undefined) {
      const headerAgentPreset = readPresetField((liveSession as { header?: unknown }).header)
      const candidate = liveSession as unknown as {
        seq?: number
        eventAt?: (seq: number) => SessionEvent | undefined
        snapshotEvents?: () => readonly SessionEvent[]
      }
      if (typeof candidate.seq === 'number' && typeof candidate.eventAt === 'function') {
        const out: SessionEventLike[] = []
        for (let i = 0; i < candidate.seq; i += 1) {
          const ev = candidate.eventAt(i)
          if (ev !== undefined) out.push(ev as unknown as SessionEventLike)
        }
        return { events: out, ...(headerAgentPreset !== undefined ? { headerAgentPreset } : {}) }
      }
      if (typeof candidate.snapshotEvents === 'function') {
        return {
          events: candidate.snapshotEvents() as unknown as readonly SessionEventLike[],
          ...(headerAgentPreset !== undefined ? { headerAgentPreset } : {}),
        }
      }
    }
    // 2. Persisted session log via `ctx.sessionPersistence.load` (test twin) or `open` (standard DSH).
    try {
      const persistence = readPersistence()
      const legacyLoader = persistence as {
        load?: (id: string) => Promise<{ events?: readonly SessionEventLike[]; meta?: unknown; header?: unknown } | null | undefined>
      } | undefined
      if (typeof legacyLoader?.load === 'function') {
        const loaded = await legacyLoader.load(sessionId)
        if (Array.isArray(loaded?.events)) {
          const preset = readPresetField(loaded.meta) ?? readPresetField(loaded.header) ?? await statHeaderPreset()
          return { events: loaded.events, ...(preset !== undefined ? { headerAgentPreset: preset } : {}) }
        }
      }
      if (typeof persistence?.open === 'function') {
        const handle = await persistence.open(sessionId as SessionId, 'read')
        try {
          const { events } = await handle.read()
          if (Array.isArray(events)) {
            const preset = readPresetField(handle.header) ?? await statHeaderPreset()
            return {
              events: events as unknown as readonly SessionEventLike[],
              ...(preset !== undefined ? { headerAgentPreset: preset } : {}),
            }
          }
        } finally {
          await handle.close().catch(() => {})
        }
      }
    } catch {
      // Fall through to sessionQuery.readSurface.
    }
    // 3. Fallback via `ctx.sessionQuery.readSurface` when available.
    try {
      const query = this.options.ctx.get?.('sessionQuery' as never) as {
        readSurface?: (id: string) => Promise<{ session?: unknown; events?: readonly SessionEventLike[] }>
      } | undefined
      if (typeof query?.readSurface === 'function') {
        const surface = await query.readSurface(sessionId)
        if (Array.isArray(surface?.events)) {
          const preset = readPresetField(surface.session) ?? await statHeaderPreset()
          return { events: surface.events, ...(preset !== undefined ? { headerAgentPreset: preset } : {}) }
        }
      }
    } catch {
      // No session events readable; caller still computes from UsageRecords.
    }
    const preset = await statHeaderPreset()
    return { events: [], ...(preset !== undefined ? { headerAgentPreset: preset } : {}) }
  }

  private async computeForSession(input: {
    sessionId: string
    liveSession: Session | undefined
    records: readonly UsageRecord[]
    pricing: PricingContext
    currency: DisplayCurrency
    costState: CostState
    bypassStreamingLru?: boolean
  }): Promise<SessionContextHealthSnapshot | undefined> {
    const entry = await this.computeEntryForSession(input)
    return entry?.snapshot
  }

  private async computeEntryForSession(input: {
    sessionId: string
    liveSession: Session | undefined
    records: readonly UsageRecord[]
    pricing: PricingContext
    currency: DisplayCurrency
    costState: CostState
    bypassStreamingLru?: boolean
  }): Promise<CacheEntry | undefined> {
    const nowMs = Date.now()
    const sessionRecords = input.records.filter(r => r.sessionId === input.sessionId)
    const isStreamingStale = this.options.isSessionStreaming(input.sessionId)
    const resolvedCfg = resolveContextHealthConfig(this.options.config())
    const configFingerprint = fingerprintConfig(resolvedCfg)
    const cacheExpiry = await this.resolveCacheExpiry(nowMs, input.pricing.canonical)

    const isPainlessWindowCacheStale = (entry: CacheEntry): boolean => {
      if (isStreamingStale) return false
      const loc = entry.snapshot.axes.locality
      if (loc.cacheIdleExpirySource !== 'fitted' || loc.cacheIdleExpiryMs === undefined) return false
      const endedAt = entry.lastMainTurnEndedAt
      if (endedAt === undefined) return false
      const crossed = nowMs - endedAt >= loc.cacheIdleExpiryMs
      return crossed !== entry.crossedIdleExpiry
    }

    // Determine quick seq watermark on live sessions so streaming reads hit cache without scanning.
    const liveSeq = typeof (input.liveSession as { seq?: unknown } | undefined)?.seq === 'number'
      ? ((input.liveSession as { seq: number }).seq - 1)
      : undefined
    const cached = this.cache.get(input.sessionId)
    if (cached !== undefined && input.bypassStreamingLru !== true) {
      const sameKey = cached.pricingFingerprint === input.pricing.fingerprint
        && cached.configFingerprint === configFingerprint
        && cached.cacheExpiryFingerprint === cacheExpiry.fingerprint
        && cached.currency === input.currency
        && cached.costState === input.costState
        && cached.recordCount === sessionRecords.length
        && !isPainlessWindowCacheStale(cached)
      if (sameKey && isStreamingStale) {
        this.touchLru(input.sessionId, cached)
        return cached.isStreamingStale === isStreamingStale
          ? cached
          : { ...cached, isStreamingStale, snapshot: { ...cached.snapshot, isStreamingStale } }
      }
      if (sameKey && liveSeq !== undefined && cached.lastSeq === liveSeq) {
        const liveHeaderCfg = readLiveRequestHeaderConfig(input.liveSession)
        const quickRoute = {
          ...(liveHeaderCfg.provider !== undefined
            ? { provider: liveHeaderCfg.provider }
            : cached.route.provider !== undefined ? { provider: cached.route.provider } : {}),
          ...(liveHeaderCfg.model !== undefined
            ? { model: liveHeaderCfg.model }
            : cached.route.model !== undefined ? { model: cached.route.model } : {}),
        }
        const quickPolicy = this.readCompactionPolicyOnly({
          sessionId: input.sessionId,
          route: quickRoute,
          ...(input.liveSession !== undefined ? { liveSession: input.liveSession } : {}),
        })
        if (cached.quickPolicyFingerprint === fingerprintQuickPolicy(quickRoute, liveHeaderCfg.maxTokens, quickPolicy)) {
          this.touchLru(input.sessionId, cached)
          return cached.isStreamingStale === isStreamingStale
            ? cached
            : { ...cached, isStreamingStale, snapshot: { ...cached.snapshot, isStreamingStale } }
        }
      }
    }

    const { events, headerAgentPreset } = await this.loadSessionEvents(input.sessionId, input.liveSession)
    if (sessionRecords.length === 0 && events.length === 0) return undefined

    const lastEventSeq = events.length > 0 ? (events[events.length - 1]?.seq ?? -1) : -1
    const eventMeta = extractLatestRouteAndPresetFromEvents(events)
    const route = resolveEffectiveRoute(input.liveSession, eventMeta, sessionRecords)
    const hostProj = this.readHostProjection(input.liveSession, route, {
      sessionId: input.sessionId,
      events,
      ...(headerAgentPreset !== undefined ? { headerAgentPreset } : {}),
      ...(eventMeta.agentPreset !== undefined ? { eventAgentPreset: eventMeta.agentPreset } : {}),
    })
    const policyFingerprint = fingerprintHostPolicy(hostProj)

    if (cached !== undefined
      && input.bypassStreamingLru !== true
      && cached.lastSeq === lastEventSeq
      && cached.pricingFingerprint === input.pricing.fingerprint
      && cached.configFingerprint === configFingerprint
      && cached.cacheExpiryFingerprint === cacheExpiry.fingerprint
      && cached.policyFingerprint === policyFingerprint
      && cached.currency === input.currency
      && cached.costState === input.costState
      && cached.recordCount === sessionRecords.length
      && !isPainlessWindowCacheStale(cached)) {
      this.touchLru(input.sessionId, cached)
      return cached.isStreamingStale === isStreamingStale
        ? cached
        : { ...cached, isStreamingStale, snapshot: { ...cached.snapshot, isStreamingStale } }
    }

    const computed = this.computeSnapshotFromEvents({
      sessionId: input.sessionId,
      events,
      sessionRecords,
      hostProj,
      isStreamingStale,
      pricing: input.pricing,
      currency: input.currency,
      costState: input.costState,
      resolvedCfg,
      computedAt: nowMs,
      ...(cacheExpiry.resolver !== undefined ? { resolveCacheIdleExpiryMs: cacheExpiry.resolver } : {}),
    })

    const computedLoc = computed.snapshot.axes.locality
    const crossedIdleExpiry = computedLoc.cacheIdleExpirySource === 'fitted'
      && computedLoc.cacheIdleExpiryMs !== undefined
      && computed.lastMainTurnEndedAt !== undefined
      && nowMs - computed.lastMainTurnEndedAt >= computedLoc.cacheIdleExpiryMs

    const entry: CacheEntry = {
      lastSeq: lastEventSeq,
      pricingFingerprint: input.pricing.fingerprint,
      configFingerprint,
      policyFingerprint,
      quickPolicyFingerprint: fingerprintQuickPolicy(route, hostProj.outputReserveTokens, hostProj),
      cacheExpiryFingerprint: cacheExpiry.fingerprint,
      route,
      currency: input.currency,
      costState: input.costState,
      recordCount: sessionRecords.length,
      isStreamingStale,
      ...(computed.lastMainTurnEndedAt !== undefined ? { lastMainTurnEndedAt: computed.lastMainTurnEndedAt } : {}),
      crossedIdleExpiry,
      snapshot: computed.snapshot,
      activeToolItems: computed.activeToolItems,
      mainTurnCount: computed.mainTurnCount,
      lastCompactionMainTurn: computed.lastCompactionMainTurn,
      lastAdvisoryMainTurn: computed.lastAdvisoryMainTurn,
      lastAdvisoryLevel: computed.lastAdvisoryLevel,
      advisoriesSinceLastCompaction: computed.advisoriesSinceLastCompaction,
      compactionRetainRatio: hostProj.compactionRetainRatio ?? DEFAULT_COMPACTION_RETAIN_RATIO,
      ...(hostProj.compactionRetainTail === false
        ? { compactionRetainTokens: 0 }
        : hostProj.compactionRetainTokens !== undefined
          ? { compactionRetainTokens: hostProj.compactionRetainTokens }
          : {}),
      modelSwitchCount: computed.modelSwitchCount,
      modelTrail: computed.modelTrail,
    }
    this.putLru(input.sessionId, entry)

    return entry
  }

  private computeSnapshotFromEvents(input: {
    sessionId: string
    events: readonly SessionEventLike[]
    sessionRecords: readonly UsageRecord[]
    hostProj: HostProjectionData
    isStreamingStale: boolean
    pricing: PricingContext
    currency: DisplayCurrency
    costState: CostState
    resolvedCfg: ReturnType<typeof resolveContextHealthConfig>
    computedAt?: number
    resolveCacheIdleExpiryMs?: (provider: string | undefined, model: string) => number | undefined
  }): {
    snapshot: SessionContextHealthSnapshot
    activeToolItems: readonly ActiveToolResultItem[]
    mainTurnCount: number
    lastCompactionMainTurn: number | null
    lastAdvisoryMainTurn: number | null
    lastAdvisoryLevel: 'warn' | 'critical' | null
    advisoriesSinceLastCompaction: number
    modelSwitchCount: number
    modelTrail: ModelSwitchSegment[]
    lastMainTurnEndedAt?: number
  } {
    const { events, sessionRecords, hostProj, isStreamingStale, resolvedCfg } = input
    const lastEventSeq = events.length > 0 ? (events[events.length - 1]?.seq ?? -1) : -1
    // Chronological records for this session.
    const orderedRecords = [...sessionRecords].sort((a, b) => a.time - b.time)
    const lastMainRecord = [...orderedRecords]
      .reverse()
      .find(r => r.kind === undefined || r.kind === 'request')

    const facts = extractSessionContextFacts(
      input.sessionId,
      events,
      hostProj.nodeTokensBySeq,
      resolvedCfg.workingSetGraceTurns,
    )

    const divisor = input.currency === 'USD' ? input.pricing.usdExchangeRate : 1
    const pricingBaseReady = input.costState === 'ready' && input.pricing.available

    const resolveUnitRates = (model: string, timeMs: number, promptTokens: number, provider?: string): ContextHealthUnitRates | null => {
      if (!pricingBaseReady || model === '') return null
      const rules = input.pricing.ratesForModel(model, provider)
      if (rules === undefined) return null
      const { prices } = resolveRate(rules, timeMs, promptTokens)
      return {
        inputPerM: prices.inputPerMillion / divisor,
        outputPerM: prices.outputPerMillion / divisor,
        cacheReadPerM: (prices.cacheReadPerMillion ?? prices.inputPerMillion) / divisor,
        ...(prices.cacheWritePerMillion !== undefined ? { cacheWritePerM: prices.cacheWritePerMillion / divisor } : {}),
      }
    }

    const activeModel = lastMainRecord !== undefined ? effectiveModelOf(lastMainRecord) : (facts.latestModel ?? '')
    const latestRecordPrompt = lastMainRecord?.usage !== undefined
      ? lastMainRecord.usage.inputTokens
        + (lastMainRecord.usage.cacheReadTokens ?? 0)
        + (lastMainRecord.usage.cacheWriteTokens ?? 0)
      : 0

    const rawActiveTokens = hostProj.activeTokens
      ?? (facts.latestPromptTokens > 0 ? facts.latestPromptTokens : latestRecordPrompt)
      ?? 0
    // The composition engine reconciles every bucket against an integer token
    // total, so normalize the host / record figure once here.
    const activeTokens = Math.max(0, Math.round(Number.isFinite(rawActiveTokens) ? rawActiveTokens : 0))

    const activeRates = resolveUnitRates(
      activeModel,
      lastMainRecord?.time ?? Date.now(),
      activeTokens,
      lastMainRecord?.provider,
    )
    const pricingReliable = pricingBaseReady && activeRates !== null

    // Build main turns, compaction costs, failed retry cost, and total session cost.
    const mainTurns: ContextHealthTurnSample[] = []
    const recordRatesByRequestId = new Map<string, ContextHealthUnitRates | null>()
    const recordTimeByRequestId = new Map<string, number>()
    const compactionRecordCosts = new Map<string, { cost: number | null; cacheReadPerM: number | null; outputTokens?: number }>()
    let sessionTotalCost = 0
    let failedRetryCost = 0
    // Only use record-level compaction fallback when no durable event stream is available.
    const hasEventStream = events.length > 0
    let pendingFallbackCompaction = false

    for (const record of orderedRecords) {
      if (record.kind === 'web') continue
      const model = effectiveModelOf(record)
      const usage = record.usage
      const promptTokens = usage !== undefined
        ? usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
        : 0
      const rates = resolveUnitRates(model, record.time, promptTokens, record.provider)
      let rowCost = 0
      if (pricingBaseReady && usage !== undefined && model !== '') {
        const rules = input.pricing.ratesForModel(model, record.provider)
        if (rules !== undefined) {
          const { prices } = resolveRate(rules, record.time, promptTokens)
          rowCost = costOf({
            requests: 1,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens ?? 0,
            cacheWriteTokens: usage.cacheWriteTokens ?? 0,
          }, prices) / divisor
        }
      }
      sessionTotalCost += rowCost

      if (record.kind === 'failure' || record.failureCode !== undefined) {
        failedRetryCost += rowCost
        continue
      }
      if (record.kind === 'compaction') {
        if (!hasEventStream) pendingFallbackCompaction = true
        compactionRecordCosts.set(record.requestId, {
          cost: pricingReliable && rates !== null ? rowCost : null,
          cacheReadPerM: pricingReliable && rates !== null ? rates.cacheReadPerM : null,
          ...(usage !== undefined ? { outputTokens: usage.outputTokens } : {}),
        })
        continue
      }
      if (record.kind === 'aux') continue
      if (usage === undefined) continue

      const afterCompaction = (record.compactionAttribution !== undefined && record.compactionAttribution.length > 0)
        || facts.postRewriteRequestIds.has(record.requestId)
        || pendingFallbackCompaction
      recordRatesByRequestId.set(record.requestId, rates)
      if (Number.isFinite(record.time)) {
        recordTimeByRequestId.set(record.requestId, record.time)
      }
      const startedAt = record.attemptTiming?.startedAt ?? record.startedAt
      mainTurns.push({
        time: record.attemptTiming?.settledAt ?? record.time,
        ...(typeof startedAt === 'number' && Number.isFinite(startedAt) ? { startedAt } : {}),
        promptTokens,
        inputTokens: usage.inputTokens,
        ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
        ...(usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
        ...(record.provider !== undefined ? { provider: record.provider } : {}),
        model,
        ...(afterCompaction ? { afterCompaction: true } : {}),
        rates,
      })
      pendingFallbackCompaction = false
    }

    // Build the first-level buckets and the second-level breakdown, both
    // reconciled against activeTokens by the composition engine.
    const composition = buildContextComposition({
      activeTokens,
      hostProjection: {
        systemTokens: hostProj.systemTokens,
        toolsTokens: hostProj.toolsTokens,
        messageTokens: hostProj.messageTokens,
      },
      heuristic: facts.compositionFacts.heuristic,
      dynamic: facts.compositionFacts.dynamic,
      system: facts.compositionFacts.system,
      toolDefs: facts.compositionFacts.toolDefs,
      lastStaticShift: facts.compositionFacts.lastStaticShift,
    })
    const buckets = composition.buckets

    // Align heuristic static-shift token deltas onto the same normalized basis
    // used by the breakdown below so banner deltas match breakdown rows.
    let alignedBreakdown = composition.breakdown
    const rawShift = composition.breakdown.lastStaticShift
    if (rawShift !== undefined && composition.breakdown.staticBasis === 'official-projection') {
      let shiftScale = 1
      if (rawShift.reason === 'tools-changed') {
        const hTools = facts.compositionFacts.heuristic.toolsDefTokens
        const officialTools = composition.breakdown.fixed.tools.tokens
        if (hTools > 0 && officialTools > 0) {
          shiftScale = officialTools / hTools
        }
      } else if (rawShift.reason === 'system-changed') {
        const hSystem = facts.compositionFacts.heuristic.systemTokens
        const officialSystem = composition.breakdown.fixed.system.tokens
        if (hSystem > 0 && officialSystem > 0) {
          shiftScale = officialSystem / hSystem
        }
      } else if (
        rawShift.reason === 'skill-injected'
        || rawShift.reason === 'skill-catalog-changed'
        || rawShift.reason === 'instructions-changed'
      ) {
        const dynamicRawSum = facts.compositionFacts.dynamic.conversationTokens
          + facts.compositionFacts.dynamic.summaryTokens
          + facts.compositionFacts.dynamic.injectedByCategory.reduce((sum, item) => sum + item.tokens, 0)
        if (dynamicRawSum > 0 && buckets.conversationAndInjectedTokens > 0) {
          shiftScale = buckets.conversationAndInjectedTokens / dynamicRawSum
        }
      }
      if (shiftScale !== 1) {
        alignedBreakdown = {
          ...composition.breakdown,
          lastStaticShift: scaleStaticShift(rawShift, shiftScale),
        }
      }
    }

    const fallbackWindow = activeTokens > 200_000
      ? 1_048_576
      : activeTokens > 128_000
        ? 200_000
        : DEFAULT_FALLBACK_CONTEXT_WINDOW
    const knownContextWindow = hostProj.contextWindow ?? facts.latestContextWindow
    const contextWindow = knownContextWindow ?? fallbackWindow
    const outputReserveTokens = hostProj.outputReserveTokens ?? facts.latestMaxTokens ?? DEFAULT_FALLBACK_OUTPUT_RESERVE
    const deductOutputReserve = hostProj.compactionDeductsOutputReserve !== false
    const thresholdRatio = hostProj.compactionThresholdRatio
      ?? (deductOutputReserve ? DEFAULT_COMPACTION_THRESHOLD_RATIO : DSH_0_4_COMPACTION_THRESHOLD_RATIO)
    // When the real context window is unknown and fell back to 128K, avoid
    // deducting a full default headroom (which would collapse T_trigger on small
    // fallback windows and trigger false-positive pressure alerts).
    const baseDefaultHeadroom = deductOutputReserve
      ? DEFAULT_COMPACTION_HEADROOM_TOKENS
      : DSH_0_4_COMPACTION_HEADROOM_TOKENS
    const effectiveReserveForDefault = deductOutputReserve ? outputReserveTokens : 0
    const defaultHeadroom = knownContextWindow !== undefined
      && contextWindow > baseDefaultHeadroom + effectiveReserveForDefault
      ? baseDefaultHeadroom
      : Math.min(baseDefaultHeadroom, Math.floor(contextWindow * 0.2))
    const compactionHeadroomTokens = hostProj.compactionHeadroomTokens ?? defaultHeadroom
    const compactionTriggerTokens = computeCompactionTriggerTokens({
      contextWindow,
      thresholdRatio,
      headroomTokens: compactionHeadroomTokens,
      outputReserveTokens,
      deductOutputReserve,
    })
    const effectiveRetainTokens = hostProj.compactionRetainTail === false
      ? Math.min(
          hostProj.compactionQuoteTokens ?? DSH_0_4_COMPACTION_QUOTE_TOKENS,
          Math.floor(contextWindow * (hostProj.compactionQuoteRatio ?? DSH_0_4_COMPACTION_QUOTE_RATIO)),
        )
      : hostProj.compactionRetainTokens

    const compactions: CompactionEventSample[] = facts.compactions.map((fact) => {
      const billed = compactionRecordCosts.get(fact.attemptId)
      const summaryOutputTokens = fact.summaryOutputTokens ?? billed?.outputTokens
      return {
        attemptId: fact.attemptId,
        beforePromptTokens: fact.beforePromptTokens,
        afterPromptTokens: fact.afterPromptTokens,
        subsequentTurns: fact.subsequentTurns,
        compactionCallCost: billed?.cost ?? null,
        cacheReadUnitPricePerM: billed?.cacheReadPerM ?? activeRates?.cacheReadPerM ?? null,
        ...(summaryOutputTokens !== undefined ? { summaryOutputTokens } : {}),
        preReadFiles: fact.preReadFiles,
        postReadFiles: fact.postReadFiles,
      }
    })

    const { modelSwitchCount, modelTrail } = extractModelTrailFromTurns(mainTurns)

    const resolveStepCacheReadPerM = (step: RawToolAttributionStepFact): number | null => {
      if (!pricingReliable) return null
      if (step.messageId !== undefined && recordRatesByRequestId.has(step.messageId)) {
        const recRates = recordRatesByRequestId.get(step.messageId)
        return (recRates ?? activeRates)?.cacheReadPerM ?? null
      }
      const stepModel = step.model ?? activeModel
      const stepRates = stepModel !== ''
        ? resolveUnitRates(stepModel, step.time ?? lastMainRecord?.time ?? Date.now(), step.promptTokens ?? activeTokens)
        : null
      return (stepRates ?? activeRates)?.cacheReadPerM ?? null
    }

    const fallbackDay = lastMainRecord !== undefined && Number.isFinite(lastMainRecord.time)
      ? localDayKeyOfMs(lastMainRecord.time)
      : undefined

    const resolveStepDay = (step: RawToolAttributionStepFact): string | undefined => {
      if (step.messageId !== undefined) {
        const recTime = recordTimeByRequestId.get(step.messageId)
        if (recTime !== undefined) return localDayKeyOfMs(recTime)
      }
      if (step.time !== undefined && Number.isFinite(step.time)) {
        return localDayKeyOfMs(step.time)
      }
      return fallbackDay
    }

    const toolAttribution = buildSessionToolAttribution({
      facts: facts.toolAttribution,
      pricingReliable,
      resolveStepCacheReadPerM,
      resolveStepDay,
      ...(fallbackDay !== undefined ? { fallbackDay } : {}),
      toolsBreakdown: alignedBreakdown.fixed.tools,
      ...(hostProj.nodeTokensBySeq !== undefined ? { nodeTokensBySeq: hostProj.nodeTokensBySeq } : {}),
    })

    const lastEventWasCompaction = pendingFallbackCompaction
      || (facts.lastCompactionMainTurn !== null && facts.lastCompactionMainTurn === facts.mainTurnCount)
    const lastMainTurnEndedAt = mainTurns.length > 0 ? mainTurns[mainTurns.length - 1]?.time : undefined

    const snapshot = computeSessionContextHealth({
      sessionId: input.sessionId,
      computedAt: input.computedAt ?? Date.now(),
      lastSeq: lastEventSeq,
      isStreamingStale,
      currency: pricingReliable ? input.currency : null,
      pricingReliable,
      sessionTotalCost: pricingReliable ? sessionTotalCost : null,
      failedRetryCost: pricingReliable ? failedRetryCost : null,
      activeRates,
      composition: {
        source: hostProj.source,
        contextWindow,
        activeTokens,
        compactionTriggerTokens,
        compactionThresholdRatio: thresholdRatio,
        compactionHeadroomTokens,
        outputReserveTokens,
        ...(deductOutputReserve ? {} : { compactionDeductsOutputReserve: false }),
        buckets,
        breakdown: alignedBreakdown,
      },
      compactionRetainRatio: hostProj.compactionRetainRatio ?? DEFAULT_COMPACTION_RETAIN_RATIO,
      ...(effectiveRetainTokens !== undefined ? { compactionRetainTokens: effectiveRetainTokens } : {}),
      mainTurns,
      activeToolItems: facts.activeToolItems,
      compactions,
      config: resolvedCfg,
      toolAttribution,
      ...(input.resolveCacheIdleExpiryMs !== undefined
        ? { resolveCacheIdleExpiryMs: input.resolveCacheIdleExpiryMs }
        : {}),
      ...(lastEventWasCompaction ? { lastEventWasCompaction: true } : {}),
    })
    return {
      snapshot,
      activeToolItems: facts.activeToolItems,
      mainTurnCount: facts.mainTurnCount,
      lastCompactionMainTurn: facts.lastCompactionMainTurn,
      lastAdvisoryMainTurn: facts.lastAdvisoryMainTurn,
      lastAdvisoryLevel: facts.lastAdvisoryLevel,
      advisoriesSinceLastCompaction: facts.advisoriesSinceLastCompaction,
      modelSwitchCount,
      modelTrail,
      ...(lastMainTurnEndedAt !== undefined ? { lastMainTurnEndedAt } : {}),
    }
  }

  private async persistIfMissingOrStale(
    sessionId: string,
    snapshot: SessionContextHealthSnapshot,
  ): Promise<void> {
    try {
      const metaStore = this.options.currentMeta()
      if (metaStore === undefined) return
      const index = await metaStore.read().catch(() => ({}))
      const entry = (index as Record<string, { origin?: string; contextHealth?: ContextHealthRollupSummary }>)[sessionId]
      if (entry?.origin === 'subagent') return
      const existing = entry?.contextHealth
      const cached = this.cache.get(sessionId)
      const candidate = sanitizeContextHealthRollup(
        snapshot,
        existing?.peakContextTokens ?? 0,
        { modelSwitchCount: cached?.modelSwitchCount, modelTrail: cached?.modelTrail },
      )
      const trailMissingOrChanged = (candidate.modelTrail !== undefined && existing?.modelTrail === undefined)
        || JSON.stringify(existing?.modelTrail) !== JSON.stringify(candidate.modelTrail)
      const toolAttributionMissingOrChanged = !samePersistedToolAttribution(
        existing?.toolAttribution,
        candidate.toolAttribution,
      )
      const needsWrite = existing === undefined
        || existing.version !== 1
        || existing.healthLevel !== candidate.healthLevel
        || existing.avoidableWaste !== candidate.avoidableWaste
        || existing.currency !== candidate.currency
        || existing.pricingReliable !== candidate.pricingReliable
        || existing.triggerReason !== candidate.triggerReason
        || existing.effectivePressure !== candidate.effectivePressure
        || existing.oldToolRatio !== candidate.oldToolRatio
        || existing.peakContextTokens !== candidate.peakContextTokens
        || existing.contextWindow !== candidate.contextWindow
        || existing.modelSwitchCount !== candidate.modelSwitchCount
        || trailMissingOrChanged
        || toolAttributionMissingOrChanged
      if (!needsWrite) return
      const dir = this.options.currentDir()
      await this.persistRollupScalars(dir, sessionId, snapshot, cached?.modelSwitchCount, cached?.modelTrail)
    } catch {
      // Best-effort backfill when viewing a session; never disturb the stats response.
    }
  }

  private async persistRollupScalars(
    dir: string,
    sessionId: string,
    snapshot: SessionContextHealthSnapshot,
    modelSwitchCount?: number,
    modelTrail?: readonly ModelSwitchSegment[],
  ): Promise<ContextHealthRollupSummary> {
    const metaStore = this.options.currentMeta()
    let prevPeak = 0
    if (metaStore !== undefined) {
      const index = await metaStore.read().catch(() => ({}))
      prevPeak = (index as Record<string, { contextHealth?: ContextHealthRollupSummary }>)[sessionId]?.contextHealth?.peakContextTokens ?? 0
    }
    const cached = this.cache.get(sessionId)
    const resolvedSwitches = modelSwitchCount ?? cached?.modelSwitchCount
    const resolvedTrail = modelTrail ?? cached?.modelTrail
    const summary = sanitizeContextHealthRollup(snapshot, prevPeak, {
      modelSwitchCount: resolvedSwitches,
      modelTrail: resolvedTrail,
    })
    if (this.options.persistRollup !== undefined) {
      await this.options.persistRollup(sessionId, summary)
      return summary
    }
    if (metaStore !== undefined) {
      await metaStore.upsert(sessionId, { contextHealth: summary }).catch((error: unknown) => {
        this.logger.warn('[token-usage] context health session-meta upsert failed:', error)
      })
    }
    await patchRollupContextHealth(dir, sessionId, summary, this.logger).catch((error: unknown) => {
      this.logger.warn('[token-usage] context health rollup patch failed:', error)
    })
    return summary
  }

  private touchLru(sessionId: string, entry: CacheEntry): void {
    this.cache.delete(sessionId)
    this.cache.set(sessionId, entry)
  }

  private putLru(sessionId: string, entry: CacheEntry): void {
    this.cache.delete(sessionId)
    this.cache.set(sessionId, entry)
    while (this.cache.size > CONTEXT_HEALTH_LRU_CAPACITY) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
  }
}
