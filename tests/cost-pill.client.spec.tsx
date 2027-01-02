// @vitest-environment jsdom
/**
 * Composer-dock usage pill rendering tests: the visibility rules (data
 * present → cost pill, with-subagents badge only for a subtree scope; data
 * absent → nothing renders), the LAZY panel reads (nothing beyond the
 * trigger's totals fetch while closed; opening fires the byModel detail
 * read and the solo-session split read), the panel's explanation of the
 * total (tokens, hit rate, session/subagents split, per-model rows,
 * unpriced footnote), and the figure's pop on cost churn.
 *
 * A fake `fetch` routes on the query shape the host's `/token-usage/stats`
 * route serves: `fields=session` → the byModel detail payload, a multi-id
 * `fields=chip` → the subtree totals, a single-id `fields=chip` → the solo
 * totals.
 *
 * Real timers only — fake timers break jsdom's Response body parsing.
 * Debounce waits use `waitFor` with a timeout past the 250 ms window.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatsProjection } from '@deepseek-ai/dsh-session-stats/client'
import { CostPill, FETCH_FAILURE_RETRY_MS, type CostPillProps } from '../src/client/CostPill.tsx'
import { excludedCostProvidersChanged, pricingAssociationsChanged, pricingTableChanged } from '../src/client/pricing-associations.ts'
import { clearUsageViewCache, getCostPillSelfCache, getUsageViewCache, setCostPillSelfCache, setUsageViewCache } from '../src/client/usage-view-cache.ts'
import { zh } from '../src/client/locales.ts'
import { ASSOCIATIONS_PATH, PRICING_PATH } from '../src/wire.ts'
import type { ModelResolution, UsageSummary } from '../src/wire.ts'
import { makeSessionStateHook, makeUseProjection, useSessionsFromState } from './test-kit.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => {
  const { cloneElement } = await import('react')
  return { Tooltip: (props: { children: React.ReactElement }) => cloneElement(props.children) }
})

/** zh-bound translate stub, template-replace semantics to match the real chain. */
const t = ((key: string, params?: Record<string, unknown>): string => {
  const text = (zh as Record<string, string>)[key] ?? key
  return text.replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
}) as TranslateNS<'token-usage'>

/** The subtree-scoped totals: cost ¥12.34, 1.5M tokens, 80% hit rate. */
const TREE_SUMMARY: UsageSummary = {
  costState: 'ready',
  modelResolutions: [],
  dataDir: 'C:/data/token-usage',
  currency: 'CNY',
  usdExchangeRate: 7,
  total: {
    requests: 10, inputTokens: 100_000, outputTokens: 50_000, cacheReadTokens: 400_000, cacheWriteTokens: 950_000,
  },
  totalCost: 12.34,
  unpricedModels: [],
  pricing: {},
  byDay: [],
  byHour: [],
  byModel: [],
  rateRows: [],
  recent: [],
}

/** The solo-session totals: cost ¥7.00, 830K tokens (the split's "self" share). */
const SELF_SUMMARY: UsageSummary = {
  ...TREE_SUMMARY,
  total: {
    requests: 6, inputTokens: 60_000, outputTokens: 30_000, cacheReadTokens: 240_000, cacheWriteTokens: 500_000,
  },
  totalCost: 7,
}

/** The panel's detail payload: the subtree totals plus the per-model rows. */
const TREE_DETAIL: UsageSummary = {
  ...TREE_SUMMARY,
  byModel: [
    { model: 'glm-5.3-flash', totals: { requests: 8, inputTokens: 90_000, outputTokens: 40_000, cacheReadTokens: 300_000, cacheWriteTokens: 700_000 }, cost: 9.8 },
    { model: 'deepseek-v4-pro', totals: { requests: 2, inputTokens: 10_000, outputTokens: 10_000, cacheReadTokens: 100_000, cacheWriteTokens: 250_000 }, cost: 2.54 },
  ],
  unpricedModels: ['mini-x'],
}

/** A later subtree summary: cost ¥20 (¥7.66 above the first), more tokens. */
const UPDATED_SUMMARY: UsageSummary = {
  ...TREE_SUMMARY,
  total: {
    requests: 11, inputTokens: 200_000, outputTokens: 100_000, cacheReadTokens: 400_000, cacheWriteTokens: 950_000,
  },
  totalCost: 20,
}

/** An empty summary: a session with no recorded requests. */
const EMPTY_SUMMARY: UsageSummary = {
  ...TREE_SUMMARY,
  total: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  totalCost: 0,
}

/** Live sessionStats for the active session (bumps each request step). */
const LIVE_STATS: SessionStatsProjection = {
  turns: 1, steps: 5, llmMs: 1_000, toolMs: 0, ttftMs: 100, ttftSteps: 2, decodeMs: 500, decodeTokens: 200,
}

/** Build the props the slot renderer binds for the pill. */
function propsOf(
  sessionId: string,
  byId: SessionListState['byId'] = {},
  liveStats: SessionStatsProjection | undefined = LIVE_STATS,
): CostPillProps {
  return {
    sessionId,
    t,
    useProjection: makeUseProjection(liveStats),
    useSessions: useSessionsFromState({
      ids: Object.keys(byId),
      byId,
      current: sessionId,
      phase: 'ready',
      subagentsByParent: {},
      jobsBySession: {},
      currentAddress: undefined,
    } as SessionListState),
  } as CostPillProps
}

/** Solo session row used when the scope holds no subagents. */
const SOLO_BY_ID: SessionListState['byId'] = {
  'session-a': { id: 'session-a', displayTitle: 'Solo', parentId: undefined, blank: false, running: false, updatedAt: 1 },
}

/** A root with one direct subagent. */
const TREE_BY_ID: SessionListState['byId'] = {
  'session-a': { id: 'session-a', displayTitle: 'Parent', parentId: undefined, blank: false, running: false, updatedAt: 1 },
  child: { id: 'child', displayTitle: 'Child', parentId: 'session-a', origin: 'subagent', blank: false, running: false, updatedAt: 2 },
}

