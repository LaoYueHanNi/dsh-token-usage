/**
 * Pure second-level context composition engine (R2-a).
 *
 * Splits the first-level composition buckets into their honest parts: system
 * prompt vs tool definition schemas (with built-in / MCP / plugin grouping and
 * the heaviest tools), and conversation vs host-injected context vs compaction
 * summary checkpoints inside the dynamic window. Every split goes through the
 * integer-conserving largest-remainder allocator
 * ({@link allocateProportionalTokens}), so each level reconciles with the level
 * above it by construction rather than by rounding luck.
 *
 * Zero I/O and zero Cordis dependency, so it is directly unit-testable. No
 * prompt text, tool schema body or file content ever leaves this module: only
 * counts, sanitized single-line names and token integers do.
 *
 * @module token-usage/context-composition
 */

import type {
  BreakdownDetailEntry,
  ContextCompositionBreakdown,
  ContextCompositionSnapshot,
  ContextStaticShift,
  ContextStaticShiftItem,
  ContextStaticShiftItemAction,
  DynamicContextBreakdown,
  HeavyToolDefItem,
  InjectedContextCategory,
  InjectedContextCategoryItem,
  SystemPromptBreakdown,
  ToolDefGroupItem,
  ToolDefGroupKind,
  ToolsDefBreakdown,
} from './wire.ts'

/** Smallest estimated jump that counts as a significant static base change. */
export const MIN_STATIC_SHIFT_TOKENS = 500

/** Upper bound of concrete changed items carried by {@link ContextStaticShift.items}. */
export const MAX_STATIC_SHIFT_ITEMS = 40

/** Upper bound of the heaviest-tool list carried by {@link ToolsDefBreakdown}. */
export const MAX_TOP_TOOL_DEFS = 5

/** Upper bound of per-group tool entries carried by {@link ToolDefGroupItem.tools}. */
export const MAX_GROUP_TOOL_ENTRIES = 120

/** Upper bound of active system-prompt section entries carried by {@link SystemPromptBreakdown.sections}. */
export const MAX_SYSTEM_SECTION_ENTRIES = 40

/** Upper bound of metadata entries carried per injected-context category. */
export const MAX_INJECTED_DETAIL_ENTRIES = 80

/** Upper bound of a sanitized tool name. */
export const MAX_TOOL_NAME_CHARS = 80

/** Upper bound of a sanitized MCP server name or section name. */
export const MAX_MCP_SERVER_NAME_CHARS = 64

/** Upper bound of a sanitized display path (e.g. `AGENTS.md` location). */
export const MAX_DETAIL_PATH_CHARS = 180

/** Declaration order of the injected-context categories; also their tie-break order. */
export const INJECTED_CONTEXT_CATEGORIES: readonly InjectedContextCategory[] = [
  'agent-instructions',
  'skill-catalog',
  'skill-invocation',
  'runtime-snapshot',
  'developer',
  'notice-and-other',
]

/** Host MCP naming convention: `mcp__<serverName>__<rawName>`. */
const MCP_TOOL_NAME_RE = /^mcp__([A-Za-z0-9_-]+)__/u

/** In-prompt skill index block of a legacy whole-prompt `system/message`. */
const AVAILABLE_SKILLS_BLOCK_RE = /<available_skills\b[^>]*>[\s\S]*?<\/available_skills>/giu

/** Core tool names registered by the host's own packages. */
const BUILTIN_CORE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'read',
  'write',
  'edit',
  'apply_patch',
  'read_image',
  'str_replace_editor',
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'list_dir',
  'find_by_name',
  'glob',
  'grep',
  'grep_search',
  'bash',
  'shell',
  'exec',
  'run_command',
  'command_status',
  'send_command_input',
  'skill',
  'todo_write',
  'ask_user_question',
  'lsp',
  'web_search',
  'web_fetch',
  'search_web',
  'read_url_content',
  'present',
  'subagent',
  'invoke_subagent',
  'send_message',
  'manage_subagents',
  'define_subagent',
  'get_goal',
  'create_goal',
  'update_goal',
  'enter_worktree',
  'exit_worktree',
  'cordis_inspect',
  'ralph',
  'browser_subagent',
  'generate_image',
])

/** Core tool name prefixes registered by the host's own packages. */
const BUILTIN_CORE_TOOL_PREFIXES: readonly string[] = [
  'terminal_',
  'job_',
  'schedule_',
  'session_',
  'document_',
  'plan_',
  'browser_',
  'cua_',
  'computer_',
]

/** Minimal structural shape of a session event the classifier reads. */
export interface ContextSurfaceEventLike {
  type: string
  data?: unknown
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Coerce an unknown number to a finite non-negative integer (0 when unusable). */
function nonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.round(value)
}

/**
 * Fixed visual-token estimate per retained image block, matching
 * `@earendil-works/pi-ai` 1.9.0 (`estimateTextAndImageContentTokens` counts
 * retained image occurrences independently of their encoded base64 bytes).
 */
export const PI_AI_IMAGE_VISUAL_TOKENS = 1372

function isImageContentBlock(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const type = (value as Record<string, unknown>)['type']
  return type === 'image' || type === 'image_url'
}

function estimateImageBlockTokens(block: Record<string, unknown>): number {
  const textEstimate = typeof block['text'] === 'string' && block['text'].length > 0
    ? estimateTextTokens(block['text'])
    : 0
  if (block['offloaded'] === true) return textEstimate
  return PI_AI_IMAGE_VISUAL_TOKENS + textEstimate
}

function estimateTextTokens(text: string): number {
  if (text.length === 0) return 0
  let ascii = 0
  let nonAscii = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) < 128) ascii += 1
    else nonAscii += 1
  }
  return Math.max(1, Math.ceil(ascii / 4 + nonAscii / 1.5))
}

/**
 * Script-aware heuristic token estimate (~4 ASCII chars/tok, ~1.5 non-ASCII
 * chars/tok), with `pi-ai 1.9.0`-aligned fixed visual-token estimation for
 * retained image blocks (and 0 visual tokens for offloaded images) so inline
 * base64 data never inflates fallback estimates or per-node weights.
 */
export function estimateHeuristicTokens(value: unknown): number {
  if (value === null || value === undefined) return 0
  if (typeof value === 'string') return estimateTextTokens(value)
  if (isImageContentBlock(value)) return estimateImageBlockTokens(value)
  if (Array.isArray(value) && value.some(isImageContentBlock)) {
    let total = 0
    for (const item of value) total += estimateHeuristicTokens(item)
    return total
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>
    if (Array.isArray(rec['content']) && rec['content'].some(isImageContentBlock)) {
      const { content, ...rest } = rec
      const restKeys = Object.keys(rest)
      return estimateHeuristicTokens(content) + (restKeys.length > 0 ? estimateHeuristicTokens(rest) : 0)
    }
  }
  const text = (() => {
    try { return JSON.stringify(value) } catch { return '' }
  })()
  return estimateTextTokens(text)
}

/** Collapse a raw string to one trimmed line of at most `maxLen` characters. */
export function sanitizeSingleLine(raw: string, maxLen: number): string {
  const compact = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  if (compact.length <= maxLen) return compact
  if (maxLen <= 1) return compact.slice(0, Math.max(0, maxLen))
  return `${compact.slice(0, maxLen - 1)}…`
}

