import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { Track } from '../vk/models'
import { queryClient } from './queryClient'

const h = vi.hoisted(() => ({
  toasts: [] as { m: string; kind: string; action?: { label: string; run(): void } }[],
  vk: { add: 0, deleted: [] as Track[], tracks: [] as Track[] },
  sc: { like: vi.fn(), unlike: vi.fn() },
  yt: { setLiked: vi.fn() },
  updates: [] as [string, unknown][],
  opened: [] as (string | undefined)[],
}))

vi.mock('../sc/open', () => ({ openInSoundCloud: async (url?: string) => void h.opened.push(url) }))
vi.mock('../sc/api', () => ({ like: h.sc.like, unlike: h.sc.unlike, getScMeId: () => 7 }))
vi.mock('../vk/api', () => ({
  getMeId: () => 1,
  addTrack: async () => void h.vk.add++,
  deleteTrack: async (t: Track) => void h.vk.deleted.push(t),
  restoreTrack: async () => {},
  getTracks: async () => ({ items: h.vk.tracks, count: h.vk.tracks.length }),
}))
vi.mock('../youtube/api', () => ({ setYouTubeLiked: h.yt.setLiked }))
vi.mock('./toast', () => ({ toast: (m: string, kind: string, action?: { label: string; run(): void }) => void h.toasts.push({ m, kind, action }) }))
vi.mock('../player/store', () => ({ usePlayer: { getState: () => ({ updateTrack: (k: string, p: unknown) => void h.updates.push([k, p]) }) } }))

const { useYtLocal } = await import('../youtube/localStore')
const { clearDeletedOwnKeys, isInLibrary, likeLabel, toggleLibrary } = await import('./library')

const sc = (liked: boolean) => ({ service: 'sc', id: 402, ownerId: 1, key: 'sc_402', artist: 'A', title: 'T', duration: 1, urlFetchedAt: 0, explicit: false, artists: [], playable: true, hasLyrics: false, liked, permalink: 'https://soundcloud.com/a/t' }) as Track
const vkTrack = { id: 5, ownerId: 2, key: '2_5', liked: false } as Track

beforeEach(() => {
  queryClient.clear()
  clearDeletedOwnKeys()
  h.toasts.length = 0
  h.updates.length = 0
  h.opened.length = 0
  h.vk.add = 0
  h.vk.deleted.length = 0
  h.vk.tracks = []
  h.sc.like.mockReset().mockResolvedValue(undefined)
  h.sc.unlike.mockReset().mockResolvedValue(undefined)
  h.yt.setLiked.mockReset().mockResolvedValue(undefined)
  useYtLocal.setState({ liked: [], serverLikedKeys: {}, likedOverrides: {} })
})

