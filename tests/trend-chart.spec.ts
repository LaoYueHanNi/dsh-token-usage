// @vitest-environment node
/**
 * Trend-chart pure helpers: temporal x scaling, request-series time
 * buckets, absolute-coordinate x scale, and gap-patched SVG paths.
 */
import { describe, expect, it } from 'vitest'
import {
  MAX_BAR_WIDTH_PX, MAX_BUCKETS, MAX_SEQUENCE_POINTS, MIN_BAR_WIDTH_PX, MIN_SEQUENCE_BARS,
  MIN_SEGMENT_HEIGHT_PX, MIN_SEQUENCE_SLOT_PX, STACK_GAP_PX, TOP_BAR_RADIUS_PX, TOP_SEGMENT_LIFT_PX,
  TOP_SEGMENT_MIN_HEIGHT_PX, activeCostOf, activeTokensOf, areaPath, barColumnOutlinePath, barLayout,
  bucketSeries, bucketWidth, buildChartPoints, cumulateSeries, effectiveAverage, gapAfter,
  gapPatchedPoints, hasCostBreakdown, labelIndices, maxSequenceBars, monotoneSplinePath, roundedBarPath,
  scaleSeries, scaleToSpan, sequenceSeries, seriesPath, smoothSeriesPath, smoothStackedBandPath,
  stackedBarSegments, stackedSplineBandPath,
} from '../src/client/TrendChart.tsx'
import { pointsOfBuckets } from '../src/trend-bucket.ts'

import type { ChartSeries } from '../src/client/TrendChart.tsx'

import type { RequestPoint } from '../src/wire.ts'

function reqSeries(times: number[]): ChartSeries {
  return {
    mode: 'temporal',
    points: times.map((time, index) => ({
      key: `b${index}`, label: '', full: '', tokens: 0, time, end: time, count: 1,
    })),
  }
}

function eqSeries(count: number): ChartSeries {
  return {
    mode: 'equidistant',
    points: Array.from({ length: count }, (_, index) => ({
      key: `e${index}`, label: '', full: '', tokens: 0,
    })),
  }
}

describe('scaleToSpan', () => {
  const FIRST = 1_700_000_000_000
  const LAST = FIRST + 3_600_000 // one hour later

  it('pins the first and last requests to the axis ends', () => {
    expect(scaleToSpan(FIRST, LAST, FIRST, 800)).toBe(0)
    expect(scaleToSpan(FIRST, LAST, LAST, 800)).toBe(800)
  })

  it('places a mid-span request at its real time proportion', () => {
    // 15 minutes into a 60-minute span → 25% of the width.
    expect(scaleToSpan(FIRST, LAST, FIRST + 900_000, 800)).toBe(200)
  })

  it('bunches a burst inside one minute toward the left', () => {
    // 10 seconds into a 10-second span lands at the far end…
    expect(scaleToSpan(FIRST, FIRST + 10_000, FIRST + 10_000, 800)).toBe(800)
    // …and 1/5 of that span at 20%.
    expect(scaleToSpan(FIRST, FIRST + 10_000, FIRST + 2_000, 800)).toBe(160)
  })

  it('centres every point when all requests share one timestamp', () => {
    expect(scaleToSpan(FIRST, FIRST, FIRST, 800)).toBe(400)
  })
})

describe('bucketWidth', () => {
  it('picks finer steps for short spans and coarser ones for long spans', () => {
    expect(bucketWidth(10_000)).toBe(5_000) // 10s → two 5s buckets
    expect(bucketWidth(60_000)).toBe(5_000) // 1 min → 12 buckets
    expect(bucketWidth(10 * 60_000)).toBe(15_000) // 10 min → 40 buckets
    expect(bucketWidth(2 * 3_600_000)).toBe(300_000) // 2 h → 24 buckets
    expect(bucketWidth(2 * 86_400_000)).toBe(3_600_000) // 2 d → 48 buckets
  })

  it('always stays within the render cap', () => {
    for (const span of [5_000, 60_000, 3_600_000, 86_400_000, 30 * 86_400_000, 365 * 86_400_000]) {
      expect(Math.ceil(span / bucketWidth(span))).toBeLessThanOrEqual(MAX_BUCKETS)
    }
  })

  it('aligns multi-month spans up to whole hours', () => {
    expect(bucketWidth(365 * 86_400_000) % 3_600_000).toBe(0)
  })
})

