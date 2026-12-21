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

import type { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '../context-health/contract.ts'
import { isOwnSessionEvent } from '../sync.ts'
import { connectionAdmissionOf } from '../route-admission.ts'
import type { QuotaOverviewPayload, QuotaPayload } from '../wire.ts'
import {
  resolveQuotaCredentials, withCatalogBaseUrl,
  type CredentialRecordReader, type CredentialResolver, type DeepSeekApiKeyAuthorizer, type ProviderDirectory, type SettingsReader,
} from './credentials.ts'
import { ProviderTracker, resolveCurrentSighting } from './provider-tracking.ts'
import { createQuotaOverviewRoute, createQuotaRoute } from './quota-route.ts'
import { QuotaService, type QuotaProviderCandidate } from './quota-service.ts'
import type { AccountBalanceReader, AccountPurseBalance } from './types.ts'

export const name = 'token-usage-quota'

/** Composition knobs of the quota sub-component. */
export interface QuotaPluginConfig {
  /** Master switch; `false` skips credential wiring and answers `disabled`. */
  enabled?: boolean
  /** Background refresh interval in seconds (15–3600). */
  intervalSec?: number
}

export const Config = z.object({
  enabled: z.boolean().default(true).description('Enable provider quota/balance lookup'),
  intervalSec: z.number().min(15).max(3600).default(60).description('Quota refresh interval in seconds'),
})

function validateQuotaConfig(config: QuotaPluginConfig): { enabled: boolean; intervalSec: number } {
  const unknown = Object.keys(config).find(key => key !== 'enabled' && key !== 'intervalSec')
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
  return {
    enabled: enabled !== false,
    intervalSec: Math.min(3600, Math.max(15, Math.round(intervalSec ?? 60))),
  }
}

export function apply(ctx: Context, config: QuotaPluginConfig = {}): void {
  const { enabled, intervalSec } = validateQuotaConfig(config)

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
      quotaReadSettings = (ns) => settingsCtx.settings.describe().find(entry => entry.ns === ns)?.value
      return () => { quotaReadSettings = () => undefined }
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
      quotaResolveCredential = async ref =>
        (await credentialsCtx.credentials.resolve(credentialRef(ref)))?.value
      const recordReader = (credentialsCtx.credentials as unknown as {
        readRecord?: (key: string) => Promise<{ key?: string } | undefined>
      }).readRecord
      if (typeof recordReader === 'function') {
        quotaReadRecord = key => recordReader.call(credentialsCtx.credentials, key)
      }
      return () => {
        quotaResolveCredential = undefined
        quotaReadRecord = undefined
      }
    }, 'token-usage-quota: credential seam')
  })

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
    intervalSec,
  })

  ctx.inject(['webServer', 'connection'], (webCtx) => {
    const admission = connectionAdmissionOf(webCtx)
    webCtx.effect(() => webCtx.webServer.register(
      createQuotaRoute((sessionId, providerHint, modelHint) => quotaService.snapshot(sessionId, providerHint, modelHint), { admission }),
    ), 'token-usage-quota: route')
    webCtx.effect(() => webCtx.webServer.register(
      createQuotaOverviewRoute(options => quotaService.snapshotAll(options), { admission }),
    ), 'token-usage-quota: overview route')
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
