import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Friend, ServiceId } from '../vk/models'
import { friendsTransport, verifiedFriends } from './friendAccess'
import type { PairLink } from './pairing'
import type { Transport, TransportEvents } from './transport'

const h = vi.hoisted(() => ({
  session: { phase: 'ready', user: { id: 1 } },
  subscriptions: new Set<() => void>(),
  player: {
    current: null as null | { service?: ServiceId; title: string; artist: string; id: number; accessKey: string; url: string },
    isPlaying: false,
  },
  getMeId: vi.fn<() => number>(),
  getMe: vi.fn<() => Promise<{ id: number }>>(),
  getFriends: vi.fn<() => Promise<Friend[]>>(),
  loadLinks: vi.fn<typeof import('./links').loadLinks>(),
  openFriendRoom: vi.fn<typeof import('./friendRooms').openFriendRoom>(),
  leave: vi.fn(),
}))

vi.mock('../app/session', () => ({
  useSession: {
    getState: () => h.session,
    subscribe(fn: () => void) {
      h.subscriptions.add(fn)
      return () => h.subscriptions.delete(fn)
    },
  },
}))
vi.mock('../player/store', () => ({ usePlayer: { getState: () => h.player } }))
vi.mock('../vk/api', () => ({ getMeId: h.getMeId, getMe: h.getMe, getFriends: h.getFriends }))
vi.mock('./links', () => ({ loadLinks: h.loadLinks }))
vi.mock('./friendRooms', () => ({ openFriendRoom: h.openFriendRoom }))

const friends = (...ids: number[]): Friend[] => ids.map(id => ({ id, name: `Friend ${id}`, canSeeAudio: true }))
const link = (id: number): PairLink => ({ topic: String(id).repeat(64), key: {} as CryptoKey })
const stored = (...ids: number[]) => new Map(ids.map(id => [id, link(id)]))
const events = (): TransportEvents => ({
  admit: () => 'accept', onMessage: vi.fn(), onPeerJoin: vi.fn(), onPeerLeave: vi.fn(), onError: vi.fn(),
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  h.session = { phase: 'ready', user: { id: 1 } }
  h.player = { current: null, isPlaying: false }
  h.getMeId.mockReturnValue(1)
  h.getMe.mockResolvedValue({ id: 1 })
  h.getFriends.mockResolvedValue(friends(2, 3, 4))
  h.loadLinks.mockImplementation(async () => stored(2, 3, 5))
  h.openFriendRoom.mockReturnValue({ send: vi.fn(), relaysUp: async () => true, kick: vi.fn(), leave: h.leave })
})

afterEach(() => {
  h.subscriptions.clear()
  vi.useRealTimers()
})