describe('bucketSeries', () => {
  const FIRST = 1_700_000_000_000

  function req(time: number, tokens: number): RequestPoint {
    return { time, tokens }
  }

  it('folds requests into uniform time buckets over their own window', () => {
    // Ten minute-apart requests → 15-second buckets: one bucket each.
    const series = Array.from({ length: 10 }, (_, index) => req(FIRST + index * 60_000, 100))
    const buckets = bucketSeries(series)
    expect(buckets).toHaveLength(10)
    expect(buckets[0]!.start).toBe(FIRST)
    expect(buckets[0]!.tokens).toBe(100)
    // The window starts at the first record; the last bucket starts at the
    // latest record's own bucket boundary (the axis end = latest time).
    expect(buckets[9]!.start).toBe(FIRST + 9 * 60_000)
    expect(buckets[9]!.end - buckets[9]!.start).toBe(15_000)
  })

  it('aggregates bursts inside one bucket', () => {
    // 55 requests inside 5 seconds → one 5s bucket holding all of them.
    const series = Array.from({ length: 55 }, (_, index) => req(FIRST + index * 90, 10))
    const buckets = bucketSeries(series)
    expect(buckets).toHaveLength(1)
    expect(buckets[0]!.count).toBe(55)
    expect(buckets[0]!.tokens).toBe(550)
  })

  it('spans across midnight with the window starting at the first record', () => {
    // 23:50 → 00:05 crosses midnight: a 15-minute window → 1-minute buckets.
    const start = new Date(2026, 0, 1, 23, 50).getTime()
    const buckets = bucketSeries([req(start, 5), req(start + 300_000, 7), req(start + 900_000, 9)])
    expect(buckets[0]!.start).toBe(start)
    expect(buckets[buckets.length - 1]!.start).toBe(start + 15 * 60_000)
    expect(buckets).toHaveLength(3)
  })

  it('returns an empty list for an empty series', () => {
    expect(bucketSeries([])).toEqual([])
  })
})

describe('buildChartPoints', () => {
  it('plots a pre-bucketed series (with count) without folding again', () => {
    const requests: RequestPoint[] = [
      { time: 1_000, end: 6_000, tokens: 50, count: 10 },
      { time: 6_000, end: 11_000, tokens: 80, count: 5 },
    ]
    const series = buildChartPoints({ rows: [], requests })
    expect(series?.mode).toBe('temporal')
    expect(series?.points).toHaveLength(2)
    expect(series?.points[0]?.tokens).toBe(50)
    expect(series?.points[1]?.tokens).toBe(80)
    if (series?.mode === 'temporal') {
      expect(series.points[0]?.count).toBe(10)
      expect(series.points[0]?.end).toBe(6_000)
      expect(series.points[1]?.end).toBe(11_000)
      expect(series.points[0]?.full).toContain('–')
    }
  })
})

describe('cumulateSeries', () => {
  it('replaces each temporal point with the running total, keeping shape fields', () => {
    const series: ChartSeries = {
      mode: 'temporal',
      points: [
        { key: 'b0', label: '10:00', full: '10:00', tokens: 50, time: 1_000, end: 6_000, count: 3 },
        { key: 'b1', label: '10:05', full: '10:05', tokens: 80, time: 6_000, end: 11_000, count: 5 },
        { key: 'b2', label: '10:10', full: '10:10', tokens: 20, time: 11_000, end: 16_000, count: 1 },
      ],
    }
    const cumulative = cumulateSeries(series)
    expect(cumulative.mode).toBe('temporal')
    expect(cumulative.points.map(point => point.tokens)).toEqual([50, 130, 150])
    if (cumulative.mode === 'temporal') {
      // The x-axis inputs (time / count) ride along untouched, so the
      // renderer's temporal scale and the bucket tooltip stay correct.
      expect(cumulative.points[0]).toMatchObject({ time: 1_000, end: 6_000, count: 3 })
      expect(cumulative.points[2]).toMatchObject({ time: 11_000, end: 16_000, count: 1 })
    }
  })

  it('turns an empty equidistant point into a flat plateau instead of a dip to zero', () => {
    const series: ChartSeries = {
      mode: 'equidistant',
      points: [
        { key: '2026-09-01', label: '09-01', full: '2026-09-01', tokens: 100 },
        { key: '2026-09-02', label: '09-02', full: '2026-09-02', tokens: 0 },
        { key: '2026-09-03', label: '09-03', full: '2026-09-03', tokens: 30 },
      ],
    }
    expect(cumulateSeries(series).points.map(point => point.tokens)).toEqual([100, 100, 130])
  })

  it('maps a single point to its own total', () => {
    const series: ChartSeries = {
      mode: 'equidistant',
      points: [{ key: 'd0', label: '', full: '', tokens: 42 }],
    }
    expect(cumulateSeries(series).points[0]?.tokens).toBe(42)
  })

  it('leaves the input series untouched', () => {
    const series: ChartSeries = {
      mode: 'equidistant',
      points: [
        { key: 'd0', label: '', full: '', tokens: 10 },
        { key: 'd1', label: '', full: '', tokens: 10 },
      ],
    }
    cumulateSeries(series)
    expect(series.points.map(point => point.tokens)).toEqual([10, 10])
  })
})

