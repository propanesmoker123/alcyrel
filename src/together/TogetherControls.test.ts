import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

const h = vi.hoisted(() => ({
  tauri: false,
  settings: { discordRpc: true, discordRpcTogether: false, update: vi.fn() },
}))

vi.mock('../lib/tauri', () => ({
  isTauri: () => h.tauri,
  invoke: vi.fn(async () => null),
  listen: vi.fn(async () => () => {}),
}))
vi.mock('../lib/settings', () => ({
  useSettings: (select: (state: typeof h.settings) => unknown) => select(h.settings),
}))

const { TogetherButton, TogetherPanel } = await import('./TogetherControls')
const { useTogether } = await import('./session')
type TogetherState = import('./session').TogetherState

vi.mock('../player/store', () => ({
  usePlayer: (select: (state: { current: null; remoteName: null }) => unknown) =>
    select({ current: null, remoteName: null }),
}))
vi.mock('../app/session', () => ({
  useSession: (select: (state: { phase: string; user: { id: number } }) => unknown) =>
    select({ phase: 'ready', user: { id: 1 } }),
}))
vi.mock('../app/toast', () => ({ toast: vi.fn() }))
vi.mock('../vk/api', () => ({}))

const panel = (state: Partial<TogetherState>) => renderToStaticMarkup(
  createElement(QueryClientProvider, { client: new QueryClient() }, createElement(TogetherPanel, {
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

  test('access starts off and joining is a separate action', () => {
    const html = panel({})
    expect(html).toContain('role="switch"')
    expect(html).toContain('aria-checked="false"')
    expect(html).toContain('Доступ для друзей VK')
    expect(html).toContain('Выбрать друга')
    expect(html).toContain('Войти по коду')
    expect(html).not.toContain('Скопировать приглашение')
  })

  test('friends-only hosting never exposes an invite or a second switch', () => {
    const live = panel({ role: 'host', phase: 'live', friendsOnly: true })
    expect(live).toContain('Доступ для друзей VK')
    expect(live).toContain('aria-checked="true"')
    expect(live).toContain('Слушатели')
    expect(live).not.toContain('Скопировать приглашение')
    expect(live).not.toContain('Вход по коду')
    expect(live).not.toContain('Создаём комнату')
    expect(live.match(/role="switch"/g)).toHaveLength(1)
  })

  test('only a ready host can share the room code', () => {
    const code = 'K7QM-2XFD-9WRA-HT4C'
    const pending = panel({ role: 'host', phase: 'connecting', code })
    expect(pending).toContain('Создаём комнату')
    expect(pending).not.toContain(code)
    const live = panel({ role: 'host', phase: 'live', code })
    expect(live).toContain('aria-checked="true"')
    expect(live).toContain(code)
    expect(live).toContain('Скопировать приглашение')
    expect(live).not.toContain('Войти по коду')
    const listener = panel({ role: 'listener', phase: 'live', code, hostName: 'Дима' })
    expect(listener).toContain('Ведущий — Дима')
    expect(listener).toContain('Выйти из комнаты')
    expect(listener).not.toContain(code)
    expect(listener).not.toContain('role="switch"')
  })

  test('desktop panel shows explicit Discord join toggle for code rooms, never for friends-only rooms', () => {
    h.tauri = true
    const idle = panel({})
    expect(idle).toContain('Вход из Discord')
    expect(idle).toContain('Разрешить вход из Discord')

    h.settings.discordRpc = true
    h.settings.discordRpcTogether = true
    const live = panel({ role: 'host', phase: 'live', code: 'K7QM-2XFD-9WRA-HT4C' })
    expect(live).toContain('Кнопка «Слушать вместе» активна в вашем профиле Discord')
    expect(live).toContain('aria-checked="true" aria-label="Разрешить вход из Discord"')

    const friendsOnly = panel({ role: 'host', phase: 'live', friendsOnly: true })
    expect(friendsOnly).not.toContain('Вход из Discord')
    expect(friendsOnly.match(/role="switch"/g)).toHaveLength(1)
  })
})
