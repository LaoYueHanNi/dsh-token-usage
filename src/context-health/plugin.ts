/**
 * Standalone Cordis sub-component for single-session & global context health
 * diagnostics and opt-in root-session active context compaction (Beta).
 *
 * Depends one-way on `ctx.tokenUsageCore` published by the read-only
 * `token-usage` main component. Disabling this sub-component removes the
 * context-health provider, unhooks `agent/pre-step`, and cleans up all
 * `compact_context` tool registrations while keeping billing & stats intact.
 *
 * @module token-usage/context-health/plugin
 */

import type { Context, Volatile } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-settings'
import z from '@deepseek-ai/schemastery'
import { ContextHealthService } from '../context-health-service.ts'
import { WORKING_SET_GRACE_MAX, WORKING_SET_GRACE_MIN } from '../context-health.ts'
import { resolveActiveCompactionPolicy } from './active-compaction-policy.ts'
import { buildGlobalAdvisoryOverview, ContextAdvisoryLog } from './advisory-log.ts'
import {
  TOKEN_USAGE_CONTEXT_HEALTH_NS,
  type ActiveCompactionPolicyConfig,
  type ActiveCompactionToggleConfig,
  type ContextHealthPluginConfig,
  type ContextHealthProvider,
  type ImageCompressionConfig,
} from './contract.ts'
import { ActiveCompactionCoordinator } from './coordinator.ts'
import { buildGlobalImageCompressionOverview, ImageCompressionLog } from './image-compression-log.ts'
import { pruneImageCompressedPreviews, writeImageCompressedPreview } from './image-compression-preview.ts'
import {
  IMAGE_COMPRESSION_PRESETS,
  isImageCompressionPreset,
  mountRequestImageCompression,
  resolveImageCompressionPolicy,
} from './request-image-compression.ts'
import { repairLegacyImageCompressedSessionLogs } from './session-log-repair.ts'

export const name = TOKEN_USAGE_CONTEXT_HEALTH_NS
export const inject = ['tokenUsageCore', 'sessions', 'sessionPersistence']

function readVolatile<T>(value: Volatile<T> | T | undefined): T | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'object' && value !== null && 'get' in value && typeof (value as { get: unknown }).get === 'function') {
    return (value as Volatile<T>).get() as T
  }
  return value as T
}

export const Config: z<any> = z.object({
  contextHealthEnabled: z.boolean().volatile(),
  activeCompaction: z.object({
    enabled: z.boolean(),
    toolEnabled: z.boolean(),
    advisoryEnabled: z.boolean(),
  }).volatile(),
  imageCompression: z.object({
    enabled: z.boolean(),
    preset: z.union(IMAGE_COMPRESSION_PRESETS.map(p => z.const(p))),
    maxLongEdge: z.number().step(1).min(64),
    targetBytes: z.number().step(1).min(1024),
    maxBytes: z.number().step(1).min(1024),
  }).volatile(),
  contextHealth: z.object({
    workingSetGraceTurns: z.number().min(WORKING_SET_GRACE_MIN).max(WORKING_SET_GRACE_MAX),
    materialityMinSteadyTurns: z.number().min(0),
    materialityMaxEffectivePressure: z.number().min(0).max(1),
    materialityMinWasteAmount: z.object({
      cny: z.number().min(0),
      usd: z.number().min(0),
    }),
  }),
  activeCompactionPolicy: z.object({
    intraTurnStepAgeTurns: z.number().min(2),
    intraTurnMinItemTokens: z.number().min(0),
    intraTurnWarnRatio: z.number().min(0.05).max(0.95),
    intraTurnCriticalRatio: z.number().min(0.10).max(1),
    minCompactableTokens: z.number().min(1000),
    minCompactableRatio: z.number().min(0.01).max(0.95),
    warnPressureOverride: z.number().min(0.1).max(1),
    warnMaxBreakEvenTurns: z.number().min(1),
    postCompactionCooldownSteps: z.number().min(0),
    failureBackoffSteps: z.number().min(0),
    warnCooldownSteps: z.number().min(1),
    criticalCooldownSteps: z.number().min(1),
    declineCooldownSteps: z.number().min(1),
    maxIgnoredWarn: z.number().min(1),
    maxIgnoredCritical: z.number().min(1),
  }),
})

