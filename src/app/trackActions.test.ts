import { beforeEach, expect, test, vi } from 'vitest'
import type { Playlist, Track } from '../vk/models'

const h = vi.hoisted(() => ({
  queue: null as { order: number[]; pos: number } | null,
  remove: vi.fn(),
  next: vi.fn(),
  radio: vi.fn(),
  played: [] as Track[][],
  playNext: [] as Track[][],
  addToQueue: [] as Track[][],
  spPlaylistTracks: [] as Track[],
  vkPages: [] as { items: Track[]; count: number }[],
}))

vi.mock('../player/store', () => ({
  usePlayer: {
    getState: () => ({
      queue: h.queue,
      playRadio: h.radio,
      removeFromQueue: h.remove,
      playNextFromQueue: h.next,
      playList: (tracks: Track[]) => void h.played.push(tracks),
      playNext: (tracks: Track[]) => void h.playNext.push(tracks),
      addToQueue: (tracks: Track[]) => void h.addToQueue.push(tracks),
    }),
  },
}))
vi.mock('../spotify/api', () => ({
  getPlaylistOrAlbum: async () => ({ playlist: {}, tracks: h.spPlaylistTracks }),
  setPlaylistSaved: async () => {},
  setAlbumSaved: async () => {},
}))
vi.mock('../vk/api', async (orig) => {
  const actual = await orig<typeof import('../vk/api')>()
  return {
    ...actual,
    getPlaylistTracks: async (_p: Playlist, offset = 0) => {
      const idx = Math.floor(offset / 500)
      return h.vkPages[idx] ?? { items: [], count: 0 }
    },
  }
})

const { queryClient } = await import('./queryClient')
const { spKeys } = await import('../spotify/queries')
const { isSpotifySaved, loadPlaylistTracks, playlistMenuItems, trackMenuItems } = await import('./trackActions')

beforeEach(() => {
  queryClient.clear()
  h.queue = null
  h.remove.mockClear()
  h.next.mockClear()
  h.played.length = 0
  h.playNext.length = 0
  h.addToQueue.length = 0
  h.spPlaylistTracks = []
  h.vkPages = []
})

test('an old queue menu cannot remove the now-playing track or edit a replacement queue', () => {
  const song = { id: 8, key: '5_8', playable: true, artists: [], title: 'T' } as unknown as Track
  const order = [0, 1, 2]
  h.queue = { order, pos: 0 }
  const menu = trackMenuItems(song, { queuePos: 1, inNowPlaying: true })
  const remove = menu.find((it) => it.label === 'Убрать из очереди')!.onSelect!
  const next = menu.find((it) => it.label === 'Играть следующим')!.onSelect!
  h.queue = { order, pos: 1 }
  remove()
  next()
  h.queue = { order: [0, 2, 1], pos: 0 }
  remove()
  next()
  expect(h.remove).not.toHaveBeenCalled()
  expect(h.next).not.toHaveBeenCalled()
  h.queue = { order, pos: 2 }
  remove()
  next()
  expect(h.remove).toHaveBeenCalledWith(1)
  expect(h.next).toHaveBeenCalledWith(1)
})

const labels = (t: Track) => trackMenuItems(t).flatMap((i) => ('label' in i && i.label ? [i.label] : []))

test("a SoundCloud track's menu has no VK-only items", () => {
  const t = { service: 'sc', id: 402, ownerId: 5, key: 'sc_402', artist: 'A', title: 'T', duration: 1, urlFetchedAt: 0, explicit: false, artists: [{ id: '5', name: 'A' }], playable: true, hasLyrics: false, liked: false, permalink: 'https://soundcloud.com/a/t', album: { id: 1, ownerId: 1, title: 'x' } } as Track
  const got = labels(t)
  for (const vkOnly of ['Добавить в плейлист', 'Отправить другу', 'Перейти к альбому', 'Добавить в Мою музыку']) expect(got).not.toContain(vkOnly)
  expect(got).toContain('Нравится')
  expect(got).toContain('Открыть в SoundCloud')
  expect(got).toContain('Скопировать ссылку')
  expect(labels({ ...t, liked: true })).toContain('Убрать из лайков')
})

