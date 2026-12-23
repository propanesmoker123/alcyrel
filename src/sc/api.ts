import { invoke, isTauri } from '../lib/tauri'
import type { Playlist, Track } from '../vk/models'
import { ScApiError } from './errors'
import type { ScPlaybackSource } from './playback'
import { normalizeScComment, normalizeScPlaylist, normalizeScTrack, normalizeScUser, streamItems, type ScComment, type ScUser } from './normalize'
import { streamFeed, userActivity, type FeedItem, type FeedPerson } from './feed'
import type { RawScActivity, RawScCollection, RawScComment, RawScLibraryItem, RawScLike, RawScPlaylist, RawScSelection, RawScStreamItem, RawScTrack, RawScUser } from './types'

export type { ScComment, ScUser } from './normalize'

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE'
type Transport = (method: Method, path: string) => Promise<unknown>

let transport: Transport | null = null
let meId = 0
let browserAccount = false
let accountVersion = 0
let likesVersion = 0
/** Tracks the person liked, as far as their likes have been read or changed. */
const likedIds = new Set<number>()

const defaultTransport: Transport = async (method, path) => {
  if (isTauri()) return invoke('sc_api', { method, path })
  const { mockScCall } = await import('./mock')
  return mockScCall(method, path)
}

/** Test hook: replace how requests are sent (null restores the default). */
export function setTransport(t: Transport | null) {
  transport = t
}

export function setScMeId(id: number, browser = false) {
  if (id !== meId || browser !== browserAccount) {
    likedIds.clear()
    accountVersion++
    likesVersion++
  }
  meId = id
  browserAccount = browser
}

export const getScMeId = () => meId

async function call<T>(method: Method, path: string): Promise<T> {
  const version = accountVersion
  const browser = browserAccount
  try {
    const value = (await (transport ?? defaultTransport)(method, path)) as T
    if (browser && version !== accountVersion) throw new ScApiError('signedOut', '')
    return value
  } catch (raw) {
    throw ScApiError.from(raw)
  }
}

const get = <T>(path: string) => call<T>('GET', path)
const urn = (kind: 'users' | 'tracks' | 'playlists', id: number) => `soundcloud:${kind}:${id}`
const userPath = (id: number) => `/users/${browserAccount ? urn('users', id) : id}`
const partitioned = (limit: number) => `limit=${limit}&linked_partitioning=true`

async function readPage<T>(path: string): Promise<RawScCollection<T>> {
  const raw = await get<RawScCollection<T> | T[]>(path)
  if (!raw || typeof raw !== 'object') throw new ScApiError('invalid', 'invalid SoundCloud page')
  return Array.isArray(raw) ? { collection: raw } : raw
}

async function allPages<T>(path: string): Promise<T[]> {
  const version = accountVersion
  const seen = new Set<string>()
  const items: T[] = []
  let next: string | undefined = path
  while (next && !seen.has(next) && seen.size < 25) {
    seen.add(next)
    const page: RawScCollection<T> = await readPage(next)
    if (version !== accountVersion) throw new ScApiError('signedOut', '')
    items.push(...(page.collection ?? []))
    next = nextPath(page.next_href)
  }
  return items
}

export interface ScPage<T> {
  items: T[]
  /** path and query of the next page, for the next call */
  next?: string
}

/** Pagination stays on the API for the current SoundCloud session. */
export function nextPath(href?: string | null): string | undefined {
  if (!href) return undefined
  try {
    const u = new URL(href)
    const host = browserAccount ? 'api.soundcloud.com' : 'api-v2.soundcloud.com'
    return u.protocol === 'https:' && u.host === host && !u.username && !u.password && !u.hash ? u.pathname + u.search : undefined
  } catch {
    return undefined
  }
}

const track = (r: RawScTrack) => normalizeScTrack(r, likedIds.has(r.id) || (browserAccount && r.user_favorite === true))
/** Not a stub: the track itself, not just its id. */
const full = (r: RawScTrack | undefined): boolean => !!r?.title
const fullOnes = (list: (RawScTrack | undefined)[]): RawScTrack[] => list.filter((r): r is RawScTrack => full(r))

export interface ScSelection {
  id: string
  title: string
  description?: string
  playlists: Playlist[]
}

