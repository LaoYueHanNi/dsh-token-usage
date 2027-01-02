/**
 * Pure RFC 4180 + OWASP formula-injection-safe CSV serializers for the six
 * token-usage export views. Zero Node I/O.
 *
 * @module token-usage/csv-export
 */

import { belongedCwdOf, dirTailOf } from './project-rows.ts'
import { providerLabel, type ProviderNameIndex } from './provider-label.ts'
import type { UsageRecord } from './usage-record.ts'
import {
  DEFAULT_USD_EXCHANGE_RATE,
  type CostedModelRow,
  type CostedProviderRow,
  type DisplayCurrency,
  type ExportKind,
  type ExportLang,
  type ProjectUsageRow,
  type SessionUsageRow,
  type UsageDayRow,
  type UsageTotals,
} from './wire.ts'

/** UTF-8 BOM prefix so Excel opens exported CSVs without mojibake. */
export const UTF8_BOM = '\uFEFF'

/** Maximum row count included in a single `records` CSV export. */
export const MAX_EXPORT_RECORDS = 50_000

/** Shared currency, readiness, and language context for CSV exporters. */
export interface CsvExportContext {
  lang: ExportLang
  currency: DisplayCurrency
  usdExchangeRate: number
  costReady: boolean
}

/** One resolved record entry handed to {@link exportRecordsCsv}. */
export interface ExportRecordEntry {
  record: UsageRecord
  project: string
  sessionTitle: string
  model: string
  providerName: string
  /** `true` = peak, `false` = off-peak, `undefined` = unpriced or flat-rate. */
  isPeak: boolean | undefined
  /** Billed cost in RMB (`undefined` when pricing is not ready). */
  costRmb: number | undefined
  /** True when the record's provider is excluded from cost billing. */
  costExcluded?: boolean
}

/**
 * Neutralize spreadsheet formula injection (`=`, `+`, `-`, `@`, `\t`, `\r` at
 * start, or `=`, `+`, `-`, `@` after leading whitespace) and apply RFC 4180
 * quoting when the cell contains commas, double quotes, CR, or LF.
 * @param raw - raw text value.
 * @returns RFC 4180 CSV cell text.
 */
export function escapeCsvTextCell(raw: string): string {
  const first = raw[0]
  const trimmedFirst = raw.trimStart()[0]
  const needsFormulaGuard = first === '='
    || first === '+'
    || first === '-'
    || first === '@'
    || first === '\t'
    || first === '\r'
    || trimmedFirst === '='
    || trimmedFirst === '+'
    || trimmedFirst === '-'
    || trimmedFirst === '@'
  const safe = needsFormulaGuard ? `'${raw}` : raw
  if (safe.includes(',') || safe.includes('"') || safe.includes('\r') || safe.includes('\n')) {
    return `"${safe.replaceAll('"', '""')}"`
  }
  return safe
}

/**
 * Format a numeric CSV cell as plain ASCII digits (no thousands separator, no
 * currency symbol, no formula prefix). Absent or non-finite values yield `''`.
 * @param value - numeric value, or `undefined`.
 * @param decimals - optional fixed decimal places.
 * @returns plain numeric string or empty string.
 */
export function formatCsvNumberCell(value: number | undefined, decimals?: number): string {
  if (value === undefined || !Number.isFinite(value)) return ''
  const normalized = Object.is(value, -0) ? 0 : value
  if (decimals !== undefined) {
    const fixed = normalized.toFixed(decimals)
    return fixed === '-0' || /^-0+(?:\.0+)?$/u.test(fixed) ? (0).toFixed(decimals) : fixed
  }
  return String(normalized)
}

/**
 * Format epoch milliseconds in host local time as `YYYY-MM-DD HH:mm:ss`
 * without relying on `toLocaleString`.
 * @param ms - epoch milliseconds.
 * @returns local timestamp string, or `''` for non-finite input.
 */
