/**
 * Registry routing tests: provider route keys and base-URL hosts resolve
 * to the owning adapter (host match as the stronger signal), and unknown
 * providers resolve to undefined (the `unsupported` payload variant).
 */
import { describe, expect, it } from 'vitest'
import { QUOTA_ADAPTERS, resolveQuotaAdapter } from '../src/quota/registry.ts'

describe('resolveQuotaAdapter', () => {
  it('routes the built-in route keys', () => {
    expect(resolveQuotaAdapter({ provider: 'zai-coding-cn' })?.id).toBe('zhipu-coding-plan')
    expect(resolveQuotaAdapter({ provider: 'deepseek-official' })?.id).toBe('deepseek-balance')
    expect(resolveQuotaAdapter({ provider: 'deepseek-account' })?.id).toBe('deepseek-account')
    expect(resolveQuotaAdapter({ provider: 'openrouter' })?.id).toBe('openrouter-credits')
    expect(resolveQuotaAdapter({ provider: 'minimax' })?.id).toBe('minimax-coding-plan')
    expect(resolveQuotaAdapter({ provider: 'kimi-coding' })?.id).toBe('kimi-coding-plan')
    expect(resolveQuotaAdapter({ provider: 'opencode-go' })?.id).toBe('opencode-go')
    // The magpie route key claims its adapter outright; every other
    // gateway-shaped route waits for the service's probe.
    expect(resolveQuotaAdapter({ provider: 'magpie' })?.id).toBe('magpie-quotas')
  })

  it('does not claim gateway hosts without the probe', () => {
    // A loopback host is not evidence of magpie (other local gateways
    // live there too): only the route key or the detector's hello
    // verdict routes here — see quota-service.spec.ts.
    expect(resolveQuotaAdapter({ provider: 'my-gateway', baseUrl: 'http://127.0.0.1:3425/v1' })).toBeUndefined()
  })

  it('routes user-declared routes by base-URL host', () => {
    expect(resolveQuotaAdapter({ provider: 'my-gateway', baseUrl: 'https://api.kimi.com/coding/v1' })?.id).toBe('kimi-coding-plan')
    expect(resolveQuotaAdapter({ provider: 'my-gateway', baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4' })?.id).toBe('zhipu-coding-plan')
    expect(resolveQuotaAdapter({ provider: 'my-gateway', baseUrl: 'https://openrouter.ai/api/v1' })?.id).toBe('openrouter-credits')
    expect(resolveQuotaAdapter({ provider: 'my-gateway', baseUrl: 'https://opencode.ai/zen/go/v1' })?.id).toBe('opencode-go')
    expect(resolveQuotaAdapter({ provider: 'my-gateway', baseUrl: 'https://api.commandcode.ai/provider/v1' })?.id).toBe('command-code')
    expect(resolveQuotaAdapter({ provider: 'my-gateway', baseUrl: 'https://api.siliconflow.cn/v1' })?.id).toBe('siliconflow-balance')
    expect(resolveQuotaAdapter({ provider: 'my-gateway', baseUrl: 'https://ollama.com/v1' })?.id).toBe('ollama-cloud')
    expect(resolveQuotaAdapter({ provider: 'my-gateway', baseUrl: 'https://api.openkodo.dev/v1' })?.id).toBe('openkodo-plan')
    expect(resolveQuotaAdapter({ provider: 'my-gateway', baseUrl: 'https://api.cline.bot/api/v1' })?.id).toBe('cline-pass')
    expect(resolveQuotaAdapter({
      provider: 'deepseek-account',
      baseUrl: 'https://api.deepseek.com/anthropic',
    })?.id).toBe('deepseek-account')
  })

  it('keeps the new host matches off neighbouring providers', () => {
    // The four host-only families must not claim a route key on their own:
    // pi-ai ships no catalog entry for them, so a bare name stays unsupported.
    for (const provider of ['siliconflow', 'ollama', 'openkodo', 'cline-pass']) {
      expect(resolveQuotaAdapter({ provider })).toBeUndefined()
    }
    expect(resolveQuotaAdapter({ provider: 'my-gateway', baseUrl: 'http://localhost:11434/v1' })).toBeUndefined()
    expect(resolveQuotaAdapter({ provider: 'my-gateway', baseUrl: 'https://api.siliconflow.com.cn/v1' })).toBeUndefined()
    expect(resolveQuotaAdapter({ provider: 'my-gateway', baseUrl: 'https://api.cline.com/v1' })).toBeUndefined()
    expect(resolveQuotaAdapter({ provider: 'my-gateway', baseUrl: 'https://notopenkodo.dev/v1' })).toBeUndefined()
  })

  it('returns undefined for providers no adapter handles', () => {
    expect(resolveQuotaAdapter({ provider: 'anthropic', baseUrl: 'https://api.anthropic.com' })).toBeUndefined()
    expect(resolveQuotaAdapter({ provider: 'my-relay' })).toBeUndefined()
    // Command Code owns no catalog route: a bare name claims nothing,
    // the commandcode.ai host does.
    expect(resolveQuotaAdapter({ provider: 'command-code' })).toBeUndefined()
  })

  it('registers every adapter with a distinct id', () => {
    const ids = QUOTA_ADAPTERS.map(adapter => adapter.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('routes the 6 newly added domestic and relay adapters and enforces coding-plan precedence', () => {
    // Coding plans MUST always beat pay-as-you-go balance adapters on shared hosts/routes.
    expect(resolveQuotaAdapter({ provider: 'kimi-coding', baseUrl: 'https://api.kimi.com/coding' })?.id).toBe('kimi-coding-plan')
    expect(resolveQuotaAdapter({ provider: 'zai-coding-cn', baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4' })?.id).toBe('zhipu-coding-plan')

    // Domestic balance & Token Plan routes.
    expect(resolveQuotaAdapter({ provider: 'moonshot' })?.id).toBe('moonshot-balance')
    expect(resolveQuotaAdapter({ provider: 'moonshotai' })?.id).toBe('moonshot-balance')
    expect(resolveQuotaAdapter({ provider: 'custom', baseUrl: 'https://api.moonshot.cn/v1' })?.id).toBe('moonshot-balance')
    expect(resolveQuotaAdapter({ provider: 'custom', baseUrl: 'https://api.moonshot.ai/v1' })?.id).toBe('moonshot-balance')
    expect(resolveQuotaAdapter({ provider: 'zhipu' })?.id).toBe('zhipu-balance')
    expect(resolveQuotaAdapter({ provider: 'bigmodel' })?.id).toBe('zhipu-balance')
    expect(resolveQuotaAdapter({ provider: 'mimo' })?.id).toBe('mimo')
    expect(resolveQuotaAdapter({ provider: 'mimo-token-plan' })?.id).toBe('mimo')
    expect(resolveQuotaAdapter({ provider: 'custom', baseUrl: 'https://api.xiaomimimo.com/v1' })?.id).toBe('mimo')
    expect(resolveQuotaAdapter({ provider: 'custom', baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1' })?.id).toBe('mimo')
    expect(resolveQuotaAdapter({ provider: 'stepfun' })?.id).toBe('stepfun')
    expect(resolveQuotaAdapter({ provider: 'custom', baseUrl: 'https://api.stepfun.com/v1' })?.id).toBe('stepfun')

    // Relay adapters match explicit route keys only.
    expect(resolveQuotaAdapter({ provider: 'sub2api', baseUrl: 'https://relay.example.com/v1' })?.id).toBe('sub2api')
    expect(resolveQuotaAdapter({ provider: 'my-sub2api', baseUrl: 'https://relay.example.com/v1' })?.id).toBe('sub2api')
    expect(resolveQuotaAdapter({ provider: 'newapi', baseUrl: 'https://relay.example.com/v1' })?.id).toBe('new-api')
    expect(resolveQuotaAdapter({ provider: 'new-api', baseUrl: 'https://relay.example.com/v1' })?.id).toBe('new-api')
    expect(resolveQuotaAdapter({ provider: 'oneapi', baseUrl: 'https://relay.example.com/v1' })?.id).toBe('new-api')
    expect(resolveQuotaAdapter({ provider: 'one-api', baseUrl: 'https://relay.example.com/v1' })?.id).toBe('new-api')
    expect(resolveQuotaAdapter({ provider: 'voapi', baseUrl: 'https://relay.example.com/v1' })?.id).toBe('new-api')

    // Security boundary: arbitrary third-party or official routes never match sub2api/new-api.
    expect(resolveQuotaAdapter({ provider: 'openai', baseUrl: 'https://api.openai.com/v1' })).toBeUndefined()
    expect(resolveQuotaAdapter({ provider: 'anthropic', baseUrl: 'https://api.anthropic.com/v1' })).toBeUndefined()
    expect(resolveQuotaAdapter({ provider: 'my-proxy', baseUrl: 'https://proxy.example.com/v1' })).toBeUndefined()
  })
})
