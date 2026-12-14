// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { TokenUsageSection } from '../src/client/TokenUsageSection.tsx'
import { clearUiPrefsCache } from '../src/client/ui-prefs.ts'
import { zh } from '../src/client/locales.ts'
import type { UsageSummary } from '../src/wire.ts'

// Mirror token-usage-section.client.spec.tsx so the 0.2.1-rc.3 CI compat leg
// does not load dsh-client-ui-primitives@0.2.1-rc.3's undeclared `clsx` import.
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Toast: ({ text, onDone }: { text: string; onDone?: () => void }) => (
    <div role="alert" onClick={onDone}>{text}</div>
  ),
  IconWarningOutlineRegular: () => <span data-testid="icon-warning" />,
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
  Tooltip: ({ children }: { children: React.ReactElement }) => children,
}))

const t = ((key: string, params?: Record<string, unknown>): string => {
  const text = (zh as Record<string, string>)[key] ?? key
  return text.replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
}) as TranslateNS<'token-usage'>

const SUMMARY: UsageSummary = {
  costState: 'ready',
  modelResolutions: [],
  dataDir: '/tmp/token-usage',
  currency: 'CNY',
  usdExchangeRate: 7,
  total: {
    requests: 2,
    inputTokens: 90,
    outputTokens: 40,
    cacheReadTokens: 30,
    cacheWriteTokens: 1,
  },
  totalCost: 0.001,
  unpricedModels: [],
  pricing: {},
  byDay: [{ day: '2026-12-13', totals: { requests: 2, inputTokens: 90, outputTokens: 40, cacheReadTokens: 30, cacheWriteTokens: 1 } }],
  byHour: [],
  byModel: [{ model: 'deepseek-chat', totals: { requests: 2, inputTokens: 90, outputTokens: 40, cacheReadTokens: 30, cacheWriteTokens: 1 }, cost: 0.001 }],
  byProvider: [{ provider: 'deepseek-official', totals: { requests: 2, inputTokens: 90, outputTokens: 40, cacheReadTokens: 30, cacheWriteTokens: 1 }, cost: 0.001 }],
  providerNames: { 'deepseek-official': 'DeepSeek API' },
  rateRows: [],
  recent: [],
}

afterEach(() => {
  cleanup()
  clearUiPrefsCache()
  vi.unstubAllGlobals()
})

describe('TokenUsageSection plugin-settings navigation (DSH 0.3.0-rc.1)', () => {
  it('closes the Settings modal after opening the standalone Plugins page when variant is settings', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(SUMMARY)))
    const close = vi.fn()
    const openPluginSettings = vi.fn()
    render(<TokenUsageSection close={close} openPluginSettings={openPluginSettings} t={t} />)

    const providerTab = await screen.findByRole('button', { name: '按供应商' })
    fireEvent.click(providerTab)
    const allSettingsBtn = screen.getByRole('button', { name: '全部设置' })
    fireEvent.click(allSettingsBtn)

    expect(openPluginSettings).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('does not call close (selectPanel(null)) after opening Plugins page when variant is page', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(SUMMARY)))
    const close = vi.fn()
    const openPluginSettings = vi.fn()
    render(<TokenUsageSection variant="page" close={close} openPluginSettings={openPluginSettings} t={t} />)

    await screen.findByRole('list', { name: '按供应商' })
    const allSettingsBtn = screen.getByRole('button', { name: '全部设置' })
    fireEvent.click(allSettingsBtn)

    expect(openPluginSettings).toHaveBeenCalledTimes(1)
    expect(close).not.toHaveBeenCalled()
  })
})
