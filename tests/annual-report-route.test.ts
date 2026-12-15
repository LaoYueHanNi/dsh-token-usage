import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ANNUAL_REPORT_HTML_PATH,
  ANNUAL_REPORT_PATH,
  createAnnualReportHtmlRoute,
  createAnnualReportRoute,
} from '../src/annual-report-route.ts'
import {
  renderAnnualShareSvg,
  resolveAnnualShareTheme,
  type AnnualShareTheme,
} from '../src/client/annual-share-svg.ts'
import type { AnnualReportPayload } from '../src/wire.ts'

interface CapturedResponse {
  status: number
  headers: Record<string, string | string[] | number | undefined>
  body: string
}

function fakeRequest(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    method: 'GET',
    url: ANNUAL_REPORT_PATH,
    headers: {},
    ...overrides,
  } as IncomingMessage
}

function fakeResponse(): { res: ServerResponse; captured: CapturedResponse } {
  const captured: CapturedResponse = { status: 200, headers: {}, body: '' }
  const res = {
    writeHead: vi.fn((status: number, headers: Record<string, string | number>) => {
      captured.status = status
      for (const [k, v] of Object.entries(headers)) {
        captured.headers[k.toLowerCase()] = v
      }
    }),
    end: vi.fn((body?: unknown) => {
      if (typeof body === 'string') captured.body += body
    }),
  } as unknown as ServerResponse
  return { res, captured }
}

const LIGHT_THEME: AnnualShareTheme = {
  dark: false,
  bg: '#f6f8fa',
  surface: '#ffffff',
  surfaceAlt: '#f3f5f8',
  border: '#d0d7de',
  text: '#1f2328',
  textSecondary: '#57606a',
  textMuted: '#6e7781',
  accent: '#2563eb',
  accentSoft: '#eaf0fe',
  gold: '#b45309',
  purple: '#7c3aed',
  green: '#16a34a',
  heatmap: ['#ebedf0', '#9be9a8', '#40c463', '#30a14e', '#216e39'],
}

const DARK_THEME: AnnualShareTheme = {
  dark: true,
  bg: '#0d1117',
  surface: '#161b22',
  surfaceAlt: '#1e242e',
  border: '#30363d',
  text: '#e6edf3',
  textSecondary: '#9ea7b3',
  textMuted: '#8b949e',
  accent: '#60a5fa',
  accentSoft: '#1b2845',
  gold: '#f59e0b',
  purple: '#a78bfa',
  green: '#34d399',
  heatmap: ['#161b22', '#0e4429', '#006d32', '#26a641', '#39d353'],
}

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