describe('scaleSeries', () => {
  // The contract: every value returned in `xs` is an absolute SVG viewBox
  // coordinate already offset by `leftEdge`. Without that contract the
  // renderer would have to add `LEFT` at every call site, which is the
  // exact regression a previous refactor introduced — the line hugged
  // x=0 and the x-axis labels fell under the y-axis gutter. These tests
  // pin the offsets down so the bug cannot creep back.

  const LEFT = 44
  const RIGHT = 16
  const WIDTH = 800

  it('pins equidistant points to the [leftEdge, rightEdge] span', () => {
    const { xs, innerWidth } = scaleSeries(eqSeries(5), LEFT, WIDTH - RIGHT)
    expect(innerWidth).toBe(WIDTH - LEFT - RIGHT)
    // First point on the y-axis, last point on the right margin, three
    // points evenly stepped in between.
    expect(xs[0]).toBe(LEFT)
    expect(xs[4]).toBe(WIDTH - RIGHT)
    expect(xs[1]).toBeCloseTo(LEFT + (innerWidth / 4))
    expect(xs[2]).toBeCloseTo(LEFT + (innerWidth / 2))
    expect(xs[3]).toBeCloseTo(LEFT + (3 * innerWidth / 4))
  })

  it('pins temporal points to the same [leftEdge, rightEdge] span', () => {
    const FIRST = 1_700_000_000_000
    const LAST = FIRST + 3_600_000
    // 5 points across one hour, anchored at the chart's edges (not at 0).
    // reqSeries uses end === time, so xEnds coincide with xs.
    const { xs, xEnds } = scaleSeries(
      reqSeries([FIRST, FIRST + 900_000, FIRST + 1_800_000, FIRST + 2_700_000, LAST]),
      LEFT, WIDTH - RIGHT,
    )
    expect(xs[0]).toBe(LEFT)
    expect(xs[4]).toBe(WIDTH - RIGHT)
    // The 15-minute midpoint lands at the centre of the plottable span,
    // not at the centre of the viewBox.
    expect(xs[2]).toBeCloseTo(LEFT + (WIDTH - LEFT - RIGHT) / 2)
    expect(xEnds).toEqual(xs)
  })

  it('places a bucket end at its real duration on the same domain', () => {
    const FIRST = 1_700_000_000_000
    const LAST = FIRST + 3_600_000
    const series: ChartSeries = {
      mode: 'temporal',
      points: [
        { key: 'b0', label: '', full: '', tokens: 1, time: FIRST, end: FIRST + 900_000, count: 1 },
        { key: 'b1', label: '', full: '', tokens: 1, time: LAST, end: LAST + 900_000, count: 1 },
      ],
    }
    const { xs, xEnds, innerWidth } = scaleSeries(series, LEFT, WIDTH - RIGHT)
    expect(xs[0]).toBe(LEFT)
    expect(xs[1]).toBe(WIDTH - RIGHT)
    // First bucket is 15 minutes of a 60-minute start-to-start span → 25%.
    expect(xEnds![0]).toBeCloseTo(LEFT + innerWidth / 4)
    // Last end is past last start; clamp to the right edge, do not overflow.
    expect(xEnds![1]).toBe(WIDTH - RIGHT)
  })

  it('centres a single point in the plottable span (not the viewBox)', () => {
    // Without the LEFT offset the lone dot would render at viewBox x=0,
    // collapsing into the y-axis label gutter.
    const { xs } = scaleSeries(eqSeries(1), LEFT, WIDTH - RIGHT)
    expect(xs[0]).toBe((LEFT + (WIDTH - RIGHT)) / 2)
  })

  it('honours a custom leftEdge / rightEdge pair (compact chart layouts)', () => {
    // Tiny card: plottable span is [12, 36]. The line still anchors at
    // both ends of that span instead of leaking into the gutter.
    const { xs } = scaleSeries(eqSeries(3), 12, 36)
    expect(xs[0]).toBe(12)
    expect(xs[2]).toBe(36)
    expect(xs[1]).toBe(24)
  })
})