describe('friend room access', () => {
  test('a host advertises only to confirmed devices of current VK friends', async () => {
    const room = await friendsTransport(1)(events(), () => true)
    expect(h.loadLinks).toHaveBeenCalledWith(1)
    expect(h.openFriendRoom.mock.calls[0][0]).toEqual(stored(2, 3))
    room.leave()
  })

  test('a listener opens only the selected friend’s channel', async () => {
    const visit = { friend: 3, room: 'selected-room' }
    const room = await friendsTransport(1, visit)(events(), () => true)
    expect(h.openFriendRoom.mock.calls[0][0]).toEqual(stored(3))
    expect(h.openFriendRoom.mock.calls[0][3]).toEqual(visit)
    room.leave()
  })

  test.each([4, 5])('denies a missing link or former friend (%i) before connecting', async friend => {
    await expect(friendsTransport(1, { friend, room: 'room' })(events(), () => true)).rejects.toThrow()
    expect(h.openFriendRoom).not.toHaveBeenCalled()
  })

  test('a stored profile alone cannot authorize an account', async () => {
    h.getMe.mockResolvedValueOnce({ id: 99 })
    await expect(verifiedFriends(1)).rejects.toThrow()
    h.getMeId.mockReturnValue(99)
    await expect(verifiedFriends(1)).rejects.toThrow()
    expect(h.getFriends).not.toHaveBeenCalled()
  })

  test('a late friend list is ignored after an account switch', async () => {
    h.getFriends.mockImplementationOnce(async () => {
      h.session.user.id = 99
      return friends(2)
    })
    await expect(friendsTransport(1)(events(), () => true)).rejects.toThrow()
    expect(h.openFriendRoom).not.toHaveBeenCalled()
  })

  test('cancelling while verification is pending leaves no subscriptions or transport', async () => {
    let active = true
    const pending = friendsTransport(1)(events(), () => active)
    active = false
    await expect(pending).rejects.toThrow()
    expect(h.openFriendRoom).not.toHaveBeenCalled()
    expect(h.subscriptions.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('a preview follows VK, SoundCloud, YouTube, and Spotify playback while excluding local files, stream URLs, keys, and IDs', async () => {
    const room = await friendsTransport(1)(events(), () => true)
    const preview = h.openFriendRoom.mock.calls[0][1]
    const empty = { artist: '', title: '', playing: false }
    expect(preview()).toEqual(empty)
    const track = { artist: 'А', title: 'Б', url: 'https://example.invalid/track', id: 45, accessKey: 'private' }
    h.player.current = track
    expect(preview()).toEqual({ artist: 'А', title: 'Б', playing: false })
    h.player.isPlaying = true
    for (const service of ['vk', 'sc', 'youtube', 'spotify'] as const) {
      h.player.current = { ...track, service }
      expect(preview()).toEqual({ artist: 'А', title: 'Б', playing: true })
    }
    h.player.current = { ...track, service: 'vk', localPath: 'C:\\Music\\song.mp3' } as never
    expect(preview()).toEqual(empty)
    room.leave()
  })
})

describe('ongoing VK friendship checks', () => {
  // The session tears down the transport synchronously on an access error.
  async function connect() {
    let active = true
    let room: Transport
    const leave = () => { active = false; room.leave() }
    const onError = vi.fn(leave)
    room = await friendsTransport(1)({ ...events(), onError }, () => active)
    return { leave, onError }
  }

  test.each(['lost friend', 'forgotten device', 'replaced device', 'VK unavailable'])('revokes access on %s', async reason => {
    const { onError } = await connect()
    if (reason === 'lost friend') h.getFriends.mockResolvedValue(friends(3))
    if (reason === 'forgotten device') h.loadLinks.mockResolvedValue(stored(3))
    if (reason === 'replaced device') h.loadLinks.mockResolvedValue(stored(2, 3).set(2, link(9)))
    if (reason === 'VK unavailable') h.getFriends.mockRejectedValue(new Error('offline'))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(onError).toHaveBeenCalledOnce()
    expect(h.leave).toHaveBeenCalledOnce()
    expect(h.subscriptions.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('healthy checks renew the deadline without adding devices to the existing room', async () => {
    const { onError, leave } = await connect()
    h.loadLinks.mockImplementation(async () => stored(2, 3, 4))
    await vi.advanceTimersByTimeAsync(155_000)
    expect(h.getFriends).toHaveBeenCalledTimes(3)
    expect(h.openFriendRoom).toHaveBeenCalledOnce()
    expect(h.openFriendRoom.mock.calls[0][0]).toEqual(stored(2, 3))
    expect(onError).not.toHaveBeenCalled()
    leave()
  })

  test('a hanging check does not extend the last verified access', async () => {
    const { onError } = await connect()
    h.getFriends.mockReturnValue(new Promise(() => {}))
    await vi.advanceTimersByTimeAsync(74_999)
    expect(onError).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(onError).toHaveBeenCalledOnce()
    expect(h.leave).toHaveBeenCalledOnce()
  })

  test('signing out closes the room immediately without waiting for the next poll', async () => {
    const { onError } = await connect()
    h.session.phase = 'none'
    for (const notify of h.subscriptions) notify()
    expect(onError).toHaveBeenCalledOnce()
    expect(h.leave).toHaveBeenCalledOnce()
    expect(h.subscriptions.size).toBe(0)
  })

  test('leaving during a recheck discards its eventual result and clears the deadline', async () => {
    const { onError, leave } = await connect()
    let complete!: (result: Friend[]) => void
    h.getFriends.mockReturnValue(new Promise(resolve => { complete = resolve }))
    await vi.advanceTimersByTimeAsync(60_000)
    leave()
    complete(friends(2, 3))
    await vi.advanceTimersByTimeAsync(120_000)
    expect(h.getFriends).toHaveBeenCalledTimes(2)
    expect(h.leave).toHaveBeenCalledOnce()
    expect(onError).not.toHaveBeenCalled()
    expect(h.subscriptions.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})
