/**
 * Provider credential + base-URL resolution (node half): the chain that
 * turns a provider ROUTE KEY into the material a quota adapter needs.
 *
 * The llm service never exposes keys or base URLs by design, so the chain
 * reads them from where the adapters themselves read them:
 * 1. the provider directory (`ctx.llm.listConfigurableProviders()`) maps a
 *    route to its settings namespace + path — with a built-in fallback for
 *    the known shapes (pi-ai routes → `llm-pi-ai` `providers.<route>`;
 *    `deepseek-official` → the whole `llm-deepseek` section;
 *    `deepseek-account` → the whole `llm-deepseek-account` section);
 * 2. the settings section at that path carries the profile
 *    (`{ apiKeyEnv, baseURL, … }`) — `apiKeyEnv` is a credential
 *    REFERENCE (an environment-variable name), never a value;
 * 3. the key resolves through the credentials seam (`credentials.resolve`),
 *    then a feature-detected `llm-pi-ai/<route>` record (newer hosts store
 *    the key the settings UI captured there), then the process env. The
 *    default env name comes from the profile, else pi-ai's per-route
 *    convention (`zai-coding-cn` → `ZAI_CODING_CN_API_KEY`, generic
 *    uppercase-dash-to-underscore otherwise).
 *
 * The base URL is the profile's `baseURL` override, else the built-in
 * catalog default for the known coding-plan routes — enough for host
 * matching (station choice) even though quota endpoints stay fixed.
 *
 * @module token-usage/quota/credentials
 */

/** Where a provider's profile lives in the settings document. */
export interface ProviderDirectoryEntry {
  settingsNs: string
  settingsPath: readonly string[]
  displayName?: string
  defaultBaseUrl?: string
}

/** The resolvable material of one provider route. */
export interface ResolvedQuotaCredentials {
  /** The API key, or undefined when no configured source holds one. */
  apiKey?: string
  /** The env-variable name the key was expected under (diagnostics). */
  apiKeyEnv?: string
  /** Inference base URL when one is resolvable (override or catalog). */
  baseUrl?: string
  /** Human-readable provider name when one is resolvable. */
  displayName?: string
}

/** Directory thunk: route key → its settings location (host llm service
 * backed); undefined when the route is unknown to the directory. */
export type ProviderDirectory = (provider: string) => ProviderDirectoryEntry | undefined

/** Settings read thunk: namespace → resolved section value (unknown shape). */
export type SettingsReader = (ns: string) => unknown

/** Credential seam: an env-var reference → its value, if configured. */
export type CredentialResolver = (ref: string) => Promise<string | undefined>

/** Record-store seam (feature-detected, newer hosts only): a
 * `scope/provider` record key → its api-key material, if stored. */
export type CredentialRecordReader = (key: string) => Promise<{ key?: string } | undefined>

/** Optional DSH 0.3+ `ctx.deepseekAuth` bridge for the official API-key route. */
export type DeepSeekApiKeyAuthorizer = () => Promise<{
  apiKey?: string
  baseUrl?: string
  apiKeyEnv?: string
} | undefined>

/** Resolve the settings namespace owning one provider route's profile. */
export function settingsNsOfProvider(provider: string, directory?: ProviderDirectory): string {
  const entry = directory?.(provider)
    ?? BUILTIN_DIRECTORY[provider]
    ?? { settingsNs: 'llm-pi-ai', settingsPath: ['providers', provider] }
  return entry.settingsNs
}

/** The built-in directory fallback for the known non-pi-ai settings shapes. */
const BUILTIN_DIRECTORY: Record<string, ProviderDirectoryEntry> = {
  'deepseek-official': { settingsNs: 'llm-deepseek', settingsPath: [], displayName: 'DeepSeek API' },
  'deepseek-account': { settingsNs: 'llm-deepseek-account', settingsPath: [], displayName: 'DeepSeek Account' },
}

/** pi-ai route → default credential record key (`llm-pi-ai/<route>`). */
function recordKeyOf(provider: string): string {
  return `llm-pi-ai/${provider}`
}

/** pi-ai's per-route env-var convention for the routes we ship adapters
 * for; the generic mangling below covers everything else. */
const KNOWN_ENV_NAMES: Record<string, string> = {
  'zai-coding-cn': 'ZAI_CODING_CN_API_KEY',
  zai: 'ZAI_API_KEY',
  'kimi-coding': 'KIMI_API_KEY',
  'opencode-go': 'OPENCODE_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
}

/** The generic env-name convention pi-ai applies: uppercase, every
 * non-alphanumeric run → `_` (`my-gateway` → `MY_GATEWAY_API_KEY`). */
function defaultEnvNameOf(provider: string): string {
  return `${provider.toUpperCase().replace(/[^A-Z0-9]+/gu, '_')}_API_KEY`
}

/** The catalog base URLs of routes whose profiles carry no `baseURL` —
 * the inference endpoints the pi-ai catalog ships; quota adapters only
 * ever read the HOST off these. */
