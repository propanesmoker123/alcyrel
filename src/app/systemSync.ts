import { startDiscordRpcSync } from '../lib/discordRpc'
import { refreshLocalDownloads } from '../lib/downloads'
import { registerDiagnosticsProvider } from '../lib/journal'
import { startObsOverlaySync } from '../lib/obsOverlay'
import { useSettings } from '../lib/settings'
import { invoke, isTauri } from '../lib/tauri'
import { useExtensionBridge } from '../onboarding/store'
import { engine } from '../player/engine'
import { useEqualizer } from '../player/equalizer'
import { usePlayer } from '../player/store'
import { useScSession } from '../sc/session'
import { useSpotifySession } from '../spotify/session'
import { useTogether } from '../together/session'
import * as vk from '../vk/api'
import { isLocalTrack, serviceOf } from '../vk/models'
import { useYtSession } from '../youtube/session'
import { useService } from './service'
import { useSession } from './session'

/** Keeps Rust-side preferences in sync, registers diagnostics, and broadcasts state to VK, Discord RPC, and OBS. */
export function startSystemSync() {
  registerDiagnosticsProvider(() => {
    const player = usePlayer.getState()
    const eq = useEqualizer.getState()
    const settings = useSettings.getState()
    const bridge = useExtensionBridge.getState()
    const together = useTogether.getState()
    const sp = useSpotifySession.getState()
    const current = player.current
    const isLocal = current ? isLocalTrack(current) : false
    return {
      online: typeof navigator !== 'undefined' ? navigator.onLine : true,
      activeService: useService.getState().current,
      connected: {
        vk: useSession.getState().phase === 'ready',
        sc: useScSession.getState().phase === 'signed-in',
        spotify: sp.phase === 'signed-in' && !sp.regionBlocked,
        youtube: useYtSession.getState().phase === 'signed-in',
      },
      bridge: {
        available: bridge.extensionOnline || bridge.extensionInstalled || bridge.extensionConnected,
        version: bridge.extensionVersion,
      },
      playback: {
        service: current ? serviceOf(current) : null,
        isLocal,
        isPlaying: player.isPlaying,
        isLoading: player.isLoading,
        playbackRate: eq.playbackRate,
        hasError: Boolean(engine.lastError),
      },
      settings: {
        lowPower: settings.lowPower,
        crossfade: settings.crossfade,
        normalizeVolume: settings.normalizeVolume,
        eqEnabled: eq.enabled,
        islandEnabled: settings.island.enabled,
        discordRpc: settings.discordRpc,
        obsOverlayEnabled: settings.obsOverlay.enabled,
      },
      together: {
        phase: together.phase,
        role: together.role,
      },
      viewport: typeof window !== 'undefined' ? `${window.innerWidth}x${window.innerHeight}` : '0x0',
    }
  })

  if (!isTauri()) return
  const applyTray = () => void invoke('set_close_to_tray', { enabled: useSettings.getState().closeToTray }).catch(() => {})
  applyTray()
  startDiscordRpcSync()
  startObsOverlaySync(
    () => useSettings.getState().obsOverlay,
    (fn) => useSettings.subscribe((s, prev) => fn(s.obsOverlay, prev.obsOverlay)),
  )
  void refreshLocalDownloads().catch(() => {})

  let broadcastKey = ''
  const syncBroadcast = () => {
    if (useSession.getState().phase !== 'ready') return
    const enabled = useSettings.getState().broadcastStatus
    const { isPlaying, isLoading, current } = usePlayer.getState()
    // Keep the previous VK broadcast intact while switching directly between two VK tracks so
    // status does not flicker off and double-hit the 3 rps VK API rate limiter.
    if (enabled && !isPlaying && isLoading && current && !isLocalTrack(current) && serviceOf(current) === 'vk' && broadcastKey) {
      return
    }
    const nextVkTrack = enabled && isPlaying && current && !isLocalTrack(current) && serviceOf(current) === 'vk' ? current : null
    const nextKey = nextVkTrack ? nextVkTrack.key : ''
    if (nextKey === broadcastKey) return
    broadcastKey = nextKey
    void vk.setBroadcast(nextVkTrack).catch(() => {})
  }

  useSettings.subscribe((s, prev) => {
    if (s.closeToTray !== prev.closeToTray) applyTray()
    if (s.downloadDir !== prev.downloadDir) void refreshLocalDownloads().catch(() => {})
    if (s.broadcastStatus !== prev.broadcastStatus) {
      if (!s.broadcastStatus && useSession.getState().phase === 'ready') {
        broadcastKey = ''
        void vk.setBroadcast(null).catch(() => {})
      } else {
        syncBroadcast()
      }
    }
  })

  usePlayer.subscribe(() => syncBroadcast())
  useSession.subscribe((s, prev) => {
    if (s.phase !== 'ready') broadcastKey = ''
    else if (prev.phase !== 'ready') syncBroadcast()
  })
}
