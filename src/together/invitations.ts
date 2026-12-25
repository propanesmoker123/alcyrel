import { openRelayBus, type RelayBus } from '../lib/relayBus'
import { serverNow } from '../lib/serverTime'
import type { Friend } from '../vk/models'
import { roomKey } from './seal'
import { RELAYS } from './transport'

export const INVITE_MS = 5 * 60_000
export const INVITE_REPEAT_MS = 6000
const LIVE_MS = 22_000
const hash = /^[a-f0-9]{64}$/
const encoder = new TextEncoder()
async function digest(label: string) {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(label))
  return Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, '0')).join('')
}

/** The recipient subscribes to one inbox. Its public address is not proof of anyone's identity.
 * A hint contains no names or raw VK IDs. Only the two-sided digit check authenticates devices. */
export async function inboxAddress(me: number) {
  const scope = 'alcyrel-inbox-v1:' + me
  const [topic, key] = await Promise.all([digest(scope), roomKey(scope)])
  return { topic, key }
}

export const senderAlias = (from: number, to: number) => digest(`alcyrel-invite-v1:${from}:${to}`)
export type Invitation = { request: string; until: number }
export type Incoming = Invitation & { friend: Friend }
interface Hint extends Invitation { v: 1; from: string; sent: number; type: 'invite' | 'cancel' }

function valid(data: unknown, now: number): data is Hint {
  if (!data || typeof data !== 'object') return false
  const m = data as Partial<Hint>
  return m.v === 1 && (m.type === 'invite' || m.type === 'cancel')
    && typeof m.request === 'string' && hash.test(m.request)
    && typeof m.from === 'string' && hash.test(m.from)
    && typeof m.sent === 'number' && Number.isSafeInteger(m.sent) && m.sent > now - LIVE_MS && m.sent <= now + 15_000
    && typeof m.until === 'number' && Number.isSafeInteger(m.until) && m.until > now
    && m.until > m.sent && m.until <= m.sent + INVITE_MS
}

/** Only this account's inbox is listened to. Resolve aliases locally on demand, never
 * publish a presence signal or send a reply before the user chooses the invitation. */
export function listenInvitations(me: number, friends: () => Promise<Friend[]>, show: (value: Incoming | null) => void) {
  let closed = false
  let bus: RelayBus | undefined
  let pending: Incoming | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let lookup: Promise<Map<string, Friend>> | undefined
  let refreshAt = 0
  let busy = false
  let liveUntil = 0
  const seen = new Map<string, number>()
  const cancelled = new Map<string, number>()
  const recent = new Map<number, number>()

  function recordCancel(request: string, until: number, now: number) {
    for (const [id, exp] of cancelled) if (exp <= now) cancelled.delete(id)
    if (cancelled.has(request)) cancelled.delete(request)
    while (cancelled.size >= 256) {
      const oldest = cancelled.keys().next().value
      if (oldest === undefined) break
      cancelled.delete(oldest)
    }
    cancelled.set(request, until)
  }

  function dismiss() {
    clearTimeout(timer)
    if (!pending) return
    pending = undefined
    show(null)
  }
  function refresh(sent: number) {
    if (!pending) return
    liveUntil = Math.min(pending.until, Math.max(liveUntil, sent + LIVE_MS))
    clearTimeout(timer)
    timer = setTimeout(dismiss, Math.max(0, liveUntil - serverNow()))
  }
  async function receive(data: unknown) {
    const now = serverNow()
    if (closed || !valid(data, now)) return
    if (data.type === 'cancel') {
      if (pending?.request === data.request) dismiss()
      recordCancel(data.request, data.until, now)
      return
    }
    if (pending) {
      if (pending.request === data.request) refresh(data.sent)
      return
    }
    if (busy) return
    for (const [id, until] of seen) if (until <= now) seen.delete(id)
    for (const [id, until] of cancelled) if (until <= now) cancelled.delete(id)
    for (const [id, until] of recent) if (until <= now) recent.delete(id)
    if (seen.has(data.request) || cancelled.has(data.request) || seen.size >= 256) return
    busy = true
    try {
      if (!lookup || now >= refreshAt) {
        refreshAt = now + 60_000
        lookup = friends().then(async list => {
          const map = new Map<string, Friend>()
          for (let i = 0; i < list.length; i += 100) {
            if (closed) break
            await Promise.all(list.slice(i, i + 100).map(async friend => map.set(await senderAlias(friend.id, me), friend)))
          }
          return map
        })
      }
      const friend = (await lookup).get(data.from)
      if (!friend || friend.id === me || closed || seen.has(data.request) || cancelled.has(data.request) || !valid(data, serverNow())) return
      if (recent.has(friend.id)) return
      seen.set(data.request, data.until)
      recent.set(friend.id, now + 15_000)
      pending = { request: data.request, until: data.until, friend }
      liveUntil = 0
      refresh(data.sent)
      show(pending)
    } catch {
      // Offline VK or unavailable storage. A later heartbeat can retry without spamming VK.
      refreshAt = Math.min(refreshAt, now + 15_000)
    } finally { busy = false }
  }
  void inboxAddress(me).then(address => {
    if (!closed) bus = openRelayBus({ ...address, relays: RELAYS, onData: data => void receive(data) })
  }).catch(() => {})
  return {
    dismiss,
    refreshFriends() {
      lookup = undefined
      refreshAt = 0
    },
    current: (invite: Incoming) => !closed && pending === invite && serverNow() < liveUntil,
    close() {
      closed = true
      bus?.close()
      dismiss()
    },
  }
}