async function createTempDataDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function localDayKey(epochMs: number): string {
  const dt = new Date(epochMs)
  const y = String(dt.getFullYear())
  const m = String(dt.getMonth() + 1).padStart(2, '0')
  const d = String(dt.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

async function writeRecordsByDay(dir: string, rows: readonly Record<string, unknown>[]): Promise<void> {
  const byDay = new Map<string, string[]>()
  for (const row of rows) {
    const day = localDayKey(Number(row.time))
    const list = byDay.get(day) ?? []
    list.push(JSON.stringify(row))
    byDay.set(day, list)
  }
  for (const [day, lines] of byDay) {
    await writeFile(join(dir, `usage-${day}.jsonl`), `${lines.join('\n')}\n`, 'utf8')
  }
}

async function seedStandardDataDir(): Promise<string> {
  const dir = await createTempDataDir('dsh-annual-route-')

  // 2025-12-20 12:00 local: verifies prior-year default window on Jan 5
  const time2025 = new Date(2025, 11, 20, 12, 0, 0).getTime()
  // 2026-03-10 15:00 UTC+8 (peak slot 14:00-18:00) and 23:00 UTC+8 (off-peak)
  const time2026Peak = Date.UTC(2026, 2, 10, 7, 0, 0)
  const time2026OffPeak = Date.UTC(2026, 2, 10, 15, 0, 0)
  // 2026-03-11 02:15 local (late night)
  const time2026Night = new Date(2026, 2, 11, 2, 15, 0).getTime()

  await writeRecordsByDay(dir, [
    {
      requestId: 'req-2025-1',
      time: time2025,
      sessionId: 'root-2025',
      model: 'deepseek-chat',
      provider: 'ds-billed',
      usage: { inputTokens: 200_000, outputTokens: 100_000, cacheReadTokens: 50_000 },
      latencyMs: 900,
    },
    {
      requestId: 'req-2026-1',
      time: time2026Peak,
      sessionId: 'root-alpha',
      model: 'deepseek-chat',
      provider: 'ds-billed',
      usage: { inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 2_000_000 },
      latencyMs: 2_400,
      firstTokenLatencyMs: 300,
    },
    {
      requestId: 'req-2026-2',
      time: time2026OffPeak,
      sessionId: 'child-alpha-1',
      model: 'deepseek-chat',
      provider: 'ds-billed',
      usage: { inputTokens: 500_000, outputTokens: 250_000, cacheReadTokens: 1_000_000 },
      latencyMs: 1_200,
      firstTokenLatencyMs: 200,
    },
    {
      requestId: 'req-2026-3',
      time: time2026Night,
      sessionId: 'root-beta',
      model: 'deepseek-reasoner',
      provider: 'sub-flat',
      usage: { inputTokens: 400_000, outputTokens: 200_000, cacheReadTokens: 100_000 },
      latencyMs: 1_800,
    },
    {
      requestId: 'req-2026-rl',
      kind: 'failure',
      time: time2026Night + 60_000,
      sessionId: 'root-beta',
      model: 'deepseek-reasoner',
      provider: 'sub-flat',
      failureCode: 'RATE_LIMIT',
    },
  ])

  await writeFile(
    join(dir, 'sessions.json'),
    JSON.stringify({
      'root-2025': { title: 'Archive 2025', cwd: '/workspace/legacy-repo' },
      'root-alpha': { title: 'Alpha Repo', cwd: '/workspace/alpha-project/.dsh/gitworktree/main' },
      'child-alpha-1': { parentSession: 'root-alpha', origin: 'subagent' },
      'root-beta': { title: 'Beta Repo', cwd: '/workspace/beta-project' },
    }),
    'utf8',
  )

  await writeFile(
    join(dir, 'pricing.ccsa.json'),
    JSON.stringify({
      version: 1,
      updatedAt: 1_780_000_000,
      currency: 'RMB',
      usdExchangeRate: 8,
      models: [
        {
          modelId: 'deepseek-chat',
          inputCostPerMillion: 2,
          outputCostPerMillion: 4,
          cacheReadCostPerMillion: 0.5,
          dailySlots: [
            {
              windows: [{ startMinute: 14 * 60, endMinute: 18 * 60 }],
              inputCostPerMillion: 4,
              outputCostPerMillion: 8,
              cacheReadCostPerMillion: 1,
            },
          ],
        },
        {
          modelId: 'deepseek-reasoner',
          inputCostPerMillion: 4,
          outputCostPerMillion: 16,
          cacheReadCostPerMillion: 1,
        },
      ],
    }),
    'utf8',
  )

  return dir
}

async function seedMaliciousDataDir(): Promise<string> {
  const dir = await createTempDataDir('dsh-annual-xss-')
  const time2026 = new Date(2026, 4, 20, 14, 0, 0).getTime()

  // Keep payload tokens short before special characters so SVG truncateText preserves < > & "
  const evilModel = 'm<>&"</script><img src=x onerror=alert(1)>'
  const evilProject = 'p<>&"<img src=x onerror=alert(1)>'

  await writeRecordsByDay(dir, [
    {
      requestId: 'xss-req-1',
      time: time2026,
      sessionId: 'xss-root',
      model: evilModel,
      provider: 'ds-billed',
      usage: { inputTokens: 100_000, outputTokens: 50_000, cacheReadTokens: 20_000 },
      latencyMs: 1_500,
      firstTokenLatencyMs: 250,
    },
    {
      requestId: 'xss-req-2',
      time: time2026 + 30_000,
      sessionId: 'xss-child',
      model: evilModel,
      provider: 'ds-billed',
      usage: { inputTokens: 50_000, outputTokens: 25_000 },
      latencyMs: 800,
    },
  ])

  await writeFile(
    join(dir, 'sessions.json'),
    JSON.stringify({
      'xss-root': { title: 'XSS Test', cwd: `/workspace/${evilProject}` },
      'xss-child': { parentSession: 'xss-root', origin: 'subagent' },
    }),
    'utf8',
  )

  await writeFile(
    join(dir, 'pricing.ccsa.json'),
    JSON.stringify({
      version: 1,
      updatedAt: 1_780_000_000,
      currency: 'RMB',
      usdExchangeRate: 7.2,
      models: [
        {
          modelId: evilModel,
          inputCostPerMillion: 2,
          outputCostPerMillion: 8,
          cacheReadCostPerMillion: 0.2,
        },
      ],
    }),
    'utf8',
  )

  return dir
}

async function fetchJsonReport(
  dir: string,
  url: string,
  options: Parameters<typeof createAnnualReportRoute>[1] = {},
): Promise<{ status: number; headers: CapturedResponse['headers']; payload: AnnualReportPayload }> {
  const route = createAnnualReportRoute(() => dir, options)
  const { res, captured } = fakeResponse()
  await route.handler(fakeRequest({ url }), res)
  return {
    status: captured.status,
    headers: captured.headers,
    payload: JSON.parse(captured.body) as AnnualReportPayload,
  }
}

describe('annual-report routes', () => {
  it('enforces same-origin, custom admission, and GET method on both JSON and HTML routes', async () => {
    const dir = await seedStandardDataDir()
    const admission = (req: IncomingMessage) => (req.headers.authorization === 'bad' ? 401 : undefined)

    const routes = [
      { path: ANNUAL_REPORT_PATH, route: createAnnualReportRoute(() => dir, { admission }) },
      { path: ANNUAL_REPORT_HTML_PATH, route: createAnnualReportHtmlRoute(() => dir, { admission }) },
    ]

    for (const { path, route } of routes) {
      // Cross-site Sec-Fetch-Site -> 403
      {
        const { res, captured } = fakeResponse()
        await route.handler(fakeRequest({ url: path, headers: { 'sec-fetch-site': 'cross-site' } }), res)
        expect(captured.status).toBe(403)
        expect(captured.headers['cache-control']).toBe('no-store')
      }

      // Custom admission returning 401 -> 401
      {
        const { res, captured } = fakeResponse()
        await route.handler(fakeRequest({ url: path, headers: { authorization: 'bad' } }), res)
        expect(captured.status).toBe(401)
        expect(captured.body).toBe('unauthorized')
      }

      // Non-GET method -> 405
      {
        const { res, captured } = fakeResponse()
        await route.handler(fakeRequest({ method: 'POST', url: path }), res)
        expect(captured.status).toBe(405)
        expect(captured.headers.allow).toBe('GET')
      }
    }
  })

  it('validates year query parameter and defaults based on Jan 5 vs Dec 15', async () => {
    const dir = await seedStandardDataDir()

    for (const factory of [createAnnualReportRoute, createAnnualReportHtmlRoute]) {
      const route = factory(() => dir)
      for (const badYear of ['abc', '1999', '2200']) {
        const { res, captured } = fakeResponse()
        await route.handler(fakeRequest({ url: `${route.path}?year=${badYear}` }), res)
        expect(captured.status).toBe(400)
        expect(captured.body).toBe('invalid year')
      }
    }

    // Jan 5, 2026 -> defaults to 2025
    const jan5Report = await fetchJsonReport(dir, ANNUAL_REPORT_PATH, {
      now: () => new Date(2026, 0, 5, 10, 0, 0),
    })
    expect(jan5Report.status).toBe(200)
    expect(jan5Report.payload.year).toBe(2025)
    expect(jan5Report.payload.hasData).toBe(true)
    expect(jan5Report.payload.overview.requests).toBe(1)

    // Dec 15, 2026 -> defaults to 2026
    const dec15Report = await fetchJsonReport(dir, ANNUAL_REPORT_PATH, {
      now: () => new Date(2026, 11, 15, 10, 0, 0),
    })
    expect(dec15Report.status).toBe(200)
    expect(dec15Report.payload.year).toBe(2026)
    expect(dec15Report.payload.hasData).toBe(true)
    expect(dec15Report.payload.overview.requests).toBe(3)

    // HTML route default year matches Jan 5 (2025) vs Dec 15 (2026)
    {
      const htmlJan5 = createAnnualReportHtmlRoute(() => dir, {
        now: () => new Date(2026, 0, 5, 10, 0, 0),
      })
      const { res, captured } = fakeResponse()
      await htmlJan5.handler(fakeRequest({ url: ANNUAL_REPORT_HTML_PATH }), res)
      expect(captured.status).toBe(200)
      expect(captured.headers['content-disposition']).toBe('attachment; filename="dsh-annual-report-2025.html"')
    }
    {
      const htmlDec15 = createAnnualReportHtmlRoute(() => dir, {
        now: () => new Date(2026, 11, 15, 10, 0, 0),
      })
      const { res, captured } = fakeResponse()
      await htmlDec15.handler(fakeRequest({ url: ANNUAL_REPORT_HTML_PATH }), res)
      expect(captured.status).toBe(200)
      expect(captured.headers['content-disposition']).toBe('attachment; filename="dsh-annual-report-2026.html"')
    }
  })

  it('serves JSON payload with aggregation, currency, excludedCostProviders, and privacy redaction', async () => {
    const dir = await seedStandardDataDir()
    const now = () => new Date(2026, 11, 15, 10, 0, 0)

    const full = await fetchJsonReport(dir, `${ANNUAL_REPORT_PATH}?year=2026`, {
      now,
      currency: () => 'CNY',
    })
    expect(full.status).toBe(200)
    expect(full.headers['content-type']).toBe('application/json; charset=utf-8')
    expect(full.headers['cache-control']).toBe('no-store')
    expect(full.payload.hasData).toBe(true)
    expect(full.payload.currency).toBe('CNY')
    expect(full.payload.usdExchangeRate).toBe(8)
    expect(full.payload.overview.requests).toBe(3)
    expect(full.payload.overview.billedCost).toBeGreaterThan(0)
    expect(full.payload.overview.referenceCost).toBeCloseTo(full.payload.overview.billedCost, 6)
    expect(full.payload.workflow.rateLimitTotal).toBe(1)
    expect(full.payload.workflow.topProject?.name).toBe('alpha-project')
    expect(full.payload.workflow.peakSwarmSession?.project).toBe('alpha-project')

    // With currency=USD and excludedCostProviders=['sub-flat']
    const excluded = await fetchJsonReport(dir, `${ANNUAL_REPORT_PATH}?year=2026`, {
      now,
      currency: () => 'USD',
      excludedCostProviders: () => new Set(['sub-flat']),
    })
    expect(excluded.status).toBe(200)
    expect(excluded.payload.currency).toBe('USD')
    expect(excluded.payload.overview.billedCost).toBeLessThan(full.payload.overview.billedCost)
    expect(excluded.payload.overview.referenceCost).toBeCloseTo(full.payload.overview.referenceCost, 6)
    expect(excluded.payload.overview.referenceCost).toBeGreaterThan(excluded.payload.overview.billedCost)
    expect(excluded.payload.overview.isSubscriptionOnly).toBe(false)

    // Temporary per-report override: includeExcluded=1 lifts excludedCostProviders without mutating global config
    const excludedSet = new Set(['sub-flat'])
    const included = await fetchJsonReport(dir, `${ANNUAL_REPORT_PATH}?year=2026&includeExcluded=1`, {
      now,
      currency: () => 'USD',
      excludedCostProviders: () => excludedSet,
    })
    expect(included.status).toBe(200)
    expect(included.payload.overview.billedCost).toBeCloseTo(full.payload.overview.billedCost, 6)
    expect(included.payload.overview.referenceCost).toBeCloseTo(full.payload.overview.referenceCost, 6)
    expect(excludedSet.has('sub-flat')).toBe(true)

    // Privacy redaction: anonProject=1&hideCost=1
    const redacted = await fetchJsonReport(
      dir,
      `${ANNUAL_REPORT_PATH}?year=2026&anonProject=1&hideCost=1`,
      { now },
    )
    expect(redacted.status).toBe(200)
    expect(redacted.payload.privacy).toEqual({ anonProject: true, hideCost: true })
    expect(redacted.payload.workflow.topProject?.name).toBe('Project #1')
    expect(redacted.payload.workflow.peakSwarmSession?.project).toBe('Project #1')
    expect(redacted.payload.workflow.peakSwarmSession?.rootSessionId).toBe('session-redacted')
    expect(redacted.payload.overview.billedCost).toBe(0)
    expect(redacted.payload.overview.referenceCost).toBe(0)
    expect(redacted.payload.overview.heatmap.every(d => d.cost === 0)).toBe(true)
    expect(redacted.payload.habits.topModels.every(m => m.cost === 0)).toBe(true)
    expect(redacted.payload.spend.peakSpendDay?.cost).toBe(0)
    expect(redacted.payload.spend.cacheSavedCost).toBe(0)
    expect(redacted.payload.spend.offPeakSavedCost).toBe(0)
    expect(redacted.payload.workflow.peakUsageDay?.cost).toBe(0)
  })

  it('serves self-contained offline HTML attachment with zero external URLs and XSS escaping', async () => {
    const dir = await seedMaliciousDataDir()
    const route = createAnnualReportHtmlRoute(() => dir, {
      now: () => new Date(2026, 11, 15, 10, 0, 0),
    })

    const { res, captured } = fakeResponse()
    await route.handler(
      fakeRequest({ url: `${ANNUAL_REPORT_HTML_PATH}?year=2026&lang=en&theme=dark` }),
      res,
    )

    expect(captured.status).toBe(200)
    expect(captured.headers['content-type']).toBe('text/html; charset=utf-8')
    expect(captured.headers['content-disposition']).toBe('attachment; filename="dsh-annual-report-2026.html"')
    expect(captured.headers['x-content-type-options']).toBe('nosniff')
    expect(captured.headers['cache-control']).toBe('no-store')

    const html = captured.body
    expect(html).toContain('<html lang="en" data-theme="dark">')
    expect(html).toContain('<title>dsh-token-usage 2026 Year in Review</title>')

    // Zero external resources / links
    expect(html).not.toMatch(/https?:\/\//i)
    expect(html).not.toMatch(/<script\b[^>]*\bsrc=/i)
    expect(html).not.toMatch(/<link\b[^>]*\bhref=/i)
    expect(html).not.toMatch(/<img\b/i)

    // XSS protection in HTML markup and embedded JSON
    expect(html).not.toContain('</script><img')
    expect(html).not.toContain('<img src=x')
    expect(html).toContain('&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;')
    expect(html).toContain('\\u003c/script\\u003e\\u003cimg src=x onerror=alert(1)\\u003e')

    // Default lang=zh & theme=light with privacy redaction
    const zhResp = fakeResponse()
    await route.handler(
      fakeRequest({ url: `${ANNUAL_REPORT_HTML_PATH}?year=2026&anonProject=1&hideCost=1` }),
      zhResp.res,
    )
    expect(zhResp.captured.status).toBe(200)
    expect(zhResp.captured.body).toContain('<html lang="zh-CN" data-theme="light">')
    expect(zhResp.captured.body).toContain('<title>dsh-token-usage 2026 年度报告</title>')
    expect(zhResp.captured.body).toContain('Project #1')
    expect(zhResp.captured.body).toContain('***')
  })
})

describe('renderAnnualShareSvg', () => {
  it('renders grid2x2, vertical, and single (cardIndex 0..3) layouts cleanly across themes and locales', async () => {
    const dir = await seedStandardDataDir()
    const { payload } = await fetchJsonReport(dir, `${ANNUAL_REPORT_PATH}?year=2026`, {
      now: () => new Date(2026, 11, 15, 10, 0, 0),
    })

    expect(resolveAnnualShareTheme().dark).toBe(true)

    const grid = renderAnnualShareSvg(payload, {
      layout: 'grid2x2',
      lang: 'zh',
      theme: DARK_THEME,
    })
    expect(grid.width).toBe(1200)
    expect(grid.height).toBe(1180)
    expect(grid.svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="1180" viewBox="0 0 1200 1180">')).toBe(true)
    expect(grid.svg.endsWith('</svg>')).toBe(true)
    expect(grid.svg).toContain('2026 年度报告')

    const vertical = renderAnnualShareSvg(payload, {
      layout: 'vertical',
      lang: 'en',
      theme: LIGHT_THEME,
    })
    expect(vertical.width).toBe(640)
    expect(vertical.height).toBe(2240)
    expect(vertical.svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="2240" viewBox="0 0 640 2240">')).toBe(true)
    expect(vertical.svg.endsWith('</svg>')).toBe(true)
    expect(vertical.svg).toContain('2026 Year in Review')

    for (const cardIndex of [0, 1, 2, 3] as const) {
      const single = renderAnnualShareSvg(payload, {
        layout: 'single',
        cardIndex,
        lang: cardIndex % 2 === 0 ? 'zh' : 'en',
        theme: cardIndex % 2 === 0 ? LIGHT_THEME : DARK_THEME,
      })
      expect(single.width).toBe(640)
      expect(single.height).toBe(620)
      expect(single.svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="620" viewBox="0 0 640 620">')).toBe(true)
      expect(single.svg.endsWith('</svg>')).toBe(true)
    }

    for (const rendered of [grid, vertical]) {
      expect(rendered.svg).not.toContain('<foreignObject')
      expect(rendered.svg).not.toContain('NaN')
      expect(rendered.svg).not.toContain('undefined')
    }
  })

  it('escapes XML special characters and enforces hideCost & anonProject redaction in SVG output', async () => {
    const dir = await seedMaliciousDataDir()
    const { payload: rawPayload } = await fetchJsonReport(dir, `${ANNUAL_REPORT_PATH}?year=2026`, {
      now: () => new Date(2026, 11, 15, 10, 0, 0),
    })

    const unredactedSvg = renderAnnualShareSvg(rawPayload, {
      layout: 'grid2x2',
      lang: 'en',
      theme: DARK_THEME,
    })
    expect(unredactedSvg.svg).not.toContain('<foreignObject')
    expect(unredactedSvg.svg).not.toContain('NaN')
    expect(unredactedSvg.svg).not.toContain('undefined')
    expect(unredactedSvg.svg).not.toContain('m<>&"')
    expect(unredactedSvg.svg).not.toContain('p<>&"')
    expect(unredactedSvg.svg).toContain('m&lt;&gt;&amp;&quot;')
    expect(unredactedSvg.svg).toContain('p&lt;&gt;&amp;&quot;')

    const { payload: redactedPayload } = await fetchJsonReport(
      dir,
      `${ANNUAL_REPORT_PATH}?year=2026&anonProject=1&hideCost=1`,
      {
        now: () => new Date(2026, 11, 15, 10, 0, 0),
        currency: () => 'USD',
      },
    )

    const redactedSvg = renderAnnualShareSvg(redactedPayload, {
      layout: 'grid2x2',
      lang: 'en',
      theme: LIGHT_THEME,
    })
    expect(redactedSvg.svg).not.toContain('<foreignObject')
    expect(redactedSvg.svg).not.toContain('NaN')
    expect(redactedSvg.svg).not.toContain('undefined')
    expect(redactedSvg.svg).toContain('$***')
    expect(redactedSvg.svg).toContain('Project #1')
    expect(redactedSvg.svg).not.toContain('p&lt;&gt;&amp;&quot;')
    expect(redactedSvg.svg).not.toMatch(/\$\d+\.\d{2}/)
  })
})