const CATALOG_BASE_URLS: Record<string, string> = {
  'zai-coding-cn': 'https://open.bigmodel.cn/api/coding/paas/v4',
  zai: 'https://api.z.ai/api/paas/v4',
  'kimi-coding': 'https://api.kimi.com/coding/v1',
  minimax: 'https://api.minimax.io/v1',
  'minimax-cn': 'https://api.minimaxi.com/v1',
  'opencode-go': 'https://opencode.ai/zen/go/v1',
}

/** Walk a settings section along a path; undefined as soon as a hop is
 * not an object holding the next key. */
function walkPath(section: unknown, path: readonly string[]): unknown {
  let current: unknown = section
  for (const key of path) {
    if (typeof current !== 'object' || current === null) return undefined
    current = (current as Record<string, unknown>)[key]
  }
  return current
}

/** A string field off an unknown-shaped profile. */
function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Resolve one provider route's quota credentials.
 * @param input - the route and the three seams (each optional; a missing
 * seam simply shortens the chain).
 * @returns the key material found and the resolvable base URL / name.
 */
export async function resolveQuotaCredentials(input: {
  provider: string
  directory?: ProviderDirectory
  readSettings: SettingsReader
  resolveCredential?: CredentialResolver
  readRecord?: CredentialRecordReader
  authorizeDeepSeekApiKey?: DeepSeekApiKeyAuthorizer
  /** When true, only resolve settings metadata (`baseUrl` / `displayName`) without reading any secret or env var. */
  skipSecret?: boolean
}): Promise<ResolvedQuotaCredentials> {
  const { provider } = input
  // Directory entry: the host's llm service when injected, else the
  // built-in shapes (every non-deepseek route is a pi-ai settings dict key).
  const entry = input.directory?.(provider)
    ?? BUILTIN_DIRECTORY[provider]
    ?? { settingsNs: 'llm-pi-ai', settingsPath: ['providers', provider] }

  const profile = walkPath(input.readSettings(entry.settingsNs), entry.settingsPath)
  const record = typeof profile === 'object' && profile !== null ? profile as Record<string, unknown> : {}
  const apiKeyEnv = stringField(record.apiKeyEnv)
  const baseURL = stringField(record.baseURL)
  const ref = apiKeyEnv ?? KNOWN_ENV_NAMES[provider] ?? defaultEnvNameOf(provider)

  // On DSH 0.3+, `ctx.deepseekAuth` owns the official API-key deployment
  // (baseURL + normalized key + credential reference). Prefer it when mounted,
  // falling back cleanly to the settings/credentials/env chain on 0.2.x hosts.
  let authBaseUrl: string | undefined
  let authApiKeyEnv: string | undefined
  let apiKey: string | undefined
  if (input.skipSecret !== true) {
    if (provider === 'deepseek-official' && input.authorizeDeepSeekApiKey !== undefined) {
      try {
        const authorized = await input.authorizeDeepSeekApiKey()
        if (authorized !== undefined) {
          apiKey = stringField(authorized.apiKey)
          authBaseUrl = stringField(authorized.baseUrl)
          authApiKeyEnv = stringField(authorized.apiKeyEnv)
        }
      } catch {
        // Fall through to the direct settings/credentials chain if deepseekAuth cannot resolve.
      }
    }

    // Chain: credentials seam → pi-ai record store → process env. Each
    // layer is per-call by contract; no layer caches across queries.
    if (apiKey === undefined && input.resolveCredential !== undefined) {
      apiKey = await input.resolveCredential(ref)
    }
    if (apiKey === undefined && input.readRecord !== undefined) {
      const stored = await input.readRecord(recordKeyOf(provider))
      apiKey = stringField(stored?.key)
    }
    if (apiKey === undefined) {
      apiKey = stringField(process.env[ref])
    }
  }

  const effectiveBaseUrl = baseURL ?? authBaseUrl ?? entry.defaultBaseUrl
  return {
    ...(apiKey !== undefined ? { apiKey } : {}),
    apiKeyEnv: authApiKeyEnv ?? ref,
    ...(effectiveBaseUrl !== undefined ? { baseUrl: effectiveBaseUrl } : {}),
    ...(entry.displayName !== undefined ? { displayName: entry.displayName } : {}),
  }
}

/**
 * Layer the catalog default base URL under a resolution that found none —
 * the known coding-plan routes' catalog endpoints, so host-based adapter
 * matching works even when the profile omits `baseURL` (the common case:
 * pi-ai inherits the catalog silently).
 * @param provider - the route key.
 * @param resolved - the credential resolution (its `baseUrl` wins).
 * @returns the resolution with a catalog fallback base URL filled in.
 */
export function withCatalogBaseUrl(
  provider: string,
  resolved: ResolvedQuotaCredentials,
): ResolvedQuotaCredentials {
  if (resolved.baseUrl !== undefined) return resolved
  const fallback = CATALOG_BASE_URLS[provider]
  if (fallback === undefined) return resolved
  return { ...resolved, baseUrl: fallback }
}
