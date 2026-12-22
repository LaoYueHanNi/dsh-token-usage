// @vitest-environment jsdom
/**
 * Client tests for proactive light reminders:
 * - Strict 2-line minimal Toast portal mounted into `document.body`
 * - Bilingual (`zh` / `en`) formatting, semantic severity dots, action links
 *   exclusively on budget alerts, no forced action buttons on peak/off-peak
 * - Max 2 visible toasts, hover pause/resume on 5.5s auto-dismiss countdown
 * - Cycle deduplication + "Mute today" persisted to `localStorage` across reloads
 * - Background `Notification` API routing (`document.hidden === true`), focus
 *   handling on click, and graceful degradation when absent or denied
 * - Peak schedule clock waking & zero timers when disabled or flat-rate
 * - Narrow viewport (`390px`) & docked composer clearance + `TokenUsageCard`
 *   settings UI & Cordis `apply()` cleanup with zero leaks
 */
import { useSyncExternalStore } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Context, Service } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import {
  ALERTS_LEDGER_STORAGE_KEY,
  AlertsLedgerStore,
  resolveAlertsConfig,
} from '../src/alerts.ts'
import { CardForm, type CardFormTarget, type CardFormTargetSnapshot, type SectionValue } from '../src/client/card-form.ts'
import * as client from '../src/client/index.ts'
import { en, zh } from '../src/client/locales.ts'
import { formatProactiveAlertCopy } from '../src/client/proactive-alert-copy.ts'
import {
  ALERTS_MUTE_CHANGED_EVENT,
  ProactiveAlertsController,
  PROACTIVE_TOAST_DURATION_MS,
  type NotificationConstructorLike,
} from '../src/client/proactive-alerts-controller.ts'
import { ProactiveAlertHost, ProactiveAlertToastStack } from '../src/client/ProactiveAlertToast.tsx'
import { ProactiveAlertsDialog } from '../src/client/ProactiveAlertsDialog.tsx'
import { decodeAlertsStats } from '../src/client/stats-client.ts'
import { TokenUsageCard } from '../src/client/TokenUsageCard.tsx'
import { loadUiPrefs, updateUiPrefs } from '../src/client/ui-prefs.ts'
import type { ActivePeakSchedule, AlertsStatsPayload, BudgetSnapshot } from '../src/wire.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  IconChevronDownOutlineMedium: (props: { className?: string }) => <span className={props.className} />,
  IconGaugeOutlineRegular: () => null,
  StateDot: () => null,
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
  Toast: () => null,
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
}))

function makeT(dict: Record<string, string>): TranslateNS<'token-usage'> {
  return ((key: string, params?: Record<string, unknown>): string => {
    const raw = dict[key] ?? key
    return params === undefined
      ? raw
      : raw.replace(/\{(\w+)\}/g, (_, k: string) => String(params[k] ?? ''))
  }) as TranslateNS<'token-usage'>
}

const tZh = makeT(zh as unknown as Record<string, string>)
const tEn = makeT(en as unknown as Record<string, string>)

function bjEpochMs(year: number, month: number, day: number, hour: number, minute: number): number {
  return Date.UTC(year, month - 1, day, hour - 8, minute, 0)
}

function deepSeekSchedule(): ActivePeakSchedule {
  return {
    model: 'deepseek-chat',
    base: { inputPerMillion: 2, outputPerMillion: 8 },
    slots: [{
      windows: [{ startMinute: 9 * 60, endMinute: 12 * 60 }],
      daysOfWeek: [1, 2, 3, 4, 5],
      rates: { inputPerMillion: 4, outputPerMillion: 16 },
    }],
  }
}

function budgetPayload(overrides: Partial<BudgetSnapshot> = {}): BudgetSnapshot {
  return {
    currency: 'USD',
    warnRatio: 0.8,
    hardBlock: false,
    costReady: true,
    periods: [{ period: 'daily', key: '2026-12-18', limit: 10, spent: 5, ratio: 0.5, level: 'ok' }],
    overall: 'ok',
    blocked: false,
    providers: [{
      provider: 'openrouter',
      displayName: 'OpenRouter',
      warnRatio: 0.8,
      hardBlock: false,
      excludedFromCost: false,
      periods: [{ period: 'daily', key: '2026-12-18', limit: 3, spent: 2.46, ratio: 0.82, level: 'warn' }],
      overall: 'warn',
      blocked: false,
    }],
    ...overrides,
  }
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() { return map.size },
    clear() { map.clear() },
    getItem(key: string) { return map.get(key) ?? null },
    key(index: number) { return Array.from(map.keys())[index] ?? null },
    removeItem(key: string) { map.delete(key) },
    setItem(key: string, value: string) { map.set(key, String(value)) },
  }
}

beforeEach(() => {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: createMemoryStorage(),
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
  window.localStorage.removeItem(ALERTS_LEDGER_STORAGE_KEY)
})

