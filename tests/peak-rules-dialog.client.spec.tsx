// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { savePeakRules, type CardFormTarget, type CardFormTargetSnapshot, type SectionValue } from '../src/client/card-form.ts'
import { PeakRulesDialog, summarizePeakRules } from '../src/client/PeakRulesDialog.tsx'
import { zh } from '../src/client/locales.ts'
import { PRICING_PATH, STATS_PATH, type PeakRuleOverride, type PricingOverviewPayload, type ProvidersStatsPayload } from '../src/wire.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Switch: ({ checked, onChange, label, disabled }: {
    checked: boolean
    onChange: (next: boolean) => void
    label: string
    disabled?: boolean
  }) => (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => { onChange(!checked) }}
    />
  ),
}))

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) { this.open = true }
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
    this.open = false
    this.dispatchEvent(new Event('close'))
  }
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const t = ((key: string, params?: Record<string, unknown>): string => {
  const text = (zh as Record<string, string>)[key] ?? key
  return params === undefined ? text : text.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? ''))
}) as TranslateNS<'token-usage'>

function makeFakeTarget(initial: Partial<CardFormTargetSnapshot<SectionValue>> = {}): {
  target: CardFormTarget<SectionValue>
  set: ReturnType<typeof vi.fn>
  unset: ReturnType<typeof vi.fn>
} {
  const state: CardFormTargetSnapshot<SectionValue> = {
    status: 'ready',
    writable: true,
    value: {},
    base: {},
    user: undefined,
    ...initial,
  }
  const set = vi.fn(async (field: string, value: unknown) => {
    state.user = { ...(state.user as Record<string, unknown> | undefined), [field]: value }
    state.value = { ...(state.value ?? {}), [field]: value }
    return true
  })
  const unset = vi.fn(async (field: string) => {
    if (state.user !== undefined && typeof state.user === 'object' && state.user !== null) {
      const next = { ...(state.user as Record<string, unknown>) }
      delete next[field]
      state.user = Object.keys(next).length > 0 ? next : undefined
    }
    if (state.value !== undefined) {
      const nextVal = { ...(state.value as Record<string, unknown>) }
      delete nextVal[field]
      state.value = nextVal as SectionValue
    }
    return true
  })
  return {
    target: {
      getSnapshot: () => state,
      subscribe: () => () => {},
      set,
      unset,
    },
    set,
    unset,
  }
}

const SAMPLE_PRICING: PricingOverviewPayload = {
  costState: 'ready',
  feedVersion: 151,
  currency: 'CNY',
  usdExchangeRate: 7,
  models: [
    {
      modelId: 'deepseek-chat',
      aliasPatterns: [],
      rules: {
        base: { inputPerMillion: 2, outputPerMillion: 8 },
        contextTiers: [],
        timeRules: [],
        dailySlots: [{
          windows: [{ startMinute: 540, endMinute: 1080 }],
          daysOfWeek: [1, 2, 3, 4, 5],
          offDays: ['2027-01-01'],
          rates: { inputPerMillion: 4, outputPerMillion: 16 },
        }],
      },
    },
    {
      modelId: 'deepseek-reasoner',
      aliasPatterns: [],
      rules: {
        base: { inputPerMillion: 2, outputPerMillion: 8 },
        contextTiers: [],
        timeRules: [],
        dailySlots: [{
          windows: [{ startMinute: 540, endMinute: 1080 }],
          daysOfWeek: [1, 2, 3, 4, 5],
          offDays: ['2027-01-01'],
          rates: { inputPerMillion: 4, outputPerMillion: 16 },
        }],
      },
    },
    {
      modelId: 'claude-sonnet-4-6',
      aliasPatterns: [],
      rules: {
        base: { inputPerMillion: 20, outputPerMillion: 100 },
        contextTiers: [],
        timeRules: [],
        dailySlots: [],
      },
    },
  ],
}

const SAMPLE_PROVIDERS: ProvidersStatsPayload = {
  scope: 'whole',
  byProvider: [
    { provider: 'openrouter', totals: { requests: 10, inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: 1 },
  ],
  providerNames: { openrouter: 'OpenRouter' },
  activeProviders: ['deepseek', 'openrouter'],
}

function stubDialogFetch(): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.startsWith(PRICING_PATH)) {
      return new Response(JSON.stringify(SAMPLE_PRICING), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.startsWith(STATS_PATH)) {
      return new Response(JSON.stringify(SAMPLE_PROVIDERS), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('not found', { status: 404 })
  })
}

describe('savePeakRules and summarizePeakRules', () => {
  it('sets normalized rules, emits peak-rules-changed event, and unsets when cleared', async () => {
    const { target, set, unset } = makeFakeTarget()
    const eventSpy = vi.fn()
    window.addEventListener('token-usage:peak-rules-changed', eventSpy)
    try {
      const rule: PeakRuleOverride = {
        id: 'r1',
        provider: 'openrouter',
        model: 'deepseek-chat',
        tzOffsetHours: 0,
        windows: [{ startMinute: 540, endMinute: 1020 }],
        daysOfWeek: [1, 2, 3, 4, 5],
      }
      expect(await savePeakRules(target, [rule])).toBe(true)
      expect(set).toHaveBeenCalledWith('peakRules', [rule])
      expect(eventSpy).toHaveBeenCalledTimes(1)

      expect(await savePeakRules(target, [])).toBe(true)
      expect(unset).toHaveBeenCalledWith('peakRules')
      expect(eventSpy).toHaveBeenCalledTimes(2)
    } finally {
      window.removeEventListener('token-usage:peak-rules-changed', eventSpy)
    }
  })

  it('formats concise card summaries', () => {
    expect(summarizePeakRules([], t)).toContain('UTC+8')
    expect(summarizePeakRules([
      { id: 'a', provider: 'p1' },
      { id: 'b', provider: 'p2', disabled: true },
    ], t)).toContain('2')
  })
})

