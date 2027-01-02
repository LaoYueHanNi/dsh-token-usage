// @vitest-environment jsdom
/**
 * Token-usage plugin-configuration card tests: the staged form over a fake
 * settings scope (seed, edit, clear, discard, save landing and failing,
 * scope-change republication — for both the data directory and the region
 * pick) and the card component's rendering contract (unavailable renders
 * nothing, disclosure, read-only notice, unsaved badge, save-button gating,
 * migration progress locking). A staged directory save is vetted through the
 * guard route first: these tests stub global fetch with its verdict JSON, so
 * a mid-conversation refusal lands before any write while an unreachable guard
 * defers to the write's own read-back.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { SettingsScope, SettingsScopeSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { CardState, CardStore, SectionValue } from '../src/client/card-form.ts'
import { CardForm } from '../src/client/card-form.ts'
import { TokenUsageCard, type TokenUsageCardProps } from '../src/client/TokenUsageCard.tsx'
import { clearUsageViewCache, getUsageViewCache, setUsageViewCache } from '../src/client/usage-view-cache.ts'
import { zh } from '../src/client/locales.ts'
import { PRICING_SYNC_PATH, STATS_PATH, encodeStatsQuery, type UsageSummary } from '../src/wire.ts'

// The chevron icon is decoration; stubbing it keeps the katex css inside the
// primitives package out of the node test environment.
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  IconChevronDownOutlineMedium: (props: { className?: string }) => <span className={props.className} />,
  Switch: ({ checked, onChange, label, disabled }: {
    checked: boolean
    onChange: (next: boolean) => void
    label: string
    disabled?: boolean
  }) => (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => { onChange(!checked) }}
    />
  ),
}))

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) { this.open = true }
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
    this.open = false
    this.dispatchEvent(new Event('close'))
  }
})

/** zh-bound translate stub over this plugin's dictionary. */
const t = ((key: string): string => (zh as Record<string, string>)[key] ?? key) as TranslateNS<'token-usage'>

const tWithVars = ((key: string, params?: Record<string, unknown>): string => {
  const text = (zh as Record<string, string>)[key] ?? key
  return params === undefined ? text : text.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? ''))
}) as TranslateNS<'token-usage'>

/**
 * Minimal fake of the bound settings scope: a replaceable snapshot plus the
 * set/unset writes the form performs, recorded for assertions.
 */
class FakeScope {
  private listeners = new Set<() => void>()
  public readonly set = vi.fn(async (field: string, value: unknown) => {
    // The Host resolves the stored user layer into the section: mirror that
    // so the form's read-back judges acceptance the way it does over the wire.
    this.update((draft) => {
      draft.user = { ...draft.user, [field]: value }
      draft.value = { ...draft.value, [field]: value }
    })
  })
  public readonly unset = vi.fn(async (field: string) => {
    this.update((draft) => {
      if (draft.user === undefined) return
      const { [field]: _removed, ...rest } = draft.user
      draft.user = Object.keys(rest).length > 0 ? rest : undefined
      // Cleared back to the composition layer, which carries nothing here.
      const { [field]: _cleared, ...restValue } = draft.value ?? {}
      draft.value = Object.keys(restValue).length > 0 ? restValue : {}
    })
  })
  constructor(private snapshot: SettingsScopeSnapshot<SectionValue>) {}
  getSnapshot(): SettingsScopeSnapshot<SectionValue> {
    return this.snapshot
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  /** Test seam: replace the whole snapshot as a Host read would. */
  publish(snapshot: SettingsScopeSnapshot<SectionValue>): void {
    this.snapshot = snapshot
    for (const listener of this.listeners) listener()
  }
  private update(mutate: (draft: SettingsScopeSnapshot<SectionValue>) => void): void {
    const next = { ...this.snapshot, user: this.snapshot.user === undefined ? undefined : { ...this.snapshot.user } }
    mutate(next)
    this.publish(next)
  }
}

/** A ready snapshot with the given resolved/user layers. */
function ready(layers: { value?: SectionValue; user?: SectionValue }): SettingsScopeSnapshot<SectionValue> {
  return {
    status: 'ready',
    writable: true,
    value: layers.value ?? {},
    base: {},
    user: layers.user,
    revision: 1,
    mode: 'host',
  }
}

/** The form plus a synchronous snapshot reader over its bound store. */
function formOf(scope: FakeScope): { form: CardForm; read(): CardState } {
  const form = new CardForm(scope as unknown as SettingsScope<SectionValue>)
  const store = form.bind()
  return { form, read: () => store.getSnapshot() }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('CardForm', () => {
  it('seeds from the resolved value and reports no override without a user entry', () => {
    const { read } = formOf(new FakeScope(ready({ value: { pricingRegion: 'overseas' } })))
    expect(read()).toMatchObject({
      available: true,
      writable: true,
      dirty: false,
      fields: { pricingRegion: 'overseas' },
      overridden: { pricingRegion: false },
    })
  })

  it('marks a field overridden from user-layer key presence, not value equality', () => {
    const { read } = formOf(new FakeScope(ready({ value: { pricingRegion: 'overseas' }, user: { pricingRegion: 'overseas' } })))
    expect(read().overridden.pricingRegion).toBe(true)
  })

  it('stages an edit as dirty and previews the override badge', () => {
    const { form, read } = formOf(new FakeScope(ready({})))
    form.actions().editField('pricingRegion', 'overseas')
    expect(read()).toMatchObject({ dirty: true, fields: { pricingRegion: 'overseas' } })
    expect(read().overridden.pricingRegion).toBe(true)
  })

  it('saves a non-empty draft by setting the field and clears the draft on landing', async () => {
    const scope = new FakeScope(ready({}))
    const { form, read } = formOf(scope)
    form.actions().editField('pricingRegion', 'overseas')
    form.actions().save()
    await vi.waitFor(() => {
      expect(scope.set).toHaveBeenCalledWith('pricingRegion', 'overseas')
      expect(read()).toMatchObject({
        dirty: false,
        failed: false,
        fields: { pricingRegion: 'overseas' },
        overridden: { pricingRegion: true },
      })
    })
  })

  it('saves an empty draft by unsetting the field', async () => {
    const scope = new FakeScope(ready({ value: { pricingRegion: 'overseas' }, user: { pricingRegion: 'overseas' } }))
    const { form } = formOf(scope)
    form.actions().clearField('pricingRegion')
    form.actions().save()
    await vi.waitFor(() => { expect(scope.unset).toHaveBeenCalledWith('pricingRegion') })
  })

  it('keeps the draft and flags failure when the write does not land', async () => {
    const scope = new FakeScope(ready({}))
    // The write refuses: the user layer never gains the field.
    scope.set.mockImplementation(async () => {})
    const { form, read } = formOf(scope)
    form.actions().editField('pricingRegion', 'overseas')
    form.actions().save()
    await vi.waitFor(() => {
      expect(read()).toMatchObject({ failed: true, dirty: true, fields: { pricingRegion: 'overseas' } })
    })
  })

  it('refuses a directory save up front while conversations run, without writing', async () => {
    // The guard route answers a veto before anything writes: the save stops at
    // the notice, the drafts stay staged for the retry.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ blocked: true, interactingSessions: 2 }))))
    const scope = new FakeScope(ready({}))
    const { form, read } = formOf(scope)
    form.actions().editField('path', 'D:/elsewhere')
    form.actions().save()
    await vi.waitFor(() => {
      expect(read()).toMatchObject({ failed: true, refusal: { kind: 'sessions-interacting', interactingSessions: 2 } })
    })
    expect(scope.set).not.toHaveBeenCalled()
    expect(read()).toMatchObject({ dirty: true, fields: { path: 'D:/elsewhere' } })
    form.actions().editField('path', 'D:/elsewhere2')
    expect(read().refusal).toBeUndefined()
  })

  it('names the veto when the write silently does not land', async () => {
    // The pre-check passed but a conversation started mid-save: the validator
    // refused the write, the scope recovered silently, and the post-write
    // guard re-check still names the refusal.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ blocked: true, interactingSessions: 2 }))))
    const scope = new FakeScope(ready({}))
    scope.set.mockImplementation(async () => {})
    const { form, read } = formOf(scope)
    form.actions().editField('path', 'D:/elsewhere')
    form.actions().save()
    await vi.waitFor(() => {
      expect(read()).toMatchObject({ failed: true, refusal: { kind: 'sessions-interacting', interactingSessions: 2 } })
    })
  })

  it('proceeds to the write when the guard route is unreachable', async () => {
    // A transport failure stays advisory: the save writes and its read-back
    // alone judges acceptance.
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('guard route unreachable') }))
    const scope = new FakeScope(ready({}))
    const { form, read } = formOf(scope)
    form.actions().editField('path', 'D:/data')
    form.actions().save()
    await vi.waitFor(() => {
      expect(scope.set).toHaveBeenCalledWith('path', 'D:/data')
      expect(read()).toMatchObject({ dirty: false, failed: false })
    })
  })

