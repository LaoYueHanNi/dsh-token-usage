/**
 * Browser half of the token-usage plugin. Two registrations share one
 * dictionary pair: the Token Usage stats page on the settings surface (data
 * from the host half's stats route, `/token-usage/stats`), and the plugin
 * configuration card on the Plugins tab (the `token-usage` settings
 * namespace — the data directory and the pricing region — edited through
 * the settings scope, with the relocation progress polled from
 * `/token-usage/migration`). The card's browse button rides the shell's
 * workspace navigation service (`ctx.uiWorkspace.pickDirectory`), the same
 * native directory picker the workspace flows use. Export discipline: the
 * /client entry exposes only what cordis loading needs.
 *
 * @module token-usage/client
 */

// dsh-client-runtime is long gone; its ClientContext was a plain alias of
// the cordis Context, so the type comes from cordis directly.
// Type-only: pulls the ctx.slots declaration merge (owned by ui-renderer,
// whose published types no longer re-declare it through ui-session).
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: pulls ctx.uiWorkspace (directory picker) into this program.
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
// Type-only: pulls the ui-settings SlotMap merge ('settings.section') and the
// owner-share type into this program.
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
// Type-only: pulls the ui-sidebar SlotMap merge ('sidebar.panellist.actions',
// dsh 0.2.1-rc.3+) into this program.
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
// Type-only: pulls the ui-layout SlotMap merge ('main' keyed) and the
// MainPanelId brand the layout service's selectPanel takes.
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { UseSidebarRightTabInfoLike } from './usage-dock.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /**
     * A bundle's own configuration on the Plugins page, keyed by package name.
     */
    'plugins.bundle.config': { kind: 'keyed'; scope: 'root'; owner: { readonly view: 'summary' | 'page' } }
    /**
     * Per-tool Chat conversation row view, keyed by wire tool name (`ui-tool`).
     */
    'tool.call.toolview': { kind: 'keyed'; scope: 'session'; owner: Record<string, unknown> }
    /**
     * Keyed Chat conversation node renderer (`ui-chat`).
     */
    'conversation.chat.node': { kind: 'keyed'; scope: 'session'; owner: Record<string, unknown> }
    /**
     * Right-sidebar tab body, keyed by tab definition id (`ui-sidebar-right`).
     */
    'sidebar.right.pane.tab': {
      kind: 'keyed'
      scope: 'session'
      hookContext: unknown
      inject: {
        hooks: {
          tabInfo: (...args: never[]) => UseSidebarRightTabInfoLike
        }
      }
    }
    /**
     * Right-sidebar tab title, keyed by tab definition id (`ui-sidebar-right`).
     */
    'sidebar.right.pane.tab.title': {
      kind: 'keyed'
      scope: 'session'
      hookContext: unknown
      inject: {
        hooks: {
          tabInfo: (...args: never[]) => UseSidebarRightTabInfoLike
        }
      }
    }
  }
}
// Type-only: pulls the ui-conversation SlotMap merge ('conversation.view')
// so the Usage view tab registers against the same slot the Chat and
// Trajectory tabs live in. No runtime import — the slot service provides
// the standard kit (useSession/useSessions/useProjection/sessionId).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ConversationFocus } from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: pulls the locale service's Context merge (ctx.locale) and the
// shared `common` vocabulary into the `t` seat's key domain.
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-client-connection/client'

interface WorkspaceItemLike {
  readonly workspaceId: string
  readonly sessionIds: readonly SessionId[]
}

interface WorkspaceSnapshotLike {
  readonly items: readonly WorkspaceItemLike[]
  readonly phase?: 'pending' | 'ready'
}

interface WorkspacesLike {
  readonly list?: {
    getSnapshot(): WorkspaceSnapshotLike
  }
}
import {
  CardForm, createFallbackTarget,
  type CardFormTarget, type ContextHealthFeatureSource, type ContextHealthSectionValue, type SectionValue,
} from './card-form.ts'
export type { ContextHealthFeatureSource }
import { CostPill } from './CostPill.tsx'
import {
  IMAGE_COMPRESSED_EVENT_TYPE,
  ImageCompressedNodeView,
  ImageCompressionPill,
  parseImageCompressedEvent,
  type ImageCompressedRecord,
  type SessionEventSourceLike,
} from './ImageCompressedViews.tsx'
import {
  CompactContextToolRow,
  ContextAdvisoryNodeView,
  DeferCompactionToolRow,
  type ContextAdvisoryChatNodeData,
} from './CompactionToolRows.tsx'
import type { ManualCompactResult } from './ContextHealthCard.tsx'
import { PanellistMoreEntry } from './PanellistMoreEntry.tsx'
import { PanellistPinEntry } from './PanellistPinEntry.tsx'
import { SidebarSummaryCard } from './SidebarSummaryCard.tsx'
import { SidebarSummaryController } from './sidebar-summary-controller.ts'
import { resolveAlertsConfig } from '../alerts.ts'
import type { AlertsConfig, BudgetConfig } from '../wire.ts'
import { formatProactiveAlertCopy } from './proactive-alert-copy.ts'
import { ProactiveAlertsController } from './proactive-alerts-controller.ts'
import {
  ComposerBudgetBlocker,
  type ComposerBlocksLike,
  type ComposerBudgetBlockInfo,
} from './composer-budget-blocker.ts'
import { ProactiveAlertHost } from './ProactiveAlertToast.tsx'
import { QuotaButton, type ModelSelectionSource } from './QuotaButton.tsx'
import { TokenUsageCard } from './TokenUsageCard.tsx'
import { TokenUsageSection } from './TokenUsageSection.tsx'
import { UsagePanelPage } from './UsagePanelPage.tsx'
import { createHostPluginUpdater, type PluginManagerRemoteLike } from './update-client.ts'
import { createElement } from 'react'
import {
  DockFallbackNoticeToast,
  UsagePluginIcon,
  UsageRailTitle,
  UsageRailView,
  createBetterSidebarUsageRailComponent,
} from './UsageRailView.tsx'
import { UsageView } from './UsageView.tsx'
import { USAGE_RAIL_TAB_ID, UsageDockController } from './usage-dock.ts'
import { clearUsageViewCache } from './usage-view-cache.ts'
import {
  budgetChanged,
  excludedCostProvidersChanged,
  peakRulesChanged,
  pricingTableChanged,
  providerCostMultipliersChanged,
} from './pricing-associations.ts'
import { updateUiPrefs } from './ui-prefs.ts'
import { en, NS, zh } from './locales.ts'

/**
 * Namespace of the token-usage settings section. Spelled here rather than
 * imported: a client package must not depend on a Host package.
 */
const TOKEN_USAGE_NS = 'token-usage'

/** Settings namespace of the context-health & active-compaction sub-component. */
const CONTEXT_HEALTH_NS = 'token-usage-context-health'

/**
 * Main-panel id shared by the sidebar "More" menu row and the page it
 * opens. The `main` slot's key domain is open (keyed); the branded
 * assertion names the panel for the layout service's selectPanel.
 */
const USAGE_PANEL_ID = 'token-usage' as MainPanelId

/**
 * Candidate keys under which the Host may serve this plugin's settings
 * form: the entry id (the namespace) first, the full package name as a
 * fallback for a host that keyed it by package instead.
 */
