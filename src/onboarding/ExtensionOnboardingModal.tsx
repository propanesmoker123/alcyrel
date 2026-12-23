import { ArrowUpRight, Check, CircleAlert, Puzzle, ShieldCheck, X } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { useModalFocus } from '../components/useModalFocus'
import { useSession } from '../app/session'
import { IconButton, Spinner } from '../components/controls'
import { ServiceImage } from '../components/Artwork'
import { ServiceLogo } from '../components/ServiceLogo'
import { SignInArtwork } from '../components/ServiceSignIn'
import signIn from '../components/ServiceSignIn.module.css'
import { useScSession } from '../sc/session'
import { useSpotifySession } from '../spotify/session'
import type { ServiceId } from '../vk/models'
import { useYtSession } from '../youtube/session'
import { ChromeMark } from './ChromeLoginButton'
import s from './ExtensionOnboardingModal.module.css'
import { bridgeWaitingText, useExtensionBridge } from './store'

const PLATFORM_LIST: { id: ServiceId; name: string }[] = [
  { id: 'youtube', name: 'YouTube' },
  { id: 'vk', name: 'VK Музыка' },
  { id: 'spotify', name: 'Spotify' },
  { id: 'sc', name: 'SoundCloud' },
]

export function ExtensionOnboardingModal() {
  const open = useExtensionBridge((x) => x.modalOpen)
  const selected = useExtensionBridge((x) => x.selected)
  const pairing = useExtensionBridge((x) => x.pairing)
  const outcomes = useExtensionBridge((x) => x.outcomes)
  const error = useExtensionBridge((x) => x.error)
  const dontShowAgain = useExtensionBridge((x) => x.dontShowAgain)
  const extensionConnected = useExtensionBridge((x) => x.extensionConnected)
  const extensionOnline = useExtensionBridge((x) => x.extensionOnline)
  const extensionInstalled = useExtensionBridge((x) => x.extensionInstalled)
  const extensionDisabled = useExtensionBridge((x) => x.extensionDisabled)
  const extensionOutdated = useExtensionBridge((x) => x.extensionOutdated)
  const waitingText = useExtensionBridge(bridgeWaitingText)
  const extensionReady =
    extensionConnected || extensionOnline || (extensionInstalled && !extensionDisabled && !extensionOutdated)
  const {
    closeModal,
    setDontShowAgain,
    togglePlatform,
    openWebStore,
    startPairing,
    cancelPairing,
    openPlatformSite,
  } = useExtensionBridge.getState()

  const ytUser = useYtSession((x) => x.user)
  const ytSignedIn = useYtSession((x) => x.phase === 'signed-in')
  const vkUser = useSession((x) => x.user)
  const vkSignedIn = useSession((x) => x.phase === 'ready')
  const scUser = useScSession((x) => x.user)
  const scSignedIn = useScSession((x) => x.phase === 'signed-in')
  const spUser = useSpotifySession((x) => x.user)
  const spRegionBlocked = useSpotifySession((x) => x.regionBlocked)
  const spSignedIn = useSpotifySession((x) => x.phase === 'signed-in' && !spRegionBlocked)
  const reduced = useReducedMotion()

  const { layerRef, dialogRef } = useModalFocus(open, closeModal)

  const liveAccount = (id: ServiceId): { connected: boolean; name?: string; avatar?: string | null } => {
    if (id === 'youtube') return { connected: ytSignedIn, name: ytUser?.name, avatar: ytUser?.avatar }
    if (id === 'vk') return { connected: vkSignedIn, name: vkUser?.name || undefined, avatar: vkUser?.photo }
    if (id === 'spotify') return { connected: spSignedIn, name: spUser?.name || undefined, avatar: spUser?.avatar }
    return { connected: scSignedIn, name: scUser?.name || undefined, avatar: scUser?.avatar }
  }

  const installButton = (
    <button type="button" className={extensionReady ? s.secondaryBtn : s.primaryBtn} onClick={() => void openWebStore()}>
      <Puzzle size={16} aria-hidden="true" />
      Установить расширение
    </button>
  )
  const loginButton = pairing ? (
    <button type="button" className={s.secondaryBtn} onClick={() => void cancelPairing()}>
      <Spinner size={15} />
      Отменить
    </button>
  ) : (
    <button type="button" className={extensionReady ? s.primaryBtn : s.secondaryBtn} onClick={() => void startPairing()}>
      <ChromeMark />
      Войти через Chrome
    </button>
  )

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          key="alcyrel-bridge-modal"
          ref={layerRef}
          className={s.backdrop}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={reduced ? { duration: 0.01 } : { duration: 0.18 }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeModal()
          }}
        >
          <motion.div
            ref={dialogRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-labelledby="alcyrel-bridge-title"
            aria-describedby="alcyrel-bridge-subtitle alcyrel-bridge-privacy"
            className={`${signIn.surface} ${s.dialog}`}
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 10, scale: 0.985 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, y: 6, scale: 0.99 }}
            transition={reduced ? { duration: 0.01 } : { duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
          >
            <IconButton className={s.close} size={32} label="Закрыть" onClick={() => closeModal()}>
              <X size={17} aria-hidden="true" />
            </IconButton>

            <header className={s.hero}>
              <SignInArtwork />
              <h2 id="alcyrel-bridge-title" className={s.title}>Alcyrel Мост</h2>
              <p id="alcyrel-bridge-subtitle" className={s.subtitle}>
                {extensionReady
                  ? 'Выберите площадки для входа через Chrome'
                  : 'Установите расширение для входа через Chrome'}
              </p>
            </header>

            <div className={s.platformsGrid} role="group" aria-label="Площадки">
              {PLATFORM_LIST.map(({ id, name }) => {
                const acc = liveAccount(id)
                const outcome = outcomes[id]
                const inputId = `alcyrel-bridge-${id}`
                const showSite = !acc.connected && outcome?.status === 'not-signed-in'
                const statusId = acc.connected || showSite || outcome?.status === 'error' ? `${inputId}-status` : undefined
                return (
                  <div key={id} className={s.platformCard} data-tip={acc.connected ? acc.name : undefined}>
                    <span className={s.logo} aria-hidden="true">
                      {id === 'spotify' ? (
                        <ServiceLogo id={id} size={30} shape="circle" />
                      ) : (
                        <ServiceLogo id={id} size={38} tone="dark" />
                      )}
                      {acc.connected && acc.avatar && (
                        <ServiceImage className={s.avatar} src={acc.avatar} alt="" referrerPolicy="no-referrer" />
                      )}
                    </span>
                    <div className={s.platformMeta}>
                      <label className={s.platformName} htmlFor={inputId}>{name}</label>
                      {acc.connected ? (
                        <span id={statusId} className={s.connected}>
                          <Check size={13} strokeWidth={2.5} aria-hidden="true" />
                          <span className="sr-only">Подключено. </span>
                          <span className="truncate">{acc.name || 'Уже в Alcyrel'}</span>
                        </span>
                      ) : showSite ? (
                        <div className={s.missing}>
                          <span id={statusId}>Нет входа</span>
                          <button
                            type="button"
                            className={s.siteBtn}
                            aria-label={`Открыть сайт ${name}`}
                            data-tip={`Открыть сайт ${name}`}
                            onClick={() => void openPlatformSite(id)}
                          >
                            <ArrowUpRight size={15} aria-hidden="true" />
                          </button>
                        </div>
                      ) : outcome?.status === 'error' ? (
                        <span id={statusId} className={s.issue}>{outcome.error || 'Ошибка входа'}</span>
                      ) : null}
                    </div>
                    <input
                      id={inputId}
                      type="checkbox"
                      className={s.checkbox}
                      checked={selected[id]}
                      aria-describedby={statusId}
                      onChange={() => togglePlatform(id)}
                    />
                  </div>
                )
              })}
            </div>

            {error && (
              <p role="alert" className={s.error}>
                <CircleAlert size={16} aria-hidden="true" />
                {error}
              </p>
            )}
            {pairing && !error && <p role="status" className={s.pairingHint}>{waitingText}</p>}

            <div className={s.privacy}>
              <ShieldCheck size={20} strokeWidth={1.7} aria-hidden="true" />
              <div id="alcyrel-bridge-privacy">
                <h3>Chrome Native Messaging</h3>
                <p>
                  Расширение читает cookie этих сайтов и передаёт сеансы выбранных площадок в Alcyrel на этом
                  компьютере. Для YouTube возможна фоновая синхронизация.
                </p>
              </div>
            </div>

            <div className={s.actions}>
              {extensionReady ? loginButton : installButton}
              {extensionReady ? installButton : loginButton}
            </div>

            <footer className={s.footer}>
              <label className={s.dontShowLabel}>
                <input
                  type="checkbox"
                  className={s.checkbox}
                  checked={dontShowAgain}
                  onChange={(e) => setDontShowAgain(e.target.checked)}
                />
                <span>Больше не показывать</span>
              </label>
              <button type="button" className={s.laterBtn} onClick={() => closeModal()}>
                Позже
              </button>
            </footer>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
