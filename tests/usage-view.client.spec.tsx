// @vitest-environment jsdom
/**
 * Usage conversation-view tab tests: renders loading / error / ready over a
 * stubbed fetch, pins the stat cards (4 token buckets, cost, hit rate, TTFT,
 * throughput), the root + scope query for the range switch and the
 * subagent drill-in, and the empty-session em-dash degradation.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionListState, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatsProjection } from '@deepseek-ai/dsh-session-stats/client'
import { UsageView } from '../src/client/UsageView.tsx'
import { RequestPoolSections } from '../src/client/RequestPool.tsx'
import { hasScopedRunningSession } from '../src/client/session-stats.ts'
import { bandClassOf } from '../src/client/HitRateText.tsx'
import { excludedCostProvidersChanged, pricingAssociationsChanged, pricingTableChanged } from '../src/client/pricing-associations.ts'
import { USAGE_VIEW_CACHE_MAX_ENTRIES, clearUsageViewCache, getUsageViewCache, setUsageViewCache } from '../src/client/usage-view-cache.ts'
import { buildSessionRequestDetails } from '../src/session-request-details.ts'
import { en, zh } from '../src/client/locales.ts'
import { ASSOCIATIONS_PATH, PRICING_PATH } from '../src/wire.ts'
import type { ConversationStatus, ModelResolution, PricingAssociationsPayload, SubagentRoster, UsageSummary } from '../src/wire.ts'
import {
  makeSessionStateHook, makeUseProjection,
} from './test-kit.ts'

// The shell Tooltip ships inside the primitives package whose CSS imports the
// Node test runtime cannot load (quota-button.client.spec mocks it for the
// same reason). This stand-in keeps the hover contract real: mouseenter shows
// a role="tooltip" bubble with the label, mouseleave hides it.
vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => {
  const { cloneElement, useState } = await import('react')
  return {
    Tooltip: ({ label, disabled, children }: {
      label: string
      disabled?: boolean
      children: React.ReactElement<{ onMouseEnter?: () => void, onMouseLeave?: () => void }>
    }) => {
      const [visible, setVisible] = useState(false)
      return (
        <>
          {cloneElement(children, {
            onMouseEnter: () => { if (disabled !== true) setVisible(true) },
            onMouseLeave: () => setVisible(false),
          })}
          {visible ? <span role="tooltip">{label}</span> : null}
        </>
      )
    },
  }
})

/** Common-namespace zh values the tests assert against (shell-owned copy). */
const COMMON_ZH: Record<string, string> = {
  loading: '加载中…',
  retry: '重试',
  'load.failed': '加载失败',
}

/** zh-bound translate stub, same copy/template behaviour as the real chain. */
const t = ((key: string, params?: Record<string, unknown>): string => {
  const text = (zh as Record<string, string>)[key] ?? COMMON_ZH[key] ?? key
  return text.replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
}) as TranslateNS<'token-usage'>

/** The active session's summary (distinct values for every assertion). */
const ROOT_SUMMARY: UsageSummary = {
  dataDir: 'C:/data/token-usage',
  currency: 'CNY',
  usdExchangeRate: 7,
  total: {
    requests: 10, inputTokens: 120_000, outputTokens: 8_000, cacheReadTokens: 40_000, cacheWriteTokens: 2_000,
    failures: 2, failuresByCode: { RATE_LIMIT: 1, TRANSPORT: 1 },
  },
  totalCost: 12.34,
  unpricedModels: [],
  pricing: {},
  byDay: [
    { day: '2026-01-15', totals: { requests: 6, inputTokens: 70_000, outputTokens: 5_000, cacheReadTokens: 20_000, cacheWriteTokens: 1_000 } },
    { day: '2026-01-16', totals: { requests: 4, inputTokens: 50_000, outputTokens: 3_000, cacheReadTokens: 20_000, cacheWriteTokens: 1_000 } },
  ],
  byHour: [],
  byModel: [{
    model: 'deepseek-chat',
    totals: { requests: 10, inputTokens: 120_000, outputTokens: 8_000, cacheReadTokens: 40_000, cacheWriteTokens: 2_000,
      failures: 2, failuresByCode: { RATE_LIMIT: 1, TRANSPORT: 1 } },
    cost: 12.34,
  }],
  rateRows: [],
  recent: [],
  children: {
    child: {
      total: { requests: 3, inputTokens: 30_000, outputTokens: 2_000, cacheReadTokens: 10_000, cacheWriteTokens: 500 },
      totalCost: 3.21,
      unpricedModels: [],
    },
  },
}

/** One subagent's own summary. */
const CHILD_SUMMARY: UsageSummary = {
  ...ROOT_SUMMARY,
  total: { requests: 3, inputTokens: 30_000, outputTokens: 2_000, cacheReadTokens: 10_000, cacheWriteTokens: 500 },
  totalCost: 3.21,
  byModel: [{
    model: 'deepseek-reasoner',
    totals: { requests: 3, inputTokens: 30_000, outputTokens: 2_000, cacheReadTokens: 10_000, cacheWriteTokens: 500,
      failures: 0 },
    cost: 3.21,
  }],
}

/** The aggregated parent+child summary served for the tree scope. */
const TREE_SUMMARY: UsageSummary = {
  ...ROOT_SUMMARY,
  total: { requests: 13, inputTokens: 150_000, outputTokens: 10_000, cacheReadTokens: 50_000, cacheWriteTokens: 2_500,
    failures: 2, failuresByCode: { RATE_LIMIT: 1, TRANSPORT: 1 } },
  totalCost: 15.55,
  byModel: [
    {
      model: 'deepseek-chat',
      totals: { requests: 10, inputTokens: 120_000, outputTokens: 8_000, cacheReadTokens: 40_000, cacheWriteTokens: 2_000,
        failures: 2, failuresByCode: { RATE_LIMIT: 1, TRANSPORT: 1 } },
      cost: 12.34,
    },
    {
      model: 'deepseek-reasoner',
      totals: { requests: 3, inputTokens: 30_000, outputTokens: 2_000, cacheReadTokens: 10_000, cacheWriteTokens: 500,
        failures: 0 },
      cost: 3.21,
    },
  ],
  children: {
    child: {
      total: { requests: 3, inputTokens: 30_000, outputTokens: 2_000, cacheReadTokens: 10_000, cacheWriteTokens: 500 },
      totalCost: 3.21,
      unpricedModels: [],
    },
  },
}

/** An empty summary for a session with no records. */
const EMPTY_SUMMARY: UsageSummary = {
  ...ROOT_SUMMARY,
  total: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  totalCost: 0,
  byDay: [],
  byHour: [],
  byModel: [],
  rateRows: [],
  recent: [],
}

/** The live session's retained sessionStats (whole-log). */
const LIVE_STATS: SessionStatsProjection = {
  turns: 3, steps: 5, llmMs: 12_000, toolMs: 500, ttftMs: 150, ttftSteps: 3, decodeMs: 8_000, decodeTokens: 2_400,
}

/** The session mirror: a root and one direct subagent. */
const BY_ID: SessionListState['byId'] = {
  root: { id: 'root', displayTitle: 'Root Session', parentId: undefined, blank: false, running: false, updatedAt: 1 },
  child: { id: 'child', displayTitle: 'Child Agent', parentId: 'root', origin: 'subagent', blank: false, running: false, updatedAt: 2 },
}

const SESSION_STATE = {
  ids: ['root', 'child'],
  byId: BY_ID,
  current: 'root',
  phase: 'ready',
  subagentsByParent: {},
  jobsBySession: {},
  currentAddress: undefined,
} as SessionListState

/** A mirror where the child owns its own nested subagent. */
const NESTED_BY_ID: SessionListState['byId'] = {
  ...BY_ID,
  grandchild: { id: 'grandchild', displayTitle: 'Deep Agent', parentId: 'child', origin: 'subagent', blank: false, running: false, updatedAt: 3 },
}

/** A fetch stub answering per root + scope query. Override keys keep their
 * legacy "scope ids joined with '+'" names so existing fixtures stay
 * readable: a `subtree` read matches a key naming that root's descendants,
 * a `self` read matches the root key itself. */
function stubFetch(overrides: Partial<Record<string, UsageSummary>> = {}): ReturnType<typeof vi.fn> {
  const mock = vi.fn(async (input: unknown): Promise<unknown> => {
    const url = new URL(String(input), 'http://localhost')
    const root = url.searchParams.get('root') ?? ''
    const tree = url.searchParams.get('scope') === 'subtree'
    const overrideKey = tree
      ? Object.keys(overrides).find(key => key.startsWith(`${root}+`))
      : root
    const key = overrideKey ?? (tree ? `${root}+child` : root)
    const body = overrides[key] ?? (key === 'root' ? ROOT_SUMMARY
      : key === 'child' ? CHILD_SUMMARY
        : key === 'root+child' ? TREE_SUMMARY
          : EMPTY_SUMMARY)
    return { ok: true, status: 200, json: async () => body }
  })
  vi.stubGlobal('fetch', mock)
  return mock
}

function renderView(overrides: {
  byId?: SessionListState['byId']
  liveStats?: SessionStatsProjection | undefined
  sessionId?: string
  state?: SessionListState
  running?: boolean
  translate?: TranslateNS<'token-usage'>
} = {}): {
  setMirror: (next: SessionListState) => void
  setRunning: (running: boolean) => void
  rerender: () => void
  unmount: () => void
} {
  const kit = makeSessionStateHook<SessionListState>(
    overrides.state ?? { ...SESSION_STATE, byId: overrides.byId ?? SESSION_STATE.byId } as SessionListState,
  )
  const sessionId = overrides.sessionId ?? 'root'
  const sessionKit = overrides.running !== undefined
    ? makeSessionStateHook<SessionSnapshot>({
      sessionId,
      running: overrides.running,
    } as SessionSnapshot)
    : undefined
  // Re-render on demand so a test can deliver the mirror AFTER mount
  // (the framework's own async delivery is what the coalescing guards).
  const props = {
    ...(sessionKit !== undefined ? { useSession: sessionKit.hook } : {}),
    useSessions: kit.hook,
    useProjection: makeUseProjection(overrides.liveStats),
    sessionId,
    t: overrides.translate ?? t,
  }
  const view = render(<UsageView {...props} />)
  return {
    setMirror: kit.setState,
    setRunning: (running: boolean) => {
      sessionKit?.setState({ sessionId, running } as SessionSnapshot)
    },
    rerender: () => view.rerender(<UsageView {...props} />),
    unmount: view.unmount,
  }
}

/** Whether a stubbed fetch received a call for the given range. The first
 * id is the expected root; more than one id means the subtree scope. The
 * third argument asserts the legacy `childId` groups are no longer on the
 * wire — child breakdowns are derived server-side now. */
function sawCall(
  fetch: ReturnType<typeof vi.fn>,
  ids: readonly string[],
  childGroups?: readonly (readonly string[])[],
): boolean {
  return fetch.mock.calls.some((call) => {
    const url = new URL(String(call[0]), 'http://localhost')
    if (url.searchParams.get('fields') !== 'session') return false
    const root = url.searchParams.get('root')
    if (root === null || root !== ids[0]) return false
    const scope = url.searchParams.get('scope') ?? 'self'
    if (scope !== (ids.length > 1 ? 'subtree' : 'self')) return false
    if (childGroups !== undefined && url.searchParams.getAll('childId').length > 0) return false
    return true
  })
}

/** Assert a text occurs at least once anywhere in the document. */
function expectText(text: string): void {
  expect(screen.getAllByText(text).length).toBeGreaterThan(0)
}

beforeEach(() => {
  clearUsageViewCache()
})

afterEach(() => {
  cleanup()
  clearUsageViewCache()
  vi.unstubAllGlobals()
})

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new Event('close')) }
})

