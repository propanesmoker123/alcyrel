import { CircleHelp } from 'lucide-react'
import type { ReactNode } from 'react'
import { useSheet } from '../../app/sheetStore'
import { Button, Spinner } from '../../components/controls'
import { ServiceSignIn } from '../../components/ServiceSignIn'
import signInCss from '../../components/ServiceSignIn.module.css'
import { useScSession } from '../../sc/session'
import { ChromeLoginButton } from '../../onboarding/ChromeLoginButton'

/** A SoundCloud page shows only once the account is there; until then, the way in. */
export function ScGate({ children }: { children: ReactNode }) {
  const phase = useScSession((x) => x.phase)
  if (phase !== 'signed-in') return <ScSignIn checking={phase === 'checking'} />
  return <>{children}</>
}

export function ScSignIn({ checking = false }: { checking?: boolean }) {
  return (
    <ServiceSignIn service="sc">
      <ScLoginButtons checking={checking} />
    </ServiceSignIn>
  )
}

export function ScLoginButtons({ checking, compact = false }: { checking: boolean; compact?: boolean }) {
  const signingIn = useScSession((x) => x.signingIn)
  const error = useScSession((x) => x.error)
  const loginGuidance = useScSession((x) => x.loginGuidance)
  const login = useScSession((x) => x.login)
  const browserPending = useScSession((x) => x.browserPending)
  const cancelBrowserLogin = useScSession((x) => x.cancelBrowserLogin)
  return (
    <>
      {browserPending ? (
        <>
          {!compact && <p role="status"><Spinner size={15} /> {loginGuidance ?? 'Завершите вход в браузере. Alcyrel откроется автоматически.'}</p>}
          <Button onClick={() => void cancelBrowserLogin()}>Отменить</Button>
        </>
      ) : signingIn ? (
        <Button onClick={() => void login()}>Вернуться к окну входа</Button>
      ) : (
        <>
          {checking && !compact && <p role="status"><Spinner size={15} /> Проверяем подключение SoundCloud…</p>}
          <Button variant="primary" size={compact ? undefined : 'lg'} onClick={() => void login()}>
            {compact ? 'Войти' : 'Войти в приложении'}
          </Button>
          {!compact && !checking && <ChromeLoginButton service="sc" />}
        </>
      )}
      {!compact && !browserPending && (
        <button
          type="button"
          className={signInCss.helpLink}
          onClick={() => useSheet.getState().open({ kind: 'sc-google-help' })}
        >
          <CircleHelp size={15} strokeWidth={2} />
          <span>Входите через Google в первый раз?</span>
        </button>
      )}
      {!compact && error && <p role="alert">{error}</p>}
      {!compact && !browserPending && loginGuidance && <p role="status">{loginGuidance}</p>}
    </>
  )
}
