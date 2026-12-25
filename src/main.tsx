import './styles/global.css'
import { QueryClientProvider } from '@tanstack/react-query'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './app/App'
import { ErrorBoundary } from './components/ErrorBoundary'
import { applyDemoHash } from './app/demo'
import { toggleLibrary } from './app/library'
import { queryClient } from './app/queryClient'
import { initService, useService } from './app/service'
import { initSession, hydrateVkWarmState, useSession } from './app/session'
import { askCaptcha, useSheet } from './app/sheetStore'
import { installShortcuts } from './app/shortcuts'
import { startSystemSync } from './app/systemSync'
import { toast } from './app/toast'
import { joinTogetherFromLink } from './together/deepLink'
import { loadAlbums } from './albums/store'
import { startAlbumSync } from './albums/sync'
import { startConnect } from './connect/runtime'
import { EV } from './lib/events'
import { startGlobalHotkeys } from './lib/globalHotkeys'
import { journalUncaughtErrors } from './lib/journal'
import { initNetworkProxy } from './lib/networkProxy'
import { startNotificationChecks, useNotifications } from './lib/notifications'
import { flushAllPersisted } from './lib/persist'
import { startServerTimeSync } from './lib/serverTime'
import { startUpdateChecks } from './lib/updates'
import { hydrateYtSnapshots, installWarmCacheObserver } from './lib/warmCache'
import { setMainWindowVisible, startWindowVisibility } from './lib/windowVisibility'
import { takeWhatsNew } from './lib/whatsNew'
import { initSettings, useSettings } from './lib/settings'
import { invoke, isTauri, listen } from './lib/tauri'
import { startBridges } from './player/bridges'
import { runCommand } from './player/commands'
import { initEqualizer } from './player/equalizer'
import { openQuickSearch, startQuickSearch } from './quicksearch/bridge'
import { initPlayer, usePlayer } from './player/store'
import { startAudioPreferences } from './player/preferences'
import { initStats } from './player/stats'
import { setDrmAvailable } from './sc/normalize'
import { probeDrm } from './sc/playback'
import { hydrateScWarmState, initScSession, useScSession } from './sc/session'
import { initSpotifySession, useSpotifySession } from './spotify/session'
import { initYtLocal } from './youtube/localStore'
import { initYtSession } from './youtube/session'
import { initExtensionBridge } from './onboarding/store'
import { setCaptchaHandler } from './vk/api'
import { startSpotifyBridge } from './spotify/runtime'

async function showMainWindow(toggle = false) {
  if (!isTauri()) return
  const { getCurrentWindow } = await import('@tauri-apps/api/window')
  const w = getCurrentWindow()
  if (toggle && (await w.isVisible()) && (await w.isFocused())) {
    await w.hide()
    setMainWindowVisible(false)
    return
  }
  await w.unminimize()
  await w.show()
  await w.setFocus()
  setMainWindowVisible(true)
}

/** The first start after an update: «Что нового» once, from the notes kept before installing. */
async function showWhatsNew() {
  if (!isTauri()) return
  const { getVersion } = await import('@tauri-apps/api/app')
  const kept = await takeWhatsNew(await getVersion())
  if (!kept) return
  void useNotifications.getState().markSeen(`rel:${kept.version}`)
  const show = () => useSheet.getState().open({ kind: 'notes', title: `Что нового в ${kept.version}`, notes: kept.notes })
  // after whatever is on screen (a captcha at start must not be pushed aside)
  if (!useSheet.getState().sheet) return show()
  const off = useSheet.subscribe((s) => {
    if (s.sheet) return
    off()
    show()
  })
}

