import { schnorr } from '@noble/secp256k1'
import { seal, signedEvent, unseal, type EventKeys } from '../together/seal'
import { serverNow } from './serverTime'

/**
 * Sealed, signed ephemeral events for shared listening and device control. A single set of
 * relay connections can carry several topics, each with its own key and replay history.
 */

/** Ephemeral kind (20000–29999): relays pass such events on and do not keep them. */
export const KIND = 25050

const OPEN = 1
const MAX_CONTENT = 16 * 1024
const SEEN_LIMIT = 600

interface RelayOptions {
  relays: string[]
  WebSocketImpl?: typeof WebSocket
  /** A relay connected and was asked for the topics. */
  onOpen?(): void
}

export interface RelayBusOptions extends RelayOptions {
  /** The tag events go out and are asked for under. */
  topic: string
  key: CryptoKey
  /** Every message that opened with `key`, once. */
  onData(data: unknown): void
}

export interface RelayGroupOptions extends RelayOptions {
  /** Each pairing has a unique private topic and a separate encryption key. */
  channels: ReadonlyMap<string, CryptoKey>
  /** Outgoing invitations share sockets without subscribing to another account's inbox. */
  publishOnly?: ReadonlyMap<string, CryptoKey>
  onData(topic: string, data: unknown): void
}

export interface RelayBus {
  publish(data: unknown): Promise<void>
  /** Whether any relay is connected (to tell «no internet» from «nobody there»). */
  up(): boolean
  close(): void
}

export interface RelayGroup extends Omit<RelayBus, 'publish'> {
  publish(topic: string, data: unknown): Promise<void>
}

interface Channel {
  key: CryptoKey
  signer?: EventKeys
  seen: Set<string>
}

const randomHex = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('')

export function openRelayBus(o: RelayBusOptions): RelayBus {
  const group = openChannels({
    ...o,
    channels: new Map([[o.topic, o.key]]),
    onData: (_, data) => o.onData(data),
  }, o.topic)
  return { ...group, publish: (data) => group.publish(o.topic, data) }
}

export function openRelayGroup(o: RelayGroupOptions): RelayGroup {
  return openChannels(o)
}

/** The original single-topic transport also accepts relays that omit tags. */
function openChannels(o: RelayGroupOptions, singleTopic?: string): RelayGroup {
  const WebSocketImpl = o.WebSocketImpl ?? globalThis.WebSocket
  const channels = new Map<string, Channel>()
  for (const [topic, key] of o.channels) channels.set(topic, { key, seen: new Set() })
  const subId = `n${randomHex(4)}`
  const sockets = new Set<WebSocket>()
  const timers = new Set<ReturnType<typeof setTimeout>>()
  let closed = false

  const schedule = (fn: () => void, ms: number) => {
    if (closed) return
    const id = setTimeout(() => {
      timers.delete(id)
      if (!closed) fn()
    }, ms)
    timers.add(id)
  }

  const safeSend = (ws: WebSocket, frame: string) => {
    try {
      if (ws.readyState === OPEN) ws.send(frame)
    } catch {
      /* broken socket: remaining relays still receive the frame */
    }
  }

  // Only live events (`limit: 0`), and no `since`: relays hold live events to it too, so a clock a
  // little ahead of another device's would stop hearing that device while still being heard by it.
  // Freshness is the envelope's job, with its wide window.
  const subscription = JSON.stringify(['REQ', subId, { kinds: [KIND], '#x': [...channels.keys()], limit: 0 }])
  const outbound = new Map<string, Channel>()
  for (const [topic, key] of o.publishOnly ?? []) outbound.set(topic, { key, seen: new Set() })
  const subscribe = (ws: WebSocket) => safeSend(ws, subscription)

  const connect = (url: string, attempt = 0) => {
    if (closed) return
    let ws: WebSocket
    try {
      ws = new WebSocketImpl(url)
    } catch {
      return void schedule(() => connect(url, attempt + 1), Math.min(30_000, 2000 * 2 ** attempt))
    }
    sockets.add(ws)
    ws.addEventListener('open', () => {
      if (closed) {
        try { ws.close() } catch {}
        sockets.delete(ws)
        return
      }
      attempt = 0
      subscribe(ws)
      o.onOpen?.()
    })
    ws.addEventListener('message', (e) => void onFrame(String((e as MessageEvent).data)))
    ws.addEventListener('close', () => {
      sockets.delete(ws)
      if (!closed) schedule(() => connect(url, attempt + 1), Math.min(30_000, 2000 * 2 ** attempt))
    })
    ws.addEventListener('error', () => {})
  }

  const onFrame = async (raw: string) => {
    if (closed) return
    let frame: unknown
    try {
      frame = JSON.parse(raw)
    } catch {
      return
    }
    if (!Array.isArray(frame)) return
    if (frame[0] === 'CLOSED' && frame[1] === subId) {
      // The relay dropped our subscription (limits, restarts): ask again a bit later
      return void schedule(() => {
        for (const ws of sockets) if (ws.readyState === OPEN) subscribe(ws)
      }, 5000)
    }
    if (frame[0] !== 'EVENT' || frame[1] !== subId) return
    const event = frame[2] as { content?: unknown; tags?: unknown } | undefined
    const content = event?.content
    if (typeof content !== 'string' || content.length > MAX_CONTENT) return
    const tags = event?.tags
    const tag = Array.isArray(tags) && tags.length === 1 ? tags[0] : null
    const topic = singleTopic ?? (Array.isArray(tag) && tag[0] === 'x' ? tag[1] : undefined)
    if (typeof topic !== 'string') return
    const channel = channels.get(topic)
    if (!channel) return
    const { key, seen } = channel
    // The same sealed message comes from every relay, and could be re-posted: one look only.
    // Record the nonce ONLY after AES-GCM authentication succeeds so forged frames cannot poison `seen`.
    const nonce = content.slice(0, 16)
    if (seen.has(nonce)) return
    const data = await unseal(key, content)
    if (closed || data === null) return
    if (seen.has(nonce)) return
    seen.add(nonce)
    if (seen.size > SEEN_LIMIT) seen.delete(seen.values().next().value!)
    o.onData(topic, data)
  }

  if (channels.size) for (const url of o.relays) connect(url)

  return {
    publish: async (topic, data) => {
      const channel = channels.get(topic) ?? outbound.get(topic)
      if (closed || !channel) return
      // Avoid publishing one public signing identity across all a user's friends.
      channel.signer ??= schnorr.keygen()
      const event = await signedEvent(channel.signer, KIND, topic, await seal(channel.key, data), Math.floor(serverNow() / 1000))
      if (closed) return
      const frame = JSON.stringify(['EVENT', event])
      for (const ws of sockets) safeSend(ws, frame)
    },
    up: () => [...sockets].some((ws) => ws.readyState === OPEN),
    close: () => {
      closed = true
      channels.clear()
      outbound.clear()
      for (const t of timers) clearTimeout(t)
      timers.clear()
      for (const ws of sockets) {
        try { ws.close() } catch {}
      }
      sockets.clear()
    },
  }
}