describe('gapAfter', () => {
  it('flags a skipped span and not an exclusive-boundary neighbour', () => {
    expect(gapAfter([
      { time: 0, end: 5 },
      { time: 5, end: 10 },
      { time: 20, end: 25 },
    ])).toEqual([false, true])
    expect(gapAfter([])).toEqual([])
    expect(gapAfter([{ time: 0, end: 5 }])).toEqual([])
  })
})

describe('seriesPath', () => {
  const yZero = 90
  const gapped = { xs: [0, 80], ys: [10, 50], xEnds: [20, 100], yZero, gaps: [true] as const }

  it('keeps a straight polyline between adjacent buckets', () => {
    expect(seriesPath({
      xs: [0, 50], ys: [10, 50], xEnds: [50, 100], yZero, style: 'gap', hold: 'zero', gaps: [false],
    })).toBe('M0.0,10.0 L50.0,50.0')
  })

  it('holds a gap at zero, then slants into the next cluster', () => {
    // Idle 20→80; next bucket is 20 wide, so the hold ends at 60 and 60→80 is the 折线.
    expect(seriesPath({ ...gapped, style: 'gap', hold: 'zero' })).toBe(
      'M0.0,10.0 L20.0,90.0 L60.0,90.0 L80.0,50.0',
    )
  })

  it('holds a cumulative gap at the previous total, then slants in', () => {
    expect(seriesPath({ ...gapped, style: 'gap', hold: 'previous' })).toBe(
      'M0.0,10.0 L20.0,10.0 L60.0,10.0 L80.0,50.0',
    )
  })

  it('draws an equidistant interval as a polyline through zero-filled points', () => {
    expect(seriesPath({
      xs: [0, 50, 100], ys: [10, 90, 20], yZero, style: 'polyline',
    })).toBe('M0.0,10.0 L50.0,90.0 L100.0,20.0')
  })

  it('emits a lone M for a single point and an empty string for none', () => {
    expect(seriesPath({ xs: [40], ys: [12], yZero, style: 'gap' })).toBe('M40.0,12.0')
    expect(seriesPath({ xs: [], ys: [], yZero, style: 'polyline' })).toBe('')
  })
})

describe('monotoneSplinePath', () => {
  it('returns empty string for empty inputs and single M for one point', () => {
    expect(monotoneSplinePath([], [])).toBe('')
    expect(monotoneSplinePath([10], [20])).toBe('M10.0,20.0')
  })

  it('connects two points with a straight line', () => {
    expect(monotoneSplinePath([0, 100], [50, 80])).toBe('M0.0,50.0 L100.0,80.0')
  })

  it('generates cubic Bezier segments with flat slopes on identical zero plateaus', () => {
    // 00:00 -> 01:00 are both at y=100 (zero level); slope must stay 0 with no dip
    const xs = [0, 50, 100, 150]
    const ys = [100, 100, 20, 100]
    const path = monotoneSplinePath(xs, ys)
    expect(path).toContain('M0.0,100.0')
    // First segment (0,100) -> (50,100) must have horizontal control points (y=100)
    expect(path).toMatch(/C\d+\.\d+,100\.0 \d+\.\d+,100\.0 50\.0,100\.0/)
  })
})

describe('areaPath', () => {
  it('returns empty string when line path is empty or fewer than two points', () => {
    expect(areaPath('', [10, 20], 100)).toBe('')
    expect(areaPath('M10.0,20.0', [10], 100)).toBe('')
  })

  it('closes a line path down to the baseline', () => {
    const line = 'M0.0,20.0 L50.0,10.0 L100.0,40.0'
    expect(areaPath(line, [0, 50, 100], 100)).toBe(
      'M0.0,20.0 L50.0,10.0 L100.0,40.0 L100.0,100.0 L0.0,100.0 Z',
    )
  })
})

describe('gapPatchedPoints', () => {
  it('inserts hold points at gap boundaries', () => {
    const res = gapPatchedPoints({
      xs: [0, 80],
      ys: [10, 50],
      xEnds: [20, 100],
      yZero: 90,
      hold: 'zero',
      gaps: [true],
    })
    expect(res.xs).toEqual([0, 20, 60, 80])
    expect(res.ys).toEqual([10, 90, 90, 50])
  })
})

