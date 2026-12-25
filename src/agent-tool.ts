/**
 * Lightweight read-only agent tool (`token_usage_stats`) allowing models to
 * inspect recorded token usage, billed costs, spending budget status, optional
 * context health & tool/MCP re-read attribution, and cached provider quotas
 * without touching raw prompts, tool bodies, or API keys.
 *
 * @module token-usage/agent-tool
 */

import {
  defineTool,
  ToolArgsError,
  type GenericCallView,
  type GenericResultView,
  type ToolDefinition,
} from '@deepseek-ai/dsh-tools'
import { localDayAndMonthKeys } from './budget.ts'
import { evaluateGlobalBudget } from './budget-summary.ts'
import { consoleLogger, type LoggerLike } from './log.ts'
import type { PricingContext } from './pricing.ts'
import { belongedCwdOf, dirTailOf, projectRowsOf } from './project-rows.ts'
import { providerLabel } from './provider-label.ts'
import { buildSessionRows } from './stats.ts'
import {
  createMetaStoreReader,
  isRealCalendarDay,
  loadCostedStats,
  throwIfAborted,
} from './stats-query.ts'
import { buildGlobalToolAttributionOverview } from './tool-attribution.ts'
import type { UsageRecord } from './usage-record.ts'
import {
  DEFAULT_USD_EXCHANGE_RATE,
  MISSING_PROVIDER_KEY,
  type BudgetConfig,
  type BudgetPeriodStatus,
  type CostedSummary,
  type DisplayCurrency,
  type PeakRuleOverride,
  type QuotaOverviewItem,
  type QuotaOverviewPayload,
  type QuotaTier,
  type QuotaWindow,
  type SessionContextHealthSnapshot,
  type ToolAttributionItem,
  type UsageTotals,
} from './wire.ts'

/** Canonical name of the read-only usage inspection tool. */
export const TOKEN_USAGE_STATS_TOOL_NAME = 'token_usage_stats'

const RANGE_PRESETS = ['today', '7d', '30d', 'all', 'custom'] as const
const GROUP_BY_OPTIONS = [
  'summary',
  'day',
  'project',
  'model',
  'session',
  'provider',
  'tool_reread',
  'quota',
] as const
const SCOPE_OPTIONS = ['global', 'current_session'] as const
const QUOTA_STATUS_OPTIONS = ['ok', 'disabled', 'unavailable'] as const
const TOOL_REREAD_STATUS_OPTIONS = ['ok', 'disabled'] as const
const QUOTA_TIER_OPTIONS = ['five_hour', 'weekly', 'monthly', 'balance', 'other'] as const
const QUOTA_ERROR_KIND_OPTIONS = ['auth', 'no-credential', 'signed-out', 'http', 'network', 'parse'] as const
const TOOL_SOURCE_KIND_OPTIONS = ['mcp', 'builtin', 'plugin'] as const

const MIN_LIMIT = 1
const MAX_LIMIT = 20
const DEFAULT_LIMIT = 10

/** Dependencies supplied by the plugin host for {@link createTokenUsageStatsTool}. */
export interface TokenUsageToolOptions {
  /** Reads the data directory currently in force. */
  dir: () => string
  /** Reads the live display currency; defaults to `'CNY'`. */
  currency?: () => DisplayCurrency
  /** Reads the data directory's provider display-name registry. */
  providerNames?: () => Promise<Readonly<Record<string, string>>>
  /** Reads the live spending-budget configuration. */
  budgetConfig?: () => BudgetConfig | undefined
  /** Reads the set of provider route keys excluded from cost billing. */
  excludedCostProviders?: () => ReadonlySet<string>
  /** Reads the custom billing multipliers per provider route key. */
  providerCostMultipliers?: () => ReadonlyMap<string, number>
  /** Reads the active user peak-pricing overrides. */
  peakRules?: () => readonly PeakRuleOverride[]
  /** Whether single-session & global context health reporting is enabled. */
  contextHealthEnabled?: () => boolean
  /** Single-session runtime context health snapshot provider. */
  contextHealth?: (input: {
    sessionId: string
    records: readonly UsageRecord[]
    pricing: PricingContext
    currency: DisplayCurrency
    costState: CostedSummary['costState']
  }) => Promise<SessionContextHealthSnapshot | undefined>
  /** Optional read-only provider quota overview reader (never exposes credentials). */
  quotaOverview?: (options?: { provider?: string }) => Promise<QuotaOverviewPayload>
  /** Clock seam for preset date-range calculation (defaults to `Date.now`). */
  now?: () => number
  /** Diagnostic sink. */
  logger?: LoggerLike
}

