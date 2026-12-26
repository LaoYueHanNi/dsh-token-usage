/**
 * dsh-go native surface for provider quota/balance lookups.
 *
 * The web half polls `/token-usage/quota` and `/token-usage/quotas` from the
 * browser. dsh-go's native UI does not run web client code: it renders the
 * `dshGo` manifest from `package.json` and calls `ctx.dshGo` handlers in the
 * host. This module is a thin view over the SAME `QuotaService` instance the
 * web routes use, so native and web show identical windows, numbers and
 * reset times without duplicating credential resolution or adapter logic.
 *
 * @module token-usage/quota/dsh-go
 */

import type { Context } from '@deepseek-ai/cordis'
import type { QuotaOverviewItem, QuotaOverviewPayload, QuotaWindow } from '../wire.ts'

/** Shape of the dsh-go bridge service injected by the host. */
export interface DshGoBridge {
  strip(id: string, feed: (scope: unknown, emit: (value: unknown) => void, caps: unknown) => void | (() => void)): void
  panel(id: string, spec: {
    view: (scope: unknown, caps: unknown) => unknown
    data: (scope: unknown, emit: (value: unknown) => void, caps: unknown) => void | (() => void)
    actions?: Record<string, (scope: unknown, event: unknown) => unknown>
  }): void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    dshGo: DshGoBridge
  }
}

type View = Record<string, unknown>

/** Panel ceiling from the dsh-go native protocol (32 KiB / 120 nodes / 8 levels). */
const MAX_PROVIDERS = 8
const MAX_WINDOWS_PER_PROVIDER = 6

const TIER_LABELS: Record<QuotaWindow['tier'], string> = {
  five_hour: '5 小时',
  weekly: '每周',
  monthly: '每月',
  other: '额度',
  balance: '余额',
}

function tierLabel(window: QuotaWindow): string {
  if (window.tier === 'balance') {
    if (window.balanceKind === 'bonus') return '赠金余额'
    if (window.balanceKind === 'recharge') return '充值余额'
  }
  return window.name ?? TIER_LABELS[window.tier]
}

function formatAmount(value: number | undefined, unit: 'usd' | 'cny' | undefined): string | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined
  const symbol = unit === 'usd' ? '$' : unit === 'cny' ? '¥' : ''
  const digits = Math.abs(value) >= 100 ? 0 : 2
  return `${symbol}${value.toFixed(digits)}`
}

function formatPercent(value: number | undefined): string | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined
  return `${Math.round(value)}%`
}

function formatReset(resetAt: number | undefined, now: number): string | undefined {
  if (resetAt === undefined || !Number.isFinite(resetAt)) return undefined
  const minutes = Math.max(0, Math.round((resetAt - now) / 60_000))
  if (minutes < 60) return `${minutes} 分后重置`
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)
  if (days > 0) return `${days} 天后重置`
  return `${hours} 小时后重置`
}

/** Human-readable headline for one window, matching the web card's semantics. */
function windowHeadline(window: QuotaWindow, now: number): string {
  const used = formatPercent(window.usedPercent ?? (window.remainingPercent === undefined ? undefined : 100 - window.remainingPercent))
  const remaining = formatPercent(window.remainingPercent ?? (window.usedPercent === undefined ? undefined : 100 - window.usedPercent))
  const amount = formatAmount(window.remainingValue, window.unit)
  const parts: string[] = []
  if (window.tier === 'balance') {
    if (amount !== undefined) parts.push(amount)
    if (used !== undefined) parts.push(`已用 ${used}`)
  } else {
    if (remaining !== undefined) parts.push(`剩余 ${remaining}`)
    if (amount !== undefined) parts.push(amount)
    if (window.used !== undefined && window.total !== undefined) {
      parts.push(`${window.used}/${window.total}`)
    }
  }
  const reset = formatReset(window.resetAt, now)
  if (reset !== undefined) parts.push(reset)
  return parts.join(' · ') || '—'
}

function windowProgress(window: QuotaWindow): number | undefined {
  const used = window.usedPercent ?? (window.remainingPercent === undefined ? undefined : 100 - window.remainingPercent)
  if (used !== undefined && Number.isFinite(used)) return Math.max(0, Math.min(100, used))
  if (window.total !== undefined && window.total > 0 && window.used !== undefined) {
    return Math.max(0, Math.min(100, (window.used / window.total) * 100))
  }
  return undefined
}