describe('smoothSeriesPath', () => {
  it('interpolates gap-patched temporal points with monotone spline', () => {
    const path = smoothSeriesPath({
      xs: [0, 80],
      ys: [10, 50],
      xEnds: [20, 100],
      yZero: 90,
      hold: 'zero',
      gaps: [true],
    })
    expect(path).toMatch(/^M0\.0,10\.0 C/)
    // Middle hold segment (20->60 at y=90) must have horizontal tangents at y=90
    expect(path).toContain('90.0')
  })
})

describe('labelIndices', () => {
  it('handles 0, 1, and 2 points cleanly', () => {
    expect(labelIndices([], [])).toEqual([])
    expect(labelIndices([200], ['10-30 21:00'])).toEqual([0])
    expect(labelIndices([44, 784], ['10-30 21:00', '10-31 11:04'])).toEqual([0, 1])
  })

  it('picks the point closest to the geometric midpoint for equidistant layouts', () => {
    const xs = [44, 192, 340, 488, 636, 784]
    const labels = ['10-01', '10-02', '10-03', '10-04', '10-05', '10-06']
    // Geometric midpoint is (44 + 784) / 2 = 414 → index 2 (340) and index 3 (488) are equidistant;
    // the loop picks the first closest (index 2).
    expect(labelIndices(xs, labels)).toEqual([0, 2, 5])
  })

  it('drops the middle tick when temporal clustering leaves only endpoints safe', () => {
    // Cluster at the left edge (10-30 21:xx) + an overnight gap + one tail point (10-31 11:04).
    const xs = [44, 52, 60, 68, 76, 84, 484]
    const labels = [
      '10-30 21:15',
      '10-30 21:20',
      '10-30 21:30',
      '10-30 21:49',
      '10-30 21:55',
      '10-30 22:00',
      '10-31 11:04',
    ]
    expect(labelIndices(xs, labels)).toEqual([0, 6])
  })

  it('picks a centered candidate rather than the array median when points are skewed', () => {
    // 5 points bunched on the left, 1 point near the middle, 1 at the right edge.
    const xs = [44, 50, 56, 62, 70, 280, 484]
    const labels = Array.from({ length: 7 }, () => '10-30 21:00')
    expect(labelIndices(xs, labels)).toEqual([0, 5, 6])
  })

  it('falls back to start only when even start and end would collide', () => {
    expect(labelIndices([44, 120], ['10-30 21:00', '10-31 11:04'])).toEqual([0])
  })
})

