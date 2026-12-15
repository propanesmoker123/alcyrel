import { ArrowUpRight, CircleAlert, Puzzle } from 'lucide-react'
import { Button, Spinner } from '../components/controls'
import { bridgeWaitingText, useExtensionBridge } from './store'
import s from '../components/ServiceSignIn.module.css'

export function ChromeMark() {
  return (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <circle cx="12" cy="12" r="10" />
      <circle cx="12" cy="12" r="4.1" />
      <path d="M12 7.9h9.1M8.45 14.05 3.9 6.2M15.55 14.05 11 21.93" />
    </svg>
  )
}

export function ChromeLoginButton({ service }: { service: 'vk' | 'sc' | 'spotify' }) {
  const pairing = useExtensionBridge((st) => st.pairing)
  const extensionOnline = useExtensionBridge((st) => st.extensionOnline)
  const extensionInstalled = useExtensionBridge((st) => st.extensionInstalled)
  const browserConfirmation = useExtensionBridge((st) => st.browserConfirmation)
  const waitingText = useExtensionBridge(bridgeWaitingText)
  const outcome = useExtensionBridge((st) => st.outcomes[service])
  const error = useExtensionBridge((st) => st.error)
  const { startPairing, cancelPairing, openPlatformSite, openWebStore } = useExtensionBridge.getState()
  if (pairing) return (
    <>
      <p role="status"><Spinner size={15} /> {waitingText}</p>
      {error && <p role="alert"><CircleAlert size={16} aria-hidden="true" />{error}</p>}
      <Button onClick={() => void cancelPairing()}>Отменить</Button>
      {!extensionOnline && !browserConfirmation && !extensionInstalled && (
        <button type="button" className={s.helpLink} onClick={() => void openWebStore()}>
          <Puzzle size={15} aria-hidden="true" />
          <span>Установить расширение</span>
        </button>
      )}
    </>
  )
  const issue = error || (outcome?.status === 'error' ? outcome.error : null)
  return (
    <>
      {issue && <p role="alert"><CircleAlert size={16} aria-hidden="true" />{issue}</p>}
      <Button className={s.chromeButton} onClick={() => void startPairing([service])}>
        <ChromeMark /> Войти через Chrome
      </Button>
      {outcome?.status === 'not-signed-in' && (
        <>
          <p role="status">Сначала войдите на сайте площадки в Chrome</p>
          <button type="button" className={s.helpLink} onClick={() => void openPlatformSite(service)}>
            Войти на сайте площадки <ArrowUpRight size={15} aria-hidden="true" />
          </button>
        </>
      )}
    </>
  )
}
