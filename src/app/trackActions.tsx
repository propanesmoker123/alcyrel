import { Clock3, Copy, Disc3, Download, ExternalLink, FolderOpen, Heart, ListEnd, ListPlus, ListX, Mic2, Plus, Radio, Send, SquarePlus, Trash2 } from 'lucide-react'
import type { MouseEvent } from 'react'
import { albumMenuItems } from '../albums/addMenu'
import { IconPlay } from '../components/Icons'
import { deleteLocalDownload, downloadPlaylist, downloadTrack, findDownloadedPath, isTrackDownloading, revealDownload } from '../lib/downloads'
import { fullTrackName } from '../lib/format'
import { isTauri } from '../lib/tauri'
import { usePlayer, type QueueSource } from '../player/store'
import * as sc from '../sc/api'
import { describeScError } from '../sc/errors'
import { openInSoundCloud } from '../sc/open'
import { scKeys } from '../sc/queries'
import * as spotify from '../spotify/api'
import { spKeys } from '../spotify/queries'
import * as vk from '../vk/api'
import { describeError } from '../vk/errors'
import { isLocalTrack, serviceOf, type Playlist, type Track } from '../vk/models'
import { toggleYouTubeWatchLater } from '../youtube/api'
import { useYtLocal } from '../youtube/localStore'
import { isInLibrary, likeLabel, toggleLibrary } from './library'
import { showMenu, type MenuItem } from './menu'
import { queryClient } from './queryClient'
import { artistRoute, useRouter } from './router'
import { useSheet } from './sheetStore'
import { toast } from './toast'
import { useUi } from './ui'

const ic = { size: 16, strokeWidth: 1.9 } as const

export const myPlaylistsKey = () => ['playlists', vk.getMeId()] as const

export async function myEditablePlaylists(): Promise<Playlist[]> {
  const data = await queryClient.fetchQuery({ queryKey: myPlaylistsKey(), queryFn: () => vk.getPlaylists(vk.getMeId(), 0, 200), staleTime: 60_000 })
  return data.items.filter((p) => p.canEdit)
}

export async function addTracksToPlaylist(p: Playlist, tracks: Track[]) {
  try {
    await vk.addToPlaylist(p, tracks)
    toast(`Добавлено в «${p.title}»`, 'added')
    void queryClient.invalidateQueries({ queryKey: ['playlist-tracks', p.ownerId, p.id] })
    void queryClient.invalidateQueries({ queryKey: myPlaylistsKey() })
  } catch (e) {
    toast(describeError(e), 'error')
  }
}

export async function removeTracksFromPlaylist(p: Playlist, tracks: Track[]) {
  try {
    await vk.removeFromPlaylist(p, tracks)
    toast(`Убрано из «${p.title}»`, 'removed')
    void queryClient.invalidateQueries({ queryKey: ['playlist-tracks', p.ownerId, p.id] })
  } catch (e) {
    toast(describeError(e), 'error')
  }
}

/** The track's page (in VK, SoundCloud, Spotify, or YouTube): what «Скопировать ссылку» copies and what goes out when sharing. */
export const trackLink = (t: Pick<Track, 'ownerId' | 'id' | 'service' | 'permalink' | 'spotifyId' | 'youtubeId'>) =>
  serviceOf(t) === 'youtube'
    ? (t.permalink ?? (t.youtubeId ? `https://www.youtube.com/watch?v=${t.youtubeId}` : 'https://www.youtube.com/'))
    : serviceOf(t) === 'spotify'
      ? (t.permalink ?? (t.spotifyId ? `https://open.spotify.com/track/${t.spotifyId}` : 'https://open.spotify.com/'))
      : serviceOf(t) === 'sc'
        ? (t.permalink ?? 'https://soundcloud.com/')
        : `https://vk.com/audio${t.ownerId}_${t.id}`

export async function copyTrackLink(t: Pick<Track, 'ownerId' | 'id' | 'service' | 'permalink' | 'spotifyId' | 'youtubeId'>) {
  await navigator.clipboard.writeText(trackLink(t))
}

