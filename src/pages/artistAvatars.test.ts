import { QueryClient } from '@tanstack/react-query'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { scKeys } from '../sc/queries'
import { spKeys } from '../spotify/queries'
import {
  clearArtistAvatarCache,
  findAvatarInQueryCache,
  isCollabArtist,
  isValidAvatarUrl,
  normalizeArtistName,
  rankedArtistHistoryLookup,
  resolveArtistAvatar,
  resolveArtistAvatarsBatch,
  selectArtistAvatarLayers,
  type ArtistAvatarDeps,
  type ArtistHistoryEntry,
} from './artistAvatars'

function makeDeps(overrides: Partial<ArtistAvatarDeps> = {}): ArtistAvatarDeps {
  return {
    queryClient: new QueryClient(),
    activeService: 'vk',
    spotifyReady: false,
    spotifyChecking: false,
    scReady: false,
    scChecking: false,
    spGetArtist: vi.fn(async () => null),
    spSearch: vi.fn(async () => ({ artists: [] })),
    scGetUser: vi.fn(async () => null),
    scSearch: vi.fn(async () => ({ users: [] })),
    ytSearch: vi.fn(async () => ({ channels: [] })),
    ...overrides,
  }
}

beforeEach(() => {
  clearArtistAvatarCache()
})

describe('artistAvatars — collab detection & URL validation', () => {
  test('detects multi-artist collab strings and preserves solo artist names', () => {
    expect(isCollabArtist('умрувмае, whoisnewell')).toBe(true)
    expect(isCollabArtist('Drake feat. Rihanna')).toBe(true)
    expect(isCollabArtist('Drake ft. Rihanna')).toBe(true)
    expect(isCollabArtist('Drake ft Rihanna')).toBe(true)
    expect(isCollabArtist('Drake (feat. Rihanna)')).toBe(true)
    expect(isCollabArtist('Drake & 21 Savage')).toBe(true)
    expect(isCollabArtist('Skrillex x Fred again..')).toBe(true)
    expect(isCollabArtist('M83 × Anthony Gonzalez')).toBe(true)

    expect(isCollabArtist('The Weeknd')).toBe(false)
    expect(isCollabArtist('Lil Nas X')).toBe(false)
    expect(isCollabArtist('Charli XCX')).toBe(false)
    expect(isCollabArtist('AC/DC')).toBe(false)
    expect(isCollabArtist('R&B')).toBe(false)
    expect(isCollabArtist('XXXL')).toBe(false)
    expect(isCollabArtist('умрувмае')).toBe(false)
    expect(isCollabArtist('Земфира')).toBe(false)
  })

  test('validates real image URLs and rejects default_avatar or unsupported schemes', () => {
    expect(isValidAvatarUrl('https://i.scdn.co/image/ab6761610000e5eb1234')).toBe(true)
    expect(isValidAvatarUrl('http://cdn.example/a.jpg')).toBe(true)
    expect(isValidAvatarUrl('data:image/webp;base64,AAAA')).toBe(true)
    expect(isValidAvatarUrl('https://a1.sndcdn.com/images/default_avatar_large.png')).toBe(false)
    expect(isValidAvatarUrl('https://cdn.example/DEFAULT_AVATAR.jpg')).toBe(false)
    expect(isValidAvatarUrl('file:///c:/avatar.png')).toBe(false)
    expect(isValidAvatarUrl('javascript:alert(1)')).toBe(false)
    expect(isValidAvatarUrl('')).toBe(false)
    expect(isValidAvatarUrl(undefined)).toBe(false)
  })
})

