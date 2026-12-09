import '@fontsource-variable/inter/opsz.css'
import './styles/tokens.css'
import './tray/tray-base.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { TrayApp } from './tray/TrayApp'

createRoot(document.getElementById('tray-root')!).render(
  <StrictMode>
    <TrayApp />
  </StrictMode>,
)