test("every service's track menu offers a Alcyrel album", async () => {
  const vkTrack = { id: 1, ownerId: 5, key: '5_1', artist: 'A', title: 'T', duration: 1, urlFetchedAt: 0, explicit: false, artists: [], playable: true, hasLyrics: false, liked: false } as Track
  for (const t of [vkTrack, { ...vkTrack, service: 'sc', key: 'sc_1', permalink: 'https://soundcloud.com/a/t' } as Track]) {
    const item = trackMenuItems(t).find((i) => i.label === 'Добавить в альбом Alcyrel')
    expect(item?.submenu).toBeDefined()
    expect((await item!.submenu!())[0].label).toBe('Новый альбом…')
  }
})

test('playlistMenuItems enables on-demand playback for cards (tracks=undefined) and reflects cached Spotify library state', async () => {
  const spId = '37i9dQZF1DXcBWIGoYBM5M'
  const spPlaylist: Playlist = {
    service: 'spotify',
    id: 1,
    spotifyId: spId,
    ownerId: 0,
    title: 'Today Top Hits',
    count: 1,
    covers: [],
    isOwn: false,
    isFollowed: false,
    canEdit: false,
    type: 'playlist',
  }
  const spTrack = { service: 'spotify', spotifyId: '4cOdK2wGLETKBW3PvgPWqT', id: 1, ownerId: 0, key: 'sp_4cOdK2wGLETKBW3PvgPWqT', artist: 'A', title: 'T', duration: 100, urlFetchedAt: 0, explicit: false, artists: [], playable: true, hasLyrics: false, liked: false } as Track
  h.spPlaylistTracks = [spTrack]

  // When tracks is undefined (from a card or sidebar), Play/Next/Queue are enabled and fetch tracks on demand.
  const menuFromCard = playlistMenuItems(spPlaylist, undefined)
  const playItem = menuFromCard.find((i) => 'label' in i && i.label === 'Играть')
  expect(playItem?.disabled).toBe(false)
  await playItem?.onSelect?.()
  expect(h.played).toEqual([[spTrack]])

  // When tracks is explicitly empty [], playback actions are disabled.
  const menuEmpty = playlistMenuItems(spPlaylist, [])
  expect(menuEmpty.find((i) => 'label' in i && i.label === 'Играть')?.disabled).toBe(true)

  // Before caching in myPlaylists, menu offers "Сохранить плейлист"; once cached, offers "Убрать из медиатеки".
  expect(menuFromCard.some((i) => 'label' in i && i.label === 'Сохранить плейлист')).toBe(true)
  queryClient.setQueryData(spKeys.myPlaylists(), [spPlaylist])
  const menuSaved = playlistMenuItems(spPlaylist, undefined)
  expect(menuSaved.some((i) => 'label' in i && i.label === 'Убрать из медиатеки')).toBe(true)
})

test('YouTube track menu has exactly one Watch Later entry', () => {
  const ytTrack = {
    service: 'youtube',
    youtubeId: 'dQw4w9WgXcQ',
    id: 1,
    ownerId: 0,
    key: 'yt_dQw4w9WgXcQ',
    artist: 'Channel',
    title: 'Video',
    duration: 200,
    urlFetchedAt: 0,
    explicit: false,
    artists: [{ name: 'Channel' }],
    playable: true,
    hasLyrics: false,
    liked: false,
  } as Track
  const items = trackMenuItems(ytTrack)
  const wlItems = items.filter((i) => 'label' in i && i.label && /Смотреть позже/i.test(i.label))
  expect(wlItems).toHaveLength(1)
})

test('loadPlaylistTracks paginates VK playlists beyond 500 tracks', async () => {
  const mk = (n: number) => ({ id: n, ownerId: 1, key: `1_${n}`, artist: 'A', title: `T${n}`, duration: 100, urlFetchedAt: 0, explicit: false, artists: [], playable: true, hasLyrics: false, liked: false }) as Track
  h.vkPages = [
    { items: Array.from({ length: 500 }, (_, i) => mk(i + 1)), count: 525 },
    { items: Array.from({ length: 25 }, (_, i) => mk(501 + i)), count: 525 },
  ]
  const pl: Playlist = { id: 10, ownerId: 1, title: 'Big VK', count: 525, covers: [], isOwn: true, isFollowed: false, canEdit: true, type: 'playlist' }
  const loaded = await loadPlaylistTracks(pl)
  expect(loaded).toHaveLength(525)
  expect(loaded[0].key).toBe('1_1')
  expect(loaded[524].key).toBe('1_525')
})

