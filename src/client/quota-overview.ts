import { useCallback, useEffect, useRef, useState } from 'react'
import { QUOTAS_PATH, type QuotaOverviewItem, type QuotaOverviewPayload } from '../wire.ts'
import type { AsyncResource } from './async-resource.ts'
import { clearUiPrefsCache, loadUiPrefs, updateUiPrefs, type QuotaIntervalSec } from './ui-prefs.ts'

type EnabledOverview = Extract<QuotaOverviewPayload, { status: 'ok' }>

interface CachedOverview {
  payload: EnabledOverview
  allFetchedAt: number
}

const DEFAULT_INTERVAL_SEC = 60
/** When in manual-only mode (`intervalSec === 0`), treat cached data older
 * than this threshold as stale so the UI highlights the timestamp and manual
 * refresh button without auto-fetching. */
export const STALE_MANUAL_MS = 5 * 60_000
let cachedOverview: CachedOverview | null = null

export const REFRESH_INTERVAL_OPTIONS = [
  { value: '0', sec: 0, labelKey: 'globalQuota.interval.off' },
  { value: '30', sec: 30, labelKey: 'globalQuota.interval.30s' },
  { value: '60', sec: 60, labelKey: 'globalQuota.interval.1m' },
  { value: '300', sec: 300, labelKey: 'globalQuota.interval.5m' },
  { value: '900', sec: 900, labelKey: 'globalQuota.interval.15m' },
] as const

export function clearGlobalQuotaCache(): void {
  cachedOverview = null
  clearUiPrefsCache()
}

function looksLikeOverviewPayload(value: unknown): value is QuotaOverviewPayload {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  if (record.status === 'disabled') return typeof record.intervalSec === 'number'
  return record.status === 'ok' && typeof record.fetchedAt === 'number'
    && typeof record.intervalSec === 'number' && Array.isArray(record.items)
}

async function fetchQuotaOverview(
  forceRefresh: boolean,
  signal: AbortSignal,
  provider?: string,
): Promise<QuotaOverviewPayload> {
  const params = new URLSearchParams()
  if (forceRefresh) params.set('refresh', '1')
  if (provider !== undefined) params.set('provider', provider)
  const encoded = params.toString()
  const response = await fetch(encoded === '' ? QUOTAS_PATH : `${QUOTAS_PATH}?${encoded}`, {
    headers: { accept: 'application/json' },
    signal,
  })
  if (response.status === 404) return { status: 'disabled', intervalSec: DEFAULT_INTERVAL_SEC }
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
  const value: unknown = await response.json()
  if (!looksLikeOverviewPayload(value)) throw new Error('unexpected quota overview response')
  return value
}

function compareItems(left: QuotaOverviewItem, right: QuotaOverviewItem): number {
  const leftLabel = left.providerName ?? left.provider
  const rightLabel = right.providerName ?? right.provider
  return leftLabel.localeCompare(rightLabel) || left.provider.localeCompare(right.provider)
}

export function mergeProvider(previous: EnabledOverview, result: EnabledOverview, provider: string): EnabledOverview {
  const existing = previous.items.find(item => item.provider === provider)
  const updated = result.items.find(item => item.provider === provider)
  if (updated === undefined) {
    if (existing === undefined) return previous
    const failedItem: QuotaOverviewItem = {
      status: 'error',
      provider: existing.provider,
      ...(existing.providerName !== undefined ? { providerName: existing.providerName } : {}),
      adapterId: existing.adapterId,
      ...(existing.mergedProviders !== undefined ? { mergedProviders: existing.mergedProviders } : {}),
      fetchedAt: result.fetchedAt,
      intervalSec: existing.intervalSec,
      error: {
        kind: 'parse',
        reason: 'unexpected-shape',
        message: `missing provider "${provider}" in refresh response`,
      },
    }
    return {
      ...previous,
      items: previous.items.map(item => (item.provider === provider ? failedItem : item)),
    }
  }
  const items = previous.items.filter(item => item.provider !== provider)
  const aliases = existing?.mergedProviders
  items.push(updated.mergedProviders === undefined && aliases !== undefined
    ? { ...updated, mergedProviders: aliases }
    : updated)
  items.sort(compareItems)
  return { ...previous, items }
}

