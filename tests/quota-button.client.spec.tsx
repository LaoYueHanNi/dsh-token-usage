// @vitest-environment jsdom
/**
 * Input-bar quota button rendering tests: the self-gating rules (hidden for
 * no-provider / unsupported / disabled and while loading), the window
 * columns (labels, values, bar widths, aux countdown), the balance row, the
 * error body with its retry, and the ContextMeter-family open/close
 * behavior (toggle, outside pointerdown, Escape). A fake `fetch` answers
 * the payload the host's `/token-usage/quota` route would serve.
 *
 * Fake timers are intentionally NOT enabled for the body-streaming reasons
 * the chip spec documents; the one polling test substitutes the global
 * setInterval/clearInterval pair only.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { QuotaButton, type QuotaButtonProps } from '../src/client/QuotaButton.tsx'
import { en, zh } from '../src/client/locales.ts'
import type { QuotaError, QuotaPayload } from '../src/wire.ts'

// The hover hint is the plugin's own body-portaled HoverHint; its DOM contract
// (role=tooltip under document.body, hidden while the panel is open) is
// asserted directly below without mocking the shell primitives package.

/** zh-bound translate stub, template-replace semantics to match the real chain. */
const t = ((key: string, params?: Record<string, unknown>): string => {
  const text = (zh as Record<string, string>)[key] ?? key
  return text.replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
}) as TranslateNS<'token-usage'>

/** A stable fetchedAt; the clock stamp is asserted through the same helper. */
const FETCHED_AT = 1_780_000_000_000

/** The two-window coding-plan payload (Zhipu shape). */
const OK_PAYLOAD: QuotaPayload = {
  status: 'ok',
  provider: 'zai-coding-cn',
  providerName: '智谱 GLM Coding Plan',
  adapterId: 'zhipu-coding-plan',
  fetchedAt: FETCHED_AT,
  intervalSec: 60,
  planTier: 'Max',
  windows: [
    { tier: 'five_hour', usedPercent: 62.5, resetAt: Date.now() + 48 * 60_000 },
    { tier: 'weekly', usedPercent: 40, resetAt: Date.now() + 27 * 3_600_000 },
  ],
}

/** A balance payload with a spend total (OpenRouter shape). */
const BALANCE_PAYLOAD: QuotaPayload = {
  status: 'ok',
  provider: 'openrouter',
  providerName: 'OpenRouter',
  adapterId: 'openrouter-credits',
  fetchedAt: FETCHED_AT,
  intervalSec: 60,
  windows: [{ tier: 'balance', remainingValue: 6.8, maxValue: 10, unit: 'usd' }],
}

/** A supported provider whose query failed on auth. */
const ERROR_PAYLOAD: QuotaPayload = {
  status: 'error',
  provider: 'zai-coding-cn',
  providerName: '智谱 GLM Coding Plan',
  adapterId: 'zhipu-coding-plan',
  fetchedAt: FETCHED_AT,
  intervalSec: 60,
  error: { kind: 'auth', message: 'HTTP 401' },
}

/** A gateway payload pooling three keys of one vendor: one key is spent,
 * the other two have room — the gateway routes around the spent one. */
const POOLED_PAYLOAD: QuotaPayload = {
  status: 'ok',
  provider: 'magpie',
  providerName: 'Magpie',
  adapterId: 'magpie-quotas',
  fetchedAt: FETCHED_AT,
  intervalSec: 60,
  windows: [
    { tier: 'five_hour', usedPercent: 99, pool: 'minimax::MiniMax (China)', card: 'MiniMax (China) · key-a' },
    { tier: 'five_hour', usedPercent: 7, pool: 'minimax::MiniMax (China)', card: 'MiniMax (China) · key-b' },
    { tier: 'five_hour', usedPercent: 5, pool: 'minimax::MiniMax (China)', card: 'MiniMax (China) · key-c' },
  ],
}

const NO_PROVIDER: QuotaPayload = { status: 'no-provider', intervalSec: 60 }
const UNSUPPORTED: QuotaPayload = { status: 'unsupported', provider: 'anthropic', intervalSec: 60 }
const DISABLED: QuotaPayload = { status: 'disabled', intervalSec: 60 }

/** Props the slot renderer binds (the runtime kit is cast through — the
 * button reads sessionId + t + the optional model-directory holder). */
function propsOf(sessionId = 's1', modelDirectory?: { service: unknown }): QuotaButtonProps {
  return { sessionId, t, ...(modelDirectory !== undefined ? { modelDirectory } : {}) } as QuotaButtonProps
}

/** A fake model-directory holder answering one live chip selection. */
function modelDirectoryOf(initial: string | undefined, initialModel?: string): {
  handle: { service: unknown }
  select(provider: string | undefined, model?: string): void
} {
  let current = initial
  let currentModel = initialModel
  const listeners = new Set<() => void>()
  const service = {
    directoryFor: () => ({
      store: {
        getSnapshot: (): { current: { provider: string; model?: string } | null } =>
          current === undefined ? { current: null } : { current: { provider: current, ...(currentModel === undefined ? {} : { model: currentModel }) } },
        subscribe: (fn: () => void): (() => void) => {
          listeners.add(fn)
          return () => { listeners.delete(fn) }
        },
      },
    }),
  }
  return {
    handle: { service },
    select(provider: string | undefined, model?: string): void {
      current = provider
      currentModel = model
      for (const fn of [...listeners]) fn()
    },
  }
}