describe('Plan A bar geometry & sequence helpers', () => {
  it('centers equidistant bars cleanly inside [left, right] without clipping endpoints', () => {
    const series = buildChartPoints({
      rows: [
        { day: '2026-03-01', totals: { requests: 1, inputTokens: 100, outputTokens: 50, cacheReadTokens: 200, cacheWriteTokens: 0 } },
        { day: '2026-03-02', totals: { requests: 2, inputTokens: 120, outputTokens: 40, cacheReadTokens: 300, cacheWriteTokens: 10 } },
      ],
    })!
    const layout = barLayout(series, 44, 784)
    expect(layout.xs).toHaveLength(2)
    expect(layout.xs[0]! - layout.barWidth / 2).toBeGreaterThan(44)
    expect(layout.xs[1]! + layout.barWidth / 2).toBeLessThan(784)
  })

  it('stacks non-zero visible buckets bottom-to-top and respects hiddenBuckets', () => {
    const point = {
      key: 'd1',
      label: '03-01',
      full: '2026-03-01',
      tokens: 360,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 200,
      cacheWriteTokens: 10,
      cost: 0.42,
    }
    const allSegs = stackedBarSegments({ point, metric: 'tokens', x: 100, width: 20, yZero: 150, innerHeight: 120, top: 400 })
    expect(allSegs.map(seg => seg.key)).toEqual(['cacheReadTokens', 'inputTokens', 'cacheWriteTokens', 'outputTokens'])

    const filtered = stackedBarSegments({
      point,
      metric: 'tokens',
      x: 100,
      width: 20,
      yZero: 150,
      innerHeight: 120,
      top: 400,
      hiddenBuckets: new Set(['cacheReadTokens']),
    })
    expect(filtered.map(seg => seg.key)).toEqual(['inputTokens', 'cacheWriteTokens', 'outputTokens'])
    expect(activeTokensOf(point, new Set(['cacheReadTokens']))).toBe(160)

    const costSegs = stackedBarSegments({ point, metric: 'cost', x: 100, width: 20, yZero: 150, innerHeight: 120, top: 1 })
    expect(costSegs.map(seg => seg.key)).toEqual(['total'])
    expect(roundedBarPath(0, 0, 10, 20, 3, 1)).toMatch(/^M.*Z$/)
  })

  it('lifts a thin top cap by one pixel underneath the whole-column rounded outline without changing bar height', () => {
    const thinCap = {
      key: 'd1',
      label: '03-01',
      full: '2026-03-01',
      tokens: 102050,
      inputTokens: 1000,
      outputTokens: 50,
      cacheReadTokens: 101000,
      cacheWriteTokens: 0,
    }
    const geometry = { metric: 'tokens' as const, x: 100, width: 20, yZero: 150, innerHeight: 120, top: 120000 }
    const segs = stackedBarSegments({ point: thinCap, ...geometry })
    expect(segs.map(seg => seg.key)).toEqual(['cacheReadTokens', 'inputTokens', 'outputTokens'])
    const top = segs[segs.length - 1]!
    expect(TOP_SEGMENT_LIFT_PX).toBe(1)
    expect(TOP_SEGMENT_MIN_HEIGHT_PX).toBe(MIN_SEGMENT_HEIGHT_PX + TOP_SEGMENT_LIFT_PX)
    expect(top.height).toBeCloseTo(TOP_SEGMENT_MIN_HEIGHT_PX, 6)

    // Raw 101 + 1.8 + 1.8 px plus two 1.2px gaps = 107px; the lift only redistributes
    // pixels from the lower segments, so the column keeps its original total height.
    const total = segs.reduce((sum, seg) => sum + seg.height, 0) + STACK_GAP_PX * (segs.length - 1)
    expect(total).toBeCloseTo(107, 6)
    expect(top.y).toBeCloseTo(150 - 107, 6)
    expect(segs[0]!.y + segs[0]!.height).toBeCloseTo(150, 6)
    expect(segs[1]!.height).toBeGreaterThanOrEqual(1.2)

    // Only thin caps are touched: tall and mid-height caps stay at their scaled height.
    const tallCap = stackedBarSegments({ point: { ...thinCap, outputTokens: 10000 }, ...geometry })
    expect(tallCap[tallCap.length - 1]!.height).toBeCloseTo(10, 6)
    const midCap = stackedBarSegments({ point: { ...thinCap, outputTokens: 2200 }, ...geometry })
    expect(midCap[midCap.length - 1]!.height).toBeCloseTo(TOP_SEGMENT_MIN_HEIGHT_PX, 6)

    // Hiding the top bucket hands the lifted cap to the next visible segment.
    const hidden = stackedBarSegments({
      point: thinCap,
      ...geometry,
      hiddenBuckets: new Set(['outputTokens']),
    })
    expect(hidden.map(seg => seg.key)).toEqual(['cacheReadTokens', 'inputTokens'])
    expect(hidden[hidden.length - 1]!.height).toBeCloseTo(TOP_SEGMENT_MIN_HEIGHT_PX, 6)
  })

  it('caps every column with a 3px whole-column top corner that ignores thin top segments', () => {
    const point = {
      key: 'd1',
      label: '03-01',
      full: '2026-03-01',
      tokens: 102050,
      inputTokens: 1000,
      outputTokens: 50,
      cacheReadTokens: 101000,
      cacheWriteTokens: 0,
    }
    const segs = stackedBarSegments({ point, metric: 'tokens', x: 100, width: 20, yZero: 150, innerHeight: 120, top: 120000 })
    const top = segs[segs.length - 1]!
    expect(top.height).toBeLessThan(TOP_BAR_RADIUS_PX * 2)

    const outline = barColumnOutlinePath({ segments: segs, x: 100, width: 20, yZero: 150 })
    expect(TOP_BAR_RADIUS_PX).toBe(3)
    expect(outline).toBe(roundedBarPath(100, top.y, 20, 150 - top.y, TOP_BAR_RADIUS_PX, 1))
    expect(outline).toContain(`M103.0,${top.y.toFixed(1)} H117.0`)
    expect(outline).toContain(`Q120.0,${top.y.toFixed(1)} 120.0,${(top.y + 3).toFixed(1)}`)

    // Narrow bars clamp the radius to half the bar width; empty input yields no outline.
    const narrow = barColumnOutlinePath({ segments: segs, x: 100, width: 5, yZero: 150 })
    expect(narrow).toContain(`M102.5,${top.y.toFixed(1)} H102.5`)
    expect(barColumnOutlinePath({ segments: [], x: 100, width: 20, yZero: 150 })).toBe('')
  })

  it('computes effectiveAverage over positive intervals only and folds long request sequences to MAX_SEQUENCE_POINTS', () => {
    expect(effectiveAverage([0, 100, 0, 300])).toBe(200)
    expect(effectiveAverage([0, 100, 0])).toBeNull()

    const longRequests: RequestPoint[] = Array.from({ length: MAX_SEQUENCE_POINTS + 40 }, (_, i) => ({
      time: 1_700_000_000_000 + i * 1_000,
      tokens: 100,
      inputTokens: 30,
      outputTokens: 10,
      cacheReadTokens: 60,
      cacheWriteTokens: 0,
      models: ['deepseek-chat'],
    }))
    const folded = sequenceSeries(longRequests)
    expect(folded.length).toBeLessThanOrEqual(MAX_SEQUENCE_POINTS)
    expect(folded.reduce((sum, p) => sum + p.tokens, 0)).toBe(longRequests.length * 100)
    const seqChart = buildChartPoints({ rows: [], sequence: folded })
    expect(seqChart?.mode).toBe('equidistant')
    expect(seqChart?.points[0]?.label).toMatch(/^#1/)
  })

  it('adapts request-sequence bar count to viewport width while clamping bar widths within [MIN_BAR_WIDTH_PX, MAX_BAR_WIDTH_PX]', () => {
    expect(maxSequenceBars(900)).toBe(Math.floor(900 / MIN_SEQUENCE_SLOT_PX))
    expect(maxSequenceBars(280)).toBe(Math.floor(280 / MIN_SEQUENCE_SLOT_PX))
    expect(maxSequenceBars(30)).toBe(MIN_SEQUENCE_BARS)

    const requests: RequestPoint[] = Array.from({ length: 60 }, (_, i) => ({
      time: 1_700_000_000_000 + i * 1_000,
      tokens: 100,
      inputTokens: 20,
      outputTokens: 10,
      cacheReadTokens: 70,
      cacheWriteTokens: 0,
    }))
    const cap = maxSequenceBars(280) // 28
    const narrow = buildChartPoints({ rows: [], sequence: requests, maxSequencePoints: cap })
    expect(narrow?.mode).toBe('equidistant')
    expect(narrow!.points.length).toBeLessThanOrEqual(cap)
    expect(narrow!.points.reduce((sum, p) => sum + p.tokens, 0)).toBe(6000)
    expect(narrow!.points[0]?.label).toBe('#1–3')

    const narrowLayout = barLayout(narrow!, 44, 324)
    expect(narrowLayout.barWidth).toBeGreaterThanOrEqual(MIN_BAR_WIDTH_PX)
    expect(narrowLayout.barWidth).toBeLessThanOrEqual(MAX_BAR_WIDTH_PX)

    const shortChart = buildChartPoints({ rows: [], sequence: requests.slice(0, 3), maxSequencePoints: maxSequenceBars(900) })
    const shortLayout = barLayout(shortChart!, 44, 944)
    expect(shortLayout.barWidth).toBe(MAX_BAR_WIDTH_PX)
  })

  it('builds seam-free closed stacked spline bands for both equidistant and gap-patched cumulative series', () => {
    const xs = [44, 244, 444, 644]
    const lowerYs = [150, 120, 90, 70]
    const upperYs = [140, 100, 60, 30]
    const band = stackedSplineBandPath(xs, upperYs, lowerYs)
    expect(band).toMatch(/^M44\.0,140\.0 .*L644\.0,70\.0 .*Z$/)
    expect(stackedSplineBandPath([44], [140], [150])).toBe('')

    const patched = smoothStackedBandPath({
      xs: [44, 200, 500],
      upperYs: [130, 110, 40],
      lowerYs: [150, 140, 90],
      yZero: 160,
      gaps: [false, true],
      xEnds: [90, 240, 560],
      hold: 'previous',
    })
    expect(patched.bandPath).toMatch(/^M.*Z$/)
    expect(patched.strokePath).toMatch(/^M44\.0,130\.0 /)
  })

  it('carries and sums four-bucket costs across bucketSeries, pointsOfBuckets, sequenceSeries, buildChartPoints, and cumulateSeries', () => {
    const t0 = 1_700_000_000_000
    const requests: RequestPoint[] = [
      {
        time: t0,
        tokens: 100,
        inputTokens: 30,
        outputTokens: 20,
        cacheReadTokens: 40,
        cacheWriteTokens: 10,
        cost: 1.0,
        inputCost: 0.3,
        outputCost: 0.4,
        cacheReadCost: 0.2,
        cacheWriteCost: 0.1,
      },
      {
        time: t0 + 1_000,
        tokens: 200,
        inputTokens: 60,
        outputTokens: 40,
        cacheReadTokens: 80,
        cacheWriteTokens: 20,
        cost: 2.0,
        inputCost: 0.6,
        outputCost: 0.8,
        cacheReadCost: 0.4,
        cacheWriteCost: 0.2,
      },
    ]
    const buckets = bucketSeries(requests)
    expect(buckets).toHaveLength(1)
    expect(buckets[0]!.inputCost).toBeCloseTo(0.9, 12)
    expect(buckets[0]!.outputCost).toBeCloseTo(1.2, 12)
    expect(buckets[0]!.cacheReadCost).toBeCloseTo(0.6, 12)
    expect(buckets[0]!.cacheWriteCost).toBeCloseTo(0.3, 12)

    const wireBuckets = pointsOfBuckets(buckets)
    expect(wireBuckets[0]!.inputCost).toBeCloseTo(0.9, 12)

    const seqFolded = sequenceSeries(requests, 1)
    expect(seqFolded).toHaveLength(1)
    expect(seqFolded[0]!.inputCost).toBeCloseTo(0.9, 12)
    expect(seqFolded[0]!.outputCost).toBeCloseTo(1.2, 12)

    const chart = buildChartPoints({ rows: [], sequence: requests })!
    expect(hasCostBreakdown(chart.points[0]!)).toBe(true)
    expect(activeCostOf(chart.points[0]!, new Set(['outputTokens']))).toBeCloseTo(0.6, 12)

    const cum = cumulateSeries(chart)
    expect(cum.points[1]!.inputCost).toBeCloseTo(0.9, 12)
    expect(cum.points[1]!.outputCost).toBeCloseTo(1.2, 12)
    expect(cum.points[1]!.cacheReadCost).toBeCloseTo(0.6, 12)
    expect(cum.points[1]!.cacheWriteCost).toBeCloseTo(0.3, 12)

    const legacy = buildChartPoints({
      rows: [
        { day: '2026-03-01', cost: 0.5, totals: { requests: 1, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 } },
        { day: '2026-03-02', cost: 0.3, totals: { requests: 1, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 } },
      ],
    })!
    expect(hasCostBreakdown(legacy.points[0]!)).toBe(false)
    expect(hasCostBreakdown(cumulateSeries(legacy).points[1]!)).toBe(false)
  })

  it('stacks four-bucket cost bars when breakdown exists and falls back to peak/total otherwise', () => {
    const withBuckets = {
      key: 'd1',
      label: '03-01',
      full: '2026-03-01',
      tokens: 360,
      cost: 1.0,
      inputCost: 0.2,
      outputCost: 0.5,
      cacheReadCost: 0.1,
      cacheWriteCost: 0.2,
      peakCost: 0.6,
    }
    const segs = stackedBarSegments({
      point: withBuckets,
      metric: 'cost',
      x: 100,
      width: 20,
      yZero: 150,
      innerHeight: 120,
      top: 1.2,
      splitPeakCost: true,
    })
    expect(segs.map(s => s.key)).toEqual(['cacheReadTokens', 'inputTokens', 'cacheWriteTokens', 'outputTokens'])

    const filtered = stackedBarSegments({
      point: withBuckets,
      metric: 'cost',
      x: 100,
      width: 20,
      yZero: 150,
      innerHeight: 120,
      top: 1.2,
      hiddenBuckets: new Set(['outputTokens']),
    })
    expect(filtered.map(s => s.key)).toEqual(['cacheReadTokens', 'inputTokens', 'cacheWriteTokens'])

    const legacyPeak = {
      key: 'd2',
      label: '03-02',
      full: '2026-03-02',
      tokens: 100,
      cost: 1.0,
      peakCost: 0.6,
    }
    const peakSegs = stackedBarSegments({
      point: legacyPeak,
      metric: 'cost',
      x: 100,
      width: 20,
      yZero: 150,
      innerHeight: 120,
      top: 1.2,
      splitPeakCost: true,
    })
    expect(peakSegs.map(s => s.key)).toEqual(['costOffPeak', 'costPeak'])
  })
})

