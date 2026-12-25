import { afterEach, describe, expect, test, vi } from 'vitest'
import { FakeSocket } from '../test/fakeRelay'
import { roomKey, seal, unseal, type NostrEvent } from '../together/seal'
import { KIND, openRelayBus, openRelayGroup } from './relayBus'

const relays = ['wss://a', 'wss://b']
const live: { close(): void }[] = []
const options = { relays, WebSocketImpl: FakeSocket as never }

afterEach(() => {
  for (const bus of live.splice(0)) bus.close()
  FakeSocket.hub.clear()
  FakeSocket.frames = []
})

async function setup() {
  const first = await roomKey('first')
  const second = await roomKey('second')
  const channels = new Map([['a', first], ['b', second]])
  const onData = vi.fn()
  const onOpen = vi.fn()
  const group = openRelayGroup({ ...options, channels, onData, onOpen })
  live.push(group)
  await vi.waitFor(() => expect(onOpen).toHaveBeenCalledTimes(relays.length))
  return { group, onData, first, second }
}

describe('shared relay connections for paired friends', () => {
  test('outgoing invitations do not subscribe to the recipient inbox or pass inbound data to the sender', async () => {
    const key = await roomKey('inbox')
    const onData = vi.fn()
    const sender = openRelayGroup({ ...options, channels: new Map([['meet', key]]), publishOnly: new Map([['inbox', key]]), onData })
    const receive = vi.fn()
    const inbox = openRelayBus({ ...options, key, topic: 'inbox', onData: receive })
    live.push(sender, inbox)
    await vi.waitFor(() => expect(sender.up() && inbox.up()).toBe(true))
    await sender.publish('inbox', 'hello')
    await vi.waitFor(() => expect(receive).toHaveBeenCalledWith('hello'))
    expect(onData).not.toHaveBeenCalled()
    const topics = FakeSocket.frames.filter(x => x.frame[0] === 'REQ').map(x => (x.frame[2] as { '#x': string[] })['#x'])
    expect(topics.map(tags => tags.join()).sort()).toEqual(['inbox', 'inbox', 'meet', 'meet'])
  })

  test('one subscription per relay, separate signers and encryption, one delivery per topic', async () => {
    const { group, onData, first, second } = await setup()
    expect(group.up()).toBe(true)
    expect(FakeSocket.frames).toHaveLength(2)
    for (const { frame } of FakeSocket.frames) {
      expect(frame).toEqual(['REQ', expect.any(String), { kinds: [KIND], '#x': ['a', 'b'], limit: 0 }])
    }

    await group.publish('a', { title: 'first song' })
    await group.publish('b', { title: 'second song' })
    await group.publish('unknown', 'ignored')
    await vi.waitFor(() => expect(onData).toHaveBeenCalledTimes(2))
    expect(onData).toHaveBeenCalledWith('a', { title: 'first song' })
    expect(onData).toHaveBeenCalledWith('b', { title: 'second song' })

    const events = FakeSocket.frames.filter(({ url, frame }) => url === relays[0] && frame[0] === 'EVENT')
      .map(({ frame }) => frame[1] as NostrEvent)
    expect(events).toHaveLength(2)
    const [a, b] = events
    expect(a.pubkey).not.toEqual(b.pubkey)
    expect(await unseal(second, a.content)).toBeNull()
    expect(await unseal(first, b.content)).toBeNull()
  })

  test('rejects mismatched and ambiguous tags, without losing the authentic message or accepting replays', async () => {
    const { onData, first } = await setup()
    const socket = [...FakeSocket.hub.get(relays[0])!][0]
    const invalid = await seal(first, 'not for this tag')
    const valid = await seal(first, 'listening')
    const send = (tags: string[][], content: string) => socket.fanOut({ kind: KIND, tags, content })
    send([['x', 'b']], valid)
    send([['x', 'a'], ['x', 'b']], invalid)
    send([['d', 'a']], invalid)
    send([['x', 'a']], valid)
    send([['x', 'a']], valid)
    await vi.waitFor(() => expect(onData).toHaveBeenCalledWith('a', 'listening'))
    expect(onData).toHaveBeenCalledTimes(1)
  })

  test('a single-topic bus and a group communicate, and closing drops pending publications and sockets', async () => {
    const { group, first, onData } = await setup()
    const bus = openRelayBus({ ...options, key: first, topic: 'a', onData: vi.fn() })
    live.push(bus)
    await vi.waitFor(() => expect(bus.up()).toBe(true))
    await bus.publish('online')
    await vi.waitFor(() => expect(onData).toHaveBeenCalledWith('a', 'online'))
    bus.close()

    const sent = FakeSocket.frames.length
    const pending = group.publish('a', 'late')
    group.close()
    await pending
    await group.publish('a', 'closed')
    expect(FakeSocket.frames).toHaveLength(sent)
    expect(group.up()).toBe(false)
    for (const url of relays) expect(FakeSocket.hub.get(url)?.size).toBe(0)
  })

  test('an empty pairing list opens no connection', () => {
    const socket = vi.fn()
    const group = openRelayGroup({ ...options, WebSocketImpl: socket as never, channels: new Map(), onData: vi.fn() })
    live.push(group)
    expect(socket).not.toHaveBeenCalled()
    expect(group.up()).toBe(false)
  })
})
