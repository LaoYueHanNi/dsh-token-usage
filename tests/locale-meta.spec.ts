/**
 * 包级本地化元数据契约：宿主 `dsh-app-boot` 经 `package.json` 的 exports 解析
 * `<包名>/locale/en.json` 作扫描锚点，再 `readdirSync` 同目录的整份词典集，把各
 * JSON 的 `meta.title` / `meta.description` 合成为 `{ en: <package.json 原值>, zh: … }`，
 * 前端再用 `dsh-client-locale` 的 `resolveText()` 按界面语言取值。插件页的正文
 * （`meta.detail`）另由 `readBundleDetail` 按同一份语言链取 locale JSON，未声明时
 * 才回退渲染整份 README；声明了却缺失/超 1 MiB 是错误，不是回退。
 *
 * 四个环节缺任何一个都是静默失效——宿主不报错，文案只是无声退回 `package.json`
 * 的英文原值：exports 白名单挡住子路径、files 漏掉目录、en.json 缺失让同目录的
 * zh.json 一并被忽略、zh.json 字段为空让宿主 `textOf()` 抛错。这里逐条钉住。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { en as clientEn, zh as clientZh } from '../src/client/locales.ts'

const repoRoot = join(import.meta.dirname, '..')
const localeDir = join(repoRoot, 'locale')
const quotaLocaleDir = join(localeDir, 'quota')
const require = createRequire(join(repoRoot, 'smoke.cjs'))
const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
  name: string
  description: string
  icon?: string
  engines?: { node?: string; dsh?: string }
  exports: Record<string, string | { types?: string; default?: string }>
  files: string[]
}

/** 宿主 dsh-client-locale 接受的语言 id 形状（LOCALE_ID_PATTERN）。 */
const LOCALE_ID_PATTERN = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u

/** 一份词典的 meta；字段存在时必须是宿主 textOf() 认可的非空字符串。 */
interface Meta {
  title?: string
  description?: string
  detail?: string
}

const readMeta = (id: string): Meta =>
  JSON.parse(readFileSync(join(localeDir, `${id}.json`), 'utf8')).meta ?? {}

/**
 * 复刻宿主 localizedText()：以 en.json 为锚点扫描同目录词典集，en 以 package.json
 * 原值为基线，再由各词典（含 en.json 自身的条目）覆盖。
 */
const localizedText = (): Record<string, Meta> => {
  const text: Record<string, Meta> = {
    en: { title: pkg.name, description: pkg.description },
  }
  for (const file of readdirSync(localeDir).filter((f) => f.endsWith('.json'))) {
    const id = basename(file, '.json')
    if (!LOCALE_ID_PATTERN.test(id)) continue
    const meta = readMeta(id)
    if (meta.title) text[id] = { ...text[id], title: meta.title }
    if (meta.description) text[id] = { ...text[id], description: meta.description }
  }
  return text
}

/** dsh-client-locale 的浏览器半包是 esbuild IIFE，Node 下需 shim 出 window。 */
interface LocaleRuntime {
  setLocale: (id: string) => void
  resolveText: (text: Record<string, Meta>) => Meta
}
let LocaleRuntime!: new (ctx: unknown, host: undefined, bootstrap: undefined) => LocaleRuntime

beforeAll(() => {
  let namespace: Record<string, unknown> = {}
  ;(globalThis as Record<string, unknown>)['window'] = {
    __ModuleLoader__: {
      load: (module: { factory: (injectedRequire: (spec: string) => unknown) => unknown }) => {
        namespace = module.factory((spec) => {
          try {
            return require(spec)
          } catch {
            // 浏览器 UI 依赖在纯 Node 下不可达，LocaleRuntime 不碰它们。
            return {}
          }
        }) as Record<string, unknown>
      },
    },
  }
  require('@deepseek-ai/dsh-client-locale/client')
  LocaleRuntime = namespace['LocaleRuntime'] as new (
    ctx: unknown, host: undefined, bootstrap: undefined,
  ) => LocaleRuntime
})

