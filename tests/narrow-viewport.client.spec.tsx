// @vitest-environment jsdom
/**
 * Narrow-viewport (`<= 390px`) regression tests covering:
 * 1. `useDropdownClamp` + `DateRangePicker` / `MenuSelect` / `ExportMenu`
 *    horizontal clamping inside 360px viewports and reset on close;
 * 2. `RequestPool` delegating table floor width via `--pool-min-w` rather
 *    than inline `minWidth`;
 * 3. `ContextHealthCard` trigger-line label edge alignment modifiers
 *    (`triggerLabelStart` / centered / `triggerLabelEnd`);
 * 4. `TrendChart` tooltip horizontal clamping inside a 275px stage;
 * 5. CSS Module source contracts for `OverviewBoard`, `PricingOverviewDialog`,
 *    `UsageView`, `ContextHealthCard`, and `BudgetBar`.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { useRef } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { transform } from 'lightningcss'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { ContextHealthCard } from '../src/client/ContextHealthCard.tsx'
import healthStyles from '../src/client/ContextHealthCard.module.css'
import { DateRangePicker } from '../src/client/DateRangePicker.tsx'
import { ExportMenu } from '../src/client/ExportMenu.tsx'
import { MenuSelect } from '../src/client/MenuSelect.tsx'
import { RequestPoolSections } from '../src/client/RequestPool.tsx'
import { TrendChart } from '../src/client/TrendChart.tsx'
import { zh } from '../src/client/locales.ts'
import { useDropdownClamp } from '../src/client/use-dropdown-clamp.ts'
import type { SessionContextHealthSnapshot, SessionRequestDetails, UsageDayRow } from '../src/wire.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => {
  const { cloneElement, useState } = await import('react')
  return {
    Tooltip: ({ label, disabled, children }: {
      label: string
      disabled?: boolean
      children: React.ReactElement<{ onMouseEnter?: () => void; onMouseLeave?: () => void }>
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

const t = ((key: string, params?: Record<string, unknown>): string => {
  const text = (zh as Record<string, string>)[key] ?? key
  return text.replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
}) as TranslateNS<'token-usage'>

function makeRect(left: number, width: number, top = 40, height = 200): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  } as DOMRect
}

function setViewportWidth(width: number): () => void {
  const prev = Object.getOwnPropertyDescriptor(window, 'innerWidth')
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  })
  return () => {
    if (prev !== undefined) {
      Object.defineProperty(window, 'innerWidth', prev)
    } else {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: 1024,
      })
    }
  }
}

function readClientCss(filename: string): string {
  return readFileSync(resolve(import.meta.dirname, '..', 'src', 'client', filename), 'utf8')
}

/**
 * Extract container names defined via `container-name:` or `container:` and
 * named `@container <name>` queries from a compiled CSS Module stylesheet.
 * Because CSS Modules hash container names per file, any named `@container`
 * query whose hashed name is not defined in the same stylesheet silently fails
 * to match at runtime.
 */
