import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { localizedProviderLabel } from '../src/client/format.ts'
import { en, zh } from '../src/client/locales.ts'
import { estimateHeuristicTokens, estimateUserMessageTokens, PI_AI_IMAGE_VISUAL_TOKENS } from '../src/context-composition.ts'
import { exportProviderCsv } from '../src/csv-export.ts'
import { providerLabel } from '../src/provider-label.ts'
import { resolveQuotaCredentials } from '../src/quota/credentials.ts'

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: Array<string | number>
}

function parseSemver(raw: string): ParsedSemver {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(raw.trim())
  if (!match) throw new Error(`Invalid semver: ${raw}`)
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4]
      ? match[4].split('.').map(part => (/^\d+$/.test(part) ? Number(part) : part))
      : [],
  }
}

function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const len = Math.max(a.prerelease.length, b.prerelease.length)
  for (let i = 0; i < len; i++) {
    const left = a.prerelease[i]
    const right = b.prerelease[i]
    if (left === undefined) return -1
    if (right === undefined) return 1
    if (left === right) continue
    if (typeof left === 'number' && typeof right === 'number') return left - right
    if (typeof left === 'number') return -1
    if (typeof right === 'number') return 1
    return left < right ? -1 : 1
  }
  return 0
}

/**
 * Plain node-semver range matcher (includePrerelease: false):
 * a prerelease candidate satisfies a comparator set only if every comparator
 * holds AND at least one comparator in that set carries a prerelease tag with
 * the same [major, minor, patch] tuple.
 */
function satisfiesPlainSemver(version: string, range: string): boolean {
  const target = parseSemver(version)
  return range.split('||').some(branch => {
    const comparators = branch.trim().split(/\s+/).filter(Boolean).map(token => {
      const m = /^(>=|<=|>|<|=)?(.+)$/.exec(token)
      if (!m) throw new Error(`Unsupported comparator: ${token}`)
      return { op: m[1] ?? '=', ver: parseSemver(m[2]) }
    })
    if (comparators.length === 0) return false
    const allMatch = comparators.every(({ op, ver }) => {
      const cmp = compareSemver(target, ver)
      if (op === '>=') return cmp >= 0
      if (op === '<=') return cmp <= 0
      if (op === '>') return cmp > 0
      if (op === '<') return cmp < 0
      return cmp === 0
    })
    if (!allMatch) return false
    if (target.prerelease.length === 0) return true
    return comparators.some(({ ver }) => (
      ver.prerelease.length > 0
      && ver.major === target.major
      && ver.minor === target.minor
      && ver.patch === target.patch
    ))
  })
}