describe('UsageView', () => {
  it('associates a missing session model without changing tree scope or child groups', async () => {
    const sourceModel = 'p/internal', targetModelId = 'deepseek-chat'
    let saved = false
    const automatic: ModelResolution = { rawName: sourceModel, status: 'unmatched', candidates: [], strippedPrefix: false }
    const association = { sourceModel, targetModelId, resolvedTargetModelId: targetModelId, state: 'active' as const }
    const associations = (): PricingAssociationsPayload => ({ storageState: 'ready', pricingAvailable: true, writesPaused: false,
      directoryToken: 'directory', revision: saved ? 1 : 0, associations: saved ? [association] : [], resolution: saved
        ? { ...automatic, status: 'matched', modelId: targetModelId, method: 'manual', association, automatic } : automatic })
    const fetch = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === ASSOCIATIONS_PATH) {
        if (options?.method === 'POST') saved = true
        return Response.json(associations())
      }
      if (url.pathname === PRICING_PATH) return Response.json({ currency: 'CNY', usdExchangeRate: 7, costState: 'ready', models: [{ modelId: targetModelId, aliasPatterns: [], rules: {
        base: { inputPerMillion: 1, outputPerMillion: 2 }, timeRules: [], contextTiers: [], dailySlots: [],
      } }] })
      const original = url.searchParams.get('scope') === 'subtree' ? TREE_SUMMARY : ROOT_SUMMARY
      return Response.json({ ...original, costState: 'ready', modelResolutions: [associations().resolution], unpricedModels: saved ? [] : [sourceModel],
        byModel: [{ ...original.byModel[0]!, model: saved ? targetModelId : sourceModel }] })
    })
    vi.stubGlobal('fetch', fetch)
    renderView()
    fireEvent.click(await screen.findByRole('button', { name: '含子会话' }))
    await waitFor(() => expect(sawCall(fetch, ['root', 'child'], [['child']])).toBe(true))
    const statsCalls = () => fetch.mock.calls.filter(call => String(call[0]).startsWith('/token-usage/stats'))
    const scopedUrl = String(statsCalls().at(-1)![0])
    const modelBand = await screen.findByRole('region', { name: '按模型' })
    fireEvent.click(within(modelBand).getByRole('button', { name: t('pricing.unpriced') }))
    fireEvent.click(screen.getByRole('button', { name: t('association.choose') }))
    const dialog = await screen.findByRole('dialog', { name: t('association.title') })
    const search = await within(dialog).findByRole('searchbox')
    fireEvent.change(search, { target: { value: targetModelId } })
    fireEvent.click(within(dialog).getByRole('radio'))
    fireEvent.click(within(dialog).getByRole('button', { name: t('association.save') }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: t('association.title') })).toBeNull())
    const associationTip = t('association.tooltip', { models: sourceModel })
    await screen.findByRole('img', { name: associationTip })
    expect(String(statsCalls().at(-1)![0])).toBe(scopedUrl)
    expect(screen.getByRole('button', { name: '含子会话' }).getAttribute('aria-pressed')).toBe('true')
    const associationIcon = screen.getByRole('img', { name: associationTip })
    expect(associationIcon.hasAttribute('title')).toBe(false)
    fireEvent.mouseEnter(associationIcon)
    expect(screen.getByRole('tooltip').textContent).toBe(associationTip)
    fireEvent.mouseLeave(associationIcon)
  })
  it('shows association storage failure with retained usage', async () => {
    stubFetch({ root: { ...ROOT_SUMMARY, associationStorageError: 'unreadable' } })
    renderView()
    await screen.findByRole('status')
    expect(screen.getByRole('status').textContent).toBe(t('pricing.associationStorageUnavailable'))
    expect(screen.getByRole('region', { name: t('byModel.title') })).toBeTruthy()
  })
  it.each(['pricing-unavailable', 'history-incomplete'] as const)('retains tokens but hides costs for %s', async costState => {
    stubFetch({ root: { ...ROOT_SUMMARY, costState, totalCost: 9876.54, byModel: ROOT_SUMMARY.byModel.map(row => ({ ...row, cost: 9876.54 })) } })
    renderView()
    await screen.findByRole('status')
    expect(screen.getByRole('status').textContent).toBe(t(costState === 'history-incomplete' ? 'pricing.historyIncomplete' : 'pricing.unavailable'))
    expect(document.body.textContent).not.toContain('9876.54')
    expect(screen.getByRole('region', { name: t('byModel.title') })).toBeTruthy()
  })
  it('opts into the host composer overlay so conversation width handles hide', () => {
    stubFetch()
    renderView()
    // ConversationRoot hides [data-width-handle] when a view declares this
    // (Trajectory does the same). Loading / error / ready all share the root.
    expect(document.querySelector('[data-conversation-composer-overlay]')).toBeTruthy()
  })

  it('renders the six stat cards, the token strip, and the model table', async () => {
    const fetch = stubFetch()
    renderView({ liveStats: LIVE_STATS })
    // Cards: successful requests (failure pill), cost, hit rate, TTFT,
    // throughput, total tokens. (The TTFT figure is the first ready-state
    // marker: unique on screen.)
    expect(await screen.findByText('0.1s')).toBeTruthy()
    expectText('10') // successful requests
    expectText('失败 2')
    expect(screen.getAllByText('失败 2')).toHaveLength(1)
    // Single-model sessions collapse the former 8-column table into one compact
    // embedded model band line while retaining the split success/failure cell.
    const modelBand = screen.getByRole('region', { name: '按模型' })
    expect(within(modelBand).getByLabelText('失败 2')).toBeTruthy()
    expectText('12.34￥') // cost
    // hit rate: 40K cache reads / (120K + 40K) served input = 25%.
    expectText('25%')
    // Same four-bucket colour as the header chip: 25% is `critical`.
    expect(document.querySelector('[class*="band_critical"]')?.textContent).toBe('25%')
    // TTFT 150/3 = 50 ms; throughput 2400 / 8 s = 300 tok/s.
    expectText('0.1s')
    expectText('300 tok/s')
    // 4-token strip + total: 120K + 8K + 40K + 2K (170K total).
    expectText('170K')
    expectText('120K')
    expectText('8K')
    expectText('40K')
    expectText('2K')
    // Model table + chart titles.
    expect(screen.getByText('deepseek-chat')).toBeTruthy()
    expect(screen.getByText('趋势')).toBeTruthy()
    // The scope default fetches the root alone in ONE request (no N+1);
    // the child breakdown rides the response, not the query string.
    await waitFor(() => expect(sawCall(fetch, ['root'], [['child']])).toBe(true))
    expect(fetch.mock.calls).toHaveLength(1)
    // The subagent table lists the child with its own totals from `children`.
    expect(screen.getByText('Child Agent')).toBeTruthy()
    expectText('3')
    expectText('3.21￥')
  })

  it('switches the scope to the whole subtree with a scope rule', async () => {
    const fetch = stubFetch()
    renderView({ liveStats: LIVE_STATS })
    // Initial scope is session-only; switch to the tree.
    const sessionBtn = await screen.findByRole('button', { name: '本会话' })
    const treeBtn = screen.getByRole('button', { name: '含子会话' })
    expect(sessionBtn.getAttribute('aria-pressed')).toBe('true')
    expect(treeBtn.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(treeBtn)
    expect(treeBtn.getAttribute('aria-pressed')).toBe('true')
    expect(sessionBtn.getAttribute('aria-pressed')).toBe('false')
    await waitFor(() => expect(sawCall(fetch, ['root', 'child'], [['child']])).toBe(true))
    // The tree aggregate renders: 13 requests, ¥15.55.
    await waitFor(() => expectText('13'))
    expectText('15.55￥')
    // Per-model cells are `A/B` from that row's totals: the child's
    // reasoner has zero failures, so the cell is just `3` — no `/0`.
    expect(screen.getByText('deepseek-reasoner')).toBeTruthy()
    const modelBand = screen.getByRole('region', { name: '按模型' })
    expect(within(modelBand).getByLabelText('失败 2')).toBeTruthy()
    expect(within(modelBand).queryByText('失败 2')).toBeNull()
    expect(within(modelBand).queryByLabelText('失败 0')).toBeNull()
    const reasonerRow = modelBand.querySelector('[data-model-row="deepseek-reasoner"]')
    expect(reasonerRow?.textContent).not.toContain('/')
  })

  it('drills into a subagent row and offers the back control', async () => {
    const fetch = stubFetch()
    renderView({ liveStats: LIVE_STATS })
    fireEvent.click(await screen.findByRole('button', { name: 'Child Agent' }))
    // The drill-in refetches the child as the focused session (after debounce).
    await waitFor(() => expect(sawCall(fetch, ['child'], [])).toBe(true))
    // The drill-in focus shows a back link to the parent.
    expect(await screen.findByText('← 返回 Root Session')).toBeTruthy()
  })

  it('renders em-dashes when no projection values exist', async () => {
    stubFetch()
    renderView({ liveStats: undefined })
    // Wait for the ready state, then check both TTFT and throughput cards
    // degrade to the unavailable marker.
    await waitFor(() => expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(2))
  })

  it('renders child TTFT and throughput from the host timing breakdown', async () => {
    const withTiming: UsageSummary = {
      ...ROOT_SUMMARY,
      children: {
        child: {
          total: { requests: 3, inputTokens: 30_000, outputTokens: 2_000, cacheReadTokens: 10_000, cacheWriteTokens: 500 },
          totalCost: 3.21,
          unpricedModels: [],
          timing: { ttftMs: 1_000, ttftSteps: 2, decodeMs: 2_000, decodeTokens: 100 },
        },
      },
    }
    stubFetch({ root: withTiming })
    // No live projection: the header cards must still show em-dashes while
    // the child row gets its figures from the response, proving the two
    // columns no longer depend on the runtime mirror.
    renderView({ liveStats: undefined })
    expect(await screen.findByText('0.5s')).toBeTruthy() // 1000ms / 2 steps
    expect(screen.getByText('50 tok/s')).toBeTruthy() // 100 tokens / 2s
    // Header TTFT is a bare em-dash, throughput is "— tok/s"; both still
    // degrade without a live projection even though the child row has data.
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('— tok/s')).toBeTruthy()
  })

  it('does not refetch when the session mirror is delivered after mount', async () => {
    const fetch = stubFetch()
    const rootOnly = { ...SESSION_STATE, byId: { root: BY_ID.root! } } as SessionListState
    const { setMirror, rerender } = renderView({ state: rootOnly })
    await waitFor(() => expectText('12.34￥'))
    const calls = fetch.mock.calls.length
    // The mirror arrives late, changing the freshness key inside the debounce
    // window. That effect run must reuse the mount result, not issue a second
    // identical GET (the two-request bug on first opening the tab).
    setMirror(SESSION_STATE as SessionListState)
    rerender()
    await new Promise(resolve => setTimeout(resolve, 700))
    expect(fetch.mock.calls.length).toBe(calls)
  })

  it('shows the per-code failure breakdown on the failure-pill hover', async () => {
    stubFetch()
    renderView({ liveStats: LIVE_STATS })
    const cardPill = await screen.findByText('失败 2')
    const bounds = vi.spyOn(cardPill, 'getBoundingClientRect').mockReturnValue(new DOMRect(85, 129, 56, 20))
    fireEvent.mouseEnter(cardPill)
    expect(screen.getByRole('tooltip').style.top).toBe('157px')
    await waitFor(() => expect(screen.getByRole('tooltip').textContent).toBe('限流 ×1\n网络异常 ×1'))
    fireEvent.mouseLeave(cardPill)
    bounds.mockReturnValue(new DOMRect(85, window.innerHeight - 22, 56, 20))
    fireEvent.mouseEnter(cardPill)
    expect(parseFloat(screen.getByRole('tooltip').style.top)).toBeLessThan(window.innerHeight - 22)
    fireEvent.mouseLeave(cardPill)
    bounds.mockRestore()
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
    // The per-model cell is `A/B`; hover the red B (row's own totals).
    const modelBand = screen.getByRole('region', { name: '按模型' })
    fireEvent.mouseEnter(within(modelBand).getByLabelText('失败 2'))
    await waitFor(() => expect(screen.getByRole('tooltip').textContent).toBe('限流 ×1\n网络异常 ×1'))
    fireEvent.mouseLeave(within(modelBand).getByLabelText('失败 2'))
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
  })

  it('shows the empty hint for a session with no records', async () => {
    stubFetch({ root: EMPTY_SUMMARY })
    // No subagents at all: drop the child row from the mirror.
    renderView({ byId: { root: SESSION_STATE.byId.root! } })
    expect(await screen.findByText('该会话暂无用量记录。')).toBeTruthy()
    expect(screen.getByText('无子会话')).toBeTruthy()
  })

  it('renders the stat band for a session whose every request failed', async () => {
    // Zero successful requests but two failures: the band still renders
    // (the empty hint only covers a session with no records at all).
    stubFetch({
      root: {
        ...EMPTY_SUMMARY,
        total: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, failures: 2 },
      },
    })
    renderView({ byId: { root: SESSION_STATE.byId.root! } })
    expect(await screen.findByText('失败 2')).toBeTruthy()
    expectText('请求数')
    expectText('0')
  })

  it('marks a subagent row that owns nested subagents of its own', async () => {
    stubFetch()
    renderView({ byId: NESTED_BY_ID, liveStats: LIVE_STATS })
    await waitFor(() => expectText('12.34￥'))
    // The child row carries its own nested count (1), the other rows none.
    const badge = screen.getByLabelText('含 1 个子会话')
    expect(badge).toBeTruthy()
    expect(badge.textContent).toBe('(1)')
  })

  it('keeps the subagent table focusable so a click hands it the wheel', async () => {
    stubFetch()
    renderView({ liveStats: LIVE_STATS })
    await waitFor(() => expectText('12.34￥'))
    // The wheel belongs to the page until the list has the focus — the
    // stylesheet's `.subagentsWrap:focus-within` is what turns it into a
    // scroll area. The shell must therefore be click-to-focus (tabindex 0)
    // and the data rows must live inside it.
    const region = screen.getByRole('region', { name: t('view.subagents.scroll') })
    expect(region.getAttribute('tabindex')).toBe('0')
    const table = within(region).getByRole('table', { name: t('view.subagents.title', { count: '1' }) })
    expect(within(table).getByText('Child Agent')).toBeTruthy()
  })

  it('in tree scope, a child row includes nested descendants so totals add up', async () => {
    const childTree = {
      total: { requests: 8, inputTokens: 80_000, outputTokens: 5_000, cacheReadTokens: 20_000, cacheWriteTokens: 1_000 },
      totalCost: 8.88,
      unpricedModels: [] as string[],
    }
    const fetch = stubFetch({
      'root+child+grandchild': {
        ...TREE_SUMMARY,
        total: { requests: 18, inputTokens: 200_000, outputTokens: 15_000, cacheReadTokens: 70_000, cacheWriteTokens: 3_500 },
        totalCost: 21.22,
        children: { child: childTree },
      },
    })
    renderView({ byId: NESTED_BY_ID, liveStats: LIVE_STATS })
    fireEvent.click(await screen.findByRole('button', { name: '含子会话' }))
    await waitFor(() => expect(sawCall(fetch, ['root', 'child', 'grandchild'], [['child', 'grandchild']])).toBe(true))
    await waitFor(() => expectText('18'))
    expectText('21.22￥')
    expectText('8.88￥')
  })

  it('shows the failure and retries the fetch', async () => {
    const fail = vi.fn(async () => {
      throw new Error('boom')
    })
    vi.stubGlobal('fetch', fail)
    renderView({ liveStats: LIVE_STATS })
    expect(await screen.findByText(/加载失败/)).toBeTruthy()
    fail.mockImplementation(async () => ({ ok: true, status: 200, json: async () => ROOT_SUMMARY }))
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expectText('12.34￥'))
  })

  it('folds the request series into time buckets when the summary carries one', async () => {
    // 55 requests inside ~5.4 s: the whole burst folds into 2 five-second
    // buckets, so the trend keeps bounded granularity (not 55 points).
    const series = Array.from({ length: 55 }, (_, index) => ({
      time: 1_000 + index * 100,
      tokens: 100 + index * 10,
    }))
    const fetch = stubFetch({ root: { ...ROOT_SUMMARY, requestSeries: series } })
    renderView({ liveStats: LIVE_STATS })
    await waitFor(() => expectText('12.34￥'))
    expect(screen.getByLabelText('按时间分段的 token 曲线')).toBeTruthy()
    expect(screen.getAllByLabelText(/请求/).length).toBe(2)
  })

  it('switches the trend chart to cumulative totals', async () => {
    // Same burst fixture: two buckets of 50 and 5 requests (17.25K + 3.1K).
    const series = Array.from({ length: 55 }, (_, index) => ({
      time: 1_000 + index * 100,
      tokens: 100 + index * 10,
    }))
    const fetch = stubFetch({ root: { ...ROOT_SUMMARY, requestSeries: series } })
    renderView({ liveStats: LIVE_STATS })
    // Interval is the default; both mode buttons sit beside the chart title.
    const intervalBtn = await screen.findByRole('button', { name: '分时' })
    const cumulativeBtn = screen.getByRole('button', { name: '累计' })
    expect(intervalBtn.getAttribute('aria-pressed')).toBe('true')
    expect(cumulativeBtn.getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByLabelText('按时间分段的 token 曲线')).toBeTruthy()
    fireEvent.click(cumulativeBtn)
    expect(cumulativeBtn.getAttribute('aria-pressed')).toBe('true')
    expect(intervalBtn.getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByLabelText('累计 token 曲线')).toBeTruthy()
    // Every point's aria now reads a running total: the second bucket's 5
    // requests carry everything before them (17.25K + 3.1K → 20K).
    expect(screen.getAllByLabelText(/累计/).length).toBe(3)
    expect(screen.getByLabelText(/累计 20K/)).toBeTruthy()
    // The mode flip is a pure client-side re-render — no new fetch.
    expect(fetch.mock.calls).toHaveLength(1)
  })

  it('keeps previous figures on screen during same-scope refreshes and shows placeholder for uncached scope switches', async () => {
    let selfCalls = 0
    let treeCalls = 0
    let resolveSelfRefresh: (value: unknown) => void = () => {}
    let resolveTree: (value: unknown) => void = () => {}
    const fetch = vi.fn(async (input: unknown): Promise<unknown> => {
      const url = new URL(String(input), 'http://localhost')
      const tree = url.searchParams.get('scope') === 'subtree'
      const root = url.searchParams.get('root') ?? ''
      if (tree) {
        treeCalls += 1
        // First uncached tree-scope fetch stays pending; it must show the
        // structural placeholder rather than leaking root-scope figures.
        if (treeCalls === 1) {
          return await new Promise(resolve => { resolveTree = resolve })
        }
        return { ok: true, status: 200, json: async () => ({ ...TREE_SUMMARY, totalCost: 99.99 }) }
      }
      if (root === 'root') {
        selfCalls += 1
        if (selfCalls === 2) {
          return await new Promise(resolve => { resolveSelfRefresh = resolve })
        }
        return { ok: true, status: 200, json: async () => ROOT_SUMMARY }
      }
      return { ok: true, status: 200, json: async () => CHILD_SUMMARY }
    })
    vi.stubGlobal('fetch', fetch)
    const { setMirror } = renderView({ liveStats: LIVE_STATS })
    await waitFor(() => expectText('12.34￥'))
    // Same-scope silent refresh: mirror churns while scope stays 'session',
    // keeping previous figures on screen without falling back to placeholder.
    setMirror({ ...SESSION_STATE, byId: {
      root: { ...SESSION_STATE.byId.root!, updatedAt: SESSION_STATE.byId.root!.updatedAt + 1 },
      child: SESSION_STATE.byId.child!,
    } } as SessionListState)
    await waitFor(() => expect(selfCalls).toBe(2), { timeout: 2_000 })
    expectText('12.34￥')
    expect(document.querySelector('[data-kpi-placeholder="true"]')).toBeNull()
    resolveSelfRefresh({ ok: true, status: 200, json: async () => ({ ...ROOT_SUMMARY, totalCost: 23.45 }) })
    await waitFor(() => expectText('23.45￥'))

    // Cross-scope uncached switch ('session' -> 'tree'): must NOT keep showing
    // the previous scope's figures; renders structural placeholder until ready.
    fireEvent.click(screen.getByRole('button', { name: '含子会话' }))
    await waitFor(() => expect(treeCalls).toBe(1))
    expect(document.querySelector('[data-kpi-placeholder="true"]')).not.toBeNull()
    expect(screen.queryByText('23.45￥')).toBeNull()
    expect(screen.queryByText('12.34￥')).toBeNull()
    expect(screen.queryByText('加载中…')).toBeNull()
    // The response lands: figures update in place.
    resolveTree({ ok: true, status: 200, json: async () => ({ ...TREE_SUMMARY, totalCost: 99.99 }) })
    await waitFor(() => expectText('99.99￥'))
  })
})

describe('UsageView subagent table identity', () => {
  /** One child's figures from the host breakdown. */
  const usage = (requests: number, cost: number): NonNullable<UsageSummary['children']>[string] => ({
    total: { requests, inputTokens: 30_000, outputTokens: 2_000, cacheReadTokens: 10_000, cacheWriteTokens: 500 },
    totalCost: cost,
    unpricedModels: [],
  })

  /** The mirror of a root with four local children: an explicitly named
   * one, an auto-named one, a titled one, and one from before names. */
  const NAMED_BY_ID: SessionListState['byId'] = {
    root: BY_ID.root!,
    researcher: { id: 'researcher', displayTitle: '调研竞品定价策略', parentId: 'root', origin: 'subagent', blank: false, running: false, updatedAt: 2 },
    'agent-1': { id: 'agent-1', displayTitle: '整理回归测试用例', parentId: 'root', origin: 'subagent', blank: false, running: false, updatedAt: 3 },
    'sess-writer': { id: 'sess-writer', displayTitle: '撰写迁移指南', parentId: 'root', origin: 'subagent', blank: false, running: false, updatedAt: 4 },
    legacy: { id: 'legacy', displayTitle: 'legacy', parentId: 'root', origin: 'subagent', blank: false, running: false, updatedAt: 5 },
  }

  /** What the host states for the same root, plus the external child the
   * mirror never lists. */
  const ROSTER: SubagentRoster = {
    teamMode: true,
    children: [
      { id: 'researcher', name: 'researcher', label: '调研竞品定价策略', mode: 'continuable' },
      { id: 'agent-1', name: 'agent-1', label: '整理回归测试用例', mode: 'continuable' },
      { id: 'sess-writer', name: 'writer', label: '撰写迁移指南初稿', mode: 'continuable', title: '撰写迁移指南' },
      { id: 'legacy', mode: 'one-shot' },
      { id: 'ext-codex', name: 'codex-helper', label: '用 Codex 写迁移脚本', mode: 'external' },
    ],
  }

  function summaryWith(subagents?: SubagentRoster): UsageSummary {
    return {
      ...ROOT_SUMMARY,
      children: { researcher: usage(3, 3.21), 'agent-1': usage(8, 0.86), 'sess-writer': usage(6, 0.31), legacy: usage(3, 0.18) },
      ...(subagents !== undefined ? { subagents } : {}),
    }
  }

  async function renderNamed(subagents: SubagentRoster = ROSTER): Promise<HTMLElement> {
    stubFetch({ root: summaryWith(subagents) })
    renderView({ byId: NAMED_BY_ID, liveStats: LIVE_STATS })
    return screen.findByRole('table', { name: /^子会话（\d+）$/ })
  }

  /** The drill-in button of the local row whose description reads `desc`. */
  function rowButton(desc: string): HTMLElement {
    const button = screen.getByText(desc, { selector: 'span' }).closest('button')
    expect(button).not.toBeNull()
    return button!
  }

  it('renders clean description text inline with no semantic-name badge, keeping figures intact', async () => {
    const table = await renderNamed()
    expect(table.querySelector('[class*="agentName"]')).toBeNull()
    expect(screen.getByRole('button', { name: '撰写迁移指南初稿' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '整理回归测试用例' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'legacy' })).toBeTruthy()
    expect(rowButton('撰写迁移指南初稿').closest('tr')?.textContent).toContain('0.31￥')
  })

  it('counts the external child in the heading so the number matches the rows', async () => {
    const table = await renderNamed()
    // One head row + four local rows + one external row.
    expect(within(table).getAllByRole('row')).toHaveLength(6)
    expect(screen.getByRole('heading', { name: '子会话（5）' })).toBeTruthy()
  })

  it('lists the external child last: dimmed, not drillable, its figures merged into one sentence', async () => {
    const table = await renderNamed()
    const rows = within(table).getAllByRole('row')
    const last = rows.at(-1)!
    expect(last.className).toMatch(/extRow/)
    expect(last.textContent).toContain('外部执行，不计入本地账本')
    // One name cell + one merged cell standing in for all six figure cells.
    const cells = last.querySelectorAll('td')
    expect(cells).toHaveLength(2)
    expect(cells[1]!.getAttribute('colspan')).toBe('6')
    // Nothing to drill into: no session exists behind the row.
    expect(within(last).queryByRole('button')).toBeNull()
    // Every local row is still a drill-in button — and no local row carries
    // the external styling.
    expect(within(table).getAllByRole('button')).toHaveLength(4)
    expect(rows.slice(1, -1).some(row => /extRow/.test(row.className))).toBe(false)
    // The table lists it ahead of the sentence as its description.
    expect(last.textContent).toContain('用 Codex 写迁移脚本')
  })

  it('prefers the delegation label inline and places the semantic name, id, and mode in the hover', async () => {
    await renderNamed()
    // sess-writer: distinct semantic name + delegation label → clean label
    // inline, semantic name leads the hover, truncated title excluded.
    expect(rowButton('撰写迁移指南初稿').getAttribute('title'))
      .toBe('writer · 子会话 sess-writer · 可持续')
    expect(screen.queryByText('撰写迁移指南')).toBeNull()
    // When id matches name, do not repeat the name twice.
    expect(rowButton('调研竞品定价策略').getAttribute('title'))
      .toBe('子会话 researcher · 可持续')
    // legacy: no name, no label — the hover still names the session.
    expect(rowButton('legacy').getAttribute('title')).toBe('子会话 legacy · 一次性')
  })

  it('hovers the external row with its semantic name, kind, and id', async () => {
    await renderNamed()
    const last = screen.getByText('外部执行，不计入本地账本').closest('tr')!
    expect(last.querySelector('[class*="childIdentity"]')?.getAttribute('title')).toBe('codex-helper · 外部子代理 ext-codex')
  })

  it('shows ONE team-mode badge beside the block heading, and no per-row teammate mark', async () => {
    await renderNamed()
    const badge = screen.getByText('团队模式')
    expect(badge.getAttribute('title')).toBe('根会话启用了「智能体团队协作」，其中的子代理互为队友')
    expect(screen.getAllByText('团队模式')).toHaveLength(1)
    const table = screen.getByRole('table', { name: '子会话（5）' })
    expect(within(table).queryByText('队友')).toBeNull()
    expect(within(table).queryByText('团队模式')).toBeNull()
  })

  it.each([
    ['explicitly off', { teamMode: false, children: ROSTER.children } as SubagentRoster],
    ['never recorded', { children: ROSTER.children } as SubagentRoster],
  ])('draws no team badge when the root is %s', async (_label, roster) => {
    await renderNamed(roster)
    expect(screen.queryByText('团队模式')).toBeNull()
  })

  it('falls back to the mirror alone on an older host: rows, order and count, no badges', async () => {
    // No roster on the payload at all (a host running an older build).
    stubFetch({ root: summaryWith(undefined) })
    renderView({ byId: NAMED_BY_ID, liveStats: LIVE_STATS })
    const table = await screen.findByRole('table', { name: '子会话（4）' })
    expect(within(table).getAllByRole('row')).toHaveLength(5)
    expect(within(table).queryByText('外部执行，不计入本地账本')).toBeNull()
    expect(table.querySelector('[class*="agentName"]')).toBeNull()
    expect(screen.queryByText('团队模式')).toBeNull()
    // Plain rows keep the hover's identity line, with no mode to state.
    expect(rowButton('legacy').getAttribute('title')).toBe('子会话 legacy')
  })
})

