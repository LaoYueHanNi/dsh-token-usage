/**
 * Pure sanitized tool & MCP token attribution engine.
 *
 * Extracts invocation counts, pre-prune output token volumes, 4-bucket output
 * size distributions, span-weighted retained cache re-read tokens, cache re-read
 * cost estimates, and Top-N high-cost turn/session metadata across sessions.
 *
 * Strict privacy boundary: NEVER ingests, persists, or emits tool input
 * arguments, raw file paths, or tool output bodies. All identifiers are
 * normalized via single-line length-bounded sanitizers.
 *
 * @module token-usage/tool-attribution
 */

import {
  classifyToolDefName,
  MAX_MCP_SERVER_NAME_CHARS,
  MAX_TOOL_NAME_CHARS,
  sanitizeSingleLine,
} from './context-composition.ts'
import type {
  DisplayCurrency,
  GlobalToolAttributionOverview,
  PersistedSessionToolAttribution,
  PersistedSessionToolAttributionDay,
  PersistedToolAttributionEntry,
  SessionToolAttributionSnapshot,
  SessionUsageRow,
  ToolAttributionCallRef,
  ToolAttributionItem,
  ToolAttributionSessionRef,
  ToolDefGroupKind,
  ToolsDefBreakdown,
} from './wire.ts'
import {
  MAX_PERSISTED_TOOL_ATTRIBUTION_DAYS,
  MAX_PERSISTED_TOOL_ATTRIBUTIONS,
  MAX_TOOL_ATTRIBUTION_TOP_REFS,
  TOOL_ATTRIBUTION_BUCKET_LIMITS,
} from './wire.ts'

const MAX_SESSION_TITLE_CHARS = 80
const MAX_CALL_ID_CHARS = 128
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/

/** One continuous surface-residency interval of a tool result in main model request steps. */
export interface RawToolAttributionSpan {
  /** 0-based own-step index when this token weight entered or was pruned on the surface. */
  startStep: number
  /** Exclusive 0-based own-step index when replaced, pruned, compacted away, or stream ended. */
  endStep: number
  /** Heuristic or pre-prune estimated token count during `[startStep, endStep)`. */
  tokens: number
  /** Durable event `seq` of this span's surface node (for `nodeTokensBySeq` alignment when unpruned). */
  nodeSeq?: number
  /** True for spans created after `compaction/prune` shrunk the original output. */
  wasPruned?: boolean
}

/** Sanitized per-invocation span record collected from own `tool/result` events. */
export interface RawToolAttributionCallFact {
  toolName: string
  /** 1-based user conversation turn index (fallback: assistant step index when no user turn precedes it). */
  turnNumber: number
  /** Anchor durable event `seq` (prefers `tool/call` seq when available). */
  seq: number
  /** Optional event timestamp (epoch ms) for local-day slicing across multi-day sessions. */
  time?: number
  /** Opaque call identifier when present (no arguments or paths). */
  callId?: string
  /** Pre-prune estimated output tokens returned by the original `tool/result`. */
  rawOutTokens: number
  /** Chronological survival spans (`[startStep, endStep)`) while retained on the context surface. */
  spans: readonly RawToolAttributionSpan[]
}

/** Minimal metadata of one own non-imported `assistant/message` request for step pricing lookup. */
export interface RawToolAttributionStepFact {
  messageId?: string
  model?: string
  time?: number
  promptTokens?: number
}

/** Pure session-level tool attribution facts extracted alongside context health surface state. */
export interface ExtractedToolAttributionFacts {
  mainSteps: readonly RawToolAttributionStepFact[]
  calls: readonly RawToolAttributionCallFact[]
}

/** Canonical origin metadata derived from a sanitized tool name. */
export interface ToolAttributionSourceMeta {
  toolName: string
  sourceKind: ToolDefGroupKind
  sourceId: string
  sourceName: string
  serverName?: string
}

function nonNegInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.round(value)
}

function finiteNonNeg(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return value
}

function sanitizeSourceKind(value: unknown): ToolDefGroupKind | undefined {
  if (value === 'mcp' || value === 'builtin' || value === 'plugin') return value
  return undefined
}

/** Local `YYYY-MM-DD` date key matching `dayKey()` in `src/stats.ts`. */
export function localDayKeyOfMs(time: number): string {
  const date = new Date(time)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

function sanitizeDayKey(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return DAY_KEY_RE.test(trimmed) ? trimmed : undefined
}

function dayInRange(day: string, from?: string, to?: string): boolean {
  if (from !== undefined && day < from) return false
  if (to !== undefined && day > to) return false
  return true
}

/**
 * Derive sanitized origin classification (`mcp` | `builtin` | `plugin`), canonical `sourceId`,
 * display `sourceName`, and bounded `toolName` without touching arguments or output content.
 * @param rawName - raw tool identifier from `tool/call`, `tool/result`, or `request/header.tools`.
 * @returns canonical sanitized metadata.
 */
export function buildToolSourceMeta(rawName: string): ToolAttributionSourceMeta {
  const toolName = sanitizeSingleLine(rawName, MAX_TOOL_NAME_CHARS) || 'tool'
  const classified = classifyToolDefName(rawName)
  if (classified.kind === 'mcp') {
    const serverName = sanitizeSingleLine(classified.serverName ?? '', MAX_MCP_SERVER_NAME_CHARS)
    const sourceId = serverName !== '' ? `mcp:${serverName}` : 'mcp'
    const sourceName = serverName !== '' ? `MCP · ${serverName}` : 'MCP'
    return {
      toolName,
      sourceKind: 'mcp',
      sourceId,
      sourceName,
      ...(serverName !== '' ? { serverName } : {}),
    }
  }
  if (classified.kind === 'builtin') {
    return {
      toolName,
      sourceKind: 'builtin',
      sourceId: 'builtin',
      sourceName: 'builtin',
    }
  }
  return {
    toolName,
    sourceKind: 'plugin',
    sourceId: 'plugin',
    sourceName: 'plugin',
  }
}

/**
 * Map a single tool result's estimated token volume to one of the four histogram buckets:
 * `0` (`<2K`), `1` (`2–8K`), `2` (`8–20K`), or `3` (`20K+`).
 * @param tokens - non-negative estimated output tokens.
 * @returns zero-based bucket index in `0..3`.
 */
export function bucketIndexForOutTokens(tokens: number): 0 | 1 | 2 | 3 {
  const [b1, b2, b3] = TOOL_ATTRIBUTION_BUCKET_LIMITS
  if (tokens < b1) return 0
  if (tokens < b2) return 1
  if (tokens < b3) return 2
  return 3
}

/**
 * Sanitize an opaque tool call identifier to one bounded single line (never retains args/paths).
 * @param raw - candidate id string.
 * @returns bounded non-empty id or `undefined`.
 */
export function sanitizeToolCallId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const clean = sanitizeSingleLine(raw, MAX_CALL_ID_CHARS)
  return clean !== '' ? clean : undefined
}

function compareItemsByImpact(
  left: Pick<ToolAttributionItem, 'rereadTokens' | 'totalOutTokens' | 'rereadCost' | 'calls' | 'toolName'>,
  right: Pick<ToolAttributionItem, 'rereadTokens' | 'totalOutTokens' | 'rereadCost' | 'calls' | 'toolName'>,
): number {
  if (right.rereadTokens !== left.rereadTokens) return right.rereadTokens - left.rereadTokens
  if (right.totalOutTokens !== left.totalOutTokens) return right.totalOutTokens - left.totalOutTokens
  const lCost = left.rereadCost ?? -1
  const rCost = right.rereadCost ?? -1
  if (rCost !== lCost) return rCost - lCost
  if (right.calls !== left.calls) return right.calls - left.calls
  return left.toolName < right.toolName ? -1 : left.toolName > right.toolName ? 1 : 0
}

