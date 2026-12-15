import { describe, expect, it } from 'vitest'
import {
  BILL_SHARE_RANGE_IDS,
  billShareDays,
  billSharePresetRange,
  compactBillShareRange,
  initialBillShareSelection,
  isBillShareDay,
  shortBillShareRange,
  shiftBillShareDay,
} from '../src/client/bill-share-ranges.ts'

describe('bill-share ranges', () => {
  it('orders the four tabs as today, 7d, 30d, custom', () => {
    expect(BILL_SHARE_RANGE_IDS).toEqual(['today', '7d', '30d', 'custom'])
  })

  it('resolves presets from a local today key and rolls across month/year boundaries', () => {
    expect(billSharePresetRange('today', '2026-12-15')).toEqual({ from: '2026-12-15', to: '2026-12-15' })
    expect(billSharePresetRange('7d', '2026-12-15')).toEqual({ from: '2026-12-09', to: '2026-12-15' })
    expect(billSharePresetRange('30d', '2026-12-15')).toEqual({ from: '2026-11-16', to: '2026-12-15' })
    expect(billSharePresetRange('7d', '2026-01-03')).toEqual({ from: '2025-12-28', to: '2026-01-03' })
    expect(shiftBillShareDay('2026-12-31', 1)).toBe('2027-01-01')
  })

  it('validates real day keys and inclusive spans', () => {
    expect(isBillShareDay('2026-12-15')).toBe(true)
    expect(isBillShareDay('2026-02-30')).toBe(false)
    expect(isBillShareDay('2026-2-3')).toBe(false)
    expect(billShareDays('2026-12-01', '2026-12-15')).toBe(15)
    expect(billShareDays('2026-12-15', '2026-12-01')).toBe(0)
    expect(billShareDays('', '2026-12-15')).toBe(0)
  })

  it('opens a matching preset or a non-preset page range as custom, else defaults to 7d', () => {
    expect(initialBillShareSelection('2026-12-15', '2026-12-15', '2026-12-15').rangeId).toBe('today')
    expect(initialBillShareSelection('2026-12-09', '2026-12-15', '2026-12-15').rangeId).toBe('7d')
    expect(initialBillShareSelection('2026-11-16', '2026-12-15', '2026-12-15').rangeId).toBe('30d')
    expect(initialBillShareSelection('2026-12-01', '2026-12-10', '2026-12-15')).toEqual({
      rangeId: 'custom',
      customFrom: '2026-12-01',
      customTo: '2026-12-10',
    })
    expect(initialBillShareSelection('', '', '2026-12-15')).toEqual({
      rangeId: '7d',
      customFrom: '2026-12-09',
      customTo: '2026-12-15',
    })
  })

  it('formats full and tab-short range labels for same-year and cross-year spans', () => {
    expect(compactBillShareRange('2026-12-01', '2026-12-15')).toBe('2026.12.01 — 12.15')
    expect(compactBillShareRange('2025-12-29', '2026-01-04')).toBe('2025.12.29 — 2026.01.04')
    expect(compactBillShareRange('2026-12-15', '2026-12-15')).toBe('2026.12.15')
    expect(shortBillShareRange('2026-12-09', '2026-12-15')).toBe('12.09 — 12.15')
    expect(shortBillShareRange('2026-12-15', '2026-12-15')).toBe('12.15')
  })
})