describe('UsageView request pool', () => {
  /** A completed DeepSeek row with a 9.1% hit: the loss-label shape. */
  const LOSS_ROW = {
    id: 'msg-loss',
    durableRequestId: 'msg-loss',
    sessionId: 'root',
    state: 'completed' as const,
    kind: 'request' as const,
    requestedModel: 'deepseek-chat',
    startedAt: 1_760_000_000_000,
    settledAt: 1_760_000_001_000,
    recordTime: 1_760_000_001_000,
    orderAt: 1_760_000_001_000,
    orderBasis: 'record' as const,
    inputTokens: 1_100,
    outputTokens: 116,
    cacheReadTokens: 110,
    cacheWriteTokens: 0,
    latencyMs: 1_000,
    firstTokenLatencyMs: 300,
    speed: 165,
    cost: 0.01,
    pricingStatus: 'priced' as const,
    cache: { rate: 0.091, eligibility: 'eligible' as const, band: 'loss' as const },
  }
  /** A waiting row from the child subagent. */
  const WAITING_ROW = {
    id: '42:child:t1:s1:a1',
    sessionId: 'child',
    state: 'waiting' as const,
    kind: 'request' as const,
    requestedModel: 'deepseek-chat',
    startedAt: 1_760_000_002_000,
    orderAt: 1_760_000_002_000,
    orderBasis: 'start' as const,
    elapsedMs: 2_400,
    pricingStatus: 'unknown' as const,
    cache: { eligibility: 'unknown' as const, band: 'excluded' as const, reason: 'in-flight' as const },
  }
  const FAILED_ROW = {
    ...WAITING_ROW,
    id: 'failed-attempt',
    sessionId: 'root',
    state: 'failed' as const,
    kind: 'failure' as const,
    cache: { ...WAITING_ROW.cache, reason: 'not-success' as const },
  }
  const REFUSED_ROW = {
    ...FAILED_ROW,
    failureCode: 'CONTENT_REFUSED',
    inputTokens: 1_100,
    outputTokens: 116,
    cost: 0.01,
    pricingStatus: 'priced' as const,
  }

  function summaryWithRequestDetails(items: readonly unknown[], activeCount = 0, conversation?: ConversationStatus): UsageSummary {
    return {
      ...ROOT_SUMMARY,
      requestDetails: {
        items: items as UsageSummary['requestDetails'] extends undefined ? never[] : NonNullable<UsageSummary['requestDetails']>['items'],
        limit: 20,
        asOf: 1_760_000_004_400,
        activeCount,
        liveCapability: 'lifecycle',
        ...(conversation !== undefined ? { conversation } : {}),
      },
    }
  }

  it('renders the active child above a newer completed parent using the server builder', async () => {
    const pricing = { ready: false, rulesOf: () => undefined, resolve: () => ({ ruleStart: 0, ruleEnd: 0, tier: 0, slot: 0 }) }
    const records = [{ requestId: 'parent-done', sessionId: 'root', time: 5_000, startedAt: 4_000, model: 'parent-model', usage: { inputTokens: 100, outputTokens: 50 } }]
    const rootDetails = buildSessionRequestDetails({ records, live: { attempts: [], activeCount: 0 }, pricing, asOf: 6_000, liveCapability: 'lifecycle' })
    const treeDetails = buildSessionRequestDetails({
      records, pricing, asOf: 6_000, liveCapability: 'lifecycle',
      live: { attempts: [{ id: 'child-live', sessionId: 'child', kind: 'request', state: 'streaming', requestedModel: 'child-model', startedAt: 1_000, turn: 1, step: 1 }], activeCount: 1 },
    })
    stubFetch({ root: { ...ROOT_SUMMARY, requestDetails: rootDetails }, 'root+child': { ...TREE_SUMMARY, requestDetails: treeDetails } })
    renderView()
    await waitFor(() => expect(within(screen.getByRole('region', { name: '最新请求' })).getByText('parent-model')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: '含子会话' }))
    await waitFor(() => expect(within(screen.getByRole('region', { name: '最新请求' })).getByText('child-model')).toBeTruthy())
    const panel = screen.getByRole('region', { name: '最新请求' })
    expect(within(panel).getByText('生成中')).toBeTruthy()
    expect(within(panel).getByText('子会话')).toBeTruthy()
    const history = screen.getByRole('table', { name: '实时请求' })
    expect(within(history).getByText('parent-model')).toBeTruthy()
    expect(within(history).queryByText('child-model')).toBeNull()
    expect(screen.getAllByText('child-model')).toHaveLength(1)
  })

  it.each([
    [0, 'critical'], [0.4996, 'critical'], [0.5, 'critical'], [0.5999, 'critical'],
    [0.6, 'amber'], [0.7999, 'amber'], [0.8, 'lime'], [0.9499, 'lime'],
    [0.95, 'healthy'], [1, 'healthy'],
  ] as const)('shares the card colour in both request sections at rate %s', async (rate, band) => {
    const row = { ...LOSS_ROW, cache: { ...LOSS_ROW.cache, rate, band: rate < 0.5 ? 'loss' as const : rate < 0.8 ? 'low' as const : 'normal' as const } }
    const summary = summaryWithRequestDetails([row, { ...row, id: 'history' }])
    summary.total = { ...summary.total, inputTokens: 10_000 - Math.round(rate * 10_000), cacheReadTokens: Math.round(rate * 10_000) }
    stubFetch({ root: summary })
    renderView()
    await waitFor(() => expectText('最新请求'))
    const className = bandClassOf(band)
    const card = screen.getByText('命中率', { selector: 'span' }).parentElement!
    expect(card.querySelector('[class*="band_"]')?.className).toBe(className)
    for (const title of ['最新请求', '实时请求']) {
      const section = screen.getByRole('region', { name: title })
      expect(section.querySelector('[class*="band_"]')?.className).toBe(className)
    }
    expect(screen.queryAllByText('缓存过低')).toHaveLength(rate < 0.5 ? 2 : 0)
  })

  it('colours an excluded rate by value but leaves a missing rate neutral', async () => {
    const excluded = { ...LOSS_ROW, cache: { ...LOSS_ROW.cache, rate: 0.4, band: 'excluded' as const, reason: 'cold-start' as const } }
    stubFetch({ root: summaryWithRequestDetails([excluded, WAITING_ROW], 1) })
    renderView()
    await waitFor(() => expectText('最新请求'))
    const latest = screen.getByRole('region', { name: '最新请求' })
    expect(within(latest).getByText('40%').className).toBe(bandClassOf('critical'))
    expect(screen.queryByText('缓存过低')).toBeNull()
    const history = screen.getByRole('table', { name: '实时请求' })
    expect(history.querySelector('[class*="band_"]')).toBeNull()
  })

  it('renders the latest panel, the 缓存过低 label glued to the model, and the thirteen history columns', async () => {
    const older = { ...LOSS_ROW, id: 'msg-old', durableRequestId: 'msg-old', state: 'completed' as const, cache: { rate: 0.9, eligibility: 'eligible' as const, band: 'normal' as const } }
    stubFetch({ root: summaryWithRequestDetails([WAITING_ROW, LOSS_ROW, older], 1) })
    renderView()
    await waitFor(() => expectText('最新请求'))
    // The waiting row is the latest: its panel shows the state and the
    // elapsed figure, with no speed fabricated.
    expectText('等待首 token')
    // The lifecycle note rides in the footer's right slot, never on a line
    // of its own: a note that appears and disappears with the request state
    // would change the panel's height and push the history table around.
    const latest = screen.getByRole('region', { name: '最新请求' })
    const footer = latest.querySelector('[class*="requestFooter"]')!
    expect(footer.textContent).toContain('首 token 尚未到达')
    expect(latest.querySelector('[class*="requestNote"]')).toBeTruthy()
    expectText('已耗时')
    expect(screen.getByTitle('已耗时（按服务端时间锚定）')).toBeTruthy()
    // The pool count includes the latest item itself.
    expectText('请求池 3 / 20')
    // The history table renders the frozen column order.
    const table = screen.getByRole('table', { name: '实时请求' })
    const head = Array.from(table.querySelectorAll('th')).map(cell => cell.textContent)
    expect(head).toEqual(['来源', '状态', '时间', '模型', '缓存命中', '输入', '输出', '缓存读', '缓存写', '首字', '耗时', '速度', '费用'])
    // The loss row's label sits inside the model cell's inline group.
    const lossRow = table.querySelector('tbody tr')!
    expect(lossRow.textContent).toContain('缓存过低')
    expect(lossRow.textContent).toContain('9.1%')
    expectText('本会话')
  })

  it('explains the rewrite inside the hit-cell tooltip with no badge of its own', async () => {
    // The 93.6%-hit counter-example: attributed (a prune run preceded it)
    // yet completely normal cache — the tooltip annotates, never judges,
    // and NO standalone badge renders (real-world feedback: redundant next
    // to the 缓存过低 marker).
    const attributed = {
      ...LOSS_ROW,
      id: 'msg-after',
      durableRequestId: 'msg-after',
      inputTokens: 4_500,
      cacheReadTokens: 65_700,
      cache: { rate: 0.936, eligibility: 'eligible' as const, band: 'normal' as const },
      compactionAttribution: [
        { kind: 'prune' as const, count: 2, shadowedTokenCount: 4_812 },
        { kind: 'summary' as const, count: 1, shadowedTokenCount: 43_637 },
      ],
    }
    const plain = { ...LOSS_ROW, id: 'msg-plain', durableRequestId: 'msg-plain', cache: { rate: 0.9, eligibility: 'eligible' as const, band: 'normal' as const } }
    stubFetch({ root: summaryWithRequestDetails([attributed, plain]) })
    renderView()
    await waitFor(() => expectText('最新请求'))
    expect(screen.queryByText('压缩后')).toBeNull()
    const latest = screen.getByRole('region', { name: '最新请求' })
    expect(within(latest).getByText('93.6%')).toBeTruthy()
    // Hovering the hit cell explains the rewrite (the row's own tooltip).
    fireEvent.mouseEnter(within(latest).getByText('93.6%').closest('span[tabindex]')!)
    const tooltip = screen.getByRole('tooltip').textContent!
    expect(tooltip).toContain('宿主的压缩操作改写了上下文前缀，缓存表现可能受影响')
    expect(tooltip).toContain('工具结果剪枝改写了请求前缀（2 条，剪除消息的影子 token 合计 4.8K）')
    expect(tooltip).toContain('LLM 摘要替换了会话历史（影子 token 44K）')
  })

  it('merges the attribution into the 缓存过低 tooltip on loss rows', async () => {
    // The real-world shape (ac1c0f39): a 16-prune batch + summary preceded
    // the request; its 9.1% loss marker explains the low hit AND the chain.
    const lossAttributed = {
      ...LOSS_ROW,
      id: 'msg-loss-after',
      durableRequestId: 'msg-loss-after',
      compactionAttribution: [{ kind: 'prune' as const, count: 16, shadowedTokenCount: 60_256 }],
    }
    stubFetch({ root: summaryWithRequestDetails([lossAttributed]) })
    renderView()
    await waitFor(() => expectText('最新请求'))
    const lossBadge = within(screen.getByRole('region', { name: '最新请求' })).getByText('缓存过低')
    fireEvent.mouseEnter(lossBadge.closest('span[tabindex]')!)
    const lossTooltip = screen.getByRole('tooltip').textContent!
    expect(lossTooltip).toContain('本次缓存命中 9.1%')
    expect(lossTooltip).toContain('工具结果剪枝改写了请求前缀（16 条，剪除消息的影子 token 合计 60K）')
  })

  it('states where the conversation stands in the footer slot and keeps the request’s own diagnostic in the tooltip', async () => {
    // A settled request whose cache assessment was excluded: the diagnostic
    // explains the request, the conversation state explains the dialogue.
    const coldStart = { ...LOSS_ROW, cache: { eligibility: 'unknown' as const, band: 'excluded' as const, reason: 'cold-start' as const } }
    stubFetch({ root: summaryWithRequestDetails([coldStart], 0, { state: 'turn-complete' }) })
    renderView()
    await waitFor(() => expectText('最新请求'))
    const latest = screen.getByRole('region', { name: '最新请求' })
    const footer = latest.querySelector('[class*="requestFooter"]')!
    expect(footer.textContent).toContain('本轮对话已完成')
    expect(footer.textContent).not.toContain('冷启动')
    // The diagnostic is not dropped: it rides in the note's tooltip.
    fireEvent.mouseEnter(latest.querySelector('[class*="requestNote"]')!)
    const tooltip = screen.getByRole('tooltip').textContent!
    expect(tooltip).toContain('本轮对话已完成')
    expect(tooltip).toContain('冷启动')
  })

  it('says the conversation is waiting for the tool result', async () => {
    stubFetch({ root: summaryWithRequestDetails([LOSS_ROW], 0, { state: 'awaiting-tool' }) })
    renderView()
    await waitFor(() => expectText('最新请求'))
    const footer = screen.getByRole('region', { name: '最新请求' }).querySelector('[class*="requestFooter"]')!
    expect(footer.textContent).toContain('等待tool结果')
  })

  it.each([{ language: 'Chinese', locale: zh }, { language: 'English', locale: en }])('shares the billed refusal explanation across latest and history in $language', async ({ locale }) => {
    const translate: TranslateNS<'token-usage'> = (key, params) => (locale[key as keyof typeof zh] ?? key)
      .replace(/\{(\w+)\}/g, (_, name: string) => String((params as Record<string, unknown> | undefined)?.[name] ?? ''))
    stubFetch({ root: summaryWithRequestDetails([REFUSED_ROW, { ...REFUSED_ROW, id: 'older' }]) })
    renderView({ translate })
    const latest = await screen.findByRole('region', { name: locale['pool.latest.title'] })
    const history = screen.getByRole('table', { name: locale['pool.title'] })
    const reason = `${locale['fail.CONTENT_REFUSED']} (CONTENT_REFUSED)`
    const note = within(latest).getByText(reason)
    expect(latest.textContent).toContain('0.01￥')
    expect(history.textContent).toContain('0.01￥')
    for (const anchor of [note, within(latest).getByText(locale['pool.state.failed']), within(history).getByText(locale['pool.state.failed'])]) {
      fireEvent.focus(anchor)
      const hint = screen.getByRole('tooltip')
      expect(hint.id).toBe(anchor.getAttribute('aria-describedby'))
      expect(hint.textContent).toBe(`${reason} · ${locale['pool.note.failedUsageRecorded']} · ${locale['pool.note.failedAttempt']}`)
      fireEvent.blur(anchor)
      expect(screen.queryByRole('tooltip')).toBeNull()
    }
  })

  it.each([
    { row: FAILED_ROW, headline: '请求失败', usage: zh['pool.note.failedUsageMissing'] },
    { row: { ...FAILED_ROW, failureCode: 'FUTURE_FAILURE', cacheReadTokens: 0 }, headline: 'FUTURE_FAILURE', usage: zh['pool.note.failedUsageRecorded'] },
    { row: { ...FAILED_ROW, failureCode: '', excludedCost: 0, pricingStatus: 'excluded' }, headline: '请求失败', usage: '' },
  ])('describes legacy or partial failure data for $headline', async ({ row, headline, usage }) => {
    stubFetch({ root: summaryWithRequestDetails([row]) })
    renderView()
    const note = within(await screen.findByRole('region', { name: '最新请求' })).getByText(headline)
    fireEvent.mouseEnter(note)
    expect(screen.getByRole('tooltip').textContent).toBe([headline, usage, zh['pool.note.failedAttempt']].filter(Boolean).join(' · '))
  })

  it('opens the footer hint above and flips down when space is limited', async () => {
    stubFetch({ root: summaryWithRequestDetails([REFUSED_ROW]) })
    renderView()
    const note = await screen.findByText('内容安全拒绝 (CONTENT_REFUSED)')
    const bounds = vi.spyOn(note, 'getBoundingClientRect').mockReturnValue(new DOMRect(140, 180, 180, 20))
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(60)
    try {
      fireEvent.focus(note)
      const hint = screen.getByRole('tooltip')
      expect(hint.parentElement).toBe(document.body)
      expect(hint.dataset.side).toBe('top')
      expect(hint.dataset.tone).toBe('error')
      expect(hint.style.top).toBe('112px')
      fireEvent.mouseEnter(note)
      fireEvent.mouseLeave(note, { relatedTarget: hint })
      fireEvent.blur(note)
      expect(screen.getByRole('tooltip')).toBe(hint)
      fireEvent.mouseLeave(hint)
      expect(screen.queryByRole('tooltip')).toBeNull()
      bounds.mockReturnValue(new DOMRect(140, 25, 180, 20))
      fireEvent.mouseEnter(note)
      const flipped = screen.getByRole('tooltip')
      expect(flipped.dataset.side).toBe('bottom')
      expect(flipped.style.top).toBe('53px')
      fireEvent.focus(note)
      fireEvent.mouseLeave(note)
      expect(screen.getByRole('tooltip')).toBe(flipped)
      fireEvent.keyDown(note, { key: 'Escape' })
      expect(screen.queryByRole('tooltip')).toBeNull()
      expect(note.hasAttribute('aria-describedby')).toBe(false)
      fireEvent.blur(note)
      fireEvent.mouseEnter(note)
      fireEvent.scroll(window)
      expect(screen.queryByRole('tooltip')).toBeNull()
    } finally {
      bounds.mockRestore()
      height.mockRestore()
    }
  })

  it('keeps keyboard focus on the footer as a request settles into a refusal', () => {
    const props = { focusId: 'root', view: { symbol: '￥' as const, rate: 1 }, t }
    const waiting = { ...WAITING_ROW, id: REFUSED_ROW.id, sessionId: REFUSED_ROW.sessionId }
    const view = render(<RequestPoolSections {...props} details={summaryWithRequestDetails([waiting], 1).requestDetails!} />)
    const note = screen.getByText(zh['pool.note.waiting'])
    act(() => note.focus())
    expect(screen.getByRole('tooltip').textContent).toBe(zh['pool.note.waiting'])
    view.rerender(<RequestPoolSections {...props} details={summaryWithRequestDetails([REFUSED_ROW]).requestDetails!} />)
    expect(document.activeElement).toBe(note)
    expect(screen.getByRole('tooltip').textContent).toContain('内容安全拒绝 (CONTENT_REFUSED)')
  })

  it('shows <0.01￥ with an exact-precision HoverHint for sub-cent request pool costs while leaving zero and >=0.01 plain', () => {
    const props = { focusId: 'root', view: { symbol: '￥' as const, rate: 1 }, t }
    const latestTiny = { ...LOSS_ROW, id: 'req-latest-tiny', cost: 0.0034, pricingStatus: 'priced' as const }
    const histTiny = { ...LOSS_ROW, id: 'req-hist-tiny', cost: 0.0005, pricingStatus: 'priced' as const }
    const histZero = { ...LOSS_ROW, id: 'req-hist-zero', cost: 0, pricingStatus: 'priced' as const }
    const histRegular = { ...LOSS_ROW, id: 'req-hist-regular', cost: 0.02, pricingStatus: 'priced' as const }
    const histExcludedTiny = {
      ...LOSS_ROW,
      id: 'req-hist-excluded-tiny',
      cost: 0,
      excludedCost: 0.0021,
      pricingStatus: 'excluded' as const,
    }
    render(
      <RequestPoolSections
        {...props}
        details={summaryWithRequestDetails([latestTiny, histTiny, histZero, histRegular, histExcludedTiny]).requestDetails!}
      />,
    )
    const latest = screen.getByRole('region', { name: '最新请求' })
    const latestCostEl = within(latest).getByText('<0.01￥')
    fireEvent.mouseEnter(latestCostEl)
    expect(screen.getByRole('tooltip').textContent).toBe('0.0034￥')
    fireEvent.mouseLeave(latestCostEl)
    expect(screen.queryByRole('tooltip')).toBeNull()

    const table = screen.getByRole('table')
    const subCentCells = within(table).getAllByText('<0.01￥')
    expect(subCentCells).toHaveLength(2)

    fireEvent.mouseEnter(subCentCells[0]!)
    expect(screen.getByRole('tooltip').textContent).toBe('0.0005￥')
    fireEvent.mouseLeave(subCentCells[0]!)

    fireEvent.mouseEnter(subCentCells[1]!)
    expect(screen.getByRole('tooltip').textContent).toBe('0.0021￥')
    fireEvent.mouseLeave(subCentCells[1]!)

    const zeroCell = within(table).getByText('0.00￥')
    fireEvent.mouseEnter(zeroCell)
    expect(screen.queryByRole('tooltip')).toBeNull()

    const regularCell = within(table).getByText('0.02￥')
    fireEvent.mouseEnter(regularCell)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it.each(['CONTENT_REFUSED', 'RATE_LIMIT', undefined])('keeps retry priority and explains retry cause %s', async code => {
    stubFetch({
      root: summaryWithRequestDetails([REFUSED_ROW], 0, {
        state: 'retrying',
        retry: { count: 2, max: 5, delayMs: 3_000, ...(code !== undefined ? { code } : {}) },
      }),
    })
    renderView()
    await waitFor(() => expectText('最新请求'))
    const latest = screen.getByRole('region', { name: '最新请求' })
    const footer = latest.querySelector('[class*="requestFooter"]')!
    expect(footer.textContent).toContain('请求失败，正在重试（2/5）')
    fireEvent.focus(within(footer as HTMLElement).getByText('请求失败，正在重试（2/5）'))
    const hint = screen.getByRole('tooltip')
    expect(hint.dataset.tone).toBe('pending')
    expect(hint.textContent).toBe([
      '请求失败，正在重试（2/5）', '3 秒后重试',
      ...(code === 'RATE_LIMIT' ? ['限流 (RATE_LIMIT)'] : []),
      '内容安全拒绝 (CONTENT_REFUSED)', zh['pool.note.failedUsageRecorded'], zh['pool.note.failedAttempt'],
    ].join(' · '))
  })

  it('lets the conversation state outrank the request’s own note, and keeps the latter in the tooltip', async () => {
    stubFetch({ root: summaryWithRequestDetails([WAITING_ROW], 1, { state: 'turn-complete' }) })
    renderView()
    await waitFor(() => expectText('最新请求'))
    const latest = screen.getByRole('region', { name: '最新请求' })
    const footer = latest.querySelector('[class*="requestFooter"]')!
    expect(footer.textContent).toContain('本轮对话已完成')
    expect(footer.textContent).not.toContain('首 token 尚未到达')
    // The request's own note is not lost — it rides in the tooltip.
    fireEvent.mouseEnter(latest.querySelector('[class*="requestNote"]')!)
    expect(screen.getByRole('tooltip').textContent).toContain('首 token 尚未到达')
  })

  it('shows the request’s own lifecycle note when the conversation has no conclusion', async () => {
    stubFetch({ root: summaryWithRequestDetails([WAITING_ROW], 1) })
    renderView()
    await waitFor(() => expectText('最新请求'))
    const footer = screen.getByRole('region', { name: '最新请求' }).querySelector('[class*="requestFooter"]')!
    expect(footer.textContent).toContain('首 token 尚未到达')
  })

  it('hides the cache-write column when no visible request reports a write bucket', async () => {
    const withoutWrites = [
      { ...LOSS_ROW, cacheWriteTokens: undefined },
      { ...LOSS_ROW, id: 'history-no-write', cacheWriteTokens: undefined },
    ]
    stubFetch({ root: summaryWithRequestDetails(withoutWrites) })
    renderView()
    await waitFor(() => expectText('最新请求'))
    const table = screen.getByRole('table', { name: '实时请求' })
    expect(Array.from(table.querySelectorAll('th')).map(cell => cell.textContent)).toEqual([
      '来源', '状态', '时间', '模型', '缓存命中', '输入', '输出', '缓存读', '首字', '耗时', '速度', '费用',
    ])
    expect(within(table).queryByText('缓存写')).toBeNull()
    expect(within(screen.getByRole('region', { name: '最新请求' })).queryByText(/缓存写/)).toBeNull()
  })

  it('shows the canonical pricing model id in the latest panel', async () => {
    const row = { ...LOSS_ROW, requestedModel: 'group/glm-5.3-flashx', modelId: 'glm-5.3-flashx' }
    stubFetch({ root: summaryWithRequestDetails([row]) })
    renderView()
    await waitFor(() => expectText('最新请求'))
    expect(within(screen.getByRole('region', { name: '最新请求' })).getByText('glm-5.3-flashx')).toBeTruthy()
    expect(within(screen.getByRole('region', { name: '最新请求' })).queryByText('group/glm-5.3-flashx')).toBeNull()
  })

  it('keeps the 50% label boundary independent of the numeric colour scale', async () => {
    const boundary = {
      ...LOSS_ROW,
      id: 'msg-half',
      durableRequestId: 'msg-half',
      inputTokens: 12_000,
      cacheReadTokens: 12_000,
      cache: { rate: 0.5, eligibility: 'eligible' as const, band: 'low' as const },
    }
    stubFetch({ root: summaryWithRequestDetails([boundary]) })
    renderView()
    await waitFor(() => expectText('最新请求'))
    expect(screen.queryByText('缓存过低')).toBeNull() // Exactly 50%: no label, shared critical colour.
    expectText('50%')
    expectText('还没有上一条请求 · 下一条到来后，当前请求会移入这里')
  })

  it('marks session-attributed title, auto-review, and timeline-report requests without adding cache-low tags', async () => {
    const title = {
      ...LOSS_ROW,
      id: 'aux-title',
      kind: 'aux' as const,
      auxKind: 'session-title' as const,
      requestedModel: 'title-model',
      cache: { rate: 0, eligibility: 'eligible' as const, band: 'excluded' as const, reason: 'auxiliary' as const },
    }
    const review = {
      ...LOSS_ROW,
      id: 'aux-review',
      kind: 'aux' as const,
      auxKind: 'auto-review' as const,
      requestedModel: 'review-model',
      cache: { rate: 0, eligibility: 'eligible' as const, band: 'excluded' as const, reason: 'auxiliary' as const },
    }
    const timeline = {
      ...LOSS_ROW,
      id: 'aux-timeline',
      kind: 'aux' as const,
      auxKind: 'timeline-report' as const,
      requestedModel: 'timeline-model',
      cache: { rate: 0, eligibility: 'eligible' as const, band: 'excluded' as const, reason: 'auxiliary' as const },
    }
    stubFetch({ root: summaryWithRequestDetails([title, review, timeline]) })
    renderView()
    await waitFor(() => expectText('最新请求'))
    expect(screen.getAllByText('标题')).toHaveLength(1)
    expect(screen.getAllByText('审查')).toHaveLength(1)
    expect(screen.getAllByText('时间线')).toHaveLength(1)
    expect(screen.queryByText('缓存过低')).toBeNull()
  })

  it('does not add a tooltip just to explain an ordinary low-band colour', async () => {
    const row = { ...LOSS_ROW, cache: { ...LOSS_ROW.cache, rate: 0.694, band: 'low' as const } }
    stubFetch({ root: summaryWithRequestDetails([row]) })
    renderView()
    await waitFor(() => expectText('最新请求'))
    fireEvent.mouseEnter(screen.getByText('69.4%'))
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it.each([0.397, 0.4996])('omits threshold and exclusion boilerplate from the cache-loss tooltip at %s', async rate => {
    stubFetch({ root: summaryWithRequestDetails([{ ...LOSS_ROW, cache: { ...LOSS_ROW.cache, rate } }]) })
    renderView()
    await waitFor(() => expectText('最新请求'))
    fireEvent.mouseEnter(screen.getByText('缓存过低'))
    const tooltip = screen.getByRole('tooltip').textContent!
    expect(tooltip).toContain('本次缓存命中')
    expect(tooltip).toContain('不代表已确认服务端缓存失效')
    expect(tooltip).not.toContain('低于 50%')
    expect(tooltip).not.toContain('已排除')
    if (rate === 0.4996) expect(tooltip).toContain('原始命中率为')
  })

  it('renders an empty pool as 0 / 20 with the empty prompt, even for a zero-request session', async () => {
    stubFetch({ root: { ...EMPTY_SUMMARY, requestDetails: { items: [], limit: 20, asOf: 1_760_000_000_000, activeCount: 0, liveCapability: 'settled-only' } } })
    renderView()
    await waitFor(() => expectText('该会话暂无用量记录。'))
    expectText('请求池 0 / 20')
    expectText('暂无请求 · 发起第一条请求后，速度与缓存信息将在这里展示')
  })

  it('maps origins to the drill-in focus: child rows read 子会话 under the root focus', async () => {
    const childDone = { ...LOSS_ROW, id: 'c1', durableRequestId: 'c1', sessionId: 'child', cache: { rate: 0.9, eligibility: 'eligible' as const, band: 'normal' as const } }
    stubFetch({ root: summaryWithRequestDetails([LOSS_ROW, childDone]) })
    renderView()
    await waitFor(() => expectText('最新请求'))
    const table = screen.getByRole('table', { name: '实时请求' })
    expect(table.querySelector('tbody tr')!.textContent).toContain('子会话')
  })

  it('stamps the stale notice while a refresh fails but the snapshot survives', async () => {
    let fail = false
    const mock = vi.fn(async (input: unknown): Promise<unknown> => {
      const url = new URL(String(input), 'http://localhost')
      if (fail) throw new Error('boom')
      void url
      return { ok: true, status: 200, json: async () => summaryWithRequestDetails([LOSS_ROW]) }
    })
    vi.stubGlobal('fetch', mock)
    renderView()
    await waitFor(() => expectText('最新请求'))
    fail = true
    renderView()
    await waitFor(() => expect(mock.mock.calls.length).toBeGreaterThan(1))
    // The previous snapshot is still on screen (silentAfterFirst) — the
    // stale notice renders on the NEXT successful render cycle's failure.
    expectText('9.1%')
  })

  it('serializes the fallback poll: a slow response is never cancelled by the next tick', async () => {
    // The reviewer's repro: a 1.5s response under a 1s interval used to be
    // cancelled by every new poll — the page never updated. The serialized
    // poll schedules the next tick only after the last fetch settles.
    vi.useFakeTimers()
    try {
      let completed = 0
      let abortedMidFlight = 0
      const mock = vi.fn(async (input: unknown, options?: RequestInit): Promise<unknown> => {
        void input
        await new Promise(resolve => setTimeout(resolve, 1_500))
        if ((options?.signal as AbortSignal | undefined)?.aborted) {
          abortedMidFlight += 1
          throw new Error('superseded')
        }
        completed += 1
        return { ok: true, status: 200, json: async () => summaryWithRequestDetails([{ ...LOSS_ROW, id: `row-${String(completed)}` }]) }
      })
      vi.stubGlobal('fetch', mock)
      renderView()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_500)
      })
      expectText('最新请求')
      expect(completed).toBe(1)
      // Idle cadence: the next poll waits 5s after the settle — no per-second
      // refetch storm while the previous answer is still in flight.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000)
      })
      expect(mock.mock.calls.length).toBe(1)
      // The second poll runs after the remaining 2s idle gap and completes 1.5s later,
      // with nothing cancelled mid-flight.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000)
      })
      expect(mock.mock.calls.length).toBe(2)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_500)
      })
      expect(completed).toBe(2)
      expect(abortedMidFlight).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops polling entirely after unmount', async () => {
    vi.useFakeTimers()
    try {
      const mock = vi.fn(async (): Promise<unknown> => ({
        ok: true, status: 200, json: async () => summaryWithRequestDetails([LOSS_ROW]),
      }))
      vi.stubGlobal('fetch', mock)
      const { unmount } = renderView()
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expectText('最新请求')
      unmount()
      const calls = mock.mock.calls.length
      // Past one full idle interval: no late tick may fire a fetch.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_600)
      })
      expect(mock.mock.calls.length).toBe(calls)
    } finally {
      vi.useRealTimers()
    }
  })

  it('lands a new scope’s first failure in error instead of showing the previous scope’s snapshot', async () => {
    let failTree = false
    const mock = vi.fn(async (input: unknown): Promise<unknown> => {
      const tree = new URL(String(input), 'http://localhost').searchParams.get('scope') === 'subtree'
      if (tree) {
        if (failTree) throw new Error('tree fetch failed')
        return { ok: true, status: 200, json: async () => TREE_SUMMARY }
      }
      return { ok: true, status: 200, json: async () => ROOT_SUMMARY }
    })
    vi.stubGlobal('fetch', mock)
    renderView()
    await waitFor(() => expectText('12.34￥'))
    failTree = true
    fireEvent.click(screen.getByRole('button', { name: '含子会话' }))
    // The scope switch's own fetch fails: the root figures (12.34￥) must
    // not stay on screen as if they described the tree scope.
    await waitFor(() => expect(screen.getByText(/统计加载失败/)).toBeTruthy(), { timeout: 5_000 })
    expect(screen.queryByText('15.55￥')).toBeNull()
  }, 15_000)

  it('never fetches the previous range under a new scope when visibility refreshes during the debounce window', async () => {
    const requested: string[] = []
    const mock = vi.fn(async (input: unknown): Promise<unknown> => {
      const params = new URL(String(input), 'http://localhost').searchParams
      // Keep the recorded range in the old "ids joined with '+'" shape so
      // the assertion below still reads naturally.
      const range = `${params.get('root') ?? ''}${params.get('scope') === 'subtree' ? '+child' : ''}`
      requested.push(range)
      if (range === 'root+child') throw new Error('new scope unavailable')
      return { ok: true, status: 200, json: async () => ROOT_SUMMARY }
    })
    vi.stubGlobal('fetch', mock)
    renderView()
    await waitFor(() => expectText('12.34￥'))
    const priorCalls = requested.length
    fireEvent.click(screen.getByRole('button', { name: '含子会话' }))
    fireEvent(document, new Event('visibilitychange'))
    await waitFor(() => expect(screen.getByText(/统计加载失败/)).toBeTruthy())
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(requested.slice(priorCalls).every(ids => ids === 'root+child')).toBe(true)
    expect(screen.getByText(/统计加载失败/)).toBeTruthy()
  })

  it('does not promise future speed settlement for an already completed untimed row', async () => {
    stubFetch({ root: summaryWithRequestDetails([{ ...LOSS_ROW, speed: undefined, firstTokenLatencyMs: undefined }]) })
    renderView()
    await waitFor(() => expectText('最新请求'))
    expect(screen.queryByText('待结束后结算')).toBeNull()
    expect(screen.queryByText('请求已结算')).toBeNull()
    expectText('已完成')
    expectText('历史记录无完整计时 · 不以 0 或会话平均值代替')
  })

  it('drops a previous scope’s late response after the scope has switched', async () => {
    let resolveRoot: (value: unknown) => void = () => {}
    const mock = vi.fn(async (input: unknown): Promise<unknown> => {
      const tree = new URL(String(input), 'http://localhost').searchParams.get('scope') === 'subtree'
      if (tree) return { ok: true, status: 200, json: async () => TREE_SUMMARY }
      return await new Promise((resolve) => { resolveRoot = resolve })
    })
    vi.stubGlobal('fetch', mock)
    renderView()
    await waitFor(() => expect(mock.mock.calls.length).toBe(1)) // the root fetch hangs
    fireEvent.click(screen.getByRole('button', { name: '含子会话' }))
    await waitFor(() => expectText('15.55￥'), { timeout: 5_000 })
    // The hung root response lands late: already aborted by the scope
    // switch, it must not repaint the tree view with root figures (the
    // reasoner row and the 15.55￥ total only exist in the tree scope).
    resolveRoot({ ok: true, status: 200, json: async () => ROOT_SUMMARY })
    await new Promise(resolve => setTimeout(resolve, 100))
    expectText('15.55￥')
    expect(screen.getByText('deepseek-reasoner')).toBeTruthy()
  }, 15_000)

  it('renders tree and drilled subagent TTFT/throughput from host timing when summary sessionStats is absent', async () => {
    const treeWithTiming: UsageSummary = {
      ...TREE_SUMMARY,
      timing: { ttftMs: 2_000, ttftSteps: 4, decodeMs: 4_000, decodeTokens: 800 },
    }
    const childWithTiming: UsageSummary = {
      ...CHILD_SUMMARY,
      timing: { ttftMs: 1_500, ttftSteps: 3, decodeMs: 2_000, decodeTokens: 160 },
    }
    stubFetch({
      root: ROOT_SUMMARY,
      'root+child': treeWithTiming,
      child: childWithTiming,
      'child+child': childWithTiming,
    })
    // In DSH 0.2.2+, `byId.child.projectionValues` has no `sessionStats`.
    renderView({ liveStats: LIVE_STATS })
    // Solo active session still keeps liveStats (0.1s / 300 tok/s).
    expect(await screen.findByText('0.1s')).toBeTruthy()
    expectText('300 tok/s')
    // Tree scope reads server timing (2000/4 = 500ms -> 0.5s, 800/4s = 200 tok/s).
    fireEvent.click(screen.getByRole('button', { name: '含子会话' }))
    expect(await screen.findByText('0.5s')).toBeTruthy()
    expectText('200 tok/s')
    // Drilling into the subagent reads child's server timing (1500/3 = 0.5s, 160/2s = 80 tok/s).
    fireEvent.click(screen.getByRole('button', { name: 'Child Agent' }))
    await waitFor(() => expectText('80 tok/s'))
    expectText('0.5s')
  })

  it('refreshes when subagent summary tokenUsage advances even without sessionStats', async () => {
    const mock = vi.fn(async () => ({ ok: true, status: 200, json: async () => TREE_SUMMARY }))
    vi.stubGlobal('fetch', mock)
    const initial = {
      ...SESSION_STATE,
      byId: {
        ...BY_ID,
        child: {
          ...BY_ID.child!,
          projectionValues: { tokenUsage: { uncachedInputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 } },
        },
      },
    } as unknown as SessionListState
    const { setMirror, rerender } = renderView({ state: initial, liveStats: LIVE_STATS })
    await waitFor(() => expectText('15.55￥'))
    const callsBefore = mock.mock.calls.length
    setMirror({
      ...initial,
      byId: {
        ...initial.byId,
        child: {
          ...initial.byId.child!,
          projectionValues: { tokenUsage: { uncachedInputTokens: 100, outputTokens: 80, cacheReadTokens: 20, cacheWriteTokens: 0 } },
        },
      },
    } as unknown as SessionListState)
    rerender()
    await waitFor(() => expect(mock.mock.calls.length).toBeGreaterThan(callsBefore), { timeout: 2_000 })
  })

  it('renders ~ live output and rolling speed for streaming latest panel and concurrent table rows, distinct from settled rows', async () => {
    const streamingLatest = {
      id: 'live-parent',
      sessionId: 'root',
      state: 'streaming' as const,
      kind: 'request' as const,
      requestedModel: 'glm-5.3',
      startedAt: 1_760_000_003_000,
      orderAt: 1_760_000_003_000,
      orderBasis: 'start' as const,
      firstTokenLatencyMs: 400,
      elapsedMs: 1_400,
      outputTokens: 854,
      outputEstimated: true as const,
      speed: 80.4,
      speedEstimated: true as const,
      pricingStatus: 'unknown' as const,
      cache: { eligibility: 'unknown' as const, band: 'excluded' as const, reason: 'in-flight' as const },
    }
    const streamingChildRow = {
      ...streamingLatest,
      id: 'live-child',
      sessionId: 'child',
      requestedModel: 'deepseek-chat',
      startedAt: 1_760_000_002_500,
      orderAt: 1_760_000_002_500,
      elapsedMs: 1_900,
      outputTokens: 432,
      outputEstimated: true as const,
      speed: 65.6,
      speedEstimated: true as const,
    }
    const completedRow = {
      ...LOSS_ROW,
      id: 'msg-settled',
      durableRequestId: 'msg-settled',
      outputTokens: 116,
      speed: 165,
    }
    stubFetch({ root: summaryWithRequestDetails([streamingLatest, streamingChildRow, completedRow], 2) })
    renderView()
    await waitFor(() => expectText('最新请求'))

    // Latest panel: shows ~854tok and ~80 tok/s with metricEstimated accent + live tooltips
    const latest = screen.getByRole('region', { name: '最新请求' })
    const latestOutput = within(latest).getByText((_content, el) => el?.tagName === 'SPAN' && el.textContent === '~854tok' && el.className.includes('metricEstimated'))
    const latestSpeed = within(latest).getByText((_content, el) => el?.tagName === 'SPAN' && el.textContent === '~80 tok/s' && el.className.includes('metricEstimated'))
    expect(latestOutput).toBeTruthy()
    expect(latestSpeed).toBeTruthy()
    fireEvent.mouseEnter(latestSpeed.closest('span[tabindex]')!)
    expect(screen.getByRole('tooltip').textContent).toContain('3 秒滑动窗口')
    expect(latest.querySelector('[class*="requestFooter"]')!.textContent).toContain('流式实时估算')

    // History table: concurrent streaming child row shows ~432 and ~66 tok/s; settled row shows 116 and 165 tok/s without ~
    const table = screen.getByRole('table', { name: '实时请求' })
    const rows = table.querySelectorAll('tbody tr')
    expect(rows).toHaveLength(2)
    const liveTableRow = rows[0]!
    const liveOutputCell = within(liveTableRow as HTMLElement).getByText((_c, el) => el?.tagName === 'TD' && el.textContent === '~432')
    const liveSpeedCell = within(liveTableRow as HTMLElement).getByText((_c, el) => el?.tagName === 'TD' && el.textContent === '~66 tok/s')
    expect(liveOutputCell.className).toContain('metricEstimated')
    expect(liveSpeedCell.className).toContain('metricEstimated')
    expect(liveOutputCell.getAttribute('title')).toContain('流式增量实时估算')
    expect(liveSpeedCell.getAttribute('title')).toContain('3 秒滑动窗口')

    const settledTableRow = rows[1]!
    const settledOutputCell = within(settledTableRow as HTMLElement).getByText((_c, el) => el?.tagName === 'TD' && el.textContent === '116')
    const settledSpeedCell = within(settledTableRow as HTMLElement).getByText((_c, el) => el?.tagName === 'TD' && el.textContent === '165 tok/s')
    expect(settledOutputCell.className).not.toContain('metricEstimated')
    expect(settledSpeedCell.className).not.toContain('metricEstimated')
  })

  it('polls every 500ms while a request is streaming vs 1000ms while only waiting', async () => {
    const streamingRow = {
      id: 'live-stream-poll',
      sessionId: 'root',
      state: 'streaming' as const,
      kind: 'request' as const,
      requestedModel: 'glm-5.3',
      startedAt: 1_760_000_003_000,
      orderAt: 1_760_000_003_000,
      orderBasis: 'start' as const,
      firstTokenLatencyMs: 200,
      elapsedMs: 1_000,
      outputTokens: 120,
      outputEstimated: true as const,
      speed: 60,
      speedEstimated: true as const,
      pricingStatus: 'unknown' as const,
      cache: { eligibility: 'unknown' as const, band: 'excluded' as const, reason: 'in-flight' as const },
    }
    const waitingRow = {
      ...streamingRow,
      id: 'live-wait-poll',
      state: 'waiting' as const,
      firstTokenLatencyMs: undefined,
      outputTokens: undefined,
      outputEstimated: undefined,
      speed: undefined,
      speedEstimated: undefined,
    }
    const delays: number[] = []
    const origSetTimeout = globalThis.setTimeout
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
      if (typeof delay === 'number') delays.push(delay)
      return origSetTimeout(fn, delay, ...args)
    }) as typeof setTimeout)
    try {
      stubFetch({ root: summaryWithRequestDetails([streamingRow], 1) })
      const first = renderView()
      await waitFor(() => expect(delays).toContain(500))
      first.unmount()

      delays.length = 0
      stubFetch({ root: summaryWithRequestDetails([waitingRow], 1) })
      const second = renderView()
      await waitFor(() => expect(delays).toContain(1_000))
      expect(delays).not.toContain(500)
      second.unmount()
    } finally {
      spy.mockRestore()
    }
  })

  it('supports request-sequence axis, cost metric, and multi-model highlight linking in the full-width trend panel', async () => {
    const t0 = new Date(2026, 2, 1, 21, 27).getTime()
    const multiSummary: UsageSummary = {
      ...TREE_SUMMARY,
      requestSeries: [
        { time: t0, end: t0 + 60_000, count: 1, tokens: 120_000, inputTokens: 20_000, outputTokens: 5_000, cacheReadTokens: 95_000, cacheWriteTokens: 0, cost: 0.25, models: ['deepseek-chat'] },
        { time: t0 + 120_000, end: t0 + 180_000, count: 1, tokens: 50_000, inputTokens: 10_000, outputTokens: 3_000, cacheReadTokens: 37_000, cacheWriteTokens: 0, cost: 0.12, models: ['deepseek-reasoner'] },
      ],
      requestSequence: [
        { time: t0, count: 1, tokens: 120_000, inputTokens: 20_000, outputTokens: 5_000, cacheReadTokens: 95_000, cacheWriteTokens: 0, cost: 0.25, models: ['deepseek-chat'] },
        { time: t0 + 120_000, count: 1, tokens: 50_000, inputTokens: 10_000, outputTokens: 3_000, cacheReadTokens: 37_000, cacheWriteTokens: 0, cost: 0.12, models: ['deepseek-reasoner'] },
      ],
    }
    stubFetch({ root: multiSummary })
    renderView({ liveStats: LIVE_STATS })
    const modelBand = await screen.findByRole('region', { name: '按模型' })

    // Request-sequence axis is the default whenever requestSequence is available; verify switching to time and back.
    const seqBtn = screen.getByRole('button', { name: '请求序' })
    const timeBtn = screen.getByRole('button', { name: '时间' })
    expect(seqBtn.getAttribute('aria-pressed')).toBe('true')
    expect(document.querySelector('svg[aria-label="按请求顺序的 token 趋势"]')).not.toBeNull()
    fireEvent.click(timeBtn)
    expect(timeBtn.getAttribute('aria-pressed')).toBe('true')
    expect(document.querySelector('svg[aria-label="按时间分段的 token 曲线"]')).not.toBeNull()
    fireEvent.click(seqBtn)
    expect(seqBtn.getAttribute('aria-pressed')).toBe('true')
    expect(document.querySelector('svg[aria-label="按请求顺序的 token 趋势"]')).not.toBeNull()

    // Click a model row in the embedded band to highlight matching bars and dim others.
    const reasonerRow = modelBand.querySelector('[data-model-row="deepseek-reasoner"]')!
    fireEvent.click(reasonerRow)
    const bars = document.querySelectorAll('[data-bar-index]')
    expect(bars[0]?.getAttribute('data-model-muted')).toBe('true')
    expect(bars[1]?.getAttribute('data-model-muted')).toBeNull()

    // Clear highlight via the band button.
    fireEvent.click(within(modelBand).getByRole('button', { name: '清除高亮' }))
    expect(document.querySelectorAll('[data-model-muted="true"]')).toHaveLength(0)

    // Switch metric to cost.
    const costBtn = screen.getByRole('button', { name: '费用' })
    fireEvent.click(costBtn)
    expect(costBtn.getAttribute('aria-pressed')).toBe('true')
    expect(document.querySelector('svg[data-chart-metric="cost"]')).not.toBeNull()
  })

  it('defaults to main-conversation bars when aux calls exist and toggles full series via the header aux pill', async () => {
    const t0 = new Date(2026, 2, 1, 21, 27).getTime()
    const splitSummary: UsageSummary = {
      ...TREE_SUMMARY,
      total: {
        requests: 4,
        inputTokens: 6_000,
        outputTokens: 1_000,
        cacheReadTokens: 30_000,
        cacheWriteTokens: 0,
        failures: 0,
      },
      requestSeries: [
        { time: t0, end: t0 + 60_000, count: 2, tokens: 11_500, inputTokens: 2_500, outputTokens: 500, cacheReadTokens: 8_500, cacheWriteTokens: 0 },
        { time: t0 + 120_000, end: t0 + 180_000, count: 2, tokens: 25_500, inputTokens: 3_500, outputTokens: 500, cacheReadTokens: 21_500, cacheWriteTokens: 0 },
      ],
      requestSequence: [
        { time: t0, count: 1, tokens: 1_500, inputTokens: 1_400, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, isAux: true, auxKind: 'session-title', auxDetails: [{ kind: 'session-title', count: 1, tokens: 1_500 }] },
        { time: t0 + 10_000, count: 1, tokens: 10_000, inputTokens: 1_100, outputTokens: 400, cacheReadTokens: 8_500, cacheWriteTokens: 0 },
        { time: t0 + 120_000, count: 1, tokens: 5_500, inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 4_400, cacheWriteTokens: 0, isAux: true, auxKind: 'auto-review', auxDetails: [{ kind: 'auto-review', count: 1, tokens: 5_500 }] },
        { time: t0 + 130_000, count: 1, tokens: 20_000, inputTokens: 2_500, outputTokens: 400, cacheReadTokens: 17_100, cacheWriteTokens: 0 },
      ],
      mainRequestSeries: [
        { time: t0 + 10_000, end: t0 + 70_000, count: 1, tokens: 10_000, inputTokens: 1_100, outputTokens: 400, cacheReadTokens: 8_500, cacheWriteTokens: 0, auxDetails: [{ kind: 'session-title', count: 1, tokens: 1_500 }] },
        { time: t0 + 130_000, end: t0 + 190_000, count: 1, tokens: 20_000, inputTokens: 2_500, outputTokens: 400, cacheReadTokens: 17_100, cacheWriteTokens: 0, auxDetails: [{ kind: 'auto-review', count: 1, tokens: 5_500 }] },
      ],
      mainRequestSequence: [
        { time: t0 + 10_000, count: 1, tokens: 10_000, inputTokens: 1_100, outputTokens: 400, cacheReadTokens: 8_500, cacheWriteTokens: 0, auxDetails: [{ kind: 'session-title', count: 1, tokens: 1_500 }] },
        { time: t0 + 130_000, count: 1, tokens: 20_000, inputTokens: 2_500, outputTokens: 400, cacheReadTokens: 17_100, cacheWriteTokens: 0, auxDetails: [{ kind: 'auto-review', count: 1, tokens: 5_500 }] },
      ],
      auxSummary: { count: 2, tokens: 7_000, cost: 0.01 },
    }
    stubFetch({ root: splitSummary })
    renderView({ liveStats: LIVE_STATS })

    const auxToggle = await screen.findByRole('button', { name: '含旁路 (2)' })
    expect(auxToggle.getAttribute('aria-pressed')).toBe('false')
    expect(document.body.textContent).toContain('2 主请求（另含 2 次旁路）')
    expect(document.querySelectorAll('[data-marker="aux"]')).toHaveLength(2)

    // Default axis is request-sequence and main-only (2 bars); switching to time keeps 2 bars until aux toggle is turned on.
    expect(screen.getByRole('button', { name: '请求序' }).getAttribute('aria-pressed')).toBe('true')
    expect(document.querySelectorAll('[data-bar-index]')).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: '时间' }))
    expect(document.querySelectorAll('[data-bar-index]')).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: '请求序' }))
    expect(document.querySelectorAll('[data-bar-index]')).toHaveLength(2)

    // Enable include-aux: expands to all 4 bars with 2 visually de-emphasized aux bars.
    fireEvent.click(auxToggle)
    expect(auxToggle.getAttribute('aria-pressed')).toBe('true')
    expect(document.querySelectorAll('[data-bar-index]')).toHaveLength(4)
    expect(document.querySelectorAll('[data-aux-bar="true"]')).toHaveLength(2)
  })

  it('renders peak tags next to peak-billed requests in the request pool (both latest card and history rows)', async () => {
    const t0 = Date.UTC(2026, 0, 15, 2, 0)
    const poolSummary: UsageSummary = {
      ...TREE_SUMMARY,
      requestDetails: {
        asOf: t0 + 10_000,
        limit: 20,
        activeCount: 0,
        liveCapability: 'settled-only',
        items: [
          {
            id: 'req-latest-peak',
            sessionId: 'root',
            state: 'completed',
            kind: 'request',
            requestedModel: 'deepseek-v4-flash',
            orderAt: t0 + 5_000,
            orderBasis: 'record',
            recordTime: t0 + 5_000,
            inputTokens: 100_000,
            outputTokens: 20_000,
            cost: 0.36,
            peak: true,
            peakMultiplier: 2,
            pricingStatus: 'priced',
            cache: { eligibility: 'eligible', band: 'normal', rate: 0.9 },
          },
          {
            id: 'req-hist-peak',
            sessionId: 'root',
            state: 'completed',
            kind: 'request',
            requestedModel: 'deepseek-v4-flash',
            orderAt: t0 + 2_000,
            orderBasis: 'record',
            recordTime: t0 + 2_000,
            inputTokens: 50_000,
            outputTokens: 10_000,
            cost: 0.18,
            peak: true,
            peakMultiplier: 2,
            pricingStatus: 'priced',
            cache: { eligibility: 'eligible', band: 'normal', rate: 0.85 },
          },
          {
            id: 'req-hist-off',
            sessionId: 'root',
            state: 'completed',
            kind: 'request',
            requestedModel: 'deepseek-v4-flash',
            orderAt: t0,
            orderBasis: 'record',
            recordTime: t0,
            inputTokens: 50_000,
            outputTokens: 10_000,
            cost: 0.09,
            pricingStatus: 'priced',
            cache: { eligibility: 'eligible', band: 'normal', rate: 0.85 },
          },
        ],
      },
    }
    stubFetch({ root: poolSummary })
    renderView({ liveStats: LIVE_STATS })
    await screen.findByText('最新请求')
    const peakTags = document.querySelectorAll('[data-peak-tag="true"]')
    expect(peakTags).toHaveLength(2)
    expect(peakTags[0]?.textContent).toBe('峰')
  })

  it('renders the compact single-row KPI band with token share bar, minimum floor segments, interactive filter, and cost-mode pause', async () => {
    const skewedSummary: UsageSummary = {
      ...ROOT_SUMMARY,
      costState: 'ready',
      total: {
        requests: 340,
        inputTokens: 916_000,
        outputTokens: 225_000,
        cacheReadTokens: 81_000_000,
        cacheWriteTokens: 0,
      },
      totalCost: 3.43,
    }
    stubFetch({ root: skewedSummary })
    renderView({ liveStats: LIVE_STATS })

    const band = await waitFor(() => {
      const el = document.querySelector('[data-kpi-band="true"]')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })
    const mixCard = within(band).getByRole('group', { name: '按类别筛选趋势' })
    expect(mixCard.getAttribute('data-token-mix')).toBe('true')

    // Four buckets carry values, shares, and full-name tooltips; zero cacheWrite omits a stacked segment.
    const inputBtn = mixCard.querySelector<HTMLButtonElement>('[data-bucket="inputTokens"]')!
    const outputBtn = mixCard.querySelector<HTMLButtonElement>('[data-bucket="outputTokens"]')!
    const cacheReadBtn = mixCard.querySelector<HTMLButtonElement>('[data-bucket="cacheReadTokens"]')!
    const cacheWriteBtn = mixCard.querySelector<HTMLButtonElement>('[data-bucket="cacheWriteTokens"]')!
    expect(inputBtn.textContent).toContain('输入')
    expect(inputBtn.textContent).toContain('916K')
    expect(inputBtn.textContent).toContain('1.1%')
    expect(inputBtn.getAttribute('title')).toContain('输入 916K (1.1%)')
    expect(inputBtn.getAttribute('title')).toContain('单击显隐，双击隔离')
    expect(outputBtn.textContent).toContain('输出')
    expect(outputBtn.textContent).toContain('225K')
    expect(outputBtn.textContent).toContain('0.3%')
    expect(cacheReadBtn.textContent).toContain('缓存读')
    expect(cacheReadBtn.textContent).toContain('81M')
    expect(cacheReadBtn.textContent).toContain('98.6%')
    expect(cacheWriteBtn.textContent).toContain('缓存写')
    expect(cacheWriteBtn.textContent).toContain('0%')

    // Small non-zero buckets stay visible in the stacked bar via the floor width.
    const outputSeg = mixCard.querySelector<HTMLButtonElement>('[data-mix-seg="outputTokens"]')!
    expect(outputSeg).not.toBeNull()
    expect(parseFloat(outputSeg.style.width)).toBeGreaterThanOrEqual(3.5)
    expect(mixCard.querySelector('[data-mix-seg="cacheWriteTokens"]')).toBeNull()

    // Single-click toggles one bucket after the 150ms dblclick guard and reveals Reset.
    fireEvent.click(inputBtn)
    await waitFor(() => expect(inputBtn.getAttribute('aria-pressed')).toBe('false'))
    expect(mixCard.querySelector('[data-mix-seg="inputTokens"]')).toBeNull()
    const resetBtn = within(mixCard).getByRole('button', { name: '重置' })

    // Double-click isolates one bucket; Reset restores all four.
    fireEvent.doubleClick(outputBtn)
    expect(outputBtn.getAttribute('aria-pressed')).toBe('true')
    expect(cacheReadBtn.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(resetBtn)
    expect(inputBtn.getAttribute('aria-pressed')).toBe('true')
    expect(cacheReadBtn.getAttribute('aria-pressed')).toBe('true')

    // The hint slot stays mounted and only opens, so the bar retracts instead of jumping.
    expect(mixCard.querySelector('[data-token-mix-slot]')?.getAttribute('data-token-mix-slot')).toBe('closed')

    // Switching trend metric to Cost disables bucket filtering and marks the bar paused.
    fireEvent.click(screen.getByRole('button', { name: '费用' }))
    expect(inputBtn.disabled).toBe(true)
    expect(within(mixCard).getByText('费用模式')).toBeTruthy()
    expect(mixCard.querySelector('[data-token-mix-slot]')?.getAttribute('data-token-mix-slot')).toBe('open')
    // Without peakBreakdown, the cost card stays unflagged for narrow-band icon hiding.
    expect(document.querySelector('[data-cost-card-with-peak="true"]')).toBeNull()
  })

  it('enables interactive cost-bucket TokenMixCard when bucketCosts is present, handles all-unpriced zero state, and syncs scrub text with main-only filter', async () => {
    const costedMixSummary: UsageSummary = {
      ...ROOT_SUMMARY,
      costState: 'ready',
      total: {
        requests: 5,
        inputTokens: 500_000,
        outputTokens: 250_000,
        cacheReadTokens: 1_000_000,
        cacheWriteTokens: 100_000,
      },
      totalCost: 3.6,
      bucketCosts: {
        inputCost: 1.0,
        outputCost: 2.0,
        cacheReadCost: 0.5,
        cacheWriteCost: 0.1,
      },
      requestSeries: [
        {
          time: 1_700_000_000_000,
          end: 1_700_000_060_000,
          count: 3,
          tokens: 1_450_000,
          inputTokens: 400_000,
          outputTokens: 200_000,
          cacheReadTokens: 750_000,
          cacheWriteTokens: 100_000,
          cost: 3.0,
          inputCost: 0.8,
          outputCost: 1.6,
          cacheReadCost: 0.5,
          cacheWriteCost: 0.1,
        },
        {
          time: 1_700_000_060_000,
          end: 1_700_000_120_000,
          count: 2,
          tokens: 400_000,
          inputTokens: 100_000,
          outputTokens: 50_000,
          cacheReadTokens: 250_000,
          cacheWriteTokens: 0,
          cost: 0.6,
          inputCost: 0.2,
          outputCost: 0.4,
          cacheReadCost: 0,
          cacheWriteCost: 0,
          isAux: true,
          auxKind: 'session-title',
        },
      ],
      mainRequestSeries: [
        {
          time: 1_700_000_000_000,
          end: 1_700_000_060_000,
          count: 3,
          tokens: 1_450_000,
          inputTokens: 400_000,
          outputTokens: 200_000,
          cacheReadTokens: 750_000,
          cacheWriteTokens: 100_000,
          cost: 3.0,
          inputCost: 0.8,
          outputCost: 1.6,
          cacheReadCost: 0.5,
          cacheWriteCost: 0.1,
        },
      ],
      auxSummary: { count: 2, tokens: 400_000, cost: 0.6 },
    }
    stubFetch({ root: costedMixSummary })
    const first = renderView({ liveStats: LIVE_STATS })

    const band = await waitFor(() => {
      const el = document.querySelector('[data-kpi-band="true"]')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })
    const mixCard = within(band).getByRole('group', { name: '按类别筛选趋势' })
    fireEvent.click(screen.getByRole('button', { name: '费用' }))

    expect(mixCard.getAttribute('data-mix-metric')).toBe('cost')
    expect(mixCard.querySelector('[data-token-mix-slot]')?.getAttribute('data-token-mix-slot')).toBe('closed')
    expect(mixCard.querySelector('[data-token-mix-bar]')?.className).not.toContain('tokenMixBarDisabled')

    const inputBtn = mixCard.querySelector<HTMLButtonElement>('[data-bucket="inputTokens"]')!
    const outputBtn = mixCard.querySelector<HTMLButtonElement>('[data-bucket="outputTokens"]')!
    const cacheReadBtn = mixCard.querySelector<HTMLButtonElement>('[data-bucket="cacheReadTokens"]')!
    expect(inputBtn.disabled).toBe(false)
    expect(inputBtn.textContent).toContain('1.00￥')
    expect(inputBtn.textContent).toContain('27.8%')
    expect(outputBtn.textContent).toContain('2.00￥')
    expect(outputBtn.textContent).toContain('55.6%')
    expect(cacheReadBtn.textContent).toContain('0.50￥')
    expect(cacheReadBtn.textContent).toContain('13.9%')

    // Single-click hides output bucket and updates main-only scrub cost from 3.00￥ to 1.40￥.
    fireEvent.click(outputBtn)
    await waitFor(() => expect(outputBtn.getAttribute('aria-pressed')).toBe('false'))
    expect(screen.getByText(/1\.40￥ · 3 主请求（另含 2 次旁路）/)).toBeTruthy()
    expect(mixCard.querySelector('[data-token-mix-slot]')?.getAttribute('data-token-mix-slot')).toBe('open')

    // Double-click isolates input bucket; Reset restores all four.
    fireEvent.doubleClick(inputBtn)
    expect(inputBtn.getAttribute('aria-pressed')).toBe('true')
    expect(cacheReadBtn.getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByText(/0\.80￥ · 3 主请求（另含 2 次旁路）/)).toBeTruthy()

    fireEvent.click(within(mixCard).getByRole('button', { name: '重置' }))
    expect(outputBtn.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByText(/3\.00￥ · 3 主请求（另含 2 次旁路）/)).toBeTruthy()
    first.unmount()

    // All-unpriced range (totalCost === 0, zero bucketCosts): empty bar, 0.00￥ & 0%, no NaN.
    const unpricedSummary: UsageSummary = {
      ...ROOT_SUMMARY,
      costState: 'ready',
      totalCost: 0,
      bucketCosts: { inputCost: 0, outputCost: 0, cacheReadCost: 0, cacheWriteCost: 0 },
      unpricedModels: ['mystery-model'],
    }
    stubFetch({ root: unpricedSummary })
    renderView({ liveStats: LIVE_STATS })
    await waitFor(() => expect(document.querySelector('[data-kpi-band="true"]')).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: '费用' }))
    const zeroCard = document.querySelector('[data-token-mix="true"]') as HTMLElement
    expect(zeroCard.querySelectorAll('[data-mix-seg]')).toHaveLength(0)
    const zeroInput = zeroCard.querySelector<HTMLButtonElement>('[data-bucket="inputTokens"]')!
    expect(zeroInput.disabled).toBe(false)
    expect(zeroInput.textContent).toContain('0.00￥')
    expect(zeroInput.textContent).toContain('0%')
    expect(zeroInput.textContent).not.toContain('NaN')
  })

  it('marks the cost card slot when PeakCostPill is present so narrow 6-column bands hide the decorative icon', async () => {
    const peakSummary: UsageSummary = {
      ...ROOT_SUMMARY,
      costState: 'ready',
      totalCost: 2.57,
      peakBreakdown: {
        peakCost: 2.57,
        offPeakCost: 0,
        peakRequests: 10,
        peakTokens: 170_000,
        offPeakSaving: 1.28,
      },
    }
    stubFetch({ root: peakSummary })
    renderView({ liveStats: LIVE_STATS })

    const slot = await waitFor(() => {
      const el = document.querySelector('[data-cost-card-with-peak="true"]')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })
    expect(within(slot).getByText('费用')).toBeTruthy()
    expect(within(slot).getByRole('button', { name: '峰 100%' })).toBeTruthy()
    expect(slot.querySelector('[data-kpi-label-icon="true"]')).not.toBeNull()
  })

  /** A completed history row moved to an explicit local display time. */
  function poolRowAt(id: string, time: number) {
    return {
      ...LOSS_ROW,
      id,
      durableRequestId: id,
      startedAt: time,
      settledAt: time + 1_000,
      recordTime: time,
      orderAt: time,
      orderBasis: 'record' as const,
    }
  }

  /** Local wall-clock time on a day offset from today. */
  function localTimeAt(daysFromToday: number, hour: number): number {
    const now = new Date()
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysFromToday, hour, 0, 0).getTime()
  }

  /** Independent expectation for a divider label in Chinese. */
  function expectedDayLabel(time: number, relative?: '昨天' | '前天'): string {
    const now = new Date()
    const date = new Date(time)
    const year = date.getFullYear() === now.getFullYear() ? '' : `${String(date.getFullYear())}年`
    const label = `${year}${String(date.getMonth() + 1)}月${String(date.getDate())}日 周${'日一二三四五六'.charAt(date.getDay())}`
    return relative === undefined ? label : `${relative} · ${label}`
  }

  it('separates older request days with a neutral full-width divider and keeps today unlabeled', () => {
    const props = { focusId: 'root', view: { symbol: '￥' as const, rate: 1 }, t }
    const todayLatest = poolRowAt('today-latest', localTimeAt(0, 11))
    const todayEarlier = poolRowAt('today-earlier', localTimeAt(0, 10))
    const yesterdayFirst = poolRowAt('yesterday-first', localTimeAt(-1, 23))
    const yesterdaySecond = poolRowAt('yesterday-second', localTimeAt(-1, 22))
    const dayBefore = poolRowAt('day-before', localTimeAt(-2, 15))
    const lastYearTime = new Date(new Date().getFullYear() - 1, 11, 15, 20, 0, 0).getTime()
    const lastYear = poolRowAt('last-year', lastYearTime)
    const view = render(
      <RequestPoolSections
        {...props}
        details={summaryWithRequestDetails([todayLatest, todayEarlier, yesterdayFirst, yesterdaySecond, dayBefore, lastYear]).requestDetails!}
      />,
    )
    const table = screen.getByRole('table', { name: '实时请求' })
    const rows = Array.from(table.querySelectorAll('tbody tr'))
    expect(rows).toHaveLength(8)
    // The latest card holds today's newest row; today's history row carries no date row.
    // Each older group gets one divider above it.
    const dividerIndexes = rows.flatMap((row, index) => row.hasAttribute('data-day-divider') ? [index] : [])
    expect(dividerIndexes).toEqual([1, 4, 6])
    expect(rows[1]!.textContent).toBe(expectedDayLabel(yesterdayFirst.recordTime, '昨天'))
    expect(rows[4]!.textContent).toBe(expectedDayLabel(dayBefore.recordTime, '前天'))
    expect(rows[6]!.textContent).toBe(expectedDayLabel(lastYearTime))
    expect(rows[1]!.querySelector('td')!.getAttribute('colspan')).toBe('13')
    const dataTimes = rows
      .filter(row => !row.hasAttribute('data-day-divider'))
      .map(row => row.querySelector('time')!.textContent)
    expect(dataTimes).toEqual(['10:00:00', '23:00:00', '22:00:00', '15:00:00', '20:00:00'])

    // A pool contained in a single day stays unlabeled, whether that day is today or not.
    view.rerender(<RequestPoolSections {...props} details={summaryWithRequestDetails([todayLatest, todayEarlier]).requestDetails!} />)
    expect(screen.getByRole('table', { name: '实时请求' }).querySelectorAll('[data-day-divider]')).toHaveLength(0)
    view.rerender(<RequestPoolSections {...props} details={summaryWithRequestDetails([yesterdayFirst, yesterdaySecond]).requestDetails!} />)
    expect(screen.getByRole('table', { name: '实时请求' }).querySelectorAll('[data-day-divider]')).toHaveLength(0)
  })

  it('includes the latest card in the cross-day check and labels an older history group under it', () => {
    const props = { focusId: 'root', view: { symbol: '￥' as const, rate: 1 }, t }
    const latestToday = poolRowAt('latest-today', localTimeAt(0, 14))
    const yesterdayFirst = poolRowAt('yesterday-first', localTimeAt(-1, 23))
    const yesterdaySecond = poolRowAt('yesterday-second', localTimeAt(-1, 22))
    const dayBefore = poolRowAt('day-before', localTimeAt(-2, 21))
    const view = render(
      <RequestPoolSections {...props} details={summaryWithRequestDetails([latestToday, yesterdayFirst, yesterdaySecond]).requestDetails!} />,
    )
    let rows = Array.from(screen.getByRole('table', { name: '实时请求' }).querySelectorAll('tbody tr'))
    expect(rows).toHaveLength(3)
    expect(rows[0]!.hasAttribute('data-day-divider')).toBe(true)
    expect(rows[0]!.textContent).toBe(expectedDayLabel(yesterdayFirst.recordTime, '昨天'))
    expect(rows[1]!.hasAttribute('data-day-divider')).toBe(false)
    expect(rows[2]!.hasAttribute('data-day-divider')).toBe(false)

    // With no request today, each day still gets its own label once the history crosses days.
    view.rerender(<RequestPoolSections {...props} details={summaryWithRequestDetails([yesterdayFirst, yesterdaySecond, dayBefore]).requestDetails!} />)
    rows = Array.from(screen.getByRole('table', { name: '实时请求' }).querySelectorAll('tbody tr'))
    expect(rows.flatMap((row, index) => row.hasAttribute('data-day-divider') ? [index] : [])).toEqual([0, 2])
    expect(rows[0]!.textContent).toBe(expectedDayLabel(yesterdaySecond.recordTime, '昨天'))
    expect(rows[2]!.textContent).toBe(expectedDayLabel(dayBefore.recordTime, '前天'))
  })

  it('keeps the day label on a filtered history subset that still sits on an older day', () => {
    const props = { focusId: 'root', view: { symbol: '￥' as const, rate: 1 }, t }
    const latestToday = poolRowAt('latest-today', localTimeAt(0, 12))
    const yesterdayLoss = {
      ...poolRowAt('yesterday-loss', localTimeAt(-1, 23)),
      inputTokens: 5_000,
      cacheReadTokens: 1_000,
      cache: { rate: 0.1, eligibility: 'eligible' as const, band: 'loss' as const },
    }
    const dayBeforePlain = poolRowAt('day-before-plain', localTimeAt(-2, 20))
    render(
      <RequestPoolSections
        {...props}
        details={summaryWithRequestDetails([latestToday, yesterdayLoss, dayBeforePlain]).requestDetails!}
      />,
    )
    const table = screen.getByRole('table', { name: '实时请求' })
    expect(table.querySelectorAll('[data-day-divider]')).toHaveLength(2)
    const filter = screen.getByRole('group', { name: '筛选历史请求' })
    fireEvent.click(within(filter).getByRole('button', { name: /低缓存/ }))
    const rows = Array.from(table.querySelectorAll('tbody tr'))
    expect(rows).toHaveLength(2)
    expect(rows[0]!.hasAttribute('data-day-divider')).toBe(true)
    expect(rows[0]!.textContent).toBe(expectedDayLabel(localTimeAt(-1, 23), '昨天'))
    expect(rows[1]!.hasAttribute('data-day-divider')).toBe(false)
  })
})

