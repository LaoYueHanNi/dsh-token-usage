import { describe, expect, it, vi } from 'vitest'
import { estimateHeuristicTokens, estimateUserMessageTokens, PI_AI_IMAGE_VISUAL_TOKENS } from '../src/context-composition.ts'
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

  it('normalizes built-in DeepSeek provider labels consistently', () => {
    expect(providerLabel('deepseek-official', { 'deepseek-official': 'DeepSeek' })).toBe('DeepSeek API')
    expect(providerLabel('deepseek-official', { 'deepseek-official': 'DeepSeek ApiKey' })).toBe('DeepSeek API')
    expect(providerLabel('deepseek-official')).toBe('DeepSeek API')
    expect(providerLabel('deepseek-account')).toBe('DeepSeek Account')
    expect(providerLabel('deepseek-account', { 'deepseek-account': 'DeepSeek' })).toBe('DeepSeek Account')
    expect(providerLabel('deepseek-official', { 'deepseek-official': 'Custom Alias' })).toBe('Custom Alias')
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
