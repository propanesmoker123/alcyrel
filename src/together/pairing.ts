import { openRelayGroup, type RelayGroup } from '../lib/relayBus'
import { serverNow } from '../lib/serverTime'
import { inboxAddress, INVITE_MS, INVITE_REPEAT_MS, senderAlias, type Invitation } from './invitations'
import { roomKey, seal, unseal } from './seal'
import { RELAYS } from './transport'

export type PairLink = { topic: string; key: CryptoKey }
export interface PairCallbacks {
  onCompare(digits: string): void
  onLinked(link: PairLink): void
  onError(): void
}
export interface Pairing {
  confirm(): void
  close(): void
}

const curve = { name: 'ECDH', namedCurve: 'P-256' }
const enc = new TextEncoder()
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('')
const digest = async (label: string) => hex(await crypto.subtle.digest('SHA-256', enc.encode(label)))
const hashPattern = /^[a-f0-9]{64}$/
const keyPattern = /^04[a-f0-9]{128}$/
export const COMPARE_MS = 2 * 60_000

async function derivePair(privateKey: CryptoKey, remote: string, transcript: string) {
  const raw = Uint8Array.from(remote.match(/../g)!, (byte) => parseInt(byte, 16))
  const publicKey = await crypto.subtle.importKey('raw', raw, curve, false, [])
  const secret = await crypto.subtle.deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256)
  const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey', 'deriveBits'])
  const salt = await crypto.subtle.digest('SHA-256', enc.encode(transcript))
  const params = (purpose: string) => ({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode(purpose) })
  const aes = (purpose: string) => crypto.subtle.deriveKey(params(purpose), base,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const [key, proof, topic, number] = await Promise.all([
    aes('friends'), aes('confirmation'), crypto.subtle.deriveBits(params('topic'), base, 256),
    crypto.subtle.deriveBits(params('comparison'), base, 32),
  ])
  const digits = String(new DataView(number).getUint32(0) % 1_000_000).padStart(6, '0')
  return { link: { topic: hex(topic), key }, proof, digits }
}

/**
 * Both people choose one another in VK and confirm the matching safety code on both devices.
 * The rendezvous derived from their IDs can be guessed on public relays, so explicit two-sided
 * confirmation authenticates the devices. Each side fixes its ephemeral ECDH P-256 key before
 * seeing the other's public key, and a fresh commitment doubles as the address.
 */
