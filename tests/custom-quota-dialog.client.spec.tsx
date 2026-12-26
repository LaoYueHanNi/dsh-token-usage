// @vitest-environment jsdom
/**
 * CustomQuotaDialog client tests:
 * - Loads active DSH model providers & templates from `/token-usage/quota/custom`;
 * - Pre-selects suggested template (Volcengine Coding Plan) and region when picking a Volcengine provider;
 * - Allows live connectivity test with draft AK/SK before saving and renders returned quota windows;
 * - Saves rule + write-only secrets, refreshes summary callback, clears password inputs, and supports deleting with secret cleanup.
 */

import { useState } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { CustomQuotaDialog } from '../src/client/CustomQuotaDialog.tsx'
import { zh } from '../src/client/locales.ts'
import {
  QUOTA_CUSTOM_CONFIG_PATH,
  QUOTA_CUSTOM_TEST_PATH,
  type CustomQuotaConfigPayload,
} from '../src/wire.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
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

const t: TranslateNS<'token-usage'> = ((key: string, params?: Record<string, string>) => {
  let text = (zh as Record<string, string>)[key] ?? key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, v)
    }
  }
  return text
}) as TranslateNS<'token-usage'>

beforeAll(() => {
  if (typeof HTMLDialogElement !== 'undefined') {
    if (typeof HTMLDialogElement.prototype.showModal !== 'function') {
      HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
        this.setAttribute('open', '')
      }
    }
    if (typeof HTMLDialogElement.prototype.close !== 'function') {
      HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
        this.removeAttribute('open')
      }
    }
  }
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const TEMPLATES: Extract<CustomQuotaConfigPayload, { status: 'ok' }>['templates'] = [
  {
    id: 'volcengine-coding-plan',
    adapterId: 'volcengine-coding-plan',
    paramFields: [{ key: 'region', kind: 'text', required: false, defaultValue: 'cn-beijing' }],
    secretFields: [
      { key: 'accessKeyId', kind: 'secret', required: true },
      { key: 'secretAccessKey', kind: 'secret', required: true },
    ],
  },
  {
    id: 'volcengine-agent-plan',
    adapterId: 'volcengine-agent-plan',
    paramFields: [{ key: 'region', kind: 'text', required: false, defaultValue: 'cn-beijing' }],
    secretFields: [
      { key: 'accessKeyId', kind: 'secret', required: true },
      { key: 'secretAccessKey', kind: 'secret', required: true },
    ],
  },
  {
    id: 'aliyun-bailian-token-plan',
    adapterId: 'aliyun-bailian-token-plan',
    paramFields: [{ key: 'region', kind: 'text', required: false, defaultValue: 'cn-beijing' }],
    secretFields: [
      { key: 'accessKeyId', kind: 'secret', required: true },
      { key: 'secretAccessKey', kind: 'secret', required: true },
    ],
  },
]