export async function getMe(): Promise<ScUser> {
  return normalizeScUser(await get<RawScUser>('/me'))
}

/** «Для вас»: SoundCloud's own selections (made for you, stations, trending…). */
export async function getSelections(): Promise<ScSelection[]> {
  const raw = await get<RawScCollection<RawScSelection>>('/mixed-selections?limit=10')
  return (raw.collection ?? [])
    .map((s, i) => ({ id: s.urn ?? s.id ?? `sel-${i}`, title: s.title ?? '', description: s.description ?? undefined, playlists: (s.items?.collection ?? []).map(normalizeScPlaylist) }))
    .filter((s) => s.title && s.playlists.length)
}

export async function getRecentlyPlayed(): Promise<Track[]> {
  const raw = await readPage<RawScTrack>('/me/recently-played/tracks')
  return fullOnes(raw.collection ?? []).map(track)
}

/** Related tracks for a SoundCloud track (supported on both api-v2 and public api.soundcloud.com). */
export async function getRelatedTracks(trackId: number, limit = 24): Promise<Track[]> {
  if (!Number.isSafeInteger(trackId) || trackId <= 0) return []
  const path = browserAccount
    ? `/tracks/${urn('tracks', trackId)}/related?${partitioned(limit)}`
    : `/tracks/${trackId}/related?limit=${limit}`
  const raw = await readPage<RawScTrack>(path)
  return fullOnes(raw.collection ?? []).map(track)
}

/** Full tracks for these ids, 50 per request, in the order asked; unknown ones are left out. */
export async function getTracks(ids: number[]): Promise<Track[]> {
  const uniqueIds = [...new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0))]
  if (!uniqueIds.length) return []
  const byId = new Map<number, Track>()
  for (let i = 0; i < uniqueIds.length; i += 50) {
    const chunk = uniqueIds.slice(i, i + 50)
    const raw = browserAccount
      ? await readPage<RawScTrack>(`/tracks?urns=${encodeURIComponent(chunk.map((id) => urn('tracks', id)).join(','))}&${partitioned(50)}`)
      : await readPage<RawScTrack>(`/tracks?ids=${chunk.join(',')}`)
    for (const r of fullOnes(raw.collection ?? [])) byId.set(r.id, track(r))
  }
  return ids.map((id) => byId.get(id)).filter((t): t is Track => !!t)
}

/** A playlist or a system playlist with all its tracks (stubs filled in). */
export async function getPlaylistWithTracks(p: Pick<Playlist, 'id' | 'urn'>): Promise<{ playlist: Playlist; tracks: Track[] }> {
  const path = p.urn ? `/system-playlists/${p.urn}` : `/playlists/${browserAccount ? urn('playlists', p.id) : p.id}`
  const raw = await get<RawScPlaylist>(browserAccount && !p.urn ? `${path}?show_tracks=false` : path)
  const list = browserAccount && !p.urn ? await allPages<RawScTrack>(`${path}/tracks?linked_partitioning=true`) : (raw.tracks ?? [])
  const missing = list.filter((t) => !full(t)).map((t) => t.id)
  const filled = new Map((await getTracks(missing)).map((t) => [t.id, t]))
  const tracks = list.map((r) => (full(r) ? track(r) : filled.get(r.id))).filter((t): t is Track => !!t)
  return { playlist: normalizeScPlaylist(raw), tracks }
}

export async function getLikes(userId: number, cursor?: string): Promise<ScPage<Track>> {
  const version = likesVersion
  const isMe = meId !== 0 && userId === meId
  const page = browserAccount
    ? await readPage<RawScTrack>(cursor ?? `${isMe ? '/me' : userPath(userId)}/likes/tracks?${partitioned(200)}`)
        .then((data) => ({ tracks: data.collection, next: data.next_href }))
    : await readPage<RawScLike>(cursor ?? `/users/${userId}/track_likes?limit=200`)
        .then((data) => ({ tracks: data.collection?.map((item) => item.track), next: data.next_href }))
  const items = fullOnes(page.tracks ?? []).map((r) =>
    normalizeScTrack(r, isMe ? true : likedIds.has(r.id)),
  )
  if (isMe && version === likesVersion) {
    if (cursor === undefined) likedIds.clear()
    for (const t of items) likedIds.add(t.id)
  }
  return { items, next: nextPath(page.next) }
}

