import { create } from 'zustand'
import { toast } from '../app/toast'
import { spotifyControl, spotifyOwnsPlayback, useSpotify } from '../spotify/runtime'
import { engine } from './engine'
import { usePlayer } from './store'

interface SleepTimer {
  deadline: number | null
  start(minutes: number): void
  cancel(): void
}

const FADE_MS = 10_000
const MAX_MINUTES = 24 * 60

export function parseSleepMinutes(input: string): number | null {
  const minutes = Number(input)
  return /^\d{1,4}$/.test(input) && minutes > 0 && minutes <= MAX_MINUTES ? minutes : null
}

/** One-shot wall-clock timer. Only the engine gain fades, never the saved slider. */
export const useSleepTimer = create<SleepTimer>((set, get) => {
  let timer: ReturnType<typeof setTimeout> | undefined
  let faded = false
  let spotifyVolume: number | null = null
  const restore = () => {
    if (faded) engine.setSleepGain(1)
    if (spotifyVolume !== null && spotifyOwnsPlayback()) {
      void spotifyControl('volume', spotifyVolume).catch(() => {})
    }
    faded = false
    spotifyVolume = null
  }
  const cancel = () => {
    clearTimeout(timer)
    restore()
    set({ deadline: null })
  }
  const tick = () => {
    const { deadline } = get()
    if (deadline === null) return
    const remaining = deadline - Date.now()
    const player = usePlayer.getState()
    if (player.remoteName) {
      cancel()
      toast('Таймер сна отключён при переходе на другое устройство', 'info')
      return
    }
    if (remaining <= 0) {
      if (spotifyOwnsPlayback()) {
        const volume = spotifyVolume
        spotifyVolume = null
        cancel()
        void spotifyControl('pause').then((ok) => {
          if (ok) toast('Таймер сна сработал', 'info')
          else toast('Не удалось приостановить Spotify', 'error')
        }).catch(() => toast('Не удалось приостановить Spotify', 'error')).finally(() => {
          if (volume !== null && spotifyOwnsPlayback()) void spotifyControl('volume', volume).catch(() => {})
        })
        return
      }
      player.pause()
      cancel()
      toast('Таймер сна сработал', 'info')
      return
    }
    if (remaining <= FADE_MS) {
      const gain = remaining / FADE_MS
      if (spotifyOwnsPlayback()) {
        spotifyVolume ??= useSpotify.getState().track?.volume ?? null
        if (spotifyVolume !== null) void spotifyControl('volume', spotifyVolume * gain).catch(() => {})
      } else {
        engine.setSleepGain(gain)
        faded = true
      }
    }
    timer = setTimeout(tick, remaining > FADE_MS ? Math.min(30_000, remaining - FADE_MS) : Math.min(remaining, spotifyOwnsPlayback() ? 500 : 100))
  }
  return {
    deadline: null,
    cancel,
    start(minutes) {
      if (!Number.isFinite(minutes) || minutes <= 0 || minutes > MAX_MINUTES) return
      cancel()
      set({ deadline: Date.now() + minutes * 60_000 })
      tick()
    },
  }
})
