// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { saveExcludedCostProviders, toggleExcludedCostProvider, toggleExcludedCostProviders, type CardFormTarget, type CardFormTargetSnapshot, type SectionValue } from '../src/client/card-form.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  IconChevronDownOutlineMedium: (props: { className?: string }) => <span className={props.className} />,
  IconGaugeOutlineRegular: (props: { size?: number }) => <span data-size={props.size} />,
  StateDot: () => null,
  Toast: () => null,
  Tooltip: ({ children }: any) => children,
}))

import * as client from '../src/client/index.ts'

interface RegisteredSlot {
  name: string
  id?: string
  key?: string
  inject?: () => Record<string, unknown>
}

class MockSlots extends Service {
  public readonly registered: RegisteredSlot[] = []

  constructor(ctx: Context) {
    super(ctx, 'slots')
  }

  inject(_name: string, callback: () => void) {
    callback()
    return () => {}
  }

  register(declaration: RegisteredSlot, _component: unknown) {
    this.registered.push(declaration)
    return () => {}
  }
}

class MockService extends Service {
  constructor(ctx: Context, name: string, methods: Record<string, unknown> = {}) {
    super(ctx, name)
    Object.assign(this, methods)
  }
}

/**
 * Describe-mirror double shaped like the host's SettingsDescribeMirror:
 * no view until the first describe read settles, then the served namespaces,
 * with every snapshot replacement notifying subscribers.
 */
class MockDescribeMirror {
  private readonly listeners = new Set<() => void>()
  private view: { namespaces: ReadonlyArray<{ ns: string }> } | undefined

  getSnapshot(): { status: string; view: typeof this.view } {
    return { status: this.view === undefined ? 'idle' : 'ready', view: this.view }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  async ensure(): Promise<void> {}

  hasSubscribers(): boolean {
    return this.listeners.size > 0
  }

  /** Test seam: the first describe read settles with these namespaces. */
  serve(namespaces: readonly string[]): void {
    this.view = { namespaces: namespaces.map(ns => ({ ns })) }
    for (const listener of this.listeners) listener()
  }
}

/**
 * Service double shaped like the host's ConfigForms: `get` creates and
 * caches a controller for ANY key — it never returns undefined — and each
 * controller derives from the mirror, so a key the mirror does not serve is
 * stuck at 'unavailable' forever. This is the trap the old `get() !==
 * undefined` probe fell into: it bound the package-name key while the mirror
 * serves the entry id.
 */
class MockConfigForms extends Service {
  private readonly controllers = new Map<string, CardFormTarget<SectionValue>>()

  constructor(ctx: Context, private readonly mirror: MockDescribeMirror) {
    super(ctx, 'configForms')
  }

  get(key: string): CardFormTarget<SectionValue> {
    const existing = this.controllers.get(key)
    if (existing !== undefined) return existing
    const mirror = this.mirror
    const target: CardFormTarget<SectionValue> = {
      getSnapshot: (): CardFormTargetSnapshot<SectionValue> => {
        const served = mirror.getSnapshot().view?.namespaces.some(row => row.ns === key) ?? false
        return served
          ? { status: 'ready', writable: true, value: { pricingRegion: 'overseas' } }
          : { status: 'unavailable', writable: false }
      },
      subscribe: () => () => {},
      set: vi.fn(async () => true),
      unset: vi.fn(async () => true),
    }
    this.controllers.set(key, target)
    return target
  }