function compareCallsByImpact(left: ToolAttributionCallRef, right: ToolAttributionCallRef): number {
  if (right.rereadTokens !== left.rereadTokens) return right.rereadTokens - left.rereadTokens
  if (right.outTokens !== left.outTokens) return right.outTokens - left.outTokens
  const lCost = left.rereadCost ?? -1
  const rCost = right.rereadCost ?? -1
  if (rCost !== lCost) return rCost - lCost
  return left.turnNumber - right.turnNumber || (left.seq ?? 0) - (right.seq ?? 0)
}

function compareSessionsByImpact(left: ToolAttributionSessionRef, right: ToolAttributionSessionRef): number {
  if (right.rereadTokens !== left.rereadTokens) return right.rereadTokens - left.rereadTokens
  const lPeak = left.peakRereadTokens ?? -1
  const rPeak = right.peakRereadTokens ?? -1
  if (rPeak !== lPeak) return rPeak - lPeak
  const lCost = left.rereadCost ?? -1
  const rCost = right.rereadCost ?? -1
  if (rCost !== lCost) return rCost - lCost
  if (right.calls !== left.calls) return right.calls - left.calls
  return left.sessionId < right.sessionId ? -1 : left.sessionId > right.sessionId ? 1 : 0
}

function extractSchemaMaps(toolsBreakdown?: ToolsDefBreakdown): {
  byTool: Map<string, number>
  bySource: Record<string, number> | undefined
} {
  const byTool = new Map<string, number>()
  const bySourceAcc: Record<string, number> = {}
  if (toolsBreakdown === undefined) return { byTool, bySource: undefined }
  for (const group of toolsBreakdown.groups) {
    if (group.tokens > 0 && group.id !== '') {
      bySourceAcc[group.id] = (bySourceAcc[group.id] ?? 0) + nonNegInt(group.tokens)
    }
    if (group.tools !== undefined) {
      for (const entry of group.tools) {
        const cleanLabel = sanitizeSingleLine(entry.label, MAX_TOOL_NAME_CHARS)
        const tok = nonNegInt(entry.tokens)
        if (cleanLabel !== '' && tok > 0) {
          byTool.set(cleanLabel, (byTool.get(cleanLabel) ?? 0) + tok)
        }
      }
    }
  }
  for (const top of toolsBreakdown.topTools) {
    const cleanName = sanitizeSingleLine(top.name, MAX_TOOL_NAME_CHARS)
    const tok = nonNegInt(top.tokens)
    if (cleanName !== '' && tok > 0 && !byTool.has(cleanName)) {
      byTool.set(cleanName, tok)
    }
  }
  return {
    byTool,
    bySource: Object.keys(bySourceAcc).length > 0 ? bySourceAcc : undefined,
  }
}

/**
 * Fold pure session event span facts into a sanitized {@link SessionToolAttributionSnapshot}.
 * Evaluates every span in O(1) via prefix sums over resolved per-step cache-read prices,
 * and records compact local-day metadata (`day` for single-day sessions; `byDay` slices only
 * when activity spans multiple local calendar days).
 * @param input - extracted facts, normalized schema breakdown, and step cache-read rate lookup.
 * @returns sanitized session tool attribution snapshot.
 */
