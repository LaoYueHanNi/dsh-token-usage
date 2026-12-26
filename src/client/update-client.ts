/**
 * Browser client for host-side update checks (`GET /token-usage/update-check`)
 * and DSH host `pluginManager` self-update adapter.
 *
 * @module token-usage/client/update-client
 */

import { UPDATE_CHECK_PATH, type ReleaseChannel, type UpdateCheckPayload } from '../wire.ts'

/** Package name managed by the DSH host plugin manager. */
export const PLUGIN_BUNDLE_NAME = '@laoyuehanni/dsh-token-usage'

/** Capability verdict from probing the DSH host plugin manager. */
export type PluginUpdateCapability =
  | { readonly canSelfUpdate: true }
  | { readonly canSelfUpdate: false; readonly reason: 'unsupported-host' | 'non-registry-source' }

/** Normalized outcome of one `updateBundle` invocation. */
export type PluginUpdateOutcome =
  | { readonly ok: true; readonly restartRequired: boolean }
  | { readonly ok: false; readonly error: string }

/** Minimal self-update bridge injected into the header badge component. */
export interface PluginUpdater {
  /** Probe whether the running host + install source supports in-plugin updates. */
  probe(): Promise<PluginUpdateCapability>
  /** Invoke the host plugin manager to update to an exact target version. */
  update(targetVersion: string): Promise<PluginUpdateOutcome>
  /** Optional subscription fired when host pluginManager availability changes asynchronously. */
  subscribe?(listener: () => void): () => void
}

interface RemoteErrorLike {
  readonly code?: unknown
  readonly message?: unknown
}

type RemoteResultLike<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error?: RemoteErrorLike | undefined }

interface BundleInfoLike {
  readonly name?: unknown
  readonly installed?: unknown
  readonly source?: unknown
  readonly update?: unknown
  readonly readOnlyReason?: unknown
}

interface ChangeResultLike {
  readonly application?: unknown
  readonly error?: { readonly code?: unknown; readonly diagnostic?: unknown } | undefined
  readonly packageResult?: { readonly kind?: unknown; readonly timedOut?: unknown } | undefined
}

interface PluginUpdateResultLike {
  readonly result?: ChangeResultLike | undefined
}

export interface PluginManagerRemoteLike {
  listBundles?: (options?: { readonly names?: readonly string[] }) => Promise<RemoteResultLike<readonly BundleInfoLike[]>>
  updateBundle?: (
    name: string,
    version: string,
    options?: Record<string, unknown>,
  ) => Promise<RemoteResultLike<PluginUpdateResultLike>>
}

function isReleaseChannel(value: unknown): value is ReleaseChannel {
  return value === 'latest' || value === 'alpha' || value === 'next'
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Decode an `UpdateCheckPayload` from unknown JSON. Returns `null` on malformed input.
 */
export function decodeUpdateCheckPayload(raw: unknown): UpdateCheckPayload | null {
  if (!isPlainObject(raw)) return null
  const currentVersion = raw['currentVersion']
  const currentChannel = raw['currentChannel']
  const candidateVersion = raw['candidateVersion']
  const targetChannel = raw['targetChannel']
  const checkedAt = raw['checkedAt']
  if (typeof currentVersion !== 'string' || currentVersion === '') return null
  if (!isReleaseChannel(currentChannel)) return null
  if (candidateVersion !== null && (typeof candidateVersion !== 'string' || candidateVersion === '')) return null
  if (targetChannel !== null && !isReleaseChannel(targetChannel)) return null
  if ((candidateVersion === null) !== (targetChannel === null)) return null
  if (typeof checkedAt !== 'number' || !Number.isFinite(checkedAt)) return null
  return {
    currentVersion,
    currentChannel,
    candidateVersion,
    targetChannel,
    checkedAt,
  }
}

/**
 * Fetch the cached update-check snapshot from the Host route.
 * Never throws: older hosts (404), network failures, or malformed responses
 * silently resolve to `null` so the main dashboard is unaffected.
 */
export async function fetchUpdateCheck(
  signal?: AbortSignal,
  options?: { readonly refresh?: boolean },
): Promise<UpdateCheckPayload | null> {
  try {
    const url = options?.refresh === true ? `${UPDATE_CHECK_PATH}?refresh=1` : UPDATE_CHECK_PATH
    const response = await fetch(url, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
      ...(signal !== undefined ? { signal } : {}),
    })
    if (!response.ok) return null
    const json: unknown = await response.json()
    return decodeUpdateCheckPayload(json)
  } catch {
    return null
  }
}

/**
 * Detect whether a `BundleInfo.source` string points to a local path / dev link
 * rather than a registry spec.
 */
export function isLocalInstallSource(source: unknown): boolean {
  if (typeof source !== 'string') return false
  const trimmed = source.trim()
  if (trimmed === '') return false
  return trimmed.startsWith('file:')
    || trimmed.startsWith('link:')
    || trimmed.startsWith('/')
    || trimmed.startsWith('./')
    || trimmed.startsWith('../')
    || /^[A-Za-z]:[\\/]/.test(trimmed)
}