describe('artistAvatars — batched local history cover & metadata lookup', () => {
  test('resolves newest valid cover in slices of 128, records service + Spotify artist id, and stops early', () => {
    const tail: ArtistHistoryEntry = {
      get artist(): string {
        throw new Error('should not scan past last match')
      },
      title: 'Tail',
    }
    const spId = '1Xyo4u8uXC1ZmMpatF05PJ'
    const history: ArtistHistoryEntry[] = [
      {
        artist: 'The Weeknd',
        title: 'Starboy',
        service: 'spotify',
        artists: [{ id: spId, name: 'The Weeknd' }],
        cover: { s: 'https://i.scdn.co/s1', m: 'https://i.scdn.co/m1', l: 'https://i.scdn.co/l1' },
      },
      ...Array.from({ length: 127 }, (_, i) => ({
        artist: `Other ${i}`,
        title: 'Track',
        cover: { s: 'https://cdn/s', m: 'https://cdn/m', l: 'https://cdn/l' },
      })),
      {
        artist: 'The Weeknd',
        title: 'Old Track',
        cover: { s: 'https://cdn/old-s', m: 'https://cdn/old-m', l: 'https://cdn/old-l' },
      },
      {
        artist: 'Умрувмае, whoisnewell',
        title: 'Collab',
        service: 'vk',
        cover: {
          s: 'https://vk/default_avatar.png',
          m: 'https://vk/collab-cover.jpg',
          l: 'https://vk/collab-l.jpg',
        },
      },
      tail,
    ]

    const lookup = rankedArtistHistoryLookup(history, ['the  weeknd', 'умрувмае, whoisnewell'])
    expect(lookup.step()).toBe(false)
    expect(lookup.entries.get(normalizeArtistName('The Weeknd'))).toEqual({
      cover: 'https://i.scdn.co/m1',
      services: ['spotify'],
      spotifyArtistId: spId,
    })

    expect(lookup.step()).toBe(true)
    expect(lookup.entries.get(normalizeArtistName('умрувмае, whoisnewell'))).toEqual({
      cover: 'https://vk/collab-cover.jpg',
      services: ['vk'],
    })
    // Calling step again is a no-op and never touches tail
    expect(lookup.step()).toBe(true)
  })

  test('skips invalid/default_avatar covers and captures YouTube channelAvatar', () => {
    const history: ArtistHistoryEntry[] = [
      {
        artist: 'Band',
        title: 'NoArt',
        service: 'sc',
        cover: { s: 'https://a1.sndcdn.com/default_avatar_large.png', m: 'file:///bad.png', l: '' },
      },
      {
        artist: 'Band',
        title: 'GoodArt',
        service: 'youtube',
        channelId: 'UC12345',
        channelAvatar: 'https://yt3.ggpht.com/chan-avatar.jpg',
        cover: { s: 'https://i.ytimg.com/vi/abc/mqdefault.jpg', m: '', l: '' },
      },
    ]
    const lookup = rankedArtistHistoryLookup(history, ['Band'])
    expect(lookup.step()).toBe(true)
    expect(lookup.entries.get('band')).toEqual({
      cover: 'https://i.ytimg.com/vi/abc/mqdefault.jpg',
      channelAvatar: 'https://yt3.ggpht.com/chan-avatar.jpg',
      services: ['sc', 'youtube'],
      youtubeChannelId: 'UC12345',
    })
  })

  test('keeps scanning recent metadata window for solo artists after finding a VK cover so Spotify IDs & YouTube channel avatars are not missed', () => {
    const spId = '63MQldklfxkjYDoUE4Tppz'
    const history: ArtistHistoryEntry[] = [
      {
        artist: 'M83',
        title: 'Midnight City (VK)',
        service: 'vk',
        cover: { s: 'https://vk/s.jpg', m: 'https://vk/newest-cover.jpg', l: 'https://vk/l.jpg' },
      },
      {
        artist: 'M83',
        title: 'Wait (Spotify)',
        service: 'spotify',
        artists: [{ id: spId, name: 'M83' }],
        cover: { s: 'https://i.scdn.co/s', m: 'https://i.scdn.co/older-cover', l: 'https://i.scdn.co/l' },
      },
    ]
    const lookup = rankedArtistHistoryLookup(history, ['M83'])
    expect(lookup.step()).toBe(true)
    expect(lookup.entries.get('m83')).toEqual({
      cover: 'https://vk/newest-cover.jpg',
      services: ['vk', 'spotify'],
      spotifyArtistId: spId,
    })

    // Also verifies VK cover followed by YouTube track captures youtube service + channelAvatar
    const ytHistory: ArtistHistoryEntry[] = [
      {
        artist: 'Radiohead',
        title: 'Creep',
        service: 'vk',
        cover: { s: '', m: ' https://vk/creep.jpg ', l: '' },
      },
      {
        artist: 'Radiohead',
        title: 'Nude',
        service: 'youtube',
        channelId: 'UCq19-LqvG35A-30oyAiPiqA',
        channelAvatar: 'https://yt3.ggpht.com/rh.jpg',
        cover: { s: '', m: 'https://i.ytimg.com/vi/x/hq.jpg', l: '' },
      },
    ]
    const ytLookup = rankedArtistHistoryLookup(ytHistory, ['Radiohead'])
    expect(ytLookup.step()).toBe(true)
    expect(ytLookup.entries.get('radiohead')).toEqual({
      cover: 'https://vk/creep.jpg',
      channelAvatar: 'https://yt3.ggpht.com/rh.jpg',
      services: ['vk', 'youtube'],
      youtubeChannelId: 'UCq19-LqvG35A-30oyAiPiqA',
    })
  })

  test('never scans history when artist list is empty', () => {
    const tail: ArtistHistoryEntry = {
      get artist(): string {
        throw new Error('unnecessary scan')
      },
      title: 'X',
    }
    expect(rankedArtistHistoryLookup([tail], []).step()).toBe(true)
  })
})

