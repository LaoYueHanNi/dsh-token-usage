import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, Copy, Languages } from 'lucide-react'
import { FOOTER, INSTALL, NAV } from '../config/copy'
import { assetUrl, pageUrl, SITE_META } from '../config/site'
import { useLang, usePick } from '../i18n'

export function GithubIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 .5C5.73.5.75 5.48.75 11.75c0 4.97 3.22 9.18 7.69 10.67.56.1.77-.24.77-.54 0-.27-.01-1.15-.02-2.08-3.13.68-3.79-1.33-3.79-1.33-.51-1.3-1.25-1.65-1.25-1.65-1.02-.7.08-.69.08-.69 1.13.08 1.72 1.16 1.72 1.16 1 1.72 2.63 1.22 3.27.93.1-.73.39-1.22.71-1.5-2.5-.28-5.13-1.25-5.13-5.57 0-1.23.44-2.24 1.16-3.03-.12-.28-.5-1.43.11-2.98 0 0 .95-.3 3.1 1.16a10.8 10.8 0 0 1 5.65 0c2.15-1.46 3.1-1.16 3.1-1.16.61 1.55.23 2.7.11 2.98.72.79 1.16 1.8 1.16 3.03 0 4.33-2.64 5.28-5.15 5.56.4.35.76 1.03.76 2.08 0 1.5-.01 2.71-.01 3.08 0 .3.2.65.78.54 4.46-1.49 7.68-5.7 7.68-10.67C23.25 5.48 18.27.5 12 .5Z" />
    </svg>
  )
}

export function BilibiliIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M17.81 4.47h-1.37l1.6-1.6a.92.92 0 0 0-1.3-1.3L13.86 4.47h-3.72L7.26 1.57a.92.92 0 1 0-1.3 1.3l1.6 1.6H6.19A4.19 4.19 0 0 0 2 8.66v8.47a4.19 4.19 0 0 0 4.19 4.19h11.62A4.19 4.19 0 0 0 22 17.13V8.66a4.19 4.19 0 0 0-4.19-4.19Zm2.35 12.66a2.35 2.35 0 0 1-2.35 2.35H6.19a2.35 2.35 0 0 1-2.35-2.35V8.66a2.35 2.35 0 0 1 2.35-2.35h11.62a2.35 2.35 0 0 1 2.35 2.35v8.47ZM8.4 10.2a1.1 1.1 0 0 0-1.1 1.1v1.4a1.1 1.1 0 1 0 2.2 0v-1.4a1.1 1.1 0 0 0-1.1-1.1Zm7.2 0a1.1 1.1 0 0 0-1.1 1.1v1.4a1.1 1.1 0 1 0 2.2 0v-1.4a1.1 1.1 0 0 0-1.1-1.1Z" />
    </svg>
  )
}

export function Backdrop() {
  return (
    <div className="backdrop" aria-hidden="true">
      <div className="backdrop__grid" />
      <div className="backdrop__key" />
      <div className="backdrop__rim" />
    </div>
  )
}

export function LangToggle() {
  const { lang, setLang } = useLang()
  return (
    <div className="lang-toggle" role="group" aria-label="Language">
      <Languages size={14} style={{ margin: '0 4px 0 6px', alignSelf: 'center', color: 'var(--dim)' }} />
      <button className={lang === 'zh' ? 'is-active' : ''} onClick={() => setLang('zh')}>
        中文
      </button>
      <button className={lang === 'en' ? 'is-active' : ''} onClick={() => setLang('en')}>
        EN
      </button>
    </div>
  )
}

type HomeAnchor = 'pains' | 'providers' | 'video' | 'trust' | 'install' | null

export function SiteHeader({ page }: { page: 'home' | 'showcase' | 'changelog' }) {
  const pick = usePick()
  const [scrolled, setScrolled] = useState(false)
  const [activeAnchor, setActiveAnchor] = useState<HomeAnchor>(null)

  useEffect(() => {
    let rafId = 0

    const updateScrollState = () => {
      rafId = 0
      setScrolled(window.scrollY > 8)
      if (page !== 'home') return

      const offset = 165
      const ids: Exclude<HomeAnchor, null>[] = ['pains', 'providers', 'video', 'trust', 'install']
      let matched: HomeAnchor = null
      for (const id of ids) {
        const el = document.getElementById(id)
        if (el && el.getBoundingClientRect().top <= offset) {
          matched = id
        }
      }
      // 滚到最底时高亮安装区
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 40) {
        matched = 'install'
      }
      setActiveAnchor(matched)
    }

    const onScroll = () => {
      if (rafId) return
      rafId = window.requestAnimationFrame(updateScrollState)
    }

    updateScrollState()
    window.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onScroll, { passive: true })
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId)
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onScroll)
    }
  }, [page])

  const home = pageUrl('')
  const anchor = (id: string) => (page === 'home' ? `#${id}` : `${home}#${id}`)

  return (
    <header className={`header ${scrolled ? 'header--scrolled' : ''}`}>
      <div className="container header__inner">
        <div className="brand">
          <a
            className="brand__main"
            href={home}
            onClick={(e) => {
              if (page !== 'home') return
              e.preventDefault()
              window.scrollTo({ top: 0, behavior: 'smooth' })
              setActiveAnchor(null)
              if (window.location.hash) {
                window.history.replaceState(null, '', window.location.pathname + window.location.search)
              }
            }}
          >
            <span className="brand__icon">
              <img src={assetUrl('icon.svg')} alt="" />
            </span>
            {SITE_META.pluginName}
          </a>
          <a className="brand__version" href={pageUrl('changelog/')} title={pick(NAV.changelog)}>
            v{SITE_META.version}
          </a>
        </div>

        <nav className="nav">
          <a
            href={anchor('pains')}
            className={page === 'home' && activeAnchor === 'pains' ? 'is-active' : ''}
            onClick={() => page === 'home' && setActiveAnchor('pains')}
          >
            {pick(NAV.pains)}
          </a>
          <a
            href={anchor('providers')}
            className={page === 'home' && activeAnchor === 'providers' ? 'is-active' : ''}
            onClick={() => page === 'home' && setActiveAnchor('providers')}
          >
            {pick(NAV.providers)}
          </a>
          <a
            href={anchor('video')}
            className={page === 'home' && activeAnchor === 'video' ? 'is-active' : ''}
            onClick={() => page === 'home' && setActiveAnchor('video')}
          >
            {pick(NAV.video)}
          </a>
          <a
            href={anchor('trust')}
            className={page === 'home' && activeAnchor === 'trust' ? 'is-active' : ''}
            onClick={() => page === 'home' && setActiveAnchor('trust')}
          >
            {pick(NAV.trust)}
          </a>
          <a
            href={anchor('install')}
            className={page === 'home' && activeAnchor === 'install' ? 'is-active' : ''}
            onClick={() => page === 'home' && setActiveAnchor('install')}
          >
            {pick(NAV.install)}
          </a>
          <a href={pageUrl('showcase/')} className={page === 'showcase' ? 'is-active' : ''}>
            {pick(NAV.showcase)}
          </a>
          <a href={pageUrl('changelog/')} className={page === 'changelog' ? 'is-active' : ''}>
            {pick(NAV.changelog)}
          </a>
        </nav>

        <div className="header__actions">
          <LangToggle />
          <a className="icon-btn" href={SITE_META.repoUrl} target="_blank" rel="noreferrer" aria-label="GitHub">
            <GithubIcon />
            <span className="label">GitHub</span>
          </a>
        </div>
      </div>
    </header>
  )
}

