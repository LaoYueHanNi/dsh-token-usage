import { readFileSync } from 'node:fs'
import { transform } from 'lightningcss'
import { describe, expect, it } from 'vitest'

describe('dashboard layout contracts', () => {
  it('bounds the request history, pins its header and reflows by pane width rather than OS theme or viewport', () => {
    const css = readFileSync(new URL('../src/client/UsageView.module.css', import.meta.url), 'utf8')
    expect(() => transform({ filename: 'UsageView.module.css', code: Buffer.from(css) })).not.toThrow()
    expect(css).toContain('container: usage / inline-size')
    expect(css).toContain('@container usage (max-width: 480px)')
    expect(css).toMatch(/\.poolTableWrap\s*\{[^}]*max-height: 196px;[^}]*overflow: auto;/)
    expect(css).toMatch(/\.poolTable th\s*\{[^}]*position: sticky;/)
    expect(css).not.toContain('prefers-color-scheme: dark')
  })
  it('keeps the kpiBand TokenMixCard column width independent of content across token/cost toggles', () => {
    const css = readFileSync(new URL('../src/client/UsageView.module.css', import.meta.url), 'utf8')
    let baseKpiBandGridColumns = ''
    transform({
      filename: 'UsageView.module.css',
      code: Buffer.from(css),
      visitor: {
        Rule: {
          style(rule) {
            const targetsKpiBand = rule.value.selectors.some(
              (sel) => sel.length === 1 && sel[0]?.type === 'class' && sel[0].name === 'kpiBand',
            )
            if (targetsKpiBand && baseKpiBandGridColumns === '') {
              const prop = rule.value.declarations.declarations.find(
                (decl) => decl.property === 'grid-template-columns',
              )
              if (prop !== undefined) baseKpiBandGridColumns = JSON.stringify(prop)
            }
          },
        },
      },
    })
    expect(baseKpiBandGridColumns).not.toBe('')
    expect(baseKpiBandGridColumns).not.toContain('"auto"')
    expect(baseKpiBandGridColumns).not.toContain('max-content')
    expect(baseKpiBandGridColumns).not.toContain('fit-content')
  })
  it('keeps settings metrics four-across above 600px and folds to two-across below 600px', () => {
    let compactGrid = ''
    let containerRules = 0
    let narrowPhoneCompactGrid = ''
    transform({
      filename: 'OverviewBoard.module.css',
      code: readFileSync(new URL('../src/client/OverviewBoard.module.css', import.meta.url)),
      visitor: {
        Rule: {
          style(rule) {
            const targetsCompactGrid = rule.value.selectors.some(
              (sel) => sel.length === 1 && sel[0]?.type === 'class' && sel[0].name === 'metricGridCompact',
            )
            if (targetsCompactGrid && compactGrid === '') {
              compactGrid = JSON.stringify(rule.value.declarations)
            }
          },
          container(rule) {
            containerRules += 1
            const cond = JSON.stringify(rule.value.condition)
            const rulesJson = JSON.stringify(rule.value.rules)
            if (cond.includes('"value":600')) {
              narrowPhoneCompactGrid = rulesJson
            } else {
              // Desktop/tablet reflow (e.g. 1179px) must never silently change the
              // settings' four-column grid.
              expect(rulesJson).not.toContain('"name":"metricGridCompact"')
            }
          },
        },
      },
    })
    expect(compactGrid).toContain('"count":{"type":"number","value":4}')
    expect(narrowPhoneCompactGrid).toContain('"name":"metricGridCompact"')
    expect(narrowPhoneCompactGrid).toContain('"count":{"type":"number","value":2}')
    expect(containerRules).toBeGreaterThan(0)
  })
})
