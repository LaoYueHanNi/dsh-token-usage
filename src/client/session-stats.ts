/**
 * Pure session-scope helpers of the conversation view tab (browser half):
 * subagent-tree traversal over the runtime's session-list mirror
 * (parentId + origin), the whole-subtree projection aggregation for TTFT
 * and decode throughput, and the parent lookup the back control uses.
 * No runtime imports beyond types, so the view tab and its tests share one
 * implementation.
 *
 * @module token-usage/client/session-stats
 */

import type { SessionStatsProjection } from '@deepseek-ai/dsh-session-stats/client'
import type { ChildTiming, ChildUsageSummary, ExecutionTimingSummary, SideConversationIdentity, SubagentMode, SubagentRoster, UsageTotals } from '../wire.ts'

/** Structural mirror of DSH `TokenUsageProjection` (retained on `session.list`
 * summary rows in DSH 0.2.2+, unlike the summary-excluded `sessionStats`). */
export interface TokenUsageProjectionLike {
  uncachedInputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

/** Structural mirror of DSH `SubagentTimingProjection` (`active` is present
 * while a child subagent holds an open turn). */
export interface SubagentTimingProjectionLike {
  active?: {
    since: number
    through?: number | undefined
  } | undefined
  settledMs?: number | undefined
}

/** The session-summary shape this module reads (a structural slice of the
 * runtime's `SessionSummary` — parent linkage, origin, live running flag,
 * and the retained host-projection values). */
export interface SessionRowLike {
  parentId?: string | undefined
  /** Host origin tag (`'subagent'` or `'side'`; ordinary forks omit it). */
  origin?: string | undefined
  running?: boolean | undefined
  updatedAt?: number | undefined
  /** The mirror's retained `title` projection, when the session has one. */
  title?: string | undefined
  /** The host's `displayTitle` fallback chain: `title ?? label ?? id`. */
  displayTitle?: string | undefined
  projectionValues?: Readonly<Partial<{
    sessionStats?: SessionStatsProjection | undefined
    tokenUsage?: TokenUsageProjectionLike | undefined
    subagentTiming?: SubagentTimingProjectionLike | undefined
  }>> | undefined
}

/** The session-summary map this module reads (keyed by session id). */
export type SessionRows = Readonly<Record<string, SessionRowLike>>

/** A parent → direct-subagent-children index, one O(n) build over {@link
 * SessionRows}. An absent key means "no subagent children under that id";
 * an ordinary fork does not contribute to its parent. */
export type ChildIndex = ReadonlyMap<string, readonly string[]>

/** Build a session-parent → direct-subagent-children index in one O(n) pass:
 * every session whose `origin === 'subagent'` lands in its `parentId`'s
 * bucket, in iteration order (so the result matches {@link directSubagentIds}).
 * @param rows - the retained session-summary mirror.
 * @returns the immutable child index.
 */
export function buildChildIndex(rows: SessionRows): ChildIndex {
  const index = new Map<string, string[]>()
  for (const [id, summary] of Object.entries(rows)) {
    if (summary.origin !== 'subagent' || summary.parentId === undefined) continue
    const bucket = index.get(summary.parentId)
    if (bucket === undefined) index.set(summary.parentId, [id])
    else bucket.push(id)
  }
  return index
}

/** Look up the direct subagent children of one session. Falls back to a
 * fresh {@link buildChildIndex} when the caller has no cached index. */
export function directSubagentIds(
  rows: SessionRows,
  parentId: string,
  index?: ChildIndex,
): readonly string[] {
  if (index !== undefined) return index.get(parentId) ?? []
  return buildChildIndex(rows).get(parentId) ?? []
}

/**
 * The whole subagent subtree of one session, including the root itself,
 * using the parent → children index for an O(n) walk regardless of depth.
 * Cycles are bounded by a `seen` set (a depth-first traversal visits each
 * id once), so a self-referential or cyclic record set returns the root
 * alone. Stacks are reversed after pushing so siblings come back out in
 * insertion order, matching the runtime's lineage index.
 * @param rows - the retained session-summary mirror (unused when the
 * caller already built an index).
 * @param rootId - the scope's root session id.
 * @param index - optional precomputed index from {@link buildChildIndex}.
 * @returns the root and its subagent descendants, depth-first.
 */
export function subtreeIds(
  rows: SessionRows,
  rootId: string,
  index: ChildIndex = buildChildIndex(rows),
): string[] {
  const out: string[] = [rootId]
  if (!index.has(rootId) && rows[rootId] === undefined) return out
  const seen = new Set<string>([rootId])
  const stack: string[] = []
  const seedChildren = index.get(rootId) ?? []
  for (let i = seedChildren.length - 1; i >= 0; i -= 1) stack.push(seedChildren[i]!)
  while (stack.length > 0) {
    const current = stack.pop()!
    if (seen.has(current)) continue
    seen.add(current)
    out.push(current)
    const children = index.get(current) ?? []
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]!)
  }
  return out
}

