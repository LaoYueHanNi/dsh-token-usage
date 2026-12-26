import { homedir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveDataDir, validateConfig, type Config } from '../src/index.ts'
import {
  excludedCostProviderSet,
  excludedCostProvidersEqual,
  excludedCostProvidersExactEqual,
  isProviderCostExcluded,
  normalizeExcludedCostProviders,
} from '../src/wire.ts'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('validateConfig', () => {
  it('accepts an empty config', () => {
    expect(() => validateConfig({})).not.toThrow()
  })

  it('accepts a string path', () => {
    expect(() => validateConfig({ path: 'C:/data/token-usage' })).not.toThrow()
  })

  it('accepts a string pricingUrl', () => {
    expect(() => validateConfig({ pricingUrl: 'https://example.com/pricing.json' })).not.toThrow()
  })

  it('accepts the mirror URL keys and a region', () => {
    expect(() => validateConfig({
      pricingUrlDomestic: 'https://example.com/domestic.json',
      pricingUrlOverseas: 'https://example.com/overseas.json',
      pricingRegion: 'domestic',
    })).not.toThrow()
    expect(() => validateConfig({ pricingRegion: 'overseas' })).not.toThrow()
  })

  it('rejects a blank pricingUrl', () => {
    expect(() => validateConfig({ pricingUrl: '' })).toThrow(/non-empty string/)
  })

  it('rejects a blank mirror URL', () => {
    expect(() => validateConfig({ pricingUrlDomestic: '' })).toThrow(/non-empty string/)
    expect(() => validateConfig({ pricingUrlOverseas: '' })).toThrow(/non-empty string/)
  })

  it('rejects an invalid pricingRegion', () => {
    expect(() => validateConfig({ pricingRegion: 'asia' } as unknown as Config)).toThrow(/domestic.*overseas/)
  })

  it('rejects unknown keys', () => {
    expect(() => validateConfig({ foo: 1 } as unknown as Config)).toThrow(/unknown key "foo"/)
  })

  it('accepts a recordCompaction boolean and rejects a non-boolean', () => {
    expect(() => validateConfig({ recordCompaction: true })).not.toThrow()
    expect(() => validateConfig({ recordCompaction: false })).not.toThrow()
    expect(() => validateConfig({ recordCompaction: 1 } as unknown as Config)).toThrow(/recordCompaction/)
  })

  it('accepts a sidebarPinned boolean and rejects a non-boolean', () => {
    expect(() => validateConfig({ sidebarPinned: true })).not.toThrow()
    expect(() => validateConfig({ sidebarPinned: false })).not.toThrow()
    expect(() => validateConfig({ sidebarPinned: 'yes' } as unknown as Config)).toThrow(/sidebarPinned/)
  })

  it('accepts a sidebarSummaryEnabled boolean and rejects a non-boolean', () => {
    expect(() => validateConfig({ sidebarSummaryEnabled: true })).not.toThrow()
    expect(() => validateConfig({ sidebarSummaryEnabled: false })).not.toThrow()
    expect(() => validateConfig({ sidebarSummaryEnabled: 'yes' } as unknown as Config)).toThrow(/sidebarSummaryEnabled/)
  })

  it('accepts a settingsSectionEnabled boolean and rejects a non-boolean', () => {
    expect(() => validateConfig({ settingsSectionEnabled: true })).not.toThrow()
    expect(() => validateConfig({ settingsSectionEnabled: false })).not.toThrow()
    expect(() => validateConfig({ settingsSectionEnabled: 'no' } as unknown as Config)).toThrow(/settingsSectionEnabled/)
  })

  it('accepts a contextHealthEnabled boolean and rejects a non-boolean', () => {
    expect(() => validateConfig({ contextHealthEnabled: true })).not.toThrow()
    expect(() => validateConfig({ contextHealthEnabled: false })).not.toThrow()
    expect(() => validateConfig({ contextHealthEnabled: 'yes' } as unknown as Config)).toThrow(/contextHealthEnabled/)
  })

  it('accepts an agentToolEnabled boolean and rejects a non-boolean', () => {
    expect(() => validateConfig({ agentToolEnabled: true })).not.toThrow()
    expect(() => validateConfig({ agentToolEnabled: false })).not.toThrow()
    expect(() => validateConfig({ agentToolEnabled: 'yes' } as unknown as Config)).toThrow(/agentToolEnabled/)
  })

  it('validates contextHealth nested thresholds and rejects unknown or invalid values', () => {
    expect(() => validateConfig({
      contextHealth: {
        workingSetGraceTurns: 4,
        materialityMinSteadyTurns: 6,
        materialityMaxEffectivePressure: 0.4,
        materialityMinWasteAmount: { cny: 0.2, usd: 0.03 },
      },
    })).not.toThrow()
    expect(() => validateConfig({
      contextHealth: { materialityMinSteadyTurns: -1 },
    })).toThrow(/materialityMinSteadyTurns/)
    expect(() => validateConfig({
      contextHealth: { materialityMaxEffectivePressure: 1.5 },
    })).toThrow(/materialityMaxEffectivePressure/)
    expect(() => validateConfig({
      contextHealth: { materialityMinWasteAmount: { cny: -0.1 } },
    })).toThrow(/materialityMinWasteAmount/)
    expect(() => validateConfig({
      contextHealth: { materialityMinWasteAmount: { eur: 1 } as unknown as { cny?: number } },
    })).toThrow(/unknown.*key "eur"/)
  })

  it('accepts an integer requestPoolLimit within 1–1000 and rejects out-of-range or non-integer values', () => {
    expect(() => validateConfig({ requestPoolLimit: 1 })).not.toThrow()
    expect(() => validateConfig({ requestPoolLimit: 20 })).not.toThrow()
    expect(() => validateConfig({ requestPoolLimit: 1000 })).not.toThrow()
    expect(() => validateConfig({ requestPoolLimit: 0 })).toThrow(/requestPoolLimit/)
    expect(() => validateConfig({ requestPoolLimit: 1001 })).toThrow(/requestPoolLimit/)
    expect(() => validateConfig({ requestPoolLimit: 12.5 })).toThrow(/requestPoolLimit/)
    expect(() => validateConfig({ requestPoolLimit: Number.NaN })).toThrow(/requestPoolLimit/)
    expect(() => validateConfig({ requestPoolLimit: '20' } as unknown as Config)).toThrow(/requestPoolLimit/)
  })

  it('rejects a blank path', () => {
    expect(() => validateConfig({ path: '' })).toThrow(/non-empty string/)
  })

  it('rejects a non-string path', () => {
    expect(() => validateConfig({ path: 42 } as unknown as Config)).toThrow(/non-empty string/)
  })

  it('accepts valid excludedCostProviders arrays and rejects non-arrays, non-strings, and empty strings', () => {
    expect(() => validateConfig({ excludedCostProviders: [] })).not.toThrow()
    expect(() => validateConfig({ excludedCostProviders: ['zai-coding-cn', 'kimi-coding'] })).not.toThrow()
    expect(() => validateConfig({ excludedCostProviders: 'zai-coding-cn' } as unknown as Config)).toThrow(/excludedCostProviders/)
    expect(() => validateConfig({ excludedCostProviders: null } as unknown as Config)).toThrow(/excludedCostProviders/)
    expect(() => validateConfig({ excludedCostProviders: [''] })).toThrow(/excludedCostProviders/)
    expect(() => validateConfig({ excludedCostProviders: ['zai-coding-cn', ''] })).toThrow(/excludedCostProviders/)
    expect(() => validateConfig({ excludedCostProviders: [123] } as unknown as Config)).toThrow(/excludedCostProviders/)
    expect(() => validateConfig({ excludedCostProviders: [null] } as unknown as Config)).toThrow(/excludedCostProviders/)
  })
})

