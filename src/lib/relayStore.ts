import { schnorr, utils } from '@noble/secp256k1'
import { signedEvent, type EventKeys } from '../together/seal'
import { loadJSON, saveJSON } from './persist'
import { serverNow } from './serverTime'
import { invoke, isTauri } from './tauri'

/**
 * Records kept on public Nostr relays (addressable events, NIP-33): a relay keeps the latest one
 * per author and tag `d`. Unlike `relayBus`, what was published while a device was away is still
 * there when it comes back — the albums' sync rests on that. The content is opaque here: sealing
 * belongs to the caller.
 */

/** Application data, addressable: relays keep the latest per author and `d`. */
export const STORED_KIND = 30078

const OPEN = 1
const MAX_CONTENT = 64 * 1024
const SEEN_LIMIT = 4000
/** Tags per REQ: relays limit filter sizes. */
const CHUNK = 100
/** Events published but not yet acknowledged by any relay: sent again on every (re)connect. */
const MAX_PENDING = 400

export interface StoredRecord {
  d: string
  /** hex public key of the device that published it */
  author: string
  createdAt: number
  content: string
}

export interface RelayStore {
  /** The tags to read: what is kept now, then what comes live. Replaces the previous set. */
  watch(tags: string[]): void
  publish(d: string, content: string): Promise<void>
  up(): boolean
  close(): void
}

const randomHex = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('')
const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')

export function openRelayStore(o: { relays: string[]; lazy?: boolean; WebSocketImpl?: typeof WebSocket; keys: EventKeys; onRecord(r: StoredRecord): unknown }): RelayStore {
  const WebSocketImpl = o.WebSocketImpl ?? globalThis.WebSocket
  const prefix = `s${randomHex(4)}`
  const sockets = new Set<WebSocket>()
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const seen = new Set<string>()
  const pending = new Map<string, string>()
  let tags: string[] = []
  let chunks = 0
  let closed = false
  let running = false

  const disconnect = () => {
    running = false
    for (const t of timers) clearTimeout(t)
    timers.clear()
    for (const ws of sockets) {
      try { ws.close() } catch {}
    }
    sockets.clear()
  }

  const remember = (id: string) => {
    seen.add(id)
    if (seen.size > SEEN_LIMIT) seen.delete(seen.values().next().value!)
  }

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
      /* ignore broken socket */
    }
  }

  const subscribe = (ws: WebSocket) => {
    for (let i = 0; i < tags.length; i += CHUNK) safeSend(ws, JSON.stringify(['REQ', `${prefix}-${i / CHUNK}`, { kinds: [STORED_KIND], '#d': tags.slice(i, i + CHUNK) }]))
  }

  const connect = (url: string, attempt = 0) => {
    if (closed || !running) return
    const retry = () => schedule(() => connect(url, attempt + 1), Math.min(300_000, 2000 * 2 ** attempt))
    let ws: WebSocket
    try {
      ws = new WebSocketImpl(url)
    } catch {
      return retry()
    }
    sockets.add(ws)
    ws.addEventListener('open', () => {
      if (closed || !sockets.has(ws)) {
        try { ws.close() } catch {}
        sockets.delete(ws)
        return
      }
      attempt = 0
      subscribe(ws)
      for (const frame of pending.values()) safeSend(ws, frame)
    })
    ws.addEventListener('message', (e) => void onFrame(String((e as MessageEvent).data)))
    ws.addEventListener('close', () => {
      if (sockets.delete(ws) && running) retry()
    })
    ws.addEventListener('error', () => {})
  }

  const inFlightSeen = new Set<string>()

  const verifyEventSig = async (e: { id: string; pubkey: string; created_at: number; kind: number; tags: unknown[]; content: string; sig?: unknown }): Promise<boolean> => {
    if (typeof e.sig !== 'string' || !/^[0-9a-f]{128}$/.test(e.sig) || !/^[0-9a-f]{64}$/.test(e.id) || !/^[0-9a-f]{64}$/.test(e.pubkey)) {
      return false
    }
    try {
      const payload = JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content])
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload)))
      if (hex(digest) !== e.id) return false
      const sigBytes = Uint8Array.from(e.sig.match(/../g)!, (b) => parseInt(b, 16))
      const pubBytes = Uint8Array.from(e.pubkey.match(/../g)!, (b) => parseInt(b, 16))
      return await schnorr.verifyAsync(sigBytes, digest, pubBytes)
    } catch {
      return false
    }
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
    if (frame[0] === 'OK' && frame[2] === true) {
      pending.delete(String(frame[1]))
      if (o.lazy && !tags.length && !pending.size) disconnect()
      return
    }
    if (frame[0] !== 'EVENT' || typeof frame[1] !== 'string' || !frame[1].startsWith(prefix)) return
    const e = frame[2] as { id?: unknown; kind?: unknown; pubkey?: unknown; created_at?: unknown; tags?: unknown; content?: unknown; sig?: unknown } | undefined
    if (!e || e.kind !== STORED_KIND || typeof e.id !== 'string' || typeof e.pubkey !== 'string' || typeof e.content !== 'string') return
    if (e.content.length > MAX_CONTENT || !Array.isArray(e.tags)) return
    const d = (e.tags as unknown[]).find((t): t is string[] => Array.isArray(t) && t[0] === 'd')?.[1]
    if (typeof d !== 'string' || !tags.includes(d)) return
    if (seen.has(e.id) || inFlightSeen.has(e.id)) return
    inFlightSeen.add(e.id)
    try {
      // Verify Nostr event ID + Schnorr signature BEFORE passing to caller or recording in `seen`
      // so forged events cannot poison the deduplication cache.
      const validSig = await verifyEventSig({
        id: e.id,
        pubkey: e.pubkey,
        created_at: Number(e.created_at) || 0,
        kind: e.kind,
        tags: e.tags,
        content: e.content,
        sig: e.sig,
      })
      if (closed || !validSig) return
      const accepted = await o.onRecord({ d, author: e.pubkey, createdAt: Number(e.created_at) || 0, content: e.content })
      if (!closed && accepted !== false) {
        remember(e.id)
      }
    } finally {
      inFlightSeen.delete(e.id)
    }
  }

  const start = () => {
    if (running || closed) return
    running = true
    for (const url of o.relays) connect(url)
  }
  if (!o.lazy) start()

  return {
    watch(next) {
      if (closed) return
      const want = [...new Set(next)]
      // the same tags again (an edit that changed no album's code): the relays are not asked again
      const have = new Set(tags)
      if (want.length === have.size && want.every((t) => have.has(t))) return
      const before = chunks
      tags = want
      chunks = Math.ceil(tags.length / CHUNK)
      if (o.lazy && !tags.length && !pending.size) return disconnect()
      start()
      for (const ws of sockets) {
        if (ws.readyState !== OPEN) continue
        for (let i = 0; i < before; i++) safeSend(ws, JSON.stringify(['CLOSE', `${prefix}-${i}`]))
        subscribe(ws)
      }
    },
    publish: async (d, content) => {
      if (closed) return
      const event = await signedEvent(o.keys, STORED_KIND, '', content, Math.floor(serverNow() / 1000), [['d', d]])
      if (closed) return
      const frame = JSON.stringify(['EVENT', event])
      pending.set(event.id, frame)
      start()
      if (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value!)
      for (const ws of sockets) safeSend(ws, frame)
    },
    up: () => [...sockets].some((ws) => ws.readyState === OPEN),
    close: () => {
      closed = true
      disconnect()
    },
  }
}