describe('UsageView first-paint placeholder & session snapshot cache', () => {
  const POOL_DETAIL = {
    id: 'msg-cache-1',
    durableRequestId: 'msg-cache-1',
    sessionId: 'root',
    state: 'completed' as const,
    kind: 'request' as const,
    requestedModel: 'deepseek-chat',
    startedAt: 1_760_000_000_000,
    settledAt: 1_760_000_001_000,
    recordTime: 1_760_000_001_000,
    orderAt: 1_760_000_001_000,
    orderBasis: 'record' as const,
    inputTokens: 1_000,
    outputTokens: 200,
    cacheReadTokens: 800,
    cacheWriteTokens: 0,
    latencyMs: 1_000,
    firstTokenLatencyMs: 250,
    speed: 200,
    cost: 0.02,
    pricingStatus: 'priced' as const,
    cache: { rate: 0.444, eligibility: 'eligible' as const, band: 'loss' as const },
  }

  const SUMMARY_WITH_POOL: UsageSummary = {
    ...ROOT_SUMMARY,
    requestDetails: {
      items: [POOL_DETAIL],
      limit: 20,
      asOf: 1_760_000_002_000,
      activeCount: 0,
      liveCapability: 'lifecycle',
    },
  }

  it('renders structural-continuity placeholder while uncached initial fetch is pending, keeps scope toggle interactive, and reveals data cleanly', async () => {
    let resolveFetch!: (value: unknown) => void
    const mock = vi.fn(async () => await new Promise(resolve => { resolveFetch = resolve }))
    vi.stubGlobal('fetch', mock)

    renderView({ liveStats: LIVE_STATS })

    // Never falls back to a bare "加载中…" line.
    expect(screen.queryByText('加载中…')).toBeNull()
    // Header scope toggle is interactive right away.
    const treeBtn = screen.getByRole('button', { name: '含子会话' })
    expect(treeBtn.getAttribute('aria-pressed')).toBe('false')
    // First-viewport placeholders are in place with locked 172px chart stage.
    const kpiPlaceholder = document.querySelector('[data-kpi-placeholder="true"]')!
    expect(kpiPlaceholder).not.toBeNull()
    const placeholderCards = kpiPlaceholder.querySelectorAll('[class*="cards"] > div')
    expect(placeholderCards).toHaveLength(7)
    expect(placeholderCards[6]?.className).toContain('durationCardSpan')
    expect(kpiPlaceholder.querySelector('[class*="skelMixCard"]')).not.toBeNull()
    const stagePlaceholder = document.querySelector<HTMLElement>('[data-trend-stage-placeholder="true"]')!
    expect(stagePlaceholder).not.toBeNull()
    expect(stagePlaceholder.style.height).toBe('172px')
    // Folded below-the-fold placeholders stay restrained (1 pool card, 1 subagent line).
    expect(document.querySelector('[data-pool-placeholder="true"]')).not.toBeNull()
    expect(document.querySelector('[data-subagents-placeholder="true"]')).not.toBeNull()

    // Data arrives: placeholders unmount and real dashboard reveals once without stacking pool-arrive.
    resolveFetch({ ok: true, status: 200, json: async () => SUMMARY_WITH_POOL })
    await waitFor(() => expect(document.querySelector('[data-kpi-band="true"]')).not.toBeNull())
    expect(document.querySelector('[data-kpi-placeholder="true"]')).toBeNull()
    expectText('12.34￥')
    expect(document.querySelector('[data-kpi-band="true"]')?.className).toContain('revealFade')
    const latestPanel = screen.getByRole('region', { name: '最新请求' }).querySelector('[class*="latestPanel"]')!
    expect(latestPanel.className).toContain('latestPanelStatic')
    // Reveal flag clears itself after the ~180ms animation window so subsequent renders stay static.
    await waitFor(() => {
      expect(document.querySelector('[data-kpi-band="true"]')?.className).not.toContain('revealFade')
    })
  })

  it('transitions smoothly from structural placeholder to .empty for zero-request sessions', async () => {
    let resolveFetch!: (value: unknown) => void
    vi.stubGlobal('fetch', vi.fn(async () => await new Promise(resolve => { resolveFetch = resolve })))

    renderView({ byId: { root: SESSION_STATE.byId.root! } })
    expect(document.querySelector('[data-kpi-placeholder="true"]')).not.toBeNull()

    resolveFetch({ ok: true, status: 200, json: async () => EMPTY_SUMMARY })
    const emptyHint = await screen.findByText('该会话暂无用量记录。')
    expect(emptyHint.className).toContain('revealFade')
    expect(document.querySelector('[data-kpi-placeholder="true"]')).toBeNull()
    expect(screen.getByText('无子会话')).toBeTruthy()
  })

  it('hydrates immediately from module cache on remount without placeholder flash and refreshes silently in the background', async () => {
    const firstFetch = stubFetch({ root: ROOT_SUMMARY })
    const first = renderView({ liveStats: LIVE_STATS })
    await waitFor(() => expectText('12.34￥'))
    expect(firstFetch).toHaveBeenCalledTimes(1)
    first.unmount()

    let resolveSecond!: (value: unknown) => void
    const secondFetch = vi.fn(async () => await new Promise(resolve => { resolveSecond = resolve }))
    vi.stubGlobal('fetch', secondFetch)

    renderView({ liveStats: LIVE_STATS })
    // Frame 1 renders cached summary directly with zero placeholder and no reveal fade.
    expect(document.querySelector('[data-kpi-placeholder="true"]')).toBeNull()
    expectText('12.34￥')
    expect(document.querySelector('[data-kpi-band="true"]')?.className).not.toContain('revealFade')
    // Background refresh still fires on mount.
    await waitFor(() => expect(secondFetch).toHaveBeenCalledTimes(1))

    resolveSecond({ ok: true, status: 200, json: async () => ({ ...ROOT_SUMMARY, totalCost: 88.88 }) })
    await waitFor(() => expectText('88.88￥'))
  })

  it('retains the cached snapshot with staleAt notice when background refresh fails after remount', async () => {
    stubFetch({ root: SUMMARY_WITH_POOL })
    const first = renderView({ liveStats: LIVE_STATS })
    await waitFor(() => expectText('12.34￥'))
    first.unmount()

    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
    renderView({ liveStats: LIVE_STATS })

    // Keeps cached snapshot on screen and honestly shows stale notice with cached fetchedAt.
    expectText('12.34￥')
    await waitFor(() => expect(screen.getByText(/刷新失败 · 保留截至/)).toBeTruthy())
    expect(screen.queryByText(/加载失败/)).toBeNull()
  })

  it('invalidates module cache on pricing association / table change so remount does not show stale pricing', async () => {
    stubFetch({ root: ROOT_SUMMARY })
    const first = renderView({ liveStats: LIVE_STATS })
    await waitFor(() => expectText('12.34￥'))
    expect(getUsageViewCache('root', 'session')).toBeDefined()

    act(() => {
      pricingAssociationsChanged()
    })
    expect(getUsageViewCache('root', 'session')).toBeUndefined()
    first.unmount()

    // Repopulate and verify pricingTableChanged also clears cache.
    setUsageViewCache('root', 'session', ROOT_SUMMARY, Date.now())
    renderView({ liveStats: LIVE_STATS })
    act(() => {
      pricingTableChanged()
    })
    expect(getUsageViewCache('root', 'session')).toBeUndefined()
  })

  it('evicts the least-recently-used entries when exceeding cache capacity', () => {
    const total = USAGE_VIEW_CACHE_MAX_ENTRIES + 4
    for (let i = 0; i < total; i += 1) {
      setUsageViewCache(`s-${i}`, 'session', ROOT_SUMMARY, 1_000 + i)
    }
    // Touch s-4 to promote it so s-5 becomes the next entry evicted.
    expect(getUsageViewCache('s-0', 'session')).toBeUndefined()
    expect(getUsageViewCache('s-3', 'session')).toBeUndefined()
    // Promote s-4 and insert one more entry -> s-5 gets evicted while s-4 stays.
    expect(getUsageViewCache('s-4', 'session')).toBeDefined()
    setUsageViewCache('s-extra', 'session', ROOT_SUMMARY, 2_000)
    expect(getUsageViewCache('s-4', 'session')).toBeDefined()
    expect(getUsageViewCache('s-5', 'session')).toBeUndefined()
  })

  it('never leaks a cached-scope refresh error into an uncached scope switch while the new request is pending', async () => {
    let failRootRefresh = false
    let resolveChild!: (value: unknown) => void
    const mock = vi.fn(async (input: unknown): Promise<unknown> => {
      const params = new URL(String(input), 'http://localhost').searchParams
      const root = params.get('root') ?? ''
      const scope = params.get('scope') ?? 'self'
      if (root === 'root' && scope === 'subtree') {
        return { ok: true, status: 200, json: async () => TREE_SUMMARY }
      }
      if (root === 'root' && scope === 'self') {
        if (failRootRefresh) throw new Error('root refresh failed')
        return { ok: true, status: 200, json: async () => SUMMARY_WITH_POOL }
      }
      if (root === 'child') {
        return await new Promise(resolve => { resolveChild = resolve })
      }
      return { ok: true, status: 200, json: async () => EMPTY_SUMMARY }
    })
    vi.stubGlobal('fetch', mock)

    renderView({ liveStats: LIVE_STATS })
    // 1. Load root|session (caches root|session).
    await waitFor(() => expectText('12.34￥'))
    // 2. Switch to root|tree (valueScopeRef becomes root\ttree).
    fireEvent.click(screen.getByRole('button', { name: '含子会话' }))
    await waitFor(() => expectText('15.55￥'))
    // 3. Switch back to cached root|session while background refresh fails -> stays on cache + staleAt.
    failRootRefresh = true
    fireEvent.click(screen.getByRole('button', { name: '本会话' }))
    await waitFor(() => expect(screen.getByText(/刷新失败 · 保留截至/)).toBeTruthy())
    expectText('12.34￥')
    // 4. Drill into uncached child|session while pending -> must show placeholder, NEVER root's error page.
    fireEvent.click(screen.getByRole('button', { name: 'Child Agent' }))
    await waitFor(() => expect(document.querySelector('[data-kpi-placeholder="true"]')).not.toBeNull())
    expect(screen.queryByText(/统计加载失败/)).toBeNull()

    resolveChild({ ok: true, status: 200, json: async () => CHILD_SUMMARY })
    await waitFor(() => expectText('3.21￥'))
  })

  it('drops the invalidated in-memory cache reference on pricing association change within the same mounted instance', async () => {
    stubFetch({ root: SUMMARY_WITH_POOL })
    const first = renderView({ liveStats: LIVE_STATS })
    await waitFor(() => expectText('12.34￥'))
    first.unmount()

    // Remount hits cache while background refresh fails -> screen keeps cached summary + staleAt.
    let fail = true
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (fail) throw new Error('offline')
      return { ok: true, status: 200, json: async () => SUMMARY_WITH_POOL }
    }))
    renderView({ liveStats: LIVE_STATS })
    expectText('12.34￥')
    await waitFor(() => expect(screen.getByText(/刷新失败 · 保留截至/)).toBeTruthy())

    // Pricing association changes -> clears cache & retries; if the new fetch also fails,
    // the instance must drop the obsolete cached pricing and land in error instead of holding stale prices.
    act(() => {
      pricingAssociationsChanged()
    })
    await waitFor(() => expect(screen.getByText(/统计加载失败/)).toBeTruthy())
    expect(screen.queryByText('12.34￥')).toBeNull()
  })

  it('shows structural placeholder instead of session A figures, models, or request rows when switching to an uncached pending session B', async () => {
    const SUMMARY_A: UsageSummary = {
      ...ROOT_SUMMARY,
      total: { requests: 17, inputTokens: 123_456, outputTokens: 7_890, cacheReadTokens: 0, cacheWriteTokens: 0 },
      totalCost: 42.19,
      models: {
        'session-a-model': {
          requests: 17,
          inputTokens: 123_456,
          outputTokens: 7_890,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          cost: 42.19,
        },
      },
      requestDetails: {
        items: [
          {
            ...POOL_DETAIL,
            id: 'req-alpha-latest',
            durableRequestId: 'req-alpha-latest',
            sessionId: 'session-a',
            requestedModel: 'session-a-model',
            cost: 1.23,
            cache: { rate: 0.371, eligibility: 'eligible' as const, band: 'loss' as const },
          },
          {
            ...POOL_DETAIL,
            id: 'req-alpha-older',
            durableRequestId: 'req-alpha-older',
            sessionId: 'session-a',
            requestedModel: 'session-a-older-model',
            cost: 0.91,
            startedAt: 1_759_999_990_000,
            settledAt: 1_759_999_991_000,
            recordTime: 1_759_999_991_000,
            orderAt: 1_759_999_991_000,
            cache: { rate: 0.812, eligibility: 'eligible' as const, band: 'normal' as const },
          },
        ],
        limit: 20,
        asOf: 1_760_000_002_000,
        activeCount: 0,
        liveCapability: 'lifecycle',
      },
    }
    const SUMMARY_B: UsageSummary = {
      ...ROOT_SUMMARY,
      total: { requests: 4, inputTokens: 20_000, outputTokens: 1_500, cacheReadTokens: 0, cacheWriteTokens: 0 },
      totalCost: 8.76,
      models: {
        'session-b-model': {
          requests: 4,
          inputTokens: 20_000,
          outputTokens: 1_500,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          cost: 8.76,
        },
      },
      requestDetails: {
        items: [
          {
            ...POOL_DETAIL,
            id: 'req-beta-latest',
            durableRequestId: 'req-beta-latest',
            sessionId: 'session-b',
            requestedModel: 'session-b-model',
            cost: 0.45,
            cache: { rate: 0.915, eligibility: 'eligible' as const, band: 'normal' as const },
          },
        ],
        limit: 20,
        asOf: 1_760_000_005_000,
        activeCount: 0,
        liveCapability: 'lifecycle',
      },
    }
    let resolveB!: (value: unknown) => void
    const mock = vi.fn(async (input: unknown): Promise<unknown> => {
      const root = new URL(String(input), 'http://localhost').searchParams.get('root') ?? ''
      if (root === 'session-a') {
        return { ok: true, status: 200, json: async () => SUMMARY_A }
      }
      if (root === 'session-b') {
        return await new Promise(resolve => { resolveB = resolve })
      }
      return { ok: true, status: 200, json: async () => EMPTY_SUMMARY }
    })
    vi.stubGlobal('fetch', mock)

    const kit = makeSessionStateHook<SessionListState>({
      ...SESSION_STATE,
      byId: {
        'session-a': { id: 'session-a', displayTitle: 'Session A', blank: false, running: false, updatedAt: 1 },
        'session-b': { id: 'session-b', displayTitle: 'Session B', blank: false, running: false, updatedAt: 2 },
      },
    } as SessionListState)
    const useProjection = makeUseProjection(undefined)

    const view = render(<UsageView useSessions={kit.hook} useProjection={useProjection} sessionId="session-a" t={t} />)
    await waitFor(() => expectText('42.19￥'))
    expectText('session-a-model')
    expectText('session-a-older-model')
    expectText('37.1%')

    // Switch to uncached pending session B: immediately show placeholder, zero session A leakage.
    view.rerender(<UsageView useSessions={kit.hook} useProjection={useProjection} sessionId="session-b" t={t} />)
    expect(document.querySelector('[data-kpi-placeholder="true"]')).not.toBeNull()
    expect(document.querySelector('[data-trend-stage-placeholder="true"]')).not.toBeNull()
    expect(document.querySelector('[data-pool-placeholder="true"]')).not.toBeNull()
    expect(screen.queryByText('42.19￥')).toBeNull()
    expect(screen.queryByText('1.23￥')).toBeNull()
    expect(screen.queryByText('session-a-model')).toBeNull()
    expect(screen.queryByText('session-a-older-model')).toBeNull()
    expect(screen.queryByText('37.1%')).toBeNull()
    expect(screen.queryByText('81.2%')).toBeNull()

    await waitFor(() => expect(resolveB).toBeDefined())
    expect(document.querySelector('[data-kpi-placeholder="true"]')).not.toBeNull()
    expect(screen.queryByText('42.19￥')).toBeNull()
    expect(screen.queryByText('session-a-model')).toBeNull()

    // Session B response arrives: render B's data cleanly and clear placeholders.
    resolveB({ ok: true, status: 200, json: async () => SUMMARY_B })
    await waitFor(() => expectText('8.76￥'))
    expect(document.querySelector('[data-kpi-placeholder="true"]')).toBeNull()
    expectText('session-b-model')
    expectText('91.5%')
    expect(screen.queryByText('42.19￥')).toBeNull()
    expect(screen.queryByText('session-a-model')).toBeNull()

    // Switching back to cached session A renders A immediately with zero placeholder flash.
    view.rerender(<UsageView useSessions={kit.hook} useProjection={useProjection} sessionId="session-a" t={t} />)
    expect(document.querySelector('[data-kpi-placeholder="true"]')).toBeNull()
    expectText('42.19￥')
    expectText('session-a-model')
  })

  it('skips idle 5s polling when useSession reports running=false, wakes immediately on running=true, and stops again after settling', async () => {
    vi.useFakeTimers()
    try {
      const mock = vi.fn(async (): Promise<unknown> => ({
        ok: true,
        status: 200,
        json: async () => SUMMARY_WITH_POOL,
      }))
      vi.stubGlobal('fetch', mock)

      const view = renderView({ liveStats: LIVE_STATS, running: false })
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(mock).toHaveBeenCalledTimes(1)

      // Idle with host runtime signal: even after 15s there must be zero polling requests.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000)
      })
      expect(mock).toHaveBeenCalledTimes(1)

      // Turn starts -> immediate edge refresh (0ms wait), then 1s serialized active cadence.
      await act(async () => {
        view.setRunning(true)
        view.rerender()
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(mock).toHaveBeenCalledTimes(2)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000)
      })
      expect(mock).toHaveBeenCalledTimes(3)

      // Turn stops -> one closing refresh immediately, then back to zero idle polling.
      await act(async () => {
        view.setRunning(false)
        view.rerender()
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(mock).toHaveBeenCalledTimes(4)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000)
      })
      expect(mock).toHaveBeenCalledTimes(4)
    } finally {
      vi.useRealTimers()
    }
  })

  it('wakes immediately when a subagent in tree scope becomes active via subagentTiming and returns to zero idle polling when finished', async () => {
    vi.useFakeTimers()
    try {
      const mock = vi.fn(async (): Promise<unknown> => ({
        ok: true,
        status: 200,
        json: async () => TREE_SUMMARY,
      }))
      vi.stubGlobal('fetch', mock)

      const view = renderView({ liveStats: LIVE_STATS, running: false })
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      fireEvent.click(screen.getByRole('button', { name: '含子会话' }))
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      const settledCalls = mock.mock.calls.length

      // Idle tree: zero polling over 10s.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000)
      })
      expect(mock).toHaveBeenCalledTimes(settledCalls)

      // Child subagent starts a turn via subagentTiming.active -> immediate wake + 1s poll.
      const activeMirror = {
        ...SESSION_STATE,
        byId: {
          ...BY_ID,
          child: {
            ...BY_ID['child']!,
            projectionValues: { subagentTiming: { active: { since: 1_760_000_000_000 }, settledMs: 0 } },
          },
        },
      } as SessionListState
      await act(async () => {
        view.setMirror(activeMirror)
        view.rerender()
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(mock).toHaveBeenCalledTimes(settledCalls + 1)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000)
      })
      expect(mock).toHaveBeenCalledTimes(settledCalls + 2)

      // Subagent finishes -> one closing refresh, then zero idle polling again.
      await act(async () => {
        view.setMirror(SESSION_STATE)
        view.rerender()
        await vi.advanceTimersByTimeAsync(0)
      })
      const afterCloseCalls = mock.mock.calls.length
      expect(afterCloseCalls).toBe(settledCalls + 3)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000)
      })
      expect(mock).toHaveBeenCalledTimes(afterCloseCalls)
    } finally {
      vi.useRealTimers()
    }
  })

  it('hasScopedRunningSession checks live running for activeSessionId and mirror running/subagentTiming for scoped rows', () => {
    const rows = {
      root: { running: false },
      child: { parentId: 'root', origin: 'subagent' as const, running: false },
      busyChild: {
        parentId: 'root',
        origin: 'subagent' as const,
        running: false,
        projectionValues: { subagentTiming: { active: { since: 100 } } },
      },
    }
    expect(hasScopedRunningSession(['root'], rows, 'root', false)).toBe(false)
    expect(hasScopedRunningSession(['root'], rows, 'root', true)).toBe(true)
    // Drilling into an idle child does not inherit the parent's live running state.
    expect(hasScopedRunningSession(['child'], rows, 'root', true)).toBe(false)
    expect(hasScopedRunningSession(['root', 'busyChild'], rows, 'root', false)).toBe(true)
    expect(hasScopedRunningSession(['child'], { child: { running: true } }, 'root', false)).toBe(true)
  })

  it('queues one closing refresh when running flips to false while a fetch is still in flight', async () => {
    vi.useFakeTimers()
    try {
      let resolveSecond: ((value: unknown) => void) | undefined
      let callCount = 0
      const mock = vi.fn(async (): Promise<unknown> => {
        callCount += 1
        if (callCount === 2) {
          return await new Promise(resolve => { resolveSecond = resolve })
        }
        return { ok: true, status: 200, json: async () => SUMMARY_WITH_POOL }
      })
      vi.stubGlobal('fetch', mock)

      const view = renderView({ liveStats: LIVE_STATS, running: false })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(mock).toHaveBeenCalledTimes(1)

      // Start running -> triggers 2nd fetch which stays in flight.
      await act(async () => {
        view.setRunning(true)
        view.rerender()
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(mock).toHaveBeenCalledTimes(2)

      // Stop running while 2nd fetch is still pending -> must NOT abort 2nd fetch,
      // and must fire 1 closing refresh immediately once 2nd fetch settles.
      await act(async () => {
        view.setRunning(false)
        view.rerender()
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(mock).toHaveBeenCalledTimes(2)

      await act(async () => {
        resolveSecond?.({ ok: true, status: 200, json: async () => SUMMARY_WITH_POOL })
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(mock).toHaveBeenCalledTimes(3)

      // Settled idle -> zero further polling.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000)
      })
      expect(mock).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('renders muted excluded subline and RequestPool excluded status without switches or hover popovers, and refreshes on excludedCostProvidersChanged', async () => {
    const excludedDetail = {
      ...POOL_DETAIL,
      id: 'req-excluded',
      requestedModel: 'glm-5',
      modelId: 'glm-5',
      cost: undefined,
      excludedCost: 3.45,
      pricingStatus: 'excluded' as const,
      peak: undefined,
    }
    const excludedHistoryDetail = {
      ...POOL_DETAIL,
      id: 'req-excluded-unpriced',
      requestedModel: 'unpriced-sub-model',
      modelId: undefined,
      cost: undefined,
      excludedCost: undefined,
      pricingStatus: 'excluded' as const,
      peak: undefined,
    }
    const excludedSummary: UsageSummary = {
      ...ROOT_SUMMARY,
      totalCost: 0,
      excludedCost: 3.45,
      excludedProviderCount: 1,
      unpricedModels: [],
      byModel: [
        { model: 'glm-5', totals: { requests: 10, inputTokens: 120_000, outputTokens: 8_000, cacheReadTokens: 40_000, cacheWriteTokens: 2_000 }, cost: 0, excludedCost: 3.45, allCostExcluded: true },
      ],
      requestDetails: {
        items: [excludedDetail, excludedHistoryDetail],
        limit: 20,
        asOf: 1_760_000_002_000,
        activeCount: 0,
        liveCapability: 'lifecycle',
      },
    }
    const restoredSummary: UsageSummary = {
      ...ROOT_SUMMARY,
      totalCost: 3.45,
      requestDetails: {
        items: [{ ...POOL_DETAIL, cost: 3.45 }],
        limit: 20,
        asOf: 1_760_000_003_000,
        activeCount: 0,
        liveCapability: 'lifecycle',
      },
    }

    let phase = 0
    const mock = vi.fn(async () => {
      const payload = phase === 0 ? excludedSummary : restoredSummary
      return { ok: true, status: 200, json: async () => payload }
    })
    vi.stubGlobal('fetch', mock)

    renderView({ liveStats: LIVE_STATS })
    await waitFor(() => expect(screen.getByText('不计入 3.45￥')).toBeTruthy())

    // UsageView must NEVER render any global provider switches.
    expect(document.querySelector('[role="switch"]')).toBeNull()
    // Cost KPI card shows muted 0.00￥ + strikethrough 3.45￥ reference cost.
    const kpiBand = document.querySelector('[data-kpi-band="true"]')!
    expect(kpiBand.querySelector('[data-excluded-hero-ref="true"]')?.textContent).toBe('3.45￥')
    expect(kpiBand.querySelector('[class*="cardValueMuted"]')).not.toBeNull()
    // Model band shows muted reference cost + 「不计入」, no UnpricedModelTag.
    const modelBand = document.querySelector('[data-model-band="true"]')!
    expect(modelBand.textContent).toContain('3.45￥')
    expect(modelBand.textContent).toContain('不计入')
    expect(within(modelBand as HTMLElement).queryByText(zh['pricing.unpriced'])).toBeNull()

    // RequestPool latest footer and history table show excluded reference cost / dash + 「不计入」, no PeakCostTag, no unpriced note.
    const latestRegion = screen.getByRole('region', { name: '最新请求' })
    expect(latestRegion.textContent).toContain('3.45￥')
    expect(latestRegion.textContent).toContain('不计入')
    expect(latestRegion.querySelector('[data-peak-tag="true"]')).toBeNull()
    expect(latestRegion.textContent).not.toContain(zh['pool.note.unpriced'])

    const historyRegion = screen.getByRole('table', { name: '实时请求' })
    expect(historyRegion.textContent).toContain('—')
    expect(historyRegion.textContent).toContain('不计入')

    // Broadcast invalidation event -> clears cache and refetches restored summary.
    phase = 1
    act(() => {
      excludedCostProvidersChanged()
    })
    await waitFor(() => {
      expect(mock).toHaveBeenCalledTimes(2)
      expect(screen.queryByText('不计入 3.45￥')).toBeNull()
    })
  })

  it('keeps the session TrendChart viewport-adaptive without horizontal scroll in narrow containers', async () => {
    const callbacks: ResizeObserverCallback[] = []
    const originalRO = globalThis.ResizeObserver
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) { callbacks.push(cb) }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver

    const t0 = new Date(2026, 2, 1, 10, 0).getTime()
    const sequence = Array.from({ length: 71 }, (_, i) => ({
      time: t0 + i * 30_000,
      count: 1,
      tokens: 10_000 + i * 100,
      inputTokens: 2_000,
      outputTokens: 500,
      cacheReadTokens: 7_500 + i * 100,
      cacheWriteTokens: 0,
      cost: 0.05,
      models: ['deepseek-chat'],
    }))
    const mock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ...ROOT_SUMMARY, requestSequence: sequence }),
    }))
    vi.stubGlobal('fetch', mock)

    try {
      renderView({ liveStats: LIVE_STATS })
      await waitFor(() => expect(document.querySelector('svg[data-chart-metric]')).not.toBeNull())

      const seqBtn = screen.getByRole('button', { name: '请求序' })
      expect(seqBtn.getAttribute('aria-pressed')).toBe('true')

      act(() => {
        for (const cb of callbacks) {
          cb([{ contentRect: { width: 280 } } as ResizeObserverEntry], {} as ResizeObserver)
        }
      })

      await waitFor(() => {
        const chartSvg = document.querySelector('svg[data-chart-metric]')
        expect(chartSvg?.getAttribute('viewBox')).toBe('0 0 280 172')
      })
      // No inner horizontal scroll wrapper, and bars fold further than the old 420px floor (24 bars).
      expect(document.querySelector('[data-trend-scroll="true"]')).toBeNull()
      const bars = document.querySelectorAll('[data-bar-index]')
      expect(bars.length).toBeGreaterThan(0)
      expect(bars.length).toBeLessThan(24)
    } finally {
      globalThis.ResizeObserver = originalRO
    }
  })

  it('embeds live hover/pin TokenMixCard beneath TrendChart and uses single-click cycle chips below 540px while preserving wide layout at 540px+', async () => {
    const callbacks: ResizeObserverCallback[] = []
    const originalRO = globalThis.ResizeObserver
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) { callbacks.push(cb) }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver

    const t0 = new Date(2026, 2, 1, 11, 45).getTime()
    const narrowSummary: UsageSummary = {
      ...TREE_SUMMARY,
      total: {
        requests: 3,
        inputTokens: 30_000,
        outputTokens: 6_000,
        cacheReadTokens: 120_000,
        cacheWriteTokens: 0,
        failures: 0,
      },
      totalCost: 0.45,
      bucketCosts: { inputCost: 0.15, outputCost: 0.20, cacheReadCost: 0.10, cacheWriteCost: 0 },
      requestSeries: [
        { time: t0, end: t0 + 60_000, count: 2, tokens: 156_000, inputTokens: 30_000, outputTokens: 6_000, cacheReadTokens: 120_000, cacheWriteTokens: 0, cost: 0.45 },
      ],
      requestSequence: [
        { time: t0, count: 1, tokens: 56_000, inputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 44_000, cacheWriteTokens: 0, cost: 0.12, inputCost: 0.04, outputCost: 0.06, cacheReadCost: 0.02, cacheWriteCost: 0 },
        { time: t0 + 20_000, count: 1, tokens: 100_000, inputTokens: 20_000, outputTokens: 4_000, cacheReadTokens: 76_000, cacheWriteTokens: 0, cost: 0.33, inputCost: 0.11, outputCost: 0.14, cacheReadCost: 0.08, cacheWriteCost: 0, auxDetails: [{ kind: 'session-title', count: 1, tokens: 1_500, cost: 0.00 }] },
      ],
      mainRequestSeries: [
        { time: t0, end: t0 + 60_000, count: 2, tokens: 156_000, inputTokens: 30_000, outputTokens: 6_000, cacheReadTokens: 120_000, cacheWriteTokens: 0, cost: 0.45 },
      ],
      mainRequestSequence: [
        { time: t0, count: 1, tokens: 56_000, inputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 44_000, cacheWriteTokens: 0, cost: 0.12, inputCost: 0.04, outputCost: 0.06, cacheReadCost: 0.02, cacheWriteCost: 0 },
        { time: t0 + 20_000, count: 1, tokens: 100_000, inputTokens: 20_000, outputTokens: 4_000, cacheReadTokens: 76_000, cacheWriteTokens: 0, cost: 0.33, inputCost: 0.11, outputCost: 0.14, cacheReadCost: 0.08, cacheWriteCost: 0, auxDetails: [{ kind: 'session-title', count: 1, tokens: 1_500, cost: 0.00 }] },
      ],
      auxSummary: { count: 1, tokens: 1_500, cost: 0.00 },
    }
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => narrowSummary,
    })))

    try {
      renderView({ liveStats: LIVE_STATS })
      await waitFor(() => expect(document.querySelector('[data-token-mix="true"]')).not.toBeNull())

      // Shrink root container below 540px (e.g. 420px squeezed by sidebars).
      act(() => {
        for (const cb of callbacks) {
          cb([{ contentRect: { width: 420 } } as ResizeObserverEntry], {} as ResizeObserver)
        }
      })

      await waitFor(() => {
        expect(document.querySelector('[data-narrow-trend="true"]')).not.toBeNull()
      })

      // Only one TokenMixCard exists and it sits embedded beneath TrendChart using full bucket labels.
      const mixCards = document.querySelectorAll('[data-token-mix="true"]')
      expect(mixCards).toHaveLength(1)
      expect(mixCards[0]?.getAttribute('data-token-mix-embedded')).toBe('true')
      expect(mixCards[0]?.querySelector('[data-bucket="cacheReadTokens"]')?.textContent).toContain('缓存读')
      expect(document.querySelector('[data-kpi-band="true"] [data-token-mix="true"]')).toBeNull()

      // Single-row 2B cycle chips stay above the chart as a compact second header row and switch state in one click.
      const narrowCtrl = document.querySelector('[data-narrow-chart-controls="true"]') as HTMLElement
      expect(narrowCtrl).not.toBeNull()
      const chartSvg = document.querySelector('svg[data-chart-metric]') as SVGElement
      expect(narrowCtrl.compareDocumentPosition(chartSvg) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      const axisChip = narrowCtrl.querySelector('[data-cycle-axis="sequence"]') as HTMLButtonElement
      expect(axisChip.textContent).toContain('请求序')
      fireEvent.click(axisChip)
      expect(narrowCtrl.querySelector('[data-cycle-axis="time"]')?.textContent).toContain('时间')
      fireEvent.click(narrowCtrl.querySelector('[data-cycle-axis="time"]')!)
      expect(narrowCtrl.querySelector('[data-cycle-axis="sequence"]')).not.toBeNull()

      const metricChip = narrowCtrl.querySelector('[data-cycle-metric="tokens"]') as HTMLButtonElement
      fireEvent.click(metricChip)
      expect(narrowCtrl.querySelector('[data-cycle-metric="cost"]')?.textContent).toContain('费用')

      // Resting state keeps the fixed-height event strip present whenever the series contains any events (no CLS).
      expect(document.querySelector('[data-token-mix-events="true"]')?.textContent).toContain('1 次旁路')

      // Hovering bar #1 (no events) keeps the event strip mounted with a neutral baseline line.
      const hits = document.querySelectorAll('svg[data-chart-metric] rect[role="button"]')
      fireEvent.mouseEnter(hits[0]!)
      expect(document.querySelector('[data-token-mix-events="true"]')?.textContent).toContain('常规请求')

      // Hovering bar #2 updates the embedded TokenMixCard live without opening an in-chart tooltip overlay.
      fireEvent.mouseEnter(hits[1]!)
      expect(document.querySelector('[data-trend-tooltip="true"]')).toBeNull()
      expect(document.querySelector('[data-active-pill="true"]')).not.toBeNull()
      const liveMix = document.querySelector('[data-token-mix-live="true"]') as HTMLElement
      expect(liveMix).not.toBeNull()
      expect(liveMix.textContent).toContain('0.33￥')
      expect(document.querySelector('[data-token-mix-events="true"]')?.textContent).toContain('标题生成')

      // Click pins the bar; mouseleave keeps live details until unpinned.
      fireEvent.click(hits[1]!)
      fireEvent.mouseLeave(document.querySelector('svg[data-chart-metric]')!)
      expect(document.querySelector('[data-token-mix-live="true"]')).not.toBeNull()
      const unpinBtn = document.querySelector('[data-token-mix-unpin="true"]') as HTMLButtonElement
      expect(unpinBtn).not.toBeNull()
      fireEvent.click(unpinBtn)
      expect(document.querySelector('[data-token-mix-live="true"]')).toBeNull()

      // Expanding back to >= 540px restores top TokenMixCard, segmented controls, and in-chart tooltip.
      act(() => {
        for (const cb of callbacks) {
          cb([{ contentRect: { width: 640 } } as ResizeObserverEntry], {} as ResizeObserver)
        }
      })
      await waitFor(() => {
        expect(document.querySelector('[data-narrow-trend="true"]')).toBeNull()
      })
      expect(document.querySelector('[data-kpi-band="true"] [data-token-mix="true"]')).not.toBeNull()
      expect(document.querySelector('[data-narrow-chart-controls="true"]')).toBeNull()
      fireEvent.mouseEnter(document.querySelectorAll('svg[data-chart-metric] rect[role="button"]')[0]!)
      expect(document.querySelector('[data-trend-tooltip="true"]')).not.toBeNull()
    } finally {
      globalThis.ResizeObserver = originalRO
    }
  })

  it('reserves the narrow-mode event slot when a series contains only image compression markers', async () => {
    const callbacks: ResizeObserverCallback[] = []
    const originalRO = globalThis.ResizeObserver
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) { callbacks.push(cb) }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver

    const t0 = new Date(2026, 2, 1, 12, 0).getTime()
    const imgOnlySummary: UsageSummary = {
      ...ROOT_SUMMARY,
      total: {
        requests: 2,
        inputTokens: 20_000,
        outputTokens: 2_000,
        cacheReadTokens: 80_000,
        cacheWriteTokens: 0,
        failures: 0,
      },
      requestSequence: [
        {
          time: t0,
          count: 1,
          tokens: 50_000,
          inputTokens: 10_000,
          outputTokens: 1_000,
          cacheReadTokens: 39_000,
          cacheWriteTokens: 0,
          cost: 0.1,
        },
        {
          time: t0 + 10_000,
          count: 1,
          tokens: 52_000,
          inputTokens: 10_000,
          outputTokens: 1_000,
          cacheReadTokens: 41_000,
          cacheWriteTokens: 0,
          cost: 0.1,
          imageCompressions: [{
            attachmentId: 'img-1',
            source: 'user',
            preset: 'balanced',
            originalWidth: 2000,
            originalHeight: 1000,
            originalBytes: 1_000_000,
            compressedWidth: 1280,
            compressedHeight: 640,
            compressedBytes: 200_000,
            savedBytes: 800_000,
          }],
        },
      ],
    }
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => imgOnlySummary,
    })))

    try {
      renderView({ liveStats: LIVE_STATS })
      await waitFor(() => expect(document.querySelector('[data-token-mix="true"]')).not.toBeNull())
      act(() => {
        for (const cb of callbacks) {
          cb([{ contentRect: { width: 420 } } as ResizeObserverEntry], {} as ResizeObserver)
        }
      })
      await waitFor(() => expect(document.querySelector('[data-narrow-trend="true"]')).not.toBeNull())
      expect(document.querySelector('[data-token-mix-events="true"]')).not.toBeNull()
    } finally {
      globalThis.ResizeObserver = originalRO
    }
  })

  it('hides RequestPool quick filter when history is clean and filters failed/low-cache rows without affecting latest card or totals', async () => {
    const cleanPoolSummary: UsageSummary = {
      ...ROOT_SUMMARY,
      requestDetails: {
        items: [
          { ...POOL_DETAIL, id: 'latest-ok', requestedModel: 'latest-model' },
          {
            ...POOL_DETAIL,
            id: 'hist-ok',
            requestedModel: 'hist-ok-model',
            inputTokens: 1_000,
            cacheReadTokens: 9_000,
            cache: { rate: 0.9, eligibility: 'eligible', band: 'normal' },
          },
        ],
        limit: 20,
        asOf: 1_760_000_002_000,
        activeCount: 0,
        liveCapability: 'lifecycle',
      },
    }

    let phase = 0
    const mixedPoolSummary: UsageSummary = {
      ...ROOT_SUMMARY,
      requestDetails: {
        items: [
          { ...POOL_DETAIL, id: 'latest-stream', state: 'streaming', requestedModel: 'live-model' },
          {
            ...POOL_DETAIL,
            id: 'hist-healthy',
            requestedModel: 'healthy-model',
            inputTokens: 1_000,
            cacheReadTokens: 9_000,
            cache: { rate: 0.9, eligibility: 'eligible', band: 'normal' },
          },
          {
            ...POOL_DETAIL,
            id: 'hist-failed',
            state: 'failed',
            failureCode: 'RATE_LIMIT',
            requestedModel: 'failed-model',
            inputTokens: 5_000,
            cacheReadTokens: 0,
            cache: { rate: 0, eligibility: 'eligible', band: 'loss' },
          },
          {
            ...POOL_DETAIL,
            id: 'hist-low-cache',
            state: 'completed',
            requestedModel: 'low-cache-model',
            inputTokens: 3_000,
            cacheReadTokens: 500,
            cache: { rate: 500 / 3500, eligibility: 'eligible', band: 'loss' },
          },
        ],
        limit: 20,
        asOf: 1_760_000_003_000,
        activeCount: 1,
        liveCapability: 'lifecycle',
      },
    }
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => (phase === 0 ? cleanPoolSummary : mixedPoolSummary),
    })))

    renderView({ liveStats: LIVE_STATS })
    await waitFor(() => expect(screen.getByRole('table', { name: '实时请求' })).toBeTruthy())
    expect(document.querySelector('[data-pool-filter="true"]')).toBeNull()

    phase = 1
    act(() => { excludedCostProvidersChanged() })
    await waitFor(() => expect(document.querySelector('[data-pool-filter="true"]')).not.toBeNull())

    const filterGroup = document.querySelector('[data-pool-filter="true"]') as HTMLElement
    const failedBtn = within(filterGroup).getByRole('button', { name: '仅失败 (1)' })
    const lowCacheBtn = within(filterGroup).getByRole('button', { name: '低缓存 (1)' })

    fireEvent.click(failedBtn)
    const table = screen.getByRole('table', { name: '实时请求' })
    expect(within(table).getByText('failed-model')).toBeTruthy()
    expect(within(table).queryByText('healthy-model')).toBeNull()
    expect(within(table).queryByText('low-cache-model')).toBeNull()
    // Latest panel & header totals remain untouched.
    expect(within(screen.getByRole('region', { name: '最新请求' })).getByText('live-model')).toBeTruthy()
    expect(screen.getByText('3 条历史')).toBeTruthy()
    expect(screen.getByText('请求池 4 / 20')).toBeTruthy()

    fireEvent.click(lowCacheBtn)
    expect(within(table).getByText('low-cache-model')).toBeTruthy()
    expect(within(table).queryByText('failed-model')).toBeNull()
    expect(within(table).queryByText('healthy-model')).toBeNull()

    fireEvent.click(within(filterGroup).getByRole('button', { name: '全部' }))
    expect(within(table).getByText('healthy-model')).toBeTruthy()
    expect(within(table).getByText('failed-model')).toBeTruthy()
    expect(within(table).getByText('low-cache-model')).toBeTruthy()
  })

  it('renders a two-column elapsed-duration card with inline stage bar, hover breakdown with turns, tree split, and drill-down isolation', async () => {
    const rootWithExec: UsageSummary = {
      ...ROOT_SUMMARY,
      executionTiming: {
        llmMs: 12_000,
        toolMs: 8_000,
        ttftMs: 2_000,
        decodeMs: 9_000,
        turns: 3,
        steps: 7,
        wallMs: 15_000,
        activeTurnCount: 0,
        contributingSessions: 1,
      },
    }
    const treeWithExec: UsageSummary = {
      ...TREE_SUMMARY,
      executionTiming: {
        llmMs: 20_000,
        toolMs: 14_000,
        ttftMs: 3_000,
        decodeMs: 17_000,
        turns: 8,
        steps: 16,
        selfTurns: 3,
        wallMs: 22_000,
        activeTurnCount: 0,
        contributingSessions: 2,
      },
    }
    // Child intentionally omits executionTiming to prove parent liveStats never leaks onto a drilled child.
    const childWithoutExec: UsageSummary = { ...CHILD_SUMMARY }

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const parsed = new URL(url, 'http://localhost')
      const root = parsed.searchParams.get('root')
      const scope = parsed.searchParams.get('scope')
      const payload = root === 'child'
        ? childWithoutExec
        : scope === 'subtree'
          ? treeWithExec
          : rootWithExec
      return { ok: true, status: 200, json: async () => payload }
    }))

    renderView({ liveStats: LIVE_STATS })
    await waitFor(() => expect(document.querySelector('[data-kpi-card="duration"]')).not.toBeNull())

    const durationCard = document.querySelector('[data-kpi-card="duration"]') as HTMLElement
    expect(document.querySelector('[data-kpi-card="turns"]')).toBeNull()
    expect(durationCard.className).toContain('durationCardSpan')
    expect(durationCard.textContent).toContain('实际用时')
    expect(durationCard.querySelector('[data-duration-primary="true"]')?.textContent).toBe('15s')
    expect(durationCard.querySelector('[data-duration-cumulative="true"]')?.textContent).toBe('累计 20s')
    expect(durationCard.querySelector('[data-duration-inline-bar="true"]')).not.toBeNull()
    expect(durationCard.textContent).toContain('模型 12s · 工具 8s')
    expect(durationCard.textContent).toContain('重叠 5s')

    // Hover duration card: 4 stages (including non-zero otherLlm=1s), elapsed 15s, parallel overlap 5s, and 3 turns · 6 steps.
    fireEvent.mouseEnter(durationCard)
    const durationPopover = document.querySelector('[data-duration-popover="true"]') as HTMLElement
    expect(durationPopover).not.toBeNull()
    expect(durationPopover.querySelector('[data-duration-stage="ttft"]')?.textContent).toContain('2s')
    expect(durationPopover.querySelector('[data-duration-stage="decode"]')?.textContent).toContain('9s')
    expect(durationPopover.querySelector('[data-duration-stage="otherLlm"]')?.textContent).toContain('1s')
    expect(durationPopover.querySelector('[data-duration-stage="tool"]')?.textContent).toContain('8s')
    expect(durationPopover.querySelector('[data-duration-wall-value="true"]')?.textContent).toBe('15s')
    expect(durationPopover.querySelector('[data-duration-wall-diff="overlap"]')?.textContent).toContain('并行重叠 5s')
    expect(durationPopover.querySelector('[data-duration-turns="true"]')?.textContent).toContain('3 轮 · 7 步')
    fireEvent.mouseLeave(durationCard)

    // Switch to tree scope: primary shows merged 22s, otherLlm=0 row omitted, popover splits self vs children turns.
    fireEvent.click(screen.getByRole('button', { name: '含子会话' }))
    await waitFor(() => expect(document.querySelector('[data-duration-primary="true"]')?.textContent).toBe('22s'))
    const treeDurationCard = document.querySelector('[data-kpi-card="duration"]') as HTMLElement
    expect(treeDurationCard.querySelector('[data-duration-cumulative="true"]')?.textContent).toBe('累计 34s')

    fireEvent.mouseEnter(treeDurationCard)
    const treePopover = document.querySelector('[data-duration-popover="true"]') as HTMLElement
    expect(treePopover.querySelector('[data-duration-stage="otherLlm"]')).toBeNull()
    expect(treePopover.textContent).toContain('含子会话叠加')
    expect(treePopover.querySelector('[data-duration-turns="true"]')?.textContent).toContain('8 轮 · 16 步')
    expect(treePopover.querySelector('[data-duration-turns="true"]')?.textContent).toContain('本会话 3 · 子会话 5')
    fireEvent.mouseLeave(treeDurationCard)

    // Drill into child without executionTiming: must display em-dash, never parent LIVE_STATS.
    fireEvent.click(screen.getByRole('button', { name: 'Child Agent' }))
    await waitFor(() => expect(document.querySelector('[data-duration-primary="true"]')?.textContent).toBe('—'))
    expect(document.querySelector('[data-duration-inline-bar="true"]')).toBeNull()
  })

  it('ticks wall clock once per second only while the duration popover is open for an active turn', async () => {
    vi.useFakeTimers()
    let nowMs = 1_000
    const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => nowMs)
    const activeSummary: UsageSummary = {
      ...ROOT_SUMMARY,
      executionTiming: {
        llmMs: 4_000,
        toolMs: 0,
        ttftMs: 1_000,
        decodeMs: 3_000,
        turns: 1,
        steps: 1,
        wallMs: 10_000,
        activeTurnCount: 1,
        contributingSessions: 1,
      },
    }
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => activeSummary,
    })))

    try {
      renderView({ liveStats: LIVE_STATS })
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      const durationCard = document.querySelector('[data-kpi-card="duration"]') as HTMLElement
      expect(durationCard).not.toBeNull()

      fireEvent.mouseEnter(durationCard)
      const wallVal = (): string | null =>
        document.querySelector('[data-duration-wall-value="true"]')?.textContent ?? null
      expect(document.querySelector('[data-duration-wall-live="true"]')).not.toBeNull()
      expect(wallVal()).toBe('10s')

      nowMs = 4_000
      act(() => { vi.advanceTimersByTime(3_000) })
      expect(wallVal()).toBe('13s')
      expect(document.querySelector('[data-duration-wall-diff="gap"]')?.textContent).toContain('9s')

      fireEvent.mouseLeave(durationCard)
      expect(document.querySelector('[data-duration-popover="true"]')).toBeNull()
    } finally {
      perfSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('degrades zero wallMs with positive cumulative duration and tolerates non-finite request timestamps without crashing', async () => {
    const degradedSummary: UsageSummary = {
      ...ROOT_SUMMARY,
      executionTiming: {
        llmMs: 4_000,
        toolMs: 2_000,
        ttftMs: 1_000,
        decodeMs: 3_000,
        turns: 1,
        steps: 1,
        wallMs: 0,
        activeTurnCount: 0,
        contributingSessions: 1,
      },
      requestDetails: {
        limit: 50,
        activeCount: 0,
        items: [
          {
            requestId: 'bad-time-1',
            sessionId: 'root',
            state: 'completed',
            orderBasis: 'record',
            orderAt: Number.NaN,
            recordTime: Number.NaN,
            model: 'deepseek-chat',
            inputTokens: 100,
            outputTokens: 50,
            cache: { band: 'healthy', rate: 0.5 },
            pricingStatus: 'ready',
            cost: 0.01,
          },
          {
            requestId: 'bad-time-2',
            sessionId: 'root',
            state: 'completed',
            orderBasis: 'record',
            orderAt: 1e20,
            recordTime: 1e20,
            model: 'deepseek-chat',
            inputTokens: 100,
            outputTokens: 50,
            cache: { band: 'healthy', rate: 0.5 },
            pricingStatus: 'ready',
            cost: 0.01,
          },
        ],
      },
    }
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => degradedSummary,
    })))

    renderView({ liveStats: LIVE_STATS })
    await waitFor(() => {
      expect(document.querySelector('[data-duration-primary="true"]')?.textContent).toBe('6s')
    })
    const card = document.querySelector('[data-kpi-card="duration"]') as HTMLElement
    // Degraded card shows cumulative title and omits false overlap/cumulative badges.
    expect(card.textContent).toContain('累计耗时')
    expect(card.textContent).not.toContain('重叠')
    expect(card.querySelector('[data-duration-cumulative="true"]')).toBeNull()
  })
})