/** «Поделиться треком»: a VK track goes to a friend; a SoundCloud/Spotify one has its link copied. */
export function shareTrack(t: Track) {
  if (isLocalTrack(t)) return copyTrackName(t)
  if (serviceOf(t) === 'vk') return useSheet.getState().open({ kind: 'send-track', track: t })
  void copyTrackLink(t).then(
    () => toast('Ссылка скопирована', 'info'),
    () => toast('Не получилось скопировать', 'error'),
  )
}

/** A click on the title in the player copies «Исполнитель — Название». */
export function copyTrackName(t: Track) {
  void navigator.clipboard.writeText(fullTrackName(t)).then(
    () => toast('Название скопировано', 'info'),
    () => toast('Не получилось скопировать', 'error'),
  )
}

interface TrackMenuContext {
  list?: Track[]
  index?: number
  playlist?: Playlist
  source?: QueueSource
  inNowPlaying?: boolean
  /** Opened on a queue row: «Играть следующим» moves that entry instead of adding a copy. */
  queuePos?: number
  /** Items of the list the track is in (an album's «Выше», «Ниже», «Убрать из альбома»). */
  extra?: MenuItem[]
}

export function trackMenuItems(track: Track, ctx: TrackMenuContext = {}): MenuItem[] {
  const player = usePlayer.getState()
  const router = useRouter.getState()
  const liked = isInLibrary(track)
  const items: MenuItem[] = []
  if (!ctx.inNowPlaying) {
    const playSource =
      ctx.source ??
      (ctx.playlist?.service === 'spotify' && ctx.playlist.spotifyId
        ? ({ kind: 'list', service: 'spotify', label: ctx.playlist.title, contextUri: `spotify:${ctx.playlist.type}:${ctx.playlist.spotifyId}` } as QueueSource)
        : undefined)
    items.push({
      label: 'Играть',
      icon: <IconPlay size={15} />,
      disabled: !track.playable,
      onSelect: () => player.playList(ctx.list ?? [track], ctx.index ?? 0, playSource ? { source: playSource } : undefined),
    })
  }
  const local = isLocalTrack(track)
  const service = serviceOf(track)
  if (!local && service !== 'youtube' && (service === 'spotify' ? !!track.spotifyId :
    Number.isSafeInteger(track.id) && track.id > 0 && (service === 'sc' || (Number.isSafeInteger(track.ownerId) && track.ownerId !== 0)))) {
    items.push({
      label: 'Микс по треку',
      icon: <Radio {...ic} />,
      disabled: !track.playable,
      onSelect: () => { void usePlayer.getState().playRadio(track) },
    })
  }
  const queuePos = ctx.queuePos
  if (queuePos === undefined) {
    items.push(
      { label: 'Играть следующим', icon: <ListPlus {...ic} />, disabled: !track.playable, onSelect: () => player.playNext([track]) },
      { label: 'В конец очереди', icon: <ListEnd {...ic} />, disabled: !track.playable, onSelect: () => player.addToQueue([track]) },
      { separator: true },
    )
  } else if (queuePos !== player.queue?.pos) {
    // A row menu can outlive a track change, removal or shuffle. Never act on the new occupant.
    const stillEditable = () => {
      const live = usePlayer.getState().queue
      return live && live.order === player.queue?.order && live.pos !== queuePos
    }
    items.push(
      { label: 'Играть следующим', icon: <ListPlus {...ic} />, disabled: !track.playable, onSelect: () => { if (stillEditable()) player.playNextFromQueue(queuePos) } },
      { label: 'Убрать из очереди', icon: <ListX {...ic} />, onSelect: () => { if (stillEditable()) player.removeFromQueue(queuePos) } },
      { separator: true },
    )
  }
  if (local) return withExtra(items.concat(localTrackItems(track)), ctx.extra)
  if (serviceOf(track) === 'sc') return withExtra(items.concat(scTrackItems(track, liked)), ctx.extra)
  if (serviceOf(track) === 'spotify') return withExtra(items.concat(spotifyTrackItems(track, liked)), ctx.extra)
  if (serviceOf(track) === 'youtube') return withExtra(items.concat(youtubeTrackItems(track, liked)), ctx.extra)
  items.push(
    likeItem(track, liked),
    albumItem(track),
    {
      label: 'Добавить в плейлист',
      icon: <Plus {...ic} />,
      submenu: async () => {
        const lists = await myEditablePlaylists().catch(() => [] as Playlist[])
        return [
          { label: 'Новый плейлист…', icon: <Plus {...ic} />, onSelect: () => useSheet.getState().open({ kind: 'playlist-create', addTracks: [track] }) },
          ...(lists.length ? [{ separator: true } as MenuItem] : []),
          ...lists.map((p) => ({ label: p.title, onSelect: () => void addTracksToPlaylist(p, [track]) })),
        ]
      },
    },
  )
  items.push(
    { label: 'Отправить другу', icon: <Send {...ic} />, onSelect: () => useSheet.getState().open({ kind: 'send-track', track }) },
    ...downloadTrackItems(track),
  )
  if (ctx.playlist?.canEdit) {
    const p = ctx.playlist
    items.push({ label: 'Убрать из плейлиста', icon: <ListX {...ic} />, danger: true, onSelect: () => void removeTracksFromPlaylist(p, [track]) })
  }
  items.push({ separator: true })
  const artist = track.artists[0]
  items.push({
    label: 'Перейти к исполнителю',
    icon: <Mic2 {...ic} />,
    onSelect: () => {
      useUi.getState().closeNowPlaying()
      router.push(artistRoute(track, artist))
    },
  })
  if (track.album) {
    const a = track.album
    items.push({
      label: 'Перейти к альбому',
      icon: <Disc3 {...ic} />,
      onSelect: () => {
        useUi.getState().closeNowPlaying()
        router.push({ name: 'playlist', ownerId: a.ownerId, id: a.id, accessKey: a.accessKey })
      },
    })
  }
  items.push({
    label: 'Скопировать ссылку',
    icon: <Copy {...ic} />,
    onSelect: () => {
      void copyTrackLink(track).then(
        () => toast('Ссылка скопирована', 'info'),
        () => toast('Не получилось скопировать', 'error'),
      )
    },
  })
  return withExtra(items, ctx.extra)
}