describe('package locale metadata contract', () => {
  it('exports 放行 locale 词典子路径（宿主经 ModuleLoader 解析白名单）', () => {
    expect(pkg.exports['./locale/*.json']).toBe('./locale/*.json')
  })

  it('files 收录 locale 目录（否则 npm pack 漏掉词典）', () => {
    expect(pkg.files).toContain('locale')
  })

  it('en.json 存在且承载完整英文 meta——它同时是目录扫描的锚点，缺失会让 zh.json 一并被忽略', () => {
    expect(readdirSync(localeDir)).toContain('en.json')
    const { title, description, detail } = readMeta('en')
    expect(title).toBe('Token Usage')
    expect(description).not.toBe('')
    expect(detail).toBe('docs/DETAIL.md')
  })

  it('zh.json 的两个字段都是非空字符串（空串会让宿主 textOf 抛错）', () => {
    const { title, description } = readMeta('zh')
    expect(typeof title).toBe('string')
    expect(title).not.toBe('')
    expect(typeof description).toBe('string')
    expect(description).not.toBe('')
  })

  it('词典文件名匹配宿主语言 id 形状（zh 而非 zh-CN）', () => {
    const jsonFiles = readdirSync(localeDir).filter((f) => f.endsWith('.json'))
    expect(jsonFiles.map((f) => basename(f, '.json')))
      .toEqual(expect.arrayContaining(['en', 'zh']))
    for (const id of jsonFiles.map((f) => basename(f, '.json'))) {
      expect(LOCALE_ID_PATTERN.test(id)).toBe(true)
    }
  })
})

describe('localized display text', () => {
  it('扫描出的词典集含 zh，且文案未与英文原文拼接', () => {
    const text = localizedText()
    expect(Object.keys(text).sort()).toEqual(['en', 'zh'])
    expect(text['zh']?.description).toBe(readMeta('zh').description)
    expect(text['zh']?.description).not.toBe(pkg.description)
  })

  it('中文界面取到 zh 文案', () => {
    const runtime = new LocaleRuntime({ emit() {} }, undefined, undefined)
    runtime.setLocale('zh')
    const text = runtime.resolveText(localizedText())
    expect(text.title).toBe(readMeta('zh').title)
    expect(text.description).toBe(readMeta('zh').description)
  })

  it('英文界面取 en.json 的英文文案（不再是 package.json 原值）', () => {
    const runtime = new LocaleRuntime({ emit() {} }, undefined, undefined)
    runtime.setLocale('en')
    const text = runtime.resolveText(localizedText())
    expect(text.title).toBe(readMeta('en').title)
    expect(text.description).toBe(readMeta('en').description)
    expect(`${text.title} ${text.description}`).not.toMatch(/[\u4e00-\u9fa5]/u)
  })
})

describe('plugin detail document contract', () => {
  /** 宿主按语言链逐个 locale 取 `meta.detail`，声明了就按包内相对路径读文档。 */
  const declared = (id: string): string => {
    const detail = readMeta(id).detail
    expect(typeof detail).toBe('string')
    return detail as string
  }

  it('两份 locale 各自声明本语言的正文（英文 DETAIL.md，中文 DETAIL.zh.md）', () => {
    expect(declared('en')).toBe('docs/DETAIL.md')
    expect(declared('zh')).toBe('docs/DETAIL.zh.md')
  })

  it('detail 路径相对包根、以 / 分隔、以 .md 结尾且不越出包目录', () => {
    for (const id of ['en', 'zh']) {
      const detail = declared(id)
      expect(detail.endsWith('.md')).toBe(true)
      expect(detail.startsWith('/')).toBe(false)
      expect(detail.includes('\\')).toBe(false)
      expect(detail.split('/')).not.toContain('..')
    }
  })

  it('声明的文档真实存在、非空且未超过宿主 detailMaxBytes（1 MiB）', () => {
    for (const id of ['en', 'zh']) {
      const bytes = statSync(join(repoRoot, declared(id))).size
      expect(bytes).toBeGreaterThan(0)
      expect(bytes).toBeLessThan(1024 * 1024)
    }
  })

  it('files 逐文件收录两份文档（漏收则 npm pack 不带，宿主取不到正文）', () => {
    expect(pkg.files).toEqual(expect.arrayContaining(['docs/DETAIL.md', 'docs/DETAIL.zh.md']))
  })
})

describe('插件图标与 DSH 引擎元数据', () => {
  it('package.json 声明顶层 icon 与 engines.dsh，且 files 收录 icon.svg', () => {
    expect(pkg.icon).toBe('./icon.svg')
    expect(pkg.files).toContain('icon.svg')
    expect(pkg.engines?.dsh).toBe('>=0.2.1-rc.3')
  })

  it('icon.svg 存在、在 256 KiB 上限内且符合自包含几何 SVG 规范', () => {
    const iconPath = join(repoRoot, 'icon.svg')
    const bytes = statSync(iconPath).size
    expect(bytes).toBeGreaterThan(0)
    expect(bytes).toBeLessThanOrEqual(256 * 1024)

    const svg = readFileSync(iconPath, 'utf8')
    expect(svg).toMatch(/viewBox="0 0 36 36"/)
    // DSH 插件管理页以图片方式加载图标，禁止脚本、外链、样式块与文本节点。
    expect(svg).not.toMatch(/<(?:script|style|text|image|foreignObject)\b/i)
    expect(svg).not.toMatch(/\son[a-z]+\s*=/i)
  })
})

