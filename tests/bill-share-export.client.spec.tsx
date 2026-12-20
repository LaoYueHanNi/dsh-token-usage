// @vitest-environment jsdom
/**
 * BillShareModal export paths: 2× PNG download filenames, clipboard copy,
 * clipboard fallback download, and the busy-state label while rasterizing.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { BillShareSummary } from '../src/wire.ts'
import { zh } from '../src/client/locales.ts'

const svgToPngBlob = vi.hoisted(() => vi.fn(async (_rendered?: { svg: string; width: number; height: number }, _scale?: number) => new Blob(['png-bytes'], { type: 'image/png' })))

vi.mock('../src/client/annual-share-svg.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/client/annual-share-svg.ts')>()
  return { ...actual, svgToPngBlob }
})

import { BillShareModal } from '../src/client/BillShareModal.tsx'

const tZh = ((key: string, vars?: Record<string, string>): string => {
  let value = (zh as Record<string, string>)[key] ?? key
  if (vars !== undefined) {
    for (const [name, replacement] of Object.entries(vars)) {
      value = value.replaceAll(`{${name}}`, replacement)
    }
  }
  return value
}) as TranslateNS<'token-usage'>

function summary(): BillShareSummary {
  return {
    from: '2026-12-09',
    to: '2026-12-15',
    days: 7,
    generatedAt: Date.UTC(2026, 11, 15, 4, 5),
    hasData: true,
    privacy: { anonProject: false, hideCost: false },
    totalCost: 210.65,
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
      model: 'deepseek-v4-pro', requests: 505, tokens: 47_000_000, cost: 210.65, tokenShare: 1, costShare: 1,
    }],
    topModels: [{
      model: 'deepseek-v4-pro', requests: 505, tokens: 47_000_000, cost: 210.65, tokenShare: 1, costShare: 1,
    }],
    otherModels: { count: 0, tokens: 0, cost: 0, tokenShare: 0, costShare: 0 },
    topProject: { name: 'dsh-token-usage', share: 0.8 },
    daily: [{ day: '2026-12-09', requests: 505, tokens: 47_000_000, cost: 210.65, costShare: 1 }],
    peakDay: null,
    activeDays: 7,
  }
}

async function renderLoaded(onClose: () => void = vi.fn()) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(summary()), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })))
  render(
    <BillShareModal
      initialFrom="2026-12-09"
      initialTo="2026-12-15"
      project=""
      model=""
      view={{ symbol: '￥', rate: 1 }}
      onClose={onClose}
      t={tZh}
      todayKey="2026-12-15"
    />,
  )
  await waitFor(() => expect(document.querySelector('[role="dialog"] svg[viewBox="0 0 560 940"]')).not.toBeNull())
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(navigator, 'clipboard')
  svgToPngBlob.mockClear()
})

describe('BillShareModal export', () => {
  it('downloads a 2× PNG named from the template and range', async () => {
    const downloads: string[] = []
    const originalClick = HTMLAnchorElement.prototype.click
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement): void {
      downloads.push(this.download)
    }
    const createObjectURL = vi.fn(() => 'blob:bill-png')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL }))
    try {
      await renderLoaded()
      fireEvent.click(screen.getByRole('button', { name: '下载 PNG' }))
      await waitFor(() => expect(svgToPngBlob).toHaveBeenCalledWith(expect.anything(), 2))
      await waitFor(() => expect(downloads).toEqual(['dsh-token-usage-bill-2026-12-09_2026-12-15.png']))
      expect(screen.getByText('已开始下载 · 2026-12-09 至 2026-12-15 · 1120 × 1880 px（2×）')).toBeTruthy()
      expect(createObjectURL).toHaveBeenCalledTimes(1)
    } finally {
      HTMLAnchorElement.prototype.click = originalClick
    }
  })

  it('copies the PNG to the clipboard and reports the range', async () => {
    const clipboardItems: Array<Record<string, Blob>> = []
    const write = vi.fn(async (items: unknown[]) => { void items })
    class FakeClipboardItem {
      constructor(public readonly items: Record<string, Blob>) {
        clipboardItems.push(items)
      }
    }
    vi.stubGlobal('ClipboardItem', FakeClipboardItem)
    Object.defineProperty(navigator, 'clipboard', { value: { write }, configurable: true })

    await renderLoaded()
    fireEvent.click(screen.getByRole('button', { name: '复制 PNG' }))
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1))
    expect(clipboardItems).toHaveLength(1)
    expect(clipboardItems[0]?.['image/png']).toBeInstanceOf(Blob)
    expect(screen.getByText('已复制 PNG · 2026-12-09 至 2026-12-15 · 1120 × 1880 px（2×）')).toBeTruthy()
  })

  it('falls back to a download when the clipboard write is rejected', async () => {
    const downloads: string[] = []
    const originalClick = HTMLAnchorElement.prototype.click
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement): void {
      downloads.push(this.download)
    }
    const createObjectURL = vi.fn(() => 'blob:fallback')
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }))
    class FakeClipboardItem {
      constructor(public readonly items: Record<string, Blob>) {}
    }
    vi.stubGlobal('ClipboardItem', FakeClipboardItem)
    Object.defineProperty(navigator, 'clipboard', {
      value: { write: vi.fn(async () => { throw new Error('denied') }) },
      configurable: true,
    })
    try {
      await renderLoaded()
      fireEvent.click(screen.getByRole('button', { name: '复制 PNG' }))
      await waitFor(() => expect(downloads).toEqual(['dsh-token-usage-bill-2026-12-09_2026-12-15.png']))
      expect(screen.getByText('剪贴板不可用，已改为下载 PNG。')).toBeTruthy()
    } finally {
      HTMLAnchorElement.prototype.click = originalClick
    }
  })

  it('exports and copies the redacted SVG when privacy checkboxes are enabled', async () => {
    const downloads: string[] = []
    const originalClick = HTMLAnchorElement.prototype.click
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement): void {
      downloads.push(this.download)
    }
    vi.stubGlobal('URL', Object.assign(URL, {
      createObjectURL: vi.fn(() => 'blob:redacted-png'),
      revokeObjectURL: vi.fn(),
    }))
    const write = vi.fn(async (items: unknown[]) => { void items })
    class FakeClipboardItem {
      constructor(public readonly items: Record<string, Blob>) {}
    }
    vi.stubGlobal('ClipboardItem', FakeClipboardItem)
    Object.defineProperty(navigator, 'clipboard', { value: { write }, configurable: true })

    try {
      await renderLoaded()
      fireEvent.click(screen.getByRole('checkbox', { name: '隐藏真实金额' }))
      fireEvent.click(screen.getByRole('checkbox', { name: '匿名项目名' }))

      fireEvent.click(screen.getByRole('button', { name: '下载 PNG' }))
      await waitFor(() => expect(svgToPngBlob).toHaveBeenCalledTimes(1))
      const downloadedSvg = svgToPngBlob.mock.calls[0]?.[0]?.svg ?? ''
      expect(downloadedSvg).toContain('>***<')
      expect(downloadedSvg).toContain('Project #1')
      expect(downloadedSvg).not.toContain('210.65')
      expect(downloadedSvg).not.toContain('￥')
      expect(downloadedSvg).not.toContain('dsh-token-usage')
      await waitFor(() => expect(downloads).toEqual(['dsh-token-usage-bill-2026-12-09_2026-12-15.png']))

      fireEvent.click(screen.getByRole('button', { name: '复制 PNG' }))
      await waitFor(() => expect(svgToPngBlob).toHaveBeenCalledTimes(2))
      const copiedSvg = svgToPngBlob.mock.calls[1]?.[0]?.svg ?? ''
      expect(copiedSvg).toBe(downloadedSvg)
      await waitFor(() => expect(write).toHaveBeenCalledTimes(1))
    } finally {
      HTMLAnchorElement.prototype.click = originalClick
    }
  })
})