/** Concatenate every string leaf of a value (estimation input only, never emitted). */
function collectTextFragments(value: unknown, depth = 0): string {
  if (typeof value === 'string') return value
  if (depth >= 6) return ''
  if (Array.isArray(value)) {
    return value.map(item => collectTextFragments(item, depth + 1)).join('\n')
  }
  const record = asRecord(value)
  if (record === undefined) return ''
  const parts: string[] = []
  for (const key of Object.keys(record)) parts.push(collectTextFragments(record[key], depth + 1))
  return parts.join('\n')
}

/**
 * Integer-conserving largest-remainder allocator: distributes `total` over
 * `weights` so that
 *
 * 1. every share is a non-negative integer,
 * 2. the shares sum **strictly** to `total`, and
 * 3. a zero (or unusable) weight always receives `0`.
 *
 * `total <= 0` or an all-non-positive weight vector yields an all-zero array of
 * the same length. Ties in the fractional remainder are broken by ascending
 * array index, so the result is deterministic for any input.
 */
export function allocateProportionalTokens(total: number, weights: readonly number[]): number[] {
  const count = weights.length
  const out = new Array<number>(count).fill(0)
  if (count === 0) return out
  const safeTotal = Number.isFinite(total) ? Math.floor(total) : 0
  if (safeTotal <= 0) return out

  const safeWeights: number[] = new Array<number>(count).fill(0)
  let weightSum = 0
  for (let index = 0; index < count; index += 1) {
    const weight = weights[index]
    if (typeof weight === 'number' && Number.isFinite(weight) && weight > 0) {
      safeWeights[index] = weight
      weightSum += weight
    }
  }
  if (!(weightSum > 0) || !Number.isFinite(weightSum)) return out

  const fractions: number[] = new Array<number>(count).fill(0)
  let floorSum = 0
  for (let index = 0; index < count; index += 1) {
    const weight = safeWeights[index] ?? 0
    if (weight <= 0) continue
    const exact = safeTotal * (weight / weightSum)
    const floored = Math.floor(exact)
    out[index] = floored
    floorSum += floored
    fractions[index] = exact - floored
  }

  let remainder = safeTotal - floorSum
  if (remainder > 0) {
    const ranked: { index: number; fraction: number }[] = []
    for (let index = 0; index < count; index += 1) {
      if ((safeWeights[index] ?? 0) > 0) ranked.push({ index, fraction: fractions[index] ?? 0 })
    }
    ranked.sort((left, right) => (right.fraction - left.fraction) || (left.index - right.index))
    for (let rank = 0; rank < ranked.length && remainder > 0; rank += 1) {
      const target = ranked[rank]?.index
      if (target === undefined) break
      out[target] = (out[target] ?? 0) + 1
      remainder -= 1
    }
  }

  // Float safety net: the sum above can miss `total` by a share or two when a
  // weight ratio lands on an exact integer boundary. Re-balance deterministically
  // over positive-weight entries only, so conservation and the zero-weight rule
  // both hold for every input.
  let allocated = 0
  for (const share of out) allocated += share
  let drift = safeTotal - allocated
  let guard = 0
  while (drift !== 0 && guard < 1_000) {
    for (let index = 0; index < count && drift !== 0; index += 1) {
      if ((safeWeights[index] ?? 0) <= 0) continue
      if (drift > 0) {
        out[index] = (out[index] ?? 0) + 1
        drift -= 1
      } else if ((out[index] ?? 0) > 0) {
        out[index] = (out[index] ?? 0) - 1
        drift += 1
      }
    }
    guard += 1
  }
  return out
}

/** One parsed tool definition: sanitized name, origin group and heuristic weight. */
export interface RawToolDefItem {
  /** Sanitized single-line tool name (at most {@link MAX_TOOL_NAME_CHARS} chars). */
  name: string
  /** Stable group key: `builtin`, `mcp:<serverName>` or `plugin`. */
  groupId: string
  groupKind: ToolDefGroupKind
  /** Sanitized MCP server name; only for `groupKind === 'mcp'`. */
  serverName?: string
  /** Heuristic weight of the whole tool definition (at least 1). */
  weight: number
}

/** Origin group of one raw tool name. */
export interface ToolDefGroupRef {
  id: string
  kind: ToolDefGroupKind
  serverName?: string
}

/**
 * Classify one tool name into its origin group: host MCP servers
 * (`mcp__<serverName>__<rawName>`), the host's own core tools, or any other
 * plugin-provided tool.
 */
export function classifyToolDefName(rawName: string): ToolDefGroupRef {
  const trimmed = rawName.trim()
  const mcp = MCP_TOOL_NAME_RE.exec(trimmed)
  if (mcp !== null) {
    const serverName = sanitizeSingleLine(mcp[1] ?? '', MAX_MCP_SERVER_NAME_CHARS)
    return { id: `mcp:${serverName}`, kind: 'mcp', serverName }
  }
  if (BUILTIN_CORE_TOOL_NAMES.has(trimmed) || BUILTIN_CORE_TOOL_PREFIXES.some(prefix => trimmed.startsWith(prefix))) {
    return { id: 'builtin', kind: 'builtin' }
  }
  return { id: 'plugin', kind: 'plugin' }
}

/** Number of usable tool definition objects in a `request/header.tools` value. */
export function countToolDefs(tools: unknown): number {
  if (!Array.isArray(tools)) return 0
  let count = 0
  for (const item of tools) {
    if (asRecord(item) !== undefined) count += 1
  }
  return count
}

/**
 * Parse a `request/header.tools` value into sanitized per-tool weights. Tolerates
 * a non-array value and non-object entries; never retains a description,
 * parameters or any other schema body.
 */
export function parseHeaderToolDefs(tools: unknown): RawToolDefItem[] {
  if (!Array.isArray(tools)) return []
  const items: RawToolDefItem[] = []
  for (const raw of tools) {
    const record = asRecord(raw)
    if (record === undefined) continue
    const rawName = typeof record.name === 'string' && record.name.trim() !== '' ? record.name : 'tool'
    const name = sanitizeSingleLine(rawName, MAX_TOOL_NAME_CHARS) || 'tool'
    const group = classifyToolDefName(rawName)
    items.push({
      name,
      groupId: group.id,
      groupKind: group.kind,
      ...(group.serverName !== undefined ? { serverName: group.serverName } : {}),
      weight: Math.max(1, estimateHeuristicTokens(record)),
    })
  }
  return items
}

/**
 * Fold parsed tool definitions into the {@link ToolsDefBreakdown} whose group
 * tokens sum strictly to `toolsDefTokens` whenever at least one tool exists.
 * With no tools at all the breakdown keeps the level-1 token figure and states
 * an empty group / top-tool list instead of inventing shares.
 */
