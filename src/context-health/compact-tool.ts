/**
 * Root-session active context compaction tool (`compact_context`).
 *
 * Schedules a balanced inter-step `compaction.compactRegion()` transaction
 * that executes after `await next()` inside `agent/pre-step` on the very next
 * step boundary — preserving tool-pairing balance, respecting host `reject`
 * gates, and never mutating the live surface while a tool call is open.
 *
 * @module token-usage/context-health/compact-tool
 */

import {
  defineTool,
  ToolArgsError,
  type GenericCallView,
  type GenericResultView,
  type ToolDefinition,
} from '@deepseek-ai/dsh-tools'

/** Model-facing tool name. */
export const COMPACT_CONTEXT_TOOL_NAME = 'compact_context'

/** Supported tail-retention modes for active compaction. */
export const COMPACT_RETAIN_MODES = ['normal', 'aggressive'] as const

/** One of {@link COMPACT_RETAIN_MODES}. */
export type CompactRetainMode = typeof COMPACT_RETAIN_MODES[number]

const MAX_REASON_CHARS = 240

/** Validated compaction request handed from the tool to the coordinator. */
export interface CompactContextRequest {
  reason: string
  retainRecent: CompactRetainMode
}

/** Forward-consistent JSON result returned by `compact_context`. */
export interface CompactContextToolOutput {
  status: 'scheduled' | 'skipped' | 'disabled' | 'unavailable'
  mode?: CompactRetainMode
  note: string
  activeTokensBefore?: number
  estimatedCompactableTokens?: number
  retainedTailTokens?: number
}

/** Host execution callback supplied by {@link ActiveCompactionCoordinator}. */
export interface CompactContextToolOptions {
  scheduleCompaction: (
    agent: unknown,
    request: CompactContextRequest,
  ) => Promise<CompactContextToolOutput> | CompactContextToolOutput
  /** Optional hook notified when argument validation fails so the coordinator does not misattribute a retryable attempt as ignored. */
  onArgsRejected?: (agent: unknown, violations: readonly string[]) => void
}

/**
 * Create the `compact_context` tool definition (exclusively mounted on root
 * main sessions when active compaction tool exposure is enabled).
 */
export function createCompactContextTool(options: CompactContextToolOptions): ToolDefinition {
  return defineTool({
    name: COMPACT_CONTEXT_TOOL_NAME,
    description:
      'Schedule a safe, balanced context compaction before the next reasoning step to clear accumulated tool outputs and stale history while preserving verified state. Only use at coherent sub-task boundaries (not mid-edit or mid-error-diagnosis).',
    timeoutMs: 5_000,
    isConcurrencySafe: () => false,
    parameters: {
      reason: {
        type: 'string',
        required: true,
        description: 'Brief reason for compacting now (1 to 240 characters, e.g. "调研完成准备改代码" or "phase done").',
      },
      retain_recent: {
        type: 'string',
        enum: COMPACT_RETAIN_MODES,
        default: 'normal',
        description:
          "How much recent history to keep uncompacted: 'normal' (default — keeps recent ~16% tail window; use within the same task when upcoming steps still rely on recently read files or tool outputs to avoid re-reading) or 'aggressive' (folds full history including recent outputs into one host-generated summary checkpoint; use at clean task/phase handoffs or after large read-only exploration whose raw outputs are no longer needed).",
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: {
            type: 'string',
            enum: ['scheduled', 'skipped', 'disabled', 'unavailable'],
            required: true,
          },
          mode: {
            type: 'string',
            enum: COMPACT_RETAIN_MODES,
          },
          note: {
            type: 'string',
            required: true,
          },
          activeTokensBefore: { type: 'integer' },
          estimatedCompactableTokens: { type: 'integer' },
          retainedTailTokens: { type: 'integer' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      presentationMeta: (_args, value) => ({
        status: value.status,
        ...(value.mode !== undefined ? { mode: value.mode } : {}),
        ...(value.activeTokensBefore !== undefined ? { activeTokensBefore: value.activeTokensBefore } : {}),
        ...(value.estimatedCompactableTokens !== undefined
          ? { estimatedCompactableTokens: value.estimatedCompactableTokens }
          : {}),
      }),
    },
    presentCall: (args): GenericCallView => {
      const mode = args.retain_recent ?? 'normal'
      const reason = typeof args.reason === 'string' && args.reason.trim() !== ''
        ? args.reason.trim()
        : 'context compaction'
      return {
        card: 'generic',
        kind: 'other',
        title: `Compact context (${mode}): ${reason.length > 60 ? `${reason.slice(0, 59)}…` : reason}`,
        rawInput: args,
      }
    },
    presentResult: (_args, result): GenericResultView | undefined => {
      if (result.isError) {
        return { card: 'generic', title: 'Context compaction request failed' }
      }
      const meta = typeof result.meta === 'object' && result.meta !== null && !Array.isArray(result.meta)
        ? result.meta as Record<string, unknown>
        : undefined
      if (meta === undefined) return undefined
      const status = typeof meta.status === 'string' ? meta.status : 'unknown'
      const mode = typeof meta.mode === 'string' ? ` (${meta.mode})` : ''
      if (status === 'scheduled') {
        const compactable = typeof meta.estimatedCompactableTokens === 'number'
          ? ` · ~${String(Math.round(meta.estimatedCompactableTokens / 1000))}K tokens`
          : ''
        return { card: 'generic', title: `Compaction scheduled${mode}${compactable}` }
      }
      return { card: 'generic', title: `Compaction ${status}${mode}` }
    },
    execute: async (args, exec) => {
      if (exec.signal?.aborted) {
        throw exec.signal.reason ?? new Error('aborted')
      }
      const violations: string[] = []
      const rawReason = typeof args.reason === 'string' ? args.reason.trim().replace(/\s+/g, ' ') : ''
      let reason = rawReason
      if (rawReason.length === 0) {
        violations.push(`reason must be a non-empty string (at most ${String(MAX_REASON_CHARS)} characters)`)
      } else if (rawReason.length > MAX_REASON_CHARS) {
        reason = `${rawReason.slice(0, MAX_REASON_CHARS - 1)}…`
      }
      const retainRecent: CompactRetainMode = args.retain_recent ?? 'normal'
      if (retainRecent !== 'normal' && retainRecent !== 'aggressive') {
        violations.push("retain_recent must be 'normal' or 'aggressive'")
      }
      if (violations.length > 0) {
        options.onArgsRejected?.(exec.agent, violations)
        throw new ToolArgsError(violations)
      }

      return options.scheduleCompaction(exec.agent, {
        reason,
        retainRecent,
      })
    },
  })
}