/** Stub global fetch with a static payload (or an Error for a failed first load). */
function stubFetch(payload: UsageSummary | Error): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => {
    if (payload instanceof Error) throw payload
    return new Response(JSON.stringify(payload), { status: 200 })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

/** Stub fetch with a queue of payloads (or Errors) consumed in order. */
function stubFetchSequence(payloads: ReadonlyArray<UsageSummary | Error>): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => {
    const next = payloads.shift()
    if (next === undefined) throw new Error('no more payloads')
    if (next instanceof Error) throw next
    return new Response(JSON.stringify(next), { status: 200 })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

/** Stub fetch routed the way the host route serves the pill's three reads:
 * `fields=session` → the byModel detail; a `subtree` chip → folded totals;
 * a `self` chip → the solo totals. */
function stubFetchRouted(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    const fields = url.searchParams.get('fields') ?? 'full'
    const tree = url.searchParams.get('scope') === 'subtree'
    const body = fields === 'session'
      ? TREE_DETAIL
      : tree
        ? TREE_SUMMARY
        : SELF_SUMMARY
    return new Response(JSON.stringify(body), { status: 200 })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

/** Stub fetch with a routed queue for the SUBTREE read only (solo/detail
 * reads keep answering from the last payload); consumed in order. */
function stubTreeSequence(payloads: ReadonlyArray<UsageSummary | Error>): ReturnType<typeof vi.fn> {
  const queue = [...payloads]
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    const fields = url.searchParams.get('fields') ?? 'full'
    const tree = url.searchParams.get('scope') === 'subtree'
    if (fields === 'session') return new Response(JSON.stringify(TREE_DETAIL), { status: 200 })
    if (!tree) return new Response(JSON.stringify(SELF_SUMMARY), { status: 200 })
    const next = queue.shift() ?? TREE_SUMMARY
    if (next instanceof Error) throw next
    return new Response(JSON.stringify(next), { status: 200 })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

async function openPanel(): Promise<void> {
  // The pill renders only after the first fetch settles, so wait for the
  // trigger before clicking it.
  fireEvent.click(await screen.findByRole('button'))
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

describe('CostPill', () => {
  it('refreshes chip and details after association without closing the parent cost popup', async () => {
    const sourceModel = 'p/internal', targetModelId = 'm'
    let saved = false
    const automatic: ModelResolution = { rawName: sourceModel, status: 'unmatched', candidates: [], strippedPrefix: false }
    const association = { sourceModel, targetModelId, resolvedTargetModelId: targetModelId, state: 'active' as const }
    const fetch = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === ASSOCIATIONS_PATH) {
        if (options?.method === 'POST') saved = true
        return Response.json({ directoryToken: 'directory', revision: saved ? 1 : 0, storageState: 'ready', pricingAvailable: true,
          writesPaused: false, associations: saved ? [association] : [], resolution: saved ? { ...automatic, status: 'matched', method: 'manual', modelId: targetModelId, association, automatic } : automatic })
      }
      if (url.pathname === PRICING_PATH) return Response.json({ currency: 'CNY', usdExchangeRate: 7, models: [{ modelId: targetModelId, aliasPatterns: [], rules: {
        base: { inputPerMillion: 1, outputPerMillion: 2 }, contextTiers: [], dailySlots: [], timeRules: [],
      } }] })
      return Response.json({ ...TREE_SUMMARY, totalCost: saved ? 8 : 0, costState: 'ready', unpricedModels: saved ? [] : [sourceModel],
        modelResolutions: saved ? [{ ...automatic, status: 'matched', modelId: targetModelId, method: 'manual', association, automatic }] : [automatic],
        byModel: url.searchParams.get('fields') === 'session' ? [{ model: saved ? targetModelId : sourceModel, totals: TREE_SUMMARY.total, cost: saved ? 8 : 0 }] : [] })
    })
    vi.stubGlobal('fetch', fetch)
    render(<CostPill {...propsOf('session-a', SOLO_BY_ID)} />)
    await openPanel()
    await screen.findByText(sourceModel)
    fireEvent.click(screen.getByRole('button', { name: t('pricing.unpriced') }))
    fireEvent.click(screen.getByRole('button', { name: t('association.choose') }))
    const dialog = await screen.findByRole('dialog', { name: t('association.title') })
    const search = await screen.findByRole('searchbox')
    fireEvent.change(search, { target: { value: targetModelId } })
    fireEvent.pointerDown(search)
    fireEvent.click(screen.getByRole('radio'))
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(screen.getByRole('dialog', { name: t('panel.title') })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: t('association.save') }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: t('association.title') })).toBeNull())
    const associationTip = t('association.tooltip', { models: sourceModel })
    const associationIcon = await screen.findByRole('img', { name: associationTip })
    expect(associationIcon.hasAttribute('title')).toBe(false)
    fireEvent.mouseEnter(associationIcon)
    expect(screen.getByRole('tooltip').textContent).toBe(associationTip)
    fireEvent.mouseLeave(associationIcon)
    expect(screen.getByRole('dialog', { name: t('panel.title') }).textContent).toContain('8.00￥')
    expect(screen.getByRole('dialog', { name: t('panel.title') })).toBeTruthy()
    const statsCalls = fetch.mock.calls.filter(call => String(call[0]).startsWith('/token-usage/stats'))
    // Solo session skips the `scope=self` split read entirely.
    expect(statsCalls.filter(call => String(call[0]).includes('scope=self'))).toHaveLength(0)
    expect(statsCalls.filter(call => String(call[0]).includes('fields=chip'))).toHaveLength(2)
    expect(statsCalls.filter(call => String(call[0]).includes('fields=session'))).toHaveLength(2)
  })
  it('shows association storage failure in the cost detail panel', async () => {
    stubFetch({ ...TREE_DETAIL, associationStorageError: 'invalid-file' })
    render(<CostPill {...propsOf('session-a', SOLO_BY_ID)} />)
    await openPanel()
    await screen.findByRole('status')
    expect(screen.getByRole('status').textContent).toBe(t('pricing.associationStorageUnavailable'))
  })
  it.each(['pricing-unavailable', 'history-incomplete'] as const)('hides chip and panel costs for %s', async costState => {
    stubFetch({ ...TREE_DETAIL, costState, totalCost: 9876.54 })
    render(<CostPill {...propsOf('session-a', SOLO_BY_ID)} />)
    const button = await screen.findByRole('button')
    expect(button.textContent).toContain('—')
    fireEvent.click(button)
    await screen.findByRole('status')
    expect(document.body.textContent).not.toContain('9876.54')
    expect(screen.getByRole('status').textContent).toBe(t(costState === 'history-incomplete' ? 'pricing.historyIncomplete' : 'pricing.unavailable'))
  })
  it('renders nothing before the first fetch lands (empty rule)', () => {
    stubFetch(TREE_SUMMARY)
    const { container } = render(<CostPill {...propsOf('s1')} />)
    expect(container.firstChild).toBeNull()
  })

  it('renders nothing when the session has zero recorded requests', async () => {
    stubFetch(EMPTY_SUMMARY)
    const { container } = render(<CostPill {...propsOf('s1')} />)
    await waitFor(() => {
      expect(container.firstChild).toBeNull()
    })
  })

  it('renders the folded cost for a subtree scope (scope naming stays in the aria label)', async () => {
    const fetchMock = stubFetch(TREE_SUMMARY)
    render(<CostPill {...propsOf('session-a', TREE_BY_ID)} />)
    const pill = await screen.findByRole('button')
    expect(pill.textContent).toContain('12.34￥')
    // The visible figure is the amount alone — the scope suffix lives in
    // the accessible name and the open panel, not in the dock row.
    expect(pill.textContent).not.toContain('含子会话')
    expect(pill.getAttribute('aria-label')).toBe('费用（含子会话）12.34￥，点击展开用量明细')
    // The trigger polls the subtree totals read: a constant-size range
    // rule, never an enumerated id list.
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      '/token-usage/stats?root=session-a&scope=subtree&fields=chip',
    )
  })

  it('does not refetch the chip when the session mirror is delivered after mount', async () => {
    const fetchMock = stubFetch(TREE_SUMMARY)
    const rootOnly = {
      ids: ['session-a'],
      byId: { 'session-a': TREE_BY_ID['session-a']! },
      current: 'session-a',
      phase: 'ready',
      subagentsByParent: {},
      jobsBySession: {},
      currentAddress: undefined,
    } as SessionListState
    const kit = makeSessionStateHook<SessionListState>(rootOnly)
    const props = {
      sessionId: 'session-a',
      t,
      useProjection: makeUseProjection(LIVE_STATS),
      useSessions: kit.hook,
    } as CostPillProps
    const view = render(<CostPill {...props} />)
    await screen.findByRole('button')
    const calls = fetchMock.mock.calls.length
    // Late mirror delivery bumps the freshness key; the second effect run
    // must reuse the mount result instead of a duplicate chip GET.
    kit.setState({ ...rootOnly, ids: ['session-a', 'child'], byId: TREE_BY_ID } as SessionListState)
    view.rerender(<CostPill {...props} />)
    await new Promise(resolve => setTimeout(resolve, 700))
    expect(fetchMock.mock.calls.length).toBe(calls)
  })

  it('renders a bare cost for a solo session (official pills share the scope)', async () => {
    stubFetch(TREE_SUMMARY)
    render(<CostPill {...propsOf('session-a', SOLO_BY_ID)} />)
    const pill = await screen.findByRole('button')
    expect(pill.textContent).toContain('12.34￥')
    expect(pill.textContent).not.toContain('含子会话')
    expect(pill.getAttribute('aria-label')).toBe('费用 12.34￥，点击展开用量明细')
  })

  it('fetches nothing beyond the totals read while the panel stays closed', async () => {
    const fetchMock = stubFetchRouted()
    render(<CostPill {...propsOf('session-a', TREE_BY_ID)} />)
    await screen.findByRole('button')
    await new Promise(resolve => setTimeout(resolve, 400))
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('opens a panel that explains the total: tokens, hit rate, split, per-model, unpriced', async () => {
    stubFetchRouted()
    render(<CostPill {...propsOf('session-a', TREE_BY_ID)} />)
    openPanel()
    const dialog = await screen.findByRole('dialog')
    // Headline total + folded usage (the official pills cannot show these).
    expect(dialog.textContent).toContain('本会话')
    expect(dialog.textContent).toContain('含子会话')
    expect(dialog.textContent).toContain('12.34￥')
    expect(dialog.textContent).toContain('1.5M tok')
    expect(dialog.textContent).toContain('缓存命中 80%')
    // The split: self from the solo read, subagents by subtraction.
    expect(dialog.textContent).toContain('主会话')
    expect(dialog.textContent).toContain('7.00￥')
    expect(dialog.textContent).toContain('子会话 ×1')
    expect(dialog.textContent).toContain('5.34￥')
    // Per-model rows + the unpriced footnote.
    expect(dialog.textContent).toContain('按模型')
    expect(dialog.textContent).toContain('glm-5.3-flash')
    expect(dialog.textContent).toContain('× 8')
    expect(dialog.textContent).toContain('deepseek-v4-pro')
    expect(dialog.textContent).toContain('未定价模型 ×1')
    expect(dialog.textContent).toContain('仅计 token')
  })

  it('keeps long model ids single-line with the full name in title and requests unbroken', async () => {
    const longModel = 'deepseek-v4.1-flash'
    const longDetail: UsageSummary = {
      ...TREE_DETAIL,
      byModel: [
        { model: longModel, totals: { requests: 124, inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 2_000_000, cacheWriteTokens: 0 }, cost: 1.51 },
        ...TREE_DETAIL.byModel,
      ],
    }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      const fields = url.searchParams.get('fields') ?? 'full'
      const tree = url.searchParams.get('scope') === 'subtree'
      const body = fields === 'session' ? longDetail : tree ? TREE_SUMMARY : SELF_SUMMARY
      return new Response(JSON.stringify(body), { status: 200 })
    }))

    render(<CostPill {...propsOf('session-a', TREE_BY_ID)} />)
    openPanel()
    const dialog = await screen.findByRole('dialog', { name: t('panel.title') })
    const name = await within(dialog).findByText(longModel)
    // A dedicated single-line ellipsis slot (not raw text in the flex label)
    // keeps the full id available via title without wrapping the row.
    expect(name.tagName).toBe('SPAN')
    expect(name.getAttribute('title')).toBe(longModel)
    expect(name.parentElement?.textContent).toContain('× 124')
    expect(within(name.parentElement!).getByText('× 124')).toBeTruthy()
  })

  it('hides split and by-model sections for a solo session with a single priced model and skips self fetch', async () => {
    const singleModelDetail: UsageSummary = {
      ...TREE_SUMMARY,
      byModel: [
        { model: 'deepseek-chat', totals: TREE_SUMMARY.total, cost: 12.34 },
      ],
    }
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      const body = url.searchParams.get('fields') === 'session' ? singleModelDetail : TREE_SUMMARY
      return new Response(JSON.stringify(body), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<CostPill {...propsOf('session-a', SOLO_BY_ID)} />)
    openPanel()
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => {
      expect(fetchMock.mock.calls.some(c => String(c[0]).includes('fields=session'))).toBe(true)
    })
    expect(dialog.textContent).toContain('本会话')
    expect(dialog.textContent).toContain('12.34￥')
    expect(dialog.textContent).toContain('1.5M tok')
    expect(dialog.textContent).toContain('缓存命中 80%')
    expect(dialog.textContent).not.toContain('含子会话')
    expect(dialog.textContent).not.toContain('主会话')
    expect(dialog.textContent).not.toContain('子会话')
    expect(dialog.textContent).not.toContain('按模型')
    expect(dialog.textContent).not.toContain('deepseek-chat')
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('scope=self'))).toBe(false)
  })

  it('keeps by-model section for a solo session when its single model is unpriced', async () => {
    const singleUnpricedDetail: UsageSummary = {
      ...TREE_SUMMARY,
      totalCost: 0,
      unpricedModels: ['unknown-model'],
      byModel: [
        { model: 'unknown-model', totals: TREE_SUMMARY.total, cost: 0 },
      ],
    }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      const body = url.searchParams.get('fields') === 'session' ? singleUnpricedDetail : { ...TREE_SUMMARY, totalCost: 0 }
      return new Response(JSON.stringify(body), { status: 200 })
    }))

    render(<CostPill {...propsOf('session-a', SOLO_BY_ID)} />)
    openPanel()
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => { expect(dialog.textContent).toContain('unknown-model') })
    expect(dialog.textContent).toContain('按模型')
    expect(dialog.textContent).toContain('未定价模型 ×1')
    expect(dialog.textContent).not.toContain('主会话')
  })

  it('does not flash an empty by-model section while detail is loading', async () => {
    let releaseDetail!: () => void
    const detailGate = new Promise<void>(resolve => { releaseDetail = resolve })
    let markDetailJsonDone!: () => void
    const detailJsonDone = new Promise<void>(resolve => { markDetailJsonDone = resolve })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.searchParams.get('fields') === 'session') {
        await detailGate
        return {
          ok: true,
          status: 200,
          json: async () => {
            markDetailJsonDone()
            return { ...TREE_SUMMARY, byModel: [{ model: 'deepseek-chat', totals: TREE_SUMMARY.total, cost: 12.34 }] }
          },
        }
      }
      return new Response(JSON.stringify(TREE_SUMMARY), { status: 200 })
    }))

    render(<CostPill {...propsOf('session-a', SOLO_BY_ID)} />)
    openPanel()
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).not.toContain('按模型')
    expect(dialog.textContent).not.toContain('…')

    releaseDetail()
    await detailJsonDone
    await act(async () => { await Promise.resolve() })
    expect(dialog.textContent).not.toContain('按模型')
  })

  it('refetches the panel reads when request churn debounces through while open', async () => {
    const fetchMock = stubTreeSequence([TREE_SUMMARY, UPDATED_SUMMARY])
    const { rerender } = render(<CostPill {...propsOf('session-a', TREE_BY_ID)} />)
    await screen.findByRole('button')
    openPanel()
    await screen.findByRole('dialog')
    const callsWhileOpen = fetchMock.mock.calls.length
    rerender(<CostPill {...propsOf('session-a', TREE_BY_ID, { ...LIVE_STATS, steps: LIVE_STATS.steps + 1 })} />)
    await waitFor(() => { expect(fetchMock.mock.calls.length).toBeGreaterThan(callsWhileOpen) })
  })

  it('closes the panel on outside pointer and Escape, and stays open on pointerdown inside the portaled panel', async () => {
    stubFetchRouted()
    const { container } = render(<CostPill {...propsOf('session-a', TREE_BY_ID)} />)
    openPanel()
    const dialog = await screen.findByRole('dialog')
    // Portaled to document.body outside the composer dock container.
    expect(dialog.parentElement).toBe(document.body)
    expect(container.contains(dialog)).toBe(false)
    // Pointerdown inside the portaled panel must not close it.
    fireEvent.pointerDown(dialog)
    expect(screen.queryByRole('dialog')).not.toBeNull()
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    // Reopen, then an outside pointerdown closes it again.
    openPanel()
    await screen.findByRole('dialog')
    fireEvent.pointerDown(document.body)
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
  })

  it('positions the portaled panel in viewport coordinates, flips vertically, mirrors color-scheme, and portals association tooltips', async () => {
    document.documentElement.style.colorScheme = 'dark'
    const associatedResolution: ModelResolution = {
      rawName: 'custom/glm-5.3-flash',
      status: 'matched',
      strippedPrefix: false,
      candidates: [],
      modelId: 'glm-5.3-flash',
      method: 'manual',
      association: {
        sourceModel: 'custom/glm-5.3-flash',
        targetModelId: 'glm-5.3-flash',
        resolvedTargetModelId: 'glm-5.3-flash',
        state: 'active',
      },
    }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      const fields = url.searchParams.get('fields') ?? 'full'
      const body = fields === 'session'
        ? { ...TREE_DETAIL, modelResolutions: [associatedResolution] }
        : url.searchParams.get('scope') === 'subtree'
          ? TREE_SUMMARY
          : SELF_SUMMARY
      return new Response(JSON.stringify(body), { status: 200 })
    }))
    const { container } = render(<div style={{ overflowY: 'auto' }}><CostPill {...propsOf('session-a', TREE_BY_ID)} /></div>)
    await screen.findByRole('button')
    const clip = container.firstChild as HTMLElement
    vi.spyOn(clip, 'getBoundingClientRect').mockReturnValue({ top: 40, bottom: 700 } as DOMRect)
    const wrapper = clip.firstChild as HTMLElement
    const rect = vi.spyOn(wrapper, 'getBoundingClientRect')
    rect.mockReturnValue({ left: 600, width: 80, top: 640, bottom: 664 } as DOMRect)
    const origHeight = window.innerHeight
    const origWidth = window.innerWidth
    window.innerWidth = 1024
    window.innerHeight = 720

    openPanel()
    const panel = await screen.findByRole('dialog') as HTMLElement
    expect(panel.parentElement).toBe(document.body)
    expect(panel.style.colorScheme).toBe('dark')
    // Content-sized panels get a max-width cap instead of a fixed width.
    expect(panel.style.width).toBe('')
    expect(panel.style.maxWidth).toBe('min(300px, calc(100vw - 32px))')
    // jsdom has no layout width, so the cap is the fallback width when centering
    // on the 80px pill: 600 + (80 - 300) / 2 = 490px; placed above: 720 - 640 + 8 = 88px.
    expect(panel.style.left).toBe('490px')
    expect(panel.style.bottom).toBe('88px')
    expect(panel.style.maxHeight).toBe('576px')

    // Association badge tooltip inside the backdrop-filter panel MUST portal to document.body.
    const associationTip = t('association.tooltip', { models: 'custom/glm-5.3-flash' })
    const badge = await within(panel as HTMLElement).findByRole('img', { name: associationTip })
    fireEvent.mouseEnter(badge)
    const tip = screen.getByRole('tooltip')
    expect(tip.parentElement).toBe(document.body)
    expect(container.contains(tip)).toBe(false)
    expect(tip.textContent).toBe(associationTip)
    expect(tip.style.maxWidth).toBe('calc(100vw - 24px)')
    expect(tip.style.whiteSpace).toBe('nowrap')
    fireEvent.mouseLeave(badge)
    expect(screen.queryByRole('tooltip')).toBeNull()

    // Moving the trigger near the top flips the panel below with updated headroom.
    rect.mockReturnValue({ left: 950, width: 80, top: 70, bottom: 94 } as DOMRect)
    act(() => { window.dispatchEvent(new Event('resize')) })
    // Clamped to viewport right margin: 1024 - 16 - 300 = 708px.
    expect(panel.style.left).toBe('708px')
    expect(panel.style.top).toBe('102px')
    expect(panel.style.bottom).toBe('')
    expect(panel.style.maxHeight).toBe('582px')

    window.innerWidth = origWidth
    window.innerHeight = origHeight
    document.documentElement.style.removeProperty('color-scheme')
  })

  it('centers the content-sized panel from its measured width and re-anchors on resize', async () => {
    stubFetchRouted()
    const { container } = render(<div style={{ overflowY: 'auto' }}><CostPill {...propsOf('session-a', TREE_BY_ID)} /></div>)
    await screen.findByRole('button')
    const clip = container.firstChild as HTMLElement
    vi.spyOn(clip, 'getBoundingClientRect').mockReturnValue({ top: 40, bottom: 700 } as DOMRect)
    const wrapper = clip.firstChild as HTMLElement
    vi.spyOn(wrapper, 'getBoundingClientRect').mockReturnValue({ left: 600, width: 80, top: 640, bottom: 664 } as DOMRect)
    const origWidth = window.innerWidth
    window.innerWidth = 1024
    try {
      openPanel()
      const panel = await screen.findByRole('dialog') as HTMLElement
      // Measure a narrower content-driven width (e.g. fewer/short model rows)
      // than the 300px cap, then trigger a layout re-measure.
      vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({ width: 260, height: 300 } as DOMRect)
      act(() => { window.dispatchEvent(new Event('resize')) })
      // Centered from the measured content width: 600 + (80 - 260) / 2 = 510px.
      expect(panel.style.left).toBe('510px')
      expect(panel.style.width).toBe('')
      expect(panel.style.maxWidth).toBe('min(300px, calc(100vw - 32px))')
    } finally {
      window.innerWidth = origWidth
    }
  })

  it('closes the panel when the session switches', async () => {
    stubFetchRouted()
    const { rerender } = render(<CostPill {...propsOf('session-a', TREE_BY_ID)} />)
    openPanel()
    await screen.findByRole('dialog')
    rerender(<CostPill {...propsOf('session-b', {})} />)
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
  })

  it('pops the figure on a request-driven refresh and mounts no fly label', async () => {
    const fetchMock = stubTreeSequence([TREE_SUMMARY, UPDATED_SUMMARY])
    const { rerender, container } = render(<CostPill {...propsOf('session-a', TREE_BY_ID)} />)
    await screen.findByRole('button')
    rerender(<CostPill {...propsOf('session-a', TREE_BY_ID, { ...LIVE_STATS, steps: LIVE_STATS.steps + 1 })} />)
    await waitFor(() => { expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2) })
    await waitFor(() => {
      expect(container.querySelector('[class*="cost"]')?.textContent).toBe('20.00￥')
    }, { timeout: 2_000 })
    // The animation is the figure's own scale + colour pop: no separate
    // label element is ever mounted.
    expect(container.querySelector('[class*="deltaFly"]')).toBeNull()
  })

  it('recovers by itself when the first fetch fails', async () => {
    const fetchMock = stubFetchSequence([new Error('startup hiccup'), TREE_SUMMARY])
    const { container } = render(<CostPill {...propsOf('session-a', SOLO_BY_ID)} />)
    await waitFor(() => { expect(fetchMock).toHaveBeenCalledTimes(1) })
    expect(container.firstChild).toBeNull()
    await waitFor(
      () => { expect(fetchMock).toHaveBeenCalledTimes(2) },
      { timeout: FETCH_FAILURE_RETRY_MS + 2_000 },
    )
    expect(await screen.findByRole('button')).not.toBeNull()
  }, 10_000)

  it('refreshes when a subagent summary tokenUsage updates without sessionStats or updatedAt bump', async () => {
    const fetchMock = stubTreeSequence([TREE_SUMMARY, UPDATED_SUMMARY])
    const initialById = {
      'session-a': { id: 'session-a', displayTitle: 'Parent', parentId: undefined, blank: false, running: false, updatedAt: 1 },
      child: {
        id: 'child',
        displayTitle: 'Child',
        parentId: 'session-a',
        origin: 'subagent' as const,
        blank: false,
        running: false,
        updatedAt: 2,
        projectionValues: { tokenUsage: { uncachedInputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 } },
      },
    } as unknown as SessionListState['byId']
    const nextById = {
      ...initialById,
      child: {
        ...initialById.child!,
        projectionValues: { tokenUsage: { uncachedInputTokens: 10, outputTokens: 50, cacheReadTokens: 20, cacheWriteTokens: 0 } },
      },
    } as unknown as SessionListState['byId']
    const { rerender } = render(<CostPill {...propsOf('session-a', initialById)} />)
    await screen.findByRole('button')
    const callsBefore = fetchMock.mock.calls.length
    rerender(<CostPill {...propsOf('session-a', nextById)} />)
    await waitFor(() => { expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBefore) })
    await waitFor(() => { expect(screen.getByRole('button').textContent).toContain('20.00￥') })
  })

  it('never reuses the previous session cache when switching sessions inside the coalesce window', async () => {
    const fetchMock = stubTreeSequence([TREE_SUMMARY, UPDATED_SUMMARY])
    const { rerender } = render(<CostPill {...propsOf('session-a', SOLO_BY_ID)} />)
    await waitFor(() => { expect(screen.getByRole('button').textContent).toContain('12.34￥') })

    const sessionBById = {
      'session-b': { id: 'session-b', displayTitle: 'Session B', parentId: undefined, blank: false, running: false, updatedAt: 2 },
    } as unknown as SessionListState['byId']
    rerender(<CostPill {...propsOf('session-b', sessionBById)} />)
    await waitFor(() => { expect(fetchMock).toHaveBeenCalledTimes(2) })
    await waitFor(() => { expect(screen.getByRole('button').textContent).toContain('20.00￥') })
  })

  it('drops the previous session figure and retries when switching to a session whose first fetch fails', async () => {
    const fetchMock = stubFetchSequence([TREE_SUMMARY, new Error('network down'), UPDATED_SUMMARY])
    const { container, rerender } = render(<CostPill {...propsOf('session-a', SOLO_BY_ID)} />)
    await waitFor(() => { expect(screen.getByRole('button').textContent).toContain('12.34￥') })

    const sessionBById = {
      'session-b': { id: 'session-b', displayTitle: 'Session B', parentId: undefined, blank: false, running: false, updatedAt: 2 },
    } as unknown as SessionListState['byId']
    rerender(<CostPill {...propsOf('session-b', sessionBById)} />)
    await waitFor(() => { expect(fetchMock).toHaveBeenCalledTimes(2) })
    expect(container.firstChild).toBeNull()

    await waitFor(
      () => { expect(fetchMock).toHaveBeenCalledTimes(3) },
      { timeout: FETCH_FAILURE_RETRY_MS + 2_000 },
    )
    await waitFor(() => { expect(screen.getByRole('button').textContent).toContain('20.00￥') })
  }, 10_000)

  it('shows live peak/off-peak badge and countdown banner when peakSchedule is present, and omits both for flat models', async () => {
    const peakSchedule = {
      model: 'deepseek-v4-flash',
      base: { inputPerMillion: 1, outputPerMillion: 4 },
      slots: [{
        label: '工作日高峰时段',
        windows: [{ startMinute: 540, endMinute: 720 }, { startMinute: 840, endMinute: 1080 }],
        daysOfWeek: [1, 2, 3, 4, 5],
        rates: { inputPerMillion: 2, outputPerMillion: 8 },
      }],
    }
    const peakSummary: UsageSummary = {
      ...TREE_SUMMARY,
      peakSchedule,
      peakBreakdown: {
        peakCost: 9.0,
        offPeakCost: 3.34,
        peakRequests: 7,
        peakTokens: 1_000_000,
        offPeakSaving: 4.5,
      },
    }
    stubFetch(peakSummary)
    // 2026-01-15 03:30 UTC = Beijing Thu 11:30 → active peak (×2), 30m until 12:00 off-peak.
    const peakInstant = Date.UTC(2026, 0, 15, 3, 30)
    const { rerender } = render(<CostPill {...propsOf('session-a', SOLO_BY_ID)} nowMs={peakInstant} />)
    const pill = await screen.findByRole('button')
    const peakBadge = pill.querySelector('[data-peak-state="peak"]')
    expect(peakBadge?.textContent).toBe('峰')
    // Dot and text label sit in separate spans so narrow-viewport CSS can collapse
    // the badge text to a dot while keeping the peak dot and panel schedule intact.
    expect(peakBadge?.children.length).toBe(2)
    expect(peakBadge?.children[1]?.textContent).toBe('峰')
    expect(pill.getAttribute('title')).toContain('当前峰时 ×2')
    expect(pill.getAttribute('title')).toContain('12:00 转谷')
    expect(pill.getAttribute('title')).toContain('剩 30m')

    fireEvent.click(pill)
    const dialog = await screen.findByRole('dialog', { name: t('panel.title') })
    const banner = dialog.querySelector('[data-peak-banner="peak"]')
    expect(banner?.textContent).toContain('当前峰时')
    expect(banner?.textContent).toContain('×2')
    expect(banner?.textContent).toContain('12:00 转谷 · 剩 30m')
    expect(banner?.textContent).toContain('峰时占比 73%')
    expect(banner?.textContent).toContain('错峰可省 4.50￥')

    // Move clock to Beijing Thu 12:30 (04:30 UTC) → off-peak, 1h 30m until 14:00 peak.
    rerender(<CostPill {...propsOf('session-a', SOLO_BY_ID)} nowMs={Date.UTC(2026, 0, 15, 4, 30)} />)
    expect(screen.getByRole('button').querySelector('[data-peak-state="off-peak"]')?.textContent).toBe('谷')
    const offBanner = screen.getByRole('dialog', { name: t('panel.title') }).querySelector('[data-peak-banner="off-peak"]')
    expect(offBanner?.textContent).toContain('当前谷时')
    expect(offBanner?.textContent).toContain('14:00 转峰 · 剩 1h 30m')
  })

  it('shows cache savings tag in detail panel only when cost is ready and saving is positive', async () => {
    stubFetch({ ...TREE_SUMMARY, cacheSavedCost: 3.45 })
    const first = render(<CostPill {...propsOf('session-a', SOLO_BY_ID)} />)
    fireEvent.click(await screen.findByRole('button'))
    const dialog = await screen.findByRole('dialog', { name: t('panel.title') })
    const savedTag = dialog.querySelector('[data-cache-saved="true"]')
    expect(savedTag?.textContent).toBe('已省 3.45￥')
    expect(savedTag?.getAttribute('title')).toBe(t('cacheSaved.popover.note'))
    first.unmount()

    stubFetch({ ...TREE_SUMMARY, costState: 'pricing-unavailable', cacheSavedCost: 3.45 })
    render(<CostPill {...propsOf('session-b', { 'session-b': { id: 'session-b', updatedAt: 1 } })} />)
    fireEvent.click(await screen.findByRole('button'))
    const unreadyDialog = await screen.findByRole('dialog', { name: t('panel.title') })
    expect(unreadyDialog.querySelector('[data-cache-saved="true"]')).toBeNull()
  })

  it('stays off-peak during a 9-day statutory holiday and formats the post-holiday peak transition with MM-DD', async () => {
    const springFestivalSummary: UsageSummary = {
      ...TREE_SUMMARY,
      peakSchedule: {
        model: 'deepseek-v4.1-flash',
        base: { inputPerMillion: 1, outputPerMillion: 4 },
        slots: [{
          label: '工作日高峰时段',
          windows: [{ startMinute: 540, endMinute: 720 }, { startMinute: 840, endMinute: 1080 }],
          daysOfWeek: [1, 2, 3, 4, 5],
          calendar: 'cn-holidays',
          offDays: [
            '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19',
            '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
          ],
          rates: { inputPerMillion: 2, outputPerMillion: 8 },
        }],
      },
    }
    stubFetch(springFestivalSummary)
    // Mon 2026-02-16 10:00 BJT (02:00 UTC): Spring Festival holiday → off-peak, next peak 02-24 09:00.
    render(<CostPill {...propsOf('session-a', SOLO_BY_ID)} nowMs={Date.UTC(2026, 1, 16, 2, 0)} />)
    const pill = await screen.findByRole('button')
    expect(pill.querySelector('[data-peak-state="off-peak"]')?.textContent).toBe('谷')
    expect(pill.getAttribute('title')).toContain('02-24 09:00 转峰')
    fireEvent.click(pill)
    const banner = (await screen.findByRole('dialog', { name: t('panel.title') })).querySelector('[data-peak-banner="off-peak"]')
    expect(banner?.textContent).toContain('02-24 09:00 转峰')
  })

  it('flips to off-peak at the peak boundary without waiting for the 30s cadence and resyncs on foreground regain', async () => {
    const peakSchedule = {
      model: 'deepseek-v4-flash',
      base: { inputPerMillion: 1, outputPerMillion: 4 },
      slots: [{
        label: '工作日高峰时段',
        windows: [{ startMinute: 540, endMinute: 720 }, { startMinute: 840, endMinute: 1080 }],
        daysOfWeek: [1, 2, 3, 4, 5],
        rates: { inputPerMillion: 2, outputPerMillion: 8 },
      }],
    }
    stubFetch({ ...TREE_SUMMARY, peakSchedule })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(Date.UTC(2026, 0, 15, 9, 59, 45))
    let visibility: DocumentVisibilityState = 'visible'
    const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
    try {
      render(<CostPill {...propsOf('session-a', SOLO_BY_ID)} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      const pill = screen.getByRole('button')
      // 2026-01-15 09:59:45 UTC = Beijing Thu 17:59:45 → still peak, 15s until 18:00.
      expect(pill.querySelector('[data-peak-state="peak"]')?.textContent).toBe('峰')
      expect(pill.getAttribute('title')).toContain('18:00 转谷 · 剩 <1m')

      // 1ms short of the boundary is still peak; at the boundary it flips
      // before the 30s cadence would have fired.
      await act(async () => { await vi.advanceTimersByTimeAsync(14_999) })
      expect(screen.getByRole('button').querySelector('[data-peak-state="peak"]')).toBeTruthy()
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })
      expect(screen.getByRole('button').querySelector('[data-peak-state="off-peak"]')).toBeTruthy()
      expect(screen.getByRole('button').getAttribute('title')).toContain('当前谷时')

      // Hidden pages skip the resync; once visible again the clock jumps to
      // the current time without waiting for the next scheduled tick.
      visibility = 'hidden'
      vi.setSystemTime(Date.UTC(2026, 0, 16, 2, 30)) // Fri 10:30 Beijing → peak ×2
      fireEvent(document, new Event('visibilitychange'))
      expect(screen.getByRole('button').querySelector('[data-peak-state="off-peak"]')).toBeTruthy()
      visibility = 'visible'
      fireEvent(document, new Event('visibilitychange'))
      expect(screen.getByRole('button').querySelector('[data-peak-state="peak"]')).toBeTruthy()
    } finally {
      visibilitySpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('reopens immediately from snapshot without flashing ellipsis or refetching when freshness is unchanged', async () => {
    const fetchMock = stubFetchRouted()
    render(<CostPill {...propsOf('session-a', TREE_BY_ID)} />)
    const pill = await screen.findByRole('button')

    // First open loads detail + self.
    fireEvent.click(pill)
    const firstDialog = await screen.findByRole('dialog', { name: t('panel.title') })
    await waitFor(() => { expect(firstDialog.textContent).toContain('glm-5.3-flash') })
    expect(firstDialog.textContent).toContain('7.00￥')
    const callsAfterFirstOpen = fetchMock.mock.calls.length

    // Close panel.
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })

    // Reopen with unchanged freshness: frame 1 already shows full models & split
    // (never falls back to `…`), and no extra fetches fire.
    fireEvent.click(pill)
    const reopened = screen.getByRole('dialog', { name: t('panel.title') })
    expect(reopened.textContent).toContain('glm-5.3-flash')
    expect(reopened.textContent).toContain('deepseek-v4-pro')
    expect(reopened.textContent).toContain('7.00￥')
    expect(reopened.textContent).not.toContain('…')
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(fetchMock).toHaveBeenCalledTimes(callsAfterFirstOpen)
  })

  it('keeps prior panel snapshot on reopen after new requests while silently refreshing in background', async () => {
    let secondDetailServed = false
    let releaseSecondDetail!: () => void
    const secondDetailGate = new Promise<void>(resolve => { releaseSecondDetail = resolve })
    const updatedDetail: UsageSummary = {
      ...TREE_DETAIL,
      totalCost: 20,
      byModel: [
        ...TREE_DETAIL.byModel,
        { model: 'kimi-k2', totals: { requests: 1, inputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: 7.66 },
      ],
    }
    let detailCallCount = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      const fields = url.searchParams.get('fields') ?? 'full'
      const tree = url.searchParams.get('scope') === 'subtree'
      if (fields === 'session') {
        detailCallCount += 1
        if (detailCallCount === 1) return new Response(JSON.stringify(TREE_DETAIL), { status: 200 })
        await secondDetailGate
        secondDetailServed = true
        return new Response(JSON.stringify(updatedDetail), { status: 200 })
      }
      return new Response(JSON.stringify(tree ? TREE_SUMMARY : SELF_SUMMARY), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { rerender } = render(<CostPill {...propsOf('session-a', TREE_BY_ID)} />)
    const pill = await screen.findByRole('button')
    fireEvent.click(pill)
    await waitFor(() => { expect(screen.getByRole('dialog').textContent).toContain('glm-5.3-flash') })

    // Close panel, then bump liveStats while closed so freshness debounces through.
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    rerender(<CostPill {...propsOf('session-a', TREE_BY_ID, { ...LIVE_STATS, steps: LIVE_STATS.steps + 1 })} />)
    await waitFor(() => {
      expect(fetchMock.mock.calls.filter(c => String(c[0]).includes('scope=subtree&fields=chip')).length).toBeGreaterThanOrEqual(2)
    })

    // Reopen while the new detail fetch is still pending: frame 1 renders prior
    // model rows (no `…`), then silently updates once the refresh resolves.
    fireEvent.click(pill)
    const reopened = screen.getByRole('dialog', { name: t('panel.title') })
    expect(reopened.textContent).toContain('glm-5.3-flash')
    expect(reopened.textContent).not.toContain('…')
    expect(secondDetailServed).toBe(false)

    releaseSecondDetail()
    await waitFor(() => { expect(screen.getByRole('dialog').textContent).toContain('kimi-k2') })
  })

  it('paints cached models on first open after remount or prior UsageView visit while refreshing silently', async () => {
    setUsageViewCache('session-a', 'tree', TREE_DETAIL)
    setCostPillSelfCache('session-a', SELF_SUMMARY)

    let releaseDetail!: () => void
    const detailGate = new Promise<void>(resolve => { releaseDetail = resolve })
    const refreshedDetail: UsageSummary = {
      ...TREE_DETAIL,
      byModel: [
        ...TREE_DETAIL.byModel,
        { model: 'new-model-after-remount', totals: { requests: 1, inputTokens: 1_000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: 1.2 },
      ],
    }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.searchParams.get('fields') === 'session') {
        await detailGate
        return new Response(JSON.stringify(refreshedDetail), { status: 200 })
      }
      return new Response(JSON.stringify(url.searchParams.get('scope') === 'subtree' ? TREE_SUMMARY : SELF_SUMMARY), { status: 200 })
    }))

    render(<CostPill {...propsOf('session-a', TREE_BY_ID)} />)
    const pill = await screen.findByRole('button')
    fireEvent.click(pill)

    // First frame already shows cached models and split without `…`.
    const dialog = screen.getByRole('dialog', { name: t('panel.title') })
    expect(dialog.textContent).toContain('glm-5.3-flash')
    expect(dialog.textContent).toContain('7.00￥')
    expect(dialog.textContent).not.toContain('…')

    releaseDetail()
    await waitFor(() => { expect(screen.getByRole('dialog').textContent).toContain('new-model-after-remount') })
  })

  it.each([
    ['token-usage:pricing-associations-changed', pricingAssociationsChanged],
    ['token-usage:pricing-table-changed', pricingTableChanged],
    ['token-usage:excluded-cost-providers-changed', excludedCostProvidersChanged],
  ] as const)('clears every snapshot before publishing %s with no usage UI mounted', (event, publish) => {
    setUsageViewCache('session-a', 'session', SELF_SUMMARY)
    setUsageViewCache('session-b', 'tree', TREE_DETAIL)
    setCostPillSelfCache('session-b', SELF_SUMMARY)
    const observe = vi.fn(() => [
      getUsageViewCache('session-a', 'session'),
      getUsageViewCache('session-b', 'tree'),
      getCostPillSelfCache('session-b'),
    ])
    window.addEventListener(event, observe, { once: true })
    try {
      publish()
      expect(observe).toHaveBeenCalledTimes(1)
      expect(observe).toHaveReturnedWith([undefined, undefined, undefined])
    } finally {
      window.removeEventListener(event, observe)
    }
  })

  it('ignores an in-flight detail response from before a pricing change', async () => {
    let finishOldDetail!: (response: Response) => void
    const oldDetail = new Promise<Response>(resolve => { finishOldDetail = resolve })
    let finishNewDetail!: (response: Response) => void
    const newDetail = new Promise<Response>(resolve => { finishNewDetail = resolve })
    let detailReads = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.searchParams.get('fields') === 'session') {
        detailReads += 1
        return detailReads === 1 ? oldDetail : newDetail
      }
      return Response.json(TREE_SUMMARY)
    }))

    render(<CostPill {...propsOf('session-a', SOLO_BY_ID)} />)
    fireEvent.click(await screen.findByRole('button'))
    expect(detailReads).toBe(1)

    let markOldDetailDecoded!: () => void
    const oldDetailDecoded = new Promise<void>(resolve => { markOldDetailDecoded = resolve })
    await act(async () => {
      pricingTableChanged()
      finishOldDetail({
        ok: true,
        status: 200,
        json: async () => {
          markOldDetailDecoded()
          return TREE_DETAIL
        },
      } as unknown as Response)
    })
    await oldDetailDecoded
    await waitFor(() => { expect(detailReads).toBe(2) })
    await act(async () => { await Promise.resolve() })
    expect(getUsageViewCache('session-a', 'tree')).toBeUndefined()
    const updated = { ...TREE_DETAIL, totalCost: 20 }
    await act(async () => { finishNewDetail(Response.json(updated)) })
    await waitFor(() => { expect(getUsageViewCache('session-a', 'tree')?.summary.totalCost).toBe(20) })
  })

  it('renders excluded subline and per-model reference cost in panel, omits unpriced footnote for excluded models, and invalidates on excludedCostProvidersChanged', async () => {
    const excludedChip: UsageSummary = {
      ...TREE_SUMMARY,
      totalCost: 0,
      excludedCost: 8.8,
      excludedProviderCount: 1,
    }
    const excludedDetail: UsageSummary = {
      ...excludedChip,
      byModel: [
        { model: 'glm-5.3-flash', totals: { requests: 8, inputTokens: 90_000, outputTokens: 40_000, cacheReadTokens: 300_000, cacheWriteTokens: 700_000 }, cost: 0, excludedCost: 8.8, allCostExcluded: true },
        { model: 'excluded-unpriced', totals: { requests: 2, inputTokens: 10_000, outputTokens: 10_000, cacheReadTokens: 100_000, cacheWriteTokens: 250_000 }, cost: 0, allCostExcluded: true },
      ],
      unpricedModels: [],
    }
    const restoredChip: UsageSummary = {
      ...TREE_SUMMARY,
      totalCost: 8.8,
    }
    const restoredDetail: UsageSummary = {
      ...restoredChip,
      byModel: [
        { model: 'glm-5.3-flash', totals: { requests: 8, inputTokens: 90_000, outputTokens: 40_000, cacheReadTokens: 300_000, cacheWriteTokens: 700_000 }, cost: 8.8 },
        { model: 'excluded-unpriced', totals: { requests: 2, inputTokens: 10_000, outputTokens: 10_000, cacheReadTokens: 100_000, cacheWriteTokens: 250_000 }, cost: 0 },
      ],
      unpricedModels: ['excluded-unpriced'],
    }

    let phase = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      const fields = url.searchParams.get('fields') ?? 'full'
      const tree = url.searchParams.get('scope') === 'subtree'
      if (fields === 'session') {
        return new Response(JSON.stringify(phase === 0 ? excludedDetail : restoredDetail), { status: 200 })
      }
      if (tree) {
        return new Response(JSON.stringify(phase === 0 ? excludedChip : restoredChip), { status: 200 })
      }
      return new Response(JSON.stringify(SELF_SUMMARY), { status: 200 })
    }))

    render(<CostPill {...propsOf('session-a', SOLO_BY_ID)} />)
    const pill = await screen.findByRole('button')
    fireEvent.click(pill)

    const dialog = await screen.findByRole('dialog', { name: t('panel.title') })
    await waitFor(() => {
      expect(dialog.querySelector('[data-excluded-subline="true"]')?.textContent).toBe('不计入 8.80￥')
      expect(dialog.textContent).toContain('glm-5.3-flash')
    })
    expect(dialog.textContent).toContain('8.80￥')
    expect(dialog.textContent).toContain('不计入')
    expect(dialog.textContent).not.toContain(zh['pricing.unpriced'])
    expect(dialog.textContent).not.toContain(zh['panel.unpricedNote'])

    // Close panel, broadcast excludedCostProvidersChanged -> clears caches and refreshes chip; reopening fetches restored detail.
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    phase = 1
    act(() => {
      excludedCostProvidersChanged()
    })
    expect(getUsageViewCache('session-a', 'tree')).toBeUndefined()
    expect(getCostPillSelfCache('session-a')).toBeUndefined()

    await waitFor(() => {
      expect(screen.getByRole('button').textContent).toContain('8.80￥')
    })
    fireEvent.click(screen.getByRole('button'))
    const reopened = await screen.findByRole('dialog', { name: t('panel.title') })
    await waitFor(() => {
      expect(reopened.querySelector('[data-excluded-subline="true"]')).toBeNull()
      expect(reopened.textContent).toContain(zh['pricing.unpriced'])
    })
  })

  it('decodes lean chip responses without byModel/pricing, aborts detail on close, and refuses invalid-scope payloads into cache', async () => {
    const leanChip = {
      scope: 'session' as const,
      sessionIds: ['session-a'],
      total: { requests: 2, inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 },
      totalCost: 3.5,
      costState: 'ready' as const,
      unpricedModels: [],
      currency: 'CNY' as const,
      usdExchangeRate: 7,
    }
    let detailSignal: AbortSignal | undefined
    const pendingDetail = Promise.withResolvers<Response>()
    let markWrongScopeDecoded!: () => void
    const wrongScopeDecoded = new Promise<void>(resolve => { markWrongScopeDecoded = resolve })
    let detailCalls = 0
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.searchParams.get('fields') === 'session') {
        detailCalls += 1
        if (detailCalls === 1) {
          detailSignal = init?.signal ?? undefined
          return pendingDetail.promise
        }
        // Explicit wrong scope must be rejected and never cached.
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => {
            markWrongScopeDecoded()
            return { ...TREE_DETAIL, scope: 'whole' }
          },
        } as unknown as Response)
      }
      return Promise.resolve(Response.json(leanChip))
    }))

    render(<CostPill {...propsOf('session-a', SOLO_BY_ID)} />)
    const pill = await screen.findByRole('button')
    expect(pill.textContent).toContain('3.50￥')

    // Opening starts detail fetch; closing aborts it immediately.
    fireEvent.click(pill)
    expect(detailSignal?.aborted).toBe(false)
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    expect(detailSignal?.aborted).toBe(true)

    // Reopening gets an explicit wrong-scope payload: stays uncached.
    fireEvent.click(pill)
    await waitFor(() => { expect(detailCalls).toBe(2) })
    await wrongScopeDecoded
    await act(async () => { await Promise.resolve() })
    expect(getUsageViewCache('session-a', 'tree')).toBeUndefined()
  })

  it('follows the composer modelDirectory selection for provider budget alerts while keeping global exceeded visible', async () => {
    let currentSelection: { provider: string; model?: string } | null = { provider: 'provider-a', model: 'model-a' }
    const listeners = new Set<() => void>()
    const setSelection = (next: { provider: string; model?: string } | null): void => {
      currentSelection = next
      for (const listener of listeners) listener()
    }
    const modelDirectory = {
      service: {
        directoryFor: () => ({
          store: {
            getSnapshot: () => ({ current: currentSelection }),
            subscribe: (fn: () => void) => {
              listeners.add(fn)
              return () => { listeners.delete(fn) }
            },
          },
        }),
      },
    }

    const providerOnlyBudget = {
      currency: 'CNY' as const,
      warnRatio: 0.8,
      hardBlock: false,
      costReady: true,
      periods: [],
      overall: null,
      blocked: false,
      providers: [
        {
          provider: 'provider-a',
          displayName: 'Provider A',
          warnRatio: 0.8,
          hardBlock: true,
          excludedFromCost: false,
          periods: [{ period: 'daily' as const, key: '2026-12-16', limit: 20, spent: 25, ratio: 1.25, level: 'exceeded' as const }],
          overall: 'exceeded' as const,
          blocked: true,
        },
        {
          provider: 'provider-b',
          displayName: 'Provider B',
          warnRatio: 0.8,
          hardBlock: false,
          excludedFromCost: false,
          periods: [{ period: 'daily' as const, key: '2026-12-16', limit: 50, spent: 10, ratio: 0.2, level: 'ok' as const }],
          overall: 'ok' as const,
          blocked: false,
        },
      ],
    }

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      ...TREE_SUMMARY,
      activeProvider: 'provider-a',
      budget: providerOnlyBudget,
    })))

    const { container } = render(
      <CostPill {...propsOf('session-a', SOLO_BY_ID)} modelDirectory={modelDirectory} />,
    )
    const pill = await screen.findByRole('button')
    expect(container.querySelector('[data-budget-state="exceeded"]')).not.toBeNull()
    expect(pill.getAttribute('title')).toContain('Provider A')
    expect(pill.getAttribute('title')).toContain(t('pill.budget.exceeded'))

    // Switch composer model chip to healthy provider-b -> dot clears immediately
    // even though the last persisted record (activeProvider) is still provider-a.
    act(() => { setSelection({ provider: 'provider-b', model: 'model-b' }) })
    expect(container.querySelector('[data-budget-state]')).toBeNull()
    expect(pill.className).not.toContain('pillExceeded')
    fireEvent.click(pill)
    const panel = await screen.findByRole('dialog')
    expect(panel.querySelector('[data-budget-provider-header="provider-b"]')).not.toBeNull()
    expect(panel.querySelector('[data-budget-provider-header="provider-a"]')).toBeNull()

    // Clearing selection falls back to activeProvider (provider-a).
    act(() => { setSelection(null) })
    expect(container.querySelector('[data-budget-state="exceeded"]')).not.toBeNull()

    // When global budget itself is exceeded, switching to healthy provider-b keeps exceeded visible.
    cleanup()
    clearUsageViewCache()
    currentSelection = { provider: 'provider-b', model: 'model-b' }
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      ...TREE_SUMMARY,
      activeProvider: 'provider-a',
      budget: {
        ...providerOnlyBudget,
        periods: [{ period: 'daily' as const, key: '2026-12-16', limit: 10, spent: 12, ratio: 1.2, level: 'exceeded' as const }],
        overall: 'exceeded' as const,
        blocked: true,
      },
    })))
    const res2 = render(
      <CostPill {...propsOf('session-b', SOLO_BY_ID)} modelDirectory={modelDirectory} />,
    )
    const pill2 = await screen.findByRole('button')
    expect(res2.container.querySelector('[data-budget-state="exceeded"]')).not.toBeNull()
    expect(pill2.className).toContain('pillExceeded')
    expect(pill2.getAttribute('title')).toContain(t('pill.budget.exceeded'))
  })

  it('distinguishes side-conversation-only sessions with 含侧边 badge and 侧边对话 split row', async () => {
    const sideOnlyById = {
      'session-a': { id: 'session-a', displayTitle: 'Parent', parentId: undefined, blank: false, running: false, updatedAt: 1 },
      'side-1': { id: 'side-1', displayTitle: 'Side conversation', parentId: 'session-a', origin: 'side', blank: false, running: false, updatedAt: 2 },
    } as unknown as SessionListState['byId']

    const sideDetail = {
      ...TREE_DETAIL,
      sideConversations: [{ id: 'side-1', title: 'Side conversation' }],
      children: {
        'side-1': {
          total: { requests: 4, inputTokens: 40_000, outputTokens: 20_000, cacheReadTokens: 160_000, cacheWriteTokens: 450_000 },
          totalCost: 5.34,
          unpricedModels: [],
        },
      },
    }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      const fields = url.searchParams.get('fields') ?? 'full'
      const tree = url.searchParams.get('scope') === 'subtree'
      const body = fields === 'session' ? sideDetail : tree ? TREE_SUMMARY : SELF_SUMMARY
      return new Response(JSON.stringify(body), { status: 200 })
    }))

    render(<CostPill {...propsOf('session-a', sideOnlyById)} />)
    const pill = await screen.findByRole('button')
    expect(pill.getAttribute('aria-label')).toBe('费用（含侧边）12.34￥，点击展开用量明细')

    fireEvent.click(pill)
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => {
      expect(dialog.textContent).toContain('侧边对话 ×1')
    })
    expect(dialog.textContent).toContain('含侧边')
    expect(dialog.textContent).not.toContain('含子会话')
    expect(dialog.textContent).not.toContain('子会话 ×')
    expect(dialog.textContent).toContain('主会话')
    expect(dialog.textContent).toContain('7.00￥')
    expect(dialog.textContent).toContain('5.34￥')
  })

  it('splits subagents and side conversations separately when both exist', async () => {
    const bothById = {
      'session-a': { id: 'session-a', displayTitle: 'Parent', parentId: undefined, blank: false, running: false, updatedAt: 1 },
      'sub-1': { id: 'sub-1', displayTitle: 'Subagent', parentId: 'session-a', origin: 'subagent', blank: false, running: false, updatedAt: 2 },
      'side-1': { id: 'side-1', displayTitle: 'Side conversation', parentId: 'session-a', origin: 'side', blank: false, running: false, updatedAt: 3 },
    } as unknown as SessionListState['byId']

    const bothDetail = {
      ...TREE_DETAIL,
      subagents: { children: [{ id: 'sub-1', name: 'researcher' }] },
      sideConversations: [{ id: 'side-1', title: 'Side conversation' }],
      children: {
        'sub-1': {
          total: { requests: 2, inputTokens: 20_000, outputTokens: 10_000, cacheReadTokens: 100_000, cacheWriteTokens: 270_000 },
          totalCost: 3.0,
          unpricedModels: [],
        },
        'side-1': {
          total: { requests: 2, inputTokens: 20_000, outputTokens: 10_000, cacheReadTokens: 60_000, cacheWriteTokens: 180_000 },
          totalCost: 2.34,
          unpricedModels: [],
        },
      },
    }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      const fields = url.searchParams.get('fields') ?? 'full'
      const tree = url.searchParams.get('scope') === 'subtree'
      const body = fields === 'session' ? bothDetail : tree ? TREE_SUMMARY : SELF_SUMMARY
      return new Response(JSON.stringify(body), { status: 200 })
    }))

    render(<CostPill {...propsOf('session-a', bothById)} />)
    const pill = await screen.findByRole('button')
    expect(pill.getAttribute('aria-label')).toBe('费用（含子会话与侧边）12.34￥，点击展开用量明细')

    fireEvent.click(pill)
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => {
      expect(dialog.textContent).toContain('侧边对话 ×1')
      expect(dialog.textContent).toContain('3.00￥')
      expect(dialog.textContent).toContain('2.34￥')
    })
    expect(dialog.textContent).toContain('含子会话与侧边')
    expect(dialog.textContent).toContain('主会话')
    expect(dialog.textContent).toContain('子会话 ×1')
    expect(dialog.textContent).toContain('7.00￥')
  })

  it('renders one-way pre-send cache miss warning when crossing expiry threshold or switching model (never promising warm cache)', async () => {
    const base = 1_700_000_000_000
    const cacheChipSummary = {
      ...TREE_SUMMARY,
      cacheSurvival: {
        anchor: {
          endedAt: base,
          provider: 'magpie',
          model: 'remote-magpie/minimax-cn/MiniMax-M4',
          requestModel: 'remote-magpie/minimax-cn/MiniMax-M4',
          promptTokens: 8_000,
        },
        survival: {
          kind: 'fitted' as const,
          tier: 'provider-model' as const,
          window: {
            missFromMs: 28 * 60_000,
          },
          meta: {
            sampleCount: 52,
            hitCount: 50,
            missCount: 2,
            expiredMissCount: 2,
            strategy: 'weighted-pava-miss-v3',
          },
        },
      },
    }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      const fields = url.searchParams.get('fields') ?? 'full'
      const body = fields === 'session' ? TREE_DETAIL : cacheChipSummary
      return new Response(JSON.stringify(body), { status: 200 })
    }))

    // 1. Before missFromMs: silent (no warm-cache promise banner, no miss badge)
    const { rerender } = render(<CostPill {...propsOf('session-cache')} nowMs={base + 10 * 60_000} />)
    const pill = await screen.findByRole('button')
    expect(pill.querySelector('[data-cache-state="miss"]')).toBeNull()

    fireEvent.click(pill)
    const dialog = await screen.findByRole('dialog')
    expect(dialog.querySelector('[data-cache-banner]')).toBeNull()

    // 2. Crossing missFromMs: flips to miss badge on pill + probable idle-expired warning in panel
    rerender(<CostPill {...propsOf('session-cache')} nowMs={base + 30 * 60_000} />)
    expect(pill.querySelector('[data-cache-state="miss"]')?.textContent).toContain('无缓存')
    expect(pill.getAttribute('aria-label')).toContain('下条可能丢失缓存')
    const missBanner = dialog.querySelector('[data-cache-banner="miss"]')
    expect(missBanner).not.toBeNull()
    expect(missBanner?.getAttribute('data-cache-tier')).toBe('provider-model')
    expect(missBanner?.textContent).toContain('下条可能丢失缓存')
    expect(missBanner?.textContent).toContain('>28m')

    // 3. Switching model in composer before threshold: immediate deterministic miss wording
    const modelDirectory = {
      service: {
        directoryFor: () => ({
          store: {
            getSnapshot: () => ({ current: { provider: 'magpie', model: 'deepseek-reasoner' } }),
            subscribe: () => () => {},
          },
        }),
      },
    }
    rerender(<CostPill {...propsOf('session-cache')} nowMs={base + 5 * 60_000} modelDirectory={modelDirectory} />)
    expect(pill.querySelector('[data-cache-state="miss"]')).not.toBeNull()
    expect(pill.getAttribute('aria-label')).toContain('下条将丢失缓存')
    const detBanner = dialog.querySelector('[data-cache-banner="miss"]')
    expect(detBanner?.getAttribute('data-cache-tier')).toBe('deterministic')
    expect(detBanner?.textContent).toContain('下条将丢失缓存')
    expect(detBanner?.textContent).toContain('已切模型/渠道')
  })

  it('recognizes archived side conversations (including failure-only billed attempts) via decoded server detail', async () => {
    const parentOnlyById = {
      'session-a': { id: 'session-a', displayTitle: 'Parent', parentId: undefined, blank: false, running: false, updatedAt: 1 },
    } as unknown as SessionListState['byId']

    const archivedTreeSummary = {
      ...TREE_SUMMARY,
      sessionIds: ['session-a', 'side-archived'],
      totalCost: 7.42,
    }
    const archivedSideDetail = {
      ...TREE_DETAIL,
      sessionIds: ['session-a', 'side-archived'],
      totalCost: 7.42,
      sideConversations: [{ id: 'side-archived', title: 'Archived side' }],
      children: {
        'side-archived': {
          total: { requests: 0, failures: 1, inputTokens: 10_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          totalCost: 0.42,
          unpricedModels: [],
        },
      },
    }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      const fields = url.searchParams.get('fields') ?? 'full'
      const tree = url.searchParams.get('scope') === 'subtree'
      const body = fields === 'session' ? archivedSideDetail : tree ? archivedTreeSummary : SELF_SUMMARY
      return new Response(JSON.stringify(body), { status: 200 })
    }))

    render(<CostPill {...propsOf('session-a', parentOnlyById)} />)
    const pill = await screen.findByRole('button')
    fireEvent.click(pill)
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => {
      expect(dialog.textContent).toContain('侧边对话 ×1')
      expect(dialog.textContent).toContain('0.42￥')
    })
    expect(dialog.textContent).toContain('7.00￥')
  })

  it('refreshes elapsed idle copy when reopening the panel after missFromMs has passed on non-peak models', async () => {
    const base = Date.UTC(2026, 4, 1, 10, 0, 0)
    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(base + 30 * 60_000)
    try {
      const chipWithCache = {
        ...SELF_SUMMARY,
        cacheSurvival: {
          anchor: {
            provider: 'magpie',
            model: 'MiniMax-M4',
            requestModel: 'MiniMax-M4',
            endedAt: base,
            promptTokens: 8000,
          },
          survival: {
            kind: 'fitted' as const,
            tier: 'provider-model' as const,
            window: { missFromMs: 28 * 60_000 },
            meta: { sampleCount: 52, hitCount: 50, missCount: 2, expiredMissCount: 2, strategy: 'weighted-pava-miss-v3' },
          },
        },
      }
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), 'http://localhost')
        const fields = url.searchParams.get('fields') ?? 'full'
        const body = fields === 'session' ? TREE_DETAIL : chipWithCache
        return new Response(JSON.stringify(body), { status: 200 })
      }))

      render(<CostPill {...propsOf('session-idle-refresh')} />)
      const pill = await screen.findByRole('button')
      expect(pill.querySelector('[data-cache-state="miss"]')?.textContent).toContain('无缓存')

      // Advance wall clock by 2 hours while panel is closed, then open and hover `?`
      dateNowSpy.mockReturnValue(base + 150 * 60_000)
      fireEvent.click(pill)
      const dialog = await screen.findByRole('dialog')
      const hintBtn = dialog.querySelector('[data-cache-banner="miss"] button')
      expect(hintBtn).not.toBeNull()
      fireEvent.mouseEnter(hintBtn!)
      await waitFor(() => {
        expect(screen.getByRole('tooltip').textContent).toContain('已静默 2h 30m')
      })
    } finally {
      dateNowSpy.mockRestore()
    }
  })
})