describe('quota 子组件本地化与图标契约', () => {
  const readQuotaMeta = (id: string): Meta =>
    JSON.parse(readFileSync(join(quotaLocaleDir, `${id}.json`), 'utf8')).meta ?? {}

  const quotaLocalizedText = (): Record<string, Meta> => {
    const text: Record<string, Meta> = {}
    for (const file of readdirSync(quotaLocaleDir).filter((f) => f.endsWith('.json'))) {
      const id = basename(file, '.json')
      if (!LOCALE_ID_PATTERN.test(id)) continue
      const meta = readQuotaMeta(id)
      if (meta.title) text[id] = { ...text[id], title: meta.title }
      if (meta.description) text[id] = { ...text[id], description: meta.description }
    }
    return text
  }

  it('exports 放行 ./quota、./quota/locale/*.json 与 ./quota/icon（子路径组件不继承包根 package.json）', () => {
    expect(pkg.exports['./quota']).toEqual({
      types: './lib/quota/plugin.d.ts',
      default: './lib/quota/plugin.js',
    })
    expect(pkg.exports['./quota/locale/*.json']).toBe('./locale/quota/*.json')
    expect(pkg.exports['./quota/icon']).toBe('./icon.svg')
  })

  it('locale/quota 下包含 en.json 与 zh.json 且 meta 字段完整、语言匹配', () => {
    const jsonFiles = readdirSync(quotaLocaleDir).filter((f) => f.endsWith('.json'))
    expect(jsonFiles.map((f) => basename(f, '.json')).sort()).toEqual(['en', 'zh'])
    const en = readQuotaMeta('en')
    const zh = readQuotaMeta('zh')
    expect(typeof en.title).toBe('string')
    expect(en.title).not.toBe('')
    expect(typeof en.description).toBe('string')
    expect(en.description).not.toBe('')
    expect(`${en.title} ${en.description}`).not.toMatch(/[\u4e00-\u9fa5]/u)
    expect(typeof zh.title).toBe('string')
    expect(zh.title).not.toBe('')
    expect(typeof zh.description).toBe('string')
    expect(zh.description).not.toBe('')
  })

  it('LocaleRuntime 按当前界面语言解析子组件标题与说明', () => {
    const text = quotaLocalizedText()
    const runtime = new LocaleRuntime({ emit() {} }, undefined, undefined)
    runtime.setLocale('zh')
    expect(runtime.resolveText(text)).toEqual(readQuotaMeta('zh'))
    runtime.setLocale('en')
    expect(runtime.resolveText(text)).toEqual(readQuotaMeta('en'))
  })
})

describe('context-health 子组件本地化、导出与 bundle 契约', () => {
  const chLocaleDir = join(localeDir, 'context-health')
  const readChMeta = (id: string): Meta =>
    JSON.parse(readFileSync(join(chLocaleDir, `${id}.json`), 'utf8')).meta ?? {}

  const chLocalizedText = (): Record<string, Meta> => {
    const text: Record<string, Meta> = {}
    for (const file of readdirSync(chLocaleDir).filter((f) => f.endsWith('.json'))) {
      const id = basename(file, '.json')
      if (!LOCALE_ID_PATTERN.test(id)) continue
      const meta = readChMeta(id)
      if (meta.title) text[id] = { ...text[id], title: meta.title }
      if (meta.description) text[id] = { ...text[id], description: meta.description }
    }
    return text
  }

  it('exports 放行 ./context-health、./context-health/locale/*.json 与 ./context-health/icon，且 cordis.patch.yml 默认注册子组件', () => {
    expect(pkg.exports['./context-health']).toEqual({
      types: './lib/context-health/plugin.d.ts',
      default: './lib/context-health/plugin.js',
    })
    expect(pkg.exports['./context-health/locale/*.json']).toBe('./locale/context-health/*.json')
    expect(pkg.exports['./context-health/icon']).toBe('./icon.svg')

    const patchYml = readFileSync(join(repoRoot, 'cordis.patch.yml'), 'utf8')
    expect(patchYml).toContain('id: token-usage-context-health')
    expect(patchYml).toContain("name: '@laoyuehanni/dsh-token-usage/context-health'")
  })

  it('locale/context-health 下包含 en.json 与 zh.json 且 meta 字段完整、语言匹配', () => {
    const jsonFiles = readdirSync(chLocaleDir).filter((f) => f.endsWith('.json'))
    expect(jsonFiles.map((f) => basename(f, '.json')).sort()).toEqual(['en', 'zh'])
    const en = readChMeta('en')
    const zh = readChMeta('zh')
    expect(typeof en.title).toBe('string')
    expect(en.title).not.toBe('')
    expect(typeof en.description).toBe('string')
    expect(en.description).not.toBe('')
    expect(`${en.title} ${en.description}`).not.toMatch(/[\u4e00-\u9fa5]/u)
    expect(typeof zh.title).toBe('string')
    expect(zh.title).not.toBe('')
    expect(typeof zh.description).toBe('string')
    expect(zh.description).not.toBe('')
  })

  it('LocaleRuntime 按当前界面语言解析 context-health 子组件标题与说明', () => {
    const text = chLocalizedText()
    const runtime = new LocaleRuntime({ emit() {} }, undefined, undefined)
    runtime.setLocale('zh')
    expect(runtime.resolveText(text)).toEqual(readChMeta('zh'))
    runtime.setLocale('en')
    expect(runtime.resolveText(text)).toEqual(readChMeta('en'))
  })
})