/** The heart: the service's own like. */
const likeItem = (track: Track, liked: boolean): MenuItem => ({
  label: likeLabel(track, liked),
  icon: <Heart {...ic} fill={liked ? 'currentColor' : 'none'} />,
  onSelect: () => void toggleLibrary(track),
})

/** The plus: one of Alcyrel's albums, for a track of any service. */
const albumItem = (track: Track): MenuItem => ({ label: 'Добавить в альбом Alcyrel', icon: <SquarePlus {...ic} />, submenu: async () => albumMenuItems([track]) })

/** Track download action — strictly VK Music and SoundCloud only. */
function downloadTrackItems(track: Track): MenuItem[] {
  const downloading = isTrackDownloading(track.key)
  const downloadedPath = findDownloadedPath(track)
  const items: MenuItem[] = [
    {
      label: downloading ? 'Скачивается…' : 'Скачать трек',
      icon: <Download {...ic} />,
      disabled: !track.playable || downloading,
      onSelect: () => {
        void downloadTrack(track)
      },
    },
  ]
  if (downloadedPath && !downloading) {
    items.push({
      label: 'Показать скачанный файл',
      icon: <FolderOpen {...ic} />,
      onSelect: () => {
        void revealDownload(downloadedPath)
      },
    })
  }
  return items
}

function localTrackItems(track: Track): MenuItem[] {
  const localPath = track.localPath
  const items: MenuItem[] = []
  if (localPath) {
    items.push(
      {
        label: 'Показать в папке',
        icon: <FolderOpen {...ic} />,
        onSelect: () => {
          void revealDownload(localPath)
        },
      },
      {
        label: 'Удалить файл',
        icon: <Trash2 {...ic} />,
        danger: true,
        onSelect: () =>
          useSheet.getState().open({
            kind: 'confirm',
            title: 'Удалить файл с диска?',
            message: `«${fullTrackName(track)}» будет удалён из папки загрузок.`,
            confirmLabel: 'Удалить',
            danger: true,
            onConfirm: () => {
              void deleteLocalDownload(localPath)
            },
          }),
      },
    )
  }
  items.push({ separator: true })
  if (track.artist && track.artist !== 'Неизвестный исполнитель') {
    items.push({
      label: 'Найти исполнителя',
      icon: <Mic2 {...ic} />,
      onSelect: () => {
        useUi.getState().closeNowPlaying()
        useRouter.getState().push({ name: 'all-search', q: track.artist })
      },
    })
  }
  items.push({
    label: 'Скопировать название',
    icon: <Copy {...ic} />,
    onSelect: () => copyTrackName(track),
  })
  return items
}

