// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { PricingAssociationProvider, UnpricedModelTag, ModelAssociationBadge } from '../src/client/PricingAssociations.tsx'
import { PricingStatus } from '../src/client/PricingStatus.tsx'
import { CustomPricingDialog } from '../src/client/CustomPricing.tsx'
import { zh } from '../src/client/locales.ts'
import type { CustomModelPriceStatus, CustomPricingPayload, ModelResolution } from '../src/wire.ts'
import { CUSTOM_PRICING_PATH } from '../src/wire.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => {
  const { cloneElement } = await import('react')
  return { Tooltip: (props: { label: string; children: React.ReactElement }) => cloneElement(props.children) }
})

const t = ((key: string, params?: Record<string, unknown>) =>
  ((zh as Record<string, string>)[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => String(params?.[name] ?? ''))) as TranslateNS<'token-usage'>

const unresolved = (rawName = 'vendor/new-model'): ModelResolution => ({
  rawName,
  status: 'unmatched',
  strippedPrefix: false,
  candidates: [],
})

const emptyPayload = (): CustomPricingPayload => ({
  directoryToken: 'dir-1',
  revision: 0,
  storageState: 'ready',
  pricingAvailable: true,
  writesPaused: false,
  currency: 'CNY',
  usdExchangeRate: 7,
  prices: [],
})

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new Event('close')) }
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('custom model pricing UI', () => {
  it('opens quick custom-price form from UnpricedModelTag, saves and dispatches refresh', async () => {
    let current = emptyPayload()
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      expect(url.pathname).toBe(CUSTOM_PRICING_PATH)
      if (options?.method === 'POST') {
        const body = JSON.parse(String(options.body))
        current = {
          ...current,
          revision: (current.revision ?? 0) + 1,
          prices: [{
            modelId: body.modelId,
            currency: body.currency,
            inputPerMillion: body.inputPerMillion,
            outputPerMillion: body.outputPerMillion,
            ...(body.cacheReadPerMillion !== undefined ? { cacheReadPerMillion: body.cacheReadPerMillion } : {}),
            state: 'active',
          }],
        }
        return Response.json(current)
      }
      const modelId = url.searchParams.get('modelId')
      return Response.json({ ...current, ...(modelId !== null ? { resolution: unresolved(modelId) } : {}) })
    })
    vi.stubGlobal('fetch', fetchMock)

    const onChanged = vi.fn()
    window.addEventListener('token-usage:custom-pricing-changed', onChanged)

    render(
      <PricingAssociationProvider view={{ symbol: '￥', rate: 1 }} t={t} resolutions={[unresolved()]}>
        <UnpricedModelTag model="vendor/new-model" t={t} />
      </PricingAssociationProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: '未定价' }))
    const unpricedDialog = screen.getByRole('dialog', { name: t('association.unpricedTitle') })
    expect(within(unpricedDialog).getByRole('button', { name: t('association.choose') })).toBeTruthy()
    fireEvent.click(within(unpricedDialog).getByRole('button', { name: t('customPricing.quickEntry') }))

    const dialog = await screen.findByRole('dialog', { name: t('customPricing.title') })
    const inputEl = await within(dialog).findByLabelText(t('customPricing.inputRate'))
    const outputEl = within(dialog).getByLabelText(t('customPricing.outputRate'))
    const cacheReadEl = within(dialog).getByLabelText(t('customPricing.cacheReadRate'))

    fireEvent.change(inputEl, { target: { value: '2.5' } })
    fireEvent.change(outputEl, { target: { value: '10' } })
    fireEvent.change(cacheReadEl, { target: { value: '0.25' } })
    fireEvent.click(within(dialog).getByRole('button', { name: t('customPricing.save') }))

    await waitFor(() => expect(screen.queryByRole('dialog', { name: t('customPricing.title') })).toBeNull())
    expect(onChanged).toHaveBeenCalledTimes(1)
    const postCall = fetchMock.mock.calls.find(call => call[1]?.method === 'POST')
    expect(JSON.parse(String(postCall?.[1]?.body))).toMatchObject({
      modelId: 'vendor/new-model',
      currency: 'CNY',
      inputPerMillion: 2.5,
      outputPerMillion: 10,
      cacheReadPerMillion: 0.25,
      revision: 0,
      directoryToken: 'dir-1',
    })
    window.removeEventListener('token-usage:custom-pricing-changed', onChanged)
  })

  it('prompts user to remove local override when cloud official pricing covers the model', async () => {
    const covered: CustomModelPriceStatus = {
      modelId: 'vendor/now-official',
      currency: 'CNY',
      inputPerMillion: 5,
      outputPerMillion: 15,
      state: 'cloud-available',
      cloudModelId: 'official-model',
    }
    let current: CustomPricingPayload = { ...emptyPayload(), revision: 3, prices: [covered] }
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      expect(url.pathname).toBe(CUSTOM_PRICING_PATH)
      if (options?.method === 'DELETE') {
        const body = JSON.parse(String(options.body))
        expect(body).toEqual({ modelId: 'vendor/now-official', revision: 3, directoryToken: 'dir-1' })
        current = { ...current, revision: 4, prices: [] }
        return Response.json(current)
      }
      return Response.json(current)
    })
    vi.stubGlobal('fetch', fetchMock)

    const onChanged = vi.fn()
    window.addEventListener('token-usage:custom-pricing-changed', onChanged)

    render(
      <PricingAssociationProvider view={{ symbol: '￥', rate: 1 }} t={t}>
        <PricingStatus costState="ready" cloudCoveredCustomPrices={[covered]} t={t} />
      </PricingAssociationProvider>,
    )

    expect(screen.getByText(/vendor\/now-official/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: t('customPricing.removeAllCovered') }))

    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
    expect(fetchMock.mock.calls.some(call => call[1]?.method === 'DELETE')).toBe(true)
    window.removeEventListener('token-usage:custom-pricing-changed', onChanged)
  })

  it('lists custom prices in manager mode and highlights cloud-available overrides', async () => {
    const covered: CustomModelPriceStatus = {
      modelId: 'vendor/covered',
      currency: 'USD',
      inputPerMillion: 1,
      outputPerMillion: 4,
      state: 'cloud-available',
      cloudModelId: 'cloud-covered',
    }
    const activeItem: CustomModelPriceStatus = {
      modelId: 'vendor/local-only',
      currency: 'CNY',
      inputPerMillion: 2,
      outputPerMillion: 6,
      state: 'active',
    }
    const payload: CustomPricingPayload = { ...emptyPayload(), revision: 2, prices: [covered, activeItem] }
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(payload)))

    render(<CustomPricingDialog initialModel={null} view={{ symbol: '￥', rate: 1 }} t={t} onClose={vi.fn()} />)
    await screen.findByText('vendor/covered')
    expect(screen.getByText('vendor/local-only')).toBeTruthy()
    expect(screen.getByText(/cloud-covered/)).toBeTruthy()
    expect(screen.getByRole('button', { name: t('customPricing.removeOverride') })).toBeTruthy()
    expect(screen.getByRole('button', { name: t('customPricing.edit') })).toBeTruthy()
  })

  it('renders editable custom-pricing badge on rows using active custom pricing', async () => {
    const customResolution: ModelResolution = {
      rawName: 'vendor/local-only',
      status: 'matched',
      modelId: 'vendor/local-only',
      method: 'custom',
      strippedPrefix: false,
      candidates: [],
      customPrice: {
        modelId: 'vendor/local-only',
        currency: 'CNY',
        inputPerMillion: 2,
        outputPerMillion: 6,
        state: 'active',
      },
    }
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      ...emptyPayload(),
      revision: 1,
      prices: [customResolution.customPrice],
      resolution: customResolution,
    })))

    render(
      <PricingAssociationProvider view={{ symbol: '￥', rate: 1 }} t={t} resolutions={[customResolution]}>
        <ModelAssociationBadge model="vendor/local-only" t={t} />
      </PricingAssociationProvider>,
    )

    const btn = screen.getByRole('button', { name: /本地自定义单价/ })
    fireEvent.click(btn)
    const dialog = await screen.findByRole('dialog', { name: t('customPricing.title') })
    expect(await within(dialog).findByDisplayValue('2')).toBeTruthy()
    expect(within(dialog).getByDisplayValue('6')).toBeTruthy()
  })
})
