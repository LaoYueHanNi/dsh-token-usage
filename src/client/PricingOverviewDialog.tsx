/**
 * The pricing-overview dialog of the settings page: the full cloud-mirror
 * model list served by the filter-free `/token-usage/pricing` route — one
 * flat row per model, sorted by the feed's upstream `family` field (zero
 * client-side mapping) then by modelId, each row's four base rates in the
 * page's display currency. Families drive order and search only — there is
 * no grouping UI, every row is directly visible. Rows the page's filters
 * have used carry a “已用” tag; clicking a row opens that model's full
 * price table as a second native dialog stacked above.
 *
 * Above the table, four token-bucket inputs drive a simulated-cost column:
 * what the buckets would bill at each model's base rates. Each bucket is
 * an amount under a picked K/M/B unit — switching converts the amount, the
 * token count stands still. Preset case buttons (「案例1」, hover-titled
 * with the workload picture) refill the buckets compact in one click; the
 * first case is prefilled on open, and the pressed highlight tracks exact
 * token matches, so a manual edit un-presses. The column sorts by a
 * three-state header cycle (family order → cost desc → cost asc → family);
 * the header's glyph never disappears: a dim ⇅ in the default family
 * order, then ▾ desc and ▴ asc.
 *
 * Aliases never render — they stay a search dimension only (a hit on an
 * alias surfaces the model, whose id then reads as the result).
 *
 * @module token-usage/client/PricingOverviewDialog
 */