function shiftLocalDayKey(nowMs: number, deltaDays: number): string {
  const dt = new Date(nowMs)
  const shifted = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate() + deltaDays)
  const year = String(shifted.getFullYear()).padStart(4, '0')
  const month = String(shifted.getMonth() + 1).padStart(2, '0')
  const day = String(shifted.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function effectiveRateOf(usdExchangeRate: number): number {
  return Number.isFinite(usdExchangeRate) && usdExchangeRate > 0
    ? usdExchangeRate
    : DEFAULT_USD_EXCHANGE_RATE
}

function roundAmount4(value: number): number {
  if (!Number.isFinite(value)) return 0
  const rounded = Number(value.toFixed(4))
  return rounded === 0 ? 0 : rounded
}

function roundCost(rmb: number, currency: DisplayCurrency, usdExchangeRate: number): number {
  const amount = currency === 'USD' ? rmb / effectiveRateOf(usdExchangeRate) : rmb
  return roundAmount4(amount)
}

function roundRatio(value: number): number {
  if (!Number.isFinite(value)) return 0
  const rounded = Number(value.toFixed(3))
  return rounded === 0 ? 0 : rounded
}

function roundFixed2(value: number): number {
  if (!Number.isFinite(value)) return 0
  const rounded = Number(value.toFixed(2))
  return rounded === 0 ? 0 : rounded
}

function finiteNumber(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function nonNegInt(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined
}

function cacheHitRateOf(totals: Pick<UsageTotals, 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>): number {
  const inputSide = totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens
  return inputSide > 0 ? roundRatio(totals.cacheReadTokens / inputSide) : 0
}

function totalTokensOf(totals: Pick<UsageTotals, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>): number {
  return totals.inputTokens + totals.outputTokens + totals.cacheReadTokens + totals.cacheWriteTokens
}

interface CompactGroupRow {
  key: string
  label?: string
  requests: number
  failures: number
  totalTokens: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheHitRate: number
  cost?: number
  peakCost?: number
  peakCostRatio?: number
  sessionCount?: number
  project?: string
  subagentCount?: number
  costExcluded?: boolean
}

interface CompactToolRereadRow {
  toolName: string
  sourceKind: 'mcp' | 'builtin' | 'plugin'
  sourceId: string
  sourceName: string
  serverName?: string
  calls: number
  schemaTokens?: number
  totalOutTokens: number
  avgOutTokens: number
  peakOutTokens: number
  avgRetainedTurns: number
  peakRetainedTurns?: number
  rereadTokens: number
  peakRereadTokens?: number
  rereadCost?: number
}

interface CompactToolRereadBlock {
  status: 'ok' | 'disabled'
  scannedSessions?: number
  totalCalls?: number
  totalOutTokens?: number
  totalRereadTokens?: number
  totalRereadCost?: number
  unpricedCalls?: number
  items?: CompactToolRereadRow[]
  totalItems?: number
  truncated?: boolean
}

interface CompactQuotaWindow {
  tier: QuotaTier
  name?: string
  card?: string
  usedPercent?: number
  remainingPercent?: number
  remainingValue?: number
  maxValue?: number
  unit?: 'usd' | 'cny'
  balanceKind?: 'recharge' | 'bonus'
  resetAt?: number
}

interface CompactQuotaRow {
  provider: string
  label?: string
  adapterId: string
  planTier?: string
  mergedProviders?: string[]
  status: 'ok' | 'error'
  fetchedAt: number
  windows?: CompactQuotaWindow[]
  errorKind?: 'auth' | 'no-credential' | 'signed-out' | 'http' | 'network' | 'parse'
  errorReason?: string
  httpStatus?: number
}

interface CompactQuotaBlock {
  status: 'ok' | 'disabled' | 'unavailable'
  fetchedAt?: number
  items?: CompactQuotaRow[]
  totalItems?: number
  truncated?: boolean
}

function buildCompactGroupBase(
  key: string,
  totals: UsageTotals,
  costRmb: number | undefined,
  costReady: boolean,
  currency: DisplayCurrency,
  usdExchangeRate: number,
): CompactGroupRow {
  return {
    key,
    requests: totals.requests,
    failures: totals.failures ?? 0,
    totalTokens: totalTokensOf(totals),
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    cacheReadTokens: totals.cacheReadTokens,
    cacheWriteTokens: totals.cacheWriteTokens,
    cacheHitRate: cacheHitRateOf(totals),
    ...(costReady && costRmb !== undefined ? { cost: roundCost(costRmb, currency, usdExchangeRate) } : {}),
  }
}

function sortAndSliceGroups(groups: CompactGroupRow[], costReady: boolean, limit: number): {
  items: CompactGroupRow[]
  totalGroups: number
  truncated: boolean
} {
  const sorted = [...groups].sort((left, right) => {
    if (costReady) {
      const costDiff = (right.cost ?? 0) - (left.cost ?? 0)
      if (costDiff !== 0) return costDiff
    }
    const tokenDiff = right.totalTokens - left.totalTokens
    if (tokenDiff !== 0) return tokenDiff
    const reqDiff = right.requests - left.requests
    if (reqDiff !== 0) return reqDiff
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0
  })
  return {
    items: sorted.slice(0, limit),
    totalGroups: sorted.length,
    truncated: sorted.length > limit,
  }
}

function formatBudgetPeriod(period: BudgetPeriodStatus) {
  return {
    spent: period.spent === null ? null : roundAmount4(period.spent),
    limit: roundAmount4(period.limit),
    ratio: period.ratio === null ? null : roundRatio(period.ratio),
    status: period.level,
  }
}

function projectToolRereadItem(item: ToolAttributionItem): CompactToolRereadRow {
  const schemaTokens = nonNegInt(item.schemaTokens)
  const peakRetainedTurns = nonNegInt(item.peakRetainedTurns)
  const peakRereadTokens = nonNegInt(item.peakRereadTokens)
  return {
    toolName: item.toolName,
    sourceKind: item.sourceKind,
    sourceId: item.sourceId,
    sourceName: item.sourceName,
    ...(item.serverName !== undefined && item.serverName !== '' ? { serverName: item.serverName } : {}),
    calls: nonNegInt(item.calls) ?? 0,
    ...(schemaTokens !== undefined && schemaTokens > 0 ? { schemaTokens } : {}),
    totalOutTokens: nonNegInt(item.totalOutTokens) ?? 0,
    avgOutTokens: nonNegInt(item.avgOutTokens) ?? 0,
    peakOutTokens: nonNegInt(item.peakOutTokens) ?? 0,
    avgRetainedTurns: roundFixed2(item.avgRetainedTurns),
    ...(peakRetainedTurns !== undefined ? { peakRetainedTurns } : {}),
    rereadTokens: nonNegInt(item.rereadTokens) ?? 0,
    ...(peakRereadTokens !== undefined ? { peakRereadTokens } : {}),
    ...(item.rereadCost !== null && Number.isFinite(item.rereadCost) ? { rereadCost: roundAmount4(item.rereadCost) } : {}),
  }
}

function projectQuotaWindow(win: QuotaWindow): CompactQuotaWindow {
  const usedPercent = finiteNumber(win.usedPercent)
  const remainingPercent = finiteNumber(win.remainingPercent)
  const remainingValue = finiteNumber(win.remainingValue)
  const maxValue = finiteNumber(win.maxValue)
  const resetAt = nonNegInt(win.resetAt)
  return {
    tier: win.tier,
    ...(win.name !== undefined && win.name !== '' ? { name: win.name } : {}),
    ...(win.card !== undefined && win.card !== '' ? { card: win.card } : {}),
    ...(usedPercent !== undefined ? { usedPercent: roundFixed2(usedPercent) } : {}),
    ...(remainingPercent !== undefined ? { remainingPercent: roundFixed2(remainingPercent) } : {}),
    ...(remainingValue !== undefined ? { remainingValue: roundAmount4(remainingValue) } : {}),
    ...(maxValue !== undefined ? { maxValue: roundAmount4(maxValue) } : {}),
    ...(win.unit !== undefined ? { unit: win.unit } : {}),
    ...(win.balanceKind !== undefined ? { balanceKind: win.balanceKind } : {}),
    ...(resetAt !== undefined ? { resetAt } : {}),
  }
}

/**
 * Project one quota overview item into a compact, sanitized tool row.
 * Never exposes raw upstream `error.message`, `providerCode`, or `credentialEnv`.
 */
function projectQuotaItem(item: QuotaOverviewItem): CompactQuotaRow {
  const label = item.providerName !== undefined && item.providerName !== '' && item.providerName !== item.provider
    ? item.providerName
    : undefined
  const merged = item.mergedProviders !== undefined && item.mergedProviders.length > 0
    ? [...item.mergedProviders]
    : undefined
  const fetchedAt = nonNegInt(item.fetchedAt) ?? 0
  if (item.status === 'ok') {
    return {
      provider: item.provider,
      ...(label !== undefined ? { label } : {}),
      adapterId: item.adapterId,
      ...(item.planTier !== undefined && item.planTier !== '' ? { planTier: item.planTier } : {}),
      ...(merged !== undefined ? { mergedProviders: merged } : {}),
      status: 'ok',
      fetchedAt,
      windows: item.windows.map(projectQuotaWindow),
    }
  }
  const httpStatus = nonNegInt(item.error.httpStatus)
  return {
    provider: item.provider,
    ...(label !== undefined ? { label } : {}),
    adapterId: item.adapterId,
    ...(merged !== undefined ? { mergedProviders: merged } : {}),
    status: 'error',
    fetchedAt,
    errorKind: item.error.kind,
    ...(item.error.reason !== undefined ? { errorReason: item.error.reason } : {}),
    ...(httpStatus !== undefined && httpStatus > 0 ? { httpStatus } : {}),
  }
}

const BUDGET_LEVEL_SCHEMA = {
  oneOf: [
    { type: 'string', enum: ['ok', 'warn', 'exceeded'] },
    { type: 'null' },
  ],
} as const

const BUDGET_PERIOD_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    spent: { oneOf: [{ type: 'number' }, { type: 'null' }], required: true },
    limit: { type: 'number', required: true },
    ratio: { oneOf: [{ type: 'number' }, { type: 'null' }], required: true },
    status: { ...BUDGET_LEVEL_SCHEMA, required: true },
  },
} as const

