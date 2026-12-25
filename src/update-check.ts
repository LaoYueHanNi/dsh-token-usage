/**
 * Host-side dual-track npm update checker for `@laoyuehanni/dsh-token-usage`.
 *
 * Follows the repository's single-trunk linear release model:
 * - Stable (`latest`) installs compare ONLY against `dist-tags.latest` and
 *   never surface prerelease (`alpha` / `next`) candidates.
 * - `alpha` installs compare both `dist-tags.alpha` and `dist-tags.latest` and
 *   pick the strictly higher semver candidate, protecting alpha users from
 *   tag inversion after an alpha line graduates to stable.
 * - `next` (e.g. `-rc.N` / `-beta.N`) installs similarly compare `dist-tags.next`
 *   and `dist-tags.latest` and pick the strictly higher semver candidate.
 * - Downgrades are never suggested (`candidate <= current` yields `null`).
 *
 * Network lookups run in the Host process with in-memory TTL caching, failure
 * backoff throttling, in-flight deduplication, and silent offline fallback.
 *
 * @module token-usage/update-check
 */

import { readFileSync } from 'node:fs'
import { consoleLogger, type LoggerLike } from './log.ts'
import type { ReleaseChannel, UpdateChannelPreference, UpdateCheckPayload } from './wire.ts'

/** Default package name checked against the npm registry. */
export const DEFAULT_PACKAGE_NAME = '@laoyuehanni/dsh-token-usage'

/** Default npm registry origin for dist-tags lookup. */
export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org'

/** Successful check cache TTL (30 minutes). */
export const UPDATE_CHECK_CACHE_TTL_MS = 30 * 60 * 1_000

/** Failed/offline check throttle window (5 minutes). */
export const UPDATE_CHECK_FAILURE_TTL_MS = 5 * 60 * 1_000

/** Network timeout for one npm registry dist-tags request (8 seconds). */
export const UPDATE_CHECK_FETCH_TIMEOUT_MS = 8_000

/** Parsed SemVer 2.0.0 representation (build metadata ignored in precedence). */
export interface ParsedSemver {
  readonly raw: string
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly (number | string)[]
}

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const NUMERIC_ID_RE = /^(0|[1-9]\d*)$/
const ALL_DIGITS_RE = /^\d+$/

/**
 * Parse a strict SemVer 2.0.0 version string.
 * Rejects leading `v`, non-numeric core parts, leading zeros on numeric
 * prerelease identifiers, and empty identifiers.
 */
export function parseSemver(raw: string): ParsedSemver | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  const match = SEMVER_RE.exec(trimmed)
  if (match === null) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null
  }
  const prereleaseRaw = match[4]
  const prerelease: (number | string)[] = []
  if (prereleaseRaw !== undefined) {
    for (const part of prereleaseRaw.split('.')) {
      if (ALL_DIGITS_RE.test(part)) {
        if (!NUMERIC_ID_RE.test(part)) return null
        const num = Number(part)
        if (!Number.isSafeInteger(num)) return null
        prerelease.push(num)
      } else {
        prerelease.push(part)
      }
    }
  }
  return { raw: trimmed, major, minor, patch, prerelease }
}

/**
 * Compare two parsed SemVer values according to SemVer 2.0.0 precedence rules.
 * Returns `-1` when `a < b`, `0` when `a == b`, and `1` when `a > b`.
 */
export function compareSemver(a: ParsedSemver, b: ParsedSemver): -1 | 0 | 1 {
  if (a.major !== b.major) return a.major > b.major ? 1 : -1
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1

  const aPre = a.prerelease
  const bPre = b.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1

  const len = Math.min(aPre.length, bPre.length)
  for (let i = 0; i < len; i += 1) {
    const left = aPre[i]!
    const right = bPre[i]!
    if (left === right) continue
    const leftIsNum = typeof left === 'number'
    const rightIsNum = typeof right === 'number'
    if (leftIsNum && rightIsNum) return left > right ? 1 : -1
    // Numeric identifiers always have lower precedence than non-numeric identifiers.
    if (leftIsNum !== rightIsNum) return leftIsNum ? -1 : 1
    return (left as string) > (right as string) ? 1 : -1
  }
  if (aPre.length !== bPre.length) return aPre.length > bPre.length ? 1 : -1
  return 0
}

/**
 * Infer the release track of an installed package version:
 * - prerelease starting with `alpha` (e.g. `0.5.0-alpha.1`) → `'alpha'`
 * - any other prerelease (e.g. `0.5.0-rc.1`, `0.5.0-beta.2`) → `'next'`
 * - stable release (no prerelease) → `'latest'`
 */
export function detectReleaseChannel(version: string): ReleaseChannel {
  const parsed = parseSemver(version)
  if (parsed === null || parsed.prerelease.length === 0) return 'latest'
  const first = parsed.prerelease[0]
  if (typeof first === 'string' && first.toLowerCase() === 'alpha') return 'alpha'
  return 'next'
}