export function buildToolsDefBreakdown(
  items: readonly RawToolDefItem[],
  toolsDefTokens: number,
): ToolsDefBreakdown {
  const tokens = nonNegativeInt(toolsDefTokens)
  const totalCount = items.length
  if (totalCount === 0) return { tokens, totalCount: 0, groups: [], topTools: [] }

  const allocated = allocateProportionalTokens(tokens, items.map(item => item.weight))
  const groupMap = new Map<string, { group: ToolDefGroupItem; tools: BreakdownDetailEntry[] }>()
  const heavy: HeavyToolDefItem[] = []
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (item === undefined) continue
    const itemTokens = allocated[index] ?? 0
    const existing = groupMap.get(item.groupId)
    if (existing === undefined) {
      groupMap.set(item.groupId, {
        group: {
          id: item.groupId,
          kind: item.groupKind,
          ...(item.serverName !== undefined ? { serverName: item.serverName } : {}),
          count: 1,
          tokens: itemTokens,
        },
        tools: [{ label: item.name, tokens: itemTokens }],
      })
    } else {
      existing.group.count += 1
      existing.group.tokens += itemTokens
      existing.tools.push({ label: item.name, tokens: itemTokens })
    }
    heavy.push({
      name: item.name,
      groupKind: item.groupKind,
      ...(item.serverName !== undefined ? { serverName: item.serverName } : {}),
      tokens: itemTokens,
    })
  }

  const groups: ToolDefGroupItem[] = [...groupMap.values()]
    .filter(({ group }) => group.count > 0)
    .map(({ group, tools }) => {
      const sortedTools = tools
        .slice()
        .sort((left, right) => ((right.tokens ?? 0) - (left.tokens ?? 0))
          || (left.label < right.label ? -1 : left.label > right.label ? 1 : 0))
        .slice(0, MAX_GROUP_TOOL_ENTRIES)
      return {
        ...group,
        ...(sortedTools.length > 0 ? { tools: sortedTools } : {}),
      }
    })
    .sort((left, right) => (right.tokens - left.tokens)
      || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  const topTools = heavy
    .slice()
    .sort((left, right) => (right.tokens - left.tokens)
      || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    .slice(0, MAX_TOP_TOOL_DEFS)
  return { tokens, totalCount, groups, topTools }
}

/** Parse and fold a raw `request/header.tools` value in one step. */
export function analyzeHeaderTools(tools: unknown, toolsDefTokens: number): ToolsDefBreakdown {
  return buildToolsDefBreakdown(parseHeaderToolDefs(tools), toolsDefTokens)
}

/** One active section fact parsed from a structured `system/message`. */
export interface SystemSectionFact {
  name: string
  weight: number
}

/** Heuristic detail of one live `system/message` node. */
export interface SystemNodeAnalysis {
  /** Heuristic tokens of the whole node (same basis as the level-1 system bucket). */
  tokens: number
  /** Heuristic tokens of the in-prompt skill index blocks. */
  skillCatalogTokens: number
  /** Active section count; absent when the node carries no structured `source.sections`. */
  sectionCount?: number
  /** Active section metadata (name + heuristic weight); absent on legacy whole-prompt messages. */
  sections?: readonly SystemSectionFact[]
}

/**
 * Read one `system/message` node: its heuristic token weight plus the share of
 * an in-prompt skill index. A structured `source.sections` array wins (an active
 * section whose name mentions `skill` and carries a legal `contentIndex`); a
 * legacy whole-prompt message falls back to the `<available_skills>` block.
 */
export function analyzeSystemNode(data: unknown): SystemNodeAnalysis {
  const record = asRecord(data)
  const message = asRecord(record?.message) ?? record
  const tokens = estimateHeuristicTokens(record?.message ?? data)
  const source = asRecord(message?.source)
  const sections = Array.isArray(source?.sections) ? source.sections : undefined

  if (sections !== undefined) {
    const content = Array.isArray(message?.content) ? message.content : undefined
    let sectionCount = 0
    let skillCatalogTokens = 0
    const activeSections: SystemSectionFact[] = []
    for (const rawSection of sections) {
      const section = asRecord(rawSection)
      if (section === undefined || section.state !== 'active') continue
      sectionCount += 1
      const rawName = typeof section.name === 'string' ? section.name : ''
      const cleanName = sanitizeSingleLine(rawName, MAX_MCP_SERVER_NAME_CHARS)
      const contentIndex = section.contentIndex
      let weight = 0
      if (
        typeof contentIndex === 'number'
        && Number.isInteger(contentIndex)
        && contentIndex >= 0
        && content !== undefined
        && contentIndex < content.length
      ) {
        weight = estimateHeuristicTokens(content[contentIndex])
      }
      if (cleanName !== '') {
        activeSections.push({ name: cleanName, weight })
      }
      if (rawName.toLowerCase().includes('skill') && weight > 0) {
        skillCatalogTokens += weight
      }
    }
    return {
      tokens,
      skillCatalogTokens,
      sectionCount,
      ...(activeSections.length > 0 ? { sections: activeSections } : {}),
    }
  }

  let skillCatalogTokens = 0
  for (const match of collectTextFragments(message).matchAll(AVAILABLE_SKILLS_BLOCK_RE)) {
    skillCatalogTokens += estimateHeuristicTokens(match[0])
  }
  return { tokens, skillCatalogTokens }
}

/** First-level bucket split of one surface node. */
export interface SurfaceNodeSplit {
  system: number
  conversation: number
  reasoning: number
  tool: number
}

/** Dynamic-window split of one surface node. */
export interface DynamicNodeSplit {
  conversation: number
  injected: number
  summary: number
  /** Present only when the node is host-injected context. */
  injectedCategory?: InjectedContextCategory
  /** True when the node is a compaction summary checkpoint. */
  isSummary: boolean
}

/** Full heuristic classification of one surface node. */
export interface SurfaceNodeClassification {
  tokens: number
  buckets: SurfaceNodeSplit
  dynamic: DynamicNodeSplit
}

function emptyDynamic(): DynamicNodeSplit {
  return { conversation: 0, injected: 0, summary: 0, isSummary: false }
}

function conversationNode(tokens: number): SurfaceNodeClassification {
  return {
    tokens,
    buckets: { system: 0, conversation: tokens, reasoning: 0, tool: 0 },
    dynamic: { conversation: tokens, injected: 0, summary: 0, isSummary: false },
  }
}

function injectedNode(tokens: number, category: InjectedContextCategory): SurfaceNodeClassification {
  return {
    tokens,
    buckets: { system: 0, conversation: tokens, reasoning: 0, tool: 0 },
    dynamic: { conversation: 0, injected: tokens, summary: 0, injectedCategory: category, isSummary: false },
  }
}

function summaryNode(tokens: number): SurfaceNodeClassification {
  return {
    tokens,
    buckets: { system: 0, conversation: tokens, reasoning: 0, tool: 0 },
    dynamic: { conversation: 0, injected: 0, summary: tokens, isSummary: true },
  }
}

/** Message source of a `user/message` event (`data.source`, or the legacy `data.message.source`). */
function userMessageSource(data: Record<string, unknown> | undefined): {
  kind: string
  form: string
} {
  const source = asRecord(data?.source) ?? asRecord(asRecord(data?.message)?.source)
  return {
    kind: typeof source?.kind === 'string' ? source.kind : '',
    form: typeof source?.form === 'string' ? source.form : '',
  }
}

/**
 * Estimate heuristic tokens of a `user/message` payload without double-counting
 * structured `source` metadata (e.g. `skill-catalog.entries` or `changes`).
 */
export function estimateUserMessageTokens(data: Record<string, unknown> | undefined): number {
  if (data === undefined) return 0
  const message = asRecord(data.message)
  if (message?.content !== undefined) return estimateHeuristicTokens(message.content)
  if (data.content !== undefined) return estimateHeuristicTokens(data.content)
  if (message !== undefined) {
    if ('source' in message) {
      const { source: _ignored, ...rest } = message
      return estimateHeuristicTokens(rest)
    }
    return estimateHeuristicTokens(message)
  }
  if ('source' in data) {
    const { source: _ignored, ...rest } = data
    return estimateHeuristicTokens(rest)
  }
  return estimateHeuristicTokens(data)
}

/**
 * Classify one live surface node into its first-level buckets and its dynamic
 * sub-bucket (conversation / injected category / compaction summary).
 *
 * Classification priority of a `user/message`, in order: compaction checkpoint →
 * real human input → agent instructions → skill catalog → skill invocation →
 * runtime snapshot → any other producer-declared kind. `developer/message` is
 * always injected `developer`; assistant text blocks stay conversation.
 */
export function classifySurfaceNode(event: ContextSurfaceEventLike): SurfaceNodeClassification {
  const data = asRecord(event.data)
  const type = event.type

  if (type === 'system/message') {
    const tokens = estimateHeuristicTokens(data?.message ?? data)
    return {
      tokens,
      buckets: { system: tokens, conversation: 0, reasoning: 0, tool: 0 },
      dynamic: emptyDynamic(),
    }
  }
  if (type === 'tool/result') {
    const tokens = estimateHeuristicTokens(data?.message ?? data?.result ?? data?.content ?? data)
    return {
      tokens,
      buckets: { system: 0, conversation: 0, reasoning: 0, tool: tokens },
      dynamic: emptyDynamic(),
    }
  }
  if (type === 'tool/call') {
    const tokens = estimateHeuristicTokens(data)
    return {
      tokens,
      buckets: { system: 0, conversation: 0, reasoning: 0, tool: tokens },
      dynamic: emptyDynamic(),
    }
  }
  if (type === 'assistant/message') {
    const message = asRecord(data?.message)
    const content = Array.isArray(message?.content) ? message.content : undefined
    if (content !== undefined) {
      let reasoningTokens = 0
      let toolCallTokens = 0
      let textTokens = 0
      for (const block of content) {
        const record = asRecord(block)
        if (record === undefined) continue
        if (record.type === 'thinking' || record.type === 'reasoning') reasoningTokens += estimateHeuristicTokens(record)
        else if (record.type === 'tool-call' || record.type === 'tool_use') toolCallTokens += estimateHeuristicTokens(record)
        else textTokens += estimateHeuristicTokens(record)
      }
      return {
        tokens: reasoningTokens + textTokens + toolCallTokens,
        buckets: { system: 0, conversation: textTokens, reasoning: reasoningTokens, tool: toolCallTokens },
        dynamic: { conversation: textTokens, injected: 0, summary: 0, isSummary: false },
      }
    }
    return conversationNode(estimateHeuristicTokens(message ?? data))
  }
  if (type === 'developer/message') {
    return injectedNode(estimateHeuristicTokens(data?.message ?? data), 'developer')
  }
  if (type === 'compaction/summary') {
    return summaryNode(estimateHeuristicTokens(data?.message ?? data?.summary ?? data))
  }
  if (type === 'user/message') {
    const tokens = estimateUserMessageTokens(data)
    const { kind, form } = userMessageSource(data)
    if (kind === 'compact-checkpoint') return summaryNode(tokens)
    if (kind === '' || kind === 'user') return conversationNode(tokens)
    if (kind === 'agent-instructions') return injectedNode(tokens, 'agent-instructions')
    if (kind === 'skill-catalog' || form === 'catalog') return injectedNode(tokens, 'skill-catalog')
    if (kind === 'skill-invocation') return injectedNode(tokens, 'skill-invocation')
    if (form === 'snapshot' || kind === 'runtime-context' || kind === 'time-context' || kind === 'tmux-context') {
      return injectedNode(tokens, 'runtime-snapshot')
    }
    return injectedNode(tokens, 'notice-and-other')
  }
  return conversationNode(estimateHeuristicTokens(data))
}

/** Scale a first-level split onto an official per-node token figure. */
export function scaleSurfaceNodeSplit(split: SurfaceNodeSplit, targetTokens: number): SurfaceNodeSplit {
  const sum = split.system + split.conversation + split.reasoning + split.tool
  if (targetTokens <= 0) return { system: 0, conversation: 0, reasoning: 0, tool: 0 }
  if (sum <= 0) return { system: 0, conversation: targetTokens, reasoning: 0, tool: 0 }
  if (sum === targetTokens) return split
  const scale = targetTokens / sum
  const system = Math.round(split.system * scale)
  const reasoning = Math.round(split.reasoning * scale)
  const tool = Math.round(split.tool * scale)
  const conversation = Math.max(0, targetTokens - system - reasoning - tool)
  return { system, conversation, reasoning, tool }
}

/** One node's buckets after optional official per-node scaling. */
export interface AllocatedSurfaceNode {
  buckets: SurfaceNodeSplit
  dynamic: DynamicNodeSplit
}

/**
 * Scale one classified node onto its official per-node token figure (when the
 * host reported one) and re-split the dynamic part so it sums exactly to the
 * node's conversation bucket. A node whose dynamic weights are all zero keeps
 * its conversation tokens in `conversation`, never dropping them.
 */
export function allocateSurfaceNode(
  classified: SurfaceNodeClassification,
  officialNodeTokens?: number | undefined,
): AllocatedSurfaceNode {
  const buckets = officialNodeTokens !== undefined && Number.isFinite(officialNodeTokens)
    ? scaleSurfaceNodeSplit(classified.buckets, officialNodeTokens)
    : classified.buckets
  const rawDynamicSum = classified.dynamic.conversation + classified.dynamic.injected + classified.dynamic.summary
  const dynamic: DynamicNodeSplit = rawDynamicSum > 0
    ? (() => {
      const [conversation, injected, summary] = allocateProportionalTokens(
        buckets.conversation,
        [classified.dynamic.conversation, classified.dynamic.injected, classified.dynamic.summary],
      )
      return {
        conversation: conversation ?? 0,
        injected: injected ?? 0,
        summary: summary ?? 0,
        ...(classified.dynamic.injectedCategory !== undefined
          ? { injectedCategory: classified.dynamic.injectedCategory }
          : {}),
        isSummary: classified.dynamic.isSummary,
      }
    })()
    : {
      conversation: buckets.conversation,
      injected: 0,
      summary: 0,
      isSummary: classified.dynamic.isSummary,
    }
  return { buckets, dynamic }
}

/** Sort order for shift item actions on ties: additions first, then removals, then updates. */
const SHIFT_ACTION_ORDER: Record<ContextStaticShiftItemAction, number> = {
  add: 0,
  remove: 1,
  update: 2,
}

function finalizeShiftItems(items: readonly ContextStaticShiftItem[]): {
  items?: readonly ContextStaticShiftItem[]
  totalItemCount?: number
} {
  if (items.length === 0) return {}
  const sorted = items.slice().sort((left, right) => {
    const absDelta = Math.abs(right.deltaTokens ?? 0) - Math.abs(left.deltaTokens ?? 0)
    if (absDelta !== 0) return absDelta
    const actionDiff = SHIFT_ACTION_ORDER[left.action] - SHIFT_ACTION_ORDER[right.action]
    if (actionDiff !== 0) return actionDiff
    return left.label < right.label ? -1 : left.label > right.label ? 1 : 0
  })
  const capped = sorted.slice(0, MAX_STATIC_SHIFT_ITEMS)
  return {
    items: capped,
    ...(sorted.length > capped.length ? { totalItemCount: sorted.length } : {}),
  }
}

function diffWeightedNamedMap(
  previous: ReadonlyMap<string, number>,
  current: ReadonlyMap<string, number>,
  updateThreshold: number,
): ContextStaticShiftItem[] {
  const items: ContextStaticShiftItem[] = []
  let hasAddOrRemove = false
  for (const [name, currWeight] of current) {
    if (!previous.has(name)) {
      hasAddOrRemove = true
      items.push({ action: 'add', label: name, deltaTokens: currWeight })
    }
  }
  for (const [name, prevWeight] of previous) {
    if (!current.has(name)) {
      hasAddOrRemove = true
      items.push({ action: 'remove', label: name, deltaTokens: -prevWeight })
    }
  }
  const effectiveUpdateThreshold = hasAddOrRemove ? Math.max(updateThreshold, 200) : updateThreshold
  for (const [name, currWeight] of current) {
    const prevWeight = previous.get(name)
    if (prevWeight === undefined) continue
    const diff = currWeight - prevWeight
    if (Math.abs(diff) >= effectiveUpdateThreshold) {
      items.push({ action: 'update', label: name, deltaTokens: diff })
    }
  }
  return items
}

/** Heuristic observation of one `request/header.tools` value. */
export interface HeaderToolsObservation {
  tokens: number
  count: number
  /** Optional sanitized per-tool heuristic weights for exact change attribution. */
  tools?: ReadonlyMap<string, number>
}

/** Measure a `request/header.tools` value for shift detection. */
export function observeHeaderTools(tools: unknown): HeaderToolsObservation {
  const parsed = parseHeaderToolDefs(tools)
  const map = new Map<string, number>()
  for (const item of parsed) {
    map.set(item.name, (map.get(item.name) ?? 0) + item.weight)
  }
  return {
    tokens: estimateHeuristicTokens(tools),
    count: countToolDefs(tools),
    ...(map.size > 0 ? { tools: map } : {}),
  }
}

/**
 * Detect a significant tool-registry change against the previous header. The
 * first observed header is the cold-start baseline and never reports a shift.
 */
export function detectToolsShift(
  previous: HeaderToolsObservation | undefined,
  current: HeaderToolsObservation,
  seq: number,
): ContextStaticShift | undefined {
  if (previous === undefined) return undefined
  const deltaTokens = current.tokens - previous.tokens
  const toolCountDelta = current.count - previous.count
  if (Math.abs(deltaTokens) < MIN_STATIC_SHIFT_TOKENS && toolCountDelta === 0) return undefined
  if (deltaTokens === 0 && toolCountDelta === 0) return undefined
  const rawItems = previous.tools !== undefined || current.tools !== undefined
    ? diffWeightedNamedMap(
        previous.tools ?? new Map<string, number>(),
        current.tools ?? new Map<string, number>(),
        50,
      )
    : []
  return {
    reason: 'tools-changed',
    seq,
    deltaTokens,
    toolCountDelta,
    ...finalizeShiftItems(rawItems),
  }
}

/** Heuristic observation of one `system/message` for shift detection. */
export interface SystemShiftObservation {
  tokens: number
  /** Optional sanitized active section weights for section-level attribution. */
  sections?: ReadonlyMap<string, number>
}

/** Measure a `system/message` payload for shift detection. */
export function observeSystemShift(data: unknown): SystemShiftObservation {
  const analysis = analyzeSystemNode(data)
  let sections: Map<string, number> | undefined
  if (analysis.sections !== undefined && analysis.sections.length > 0) {
    sections = new Map<string, number>()
    for (const sec of analysis.sections) {
      if (sec.name === '') continue
      sections.set(sec.name, (sections.get(sec.name) ?? 0) + nonNegativeInt(sec.weight))
    }
  }
  return {
    tokens: analysis.tokens,
    ...(sections !== undefined && sections.size > 0 ? { sections } : {}),
  }
}

/**
 * Detect a significant system-prompt change against the previous
 * `system/message`. The first observed message is the cold-start baseline.
 */
export function detectSystemShift(
  previous: number | SystemShiftObservation | undefined,
  current: number | SystemShiftObservation,
  seq: number,
): ContextStaticShift | undefined {
  if (previous === undefined) return undefined
  const prevTokens = typeof previous === 'number' ? previous : previous.tokens
  const currTokens = typeof current === 'number' ? current : current.tokens
  if (currTokens <= 0) return undefined
  const deltaTokens = currTokens - prevTokens
  if (Math.abs(deltaTokens) < MIN_STATIC_SHIFT_TOKENS) return undefined
  const prevSections = typeof previous === 'number' ? undefined : previous.sections
  const currSections = typeof current === 'number' ? undefined : current.sections
  const rawItems = prevSections !== undefined || currSections !== undefined
    ? diffWeightedNamedMap(
        prevSections ?? new Map<string, number>(),
        currSections ?? new Map<string, number>(),
        50,
      )
    : []
  return {
    reason: 'system-changed',
    seq,
    deltaTokens,
    ...finalizeShiftItems(rawItems),
  }
}

/** Optional token-basis override when detecting a dynamic injection shift. */
export interface InjectedShiftOptions {
  /** Official host per-node token count when available. */
  officialNodeTokens?: number | undefined
}

function resolveInjectedNodeTokens(
  data: Record<string, unknown> | undefined,
  options?: InjectedShiftOptions,
): number {
  if (
    options?.officialNodeTokens !== undefined
    && Number.isFinite(options.officialNodeTokens)
    && options.officialNodeTokens > 0
  ) {
    return Math.round(options.officialNodeTokens)
  }
  return estimateUserMessageTokens(data)
}

/**
 * Detect a concrete skill-body load on a `user/message` (`source.kind === 'skill-invocation'`).
 * Cold-start catalogs (`skill-catalog`) and baseline workspace rules (`agent-instructions`)
 * are tracked separately so initial session setup never masquerades as a skill load.
 */
export function detectInjectedSkillShift(
  event: ContextSurfaceEventLike,
  seq: number,
  options?: InjectedShiftOptions,
): ContextStaticShift | undefined {
  if (event.type !== 'user/message') return undefined
  const data = asRecord(event.data)
  const { kind } = userMessageSource(data)
  if (kind !== 'skill-invocation') return undefined
  const tokens = resolveInjectedNodeTokens(data, options)
  if (tokens < MIN_STATIC_SHIFT_TOKENS) return undefined
  const source = asRecord(data?.source) ?? asRecord(asRecord(data?.message)?.source)
  const name = typeof source?.name === 'string' ? sanitizeSingleLine(source.name, MAX_TOOL_NAME_CHARS) : ''
  const items: ContextStaticShiftItem[] = name !== ''
    ? [{ action: 'add', label: name, deltaTokens: tokens }]
    : []
  return {
    reason: 'skill-injected',
    seq,
    deltaTokens: tokens,
    ...finalizeShiftItems(items),
  }
}

/** Observed skill-catalog baseline for detecting mid-session catalog updates. */
export interface SkillCatalogObservation {
  tokens: number
  names: ReadonlySet<string>
}

/**
 * Track `skill-catalog` messages across a session. The initial cold-start
 * catalog only establishes the baseline; subsequent updates report concrete
 * added/removed skill names.
 */
export function detectSkillCatalogShift(
  previous: SkillCatalogObservation | undefined,
  event: ContextSurfaceEventLike,
  seq: number,
  options?: InjectedShiftOptions,
): { next: SkillCatalogObservation | undefined; shift?: ContextStaticShift } {
  if (event.type !== 'user/message') return { next: previous }
  const data = asRecord(event.data)
  const { kind, form } = userMessageSource(data)
  if (kind !== 'skill-catalog' && form !== 'catalog') return { next: previous }

  const source = asRecord(data?.source) ?? asRecord(asRecord(data?.message)?.source)
  const rawEntries = Array.isArray(source?.entries) ? source.entries : []
  const names = new Set<string>()
  for (const raw of rawEntries) {
    const entry = asRecord(raw)
    if (entry === undefined || typeof entry.name !== 'string') continue
    const label = sanitizeSingleLine(entry.name, MAX_TOOL_NAME_CHARS)
    if (label !== '') names.add(label)
  }
  const tokens = resolveInjectedNodeTokens(data, options)
  const next: SkillCatalogObservation = { tokens, names }

  // Cold-start baseline: initial skill catalog is never reported as a recent shift.
  if (previous === undefined && source?.update !== true) {
    return { next }
  }

  const items: ContextStaticShiftItem[] = []
  if (previous !== undefined) {
    for (const name of names) {
      if (!previous.names.has(name)) items.push({ action: 'add', label: name })
    }
    for (const name of previous.names) {
      if (!names.has(name)) items.push({ action: 'remove', label: name })
    }
  } else {
    for (const name of names) {
      items.push({ action: 'update', label: name })
    }
  }

  if (items.length === 0 && tokens < MIN_STATIC_SHIFT_TOKENS) {
    return { next }
  }
  return {
    next,
    shift: {
      reason: 'skill-catalog-changed',
      seq,
      deltaTokens: tokens,
      ...finalizeShiftItems(items),
    },
  }
}

/** Observed `agent-instructions` baseline state for detecting mid-session rule changes. */
export interface AgentInstructionsObservation {
  seenBaseline: true
  paths: ReadonlySet<string>
}

/**
 * Track `agent-instructions` (`AGENTS.md`) injections across a session. The
 * initial startup baseline only establishes state; mid-session nested/edited/
 * removed instruction batches report the exact changed file paths.
 */
export function detectInstructionsShift(
  previous: AgentInstructionsObservation | undefined,
  event: ContextSurfaceEventLike,
  seq: number,
  options?: InjectedShiftOptions,
): { next: AgentInstructionsObservation | undefined; shift?: ContextStaticShift } {
  if (event.type !== 'user/message') return { next: previous }
  const data = asRecord(event.data)
  const { kind } = userMessageSource(data)
  if (kind !== 'agent-instructions') return { next: previous }

  const source = asRecord(data?.source) ?? asRecord(asRecord(data?.message)?.source)
  const rawChanges = Array.isArray(source?.changes) ? source.changes : []
  const nextPaths = new Set<string>(source?.baseline === true ? [] : (previous?.paths ?? []))
  const items: ContextStaticShiftItem[] = []
  for (const raw of rawChanges) {
    const change = asRecord(raw)
    if (change === undefined || typeof change.path !== 'string') continue
    const label = sanitizeSingleLine(change.path, MAX_DETAIL_PATH_CHARS)
    if (label === '') continue
    if (change.action === 'remove') {
      nextPaths.delete(label)
      items.push({ action: 'remove', label })
    } else if (change.action === 'replace') {
      nextPaths.add(label)
      items.push({ action: 'update', label })
    } else {
      nextPaths.add(label)
      items.push({ action: 'add', label })
    }
  }

  const next: AgentInstructionsObservation = { seenBaseline: true, paths: nextPaths }
  // Cold-start baseline: the first workspace instructions message is never reported as a shift.
  if (previous === undefined && source?.baseline !== false) {
    return { next }
  }

  const tokens = resolveInjectedNodeTokens(data, options)
  if (items.length === 0 && tokens < MIN_STATIC_SHIFT_TOKENS) {
    return { next }
  }
  return {
    next,
    shift: {
      reason: 'instructions-changed',
      seq,
      deltaTokens: tokens,
      ...finalizeShiftItems(items),
    },
  }
}

/** Scale a heuristic static shift's token deltas onto an official projection basis. */
export function scaleStaticShift(shift: ContextStaticShift, scale: number): ContextStaticShift {
  if (!Number.isFinite(scale) || scale <= 0 || Math.abs(scale - 1) < 0.01) return shift
  const scaleSigned = (value: number): number => {
    if (value === 0) return 0
    const scaled = Math.round(value * scale)
    return scaled === 0 ? (value > 0 ? 1 : -1) : scaled
  }
  const deltaTokens = scaleSigned(shift.deltaTokens)
  const items = shift.items?.map(item => (
    item.deltaTokens !== undefined
      ? { ...item, deltaTokens: scaleSigned(item.deltaTokens) }
      : item
  ))
  return {
    ...shift,
    deltaTokens,
    ...(items !== undefined ? { items } : {}),
  }
}

/** Build the compaction shift of one successful `compaction/end`. */
export function detectCompactionShift(
  seq: number,
  shadowedTokenCount: number,
): ContextStaticShift | undefined {
  const shadowed = nonNegativeInt(shadowedTokenCount)
  if (shadowed <= 0) return undefined
  return { reason: 'compaction', seq, deltaTokens: -shadowed }
}

/**
 * Pick the latest significant shift. Any dynamic-injection shift (skill load,
 * skill catalog update, or workspace instruction change) that a later
 * compaction already replaced is no longer part of the live surface and is
 * dropped.
 */
export function selectLastStaticShift(
  candidates: readonly ContextStaticShift[],
  latestCompactionEndSeq: number,
): ContextStaticShift | undefined {
  let best: ContextStaticShift | undefined
  for (const candidate of candidates) {
    const isDynamicInjection = candidate.reason === 'skill-injected'
      || candidate.reason === 'skill-catalog-changed'
      || candidate.reason === 'instructions-changed'
    if (isDynamicInjection && candidate.seq <= latestCompactionEndSeq) continue
    if (best === undefined || candidate.seq >= best.seq) best = candidate
  }
  return best
}

/** Heuristic first-level bucket weights of the live surface. */
export interface CompositionHeuristicBuckets {
  systemTokens: number
  toolsDefTokens: number
  conversationTokens: number
  reasoningTokens: number
  toolTokens: number
}

/** One metadata-only entry extracted from an injected surface node (never prose). */
export interface InjectedDetailFact {
  label: string
  /** Optional relative weight for proportional normalization; omitted for pure lists. */
  weight?: number
  /** True when this change explicitly removes `label` (e.g. `agent-instructions` removal). */
  removed?: true
}

/**
 * Extract metadata-only detail facts (instruction file paths, skill names,
 * snapshot section names or producer source kinds) from one injected surface
 * node. Never retains prompt text, descriptions, notices or file bodies.
 */
export function extractInjectedDetailFacts(
  event: ContextSurfaceEventLike,
  category: InjectedContextCategory,
  nodeTokens: number,
): { replace?: true; items: InjectedDetailFact[] } {
  const data = asRecord(event.data)
  const message = asRecord(data?.message)
  const source = asRecord(data?.source) ?? asRecord(message?.source)
  const weight = Math.max(1, nonNegativeInt(nodeTokens))

  if (category === 'agent-instructions') {
    const changes = Array.isArray(source?.changes) ? source.changes : undefined
    if (changes === undefined) return { items: [] }
    const items: InjectedDetailFact[] = []
    for (const raw of changes) {
      const change = asRecord(raw)
      if (change === undefined || typeof change.path !== 'string') continue
      const label = sanitizeSingleLine(change.path, MAX_DETAIL_PATH_CHARS)
      if (label === '') continue
      if (change.action === 'remove') items.push({ label, removed: true })
      else items.push({ label })
    }
    return { ...(source?.baseline === true ? { replace: true as const } : {}), items }
  }

  if (category === 'skill-catalog') {
    const entries = Array.isArray(source?.entries) ? source.entries : undefined
    if (entries === undefined) return { items: [] }
    const items: InjectedDetailFact[] = []
    for (const raw of entries) {
      const entry = asRecord(raw)
      if (entry === undefined || typeof entry.name !== 'string') continue
      const label = sanitizeSingleLine(entry.name, MAX_TOOL_NAME_CHARS)
      if (label !== '') items.push({ label })
    }
    return { ...(source?.update === true ? { replace: true as const } : {}), items }
  }

  if (category === 'skill-invocation') {
    const name = typeof source?.name === 'string' ? sanitizeSingleLine(source.name, MAX_TOOL_NAME_CHARS) : ''
    return { items: name !== '' ? [{ label: name, weight }] : [] }
  }

  if (category === 'runtime-snapshot') {
    const sections = Array.isArray(source?.sections) ? source.sections : undefined
    if (sections !== undefined && sections.length > 0) {
      const items: InjectedDetailFact[] = []
      for (const raw of sections) {
        const section = asRecord(raw)
        if (section === undefined || typeof section.name !== 'string') continue
        const label = sanitizeSingleLine(section.name, MAX_MCP_SERVER_NAME_CHARS)
        if (label === '') continue
        const sectionWeight = typeof section.text === 'string' && section.text.length > 0
          ? Math.max(1, estimateHeuristicTokens(section.text))
          : 1
        items.push({ label, weight: sectionWeight })
      }
      if (items.length > 0) return { items }
    }
    const kind = typeof source?.kind === 'string' ? sanitizeSingleLine(source.kind, MAX_MCP_SERVER_NAME_CHARS) : ''
    return { items: kind !== '' ? [{ label: kind, weight }] : [] }
  }

  // `developer` and `notice-and-other`: report only producer `source.kind` (never summary/body).
  const kind = typeof source?.kind === 'string' ? sanitizeSingleLine(source.kind, MAX_MCP_SERVER_NAME_CHARS) : ''
  return { items: kind !== '' ? [{ label: kind, weight }] : [] }
}

/** One injected category's live node count, heuristic tokens and optional metadata details. */
export interface InjectedCategoryFact {
  category: InjectedContextCategory
  count: number
  tokens: number
  details?: readonly InjectedDetailFact[]
}

/** Heuristic dynamic-window weights of the live surface. */
export interface CompositionDynamicFacts {
  conversationTokens: number
  summaryTokens: number
  summaryCount: number
  injectedByCategory: readonly InjectedCategoryFact[]
}

/** Heuristic system-prompt detail of the live surface. */
export interface CompositionSystemFacts {
  /** Heuristic tokens of every live `system/message` node. */
  rawTokens: number
  /** Heuristic tokens of the in-prompt skill index blocks. */
  rawSkillCatalogTokens: number
  /** Active section count; absent when no live node carried structured sections. */
  sectionCount?: number
  /** Active section weights collected from live `system/message` nodes. */
  sections?: readonly SystemSectionFact[]
}

/** Complete input of {@link buildContextComposition}. */
export interface BuildContextCompositionInput {
  /** Active prompt tokens; normalized to a non-negative integer. */
  activeTokens: number
  /** Official host `contextBreakdown` projection, when the host reported all three figures. */
  hostProjection?: {
    systemTokens?: number | undefined
    toolsTokens?: number | undefined
    messageTokens?: number | undefined
  } | undefined
  heuristic: CompositionHeuristicBuckets
  dynamic: CompositionDynamicFacts
  system: CompositionSystemFacts
  toolDefs: readonly RawToolDefItem[]
  lastStaticShift?: ContextStaticShift | undefined
}

/** Output of {@link buildContextComposition}. */
export interface BuildContextCompositionResult {
  /** Normalized active tokens the buckets reconcile with. */
  activeTokens: number
  buckets: ContextCompositionSnapshot['buckets']
  breakdown: ContextCompositionBreakdown
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Build the first-level buckets and the second-level breakdown of one session's
 * live surface, under the five conservation invariants:
 *
 * 1. `systemAndToolsDefTokens === systemPromptTokens + toolsDefTokens`
 * 2. the four first-level buckets sum strictly to `activeTokens`
 * 3. `fixed.system.tokens === buckets.systemPromptTokens`
 * 4. `fixed.tools.tokens === buckets.toolsDefTokens`, and with at least one
 *    tool the group tokens sum strictly to it
 * 5. `dynamic.conversationTokens + dynamic.injectedTokens + dynamic.summaryTokens
 *    === buckets.conversationAndInjectedTokens`, and the injected categories sum
 *    strictly to `dynamic.injectedTokens`
 *
 * Paths: official projection (static base scaled down when it alone exceeds the
 * active total), heuristic fallback over all five buckets, and the
 * no-event / zero-active fallback that keeps everything in conversation.
 */
export function buildContextComposition(input: BuildContextCompositionInput): BuildContextCompositionResult {
  const activeTokens = nonNegativeInt(input.activeTokens)
  const hSystem = nonNegativeInt(input.heuristic.systemTokens)
  const hTools = nonNegativeInt(input.heuristic.toolsDefTokens)
  const hConversation = nonNegativeInt(input.heuristic.conversationTokens)
  const hReasoning = nonNegativeInt(input.heuristic.reasoningTokens)
  const hTool = nonNegativeInt(input.heuristic.toolTokens)
  const heuristicSum = hSystem + hTools + hConversation + hReasoning + hTool

  const projection = input.hostProjection
  const official = projection !== undefined
    && isFiniteNumber(projection.systemTokens)
    && isFiniteNumber(projection.toolsTokens)
    && isFiniteNumber(projection.messageTokens)
    ? {
      systemTokens: Math.max(0, Math.round(projection.systemTokens)),
      toolsTokens: Math.max(0, Math.round(projection.toolsTokens)),
    }
    : undefined

  let staticBasis: ContextCompositionBreakdown['staticBasis']
  let systemPrompt = 0
  let toolsDef = 0
  let conversationAndInjected = 0
  let activeReasoning = 0
  let toolCallsAndResults = 0

  if (official !== undefined) {
    staticBasis = 'official-projection'
    if (official.systemTokens + official.toolsTokens <= activeTokens) {
      systemPrompt = official.systemTokens
      toolsDef = official.toolsTokens
    } else {
      const scaled = allocateProportionalTokens(activeTokens, [official.systemTokens, official.toolsTokens])
      systemPrompt = scaled[0] ?? 0
      toolsDef = scaled[1] ?? 0
    }
    const messageBudget = Math.max(0, activeTokens - systemPrompt - toolsDef)
    if (hConversation + hReasoning + hTool > 0) {
      const allocated = allocateProportionalTokens(messageBudget, [hConversation, hReasoning, hTool])
      conversationAndInjected = allocated[0] ?? 0
      activeReasoning = allocated[1] ?? 0
      toolCallsAndResults = allocated[2] ?? 0
    } else {
      conversationAndInjected = messageBudget
    }
  } else if (heuristicSum > 0 && activeTokens > 0) {
    staticBasis = 'heuristic-fallback'
    const allocated = allocateProportionalTokens(
      activeTokens,
      [hSystem, hTools, hConversation, hReasoning, hTool],
    )
    systemPrompt = allocated[0] ?? 0
    toolsDef = allocated[1] ?? 0
    conversationAndInjected = allocated[2] ?? 0
    activeReasoning = allocated[3] ?? 0
    toolCallsAndResults = allocated[4] ?? 0
  } else {
    staticBasis = 'heuristic-fallback'
    conversationAndInjected = activeTokens
  }

  // Dynamic window: one allocation over chat + every category + summary keeps
  // the three parts and the per-category shares exact by construction.
  const categoryFacts: InjectedCategoryFact[] = INJECTED_CONTEXT_CATEGORIES.map((category) => {
    const found = input.dynamic.injectedByCategory.find(item => item.category === category)
    return {
      category,
      count: Math.max(0, Math.floor(nonNegativeInt(found?.count))),
      tokens: nonNegativeInt(found?.tokens),
      ...(found?.details !== undefined && found.details.length > 0 ? { details: found.details } : {}),
    }
  })
  const hChat = nonNegativeInt(input.dynamic.conversationTokens)
  const hSummary = nonNegativeInt(input.dynamic.summaryTokens)
  const dynamicRawSum = hChat + hSummary + categoryFacts.reduce((sum, fact) => sum + fact.tokens, 0)

  const categoryTokens = new Map<InjectedContextCategory, number>()
  let conversationTokens = 0
  let summaryTokens = 0
  if (dynamicRawSum > 0) {
    const allocated = allocateProportionalTokens(
      conversationAndInjected,
      [hChat, ...categoryFacts.map(fact => fact.tokens), hSummary],
    )
    conversationTokens = allocated[0] ?? 0
    for (let index = 0; index < categoryFacts.length; index += 1) {
      const fact = categoryFacts[index]
      if (fact === undefined) continue
      categoryTokens.set(fact.category, allocated[index + 1] ?? 0)
    }
    summaryTokens = allocated[categoryFacts.length + 1] ?? 0
  } else {
    conversationTokens = conversationAndInjected
    for (const fact of categoryFacts) categoryTokens.set(fact.category, 0)
  }

  const normalizeDetailEntries = (
    details: readonly InjectedDetailFact[] | undefined,
    totalTokens: number,
  ): BreakdownDetailEntry[] | undefined => {
    if (details === undefined || details.length === 0) return undefined
    const merged = new Map<string, { weight?: number }>()
    for (const item of details) {
      if (item.removed === true) {
        merged.delete(item.label)
        continue
      }
      const prev = merged.get(item.label)
      if (item.weight !== undefined && item.weight > 0) {
        merged.set(item.label, { weight: (prev?.weight ?? 0) + item.weight })
      } else if (prev === undefined) {
        merged.set(item.label, {})
      }
    }
    if (merged.size === 0) return undefined
    const entries = [...merged.entries()]
    const allWeighted = entries.every(([, meta]) => meta.weight !== undefined && meta.weight > 0)
    if (allWeighted) {
      const weights = entries.map(([, meta]) => meta.weight ?? 0)
      const shares = allocateProportionalTokens(totalTokens, weights)
      return entries
        .map(([label], index): BreakdownDetailEntry => ({ label, tokens: shares[index] ?? 0 }))
        .sort((left, right) => ((right.tokens ?? 0) - (left.tokens ?? 0))
          || (left.label < right.label ? -1 : left.label > right.label ? 1 : 0))
        .slice(0, MAX_INJECTED_DETAIL_ENTRIES)
    }
    return entries
      .slice(0, MAX_INJECTED_DETAIL_ENTRIES)
      .map(([label]): BreakdownDetailEntry => ({ label }))
  }

  const injectedByCategory: InjectedContextCategoryItem[] = categoryFacts
    .filter(fact => fact.count > 0 || (categoryTokens.get(fact.category) ?? 0) > 0)
    .map((fact) => {
      const tokens = categoryTokens.get(fact.category) ?? 0
      const entries = normalizeDetailEntries(fact.details, tokens)
      return {
        category: fact.category,
        count: fact.count,
        tokens,
        ...(entries !== undefined && entries.length > 0 ? { entries } : {}),
      }
    })
    .sort((left, right) => (right.tokens - left.tokens)
      || (INJECTED_CONTEXT_CATEGORIES.indexOf(left.category) - INJECTED_CONTEXT_CATEGORIES.indexOf(right.category)))
  const injectedTokens = injectedByCategory.reduce((sum, item) => sum + item.tokens, 0)

  const dynamic: DynamicContextBreakdown = {
    conversationTokens,
    injectedTokens,
    injectedByCategory,
    summaryTokens,
    summaryCount: Math.max(0, Math.floor(nonNegativeInt(input.dynamic.summaryCount))),
  }

  const rawSystemTotal = nonNegativeInt(input.system.rawTokens)
  const rawSkillCatalog = nonNegativeInt(input.system.rawSkillCatalogTokens)
  const skillCatalogTokens = rawSystemTotal > 0 && rawSkillCatalog > 0
    ? Math.min(systemPrompt, Math.round(systemPrompt * (rawSkillCatalog / rawSystemTotal)))
    : 0
  let systemSections: BreakdownDetailEntry[] | undefined
  if (input.system.sections !== undefined && input.system.sections.length > 0) {
    const mergedSections = new Map<string, number>()
    for (const sec of input.system.sections) {
      if (sec.name === '') continue
      mergedSections.set(sec.name, (mergedSections.get(sec.name) ?? 0) + nonNegativeInt(sec.weight))
    }
    if (mergedSections.size > 0) {
      const list = [...mergedSections.entries()]
      const weightSum = list.reduce((sum, [, weight]) => sum + weight, 0)
      if (weightSum > 0) {
        const shares = allocateProportionalTokens(systemPrompt, list.map(([, weight]) => weight))
        systemSections = list
          .map(([label], index): BreakdownDetailEntry => ({ label, tokens: shares[index] ?? 0 }))
          .sort((left, right) => ((right.tokens ?? 0) - (left.tokens ?? 0))
            || (left.label < right.label ? -1 : left.label > right.label ? 1 : 0))
          .slice(0, MAX_SYSTEM_SECTION_ENTRIES)
      } else {
        systemSections = list
          .slice(0, MAX_SYSTEM_SECTION_ENTRIES)
          .map(([label]): BreakdownDetailEntry => ({ label }))
      }
    }
  }
  const system: SystemPromptBreakdown = {
    tokens: systemPrompt,
    ...(skillCatalogTokens > 0 ? { skillCatalogTokens } : {}),
    ...(input.system.sectionCount !== undefined
      ? { sectionCount: Math.max(0, Math.floor(nonNegativeInt(input.system.sectionCount))) }
      : {}),
    ...(systemSections !== undefined && systemSections.length > 0 ? { sections: systemSections } : {}),
  }

  const tools: ToolsDefBreakdown = buildToolsDefBreakdown(input.toolDefs, toolsDef)

  return {
    activeTokens,
    buckets: {
      systemAndToolsDefTokens: systemPrompt + toolsDef,
      systemPromptTokens: systemPrompt,
      toolsDefTokens: toolsDef,
      conversationAndInjectedTokens: conversationAndInjected,
      activeReasoningTokens: activeReasoning,
      toolCallsAndResultsTokens: toolCallsAndResults,
    },
    breakdown: {
      staticBasis,
      fixed: { system, tools },
      dynamic,
      ...(input.lastStaticShift !== undefined ? { lastStaticShift: input.lastStaticShift } : {}),
    },
  }
}
