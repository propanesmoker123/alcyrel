import { openRelayGroup } from '../lib/relayBus'
import { serverNow } from '../lib/serverTime'
import type { PairLink } from './pairing'
import { MAX_LISTENERS, type Message } from './protocol'
import { RateLimit } from './rules'
import { RELAYS, type Transport, type TransportEvents } from './transport'

/** Each friendship has its own channel. No room password or VK account ID goes over the wire. */
type Links = ReadonlyMap<number, PairLink>
export interface Preview { artist: string; title: string; playing: boolean }
export interface FriendRoom extends Preview { room: string; full: boolean }
export interface Visit { friend: number; room: string }

const channels = (links: Links) => new Map([...links.values()].map(l => [l.topic, l.key]))
const nonce = () => crypto.randomUUID()
const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id)
const fresh = (data: unknown): data is Record<string, unknown> & { at: number } => {
  if (!data || typeof data !== 'object') return false
  const { v, at } = data as Record<string, unknown>
  return v === 1 && typeof at === 'number' && Math.abs(serverNow() - at) <= 30_000
}

type UpdateRooms = (rooms: Map<number, FriendRoom>) => void
interface Discovery {
  rooms: Map<number, FriendRoom>
  listeners: Set<UpdateRooms>
  close(): void
}
const activeLists = new Map<string, Discovery>()

/** When the friends page and the player panel are both open, share one subscription. */
export function watchFriends(links: Links, update: UpdateRooms) {
  const key = [...links].map(([id, link]) => id + ':' + link.topic).sort().join(',')
  let list = activeLists.get(key)
  if (!list) {
    const listeners = new Set<UpdateRooms>()
    const close = discoverFriends(links, rooms => {
      list!.rooms = rooms
      for (const notify of listeners) notify(rooms)
    })
    list = { rooms: new Map(), listeners, close }
    activeLists.set(key, list)
  }
  list.listeners.add(update)
  update(list.rooms)
  return () => {
    list.listeners.delete(update)
    if (!list.listeners.size) {
      list.close()
      activeLists.delete(key)
    }
  }
}

/** Query only while a list is visible. A reply is bound to the latest query on that channel. */
export function discoverFriends(links: Links, update: (rooms: Map<number, FriendRoom>) => void) {
  const ids = new Map([...links].map(([id, link]) => [link.topic, id]))
  const requests = new Map<string, string>()
  const found = new Map<number, FriendRoom>()
  const expires = new Map<number, number>()
  let last = -Infinity
  let first = true
  const refresh = () => {
    // The first socket may open well before the first relay reachable by both clients.
    if (!bus.up() || Date.now() - last < (first ? 2000 : 9000)) return
    if (last !== -Infinity) first = false
    last = Date.now()
    for (const topic of ids.keys()) {
      const request = nonce()
      requests.set(topic, request)
      void bus.publish(topic, { v: 1, kind: 'ask', at: serverNow(), request }).catch(() => {})
    }
  }
  const bus = openRelayGroup({
    relays: RELAYS, channels: channels(links), onOpen: refresh,
    onData(topic, d) {
      const id = ids.get(topic)
      if (!id || !fresh(d) || !validId(d.room)) return
      if (d.kind === 'closed' && found.get(id)?.room === d.room) {
        requests.delete(topic)
        expires.delete(id)
        found.delete(id)
        update(new Map(found))
        return
      }
      if (d.kind !== 'preview' || !validId(d.request) || requests.get(topic) !== d.request) return
      if (typeof d.title !== 'string' || typeof d.artist !== 'string' || typeof d.playing !== 'boolean' || typeof d.full !== 'boolean') return
      found.set(id, { room: d.room, title: d.title.slice(0, 200), artist: d.artist.slice(0, 200), playing: d.playing, full: d.full })
      expires.set(id, Date.now() + 21_000)
      update(new Map(found))
    },
  })
  const timer = setInterval(() => {
    refresh()
    for (const [id, until] of expires) {
      if (Date.now() < until) continue
      expires.delete(id)
      found.delete(id)
      update(new Map(found))
    }
  }, 1000)
  return () => { clearInterval(timer); bus.close() }
}