describe('likes per service', () => {
  test('a SoundCloud like uses SoundCloud and updates the player', async () => {
    await toggleLibrary(sc(false))
    expect(h.sc.like).toHaveBeenCalledWith(sc(false))
    expect(h.vk.add).toBe(0)
    expect(h.updates).toEqual([['sc_402', { liked: true }]])
    expect(h.toasts[0].m).toBe('Добавлено в лайки SoundCloud')
  })

  test('a SoundCloud unlike updates the player and can be undone', async () => {
    await toggleLibrary(sc(true))
    expect(h.sc.unlike).toHaveBeenCalledWith(sc(true))
    expect(h.updates).toContainEqual(['sc_402', { liked: false }])
    expect(h.toasts[0]).toMatchObject({ m: 'Убрано из лайков SoundCloud', action: { label: 'Вернуть' } })
    h.toasts[0].action!.run()
    await vi.waitFor(() => expect(h.updates).toContainEqual(['sc_402', { liked: true }]))
    expect(h.sc.like).toHaveBeenCalledOnce()
  })

  test('the heart turns at once, before SoundCloud answers (its first like opens the site, which takes a while)', async () => {
    let answer: () => void = () => {}
    h.sc.like.mockReturnValue(new Promise<void>((r) => (answer = r)))
    const done = toggleLibrary(sc(false))
    await Promise.resolve()
    expect(h.updates).toEqual([['sc_402', { liked: true }]])
    answer()
    await done
    expect(h.toasts[0].m).toBe('Добавлено в лайки SoundCloud')
  })

  test('a failed like turns the heart back and says why', async () => {
    h.sc.like.mockRejectedValue({ kind: 'http', status: 403 })
    await toggleLibrary(sc(false))
    expect(h.updates).toEqual([
      ['sc_402', { liked: true }],
      ['sc_402', { liked: false }],
    ])
    expect(h.toasts[0]).toMatchObject({ kind: 'error' })
    expect(h.opened).toEqual([])
  })

  test('double clicking a heart sends one request', async () => {
    let finish!: () => void
    h.sc.like.mockReturnValue(new Promise<void>((resolve) => { finish = resolve }))
    const first = toggleLibrary(sc(false))
    const second = toggleLibrary(sc(false))
    finish()
    await Promise.all([first, second])
    expect(h.sc.like).toHaveBeenCalledOnce()
  })

  test('changing a like updates membership in cached pages used by quick search', async () => {
    const key = ['sc-likes', 7]
    queryClient.setQueryData(key, { pages: [{ items: [sc(true)], next: '/next' }], pageParams: [undefined] })
    await toggleLibrary(sc(true))
    expect(queryClient.getQueryData(key)).toMatchObject({ pages: [{ items: [], next: '/next' }] })
    await toggleLibrary(sc(false))
    expect(queryClient.getQueryData(key)).toMatchObject({ pages: [{ items: [sc(true)], next: '/next' }] })
  })

  test('an earlier quick-search read cannot keep a removed like fresh', async () => {
    const key = ['sc-quick-likes', 7]
    let finish!: (tracks: Track[]) => void
    const pending = queryClient.fetchQuery({ queryKey: key, queryFn: () => new Promise<Track[]>((resolve) => { finish = resolve }) }).catch(() => undefined)
    await toggleLibrary(sc(true))
    finish([sc(true)])
    await pending
    const next = await queryClient.fetchQuery({ queryKey: key, queryFn: async () => [], staleTime: 60_000 })
    expect(next).toEqual([])
  })

  test('isInLibrary for SoundCloud follows liked only', () => {
    expect(isInLibrary(sc(false))).toBe(false)
    expect(isInLibrary(sc(true))).toBe(true)
  })

  test("likeLabel speaks each service's language", () => {
    expect([likeLabel(vkTrack, false), likeLabel(vkTrack, true)]).toEqual(['Добавить в Мою музыку', 'Удалить из Моей музыки'])
    expect([likeLabel(sc(false), false), likeLabel(sc(true), true)]).toEqual(['Нравится', 'Убрать из лайков'])
  })

  test('deleting an owned VK track clears isInLibrary until restored', async () => {
    const ownVk = { id: 99, ownerId: 1, key: '1_99', liked: false } as Track
    expect(isInLibrary(ownVk)).toBe(true)
    await toggleLibrary(ownVk)
    expect(isInLibrary(ownVk)).toBe(false)
    expect(h.toasts[0]).toMatchObject({ m: 'Удалено из Моей музыки', action: { label: 'Вернуть' } })
    h.toasts[0].action!.run()
    await vi.waitFor(() => expect(isInLibrary(ownVk)).toBe(true))
  })

  test('deleting a catalog VK track picks the exact releaseId/duration copy and never deletes another release', async () => {
    const rel1 = { id: 101, ownerId: 1, key: '1_101', artist: 'Artist', title: 'Song', duration: 101, releaseId: 'rel_1', liked: true } as Track
    const rel2 = { id: 102, ownerId: 1, key: '1_102', artist: 'Artist', title: 'Song', duration: 100, releaseId: 'rel_2', liked: true } as Track
    h.vk.tracks = [rel1, rel2]
    const catalogRel2 = { id: 502, ownerId: 99, key: '99_502', artist: 'Artist', title: 'Song', duration: 100, releaseId: 'rel_2', liked: true } as Track

    await toggleLibrary(catalogRel2)
    expect(h.vk.deleted.map((x) => x.key)).toEqual(['1_102'])

    h.vk.deleted.length = 0
    h.vk.tracks = [rel1]
    const catalogRel3 = { id: 503, ownerId: 99, key: '99_503', artist: 'Artist', title: 'Song', duration: 100, releaseId: 'rel_3', liked: true } as Track
    await toggleLibrary(catalogRel3)
    expect(h.vk.deleted).toEqual([])
    expect(h.toasts.at(-1)?.kind).toBe('error')

    // Without releaseId, closest duration wins (100 over 101)
    h.vk.deleted.length = 0
    const dur101 = { id: 201, ownerId: 1, key: '1_201', artist: 'Artist', title: 'Song', duration: 101, liked: true } as Track
    const dur100 = { id: 202, ownerId: 1, key: '1_202', artist: 'Artist', title: 'Song', duration: 100, liked: true } as Track
    h.vk.tracks = [dur101, dur100]
    await toggleLibrary({ id: 602, ownerId: 99, key: '99_602', artist: 'Artist', title: 'Song', duration: 100, liked: true } as Track)
    expect(h.vk.deleted.map((x) => x.key)).toEqual(['1_202'])

    // Partial page-1 cache without releaseId must NOT shadow an exact releaseId on page 2
    h.vk.deleted.length = 0
    clearDeletedOwnKeys()
    queryClient.setQueryData(['tracks', 1], { pages: [{ items: [dur101] }], pageParams: [0] })
    h.vk.tracks = [dur101, rel2]
    await toggleLibrary(catalogRel2)
    expect(h.vk.deleted.map((x) => x.key)).toEqual(['1_102'])

    // Clean vs explicit tie-breaker when duration and title match without releaseId
    h.vk.deleted.length = 0
    queryClient.clear()
    const cleanCopy = { id: 301, ownerId: 1, key: '1_301', artist: 'Artist', title: 'Song', duration: 100, explicit: false, liked: true } as Track
    const explicitCopy = { id: 302, ownerId: 1, key: '1_302', artist: 'Artist', title: 'Song', duration: 100, explicit: true, liked: true } as Track
    h.vk.tracks = [cleanCopy, explicitCopy]
    await toggleLibrary({ id: 702, ownerId: 99, key: '99_702', artist: 'Artist', title: 'Song', duration: 100, explicit: true, liked: true } as Track)
    expect(h.vk.deleted.map((x) => x.key)).toEqual(['1_302'])
  })

  test('YouTube like shares state across Liked/LL views and rolls back cleanly on server error', async () => {
    const ytTrack = { service: 'youtube', youtubeId: 'dQw4w9WgXcQ', id: 1, ownerId: 0, key: 'yt_dQw4w9WgXcQ', artist: 'Ch', title: 'Clip', duration: 200, urlFetchedAt: 0, explicit: false, artists: [], playable: true, hasLyrics: false, liked: false } as Track
    useYtLocal.getState().rememberServerLiked([ytTrack])
    expect(isInLibrary(ytTrack)).toBe(true)

    useYtLocal.setState({ liked: [], serverLikedKeys: {}, likedOverrides: {} })
    h.yt.setLiked.mockRejectedValueOnce(new Error('HTTP 500'))
    await toggleLibrary(ytTrack)
    expect(h.updates).toEqual([
      ['yt_dQw4w9WgXcQ', { liked: true }],
      ['yt_dQw4w9WgXcQ', { liked: false }],
    ])
    expect(isInLibrary(ytTrack)).toBe(false)
    expect(h.toasts.at(-1)?.kind).toBe('error')
  })
})
