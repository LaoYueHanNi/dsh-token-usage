/**
 * dsh-go native surface tests: strip copy, panel view/data bindings and
 * the standalone native entry's strip/panel registration.
 */
import { describe, expect, it, vi } from 'vitest'
import { buildNativeQuotaView, buildNativeStripText, type DshGoBridge } from '../src/quota/dsh-go.ts'
import { apply, name } from '../src/quota/dsh-go-entry.ts'
import type { QuotaOverviewPayload } from '../src/wire.ts'

const NOW = Date.UTC(2026, 11, 27, 0, 0, 0)

const GLIM_SNAPSHOT: QuotaOverviewPayload = {
  status: 'ok',
  fetchedAt: NOW,
  intervalSec: 60,
  items: [{
    status: 'ok',
    provider: 'zai-coding-cn',
    providerName: 'GLM Coding Plan',
    adapterId: 'zhipu-coding-plan',
    fetchedAt: NOW,
    planTier: 'pro',
    windows: [
      {
        tier: 'five_hour',
        usedPercent: 7,
        remainingPercent: 93,
        used: 929,
        total: 12000,
        resetAt: NOW + 2 * 60 * 60_000,
      },
      {
        tier: 'weekly',
        usedPercent: 8,
        remainingPercent: 92,
        used: 4201,
        total: 60000,
        resetAt: NOW + 3 * 24 * 60 * 60_000,
      },
    ],
  }],
}

describe('dsh-go native quota view', () => {
  it('renders quota windows as bindings and progress', () => {
    const built = buildNativeQuotaView(GLIM_SNAPSHOT, NOW)
    expect(built.view.type).toBe('stack')
    expect(built.view.accent).toBe('app')
    expect(built.data['p0.name']).toBe('GLM Coding Plan')
    expect(built.data['p0.plan']).toBe('PRO')
    expect(built.data['p0.w0.label']).toBe('5 小时')
    expect(built.data['p0.w0.headline']).toContain('剩余 93%')
    expect(built.data['p0.w0.headline']).toContain('2 小时后重置')
    expect(built.data['p0.w0.progress']).toBe(7)
    expect(built.data['p0.w1.label']).toBe('每周')
  })

  it('caps the number of providers and windows', () => {
    const many: QuotaOverviewPayload = {
      status: 'ok',
      fetchedAt: NOW,
      intervalSec: 60,
      items: Array.from({ length: 12 }, (_, index) => ({
        status: 'ok' as const,
        provider: `p${index}`,
        providerName: `Provider ${index}`,
        adapterId: 'stub',
        fetchedAt: NOW,
        windows: Array.from({ length: 10 }, (_, w) => ({
          tier: 'other' as const,
          usedPercent: w,
          remainingPercent: 100 - w,
        })),
      })),
    }
    const built = buildNativeQuotaView(many, NOW)
    expect(built.data['p7.name']).toBe('Provider 7')
    expect(built.data['p8.name']).toBeUndefined()
    expect(built.data['p0.w5.label']).toBe('额度')
    expect(built.data['p0.w6.label']).toBeUndefined()
    expect(JSON.stringify(built.view).length).toBeLessThan(32 * 1024)
  })

  it('shows friendly copy on failures', () => {
    const built = buildNativeQuotaView({
      status: 'ok',
      fetchedAt: NOW,
      intervalSec: 60,
      items: [{
        status: 'error',
        provider: 'zai-coding-cn',
        providerName: 'GLM',
        adapterId: 'zhipu-coding-plan',
        fetchedAt: NOW,
        error: { kind: 'no-credential', message: 'missing key' },
      }],
    }, NOW)
    expect(built.data['p0.error']).toBe('未配置 API Key')
  })

  it('summarizes the shortest window in the strip', () => {
    expect(buildNativeStripText(GLIM_SNAPSHOT)).toBe('GLM Coding Plan 93%')
    expect(buildNativeStripText({ status: 'disabled', intervalSec: 60 })).toBe('额度 · 暂无数据')
    expect(buildNativeStripText({ status: 'ok', fetchedAt: NOW, intervalSec: 60, items: [] }, 'en-US')).toBe('No quota data')
  })
})

describe('dsh-go native entry', () => {
  it('registers one strip and one panel through ctx.inject([dshGo])', () => {
    const strips = new Map<string, unknown>()
    const panels = new Map<string, unknown>()
    const bridge: DshGoBridge = {
      strip: (id, feed) => { strips.set(id, feed) },
      panel: (id, spec) => { panels.set(id, spec) },
    }
    const callback = vi.fn((_deps: string[], fn: (ctx: { dshGo: DshGoBridge }) => void) => fn({ dshGo: bridge }))
    apply({ inject: callback } as never)
    expect(name).toBe('token-usage-dsh-go')
    expect(callback).toHaveBeenCalledTimes(1)
    expect([...strips.keys()]).toEqual(['quota-strip'])
    expect([...panels.keys()]).toEqual(['quota-panel'])
    const panel = panels.get('quota-panel') as { view: () => { type: string }; actions: Record<string, unknown> }
    expect(panel.view().type).toBe('stack')
    expect(panel.actions.refresh).toBeTypeOf('function')
  })
})
