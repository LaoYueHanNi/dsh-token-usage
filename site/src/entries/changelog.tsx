import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ChangelogPage } from '../changelog/ChangelogPage'
import { LangProvider } from '../i18n'
import '../styles/global.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <LangProvider>
      <ChangelogPage />
    </LangProvider>
  </StrictMode>,
)
