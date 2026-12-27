// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clearUiPrefsCache,
  DEFAULT_UI_PREFS,
  loadUiPrefs,
  sanitizeUiPrefs,
  UI_PREFS_STORAGE_KEY,
  updateUiPrefs,
} from '../src/client/ui-prefs.ts'

function installMemoryStorage(): Storage {
  const store = new Map<string, string>()
  const storage: Storage = {
    get length() { return store.size },
    clear() { store.clear() },
    getItem(key: string) { return store.get(key) ?? null },
    key(index: number) { return Array.from(store.keys())[index] ?? null },
    removeItem(key: string) { store.delete(key) },
    setItem(key: string, value: string) { store.set(key, value) },
  }
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  })
  return storage
}

afterEach(() => {
  clearUiPrefsCache()
  vi.restoreAllMocks()
})

describe('ui-prefs', () => {
  it('returns default preferences when storage is empty', () => {
    installMemoryStorage()
    expect(loadUiPrefs()).toEqual(DEFAULT_UI_PREFS)
  })

  it('persists preferences to localStorage and restores them across cache resets', () => {
    installMemoryStorage()
    updateUiPrefs({
      datePreset: 'thisMonth',
      detailMode: 'session',
      pageView: 'quota',
      projectSort: 'cost',
      modelSort: 'cost',
      modelPerfView: true,
      modelPerfSpeedMode: 'decode',
      providerSort: 'cost',
      sessionSort: 'recent',
      trendMode: 'heatmap',
      quotaIntervalSec: 300,
    })

    // Simulate a WebView restart: wipe only the module-level memory cache.
    clearUiPrefsCache(false)
    const restored = loadUiPrefs()
    expect(restored).toEqual({
      datePreset: 'thisMonth',
      detailMode: 'session',
      pageView: 'quota',
      projectSort: 'cost',
      modelSort: 'cost',
      modelPerfView: true,
      modelPerfSpeedMode: 'decode',
      providerSort: 'cost',
      sessionSort: 'recent',
      trendMode: 'heatmap',
      quotaIntervalSec: 300,
    })
  })

  it('keeps preferences in memory when localStorage throws on read and write', () => {
    const storage = installMemoryStorage()
    vi.spyOn(storage, 'getItem').mockImplementation(() => {
      throw new Error('storage disabled')
    })
    vi.spyOn(storage, 'setItem').mockImplementation(() => {
      throw new Error('storage disabled')
    })

    expect(loadUiPrefs()).toEqual(DEFAULT_UI_PREFS)
    updateUiPrefs({ datePreset: 'yesterday', detailMode: 'model', quotaIntervalSec: 30 })
    expect(loadUiPrefs()).toMatchObject({
      datePreset: 'yesterday',
      detailMode: 'model',
      quotaIntervalSec: 30,
    })
  })

  it('falls back to defaults on corrupt JSON or invalid enum values', () => {
    const storage = installMemoryStorage()
    storage.setItem(UI_PREFS_STORAGE_KEY, '{not valid json')
    expect(loadUiPrefs()).toEqual(DEFAULT_UI_PREFS)

    clearUiPrefsCache(false)
    storage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify({
      datePreset: '999d',
      detailMode: 'unknown-tab',
      pageView: 'bad-view',
      projectSort: 'recent',
      modelSort: 123,
      modelPerfView: 'yes',
      modelPerfSpeedMode: 'median',
      providerSort: 'loss',
      sessionSort: 'invalid',
      trendMode: 'radar',
      quotaIntervalSec: 45,
    }))
    expect(loadUiPrefs()).toEqual(DEFAULT_UI_PREFS)
  })

  it('validates customRange and drops it when switching back to a relative preset', () => {
    installMemoryStorage()
    expect(sanitizeUiPrefs({ datePreset: 'custom', customRange: { from: '2026-12-05', to: '2026-12-01' } })).toEqual(DEFAULT_UI_PREFS)
    expect(sanitizeUiPrefs({ datePreset: 'custom', customRange: { from: 'bad-date', to: '2026-12-01' } })).toEqual(DEFAULT_UI_PREFS)
    expect(sanitizeUiPrefs({ datePreset: 'custom', customRange: { from: '', to: '' } })).toEqual(DEFAULT_UI_PREFS)

    updateUiPrefs({ datePreset: 'custom', customRange: { from: '2026-12-01', to: '2026-12-10' } })
    expect(loadUiPrefs().customRange).toEqual({ from: '2026-12-01', to: '2026-12-10' })

    updateUiPrefs({ datePreset: '1d' })
    expect(loadUiPrefs().datePreset).toBe('1d')
    expect(loadUiPrefs().customRange).toBeUndefined()
  })
})