const TOOL_REREAD_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    toolName: { type: 'string', required: true },
    sourceKind: { type: 'string', enum: TOOL_SOURCE_KIND_OPTIONS, required: true },
    sourceId: { type: 'string', required: true },
    sourceName: { type: 'string', required: true },
    serverName: { type: 'string' },
    calls: { type: 'integer', required: true },
    schemaTokens: { type: 'integer' },
    totalOutTokens: { type: 'integer', required: true },
    avgOutTokens: { type: 'integer', required: true },
    peakOutTokens: { type: 'integer', required: true },
    avgRetainedTurns: { type: 'number', required: true },
    peakRetainedTurns: { type: 'integer' },
    rereadTokens: { type: 'integer', required: true },
    peakRereadTokens: { type: 'integer' },
    rereadCost: { type: 'number' },
  },
} as const

const QUOTA_WINDOW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    tier: { type: 'string', enum: QUOTA_TIER_OPTIONS, required: true },
    name: { type: 'string' },
    card: { type: 'string' },
    usedPercent: { type: 'number' },
    remainingPercent: { type: 'number' },
    remainingValue: { type: 'number' },
    maxValue: { type: 'number' },
    unit: { type: 'string', enum: ['usd', 'cny'] },
    balanceKind: { type: 'string', enum: ['recharge', 'bonus'] },
    resetAt: { type: 'integer' },
  },
} as const

const QUOTA_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    provider: { type: 'string', required: true },
    label: { type: 'string' },
    adapterId: { type: 'string', required: true },
    planTier: { type: 'string' },
    mergedProviders: { type: 'array', items: { type: 'string' } },
    status: { type: 'string', enum: ['ok', 'error'], required: true },
    fetchedAt: { type: 'integer', required: true },
    windows: { type: 'array', items: QUOTA_WINDOW_SCHEMA },
    errorKind: { type: 'string', enum: QUOTA_ERROR_KIND_OPTIONS },
    errorReason: { type: 'string' },
    httpStatus: { type: 'integer' },
  },
} as const

/**
 * Create the read-only `token_usage_stats` tool definition.
 * @param options - host directory, currency, provider names, budget, context-health, and quota providers.
 * @returns a registry-ready {@link ToolDefinition}.
 */
