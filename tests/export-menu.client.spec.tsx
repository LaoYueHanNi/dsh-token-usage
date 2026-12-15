// @vitest-environment jsdom
/**
 * ExportMenu tests: grouped menu rendering, activeTab badge, keyboard
 * navigation, outside pointerdown & Escape focus return, query parameter
 * encoding (zh/en + non-empty filters), Blob download + URL revocation,
 * double-click prevention while exporting, truncated notice, and HTTP/network
 * error reporting.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { ExportMenu } from '../src/client/ExportMenu.tsx'
import { en, zh } from '../src/client/locales.ts'
import { EXPORT_PATH } from '../src/wire.ts'

const tZh = ((key: string): string => (zh as Record<string, string>)[key] ?? key) as TranslateNS<'token-usage'>
const tEn = ((key: string): string => (en as Record<string, string>)[key] ?? key) as TranslateNS<'token-usage'>

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('ExportMenu', () => {
  it('renders a lightweight trigger, grouped menu items, separator, and activeTab badge', () => {
    render(
      <ExportMenu
        from="2026-12-01"
        to="2026-12-06"
        project=""
        model=""
        activeTab="model"
        onOpenShare={vi.fn()}
        onError={vi.fn()}
        t={tZh}
      />,
    )

    const trigger = screen.getByRole('button', { name: '导出' })
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('menu')).toBeNull()

    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    const menu = screen.getByRole('menu', { name: '导出与分享' })
    expect(within(menu).getByText('分享图')).toBeTruthy()
    expect(within(menu).getByText('汇总报表（当前筛选）')).toBeTruthy()
    expect(within(menu).getByText('原始明细')).toBeTruthy()
    expect(within(menu).getAllByRole('separator')).toHaveLength(2)

    const items = within(menu).getAllByRole('menuitem')
    expect(items.map(item => item.textContent)).toEqual([
      '生成账单分享图',
      '按日汇总',
      '按项目',
      '按模型当前',
      '按会话',
      '按供应商',
      '逐条请求明细',
    ])
  })

  it('opens the bill-share dialog from the top group and closes the menu without exporting CSV', () => {
    const onOpenShare = vi.fn()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    render(
      <ExportMenu
        from="2026-12-01"
        to="2026-12-06"
        project="repo"
        model=""
        onOpenShare={onOpenShare}
        onError={vi.fn()}
        t={tZh}
      />,
    )

    const trigger = screen.getByRole('button', { name: '导出' })
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: '生成账单分享图' }))

    expect(onOpenShare).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('closes on outside pointerdown without stealing focus and on Escape returning focus to trigger', () => {
    render(
      <div>
        <button type="button">外部按钮</button>
        <ExportMenu from="" to="" project="" model="" onOpenShare={vi.fn()} onError={vi.fn()} t={tZh} />
      </div>,
    )

    const trigger = screen.getByRole('button', { name: '导出' })
    const outside = screen.getByRole('button', { name: '外部按钮' })
    fireEvent.click(trigger)
    expect(screen.getByRole('menu')).toBeTruthy()

    outside.focus()
    fireEvent.pointerDown(outside)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(outside)

    fireEvent.click(trigger)
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('supports keyboard navigation (ArrowDown, ArrowUp, Home, End, Enter, Space)', async () => {
    const createObjectURL = vi.fn(() => 'blob:mock-1')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL }))
    const fetchMock = vi.fn(async () => new Response('csv', {
      status: 200,
      headers: { 'content-disposition': 'attachment; filename="daily.csv"' },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const origClick = HTMLAnchorElement.prototype.click
    HTMLAnchorElement.prototype.click = function () {}

    try {
      render(<ExportMenu from="" to="" project="" model="" onOpenShare={vi.fn()} onError={vi.fn()} t={tZh} />)

      const trigger = screen.getByRole('button', { name: '导出' })
      trigger.focus()
      fireEvent.keyDown(trigger, { key: 'ArrowDown' })
      expect(screen.getByRole('menu')).toBeTruthy()
      expect(document.activeElement?.textContent).toBe('生成账单分享图')

      fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
      expect(document.activeElement?.textContent).toBe('按日汇总')

      fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
      expect(document.activeElement?.textContent).toBe('按项目')

      fireEvent.keyDown(document.activeElement!, { key: 'End' })
      expect(document.activeElement?.textContent).toBe('逐条请求明细')

      fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
      expect(document.activeElement?.textContent).toBe('按供应商')

      fireEvent.keyDown(document.activeElement!, { key: 'Home' })
      expect(document.activeElement?.textContent).toBe('生成账单分享图')

      fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
      expect(document.activeElement?.textContent).toBe('按日汇总')

      fireEvent.keyDown(document.activeElement!, { key: ' ' })
      expect(screen.queryByRole('menu')).toBeNull()

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-1')
      })

      // ArrowUp on closed trigger opens at the last item, Enter triggers records export.
      fireEvent.keyDown(trigger, { key: 'ArrowUp' })
      expect(document.activeElement?.textContent).toBe('逐条请求明细')
      fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(2)
        expect(String(fetchMock.mock.calls[1]![0])).toContain('kind=records')
      })
    } finally {
      HTMLAnchorElement.prototype.click = origClick
    }
  })

  it('builds URL with active non-empty filters and locale, downloads Blob, revokes URL, and guards re-clicks', async () => {
    let resolveFetch!: (response: Response) => void
    const fetchMock = vi.fn(() => new Promise<Response>(resolve => { resolveFetch = resolve }))
    vi.stubGlobal('fetch', fetchMock)

    const createObjectURL = vi.fn(() => 'blob:export-url')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL }))

    const clickedAnchors: Array<{ href: string; download: string; inBody: boolean }> = []
    const origClick = HTMLAnchorElement.prototype.click
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement): void {
      clickedAnchors.push({
        href: this.href,
        download: this.download,
        inBody: document.body.contains(this),
      })
    }

    const onError = vi.fn()
    const onNotice = vi.fn()
    try {
      render(
        <ExportMenu
          from="2026-12-01"
          to="2026-12-06"
          project="my-repo"
          model=""
          activeTab="session"
          onOpenShare={vi.fn()}
          onError={onError}
          onNotice={onNotice}
          t={tEn}
        />,
      )

      fireEvent.click(screen.getByRole('button', { name: 'Export' }))
      expect(screen.getByText('Current')).toBeTruthy()
      fireEvent.click(screen.getByRole('menuitem', { name: 'By project' }))

      // Menu closes immediately and trigger disables while exporting.
      expect(screen.queryByRole('menu')).toBeNull()
      const exportingBtn = screen.getByRole('button', { name: 'Exporting…' }) as HTMLButtonElement
      expect(exportingBtn.disabled).toBe(true)
      fireEvent.click(exportingBtn)
      expect(fetchMock).toHaveBeenCalledTimes(1)

      const requestUrl = new URL(String(fetchMock.mock.calls[0]![0]), 'http://localhost')
      expect(requestUrl.pathname).toBe(EXPORT_PATH)
      expect(requestUrl.searchParams.get('kind')).toBe('project')
      expect(requestUrl.searchParams.get('lang')).toBe('en')
      expect(requestUrl.searchParams.get('from')).toBe('2026-12-01')
      expect(requestUrl.searchParams.get('to')).toBe('2026-12-06')
      expect(requestUrl.searchParams.get('project')).toBe('my-repo')
      expect(requestUrl.searchParams.has('model')).toBe(false)
      expect(fetchMock.mock.calls[0]![1]).toEqual({ cache: 'no-store' })

      resolveFetch(new Response('col1,col2\n1,2\n', {
        status: 200,
        headers: {
          'content-disposition': 'attachment; filename="token-usage-project-2026-12-01_2026-12-06.csv"',
          'x-token-usage-truncated': 'true',
        },
      }))

      await waitFor(() => {
        expect((screen.getByRole('button', { name: 'Export' }) as HTMLButtonElement).disabled).toBe(false)
      })
      expect(onNotice).toHaveBeenCalledWith(tEn('export.truncated'))
      expect(onError).not.toHaveBeenCalled()
      expect(createObjectURL).toHaveBeenCalledTimes(1)
      expect(clickedAnchors).toEqual([{
        href: 'blob:export-url',
        download: 'token-usage-project-2026-12-01_2026-12-06.csv',
        inBody: true,
      }])
      expect(document.querySelector('a[download]')).toBeNull()
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:export-url')
    } finally {
      HTMLAnchorElement.prototype.click = origClick
    }
  })

  it('falls back to token-usage-<kind>.csv when Content-Disposition is missing', async () => {
    const createObjectURL = vi.fn(() => 'blob:fallback')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL }))
    vi.stubGlobal('fetch', vi.fn(async () => new Response('a,b\n', { status: 200 })))

    const downloads: string[] = []
    const origClick = HTMLAnchorElement.prototype.click
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement): void {
      downloads.push(this.download)
    }

    try {
      render(<ExportMenu from="" to="" project="" model="deepseek-chat" onOpenShare={vi.fn()} onError={vi.fn()} t={tZh} />)
      fireEvent.click(screen.getByRole('button', { name: '导出' }))
      fireEvent.click(screen.getByRole('menuitem', { name: '按模型' }))

      await waitFor(() => {
        expect(downloads).toEqual(['token-usage-model.csv'])
      })
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:fallback')
    } finally {
      HTMLAnchorElement.prototype.click = origClick
    }
  })

  it.each(['http-error', 'network-error'] as const)('reports export failure on %s without throwing and re-enables trigger', async (mode) => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (mode === 'network-error') throw new Error('offline')
      return new Response('server error', { status: 500 })
    }))
    const onError = vi.fn()
    const onNotice = vi.fn()

    render(<ExportMenu from="" to="" project="" model="" onOpenShare={vi.fn()} onError={onError} onNotice={onNotice} t={tZh} />)
    fireEvent.click(screen.getByRole('button', { name: '导出' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '按日汇总' }))

    await waitFor(() => {
      expect(onError).toHaveBeenCalledWith(tZh('export.failed'))
    })
    expect(onNotice).not.toHaveBeenCalled()
    expect((screen.getByRole('button', { name: '导出' }) as HTMLButtonElement).disabled).toBe(false)
  })
})
