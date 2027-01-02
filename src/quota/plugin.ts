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

import { homedir } from 'node:os'
import { join } from 'node:path'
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
import {
  DEFAULT_GLM_AUTO_REDEEM_CONFIG,
  GLM_AUTO_REDEEM_BEFORE_KEYS,
  isGlmAutoRedeemBefore,
  normalizeGlmAutoRedeemConfig,
  type CustomQuotaConfigMap,
  type CustomQuotaConfigPayload,
  type CustomQuotaTestPayload,
  type GlmAutoRedeemConfig,
  type GlmAutoRedeemConfigPayload,
  type QuotaOverviewPayload,
  type QuotaPayload,
} from '../wire.ts'
import {
  resolveQuotaCredentials, settingsNsOfProvider, withCatalogBaseUrl,
  type CredentialRecordReader, type CredentialResolver, type DeepSeekApiKeyAuthorizer, type ProviderDirectory, type SettingsReader,
} from './credentials.ts'
import {
  createCustomQuotaCredentialStore,
  CustomQuotaConfigError,
  CustomQuotaManager,
  type ActiveModelProviderInfo,
  type HostCredentialRecordsLike,
} from './custom-store.ts'
import {
  CUSTOM_QUOTA_CREDENTIAL_SCOPE,
  customQuotaCredentialId,
  normalizeCustomQuotaConfigMap,
} from './custom-templates.ts'
import { zhipuAdapter, zhipuQuotaBase } from './adapters/zhipu.ts'
import { fetchGlmResetCards } from './adapters/zhipu-reset-cards.ts'
import {
  createGlmAutoRedeemJournal,
  createGlmAutoRedeemScheduler,
  GLM_AUTO_REDEEM_JOURNAL_FILE,
  type GlmAutoRedeemScheduler,
  type GlmInventoryTarget,
} from './glm-auto-redeem.ts'
import { ProviderTracker, resolveCurrentSighting } from './provider-tracking.ts'
import {
  createCustomQuotaConfigRoute,
  createCustomQuotaTestRoute,
  createGlmAutoRedeemConfigRoute,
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
  /** Zhipu GLM Coding Plan reset-card expiring auto-redeem settings (disabled by default). */
  glmAutoRedeem?: Volatile<GlmAutoRedeemConfig> | GlmAutoRedeemConfig
}

export const Config: z<any> = z.object({
  enabled: z.boolean().default(true).description('Enable provider quota/balance lookup'),
  intervalSec: z.number().min(15).max(3600).default(60).description('Quota refresh interval in seconds'),
  customQuotas: z.dict(z.object({
    template: z.string(),
    enabled: z.boolean().default(true),
    params: z.dict(z.string()).default({}),
  })).default({}).volatile().description('Custom per-provider quota lookup rules'),
  glmAutoRedeem: z.object({
    enabled: z.boolean().default(false),
    before: z.union(GLM_AUTO_REDEEM_BEFORE_KEYS.map(key => z.const(key))).default(DEFAULT_GLM_AUTO_REDEEM_CONFIG.before),
  }).default({ ...DEFAULT_GLM_AUTO_REDEEM_CONFIG }).volatile().description('Auto-redeem expiring GLM Coding Plan reset cards'),
})