export function buildSessionToolAttribution(input: {
  facts: ExtractedToolAttributionFacts
  pricingReliable: boolean
  resolveStepCacheReadPerM: (step: RawToolAttributionStepFact, stepIndex: number) => number | null
  resolveStepDay?: (step: RawToolAttributionStepFact, stepIndex: number) => string | undefined
  fallbackDay?: string
  toolsBreakdown?: ToolsDefBreakdown
  nodeTokensBySeq?: ReadonlyMap<number, number>
}): SessionToolAttributionSnapshot {
  const {
    facts,
    pricingReliable,
    resolveStepCacheReadPerM,
    resolveStepDay,
    fallbackDay,
    toolsBreakdown,
    nodeTokensBySeq,
  } = input
  const nSteps = facts.mainSteps.length
  const cumRatePerM = new Float64Array(nSteps + 1)
  const unpricedPrefix = new Int32Array(nSteps + 1)
  const stepDays: (string | undefined)[] = new Array<string | undefined>(nSteps)
  const cleanFallbackDay = sanitizeDayKey(fallbackDay)

  for (let i = 0; i < nSteps; i += 1) {
    const step = facts.mainSteps[i]!
    const rate = pricingReliable ? finiteNonNeg(resolveStepCacheReadPerM(step, i)) : null
    cumRatePerM[i + 1] = cumRatePerM[i]! + (rate ?? 0)
    unpricedPrefix[i + 1] = unpricedPrefix[i]! + (rate === null ? 1 : 0)
    const explicitDay = sanitizeDayKey(resolveStepDay?.(step, i))
    stepDays[i] = explicitDay
      ?? (typeof step.time === 'number' && Number.isFinite(step.time) ? localDayKeyOfMs(step.time) : cleanFallbackDay)
  }

  const resolveCallDay = (call: RawToolAttributionCallFact): string | undefined => {
    if (typeof call.time === 'number' && Number.isFinite(call.time)) {
      return localDayKeyOfMs(call.time)
    }
    const firstSpan = call.spans[0]
    if (firstSpan !== undefined && nSteps > 0) {
      const start = Math.max(0, Math.min(nSteps, Math.floor(firstSpan.startStep)))
      if (start > 0 && stepDays[start - 1] !== undefined) return stepDays[start - 1]
      if (start < nSteps && stepDays[start] !== undefined) return stepDays[start]
    }
    return cleanFallbackDay
  }

  const { byTool: schemaByTool, bySource: schemaTokensBySource } = extractSchemaMaps(toolsBreakdown)

  interface ToolAcc {
    meta: ToolAttributionSourceMeta
    calls: number
    totalOutTokens: number
    peakOutTokens: number
    retainedTurnsSum: number
    peakRetainedTurns: number
    rereadTokens: number
    peakRereadTokens: number
    peakRereadOutTokens: number
    peakRereadTurns: number
    pricedCostSum: number
    hasPricedCost: boolean
    unpricedCalls: number
    buckets: [number, number, number, number]
    callRefs: ToolAttributionCallRef[]
  }

  interface DayToolAcc {
    meta: ToolAttributionSourceMeta
    calls: number
    totalOutTokens: number
    peakOutTokens: number
    retainedTurnsSum: number
    peakRetainedTurns: number
    rereadTokens: number
    peakRereadTokens: number
    peakRereadOutTokens: number
    peakRereadTurns: number
    pricedCostSum: number
    hasPricedCost: boolean
    buckets: [number, number, number, number]
  }

  interface DayAcc {
    totalCalls: number
    totalOutTokens: number
    rereadTokens: number
    pricedCostSum: number
    hasPricedCost: boolean
    byTool: Map<string, DayToolAcc>
  }

  const byTool = new Map<string, ToolAcc>()
  const byDayAcc = new Map<string, DayAcc>()
  const observedDays = new Set<string>()
  let totalCalls = 0
  let totalOutTokens = 0
  let totalRereadTokens = 0
  let totalPricedCost = 0
  let hasAnyPricedCall = false

  const getOrCreateDayAcc = (day: string): DayAcc => {
    let d = byDayAcc.get(day)
    if (d === undefined) {
      d = {
        totalCalls: 0,
        totalOutTokens: 0,
        rereadTokens: 0,
        pricedCostSum: 0,
        hasPricedCost: false,
        byTool: new Map(),
      }
      byDayAcc.set(day, d)
    }
    return d
  }

  const getOrCreateDayTool = (dayAcc: DayAcc, meta: ToolAttributionSourceMeta): DayToolAcc => {
    let t = dayAcc.byTool.get(meta.toolName)
    if (t === undefined) {
      t = {
        meta,
        calls: 0,
        totalOutTokens: 0,
        peakOutTokens: 0,
        retainedTurnsSum: 0,
        peakRetainedTurns: 0,
        rereadTokens: 0,
        peakRereadTokens: 0,
        peakRereadOutTokens: 0,
        peakRereadTurns: 0,
        pricedCostSum: 0,
        hasPricedCost: false,
        buckets: [0, 0, 0, 0],
      }
      dayAcc.byTool.set(meta.toolName, t)
    }
    return t
  }

  for (const call of facts.calls) {
    const meta = buildToolSourceMeta(call.toolName)
    const firstSpan = call.spans[0]
    const wasPrunedAny = call.spans.some(s => s.wasPruned === true)
    const officialInitialTokens = !wasPrunedAny && firstSpan?.nodeSeq !== undefined
      ? nodeTokensBySeq?.get(firstSpan.nodeSeq)
      : undefined
    const outTokens = nonNegInt(officialInitialTokens ?? call.rawOutTokens)
    const callDay = resolveCallDay(call)
    if (callDay !== undefined) observedDays.add(callDay)

    let callRetainedTurns = 0
    let callRereadTokens = 0
    let callPricedCost = 0
    let callPriced = pricingReliable

    const perDayCallAcc = new Map<string, {
      retainedTurns: number
      rereadTokens: number
      pricedCost: number
      priced: boolean
    }>()

    for (const span of call.spans) {
      const start = Math.max(0, Math.min(nSteps, Math.floor(span.startStep)))
      const end = Math.max(start, Math.min(nSteps, Math.floor(span.endStep)))
      const retainedSteps = end - start
      if (retainedSteps <= 0) continue

      const spanOfficial = span.nodeSeq !== undefined ? nodeTokensBySeq?.get(span.nodeSeq) : undefined
      const spanTokens = nonNegInt(spanOfficial ?? span.tokens)
      if (spanTokens <= 0) continue

      callRetainedTurns += retainedSteps
      callRereadTokens += spanTokens * retainedSteps

      if (callPriced) {
        if ((unpricedPrefix[end]! - unpricedPrefix[start]!) > 0) {
          callPriced = false
        } else {
          const rateDelta = cumRatePerM[end]! - cumRatePerM[start]!
          callPricedCost += (spanTokens * rateDelta) / 1_000_000
        }
      }

      // Group contiguous same-day steps inside `[start, end)` so per-day prefix-sum lookup stays O(days).
      let segStart = start
      while (segStart < end) {
        const segDay = stepDays[segStart] ?? callDay
        let segEnd = segStart + 1
        while (segEnd < end && (stepDays[segEnd] ?? callDay) === segDay) {
          segEnd += 1
        }
        if (segDay !== undefined) {
          observedDays.add(segDay)
          const segSteps = segEnd - segStart
          let dayEntry = perDayCallAcc.get(segDay)
          if (dayEntry === undefined) {
            dayEntry = { retainedTurns: 0, rereadTokens: 0, pricedCost: 0, priced: pricingReliable }
            perDayCallAcc.set(segDay, dayEntry)
          }
          dayEntry.retainedTurns += segSteps
          dayEntry.rereadTokens += spanTokens * segSteps
          if (dayEntry.priced) {
            if ((unpricedPrefix[segEnd]! - unpricedPrefix[segStart]!) > 0) {
              dayEntry.priced = false
            } else {
              const rateDelta = cumRatePerM[segEnd]! - cumRatePerM[segStart]!
              dayEntry.pricedCost += (spanTokens * rateDelta) / 1_000_000
            }
          }
        }
        segStart = segEnd
      }
    }

    const callCost: number | null = callPriced
      ? (callRetainedTurns === 0 || callRereadTokens === 0 ? 0 : callPricedCost)
      : null

    let acc = byTool.get(meta.toolName)
    if (acc === undefined) {
      acc = {
        meta,
        calls: 0,
        totalOutTokens: 0,
        peakOutTokens: 0,
        retainedTurnsSum: 0,
        peakRetainedTurns: 0,
        rereadTokens: 0,
        peakRereadTokens: 0,
        peakRereadOutTokens: 0,
        peakRereadTurns: 0,
        pricedCostSum: 0,
        hasPricedCost: false,
        unpricedCalls: 0,
        buckets: [0, 0, 0, 0],
        callRefs: [],
      }
      byTool.set(meta.toolName, acc)
    }

    acc.calls += 1
    acc.totalOutTokens += outTokens
    if (outTokens > acc.peakOutTokens) acc.peakOutTokens = outTokens
    acc.retainedTurnsSum += callRetainedTurns
    if (callRetainedTurns > acc.peakRetainedTurns) acc.peakRetainedTurns = callRetainedTurns
    acc.rereadTokens += callRereadTokens
    if (
      callRereadTokens > acc.peakRereadTokens
      || (callRereadTokens === acc.peakRereadTokens && outTokens > acc.peakRereadOutTokens)
    ) {
      acc.peakRereadTokens = callRereadTokens
      acc.peakRereadOutTokens = outTokens
      acc.peakRereadTurns = callRetainedTurns
    }
    acc.buckets[bucketIndexForOutTokens(outTokens)] += 1

    if (callCost !== null) {
      acc.pricedCostSum += callCost
      acc.hasPricedCost = true
      totalPricedCost += callCost
      hasAnyPricedCall = true
    } else {
      acc.unpricedCalls += 1
    }

    acc.callRefs.push({
      turnNumber: Math.max(1, Math.floor(call.turnNumber)),
      ...(call.seq >= 0 ? { seq: Math.floor(call.seq) } : {}),
      ...(call.callId !== undefined ? { callId: call.callId } : {}),
      outTokens,
      retainedTurns: callRetainedTurns,
      rereadTokens: callRereadTokens,
      rereadCost: callCost,
    })

    // Record per-day slices for this call (calls/output on callDay, re-reads on each step's local day).
    if (callDay !== undefined) {
      const dayAcc = getOrCreateDayAcc(callDay)
      dayAcc.totalCalls += 1
      dayAcc.totalOutTokens += outTokens
      const dayTool = getOrCreateDayTool(dayAcc, meta)
      dayTool.calls += 1
      dayTool.totalOutTokens += outTokens
      if (outTokens > dayTool.peakOutTokens) dayTool.peakOutTokens = outTokens
      dayTool.buckets[bucketIndexForOutTokens(outTokens)] += 1
      if (perDayCallAcc.size === 0 && callCost !== null) {
        dayAcc.pricedCostSum += callCost
        dayAcc.hasPricedCost = true
        dayTool.pricedCostSum += callCost
        dayTool.hasPricedCost = true
      }
    }
    for (const [dayKey, daySpan] of perDayCallAcc) {
      const dayAcc = getOrCreateDayAcc(dayKey)
      dayAcc.rereadTokens += daySpan.rereadTokens
      const dayTool = getOrCreateDayTool(dayAcc, meta)
      dayTool.retainedTurnsSum += daySpan.retainedTurns
      if (daySpan.retainedTurns > dayTool.peakRetainedTurns) dayTool.peakRetainedTurns = daySpan.retainedTurns
      dayTool.rereadTokens += daySpan.rereadTokens
      if (
        daySpan.rereadTokens > dayTool.peakRereadTokens
        || (daySpan.rereadTokens === dayTool.peakRereadTokens && outTokens > dayTool.peakRereadOutTokens)
      ) {
        dayTool.peakRereadTokens = daySpan.rereadTokens
        dayTool.peakRereadOutTokens = outTokens
        dayTool.peakRereadTurns = daySpan.retainedTurns
      }
      const dayCost: number | null = daySpan.priced
        ? (daySpan.retainedTurns === 0 || daySpan.rereadTokens === 0 ? 0 : daySpan.pricedCost)
        : null
      if (dayCost !== null) {
        dayAcc.pricedCostSum += dayCost
        dayAcc.hasPricedCost = true
        dayTool.pricedCostSum += dayCost
        dayTool.hasPricedCost = true
      }
    }

    totalCalls += 1
    totalOutTokens += outTokens
    totalRereadTokens += callRereadTokens
  }

  const items: ToolAttributionItem[] = [...byTool.values()]
    .map((acc): ToolAttributionItem => {
      const schemaTokens = schemaByTool.get(acc.meta.toolName)
      const topCalls = acc.callRefs
        .slice()
        .sort(compareCallsByImpact)
        .slice(0, MAX_TOOL_ATTRIBUTION_TOP_REFS)
      const rereadCost = acc.hasPricedCost ? acc.pricedCostSum : null
      return {
        toolName: acc.meta.toolName,
        sourceKind: acc.meta.sourceKind,
        sourceId: acc.meta.sourceId,
        sourceName: acc.meta.sourceName,
        ...(acc.meta.serverName !== undefined ? { serverName: acc.meta.serverName } : {}),
        calls: acc.calls,
        ...(schemaTokens !== undefined && schemaTokens > 0 ? { schemaTokens } : {}),
        totalOutTokens: acc.totalOutTokens,
        avgOutTokens: acc.calls > 0 ? Math.round(acc.totalOutTokens / acc.calls) : 0,
        peakOutTokens: acc.peakOutTokens,
        retainedTurnsSum: acc.retainedTurnsSum,
        avgRetainedTurns: acc.calls > 0 ? acc.retainedTurnsSum / acc.calls : 0,
        peakRetainedTurns: acc.peakRetainedTurns,
        rereadTokens: acc.rereadTokens,
        peakRereadTokens: acc.peakRereadTokens,
        peakRereadOutTokens: acc.peakRereadOutTokens,
        peakRereadTurns: acc.peakRereadTurns,
        rereadCost,
        ...(acc.unpricedCalls > 0 ? { unpricedCalls: acc.unpricedCalls } : {}),
        sizeBuckets: [acc.buckets[0], acc.buckets[1], acc.buckets[2], acc.buckets[3]],
        ...(topCalls.length > 0 ? { topCalls } : {}),
      }
    })
    .sort(compareItemsByImpact)

  const totalRereadCost: number | null = pricingReliable
    ? (totalCalls === 0 ? 0 : hasAnyPricedCall ? totalPricedCost : null)
    : null

  // Single-day sessions carry only a 10-byte `day` tag; `byDay` is emitted strictly for multi-day tool activity.
  let singleDay: string | undefined
  let byDay: Record<string, PersistedSessionToolAttributionDay> | undefined
  const activeDayKeys = [...byDayAcc.keys()]
    .filter((d) => {
      const acc = byDayAcc.get(d)!
      return acc.totalCalls > 0 || acc.rereadTokens > 0 || acc.byTool.size > 0
    })
    .sort()
  if (activeDayKeys.length === 1) {
    singleDay = activeDayKeys[0]
  } else if (activeDayKeys.length > 1) {
    const keptDays = activeDayKeys.length > MAX_PERSISTED_TOOL_ATTRIBUTION_DAYS
      ? activeDayKeys.slice(activeDayKeys.length - MAX_PERSISTED_TOOL_ATTRIBUTION_DAYS)
      : activeDayKeys
    const outDays: Record<string, PersistedSessionToolAttributionDay> = {}
    for (const dayKey of keptDays) {
      const acc = byDayAcc.get(dayKey)!
      const tools: PersistedToolAttributionEntry[] = [...acc.byTool.values()]
        .filter(t => t.calls > 0 || t.rereadTokens > 0)
        .map((t): PersistedToolAttributionEntry => {
          const schemaTokens = schemaByTool.get(t.meta.toolName)
          return {
            toolName: t.meta.toolName,
            sourceKind: t.meta.sourceKind,
            sourceId: t.meta.sourceId,
            sourceName: t.meta.sourceName,
            ...(t.meta.serverName !== undefined ? { serverName: t.meta.serverName } : {}),
            calls: t.calls,
            ...(schemaTokens !== undefined && schemaTokens > 0 ? { schemaTokens } : {}),
            totalOutTokens: t.totalOutTokens,
            peakOutTokens: t.peakOutTokens,
            retainedTurnsSum: t.retainedTurnsSum,
            peakRetainedTurns: t.peakRetainedTurns,
            rereadTokens: t.rereadTokens,
            peakRereadTokens: t.peakRereadTokens,
            peakRereadOutTokens: t.peakRereadOutTokens,
            peakRereadTurns: t.peakRereadTurns,
            rereadCost: t.hasPricedCost ? t.pricedCostSum : null,
            sizeBuckets: [t.buckets[0], t.buckets[1], t.buckets[2], t.buckets[3]],
          }
        })
        .sort(compareItemsByImpact)
        .slice(0, MAX_PERSISTED_TOOL_ATTRIBUTIONS)
      outDays[dayKey] = {
        totalCalls: acc.totalCalls,
        totalOutTokens: acc.totalOutTokens,
        rereadTokens: acc.rereadTokens,
        rereadCost: pricingReliable ? (acc.hasPricedCost ? acc.pricedCostSum : null) : null,
        tools,
      }
    }
    byDay = outDays
  } else if (observedDays.size === 1) {
    singleDay = [...observedDays][0]
  } else if (totalCalls === 0 && cleanFallbackDay !== undefined) {
    singleDay = cleanFallbackDay
  }

  return {
    totalCalls,
    totalOutTokens,
    rereadTokens: totalRereadTokens,
    rereadCost: totalRereadCost,
    ...(schemaTokensBySource !== undefined ? { schemaTokensBySource } : {}),
    items,
    ...(singleDay !== undefined ? { day: singleDay } : {}),
    ...(byDay !== undefined ? { byDay } : {}),
  }
}

