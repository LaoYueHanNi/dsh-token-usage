// @vitest-environment jsdom
/**
 * Client-side self-update badge & host pluginManager adapter tests:
 * - Two-step confirmation flow (idle -> confirm -> updating -> success/error)
 * - Cancel confirmation via blur, Escape, and cancel button
 * - 3-minute no-response timeout guard settling to readable failure with retry
 * - Alpha/next graduation badge copy & HoverHint explanation
 * - Graceful degradation when host lacks pluginManager APIs or bundle is local/non-registry
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { zh, en, type TokenUsageKey } from '../src/client/locales.ts'
import { updateChannelChanged } from '../src/client/card-form.ts'
import { UpdateBadge, UPDATE_TIMEOUT_MS } from '../src/client/UpdateBadge.tsx'
import {
  createHostPluginUpdater,
  isLocalInstallSource,
  PLUGIN_BUNDLE_NAME,
  type PluginUpdateOutcome,
  type PluginUpdater,
} from '../src/client/update-client.ts'
import type { UpdateCheckPayload } from '../src/wire.ts'

function makeT(dict: Record<TokenUsageKey, string>): TranslateNS<'token-usage'> {
  return ((key: TokenUsageKey, params?: Record<string, string | number>) => {
    let text = dict[key] ?? String(key)
    if (params !== undefined) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, String(v))
      }
    }
    return text
  }) as TranslateNS<'token-usage'>
}

const tZh = makeT(zh)
const tEn = makeT(en)

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('createHostPluginUpdater', () => {
  it('detects local install sources accurately', () => {
    expect(isLocalInstallSource('file:/Users/dev/plugin')).toBe(true)
    expect(isLocalInstallSource('link:../plugin')).toBe(true)
    expect(isLocalInstallSource('/abs/path/plugin')).toBe(true)
    expect(isLocalInstallSource('./local-plugin')).toBe(true)
    expect(isLocalInstallSource('C:\\dev\\plugin')).toBe(true)
    expect(isLocalInstallSource('^0.5.6')).toBe(false)
    expect(isLocalInstallSource(undefined)).toBe(false)
  })

  it('degrades to unsupported-host when remote.pluginManager APIs are missing', async () => {
    const updater = createHostPluginUpdater({})
    expect(await updater.probe()).toEqual({ canSelfUpdate: false, reason: 'unsupported-host' })
    expect(await updater.update('0.5.7')).toEqual({
      ok: false,
      error: 'host pluginManager.updateBundle unavailable',
    })
  })

  it('degrades to non-registry-source for local/uninstalled/read-only bundles', async () => {
    const mkCtx = (bundle: Record<string, unknown> | undefined) => ({
      remote: {
        pluginManager: {
          listBundles: vi.fn(async () => ({ ok: true, value: bundle ? [bundle] : [] })),
          updateBundle: vi.fn(),
        },
      },
    })

    expect(await createHostPluginUpdater(mkCtx(undefined)).probe()).toEqual({
      canSelfUpdate: false,
      reason: 'non-registry-source',
    })
    expect(await createHostPluginUpdater(mkCtx({
      name: PLUGIN_BUNDLE_NAME,
      installed: true,
      source: '/Users/dev/dsh-token-usage',
      update: undefined,
    })).probe()).toEqual({
      canSelfUpdate: false,
      reason: 'non-registry-source',
    })
    expect(await createHostPluginUpdater(mkCtx({
      name: PLUGIN_BUNDLE_NAME,
      installed: true,
      update: 'registry',
      readOnlyReason: 'management-required',
    })).probe()).toEqual({
      canSelfUpdate: false,
      reason: 'non-registry-source',
    })
  })

  it('probes registry bundle as updatable and passes exact target version to updateBundle', async () => {
    const updateBundle = vi.fn(async () => ({
      ok: true,
      value: {
        from: '0.6.0-alpha.1',
        to: '0.6.0-alpha.2',
        step: 'install',
        result: { changed: true, application: 'restart-required', stage: 'install', target: PLUGIN_BUNDLE_NAME },
      },
    }))
    const listBundles = vi.fn(async () => ({
      ok: true,
      value: [{
        name: PLUGIN_BUNDLE_NAME,
        installed: true,
        source: '^0.6.0-alpha.1',
        update: 'registry',
      }],
    }))
    const updater = createHostPluginUpdater({ remote: { pluginManager: { listBundles, updateBundle } } })

    expect(await updater.probe()).toEqual({ canSelfUpdate: true })
    expect(await updater.update('0.6.0-alpha.2')).toEqual({ ok: true, restartRequired: true })
    expect(updateBundle).toHaveBeenCalledWith(PLUGIN_BUNDLE_NAME, '0.6.0-alpha.2', {})
  })

  it('extracts readable failure reasons from ChangeResult and remote errors', async () => {
    const updater = createHostPluginUpdater({
      remote: {
        pluginManager: {
          listBundles: vi.fn(),
          updateBundle: vi.fn(async () => ({
            ok: true,
            value: {
              result: {
                application: 'failed',
                error: { code: 'operation-error', diagnostic: 'registry unreachable' },
              },
            },
          })),
        },
      },
    })
    expect(await updater.update('0.5.7')).toEqual({ ok: false, error: 'registry unreachable' })
  })
})

describe('UpdateBadge', () => {
  const sampleUpdate: UpdateCheckPayload = {
    currentVersion: '0.5.6',
    currentChannel: 'latest',
    candidateVersion: '0.5.7',
    targetChannel: 'latest',
    checkedAt: 1_000,
  }

  it('renders nothing when no candidate version is available or check fails silently', async () => {
    const { container, rerender } = render(
      <UpdateBadge
        t={tZh}
        checkUpdate={async () => ({
          currentVersion: '0.5.6',
          currentChannel: 'latest',
          candidateVersion: null,
          targetChannel: null,
          checkedAt: 1_000,
        })}
      />,
    )
    await waitFor(() => expect(container.firstChild).toBeNull())

    rerender(<UpdateBadge t={tZh} checkUpdate={async () => null} />)
    await waitFor(() => expect(container.firstChild).toBeNull())
  })

  it('completes two-step confirmation flow and supports blur/Escape/cancel dismissal', async () => {
    let resolveUpdate!: (outcome: PluginUpdateOutcome) => void
    const updater: PluginUpdater = {
      probe: vi.fn(async () => ({ canSelfUpdate: true })),
      update: vi.fn(() => new Promise<PluginUpdateOutcome>(resolve => { resolveUpdate = resolve })),
    }

    render(<UpdateBadge t={tEn} updater={updater} checkUpdate={async () => sampleUpdate} />)

    const idleBtn = await screen.findByRole('button', { name: 'v0.5.7 available' })

    // 1st click -> confirm state
    fireEvent.click(idleBtn)
    expect(screen.getByRole('button', { name: 'Confirm update to v0.5.7' })).toBeTruthy()
    expect(updater.update).not.toHaveBeenCalled()

    // Escape cancels back to idle
    fireEvent.keyDown(screen.getByRole('button', { name: 'Confirm update to v0.5.7' }), { key: 'Escape' })
    expect(screen.getByRole('button', { name: 'v0.5.7 available' })).toBeTruthy()

    // Blur outside cancels back to idle
    fireEvent.click(screen.getByRole('button', { name: 'v0.5.7 available' }))
    const confirmBtn = screen.getByRole('button', { name: 'Confirm update to v0.5.7' })
    fireEvent.blur(confirmBtn, { relatedTarget: document.body })
    expect(screen.getByRole('button', { name: 'v0.5.7 available' })).toBeTruthy()

    // Cancel button cancels back to idle
    fireEvent.click(screen.getByRole('button', { name: 'v0.5.7 available' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel update' }))
    expect(screen.getByRole('button', { name: 'v0.5.7 available' })).toBeTruthy()

    // 1st click -> confirm, 2nd click -> updating
    fireEvent.click(screen.getByRole('button', { name: 'v0.5.7 available' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm update to v0.5.7' }))
    expect(updater.update).toHaveBeenCalledTimes(1)
    expect(updater.update).toHaveBeenCalledWith('0.5.7')
    expect(screen.getByRole('button', { name: 'Updating to v0.5.7…' })).toBeTruthy()

    // Settle as applied
    await act(async () => {
      resolveUpdate({ ok: true, restartRequired: false })
    })
    expect(screen.getByRole('status').textContent).toBe('Updated to v0.5.7 — reload page to apply')
  })

  it('settles hung updateBundle after 3-minute timeout and allows retry', async () => {
    vi.useFakeTimers()
    let callCount = 0
    const updater: PluginUpdater = {
      probe: vi.fn(async () => ({ canSelfUpdate: true })),
      update: vi.fn(() => {
        callCount += 1
        if (callCount === 1) {
          // Simulates hung promise when host reloads/restarts mid-update.
          return new Promise<PluginUpdateOutcome>(() => {})
        }
        return Promise.resolve({ ok: true, restartRequired: true })
      }),
    }

    render(<UpdateBadge t={tZh} updater={updater} checkUpdate={async () => sampleUpdate} />)

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    fireEvent.click(screen.getByRole('button', { name: '有新版 v0.5.7' }))
    fireEvent.click(screen.getByRole('button', { name: '确认更新至 v0.5.7' }))
    expect(screen.getByRole('button', { name: '正在更新至 v0.5.7…' })).toBeTruthy()

    // Advance 3 minutes -> timeout fallback settles to readable error.
    await act(async () => {
      vi.advanceTimersByTime(UPDATE_TIMEOUT_MS)
    })
    const retryBtn = screen.getByRole('button', { name: '更新失败：宿主未响应 · 点击重试' })
    expect(retryBtn).toBeTruthy()

    // Retry succeeds with restart-required copy.
    await act(async () => {
      fireEvent.click(retryBtn)
      await Promise.resolve()
    })
    expect(screen.getByRole('status').textContent).toBe('已更新至 v0.5.7，请重启 DSH 生效')
  })

  it('annotates alpha-to-stable graduation in badge label and HoverHint', async () => {
    const updater: PluginUpdater = {
      probe: vi.fn(async () => ({ canSelfUpdate: true })),
      update: vi.fn(async () => ({ ok: true, restartRequired: false })),
    }
    const graduation: UpdateCheckPayload = {
      currentVersion: '0.5.0-alpha.3',
      currentChannel: 'alpha',
      candidateVersion: '0.5.0',
      targetChannel: 'latest',
      checkedAt: 1_000,
    }

    render(<UpdateBadge t={tZh} updater={updater} checkUpdate={async () => graduation} />)
    const btn = await screen.findByRole('button', { name: '正式版 v0.5.0' })
    fireEvent.mouseEnter(btn)
    expect(screen.getByRole('tooltip').textContent).toBe('当前为 alpha 预览版 v0.5.0-alpha.3，将升级至正式版 v0.5.0')
  })

  it('degrades to read-only Plugins-page hint when host lacks API or install source is local', async () => {
    const localUpdater: PluginUpdater = {
      probe: vi.fn(async () => ({ canSelfUpdate: false, reason: 'non-registry-source' })),
      update: vi.fn(),
    }

    const { rerender } = render(
      <UpdateBadge t={tZh} updater={localUpdater} checkUpdate={async () => sampleUpdate} />,
    )
    const status = await screen.findByRole('status')
    expect(status.textContent).toBe('v0.5.7 · 请在插件页更新')
    expect(screen.queryByRole('button')).toBeNull()

    fireEvent.mouseEnter(status)
    expect(screen.getByRole('tooltip').textContent).toContain('本地路径或非 registry 安装')

    // Host without updater at all also degrades cleanly.
    rerender(<UpdateBadge t={tEn} checkUpdate={async () => sampleUpdate} />)
    const enStatus = await screen.findByRole('status')
    expect(enStatus.textContent).toBe('v0.5.7 · Update in Plugins')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('re-checks immediately when updateChannelChanged event is dispatched', async () => {
    const updater: PluginUpdater = {
      probe: vi.fn(async () => ({ canSelfUpdate: true })),
      update: vi.fn(),
    }
    let currentPayload: UpdateCheckPayload = {
      currentVersion: '0.5.6',
      currentChannel: 'latest',
      candidateVersion: null,
      targetChannel: null,
      checkedAt: 1_000,
    }
    const checkUpdate = vi.fn(async () => currentPayload)

    render(<UpdateBadge t={tZh} updater={updater} checkUpdate={checkUpdate} />)
    await waitFor(() => expect(checkUpdate).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('button')).toBeNull()

    currentPayload = {
      currentVersion: '0.5.6',
      currentChannel: 'latest',
      candidateVersion: '0.6.0-alpha.1',
      targetChannel: 'alpha',
      checkedAt: 2_000,
    }
    act(() => { updateChannelChanged() })
    expect(await screen.findByRole('button', { name: '有新版 v0.6.0-alpha.1' })).toBeTruthy()
    expect(checkUpdate).toHaveBeenCalledTimes(2)
  })
})
