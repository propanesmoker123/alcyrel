import { useRouter } from '../app/router'
import { useSession } from '../app/session'
import { toast } from '../app/toast'
import { useUi } from '../app/ui'
import { releaseSpotifyPlayback, spotifyControl, useSpotify } from '../spotify/runtime'
import { normalizeCode } from './code'
import { joinSession, useTogether } from './session'
import { openTogetherJoinWithCode, openTogetherPanel } from './TogetherControls'

const SESSION_SETTLE_TIMEOUT_MS = 6000

function waitForSessionPhase(timeoutMs = SESSION_SETTLE_TIMEOUT_MS): Promise<'ready' | 'none' | 'pending'> {
  const initial = useSession.getState().phase
  if (initial !== 'pending') return Promise.resolve(initial)
  return new Promise((resolve) => {
    let done = false
    const finish = (phase: 'ready' | 'none' | 'pending') => {
      if (done) return
      done = true
      clearTimeout(timer)
      unsub()
      resolve(phase)
    }
    const unsub = useSession.subscribe((state) => {
      if (state.phase !== 'pending') finish(state.phase)
    })
    const timer = setTimeout(() => finish(useSession.getState().phase), timeoutMs)
  })
}

function revealTogetherHostBar(releaseSpotify: boolean) {
  useUi.getState().closeNowPlaying()
  if (releaseSpotify && useSpotify.getState().owner) {
    releaseSpotifyPlayback()
    void spotifyControl('pause').catch(() => {})
  }
}

/**
 * Handles an incoming `nocturne://together?code=...` deep link safely:
 * validates the Crockford invite code, refuses to silently hijack an active room,
 * waits briefly on cold launch for VK session hydration, reveals the mini-player bar
 * (closing fullscreen NowPlaying and releasing Spotify ownership when joining), and joins in one click.
 */
export async function joinTogetherFromLink(rawCode: string, timeoutMs = SESSION_SETTLE_TIMEOUT_MS): Promise<void> {
  const code = normalizeCode(rawCode)
  if (!code) {
    toast('Неверная ссылка на комнату «Слушать вместе»', 'error')
    return
  }

  const currentRoom = useTogether.getState()
  if (currentRoom.phase !== 'idle') {
    revealTogetherHostBar(false)
    openTogetherPanel()
    if (currentRoom.code === code) {
      toast('Вы уже в этой комнате', 'info')
    } else {
      toast('Сначала выйдите из текущей комнаты, чтобы подключиться по ссылке', 'info')
    }
    return
  }

  const phase = await waitForSessionPhase(timeoutMs)
  if (useTogether.getState().phase !== 'idle') return

  if (phase !== 'ready') {
    revealTogetherHostBar(false)
    openTogetherJoinWithCode(code)
    toast('Войдите в VK Музыку, чтобы слушать вместе по ссылке', 'info', {
      label: 'Настройки',
      run: () => useRouter.getState().push({ name: 'settings' }),
    })
    return
  }

  revealTogetherHostBar(true)
  openTogetherPanel()
  void joinSession(code)
}
