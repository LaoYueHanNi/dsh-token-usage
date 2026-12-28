/**
 * Zero-dependency TypeScript types for the `dsh-go` NA v1 / v1.5 protocol
 * and View v2 declarative component schema.
 *
 * Kept strictly local so `@laoyuehanni/dsh-token-usage` adds zero external
 * runtime dependencies and stays completely inert on hosts without
 * `dsh-go-bridge`.
 *
 * @module token-usage/dsh-go/types
 */

export type DshGoTone = 'good' | 'warn' | 'bad' | 'info' | 'muted'

export interface DshGoBinding {
  $: string
}

export type DshGoBindable<T> = T | DshGoBinding

export interface DshGoScope {
  sessionId?: string
  turnId?: string
  messageId?: string
  callId?: string
  draft?: string
  clipboard?: string
  message?: string
}

export interface DshGoCaps {
  protocol?: number
  app?: string
  locale?: string
  surfaces?: readonly string[]
  components?: readonly string[]
  features?: readonly string[]
}

export interface DshGoEvent {
  surface?: string
  id?: string
  action?: string
  value?: unknown
  locale?: string
}

export interface DshGoStripPayload {
  text: string | null
  icon?: string
  tone?: DshGoTone
}

export interface DshGoContainerStyle {
  card?: 'plain' | 'surface' | 'tinted' | 'outlined'
  padding?: 'S' | 'M' | 'L'
  gap?: 'S' | 'M' | 'L'
  align?: 'start' | 'center' | 'end'
  columns?: 'equal' | readonly number[]
  dividers?: boolean
}

export interface DshGoTextStyle {
  size?: 'caption' | 'body' | 'subtitle' | 'title' | 'display' | 'mono'
  weight?: 'regular' | 'medium' | 'semibold' | 'bold'
  align?: 'start' | 'center' | 'end'
  maxLines?: number
}

export type DshGoActionRef = string | { id: string; args?: Record<string, unknown> }

export interface DshGoActionItem {
  label: DshGoBindable<string>
  action: DshGoActionRef
  icon?: string
}

export interface DshGoOptionItem {
  label: string
  description?: string
  value?: string
}

export interface DshGoSegmentedOption {
  label: string
  value: string
}

export interface DshGoListItem {
  title: string
  subtitle?: string
  trailing?: string
  icon?: string
  tone?: DshGoTone
  action?: DshGoActionRef
}

export interface DshGoKeyValueItem {
  label: string
  value: string
  tone?: DshGoTone
}

export interface DshGoSectionItem {
  label: string
  children: DshGoViewNode[]
}

export type DshGoViewNode =
  | {
    type: 'stack'
    v?: 1 | 2
    accent?: string
    title?: string
    style?: DshGoContainerStyle
    children: DshGoViewNode[]
  }
  | {
    type: 'row'
    style?: DshGoContainerStyle
    children: DshGoViewNode[]
  }
  | {
    type: 'text'
    text: DshGoBindable<string>
    tone?: DshGoBindable<DshGoTone>
    style?: DshGoTextStyle
  }
  | {
    type: 'metric'
    label: DshGoBindable<string>
    value: DshGoBindable<string | number>
    caption?: DshGoBindable<string>
    tone?: DshGoBindable<DshGoTone>
    trend?: DshGoBindable<readonly (number | null)[]>
  }
  | {
    type: 'chart'
    kind: 'bar' | 'hbar' | 'line' | 'donut'
    categories: DshGoBindable<readonly string[]>
    series: Array<{
      name?: DshGoBindable<string>
      values: DshGoBindable<readonly (number | null)[]>
    }>
    unit?: DshGoBindable<string>
    caption?: DshGoBindable<string>
  }
  | {
    type: 'callout'
    text: DshGoBindable<string>
    tone?: DshGoBindable<'info' | 'good' | 'warn' | 'bad'>
  }
  | {
    type: 'options'
    id: string
    options: readonly DshGoOptionItem[]
    multi?: boolean
    selected?: DshGoBindable<string>
  }
  | {
    type: 'segmented'
    label: string
    bind: string
    options: readonly DshGoSegmentedOption[]
    onChange?: DshGoActionRef
  }
  | {
    type: 'tabs'
    items: readonly DshGoSectionItem[]
  }
  | {
    type: 'accordion'
    items: readonly DshGoSectionItem[]
    expanded?: boolean
  }
  | {
    type: 'collapsible'
    label?: string
    expanded?: boolean
    children: DshGoViewNode[]
  }
  | {
    type: 'badge'
    text: DshGoBindable<string>
    tone?: DshGoBindable<DshGoTone>
  }
  | {
    type: 'divider'
    size?: 'S' | 'M' | 'L'
  }
  | {
    type: 'keyValue'
    items: DshGoBindable<readonly DshGoKeyValueItem[]>
  }
  | {
    type: 'list'
    items: DshGoBindable<readonly DshGoListItem[]>
  }
  | {
    type: 'progress'
    value: DshGoBindable<number>
    max?: DshGoBindable<number>
    label?: DshGoBindable<string>
    caption?: DshGoBindable<string>
    tone?: DshGoBindable<'good' | 'warn' | 'bad' | 'info'>
    shape?: 'bar' | 'ring'
  }
  | {
    type: 'actions'
    items: readonly DshGoActionItem[]
  }
  | {
    type: 'emptyState'
    title: DshGoBindable<string>
    message?: DshGoBindable<string>
    icon?: string
    action?: {
      label: string
      action: DshGoActionRef
      icon?: string
    }
  }

