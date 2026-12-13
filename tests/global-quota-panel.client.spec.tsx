/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Tooltip: ({ children }: { children: ReactElement }) => children,
  Toast: ({ text }: { text: string }) => <div>{text}</div>,
  IconWarningOutlineRegular: () => null,
  Switch: ({ checked, label, disabled, onChange }: {
    checked: boolean
    label: string
    disabled?: boolean
    onChange: (next: boolean) => void
  }) => (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    />
  ),
}))

import { clearGlobalQuotaCache, GlobalQuotaPanel } from '../src/client/GlobalQuotaPanel.tsx'
import { TokenUsageSection } from '../src/client/TokenUsageSection.tsx'
import { zh } from '../src/client/locales.ts'
import { QUOTAS_PATH, STATS_PATH, type QuotaOverviewPayload, type UsageSummary } from '../src/wire.ts'

const t = ((key: string, params?: Record<string, unknown>) => {
  const template = (zh as Record<string, string>)[key] ?? key
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/gu, (_, name: string) => String(params[name] ?? `{${name}}`))
}) as unknown as TranslateNS<'token-usage'>

const EMPTY_SUMMARY: UsageSummary = {
  dataDir: '/tmp/token-usage',
  total: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  totalCost: 0,
  costState: 'ready',
  currency: 'cny',
  byModel: [],
  byDay: [],
  byHour: [],
  pricing: {},
}

const SAMPLE_OVERVIEW: QuotaOverviewPayload = {
  status: 'ok',
  fetchedAt: 1_700_000_000_000,
  intervalSec: 60,
  items: [
    {
      status: 'ok',
      provider: 'zai-coding-cn',
      providerName: '智谱 Coding',
      adapterId: 'zhipu',
      fetchedAt: 1_700_000_000_000,
      intervalSec: 60,
      planTier: 'Pro',
      windows: [
        { tier: 'five_hour', usedPercent: 24, resetAt: Date.now() + 3_600_000 },
        { tier: 'weekly', usedPercent: 42, resetAt: Date.now() + 86_400_000 },
      ],
    },
    {
      status: 'ok',
      provider: 'deepseek-account',
      providerName: 'DeepSeek Account',
      adapterId: 'deepseek-account',
      fetchedAt: 1_700_000_000_000,
      intervalSec: 60,
      windows: [
        { tier: 'balance', remainingValue: 118.4, unit: 'cny', balanceKind: 'recharge' },
        { tier: 'balance', remainingValue: 24.4, unit: 'cny', balanceKind: 'bonus' },
      ],
    },
    {
      status: 'ok',
      provider: 'magpie',
      providerName: 'Magpie Gateway',
      adapterId: 'magpie',
      fetchedAt: 1_700_000_000_000,
      intervalSec: 60,
      mergedProviders: ['magpie-responses'],
      windows: [
        { tier: 'five_hour', usedPercent: 30, card: 'Claude · Max' },
        { tier: 'five_hour', usedPercent: 10, card: 'Codex · Plus' },
      ],
    },
    {
      status: 'error',
      provider: 'openrouter',
      providerName: 'OpenRouter',
      adapterId: 'openrouter',
      fetchedAt: 1_700_000_000_000,
      intervalSec: 60,
      error: { kind: 'http', message: 'HTTP 502', reason: 'server-error', httpStatus: 502 },
    },
  ],
}

afterEach(() => {
  cleanup()
  clearGlobalQuotaCache()
  vi.restoreAllMocks()
})

