/**
 * The quota adapter registry (node half): the ordered table every provider
 * route resolves through. Adding a provider is one adapter file plus one
 * line here — see docs/decisions/implemented/2026-08-25-quota-provider-adapter.md.
 *
 * Adapters are mutually exclusive by construction (distinct hosts / route
 * keys), so order only breaks ties for a hypothetical overlap; keep the
 * coding plans ahead of the balance meters so a shared-host route prefers
 * the richer windows.
 *
 * @module token-usage/quota/registry
 */

import { clinePassAdapter } from './adapters/cline-pass.ts'
import { commandCodeAdapter } from './adapters/command-code.ts'
import { deepseekAccountAdapter } from './adapters/deepseek-account.ts'
import { deepseekBalanceAdapter } from './adapters/deepseek-balance.ts'
import { kimiAdapter } from './adapters/kimi.ts'
import { magpieAdapter } from './adapters/magpie.ts'
import { mimoAdapter } from './adapters/mimo.ts'
import { minimaxAdapter } from './adapters/minimax.ts'
import { moonshotBalanceAdapter } from './adapters/moonshot-balance.ts'
import { newApiAdapter } from './adapters/new-api.ts'
import { ollamaCloudAdapter } from './adapters/ollama-cloud.ts'
import { opencodeGoAdapter } from './adapters/opencode-go.ts'
import { openKodoAdapter } from './adapters/openkodo.ts'
import { openrouterAdapter } from './adapters/openrouter.ts'
import { siliconFlowAdapter } from './adapters/siliconflow.ts'
import { stepfunAdapter } from './adapters/stepfun.ts'
import { sub2apiAdapter } from './adapters/sub2api.ts'
import { zhipuBalanceAdapter } from './adapters/zhipu-balance.ts'
import { zhipuAdapter } from './adapters/zhipu.ts'
import type { QuotaAdapter, QuotaMatchInput } from './types.ts'

/** Every built-in adapter, most specific first. */
export const QUOTA_ADAPTERS: readonly QuotaAdapter[] = [
  zhipuAdapter,
  kimiAdapter,
  minimaxAdapter,
  opencodeGoAdapter,
  commandCodeAdapter,
  ollamaCloudAdapter,
  openKodoAdapter,
  clinePassAdapter,
  // Ahead of the API-key balance adapter: the account route's default
  // base URL is a deepseek.com host, and first match wins.
  deepseekAccountAdapter,
  deepseekBalanceAdapter,
  // Pay-as-you-go balance & mixed plan adapters (registered AFTER the
  // coding-plan adapters above so shared hosts/routes prefer coding plans).
  moonshotBalanceAdapter,
  zhipuBalanceAdapter,
  mimoAdapter,
  stepfunAdapter,
  // Single-amount balances, grouped together.
  siliconFlowAdapter,
  openrouterAdapter,
  // Relay adapters (strict route-key match only — never probe unknown hosts).
  sub2apiAdapter,
  newApiAdapter,
  // Last: the magpie adapter claims only its route key here — a gateway
  // route is a user-declared name at an arbitrary host, so the service
  // resolves those through the MagpieDetector probe when this table (and
  // every host-based match above) finds nothing.
  magpieAdapter,
]

/**
 * The adapter handling one provider route, or undefined when none does
 * (the `unsupported` payload variant). Resolution reads each adapter's
 * `matches` — host signal first, route key second; see the adapter docs.
 * @param input - the provider route key and its resolvable base URL.
 * @returns the owning adapter, or undefined.
 */
export function resolveQuotaAdapter(input: QuotaMatchInput): QuotaAdapter | undefined {
  return QUOTA_ADAPTERS.find(adapter => adapter.matches(input))
}