/** Result of evaluating registry dist-tags against the current installed version. */
export interface CandidateResolution {
  readonly currentChannel: ReleaseChannel
  readonly candidateVersion: string | null
  readonly targetChannel: ReleaseChannel | null
}

function readTagSemver(distTags: Readonly<Record<string, unknown>>, tag: ReleaseChannel): ParsedSemver | null {
  const raw = distTags[tag]
  return typeof raw === 'string' ? parseSemver(raw) : null
}

/**
 * Resolve the upgrade candidate from npm `dist-tags` for the current version
 * and optional user channel preference:
 * - `'auto'` (default): follow the installed version's track (`latest` compares only
 *   `dist-tags.latest`; `alpha`/`next` compare their track tag against `latest` and
 *   pick the higher semver, with `latest` winning ties).
 * - `'latest'`: compare ONLY `dist-tags.latest` regardless of installed track.
 * - `'alpha'`: compare `dist-tags.alpha` and `dist-tags.latest` and pick the higher
 *   semver regardless of installed track (`latest` wins ties).
 *
 * Returns `candidateVersion: null` whenever no strictly newer candidate exists
 * (downgrades are never suggested under any preference).
 */
export function resolveUpdateCandidate(
  currentVersion: string,
  distTags: Readonly<Record<string, unknown>>,
  preference: UpdateChannelPreference = 'auto',
): CandidateResolution {
  const current = parseSemver(currentVersion)
  const currentChannel = detectReleaseChannel(currentVersion)
  if (current === null) {
    return { currentChannel, candidateVersion: null, targetChannel: null }
  }

  const effectiveTrack: ReleaseChannel = preference === 'auto' ? currentChannel : preference
  const latest = readTagSemver(distTags, 'latest')
  if (effectiveTrack === 'latest') {
    if (latest !== null && compareSemver(latest, current) > 0) {
      return {
        currentChannel,
        candidateVersion: latest.raw,
        targetChannel: 'latest',
      }
    }
    return { currentChannel, candidateVersion: null, targetChannel: null }
  }

  const trackTag = readTagSemver(distTags, effectiveTrack)
  let best: { semver: ParsedSemver; channel: ReleaseChannel } | null = null
  if (latest !== null && trackTag !== null) {
    // When latest >= trackTag (including tag inversion after graduation),
    // promote the prerelease user to the stable `latest` release.
    best = compareSemver(latest, trackTag) >= 0
      ? { semver: latest, channel: 'latest' }
      : { semver: trackTag, channel: effectiveTrack }
  } else if (latest !== null) {
    best = { semver: latest, channel: 'latest' }
  } else if (trackTag !== null) {
    best = { semver: trackTag, channel: effectiveTrack }
  }

  if (best !== null && compareSemver(best.semver, current) > 0) {
    return {
      currentChannel,
      candidateVersion: best.semver.raw,
      targetChannel: best.channel,
    }
  }
  return { currentChannel, candidateVersion: null, targetChannel: null }
}

/** Read this package's own `name` and `version` from the sibling `package.json`. */
export function readCurrentPackageIdentity(): { readonly name: string; readonly version: string } {
  try {
    const pkgUrl = new URL('../package.json', import.meta.url)
    const raw = JSON.parse(readFileSync(pkgUrl, 'utf8')) as { name?: unknown; version?: unknown }
    const name = typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name.trim() : DEFAULT_PACKAGE_NAME
    const version = typeof raw.version === 'string' && raw.version.trim() !== '' ? raw.version.trim() : '0.0.0'
    return { name, version }
  } catch {
    return { name: DEFAULT_PACKAGE_NAME, version: '0.0.0' }
  }
}

/** Options for {@link createUpdateChecker}. */
export interface UpdateCheckerOptions {
  /** Package name to query; defaults to this package's `package.json` name. */
  packageName?: string
  /** Currently installed version; defaults to this package's `package.json` version. */
  currentVersion?: string
  /** npm registry origin; defaults to `https://registry.npmjs.org`. */
  registryOrigin?: string
  /** In-memory cache TTL for successful lookups (ms). Defaults to 30 minutes. */
  cacheTtlMs?: number
  /** Throttle window after a failed/offline lookup (ms). Defaults to 5 minutes. */
  failureTtlMs?: number
  /** Per-request timeout (ms). Defaults to 8 seconds. */
  timeoutMs?: number
  /** Custom fetch implementation for tests. Defaults to `globalThis.fetch`. */
  fetchFn?: typeof fetch
  /** Clock function (ms). Defaults to `Date.now`. */
  now?: () => number
  /** Reads the live user update-channel preference (defaults to `'auto'`). */
  updateChannel?: () => UpdateChannelPreference
  /** Diagnostic logger; failures are logged at debug/warn level and never thrown. */
  logger?: LoggerLike
}

