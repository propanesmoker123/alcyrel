import { create } from 'zustand'
import { expect, test, vi } from 'vitest'
import type { Track } from '../vk/models'

vi.mock('./engine', () => ({ engine: { setNormalization: vi.fn(), setTrimDb: vi.fn() } }))
vi.mock('./store', () => ({ usePlayer: create(() => ({ current: null, remoteName: null })) }))

const { useSettings } = await import('../lib/settings')
const { engine } = await import('./engine')
const { usePlayer } = await import('./store')
const { startAudioPreferences } = await import('./preferences')

test('applies each platform’s trim on a mixed queue without changing the saved master volume', () => {
  const serviceTrim = { vk: -3, sc: -2, spotify: -6, youtube: -4 }
  useSettings.setState({ normalizeVolume: true, serviceTrim })
  usePlayer.setState({ current: { key: '1_1' } as Track, volume: 0.37 })
  const stop = startAudioPreferences()
  try {
    expect(engine.setNormalization).toHaveBeenLastCalledWith(true)
    expect(engine.setTrimDb).toHaveBeenLastCalledWith(-3)
    for (const service of ['sc', 'spotify', 'youtube', 'vk'] as const) {
      usePlayer.setState({ current: { service, key: service } as Track })
      expect(engine.setTrimDb).toHaveBeenLastCalledWith(serviceTrim[service])
    }
    useSettings.setState({ normalizeVolume: false })
    expect(engine.setNormalization).toHaveBeenLastCalledWith(false)
    expect(engine.setTrimDb).toHaveBeenLastCalledWith(0)
    expect(usePlayer.getState().volume).toBe(0.37)
  } finally { stop() }
})