describe('GlobalQuotaPanel', () => {
  it('renders plan, balance, multi-card gateway, and retryable error cards and supports refresh', async () => {
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url === `${QUOTAS_PATH}?refresh=1&provider=openrouter`) {
        return new Response(JSON.stringify({
          status: 'ok',
          fetchedAt: 1_700_000_005_000,
          intervalSec: 60,
          items: [{
            status: 'ok',
            provider: 'openrouter',
            providerName: 'OpenRouter',
            adapterId: 'openrouter',
            fetchedAt: 1_700_000_005_000,
            intervalSec: 60,
            windows: [{ tier: 'balance', remainingValue: 18.4, maxValue: 50, unit: 'usd' }],
          }],
        } satisfies QuotaOverviewPayload), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify(SAMPLE_OVERVIEW), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { container } = render(<GlobalQuotaPanel t={t} />)

    await screen.findByText('智谱 Coding')
    expect(screen.getByText('DeepSeek 账号')).toBeTruthy()
    expect(screen.getByText('Claude · Max')).toBeTruthy()
    expect(screen.getByText('Codex · Plus')).toBeTruthy()
    expect(screen.getByText('OpenRouter')).toBeTruthy()
    expect(screen.getByText('供应商服务暂时不可用（HTTP 502），请稍后重试。')).toBeTruthy()

    // Single-card retry updates OpenRouter in place without refetching all providers
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => {
      expect(container.querySelector('[data-quota-provider="openrouter"]')?.textContent).toContain('$18.40')
    })
    expect(fetchMock).toHaveBeenCalledWith(`${QUOTAS_PATH}?refresh=1&provider=openrouter`, expect.any(Object))

    // Refresh all hits ?refresh=1
    fireEvent.click(screen.getByRole('button', { name: '刷新全部' }))
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(`${QUOTAS_PATH}?refresh=1`, expect.any(Object))
    })
  })

  it('shows disabled state on 404 and empty state when no active subscriptions exist', async () => {
    const openPluginSettings = vi.fn()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('not found', { status: 404 })))
    const { unmount } = render(<GlobalQuotaPanel openPluginSettings={openPluginSettings} t={t} />)
    await screen.findByText(zh['globalQuota.disabled'])
    fireEvent.click(screen.getByRole('button', { name: zh['globalQuota.openPlugins'] }))
    expect(openPluginSettings).toHaveBeenCalledTimes(1)
    unmount()
    clearGlobalQuotaCache()

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      status: 'ok',
      fetchedAt: 1_700_000_000_000,
      intervalSec: 60,
      items: [],
    } satisfies QuotaOverviewPayload), { status: 200, headers: { 'content-type': 'application/json' } })))
    render(<GlobalQuotaPanel t={t} />)
    await screen.findByText(zh['globalQuota.empty'])
  })

  it('reuses fresh cached snapshot across remounts without re-fetching', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(SAMPLE_OVERVIEW), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)

    const first = render(<GlobalQuotaPanel t={t} />)
    await screen.findByText('智谱 Coding')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    first.unmount()

    // Re-entering within intervalSec renders immediately from cache with zero fetch
    render(<GlobalQuotaPanel t={t} />)
    expect(screen.getByText('智谱 Coding')).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('controls in-page polling and re-entry freshness via ephemeral refresh interval and stops polling on unmount', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(SAMPLE_OVERVIEW), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)

    const realSetInterval = globalThis.setInterval.bind(globalThis)
    const realClearInterval = globalThis.clearInterval.bind(globalThis)
    const scheduled: Array<{ fn: () => void; ms: number; cleared: boolean }> = []
    const scheduledHandles = new Set<object>()
    // Only intercept second-level component polling intervals; pass short
    // timers (e.g. Testing Library's 50ms waitFor polling) through untouched.
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (typeof fn === 'function' && (ms ?? 0) >= 1_000) {
        const entry = { fn: () => fn(...args), ms: ms ?? 0, cleared: false }
        scheduled.push(entry)
        scheduledHandles.add(entry)
        return entry as unknown as ReturnType<typeof setInterval>
      }
      return realSetInterval(fn, ms, ...args)
    }) as typeof setInterval)
    vi.spyOn(globalThis, 'clearInterval').mockImplementation(((id: unknown) => {
      if (id !== null && typeof id === 'object' && scheduledHandles.has(id)) {
        ;(id as { cleared: boolean }).cleared = true
        return
      }
      realClearInterval(id as ReturnType<typeof setInterval>)
    }) as typeof clearInterval)

    const view = render(<GlobalQuotaPanel t={t} />)
    await screen.findByText('智谱 Coding')
    expect(scheduled.at(-1)?.ms).toBe(60_000)

    // Switch interval to 30s
    fireEvent.click(screen.getByRole('button', { name: zh['globalQuota.interval.label'] }))
    fireEvent.click(screen.getByRole('option', { name: zh['globalQuota.interval.30s'] }))
    expect(scheduled.at(-1)?.ms).toBe(30_000)

    // Triggering the active 30s timer forces a refresh
    scheduled.at(-1)!.fn()
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(`${QUOTAS_PATH}?refresh=1`, expect.any(Object))
    })

    // Switching to manual-only clears the timer and suppresses re-entry auto-refresh even when old
    fireEvent.click(screen.getByRole('button', { name: zh['globalQuota.interval.label'] }))
    fireEvent.click(screen.getByRole('option', { name: zh['globalQuota.interval.off'] }))
    expect(scheduled.every(item => item.cleared)).toBe(true)

    const callsBeforeRemount = fetchMock.mock.calls.length
    view.unmount()

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_000)
    render(<GlobalQuotaPanel t={t} />)
    expect(screen.getByText('智谱 Coding')).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledTimes(callsBeforeRemount)
  })

  it('toggles provider cost inclusion directly on quota cards including merged gateway aliases', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(SAMPLE_OVERVIEW), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })))
    const onToggle = vi.fn(async () => true)

    const { container } = render(
      <GlobalQuotaPanel
        excludedCostProviders={['zai-coding-cn']}
        onToggleProviderCost={onToggle}
        t={t}
      />,
    )

    await screen.findByText('智谱 Coding')
    const zhipuCard = container.querySelector('[data-quota-provider="zai-coding-cn"]')!
    expect(zhipuCard.textContent).toContain(zh['providerCost.excludedBadge'])

    const zhipuSwitch = screen.getByRole('switch', { name: '智谱 Coding：计入费用' })
    expect(zhipuSwitch.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(zhipuSwitch)
    await waitFor(() => {
      expect(onToggle).toHaveBeenCalledWith('zai-coding-cn', true)
    })

    // Toggling a deduplicated Magpie card toggles both primary and merged alias routes
    const magpieSwitch = screen.getByRole('switch', { name: 'Magpie Gateway：计入费用' })
    expect(magpieSwitch.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(magpieSwitch)
    await waitFor(() => {
      expect(onToggle).toHaveBeenCalledWith('magpie', false)
      expect(onToggle).toHaveBeenCalledWith('magpie-responses', false)
    })
  })
})

describe('TokenUsageSection quota tab placement', () => {
  it('places Subscriptions tab to the right of Context Checkup and loads on demand', async () => {
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url.startsWith(STATS_PATH)) {
        return new Response(JSON.stringify(EMPTY_SUMMARY), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.startsWith(QUOTAS_PATH)) {
        return new Response(JSON.stringify(SAMPLE_OVERVIEW), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      throw new Error(`unexpected fetch ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const { container } = render(
      <TokenUsageSection t={t} variant="page" contextHealthEnabled />,
    )

    const tabs = await screen.findAllByRole('tab')
    expect(tabs.map(tab => tab.textContent)).toEqual([
      zh['nav.label'],
      zh['page.view.context'],
      zh['page.view.quota'],
    ])
    // Does not hit /token-usage/quotas until the Subscriptions tab is opened
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith(QUOTAS_PATH))).toBe(false)

    fireEvent.click(screen.getByRole('tab', { name: zh['page.view.quota'] }))
    await waitFor(() => {
      expect(container.querySelector('[data-page-view="quota"]')).not.toBeNull()
    })
    await screen.findByText('智谱 Coding')
  })
})
