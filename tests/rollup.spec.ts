import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { readRollup, ROLLUP_AGGREGATE_FORMAT, writeRollup } from '../src/rollup.ts'
import type { RollupFile } from '../src/rollup.ts'
import { summarizeRecords } from '../src/stats.ts'
import type { UsageRecord } from '../src/usage-record.ts'
import type { TokenSummary } from '../src/wire.ts'

function record(time: number, model: string, usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }, kind?: 'compaction'): UsageRecord {
  const fields = usage ?? { input: 10, output: 5, cacheRead: 3 }
  return {
    requestId: kind === 'compaction' ? `compaction-${time}` : `req-${time}-${model}`,
    time,
    sessionId: 's1',
    model,
    ...(kind === 'compaction' ? { kind } : {}),
    usage: {
      inputTokens: fields.input ?? 0,
      outputTokens: fields.output ?? 0,
      ...fields.cacheRead === undefined ? {} : { cacheReadTokens: fields.cacheRead },
      ...fields.cacheWrite === undefined ? {} : { cacheWriteTokens: fields.cacheWrite },
    },
  }
}

function rollupWith(upto: string, records: readonly UsageRecord[]): RollupFile & TokenSummary {
  return { upto, ...summarizeRecords(records) }
}

describe('readRollup / writeRollup', () => {
  it('round-trips a written rollup', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-rollup-'))
    const rollup = rollupWith('2026-01-15', [
      record(1_700_000_000_000, 'deepseek-chat'),
      record(1_700_000_000_001, 'deepseek-reasoner'),
    ])
    await writeRollup(dir, rollup)
    await expect(readRollup(dir)).resolves.toEqual(rollup)
  })

  it('reads null for a missing rollup', async () => {
    const dir = join(tmpdir(), `token-usage-absent-${Date.now()}`)
    await expect(readRollup(dir)).resolves.toBeNull()
  })

  it('reads null for malformed JSON', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-rollup-'))
    await writeFile(join(dir, 'rollup.json'), 'not json')
    await expect(readRollup(dir)).resolves.toBeNull()
  })

  it('reads null when a required aggregate is missing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-rollup-'))
    await writeFile(join(dir, 'rollup.json'), JSON.stringify({ upto: '2026-01-15' }))
    await expect(readRollup(dir)).resolves.toBeNull()
  })

  it('drops invalid recent entries instead of failing the whole rollup', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-rollup-'))
    const rollup = rollupWith('2026-01-15', [record(1_700_000_000_000, 'deepseek-chat')])
    await writeRollup(dir, rollup)
    const raw = JSON.parse(await readFile(join(dir, 'rollup.json'), 'utf8')) as { recent: unknown[] }
    raw.recent.unshift({ requestId: 42 })
    await writeFile(join(dir, 'rollup.json'), JSON.stringify(raw))
    const loaded = await readRollup(dir)
    expect(loaded).not.toBeNull()
    expect(loaded!.recent.map(row => row.requestId)).toEqual(['req-1700000000000-deepseek-chat'])
  })

  it('leaves no temp file behind after writing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-rollup-'))
    await writeRollup(dir, rollupWith('2026-01-15', []))
    await expect(readdir(dir)).resolves.not.toContain('rollup.json.tmp')
  })

  it('reads null for a pre-rateRows rollup so it rebuilds from the day files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-rollup-'))
    const legacy = rollupWith('2026-01-15', [record(1_700_000_000_000, 'deepseek-chat')])
    delete (legacy as Partial<typeof legacy>).rateRows
    await writeFile(join(dir, 'rollup.json'), JSON.stringify(legacy))
    await expect(readRollup(dir)).resolves.toBeNull()
  })

  it('reads null for a pre-byHour rollup so it rebuilds from the day files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-rollup-'))
    const legacy = rollupWith('2026-01-15', [record(1_700_000_000_000, 'deepseek-chat')])
    delete (legacy as Partial<typeof legacy>).byHour
    await writeFile(join(dir, 'rollup.json'), JSON.stringify(legacy))
    await expect(readRollup(dir)).resolves.toBeNull()
  })

  it('round-trips the hourly rows alongside the daily aggregate', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-rollup-'))
    const rollup = rollupWith('2026-01-15', [
      record(new Date(2026, 0, 15, 9).getTime(), 'deepseek-chat'),
      record(new Date(2026, 0, 15, 9).getTime(), 'deepseek-reasoner'),
      record(new Date(2026, 0, 15, 14).getTime(), 'deepseek-chat'),
    ])
    await writeRollup(dir, rollup)
    const loaded = await readRollup(dir)
    expect(loaded?.byHour?.map(row => [row.hour, row.model])).toEqual([
      ['2026-01-15T09', 'deepseek-chat'],
      ['2026-01-15T09', 'deepseek-reasoner'],
      ['2026-01-15T14', 'deepseek-chat'],
    ])
  })

  it('round-trips compaction totals and recent rows', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-rollup-'))
    const rollup = rollupWith('2026-01-15', [
      record(1_700_000_000_000, 'deepseek-chat'),
      {
        ...record(1_700_000_000_001, 'deepseek-chat', undefined, 'compaction'),
        requestId: 'compaction:s1:7',
      },
    ])
    await writeRollup(dir, rollup)
    await expect(readRollup(dir)).resolves.toEqual(rollup)
    expect(rollup.total.compactions).toBe(1)
    expect(rollup.recent[0]).toMatchObject({ kind: 'compaction', requestId: 'compaction:s1:7' })
  })

  it('reads a legacy rollup whose totals lack the compactions key', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-rollup-'))
    const rollup = rollupWith('2026-01-15', [record(1_700_000_000_000, 'deepseek-chat')])
    // Strip the optional key everywhere, the way a pre-compaction rollup reads.
    for (const totals of [
      rollup.total,
      ...rollup.byDay.map(row => row.totals),
      ...rollup.byHour.map(row => row.totals),
      ...rollup.byModel.map(row => row.totals),
      ...rollup.rateRows.map(row => row.totals),
    ]) {
      delete totals.compactions
    }
    await writeFile(join(dir, 'rollup.json'), JSON.stringify(rollup))
    const loaded = await readRollup(dir)
    expect(loaded).not.toBeNull()
    expect(loaded!.total.compactions).toBeUndefined()
    expect(loaded!.total.requests).toBe(1)
  })

  it('retains pre-bySession usage but requires a rebuild before trusting its derived identities', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-rollup-'))
    const legacy = rollupWith('2026-01-15', [record(1_700_000_000_000, 'deepseek-chat')])
    delete (legacy as Partial<typeof legacy>).bySession
    await writeFile(join(dir, 'rollup.json'), JSON.stringify(legacy))
    await expect(readRollup(dir)).resolves.toMatchObject({ total: legacy.total, bySession: [], requiresRebuild: true })
  })

  it('round-trips the session dimension alongside the rate rows', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-rollup-'))
    const rollup = rollupWith('2026-01-15', [
      { ...record(1_700_000_000_000, 'deepseek-chat'), sessionId: 's1' },
      { ...record(1_700_000_000_001, 'deepseek-chat'), sessionId: 's2' },
      { ...record(1_700_000_000_002, 'deepseek-chat'), sessionId: 's1' },
    ])
    expect(rollup.bySession).toHaveLength(2)
    await writeRollup(dir, rollup)
    const loaded = await readRollup(dir)
    expect(loaded?.bySession.map(row => [row.sessionId, row.totals.requests, row.lastTime])).toEqual([
      ['s1', 2, 1_700_000_000_002],
      ['s2', 1, 1_700_000_000_001],
    ])
  })

  it('uses aggregate format 6 and persists hour rates and providers without duplicate hourly totals', async () => {
    expect(ROLLUP_AGGREGATE_FORMAT).toBe(6)
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-rollup-'))
    const t = new Date(2026, 0, 15, 9).getTime()
    const rollup = rollupWith('2026-01-15', [
      { ...record(t, 'deepseek-chat'), provider: 'zai-coding-cn' },
      { ...record(t + 1, 'deepseek-chat') },
      {
        requestId: 'aux:auto-review:1',
        time: t + 2,
        sessionId: '',
        model: 'deepseek-chat',
        kind: 'aux',
        auxKind: 'auto-review',
        provider: 'kimi-coding',
        usage: { inputTokens: 10, outputTokens: 2 },
      },
    ])
    await writeRollup(dir, { ...rollup, aggregateFormat: ROLLUP_AGGREGATE_FORMAT })
    const loaded = await readRollup(dir)
    expect(loaded?.hourRateRows?.map(row => row.provider)).toEqual([undefined, 'kimi-coding', 'zai-coding-cn'])
    expect(loaded?.auxRows.map(row => row.provider)).toEqual(['kimi-coding'])
    expect(loaded?.byHour).toBeUndefined()

    const invalidHour = JSON.parse(await readFile(join(dir, 'rollup.json'), 'utf8')) as { hourRateRows: Record<string, unknown>[] }
    expect(invalidHour).not.toHaveProperty('byHour')
    invalidHour.hourRateRows[0]!.rate = { tier: 100_000 }
    await writeFile(join(dir, 'rollup.json'), JSON.stringify(invalidHour))
    const fallback = await readRollup(dir)
    expect(fallback).toMatchObject({ total: rollup.total, requiresRebuild: true })
    expect(fallback?.hourRateRows).toBeUndefined()
  })

  it.each(['request', 'failure'])('requires a rebuild after losing an hourly cell containing a %s', async kind => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-hour-rate-coverage-'))
    const first = new Date(2026, 0, 15, 9).getTime()
    const second = new Date(2026, 0, 15, 10).getTime()
    const missingCell: UsageRecord = kind === 'failure'
      ? { ...record(second, 'deepseek-chat'), kind: 'failure', failureCode: 'CONTENT_REFUSED' }
      : record(second, 'deepseek-chat')
    const unattributedFailure: UsageRecord = { ...record(second, ''), kind: 'failure', failureCode: 'CONTENT_REFUSED' }
    const rollup = { ...rollupWith('2026-01-15', [record(first, 'deepseek-chat'), missingCell, unattributedFailure]), aggregateFormat: ROLLUP_AGGREGATE_FORMAT }
    await writeRollup(dir, rollup)
    const loaded = await readRollup(dir)
    expect(loaded?.requiresRebuild).toBeUndefined()
    expect(loaded?.hourRateRows).toHaveLength(2)

    rollup.hourRateRows!.pop()
    await writeRollup(dir, rollup)
    const partial = await readRollup(dir)
    expect(partial).toMatchObject({ total: rollup.total, rateRows: rollup.rateRows, requiresRebuild: true })
    expect(partial?.hourRateRows).toHaveLength(1)
  })

  it('accepts an empty hourly dimension when the only rollup activity is an unattributed failure', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'token-usage-hour-rate-unattributed-'))
    const failure: UsageRecord = { ...record(new Date(2026, 0, 15, 9).getTime(), ''), kind: 'failure' }
    const rollup = rollupWith('2026-01-15', [failure])
    await writeRollup(dir, { ...rollup, aggregateFormat: ROLLUP_AGGREGATE_FORMAT })
    const loaded = await readRollup(dir)
    expect(loaded?.hourRateRows).toEqual([])
    expect(loaded?.requiresRebuild).toBeUndefined()
    expect(loaded?.total.failures).toBe(1)
  })
})
