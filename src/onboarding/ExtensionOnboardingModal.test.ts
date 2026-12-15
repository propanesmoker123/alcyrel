import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, test, vi } from 'vitest'

const tauriMocks = vi.hoisted(() => ({
  isTauri: false,
  invoke: vi.fn(),
  listen: vi.fn(() => Promise.resolve(() => {})),
}))

vi.mock('../lib/tauri', () => ({
  isTauri: () => tauriMocks.isTauri,
  invoke: tauriMocks.invoke,
  listen: tauriMocks.listen,
}))

vi.mock('../player/store', () => ({
  usePlayer: Object.assign(() => null, {
    getState: () => ({ current: null, isPlaying: false, updateTrack: vi.fn() }),
  }),
}))

import { queryClient } from '../app/queryClient'
import { useSession } from '../app/session'
import { useScSession } from '../sc/session'
import { useSpotifySession } from '../spotify/session'
import { useYtSession } from '../youtube/session'
import { ChromeLoginButton } from './ChromeLoginButton'
import { ExtensionOnboardingModal } from './ExtensionOnboardingModal'
import {
  applyPairBatchResults,
  CHROME_WEB_STORE_URL,
  platformsForYouTubeSignIn,
  shouldAutoShowBridgePrompt,
  useExtensionBridge,
} from './store'

function setSsrState<T extends object>(
  store: { getInitialState(): T; setState(partial: Partial<T>): void },
  patch: Partial<T>,
) {
  store.setState(patch)
  Object.assign(store.getInitialState(), patch)
}