function validateQuotaConfig(config: QuotaPluginConfig): {
  enabled: boolean
  intervalSec: number
} {
  const unknown = Object.keys(config).find(
    key => key !== 'enabled' && key !== 'intervalSec' && key !== 'customQuotas' && key !== 'glmAutoRedeem',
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
  const rawGlmAutoRedeem = readVolatile(config.glmAutoRedeem)
  if (rawGlmAutoRedeem !== undefined) {
    if (typeof rawGlmAutoRedeem !== 'object' || rawGlmAutoRedeem === null || Array.isArray(rawGlmAutoRedeem)) {
      throw new Error('QuotaPluginConfig: "glmAutoRedeem" must be an object')
    }
    const obj = rawGlmAutoRedeem as unknown as Record<string, unknown>
    if (obj['enabled'] !== undefined && typeof obj['enabled'] !== 'boolean') {
      throw new Error('QuotaPluginConfig: "glmAutoRedeem.enabled" must be a boolean')
    }
    if (obj['before'] !== undefined && !isGlmAutoRedeemBefore(obj['before'])) {
      throw new Error('QuotaPluginConfig: "glmAutoRedeem.before" must be one of 5m, 1h, 6h, 24h, 72h')
    }
  }
  return {
    enabled: enabled !== false,
    intervalSec: Math.min(3600, Math.max(15, Math.round(intervalSec ?? 60))),
  }
}

function defaultTokenUsageDataDir(): string {
  const dshHome = process.env['DSH_HOME']?.trim()
  return join(dshHome !== undefined && dshHome !== '' ? dshHome : join(homedir(), '.dsh'), 'token-usage')
}

function customRulesSignature(rules: CustomQuotaConfigMap): string {
  const ordered = Object.keys(rules).sort().map((provider) => {
    const rule = rules[provider]!
    const params = rule.params !== undefined
      ? Object.keys(rule.params).sort().map(key => [key, rule.params![key]])
      : []
    return [provider, rule.template, rule.enabled !== false, params]
  })
  return JSON.stringify(ordered)
}

function glmAutoRedeemSignature(value: GlmAutoRedeemConfig): string {
  return `${value.enabled ? '1' : '0'}:${value.before}`
}

function volatilePathsTouchKey(paths: unknown, key: string): boolean {
  if (!Array.isArray(paths) || paths.length === 0) return true
  return paths.some(entry => Array.isArray(entry) && entry[0] === key)
}

export function apply(ctx: Context, config: QuotaPluginConfig = {}): void {
  const { enabled, intervalSec } = validateQuotaConfig(config)
  const currentConfig = (): QuotaPluginConfig =>
    (ctx.fiber?.config as QuotaPluginConfig | undefined) ?? config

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
      webCtx.effect(() => webCtx.webServer.register(
        createGlmAutoRedeemConfigRoute({
          getConfig: () => Promise.resolve({ status: 'disabled' } satisfies GlmAutoRedeemConfigPayload),
        }, { admission }),
      ), 'token-usage-quota: disabled glm auto-redeem config route')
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
  let quotaProvidersForSettingsNs: ((ns: string) => readonly string[]) | undefined
  let quotaProviderCandidates: (() => readonly QuotaProviderCandidate[]) | undefined
  let quotaActiveProviderName: ((provider: string) => string | undefined) | undefined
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

  // Optimistic read-after-write mirrors bridging the window between an in-app
  // settings save and Cordis projecting the updated volatile field back onto
  // `ctx.fiber.config`. Each override records the pre-projection volatile
  // signature so any external volatile change (even without an event) or a
  // matching `loader/volatile-update` (including unsetting back to `undefined`)
  // automatically supersedes the local mirror instead of locking it forever.
  interface LocalConfigOverride<T> {
    readonly value: T
    readonly baseVolatileSig: string
  }
  let localCustomOverride: LocalConfigOverride<CustomQuotaConfigMap> | undefined
  let localGlmOverride: LocalConfigOverride<GlmAutoRedeemConfig> | undefined

  const readVolatileCustomRules = (): CustomQuotaConfigMap =>
    normalizeCustomQuotaConfigMap(readVolatile(currentConfig().customQuotas))

  const readVolatileGlmAutoRedeem = (): GlmAutoRedeemConfig =>
    normalizeGlmAutoRedeemConfig(readVolatile(currentConfig().glmAutoRedeem))

  const readCustomRules = (): CustomQuotaConfigMap => {
    const volatileNow = readVolatileCustomRules()
    if (localCustomOverride !== undefined) {
      if (customRulesSignature(volatileNow) === localCustomOverride.baseVolatileSig) {
        return localCustomOverride.value
      }
      localCustomOverride = undefined
    }
    return volatileNow
  }

  const readGlmAutoRedeem = (): GlmAutoRedeemConfig => {
    const volatileNow = readVolatileGlmAutoRedeem()
    if (localGlmOverride !== undefined) {
      if (glmAutoRedeemSignature(volatileNow) === localGlmOverride.baseVolatileSig) {
        return localGlmOverride.value
      }
      localGlmOverride = undefined
    }
    return volatileNow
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
    const normalizedNext = normalizeCustomQuotaConfigMap(next)
    const volatileAfter = readVolatileCustomRules()
    const afterSig = customRulesSignature(volatileAfter)
    localCustomOverride = afterSig === customRulesSignature(normalizedNext)
      ? undefined
      : { value: normalizedNext, baseVolatileSig: afterSig }
  }

  const writeGlmAutoRedeem = async (next: GlmAutoRedeemConfig): Promise<void> => {
    const descriptor = findOwnSettingsDescriptor()
    if (hostSettingsService === undefined || descriptor === undefined) {
      throw new CustomQuotaConfigError(503, 'settings-unavailable', 'token-usage-quota settings namespace is unavailable')
    }
    if (hostSettingsService.writable === false) {
      throw new CustomQuotaConfigError(403, 'settings-read-only', 'Settings are read-only')
    }
    if (typeof hostSettingsService.mutate === 'function') {
      await hostSettingsService.mutate(
        descriptor.ns,
        [{ op: 'set', path: ['glmAutoRedeem'], value: next }],
        descriptor.revision,
      )
    } else if (typeof hostSettingsService.update === 'function') {
      await hostSettingsService.update(descriptor.ns, { glmAutoRedeem: next }, descriptor.revision)
    } else {
      throw new CustomQuotaConfigError(403, 'settings-read-only', 'token-usage-quota settings service is read-only')
    }
    const normalizedNext = normalizeGlmAutoRedeemConfig(next)
    const volatileAfter = readVolatileGlmAutoRedeem()
    const afterSig = glmAutoRedeemSignature(volatileAfter)
    localGlmOverride = afterSig === glmAutoRedeemSignature(normalizedNext)
      ? undefined
      : { value: normalizedNext, baseVolatileSig: afterSig }
  }

  ctx.inject(['llm'], (llmCtx) => {
    llmCtx.effect(() => {
      quotaDirectory = (provider) => {
        const entry = llmCtx.llm.listConfigurableProviders().find(item => item.provider === provider)
        if (entry === undefined) return undefined
        const defaultBaseURL = (entry as { defaultBaseURL?: unknown }).defaultBaseURL
        return {
          settingsNs: entry.settingsNs,
          settingsPath: entry.settingsPath,
          displayName: entry.displayName,
          ...(typeof defaultBaseURL === 'string' && defaultBaseURL !== '' ? { defaultBaseUrl: defaultBaseURL } : {}),
        }
      }
      const readActiveProviderMap = (): Map<string, string | undefined> => {
        const active = new Map<string, string | undefined>()
        const list = typeof llmCtx.llm.listProviders === 'function'
          ? llmCtx.llm.listProviders()
          : undefined
        if (Array.isArray(list)) {
          for (const item of list) {
            if (typeof item?.id === 'string' && item.id !== '') {
              active.set(
                item.id,
                typeof item.name === 'string' && item.name !== '' ? item.name : undefined,
              )
            }
          }
        }
        return active
      }
      quotaActiveProviderName = (provider) => readActiveProviderMap().get(provider)
      quotaProvidersForSettingsNs = (ns) => {
        const matched = new Set<string>()
        for (const entry of llmCtx.llm.listConfigurableProviders()) {
          if (entry.settingsNs === ns && entry.provider !== '') {
            matched.add(entry.provider)
          }
        }
        return [...matched]
      }
      quotaProviderCandidates = () => {
        const activeMap = readActiveProviderMap()
        const candidates = new Map<string, QuotaProviderCandidate>()
        for (const provider of activeMap.keys()) {
          candidates.set(provider, { provider, active: true })
        }
        for (const entry of llmCtx.llm.listConfigurableProviders()) {
          if (entry.provider === '') continue
          const isDeclared = (entry as { declared?: boolean }).declared === true
          const isActive = activeMap.has(entry.provider) || isDeclared
          const existing = candidates.get(entry.provider)
          if (existing === undefined) {
            candidates.set(entry.provider, {
              provider: entry.provider,
              ...(isActive ? { active: true } : {}),
              ...(isDeclared ? { declared: true } : {}),
            })
          } else {
            if (isActive) existing.active = true
            if (isDeclared) existing.declared = true
          }
        }
        return [...candidates.values()]
      }
      return () => {
        quotaDirectory = undefined
        quotaProvidersForSettingsNs = undefined
        quotaProviderCandidates = undefined
        quotaActiveProviderName = undefined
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
        const displayName = resolved.displayName ?? quotaActiveProviderName?.(candidate.provider)
        return {
          provider: candidate.provider,
          ...(displayName !== undefined && displayName !== '' ? { displayName } : {}),
          ...(resolved.baseUrl !== undefined ? { baseUrl: resolved.baseUrl } : {}),
          declared: candidate.declared === true,
        }
      }),
    )
  }

  let glmScheduler: GlmAutoRedeemScheduler | undefined
  let activeDataDir = defaultTokenUsageDataDir()

  const resolveProviderCredentials = async (provider: string) => withCatalogBaseUrl(provider, await resolveQuotaCredentials({
    provider,
    ...(quotaDirectory !== undefined ? { directory: quotaDirectory } : {}),
    readSettings: quotaReadSettings,
    ...(quotaResolveCredential !== undefined ? { resolveCredential: quotaResolveCredential } : {}),
    ...(quotaReadRecord !== undefined ? { readRecord: quotaReadRecord } : {}),
    ...(authorizeDeepSeekApiKey !== undefined ? { authorizeDeepSeekApiKey } : {}),
  }))

  const quotaService = new QuotaService({
    resolveSighting: sessionId => resolveCurrentSighting({
      tracker: quotaTracker,
      ...(sessionId !== undefined ? { sessionId } : {}),
      defaultProvider: () => defaultProviderSelection?.(),
    }),
    resolveCredentials: resolveProviderCredentials,
    resolveSettingsNs: provider => settingsNsOfProvider(provider, quotaDirectory),
    listProviders: () => quotaProviderCandidates?.() ?? [],
    readAccountBalance: () => readAccountBalance?.() ?? Promise.resolve(null),
    resolveCustomRule: provider => readCustomRules()[provider],
    listCustomProviders: () => Object.keys(readCustomRules()),
    readCustomSecrets: provider => customCredentialStore.read(provider),
    decorateSnapshot: snapshot => glmScheduler?.decorateSnapshot(snapshot) ?? snapshot,
    intervalSec,
  })

  const readFreshGlmInventories = async (): Promise<GlmInventoryTarget[]> => {
    const candidates = quotaProviderCandidates?.() ?? []
    const matched: Array<{
      provider: string
      baseUrl: string
      apiKey: string
      canonical: boolean
    }> = []
    for (const candidate of candidates) {
      const credentials = await resolveProviderCredentials(candidate.provider)
      const isZhipu = zhipuAdapter.matches({
        provider: candidate.provider,
        ...(credentials.baseUrl !== undefined ? { baseUrl: credentials.baseUrl } : {}),
      })
      if (!isZhipu || credentials.apiKey === undefined || credentials.apiKey.trim() === '') continue
      const baseUrl = zhipuQuotaBase({
        provider: candidate.provider,
        ...(credentials.baseUrl !== undefined ? { baseUrl: credentials.baseUrl } : {}),
      })
      const canonical = zhipuAdapter.routes?.includes(candidate.provider) === true
      matched.push({
        provider: candidate.provider,
        baseUrl,
        apiKey: credentials.apiKey,
        canonical,
      })
    }
    if (matched.length === 0) return []
    matched.sort((left, right) => (left.canonical === right.canonical ? 0 : left.canonical ? -1 : 1))
    const seen = new Set<string>()
    const targets: GlmInventoryTarget[] = []
    for (const item of matched) {
      const dedupeKey = `${item.baseUrl}\0${item.apiKey.trim()}`
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)
      const resetCards = await fetchGlmResetCards(
        { apiKey: item.apiKey, fetchFn: globalThis.fetch },
        item.baseUrl,
      )
      targets.push({
        provider: item.provider,
        baseUrl: item.baseUrl,
        apiKey: item.apiKey,
        resetCards,
      })
    }
    return targets
  }

  const readFreshGlmInventory = async (): Promise<GlmInventoryTarget | null> => {
    const list = await readFreshGlmInventories()
    return list[0] ?? null
  }

  const mountGlmScheduler = (dataDir: string): void => {
    if (glmScheduler !== undefined && activeDataDir === dataDir) return
    glmScheduler?.stop()
    activeDataDir = dataDir
    const journalPath = join(dataDir, GLM_AUTO_REDEEM_JOURNAL_FILE)
    const journal = createGlmAutoRedeemJournal(journalPath)
    glmScheduler = createGlmAutoRedeemScheduler({
      getConfig: readGlmAutoRedeem,
      readFreshInventory: readFreshGlmInventory,
      readFreshInventories: readFreshGlmInventories,
      peekResetCards: () => quotaService.peekResetCardsByAdapter(zhipuAdapter.id),
      onRedeemed: () => { quotaService.clearCache() },
      journal,
    })
    glmScheduler.start()
  }

  ctx.effect(() => {
    mountGlmScheduler(activeDataDir)
    return () => {
      glmScheduler?.stop()
      glmScheduler = undefined
    }
  }, 'token-usage-quota: glm auto-redeem scheduler')

  const customManager = new CustomQuotaManager({
    readRules: readCustomRules,
    writeRules: writeCustomRules,
    isSettingsWritable,
    credentialStore: customCredentialStore,
    listActiveProviders: listActiveModelProviders,
    onRulesChanged: () => { quotaService.clearCache() },
  })

  ctx.on('loader/volatile-update', (paths?: readonly (readonly string[])[]) => {
    const customTouched = volatilePathsTouchKey(paths, 'customQuotas')
    const glmTouched = volatilePathsTouchKey(paths, 'glmAutoRedeem')
    if (customTouched) {
      localCustomOverride = undefined
    }
    if (glmTouched) {
      localGlmOverride = undefined
      glmScheduler?.invalidateConfig()
    }
    if (customTouched || glmTouched) {
      quotaService.clearCache()
    }
  })

  // DSH 0.4+ (and 0.3.0-rc.4+) live host invalidation events: react immediately
  // to adapter topology/model changes, credential reference/record updates, and
  // provider settings saves without waiting for the 45s quota cache TTL.
  const onHostEvent = (event: string, listener: (...args: unknown[]) => void): (() => void) => {
    if (typeof ctx.on !== 'function') return () => {}
    return (ctx.on as (name: string, cb: (...args: unknown[]) => void) => () => void)(event, listener)
  }
  ctx.effect(() => {
    const disposers: Array<() => void> = [
      onHostEvent('llm/adapters-updated', () => {
        quotaService.clearCache()
      }),
      onHostEvent('llm/models-updated', (rawProvider) => {
        const provider = typeof rawProvider === 'string' ? rawProvider : ''
        if (provider !== '') quotaService.invalidateProvider(provider)
        else quotaService.clearCache()
      }),
      onHostEvent('credentials/reference-updated', (rawRef) => {
        const ref = typeof rawRef === 'string' ? rawRef : ''
        if (ref !== '') quotaService.invalidateByCredentialRef(ref)
        else quotaService.clearCache()
      }),
      onHostEvent('credentials/record-updated', (rawKey) => {
        const keyStr = typeof rawKey === 'string' ? rawKey : ''
        const slash = keyStr.indexOf('/')
        if (slash <= 0 || slash >= keyStr.length - 1) {
          quotaService.clearCache()
          return
        }
        const scope = keyStr.slice(0, slash)
        const id = keyStr.slice(slash + 1)
        if (scope === CUSTOM_QUOTA_CREDENTIAL_SCOPE) {
          const matchedProviders = Object.keys(readCustomRules()).filter(
            provider => customQuotaCredentialId(provider) === id,
          )
          if (matchedProviders.length > 0) {
            for (const provider of matchedProviders) quotaService.invalidateProvider(provider)
          } else {
            quotaService.clearCache()
          }
          return
        }
        if (scope === 'llm-pi-ai') {
          quotaService.invalidateProvider(id)
          return
        }
        if (scope === 'llm-deepseek' || scope === 'deepseek-auth') {
          quotaService.invalidateProvider('deepseek-official')
          quotaService.invalidateProvider('deepseek-account')
          return
        }
        if (scope === 'llm-deepseek-account') {
          quotaService.invalidateProvider('deepseek-account')
          return
        }
        const known = quotaProviderCandidates?.().some(item => item.provider === id) === true
        if (known) quotaService.invalidateProvider(id)
        else quotaService.clearCache()
      }),
      onHostEvent('settings/document-updated', (rawNs) => {
        const ns = typeof rawNs === 'string' ? rawNs : ''
        if (ns === '') return
        if ((QUOTA_SETTINGS_KEYS as readonly string[]).includes(ns)) {
          localCustomOverride = undefined
          localGlmOverride = undefined
          glmScheduler?.invalidateConfig()
          quotaService.clearCache()
          return
        }
        const affected = new Set<string>(quotaProvidersForSettingsNs?.(ns) ?? [])
        if (ns === 'llm-deepseek') affected.add('deepseek-official')
        if (ns === 'llm-deepseek-account') affected.add('deepseek-account')
        if (affected.size > 0 || ns === 'llm-pi-ai' || ns.startsWith('llm-')) {
          quotaService.invalidateBySettingsNamespace(ns, [...affected])
        }
      }),
    ]
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'token-usage-quota: host event cache invalidation')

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
    webCtx.effect(() => webCtx.webServer.register(
      createGlmAutoRedeemConfigRoute({
        getConfig: () => Promise.resolve({
          status: 'ok',
          settingsWritable: isSettingsWritable(),
          config: readGlmAutoRedeem(),
        } satisfies GlmAutoRedeemConfigPayload),
        saveConfig: async (next) => {
          await writeGlmAutoRedeem(next)
          glmScheduler?.invalidateConfig()
          quotaService.clearCache()
          return {
            status: 'ok',
            settingsWritable: isSettingsWritable(),
            config: readGlmAutoRedeem(),
          } satisfies GlmAutoRedeemConfigPayload
        },
      }, { admission }),
    ), 'token-usage-quota: glm auto-redeem config route')
  })

  // Optional one-way read-only bridge for the main plugin's `token_usage_stats`
  // agent tool. Kept outside static `inject` so the quota sub-component still
  // runs cleanly standalone and never exposes credentials to the main plugin.
  ctx.inject(['tokenUsageCore'], (coreCtx) => {
    coreCtx.effect(() => {
      const syncDataDir = (): void => {
        const nextDir = coreCtx.tokenUsageCore.getDataDir()
        if (typeof nextDir === 'string' && nextDir !== '' && nextDir !== activeDataDir) {
          mountGlmScheduler(nextDir)
        }
      }
      syncDataDir()
      const disposeInvalidated = coreCtx.tokenUsageCore.onInvalidated(syncDataDir)
      const disposeQuotaProvider = coreCtx.tokenUsageCore.registerQuotaProvider({
        getOverview: async (options) => {
          if (options?.signal?.aborted) {
            throw options.signal.reason instanceof Error
              ? options.signal.reason
              : new Error('quota overview aborted')
          }
          const result = await quotaService.snapshotAll({
            forceRefresh: options?.forceRefresh === true,
            ...(options?.provider !== undefined ? { provider: options.provider } : {}),
          })
          if (options?.signal?.aborted) {
            throw options.signal.reason instanceof Error
              ? options.signal.reason
              : new Error('quota overview aborted')
          }
          return result
        },
      })
      return () => {
        disposeInvalidated()
        disposeQuotaProvider()
      }
    }, 'token-usage-quota: core bridge')
  })
}