export function useQuotaOverview() {
  const [resource, setResource] = useState<AsyncResource<QuotaOverviewPayload>>(() => cachedOverview === null
    ? { status: 'loading' }
    : { status: 'ready', value: cachedOverview.payload })
  const overview = useRef(cachedOverview)
  const allRequest = useRef<AbortController | null>(null)
  const cardRequests = useRef(new Map<string, AbortController>())
  const [refreshingAll, setRefreshingAll] = useState(false)
  const [refreshingProviders, setRefreshingProviders] = useState<ReadonlySet<string>>(() => new Set())
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const [cardErrors, setCardErrors] = useState<ReadonlyMap<string, string>>(() => new Map())
  const [intervalSec, setIntervalSec] = useState<QuotaIntervalSec>(() => loadUiPrefs().quotaIntervalSec)
  const [visibilityTick, setVisibilityTick] = useState(0)

  const cancelCards = useCallback(() => {
    for (const controller of cardRequests.current.values()) controller.abort()
    cardRequests.current.clear()
  }, [])

  const publish = useCallback((payload: QuotaOverviewPayload, allFetchedAt: number) => {
    const entry = payload.status === 'ok' ? { payload, allFetchedAt } : null
    overview.current = entry
    cachedOverview = entry
    setResource({ status: 'ready', value: payload })
  }, [])

  const refreshAll = useCallback(async (forceRefresh = true) => {
    allRequest.current?.abort()
    cancelCards()
    setRefreshingProviders(new Set())
    setRefreshError(null)
    setCardErrors(new Map())
    const controller = new AbortController()
    allRequest.current = controller
    setRefreshingAll(true)
    setResource(previous => previous.status === 'error' ? { status: 'loading' } : previous)
    try {
      const payload = await fetchQuotaOverview(forceRefresh, controller.signal)
      if (!controller.signal.aborted) {
        setRefreshError(null)
        publish(payload, Date.now())
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        const message = error instanceof Error ? error.message : String(error)
        if (overview.current === null) {
          setResource({ status: 'error', message })
        } else {
          setRefreshError(message)
        }
      }
    } finally {
      if (!controller.signal.aborted) {
        allRequest.current = null
        setRefreshingAll(false)
      }
    }
  }, [cancelCards, publish])

  const refreshOne = useCallback(async (provider: string) => {
    if (allRequest.current !== null || overview.current === null) return
    const requests = cardRequests.current
    requests.get(provider)?.abort()
    const controller = new AbortController()
    requests.set(provider, controller)
    setRefreshingProviders(new Set(requests.keys()))
    setCardErrors(previous => {
      if (!previous.has(provider)) return previous
      const next = new Map(previous)
      next.delete(provider)
      return next
    })
    try {
      const result = await fetchQuotaOverview(true, controller.signal, provider)
      if (controller.signal.aborted) return
      if (result.status === 'disabled') {
        cancelCards()
        setRefreshingProviders(new Set())
        setCardErrors(new Map())
        publish(result, 0)
      } else if (overview.current !== null) {
        const { payload, allFetchedAt } = overview.current
        publish(mergeProvider(payload, result, provider), allFetchedAt)
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        const message = error instanceof Error ? error.message : String(error)
        setCardErrors(previous => new Map(previous).set(provider, message))
      }
    } finally {
      if (!controller.signal.aborted) {
        requests.delete(provider)
        setRefreshingProviders(new Set(requests.keys()))
      }
    }
  }, [cancelCards, publish])

  useEffect(() => {
    const entry = overview.current
    const interval = loadUiPrefs().quotaIntervalSec
    if (entry === null || (interval > 0 && Date.now() - entry.allFetchedAt >= interval * 1000)) {
      void refreshAll(entry !== null && interval < DEFAULT_INTERVAL_SEC)
    }
    return () => {
      allRequest.current?.abort()
      allRequest.current = null
      cancelCards()
    }
  }, [cancelCards, refreshAll])

  const enabled = resource.status === 'ready' && resource.value.status === 'ok'
  useEffect(() => {
    if (!enabled || intervalSec <= 0) return
    const timer = setInterval(() => { void refreshAll() }, intervalSec * 1000)
    return () => { clearInterval(timer) }
  }, [enabled, intervalSec, refreshAll])

  useEffect(() => {
    if (!enabled || intervalSec !== 0 || typeof document === 'undefined') return
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') {
        setVisibilityTick(tick => tick + 1)
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => { document.removeEventListener('visibilitychange', onVisibilityChange) }
  }, [enabled, intervalSec])

  const changeInterval = (value: string): void => {
    const nextSec: QuotaIntervalSec = REFRESH_INTERVAL_OPTIONS.find(option => option.value === value)?.sec ?? DEFAULT_INTERVAL_SEC
    const updated = updateUiPrefs({ quotaIntervalSec: nextSec })
    setIntervalSec(updated.quotaIntervalSec)
  }

  // Re-evaluated on render, interval change, refresh, and visibility return.
  void visibilityTick
  const lastAllFetchedAt = overview.current?.allFetchedAt ?? null
  const isStaleManual = enabled
    && intervalSec === 0
    && lastAllFetchedAt !== null
    && Date.now() - lastAllFetchedAt >= STALE_MANUAL_MS

  return { resource, intervalSec, changeInterval, refreshingAll, refreshingProviders, refreshError, cardErrors, isStaleManual, refreshAll, refreshOne }
}