describe('client dictionary contract', () => {
  it('zh 与 en 词条键 100% 一一对应，且按供应商费用排除文案使用统一对称术语', () => {
    expect(Object.keys(clientEn).sort()).toEqual(Object.keys(clientZh).sort())
    const providerKeys = Object.keys(clientZh).filter(
      key => key.startsWith('providerCost.') || key.startsWith('card.excludedProviders.'),
    ) as Array<keyof typeof clientZh>
    expect(providerKeys.length).toBeGreaterThan(0)
    for (const key of providerKeys) {
      expect(clientZh[key]).not.toMatch(/已排除|不记入/u)
      expect(clientEn[key]).not.toMatch(/[\u4e00-\u9fa5]/u)
    }
    expect(clientZh['providerCost.toggleLabel']).toBe('计入费用')
    expect(clientEn['providerCost.toggleLabel']).toBe('Include in cost')
    expect(clientZh['providerCost.excludedBadge']).toBe('不计入')
    expect(clientEn['providerCost.excludedBadge']).toBe('Not included')
  })
})

describe('DSH Market screenshots.json contract', () => {
  it('declares 1-8 unique relative screenshot paths that all exist on disk', () => {
    const raw = JSON.parse(readFileSync(join(repoRoot, 'screenshots.json'), 'utf8')) as unknown
    expect(Array.isArray(raw)).toBe(true)
    const list = raw as unknown[]
    // awesome-dsh-plugin/scripts/probe-screenshots.mjs rejects the entire file when length > 8.
    expect(list.length).toBeGreaterThanOrEqual(1)
    expect(list.length).toBeLessThanOrEqual(8)

    const seen = new Set<string>()
    for (const item of list) {
      expect(typeof item).toBe('string')
      const rel = (item as string).trim()
      expect(rel).not.toBe('')
      expect(rel.startsWith('/')).toBe(false)
      expect(rel.split('/').includes('..')).toBe(false)
      expect(seen.has(rel)).toBe(false)
      seen.add(rel)

      const stat = statSync(join(repoRoot, rel))
      expect(stat.isFile()).toBe(true)
      expect(stat.size).toBeGreaterThan(0)
    }
  })

  it('DETAIL.md 与 DETAIL.zh.md 引用的相对路径图片均存在且被 package.json files 收录，且不含原始 HTML img', () => {
    const fileSet = new Set(pkg.files)
    for (const detailRel of ['docs/DETAIL.md', 'docs/DETAIL.zh.md']) {
      const md = readFileSync(join(repoRoot, detailRel), 'utf8')
      expect(md).not.toMatch(/<img\b/i)
      const matches = [...md.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)]
      expect(matches.length).toBeGreaterThanOrEqual(2)
      for (const m of matches) {
        const dest = m[1]!.trim()
        expect(dest).not.toMatch(/^https?:\/\//i)
        const normalized = join('docs', dest).replaceAll('\\', '/')
        expect(statSync(join(repoRoot, normalized)).isFile()).toBe(true)
        expect(fileSet.has(normalized), `package.json files must include ${normalized}`).toBe(true)
      }
    }
  })
})