/**
 * The immediate subagent parent of one session, when the record is tagged
 * `origin === 'subagent'` and names a parent. Ordinary forks — including
 * historical forks that retained `parentId` without `origin: 'subagent'` —
 * answer `undefined`, matching {@link buildChildIndex}.
 * @param rows - the retained session-summary mirror.
 * @param id - the current focus session id.
 * @returns the parent session id, or undefined when the record is not a
 * subagent child.
 */
export function subagentParentOf(rows: SessionRows, id: string): string | undefined {
  const row = rows[id]
  if (row?.origin !== 'subagent') return undefined
  const parent = row.parentId
  return parent === undefined || parent === id ? undefined : parent
}

/** Immediate parent of a derived session (`origin === 'subagent'` or
 * `origin === 'side'`). Ordinary forks still return `undefined`. */
export function derivedParentOf(rows: SessionRows, id: string): string | undefined {
  const row = rows[id]
  if (row?.origin !== 'subagent' && row?.origin !== 'side') return undefined
  const parent = row.parentId
  return parent === undefined || parent === id ? undefined : parent
}

/** Direct side-conversation children (`origin === 'side'`) of `parentId` in the mirror. */
export function directSideIds(rows: SessionRows, parentId: string): string[] {
  const out: string[] = []
  for (const [id, summary] of Object.entries(rows)) {
    if (summary.origin === 'side' && summary.parentId === parentId && id !== parentId) {
      out.push(id)
    }
  }
  return out
}

/** Subtree including both subagent descendants and direct side conversations. */
export function subtreeIdsWithSide(
  rows: SessionRows,
  rootId: string,
  subagentIndex: ChildIndex = buildChildIndex(rows),
  extraSideIds: readonly string[] = [],
): string[] {
  const base = subtreeIds(rows, rootId, subagentIndex)
  const seen = new Set(base)
  for (const id of directSideIds(rows, rootId)) {
    if (!seen.has(id)) {
      seen.add(id)
      base.push(id)
    }
  }
  for (const id of extraSideIds) {
    if (!seen.has(id)) {
      seen.add(id)
      base.push(id)
    }
  }
  return base
}

/** One row of the usage tab's side-conversation table. */
export interface SideConversationRow {
  id: string
  title?: string
}

/**
 * Merge server-authoritative side-conversation roster (includes archived side
 * chats) with the live client mirror, keeping only rows that have recorded
 * usage or active/running requests (filtering out unused blank side tabs).
 */
export function buildSideConversationRows(
  localSideIds: readonly string[],
  rows: SessionRows,
  roster: readonly SideConversationIdentity[] | undefined,
  childrenUsage: Readonly<Record<string, ChildUsageSummary>> | undefined,
  activeSessionIds?: ReadonlySet<string>,
): SideConversationRow[] {
  const byId = new Map<string, SideConversationRow>()
  const order: string[] = []
  const push = (id: string, title?: string): void => {
    const existing = byId.get(id)
    if (existing === undefined) {
      order.push(id)
      byId.set(id, { id, ...(title !== undefined ? { title } : {}) })
    } else if (existing.title === undefined && title !== undefined) {
      byId.set(id, { id, title })
    }
  }
  for (const item of roster ?? []) {
    const mirrorTitle = rows[item.id]?.title
    push(item.id, mirrorTitle ?? item.title)
  }
  for (const id of localSideIds) {
    const mirror = rows[id]
    const title = mirror?.title ?? (mirror?.displayTitle !== undefined && mirror.displayTitle !== id ? mirror.displayTitle : undefined)
    push(id, title)
  }
  const out: SideConversationRow[] = []
  for (const id of order) {
    const usage = childrenUsage?.[id]
    const hasUsage = usage !== undefined && (usage.total.requests > 0 || (usage.total.failures ?? 0) > 0)
    const isActive = rows[id]?.running === true || activeSessionIds?.has(id) === true
    if (!hasUsage && !isActive) continue
    out.push(byId.get(id)!)
  }
  return out
}