function readPluginManager(ctx: unknown): PluginManagerRemoteLike | undefined {
  if (typeof ctx !== 'object' || ctx === null) return undefined
  const record = ctx as {
    get?: (name: string) => unknown
    remote?: { pluginManager?: PluginManagerRemoteLike } | undefined
  }
  if (typeof record.get === 'function') {
    const colonDirect = record.get('remote:pluginManager')
    if (typeof colonDirect === 'object' && colonDirect !== null) {
      return colonDirect as PluginManagerRemoteLike
    }
    const dotDirect = record.get('remote.pluginManager')
    if (typeof dotDirect === 'object' && dotDirect !== null) {
      return dotDirect as PluginManagerRemoteLike
    }
  }
  const remote = (typeof record.get === 'function'
    ? (record.get('remote') as { pluginManager?: PluginManagerRemoteLike } | undefined)
    : undefined) ?? record.remote
  const pm = remote?.pluginManager
  return typeof pm === 'object' && pm !== null ? pm : undefined
}

function formatRemoteError(error: RemoteErrorLike | undefined, fallback: string): string {
  if (error !== undefined) {
    if (typeof error.message === 'string' && error.message.trim() !== '') return error.message.trim()
    if (typeof error.code === 'string' && error.code.trim() !== '') return error.code.trim()
  }
  return fallback
}

function formatChangeFailure(change: ChangeResultLike | undefined): string {
  const err = change?.error
  if (typeof err?.diagnostic === 'string' && err.diagnostic.trim() !== '') return err.diagnostic.trim()
  if (typeof err?.code === 'string' && err.code.trim() !== '') return err.code.trim()
  if (change?.packageResult?.timedOut === true) return 'timeout'
  if (typeof change?.packageResult?.kind === 'string' && change.packageResult.kind.trim() !== '') {
    return change.packageResult.kind.trim()
  }
  if (typeof change?.application === 'string' && change.application.trim() !== '') {
    return change.application.trim()
  }
  return 'unknown error'
}

export interface HostPluginUpdaterOptions {
  /** Bundle package name; defaults to `@laoyuehanni/dsh-token-usage`. */
  bundleName?: string | undefined
  /** Optional getter for a `remote.pluginManager` service acquired via `ctx.inject(['remote.pluginManager'])`. */
  getPluginManager?: (() => PluginManagerRemoteLike | undefined) | undefined
  /** Optional subscription notified when `remote.pluginManager` attaches/detaches. */
  subscribe?: ((listener: () => void) => () => void) | undefined
}

/**
 * Create a DSH host `pluginManager` adapter from a client context.
 * Probes `listBundles` / `updateBundle` availability and install source, and
 * passes all 3 positional arguments (`name`, exact `version`, `{}`) required by
 * DSH's `typert` client proxy for `pluginManager/updateBundle`.
 */
export function createHostPluginUpdater(
  ctx: unknown,
  optionsOrBundleName: string | HostPluginUpdaterOptions = PLUGIN_BUNDLE_NAME,
): PluginUpdater {
  const options: HostPluginUpdaterOptions = typeof optionsOrBundleName === 'string'
    ? { bundleName: optionsOrBundleName }
    : optionsOrBundleName
  const bundleName = options.bundleName ?? PLUGIN_BUNDLE_NAME
  const resolvePm = (): PluginManagerRemoteLike | undefined => {
    const injected = options.getPluginManager?.()
    if (injected !== undefined) return injected
    try {
      return readPluginManager(ctx)
    } catch {
      return undefined
    }
  }
  return {
    ...(options.subscribe !== undefined ? { subscribe: options.subscribe } : {}),
    async probe(): Promise<PluginUpdateCapability> {
      const pm = resolvePm()
      if (typeof pm?.listBundles !== 'function' || typeof pm?.updateBundle !== 'function') {
        return { canSelfUpdate: false, reason: 'unsupported-host' }
      }
      try {
        let res = await pm.listBundles({ names: [bundleName] })
        let bundles = res?.ok === true && Array.isArray(res.value) ? res.value : undefined
        let target = bundles?.find(item => item.name === bundleName)
        if (target === undefined) {
          res = await pm.listBundles({})
          if (res?.ok !== true || !Array.isArray(res.value)) {
            return { canSelfUpdate: false, reason: 'unsupported-host' }
          }
          target = res.value.find(item => item.name === bundleName)
        }
        if (target === undefined || target.installed !== true) {
          return { canSelfUpdate: false, reason: 'non-registry-source' }
        }
        if (target.update !== 'registry' || target.readOnlyReason !== undefined || isLocalInstallSource(target.source)) {
          return { canSelfUpdate: false, reason: 'non-registry-source' }
        }
        return { canSelfUpdate: true }
      } catch {
        return { canSelfUpdate: false, reason: 'unsupported-host' }
      }
    },

    async update(targetVersion: string): Promise<PluginUpdateOutcome> {
      const pm = resolvePm()
      if (typeof pm?.updateBundle !== 'function') {
        return { ok: false, error: 'host pluginManager.updateBundle unavailable' }
      }
      try {
        // DSH typert client proxy validates exact arity (3 args: name, version, options).
        const res = await pm.updateBundle(bundleName, targetVersion, {})
        if (res?.ok !== true) {
          return { ok: false, error: formatRemoteError(res?.error, 'updateBundle failed') }
        }
        const change = res.value?.result
        const application = change?.application
        if (application === 'applied') {
          return { ok: true, restartRequired: false }
        }
        if (application === 'restart-required') {
          return { ok: true, restartRequired: true }
        }
        return { ok: false, error: formatChangeFailure(change) }
      } catch (error: unknown) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    },
  }
}
