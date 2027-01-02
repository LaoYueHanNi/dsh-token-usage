/**
 * The conversation usage tab's request pool (最新请求 / 实时请求): the
 * active-first request panel (items[0], six fixed metrics in order: cache hit,
 * input, output, first token, latency, speed — with cost / cache read /
 * cache write demoted to the footer) plus the history table of up to 19
 * earlier rows (columns frozen in order: origin, state, time, model, cache
 * hit, input, output, cache read, cache write, first token, latency, speed,
 * cost). The cache-write column is omitted when every visible request lacks
 * a reported write bucket.
 *
 * Every figure comes from the server snapshot (`requestDetails`) — the
 * component never re-derives rates or speeds, never runs its own clock
 * (in-flight elapsed is server-anchored), and never fills an unknown with a
 * zero or a session mean. Live streaming estimates carry explicit
 * `outputEstimated` / `speedEstimated` flags and render with a `~` prefix and
 * distinct accent until completion replaces them with settled provider counts.
 * The 「缓存过低」 label is a low-hit heuristic the
 * server already gated through every exclusion; its tooltip says so.
 *
 * @module token-usage/client/RequestPool
 */

import { Fragment, memo, useEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { CompactionRoiInline } from './ContextHealthCard.tsx'
import { ExcludedCostValue } from './ExcludedCostText.tsx'
import type { CurrencyView } from './format.ts'
import { HoverHint } from './HoverHint.tsx'
import { FailureHint } from './StatCard.tsx'
import { bandOf, failureCodeLabel, formatCost, formatCostExact, formatRequestDay, formatRequestRate, formatRequestRateExact, formatTimeOfDay, formatTokens, formatTtft, isSubCentCost, requestDayKey } from './format.ts'
import { bandClassOf } from './HitRateText.tsx'
import type { CompactionAttributionItem, CompactionRoiRecord, RequestAdvisoryView, RequestDetailCache, RequestDetailView, SessionRequestDetails } from '../wire.ts'
import type { ConversationStatus } from '../wire.ts'
import styles from './UsageView.module.css'
import healthStyles from './ContextHealthCard.module.css'
import surface from './surface.module.css'

export interface RequestPoolProps {
  details: SessionRequestDetails
  /** The focused session: rows from it are 「本会话」, from side chats
   * 「侧边对话」, and from subagent descendants 「子会话」. */
  focusId: string
  /** Session ids known to be side conversations (`origin === 'side'`). */
  sideSessionIds?: ReadonlySet<string>
  view: CurrencyView
  /** Epoch ms of the last successful refresh; set while the latest refresh
   * failed and the panel kept its previous snapshot (the stale notice). */
  staleAt?: number
  /** Optional completed compaction ROI + working-set page-fault records. */
  compactionRois?: readonly CompactionRoiRecord[]
  /** Snapshot currency for ROI figures; null when unpriced. */
  compactionCurrency?: 'CNY' | 'USD' | null
  /** True when the pool mounts from an empty first-paint placeholder so the
   * outer reveal fade runs once without stacking `.latestPanel`'s arrival motion. */
  revealFade?: boolean
  /** Optional host callback (`ConvViewOwnerProps.inspectRequest`) opening one
   * model request directly in Trajectory when `(turn, step)` is known. */
  onInspectRequest?: ((turn: number, step: number) => void) | undefined
  t: TranslateNS<'token-usage'>
}

function hasRequestDiagnostics(detail: RequestDetailView): boolean {
  return detail.providerRequestId !== undefined
    || detail.providerTraceId !== undefined
    || detail.httpStatus !== undefined
    || detail.providerRetryAfterMs !== undefined
    || detail.finishMaxTokens !== undefined
    || detail.truncated === true
}

function canInspectDetailRequest(
  detail: RequestDetailView,
  focusId: string,
  onInspectRequest: ((turn: number, step: number) => void) | undefined,
): boolean {
  return onInspectRequest !== undefined
    && detail.sessionId === focusId
    && detail.kind !== 'aux'
    && detail.kind !== 'compaction'
    && detail.turn !== undefined
    && detail.step !== undefined
}

async function copyDiagnosticText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fall through to execCommand fallback below.
    }
  }
  if (typeof document !== 'undefined') {
    try {
      const textarea = document.createElement('textarea')
      textarea.value = text
      textarea.style.position = 'fixed'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.select()
      const ok = typeof document.execCommand === 'function' && document.execCommand('copy')
      document.body.removeChild(textarea)
      return ok
    } catch {
      return false
    }
  }
  return false
}

function TruncatedTag({ detail, t }: { detail: RequestDetailView; t: TranslateNS<'token-usage'> }): ReactNode {
  if (detail.truncated !== true && detail.finishMaxTokens === undefined) return null
  const label = detail.finishMaxTokens !== undefined
    ? t('pool.truncated.tooltipCap', { tokens: formatTokens(detail.finishMaxTokens) })
    : t('pool.truncated.tooltip')
  return (
    <HoverHint label={label} side="top" tone="amber">
      <span className={styles['truncatedTag']} tabIndex={0} data-truncated-tag="true">{t('pool.truncated.badge')}</span>
    </HoverHint>
  )
}

function CopyableDiagnosticField({
  label,
  value,
  fieldKey,
  t,
}: {
  label: string
  value: string
  fieldKey: 'requestId' | 'traceId'
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timerRef.current), [])

  const handleCopy = (): void => {
    void copyDiagnosticText(value).then((ok) => {
      if (!ok) return
      setCopied(true)
      window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => setCopied(false), 1_500)
    })
  }

  return (
    <span className={styles['diagItem']} data-diag-field={fieldKey}>
      <span className={styles['diagLabel']}>{label}</span>
      <code className={styles['diagCode']} title={value}>{value}</code>
      <button
        type="button"
        className={styles['diagCopyBtn']}
        data-diag-copy={fieldKey}
        aria-label={`${t('pool.diag.copy')} ${label}`}
        onClick={handleCopy}
      >
        {copied ? t('pool.diag.copied') : t('pool.diag.copy')}
      </button>
    </span>
  )
}

function RequestDiagnosticsStrip({
  detail,
  t,
}: {
  detail: RequestDetailView
  t: TranslateNS<'token-usage'>
}): ReactNode {
  if (!hasRequestDiagnostics(detail)) return null
  return (
    <div className={styles['diagStrip']} data-request-diagnostics={detail.id}>
      {detail.providerRequestId !== undefined && (
        <CopyableDiagnosticField
          label={t('pool.diag.requestId')}
          value={detail.providerRequestId}
          fieldKey="requestId"
          t={t}
        />
      )}
      {detail.providerTraceId !== undefined && (
        <CopyableDiagnosticField
          label={t('pool.diag.traceId')}
          value={detail.providerTraceId}
          fieldKey="traceId"
          t={t}
        />
      )}
      {detail.httpStatus !== undefined && (
        <span className={styles['diagItem']} data-diag-field="httpStatus">
          <span className={styles['diagLabel']}>{t('pool.diag.httpStatus')}</span>
          <code className={styles['diagCode']}>{String(detail.httpStatus)}</code>
        </span>
      )}
      {detail.providerRetryAfterMs !== undefined && (
        <span className={styles['diagItem']} data-diag-field="retryAfter">
          <span className={styles['diagLabel']}>{t('pool.diag.retryAfter')}</span>
          <code className={styles['diagCode']}>{`${String(Math.max(1, Math.round(detail.providerRetryAfterMs / 1000)))}s`}</code>
        </span>
      )}
      {(detail.truncated === true || detail.finishMaxTokens !== undefined) && (
        <span className={styles['diagItem']} data-diag-field="maxTokens">
          <span className={styles['diagLabel']}>{t('pool.diag.maxTokens')}</span>
          <code className={styles['diagCode']}>
            {detail.finishMaxTokens !== undefined ? `${formatTokens(detail.finishMaxTokens)} tok` : 'max-tokens'}
          </code>
        </span>
      )}
    </div>
  )
}

