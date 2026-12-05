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
import { isOwnSessionEvent } from '../sync.ts'
import { connectionAdmissionOf } from '../route-admission.ts'
import type { QuotaPayload } from '../wire.ts'
import {
  createCustomQuotaAdapters,
  validateCustomQuotaEndpoints,
  type CustomQuotaEndpointConfig,
} from './adapters/custom.ts'
import {
  resolveQuotaCredentials, withCatalogBaseUrl,
  type CredentialRecordReader, type CredentialResolver, type ProviderDirectory, type SettingsReader,
} from './credentials.ts'
import { ProviderTracker, resolveCurrentSighting } from './provider-tracking.ts'
import { createQuotaRoute } from './quota-route.ts'
import { QuotaService } from './quota-service.ts'
import type { AccountBalanceReader, AccountPurseBalance } from './types.ts'

export const name = 'token-usage-quota'

export type { CustomQuotaEndpointConfig, CustomQuotaExtractConfig } from './adapters/custom.ts'

/** Composition knobs of the quota sub-component. */
export interface QuotaPluginConfig {
  /** Master switch; `false` skips credential wiring and answers `disabled`. */
  enabled?: boolean
  /** Background refresh interval in seconds (15–3600). */
  intervalSec?: number
  /** Declarative custom relay balance endpoints (see `adapters/custom.ts`
   * for the matching rules, the safety red lines and the fail-loud checks). */
  customEndpoints?: readonly CustomQuotaEndpointConfig[]
}

// `z<any>` is deliberate, exactly as in `src/index.ts`: Schemastery's
// inferred schema type cannot be named without importing the transitive
// `@deepseek-ai/cosmokit` (TS2742), and annotating a concrete `Schema<T>`
// instead collides with `exactOptionalPropertyTypes` plus the readonly
// `customEndpoints` array (TS2375). The exported `QuotaPluginConfig`
// interface stays the authoritative type; the schema is the loader's
// runtime shape gate, and `validateQuotaConfig` is the loud rejection point.
export const Config: z<any> = z.object({
  enabled: z.boolean().default(true).description('Enable provider quota/balance lookup'),
  intervalSec: z.number().min(15).max(3600).default(60).description('Quota refresh interval in seconds'),
  customEndpoints: z.array(z.object({
    id: z.string(),
    label: z.string(),
    windowLabel: z.string(),
    provider: z.string(),
    baseUrlPrefix: z.string(),
    endpoint: z.string(),
    method: z.const('GET'),
    headers: z.dict(z.string()),
    usesApiKey: z.boolean(),
    overrideBuiltin: z.boolean(),
    extract: z.object({
      balancePath: z.string(),
      totalPath: z.string(),
      usedPath: z.string(),
      unit: z.union([z.const('USD'), z.const('CNY')]),
      scale: z.number(),
      divisor: z.number(),
    }),
  })).description('Declarative custom relay balance endpoints (same-origin GET + JSON dot paths)'),
})

/** The validated, defaulted composition config. */
export interface ValidatedQuotaConfig {
  enabled: boolean
  intervalSec: number
  customEndpoints: CustomQuotaEndpointConfig[]
}

export function validateQuotaConfig(config: QuotaPluginConfig): ValidatedQuotaConfig {
  const unknown = Object.keys(config).find(key => key !== 'enabled' && key !== 'intervalSec' && key !== 'customEndpoints')
  if (unknown !== undefined) {
    throw new Error(`QuotaPluginConfig: unknown key "${unknown}"`)
  }
  const { enabled, intervalSec, customEndpoints } = config
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    throw new Error('QuotaPluginConfig: "enabled" must be a boolean')
  }
  if (intervalSec !== undefined && (typeof intervalSec !== 'number' || !Number.isFinite(intervalSec) || intervalSec < 15 || intervalSec > 3600)) {
    throw new Error('QuotaPluginConfig: "intervalSec" must be a number within 15–3600')
  }
  return {
    enabled: enabled !== false,
    intervalSec: Math.min(3600, Math.max(15, Math.round(intervalSec ?? 60))),
    customEndpoints: customEndpoints === undefined ? [] : validateCustomQuotaEndpoints(customEndpoints),
  }
}

export function apply(ctx: Context, config: QuotaPluginConfig = {}): void {
  const { enabled, intervalSec, customEndpoints } = validateQuotaConfig(config)

  if (!enabled) {
    // Mounted only with both services, like the main entry's routes: a route
    // that answers before `connection` exists would have no admission.
    ctx.inject(['webServer', 'connection'], (webCtx) => {
      const admission = connectionAdmissionOf(webCtx)
      webCtx.effect(() => webCtx.webServer.register(
        createQuotaRoute(() => Promise.resolve({ status: 'disabled', intervalSec } satisfies QuotaPayload), { admission }),
      ), 'token-usage-quota: disabled route')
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
      return () => { quotaDirectory = undefined }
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
    })),
    readAccountBalance: () => readAccountBalance?.() ?? Promise.resolve(null),
    intervalSec,
    customAdapters: createCustomQuotaAdapters(customEndpoints),
  })

  ctx.inject(['webServer', 'connection'], (webCtx) => {
    const admission = connectionAdmissionOf(webCtx)
    webCtx.effect(() => webCtx.webServer.register(
      createQuotaRoute((sessionId, providerHint, modelHint) => quotaService.snapshot(sessionId, providerHint, modelHint), { admission }),
    ), 'token-usage-quota: route')
  })
}