import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { LocaleKeysOf, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { ContextTier, DailySlot, ModelPricing, ModelRates, PricingOverviewModel, PricingOverviewPayload } from '../wire.ts'
import { hasDailySlots, matchingDailySlot, PRICING_PATH, SLOT_TZ_OFFSET_HOURS } from '../wire.ts'
import { useAsyncResource } from './async-resource.ts'
import { usePricingAssociationRefresh } from './pricing-associations.ts'
import { CustomPricingManagerButton, PricingAssociationDialog, PricingAssociationManagerButton } from './PricingAssociations.tsx'
import { CustomPricingDialog } from './CustomPricing.tsx'
import { PricingStatus, costsAvailable } from './PricingStatus.tsx'
import type { CurrencyView } from './format.ts'
import { formatCost, formatRate, formatRateWithSymbol, formatTokens } from './format.ts'
import { billedRates, hasHolidayCalendarSlots, PricingDialog, slotCondition } from './PricingDialog.tsx'
import shared from './PricingDialog.module.css'
import styles from './PricingOverviewDialog.module.css'
import surface from './surface.module.css'
import { BUCKET_DOTS } from './StatCard.tsx'

import { matchesPricingSearch, sortPricingModels } from './pricing-search.ts'
export { matchesPricingSearch, sortPricingModels } from './pricing-search.ts'

/** One simulated-cost bucket vector: raw token counts. */
interface SimScenario {
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  cacheWriteTokens: number
}

/** Open-time snapshot of the dashboard's filtered token totals for one-click
 * pricing comparison. */
export interface ActualUsageSnapshot extends SimScenario {
  /** Billed cost (¥) of the filtered window when pricing is ready; shown only
   * inside the hover title. */
  actualCost?: number | undefined
  /** Short human summary of the active date/filter range for the hover title. */
  rangeLabel?: string | undefined
}

/** One preset usage case of the simulated-cost column: raw token buckets
 * plus its short scenario description key. A case button's hover title
 * derives from the data (input-side total, cache-hit share, output). */
interface PresetScenario extends SimScenario {
  descKey: LocaleKeysOf<'token-usage'>
}

/** The preset cases the buttons fill the inputs with (maintainer-curated
 * classic workloads). The first prefills the inputs on open. */
const SIM_SCENARIOS: readonly PresetScenario[] = [
  // 「输入 100M（缓存 98%）输出 457K」: an input side of 100M tokens, 98%
  // of it served from cache, 457K generated.
  { inputTokens: 2_000_000, cacheReadTokens: 98_000_000, outputTokens: 457_000, cacheWriteTokens: 0, descKey: 'pricing.simCaseUltraCache' },
  // 「输入 100M（缓存 95%）输出 600K」: the same 100M input side at a 95%
  // cache hit, 600K generated.
  { inputTokens: 5_000_000, cacheReadTokens: 95_000_000, outputTokens: 600_000, cacheWriteTokens: 0, descKey: 'pricing.simCaseHighCache' },
  // 「输入 100M（缓存 0%）输出 100M」: translation at corpus scale — fresh
  // text both ways, no cache in play, the output roughly as long as the
  // input.
  { inputTokens: 100_000_000, cacheReadTokens: 0, outputTokens: 100_000_000, cacheWriteTokens: 0, descKey: 'pricing.simCaseTranslation' },
]

/** The four bucket fields of a case, in table order. */
type BucketKey = 'inputTokens' | 'cacheReadTokens' | 'outputTokens' | 'cacheWriteTokens'

/** The units a bucket's amount can carry. */
const BUCKET_UNITS = ['K', 'M', 'B'] as const
type BucketUnit = typeof BUCKET_UNITS[number]

const UNIT_MULT: Record<BucketUnit, number> = { K: 1e3, M: 1e6, B: 1e9 }

/** One bucket as typed: the amount string (free-form while editing) under
 * the picked unit — the whole-token count derives from the pair. */
interface Bucket {
  amount: string
  unit: BucketUnit
}

/** The whole-token count a bucket stands for: amount × unit, float fuzz
 * rounded off; empty, negative, or non-numeric amounts read as zero. */
function tokensOf(bucket: Bucket): number {
  const parsed = Number(bucket.amount)
  if (!Number.isFinite(parsed) || parsed <= 0) return 0
  return Math.round(parsed * UNIT_MULT[bucket.unit])
}

/** The amount string for the same tokens under a new unit — converting so
 * the token count stands still (98M reads 98000K). Trims float fuzz to
 * six decimals so 0.457M ↔ 457K round-trips cleanly. */
function convertBucketAmount(bucket: Bucket, unit: BucketUnit): string {
  const parsed = Number(bucket.amount)
  if (!Number.isFinite(parsed)) return ''
  const converted = parsed * UNIT_MULT[bucket.unit] / UNIT_MULT[unit]
  return String(Math.round(converted * 1e6) / 1e6)
}

/** The compact refill shape of one token count: a short amount under the
 * fitting unit (98M, 457K), K as the floor for the sub-1K tail. */
function compactBucket(tokens: number): Bucket {
  if (tokens >= UNIT_MULT.B) return { amount: String(tokens / UNIT_MULT.B), unit: 'B' }
  if (tokens >= UNIT_MULT.M) return { amount: String(tokens / UNIT_MULT.M), unit: 'M' }
  return { amount: String(tokens / UNIT_MULT.K), unit: 'K' }
}

/** The refill shape of a whole case: every bucket compact. */
function bucketsOfCase(scenario: SimScenario): Record<BucketKey, Bucket> {
  return {
    inputTokens: compactBucket(scenario.inputTokens),
    cacheReadTokens: compactBucket(scenario.cacheReadTokens),
    outputTokens: compactBucket(scenario.outputTokens),
    cacheWriteTokens: compactBucket(scenario.cacheWriteTokens),
  }
}

/**
 * The simulated cost (¥) of one scenario under a model's base rates —
 * the same arithmetic as the host half's `costOf` (a missing cache rate
 * bills at the input rate), re-implemented here because pricing.ts lives
 * on the node side of the bundle boundary.
 */
function simCostOf(scenario: SimScenario, rates: ModelPricing): number {
  const M = 1_000_000
  const cacheRead = rates.cacheReadPerMillion ?? rates.inputPerMillion
  const cacheWrite = rates.cacheWritePerMillion ?? rates.inputPerMillion
  return (scenario.inputTokens * rates.inputPerMillion
    + scenario.outputTokens * rates.outputPerMillion
    + scenario.cacheReadTokens * cacheRead
    + scenario.cacheWriteTokens * cacheWrite) / M
}

/**
 * The effective world of one model at `nowMs`: the time rule whose date
 * window contains the current date (rules are mutually exclusive — at most
 * one matches; bounds are Unix seconds, `startTime` 0 reads as "since
 * forever"), else the model root. The world's default rates are the main
 * row (the root's prices are NOT shown while a rule owns the present);
 * its slots and tiers are the expandable special rows — never the root's.
 */
export interface EffectiveNode {
  /** The world's base / off-peak rates. */
  baseRates: ModelPricing
  /** The rates active at `nowMs`: the matched peak slot's rates during a peak
   * window, otherwise {@link baseRates}. Drives the main row and cost sort. */
  activeRates: ModelPricing
  /** Index into {@link slots} currently active at `nowMs`; -1 when off-peak
   * or when the world defines no daily slots. */
  activeSlotIndex: number
  /** Slot rows of this world: shown whenever defined, regardless of the
   * current minute (peaks recur daily — hiding them at off-peak hours
   * would hide the information). */
  slots: DailySlot[]
  /** The one tier this world's input side clears (largest threshold at or
   * below the context), if any. */
  tier: ContextTier | undefined
}

/** The largest tier whose threshold the context clears. */
function hitTier(tiers: ContextTier[], ctxTokens: number): ContextTier | undefined {
  let hit: ContextTier | undefined
  for (const tier of tiers) {
    if (ctxTokens >= tier.threshold && (hit === undefined || tier.threshold > hit.threshold)) hit = tier
  }
  return hit
}

export function hitNodeOf(
  rules: ModelRates,
  ctxTokens: number,
  nowMs: number,
  tzOffsetHours: number = SLOT_TZ_OFFSET_HOURS,
): EffectiveNode {
  const nowSec = Math.floor(nowMs / 1000)
  const rule = rules.timeRules.find(candidate => candidate.startTime <= nowSec && nowSec <= candidate.endTime)
  const baseRates = rule !== undefined ? rule.rates : rules.base
  const slots = rule !== undefined ? (rule.dailySlots ?? []) : rules.dailySlots
  const tier = hitTier(rule !== undefined ? (rule.contextTiers ?? []) : rules.contextTiers, ctxTokens)
  const activeSlotIndex = matchingDailySlot(slots, nowSec, tzOffsetHours)
  const activeRates = activeSlotIndex >= 0 ? slots[activeSlotIndex]!.rates : baseRates
  return { baseRates, activeRates, activeSlotIndex, slots, tier }
}

/** The workload picture of one case — the input line (input-side total
 * with its cache-hit share) and the output line — joined into the case
 * button's hover title. */
function scenarioLabel(scenario: SimScenario, t: TranslateNS<'token-usage'>): { inputLine: string; outputLine: string } {
  const total = scenario.inputTokens + scenario.cacheReadTokens
  const pct = total > 0 ? Math.round((scenario.cacheReadTokens / total) * 100) : 0
  return {
    inputLine: `${t('pricing.simInput', { tokens: formatTokens(total) })}${t('pricing.simCache', { pct: String(pct) })}`,
    outputLine: t('pricing.simOutput', { tokens: formatTokens(scenario.outputTokens) }),
  }
}

/** One bucket's K/M/B unit segment. Switching converts the amount so the
 * token count stands still. */
function UnitPicker({ t, bucket, unit, onPick }: {
  t: TranslateNS<'token-usage'>
  bucket: string
  unit: BucketUnit
  onPick: (unit: BucketUnit) => void
}): ReactNode {
  return (
    <div className={styles['unitGroup']}>
      {BUCKET_UNITS.map(candidate => (
        <button
          key={candidate}
          type="button"
          className={styles['unit']}
          aria-pressed={candidate === unit}
          aria-label={t('pricing.simUnitOf', { bucket, unit: candidate })}
          onClick={() => { if (candidate !== unit) onPick(candidate) }}
        >
          {candidate}
        </button>
      ))}
    </div>
  )
}

/**
 * Fetch the pricing overview from the local route — deliberately without
 * any query parameters: the overview is not a filtered view, so changing
 * the page's filters never changes what this dialog shows. An empty model
 * list (a first startup whose sync has not landed a mirror yet) reads as
 * the same failure the fetch error does: nothing to show, retry offered.
 */
function fetchPricingOverview(signal: AbortSignal): Promise<PricingOverviewPayload> {
  return fetch(PRICING_PATH, { signal })
    .then(response => {
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
      return response.json() as Promise<PricingOverviewPayload>
    })
    .then(value => {
      if (typeof value !== 'object' || value === null || !Array.isArray(value.models)) {
        throw new Error('unexpected pricing response')
      }
      if (value.costState === 'pricing-unavailable') return value
      if (value.models.length === 0) throw new Error('pricing mirror is empty')
      return value
    })
}

/**
 * The pricing-overview dialog. `usedModels` is the open-time snapshot of
 * the page's filtered model selection (the modal's backdrop covers the
 * filter row, so it cannot change while the dialog is open); `view` is the
 * page's display currency. Mounts only while open; every close path
 * funnels through the dialog's `close` event, which unmounts it.
 */
export function PricingOverviewDialog({ usedModels, view, actualUsage, onClose, t, nowMs: fixedNowMs }: {
  usedModels: ReadonlySet<string>
  view: CurrencyView
  actualUsage?: ActualUsageSnapshot | undefined
  onClose: () => void
  t: TranslateNS<'token-usage'>
  /** Optional fixed wall clock (epoch ms) for deterministic tests. */
  nowMs?: number | undefined
}): ReactNode {
  const dialogRef = useRef<HTMLDialogElement>(null)
  // Whether the press that precedes a dialog-targeting click started on
  // the backdrop itself. A text-selection drag that starts inside the
  // content and releases outside lands its click on the dialog element
  // (the click fires on the press/release targets' common ancestor, and
  // outside a top-layer dialog every point resolves to the dialog) — the
  // same target a real backdrop click produces. Only a press that began
  // on the backdrop may close.
  const backdropPress = useRef(false)
  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog !== null && !dialog.open) dialog.showModal()
  }, [])
  // One fetch per dialog session: no filter deps, and the hook's own
  // retry() is the failure state's retry button (a fresh local fetch).
  const [state, retry] = useAsyncResource<PricingOverviewPayload>(fetchPricingOverview, [], { retryToken: 0 })
  usePricingAssociationRefresh(retry)
  const [search, setSearch] = useState('')
  // The token buckets driving the simulated-cost column, as typed: an
  // amount under a picked K/M/B unit each. The first preset case prefills
  // them on open; case buttons refill them compact, any edit just retypes.
  const [buckets, setBuckets] = useState<Record<BucketKey, Bucket>>(() => bucketsOfCase(SIM_SCENARIOS[0]!))
  // The simulated-cost column's sort: default family order, then a
  // three-state cycle (desc → asc → back to family) on header clicks.
  const [sortMode, setSortMode] = useState<'family' | 'cost-desc' | 'cost-asc'>('family')
  // The drilled-in model (plus optional clicked provider tab) whose full price
  // table is open above the overview.
  const [detail, setDetail] = useState<{ model: PricingOverviewModel; providerId?: string } | null>(null)
  const [associationsOpen, setAssociationsOpen] = useState(false)
  const [customPricingOpen, setCustomPricingOpen] = useState(false)
  // The wall clock the effective-world hits are judged at: taken once on
  // mount so a dialog left open never reshuffles itself at a rule boundary.
  const [mountNowMs] = useState(() => fixedNowMs ?? Date.now())
  const nowMs = fixedNowMs ?? mountNowMs
  // The one model whose special-rate rows are expanded under its main row.
  const [expandedId, setExpandedId] = useState<string | null>(null)

  const pricingProviders = state.status === 'ready' ? state.value.providers : undefined
  const sorted = useMemo(
    () => sortPricingModels(state.status === 'ready' ? state.value.models : []),
    [state],
  )
  // The whole-token counts the buckets stand for — what the cost column
  // bills and the case match compares.
  const scenario = useMemo<SimScenario>(() => ({
    inputTokens: tokensOf(buckets.inputTokens),
    cacheReadTokens: tokensOf(buckets.cacheReadTokens),
    outputTokens: tokensOf(buckets.outputTokens),
    cacheWriteTokens: tokensOf(buckets.cacheWriteTokens),
  }), [buckets])
  // The context a tier is hit against: the whole input side (fresh + cache
  // reads) reads as the request's context length.
  const ctxTokens = scenario.inputTokens + scenario.cacheReadTokens
  // A case button reads pressed while the inputs exactly match it — the
  // highlight follows the data, not the last click.
  const pressedCase = SIM_SCENARIOS.find(candidate => candidate.inputTokens === scenario.inputTokens
    && candidate.cacheReadTokens === scenario.cacheReadTokens
    && candidate.outputTokens === scenario.outputTokens
    && candidate.cacheWriteTokens === scenario.cacheWriteTokens)
  const hasActualUsage = actualUsage !== undefined
    && (actualUsage.inputTokens + actualUsage.cacheReadTokens + actualUsage.outputTokens + actualUsage.cacheWriteTokens > 0)
  const isActualPressed = hasActualUsage
    && actualUsage.inputTokens === scenario.inputTokens
    && actualUsage.cacheReadTokens === scenario.cacheReadTokens
    && actualUsage.outputTokens === scenario.outputTokens
    && actualUsage.cacheWriteTokens === scenario.cacheWriteTokens
  const actualTitle = useMemo(() => {
    if (!hasActualUsage || actualUsage === undefined) return ''
    const label = scenarioLabel(actualUsage, t)
    const parts: string[] = []
    if (actualUsage.rangeLabel !== undefined && actualUsage.rangeLabel !== '') parts.push(actualUsage.rangeLabel)
    parts.push(`${label.inputLine} ${label.outputLine}`)
    if (actualUsage.cacheWriteTokens > 0) {
      parts.push(t('pricing.simActualCacheWrite', { tokens: formatTokens(actualUsage.cacheWriteTokens) }))
    }
    if (actualUsage.actualCost !== undefined && actualUsage.actualCost > 0) {
      parts.push(t('pricing.simActualCost', { cost: formatCost(actualUsage.actualCost, view) }))
    }
    return parts.join(' · ')
  }, [hasActualUsage, actualUsage, t, view])
  // Search filters rows and keeps the family sort order; the cost sort
  // (a stable sort) reorders afterwards, so equal-cost rows keep the
  // family order and the search never fights the sort. Cost = the main
  // row's (the effective world's default rates).
  const query = search.trim()
  const rows = useMemo(() => {
    const withCost = sorted.map(model => {
      const providerEntries = model.providers ?? []
      if (model.providerOnly === true && providerEntries.length > 0) {
        const providerNodes = providerEntries.map(entry => {
          const entryNode = hitNodeOf(entry.rules, ctxTokens, nowMs)
          return {
            providerId: entry.providerId,
            label: pricingProviders?.[entry.providerId]?.label ?? entry.providerId,
            node: entryNode,
            cost: simCostOf(scenario, entryNode.activeRates),
          }
        })
        const minCost = Math.min(...providerNodes.map(item => item.cost))
        const maxCost = Math.max(...providerNodes.map(item => item.cost))
        const rateOf = (rates: ModelPricing, field: 'inputPerMillion' | 'outputPerMillion' | 'cacheReadPerMillion' | 'cacheWritePerMillion'): number => {
          if (field === 'cacheReadPerMillion') return rates.cacheReadPerMillion ?? rates.inputPerMillion
          if (field === 'cacheWritePerMillion') return rates.cacheWritePerMillion ?? rates.inputPerMillion
          return rates[field]
        }
        const rangeOf = (field: 'inputPerMillion' | 'outputPerMillion' | 'cacheReadPerMillion' | 'cacheWritePerMillion'): [number, number] => {
          const values = providerNodes.map(item => rateOf(item.node.activeRates, field))
          return [Math.min(...values), Math.max(...values)]
        }
        const activePeak = providerNodes.find(item => item.node.activeSlotIndex >= 0)
        const anySlot = providerNodes.some(item => item.node.slots.length > 0)
        return {
          model,
          node: providerNodes[0]!.node,
          cost: minCost,
          maxCost,
          providerCount: providerEntries.length,
          providerRanges: {
            input: rangeOf('inputPerMillion'),
            output: rangeOf('outputPerMillion'),
            cacheRead: rangeOf('cacheReadPerMillion'),
            cacheWrite: rangeOf('cacheWritePerMillion'),
          },
          activeSlotOverride: activePeak !== undefined ? activePeak.node.slots[activePeak.node.activeSlotIndex] : undefined,
          hasAnySlotOverride: anySlot,
          specials: providerNodes.map(item => ({
            kind: 'provider' as const,
            providerId: item.providerId as string | undefined,
            providerLabel: item.label,
            providerPeak: item.node.activeSlotIndex >= 0,
            tier: undefined as ContextTier | undefined,
            slot: undefined as DailySlot | undefined,
            rates: item.node.activeRates,
            cost: item.cost,
          })),
        }
      }
      const node = hitNodeOf(model.rules, ctxTokens, nowMs)
      const isPeakNow = node.activeSlotIndex >= 0
      return {
        model,
        node,
        cost: simCostOf(scenario, node.activeRates),
        maxCost: undefined as number | undefined,
        providerCount: providerEntries.length,
        providerRanges: undefined,
        activeSlotOverride: undefined as DailySlot | undefined,
        hasAnySlotOverride: false,
        specials: [
          ...(node.tier !== undefined
            ? [{ kind: 'tier' as const, providerId: undefined as string | undefined, providerLabel: undefined as string | undefined, providerPeak: false, tier: node.tier, slot: undefined as DailySlot | undefined, rates: node.tier.rates, cost: simCostOf(scenario, node.tier.rates) }]
            : []),
          ...(isPeakNow
            ? [{ kind: 'off-peak' as const, providerId: undefined as string | undefined, providerLabel: undefined as string | undefined, providerPeak: false, tier: undefined as ContextTier | undefined, slot: undefined as DailySlot | undefined, rates: node.baseRates, cost: simCostOf(scenario, node.baseRates) }]
            : []),
          ...node.slots
            .filter((_, slotIndex) => slotIndex !== node.activeSlotIndex)
            .map(slot => ({ kind: 'slot' as const, providerId: undefined as string | undefined, providerLabel: undefined as string | undefined, providerPeak: false, tier: undefined as ContextTier | undefined, slot, rates: slot.rates, cost: simCostOf(scenario, slot.rates) })),
          ...providerEntries.map(entry => {
            const entryNode = hitNodeOf(entry.rules, ctxTokens, nowMs)
            return {
              kind: 'provider' as const,
              providerId: entry.providerId as string | undefined,
              providerLabel: pricingProviders?.[entry.providerId]?.label ?? entry.providerId,
              providerPeak: entryNode.activeSlotIndex >= 0,
              tier: undefined as ContextTier | undefined,
              slot: undefined as DailySlot | undefined,
              rates: entryNode.activeRates,
              cost: simCostOf(scenario, entryNode.activeRates),
            }
          }),
        ],
      }
    })
      .filter(({ model }) => query === '' || matchesPricingSearch(model, query, pricingProviders))
    const orderedRows = sortMode === 'family'
      ? withCost
      : [...withCost].sort((a, b) => (
        sortMode === 'cost-desc'
          ? (b.maxCost ?? b.cost) - (a.maxCost ?? a.cost)
          : a.cost - b.cost
      ))
    if (sortMode === 'family') return orderedRows
    return orderedRows.map(row => {
      const providerSpecials = row.specials.filter(s => s.kind === 'provider')
      if (providerSpecials.length <= 1) return row
      const nonProviderSpecials = row.specials.filter(s => s.kind !== 'provider')
      const sortedProviders = [...providerSpecials].sort((a, b) => (
        sortMode === 'cost-desc' ? b.cost - a.cost : a.cost - b.cost
      ))
      return { ...row, specials: [...nonProviderSpecials, ...sortedProviders] }
    })
  }, [sorted, scenario, query, sortMode, ctxTokens, nowMs, pricingProviders])
  const anyDailySlots = useMemo(
    () => rows.some(({ model }) => hasDailySlots(model.rules) || (model.providers?.some(entry => hasDailySlots(entry.rules)) ?? false)),
    [rows],
  )
  const anyHolidaySlots = useMemo(
    () => rows.some(({ model }) => hasHolidayCalendarSlots(model.rules) || (model.providers?.some(entry => hasHolidayCalendarSlots(entry.rules)) ?? false)),
    [rows],
  )

  return (
    <dialog
      ref={dialogRef}
      className={`${shared['dialog']} ${styles['overview']}`}
      aria-label={t('pricing.table')}
      // The stacked detail dialog is a DOM child of this one, and React
      // simulates the close event's propagation up the tree — so a close
      // that targeted the detail reaches this handler too. Only a close of
      // this dialog itself ends the overview.
      onClose={event => { if (event.target === dialogRef.current) onClose() }}
      // A click that landed on the dialog element itself hit the backdrop
      // (the content sits in child elements), which closes like Esc does —
      // but only when the press started there too (see backdropPress): a
      // selection drag released outside produces the same click target.
      // With the detail dialog stacked above, its own backdrop click
      // never reaches this handler.
      onMouseDown={event => { backdropPress.current = event.target === dialogRef.current }}
      onClick={event => {
        if (event.target === dialogRef.current && backdropPress.current) dialogRef.current?.close()
      }}
      onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
    >
      <div className={shared['dialogHead']}>
        <div className={styles.titleActions}>
          <span className={shared['dialogTitle']}>{t('pricing.table')}</span>
          <PricingAssociationManagerButton t={t} onOpen={() => setAssociationsOpen(true)} />
          <CustomPricingManagerButton t={t} onOpen={() => setCustomPricingOpen(true)} />
        </div>
        <button
          type="button"
          className={shared['dialogClose']}
          aria-label={t('pricing.close')}
          onClick={() => dialogRef.current?.close()}
        >
          ✕
        </button>
      </div>
      {associationsOpen && <PricingAssociationDialog initialSource={null} view={view} t={t} onClose={() => setAssociationsOpen(false)} />}
      {customPricingOpen && <CustomPricingDialog initialModel={null} view={view} t={t} onClose={() => setCustomPricingOpen(false)} />}
      {state.status === 'loading'
        ? <p className={styles['note']}>{t('loading')}</p>
        : null}
      {state.status === 'error'
        ? (
          <div className={styles['failRow']}>
            <p className={styles['note']}>{t('pricing.overviewFailed')}</p>
            <button type="button" className={styles['retryButton']} onClick={retry}>{t('retry')}</button>
          </div>
        )
        : null}
      {state.status === 'ready' && !costsAvailable(state.value.costState)
        ? <div className={styles['failRow']}>
          <PricingStatus costState={state.value.costState} {...state.value.pricingUnavailableReason !== undefined ? { pricingUnavailableReason: state.value.pricingUnavailableReason } : {}} t={t} />
          <button type="button" className={styles['retryButton']} onClick={retry}>{t('retry')}</button>
        </div> : null}
      {state.status === 'ready' && costsAvailable(state.value.costState)
        ? (
          <>
            <input
              type="search"
              className={styles['search']}
              placeholder={t('pricing.search')}
              aria-label={t('pricing.search')}
              value={search}
              onChange={event => setSearch(event.target.value)}
            />
            <div className={`${surface['surface']} ${styles['buckets']}`}>
              <div className={styles['bucket']}>
                <span className={styles['bucketLabel']}>{BUCKET_DOTS.input}{t('pricing.simBucketInput')}</span>
                <input
                  type="number"
                  min={0}
                  step="any"
                  className={styles['bucketInput']}
                  aria-label={t('pricing.simBucketInput')}
                  value={buckets.inputTokens.amount}
                  onChange={event => setBuckets(previous => ({
                    ...previous,
                    inputTokens: { ...previous.inputTokens, amount: event.target.value },
                  }))}
                />
                <UnitPicker
                  t={t}
                  bucket={t('pricing.simBucketInput')}
                  unit={buckets.inputTokens.unit}
                  onPick={unit => setBuckets(previous => ({
                    ...previous,
                    inputTokens: { amount: convertBucketAmount(previous.inputTokens, unit), unit },
                  }))}
                />
              </div>
              <div className={styles['bucket']}>
                <span className={styles['bucketLabel']}>{BUCKET_DOTS.cacheRead}{t('pricing.simBucketCacheRead')}</span>
                <input
                  type="number"
                  min={0}
                  step="any"
                  className={styles['bucketInput']}
                  aria-label={t('pricing.simBucketCacheRead')}
                  value={buckets.cacheReadTokens.amount}
                  onChange={event => setBuckets(previous => ({
                    ...previous,
                    cacheReadTokens: { ...previous.cacheReadTokens, amount: event.target.value },
                  }))}
                />
                <UnitPicker
                  t={t}
                  bucket={t('pricing.simBucketCacheRead')}
                  unit={buckets.cacheReadTokens.unit}
                  onPick={unit => setBuckets(previous => ({
                    ...previous,
                    cacheReadTokens: { amount: convertBucketAmount(previous.cacheReadTokens, unit), unit },
                  }))}
                />
              </div>
              <div className={styles['bucket']}>
                <span className={styles['bucketLabel']}>{BUCKET_DOTS.output}{t('pricing.simBucketOutput')}</span>
                <input
                  type="number"
                  min={0}
                  step="any"
                  className={styles['bucketInput']}
                  aria-label={t('pricing.simBucketOutput')}
                  value={buckets.outputTokens.amount}
                  onChange={event => setBuckets(previous => ({
                    ...previous,
                    outputTokens: { ...previous.outputTokens, amount: event.target.value },
                  }))}
                />
                <UnitPicker
                  t={t}
                  bucket={t('pricing.simBucketOutput')}
                  unit={buckets.outputTokens.unit}
                  onPick={unit => setBuckets(previous => ({
                    ...previous,
                    outputTokens: { amount: convertBucketAmount(previous.outputTokens, unit), unit },
                  }))}
                />
              </div>
              <div className={styles['bucket']}>
                <span className={styles['bucketLabel']}>{BUCKET_DOTS.cacheWrite}{t('pricing.simBucketCacheWrite')}</span>
                <input
                  type="number"
                  min={0}
                  step="any"
                  className={styles['bucketInput']}
                  aria-label={t('pricing.simBucketCacheWrite')}
                  value={buckets.cacheWriteTokens.amount}
                  onChange={event => setBuckets(previous => ({
                    ...previous,
                    cacheWriteTokens: { ...previous.cacheWriteTokens, amount: event.target.value },
                  }))}
                />
                <UnitPicker
                  t={t}
                  bucket={t('pricing.simBucketCacheWrite')}
                  unit={buckets.cacheWriteTokens.unit}
                  onPick={unit => setBuckets(previous => ({
                    ...previous,
                    cacheWriteTokens: { amount: convertBucketAmount(previous.cacheWriteTokens, unit), unit },
                  }))}
                />
              </div>
            </div>
            <div className={styles['scenarios']}>
              {SIM_SCENARIOS.map((candidate, index) => {
                const label = scenarioLabel(candidate, t)
                return (
                  <button
                    key={index}
                    type="button"
                    className={styles['scenario']}
                    aria-pressed={pressedCase === candidate}
                    title={`${label.inputLine} ${label.outputLine}`}
                    onClick={() => { setBuckets(bucketsOfCase(candidate)) }}
                  >
                    <span className={styles['scenarioDot']} aria-hidden="true" />
                    <span className={styles['scenarioName']}>{t('pricing.simCase', { index: String(index + 1) })}</span>
                    <span className={styles['scenarioDesc']}>{t(candidate.descKey)}</span>
                  </button>
                )
              })}
              {hasActualUsage && actualUsage !== undefined
                ? (
                  <button
                    type="button"
                    className={`${styles['scenario']} ${styles['scenarioActual']}`}
                    aria-pressed={isActualPressed}
                    aria-label={t('pricing.simActual')}
                    title={actualTitle}
                    onClick={() => { setBuckets(bucketsOfCase(actualUsage)) }}
                  >
                    <span className={`${styles['scenarioDot']} ${styles['scenarioActualDot']}`} aria-hidden="true" />
                    <span className={styles['scenarioName']}>{t('pricing.simActualShort')}</span>
                    {actualUsage.actualCost !== undefined && actualUsage.actualCost > 0
                      ? <span className={styles['scenarioDesc']}>{t('pricing.simActualCost', { cost: formatCost(actualUsage.actualCost, view) })}</span>
                      : null}
                  </button>
                )
                : null}
              <button
                type="button"
                className={`${styles['scenario']} ${styles['scenarioSort']}`}
                aria-pressed={sortMode !== 'family'}
                title={t('pricing.simSortTitle')}
                onClick={() => {
                  setSortMode(previous =>
                    previous === 'family' ? 'cost-asc' : previous === 'cost-asc' ? 'cost-desc' : 'family')
                }}
              >
                <span className={styles['scenarioName']}>
                  {sortMode === 'cost-asc'
                    ? t('pricing.simSortAsc')
                    : sortMode === 'cost-desc'
                      ? t('pricing.simSortDesc')
                      : t('pricing.simSortIdle')}
                </span>
              </button>
            </div>
            <div className={styles['tableWrap']}>
              <table className={styles['table']} aria-label={t('pricing.table')}>
                <thead>
                  <tr>
                    <th className={styles['modelHead']}>{t('filter.model')}</th>
                    <th>{t('pricing.input')}{t('pricing.perMillion')}</th>
                    <th>{t('pricing.output')}{t('pricing.perMillion')}</th>
                    <th>{t('pricing.cacheRead')}{t('pricing.perMillion')}</th>
                    <th>{t('pricing.cacheWrite')}{t('pricing.perMillion')}</th>
                    <th>
                      <button
                        type="button"
                        className={styles['sortHead']}
                        onClick={() => {
                          setSortMode(previous =>
                            previous === 'family' ? 'cost-desc' : previous === 'cost-desc' ? 'cost-asc' : 'family')
                        }}
                      >
                        {t('pricing.simCost')}
                        {/* The glyph always shows, so the default family
                         * order still reads as "this column sorts" — dimmed
                         * there, full-strength once a direction is active. */}
                        <span
                          className={sortMode === 'family' ? `${styles['sortArrow']} ${styles['sortArrowIdle']}` : styles['sortArrow']}
                          aria-hidden
                        >
                          {sortMode === 'family' ? ' ⇅' : sortMode === 'cost-desc' ? ' ▾' : ' ▴'}
                        </span>
                      </button>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(({ model, node, cost, maxCost, providerCount, providerRanges, activeSlotOverride, hasAnySlotOverride, specials }) => {
                    const fmtRange = ([min, max]: [number, number]): string =>
                      min === max
                        ? formatRateWithSymbol(min, view)
                        : `${formatRateWithSymbol(min, view)}–${formatRateWithSymbol(max, view)}`
                    const billed = providerRanges !== undefined
                      ? {
                        input: fmtRange(providerRanges.input),
                        output: fmtRange(providerRanges.output),
                        cacheRead: fmtRange(providerRanges.cacheRead),
                        cacheWrite: fmtRange(providerRanges.cacheWrite),
                      }
                      : billedRates(node.activeRates, view)
                    const costText = maxCost !== undefined && maxCost !== cost
                      ? `${formatCost(cost, view)}–${formatCost(maxCost, view)}`
                      : formatCost(cost, view)
                    const expanded = expandedId === model.modelId
                    const activeSlot = activeSlotOverride ?? (node.activeSlotIndex >= 0 ? node.slots[node.activeSlotIndex] : undefined)
                    const hasAnySlots = hasAnySlotOverride || node.slots.length > 0
                    return (
                      <Fragment key={model.modelId}>
                        <tr
                          className={styles['modelRow']}
                          role="button"
                          tabIndex={0}
                          aria-label={t('pricing.view', { model: model.modelId })}
                          onClick={() => setDetail({ model })}
                          onKeyDown={event => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault()
                              setDetail({ model })
                            }
                          }}
                        >
                          <td className={styles['modelCell']}>
                            <span className={styles['cellInner']}>
                              {specials.length > 0
                                ? (
                                  <button
                                    type="button"
                                    className={styles['expandArrow']}
                                    aria-expanded={expanded}
                                    aria-label={t('pricing.expand')}
                                    onClick={event => {
                                      event.stopPropagation()
                                      setExpandedId(previous => (previous === model.modelId ? null : model.modelId))
                                    }}
                                  >
                                    {expanded ? '▾' : '▸'}
                                  </button>
                                )
                                : <span className={styles['arrowGap']} aria-hidden />}
                              <span className={styles['modelName']}>{model.modelId}</span>
                              {providerCount > 0
                                ? (
                                  <span className={styles['providerTag']}>
                                    {t('pricing.providerCount', { count: String(providerCount) })}
                                  </span>
                                )
                                : null}
                              {activeSlot !== undefined
                                ? (
                                  <span
                                    className={styles['peakTag']}
                                    title={t('pricing.activePeakTitle', { condition: slotCondition(activeSlot, t) })}
                                  >
                                    {t('pricing.peak')}
                                  </span>
                                )
                                : hasAnySlots
                                  ? (
                                    <span
                                      className={styles['offPeakTag']}
                                      title={t('pricing.activeOffPeakTitle')}
                                    >
                                      {t('pricing.offPeakShort')}
                                    </span>
                                  )
                                  : null}
                              {usedModels.has(model.modelId)
                                ? <span className={styles['usedTag']}>{t('pricing.used')}</span>
                                : null}
                            </span>
                          </td>
                          <td>{billed.input}</td>
                          <td>{billed.output}</td>
                          <td>{billed.cacheRead}</td>
                          <td>{billed.cacheWrite}</td>
                          <td>{costText}</td>
                        </tr>
                        {expanded
                          ? (
                            <tr className={styles['expansionRow']}>
                              <td colSpan={6}>
                                <div className={styles['specialRows']}>
                                  {specials.map((special, index) => {
                                    const specialBilled = billedRates(special.rates, view)
                                    const label = special.kind === 'provider'
                                      ? `${special.providerLabel!}${special.providerPeak ? ` · ${t('pricing.peak')}` : ''}`
                                      : special.kind === 'tier'
                                        ? t('pricing.tier', { threshold: formatTokens(special.tier!.threshold) })
                                        : special.kind === 'off-peak'
                                          ? t('pricing.offPeak')
                                          : slotCondition(special.slot!, t)
                                    const providerId = special.kind === 'provider' ? special.providerId : undefined
                                    if (providerId !== undefined) {
                                      return (
                                        <div
                                          key={index}
                                          role="button"
                                          tabIndex={0}
                                          className={`${styles['specialRow']} ${styles['specialRowClickable']}`}
                                          aria-label={t('pricing.view', { model: `${model.modelId} · ${special.providerLabel!}` })}
                                          onClick={() => setDetail({ model, providerId })}
                                          onKeyDown={event => {
                                            if (event.key === 'Enter' || event.key === ' ') {
                                              event.preventDefault()
                                              setDetail({ model, providerId })
                                            }
                                          }}
                                        >
                                          <span className={styles['specialLabel']}>{label}</span>
                                          <span className={styles['specialRate']}>{specialBilled.input}</span>
                                          <span className={styles['specialRate']}>{specialBilled.output}</span>
                                          <span className={styles['specialRate']}>{specialBilled.cacheRead}</span>
                                          <span className={styles['specialRate']}>{specialBilled.cacheWrite}</span>
                                          <span className={styles['specialRate']}>{formatCost(special.cost, view)}</span>
                                        </div>
                                      )
                                    }
                                    return (
                                      <div key={index} className={styles['specialRow']}>
                                        <span className={styles['specialLabel']}>{label}</span>
                                        <span className={styles['specialRate']}>{specialBilled.input}</span>
                                        <span className={styles['specialRate']}>{specialBilled.output}</span>
                                        <span className={styles['specialRate']}>{specialBilled.cacheRead}</span>
                                        <span className={styles['specialRate']}>{specialBilled.cacheWrite}</span>
                                        <span className={styles['specialRate']}>{formatCost(special.cost, view)}</span>
                                      </div>
                                    )
                                  })}
                                </div>
                              </td>
                            </tr>
                          )
                          : null}
                      </Fragment>
                    )
                  })}
                </tbody>
              </table>
              {anyDailySlots
                ? <p className={shared['rateNote']}>{t(anyHolidaySlots ? 'pricing.tzHolidayNote' : 'pricing.tzNote')}</p>
                : null}
              {view.symbol === '$'
                ? <p className={shared['rateNote']}>{t('pricing.exchangeRateNote', { rate: formatRate(view.rate) })}</p>
                : null}
            </div>
          </>
        )
        : null}
      {detail !== null
        ? (
          <PricingDialog
            model={detail.model.modelId}
            rules={detail.model.rules}
            providerOnly={detail.model.providerOnly}
            providerEntries={detail.model.providers}
            providers={pricingProviders}
            initialProviderId={detail.providerId}
            view={view}
            onClose={() => setDetail(null)}
            t={t}
          />
        )
        : null}
    </dialog>
  )
}
