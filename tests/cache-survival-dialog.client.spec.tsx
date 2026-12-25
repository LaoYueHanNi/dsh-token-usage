// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { CacheSurvivalDialog } from '../src/client/CacheSurvivalDialog.tsx'
import { zh } from '../src/client/locales.ts'
import type { CacheSurvivalOverviewPayload } from '../src/wire.ts'

const t = ((key: string, params?: Record<string, unknown>): string => {
  const text = (zh as Record<string, string>)[key] ?? key
  return text.replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
}) as TranslateNS<'token-usage'>

const MIN = 60_000
const HOUR = 60 * MIN

const SAMPLE_PAYLOAD: CacheSurvivalOverviewPayload = {
  scope: 'cache-survival',
  asOf: 1_700_000_000_000,
  windowDays: 45,
  minHits: 3,
  minMisses: 2,
  strategy: 'weighted-pava-miss-v3',
  providerNames: {
    magpie: 'Magpie Gateway',
    'deepseek-account': 'DeepSeek 账号',
  },
  rows: [
    {
      provider: 'magpie',
      model: 'remote-magpie/minimax-cn/MiniMax-M4',
      status: 'fitted',
      missFromMs: 28.1 * MIN,
      sampleCount: 52,
      hitCount: 50,
      missCount: 2,
      expiredMissCount: 2,
      absorbedMissCount: 0,
      maxHitIdleMs: 2.4 * MIN,
      minExpiredMissIdleMs: 28.1 * MIN,
      maxExpiredMissIdleMs: 186.7 * MIN,
      lastSampleAt: 1_699_900_000_000,
    },
    {
      provider: 'magpie',
      model: 'remote-magpie/qwen-token-plan/deepseek-v4.1-flash',
      status: 'collecting',
      sampleCount: 766,
      hitCount: 763,
      missCount: 3,
      expiredMissCount: 1,
      absorbedMissCount: 2,
      maxHitIdleMs: 23 * HOUR,
      minExpiredMissIdleMs: 28.6 * HOUR,
      maxExpiredMissIdleMs: 28.6 * HOUR,
      lastSampleAt: 1_699_999_000_000,
    },
    {
      provider: 'deepseek-account',
      model: 'deepseek-flash',
      status: 'collecting',
      sampleCount: 147,
      hitCount: 147,
      missCount: 0,
      expiredMissCount: 0,
      absorbedMissCount: 1,
      maxHitIdleMs: 17 * MIN,
      lastSampleAt: 1_699_990_000_000,
    },
  ],
}

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.setAttribute('open', '')
    // Mirror the HTML dialog focusing steps: focus the first focusable
    // descendant when no autofocus attribute is set.
    const first = this.querySelector<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')
    first?.focus()
  }
  HTMLDialogElement.prototype.close = function close() {
    this.removeAttribute('open')
    this.dispatchEvent(new Event('close'))
  }
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('CacheSurvivalDialog', () => {
  it('fetches fields=cache-survival, renders fitted and collecting routes, and filters by status', async () => {
    const fetchSpy = vi.fn(async () => Response.json(SAMPLE_PAYLOAD))
    vi.stubGlobal('fetch', fetchSpy)

    const onClose = vi.fn()
    render(<CacheSurvivalDialog onClose={onClose} t={t} />)

    // Initial focus stays on the dialog container so the title `?` HoverHint
    // does not auto-open on mount and occlude the table.
    const dialog = screen.getByRole('dialog', { name: '缓存丢失观测' })
    expect(document.activeElement).toBe(dialog)
    expect(screen.queryByRole('tooltip')).toBeNull()

    await waitFor(() => {
      expect(screen.getByText('MiniMax-M4')).toBeTruthy()
    })
    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain('fields=cache-survival')
    expect(screen.getByText('已生效 1 / 3')).toBeTruthy()
    expect(screen.getByText('已生效 >28m')).toBeTruthy()
    expect(screen.getByText('收集中 (1/2)')).toBeTruthy()
    expect(screen.getByText('≤3m 命中 · ≥28m 丢失')).toBeTruthy()
    expect(screen.getByText('≤23h 命中 · 1d 4h 丢失')).toBeTruthy()
    expect(screen.getByText('≤17m 命中')).toBeTruthy()

    // Models are grouped under one header row per provider (fitted providers first)
    const groups = [...dialog.querySelectorAll('[data-cache-overview-group]')]
    expect(groups.map(el => el.getAttribute('data-cache-overview-group'))).toEqual(['magpie', 'deepseek-account'])
    expect(screen.getAllByText('Magpie Gateway')).toHaveLength(1)
    expect(screen.getAllByText('DeepSeek 账号')).toHaveLength(1)

    // Filter to active only: hides providers with no matching models
    fireEvent.click(screen.getByRole('button', { name: '已生效' }))
    expect(screen.queryByText('MiniMax-M4')).not.toBeNull()
    expect(screen.queryByText('deepseek-v4.1-flash')).toBeNull()
    expect(screen.queryByText('deepseek-flash')).toBeNull()
    expect([...dialog.querySelectorAll('[data-cache-overview-group]')].map(el => el.getAttribute('data-cache-overview-group'))).toEqual(['magpie'])

    // Filter to collecting only: keeps both providers that have collecting models
    fireEvent.click(screen.getByRole('button', { name: '收集中' }))
    expect(screen.queryByText('MiniMax-M4')).toBeNull()
    expect(screen.queryByText('deepseek-v4.1-flash')).not.toBeNull()
    expect(screen.queryByText('deepseek-flash')).not.toBeNull()
    expect([...dialog.querySelectorAll('[data-cache-overview-group]')].map(el => el.getAttribute('data-cache-overview-group'))).toEqual(['magpie', 'deepseek-account'])
  })

  it('keeps full gateway path when two models under the same provider share a trailing segment', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      ...SAMPLE_PAYLOAD,
      rows: [
        { ...SAMPLE_PAYLOAD.rows[0]!, model: 'remote-magpie/vendor-a/DeepSeek-Flash' },
        { ...SAMPLE_PAYLOAD.rows[1]!, model: 'remote-magpie/vendor-b/DeepSeek-Flash' },
      ],
    })))

    render(<CacheSurvivalDialog onClose={() => {}} t={t} />)
    await waitFor(() => {
      expect(screen.getByText('remote-magpie/vendor-a/DeepSeek-Flash')).toBeTruthy()
      expect(screen.getByText('remote-magpie/vendor-b/DeepSeek-Flash')).toBeTruthy()
    })
  })

  it('formats nearby hit/miss idle bounds with second precision to prevent inverted minute rounding', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      ...SAMPLE_PAYLOAD,
      rows: [
        {
          ...SAMPLE_PAYLOAD.rows[0]!,
          maxHitIdleMs: 130_000, // 2m 10s
          minExpiredMissIdleMs: 170_000, // 2m 50s
        },
      ],
    })))

    render(<CacheSurvivalDialog onClose={() => {}} t={t} />)
    await waitFor(() => {
      expect(screen.getByText('≤2m 10s 命中 · ≥2m 50s 丢失')).toBeTruthy()
    })
  })

  it('shows empty state and error retry cleanly', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('err', { status: 500 })))
    render(<CacheSurvivalDialog onClose={() => {}} t={t} />)
    await waitFor(() => {
      expect(screen.getByText('缓存丢失观测加载失败')).toBeTruthy()
    })

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...SAMPLE_PAYLOAD, rows: [] })))
    fireEvent.click(screen.getByRole('button', { name: 'retry' }))
    await waitFor(() => {
      expect(screen.getByText('近 45 天内暂无可统计的连续缓存样本。')).toBeTruthy()
    })
  })
})