describe('ProactiveAlertToast & controller lifecycle', () => {
  it('renders strict 2-line minimal body-portaled toasts with bilingual formatting and no forced action on peak alerts', () => {
    const now = bjEpochMs(2026, 12, 18, 8, 50)
    const onOpenBudgetSettings = vi.fn()
    const controller = new ProactiveAlertsController({
      getConfig: () => resolveAlertsConfig(undefined),
      formatAlert: alert => formatProactiveAlertCopy(alert, tZh),
      now: () => now,
      fetchAlerts: async () => ({ scope: 'alerts', asOf: now, peakSchedules: [deepSeekSchedule()] }),
      onOpenBudgetSettings,
    })

    render(<ProactiveAlertHost controller={controller} t={tZh} />)

    act(() => {
      controller.ingestStatsPayload({
        scope: 'alerts',
        asOf: now,
        peakSchedules: [deepSeekSchedule()],
        budget: budgetPayload(),
      } satisfies AlertsStatsPayload)
    })

    const stack = document.body.querySelector('[data-proactive-alert-stack="true"]')
    expect(stack).not.toBeNull()
    expect(stack!.parentElement).toBe(document.body)

    const toasts = Array.from(stack!.querySelectorAll('[data-proactive-alert-toast="true"]'))
    expect(toasts).toHaveLength(2)

    // Budget warn toast (priority order puts budget alert first)
    const budgetToast = toasts[0]!
    expect(budgetToast.textContent).toContain('OpenRouter 日预算已达 82%')
    expect(budgetToast.textContent).toContain('$2.46 / $3.00')
    expect(budgetToast.querySelector('[data-alert-action="true"]')?.textContent).toBe('调整预算')
    expect(budgetToast.querySelector('[data-alert-mute="true"]')?.textContent).toBe('今日静音')

    // Peak upcoming toast has NO action button and strictly concise 2-line content
    const peakToast = toasts[1]!
    expect(peakToast.textContent).toContain('10 分钟后进入 DeepSeek 峰时（×2）')
    expect(peakToast.textContent).toContain('09:00–12:00')
    expect(peakToast.querySelector('[data-alert-action="true"]')).toBeNull()
    expect(peakToast.textContent).not.toContain('知道了')

    // Action button opens budget settings and dismisses only that toast
    fireEvent.click(budgetToast.querySelector('[data-alert-action="true"]')!)
    expect(onOpenBudgetSettings).toHaveBeenCalledTimes(1)
    expect(document.body.querySelectorAll('[data-proactive-alert-toast="true"]')).toHaveLength(1)

    // English copy check on off-peak entry & hard-blocked budget
    const blockedCopy = formatProactiveAlertCopy({
      kind: 'budget-crossed',
      dedupeKey: 'k1',
      cycleKey: '2026-12-18',
      category: 'budget',
      severity: 'error',
      level: 'exceeded',
      blocked: true,
      scope: 'global',
      period: 'daily',
      currency: 'CNY',
      spent: 20.14,
      limit: 20,
      ratio: 1.007,
      pct: 101,
      action: 'open-budget-settings',
    }, tEn)
    expect(blockedCopy).toEqual({
      title: 'Global daily budget exceeded — new chats paused',
      meta: '￥20.14 / ￥20.00',
      actionLabel: 'Raise limit',
    })

    controller.dispose()
  })

  it('caps visible stack at 2 toasts and pauses auto-dismiss countdown on hover', () => {
    vi.useFakeTimers()
    let now = bjEpochMs(2026, 12, 18, 8, 50)
    vi.setSystemTime(now)

    const controller = new ProactiveAlertsController({
      getConfig: () => resolveAlertsConfig(undefined),
      formatAlert: alert => formatProactiveAlertCopy(alert, tZh),
      now: () => now,
      fetchAlerts: async () => ({ scope: 'alerts', asOf: now, peakSchedules: [] }),
    })

    render(<ProactiveAlertHost controller={controller} t={tZh} />)

    act(() => {
      controller.ingestStatsPayload({
        scope: 'alerts',
        asOf: now,
        peakSchedules: [deepSeekSchedule()],
        budget: {
          currency: 'CNY',
          warnRatio: 0.8,
          hardBlock: true,
          costReady: true,
          periods: [{ period: 'daily', key: '2026-12-18', limit: 20, spent: 20.14, ratio: 1.007, level: 'exceeded' }],
          overall: 'exceeded',
          blocked: true,
          providers: [{
            provider: 'openrouter',
            displayName: 'OpenRouter',
            warnRatio: 0.8,
            hardBlock: false,
            excludedFromCost: false,
            periods: [{ period: 'daily', key: '2026-12-18', limit: 3, spent: 2.5, ratio: 0.83, level: 'warn' }],
            overall: 'warn',
            blocked: false,
          }],
        },
      })
    })

    // 3 alerts fired simultaneously -> highest-priority 2 stay visible (hard-block + provider warn),
    // while peak-upcoming is deferred without evicting the critical hard-block or pre-marking dedupe
    const visible = Array.from(document.body.querySelectorAll('[data-proactive-alert-toast="true"]'))
    expect(visible).toHaveLength(2)
    expect(visible[0]!.textContent).toContain('全局日预算已超支，新对话已暂停')
    expect(visible[1]!.textContent).toContain('OpenRouter 日预算已达 83%')

    // Hover the first visible toast after 2s elapsed -> remains visible even after 10s
    act(() => {
      now += 2_000
      vi.advanceTimersByTime(2_000)
    })
    fireEvent.mouseEnter(visible[0]!)
    expect(visible[0]!.getAttribute('data-paused')).toBe('true')

    // Focusing inside while hovered, then leaving mouse does NOT resume while focus remains inside
    const actionBtn = visible[0]!.querySelector<HTMLButtonElement>('[data-alert-action="true"]')!
    fireEvent.focus(actionBtn)
    fireEvent.mouseLeave(visible[0]!)
    expect(visible[0]!.getAttribute('data-paused')).toBe('true')

    act(() => {
      now += 10_000
      vi.advanceTimersByTime(10_000)
    })
    // Unhovered second toast dismissed after 5.5s, focused first toast still alive!
    const remaining = Array.from(document.body.querySelectorAll('[data-proactive-alert-toast="true"]'))
    expect(remaining).toHaveLength(1)
    expect(remaining[0]!.textContent).toContain('全局日预算已超支，新对话已暂停')

    // Blurring out finishes remaining ~3.5s and dismisses cleanly
    fireEvent.blur(actionBtn, { relatedTarget: document.body })
    act(() => {
      now += PROACTIVE_TOAST_DURATION_MS
      vi.advanceTimersByTime(PROACTIVE_TOAST_DURATION_MS)
    })
    expect(document.body.querySelectorAll('[data-proactive-alert-toast="true"]')).toHaveLength(0)

    // Deferred 3rd alert (peak-upcoming) was NOT marked deduped when skipped, so next evaluation delivers it
    act(() => {
      controller.evaluateNow()
    })
    const deferred = Array.from(document.body.querySelectorAll('[data-proactive-alert-toast="true"]'))
    expect(deferred).toHaveLength(1)
    expect(deferred[0]!.textContent).toContain('DeepSeek 峰时')

    controller.dispose()
  })

  it('never lets lower-priority alerts evict active high-severity toasts and preserves selection-change refreshes across churn', async () => {
    vi.useFakeTimers()
    const now = bjEpochMs(2026, 12, 18, 8, 50)
    vi.setSystemTime(now)

    let activeModel = 'gpt-4o'
    let sessionListener: (() => void) | undefined
    let modelListener: (() => void) | undefined
    const fetchAlerts = vi.fn(async (opts: { model?: string }) => ({
      scope: 'alerts' as const,
      asOf: now,
      peakSchedules: opts.model === 'deepseek-chat' ? [deepSeekSchedule()] : [],
    }))

    const controller = new ProactiveAlertsController({
      getConfig: () => resolveAlertsConfig(undefined),
      formatAlert: alert => formatProactiveAlertCopy(alert, tZh),
      now: () => now,
      getActiveSessionId: () => 'sess-1',
      getModelSelection: () => ({ provider: 'deepseek-official', model: activeModel }),
      subscribeSessionChanges: (cb) => { sessionListener = cb; return () => { sessionListener = undefined } },
      subscribeModelSelection: (_sid, cb) => { modelListener = cb; return () => { modelListener = undefined } },
      fetchAlerts,
    })

    controller.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchAlerts).toHaveBeenCalledTimes(1)

    // Two hard-blocked alerts occupy both slots
    controller.ingestStatsPayload({
      scope: 'alerts',
      asOf: now,
      peakSchedules: [],
      budget: {
        currency: 'CNY',
        warnRatio: 0.8,
        hardBlock: true,
        costReady: true,
        periods: [
          { period: 'daily', key: '2026-12-18', limit: 20, spent: 25, ratio: 1.25, level: 'exceeded' },
          { period: 'monthly', key: '2026-12', limit: 100, spent: 120, ratio: 1.2, level: 'exceeded' },
        ],
        overall: 'exceeded',
        blocked: true,
      },
    })
    expect(controller.getToastsSnapshot().every(t => t.alert.kind === 'budget-crossed' && t.alert.blocked)).toBe(true)

    // Lower-priority peak-upcoming arriving later must NOT evict hard-blocked toasts
    controller.ingestStatsPayload({
      scope: 'alerts',
      asOf: now,
      peakSchedules: [deepSeekSchedule()],
      budget: {
        currency: 'CNY',
        warnRatio: 0.8,
        hardBlock: true,
        costReady: true,
        periods: [
          { period: 'daily', key: '2026-12-18', limit: 20, spent: 25, ratio: 1.25, level: 'exceeded' },
          { period: 'monthly', key: '2026-12', limit: 100, spent: 120, ratio: 1.2, level: 'exceeded' },
        ],
        overall: 'exceeded',
        blocked: true,
      },
    })
    expect(controller.getToastsSnapshot()).toHaveLength(2)
    expect(controller.getToastsSnapshot().every(t => t.alert.kind === 'budget-crossed' && t.alert.blocked)).toBe(true)

    // Model switch followed within 200ms by ordinary session list churn must still trigger refresh
    activeModel = 'deepseek-chat'
    modelListener?.()
    await vi.advanceTimersByTimeAsync(200)
    sessionListener?.()
    await vi.advanceTimersByTimeAsync(400)
    expect(fetchAlerts).toHaveBeenCalledTimes(2)
    expect(fetchAlerts).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'deepseek-chat' }))

    // Muting peak alerts for today suppresses the next 5m wake slice (jumps past today's peak windows)
    controller.muteToday('peak')
    const evaluateSpy = vi.spyOn(controller, 'evaluateNow')
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(evaluateSpy).not.toHaveBeenCalled()

    controller.dispose()
  })

  it('deduplicates across reloads and honors Mute today persisted in localStorage', () => {
    const now = bjEpochMs(2026, 12, 18, 14, 0)
    const schedule = deepSeekSchedule()
    const payload: AlertsStatsPayload = {
      scope: 'alerts',
      asOf: now,
      peakSchedules: [schedule],
      budget: budgetPayload(),
    }

    const ctrl1 = new ProactiveAlertsController({
      getConfig: () => resolveAlertsConfig(undefined),
      formatAlert: alert => formatProactiveAlertCopy(alert, tZh),
      now: () => now,
      fetchAlerts: async () => payload,
    })
    ctrl1.ingestStatsPayload(payload)
    expect(ctrl1.getToastsSnapshot()).toHaveLength(1)

    // Repeated stats updates at 85% warn inside same day do not duplicate
    ctrl1.ingestStatsPayload({
      ...payload,
      budget: budgetPayload({
        providers: [{
          provider: 'openrouter',
          displayName: 'OpenRouter',
          warnRatio: 0.8,
          hardBlock: false,
          excludedFromCost: false,
          periods: [{ period: 'daily', key: '2026-12-18', limit: 3, spent: 2.6, ratio: 0.87, level: 'warn' }],
          overall: 'warn',
          blocked: false,
        }],
      }),
    })
    expect(ctrl1.getToastsSnapshot()).toHaveLength(1)
    ctrl1.dispose()

    // Reloaded controller reads persisted dedupe from localStorage: zero duplicate popup
    const ctrl2 = new ProactiveAlertsController({
      getConfig: () => resolveAlertsConfig(undefined),
      formatAlert: alert => formatProactiveAlertCopy(alert, tZh),
      now: () => now,
      fetchAlerts: async () => payload,
    })
    ctrl2.ingestStatsPayload(payload)
    expect(ctrl2.getToastsSnapshot()).toHaveLength(0)

    // Escalating to exceeded still fires once, then mute-today silences subsequent budget alerts today
    ctrl2.ingestStatsPayload({
      ...payload,
      budget: budgetPayload({
        providers: [{
          provider: 'openrouter',
          displayName: 'OpenRouter',
          warnRatio: 0.8,
          hardBlock: false,
          excludedFromCost: false,
          periods: [{ period: 'daily', key: '2026-12-18', limit: 3, spent: 3.1, ratio: 1.03, level: 'exceeded' }],
          overall: 'exceeded',
          blocked: false,
        }],
      }),
    })
    expect(ctrl2.getToastsSnapshot()).toHaveLength(1)
    const uid = ctrl2.getToastsSnapshot()[0]!.uid
    ctrl2.muteToday('budget', uid)
    expect(ctrl2.getToastsSnapshot()).toHaveLength(0)

    // Even a new global budget exceedance today stays silent while muted
    ctrl2.ingestStatsPayload({
      ...payload,
      budget: budgetPayload({
        periods: [{ period: 'daily', key: '2026-12-18', limit: 10, spent: 11, ratio: 1.1, level: 'exceeded' }],
        overall: 'exceeded',
      }),
    })
    expect(ctrl2.getToastsSnapshot()).toHaveLength(0)
    ctrl2.dispose()
  })

  it('routes background OS Notification when hidden + opt-in enabled, focuses on click, and degrades safely when denied or unsupported', () => {
    const now = bjEpochMs(2026, 12, 18, 8, 50)
    const instances: Array<{
      title: string
      options: NotificationOptions | undefined
      onclick: ((this: Notification, ev: Event) => unknown) | null
      close: ReturnType<typeof vi.fn>
    }> = []

    const createNotifCtor = (permission: NotificationPermission): NotificationConstructorLike =>
      class FakeNotification {
        static readonly permission = permission
        onclick: ((this: Notification, ev: Event) => unknown) | null = null
        close = vi.fn()
        constructor(title: string, options?: NotificationOptions) {
          instances.push({ title, options, onclick: null, close: this.close })
          const idx = instances.length - 1
          Object.defineProperty(this, 'onclick', {
            get: () => instances[idx]!.onclick,
            set: fn => { instances[idx]!.onclick = fn },
          })
        }
      }

    const focusSpy = vi.spyOn(window, 'focus').mockImplementation(() => {})
    const onOpenBudgetSettings = vi.fn()

    // Case 1: denied / unsupported -> silent graceful fallback, zero throws
    const deniedCtrl = new ProactiveAlertsController({
      getConfig: () => resolveAlertsConfig({ osNotification: true }),
      formatAlert: alert => formatProactiveAlertCopy(alert, tZh),
      now: () => now,
      isDocumentHidden: () => true,
      getNotificationConstructor: () => createNotifCtor('denied'),
      ledger: new AlertsLedgerStore({ getItem: () => null, setItem: () => {} }),
    })
    deniedCtrl.ingestStatsPayload({ scope: 'alerts', asOf: now, peakSchedules: [deepSeekSchedule()] })
    expect(instances).toHaveLength(0)
    expect(deniedCtrl.getToastsSnapshot()).toHaveLength(0)
    deniedCtrl.dispose()

    // Case 2: granted + hidden + osNotification true -> minimal OS Notification, click focuses & routes
    const grantedCtrl = new ProactiveAlertsController({
      getConfig: () => resolveAlertsConfig({ osNotification: true }),
      formatAlert: alert => formatProactiveAlertCopy(alert, tZh),
      now: () => now,
      isDocumentHidden: () => true,
      getNotificationConstructor: () => createNotifCtor('granted'),
      onOpenBudgetSettings,
      ledger: new AlertsLedgerStore({ getItem: () => null, setItem: () => {} }),
    })
    grantedCtrl.ingestStatsPayload({
      scope: 'alerts',
      asOf: now,
      peakSchedules: [],
      budget: budgetPayload(),
    })
    expect(grantedCtrl.getToastsSnapshot()).toHaveLength(0)
    expect(instances).toHaveLength(1)
    expect(instances[0]!.title).toBe('OpenRouter 日预算已达 82%')
    expect(instances[0]!.options?.body).toBe('$2.46 / $3.00')

    instances[0]!.onclick?.call({} as Notification, new Event('click'))
    expect(focusSpy).toHaveBeenCalledTimes(1)
    expect(onOpenBudgetSettings).toHaveBeenCalledTimes(1)
    expect(instances[0]!.close).toHaveBeenCalledTimes(1)
    grantedCtrl.dispose()
  })

  it('wakes up via local clock timer for peak transitions and tears down cleanly with zero leaked timers', async () => {
    vi.useFakeTimers()
    let now = bjEpochMs(2026, 12, 18, 8, 45) // 15 min before 09:00 peak
    vi.setSystemTime(now)
    const baselineTimers = vi.getTimerCount()

    // Use in-memory storage so jsdom's StorageImpl.setItem synthetic 0ms storage-event
    // timer does not mask controller timer accounting.
    const memory = new Map<string, string>()
    const controller = new ProactiveAlertsController({
      getConfig: () => resolveAlertsConfig({ peak: { leadMinutes: 10 } }),
      formatAlert: alert => formatProactiveAlertCopy(alert, tZh),
      now: () => now,
      fetchAlerts: async () => ({ scope: 'alerts', asOf: now, peakSchedules: [deepSeekSchedule()] }),
      ledger: new AlertsLedgerStore({
        getItem: key => memory.get(key) ?? null,
        setItem: (key, val) => { memory.set(key, val) },
      }),
    })

    controller.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(controller.getToastsSnapshot()).toHaveLength(0)
    expect(vi.getTimerCount() - baselineTimers).toBe(1)

    // Advance 5 minutes -> hits 08:50:00 (10m before 09:00 peak)
    now += 5 * 60_000
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(controller.getToastsSnapshot()).toHaveLength(1)
    expect(controller.getToastsSnapshot()[0]!.alert.kind).toBe('peak-upcoming')
    // Active toast timer (5.5s) + next peak-wake timer (capped slice toward 12:00 off-peak)
    expect(vi.getTimerCount() - baselineTimers).toBe(2)

    controller.dispose()
    expect(controller.getToastsSnapshot()).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(baselineTimers)

    // Flat-rate users (empty peakSchedules) keep zero idle wakeup timers
    const flatCtrl = new ProactiveAlertsController({
      getConfig: () => resolveAlertsConfig(undefined),
      formatAlert: alert => formatProactiveAlertCopy(alert, tZh),
      now: () => now,
      fetchAlerts: async () => ({ scope: 'alerts', asOf: now, peakSchedules: [] }),
    })
    flatCtrl.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(baselineTimers)
    flatCtrl.dispose()
  })

  it('lifts bottom offset clear of docked composer card and fits inside 390px narrow viewports', () => {
    const prevInnerWidth = window.innerWidth
    const prevInnerHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 844 })

    const composer = document.createElement('div')
    composer.setAttribute('data-composer-card', '')
    composer.getBoundingClientRect = () => ({
      left: 8,
      right: 382,
      top: 700,
      bottom: 836,
      width: 374,
      height: 136,
      x: 8,
      y: 700,
      toJSON: () => ({}),
    })
    document.body.appendChild(composer)

    try {
      render(
        <ProactiveAlertToastStack
          toasts={[{
            uid: 1,
            durationMs: 5500,
            paused: false,
            alert: {
              kind: 'peak-upcoming',
              dedupeKey: 'peak:upcoming:deepseek:2026-12-18:09:00:x2',
              cycleKey: '2026-12-18',
              category: 'peak',
              severity: 'warning',
              brandKey: 'deepseek',
              brandLabel: 'DeepSeek',
              multiplier: 2,
              leadMinutes: 10,
              remainingMinutes: 10,
              windowStartMinute: 540,
              windowEndMinute: 720,
              transitionAtMs: 0,
            },
          }]}
          onClose={() => {}}
          onMuteToday={() => {}}
          onAction={() => {}}
          onPause={() => {}}
          onResume={() => {}}
          t={tZh}
        />,
      )
      const stack = document.body.querySelector<HTMLElement>('[data-proactive-alert-stack="true"]')!
      // 844 - 700 + 12 = 156px clears the composer cleanly
      expect(stack.style.bottom).toBe('156px')
    } finally {
      composer.remove()
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevInnerWidth })
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: prevInnerHeight })
    }
  })
})

