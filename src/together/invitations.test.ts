import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { openRelayBus } from '../lib/relayBus'
import { FakeSocket } from '../test/fakeRelay'
import { inboxAddress, listenInvitations, senderAlias, type Incoming } from './invitations'
import { startPairing } from './pairing'
import { RELAYS } from './transport'

const me = 1448877123
const person = { id: 1445588321, name: 'Мария Тестовая', canSeeAudio: true }
const resources: { close(): void }[] = []
function keep<T extends { close(): void }>(item: T) {
  resources.push(item)
  return item
}
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const until = (fn: () => boolean) => vi.waitFor(() => expect(fn()).toBe(true), { interval: 20, timeout: 3500 })
const events = () => ({ onCompare: vi.fn(), onLinked: vi.fn(), onError: vi.fn() })

async function setup() {
  const friends = vi.fn(async () => [person])
  const show = vi.fn<(value: Incoming | null) => void>()
  const inbox = keep(listenInvitations(me, friends, show))
  await until(() => FakeSocket.frames.some(({ frame }) => frame[0] === 'REQ'))
  return { friends, show, inbox }
}

beforeEach(() => {
  vi.stubGlobal('WebSocket', FakeSocket)
  FakeSocket.hub.clear()
  FakeSocket.frames = []
})
afterEach(() => {
  for (const resource of resources.splice(0)) resource.close()
  vi.unstubAllGlobals()
})

test('one choice delivers an invitation, accepting pins the sender and produces matching digits without a return invite', async () => {
  const { show, inbox } = await setup()
  const otherInbox = vi.fn()
  keep(listenInvitations(person.id, async () => [{ ...person, id: me }], otherInbox))
  const first = events()
  const second = events()
  const sender = keep(startPairing(person.id, me, first))
  await until(() => show.mock.calls.length > 0)
  const invitation = show.mock.calls[0][0]!
  expect(invitation.friend).toEqual(person)
  expect(inbox.current(invitation)).toBe(true)
  expect(first.onCompare).not.toHaveBeenCalled()
  expect(first.onLinked).not.toHaveBeenCalled()
  expect(JSON.stringify(FakeSocket.frames)).not.toContain(person.name)
  inbox.dismiss()
  const receiver = keep(startPairing(me, person.id, second, invitation))
  await until(() => first.onCompare.mock.calls.length === 1 && second.onCompare.mock.calls.length === 1)
  expect(first.onCompare.mock.calls).toEqual(second.onCompare.mock.calls)
  expect(otherInbox).not.toHaveBeenCalled()
  receiver.confirm()
  await pause(80)
  expect(first.onLinked).not.toHaveBeenCalled()
  expect(second.onLinked).not.toHaveBeenCalled()
  sender.confirm()
  await until(() => first.onLinked.mock.calls.length === 1 && second.onLinked.mock.calls.length === 1)
  expect(first.onLinked.mock.calls[0][0].topic).toBe(second.onLinked.mock.calls[0][0].topic)
})

test('sender cancellation clears the prompt, a previous invite cannot pair a new session', async () => {
  const { inbox, show } = await setup()
  const sender = keep(startPairing(person.id, me, events()))
  await until(() => show.mock.calls.length === 1)
  const stale = show.mock.calls[0][0]!
  sender.close()
  await until(() => show.mock.calls.length === 2)
  expect(show).toHaveBeenLastCalledWith(null)
  expect(inbox.current(stale)).toBe(false)
  const receiver = events()
  keep(startPairing(me, person.id, receiver, stale))
  keep(startPairing(person.id, me, events()))
  await pause(350)
  expect(receiver.onCompare).not.toHaveBeenCalled()
  expect(receiver.onLinked).not.toHaveBeenCalled()
})

test('rejects unknown senders and stale messages and does not reopen a dismissed request', async () => {
  const { show, inbox, friends } = await setup()
  const bus = keep(openRelayBus({ ...await inboxAddress(me), relays: RELAYS, onData: vi.fn() }))
  await until(() => bus.up())
  const now = Date.now()
  const hint = { v: 1, type: 'invite', from: await senderAlias(person.id, me), request: 'a'.repeat(64), sent: now, until: now + 60_000 }
  await bus.publish({ ...hint, sent: now - 60_000 })
  await bus.publish({ ...hint, until: now + 600_000 })
  await bus.publish({ ...hint, until: now - 5 })
  await bus.publish({ ...hint, request: 'invalid' })
  await pause(90)
  expect(friends).not.toHaveBeenCalled()
  await bus.publish({ ...hint, from: await senderAlias(57, me) })
  await until(() => friends.mock.calls.length > 0)
  expect(show).not.toHaveBeenCalled()
  await bus.publish(hint)
  await until(() => show.mock.calls.length > 0)
  await bus.publish(hint)
  await pause(70)
  expect(show).toHaveBeenCalledOnce()
  inbox.dismiss()
  await bus.publish({ ...hint, sent: Date.now() })
  await pause(90)
  expect(show).toHaveBeenCalledTimes(2)
  expect(show).toHaveBeenLastCalledWith(null)
  expect(friends).toHaveBeenCalledOnce()
})

test('a late friend lookup after logout never notifies', async () => {
  const { show, inbox, friends } = await setup()
  let finish!: (value: typeof person[]) => void
  friends.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  keep(startPairing(person.id, me, events()))
  await until(() => friends.mock.calls.length > 0)
  inbox.close()
  finish([person])
  await pause(100)
  expect(show).not.toHaveBeenCalled()
})

test('refreshFriends invalidates cached friend list so a newly unlinked friend can invite immediately', async () => {
  let eligible = false
  const friends = vi.fn(async () => (eligible ? [person] : []))
  const show = vi.fn<(value: Incoming | null) => void>()
  const inbox = keep(listenInvitations(me, friends, show))
  await until(() => FakeSocket.frames.some(({ frame }) => frame[0] === 'REQ'))
  const bus = keep(openRelayBus({ ...await inboxAddress(me), relays: RELAYS, onData: vi.fn() }))
  await until(() => bus.up())
  const now = Date.now()
  const alias = await senderAlias(person.id, me)
  await bus.publish({ v: 1, type: 'invite', from: alias, request: 'c'.repeat(64), sent: now, until: now + 60_000 })
  await until(() => friends.mock.calls.length === 1)
  expect(show).not.toHaveBeenCalled()

  // Simulate deleting the stale link in LinkFriends -> refreshFriends() clears the 60s lookup cache.
  eligible = true
  inbox.refreshFriends()
  await bus.publish({ v: 1, type: 'invite', from: alias, request: 'd'.repeat(64), sent: Date.now(), until: Date.now() + 60_000 })
  await until(() => show.mock.calls.length === 1)
  expect(friends).toHaveBeenCalledTimes(2)
  expect(show.mock.calls[0][0]?.friend).toEqual(person)
})