async function setLiked(t: Pick<Track, 'id'>, liked: boolean): Promise<void> {
  const account = meId
  const version = accountVersion
  if (!account) throw new ScApiError('signedOut', '')
  await call(liked ? (browserAccount ? 'POST' : 'PUT') : 'DELETE', browserAccount ? `/likes/tracks/${urn('tracks', t.id)}` : `/users/${account}/track_likes/${t.id}`)
  if (meId !== account || version !== accountVersion) throw new ScApiError('signedOut', '')
  likesVersion++
  if (liked) likedIds.add(t.id)
  else likedIds.delete(t.id)
}

export const like = (t: Pick<Track, 'id'>) => setLiked(t, true)
export const unlike = (t: Pick<Track, 'id'>) => setLiked(t, false)

export interface ScPlaylistLikes { ids: number[]; urns: string[] }
type PlaylistTarget = Pick<Playlist, 'id' | 'urn'>
const systemPlaylistUrn = (urn: string) => /^soundcloud:system-playlists:[A-Za-z0-9:_-]+$/.test(urn)
const likedPlaylists = `/me/likes/playlists?${partitioned(200)}`
const likedStations = `/me/likes/system-playlists?${partitioned(200)}`

/** SoundCloud keeps ordinary playlist ids and system playlist urns in separate lists. */
export async function getPlaylistLikes(): Promise<ScPlaylistLikes> {
  if (!meId) return { ids: [], urns: [] }
  if (browserAccount) {
    const [playlists, stations] = await Promise.all([allPages<RawScPlaylist>(likedPlaylists), allPages<RawScPlaylist>(likedStations)])
    return {
      ids: [...new Set(playlists.flatMap((p) => typeof p.id === 'number' ? [p.id] : []))],
      urns: [...new Set(stations.flatMap((p) => p.urn ? [p.urn] : []))],
    }
  }
  const [ids, urns] = await Promise.all([
    allPages<number>('/me/playlist_likes/ids?limit=5000'),
    allPages<string>('/me/system_playlist_likes/urns?limit=5000'),
  ])
  return { ids: [...new Set(ids)], urns: [...new Set(urns)] }
}

export function isPlaylistLiked(p: PlaylistTarget, saved: ScPlaylistLikes): boolean {
  return p.urn ? saved.urns.includes(p.urn) : saved.ids.includes(p.id)
}

/** A service-library like: goes through the authenticated SoundCloud browser session. */
export async function setPlaylistLiked(p: PlaylistTarget, liked: boolean): Promise<void> {
  const account = meId
  const version = accountVersion
  if (!account) throw new ScApiError('signedOut', '')
  if (p.urn ? !systemPlaylistUrn(p.urn) : !Number.isSafeInteger(p.id) || p.id <= 0) throw new ScApiError('invalid', '')
  const resource = p.urn ? `system_playlist_likes/${p.urn}` : `playlist_likes/${p.id}`
  await call(liked ? (browserAccount ? 'POST' : 'PUT') : 'DELETE', browserAccount ? `/likes/playlists/${p.urn ?? urn('playlists', p.id)}` : `/users/${account}/${resource}`)
  if (meId !== account || version !== accountVersion) throw new ScApiError('signedOut', '')
}

const playlistKey = (p: Playlist) => `${p.id}_${p.urn ?? ''}`

