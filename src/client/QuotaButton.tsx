/**
 * Input-bar quota button (browser half): a 28×28 round trigger registered
 * into the `conversation.input.right` slot (it renders left of the model
 * chip — the host's fixed tool-row order). The glyph is a remaining-share
 * ring (ContextMeter family) colored by the finest window's POOL level —
 * a gateway's several keys of one vendor share one budget, so the ring
 * reads that pool's mean share and its availability. Clicking opens a
 * width-tiered popup (amount-only 200px / one progress bar 232px / two
 * bars 320px) centered on the button with the current provider's quota
 * windows: progress columns (5 小时 / 每周) for coding-plan providers, an
 * amount row for balance providers.
 *
 * The provider follows the model CHIP's live selection (the shell's
 * model-selection service reports the host's next selection before any
 * request is sent); without that service the host falls back to the last
 * request's provider, else the default selection.
 *
 * The button SELF-GATES: it renders nothing while the host cannot
 * determine a provider (`no-provider`), the provider has no quota adapter
 * (`unsupported`), or the feature is off (`disabled`) — switching
 * providers makes it appear again. A supported provider whose query fails
 * KEEPS the button and shows the error with a retry inside the panel.
 *
 * The hover tooltip reads provider name + the finest window's exact
 * remaining figure (percent, or the amount when no ratio exists). It MUST
 * ride the shell Tooltip's `portal` mode: the composer seat is a
 * `position: sticky` box carrying `will-change: transform` while the
 * conversation is active, which makes it the containing block of the
 * (otherwise viewport-positioned) fixed bubble. Rendered in place, the
 * bubble lands inside `[data-conversation-scroll]`, grows that scroller's
 * scrollWidth (its `overflow-y: auto` computes `overflow-x: auto` too) and
 * a horizontal scrollbar shrinks the content box — the sticky composer
 * jumps up, the button slides out from under the pointer, the bubble
 * unmounts, everything falls back, and the hover re-arms the same cycle.
 * The portal puts the bubble under `<body>` (viewport containing block,
 * fixed, pointer-events: none, viewport-clamped), where it can no longer
 * contribute to the transcript's scroll extents.
 *
 * The interaction copies ContextMeter verbatim (click toggles, document
 * pointerdown outside closes, Escape closes); mutual exclusion with the
 * ContextMeter panel falls out of both components' outside-close
 * handlers — opening one closes the other on its next pointerdown.
 *
 * @module token-usage/client/QuotaButton
 */

import { useEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: merges the standard session kit into the input-right runtime
// props this component binds (the kit's SessionStandardProps declaration
// lives in ui-session since dsh-client-runtime was removed).
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
// Type-only: pulls the `conversation.input.right` SlotMap key.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { QuotaError, QuotaErrorReason, QuotaPayload, QuotaTier, QuotaWindow } from '../wire.ts'
import { QUOTA_PATH } from '../wire.ts'
import { localizedProviderLabel } from './format.ts'
import { useAsyncResource } from './async-resource.ts'
import {
  finestQuotaWindow, formatQuotaClock, formatQuotaMoney, formatQuotaPercent, formatResetCountdown,
  poolQuotaWindows, quotaIconFillShare, quotaPoolSeverityOf, quotaRemainingPercent, quotaSeverityOf,
  quotaTriggerFigure, quotaUsedPercent,
} from './quota-format.ts'
import type { QuotaSeverity } from './quota-format.ts'
import { useColorSchemeMirror } from './use-color-scheme.ts'
import { useComposerPortalPanel } from './use-composer-portal-panel.ts'
import styles from './QuotaButton.module.css'

/** The poll cadence fallback (seconds) while no payload has named one. */
const DEFAULT_POLL_SEC = 60

/** Panel width tiers (px), by how much the windows paint: a lone amount
 * reads at a glance, one progress bar needs breathing room, two bars (the
 * 5-hour + weekly coding plans, or a long error body) the full plate. Kept
 * in sync with the CSS max-width clamp. */
const PANEL_WIDTH_BALANCE = 200
const PANEL_WIDTH_SINGLE = 232
const PANEL_WIDTH_FULL = 320
const PANEL_VIEWPORT_MARGIN = 16
/** Tier → label key; the locale dictionaries carry both languages. */
export const TIER_LABEL_KEYS: Record<QuotaTier, 'quota.tier.fiveHour' | 'quota.tier.weekly' | 'quota.tier.monthly' | 'quota.tier.other' | 'quota.tier.balance'> = {
  five_hour: 'quota.tier.fiveHour',
  weekly: 'quota.tier.weekly',
  monthly: 'quota.tier.monthly',
  other: 'quota.tier.other',
  balance: 'quota.tier.balance',
}

/**
 * Structural view of the shell's model-selection service
 * (`ctx.modelDirectories`, owned by ui-model-selection) — the same shared
 * per-session directory the model chip renders from. Structural on
 * purpose: no value import across plugins, and no compile-time tie to a
 * package version the shell may or may not carry.
 */
export interface ModelSelectionSource {
  /** The session's shared directory (throws when the session resolves no scope). */
  directoryFor(sessionId: string): {
    /** The host-reported selection for the NEXT assembled step; null before the first load. */
    store: {
      getSnapshot(): { current: { provider: string; model?: string } | null }
      subscribe(fn: () => void): () => void
    }
  }
}

/** Stable holder the registration injects; the service attaches late (optional inject). */
export interface ModelDirectoryHandle {
  readonly service: ModelSelectionSource | undefined
}

/** Props the quota button binds for the conversation input-right slot. */
export type QuotaButtonProps =
  PropsRuntime<'conversation.input.right'>
  & PropsLocale<'token-usage'>
  & { modelDirectory?: ModelDirectoryHandle }

/**
 * Render the input-bar quota button for the active session's provider.
 * @param props - the framework session id, the locale seat, and the
 * optional model-directory holder (the chip's live selection).
 * @returns the trigger + panel, or null while hidden (see the module note).
 */
export function QuotaButton({ sessionId, t, modelDirectory }: QuotaButtonProps): ReactNode | null {
  const rootRef = useRef<HTMLSpanElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  useColorSchemeMirror(rootRef)
  const [open, setOpen] = useState(false)

  // The provider + model the chip currently selects — the host-reported NEXT
  // selection, live before any request is sent. Seeded synchronously (the
  // chip's directory has usually loaded by the time this button mounts),
  // then kept live through the store subscription; absent when the shell's
  // model-selection service is unavailable or has not loaded yet, in which
  // case the host falls back to its own resolution (last request, else
  // the default provider).
  const modelService = modelDirectory?.service
  const readChipSelection = (): { provider: string; model?: string } | undefined => {
    if (sessionId === '' || modelService === undefined) return undefined
    try {
      return modelService.directoryFor(sessionId).store.getSnapshot().current ?? undefined
    } catch {
      // An unresolvable session scope (e.g. a transient subagent address)
      // simply contributes no hint.
      return undefined
    }
  }
  const [chipSelection, setChipSelection] = useState(readChipSelection)
  useEffect(() => {
    // Re-seed on session/service change, then subscribe for chip switches.
    setChipSelection(readChipSelection())
    if (sessionId === '' || modelService === undefined) return
    let directory: ReturnType<ModelSelectionSource['directoryFor']> | undefined
    try {
      directory = modelService.directoryFor(sessionId)
    } catch {
      return
    }
    return directory.store.subscribe(() => { setChipSelection(readChipSelection()) })
    // The synchronous reader is intentionally not a dep: it closes over the
    // two deps below and would re-run the effect on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, modelService])

  const [resource, retry] = useAsyncResource<QuotaPayload | null>(
    signal => fetchQuotaPayload(sessionId, chipSelection?.provider, chipSelection?.model, signal),
    [sessionId, chipSelection?.provider, chipSelection?.model],
    { silentAfterFirst: true, retryToken: 0 },
  )
  const payload = resource.status === 'ready' ? resource.value : null
  // The width tier follows what the windows paint (amount-only / one bar /
  // two bars — see {@link panelWidthOf}); errors read the full plate.
  const panelWidth = panelWidthOf(payload)
  // The cadence follows the host's config (stamped on every payload); the
  // fallback only covers the very first polls. Stop background polling when
  // the feature (or optional `token-usage-quota` sub-component) is disabled;
  // switching session or model still probes once, allowing hot re-enable.
  const disabled = payload?.status === 'disabled'
  const pollMs = (payload?.intervalSec ?? DEFAULT_POLL_SEC) * 1000
  useEffect(() => {
    if (disabled) return
    const timer = setInterval(retry, pollMs)
    return () => { clearInterval(timer) }
  }, [disabled, pollMs, retry])

  // Visible only for a determinable, adapter-backed provider; errors keep
  // the button (the panel carries them).
  const visible = payload !== null && (payload.status === 'ok' || payload.status === 'error')
  // A provider switch (or a turn to unsupported) mid-panel closes it.
  useEffect(() => {
    if (!visible && open) setOpen(false)
  }, [visible, open])

  // Body-portaled fixed placement (escapes composerSeat's `will-change: transform`
  // and `z-index: 9` stacking context so wide panels never extend
  // `[data-conversation-scroll]` horizontally), outside-pointer/Escape
  // dismissal, and dark-mode color-scheme mirroring.
  const panelStyle = useComposerPortalPanel({
    open,
    anchorRef: rootRef,
    panelRef,
    width: panelWidth,
    onClose: () => { setOpen(false) },
    margin: PANEL_VIEWPORT_MARGIN,
  })

  if (!visible || payload === null) return null

  const windows = payload.status === 'ok' ? payload.windows : []
  // The trigger reads the POOLED level of the finest tier. A gateway
  // holding several keys of ONE vendor family serves them
  // interchangeably (it routes to whichever key still has room), so the
  // pool's mean remaining share is the level the traffic actually
  // feels — one exhausted key no longer paints the whole vendor red.
  // Cross-vendor pools stay apart (each keeps its own level), and a
  // payload without pools reads exactly as before.
  const pooled = poolQuotaWindows(windows)
  const finest = finestQuotaWindow(pooled)
  const severity = finest === undefined ? 'ok' : quotaPoolSeverityOf(finest)
  const isError = payload.status === 'error'
  const isSetupError = isError && (
    payload.error.kind === 'no-credential'
    || payload.error.kind === 'signed-out'
    || payload.error.reason === 'missing-credential'
    || payload.error.reason === 'signed-out'
  )
  const triggerClass = [styles.trigger]
  if (isError) {
    triggerClass.push(isSetupError ? styles['icon-warn'] : styles['icon-error'])
  } else if (severity === 'warn') {
    triggerClass.push(styles['icon-warn'])
  } else if (severity === 'exhausted') {
    triggerClass.push(styles['icon-exhausted'])
  } else if (finest !== undefined && quotaRemainingPercent(finest) !== undefined) {
    // A healthy ratio window (or an amount WITH a total, ratio-colored the
    // same way) reads green, completing the traffic light; an absolute
    // amount without a total stays neutral — it colors only at ≤ 0 (red).
    triggerClass.push(styles['icon-ok'])
  }
  const triggerClassName = triggerClass.join(' ').trim()

  // The hover tooltip carries the exact figure the ring approximates:
  // provider name + the finest window's remaining share (its amount when
  // no ratio exists); error payloads keep provider name + clear status cue.
  const providerLabel = localizedProviderLabel(payload.provider, payload.providerName, t)
  const figure = quotaTriggerFigure(finest)
  let triggerTip: string
  if (isError) {
    if (payload.error.kind === 'no-credential' || payload.error.reason === 'missing-credential') {
      triggerTip = t('quota.triggerErrorNoCredential', { name: providerLabel })
    } else if (payload.error.kind === 'signed-out' || payload.error.reason === 'signed-out') {
      triggerTip = t('quota.triggerErrorSignedOut', { name: providerLabel })
    } else {
      triggerTip = t('quota.triggerErrorFailed', { name: providerLabel })
    }
  } else {
    triggerTip = figure === undefined
      ? t('quota.trigger')
      : finest !== undefined && finest.peerCount > 1
        ? t('quota.triggerSummaryPooled', {
          name: providerLabel,
          figure,
          count: finest.peerCount,
        })
        : t('quota.triggerSummary', { name: providerLabel, figure })
  }

  const detail = isError ? errorDetail(payload.error) : undefined
  const panel = open
    ? (
        <div
          ref={panelRef}
          className={styles.panel}
          role="dialog"
          aria-label={t('quota.panel')}
          style={panelStyle}
        >
          <div className={styles.header}>
            <span className={styles.title}>
              {providerLabel}
              {payload.status === 'ok' && payload.planTier !== undefined
                ? <span className={styles.plan}> · {payload.planTier}</span>
                : null}
            </span>
            {!isSetupError
              ? (
                <span className={styles.updated}>
                  {t('quota.updatedAt', { time: formatQuotaClock(payload.fetchedAt) })}
                </span>
              )
              : null}
          </div>
          {payload.status === 'error'
            ? (
              <div className={styles.error}>
                <span className={styles.errorText}>{errorText(payload.error, t)}</span>
                {detail !== undefined
                  ? <span className={styles.errorDetail} title={detail}>{detail}</span>
                  : null}
                <button type="button" className={styles.retry} onClick={retry}>
                  {t('quota.retry')}
                </button>
              </div>
            )
            : <QuotaCardGroups windows={payload.windows} t={t} />}
        </div>
      )
    : null

  return (
    <span ref={rootRef} className={styles.root}>
        {/* `portal` is load-bearing, not cosmetic: the composer seat is a
          sticky, `will-change: transform` box, so an in-place fixed bubble
          would be laid out inside `[data-conversation-scroll]` and grow its
          scrollWidth into a horizontal scrollbar that shifts the composer —
          the hover/tooltip feedback loop this component must not create.
          See docs/decisions/implemented/2026-12-02-composer-overlays-body-portal.md. */}
        <Tooltip label={triggerTip} side="top" delayMs={200} disabled={open} portal>
        <button
          type="button"
          className={triggerClassName}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={t('quota.trigger')}
          // Opening refreshes (the host's TTL cache keeps it cheap);
          // closing does not — the poll cadence covers the data.
          onClick={() => { if (!open) retry(); setOpen(!open) }}
        >
          <QuotaGlyph share={quotaIconFillShare(finest)} />
        </button>
      </Tooltip>
      {panel !== null && (typeof document !== 'undefined' ? createPortal(panel, document.body) : panel)}
    </span>
  )
}

/**
 * The panel's window body: one group per quota CARD (a gateway payload
 * aggregates several upstream accounts — each window carries its card's
 * title), a card title heading each; a single-card (or card-less) payload
 * renders the flat grid as before, so the plain providers' panels do not
 * change shape.
 */
function QuotaCardGroups({ windows, t }: { windows: readonly QuotaWindow[]; t: QuotaButtonProps['t'] }): ReactNode {
  const groups: Array<{ card?: string; windows: QuotaWindow[] }> = []
  for (const window of windows) {
    const last = groups[groups.length - 1]
    if (last !== undefined && (last.card ?? '') === (window.card ?? '')) {
      last.windows.push(window)
    } else {
      groups.push({ ...(window.card !== undefined ? { card: window.card } : {}), windows: [window] })
    }
  }
  if (groups.length <= 1) {
    const flat = groups[0]?.windows ?? []
    return (
      <div
        className={styles.grid}
        style={{ '--cols': String(Math.min(flat.length, 3)) } as CSSProperties}
      >
        {flat.map((window, index) =>
          <QuotaColumn key={`${window.tier}:${String(index)}`} window={window} t={t} />)}
      </div>
    )
  }
  return (
    <>
      {groups.map((group, gi) => (
        <div key={group.card ?? String(gi)} className={styles.cardGroup}>
          <div className={styles.cardTitle}>{group.card}</div>
          <div
            className={styles.grid}
            style={{ '--cols': String(Math.min(group.windows.length, 3)) } as CSSProperties}
          >
            {group.windows.map((window, index) =>
              <QuotaColumn key={`${window.tier}:${String(index)}`} window={window} t={t} />)}
          </div>
        </div>
      ))}
    </>
  )
}

/** Ring geometry matches ContextMeter: 14px viewBox, r 5.5, 2px stroke.
 * Circumference feeds the remaining-share dasharray, starting at 12
 * o'clock. A 0 share omits the fill stroke — a round cap at 0 would still
 * paint a dot. */
const RING_R = 5.5
const RING_C = 2 * Math.PI * RING_R
/** Round caps paint half a stroke width beyond each dash end; their
 * combined reach is what the dash compensation subtracts, so the painted
 * arc (dash + caps) equals the nominal share and the caps cannot seal the
 * 12-o'clock gap. */
const RING_CAP_REACH = 2

/** The trigger glyph: a ContextMeter-family donut whose fill arc is the
 * remaining share of the finest window. Color comes from the button's
 * severity class (`currentColor`); this only draws the arc. */
function QuotaGlyph({ share }: { share: number }): ReactNode {
  const clamped = Math.min(1, Math.max(0, share))
  // Cap compensation: round caps extend the painted arc by RING_CAP_REACH,
  // which sealed any gap under ~5.8% of the ring (a 1% gap rendered
  // pixel-identical to a full one). Shortening the dash keeps the gap open
  // at the ring's rims — any nonzero usage stays visible — while the
  // centerline gap stays linear in the remaining share. A full share keeps
  // the entire circumference (compensated caps would only touch at one
  // point, leaving a rim notch that reads as ~98%); an arc no longer than
  // the cap reach skips the compensation (a dash ≤ 0 paints nothing and
  // would drop the nub).
  const nominal = clamped * RING_C
  const dashLen = clamped >= 1 ? RING_C
    : nominal <= RING_CAP_REACH ? nominal
    : nominal - RING_CAP_REACH
  return (
    <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
      <circle cx="7" cy="7" r={RING_R} fill="none" stroke="currentColor" strokeWidth="2" opacity="0.22" />
      {clamped > 0
        ? (
          <circle
            cx="7"
            cy="7"
            r={RING_R}
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap={clamped < 1 ? 'round' : 'butt'}
            strokeDasharray={`${dashLen.toFixed(3)} ${RING_C.toFixed(3)}`}
            transform="rotate(-90 7 7)"
          />
        )
        : null}
    </svg>
  )
}

/** One progress column: label / value / bar / aux. The value and the bar
 * both carry the REMAINING share (the traffic-light standard reads what is
 * left), colored by severity. */
function QuotaColumn({ window, t }: { window: QuotaWindow; t: QuotaButtonProps['t'] }): ReactNode {
  const remaining = quotaRemainingPercent(window)
  const severity: QuotaSeverity = quotaSeverityOf(window)
  // An `other` window keeps the vendor's own name ("Credits",
  // "Allowance"); the known tiers read the localized period label.
  const label = window.balanceKind === 'recharge'
    ? t('quota.tier.recharge')
    : window.balanceKind === 'bonus'
      ? t('quota.tier.bonus')
      : window.name !== undefined && window.tier === 'other'
        ? window.name
        : t(TIER_LABEL_KEYS[window.tier])

  // Balance windows lead with the amount (the figure the user manages
  // against); ratio windows with the remaining share. The `meta` suffix
  // carries the balance's total.
  let value: string
  let meta: string | undefined
  if (window.tier === 'balance' && window.remainingValue !== undefined) {
    const unit = window.unit ?? 'cny'
    value = formatQuotaMoney(window.remainingValue, unit)
    if (window.maxValue !== undefined) meta = `/ ${formatQuotaMoney(window.maxValue, unit)}`
  } else {
    value = remaining !== undefined ? formatQuotaPercent(remaining) : '—'
  }
  const aux = window.resetAt !== undefined
    ? t('quota.resetIn', { time: formatResetCountdown(window.resetAt, Date.now()) })
    : undefined

  return (
    <div className={styles.col}>
      <div className={styles.label}>{label}</div>
      <div className={styles.value}>
        {value}
        {meta !== undefined ? <span className={styles.meta}> {meta}</span> : null}
      </div>
      {remaining !== undefined && (
        <div className={styles.bar}>
          <div
            className={`${styles.fill} ${styles[severity]}`}
            style={{ width: `${String(Math.round(remaining))}%` }}
          />
        </div>
      )}
      {aux !== undefined && (
        <div className={styles.aux}>
          <span className={`${styles.dot} ${styles[severity]}`} />
          {aux}
        </div>
      )}
    </div>
  )
}

/** The panel's width tier for one payload: what the windows PAINT decides —
 * a lone amount (no computable bar, the API-key DeepSeek shape) reads at
 * the minimal plate, two amount purses (account recharge + bonus) the
 * full plate, one bar (a weekly-only plan, or a balance with a spend
 * total like OpenRouter) the middle one, two or more bars the full plate.
 * A multi-card gateway payload (several upstream accounts) always reads
 * the full plate — the card headings need the room. Errors and payloads
 * without windows read the full plate (their copy runs long). */
function panelWidthOf(payload: QuotaPayload | null): number {
  if (payload === null || payload.status !== 'ok') return PANEL_WIDTH_FULL
  if (new Set(payload.windows.map(window => window.card ?? '')).size > 1) return PANEL_WIDTH_FULL
  const bars = payload.windows.filter(window => quotaUsedPercent(window) !== undefined).length
  if (bars === 0) {
    // One amount (the API-key DeepSeek shape) stays the minimal plate.
    // Two purses (recharge + bonus) need the full plate so both labels fit.
    if (payload.windows.length === 1) return PANEL_WIDTH_BALANCE
    return PANEL_WIDTH_FULL
  }
  return bars === 1 ? PANEL_WIDTH_SINGLE : PANEL_WIDTH_FULL
}

const DETAIL_REASONS = new Set<QuotaErrorReason>([
  'provider-error',
  'unreachable',
  'unexpected-shape',
  'invalid-json',
  'internal',
])

/**
 * Concise secondary diagnostic line for errors whose underlying message adds
 * troubleshooting context; pure HTTP status strings and placeholder tokens are
 * suppressed so the primary copy stays calm.
 */
export function errorDetail(error: QuotaError): string | undefined {
  if (error.reason !== undefined) {
    if (!DETAIL_REASONS.has(error.reason)) return undefined
  } else if (error.kind === 'no-credential' || error.kind === 'signed-out') {
    return undefined
  }
  const detail = error.message.replace(/\s+/g, ' ').trim()
  if (detail === '') return undefined
  if (/^HTTP \d{3}$/i.test(detail)) return undefined
  if (detail.toLowerCase() === 'deepseek-account' || detail.toLowerCase() === 'account balance failed') {
    return undefined
  }
  return detail
}

/** Friendly locale copy for one normalized query error. */
export function errorText(error: QuotaError, t: QuotaButtonProps['t']): string {
  switch (error.reason) {
    case 'missing-credential': {
      const ref = error.credentialEnv !== undefined && error.credentialEnv !== ''
        ? error.credentialEnv
        : undefined
      return ref !== undefined
        ? t('quota.error.reason.missingCredential', { ref })
        : t('quota.error.reason.missingCredentialPlain')
    }
    case 'signed-out':
      return t('quota.error.reason.signedOut')
    case 'unauthorized':
      return t('quota.error.reason.unauthorized')
    case 'forbidden':
      return t('quota.error.reason.forbidden')
    case 'rate-limited':
      return t('quota.error.reason.rateLimited')
    case 'endpoint-not-found':
      return t('quota.error.reason.endpointNotFound')
    case 'server-error':
      return error.httpStatus !== undefined
        ? t('quota.error.reason.serverError', { status: error.httpStatus })
        : t('quota.error.reason.serverErrorPlain')
    case 'provider-error':
      return t('quota.error.reason.providerError')
    case 'timeout':
      return t('quota.error.reason.timeout')
    case 'unreachable':
      return t('quota.error.reason.unreachable')
    case 'account-service-failed':
      return t('quota.error.reason.accountServiceFailed')
    case 'invalid-json':
      return t('quota.error.reason.invalidJson')
    case 'unexpected-shape':
      return t('quota.error.reason.unexpectedShape')
    case 'internal':
      return t('quota.error.reason.internal')
    case undefined:
      break
  }
  switch (error.kind) {
    case 'auth':
      return t('quota.error.auth')
    case 'no-credential':
      return error.message.trim() !== ''
        ? t('quota.error.noCredential', { ref: error.message.trim() })
        : t('quota.error.reason.missingCredentialPlain')
    case 'signed-out':
      return t('quota.error.signedOut')
    case 'http':
      return t('quota.error.http')
    case 'network':
      return t('quota.error.network')
    case 'parse':
      return t('quota.error.parse')
  }
}

/** Defensive shape check: a misrouted response must not paint the button. */
function looksLikeQuotaPayload(value: unknown): value is QuotaPayload {
  return typeof value === 'object' && value !== null
    && typeof (value as { status?: unknown }).status === 'string'
    && typeof (value as { intervalSec?: unknown }).intervalSec === 'number'
}

/**
 * Fetch the quota payload for the active session, naming the chip-selected
 * provider and model when known. Throws on transport failure or a payload that
 * does not look like one, so the hook can keep the previous render
 * (silentAfterFirst) or stay hidden (first failure).
 */
async function fetchQuotaPayload(sessionId: string, provider: string | undefined, model: string | undefined, signal: AbortSignal): Promise<QuotaPayload | null> {
  const params = new URLSearchParams()
  if (sessionId !== '') params.set('session', sessionId)
  if (provider !== undefined && provider !== '') params.set('provider', provider)
  if (provider !== undefined && provider !== '' && model !== undefined && model !== '') params.set('model', model)
  const encoded = params.toString()
  const query = encoded === '' ? '' : `?${encoded}`
  const response = await fetch(QUOTA_PATH + query, {
    headers: { accept: 'application/json' },
    signal,
  })
  // When the optional `token-usage-quota` sub-component is switched off, the
  // route is absent (404). Treat 404 as disabled so the button stays hidden
  // without retrying.
  if (response.status === 404) return { status: 'disabled', intervalSec: 60 }
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
  const value: unknown = await response.json()
  if (!looksLikeQuotaPayload(value)) throw new Error('unexpected quota response')
  return value
}
