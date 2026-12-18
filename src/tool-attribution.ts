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
  MAX_PERSISTED_TOOL_ATTRIBUTIONS,
  MAX_TOOL_ATTRIBUTION_TOP_REFS,
  TOOL_ATTRIBUTION_BUCKET_LIMITS,
} from './wire.ts'

const MAX_SESSION_TITLE_CHARS = 80
const MAX_CALL_ID_CHARS = 128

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

function compareItemsByImpact(left: Pick<ToolAttributionItem, 'rereadCost' | 'rereadTokens' | 'totalOutTokens' | 'toolName'>, right: Pick<ToolAttributionItem, 'rereadCost' | 'rereadTokens' | 'totalOutTokens' | 'toolName'>): number {
  const lCost = left.rereadCost ?? -1
  const rCost = right.rereadCost ?? -1
  if (rCost !== lCost) return rCost - lCost
  if (right.rereadTokens !== left.rereadTokens) return right.rereadTokens - left.rereadTokens
  if (right.totalOutTokens !== left.totalOutTokens) return right.totalOutTokens - left.totalOutTokens
  return left.toolName < right.toolName ? -1 : left.toolName > right.toolName ? 1 : 0
}

function compareCallsByImpact(left: ToolAttributionCallRef, right: ToolAttributionCallRef): number {
  const lCost = left.rereadCost ?? -1
  const rCost = right.rereadCost ?? -1
  if (rCost !== lCost) return rCost - lCost
  if (right.rereadTokens !== left.rereadTokens) return right.rereadTokens - left.rereadTokens
  if (right.outTokens !== left.outTokens) return right.outTokens - left.outTokens
  return left.turnNumber - right.turnNumber || (left.seq ?? 0) - (right.seq ?? 0)
}