/** The person's own playlists and albums, then the ones they liked, each once. */
export async function getMyPlaylists(): Promise<Playlist[]> {
  if (!meId) return []
  if (browserAccount) {
    const results = await Promise.allSettled([
      allPages<RawScPlaylist>(`/me/playlists?${partitioned(200)}&show_tracks=false`),
      allPages<RawScPlaylist>(likedPlaylists),
      allPages<RawScPlaylist>(likedStations),
    ] as const)
    const [own, playlists, stations] = results
    if (own.status === 'rejected' && playlists.status === 'rejected' && stations.status === 'rejected') throw own.reason
    const library = new Map<string, Playlist>()
    results.forEach((result, index) => {
      if (result.status !== 'fulfilled') return
      for (const raw of result.value) {
        const playlist = { ...normalizeScPlaylist(raw), isOwn: index === 0 }
        const key = playlistKey(playlist)
        if (!library.has(key)) library.set(key, playlist)
      }
    })
    return [...library.values()]
  }
  const [own, albums, library] = await Promise.allSettled([
    get<RawScCollection<RawScPlaylist>>(`/users/${meId}/playlists_without_albums?limit=200`),
    get<RawScCollection<RawScPlaylist>>(`/users/${meId}/albums?limit=200`),
    get<RawScCollection<RawScLibraryItem>>('/me/library/all?limit=200'),
  ])
  if (own.status === 'rejected' && albums.status === 'rejected' && library.status === 'rejected') throw own.reason
  const out: Playlist[] = []
  const seen = new Set<string>()
  const add = (p: Playlist) => {
    if (seen.has(playlistKey(p))) return
    seen.add(playlistKey(p))
    out.push(p)
  }
  for (const r of [own, albums]) if (r.status === 'fulfilled') for (const raw of r.value.collection ?? []) add({ ...normalizeScPlaylist(raw), isOwn: true })
  if (library.status === 'fulfilled') {
    for (const it of library.value.collection ?? []) {
      const raw = it.playlist ?? it.system_playlist
      if (raw) add(normalizeScPlaylist(raw))
    }
  }
  return out
}

export async function getUser(id: number): Promise<ScUser> {
  return normalizeScUser(await get<RawScUser>(userPath(id)))
}

export async function getUserTopTracks(id: number): Promise<Track[]> {
  const raw = await get<RawScCollection<RawScTrack>>(`/users/${id}/toptracks?limit=50`)
  return fullOnes(raw.collection ?? []).map(track)
}

export async function getUserTracks(id: number, cursor?: string): Promise<ScPage<Track>> {
  const raw = await readPage<RawScTrack>(cursor ?? `${userPath(id)}/tracks?${browserAccount ? partitioned(50) : 'limit=50'}`)
  return { items: fullOnes(raw.collection ?? []).map(track), next: nextPath(raw.next_href) }
}

export async function getUserPlaylists(id: number): Promise<Playlist[]> {
  if (browserAccount) return (await allPages<RawScPlaylist>(`${userPath(id)}/playlists?${partitioned(50)}&show_tracks=false`)).map(normalizeScPlaylist)
  const [lists, albums] = await Promise.all([get<RawScCollection<RawScPlaylist>>(`/users/${id}/playlists_without_albums?limit=50`), get<RawScCollection<RawScPlaylist>>(`/users/${id}/albums?limit=50`)])
  return [...(albums.collection ?? []), ...(lists.collection ?? [])].map(normalizeScPlaylist)
}

/** Tracks and playlists of one page of a profile's reposts or likes. */
export interface ScMixedPage {
  tracks: Track[]
  playlists: Playlist[]
  next?: string
}

async function mixedPage(path: string): Promise<ScMixedPage> {
  const raw = await get<RawScCollection<RawScStreamItem>>(path)
  const { tracks, playlists } = streamItems(raw.collection ?? [])
  return { tracks: tracks.map((t) => ({ ...t, liked: likedIds.has(t.id) })), playlists, next: nextPath(raw.next_href) }
}

/** «Репосты» of a profile, a page at a time. */
export const getUserReposts = (id: number, cursor?: string) => browserAccount ? publicMixedPage(id, 'reposts', cursor) : mixedPage(cursor ?? `/stream/users/${id}/reposts?limit=50`)

/** «Лайки» of a profile (tracks and playlists), a page at a time. */
export const getUserLikes = (id: number, cursor?: string) => browserAccount ? publicMixedPage(id, 'likes', cursor) : mixedPage(cursor ?? `/users/${id}/likes?limit=50`)

async function publicMixedPage(id: number, kind: 'reposts' | 'likes', cursor?: string): Promise<ScMixedPage> {
  const base = `${userPath(id)}/${kind}`
  const [tracksPath, playlistsPath] = cursor ? JSON.parse(cursor) as [string | null, string | null]
    : [`${base}/tracks?${partitioned(50)}`, `${base}/playlists?${partitioned(50)}`]
  const [tracks, playlists] = await Promise.all([
    tracksPath ? readPage<RawScTrack>(tracksPath) : null,
    playlistsPath ? readPage<RawScPlaylist>(playlistsPath) : null,
  ])
  const next = [nextPath(tracks?.next_href), nextPath(playlists?.next_href)]
  return {
    tracks: fullOnes(tracks?.collection ?? []).map(track),
    playlists: (playlists?.collection ?? []).map(normalizeScPlaylist),
    next: next.some(Boolean) ? JSON.stringify(next) : undefined,
  }
}

