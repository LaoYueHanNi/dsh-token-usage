import { describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { localizedProviderLabel } from '../src/client/format.ts'
import { en, zh } from '../src/client/locales.ts'
import { estimateHeuristicTokens, estimateUserMessageTokens, PI_AI_IMAGE_VISUAL_TOKENS } from '../src/context-composition.ts'
import { exportProviderCsv } from '../src/csv-export.ts'
import { providerLabel } from '../src/provider-label.ts'
import { resolveQuotaCredentials } from '../src/quota/credentials.ts'

describe('DSH 0.3.0-rc.1 compatibility: deepseekAuth, provider labels, and pi-ai 1.9 image tokens', () => {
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
