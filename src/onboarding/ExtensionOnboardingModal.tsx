import '@fontsource-variable/onest'
import { Check, ExternalLink, Link2, Puzzle, X } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { useEffect } from 'react'
import { useSession } from '../app/session'
import { IconButton, Spinner } from '../components/controls'
import { ServiceLogo } from '../components/ServiceLogo'
import { useScSession } from '../sc/session'
import { useSpotifySession } from '../spotify/session'
import type { ServiceId } from '../vk/models'
import { useYtSession } from '../youtube/session'
import s from './ExtensionOnboardingModal.module.css'
import { useExtensionBridge } from './store'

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

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        closeModal()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, closeModal])

  const liveAccount = (id: ServiceId): { connected: boolean; name?: string; avatar?: string | null } => {
    if (id === 'youtube') return { connected: ytSignedIn, name: ytUser?.name, avatar: ytUser?.avatar }
    if (id === 'vk') return { connected: vkSignedIn, name: vkUser?.name || undefined, avatar: vkUser?.photo }
    if (id === 'spotify') return { connected: spSignedIn, name: spUser?.name || undefined, avatar: spUser?.avatar }
    return { connected: scSignedIn, name: scUser?.name || undefined, avatar: scUser?.avatar }
  }

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          key="alcyrel-bridge-modal"
          className={s.backdrop}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeModal()
          }}
        >
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-labelledby="alcyrel-bridge-title"
            className={s.dialog}
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 20, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, y: 12, scale: 0.97 }}
            transition={reduced ? { duration: 0.01 } : { duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
          >
            <div className={s.glow} aria-hidden="true" />
            <div className={s.closeWrap}>
              <IconButton size={30} label="Закрыть" onClick={() => closeModal()}>
                <X size={17} />
              </IconButton>
            </div>

            <div className={s.hero}>
              <div className={s.emblem} aria-hidden="true">
                <Puzzle size={26} strokeWidth={2.1} />
              </div>
              <h2 id="alcyrel-bridge-title" className={s.title}>
                Alcyrel Мост
              </h2>
              <p className={s.subtitle}>
                Установите расширение для быстрого входа в YouTube и другие площадки
              </p>
            </div>

            <div className={s.platformsGrid}>
              {PLATFORM_LIST.map((p) => {
                const checked = selected[p.id]
                const acc = liveAccount(p.id)
                const outcome = outcomes[p.id]
                let subText: string | null = null
                let subTone: 'ok' | 'err' | undefined
                if (acc.connected) {
                  subText = acc.name || 'Подключено'
                  subTone = 'ok'
                } else if (outcome?.status === 'not-signed-in') {
                  subText = 'Нет входа'
                } else if (outcome?.status === 'error') {
                  subText = outcome.error || 'Ошибка'
                  subTone = 'err'
                }

                return (
                  <label
                    key={p.id}
                    className={s.platformCard}
                    data-checked={checked || undefined}
                    data-connected={acc.connected || undefined}
                  >
                    <input
                      type="checkbox"
                      className={s.checkbox}
                      checked={checked}
                      onChange={() => togglePlatform(p.id)}
                    />
                    {acc.connected && acc.avatar ? (
                      <img className={s.avatar} src={acc.avatar} alt="" referrerPolicy="no-referrer" />
                    ) : (
                      <ServiceLogo id={p.id} size={26} tone="dark" />
                    )}
                    <span className={s.platformMeta}>
                      <span className={s.platformName}>{p.name}</span>
                      {subText && (
                        <span className={s.platformSub} data-tone={subTone}>
                          {subText}
                        </span>
                      )}
                    </span>
                    {acc.connected && !checked ? (
                      <span className={s.connectedDot} title="Подключено" aria-label="Подключено">
                        <Check size={12} strokeWidth={2.6} />
                      </span>
                    ) : !acc.connected && outcome?.status === 'not-signed-in' ? (
                      <button
                        type="button"
                        className={s.siteBtn}
                        onClick={(e) => {
                          e.preventDefault()
                          e.stopPropagation()
                          void openPlatformSite(p.id)
                        }}
                      >
                        <ExternalLink size={12} />
                      </button>
                    ) : null}
                  </label>
                )
              })}
            </div>

            {error && (
              <p role="alert" className={s.error}>
                {error}
              </p>
            )}

            <div className={s.actions}>
              {!extensionConnected ? (
                <>
                  <button type="button" className={s.primaryBtn} onClick={() => void openWebStore()}>
                    <Puzzle size={16} strokeWidth={2.1} />
                    <span>Установить расширение</span>
                  </button>
                  {pairing ? (
                    <button type="button" className={s.secondaryBtn} onClick={() => void cancelPairing()}>
                      <Spinner size={14} />
                      <span>Отменить</span>
                    </button>
                  ) : (
                    <button type="button" className={s.secondaryBtn} onClick={() => void startPairing()}>
                      <Link2 size={15} strokeWidth={2.1} />
                      <span>Уже установлено · Войти</span>
                    </button>
                  )}
                </>
              ) : (
                <>
                  {pairing ? (
                    <button type="button" className={s.secondaryBtn} onClick={() => void cancelPairing()}>
                      <Spinner size={14} />
                      <span>Отменить</span>
                    </button>
                  ) : (
                    <button type="button" className={s.primaryBtn} onClick={() => void startPairing()}>
                      <Link2 size={16} strokeWidth={2.1} />
                      <span>Подключить выбранные</span>
                    </button>
                  )}
                  <button type="button" className={s.secondaryBtn} onClick={() => void openWebStore()}>
                    <Puzzle size={15} strokeWidth={2.1} />
                    <span>Установить расширение</span>
                  </button>
                </>
              )}
            </div>

            <footer className={s.footer}>
              <label className={s.dontShowLabel}>
                <input
                  type="checkbox"
                  className={s.dontShowCheck}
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
