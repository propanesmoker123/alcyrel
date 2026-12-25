import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { FakeSocket } from '../test/fakeRelay'
import { discoverFriends, openFriendRoom, watchFriends, type FriendRoom, type Preview, type Visit } from './friendRooms'
import type { PairLink } from './pairing'
import type { Message } from './protocol'
import { roomKey } from './seal'
import type { TransportEvents } from './transport'

const stop: (() => void)[] = []
const song: Preview = { artist: 'Север', title: 'Город', playing: true }
const check = (assertion: () => void | Promise<void>) => vi.waitFor(assertion, { timeout: 3000, interval: 25 })
const link = async (topic: string): Promise<PairLink> => ({ topic, key: await roomKey(topic) })

beforeEach(() => {
  vi.stubGlobal('WebSocket', FakeSocket)
  FakeSocket.frames = []
})

afterEach(async () => {
  for (const close of stop.splice(0)) close()
  vi.unstubAllGlobals()
  await check(() => expect([...FakeSocket.hub.values()].every(sockets => !sockets.size)).toBe(true))
  FakeSocket.hub.clear()
})

function open(links: Map<number, PairLink>, visit?: Visit, admit: TransportEvents['admit'] = () => 'accept') {
  const events = { admit, onPeerJoin: vi.fn(), onPeerLeave: vi.fn(), onMessage: vi.fn(), onError: vi.fn() }
  const preview = { ...song }
  const transport = openFriendRoom(links, () => preview, events, visit)
  stop.push(() => transport.leave())
  return { ...events, ...transport, preview }
}

function watch(links: Map<number, PairLink>) {
  let rooms = new Map<number, FriendRoom>()
  stop.push(discoverFriends(links, next => { rooms = next }))
  return () => rooms.get(1)
}