function InspectRequestButton({
  turn,
  step,
  onInspectRequest,
  t,
}: {
  turn: number
  step: number
  onInspectRequest: (turn: number, step: number) => void
  t: TranslateNS<'token-usage'>
}): ReactNode {
  return (
    <HoverHint label={t('pool.inspectRequest')} side="top" nowrap>
      <button
        type="button"
        className={styles['poolActionBtn']}
        data-inspect-request={`${String(turn)}:${String(step)}`}
        aria-label={t('pool.inspectRequest')}
        onClick={() => onInspectRequest(turn, step)}
      >
        <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M6 3.5H12.5V10M12.5 3.5L4.5 11.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
    </HoverHint>
  )
}

function DiagnosticsToggleButton({
  id,
  expanded,
  onToggle,
  t,
}: {
  id: string
  expanded: boolean
  onToggle: () => void
  t: TranslateNS<'token-usage'>
}): ReactNode {
  return (
    <HoverHint label={t('pool.diag.toggle')} side="top" nowrap>
      <button
        type="button"
        className={expanded ? `${styles['poolActionBtn']} ${styles['poolActionBtnActive']}` : styles['poolActionBtn']}
        data-diag-toggle={id}
        aria-expanded={expanded}
        aria-label={t('pool.diag.toggle')}
        onClick={onToggle}
      >
        ID
      </button>
    </HoverHint>
  )
}

/** The state pill's color class (state is never color-only — the label text
 * and the metrics columns carry the same facts). */
function stateClassOf(state: RequestDetailView['state']): string {
  switch (state) {
    case 'failed': return styles['stateFailed'] ?? ''
    case 'cancelled':
    case 'interrupted':
    case 'waiting': return styles['statePending'] ?? ''
    case 'streaming': return styles['stateStreaming'] ?? ''
    default: return styles['stateDone'] ?? ''
  }
}

/** Numeric colour follows the summary cards, independently of label eligibility. */
function hitClassOf(cache: RequestDetailCache): string | undefined {
  if (cache.rate === undefined) return styles['zeroDim'] ?? ''
  return bandClassOf(bandOf(cache.rate))
}

/** The hit cell's tooltip: the low-hit explanation (with the raw-precision
 * note when rounding would hide a sub-threshold rate) or the exclusion
 * reason. Unknown figures explain their unknown instead of going silent.
 * The compaction attribution (when the row carries one) rides the same
 * tooltip as its closing section — real-world feedback dropped the standalone
 * badge as redundant next to the 缓存过低 marker, and the causal chain reads
 * exactly where the rate is questioned. The wording says the prefix WAS
 * rewritten and cache behaviour MAY be affected — never that compaction
 * caused a cache loss, because a high-hit row can carry the same attribution
 * (the miss severity depends on the earliest rewritten position, which the
 * plugin cannot see). */
function hitTooltipOf(cache: RequestDetailCache, t: TranslateNS<'token-usage'>, attribution?: readonly CompactionAttributionItem[]): string {
  const lines: string[] = []
  if (cache.rate === undefined) {
    if (cache.reason !== undefined) lines.push(t(`pool.excluded.${cache.reason}`))
  } else {
    const display = formatRequestRate(cache.rate)
    if (cache.band === 'loss') {
      lines.push(t('pool.cache.tooltip', { rate: display }))
      // Show raw precision when rounding hides why the loss label applies.
      if (Number.parseFloat(display) >= 50) {
        lines.push(t('pool.cache.roundedDown', { rate: formatRequestRateExact(cache.rate) }))
      }
    } else if (cache.reason !== undefined) {
      lines.push(t(`pool.excluded.${cache.reason}`))
    }
  }
  if (attribution !== undefined) {
    lines.push(t('pool.attribution.prefix'))
    for (const item of attribution) {
      lines.push(item.kind === 'prune'
        ? t('pool.attribution.prune', { count: String(item.count), tokens: formatTokens(item.shadowedTokenCount) })
        : t('pool.attribution.summary', { tokens: formatTokens(item.shadowedTokenCount) }))
    }
  }
  return lines.join('\n')
}

/** The hit cell keeps request precision, shared numeric colours, and its explanation. */
function HitCell({ cache, attribution, t }: { cache: RequestDetailCache; attribution?: readonly CompactionAttributionItem[] | undefined; t: TranslateNS<'token-usage'> }): ReactNode {
  const text = formatRequestRate(cache.rate)
  const tooltip = hitTooltipOf(cache, t, attribution)
  const content = <span className={hitClassOf(cache)}>{text}</span>
  return tooltip === ''
    ? content
    : <HoverHint label={tooltip} side="top"><span tabIndex={0}>{content}</span></HoverHint>
}

/** The model + kind-badge pair as one non-breaking inline group: the model
 * name compresses first, the kind badge (auxiliary subtype or compaction)
 * never wraps onto its own line. Kind is always the model cell's badge —
 * the origin column states only whose session issued the request. */
function ModelCell({ detail, cache, t }: { detail: RequestDetailView; cache: RequestDetailCache; t: TranslateNS<'token-usage'> }): ReactNode {
  const rawModel = detail.responseModel ?? detail.requestedModel
  const model = detail.modelId ?? rawModel
  const modelTooltip = model !== rawModel
    ? `${rawModel} → ${model}`
    : detail.responseModel !== undefined && detail.responseModel !== detail.requestedModel
      ? `${detail.requestedModel} → ${detail.responseModel}`
      : model
  const name = (
    <HoverHint label={modelTooltip} side="top">
      <span className={styles['modelName']} tabIndex={0}>{model}</span>
    </HoverHint>
  )
  const kindLabel = detail.kind === 'aux' && detail.auxKind !== undefined
    ? t(`pool.kind.${detail.auxKind}`)
    : detail.kind === 'compaction'
      ? t('pool.kind.compaction')
      : undefined
  // No attribution badge of its own: the rewrite's causal chain lives in the
  // hit cell's tooltip (real-world feedback found a standalone pill redundant
  // next to the 缓存过低 marker). The loss marker shares the same tooltip, so
  // it explains the attribution too.
  if (cache.band !== 'loss') {
    return <span className={styles['modelInline']}>
      {name}
      {kindLabel !== undefined && <span className={styles['auxKind']} aria-label={kindLabel}>{kindLabel}</span>}
      <TruncatedTag detail={detail} t={t} />
    </span>
  }
  return (
    <span className={styles['modelInline']}>
      {name}
      {kindLabel !== undefined && <span className={styles['auxKind']} aria-label={kindLabel}>{kindLabel}</span>}
      <TruncatedTag detail={detail} t={t} />
      <HoverHint label={hitTooltipOf(cache, t, detail.compactionAttribution)} side="top" tone="amber">
        <span className={styles['cacheLoss']} tabIndex={0}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m10.3 3.8-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3.2l-8-14a2 2 0 0 0-3.4 0Z" /><path d="M12 9v4m0 4h.01" /></svg>
          {t('pool.cache.label')}
        </span>
      </HoverHint>
    </span>
  )
}