function errorText(item: QuotaOverviewItem): string {
  if (item.status !== 'error') return '暂无额度'
  const kind = item.error.kind
  if (kind === 'no-credential') return '未配置 API Key'
  if (kind === 'signed-out') return '未登录'
  if (kind === 'auth') return '鉴权失败'
  if (kind === 'network') return '网络不可用'
  if (kind === 'http') return '查询失败'
  return '解析失败'
}

function itemName(item: QuotaOverviewItem): string {
  return item.providerName ?? item.provider
}

/**
 * Convert the aggregated quota overview into a compact dsh-go view plus flat
 * data bindings. Returning bindings rather than baking values into the view
 * lets the bridge diff pushes cheaply.
 */
export function buildNativeQuotaView(payload: QuotaOverviewPayload, now = Date.now()): {
  view: View
  data: Record<string, unknown>
} {
  const children: View[] = []
  const data: Record<string, unknown> = {}
  const items = payload.status === 'ok' ? payload.items : []
  const shown = items.slice(0, MAX_PROVIDERS)

  if (items.length > MAX_PROVIDERS) {
    children.push({
      type: 'callout',
      text: `仅显示前 ${MAX_PROVIDERS} 个供应商，其余见网页版`,
      tone: 'info',
    })
  }
  if (shown.length === 0) {
    children.push({
      type: 'emptyState',
      title: payload.status === 'disabled' ? '额度查询已关闭' : '暂无可用额度',
      subtitle: '在网页版设置里配置供应商后即可查看',
    })
  }

  shown.forEach((item, index) => {
    const prefix = `p${index}`
    const name = itemName(item)
    const rows: View[] = []
    if (item.status === 'ok') {
      const windows = item.windows.slice(0, MAX_WINDOWS_PER_PROVIDER)
      windows.forEach((window, wIndex) => {
        const wKey = `${prefix}.w${wIndex}`
        const label = tierLabel(window)
        const headline = windowHeadline(window, now)
        const progress = windowProgress(window)
        data[`${wKey}.label`] = label
        data[`${wKey}.headline`] = headline
        rows.push({ type: 'text', text: { $: `data.${wKey}.label` }, style: { weight: 'bold' } })
        rows.push({ type: 'text', text: { $: `data.${wKey}.headline` }, tone: 'muted' })
        if (progress !== undefined) {
          data[`${wKey}.progress`] = Math.round(progress)
          rows.push({ type: 'progress', value: { $: `data.${wKey}.progress` }, max: 100, label: '已用' })
        }
      })
      if (item.windows.length > MAX_WINDOWS_PER_PROVIDER) {
        rows.push({ type: 'text', text: `另有 ${item.windows.length - MAX_WINDOWS_PER_PROVIDER} 个窗口，见网页版`, tone: 'muted' })
      }
      if (item.planTier !== undefined) data[`${prefix}.plan`] = item.planTier.toUpperCase()
    } else {
      data[`${prefix}.error`] = errorText(item)
      rows.push({ type: 'text', text: { $: `data.${prefix}.error` }, tone: 'muted' })
    }
    data[`${prefix}.name`] = name
    children.push({
      type: 'stack',
      children: [
        { type: 'row', children: [
          { type: 'text', text: { $: `data.${prefix}.name` }, style: { weight: 'bold' } },
          ...(item.status === 'ok' && item.planTier !== undefined
            ? [{ type: 'text', text: { $: `data.${prefix}.plan` }, tone: 'muted' as const }]
            : []),
        ] },
        ...rows,
      ],
    })
  })

  const fetchedAt = payload.status === 'ok' ? payload.fetchedAt : undefined
  if (fetchedAt !== undefined) {
    const at = new Date(fetchedAt)
    const hh = String(at.getHours()).padStart(2, '0')
    const mm = String(at.getMinutes()).padStart(2, '0')
    data.updated = `更新于 ${hh}:${mm}`
    children.push({ type: 'text', text: { $: 'data.updated' }, tone: 'muted' })
  }

  const view: View = {
    v: 2,
    type: 'stack',
    title: '供应商额度',
    accent: 'app',
    children: [
      { type: 'actions', items: [{ label: '刷新', action: 'refresh' }] },
      ...children,
    ],
  }
  return { view, data }
}