async function boot() {
  journalUncaughtErrors()
  startWindowVisibility()
  setCaptchaHandler((e) => (e.captchaImg ? askCaptcha(e.captchaImg) : Promise.resolve(null)))
  installShortcuts()
  await Promise.all([initSettings(), initNetworkProxy()])
  // the saved albums before anything shows: one made at once is added to them, not saved over them
  await Promise.all([loadAlbums(), initStats()])
  await initService()
  if (window.location.hash === '#spotify') useService.getState().select('spotify')
  hydrateVkWarmState()
  hydrateScWarmState()
  hydrateYtSnapshots(queryClient)
  installWarmCacheObserver(queryClient)
  if (isTauri()) void invoke('set_user_agent', { ua: navigator.userAgent }).catch(() => {})

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ErrorBoundary label="root">
        <QueryClientProvider client={queryClient}>
          <App />
        </QueryClientProvider>
      </ErrorBoundary>
    </StrictMode>,
  )

  if (import.meta.env.MODE === 'offline-showcase') {
    try {
      await Promise.all([initSession(), initScSession(), initSpotifySession(), initYtSession(), initEqualizer()])
      await initPlayer()
      startAudioPreferences()
      await (await import('./app/nativeShowcase')).runShowcase()
    } catch {
      document.title = 'Alcyrel:error'
    }
    return
  }

  void initSpotifySession()
  void initScSession()
  void initYtLocal()
  void initYtSession()
  void initSession()
  void initExtensionBridge()
  void initEqualizer()
  // protected SoundCloud tracks play only where the browser has Widevine or PlayReady; else they stay grey
  void probeDrm().then(setDrmAvailable)
  void showWhatsNew().catch(() => {})
  await initPlayer()
  startAudioPreferences()
  startSpotifyBridge()
  startServerTimeSync()
  // albums need this device's id and link code, which Connect loads
  void startConnect().finally(() => void startAlbumSync())
  void applyDemoHash()
  const actions = { toggleLike: () => void toggleLibrary(usePlayer.getState().current), showWindow: () => void showMainWindow() }
  startBridges(actions)
  startQuickSearch()
  startSystemSync()
  startUpdateChecks()
  startNotificationChecks()

  const triggerQuickSearch = () => {
    const svc = useService.getState().current
    const ready =
      svc === 'youtube'
        ? true
        : svc === 'spotify'
          ? useSpotifySession.getState().phase === 'signed-in'
          : svc === 'sc'
            ? useScSession.getState().phase === 'signed-in'
            : useSession.getState().phase === 'ready'
    if (ready) openQuickSearch()
    else void showMainWindow()
  }

  type AppLinkPayload = { kind: 'album' | 'link' | 'together'; code: string }
  const handleAppDeepLink = (payload: AppLinkPayload | null | undefined) => {
    if (!payload?.code) return
    void showMainWindow()
    if (payload.kind === 'album') {
      useSheet.getState().open({ kind: 'album-join', initialCode: payload.code })
    } else if (payload.kind === 'link') {
      useSheet.getState().open({ kind: 'link-device', initialCode: payload.code })
    } else if (payload.kind === 'together') {
      void joinTogetherFromLink(payload.code)
    }
  }

  if (isTauri()) {
    void listen(EV.appBeforeQuit, async () => {
      try {
        await flushAllPersisted()
      } finally {
        void invoke('app_quit_ready').catch(() => {})
      }
    })
    void listen(EV.trayOpenSearch, () => {
      triggerQuickSearch()
    })
    void listen<AppLinkPayload>(EV.deepLink, (e) => {
      handleAppDeepLink(e.payload)
    }).then(() => {
      void invoke<AppLinkPayload | null>('deep_link_take_app_link')
        .then(handleAppDeepLink)
        .catch(() => {})
    })
  }

  startGlobalHotkeys({
    playPause: () => runCommand({ type: 'toggle' }, actions),
    next: () => runCommand({ type: 'next' }, actions),
    prev: () => runCommand({ type: 'prev' }, actions),
    volUp: () => runCommand({ type: 'volumeBy', value: 0.05 }, actions),
    volDown: () => runCommand({ type: 'volumeBy', value: -0.05 }, actions),
    toggleLike: () => runCommand({ type: 'toggleLike' }, actions),
    seekFwd: () => runCommand({ type: 'seekBy', value: 10 }, actions),
    seekBack: () => runCommand({ type: 'seekBy', value: -10 }, actions),
    shuffle: () => runCommand({ type: 'toggleShuffle' }, actions),
    repeat: () => runCommand({ type: 'cycleRepeat' }, actions),
    toggleIsland: () => {
      const enabled = !useSettings.getState().island.enabled
      useSettings.getState().updateIsland({ enabled })
      toast(enabled ? 'Остров включён' : 'Остров скрыт', 'info')
    },
    toggleWindow: () => void showMainWindow(true),
    // Signed out there is nothing to search: bring up the sign-in screen instead
    quickSearch: triggerQuickSearch,
  })
}

void boot()