const withExtra = (items: MenuItem[], extra?: MenuItem[]) => (extra?.length ? [...items, { separator: true } as MenuItem, ...extra] : items)

function isAllowedYouTubeUrl(raw: string): boolean {
  try {
    const u = new URL(raw)
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return false
    const host = u.hostname.toLowerCase()
    return host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be'
  } catch {
    return false
  }
}

function openExternalUrl(url: string) {
  if (!isAllowedYouTubeUrl(url)) return
  if (isTauri()) {
    void import('@tauri-apps/plugin-opener')
      .then((m) => m.openUrl(url))
      .catch(() => {})
    return
  }
  window.open(url, '_blank', 'noopener,noreferrer')
}

function youtubeTrackItems(track: Track, liked: boolean): MenuItem[] {
  const inWatchLater = useYtLocal.getState().isInWatchLater(track.key)
  const link = trackLink(track)
  return [
    likeItem(track, liked),
    {
      label: inWatchLater ? 'Убрать из «Смотреть позже»' : 'Смотреть позже',
      icon: <Clock3 {...ic} />,
      onSelect: () => {
        void toggleYouTubeWatchLater(track).then(
          (added) => {
            void queryClient.invalidateQueries({ queryKey: ['yt-section', 'watch-later'] })
            void queryClient.invalidateQueries({ queryKey: ['yt-entity', 'playlist-detail', 'WL'] })
            void queryClient.invalidateQueries({ queryKey: ['yt-entity', 'playlist-detail', 'VLWL'] })
            toast(added ? 'Добавлено в «Смотреть позже»' : 'Убрано из «Смотреть позже»', added ? 'added' : 'removed')
          },
          (e) => {
            toast(e instanceof Error ? e.message : 'Не удалось обновить «Смотреть позже»', 'error')
          },
        )
      },
    },
    albumItem(track),
    {
      label: 'Запустить микс по видео',
      icon: <Radio {...ic} />,
      onSelect: () => {
        void usePlayer.getState().playRadio(track)
        const ui = useUi.getState()
        ui.setTab('queue')
        ui.openNowPlaying()
      },
    },
    { separator: true },
    {
      label: 'Перейти на канал',
      icon: <Mic2 {...ic} />,
      onSelect: () => {
        useUi.getState().closeNowPlaying()
        useRouter.getState().push(artistRoute(track))
      },
    },
    {
      label: 'Открыть на YouTube',
      icon: <ExternalLink {...ic} />,
      onSelect: () => openExternalUrl(link),
    },
    {
      label: 'Скопировать ссылку',
      icon: <Copy {...ic} />,
      onSelect: () => {
        void copyTrackLink(track).then(
          () => toast('Ссылка скопирована', 'info'),
          () => toast('Не получилось скопировать', 'error'),
        )
      },
    },
  ]
}

/** The rest of a SoundCloud track's menu: its like, its artist, its page. Nothing of VK's. */
function scTrackItems(track: Track, liked: boolean): MenuItem[] {
  return [
    likeItem(track, liked),
    albumItem(track),
    ...downloadTrackItems(track),
    { separator: true },
    {
      label: 'Перейти к исполнителю',
      icon: <Mic2 {...ic} />,
      onSelect: () => {
        useUi.getState().closeNowPlaying()
        useRouter.getState().push(artistRoute(track))
      },
    },
    { label: 'Открыть в SoundCloud', icon: <ExternalLink {...ic} />, disabled: !track.permalink, onSelect: () => void openInSoundCloud(track.permalink) },
    {
      label: 'Скопировать ссылку',
      icon: <Copy {...ic} />,
      onSelect: () => {
        void copyTrackLink(track).then(
          () => toast('Ссылка скопирована', 'info'),
          () => toast('Не получилось скопировать', 'error'),
        )
      },
    },
  ]
}