  describe(): MockDescribeMirror {
    return this.mirror
  }
}

describe('provider exclusion writes through ConfigForm', () => {
  it('queues replacement, single-route and merged-route writes against the latest snapshot', async () => {
    const beforeCommit = Promise.withResolvers<void>()
    const firstCommitStarted = Promise.withResolvers<void>()
    let snapshot: CardFormTargetSnapshot<SectionValue> = {
      status: 'ready', writable: true, value: { excludedCostProviders: ['old'] }, user: {}, base: {},
    }
    const set = vi.fn(async (field: string, value: unknown) => {
      if (set.mock.calls.length === 1) {
        firstCommitStarted.resolve()
        await beforeCommit.promise
      }
      snapshot = { ...snapshot, user: { [field]: value }, value: { [field]: value } }
      return true
    })
    const unset = vi.fn(async () => true)
    const target: CardFormTarget = { getSnapshot: () => snapshot, subscribe: () => () => {}, set, unset }
    const onChanged = vi.fn()
    window.addEventListener('token-usage:excluded-cost-providers-changed', onChanged)
    try {
      const replacement = saveExcludedCostProviders(target, ['replacement', 'main'])
      const single = toggleExcludedCostProvider(target, 'single', false)
      const merged = toggleExcludedCostProviders(target, ['main', 'alias', 'alias'], false)
      const unchanged = toggleExcludedCostProviders(target, ['alias', 'main'], false)
      await firstCommitStarted.promise
      expect(set).toHaveBeenCalledTimes(1)
      beforeCommit.resolve()
      expect(await Promise.all([replacement, single, merged, unchanged])).toEqual([true, true, true, true])
      expect(set.mock.calls).toEqual([
        ['excludedCostProviders', ['main', 'replacement']],
        ['excludedCostProviders', ['main', 'replacement', 'single']],
        ['excludedCostProviders', ['alias', 'main', 'replacement', 'single']],
      ])
      expect(unset).not.toHaveBeenCalled()
      expect(onChanged).toHaveBeenCalledTimes(3)
    } finally {
      window.removeEventListener('token-usage:excluded-cost-providers-changed', onChanged)
    }
  })

  it('accepts legacy void writes only after the user and effective layers both confirm them', async () => {
    let snapshot: CardFormTargetSnapshot<SectionValue> = {
      status: 'ready', writable: true, value: { excludedCostProviders: ['main', 'alias'] },
      base: { excludedCostProviders: ['main', 'alias'] },
    }
    const set = vi.fn<(field: string, value: unknown) => Promise<boolean | void>>()
      .mockImplementationOnce(async (field, value) => {
        snapshot = { ...snapshot, user: { [field]: value } }
      })
      .mockImplementationOnce(async (field, value) => {
        snapshot = { ...snapshot, user: { [field]: value }, value: { [field]: value } }
        return false
      })
      .mockImplementationOnce(async (field, value) => {
        snapshot = { ...snapshot, user: { [field]: value }, value: { [field]: value } }
      })
    const unset = vi.fn(async () => {})
    const target: CardFormTarget = { getSnapshot: () => snapshot, subscribe: () => () => {}, set, unset }
    const onChanged = vi.fn()
    window.addEventListener('token-usage:excluded-cost-providers-changed', onChanged)
    try {
      expect(await toggleExcludedCostProviders(target, ['main', 'alias'], true)).toBe(false)
      expect(set).toHaveBeenNthCalledWith(1, 'excludedCostProviders', [])
      expect(await toggleExcludedCostProviders(target, ['main', 'alias'], true)).toBe(false)
      expect(set).toHaveBeenNthCalledWith(2, 'excludedCostProviders', [])
      expect(onChanged).not.toHaveBeenCalled()
      expect(await toggleExcludedCostProviders(target, ['main', 'alias'], false)).toBe(true)
      expect(set).toHaveBeenNthCalledWith(3, 'excludedCostProviders', ['alias', 'main'])
      expect(onChanged).toHaveBeenCalledTimes(1)
      expect(unset).not.toHaveBeenCalled()

      expect(await toggleExcludedCostProviders(target, ['main', ''], true)).toBe(false)
      expect(set).toHaveBeenCalledTimes(3)
    } finally {
      window.removeEventListener('token-usage:excluded-cost-providers-changed', onChanged)
    }
  })

  it('uses one empty override when an older snapshot omits the inherited layer', async () => {
    let snapshot: CardFormTargetSnapshot<SectionValue> = {
      status: 'ready', writable: true,
      value: { excludedCostProviders: ['main', 'alias'] }, user: { excludedCostProviders: ['main', 'alias'] },
    }
    const set = vi.fn(async (field: string, value: unknown) => {
      snapshot = { ...snapshot, user: { [field]: value }, value: { [field]: value } }
    })
    const unset = vi.fn(async () => {})
    const target: CardFormTarget = { getSnapshot: () => snapshot, subscribe: () => () => {}, set, unset }
    expect(await toggleExcludedCostProviders(target, ['main', 'alias'], true)).toBe(true)
    expect(set.mock.calls).toEqual([['excludedCostProviders', []]])
    expect(unset).not.toHaveBeenCalled()
  })
})

function createClientApp(): { ctx: Context; slots: MockSlots } {
  const ctx = new Context()
  const slots = new MockSlots(ctx)
  new MockService(ctx, 'locale', {
    register: () => () => {},
    bind: () => (key: string) => key,
  })
  new MockService(ctx, 'sessions', {
    list: { getSnapshot: () => ({ byId: {} }) },
    open: (_id: string) => {},
  })
  new MockService(ctx, 'uiWorkspace', {
    pickDirectory: async () => '/test/dir',
  })
  new MockService(ctx, 'connection')
  new MockService(ctx, 'remote')
  return { ctx, slots }
}

/** The card's bound store, read out of the keyed slot registration's face. */
function cardStoreOf(slots: MockSlots, key: string): { getSnapshot: () => { available: boolean } } {
  const declaration = slots.registered.find(entry => entry.key === key)
  const face = declaration?.inject?.() as {
    hooks: { tokenUsageCard: { getSnapshot: () => { available: boolean } } }
  }
  return face.hooks.tokenUsageCard
}

describe('configForms client binding', () => {
  it('does not require configForms in the top-level inject list', () => {
    expect(client.inject).not.toContain('configForms')
    expect(client.inject).toContain('slots')
    expect(client.inject).toContain('locale')
    expect(client.inject).toContain('sessions')
  })

  it('binds to the mirror-served entry-id namespace, not the package-name key', () => {
    const { ctx, slots } = createClientApp()
    const mirror = new MockDescribeMirror()
    mirror.serve(['token-usage', 'some-other-plugin'])
    new MockConfigForms(ctx, mirror)

    client.apply(ctx)

    const registeredKeys = slots.registered.map(r => r.key ?? r.id)
    expect(registeredKeys).toContain('@laoyuehanni/dsh-token-usage')
    // The regression this guards: `get()` never returns undefined, so only the
    // mirror-served key yields a ready controller — the card must show.
    expect(cardStoreOf(slots, '@laoyuehanni/dsh-token-usage').getSnapshot().available).toBe(true)
  })

  it('binds the target once the describe mirror loads its namespaces', async () => {
    const { ctx, slots } = createClientApp()
    const mirror = new MockDescribeMirror()
    new MockConfigForms(ctx, mirror)

    client.apply(ctx)
    // Cordis runs an inject callback for an already-present service on a
    // microtask, so wait until the mirror subscription is attached.
    await vi.waitFor(() => { expect(mirror.hasSubscribers()).toBe(true) }, { timeout: 5_000 })

    // Mirror still loading: the card stays on the unavailable fallback rather
    // than binding a package-name controller that can never turn ready.
    expect(cardStoreOf(slots, '@laoyuehanni/dsh-token-usage').getSnapshot().available).toBe(false)

    mirror.serve(['token-usage'])
    expect(cardStoreOf(slots, '@laoyuehanni/dsh-token-usage').getSnapshot().available).toBe(true)
  })

  it('falls back to the package-name key when only it is served', () => {
    const { ctx, slots } = createClientApp()
    const mirror = new MockDescribeMirror()
    mirror.serve(['@laoyuehanni/dsh-token-usage'])
    new MockConfigForms(ctx, mirror)

    client.apply(ctx)

    expect(cardStoreOf(slots, '@laoyuehanni/dsh-token-usage').getSnapshot().available).toBe(true)
  })

  it('stays inert without throwing while the configForms service has not mounted', () => {
    const { ctx, slots } = createClientApp()
    client.apply(ctx)

    const registeredKeys = slots.registered.map(r => r.key ?? r.id)
    expect(registeredKeys).toContain('@laoyuehanni/dsh-token-usage')
    expect(cardStoreOf(slots, '@laoyuehanni/dsh-token-usage').getSnapshot().available).toBe(false)
  })

  it('tracks the token-usage-context-health sub-component namespace dynamically in the card store', async () => {
    const { ctx, slots } = createClientApp()
    const mirror = new MockDescribeMirror()
    new MockConfigForms(ctx, mirror)

    client.apply(ctx)
    await vi.waitFor(() => { expect(mirror.hasSubscribers()).toBe(true) }, { timeout: 5_000 })

    // Serve only main namespace -> sub-component reported unavailable.
    mirror.serve(['token-usage'])
    const store = cardStoreOf(slots, '@laoyuehanni/dsh-token-usage') as {
      getSnapshot: () => { available: boolean; contextHealthSubcomponentAvailable: boolean }
    }
    expect(store.getSnapshot().available).toBe(true)
    expect(store.getSnapshot().contextHealthSubcomponentAvailable).toBe(false)

    // Enable sub-component -> card store flips contextHealthSubcomponentAvailable to true live.
    mirror.serve(['token-usage', 'token-usage-context-health'])
    expect(store.getSnapshot().contextHealthSubcomponentAvailable).toBe(true)

    // Disable sub-component again -> flips back to false.
    mirror.serve(['token-usage'])
    expect(store.getSnapshot().contextHealthSubcomponentAvailable).toBe(false)
  })

  it('passes reactive configTarget and openPluginSettings to main and settings.section, never to conversation.view', async () => {
    const { ctx, slots } = createClientApp()
    const mirror = new MockDescribeMirror()
    const forms = new MockConfigForms(ctx, mirror)

    client.apply(ctx)
    await vi.waitFor(() => { expect(mirror.hasSubscribers()).toBe(true) }, { timeout: 5_000 })

    const mainEntry = slots.registered.find(entry => entry.name === 'main')
    const sectionEntry = slots.registered.find(entry => entry.name === 'settings.section')
    const usageViewEntry = slots.registered.find(entry => entry.name === 'conversation.view')

    expect(mainEntry).toBeDefined()
    expect(sectionEntry).toBeDefined()
    expect(usageViewEntry).toBeDefined()

    const mainFace = mainEntry!.inject!() as { configTarget?: CardFormTarget<SectionValue>; openPluginSettings?: () => void }
    const sectionFace = sectionEntry!.inject!() as { configTarget?: CardFormTarget<SectionValue>; openPluginSettings?: () => void }
    const viewFace = (usageViewEntry!.inject as (id: string) => Record<string, unknown>)('sess-1')

    expect(typeof mainFace.openPluginSettings).toBe('function')
    expect(typeof sectionFace.openPluginSettings).toBe('function')
    expect(mainFace.configTarget).toBeDefined()
    expect(sectionFace.configTarget).toBeDefined()
    expect(viewFace['configTarget']).toBeUndefined()

    // Before mirror serves the namespace, target snapshot is unavailable.
    expect(mainFace.configTarget!.getSnapshot().status).toBe('unavailable')
    const listener = vi.fn()
    const dispose = mainFace.configTarget!.subscribe(listener)

    mirror.serve(['token-usage'])
    expect(listener).toHaveBeenCalled()
    expect(mainFace.configTarget!.getSnapshot()).toMatchObject({ status: 'ready', writable: true })
    expect(sectionFace.configTarget!.getSnapshot()).toMatchObject({ status: 'ready', writable: true })

    await mainFace.configTarget!.set('excludedCostProviders', ['zhipu'])
    expect(forms.get('token-usage').set).toHaveBeenCalledWith('excludedCostProviders', ['zhipu'])
    dispose()
  })
})