export function createTokenUsageStatsTool(options: TokenUsageToolOptions): ToolDefinition {
  const logger = options.logger ?? consoleLogger
  const metaStoreOf = createMetaStoreReader(logger)

  return defineTool({
    name: TOKEN_USAGE_STATS_TOOL_NAME,
    description:
      'Read-only query of recorded token usage, billed costs, spending budget, optional context health & tool/MCP re-read rankings, and cached provider quotas/balances. Supports date ranges, grouping dimensions, and project/provider/model filters without reading conversation text or API keys.',
    timeoutMs: 10_000,
    isConcurrencySafe: () => true,
    parameters: {
      range: {
        type: 'string',
        enum: RANGE_PRESETS,
        default: 'today',
        description: "Time range preset (default 'today'). Use 'custom' with from and to dates.",
      },
      from: {
        type: 'string',
        description: 'Inclusive start date in YYYY-MM-DD local format (required when range is custom).',
      },
      to: {
        type: 'string',
        description: 'Inclusive end date in YYYY-MM-DD local format (required when range is custom).',
      },
      groupBy: {
        type: 'string',
        enum: GROUP_BY_OPTIONS,
        default: 'summary',
        description: "Breakdown dimension (default 'summary'). Use 'tool_reread' for tool/MCP cache re-read ranking or 'quota' for provider quotas/balances.",
      },
      scope: {
        type: 'string',
        enum: SCOPE_OPTIONS,
        default: 'global',
        description: "Query scope: 'global' across all sessions or 'current_session' (default 'global').",
      },
      sessionId: {
        type: 'string',
        description: 'Explicit session ID to inspect; overrides scope when provided.',
      },
      project: {
        type: 'string',
        description: "Optional project directory name filter (global scope only; use '__untitled__' for sessions without a cwd).",
      },
      provider: {
        type: 'string',
        description: "Optional provider route key filter (applies to usage stats and narrows quota lookups; use '__missing__' for unattributed usage).",
      },
      model: {
        type: 'string',
        description: 'Optional model ID filter (matched against canonical pricing aliases).',
      },
      includeQuota: {
        type: 'boolean',
        default: false,
        description: "When true, also attaches cached provider quotas/balances (automatically enabled when groupBy is 'quota').",
      },
      limit: {
        type: 'integer',
        default: DEFAULT_LIMIT,
        description: 'Maximum rows returned for groups, toolReread, or quota items (1 to 20, default 10).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          currency: { type: 'string', enum: ['CNY', 'USD'], required: true },
          costState: { type: 'string', enum: ['ready', 'pricing-unavailable', 'history-incomplete'], required: true },
          range: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              preset: { type: 'string', enum: RANGE_PRESETS, required: true },
              scope: { type: 'string', enum: SCOPE_OPTIONS, required: true },
              from: { type: 'string' },
              to: { type: 'string' },
              sessionId: { type: 'string' },
            },
          },
          filters: {
            type: 'object',
            additionalProperties: false,
            properties: {
              project: { type: 'string' },
              provider: { type: 'string' },
              model: { type: 'string' },
            },
          },
          totals: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              requests: { type: 'integer', required: true },
              failures: { type: 'integer', required: true },
              totalTokens: { type: 'integer', required: true },
              inputTokens: { type: 'integer', required: true },
              outputTokens: { type: 'integer', required: true },
              cacheReadTokens: { type: 'integer', required: true },
              cacheWriteTokens: { type: 'integer', required: true },
              cacheHitRate: { type: 'number', required: true },
              cost: { type: 'number' },
              excludedCost: { type: 'number' },
              peakCost: { type: 'number' },
              peakCostRatio: { type: 'number' },
            },
          },
          excludedProviders: {
            type: 'array',
            items: { type: 'string' },
          },
          budget: {
            type: 'object',
            additionalProperties: false,
            properties: {
              hardBlock: { type: 'boolean', required: true },
              costReady: { type: 'boolean', required: true },
              daily: BUDGET_PERIOD_SCHEMA,
              monthly: BUDGET_PERIOD_SCHEMA,
              providers: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    provider: { type: 'string', required: true },
                    displayName: { type: 'string' },
                    hardBlock: { type: 'boolean', required: true },
                    excludedFromCost: { type: 'boolean', required: true },
                    overall: { ...BUDGET_LEVEL_SCHEMA, required: true },
                    blocked: { type: 'boolean', required: true },
                    daily: BUDGET_PERIOD_SCHEMA,
                    monthly: BUDGET_PERIOD_SCHEMA,
                  },
                },
              },
            },
          },
          contextHealth: {
            type: 'object',
            additionalProperties: false,
            properties: {
              status: { type: 'string', enum: ['ok', 'warn', 'critical'], required: true },
              activeTokens: { type: 'integer', required: true },
              contextLimit: { type: 'integer', required: true },
              utilization: { type: 'number', required: true },
              staleToolsCount: { type: 'integer' },
            },
          },
          toolReread: {
            type: 'object',
            additionalProperties: false,
            properties: {
              status: { type: 'string', enum: TOOL_REREAD_STATUS_OPTIONS, required: true },
              scannedSessions: { type: 'integer' },
              totalCalls: { type: 'integer' },
              totalOutTokens: { type: 'integer' },
              totalRereadTokens: { type: 'integer' },
              totalRereadCost: { type: 'number' },
              unpricedCalls: { type: 'integer' },
              items: { type: 'array', items: TOOL_REREAD_ITEM_SCHEMA },
              totalItems: { type: 'integer' },
              truncated: { type: 'boolean' },
            },
          },
          quota: {
            type: 'object',
            additionalProperties: false,
            properties: {
              status: { type: 'string', enum: QUOTA_STATUS_OPTIONS, required: true },
              fetchedAt: { type: 'integer' },
              items: { type: 'array', items: QUOTA_ITEM_SCHEMA },
              totalItems: { type: 'integer' },
              truncated: { type: 'boolean' },
            },
          },
          groups: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                key: { type: 'string', required: true },
                label: { type: 'string' },
                requests: { type: 'integer', required: true },
                failures: { type: 'integer', required: true },
                totalTokens: { type: 'integer', required: true },
                inputTokens: { type: 'integer', required: true },
                outputTokens: { type: 'integer', required: true },
                cacheReadTokens: { type: 'integer', required: true },
                cacheWriteTokens: { type: 'integer', required: true },
                cacheHitRate: { type: 'number', required: true },
                cost: { type: 'number' },
                peakCost: { type: 'number' },
                peakCostRatio: { type: 'number' },
                sessionCount: { type: 'integer' },
                project: { type: 'string' },
                subagentCount: { type: 'integer' },
                costExcluded: { type: 'boolean' },
              },
            },
          },
          totalGroups: { type: 'integer' },
          truncated: { type: 'boolean' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      presentationMeta: (args, value) => ({
        groupBy: args.groupBy ?? 'summary',
        currency: value.currency,
        costState: value.costState,
        preset: value.range.preset,
        scope: value.range.scope,
        requests: value.totals.requests,
        totalTokens: value.totals.totalTokens,
        ...(value.totals.cost !== undefined ? { cost: value.totals.cost } : {}),
        ...(value.groups !== undefined
          ? { groupCount: value.groups.length, totalGroups: value.totalGroups ?? value.groups.length }
          : {}),
        ...(value.toolReread !== undefined
          ? {
            toolRereadStatus: value.toolReread.status,
            ...(value.toolReread.items !== undefined ? { toolRereadCount: value.toolReread.items.length } : {}),
            ...(value.toolReread.totalRereadTokens !== undefined ? { toolRereadTokens: value.toolReread.totalRereadTokens } : {}),
          }
          : {}),
        ...(value.quota !== undefined
          ? {
            quotaStatus: value.quota.status,
            ...(value.quota.items !== undefined ? { quotaCount: value.quota.items.length } : {}),
          }
          : {}),
      }),
    },
    presentCall: (args): GenericCallView => {
      const preset = args.range ?? 'today'
      const groupBy = args.groupBy ?? 'summary'
      const scope = args.sessionId !== undefined && args.sessionId !== ''
        ? 'current_session'
        : (args.scope ?? 'global')
      const filterParts: string[] = []
      if (args.project !== undefined && args.project.trim() !== '') filterParts.push(`project=${args.project.trim()}`)
      if (args.provider !== undefined && args.provider.trim() !== '') filterParts.push(`provider=${args.provider.trim()}`)
      if (args.model !== undefined && args.model.trim() !== '') filterParts.push(`model=${args.model.trim()}`)
      const filterSuffix = filterParts.length > 0 ? `, ${filterParts.join(', ')}` : ''
      return {
        card: 'generic',
        kind: 'read',
        title: `Query token usage (${preset}, ${groupBy}, ${scope}${filterSuffix})`,
        rawInput: args,
      }
    },
    presentResult: (_args, result): GenericResultView | undefined => {
      if (result.isError) {
        return { card: 'generic', title: 'Token usage query failed' }
      }
      const meta = typeof result.meta === 'object' && result.meta !== null && !Array.isArray(result.meta)
        ? result.meta as Record<string, unknown>
        : undefined
      if (meta === undefined) return undefined
      if (meta.groupBy === 'quota') {
        const quotaStatus = typeof meta.quotaStatus === 'string' ? meta.quotaStatus : 'disabled'
        if (quotaStatus === 'disabled') {
          return { card: 'generic', title: 'Provider quota lookup is disabled' }
        }
        if (quotaStatus === 'unavailable') {
          return { card: 'generic', title: 'Provider quota lookup unavailable' }
        }
        const quotaCount = typeof meta.quotaCount === 'number' ? meta.quotaCount : 0
        return { card: 'generic', title: `Provider quotas: ${String(quotaCount)} configured` }
      }
      if (meta.groupBy === 'tool_reread') {
        const status = typeof meta.toolRereadStatus === 'string' ? meta.toolRereadStatus : 'disabled'
        if (status === 'disabled') {
          return { card: 'generic', title: 'Tool re-read attribution requires context checkup enabled' }
        }
        const count = typeof meta.toolRereadCount === 'number' ? meta.toolRereadCount : 0
        const tokens = typeof meta.toolRereadTokens === 'number' ? meta.toolRereadTokens : 0
        return { card: 'generic', title: `Tool re-reads: ${String(count)} tools, ${String(tokens)} reread tokens` }
      }
      const requests = typeof meta.requests === 'number' ? meta.requests : 0
      const totalTokens = typeof meta.totalTokens === 'number' ? meta.totalTokens : 0
      const currency = typeof meta.currency === 'string' ? meta.currency : ''
      const symbol = currency === 'USD' ? '$' : '￥'
      const costText = typeof meta.cost === 'number'
        ? ` · ${Number(meta.cost.toFixed(4)).toString()}${symbol}`
        : ''
      return {
        card: 'generic',
        title: `Token usage: ${String(requests)} reqs, ${String(totalTokens)} tokens${costText}`,
      }
    },
    execute: async (args, exec) => {
      throwIfAborted(exec.signal)

      const preset = args.range ?? 'today'
      const groupBy = args.groupBy ?? 'summary'
      const limit = args.limit ?? DEFAULT_LIMIT
      const wantQuota = groupBy === 'quota' || args.includeQuota === true

      const violations: string[] = []
      if (!Number.isInteger(limit) || limit < MIN_LIMIT || limit > MAX_LIMIT) {
        violations.push(`limit must be an integer between ${String(MIN_LIMIT)} and ${String(MAX_LIMIT)}`)
      }
      if (args.from !== undefined && !isRealCalendarDay(args.from)) {
        violations.push('from must be a valid YYYY-MM-DD date')
      }
      if (args.to !== undefined && !isRealCalendarDay(args.to)) {
        violations.push('to must be a valid YYYY-MM-DD date')
      }
      if (args.from !== undefined && args.to !== undefined
        && isRealCalendarDay(args.from) && isRealCalendarDay(args.to)
        && args.from > args.to) {
        violations.push('from must not be after to')
      }
      if (preset === 'custom' && (args.from === undefined || args.to === undefined)) {
        violations.push('from and to are required when range is custom')
      }
      let explicitSessionId: string | undefined
      if (args.sessionId !== undefined) {
        const trimmed = args.sessionId.trim()
        if (trimmed === '') {
          violations.push('sessionId must be a non-empty string')
        } else {
          explicitSessionId = trimmed
        }
      }
      let projectFilter: string | undefined
      if (args.project !== undefined) {
        const trimmed = args.project.trim()
        if (trimmed === '') {
          violations.push('project must be a non-empty string')
        } else {
          projectFilter = trimmed
        }
      }
      let providerFilter: string | undefined
      if (args.provider !== undefined) {
        const trimmed = args.provider.trim()
        if (trimmed === '') {
          violations.push('provider must be a non-empty string')
        } else {
          providerFilter = trimmed
        }
      }
      let modelFilter: string | undefined
      if (args.model !== undefined) {
        const trimmed = args.model.trim()
        if (trimmed === '') {
          violations.push('model must be a non-empty string')
        } else {
          modelFilter = trimmed
        }
      }

      const effectiveScope = explicitSessionId !== undefined
        ? 'current_session' as const
        : (args.scope ?? 'global')
      const agentSessionId = typeof exec.agent?.id === 'string' && exec.agent.id.trim() !== ''
        ? exec.agent.id.trim()
        : undefined
      const targetSessionId = effectiveScope === 'current_session'
        ? (explicitSessionId ?? agentSessionId)
        : undefined
      if (effectiveScope === 'current_session' && targetSessionId === undefined) {
        violations.push('sessionId is required when scope is current_session without an active agent session')
      }
      if (effectiveScope === 'current_session' && projectFilter !== undefined) {
        violations.push('project filter is only supported when scope is global')
      }
      if (violations.length > 0) {
        throw new ToolArgsError(violations)
      }

      const nowMs = options.now?.() ?? Date.now()
      const todayKey = localDayAndMonthKeys(nowMs).day
      let from: string | undefined
      let to: string | undefined
      switch (preset) {
        case 'today':
          from = args.from ?? todayKey
          to = args.to ?? todayKey
          break
        case '7d':
          from = args.from ?? shiftLocalDayKey(nowMs, -6)
          to = args.to ?? todayKey
          break
        case '30d':
          from = args.from ?? shiftLocalDayKey(nowMs, -29)
          to = args.to ?? todayKey
          break
        case 'all':
          from = args.from
          to = args.to
          break
        case 'custom':
          from = args.from
          to = args.to
          break
      }

      const dataDir = options.dir()
      const excludedCostProviders = options.excludedCostProviders?.()
      const providerCostMultipliers = options.providerCostMultipliers?.()
      const peakRules = options.peakRules?.()
      const loaded = await loadCostedStats({
        dataDir,
        isCurrentDir: () => options.dir() === dataDir,
        metaStoreOf,
        ...(from !== undefined ? { from } : {}),
        ...(to !== undefined ? { to } : {}),
        ...(projectFilter !== undefined ? { project: projectFilter } : {}),
        ...(providerFilter !== undefined ? { provider: providerFilter } : {}),
        ...(modelFilter !== undefined ? { model: modelFilter } : {}),
        ...(targetSessionId !== undefined ? { root: targetSessionId, scope: 'subtree' as const } : {}),
        ...(excludedCostProviders !== undefined ? { excludedCostProviders } : {}),
        ...(providerCostMultipliers !== undefined ? { providerCostMultipliers } : {}),
        ...(peakRules !== undefined ? { peakRules } : {}),
        includeHeatmap: false,
        includeComparison: false,
        nowMs,
        logger,
        signal: exec.signal,
      })
      throwIfAborted(exec.signal)

      const { meta, context, whole, summary } = loaded
      const { canonical, usdExchangeRate } = context
      const currency = options.currency?.() ?? 'CNY'
      const costReady = summary.costState === 'ready'
      const healthEnabled = options.contextHealthEnabled?.() ?? false

      const budgetCfg = options.budgetConfig?.()
      const hasProviderBudgetCfg = budgetCfg?.providers !== undefined && Object.keys(budgetCfg.providers).length > 0
      const providerNames = (groupBy === 'provider' || hasProviderBudgetCfg) && options.providerNames !== undefined
        ? await options.providerNames().catch(() => undefined)
        : undefined
      throwIfAborted(exec.signal)

      const budgetSnapshot = evaluateGlobalBudget(
        whole,
        context,
        budgetCfg,
        currency,
        nowMs,
        excludedCostProviders,
        providerNames,
        providerCostMultipliers,
      )

      const healthSnapshot = effectiveScope === 'current_session'
        && targetSessionId !== undefined
        && healthEnabled
        && options.contextHealth !== undefined
        ? await options.contextHealth({
          sessionId: targetSessionId,
          records: loaded.scoped ?? [],
          pricing: context,
          currency,
          costState: summary.costState,
        }).catch((error: unknown) => {
          logger.warn('[token-usage] agent tool context health failed:', error)
          return undefined
        })
        : undefined
      throwIfAborted(exec.signal)

      let quotaBlock: CompactQuotaBlock | undefined
      if (wantQuota) {
        if (options.quotaOverview === undefined) {
          quotaBlock = { status: 'disabled' }
        } else if (providerFilter === MISSING_PROVIDER_KEY) {
          quotaBlock = {
            status: 'ok',
            fetchedAt: nonNegInt(nowMs) ?? 0,
            items: [],
            totalItems: 0,
            truncated: false,
          }
        } else {
          try {
            const payload = await options.quotaOverview(
              providerFilter !== undefined ? { provider: providerFilter } : undefined,
            )
            throwIfAborted(exec.signal)
            if (payload.status === 'disabled') {
              quotaBlock = { status: 'disabled' }
            } else {
              const filteredItems = providerFilter !== undefined
                ? payload.items.filter(item =>
                  item.provider === providerFilter
                  || (item.mergedProviders !== undefined && item.mergedProviders.includes(providerFilter)),
                )
                : payload.items
              const projected = filteredItems.slice(0, limit).map(projectQuotaItem)
              quotaBlock = {
                status: 'ok',
                fetchedAt: nonNegInt(payload.fetchedAt) ?? 0,
                items: projected,
                totalItems: filteredItems.length,
                truncated: filteredItems.length > limit,
              }
            }
          } catch (error: unknown) {
            throwIfAborted(exec.signal)
            logger.warn('[token-usage] agent tool quota overview failed:', error)
            quotaBlock = { status: 'unavailable' }
          }
        }
      }
      throwIfAborted(exec.signal)

      let toolRereadBlock: CompactToolRereadBlock | undefined
      if (groupBy === 'tool_reread') {
        if (!healthEnabled) {
          toolRereadBlock = { status: 'disabled' }
        } else if (effectiveScope === 'current_session') {
          if (options.contextHealth === undefined) {
            toolRereadBlock = { status: 'disabled' }
          } else {
            const snap = healthSnapshot?.toolAttribution
            if (snap === undefined) {
              toolRereadBlock = {
                status: 'ok',
                totalCalls: 0,
                totalOutTokens: 0,
                totalRereadTokens: 0,
                items: [],
                totalItems: 0,
                truncated: false,
              }
            } else {
              const items = snap.items.slice(0, limit).map(projectToolRereadItem)
              toolRereadBlock = {
                status: 'ok',
                totalCalls: nonNegInt(snap.totalCalls) ?? 0,
                totalOutTokens: nonNegInt(snap.totalOutTokens) ?? 0,
                totalRereadTokens: nonNegInt(snap.rereadTokens) ?? 0,
                ...(snap.rereadCost !== null && Number.isFinite(snap.rereadCost)
                  ? { totalRereadCost: roundAmount4(snap.rereadCost) }
                  : {}),
                items,
                totalItems: snap.items.length,
                truncated: snap.items.length > limit,
              }
            }
          }
        } else {
          const allSessionRows = buildSessionRows(
            summary,
            meta,
            Infinity,
            whole.contextHealthBySession,
            canonical,
            true,
          )
          const overview = buildGlobalToolAttributionOverview(allSessionRows, {
            displayCurrency: currency,
            usdExchangeRate,
            ...(from !== undefined ? { from } : {}),
            ...(to !== undefined ? { to } : {}),
          })
          if (overview === undefined) {
            toolRereadBlock = {
              status: 'ok',
              scannedSessions: 0,
              totalCalls: 0,
              totalOutTokens: 0,
              totalRereadTokens: 0,
              items: [],
              totalItems: 0,
              truncated: false,
            }
          } else {
            const items = overview.items.slice(0, limit).map(projectToolRereadItem)
            toolRereadBlock = {
              status: 'ok',
              scannedSessions: nonNegInt(overview.scannedSessionsWithTools) ?? 0,
              totalCalls: nonNegInt(overview.totalCalls) ?? 0,
              totalOutTokens: nonNegInt(overview.totalOutTokens) ?? 0,
              totalRereadTokens: nonNegInt(overview.rereadTokens) ?? 0,
              ...(overview.rereadCost !== null && Number.isFinite(overview.rereadCost)
                ? { totalRereadCost: roundAmount4(overview.rereadCost) }
                : {}),
              ...(overview.unpricedCalls > 0 ? { unpricedCalls: nonNegInt(overview.unpricedCalls) ?? 0 } : {}),
              items,
              totalItems: overview.items.length,
              truncated: overview.items.length > limit,
            }
          }
        }
      }

      const dailyPeriod = budgetSnapshot?.periods.find(p => p.period === 'daily')
      const monthlyPeriod = budgetSnapshot?.periods.find(p => p.period === 'monthly')

      const peakCostRmb = summary.peakBreakdown?.peakCost
      const totals = {
        requests: summary.total.requests,
        failures: summary.total.failures ?? 0,
        totalTokens: totalTokensOf(summary.total),
        inputTokens: summary.total.inputTokens,
        outputTokens: summary.total.outputTokens,
        cacheReadTokens: summary.total.cacheReadTokens,
        cacheWriteTokens: summary.total.cacheWriteTokens,
        cacheHitRate: cacheHitRateOf(summary.total),
        ...(costReady ? { cost: roundCost(summary.totalCost, currency, usdExchangeRate) } : {}),
        ...(costReady && summary.excludedCost !== undefined && summary.excludedProviderCount !== undefined && summary.excludedProviderCount > 0
          ? { excludedCost: roundCost(summary.excludedCost, currency, usdExchangeRate) }
          : {}),
        ...(costReady && peakCostRmb !== undefined && peakCostRmb > 0
          ? {
            peakCost: roundCost(peakCostRmb, currency, usdExchangeRate),
            peakCostRatio: summary.totalCost > 0 ? roundRatio(peakCostRmb / summary.totalCost) : 0,
          }
          : {}),
      }

      let groupsResult: { items: CompactGroupRow[]; totalGroups: number; truncated: boolean } | undefined
      if (groupBy !== 'summary' && groupBy !== 'tool_reread' && groupBy !== 'quota') {
        let rows: CompactGroupRow[] = []
        switch (groupBy) {
          case 'day':
            rows = summary.byDay.map((row) => {
              const base = buildCompactGroupBase(row.day, row.totals, row.cost, costReady, currency, usdExchangeRate)
              if (costReady && row.peakCost !== undefined && row.peakCost > 0) {
                base.peakCost = roundCost(row.peakCost, currency, usdExchangeRate)
                base.peakCostRatio = row.cost !== undefined && row.cost > 0
                  ? roundRatio(row.peakCost / row.cost)
                  : 0
              }
              return base
            })
            break
          case 'project': {
            const allSessionRows = buildSessionRows(summary, meta, Infinity, undefined, canonical, false)
            rows = projectRowsOf(allSessionRows).map((row) => {
              const key = row.name !== '' ? row.name : 'Untitled'
              const base = buildCompactGroupBase(key, row.totals, row.cost, costReady, currency, usdExchangeRate)
              base.sessionCount = row.sessionCount
              return base
            })
            break
          }
          case 'model':
            rows = summary.byModel.map(row =>
              buildCompactGroupBase(row.model, row.totals, row.cost, costReady, currency, usdExchangeRate),
            )
            break
          case 'session': {
            const allSessionRows = buildSessionRows(summary, meta, Infinity, undefined, canonical, false)
            rows = allSessionRows.map((row) => {
              const base = buildCompactGroupBase(row.sessionId, row.totals, row.cost, costReady, currency, usdExchangeRate)
              if (row.title !== undefined && row.title !== '') base.label = row.title
              if (row.cwd !== undefined && row.cwd !== '') base.project = dirTailOf(belongedCwdOf(row.cwd))
              if (row.childCount !== undefined && row.childCount > 0) base.subagentCount = row.childCount
              return base
            })
            break
          }
          case 'provider':
            rows = summary.byProvider.map((row) => {
              const key = row.provider !== '' ? row.provider : 'Unattributed'
              const base = buildCompactGroupBase(key, row.totals, row.cost, costReady, currency, usdExchangeRate)
              if (row.provider !== '') {
                const display = providerLabel(row.provider, providerNames)
                if (display !== row.provider) base.label = display
              }
              if (row.costExcluded === true) base.costExcluded = true
              return base
            })
            break
        }
        groupsResult = sortAndSliceGroups(rows, costReady, limit)
      }

      const contextHealth = healthSnapshot !== undefined
        ? (() => {
          const rawWindow = healthSnapshot.composition.contextWindow
          const rawTrigger = healthSnapshot.composition.compactionTriggerTokens
          const contextLimit = Math.round(rawWindow > 0 ? rawWindow : rawTrigger)
          const activeTokens = Math.round(healthSnapshot.composition.activeTokens)
          const utilization = rawWindow > 0
            ? roundRatio(healthSnapshot.composition.activeTokens / rawWindow)
            : roundRatio(healthSnapshot.axes.pressure.effectivePressure)
          const staleCount = Math.round(healthSnapshot.axes.rot.staleCount)
          return {
            status: healthSnapshot.level,
            activeTokens,
            contextLimit,
            utilization,
            ...(staleCount > 0 ? { staleToolsCount: staleCount } : {}),
          }
        })()
        : undefined

      const excludedProviders = excludedCostProviders !== undefined && excludedCostProviders.size > 0
        ? [...excludedCostProviders].filter(p => p !== '').sort()
        : []

      const activeFilters = projectFilter !== undefined || providerFilter !== undefined || modelFilter !== undefined
        ? {
          ...(projectFilter !== undefined ? { project: projectFilter } : {}),
          ...(providerFilter !== undefined ? { provider: providerFilter } : {}),
          ...(modelFilter !== undefined ? { model: modelFilter } : {}),
        }
        : undefined

      return {
        currency,
        costState: summary.costState,
        range: {
          preset,
          scope: effectiveScope,
          ...(from !== undefined ? { from } : {}),
          ...(to !== undefined ? { to } : {}),
          ...(targetSessionId !== undefined ? { sessionId: targetSessionId } : {}),
        },
        ...(activeFilters !== undefined ? { filters: activeFilters } : {}),
        totals,
        ...(excludedProviders.length > 0 ? { excludedProviders } : {}),
        ...(budgetSnapshot !== undefined
          ? {
            budget: {
              hardBlock: budgetSnapshot.hardBlock,
              costReady: budgetSnapshot.costReady,
              ...(dailyPeriod !== undefined ? { daily: formatBudgetPeriod(dailyPeriod) } : {}),
              ...(monthlyPeriod !== undefined ? { monthly: formatBudgetPeriod(monthlyPeriod) } : {}),
              ...(budgetSnapshot.providers !== undefined && budgetSnapshot.providers.length > 0
                ? {
                  providers: budgetSnapshot.providers.map((item) => {
                    const pDaily = item.periods.find(p => p.period === 'daily')
                    const pMonthly = item.periods.find(p => p.period === 'monthly')
                    return {
                      provider: item.provider,
                      ...(item.displayName !== undefined ? { displayName: item.displayName } : {}),
                      hardBlock: item.hardBlock,
                      excludedFromCost: item.excludedFromCost,
                      overall: item.overall,
                      blocked: item.blocked,
                      ...(pDaily !== undefined ? { daily: formatBudgetPeriod(pDaily) } : {}),
                      ...(pMonthly !== undefined ? { monthly: formatBudgetPeriod(pMonthly) } : {}),
                    }
                  }),
                }
                : {}),
            },
          }
          : {}),
        ...(contextHealth !== undefined ? { contextHealth } : {}),
        ...(toolRereadBlock !== undefined ? { toolReread: toolRereadBlock } : {}),
        ...(quotaBlock !== undefined ? { quota: quotaBlock } : {}),
        ...(groupsResult !== undefined
          ? {
            groups: groupsResult.items,
            totalGroups: groupsResult.totalGroups,
            truncated: groupsResult.truncated,
          }
          : {}),
      }
    },
  })
}