function spotifyTrackItems(track: Track, liked: boolean): MenuItem[] {
  const router = useRouter.getState()
  const items: MenuItem[] = [
    likeItem(track, liked),
    albumItem(track),
  ]
  if (track.spotifyId) {
    const trackId = track.spotifyId
    items.push(
      {
        label: 'Добавить в плейлист Spotify',
        icon: <Plus {...ic} />,
        submenu: async () => {
          const lists = await queryClient
            .fetchQuery({ queryKey: spKeys.editablePlaylists(), queryFn: spotify.getEditablePlaylists, staleTime: 60_000 })
            .catch(() => [] as Playlist[])
          if (!lists.length) return [{ label: 'Нет доступных плейлистов', disabled: true }]
          return lists.map((p) => ({
            label: p.title,
            onSelect: async () => {
              try {
                await spotify.addTrackToPlaylist(p.spotifyId!, trackId)
                void queryClient.invalidateQueries({ queryKey: spKeys.playlist(p.spotifyId!, 'playlist') })
                void queryClient.invalidateQueries({ queryKey: spKeys.myPlaylists() })
                toast(`Добавлено в «${p.title}»`, 'added')
              } catch (e) {
                toast(e instanceof Error ? e.message : 'Не удалось добавить в плейлист', 'error')
              }
            },
          }))
        },
      },
    )
  }
  items.push(
    { separator: true },
    {
      label: 'Перейти к исполнителю',
      icon: <Mic2 {...ic} />,
      onSelect: () => {
        useUi.getState().closeNowPlaying()
        router.push(artistRoute(track))
      },
    },
  )
  if (track.album?.spotifyId) {
    const a = track.album
    items.push({
      label: 'Перейти к альбому',
      icon: <Disc3 {...ic} />,
      onSelect: () => {
        useUi.getState().closeNowPlaying()
        router.push({ name: 'spotify-playlist', id: a.spotifyId!, kind: 'album', title: a.title })
      },
    })
  }
  items.push({
    label: 'Скопировать ссылку',
    icon: <Copy {...ic} />,
    onSelect: () => {
      void copyTrackLink(track).then(
        () => toast('Ссылка скопирована', 'info'),
        () => toast('Не получилось скопировать', 'error'),
      )
    },
  })
  return items
}

export function openTrackMenu(e: MouseEvent, track: Track, ctx: TrackMenuContext = {}) {
  e.preventDefault()
  e.stopPropagation()
  showMenu(e, trackMenuItems(track, ctx))
}

export async function loadPlaylistTracks(p: Playlist): Promise<Track[]> {
  if (p.service === 'spotify' && p.spotifyId) {
    const kind = p.type === 'album' ? 'album' : 'playlist'
    const res = await queryClient.fetchQuery({
      queryKey: spKeys.playlist(p.spotifyId, kind),
      queryFn: () => spotify.getPlaylistOrAlbum(p.spotifyId!, kind),
      staleTime: 60_000,
    })
    const tracks = [...res.tracks]
    const total = Math.max(res.playlist.count, p.count, tracks.length)
    if (total > tracks.length) {
      const cover = res.playlist.cover ? { s: res.playlist.cover, m: res.playlist.cover, l: res.playlist.cover } : undefined
      const album: Track['album'] = kind === 'album' ? { id: res.playlist.id, ownerId: 0, title: res.playlist.title, spotifyId: p.spotifyId } : undefined
      const seen = new Set(tracks.map((t) => `${t.key}:${t.spotifyUid ?? ''}`))
      let offset = tracks.length
      for (let i = 0; i < 50; i++) {
        const page = await spotify.getPlaylistTracksPage(p.spotifyId, kind, offset, 100, { cover, album })
        if (page.rawCount === 0) break
        for (const t of page.tracks) {
          const k = `${t.key}:${t.spotifyUid ?? ''}`
          if (!seen.has(k)) {
            seen.add(k)
            tracks.push(t)
          }
        }
        offset += page.rawCount
        const pageTotal = Math.max(page.total, total)
        if (offset >= pageTotal) break
      }
    }
    return tracks
  }
  if (p.service === 'sc') {
    const res = await queryClient.fetchQuery({
      queryKey: scKeys.playlist(p.urn ?? String(p.id)),
      queryFn: () => sc.getPlaylistWithTracks({ id: p.id, urn: p.urn }),
      staleTime: 60_000,
    })
    return res.tracks
  }
  const out: Track[] = []
  const seen = new Set<string>()
  let offset = 0
  const pageSize = 500
  for (let i = 0; i < 40; i++) {
    const page = await vk.getPlaylistTracks(p, offset, pageSize)
    if (!page.items.length) break
    for (const t of page.items) {
      if (!seen.has(t.key)) {
        seen.add(t.key)
        out.push(t)
      }
    }
    offset += page.items.length
    if (offset >= page.count) break
  }
  return out
}

