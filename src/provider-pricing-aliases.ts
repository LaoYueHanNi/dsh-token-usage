/**
 * Runtime URL-based provider alias inference for pricing resolution.
 *
 * When a user registers a third-party provider under an arbitrary custom route
 * key in DSH (most commonly Command Code, which is absent from pi-ai's catalog,
 * or a custom-named OpenCode Go / Vercel AI Gateway route), the configured
 * base URL still identifies the upstream billing platform. This module maps
 * such custom route keys onto canonical `model_pricing.json` provider IDs so
 * two-dimensional `(provider, model)` pricing matches automatically.
 *
 * @module token-usage/provider-pricing-aliases
 */

import { isCommandCodeUrl } from './quota/adapters/command-code.ts'
import { isOpenCodeGoUrl } from './quota/adapters/opencode-go.ts'

function firstNonEmptyString(...values: readonly unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return undefined
}

/** Whether a base URL points at OpenCode Console (pay-as-you-go), excluding Go. */
function isOpenCodeConsoleUrl(baseUrl: string | undefined): boolean {
  if (baseUrl === undefined || baseUrl === '' || isOpenCodeGoUrl(baseUrl)) return false
  try {
    const url = new URL(baseUrl)
    const host = url.hostname.toLowerCase()
    if (host !== 'opencode.ai' && !host.endsWith('.opencode.ai')) return false
    const path = url.pathname.toLowerCase()
    return /(?:^|\/)(?:zen|inference)(?:\/|$)/u.test(path)
  } catch {
    return false
  }
}

/** Whether a base URL points at Vercel AI Gateway. */
function isVercelAiGatewayUrl(baseUrl: string | undefined): boolean {
  if (baseUrl === undefined || baseUrl === '') return false
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    return host === 'ai-gateway.vercel.sh' || host.endsWith('.ai-gateway.vercel.sh')
  } catch {
    return false
  }
}

/** Infer a canonical `model_pricing.json` provider ID from a route's base URL. */
export function canonicalProviderIdFromBaseUrl(baseUrl: string | undefined): string | undefined {
  if (baseUrl === undefined || baseUrl === '') return undefined
  if (isCommandCodeUrl(baseUrl)) return 'commandcode'
  if (isOpenCodeGoUrl(baseUrl)) return 'opencode-go'
  if (isOpenCodeConsoleUrl(baseUrl)) return 'opencode'
  if (isVercelAiGatewayUrl(baseUrl)) return 'vercel-ai-gateway'
  return undefined
}

/** Extract `routeKey → canonicalProviderId` aliases from `llm-pi-ai` settings and configurable providers. */
export function inferProviderPricingAliases(input: {
  piAiSettings?: unknown
  configurableProviders?: ReadonlyArray<{ id?: string; defaultBaseURL?: unknown; baseUrl?: unknown }>
}): Readonly<Record<string, string>> {
  const aliases: Record<string, string> = {}
  const recordIfRecognized = (routeKey: string, baseUrl: unknown): void => {
    if (routeKey === '' || typeof baseUrl !== 'string' || baseUrl === '') return
    const canonical = canonicalProviderIdFromBaseUrl(baseUrl)
    if (canonical !== undefined && routeKey.toLowerCase() !== canonical) {
      aliases[routeKey] = canonical
    }
  }
  for (const entry of input.configurableProviders ?? []) {
    if (typeof entry.id !== 'string' || entry.id === '') continue
    recordIfRecognized(entry.id, firstNonEmptyString(entry.baseUrl, entry.defaultBaseURL))
  }
  const settingsObj = typeof input.piAiSettings === 'object' && input.piAiSettings !== null
    ? input.piAiSettings as Record<string, unknown>
    : undefined
  const providersDict = typeof settingsObj?.providers === 'object' && settingsObj.providers !== null && !Array.isArray(settingsObj.providers)
    ? settingsObj.providers as Record<string, unknown>
    : undefined
  if (providersDict !== undefined) {
    for (const [routeKey, raw] of Object.entries(providersDict)) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
      const entry = raw as Record<string, unknown>
      recordIfRecognized(routeKey, firstNonEmptyString(entry.baseUrl, entry.baseURL, entry.url))
    }
  }
  return aliases
}