/** One row of the usage tab's subagent table. */
export interface SubagentRow {
  /** A local session id, or the provider-assigned id of an external child. */
  id: string
  /** The semantic name the parent's catalog gave the child — the row's
   * name badge. Absent for children created before named subagents. */
  name?: string
  /** The delegation label: the short description it was created with. */
  label?: string
  /** The child's latest `session/title` text, when the logs carried one. */
  title?: string
  /** The lifecycle mode the logs stated; read by the row's hover only. */
  mode?: SubagentMode
  /** An external child runs elsewhere: it is listed, dimmed, and never
   * drilled into, and it holds no usage. */
  external: boolean
}

/**
 * Merge the two sources the subagent table reads: the session mirror, which
 * lists the LOCAL children (and is what makes them drillable), and the
 * host's identity roster, which carries each child's name / label and is
 * the only place an external child appears at all (the mirror skips those).
 *
 * Local rows keep the mirror's order; external rows follow them, in roster
 * order. A roster entry that is neither external nor in the mirror is not a
 * row: a local child the mirror no longer lists (archived, deleted) was
 * never listed here, and a row without a mirror entry could not be drilled
 * into or navigated back from.
 */
export function buildSubagentRows(
  localIds: readonly string[],
  rows: SessionRows,
  roster: SubagentRoster | undefined,
): SubagentRow[] {
  const byId = new Map((roster?.children ?? []).map(child => [child.id, child]))
  const out: SubagentRow[] = []
  for (const id of localIds) {
    const identity = byId.get(id)
    const title = rows[id]?.title ?? identity?.title
    out.push({
      id,
      ...(identity?.name !== undefined ? { name: identity.name } : {}),
      ...(identity?.label !== undefined ? { label: identity.label } : {}),
      ...(identity?.mode !== undefined ? { mode: identity.mode } : {}),
      ...(title !== undefined ? { title } : {}),
      external: false,
    })
  }
  const local = new Set(localIds)
  for (const child of roster?.children ?? []) {
    if (child.mode !== 'external' || local.has(child.id)) continue
    out.push({
      id: child.id,
      ...(child.name !== undefined ? { name: child.name } : {}),
      ...(child.label !== undefined ? { label: child.label } : {}),
      ...(child.mode !== undefined ? { mode: child.mode } : {}),
      ...(child.title !== undefined ? { title: child.title } : {}),
      external: true,
    })
  }
  return out
}

/**
 * Resolve a subagent row's description text, delegation label first
 * (`label ?? title ?? name ?? id`). Pre-0.2.2-rc.3 subagent logs often hold
 * a fallback `session/title` truncated from the opening of the task prompt,
 * which obscures the concise delegation label written by the parent;
 * preferring the label avoids showing half a prompt when a label exists,
 * falling back to the mirror/index title, then the semantic name, and
 * finally the bare id.
 */
export function subagentRowText(row: SubagentRow, mirror: SessionRowLike | undefined): string {
  if (row.label !== undefined) return row.label
  if (mirror?.displayTitle !== undefined && mirror.displayTitle !== row.id) return mirror.displayTitle
  return mirror?.title ?? row.title ?? row.name ?? row.id
}

/** The session-stats fold the view renders (summed wall-time buckets). */
export interface StatsAggregate {
  /** Summed first-token latency over `ttftSteps`. */
  ttftMs: number
  /** Steps carrying a recorded first token. */
  ttftSteps: number
  /** Summed decode wall time (first token → message) over decode-timed steps. */
  decodeMs: number
  /** Summed provider output tokens over the same decode-timed steps. */
  decodeTokens: number
  /** Number of scoped sessions that contributed a `sessionStats` projection
   * value; the rest had no retained projection. Lets the view distinguish
   * "scope had no recorded projections" from "scope is empty". */
  contributing: number
}

