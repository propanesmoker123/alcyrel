import { useSettings } from '../lib/settings'
import { invoke, isTauri } from '../lib/tauri'
import { usePlayer } from '../player/store'
import * as vk from '../vk/api'
import { serviceOf } from '../vk/models'
import { useSession } from './session'

/** Keeps Rust-side preferences in sync and broadcasts the playing VK track to the VK status. */
export function startSystemSync() {
  if (!isTauri()) return
  const applyTray = () => void invoke('set_close_to_tray', { enabled: useSettings.getState().closeToTray }).catch(() => {})
  applyTray()

  let broadcastKey = ''
  const syncBroadcast = () => {
    if (useSession.getState().phase !== 'ready') return
    const enabled = useSettings.getState().broadcastStatus
    const { isPlaying, isLoading, current } = usePlayer.getState()
    // Keep the previous VK broadcast intact while switching directly between two VK tracks so
    // status does not flicker off and double-hit the 3 rps VK API rate limiter.
    if (enabled && !isPlaying && isLoading && current && serviceOf(current) === 'vk' && broadcastKey) {
      return
    }
    const nextVkTrack = enabled && isPlaying && current && serviceOf(current) === 'vk' ? current : null
    const nextKey = nextVkTrack ? nextVkTrack.key : ''
    if (nextKey === broadcastKey) return
    broadcastKey = nextKey
    void vk.setBroadcast(nextVkTrack).catch(() => {})
  }

  useSettings.subscribe((s, prev) => {
    if (s.closeToTray !== prev.closeToTray) applyTray()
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