describe('TokenUsageCard alerts section & Cordis client teardown', () => {
  it('renders a compact alerts summary row opening a secondary dialog that saves immediately and unsets on revert', async () => {
    let snapshot: CardFormTargetSnapshot<SectionValue> = {
      status: 'ready',
      writable: true,
      value: {},
      base: {},
      user: undefined,
    }
    const listeners = new Set<() => void>()
    const set = vi.fn(async (field: string, value: unknown) => {
      snapshot = {
        ...snapshot,
        user: { ...(snapshot.user as Record<string, unknown> | undefined), [field]: value },
        value: { ...snapshot.value, [field]: value },
      }
      for (const l of listeners) l()
      return true
    })
    const unset = vi.fn(async (field: string) => {
      const nextUser = { ...(snapshot.user as Record<string, unknown> | undefined) }
      delete nextUser[field]
      const nextValue = { ...(snapshot.value as Record<string, unknown> | undefined) }
      delete nextValue[field]
      snapshot = {
        ...snapshot,
        user: Object.keys(nextUser).length > 0 ? nextUser : undefined,
        value: nextValue as SectionValue,
      }
      for (const l of listeners) l()
      return true
    })
    const target: CardFormTarget<SectionValue> = {
      getSnapshot: () => snapshot,
      subscribe: (l) => { listeners.add(l); return () => { listeners.delete(l) } },
      set,
      unset,
    }

    const form = new CardForm(target)
    const store = form.bind()
    const actions = form.actions()
    const onAlertsChanged = vi.fn()
    window.addEventListener('token-usage:alerts-config-changed', onAlertsChanged)

    const origShowModal = HTMLDialogElement.prototype.showModal
    const origClose = HTMLDialogElement.prototype.close
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) { this.open = true }
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
      this.open = false
      this.dispatchEvent(new Event('close'))
    }

    try {
      function CardHarness(): React.ReactNode {
        const snap = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
        return (
          <TokenUsageCard
            view="page"
            t={tZh}
            useTokenUsageCard={selector => selector(snap)}
            {...actions}
            pickDirectory={async () => null}
          />
        )
      }
      render(<CardHarness />)

      const section = document.querySelector('[data-alerts-section="true"]')!
      expect(section).not.toBeNull()
      // Outer card collapses to a single summary row with a HoverHint '?' badge
      expect(section.querySelectorAll('[role="note"]').length).toBe(1)
      expect(document.querySelector('[data-alerts-summary="true"]')!.textContent).toContain('已开启 3/3 项 · 应用内提示')
      expect(document.querySelector('[data-alerts-dialog="true"]')).toBeNull()

      // Open secondary management dialog
      fireEvent.click(document.querySelector('[data-alerts-manage]')!)
      const dialog = document.querySelector('[data-alerts-dialog="true"]')!
      expect(dialog).not.toBeNull()
      // Initial focus lands on Close rather than the title's AlertHint badge so
      // the HoverHint tooltip does not auto-open when entering the dialog.
      expect(document.activeElement).toBe(within(dialog as HTMLElement).getByRole('button', { name: tZh('card.alerts.close') }))
      expect(screen.queryByRole('tooltip')).toBeNull()
      // Verbose explanations live inside hover '?' badges rather than inline paragraphs
      expect(dialog.querySelectorAll('[role="note"]').length).toBe(5)
      expect(dialog.textContent).not.toContain(tZh('card.alerts.hint'))

      const osToggle = within(dialog as HTMLElement).getByRole('switch', { name: tZh('card.alerts.osNotification.label') })
      expect(osToggle.getAttribute('aria-checked')).toBe('false')
      fireEvent.click(osToggle)
      // jsdom has no Notification API -> surfaces unsupported status hint cleanly
      expect(dialog.textContent).toContain(tZh('card.alerts.osNotification.unsupported'))

      // MenuSelect for lead minutes defaults to 10 分钟 and switches to 15 分钟
      const leadTrigger = within(dialog as HTMLElement).getByLabelText(tZh('card.alerts.peak.lead.label'))
      expect(leadTrigger.textContent).toBe('10 分钟')
      fireEvent.click(leadTrigger)
      fireEvent.click(within(dialog as HTMLElement).getByRole('option', { name: '15 分钟' }))

      // Save inside the dialog persists immediately without requiring outer card Save
      fireEvent.click(within(dialog as HTMLElement).getByRole('button', { name: tZh('card.alerts.save') }))
      await waitFor(() => {
        expect(set).toHaveBeenCalledWith('alerts', {
          enabled: true,
          inAppToast: true,
          osNotification: true,
          peak: { enabled: true, leadMinutes: 15, notifyOffPeak: true },
          budget: { enabled: true },
          contextAnomaly: { enabled: true },
        })
      })
      await waitFor(() => {
        expect(document.querySelector('[data-alerts-dialog="true"]')).toBeNull()
      })
      expect(onAlertsChanged).toHaveBeenCalledTimes(1)
      expect(document.querySelector('[data-alerts-summary="true"]')!.textContent).toContain('已开启 3/3 项 · 应用内提示 · 系统通知')

      // Re-open, toggle one rule off and cancel -> leaves saved config untouched
      fireEvent.click(document.querySelector('[data-alerts-manage]')!)
      const dialogCancel = document.querySelector('[data-alerts-dialog="true"]') as HTMLElement
      fireEvent.click(within(dialogCancel).getByRole('switch', { name: tZh('card.alerts.budget.enabled.label') }))
      fireEvent.click(within(dialogCancel).getByRole('button', { name: tZh('card.alerts.cancel') }))
      expect(document.querySelector('[data-alerts-dialog="true"]')).toBeNull()
      expect(set).toHaveBeenCalledTimes(1)

      // Re-open, revert both back to defaults and save -> calls unset('alerts') cleanly
      fireEvent.click(document.querySelector('[data-alerts-manage]')!)
      const dialogRevert = document.querySelector('[data-alerts-dialog="true"]') as HTMLElement
      fireEvent.click(within(dialogRevert).getByRole('switch', { name: tZh('card.alerts.osNotification.label') }))
      fireEvent.click(within(dialogRevert).getByLabelText(tZh('card.alerts.peak.lead.label')))
      fireEvent.click(within(dialogRevert).getByRole('option', { name: '10 分钟' }))
      fireEvent.click(within(dialogRevert).getByRole('button', { name: tZh('card.alerts.save') }))
      await waitFor(() => {
        expect(unset).toHaveBeenCalledWith('alerts')
      })
      expect(document.querySelector('[data-alerts-summary="true"]')!.textContent).toContain('已开启 3/3 项 · 应用内提示')
    } finally {
      HTMLDialogElement.prototype.showModal = origShowModal
      HTMLDialogElement.prototype.close = origClose
      window.removeEventListener('token-usage:alerts-config-changed', onAlertsChanged)
    }
  })

  it('registers proactive alerts in shell.overlay and disposes effects cleanly on Cordis unload', async () => {
    class MockSlots extends Service {
      readonly entries: Array<{
        name: string
        id?: string
        inject?: () => Record<string, unknown>
        dispose: ReturnType<typeof vi.fn>
      }> = []
      constructor(ctx: Context) { super(ctx, 'slots') }
      inject(_name: string, cb: () => (() => void)) {
        const dispose = cb()
        this.ctx.effect(() => dispose)
        return () => { dispose?.() }
      }
      register(decl: { name: string; id?: string; inject?: () => Record<string, unknown> }) {
        const dispose = vi.fn()
        this.entries.push({ ...decl, dispose })
        return dispose
      }
    }
    class MockSimple extends Service {
      constructor(ctx: Context, name: string, methods: Record<string, unknown> = {}) {
        super(ctx, name)
        Object.assign(this, methods)
      }
    }

    const ctx = new Context()
    const slots = new MockSlots(ctx)
    new MockSimple(ctx, 'locale', { register: () => () => {}, bind: () => (k: string) => k })
    new MockSimple(ctx, 'sessions', { list: { getSnapshot: () => ({ byId: {} }) } })
    new MockSimple(ctx, 'uiWorkspace', { pickDirectory: async () => null })
    new MockSimple(ctx, 'connection')
    new MockSimple(ctx, 'remote')
    new MockSimple(ctx, 'workspaces', { list: { getSnapshot: () => ({ items: [] }) } })

    const alertsListeners = new Set<() => void>()
    let liveAlerts: Record<string, unknown> | undefined = { enabled: true }
    await ctx.plugin(client as never, {
      alerts: {
        get: () => liveAlerts,
        subscribe: (fn: () => void) => { alertsListeners.add(fn); return () => { alertsListeners.delete(fn) } },
      },
    })

    const overlayEntry = slots.entries.find(e => e.name === 'shell.overlay' && e.id === 'token-usage-proactive-alerts')
    expect(overlayEntry).toBeDefined()
    const injected = overlayEntry!.inject?.() as { controller: ProactiveAlertsController } | undefined
    expect(injected?.controller).toBeInstanceOf(ProactiveAlertsController)
    injected!.controller.start()
    expect(alertsListeners.size).toBe(1)

    liveAlerts = { enabled: false }
    ctx.registry.delete(client as never)
    await waitFor(() => {
      expect(overlayEntry!.dispose).toHaveBeenCalled()
      expect(alertsListeners.size).toBe(0)
    })
  })
})

