import { beforeEach, describe, expect, test, vi } from 'vitest'
import { playbackSignal } from './playbackSignal'
import { volumeToGain } from './logic'

const state = vi.hoisted(() => ({
  player: { current: { key: 'song', service: 'vk', duration: 180 }, duration: 180, volume: .25 },
  wave: { key: 'song', peaks: new Float32Array([.6, .9]), beats: null as Float32Array | null },
  attached: true,
  level: vi.fn<() => number | null>(),
}))

vi.mock('./equalizer', () => ({ readPlaybackLevel: state.level }))
vi.mock('./store', () => ({
  usePlayer: { getState: () => state.player },
  isEngineAttachedTo: (key: string) => state.attached && key === state.player.current.key,
  livePlaybackPositionMs: () => 0,
}))
vi.mock('./waveformStore', () => ({ useWaveform: { getState: () => state.wave } }))

describe('cover visualizer and transport signal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state.attached = true
    state.player.current.service = 'vk'
    state.wave.beats = null
    state.level.mockReturnValue(null)
  })

  test('normalizes live playback level by player volume and falls back to waveform when detached', () => {
    state.level.mockReturnValue(volumeToGain(.25) * .1)
    expect(playbackSignal('song')?.energy).toBeCloseTo(1 - Math.exp(-.62))
    state.attached = false
    expect(playbackSignal('song')?.energy).toBeGreaterThan(0)
    expect(playbackSignal('previous')).toBeNull()
  })

  test('a silent meter takes priority over a waveform with beats', () => {
    state.wave.beats = new Float32Array([.9, .8])
    state.level.mockReturnValue(0)
    expect(playbackSignal('song')).toMatchObject({ energy: 0, kick: 0 })
  })

  test.each(['youtube', 'spotify'])('ignores synthetic seek bars for %s but accepts analysed beats', service => {
    state.player.current.service = service
    expect(playbackSignal('song')).toBeNull()
    state.wave.beats = new Float32Array([.8, .1])
    expect(playbackSignal('song')?.energy).toBeCloseTo(.8)
  })
})