/**
 * Sum one or more `SessionStatsProjection` values over a scope. A scope with
 * no value at all yields `undefined` — the view renders an em-dash for an
 * absent capability. The `contributing` count lets the caller tell
 * "every scope session was empty" apart from "the scope itself was empty".
 * @param values - the per-session projection values (typically drawn from
 * the mirror + the live hook).
 * @returns the summed buckets plus the contributing count, or undefined
 * when no projection was present.
 */
export function aggregateProjections(
  values: Iterable<SessionStatsProjection | undefined>,
): StatsAggregate | undefined {
  let ttftMs = 0
  let ttftSteps = 0
  let decodeMs = 0
  let decodeTokens = 0
  let contributing = 0
  for (const stats of values) {
    if (stats === undefined) continue
    contributing += 1
    ttftMs += stats.ttftMs
    ttftSteps += stats.ttftSteps
    decodeMs += stats.decodeMs
    decodeTokens += stats.decodeTokens
  }
  if (contributing === 0) return undefined
  return { ttftMs, ttftSteps, decodeMs, decodeTokens, contributing }
}

/**
 * Compact fingerprint of one session's retained stats projection — bumps on
 * every finished request step (same signal that drives TTFT / throughput).
 */
export function sessionStatsFingerprint(stats: SessionStatsProjection | undefined): string {
  if (stats === undefined) return '-'
  return [
    stats.steps,
    stats.ttftSteps,
    stats.decodeTokens,
    stats.turns,
  ].join('.')
}

/**
 * Compact fingerprint of one session's summary `tokenUsage` projection —
 * retained on `session.list` rows in DSH 0.2.2+ after `sessionStats` was
 * excluded from summaries, so subagent token progress still bumps freshness.
 */
export function tokenUsageFingerprint(usage: TokenUsageProjectionLike | undefined): string {
  if (usage === undefined) return '-'
  return [
    usage.uncachedInputTokens,
    usage.outputTokens,
    usage.cacheReadTokens,
    usage.cacheWriteTokens,
  ].join('.')
}

/**
 * Build a debounce key from mirror `updatedAt`, summary `tokenUsage` churn
 * (for subagents in DSH 0.2.2+), and `sessionStats` churn (active session and
 * legacy hosts).
 */
export function buildStatsFreshnessKey(
  ids: readonly string[],
  options: {
    activeSessionId: string
    rows: SessionRows
    liveSessionStats?: SessionStatsProjection | undefined
    liveTokenUsage?: TokenUsageProjectionLike | undefined
  },
): string {
  return ids.map(id => {
    const row = options.rows[id]
    const tokenUsage = id === options.activeSessionId
      ? options.liveTokenUsage ?? row?.projectionValues?.tokenUsage
      : row?.projectionValues?.tokenUsage
    const stats = id === options.activeSessionId
      ? options.liveSessionStats ?? row?.projectionValues?.sessionStats
      : row?.projectionValues?.sessionStats
    return `${id}:${String(row?.updatedAt ?? 0)}:${tokenUsageFingerprint(tokenUsage)}:${sessionStatsFingerprint(stats)}`
  }).join(',')
}

/**
 * Whether any session in the viewed scope is currently running according to
 * the host's live `useSession` snapshot (for `activeSessionId`) and the
 * `session.list` mirror (`running` or an open `subagentTiming.active` window).
 */
export function hasScopedRunningSession(
  ids: readonly string[],
  rows: SessionRows,
  activeSessionId: string,
  activeSessionRunning: boolean | undefined,
): boolean {
  for (const id of ids) {
    const row = rows[id]
    if (id === activeSessionId && activeSessionRunning === true) return true
    if (row?.running === true) return true
    if (row?.projectionValues?.subagentTiming?.active !== undefined) return true
  }
  return false
}