describe('CustomQuotaDialog', () => {
  it('supports adding an active provider, live testing draft AK/SK before saving, saving, and deleting', async () => {
    let entries: Extract<CustomQuotaConfigPayload, { status: 'ok' }>['entries'] = []
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = (init?.method ?? 'GET').toUpperCase()

      if (url === QUOTA_CUSTOM_CONFIG_PATH && method === 'GET') {
        const payload: CustomQuotaConfigPayload = {
          status: 'ok',
          settingsWritable: true,
          credentialsWritable: true,
          templates: TEMPLATES,
          providers: [
            {
              provider: 'ark-coding-plan-cn',
              displayName: 'Ark Coding Plan',
              baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
              suggestedTemplate: 'volcengine-coding-plan',
              suggestedParams: { region: 'cn-beijing' },
            },
          ],
          entries,
        }
        return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
      }

      if (url === QUOTA_CUSTOM_TEST_PATH && method === 'POST') {
        return new Response(JSON.stringify({
          status: 'ok',
          provider: 'ark-coding-plan-cn',
          adapterId: 'volcengine-coding-plan',
          windows: [
            { tier: 'five_hour', name: '5h', usedPercent: 14 },
            { tier: 'weekly', name: 'Weekly', usedPercent: 32 },
            { tier: 'monthly', name: 'Monthly', usedPercent: 8 },
          ],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }

      if (url === QUOTA_CUSTOM_CONFIG_PATH && method === 'PUT') {
        const body = JSON.parse(String(init?.body)) as { provider: string; template: string; enabled: boolean; params?: Record<string, string> }
        entries = [{
          provider: body.provider,
          template: body.template,
          enabled: body.enabled,
          params: body.params ?? { region: 'cn-beijing' },
          secretsConfigured: { accessKeyId: true, secretAccessKey: true },
        }]
        return new Response(JSON.stringify({
          status: 'ok',
          settingsWritable: true,
          credentialsWritable: true,
          templates: TEMPLATES,
          providers: [
            {
              provider: 'ark-coding-plan-cn',
              displayName: 'Ark Coding Plan',
              baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
              suggestedTemplate: 'volcengine-coding-plan',
              suggestedParams: { region: 'cn-beijing' },
            },
          ],
          entries,
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }

      if (url.startsWith(`${QUOTA_CUSTOM_CONFIG_PATH}?provider=`) && method === 'DELETE') {
        entries = []
        return new Response(JSON.stringify({
          status: 'ok',
          settingsWritable: true,
          credentialsWritable: true,
          templates: TEMPLATES,
          providers: [
            {
              provider: 'ark-coding-plan-cn',
              displayName: 'Ark Coding Plan',
              baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
              suggestedTemplate: 'volcengine-coding-plan',
              suggestedParams: { region: 'cn-beijing' },
            },
          ],
          entries,
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }

      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const onConfigChanged = vi.fn()
    render(<CustomQuotaDialog onConfigChanged={onConfigChanged} onClose={() => {}} t={t} />)

    // Wait for active providers to load; manual route-key input must be absent
    // and the unified split editor renders its placeholder state immediately.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: zh['customQuota.selectProviderAria'] })).toBeTruthy()
    })
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByText(zh['customQuota.selectProviderHeading'])).toBeTruthy()
    expect(screen.getByRole('button', { name: zh['customQuota.templateLabel'] }).textContent)
      .toBe(zh['customQuota.selectTemplatePlaceholder'])
    // Initial focus lands on Close rather than the HelpBadge so the tooltip does not auto-open.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: zh['customQuota.close'] }))
    expect(screen.queryByRole('tooltip')).toBeNull()

    // Select active provider via portaled dropdown button (MenuSelect opens a listbox).
    fireEvent.click(screen.getByRole('button', { name: zh['customQuota.selectProviderAria'] }))
    fireEvent.click(screen.getByRole('option', { name: /Ark Coding Plan/ }))
    expect(screen.getByRole('button', { name: zh['customQuota.selectProviderAria'] }).textContent)
      .toContain('Ark Coding Plan')

    // Fill draft AK / SK before saving.
    const akInput = screen.getByLabelText(zh['customQuota.field.accessKeyId']) as HTMLInputElement
    const skInput = screen.getByLabelText(zh['customQuota.field.secretAccessKey']) as HTMLInputElement
    const testBtn = screen.getByRole('button', { name: zh['customQuota.testConnection'] }) as HTMLButtonElement
    expect(testBtn.disabled).toBe(true)

    fireEvent.change(akInput, { target: { value: 'AK_DRAFT_123' } })
    fireEvent.change(skInput, { target: { value: 'SK_DRAFT_456' } })
    expect(testBtn.disabled).toBe(false)

    // Test connection with draft values before saving.
    fireEvent.click(testBtn)
    await waitFor(() => {
      expect(screen.getByText(zh['customQuota.testOk'])).toBeTruthy()
      expect(screen.getByText(/5 小时 14%/)).toBeTruthy()
      expect(screen.getByText(/每周 32%/)).toBeTruthy()
      expect(screen.getByText(/每月 8%/)).toBeTruthy()
    })

    // Save rule -> password inputs clear and "已保存" badges appear.
    fireEvent.click(screen.getByRole('button', { name: zh['customQuota.saveRule'] }))
    await waitFor(() => {
      expect(screen.getByText(zh['customQuota.saved'])).toBeTruthy()
      expect(screen.getAllByText(zh['customQuota.secretSavedBadge']).length).toBe(2)
    })
    expect((screen.getByLabelText(zh['customQuota.field.accessKeyId']) as HTMLInputElement).value).toBe('')

    // Delete rule -> triggers DELETE, clears list, and shows deletion confirmation.
    fireEvent.click(screen.getByRole('button', { name: zh['customQuota.deleteRule'] }))
    await waitFor(() => {
      expect(screen.getByText(zh['customQuota.emptyList'])).toBeTruthy()
      expect(screen.getByText(zh['customQuota.deleted'])).toBeTruthy()
    })
    expect(fetchMock).toHaveBeenCalledWith(
      `${QUOTA_CUSTOM_CONFIG_PATH}?provider=ark-coding-plan-cn`,
      expect.objectContaining({ method: 'DELETE' }),
    )
  })

  it('fetches GET /token-usage/quota/custom exactly once even when parent re-renders with an inline onConfigChanged callback', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      status: 'ok',
      settingsWritable: true,
      credentialsWritable: true,
      templates: TEMPLATES,
      providers: [],
      entries: [],
    } satisfies CustomQuotaConfigPayload), { status: 200, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)

    function HostWrapper() {
      const [, setSummary] = useState<CustomQuotaConfigPayload | null>(null)
      return (
        <CustomQuotaDialog
          onConfigChanged={next => { setSummary(next) }}
          onClose={() => {}}
          t={t}
        />
      )
    }

    render(<HostWrapper />)
    await waitFor(() => {
      expect(screen.getByText(zh['customQuota.emptyList'])).toBeTruthy()
    })
    await new Promise(resolve => { setTimeout(resolve, 40) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('keeps the query template unselected for non-suggested providers until the user picks one', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      status: 'ok',
      settingsWritable: true,
      credentialsWritable: true,
      templates: TEMPLATES,
      providers: [
        {
          provider: 'magpie',
          displayName: 'Magpie',
          baseUrl: 'http://127.0.0.1:3425/v1',
        },
      ],
      entries: [],
    } satisfies CustomQuotaConfigPayload), { status: 200, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)

    render(<CustomQuotaDialog onClose={() => {}} t={t} />)
    await waitFor(() => {
      expect(screen.getByRole('button', { name: zh['customQuota.selectProviderAria'] })).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: zh['customQuota.selectProviderAria'] }))
    fireEvent.click(screen.getByRole('option', { name: 'Magpie' }))

    // Left dropdown reflects the selected new provider; template stays on placeholder.
    expect(screen.getByRole('button', { name: zh['customQuota.selectProviderAria'] }).textContent).toBe('Magpie')
    expect(screen.getByRole('button', { name: zh['customQuota.templateLabel'] }).textContent)
      .toBe(zh['customQuota.selectTemplatePlaceholder'])
    expect(screen.queryByLabelText(zh['customQuota.field.accessKeyId'])).toBeNull()
    expect((screen.getByRole('button', { name: zh['customQuota.saveRule'] }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: zh['customQuota.testConnection'] }) as HTMLButtonElement).disabled).toBe(true)

    // Pick a template explicitly -> template fields appear with default region and Save enables.
    fireEvent.click(screen.getByRole('button', { name: zh['customQuota.templateLabel'] }))
    fireEvent.click(screen.getByRole('option', { name: zh['customQuota.template.volcengineCodingPlan'] }))

    expect(screen.getByLabelText(zh['customQuota.field.accessKeyId'])).toBeTruthy()
    expect((screen.getByLabelText(zh['customQuota.field.region']) as HTMLInputElement).value).toBe('cn-beijing')
    expect((screen.getByRole('button', { name: zh['customQuota.saveRule'] }) as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByRole('button', { name: zh['customQuota.testConnection'] }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('auto-suggests Alibaba Cloud Bailian Token Plan, keeps RAM guidance inside HoverHint, and surfaces two-layer permission errors', async () => {
    let testCallCount = 0
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url === QUOTA_CUSTOM_CONFIG_PATH && method === 'GET') {
        const payload: CustomQuotaConfigPayload = {
          status: 'ok',
          settingsWritable: true,
          credentialsWritable: true,
          templates: TEMPLATES,
          providers: [
            {
              provider: 'qwen-token-plan',
              displayName: 'Qwen Token Plan',
              baseUrl: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
              suggestedTemplate: 'aliyun-bailian-token-plan',
              suggestedParams: { region: 'ap-southeast-1' },
            },
          ],
          entries: [],
        }
        return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url === QUOTA_CUSTOM_TEST_PATH && method === 'POST') {
        testCallCount += 1
        if (testCallCount === 1) {
          return new Response(JSON.stringify({
            status: 'error',
            provider: 'qwen-token-plan',
            adapterId: 'aliyun-bailian-token-plan',
            error: {
              kind: 'auth',
              reason: 'aliyun-ram-policy-missing',
              message: 'Forbidden.RAM',
              providerCode: 'Forbidden.RAM',
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (testCallCount === 2) {
          return new Response(JSON.stringify({
            status: 'error',
            provider: 'qwen-token-plan',
            adapterId: 'aliyun-bailian-token-plan',
            error: {
              kind: 'auth',
              reason: 'aliyun-bailian-permission-denied',
              message: 'No permission',
              providerCode: 'BailianGateway.Team.NotAuthorised',
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({
          status: 'ok',
          provider: 'qwen-token-plan',
          adapterId: 'aliyun-bailian-token-plan',
          planTier: 'Personal Pro',
          windows: [
            { tier: 'monthly', name: 'Monthly', usedPercent: 35, used: 3500, total: 10000 },
          ],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<CustomQuotaDialog onClose={() => {}} t={t} />)
    await waitFor(() => {
      expect(screen.getByRole('button', { name: zh['customQuota.selectProviderAria'] })).toBeTruthy()
    })

    // Select Alibaba Cloud Token Plan provider -> auto-selects template & ap-southeast-1 region.
    fireEvent.click(screen.getByRole('button', { name: zh['customQuota.selectProviderAria'] }))
    fireEvent.click(screen.getByRole('option', { name: /Qwen Token Plan/ }))

    expect(screen.getByRole('button', { name: zh['customQuota.templateLabel'] }).textContent)
      .toBe(zh['customQuota.template.aliyunBailianTokenPlan'])
    expect((screen.getByLabelText(zh['customQuota.field.region']) as HTMLInputElement).value).toBe('ap-southeast-1')

    // Compact UI rule: RAM permission guidance is tucked inside HoverHint `?`, NOT rendered inline.
    expect(screen.queryByText(/AliyunTokenPlanReadOnlyAccess/)).toBeNull()
    const helpBadges = screen.getAllByRole('note', { name: zh['card.hintBadgeAria'] })
    const templateBadge = helpBadges.at(-1)!
    fireEvent.mouseEnter(templateBadge)
    await waitFor(() => {
      const tip = screen.getByRole('tooltip')
      expect(tip.textContent).toContain('AliyunTokenPlanReadOnlyAccess')
      expect(tip.textContent).toContain('AliyunBSSReadOnlyAccess')
      expect(tip.textContent).toContain('modelstudio:GenerateCLIAccessToken')
      expect(tip.textContent).toContain('智能体-操作')
    })

    // Enter draft AK/SK and test both permission error layers + success preview.
    fireEvent.change(screen.getByLabelText(zh['customQuota.field.accessKeyId']), { target: { value: 'LTAI_1' } })
    fireEvent.change(screen.getByLabelText(zh['customQuota.field.secretAccessKey']), { target: { value: 'SK_1' } })
    const testBtn = screen.getByRole('button', { name: zh['customQuota.testConnection'] })

    fireEvent.click(testBtn)
    await waitFor(() => {
      expect(screen.getByText(zh['quota.error.reason.aliyunRamPolicyMissing'])).toBeTruthy()
    })

    fireEvent.click(testBtn)
    await waitFor(() => {
      expect(screen.getByText(zh['quota.error.reason.aliyunBailianPermissionDenied'])).toBeTruthy()
    })

    fireEvent.click(testBtn)
    await waitFor(() => {
      expect(screen.getByText(zh['customQuota.testOkWithTier'].replace('{tier}', 'Personal Pro'))).toBeTruthy()
      expect(screen.getByText(/每月 35% \(3500\/10000\)/)).toBeTruthy()
    })
  })
})
