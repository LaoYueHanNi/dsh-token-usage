/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { GlmResetCardsRow } from '../src/client/GlmResetCardsRow.tsx'
import { zh } from '../src/client/locales.ts'
import type { QuotaResetCardsSummary } from '../src/wire.ts'

const t = ((key: string, params?: Record<string, unknown>) => {
  const template = (zh as Record<string, string>)[key] ?? key
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/gu, (_, name: string) => String(params[name] ?? `{${name}}`))
}) as unknown as TranslateNS<'token-usage'>

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('GlmResetCardsRow', () => {
  it('renders inventory counts and earliest expiry when auto-redeem is disabled', () => {
    const now = Date.UTC(2026, 11, 22, 1, 0, 0)
    const expireAt = now + 2 * 60 * 60_000
    const resetCards: QuotaResetCardsSummary = {
      fiveHourCount: 2,
      weekCount: 1,
      earliestExpireAt: expireAt,
      earliestExpireTime: '2026-12-22 11:00:00',
      fiveHour: [],
      week: [],
      autoRedeem: {
        enabled: false,
        before: '5m',
        next: null,
        used: null,
        error: null,
      },
    }
    render(<GlmResetCardsRow resetCards={resetCards} t={t} nowMs={now} />)
    expect(screen.getByText(/重置卡：5h ×2 · 周 ×1/u)).toBeTruthy()
    expect(screen.getByText(/最早过期/u)).toBeTruthy()
  })

  it('renders countdown, due badge, recent use and recent error when auto-redeem is enabled', () => {
    const now = Date.UTC(2026, 11, 22, 1, 0, 0)
    const expireAt = now + 45 * 60_000
    const resetCards: QuotaResetCardsSummary = {
      fiveHourCount: 0,
      weekCount: 1,
      earliestExpireAt: expireAt,
      earliestExpireTime: '2026-12-22 09:45:00',
      fiveHour: [],
      week: [],
      autoRedeem: {
        enabled: true,
        before: '1h',
        next: {
          kind: 'week',
          recordId: 42,
          expireTime: '2026-12-22 09:45:00',
          expireAt,
        },
        used: {
          count: 1,
          last: { at: now - 3_600_000, kind: 'week' },
        },
        error: {
          at: now - 600_000,
          message: 'upstream busy',
          recordId: 42,
        },
      },
    }
    render(<GlmResetCardsRow resetCards={resetCards} t={t} nowMs={now} />)
    expect(screen.getByText(/重置卡：周 ×1/u)).toBeTruthy()
    expect(screen.getByText(/最早 45m 后过期/u)).toBeTruthy()
    expect(screen.getByText(/即将自动兑付（剩 45m）/u)).toBeTruthy()
    expect(screen.getByText(/近 24h 已自动兑付 1 张（最近：周卡）/u)).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toContain('upstream busy')
  })

  it('renders nothing when there are no cards and no recent status', () => {
    const { container } = render(
      <GlmResetCardsRow
        resetCards={{
          fiveHourCount: 0,
          weekCount: 0,
          fiveHour: [],
          week: [],
        }}
        t={t}
      />,
    )
    expect(container.innerHTML).toBe('')
  })
})
