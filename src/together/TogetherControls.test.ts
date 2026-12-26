import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Track } from '../vk/models'

const h = vi.hoisted(() => ({
  tauri: false,
  settings: { discordRpc: true, discordRpcTogether: false, update: vi.fn() },
  current: null as Track | null,
  remoteName: null as string | null,
  spotifyOwner: false,
  me: 1,
}))

vi.mock('../lib/tauri', () => ({
  isTauri: () => h.tauri,
  invoke: vi.fn(async () => null),
  listen: vi.fn(async () => () => {}),
}))
vi.mock('../lib/settings', () => ({
  useSettings: (select: (state: typeof h.settings) => unknown) => select(h.settings),
}))
vi.mock('../player/store', () => ({
  usePlayer: (select: (state: { current: Track | null; remoteName: string | null }) => unknown) =>
    select({ current: h.current, remoteName: h.remoteName }),
}))
vi.mock('../spotify/runtime', () => ({
  useSpotify: (select: (state: { owner: boolean }) => unknown) => select({ owner: h.spotifyOwner }),
}))
vi.mock('../app/session', () => ({
  useSession: (select: (state: { phase: string; user: { id: number } | null }) => unknown) =>
    select(h.me > 0 ? { phase: 'ready', user: { id: h.me } } : { phase: 'none', user: null }),
}))
vi.mock('../app/router', () => ({
  useRouter: { getState: () => ({ push: vi.fn() }) },
}))
vi.mock('../app/toast', () => ({ toast: vi.fn() }))
vi.mock('../vk/api', () => ({ getMeId: () => h.me, getFriends: vi.fn(async () => []) }))

const { TogetherButton, TogetherPanel } = await import('./TogetherControls')
const { useTogether } = await import('./session')
type TogetherState = import('./session').TogetherState

const panel = (state: Partial<TogetherState>, queryClient?: QueryClient) => renderToStaticMarkup(
  createElement(QueryClientProvider, { client: queryClient ?? new QueryClient() }, createElement(TogetherPanel, {
    room: { ...useTogether.getInitialState(), ...state },
    onClose: () => {},
  })),
)

describe('Listening together controls', () => {
  beforeEach(() => {
    h.tauri = false
    h.settings.discordRpc = true
    h.settings.discordRpcTogether = false
    h.settings.update.mockReset()
    h.current = null
    h.remoteName = null
    h.spotifyOwner = false
    h.me = 1
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  test('the player shows only an icon and keeps the action name in the tooltip and accessible label', () => {
    const html = renderToStaticMarkup(createElement(TogetherButton))
    expect(html).toContain('<svg')
    expect(html.replace(/<[^>]+>/g, '').trim()).toBe('')
    expect(html).toContain('aria-label="Слушать вместе"')
    expect(html).toContain('data-tip="Слушать вместе')
    expect(html).toContain('aria-expanded="false"')
    expect(html).not.toMatch(/data-(?:active|live|warn)=/)
  })

  test('the idle trigger inherits the shared icon button colors and background', () => {
    const css = readFileSync(new URL('./together.module.css', import.meta.url), 'utf8')
    expect(css).not.toMatch(/\.trigger\s*\{[^}]*(?:background(?:-color)?|color|box-shadow)\s*:/)
    expect(css).toContain(".trigger[aria-expanded='true']")
    expect(css).toContain('.trigger[data-live]')
  })

  test('header lists all four platforms and idle shows unified create/join actions plus linked friends', () => {
    const qc = new QueryClient()
    qc.setQueryData(['together-links', 1], new Map([[2, { topic: 'a'.repeat(64), key: {} }]]))
    qc.setQueryData(['friends', 1], [{ id: 2, name: 'Мария', canSeeAudio: true }])
    const html = panel({}, qc)
    expect(html).toContain('VK, SoundCloud, Spotify и YouTube')
    expect(html).toContain('Создать комнату')
    expect(html).toContain('Войти по коду')
    expect(html).toContain('Связанные друзья')
    expect(html).toContain('Мария')
    expect(html).toContain('Отвязать')
    expect(html).not.toContain('Скопировать приглашение')
  })

  test('unified live host exposes room code, close button, Discord toggle, and VK friends toggle in one room', () => {
    h.tauri = true
    h.settings.discordRpc = true
    h.settings.discordRpcTogether = true
    const qc = new QueryClient()
    qc.setQueryData(['together-links', 1], new Map([[2, { topic: 'a'.repeat(64), key: {} }]]))
    const code = 'K7QM-2XFD-9WRA-HT4C'

    const pending = panel({ role: 'host', phase: 'connecting', code }, qc)
    expect(pending).toContain('Создаём комнату')
    expect(pending).not.toContain(code)

    const live = panel({ role: 'host', phase: 'live', code, friendsAccess: true }, qc)
    expect(live).toContain(code)
    expect(live).toContain('Скопировать приглашение')
    expect(live).toContain('Закрыть комнату')
    expect(live).toContain('Кнопка в Discord')
    expect(live).toContain('Друзья VK без кода')
    expect(live).toContain('Слушатели')
    expect(live).not.toContain('Войти по коду')
  })

  test('does not warn about non-VK tracks for SoundCloud/Spotify/YouTube, only warns for local files', () => {
    const baseTrack: Track = {
      id: 100,
      ownerId: 0,
      key: 'sc:100',
      title: 'Track',
      artist: 'Artist',
      duration: 180,
      service: 'sc',
      urlFetchedAt: 0,
      explicit: false,
      artists: [],
      playable: true,
      hasLyrics: false,
      liked: false,
    }
    h.current = baseTrack
    const liveSc = panel({ role: 'host', phase: 'live', code: 'K7QM-2XFD-9WRA-HT4C' })
    expect(liveSc).not.toContain('включите музыку из VK')
    expect(liveSc).not.toContain('Локальный файл')

    const localTrack: Track = {
      ...baseTrack,
      id: 1,
      key: 'local:1',
      title: 'Local.mp3',
      artist: 'Me',
      service: 'vk',
      url: 'file:///C:/music/a.mp3',
      localPath: 'C:/music/a.mp3',
    }
    h.current = localTrack
    const liveLocal = panel({ role: 'host', phase: 'live', code: 'K7QM-2XFD-9WRA-HT4C' })
    expect(liveLocal).toContain('Локальный файл')
  })

  test('listener sees platform connect CTA when host plays a service the listener has not signed into', () => {
    const html = panel({
      role: 'listener',
      phase: 'live',
      code: 'K7QM-2XFD-9WRA-HT4C',
      hostName: 'Дима',
      unavailable: true,
      unavailableReason: 'needs-auth',
      unavailableService: 'spotify',
    })
    expect(html).toContain('Ведущий — Дима')
    expect(html).toContain('Spotify')
    expect(html).toContain('Подключить Spotify')
    expect(html).toContain('Выйти из комнаты')
    expect(html).not.toContain('K7QM-2XFD-9WRA-HT4C')
  })

  test('legacy friends-only hosting still hides invite code and Discord toggle', () => {
    h.tauri = true
    const live = panel({ role: 'host', phase: 'live', friendsOnly: true, friendsAccess: true })
    expect(live).toContain('Друзья VK без кода')
    expect(live).toContain('Слушатели')
    expect(live).not.toContain('Скопировать приглашение')
    expect(live).not.toContain('Кнопка в Discord')
  })
})