function compareSessionsByImpact(left: ToolAttributionSessionRef, right: ToolAttributionSessionRef): number {
  const lCost = left.rereadCost ?? -1
  const rCost = right.rereadCost ?? -1
  if (rCost !== lCost) return rCost - lCost
  if (right.rereadTokens !== left.rereadTokens) return right.rereadTokens - left.rereadTokens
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
 * Evaluates every span in O(1) via prefix sums over resolved per-step cache-read prices.
 * @param input - extracted facts, normalized schema breakdown, and step cache-read rate lookup.
 * @returns sanitized session tool attribution snapshot.
 */
export function buildSessionToolAttribution(input: {
  facts: ExtractedToolAttributionFacts
  pricingReliable: boolean
  resolveStepCacheReadPerM: (step: RawToolAttributionStepFact, stepIndex: number) => number | null
  toolsBreakdown?: ToolsDefBreakdown
  nodeTokensBySeq?: ReadonlyMap<number, number>
}): SessionToolAttributionSnapshot {
  const { facts, pricingReliable, resolveStepCacheReadPerM, toolsBreakdown, nodeTokensBySeq } = input
  const nSteps = facts.mainSteps.length
  const cumRatePerM = new Float64Array(nSteps + 1)
  const unpricedPrefix = new Int32Array(nSteps + 1)

  for (let i = 0; i < nSteps; i += 1) {
    const step = facts.mainSteps[i]!
    const rate = pricingReliable ? finiteNonNeg(resolveStepCacheReadPerM(step, i)) : null
    cumRatePerM[i + 1] = cumRatePerM[i]! + (rate ?? 0)
    unpricedPrefix[i + 1] = unpricedPrefix[i]! + (rate === null ? 1 : 0)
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

  const byTool = new Map<string, ToolAcc>()
  let totalCalls = 0
  let totalOutTokens = 0
  let totalRereadTokens = 0
  let totalPricedCost = 0
  let hasAnyPricedCall = false

  for (const call of facts.calls) {
    const meta = buildToolSourceMeta(call.toolName)
    const firstSpan = call.spans[0]
    const wasPrunedAny = call.spans.some(s => s.wasPruned === true)
    const officialInitialTokens = !wasPrunedAny && firstSpan?.nodeSeq !== undefined
      ? nodeTokensBySeq?.get(firstSpan.nodeSeq)
      : undefined
    const outTokens = nonNegInt(officialInitialTokens ?? call.rawOutTokens)

    let callRetainedTurns = 0
    let callRereadTokens = 0
    let callPricedCost = 0
    let callPriced = pricingReliable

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

  return {
    totalCalls,
    totalOutTokens,
    rereadTokens: totalRereadTokens,
    rereadCost: totalRereadCost,
    ...(schemaTokensBySource !== undefined ? { schemaTokensBySource } : {}),
    items,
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
  const tools: PersistedToolAttributionEntry[] = snapshot.items
    .slice()
    .sort(compareItemsByImpact)
    .slice(0, MAX_PERSISTED_TOOL_ATTRIBUTIONS)
    .map((item) => {
      const meta = buildToolSourceMeta(item.toolName)
      const rereadCost = item.rereadCost !== null ? finiteNonNeg(item.rereadCost) : null
      return {
        toolName: meta.toolName,
        sourceKind: meta.sourceKind,
        sourceId: meta.sourceId,
        sourceName: meta.sourceName,
        ...(meta.serverName !== undefined ? { serverName: meta.serverName } : {}),
        calls: Math.max(1, nonNegInt(item.calls)),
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
  const rereadCost = snapshot.rereadCost !== null ? finiteNonNeg(snapshot.rereadCost) : null
  return {
    totalCalls: nonNegInt(snapshot.totalCalls),
    totalOutTokens: nonNegInt(snapshot.totalOutTokens),
    rereadTokens: nonNegInt(snapshot.rereadTokens),
    rereadCost,
    ...(schemaTokensBySource !== undefined ? { schemaTokensBySource } : {}),
    tools,
  }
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

  const tools: PersistedToolAttributionEntry[] = []
  for (const item of raw['tools']) {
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
    if (calls <= 0) continue
    const rawBuckets = Array.isArray(rec['sizeBuckets']) ? rec['sizeBuckets'] : []
    if (rawBuckets.length !== 4) continue
    const entryCost = rec['rereadCost'] === null ? null : finiteNonNeg(rec['rereadCost'])
    if (rec['rereadCost'] !== null && entryCost === null) continue
    const schemaTokens = nonNegInt(rec['schemaTokens'])
    const optNonNegInt = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined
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
      rereadTokens: nonNegInt(rec['rereadTokens']),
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

  const schemaTokensBySource = sanitizeSchemaBySourceRecord(raw['schemaTokensBySource'])
  return {
    totalCalls: nonNegInt(raw['totalCalls']),
    totalOutTokens: nonNegInt(raw['totalOutTokens']),
    rereadTokens: nonNegInt(raw['rereadTokens']),
    rereadCost,
    ...(schemaTokensBySource !== undefined ? { schemaTokensBySource } : {}),
    tools,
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
    || !sameSchemaBySource(left.schemaTokensBySource, right.schemaTokensBySource)
    || left.tools.length !== right.tools.length
  ) {
    return false
  }
  for (let i = 0; i < left.tools.length; i += 1) {
    const a = left.tools[i]!
    const b = right.tools[i]!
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

/**
 * Aggregate persisted per-session tool attribution summaries across all scanned sessions
 * in the active filter window, normalizing costs into `displayCurrency` without mixing raw currencies.
 * @param allSessionRows - unscoped/filtered root session rows carrying optional `contextHealth`.
 * @param options - active display currency and USD/CNY rate.
 * @returns global overview, or `undefined` when no scanned sessions carry `toolAttribution` yet.
 */
export function buildGlobalToolAttributionOverview(
  allSessionRows: readonly SessionUsageRow[],
  options: {
    displayCurrency: DisplayCurrency
    usdExchangeRate: number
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

    if (ta.tools.length === 0 && ta.totalCalls === 0) continue
    scannedSessionsWithTools += 1

    const rowTitle = typeof row.title === 'string'
      ? (sanitizeSingleLine(row.title, MAX_SESSION_TITLE_CHARS) || undefined)
      : undefined

    globalCalls += ta.totalCalls
    globalOutTokens += ta.totalOutTokens
    globalRereadTokens += ta.rereadTokens
    if (rowCurrency !== null && ta.rereadCost !== null) {
      globalPricedCost += convertCurrency(ta.rereadCost, rowCurrency, options.displayCurrency, options.usdExchangeRate)
      hasGlobalPricedCost = true
    } else if (ta.totalCalls > 0) {
      globalUnpricedCalls += ta.totalCalls
    }

    for (const entry of ta.tools) {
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
        if (entry.peakRereadOutTokens !== undefined) acc.peakRereadOutTokens = entry.peakRereadOutTokens
        if (entry.peakRereadTurns !== undefined) acc.peakRereadTurns = entry.peakRereadTurns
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
    if (schemaTokensBySource[item.sourceId] === undefined && item.schemaTokens !== undefined && item.schemaTokens > 0) {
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