function sanitizeSchemaBySourceRecord(raw: unknown): Record<string, number> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const out: Record<string, number> = {}
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    const cleanKey = sanitizeSingleLine(key, MAX_MCP_SERVER_NAME_CHARS + 8)
    const isValidSourceKey = cleanKey === 'builtin'
      || cleanKey === 'plugin'
      || cleanKey === 'mcp'
      || cleanKey.startsWith('mcp:')
    const tokens = nonNegInt(val)
    if (isValidSourceKey && tokens > 0) {
      out[cleanKey] = tokens
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function serializePersistedToolEntries(
  entries: readonly (ToolAttributionItem | PersistedToolAttributionEntry)[],
  allowZeroCalls: boolean,
): PersistedToolAttributionEntry[] {
  return entries
    .slice()
    .sort(compareItemsByImpact)
    .slice(0, MAX_PERSISTED_TOOL_ATTRIBUTIONS)
    .map((item) => {
      const meta = buildToolSourceMeta(item.toolName)
      const rereadCost = item.rereadCost !== null ? finiteNonNeg(item.rereadCost) : null
      const calls = allowZeroCalls ? nonNegInt(item.calls) : Math.max(1, nonNegInt(item.calls))
      return {
        toolName: meta.toolName,
        sourceKind: meta.sourceKind,
        sourceId: meta.sourceId,
        sourceName: meta.sourceName,
        ...(meta.serverName !== undefined ? { serverName: meta.serverName } : {}),
        calls,
        ...(item.schemaTokens !== undefined && item.schemaTokens > 0
          ? { schemaTokens: nonNegInt(item.schemaTokens) }
          : {}),
        totalOutTokens: nonNegInt(item.totalOutTokens),
        peakOutTokens: nonNegInt(item.peakOutTokens),
        retainedTurnsSum: nonNegInt(item.retainedTurnsSum),
        ...(item.peakRetainedTurns !== undefined ? { peakRetainedTurns: nonNegInt(item.peakRetainedTurns) } : {}),
        rereadTokens: nonNegInt(item.rereadTokens),
        ...(item.peakRereadTokens !== undefined ? { peakRereadTokens: nonNegInt(item.peakRereadTokens) } : {}),
        ...(item.peakRereadOutTokens !== undefined ? { peakRereadOutTokens: nonNegInt(item.peakRereadOutTokens) } : {}),
        ...(item.peakRereadTurns !== undefined ? { peakRereadTurns: nonNegInt(item.peakRereadTurns) } : {}),
        rereadCost,
        sizeBuckets: [
          nonNegInt(item.sizeBuckets[0]),
          nonNegInt(item.sizeBuckets[1]),
          nonNegInt(item.sizeBuckets[2]),
          nonNegInt(item.sizeBuckets[3]),
        ],
      }
    })
}

/**
 * Convert a session snapshot's tool attribution into a compact scalar rollup summary
 * (capped at {@link MAX_PERSISTED_TOOL_ATTRIBUTIONS}; physically omits `topCalls` and any raw payloads).
 * @param snapshot - single-session tool attribution snapshot.
 * @returns persisted summary suitable for `sessions.json` / `rollup.json`, or `undefined` when absent.
 */
export function toPersistedToolAttribution(
  snapshot: SessionToolAttributionSnapshot | undefined,
): PersistedSessionToolAttribution | undefined {
  if (snapshot === undefined) return undefined
  const schemaTokensBySource = sanitizeSchemaBySourceRecord(snapshot.schemaTokensBySource)
  const tools = serializePersistedToolEntries(snapshot.items, false)
  const rereadCost = snapshot.rereadCost !== null ? finiteNonNeg(snapshot.rereadCost) : null
  const day = sanitizeDayKey(snapshot.day)
  let byDay: Record<string, PersistedSessionToolAttributionDay> | undefined
  if (snapshot.byDay !== undefined) {
    const sortedKeys = Object.keys(snapshot.byDay)
      .map(sanitizeDayKey)
      .filter((k): k is string => k !== undefined)
      .sort()
    const keptKeys = sortedKeys.length > MAX_PERSISTED_TOOL_ATTRIBUTION_DAYS
      ? sortedKeys.slice(sortedKeys.length - MAX_PERSISTED_TOOL_ATTRIBUTION_DAYS)
      : sortedKeys
    const cleanDays: Record<string, PersistedSessionToolAttributionDay> = {}
    for (const k of keptKeys) {
      const slice = snapshot.byDay[k]
      if (slice === undefined) continue
      const sliceTools = serializePersistedToolEntries(slice.tools, true)
        .filter(t => t.calls > 0 || t.rereadTokens > 0)
      const sliceCalls = nonNegInt(slice.totalCalls)
      const sliceReread = nonNegInt(slice.rereadTokens)
      if (sliceCalls === 0 && sliceReread === 0 && sliceTools.length === 0) continue
      cleanDays[k] = {
        totalCalls: sliceCalls,
        totalOutTokens: nonNegInt(slice.totalOutTokens),
        rereadTokens: sliceReread,
        rereadCost: slice.rereadCost !== null ? finiteNonNeg(slice.rereadCost) : null,
        tools: sliceTools,
      }
    }
    if (Object.keys(cleanDays).length > 1) {
      byDay = cleanDays
    }
  }
  return {
    totalCalls: nonNegInt(snapshot.totalCalls),
    totalOutTokens: nonNegInt(snapshot.totalOutTokens),
    rereadTokens: nonNegInt(snapshot.rereadTokens),
    rereadCost,
    ...(schemaTokensBySource !== undefined ? { schemaTokensBySource } : {}),
    tools,
    ...(byDay !== undefined ? { byDay } : day !== undefined ? { day } : {}),
  }
}

function coercePersistedToolEntries(rawList: unknown[], allowZeroCalls: boolean): PersistedToolAttributionEntry[] {
  const optNonNegInt = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined
  const tools: PersistedToolAttributionEntry[] = []
  for (const item of rawList) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    if (typeof rec['toolName'] !== 'string' || rec['toolName'].trim() === '') continue
    const derived = buildToolSourceMeta(rec['toolName'])
    const explicitKind = sanitizeSourceKind(rec['sourceKind']) ?? derived.sourceKind
    const serverName = explicitKind === 'mcp'
      ? (sanitizeSingleLine(typeof rec['serverName'] === 'string' ? rec['serverName'] : (derived.serverName ?? ''), MAX_MCP_SERVER_NAME_CHARS) || undefined)
      : undefined
    const sourceId = explicitKind === 'mcp'
      ? (serverName !== undefined ? `mcp:${serverName}` : derived.sourceId)
      : explicitKind
    const sourceName = explicitKind === 'mcp'
      ? (serverName !== undefined ? `MCP · ${serverName}` : derived.sourceName)
      : explicitKind

    const calls = nonNegInt(rec['calls'])
    const rereadTokens = nonNegInt(rec['rereadTokens'])
    if (allowZeroCalls ? (calls <= 0 && rereadTokens <= 0) : calls <= 0) continue
    const rawBuckets = Array.isArray(rec['sizeBuckets']) ? rec['sizeBuckets'] : []
    if (rawBuckets.length !== 4) continue
    const entryCost = rec['rereadCost'] === null ? null : finiteNonNeg(rec['rereadCost'])
    if (rec['rereadCost'] !== null && entryCost === null) continue
    const schemaTokens = nonNegInt(rec['schemaTokens'])
    const peakRetainedTurns = optNonNegInt(rec['peakRetainedTurns'])
    const peakRereadTokens = optNonNegInt(rec['peakRereadTokens'])
    const peakRereadOutTokens = optNonNegInt(rec['peakRereadOutTokens'])
    const peakRereadTurns = optNonNegInt(rec['peakRereadTurns'])

    tools.push({
      toolName: derived.toolName,
      sourceKind: explicitKind,
      sourceId,
      sourceName,
      ...(serverName !== undefined ? { serverName } : {}),
      calls,
      ...(schemaTokens > 0 ? { schemaTokens } : {}),
      totalOutTokens: nonNegInt(rec['totalOutTokens']),
      peakOutTokens: nonNegInt(rec['peakOutTokens']),
      retainedTurnsSum: nonNegInt(rec['retainedTurnsSum']),
      ...(peakRetainedTurns !== undefined ? { peakRetainedTurns } : {}),
      rereadTokens,
      ...(peakRereadTokens !== undefined ? { peakRereadTokens } : {}),
      ...(peakRereadOutTokens !== undefined ? { peakRereadOutTokens } : {}),
      ...(peakRereadTurns !== undefined ? { peakRereadTurns } : {}),
      rereadCost: entryCost,
      sizeBuckets: [
        nonNegInt(rawBuckets[0]),
        nonNegInt(rawBuckets[1]),
        nonNegInt(rawBuckets[2]),
        nonNegInt(rawBuckets[3]),
      ],
    })
    if (tools.length >= MAX_PERSISTED_TOOL_ATTRIBUTIONS) break
  }
  return tools
}