/** The status cell carries the lifecycle state only: kind is the model
 * cell's badge, origin stays in the origin column — no dimension doubles
 * as another. */
function stateTextOf(detail: RequestDetailView, t: TranslateNS<'token-usage'>): ReactNode {
  const text = t(`pool.state.${detail.state}`)
  if (detail.state !== 'failed') return text
  return <FailureHint label={failureNoticeOf(detail, t).full}>{text}</FailureHint>
}

/** Latency column: settled rows show their measured latency; in-flight rows
 * show the server-anchored elapsed (已耗时); untimed rows stay —. */
function latencyTextOf(detail: RequestDetailView): string {
  if (detail.state === 'waiting' || detail.state === 'streaming') {
    return detail.elapsedMs !== undefined ? formatTtft(detail.elapsedMs) : '—'
  }
  return detail.latencyMs !== undefined ? formatTtft(detail.latencyMs) : '—'
}

/** Whether the output token count is a live streaming estimate. */
function isOutputEstimated(detail: RequestDetailView): boolean {
  return detail.state === 'streaming' && detail.outputEstimated === true && detail.outputTokens !== undefined
}

/** Whether the speed figure is a live streaming rolling-window estimate. */
function isSpeedEstimated(detail: RequestDetailView): boolean {
  return detail.state === 'streaming' && detail.speedEstimated === true && detail.speed !== undefined
}

/** Output column text: live streaming rows prefix `~`; settled rows format exact counts. */
function outputTextOf(detail: RequestDetailView): string {
  if (detail.outputTokens === undefined) return '—'
  const formatted = formatTokens(detail.outputTokens)
  return isOutputEstimated(detail) ? `~${formatted}` : formatted
}

/** Speed column: settled rows render exact tok/s; streaming rows with a rolling
 * estimate render `~N tok/s`; waiting or sub-threshold rows render —. */
function speedTextOf(detail: RequestDetailView): string {
  if (detail.state === 'completed' && detail.speed !== undefined) {
    return `${String(Math.round(detail.speed))} tok/s`
  }
  if (isSpeedEstimated(detail)) {
    return `~${String(Math.round(detail.speed!))} tok/s`
  }
  return '—'
}

/** Cost column: priced figures render through the view; unpriced and
 * usage-less rows show — (never a fabricated zero). */
function costTextOf(detail: RequestDetailView, view: CurrencyView): string {
  return detail.cost !== undefined && detail.pricingStatus === 'priced' ? formatCost(detail.cost, view) : '—'
}

/** Priced cost display node: attaches a compact exact-precision HoverHint only
 * when the converted cost falls into the sub-cent `<0.01` bucket. */
function CostValue({ detail, view, bold = false }: {
  detail: RequestDetailView
  view: CurrencyView
  bold?: boolean
}): ReactNode {
  const text = costTextOf(detail, view)
  const node = bold ? <b>{text}</b> : <span>{text}</span>
  if (detail.cost !== undefined && detail.pricingStatus === 'priced' && isSubCentCost(detail.cost, view)) {
    return <HoverHint label={formatCostExact(detail.cost, view)} side="top" nowrap>{node}</HoverHint>
  }
  return node
}

/** Compact amber peak-rate marker rendered beside a peak-billed request's cost. */
function PeakCostTag({ detail, t }: { detail: RequestDetailView; t: TranslateNS<'token-usage'> }): ReactNode {
  if (detail.peak !== true || detail.cost === undefined || detail.pricingStatus !== 'priced') return null
  const label = detail.peakMultiplier !== undefined
    ? t('pool.peak.tooltipMult', { mult: `×${detail.peakMultiplier}` })
    : t('pool.peak.tooltip')
  return (
    <HoverHint label={label} side="top" tone="amber">
      <span className={styles['peakTag']} tabIndex={0} data-peak-tag="true">{t('pool.peak.badge')}</span>
    </HoverHint>
  )
}

/** Token-bucket text: a present count formats; an absent one stays —
 * (explicit 0 is a count and renders 0). */
function tokenTextOf(value: number | undefined): string {
  return value !== undefined ? formatTokens(value) : '—'
}

function MetricValue({ text, unit = '', estimated = false }: { text: string; unit?: string; estimated?: boolean }): ReactNode {
  // Units and approximate prefixes stay visually quiet; the full text remains one accessible value.
  const match = text.match(/^(.*?)(tok\/s|s)$/)
  const rawValue = match?.[1] ?? text
  const suffix = text === '—' ? '' : match?.[2] ?? unit
  const hasApprox = estimated && rawValue.startsWith('~')
  const value = hasApprox ? rawValue.slice(1) : rawValue
  return (
    <span className={estimated ? styles['metricEstimated'] : undefined}>
      {hasApprox && <span className={styles['metricApprox']}>~</span>}
      {value}
      {suffix !== '' && <span className={styles['metricUnit']}>{suffix}</span>}
    </span>
  )
}

/** The panel's one-line notice: what it shows, how it reads, and the full
 * text behind the tooltip. `text` is the slot's line; `full` never drops a
 * fact the reader would otherwise lose. */
interface PanelNotice {
  /** 页脚右槽显示的一行文本。 */
  text: string
  /** Tooltip 的完整说明（可能比显示的长：会话状态 + 请求自身的诊断）。 */
  full: string
  /** 语气：`pending` 进行中（琥珀）、`error` 失败（红）、`neutral` 已结算（灰）。 */
  tone: 'pending' | 'error' | 'neutral'
}

function failureReasonOf(code: string | undefined, t: TranslateNS<'token-usage'>): string | undefined {
  if (code === undefined || code.trim() === '') return undefined
  const label = failureCodeLabel(code, t)
  return label === code ? code : t('pool.note.failureReason', { label, code })
}

function hasReportedUsage(detail: RequestDetailView): boolean {
  return [detail.inputTokens, detail.outputTokens, detail.cacheReadTokens, detail.cacheWriteTokens]
    .some(tokens => tokens !== undefined)
}

function failureNoticeOf(detail: RequestDetailView, t: TranslateNS<'token-usage'>): PanelNotice {
  const baseText = failureReasonOf(detail.failureCode, t) ?? t('pool.note.failed')
  const statusText = detail.httpStatus !== undefined
    ? t('pool.note.httpStatus', { status: String(detail.httpStatus) })
    : ''
  const retryAfterText = detail.providerRetryAfterMs !== undefined
    ? t('pool.note.retryAfter', { seconds: String(Math.max(1, Math.round(detail.providerRetryAfterMs / 1000))) })
    : ''
  const text = statusText !== '' ? `${baseText} (${statusText})` : baseText
  const usage = hasReportedUsage(detail) ? t('pool.note.failedUsageRecorded')
    : detail.cost === undefined && detail.excludedCost === undefined
      ? t('pool.note.failedUsageMissing')
      : ''
  return {
    text,
    full: [text, retryAfterText, usage, t('pool.note.failedAttempt')].filter(Boolean).join(' · '),
    tone: 'error',
  }
}