describe('v0.5.4 proactive alerts closed-loop enhancements', () => {
  it('sends preview test alerts (in-app + optional OS) from dialog without polluting ledger', () => {
    const now = bjEpochMs(2026, 12, 18, 10, 0)
    const osInstances: Array<{ title: string; options: NotificationOptions | undefined }> = []
    class FakeNotif {
      static readonly permission: NotificationPermission = 'granted'
      onclick: ((this: Notification, ev: Event) => unknown) | null = null
      close = vi.fn()
      constructor(title: string, options?: NotificationOptions) {
        osInstances.push({ title, options })
      }
    }

    const origShowModal = HTMLDialogElement.prototype.showModal
    const origClose = HTMLDialogElement.prototype.close
    const origNotif = (window as unknown as { Notification?: unknown }).Notification
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) { this.open = true }
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
      this.open = false
      this.dispatchEvent(new Event('close'))
    }
    ;(window as unknown as { Notification?: unknown }).Notification = FakeNotif

    const controller = new ProactiveAlertsController({
      getConfig: () => resolveAlertsConfig({ osNotification: true }),
      formatAlert: alert => formatProactiveAlertCopy(alert, tZh),
      formatTestAlert: () => ({ title: tZh('alerts.test.title'), meta: tZh('alerts.test.meta') }),
      now: () => now,
      getNotificationConstructor: () => FakeNotif,
      fetchAlerts: async () => ({ scope: 'alerts', asOf: now, peakSchedules: [] }),
    })

    try {
      render(
        <>
          <ProactiveAlertHost controller={controller} t={tZh} />
          <ProactiveAlertsDialog
            alerts={resolveAlertsConfig({ osNotification: true })}
            locked
            readOnly
            onSave={async () => true}
            onClose={() => {}}
            t={tZh}
          />
        </>,
      )

      const testBtn = document.querySelector<HTMLButtonElement>('[data-alerts-test-btn="true"]')!
      expect(testBtn).not.toBeNull()
      // Even in readOnly/locked mode users can preview reminders safely
      expect(testBtn.disabled).toBe(false)

      fireEvent.click(testBtn)

      expect(document.body.querySelector('[data-test-toast="true"]')?.textContent).toContain(tZh('alerts.test.title'))
      // Preview toast hides Mute today so it cannot mutate ledger state
      expect(document.body.querySelector('[data-test-toast="true"] [data-alert-mute="true"]')).toBeNull()
      expect(osInstances).toHaveLength(1)
      expect(document.querySelector('[data-alerts-test-feedback="true"]')?.textContent).toBe(tZh('card.alerts.test.sentBoth'))
      expect(window.localStorage.getItem(ALERTS_LEDGER_STORAGE_KEY)).toBeNull()
    } finally {
      controller.dispose()
      HTMLDialogElement.prototype.showModal = origShowModal
      HTMLDialogElement.prototype.close = origClose
      ;(window as unknown as { Notification?: unknown }).Notification = origNotif
    }
  })

  it('displays today muted categories in dialog and clears all via one-click unmute', () => {
    const ledger = new AlertsLedgerStore(window.localStorage)
    const now = Date.now()
    ledger.muteToday('peak', now)
    ledger.muteToday('budget', now)

    const onMuteChanged = vi.fn()
    window.addEventListener(ALERTS_MUTE_CHANGED_EVENT, onMuteChanged)
    const origShowModal = HTMLDialogElement.prototype.showModal
    const origClose = HTMLDialogElement.prototype.close
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) { this.open = true }
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
      this.open = false
      this.dispatchEvent(new Event('close'))
    }

    try {
      render(
        <ProactiveAlertsDialog
          alerts={resolveAlertsConfig(undefined)}
          locked={false}
          readOnly={false}
          onSave={async () => true}
          onClose={() => {}}
          t={tZh}
        />,
      )

      const banner = document.querySelector('[data-alerts-muted-banner="true"]')!
      expect(banner).not.toBeNull()
      expect(banner.textContent).toContain('峰谷切换')
      expect(banner.textContent).toContain('消费预算')

      fireEvent.click(banner.querySelector<HTMLButtonElement>('[data-alerts-unmute-all="true"]')!)
      expect(document.querySelector('[data-alerts-muted-banner="true"]')).toBeNull()
      expect(onMuteChanged).toHaveBeenCalledTimes(1)
      expect(new AlertsLedgerStore(window.localStorage).listMutedToday(now)).toEqual([])
    } finally {
      HTMLDialogElement.prototype.showModal = origShowModal
      HTMLDialogElement.prototype.close = origClose
      window.removeEventListener(ALERTS_MUTE_CHANGED_EVENT, onMuteChanged)
    }
  })

  it('clears only the disabled category toast on single-rule toggle off', () => {
    const now = bjEpochMs(2026, 12, 18, 8, 50)
    let config = resolveAlertsConfig(undefined)
    let configListener: (() => void) | undefined

    const controller = new ProactiveAlertsController({
      getConfig: () => config,
      subscribeConfig: (cb) => { configListener = cb; return () => { configListener = undefined } },
      formatAlert: alert => formatProactiveAlertCopy(alert, tZh),
      now: () => now,
      fetchAlerts: async () => ({ scope: 'alerts', asOf: now, peakSchedules: [] }),
    })

    controller.start()
    controller.ingestStatsPayload({
      scope: 'alerts',
      asOf: now,
      peakSchedules: [deepSeekSchedule()],
      budget: budgetPayload(),
    })
    expect(controller.getToastsSnapshot().map(item => item.alert.category).sort()).toEqual(['budget', 'peak'])

    // Disable only `peak` -> peak toast vanishes immediately, budget toast remains
    config = resolveAlertsConfig({ peak: { enabled: false } })
    configListener?.()
    expect(controller.getToastsSnapshot().map(item => item.alert.category)).toEqual(['budget'])

    controller.dispose()
  })

  it('detects contextAnomaly from fields=alerts in background, refreshes on chip request growth, and passes sessionId on action', async () => {
    const now = bjEpochMs(2026, 12, 18, 10, 0)
    const onOpenContextHealth = vi.fn()
    const fetchAlerts = vi.fn(async () => ({
      scope: 'alerts' as const,
      asOf: now,
      peakSchedules: [],
      contextAnomaly: {
        dedupeKey: 'context:cache-collapse:sess-bg:3000',
        cycleKey: '2026-12-18',
        sessionId: 'sess-bg',
        consecutiveTurns: 3,
        avgHitRatePct: 8,
        baselineHitRatePct: 82,
        promptTokens: 20_000,
        model: 'claude-sonnet-4',
      },
    }))

    const decoded = decodeAlertsStats(await fetchAlerts())
    expect(decoded.contextAnomaly?.sessionId).toBe('sess-bg')
    expect(() => decodeAlertsStats({ scope: 'alerts', asOf: now, peakSchedules: [], contextAnomaly: { bad: true } })).toThrow(/contextAnomaly/)

    const controller = new ProactiveAlertsController({
      getConfig: () => resolveAlertsConfig(undefined),
      getActiveSessionId: () => 'sess-bg',
      formatAlert: alert => formatProactiveAlertCopy(alert, tZh),
      onOpenContextHealth,
      now: () => now,
      fetchAlerts,
    })

    controller.start()
    await waitFor(() => {
      expect(controller.getToastsSnapshot()).toHaveLength(1)
    })
    const toast = controller.getToastsSnapshot()[0]!
    expect(toast.alert.kind).toBe('cache-collapse')
    controller.triggerToastAction(toast.uid)
    expect(onOpenContextHealth).toHaveBeenCalledWith('sess-bg')

    // Chip growth triggers a fresh lightweight fields=alerts check on the active session
    const callsBefore = fetchAlerts.mock.calls.length
    controller.ingestStatsPayload({
      scope: 'session',
      sessionIds: ['sess-bg'],
      total: { requests: 4, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      totalCost: 0,
      unpricedModels: [],
      costState: 'ready',
      currency: 'USD',
      usdExchangeRate: 7,
    })
    controller.ingestStatsPayload({
      scope: 'session',
      sessionIds: ['sess-bg'],
      total: { requests: 5, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      totalCost: 0,
      unpricedModels: [],
      costState: 'ready',
      currency: 'USD',
      usdExchangeRate: 7,
    })
    await waitFor(() => {
      expect(fetchAlerts.mock.calls.length).toBeGreaterThan(callsBefore)
    })
    controller.dispose()
  })

  it('rebinds ResizeObserver via MutationObserver when composer DOM node is replaced', async () => {
    const prevInnerWidth = window.innerWidth
    const prevInnerHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 844 })

    const makeComposer = (top: number): HTMLDivElement => {
      const el = document.createElement('div')
      el.setAttribute('data-composer-card', '')
      el.getBoundingClientRect = () => ({
        left: 8, right: 382, top, bottom: 836, width: 374, height: 836 - top, x: 8, y: top, toJSON: () => ({}),
      })
      return el
    }

    const first = makeComposer(720)
    document.body.appendChild(first)

    try {
      render(
        <ProactiveAlertToastStack
          toasts={[{
            uid: 1,
            durationMs: 5500,
            paused: false,
            alert: {
              kind: 'peak-upcoming',
              dedupeKey: 'k-rebind',
              cycleKey: '2026-12-18',
              category: 'peak',
              severity: 'warning',
              brandKey: 'deepseek',
              brandLabel: 'DeepSeek',
              multiplier: 2,
              leadMinutes: 10,
              remainingMinutes: 10,
              windowStartMinute: 540,
              windowEndMinute: 720,
              transitionAtMs: 0,
            },
          }]}
          onClose={() => {}}
          onMuteToday={() => {}}
          onAction={() => {}}
          onPause={() => {}}
          onResume={() => {}}
          t={tZh}
        />,
      )
      const stack = document.body.querySelector<HTMLElement>('[data-proactive-alert-stack="true"]')!
      expect(stack.style.bottom).toBe('136px') // 844 - 720 + 12

      // Swap composer DOM node with a taller one -> MutationObserver triggers rebind & clearance recompute
      const second = makeComposer(660)
      first.replaceWith(second)
      await waitFor(() => {
        expect(stack.style.bottom).toBe('196px') // 844 - 660 + 12
      })
      second.remove()
    } finally {
      first.remove()
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevInnerWidth })
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: prevInnerHeight })
    }
  })

  it('syncs cross-tab storage mute events and re-checks localStorage before sending OS notifications', () => {
    const now = bjEpochMs(2026, 12, 18, 8, 50)
    const osInstances: string[] = []
    class FakeNotif {
      static readonly permission: NotificationPermission = 'granted'
      onclick: ((this: Notification, ev: Event) => unknown) | null = null
      close = vi.fn()
      constructor(title: string) { osInstances.push(title) }
    }

    const controller = new ProactiveAlertsController({
      getConfig: () => resolveAlertsConfig({ osNotification: true }),
      formatAlert: alert => formatProactiveAlertCopy(alert, tZh),
      now: () => now,
      isDocumentHidden: () => true,
      getNotificationConstructor: () => FakeNotif,
      fetchAlerts: async () => ({ scope: 'alerts', asOf: now, peakSchedules: [] }),
    })
    controller.start()

    // Another tab already persisted the dedupe key before this tab dispatches OS notification
    const siblingLedger = new AlertsLedgerStore(window.localStorage)
    siblingLedger.markDeduped('peak:upcoming:deepseek:2026-12-18:09:00:x2', '2026-12-18', now)
    controller.ingestStatsPayload({ scope: 'alerts', asOf: now, peakSchedules: [deepSeekSchedule()] })
    expect(osInstances).toHaveLength(0)

    // Cross-tab storage event clears matching foreground toast when sibling mutes category
    controller.dispose()

    const fgCtrl = new ProactiveAlertsController({
      getConfig: () => resolveAlertsConfig(undefined),
      formatAlert: alert => formatProactiveAlertCopy(alert, tZh),
      now: () => now,
      isDocumentHidden: () => false,
      fetchAlerts: async () => ({ scope: 'alerts', asOf: now, peakSchedules: [] }),
    })
    fgCtrl.start()
    fgCtrl.ingestStatsPayload({ scope: 'alerts', asOf: now, peakSchedules: [], budget: budgetPayload() })
    expect(fgCtrl.getToastsSnapshot()).toHaveLength(1)

    const otherTab = new AlertsLedgerStore(window.localStorage)
    otherTab.muteToday('budget', now)
    window.dispatchEvent(new StorageEvent('storage', {
      key: ALERTS_LEDGER_STORAGE_KEY,
      newValue: window.localStorage.getItem(ALERTS_LEDGER_STORAGE_KEY),
    }))
    expect(fgCtrl.getToastsSnapshot()).toHaveLength(0)
    fgCtrl.dispose()
  })

  it('routes onOpenContextHealth to target session when different, or context overview tab otherwise', async () => {
    const openSession = vi.fn()
    const selectPanel = vi.fn()
    class MockSlots extends Service {
      readonly entries: Array<{ name: string; id?: string; inject?: () => Record<string, unknown>; dispose: ReturnType<typeof vi.fn> }> = []
      constructor(ctx: Context) { super(ctx, 'slots') }
      inject(_name: string, cb: () => (() => void)) {
        const dispose = cb()
        this.ctx.effect(() => dispose)
        return () => { dispose?.() }
      }
      register(decl: { name: string; id?: string; inject?: () => Record<string, unknown> }) {
        const dispose = vi.fn()
        this.entries.push({ ...decl, dispose })
        return dispose
      }
    }
    class MockSimple extends Service {
      constructor(ctx: Context, name: string, methods: Record<string, unknown> = {}) {
        super(ctx, name)
        Object.assign(this, methods)
      }
    }

    updateUiPrefs({ pageView: 'usage' })
    const ctx = new Context()
    const slots = new MockSlots(ctx)
    new MockSimple(ctx, 'locale', { register: () => () => {}, bind: () => (k: string) => k })
    new MockSimple(ctx, 'sessions', {
      list: { getSnapshot: () => ({ current: 'sess-current', byId: { 'sess-current': { id: 'sess-current' }, 'sess-other': { id: 'sess-other' } } }) },
    })
    new MockSimple(ctx, 'uiWorkspace', { openSession, pickDirectory: async () => null })
    new MockSimple(ctx, 'layout', { selectPanel })
    new MockSimple(ctx, 'connection')
    new MockSimple(ctx, 'remote')
    new MockSimple(ctx, 'workspaces', { list: { getSnapshot: () => ({ phase: 'ready', items: [{ sessionIds: ['sess-current', 'sess-other'] }] }) } })

    await ctx.plugin(client as never, {
      alerts: { get: () => ({ enabled: true }), subscribe: () => () => {} },
      contextHealthEnabled: { get: () => true, subscribe: () => () => {} },
    })

    const overlayEntry = slots.entries.find(e => e.name === 'shell.overlay' && e.id === 'token-usage-proactive-alerts')!
    const injected = overlayEntry.inject!() as { controller: ProactiveAlertsController }
    const ctrl = injected.controller

    // Different listed session -> jump straight to that session & return to conversation
    ctrl.ingestStatsPayload({
      scope: 'alerts',
      asOf: Date.now(),
      peakSchedules: [],
      contextAnomaly: {
        dedupeKey: 'k-other',
        cycleKey: '2026-12-18',
        sessionId: 'sess-other',
        consecutiveTurns: 3,
        avgHitRatePct: 5,
        baselineHitRatePct: 80,
        promptTokens: 20_000,
        model: 'claude-sonnet-4',
      },
    })
    ctrl.triggerToastAction(ctrl.getToastsSnapshot()[0]!.uid)
    expect(openSession).toHaveBeenCalledWith('sess-other')
    expect(selectPanel).toHaveBeenCalledWith(null)

    // Current session -> open global dashboard on context health tab
    ctrl.ingestStatsPayload({
      scope: 'alerts',
      asOf: Date.now(),
      peakSchedules: [],
      contextAnomaly: {
        dedupeKey: 'k-current',
        cycleKey: '2026-12-18',
        sessionId: 'sess-current',
        consecutiveTurns: 3,
        avgHitRatePct: 5,
        baselineHitRatePct: 80,
        promptTokens: 20_000,
        model: 'claude-sonnet-4',
      },
    })
    ctrl.triggerToastAction(ctrl.getToastsSnapshot()[0]!.uid)
    expect(selectPanel).toHaveBeenCalledWith('token-usage')
    expect(loadUiPrefs().pageView).toBe('context')

    ctx.registry.delete(client as never)
  })
})
