import { sampleBeatAt } from '../lyrics/beats'
import { readPlaybackLevel } from './equalizer'
import { volumeToGain } from './logic'
import { isEngineAttachedTo, livePlaybackPositionMs, usePlayer } from './store'
import { useWaveform } from './waveformStore'

export function playbackSignal(trackKey: string) {
  const player = usePlayer.getState()
  const live = isEngineAttachedTo(trackKey) ? readPlaybackLevel() : null
  if (live !== null) {
    // The element's volume reaches the meters too. Keep quiet listening reactive.
    const rms = live / Math.max(.0001, volumeToGain(player.volume))
    return { energy: 1 - Math.exp(-6.2 * rms), kick: 0 }
  }
  const wave = useWaveform.getState()
  if (wave.key !== trackKey || player.current?.key !== trackKey) return null
  // These services can have synthetic seek bars until real analysis arrives.
  if (!wave.beats && (player.current.service === 'spotify' || player.current.service === 'youtube')) return null
  const duration = player.duration || player.current.duration
  return sampleBeatAt(wave.beats, wave.peaks, duration, livePlaybackPositionMs(trackKey))
}
