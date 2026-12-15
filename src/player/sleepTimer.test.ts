import { afterEach, beforeEach, expect, test, vi } from 'vitest'

const h = vi.hoisted(() => ({ gain: vi.fn(), pause: vi.fn(), control: vi.fn(), spotify: false, remote: false }))
vi.mock('./engine', () => ({ engine: { setSleepGain: h.gain } }))
vi.mock('./store', () => ({ usePlayer: { getState: () => ({ pause: h.pause, remoteName: h.remote ? 'Laptop' : null }) } }))
vi.mock('../spotify/runtime', () => ({
  spotifyOwnsPlayback: () => h.spotify,
  spotifyControl: h.control,
  useSpotify: { getState: () => ({ track: { volume: 0.6 } }) },
}))
vi.mock('../app/toast', () => ({ toast: vi.fn() }))

import { parseSleepMinutes, useSleepTimer } from './sleepTimer'

test('accepts a custom number of whole minutes without truncating invalid input', () => {
  for (const text of ['', '0', '-1', '1.5', '20мин', '2e1', '1441', '12000']) {
    expect(parseSleepMinutes(text)).toBeNull()
  }
  for (const [text, value] of [['1', 1], ['07', 7], ['27', 27], ['1440', 1440]] as const) {
    expect(parseSleepMinutes(text)).toBe(value)
  }
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  h.spotify = h.remote = false
  h.control.mockResolvedValue(true)
})
afterEach(() => {
  useSleepTimer.getState().cancel()
  vi.useRealTimers()
})

test('timer fades only the last ten seconds and pauses once', () => {
  useSleepTimer.getState().start(15)
  vi.advanceTimersByTime(15 * 60_000 - 10_001)
  expect(h.gain).not.toHaveBeenCalled()
  vi.advanceTimersByTime(5_001)
  expect(h.gain).toHaveBeenLastCalledWith(0.5)
  vi.advanceTimersByTime(6_000)
  expect(h.pause).toHaveBeenCalledTimes(1)
  expect(h.gain).toHaveBeenLastCalledWith(1)
  expect(useSleepTimer.getState().deadline).toBeNull()
})

test('a replaced or cancelled timer restores gain and never pauses later', () => {
  useSleepTimer.getState().start(1)
  vi.advanceTimersByTime(55_000)
  useSleepTimer.getState().start(30)
  expect(h.gain).toHaveBeenLastCalledWith(1)
  vi.advanceTimersByTime(10_000)
  useSleepTimer.getState().cancel()
  vi.advanceTimersByTime(30 * 60_000)
  expect(h.pause).not.toHaveBeenCalled()
})

test('switching to a remote device cancels the timer and restores gain locally', () => {
  useSleepTimer.getState().start(1)
  vi.advanceTimersByTime(55_000)
  h.remote = true
  vi.advanceTimersByTime(5_000)
  expect(h.gain).toHaveBeenLastCalledWith(1)
  expect(h.pause).not.toHaveBeenCalled()
  expect(useSleepTimer.getState().deadline).toBeNull()
})

test('separate Spotify playback fades and restores its volume after pausing', async () => {
  h.spotify = true
  useSleepTimer.getState().start(1)
  await vi.advanceTimersByTimeAsync(55_000)
  expect(h.control).toHaveBeenLastCalledWith('volume', 0.3)
  await vi.advanceTimersByTimeAsync(5_000)
  expect(h.control).toHaveBeenCalledWith('pause')
  expect(h.control).toHaveBeenLastCalledWith('volume', 0.6)
  expect(h.pause).not.toHaveBeenCalled()
})