const CONFIG_FORM_KEYS = [TOKEN_USAGE_NS, '@laoyuehanni/dsh-token-usage'] as const
const CONTEXT_HEALTH_FORM_KEYS = [CONTEXT_HEALTH_NS, '@laoyuehanni/dsh-token-usage/context-health'] as const

/** Minimal describe-mirror face: the served namespaces, subscription, first read. */
interface DescribeMirrorLike {
  getSnapshot(): { view?: { namespaces?: ReadonlyArray<{ ns: string }> } }
  subscribe(listener: () => void): () => void
  ensure?(): Promise<void>
}

/** The `configForms` service face as this plugin consumes it. */
interface ConfigFormsLike {
  /** Entry-id keyed form controller; the host NEVER returns undefined. */
  get<T>(entryId: string): CardFormTarget<T>
  /** The shared describe mirror the forms derive from. */
  describe?(): DescribeMirrorLike | undefined
}

/**
 * Resolve the form target from the describe mirror's LIVE namespace list.
 * `ConfigForms.get()` unconditionally creates and caches a controller for
 * ANY key — it never returns undefined — so key validity must come from the
 * namespaces the mirror actually serves. A `get()` on a key the mirror does
 * not list yields a controller stuck at 'unavailable' forever, and the card
 * renders nothing. No view yet (mirror still loading) answers undefined so
 * the caller keeps its current target.
 */
const resolveConfigFormsTarget = (forms: ConfigFormsLike): CardFormTarget<SectionValue> | undefined => {
  const namespaces = typeof forms.describe === 'function'
    ? forms.describe()?.getSnapshot()?.view?.namespaces
    : undefined
  if (namespaces === undefined) return undefined
  const served = CONFIG_FORM_KEYS.find(key => namespaces.some(row => row.ns === key))
  return served === undefined ? undefined : forms.get<SectionValue>(served)
}

const resolveContextHealthTarget = (
  forms: ConfigFormsLike,
): { ready: boolean; target?: CardFormTarget<ContextHealthSectionValue> } => {
  const namespaces = typeof forms.describe === 'function'
    ? forms.describe()?.getSnapshot()?.view?.namespaces
    : undefined
  if (namespaces === undefined) return { ready: false }
  const served = CONTEXT_HEALTH_FORM_KEYS.find(key => namespaces.some(row => row.ns === key))
  return served === undefined
    ? { ready: true }
    : { ready: true, target: forms.get<ContextHealthSectionValue>(served) }
}

/** Minimal SyncedConfig reference face (DSH 0.2.2+ @deepseek-ai/dsh-client-config). */
export interface SyncedConfigRefLike<T = unknown> {
  get(): T
  subscribe(listener: () => void): () => void
}

/**
 * Minimal SyncedConfig map passed as the second argument of `apply(ctx, config)`
 * on DSH 0.3.0+ hosts that project Host `.volatile()` fields to the browser.
 */
export interface SyncedConfigLike {
  readonly sidebarPinned?: SyncedConfigRefLike<boolean | undefined>
  readonly sidebarSummaryEnabled?: SyncedConfigRefLike<boolean | undefined>
  readonly settingsSectionEnabled?: SyncedConfigRefLike<boolean | undefined>
  readonly contextHealthEnabled?: SyncedConfigRefLike<boolean | undefined>
  readonly pricingRegion?: SyncedConfigRefLike<'domestic' | 'overseas' | undefined>
  readonly budget?: SyncedConfigRefLike<BudgetConfig | undefined>
  readonly excludedCostProviders?: SyncedConfigRefLike<readonly string[] | undefined>
  readonly providerCostMultipliers?: SyncedConfigRefLike<Readonly<Record<string, number>> | undefined>
  readonly peakRules?: SyncedConfigRefLike<readonly import('../wire.ts').PeakRuleOverride[] | undefined>
  readonly alerts?: SyncedConfigRefLike<AlertsConfig | undefined>
}

const hasSyncedRef = <T>(ref: SyncedConfigRefLike<T> | undefined): ref is SyncedConfigRefLike<T> =>
  ref !== undefined && typeof ref.get === 'function' && typeof ref.subscribe === 'function'

/** Required services: the slot registry, the locale dictionaries, the
 * workspace navigation service (its native directory picker backs the card's
 * browse button), and the session controller (the stats page's Ctrl+click
 * session jump reads the list and opens the target). The configuration
 * source (`configForms`) attaches dynamically. */
export const inject = ['slots', 'locale', 'connection', 'remote', 'uiWorkspace', 'sessions', 'workspaces']

/**
 * Register the dictionary pair, then the settings page and the plugin
 * configuration card once the shell's declarations are on the ledger.
 * @param ctx - client root context.
 * @param config - optional SyncedConfig map projected from Host `.volatile()` fields.
 */
