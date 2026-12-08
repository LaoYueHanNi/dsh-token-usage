/**
 * Custom Chat tool rows for `compact_context` and `defer_compaction` registered
 * against the host's keyed `tool.call.toolview` slot.
 *
 * Surfaces the model's explicit consent or short deferral reason right on the
 * collapsed 24px row (matching DSH native ToolRow rhythm) so users can follow
 * the plugin <-> model collaboration directly in the live conversation flow.
 *
 * @module token-usage/client/CompactionToolRows
 */

import { useMemo, useState, type ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { formatTokens } from './format.ts'
import css from './CompactionToolRows.module.css'

/** Minimal structural shape of the host's `tool.call.toolview` owner props. */
export interface CompactionToolViewProps extends PropsLocale<'token-usage'> {
  readonly callId: string
  readonly toolName: string
  readonly phase: 'preparing' | 'start' | 'result'
  readonly block: {
    readonly kind?: 'tool-result'
    readonly argsRaw?: string
    readonly call?: { readonly name?: string; readonly argsRaw?: string } | null
    readonly isError?: boolean
    readonly meta?: unknown
    readonly content?: readonly { readonly type?: string; readonly text?: string }[]
    readonly args?: { readonly value?: unknown }
  }
  readonly useDisclosure?: () => { readonly expanded: boolean; readonly toggle: () => void }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function parseArgs(block: CompactionToolViewProps['block']): Record<string, unknown> | undefined {
  const raw = block.call?.argsRaw ?? block.argsRaw
  if (typeof raw === 'string' && raw.trim() !== '') {
    try {
      return asRecord(JSON.parse(raw))
    } catch {
      // Mid-stream partial JSON; fall through to PartialArguments value if present.
    }
  }
  return asRecord(block.args?.value)
}

function parseResultJson(block: CompactionToolViewProps['block']): Record<string, unknown> | undefined {
  const meta = asRecord(block.meta)
  if (meta !== undefined) return meta
  if (!Array.isArray(block.content)) return undefined
  const text = block.content
    .filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text!)
    .join('')
    .trim()
  if (text === '') return undefined
  try {
    return asRecord(JSON.parse(text))
  } catch {
    return undefined
  }
}

function useRowDisclosure(
  external?: () => { readonly expanded: boolean; readonly toggle: () => void },
): { readonly expanded: boolean; readonly toggle: () => void } {
  const [localExpanded, setLocalExpanded] = useState(false)
  if (typeof external === 'function') return external()
  return {
    expanded: localExpanded,
    toggle: () => { setLocalExpanded(prev => !prev) },
  }
}

function Chevron({ open }: { open: boolean }): ReactNode {
  return (
    <svg
      className={open ? `${css.chevron} ${css.chevronOpen}` : css.chevron}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      aria-hidden="true"
    >
      <path d="M6 4l4 4-4 4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function CheckIcon(): ReactNode {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
      <circle cx="8" cy="8" r="6" />
      <path d="M5.5 8.2 7.2 10l3.3-3.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function DeferIcon(): ReactNode {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
      <circle cx="8" cy="8" r="6" />
      <path d="M5.5 8h5" strokeLinecap="round" />
    </svg>
  )
}

function AdvisoryIcon(): ReactNode {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
      <circle cx="8" cy="8" r="6" />
      <path d="M8 5.2v3.3" strokeLinecap="round" />
      <circle cx="8" cy="10.9" r="0.7" fill="currentColor" stroke="none" />
    </svg>
  )
}

