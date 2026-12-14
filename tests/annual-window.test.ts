// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ANNUAL_PREVIEW_STORAGE_KEY,
  ANNUAL_SEEN_STORAGE_PREFIX,
  isAnnualReportSeen,
  markAnnualReportSeen,
  resolveAnnualWindow,
} from '../src/client/annual-window.ts'

function createMemoryStorage(initial: Record<string, string> = {}): Storage {
  const map = new Map<string, string>(Object.entries(initial))
  return {
    get length() {
      return map.size
    },
    clear() {
      map.clear()
    },
    getItem(key: string) {
      return map.get(key) ?? null
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null
    },
    removeItem(key: string) {
      map.delete(key)
    },
    setItem(key: string, value: string) {
      map.set(key, value)
    },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('resolveAnnualWindow', () => {
  it('stays inactive right before December 1st', () => {
    const storage = createMemoryStorage()
    const nov30End = new Date(2025, 10, 30, 23, 59, 59)
    expect(resolveAnnualWindow(nov30End, storage)).toEqual({
      active: false,
      year: null,
      preview: false,
    })
  })

  it('activates for the current year across all of December', () => {
    const storage = createMemoryStorage()
    const dec1Start = new Date(2025, 11, 1, 0, 0, 0)
    const dec31End = new Date(2025, 11, 31, 23, 59, 59)

    expect(resolveAnnualWindow(dec1Start, storage)).toEqual({
      active: true,
      year: 2025,
      preview: false,
    })
    expect(resolveAnnualWindow(dec31End, storage)).toEqual({
      active: true,
      year: 2025,
      preview: false,
    })
  })

  it('activates for the previous year from January 1st through January 10th', () => {
    const storage = createMemoryStorage()
    const jan1Start = new Date(2026, 0, 1, 0, 0, 0)
    const jan10End = new Date(2026, 0, 10, 23, 59, 59)

    expect(resolveAnnualWindow(jan1Start, storage)).toEqual({
      active: true,
      year: 2025,
      preview: false,
    })
    expect(resolveAnnualWindow(jan10End, storage)).toEqual({
      active: true,
      year: 2025,
      preview: false,
    })
  })

  it('deactivates at the start of January 11th', () => {
    const storage = createMemoryStorage()
    const jan11Start = new Date(2026, 0, 11, 0, 0, 0)
    expect(resolveAnnualWindow(jan11Start, storage)).toEqual({
      active: false,
      year: null,
      preview: false,
    })
  })

  it('activates out of season when preview storage key holds a valid 4-digit year', () => {
    const storage = createMemoryStorage({
      [ANNUAL_PREVIEW_STORAGE_KEY]: '2025',
    })
    const juneDay = new Date(2026, 5, 15, 12, 0, 0)
    expect(resolveAnnualWindow(juneDay, storage)).toEqual({
      active: true,
      year: 2025,
      preview: true,
    })

    storage.setItem(ANNUAL_PREVIEW_STORAGE_KEY, '2020')
    expect(resolveAnnualWindow(juneDay, storage)).toEqual({
      active: true,
      year: 2020,
      preview: true,
    })

    storage.setItem(ANNUAL_PREVIEW_STORAGE_KEY, '2100')
    expect(resolveAnnualWindow(juneDay, storage)).toEqual({
      active: true,
      year: 2100,
      preview: true,
    })
  })

  it('forces window off during December when preview storage key is off, false, or 0', () => {
    const dec15 = new Date(2025, 11, 15, 10, 30, 0)

    for (const disabledValue of ['off', 'false', '0']) {
      const storage = createMemoryStorage({
        [ANNUAL_PREVIEW_STORAGE_KEY]: disabledValue,
      })
      expect(resolveAnnualWindow(dec15, storage)).toEqual({
        active: false,
        year: null,
        preview: false,
      })
    }
  })

  it('ignores invalid preview values and falls back to natural calendar rules', () => {
    const juneDay = new Date(2026, 5, 15, 12, 0, 0)
    const decDay = new Date(2026, 11, 20, 12, 0, 0)

    for (const invalidValue of ['abc', '1999', '2101', '2025a', '']) {
      const storage = createMemoryStorage({
        [ANNUAL_PREVIEW_STORAGE_KEY]: invalidValue,
      })
      expect(resolveAnnualWindow(juneDay, storage)).toEqual({
        active: false,
        year: null,
        preview: false,
      })
      expect(resolveAnnualWindow(decDay, storage)).toEqual({
        active: true,
        year: 2026,
        preview: false,
      })
    }
  })

  it('reads window.localStorage by default and degrades safely if localStorage throws', () => {
    const storage = createMemoryStorage({
      [ANNUAL_PREVIEW_STORAGE_KEY]: '2024',
    })
    vi.stubGlobal('window', { localStorage: storage })

    const juneDay = new Date(2026, 5, 1, 9, 0, 0)
    expect(resolveAnnualWindow(juneDay)).toEqual({
      active: true,
      year: 2024,
      preview: true,
    })

    const throwingWindow = {}
    Object.defineProperty(throwingWindow, 'localStorage', {
      get() {
        throw new Error('SecurityError: localStorage denied')
      },
    })
    vi.stubGlobal('window', throwingWindow)

    expect(resolveAnnualWindow(juneDay)).toEqual({
      active: false,
      year: null,
      preview: false,
    })
    expect(resolveAnnualWindow(new Date(2026, 11, 5, 8, 0, 0))).toEqual({
      active: true,
      year: 2026,
      preview: false,
    })
  })
})

describe('isAnnualReportSeen and markAnnualReportSeen', () => {
  it('tracks seen state independently per year', () => {
    const storage = createMemoryStorage()

    expect(isAnnualReportSeen(2025, storage)).toBe(false)
    expect(isAnnualReportSeen(2026, storage)).toBe(false)

    markAnnualReportSeen(2025, storage)

    expect(storage.getItem(`${ANNUAL_SEEN_STORAGE_PREFIX}2025`)).toBe('1')
    expect(isAnnualReportSeen(2025, storage)).toBe(true)
    expect(isAnnualReportSeen(2026, storage)).toBe(false)

    storage.setItem(`${ANNUAL_SEEN_STORAGE_PREFIX}2024`, 'true')
    expect(isAnnualReportSeen(2024, storage)).toBe(false)
  })

  it('degrades gracefully when storage throws or is null', () => {
    const failingStorage: Pick<Storage, 'getItem' | 'setItem'> = {
      getItem() {
        throw new Error('Quota or privacy error')
      },
      setItem() {
        throw new Error('Quota or privacy error')
      },
    }

    expect(() => markAnnualReportSeen(2025, failingStorage)).not.toThrow()
    expect(isAnnualReportSeen(2025, failingStorage)).toBe(false)

    expect(() => markAnnualReportSeen(2025, null)).not.toThrow()
    expect(isAnnualReportSeen(2025, null)).toBe(false)
  })
})
