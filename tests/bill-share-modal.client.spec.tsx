// @vitest-environment jsdom
/**
 * BillShareModal tests: loading from the filter carried over from the export
 * menu, preset/custom range switching, temporary includeExcluded toggle,
 * error/retry, and close paths.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { ComponentProps } from 'react'
import { BillShareModal } from '../src/client/BillShareModal.tsx'
import { billShareDays } from '../src/client/bill-share-ranges.ts'
import { zh } from '../src/client/locales.ts'
import type { BillShareSummary } from '../src/wire.ts'

const tZh = ((key: string, vars?: Record<string, string>): string => {
  let value = (zh as Record<string, string>)[key] ?? key
  if (vars !== undefined) {
    for (const [name, replacement] of Object.entries(vars)) {
      value = value.replaceAll(`{${name}}`, replacement)
    }
  }
  return value
}) as TranslateNS<'token-usage'>

function makeSummary(from: string, to: string, includeExcluded = false): BillShareSummary {
  const days = billShareDays(from, to)
  const totalCost = includeExcluded ? 320.5 : 210.65
  return {
    from,
    to,
    days: days > 0 ? days : 1,
    generatedAt: Date.UTC(2026, 11, 15, 4, 5),
    hasData: true,
    privacy: { anonProject: false, hideCost: false },
    totalCost,
    totalTokens: 47_000_000,
    totalLatencyMs: 7_200_000,
    requests: 505,
    inputTokens: 2_000_000,
    outputTokens: 1_000_000,
    cacheReadTokens: 44_000_000,
    cacheWriteTokens: 0,
    cacheHitRate: 0.936,
    cacheSavedCost: 161.84,
    offPeakSavedCost: 42.86,
    offPeakShare: 0.388,
    previousCost: null,
    previousCostDelta: null,
    models: [{
      model: 'deepseek-v4-pro',
      requests: 505,
      tokens: 47_000_000,
      cost: totalCost,
      tokenShare: 1,
      costShare: 1,
    }],
    topModels: [{
      model: 'deepseek-v4-pro',
      requests: 505,
      tokens: 47_000_000,
      cost: totalCost,
      tokenShare: 1,
      costShare: 1,
    }],
    otherModels: { count: 0, tokens: 0, cost: 0, tokenShare: 0, costShare: 0 },
    topProject: { name: 'dsh-token-usage', share: 0.8 },
    daily: [
      {
        day: from,
        requests: 505,
        tokens: 47_000_000,
        cost: totalCost,
        costShare: 1,
      },
    ],
    peakDay: null,
    activeDays: days > 0 ? days : 1,
  }
}

function successResponse(url: string): Response {
  const parsed = new URL(url, 'http://localhost')
  return new Response(JSON.stringify(makeSummary(
    parsed.searchParams.get('from') ?? '',
    parsed.searchParams.get('to') ?? '',
    parsed.searchParams.get('includeExcluded') === '1',
  )), { status: 200, headers: { 'content-type': 'application/json' } })
}

function renderModal(overrides: Partial<ComponentProps<typeof BillShareModal>> = {}) {
  return render(
    <BillShareModal
      initialFrom="2026-12-09"
      initialTo="2026-12-15"
      project=""
      model=""
      view={{ symbol: '￥', rate: 1 }}
      onClose={vi.fn()}
      t={tZh}
      todayKey="2026-12-15"
      {...overrides}
    />,
  )
}

function previewText(): string {
  return document.querySelector('[role="dialog"] svg[viewBox="0 0 560 940"]')?.textContent ?? ''
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('BillShareModal', () => {
  it('loads the carried filter, switches ranges, toggles privacy redaction and temporary includeExcluded', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => successResponse(String(input)))
    vi.stubGlobal('fetch', fetchMock)

    renderModal()
    expect(screen.getByRole('dialog', { name: '账单分享图' })).toBeTruthy()
    expect(screen.getByText('正在计算…')).toBeTruthy()

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(previewText()).toContain('近 7 天 AI 账单')
      expect(previewText()).toContain('2.0h')
      expect(previewText()).toContain('210.65￥')
      expect(previewText()).toContain('dsh-token-usage')
    })
    const firstUrl = new URL(String(fetchMock.mock.calls[0]![0]), 'http://localhost')
    expect(firstUrl.pathname).toBe('/token-usage/bill-share')
    expect(firstUrl.searchParams.get('from')).toBe('2026-12-09')
    expect(firstUrl.searchParams.get('to')).toBe('2026-12-15')
    expect(firstUrl.searchParams.get('includeExcluded')).toBeNull()

    // Template tabs stay removed; privacy checkboxes are available and unchecked by default.
    expect(screen.queryByRole('tablist', { name: '模板' })).toBeNull()
    const hideCostCheckbox = screen.getByRole('checkbox', { name: '隐藏真实金额' }) as HTMLInputElement
    const anonProjectCheckbox = screen.getByRole('checkbox', { name: '匿名项目名' }) as HTMLInputElement
    expect(hideCostCheckbox.checked).toBe(false)
    expect(anonProjectCheckbox.checked).toBe(false)

    // Privacy switches update preview SVG locally without refetching.
    fireEvent.click(hideCostCheckbox)
    expect(previewText()).toContain('***')
    expect(previewText()).not.toContain('210.65')
    expect(previewText()).not.toContain('￥')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    fireEvent.click(anonProjectCheckbox)
    expect(previewText()).toContain('Project #1')
    expect(previewText()).not.toContain('dsh-token-usage')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Temporary include-excluded-providers toggle refetches with includeExcluded=1 and preserves privacy flags.
    const includeCheckbox = screen.getByRole('checkbox', { name: '计入不计费供应商' })
    fireEvent.click(includeCheckbox)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    const includedUrl = new URL(String(fetchMock.mock.calls[1]![0]), 'http://localhost')
    expect(includedUrl.searchParams.get('includeExcluded')).toBe('1')
    await waitFor(() => {
      expect(previewText()).not.toContain('320.50')
      expect(previewText()).toContain('***')
      expect(previewText()).toContain('Project #1')
    })

    // Unchecking privacy switches immediately reveals the refetched amount and real project name.
    fireEvent.click(hideCostCheckbox)
    fireEvent.click(anonProjectCheckbox)
    expect(previewText()).toContain('320.50￥')
    expect(previewText()).toContain('dsh-token-usage')

    // Switching range keeps the includeExcluded state.
    const rangeTabs = screen.getByRole('tablist', { name: '时间范围' })
    fireEvent.click(within(rangeTabs).getByRole('tab', { name: /近 30 天/ }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    const thirdUrl = new URL(String(fetchMock.mock.calls[2]![0]), 'http://localhost')
    expect(thirdUrl.searchParams.get('from')).toBe('2026-11-16')
    expect(thirdUrl.searchParams.get('to')).toBe('2026-12-15')
    expect(thirdUrl.searchParams.get('includeExcluded')).toBe('1')
    await waitFor(() => expect(previewText()).toContain('近 30 天 AI 账单'))
  })

  it('opens a non-preset page filter as custom with its dates intact', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => successResponse(String(input)))
    vi.stubGlobal('fetch', fetchMock)

    renderModal({ initialFrom: '2026-12-01', initialTo: '2026-12-10' })

    const rangeTabs = screen.getByRole('tablist', { name: '时间范围' })
    expect(within(rangeTabs).getByRole('tab', { name: '自定义' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('button', { name: '日期范围' }).textContent).toBe('2026-12-01 至 2026-12-10')
    await waitFor(() => expect(previewText()).toContain('2026.12.01 — 12.10 AI 账单'))
    const url = new URL(String(fetchMock.mock.calls[0]![0]), 'http://localhost')
    expect(url.searchParams.get('from')).toBe('2026-12-01')
    expect(url.searchParams.get('to')).toBe('2026-12-10')
  })

  it('inherits the active range on first custom click and uses DateRangePicker without clear', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => successResponse(String(input)))
    vi.stubGlobal('fetch', fetchMock)
    const onClose = vi.fn()

    renderModal({ onClose })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const rangeTabs = screen.getByRole('tablist', { name: '时间范围' })
    fireEvent.click(within(rangeTabs).getByRole('tab', { name: '自定义' }))

    const pickerTrigger = screen.getByRole('button', { name: '日期范围' })
    expect(pickerTrigger.textContent).toBe('2026-12-09 至 2026-12-15')

    // Open calendar popover: no clear button, and Escape closes only the popover.
    fireEvent.click(pickerTrigger)
    const calendar = screen.getByRole('dialog', { name: '日期范围' })
    expect(within(calendar).queryByRole('button', { name: '清除' })).toBeNull()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '日期范围' })).toBeNull()
    expect(onClose).not.toHaveBeenCalled()

    // Reopen and pick a range in reverse order (15 then 01 -> sorted 01..15).
    fireEvent.click(pickerTrigger)
    const reopened = screen.getByRole('dialog', { name: '日期范围' })
    fireEvent.click(within(reopened).getByRole('button', { name: '2026-12-15' }))
    fireEvent.click(within(reopened).getByRole('button', { name: '2026-12-01' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    expect(pickerTrigger.textContent).toBe('2026-12-01 至 2026-12-15')
    await waitFor(() => expect(previewText()).toContain('2026.12.01 — 12.15 AI 账单'))

    // Pick a single day by clicking the same date twice.
    fireEvent.click(pickerTrigger)
    const singleDayCalendar = screen.getByRole('dialog', { name: '日期范围' })
    fireEvent.click(within(singleDayCalendar).getByRole('button', { name: '2026-12-20' }))
    fireEvent.click(within(singleDayCalendar).getByRole('button', { name: '2026-12-20' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    expect(pickerTrigger.textContent).toBe('2026-12-20 至 2026-12-20')

    // Switching to another tab and back keeps the custom dates.
    fireEvent.click(within(rangeTabs).getByRole('tab', { name: /今天/ }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4))
    fireEvent.click(within(rangeTabs).getByRole('tab', { name: '自定义' }))
    expect(screen.getByRole('button', { name: '日期范围' }).textContent).toBe('2026-12-20 至 2026-12-20')
  })

  it('reports a load failure, retries, and then renders the preview', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementation(async (input: RequestInfo | URL) => successResponse(String(input)))
    vi.stubGlobal('fetch', fetchMock)

    renderModal()
    await waitFor(() => expect(screen.getByText('加载失败：offline')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(previewText()).toContain('近 7 天 AI 账单')
    })
  })

  it('closes from the dialog close button and Escape, and locks page scrolling while open', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => successResponse(String(input)))
    vi.stubGlobal('fetch', fetchMock)
    const onClose = vi.fn()

    const view = renderModal({ onClose })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(document.body.style.overflow).toBe('hidden')
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    view.unmount()
    expect(document.body.style.overflow).toBe('')

    renderModal({ onClose })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('shows the carried project/model/provider filter labels and asks the API for those filters', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => successResponse(String(input)))
    vi.stubGlobal('fetch', fetchMock)

    renderModal({
      project: 'alpha-project',
      model: 'deepseek-v4-pro',
      provider: 'ds-main',
      projectLabel: 'alpha-project',
      providerLabel: 'DeepSeek Official',
    })
    await waitFor(() => expect(previewText()).toContain('AI 账单'))
    expect(screen.getByText(/项目：alpha-project/)).toBeTruthy()
    expect(screen.getByText(/模型：deepseek-v4-pro/)).toBeTruthy()
    expect(screen.getByText(/供应商：DeepSeek Official/)).toBeTruthy()
    const url = new URL(String(fetchMock.mock.calls[0]![0]), 'http://localhost')
    expect(url.searchParams.get('project')).toBe('alpha-project')
    expect(url.searchParams.get('model')).toBe('deepseek-v4-pro')
    expect(url.searchParams.get('provider')).toBe('ds-main')
  })
})
