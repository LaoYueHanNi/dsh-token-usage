/**
 * The main page's dashboard (browser half): the equal-height cards in a
 * two-column grid — projects | sessions, models | providers, runtime
 * overhead | activity habits on the last row — each a card head (title +
 * count, the session head carrying the sort) over the shared card body.
 * The runtime-overhead card is the scroll/flash target of the composite
 * metric card's overhead pill.
 *
 * @module token-usage/client/DashboardCards
 */

import type { RefObject } from 'react'
import type { ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { ActivityInsights, AuxSummary, CostState, CostedModelRow, CostedProviderRow, ModelPricingDetail, ModelResolution, PricingTable, SessionUsageRow, WebSearchSummary } from '../wire.ts'
import { ActivityInsightsCard } from './ActivityInsightsCard.tsx'
import { OverheadRows } from './OverheadRows.tsx'
import { UsageRows, RowSortControl, PerfToggle, PerfSpeedControl, PerfSpeedHint, AbnormalFilterToggle } from './UsageRows.tsx'
import type { RowSort } from './UsageRows.tsx'
import type { ProjectUsageRow } from './project-rows.ts'
import type { ModelPerfSpeedMode } from './ui-prefs.ts'
import type { CurrencyView } from './format.ts'
import styles from './DashboardCards.module.css'
import surface from './surface.module.css'

/** Every dashboard card: the shared raised surface over the panel layout. */
const PANEL_CLASS = `${surface['surface']} ${styles['panel']}`

/** The cards' fixed sort options: projects, models and providers pick
 * between token size and billed cost; sessions add extra overhead and last
 * activity. The models' performance view is a separate head toggle, not a
 * sort pick. */
const SORT_PROJECT: readonly RowSort[] = ['tokens', 'cost']
const SORT_SESSION_BILLING: readonly RowSort[] = ['tokens', 'cost', 'recent']
const SORT_SESSION_WITH_HEALTH: readonly RowSort[] = ['tokens', 'cost', 'loss', 'recent']
const SORT_MODEL: readonly RowSort[] = ['tokens', 'cost']
const SORT_PROVIDER: readonly RowSort[] = ['tokens', 'cost']

/** Props for the four-card dashboard. Every list arrives final from the
 * section; the seats (session jump, model filter, price dialog) pass
 * through to the rows. */
export interface DashboardCardsProps {
  /** The directory-tail folds (projects card). */
  projectRows: readonly ProjectUsageRow[]
  /** The priced per-model rows (models card). */
  modelRows: readonly CostedModelRow[]
  /** The served per-session rows (sessions card). */
  sessionRows: readonly SessionUsageRow[]
  /** The three lists' controlled sorts (tokens/cost; sessions add last
   * activity). */
  projectSort: RowSort
  onProjectSortChange: (next: RowSort) => void
  modelSort: RowSort
  onModelSortChange: (next: RowSort) => void
  /** The models card's performance view (a content switch next to the
   * sort control, not a sort pick); up, the card reads the speed rows
   * and the sort control yields its seat. */
  modelPerfView: boolean
  onModelPerfToggle: (next: boolean) => void
  /** The models card's performance speed metric (`total` by default). */
  modelPerfSpeedMode?: ModelPerfSpeedMode | undefined
  onModelPerfSpeedModeChange?: ((next: ModelPerfSpeedMode) => void) | undefined
  /** The priced per-provider rows (providers card); `''` is the
   * unattributed remainder row. */
  providerRows: readonly CostedProviderRow[]
  /** Route key → display name for the provider rows. */
  providerNames: Readonly<Record<string, string>> | undefined
  /** Active non-1 custom billing multipliers keyed by provider route key. */
  providerCostMultipliers?: Readonly<Record<string, number>> | undefined
  /** Active provider filter value ('' = all providers). */
  selectedProvider?: string | undefined
  /** Toggle page-wide provider filter from a provider row. */
  onToggleProvider?: ((provider: string) => void) | undefined
  /** Optional model resolutions so inline model search matches raw aliases. */
  modelResolutions?: readonly ModelResolution[] | undefined
  providerSort: RowSort
  onProviderSortChange: (next: RowSort) => void
  sessionSort: RowSort
  onSessionSortChange: (next: RowSort) => void
  sessionOnlyAbnormal?: boolean | undefined
  onSessionOnlyAbnormalChange?: ((next: boolean) => void) | undefined
  /** Whether the Beta Context Checkup features are enabled (default `false`). */
  contextHealthEnabled?: boolean | undefined
  /** The auxiliary layer (overhead card; absent renders the empty hint). */
  aux: AuxSummary | undefined
  /** The web-search layer (overhead card; absent on legacy payloads). */
  web?: WebSearchSummary | undefined
  /** Usage-habit insights (activity habits card; omitted on legacy payloads). */
  activity?: ActivityInsights | undefined
  pricing: PricingTable
  pricingModels?: Readonly<Record<string, ModelPricingDetail>> | undefined
  costState: CostState
  view: CurrencyView
  t: TranslateNS<'token-usage'>
  /** Seats passed through to the row lists (absent on bare hosts). */
  sessionListed?: ((id: string) => boolean) | undefined
  onSessionOpen?: ((id: string) => void) | undefined
  onToggleModel?: ((model: string) => void) | undefined
  onModelName?: ((model: string, providerId?: string) => void) | undefined
  /** Server-reported unpriced models excluding models only appearing under excluded-cost providers. */
  unpricedModels?: readonly string[] | undefined
  /** Immediate serialized toggle for provider cost inclusion; omitted when config is read-only/unavailable. */
  onToggleProviderCost?: ((providerKey: string, includeInCost: boolean) => Promise<boolean> | void) | undefined
  /** Open the plugin's settings card (used by the Providers card's "All settings" button). */
  onOpenSettings?: (() => void) | undefined
  /** The overhead card's ref: the metric card's pill scrolls here. */
  overheadCardRef: RefObject<HTMLDivElement | null>
  /** True while the overhead card flashes (pill just clicked). */
  overheadFlash: boolean
}

/**
 * Render the dashboard: projects | sessions on the first row, models |
 * providers on the second, runtime overhead on the last. The lists cap
 * their own height and scroll inside the cards.
 */
export function DashboardCards({
  projectRows,
  modelRows,
  sessionRows,
  projectSort,
  onProjectSortChange,
  modelSort,
  onModelSortChange,
  modelPerfView,
  onModelPerfToggle,
  modelPerfSpeedMode = 'total',
  onModelPerfSpeedModeChange,
  providerRows,
  providerNames,
  providerCostMultipliers,
  selectedProvider,
  onToggleProvider,
  modelResolutions,
  providerSort,
  onProviderSortChange,
  sessionSort,
  onSessionSortChange,
  sessionOnlyAbnormal = false,
  onSessionOnlyAbnormalChange,
  contextHealthEnabled = false,
  aux,
  web,
  activity,
  pricing,
  pricingModels,
  costState,
  view,
  t,
  sessionListed,
  onSessionOpen,
  onToggleModel,
  onModelName,
  unpricedModels,
  onToggleProviderCost,
  onOpenSettings,
  overheadCardRef,
  overheadFlash,
}: DashboardCardsProps): ReactNode {
  // The unattributed remainder is the difference between the named routes
  // and the top line, not a route: it never counts as a provider.
  const namedProviderCount = providerRows.filter(row => row.provider !== '').length
  const abnormalSessionCount = contextHealthEnabled
    ? sessionRows.filter(row => {
      const level = row.contextHealth?.healthLevel
      return level === 'warn' || level === 'critical'
    }).length
    : 0
  const effectiveSessionSort: RowSort = !contextHealthEnabled && sessionSort === 'loss' ? 'cost' : sessionSort
  return (
    <div className={styles['grid2']}>
      <div className={PANEL_CLASS}>
        <div className={styles['panelHead']}>
          <span className={styles['panelTitle']}>
            {t('board.projects')}
            <span className={styles['panelCount']}>
              {projectSort === 'cost'
                ? t('board.byCost', { count: projectRows.length.toLocaleString() })
                : t('board.byTokens', { count: projectRows.length.toLocaleString() })}
            </span>
          </span>
          <RowSortControl
            value={projectSort}
            options={SORT_PROJECT}
            onChange={onProjectSortChange}
            ariaLabel={t('board.projects')}
            t={t}
          />
        </div>
        <UsageRows
          kind="project"
          projectRows={projectRows}
          sort={projectSort}
          pricing={pricing}
          costState={costState}
          view={view}
          t={t}
        />
      </div>
      <div className={PANEL_CLASS}>
        <div className={styles['panelHead']}>
          <span className={styles['panelHeadLeft']}>
            <span className={styles['panelTitle']}>
              {t('board.sessions')}
              <span className={styles['panelCount']}>
                {t('board.sessionsCount', { count: sessionRows.length.toLocaleString() })}
              </span>
            </span>
          </span>
          <span className={styles['panelHeadRight']}>
            {contextHealthEnabled && onSessionOnlyAbnormalChange !== undefined && (
              <AbnormalFilterToggle
                pressed={sessionOnlyAbnormal}
                abnormalCount={abnormalSessionCount}
                onToggle={onSessionOnlyAbnormalChange}
                t={t}
              />
            )}
            <RowSortControl
              value={effectiveSessionSort}
              options={contextHealthEnabled ? SORT_SESSION_WITH_HEALTH : SORT_SESSION_BILLING}
              onChange={onSessionSortChange}
              ariaLabel={t('board.sessions')}
              t={t}
            />
          </span>
        </div>
        <UsageRows
          kind="session"
          sessionRows={sessionRows}
          sort={effectiveSessionSort}
          onlyAbnormal={contextHealthEnabled ? sessionOnlyAbnormal : false}
          showContextHealth={contextHealthEnabled}
          costState={costState}
          view={view}
          t={t}
          sessionListed={sessionListed}
          onSessionOpen={onSessionOpen}
        />
      </div>
      <div className={PANEL_CLASS}>
        <div className={styles['panelHead']}>
          <span className={styles['panelHeadLeft']}>
            <span className={styles['panelTitle']}>
              {t('board.models')}
              <span className={styles['panelCount']}>
                {modelPerfView
                  ? t(modelPerfSpeedMode === 'decode' ? 'board.byDecodeSpeed' : 'board.bySpeed', { count: modelRows.length.toLocaleString() })
                  : modelSort === 'cost'
                    ? t('board.byCost', { count: modelRows.length.toLocaleString() })
                    : t('board.byTokens', { count: modelRows.length.toLocaleString() })}
              </span>
            </span>
          </span>
          <span className={styles['panelHeadRight']}>
            {modelPerfView && onModelPerfSpeedModeChange !== undefined
              ? (
                <>
                  <PerfSpeedControl value={modelPerfSpeedMode} onChange={onModelPerfSpeedModeChange} t={t} />
                  <PerfSpeedHint t={t} />
                </>
              )
              : (
                <span className={modelPerfView ? styles['headHidden'] : undefined}>
                  <RowSortControl
                    value={modelSort}
                    options={SORT_MODEL}
                    onChange={onModelSortChange}
                    ariaLabel={t('board.models')}
                    t={t}
                  />
                </span>
              )}
            <PerfToggle pressed={modelPerfView} onToggle={onModelPerfToggle} t={t} />
          </span>
        </div>
        <UsageRows
          kind="model"
          modelRows={modelRows}
          providerNames={providerNames}
          sort={modelSort}
          perfView={modelPerfView}
          perfSpeedMode={modelPerfSpeedMode}
          pricing={pricing}
          pricingModels={pricingModels}
          modelResolutions={modelResolutions}
          costState={costState}
          view={view}
          t={t}
          onToggleModel={onToggleModel}
          onModelName={onModelName}
          unpricedModels={unpricedModels}
        />
      </div>
      <div className={PANEL_CLASS}>
        <div className={styles['panelHead']}>
          <span className={styles['panelHeadLeft']}>
            <span className={styles['panelTitle']}>
              {t('board.providers')}
              <span className={styles['panelCount']}>
                {/* The unattributed remainder is the difference between the
                    named routes and the top line, not a route: it never
                    counts towards the number of providers. */}
                {providerSort === 'cost'
                  ? t('board.byCost', { count: namedProviderCount.toLocaleString() })
                  : t('board.byTokens', { count: namedProviderCount.toLocaleString() })}
              </span>
            </span>
          </span>
          <span className={styles['panelHeadRight']}>
            <RowSortControl
              value={providerSort}
              options={SORT_PROVIDER}
              onChange={onProviderSortChange}
              ariaLabel={t('board.providers')}
              t={t}
            />
            {onOpenSettings !== undefined
              ? (
                <button type="button" className={styles['allSettingsBtn']} onClick={onOpenSettings}>
                  {t('providerCost.allSettings')}
                </button>
              )
              : null}
          </span>
        </div>
        <UsageRows
          kind="provider"
          providerRows={providerRows}
          providerNames={providerNames}
          providerCostMultipliers={providerCostMultipliers}
          selectedProvider={selectedProvider}
          onToggleProvider={onToggleProvider}
          sort={providerSort}
          costState={costState}
          view={view}
          t={t}
          onToggleProviderCost={onToggleProviderCost}
        />
      </div>
      <div ref={overheadCardRef} className={overheadFlash ? `${PANEL_CLASS} ${styles['flash']}` : PANEL_CLASS}>
        <div className={styles['panelHead']}>
          <span className={styles['panelTitle']}>
            {t('aux.tab')}
            <span className={styles['panelCount']}>{t('aux.subtitle')}</span>
          </span>
        </div>
        <OverheadRows aux={aux} web={web} costState={costState} view={view} t={t} />
      </div>
      {activity !== undefined && (
        <div className={PANEL_CLASS} data-activity-card="true">
          <div className={styles['panelHead']}>
            <span className={styles['panelTitle']}>
              {t('activity.title')}
              <span className={styles['panelCount']}>
                {activity.totalRequests > 0
                  ? t('activity.subtitleActive', { count: activity.activeDays.toLocaleString() })
                  : t('activity.subtitleEmpty')}
              </span>
            </span>
          </div>
          <ActivityInsightsCard activity={activity} t={t} />
        </div>
      )}
    </div>
  )
}
