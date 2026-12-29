// @vitest-environment jsdom
/**
 * Client DOM, interaction, and theme tests for Plan A TrendChart.
 * Verifies interval stacked bars, cost metric amber bars, cumulative
 * light/dark adaptive area gradients, rich HTML hover tooltip, average
 * reference line, baseline failure/compaction markers, bucket filtering,
 * model highlight dimming, and multi-day bar click drill-down.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { TrendChart } from '../src/client/TrendChart.tsx'
import { zh } from '../src/client/locales.ts'
import type { DailySlot, RequestPoint, UsageDayRow } from '../src/wire.ts'

const t = ((key: string, vars?: Record<string, string>): string => {
  let text = (zh as Record<string, string>)[key] ?? key
  if (vars !== undefined) {
    for (const [name, value] of Object.entries(vars)) text = text.replace(`{${name}}`, value)
  }
  return text
}) as TranslateNS<'token-usage'>

const SAMPLE_ROWS: UsageDayRow[] = [
  {
    day: '2026-03-01',
    cost: 0.12,
    totals: {
      requests: 2,
      inputTokens: 100,
      outputTokens: 200,
      cacheReadTokens: 50,
      cacheWriteTokens: 0,
      failures: 1,
      compactions: 0,
    },
  },
  {
    day: '2026-03-02',
    cost: 0.34,
    totals: {
      requests: 4,
      inputTokens: 300,
      outputTokens: 400,
      cacheReadTokens: 100,
      cacheWriteTokens: 50,
      failures: 0,
      compactions: 1,
    },
  },
]

describe('TrendChart Plan A Rendering & Theme Adaptations', () => {
  afterEach(() => {
    cleanup()
    document.documentElement.style.removeProperty('color-scheme')
  })

  it('renders interval mode as stacked four-bucket bars with average line and baseline markers', () => {
    document.documentElement.style.colorScheme = 'dark'
    const { container } = render(<TrendChart rows={SAMPLE_ROWS} t={t} />)
    const svg = container.querySelector('svg')
    expect(svg?.getAttribute('data-theme')).toBe('dark')
    expect(svg?.getAttribute('data-chart-mode')).toBe('interval')

    // Day 1 has 3 non-zero buckets (input, output, cacheRead); Day 2 has all 4.
    const groups = container.querySelectorAll('[data-bar-index]')
    expect(groups).toHaveLength(2)
    expect(groups[0]?.querySelectorAll('[data-bucket-seg]')).toHaveLength(3)
    expect(groups[1]?.querySelectorAll('[data-bucket-seg]')).toHaveLength(4)

    // Non-zero average line and baseline event markers (1 failure, 1 compaction).
    expect(container.querySelector('[data-average-line="true"]')).not.toBeNull()
    expect(container.querySelectorAll('[data-marker="failure"]')).toHaveLength(1)
    expect(container.querySelectorAll('[data-marker="compaction"]')).toHaveLength(1)
  })

  it('clips every interval bar group to a whole-column rounded outline, even when the top bucket is thin', () => {
    document.documentElement.style.colorScheme = 'dark'
    const thinCapRows: UsageDayRow[] = [
      {
        day: '2026-06-01',
        totals: {
          requests: 1,
          inputTokens: 1000,
          outputTokens: 50,
          cacheReadTokens: 101000,
          cacheWriteTokens: 0,
          failures: 0,
          compactions: 0,
        },
      },
      {
        day: '2026-06-02',
        totals: {
          requests: 1,
          inputTokens: 1200,
          outputTokens: 30,
          cacheReadTokens: 120000,
          cacheWriteTokens: 0,
          failures: 0,
          compactions: 0,
        },
      },
    ]
    const { container } = render(<TrendChart rows={thinCapRows} t={t} />)
    const groups = Array.from(container.querySelectorAll('[data-bars="true"] > g[data-bar-index]'))
    expect(groups).toHaveLength(2)

    const clips = Array.from(container.querySelectorAll('defs[data-bar-clips="true"] clipPath'))
    expect(clips).toHaveLength(2)
    for (const [index, group] of groups.entries()) {
      const id = clips[index]!.getAttribute('id')
      expect(id).toBeTruthy()
      expect(group.getAttribute('clip-path')).toBe(`url(#${id})`)
      const outline = clips[index]!.querySelector('path')?.getAttribute('d') ?? ''
      expect(outline).toMatch(/^M.*H.*Q.*V.*Z$/)
      const arc = /^M[\d.]+,([\d.]+) H[\d.]+ Q[\d.]+,([\d.]+) [\d.]+,([\d.]+) /.exec(outline)
      expect(arc).not.toBeNull()
      // The top corner arc spans a full 3px vertically even though the top bucket is thin.
      expect(Number(arc![3]) - Number(arc![1])).toBeCloseTo(3, 1)
    }
  })

  it('renders cumulative mode with adaptive dark/light monotone spline gradients', async () => {
    document.documentElement.style.colorScheme = 'dark'
    const { container } = render(<TrendChart rows={SAMPLE_ROWS} mode="cumulative" t={t} />)
    const svg = container.querySelector('svg')
    expect(svg?.getAttribute('data-theme')).toBe('dark')
    expect(svg?.getAttribute('data-chart-mode')).toBe('cumulative')

    // Four-bucket stacked monotone area: all 4 buckets have non-zero totals across the series + endpoint anchor.
    expect(container.querySelectorAll('[data-cumulative-band]')).toHaveLength(4)
    expect(container.querySelectorAll('[data-cumulative-stroke]')).toHaveLength(4)
    expect(container.querySelector('[data-end-anchor="true"]')).not.toBeNull()
    expect(container.querySelector('[data-cumulative-right="true"]')).toBeNull()

    const firstBandStop = () => container.querySelector('linearGradient[id$="-cacheReadTokens"] stop')
    expect(firstBandStop()?.getAttribute('stop-opacity')).toBe('0.34')

    // Hovering splits the cumulative area into bright left / dimmed right and lights non-zero layer dots.
    const hits = container.querySelectorAll('rect[role="button"]')
    fireEvent.mouseEnter(hits[0]!)
    expect(container.querySelector('[data-cumulative-right="true"]')).not.toBeNull()
    expect(container.querySelectorAll('[data-cumulative-dot]')).toHaveLength(3)
    expect(container.querySelector('[data-end-anchor="true"]')).toBeNull()

    fireEvent.mouseEnter(hits[1]!)
    expect(container.querySelectorAll('[data-cumulative-dot]')).toHaveLength(4)

    // Shell triggers theme switch to light: stacked band wash softens from 0.34 to 0.25.
    document.documentElement.style.colorScheme = 'light'
    await waitFor(() => {
      expect(svg?.getAttribute('data-theme')).toBe('light')
      expect(firstBandStop()?.getAttribute('stop-opacity')).toBe('0.25')
    })
  })

  it('folds interval request-sequence bars on narrow containers while keeping cumulative mode un-folded', async () => {
    let observerCallback: ResizeObserverCallback | null = null
    const originalRO = globalThis.ResizeObserver
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) { observerCallback = cb }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver
    try {
      const seq: RequestPoint[] = Array.from({ length: 60 }, (_, i) => ({
        time: 1_700_000_000_000 + i * 1_000,
        tokens: 100,
        inputTokens: 20,
        outputTokens: 10,
        cacheReadTokens: 70,
        cacheWriteTokens: 0,
      }))
      const { container, rerender } = render(<TrendChart rows={[]} sequence={seq} t={t} />)
      // Default 800px viewBox accommodates all 60 requests 1:1.
      expect(container.querySelectorAll('[data-bar-index]')).toHaveLength(60)

      // Shrink container to 340px -> interval mode re-folds into <= 24 comfortable bars.
      act(() => {
        observerCallback?.([{ contentRect: { width: 340 } } as ResizeObserverEntry], {} as ResizeObserver)
      })
      await waitFor(() => {
        const narrowBars = container.querySelectorAll('[data-bar-index]')
        expect(narrowBars.length).toBeGreaterThanOrEqual(8)
        expect(narrowBars.length).toBeLessThanOrEqual(24)
      })

      // Cumulative mode at the same narrow width retains full 60-point resolution.
      rerender(<TrendChart rows={[]} sequence={seq} mode="cumulative" t={t} />)
      expect(container.querySelectorAll('rect[role="button"]')).toHaveLength(60)
      expect(container.querySelectorAll('[data-cumulative-band]')).toHaveLength(3)
    } finally {
      globalThis.ResizeObserver = originalRO
    }
  })

  it('switches to single amber cost bars and shows rich HTML tooltip on hover', () => {
    const onDayClick = vi.fn()
    const { container } = render(
      <TrendChart rows={SAMPLE_ROWS} metric="cost" onDayClick={onDayClick} t={t} />,
    )
    const groups = container.querySelectorAll('[data-bar-index]')
    expect(groups[0]?.querySelectorAll('[data-bucket-seg="total"]')).toHaveLength(1)

    const hits = container.querySelectorAll('rect[role="button"]')
    expect(hits).toHaveLength(2)
    fireEvent.mouseEnter(hits[1]!)

    const tip = screen.getByRole('tooltip')
    expect(tip.textContent).toContain('2026-03-02')
    expect(tip.textContent).toContain('包含 1 次上下文压缩')
    expect(tip.textContent).toContain(zh['chart.tooltip.drillHint'])

    fireEvent.click(hits[1]!)
    expect(onDayClick).toHaveBeenCalledWith('2026-03-02')
  })

  it('filters hidden buckets and dims non-matching bars when highlightModel is active', () => {
    const seq: RequestPoint[] = [
      { time: 1_700_000_000_000, tokens: 150, inputTokens: 50, outputTokens: 20, cacheReadTokens: 80, cacheWriteTokens: 0, models: ['deepseek-reasoner'] },
      { time: 1_700_000_005_000, tokens: 120, inputTokens: 40, outputTokens: 10, cacheReadTokens: 70, cacheWriteTokens: 0, models: ['deepseek-chat'] },
    ]
    const { container } = render(
      <TrendChart
        rows={[]}
        sequence={seq}
        hiddenBuckets={new Set(['cacheReadTokens'])}
        highlightModel="deepseek-reasoner"
        t={t}
      />,
    )
    // cacheRead hidden -> only input + output segments remain per bar.
    expect(container.querySelectorAll('[data-bucket-seg="cacheReadTokens"]')).toHaveLength(0)
    expect(container.querySelectorAll('[data-bucket-seg="inputTokens"]')).toHaveLength(2)

    const groups = container.querySelectorAll('[data-bar-index]')
    expect(groups[0]?.getAttribute('data-model-muted')).toBeNull()
    expect(groups[1]?.getAttribute('data-model-muted')).toBe('true')
  })

  it('omits overlapping middle x-axis ticks on skewed cross-day request series', () => {
    const day1 = new Date(2026, 9, 30, 21, 0, 0).getTime()
    const day2 = new Date(2026, 9, 31, 11, 4, 0).getTime()
    const { container } = render(
      <TrendChart
        rows={SAMPLE_ROWS}
        requests={[
          { time: day1, tokens: 100 },
          { time: day1 + 600_000, tokens: 120 },
          { time: day1 + 1_200_000, tokens: 80 },
          { time: day1 + 1_800_000, tokens: 60 },
          { time: day2, tokens: 300 },
        ]}
        t={t}
      />,
    )
    // X-axis ticks live at y = height - 6 (= 184).
    const xTicks = Array.from(container.querySelectorAll('text')).filter(node => node.getAttribute('y') === '184')
    expect(xTicks).toHaveLength(2)
    expect(xTicks[0]?.textContent).toBe('10-30 21:00')
    expect(xTicks[1]?.textContent).toBe('10-31 11:00')
  })

  it('renders baseline aux diamond markers with tooltip breakdown and de-emphasizes inline aux bars', () => {
    const mainSeq: RequestPoint[] = [
      {
        time: 1_700_000_000_000,
        tokens: 20_000,
        inputTokens: 3_000,
        outputTokens: 500,
        cacheReadTokens: 16_500,
        cacheWriteTokens: 0,
        auxDetails: [
          { kind: 'session-title', count: 1, tokens: 1_200 },
          { kind: 'auto-review', count: 2, tokens: 18_000 },
        ],
      },
      {
        time: 1_700_000_010_000,
        tokens: 25_000,
        inputTokens: 3_500,
        outputTokens: 600,
        cacheReadTokens: 20_900,
        cacheWriteTokens: 0,
      },
    ]
    const { container, rerender } = render(<TrendChart rows={[]} sequence={mainSeq} t={t} />)
    expect(container.querySelectorAll('[data-marker="aux"]')).toHaveLength(1)
    expect(container.textContent).toContain(zh['chart.legend.aux'])

    fireEvent.mouseEnter(container.querySelectorAll('rect[role="button"]')[0]!)
    const auxTip = container.querySelector('[data-aux-tooltip="true"]')
    expect(auxTip?.textContent).toContain('旁路调用 ×3')
    expect(auxTip?.textContent).toContain('标题生成')
    expect(auxTip?.textContent).toContain('自动审查×2')

    const withAuxSeq: RequestPoint[] = [
      {
        time: 1_700_000_000_000,
        tokens: 1_200,
        inputTokens: 1_100,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        isAux: true,
        auxKind: 'session-title',
        auxDetails: [{ kind: 'session-title', count: 1, tokens: 1_200 }],
      },
      mainSeq[1]!,
    ]
    rerender(<TrendChart rows={[]} sequence={withAuxSeq} t={t} />)
    expect(container.querySelectorAll('[data-aux-bar="true"]')).toHaveLength(1)
    expect(container.querySelectorAll('[data-marker="aux"]')).toHaveLength(0)
    fireEvent.mouseEnter(container.querySelectorAll('rect[role="button"]')[0]!)
    expect(container.querySelector('[data-aux-badge="true"]')?.textContent).toBe('标题生成')
  })

  it('draws peak backdrop bands on weekday 24h charts, omits them on weekends, and splits cost bars into peak/off-peak segments', () => {
    const weekdaySlots = [{
      label: '工作日高峰时段',
      windows: [{ startMinute: 540, endMinute: 720 }, { startMinute: 840, endMinute: 1080 }],
      daysOfWeek: [1, 2, 3, 4, 5],
      rates: { inputPerMillion: 2, outputPerMillion: 8 },
    }]
    // 2026-01-15 is a Thursday; 2026-01-17 is a Saturday.
    const weekdayHours = [
      {
        hour: '2026-01-15T10',
        model: 'deepseek-v4-flash',
        cost: 0.6,
        peakCost: 0.6,
        totals: { requests: 2, inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
      {
        hour: '2026-01-15T20',
        model: 'deepseek-v4-flash',
        cost: 0.3,
        totals: { requests: 1, inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    ]
    const { container, rerender } = render(
      <TrendChart
        rows={[]}
        hours={weekdayHours}
        from="2026-01-15"
        to="2026-01-15"
        metric="cost"
        peakSlots={weekdaySlots}
        t={t}
      />,
    )
    // Two weekday peak bands (morning + afternoon) and split peak/off-peak cost segments.
    expect(container.querySelectorAll('[data-peak-band="true"]').length).toBeGreaterThanOrEqual(1)
    expect(container.querySelector('[data-legend-peak-band="true"]')).not.toBeNull()
    expect(container.querySelector('[data-legend-cost-peak="true"]')).not.toBeNull()
    expect(container.querySelector('[data-legend-cost-offpeak="true"]')).not.toBeNull()
    expect(container.querySelectorAll('[data-bucket-seg="costPeak"]')).toHaveLength(1)
    expect(container.querySelectorAll('[data-bucket-seg="costOffPeak"]')).toHaveLength(1)

    // Mixed peak + off-peak day splits into two stacked segments and shows peak split in tooltip.
    const mixedDays: UsageDayRow[] = [
      {
        day: '2026-01-15',
        cost: 1.0,
        peakCost: 0.6,
        totals: { requests: 3, inputTokens: 2000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
      {
        day: '2026-01-16',
        cost: 0.4,
        totals: { requests: 2, inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    ]
    rerender(<TrendChart rows={mixedDays} metric="cost" t={t} />)
    const day0Bar = container.querySelector('[data-bar-index="0"]')!
    expect(day0Bar.querySelector('[data-bucket-seg="costOffPeak"]')).not.toBeNull()
    expect(day0Bar.querySelector('[data-bucket-seg="costPeak"]')).not.toBeNull()
    fireEvent.mouseEnter(container.querySelectorAll('rect[role="button"]')[0]!)
    expect(container.querySelector('[data-peak-tooltip="true"]')?.textContent).toContain('峰时')
    expect(container.querySelector('[data-peak-tooltip="true"]')?.textContent).toContain('谷时')

    // Saturday 2026-01-17 stays entirely within Beijing weekend across UTC-8..UTC+8
    // (00:00–24:00 CST = Sat BJT; 00:00–24:00 PST = Sat 16:00 – Sun 16:00 BJT),
    // so weekday-only peak slots must draw zero bands in every tested timezone.
    const saturdayHours = [{
      hour: '2026-01-17T10',
      model: 'deepseek-v4-flash',
      cost: 0.3,
      totals: { requests: 1, inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 },
    }]
    rerender(
      <TrendChart
        rows={[]}
        hours={saturdayHours}
        from="2026-01-17"
        to="2026-01-17"
        metric="cost"
        peakSlots={weekdaySlots}
        t={t}
      />,
    )
    expect(container.querySelectorAll('[data-peak-band="true"]')).toHaveLength(0)

    // Multi-day temporal session spanning 4 weekdays (<= 7d) still draws peak bands; >7d hides them.
    const fourDayReqs: RequestPoint[] = [
      { time: Date.UTC(2026, 0, 12, 8, 0), end: Date.UTC(2026, 0, 12, 9, 0), count: 1, tokens: 1000, cost: 0.2, peakCost: 0.2 },
      { time: Date.UTC(2026, 0, 16, 2, 0), end: Date.UTC(2026, 0, 16, 3, 0), count: 1, tokens: 1000, cost: 0.2, peakCost: 0.2 },
    ]
    rerender(<TrendChart rows={[]} requests={fourDayReqs} metric="cost" peakSlots={weekdaySlots} t={t} />)
    expect(container.querySelectorAll('[data-peak-band="true"]').length).toBeGreaterThanOrEqual(4)

    const tenDayReqs: RequestPoint[] = [
      { time: Date.UTC(2026, 0, 12, 8, 0), end: Date.UTC(2026, 0, 12, 9, 0), count: 1, tokens: 1000 },
      { time: Date.UTC(2026, 0, 22, 8, 0), end: Date.UTC(2026, 0, 22, 9, 0), count: 1, tokens: 1000 },
    ]
    rerender(<TrendChart rows={[]} requests={tenDayReqs} peakSlots={weekdaySlots} t={t} />)
    expect(container.querySelectorAll('[data-peak-band="true"]')).toHaveLength(0)

    // Statutory holiday weekday (Thu 2026-10-01) draws zero peak bands when listed in offDays,
    // while regular Thu 2026-10-08 still draws both Beijing peak bands.
    const holidaySlots: DailySlot[] = [{ ...weekdaySlots[0]!, calendar: 'cn-holidays', offDays: ['2026-10-01'] }]
    const nationalDayReqs: RequestPoint[] = [
      { time: Date.UTC(2026, 9, 1, 0, 0), end: Date.UTC(2026, 9, 1, 1, 0), count: 1, tokens: 1000 },
      { time: Date.UTC(2026, 9, 1, 12, 0), end: Date.UTC(2026, 9, 1, 13, 0), count: 1, tokens: 1000 },
    ]
    rerender(<TrendChart rows={[]} requests={nationalDayReqs} peakSlots={holidaySlots} t={t} />)
    expect(container.querySelectorAll('[data-peak-band="true"]')).toHaveLength(0)

    const regularThuReqs: RequestPoint[] = [
      { time: Date.UTC(2026, 9, 8, 0, 0), end: Date.UTC(2026, 9, 8, 1, 0), count: 1, tokens: 1000 },
      { time: Date.UTC(2026, 9, 8, 12, 0), end: Date.UTC(2026, 9, 8, 13, 0), count: 1, tokens: 1000 },
    ]
    rerender(<TrendChart rows={[]} requests={regularThuReqs} peakSlots={holidaySlots} t={t} />)
    expect(container.querySelectorAll('[data-peak-band="true"]')).toHaveLength(2)
  })

  it('locks the rendered svg height to the target height prop across default (190) and session (172) sizes and keeps hover hit-mapping intact', () => {
    const originalRO = globalThis.ResizeObserver
    // Simulate an environment without ResizeObserver and zero jsdom layout width.
    // The chart must fall back to WIDTH=800 while locking svg height to `height`.
    // @ts-expect-error test override for missing ResizeObserver
    globalThis.ResizeObserver = undefined
    try {
      const { container, rerender } = render(<TrendChart rows={SAMPLE_ROWS} t={t} />)
      let svg = container.querySelector('svg')!
      expect(svg.getAttribute('height')).toBe('190')
      expect(svg.style.height).toBe('190px')
      expect(svg.getAttribute('viewBox')).toBe('0 0 800 190')
      expect(container.querySelectorAll('[data-bar-index]')).toHaveLength(2)

      rerender(<TrendChart rows={SAMPLE_ROWS} height={172} t={t} />)
      svg = container.querySelector('svg')!
      expect(svg.getAttribute('height')).toBe('172')
      expect(svg.style.height).toBe('172px')
      expect(svg.getAttribute('viewBox')).toBe('0 0 800 172')

      // Mock real bounding box width (1200px) for mousemove coordinate mapping and tooltip placement.
      vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue({
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: 1200,
        bottom: 172,
        width: 1200,
        height: 172,
        toJSON: () => ({}),
      })
      fireEvent.mouseMove(svg, { clientX: 900, clientY: 80 })
      const tip = screen.getByRole('tooltip')
      expect(tip.textContent).toContain('2026-03-02')
      expect(tip.style.left).toMatch(/px$/)
      expect(tip.style.top).toMatch(/px$/)
    } finally {
      globalThis.ResizeObserver = originalRO
    }
  })

  it('renders four-bucket stacked cost bars, cumulative cost bands, hiddenBuckets filtering, and keeps peak bands & tooltip split while dropping costPeak/costOffPeak legends', () => {
    const weekdaySlots: DailySlot[] = [{
      label: '工作日高峰时段',
      windows: [{ startMinute: 540, endMinute: 720 }],
      daysOfWeek: [1, 2, 3, 4, 5],
      rates: { inputPerMillion: 2, outputPerMillion: 8 },
    }]
    const costHours = [
      {
        hour: '2026-01-15T10',
        model: 'deepseek-v4-flash',
        cost: 1.0,
        inputCost: 0.2,
        outputCost: 0.5,
        cacheReadCost: 0.2,
        cacheWriteCost: 0.1,
        peakCost: 0.6,
        totals: { requests: 2, inputTokens: 100_000, outputTokens: 60_000, cacheReadTokens: 400_000, cacheWriteTokens: 50_000 },
      },
      {
        hour: '2026-01-15T20',
        model: 'deepseek-v4-flash',
        cost: 0.5,
        inputCost: 0.1,
        outputCost: 0.3,
        cacheReadCost: 0.1,
        cacheWriteCost: 0,
        totals: { requests: 1, inputTokens: 100_000, outputTokens: 60_000, cacheReadTokens: 400_000, cacheWriteTokens: 0 },
      },
    ]
    const onActiveChange = vi.fn()
    const { container, rerender } = render(
      <TrendChart
        rows={[]}
        hours={costHours}
        from="2026-01-15"
        to="2026-01-15"
        metric="cost"
        peakSlots={weekdaySlots}
        onActiveChange={onActiveChange}
        t={t}
      />,
    )

    // Four-bucket cost bars render and peak/off-peak bar legend retires while peak backdrop bands stay.
    expect(container.querySelectorAll('[data-bucket-seg="inputTokens"]').length).toBeGreaterThanOrEqual(2)
    expect(container.querySelectorAll('[data-bucket-seg="outputTokens"]').length).toBeGreaterThanOrEqual(2)
    expect(container.querySelectorAll('[data-bucket-seg="cacheReadTokens"]').length).toBeGreaterThanOrEqual(2)
    expect(container.querySelectorAll('[data-bucket-seg="cacheWriteTokens"]')).toHaveLength(1)
    expect(container.querySelectorAll('[data-bucket-seg="costPeak"]')).toHaveLength(0)
    expect(container.querySelector('[data-legend-cost-peak="true"]')).toBeNull()
    expect(container.querySelector('[data-legend-cost-offpeak="true"]')).toBeNull()
    expect(container.querySelectorAll('[data-peak-band="true"]').length).toBeGreaterThanOrEqual(1)
    expect(container.querySelector('[data-legend-peak-band="true"]')).not.toBeNull()

    // Filtering out outputTokens removes its segment and updates tooltip breakdown, total, and peak split.
    rerender(
      <TrendChart
        rows={[]}
        hours={costHours}
        from="2026-01-15"
        to="2026-01-15"
        metric="cost"
        hiddenBuckets={new Set(['outputTokens'])}
        peakSlots={weekdaySlots}
        onActiveChange={onActiveChange}
        t={t}
      />,
    )
    expect(container.querySelectorAll('[data-bucket-seg="outputTokens"]')).toHaveLength(0)
    const hits = container.querySelectorAll('rect[role="button"]')
    fireEvent.mouseEnter(hits[10]!) // 10:00 hour
    const tip = screen.getByRole('tooltip')
    expect(tip.textContent).toContain('0.20￥')
    expect(tip.textContent).toContain('20%')
    expect(tip.textContent).toContain('0.50￥') // effective filtered total (1.0 - 0.5)
    expect(tip.querySelectorAll('[class*="tipRowHidden"]')).toHaveLength(1)
    expect(container.querySelector('[data-peak-tooltip="true"]')?.textContent).toContain('峰时')

    // Cumulative cost mode renders stacked four-bucket bands and active layer dots.
    fireEvent.mouseLeave(container.querySelector('svg')!)
    rerender(
      <TrendChart
        rows={[]}
        hours={costHours}
        from="2026-01-15"
        to="2026-01-15"
        mode="cumulative"
        metric="cost"
        hiddenBuckets={new Set(['cacheWriteTokens'])}
        t={t}
      />,
    )
    expect(container.querySelectorAll('[data-cumulative-band]')).toHaveLength(3)
    expect(container.querySelectorAll('[data-cumulative-stroke]')).toHaveLength(3)
    fireEvent.mouseEnter(container.querySelectorAll('rect[role="button"]')[10]!)
    expect(container.querySelectorAll('[data-cumulative-dot]')).toHaveLength(3)
  })

  it('keeps y-axis left margin, grid x-bounds, and bar x-positions fixed when toggling tokens and cost', () => {
    const hours = [
      {
        hour: '2026-01-15T10',
        model: 'deepseek-v4-flash',
        cost: 0.3,
        inputCost: 0.05,
        outputCost: 0.15,
        cacheReadCost: 0.1,
        cacheWriteCost: 0,
        totals: { requests: 2, inputTokens: 100_000, outputTokens: 60_000, cacheReadTokens: 400_000, cacheWriteTokens: 0 },
      },
      {
        hour: '2026-01-15T11',
        model: 'deepseek-v4-flash',
        cost: 0.2,
        inputCost: 0.05,
        outputCost: 0.1,
        cacheReadCost: 0.05,
        cacheWriteCost: 0,
        totals: { requests: 1, inputTokens: 50_000, outputTokens: 30_000, cacheReadTokens: 200_000, cacheWriteTokens: 0 },
      },
    ]
    const { container, rerender } = render(
      <TrendChart rows={[]} hours={hours} from="2026-01-15" to="2026-01-15" metric="tokens" t={t} />,
    )
    const snapshotXGeometry = () => {
      const axis = container.querySelector('[class*="axis"]')
      const firstTick = Array.from(container.querySelectorAll('text[text-anchor="end"]'))[0]
      const firstBar = container.querySelector('[data-bucket-seg]')
      return {
        axisX1: axis?.getAttribute('x1'),
        axisX2: axis?.getAttribute('x2'),
        tickX: firstTick?.getAttribute('x'),
        barX: firstBar?.getAttribute('x'),
      }
    }
    const tokenGeo = snapshotXGeometry()
    expect(tokenGeo.axisX1).toBe('52')
    expect(tokenGeo.tickX).toBe('46')

    rerender(<TrendChart rows={[]} hours={hours} from="2026-01-15" to="2026-01-15" metric="cost" t={t} />)
    const costGeo = snapshotXGeometry()
    expect(costGeo).toEqual(tokenGeo)
  })

  it('dismisses hover scrub on ancestor scroll and suppresses passive scroll-sweep re-triggers', () => {
    const onActiveChange = vi.fn()
    const { container } = render(
      <div data-testid="scroller">
        <TrendChart rows={SAMPLE_ROWS} onActiveChange={onActiveChange} t={t} />
      </div>,
    )
    const scroller = screen.getByTestId('scroller')
    const hits = container.querySelectorAll('rect[role="button"]')

    fireEvent.mouseEnter(hits[0]!)
    expect(container.querySelector('[data-trend-tooltip="true"]')).not.toBeNull()

    // Ancestor scroll immediately clears the active tooltip and silences
    // subsequent passive hover events within the quiet window.
    fireEvent.scroll(scroller)
    expect(container.querySelector('[data-trend-tooltip="true"]')).toBeNull()

    fireEvent.mouseEnter(hits[1]!)
    expect(container.querySelector('[data-trend-tooltip="true"]')).toBeNull()
  })

  it('caches SVG bounds during continuous mousemove instead of forcing per-event reflow', () => {
    const { container } = render(<TrendChart rows={SAMPLE_ROWS} t={t} />)
    const svg = container.querySelector('svg') as SVGSVGElement
    const rectSpy = vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 800,
      bottom: 190,
      width: 800,
      height: 190,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect)

    fireEvent.mouseEnter(svg)
    fireEvent.mouseMove(svg, { clientX: 120 })
    fireEvent.mouseMove(svg, { clientX: 380 })
    fireEvent.mouseMove(svg, { clientX: 640 })

    // Measured once on mouseEnter and reused across all subsequent mouseMove ticks.
    expect(rectSpy).toHaveBeenCalledTimes(1)
  })

  it('preserves optional minWidth plot floor and horizontal scroll wrapper when explicitly configured', async () => {
    let observerCallback: ResizeObserverCallback | null = null
    const originalRO = globalThis.ResizeObserver
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) { observerCallback = cb }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver
    try {
      const { container } = render(<TrendChart rows={SAMPLE_ROWS} minWidth={420} height={172} t={t} />)
      act(() => {
        observerCallback?.([{ contentRect: { width: 280 } } as ResizeObserverEntry], {} as ResizeObserver)
      })
      await waitFor(() => {
        expect(container.querySelector('svg')?.getAttribute('viewBox')).toBe('0 0 420 172')
      })
      expect(container.querySelector('[data-trend-scroll="true"]')).not.toBeNull()
    } finally {
      globalThis.ResizeObserver = originalRO
    }
  })

  it('suppresses in-chart tooltip, renders value pill, and supports click/Escape/clearPinToken pinning when externalTooltip is enabled', () => {
    const onActivePointChange = vi.fn()
    const { container, rerender } = render(
      <TrendChart
        rows={SAMPLE_ROWS}
        externalTooltip={true}
        clearPinToken={0}
        onActivePointChange={onActivePointChange}
        t={t}
      />,
    )
    const hits = container.querySelectorAll('rect[role="button"]')

    // Hover shows the compact in-chart value pill and suppresses the floating card tooltip.
    fireEvent.mouseEnter(hits[0]!)
    expect(container.querySelector('[data-trend-tooltip="true"]')).toBeNull()
    expect(container.querySelector('[data-active-pill="true"]')).not.toBeNull()
    expect(onActivePointChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ pinned: false, activeValue: expect.any(Number) }),
    )

    // Click pins the bar so mouseleave keeps reporting the pinned snapshot.
    fireEvent.click(hits[0]!)
    fireEvent.mouseLeave(container.querySelector('svg')!)
    expect(container.querySelector('[data-active-pill="true"]')).not.toBeNull()
    expect(onActivePointChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ pinned: true }),
    )

    // External clearPinToken unpins cleanly.
    rerender(
      <TrendChart
        rows={SAMPLE_ROWS}
        externalTooltip={true}
        clearPinToken={1}
        onActivePointChange={onActivePointChange}
        t={t}
      />,
    )
    expect(container.querySelector('[data-active-pill="true"]')).toBeNull()
    expect(onActivePointChange).toHaveBeenLastCalledWith(null)

    // Re-pin via click and unpin via Escape key.
    fireEvent.click(hits[1]!)
    expect(container.querySelector('[data-active-pill="true"]')).not.toBeNull()
    fireEvent.keyDown(hits[1]!, { key: 'Escape' })
    expect(container.querySelector('[data-active-pill="true"]')).toBeNull()
  })

  it('keeps sub-cent cost Y-axis ticks distinct while formatting point tooltip costs as <0.01', () => {
    const tinyRows: UsageDayRow[] = [
      {
        day: '2026-03-01',
        cost: 0.0012,
        totals: { requests: 1, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
      {
        day: '2026-03-02',
        cost: 0.0038,
        totals: { requests: 2, inputTokens: 300, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    ]
    const { container } = render(
      <TrendChart rows={tinyRows} metric="cost" costAvailable={true} t={t} />,
    )
    const yTicks = Array.from(container.querySelectorAll('text[text-anchor="end"]'))
      .map(el => el.textContent ?? '')
    expect(yTicks.length).toBeGreaterThanOrEqual(2)
    expect(new Set(yTicks).size).toBe(yTicks.length)
    expect(yTicks.every(label => !label.startsWith('<0.01'))).toBe(true)
    expect(yTicks).toContain('0.001￥')
    expect(yTicks).toContain('0.004￥')

    const hits = container.querySelectorAll('rect[role="button"]')
    fireEvent.mouseEnter(hits[0]!)
    const tooltip = container.querySelector('[data-trend-tooltip="true"]')
    expect(tooltip?.textContent).toContain('<0.01￥')
  })
})
