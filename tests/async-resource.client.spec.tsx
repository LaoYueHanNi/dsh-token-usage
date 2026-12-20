// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { useAsyncResource } from '../src/client/async-resource.ts'

afterEach(cleanup)

it('invalidates a pending request when only its scope changes', async () => {
  let resolveA!: (value: string) => void
  let signalA!: AbortSignal
  const { result, rerender } = renderHook(({ scope }) => useAsyncResource(signal => {
    if (scope === 'A') {
      signalA = signal
      return new Promise<string>(resolve => { resolveA = resolve })
    }
    return Promise.resolve('data B')
  }, [], { scopeKey: scope, silentAfterFirst: true, retryToken: 0 }), { initialProps: { scope: 'A' } })
  rerender({ scope: 'B' })
  await waitFor(() => expect(result.current[0]).toEqual({ status: 'ready', value: 'data B' }))
  expect(signalA.aborted).toBe(true)
  await act(async () => { resolveA('late data A') })
  expect(result.current[0]).toEqual({ status: 'ready', value: 'data B' })
})

it('only retains a failed refresh snapshot for the scope that produced it', async () => {
  const { result, rerender } = renderHook(({ scope, tick }) => useAsyncResource(
    () => tick === 0 ? Promise.resolve('data A') : Promise.reject(new Error('unavailable')),
    [tick], { scopeKey: scope, silentAfterFirst: true, retryToken: 0 },
  ), { initialProps: { scope: 'A', tick: 0 } })
  await waitFor(() => expect(result.current[0]).toEqual({ status: 'ready', value: 'data A' }))
  rerender({ scope: 'A', tick: 1 })
  await act(async () => {})
  expect(result.current[0]).toEqual({ status: 'ready', value: 'data A' })
  rerender({ scope: 'B', tick: 2 })
  await waitFor(() => expect(result.current[0]).toEqual({ status: 'error', message: 'unavailable' }))
})

it('resets back to loading immediately when switching scope or bumping retryToken out of an error state', async () => {
  let resolvePending!: (value: string) => void
  const { result, rerender } = renderHook(({ scope, retryToken }) => useAsyncResource(
    () => {
      if (scope === 'A' && retryToken === 0) return Promise.reject(new Error('boom'))
      return new Promise<string>(resolve => { resolvePending = resolve })
    },
    [],
    { scopeKey: scope, silentAfterFirst: true, retryToken },
  ), { initialProps: { scope: 'A', retryToken: 0 } })

  await waitFor(() => expect(result.current[0]).toEqual({ status: 'error', message: 'boom' }))

  // Switching to scope B must leave error immediately on the synchronous render before B settles.
  rerender({ scope: 'B', retryToken: 0 })
  expect(result.current[0]).toEqual({ status: 'loading' })

  await act(async () => { resolvePending('ok B') })
  expect(result.current[0]).toEqual({ status: 'ready', value: 'ok B' })
})

it('clears an error state back to loading on retryToken bump while refetch is pending', async () => {
  let resolveRetry!: (value: string) => void
  const { result, rerender } = renderHook(({ retryToken }) => useAsyncResource(
    () => retryToken === 0
      ? Promise.reject(new Error('offline'))
      : new Promise<string>(resolve => { resolveRetry = resolve }),
    [],
    { scopeKey: 'A', silentAfterFirst: true, retryToken },
  ), { initialProps: { retryToken: 0 } })

  await waitFor(() => expect(result.current[0]).toEqual({ status: 'error', message: 'offline' }))
  rerender({ retryToken: 1 })
  expect(result.current[0]).toEqual({ status: 'loading' })

  await act(async () => { resolveRetry('recovered') })
  expect(result.current[0]).toEqual({ status: 'ready', value: 'recovered' })
})