describe('PeakRulesDialog', () => {
  it('renders custom rules alongside read-only grouped cloud defaults and supports adding a rule with retreating multiplier', async () => {
    stubDialogFetch()
    const onSave = vi.fn(async () => true)
    const onClose = vi.fn()
    const initial: PeakRuleOverride[] = [{
      id: 'eu-1',
      provider: 'openrouter',
      model: 'deepseek-chat',
      tzOffsetHours: 0,
      windows: [{ startMinute: 540, endMinute: 1020 }],
      daysOfWeek: [1, 2, 3, 4, 5],
      offDays: ['2026-12-25'],
    }]

    render(
      <PeakRulesDialog
        peakRules={initial}
        locked={false}
        readOnly={false}
        onSave={onSave}
        onClose={onClose}
        t={t}
      />,
    )

    // Dialog opens cleanly: initial focus lands on the dialog container rather than
    // the header `?` HelpBadge, so no HoverHint tooltip auto-pops on open.
    const dialogEl = document.querySelector('[data-peak-rules-dialog="true"]')
    expect(document.activeElement).toBe(dialogEl)
    expect(document.querySelector('[role="tooltip"]')).toBeNull()

    // Read-only cloud defaults section loads and groups deepseek-chat + deepseek-reasoner into one read-only card
    await waitFor(() => {
      expect(screen.getByText('deepseek-reasoner')).toBeTruthy()
    })
    const cloudCards = document.querySelectorAll('[data-cloud-default-group="true"]')
    expect(cloudCards).toHaveLength(1)
    expect(cloudCards[0]?.getAttribute('aria-readonly')).toBe('true')
    expect(screen.getByText(zh['card.peakRules.cloudOverriddenPartial'])).toBeTruthy()

    // Open editor to add a new rule
    fireEvent.click(document.querySelector('[data-peak-rules-add]')!)

    // No unstyled native <select>, <input type="time">, <input type="date">, or <input type="number">
    expect(document.querySelector('select')).toBeNull()
    expect(document.querySelector('input[type="time"]')).toBeNull()
    expect(document.querySelector('input[type="date"]')).toBeNull()
    expect(document.querySelector('input[type="number"]')).toBeNull()

    // Advanced multiplier is collapsed by default
    expect(document.querySelector('[data-peak-rules-advanced-box="true"]')).toBeNull()

    // Open searchable model MenuSelect, filter for "claude", verify manual option stays pinned, and pick flat-rate model
    fireEvent.click(screen.getByLabelText(zh['card.peakRules.scope.modelLabel']))
    const modelSearch = screen.getByPlaceholderText(zh['card.peakRules.scope.modelSearch'])
    fireEvent.change(modelSearch, { target: { value: 'claude' } })
    expect(screen.queryByRole('option', { name: 'deepseek-chat' })).toBeNull()
    expect(screen.getByRole('option', { name: zh['card.peakRules.scope.customOption'] })).toBeTruthy()
    fireEvent.click(screen.getByRole('option', { name: 'claude-sonnet-4-6' }))
    expect(document.querySelector('[data-flat-model-hint="true"]')).not.toBeNull()

    // Use custom themed TimePicker for start window (change 09:00 -> 10:30)
    fireEvent.click(screen.getByRole('button', { name: `${zh['card.peakRules.windows.startAria']} #1` }))
    expect(document.querySelector('[data-time-picker-panel="true"]')).not.toBeNull()
    const hourList = screen.getByRole('listbox', { name: zh['card.peakRules.time.hour'] })
    fireEvent.click(within(hourList).getByRole('option', { name: '10' }))
    fireEvent.click(screen.getByRole('button', { name: ':30' }))
    fireEvent.click(screen.getByRole('button', { name: zh['card.peakRules.time.done'] }))
    expect(screen.getByRole('button', { name: `${zh['card.peakRules.windows.startAria']} #1` }).textContent).toContain('10:30')

    // Use custom themed OffDayPicker to toggle an off-peak date from the calendar
    fireEvent.click(document.querySelector('[data-off-day-picker-trigger="true"]')!)
    const calPanel = document.querySelector('[data-off-day-picker-panel="true"]')
    expect(calPanel).not.toBeNull()
    const dayBtn = calPanel!.querySelector('button[aria-label$="-15"]') as HTMLButtonElement | null
    expect(dayBtn).not.toBeNull()
    const pickedDay = dayBtn!.getAttribute('aria-label')!
    fireEvent.click(dayBtn!)
    expect(screen.getByText(pickedDay)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh['card.peakRules.time.done'] }))

    // Expand advanced multiplier and pick 1.5× preset
    fireEvent.click(document.querySelector('[data-peak-rules-advanced-toggle]')!)
    expect(document.querySelector('[data-peak-rules-advanced-box="true"]')).not.toBeNull()
    fireEvent.click(screen.getByText('1.5×'))

    // Apply editor -> returns to list -> Save persists both rules
    fireEvent.click(document.querySelector('[data-peak-rules-apply]')!)
    expect(document.querySelectorAll('[data-peak-rule-row]')).toHaveLength(2)

    fireEvent.click(document.querySelector('[data-peak-rules-save]')!)
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(1)
    })
    const saved = onSave.mock.calls[0]?.[0] as PeakRuleOverride[]
    expect(saved).toHaveLength(2)
    expect(saved[1]?.model).toBe('claude-sonnet-4-6')
    expect(saved[1]?.windows).toEqual([{ startMinute: 630, endMinute: 1080 }])
    expect(saved[1]?.offDays).toEqual([pickedDay])
    expect(saved[1]?.peakMultiplier).toBe(1.5)
  })
})