describe('ExtensionOnboardingModal & multi-platform bridge store', () => {
  beforeEach(() => {
    tauriMocks.isTauri = false
    tauriMocks.invoke.mockReset().mockResolvedValue(undefined)
    setSsrState(useYtSession, { phase: 'signed-out', user: null })
    setSsrState(useSession, { phase: 'none', user: null })
    setSsrState(useSpotifySession, { phase: 'signed-out', user: null, regionBlocked: false })
    setSsrState(useScSession, { phase: 'signed-out', user: null })
    setSsrState(useExtensionBridge, {
      ready: true,
      modalOpen: true,
      dontShowAgain: false,
      extensionConnected: false,
      extensionOnline: false,
      browserConfirmation: false,
      selected: { youtube: true, vk: true, spotify: true, sc: true },
      userToggled: {},
      pairing: false,
      outcomes: {},
      error: null,
    })
  })

  test('renders compact install prompt with dont-show-again checkbox and no security boilerplate', () => {
    expect(CHROME_WEB_STORE_URL).toBe('https://chromewebstore.google.com/detail/jlpjgmlhbphfaicpehpkeonpemkkdjih')
    const html = renderToStaticMarkup(createElement(ExtensionOnboardingModal))

    expect(html).toContain('Alcyrel Мост')
    expect(html).toContain('Установить расширение')
    expect(html).toContain('Больше не показывать')
    expect(html).toContain('Позже')

    expect(html).not.toContain('вынужденная техническая мера')
    expect(html).not.toContain('не фишинг и не сбор данных')
    expect(html).not.toContain('не вводите логины, пароли и коды двухфакторки')
    expect(html).not.toContain('accounts.google.com')
    expect(html).not.toContain('127.0.0.1')
    expect(html).not.toContain('Защита аккаунта и приватность')
    expect(html).not.toContain('chrome://extensions')
    expect(html).not.toContain('Режим разработчика')
    expect(html).not.toContain('Открыть папку с расширением')
  })

  test('signing into YouTube requests all 4 platforms when none are signed in yet', async () => {
    tauriMocks.isTauri = true
    tauriMocks.invoke.mockResolvedValueOnce(undefined)

    expect(platformsForYouTubeSignIn()).toEqual(['youtube', 'vk', 'spotify', 'sc'])
    await useExtensionBridge.getState().signInYouTube()

    expect(tauriMocks.invoke).toHaveBeenCalledWith('extension_bridge_pair_start', {
      platforms: ['youtube', 'vk', 'spotify', 'sc'],
      alreadyConnected: [],
    })
  })

  test('a service login offers Chrome, shows the confirmation step and can recover from errors', () => {
    const render = () => renderToStaticMarkup(createElement(ChromeLoginButton, { service: 'sc' }))
    expect(render()).toContain('Войти через Chrome')
    setSsrState(useExtensionBridge, { pairing: true, browserConfirmation: true })
    const pending = render()
    expect(pending).toContain('Подтвердите вход')
    expect(pending).toContain('Отменить')
    expect(pending).not.toContain('Войти через Chrome')
    setSsrState(useExtensionBridge, { pairing: true, extensionOnline: false, browserConfirmation: false })
    const offlinePending = render()
    expect(offlinePending).toContain('Установить расширение')
    expect(offlinePending).toContain('Отменить')
    setSsrState(useExtensionBridge, { pairing: true, extensionOnline: true, browserConfirmation: false })
    const onlinePending = render()
    expect(onlinePending).toContain('Подтвердите вход')
    expect(onlinePending).not.toContain('Установить расширение')
    setSsrState(useExtensionBridge, {
      pairing: true,
      extensionOnline: false,
      extensionInstalled: true,
      extensionDisabled: true,
      browserConfirmation: false,
    })
    const disabledPending = render()
    expect(disabledPending).toContain('отключил «Alcyrel Мост» после обновления')
    expect(disabledPending).not.toContain('Установить расширение')
    setSsrState(useExtensionBridge, {
      pairing: false,
      extensionInstalled: false,
      extensionDisabled: false,
      error: 'Ошибка открытия браузера',
    })
    const failed = render()
    expect(failed).toContain('role="alert"')
    expect(failed).toContain('Ошибка открытия браузера')
    expect(failed).toContain('Войти через Chrome')
    setSsrState(useExtensionBridge, { pairing: false, error: null, outcomes: { sc: { platform: 'sc', status: 'not-signed-in' } } })
    const notSignedIn = render()
    expect(notSignedIn).toContain('Сначала войдите на сайте площадки в Chrome')
    expect(notSignedIn).toContain('Войти на сайте площадки')
  })

  test('the store version confirms in a browser and does not ask users to launch the extension again', async () => {
    tauriMocks.isTauri = true
    tauriMocks.invoke.mockResolvedValueOnce({ pairing: true, browserConfirmation: true })
    await useExtensionBridge.getState().syncFromBrowser()
    await useExtensionBridge.getState().syncFromBrowser()
    expect(tauriMocks.invoke).toHaveBeenCalledTimes(1)
    const state = useExtensionBridge.getState()
    expect(state.browserConfirmation).toBe(true)
    Object.assign(useExtensionBridge.getInitialState(), state)
    const html = renderToStaticMarkup(createElement(ExtensionOnboardingModal))
    expect(html).toContain('Подтвердите вход')
    expect(html).not.toContain('нажмите на иконку')
    await state.cancelPairing()
    expect(useExtensionBridge.getState().pairing).toBe(false)
    expect(tauriMocks.invoke).toHaveBeenLastCalledWith('extension_bridge_pair_cancel')
  })

  test('a failed browser launch leaves a retryable login instead of a waiting state', async () => {
    tauriMocks.isTauri = true
    tauriMocks.invoke.mockRejectedValueOnce(new Error('Не удалось открыть Chrome'))
    await useExtensionBridge.getState().startPairing(['sc'])
    expect(useExtensionBridge.getState()).toMatchObject({ pairing: false, error: 'Не удалось открыть Chrome' })
    tauriMocks.invoke.mockResolvedValueOnce({ pairing: true, browserConfirmation: true })
    await useExtensionBridge.getState().startPairing(['sc'])
    expect(useExtensionBridge.getState()).toMatchObject({ pairing: true, error: null })
    expect(tauriMocks.invoke).toHaveBeenLastCalledWith('extension_bridge_pair_start', {
      platforms: ['sc'], alreadyConnected: [],
    })
  })

  test('preserves already-signed-in VK session by excluding vk from YouTube extension sign-in and modal defaults', async () => {
    tauriMocks.isTauri = true
    tauriMocks.invoke.mockResolvedValueOnce(undefined)
    setSsrState(useSession, { phase: 'ready', user: { id: 77, name: 'Алексей' } })

    expect(platformsForYouTubeSignIn()).toEqual(['youtube', 'spotify', 'sc'])
    await useExtensionBridge.getState().signInYouTube()

    expect(tauriMocks.invoke).toHaveBeenCalledWith('extension_bridge_pair_start', {
      platforms: ['youtube', 'spotify', 'sc'],
      alreadyConnected: ['vk'],
    })

    useExtensionBridge.getState().openModal('youtube')
    Object.assign(useExtensionBridge.getInitialState(), useExtensionBridge.getState())
    expect(useExtensionBridge.getState().selected).toEqual({
      youtube: true,
      vk: false,
      spotify: true,
      sc: true,
    })

    const html = renderToStaticMarkup(createElement(ExtensionOnboardingModal))
    expect(html).toContain('Подключено')
    expect(html).toContain('Алексей')
  })

  test('applyPairBatchResults refreshes all newly connected stores, marks extension connected, and skips not-signed-in', () => {
    const ytRefresh = vi.spyOn(useYtSession.getState(), 'refresh').mockResolvedValue()
    const spRefresh = vi.spyOn(useSpotifySession.getState(), 'refresh').mockResolvedValue()
    const vkRefresh = vi.spyOn(useSession.getState(), 'refresh').mockResolvedValue()
    const scRefresh = vi.spyOn(useScSession.getState(), 'refresh').mockResolvedValue()
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')

    try {
      applyPairBatchResults([
        { platform: 'youtube', status: 'connected', accountName: 'My Channel' },
        { platform: 'vk', status: 'connected', accountName: 'VK Музыка' },
        { platform: 'spotify', status: 'not-signed-in' },
        { platform: 'sc', status: 'connected', accountName: 'SC Artist' },
      ])

      const st = useExtensionBridge.getState()
      expect(st.pairing).toBe(false)
      expect(st.error).toBeNull()
      expect(st.modalOpen).toBe(false)
      expect(st.extensionConnected).toBe(true)
      expect(ytRefresh).toHaveBeenCalledOnce()
      expect(vkRefresh).toHaveBeenCalledOnce()
      expect(scRefresh).toHaveBeenCalledOnce()
      // Spotify was not-signed-in so its store is not needlessly refreshed or errored
      expect(spRefresh).not.toHaveBeenCalled()
      expect(invalidateSpy).toHaveBeenCalledTimes(3)
    } finally {
      ytRefresh.mockRestore()
      spRefresh.mockRestore()
      vkRefresh.mockRestore()
      scRefresh.mockRestore()
      invalidateSpy.mockRestore()
    }
  })

  test('closing modal without checking dontShowAgain does not suppress future startup prompts, checking it does', () => {
    useExtensionBridge.getState().closeModal()
    expect(useExtensionBridge.getState().modalOpen).toBe(false)
    expect(useExtensionBridge.getState().dontShowAgain).toBe(false)
    expect(shouldAutoShowBridgePrompt({ dontShowAgain: false, extensionConnected: false, ytSignedIn: false, isDemo: false })).toBe(true)

    useExtensionBridge.getState().openModal()
    useExtensionBridge.getState().setDontShowAgain(true)
    useExtensionBridge.getState().closeModal()
    expect(useExtensionBridge.getState().modalOpen).toBe(false)
    expect(useExtensionBridge.getState().dontShowAgain).toBe(true)
    expect(shouldAutoShowBridgePrompt({ dontShowAgain: true, extensionConnected: false, ytSignedIn: false, isDemo: false })).toBe(false)
    expect(shouldAutoShowBridgePrompt({ dontShowAgain: false, extensionConnected: true, ytSignedIn: false, isDemo: false })).toBe(false)
    expect(shouldAutoShowBridgePrompt({ dontShowAgain: false, extensionConnected: false, ytSignedIn: true, isDemo: false })).toBe(false)
  })

  test('togglePlatform flips individual platform selection cleanly', () => {
    useExtensionBridge.getState().togglePlatform('vk')
    expect(useExtensionBridge.getState().selected.vk).toBe(false)
    expect(useExtensionBridge.getState().selected.youtube).toBe(true)
  })

  test('renders accessible aria-label on external platform site button when not signed in', () => {
    setSsrState(useExtensionBridge, {
      outcomes: { youtube: { platform: 'youtube', status: 'not-signed-in' } },
    })
    const html = renderToStaticMarkup(createElement(ExtensionOnboardingModal))
    expect(html).toContain('aria-label="Открыть сайт YouTube"')
  })
})