function coercePersistedByDay(
  raw: unknown,
): Record<string, PersistedSessionToolAttributionDay> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const entries = Object.entries(raw as Record<string, unknown>)
    .map(([k, v]) => [sanitizeDayKey(k), v] as const)
    .filter((pair): pair is readonly [string, unknown] => pair[0] !== undefined)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const kept = entries.length > MAX_PERSISTED_TOOL_ATTRIBUTION_DAYS
    ? entries.slice(entries.length - MAX_PERSISTED_TOOL_ATTRIBUTION_DAYS)
    : entries
  const out: Record<string, PersistedSessionToolAttributionDay> = {}
  for (const [dayKey, val] of kept) {
    if (typeof val !== 'object' || val === null || Array.isArray(val)) continue
    const rec = val as Record<string, unknown>
    if (!Array.isArray(rec['tools'])) continue
    if (typeof rec['totalCalls'] !== 'number' || !Number.isFinite(rec['totalCalls']) || rec['totalCalls'] < 0) continue
    if (typeof rec['totalOutTokens'] !== 'number' || !Number.isFinite(rec['totalOutTokens']) || rec['totalOutTokens'] < 0) continue
    if (typeof rec['rereadTokens'] !== 'number' || !Number.isFinite(rec['rereadTokens']) || rec['rereadTokens'] < 0) continue
    const sliceCost = rec['rereadCost'] === null ? null : finiteNonNeg(rec['rereadCost'])
    if (rec['rereadCost'] !== null && sliceCost === null) continue
    const tools = coercePersistedToolEntries(rec['tools'], true)
    out[dayKey] = {
      totalCalls: nonNegInt(rec['totalCalls']),
      totalOutTokens: nonNegInt(rec['totalOutTokens']),
      rereadTokens: nonNegInt(rec['rereadTokens']),
      rereadCost: sliceCost,
      tools,
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Validate and strip any unknown or sensitive keys from an untrusted persisted
 * `toolAttribution` rollup object read from disk.
 * @param value - unknown candidate parsed from `sessions.json` or `rollup.json`.
 * @returns sanitized persisted attribution object, or `undefined` when absent/invalid.
 */
export function coercePersistedToolAttribution(value: unknown): PersistedSessionToolAttribution | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (!Array.isArray(raw['tools'])) return undefined
  if (typeof raw['totalCalls'] !== 'number' || !Number.isFinite(raw['totalCalls']) || raw['totalCalls'] < 0) return undefined
  if (typeof raw['totalOutTokens'] !== 'number' || !Number.isFinite(raw['totalOutTokens']) || raw['totalOutTokens'] < 0) return undefined
  if (typeof raw['rereadTokens'] !== 'number' || !Number.isFinite(raw['rereadTokens']) || raw['rereadTokens'] < 0) return undefined
  const rereadCost = raw['rereadCost'] === null
    ? null
    : finiteNonNeg(raw['rereadCost'])
  if (raw['rereadCost'] !== null && rereadCost === null) return undefined

  const tools = coercePersistedToolEntries(raw['tools'], false)
  const schemaTokensBySource = sanitizeSchemaBySourceRecord(raw['schemaTokensBySource'])
  const day = sanitizeDayKey(raw['day'])
  const byDay = coercePersistedByDay(raw['byDay'])
  return {
    totalCalls: nonNegInt(raw['totalCalls']),
    totalOutTokens: nonNegInt(raw['totalOutTokens']),
    rereadTokens: nonNegInt(raw['rereadTokens']),
    rereadCost,
    ...(schemaTokensBySource !== undefined ? { schemaTokensBySource } : {}),
    tools,
    ...(byDay !== undefined ? { byDay } : day !== undefined ? { day } : {}),
  }
}

function sameSchemaBySource(
  left: Readonly<Record<string, number>> | undefined,
  right: Readonly<Record<string, number>> | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right
  const lKeys = Object.keys(left)
  const rKeys = Object.keys(right)
  if (lKeys.length !== rKeys.length) return false
  return lKeys.every(k => left[k] === right[k])
}

function samePersistedToolEntries(
  left: readonly PersistedToolAttributionEntry[],
  right: readonly PersistedToolAttributionEntry[],
): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!
    const b = right[i]!
    if (
      a.toolName !== b.toolName
      || a.sourceKind !== b.sourceKind
      || a.sourceId !== b.sourceId
      || a.sourceName !== b.sourceName
      || a.serverName !== b.serverName
      || a.calls !== b.calls
      || a.schemaTokens !== b.schemaTokens
      || a.totalOutTokens !== b.totalOutTokens
      || a.peakOutTokens !== b.peakOutTokens
      || a.retainedTurnsSum !== b.retainedTurnsSum
      || a.peakRetainedTurns !== b.peakRetainedTurns
      || a.rereadTokens !== b.rereadTokens
      || a.peakRereadTokens !== b.peakRereadTokens
      || a.peakRereadOutTokens !== b.peakRereadOutTokens
      || a.peakRereadTurns !== b.peakRereadTurns
      || a.rereadCost !== b.rereadCost
      || a.sizeBuckets[0] !== b.sizeBuckets[0]
      || a.sizeBuckets[1] !== b.sizeBuckets[1]
      || a.sizeBuckets[2] !== b.sizeBuckets[2]
      || a.sizeBuckets[3] !== b.sizeBuckets[3]
    ) {
      return false
    }
  }
  return true
}

