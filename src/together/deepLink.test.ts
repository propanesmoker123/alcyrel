import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

const h = vi.hoisted(() => ({
  toasts: [] as Array<{ message: string; kind: string; hasAction: boolean }>,
  openPanel: 0,
  openWithCode: [] as string[],
  joinedCodes: [] as string[],
  pushedRoutes: [] as unknown[],
  closedNowPlaying: 0,
  spotifyOwner: false,
  spotifyReleased: 0,
  spotifyPaused: 0,
}))

vi.mock('../app/toast', () => ({
  toast: (message: string, kind = 'info', action?: { label: string; run(): void }) => {
    h.toasts.push({ message, kind, hasAction: Boolean(action) })
  },
}))

vi.mock('../app/router', () => ({
  useRouter: {
    getState: () => ({
      push: (route: unknown) => h.pushedRoutes.push(route),
    }),
  },
}))

vi.mock('../app/ui', () => ({
  useUi: {
    getState: () => ({
      closeNowPlaying: () => {
        h.closedNowPlaying++
      },
    }),
  },
}))

vi.mock('../spotify/runtime', () => ({
  useSpotify: {
    getState: () => ({ owner: h.spotifyOwner }),
  },
  releaseSpotifyPlayback: () => {
    h.spotifyOwner = false
    h.spotifyReleased++
  },
  spotifyControl: async (action: string) => {
    if (action === 'pause') h.spotifyPaused++
    return true
  },
}))

vi.mock('../player/store', () => ({
  usePlayer: {
    getState: () => ({ current: null, isPlaying: false, isLoading: false, position: 0 }),
    subscribe: () => () => {},
  },
  livePosition: () => 0,
  setPlayerGuard: () => {},
}))

vi.mock('./TogetherControls', () => ({
  openTogetherPanel: () => {
    h.openPanel++
  },
  openTogetherJoinWithCode: (code: string) => {
    h.openWithCode.push(code)
  },
}))

const sessionMod = await import('./session')
const { useSession } = await import('../app/session')
const { joinTogetherFromLink } = await import('./deepLink')

const CODE = 'K7QM-2XFD-9WRA-HT4C'

beforeEach(() => {
  vi.useFakeTimers()
  h.toasts.length = 0
  h.openPanel = 0
  h.openWithCode.length = 0
  h.joinedCodes.length = 0
  h.pushedRoutes.length = 0
  h.closedNowPlaying = 0
  h.spotifyOwner = false
  h.spotifyReleased = 0
  h.spotifyPaused = 0
  vi.spyOn(sessionMod, 'joinSession').mockImplementation(async (input) => {
    if (typeof input === 'string') h.joinedCodes.push(input)
  })
  sessionMod.useTogether.setState(sessionMod.useTogether.getInitialState(), true)
  useSession.setState({ phase: 'ready' })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('joinTogetherFromLink', () => {
  test('rejects invalid room codes without opening panel or joining', async () => {
    await joinTogetherFromLink('not-a-valid-code')
    expect(h.joinedCodes).toEqual([])
    expect(h.openPanel).toBe(0)
    expect(h.toasts).toEqual([
      { message: 'Неверная ссылка на комнату «Слушать вместе»', kind: 'error', hasAction: false },
    ])
  })

  test('joins immediately in one click when idle and VK session is ready, closing NowPlaying and releasing Spotify', async () => {
    h.spotifyOwner = true
    await joinTogetherFromLink('k7qm2xfd9wraht4c')
    expect(h.closedNowPlaying).toBe(1)
    expect(h.spotifyReleased).toBe(1)
    expect(h.spotifyPaused).toBe(1)
    expect(h.openPanel).toBe(1)
    expect(h.joinedCodes).toEqual([CODE])
    expect(h.toasts).toEqual([])
  })

  test('does not hijack an active room and informs the user', async () => {
    sessionMod.useTogether.setState({ phase: 'live', role: 'host', code: CODE })
    await joinTogetherFromLink(CODE)
    expect(h.openPanel).toBe(1)
    expect(h.joinedCodes).toEqual([])
    expect(h.toasts[0]?.message).toContain('уже в этой комнате')

    h.toasts.length = 0
    await joinTogetherFromLink('AAAA-BBBB-CCCC-DDDD')
    expect(h.joinedCodes).toEqual([])
    expect(h.toasts[0]?.message).toContain('выйдите из текущей комнаты')
  })

  test('waits for pending VK session on cold launch before joining', async () => {
    useSession.setState({ phase: 'pending' })
    const task = joinTogetherFromLink(CODE, 3000)
    expect(h.joinedCodes).toEqual([])

    useSession.setState({ phase: 'ready' })
    await task
    expect(h.openPanel).toBe(1)
    expect(h.joinedCodes).toEqual([CODE])
  })

  test('prefills code and guides user to sign in when VK session is absent', async () => {
    useSession.setState({ phase: 'none' })
    await joinTogetherFromLink(CODE)
    expect(h.joinedCodes).toEqual([])
    expect(h.openWithCode).toEqual([CODE])
    expect(h.toasts[0]).toMatchObject({ kind: 'info', hasAction: true })
  })
})