  it('discards a staged edit back to the effective value', () => {
    const { form, read } = formOf(new FakeScope(ready({ value: { pricingRegion: 'domestic' } })))
    form.actions().editField('pricingRegion', 'overseas')
    form.actions().discard()
    expect(read()).toMatchObject({ dirty: false, fields: { pricingRegion: 'domestic' } })
  })

  it('republishes when the scope changes underneath', () => {
    const scope = new FakeScope(ready({}))
    const { read } = formOf(scope)
    scope.publish(ready({ value: { pricingRegion: 'overseas' } }))
    expect(read().fields.pricingRegion).toBe('overseas')
  })

  it('seeds the data directory from the resolved value without an override', () => {
    const { read } = formOf(new FakeScope(ready({ value: { path: 'D:/data' } })))
    expect(read()).toMatchObject({
      fields: { path: 'D:/data', pricingRegion: '' },
      overridden: { path: false, pricingRegion: false },
    })
  })

  it('stages and saves a data-directory edit, clearing the draft on landing', async () => {
    const scope = new FakeScope(ready({}))
    const { form, read } = formOf(scope)
    form.actions().editField('path', 'D:/data')
    expect(read()).toMatchObject({ dirty: true, fields: { path: 'D:/data' }, overridden: { path: true } })
    form.actions().save()
    await vi.waitFor(() => {
      expect(scope.set).toHaveBeenCalledWith('path', 'D:/data')
      expect(read()).toMatchObject({ dirty: false, failed: false, fields: { path: 'D:/data' } })
    })
  })

  it('saves an empty data-directory draft by unsetting the field', async () => {
    const scope = new FakeScope(ready({ value: { path: 'D:/data' }, user: { path: 'D:/data' } }))
    const { form } = formOf(scope)
    form.actions().clearField('path')
    form.actions().save()
    await vi.waitFor(() => { expect(scope.unset).toHaveBeenCalledWith('path') })
  })

  it('carries both fields through one staged save', async () => {
    const scope = new FakeScope(ready({}))
    const { form, read } = formOf(scope)
    form.actions().editField('path', 'D:/data')
    form.actions().editField('pricingRegion', 'overseas')
    form.actions().save()
    await vi.waitFor(() => {
      expect(scope.set).toHaveBeenCalledWith('path', 'D:/data')
      expect(scope.set).toHaveBeenCalledWith('pricingRegion', 'overseas')
      expect(read()).toMatchObject({ dirty: false, fields: { path: 'D:/data', pricingRegion: 'overseas' } })
    })
  })

  it('stages, saves as a number, and unsets requestPoolLimit when cleared', async () => {
    const scope = new FakeScope(ready({ value: { requestPoolLimit: 50 }, user: { requestPoolLimit: 50 } }))
    const { form, read } = formOf(scope)
    expect(read()).toMatchObject({
      dirty: false,
      requestPoolLimitText: '50',
      requestPoolLimitOverridden: true,
      requestPoolLimitInvalid: false,
    })

    form.actions().editRequestPoolLimit('100')
    expect(read()).toMatchObject({ dirty: true, textDirty: false, requestPoolLimitText: '100', requestPoolLimitInvalid: false })
    form.actions().save()
    await vi.waitFor(() => {
      expect(scope.set).toHaveBeenCalledWith('requestPoolLimit', 100)
      expect(read()).toMatchObject({ dirty: false, failed: false, requestPoolLimitText: '100', requestPoolLimitOverridden: true })
    })

    form.actions().editRequestPoolLimit('')
    expect(read()).toMatchObject({ dirty: true, requestPoolLimitOverridden: false })
    form.actions().save()
    await vi.waitFor(() => {
      expect(scope.unset).toHaveBeenCalledWith('requestPoolLimit')
      expect(read()).toMatchObject({ dirty: false, requestPoolLimitText: '', requestPoolLimitOverridden: false })
    })
  })

  it('flags invalid requestPoolLimit drafts and blocks saving them', async () => {
    const scope = new FakeScope(ready({}))
    const { form, read } = formOf(scope)
    for (const bad of ['0', '1001', '12.5', 'abc']) {
      form.actions().editRequestPoolLimit(bad)
      expect(read()).toMatchObject({ dirty: true, requestPoolLimitInvalid: true })
      form.actions().save()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(scope.set).not.toHaveBeenCalled()
      expect(read().failed).toBe(true)
    }
    form.actions().discard()
    expect(read()).toMatchObject({ dirty: false, failed: false, requestPoolLimitText: '', requestPoolLimitInvalid: false })
  })

  it('reports no migration while the endpoint stays quiet', () => {
    const { read } = formOf(new FakeScope(ready({})))
    expect(read().migration).toBeUndefined()
  })
})

