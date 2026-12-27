import { useEffect, useState } from 'react'
import {
  Activity,
  ArrowRight,
  Check,
  Coins,
  Copy,
  Database,
  ExternalLink,
  EyeOff,
  KeyRound,
  LayoutGrid,
  Play,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react'
import { CHANGELOG_RELEASES } from 'virtual:changelog'
import { InlineCodeText, sectionHeadingLabel } from '../changelog/ChangelogPage'
import {
  Backdrop,
  BilibiliIcon,
  CopyCommand,
  GithubIcon,
  Reveal,
  SiteFooter,
  SiteHeader,
  useInView,
} from '../components/common'
import {
  HERO,
  INSTALL,
  LATEST_RELEASE,
  PAIN_HEADER,
  PAINS,
  PROVIDERS_COPY,
  SOLUTION_BANNER,
  TRUST,
  VIDEO,
} from '../config/copy'
import { assetUrl, BILIBILI_VIDEOS, pageUrl, PROVIDERS, SITE_META } from '../config/site'
import { useLang, usePick } from '../i18n'
import { BillingDemo } from './demos/BillingDemo'
import { CacheDemo } from './demos/CacheDemo'
import { ContextDemo } from './demos/ContextDemo'
import { QuotaFlowDemo } from './demos/QuotaFlowDemo'

function PainIcon({ index, color }: { index: string; color: string }) {
  if (index === '01') return <Coins size={22} color={color} />
  if (index === '02') return <ShieldAlert size={22} color={color} />
  if (index === '03') return <Activity size={22} color={color} />
  return <LayoutGrid size={22} color={color} />
}

const TRUST_ICONS = [Database, ShieldCheck, KeyRound, EyeOff, SlidersHorizontal] as const

type ProviderFilter = 'all' | 'plan' | 'balance' | 'relay'

function ProviderWallSection() {
  const { lang } = useLang()
  const pick = usePick()
  const [ref, inView] = useInView<HTMLDivElement>({ threshold: 0.16 })
  const [filter, setFilter] = useState<ProviderFilter>('all')
  const [litCount, setLitCount] = useState(0)

  useEffect(() => {
    if (!inView) return
    let cur = 0
    const timer = window.setInterval(() => {
      cur += 1
      setLitCount(cur)
      if (cur >= 20) window.clearInterval(timer)
    }, 52)
    return () => window.clearInterval(timer)
  }, [inView])

  const activeAdapters = Math.min(19, litCount)

  return (
    <section id="providers" className="section">
      <div className="container" ref={ref}>
        <Reveal>
          <div className="provider-top">
            <div style={{ maxWidth: 740 }}>
              <span className="eyebrow" style={{ marginBottom: 14 }}>
                <span className="eyebrow__dot" style={{ background: 'var(--emerald)' }} />
                {pick(PROVIDERS_COPY.eyebrow)}
              </span>
              <h2 className="section__title" style={{ margin: '0 0 10px' }}>
                {pick(PROVIDERS_COPY.title)}
              </h2>
              <p className="section__desc">{pick(PROVIDERS_COPY.desc)}</p>
            </div>

            <div className="provider-counter">
              <b>{String(activeAdapters).padStart(2, '0')}</b>
              <span className="mono" style={{ fontSize: 13, fontWeight: 700, color: 'var(--dim)' }}>
                / 19 ADAPTERS
              </span>
            </div>
          </div>
        </Reveal>

        <div className="filters" style={{ position: 'static', background: 'none', justifyContent: 'flex-start', padding: '0 0 18px', marginBottom: 4 }}>
          {(['all', 'plan', 'balance', 'relay'] as const).map((k) => (
            <button
              key={k}
              className={`filter ${filter === k ? 'is-active' : ''}`}
              onClick={() => setFilter(k)}
            >
              {pick(PROVIDERS_COPY.filters[k])}
            </button>
          ))}
        </div>

        <div className="provider-grid">
          {PROVIDERS.map((spec, idx) => {
            const isLit = idx < litCount
            const matches =
              filter === 'all' ||
              spec.category === filter ||
              (spec.category === 'extra' && filter === 'plan')

            return (
              <div
                key={spec.id}
                className={`provider-tile ${!matches ? 'is-dim' : ''}`}
                style={{
                  borderColor: isLit && matches ? `${spec.tone}44` : undefined,
                  background:
                    spec.category === 'extra' && isLit
                      ? 'linear-gradient(135deg, rgba(245, 158, 11, 0.12), rgba(20, 21, 25, 0.94))'
                      : undefined,
                  opacity: !matches ? 0.22 : isLit ? 1 : 0.35,
                  transform: isLit ? 'none' : 'translateY(8px)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <div className="provider-logo" style={{ borderColor: isLit ? `${spec.tone}66` : undefined }}>
                    {spec.iconFile ? (
                      <img src={assetUrl(`assets/providers/${spec.iconFile}`)} alt={spec.name[lang]} loading="lazy" />
                    ) : (
                      <span className="mono" style={{ color: spec.tone, fontWeight: 900, fontSize: 16 }}>
                        +
                      </span>
                    )}
                  </div>
                  <span className="mono" style={{ fontSize: 11, fontWeight: 700, color: isLit ? spec.tone : 'var(--faint)' }}>
                    {spec.category === 'extra' ? 'EXT' : String(idx + 1).padStart(2, '0')}
                  </span>
                </div>

                <div>
                  <div
                    style={{
                      fontSize: 14,
                      fontWeight: 700,
                      color: isLit ? 'var(--text)' : 'var(--dim)',
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {spec.name[lang]}
                  </div>
                  <div className="mono" style={{ fontSize: 11.5, color: 'var(--dim)', marginTop: 3 }}>
                    {spec.metric[lang]}
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </section>
  )
}

function TerminalInstallSection() {
  const pick = usePick()
  const [tab, setTab] = useState<'cli' | 'update' | 'alpha'>('cli')
  const [ref, inView] = useInView<HTMLDivElement>({ threshold: 0.25 })
  const [typedLen, setTypedLen] = useState(0)
  const [copied, setCopied] = useState(false)

  const cmd = SITE_META.installCommand
  const doneTyping = typedLen >= cmd.length

  useEffect(() => {
    if (!inView || tab !== 'cli') return
    if (typedLen >= cmd.length) return
    const timer = window.setTimeout(() => {
      setTypedLen((n) => Math.min(cmd.length, n + 2))
    }, 26)
    return () => window.clearTimeout(timer)
  }, [inView, tab, typedLen, cmd.length])

  const copyCmd = async () => {
    try {
      await navigator.clipboard.writeText(cmd)
    } catch {
      const ta = document.createElement('textarea')
      ta.value = cmd
      document.body.appendChild(ta)
      ta.select()
      document.execCommand('copy')
      ta.remove()
    }
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1800)
  }

  const successLines = [
    `✓ Installed ${SITE_META.packageName}@${SITE_META.version} into profile "web"`,
    '  ↳ First-run history backfill ready · ~/.dsh/token-usage/',
    '  ↳ Reload dsh web — Peak Billing, Cold-Cache Watch & 19 Quotas ready',
  ]

  return (
    <section id="install" className="section">
      <div className="container">
        <Reveal>
          <div className="section__head">
            <span className="eyebrow">
              <span className="eyebrow__dot" style={{ background: 'var(--emerald)' }} />
              {pick(INSTALL.eyebrow)}
            </span>
            <h2 className="section__title">{pick(INSTALL.title)}</h2>
            <p className="section__desc">
              {pick(INSTALL.desc)} · <span className="mono">{SITE_META.dshRequirement}</span>
            </p>
          </div>
        </Reveal>

        <Reveal delay={80}>
          <div className="terminal" ref={ref}>
            <div className="terminal__bar">
              <span className="frame__dot" />
              <span className="frame__dot" />
              <span className="frame__dot" />
              <div className="terminal__tabs" role="tablist">
                {(['cli', 'update', 'alpha'] as const).map((k) => (
                  <button
                    key={k}
                    role="tab"
                    aria-selected={tab === k}
                    className={tab === k ? 'is-active' : ''}
                    onClick={() => setTab(k)}
                  >
                    {pick(INSTALL.tabs[k])}
                  </button>
                ))}
              </div>
              <span className="frame__title" style={{ marginLeft: 'auto' }}>
                zsh — dsh-workspace
              </span>
            </div>

            {tab === 'cli' && (
              <>
                <div className="terminal__body">
                  <div className="terminal__cmd">
                    <span className="cmd__prompt">❯</span>
                    <span>
                      {cmd.slice(0, typedLen)}
                      {!doneTyping && <span className="terminal__cursor" />}
                    </span>
                  </div>
                  {doneTyping && (
                    <div className="terminal__out">
                      {successLines.map((line, i) => (
                        <div
                          key={line}
                          style={{
                            color: i === 0 ? 'var(--emerald)' : 'var(--muted)',
                            fontWeight: i === 0 ? 700 : 400,
                            animationDelay: `${i * 170}ms`,
                          }}
                        >
                          {line}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div className="terminal__actions">
                  <button className={`cmd__copy ${copied ? 'is-copied' : ''}`} onClick={copyCmd}>
                    {copied ? <Check size={14} /> : <Copy size={14} />}
                    {copied ? pick(INSTALL.copied) : pick(INSTALL.copy)}
                  </button>
                </div>
              </>
            )}

            {tab === 'update' && (
              <div className="terminal__body">
                <p className="terminal__text">{pick(INSTALL.updateText)}</p>
                <div style={{ marginTop: 18 }}>
                  <CopyCommand command={SITE_META.updateCommand} />
                </div>
                <div style={{ marginTop: 16 }}>
                  <a className="btn btn--ghost btn--sm" href={SITE_META.releasesUrl} target="_blank" rel="noreferrer">
                    <ExternalLink size={14} /> {pick(INSTALL.openReleases)}
                  </a>
                </div>
              </div>
            )}

            {tab === 'alpha' && (
              <div className="terminal__body">
                <p className="terminal__text">{pick(INSTALL.alphaText)}</p>
                <div style={{ marginTop: 16, display: 'grid', gap: 10 }}>
                  <CopyCommand command={`dsh plugin --profile web add ${SITE_META.packageName}@alpha`} />
                  <CopyCommand command={`dsh plugin --profile web add ${SITE_META.packageName}@latest`} />
                </div>
              </div>
            )}
          </div>
        </Reveal>

        <Reveal delay={160}>
          <div className="install-badges">
            {INSTALL.badges.map((b) => (
              <span key={b.en} className="install-badge">
                <b>✓</b> {pick(b)}
              </span>
            ))}
          </div>
        </Reveal>
      </div>
    </section>
  )
}

export function HomePage() {
  const { lang } = useLang()
  const pick = usePick()
  const heroShot = lang === 'zh' ? 'screenshots/hero_zh.jpg' : 'screenshots/hero.jpg'
  const latestRelease = CHANGELOG_RELEASES[0] ?? null
  const latestHighlights = latestRelease
    ? latestRelease.sections
        .flatMap((sec) => sec.items.map((item) => ({ heading: sec.heading, item })))
        .slice(0, 4)
    : []

  return (
    <>
      <Backdrop />
      <SiteHeader page="home" />

      <main>
        {/* ============ Hero ============ */}
        <section className="hero">
          <div className="container">
            <span className="eyebrow">
              <span className="eyebrow__dot" />
              {pick(HERO.eyebrow)} · v{SITE_META.version}
            </span>

            <div className="hero__icon">
              <img src={assetUrl('icon.svg')} alt="dsh-token-usage" />
            </div>

            <h1 className="hero__title">
              <span>{pick(HERO.line1)}</span>
              <span className="grad-text">{pick(HERO.line2)}</span>
            </h1>

            <div className="hero__rule" />
            <p className="hero__desc">{pick(HERO.desc)}</p>

            <div className="hero__cmd">
              <CopyCommand />
            </div>

            <div className="hero__ctas">
              <a className="btn btn--primary" href={pageUrl('showcase/')}>
                {pick(HERO.ctaShowcase)}
                <ArrowRight size={17} />
              </a>
              <a className="btn btn--bili" href={SITE_META.bilibiliPrimaryUrl} target="_blank" rel="noreferrer">
                <BilibiliIcon size={17} />
                {pick(HERO.ctaBili)}
              </a>
              <a className="btn btn--ghost" href={SITE_META.repoUrl} target="_blank" rel="noreferrer">
                <GithubIcon size={16} />
                {pick(HERO.ctaGithub)}
              </a>
            </div>

            <div className="hero__stats">
              {HERO.stats.map((s) => (
                <div key={s.label.en} className="hero__stat">
                  <b className="grad-text">{s.value}</b>
                  <span>{pick(s.label)}</span>
                </div>
              ))}
            </div>

            <div className="hero__shot">
              <a
                href={pageUrl('showcase/')}
                className="frame frame--glow"
                style={{ display: 'block' }}
                aria-label={pick(HERO.ctaShowcase)}
              >
                <div className="frame__bar">
                  <span className="frame__dot" />
                  <span className="frame__dot" />
                  <span className="frame__dot" />
                  <span className="frame__title">DeepSeek Harness Web — {SITE_META.packageName}</span>
                </div>
                <img src={assetUrl(heroShot)} alt={pick(HERO.desc)} />
              </a>
            </div>
          </div>
        </section>

        {/* ============ 4 Pain Points + Auto-playing Story Demos ============ */}
        <section id="pains" className="section">
          <div className="container">
            <Reveal>
              <div className="section__head">
                <span className="eyebrow">
                  <span className="eyebrow__dot" style={{ background: 'var(--rose)' }} />
                  {pick(PAIN_HEADER.eyebrow)}
                </span>
                <h2 className="section__title">{pick(PAIN_HEADER.title)}</h2>
                <p className="section__desc">{pick(PAIN_HEADER.desc)}</p>
              </div>
            </Reveal>

            {PAINS.map((pain, idx) => {
              const Demo =
                idx === 0
                  ? BillingDemo
                  : idx === 1
                    ? CacheDemo
                    : idx === 2
                      ? ContextDemo
                      : QuotaFlowDemo
              return (
                <Reveal key={pain.index} delay={60}>
                  <div className={`pain ${idx % 2 === 1 ? 'pain--flip' : ''}`}>
                    <div className="pain__copy">
                      <div className="pain__meta">
                        <span
                          className="pain__icon"
                          style={{
                            background: `${pain.accent}18`,
                            border: `1px solid ${pain.accent}44`,
                          }}
                        >
                          <PainIcon index={pain.index} color={pain.accent} />
                        </span>
                        <span
                          className="pain__tag"
                          style={{
                            color: pain.accent,
                            background: `${pain.accent}16`,
                            border: `1px solid ${pain.accent}35`,
                          }}
                        >
                          {pick(pain.tag)}
                        </span>
                        <span className="pain__index">{pain.index}</span>
                      </div>

                      <h3 className="pain__title">{pick(pain.title)}</h3>
                      <p className="pain__desc">{pick(pain.desc)}</p>

                      <div className="pain__symptoms">
                        {pain.symptoms.map((sym) => (
                          <span key={sym.en} className="symptom">
                            {pick(sym)}
                          </span>
                        ))}
                      </div>

                      <div
                        className="pain__solution"
                        style={{ '--check': pain.solveAccent } as React.CSSProperties}
                      >
                        <h4 style={{ color: pain.solveAccent }}>{pick(pain.solutionTitle)}</h4>
                        <ul>
                          {pain.solutions.map((item) => (
                            <li key={item.en}>{pick(item)}</li>
                          ))}
                        </ul>
                      </div>
                    </div>

                    <Demo />
                  </div>
                </Reveal>
              )
            })}

            <Reveal>
              <div className="solution-banner">
                <div className="solution-banner__left">
                  <span className="solution-banner__label">{pick(SOLUTION_BANNER.label)}</span>
                  <span className="solution-banner__text">{pick(SOLUTION_BANNER.text)}</span>
                </div>
                <a className="solution-banner__tail" href={pageUrl('showcase/')}>
                  {pick(SOLUTION_BANNER.tail)} →
                </a>
              </div>
            </Reveal>
          </div>
        </section>

        {/* ============ 19 Provider Quota Matrix ============ */}
        <ProviderWallSection />

        {/* ============ 2 Bilibili 2K 60fps Promo Videos ============ */}
        <section id="video" className="section">
          <div className="container">
            <Reveal>
              <div className="section__head">
                <span className="eyebrow">
                  <span className="eyebrow__dot" style={{ background: '#fb7299' }} />
                  {pick(VIDEO.eyebrow)}
                </span>
                <h2 className="section__title">{pick(VIDEO.title)}</h2>
                <p className="section__desc">{pick(VIDEO.desc)}</p>
              </div>
            </Reveal>

            <Reveal delay={80}>
              <div className="video-grid">
                {BILIBILI_VIDEOS.map((v) => (
                  <div key={v.id} className="bili-wrap">
                    <a className="bili-card__link" href={v.url} target="_blank" rel="noreferrer">
                      <div className="bili-card__top">
                        <span className="bili-card__badge">
                          <BilibiliIcon size={14} />
                          {pick(v.badge)}
                        </span>
                        <span className="mono bili-card__dur">{v.duration}</span>
                      </div>

                      <div className="bili-card__body">
                        <div className="bili-card__play" aria-hidden="true">
                          <Play size={22} fill="currentColor" style={{ marginLeft: 3 }} />
                        </div>
                        <div>
                          <h3>{pick(v.title)}</h3>
                          <p>{pick(v.summary)}</p>
                        </div>
                      </div>

                      <div className="bili-card__foot">
                        <span className="bili-card__cta">
                          <Play size={13} fill="currentColor" />
                          {pick(VIDEO.watchFull)} ↗
                        </span>
                        <span className="mono" style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                          bilibili.com · {v.bvid}
                        </span>
                      </div>
                    </a>

                    <aside className="chapters">
                      <h4>{pick(VIDEO.chapters)}</h4>
                      {v.chapters.map((ch) => (
                        <div key={ch.code} className="chapter">
                          <time>{ch.time}</time>
                          <code>{ch.code}</code>
                          <span>{lang === 'zh' ? ch.zh : ch.en}</span>
                        </div>
                      ))}
                    </aside>
                  </div>
                ))}
              </div>
            </Reveal>
          </div>
        </section>

        {/* ============ Privacy & Data Boundaries ============ */}
        <section id="trust" className="section">
          <div className="container">
            <Reveal>
              <div className="section__head">
                <span className="eyebrow">
                  <span className="eyebrow__dot" style={{ background: 'var(--emerald)' }} />
                  {pick(TRUST.eyebrow)}
                </span>
                <h2 className="section__title">{pick(TRUST.title)}</h2>
              </div>
            </Reveal>

            <div className="trust-grid">
              {TRUST.items.map((item, idx) => {
                const Icon = TRUST_ICONS[idx] ?? ShieldCheck
                return (
                  <Reveal key={item.title.en} delay={idx * 55}>
                    <div className="trust-card" style={{ height: '100%' }}>
                      <div className="trust-card__icon">
                        <Icon size={20} />
                      </div>
                      <h3>{pick(item.title)}</h3>
                      <p>{pick(item.desc)}</p>
                    </div>
                  </Reveal>
                )
              })}
            </div>
          </div>
        </section>

        {/* ============ Latest Release Digest (Auto-synced from CHANGELOG.md) ============ */}
        {latestRelease && (
          <section id="changelog" className="section" style={{ paddingTop: 32 }}>
            <div className="container">
              <Reveal>
                <div className="release-card">
                  <div className="release-card__head">
                    <div>
                      <span className="eyebrow" style={{ marginBottom: 14 }}>
                        <span className="eyebrow__dot" style={{ background: 'var(--amber)' }} />
                        {pick(LATEST_RELEASE.eyebrow)}
                      </span>
                      <div className="release-card__title-row">
                        <h2>{pick(LATEST_RELEASE.title)}</h2>
                        <span className="cl-badge-latest mono">v{latestRelease.version}</span>
                        {latestRelease.date && <time className="mono">{latestRelease.date}</time>}
                      </div>
                    </div>

                    <div className="release-card__actions">
                      <a className="btn btn--primary btn--sm" href={pageUrl('changelog/')}>
                        {pick(LATEST_RELEASE.viewAll)} ({CHANGELOG_RELEASES.length})
                        <ArrowRight size={15} />
                      </a>
                      <a
                        className="btn btn--ghost btn--sm"
                        href={`${SITE_META.releasesUrl}/tag/v${latestRelease.version}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        GitHub Release <ExternalLink size={13} />
                      </a>
                    </div>
                  </div>

                  <div className="release-card__grid">
                    {latestHighlights.map(({ heading, item }, i) => (
                      <div key={i} className="release-card__item">
                        <span className="release-card__cat">{sectionHeadingLabel(heading, lang)}</span>
                        {item.title && (
                          <strong>
                            <InlineCodeText text={item.title} />
                          </strong>
                        )}
                        <p>
                          <InlineCodeText text={item.body || item.title} />
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              </Reveal>
            </div>
          </section>
        )}

        {/* ============ Terminal Install ============ */}
        <TerminalInstallSection />
      </main>

      <SiteFooter />
    </>
  )
}
