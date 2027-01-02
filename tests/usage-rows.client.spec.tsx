// @vitest-environment jsdom
/**
 * The dashboards' flat row lists: pins the visible contract of the three
 * shapes — the single-line rows (name | relative bar | tokens · cache
 * share | cost), the two-line session rows with their badge and fallback
 * identity (both carried over from the retired session table), the
 * recent-activity sort and the Ctrl affordances (session jump, model
 * filter toggle). The figures cells render plain on every list — a former
 * self-drawn hover popup read as clutter and no list keeps one.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { toggleExcludedCostProvider, type CardFormTarget, type CardFormTargetSnapshot, type SectionValue } from '../src/client/card-form.ts'
import { clearUsageViewCache, getUsageViewCache, setUsageViewCache } from '../src/client/usage-view-cache.ts'
import { UsageRows } from '../src/client/UsageRows.tsx'
import type { RowSort } from '../src/client/UsageRows.tsx'
import { formatCost, formatTokens, formatTtft, hitRateDisplay } from '../src/client/format.ts'
import type { CurrencyView } from '../src/client/format.ts'
import { zh } from '../src/client/locales.ts'
import type { CostedModelRow, CostedProviderRow, ModelPerf, PricingTable, ProjectUsageRow, SessionUsageRow, UsageSummary, UsageTotals } from '../src/wire.ts'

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
  Toast: ({ text }: { text: string }) => <div role="alert">{text}</div>,
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

const VIEW: CurrencyView = { symbol: '￥', rate: 1 }

/** Locale lookup over the real zh dictionary (the key set source of truth),
 * with the `{name}` interpolation the real shell t applies. */
const t = ((key: keyof typeof zh, vars?: Record<string, string>) => {
  let text: string = zh[key]
  if (vars !== undefined) {
    for (const [name, value] of Object.entries(vars)) text = text.replace(`{${name}}`, value)
  }
  return text
}) as unknown as TranslateNS<'token-usage'>

function totals(input: number, output: number, cacheRead = 0, cacheWrite = 0): UsageTotals {
  return { requests: 3, inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite }
}

const PROJECTS: ProjectUsageRow[] = [
  { name: 'big', cwd: 'D:\\Code\\big', sessionCount: 2, totals: totals(1000, 100, 3000), cost: 12.3 },
  { name: '', cwd: undefined, sessionCount: 1, totals: totals(100, 10, 300), cost: 1.2 },
]

const MODELS: CostedModelRow[] = [
  { model: 'glm-4.7', totals: totals(500, 60, 1500), cost: 3.21 },
  { model: 'mystery-model', totals: totals(50, 5), cost: 0 },
]

const RATES: PricingTable = {
  'glm-4.7': { base: { inputPerMillion: 2, outputPerMillion: 8, cacheReadPerMillion: 0.5 }, contextTiers: [], dailySlots: [], timeRules: [] },
}

const NOW = Date.now()

function session(overrides: Partial<SessionUsageRow>): SessionUsageRow {
  return {
    sessionId: 'session-a',
    firstTime: NOW - 3 * 60_000,
    lastTime: NOW - 60_000,
    cost: 0.5,
    totals: totals(10, 2, 40),
    ...overrides,
  }
}

const SESSIONS: SessionUsageRow[] = [
  session({ sessionId: 'aaa-title', title: 'Token 用量页大屏适配', lastTime: NOW - 3 * 3_600_000 }),
  session({ sessionId: 'bbb-fallback', cost: 2.0, lastTime: NOW - 6 * 60_000, childCount: 2, cwd: 'D:\\Code\\deepseek-harness' }),
]

/** A model row carrying performance means (the cost layer's derivation). */
function timedModel(model: string, tokensPerSec: number, firstTokenMs: number, latencyMs: number, samples = 10): CostedModelRow {
  return { model, totals: { ...totals(100, 10), requests: 100 }, cost: 1, perf: { tokensPerSec, firstTokenMs, latencyMs, samples, timedRequests: samples } }
}

/** The dashed jump affordance class on a session/model name button. */
const jumpableClassOf = (name: string): string | null =>
  screen.getByRole('button', { name }).className