export function apply(ctx: ClientContext, config?: SyncedConfigLike): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'token-usage: dictionaries')
  // Stable per-namespace translate reading the active locale at call time;
  // the label thunk re-evaluates it per read, so the nav row follows switches.
  const t = ctx.locale.bind(NS)
  // The stats page's session jump: the pure predicate drives the Ctrl-hover
  // affordance (a session outside the controller's list — archived, or a
  // pre-install log row the list never saw — renders no dashed underline and
  // refuses the click), and the jump closes the settings panel and opens the
  // session via uiWorkspace.openSession.
  const getSessions = (): ISessions | undefined =>
    (ctx.get?.('sessions') as ISessions | undefined) ?? (ctx as unknown as { sessions?: ISessions }).sessions
  const getUiWorkspace = (): UiWorkspace | undefined =>
    (ctx.get?.('uiWorkspace') as UiWorkspace | undefined) ?? (ctx as unknown as { uiWorkspace?: UiWorkspace }).uiWorkspace
  const getWorkspaces = (): WorkspacesLike | undefined =>
    (ctx.get?.('workspaces') as WorkspacesLike | undefined) ?? (ctx as unknown as { workspaces?: WorkspacesLike }).workspaces

  const isSessionInController = (id: string): boolean => {
    const list = getSessions()?.list?.getSnapshot()
    return list?.byId?.[id as SessionId] !== undefined
  }

  const isWorkspaceAlive = (id: string): boolean => {
    const ws = getWorkspaces()?.list?.getSnapshot()
    if (!ws || ws.phase === 'pending') return true
    const sid = id as SessionId
    return ws.items.some(item => item.sessionIds.includes(sid))
  }

  const sessionListed = (id: string): boolean => {
    return isSessionInController(id) && isWorkspaceAlive(id)
  }

  const openSession = (id: string): { ok: boolean; reason?: 'workspaceDeleted' | 'sessionNotFound' } => {
    if (!isSessionInController(id)) return { ok: false, reason: 'sessionNotFound' }
    if (!isWorkspaceAlive(id)) return { ok: false, reason: 'workspaceDeleted' }
    getUiWorkspace()?.openSession(id as SessionId)
    return { ok: true }
  }

  // DSH 0.4+ (and 0.3.0-rc.4+) subagent jump: resolve a durable direct-parent
  // SubagentAddress via `ctx.sessions.subagentAddress(id)` and open it through
  // `ctx.uiWorkspace.openSession(address)`. Silently unavailable on hosts
  // lacking either method or when the address is not yet discovered.
  const resolveSubagentAddress = (id: string): unknown => {
    if (id === '') return undefined
    const sessions = getSessions() as { subagentAddress?: (sid: SessionId) => unknown } | undefined
    if (typeof sessions?.subagentAddress !== 'function') return undefined
    try {
      return sessions.subagentAddress(id as SessionId)
    } catch {
      return undefined
    }
  }

  const canOpenSubagent = (id: string): boolean => {
    const uiWs = getUiWorkspace() as { openSession?: (target: unknown) => void } | undefined
    if (typeof uiWs?.openSession !== 'function') return false
    return resolveSubagentAddress(id) !== undefined
  }

  const openSubagentSession = (id: string): void => {
    const uiWs = getUiWorkspace() as { openSession?: (target: unknown) => void } | undefined
    if (typeof uiWs?.openSession !== 'function') return
    const address = resolveSubagentAddress(id)
    if (address === undefined) return
    uiWs.openSession(address)
  }

  // The main panel the sidebar entries open (the `main` keyed slot, an older
  // shell declaration than the sidebar regions). It rides ctx.slots.inject
  // WAITING on the shell's declaration — a shell without it never runs the
  // callback, so the page degrades silently and the settings section below
  // stays the only entry. The layout seat is resolved at click time (dynamic
  // like configForms below, never a top-level inject dependency): the sidebar
  // entries open this panel, and the page's session jump returns to the
  // conversation. The settings section and the two sidebar entries (the
  // More-menu row and the resident pinned row) register further down in
  // syncEntries — their registrations come and go with the
  // `settingsSectionEnabled` and `sidebarPinned` settings.
  const selectMainPanel = (id: MainPanelId | null): void => {
    ;(ctx.get?.('layout') as { selectPanel?: (id: MainPanelId | null) => void } | undefined)?.selectPanel?.(id)
  }
  // Navigate to this plugin's settings card (where full scan lives) via the
  // host pluginNavigation seam.
  const openPluginSettings = (): void => {
    const pluginNav = ctx.get('pluginNavigation' as never) as {
      openBundle?: (bundleName: string) => void
    } | undefined
    pluginNav?.openBundle?.('@laoyuehanni/dsh-token-usage')
  }

  // Configuration source resolution: ctx.configForms provides the ConfigForm
  // (keyed by the entry id the describe mirror actually serves; see
  // resolveConfigFormsTarget). Before the service mounts, the placeholder
  // target keeps the card inert instead of throwing.
  const lookupCurrentTargets = (): {
    main?: CardFormTarget<SectionValue>
    contextHealth?: CardFormTarget<ContextHealthSectionValue>
    contextHealthMirrorReady: boolean
  } => {
    const configForms = ctx.get('configForms') as ConfigFormsLike | undefined
    if (configForms && typeof configForms.get === 'function') {
      const ch = resolveContextHealthTarget(configForms)
      return {
        ...(resolveConfigFormsTarget(configForms) !== undefined ? { main: resolveConfigFormsTarget(configForms)! } : {}),
        ...(ch.target !== undefined ? { contextHealth: ch.target } : {}),
        contextHealthMirrorReady: ch.ready,
      }
    }
    return { contextHealthMirrorReady: false }
  }

  const initialTargets = lookupCurrentTargets()
  let activeTarget: CardFormTarget<SectionValue> = initialTargets.main ?? createFallbackTarget<SectionValue>()
  const fallbackContextHealthTarget = createFallbackTarget<ContextHealthSectionValue>()
  let activeContextHealthTarget: CardFormTarget<ContextHealthSectionValue> = initialTargets.contextHealth ?? fallbackContextHealthTarget
  let contextHealthSubcomponentSeen = initialTargets.contextHealth !== undefined
  let contextHealthSubcomponentMissingAfterSeen = false
  const targetListeners = new Set<() => void>()
  const contextHealthTargetListeners = new Set<() => void>()
  let unsubActive: (() => void) | undefined = activeTarget.subscribe(() => {
    for (const listener of targetListeners) listener()
  })
  let unsubActiveContextHealth: (() => void) | undefined = activeContextHealthTarget.subscribe(() => {
    for (const listener of contextHealthTargetListeners) listener()
  })

  const switchTarget = (next: CardFormTarget<SectionValue>): void => {
    if (next === activeTarget) return
    unsubActive?.()
    activeTarget = next
    unsubActive = activeTarget.subscribe(() => {
      for (const listener of targetListeners) listener()
    })
    for (const listener of targetListeners) listener()
  }

  const switchContextHealthTarget = (next: CardFormTarget<ContextHealthSectionValue>): void => {
    if (next === activeContextHealthTarget) return
    unsubActiveContextHealth?.()
    activeContextHealthTarget = next
    unsubActiveContextHealth = activeContextHealthTarget.subscribe(() => {
      for (const listener of contextHealthTargetListeners) listener()
    })
    for (const listener of contextHealthTargetListeners) listener()
  }

  ctx.inject(['configForms'], (configCtx) => {
    configCtx.effect(() => {
      const forms = configCtx.get('configForms') as ConfigFormsLike | undefined
      if (!forms || typeof forms.get !== 'function') return () => {}
      // The describe mirror loads asynchronously (its first snapshot holds no
      // view), so besides resolving now, follow the mirror: the moment the
      // namespace appears — or the host re-keys it — re-resolve and bind.
      const mirror = typeof forms.describe === 'function' ? forms.describe() : undefined
      const resolve = (): void => {
        const target = resolveConfigFormsTarget(forms)
        if (target !== undefined) switchTarget(target)
        const ch = resolveContextHealthTarget(forms)
        if (ch.ready) {
          if (ch.target !== undefined) {
            contextHealthSubcomponentSeen = true
            contextHealthSubcomponentMissingAfterSeen = false
            switchContextHealthTarget(ch.target)
          } else {
            if (contextHealthSubcomponentSeen) contextHealthSubcomponentMissingAfterSeen = true
            switchContextHealthTarget(fallbackContextHealthTarget)
          }
        }
      }
      resolve()
      void mirror?.ensure?.()
      const unsubscribe = mirror?.subscribe(() => { resolve() })
      return () => { unsubscribe?.() }
    }, 'token-usage: configForms dynamic target')
  })

  const dynamicTarget: CardFormTarget<SectionValue> = {
    getSnapshot: () => activeTarget.getSnapshot(),
    subscribe: (listener) => {
      targetListeners.add(listener)
      return () => { targetListeners.delete(listener) }
    },
    set: (field, value) => activeTarget.set(field, value),
    unset: (field) => activeTarget.unset(field),
  }

  const dynamicContextHealthTarget: CardFormTarget<ContextHealthSectionValue> = {
    getSnapshot: () => activeContextHealthTarget.getSnapshot(),
    subscribe: (listener) => {
      contextHealthTargetListeners.add(listener)
      return () => { contextHealthTargetListeners.delete(listener) }
    },
    set: (field, value) => activeContextHealthTarget.set(field, value),
    unset: (field) => activeContextHealthTarget.unset(field),
  }

  const pinnedRef = hasSyncedRef(config?.sidebarPinned) ? config.sidebarPinned : undefined
  const summaryRef = hasSyncedRef(config?.sidebarSummaryEnabled) ? config.sidebarSummaryEnabled : undefined
  const sectionRef = hasSyncedRef(config?.settingsSectionEnabled) ? config.settingsSectionEnabled : undefined
  const contextHealthRef = hasSyncedRef(config?.contextHealthEnabled) ? config.contextHealthEnabled : undefined
  const pricingRegionRef = hasSyncedRef(config?.pricingRegion) ? config.pricingRegion : undefined
  const budgetRef = hasSyncedRef(config?.budget) ? config.budget : undefined
  const excludedProvidersRef = hasSyncedRef(config?.excludedCostProviders) ? config.excludedCostProviders : undefined
  const providerMultipliersRef = hasSyncedRef(config?.providerCostMultipliers) ? config.providerCostMultipliers : undefined
  const peakRulesRef = hasSyncedRef(config?.peakRules) ? config.peakRules : undefined
  const alertsRef = hasSyncedRef(config?.alerts) ? config.alerts : undefined

  const readContextHealthEnabled = (): boolean => {
    const chSnap = activeContextHealthTarget.getSnapshot()
    if (chSnap.status === 'ready') {
      if (chSnap.value?.contextHealthEnabled !== undefined) {
        return chSnap.value.contextHealthEnabled === true
      }
      return contextHealthRef?.get() === true
    }
    if (contextHealthSubcomponentMissingAfterSeen) return false
    return contextHealthRef?.get() === true
  }
  let currentContextHealthEnabled = readContextHealthEnabled()
  const contextHealthListeners = new Set<() => void>()
  const notifyContextHealth = (): void => {
    const next = readContextHealthEnabled()
    if (next === currentContextHealthEnabled) return
    currentContextHealthEnabled = next
    for (const listener of [...contextHealthListeners]) listener()
  }
  const contextHealthFeature: ContextHealthFeatureSource = {
    getSnapshot: () => readContextHealthEnabled(),
    subscribe: (listener) => {
      contextHealthListeners.add(listener)
      return () => { contextHealthListeners.delete(listener) }
    },
  }

  const pluginManagerSources = new Map<'remote:pluginManager' | 'remote.pluginManager', PluginManagerRemoteLike>()
  let injectedPluginManager: PluginManagerRemoteLike | undefined
  const pluginManagerListeners = new Set<() => void>()
  const syncPluginManager = (): void => {
    const next = pluginManagerSources.get('remote:pluginManager')
      ?? pluginManagerSources.get('remote.pluginManager')
    if (next === injectedPluginManager) return
    injectedPluginManager = next
    for (const listener of [...pluginManagerListeners]) listener()
  }
  const attachPluginManagerSeam = (
    pmCtx: ClientContext,
    key: 'remote:pluginManager' | 'remote.pluginManager',
  ): void => {
    pmCtx.effect(() => {
      const direct = pmCtx.get?.(key as never) as PluginManagerRemoteLike | undefined
      const remote = (pmCtx.get?.('remote') as { pluginManager?: PluginManagerRemoteLike } | undefined)
        ?? (pmCtx as unknown as { remote?: { pluginManager?: PluginManagerRemoteLike } }).remote
      const pm = (typeof direct === 'object' && direct !== null ? direct : undefined) ?? remote?.pluginManager
      if (pm !== undefined) {
        pluginManagerSources.set(key, pm)
      } else {
        pluginManagerSources.delete(key)
      }
      syncPluginManager()
      return () => {
        pluginManagerSources.delete(key)
        syncPluginManager()
      }
    }, `token-usage: ${key} seam`)
  }
  // DSH 0.4.0+ standardizes affiliated service keys to colon syntax (`remote:pluginManager`),
  // while DSH 0.2/0.3 hosts only recognize dot syntax (`remote.pluginManager`). Register both
  // and deduplicate so the update bridge works across all generations even after P19 removal.
  ctx.inject(['remote:pluginManager' as never], (pmCtx) => attachPluginManagerSeam(pmCtx, 'remote:pluginManager'))
  ctx.inject(['remote.pluginManager' as never], (pmCtx) => attachPluginManagerSeam(pmCtx, 'remote.pluginManager'))
  const pluginUpdater = createHostPluginUpdater(ctx, {
    getPluginManager: () => injectedPluginManager,
    subscribe: (listener) => {
      pluginManagerListeners.add(listener)
      return () => { pluginManagerListeners.delete(listener) }
    },
  })

  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: USAGE_PANEL_ID,
    locale: NS,
    inject: () => ({
      sessionListed,
      openSession,
      openPluginSettings,
      configTarget: dynamicTarget,
      contextHealthFeature,
      pluginUpdater,
      returnToConversation: () => selectMainPanel(null),
    }),
  }, UsagePanelPage))

  // The Usage view tab: one entry of the conversation view ring (beside the
  // built-in Chat tab and the Trajectory tab from ui-trajectory, rendered
  // by the session header's tab ring, one at a time). Registration is the
  // same trajectory pattern — a label thunk follows the active locale, and
  // the component reads the session through the standard kit.
  const ensureHistoryThrough = async (targetSessionId: SessionId, seq: number): Promise<void> => {
    const sessions = getSessions() as {
      binding?: (id: SessionId) => {
        session?: {
          loadThrough?: (targetSeq: number) => Promise<void>
        }
      } | undefined
    } | undefined
    const session = sessions?.binding?.(targetSessionId)?.session
    if (typeof session?.loadThrough === 'function') {
      await session.loadThrough(seq).catch(() => undefined)
    }
  }
  const compactSession = async (targetSessionId: SessionId): Promise<ManualCompactResult> => {
    const sessions = getSessions() as {
      binding?: (id: SessionId) => {
        session?: {
          command?: (line: string) => Promise<
            | { ok: true; value: { matched: boolean } }
            | { ok: false; error?: { message?: string } }
          >
        }
      } | undefined
    } | undefined
    const session = sessions?.binding?.(targetSessionId)?.session
    if (typeof session?.command !== 'function') {
      return { ok: false }
    }
    try {
      const result = await session.command('/compact')
      if (!result.ok) {
        const message = result.error?.message
        return message !== undefined ? { ok: false, error: message } : { ok: false }
      }
      if (!result.value.matched) {
        return { ok: false }
      }
      return { ok: true }
    } catch (error: unknown) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
  const dockController = new UsageDockController({
    getLayout: () => ctx.get?.('layout') as { selectPanel?: (id: null) => void } | undefined,
    getTabTitle: () => t('view.usage'),
    getTabDescription: () => t('view.railDescription'),
    getTabIcon: (size: number) => createElement(UsagePluginIcon, { size, 'aria-hidden': true }),
    nativeGuideIcon: UsagePluginIcon,
    getExpandFallbackMessage: () => t('view.expandFallback'),
  })
  ctx.slots.inject('conversation.view', () => ctx.slots.register({
    name: 'conversation.view',
    id: 'usage',
    order: 20,
    label: () => t('view.usage'),
    locale: NS,
    inject: (sessionId: SessionId) => ({
      ensureHistoryThrough: (seq: number) => ensureHistoryThrough(sessionId, seq),
      compactSession: () => compactSession(sessionId),
      contextHealthFeature,
      dockAvailableSource: dockController.availableSource,
      onDockToRail: (openView?: ((view: string, focus: ConversationFocus) => void) | undefined) =>
        dockController.dockToRail(sessionId, openView),
      onExpandToInline: () => dockController.expandToInline(sessionId),
      onInlineMounted: (sid: SessionId, openView: ((view: string, focus: ConversationFocus) => void) | undefined) =>
        dockController.onInlineMounted(sid, openView),
      viewStateStore: dockController,
      canOpenSubagent,
      onOpenSubagent: openSubagentSession,
    }),
  }, UsageView))

  const registerNativeRailSlots = (): (() => void) => {
    let bodyRegDispose: (() => void) | undefined
    let titleRegDispose: (() => void) | undefined
    const disposeBodyInject = ctx.slots.inject('sidebar.right.pane.tab', () => {
      const dispose = ctx.slots.register({
        name: 'sidebar.right.pane.tab',
        key: USAGE_RAIL_TAB_ID,
        locale: NS,
        inject: (sessionId: SessionId) => ({
          ensureHistoryThrough: (seq: number) => ensureHistoryThrough(sessionId, seq),
          dockController,
          canOpenSubagent,
          onOpenSubagent: openSubagentSession,
        }),
      }, UsageRailView)
      bodyRegDispose = dispose
      return () => {
        if (bodyRegDispose === dispose) bodyRegDispose = undefined
        dispose()
      }
    })
    const disposeTitleInject = ctx.slots.inject('sidebar.right.pane.tab.title', () => {
      const dispose = ctx.slots.register({
        name: 'sidebar.right.pane.tab.title',
        key: USAGE_RAIL_TAB_ID,
        locale: NS,
      }, UsageRailTitle)
      titleRegDispose = dispose
      return () => {
        if (titleRegDispose === dispose) titleRegDispose = undefined
        dispose()
      }
    })
    return () => {
      disposeTitleInject()
      titleRegDispose?.()
      titleRegDispose = undefined
      disposeBodyInject()
      bodyRegDispose?.()
      bodyRegDispose = undefined
    }
  }

  const betterSidebarComponent = createBetterSidebarUsageRailComponent({
    dockController,
    getSessions,
    getCurrentSessionSource: () => (ctx.get?.('uiSession' as never) as {
      readonly adapter?: {
        readonly current?: {
          getSnapshot(): { readonly key?: string | undefined } | undefined
          subscribe(listener: () => void): () => void
        }
      }
    } | undefined)?.adapter?.current,
    canOpenSubagent,
    onOpenSubagent: openSubagentSession,
    t,
  })
  const disposeDock = dockController.connect(ctx, {
    registerNativeSlots: registerNativeRailSlots,
    betterSidebarComponent,
  })
  ctx.effect(() => () => { disposeDock() }, 'token-usage: dock controller')

  let budgetScrollTimer: ReturnType<typeof setTimeout> | undefined
  const openBudgetSettings = (): void => {
    openPluginSettings()
    if (typeof document === 'undefined') return
    if (budgetScrollTimer !== undefined) {
      clearTimeout(budgetScrollTimer)
      budgetScrollTimer = undefined
    }
    // Plugin settings view & README mount asynchronously after navigation; wait until
    // the budget section is mounted and its layout position settles before scrolling once.
    let attempts = 0
    let lastTop: number | undefined
    const MAX_ATTEMPTS = 25
    const tryScroll = (): void => {
      budgetScrollTimer = undefined
      const target = document.querySelector<HTMLElement>('[data-budget-section]')
      const rect = target?.getBoundingClientRect()
      if (target !== null && rect !== undefined && rect.height > 0) {
        const currentTop = Math.round(rect.top)
        if (lastTop !== undefined && Math.abs(currentTop - lastTop) <= 2) {
          target.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
          return
        }
        lastTop = currentTop
      }
      attempts += 1
      if (attempts < MAX_ATTEMPTS) {
        budgetScrollTimer = setTimeout(tryScroll, 80)
      } else if (target !== null) {
        target.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
      }
    }
    budgetScrollTimer = setTimeout(tryScroll, 80)
  }

  const getUiSessionCurrentSource = () => (ctx.get?.('uiSession' as never) as {
    readonly adapter?: {
      readonly current?: {
        getSnapshot(): { readonly key?: string | undefined } | undefined
        subscribe?(listener: () => void): () => void
      }
    }
  } | undefined)?.adapter?.current

  const getActiveSessionId = (): string | undefined => {
    const fromAdapter = getUiSessionCurrentSource()?.getSnapshot()?.key
    if (typeof fromAdapter === 'string' && fromAdapter !== '') return fromAdapter
    const snap = getSessions()?.list?.getSnapshot() as {
      readonly current?: unknown
      readonly byId?: Readonly<Record<string, { readonly id?: unknown; readonly retainedBy?: { readonly mainView?: number } }>>
    } | undefined
    if (typeof snap?.current === 'string' && snap.current !== '') return snap.current
    if (snap?.byId !== undefined) {
      for (const item of Object.values(snap.byId)) {
        if ((item.retainedBy?.mainView ?? 0) > 0 && typeof item.id === 'string' && item.id !== '') {
          return item.id
        }
      }
    }
    return undefined
  }

  const modelDirectory: { service: ModelSelectionSource | undefined } = { service: undefined }
  let contextHealthNavTimer: ReturnType<typeof setTimeout> | undefined
  const openContextHealth = (targetSessionId: string): void => {
    const activeId = getActiveSessionId()
    if (targetSessionId !== '' && targetSessionId !== activeId && sessionListed(targetSessionId)) {
      const result = openSession(targetSessionId)
      if (result.ok) {
        selectMainPanel(null)
        return
      }
    }
    const wantContextTab = readContextHealthEnabled()
    if (wantContextTab) {
      updateUiPrefs({ pageView: 'context' })
    }
    selectMainPanel(USAGE_PANEL_ID)
    if (!wantContextTab || typeof document === 'undefined') return
    if (contextHealthNavTimer !== undefined) {
      clearTimeout(contextHealthNavTimer)
      contextHealthNavTimer = undefined
    }
    const expectedLabel = t('page.view.context')
    const tablistLabel = t('page.viewSwitch.label')
    let attempts = 0
    const MAX_ATTEMPTS = 20
    const trySelectContextTab = (): void => {
      contextHealthNavTimer = undefined
      const tabs = document.querySelectorAll<HTMLButtonElement>(
        `[role="tablist"][aria-label="${tablistLabel}"] [role="tab"]`,
      )
      for (const tab of tabs) {
        if (tab.textContent?.trim() === expectedLabel) {
          if (tab.getAttribute('aria-selected') !== 'true') tab.click()
          return
        }
      }
      attempts += 1
      if (attempts < MAX_ATTEMPTS) {
        contextHealthNavTimer = setTimeout(trySelectContextTab, 80)
      }
    }
    contextHealthNavTimer = setTimeout(trySelectContextTab, 40)
  }

  const subscribeSessionChanges = (listener: () => void): (() => void) => {
    const list = getSessions()?.list as { subscribe?: (cb: () => void) => () => void } | undefined
    const unsubList = typeof list?.subscribe === 'function' ? list.subscribe(listener) : undefined
    const currentSource = getUiSessionCurrentSource()
    const unsubCurrent = typeof currentSource?.subscribe === 'function'
      ? currentSource.subscribe(listener)
      : undefined
    return () => {
      unsubList?.()
      unsubCurrent?.()
    }
  }

  const getModelSelection = (sid: string) => {
    try {
      return modelDirectory.service?.directoryFor(sid).store.getSnapshot().current ?? undefined
    } catch {
      return undefined
    }
  }

  const subscribeModelSelection = (sid: string, listener: () => void): (() => void) => {
    if (modelDirectory.service === undefined) return () => {}
    try {
      return modelDirectory.service.directoryFor(sid).store.subscribe(listener)
    } catch {
      return () => {}
    }
  }

  const alertsController = new ProactiveAlertsController({
    getConfig: () => resolveAlertsConfig(alertsRef?.get()),
    subscribeConfig: (listener) => alertsRef?.subscribe(listener) ?? (() => {}),
    getActiveSessionId,
    getModelSelection,
    subscribeSessionChanges,
    subscribeModelSelection,
    onOpenBudgetSettings: openBudgetSettings,
    onOpenContextHealth: openContextHealth,
    formatAlert: alert => formatProactiveAlertCopy(alert, t),
    formatTestAlert: () => ({
      title: t('alerts.test.title'),
      meta: t('alerts.test.meta'),
    }),
  })

  const formatComposerBudgetReason = (info: ComposerBudgetBlockInfo): string => {
    const exceeded = info.periods.filter(item => item.level === 'exceeded')
    const targets = exceeded.length > 0 ? exceeded : info.periods
    const hasDaily = targets.some(item => item.period === 'daily')
    const hasMonthly = targets.some(item => item.period === 'monthly')
    const period = hasDaily && hasMonthly
      ? t('composer.budgetBlocked.both')
      : hasDaily
        ? t('composer.budgetBlocked.daily')
        : t('composer.budgetBlocked.monthly')
    if (info.scope === 'provider' && info.provider !== undefined) {
      return t('composer.budgetBlocked.provider', {
        provider: info.providerDisplayName ?? info.provider,
        period,
      })
    }
    return t('composer.budgetBlocked.global', { period })
  }

  const composerBudgetBlocker = new ComposerBudgetBlocker({
    getBudgetConfig: () => ({ hasRef: budgetRef !== undefined, value: budgetRef?.get() }),
    getExcludedProviders: () => excludedProvidersRef?.get(),
    getCurrency: () => (pricingRegionRef?.get() === 'overseas' ? 'USD' : 'CNY'),
    getActiveSessionId,
    getModelSelection,
    subscribeSessionChanges,
    subscribeModelSelection,
    formatReason: formatComposerBudgetReason,
  })

  // DSH 0.4+ `ctx.conversation.blocks`: lock the active session's composer
  // input while budget hard-block is active (leaving model/provider selection
  // interactive so switching to a free/excluded provider lifts the lock at once).
  ctx.inject(['conversation' as never], (convCtx) => {
    convCtx.effect(() => {
      const conv = (convCtx.get?.('conversation' as never) as { blocks?: ComposerBlocksLike } | undefined)
        ?? (convCtx as unknown as { conversation?: { blocks?: ComposerBlocksLike } }).conversation
      const blocks = conv?.blocks
      if (blocks === undefined || typeof blocks.set !== 'function') return () => {}
      composerBudgetBlocker.setBlocks(blocks)
      return () => {
        composerBudgetBlocker.setBlocks(undefined)
      }
    }, 'token-usage: composer budget blocks seam')
  })

  const summaryController = new SidebarSummaryController({
    getActiveSessionId,
    getModelSelection,
    subscribeSessionChanges,
    subscribeModelSelection,
  })

  const isUsagePanelActive = (): boolean => {
    const layout = ctx.get?.('layout') as {
      panelInfo?: { getSnapshot?: () => { activePanelId?: unknown } }
    } | undefined
    return layout?.panelInfo?.getSnapshot?.()?.activePanelId === USAGE_PANEL_ID
  }

  const subscribeUsagePanelActive = (listener: () => void): (() => void) => {
    const layout = ctx.get?.('layout') as {
      panelInfo?: { subscribe?: (cb: () => void) => () => void }
    } | undefined
    return typeof layout?.panelInfo?.subscribe === 'function'
      ? layout.panelInfo.subscribe(listener)
      : () => {}
  }

  ctx.effect(() => {
    composerBudgetBlocker.start()
    const unsubPricing = pricingRegionRef?.subscribe(() => {
      pricingTableChanged()
      void alertsController.refreshFromServer()
      void summaryController.refreshFromServer()
      composerBudgetBlocker.onConfigChanged()
    })
    const unsubBudget = budgetRef?.subscribe(() => {
      budgetChanged()
      void alertsController.refreshFromServer()
      void summaryController.refreshFromServer()
      composerBudgetBlocker.onConfigChanged()
    })
    const unsubExcluded = excludedProvidersRef?.subscribe(() => {
      excludedCostProvidersChanged()
      void alertsController.refreshFromServer()
      void summaryController.refreshFromServer()
      composerBudgetBlocker.onConfigChanged()
    })
    const unsubMultipliers = providerMultipliersRef?.subscribe(() => {
      providerCostMultipliersChanged()
      void alertsController.refreshFromServer()
      void summaryController.refreshFromServer()
      composerBudgetBlocker.onConfigChanged()
    })
    const unsubPeakRules = peakRulesRef?.subscribe(() => {
      peakRulesChanged()
      void alertsController.refreshFromServer()
      void summaryController.refreshFromServer()
      composerBudgetBlocker.onConfigChanged()
    })
    return () => {
      unsubPricing?.()
      unsubBudget?.()
      unsubExcluded?.()
      unsubMultipliers?.()
      unsubPeakRules?.()
      if (budgetScrollTimer !== undefined) {
        clearTimeout(budgetScrollTimer)
        budgetScrollTimer = undefined
      }
      if (contextHealthNavTimer !== undefined) {
        clearTimeout(contextHealthNavTimer)
        contextHealthNavTimer = undefined
      }
      composerBudgetBlocker.dispose()
      alertsController.dispose()
      summaryController.dispose()
    }
  }, 'token-usage: proactive alerts controller')

  ctx.effect(() => ctx.slots.inject('shell.overlay', () => {
    const disposeDockFallback = ctx.slots.register({
      name: 'shell.overlay',
      id: 'token-usage-dock-fallback',
      locale: NS,
      inject: () => ({ dockController }),
    }, DockFallbackNoticeToast)
    const disposeAlerts = ctx.slots.register({
      name: 'shell.overlay',
      id: 'token-usage-proactive-alerts',
      locale: NS,
      inject: () => ({ controller: alertsController }),
    }, ProactiveAlertHost)
    return () => {
      disposeDockFallback()
      disposeAlerts()
    }
  }), 'token-usage: shell overlay')

  // The composer-dock usage pill: one entry of the
  // `conversation.composer.dock` slot list (`order: 10`, after the
  // official stats pills' `order: 0`), wearing the official pill skin so
  // the row reads as one family. The figure is the WITH-SUBAGENTS fold —
  // the one number no official surface carries; a solo session renders it
  // bare, and a subtree scope adds a quiet "with subagents" badge. The
  // click-open detail panel carries the folded token figure and cache-hit
  // rate (official pills show only the single-session token count), the
  // session / subagents split, and the per-model breakdown. The component
  // self-gates: a session with zero recorded requests renders nothing; a
  // transient fetch miss keeps the previous render.
  ctx.slots.inject('conversation.composer.dock', () => {
    const disposeCost = ctx.slots.register({
      name: 'conversation.composer.dock',
      id: 'token-usage-cost',
      order: 10,
      locale: NS,
      inject: () => ({ modelDirectory }),
    }, CostPill)
    const disposeImageComp = ctx.slots.register({
      name: 'conversation.composer.dock',
      id: 'token-usage-image-compression',
      order: 12,
      locale: NS,
      inject: () => ({
        getSessionEvents: (sessionId: SessionId): SessionEventSourceLike | undefined => {
          const sessions = ctx.get('sessions') as ISessions | undefined
          const binding = sessions?.binding?.(sessionId) as { events?: SessionEventSourceLike } | undefined
          return binding?.events
        },
      }),
    }, ImageCompressionPill)
    return () => {
      disposeCost()
      disposeImageComp()
    }
  })

  // The input-bar quota button: one entry of the `conversation.input.right`
  // slot list (the tool row's right end, before the send button — the host
  // renders slot entries left of the model chip). The button polls the
  // host's `/token-usage/quota` route for the ACTIVE session's provider and
  // self-gates: it renders nothing while the provider is undeterminable or
  // has no quota adapter, so the toolbar stays clean on unsupported
  // providers and the button reappears when a supported one takes over.
  // `order: 10` keeps it after any future lower-order utilities in the
  // same slot.
  //
  // Provider resolution follows the model CHIP: the shell's model-selection
  // service (`ctx.modelDirectories`, from ui-model-selection — the same
  // shared per-session directory the chip renders from) reports the host's
  // NEXT selection live, so the button appears the moment the user picks a
  // provider, before any request is sent. The service attaches through an
  // OPTIONAL inject — a shell without it falls back to the host's own
  // resolution (last request's provider, else the default selection).
  ctx.inject(['modelDirectories'], (modelCtx) => {
    modelCtx.effect(() => {
      modelDirectory.service = (modelCtx as unknown as { modelDirectories?: ModelSelectionSource }).modelDirectories
      alertsController.onModelDirectoryReady()
      summaryController.onModelDirectoryReady()
      composerBudgetBlocker.onModelDirectoryReady()
      return () => { modelDirectory.service = undefined }
    }, 'token-usage: model directory seam')
  })
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right',
    id: 'token-usage-quota',
    order: 10,
    locale: NS,
    inject: () => ({ modelDirectory }),
  }, QuotaButton))

  // Custom Chat rows for root-session active compaction tools: displays consent /
  // short deferral reason right on the collapsed 24px row while degrading gracefully
  // on older shells that do not declare `tool.call.toolview`.
  ctx.slots.inject('tool.call.toolview', () => {
    const disposeCompact = ctx.slots.register({
      name: 'tool.call.toolview',
      key: 'compact_context',
      locale: NS,
    }, CompactContextToolRow as never)
    const disposeDefer = ctx.slots.register({
      name: 'tool.call.toolview',
      key: 'defer_compaction',
      locale: NS,
    }, DeferCompactionToolRow as never)
    return () => {
      disposeCompact()
      disposeDefer()
    }
  })

  // Custom localized Chat row for `token-usage-context-advisory` notices:
  // exclusively claims our own `user/message` events on the `chat` target
  // (leaving Trajectory untouched) and renders them via `conversation.chat.node`
  // so the row follows the active UI locale without exposing internal `source.kind`
  // or raw English parameters. Older shells without `uiConversation.events` or
  // `conversation.chat.node` gracefully fall back to the host `ContextInjectionRow`.
  const ADVISORY_NODE_KIND = 'token-usage-context-advisory'
  ctx.slots.inject('conversation.chat.node', () => {
    const disposeView = ctx.slots.register({
      name: 'conversation.chat.node',
      key: ADVISORY_NODE_KIND,
      locale: NS,
    }, ContextAdvisoryNodeView as never)
    const convFork = ctx.inject(['uiConversation'], (convCtx) => {
      const uiConversation = (convCtx as unknown as {
        uiConversation?: {
          events?: {
            register?: (definition: unknown) => () => void
          }
        }
      }).uiConversation
      if (typeof uiConversation?.events?.register !== 'function') return
      convCtx.effect(() => uiConversation.events!.register!({
        kind: ADVISORY_NODE_KIND,
        target: 'chat',
        match: (event: unknown) => {
          const ev = event as {
            type?: unknown
            surfaceOp?: unknown
            data?: { id?: unknown; source?: { kind?: unknown } }
          }
          if (ev?.type !== 'user/message' || ev.surfaceOp !== 'append') return null
          if (ev.data?.source?.kind !== ADVISORY_NODE_KIND) return null
          return {
            id: String(ev.data.id ?? ''),
            role: 'start',
            exclusive: true,
          }
        },
        start: (_context: unknown, match: {
          event: {
            seq: number
            time: number
            data: {
              content: readonly { readonly type?: string; readonly text?: string }[]
              source: unknown
            }
          }
        }): ContextAdvisoryChatNodeData => ({
          seq: match.event.seq,
          time: match.event.time,
          content: match.event.data.content,
          source: match.event.data.source,
        }),
        update: (context: { state: ContextAdvisoryChatNodeData }) => context.state,
        buildViewNode: (context: {
          key: string
          id: string
          state?: ContextAdvisoryChatNodeData
          start?: { location?: unknown }
          matches?: readonly { location?: unknown }[]
        }) => {
          if (context.state === undefined) return null
          const location = context.start?.location ?? context.matches?.[0]?.location ?? { kind: 'unresolved' }
          return {
            key: context.key,
            kind: ADVISORY_NODE_KIND,
            id: context.id,
            target: 'chat',
            anchorSeq: context.state.seq,
            location,
            visibility: 'visible',
            groupTree: undefined,
            data: context.state,
          }
        },
      }), 'token-usage: localized chat advisory node definition')
    })
    return () => {
      void convFork.dispose()
      disposeView()
    }
  })

  // Compact inline chat notice for plugin-compressed request images
  // (`token-usage/image-compressed` ignorable events): right-aligned under
  // user bubbles, left-aligned under tool screenshot rows.
  ctx.slots.inject('conversation.chat.node', () => {
    const disposeView = ctx.slots.register({
      name: 'conversation.chat.node',
      key: IMAGE_COMPRESSED_EVENT_TYPE,
      locale: NS,
    }, ImageCompressedNodeView as never)
    const convFork = ctx.inject(['uiConversation'], (convCtx) => {
      const uiConversation = (convCtx as unknown as {
        uiConversation?: {
          events?: {
            register?: (definition: unknown) => () => void
          }
        }
      }).uiConversation
      if (typeof uiConversation?.events?.register !== 'function') return
      convCtx.effect(() => uiConversation.events!.register!({
        kind: IMAGE_COMPRESSED_EVENT_TYPE,
        target: 'chat',
        match: (event: unknown) => {
          const parsed = parseImageCompressedEvent(event as { type?: unknown; seq?: unknown; time?: unknown; data?: unknown })
          if (parsed === undefined) return null
          return {
            id: `${parsed.attachmentId}:${parsed.variantId}`,
            role: 'start',
            exclusive: true,
          }
        },
        start: (_context: unknown, match: {
          event: { type?: unknown; seq?: unknown; time?: unknown; data?: unknown }
        }): ImageCompressedRecord | undefined => parseImageCompressedEvent(match.event),
        update: (context: { state?: ImageCompressedRecord }) => context.state,
        buildViewNode: (context: {
          key: string
          id: string
          state?: ImageCompressedRecord
          start?: { location?: unknown }
          matches?: readonly { location?: unknown }[]
        }) => {
          if (context.state === undefined) return null
          const location = context.start?.location ?? context.matches?.[0]?.location ?? { kind: 'unresolved' }
          return {
            key: context.key,
            kind: IMAGE_COMPRESSED_EVENT_TYPE,
            id: context.id,
            target: 'chat',
            anchorSeq: context.state.seq,
            location,
            visibility: 'visible',
            groupTree: undefined,
            data: context.state,
          }
        },
      }), 'token-usage: image-compressed chat node definition')
    })
    return () => {
      void convFork.dispose()
      disposeView()
    }
  })

  // Sidebar entries are mutually exclusive — at most one active entry exists at
  // any time. `sidebarSummaryEnabled` takes precedence (mounting the resident
  // mini summary card in `sidebar.footer.action` and driving the zero-polling
  // controller); if the host does not declare `sidebar.footer.action`, it falls
  // back gracefully to the pinned panellist row or the More-menu row so the
  // user never loses sidebar access.
  let settingsSectionDisposer: (() => void) | undefined
  let summaryDisposer: (() => void) | undefined
  let residentDisposer: (() => void) | undefined
  let moreDisposer: (() => void) | undefined
  const syncEntries = (): void => {
    const sectionEnabled = sectionRef?.get() !== false
    if (sectionEnabled && settingsSectionDisposer === undefined) {
      try {
        settingsSectionDisposer = ctx.slots.register({
          name: 'settings.section',
          id: 'token-usage',
          order: 50,
          label: () => t('nav.label'),
          locale: NS,
          inject: () => ({ sessionListed, openSession, openPluginSettings, configTarget: dynamicTarget, pluginUpdater }),
        }, TokenUsageSection)
      } catch {
        settingsSectionDisposer = undefined
      }
    } else if (!sectionEnabled && settingsSectionDisposer !== undefined) {
      const dispose = settingsSectionDisposer
      settingsSectionDisposer = undefined
      dispose()
    }
    const wantSummary = summaryRef?.get() === true
    if (wantSummary && summaryDisposer === undefined) {
      try {
        summaryDisposer = ctx.slots.register({
          name: 'sidebar.footer.action',
          id: 'token-usage-summary',
          order: 50,
          locale: NS,
          inject: () => ({
            controller: summaryController,
            openPanel: () => selectMainPanel(USAGE_PANEL_ID),
            isPanelActive: isUsagePanelActive,
            subscribePanelActive: subscribeUsagePanelActive,
          }),
        }, SidebarSummaryCard)
        summaryController.start()
      } catch {
        summaryDisposer = undefined
        summaryController.stop()
      }
    } else if (!wantSummary && summaryDisposer !== undefined) {
      const dispose = summaryDisposer
      summaryDisposer = undefined
      summaryController.stop()
      dispose()
    }
    const summaryMounted = summaryDisposer !== undefined
    const pinned = !summaryMounted && pinnedRef?.get() === true
    if (pinned && residentDisposer === undefined) {
      try {
        residentDisposer = ctx.slots.register({
          name: 'sidebar.panellist',
          id: USAGE_PANEL_ID,
          order: 50,
          locale: NS,
          label: () => t('sidebar.label'),
        }, PanellistPinEntry)
      } catch {
        residentDisposer = undefined
      }
    } else if (!pinned && residentDisposer !== undefined) {
      const dispose = residentDisposer
      residentDisposer = undefined
      dispose()
    }
    const wantMore = !summaryMounted && !pinned
    if (wantMore && moreDisposer === undefined) {
      try {
        moreDisposer = ctx.slots.register({
          name: 'sidebar.panellist.actions',
          id: 'token-usage-more',
          order: 50,
          locale: NS,
          inject: () => ({ openPanel: () => selectMainPanel(USAGE_PANEL_ID) }),
        }, PanellistMoreEntry)
      } catch {
        moreDisposer = undefined
      }
    } else if (!wantMore && moreDisposer !== undefined) {
      const dispose = moreDisposer
      moreDisposer = undefined
      dispose()
    }
  }
  ctx.slots.inject('settings.section', () => { syncEntries(); return () => {} })
  ctx.slots.inject('sidebar.footer.action', () => { syncEntries(); return () => {} })
  ctx.slots.inject('sidebar.panellist', () => { syncEntries(); return () => {} })
  ctx.slots.inject('sidebar.panellist.actions', () => { syncEntries(); return () => {} })
  ctx.effect(() => {
    const unsubPinned = pinnedRef?.subscribe(syncEntries)
    const unsubSummary = summaryRef?.subscribe(syncEntries)
    const unsubSection = sectionRef?.subscribe(syncEntries)
    const unsubContextHealth = contextHealthRef?.subscribe(() => {
      clearUsageViewCache()
      notifyContextHealth()
    })
    contextHealthTargetListeners.add(notifyContextHealth)
    syncEntries()
    notifyContextHealth()
    return () => {
      unsubPinned?.()
      unsubSummary?.()
      unsubSection?.()
      unsubContextHealth?.()
      contextHealthTargetListeners.delete(notifyContextHealth)
      if (settingsSectionDisposer !== undefined) {
        const dispose = settingsSectionDisposer
        settingsSectionDisposer = undefined
        dispose()
      }
      if (summaryDisposer !== undefined) {
        const dispose = summaryDisposer
        summaryDisposer = undefined
        summaryController.stop()
        dispose()
      }
      if (residentDisposer !== undefined) {
        const dispose = residentDisposer
        residentDisposer = undefined
        dispose()
      }
      if (moreDisposer !== undefined) {
        const dispose = moreDisposer
        moreDisposer = undefined
        dispose()
      }
    }
  }, 'token-usage: sidebar entries sync')

  // The Plugins page dispatches keyed configuration for bundles through
  // `plugins.bundle.config` (keyed by the bundle's package name).
  const form = new CardForm(dynamicTarget, dynamicContextHealthTarget)
  const store = form.bind()
  ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
    name: 'plugins.bundle.config',
    key: '@laoyuehanni/dsh-token-usage',
    locale: NS,
    inject: () => ({
      hooks: { tokenUsageCard: store },
      ...form.actions(),
      // The shell's own directory picker (the workspace flows' chooser):
      // resolves the chosen absolute path, or null when the user dismisses.
      pickDirectory: () => (ctx.get('uiWorkspace') as {
        pickDirectory?: () => Promise<string | null>
      } | undefined)?.pickDirectory?.() ?? Promise.resolve(null),
    }),
  }, TokenUsageCard))
}