function inspectCompiledContainerNames(compiledCss: string): {
  defined: Set<string>
  queried: string[]
} {
  const defined = new Set<string>()
  for (const match of compiledCss.matchAll(/\bcontainer-name\s*:\s*([^;{}]+)/g)) {
    for (const token of match[1]!.trim().split(/[\s,]+/)) {
      if (token !== '' && token !== 'none') defined.add(token)
    }
  }
  for (const match of compiledCss.matchAll(/\bcontainer\s*:\s*([^/;{}]+)\//g)) {
    for (const token of match[1]!.trim().split(/[\s,]+/)) {
      if (token !== '' && token !== 'none') defined.add(token)
    }
  }
  const queried: string[] = []
  for (const match of compiledCss.matchAll(/@container\s+([^\s{(]+)/g)) {
    const token = match[1]!
    if (token !== 'not' && !token.includes('(')) queried.push(token)
  }
  return { defined, queried }
}

function makeHealthSnapshot(triggerRatio: number): SessionContextHealthSnapshot {
  const contextWindow = 100_000
  return {
    sessionId: 'narrow-test',
    computedAt: 1_700_000_000_000,
    lastSeq: 10,
    isStreamingStale: false,
    currency: 'CNY',
    pricingReliable: true,
    level: 'ok',
    materialityGateApplied: false,
    triggerReason: 'healthy',
    composition: {
      source: 'official-projection',
      contextWindow,
      activeTokens: 10_000,
      compactionTriggerTokens: Math.round(contextWindow * triggerRatio),
      compactionHeadroomTokens: 5_000,
      outputReserveTokens: 5_000,
      buckets: {
        systemAndToolsDefTokens: 2_000,
        conversationAndInjectedTokens: 4_000,
        activeReasoningTokens: 1_000,
        toolCallsAndResultsTokens: 3_000,
      },
    },
    avoidableWaste: {
      total: 0,
      shareOfSessionCost: 0,
      cacheWasteCost: 0,
      staleDragCost: 0,
      failedRetryCost: 0,
    },
    economics: {
      turnFloorCost: 0.01,
      tokensToTrigger: 50_000,
      estimatedTurnsToTrigger: 10,
      breakEvenTurns: null,
      breakEvenBreakdown: null,
    },
    axes: {
      locality: { level: 'ok', steadyTurnCount: 4, recentAvgPrefixRetention: 0.98, cacheWasteCost: 0 },
      rot: { level: 'ok', graceTurnsTau: 3, staleCount: 0, staleTokens: 0, rotRatio: 0, staleTaxRatio: 0, staleDragCost: 0, topStaleItems: [] },
      pressure: { level: 'ok', effectivePressure: 0.2, latestCompactionPageFaults: 0 },
    },
    compactionRois: [],
  }
}

describe('narrow viewport (<= 390px) clamping & layout', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    while (cleanups.length > 0) cleanups.pop()?.()
  })

  it('useDropdownClamp clamps overflowing panels to [8, innerWidth - 8] and resets to 0 when closed', () => {
    cleanups.push(setViewportWidth(360))

    let naturalLeft = 180
    let panelWidth = 266

    function Harness({ open }: { open: boolean }) {
      const ref = useRef<HTMLDivElement>(null)
      const shiftX = useDropdownClamp(open, ref)
      return (
        <div>
          <span data-testid="shift">{shiftX}</span>
          {open ? <div ref={ref} data-testid="panel" style={{ transform: shiftX !== 0 ? `translateX(${shiftX}px)` : undefined }} /> : null}
        </div>
      )
    }

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset['testid'] !== 'panel') return makeRect(0, 0, 0, 0)
      const match = /translateX\((-?\d+(?:\.\d+)?)px\)/.exec(this.style.transform)
      const applied = match !== null ? Number(match[1]) : 0
      return makeRect(naturalLeft + applied, panelWidth)
    })

    const { rerender } = render(<Harness open={true} />)
    // Natural right = 180 + 266 = 446 > 352 -> shift = 352 - 446 = -94 (left becomes 86 >= 8).
    expect(screen.getByTestId('shift').textContent).toBe('-94')

    // Resize updates from natural coordinates without oscillating.
    naturalLeft = -24
    panelWidth = 200
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    // Natural left = -24 < 8 -> shift = +32 (right becomes 208 <= 352).
    expect(screen.getByTestId('shift').textContent).toBe('32')

    // Closing resets shiftX to 0.
    rerender(<Harness open={false} />)
    expect(screen.getByTestId('shift').textContent).toBe('0')
  })

  it('clamps DateRangePicker, MenuSelect, and ExportMenu panels inside a 360px viewport', () => {
    cleanups.push(setViewportWidth(360))

    const rectByRole: Record<string, DOMRect> = {
      dialog: makeRect(170, 266),   // right = 436 -> shift -84 (352 - 436)
      listbox: makeRect(190, 240),  // right = 430 -> shift -78 (352 - 430)
      menu: makeRect(-30, 196),     // left = -30  -> shift +38 (8 - (-30))
    }

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const role = this.getAttribute('role')
      const base = role !== null ? rectByRole[role] : undefined
      if (base === undefined) return makeRect(0, 0, 0, 0)
      const match = /translateX\((-?\d+(?:\.\d+)?)px\)/.exec(this.style.transform)
      const applied = match !== null ? Number(match[1]) : 0
      return makeRect(base.left + applied, base.width, base.top, base.height)
    })

    render(
      <>
        <DateRangePicker from="" to="" onChange={vi.fn()} t={t} />
        <MenuSelect
          value="all"
          options={[{ value: 'all', label: '全部' }, { value: 'a', label: 'A' }]}
          ariaLabel="时间范围"
          onChange={vi.fn()}
        />
        <ExportMenu from="" to="" project="" model="" onOpenShare={vi.fn()} onError={vi.fn()} t={t} />
      </>,
    )

    fireEvent.click(screen.getByRole('button', { name: t('filter.dateRange') }))
    expect(screen.getByRole('dialog').style.transform).toBe('translateX(-84px)')

    fireEvent.click(screen.getByRole('button', { name: '时间范围' }))
    expect(screen.getByRole('listbox').style.transform).toBe('translateX(-78px)')

    fireEvent.click(screen.getByRole('button', { name: t('export.button') }))
    expect(screen.getByRole('menu').style.transform).toBe('translateX(38px)')
  })

  it('RequestPool passes table floor width through --pool-min-w instead of inline minWidth', () => {
    const details: SessionRequestDetails = {
      limit: 20,
      asOf: 1_700_000_020_000,
      activeCount: 0,
      liveCapability: 'lifecycle',
      items: [
        {
          id: 'req-latest',
          sessionId: 'root',
          state: 'completed',
          kind: 'request',
          requestedModel: 'deepseek-chat',
          orderAt: 1_700_000_015_000,
          orderBasis: 'record',
          inputTokens: 1_000,
          outputTokens: 200,
          cacheReadTokens: 4_000,
          cost: 0.01,
          pricingStatus: 'priced',
          cache: { rate: 0.8, eligibility: 'eligible', band: 'normal' },
        },
        {
          id: 'req-prev',
          sessionId: 'root',
          state: 'completed',
          kind: 'request',
          requestedModel: 'deepseek-chat',
          orderAt: 1_700_000_010_000,
          orderBasis: 'record',
          inputTokens: 900,
          outputTokens: 150,
          cacheReadTokens: 3_000,
          cost: 0.008,
          pricingStatus: 'priced',
          cache: { rate: 0.77, eligibility: 'eligible', band: 'normal' },
        },
      ],
    }

    const { container } = render(
      <RequestPoolSections details={details} focusId="root" view={{ symbol: '¥', rate: 1 }} t={t} />,
    )
    const table = container.querySelector('table')
    expect(table).not.toBeNull()
    expect(table!.style.minWidth).toBe('')
    expect(table!.style.getPropertyValue('--pool-min-w')).toMatch(/^\d+px$/)
  })

  it('ContextHealthCard applies left, centered, and right alignment classes to triggerLabel by percentage', () => {
    const { container, rerender } = render(
      <ContextHealthCard snapshot={makeHealthSnapshot(0.15)} hasRequests={true} isTreeScope={false} expandSignal={0} t={t} />,
    )
    const triggerBtn = () => container.querySelector(`.${healthStyles['triggerLabel']!}`) as HTMLButtonElement
    expect(triggerBtn().classList.contains(healthStyles['triggerLabelStart']!)).toBe(true)
    expect(triggerBtn().classList.contains(healthStyles['triggerLabelEnd']!)).toBe(false)

    rerender(
      <ContextHealthCard snapshot={makeHealthSnapshot(0.5)} hasRequests={true} isTreeScope={false} expandSignal={0} t={t} />,
    )
    expect(triggerBtn().classList.contains(healthStyles['triggerLabelStart']!)).toBe(false)
    expect(triggerBtn().classList.contains(healthStyles['triggerLabelEnd']!)).toBe(false)

    rerender(
      <ContextHealthCard snapshot={makeHealthSnapshot(0.85)} hasRequests={true} isTreeScope={false} expandSignal={0} t={t} />,
    )
    expect(triggerBtn().classList.contains(healthStyles['triggerLabelStart']!)).toBe(false)
    expect(triggerBtn().classList.contains(healthStyles['triggerLabelEnd']!)).toBe(true)
  })

  it('TrendChart clamps hover tooltip left inside a 275px narrow stage', async () => {
    const originalRO = globalThis.ResizeObserver
    let observerCallback: ResizeObserverCallback | null = null
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) { observerCallback = cb }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver

    try {
      const rows: UsageDayRow[] = [
        {
          day: '2026-04-01',
          cost: 0.1,
          totals: { requests: 1, inputTokens: 100, outputTokens: 50, cacheReadTokens: 200, cacheWriteTokens: 0, failures: 0, compactions: 0 },
        },
        {
          day: '2026-04-02',
          cost: 0.2,
          totals: { requests: 2, inputTokens: 200, outputTokens: 80, cacheReadTokens: 300, cacheWriteTokens: 0, failures: 0, compactions: 0 },
        },
      ]

      const chartWidth = 275
      const { container } = render(<TrendChart rows={rows} t={t} />)
      act(() => {
        observerCallback?.([{ contentRect: { width: chartWidth } } as ResizeObserverEntry], {} as ResizeObserver)
      })
      await waitFor(() => {
        expect(container.querySelector('svg')?.getAttribute('viewBox')).toBe(`0 0 ${chartWidth} 190`)
      })

      const hits = container.querySelectorAll('rect[role="button"]')
      const effectiveTipWidth = Math.min(260, chartWidth - 8)
      for (const idx of [0, hits.length - 1]) {
        fireEvent.mouseEnter(hits[idx]!)
        const tip = container.querySelector('[data-trend-tooltip="true"]') as HTMLElement | null
        expect(tip).not.toBeNull()
        const left = Number.parseFloat(tip!.style.left)
        expect(left).toBeGreaterThanOrEqual(4)
        expect(left + effectiveTipWidth).toBeLessThanOrEqual(chartWidth - 4)
      }
    } finally {
      globalThis.ResizeObserver = originalRO
    }
  })

  it('enforces narrow-viewport CSS Module rules and valid syntax across modified stylesheets', () => {
    const cssFiles = [
      'DateRangePicker.module.css',
      'MenuSelect.module.css',
      'ExportMenu.module.css',
      'PricingOverviewDialog.module.css',
      'PricingDialog.module.css',
      'CostPill.module.css',
      'TrendChart.module.css',
      'UsagePanelPage.module.css',
      'OverviewBoard.module.css',
      'TokenUsageSection.module.css',
      'UsageView.module.css',
      'ContextHealthCard.module.css',
      'GlobalContextHealthPanel.module.css',
      'UsageRows.module.css',
      'OverheadRows.module.css',
      'BudgetBar.module.css',
      'TokenUsageCard.module.css',
    ]
    for (const file of cssFiles) {
      const code = readClientCss(file)
      expect(() => transform({ filename: file, code: Buffer.from(code) })).not.toThrow()
    }

    const overviewCss = readClientCss('OverviewBoard.module.css')
    expect(overviewCss).toMatch(/@container\s*\(max-width:\s*600px\)\s*\{[^}]*\.metricGridCompact\b/s)

    const pricingOverviewCss = readClientCss('PricingOverviewDialog.module.css')
    expect(pricingOverviewCss).toMatch(/\.search\s*\{[^}]*box-sizing:\s*border-box;/s)
    expect(pricingOverviewCss).toMatch(/@media\s*\(max-width:\s*520px\)\s*\{[^}]*\.buckets\s*\{[^}]*grid-template-columns:\s*1fr;/s)

    const usageViewCss = readClientCss('UsageView.module.css')
    expect(usageViewCss).toMatch(/\.poolTable\s*\{[^}]*min-width:\s*var\(--pool-min-w,\s*0\);/s)
    expect(usageViewCss).toMatch(/\.subagentsWrap\s*\{[^}]*overflow-x:\s*auto;/s)
    expect(usageViewCss).toContain('@container usage (max-width: 390px)')

    const contextHealthCss = readClientCss('ContextHealthCard.module.css')
    expect(contextHealthCss).toMatch(/\.card\s*\{[^}]*container-type:\s*inline-size;/s)
    expect(contextHealthCss).not.toMatch(/@container\s+[a-zA-Z_-][\w-]*\s*\(/)
    expect(contextHealthCss).toMatch(/@container\s*\(max-width:\s*820px\)\s*\{[\s\S]*?\.kpiGrid[\s\S]*?grid-template-columns:\s*1fr;/s)
    expect(contextHealthCss).toMatch(/@container\s*\(max-width:\s*480px\)\s*\{[^}]*\.roiRow td\s*\{[^}]*grid-column:\s*1\s*\/\s*-1;/s)
    expect(contextHealthCss).toMatch(/@container\s*\(max-width:\s*390px\)\s*\{[\s\S]*?\.bdMiniBar\s*\{[^}]*display:\s*none;/s)

    const costPillCss = readClientCss('CostPill.module.css')
    expect(costPillCss).toMatch(/\.root\s*\{[^}]*flex:\s*0\s+1\s+auto;[^}]*min-width:\s*0;/s)
    expect(costPillCss).toMatch(/\.pill\s*\{[^}]*max-width:\s*100%;[^}]*min-width:\s*0;/s)
    expect(costPillCss).toMatch(/\.cost\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/s)
    expect(costPillCss).toMatch(/\.panel\s*\{[^}]*width:\s*max-content;[^}]*max-width:\s*calc\(100vw - 32px\);/s)
    expect(costPillCss).toMatch(/\.modelName\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s)
    expect(costPillCss).toMatch(/\.requests\s*\{[^}]*flex:\s*none;[^}]*white-space:\s*nowrap;/s)
    expect(costPillCss).toMatch(/@media\s*\(max-width:\s*480px\)\s*\{[\s\S]*?\.peakLabel\s*\{[^}]*display:\s*none;/s)

    const budgetBarCss = readClientCss('BudgetBar.module.css')
    expect(budgetBarCss).toMatch(/@container\s*\(max-width:\s*440px\)\s*\{[\s\S]*?\.divider\s*\{[^}]*display:\s*none;/s)
  })

  it('compiles every client CSS Module without dangling cross-file named @container queries', () => {
    const clientDir = resolve(import.meta.dirname, '..', 'src', 'client')
    const moduleCssFiles = readdirSync(clientDir).filter(name => name.endsWith('.module.css'))
    expect(moduleCssFiles.length).toBeGreaterThan(0)

    const compiledByFile = new Map<string, string>()
    for (const file of moduleCssFiles) {
      const absPath = resolve(clientDir, file)
      const { code } = transform({
        filename: absPath,
        code: readFileSync(absPath),
        cssModules: { pattern: '[hash]_[local]' },
        minify: true,
      })
      const compiledCss = code.toString()
      compiledByFile.set(file, compiledCss)

      const { defined, queried } = inspectCompiledContainerNames(compiledCss)
      for (const name of queried) {
        expect(
          defined.has(name),
          `${file} queries compiled container "${name}" which is not defined in the same CSS Module (cross-file named @container breaks under CSS Modules hashing)`,
        ).toBe(true)
      }
    }

    const compiledHealth = compiledByFile.get('ContextHealthCard.module.css')!
    expect(compiledHealth).toContain('container-type:inline-size')
    expect(compiledHealth).toContain('@container (width<=820px)')
    expect(compiledHealth).toContain('@container (width<=480px)')
    expect(compiledHealth).toContain('@container (width<=390px)')

    const compiledCostPill = compiledByFile.get('CostPill.module.css')!
    expect(compiledCostPill).toContain('text-overflow:ellipsis')
    expect(compiledCostPill).toMatch(/@media \(width<=480px\)\{(?:[^{}]|\{[^{}]*\})*peakLabel\{display:none\}/)
  })

  it('keeps scroll-path GPU budgets clean: no surface box-shadow transition, opaque scroller, containment, and no chart/peak backdrop-filter', () => {
    const surfaceCss = readClientCss('surface.module.css')
    expect(surfaceCss).not.toMatch(/transition:[^;]*box-shadow/)
    expect(surfaceCss).not.toMatch(/\.surface:hover\s*\{[^}]*box-shadow:/s)

    const usageViewCss = readClientCss('UsageView.module.css')
    expect(usageViewCss).toMatch(/\.root\s*\{[^}]*background:\s*var\(--dsw-alias-bg-base\);/s)
    expect(usageViewCss).toMatch(/\.trendPanel\s*\{[^}]*contain:\s*layout style;/s)
    expect(usageViewCss).toMatch(/\.poolSection\s*\{[^}]*contain:\s*layout style;/s)

    const trendCss = readClientCss('TrendChart.module.css')
    expect(trendCss).not.toContain('backdrop-filter')

    const statCardCss = readClientCss('StatCard.module.css')
    expect(statCardCss).not.toContain('backdrop-filter')

    const sectionCss = readClientCss('TokenUsageSection.module.css')
    expect(sectionCss).toMatch(/@container\s*\(max-width:\s*640px\)\s*\{[\s\S]*?\.filters[\s\S]*?flex-wrap:\s*wrap;/s)

    const usageRowsCss = readClientCss('UsageRows.module.css')
    expect(usageRowsCss).toMatch(/\.rowWithSwitch\s*\{[\s\S]*?flex-wrap:\s*wrap;/s)
    expect(usageRowsCss).toMatch(/\.searchInput\s*\{[\s\S]*?min-width:\s*0;/s)
  })
})