export function formatLocalTimestamp(ms: number): string {
  if (!Number.isFinite(ms)) return ''
  const dt = new Date(ms)
  const year = String(dt.getFullYear()).padStart(4, '0')
  const month = String(dt.getMonth() + 1).padStart(2, '0')
  const day = String(dt.getDate()).padStart(2, '0')
  const hours = String(dt.getHours()).padStart(2, '0')
  const minutes = String(dt.getMinutes()).padStart(2, '0')
  const seconds = String(dt.getSeconds()).padStart(2, '0')
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`
}

/**
 * Build a safe ASCII download filename for one CSV export.
 * @param kind - export dimension.
 * @param from - optional inclusive start date (`YYYY-MM-DD`).
 * @param to - optional inclusive end date (`YYYY-MM-DD`).
 * @returns ASCII filename ending in `.csv`.
 */
export function buildExportFilename(kind: ExportKind, from?: string, to?: string): string {
  const clean = (value: string | undefined): string | undefined =>
    value !== undefined && value !== '' ? value.replace(/[^a-zA-Z0-9-]/gu, '_') : undefined
  const cleanFrom = clean(from)
  const cleanTo = clean(to)
  let rangePart = 'all'
  if (cleanFrom !== undefined && cleanTo !== undefined) {
    rangePart = cleanFrom === cleanTo ? cleanFrom : `${cleanFrom}_${cleanTo}`
  } else if (cleanFrom !== undefined) {
    rangePart = `${cleanFrom}_onwards`
  } else if (cleanTo !== undefined) {
    rangePart = `until_${cleanTo}`
  }
  return `token-usage-${kind}-${rangePart}.csv`
}

function effectiveRateOf(usdExchangeRate: number): number {
  return Number.isFinite(usdExchangeRate) && usdExchangeRate > 0
    ? usdExchangeRate
    : DEFAULT_USD_EXCHANGE_RATE
}

function formatCsvCostCell(rmb: number | undefined, ctx: CsvExportContext): string {
  if (!ctx.costReady || rmb === undefined || !Number.isFinite(rmb)) return ''
  const amount = ctx.currency === 'USD' ? rmb / effectiveRateOf(ctx.usdExchangeRate) : rmb
  return formatCsvNumberCell(amount, 4)
}

function cacheHitPercent(totals: Pick<UsageTotals, 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>): number {
  const inputSide = totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens
  return inputSide > 0 ? (totals.cacheReadTokens / inputSide) * 100 : 0
}

function totalTokensOf(totals: Pick<UsageTotals, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>): number {
  return totals.inputTokens + totals.outputTokens + totals.cacheReadTokens + totals.cacheWriteTokens
}

function finalizeCsv(rows: readonly (readonly string[])[]): string {
  return UTF8_BOM + rows.map(cells => cells.join(',')).join('\r\n') + '\r\n'
}

/**
 * Serialize per-day usage rows to a UTF-8 BOM CSV document.
 * @param rows - costed day rows.
 * @param ctx - export language, currency, FX rate, and cost readiness.
 * @returns complete CSV document string.
 */
export function exportDailyCsv(rows: readonly UsageDayRow[], ctx: CsvExportContext): string {
  const header = ctx.lang === 'en'
    ? ['Date', 'Requests', 'Failures', 'Total Tokens', 'Input', 'Cache Read', 'Cache Write', 'Output', 'Cache Hit Rate (%)', 'Peak Cost Share (%)', `Cost (${ctx.currency})`, `Cache Saved (${ctx.currency})`]
    : ['日期', '请求数', '失败数', '总Token', '输入', '缓存读', '缓存写', '输出', '缓存命中率(%)', '峰时占比(%)', `费用(${ctx.currency})`, `缓存节省(${ctx.currency})`]
  const lines: string[][] = [header]
  for (const row of rows) {
    const peakShare = ctx.costReady && row.cost !== undefined && row.cost > 0
      ? ((row.peakCost ?? 0) / row.cost) * 100
      : (ctx.costReady ? 0 : undefined)
    lines.push([
      escapeCsvTextCell(row.day),
      formatCsvNumberCell(row.totals.requests),
      formatCsvNumberCell(row.totals.failures ?? 0),
      formatCsvNumberCell(totalTokensOf(row.totals)),
      formatCsvNumberCell(row.totals.inputTokens),
      formatCsvNumberCell(row.totals.cacheReadTokens),
      formatCsvNumberCell(row.totals.cacheWriteTokens),
      formatCsvNumberCell(row.totals.outputTokens),
      formatCsvNumberCell(cacheHitPercent(row.totals), 1),
      formatCsvNumberCell(peakShare, 1),
      formatCsvCostCell(row.cost, ctx),
      formatCsvCostCell(ctx.costReady ? (row.cacheSavedCost ?? 0) : undefined, ctx),
    ])
  }
  return finalizeCsv(lines)
}

/**
 * Serialize per-project usage rows to a UTF-8 BOM CSV document.
 * @param rows - aggregated project rows.
 * @param ctx - export language, currency, FX rate, and cost readiness.
 * @returns complete CSV document string.
 */
export function exportProjectCsv(rows: readonly ProjectUsageRow[], ctx: CsvExportContext): string {
  const header = ctx.lang === 'en'
    ? ['Project', 'Sessions', 'Requests', 'Total Tokens', 'Input', 'Cache Read', 'Cache Write', 'Output', 'Cache Hit Rate (%)', `Cost (${ctx.currency})`]
    : ['项目', '会话数', '请求数', '总Token', '输入', '缓存读', '缓存写', '输出', '缓存命中率(%)', `费用(${ctx.currency})`]
  const untitled = ctx.lang === 'en' ? 'Untitled' : '未归属'
  const lines: string[][] = [header]
  for (const row of rows) {
    lines.push([
      escapeCsvTextCell(row.name !== '' ? row.name : untitled),
      formatCsvNumberCell(row.sessionCount),
      formatCsvNumberCell(row.totals.requests),
      formatCsvNumberCell(totalTokensOf(row.totals)),
      formatCsvNumberCell(row.totals.inputTokens),
      formatCsvNumberCell(row.totals.cacheReadTokens),
      formatCsvNumberCell(row.totals.cacheWriteTokens),
      formatCsvNumberCell(row.totals.outputTokens),
      formatCsvNumberCell(cacheHitPercent(row.totals), 1),
      formatCsvCostCell(row.cost, ctx),
    ])
  }
  return finalizeCsv(lines)
}

/**
 * Serialize per-model usage rows to a UTF-8 BOM CSV document.
 * @param rows - costed model rows.
 * @param ctx - export language, currency, FX rate, and cost readiness.
 * @returns complete CSV document string.
 */
export function exportModelCsv(rows: readonly CostedModelRow[], ctx: CsvExportContext): string {
  const header = ctx.lang === 'en'
    ? ['Model', 'Requests', 'Failures', 'Total Tokens', 'Input', 'Cache Read', 'Cache Write', 'Output', 'Cache Hit Rate (%)', 'Avg TTFT (ms)', 'Avg Speed (tok/s)', `Cost (${ctx.currency})`, `Cache Saved (${ctx.currency})`]
    : ['模型', '请求数', '失败数', '总Token', '输入', '缓存读', '缓存写', '输出', '缓存命中率(%)', '平均首字(ms)', '平均速度(tok/s)', `费用(${ctx.currency})`, `缓存节省(${ctx.currency})`]
  const lines: string[][] = [header]
  for (const row of rows) {
    lines.push([
      escapeCsvTextCell(row.model),
      formatCsvNumberCell(row.totals.requests),
      formatCsvNumberCell(row.totals.failures ?? 0),
      formatCsvNumberCell(totalTokensOf(row.totals)),
      formatCsvNumberCell(row.totals.inputTokens),
      formatCsvNumberCell(row.totals.cacheReadTokens),
      formatCsvNumberCell(row.totals.cacheWriteTokens),
      formatCsvNumberCell(row.totals.outputTokens),
      formatCsvNumberCell(cacheHitPercent(row.totals), 1),
      row.perf !== undefined ? formatCsvNumberCell(Math.round(row.perf.firstTokenMs)) : '',
      row.perf !== undefined ? formatCsvNumberCell(row.perf.tokensPerSec, 1) : '',
      formatCsvCostCell(row.cost, ctx),
      formatCsvCostCell(ctx.costReady ? (row.cacheSavedCost ?? 0) : undefined, ctx),
    ])
  }
  return finalizeCsv(lines)
}

function avgTtftMsOfSession(row: SessionUsageRow): number | undefined {
  const samples = row.totals.perfStreamCount ?? 0
  if (samples > 0 && row.totals.perfStreamFirstMsSum !== undefined && Number.isFinite(row.totals.perfStreamFirstMsSum)) {
    return Math.round(row.totals.perfStreamFirstMsSum / samples)
  }
  const et = row.executionTiming
  if (et !== undefined && et.steps > 0 && Number.isFinite(et.ttftMs) && et.ttftMs > 0) {
    return Math.round(et.ttftMs / et.steps)
  }
  return undefined
}

/**
 * Serialize full subtree-folded session rows (without Top-N truncation) to a
 * UTF-8 BOM CSV document.
 * @param rows - complete session rows.
 * @param ctx - export language, currency, FX rate, and cost readiness.
 * @returns complete CSV document string.
 */
export function exportSessionCsv(rows: readonly SessionUsageRow[], ctx: CsvExportContext): string {
  const header = ctx.lang === 'en'
    ? ['Session ID', 'Title', 'Project', 'Subagents', 'Requests', 'Total Tokens', 'Input', 'Cache Read', 'Cache Write', 'Output', 'Cache Hit Rate (%)', 'Last Active', `Cost (${ctx.currency})`, 'Wall Time (ms)', 'LLM Time (ms)', 'Tool Time (ms)', 'Turns', 'Avg TTFT (ms)']
    : ['会话ID', '标题', '项目', '子代理数', '请求数', '总Token', '输入', '缓存读', '缓存写', '输出', '缓存命中率(%)', '最后活跃时间', `费用(${ctx.currency})`, '实际用时(ms)', '模型用时(ms)', '工具用时(ms)', '轮次', '平均首字(ms)']
  const untitled = ctx.lang === 'en' ? 'Untitled' : '未归属'
  const lines: string[][] = [header]
  for (const row of rows) {
    const projectName = row.cwd !== undefined && row.cwd !== ''
      ? dirTailOf(belongedCwdOf(row.cwd))
      : untitled
    const et = row.executionTiming
    const avgTtftMs = avgTtftMsOfSession(row)
    lines.push([
      escapeCsvTextCell(row.sessionId),
      escapeCsvTextCell(row.title ?? ''),
      escapeCsvTextCell(projectName),
      formatCsvNumberCell(row.childCount ?? 0),
      formatCsvNumberCell(row.totals.requests),
      formatCsvNumberCell(totalTokensOf(row.totals)),
      formatCsvNumberCell(row.totals.inputTokens),
      formatCsvNumberCell(row.totals.cacheReadTokens),
      formatCsvNumberCell(row.totals.cacheWriteTokens),
      formatCsvNumberCell(row.totals.outputTokens),
      formatCsvNumberCell(cacheHitPercent(row.totals), 1),
      escapeCsvTextCell(formatLocalTimestamp(row.lastTime)),
      formatCsvCostCell(row.cost, ctx),
      et !== undefined ? formatCsvNumberCell(Math.round(et.wallMs)) : '',
      et !== undefined ? formatCsvNumberCell(Math.round(et.llmMs)) : '',
      et !== undefined ? formatCsvNumberCell(Math.round(et.toolMs)) : '',
      et !== undefined ? formatCsvNumberCell(et.turns) : '',
      avgTtftMs !== undefined ? formatCsvNumberCell(avgTtftMs) : '',
    ])
  }
  return finalizeCsv(lines)
}

function billingStatusLabel(costExcluded: boolean | undefined, lang: ExportLang): string {
  if (costExcluded === true) return lang === 'en' ? 'Not included' : '不计入'
  return lang === 'en' ? 'Included' : '计入'
}

/**
 * Serialize per-provider usage rows to a UTF-8 BOM CSV document.
 * @param rows - costed provider rows.
 * @param ctx - export options plus optional display-name map.
 * @returns complete CSV document string.
 */
export function exportProviderCsv(
  rows: readonly CostedProviderRow[],
  ctx: CsvExportContext & { providerNames?: Readonly<ProviderNameIndex> },
): string {
  const header = ctx.lang === 'en'
    ? ['Provider', 'Route Key', 'Requests', 'Failures', 'Total Tokens', 'Input', 'Cache Read', 'Cache Write', 'Output', 'Cache Hit Rate (%)', 'Billing Status', `Cost (${ctx.currency})`, `Cache Saved (${ctx.currency})`]
    : ['供应商', '路由键', '请求数', '失败数', '总Token', '输入', '缓存读', '缓存写', '输出', '缓存命中率(%)', '计费状态', `费用(${ctx.currency})`, `缓存节省(${ctx.currency})`]
  const unattributed = ctx.lang === 'en' ? 'Unattributed' : '未归属'
  const lines: string[][] = [header]
  for (const row of rows) {
    const displayName = row.provider === ''
      ? unattributed
      : providerLabel(row.provider, ctx.providerNames)
    lines.push([
      escapeCsvTextCell(displayName),
      escapeCsvTextCell(row.provider),
      formatCsvNumberCell(row.totals.requests),
      formatCsvNumberCell(row.totals.failures ?? 0),
      formatCsvNumberCell(totalTokensOf(row.totals)),
      formatCsvNumberCell(row.totals.inputTokens),
      formatCsvNumberCell(row.totals.cacheReadTokens),
      formatCsvNumberCell(row.totals.cacheWriteTokens),
      formatCsvNumberCell(row.totals.outputTokens),
      formatCsvNumberCell(cacheHitPercent(row.totals), 1),
      escapeCsvTextCell(billingStatusLabel(row.costExcluded, ctx.lang)),
      formatCsvCostCell(row.cost, ctx),
      formatCsvCostCell(ctx.costReady ? (row.cacheSavedCost ?? 0) : undefined, ctx),
    ])
  }
  return finalizeCsv(lines)
}

function recordKindLabel(record: UsageRecord, lang: ExportLang): string {
  if (record.failureCode !== undefined) {
    return lang === 'en' ? 'Failure' : '失败'
  }
  const kind = record.kind
  switch (kind) {
    case 'failure':
      return lang === 'en' ? 'Failure' : '失败'
    case 'compaction':
      return lang === 'en' ? 'Compaction' : '压缩'
    case 'aux':
      return lang === 'en' ? 'Auxiliary' : '辅助'
    case 'web':
      return lang === 'en' ? 'Web' : '联网'
    case 'request':
    default:
      return lang === 'en' ? 'Request' : '请求'
  }
}

function peakSlotLabel(isPeak: boolean | undefined, lang: ExportLang): string {
  if (isPeak === undefined) return ''
  if (isPeak) return lang === 'en' ? 'Peak' : '峰时'
  return lang === 'en' ? 'Off-peak' : '谷时'
}

/**
 * Serialize raw usage records to a UTF-8 BOM CSV document, sorted ascending by
 * event time and capped to the latest {@link MAX_EXPORT_RECORDS} rows.
 * @param entries - resolved record entries.
 * @param ctx - export language, currency, FX rate, and cost readiness.
 * @returns CSV document string and truncation flag.
 */
export function exportRecordsCsv(
  entries: readonly ExportRecordEntry[],
  ctx: CsvExportContext,
): { csv: string; truncated: boolean } {
  const header = ctx.lang === 'en'
    ? ['Time', 'Kind', 'Project', 'Session ID', 'Session Title', 'Model', 'Provider', 'Total Tokens', 'Input', 'Cache Read', 'Cache Write', 'Output', 'Cache Hit Rate (%)', 'Peak/Off-Peak', 'Latency (ms)', 'Billing Status', `Cost (${ctx.currency})`, 'First Token Latency (ms)']
    : ['时间', '类型', '项目', '会话ID', '会话标题', '模型', '供应商', '总Token', '输入', '缓存读', '缓存写', '输出', '缓存命中率(%)', '峰谷', '延迟(ms)', '计费状态', `费用(${ctx.currency})`, '首字延迟(ms)']
  const untitled = ctx.lang === 'en' ? 'Untitled' : '未归属'
  const unattributed = ctx.lang === 'en' ? 'Unattributed' : '未归属'

  const sorted = [...entries].sort((left, right) => left.record.time - right.record.time)
  const truncated = sorted.length > MAX_EXPORT_RECORDS
  const retained = truncated ? sorted.slice(-MAX_EXPORT_RECORDS) : sorted

  const lines: string[][] = [header]
  for (const entry of retained) {
    const rec = entry.record
    const inputTokens = rec.usage?.inputTokens ?? 0
    const outputTokens = rec.usage?.outputTokens ?? 0
    const cacheReadTokens = rec.usage?.cacheReadTokens ?? 0
    const cacheWriteTokens = rec.usage?.cacheWriteTokens ?? 0
    const bucketTotals = { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }
    const providerDisplay = rec.provider === undefined || rec.provider === ''
      ? unattributed
      : entry.providerName
    const projectDisplay = entry.project !== '' ? entry.project : untitled
    lines.push([
      escapeCsvTextCell(formatLocalTimestamp(rec.time)),
      escapeCsvTextCell(recordKindLabel(rec, ctx.lang)),
      escapeCsvTextCell(projectDisplay),
      escapeCsvTextCell(rec.sessionId),
      escapeCsvTextCell(entry.sessionTitle),
      escapeCsvTextCell(entry.model),
      escapeCsvTextCell(providerDisplay),
      formatCsvNumberCell(totalTokensOf(bucketTotals)),
      formatCsvNumberCell(inputTokens),
      formatCsvNumberCell(cacheReadTokens),
      formatCsvNumberCell(cacheWriteTokens),
      formatCsvNumberCell(outputTokens),
      formatCsvNumberCell(cacheHitPercent(bucketTotals), 1),
      escapeCsvTextCell(peakSlotLabel(entry.isPeak, ctx.lang)),
      rec.latencyMs !== undefined && Number.isFinite(rec.latencyMs)
        ? formatCsvNumberCell(Math.round(rec.latencyMs))
        : '',
      escapeCsvTextCell(billingStatusLabel(entry.costExcluded, ctx.lang)),
      formatCsvCostCell(entry.costRmb, ctx),
      rec.firstTokenLatencyMs !== undefined && Number.isFinite(rec.firstTokenLatencyMs)
        ? formatCsvNumberCell(Math.round(rec.firstTokenLatencyMs))
        : '',
    ])
  }
  return { csv: finalizeCsv(lines), truncated }
}