/** 已结算请求自身的诊断说明：辅助请求不重复解释（紧凑标记已经说明），
 * 缓存排除与计时/用量/定价的缺口各自说明自己。 */
function diagnosticOf(detail: RequestDetailView, t: TranslateNS<'token-usage'>): string {
  if (detail.kind === 'aux') return ''
  if (detail.pricingStatus === 'unpriced') return t('pool.note.unpriced')
  if (!hasReportedUsage(detail) && detail.cost === undefined && detail.excludedCost === undefined) return t('pool.note.noUsage')
  if (detail.latencyMs === undefined || detail.firstTokenLatencyMs === undefined) return t('pool.note.untimed')
  if (detail.cache.band === 'excluded' || detail.cache.band === 'unknown') {
    return detail.cache.reason !== undefined ? t(`pool.excluded.${detail.cache.reason}`) : ''
  }
  return ''
}

/** The panel's notice: the conversation's state first (waiting for a tool
 * result / this turn is done / retrying after a failure), then the request's
 * own lifecycle, then the settled request's diagnostic. A lower-priority
 * fact never disappears — it moves into the tooltip instead, so both stay
 * reachable. */
function noticeOf(
  detail: RequestDetailView,
  conversation: ConversationStatus | undefined,
  t: TranslateNS<'token-usage'>,
): PanelNotice | undefined {
  const one = (text: string, tone: PanelNotice['tone']): PanelNotice => ({ text, full: text, tone })
  // The request's own lifecycle note. A settled (successful) row has none.
  const own = ((): PanelNotice | undefined => {
    switch (detail.state) {
      case 'waiting': return one(t('pool.note.waiting'), 'pending')
      case 'streaming': return one(t('pool.note.streaming'), 'pending')
      case 'cancelled': return one(t('pool.note.cancelled'), 'pending')
      case 'interrupted': return one(t('pool.note.interrupted'), 'pending')
      case 'failed': return failureNoticeOf(detail, t)
      default: return undefined
    }
  })()
  // The settled request's own diagnostic — only a successful row carries one
  // (a failed attempt explains itself in its own note).
  const diagnostic = detail.state === 'completed' ? diagnosticOf(detail, t) : ''
  // The conversation's state is the headline; everything it outranks follows
  // it into the tooltip.
  const conversationNotice = (text: string, tone: PanelNotice['tone'], ...rest: string[]): PanelNotice => ({
    text,
    full: [text, ...rest, own?.full, diagnostic].filter(Boolean).join(' · '),
    tone,
  })
  if (conversation?.state === 'retrying') {
    const retry = conversation.retry
    const count = String(retry?.count ?? 1)
    const text = retry !== undefined && retry.max > 0
      ? t('pool.note.retrying', { count, max: String(retry.max) })
      : t('pool.note.retryingAlways', { count })
    const wait = retry === undefined
      ? ''
      : t('pool.note.retryWait', {
          seconds: String(Math.max(1, Math.round(retry.delayMs / 1000))),
        })
    const reason = detail.state === 'failed' && retry?.code === detail.failureCode
      ? undefined
      : failureReasonOf(retry?.code, t)
    return conversationNotice(text, 'pending', wait, reason ?? '')
  }
  if (conversation?.state === 'awaiting-tool') {
    return conversationNotice(t('pool.note.awaitingTool'), 'pending')
  }
  if (conversation?.state === 'turn-complete') {
    return conversationNotice(t('pool.note.turnComplete'), 'neutral')
  }
  if (own !== undefined) {
    return own
  }
  return diagnostic === '' ? undefined : one(diagnostic, 'neutral')
}

function advisoryTriggerLabel(trigger: string, t: TranslateNS<'token-usage'>): string {
  switch (trigger) {
    case 'host-prune-only': return t('advisory.trigger.host-prune-only')
    case 'painless-compaction-window': return t('advisory.trigger.painless-compaction-window')
    case 'intra-turn-step-rot': return t('advisory.trigger.intra-turn-step-rot')
    case 'axis-rot': return t('advisory.trigger.axis-rot')
    case 'axis-pressure': return t('advisory.trigger.axis-pressure')
    case 'multiplier-pressure-x-locality': return t('advisory.trigger.multiplier-pressure-x-locality')
    case 'model-initiated': return t('advisory.trigger.model-initiated')
    case 'model-deferred': return t('advisory.trigger.model-deferred')
    default: return trigger
  }
}