export type DshGoEffectObject =
  | { type: 'toast'; text: string }
  | { type: 'copy'; text: string }
  | { type: 'open'; page: string; params?: Record<string, string | number | boolean> }
  | { type: 'patch'; id?: string; data: Record<string, unknown> }
  | { type: 'refresh'; id?: string }

export interface DshGoEffectShorthand {
  toast?: string
  copy?: string
  open?: string | { page: string; params?: Record<string, string | number | boolean> }
  patch?: Record<string, unknown>
  refresh?: true | string
}

export type DshGoImmediateEffect =
  | DshGoEffectObject
  | DshGoEffectShorthand
  | readonly (DshGoEffectObject | DshGoEffectShorthand)[]
  | void

export interface DshGoDeferredEffect {
  pending: true | { label?: string; timeoutMs?: number }
  result:
    | Promise<DshGoImmediateEffect>
    | ((signal: AbortSignal) => DshGoImmediateEffect | Promise<DshGoImmediateEffect>)
}

export type DshGoActionResult = DshGoImmediateEffect | DshGoDeferredEffect

export type DshGoUnsubscribe = () => void | Promise<void>

export type DshGoStripDataFn = (
  scope: DshGoScope,
  emit: (data: DshGoStripPayload | null) => void,
  caps: DshGoCaps,
) => DshGoUnsubscribe | void | Promise<DshGoUnsubscribe | void>

export type DshGoPanelViewFn = (
  scope: DshGoScope,
  caps: DshGoCaps,
) => DshGoViewNode | Promise<DshGoViewNode>

export type DshGoPanelDataFn = (
  scope: DshGoScope,
  emit: (data: Record<string, unknown> | null) => void,
  caps: DshGoCaps,
) => DshGoUnsubscribe | void | Promise<DshGoUnsubscribe | void>

export type DshGoActionHandler = (
  scope: DshGoScope,
  event: DshGoEvent,
) => DshGoActionResult | Promise<DshGoActionResult>

export interface DshGoPanelRegistration {
  view: DshGoViewNode | DshGoPanelViewFn
  data?: DshGoPanelDataFn
  actions?: Record<string, DshGoActionHandler>
}

export interface DshGoBridge {
  strip(id: string, dataFn: DshGoStripDataFn): (() => void) | void
  panel(id: string, spec: DshGoPanelRegistration): (() => void) | void
  dock?: (id: string, spec: DshGoPanelRegistration) => (() => void) | void
  overviewCard?: (id: string, spec: DshGoPanelRegistration) => (() => void) | void
  refresh(id: string, scope?: DshGoScope): void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    dshGo?: DshGoBridge
  }
}
