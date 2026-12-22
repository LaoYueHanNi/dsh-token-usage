/**
 * Server-side & pure engine tests for Tool / MCP Token Attribution:
 * - source classification (mcp / builtin / plugin) and proportional schema weights
 * - span-based retention across normal steps, compaction/prune, and compaction/end
 * - fork-boundary isolation (session/end-seed { inherited: true })
 * - strict privacy sanitization (zero arguments, file paths, or output bodies persisted/emitted)
 * - pricing integrity (multi-currency global normalization, unpriced -> null)
 * - legacy snapshot backwards compatibility & lazy backfill
 * - contextHealthEnabled === false zero-overhead gating via stats-route
 */

import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { ContextHealthService, type SessionEventLike } from '../src/context-health-service.ts'
import { coerceContextHealthRollupSummary, readRollup, ROLLUP_AGGREGATE_FORMAT, writeRollup } from '../src/rollup.ts'
import { PRICING_CCSA_FILE } from '../src/pricing.ts'
import { SessionMetaStore } from '../src/session-meta.ts'
import { buildGlobalContextHealthOverview, summarizeRecords } from '../src/stats.ts'
import { createStatsRoute } from '../src/stats-route.ts'
import { decodeSessionDetailStats, decodeWholeStats } from '../src/client/stats-client.ts'
import { buildGlobalToolAttributionOverview } from '../src/tool-attribution.ts'
import type { UsageRecord } from '../src/usage-record.ts'
import { STATS_PATH, encodeStatsQuery, type SessionUsageRow } from '../src/wire.ts'

const PRICING_FIXTURE = {
  version: 11,
  updatedAt: 1_780_000_000,
  currency: 'RMB' as const,
  usdExchangeRate: 7.2,
  models: [{
    modelId: 'deepseek-chat',
    inputCostPerMillion: 2.0,
    outputCostPerMillion: 8.0,
    cacheReadCostPerMillion: 0.2,
    cacheWriteCostPerMillion: 2.0,
  }],
}

async function makeTempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'dsh-tool-attr-'))
}

function fakeRequest(url: string): IncomingMessage {
  return { method: 'GET', url, headers: {} } as unknown as IncomingMessage
}

function fakeResponse(): { res: ServerResponse; captured: { status: number; body: string } } {
  const captured = { status: 0, body: '' }
  const res = {
    writeHead: (status: number) => {
      captured.status = status
    },
    end: (chunk?: unknown) => {
      if (captured.status === 0) captured.status = 200
      captured.body = typeof chunk === 'string' ? chunk : chunk != null ? String(chunk) : ''
    },
  } as unknown as ServerResponse
  return { res, captured }
}

function makeFakeSession(id: string, events: readonly SessionEventLike[], maxTokens = 8192): Session {
  return {
    id,
    seq: events.length,
    eventAt: (idx: number) => events[idx],
    requestHeader: () => ({ config: { maxTokens } }),
  } as unknown as Session
}

function makeService(
  dir: string,
  meta: SessionMetaStore,
  sessions: readonly Session[] = [],
  currency: 'CNY' | 'USD' = 'CNY',
): ContextHealthService {
  const fakeCtx = {
    sessions: { list: () => sessions },
    get: (name: string) => {
      if (name === 'tokenMeter') {
        return {
          contextPressure: () => ({ pressureTokens: 32_000, contextWindow: 128_000 }),
        }
      }
      return undefined
    },
  } as unknown as Context
  return new ContextHealthService({
    ctx: fakeCtx,
    currentDir: () => dir,
    currentMeta: () => meta,
    currency: () => currency,
    config: () => undefined,
    isSessionStreaming: () => false,
  })
}