/** Inline companion strip for an active-compaction advisory & model decision anchored to a main request. */
function RequestAdvisoryInline({
  advisory,
  t,
}: {
  advisory: RequestAdvisoryView
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const levelClass = advisory.level === 'critical'
    ? healthStyles['advLevelCritical']
    : healthStyles['advLevelWarn']
  const outcomeClass = advisory.outcome === 'accepted'
    ? healthStyles['advOutcomeAccepted']
    : advisory.outcome === 'declined'
      ? healthStyles['advOutcomeDeclined']
      : healthStyles['advOutcomeMuted']
  const glyphClass = advisory.outcome === 'accepted'
    ? healthStyles['advGlyphAccepted']
    : advisory.outcome === 'declined'
      ? healthStyles['advGlyphDeclined']
      : healthStyles['advGlyphMuted']

  const tailParts: string[] = []
  if (advisory.outcome === 'accepted') {
    if (advisory.compactionStatus === 'succeeded' && advisory.savedTokens !== undefined && advisory.savedTokens > 0) {
      tailParts.push(t('advisory.tail.saved', { tokens: formatTokens(advisory.savedTokens) }))
    } else if (advisory.compactionStatus === 'failed') {
      tailParts.push(t('advisory.tail.failed'))
    } else if (advisory.compactionStatus === 'skipped') {
      tailParts.push(t('advisory.tail.skipped'))
    } else {
      tailParts.push(t('advisory.tail.scheduled', { mode: advisory.retainMode ?? 'normal' }))
    }
  } else if (advisory.outcome === 'declined' && advisory.cooldownSteps !== undefined && advisory.cooldownSteps > 0) {
    tailParts.push(t('advisory.tail.cooldown', { steps: String(advisory.cooldownSteps) }))
  } else if (advisory.outcome === 'ignored') {
    tailParts.push(t('advisory.tail.ignored'))
  } else if (advisory.outcome === 'turn-ended') {
    tailParts.push(t('advisory.tail.turnEnded'))
  } else if (advisory.outcome === 'advisory-only') {
    tailParts.push(t('advisory.tail.advisoryOnly'))
  }

  return (
    <div className={healthStyles['advInline']} data-request-advisory={advisory.outcome}>
      <span className={healthStyles['advLead']} aria-hidden="true">↳</span>
      <span className={`${healthStyles['advGlyph']} ${glyphClass}`} aria-hidden="true" />
      <span className={`${healthStyles['advLevel']} ${levelClass}`}>
        {t(advisory.level === 'critical' ? 'advisory.inline.critical' : 'advisory.inline.warn')}
      </span>
      <span className={healthStyles['advTrigger']}>
        {advisoryTriggerLabel(advisory.triggerReason, t)}
        {advisory.occupancyPct > 0 ? ` · ${String(advisory.occupancyPct)}%` : ''}
      </span>
      <span className={healthStyles['advArrow']} aria-hidden="true">→</span>
      <span className={`${healthStyles['advOutcome']} ${outcomeClass}`}>
        {t(`advisory.outcome.${advisory.outcome}`)}
      </span>
      {advisory.reason !== undefined && advisory.reason !== '' && (
        <span className={healthStyles['advReason']} title={advisory.reason}>
          {t('chatTool.quote', { text: advisory.reason })}
        </span>
      )}
      {tailParts.length > 0 && (
        <span className={healthStyles['advTail']}>{tailParts.join(' · ')}</span>
      )}
    </div>
  )
}

/** Fixed-layout column floors in px, in table order (origin, state, time,
 * model, cache hit, input, output, cache read, first token, latency, speed,
 * cost): each is the smallest width that column's content ever needs, so
 * `table-layout: fixed` can treat them as true floors — the pane shares
 * whatever surplus remains equally across all columns, and once the pane
 * can no longer fit the floors the table scrolls. The optional cache-write
 * column carries its own floor. */
const POOL_COL_FLOORS: readonly number[] = [52, 52, 64, 120, 56, 52, 58, 56, 44, 52, 78, 92]
const POOL_COL_FLOOR_CACHE_WRITE = 56

/** One history row: the metrics stay in the visible order cache hit, input,
 * output, cache read, optional cache write, first token, latency, speed, cost.
 * Numbers right-aligned via the shared table CSS. */
function originLabelKeyOf(
  sessionId: string,
  focusId: string,
  sideSessionIds?: ReadonlySet<string>,
): 'pool.origin.self' | 'pool.origin.side' | 'pool.origin.child' {
  if (sessionId === focusId) return 'pool.origin.self'
  if (sideSessionIds?.has(sessionId) === true) return 'pool.origin.side'
  return 'pool.origin.child'
}

/** Display-time anchor shared by the row's time cell and the day grouping. */
function requestTimeOf(detail: RequestDetailView): number {
  return detail.orderBasis === 'record'
    ? detail.recordTime ?? detail.orderAt
    : detail.startedAt ?? detail.orderAt
}

function isoDateTimeOf(time: number): string | undefined {
  if (!Number.isFinite(time)) return undefined
  const date = new Date(time)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

function PoolRow({
  detail, focusId, sideSessionIds, view, showCacheWrite, fresh, colCount, roi, roiCurrency,
  diagExpanded, onToggleDiag, onInspectRequest, t,
}: {
  detail: RequestDetailView
  focusId: string
  sideSessionIds?: ReadonlySet<string>
  view: CurrencyView
  showCacheWrite: boolean
  fresh: boolean
  colCount: number
  roi: CompactionRoiRecord | undefined
  roiCurrency: 'CNY' | 'USD' | null
  diagExpanded: boolean
  onToggleDiag: () => void
  onInspectRequest?: ((turn: number, step: number) => void) | undefined
  t: TranslateNS<'token-usage'>
}): ReactNode {
  const originKey = originLabelKeyOf(detail.sessionId, focusId, sideSessionIds)
  const time = requestTimeOf(detail)
  const outputEstimated = isOutputEstimated(detail)
  const speedEstimated = isSpeedEstimated(detail)
  const speedText = speedTextOf(detail)
  const showDiag = hasRequestDiagnostics(detail)
  const showInspect = canInspectDetailRequest(detail, focusId, onInspectRequest)
  return (
    <Fragment>
      <tr className={fresh ? styles['poolRowFresh'] : undefined}>
        <td data-label={t('pool.col.origin')} className={styles['poolOrigin']}>{t(originKey)}</td>
        <td data-label={t('pool.col.state')} className={`${styles['poolState']} ${stateClassOf(detail.state)}`}>{stateTextOf(detail, t)}</td>
        <td data-label={t('pool.col.time')} className={styles['poolTime']}>
          <span className={styles['poolTimeInline']}>
            <time dateTime={isoDateTimeOf(time)}>{formatTimeOfDay(time)}</time>
            {showDiag && (
              <DiagnosticsToggleButton
                id={detail.id}
                expanded={diagExpanded}
                onToggle={onToggleDiag}
                t={t}
              />
            )}
            {showInspect && (
              <InspectRequestButton
                turn={detail.turn!}
                step={detail.step!}
                onInspectRequest={onInspectRequest!}
                t={t}
              />
            )}
          </span>
        </td>
        <td data-label={t('pool.col.model')} className={styles['poolModel']}><ModelCell detail={detail} cache={detail.cache} t={t} /></td>
        <td data-label={t('pool.col.hit')}><HitCell cache={detail.cache} attribution={detail.compactionAttribution} t={t} /></td>
        <td data-label={t('pool.col.input')} title={t('pool.metric.hitInput')}>{tokenTextOf(detail.inputTokens)}</td>
        <td
          data-label={t('pool.col.output')}
          className={outputEstimated ? styles['metricEstimated'] : undefined}
          title={outputEstimated ? t('pool.metric.outputLive') : undefined}
        >
          {outputEstimated
            ? <><span className={styles['metricApprox']}>~</span>{formatTokens(detail.outputTokens!)}</>
            : tokenTextOf(detail.outputTokens)}
        </td>
        <td data-label={t('pool.col.cacheRead')}>{tokenTextOf(detail.cacheReadTokens)}</td>
        {showCacheWrite && <td data-label={t('pool.col.cacheWrite')}>{tokenTextOf(detail.cacheWriteTokens)}</td>}
        <td data-label={t('pool.col.ttft')}>{detail.firstTokenLatencyMs !== undefined ? formatTtft(detail.firstTokenLatencyMs) : '—'}</td>
        <td data-label={t('pool.col.latency')}>{latencyTextOf(detail)}</td>
        <td
          data-label={t('pool.col.speed')}
          className={speedEstimated ? styles['metricEstimated'] : undefined}
          title={speedEstimated ? t('pool.metric.speedLive') : detail.state === 'waiting' || detail.state === 'streaming' ? t('pool.metric.speedSettled') : undefined}
        >
          {speedEstimated && speedText.startsWith('~')
            ? <><span className={styles['metricApprox']}>~</span>{speedText.slice(1)}</>
            : speedText}
        </td>
        <td data-label={t('pool.col.cost')} className={styles['costCol']}>
          {detail.pricingStatus === 'excluded'
            ? <ExcludedCostValue excludedCost={detail.excludedCost} view={view} t={t} compact />
            : (
              <span className={styles['costCellInner']}>
                <PeakCostTag detail={detail} t={t} />
                <CostValue detail={detail} view={view} />
              </span>
            )}
        </td>
      </tr>
      {showDiag && diagExpanded && (
        <tr className={styles['diagRow']}>
          <td colSpan={colCount}>
            <RequestDiagnosticsStrip detail={detail} t={t} />
          </td>
        </tr>
      )}
      {detail.kind === 'compaction' && roi !== undefined && (
        <tr className={healthStyles['roiRow']}>
          <td colSpan={colCount}>
            <CompactionRoiInline roi={roi} currency={roiCurrency} t={t} />
          </td>
        </tr>
      )}
      {detail.advisory !== undefined && (
        <tr className={healthStyles['roiRow']}>
          <td colSpan={colCount}>
            <RequestAdvisoryInline advisory={detail.advisory} t={t} />
          </td>
        </tr>
      )}
    </Fragment>
  )
}

/** Ambient glow class for the latest-request hero card: reflects lifecycle
 * and cache-hit tone without adding extra chrome. */
function latestGlowClassOf(detail: RequestDetailView): string {
  if (detail.state === 'failed') return styles['latestGlowError'] ?? ''
  if (detail.state === 'waiting' || detail.state === 'streaming') return styles['latestGlowLive'] ?? ''
  if (detail.cache.band === 'loss' || detail.state === 'cancelled' || detail.state === 'interrupted') {
    return styles['latestGlowWarn'] ?? ''
  }
  if (detail.cache.rate !== undefined) {
    const band = bandOf(detail.cache.rate)
    if (band === 'healthy' || band === 'lime') return styles['latestGlowGood'] ?? ''
  }
  return ''
}

type PoolHistoryFilter = 'all' | 'failed' | 'low-cache'

/** Minimum prompt tokens required before classifying a non-failed request as low-cache. */
const LOW_CACHE_MIN_PROMPT_TOKENS = 2_000
/** Cache-hit threshold (ratio in `[0, 1]`) below which a non-failed request counts as low-cache. */
const LOW_CACHE_RATE_THRESHOLD = 0.3

function isLowCacheHistoryRow(detail: RequestDetailView): boolean {
  if (detail.state === 'failed') return false
  const promptTokens = (detail.inputTokens ?? 0) + (detail.cacheReadTokens ?? 0)
  if (promptTokens < LOW_CACHE_MIN_PROMPT_TOKENS) return false
  const rate = detail.cache.rate !== undefined
    ? detail.cache.rate
    : (detail.cacheReadTokens ?? 0) / promptTokens
  return rate < LOW_CACHE_RATE_THRESHOLD
}

/**
 * Full-width date separator above a group of older requests in the history
 * table: the row itself carries the calendar day (with 昨天/前天 wording when
 * applicable) and a hairline that runs to the right edge. It always belongs
 * to the group below it, so reading downward moves further into the past.
 */
function DayDividerRow({ time, now, colCount, t }: {
  time: number
  now: number
  colCount: number
  t: TranslateNS<'token-usage'>
}): ReactNode {
  return (
    <tr className={styles['poolDayRow']} data-day-divider={requestDayKey(time)}>
      <td colSpan={colCount}>
        <div className={styles['poolDaySep']}>
          <time className={styles['poolDayText']} dateTime={isoDateTimeOf(time)}>
            {formatRequestDay(time, now, t)}
          </time>
        </div>
      </td>
    </tr>
  )
}

/**
 * Both request-pool sections: the latest panel and the history table. The
 * panel renders even for an empty pool (the empty prompt) — a session with
 * zero completed requests but one waiting must still show the area, with
 * the waiting row in it.
 */
export const RequestPoolSections = memo(function RequestPoolSections({ details, focusId, sideSessionIds, view, staleAt, compactionRois, compactionCurrency = null, revealFade = false, onInspectRequest, t }: RequestPoolProps): ReactNode {
  const { items, limit, activeCount } = details
  const latest = items[0]
  const history = items.slice(1)
  const [historyFilter, setHistoryFilter] = useState<PoolHistoryFilter>('all')
  const [expandedDiagIds, setExpandedDiagIds] = useState<ReadonlySet<string>>(() => new Set())
  useEffect(() => {
    setHistoryFilter('all')
    setExpandedDiagIds(new Set())
  }, [focusId])
  const toggleDiagId = (id: string): void => {
    setExpandedDiagIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const failedHistoryCount = history.reduce((sum, item) => sum + (item.state === 'failed' ? 1 : 0), 0)
  const lowCacheHistoryCount = history.reduce((sum, item) => sum + (isLowCacheHistoryRow(item) ? 1 : 0), 0)
  const hasQuickFilter = failedHistoryCount > 0 || lowCacheHistoryCount > 0
  const effectiveFilter: PoolHistoryFilter =
    historyFilter === 'failed' && failedHistoryCount > 0
      ? 'failed'
      : historyFilter === 'low-cache' && lowCacheHistoryCount > 0
        ? 'low-cache'
        : 'all'
  const filteredHistory = effectiveFilter === 'failed'
    ? history.filter(item => item.state === 'failed')
    : effectiveFilter === 'low-cache'
      ? history.filter(isLowCacheHistoryRow)
      : history
  // Day separators: only when the pool (including the latest card above the
  // table) spans multiple local calendar days. Today's group carries no date
  // row; each older day gets one above its first visible history request.
  const renderNow = Date.now()
  const todayKey = requestDayKey(renderNow)
  const crossesDay = new Set(items.map(item => requestDayKey(requestTimeOf(item)))).size > 1
  const showCacheWrite = items.some(item => item.cacheWriteTokens !== undefined)
  const colFloors = showCacheWrite ? [...POOL_COL_FLOORS, POOL_COL_FLOOR_CACHE_WRITE] : POOL_COL_FLOORS
  const roiByAttempt = new Map<string, CompactionRoiRecord>()
  if (compactionRois !== undefined) {
    for (const roi of compactionRois) roiByAttempt.set(roi.attemptId, roi)
  }
  const roiOf = (detail: RequestDetailView): CompactionRoiRecord | undefined => {
    if (detail.kind !== 'compaction') return undefined
    return roiByAttempt.get(detail.durableRequestId ?? detail.id) ?? roiByAttempt.get(detail.id)
  }
  const beyond = Math.max(0, activeCount - items.filter(item => item.state === 'waiting' || item.state === 'streaming').length)
  // Arrival micro-motion: ignore the initial snapshot and focus switches,
  // then highlight newly demoted history rows and gently lift a new latest
  // request without unmounting the panel DOM.
  const seenFocusRef = useRef<string | undefined>(undefined)
  const seenHistoryRef = useRef<Set<string>>(new Set())
  const prevLatestIdRef = useRef<string | undefined>(undefined)
  const freshTimerRef = useRef<number | undefined>(undefined)
  const [freshIds, setFreshIds] = useState<ReadonlySet<string>>(() => new Set())
  const [latestArriveSlot, setLatestArriveSlot] = useState<0 | 1 | 2>(0)
  const latestId = latest?.id
  const historyKey = history.map(item => item.id).join('\n')
  useEffect(() => () => window.clearTimeout(freshTimerRef.current), [])
  useEffect(() => {
    const ids = historyKey === '' ? [] : historyKey.split('\n')
    if (seenFocusRef.current !== focusId) {
      seenFocusRef.current = focusId
      seenHistoryRef.current = new Set(ids)
      prevLatestIdRef.current = latestId
      window.clearTimeout(freshTimerRef.current)
      setFreshIds(prev => (prev.size === 0 ? prev : new Set()))
      setLatestArriveSlot(0)
      return
    }
    const newlyAdded = ids.filter(id => !seenHistoryRef.current.has(id))
    for (const id of ids) seenHistoryRef.current.add(id)
    if (newlyAdded.length > 0) {
      setFreshIds(new Set(newlyAdded))
      window.clearTimeout(freshTimerRef.current)
      freshTimerRef.current = window.setTimeout(() => {
        setFreshIds(new Set())
      }, 1_200)
    }
    if (latestId !== undefined && prevLatestIdRef.current !== undefined && latestId !== prevLatestIdRef.current) {
      setLatestArriveSlot(slot => (slot === 1 ? 2 : 1))
    }
    prevLatestIdRef.current = latestId
  }, [focusId, latestId, historyKey])
  // Scrollbar fade: the wrapper's thumb tints in only while the pane is
  // being scrolled, then fades back 800ms after the last event (the timer
  // dies with the component). Direct classList writes — no re-render.
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const wrapTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(wrapTimer.current), [])
  const handleWrapScroll = (): void => {
    const box = wrapRef.current
    const cls = styles['scrolling']
    if (box === null || cls === undefined) return
    if (!box.classList.contains(cls)) box.classList.add(cls)
    window.clearTimeout(wrapTimer.current)
    wrapTimer.current = window.setTimeout(() => {
      box.classList.remove(cls)
    }, 800)
  }

  const sectionClass = revealFade ? `${styles['poolSection']} ${styles['revealFade']}` : styles['poolSection']
  const latestPanel = (
    <section className={sectionClass} aria-label={t('pool.latest.title')}>
      <div className={styles['poolHead']}>
        <h3 className={styles['subtitle']}>{t('pool.latest.title')}</h3>
        <span className={styles['poolContext']}>{t('pool.latest.context')}</span>
      </div>
      {latest === undefined
        ? <div className={`${surface['surface']} ${styles['latestPanel']}`}><div className={styles['poolEmpty']}>{t('pool.empty')}</div></div>
        : (
            (() => {
              const inFlight = latest.state === 'waiting' || latest.state === 'streaming'
              const originKey = originLabelKeyOf(latest.sessionId, focusId, sideSessionIds)
              const time = requestTimeOf(latest)
              const notice = noticeOf(latest, details.conversation, t)
              // The note's colour follows its tone: failed reads as an error,
              // a settled note as quiet text, an in-flight / awaiting-tool note
              // as the amber 「still running」 voice.
              const noteClass = `${styles['requestNote']} ${notice?.tone === 'error'
                ? styles['requestNoteError'] ?? ''
                : notice?.tone === 'neutral'
                  ? styles['requestNoteNeutral'] ?? ''
                  : ''}`
              const latestClass = [
                surface['surface'],
                styles['latestPanel'],
                revealFade && latestArriveSlot === 0 ? styles['latestPanelStatic'] : '',
                latestGlowClassOf(latest),
                latestArriveSlot === 1 ? styles['latestArriveA'] : latestArriveSlot === 2 ? styles['latestArriveB'] : '',
              ].filter(Boolean).join(' ')
              const dotClass = inFlight
                ? `${styles['statusDot']} ${styles['statusDotLive']}`
                : styles['statusDot']
              const outputEstimated = isOutputEstimated(latest)
              const speedEstimated = isSpeedEstimated(latest)
              const outputMetric = <MetricValue text={outputTextOf(latest)} unit="tok" estimated={outputEstimated} />
              const speedMetric = <MetricValue text={speedTextOf(latest)} estimated={speedEstimated} />
              const latestHasDiag = hasRequestDiagnostics(latest)
              const latestDiagExpanded = latestHasDiag && expandedDiagIds.has(latest.id)
              const latestCanInspect = canInspectDetailRequest(latest, focusId, onInspectRequest)
              return (
                <div className={latestClass}>
                  <div className={styles['requestIdentity']}>
                    <span className={styles['poolBadge']}>{t(originKey)}</span>
                    <span className={`${styles['poolState']} ${stateClassOf(latest.state)}`}><span className={dotClass} aria-hidden="true" />{stateTextOf(latest, t)}</span>
                    <ModelCell detail={latest} cache={latest.cache} t={t} />
                    <span className={styles['requestIdentityActions']}>
                      <span className={styles['poolContext']}><time dateTime={isoDateTimeOf(time)}>{formatTimeOfDay(time)}</time></span>
                      {latestHasDiag && (
                        <DiagnosticsToggleButton
                          id={latest.id}
                          expanded={latestDiagExpanded}
                          onToggle={() => toggleDiagId(latest.id)}
                          t={t}
                        />
                      )}
                      {latestCanInspect && (
                        <InspectRequestButton
                          turn={latest.turn!}
                          step={latest.step!}
                          onInspectRequest={onInspectRequest!}
                          t={t}
                        />
                      )}
                    </span>
                  </div>
                  <div className={styles['requestMetrics']}>
                    <div>
                      <div className={styles['metricValue']}><HitCell cache={latest.cache} attribution={latest.compactionAttribution} t={t} /></div>
                      <div className={styles['metricLabel']}>{t('pool.col.hit')}</div>
                    </div>
                    <div>
                      <div className={styles['metricValue']}><MetricValue text={tokenTextOf(latest.inputTokens)} unit="tok" /></div>
                      <div className={styles['metricLabel']}>{t('pool.col.input')}</div>
                    </div>
                    <div>
                      <div className={styles['metricValue']}>
                        {outputEstimated
                          ? <HoverHint label={t('pool.metric.outputLive')} side="top" tone="amber"><span tabIndex={0}>{outputMetric}</span></HoverHint>
                          : outputMetric}
                      </div>
                      <div className={styles['metricLabel']}>{t('pool.col.output')}</div>
                    </div>
                    <div>
                      <div className={styles['metricValue']}><MetricValue text={latest.firstTokenLatencyMs !== undefined ? formatTtft(latest.firstTokenLatencyMs) : '—'} /></div>
                      <div className={styles['metricLabel']}>{t('pool.col.ttft')}</div>
                    </div>
                    <div>
                      <div className={styles['metricValue']}><MetricValue text={latencyTextOf(latest)} /></div>
                      <div className={styles['metricLabel']} title={inFlight ? t('pool.metric.elapsed') : undefined}>{inFlight ? t('pool.metric.elapsedShort') : t('pool.col.latency')}</div>
                    </div>
                    <div>
                      <div className={styles['metricValue']}>
                        {speedEstimated
                          ? <HoverHint label={t('pool.metric.speedLive')} side="top" tone="amber"><span tabIndex={0}>{speedMetric}</span></HoverHint>
                          : inFlight
                            ? <HoverHint label={t('pool.metric.speedSettled')} side="top"><span tabIndex={0}>{speedMetric}</span></HoverHint>
                            : speedMetric}
                      </div>
                      <div className={styles['metricLabel']}>{t('pool.col.speed')}</div>
                    </div>
                  </div>
                  <div className={styles['requestFooter']}>
                    <div className={styles['requestBuckets']}>
                      <span className={styles['bucketCostItem']}>
                        {t('pool.metric.cost')}{' '}
                        {latest.pricingStatus === 'excluded'
                          ? <ExcludedCostValue excludedCost={latest.excludedCost} view={view} t={t} compact />
                          : <><CostValue detail={latest} view={view} bold /><PeakCostTag detail={latest} t={t} /></>}
                      </span>
                      <span>{t('pool.metric.cacheRead')} <b>{tokenTextOf(latest.cacheReadTokens)}</b></span>
                      {showCacheWrite && <span>{t('pool.metric.cacheWrite')} <b>{tokenTextOf(latest.cacheWriteTokens)}</b></span>}
                    </div>
                    {/* The note lives in the footer's right slot — the same
                     * slot the buckets mirror — so the panel keeps one
                     * height whether a note exists or not. It is one line with
                     * an ellipsis; the full text is in the tooltip. */}
                    {notice !== undefined
                      ? <FailureHint label={notice.full} className={noteClass} side="top" tone={notice.tone}>{notice.text}</FailureHint>
                      : staleAt !== undefined
                        ? <span className={styles['poolContext']}>{t('pool.asOf', { time: formatTimeOfDay(staleAt) })}</span>
                        : null}
                  </div>
                  {latestDiagExpanded && <RequestDiagnosticsStrip detail={latest} t={t} />}
                  {(() => {
                    const latestRoi = roiOf(latest)
                    if (latestRoi === undefined) return null
                    return (
                      <div style={{ marginTop: 8 }}>
                        <CompactionRoiInline roi={latestRoi} currency={compactionCurrency} t={t} />
                      </div>
                    )
                  })()}
                  {latest.advisory !== undefined && (
                    <div style={{ marginTop: 8 }}>
                      <RequestAdvisoryInline advisory={latest.advisory} t={t} />
                    </div>
                  )}
                </div>
              )
            })()
          )}
    </section>
  )

  const poolTable = (
    <section className={sectionClass} aria-label={t('pool.title')}>
      <div className={styles['poolHead']}>
        <div className={styles['poolHeadLeft']}>
          <h3 className={styles['subtitle']}>
            {t('pool.title')}
            <span className={styles['poolContext']}> {t('pool.historyCount', { count: String(history.length) })}</span>
          </h3>
          {hasQuickFilter && (
            <div className={styles['poolQuickFilter']} role="group" aria-label={t('pool.filter.label')} data-pool-filter="true">
              <button
                type="button"
                className={effectiveFilter === 'all' ? `${styles['poolFilterBtn']} ${styles['poolFilterBtnActive']}` : styles['poolFilterBtn']}
                aria-pressed={effectiveFilter === 'all'}
                onClick={() => setHistoryFilter('all')}
              >
                {t('pool.filter.all')}
              </button>
              {failedHistoryCount > 0 && (
                <button
                  type="button"
                  className={effectiveFilter === 'failed' ? `${styles['poolFilterBtn']} ${styles['poolFilterBtnActive']}` : styles['poolFilterBtn']}
                  aria-pressed={effectiveFilter === 'failed'}
                  onClick={() => setHistoryFilter('failed')}
                >
                  {t('pool.filter.failed', { count: String(failedHistoryCount) })}
                </button>
              )}
              {lowCacheHistoryCount > 0 && (
                <button
                  type="button"
                  className={effectiveFilter === 'low-cache' ? `${styles['poolFilterBtn']} ${styles['poolFilterBtnActive']}` : styles['poolFilterBtn']}
                  aria-pressed={effectiveFilter === 'low-cache'}
                  onClick={() => setHistoryFilter('low-cache')}
                >
                  {t('pool.filter.lowCache', { count: String(lowCacheHistoryCount) })}
                </button>
              )}
            </div>
          )}
        </div>
        <span className={styles['poolContext']}>
          <span>{t('pool.newest')}</span>{' · '}<span>{t('pool.count', { count: String(items.length), limit: String(limit) })}</span>
          {beyond > 0 ? ` · ${t('pool.activeBeyond', { count: String(beyond) })}` : ''}
        </span>
      </div>
      {staleAt !== undefined && (
        <div className={styles['poolNotice']} role="status">
          {t('pool.stale', { time: formatTimeOfDay(staleAt) })}
        </div>
      )}
      {history.length === 0
        ? <div className={styles['poolEmpty']}>{items.length > 0 ? t('pool.emptyHistory') : t('pool.empty')}</div>
        : (
            <div ref={wrapRef} onScroll={handleWrapScroll} className={styles['poolTableWrap']} tabIndex={0} role="region" aria-label={t('pool.history.scroll')}>
              <table
                className={styles['poolTable']}
                aria-label={t('pool.title')}
                style={{ '--pool-min-w': `${String(colFloors.reduce((sum, width) => sum + width, 0))}px` } as CSSProperties}
              >
                <colgroup>
                  {colFloors.map((width, index) => <col key={index} style={{ width }} />)}
                </colgroup>
                <thead>
                  <tr>
                    <th className={styles['poolModelHead']}>{t('pool.col.origin')}</th>
                    <th>{t('pool.col.state')}</th>
                    <th>{t('pool.col.time')}</th>
                    <th className={styles['poolModelHead']}>{t('pool.col.model')}</th>
                    <th>{t('pool.col.hit')}</th>
                    <th>{t('pool.col.input')}</th>
                    <th>{t('pool.col.output')}</th>
                    <th>{t('pool.col.cacheRead')}</th>
                    {showCacheWrite && <th>{t('pool.col.cacheWrite')}</th>}
                    <th>{t('pool.col.ttft')}</th>
                    <th>{t('pool.col.latency')}</th>
                    <th>{t('pool.col.speed')}</th>
                    <th>{t('pool.col.cost')}</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredHistory.map((detail, index) => {
                    const time = requestTimeOf(detail)
                    const dayKey = requestDayKey(time)
                    const previousKey = index > 0
                      ? requestDayKey(requestTimeOf(filteredHistory[index - 1]!))
                      : undefined
                    const showDayDivider = crossesDay && dayKey !== todayKey && dayKey !== previousKey
                    return (
                      <Fragment key={detail.id}>
                        {showDayDivider && (
                          <DayDividerRow time={time} now={renderNow} colCount={colFloors.length} t={t} />
                        )}
                        <PoolRow
                          detail={detail}
                          focusId={focusId}
                          {...(sideSessionIds !== undefined ? { sideSessionIds } : {})}
                          view={view}
                          showCacheWrite={showCacheWrite}
                          fresh={freshIds.has(detail.id)}
                          colCount={colFloors.length}
                          roi={roiOf(detail)}
                          roiCurrency={compactionCurrency}
                          diagExpanded={expandedDiagIds.has(detail.id)}
                          onToggleDiag={() => toggleDiagId(detail.id)}
                          {...(onInspectRequest !== undefined ? { onInspectRequest } : {})}
                          t={t}
                        />
                      </Fragment>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
    </section>
  )

  return (
    <>
      {latestPanel}
      {poolTable}
    </>
  )
})