/** Aggregate retained `sessionStats` projections across `ids`, preferring the
 * live hook for `activeSessionId` and reading mirror rows for legacy hosts. */
export function aggregateScopedProjections(
  ids: readonly string[],
  rows: SessionRows,
  activeSessionId: string,
  liveSessionStats: SessionStatsProjection | undefined,
): StatsAggregate | undefined {
  return aggregateProjections(ids.map((id) => {
    if (id === activeSessionId) return liveSessionStats ?? rows[id]?.projectionValues?.sessionStats
    return rows[id]?.projectionValues?.sessionStats
  }))
}

/** Resolved header TTFT (ms) and decode throughput (tokens/s). */
export interface HeaderTiming {
  ttftMs?: number
  tokensPerSec?: number
}

function timingFromBuckets(bucket: Pick<ChildTiming, 'ttftMs' | 'ttftSteps' | 'decodeMs' | 'decodeTokens'> | undefined): HeaderTiming {
  if (bucket === undefined) return {}
  return {
    ...(bucket.ttftSteps > 0 ? { ttftMs: bucket.ttftMs / bucket.ttftSteps } : {}),
    ...(bucket.decodeMs > 0 ? { tokensPerSec: bucket.decodeTokens / (bucket.decodeMs / 1_000) } : {}),
  }
}

function timingFromPerfTotals(
  totals: Pick<UsageTotals, 'perfStreamCount' | 'perfStreamFirstMsSum' | 'perfStreamTpsSum'> | undefined,
): HeaderTiming {
  const samples = totals?.perfStreamCount ?? 0
  if (samples <= 0) return {}
  return {
    ...(totals?.perfStreamFirstMsSum !== undefined ? { ttftMs: totals.perfStreamFirstMsSum / samples } : {}),
    ...(totals?.perfStreamTpsSum !== undefined ? { tokensPerSec: totals.perfStreamTpsSum / samples } : {}),
  }
}

/**
 * Resolve header TTFT and decode throughput while keeping DSH's weighted
 * projection formula (`ttftMs / ttftSteps`, `decodeTokens / (decodeMs / 1_000)`):
 * - Solo active session: prefer live `sessionStats` projection (covers
 *   unlogged pre-install history and per-step retries), then host `summary.timing`.
 * - Subtree or drilled subagent: prefer host-aggregated `summary.timing` (which
 *   covers finished subagents even when `sessionStats` is excluded from
 *   summaries in DSH 0.2.2+), then legacy mirror projections, then `perfStream*`
 *   on `history-incomplete` rollup fallbacks.
 */
export function resolveHeaderTiming(input: {
  isSoloActive: boolean
  liveStats: SessionStatsProjection | undefined
  mirrorAggregate: StatsAggregate | undefined
  serverTiming: ChildTiming | undefined
  totalPerf?: Pick<UsageTotals, 'perfStreamCount' | 'perfStreamFirstMsSum' | 'perfStreamTpsSum'> | undefined
}): HeaderTiming {
  const candidates = input.isSoloActive
    ? [
        timingFromBuckets(input.liveStats),
        timingFromBuckets(input.serverTiming),
        timingFromBuckets(input.mirrorAggregate),
        timingFromPerfTotals(input.totalPerf),
      ]
    : [
        timingFromBuckets(input.serverTiming),
        timingFromBuckets(input.mirrorAggregate),
        timingFromPerfTotals(input.totalPerf),
      ]
  for (const candidate of candidates) {
    if (candidate.ttftMs !== undefined || candidate.tokensPerSec !== undefined) {
      return candidate
    }
  }
  return {}
}

/**
 * Guaranteed-additive four-stage execution breakdown (`ttftMs + decodeMs +
 * otherLlmMs + toolMs === totalMs`). Clamps `ttftMs` and `decodeMs` within
 * `llmMs` for display safety when clock skew / NTP step-backs cause raw
 * `ttftMs + decodeMs` to exceed `llmMs` in the underlying projection.
 */
export interface ExecutionStageBreakdown {
  totalMs: number
  ttftMs: number
  decodeMs: number
  otherLlmMs: number
  toolMs: number
}