/** Short text for the composer strip (≤ 24 characters, no glyph tricks). */
export function buildNativeStripText(payload: QuotaOverviewPayload, locale = 'zh'): string {
  const en = locale.startsWith('en')
  if (payload.status !== 'ok' || payload.items.length === 0) {
    return en ? 'No quota data' : '额度 · 暂无数据'
  }
  const ok = payload.items.filter((item): item is Extract<QuotaOverviewItem, { status: 'ok' }> => item.status === 'ok')
  if (ok.length === 0) {
    const failed = payload.items[0]
    return failed !== undefined
      ? `${en ? 'Quota' : '额度'} · ${errorText(failed)}`
      : en ? 'No quota data' : '额度 · 暂无数据'
  }
  // Prefer the shortest-window (5-hour) remaining percent, the number users
  // watch to decide whether a plan is about to throttle.
  type Candidate = { label: string; remaining: number; tier: QuotaWindow['tier'] }
  const candidates: Candidate[] = []
  for (const item of ok) {
    for (const window of item.windows) {
      const remaining = window.remainingPercent ?? (window.usedPercent === undefined ? undefined : 100 - window.usedPercent)
      if (remaining === undefined || !Number.isFinite(remaining)) continue
      const rank = window.tier === 'five_hour' ? 0 : window.tier === 'weekly' ? 1 : window.tier === 'monthly' ? 2 : 3
      candidates.push({ label: itemName(item), remaining: Math.max(0, Math.min(100, remaining)), tier: window.tier })
      if (rank === 0) break
    }
  }
  if (candidates.length === 0) return en ? 'Quota ready' : '额度 · 已连接'
  const pick = candidates.sort((a, b) => {
    const rank = (t: QuotaWindow['tier']) => t === 'five_hour' ? 0 : t === 'weekly' ? 1 : t === 'monthly' ? 2 : 3
    return rank(a.tier) - rank(b.tier)
  })[0]!
  const pct = Math.round(pick.remaining)
  const suffix = ` ${pct}%`
  const label = pick.label.length + suffix.length <= 24
    ? pick.label
    : `${pick.label.slice(0, Math.max(1, 24 - suffix.length - 1))}…`
  const text = `${label}${suffix}`
  if (text.length <= 24) return text
  return `${en ? 'Quota' : '额度'} ${pct}%`
}

/**
 * Mount the native strip and panel when the dsh-go bridge is present.
 * Called inside `ctx.inject(['dshGo'], ...)`, never from the top-level inject,
 * so hosts without the native bridge are unaffected.
 */
export function mountDshGoQuota(ctx: Context, readOverview: (forceRefresh?: boolean) => Promise<QuotaOverviewPayload>): void {
  const bridge = ctx.dshGo
  const fetchOverview = async (forceRefresh = false): Promise<QuotaOverviewPayload> => {
    try {
      return await readOverview(forceRefresh)
    } catch {
      return { status: 'ok', fetchedAt: Date.now(), intervalSec: 60, items: [] }
    }
  }

  bridge.strip('quota-strip', (_scope, emit, caps) => {
    let stopped = false
    const locale = typeof (caps as { locale?: unknown })?.locale === 'string'
      ? (caps as { locale: string }).locale
      : 'zh'
    const tick = async () => {
      const payload = await fetchOverview()
      if (stopped) return
      emit({ text: buildNativeStripText(payload, locale) })
    }
    void tick()
    const timer = setInterval(() => void tick(), 60_000)
    return () => { stopped = true; clearInterval(timer) }
  })

  bridge.panel('quota-panel', {
    view: () => buildNativeQuotaView({
      status: 'ok',
      fetchedAt: 0,
      intervalSec: 60,
      items: [],
    }).view,
    data: (_scope, emit) => {
      let stopped = false
      const tick = async (forceRefresh = false) => {
        const payload = await fetchOverview(forceRefresh)
        if (stopped) return
        const { data } = buildNativeQuotaView(payload)
        emit(data)
      }
      void tick()
      const timer = setInterval(() => void tick(), 60_000)
      return () => { stopped = true; clearInterval(timer) }
    },
    actions: {
      refresh: () => ({ refresh: true }),
    },
  })
}
