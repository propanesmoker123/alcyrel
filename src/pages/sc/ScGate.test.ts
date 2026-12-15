import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, test, vi } from 'vitest'
import { ScLoginButtons, ScSignIn } from './ScGate'

const session = vi.hoisted(() => ({
  signingIn: false,
  browserAvailable: false,
  browserPending: false,
  error: null,
  loginGuidance: null as string | null,
  login: vi.fn(),
  cancelBrowserLogin: vi.fn(),
}))

vi.mock('../../sc/session', () => ({ useScSession: (select: (value: typeof session) => unknown) => select(session) }))
vi.mock('../../onboarding/ChromeLoginButton', () => ({ ChromeLoginButton: () => 'Войти через Chrome' }))

describe('SoundCloud sign-in options', () => {
  test('offers the Chrome extension alongside the primary SoundCloud login', () => {
    for (const browserAvailable of [false, true]) {
      session.signingIn = false
      session.browserPending = false
      session.browserAvailable = browserAvailable
      session.loginGuidance = null
      const markup = renderToStaticMarkup(createElement(ScSignIn))
      expect(markup).toContain('Войти через Chrome')
      expect(markup).toMatch(/<button[^>]*data-variant="primary"[^>]*data-size="lg"[^>]*>Войти в приложении<\/button>/)
      expect(markup).toContain('Входите через Google в первый раз?')
      expect(markup).not.toContain('Открыть SoundCloud в браузере')
      expect(markup).not.toContain('Вход на сайте действует только в браузере.')
      expect(markup).not.toContain('Войти через браузер')
      expect(markup).not.toContain('Войти по почте')
    }
  })

  test('keeps the primary in-app button while checking session', () => {
    session.signingIn = false
    session.browserPending = false
    session.browserAvailable = true
    const markup = renderToStaticMarkup(createElement(ScSignIn, { checking: true }))
    expect(markup).toContain('Проверяем подключение SoundCloud…')
    expect(markup).toMatch(/<button[^>]*data-variant="primary"[^>]*data-size="lg"[^>]*>Войти в приложении<\/button>/)
    expect(markup).not.toContain('Войти через браузер')
  })

  test('renders a single primary button without lg sizing in compact mode', () => {
    session.signingIn = false
    session.browserPending = false
    session.browserAvailable = true
    const markup = renderToStaticMarkup(createElement(ScLoginButtons, { checking: false, compact: true }))
    expect(markup).toMatch(/<button(?![^>]*data-size="lg")[^>]*data-variant="primary"[^>]*>Войти<\/button>/)
    expect(markup).not.toContain('Войти через браузер')

    const checkingCompact = renderToStaticMarkup(createElement(ScLoginButtons, { checking: true, compact: true }))
    expect(checkingCompact).toMatch(/<button(?![^>]*data-size="lg")[^>]*data-variant="primary"[^>]*>Войти<\/button>/)
    expect(checkingCompact).not.toContain('Войти через браузер')
  })

  test('shows the waiting spinner, Google handoff guidance, and cancellation action during browser handoff', () => {
    session.browserPending = true
    session.loginGuidance = null
    try {
      const markup = renderToStaticMarkup(createElement(ScSignIn))
      expect(markup).toContain('role="status"')
      expect(markup).toContain('role="progressbar"')
      expect(markup).toContain('Завершите вход в браузере. Alcyrel откроется автоматически.')
      expect(markup).toContain('Отменить')
      expect(markup).not.toContain('Войти в приложении')

      session.loginGuidance = 'Google не поддерживает вход во встроенном окне — завершите вход в открывшемся окне браузера. Alcyrel откроется автоматически.'
      const handoffMarkup = renderToStaticMarkup(createElement(ScSignIn))
      expect(handoffMarkup).toContain('Google не поддерживает вход во встроенном окне')
      expect(handoffMarkup.match(/role="status"/g)?.length).toBe(1)
    } finally {
      session.browserPending = false
      session.loginGuidance = null
    }
  })
})
