import { Button, Spinner } from '../components/controls'
import { ServiceSignIn } from '../components/ServiceSignIn'
import { ChromeLoginButton } from '../onboarding/ChromeLoginButton'
import { useSpotifySession } from './session'
import { SpotifyBrowserAccount, useSpotifyBrowserAccount } from './SpotifyBrowserAccount'

export function SpotifyLoginButtons({ compact = false }: { compact?: boolean }) {
  const { login, cancelBrowserLogin, loginOpen, loginPending, browserPending, browserReturned, loginGuidance } = useSpotifySession()
  const browserBusy = useSpotifyBrowserAccount((s) => s.busy !== null)
  if (browserPending) {
    return (
      <>
        {!compact && (
          <p role="status">
            <Spinner size={15} />{' '}
            {browserReturned
              ? 'Проверяем аккаунт Spotify…'
              : (loginGuidance ?? 'Завершите вход в браузере. Alcyrel откроется автоматически.')}
          </p>
        )}
        <Button onClick={() => void cancelBrowserLogin()}>Отменить</Button>
      </>
    )
  }
  return (
    <Button
      variant="primary"
      size={compact ? undefined : 'lg'}
      disabled={loginPending || browserBusy}
      onClick={() => void login()}
    >
      {loginPending && <Spinner size={15} />}
      {loginOpen ? (compact ? 'К окну входа' : 'Вернуться к окну входа') : (compact ? 'Войти' : 'Войти в приложении')}
    </Button>
  )
}

export function SpotifySignIn() {
  const { error, loginGuidance, loginOpen, loginPending, browserPending } = useSpotifySession()
  return (
    <ServiceSignIn service="spotify">
      <SpotifyLoginButtons />
      {!loginOpen && !loginPending && !browserPending && <ChromeLoginButton service="spotify" />}
      {error && <p role="alert">{error}</p>}
      {!browserPending && loginGuidance && <p role="status">{loginGuidance}</p>}
      {!loginOpen && !loginPending && !browserPending && <SpotifyBrowserAccount signIn />}
    </ServiceSignIn>
  )
}
