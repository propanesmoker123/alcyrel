import { useSession } from '../app/session'
import { usePlayer } from '../player/store'
import { useSpotify } from '../spotify/runtime'
import * as vk from '../vk/api'
import { type Friend, isLocalTrack } from '../vk/models'
import { openFriendRoom, type Preview, type Visit } from './friendRooms'
import { loadLinks } from './links'
import type { FriendTransport } from './session'

function current(me: number) {
  const { phase, user } = useSession.getState()
  return phase === 'ready' && me > 0 && user?.id === me && vk.getMeId() === me
}

/** Never authorize a device from a stored snapshot or from a listener's claimed name. */
export async function verifiedFriends(me: number): Promise<Friend[]> {
  if (!current(me) || (await vk.getMe()).id !== me || !current(me)) throw new Error('VK account changed')
  const friends = await vk.getFriends()
  if (!current(me)) throw new Error('VK account changed')
  return friends
}

async function confirmed(me: number, visit?: Visit) {
  const [stored, friends] = await Promise.all([loadLinks(me), verifiedFriends(me)])
  const eligible = new Set(friends.map(f => f.id))
  for (const id of stored.keys()) {
    if (!eligible.has(id) || (visit && visit.friend !== id)) stored.delete(id)
  }
  if (!stored.size || !current(me)) throw new Error('No matching friends')
  return stored
}

function preview(): Preview {
  const sp = useSpotify.getState()
  if (sp.owner) {
    return sp.track
      ? { artist: sp.track.artist, title: sp.track.title, playing: sp.playing }
      : { artist: '', title: '', playing: false }
  }
  const { current: track, isPlaying } = usePlayer.getState()
  return track && !isLocalTrack(track)
    ? { artist: track.artist, title: track.title, playing: isPlaying }
    : { artist: '', title: '', playing: false }
}

/** Recheck access throughout a session and fail closed on account changes or lost permissions. */
export function friendsTransport(me: number, visit?: Visit): FriendTransport {
  return async (events, active, isFull) => {
    const links = await confirmed(me, visit)
    if (!active() || !current(me)) throw new Error('Cancelled')
    const transport = openFriendRoom(links, preview, events, visit, isFull)
    const stop = () => { if (active()) events.onError('relays') }
    const unsubscribe = useSession.subscribe(() => { if (!current(me)) stop() })
    let deadline = setTimeout(stop, 75_000)
    let checking = false
    const recheck = setInterval(async () => {
      if (checking || !active()) return
      checking = true
      try {
        const next = await confirmed(me, visit)
        if (!active()) return
        for (const [id, link] of links) if (next.get(id)?.topic !== link.topic) return stop()
        clearTimeout(deadline)
        deadline = setTimeout(stop, 75_000)
      } catch {
        stop()
      } finally {
        checking = false
      }
    }, 60_000)
    return {
      ...transport,
      leave() {
        unsubscribe()
        clearInterval(recheck)
        clearTimeout(deadline)
        transport.leave()
      },
    }
  }
}
