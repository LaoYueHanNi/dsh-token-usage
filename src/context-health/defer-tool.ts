/**
 * Root-session active compaction deferral tool (`defer_compaction`).
 *
 * Companion to `compact_context`: allows the model to explicitly decline a
 * context-health compaction advisory with a concise reason (ideally <= 10
 * Chinese characters or <= 6 English words) while running in parallel with
 * its normal work tools (`isConcurrencySafe: () => true`), avoiding any extra
 * LLM round-trip and feeding structured cooldown telemetry back to the
 * coordinator and usage dashboards.
 *
 * @module token-usage/context-health/defer-tool
 */

import {
  defineTool,
  ToolArgsError,
  type GenericCallView,
  type GenericResultView,
  type ToolDefinition,
} from '@deepseek-ai/dsh-tools'

/** Model-facing tool name for explicit compaction deferral. */
export const DEFER_COMPACTION_TOOL_NAME = 'defer_compaction'

const MAX_REASON_CHARS = 120

/** Validated deferral request handed from the tool to the coordinator. */
export interface DeferCompactionRequest {
  reason: string
}

/** Structured JSON result returned by `defer_compaction`. */
export interface DeferCompactionToolOutput {
  status: 'recorded' | 'disabled' | 'unavailable'
  reason: string
  cooldownSteps?: number
  advisoryLevel?: 'warn' | 'critical'
  advisoryTrigger?: string
  occupancyPct?: number
  note: string
}

/** Host execution callback supplied by {@link ActiveCompactionCoordinator}. */
export interface DeferCompactionToolOptions {
  recordDeferral: (
    agent: unknown,
    request: DeferCompactionRequest,
  ) => Promise<DeferCompactionToolOutput> | DeferCompactionToolOutput
}

/**
 * Create the `defer_compaction` tool definition (mounted alongside
 * `compact_context` exclusively on root main sessions when active compaction
 * collaboration is enabled).
 */
export function createDeferCompactionTool(options: DeferCompactionToolOptions): ToolDefinition {
  return defineTool({
    name: DEFER_COMPACTION_TOOL_NAME,
    description:
      'Explicitly defer/decline a context-health compaction advisory while continuing your current tool workflow. Safe to call in parallel with other tools. Provide a crisp reason (<=10 Chinese chars or <=6 English words, e.g. "正在收尾单测" or "mid-edit"). Only call when continuing tool work; do not call solely to decline on a final plain-text reply.',
    timeoutMs: 5_000,
    isConcurrencySafe: () => true,
    parameters: {
      reason: {
        type: 'string',
        required: true,
        description:
          'Ultra-brief reason for deferring compaction right now (prefer <=10 Chinese characters or <=6 English words; max 120 chars).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: {
            type: 'string',
            enum: ['recorded', 'disabled', 'unavailable'],
            required: true,
          },
          reason: {
            type: 'string',
            required: true,
          },
          cooldownSteps: { type: 'integer' },
          advisoryLevel: {
            type: 'string',
            enum: ['warn', 'critical'],
          },
          advisoryTrigger: { type: 'string' },
          occupancyPct: { type: 'integer' },
          note: {
            type: 'string',
            required: true,
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      presentationMeta: (_args, value) => ({
        status: value.status,
        reason: value.reason,
        ...(value.cooldownSteps !== undefined ? { cooldownSteps: value.cooldownSteps } : {}),
        ...(value.advisoryLevel !== undefined ? { advisoryLevel: value.advisoryLevel } : {}),
        ...(value.advisoryTrigger !== undefined ? { advisoryTrigger: value.advisoryTrigger } : {}),
        ...(value.occupancyPct !== undefined ? { occupancyPct: value.occupancyPct } : {}),
      }),
    },
    presentCall: (args): GenericCallView => {
      const reason = typeof args.reason === 'string' && args.reason.trim() !== ''
        ? args.reason.trim()
        : 'defer compaction'
      const clipped = reason.length > 40 ? `${reason.slice(0, 39)}…` : reason
      return {
        card: 'generic',
        kind: 'other',
        title: `Defer compaction: ${clipped}`,
        rawInput: args,
      }
    },
    presentResult: (_args, result): GenericResultView | undefined => {
      if (result.isError) {
        return { card: 'generic', title: 'Compaction deferral failed' }
      }
      const meta = typeof result.meta === 'object' && result.meta !== null && !Array.isArray(result.meta)
        ? result.meta as Record<string, unknown>
        : undefined
      if (meta === undefined) return undefined
      const status = typeof meta.status === 'string' ? meta.status : 'unknown'
      const reason = typeof meta.reason === 'string' && meta.reason.trim() !== '' ? ` · ${meta.reason.trim()}` : ''
      if (status === 'recorded') {
        const cooldown = typeof meta.cooldownSteps === 'number' && meta.cooldownSteps > 0
          ? ` (cooldown ${String(meta.cooldownSteps)} steps)`
          : ''
        return { card: 'generic', title: `Compaction deferred${reason}${cooldown}` }
      }
      return { card: 'generic', title: `Compaction deferral ${status}${reason}` }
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
      if (violations.length > 0) {
        throw new ToolArgsError(violations)
      }
      return options.recordDeferral(exec.agent, { reason })
    },
  })
}
