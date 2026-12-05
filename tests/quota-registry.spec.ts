/**
 * Registry routing tests: provider route keys and base-URL hosts resolve
 * to the owning adapter (host match as the stronger signal), unknown
 * providers resolve to undefined (the `unsupported` payload variant), and
 * the two user-configured custom layers resolve around the built-ins.
 */
import { describe, expect, it } from 'vitest'
import {
  createCustomQuotaAdapters,
  validateCustomQuotaEndpoints,
} from '../src/quota/adapters/custom.ts'
import { QUOTA_ADAPTERS, resolveQuotaAdapter } from '../src/quota/registry.ts'

/** Compile raw rule entries into the two custom layers the registry takes. */
function layersOf(entries: readonly unknown[]): {
  overrideCustom: ReturnType<typeof createCustomQuotaAdapters>[number]['adapter'][]
  fallbackCustom: ReturnType<typeof createCustomQuotaAdapters>[number]['adapter'][]
} {
  const compiled = createCustomQuotaAdapters(validateCustomQuotaEndpoints(entries))
  return {
    overrideCustom: compiled.filter(entry => entry.overrideBuiltin).map(entry => entry.adapter),
    fallbackCustom: compiled.filter(entry => !entry.overrideBuiltin).map(entry => entry.adapter),
  }
}

/** A minimal valid custom rule. */
function ruleOf(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    label: 'My Relay',
    provider: 'my-relay',
    endpoint: '/api/user/self',
    extract: { balancePath: 'data.quota', unit: 'USD' },
    ...overrides,
  }
}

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
    expect(resolveQuotaAdapter({
      provider: 'deepseek-account',
      baseUrl: 'https://api.deepseek.com/anthropic',
    })?.id).toBe('deepseek-account')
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

  it('resolves the same way without options as before', () => {
    expect(resolveQuotaAdapter({ provider: 'zai-coding-cn' })?.id).toBe('zhipu-coding-plan')
    expect(resolveQuotaAdapter({ provider: 'anthropic' })).toBeUndefined()
    expect(resolveQuotaAdapter({ provider: 'my-relay' }, {})).toBeUndefined()
  })

  it('never lets a default custom rule steal a built-in vendor', () => {
    const { overrideCustom, fallbackCustom } = layersOf([
      ruleOf({ id: 'ds', provider: 'deepseek-official' }),
      ruleOf({ id: 'or', provider: undefined, baseUrlPrefix: 'https://openrouter.ai/api/v1' }),
    ])
    expect(resolveQuotaAdapter({ provider: 'deepseek-official' }, { overrideCustom, fallbackCustom })?.id)
      .toBe('deepseek-balance')
    expect(resolveQuotaAdapter({ provider: 'my-openrouter', baseUrl: 'https://openrouter.ai/api/v1' }, {
      overrideCustom, fallbackCustom,
    })?.id).toBe('openrouter-credits')
  })

  it('lets an overrideBuiltin rule win over the built-in table', () => {
    const { overrideCustom, fallbackCustom } = layersOf([
      ruleOf({ id: 'ds', provider: 'deepseek-official', overrideBuiltin: true }),
    ])
    expect(resolveQuotaAdapter({ provider: 'deepseek-official' }, { overrideCustom, fallbackCustom })?.id)
      .toBe('custom:ds')
  })

  it('claims an otherwise-unsupported route through the fallback layer', () => {
    const { overrideCustom, fallbackCustom } = layersOf([ruleOf({ id: 'relay' })])
    expect(resolveQuotaAdapter({ provider: 'my-relay' }, { overrideCustom, fallbackCustom })?.id)
      .toBe('custom:relay')
    expect(resolveQuotaAdapter({ provider: 'other' }, { overrideCustom, fallbackCustom })).toBeUndefined()
  })

  it('resolves several custom rules first-match-wins in declaration order', () => {
    const { overrideCustom, fallbackCustom } = layersOf([
      ruleOf({ id: 'first', provider: undefined, baseUrlPrefix: 'https://relay.example.com/v1' }),
      ruleOf({ id: 'second', provider: undefined, baseUrlPrefix: 'https://relay.example.com' }),
      ruleOf({ id: 'third', provider: 'my-relay' }),
    ])
    expect(resolveQuotaAdapter({ provider: 'my-relay', baseUrl: 'https://relay.example.com/v1' }, {
      overrideCustom, fallbackCustom,
    })?.id).toBe('custom:first')
    expect(resolveQuotaAdapter({ provider: 'my-relay', baseUrl: 'https://relay.example.com/other' }, {
      overrideCustom, fallbackCustom,
    })?.id).toBe('custom:second')
    expect(resolveQuotaAdapter({ provider: 'my-relay' }, { overrideCustom, fallbackCustom })?.id)
      .toBe('custom:third')
  })
})