describe('Tool / MCP Token Attribution', () => {
  it('attributes MCP/builtin/plugin origins, schema weights, buckets, spans across prune/compaction, and strips all private payloads', async () => {
    const dir = await makeTempDir()
    await writeFile(join(dir, PRICING_CCSA_FILE), JSON.stringify(PRICING_FIXTURE))
    await writeRollup(dir, { upto: '2026-01-01', ...summarizeRecords([]) })
    const meta = new SessionMetaStore(dir)

    const secretArgPath = '/Users/alice/.ssh/id_rsa_private_key'
    const secretQueryToken = 'ghp_SUPER_SECRET_TOKEN_1234567890'
    const secretToolBody = 'CONFIDENTIAL_PRODUCTION_SECRET_LINE_'

    // Tool definitions include an unused MCP tool (`delete_issue`) in addition to `search_issues`
    const headerTools = [
      {
        name: 'mcp__github__search_issues',
        description: 'Search issues ' + 'd'.repeat(1_200),
        parameters: { type: 'object', properties: { query: { type: 'string' } } },
      },
      {
        name: 'mcp__github__delete_issue',
        description: 'Delete issue ' + 'e'.repeat(1_600),
        parameters: { type: 'object', properties: { id: { type: 'number' } } },
      },
      {
        name: 'read_file',
        description: 'Read local file ' + 'f'.repeat(400),
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
      },
      {
        name: 'my_custom_lint',
        description: 'Custom plugin linter ' + 'g'.repeat(400),
        parameters: { type: 'object' },
      },
    ]

    const events: SessionEventLike[] = [
      {
        seq: 0,
        type: 'request/header',
        time: 1_700_000_000_000,
        data: { header: { config: { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 8192 }, tools: headerTools } },
      },
      { seq: 1, type: 'user/message', time: 1_700_000_000_500, surfaceOp: 'append', data: { content: 'Inspect repo issues' } },
      // Step 0 -> 1
      {
        seq: 2,
        type: 'assistant/message',
        time: 1_700_000_001_000,
        surfaceOp: 'append',
        data: { message: { id: 'm-0', source: { provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: 'checking' }] }, usage: { inputTokens: 2_000, outputTokens: 100 } },
      },
      // Call 1: mcp__github__search_issues (~22K tokens -> bucket3 >=20K)
      {
        seq: 3,
        type: 'tool/call',
        time: 1_700_000_001_100,
        data: { callId: 'call-mcp-1', name: 'mcp__github__search_issues', arguments: { query: secretQueryToken } },
      },
      {
        seq: 4,
        type: 'tool/result',
        time: 1_700_000_001_200,
        surfaceOp: 'append',
        data: { callId: 'call-mcp-1', name: 'mcp__github__search_issues', content: (secretToolBody + 'X').repeat(2_350) },
      },
      // Step 1 -> 2 (turn 1 continues, sees call-mcp-1)
      {
        seq: 5,
        type: 'assistant/message',
        time: 1_700_000_002_000,
        surfaceOp: 'append',
        data: { message: { id: 'm-1', source: { provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: 'reading file' }] }, usage: { inputTokens: 2_000, cacheReadTokens: 22_000, outputTokens: 100 } },
      },
      // Call 2: read_file (~5K tokens -> bucket1 2–8K)
      {
        seq: 6,
        type: 'tool/call',
        time: 1_700_000_002_100,
        data: { callId: 'call-read-1', name: 'read_file', arguments: { path: secretArgPath } },
      },
      {
        seq: 7,
        type: 'tool/result',
        time: 1_700_000_002_200,
        surfaceOp: 'append',
        data: { callId: 'call-read-1', name: 'read_file', content: secretArgPath + ' ' + 'a'.repeat(20_000) },
      },
      // Step 2 -> 3 (sees both call-mcp-1 and call-read-1)
      {
        seq: 8,
        type: 'assistant/message',
        time: 1_700_000_003_000,
        surfaceOp: 'append',
        data: { message: { id: 'm-2', source: { provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: 'done turn 1' }] }, usage: { inputTokens: 5_000, cacheReadTokens: 24_000, outputTokens: 100 } },
      },
      // Turn 2 starts: compaction/prune shrinks seq 4 down to ~15 tokens!
      { seq: 9, type: 'user/message', time: 1_700_000_004_000, surfaceOp: 'append', data: { content: 'Now run lint' } },
      { seq: 10, type: 'compaction/prune', time: 1_700_000_004_100, data: {} },
      {
        seq: 11,
        type: 'tool/result',
        time: 1_700_000_004_200,
        surfaceOp: { startSeq: 4, endSeq: 4 },
        data: { callId: 'call-mcp-1', name: 'mcp__github__search_issues', content: '[pruned output]' },
      },
      // Call 3: my_custom_lint (~400 tokens -> bucket0 <2K) on Turn 2
      {
        seq: 12,
        type: 'tool/call',
        time: 1_700_000_004_300,
        data: { callId: 'call-plugin-1', name: 'my_custom_lint', arguments: { secretArgPath } },
      },
      {
        seq: 13,
        type: 'tool/result',
        time: 1_700_000_004_400,
        surfaceOp: 'append',
        data: { callId: 'call-plugin-1', name: 'my_custom_lint', content: 'lint ok ' + 'z'.repeat(1_200) },
      },
      // Step 3 -> 4 (sees pruned call-mcp-1 (~4 tok), full call-read-1 (~5K), full call-plugin-1 (~300 tok))
      {
        seq: 14,
        type: 'assistant/message',
        time: 1_700_000_005_000,
        surfaceOp: 'append',
        data: { message: { id: 'm-3', source: { provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: 'lint ok' }] }, usage: { inputTokens: 1_000, cacheReadTokens: 8_000, outputTokens: 100 } },
      },
      // Compaction compacts seqs 1..14 away! Step 4 happens after compaction so old tool results incur 0 post-compaction reads.
      { seq: 15, type: 'compaction/summary', time: 1_700_000_006_000, data: { shadowedTokenCount: 10_000 } },
      { seq: 16, type: 'user/message', time: 1_700_000_006_100, surfaceOp: { startSeq: 1, endSeq: 14 }, data: { content: 'summary checkpoint' } },
      { seq: 17, type: 'compaction/end', time: 1_700_000_006_200, data: {} },
      {
        seq: 18,
        type: 'assistant/message',
        time: 1_700_000_007_000,
        surfaceOp: 'append',
        data: { message: { id: 'm-4', source: { provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: 'fresh post-compaction step' }] }, usage: { inputTokens: 3_000, outputTokens: 100 } },
      },
    ]

    const records: UsageRecord[] = [0, 1, 2, 3, 4].map(i => ({
      requestId: `m-${String(i)}`,
      time: 1_700_000_001_000 + i * 1_000,
      sessionId: 'sess-attr',
      model: 'deepseek-chat',
      provider: 'deepseek',
      usage: { inputTokens: 2_000, outputTokens: 100, cacheReadTokens: 8_000 },
    }))

    const session = makeFakeSession('sess-attr', events)
    const service = makeService(dir, meta, [session], 'CNY')
    const snapshot = await service.onSessionSettled(session, records)

    expect(snapshot).toBeDefined()
    const attr = snapshot!.toolAttribution
    expect(attr).toBeDefined()
    expect(attr!.totalCalls).toBe(3)
    expect(attr!.items).toHaveLength(3)
    expect(attr!.rereadCost).not.toBeNull()
    expect(attr!.rereadCost!).toBeGreaterThan(0)

    const mcpItem = attr!.items.find(i => i.toolName === 'mcp__github__search_issues')
    const builtinItem = attr!.items.find(i => i.toolName === 'read_file')
    const pluginItem = attr!.items.find(i => i.toolName === 'my_custom_lint')

    expect(mcpItem).toBeDefined()
    expect(mcpItem!.sourceKind).toBe('mcp')
    expect(mcpItem!.serverName).toBe('github')
    expect(mcpItem!.sourceId).toBe('mcp:github')
    expect(mcpItem!.sourceName).toBe('MCP · github')
    // Pre-prune original size (~22K) stayed in bucket 3 (>=20K) even after compaction/prune!
    expect(mcpItem!.sizeBuckets).toEqual([0, 0, 0, 1])
    expect(mcpItem!.totalOutTokens).toBeGreaterThan(20_000)
    // Spans: full size across steps [1, 3) = 2 steps, then pruned size (~4 tok) across step [3, 4) = 1 step -> retained 3 turns
    // Notice post-compaction step m-4 (index 4) adds ZERO extra re-read!
    expect(mcpItem!.retainedTurnsSum).toBe(3)
    expect(mcpItem!.peakRetainedTurns).toBe(3)
    expect(mcpItem!.peakRereadTokens).toBe(mcpItem!.rereadTokens)
    expect(mcpItem!.peakRereadOutTokens).toBe(mcpItem!.totalOutTokens)
    expect(mcpItem!.peakRereadTurns).toBe(3)
    expect(mcpItem!.rereadTokens).toBeLessThan(mcpItem!.totalOutTokens * 3)
    expect(mcpItem!.rereadTokens).toBeGreaterThanOrEqual(mcpItem!.totalOutTokens * 2)
    expect(mcpItem!.topCalls?.[0]?.turnNumber).toBe(1)

    expect(builtinItem?.sourceKind).toBe('builtin')
    expect(builtinItem?.sizeBuckets).toEqual([0, 1, 0, 0]) // ~5K -> 2-8K
    expect(builtinItem?.retainedTurnsSum).toBe(2) // steps [2, 4)

    expect(pluginItem?.sourceKind).toBe('plugin')
    expect(pluginItem?.sizeBuckets).toEqual([1, 0, 0, 0]) // <2K
    expect(pluginItem?.retainedTurnsSum).toBe(1) // step [3, 4)
    expect(pluginItem?.topCalls?.[0]?.turnNumber).toBe(2)

    // schemaTokensBySource includes unused `mcp__github__delete_issue` too, exceeding called tool's own schema!
    expect(attr!.schemaTokensBySource?.['mcp:github']).toBeDefined()
    expect(mcpItem!.schemaTokens).toBeGreaterThan(0)
    expect(attr!.schemaTokensBySource!['mcp:github']!).toBeGreaterThan(mcpItem!.schemaTokens!)

    // Privacy Red Line: ZERO secrets, raw paths, args, or output bodies anywhere in snapshot/sessions.json/rollup.json
    const snapJson = JSON.stringify(attr)
    const sessionsJson = await readFile(join(dir, 'sessions.json'), 'utf8')
    const rollupJson = await readFile(join(dir, 'rollup.json'), 'utf8')
    for (const serialized of [snapJson, sessionsJson, rollupJson]) {
      expect(serialized).not.toContain(secretArgPath)
      expect(serialized).not.toContain(secretQueryToken)
      expect(serialized).not.toContain(secretToolBody)
      expect(serialized).not.toContain('[pruned output]')
      expect(serialized).not.toContain('targetSummary')
      expect(serialized).not.toContain('arguments')
    }
  })

  it('excludes fork-inherited prefix tool calls so forked sessions never double-count parent tools', async () => {
    const dir = await makeTempDir()
    await writeFile(join(dir, PRICING_CCSA_FILE), JSON.stringify(PRICING_FIXTURE))
    const meta = new SessionMetaStore(dir)

    const events: SessionEventLike[] = [
      { seq: 0, type: 'request/header', data: { header: { config: { model: 'deepseek-chat' }, tools: [] } } },
      { seq: 1, type: 'user/message', surfaceOp: 'append', data: { content: 'parent turn' } },
      { seq: 2, type: 'assistant/message', surfaceOp: 'append', data: { message: { id: 'p-1', source: { model: 'deepseek-chat' } }, usage: { inputTokens: 1000, outputTokens: 50 } } },
      { seq: 3, type: 'tool/call', data: { callId: 'parent-call', name: 'mcp__linear__list_issues', arguments: { id: 'p' } } },
      { seq: 4, type: 'tool/result', surfaceOp: 'append', data: { callId: 'parent-call', name: 'mcp__linear__list_issues', content: 'PARENT_ONLY_DATA '.repeat(300) } },
      // Fork boundary! Everything <= index 5 is inherited from parent.
      { seq: 5, type: 'session/end-seed', data: { inherited: true } },
      // Own child turn
      { seq: 6, type: 'user/message', surfaceOp: 'append', data: { content: 'child turn' } },
      { seq: 7, type: 'assistant/message', surfaceOp: 'append', data: { message: { id: 'c-1', source: { model: 'deepseek-chat' } }, usage: { inputTokens: 3000, outputTokens: 60 } } },
      { seq: 8, type: 'tool/call', data: { callId: 'child-call', name: 'grep', arguments: { pattern: 'foo' } } },
      { seq: 9, type: 'tool/result', surfaceOp: 'append', data: { callId: 'child-call', name: 'grep', content: 'child match '.repeat(120) } },
      { seq: 10, type: 'assistant/message', surfaceOp: 'append', data: { message: { id: 'c-2', source: { model: 'deepseek-chat' } }, usage: { inputTokens: 3500, outputTokens: 60 } } },
    ]
    const records: UsageRecord[] = [{
      requestId: 'c-1',
      time: 1_700_000_001_000,
      sessionId: 'fork-child',
      model: 'deepseek-chat',
      provider: 'deepseek',
      usage: { inputTokens: 3000, outputTokens: 60 },
    }, {
      requestId: 'c-2',
      time: 1_700_000_002_000,
      sessionId: 'fork-child',
      model: 'deepseek-chat',
      provider: 'deepseek',
      usage: { inputTokens: 3500, outputTokens: 60 },
    }]

    const session = makeFakeSession('fork-child', events)
    const service = makeService(dir, meta, [session], 'CNY')
    const snap = await service.getSnapshot({
      sessionId: 'fork-child',
      records,
      pricing: await (await import('../src/pricing.ts')).readPricingContext(dir),
      currency: 'CNY',
      costState: 'ready',
    })

    expect(snap?.toolAttribution?.totalCalls).toBe(1)
    expect(snap?.toolAttribution?.items.map(i => i.toolName)).toEqual(['grep'])
    expect(snap?.toolAttribution?.items[0]?.retainedTurnsSum).toBe(1)
  })

  it('degrades unpriced models cleanly (rereadCost: null) and strips rogue fields on coerceContextHealthRollupSummary', async () => {
    const dir = await makeTempDir()
    const meta = new SessionMetaStore(dir)
    const events: SessionEventLike[] = [
      { seq: 0, type: 'user/message', surfaceOp: 'append', data: { content: 'hi' } },
      { seq: 1, type: 'assistant/message', surfaceOp: 'append', data: { message: { id: 'u-1', source: { model: 'local-unpriced-model' } }, usage: { inputTokens: 1000, outputTokens: 40 } } },
      { seq: 2, type: 'tool/call', data: { callId: 'c-unpriced', name: 'mcp__local__query', arguments: { path: '/tmp/x' } } },
      { seq: 3, type: 'tool/result', surfaceOp: 'append', data: { callId: 'c-unpriced', name: 'mcp__local__query', content: 'result '.repeat(600) } },
      { seq: 4, type: 'assistant/message', surfaceOp: 'append', data: { message: { id: 'u-2', source: { model: 'local-unpriced-model' } }, usage: { inputTokens: 2000, outputTokens: 40 } } },
    ]
    const records: UsageRecord[] = [1, 2].map(n => ({
      requestId: `u-${String(n)}`,
      time: 1_700_000_000_000 + n * 1000,
      sessionId: 'sess-unpriced',
      model: 'local-unpriced-model',
      usage: { inputTokens: 1000, outputTokens: 40 },
    }))
    const session = makeFakeSession('sess-unpriced', events)
    const service = makeService(dir, meta, [session], 'CNY')
    const snap = await service.onSessionSettled(session, records)

    expect(snap?.pricingReliable).toBe(false)
    expect(snap?.toolAttribution?.totalCalls).toBe(1)
    expect(snap?.toolAttribution?.rereadCost).toBeNull()
    expect(snap?.toolAttribution?.items[0]?.rereadCost).toBeNull()
    expect(snap?.toolAttribution?.items[0]?.topCalls?.[0]?.rereadCost).toBeNull()

    // Adversarial coercion check: injected secret fields must never survive `coerceContextHealthRollupSummary`.
    const coerced = coerceContextHealthRollupSummary({
      version: 1,
      peakContextTokens: 40_000,
      avoidableWaste: null,
      prefixRetention: 0.8,
      staleDragCost: null,
      effectivePressure: 0.3,
      healthLevel: 'ok',
      toolAttribution: {
        totalCalls: 2,
        totalOutTokens: 5_000,
        rereadTokens: 10_000,
        rereadCost: null,
        secretArgsLeak: 'MUST_DROP',
        tools: [{
          toolName: 'read_file\nnewline_attempt',
          sourceKind: 'builtin',
          sourceId: 'builtin',
          sourceName: 'builtin',
          calls: 2,
          totalOutTokens: 5_000,
          peakOutTokens: 3_000,
          retainedTurnsSum: 4,
          rereadTokens: 10_000,
          rereadCost: null,
          sizeBuckets: [0, 2, 0, 0],
          targetSummary: '/secret/home/key',
          arguments: { secret: '123' },
          output: 'RAW BODY TEXT',
        }],
      },
    })
    expect(coerced?.toolAttribution).toBeDefined()
    const cleanJson = JSON.stringify(coerced!.toolAttribution)
    expect(cleanJson).not.toContain('MUST_DROP')
    expect(cleanJson).not.toContain('/secret/home/key')
    expect(cleanJson).not.toContain('RAW BODY TEXT')
    expect(cleanJson).not.toContain('targetSummary')
    expect(cleanJson).not.toContain('\n')
    expect(coerced!.toolAttribution!.tools[0]?.toolName).toBe('read_file newline_attempt')
  })

  it('aggregates global ranking across mixed CNY/USD currencies without double-counting static schema tokens and tolerates legacy summaries', () => {
    const baseHealth = {
      version: 1 as const,
      peakContextTokens: 60_000,
      avoidableWaste: 0.5,
      prefixRetention: 0.7,
      staleDragCost: 0.4,
      effectivePressure: 0.5,
      healthLevel: 'warn' as const,
      pricingReliable: true,
    }
    const rows: SessionUsageRow[] = [
      {
        sessionId: 's-cny',
        title: 'CNY session',
        totals: { requests: 5, inputTokens: 10_000, outputTokens: 1_000, cacheReadTokens: 20_000, cacheWriteTokens: 0 },
        cost: 2.0,
        firstTime: 100,
        lastTime: 1_000,
        contextHealth: {
          ...baseHealth,
          currency: 'CNY',
          toolAttribution: {
            totalCalls: 2,
            totalOutTokens: 10_000,
            rereadTokens: 30_000,
            rereadCost: 0.72,
            schemaTokensBySource: { 'mcp:github': 2_500 },
            tools: [{
              toolName: 'mcp__github__get_issue',
              sourceKind: 'mcp',
              sourceId: 'mcp:github',
              sourceName: 'MCP · github',
              serverName: 'github',
              calls: 2,
              schemaTokens: 1_200,
              totalOutTokens: 10_000,
              peakOutTokens: 7_000,
              retainedTurnsSum: 6,
              rereadTokens: 30_000,
              rereadCost: 0.72,
              sizeBuckets: [0, 2, 0, 0],
            }],
          },
        },
      },
      {
        sessionId: 's-usd',
        title: 'USD session',
        totals: { requests: 4, inputTokens: 8_000, outputTokens: 800, cacheReadTokens: 15_000, cacheWriteTokens: 0 },
        cost: 1.0,
        firstTime: 200,
        lastTime: 2_000,
        contextHealth: {
          ...baseHealth,
          currency: 'USD',
          toolAttribution: {
            totalCalls: 1,
            totalOutTokens: 5_000,
            rereadTokens: 15_000,
            rereadCost: 0.10, // USD 0.10 * 7.2 = CNY 0.72
            schemaTokensBySource: { 'mcp:github': 2_600 },
            tools: [{
              toolName: 'mcp__github__get_issue',
              sourceKind: 'mcp',
              sourceId: 'mcp:github',
              sourceName: 'MCP · github',
              serverName: 'github',
              calls: 1,
              schemaTokens: 1_250,
              totalOutTokens: 5_000,
              peakOutTokens: 5_000,
              retainedTurnsSum: 3,
              rereadTokens: 15_000,
              rereadCost: 0.10,
              sizeBuckets: [0, 1, 0, 0],
            }],
          },
        },
      },
      {
        sessionId: 's-legacy',
        title: 'Legacy summary without toolAttribution',
        totals: { requests: 2, inputTokens: 3_000, outputTokens: 300, cacheReadTokens: 5_000, cacheWriteTokens: 0 },
        cost: 0.5,
        firstTime: 50,
        lastTime: 500,
        contextHealth: {
          peakContextTokens: 20_000,
          avoidableWaste: 0.1,
          prefixRetention: 0.85,
          staleDragCost: 0.05,
          effectivePressure: 0.2,
          healthLevel: 'ok',
        },
      },
    ]

    const overview = buildGlobalContextHealthOverview(rows, {
      displayCurrency: 'CNY',
      usdExchangeRate: 7.2,
    })
    const ta = overview.toolAttribution
    expect(ta).toBeDefined()
    expect(ta!.currency).toBe('CNY')
    expect(ta!.totalCalls).toBe(3)
    expect(ta!.totalOutTokens).toBe(15_000)
    expect(ta!.rereadTokens).toBe(45_000)
    expect(ta!.rereadCost).toBeCloseTo(1.44, 6)
    expect(ta!.items).toHaveLength(1)
    // Latest schemaTokens is taken (1_250 from s-usd at lastTime=2_000), NOT summed across sessions!
    expect(ta!.items[0]?.schemaTokens).toBe(1_250)
    expect(ta!.schemaTokensBySource?.['mcp:github']).toBe(2_600)
    expect(ta!.items[0]?.avgRetainedTurns).toBeCloseTo(3, 6)
    expect(ta!.items[0]?.topSessions).toHaveLength(2)
    expect(ta!.sourceTopSessions?.['mcp:github']).toHaveLength(2)

    // Legacy-only dataset yields `toolAttribution === undefined` seamlessly.
    const legacyOnly = buildGlobalToolAttributionOverview([rows[2]!], {
      displayCurrency: 'CNY',
      usdExchangeRate: 7.2,
    })
    expect(legacyOnly).toBeUndefined()
  })

  it('wires toolAttribution through stats-route only when contextHealthEnabled is true and backfills missing rollup fields', async () => {
    const dir = await makeTempDir()
    await writeFile(join(dir, PRICING_CCSA_FILE), JSON.stringify(PRICING_FIXTURE))
    const records: UsageRecord[] = [{
      requestId: 'r-1',
      time: Date.UTC(2026, 2, 10, 4, 0, 0),
      sessionId: 'root-route',
      model: 'deepseek-chat',
      provider: 'deepseek',
      usage: { inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 4_000 },
    }]
    await writeFile(join(dir, 'usage-2026-03-10.jsonl'), `${JSON.stringify(records[0])}\n`)

    const meta = new SessionMetaStore(dir)
    // Legacy sessions.json entry (has v1 health fields WITHOUT `toolAttribution`).
    await meta.upsert('root-route', {
      title: 'Backfill Test Session',
      contextHealth: {
        version: 1,
        peakContextTokens: 32_000,
        avoidableWaste: 0.01,
        prefixRetention: 0.85,
        staleDragCost: 0,
        effectivePressure: 0.25,
        healthLevel: 'ok',
        currency: 'CNY',
        pricingReliable: true,
        contextWindow: 128_000,
      },
    })

    const events: SessionEventLike[] = [
      { seq: 0, type: 'user/message', surfaceOp: 'append', data: { content: 'hi' } },
      { seq: 1, type: 'assistant/message', surfaceOp: 'append', data: { message: { id: 'r-1', source: { model: 'deepseek-chat' } }, usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 4000 } } },
      { seq: 2, type: 'tool/call', data: { callId: 'c-r1', name: 'bash', arguments: { cmd: 'secret_cmd' } } },
      { seq: 3, type: 'tool/result', surfaceOp: 'append', data: { callId: 'c-r1', name: 'bash', content: 'SECRET_STDOUT '.repeat(300) } },
      { seq: 4, type: 'assistant/message', surfaceOp: 'append', data: { message: { id: 'r-2', source: { model: 'deepseek-chat' } }, usage: { inputTokens: 2000, outputTokens: 100 } } },
    ]
    await writeRollup(dir, { upto: '2026-01-01', aggregateFormat: ROLLUP_AGGREGATE_FORMAT, ...summarizeRecords([]) })

    const fakeSession = makeFakeSession('root-route', events)
    const service = makeService(dir, meta, [fakeSession], 'CNY')
    const getSnapshotSpy = vi.fn((req: Parameters<ContextHealthService['getSnapshot']>[0]) => service.getSnapshot(req))

    // 1. Disabled: zero getSnapshot calls & zero toolAttribution on wire.
    const routeOff = createStatsRoute(() => dir, {
      contextHealthEnabled: () => false,
      contextHealth: getSnapshotSpy,
    })
    const offWholeRes = fakeResponse()
    await routeOff.handler(fakeRequest(STATS_PATH), offWholeRes.res)
    expect(decodeWholeStats(JSON.parse(offWholeRes.captured.body)).contextHealthOverview).toBeUndefined()

    const offSessionRes = fakeResponse()
    await routeOff.handler(fakeRequest(STATS_PATH + encodeStatsQuery({ root: 'root-route', fields: 'session' })), offSessionRes.res)
    expect(decodeSessionDetailStats(JSON.parse(offSessionRes.captured.body)).contextHealth).toBeUndefined()
    expect(getSnapshotSpy).not.toHaveBeenCalled()

    // 2. Enabled: session detail returns toolAttribution AND lazily backfills `sessions.json`.
    const routeOn = createStatsRoute(() => dir, {
      contextHealthEnabled: () => true,
      contextHealth: getSnapshotSpy,
    })
    const onSessionRes = fakeResponse()
    await routeOn.handler(fakeRequest(STATS_PATH + encodeStatsQuery({ root: 'root-route', fields: 'session' })), onSessionRes.res)
    const decodedSession = decodeSessionDetailStats(JSON.parse(onSessionRes.captured.body))
    expect(decodedSession.contextHealth?.toolAttribution?.totalCalls).toBe(1)
    expect(decodedSession.contextHealth?.toolAttribution?.items[0]?.toolName).toBe('bash')

    // Wait for fire-and-forget backfill to commit, then read whole stats overview.
    await vi.waitFor(async () => {
      const backfilledMeta = await meta.read()
      expect(backfilledMeta['root-route']?.contextHealth?.toolAttribution?.tools[0]?.toolName).toBe('bash')
    }, { timeout: 5_000 })

    const onWholeRes = fakeResponse()
    await routeOn.handler(fakeRequest(STATS_PATH), onWholeRes.res)
    const decodedWhole = decodeWholeStats(JSON.parse(onWholeRes.captured.body))
    expect(decodedWhole.contextHealthOverview?.toolAttribution?.items[0]?.toolName).toBe('bash')
    expect(onWholeRes.captured.body).not.toContain('secret_cmd')
    expect(onWholeRes.captured.body).not.toContain('SECRET_STDOUT')
  })

  it('slices multi-day sessions by local day so filtering Today excludes prior-day history while keeping today re-reads', async () => {
    const dir = await makeTempDir()
    await writeFile(join(dir, PRICING_CCSA_FILE), JSON.stringify(PRICING_FIXTURE))
    await writeRollup(dir, { upto: '2026-01-01', aggregateFormat: ROLLUP_AGGREGATE_FORMAT, ...summarizeRecords([]) })
    const meta = new SessionMetaStore(dir)

    // Construct local noon timestamps on two consecutive days so dayKey matches in every timezone.
    const day1Start = new Date(2026, 2, 10, 12, 0, 0).getTime()
    const day2Start = new Date(2026, 2, 11, 12, 0, 0).getTime()

    const events: SessionEventLike[] = [
      { seq: 0, type: 'user/message', time: day1Start, surfaceOp: 'append', data: { content: 'day1 work' } },
      { seq: 1, type: 'assistant/message', time: day1Start + 1_000, surfaceOp: 'append', data: { message: { id: 'd1-m0', source: { model: 'deepseek-chat' } }, usage: { inputTokens: 1_000, outputTokens: 50 } } },
      // Tool A: called on Day 1, compacted away on Day 1 -> must NOT appear when filtering Day 2!
      { seq: 2, type: 'tool/call', time: day1Start + 1_100, data: { callId: 'c-day1-only', name: 'mcp__old__history_tool' } },
      { seq: 3, type: 'tool/result', time: day1Start + 1_200, surfaceOp: 'append', data: { callId: 'c-day1-only', name: 'mcp__old__history_tool', content: 'H'.repeat(16_000) } },
      { seq: 4, type: 'assistant/message', time: day1Start + 2_000, surfaceOp: 'append', data: { message: { id: 'd1-m1', source: { model: 'deepseek-chat' } }, usage: { inputTokens: 5_000, outputTokens: 50 } } },
      // Compaction on Day 1 removes seq 1..4 (including Tool A).
      { seq: 5, type: 'compaction/summary', time: day1Start + 2_500, data: { shadowedTokenCount: 4_000 } },
      { seq: 6, type: 'user/message', time: day1Start + 2_600, surfaceOp: { startSeq: 1, endSeq: 4 }, data: { content: 'summary' } },
      { seq: 7, type: 'compaction/end', time: day1Start + 2_700, data: {} },
      // Tool B: called on Day 1 after compaction, stays on surface into Day 2 (1 step Day 1 + 2 steps Day 2).
      { seq: 8, type: 'tool/call', time: day1Start + 3_000, data: { callId: 'c-carry', name: 'read_file' } },
      { seq: 9, type: 'tool/result', time: day1Start + 3_100, surfaceOp: 'append', data: { callId: 'c-carry', name: 'read_file', content: 'C'.repeat(8_000) } },
      { seq: 10, type: 'assistant/message', time: day1Start + 4_000, surfaceOp: 'append', data: { message: { id: 'd1-m2', source: { model: 'deepseek-chat' } }, usage: { inputTokens: 3_000, outputTokens: 50 } } },
      // Day 2: user follows up in the same session, triggering 2 steps (carrying Tool B) + 1 fresh Tool C call.
      { seq: 11, type: 'user/message', time: day2Start, surfaceOp: 'append', data: { content: 'day2 follow up' } },
      { seq: 12, type: 'assistant/message', time: day2Start + 1_000, surfaceOp: 'append', data: { message: { id: 'd2-m0', source: { model: 'deepseek-chat' } }, usage: { inputTokens: 3_500, outputTokens: 50 } } },
      { seq: 13, type: 'tool/call', time: day2Start + 1_100, data: { callId: 'c-day2-new', name: 'grep' } },
      { seq: 14, type: 'tool/result', time: day2Start + 1_200, surfaceOp: 'append', data: { callId: 'c-day2-new', name: 'grep', content: 'G'.repeat(4_000) } },
      { seq: 15, type: 'assistant/message', time: day2Start + 2_000, surfaceOp: 'append', data: { message: { id: 'd2-m1', source: { model: 'deepseek-chat' } }, usage: { inputTokens: 4_500, outputTokens: 50 } } },
    ]

    const records: UsageRecord[] = [
      { requestId: 'd1-m0', time: day1Start + 1_000, sessionId: 'sess-multiday', model: 'deepseek-chat', provider: 'deepseek', usage: { inputTokens: 1_000, outputTokens: 50 } },
      { requestId: 'd1-m1', time: day1Start + 2_000, sessionId: 'sess-multiday', model: 'deepseek-chat', provider: 'deepseek', usage: { inputTokens: 5_000, outputTokens: 50 } },
      { requestId: 'd1-m2', time: day1Start + 4_000, sessionId: 'sess-multiday', model: 'deepseek-chat', provider: 'deepseek', usage: { inputTokens: 3_000, outputTokens: 50 } },
      { requestId: 'd2-m0', time: day2Start + 1_000, sessionId: 'sess-multiday', model: 'deepseek-chat', provider: 'deepseek', usage: { inputTokens: 3_500, outputTokens: 50 } },
      { requestId: 'd2-m1', time: day2Start + 2_000, sessionId: 'sess-multiday', model: 'deepseek-chat', provider: 'deepseek', usage: { inputTokens: 4_500, outputTokens: 50 } },
    ]
    await writeFile(join(dir, 'usage-2026-03-10.jsonl'), records.slice(0, 3).map(r => JSON.stringify(r)).join('\n') + '\n')
    await writeFile(join(dir, 'usage-2026-03-11.jsonl'), records.slice(3).map(r => JSON.stringify(r)).join('\n') + '\n')

    const session = makeFakeSession('sess-multiday', events)
    const service = makeService(dir, meta, [session], 'CNY')
    const snap = await service.onSessionSettled(session, records)

    // Multi-day session persists `byDay` slices for 2026-03-10 and 2026-03-11 (no single `day` tag).
    expect(snap?.toolAttribution?.day).toBeUndefined()
    expect(Object.keys(snap?.toolAttribution?.byDay ?? {})).toEqual(['2026-03-10', '2026-03-11'])

    const route = createStatsRoute(() => dir, { contextHealthEnabled: () => true })
    // Filter strictly to Day 2 ("Today"): Tool A must be completely excluded; Tool B has 0 calls & 2 today re-read steps; Tool C has 1 call & 1 step.
    const day2Res = fakeResponse()
    await route.handler(fakeRequest(`${STATS_PATH}?from=2026-03-11&to=2026-03-11`), day2Res.res)
    const day2Whole = decodeWholeStats(JSON.parse(day2Res.captured.body))
    const day2Attr = day2Whole.contextHealthOverview?.toolAttribution
    expect(day2Attr).toBeDefined()
    expect(day2Attr!.totalCalls).toBe(1) // Only `grep` was newly called on Day 2
    expect(day2Attr!.items.map(i => i.toolName)).not.toContain('mcp__old__history_tool')
    const carryRead = day2Attr!.items.find(i => i.toolName === 'read_file')
    const day2Grep = day2Attr!.items.find(i => i.toolName === 'grep')
    expect(carryRead?.calls).toBe(0)
    expect(carryRead?.retainedTurnsSum).toBe(2)
    expect(carryRead?.rereadTokens).toBeGreaterThan(0)
    expect(day2Grep?.calls).toBe(1)
    expect(day2Grep?.retainedTurnsSum).toBe(1)

    // Filter across both days: all 3 tools are included with lossless totals.
    const allRes = fakeResponse()
    await route.handler(fakeRequest(`${STATS_PATH}?from=2026-03-10&to=2026-03-11`), allRes.res)
    const allWhole = decodeWholeStats(JSON.parse(allRes.captured.body))
    expect(allWhole.contextHealthOverview?.toolAttribution?.totalCalls).toBe(3)
    expect(allWhole.contextHealthOverview?.toolAttribution?.items.map(i => i.toolName)).toContain('mcp__old__history_tool')

    // Legacy cache upgrade: strip `byDay` from sessions.json to simulate a pre-fix persisted cache,
    // then query Day 2 directly without opening the session or running manual rescan.
    const existingMeta = await meta.read()
    const currentCh = existingMeta['sess-multiday']!.contextHealth!
    const { byDay: _droppedByDay, ...legacyTa } = currentCh.toolAttribution!
    await meta.upsert('sess-multiday', {
      contextHealth: {
        ...currentCh,
        toolAttribution: legacyTa,
      },
    })
    const autoUpgradeRoute = createStatsRoute(() => dir, {
      contextHealthEnabled: () => true,
      contextHealth: (req) => service.getSnapshot(req),
    })
    const upgradedRes = fakeResponse()
    await autoUpgradeRoute.handler(fakeRequest(`${STATS_PATH}?from=2026-03-11&to=2026-03-11`), upgradedRes.res)
    const upgradedAttr = decodeWholeStats(JSON.parse(upgradedRes.captured.body)).contextHealthOverview?.toolAttribution
    expect(upgradedAttr?.totalCalls).toBe(1)
    expect(upgradedAttr?.items.map(i => i.toolName)).not.toContain('mcp__old__history_tool')
    await vi.waitFor(async () => {
      const rehydratedMeta = await meta.read()
      expect(Object.keys(rehydratedMeta['sess-multiday']?.contextHealth?.toolAttribution?.byDay ?? {})).toEqual(['2026-03-10', '2026-03-11'])
    }, { timeout: 5_000 })
  })

  it('ranks by rereadTokens ahead of pricing, sums fallback schemaTokensBySource across tools, and avoids stale peak sub-fields', () => {
    const baseHealth = {
      version: 1 as const,
      peakContextTokens: 40_000,
      avoidableWaste: 0.1,
      prefixRetention: 0.8,
      staleDragCost: 0.05,
      effectivePressure: 0.4,
      healthLevel: 'ok' as const,
    }
    const rows: SessionUsageRow[] = [
      {
        sessionId: 's-unpriced-heavy',
        title: 'Unpriced Heavy Session',
        totals: { requests: 4, inputTokens: 10_000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 },
        cost: 0,
        firstTime: 100,
        lastTime: 200,
        contextHealth: {
          ...baseHealth,
          currency: null,
          pricingReliable: false,
          toolAttribution: {
            totalCalls: 2,
            totalOutTokens: 40_000,
            rereadTokens: 400_000,
            rereadCost: null,
            day: '2026-03-11',
            tools: [
              {
                toolName: 'mcp__heavy__dump',
                sourceKind: 'mcp',
                sourceId: 'mcp:heavy',
                sourceName: 'MCP · heavy',
                serverName: 'heavy',
                calls: 1,
                schemaTokens: 1_100,
                totalOutTokens: 30_000,
                peakOutTokens: 30_000,
                retainedTurnsSum: 10,
                rereadTokens: 300_000,
                peakRereadTokens: 300_000,
                rereadCost: null,
                sizeBuckets: [0, 0, 0, 1],
              },
              {
                toolName: 'mcp__heavy__list',
                sourceKind: 'mcp',
                sourceId: 'mcp:heavy',
                sourceName: 'MCP · heavy',
                serverName: 'heavy',
                calls: 1,
                schemaTokens: 900,
                totalOutTokens: 10_000,
                peakOutTokens: 10_000,
                retainedTurnsSum: 10,
                rereadTokens: 100_000,
                peakRereadTokens: 100_000,
                rereadCost: null,
                sizeBuckets: [0, 0, 1, 0],
              },
            ],
          },
        },
      },
      {
        sessionId: 's-priced-light',
        title: 'Priced Light Session',
        totals: { requests: 2, inputTokens: 2_000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 },
        cost: 0.2,
        firstTime: 100,
        lastTime: 150,
        contextHealth: {
          ...baseHealth,
          currency: 'CNY',
          pricingReliable: true,
          toolAttribution: {
            totalCalls: 2,
            totalOutTokens: 4_000,
            rereadTokens: 12_000,
            rereadCost: 0.05,
            day: '2026-03-11',
            tools: [
              {
                toolName: 'mcp__heavy__dump',
                sourceKind: 'mcp',
                sourceId: 'mcp:heavy',
                sourceName: 'MCP · heavy',
                serverName: 'heavy',
                calls: 1,
                totalOutTokens: 2_000,
                peakOutTokens: 2_000,
                retainedTurnsSum: 5,
                rereadTokens: 10_000,
                peakRereadTokens: 10_000,
                peakRereadOutTokens: 2_000,
                peakRereadTurns: 5,
                rereadCost: 0.04,
                sizeBuckets: [0, 1, 0, 0],
              },
              {
                toolName: 'read_file',
                sourceKind: 'builtin',
                sourceId: 'builtin',
                sourceName: 'builtin',
                calls: 1,
                totalOutTokens: 2_000,
                peakOutTokens: 2_000,
                retainedTurnsSum: 1,
                rereadTokens: 2_000,
                rereadCost: 0.01,
                sizeBuckets: [0, 1, 0, 0],
              },
            ],
          },
        },
      },
    ]

    const overview = buildGlobalToolAttributionOverview(rows, {
      displayCurrency: 'CNY',
      usdExchangeRate: 7.2,
      from: '2026-03-11',
      to: '2026-03-11',
    })
    expect(overview).toBeDefined()
    // Ordered strictly by rereadTokens descending (310K > 100K > 2K), never demoting unpriced heavy tools.
    expect(overview!.items.map(i => i.toolName)).toEqual([
      'mcp__heavy__dump',
      'mcp__heavy__list',
      'read_file',
    ])
    // Top sessions also ordered by rereadTokens descending (300K unpriced ahead of 10K priced).
    expect(overview!.items[0]?.topSessions?.map(s => s.sessionId)).toEqual([
      's-unpriced-heavy',
      's-priced-light',
    ])
    // Higher peak (300K without peakRereadOutTokens/Turns) clears stale sub-fields from the smaller 10K peak.
    expect(overview!.items[0]?.peakRereadTokens).toBe(300_000)
    expect(overview!.items[0]?.peakRereadOutTokens).toBeUndefined()
    expect(overview!.items[0]?.peakRereadTurns).toBeUndefined()
    // Fallback schemaTokensBySource sums all tools in `mcp:heavy` (1_100 + 900 = 2_000), not just the first tool.
    expect(overview!.schemaTokensBySource?.['mcp:heavy']).toBe(2_000)

    // Filtering out the single day `2026-03-11` excludes both sessions cleanly.
    const emptyDay = buildGlobalToolAttributionOverview(rows, {
      displayCurrency: 'CNY',
      usdExchangeRate: 7.2,
      from: '2026-03-12',
      to: '2026-03-12',
    })
    expect(emptyDay?.items).toEqual([])
    expect(emptyDay?.totalCalls).toBe(0)
    expect(emptyDay?.rereadTokens).toBe(0)
  })
})
