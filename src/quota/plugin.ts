/**
 * Standalone Cordis sub-component for provider quota/balance lookup
 * (`/token-usage/quota`).
 *
 * Kept separate from the main `token-usage` plugin so users can switch off
 * quota lookup (and all credential/network access it needs) from the DSH
 * plugin manager without losing local token usage tracking.
 *
 * @module token-usage/quota/plugin
 */

import type { Context, Volatile } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '../context-health/contract.ts'
import { isOwnSessionEvent } from '../sync.ts'
import { connectionAdmissionOf } from '../route-admission.ts'
import type {
  CustomQuotaConfigMap,
  CustomQuotaConfigPayload,
  CustomQuotaTestPayload,
  QuotaOverviewPayload,
  QuotaPayload,
} from '../wire.ts'
import {
  resolveQuotaCredentials, withCatalogBaseUrl,
  type CredentialRecordReader, type CredentialResolver, type DeepSeekApiKeyAuthorizer, type ProviderDirectory, type SettingsReader,
} from './credentials.ts'
import {
  createCustomQuotaCredentialStore,
  CustomQuotaManager,
  type ActiveModelProviderInfo,
  type HostCredentialRecordsLike,
} from './custom-store.ts'
import { normalizeCustomQuotaConfigMap } from './custom-templates.ts'
import { ProviderTracker, resolveCurrentSighting } from './provider-tracking.ts'
import {
  createCustomQuotaConfigRoute,
  createCustomQuotaTestRoute,
  createQuotaOverviewRoute,
  createQuotaRoute,
} from './quota-route.ts'
import { QuotaService, type QuotaProviderCandidate } from './quota-service.ts'
import type { AccountBalanceReader, AccountPurseBalance } from './types.ts'

export const name = 'token-usage-quota'

const QUOTA_SETTINGS_KEYS = [name, '@laoyuehanni/dsh-token-usage/quota'] as const

function readVolatile<T>(value: Volatile<T> | T | undefined): T | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'object' && value !== null && 'get' in value && typeof (value as { get: unknown }).get === 'function') {
    return (value as Volatile<T>).get() as T
  }
  return value as T
}

/** Composition knobs of the quota sub-component. */
export interface QuotaPluginConfig {
  /** Master switch; `false` skips credential wiring and answers `disabled`. */
  enabled?: boolean
  /** Background refresh interval in seconds (15–3600). */
  intervalSec?: number
  /** Non-secret per-provider custom quota rules (secrets live in `ctx.credentials`). */
  customQuotas?: Volatile<CustomQuotaConfigMap> | CustomQuotaConfigMap
}

export const Config: z<any> = z.object({
  enabled: z.boolean().default(true).description('Enable provider quota/balance lookup'),
  intervalSec: z.number().min(15).max(3600).default(60).description('Quota refresh interval in seconds'),
  customQuotas: z.dict(z.object({
    template: z.string(),
    enabled: z.boolean().default(true),
    params: z.dict(z.string()).default({}),
  })).default({}).volatile().description('Custom per-provider quota lookup rules'),
})

function validateQuotaConfig(config: QuotaPluginConfig): {
  enabled: boolean
  intervalSec: number
  initialCustomQuotas: CustomQuotaConfigMap
} {
  const unknown = Object.keys(config).find(
    key => key !== 'enabled' && key !== 'intervalSec' && key !== 'customQuotas',
  )
  if (unknown !== undefined) {
    throw new Error(`QuotaPluginConfig: unknown key "${unknown}"`)
  }
  const { enabled, intervalSec } = config
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    throw new Error('QuotaPluginConfig: "enabled" must be a boolean')
  }
  if (intervalSec !== undefined && (typeof intervalSec !== 'number' || !Number.isFinite(intervalSec) || intervalSec < 15 || intervalSec > 3600)) {
    throw new Error('QuotaPluginConfig: "intervalSec" must be a number within 15–3600')
  }
  const rawCustom = readVolatile(config.customQuotas)
  if (rawCustom !== undefined && (typeof rawCustom !== 'object' || rawCustom === null || Array.isArray(rawCustom))) {
    throw new Error('QuotaPluginConfig: "customQuotas" must be an object')
  }
  return {
    enabled: enabled !== false,
    intervalSec: Math.min(3600, Math.max(15, Math.round(intervalSec ?? 60))),
    initialCustomQuotas: normalizeCustomQuotaConfigMap(rawCustom),
  }
}

