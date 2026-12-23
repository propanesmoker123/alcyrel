import { motion, useReducedMotion } from 'motion/react'
import { useSession } from '../app/session'
import { useUi } from '../app/ui'
import { WindowControls } from '../app/Titlebar'
import { Button, Spinner } from '../components/controls'
import { ServiceSignIn } from '../components/ServiceSignIn'
import { ChromeLoginButton } from '../onboarding/ChromeLoginButton'
import { Wallpaper } from '../components/Wallpaper'
import { useState } from 'react'
import { copyJournal } from '../lib/journal'
import { useUpdates } from '../lib/updates'
import { dismissUpdateBanner } from '../lib/notifications'
import { X } from 'lucide-react'
import s from './Login.module.css'
import { useSheet } from '../app/sheetStore'
import { useReleaseTheme } from '../app/useReleaseTheme'

/** Lets someone stuck on login send what happened to whoever helps them. */
export function CopyJournalLink() {
  const [state, setState] = useState<'idle' | 'copied' | 'empty' | 'failed'>('idle')
  const label = { idle: 'Скопировать журнал входа', copied: 'Журнал скопирован — отправьте его', empty: 'Журнал пока пуст', failed: 'Не получилось скопировать' }[state]
  return (
    <>
      <button
        type="button"
        className={s.link}
        onClick={() => useSheet.getState().open({ kind: 'feedback', defaultKind: 'bug' })}
      >
        Не получается войти? Отправить проблему с логами
      </button>
      <button
        type="button"
        className={s.link}
        onClick={async () => {
          try {
            setState((await copyJournal()) ? 'copied' : 'empty')
          } catch {
            setState('failed')
          }
          setTimeout(() => setState('idle'), 2500)
        }}
      >
        {label}
      </button>
    </>
  )
}

/** People stuck on this screen still need to get the update that fixes their login. */
function UpdateNotice() {
  const { phase, version, progress, install, dismissed } = useUpdates()
  const visible = phase === 'downloading' || (phase === 'available' && !dismissed)
  const theme = useReleaseTheme(visible)
  if (!visible) return null
  return (
    <div className={s.update} {...theme}>
      <button type="button" disabled={phase === 'downloading'} onClick={() => void install()}>
        {phase === 'downloading' ? (
          <><Spinner size={14} /> Загружаем обновление… {Math.round(progress * 100)}%</>
        ) : 'Обновить Alcyrel до ' + version}
      </button>
      {phase === 'available' && (
        <button type="button" aria-label={'Скрыть уведомление о версии ' + version}
          data-tip="Скрыть эту версию. Обновить можно в настройках" onClick={() => void dismissUpdateBanner()}>
          <X size={15} aria-hidden="true" />
        </button>
      )}
    </div>
  )
}

export function VkLoginButtons({ compact = false }: { compact?: boolean }) {
  const login = useSession((x) => x.login)
  const browserPending = useSession((x) => x.browserPending)
  const loginGuidance = useSession((x) => x.loginGuidance)
  const cancelBrowserLogin = useSession((x) => x.cancelBrowserLogin)
  if (browserPending) {
    return (
      <>
        {!compact && (
          <p role="status">
            <Spinner size={15} /> {loginGuidance ?? 'Завершите вход в браузере. Alcyrel откроется автоматически.'}
          </p>
        )}
        <Button onClick={() => void cancelBrowserLogin()}>Отменить</Button>
      </>
    )
  }
  return (
    <>
      <Button variant="primary" size={compact ? undefined : 'lg'} onClick={() => void login()}>
        {compact ? 'Войти' : 'Войти в приложении'}
      </Button>
      {!compact && <ChromeLoginButton service="vk" />}
    </>
  )
}

export function Login({ embedded = false }: { embedded?: boolean }) {
  const fullscreen = useUi(u => u.fullscreen)
  const loggingIn = useSession((x) => x.loggingIn)
  const busy = useSession((x) => x.busy)
  const error = useSession((x) => x.error)
  const login = useSession((x) => x.login)
  const resetLogin = useSession((x) => x.resetLogin)
  const reduced = useReducedMotion()
  return (
    <div className={embedded ? `${s.screen} ${s.embedded}` : s.screen}>
      {!embedded && (
        <>
          <Wallpaper config={{ kind: 'preset', preset: 'dusk' }} look={{ blur: 0, dim: 0.45 }} />
          <div className={s.chrome} data-tauri-drag-region={fullscreen ? undefined : true}>
            <WindowControls />
          </div>
          <UpdateNotice />
        </>
      )}
      <motion.div
        className={s.card}
        initial={reduced ? { opacity: 0 } : { opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={reduced ? { duration: 0.01 } : { duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
      >
        <ServiceSignIn service="vk">
          {loggingIn ? (
            <>
              <div className={s.waiting}>
                <Spinner size={18} />
                {busy ? 'Вход есть, но VK пока не выдаёт доступ — пробуем ещё раз…' : 'Войдите в открывшемся окне VK'}
              </div>
              <button type="button" className={s.link} onClick={() => void login()}>
                Вернуться к окну входа
              </button>
              <button type="button" className={s.link} onClick={() => void resetLogin()}>
                Не получается? Начать вход с чистого листа
              </button>
              <CopyJournalLink />
            </>
          ) : (
            <VkLoginButtons />
          )}
          {error && <p className={s.waiting} role="alert">{error}</p>}
        </ServiceSignIn>
      </motion.div>
    </div>
  )
}