export function startPairing(me: number, friend: number, cb: PairCallbacks, invitation?: Invitation): Pairing {
  const side = me < friend ? 0 : 1
  const other = 1 - side
  const scope = `alcyrel-pair-v1:${Math.min(me, friend)}:${Math.max(me, friend)}`
  const commit = (who: number, pub: string) => digest(`${scope}:commit:${who}:${pub}`)
  let bus: RelayGroup | undefined
  const until = invitation?.until ?? serverNow() + INVITE_MS
  let withdraw: (() => Promise<void>) | undefined
  let stopped = false
  let compared = false
  let confirmed = false
  let peerConfirmed = false
  let peer = ''
  let pair: Awaited<ReturnType<typeof derivePair>> | undefined
  let repeat: ReturnType<typeof setInterval> | undefined
  let timeout = setTimeout(fail, invitation ? Math.min(20_000, Math.max(0, until - serverNow())) : INVITE_MS)

  function close() {
    if (stopped) return
    stopped = true
    clearTimeout(timeout)
    clearInterval(repeat)
    if (withdraw && !compared && bus?.up()) {
      const sender = bus
      void withdraw().catch(() => {}).finally(() => sender.close())
    } else bus?.close()
  }
  function fail() {
    if (stopped) return
    close()
    cb.onError()
  }

  // Serialize network transitions. A relay may deliver a burst while WebCrypto runs.
  let queue = Promise.resolve()
  let pending = 0
  const enqueue = (fn: () => Promise<void>) => {
    if (stopped || pending >= 32) return
    pending++
    queue = queue.then(() => stopped ? undefined : fn()).catch(fail).finally(() => { pending-- })
  }

  async function begin() {
    if (me === friend || ![me, friend].every((id) => Number.isSafeInteger(id) && id > 0)) return fail()
    if (invitation && (!hashPattern.test(invitation.request) || until <= serverNow())) return fail()
    const [keys, topic, key, inbox, alias] = await Promise.all([
      crypto.subtle.generateKey(curve, false, ['deriveBits']), digest(`${scope}:meet`), roomKey(`${scope}:meet`),
      invitation ? null : inboxAddress(friend), invitation ? null : senderAlias(me, friend),
    ])
    const pub = hex(await crypto.subtle.exportKey('raw', keys.publicKey))
    const mine = await commit(side, pub)
    const hello = { v: 1, side, from: mine }
    if (stopped) return

    let advertisedAt = -Infinity
    async function advertise(type: 'invite' | 'cancel') {
      if (!inbox || !bus?.up()) return
      await bus.publish(inbox.topic, { v: 1, type, from: alias, request: mine, sent: serverNow(), until })
    }
    async function send() {
      if (!peer) {
        await bus?.publish(topic, hello)
        if (!stopped && inbox && serverNow() - advertisedAt >= INVITE_REPEAT_MS) {
          advertisedAt = serverNow()
          withdraw = () => advertise('cancel')
          await advertise('invite')
        }
        return
      }
      const state = !confirmed ? 'ready' : peerConfirmed ? 'ack' : 'yes'
      const proof = pair && await seal(pair.proof, `${side}:${state}`)
      if (!stopped) await bus?.publish(topic, { ...hello, to: peer, pub, proof })
    }

    async function receive(data: unknown) {
      if (!data || typeof data !== 'object') return
      const m = data as Record<string, unknown>
      if (m.v !== 1 || m.side !== other || typeof m.from !== 'string' || !hashPattern.test(m.from)) return
      // An accepted banner must lead to this exact request, never a later one from the same friend.
      if (invitation && m.from !== invitation.request) return
      if (peer && peer !== m.from) return
      if (m.to === undefined) {
        // Echo a commitment first. Only lock onto a peer that answered our fresh challenge.
        if (!peer) await bus?.publish(topic, { ...hello, to: m.from })
        return
      }
      if (m.to !== mine) return
      if (!peer) {
        peer = m.from
        await send()
      }
      if (!pair) {
        if (typeof m.pub !== 'string' || !keyPattern.test(m.pub) || m.pub === pub) return
        if (await commit(other, m.pub) !== peer) return
        const ordered = side === 0 ? [mine, peer] : [peer, mine]
        pair = await derivePair(keys.privateKey, m.pub, `${scope}:${ordered.join(':')}`)
        await send()
      }
      if (stopped || typeof m.proof !== 'string' || m.proof.length > 128) return
      const proof = await unseal(pair.proof, m.proof)
      if (stopped || (proof !== `${other}:ready` && proof !== `${other}:yes` && proof !== `${other}:ack`)) return
      if (!compared) {
        compared = true
        // A friend joining at the end of the search still gets the full confirmation window.
        clearTimeout(timeout)
        timeout = setTimeout(fail, COMPARE_MS)
        cb.onCompare(pair.digits)
      }
      if (proof === `${other}:ready` || stopped) return
      peerConfirmed = true
      if (!confirmed) return
      // Flush our own acknowledgement before closing, even if the first "yes" was lost.
      await send()
      if (proof === `${other}:ack` && !stopped && bus?.up()) {
        // Publish one fresh redundant ack across all relays before tearing down sockets so a
        // single dropped relay frame never leaves the peer waiting until timeout.
        await send()
        if (!stopped && bus?.up()) {
          close()
          cb.onLinked(pair.link)
        }
      }
    }

    let lastOpen = -Infinity
    bus = openRelayGroup({
      relays: RELAYS, channels: new Map([[topic, key]]),
      publishOnly: inbox ? new Map([[inbox.topic, inbox.key]]) : undefined,
      onData: (_, data) => enqueue(() => receive(data)),
      onOpen: () => {
        if (Date.now() - lastOpen < 500) return
        lastOpen = Date.now()
        enqueue(send)
      },
    })
    repeat = setInterval(() => enqueue(send), 2000)
    publishChoice = send
  }

  let publishChoice: (() => Promise<void>) | undefined
  enqueue(begin)
  return {
    close,
    confirm() {
      if (!compared || confirmed || stopped || !publishChoice) return
      confirmed = true
      enqueue(publishChoice)
    },
  }
}
