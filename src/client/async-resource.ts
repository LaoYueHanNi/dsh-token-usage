/**
 * Shared async-resource state machine for the conversation-view consumers.
 * Every fetch-driven component repeats the same shape — three states
 * (`loading` / `error` / `ready`), a retry counter, and cancellation on
 * dependency change. Centralising the pattern here means a regression in
 * the cancellation logic lands in one spot instead of three.
 *
 * @module token-usage/client/async-resource
 */

import { useCallback, useEffect, useState } from 'react'

/** The discriminated union a fetch-driven component exposes to its renderer. */
export type AsyncResource<T> =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; value: T }

/**
 * Drive one fetcher's lifecycle: reruns on dependency change, cancels the
 * previous attempt on a new fetch, and on retry-bump refetches even with
 * the same deps. `silentAfterFirst` keeps the previous value on screen —
 * the dashboard never blanks during a refresh once data is up.
 *
 * @param fetcher - the async loader; receives an `AbortSignal` for
 * cancellation. Throwing aborts the fetch (the next effect run triggers
 * a fresh attempt).
 * @param deps - the dependency list that retriggers a fetch (passed
 * through to React's effect; the retry counter joins the list).
 * @param options.silentAfterFirst - when true, the first fetch goes to
 * `loading` and subsequent refreshes keep the prior `value` on screen
 * until the new one lands.
 * @param options.resetOnScopeChange - when true, changing `scopeKey`
 * resets to `loading` immediately (even in `silentAfterFirst` mode) so a
 * prior scope's `ready` snapshot is never projected onto the new scope;
 * same-`scopeKey` refreshes still stay silent. Defaults to `false`.
 * @param options.scopeKey - the data range the on-screen snapshot belongs
 * to (e.g. the scoped session ids). A snapshot is only kept WITHIN the
 * range that produced it: while a new range's fetch is in flight the old
 * figures stay on screen (no flash), but if that fetch FAILS the kept value
 * belongs to another range — the hook lands in `error` instead of showing
 * the old range's rows as if they were the current one's. Same-key refresh
 * failures keep the silent semantics.
 * @param options.retryToken - bumping this value triggers a refetch even
 * with unchanged deps (the consumer wires a "retry" button to it).
 * @returns `[state, retry]` — the current state plus a stable `retry()`
 * callback that bumps the internal counter and re-runs the effect.
 */
export function useAsyncResource<T>(
  fetcher: (signal: AbortSignal) => Promise<T>,
  deps: ReadonlyArray<unknown>,
  options: { silentAfterFirst?: boolean; resetOnScopeChange?: boolean; retryToken: number; scopeKey?: string },
): [AsyncResource<T>, () => void] {
  const silent = options.silentAfterFirst === true
  const resetOnScopeChange = options.resetOnScopeChange === true
  // Internal retry counter — kept in state so a stable callback can bump
  // it via React's setter and trigger a re-run through the effect's deps.
  const [retryTick, setRetryTick] = useState(0)
  const retry = useCallback(() => {
    setRetryTick(tick => tick + 1)
  }, [])
  // Single source of truth for the resource state and the request identity
  // that produced it (preventing ref/state desync across scope error transitions).
  const [entry, setEntry] = useState<{
    resource: AsyncResource<T>
    scopeKey: string | undefined
    retryToken: number
    retryTick: number
  }>({
    resource: { status: 'loading' },
    scopeKey: options.scopeKey,
    retryToken: options.retryToken,
    retryTick,
  })

  useEffect(() => {
    const controller = new AbortController()
    // Capture the range and retry identity for this request. A later render
    // may switch scope while the fetch is pending; its result must never be
    // attributed to the newer range.
    const requestScope = options.scopeKey
    const requestRetryToken = options.retryToken
    const requestRetryTick = retryTick
    // Silent mode: keep the prior `ready` value on screen (with its original
    // `scopeKey`) while refetching the same scope. When `resetOnScopeChange`
    // is enabled, switching `scopeKey` resets to `loading` immediately so the
    // previous scope's snapshot never leaks into the new scope.
    setEntry(prev => {
      const scopeChanged = resetOnScopeChange && prev.scopeKey !== requestScope
      if (!silent || prev.resource.status !== 'ready' || scopeChanged) {
        if (
          prev.resource.status === 'loading'
          && prev.scopeKey === requestScope
          && prev.retryToken === requestRetryToken
          && prev.retryTick === requestRetryTick
        ) {
          return prev
        }
        return {
          resource: { status: 'loading' },
          scopeKey: requestScope,
          retryToken: requestRetryToken,
          retryTick: requestRetryTick,
        }
      }
      return prev
    })
    fetcher(controller.signal)
      .then(value => {
        if (controller.signal.aborted) return
        setEntry({
          resource: { status: 'ready', value },
          scopeKey: requestScope,
          retryToken: requestRetryToken,
          retryTick: requestRetryTick,
        })
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        // Silent mode: preserve the kept `ready` snapshot only when the screen
        // actually still holds a `ready` snapshot for this exact requestScope.
        setEntry(prev => {
          if (silent && prev.resource.status === 'ready' && prev.scopeKey === requestScope) {
            return prev
          }
          return {
            resource: { status: 'error', message: error instanceof Error ? error.message : String(error) },
            scopeKey: requestScope,
            retryToken: requestRetryToken,
            retryTick: requestRetryTick,
          }
        })
      })
    return () => { controller.abort() }
    // The fetcher itself is intentionally not in the dep list — every
    // caller passes a fresh closure each render, and the token counters
    // are the only legitimate triggers for a refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, options.retryToken, retryTick, silent, resetOnScopeChange, options.scopeKey])

  // Never project a previous scope/retry attempt's `error` into a newly
  // switched scope or retry cycle even on the synchronous render before effect
  // runs. When `resetOnScopeChange` is enabled, also avoid projecting a prior
  // scope's `ready` value into the new scope before the effect runs.
  const isStaleScope = entry.scopeKey !== options.scopeKey
  const isStaleRetry = entry.retryToken !== options.retryToken || entry.retryTick !== retryTick
  const effectiveState: AsyncResource<T> = (
    (entry.resource.status === 'error' && (isStaleScope || isStaleRetry))
    || (resetOnScopeChange && isStaleScope && entry.resource.status !== 'loading')
  )
    ? { status: 'loading' }
    : entry.resource

  return [effectiveState, retry]
}

/**
 * Return a value that lags behind its source by `delayMs` — a debounced
 * snapshot. The initial render already holds `value` (no null sentinel), so
 * a consumer can fetch immediately on mount without a second shot when the
 * first debounce window closes on the same value. When `resetKey` changes,
 * the snapshot snaps to the current `value` immediately so a scope switch
 * fires one fetch instead of a second delayed one when the old timer lands.
 *
 * @param value - the source value to debounce.
 * @param delayMs - the lag window in milliseconds.
 * @param resetKey - optional identity whose change bypasses the debounce lag.
 * @returns the debounced value.
 */
export function useDebouncedValue<T>(value: T, delayMs: number, resetKey?: unknown): T {
  const [state, setState] = useState<{ value: T; resetKey: unknown }>({ value, resetKey })
  const effective = Object.is(state.resetKey, resetKey) ? state.value : value
  useEffect(() => {
    if (!Object.is(state.resetKey, resetKey)) {
      setState({ value, resetKey })
      return
    }
    const timer = setTimeout(() => { setState({ value, resetKey }) }, delayMs)
    return () => { clearTimeout(timer) }
  }, [value, delayMs, resetKey, state.resetKey])
  return effective
}