/** Whom the signed-in person follows (ids); nothing is asked while signed out. */
export async function getMyFollowings(): Promise<number[]> {
  if (!meId) return []
  if (browserAccount) return (await allPages<RawScUser>(`${userPath(meId)}/followings?${partitioned(200)}`)).map((user) => user.id)
  const out: number[] = []
  let path: string | undefined = `/users/${meId}/followings/ids?limit=5000`
  for (let page = 0; path && page < 4; page++) {
    const raw: RawScCollection<number> = await get<RawScCollection<number>>(path)
    for (const id of raw.collection ?? []) if (Number.isSafeInteger(id)) out.push(id)
    path = nextPath(raw.next_href)
  }
  return out
}

// ── «Лента» ──────────────────────────────────────────────────────────────────────────────────

/** A feed item's track knows whether it is liked here. */
const withLikes = (items: FeedItem[]): FeedItem[] => items.map((i) => (i.track ? { ...i, track: { ...i.track, liked: likedIds.has(i.track.id) } } : i))

async function publicFeed(cursor?: string): Promise<RawScCollection<RawScActivity>> {
  type Entry = { type?: string; created_at?: string; origin?: RawScTrack | RawScPlaylist; reposter?: string }
  const raw = await readPage<Entry>(cursor ?? '/me/feed?limit=40')
  const reposters = [...new Set((raw.collection ?? []).flatMap((item) => item.reposter && /^soundcloud:users:\d+$/.test(item.reposter) ? [item.reposter] : []))]
  const people = reposters.length
    ? await readPage<RawScUser>(`/users?urns=${encodeURIComponent(reposters.join(','))}&${partitioned(50)}`).catch(() => null)
    : null
  const byUrn = new Map((people?.collection ?? []).map((user) => [urn('users', user.id), user]))
  return {
    next_href: raw.next_href,
    collection: (raw.collection ?? []).flatMap<RawScActivity>(({ type, created_at, origin, reposter }) => {
      if (!origin) return []
      const user = reposter ? byUrn.get(reposter) ?? { id: Number(reposter.split(':').at(-1)), username: 'Пользователь SoundCloud' } : origin.user
      if (type?.startsWith('track')) return [{ type, created_at, user, track: origin as RawScTrack }]
      if (type?.startsWith('playlist')) return [{ type, created_at, user, playlist: origin as RawScPlaylist }]
      return []
    }),
  }
}

/** SoundCloud's own stream (new tracks and reposts of the people followed), a page at a time. */
export async function getStreamFeed(cursor?: string): Promise<{ items: FeedItem[]; next?: string }> {
  const raw = browserAccount ? await publicFeed(cursor) : await get<RawScCollection<RawScActivity>>(cursor ?? '/stream?limit=40')
  return { items: withLikes(streamFeed(raw.collection ?? [])), next: nextPath(raw.next_href) }
}

/** One followed profile's latest tracks, reposts and likes; a part that fails is left out, all three failing is an error. */
export async function getUserActivity(who: FeedPerson): Promise<FeedItem[]> {
  const parts = await Promise.allSettled([
    get<RawScCollection<RawScTrack>>(`/users/${who.id}/tracks?limit=10`),
    get<RawScCollection<RawScActivity>>(`/stream/users/${who.id}/reposts?limit=10`),
    get<RawScCollection<RawScActivity>>(`/users/${who.id}/likes?limit=10`),
  ])
  const [tracks, reposts, likes] = parts
  if (parts.every((p) => p.status === 'rejected')) throw (parts[0] as PromiseRejectedResult).reason
  const list = <T>(r: PromiseSettledResult<RawScCollection<T>>) => (r.status === 'fulfilled' ? (r.value.collection ?? []) : [])
  return withLikes(userActivity(who, { tracks: list(tracks), reposts: list(reposts), likes: list(likes) }))
}