export function CopyCommand({ command = SITE_META.installCommand }: { command?: string }) {
  const pick = usePick()
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | undefined>(undefined)

  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(command)
    } catch {
      const ta = document.createElement('textarea')
      ta.value = command
      document.body.appendChild(ta)
      ta.select()
      document.execCommand('copy')
      ta.remove()
    }
    setCopied(true)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopied(false), 1800)
  }

  return (
    <div className="cmd">
      <span className="cmd__prompt">❯</span>
      <code className="cmd__text">{command}</code>
      <button className={`cmd__copy ${copied ? 'is-copied' : ''}`} onClick={onCopy}>
        {copied ? <Check size={14} /> : <Copy size={14} />}
        {copied ? pick(INSTALL.copied) : pick(INSTALL.copy)}
      </button>
    </div>
  )
}

/** 进入视口后添加 is-visible（单次触发） */
export function useInView<T extends Element>(options: IntersectionObserverInit = { threshold: 0.2 }) {
  const ref = useRef<T | null>(null)
  const [inView, setInView] = useState(false)
  useEffect(() => {
    const el = ref.current
    if (!el || inView) return
    if (typeof IntersectionObserver === 'undefined') {
      setInView(true)
      return
    }
    const io = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) {
        setInView(true)
        io.disconnect()
      }
    }, options)
    io.observe(el)
    return () => io.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inView])
  return [ref, inView] as const
}

export function Reveal({ children, className = '', delay = 0 }: { children: ReactNode; className?: string; delay?: number }) {
  const [ref, inView] = useInView<HTMLDivElement>({ threshold: 0.1 })
  return (
    <div
      ref={ref}
      className={`reveal ${inView ? 'is-visible' : ''} ${className}`}
      style={{ transitionDelay: `${delay}ms` }}
    >
      {children}
    </div>
  )
}

export function SiteFooter() {
  const pick = usePick()
  return (
    <footer className="footer">
      <div className="container">
        <div className="brand__icon" style={{ width: 56, height: 56, margin: '0 auto', borderRadius: 16 }}>
          <img src={assetUrl('icon.svg')} alt="" style={{ width: 40, height: 40 }} />
        </div>
        <div className="footer__title">{SITE_META.pluginName}</div>
        <p className="footer__tagline">{pick(FOOTER.tagline)}</p>
        <div className="footer__links">
          <a className="btn btn--ghost btn--sm" href={SITE_META.repoUrl} target="_blank" rel="noreferrer">
            <GithubIcon /> GitHub
          </a>
          <a className="btn btn--ghost btn--sm" href={SITE_META.npmUrl} target="_blank" rel="noreferrer">
            npm
          </a>
          <a className="btn btn--ghost btn--sm" href={pageUrl('showcase/')}>
            {pick(NAV.showcase)}
          </a>
          <a className="btn btn--ghost btn--sm" href={pageUrl('changelog/')}>
            {pick(NAV.changelog)}
          </a>
          <a className="btn btn--ghost btn--sm" href={SITE_META.releasesUrl} target="_blank" rel="noreferrer">
            Releases
          </a>
          <a className="btn btn--ghost btn--sm" href={SITE_META.bilibiliPrimaryUrl} target="_blank" rel="noreferrer">
            <BilibiliIcon /> Bilibili
          </a>
        </div>
        <div className="footer__meta">
          {pick(FOOTER.license)} · {SITE_META.packageName} · {SITE_META.dshRequirement} ·{' '}
          <a href={SITE_META.dshUrl} target="_blank" rel="noreferrer">
            {pick(FOOTER.builtFor)}
          </a>
        </div>
      </div>
    </footer>
  )
}