/** Optional flags for a single update-check invocation. */
export interface UpdateCheckCallOptions {
  /** When true, bypass an active offline/failure backoff cache entry and probe immediately. */
  forceOnFailure?: boolean
}

/** Host-side cached update checker function. */
export type UpdateChecker = (options?: UpdateCheckCallOptions) => Promise<UpdateCheckPayload>

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function buildDistTagsUrl(registryOrigin: string, packageName: string): string {
  const base = registryOrigin.replace(/\/+$/, '')
  return `${base}/-/package/${encodeURIComponent(packageName)}/dist-tags`
}

/**
 * Create a cached, throttled, silent-fallback update checker for the Host process.
 */
export function createUpdateChecker(options: UpdateCheckerOptions = {}): UpdateChecker {
  const identity = options.packageName === undefined || options.currentVersion === undefined
    ? readCurrentPackageIdentity()
    : undefined
  const packageName = options.packageName ?? identity!.name
  const currentVersion = options.currentVersion ?? identity!.version
  const registryOrigin = options.registryOrigin ?? DEFAULT_NPM_REGISTRY
  const cacheTtlMs = options.cacheTtlMs ?? UPDATE_CHECK_CACHE_TTL_MS
  const failureTtlMs = options.failureTtlMs ?? UPDATE_CHECK_FAILURE_TTL_MS
  const timeoutMs = options.timeoutMs ?? UPDATE_CHECK_FETCH_TIMEOUT_MS
  const fetchFn = options.fetchFn ?? globalThis.fetch
  const now = options.now ?? Date.now
  const readPreference = options.updateChannel ?? ((): UpdateChannelPreference => 'auto')
  const logger = options.logger ?? consoleLogger

  const currentChannel = detectReleaseChannel(currentVersion)
  const distTagsUrl = buildDistTagsUrl(registryOrigin, packageName)

  // Cache raw dist-tags (or null on silent failure) so changing `updateChannel`
  // recomputes the candidate immediately without waiting for TTL expiry or
  // issuing another registry request.
  let cached: { distTags: Readonly<Record<string, unknown>> | null; checkedAt: number; expiresAt: number } | undefined
  let inflight: Promise<{ distTags: Readonly<Record<string, unknown>> | null; checkedAt: number }> | undefined

  const buildPayload = (
    distTags: Readonly<Record<string, unknown>> | null,
    checkedAt: number,
  ): UpdateCheckPayload => {
    if (distTags === null) {
      return {
        currentVersion,
        currentChannel,
        candidateVersion: null,
        targetChannel: null,
        checkedAt,
      }
    }
    const resolved = resolveUpdateCandidate(currentVersion, distTags, readPreference())
    return {
      currentVersion,
      currentChannel: resolved.currentChannel,
      candidateVersion: resolved.candidateVersion,
      targetChannel: resolved.targetChannel,
      checkedAt,
    }
  }

  const runFetch = async (): Promise<{ distTags: Readonly<Record<string, unknown>> | null; checkedAt: number }> => {
    const startedAt = now()
    if (typeof fetchFn !== 'function') {
      cached = { distTags: null, checkedAt: startedAt, expiresAt: startedAt + failureTtlMs }
      return { distTags: null, checkedAt: startedAt }
    }
    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort() }, timeoutMs)
    try {
      const response = await fetchFn(distTagsUrl, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: controller.signal,
      })
      if (!response.ok) {
        throw new Error(`HTTP ${String(response.status)}`)
      }
      const json: unknown = await response.json()
      if (!isPlainRecord(json)) {
        throw new Error('invalid dist-tags payload')
      }
      const checkedAt = now()
      cached = { distTags: json, checkedAt, expiresAt: checkedAt + cacheTtlMs }
      return { distTags: json, checkedAt }
    } catch (error: unknown) {
      const checkedAt = now()
      logger.warn(
        '[token-usage] npm update check skipped:',
        error instanceof Error ? error.message : String(error),
      )
      cached = { distTags: null, checkedAt, expiresAt: checkedAt + failureTtlMs }
      return { distTags: null, checkedAt }
    } finally {
      clearTimeout(timer)
    }
  }

  return async (callOptions?: UpdateCheckCallOptions): Promise<UpdateCheckPayload> => {
    const currentMs = now()
    const skipFailedCache = callOptions?.forceOnFailure === true && cached?.distTags === null
    if (cached !== undefined && currentMs < cached.expiresAt && !skipFailedCache) {
      return buildPayload(cached.distTags, cached.checkedAt)
    }
    if (inflight !== undefined) {
      const entry = await inflight
      return buildPayload(entry.distTags, entry.checkedAt)
    }
    const pending = runFetch().finally(() => {
      if (inflight === pending) inflight = undefined
    })
    inflight = pending
    const entry = await pending
    return buildPayload(entry.distTags, entry.checkedAt)
  }
}