describe('artistAvatars — cache & service API resolution', () => {
  test('never calls any API for collab artist strings', async () => {
    const deps = makeDeps({ spotifyReady: true, scReady: true, activeService: 'spotify' })
    const photo = await resolveArtistAvatar('умрувмае, whoisnewell', { services: ['spotify'] }, deps)
    expect(photo).toBeNull()
    expect(deps.spGetArtist).not.toHaveBeenCalled()
    expect(deps.spSearch).not.toHaveBeenCalled()
    expect(deps.scSearch).not.toHaveBeenCalled()
    expect(deps.ytSearch).not.toHaveBeenCalled()
  })

  test('resolves from QueryClient cache (Spotify artists / SC users) with 0 network calls', async () => {
    const qc = new QueryClient()
    qc.setQueryData(spKeys.artists(), [
      { id: '1Xyo4u8uXC1ZmMpatF05PJ', name: 'The Weeknd', avatar: 'https://i.scdn.co/image/weeknd' },
    ])
    qc.setQueryData(scKeys.search('bladee'), {
      tracks: [],
      playlists: [],
      users: [
        { id: 1, name: 'Bladee Official', avatar: 'https://i1.sndcdn.com/fuzzy.jpg' },
        { id: 2, name: 'Bladee', avatar: 'https://i1.sndcdn.com/default_avatar_large.png' },
        { id: 3, name: 'bladee', avatar: 'https://i1.sndcdn.com/real-bladee.jpg' },
      ],
    })
    const deps = makeDeps({ queryClient: qc, spotifyReady: true, scReady: true })

    expect(await resolveArtistAvatar('the weeknd', undefined, deps)).toBe('https://i.scdn.co/image/weeknd')
    expect(await resolveArtistAvatar('Bladee', undefined, deps)).toBe('https://i1.sndcdn.com/real-bladee.jpg')
    expect(deps.spSearch).not.toHaveBeenCalled()
    expect(deps.scSearch).not.toHaveBeenCalled()
  })

  test('uses Spotify getArtist when spotifyArtistId is known and rejects fuzzy mismatches', async () => {
    const spId = '3TVXtAsR1Inumwj472S9r4'
    const deps = makeDeps({
      spotifyReady: true,
      activeService: 'spotify',
      spGetArtist: vi.fn(async (id: string) =>
        id === spId ? { artist: { id, name: 'Drake', avatar: 'https://i.scdn.co/image/drake' } } : null,
      ),
    })

    const hit = await resolveArtistAvatar('Drake', { services: ['spotify'], spotifyArtistId: spId }, deps)
    expect(hit).toBe('https://i.scdn.co/image/drake')
    expect(deps.spGetArtist).toHaveBeenCalledTimes(1)
    expect(deps.spSearch).not.toHaveBeenCalled()
  })

  test('rejects fuzzy matches and default_avatar on Spotify & SoundCloud search', async () => {
    const deps = makeDeps({
      spotifyReady: true,
      scReady: true,
      activeService: 'vk',
      spSearch: vi.fn(async () => ({
        artists: [
          { id: '1', name: 'Drake Bell', avatar: 'https://i.scdn.co/image/bell' },
          { id: '2', name: 'Drakeo the Ruler', avatar: 'https://i.scdn.co/image/drakeo' },
        ],
      })),
      scSearch: vi.fn(async () => ({
        users: [
          { id: 10, name: 'Drake', avatar: 'https://a1.sndcdn.com/images/default_avatar_large.png' },
          { id: 11, name: 'Drake Fan Club', avatar: 'https://i1.sndcdn.com/fan.jpg' },
        ],
      })),
    })

    const res = await resolveArtistAvatar('Drake', { services: ['vk'] }, deps)
    expect(res).toBeNull()
    // VK played artist checked both connected Spotify and connected SoundCloud
    expect(deps.spSearch).toHaveBeenCalledTimes(1)
    expect(deps.scSearch).toHaveBeenCalledTimes(1)
    // Negative cache prevents re-querying on second call
    expect(await resolveArtistAvatar('drake', { services: ['vk'] }, deps)).toBeNull()
    expect(deps.spSearch).toHaveBeenCalledTimes(1)
    expect(deps.scSearch).toHaveBeenCalledTimes(1)
  })

  test('for VK-played artist, checks connected Spotify or SoundCloud; skips Spotify when not ready', async () => {
    const deps = makeDeps({
      spotifyReady: false,
      scReady: true,
      activeService: 'vk',
      scSearch: vi.fn(async () => ({
        users: [{ id: 77, name: 'PHARAOH', avatar: 'https://i1.sndcdn.com/pharaoh.jpg' }],
      })),
    })

    const photo = await resolveArtistAvatar('Pharaoh', { services: ['vk'] }, deps)
    expect(photo).toBe('https://i1.sndcdn.com/pharaoh.jpg')
    expect(deps.spSearch).not.toHaveBeenCalled()
    expect(deps.scSearch).toHaveBeenCalledTimes(1)
    expect(deps.ytSearch).not.toHaveBeenCalled()
  })

  test('checks YouTube ONLY when active service is youtube or artist was played on youtube, stripping " - Topic"', async () => {
    const ytSearch = vi.fn(async () => ({
      channels: [
        { id: 'UC1', name: 'M83 Live', avatar: 'https://yt3.ggpht.com/wrong.jpg' },
        { id: 'UC2', name: 'M83 - Topic', avatar: 'https://yt3.ggpht.com/m83-topic.jpg' },
      ],
    }))
    const depsVk = makeDeps({ activeService: 'vk', ytSearch })
    expect(await resolveArtistAvatar('M83', { services: ['vk'] }, depsVk)).toBeNull()
    expect(ytSearch).not.toHaveBeenCalled()

    clearArtistAvatarCache()
    const depsYt = makeDeps({ activeService: 'vk', ytSearch })
    expect(await resolveArtistAvatar('M83', { services: ['youtube'] }, depsYt)).toBe('https://yt3.ggpht.com/m83-topic.jpg')
    expect(ytSearch).toHaveBeenCalledTimes(1)
  })

  test('uses history YouTube channelAvatar directly without ytSearch network call', async () => {
    const deps = makeDeps({ activeService: 'youtube' })
    const photo = await resolveArtistAvatar(
      'Radiohead',
      { services: ['youtube'], channelAvatar: 'https://yt3.ggpht.com/radiohead.jpg' },
      deps,
    )
    expect(photo).toBe('https://yt3.ggpht.com/radiohead.jpg')
    expect(deps.ytSearch).not.toHaveBeenCalled()
  })

  test('deduplicates concurrent in-flight requests and caches hits across re-renders', async () => {
    let resolveSearch!: (v: { artists: { id: string; name: string; avatar?: string }[] }) => void
    const spSearch = vi.fn(
      () => new Promise<{ artists: { id: string; name: string; avatar?: string }[] }>((r) => { resolveSearch = r }),
    )
    const deps = makeDeps({ spotifyReady: true, activeService: 'spotify', spSearch })

    const p1 = resolveArtistAvatar('Daft Punk', { services: ['spotify'] }, deps)
    const p2 = resolveArtistAvatar('  daft   punk ', { services: ['spotify'] }, deps)
    expect(spSearch).toHaveBeenCalledTimes(1)

    resolveSearch({ artists: [{ id: '4tZwfgrHOc3mvqYlEYSvVi', name: 'Daft Punk', avatar: 'https://i.scdn.co/daft' }] })
    expect(await Promise.all([p1, p2])).toEqual(['https://i.scdn.co/daft', 'https://i.scdn.co/daft'])

    // Cached hit makes 0 extra network calls
    expect(await resolveArtistAvatar('Daft Punk', { services: ['spotify'] }, deps)).toBe('https://i.scdn.co/daft')
    expect(spSearch).toHaveBeenCalledTimes(1)
  })

  test('throttles batch concurrency to at most 3 and stops starting new lookups on abort', async () => {
    let active = 0
    let maxActive = 0
    const releases: Array<() => void> = []
    const spSearch = vi.fn(
      (q: string) =>
        new Promise<{ artists: { id: string; name: string; avatar?: string }[] }>((resolve) => {
          active++
          maxActive = Math.max(maxActive, active)
          releases.push(() => {
            active--
            resolve({ artists: [{ id: q, name: q, avatar: `https://i.scdn.co/${q}` }] })
          })
        }),
    )
    const deps = makeDeps({ spotifyReady: true, activeService: 'spotify', spSearch })
    const controller = new AbortController()
    const resolved: [string, string | null][] = []

    const batch = resolveArtistAvatarsBatch(
      ['A1', 'A2', 'A3', 'A4', 'A5'].map((artist) => ({ artist })),
      controller.signal,
      (key, url) => resolved.push([key, url]),
      deps,
    )

    // Allow microtasks to schedule initial workers
    await Promise.resolve()
    expect(maxActive).toBeLessThanOrEqual(3)
    expect(maxActive).toBeGreaterThanOrEqual(2)

    // Abort before releasing in-flight workers so queued A4/A5 never start
    controller.abort()
    while (releases.length) releases.shift()!()
    await batch

    expect(spSearch.mock.calls.length).toBeLessThanOrEqual(3)
    expect(resolved).toEqual([])
  })

  test('clears negative cache entries when a service signs in later while preserving positive hits and without re-querying already-failed providers', async () => {
    const spSearch = vi.fn(async () => ({ artists: [] as Array<{ id: string; name: string; avatar?: string }> }))
    const scSearch = vi.fn(async () => ({
      users: [{ id: 1, name: 'Zemfira', avatar: 'https://i1.sndcdn.com/zemfira.jpg' }],
    }))
    // First Spotify is signed in and misses; SC is offline
    const spOnlyDeps = makeDeps({ spotifyReady: true, scReady: false, activeService: 'vk', spSearch, scSearch })
    expect(await resolveArtistAvatar('Zemfira', { services: ['vk'] }, spOnlyDeps)).toBeNull()
    expect(spSearch).toHaveBeenCalledTimes(1)
    expect(scSearch).not.toHaveBeenCalled()

    // Later SoundCloud signs in: queries ONLY SoundCloud, does NOT re-query failed Spotify!
    const bothDeps = makeDeps({ spotifyReady: true, scReady: true, activeService: 'vk', spSearch, scSearch })
    expect(await resolveArtistAvatar('Zemfira', { services: ['vk'] }, bothDeps)).toBe('https://i1.sndcdn.com/zemfira.jpg')
    expect(spSearch).toHaveBeenCalledTimes(1)
    expect(scSearch).toHaveBeenCalledTimes(1)
  })

  test('re-checks YouTube when activeService switches to youtube or history gains channelAvatar after an earlier offline miss', async () => {
    const ytSearch = vi.fn(async () => ({
      channels: [{ id: 'UC9', name: 'Boards of Canada - Topic', avatar: 'https://yt3.ggpht.com/boc.jpg' }],
    }))
    const offlineVk = makeDeps({ activeService: 'vk', spotifyReady: false, scReady: false, ytSearch })
    expect(await resolveArtistAvatar('Boards of Canada', { services: ['vk'] }, offlineVk)).toBeNull()
    expect(ytSearch).not.toHaveBeenCalled()

    // Switching activeService to youtube resolves without being stuck on stale negative cache
    const onYt = makeDeps({ activeService: 'youtube', spotifyReady: false, scReady: false, ytSearch })
    expect(await resolveArtistAvatar('Boards of Canada', { services: ['vk'] }, onYt)).toBe('https://yt3.ggpht.com/boc.jpg')
    expect(ytSearch).toHaveBeenCalledTimes(1)
  })

  test('prioritizes played service (with exact Spotify ID) over activeService when active is YouTube', async () => {
    const spId = '1Xyo4u8uXC1ZmMpatF05PJ'
    const spGetArtist = vi.fn(async () => ({
      artist: { id: spId, name: 'The Weeknd', avatar: 'https://i.scdn.co/image/weeknd-exact' },
    }))
    const ytSearch = vi.fn(async () => ({
      channels: [{ id: 'UC1', name: 'The Weeknd', avatar: 'https://yt3.ggpht.com/weeknd-yt.jpg' }],
    }))
    const deps = makeDeps({
      activeService: 'youtube',
      spotifyReady: true,
      spGetArtist,
      ytSearch,
    })

    const photo = await resolveArtistAvatar('The Weeknd', { services: ['spotify'], spotifyArtistId: spId }, deps)
    expect(photo).toBe('https://i.scdn.co/image/weeknd-exact')
    expect(spGetArtist).toHaveBeenCalledTimes(1)
    expect(ytSearch).not.toHaveBeenCalled()
  })

  test('reads real YouTube useInfiniteQuery cache pages (yt-search, yt-entity channel-detail, yt-home) and ignores playlist-detail headers', () => {
    const qc = new QueryClient()
    qc.setQueryData(['yt-search', 'm83', 'relevance', 'any', 'any', 'all'], {
      pages: [
        {
          videos: [],
          playlists: [],
          channels: [{ id: 'UC2', name: 'M83 - Topic', avatar: 'https://yt3.ggpht.com/m83-inf.jpg' }],
          continuation: null,
        },
      ],
      pageParams: [undefined],
    })
    qc.setQueryData(['yt-entity', 'playlist-detail', 'PL123', '', ''], {
      pages: [
        {
          title: 'Daft Punk',
          avatar: 'https://yt3.ggpht.com/wrong-playlist-avatar.jpg',
          videos: [],
        },
      ],
      pageParams: [undefined],
    })
    qc.setQueryData(['yt-entity', 'channel-detail', 'UC777', '', ''], {
      pages: [
        {
          title: 'Kavinsky',
          avatar: 'https://yt3.ggpht.com/kavinsky-chan.jpg',
          videos: [],
        },
      ],
      pageParams: [undefined],
    })
    qc.setQueryData(['yt-home', 'guest', 'music', ''], {
      pages: [
        {
          items: [{ artist: 'Justice - Topic', channelAvatar: 'https://yt3.ggpht.com/justice-home.jpg' }],
          shelves: [],
        },
      ],
      pageParams: [undefined],
    })

    // Disallowed when allowYouTube is false
    expect(findAvatarInQueryCache(qc, 'M83', { allowYouTube: false })).toBeNull()
    // Allowed when allowYouTube is true
    expect(findAvatarInQueryCache(qc, 'M83', { allowYouTube: true })).toBe('https://yt3.ggpht.com/m83-inf.jpg')
    expect(findAvatarInQueryCache(qc, 'Kavinsky', { allowYouTube: true })).toBe('https://yt3.ggpht.com/kavinsky-chan.jpg')
    expect(findAvatarInQueryCache(qc, 'Justice', { allowYouTube: true })).toBe('https://yt3.ggpht.com/justice-home.jpg')
    // Playlist header with matching title must NOT be misidentified as an artist avatar
    expect(findAvatarInQueryCache(qc, 'Daft Punk', { allowYouTube: true })).toBeNull()
  })

  test('selectArtistAvatarLayers smoothly transitions fallbackCover -> photo -> onError -> ArtistMark without flashing initials', () => {
    const cover = 'https://vk/cover.jpg'
    const photo = 'https://i.scdn.co/photo.jpg'

    // 1. Cover shown while photo is still fetching
    expect(selectArtistAvatarLayers(undefined, cover, {}, {})).toEqual({ primary: cover })
    // 2. Cover loaded, then photo resolves asynchronously -> keeps cover as underlay until photo loads
    expect(selectArtistAvatarLayers(photo, cover, {}, { [cover]: true })).toEqual({ primary: photo, underlay: cover })
    // 3. Photo finishes loading -> underlay removed
    expect(selectArtistAvatarLayers(photo, cover, {}, { [cover]: true, [photo]: true })).toEqual({ primary: photo })
    // 4. Photo fails onError -> falls back cleanly to cover
    expect(selectArtistAvatarLayers(photo, cover, { [photo]: true }, { [cover]: true })).toEqual({ primary: cover })
    // 5. Both fail -> empty layers (renders <ArtistMark />)
    expect(selectArtistAvatarLayers(photo, cover, { [photo]: true, [cover]: true }, {})).toEqual({})
    // 6. Photo already cached on mount -> does NOT unnecessarily mount underlay cover
    expect(selectArtistAvatarLayers(photo, cover, {}, {})).toEqual({ primary: photo })
  })
})
