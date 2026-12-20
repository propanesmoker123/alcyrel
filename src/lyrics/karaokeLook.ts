import { create } from 'zustand'
import { useSettings } from '../lib/settings'
import { usePlayer } from '../player/store'
import { resolveKaraokeLook, type KaraokeLook } from './karaoke'

const getTrack = () => usePlayer.getState().current?.key ?? null
const getPreference = () => useSettings.getState().lyrics.karaokeStyle

/** Playback state, not a setting: every panel shows the same roll, even if it is reopened. */
export const useKaraokeLook = create<KaraokeLook>(() => resolveKaraokeLook(undefined, getTrack(), getPreference()))

function refreshLook() {
  const before = useKaraokeLook.getState()
  const after = resolveKaraokeLook(before, getTrack(), getPreference())
  if (after !== before) useKaraokeLook.setState(after, true)
}

const stopTrack = usePlayer.subscribe((next, prev) => {
  if (next.current?.key !== prev.current?.key) refreshLook()
})
const stopPreference = useSettings.subscribe((next, prev) => {
  if (next.lyrics.karaokeStyle !== prev.lyrics.karaokeStyle) refreshLook()
})

if (import.meta.hot) import.meta.hot.dispose(() => { stopTrack(); stopPreference() })
