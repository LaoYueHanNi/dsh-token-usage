/**
 * The quota adapter registry (node half): the ordered table every provider
 * route resolves through. Adding a provider is one adapter file plus one
 * line here — see docs/decisions/proposed/0001-quota-provider-adapter.md.
 *
 * Adapters are mutually exclusive by construction (distinct hosts / route
 * keys), so order only breaks ties for a hypothetical overlap; keep the
 * coding plans ahead of the balance meters so a shared-host route prefers
 * the richer windows.
 *
 * @module token-usage/quota/registry
 */

import { commandCodeAdapter } from './adapters/command-code.ts'
import { deepseekAccountAdapter } from './adapters/deepseek-account.ts'
import { deepseekBalanceAdapter } from './adapters/deepseek-balance.ts'
import { kimiAdapter } from './adapters/kimi.ts'
import { magpieAdapter } from './adapters/magpie.ts'
import { minimaxAdapter } from './adapters/minimax.ts'
import { opencodeGoAdapter } from './adapters/opencode-go.ts'
import { openrouterAdapter } from './adapters/openrouter.ts'
import { zhipuAdapter } from './adapters/zhipu.ts'
import type { QuotaAdapter, QuotaMatchInput } from './types.ts'

/** Every built-in adapter, most specific first. */
export const QUOTA_ADAPTERS: readonly QuotaAdapter[] = [
  zhipuAdapter,
  kimiAdapter,
  minimaxAdapter,
  opencodeGoAdapter,
  commandCodeAdapter,
  // Ahead of the API-key balance adapter: the account route's default
  // base URL is a deepseek.com host, and first match wins.
  deepseekAccountAdapter,
  deepseekBalanceAdapter,
  openrouterAdapter,
  // Last: the magpie adapter claims only its route key here — a gateway
  // route is a user-declared name at an arbitrary host, so the service
  // resolves those through the MagpieDetector probe when this table (and
  // every host-based match above) finds nothing.
  magpieAdapter,
]

/** The custom-adapter layers {@link resolveQuotaAdapter} consults around
 * the built-in table. */
export interface ResolveQuotaAdapterOptions {
  /** Custom adapters declared `overrideBuiltin: true` (checked first). */
  overrideCustom?: readonly QuotaAdapter[]
  /** Custom adapters declared `overrideBuiltin: false` (checked after the
   * built-ins, before the service's gateway probe). */
  fallbackCustom?: readonly QuotaAdapter[]
}

/**
 * The adapter handling one provider route, or undefined when none does
 * (the `unsupported` payload variant). Resolution reads each adapter's
 * `matches` — host signal first, route key second; see the adapter docs.
 *
 * User-configured custom endpoints join the table in two layers: rules
 * declared `overrideBuiltin: true` are consulted BEFORE the built-ins, the
 * rest AFTER them — so a default custom rule never steals a vendor the
 * built-in table already covers.
 * @param input - the provider route key and its resolvable base URL.
 * @param options - the two custom layers; omitted keeps the built-in-only
 * resolution every existing caller relies on.
 * @returns the owning adapter, or undefined.
 */
export function resolveQuotaAdapter(
  input: QuotaMatchInput,
  options?: ResolveQuotaAdapterOptions,
): QuotaAdapter | undefined {
  return options?.overrideCustom?.find(adapter => adapter.matches(input))
    ?? QUOTA_ADAPTERS.find(adapter => adapter.matches(input))
    ?? options?.fallbackCustom?.find(adapter => adapter.matches(input))
}