export function isSpotifySaved(p: Playlist): boolean {
  if (p.isFollowed) return true
  if (!p.spotifyId) return false
  if (p.type === 'album') {
    const albums = queryClient.getQueryData<{ items: Playlist[] }>(spKeys.albums())
    if (albums?.items?.some((a) => a.spotifyId === p.spotifyId)) return true
    const paged = queryClient.getQueryData<{ pages?: { items: Playlist[] }[] }>(spKeys.albumsPages())
    if (paged?.pages?.some((pg) => pg.items.some((a) => a.spotifyId === p.spotifyId))) return true
  } else {
    const mine = queryClient.getQueryData<Playlist[]>(spKeys.myPlaylists())
    if (mine?.some((m) => m.spotifyId === p.spotifyId)) return true
  }
  return false
}

export function playlistMenuItems(p: Playlist, tracks: Track[] | undefined): MenuItem[] {
  const player = usePlayer.getState()
  const hasExplicitEmpty = Array.isArray(tracks) && tracks.length === 0
  const runWithTracks = (action: (list: Track[]) => void) => async () => {
    try {
      const list = tracks ?? (await loadPlaylistTracks(p))
      if (!list.length) {
        toast('В плейлисте нет треков', 'info')
        return
      }
      action(list)
    } catch (e) {
      toast(
        p.service === 'sc'
          ? describeScError(e)
          : p.service === 'spotify'
            ? (e instanceof Error ? e.message : 'Не удалось загрузить плейлист Spotify')
            : describeError(e),
        'error',
      )
    }
  }
  const source = {
    kind: 'list' as const,
    label: p.title,
    ...(p.service === 'spotify' && p.spotifyId
      ? { service: 'spotify' as const, contextUri: `spotify:${p.type === 'album' ? 'album' : 'playlist'}:${p.spotifyId}` }
      : p.service === 'sc'
        ? { service: 'sc' as const }
        : {}),
  }
  const items: MenuItem[] = [
    { label: 'Играть', icon: <IconPlay size={15} />, disabled: hasExplicitEmpty, onSelect: runWithTracks((list) => player.playList(list, 0, { shuffle: false, source })) },
    { label: 'Играть следующим', icon: <ListPlus {...ic} />, disabled: hasExplicitEmpty, onSelect: runWithTracks((list) => player.playNext(list)) },
    { label: 'В конец очереди', icon: <ListEnd {...ic} />, disabled: hasExplicitEmpty, onSelect: runWithTracks((list) => player.addToQueue(list)) },
  ]
  const playlistService = serviceOf(p)
  if (playlistService === 'vk' || playlistService === 'sc') {
    items.push(
      { separator: true },
      {
        label: 'Скачать плейлист',
        icon: <Download {...ic} />,
        disabled: hasExplicitEmpty,
        onSelect: () => {
          void downloadPlaylist(p, tracks)
        },
      },
    )
  }
  // a SoundCloud, Spotify or YouTube playlist is only listened to here; editing it stays in its service
  if (p.service === 'sc') {
    if (p.permalink) items.push({ separator: true }, { label: 'Открыть в SoundCloud', icon: <ExternalLink {...ic} />, onSelect: () => void openInSoundCloud(p.permalink) })
    return items
  }
  if (p.service === 'youtube') {
    return items
  }
  if (p.service === 'spotify') {
    const link = p.permalink ?? (p.spotifyId ? `https://open.spotify.com/${p.type ?? 'playlist'}/${p.spotifyId}` : '')
    if (p.spotifyId) {
      const id = p.spotifyId
      const isAlbum = p.type === 'album'
      const saved = isSpotifySaved(p)
      items.push(
        { separator: true },
        {
          label: saved ? 'Убрать из медиатеки' : isAlbum ? 'Сохранить альбом' : 'Сохранить плейлист',
          icon: <Heart {...ic} fill={saved ? 'currentColor' : 'none'} />,
          onSelect: async () => {
            try {
              const next = !saved
              if (isAlbum) await spotify.setAlbumSaved(id, next)
              else await spotify.setPlaylistSaved(id, next)
              if (isAlbum) {
                void queryClient.invalidateQueries({ queryKey: spKeys.albums() })
                void queryClient.invalidateQueries({ queryKey: spKeys.albumsPages() })
              } else {
                void queryClient.invalidateQueries({ queryKey: spKeys.myPlaylists() })
              }
              void queryClient.invalidateQueries({ queryKey: spKeys.playlist(id, isAlbum ? 'album' : 'playlist') })
              toast(next ? 'Добавлено в медиатеку Spotify' : 'Убрано из медиатеки Spotify', next ? 'added' : 'removed')
            } catch (e) {
              toast(e instanceof Error ? e.message : 'Не удалось обновить медиатеку Spotify', 'error')
            }
          },
        },
      )
    }
    if (link) {
      items.push(
        { separator: true },
        {
          label: 'Скопировать ссылку',
          icon: <Copy {...ic} />,
          onSelect: () => {
            void navigator.clipboard.writeText(link).then(
              () => toast('Ссылка скопирована', 'info'),
              () => toast('Не получилось скопировать', 'error'),
            )
          },
        },
      )
    }
    return items
  }
  if (p.canEdit) {
    items.push(
      { separator: true },
      { label: 'Изменить…', onSelect: () => useSheet.getState().open({ kind: 'playlist-edit', playlist: p }) },
      {
        label: 'Удалить плейлист',
        icon: <Trash2 {...ic} />,
        danger: true,
        onSelect: () =>
          useSheet.getState().open({
            kind: 'confirm',
            title: 'Удалить плейлист?',
            message: `«${p.title}» исчезнет из VK вместе со списком треков. Сами треки останутся.`,
            confirmLabel: 'Удалить',
            danger: true,
            onConfirm: async () => {
              await vk.deletePlaylist(p)
              toast('Плейлист удалён', 'removed')
              void queryClient.invalidateQueries({ queryKey: myPlaylistsKey() })
              const r = useRouter.getState()
              if (r.route.name === 'playlist' && r.route.id === p.id) r.replace({ name: 'playlists' })
            },
          }),
      },
    )
  } else if (p.isFollowed) {
    items.push(
      { separator: true },
      {
        label: 'Убрать из моих плейлистов',
        icon: <Trash2 {...ic} />,
        danger: true,
        onSelect: async () => {
          try {
            const mine = queryClient.getQueryData<{ items: Playlist[] }>(myPlaylistsKey())
            const ownCopy = mine?.items?.find(
              (m) => (m.ownerId === p.ownerId && m.id === p.id) || (m.original?.ownerId === p.ownerId && m.original?.id === p.id),
            )
            await vk.deletePlaylist(ownCopy ?? p)
            toast('Плейлист убран', 'removed')
            void queryClient.invalidateQueries({ queryKey: myPlaylistsKey() })
            void queryClient.invalidateQueries({ queryKey: ['playlist', p.ownerId, p.id] })
          } catch (e) {
            toast(describeError(e), 'error')
          }
        },
      },
    )
  } else {
    items.push(
      { separator: true },
      {
        label: 'Добавить к себе',
        icon: <Plus {...ic} />,
        onSelect: async () => {
          try {
            await vk.followPlaylist(p)
            toast('Плейлист добавлен к вам', 'added')
            void queryClient.invalidateQueries({ queryKey: myPlaylistsKey() })
            void queryClient.invalidateQueries({ queryKey: ['playlist', p.ownerId, p.id] })
          } catch (e) {
            toast(describeError(e), 'error')
          }
        },
      },
    )
  }
  return items
}