/** Join and sync through the confirmed pair itself. Listeners never share a channel. */
export function openFriendRoom(
  links: Links,
  preview: () => Preview,
  ev: TransportEvents,
  visit?: Visit,
  isFull?: () => boolean,
): Transport {
  const target = visit && links.get(visit.friend)
  if (!links.size || (visit && !target)) throw new Error('Missing friend link')
  const room = visit?.room ?? nonce()
  const attempt = nonce()
  const peers = new Map<string, { attempt: string; seen: number; joinedAt: number }>()
  const watchers = new Map<string, { request: string; until: number }>()
  const denied = new Set<string>()
  const limit = new RateLimit(25)
  let closed = false
  let lastJoin = 0
  let lastPreview = ''
  let queue = Promise.resolve()
  const roomFull = () => (isFull ? isFull() : peers.size >= MAX_LISTENERS)
  const send = (topic: string, kind: string, fields: Record<string, unknown> = {}) => {
    const packet = { v: 1, kind, room, at: serverNow(), ...fields }
    queue = queue.then(() => bus.publish(topic, packet)).catch(() => {})
  }
  const show = (topic: string, request: string) => {
    const { artist, title, playing } = preview()
    send(topic, 'preview', { request, artist: artist.slice(0, 200), title: title.slice(0, 200), playing, full: roomFull() })
  }
  const join = () => {
    if (!target || !bus.up() || Date.now() - lastJoin < (peers.size ? 8000 : 2500)) return
    lastJoin = Date.now()
    send(target.topic, 'join', { attempt })
  }
  const drop = (topic: string) => {
    if (peers.delete(topic)) ev.onPeerLeave(topic)
  }
  const bus = openRelayGroup({
    relays: RELAYS, channels: target ? new Map([[target.topic, target.key]]) : channels(links), onOpen: join,
    onData(topic, d) {
      if (closed || denied.has(topic) || !fresh(d) || !limit.hit(topic, Date.now())) return
      if (!target && d.kind === 'ask' && validId(d.request)) {
        watchers.set(topic, { request: d.request, until: Date.now() + 15_000 })
        show(topic, d.request)
        return
      }
      if (d.room !== room) return
      const peer = peers.get(topic)
      if (target && d.kind === 'closed') {
        if (peer) ev.onMessage({ v: 1, type: 'bye' }, topic)
        return
      }
      if (!validId(d.attempt)) return
      if (target) {
        if (d.attempt !== attempt) return
        if (d.kind === 'full') return ev.onError('full')
        if (d.kind === 'accepted') {
          if (!peer && ev.admit(topic, { role: 'host', full: false }) !== 'accept') return
          peers.set(topic, { attempt, seen: Date.now(), joinedAt: d.at })
          if (!peer) ev.onPeerJoin(topic)
          return
        }
      } else if (d.kind === 'join') {
        if (peer && d.at <= peer.joinedAt) return
        if (peer && peer.attempt !== d.attempt) drop(topic)
        if (!peers.has(topic)) {
          const decision = ev.admit(topic, { role: 'listener', full: false })
          if (decision === 'full') return send(topic, 'full', { attempt: d.attempt })
          if (decision !== 'accept') return
          ev.onPeerJoin(topic)
        }
        peers.set(topic, { attempt: d.attempt, seen: Date.now(), joinedAt: d.at })
        send(topic, 'accepted', { attempt: d.attempt })
        return
      }
      if (!peer || d.attempt !== peer.attempt || d.kind !== (target ? 'host' : 'listener')) return
      peer.seen = Date.now()
      if (typeof d.msg === 'object' && d.msg && 'type' in d.msg && d.msg.type === 'bye' && !target) {
        drop(topic)
        return
      }
      ev.onMessage(d.msg, topic)
    },
  })
  const timer = setInterval(() => {
    join()
    for (const [topic, peer] of peers) if (Date.now() - peer.seen > 24_000) drop(topic)
    if (target || !watchers.size) return
    const now = JSON.stringify([preview(), roomFull()])
    for (const [topic, w] of watchers) {
      if (Date.now() > w.until) watchers.delete(topic)
      else if (now !== lastPreview) show(topic, w.request)
    }
    lastPreview = now
  }, 1000)
  return {
    send(msg: Message, to?: string) {
      if (closed) return
      for (const [topic, peer] of peers) {
        if (!to || topic === to) send(topic, target ? 'listener' : 'host', { attempt: peer.attempt, msg })
      }
    },
    kick(topic) {
      denied.add(topic)
      watchers.delete(topic)
      send(topic, 'closed')
      drop(topic)
    },
    relaysUp: async () => bus.up(),
    leave() {
      if (closed) return
      closed = true
      clearInterval(timer)
      if (!target) for (const topic of new Set([...watchers.keys(), ...peers.keys()])) send(topic, 'closed')
      void queue.finally(() => bus.close())
    },
  }
}