describe('DSH 0.3.0-rc.4 compatibility: peerDependencies semver matrix, deepseekAuth, provider labels, and pi-ai 1.9 image tokens', () => {
  it('accepts all supported 0.2.x and 0.3.x prerelease and stable host versions under plain semver', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      peerDependencies: Record<string, string>
      devDependencies: Record<string, string>
    }
    const peerNames = [
      '@deepseek-ai/dsh-credentials',
      '@deepseek-ai/dsh-llm',
      '@deepseek-ai/dsh-settings',
      '@deepseek-ai/dsh-tools',
    ]
    const allowed = [
      '0.2.1-rc.3',
      '0.2.1',
      '0.2.2-rc.1',
      '0.2.2-rc.5',
      '0.2.2',
      '0.2.3-alpha.4',
      '0.2.3',
      '0.3.0-alpha.1',
      '0.3.0-rc.1',
      '0.3.0-rc.2',
      '0.3.0-rc.3',
      '0.3.0-rc.4',
      '0.3.0',
      '0.3.1',
      '0.4.0-alpha.1',
      '0.4.0-alpha.2',
      '0.4.0-rc.1',
      '0.4.0',
      '0.4.1',
    ]
    const rejected = ['0.2.1-rc.2', '0.2.0', '0.5.0-alpha.1', '0.5.0']

    for (const name of peerNames) {
      const range = pkg.peerDependencies[name]
      expect(range).toBeDefined()
      for (const ver of allowed) {
        expect(satisfiesPlainSemver(ver, range), `${name} should allow ${ver}`).toBe(true)
      }
      for (const ver of rejected) {
        expect(satisfiesPlainSemver(ver, range), `${name} should reject ${ver}`).toBe(false)
      }
    }

    // All `@deepseek-ai/dsh-*` devDependencies must stay aligned on one exact version
    // within our declared peer range (allows CI's 0.2.1-rc.3 floor matrix rewrite).
    const devDshVersions = new Set<string>()
    for (const [name, ver] of Object.entries(pkg.devDependencies)) {
      if (name.startsWith('@deepseek-ai/dsh-')) {
        devDshVersions.add(ver)
        const peerRange = pkg.peerDependencies[name]
        if (peerRange !== undefined) {
          expect(satisfiesPlainSemver(ver, peerRange), `${name} devDependency ${ver} should satisfy ${peerRange}`).toBe(true)
        }
      }
    }
    expect(devDshVersions.size, 'all @deepseek-ai/dsh-* devDependencies should pin the same host version').toBe(1)
    const pinnedHost = [...devDshVersions][0]
    if (process.env['CI'] === 'true') {
      expect(['0.2.1-rc.3', '0.3.0-rc.4', '0.4.0-alpha.2']).toContain(pinnedHost)
    } else {
      expect(pinnedHost).toBe('0.3.0-rc.4')
    }
  })
  it('prefers ctx.deepseekAuth api-key authorization for deepseek-official and falls back cleanly when absent', async () => {
    const resolveCredential = vi.fn(async () => 'sk-fallback')
    const authorized = await resolveQuotaCredentials({
      provider: 'deepseek-official',
      readSettings: () => undefined,
      resolveCredential,
      authorizeDeepSeekApiKey: async () => ({
        apiKey: 'sk-from-auth',
        baseUrl: 'https://proxy.deepseek.example',
        apiKeyEnv: 'CUSTOM_DS_KEY',
      }),
    })
    expect(authorized).toEqual({
      apiKey: 'sk-from-auth',
      apiKeyEnv: 'CUSTOM_DS_KEY',
      baseUrl: 'https://proxy.deepseek.example',
      displayName: 'DeepSeek API',
    })
    expect(resolveCredential).not.toHaveBeenCalled()

    const fallback = await resolveQuotaCredentials({
      provider: 'deepseek-official',
      readSettings: () => undefined,
      resolveCredential,
      authorizeDeepSeekApiKey: async () => undefined,
    })
    expect(fallback.apiKey).toBe('sk-fallback')
    expect(fallback.displayName).toBe('DeepSeek API')
    expect(resolveCredential).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['deepseek-official', undefined, 'DeepSeek API', 'DeepSeek API'],
    ['deepseek-official', '', 'DeepSeek API', 'DeepSeek API'],
    ['deepseek-official', 'DeepSeek', 'DeepSeek API', 'DeepSeek API'],
    ['deepseek-official', 'DeepSeek ApiKey', 'DeepSeek API', 'DeepSeek API'],
    ['deepseek-official', 'Custom Alias', 'Custom Alias', 'Custom Alias'],
    ['deepseek-account', undefined, 'DeepSeek Account', 'DeepSeek 账号'],
    ['deepseek-account', '', 'DeepSeek Account', 'DeepSeek 账号'],
    ['deepseek-account', 'DeepSeek', 'DeepSeek Account', 'DeepSeek 账号'],
    ['deepseek-account', 'DeepSeek Account', 'DeepSeek Account', 'DeepSeek 账号'],
    ['deepseek-account', 'DeepSeek ApiKey', 'DeepSeek ApiKey', 'DeepSeek ApiKey'],
    ['deepseek-account', 'Custom Account', 'Custom Account', 'Custom Account'],
    ['custom-route', 'DeepSeek', 'DeepSeek', 'DeepSeek'],
    ['custom-route', '', 'custom-route', 'custom-route'],
  ] as const)('labels %s named %s consistently across host and UI', (id, name, english, chinese) => {
    const uiEn = ((key: keyof typeof en) => en[key]) as TranslateNS<'token-usage'>
    const uiZh = ((key: keyof typeof zh) => zh[key]) as TranslateNS<'token-usage'>
    expect(providerLabel(id, name === undefined ? undefined : { [id]: name })).toBe(english)
    expect(localizedProviderLabel(id, name, uiEn)).toBe(english)
    expect(localizedProviderLabel(id, name, uiZh)).toBe(chinese)
  })

  it.each(['zh', 'en'] as const)('exports canonical DeepSeek labels and route keys in %s provider CSV', lang => {
    const totals = { requests: 1, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }
    const csv = exportProviderCsv([
      { provider: 'deepseek-official', totals, cost: 0 },
      { provider: 'deepseek-account', totals, cost: 0 },
    ], {
      lang, currency: 'CNY', usdExchangeRate: 7, costReady: true,
      providerNames: { 'deepseek-official': 'DeepSeek ApiKey', 'deepseek-account': 'DeepSeek' },
    })
    expect(csv).toContain('\r\nDeepSeek API,deepseek-official,')
    expect(csv).toContain('\r\nDeepSeek Account,deepseek-account,')
  })

  it('estimates retained images with pi-ai 1.9.0 fixed visual tokens instead of base64 byte length', () => {
    const hugeBase64 = 'A'.repeat(200_000)
    const retained = estimateHeuristicTokens({ type: 'image', mimeType: 'image/png', data: hugeBase64 })
    expect(retained).toBe(PI_AI_IMAGE_VISUAL_TOKENS)

    const offloaded = estimateHeuristicTokens({ type: 'image', mimeType: 'image/png', data: hugeBase64, offloaded: true })
    expect(offloaded).toBe(0)

    const userTokens = estimateUserMessageTokens({
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'check this screenshot' },
          { type: 'image', mimeType: 'image/png', data: hugeBase64 },
        ],
      },
    })
    // Fixed image visual tokens + short text block, never inflated by 50,000+ base64 tokens.
    expect(userTokens).toBeGreaterThan(PI_AI_IMAGE_VISUAL_TOKENS)
    expect(userTokens).toBeLessThan(PI_AI_IMAGE_VISUAL_TOKENS + 50)
  })
})