const KNOWN_TOP_KEYS = new Set([
  'contextHealthEnabled',
  'activeCompaction',
  'imageCompression',
  'contextHealth',
  'activeCompactionPolicy',
])

const KNOWN_IMAGE_COMPRESSION_KEYS = new Set<keyof ImageCompressionConfig>([
  'enabled',
  'preset',
  'maxLongEdge',
  'targetBytes',
  'maxBytes',
])

const KNOWN_POLICY_KEYS = new Set<keyof ActiveCompactionPolicyConfig>([
  'intraTurnStepAgeTurns',
  'intraTurnMinItemTokens',
  'intraTurnWarnRatio',
  'intraTurnCriticalRatio',
  'minCompactableTokens',
  'minCompactableRatio',
  'warnPressureOverride',
  'warnMaxBreakEvenTurns',
  'postCompactionCooldownSteps',
  'failureBackoffSteps',
  'warnCooldownSteps',
  'criticalCooldownSteps',
  'declineCooldownSteps',
  'maxIgnoredWarn',
  'maxIgnoredCritical',
])

/** Loudly validate sub-component configuration, rejecting misspelled keys and invalid values. */
export function validateContextHealthPluginConfig(config: ContextHealthPluginConfig): void {
  const unknown = Object.keys(config).find(key => !KNOWN_TOP_KEYS.has(key))
  if (unknown !== undefined) {
    throw new Error(`ContextHealthPluginConfig: unknown key "${unknown}"`)
  }
  const enabled = readVolatile(config.contextHealthEnabled)
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    throw new Error('ContextHealthPluginConfig: "contextHealthEnabled" must be a boolean')
  }
  const active = readVolatile(config.activeCompaction)
  if (active !== undefined) {
    if (typeof active !== 'object' || active === null || Array.isArray(active)) {
      throw new Error('ContextHealthPluginConfig: "activeCompaction" must be an object')
    }
    const activeUnknown = Object.keys(active).find(key => key !== 'enabled' && key !== 'toolEnabled' && key !== 'advisoryEnabled')
    if (activeUnknown !== undefined) {
      throw new Error(`ContextHealthPluginConfig: unknown activeCompaction key "${activeUnknown}"`)
    }
    if (active.enabled !== undefined && typeof active.enabled !== 'boolean') {
      throw new Error('ContextHealthPluginConfig: activeCompaction "enabled" must be a boolean')
    }
    if (active.toolEnabled !== undefined && typeof active.toolEnabled !== 'boolean') {
      throw new Error('ContextHealthPluginConfig: activeCompaction "toolEnabled" must be a boolean')
    }
    if (active.advisoryEnabled !== undefined && typeof active.advisoryEnabled !== 'boolean') {
      throw new Error('ContextHealthPluginConfig: activeCompaction "advisoryEnabled" must be a boolean')
    }
  }
  const imageCompression = readVolatile(config.imageCompression)
  if (imageCompression !== undefined) {
    if (typeof imageCompression !== 'object' || imageCompression === null || Array.isArray(imageCompression)) {
      throw new Error('ContextHealthPluginConfig: "imageCompression" must be an object')
    }
    const imgUnknown = Object.keys(imageCompression).find(key => !KNOWN_IMAGE_COMPRESSION_KEYS.has(key as keyof ImageCompressionConfig))
    if (imgUnknown !== undefined) {
      throw new Error(`ContextHealthPluginConfig: unknown imageCompression key "${imgUnknown}"`)
    }
    if (imageCompression.enabled !== undefined && typeof imageCompression.enabled !== 'boolean') {
      throw new Error('ContextHealthPluginConfig: imageCompression "enabled" must be a boolean')
    }
    if (imageCompression.preset !== undefined && !isImageCompressionPreset(imageCompression.preset)) {
      throw new Error(`ContextHealthPluginConfig: imageCompression "preset" must be one of ${IMAGE_COMPRESSION_PRESETS.join(', ')}`)
    }
    if (imageCompression.maxLongEdge !== undefined
      && (!Number.isSafeInteger(imageCompression.maxLongEdge) || imageCompression.maxLongEdge < 64)) {
      throw new Error('ContextHealthPluginConfig: imageCompression "maxLongEdge" must be an integer >= 64')
    }
    if (imageCompression.targetBytes !== undefined
      && (!Number.isSafeInteger(imageCompression.targetBytes) || imageCompression.targetBytes < 1024)) {
      throw new Error('ContextHealthPluginConfig: imageCompression "targetBytes" must be an integer >= 1024')
    }
    if (imageCompression.maxBytes !== undefined
      && (!Number.isSafeInteger(imageCompression.maxBytes) || imageCompression.maxBytes < 1024)) {
      throw new Error('ContextHealthPluginConfig: imageCompression "maxBytes" must be an integer >= 1024')
    }
    if (imageCompression.targetBytes !== undefined
      && imageCompression.maxBytes !== undefined
      && imageCompression.targetBytes > imageCompression.maxBytes) {
      throw new Error('ContextHealthPluginConfig: imageCompression "targetBytes" must not exceed "maxBytes"')
    }
  }
  if (config.contextHealth !== undefined) {
    if (typeof config.contextHealth !== 'object' || config.contextHealth === null || Array.isArray(config.contextHealth)) {
      throw new Error('ContextHealthPluginConfig: "contextHealth" must be an object')
    }
    const chUnknown = Object.keys(config.contextHealth).find(key =>
      key !== 'workingSetGraceTurns'
      && key !== 'materialityMinSteadyTurns'
      && key !== 'materialityMaxEffectivePressure'
      && key !== 'materialityMinWasteAmount')
    if (chUnknown !== undefined) {
      throw new Error(`ContextHealthPluginConfig: unknown contextHealth key "${chUnknown}"`)
    }
    const {
      workingSetGraceTurns,
      materialityMinSteadyTurns,
      materialityMaxEffectivePressure,
      materialityMinWasteAmount,
    } = config.contextHealth
    if (workingSetGraceTurns !== undefined
      && (!Number.isInteger(workingSetGraceTurns)
        || workingSetGraceTurns < WORKING_SET_GRACE_MIN
        || workingSetGraceTurns > WORKING_SET_GRACE_MAX)) {
      throw new Error(
        `ContextHealthPluginConfig: contextHealth "workingSetGraceTurns" must be an integer within ${String(WORKING_SET_GRACE_MIN)}–${String(WORKING_SET_GRACE_MAX)}`,
      )
    }
    if (materialityMinSteadyTurns !== undefined
      && (typeof materialityMinSteadyTurns !== 'number'
        || !Number.isFinite(materialityMinSteadyTurns)
        || materialityMinSteadyTurns < 0)) {
      throw new Error('ContextHealthPluginConfig: contextHealth "materialityMinSteadyTurns" must be a non-negative number')
    }
    if (materialityMaxEffectivePressure !== undefined
      && (typeof materialityMaxEffectivePressure !== 'number'
        || !Number.isFinite(materialityMaxEffectivePressure)
        || materialityMaxEffectivePressure < 0
        || materialityMaxEffectivePressure > 1)) {
      throw new Error('ContextHealthPluginConfig: contextHealth "materialityMaxEffectivePressure" must be a number within 0–1')
    }
    if (materialityMinWasteAmount !== undefined) {
      if (typeof materialityMinWasteAmount !== 'object' || materialityMinWasteAmount === null) {
        throw new Error('ContextHealthPluginConfig: contextHealth "materialityMinWasteAmount" must be an object')
      }
      const wasteUnknown = Object.keys(materialityMinWasteAmount).find(key => key !== 'cny' && key !== 'usd')
      if (wasteUnknown !== undefined) {
        throw new Error(`ContextHealthPluginConfig: unknown contextHealth.materialityMinWasteAmount key "${wasteUnknown}"`)
      }
      if (materialityMinWasteAmount.cny !== undefined
        && (typeof materialityMinWasteAmount.cny !== 'number'
          || !Number.isFinite(materialityMinWasteAmount.cny)
          || materialityMinWasteAmount.cny < 0)) {
        throw new Error('ContextHealthPluginConfig: contextHealth.materialityMinWasteAmount "cny" must be a non-negative number')
      }
      if (materialityMinWasteAmount.usd !== undefined
        && (typeof materialityMinWasteAmount.usd !== 'number'
          || !Number.isFinite(materialityMinWasteAmount.usd)
          || materialityMinWasteAmount.usd < 0)) {
        throw new Error('ContextHealthPluginConfig: contextHealth.materialityMinWasteAmount "usd" must be a non-negative number')
      }
    }
  }
  if (config.activeCompactionPolicy !== undefined) {
    if (typeof config.activeCompactionPolicy !== 'object' || config.activeCompactionPolicy === null || Array.isArray(config.activeCompactionPolicy)) {
      throw new Error('ContextHealthPluginConfig: "activeCompactionPolicy" must be an object')
    }
    for (const [key, value] of Object.entries(config.activeCompactionPolicy)) {
      if (!KNOWN_POLICY_KEYS.has(key as keyof ActiveCompactionPolicyConfig)) {
        throw new Error(`ContextHealthPluginConfig: unknown activeCompactionPolicy key "${key}"`)
      }
      if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
        throw new Error(`ContextHealthPluginConfig: activeCompactionPolicy "${key}" must be a finite number`)
      }
    }
  }
}

