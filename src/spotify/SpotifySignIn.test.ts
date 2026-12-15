import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, test, vi } from 'vitest'

const state = vi.hoisted(() => ({
  tauri: true,
  loginOpen: false,
  loginPending: false,
  browserPending: false,
  browserReturned: false,
  error: null as string | null,
  loginGuidance: null as string | null,
  login: vi.fn(),
  loginInBrowser: vi.fn(),
  cancelBrowserLogin: vi.fn(),
  browserBusy: false,
}))

vi.mock('../onboarding/ChromeLoginButton', () => ({ ChromeLoginButton: () => 'Войти через Chrome' }))
vi.mock('../lib/tauri', () => ({
  isTauri: () => state.tauri,
  invoke: vi.fn(),
}))

vi.mock('./session', () => ({
  useSpotifySession: (select?: (s: typeof state) => unknown) => (select ? select(state) : state),
}))

vi.mock('./SpotifyBrowserAccount', () => ({
  SpotifyBrowserAccount: () => null,
  useSpotifyBrowserAccount: (select: (s: { busy: string | null }) => unknown) =>
    select({ busy: state.browserBusy ? 'connect' : null }),
}))

const { SpotifyLoginButtons, SpotifySignIn } = await import('./SpotifySignIn')

describe('Spotify sign-in options', () => {
  test('offers the Chrome extension alongside the primary Spotify login', () => {
    for (const tauri of [true, false]) {
      state.tauri = tauri
      state.loginOpen = false
      state.loginPending = false
      state.browserPending = false
      state.browserReturned = false
      state.loginGuidance = null

      const markup = renderToStaticMarkup(createElement(SpotifySignIn))
      expect(markup).toContain('Войти через Chrome')
      expect(markup).toMatch(/<button[^>]*data-variant="primary"[^>]*data-size="lg"[^>]*>Войти в приложении<\/button>/)
      expect(markup).not.toContain('Войти через браузер')
      expect(markup).not.toContain('Открыть Spotify в браузере')
    }
    state.tauri = true
  })

  test('shows return-to-window primary label while the in-app login window is open', () => {
    state.tauri = true
    state.loginOpen = true
    state.loginPending = false
    state.browserPending = false
    try {
      const openMarkup = renderToStaticMarkup(createElement(SpotifySignIn))
      expect(openMarkup).toMatch(/<button[^>]*data-variant="primary"[^>]*data-size="lg"[^>]*>Вернуться к окну входа<\/button>/)
      expect(openMarkup).not.toContain('Войти через браузер')
    } finally {
      state.loginOpen = false
    }
  })

  test('renders a single primary button without lg sizing in compact mode', () => {
    state.tauri = true
    state.loginOpen = false
    state.loginPending = false
    state.browserPending = false
    const markup = renderToStaticMarkup(createElement(SpotifyLoginButtons, { compact: true }))
    expect(markup).toMatch(/<button(?![^>]*data-size="lg")[^>]*data-variant="primary"[^>]*>Войти<\/button>/)
    expect(markup).not.toContain('Войти через браузер')

    state.loginOpen = true
    try {
      const openCompact = renderToStaticMarkup(createElement(SpotifyLoginButtons, { compact: true }))
      expect(openCompact).toMatch(/<button(?![^>]*data-size="lg")[^>]*data-variant="primary"[^>]*>К окну входа<\/button>/)
      expect(openCompact).not.toContain('Войти через браузер')
    } finally {
      state.loginOpen = false
    }
  })

  test('shows single status notice, verification state, and cancel button during Google browser handoff', () => {
    state.tauri = true
    state.browserPending = true
    state.browserReturned = false
    state.loginGuidance = 'Google не поддерживает вход во встроенном окне — завершите вход в открывшемся окне браузера. Alcyrel откроется автоматически.'
    try {
      const waitingMarkup = renderToStaticMarkup(createElement(SpotifySignIn))
      expect(waitingMarkup).toContain('role="status"')
      expect(waitingMarkup.match(/role="status"/g)?.length).toBe(1)
      expect(waitingMarkup).toContain('role="progressbar"')
      expect(waitingMarkup).toContain('Google не поддерживает вход во встроенном окне')
      expect(waitingMarkup).toContain('Отменить')
      expect(waitingMarkup).not.toContain('Войти в приложении')

      state.browserReturned = true
      const returnedMarkup = renderToStaticMarkup(createElement(SpotifySignIn))
      expect(returnedMarkup).toContain('Проверяем аккаунт Spotify…')
      expect(returnedMarkup.match(/role="status"/g)?.length).toBe(1)
    } finally {
      state.browserPending = false
      state.browserReturned = false
      state.loginGuidance = null
    }
  })
})
