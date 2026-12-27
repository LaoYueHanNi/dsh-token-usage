import { useCallback, useEffect, useMemo, useState } from 'react'
import { ChevronLeft, ChevronRight, Maximize2, X, ZoomIn, ZoomOut } from 'lucide-react'
import {
  Backdrop,
  BilibiliIcon,
  CopyCommand,
  Reveal,
  SiteFooter,
  SiteHeader,
} from '../components/common'
import { SHOWCASE } from '../config/copy'
import {
  assetUrl,
  BILIBILI_VIDEOS,
  SHOWCASE_ITEMS,
  type Lang,
  type ShowcaseCategory,
  type ShowcaseItem,
} from '../config/site'
import { useLang, usePick } from '../i18n'

const CATEGORY_ORDER: ShowcaseCategory[] = [
  'all',
  'highlights',
  'dashboard',
  'billing',
  'session',
  'quota',
  'share',
]

function Lightbox({
  items,
  index,
  defaultLang,
  onClose,
  onChangeIndex,
}: {
  items: ShowcaseItem[]
  index: number
  defaultLang: Lang
  onClose: () => void
  onChangeIndex: (next: number) => void
}) {
  const pick = usePick()
  const [shotLang, setShotLang] = useState<Lang>(defaultLang)
  const [zoomed, setZoomed] = useState(false)

  const item = items[index]

  useEffect(() => {
    setShotLang(defaultLang)
  }, [defaultLang])

  useEffect(() => {
    setZoomed(false)
  }, [index])

  const prev = useCallback(() => {
    onChangeIndex((index - 1 + items.length) % items.length)
  }, [index, items.length, onChangeIndex])

  const next = useCallback(() => {
    onChangeIndex((index + 1) % items.length)
  }, [index, items.length, onChangeIndex])

  useEffect(() => {
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
      else if (e.key === 'ArrowLeft') prev()
      else if (e.key === 'ArrowRight') next()
      else if (e.key === 'z' || e.key === 'Z') setZoomed((z) => !z)
    }
    window.addEventListener('keydown', onKey)
    return () => {
      document.body.style.overflow = prevOverflow
      window.removeEventListener('keydown', onKey)
    }
  }, [onClose, prev, next])

  if (!item) return null

  return (
    <div className="lb" role="dialog" aria-modal="true" aria-label={pick(item.title)}>
      <div className="lb__top">
        <div className="lb__title">
          <small>
            {index + 1} / {items.length}
          </small>
          {pick(item.title)}
        </div>

        {!item.zhOnlyUi && (
          <div className="lang-toggle" role="group" aria-label={pick(SHOWCASE.lightbox.compare)}>
            <button className={shotLang === 'zh' ? 'is-active' : ''} onClick={() => setShotLang('zh')}>
              中文图
            </button>
            <button className={shotLang === 'en' ? 'is-active' : ''} onClick={() => setShotLang('en')}>
              EN
            </button>
          </div>
        )}

        <button
          className="icon-btn"
          onClick={() => setZoomed((z) => !z)}
          title={zoomed ? pick(SHOWCASE.lightbox.zoomOut) : pick(SHOWCASE.lightbox.zoomIn)}
        >
          {zoomed ? <ZoomOut size={16} /> : <ZoomIn size={16} />}
        </button>

        <button className="icon-btn" onClick={onClose} title={pick(SHOWCASE.lightbox.close)} aria-label="Close">
          <X size={16} />
        </button>
      </div>

      <div
        className={`lb__stage ${zoomed ? 'is-zoomed' : ''}`}
        onClick={(e) => {
          if (e.target === e.currentTarget) {
            if (zoomed) setZoomed(false)
            else onClose()
          }
        }}
      >
        {!zoomed && items.length > 1 && (
          <>
            <button
              className="lb__nav lb__nav--prev"
              onClick={prev}
              title={pick(SHOWCASE.lightbox.prev)}
              aria-label="Previous"
            >
              <ChevronLeft size={22} />
            </button>
            <button
              className="lb__nav lb__nav--next"
              onClick={next}
              title={pick(SHOWCASE.lightbox.next)}
              aria-label="Next"
            >
              <ChevronRight size={22} />
            </button>
          </>
        )}

        <img
          key={`${item.id}-${shotLang}`}
          className="lb__img"
          src={assetUrl(item.files[shotLang])}
          alt={pick(item.title)}
          onClick={() => setZoomed((z) => !z)}
        />
      </div>

      <div className="lb__bottom">
        <span>
          {pick(item.painSolved)} · <code className="mono">{item.resolution}</code>
        </span>
        <div className="lb__thumbs">
          {items.map((it, i) => (
            <button
              key={it.id}
              className={`lb__thumb ${i === index ? 'is-active' : ''}`}
              onClick={() => onChangeIndex(i)}
              aria-label={pick(it.title)}
            >
              <img src={assetUrl(it.files[shotLang])} alt="" />
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

export function ShowcasePage() {
  const { lang } = useLang()
  const pick = usePick()
  const [category, setCategory] = useState<ShowcaseCategory>('all')
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null)

  const counts = useMemo(() => {
    const map: Record<ShowcaseCategory, number> = {
      all: SHOWCASE_ITEMS.length,
      highlights: 0,
      dashboard: 0,
      billing: 0,
      session: 0,
      quota: 0,
      share: 0,
    }
    for (const item of SHOWCASE_ITEMS) {
      map[item.category] += 1
    }
    return map
  }, [])

  const visibleItems = useMemo(
    () => (category === 'all' ? SHOWCASE_ITEMS : SHOWCASE_ITEMS.filter((it) => it.category === category)),
    [category],
  )

  const pvVideo = BILIBILI_VIDEOS[0]
  const digestVideo = BILIBILI_VIDEOS[1]

  return (
    <>
      <Backdrop />
      <SiteHeader page="showcase" />

      <main>
        <section className="sc-hero">
          <div className="container">
            <span className="eyebrow">
              <span className="eyebrow__dot" style={{ background: 'var(--emerald)' }} />
              {pick(SHOWCASE.eyebrow)}
            </span>
            <h1>{pick(SHOWCASE.title)}</h1>
            <p>{pick(SHOWCASE.desc)}</p>

            <div className="video-bar">
              <span className="video-bar__icon">
                <BilibiliIcon size={22} />
              </span>
              <div className="video-bar__text">
                <b>{pick(SHOWCASE.videoBarTitle)}</b>
                <span>{pick(SHOWCASE.videoBarDesc)}</span>
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {pvVideo && (
                  <a className="btn btn--bili btn--sm" href={pvVideo.url} target="_blank" rel="noreferrer">
                    <BilibiliIcon size={14} /> {pick(SHOWCASE.watchPv)}
                  </a>
                )}
                {digestVideo && (
                  <a className="btn btn--ghost btn--sm" href={digestVideo.url} target="_blank" rel="noreferrer">
                    <BilibiliIcon size={14} /> {pick(SHOWCASE.watchDigest)}
                  </a>
                )}
              </div>
            </div>
          </div>
        </section>

        <section style={{ paddingBottom: 88 }}>
          <div className="container">
            <div className="filters" role="tablist" aria-label="Category filter">
              {CATEGORY_ORDER.map((cat) => (
                <button
                  key={cat}
                  role="tab"
                  aria-selected={category === cat}
                  className={`filter ${category === cat ? 'is-active' : ''}`}
                  onClick={() => {
                    setCategory(cat)
                    setLightboxIdx(null)
                  }}
                >
                  {pick(SHOWCASE.filters[cat])}
                  <sup>{counts[cat]}</sup>
                </button>
              ))}
            </div>

            <div className="sc-list">
              {visibleItems.map((item, i) => {
                const isFeatured = Boolean(item.featured && category === 'all')
                const flip = !isFeatured && i % 2 === 1
                const file = item.files[lang]

                return (
                  <Reveal key={item.id}>
                    <article
                      id={item.id}
                      className={`sc-item ${isFeatured ? 'sc-item--featured' : ''} ${flip ? 'sc-item--flip' : ''}`}
                    >
                      <div
                        className="sc-item__media"
                        role="button"
                        tabIndex={0}
                        onClick={() => setLightboxIdx(i)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            setLightboxIdx(i)
                          }
                        }}
                      >
                        <div className={`frame ${isFeatured ? 'frame--glow' : ''}`}>
                          <div className="frame__bar">
                            <span className="frame__dot" />
                            <span className="frame__dot" />
                            <span className="frame__dot" />
                            <span className="frame__title">
                              {file.startsWith('screenshots/')
                                ? file.replace('screenshots/', 'docs/images/')
                                : file.replace('shots/latest/', '2k-capture/')}
                            </span>
                          </div>
                          <img
                            src={assetUrl(file)}
                            alt={pick(item.title)}
                            loading={i < 2 ? 'eager' : 'lazy'}
                          />
                        </div>
                        <span className="sc-item__zoom">
                          <Maximize2 size={13} /> {pick(SHOWCASE.viewFull)}
                        </span>
                      </div>

                      <div className="sc-item__info">
                        <div className="sc-item__index">
                          <span>{item.index}</span>
                          <span className="sc-item__pain">{pick(item.painSolved)}</span>
                          {lang === 'en' && item.zhOnlyUi && (
                            <span className="d-badge d-badge--muted">ZH UI capture</span>
                          )}
                        </div>
                        <h2>{pick(item.title)}</h2>
                        <p>{pick(item.subtitle)}</p>
                        <div className="sc-item__chips">
                          {pick(item.highlights).map((hl) => (
                            <span key={hl} className="sc-chip">
                              {hl}
                            </span>
                          ))}
                        </div>
                        <div className="sc-item__res">{item.resolution}</div>
                      </div>
                    </article>
                  </Reveal>
                )
              })}
            </div>

            <Reveal>
              <div className="sc-cta">
                <h2>{pick(SHOWCASE.ctaTitle)}</h2>
                <CopyCommand />
              </div>
            </Reveal>
          </div>
        </section>
      </main>

      <SiteFooter />

      {lightboxIdx !== null && (
        <Lightbox
          items={visibleItems}
          index={lightboxIdx}
          defaultLang={lang}
          onClose={() => setLightboxIdx(null)}
          onChangeIndex={setLightboxIdx}
        />
      )}
    </>
  )
}
