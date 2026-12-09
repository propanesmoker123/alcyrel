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
    tauriMocks.invoke.mockReset()
    setSsrState(useYtSession, { phase: 'signed-out', user: null })
    setSsrState(useSession, { phase: 'none', user: null })
    setSsrState(useSpotifySession, { phase: 'signed-out', user: null, regionBlocked: false })
    setSsrState(useScSession, { phase: 'signed-out', user: null })
    setSsrState(useExtensionBridge, {
      ready: true,
      modalOpen: true,
      dontShowAgain: false,
      extensionConnected: false,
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
})