describe('isolated Chrome connection states', () => {
  beforeEach(() => {
    tauriMocks.isTauri = true
    tauriMocks.invoke.mockReset()
    useExtensionBridge.setState({ pairing: false, browserConfirmation: false, outcomes: {}, error: null })
  })

  test('a closed confirmation stops waiting, then the next click starts a fresh confirmation', async () => {
    tauriMocks.invoke.mockResolvedValueOnce({ pairing: false }).mockResolvedValueOnce({ pairing: true, browserConfirmation: true })
    await useExtensionBridge.getState().startPairing(['sc'])
    expect(useExtensionBridge.getState()).toMatchObject({ pairing: false, browserConfirmation: false, error: expect.any(String) })
    await useExtensionBridge.getState().startPairing(['sc'])
    expect(useExtensionBridge.getState()).toMatchObject({ pairing: true, browserConfirmation: true, error: null })
  })

  test('a late failure from a cancelled click cannot overwrite a fresh confirmation', async () => {
    let reject!: (reason: Error) => void
    tauriMocks.invoke.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
      .mockResolvedValueOnce(undefined).mockResolvedValueOnce({ pairing: true, browserConfirmation: true })
    const old = useExtensionBridge.getState().startPairing(['vk'])
    await useExtensionBridge.getState().cancelPairing()
    await useExtensionBridge.getState().startPairing(['sc'])
    reject(new Error('Закрыто'))
    await old
    expect(useExtensionBridge.getState()).toMatchObject({ pairing: true, browserConfirmation: true, error: null })
  })

  test('a failed cancellation is not reported as completed, and can be retried', async () => {
    tauriMocks.invoke.mockResolvedValueOnce({ pairing: true, browserConfirmation: true })
      .mockRejectedValueOnce(new Error('Закрыто')).mockResolvedValueOnce(undefined)
    await useExtensionBridge.getState().startPairing(['vk'])
    await useExtensionBridge.getState().cancelPairing()
    expect(useExtensionBridge.getState()).toMatchObject({ pairing: true, error: expect.stringContaining('отменить') })
    await useExtensionBridge.getState().cancelPairing()
    expect(useExtensionBridge.getState()).toMatchObject({ pairing: false, browserConfirmation: false, error: null })
  })

  test('expiration offers retry and service errors never expose raw technical data', async () => {
    applyPairBatchResults([{ platform: 'sc', status: 'error', error: 'expired' }])
    expect(useExtensionBridge.getState().error).toContain('истекло')
    applyPairBatchResults([{ platform: 'sc', status: 'error', error: 'bad response: {example: 23}' }])
    expect(useExtensionBridge.getState().outcomes.sc?.error).toBe('Не удалось подключить площадку. Повторите вход.')
    expect(useExtensionBridge.getState().error).not.toContain('example')
    tauriMocks.invoke.mockResolvedValueOnce({ pairing: true, browserConfirmation: true })
    await useExtensionBridge.getState().startPairing(['sc'])
    expect(useExtensionBridge.getState()).toMatchObject({ pairing: true, error: null, outcomes: {} })
  })
})