function samePersistedByDay(
  left: Readonly<Record<string, PersistedSessionToolAttributionDay>> | undefined,
  right: Readonly<Record<string, PersistedSessionToolAttributionDay>> | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right
  const lKeys = Object.keys(left)
  const rKeys = Object.keys(right)
  if (lKeys.length !== rKeys.length) return false
  for (const key of lKeys) {
    const a = left[key]
    const b = right[key]
    if (a === undefined || b === undefined) return false
    if (
      a.totalCalls !== b.totalCalls
      || a.totalOutTokens !== b.totalOutTokens
      || a.rereadTokens !== b.rereadTokens
      || a.rereadCost !== b.rereadCost
      || !samePersistedToolEntries(a.tools, b.tools)
    ) {
      return false
    }
  }
  return true
}

/**
 * Deep value comparison of two optional {@link PersistedSessionToolAttribution} summaries
 * used by incremental backfill and `SessionMetaStore` deduplication.
 */
export function samePersistedToolAttribution(
  left: PersistedSessionToolAttribution | undefined,
  right: PersistedSessionToolAttribution | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right
  if (
    left.totalCalls !== right.totalCalls
    || left.totalOutTokens !== right.totalOutTokens
    || left.rereadTokens !== right.rereadTokens
    || left.rereadCost !== right.rereadCost
    || left.day !== right.day
    || !sameSchemaBySource(left.schemaTokensBySource, right.schemaTokensBySource)
    || !samePersistedByDay(left.byDay, right.byDay)
    || !samePersistedToolEntries(left.tools, right.tools)
  ) {
    return false
  }
  return true
}

function convertCurrency(
  amount: number,
  fromCurrency: DisplayCurrency,
  toCurrency: DisplayCurrency,
  usdExchangeRate: number,
): number {
  if (fromCurrency === toCurrency) return amount
  if (!(usdExchangeRate > 0) || !Number.isFinite(usdExchangeRate)) return amount
  return fromCurrency === 'USD' ? amount * usdExchangeRate : amount / usdExchangeRate
}

interface ScopedSessionToolAttribution {
  totalCalls: number
  totalOutTokens: number
  rereadTokens: number
  rereadCost: number | null
  tools: readonly PersistedToolAttributionEntry[]
}