export function apply(ctx: Context, config: QuotaPluginConfig = {}): void {
  const { enabled, intervalSec, initialCustomQuotas } = validateQuotaConfig(config)

  if (!enabled) {
    // Mounted only with both services, like the main entry's routes: a route
    // that answers before `connection` exists would have no admission.
    ctx.inject(['webServer', 'connection'], (webCtx) => {
      const admission = connectionAdmissionOf(webCtx)
      webCtx.effect(() => webCtx.webServer.register(
        createQuotaRoute(() => Promise.resolve({ status: 'disabled', intervalSec } satisfies QuotaPayload), { admission }),
      ), 'token-usage-quota: disabled route')
      webCtx.effect(() => webCtx.webServer.register(
        createQuotaOverviewRoute(() => Promise.resolve({ status: 'disabled', intervalSec } satisfies QuotaOverviewPayload), { admission }),
      ), 'token-usage-quota: disabled overview route')
      webCtx.effect(() => webCtx.webServer.register(
        createCustomQuotaConfigRoute({
          getConfig: () => Promise.resolve({ status: 'disabled' } satisfies CustomQuotaConfigPayload),
        }, { admission }),
      ), 'token-usage-quota: disabled custom config route')
      webCtx.effect(() => webCtx.webServer.register(
        createCustomQuotaTestRoute((request) => Promise.resolve({
          status: 'error',
          provider: request.provider ?? '',
          adapterId: request.template ?? '',
          error: { kind: 'http', message: 'Quota sub-component is disabled', reason: 'provider-error' },
        } satisfies CustomQuotaTestPayload), { admission }),
      ), 'token-usage-quota: disabled custom test route')
    })
    return
  }

  const quotaTracker = new ProviderTracker()
  ctx.on('session/event', (session: Session, event: SessionEvent) => {
    if (!isOwnSessionEvent(session, event)) return
    if (event.type === 'request/context') {
      quotaTracker.observe(session.id, event.data.provider, event.data.model)
      return
    }
    if (event.type === 'assistant/message') {
      quotaTracker.observe(session.id, event.data.message.source.provider, event.data.message.source.model)
    }
  })

  let quotaDirectory: ProviderDirectory | undefined
  let quotaProviderCandidates: (() => readonly QuotaProviderCandidate[]) | undefined
  let quotaReadSettings: SettingsReader = () => undefined
  let quotaResolveCredential: CredentialResolver | undefined
  let quotaReadRecord: CredentialRecordReader | undefined
  let hostCredentialsService: HostCredentialRecordsLike | undefined
  let hostSettingsService: {
    readonly writable?: boolean
    describe?: () => ReadonlyArray<{ ns: string; value?: unknown; revision?: number }>
    mutate?: (ns: string, ops: ReadonlyArray<{ op: 'set'; path: readonly string[]; value: unknown }>, expectedRevision?: number) => Promise<void>
    update?: (ns: string, patch: object, expectedRevision?: number) => Promise<void>
  } | undefined

  // Live non-secret custom quota rules mirror: synced from volatile config on
  // reload and updated immediately when saved via the host management route.
  let cachedCustomRules: CustomQuotaConfigMap = initialCustomQuotas
  let customRulesLocallyCommitted = false

  const readCustomRules = (): CustomQuotaConfigMap => {
    if (!customRulesLocallyCommitted) {
      const volatileNow = readVolatile(config.customQuotas)
      if (volatileNow !== undefined) {
        return normalizeCustomQuotaConfigMap(volatileNow)
      }
    }
    return cachedCustomRules
  }

  const findOwnSettingsDescriptor = (): { ns: string; revision?: number } | undefined => {
    const entries = hostSettingsService?.describe?.()
    if (!Array.isArray(entries)) return undefined
    const matched = QUOTA_SETTINGS_KEYS
      .map(key => entries.find(entry => entry.ns === key))
      .find((entry): entry is { ns: string; value?: unknown; revision?: number } => entry !== undefined)
    if (matched === undefined) return undefined
    return {
      ns: matched.ns,
      ...(typeof matched.revision === 'number' ? { revision: matched.revision } : {}),
    }
  }

  const isSettingsWritable = (): boolean => {
    if (hostSettingsService === undefined) return false
    if (hostSettingsService.writable === false) return false
    if (typeof hostSettingsService.mutate !== 'function' && typeof hostSettingsService.update !== 'function') {
      return false
    }
    return findOwnSettingsDescriptor() !== undefined
  }

  const writeCustomRules = async (next: CustomQuotaConfigMap): Promise<void> => {
    const descriptor = findOwnSettingsDescriptor()
    if (hostSettingsService === undefined || descriptor === undefined) {
      throw new Error('token-usage-quota settings namespace is unavailable')
    }
    if (typeof hostSettingsService.mutate === 'function') {
      await hostSettingsService.mutate(
        descriptor.ns,
        [{ op: 'set', path: ['customQuotas'], value: next }],
        descriptor.revision,
      )
    } else if (typeof hostSettingsService.update === 'function') {
      await hostSettingsService.update(descriptor.ns, { customQuotas: next }, descriptor.revision)
    } else {
      throw new Error('token-usage-quota settings service is read-only')
    }
    cachedCustomRules = next
    customRulesLocallyCommitted = true
  }

  ctx.inject(['llm'], (llmCtx) => {
    llmCtx.effect(() => {
      quotaDirectory = (provider) => {
        const entry = llmCtx.llm.listConfigurableProviders().find(item => item.provider === provider)
        return entry === undefined ? undefined : {
          settingsNs: entry.settingsNs,
          settingsPath: entry.settingsPath,
          displayName: entry.displayName,
        }
      }
      quotaProviderCandidates = () => {
        const activeSet = new Set<string>()
        const listProviders = (llmCtx.llm as unknown as {
          listProviders?: () => ReadonlyArray<{ provider?: string }>
        }).listProviders
        if (typeof listProviders === 'function') {
          for (const item of listProviders.call(llmCtx.llm)) {
            if (typeof item?.provider === 'string' && item.provider !== '') {
              activeSet.add(item.provider)
            }
          }
        }
        const candidates = new Map<string, QuotaProviderCandidate>()
        for (const provider of activeSet) {
          candidates.set(provider, { provider, active: true })
        }
        for (const entry of llmCtx.llm.listConfigurableProviders()) {
          if (entry.provider === '') continue
          const isActive = activeSet.has(entry.provider) || (entry as { declared?: boolean }).declared === true
          const existing = candidates.get(entry.provider)
          if (existing === undefined) {
            candidates.set(entry.provider, {
              provider: entry.provider,
              ...(isActive ? { active: true } : {}),
            })
          } else if (isActive) {
            existing.active = true
          }
        }
        return [...candidates.values()]
      }
      return () => {
        quotaDirectory = undefined
        quotaProviderCandidates = undefined
      }
    }, 'token-usage-quota: provider directory')
  })

  ctx.inject(['settings'], (settingsCtx) => {
    settingsCtx.effect(() => {
      hostSettingsService = settingsCtx.settings as unknown as typeof hostSettingsService
      quotaReadSettings = (ns) => settingsCtx.settings.describe().find(entry => entry.ns === ns)?.value
      // Keep custom quota configuration cohesively inside TokenUsageCard instead
      // of letting the host auto-generate a separate raw schema page.
      const releasePresentation = settingsCtx.settings?.configure?.({ auto: false }, ctx.fiber)
      return () => {
        releasePresentation?.()
        hostSettingsService = undefined
        quotaReadSettings = () => undefined
      }
    }, 'token-usage-quota: settings reader')
  })

  let defaultProviderSelection: (() => string | undefined) | undefined
  ctx.inject(['agentDefaultModel'], (agentCtx) => {
    agentCtx.effect(() => {
      const service = (agentCtx as unknown as {
        agentDefaultModel?: { currentSelection?: () => { provider?: unknown } }
      }).agentDefaultModel
      if (service !== undefined && typeof service.currentSelection === 'function') {
        defaultProviderSelection = () => {
          const provider = service.currentSelection?.().provider
          return typeof provider === 'string' && provider !== '' ? provider : undefined
        }
      }
      return () => { defaultProviderSelection = undefined }
    }, 'token-usage-quota: default model selection seam')
  })

  let readAccountBalance: AccountBalanceReader | undefined
  ctx.inject(['deepseekAccount'], (accountCtx) => {
    accountCtx.effect(() => {
      const account = (accountCtx as unknown as {
        deepseekAccount?: {
          getBalance?: (client: {
            version: string
            locale: string
            timezoneOffsetSeconds: number
          }) => Promise<AccountPurseBalance | null>
        }
      }).deepseekAccount
      const getBalance = account?.getBalance
      if (typeof getBalance !== 'function') return () => {}
      readAccountBalance = () => getBalance.call(account, {
        version: process.env.DSH_CLIENT_VERSION !== undefined && process.env.DSH_CLIENT_VERSION !== ''
          ? process.env.DSH_CLIENT_VERSION
          : '0.0.0',
        locale: Intl.DateTimeFormat().resolvedOptions().locale || 'zh-CN',
        timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
      })
      return () => { readAccountBalance = undefined }
    }, 'token-usage-quota: deepseek account balance')
  })

  let authorizeDeepSeekApiKey: DeepSeekApiKeyAuthorizer | undefined
  ctx.inject(['deepseekAuth'], (authCtx) => {
    authCtx.effect(() => {
      const auth = (authCtx as unknown as {
        deepseekAuth?: {
          authorize?: (request: {
            consumer: string
            accepts: readonly ('api-key' | 'account')[]
            billing?: 'auto' | 'api-key' | 'account'
            route?: string
            destination: { path: string }
          }) => Promise<{
            endpoint?: string
            reference?: string
            headers?: Record<string, string>
          } | undefined>
        }
      }).deepseekAuth
      const authorize = auth?.authorize
      if (typeof authorize !== 'function') return () => {}
      authorizeDeepSeekApiKey = async () => {
        const result = await authorize.call(auth, {
          consumer: 'token-usage-quota',
          accepts: ['api-key'],
          billing: 'api-key',
          route: 'deepseek-official',
          destination: { path: '/user/balance' },
        })
        if (result === undefined) return undefined
        const headers = result.headers ?? {}
        const authHeader = headers['authorization'] ?? headers['Authorization']
        const bearer = typeof authHeader === 'string' ? /^Bearer\s+(.+)$/iu.exec(authHeader)?.[1]?.trim() : undefined
        let baseUrl: string | undefined
        if (typeof result.endpoint === 'string' && result.endpoint !== '') {
          try { baseUrl = new URL(result.endpoint).origin } catch { /* ignore malformed endpoint */ }
        }
        return {
          ...(bearer !== undefined && bearer !== '' ? { apiKey: bearer } : {}),
          ...(baseUrl !== undefined ? { baseUrl } : {}),
          ...(typeof result.reference === 'string' && result.reference !== '' ? { apiKeyEnv: result.reference } : {}),
        }
      }
      return () => { authorizeDeepSeekApiKey = undefined }
    }, 'token-usage-quota: deepseekAuth api-key bridge')
  })

  ctx.inject(['credentials'], (credentialsCtx) => {
    credentialsCtx.effect(() => {
      hostCredentialsService = credentialsCtx.credentials as unknown as HostCredentialRecordsLike
      quotaResolveCredential = async ref =>
        (await credentialsCtx.credentials.resolve(credentialRef(ref)))?.value
      const recordReader = (credentialsCtx.credentials as unknown as {
        readRecord?: (key: string) => Promise<{ key?: string } | undefined>
      }).readRecord
      if (typeof recordReader === 'function') {
        quotaReadRecord = key => recordReader.call(credentialsCtx.credentials, key)
      }
      return () => {
        hostCredentialsService = undefined
        quotaResolveCredential = undefined
        quotaReadRecord = undefined
      }
    }, 'token-usage-quota: credential seam')
  })

  const customCredentialStore = createCustomQuotaCredentialStore(() => hostCredentialsService)

  const listActiveModelProviders = async (): Promise<readonly ActiveModelProviderInfo[]> => {
    const candidates = (quotaProviderCandidates?.() ?? []).filter(item => item.active === true)
    return Promise.all(
      candidates.map(async (candidate) => {
        // Resolve only settings metadata (displayName + baseUrl) without
        // touching any inference API keys or env secrets.
        const resolved = withCatalogBaseUrl(candidate.provider, await resolveQuotaCredentials({
          provider: candidate.provider,
          ...(quotaDirectory !== undefined ? { directory: quotaDirectory } : {}),
          readSettings: quotaReadSettings,
          skipSecret: true,
        }))
        return {
          provider: candidate.provider,
          ...(resolved.displayName !== undefined ? { displayName: resolved.displayName } : {}),
          ...(resolved.baseUrl !== undefined ? { baseUrl: resolved.baseUrl } : {}),
        }
      }),
    )
  }

  const quotaService = new QuotaService({
    resolveSighting: sessionId => resolveCurrentSighting({
      tracker: quotaTracker,
      ...(sessionId !== undefined ? { sessionId } : {}),
      defaultProvider: () => defaultProviderSelection?.(),
    }),
    resolveCredentials: async provider => withCatalogBaseUrl(provider, await resolveQuotaCredentials({
      provider,
      ...(quotaDirectory !== undefined ? { directory: quotaDirectory } : {}),
      readSettings: quotaReadSettings,
      ...(quotaResolveCredential !== undefined ? { resolveCredential: quotaResolveCredential } : {}),
      ...(quotaReadRecord !== undefined ? { readRecord: quotaReadRecord } : {}),
      ...(authorizeDeepSeekApiKey !== undefined ? { authorizeDeepSeekApiKey } : {}),
    })),
    listProviders: () => quotaProviderCandidates?.() ?? [],
    readAccountBalance: () => readAccountBalance?.() ?? Promise.resolve(null),
    resolveCustomRule: provider => readCustomRules()[provider],
    listCustomProviders: () => Object.keys(readCustomRules()),
    readCustomSecrets: provider => customCredentialStore.read(provider),
    intervalSec,
  })

  const customManager = new CustomQuotaManager({
    readRules: readCustomRules,
    writeRules: writeCustomRules,
    isSettingsWritable,
    credentialStore: customCredentialStore,
    listActiveProviders: listActiveModelProviders,
    onRulesChanged: () => { quotaService.clearCache() },
  })

  ctx.on('loader/volatile-update', () => {
    const next = readVolatile(config.customQuotas)
    if (next !== undefined) {
      cachedCustomRules = normalizeCustomQuotaConfigMap(next)
      customRulesLocallyCommitted = false
    }
    quotaService.clearCache()
  })

  ctx.inject(['webServer', 'connection'], (webCtx) => {
    const admission = connectionAdmissionOf(webCtx)
    webCtx.effect(() => webCtx.webServer.register(
      createQuotaRoute((sessionId, providerHint, modelHint) => quotaService.snapshot(sessionId, providerHint, modelHint), { admission }),
    ), 'token-usage-quota: route')
    webCtx.effect(() => webCtx.webServer.register(
      createQuotaOverviewRoute(options => quotaService.snapshotAll(options), { admission }),
    ), 'token-usage-quota: overview route')
    webCtx.effect(() => webCtx.webServer.register(
      createCustomQuotaConfigRoute({
        getConfig: () => customManager.getConfig(),
        saveRule: request => customManager.saveRule(request),
        deleteRule: provider => customManager.deleteRule(provider),
      }, { admission }),
    ), 'token-usage-quota: custom config route')
    webCtx.effect(() => webCtx.webServer.register(
      createCustomQuotaTestRoute(request => customManager.testRule(request), { admission }),
    ), 'token-usage-quota: custom test route')
  })

  // Optional one-way read-only bridge for the main plugin's `token_usage_stats`
  // agent tool. Kept outside static `inject` so the quota sub-component still
  // runs cleanly standalone and never exposes credentials to the main plugin.
  ctx.inject(['tokenUsageCore'], (coreCtx) => {
    coreCtx.effect(() => coreCtx.tokenUsageCore.registerQuotaProvider({
      getOverview: options => quotaService.snapshotAll({
        forceRefresh: false,
        ...(options?.provider !== undefined ? { provider: options.provider } : {}),
      }),
    }), 'token-usage-quota: core bridge')
  })
}