/** Stub global fetch with a static JSON payload. */
function stubFetch(payload: QuotaPayload): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(payload), { status: 200 }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** Focus the trigger (as keyboard focus-visible), assert the body-portaled hint copy/ARIA link, then blur. */
function expectTriggerTip(trigger: HTMLElement, expected: string, tone?: string): void {
  const origMatches = trigger.matches.bind(trigger)
  const matchesSpy = vi.spyOn(trigger, 'matches').mockImplementation((sel: string) => (sel === ':focus-visible' ? true : origMatches(sel)))
  try {
    fireEvent.focus(trigger)
    const tip = screen.getByRole('tooltip')
    expect(tip.textContent).toBe(expected)
    expect(tip.parentElement).toBe(document.body)
    expect(trigger.getAttribute('aria-describedby')).toBe(tip.id)
    if (tone !== undefined) expect(tip.dataset.tone).toBe(tone)
    fireEvent.blur(trigger)
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(trigger.hasAttribute('aria-describedby')).toBe(false)
  } finally {
    matchesSpy.mockRestore()
  }
}

describe('QuotaButton', () => {
  it('renders nothing while the first fetch is in flight', () => {
    stubFetch(OK_PAYLOAD)
    const { container } = render(<QuotaButton {...propsOf()} />)
    expect(container.firstChild).toBeNull()
  })

  it.each([
    ['no-provider', NO_PROVIDER],
    ['unsupported', UNSUPPORTED],
    ['disabled', DISABLED],
  ])('renders nothing for the %s variant', async (name, payload) => {
    expect(name).toBeTruthy()
    stubFetch(payload)
    const { container } = render(<QuotaButton {...propsOf()} />)
    await waitFor(() => {
      expect(container.firstChild).toBeNull()
    })
  })

  it('renders the trigger for an ok payload and opens the panel with the window columns', async () => {
    stubFetch(OK_PAYLOAD)
    render(<QuotaButton {...propsOf()} />)
    const trigger = await screen.findByLabelText('供应商配额')
    fireEvent.click(trigger)
    // Header: provider name + plan tier + updated stamp.
    const panel = screen.getByRole('dialog')
    expect(panel.textContent).toContain('智谱 GLM Coding Plan')
    expect(panel.textContent).toContain('Max')
    // Column labels and values — the figures carry the REMAINING share.
    expect(screen.getByText('5 小时')).not.toBeNull()
    expect(screen.getByText('每周')).not.toBeNull()
    expect(screen.getByText('37.5%')).not.toBeNull()
    expect(screen.getByText('60%')).not.toBeNull()
    // The first bar carries the five-hour remaining share (rounded),
    // yellow by the traffic light (37.5% remaining sits in 20–60).
    const fills = panel.querySelectorAll('[class*="fill"]')
    expect(fills.length).toBeGreaterThanOrEqual(1)
    expect((fills[0] as HTMLElement).style.width).toBe('38%')
    expect(fills[0]?.className).toMatch(/warn/)
    // Aux rows carry the reset countdown (shape, not the exact minute).
    const aux = panel.querySelectorAll('[class*="aux"]')
    expect(aux.length).toBeGreaterThanOrEqual(1)
    expect(aux[0]?.textContent).toMatch(/后重置$/)
  })

  it('renders a balance row with the amount, its total, and no reset countdown', async () => {
    stubFetch(BALANCE_PAYLOAD)
    render(<QuotaButton {...propsOf()} />)
    fireEvent.click(await screen.findByLabelText('供应商配额'))
    expect(screen.getByText('余额')).not.toBeNull()
    expect(screen.getByText(/\$6\.80/)).not.toBeNull()
    expect(screen.getByText(/\/ \$10\.00/)).not.toBeNull()
    // The bar carries the REMAINING share (6.8/10 = 68%, green band).
    const panel = screen.getByRole('dialog')
    const fill = panel.querySelector('[class*="fill"]') as HTMLElement | null
    expect(fill?.style.width).toBe('68%')
    expect(fill?.className).toMatch(/ok/)
    expect(panel.querySelector('[class*="aux"]')).toBeNull()
  })

  it('paints the trigger with the exhausted severity class at <20% remaining', async () => {
    const exhausted: QuotaPayload = {
      ...OK_PAYLOAD,
      windows: [{ tier: 'five_hour', usedPercent: 97, resetAt: Date.now() + 10 * 60_000 }],
    }
    stubFetch(exhausted)
    render(<QuotaButton {...propsOf()} />)
    const trigger = await screen.findByLabelText('供应商配额')
    expect(trigger.className).toMatch(/exhausted/)
    fireEvent.click(trigger)
    const panel = screen.getByRole('dialog')
    expect(panel.querySelector('[class*="fill"][class*="exhausted"]')).not.toBeNull()
  })

  it('pools the keys of one vendor: the trigger reads the pool level, not the first key', async () => {
    stubFetch(POOLED_PAYLOAD)
    render(<QuotaButton {...propsOf()} />)
    const trigger = await screen.findByLabelText('供应商配额')
    // One spent key no longer paints the whole vendor red — the pool has
    // room, so the trigger warns (a key died) instead of reading spent.
    expect(trigger.className).toMatch(/warn/)
    expect(trigger.className).not.toMatch(/exhausted/)
    // The ring fills the pool's mean remaining share (1 + 93 + 95)/3.
    const ringC = 2 * Math.PI * 5.5
    expect(trigger.querySelectorAll('circle')[1]?.getAttribute('stroke-dasharray'))
      .toBe(`${((1 + 93 + 95) / 3 / 100 * ringC - 2).toFixed(3)} ${ringC.toFixed(3)}`)
    // The panel still lists every key on its own row.
    fireEvent.click(trigger)
    const panel = screen.getByRole('dialog')
    expect(panel.textContent).toContain('MiniMax (China) · key-a')
    expect(screen.getByText('1%')).not.toBeNull()
    expect(screen.getByText('93%')).not.toBeNull()
    expect(screen.getByText('95%')).not.toBeNull()
  })

  it('reddens the trigger only when every key of the pool is spent', async () => {
    stubFetch({
      ...POOLED_PAYLOAD,
      windows: POOLED_PAYLOAD.windows?.map(window => ({ ...window, usedPercent: 99 })),
    })
    render(<QuotaButton {...propsOf()} />)
    const trigger = await screen.findByLabelText('供应商配额')
    expect(trigger.className).toMatch(/exhausted/)
  })

  it('keeps the button on an error payload and shows the friendly copy with a retry', async () => {
    const fetchMock = stubFetch(ERROR_PAYLOAD)
    render(<QuotaButton {...propsOf()} />)
    const trigger = await screen.findByLabelText('供应商配额')
    // No window to fill — the track sits empty until a retry succeeds.
    expect(trigger.querySelectorAll('circle')).toHaveLength(1)
    expect(trigger.className).toMatch(/icon-error/)
    expectTriggerTip(trigger, '智谱 GLM Coding Plan · 配额查询失败（点击查看）', 'error')
    fireEvent.click(trigger)
    const panel = screen.getByRole('dialog')
    expect(panel.textContent).toContain('配额鉴权失败，请检查该供应商的 API Key 或账号权限。')
    // The raw diagnostic line is never rendered.
    expect(panel.querySelector('[class*="errorDetail"]')).toBeNull()
    expect(panel.querySelector('[class*="updated"]')).not.toBeNull()
    // Retry refetches.
    fireEvent.click(screen.getByText('重试'))
    await waitFor(() => {
      expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2)
    })
  })

  it('renders only actionable copy for every QuotaErrorReason and respects header rules', async () => {
    const cases: Array<{
      error: QuotaError
      expectedText: string
      expectedTip: string
      expectedIcon: 'icon-warn' | 'icon-error'
      hideUpdated?: boolean
    }> = [
      {
        error: { kind: 'no-credential', reason: 'missing-credential', message: 'ZAI_KEY', credentialEnv: 'ZAI_KEY' },
        expectedText: '未配置 API Key（ZAI_KEY），请先在供应商设置中填写。',
        expectedTip: '智谱 GLM Coding Plan · 未配置 API Key',
        expectedIcon: 'icon-warn',
        hideUpdated: true,
      },
      {
        error: { kind: 'no-credential', reason: 'missing-credential', message: 'zai-coding-cn' },
        expectedText: '未配置该供应商的 API Key，请先在供应商设置中填写。',
        expectedTip: '智谱 GLM Coding Plan · 未配置 API Key',
        expectedIcon: 'icon-warn',
        hideUpdated: true,
      },
      {
        error: { kind: 'signed-out', reason: 'signed-out', message: 'deepseek-account' },
        expectedText: '尚未登录 DeepSeek 账号，登录后即可查看余额。',
        expectedTip: '智谱 GLM Coding Plan · 未登录 DeepSeek',
        expectedIcon: 'icon-warn',
        hideUpdated: true,
      },
      {
        error: { kind: 'auth', reason: 'unauthorized', message: 'HTTP 401', httpStatus: 401 },
        expectedText: 'API Key 无效或已过期，请在供应商设置中检查密钥。',
        expectedTip: '智谱 GLM Coding Plan · 配额查询失败（点击查看）',
        expectedIcon: 'icon-error',
      },
      {
        error: { kind: 'auth', reason: 'forbidden', message: 'HTTP 403', httpStatus: 403 },
        expectedText: '当前密钥无权访问配额接口，请检查账号权限或套餐状态。',
        expectedTip: '智谱 GLM Coding Plan · 配额查询失败（点击查看）',
        expectedIcon: 'icon-error',
      },
      {
        error: { kind: 'auth', reason: 'aliyun-ram-policy-missing', message: 'Forbidden.RAM', httpStatus: 403 },
        expectedText: 'RAM 子账号缺少 modelstudio:GenerateCLIAccessToken 权限，请在阿里云 RAM 控制台补充对应策略后重试。',
        expectedTip: '智谱 GLM Coding Plan · 配额查询失败（点击查看）',
        expectedIcon: 'icon-error',
      },
      {
        error: { kind: 'auth', reason: 'aliyun-bailian-permission-denied', message: 'BailianGateway.Team.NotAuthorised', httpStatus: 200 },
        expectedText: '百炼控制台未授予子账号操作权限，请使用主账号在百炼「账号管理 → 编辑权限 → 应用」勾选「智能体-操作」后重试。',
        expectedTip: '智谱 GLM Coding Plan · 配额查询失败（点击查看）',
        expectedIcon: 'icon-error',
      },
      {
        error: { kind: 'http', reason: 'rate-limited', message: 'HTTP 429', httpStatus: 429 },
        expectedText: '配额查询过于频繁，已触发限流，请稍后重试。',
        expectedTip: '智谱 GLM Coding Plan · 配额查询失败（点击查看）',
        expectedIcon: 'icon-error',
      },
      {
        error: { kind: 'http', reason: 'endpoint-not-found', message: 'HTTP 404', httpStatus: 404 },
        expectedText: '配额接口地址不可用（404），上游接口可能已变更。',
        expectedTip: '智谱 GLM Coding Plan · 配额查询失败（点击查看）',
        expectedIcon: 'icon-error',
      },
      {
        error: { kind: 'http', reason: 'server-error', message: 'HTTP 502', httpStatus: 502 },
        expectedText: '供应商服务暂时不可用（HTTP 502），请稍后重试。',
        expectedTip: '智谱 GLM Coding Plan · 配额查询失败（点击查看）',
        expectedIcon: 'icon-error',
      },
      {
        error: { kind: 'http', reason: 'server-error', message: 'HTTP 500' },
        expectedText: '供应商服务暂时不可用，请稍后重试。',
        expectedTip: '智谱 GLM Coding Plan · 配额查询失败（点击查看）',
        expectedIcon: 'icon-error',
      },
      {
        error: { kind: 'http', reason: 'provider-error', message: 'API error: token invalid', providerCode: 1001 },
        expectedText: '供应商返回错误，请稍后重试或检查套餐状态。',
        expectedTip: '智谱 GLM Coding Plan · 配额查询失败（点击查看）',
        expectedIcon: 'icon-error',
      },
      {
        error: { kind: 'network', reason: 'timeout', message: 'The operation was aborted due to timeout' },
        expectedText: '配额查询超时，请检查网络连接或代理后重试。',
        expectedTip: '智谱 GLM Coding Plan · 配额查询失败（点击查看）',
        expectedIcon: 'icon-error',
      },
      {
        error: { kind: 'network', reason: 'unreachable', message: 'connect ECONNREFUSED\n127.0.0.1:3425' },
        expectedText: '无法连接到配额服务，请检查网络、代理或本地网关状态。',
        expectedTip: '智谱 GLM Coding Plan · 配额查询失败（点击查看）',
        expectedIcon: 'icon-error',
      },
      {
        error: { kind: 'network', reason: 'account-service-failed', message: 'account balance failed' },
        expectedText: '获取 DeepSeek 账号余额失败，请稍后重试。',
        expectedTip: '智谱 GLM Coding Plan · 配额查询失败（点击查看）',
        expectedIcon: 'icon-error',
      },
      {
        error: { kind: 'parse', reason: 'invalid-json', message: 'Unexpected token < in JSON' },
        expectedText: '配额接口返回了非预期内容（可能被网关或代理拦截），请检查接口地址与代理设置。',
        expectedTip: '智谱 GLM Coding Plan · 配额查询失败（点击查看）',
        expectedIcon: 'icon-error',
      },
      {
        error: { kind: 'parse', reason: 'unexpected-shape', message: 'missing "data.limits" array' },
        expectedText: '暂未读取到可用配额数据，该账号可能未开通对应套餐或上游格式已变更。',
        expectedTip: '智谱 GLM Coding Plan · 配额查询失败（点击查看）',
        expectedIcon: 'icon-error',
      },
      {
        error: { kind: 'parse', reason: 'internal', message: 'Cannot read properties of undefined' },
        expectedText: '查询配额时发生异常，请稍后重试。',
        expectedTip: '智谱 GLM Coding Plan · 配额查询失败（点击查看）',
        expectedIcon: 'icon-error',
      },
    ]

    for (const item of cases) {
      stubFetch({ ...ERROR_PAYLOAD, error: item.error })
      const view = render(<QuotaButton {...propsOf()} />)
      const trigger = await screen.findByLabelText('供应商配额')
      expect(trigger.className).toContain(item.expectedIcon)
      expectTriggerTip(trigger, item.expectedTip, item.expectedIcon === 'icon-error' ? 'error' : 'amber')
      fireEvent.click(trigger)
      const panel = screen.getByRole('dialog')
      expect(panel.querySelector('[class*="errorText"]')?.textContent).toBe(item.expectedText)
      expect(panel.querySelector('[class*="errorDetail"]')).toBeNull()
      const rawMessage = item.error.message.replace(/\s+/g, ' ').trim()
      if (rawMessage !== '' && !item.expectedText.includes(rawMessage)) {
        expect(panel.textContent).not.toContain(rawMessage)
      }
      if (item.hideUpdated === true) {
        expect(panel.querySelector('[class*="updated"]')).toBeNull()
      } else {
        expect(panel.querySelector('[class*="updated"]')).not.toBeNull()
      }
      view.unmount()
    }
  })

  it('falls back cleanly for legacy hosts without reason and never leaks the raw message', async () => {
    const legacyCases: Array<{ error: QuotaError; expectedText: string }> = [
      { error: { kind: 'no-credential', message: 'OPENAI_API_KEY' }, expectedText: '未配置 API Key（OPENAI_API_KEY），请先在供应商设置中填写。' },
      { error: { kind: 'http', message: 'HTTP 502' }, expectedText: '供应商返回错误，请稍后重试或检查套餐状态。' },
      { error: { kind: 'http', message: 'upstream gateway timeout' }, expectedText: '供应商返回错误，请稍后重试或检查套餐状态。' },
      { error: { kind: 'network', message: 'ECONNREFUSED 127.0.0.1' }, expectedText: '无法连接到配额服务，请检查网络连接或代理后重试。' },
      { error: { kind: 'parse', message: '   ' }, expectedText: '暂未读取到可用配额数据，请稍后重试或检查接口配置。' },
    ]
    for (const item of legacyCases) {
      stubFetch({ ...ERROR_PAYLOAD, error: item.error })
      const view = render(<QuotaButton {...propsOf()} />)
      fireEvent.click(await screen.findByLabelText('供应商配额'))
      const panel = screen.getByRole('dialog')
      expect(panel.querySelector('[class*="errorText"]')?.textContent).toBe(item.expectedText)
      expect(panel.querySelector('[class*="errorDetail"]')).toBeNull()
      const rawMessage = item.error.message.replace(/\s+/g, ' ').trim()
      if (rawMessage !== '' && !item.expectedText.includes(rawMessage)) {
        expect(panel.textContent).not.toContain(rawMessage)
      }
      view.unmount()
    }
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
  })

  it('tiers the panel width: amount-only 200, one bar 232, two bars 320', async () => {
    // Amount-only (the DeepSeek shape): no computable ratio → the minimal
    // plate, the figure reads at a glance.
    stubFetch({
      status: 'ok', provider: 'deepseek-official', providerName: 'DeepSeek',
      adapterId: 'deepseek-balance', fetchedAt: FETCHED_AT, intervalSec: 60,
      windows: [{ tier: 'balance', remainingValue: 110.5, unit: 'cny' }],
    })
    const amountOnly = render(<QuotaButton {...propsOf()} />)
    fireEvent.click(await screen.findByLabelText('供应商配额'))
    expect((screen.getByRole('dialog') as HTMLElement).style.width).toBe('200px')
    amountOnly.unmount()

    // One bar — a balance with a spend total (the OpenRouter shape) or a
    // weekly-only plan — reads the middle plate.
    stubFetch(BALANCE_PAYLOAD)
    const oneBar = render(<QuotaButton {...propsOf()} />)
    fireEvent.click(await screen.findByLabelText('供应商配额'))
    expect((screen.getByRole('dialog') as HTMLElement).style.width).toBe('232px')
    oneBar.unmount()

    // Two bars (5-hour + weekly) and error bodies keep the full plate.
    stubFetch(OK_PAYLOAD)
    render(<QuotaButton {...propsOf()} />)
    fireEvent.click(await screen.findByLabelText('供应商配额'))
    expect((screen.getByRole('dialog') as HTMLElement).style.width).toBe('320px')
  })

  it('labels DeepSeek account purses and widens the plate for both amounts', async () => {
    stubFetch({
      status: 'ok', provider: 'deepseek-account', providerName: 'DeepSeek Account',
      adapterId: 'deepseek-account', fetchedAt: FETCHED_AT, intervalSec: 60,
      windows: [
        { tier: 'balance', remainingValue: 110.5, unit: 'cny', balanceKind: 'recharge' },
        { tier: 'balance', remainingValue: 8, unit: 'cny', balanceKind: 'bonus' },
      ],
    })
    render(<QuotaButton {...propsOf()} />)
    fireEvent.click(await screen.findByLabelText('供应商配额'))
    const panel = screen.getByRole('dialog')
    expect(panel.textContent).toContain('充值余额')
    expect(panel.textContent).toContain('¥110.50')
    expect(panel.textContent).toContain('赠金余额')
    expect(panel.textContent).toContain('¥8.00')
    expect((panel as HTMLElement).style.width).toBe('320px')
  })

  it('keeps the button when the DeepSeek account is signed out', async () => {
    stubFetch({
      status: 'error', provider: 'deepseek-account', providerName: 'DeepSeek Account',
      adapterId: 'deepseek-account', fetchedAt: FETCHED_AT, intervalSec: 60,
      error: { kind: 'signed-out', message: 'deepseek-account' },
    })
    render(<QuotaButton {...propsOf()} />)
    const trigger = await screen.findByLabelText('供应商配额')
    expect(trigger.className).toMatch(/icon-warn/)
    expectTriggerTip(trigger, 'DeepSeek 账号 · 未登录 DeepSeek', 'amber')
    fireEvent.click(trigger)
    const panel = screen.getByRole('dialog')
    expect(panel.textContent).toContain('尚未登录 DeepSeek 账号')
    expect(panel.querySelector('[class*="updated"]')).toBeNull()
    expect(panel.querySelector('[class*="errorDetail"]')).toBeNull()
  })

  it('paints the trigger from the finest window; an absolute amount stays neutral when funded', async () => {
    stubFetch({
      ...OK_PAYLOAD,
      windows: [
        // The 5-hour window is the finest unit and it is healthy — the
        // icon reads GREEN even though the weekly pool is exhausted.
        { tier: 'five_hour', usedPercent: 5, resetAt: Date.now() + 60_000 },
        { tier: 'weekly', usedPercent: 97, resetAt: Date.now() + 3_600_000 },
      ],
    })
    const ringC = 2 * Math.PI * 5.5
    const healthy = render(<QuotaButton {...propsOf()} />)
    const trigger = await screen.findByLabelText('供应商配额')
    expect(trigger.className).toMatch(/icon-ok/)
    expect(trigger.className).not.toMatch(/exhausted/)
    // Remaining-share ring, dash-compensated for the round caps: used 5% →
    // 95% left, two circles (track + fill), dash shortened by the caps'
    // total reach (2 units) so the painted arc equals the nominal share.
    expect(trigger.querySelectorAll('circle')).toHaveLength(2)
    expect(trigger.querySelectorAll('circle')[1]?.getAttribute('stroke-dasharray'))
      .toBe(`${(0.95 * ringC - 2).toFixed(3)} ${ringC.toFixed(3)}`)
    healthy.unmount()

    // A ratio-less amount (the DeepSeek shape) never tints the healthy
    // icon — amounts color only at ≤ 0 (red).
    stubFetch({
      status: 'ok', provider: 'deepseek-official', providerName: 'DeepSeek',
      adapterId: 'deepseek-balance', fetchedAt: FETCHED_AT, intervalSec: 60,
      windows: [{ tier: 'balance', remainingValue: 110.5, unit: 'cny' }],
    })
    render(<QuotaButton {...propsOf()} />)
    const funded = await screen.findByLabelText('供应商配额')
    expect(funded.className).not.toMatch(/icon-/)
    // A funded amount without a total still paints a full (neutral) ring.
    expect(funded.querySelectorAll('circle')).toHaveLength(2)
    expect(funded.querySelectorAll('circle')[1]?.getAttribute('stroke-dasharray'))
      .toBe(`${ringC.toFixed(3)} ${ringC.toFixed(3)}`)
  })

  it('dash-compensates the ring for the round caps; full and tiny shares keep their special paths', async () => {
    const ringC = 2 * Math.PI * 5.5
    const fillOf = (): Promise<Element | null> =>
      screen.findByLabelText('供应商配额')
        .then(trigger => trigger.querySelectorAll('circle')[1] ?? null)

    // Near-full: compensated (nominal − cap reach) with round caps, so the
    // 12-o'clock gap survives the cap extension and any nonzero usage stays
    // visible.
    stubFetch({ ...OK_PAYLOAD, windows: [{ tier: 'five_hour', usedPercent: 1, resetAt: Date.now() + 60_000 }] })
    const nearFull = render(<QuotaButton {...propsOf()} />)
    const nearFill = await fillOf()
    expect(nearFill?.getAttribute('stroke-dasharray')).toBe(`${(0.99 * ringC - 2).toFixed(3)} ${ringC.toFixed(3)}`)
    expect(nearFill?.getAttribute('stroke-linecap')).toBe('round')
    nearFull.unmount()

    // Tiny share (arc no longer than the cap reach): uncompensated — a
    // dash ≤ 0 would paint nothing and drop the nub.
    stubFetch({ ...OK_PAYLOAD, windows: [{ tier: 'five_hour', usedPercent: 97, resetAt: Date.now() + 60_000 }] })
    const tiny = render(<QuotaButton {...propsOf()} />)
    const tinyFill = await fillOf()
    expect(tinyFill?.getAttribute('stroke-dasharray')).toBe(`${(0.03 * ringC).toFixed(3)} ${ringC.toFixed(3)}`)
    expect(tinyFill?.getAttribute('stroke-linecap')).toBe('round')
    tiny.unmount()

    // Exactly full: the entire circumference with a butt cap — compensated
    // caps would only touch at one point, leaving a rim notch that reads
    // as ~98%.
    stubFetch({ ...OK_PAYLOAD, windows: [{ tier: 'five_hour', usedPercent: 0, resetAt: Date.now() + 60_000 }] })
    render(<QuotaButton {...propsOf()} />)
    const fullFill = await fillOf()
    expect(fullFill?.getAttribute('stroke-dasharray')).toBe(`${ringC.toFixed(3)} ${ringC.toFixed(3)}`)
    expect(fullFill?.getAttribute('stroke-linecap')).toBe('butt')
  })

  it('portals the hover tip to the body so it cannot grow the transcript scroller', async () => {
    // The widest tip shape the button paints: a host-matched route's
    // "alias · family" providerName plus the finest window's figure.
    stubFetch({ ...OK_PAYLOAD, providerName: 'cc · Command Code' })
    const { container } = render(<QuotaButton {...propsOf()} />)
    const trigger = await screen.findByLabelText('供应商配额')
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(700, 600, 28, 28))
    fireEvent.mouseEnter(trigger)
    const tip = screen.getByRole('tooltip')
    // Body portal: the bubble must not be laid out inside the composer seat
    // (a `will-change: transform` containing block), where its fixed box
    // would extend `[data-conversation-scroll]` horizontally.
    expect(tip.parentElement).toBe(document.body)
    expect(container.contains(tip)).toBe(false)
    expect(tip.dataset.side).toBe('top')
    expect(tip.dataset.tone).toBe('amber')
    expect(tip.textContent).toBe('cc · Command Code · 37.5%')
    // An open panel still hides the hover tip, even if the pointer re-enters.
    fireEvent.click(trigger)
    expect(screen.queryByRole('tooltip')).toBeNull()
    fireEvent.mouseEnter(trigger)
    expect(screen.queryByRole('tooltip')).toBeNull()
    // Closing the panel re-arms the hint; leaving dismisses it immediately.
    fireEvent.click(trigger)
    fireEvent.mouseEnter(trigger)
    expect(screen.getByRole('tooltip').textContent).toBe('cc · Command Code · 37.5%')
    fireEvent.mouseLeave(trigger)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('closes on outside pointerdown and on Escape', async () => {
    stubFetch(OK_PAYLOAD)
    render(<QuotaButton {...propsOf()} />)
    fireEvent.click(await screen.findByLabelText('供应商配额'))
    expect(screen.getByRole('dialog')).not.toBeNull()
    // A pointerdown inside the root keeps the panel open.
    fireEvent.pointerDown(screen.getByText('5 小时'))
    expect(screen.getByRole('dialog')).not.toBeNull()
    // Outside closes.
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('dialog')).toBeNull()
    // Reopen, then Escape closes.
    fireEvent.click(screen.getByLabelText('供应商配额'))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('portals the panel to document.body, centers on the button, clamps to viewport, and mirrors color-scheme', async () => {
    document.documentElement.style.colorScheme = 'dark'
    stubFetch(OK_PAYLOAD)
    const { container } = render(<QuotaButton {...propsOf()} />)
    const trigger = await screen.findByLabelText('供应商配额')
    // A realistic right-cluster seat: a 28px button, 700px from the left of
    // the 1024px viewport (jsdom's zero rect could not express centering).
    const wrapper = container.firstChild as HTMLElement
    const rect = vi.spyOn(wrapper, 'getBoundingClientRect')
    rect.mockReturnValue({ left: 700, width: 28, top: 600, bottom: 628 } as DOMRect)
    fireEvent.click(trigger)
    const panel = screen.getByRole('dialog') as HTMLElement
    // Rendered under document.body (outside the composer seat container).
    expect(panel.parentElement).toBe(document.body)
    expect(container.contains(panel)).toBe(false)
    // Color-scheme mirrors onto the portaled panel for dark-mode controls/scrollbars.
    expect(panel.style.colorScheme).toBe('dark')
    // Centered on the button in viewport coordinates: 700 + (28 - 320) / 2 = 554.
    expect(panel.style.left).toBe('554px')
    // Near the right edge of the viewport: clamped to 1024 - 16 - 320 = 688.
    rect.mockReturnValue({ left: 960, width: 28, top: 600, bottom: 628 } as DOMRect)
    act(() => { window.dispatchEvent(new Event('resize')) })
    expect(panel.style.left).toBe('688px')
    // A viewport narrower than panel + margins clamps left to the 16px margin.
    act(() => {
      window.innerWidth = 300
      window.dispatchEvent(new Event('resize'))
    })
    expect(panel.style.left).toBe('16px')
    window.innerWidth = 1024
    document.documentElement.style.removeProperty('color-scheme')
  })

  it('scopes each fetch to the session and follows the served cadence', async () => {
    const fetchMock = stubFetch(OK_PAYLOAD)
    render(<QuotaButton {...propsOf('session-7')} />)
    await screen.findByLabelText('供应商配额')
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/token-usage/quota?session=session-7')
    // The payload's intervalSec (60) drives the poll cadence.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    await waitFor(() => {
      expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2)
    })
  })

  it('hides the button and stops background polling on HTTP 404 (disabled sub-component)', async () => {
    let answer404 = true
    const fetchMock = vi.fn(async () => answer404
      ? new Response('Not Found', { status: 404 })
      : new Response(JSON.stringify(OK_PAYLOAD), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }))
    vi.stubGlobal('fetch', fetchMock)
    const chip = modelDirectoryOf('zai-coding-cn')
    render(<QuotaButton {...propsOf('session-disabled', chip.handle)} />)
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
    expect(screen.queryByLabelText('供应商配额')).toBeNull()

    // Background polling stops while disabled (no repeated 404 ticks).
    await vi.advanceTimersByTimeAsync(180_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(screen.queryByLabelText('供应商配额')).toBeNull()

    // Hot re-enable recovers on the next provider/model switch without a page reload.
    answer404 = false
    act(() => { chip.select('minimax') })
    await screen.findByLabelText('供应商配额')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('bounds the portaled panel to the larger vertical space and flips on resize', async () => {
    stubFetch(OK_PAYLOAD)
    const { container } = render(<div style={{ overflowY: 'auto' }}><QuotaButton {...propsOf()} /></div>)
    const trigger = await screen.findByLabelText('供应商配额')
    const clip = container.firstChild as HTMLElement
    vi.spyOn(clip, 'getBoundingClientRect').mockReturnValue({ top: 40, bottom: 700 } as DOMRect)
    const wrapper = clip.firstChild as HTMLElement
    const rect = vi.spyOn(wrapper, 'getBoundingClientRect')
    rect.mockReturnValue({ left: 700, width: 28, top: 430, bottom: 458 } as DOMRect)
    const height = window.innerHeight
    window.innerHeight = 720
    fireEvent.click(trigger)
    const panel = screen.getByRole('dialog') as HTMLElement
    // Above the trigger: 720 - 430 + 8 = 298px from viewport bottom, 366px headroom.
    expect(panel.style.maxHeight).toBe('366px')
    expect(panel.style.bottom).toBe('298px')
    expect(panel.style.top).toBe('')
    // Trigger moves near the top: flips below (108 + 8 = 116px) with 568px headroom.
    rect.mockReturnValue({ left: 700, width: 28, top: 80, bottom: 108 } as DOMRect)
    act(() => { window.dispatchEvent(new Event('resize')) })
    expect(panel.style.maxHeight).toBe('568px')
    expect(panel.style.top).toBe('116px')
    expect(panel.style.bottom).toBe('')
    window.innerHeight = height
  })

  it('sends the live model before a request and refetches within the same provider', async () => {
    const fetchMock = stubFetch(OK_PAYLOAD)
    const chip = modelDirectoryOf('magpie', 'zcode/GLM-5.3')
    render(<QuotaButton {...propsOf('s1', chip.handle)} />)
    await screen.findByLabelText('供应商配额')
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe('/token-usage/quota?session=s1&provider=magpie&model=zcode%2FGLM-5.3')
    act(() => { chip.select('magpie', 'minimax-cn/MiniMax-M3.1-Flash') })
    await waitFor(() => {
      expect(fetchMock.mock.calls.at(-1)?.[0]).toBe('/token-usage/quota?session=s1&provider=magpie&model=minimax-cn%2FMiniMax-M3.1-Flash')
    })
    act(() => { chip.select('magpie', 'group/quick') })
    await waitFor(() => {
      expect(fetchMock.mock.calls.at(-1)?.[0]).toBe('/token-usage/quota?session=s1&provider=magpie&model=group%2Fquick')
    })
  })

  it('names the chip-selected provider in the fetch, before any request', async () => {
    const fetchMock = stubFetch(OK_PAYLOAD)
    const chip = modelDirectoryOf('minimax')
    render(<QuotaButton {...propsOf('s1', chip.handle)} />)
    await screen.findByLabelText('供应商配额')
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/token-usage/quota?session=s1&provider=minimax')
  })

  it('refetches when the chip selection switches providers', async () => {
    const fetchMock = stubFetch(OK_PAYLOAD)
    const chip = modelDirectoryOf('zai-coding-cn')
    render(<QuotaButton {...propsOf('s1', chip.handle)} />)
    await waitFor(() => {
      expect(fetchMock.mock.calls.at(-1)?.[0]).toBe('/token-usage/quota?session=s1&provider=zai-coding-cn')
    })
    // Switching the chip re-renders through the store listener and the
    // next fetch names the new provider (act wraps the store notification
    // so the listener's state update flushes inside the test).
    act(() => { chip.select('minimax') })
    await waitFor(() => {
      expect(fetchMock.mock.calls.at(-1)?.[0]).toBe('/token-usage/quota?session=s1&provider=minimax')
    })
  })

  it('survives a model-directory service that throws for the session', async () => {
    const fetchMock = stubFetch(OK_PAYLOAD)
    const hostile = {
      handle: {
        service: {
          directoryFor: (): never => {
            throw new Error('no scope')
          },
        },
      },
    }
    render(<QuotaButton {...propsOf('s1', hostile.handle)} />)
    await screen.findByLabelText('供应商配额')
    // No provider hint — the fetch carries the session alone.
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/token-usage/quota?session=s1')
  })

  it('does not retain the previous provider snapshot when switching to a provider whose fetch fails', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('provider=broken')) {
        return new Response('server error', { status: 500 })
      }
      return new Response(JSON.stringify(OK_PAYLOAD), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const chip = modelDirectoryOf('zai-coding-cn')
    render(<QuotaButton {...propsOf('s1', chip.handle)} />)
    await screen.findByLabelText('供应商配额')

    act(() => { chip.select('broken') })
    await waitFor(() => {
      expect(screen.queryByLabelText('供应商配额')).toBeNull()
    })
  })

  it('stops background polling when the active provider is unsupported or no-provider', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    stubFetch({ status: 'unsupported', intervalSec: 30 })
    const { unmount } = render(<QuotaButton {...propsOf('s1')} />)
    await waitFor(() => {
      expect(screen.queryByLabelText('供应商配额')).toBeNull()
    })
    const callsAfterUnsupported = setIntervalSpy.mock.calls.filter(([, ms]) => (ms as number) >= 1_000).length
    expect(callsAfterUnsupported).toBe(0)
    unmount()

    stubFetch({ status: 'no-provider', intervalSec: 30 })
    render(<QuotaButton {...propsOf('s2')} />)
    await waitFor(() => {
      expect(screen.queryByLabelText('供应商配额')).toBeNull()
    })
    const callsAfterNoProvider = setIntervalSpy.mock.calls.filter(([, ms]) => (ms as number) >= 1_000).length
    expect(callsAfterNoProvider).toBe(0)
  })

  it('clears the previous provider ring and percentage immediately when switching providers', async () => {
    const nextDeferred = Promise.withResolvers<Response>()
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('provider=new-unsupported')) return nextDeferred.promise
      return new Response(JSON.stringify(OK_PAYLOAD), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const chip = modelDirectoryOf('zai-coding-cn')
    render(<QuotaButton {...propsOf('s1', chip.handle)} />)
    const trigger = await screen.findByLabelText('供应商配额')
    fireEvent.click(trigger)
    expect(screen.getByRole('dialog').textContent).toContain('37.5%')

    // Immediately upon switching provider (before the new request resolves),
    // the previous provider's trigger, ring, and dialog must be gone.
    act(() => { chip.select('new-unsupported') })
    expect(screen.queryByLabelText('供应商配额')).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.body.textContent).not.toContain('37.5%')

    // When the new provider resolves as unsupported, the button stays hidden.
    await act(async () => {
      nextDeferred.resolve(new Response(JSON.stringify(UNSUPPORTED), { status: 200 }))
    })
    await waitFor(() => {
      expect(screen.queryByLabelText('供应商配额')).toBeNull()
    })
  })
})