describe('excludedCostProviders helpers', () => {
  it('normalizes by dropping empty/non-strings, deduplicating, and sorting lexicographically without trimming', () => {
    expect(normalizeExcludedCostProviders(undefined)).toEqual([])
    expect(normalizeExcludedCostProviders([])).toEqual([])
    expect(normalizeExcludedCostProviders(['zai', '', 'kimi', 'zai', ' spaced '])).toEqual([' spaced ', 'kimi', 'zai'])
    expect(normalizeExcludedCostProviders(['', 42 as unknown as string, 'alpha'])).toEqual(['alpha'])
  })

  it('never excludes undefined or empty provider strings in isProviderCostExcluded', () => {
    const excluded = excludedCostProviderSet(['zai-coding-cn', ''])
    expect(excluded.has('')).toBe(false)
    expect(isProviderCostExcluded(undefined, excluded)).toBe(false)
    expect(isProviderCostExcluded('', excluded)).toBe(false)
    expect(isProviderCostExcluded('zai-coding-cn', excluded)).toBe(true)
    expect(isProviderCostExcluded('deepseek-official', excluded)).toBe(false)
    expect(isProviderCostExcluded('zai-coding-cn', undefined)).toBe(false)
  })

  it('distinguishes semantic equality vs exact persistence equality between undefined and []', () => {
    expect(excludedCostProvidersEqual(undefined, [])).toBe(true)
    expect(excludedCostProvidersEqual(['b', 'a', 'b'], ['a', 'b'])).toBe(true)
    expect(excludedCostProvidersEqual(['a'], ['b'])).toBe(false)

    expect(excludedCostProvidersExactEqual(undefined, undefined)).toBe(true)
    expect(excludedCostProvidersExactEqual(undefined, [])).toBe(false)
    expect(excludedCostProvidersExactEqual([], undefined)).toBe(false)
    expect(excludedCostProvidersExactEqual([], [])).toBe(true)
    expect(excludedCostProvidersExactEqual(['b', 'a'], ['a', 'b'])).toBe(true)
    expect(excludedCostProvidersExactEqual([''], [])).toBe(false)
  })
})

describe('resolveDataDir', () => {
  it('prefers an explicit path', () => {
    expect(resolveDataDir('C:/data/token-usage')).toBe('C:/data/token-usage')
  })

  it('uses $DSH_HOME when set', () => {
    vi.stubEnv('DSH_HOME', 'D:/harness-home')
    expect(resolveDataDir(undefined)).toBe(join('D:/harness-home', 'token-usage'))
  })

  it('treats a blank $DSH_HOME as unset', () => {
    vi.stubEnv('DSH_HOME', '   ')
    expect(resolveDataDir(undefined)).toBe(join(homedir(), '.dsh', 'token-usage'))
  })

  it('falls back to ~/.dsh', () => {
    vi.stubEnv('DSH_HOME', undefined)
    expect(resolveDataDir(undefined)).toBe(join(homedir(), '.dsh', 'token-usage'))
  })
})
