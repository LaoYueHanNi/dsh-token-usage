import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import type { Lang } from './config/site'

const STORAGE_KEY = 'dsh-token-usage-site-lang'

function detectLang(): Lang {
  if (typeof window === 'undefined') return 'zh'
  try {
    const q = new URLSearchParams(window.location.search).get('lang')
    if (q === 'en' || q === 'zh') return q
    const saved = window.localStorage.getItem(STORAGE_KEY)
    if (saved === 'en' || saved === 'zh') return saved
  } catch {
    // ignore storage failures
  }
  return 'zh'
}

interface LangContextValue {
  lang: Lang
  setLang: (next: Lang) => void
}

const LangContext = createContext<LangContextValue>({
  lang: 'zh',
  setLang: () => {},
})

export function LangProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(detectLang)

  const setLang = useCallback((next: Lang) => {
    setLangState(next)
    try {
      window.localStorage.setItem(STORAGE_KEY, next)
    } catch {
      // ignore storage failures
    }
  }, [])

  useEffect(() => {
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en'
  }, [lang])

  return <LangContext.Provider value={{ lang, setLang }}>{children}</LangContext.Provider>
}

export function useLang() {
  return useContext(LangContext)
}

export function usePick() {
  const { lang } = useLang()
  return useCallback(<T,>(map: Record<Lang, T>): T => map[lang], [lang])
}