export function apply(ctx: Context, config: ContextHealthPluginConfig = {}): void {
  validateContextHealthPluginConfig(config)
  const logger = ctx.logger(TOKEN_USAGE_CONTEXT_HEALTH_NS)
  const core = ctx.tokenUsageCore

  const currentConfig = (): ContextHealthPluginConfig =>
    (ctx.fiber?.config as ContextHealthPluginConfig | undefined) ?? config

  let legacyNoticeLogged = false
  const isHealthEnabled = (): boolean => {
    const own = readVolatile(currentConfig().contextHealthEnabled)
    if (own !== undefined) return own === true
    const legacy = core.getLegacyContextHealthConfig().enabled
    if (legacy === true && !legacyNoticeLogged) {
      legacyNoticeLogged = true
      logger.info(
        '[token-usage-context-health] inheriting legacy contextHealthEnabled=true from "token-usage"; '
        + 'saving settings in the Plugins card will migrate it to "token-usage-context-health".',
      )
    }
    return legacy === true
  }

  const readActiveToggles = (): ActiveCompactionToggleConfig =>
    readVolatile(currentConfig().activeCompaction) ?? {}

  const isToolEnabled = (): boolean => {
    if (!isHealthEnabled()) return false
    const active = readActiveToggles()
    if (active.enabled !== undefined) return active.enabled === true
    return active.toolEnabled === true
  }
  const isAdvisoryEnabled = (): boolean => {
    if (!isHealthEnabled()) return false
    const active = readActiveToggles()
    if (active.enabled !== undefined) return active.enabled === true
    return active.advisoryEnabled === true
  }

  // Independent from `contextHealthEnabled`: users can compress large request
  // images without turning on context-health diagnostics or active compaction.
  const readImageCompressionConfig = (): ImageCompressionConfig | undefined =>
    readVolatile(currentConfig().imageCompression)
  const isImageCompressionEnabled = (): boolean =>
    readImageCompressionConfig()?.enabled === true
  const effectiveImageCompressionPolicy = () =>
    resolveImageCompressionPolicy(readImageCompressionConfig())

  const effectivePolicy = () =>
    resolveActiveCompactionPolicy(currentConfig().activeCompactionPolicy)

  const effectiveHealthThresholds = () => {
    const base = currentConfig().contextHealth ?? core.getLegacyContextHealthConfig().config
    const rawPolicy = currentConfig().activeCompactionPolicy
    const policy = effectivePolicy()
    return {
      ...base,
      intraTurnStepAgeTurns: rawPolicy?.intraTurnStepAgeTurns !== undefined
        ? policy.intraTurnStepAgeTurns
        : (base?.intraTurnStepAgeTurns ?? policy.intraTurnStepAgeTurns),
      intraTurnMinItemTokens: rawPolicy?.intraTurnMinItemTokens !== undefined
        ? policy.intraTurnMinItemTokens
        : (base?.intraTurnMinItemTokens ?? policy.intraTurnMinItemTokens),
      intraTurnWarnRatio: rawPolicy?.intraTurnWarnRatio !== undefined
        ? policy.intraTurnWarnRatio
        : (base?.intraTurnWarnRatio ?? policy.intraTurnWarnRatio),
      intraTurnCriticalRatio: rawPolicy?.intraTurnCriticalRatio !== undefined
        ? policy.intraTurnCriticalRatio
        : (base?.intraTurnCriticalRatio ?? policy.intraTurnCriticalRatio),
    }
  }

  const healthService = new ContextHealthService({
    ctx,
    currentDir: () => core.getDataDir(),
    currentMeta: () => core.getSessionMetaStore(),
    currency: () => core.getCurrency(),
    config: effectiveHealthThresholds,
    isSessionStreaming: sessionId => core.isSessionStreaming(sessionId),
    persistRollup: (sessionId, summary) => core.persistSessionContextHealth(sessionId, summary),
    getPricingContext: () => core.getPricingContext(),
    logger,
  })

  const advisoryLog = new ContextAdvisoryLog(() => core.getDataDir(), logger)
  const imageCompressionLog = new ImageCompressionLog(() => core.getDataDir(), logger)
  let flushImagePreviews: (() => Promise<void>) | undefined
  // One-shot background retention pass at startup so expired previews are
  // reclaimed even when image compression is later disabled or idle. Tracked
  // inside `flushLogs()` so data-directory migration never races with pruning.
  const startupPruneTask = pruneImageCompressedPreviews(core.getDataDir()).catch((err: unknown) => {
    logger.warn(
      `[token-usage-context-health] startup preview prune failed: ${err instanceof Error ? err.message : String(err)}`,
    )
  })

  const provider: ContextHealthProvider = {
    isEnabled: isHealthEnabled,
    getSnapshot: input => healthService.getSnapshot(input),
    evaluateHistoricalSession: input => healthService.evaluateHistoricalSession(input),
    onSessionSettled: (session, records) => healthService.onSessionSettled(session, records),
    getSessionAdvisories: sessionIds => advisoryLog.readForSessions(sessionIds),
    getGlobalAdvisoryOverview: async (options) => {
      const records = await advisoryLog.readAll()
      return buildGlobalAdvisoryOverview(records, options)
    },
    getSessionImageCompressions: sessionIds => imageCompressionLog.readForSessions(sessionIds),
    getGlobalImageCompressionOverview: async (options) => {
      const records = await imageCompressionLog.readAll()
      return buildGlobalImageCompressionOverview(records, options)
    },
    flushLogs: async () => {
      await Promise.all([
        imageCompressionLog.flush(),
        advisoryLog.flush(),
        startupPruneTask,
        flushImagePreviews?.() ?? Promise.resolve(),
      ])
    },
    clear: () => {
      healthService.clear()
      advisoryLog.clear()
      imageCompressionLog.clear()
    },
  }

  ctx.effect(() => core.registerContextHealthProvider(provider), 'token-usage-context-health: provider registration')
  ctx.effect(() => core.onInvalidated(() => {
    healthService.clear()
    advisoryLog.clear()
    imageCompressionLog.clear()
  }), 'token-usage-context-health: invalidation hook')

  const coordinator = new ActiveCompactionCoordinator({
    ctx,
    core,
    healthService,
    advisoryLog,
    isHealthEnabled,
    isToolEnabled,
    isAdvisoryEnabled,
    getPolicy: effectivePolicy,
    logger,
  })
  ctx.effect(() => coordinator.mount(), 'token-usage-context-health: active compaction coordinator')

  const compressionHandle = mountRequestImageCompression({
    ctx,
    isEnabled: isImageCompressionEnabled,
    getPolicy: effectiveImageCompressionPolicy,
    compressionLog: imageCompressionLog,
    saveImagePreview: (variantId, data) => writeImageCompressedPreview(core.getDataDir(), variantId, data),
    logger,
  })
  flushImagePreviews = compressionHandle.flushPreviews

  // Idempotent, targeted repair for historical sessions written before this fix
  // where host `session.append()` dropped `ignorable: true`.
  void repairLegacyImageCompressedSessionLogs({
    compressionLog: imageCompressionLog,
    logger,
  }).catch((err: unknown) => {
    logger.warn(
      `[token-usage] legacy session log repair task failed: ${err instanceof Error ? err.message : String(err)}`,
    )
  })

  // Settings are rendered cohesively inside the bundle's TokenUsageCard rather
  // than generating a duplicate standalone schema form.
  ctx.inject(['settings'], (settingsCtx) => {
    settingsCtx.effect(
      () => settingsCtx.settings?.configure?.({ auto: false }, ctx.fiber),
      'token-usage-context-health: settings presentation policy',
    )
  })

  ctx.on('loader/volatile-update', () => {
    healthService.clear()
    coordinator.syncConfig()
  })
}