/** Resolved header execution-duration & active-turn metrics for KPI cards #7 and #8. */
export interface HeaderExecutionStats {
  breakdown: ExecutionStageBreakdown
  turns: number
  steps: number
  selfTurns?: number
  wallMs?: number
  activeTurnCount: number
  isTreeScope: boolean
  source: 'host' | 'live-fallback'
}

function clampNonNegativeMs(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * Partition `(llmMs, toolMs, ttftMs, decodeMs)` into four non-negative stages
 * whose sum always equals `llmMs + toolMs` even under wall-clock skew.
 */
export function buildExecutionBreakdown(input: {
  llmMs: number
  toolMs: number
  ttftMs: number
  decodeMs: number
}): ExecutionStageBreakdown {
  const llmMs = clampNonNegativeMs(input.llmMs)
  const toolMs = clampNonNegativeMs(input.toolMs)
  const rawTtft = clampNonNegativeMs(input.ttftMs)
  const rawDecode = clampNonNegativeMs(input.decodeMs)
  const ttftMs = Math.min(rawTtft, llmMs)
  const decodeMs = Math.min(rawDecode, Math.max(0, llmMs - ttftMs))
  const otherLlmMs = Math.max(0, llmMs - ttftMs - decodeMs)
  return {
    totalMs: llmMs + toolMs,
    ttftMs,
    decodeMs,
    otherLlmMs,
    toolMs,
  }
}

/**
 * Resolve execution duration, stage breakdown, active turns, and merged wall
 * clock for the Usage view header:
 * - Prefer host-authoritative `serverExecution` (covers solo, drilled children,
 *   and `tree` subtrees including side chats, with consistent own-event fork
 *   filtering and merged turn wall clock).
 * - Fall back to live `sessionStats` ONLY on solo active sessions (`scope ===
 *   'session' && focusId === sessionId`) when an older host / test double omits
 *   `executionTiming`, never leaking parent stats onto a drilled child.
 */
export function resolveHeaderExecutionStats(input: {
  isSoloActive: boolean
  isTreeScope: boolean
  serverExecution: ExecutionTimingSummary | undefined
  liveStats: SessionStatsProjection | undefined
}): HeaderExecutionStats | undefined {
  const host = input.serverExecution
  if (host !== undefined) {
    const breakdown = buildExecutionBreakdown({
      llmMs: host.llmMs,
      toolMs: host.toolMs,
      ttftMs: host.ttftMs,
      decodeMs: host.decodeMs,
    })
    const turns = Number.isFinite(host.turns) && host.turns > 0 ? Math.floor(host.turns) : 0
    const steps = Number.isFinite(host.steps) && host.steps > 0 ? Math.floor(host.steps) : 0
    const wallMs = clampNonNegativeMs(host.wallMs)
    const activeTurnCount = Number.isFinite(host.activeTurnCount) && host.activeTurnCount > 0
      ? Math.floor(host.activeTurnCount)
      : 0
    if (breakdown.totalMs === 0 && turns === 0 && steps === 0 && wallMs === 0 && activeTurnCount === 0) {
      return undefined
    }
    return {
      breakdown,
      turns,
      steps,
      ...(typeof host.selfTurns === 'number' && Number.isFinite(host.selfTurns) && host.selfTurns >= 0
        ? { selfTurns: Math.floor(host.selfTurns) }
        : {}),
      wallMs,
      activeTurnCount,
      isTreeScope: input.isTreeScope,
      source: 'host',
    }
  }

  if (input.isSoloActive && input.liveStats !== undefined) {
    const live = input.liveStats
    const breakdown = buildExecutionBreakdown({
      llmMs: live.llmMs,
      toolMs: live.toolMs,
      ttftMs: live.ttftMs,
      decodeMs: live.decodeMs,
    })
    const turns = Number.isFinite(live.turns) && live.turns > 0 ? Math.floor(live.turns) : 0
    const steps = Number.isFinite(live.steps) && live.steps > 0 ? Math.floor(live.steps) : 0
    if (breakdown.totalMs === 0 && turns === 0 && steps === 0) return undefined
    return {
      breakdown,
      turns,
      steps,
      activeTurnCount: 0,
      isTreeScope: false,
      source: 'live-fallback',
    }
  }

  return undefined
}