function resolveSessionAttributionForRange(
  ta: PersistedSessionToolAttribution,
  from?: string,
  to?: string,
): ScopedSessionToolAttribution | null {
  if (from === undefined && to === undefined) {
    return ta
  }
  if (ta.byDay !== undefined) {
    const allDayKeys = Object.keys(ta.byDay)
    if (allDayKeys.length > 0 && allDayKeys.every(d => dayInRange(d, from, to))) {
      // Every recorded day lies inside the filter window: preserve full-session peaks losslessly.
      return ta
    }
    let totalCalls = 0
    let totalOutTokens = 0
    let rereadTokens = 0
    let pricedCostSum = 0
    let hasPricedCost = false
    const byTool = new Map<string, {
      entry: PersistedToolAttributionEntry
      pricedCostSum: number
      hasPricedCost: boolean
      buckets: [number, number, number, number]
    }>()

    for (const [d, slice] of Object.entries(ta.byDay)) {
      if (!dayInRange(d, from, to)) continue
      totalCalls += slice.totalCalls
      totalOutTokens += slice.totalOutTokens
      rereadTokens += slice.rereadTokens
      if (slice.rereadCost !== null) {
        pricedCostSum += slice.rereadCost
        hasPricedCost = true
      }
      for (const tool of slice.tools) {
        const existing = byTool.get(tool.toolName)
        if (existing === undefined) {
          byTool.set(tool.toolName, {
            entry: {
              ...tool,
              sizeBuckets: [
                tool.sizeBuckets[0],
                tool.sizeBuckets[1],
                tool.sizeBuckets[2],
                tool.sizeBuckets[3],
              ],
            },
            pricedCostSum: tool.rereadCost ?? 0,
            hasPricedCost: tool.rereadCost !== null,
            buckets: [
              tool.sizeBuckets[0],
              tool.sizeBuckets[1],
              tool.sizeBuckets[2],
              tool.sizeBuckets[3],
            ],
          })
        } else {
          const target = existing.entry
          target.calls += tool.calls
          if (tool.schemaTokens !== undefined && tool.schemaTokens > (target.schemaTokens ?? 0)) {
            target.schemaTokens = tool.schemaTokens
          }
          target.totalOutTokens += tool.totalOutTokens
          if (tool.peakOutTokens > target.peakOutTokens) target.peakOutTokens = tool.peakOutTokens
          target.retainedTurnsSum += tool.retainedTurnsSum
          if (tool.peakRetainedTurns !== undefined && (target.peakRetainedTurns === undefined || tool.peakRetainedTurns > target.peakRetainedTurns)) {
            target.peakRetainedTurns = tool.peakRetainedTurns
          }
          target.rereadTokens += tool.rereadTokens
          if (tool.peakRereadTokens !== undefined && (
            target.peakRereadTokens === undefined
            || tool.peakRereadTokens > target.peakRereadTokens
            || (tool.peakRereadTokens === target.peakRereadTokens && (tool.peakRereadOutTokens ?? 0) > (target.peakRereadOutTokens ?? 0))
          )) {
            target.peakRereadTokens = tool.peakRereadTokens
            if (tool.peakRereadOutTokens !== undefined) {
              target.peakRereadOutTokens = tool.peakRereadOutTokens
            } else {
              delete target.peakRereadOutTokens
            }
            if (tool.peakRereadTurns !== undefined) {
              target.peakRereadTurns = tool.peakRereadTurns
            } else {
              delete target.peakRereadTurns
            }
          }
          existing.buckets[0] += tool.sizeBuckets[0]
          existing.buckets[1] += tool.sizeBuckets[1]
          existing.buckets[2] += tool.sizeBuckets[2]
          existing.buckets[3] += tool.sizeBuckets[3]
          if (tool.rereadCost !== null) {
            existing.pricedCostSum += tool.rereadCost
            existing.hasPricedCost = true
          }
        }
      }
    }

    const tools: PersistedToolAttributionEntry[] = [...byTool.values()]
      .filter(acc => acc.entry.calls > 0 || acc.entry.rereadTokens > 0)
      .map((acc): PersistedToolAttributionEntry => ({
        ...acc.entry,
        rereadCost: acc.hasPricedCost ? acc.pricedCostSum : null,
        sizeBuckets: [acc.buckets[0], acc.buckets[1], acc.buckets[2], acc.buckets[3]],
      }))
      .sort(compareItemsByImpact)

    if (tools.length === 0 && totalCalls === 0 && rereadTokens === 0) return null
    return {
      totalCalls,
      totalOutTokens,
      rereadTokens,
      rereadCost: hasPricedCost ? pricedCostSum : null,
      tools,
    }
  }
  if (ta.day !== undefined) {
    return dayInRange(ta.day, from, to) ? ta : null
  }
  // Legacy summary without `day`/`byDay`: fall back to full summary until backfilled.
  return ta
}

/**
 * Aggregate persisted per-session tool attribution summaries across all scanned sessions
 * in the active filter window, normalizing costs into `displayCurrency` without mixing raw currencies.
 * When `from`/`to` is specified, multi-day sessions contribute only their slices within `[from, to]`.
 * @param allSessionRows - unscoped/filtered root session rows carrying optional `contextHealth`.
 * @param options - active display currency, USD/CNY rate, and optional inclusive `YYYY-MM-DD` bounds.
 * @returns global overview, or `undefined` when no scanned sessions carry `toolAttribution` yet.
 */