describe('shared listening over confirmed friend channels', () => {
  test('the friends page and the panel share one discovery connection until both close', async () => {
    const pair = await link('shared-list')
    const host = open(new Map([[2, pair]]))
    await check(async () => expect(await host.relaysUp()).toBe(true))
    const links = new Map([[1, pair]])
    const page = vi.fn()
    const panel = vi.fn()
    const hidePage = watchFriends(links, page)
    stop.push(hidePage)
    await check(() => expect(page.mock.lastCall?.[0].get(1)).toMatchObject(song))
    const hidePanel = watchFriends(new Map(links), panel)
    stop.push(hidePanel)
    expect(panel.mock.lastCall?.[0].get(1)).toMatchObject(song)
    hidePage()
    host.leave()
    await check(() => expect(panel.mock.lastCall?.[0].size).toBe(0))
    expect(page.mock.lastCall?.[0].get(1)).toMatchObject(song)
  })

  test('a friend sees the current song, joins by button, receives playback state and sees the host close', async () => {
    const pair = await link('one-and-two')
    const host = open(new Map([[2, pair]]))
    await check(async () => expect(await host.relaysUp()).toBe(true))
    const links = new Map([[1, pair]])
    const room = watch(links)
    await check(() => expect(room()).toEqual({ ...song, room: expect.any(String), full: false }))
    const visit = { friend: 1, room: room()!.room }
    host.preview.playing = false
    await check(() => expect(room()?.playing).toBe(false))
    expect(host.onPeerJoin).not.toHaveBeenCalled()

    const friend = open(links, visit)
    await check(() => expect(friend.onPeerJoin).toHaveBeenCalledWith(pair.topic))
    expect(host.onPeerJoin).toHaveBeenCalledExactlyOnceWith(pair.topic)
    const hello: Message = { v: 1, type: 'hello', name: 'Друг' }
    friend.send(hello)
    await check(() => expect(host.onMessage).toHaveBeenCalledWith(hello, pair.topic))
    const state: Message = {
      v: 1, type: 'state', seq: 1, at: Date.now(), position: 56, playing: false,
      track: { owner: 42, id: 8, duration: 180, artist: song.artist, title: song.title },
    }
    host.send(state)
    await check(() => expect(friend.onMessage).toHaveBeenCalledWith(state, pair.topic))
    expect(JSON.stringify(FakeSocket.frames)).not.toContain(song.title)

    host.leave()
    await check(() => expect(friend.onMessage).toHaveBeenCalledWith({ v: 1, type: 'bye' }, pair.topic))
    await check(() => expect(room()).toBeUndefined())
  })

  test('a full room declines the visit and an unrelated pairing sees no preview or response', async () => {
    const pair = await link('one-and-two')
    const host = open(new Map([[2, pair]]), undefined, () => 'full')
    await check(async () => expect(await host.relaysUp()).toBe(true))
    const wrong = new Map([[1, { topic: pair.topic, key: await roomKey('other pairing') }]])
    const invisible = watch(wrong)
    const links = new Map([[1, pair]])
    const room = watch(links)
    await check(() => expect(room()).toBeDefined())
    const visit = { friend: 1, room: room()!.room }
    const outsider = open(wrong, visit)
    const friend = open(links, visit)
    await check(() => expect(friend.onError).toHaveBeenCalledWith('full'))
    expect(host.onPeerJoin).not.toHaveBeenCalled()
    expect(friend.onPeerJoin).not.toHaveBeenCalled()
    expect(invisible()).toBeUndefined()
    expect(outsider.onError).not.toHaveBeenCalled()
    expect(outsider.onPeerJoin).not.toHaveBeenCalled()
  })

  test('targeted messages reach just one friend and a listener can leave without closing the room', async () => {
    const a = await link('pair-a')
    const b = await link('pair-b')
    const host = open(new Map([[2, a], [3, b]]))
    await check(async () => expect(await host.relaysUp()).toBe(true))
    const room = watch(new Map([[1, a]]))
    await check(() => expect(room()).toBeDefined())
    const visit = { friend: 1, room: room()!.room }
    const first = open(new Map([[1, a]]), visit)
    const second = open(new Map([[1, b]]), visit)
    await check(() => expect(first.onPeerJoin).toHaveBeenCalledWith(a.topic))
    await check(() => expect(second.onPeerJoin).toHaveBeenCalledWith(b.topic))
    host.send({ v: 1, type: 'ping', t0: 123 }, a.topic)
    await check(() => expect(first.onMessage).toHaveBeenCalledWith({ v: 1, type: 'ping', t0: 123 }, a.topic))
    first.send({ v: 1, type: 'bye' })
    first.leave()
    await check(() => expect(host.onPeerLeave).toHaveBeenCalledExactlyOnceWith(a.topic))
    host.send({ v: 1, type: 'ping', t0: 456 })
    await check(() => expect(second.onMessage).toHaveBeenCalledExactlyOnceWith({ v: 1, type: 'ping', t0: 456 }, b.topic))
  })

  test('a network interruption expires stale previews and disconnects both sides without a goodbye', async () => {
    const pair = await link('one-and-two')
    const host = open(new Map([[2, pair]]))
    await check(async () => expect(await host.relaysUp()).toBe(true))
    const links = new Map([[1, pair]])
    const room = watch(links)
    await check(() => expect(room()).toBeDefined())
    const friend = open(links, { friend: 1, room: room()!.room })
    await check(() => expect(friend.onPeerJoin).toHaveBeenCalledWith(pair.topic))

    FakeSocket.muted = true
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000)
    try {
      await check(() => expect(room()).toBeUndefined())
      await check(() => expect(host.onPeerLeave).toHaveBeenCalledExactlyOnceWith(pair.topic))
      await check(() => expect(friend.onPeerLeave).toHaveBeenCalledExactlyOnceWith(pair.topic))
    } finally {
      clock.mockRestore()
      FakeSocket.muted = false
    }
  })

  test('no room can be created or visited without a matching saved link', async () => {
    const other = await link('other')
    expect(() => open(new Map())).toThrow()
    expect(() => open(new Map([[2, other]]), { friend: 1, room: crypto.randomUUID() })).toThrow()
    expect(FakeSocket.frames).toHaveLength(0)
  })
})