/** Custom Chat tool row for `compact_context` (model accepted/scheduled compaction). */
export function CompactContextToolRow({ phase, block, useDisclosure, t }: CompactionToolViewProps): ReactNode {
  const { expanded, toggle } = useRowDisclosure(useDisclosure)
  const args = useMemo(() => parseArgs(block), [block])
  const result = useMemo(() => (phase === 'result' ? parseResultJson(block) : undefined), [phase, block])

  const isError = phase === 'result' && block.isError === true
  const status = typeof result?.['status'] === 'string' ? result['status'] : (phase === 'result' ? 'scheduled' : 'running')
  const mode = typeof result?.['mode'] === 'string'
    ? result['mode']
    : (typeof args?.['retain_recent'] === 'string' ? args['retain_recent'] : 'normal')
  const modeLabel = mode === 'aggressive'
    ? t('chatTool.mode.aggressive')
    : mode === 'normal'
      ? t('chatTool.mode.normal')
      : mode
  const reason = typeof args?.['reason'] === 'string' ? args['reason'].trim() : ''
  const preserveNotes = typeof args?.['preserve_notes'] === 'string' ? args['preserve_notes'].trim() : ''
  const compactable = typeof result?.['estimatedCompactableTokens'] === 'number'
    ? result['estimatedCompactableTokens']
    : undefined
  const activeBefore = typeof result?.['activeTokensBefore'] === 'number'
    ? result['activeTokensBefore']
    : undefined

  const badgeLabel = isError
    ? t('chatTool.compact.statusFailed')
    : phase !== 'result'
      ? t('chatTool.compact.statusRunning')
      : status === 'scheduled'
        ? t('chatTool.compact.statusScheduled')
        : status === 'skipped'
          ? t('chatTool.compact.statusSkipped')
          : t('chatTool.compact.statusDisabled')

  const toneClass = isError
    ? { icon: css.iconError, badge: css.badgeError }
    : status === 'scheduled' || phase !== 'result'
      ? { icon: css.iconAccepted, badge: css.badgeAccepted }
      : { icon: css.iconMuted, badge: css.badgeMuted }

  const metaParts: string[] = [modeLabel]
  if (compactable !== undefined && compactable > 0) {
    metaParts.push(t('chatTool.compact.estCompactable', { tokens: formatTokens(compactable) }))
  }

  return (
    <div className={css.root} data-token-usage-tool="compact_context">
      <button
        type="button"
        className={css.trigger}
        aria-expanded={expanded}
        onClick={toggle}
      >
        <span className={`${css.icon} ${toneClass.icon}`}><CheckIcon /></span>
        <span className={css.title}>{t('chatTool.title')}</span>
        <span className={css.sep} aria-hidden="true" />
        <span className={`${css.badge} ${toneClass.badge}`}>{badgeLabel}</span>
        {reason !== '' && (
          <>
            <span className={css.sep} aria-hidden="true" />
            <span className={css.reason} title={reason}>{t('chatTool.quote', { text: reason })}</span>
          </>
        )}
        <span className={css.meta}>· {metaParts.join(' · ')}</span>
        <Chevron open={expanded} />
      </button>
      {expanded && (
        <div className={css.body}>
          <div className={css.kvGrid}>
            <div className={css.kvRow}>
              <span className={css.kvKey}>{t('chatTool.field.tool')}</span>
              <code className={css.kvVal}>compact_context</code>
            </div>
            <div className={css.kvRow}>
              <span className={css.kvKey}>{t('chatTool.field.mode')}</span>
              <span className={css.kvVal}>{modeLabel}</span>
            </div>
            {activeBefore !== undefined && activeBefore > 0 && (
              <div className={css.kvRow}>
                <span className={css.kvKey}>{t('chatTool.field.activeBefore')}</span>
                <span className={css.kvVal}>{formatTokens(activeBefore)}</span>
              </div>
            )}
            {compactable !== undefined && compactable > 0 && (
              <div className={css.kvRow}>
                <span className={css.kvKey}>{t('chatTool.field.compactable')}</span>
                <span className={css.kvVal}>~{formatTokens(compactable)}</span>
              </div>
            )}
          </div>
          {preserveNotes !== '' && (
            <div className={css.notesWrap}>
              <div className={css.notesTitle}>{t('chatTool.field.preserveNotes')}</div>
              <pre className={css.notesBody}>{preserveNotes}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** Custom Chat tool row for `defer_compaction` (model explicitly declined compaction with short reason). */
export function DeferCompactionToolRow({ phase, block, useDisclosure, t }: CompactionToolViewProps): ReactNode {
  const { expanded, toggle } = useRowDisclosure(useDisclosure)
  const args = useMemo(() => parseArgs(block), [block])
  const result = useMemo(() => (phase === 'result' ? parseResultJson(block) : undefined), [phase, block])

  const isError = phase === 'result' && block.isError === true
  const status = typeof result?.['status'] === 'string' ? result['status'] : (phase === 'result' ? 'recorded' : 'running')
  const reason = (typeof result?.['reason'] === 'string' && result['reason'].trim() !== ''
    ? result['reason'].trim()
    : typeof args?.['reason'] === 'string' ? args['reason'].trim() : '')
  const cooldownSteps = typeof result?.['cooldownSteps'] === 'number' ? result['cooldownSteps'] : undefined
  const advisoryLevel = result?.['advisoryLevel'] === 'critical' || result?.['advisoryLevel'] === 'warn'
    ? result['advisoryLevel']
    : undefined
  const occupancyPct = typeof result?.['occupancyPct'] === 'number' && result['occupancyPct'] > 0
    ? result['occupancyPct']
    : undefined

  const badgeLabel = isError
    ? t('chatTool.defer.statusFailed')
    : status === 'disabled'
      ? t('chatTool.defer.statusDisabled')
      : t('chatTool.defer.statusDeclined')

  const toneClass = isError
    ? { icon: css.iconError, badge: css.badgeError }
    : status === 'disabled'
      ? { icon: css.iconMuted, badge: css.badgeMuted }
      : { icon: css.iconDeferred, badge: css.badgeDeferred }

  return (
    <div className={css.root} data-token-usage-tool="defer_compaction">
      <button
        type="button"
        className={css.trigger}
        aria-expanded={expanded}
        onClick={toggle}
      >
        <span className={`${css.icon} ${toneClass.icon}`}><DeferIcon /></span>
        <span className={css.title}>{t('chatTool.title')}</span>
        <span className={css.sep} aria-hidden="true" />
        <span className={`${css.badge} ${toneClass.badge}`}>{badgeLabel}</span>
        {reason !== '' && (
          <>
            <span className={css.sep} aria-hidden="true" />
            <span className={css.reason} title={reason}>{t('chatTool.quote', { text: reason })}</span>
          </>
        )}
        {cooldownSteps !== undefined && cooldownSteps > 0 && (
          <span className={css.meta}>· {t('chatTool.defer.cooldown', { steps: String(cooldownSteps) })}</span>
        )}
        <Chevron open={expanded} />
      </button>
      {expanded && (
        <div className={css.body}>
          <div className={css.kvGrid}>
            <div className={css.kvRow}>
              <span className={css.kvKey}>{t('chatTool.field.tool')}</span>
              <code className={css.kvVal}>defer_compaction</code>
            </div>
            {reason !== '' && (
              <div className={css.kvRow}>
                <span className={css.kvKey}>{t('chatTool.field.reason')}</span>
                <span className={css.kvVal} title={reason}>{reason}</span>
              </div>
            )}
            {advisoryLevel !== undefined && (
              <div className={css.kvRow}>
                <span className={css.kvKey}>{t('chatTool.field.advisory')}</span>
                <span className={css.kvVal}>
                  {t(advisoryLevel === 'critical' ? 'advisory.level.critical' : 'advisory.level.warn')}
                  {occupancyPct !== undefined ? ` · ${String(occupancyPct)}%` : ''}
                </span>
              </div>
            )}
            {cooldownSteps !== undefined && cooldownSteps > 0 && (
              <div className={css.kvRow}>
                <span className={css.kvKey}>{t('chatTool.field.policy')}</span>
                <span className={css.kvVal}>{t('chatTool.defer.cooldownDetail', { steps: String(cooldownSteps) })}</span>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

/** Chat node payload projected from `token-usage-context-advisory` user/message events. */
export interface ContextAdvisoryChatNodeData {
  readonly seq: number
  readonly time: number
  readonly content: readonly { readonly type?: string; readonly text?: string }[]
  readonly source: unknown
}

/** Props handed to the keyed `conversation.chat.node` renderer for `token-usage-context-advisory`. */
export interface ContextAdvisoryNodeViewProps extends PropsLocale<'token-usage'> {
  readonly node: {
    readonly data: ContextAdvisoryChatNodeData
  }
}

interface ParsedAdvisoryView {
  readonly kind: 'advisory' | 'failure'
  readonly level: 'warn' | 'critical'
  readonly triggerReason?: string
  readonly pressurePct?: number
  readonly activeTokens?: number
  readonly windowTokens?: number
  readonly compactableText?: string
  readonly staleCount?: number
  readonly staleTokens?: number
  readonly staleRatioPct?: number
  readonly hostPrunedCount?: number
  readonly hostPrunedTokens?: number
  readonly failureReason?: string
  readonly rawText: string
}

function readFiniteNum(record: Record<string, unknown>, key: string): number | undefined {
  const val = record[key]
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined
}

function extractContentText(content: readonly { readonly type?: string; readonly text?: string }[]): string {
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text!)
    .join('')
    .trim()
}

/**
 * Parse either the structured `source.advisory` metadata (new sessions) or the
 * legacy English `source.summary` string (previously persisted sessions) so
 * every advisory row localizes cleanly to the active UI language.
 */
function parseAdvisoryView(
  source: unknown,
  content: readonly { readonly type?: string; readonly text?: string }[],
): ParsedAdvisoryView {
  const rawText = extractContentText(content)
  const src = asRecord(source)
  const meta = asRecord(src?.['advisory'])

  if (meta?.['kind'] === 'failure') {
    return {
      kind: 'failure',
      level: 'warn',
      ...(typeof meta['reason'] === 'string' && meta['reason'].trim() !== ''
        ? { failureReason: meta['reason'].trim() }
        : {}),
      rawText,
    }
  }

  if (meta?.['kind'] === 'advisory') {
    const level: 'warn' | 'critical' = meta['level'] === 'critical' ? 'critical' : 'warn'
    const compactableTokens = readFiniteNum(meta, 'compactableTokens')
    const pressurePct = readFiniteNum(meta, 'pressurePct')
    const activeTokens = readFiniteNum(meta, 'activeTokens')
    const windowTokens = readFiniteNum(meta, 'windowTokens')
    const staleCount = readFiniteNum(meta, 'staleCount')
    const staleTokens = readFiniteNum(meta, 'staleTokens')
    const staleRatioPct = readFiniteNum(meta, 'staleRatioPct')
    const hostPrunedCount = readFiniteNum(meta, 'hostPrunedCount')
    const hostPrunedTokens = readFiniteNum(meta, 'hostPrunedTokens')
    return {
      kind: 'advisory',
      level,
      ...(typeof meta['triggerReason'] === 'string' ? { triggerReason: meta['triggerReason'] } : {}),
      ...(pressurePct !== undefined ? { pressurePct } : {}),
      ...(activeTokens !== undefined ? { activeTokens } : {}),
      ...(windowTokens !== undefined ? { windowTokens } : {}),
      ...(compactableTokens !== undefined && compactableTokens > 0
        ? { compactableText: formatTokens(compactableTokens) }
        : {}),
      ...(staleCount !== undefined ? { staleCount } : {}),
      ...(staleTokens !== undefined ? { staleTokens } : {}),
      ...(staleRatioPct !== undefined ? { staleRatioPct } : {}),
      ...(hostPrunedCount !== undefined ? { hostPrunedCount } : {}),
      ...(hostPrunedTokens !== undefined ? { hostPrunedTokens } : {}),
      rawText,
    }
  }

  // Legacy fallback: parse previously persisted English `source.summary`.
  const summary = typeof src?.['summary'] === 'string' ? src['summary'] : ''
  if (/skipped\/failed/i.test(summary) || /did not run/i.test(rawText)) {
    const reasonMatch = /did not run \(([^)]+)\)/i.exec(rawText)
    return {
      kind: 'failure',
      level: 'warn',
      ...(reasonMatch?.[1] !== undefined ? { failureReason: reasonMatch[1].trim() } : {}),
      rawText,
    }
  }

  const level: 'warn' | 'critical' = /\[CRITICAL\]/i.test(summary) ? 'critical' : 'warn'
  const pruneMatch = /Host pruned (\d+) tool result/i.exec(summary)
  const pressureMatch = /Window pressure (\d+)%/i.exec(summary)
  const occupancyMatch = /(\d+)% occupancy/i.exec(summary)
  const staleMatch = /Stale tools (\d+)%/i.exec(summary)
  const compactableMatch = /~([0-9.]+[KM]?)\s+compactable/i.exec(summary)
  const pressurePct = pressureMatch?.[1] !== undefined
    ? Number(pressureMatch[1])
    : occupancyMatch?.[1] !== undefined
      ? Number(occupancyMatch[1])
      : undefined
  const staleRatioPct = staleMatch?.[1] !== undefined ? Number(staleMatch[1]) : undefined
  const hostPrunedCount = pruneMatch?.[1] !== undefined ? Number(pruneMatch[1]) : undefined
  const triggerReason = hostPrunedCount !== undefined
    ? 'host-prune-only'
    : staleRatioPct !== undefined
      ? 'axis-rot'
      : pressureMatch !== null || summary.includes('multiplier-pressure-x-locality')
        ? (summary.includes('multiplier-pressure-x-locality') ? 'multiplier-pressure-x-locality' : 'axis-pressure')
        : undefined

  return {
    kind: 'advisory',
    level,
    ...(triggerReason !== undefined ? { triggerReason } : {}),
    ...(pressurePct !== undefined && Number.isFinite(pressurePct) ? { pressurePct } : {}),
    ...(compactableMatch?.[1] !== undefined ? { compactableText: compactableMatch[1] } : {}),
    ...(staleRatioPct !== undefined && Number.isFinite(staleRatioPct) ? { staleRatioPct } : {}),
    ...(hostPrunedCount !== undefined && Number.isFinite(hostPrunedCount) ? { hostPrunedCount } : {}),
    rawText,
  }
}

/**
 * Custom localized Chat row for `token-usage-context-advisory` injections.
 * Replaces the generic `ContextInjectionRow` (which prints raw `source.kind`
 * and English summary text) with a native-rhythm 24px disclosure row whose
 * labels and metrics follow the active UI locale.
 */
export function ContextAdvisoryNodeView({ node, t }: ContextAdvisoryNodeViewProps): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const [rawOpen, setRawOpen] = useState(false)
  const data = node.data
  const parsed = useMemo(
    () => parseAdvisoryView(data.source, data.content),
    [data.source, data.content],
  )

  const isFailure = parsed.kind === 'failure'
  const isHostPrune = !isFailure && parsed.triggerReason === 'host-prune-only'
  const titleText = isFailure ? t('chatAdvisory.titleFailure') : t('chatAdvisory.title')
  const badgeText = isFailure
    ? t('chatAdvisory.badge.failure')
    : isHostPrune
      ? t('chatAdvisory.badge.hostPrune')
      : parsed.level === 'critical'
        ? t('chatAdvisory.badge.critical')
        : t('chatAdvisory.badge.warn')

  const toneClass = isFailure
    ? { icon: css.iconMuted, badge: css.badgeMuted }
    : parsed.level === 'critical'
      ? { icon: css.iconError, badge: css.badgeError }
      : { icon: css.iconWarn, badge: css.badgeWarn }

  let primarySummary: string
  if (isFailure) {
    primarySummary = t('chatAdvisory.failureSummary')
  } else if (isHostPrune && parsed.hostPrunedCount !== undefined) {
    primarySummary = t('chatAdvisory.trigger.hostPrune', { count: String(parsed.hostPrunedCount) })
  } else if (parsed.triggerReason === 'axis-rot' || parsed.triggerReason === 'intra-turn-step-rot') {
    primarySummary = parsed.staleRatioPct !== undefined
      ? t('chatAdvisory.trigger.rot', { pct: String(parsed.staleRatioPct) })
      : t('chatAdvisory.trigger.rotNoPct')
  } else if (parsed.triggerReason === 'multiplier-pressure-x-locality' && parsed.pressurePct !== undefined) {
    primarySummary = t('chatAdvisory.trigger.multiplier', { pct: String(parsed.pressurePct) })
  } else if (parsed.pressurePct !== undefined) {
    primarySummary = t('chatAdvisory.trigger.pressure', { pct: String(parsed.pressurePct) })
  } else {
    primarySummary = t('chatAdvisory.trigger.generic')
  }

  const metaParts: string[] = []
  if (!isFailure) {
    if (
      parsed.pressurePct !== undefined
      && (isHostPrune || parsed.triggerReason === 'axis-rot' || parsed.triggerReason === 'intra-turn-step-rot')
    ) {
      metaParts.push(t('chatAdvisory.meta.occupancy', { pct: String(parsed.pressurePct) }))
    }
    if (parsed.compactableText !== undefined && parsed.compactableText !== '') {
      metaParts.push(t('chatAdvisory.meta.compactable', { tokens: parsed.compactableText }))
    }
  }

  return (
    <div className={css.root} data-token-usage-advisory={isFailure ? 'failure' : parsed.level}>
      <button
        type="button"
        className={css.trigger}
        aria-expanded={expanded}
        onClick={() => { setExpanded(prev => !prev) }}
      >
        <span className={`${css.icon} ${toneClass.icon}`}><AdvisoryIcon /></span>
        <span className={css.title}>{titleText}</span>
        <span className={css.sep} aria-hidden="true" />
        <span className={`${css.badge} ${toneClass.badge}`}>{badgeText}</span>
        <span className={css.sep} aria-hidden="true" />
        <span className={css.reason} title={primarySummary}>{primarySummary}</span>
        {metaParts.length > 0 && (
          <span className={css.meta}>· {metaParts.join(' · ')}</span>
        )}
        <Chevron open={expanded} />
      </button>
      {expanded && (
        <div className={css.body}>
          <div className={css.kvGrid}>
            <div className={css.kvRow}>
              <span className={css.kvKey}>{t('chatAdvisory.field.trigger')}</span>
              <span className={css.kvVal}>{primarySummary}</span>
            </div>
            {isFailure && parsed.failureReason !== undefined && (
              <div className={css.kvRow}>
                <span className={css.kvKey}>{t('chatAdvisory.field.failureReason')}</span>
                <span className={css.kvVal} title={parsed.failureReason}>{parsed.failureReason}</span>
              </div>
            )}
            {!isFailure && parsed.activeTokens !== undefined && parsed.windowTokens !== undefined && parsed.windowTokens > 0 && (
              <div className={css.kvRow}>
                <span className={css.kvKey}>{t('chatAdvisory.field.occupancy')}</span>
                <span className={css.kvVal}>
                  {`${formatTokens(parsed.activeTokens)} / ${formatTokens(parsed.windowTokens)}`}
                </span>
              </div>
            )}
            {!isFailure && parsed.pressurePct !== undefined && (
              <div className={css.kvRow}>
                <span className={css.kvKey}>{t('chatAdvisory.field.pressure')}</span>
                <span className={css.kvVal}>{`${String(parsed.pressurePct)}%`}</span>
              </div>
            )}
            {!isFailure && parsed.compactableText !== undefined && (
              <div className={css.kvRow}>
                <span className={css.kvKey}>{t('chatAdvisory.field.compactable')}</span>
                <span className={css.kvVal}>~{parsed.compactableText}</span>
              </div>
            )}
            {!isFailure && parsed.staleCount !== undefined && parsed.staleCount > 0 && parsed.staleTokens !== undefined && (
              <div className={css.kvRow}>
                <span className={css.kvKey}>{t('chatAdvisory.field.stale')}</span>
                <span className={css.kvVal}>
                  {t('chatAdvisory.field.staleValue', {
                    count: String(parsed.staleCount),
                    tokens: formatTokens(parsed.staleTokens),
                    pct: String(parsed.staleRatioPct ?? 0),
                  })}
                </span>
              </div>
            )}
            {!isFailure && parsed.hostPrunedCount !== undefined && parsed.hostPrunedCount > 0 && (
              <div className={css.kvRow}>
                <span className={css.kvKey}>{t('chatAdvisory.field.pruned')}</span>
                <span className={css.kvVal}>
                  {parsed.hostPrunedTokens !== undefined && parsed.hostPrunedTokens > 0
                    ? t('chatAdvisory.field.prunedValue', {
                        count: String(parsed.hostPrunedCount),
                        tokens: formatTokens(parsed.hostPrunedTokens),
                      })
                    : String(parsed.hostPrunedCount)}
                </span>
              </div>
            )}
          </div>
          {parsed.rawText !== '' && (
            <div className={css.notesWrap}>
              <button
                type="button"
                className={css.rawToggle}
                aria-expanded={rawOpen}
                onClick={() => { setRawOpen(prev => !prev) }}
              >
                <span>{t('chatAdvisory.rawPromptToggle')}</span>
                <span aria-hidden="true">{rawOpen ? '▴' : '▾'}</span>
              </button>
              {rawOpen && (
                <pre className={css.rawPromptBody}>{parsed.rawText}</pre>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