describe('TokenUsageCard', () => {
  /**
   * Props stub: locale copy plus the form face over a fake scope. The picker
   * seat defaults to a cancelling dialog; the browse tests override it.
   */
  function propsOf(
    scope: FakeScope,
    pickDirectory: () => Promise<string | null> = async () => null,
    translate: TranslateNS<'token-usage'> = t,
  ): TokenUsageCardProps {
    const form = new CardForm(scope as unknown as SettingsScope<SectionValue>)
    const store = form.bind()
    const actions = form.actions()
    // Test stub of the renderer-bound selector seat: subscribes the component
    // to the store so a form action re-renders, as useSyncExternalStore would.
    function useSnapshot(select: (state: CardState) => CardState): CardState {
      const [state, setState] = useState(store.getSnapshot())
      useEffect(() => store.subscribe(() => { setState(store.getSnapshot()) }), [])
      return select(state)
    }
    return {
      t: translate,
      useTokenUsageCard: useSnapshot,
      editField: actions.editField,
      editPinned: actions.editPinned,
      editSidebarEntryMode: actions.editSidebarEntryMode,
      editSettingsSection: actions.editSettingsSection,
      editContextHealth: actions.editContextHealth,
      editAgentTool: actions.editAgentTool,
      editRequestPoolLimit: actions.editRequestPoolLimit,
      editBudgetLimit: actions.editBudgetLimit,
      editBudgetWarnPct: actions.editBudgetWarnPct,
      editBudgetHardBlock: actions.editBudgetHardBlock,
      saveExcludedCostProviders: actions.saveExcludedCostProviders,
      saveProviderCostMultipliers: actions.saveProviderCostMultipliers,
      saveProviderCostSettings: actions.saveProviderCostSettings,
      saveProviderBudgets: actions.saveProviderBudgets,
      saveBudget: actions.saveBudget,
      clearField: actions.clearField,
      save: actions.save,
      discard: actions.discard,
      pickDirectory,
    } as unknown as TokenUsageCardProps
  }

  it('renders nothing while the namespace is unavailable', () => {
    const scope = new FakeScope({ status: 'unavailable', writable: false, value: undefined, base: undefined, user: undefined, revision: undefined, mode: 'host' })
    const { container } = render(<TokenUsageCard {...propsOf(scope)} />)
    expect(container.firstElementChild).toBeNull()
  })

  it('renders flat section headers without an outer collapsible card header', () => {
    const scope = new FakeScope(ready({}))
    render(<TokenUsageCard {...propsOf(scope)} view="page" />)
    expect(screen.queryByRole('button', { name: /展开|折叠/ })).toBeNull()
    expect(screen.getByText('基础与定价')).not.toBeNull()
    expect(screen.getByText('工具与数据')).not.toBeNull()
  })

  it('renders the region control directly on the page', () => {
    const scope = new FakeScope(ready({ value: { pricingRegion: 'overseas' } }))
    render(<TokenUsageCard {...propsOf(scope)} view="page" />)
    expect(screen.getByLabelText('定价区域').textContent).toBe(t('card.region.overseas'))
  })

  it('renders the data-directory control seeded from the resolved value', () => {
    const scope = new FakeScope(ready({ value: { path: 'D:/data' } }))
    render(<TokenUsageCard {...propsOf(scope)} view="page" />)
    expect((screen.getByLabelText('数据目录') as HTMLInputElement).value).toBe('D:/data')
  })

  it('shows the unsaved badge in the footer once edited', () => {
    const scope = new FakeScope(ready({}))
    render(<TokenUsageCard {...propsOf(scope)} view="page" />)
    expect(screen.queryByText('未保存')).toBeNull()
    fireEvent.click(screen.getByLabelText('定价区域'))
    fireEvent.click(screen.getByRole('option', { name: t('card.region.overseas') }))
    expect(screen.getByText('未保存')).not.toBeNull()
  })

  it('disables the control and shows the notice when the document is read-only', () => {
    const scope = new FakeScope({ ...ready({}), writable: false })
    render(<TokenUsageCard {...propsOf(scope)} view="page" />)
    expect((screen.getByLabelText('定价区域') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText('设置文档当前为只读，本次无法修改。')).not.toBeNull()
  })

  it('gates the save button on dirtiness', () => {
    const scope = new FakeScope(ready({}))
    render(<TokenUsageCard {...propsOf(scope)} view="page" />)
    const save = screen.getByRole('button', { name: '保存' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    fireEvent.click(screen.getByLabelText('定价区域'))
    fireEvent.click(screen.getByRole('option', { name: t('card.region.overseas') }))
    expect(save.disabled).toBe(false)
  })

  it('syncs once per click, shows the result and refreshes pricing consumers', async () => {
    let finish!: (response: Response) => void
    const fetch = vi.fn((input: RequestInfo | URL) => String(input) === PRICING_SYNC_PATH
      ? new Promise<Response>(resolve => { finish = resolve }) : Promise.resolve(Response.json(null)))
    vi.stubGlobal('fetch', fetch)
    const refreshed = vi.fn()
    window.addEventListener('token-usage:pricing-table-changed', refreshed)
    try {
      render(<TokenUsageCard {...propsOf(new FakeScope(ready({})))} view="page" />)
      const button = screen.getByRole('button', { name: '同步定价表' })
      fireEvent.click(button); fireEvent.click(button)
      expect(fetch.mock.calls.filter(call => String(call[0]) === PRICING_SYNC_PATH)).toHaveLength(1)
      expect(fetch).toHaveBeenCalledWith(PRICING_SYNC_PATH, { method: 'POST', cache: 'no-store' })
      expect((screen.getByRole('button', { name: '同步中…' }) as HTMLButtonElement).disabled).toBe(true)
      finish(Response.json({ version: 12, updatedAt: 1, models: 3, aliasPatterns: 1, usdExchangeRate: 7 }))
      await screen.findByText(t('card.pricingSync.done'))
      expect(refreshed).toHaveBeenCalledTimes(1)
      expect((button as HTMLButtonElement).disabled).toBe(false)
    } finally { window.removeEventListener('token-usage:pricing-table-changed', refreshed) }
  })

  it.each(['http', 'network', 'invalid-response'])('reports %s sync failures and allows retry', async (failure) => {
    const fetch = vi.fn(async () => {
      if (failure === 'network') throw new Error('offline')
      return failure === 'http' ? Response.json({ error: 'sync-failed' }, { status: 502 }) : Response.json({})
    })
    vi.stubGlobal('fetch', fetch)
    render(<TokenUsageCard {...propsOf(new FakeScope(ready({})))} view="page" />)
    fireEvent.click(screen.getByRole('button', { name: '同步定价表' }))
    expect((await screen.findByRole('alert')).textContent).toBe(t('card.pricingSync.failed'))
    expect((screen.getByRole('button', { name: '同步定价表' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('requires saving or discarding edits before syncing the displayed region', () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    render(<TokenUsageCard {...propsOf(new FakeScope(ready({})))} view="page" />)
    fireEvent.click(screen.getByLabelText('定价区域'))
    fireEvent.click(screen.getByRole('option', { name: t('card.region.overseas') }))
    const button = screen.getByRole('button', { name: '同步定价表' }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    fireEvent.click(button)
    expect(fetch.mock.calls.some(call => call[0] === PRICING_SYNC_PATH)).toBe(false)
    expect(screen.getByText(t('card.pricingSync.unsaved'))).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '放弃' }))
    expect(button.disabled).toBe(false)
  })

  it('does not let the staged sidebar-entry selection block a pricing sync', () => {
    const fetch = vi.fn(async () => Response.json({ version: 12, updatedAt: 1, models: 3, aliasPatterns: 1, usdExchangeRate: 7 }))
    vi.stubGlobal('fetch', fetch)
    render(<TokenUsageCard {...propsOf(new FakeScope(ready({})))} view="page" />)
    // Switching the sidebar entry mode stages an unsaved edit (the badge shows),
    // but it has no say over the pricing source: the sync button stays usable.
    fireEvent.click(screen.getByRole('button', { name: '侧边栏入口' }))
    fireEvent.click(screen.getByRole('option', { name: '底部常驻迷你摘要' }))
    expect(screen.getByText(t('card.unsaved'))).not.toBeNull()
    const button = screen.getByRole('button', { name: '同步定价表' }) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    fireEvent.click(button)
    expect(fetch.mock.calls.some(call => call[0] === PRICING_SYNC_PATH)).toBe(true)
  })

  it('stages the settings-section toggle without blocking a pricing sync', () => {
    const fetch = vi.fn(async () => Response.json({ version: 12, updatedAt: 1, models: 3, aliasPatterns: 1, usdExchangeRate: 7 }))
    vi.stubGlobal('fetch', fetch)
    render(<TokenUsageCard {...propsOf(new FakeScope(ready({})))} view="page" />)
    const toggle = screen.getByRole('switch', { name: '在设置中显示 Token 用量' })
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(screen.getByText(t('card.unsaved'))).not.toBeNull()
    const button = screen.getByRole('button', { name: '同步定价表' }) as HTMLButtonElement
    expect(button.disabled).toBe(false)
  })

  it('shows the migration progress line and locks the controls while a move runs', () => {
    const scope = new FakeScope(ready({ value: { path: 'D:/data' } }))
    // Override the selector seat to inject an in-flight migration view.
    const base = propsOf(scope)
    const withMigration = {
      ...base,
      useTokenUsageCard: (select: (state: CardState) => CardState) => select({ ...base.useTokenUsageCard((s: CardState) => s), migration: { done: 3, total: 5, phase: 'copying' as const } }),
    } as unknown as TokenUsageCardProps
    render(<TokenUsageCard {...withMigration} view="page" />)
    expect(screen.getByText('正在复制数据 3/5 个文件…')).not.toBeNull()
    expect((screen.getByLabelText('数据目录') as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByLabelText('定价区域') as HTMLSelectElement).disabled).toBe(true)
    const save = screen.getByRole('button', { name: '保存' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    expect((screen.getByRole('button', { name: '同步定价表' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('names the mid-conversation veto on the failure line', () => {
    const scope = new FakeScope(ready({}))
    // Override the selector seat to inject a refused-save state.
    const base = propsOf(scope)
    const refused = {
      ...base,
      useTokenUsageCard: (select: (state: CardState) => CardState) => select({ ...base.useTokenUsageCard((s: CardState) => s), failed: true, refusal: { kind: 'sessions-interacting' as const, interactingSessions: 2 } }),
    } as unknown as TokenUsageCardProps
    render(<TokenUsageCard {...refused} view="page" />)
    expect(screen.getByText('有会话正在进行对话，无法保存目录修改；请等待对话结束（当前 2 个）。')).not.toBeNull()
  })

  it('shows the directory hint in a HoverHint badge rather than inline below the field, even when overridden', () => {
    const scope = new FakeScope(ready({ value: { path: 'D:/data' }, user: { path: 'D:/data' } }))
    render(<TokenUsageCard {...propsOf(scope)} view="page" />)
    expect(screen.queryByText('留空使用默认位置（~/.dsh/token-usage）。')).toBeNull()
    const pathLabel = screen.getByText('数据目录')
    const badge = pathLabel.parentElement?.querySelector('[role="note"]')
    expect(badge).not.toBeNull()
    fireEvent.mouseEnter(badge!)
    expect(screen.getByRole('tooltip').textContent).toBe('留空使用默认位置（~/.dsh/token-usage）。')
    fireEvent.mouseLeave(badge!)
    expect(screen.queryByRole('tooltip')).toBeNull()
    // The directory row carries no override badge (that badge belongs to the
    // region row, unset here).
    expect(screen.queryByText('已覆盖默认值')).toBeNull()
  })

  it('omits self-explanatory hints and prevents question-mark clicks from toggling checkboxes', () => {
    const scope = new FakeScope(ready({ contextHealthSubcomponentAvailable: true, contextHealthEnabled: false }))
    render(<TokenUsageCard {...propsOf(scope)} view="page" />)
    expect(screen.queryByText(/固定为左侧边栏的一行/)).toBeNull()
    expect(screen.queryByText(/关闭后隐藏设置内的该扩展页/)).toBeNull()

    const contextHealthSwitch = screen.getByRole('switch', { name: '上下文体检' })
    expect(contextHealthSwitch.getAttribute('aria-checked')).toBe('false')
    const hintText = '开启后的能力范围（更改随「保存」生效）：\n  1. 启用单会话「用量」页的上下文健康分析\n  2. 启用「用量分析 → 上下文体检」全局复盘\n  3. 在对话结算及全量扫描时计算上下文健康指标'
    const labelText = screen.getByText('上下文体检')
    const badge = labelText.parentElement?.querySelector('[role="note"]')
    expect(badge).not.toBeNull()
    fireEvent.click(badge!)
    expect(contextHealthSwitch.getAttribute('aria-checked')).toBe('false')
    fireEvent.mouseEnter(badge!)
    expect(screen.getByRole('tooltip').textContent).toBe(hintText)
  })

  it('stages the picked directory into the input as a dirty draft', async () => {
    const scope = new FakeScope(ready({}))
    const pickDirectory = vi.fn(async () => 'D:/picked/usage')
    render(<TokenUsageCard {...propsOf(scope, pickDirectory)} view="page" />)
    fireEvent.click(screen.getByRole('button', { name: '浏览…' }))
    await vi.waitFor(() => {
      expect((screen.getByLabelText('数据目录') as HTMLInputElement).value).toBe('D:/picked/usage')
    })
    // The pick is staged, not saved: the badge says so until 保存 commits it.
    expect(screen.getByText('未保存')).not.toBeNull()
    expect(pickDirectory).toHaveBeenCalledTimes(1)
  })

  it('leaves the draft untouched when the dialog is dismissed', async () => {
    const scope = new FakeScope(ready({ value: { path: 'D:/current' } }))
    const pickDirectory = vi.fn(async () => null)
    render(<TokenUsageCard {...propsOf(scope, pickDirectory)} view="page" />)
    fireEvent.click(screen.getByRole('button', { name: '浏览…' }))
    await vi.waitFor(() => {
      expect(pickDirectory).toHaveBeenCalledTimes(1)
      expect((screen.getByRole('button', { name: '浏览…' }) as HTMLButtonElement).disabled).toBe(false)
    })
    expect((screen.getByLabelText('数据目录') as HTMLInputElement).value).toBe('D:/current')
    expect(screen.queryByText('未保存')).toBeNull()
  })

  it('keeps the draft when the picker fails', async () => {
    const scope = new FakeScope(ready({}))
    const pickDirectory = vi.fn(async () => { throw new Error('picker unavailable') })
    render(<TokenUsageCard {...propsOf(scope, pickDirectory)} view="page" />)
    fireEvent.click(screen.getByRole('button', { name: '浏览…' }))
    await vi.waitFor(() => {
      expect(pickDirectory).toHaveBeenCalledTimes(1)
      expect((screen.getByRole('button', { name: '浏览…' }) as HTMLButtonElement).disabled).toBe(false)
    })
    expect((screen.getByLabelText('数据目录') as HTMLInputElement).value).toBe('')
    expect(screen.queryByText('未保存')).toBeNull()
  })

  it('renders only the summary description when view is summary', () => {
    const scope = new FakeScope(ready({}))
    const props = { ...propsOf(scope), view: 'summary' as const }
    render(<TokenUsageCard {...props} />)
    expect(screen.getByText('数据目录与定价数据源')).not.toBeNull()
    expect(screen.queryByRole('button', { name: /展开|折叠/ })).toBeNull()
    expect(screen.queryByLabelText('数据目录')).toBeNull()
  })

  it('renders directly without a collapsible header when view is page under plugins.bundle.config', () => {
    const scope = new FakeScope(ready({ value: { path: 'D:/custom/path' } }))
    const props = { ...propsOf(scope), view: 'page' as const }
    render(<TokenUsageCard {...props} />)
    // Directly visible without manual expansion or collapsible chrome
    const input = screen.getByLabelText('数据目录') as HTMLInputElement
    expect(input.value).toBe('D:/custom/path')
    expect(screen.queryByRole('button', { name: /展开|折叠/ })).toBeNull()
  })

  it('discards staged edits automatically when unmounted', () => {
    const scope = new FakeScope(ready({}))
    const discard = vi.fn()
    const props = { ...propsOf(scope), discard, view: 'page' as const }
    const { unmount } = render(<TokenUsageCard {...props} />)
    expect(discard).not.toHaveBeenCalled()
    unmount()
    expect(discard).toHaveBeenCalledTimes(1)
  })

  it('edits requestPoolLimit without blocking pricing sync and gates save on invalid values', () => {
    const fetch = vi.fn(async () => Response.json({ version: 12, updatedAt: 1, models: 3, aliasPatterns: 1, usdExchangeRate: 7 }))
    vi.stubGlobal('fetch', fetch)
    render(<TokenUsageCard {...propsOf(new FakeScope(ready({})))} view="page" />)

    const input = screen.getByLabelText('实时请求保留条数') as HTMLInputElement
    expect(input.value).toBe('')
    expect(input.placeholder).toBe('20')

    fireEvent.change(input, { target: { value: '80' } })
    expect(screen.getByText(t('card.unsaved'))).not.toBeNull()
    expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByRole('button', { name: '同步定价表' }) as HTMLButtonElement).disabled).toBe(false)

    fireEvent.change(input, { target: { value: '0' } })
    expect((screen.getByRole('alert')).textContent).toBe(t('card.requestPoolLimit.invalid'))
    expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(true)
    const discard = screen.getByRole('button', { name: '放弃' }) as HTMLButtonElement
    expect(discard.disabled).toBe(false)
    fireEvent.click(discard)
    expect(input.value).toBe('')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('defaults contextHealthEnabled (Beta) to false, renders Beta badge, and stages/saves without blocking pricing sync', async () => {
    const fetch = vi.fn(async () => Response.json({ version: 12, updatedAt: 1, models: 3, aliasPatterns: 1, usdExchangeRate: 7 }))
    vi.stubGlobal('fetch', fetch)
    const scope = new FakeScope(ready({}))
    render(<TokenUsageCard {...propsOf(scope)} view="page" />)

    const toggle = screen.getByRole('switch', { name: /上下文体检/ })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(screen.getByText('Beta')).not.toBeNull()
    expect(screen.getByText(/在上下文体检或压缩中遇到问题/)).not.toBeNull()
    expect(screen.getByRole('link', { name: t('card.contextHealthSection.previewIssue') }).getAttribute('href'))
      .toBe('https://github.com/LaoYueHanNi/dsh-token-usage/issues')

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect(screen.getByText(t('card.unsaved'))).not.toBeNull()
    expect((screen.getByRole('button', { name: '同步定价表' }) as HTMLButtonElement).disabled).toBe(false)
    expect(scope.set).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await vi.waitFor(() => {
      expect(scope.set).toHaveBeenCalledWith('contextHealthEnabled', true)
      expect(screen.queryByText(t('card.unsaved'))).toBeNull()
    })
  })

  it('preserves contextHealthScanned from /token-usage/full-sync polling responses', async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') return new Response(null, { status: 202 })
      return Response.json({
        status: 'done',
        processed: 10,
        total: 10,
        added: 2,
        skipped: 8,
        removed: 0,
        failedSessions: 0,
        contextHealthScanned: 8,
      })
    })
    vi.stubGlobal('fetch', fetch)
    render(<TokenUsageCard {...propsOf(new FakeScope(ready({})))} view="page" />)

    fireEvent.click(screen.getByRole('button', { name: '开始扫描' }))
    await vi.waitFor(() => {
      const status = screen.getByRole('status')
      expect(status.textContent).toContain(t('card.fullSync.done'))
      expect(status.textContent).toContain(t('card.fullSync.contextHealthNote'))
    })
  })

  it('defaults agentToolEnabled to false, renders tool badge, saves/unsets user layer, overrides inherited true, discards, and respects readOnly', async () => {
    const fetch = vi.fn(async () => Response.json({ version: 12, updatedAt: 1, models: 3, aliasPatterns: 1, usdExchangeRate: 7 }))
    vi.stubGlobal('fetch', fetch)

    // 1. Default false -> enable -> save calls set('agentToolEnabled', true)
    const scope = new FakeScope(ready({}))
    render(<TokenUsageCard {...propsOf(scope)} view="page" />)

    const toggle = screen.getByRole('switch', { name: /启用 Agent 用量查询工具/ }) as HTMLButtonElement
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(screen.getByText('token_usage_stats')).not.toBeNull()

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect(screen.getByText(t('card.unsaved'))).not.toBeNull()
    expect((screen.getByRole('button', { name: '同步定价表' }) as HTMLButtonElement).disabled).toBe(false)

    // Discard restores back to false
    fireEvent.click(screen.getByRole('button', { name: '放弃' }))
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(screen.queryByText(t('card.unsaved'))).toBeNull()

    // Check again and save
    fireEvent.click(toggle)
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await vi.waitFor(() => {
      expect(scope.set).toHaveBeenCalledWith('agentToolEnabled', true)
      expect(screen.queryByText(t('card.unsaved'))).toBeNull()
    })

    // 2. User override true (not inherited) -> uncheck -> save unsets to keep user layer clean
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await vi.waitFor(() => {
      expect(scope.unset).toHaveBeenCalledWith('agentToolEnabled')
      expect(screen.queryByText(t('card.unsaved'))).toBeNull()
    })

    // 3. Inherited base = true -> uncheck -> save explicitly writes set('agentToolEnabled', false)
    cleanup()
    const inheritedScope = new FakeScope({
      status: 'ready',
      writable: true,
      value: { agentToolEnabled: true },
      base: { agentToolEnabled: true },
      user: undefined,
      revision: 1,
      mode: 'host',
    })
    render(<TokenUsageCard {...propsOf(inheritedScope, async () => null, tWithVars)} view="page" />)
    const inheritedToggle = screen.getByRole('switch', { name: /启用 Agent 用量查询工具/ }) as HTMLButtonElement
    expect(inheritedToggle.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(inheritedToggle)
    expect(inheritedToggle.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await vi.waitFor(() => {
      expect(inheritedScope.set).toHaveBeenCalledWith('agentToolEnabled', false)
      expect(inheritedScope.unset).not.toHaveBeenCalled()
    })

    // 4. Read-only locks the switch
    cleanup()
    const readOnlyScope = new FakeScope({ ...ready({}), writable: false })
    render(<TokenUsageCard {...propsOf(readOnlyScope)} view="page" />)
    expect((screen.getByRole('switch', { name: /启用 Agent 用量查询工具/ }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('binds contextHealthEnabled & tiered activeCompaction switches to the sub-component namespace and gates them on contextHealthEnabled', async () => {
    const fetch = vi.fn(async () => Response.json({ version: 12, updatedAt: 1, models: 3, aliasPatterns: 1, usdExchangeRate: 7 }))
    vi.stubGlobal('fetch', fetch)

    const mainScope = new FakeScope(ready({}))
    const chScope = new FakeScope(ready({
      value: {
        contextHealthEnabled: false,
        activeCompaction: { toolEnabled: true, advisoryEnabled: false },
      } as unknown as SectionValue,
    }))
    const form = new CardForm(
      mainScope as unknown as SettingsScope<SectionValue>,
      chScope as unknown as SettingsScope<SectionValue>,
    )
    const store = form.bind()
    const useTokenUsageCard = <T,>(selector: (s: CardState) => T): T => {
      const [, force] = useState(0)
      useEffect(() => store.subscribe(() => { force(v => v + 1) }), [])
      return selector(store.getSnapshot())
    }
    render(
      <TokenUsageCard
        view="page"
        t={t}
        useTokenUsageCard={useTokenUsageCard as TokenUsageCardProps['useTokenUsageCard']}
        {...form.actions()}
        pickDirectory={async () => null}
      />,
    )

    const healthBox = screen.getByRole('switch', { name: /上下文体检/ }) as HTMLButtonElement
    const activeBox = screen.getByRole('switch', { name: /允许模型主动压缩上下文/ }) as HTMLButtonElement

    // When contextHealthEnabled is off, the unified active-compaction switch is disabled
    // while inheriting legacy `toolEnabled: true` as checked.
    expect(healthBox.getAttribute('aria-checked')).toBe('false')
    expect(activeBox.getAttribute('aria-checked')).toBe('true')
    expect(activeBox.disabled).toBe(true)

    // Turning on contextHealthEnabled unlocks the unified switch; toggling & saving writes
    // the unified + legacy-compatible payload to chScope, not mainScope.
    fireEvent.click(healthBox)
    expect(activeBox.disabled).toBe(false)
    fireEvent.click(activeBox)
    expect(activeBox.getAttribute('aria-checked')).toBe('false')
    // Staged checkboxes must not block pricing sync.
    expect((screen.getByRole('button', { name: '同步定价表' }) as HTMLButtonElement).disabled).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await vi.waitFor(() => {
      expect(chScope.set).toHaveBeenCalledWith('contextHealthEnabled', true)
      expect(chScope.set).toHaveBeenCalledWith('activeCompaction', {
        enabled: false,
        toolEnabled: false,
        advisoryEnabled: false,
      })
      expect(mainScope.set).not.toHaveBeenCalled()
      expect(screen.queryByText(t('card.unsaved'))).toBeNull()
    })
  })

  it('allows enabling request-image compression and picking a preset independently of contextHealthEnabled', async () => {
    const mainScope = new FakeScope(ready({}))
    const chScope = new FakeScope(ready({
      value: {
        contextHealthEnabled: false,
        imageCompression: { enabled: false, preset: 'balanced', maxLongEdge: 1200 },
      } as unknown as SectionValue,
      user: {
        imageCompression: { enabled: false, preset: 'balanced', maxLongEdge: 1200 },
      } as unknown as Record<string, unknown>,
    }))
    const form = new CardForm(
      mainScope as unknown as SettingsScope<SectionValue>,
      chScope as unknown as SettingsScope<SectionValue>,
    )
    const store = form.bind()
    const useTokenUsageCard = <T,>(selector: (s: CardState) => T): T => {
      const [, force] = useState(0)
      useEffect(() => store.subscribe(() => { force(v => v + 1) }), [])
      return selector(store.getSnapshot())
    }
    render(
      <TokenUsageCard
        view="page"
        t={t}
        useTokenUsageCard={useTokenUsageCard as TokenUsageCardProps['useTokenUsageCard']}
        {...form.actions()}
        pickDirectory={async () => null}
      />,
    )

    const healthBox = screen.getByRole('switch', { name: /上下文体检/ }) as HTMLButtonElement
    const imgCompBox = screen.getByRole('switch', { name: /压缩发往模型的请求图片/ }) as HTMLButtonElement

    // Independent from contextHealthEnabled: editable even while contextHealthEnabled is off.
    expect(healthBox.getAttribute('aria-checked')).toBe('false')
    expect(imgCompBox.getAttribute('aria-checked')).toBe('false')
    expect(imgCompBox.disabled).toBe(false)
    expect(screen.queryByLabelText(/压缩档位/)).toBeNull()

    // Enabling reveals the multi-tier preset select; switching preset and saving persists to chScope
    // while preserving composition/advanced numeric overrides.
    fireEvent.click(imgCompBox)
    const presetTrigger = screen.getByRole('button', { name: /压缩档位/ }) as HTMLButtonElement
    expect(presetTrigger.textContent).toBe(t('card.imageCompression.preset.balanced'))
    // Each setting hint badge carries its setting name in aria-label for screen readers.
    expect(screen.getByLabelText(`查看说明 · ${t('card.imageCompression.preset.label')}`)).toBeTruthy()
    fireEvent.click(presetTrigger)
    fireEvent.click(screen.getByRole('option', { name: t('card.imageCompression.preset.compact') }))
    expect(presetTrigger.textContent).toBe(t('card.imageCompression.preset.compact'))

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await vi.waitFor(() => {
      expect(chScope.set).toHaveBeenCalledWith('imageCompression', {
        maxLongEdge: 1200,
        enabled: true,
        preset: 'compact',
      })
      expect(mainScope.set).not.toHaveBeenCalled()
      expect(screen.queryByText(t('card.unsaved'))).toBeNull()
    })
  })

  it('shows a read-only collapsed notice when the context-health sub-component is disabled', () => {
    const mainScope = new FakeScope(ready({}))
    const disabledChScope = new FakeScope({
      status: 'unavailable',
      writable: false,
      value: undefined,
      base: {},
      user: undefined,
      revision: 0,
      mode: 'host',
    })
    const form = new CardForm(
      mainScope as unknown as SettingsScope<SectionValue>,
      disabledChScope as unknown as SettingsScope<SectionValue>,
    )
    const store = form.bind()
    const useTokenUsageCard = <T,>(selector: (s: CardState) => T): T => selector(store.getSnapshot())
    render(
      <TokenUsageCard
        view="page"
        t={t}
        useTokenUsageCard={useTokenUsageCard as TokenUsageCardProps['useTokenUsageCard']}
        {...form.actions()}
        pickDirectory={async () => null}
      />,
    )

    expect(screen.queryByLabelText(/上下文体检/)).toBeNull()
    expect(screen.queryByLabelText(/允许模型主动压缩上下文/)).toBeNull()
    expect(screen.queryByText(/欢迎试用/)).toBeNull()
    expect(screen.getByText(t('card.contextHealthSection.subcomponentDisabled'))).not.toBeNull()
  })

  it('renders a compact summary on the card and manages excludedCostProviders inside a lazy-loaded secondary dialog', async () => {
    clearUsageViewCache()
    setUsageViewCache('s-card', 'session', { totalCost: 1 } as UsageSummary)
    const onChanged = vi.fn()
    window.addEventListener('token-usage:excluded-cost-providers-changed', onChanged)
    try {
      const statsProvidersUrl = STATS_PATH + encodeStatsQuery({ fields: 'providers' })
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === statsProvidersUrl) {
          return Response.json({
            scope: 'whole',
            byProvider: [
              { provider: 'zhipu-plan', totals: { requests: 10, inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: 0 },
              { provider: 'deepseek-api', totals: { requests: 5, inputTokens: 500, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: 1.5 },
              { provider: '', totals: { requests: 2, inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: 0.2 },
            ],
            providerNames: { 'zhipu-plan': '智谱 Coding Plan', 'deepseek-api': 'DeepSeek 官方' },
          })
        }
        return Response.json({ version: 12, updatedAt: 1, models: 3, aliasPatterns: 1, usdExchangeRate: 7 })
      })
      vi.stubGlobal('fetch', fetchMock)

      const scope = new FakeScope(ready({
        value: { excludedCostProviders: ['legacy-sub'] },
        user: { excludedCostProviders: ['legacy-sub'] },
      }))
      render(<TokenUsageCard {...propsOf(scope, async () => null, tWithVars)} view="page" />)

      // Card stays compact: summary line + button, no flat switches, and zero upfront providers fetch.
      const section = document.querySelector('[data-excluded-providers-section="true"]') as HTMLElement
      expect(section).not.toBeNull()
      expect(within(section).getByText('已设 1 家供应商不计入费用')).toBeTruthy()
      expect(within(section).queryAllByRole('switch')).toHaveLength(0)
      expect(fetchMock).not.toHaveBeenCalledWith(statsProvidersUrl, expect.anything())

      // Open secondary dialog: fetches fields=providers lazily and renders union with 「无历史记录」 badge.
      fireEvent.click(within(section).getByRole('button', { name: '管理供应商' }))
      const dialog = document.querySelector('[data-excluded-providers-dialog="true"]') as HTMLDialogElement
      expect(dialog).not.toBeNull()
      expect(dialog.open).toBe(true)

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(statsProvidersUrl, expect.objectContaining({ headers: { accept: 'application/json' } }))
        expect(within(dialog).getByText('智谱 Coding Plan')).toBeTruthy()
      })

      // Unattributed ('') must never appear in the dialog list.
      expect(within(dialog).queryByText('缺失供应商')).toBeNull()
      expect(within(dialog).getByText('DeepSeek 官方')).toBeTruthy()
      const legacyRow = within(dialog).getByText('legacy-sub').closest('[role="listitem"]') as HTMLElement
      expect(within(legacyRow).getByText('无历史记录')).toBeTruthy()
      expect(within(legacyRow).getByText('不计入')).toBeTruthy()

      // Cancel discards local changes without touching scope.
      fireEvent.click(within(dialog).getByRole('switch', { name: '智谱 Coding Plan：计入费用' }))
      fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
      expect(document.querySelector('[data-excluded-providers-dialog="true"]')).toBeNull()
      expect(scope.set).not.toHaveBeenCalled()

      // Re-open, toggle zhipu-plan off & legacy-sub back on, and save directly from the dialog.
      fireEvent.click(within(section).getByRole('button', { name: '管理供应商' }))
      const dialog2 = document.querySelector('[data-excluded-providers-dialog="true"]') as HTMLDialogElement
      await waitFor(() => {
        expect(within(dialog2).getByText('智谱 Coding Plan')).toBeTruthy()
      })
      const zhipuSwitch = within(dialog2).getByRole('switch', { name: '智谱 Coding Plan：计入费用' })
      const legacySwitch = within(dialog2).getByRole('switch', { name: 'legacy-sub：计入费用' })
      expect(zhipuSwitch.getAttribute('aria-checked')).toBe('true')
      expect(legacySwitch.getAttribute('aria-checked')).toBe('false')

      fireEvent.click(zhipuSwitch)
      fireEvent.click(legacySwitch)
      expect(zhipuSwitch.getAttribute('aria-checked')).toBe('false')
      expect(legacySwitch.getAttribute('aria-checked')).toBe('true')

      fireEvent.click(within(dialog2).getByRole('button', { name: '保存' }))
      await waitFor(() => {
        expect(scope.set).toHaveBeenCalledWith('excludedCostProviders', ['zhipu-plan'])
        expect(document.querySelector('[data-excluded-providers-dialog="true"]')).toBeNull()
      })
      expect(getUsageViewCache('s-card', 'session')).toBeUndefined()
      expect(onChanged).toHaveBeenCalledTimes(1)

      // External volatile update syncs live into the card summary and dialog when opened.
      scope.publish(ready({
        value: { excludedCostProviders: ['zhipu-plan', 'deepseek-api'] },
        user: { excludedCostProviders: ['zhipu-plan', 'deepseek-api'] },
      }))
      await waitFor(() => {
        expect(within(section).getByText('已设 2 家供应商不计入费用')).toBeTruthy()
      })

      // Clearing all back to included unsets when there is no inherited layer, and orphan legacy-sub is gone.
      fireEvent.click(within(section).getByRole('button', { name: '管理供应商' }))
      const dialog3 = document.querySelector('[data-excluded-providers-dialog="true"]') as HTMLDialogElement
      await waitFor(() => {
        expect(within(dialog3).getByText('DeepSeek 官方')).toBeTruthy()
      })
      expect(within(dialog3).queryByText('legacy-sub')).toBeNull()
      expect(within(dialog3).getByRole('switch', { name: 'DeepSeek 官方：计入费用' }).getAttribute('aria-checked')).toBe('false')

      fireEvent.click(within(dialog3).getByRole('switch', { name: '智谱 Coding Plan：计入费用' }))
      fireEvent.click(within(dialog3).getByRole('switch', { name: 'DeepSeek 官方：计入费用' }))
      fireEvent.click(within(dialog3).getByRole('button', { name: '保存' }))
      await waitFor(() => {
        expect(scope.unset).toHaveBeenCalledWith('excludedCostProviders')
        expect(within(section).getByText('全部供应商均计入费用')).toBeTruthy()
      })
    } finally {
      window.removeEventListener('token-usage:excluded-cost-providers-changed', onChanged)
    }
  })

  it('writes explicit [] over inherited excludedCostProviders, degrades gracefully on fetch error, supports search for 6+ providers, and locks switches in read-only mode', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))

    const inheritedScope = new FakeScope({
      status: 'ready',
      writable: true,
      value: { excludedCostProviders: ['inherited-plan'] },
      base: { excludedCostProviders: ['inherited-plan'] },
      user: undefined,
      revision: 1,
      mode: 'host',
    })
    render(<TokenUsageCard {...propsOf(inheritedScope, async () => null, tWithVars)} view="page" />)

    const section = document.querySelector('[data-excluded-providers-section="true"]') as HTMLElement
    fireEvent.click(within(section).getByRole('button', { name: '管理供应商' }))
    const dialog = document.querySelector('[data-excluded-providers-dialog="true"]') as HTMLDialogElement

    // Degraded gracefully: configured key still renders without crashing or showing 「无历史记录」 prematurely.
    const switchBtn = await within(dialog).findByRole('switch', { name: 'inherited-plan：计入费用' })
    expect(within(dialog).queryByText('无历史记录')).toBeNull()
    expect(switchBtn.getAttribute('aria-checked')).toBe('false')

    fireEvent.click(switchBtn)
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await waitFor(() => {
      expect(inheritedScope.set).toHaveBeenCalledWith('excludedCostProviders', [])
      expect(inheritedScope.unset).not.toHaveBeenCalled()
    })

    // 6+ providers show a search input inside the dialog and read-only mode disables switches.
    cleanup()
    const statsProvidersUrl = STATS_PATH + encodeStatsQuery({ fields: 'providers' })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === statsProvidersUrl) {
        return Response.json({
          scope: 'whole',
          byProvider: ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map(provider => ({
            provider,
            totals: { requests: 1, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
            cost: 0.1,
          })),
          providerNames: { p1: 'Alpha Plan', p2: 'Beta API', p3: 'Gamma', p4: 'Delta', p5: 'Epsilon', p6: 'Zeta' },
        })
      }
      return Response.json({})
    }))
    const readOnlyScope = new FakeScope({
      ...ready({ value: { excludedCostProviders: ['p1'] } }),
      writable: false,
    })
    render(<TokenUsageCard {...propsOf(readOnlyScope, async () => null, tWithVars)} view="page" />)
    const roSection = document.querySelector('[data-excluded-providers-section="true"]') as HTMLElement
    fireEvent.click(within(roSection).getByRole('button', { name: '管理供应商' }))
    const roDialog = document.querySelector('[data-excluded-providers-dialog="true"]') as HTMLDialogElement
    const searchInput = await within(roDialog).findByPlaceholderText('按名称或路由键筛选供应商…')
    fireEvent.change(searchInput, { target: { value: 'beta' } })
    expect(within(roDialog).getByText('Beta API')).toBeTruthy()
    expect(within(roDialog).queryByText('Alpha Plan')).toBeNull()
    expect((within(roDialog).getByRole('switch', { name: 'Beta API：计入费用' }) as HTMLButtonElement).disabled).toBe(true)
    expect(within(roDialog).queryByRole('button', { name: '保存' })).toBeNull()
    fireEvent.change(searchInput, { target: { value: 'no-such-provider' } })
    expect(within(roDialog).getByText('未找到匹配的供应商')).toBeTruthy()
  })

  it('picks valid providers from legacy full stats payloads and aborts in-flight requests on close', async () => {
    const statsProvidersUrl = STATS_PATH + encodeStatsQuery({ fields: 'providers' })
    let capturedSignal: AbortSignal | undefined
    const pending = Promise.withResolvers<Response>()
    let call = 0
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === statsProvidersUrl) {
        call += 1
        if (call === 1) {
          capturedSignal = init?.signal ?? undefined
          return pending.promise
        }
        // Older host ignores fields=providers and returns a full whole payload.
        return Promise.resolve(Response.json({
          scope: 'whole',
          totalCost: 99,
          total: { requests: 2, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
          byModel: [],
          byDay: [],
          byHour: [],
          byProvider: [
            { provider: 'legacy-gw', totals: { requests: 2, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: 99 },
          ],
          providerNames: { 'legacy-gw': 'Legacy Gateway' },
        }))
      }
      return Promise.resolve(Response.json({}))
    }))

    const scope = new FakeScope(ready({ value: { excludedCostProviders: [] } }))
    render(<TokenUsageCard {...propsOf(scope, async () => null, tWithVars)} view="page" />)
    const section = document.querySelector('[data-excluded-providers-section="true"]') as HTMLElement

    fireEvent.click(within(section).getByRole('button', { name: '管理供应商' }))
    const dialog1 = document.querySelector('[data-excluded-providers-dialog="true"]') as HTMLDialogElement
    expect(capturedSignal?.aborted).toBe(false)
    fireEvent.click(within(dialog1).getByRole('button', { name: '取消' }))
    expect(capturedSignal?.aborted).toBe(true)

    fireEvent.click(within(section).getByRole('button', { name: '管理供应商' }))
    const dialog2 = document.querySelector('[data-excluded-providers-dialog="true"]') as HTMLDialogElement
    await waitFor(() => {
      expect(within(dialog2).getByText('Legacy Gateway')).toBeTruthy()
    })
  })

  it('invalidates cached session snapshots and publishes pricingTableChanged when saving pricingRegion', async () => {
    clearUsageViewCache()
    setUsageViewCache('s-region', 'session', { totalCost: 1 } as UsageSummary)
    const onChanged = vi.fn()
    window.addEventListener('token-usage:pricing-table-changed', onChanged)
    try {
      const scope = new FakeScope(ready({ value: { pricingRegion: 'domestic' } }))
      render(<TokenUsageCard {...propsOf(scope, async () => null, tWithVars)} view="page" />)
      fireEvent.click(screen.getByLabelText('定价区域'))
      fireEvent.click(screen.getByRole('option', { name: t('card.region.overseas') }))
      fireEvent.click(screen.getByRole('button', { name: '保存' }))
      await waitFor(() => {
        expect(onChanged).toHaveBeenCalledTimes(1)
      })
      expect(getUsageViewCache('s-region', 'session')).toBeUndefined()
    } finally {
      window.removeEventListener('token-usage:pricing-table-changed', onChanged)
    }
  })

  it('passes readOnly, excludedCostProviders, and unsaved pricingRegion draft pending notice to ProviderBudgetDialog', async () => {
    const statsProvidersUrl = STATS_PATH + encodeStatsQuery({ fields: 'providers' })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === statsProvidersUrl) {
        return Response.json({
          scope: 'whole',
          byProvider: [
            { provider: 'glm', totals: { requests: 1, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: 0.1 },
          ],
          providerNames: { glm: '智谱 GLM' },
          activeProviders: ['glm'],
        })
      }
      return Response.json({})
    }))

    // 1. Read-only mode passes readOnly=true and excludedCostProviders to ProviderBudgetDialog.
    const readOnlyScope = new FakeScope({
      ...ready({
        value: {
          pricingRegion: 'domestic',
          excludedCostProviders: ['glm'],
          budget: { daily: { cny: 20 } },
        },
      }),
      writable: false,
    })
    render(<TokenUsageCard {...propsOf(readOnlyScope, async () => null, tWithVars)} view="page" />)
    fireEvent.click(document.querySelector('[data-provider-budgets-manage]')!)
    const roDialog = document.querySelector('[data-provider-budget-dialog="true"]') as HTMLDialogElement
    await waitFor(() => {
      expect(within(roDialog).getByText('智谱 GLM')).toBeTruthy()
    })
    expect(roDialog.querySelector('[data-provider-budget-readonly="true"]')?.textContent).toBe(t('card.readOnly'))
    expect(roDialog.querySelector('[data-provider-budget-excluded="glm"]')?.textContent).toBe(
      t('card.providerBudgets.excludedBadge'),
    )
    expect(roDialog.querySelector('[data-provider-budget-save]')).toBeNull()
    expect(roDialog.querySelector('[data-provider-budget-region-pending="true"]')).toBeNull()

    // 2. Unsaved pricingRegion draft surfaces regionDraftPending notice naming the edited currency.
    cleanup()
    const writableScope = new FakeScope(ready({
      value: { pricingRegion: 'domestic', budget: { daily: { cny: 20 } } },
    }))
    render(<TokenUsageCard {...propsOf(writableScope, async () => null, tWithVars)} view="page" />)
    fireEvent.click(screen.getByLabelText('定价区域'))
    fireEvent.click(screen.getByRole('option', { name: t('card.region.overseas') }))
    fireEvent.click(document.querySelector('[data-provider-budgets-manage]')!)
    const pendingDialog = document.querySelector('[data-provider-budget-dialog="true"]') as HTMLDialogElement
    await waitFor(() => {
      expect(pendingDialog.querySelector('[data-provider-budget-region-pending="true"]')).not.toBeNull()
    })
    expect(pendingDialog.querySelector('[data-provider-budget-region-pending="true"]')?.textContent).toContain('USD')
    expect(pendingDialog.querySelector('[data-provider-budget-readonly="true"]')).toBeNull()
  })

  it('supports custom provider cost multipliers in ExcludedProvidersDialog with presets, validation, and exclusion precedence', async () => {
    const statsProvidersUrl = STATS_PATH + encodeStatsQuery({ fields: 'providers' })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === statsProvidersUrl) {
        return Response.json({
          scope: 'whole',
          byProvider: [
            { provider: 'relay', totals: { requests: 2, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: 1 },
            { provider: 'official', totals: { requests: 1, inputTokens: 50, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: 0.5 },
          ],
          providerNames: { relay: 'Relay API', official: 'Official API' },
        })
      }
      return Response.json({})
    }))

    const scope = new FakeScope(ready({
      value: {
        excludedCostProviders: ['official'],
        providerCostMultipliers: { relay: 0.8 },
      },
      user: {
        excludedCostProviders: ['official'],
        providerCostMultipliers: { relay: 0.8 },
      },
    }))
    render(<TokenUsageCard {...propsOf(scope, async () => null, tWithVars)} view="page" />)

    const section = document.querySelector('[data-excluded-providers-section="true"]') as HTMLElement
    expect(within(section).getByText('已设 1 家供应商不计入费用，1 家自定义倍率')).toBeTruthy()

    fireEvent.click(within(section).getByRole('button', { name: '管理供应商' }))
    const dialog = document.querySelector('[data-excluded-providers-dialog="true"]') as HTMLDialogElement
    await waitFor(() => {
      expect(within(dialog).getByText('Relay API')).toBeTruthy()
    })

    // Excluded provider disables multiplier controls and shows precedence hint.
    const officialInput = dialog.querySelector('[data-multiplier-input="official"]') as HTMLInputElement
    expect(officialInput.disabled).toBe(true)
    expect(within(dialog).getByText(t('card.excludedProviders.multiplierExcludedHint'))).toBeTruthy()

    // Invalid input shows alert and disables Save.
    const relayInput = dialog.querySelector('[data-multiplier-input="relay"]') as HTMLInputElement
    expect(relayInput.value).toBe('0.8')
    const saveBtn = within(dialog).getByRole('button', { name: '保存' }) as HTMLButtonElement
    fireEvent.change(relayInput, { target: { value: '0' } })
    expect(within(dialog).getByRole('alert').textContent).toContain('0.001')
    expect(saveBtn.disabled).toBe(true)

    // Clicking preset 0.5× updates value and enables Save; saving persists 0.5.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Relay API：设为 0.5× 倍率' }))
    expect(relayInput.value).toBe('0.5')
    expect(saveBtn.disabled).toBe(false)
    fireEvent.click(saveBtn)
    await waitFor(() => {
      expect(scope.set).toHaveBeenCalledWith('providerCostMultipliers', { relay: 0.5 })
    })
    await waitFor(() => {
      expect(document.querySelector('[data-excluded-providers-dialog="true"]')).toBeNull()
    })

    // Re-open, click 1× preset -> omits redundant 1 and unsets user override.
    fireEvent.click(within(section).getByRole('button', { name: '管理供应商' }))
    const dialog2 = document.querySelector('[data-excluded-providers-dialog="true"]') as HTMLDialogElement
    await waitFor(() => {
      expect(within(dialog2).getByText('Relay API')).toBeTruthy()
    })
    fireEvent.click(within(dialog2).getByRole('button', { name: 'Relay API：设为 1× 倍率' }))
    fireEvent.click(within(dialog2).getByRole('button', { name: '保存' }))
    await waitFor(() => {
      expect(scope.unset).toHaveBeenCalledWith('providerCostMultipliers')
    })
    // Summary reverts to exact legacy wording when no custom multiplier remains.
    await waitFor(() => {
      expect(within(section).getByText('已设 1 家供应商不计入费用')).toBeTruthy()
    })
  })

  it('keeps updateChannel as the last setting block before footer and saves changes', async () => {
    const scope = new FakeScope(ready({ value: {}, user: {} }))
    render(<TokenUsageCard {...propsOf(scope, async () => null, tWithVars)} view="page" />)
    const section = document.querySelector('[data-update-channel-section="true"]') as HTMLElement
    expect(section).toBeTruthy()
    // Must remain the last setting item right before the save/discard footer.
    const nextSibling = section.nextElementSibling as HTMLElement | null
    expect(nextSibling).toBeTruthy()
    expect(within(nextSibling!).getByRole('button', { name: '保存' })).toBeTruthy()

    const selectBtn = within(section).getByRole('button', { name: '更新通道' })
    expect(selectBtn.textContent).toContain('自动（按当前版本）')

    fireEvent.click(selectBtn)
    fireEvent.click(screen.getByRole('option', { name: '包含预览版 (alpha)' }))
    // Staging an updateChannel edit must NOT disable the pricing sync button or show the pricing unsaved hint.
    const syncBtn = screen.getByRole('button', { name: '同步定价表' }) as HTMLButtonElement
    expect(syncBtn.disabled).toBe(false)
    expect(screen.queryByText(t('card.pricingSync.unsaved'))).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => {
      expect(scope.set).toHaveBeenCalledWith('updateChannel', 'alpha')
    })
  })
})