/** The people the signed-in person follows, for the feed (up to 200). */
export async function getFeedPeople(): Promise<FeedPerson[]> {
  if (!meId) return []
  const out: FeedPerson[] = []
  let cursor: string | undefined
  for (let page = 0; page < 4; page++) {
    const p = await getFollowingUsers(meId, cursor)
    for (const u of p.items) out.push({ id: u.id, name: u.name, ...(u.avatar ? { avatar: u.avatar } : {}) })
    if (!p.next) break
    cursor = p.next
  }
  return out
}

/** The people someone follows, a page at a time (with their counts). */
export async function getFollowingUsers(id: number, cursor?: string): Promise<ScPage<ScUser>> {
  const raw = await readPage<RawScUser>(cursor ?? `${userPath(id)}/followings?${browserAccount ? partitioned(50) : 'limit=50'}`)
  return { items: (raw.collection ?? []).map(normalizeScUser), next: nextPath(raw.next_href) }
}

/** Follows someone in the site's session. Native code adds the signature using the account,
 * current client id and the service browser's actual user agent immediately before sending. */
export async function follow(u: Pick<ScUser, 'id' | 'permalink'>): Promise<void> {
  if (!meId) throw new ScApiError('signedOut', '')
  if (!Number.isSafeInteger(u.id) || u.id <= 0 || u.id === meId) throw new ScApiError('invalid', 'bad follow target')
  await call(browserAccount ? 'PUT' : 'POST', `/me/followings/${browserAccount ? urn('users', u.id) : u.id}`)
}

/** Stops following someone (the site's session, like a like). */
export async function unfollow(id: number): Promise<void> {
  if (!meId) throw new ScApiError('signedOut', '')
  if (!Number.isSafeInteger(id) || id <= 0 || id === meId) throw new ScApiError('invalid', 'bad unfollow target')
  await call('DELETE', `/me/followings/${browserAccount ? urn('users', id) : id}`)
}

/** Up to 200 newest comments of a track, each at its moment, with the track they belong to. */
export async function getComments(trackId: number): Promise<{ trackId: number; comments: ScComment[] }> {
  const path = browserAccount ? `/tracks/${urn('tracks', trackId)}/comments?${partitioned(200)}` : `/tracks/${trackId}/comments?threaded=0&filter_replies=1&limit=200`
  const raw = await readPage<RawScComment>(path)
  return { trackId, comments: (raw.collection ?? []).map(normalizeScComment).filter((c): c is ScComment => !!c) }
}

export async function search(q: string): Promise<{ tracks: Track[]; users: ScUser[]; playlists: Playlist[]; tracksNext?: string }> {
  const term = encodeURIComponent(q)
  const path = (kind: string, limit: number) => browserAccount ? `/${kind}?q=${term}&${partitioned(limit)}` : `/search/${kind}?q=${term}&limit=${limit}`
  const [tracks, users, playlists] = await Promise.allSettled([
    readPage<RawScTrack>(path('tracks', 50)),
    readPage<RawScUser>(path('users', 12)),
    readPage<RawScPlaylist>(path('playlists', 12)),
  ])
  if (tracks.status === 'rejected' && users.status === 'rejected' && playlists.status === 'rejected') {
    throw tracks.reason
  }
  return {
    tracks: tracks.status === 'fulfilled' ? fullOnes(tracks.value?.collection ?? []).map(track) : [],
    users: users.status === 'fulfilled' ? (users.value?.collection ?? []).map(normalizeScUser) : [],
    playlists: playlists.status === 'fulfilled' ? (playlists.value?.collection ?? []).map(normalizeScPlaylist) : [],
    tracksNext: tracks.status === 'fulfilled' ? nextPath(tracks.value?.next_href) : undefined,
  }
}

export async function searchTracksNext(cursor: string): Promise<ScPage<Track>> {
  const page = await readPage<RawScTrack>(cursor)
  return {
    items: fullOnes(page.collection ?? []).map(track),
    next: nextPath(page.next_href),
  }
}

/** A fresh source and its temporary license authorization, if protected. */
export async function streamSource(t: Pick<Track, 'id'>): Promise<ScPlaybackSource> {
  if (!isTauri()) return { url: 'https://example.invalid/sc.m3u8' }
  try {
    const source = await invoke<ScPlaybackSource | string>('sc_stream', { trackId: t.id })
    return typeof source === 'string' ? { url: source } : source
  } catch (raw) {
    throw ScApiError.from(raw)
  }
}