it('lands in error when returning to a previously ready scope fails after another scope errored (A ready -> B error -> A error)', async () => {
  let fail = false
  const { result, rerender } = renderHook(({ scope }) => useAsyncResource(
    () => fail ? Promise.reject(new Error(`failed ${scope}`)) : Promise.resolve(`data ${scope}`),
    [],
    { scopeKey: scope, silentAfterFirst: true, retryToken: 0 },
  ), { initialProps: { scope: 'A' } })

  await waitFor(() => expect(result.current[0]).toEqual({ status: 'ready', value: 'data A' }))

  fail = true
  rerender({ scope: 'B' })
  await waitFor(() => expect(result.current[0]).toEqual({ status: 'error', message: 'failed B' }))

  // Returning to A must NOT get stuck in loading due to stale valueScopeRef='A'.
  rerender({ scope: 'A' })
  await waitFor(() => expect(result.current[0]).toEqual({ status: 'error', message: 'failed A' }))
})

it('returns immediately to loading when calling internal retry() from an error state', async () => {
  let attempt = 0
  let resolveRetry!: (value: string) => void
  const { result } = renderHook(() => useAsyncResource(
    () => {
      attempt += 1
      if (attempt === 1) return Promise.reject(new Error('first failed'))
      return new Promise<string>(resolve => { resolveRetry = resolve })
    },
    [],
    { scopeKey: 'A', silentAfterFirst: true, retryToken: 0 },
  ))

  await waitFor(() => expect(result.current[0]).toEqual({ status: 'error', message: 'first failed' }))

  act(() => {
    result.current[1]()
  })
  expect(result.current[0]).toEqual({ status: 'loading' })

  await act(async () => { resolveRetry('recovered via retry()') })
  expect(result.current[0]).toEqual({ status: 'ready', value: 'recovered via retry()' })
})

it('resets immediately to loading on scopeKey change when resetOnScopeChange is true, while keeping same-key refreshes silent', async () => {
  let resolveRefresh!: (value: string) => void
  let resolveB!: (value: string) => void
  const { result, rerender } = renderHook(({ scope, tick }) => useAsyncResource(
    () => {
      if (scope === 'A' && tick === 0) return Promise.resolve('data A')
      if (scope === 'A' && tick === 1) return new Promise<string>(resolve => { resolveRefresh = resolve })
      return new Promise<string>(resolve => { resolveB = resolve })
    },
    [tick],
    { scopeKey: scope, silentAfterFirst: true, resetOnScopeChange: true, retryToken: 0 },
  ), { initialProps: { scope: 'A', tick: 0 } })

  await waitFor(() => expect(result.current[0]).toEqual({ status: 'ready', value: 'data A' }))

  // Same scopeKey refresh keeps the ready snapshot on screen (silent).
  rerender({ scope: 'A', tick: 1 })
  expect(result.current[0]).toEqual({ status: 'ready', value: 'data A' })
  await act(async () => { resolveRefresh('data A refreshed') })
  expect(result.current[0]).toEqual({ status: 'ready', value: 'data A refreshed' })

  // Switching scopeKey drops A immediately on the synchronous render before B resolves.
  rerender({ scope: 'B', tick: 1 })
  expect(result.current[0]).toEqual({ status: 'loading' })
  await act(async () => { resolveB('data B') })
  expect(result.current[0]).toEqual({ status: 'ready', value: 'data B' })
})

it('keeps prior ready data across scopeKey switch when resetOnScopeChange is omitted (default silent semantics)', async () => {
  let resolveB!: (value: string) => void
  const { result, rerender } = renderHook(({ scope }) => useAsyncResource(
    () => scope === 'A'
      ? Promise.resolve('data A')
      : new Promise<string>(resolve => { resolveB = resolve }),
    [],
    { scopeKey: scope, silentAfterFirst: true, retryToken: 0 },
  ), { initialProps: { scope: 'A' } })

  await waitFor(() => expect(result.current[0]).toEqual({ status: 'ready', value: 'data A' }))
  rerender({ scope: 'B' })
  expect(result.current[0]).toEqual({ status: 'ready', value: 'data A' })
  await act(async () => { resolveB('data B') })
  expect(result.current[0]).toEqual({ status: 'ready', value: 'data B' })
})
