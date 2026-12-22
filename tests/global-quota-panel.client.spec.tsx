/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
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
import type { CardFormTarget, CardFormTargetSnapshot } from '../src/client/card-form.ts'
import { mergeProvider, useQuotaOverview } from '../src/client/quota-overview.ts'
import { zh } from '../src/client/locales.ts'
import { QUOTAS_PATH, QUOTA_GLM_AUTO_REDEEM_PATH, STATS_PATH, type QuotaOverviewPayload, type UsageSummary } from '../src/wire.ts'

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
  currency: 'CNY',
  usdExchangeRate: 7,
  byModel: [],
  byDay: [],
  byHour: [],
  pricing: {},
}

const SAMPLE_OVERVIEW: Extract<QuotaOverviewPayload, { status: 'ok' }> = {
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

function overviewResponse(payload: QuotaOverviewPayload = SAMPLE_OVERVIEW): Response {
  return Response.json(payload)
}

afterEach(() => {
  cleanup()
  clearGlobalQuotaCache()
  vi.unstubAllGlobals()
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

  it('renders only the friendly copy for a quota error card, without the raw provider response', async () => {
    const raw = 'this plan\'s usage is told only to a sign-in on the Qwen AI platform: sign in in Qwen'
    const overview = {
      status: 'ok',
      fetchedAt: 1_700_000_000_000,
      intervalSec: 60,
      items: [{
        status: 'error',
        provider: 'magpie',
        providerName: 'Magpie',
        adapterId: 'magpie',
        fetchedAt: 1_700_000_000_000,
        intervalSec: 60,
        error: { kind: 'http', reason: 'provider-error', message: raw, providerCode: 1001 },
      }],
    } satisfies QuotaOverviewPayload
    vi.stubGlobal('fetch', vi.fn(async () => overviewResponse(overview)))
    const { container } = render(<GlobalQuotaPanel t={t} />)

    await screen.findByText(zh['quota.error.reason.providerError'])
    const card = container.querySelector('[data-quota-provider="magpie"]')
    expect(card?.textContent).toContain(zh['quota.error.reason.providerError'])
    expect(card?.textContent).not.toContain(raw)
    expect(card?.querySelector('[class*="errorDetail"]')).toBeNull()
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
    await waitFor(() => {
      expect(scheduled.at(-1)?.ms).toBe(60_000)
    })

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
    // Stale manual-only cache highlights the updated timestamp and refresh button.
    const staleUpdated = document.querySelector('[data-stale="true"]')
    expect(staleUpdated?.textContent).toContain('更新于')
    expect(screen.getByRole('button', { name: zh['globalQuota.refreshAll'] }).getAttribute('data-stale-prompt')).toBe('true')
  })

  it('sends one cost toggle for all routes and renders mixed and failed states from effective settings', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(SAMPLE_OVERVIEW), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })))
    const mixedWrite = Promise.withResolvers<boolean>()
    const onToggle = vi.fn<(keys: readonly string[], include: boolean) => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockReturnValueOnce(mixedWrite.promise)
      .mockRejectedValueOnce(new Error('transport failed'))
      .mockResolvedValueOnce(true)

    const { container, rerender } = render(
      <GlobalQuotaPanel
        excludedCostProviders={['zai-coding-cn', 'magpie-responses']}
        onToggleProviderCosts={onToggle}
        t={t}
      />,
    )

    await screen.findByText('智谱 Coding')
    const zhipuCard = container.querySelector('[data-quota-provider="zai-coding-cn"]')!
    expect(zhipuCard.textContent).toContain(zh['providerCost.excludedBadge'])

    const zhipuSwitch = screen.getByRole<HTMLButtonElement>('switch', { name: '智谱 Coding：计入费用' })
    expect(zhipuSwitch.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(zhipuSwitch)
    expect(onToggle).toHaveBeenNthCalledWith(1, ['zai-coding-cn'], true)
    await waitFor(() => { expect(zhipuSwitch.disabled).toBe(false) })

    const magpieCard = within(container.querySelector<HTMLElement>('[data-quota-provider="magpie"]')!)
    const magpieSwitch = magpieCard.getByRole<HTMLButtonElement>('switch', {
      name: 'Magpie Gateway：当前部分计入，点击将全部计入费用',
    })
    expect(magpieCard.getByText(zh['globalQuota.costMixed'])).toBeTruthy()
    expect(magpieSwitch.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(magpieSwitch)
    expect(onToggle).toHaveBeenNthCalledWith(2, ['magpie', 'magpie-responses'], true)
    expect(magpieSwitch.disabled).toBe(true)
    expect(magpieCard.getByText(zh['globalQuota.costMixed'])).toBeTruthy()

    rerender(<GlobalQuotaPanel excludedCostProviders={['magpie', 'magpie-responses']} onToggleProviderCosts={onToggle} t={t} />)
    await act(async () => { mixedWrite.resolve(false) })
    expect(magpieSwitch.disabled).toBe(false)
    expect(magpieSwitch.getAttribute('aria-label')).toBe('Magpie Gateway：计入费用')
    expect(magpieCard.queryByText(zh['globalQuota.costMixed'])).toBeNull()
    expect(magpieCard.getByText(zh['providerCost.excludedBadge'])).toBeTruthy()
    expect(magpieCard.getByRole('alert').textContent).toBe(zh['globalQuota.costSaveFailed'])

    fireEvent.click(magpieSwitch)
    await magpieCard.findByRole('alert')
    expect(magpieSwitch.disabled).toBe(false)
    expect(magpieSwitch.getAttribute('aria-checked')).toBe('false')

    fireEvent.click(magpieSwitch)
    rerender(<GlobalQuotaPanel excludedCostProviders={[]} onToggleProviderCosts={onToggle} t={t} />)
    await waitFor(() => { expect(magpieSwitch.disabled).toBe(false) })
    expect(magpieSwitch.getAttribute('aria-checked')).toBe('true')
    expect(magpieCard.queryByRole('alert')).toBeNull()
    expect(onToggle).toHaveBeenCalledTimes(4)
  })

  it.each(['404 on all', 'disabled on one'] as const)('recovers from %s on retry and re-entry in manual mode', async (disabledKind) => {
    const disabledResponse = (): Response => disabledKind === '404 on all'
      ? new Response(null, { status: 404 })
      : overviewResponse({ status: 'disabled', intervalSec: 60 })
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => Promise.resolve(overviewResponse()))
      .mockImplementationOnce(() => Promise.resolve(disabledResponse()))
      .mockImplementationOnce(() => Promise.resolve(overviewResponse()))
      .mockImplementationOnce(() => Promise.resolve(disabledResponse()))
      .mockImplementationOnce(() => Promise.resolve(overviewResponse()))
    vi.stubGlobal('fetch', fetchMock)

    const view = render(<GlobalQuotaPanel t={t} />)
    await screen.findByText('智谱 Coding')
    fireEvent.click(screen.getByRole('button', { name: zh['globalQuota.interval.label'] }))
    fireEvent.click(screen.getByRole('option', { name: zh['globalQuota.interval.off'] }))
    const disable = (): void => {
      fireEvent.click(disabledKind === '404 on all'
        ? screen.getByRole('button', { name: zh['globalQuota.refreshAll'] })
        : screen.getAllByRole('button', { name: zh['globalQuota.refreshOne'] })[0]!)
    }
    disable()
    await screen.findByText(zh['globalQuota.disabled'])
    fireEvent.click(screen.getByRole('button', { name: zh['quota.retry'] }))
    await screen.findByText('智谱 Coding')
    expect(fetchMock).toHaveBeenNthCalledWith(3, `${QUOTAS_PATH}?refresh=1`, expect.any(Object))

    disable()
    await screen.findByText(zh['globalQuota.disabled'])
    view.unmount()
    render(<GlobalQuotaPanel t={t} />)
    await screen.findByText('智谱 Coding')
    expect(fetchMock).toHaveBeenNthCalledWith(5, QUOTAS_PATH, expect.any(Object))
    expect(screen.getByRole('button', { name: zh['globalQuota.interval.label'] }).textContent).toContain(zh['globalQuota.interval.off'])
  })

  it('retains merged aliases and revalidates an old overview even after a recent card refresh', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(SAMPLE_OVERVIEW.fetchedAt)
    const magpie = SAMPLE_OVERVIEW.items.find(item => item.provider === 'magpie')!
    const { mergedProviders: _mergedProviders, ...singleMagpie } = magpie
    const refreshedAt = SAMPLE_OVERVIEW.fetchedAt + 59_000
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => Promise.resolve(overviewResponse()))
      .mockImplementationOnce(() => Promise.resolve(overviewResponse({
        ...SAMPLE_OVERVIEW, fetchedAt: refreshedAt, items: [{ ...singleMagpie, fetchedAt: refreshedAt }],
      })))
      .mockImplementationOnce(() => Promise.resolve(overviewResponse({ ...SAMPLE_OVERVIEW, items: [] })))
    vi.stubGlobal('fetch', fetchMock)

    const onToggle = vi.fn(async () => true)
    const view = render(<GlobalQuotaPanel t={t} onToggleProviderCosts={onToggle} />)
    const card = (await screen.findByText('Magpie Gateway')).closest('article')!
    const refresh = within(card).getByRole<HTMLButtonElement>('button', { name: zh['globalQuota.refreshOne'] })
    const updated = view.container.querySelector('[data-page-view="quota"] p')?.parentElement?.textContent
    clock.mockReturnValue(refreshedAt)
    fireEvent.click(refresh)
    await waitFor(() => { expect(refresh.disabled).toBe(false) })
    expect(view.container.querySelector('[data-page-view="quota"] p')?.parentElement?.textContent).toBe(updated)
    fireEvent.click(within(card).getByRole('switch'))
    expect(onToggle).toHaveBeenCalledWith(['magpie', 'magpie-responses'], false)
    await waitFor(() => { expect(within(card).getByRole<HTMLButtonElement>('switch').disabled).toBe(false) })

    view.unmount()
    clock.mockReturnValue(SAMPLE_OVERVIEW.fetchedAt + 60_000)
    render(<GlobalQuotaPanel t={t} />)
    await screen.findByText(zh['globalQuota.empty'])
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('ignores superseded card and overview responses, even when fetch resolves after abort', async () => {
    const deferred = Array.from({ length: 5 }, () => Promise.withResolvers<Response>())
    const fetchMock = vi.fn<(url: string, options: RequestInit) => Promise<Response>>()
      .mockImplementationOnce(async () => overviewResponse())
    for (const response of deferred) fetchMock.mockReturnValueOnce(response.promise)
    vi.stubGlobal('fetch', fetchMock)
    const { result } = renderHook(useQuotaOverview)
    await waitFor(() => { expect(result.current.resource.status).toBe('ready') })
    act(() => {
      void result.current.refreshOne('magpie')
      void result.current.refreshOne('magpie')
    })
    const [, oldCard, newCard] = fetchMock.mock.calls
    expect(oldCard?.[1].signal?.aborted).toBe(true)
    await act(async () => { deferred[1]!.resolve(overviewResponse({ ...SAMPLE_OVERVIEW, items: [] })) })
    await act(async () => { deferred[0]!.resolve(new Response(null, { status: 404 })) })
    expect(result.current.resource).toMatchObject({ status: 'ready', value: { status: 'ok', items: expect.arrayContaining([
      expect.objectContaining({ provider: 'zai-coding-cn' }),
      expect.objectContaining({
        provider: 'magpie',
        providerName: 'Magpie Gateway',
        adapterId: 'magpie',
        mergedProviders: ['magpie-responses'],
        status: 'error',
        error: expect.objectContaining({ kind: 'parse', reason: 'unexpected-shape' }),
      }),
    ]) } })
    expect(newCard?.[1].signal?.aborted).toBe(false)

    act(() => {
      void result.current.refreshOne('openrouter')
      void result.current.refreshAll()
      void result.current.refreshAll()
    })
    const [, , , canceledCard, oldAll, newAll] = fetchMock.mock.calls
    expect(canceledCard?.[1].signal?.aborted).toBe(true)
    expect(oldAll?.[1].signal?.aborted).toBe(true)
    expect(newAll?.[1].signal?.aborted).toBe(false)
    await act(async () => { deferred[4]!.resolve(overviewResponse()) })
    await act(async () => {
      deferred[2]!.resolve(new Response(null, { status: 404 }))
      deferred[3]!.resolve(overviewResponse({ ...SAMPLE_OVERVIEW, items: [] }))
    })
    expect(result.current.resource).toEqual({ status: 'ready', value: SAMPLE_OVERVIEW })
    expect(result.current.refreshingAll).toBe(false)
    expect(result.current.refreshingProviders.size).toBe(0)
  })

  it('aborts card requests at unmount and leaves the cached snapshot safe for re-entry', async () => {
    const response = Promise.withResolvers<Response>()
    const fetchMock = vi.fn<(url: string, options: RequestInit) => Promise<Response>>()
      .mockImplementationOnce(async () => overviewResponse())
      .mockReturnValueOnce(response.promise)
    vi.stubGlobal('fetch', fetchMock)
    const view = render(<GlobalQuotaPanel t={t} />)
    await screen.findByText('Magpie Gateway')
    fireEvent.click(screen.getAllByRole('button', { name: zh['globalQuota.refreshOne'] })[0]!)
    view.unmount()
    expect(fetchMock.mock.calls[1]?.[1].signal?.aborted).toBe(true)
    await act(async () => { response.resolve(new Response(null, { status: 404 })) })
    render(<GlobalQuotaPanel t={t} />)
    expect(screen.getByText('Magpie Gateway')).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('surfaces retryable errors when refreshAll or refreshOne fails with cached data present', async () => {
    const fetchMock = vi.fn<(url: string) => Promise<Response>>()
      .mockResolvedValueOnce(overviewResponse())
      .mockResolvedValueOnce(new Response('boom', { status: 502 }))
      .mockResolvedValueOnce(overviewResponse())
      .mockResolvedValueOnce(new Response('card boom', { status: 503 }))
      .mockResolvedValueOnce(overviewResponse({
        ...SAMPLE_OVERVIEW,
        items: [SAMPLE_OVERVIEW.items[0]!],
      }))
    vi.stubGlobal('fetch', fetchMock)

    const { container } = render(<GlobalQuotaPanel t={t} />)
    await screen.findByText('智谱 Coding')

    // Refresh-all failure keeps existing cards visible and renders a retryable alert banner.
    fireEvent.click(screen.getByRole('button', { name: zh['globalQuota.refreshAll'] }))
    const banner = await screen.findByRole('alert')
    expect(banner.textContent).toContain('HTTP 502')
    expect(screen.getByText('智谱 Coding')).toBeTruthy()

    // Retrying from the banner succeeds and clears the alert.
    fireEvent.click(within(banner).getByRole('button', { name: zh['quota.retry'] }))
    await waitFor(() => { expect(screen.queryByRole('alert')).toBeNull() })

    // Single-card refresh failure keeps the card visible and shows a card-scoped alert.
    const zhipuCard = within(container.querySelector<HTMLElement>('[data-quota-provider="zai-coding-cn"]')!)
    fireEvent.click(zhipuCard.getByRole('button', { name: zh['globalQuota.refreshOne'] }))
    const cardAlert = await zhipuCard.findByRole('alert')
    expect(cardAlert.textContent).toContain('HTTP 503')

    // Retrying that card clears its alert.
    fireEvent.click(zhipuCard.getByRole('button', { name: zh['globalQuota.refreshOne'] }))
    await waitFor(() => { expect(zhipuCard.queryByRole('alert')).toBeNull() })
  })

  it('deduplicates repeated route keys and tolerates unmount while a cost toggle write is still pending', async () => {
    const duplicatedOverview: Extract<QuotaOverviewPayload, { status: 'ok' }> = {
      ...SAMPLE_OVERVIEW,
      items: [{
        ...SAMPLE_OVERVIEW.items[2]!,
        mergedProviders: ['magpie', 'magpie-responses', 'magpie-responses'],
      }],
    }
    vi.stubGlobal('fetch', vi.fn(async () => overviewResponse(duplicatedOverview)))
    const pendingWrite = Promise.withResolvers<boolean>()
    const onToggle = vi.fn(() => pendingWrite.promise)

    const view = render(
      <GlobalQuotaPanel
        excludedCostProviders={['magpie-responses']}
        onToggleProviderCosts={onToggle}
        t={t}
      />,
    )
    await screen.findByText('Magpie Gateway')
    const toggle = screen.getByRole('switch')
    fireEvent.click(toggle)
    expect(onToggle).toHaveBeenCalledWith(['magpie', 'magpie-responses'], true)

    // Unmount before write finishes; resolving afterwards must not throw or corrupt state.
    view.unmount()
    await act(async () => { pendingWrite.resolve(true) })
  })

  it('serializes rapid cost toggle writes across cards so neither overwrites the other', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => overviewResponse()))
    const firstWrite = Promise.withResolvers<boolean>()
    const secondWrite = Promise.withResolvers<boolean>()
    const callLog: Array<{ keys: readonly string[]; include: boolean }> = []
    let persistedExcluded = new Set<string>(['zai-coding-cn', 'deepseek-account'])
    const onToggle = vi.fn(async (keys: readonly string[], include: boolean) => {
      callLog.push({ keys, include })
      const ok = callLog.length === 1 ? await firstWrite.promise : await secondWrite.promise
      if (ok) {
        const next = new Set(persistedExcluded)
        for (const key of keys) {
          if (include) next.delete(key)
          else next.add(key)
        }
        persistedExcluded = next
      }
      return ok
    })

    const { container, rerender } = render(
      <GlobalQuotaPanel
        excludedCostProviders={[...persistedExcluded]}
        onToggleProviderCosts={onToggle}
        t={t}
      />,
    )
    await screen.findByText('智谱 Coding')

    const zhipuSwitch = within(container.querySelector<HTMLElement>('[data-quota-provider="zai-coding-cn"]')!).getByRole<HTMLButtonElement>('switch')
    const deepseekSwitch = within(container.querySelector<HTMLElement>('[data-quota-provider="deepseek-account"]')!).getByRole<HTMLButtonElement>('switch')

    // Rapidly click both cards plus a duplicate click on the first card.
    fireEvent.click(zhipuSwitch)
    fireEvent.click(zhipuSwitch)
    fireEvent.click(deepseekSwitch)

    // First write starts immediately; duplicate click is ignored; second waits in queue.
    expect(callLog).toEqual([{ keys: ['zai-coding-cn'], include: true }])
    expect(zhipuSwitch.disabled).toBe(true)
    expect(deepseekSwitch.disabled).toBe(true)

    await act(async () => { firstWrite.resolve(true) })
    await waitFor(() => {
      expect(callLog).toEqual([
        { keys: ['zai-coding-cn'], include: true },
        { keys: ['deepseek-account'], include: true },
      ])
    })

    await act(async () => { secondWrite.resolve(true) })
    rerender(
      <GlobalQuotaPanel
        excludedCostProviders={[...persistedExcluded]}
        onToggleProviderCosts={onToggle}
        t={t}
      />,
    )
    await waitFor(() => {
      expect(zhipuSwitch.disabled).toBe(false)
      expect(deepseekSwitch.disabled).toBe(false)
    })
    expect(persistedExcluded.size).toBe(0)
    expect(zhipuSwitch.getAttribute('aria-checked')).toBe('true')
    expect(deepseekSwitch.getAttribute('aria-checked')).toBe('true')
  })

  it('retains the card with an error state when mergeProvider response omits the target provider', () => {
    const merged = mergeProvider(
      SAMPLE_OVERVIEW,
      { status: 'ok', fetchedAt: SAMPLE_OVERVIEW.fetchedAt + 10_000, intervalSec: 60, items: [] },
      'magpie',
    )
    expect(merged.items).toHaveLength(SAMPLE_OVERVIEW.items.length)
    const magpie = merged.items.find(item => item.provider === 'magpie')
    expect(magpie).toMatchObject({
      status: 'error',
      provider: 'magpie',
      providerName: 'Magpie Gateway',
      adapterId: 'magpie',
      mergedProviders: ['magpie-responses'],
      fetchedAt: SAMPLE_OVERVIEW.fetchedAt + 10_000,
      error: { kind: 'parse', reason: 'unexpected-shape' },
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

  it('commits every route behind a merged card in one host write and refreshes usage once', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo) => String(input) === QUOTAS_PATH
      ? overviewResponse()
      : Response.json(EMPTY_SUMMARY))
    vi.stubGlobal('fetch', fetchMock)
    let snapshot: CardFormTargetSnapshot = {
      status: 'ready', writable: true, base: { excludedCostProviders: ['magpie-responses'] },
      value: { excludedCostProviders: ['magpie-responses'] },
    }
    const listeners = new Set<() => void>()
    const set = vi.fn(async (field: string, value: unknown) => {
      snapshot = { ...snapshot, value: { [field]: value }, user: { [field]: value } }
      for (const listener of listeners) listener()
    })
    const unset = vi.fn(async () => true)
    const configTarget: CardFormTarget = {
      getSnapshot: () => snapshot,
      subscribe: listener => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      set,
      unset,
    }
    render(<TokenUsageSection t={t} variant="page" configTarget={configTarget} />)
    fireEvent.click(await screen.findByRole('tab', { name: zh['page.view.quota'] }))
    const card = within((await screen.findByText('Magpie Gateway')).closest('article')!)
    expect(card.getByText(zh['globalQuota.costMixed'])).toBeTruthy()
    const toggle = card.getByRole('switch')
    fireEvent.click(toggle)

    await waitFor(() => {
      expect(toggle.getAttribute('aria-checked')).toBe('true')
      expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith(STATS_PATH))).toHaveLength(2)
    })
    expect(set.mock.calls).toEqual([['excludedCostProviders', []]])
    expect(unset).not.toHaveBeenCalled()
    expect(card.queryByRole('alert')).toBeNull()

    fireEvent.click(toggle)
    await waitFor(() => {
      expect(toggle.getAttribute('aria-checked')).toBe('false')
      expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith(STATS_PATH))).toHaveLength(3)
    })
    expect(set.mock.calls).toEqual([
      ['excludedCostProviders', []],
      ['excludedCostProviders', ['magpie', 'magpie-responses']],
    ])
    expect(card.getByText(zh['providerCost.excludedBadge'])).toBeTruthy()
  })

  it('integrates GLM reset-card auto-redeem controls into the zhipu-coding-plan quota card', async () => {
    const zhipuOverview: Extract<QuotaOverviewPayload, { status: 'ok' }> = {
      ...SAMPLE_OVERVIEW,
      items: [
        {
          ...SAMPLE_OVERVIEW.items[0]!,
          adapterId: 'zhipu-coding-plan',
        },
        SAMPLE_OVERVIEW.items[1]!,
      ],
    }
    let storedConfig = { enabled: false, before: '5m' as const }
    let failNextSave = false
    const fetchMock = vi.fn(async (input: RequestInfo, init?: RequestInit) => {
      const url = String(input)
      if (url === QUOTA_GLM_AUTO_REDEEM_PATH) {
        if (init?.method === 'PUT') {
          if (failNextSave) return new Response(null, { status: 500 })
          storedConfig = JSON.parse(String(init.body)) as typeof storedConfig
        }
        return Response.json({ status: 'ok', settingsWritable: true, config: storedConfig })
      }
      if (url.startsWith(QUOTAS_PATH)) {
        return overviewResponse(zhipuOverview)
      }
      return new Response(null, { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<GlobalQuotaPanel t={t} />)
    const zhipuCardEl = (await screen.findByText('智谱 Coding')).closest('article')!
    const deepseekCardEl = screen.getByText('DeepSeek 账号').closest('article')!
    expect(deepseekCardEl.querySelector('[data-glm-auto-redeem-section]')).toBeNull()

    const autoRedeemSection = zhipuCardEl.querySelector('[data-glm-auto-redeem-section]') as HTMLElement
    expect(autoRedeemSection).toBeTruthy()

    const toggle = within(autoRedeemSection).getByRole<HTMLButtonElement>('switch', { name: zh['card.glmAutoRedeem.enableLabel'] })
    const beforeBtn = within(autoRedeemSection).getByRole<HTMLButtonElement>('button', { name: zh['card.glmAutoRedeem.beforeLabel'] })
    await waitFor(() => { expect(toggle.disabled).toBe(false) })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(beforeBtn.disabled).toBe(true)

    fireEvent.click(toggle)
    await waitFor(() => {
      expect(toggle.getAttribute('aria-checked')).toBe('true')
      expect(beforeBtn.disabled).toBe(false)
    })
    expect(fetchMock).toHaveBeenCalledWith(
      QUOTA_GLM_AUTO_REDEEM_PATH,
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ enabled: true, before: '5m' }),
      }),
    )
    expect(fetchMock).toHaveBeenCalledWith(
      `${QUOTAS_PATH}?refresh=1&provider=zai-coding-cn`,
      expect.any(Object),
    )

    fireEvent.click(beforeBtn)
    fireEvent.click(screen.getByRole('option', { name: '提前 1 小时' }))
    await waitFor(() => {
      expect(beforeBtn.textContent).toContain('提前 1 小时')
    })

    failNextSave = true
    fireEvent.click(toggle)
    await within(autoRedeemSection).findByRole('alert')
    expect(within(autoRedeemSection).getByRole('alert').textContent).toBe(zh['card.glmAutoRedeem.saveFailed'])
  })
})
