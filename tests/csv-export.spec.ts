import { describe, expect, it } from 'vitest'
import {
  buildExportFilename,
  escapeCsvTextCell,
  exportDailyCsv,
  exportModelCsv,
  exportProjectCsv,
  exportProviderCsv,
  exportRecordsCsv,
  exportSessionCsv,
  formatCsvNumberCell,
  formatLocalTimestamp,
  MAX_EXPORT_RECORDS,
  UTF8_BOM,
  type CsvExportContext,
  type ExportRecordEntry,
} from '../src/csv-export.ts'
import { isExportKind } from '../src/wire.ts'

function baseCtx(overrides: Partial<CsvExportContext> = {}): CsvExportContext {
  return {
    lang: 'zh',
    currency: 'CNY',
    usdExchangeRate: 8,
    costReady: true,
    ...overrides,
  }
}

describe('csv-export', () => {
  it('validates export kinds via isExportKind', () => {
    for (const kind of ['daily', 'project', 'model', 'session', 'provider', 'records']) {
      expect(isExportKind(kind)).toBe(true)
    }
    expect(isExportKind('unknown')).toBe(false)
    expect(isExportKind('')).toBe(false)
    expect(isExportKind(123)).toBe(false)
  })

  it('neutralizes formula injection and applies RFC 4180 quoting', () => {
    expect(escapeCsvTextCell('plain')).toBe('plain')
    expect(escapeCsvTextCell('=1+1')).toBe("'=1+1")
    expect(escapeCsvTextCell('+cmd')).toBe("'+cmd")
    expect(escapeCsvTextCell('-10')).toBe("'-10")
    expect(escapeCsvTextCell('@SUM(A1)')).toBe("'@SUM(A1)")
    expect(escapeCsvTextCell('\tcol')).toBe("'\tcol")
    expect(escapeCsvTextCell('\rcol')).toBe('"\'\rcol"')
    expect(escapeCsvTextCell('  =HYPERLINK("x")')).toBe('"\'  =HYPERLINK(""x"")"')
    expect(escapeCsvTextCell('a,b')).toBe('"a,b"')
    expect(escapeCsvTextCell('say "hi"')).toBe('"say ""hi"""')
    expect(escapeCsvTextCell('line1\nline2')).toBe('"line1\nline2"')
    expect(escapeCsvTextCell('  +a,b')).toBe('"\'  +a,b"')
  })

  it('formats numeric CSV cells without commas, symbols, or formula prefixes', () => {
    expect(formatCsvNumberCell(undefined)).toBe('')
    expect(formatCsvNumberCell(Number.NaN)).toBe('')
    expect(formatCsvNumberCell(Number.POSITIVE_INFINITY)).toBe('')
    expect(formatCsvNumberCell(-0)).toBe('0')
    expect(formatCsvNumberCell(-0, 2)).toBe('0.00')
    expect(formatCsvNumberCell(-0.00001, 4)).toBe('0.0000')
    expect(formatCsvNumberCell(1234567)).toBe('1234567')
    expect(formatCsvNumberCell(1.23456, 4)).toBe('1.2346')
    expect(formatCsvNumberCell(98.76, 1)).toBe('98.8')
  })

  it('formats local timestamps deterministically', () => {
    const ms = new Date(2026, 11, 6, 9, 5, 3).getTime()
    expect(formatLocalTimestamp(ms)).toBe('2026-12-06 09:05:03')
    expect(formatLocalTimestamp(Number.NaN)).toBe('')
  })

  it('builds safe ASCII filenames', () => {
    expect(buildExportFilename('daily', '2026-12-06', '2026-12-06')).toBe('token-usage-daily-2026-12-06.csv')
    expect(buildExportFilename('model', '2026-11-30', '2026-12-06')).toBe('token-usage-model-2026-11-30_2026-12-06.csv')
    expect(buildExportFilename('records')).toBe('token-usage-records-all.csv')
    expect(buildExportFilename('provider', '2026-12-01')).toBe('token-usage-provider-2026-12-01_onwards.csv')
    expect(buildExportFilename('session', undefined, '2026-12-06')).toBe('token-usage-session-until_2026-12-06.csv')
  })

  it('exports daily CSV with BOM, CRLF, peak share, FX conversion, and unready cost blanking', () => {
    const rows = [
      {
        day: '2026-12-06',
        totals: { requests: 10, failures: 2, inputTokens: 100, outputTokens: 50, cacheReadTokens: 300, cacheWriteTokens: 100 },
        cost: 16,
        peakCost: 4,
        cacheSavedCost: 8,
      },
      {
        day: '2026-12-07',
        totals: { requests: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        cost: 0,
      },
    ]
    const zh = exportDailyCsv(rows, baseCtx({ lang: 'zh', currency: 'USD', usdExchangeRate: 8 }))
    expect(zh.startsWith(UTF8_BOM)).toBe(true)
    expect(zh.endsWith('\r\n')).toBe(true)
    const zhLines = zh.slice(UTF8_BOM.length).split('\r\n').filter(Boolean)
    expect(zhLines).toEqual([
      '日期,请求数,失败数,总Token,输入,缓存读,缓存写,输出,缓存命中率(%),峰时占比(%),费用(USD),缓存节省(USD)',
      '2026-12-06,10,2,550,100,300,100,50,60.0,25.0,2.0000,1.0000',
      '2026-12-07,1,0,0,0,0,0,0,0.0,0.0,0.0000,0.0000',
    ])

    const enUnready = exportDailyCsv(rows, baseCtx({ lang: 'en', currency: 'CNY', costReady: false }))
    const enLines = enUnready.slice(UTF8_BOM.length).split('\r\n').filter(Boolean)
    expect(enLines[0]).toBe('Date,Requests,Failures,Total Tokens,Input,Cache Read,Cache Write,Output,Cache Hit Rate (%),Peak Cost Share (%),Cost (CNY),Cache Saved (CNY)')
    expect(enLines[1]).toBe('2026-12-06,10,2,550,100,300,100,50,60.0,,,')
  })

  it('exports project, model, session, and provider CSVs in zh and en', () => {
    const projectZh = exportProjectCsv([
      { name: '', sessionCount: 2, totals: { requests: 3, inputTokens: 80, outputTokens: 20, cacheReadTokens: 20, cacheWriteTokens: 0 }, cost: 4 },
    ], baseCtx({ lang: 'zh' }))
    expect(projectZh.slice(UTF8_BOM.length).split('\r\n').filter(Boolean)).toEqual([
      '项目,会话数,请求数,总Token,输入,缓存读,缓存写,输出,缓存命中率(%),费用(CNY)',
      '未归属,2,3,120,80,20,0,20,20.0,4.0000',
    ])
    const projectEn = exportProjectCsv([
      { name: '', sessionCount: 1, totals: { requests: 1, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: 1 },
    ], baseCtx({ lang: 'en' }))
    expect(projectEn.slice(UTF8_BOM.length).split('\r\n').filter(Boolean)).toEqual([
      'Project,Sessions,Requests,Total Tokens,Input,Cache Read,Cache Write,Output,Cache Hit Rate (%),Cost (CNY)',
      'Untitled,1,1,15,10,0,0,5,0.0,1.0000',
    ])

    const modelCsv = exportModelCsv([
      {
        model: '=evil-model',
        totals: { requests: 5, failures: 1, inputTokens: 50, outputTokens: 25, cacheReadTokens: 50, cacheWriteTokens: 0 },
        cost: 2.5,
        cacheSavedCost: 1.25,
        perf: { tokensPerSec: 42.34, firstTokenMs: 312.6, latencyMs: 1200, timedRequests: 5, samples: 5 },
      },
      {
        model: 'deepseek-chat',
        totals: { requests: 1, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        cost: 0.5,
      },
    ], baseCtx({ lang: 'en' }))
    expect(modelCsv.slice(UTF8_BOM.length).split('\r\n').filter(Boolean)).toEqual([
      'Model,Requests,Failures,Total Tokens,Input,Cache Read,Cache Write,Output,Cache Hit Rate (%),Avg TTFT (ms),Avg Speed (tok/s),Cost (CNY),Cache Saved (CNY)',
      "'=evil-model,5,1,125,50,50,0,25,50.0,313,42.3,2.5000,1.2500",
      'deepseek-chat,1,0,15,10,0,0,5,0.0,,,0.5000,0.0000',
    ])

    const activeMs = new Date(2026, 11, 6, 14, 30, 0).getTime()
    const sessionCsv = exportSessionCsv([
      {
        sessionId: 's1',
        title: 'My, "Quoted" Session',
        cwd: 'D:/Code/repo/.dsh/gitworktree/feat',
        childCount: 2,
        totals: { requests: 4, inputTokens: 100, outputTokens: 20, cacheReadTokens: 100, cacheWriteTokens: 0 },
        cost: 8,
        firstTime: activeMs - 1000,
        lastTime: activeMs,
      },
    ], baseCtx({ lang: 'zh' }))
    expect(sessionCsv.slice(UTF8_BOM.length).split('\r\n').filter(Boolean)).toEqual([
      '会话ID,标题,项目,子代理数,请求数,总Token,输入,缓存读,缓存写,输出,缓存命中率(%),最后活跃时间,费用(CNY),实际用时(ms),模型用时(ms),工具用时(ms),轮次,平均首字(ms)',
      's1,"My, ""Quoted"" Session",repo,2,4,220,100,100,0,20,50.0,2026-12-06 14:30:00,8.0000,,,,,',
    ])

    const timedSessionCsv = exportSessionCsv([
      {
        sessionId: 's-timed',
        title: 'Timed Session',
        cwd: '/work/demo',
        childCount: 1,
        totals: {
          requests: 3,
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 200,
          cacheWriteTokens: 0,
          perfStreamCount: 2,
          perfStreamFirstMsSum: 900,
        },
        cost: 3.2,
        firstTime: activeMs - 60_000,
        lastTime: activeMs,
        executionTiming: {
          wallMs: 42_500.4,
          llmMs: 28_000.2,
          toolMs: 19_400.6,
          ttftMs: 1_200,
          decodeMs: 26_800,
          turns: 4,
          steps: 6,
          activeTurnCount: 0,
          contributingSessions: 2,
        },
      },
    ], baseCtx({ lang: 'en' }))
    expect(timedSessionCsv.slice(UTF8_BOM.length).split('\r\n').filter(Boolean)).toEqual([
      'Session ID,Title,Project,Subagents,Requests,Total Tokens,Input,Cache Read,Cache Write,Output,Cache Hit Rate (%),Last Active,Cost (CNY),Wall Time (ms),LLM Time (ms),Tool Time (ms),Turns,Avg TTFT (ms)',
      's-timed,Timed Session,demo,1,3,350,100,200,0,50,66.7,2026-12-06 14:30:00,3.2000,42500,28000,19401,4,450',
    ])

    const providerCsv = exportProviderCsv([
      { provider: 'ds-main', totals: { requests: 2, failures: 0, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: 1, cacheSavedCost: 0.5 },
      { provider: '', totals: { requests: 1, failures: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: 0 },
    ], { ...baseCtx({ lang: 'en' }), providerNames: { 'ds-main': 'DeepSeek Official' } })
    expect(providerCsv.slice(UTF8_BOM.length).split('\r\n').filter(Boolean)).toEqual([
      'Provider,Route Key,Requests,Failures,Total Tokens,Input,Cache Read,Cache Write,Output,Cache Hit Rate (%),Billing Status,Cost (CNY),Cache Saved (CNY)',
      'DeepSeek Official,ds-main,2,0,15,10,0,0,5,0.0,Included,1.0000,0.5000',
      'Unattributed,,1,1,0,0,0,0,0,0.0,Included,0.0000,0.0000',
    ])

    const providerZh = exportProviderCsv([
      { provider: 'sub-plan', totals: { requests: 3, failures: 0, inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: 0, costExcluded: true },
      { provider: 'ds-main', totals: { requests: 1, failures: 0, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: 1 },
    ], { ...baseCtx({ lang: 'zh' }), providerNames: { 'sub-plan': '包月订阅' } })
    expect(providerZh.slice(UTF8_BOM.length).split('\r\n').filter(Boolean)).toEqual([
      '供应商,路由键,请求数,失败数,总Token,输入,缓存读,缓存写,输出,缓存命中率(%),计费状态,费用(CNY),缓存节省(CNY)',
      '包月订阅,sub-plan,3,0,150,100,0,0,50,0.0,不计入,0.0000,0.0000',
      'ds-main,ds-main,1,0,15,10,0,0,5,0.0,计入,1.0000,0.0000',
    ])
  })

  it('truncates records CSV to the latest MAX_EXPORT_RECORDS in ascending time order', () => {
    const baseTime = new Date(2026, 11, 6, 0, 0, 0).getTime()
    const total = MAX_EXPORT_RECORDS + 5
    const entries: ExportRecordEntry[] = Array.from({ length: total }, (_, idx) => {
      // Reverse input order to verify explicit ascending sort before slicing newest rows.
      const seq = total - 1 - idx
      return {
        record: {
          requestId: `req-${seq}`,
          time: baseTime + seq * 1000,
          sessionId: `s-${seq}`,
          model: 'deepseek-chat',
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 10 },
          latencyMs: 250.4,
        },
        project: 'demo',
        sessionTitle: 'Demo',
        model: 'deepseek-chat',
        providerName: 'DeepSeek',
        isPeak: seq % 2 === 0,
        costRmb: 0.1234,
      }
    })
    const result = exportRecordsCsv(entries, baseCtx({ lang: 'en' }))
    expect(result.truncated).toBe(true)
    const lines = result.csv.slice(UTF8_BOM.length).split('\r\n').filter(Boolean)
    expect(lines).toHaveLength(MAX_EXPORT_RECORDS + 1)
    expect(lines[0]).toBe('Time,Kind,Project,Session ID,Session Title,Model,Provider,Total Tokens,Input,Cache Read,Cache Write,Output,Cache Hit Rate (%),Peak/Off-Peak,Latency (ms),Billing Status,Cost (CNY),First Token Latency (ms)')
    // Oldest kept should be seq = 5; newest kept should be seq = total - 1.
    expect(lines[1]).toContain(',s-5,')
    expect(lines[MAX_EXPORT_RECORDS]).toContain(`,s-${total - 1},`)
  })

  it('renders Billing Status column in zh and en for excluded records CSV rows', () => {
    const t = new Date(2026, 11, 6, 10, 0, 0).getTime()
    const entries: ExportRecordEntry[] = [
      {
        record: {
          requestId: 'r-included',
          time: t,
          sessionId: 's1',
          model: 'deepseek-chat',
          provider: 'ds-main',
          usage: { inputTokens: 100, outputTokens: 50 },
        },
        project: 'demo',
        sessionTitle: 'Demo',
        model: 'deepseek-chat',
        providerName: 'DeepSeek',
        isPeak: true,
        costRmb: 1.5,
      },
      {
        record: {
          requestId: 'r-excluded',
          time: t + 1000,
          sessionId: 's1',
          model: 'deepseek-chat',
          provider: 'sub-plan',
          usage: { inputTokens: 200, outputTokens: 100 },
        },
        project: 'demo',
        sessionTitle: 'Demo',
        model: 'deepseek-chat',
        providerName: 'Sub Plan',
        isPeak: true,
        costRmb: 0,
        costExcluded: true,
      },
    ]

    const zhLines = exportRecordsCsv(entries, baseCtx({ lang: 'zh' })).csv.slice(UTF8_BOM.length).split('\r\n').filter(Boolean)
    expect(zhLines[0]).toBe('时间,类型,项目,会话ID,会话标题,模型,供应商,总Token,输入,缓存读,缓存写,输出,缓存命中率(%),峰谷,延迟(ms),计费状态,费用(CNY),首字延迟(ms)')
    expect(zhLines[1]).toContain(',峰时,,计入,1.5000,')
    expect(zhLines[2]).toContain(',峰时,,不计入,0.0000,')

    const enLines = exportRecordsCsv(entries, baseCtx({ lang: 'en' })).csv.slice(UTF8_BOM.length).split('\r\n').filter(Boolean)
    expect(enLines[1]).toContain(',Peak,,Included,1.5000,')
    expect(enLines[2]).toContain(',Peak,,Not included,0.0000,')
  })

  it('exports firstTokenLatencyMs on records CSV rows when available', () => {
    const t = new Date(2026, 11, 6, 10, 0, 0).getTime()
    const { csv } = exportRecordsCsv([
      {
        record: {
          requestId: 'r-ttft',
          time: t,
          sessionId: 's1',
          model: 'deepseek-chat',
          provider: 'deepseek-official',
          usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 100 },
          latencyMs: 2450.2,
          firstTokenLatencyMs: 382.7,
        },
        project: 'demo',
        sessionTitle: 'TTFT Test',
        model: 'deepseek-chat',
        providerName: 'DeepSeek',
        isPeak: false,
        costRmb: 0.05,
      },
    ], baseCtx({ lang: 'en' }))
    const lines = csv.slice(UTF8_BOM.length).split('\r\n').filter(Boolean)
    expect(lines[1]).toMatch(/,2450,Included,0\.0500,383$/)
  })

  it('keeps sub-cent costs as raw four-decimal numbers in CSV (never "<0.01")', () => {
    const t = new Date(2026, 11, 6, 10, 0, 0).getTime()
    const { csv } = exportRecordsCsv([
      {
        record: {
          time: t,
          sessionId: 's-tiny',
          model: 'deepseek-chat',
          provider: 'deepseek-official',
          usage: { inputTokens: 20, outputTokens: 10 },
        },
        project: 'demo',
        sessionTitle: 'Tiny',
        model: 'deepseek-chat',
        providerName: 'DeepSeek',
        isPeak: undefined,
        costRmb: 0.0034,
      },
    ], baseCtx({ lang: 'zh' }))
    expect(csv).toContain(',计入,0.0034')
    expect(csv).not.toContain('<0.01')
  })
})
