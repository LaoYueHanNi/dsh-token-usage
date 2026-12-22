// @vitest-environment node
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import * as plugin from '../src/index.ts'
import * as quotaPlugin from '../src/quota/plugin.ts'
import { messageEvent } from './helpers.ts'

class MockSessionPersistence extends Service {
  constructor(ctx: Context) {
    super(ctx, 'sessionPersistence')
  }

  async list(): Promise<Array<{ header: { id: string } }>> {
    return []
  }

  async open(id: string): Promise<{ read(): Promise<{ events: unknown[] }>; close(): Promise<void> }> {
    throw new Error(`missing session ${id}`)
  }
}

class MockSessions extends Service {
  constructor(ctx: Context) {
    super(ctx, 'sessions')
  }

  list(): Array<{ snapshotEvents(): unknown[] }> {
    return []
  }
}

/**
 * Simulates the host's SettingsForms: configure/describe, recording the
 * presentation policy registrations.
 */
class FakeSettingsForms extends Service {
  public readonly configured: Array<{ auto?: boolean; owner: unknown }> = []
  private descriptors: Array<{ ns: string; value?: unknown }> = []

  constructor(ctx: Context) {
    super(ctx, 'settings')
  }

  get writable(): boolean { return true }

  configure(presentation: { auto?: boolean }, owner?: unknown): () => void {
    this.configured.push({ auto: presentation.auto, owner })
    return () => {}
  }

  describe(): Array<{ ns: string; value?: unknown }> {
    return this.descriptors
  }

  /** Test seam: expose one namespace's live value (the credentials chain reads these). */
  serve(descriptor: { ns: string; value?: unknown }): void {
    this.descriptors = [...this.descriptors, descriptor]
  }
}

describe('host wiring compatibility', () => {
  let tempHome: string
  let originalEnv: string | undefined

  beforeEach(async () => {
    originalEnv = process.env.DSH_HOME
    tempHome = await mkdtemp(join(tmpdir(), 'token-usage-host-compat-'))
    process.env.DSH_HOME = tempHome
  })

  afterEach(async () => {
    if (originalEnv !== undefined) process.env.DSH_HOME = originalEnv
    else delete process.env.DSH_HOME
    await rm(tempHome, { recursive: true, force: true }).catch(() => {})
  })

  it('boots directly on the entry config and declares its own card (auto: false)', async () => {
    const app = new Context()
    await app.plugin(MockSessionPersistence)
    await app.plugin(MockSessions)
    const settings = new FakeSettingsForms(app)

    // No deferred settings-attach wait: apply starts the data directory on
    // the resolved entry config the moment it runs.
    await app.plugin(plugin, {})
    // The data directory creation settles asynchronously behind the plugin
    // promise; under a loaded worker (parallel client suites hogging the
    // pool) it can land a beat after `apply` resolves, so poll instead of
    // asserting synchronously.
    await vi.waitFor(() => {
      expect(existsSync(join(tempHome, 'token-usage'))).toBe(true)
    }, { timeout: 5_000 })

    // A live session event is accepted (the recorder is attached).
    const session = { id: 'test-session-host', snapshotEvents: () => [] } as any
    app.emit('session/event', session, messageEvent())

    // The inject callback registers the presentation policy asynchronously.
    await vi.waitFor(() => {
      expect(settings.configured).toHaveLength(1)
      expect(settings.configured[0]?.auto).toBe(false)
    }, { timeout: 5_000 })
    app.registry.delete(plugin)
  })

  it('reads quota settings through describe() in the quota sub-component while main entry warns on deprecated config.quota', async () => {
    const app = new Context()
    await app.plugin(MockSessionPersistence)
    await app.plugin(MockSessions)
    const settings = new FakeSettingsForms(app)
    const describeSpy = vi.spyOn(settings, 'describe')
    settings.serve({ ns: 'llm-pi-ai', value: { providers: { 'zai-coding-cn': { apiKeyEnv: 'ZAI_KEY' } } } })

    const warns: string[] = []
    const disposeExporter = app.logger.exporter({
      levels: { default: 3 },
      export(message) {
        if (message.type === 'warn') {
          warns.push(message.args.map(String).join(' '))
        }
      },
    })

    try {
      await app.plugin(plugin, { quota: { enabled: false } })
      expect(app.registry.has(plugin)).toBe(true)
      expect(warns.some(msg => msg.includes('config.quota') && msg.includes('deprecated'))).toBe(true)

      await app.plugin(quotaPlugin, { enabled: true })
      expect(app.registry.has(quotaPlugin)).toBe(true)

      await vi.waitFor(() => {
        // Both `token-usage` and `token-usage-quota` (which owns volatile `customQuotas`)
        // register `{ auto: false }` so the host renders one cohesive TokenUsageCard.
        expect(settings.configured).toHaveLength(2)
      }, { timeout: 5_000 })
      expect(settings.configured.every(entry => entry.auto === false)).toBe(true)
      expect(describeSpy).not.toHaveBeenCalled()
    } finally {
      disposeExporter()
      app.registry.delete(quotaPlugin)
      app.registry.delete(plugin)
    }
  })

  it('re-runs the section-driven start on loader/volatile-update, idempotently', async () => {
    const app = new Context()
    await app.plugin(MockSessionPersistence)
    await app.plugin(MockSessions)
    await app.plugin(plugin, {})

    // A volatile commit notification (the browser card saved) re-runs the
    // section-driven start; the idempotent start makes repeated events no-ops.
    app.emit('loader/volatile-update', [['pricingRegion']])
    app.emit('loader/volatile-update', [['path']])

    await vi.waitFor(() => {
      expect(app.registry.has(plugin)).toBe(true)
      expect(existsSync(join(tempHome, 'token-usage'))).toBe(true)
    }, { timeout: 5_000 })
    app.registry.delete(plugin)
  })
})
