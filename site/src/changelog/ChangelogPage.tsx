import { Fragment, useMemo, useState } from 'react'
import { ExternalLink, FileText, Search, Tag } from 'lucide-react'
import { CHANGELOG_RELEASES, type ChangelogRelease } from 'virtual:changelog'
import { Backdrop, CopyCommand, Reveal, SiteFooter, SiteHeader } from '../components/common'
import { CHANGELOG } from '../config/copy'
import { SITE_META, type Lang } from '../config/site'
import { useLang, usePick } from '../i18n'

/** 轻量渲染行内 `code` 片段 */
export function InlineCodeText({ text }: { text: string }) {
  const parts = text.split(/(`[^`]+`)/g)
  return (
    <>
      {parts.map((part, i) =>
        part.startsWith('`') && part.endsWith('`') && part.length >= 2 ? (
          <code key={i} className="inline-code">
            {part.slice(1, -1)}
          </code>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        ),
      )}
    </>
  )
}

function sectionTone(heading: string): 'feat' | 'fix' | 'compat' | 'polish' {
  if (/修复|fix/i.test(heading)) return 'fix'
  if (/兼容|变更|维护|break|compat/i.test(heading)) return 'compat'
  if (/体验|优化|交互|样式|polish/i.test(heading)) return 'polish'
  return 'feat'
}

function headingEnHint(heading: string): string | null {
  if (/新增/.test(heading)) return 'Added'
  if (/体验|交互|样式|优化/.test(heading)) return 'Improved'
  if (/宿主兼容/.test(heading) && /修复/.test(heading)) return 'Compatibility & Fixes'
  if (/兼容|变更|维护/.test(heading)) return 'Compatibility & Changes'
  if (/修复/.test(heading)) return 'Fixed'
  return null
}

function filterRelease(release: ChangelogRelease, query: string): ChangelogRelease | null {
  const q = query.trim().toLowerCase()
  if (!q) return release
  if (release.version.toLowerCase().includes(q) || release.date.toLowerCase().includes(q)) {
    return release
  }
  const sections = release.sections
    .map((sec) => ({
      ...sec,
      items: sec.items.filter(
        (it) =>
          it.title.toLowerCase().includes(q) ||
          it.body.toLowerCase().includes(q) ||
          it.subItems.some((s) => s.toLowerCase().includes(q)),
      ),
    }))
    .filter((sec) => sec.items.length > 0)
  if (sections.length === 0) return null
  return { ...release, sections }
}

export function sectionHeadingLabel(heading: string, lang: Lang): string {
  if (lang === 'zh') return heading
  const hint = headingEnHint(heading)
  return hint ? `${hint} · ${heading}` : heading
}

export function ChangelogPage() {
  const { lang } = useLang()
  const pick = usePick()
  const [query, setQuery] = useState('')

  const filtered = useMemo(
    () =>
      CHANGELOG_RELEASES.map((rel) => filterRelease(rel, query)).filter(
        (rel): rel is ChangelogRelease => rel !== null,
      ),
    [query],
  )

  return (
    <>
      <Backdrop />
      <SiteHeader page="changelog" />

      <main>
        <section className="sc-hero">
          <div className="container">
            <span className="eyebrow">
              <span className="eyebrow__dot" style={{ background: 'var(--emerald)' }} />
              {pick(CHANGELOG.eyebrow)} · {CHANGELOG_RELEASES.length} {pick(CHANGELOG.releasesUnit)}
            </span>
            <h1>{pick(CHANGELOG.title)}</h1>
            <p>{pick(CHANGELOG.desc)}</p>

            <div className="cl-tools">
              <label className="cl-search">
                <Search size={15} />
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={pick(CHANGELOG.searchPlaceholder)}
                />
              </label>

              <a className="btn btn--ghost btn--sm" href={SITE_META.releasesUrl} target="_blank" rel="noreferrer">
                <Tag size={14} /> GitHub Releases
              </a>
              <a className="btn btn--ghost btn--sm" href={SITE_META.changelogUrl} target="_blank" rel="noreferrer">
                <FileText size={14} /> CHANGELOG.md <ExternalLink size={12} />
              </a>
            </div>

            {lang === 'en' && <p className="cl-lang-note">{CHANGELOG.enNote}</p>}
          </div>
        </section>

        <section style={{ paddingBottom: 96 }}>
          <div className="container">
            {filtered.length === 0 ? (
              <div className="cl-empty">
                <p>{pick(CHANGELOG.empty)}</p>
                <button className="btn btn--ghost btn--sm" onClick={() => setQuery('')}>
                  {pick(CHANGELOG.clearSearch)}
                </button>
              </div>
            ) : (
              <div className="cl-layout">
                <aside className="cl-toc" aria-label={pick(CHANGELOG.versions)}>
                  <div className="cl-toc__head">{pick(CHANGELOG.versions)}</div>
                  <div className="cl-toc__list">
                    {filtered.map((rel, idx) => (
                      <a key={rel.version} href={`#v${rel.version}`} className="cl-toc__link">
                        <span className="mono">v{rel.version}</span>
                        {idx === 0 && !query && <span className="cl-latest-dot" />}
                        <time className="mono">{rel.date}</time>
                      </a>
                    ))}
                  </div>
                </aside>

                <div className="cl-timeline">
                  {filtered.map((rel, idx) => {
                    const isLatest = rel.version === SITE_META.version || (idx === 0 && !query)
                    return (
                      <Reveal key={rel.version}>
                        <article id={`v${rel.version}`} className="cl-card">
                          <header className="cl-card__head">
                            <div className="cl-card__ver">
                              <h2 className="mono">v{rel.version}</h2>
                              {isLatest && <span className="cl-badge-latest">{pick(CHANGELOG.latest)}</span>}
                              {rel.date && <time className="mono">{rel.date}</time>}
                            </div>
                            <a
                              className="cl-card__release-link"
                              href={`${SITE_META.releasesUrl}/tag/v${rel.version}`}
                              target="_blank"
                              rel="noreferrer"
                            >
                              Release <ExternalLink size={12} />
                            </a>
                          </header>

                          <div className="cl-sections">
                            {rel.sections.map((sec) => {
                              const tone = sectionTone(sec.heading)
                              return (
                                <div key={sec.heading} className="cl-section">
                                  <span className={`cl-sec-tag cl-sec-tag--${tone}`}>
                                    {sectionHeadingLabel(sec.heading, lang)}
                                  </span>
                                  <ul className="cl-items">
                                    {sec.items.map((item, i) => (
                                      <li key={i}>
                                        <div>
                                          {item.title && (
                                            <strong className="cl-item-title">
                                              <InlineCodeText text={item.title} />
                                              {item.body ? '：' : ''}
                                            </strong>
                                          )}
                                          {item.body && <InlineCodeText text={item.body} />}
                                        </div>
                                        {item.subItems.length > 0 && (
                                          <ul className="cl-subitems">
                                            {item.subItems.map((sub, j) => (
                                              <li key={j}>
                                                <InlineCodeText text={sub} />
                                              </li>
                                            ))}
                                          </ul>
                                        )}
                                      </li>
                                    ))}
                                  </ul>
                                </div>
                              )
                            })}
                          </div>
                        </article>
                      </Reveal>
                    )
                  })}
                </div>
              </div>
            )}

            <Reveal>
              <div className="sc-cta">
                <h2>{pick(CHANGELOG.ctaTitle)}</h2>
                <CopyCommand command={SITE_META.updateCommand} />
              </div>
            </Reveal>
          </div>
        </section>
      </main>

      <SiteFooter />
    </>
  )
}
