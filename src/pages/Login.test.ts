import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, test, vi } from 'vitest'
import { VkLoginButtons } from './Login'

const session = vi.hoisted(() => ({
  browserAvailable: false,
  browserPending: false,
  loginGuidance: null as string | null,
  login: vi.fn(),
  loginInBrowser: vi.fn(),
  cancelBrowserLogin: vi.fn(),
}))

vi.mock('../app/session', () => ({
  useSession: (select: (value: typeof session) => unknown) => select(session),
}))
vi.mock('../app/Titlebar', () => ({ WindowControls: () => null }))
vi.mock('../onboarding/ChromeLoginButton', () => ({ ChromeLoginButton: () => 'Войти через Chrome' }))
vi.mock('../player/store', () => ({ usePlayer: () => null }))

describe('VK sign-in options', () => {
  test('offers the Chrome extension alongside the primary VK login', () => {
    for (const browserAvailable of [false, true]) {
      session.browserAvailable = browserAvailable
      session.browserPending = false
      session.loginGuidance = null
      const markup = renderToStaticMarkup(createElement(VkLoginButtons))
      expect(markup).toContain('Войти через Chrome')
      expect(markup).toMatch(/<button[^>]*data-variant="primary"[^>]*data-size="lg"[^>]*>Войти в приложении<\/button>/)
      expect(markup).not.toContain('Открыть VK в браузере')
      expect(markup).not.toContain('Войти через браузер')
    }
  })

  test('renders a single primary button without lg sizing in compact mode', () => {
    session.browserAvailable = true
    session.browserPending = false
    session.loginGuidance = null
    const compactMarkup = renderToStaticMarkup(createElement(VkLoginButtons, { compact: true }))
    expect(compactMarkup).toMatch(/<button(?![^>]*data-size="lg")[^>]*data-variant="primary"[^>]*>Войти<\/button>/)
    expect(compactMarkup).not.toContain('Войти через браузер')
  })

  test('shows automatic return status and cancellation while waiting for browser sign-in', () => {
    session.browserAvailable = true
    session.browserPending = true
    session.loginGuidance = null
    try {
      const waitingMarkup = renderToStaticMarkup(createElement(VkLoginButtons))
      expect(waitingMarkup).toContain('role="status"')
      expect(waitingMarkup).toContain('role="progressbar"')
      expect(waitingMarkup).toContain('Завершите вход в браузере. Alcyrel откроется автоматически.')
      expect(waitingMarkup).toContain('Отменить')
      expect(waitingMarkup).not.toContain('Войти в приложении')

      session.loginGuidance = 'Проверяем аккаунт VK…'
      const checkingMarkup = renderToStaticMarkup(createElement(VkLoginButtons))
      expect(checkingMarkup).toContain('Проверяем аккаунт VK…')
    } finally {
      session.browserPending = false
      session.loginGuidance = null
    }
  })
})