/**
 * This device's own signing keys for stored records: made once and kept, so its copy of each
 * album stays one record per tag on the relays. Never printed, never journaled.
 */
function parseSecretKeyHex(secret: unknown): EventKeys | null {
  if (typeof secret !== 'string' || !/^[0-9a-f]{64}$/.test(secret)) return null
  const secretKey = Uint8Array.from(secret.match(/../g)!, (b) => parseInt(b, 16))
  if (!utils.isValidSecretKey(secretKey)) return null
  return { secretKey, publicKey: schnorr.getPublicKey(secretKey) }
}

/**
 * This device's own signing keys for stored records: made once and kept, so its copy of each
 * album stays one record per tag on the relays. Never printed, never journaled.
 * On Windows desktop (Tauri), keys are stored in Windows Credential Manager (migrating any legacy
 * plaintext `album-keys.json` automatically).
 */
export async function loadDeviceKeys(): Promise<EventKeys> {
  if (isTauri()) {
    try {
      const fromKeyring = await invoke<string | null>('secret_store_get', { key: 'album-keys' })
      const parsed = parseSecretKeyHex(fromKeyring)
      if (parsed) return parsed
    } catch {
      // fall through to legacy/local storage
    }
  }
  const saved = await loadJSON<{ secret: string }>('album-keys')
  const fromDisk = parseSecretKeyHex(saved?.secret)
  if (fromDisk) {
    if (isTauri()) {
      try {
        await invoke('secret_store_set', { key: 'album-keys', value: hex(fromDisk.secretKey) })
        await saveJSON('album-keys', null)
      } catch {
        // keep legacy copy if keyring is unavailable
      }
    }
    return fromDisk
  }
  const keys = schnorr.keygen()
  const secretHex = hex(keys.secretKey)
  if (isTauri()) {
    try {
      await invoke('secret_store_set', { key: 'album-keys', value: secretHex })
      return keys
    } catch {
      // fallback to local store if Credential Manager is unavailable
    }
  }
  await saveJSON('album-keys', { secret: secretHex })
  return keys
}