test('isSpotifySaved recognizes albums cached in paginated spKeys.albumsPages beyond the first 50', () => {
  const album55: Playlist = {
    service: 'spotify',
    spotifyId: '55thAlbumId12345678901',
    id: 55,
    ownerId: 0,
    title: 'Deep Album',
    count: 10,
    covers: [],
    isOwn: false,
    isFollowed: false,
    canEdit: false,
    type: 'album',
  }
  expect(isSpotifySaved(album55)).toBe(false)
  queryClient.setQueryData(spKeys.albumsPages(), {
    pages: [{ items: [] }, { items: [album55] }],
    pageParams: [0, 50],
  })
  expect(isSpotifySaved(album55)).toBe(true)
})

test('track mix uses the selected VK, SoundCloud or Spotify track, not its surrounding list', () => {
  const song = { id: 21, ownerId: -7, key: '-7_21', artists: [], playable: true, title: 'Selected' } as unknown as Track
  for (const t of [song, { ...song, service: 'sc' as const }, { ...song, service: 'spotify' as const, spotifyId: '4cOdK2wGLETKBW3PvgPWqT' }]) {
    const found = trackMenuItems(t, { list: [song, t], index: 1 }).filter(i => i.label === 'Микс по треку')
    expect(found).toHaveLength(1)
    found[0].onSelect!()
    expect(h.radio).toHaveBeenLastCalledWith(t)
    expect(trackMenuItems({ ...t, playable: false }).find(i => i.label === 'Микс по треку')?.disabled).toBe(true)
  }
  expect(labels({ ...song, service: 'spotify' })).not.toContain('Микс по треку')
})

test('track and playlist menus offer download ONLY for VK and SoundCloud, never for Spotify or YouTube', () => {
  const vkTrack = { id: 1, ownerId: 5, key: '5_1', artist: 'A', title: 'T', duration: 1, urlFetchedAt: 0, explicit: false, artists: [], playable: true, hasLyrics: false, liked: false } as Track
  const scTrack = { ...vkTrack, service: 'sc' as const, key: 'sc_1', permalink: 'https://soundcloud.com/a/t' }
  const spTrack = { ...vkTrack, service: 'spotify' as const, spotifyId: '4cOdK2wGLETKBW3PvgPWqT', key: 'sp_1' }
  const ytTrack = { ...vkTrack, service: 'youtube' as const, youtubeId: 'dQw4w9WgXcQ', key: 'yt_1' }

  expect(labels(vkTrack)).toContain('Скачать трек')
  expect(labels(scTrack)).toContain('Скачать трек')
  expect(trackMenuItems({ ...vkTrack, playable: false }).find((i) => i.label === 'Скачать трек')?.disabled).toBe(true)
  expect(trackMenuItems({ ...scTrack, playable: false }).find((i) => i.label === 'Скачать трек')?.disabled).toBe(true)

  expect(labels(spTrack)).not.toContain('Скачать трек')
  expect(labels(ytTrack)).not.toContain('Скачать трек')

  const basePl: Playlist = { id: 10, ownerId: 5, title: 'Pl', count: 5, covers: [], isOwn: false, isFollowed: false, canEdit: false, type: 'playlist' }
  const plLabels = (p: Playlist) => playlistMenuItems(p, undefined).flatMap((i) => ('label' in i && i.label ? [i.label] : []))

  expect(plLabels(basePl)).toContain('Скачать плейлист')
  expect(plLabels({ ...basePl, service: 'sc' })).toContain('Скачать плейлист')
  expect(plLabels({ ...basePl, service: 'spotify', spotifyId: '37i9dQZF1DXcBWIGoYBM5M' })).not.toContain('Скачать плейлист')
  expect(plLabels({ ...basePl, service: 'youtube', youtubeId: 'PL123456' })).not.toContain('Скачать плейлист')
})

test('local downloaded track menu offers folder reveal and delete without remote service actions', () => {
  const localTrack = {
    id: 1,
    ownerId: 0,
    key: 'local_abc123',
    artist: 'Кино',
    title: 'Звезда по имени Солнце',
    duration: 225,
    urlFetchedAt: 0,
    explicit: false,
    artists: [{ name: 'Кино' }],
    playable: true,
    hasLyrics: false,
    liked: false,
    localPath: 'C:\\Users\\demo\\Music\\Alcyrel\\Кино - Звезда по имени Солнце.mp3',
  } as Track
  const got = labels(localTrack)
  expect(got).toContain('Показать в папке')
  expect(got).toContain('Удалить файл')
  expect(got).toContain('Найти исполнителя')
  expect(got).not.toContain('Скачать трек')
  expect(got).not.toContain('Микс по треку')
  expect(got).not.toContain('Отправить другу')
  expect(got).not.toContain('Добавить в Мою музыку')
})
