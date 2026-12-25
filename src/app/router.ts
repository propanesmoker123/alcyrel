import { create } from 'zustand'
import { isLocalTrack, serviceOf, type ServiceId, type Track } from '../vk/models'

export type Route =
  | { name: 'home' }
  | { name: 'explore' }
  | { name: 'search'; q?: string }
  | { name: 'library' }
  | { name: 'playlists' }
  | { name: 'playlist'; ownerId: number; id: number; accessKey?: string }
  | { name: 'friends' }
  | { name: 'friend'; id: number; title?: string }
  | { name: 'artist'; id?: string; artist: string }
  | { name: 'recent' }
  | { name: 'all-search'; q?: string; filter?: ServiceId }
  | { name: 'stats' }
  | { name: 'saved-queues'; id?: string }
  /** Everything behind a strip: a VK catalog section (`id`) or a block's own list (`block`); `cards` — playlists rather than tracks. */
  | { name: 'section'; title: string; id?: string; block?: string; cards?: boolean }
  | { name: 'settings' }
  | { name: 'spotify'; page?: 'home' | 'browse' | 'library' | 'liked' | 'albums' | 'artists' | 'recent'; q?: string; link?: string }
  | { name: 'spotify-playlist'; id: string; kind?: 'playlist' | 'album'; title?: string }
  | { name: 'spotify-artist'; id: string; title?: string }
  | { name: 'spotify-search'; q?: string; uri?: string }
  | { name: 'sc-home' }
  | { name: 'sc-stream' }
  | { name: 'sc-likes' }
  | { name: 'sc-playlists' }
  | { name: 'sc-following' }
  /** `urn` for SoundCloud's system playlists (they have no id) */
  | { name: 'sc-playlist'; id: number; urn?: string; title?: string }
  | { name: 'sc-user'; id: number; title?: string }
  | { name: 'sc-search'; q?: string }
  | { name: 'yt-home' }
  | { name: 'yt-search'; q?: string }
  | { name: 'yt-you'; tab: 'channel' | 'history' | 'playlists' | 'watch-later' | 'liked' | 'your-videos' }
  | { name: 'yt-playlist'; id: string; title?: string }
  | { name: 'yt-channel'; id: string; title?: string }
  /** «Моё»: Alcyrel's own albums, across services */
  | { name: 'albums' }
  | { name: 'album'; id: string }
  | { name: 'downloads' }

/** Which service a page belongs to; null for the shared ones («Моё», settings). */
export function routeService(r: Route): ServiceId | null {
  if (r.name === 'spotify' || r.name.startsWith('spotify-')) return 'spotify'
  if (r.name.startsWith('sc-')) return 'sc'
  if (r.name.startsWith('yt-')) return 'youtube'
  if (r.name === 'settings' || isMine(r)) return null
  return 'vk'
}

function isMine(r: Route) {
  return ['albums', 'album', 'recent', 'all-search', 'saved-queues', 'stats', 'downloads'].includes(r.name)
}

/** Where a page sits on the rail: «Моё», a service, or nowhere (settings). */
export function routeSection(r: Route): 'mine' | ServiceId | null {
  if (isMine(r)) return 'mine'
  return routeService(r)
}

/** Where a tap on a track's artist goes: their Spotify/SoundCloud/YouTube profile, or the VK artist page. */
export function artistRoute(t: Track, a: { id?: string; name: string } | undefined = t.artists[0]): Route {
  if (isLocalTrack(t)) {
    return { name: 'all-search', q: a?.name ?? t.artist }
  }
  if (serviceOf(t) === 'youtube') {
    const cid = a?.id ?? t.channelId
    if (cid) return { name: 'yt-channel', id: cid, title: a?.name ?? t.artist }
    return { name: 'yt-search', q: a?.name ?? t.artist }
  }
  if (serviceOf(t) === 'spotify') {
    if (a?.id) return { name: 'spotify-artist', id: a.id, title: a.name }
    return { name: 'spotify-search', q: a?.name ?? t.artist }
  }
  if (serviceOf(t) === 'sc') {
    const id = a?.id && /^\d+$/.test(a.id) ? Number(a.id) : 0
    if (id > 0 && Number.isSafeInteger(id)) return { name: 'sc-user', id, title: a?.name }
    return { name: 'sc-search', q: a?.name ?? t.artist }
  }
  return { name: 'artist', id: a?.id, artist: a?.name ?? t.artist }
}

interface RouterState {
  stack: Route[]
  scrolls: number[]
  index: number
  route: Route
  push(r: Route): void
  replace(r: Route): void
  back(): void
  forward(): void
  saveScroll(top: number): void
  currentScroll(): number
  canBack: boolean
  canForward: boolean
}

export const sameRoute = (a: Route, b: Route) => JSON.stringify(a) === JSON.stringify(b)

export const useRouter = create<RouterState>((set, get) => ({
  stack: [{ name: 'home' }],
  scrolls: [0],
  index: 0,
  route: { name: 'home' },
  canBack: false,
  canForward: false,
  push(r) {
    const { stack, scrolls, index } = get()
    if (sameRoute(stack[index], r)) return
    const next = [...stack.slice(0, index + 1), r].slice(-50)
    const nextScrolls = [...scrolls.slice(0, index + 1), 0].slice(-50)
    set({ stack: next, scrolls: nextScrolls, index: next.length - 1, route: r, canBack: next.length > 1, canForward: false })
  },
  replace(r) {
    const { stack, index } = get()
    const next = [...stack]
    next[index] = r
    set({ stack: next, route: r })
  },
  back() {
    const { stack, index } = get()
    if (index === 0) return
    set({ index: index - 1, route: stack[index - 1], canBack: index - 1 > 0, canForward: true })
  },
  forward() {
    const { stack, index } = get()
    if (index >= stack.length - 1) return
    set({ index: index + 1, route: stack[index + 1], canBack: true, canForward: index + 1 < stack.length - 1 })
  },
  saveScroll(top) {
    const { scrolls, index } = get()
    scrolls[index] = Math.max(0, Math.round(top))
  },
  currentScroll() {
    const { scrolls, index } = get()
    return scrolls[index] ?? 0
  },
}))