export function buildGlobalToolAttributionOverview(
  allSessionRows: readonly SessionUsageRow[],
  options: {
    displayCurrency: DisplayCurrency
    usdExchangeRate: number
    from?: string
    to?: string
  },
): GlobalToolAttributionOverview | undefined {
  let hasAnyAttribution = false
  let scannedSessionsWithTools = 0
  let globalCalls = 0
  let globalOutTokens = 0
  let globalRereadTokens = 0
  let globalPricedCost = 0
  let hasGlobalPricedCost = false
  let hasAnyPricedSession = false
  let globalUnpricedCalls = 0

  interface GlobalToolAcc {
    toolName: string
    sourceKind: ToolDefGroupKind
    sourceId: string
    sourceName: string
    serverName?: string
    calls: number
    schemaTokens?: number
    schemaTokensLastTime: number
    totalOutTokens: number
    peakOutTokens: number
    retainedTurnsSum: number
    peakRetainedTurns?: number
    rereadTokens: number
    peakRereadTokens?: number
    peakRereadOutTokens?: number
    peakRereadTurns?: number
    pricedCostSum: number
    hasPricedCost: boolean
    unpricedCalls: number
    buckets: [number, number, number, number]
    sessions: ToolAttributionSessionRef[]
  }

  interface GlobalSourceSessionsAcc {
    bySession: Map<string, {
      sessionId: string
      title?: string
      calls: number
      rereadTokens: number
      peakRereadTokens?: number
      pricedCostSum: number
      hasPricedCost: boolean
    }>
  }

  const byTool = new Map<string, GlobalToolAcc>()
  const bySourceSessions = new Map<string, GlobalSourceSessionsAcc>()
  const latestSchemaBySource = new Map<string, { tokens: number; time: number }>()

  for (const row of allSessionRows) {
    const ch = row.contextHealth
    const ta = ch?.toolAttribution
    if (ch === undefined || ta === undefined) continue
    hasAnyAttribution = true

    const scopedTa = resolveSessionAttributionForRange(ta, options.from, options.to)
    if (scopedTa === null) continue

    if (ta.schemaTokensBySource !== undefined) {
      for (const [sourceId, tokens] of Object.entries(ta.schemaTokensBySource)) {
        if (tokens <= 0) continue
        const prev = latestSchemaBySource.get(sourceId)
        if (prev === undefined || row.lastTime > prev.time || (row.lastTime === prev.time && tokens > prev.tokens)) {
          latestSchemaBySource.set(sourceId, { tokens, time: row.lastTime })
        }
      }
    }

    const rowPricingReliable = ch.pricingReliable !== false && ch.currency !== null
    const rowCurrency: DisplayCurrency | null = rowPricingReliable
      ? (ch.currency ?? options.displayCurrency)
      : null
    if (rowCurrency !== null) hasAnyPricedSession = true

    if (scopedTa.tools.length === 0 && scopedTa.totalCalls === 0 && scopedTa.rereadTokens === 0) continue
    scannedSessionsWithTools += 1

    const rowTitle = typeof row.title === 'string'
      ? (sanitizeSingleLine(row.title, MAX_SESSION_TITLE_CHARS) || undefined)
      : undefined

    globalCalls += scopedTa.totalCalls
    globalOutTokens += scopedTa.totalOutTokens
    globalRereadTokens += scopedTa.rereadTokens
    if (rowCurrency !== null && scopedTa.rereadCost !== null) {
      globalPricedCost += convertCurrency(scopedTa.rereadCost, rowCurrency, options.displayCurrency, options.usdExchangeRate)
      hasGlobalPricedCost = true
    } else if (scopedTa.totalCalls > 0) {
      globalUnpricedCalls += scopedTa.totalCalls
    }

    for (const entry of scopedTa.tools) {
      let acc = byTool.get(entry.toolName)
      if (acc === undefined) {
        acc = {
          toolName: entry.toolName,
          sourceKind: entry.sourceKind,
          sourceId: entry.sourceId,
          sourceName: entry.sourceName,
          ...(entry.serverName !== undefined ? { serverName: entry.serverName } : {}),
          calls: 0,
          schemaTokensLastTime: -1,
          totalOutTokens: 0,
          peakOutTokens: 0,
          retainedTurnsSum: 0,
          rereadTokens: 0,
          pricedCostSum: 0,
          hasPricedCost: false,
          unpricedCalls: 0,
          buckets: [0, 0, 0, 0],
          sessions: [],
        }
        byTool.set(entry.toolName, acc)
      }

      if (entry.schemaTokens !== undefined && entry.schemaTokens > 0) {
        if (
          acc.schemaTokens === undefined
          || row.lastTime > acc.schemaTokensLastTime
          || (row.lastTime === acc.schemaTokensLastTime && entry.schemaTokens > acc.schemaTokens)
        ) {
          acc.schemaTokens = entry.schemaTokens
          acc.schemaTokensLastTime = row.lastTime
        }
      }

      const entryCost: number | null = rowCurrency !== null && entry.rereadCost !== null
        ? convertCurrency(entry.rereadCost, rowCurrency, options.displayCurrency, options.usdExchangeRate)
        : null

      acc.calls += entry.calls
      acc.totalOutTokens += entry.totalOutTokens
      if (entry.peakOutTokens > acc.peakOutTokens) acc.peakOutTokens = entry.peakOutTokens
      acc.retainedTurnsSum += entry.retainedTurnsSum
      if (entry.peakRetainedTurns !== undefined && (acc.peakRetainedTurns === undefined || entry.peakRetainedTurns > acc.peakRetainedTurns)) {
        acc.peakRetainedTurns = entry.peakRetainedTurns
      }
      acc.rereadTokens += entry.rereadTokens
      if (entry.peakRereadTokens !== undefined && (
        acc.peakRereadTokens === undefined
        || entry.peakRereadTokens > acc.peakRereadTokens
        || (entry.peakRereadTokens === acc.peakRereadTokens && (entry.peakRereadOutTokens ?? 0) > (acc.peakRereadOutTokens ?? 0))
      )) {
        acc.peakRereadTokens = entry.peakRereadTokens
        if (entry.peakRereadOutTokens !== undefined) {
          acc.peakRereadOutTokens = entry.peakRereadOutTokens
        } else {
          delete acc.peakRereadOutTokens
        }
        if (entry.peakRereadTurns !== undefined) {
          acc.peakRereadTurns = entry.peakRereadTurns
        } else {
          delete acc.peakRereadTurns
        }
      }
      acc.buckets[0] += entry.sizeBuckets[0]
      acc.buckets[1] += entry.sizeBuckets[1]
      acc.buckets[2] += entry.sizeBuckets[2]
      acc.buckets[3] += entry.sizeBuckets[3]

      if (entryCost !== null) {
        acc.pricedCostSum += entryCost
        acc.hasPricedCost = true
      } else {
        acc.unpricedCalls += entry.calls
      }

      acc.sessions.push({
        sessionId: row.sessionId,
        ...(rowTitle !== undefined ? { title: rowTitle } : {}),
        calls: entry.calls,
        rereadTokens: entry.rereadTokens,
        ...(entry.peakRereadTokens !== undefined ? { peakRereadTokens: entry.peakRereadTokens } : {}),
        rereadCost: entryCost,
      })

      let sourceAcc = bySourceSessions.get(entry.sourceId)
      if (sourceAcc === undefined) {
        sourceAcc = { bySession: new Map() }
        bySourceSessions.set(entry.sourceId, sourceAcc)
      }
      const prevSess = sourceAcc.bySession.get(row.sessionId)
      if (prevSess === undefined) {
        sourceAcc.bySession.set(row.sessionId, {
          sessionId: row.sessionId,
          ...(rowTitle !== undefined ? { title: rowTitle } : {}),
          calls: entry.calls,
          rereadTokens: entry.rereadTokens,
          ...(entry.peakRereadTokens !== undefined ? { peakRereadTokens: entry.peakRereadTokens } : {}),
          pricedCostSum: entryCost ?? 0,
          hasPricedCost: entryCost !== null,
        })
      } else {
        prevSess.calls += entry.calls
        prevSess.rereadTokens += entry.rereadTokens
        if (entry.peakRereadTokens !== undefined && (prevSess.peakRereadTokens === undefined || entry.peakRereadTokens > prevSess.peakRereadTokens)) {
          prevSess.peakRereadTokens = entry.peakRereadTokens
        }
        if (entryCost !== null) {
          prevSess.pricedCostSum += entryCost
          prevSess.hasPricedCost = true
        }
      }
    }
  }

  if (!hasAnyAttribution) return undefined

  const items: ToolAttributionItem[] = [...byTool.values()]
    .map((acc): ToolAttributionItem => {
      const topSessions = acc.sessions
        .slice()
        .sort(compareSessionsByImpact)
        .slice(0, MAX_TOOL_ATTRIBUTION_TOP_REFS)
      return {
        toolName: acc.toolName,
        sourceKind: acc.sourceKind,
        sourceId: acc.sourceId,
        sourceName: acc.sourceName,
        ...(acc.serverName !== undefined ? { serverName: acc.serverName } : {}),
        calls: acc.calls,
        ...(acc.schemaTokens !== undefined && acc.schemaTokens > 0 ? { schemaTokens: acc.schemaTokens } : {}),
        totalOutTokens: acc.totalOutTokens,
        avgOutTokens: acc.calls > 0 ? Math.round(acc.totalOutTokens / acc.calls) : 0,
        peakOutTokens: acc.peakOutTokens,
        retainedTurnsSum: acc.retainedTurnsSum,
        avgRetainedTurns: acc.calls > 0 ? acc.retainedTurnsSum / acc.calls : 0,
        ...(acc.peakRetainedTurns !== undefined ? { peakRetainedTurns: acc.peakRetainedTurns } : {}),
        rereadTokens: acc.rereadTokens,
        ...(acc.peakRereadTokens !== undefined ? { peakRereadTokens: acc.peakRereadTokens } : {}),
        ...(acc.peakRereadOutTokens !== undefined ? { peakRereadOutTokens: acc.peakRereadOutTokens } : {}),
        ...(acc.peakRereadTurns !== undefined ? { peakRereadTurns: acc.peakRereadTurns } : {}),
        rereadCost: acc.hasPricedCost ? acc.pricedCostSum : null,
        ...(acc.unpricedCalls > 0 ? { unpricedCalls: acc.unpricedCalls } : {}),
        sizeBuckets: [acc.buckets[0], acc.buckets[1], acc.buckets[2], acc.buckets[3]],
        ...(topSessions.length > 0 ? { topSessions } : {}),
      }
    })
    .sort(compareItemsByImpact)

  const schemaTokensBySource: Record<string, number> = {}
  for (const [sourceId, info] of latestSchemaBySource) {
    if (info.tokens > 0) schemaTokensBySource[sourceId] = info.tokens
  }
  for (const item of items) {
    if (!latestSchemaBySource.has(item.sourceId) && item.schemaTokens !== undefined && item.schemaTokens > 0) {
      schemaTokensBySource[item.sourceId] = (schemaTokensBySource[item.sourceId] ?? 0) + item.schemaTokens
    }
  }

  const sourceTopSessions: Record<string, ToolAttributionSessionRef[]> = {}
  for (const [sourceId, sourceAcc] of bySourceSessions) {
    const refs: ToolAttributionSessionRef[] = [...sourceAcc.bySession.values()]
      .map((s): ToolAttributionSessionRef => ({
        sessionId: s.sessionId,
        ...(s.title !== undefined ? { title: s.title } : {}),
        calls: s.calls,
        rereadTokens: s.rereadTokens,
        ...(s.peakRereadTokens !== undefined ? { peakRereadTokens: s.peakRereadTokens } : {}),
        rereadCost: s.hasPricedCost ? s.pricedCostSum : null,
      }))
      .sort(compareSessionsByImpact)
      .slice(0, MAX_TOOL_ATTRIBUTION_TOP_REFS)
    if (refs.length > 0) sourceTopSessions[sourceId] = refs
  }

  return {
    currency: options.displayCurrency,
    scannedSessionsWithTools,
    totalCalls: globalCalls,
    totalOutTokens: globalOutTokens,
    rereadTokens: globalRereadTokens,
    rereadCost: hasGlobalPricedCost ? globalPricedCost : (globalCalls === 0 && hasAnyPricedSession ? 0 : null),
    unpricedCalls: globalUnpricedCalls,
    ...(Object.keys(schemaTokensBySource).length > 0 ? { schemaTokensBySource } : {}),
    items,
    ...(Object.keys(sourceTopSessions).length > 0 ? { sourceTopSessions } : {}),
  }
}