describe('UsageRows', () => {
  afterEach(() => { cleanup() })

  it('renders single-line project rows with a relative bar scaled to the tallest row', () => {
    const { container } = render(
      <UsageRows kind="project" projectRows={PROJECTS} costState="ready" view={VIEW} t={t} />,
    )
    const fills = container.querySelectorAll('span[class*="fill"]') as NodeListOf<HTMLElement>
    expect(fills).toHaveLength(2)
    expect(fills[0]!.style.width).toBe('100%')
    expect(fills[1]!.style.width).toBe(`${(410 / 4100) * 100}%`)
    // Figures cell: total tokens · 缓 <hit-rate> — computed by the shared
    // display helpers so the demo's「41.2M · 缓 97.2%」grammar holds.
    const list = screen.getByRole('list', { name: zh['byProject.title'] })
    const big = within(list).getByText('big').closest('div')!
    const hit = hitRateDisplay(PROJECTS[0]!.totals).text
    expect(big.textContent).toContain(`${formatTokens(4100)} · ${zh['stat.cacheRead']} ${hit}`)
    expect(big.textContent).toContain(formatCost(12.3, VIEW))
  })

  it('labels the cwd-less project bucket with the untitled-directory name', () => {
    render(<UsageRows kind="project" projectRows={PROJECTS} costState="ready" view={VIEW} t={t} />)
    expect(screen.getByText(zh['session.untitledDir'])).toBeTruthy()
  })

  it('opens the price dialog from a priced model name and dashes the unpriced one', () => {
    const onModelName = vi.fn()
    render(
      <UsageRows kind="model" modelRows={MODELS} pricing={RATES} costState="ready" view={VIEW} t={t} onModelName={onModelName} />,
    )
    const priced = screen.getByRole('button', { name: zh['pricing.view'].replace('{model}', 'glm-4.7') })
    fireEvent.click(priced)
    expect(onModelName).toHaveBeenCalledWith('glm-4.7')
    // Unpriced: no button (the tag renders instead) and the cost cell dashes.
    expect(screen.queryByRole('button', { name: zh['pricing.view'].replace('{model}', 'mystery-model') })).toBeNull()
    expect(screen.getByText('mystery-model')).toBeTruthy()
    const list = screen.getByRole('list', { name: zh['byModel.title'] })
    const mystery = within(list).getByText('mystery-model').closest('div[class*="row"]')!
    expect(within(mystery).getByText('—')).toBeTruthy()
  })

  it('renders the figures cells plain — no hover tooltip on any list', () => {
    const { container } = render(
      <UsageRows kind="model" modelRows={MODELS} pricing={RATES} costState="ready" view={VIEW} t={t} />,
    )
    // The former four-bucket popup read as clutter, so every list renders
    // the figures cell inert: hovering opens nothing.
    fireEvent.mouseEnter(container.querySelectorAll('span[class*="rowNums"]')[0]!)
    expect(screen.queryByRole('tooltip')).toBeNull()
    const sessions = render(
      <UsageRows kind="session" sessionRows={SESSIONS} costState="ready" view={VIEW} t={t} />,
    )
    fireEvent.mouseEnter(sessions.container.querySelectorAll('span[class*="rowNums"]')[0]!)
    expect(screen.queryByRole('tooltip')).toBeNull()
    cleanup()
    // A non-ready cost layer still dashes the cost cell entirely.
    const projects = render(
      <UsageRows kind="project" projectRows={PROJECTS} costState="pricing-unavailable" view={VIEW} t={t} />,
    )
    expect(within(projects.getByRole('list')).getAllByText('—').length).toBeGreaterThan(0)
  })

  it('renders two-line session rows with badge, fallback identity and the sub line', () => {
    render(
      <UsageRows kind="session" sessionRows={SESSIONS} sort="cost" costState="ready" view={VIEW} t={t} />,
    )
    const list = screen.getByRole('list', { name: zh['bySession.title'] })
    expect(within(list).getByText('Token 用量页大屏适配')).toBeTruthy()
    // Fallback identity: short id + day span (the retired table's rule).
    expect(within(list).getByText(/bbb-fall… · /)).toBeTruthy()
    // The child-count badge rides on the titled row only when present.
    expect(within(list).getByText(zh['view.subagents.nested'].replace('{count}', '2'))).toBeTruthy()
    // Sub line: directory tail · relative activity (the tokens moved up to
    // the figures cell, the same cell grammar the project rows read).
    expect(within(list).getByText(`deepseek-harness · ${zh['time.minutesAgo'].replace('{count}', '6')}`)).toBeTruthy()
    // Figures cell on the top line: total tokens · 缓 <hit-rate>, the same
    // compact cell grammar the project rows render.
    const titledRow = within(list).getByText('Token 用量页大屏适配').closest('div')!.parentElement!
    const hit = hitRateDisplay(SESSIONS[0]!.totals).text
    expect(titledRow.textContent).toContain(`${formatTokens(52)} · ${zh['stat.cacheRead']} ${hit}`)
    // Cost passes through (cost-desc = the served order).
    expect(within(list).getAllByText(formatCost(2.0, VIEW)).length).toBeGreaterThan(0)
  })

  it('labels a worktree-checkout session with its repository tail, not the branch directory', () => {
    // A dsh-worktree project-layout checkout: the sub line's directory tail
    // must belong to the repository (dsh-session-tools), matching the
    // project dimension's fold.
    render(
      <UsageRows
        kind="session"
        sessionRows={[session({
          sessionId: 'wt', title: '开源发布 0.1.0 与市场收录',
          cwd: 'D:\\Code\\dsh-session-tools\\.dsh\\gitworktree\\feature-dsh-market-publish',
        })]}
        costState="ready" view={VIEW} t={t}
      />,
    )
    const list = screen.getByRole('list', { name: zh['bySession.title'] })
    expect(within(list).getByText(/dsh-session-tools · /u)).toBeTruthy()
    expect(within(list).queryByText(/feature-dsh-market-publish/u)).toBeNull()
  })

  it('re-sorts sessions by last activity under the recent pick', () => {
    const { rerender } = render(
      <UsageRows kind="session" sessionRows={SESSIONS} sort="cost" costState="ready" view={VIEW} t={t} />,
    )
    const orderOf = (): string[] =>
      (screen.getByRole('list', { name: zh['bySession.title'] }).textContent?.match(/Token 用量页大屏适配|bbb-fall…/gu) ?? [])
    // cost = served order straight through.
    expect(orderOf()).toEqual(['Token 用量页大屏适配', 'bbb-fall…'])
    rerender(
      <UsageRows kind="session" sessionRows={SESSIONS} sort={'recent' as RowSort} costState="ready" view={VIEW} t={t} />,
    )
    expect(orderOf()).toEqual(['bbb-fall…', 'Token 用量页大屏适配'])
  })

  it('re-sorts every kind under the token and cost picks', () => {
    // Fixtures whose token order and cost order disagree, so each pick is
    // observable: the token crown and the cost crown belong to different
    // rows.
    const projectA: ProjectUsageRow = { name: 'alpha', cwd: 'D:\\Code\\alpha', sessionCount: 1, totals: totals(1000, 0), cost: 1 }
    const projectB: ProjectUsageRow = { name: 'beta', cwd: 'D:\\Code\\beta', sessionCount: 1, totals: totals(500, 0), cost: 9 }
    const modelA: CostedModelRow = { model: 'model-a', totals: totals(1000, 0), cost: 2 }
    const modelB: CostedModelRow = { model: 'model-b', totals: totals(500, 0), cost: 8 }
    const sessionA = session({ sessionId: 'sa', title: '甲会话', totals: totals(100, 0), cost: 0.1, lastTime: NOW - 60_000 })
    const sessionB = session({ sessionId: 'sb', title: '乙会话', totals: totals(50, 0), cost: 5, lastTime: NOW - 3_600_000 })
    const orderOf = (kind: 'project' | 'model' | 'session'): string[] => {
      const label = kind === 'project' ? zh['byProject.title'] : kind === 'model' ? zh['byModel.title'] : zh['bySession.title']
      return (screen.getByRole('list', { name: label }).textContent?.match(/alpha|beta|model-a|model-b|甲会话|乙会话/gu) ?? [])
    }
    // Projects: `tokens` passes the fold's native order through; `cost`
    // re-sorts.
    const projects = render(
      <UsageRows kind="project" projectRows={[projectA, projectB]} sort="tokens" costState="ready" view={VIEW} t={t} />,
    )
    expect(orderOf('project')).toEqual(['alpha', 'beta'])
    // The bars scale in the active sort's own unit: under the tokens pick
    // alpha crowns at 100% and beta bars at half.
    let fills = projects.container.querySelectorAll('span[class*="fill"]')
    expect(fills[0]!.style.width).toBe('100%')
    expect(fills[1]!.style.width).toBe('50%')
    projects.rerender(
      <UsageRows kind="project" projectRows={[projectA, projectB]} sort="cost" costState="ready" view={VIEW} t={t} />,
    )
    expect(orderOf('project')).toEqual(['beta', 'alpha'])
    // Under the cost pick the bars re-scale to cost — beta crowns at 100%,
    // alpha shrinks to its cost share (the bars never contradict the order).
    fills = projects.container.querySelectorAll('span[class*="fill"]')
    expect(fills[0]!.style.width).toBe('100%')
    expect(fills[1]!.style.width).toBe(`${(1 / 9) * 100}%`)
    projects.unmount()
    // Models arrive request-count descending, so both picks re-sort.
    const models = render(
      <UsageRows kind="model" modelRows={[modelA, modelB]} sort="cost" costState="ready" view={VIEW} t={t} />,
    )
    expect(orderOf('model')).toEqual(['model-b', 'model-a'])
    models.rerender(
      <UsageRows kind="model" modelRows={[modelA, modelB]} sort="tokens" costState="ready" view={VIEW} t={t} />,
    )
    expect(orderOf('model')).toEqual(['model-a', 'model-b'])
    models.unmount()
    // Sessions: tokens re-sorts against the served cost order (the fixture
    // arrives cost-descending, which `cost` passes straight through);
    // recent uses the newer lastTime.
    const sessions = render(
      <UsageRows kind="session" sessionRows={[sessionB, sessionA]} sort="tokens" costState="ready" view={VIEW} t={t} />,
    )
    expect(orderOf('session')).toEqual(['甲会话', '乙会话'])
    sessions.rerender(
      <UsageRows kind="session" sessionRows={[sessionB, sessionA]} sort="cost" costState="ready" view={VIEW} t={t} />,
    )
    expect(orderOf('session')).toEqual(['乙会话', '甲会话'])
    sessions.rerender(
      <UsageRows kind="session" sessionRows={[sessionB, sessionA]} sort="recent" costState="ready" view={VIEW} t={t} />,
    )
    expect(orderOf('session')).toEqual(['甲会话', '乙会话'])
  })

  it('renders the performance view as one speed line per model, the cost column dropped', () => {
    const fast = timedModel('fast-model', 177, 1200, 9300)
    const slow = timedModel('slow-model', 53, 3900, 10900)
    const thin = timedModel('thin-model', 52, 1000, 2000, 2)
    const blind: CostedModelRow = { model: 'blind-model', totals: totals(100, 10), cost: 1 }
    const { container } = render(
      <UsageRows kind="model" modelRows={[slow, fast, blind, thin]} pricing={RATES} perfView={true} costState="ready" view={VIEW} t={t} />,
    )
    const list = screen.getByRole('list', { name: zh['byModel.title'] })
    // Speed ranking over the ranked rows; the below-threshold and
    // timing-less rows sink below them, name-ordered among their own
    // group. (nameText, not rowName — the rowName cell also carries tags.)
    const names = [...list.querySelectorAll('span[class*="nameText"], button[class*="nameText"]')].map(el => el.textContent)
    expect(names).toEqual(['fast-model', 'slow-model', 'blind-model', 'thin-model'])
    const text = list.textContent ?? ''
    expect(text).toContain('177 tok/s')
    expect(text).toContain(`${zh['perf.first']} ${formatTtft(1200)}`)
    expect(text).toContain(`${zh['perf.avgLatency']} ${formatTtft(9300)}`)
    // Only timed requests count toward the performance view, even when
    // the model's total request count includes older untimed calls.
    expect(text).toContain(zh['perf.requestCount'].replace('{count}', '10'))
    expect(text).not.toContain(zh['perf.requestCount'].replace('{count}', '100'))
    // Below the sample threshold: speed + 「样本不足」 + count, no means.
    expect(text).toContain(`52 tok/s · ${zh['perf.lowSamples']} · ${zh['perf.requestCount'].replace('{count}', '2')}`)
    expect(text).not.toContain(`${zh['perf.avgLatency']} ${formatTtft(2000)}`)
    // No timing at all renders its own dim label, count included.
    expect(text).toContain(`${zh['perf.noTiming']} · ${zh['perf.requestCount'].replace('{count}', '0')}`)
    // The cost column drops under the perf pick — the row ends at its
    // figures cell.
    expect(container.querySelectorAll('span[class*="rowCost"]')).toHaveLength(0)
    // Only the ranked rows render bars, scaled by mean speed; the dimmed
    // rows drop the track entirely.
    const fills = container.querySelectorAll('span[class*="fill"]') as NodeListOf<HTMLElement>
    expect(fills).toHaveLength(2)
    expect(fills[0]!.style.width).toBe('100%')
    expect(fills[1]!.style.width).toBe(`${(53 / 177) * 100}%`)
  })

  it('expands a multi-provider model into indented provider speed subrows under its aggregate', () => {
    const perf = (tokensPerSec: number, samples: number): {
      tokensPerSec: number
      firstTokenMs: number
      latencyMs: number
      timedRequests: number
      samples: number
    } => ({ tokensPerSec, firstTokenMs: 500, latencyMs: 1500, timedRequests: samples, samples })
    const shared: CostedModelRow = {
      model: 'shared-model',
      totals: { ...totals(100, 10), requests: 100 },
      cost: 1,
      perf: perf(75, 10),
      perfByProvider: [
        { provider: 'slow', perf: perf(50, 5) },
        { provider: 'fast', perf: perf(100, 5) },
        // High speed but too few samples: dimmed, no bar, not on the bar scale.
        { provider: 'thin', perf: perf(200, 2) },
        // The unattributed remainder sinks last and never draws a bar.
        { provider: '', perf: perf(400, 5) },
        // Defensive: a route with no performance figure never renders an
        // empty 「无计时数据」 subrow.
        { provider: 'blind', perf: undefined },
      ],
    }
    const solo: CostedModelRow = {
      ...timedModel('solo-model', 120, 500, 1500),
      perfByProvider: [
        { provider: 'solo-route', perf: perf(120, 10) },
        { provider: 'solo-blind', perf: undefined },
      ],
    }
    const { container } = render(
      <UsageRows
        kind="model"
        modelRows={[solo, shared]}
        providerNames={{ fast: 'Fast 官方', slow: 'Slow 中转' }}
        perfView={true}
        costState="ready"
        view={VIEW}
        t={t}
      />,
    )
    const list = screen.getByRole('list', { name: zh['byModel.title'] })
    // Models still rank by their aggregate speed; a single-provider model
    // keeps its compact line and never prints the provider label.
    const soloRow = within(list).getByText('solo-model').closest('div[class*="row"]')!
    const sharedRow = within(list).getByText('shared-model').closest('div[class*="row"]')!
    expect(soloRow.textContent).toContain('120 tok/s')
    expect(sharedRow.textContent).toContain('75 tok/s')
    expect(list.textContent).not.toContain('solo-route')
    expect(list.textContent).not.toContain('solo-blind')
    // Provider subrows: ranked first by descending speed, then low-sample
    // name-ordered, then the unattributed remainder last. Routes without
    // performance data ('blind') are filtered out.
    const subrows = [...list.querySelectorAll('[data-provider-subrow]')] as HTMLElement[]
    expect(subrows.map(el => el.getAttribute('data-provider-subrow'))).toEqual(['fast', 'slow', 'thin', '\u0000'])
    expect(list.textContent).not.toContain('blind')
    expect(subrows[0]!.textContent).toContain('Fast 官方')
    expect(subrows[0]!.textContent).toContain('100 tok/s')
    expect(subrows[0]!.textContent).toContain(`${zh['perf.first']} ${formatTtft(500)}`)
    expect(subrows[1]!.textContent).toContain('Slow 中转')
    expect(subrows[1]!.textContent).toContain('50 tok/s')
    // Unknown display names fall back to the route key.
    expect(subrows[2]!.textContent).toContain('thin')
    expect(subrows[2]!.textContent).toContain(zh['perf.lowSamples'])
    expect(subrows[3]!.textContent).toContain(zh['byProvider.unattributed'])
    // Bars share one scale across model headers and provider subrows; the
    // low-sample and unattributed subrows render no track at all.
    const fills = [...container.querySelectorAll('span[class*="fill"]')] as HTMLElement[]
    expect(fills).toHaveLength(4)
    expect(fills[0]!.style.width).toBe('100%')
    expect(fills[1]!.style.width).toBe(`${(75 / 120) * 100}%`)
    expect(fills[2]!.style.width).toBe(`${(100 / 120) * 100}%`)
    expect(fills[3]!.style.width).toBe(`${(50 / 120) * 100}%`)
    expect(subrows[2]!.querySelector('span[class*="track"]')).toBeNull()
    expect(subrows[3]!.querySelector('span[class*="track"]')).toBeNull()
  })

  it('ranks and scales the performance view by effective speed including first-token wait', () => {
    const perf = (
      tokensPerSec: number,
      effectiveTokensPerSec: number,
      firstTokenMs: number,
      latencyMs: number,
      samples: number,
    ): ModelPerf => ({
      tokensPerSec,
      effectiveTokensPerSec,
      firstTokenMs,
      latencyMs,
      timedRequests: samples,
      samples,
    })
    const model: CostedModelRow = {
      model: 'deepseek-v4.1-flash',
      totals: { ...totals(100, 10), requests: 200 },
      cost: 1,
      perf: perf(225, 120, 2300, 6900, 200),
      perfByProvider: [
        // Higher decode speed, but its 5s first-token wait makes it feel
        // slower end to end than the faster-starting route below.
        { provider: 'long-ttft', perf: perf(238, 40, 5000, 8200, 77) },
        { provider: 'short-ttft', perf: perf(217, 140, 800, 6200, 131) },
      ],
    }
    const { container } = render(
      <UsageRows
        kind="model"
        modelRows={[model]}
        providerNames={{ 'long-ttft': 'Magpie', 'short-ttft': 'qwen-token-plan-cn' }}
        perfView={true}
        costState="ready"
        view={VIEW}
        t={t}
      />,
    )
    const list = screen.getByRole('list', { name: zh['byModel.title'] })
    const subrows = [...list.querySelectorAll('[data-provider-subrow]')] as HTMLElement[]
    expect(subrows.map(el => el.getAttribute('data-provider-subrow'))).toEqual(['short-ttft', 'long-ttft'])
    const text = list.textContent ?? ''
    // The primary displayed speed is the effective one, not the decode-only
    // mean (238 / 217 tok/s must not appear as the headline figures).
    expect(text).toContain('120 tok/s')
    expect(text).toContain('140 tok/s')
    expect(text).toContain('40 tok/s')
    expect(text).not.toContain('238 tok/s')
    expect(text).not.toContain('217 tok/s')
    expect(text).toContain('Magpie')
    expect(text).toContain('qwen-token-plan-cn')
    // Bars share the effective-speed scale: model header, then subrows by
    // effective speed (140 crowns at 100%).
    const fills = [...container.querySelectorAll('span[class*="fill"]')] as HTMLElement[]
    expect(fills).toHaveLength(3)
    expect(fills[0]!.style.width).toBe(`${(120 / 140) * 100}%`)
    expect(fills[1]!.style.width).toBe('100%')
    expect(fills[2]!.style.width).toBe(`${(40 / 140) * 100}%`)
  })

  it('switches the performance view to decode speed for ranking, bars and headline figures', () => {
    const perf = (
      tokensPerSec: number,
      effectiveTokensPerSec: number,
      firstTokenMs: number,
      latencyMs: number,
      samples: number,
    ): ModelPerf => ({
      tokensPerSec,
      effectiveTokensPerSec,
      firstTokenMs,
      latencyMs,
      timedRequests: samples,
      samples,
    })
    const model: CostedModelRow = {
      model: 'deepseek-v4.1-flash',
      totals: { ...totals(100, 10), requests: 200 },
      cost: 1,
      perf: perf(225, 120, 2300, 6900, 200),
      perfByProvider: [
        { provider: 'long-ttft', perf: perf(238, 40, 5000, 8200, 77) },
        { provider: 'short-ttft', perf: perf(217, 140, 800, 6200, 131) },
      ],
    }
    const { container } = render(
      <UsageRows
        kind="model"
        modelRows={[model]}
        providerNames={{ 'long-ttft': 'Magpie', 'short-ttft': 'qwen-token-plan-cn' }}
        perfView={true}
        perfSpeedMode="decode"
        costState="ready"
        view={VIEW}
        t={t}
      />,
    )
    const list = screen.getByRole('list', { name: zh['byModel.title'] })
    const subrows = [...list.querySelectorAll('[data-provider-subrow]')] as HTMLElement[]
    // Decode-only ordering puts the higher raw-decode route first again.
    expect(subrows.map(el => el.getAttribute('data-provider-subrow'))).toEqual(['long-ttft', 'short-ttft'])
    const text = list.textContent ?? ''
    expect(text).toContain('225 tok/s')
    expect(text).toContain('238 tok/s')
    expect(text).toContain('217 tok/s')
    expect(text).not.toContain('120 tok/s')
    expect(text).not.toContain('140 tok/s')
    expect(text).not.toContain('40 tok/s')
    const fills = [...container.querySelectorAll('span[class*="fill"]')] as HTMLElement[]
    expect(fills).toHaveLength(3)
    expect(fills[0]!.style.width).toBe(`${(225 / 238) * 100}%`)
    expect(fills[1]!.style.width).toBe('100%')
    expect(fills[2]!.style.width).toBe(`${(217 / 238) * 100}%`)
  })

  it('opens a listed session only while Ctrl is held', () => {
    const sessionListed = vi.fn(() => true)
    const onSessionOpen = vi.fn()
    render(
      <UsageRows
        kind="session"
        sessionRows={SESSIONS}
        costState="ready"
        view={VIEW}
        t={t}
        sessionListed={sessionListed}
        onSessionOpen={onSessionOpen}
      />,
    )
    const title = screen.getByRole('button', { name: 'Token 用量页大屏适配' })
    // Plain click: inert (no click handler bound while Ctrl is up).
    fireEvent.click(title)
    expect(onSessionOpen).not.toHaveBeenCalled()
    // Ctrl held (the mousemove listener is the truth source while hovering).
    fireEvent(window, new MouseEvent('mousemove', { ctrlKey: true }))
    expect(jumpableClassOf('Token 用量页大屏适配')).toContain('jumpable')
    fireEvent.click(title)
    expect(onSessionOpen).toHaveBeenCalledWith('aaa-title')
    // Releasing Ctrl retires the affordance.
    fireEvent(window, new MouseEvent('mousemove', {}))
    expect(jumpableClassOf('Token 用量页大屏适配')).not.toContain('jumpable')
  })

  it('never invites the session jump for sessions the controller does not list', () => {
    render(
      <UsageRows
        kind="session"
        sessionRows={SESSIONS}
        costState="ready"
        view={VIEW}
        t={t}
        sessionListed={() => false}
        onSessionOpen={vi.fn()}
      />,
    )
    fireEvent(window, new MouseEvent('mousemove', { ctrlKey: true }))
    expect(jumpableClassOf('Token 用量页大屏适配')).not.toContain('jumpable')
  })

  it('toggles the model filter while Ctrl is held, the plain click keeping the price dialog', () => {
    const onToggleModel = vi.fn()
    const onModelName = vi.fn()
    render(
      <UsageRows
        kind="model"
        modelRows={MODELS}
        pricing={RATES}
        costState="ready"
        view={VIEW}
        t={t}
        onToggleModel={onToggleModel}
        onModelName={onModelName}
      />,
    )
    const name = screen.getByRole('button', { name: zh['pricing.view'].replace('{model}', 'glm-4.7') })
    // Plain click still opens the price dialog.
    fireEvent.click(name)
    expect(onModelName).toHaveBeenCalledTimes(1)
    expect(onToggleModel).not.toHaveBeenCalled()
    // Ctrl held: the affordance flips to the filter toggle (label included).
    fireEvent(window, new MouseEvent('mousemove', { ctrlKey: true }))
    const filtered = screen.getByRole('button', { name: zh['model.ctrlHint'] })
    expect(filtered.className).toContain('jumpable')
    fireEvent.click(filtered)
    expect(onToggleModel).toHaveBeenCalledWith('glm-4.7')
    expect(onModelName).toHaveBeenCalledTimes(1)
  })

  it('renders the empty hint when the list has no rows', () => {
    render(<UsageRows kind="project" projectRows={[]} costState="ready" view={VIEW} t={t} />)
    expect(screen.getByText(zh['chart.empty'])).toBeTruthy()
  })

  it('renders provider switches for named providers when writable, disables row while pending, and renders muted excluded costs', async () => {
    const rows: CostedProviderRow[] = [
      { provider: 'zhipu-plan', totals: totals(1000, 200), cost: 0, excludedCost: 14.5, costExcluded: true },
      { provider: 'deepseek-api', totals: totals(800, 100), cost: 2.35 },
      { provider: 'mystery-plan', totals: totals(300, 50), cost: 0, costExcluded: true },
      { provider: '', totals: totals(100, 20), cost: 0.42 },
    ]
    let resolveToggle!: (ok: boolean) => void
    const onToggle = vi.fn(() => new Promise<boolean>(resolve => { resolveToggle = resolve }))

    render(
      <UsageRows
        kind="provider"
        providerRows={rows}
        providerNames={{ 'zhipu-plan': '智谱 Coding Plan', 'deepseek-api': 'DeepSeek API' }}
        costState="ready"
        view={VIEW}
        t={t}
        onToggleProviderCost={onToggle}
      />,
    )

    const list = screen.getByRole('list', { name: zh['byProvider.title'] })
    const switches = within(list).getAllByRole('switch')
    // Only the 3 named providers render switches; unattributed ('') never renders a switch.
    expect(switches).toHaveLength(3)

    const zhipuSwitch = within(list).getByRole('switch', { name: '智谱 Coding Plan：计入费用' }) as HTMLButtonElement
    const deepseekSwitch = within(list).getByRole('switch', { name: 'DeepSeek API：计入费用' }) as HTMLButtonElement
    expect(zhipuSwitch.getAttribute('aria-checked')).toBe('false')
    expect(deepseekSwitch.getAttribute('aria-checked')).toBe('true')

    // Excluded priced provider shows strikethrough excludedCost + 「不计入」 badge.
    const zhipuRow = zhipuSwitch.closest('[role="listitem"]')!
    expect(zhipuRow.textContent).toContain('14.50￥')
    expect(zhipuRow.textContent).toContain('不计入')

    // Excluded unpriced provider (no excludedCost) shows dash + 「不计入」 badge.
    const mysterySwitch = within(list).getByRole('switch', { name: 'mystery-plan：计入费用' })
    const mysteryRow = mysterySwitch.closest('[role="listitem"]')!
    expect(mysteryRow.textContent).toContain('—')
    expect(mysteryRow.textContent).toContain('不计入')

    // Unattributed row keeps its cost and has no switch.
    const unattrRow = within(list).getByText(zh['byProvider.unattributed']).closest('[role="listitem"]')!
    expect(unattrRow.textContent).toContain('0.42￥')
    expect(within(unattrRow as HTMLElement).queryByRole('switch')).toBeNull()

    // Clicking a switch disables that row's switch until the promise settles.
    fireEvent.click(zhipuSwitch)
    expect(onToggle).toHaveBeenCalledWith('zhipu-plan', true)
    expect(zhipuSwitch.disabled).toBe(true)
    expect(deepseekSwitch.disabled).toBe(false)

    resolveToggle(true)
    await waitFor(() => { expect(zhipuSwitch.disabled).toBe(false) })
  })

  it('omits provider switches when read-only / no toggle callback is provided', () => {
    const rows: CostedProviderRow[] = [
      { provider: 'zhipu-plan', totals: totals(1000, 200), cost: 0, excludedCost: 14.5, costExcluded: true },
    ]
    render(<UsageRows kind="provider" providerRows={rows} costState="ready" view={VIEW} t={t} />)
    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.getByText('14.50￥')).toBeTruthy()
    expect(screen.getByText('不计入')).toBeTruthy()
  })

  it.each(['refuses', 'throws'] as const)('restores the last verified row when a second toggle %s', async behavior => {
    const rows: CostedProviderRow[] = [{ provider: 'plan', totals: totals(1000, 200), cost: 14.5 }]
    const onToggle = vi.fn<(provider: string, include: boolean) => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockImplementationOnce(() => {
        if (behavior === 'throws') throw new Error('host failure')
        return Promise.resolve(false)
      })
    render(<UsageRows kind="provider" providerRows={rows} costState="ready" view={VIEW} t={t} onToggleProviderCost={onToggle} />)

    const rowSwitch = screen.getByRole<HTMLButtonElement>('switch', { name: 'plan：计入费用' })
    fireEvent.click(rowSwitch)
    await waitFor(() => { expect(rowSwitch.disabled).toBe(false) })
    expect(rowSwitch.getAttribute('aria-checked')).toBe('false')

    fireEvent.click(rowSwitch)
    await waitFor(() => { expect(rowSwitch.disabled).toBe(false) })
    expect(onToggle.mock.calls).toEqual([['plan', false], ['plan', true]])
    expect(rowSwitch.getAttribute('aria-checked')).toBe('false')
    expect(screen.getByText(zh['providerCost.excludedBadge'])).toBeTruthy()
  })

  it('gates UnpricedModelTag on unpricedModels and renders excluded reference cost for allCostExcluded models', () => {
    const rows: CostedModelRow[] = [
      { model: 'glm-4.7', totals: totals(500, 60), cost: 0, excludedCost: 6.4, allCostExcluded: true },
      { model: 'excluded-unpriced', totals: totals(200, 20), cost: 0, allCostExcluded: true },
      { model: 'billed-unpriced', totals: totals(100, 10), cost: 0 },
    ]
    render(
      <UsageRows
        kind="model"
        modelRows={rows}
        pricing={RATES}
        unpricedModels={['billed-unpriced']}
        costState="ready"
        view={VIEW}
        t={t}
      />,
    )
    const list = screen.getByRole('list', { name: zh['byModel.title'] })
    const glmRow = within(list).getByText('glm-4.7').closest('[role="listitem"]')!
    expect(glmRow.textContent).toContain('6.40￥')
    expect(glmRow.textContent).toContain('不计入')

    const exclUnpricedRow = within(list).getByText('excluded-unpriced').closest('[role="listitem"]')!
    expect(exclUnpricedRow.textContent).toContain('—')
    expect(exclUnpricedRow.textContent).toContain('不计入')
    expect(within(exclUnpricedRow as HTMLElement).queryByText(zh['pricing.unpriced'])).toBeNull()

    const billedUnpricedRow = within(list).getByText('billed-unpriced').closest('[role="listitem"]')!
    expect(within(billedUnpricedRow as HTMLElement).getByText(zh['pricing.unpriced'])).toBeTruthy()
  })
})

