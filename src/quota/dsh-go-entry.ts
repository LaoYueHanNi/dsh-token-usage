/**
 * Standalone dsh-go native entry (`@laoyuehanni/dsh-token-usage/dsh-go`).
 *
 * Kept as its own Cordis entry (rather than inside the main/quota entries) so
 * hosts without the dsh-go bridge never load this code, and so the dsh-go
 * plugin checker can load this entry in isolation. All quota computation is
 * delegated to the running `token-usage-quota` entry through the host's
 * `/token-usage/quotas` HTTP route; no credentials or keys are read here.
 *
 * @module token-usage/quota/dsh-go-entry
 */

import type { Context } from '@deepseek-ai/cordis'
import type { QuotaOverviewPayload } from '../wire.ts'
import { buildNativeQuotaView, buildNativeStripText, type DshGoBridge } from './dsh-go.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    dshGo: DshGoBridge
  }
}

const QUOTAS_PATH = '/token-usage/quotas'
const INTERVAL_MS = 60_000
const EMPTY: QuotaOverviewPayload = { status: 'ok', fetchedAt: 0, intervalSec: 60, items: [] }

async function readOverview(forceRefresh = false): Promise<QuotaOverviewPayload> {
  const url = new URL(QUOTAS_PATH, 'http://127.0.0.1:3080')
  if (forceRefresh) url.searchParams.set('refresh', '1')
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000) })
    if (!response.ok) return EMPTY
    const payload = await response.json() as QuotaOverviewPayload
    return payload?.status === 'ok' || payload?.status === 'disabled' ? payload : EMPTY
  } catch {
    return EMPTY
  }
}

export const name = 'token-usage-dsh-go'

export function apply(ctx: Context): void {
  ctx.inject(['dshGo'], (nativeCtx) => {
    const bridge = nativeCtx.dshGo

    const fetchText = async (locale: string): Promise<string> => {
      const payload = await readOverview()
      return buildNativeStripText(payload, locale)
    }

    bridge.strip('quota-strip', (_scope, emit, caps) => {
      let stopped = false
      const locale = typeof (caps as { locale?: unknown })?.locale === 'string'
        ? (caps as { locale: string }).locale
        : 'zh'
      const tick = async () => {
        const text = await fetchText(locale)
        if (stopped) return
        emit({ text })
      }
      void tick()
      const timer = setInterval(() => void tick(), INTERVAL_MS)
      return () => { stopped = true; clearInterval(timer) }
    })

    bridge.panel('quota-panel', {
      view: () => buildNativeQuotaView(EMPTY).view,
      data: (_scope, emit) => {
        let stopped = false
        const tick = async (forceRefresh = false) => {
          const payload = await readOverview(forceRefresh)
          if (stopped) return
          emit(buildNativeQuotaView(payload).data)
        }
        void tick()
        const timer = setInterval(() => void tick(), INTERVAL_MS)
        return () => { stopped = true; clearInterval(timer) }
      },
      actions: {
        refresh: () => ({ refresh: true }),
      },
    })
  })
}