describe('toggleExcludedCostProvider serialized queue & inheritance', () => {
  afterEach(() => {
    clearUsageViewCache()
    vi.restoreAllMocks()
  })

  function createDeferredTarget(initial: {
    value?: SectionValue
    user?: Record<string, unknown>
    base?: SectionValue
    writable?: boolean
  }) {
    let snap: CardFormTargetSnapshot<SectionValue> & { base?: SectionValue } = {
      status: 'ready',
      writable: initial.writable ?? true,
      value: initial.value ?? {},
      user: initial.user,
      ...(initial.base !== undefined ? { base: initial.base } : {}),
    }
    const listeners = new Set<() => void>()
    const setLog: Array<{ field: string; value: unknown }> = []
    const unsetLog: string[] = []
    let releaseFirst!: () => void
    let holdFirst = false
    const target: CardFormTarget<SectionValue> = {
      getSnapshot: () => snap,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      set: vi.fn(async (field: string, value: unknown) => {
        setLog.push({ field, value })
        if (holdFirst) {
          holdFirst = false
          await new Promise<void>(resolve => { releaseFirst = resolve })
        }
        snap = {
          ...snap,
          user: { ...(snap.user as Record<string, unknown> | undefined), [field]: value },
          value: { ...snap.value, [field]: value },
        }
        return true
      }),
      unset: vi.fn(async (field: string) => {
        unsetLog.push(field)
        const nextUser = { ...(snap.user as Record<string, unknown> | undefined) }
        delete nextUser[field]
        const nextVal = { ...snap.value }
        delete (nextVal as Record<string, unknown>)[field]
        const inherited = (snap.base as Record<string, unknown> | undefined)?.[field]
        if (inherited !== undefined) (nextVal as Record<string, unknown>)[field] = inherited
        snap = {
          ...snap,
          user: Object.keys(nextUser).length > 0 ? nextUser : undefined,
          value: nextVal,
        }
        return true
      }),
    }
    return {
      target,
      setLog,
      unsetLog,
      holdNextSet: () => { holdFirst = true },
      releaseHeldSet: () => { releaseFirst() },
    }
  }

  it('serializes rapid concurrent toggles without overwriting earlier updates and invalidates cache', async () => {
    setUsageViewCache('s1', 'session', { totalCost: 5 } as UsageSummary)
    const onChanged = vi.fn()
    window.addEventListener('token-usage:excluded-cost-providers-changed', onChanged)
    try {
      const { target, setLog, holdNextSet, releaseHeldSet } = createDeferredTarget({ value: {}, base: {} })
      holdNextSet()

      const p1 = toggleExcludedCostProvider(target, 'provider-a', false)
      const p2 = toggleExcludedCostProvider(target, 'provider-b', false)

      await waitFor(() => { expect(setLog).toHaveLength(1) })
      expect(setLog[0]).toEqual({ field: 'excludedCostProviders', value: ['provider-a'] })
      // Second click has NOT started writing before first settles.
      expect(setLog).toHaveLength(1)

      releaseHeldSet()
      const [r1, r2] = await Promise.all([p1, p2])
      expect(r1).toBe(true)
      expect(r2).toBe(true)
      expect(setLog).toEqual([
        { field: 'excludedCostProviders', value: ['provider-a'] },
        { field: 'excludedCostProviders', value: ['provider-a', 'provider-b'] },
      ])
      expect(getUsageViewCache('s1', 'session')).toBeUndefined()
      expect(onChanged).toHaveBeenCalledTimes(2)
    } finally {
      window.removeEventListener('token-usage:excluded-cost-providers-changed', onChanged)
    }
  })

  it('rejects empty provider keys and distinguishes unset vs explicit [] over inherited layers', async () => {
    const clean = createDeferredTarget({
      value: { excludedCostProviders: ['p1'] },
      user: { excludedCostProviders: ['p1'] },
      base: {},
    })
    expect(await toggleExcludedCostProvider(clean.target, '', false)).toBe(false)
    expect(clean.setLog).toHaveLength(0)

    // Without inherited non-empty array -> unset
    expect(await toggleExcludedCostProvider(clean.target, 'p1', true)).toBe(true)
    expect(clean.unsetLog).toEqual(['excludedCostProviders'])
    expect(clean.setLog).toHaveLength(0)

    // With inherited non-empty array -> set explicit []
    const inherited = createDeferredTarget({
      value: { excludedCostProviders: ['p1'] },
      base: { excludedCostProviders: ['p1'] },
    })
    expect(await toggleExcludedCostProvider(inherited.target, 'p1', true)).toBe(true)
    expect(inherited.unsetLog).toHaveLength(0)
    expect(inherited.setLog).toEqual([{ field: 'excludedCostProviders', value: [] }])
  })
})

describe('UsageRows provider filter & inline quick search', () => {
  afterEach(() => { cleanup() })

  it('toggles provider filter via row button and Ctrl+click, including missing provider', () => {
    const onToggleProvider = vi.fn()
    const providers: CostedProviderRow[] = [
      { provider: 'ds-main', totals: totals(100, 10), cost: 1 },
      { provider: '', totals: totals(50, 5), cost: 0 },
    ]
    render(
      <UsageRows
        kind="provider"
        providerRows={providers}
        providerNames={{ 'ds-main': 'DeepSeek Official' }}
        selectedProvider="ds-main"
        onToggleProvider={onToggleProvider}
        costState="ready"
        view={VIEW}
        t={t}
      />,
    )

    const activeBtn = screen.getByRole('button', {
      name: zh['provider.clearFilterAria'].replace('{provider}', 'DeepSeek Official'),
    })
    expect(activeBtn.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(activeBtn)
    expect(onToggleProvider).toHaveBeenCalledWith('ds-main')

    const missingBtn = screen.getByRole('button', {
      name: zh['provider.filterAria'].replace('{provider}', zh['byProvider.unattributed']),
    })
    fireEvent.click(missingBtn)
    expect(onToggleProvider).toHaveBeenCalledWith('__missing__')

    fireEvent.keyDown(window, { key: 'Control' })
    const ctrlBtn = screen.getAllByRole('button', { name: zh['provider.ctrlHint'] })[0]!
    fireEvent.click(ctrlBtn)
    expect(onToggleProvider).toHaveBeenCalledTimes(3)
  })

  it('hides search bar when items < 6 and filters case-insensitively when items >= 6', () => {
    const fewSessions = Array.from({ length: 5 }, (_, i) => session({ sessionId: `s-${i}`, title: `Chat ${i}` }))
    const { unmount } = render(
      <UsageRows kind="session" sessionRows={fewSessions} costState="ready" view={VIEW} t={t} />,
    )
    expect(screen.queryByRole('searchbox')).toBeNull()
    unmount()

    const manySessions = Array.from({ length: 6 }, (_, i) =>
      session({
        sessionId: i === 2 ? 'sess-xyz-99' : `sess-${i}`,
        title: i === 1 ? 'Refactor Auth Flow' : `Session ${i}`,
        cwd: i === 3 ? '/work/alpha-repo' : '/work/other',
        modelSummary: i === 4 ? 'claude-sonnet-4' : 'deepseek-chat',
      }),
    )
    render(<UsageRows kind="session" sessionRows={manySessions} costState="ready" view={VIEW} t={t} />)

    const box = screen.getByRole('searchbox', { name: zh['listSearch.placeholder.session'] })
    // Match title (case-insensitive)
    fireEvent.change(box, { target: { value: 'REFACTOR' } })
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    expect(screen.getByText('Refactor Auth Flow')).toBeTruthy()
    // Match ID
    fireEvent.change(box, { target: { value: 'xyz-99' } })
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    // Match project tail
    fireEvent.change(box, { target: { value: 'ALPHA-REPO' } })
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    // Match model
    fireEvent.change(box, { target: { value: 'SONNET' } })
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    // Empty match state + clear button
    fireEvent.change(box, { target: { value: 'no-such-item' } })
    expect(screen.queryAllByRole('listitem')).toHaveLength(0)
    expect(screen.getByText(zh['listSearch.empty'].replace('{query}', 'no-such-item'))).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh['listSearch.clear'] }))
    expect(screen.getAllByRole('listitem')).toHaveLength(6)
    // Escape clears search
    fireEvent.change(box, { target: { value: 'refactor' } })
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    fireEvent.keyDown(box, { key: 'Escape' })
    expect(screen.getAllByRole('listitem')).toHaveLength(6)
  })

  it('matches model aliases and project paths via inline search', () => {
    const manyModels: CostedModelRow[] = Array.from({ length: 6 }, (_, i) => ({
      model: i === 0 ? 'deepseek-v4-pro' : `model-${i}`,
      totals: totals(100 + i, 10),
      cost: 1,
    }))
    const { unmount } = render(
      <UsageRows
        kind="model"
        modelRows={manyModels}
        modelResolutions={[
          { rawName: 'ds-pro-alias', status: 'matched', modelId: 'deepseek-v4-pro', strippedPrefix: false, candidates: [] },
        ]}
        costState="ready"
        view={VIEW}
        t={t}
      />,
    )
    const modelBox = screen.getByRole('searchbox', { name: zh['listSearch.placeholder.model'] })
    fireEvent.change(modelBox, { target: { value: 'DS-PRO-ALIAS' } })
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    expect(screen.getByText('deepseek-v4-pro')).toBeTruthy()
    // Clear via × button
    fireEvent.click(screen.getByRole('button', { name: zh['listSearch.clearAria'] }))
    expect(screen.getAllByRole('listitem')).toHaveLength(6)
    unmount()

    const manyProjects: ProjectUsageRow[] = Array.from({ length: 6 }, (_, i) => ({
      name: `proj-${i}`,
      cwd: i === 5 ? '/Users/dev/secret-workspace' : `/Users/dev/p-${i}`,
      sessionCount: 1,
      totals: totals(100, 10),
      cost: 1,
    }))
    render(<UsageRows kind="project" projectRows={manyProjects} costState="ready" view={VIEW} t={t} />)
    const projBox = screen.getByRole('searchbox', { name: zh['listSearch.placeholder.project'] })
    fireEvent.change(projBox, { target: { value: 'SECRET-WORKSPACE' } })
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    expect(screen.getByText('proj-5')).toBeTruthy()
  })

  it('renders multiplier badge and list-price tooltip on discounted provider rows only', () => {
    const providers: CostedProviderRow[] = [
      { provider: 'relay-half', totals: totals(100, 10), cost: 5 },
      { provider: 'excluded-sub', totals: totals(80, 10), cost: 0, costExcluded: true, excludedCost: 4 },
      { provider: 'official', totals: totals(60, 10), cost: 2 },
    ]
    render(
      <UsageRows
        kind="provider"
        providerRows={providers}
        providerNames={{ 'relay-half': 'Relay Half', official: 'Official' }}
        providerCostMultipliers={{ 'relay-half': 0.5, 'excluded-sub': 0.3, official: 1 }}
        costState="ready"
        view={VIEW}
        t={t}
      />,
    )

    const badge = document.querySelector('[data-multiplier-badge="0.5"]') as HTMLElement
    expect(badge).not.toBeNull()
    expect(badge.textContent).toBe('×0.5')
    expect(badge.getAttribute('title')).toContain('0.5×')
    expect(badge.getAttribute('title')).toContain('10')
    expect(document.querySelector('[data-multiplier-badge="0.3"]')).toBeNull()
    expect(document.querySelector('[data-multiplier-badge="1"]')).toBeNull()
  })

  it('renders compact merged wall-clock execution timing pill on session rows without clutter', () => {
    const now = Date.now()
    const rows: SessionUsageRow[] = [
      {
        sessionId: 'sess-timed',
        title: 'Timed Work',
        cwd: '/work/demo',
        childCount: 2,
        totals: {
          ...totals(1000, 200),
          perfStreamCount: 2,
          perfStreamFirstMsSum: 800,
        },
        cost: 2.5,
        firstTime: now - 120_000,
        lastTime: now - 10_000,
        executionTiming: {
          wallMs: 134_000,
          llmMs: 90_000,
          toolMs: 60_000,
          ttftMs: 1_200,
          decodeMs: 88_800,
          turns: 6,
          steps: 10,
          activeTurnCount: 0,
          contributingSessions: 3,
        },
      },
      {
        sessionId: 'sess-plain',
        title: 'Untimed Work',
        cwd: '/work/demo',
        totals: totals(500, 100),
        cost: 1.0,
        firstTime: now - 120_000,
        lastTime: now - 10_000,
      },
    ]

    render(<UsageRows kind="session" sessionRows={rows} costState="ready" view={VIEW} t={t} />)
    const pills = document.querySelectorAll('[data-session-timing-pill]')
    expect(pills).toHaveLength(1)
    expect(pills[0]?.textContent).toContain('6 轮')
  })
})
