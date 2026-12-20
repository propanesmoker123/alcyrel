import { useQuery } from '@tanstack/react-query'
import { useStill } from '../lib/useStill'
import { ChevronRight, Disc3, Headphones, Plus, RotateCw } from 'lucide-react'
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { showMenu } from '../app/menu'
import { useRouter } from '../app/router'
import { openTrackMenu, playlistMenuItems } from '../app/trackActions'
import { useUi } from '../app/ui'
import { isAlgorithmicVkPlaylist, needsDerivedPlaylistCovers, pickRealTrackCovers } from '../lib/covers'
import { formatPlays, formatPlaysShort, formatTime, pluralRu } from '../lib/format'
import { useWindowVisibility } from '../lib/windowVisibility'
import { next as nextTrack, type QueueState } from '../player/queue'
import { playScFeature, usePlayer, type ScFeature } from '../player/store'
import * as sc from '../sc/api'
import { describeScError } from '../sc/errors'
import * as spotify from '../spotify/api'
import { spotifyError } from '../spotify/runtime'
import * as vk from '../vk/api'
import { describeError } from '../vk/errors'
import type { Playlist, RecommendedPlaylist, Track } from '../vk/models'
import { toast } from '../app/toast'
import { Artwork } from './Artwork'
import { EqualizerBars, IconButton, PlaybackLoader } from './controls'
import { EdgeArrows, useHorizontalScroll } from './HScroll'
import { IconForward, IconMore, IconPause, IconPlay } from './Icons'
import s from './cards.module.css'
import { useWallpaperMeshColors } from './Wallpaper'

/** `onOpen` turns the title into a link to the full list, marked with a chevron. */
export function Section({
  title,
  subtitle,
  action,
  onOpen,
  children,
}: {
  title: string
  subtitle?: string
  action?: { label: string; onClick(): void }
  onOpen?: () => void
  children: ReactNode
}) {
  return (
    <section className={s.section}>
      <div className={s.sectionHead}>
        <div className={s.sectionHeadText}>
          <h2 className={s.sectionTitle}>
            {onOpen ? (
              <button type="button" className={s.sectionLink} onClick={onOpen} title="Показать все">
                {title}
                <ChevronRight size={22} strokeWidth={2.6} aria-hidden="true" />
              </button>
            ) : (
              title
            )}
          </h2>
          {subtitle && <div className={s.sectionSubtitle}>{subtitle}</div>}
        </div>
        {action && (
          <button type="button" className={s.sectionAction} onClick={action.onClick}>
            {action.label}
          </button>
        )}
      </div>
      {children}
    </section>
  )
}

export function Carousel({ children, card = 176 }: { children: ReactNode; card?: number }) {
  const ref = useRef<HTMLDivElement>(null)
  const scroll = useHorizontalScroll(ref, card)
  const { refresh } = scroll
  useEffect(refresh, [children, refresh])
  return (
    <div className={s.carousel} style={{ ['--card' as string]: `${card}px` } as CSSProperties}>
      <div ref={ref} className={s.track} data-fluid>
        {children}
      </div>
      <EdgeArrows scroll={scroll} />
    </div>
  )
}

export function playlistSubtitle(p: Playlist): string {
  if (p.service === 'spotify' && p.type === 'playlist' && p.description && (!p.ownerName || p.ownerName.toLowerCase() === 'spotify')) {
    return p.description
  }
  const parts = [p.ownerName, p.type === 'album' && p.year ? String(p.year) : null, p.count ? `${p.count} ${pluralRu(p.count, 'трек', 'трека', 'треков')}` : null]
  return parts.filter(Boolean).join(' · ')
}

export async function playPlaylist(p: Playlist, shuffle = false) {
  const isSc = p.service === 'sc'
  const isSp = p.service === 'spotify'
  try {
    let items
    if (isSp) {
      const first = await spotify.getPlaylistOrAlbum(p.spotifyId!, p.type)
      items = [...first.tracks]
      const target = Math.min(first.playlist.count || items.length, 500)
      while (items.length < target) {
        const page = await spotify.getPlaylistTracksPage(p.spotifyId!, p.type, items.length, 100)
        if (!page.tracks.length) break
        const seen = new Set(items.map((t) => t.key))
        const fresh = page.tracks.filter((t) => !seen.has(t.key))
        if (!fresh.length) break
        items.push(...fresh)
      }
    } else if (isSc) {
      items = (await sc.getPlaylistWithTracks(p)).tracks
    } else {
      items = (await vk.getPlaylistTracks(p, 0, 500)).items
    }
    if (!items.length) {
      toast('В плейлисте пока нет треков', 'info')
      return
    }
    usePlayer.getState().playList(items, 0, {
      shuffle,
      source: {
        kind: 'list',
        ...(isSp
          ? {
              service: 'spotify' as const,
              ...(p.spotifyId ? { contextUri: `spotify:${p.type}:${p.spotifyId}` } : {}),
            }
          : {}),
        label: p.title,
      },
    })
  } catch (e) {
    toast(isSp ? spotifyError(e) : isSc ? describeScError(e) : describeError(e), 'error')
  }
}

export function usePlaylistCovers(p: Playlist | undefined, knownTracks?: Track[]): { src?: string; mosaic?: string[] } {
  const shouldDerive = !!p && needsDerivedPlaylistCovers(p)
  const knownCovers = shouldDerive && knownTracks?.length ? pickRealTrackCovers(knownTracks, 4, p.cover) : null
  const q = useQuery({
    queryKey: ['playlist-cover-tracks', p?.service ?? 'vk', p?.ownerId ?? 0, p?.id ?? 0],
    enabled: shouldDerive && knownCovers === null,
    staleTime: 30 * 60_000,
    retry: false,
    queryFn: async () => {
      if (!p) return [] as string[]
      try {
        if (p.service === 'sc') {
          const { tracks } = await sc.getPlaylistWithTracks(p)
          return pickRealTrackCovers(tracks, 4, p.cover)
        }
        if (p.service === 'spotify') return [] as string[]
        const { items } = await vk.getPlaylistTracks(p, 0, 30)
        return pickRealTrackCovers(items, 4, p.cover)
      } catch {
        return [] as string[]
      }
    },
  })
  const derived = knownCovers ?? q.data
  if (derived && derived.length > 0) {
    return derived.length >= 4 ? { mosaic: derived.slice(0, 4) } : { src: derived[0], mosaic: derived }
  }
  if (p && isAlgorithmicVkPlaylist(p)) {
    return { src: p.cover, mosaic: p.covers }
  }
  return { src: p?.cover, mosaic: p?.covers }
}

export function PlaylistCard({ playlist: p, note }: { playlist: Playlist; note?: ReactNode }) {
  const push = useRouter((r) => r.push)
  const [busy, setBusy] = useState(false)
  const art = usePlaylistCovers(p)
  const open = () =>
    push(
      p.service === 'spotify'
        ? { name: 'spotify-playlist', id: p.spotifyId!, kind: p.type, title: p.title }
        : p.service === 'sc'
          ? { name: 'sc-playlist', id: p.id, urn: p.urn, title: p.title }
          : { name: 'playlist', ownerId: p.ownerId, id: p.id, accessKey: p.accessKey },
    )
  return (
    <div className={s.card}>
      <div
        className={s.cover}
        role="link"
        aria-label={`Открыть «${p.title}»`}
        tabIndex={0}
        onClick={open}
        onKeyDown={(e) => {
          if (e.target === e.currentTarget && e.key === 'Enter') open()
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          showMenu(e, playlistMenuItems(p, undefined))
        }}
      >
        <Artwork src={art.src} mosaic={art.mosaic} size="100%" radius={12} seed={p.title} style={{ aspectRatio: '1', height: 'auto' }} />
        <div className={s.coverActions}>
          <button
            type="button"
            className={s.coverBtn}
            disabled={busy}
            aria-label={`Играть «${p.title}»`}
            onClick={async (e) => {
              e.stopPropagation()
              if (busy) return
              setBusy(true)
              try {
                await playPlaylist(p)
              } finally {
                setBusy(false)
              }
            }}
          >
            {busy ? <PlaybackLoader size={16} /> : <IconPlay size={17} />}
          </button>
          <button
            type="button"
            className={s.coverBtn}
            aria-label="Ещё"
            onClick={(e) => {
              e.stopPropagation()
              showMenu(e, playlistMenuItems(p, undefined))
            }}
          >
            <IconMore size={17} />
          </button>
        </div>
      </div>
      <button type="button" className={s.cardTitle} title={p.title} onClick={open}>
        {p.title}
      </button>
      {(() => {
        const sub = playlistSubtitle(p)
        return (
          <div className={s.cardSub} title={sub || undefined}>
            {sub}
          </div>
        )
      })()}
      {note}
      {p.plays && (
        <div className={s.cardPlays} title={formatPlays(p.plays)}>
          <Headphones size={12} strokeWidth={2.2} aria-hidden="true" />
          <span className="truncate">{formatPlaysShort(p.plays)}</span>
        </div>
      )}
    </div>
  )
}

/** Another listener's playlist from "Слушайте друг друга": taste match, owner and a short preview. */
export function RecommendedCard({ item }: { item: RecommendedPlaylist }) {
  const { playlist: p, tracks } = item
  // VK's catalog.getAudio often omits `photo` on recommended playlists even when the playlist has a custom cover.
  const needMeta = (p.service ?? 'vk') === 'vk' && !p.cover && !isAlgorithmicVkPlaylist(p)
  const meta = useQuery({
    queryKey: ['playlist', p.ownerId, p.id],
    queryFn: () => vk.getPlaylist(p.ownerId, p.id, p.accessKey),
    enabled: needMeta,
    staleTime: 30 * 60_000,
    retry: false,
  })
  const resolved: Playlist = meta.data
    ? {
        ...p,
        cover: meta.data.cover ?? p.cover,
        covers: meta.data.covers.length ? meta.data.covers : p.covers,
        count: meta.data.count || p.count,
      }
    : p
  const art = usePlaylistCovers(resolved, tracks)
  const waitingMetaCover = needMeta && meta.isPending && meta.fetchStatus === 'fetching' && !resolved.cover && resolved.covers.length === 0
  const backdrop = resolved.cover || (!waitingMetaCover ? (art.src || art.mosaic?.[0]) : undefined) || item.background
  const push = useRouter((r) => r.push)
  const currentKey = usePlayer((x) => x.current?.key)
  const isPlaying = usePlayer((x) => x.isPlaying)
  const [busy, setBusy] = useState(false)
  const open = () => push({ name: 'playlist', ownerId: p.ownerId, id: p.id, accessKey: p.accessKey })
  const play = (i: number) => tracks[i]?.playable && usePlayer.getState().playList(tracks, i)
  return (
    <div className={s.rec} style={item.color ? ({ ['--rec' as string]: item.color } as CSSProperties) : undefined}>
      <div
        className={s.recHead}
        role="link"
        aria-label={`Открыть «${p.title}»`}
        tabIndex={0}
        onClick={open}
        onKeyDown={(e) => {
          if (e.target === e.currentTarget && e.key === 'Enter') open()
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          showMenu(e, playlistMenuItems(resolved, undefined))
        }}
      >
        {backdrop && <img className={s.recBg} src={backdrop} alt="" loading="lazy" referrerPolicy="no-referrer" draggable={false} />}
        <div className={s.recTop}>
          <div className={s.recMatch}>
            <b>{Math.round(item.match * 100)}%</b>
            <span className="truncate">{item.matchTitle}</span>
          </div>
          <button
            type="button"
            className={`${s.coverBtn} ${s.recPlay}`}
            disabled={busy}
            aria-label={`Играть «${p.title}»`}
            onClick={async (e) => {
              e.stopPropagation()
              if (busy) return
              setBusy(true)
              try {
                await playPlaylist(resolved)
              } finally {
                setBusy(false)
              }
            }}
          >
            {busy ? <PlaybackLoader size={15} /> : <IconPlay size={15} />}
          </button>
        </div>
        <div className={s.recMain}>
          <div className={s.recCover}>
            <Artwork
              src={waitingMetaCover ? undefined : art.src}
              mosaic={waitingMetaCover ? undefined : art.mosaic}
              size={64}
              radius={10}
              seed={p.title}
            />
          </div>
          <div className={s.recMeta}>
            <div className={s.recTitle} title={p.title}>{p.title}</div>
            {p.ownerName && (
              <div className={s.recOwner} title={p.ownerName}>
                <Artwork src={item.ownerPhoto} size={16} radius={8} seed={p.ownerName} />
                <span className="truncate">{p.ownerName}</span>
              </div>
            )}
          </div>
        </div>
      </div>
      <div className={s.recTracks}>
        {tracks.map((t, i) => {
          const current = t.key === currentKey
          return (
            <div
              key={`${t.key}-${i}`}
              className={s.recRow}
              role="button"
              tabIndex={t.playable ? 0 : -1}
              aria-disabled={!t.playable || undefined}
              data-current={current || undefined}
              onClick={() => play(i)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  play(i)
                }
              }}
              onContextMenu={(e) => openTrackMenu(e, t, { list: tracks, index: i })}
            >
              <div className={s.recArt}>
                <Artwork src={t.cover?.s} size={38} radius={6} seed={t.key} />
                {t.playable && (
                  <span className={s.recArtPlay} data-on={(current && isPlaying) || undefined} aria-hidden="true">
                    {current && isPlaying ? <EqualizerBars playing height={12} color="#fff" /> : <IconPlay size={14} />}
                  </span>
                )}
              </div>
              <div className={s.recText}>
                <div className={`${s.recTrack} truncate`}>{t.title}</div>
                <div className={`${s.recArtist} truncate`}>{t.artist}</div>
              </div>
              <span className={s.recTime}>{formatTime(t.duration)}</span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function NewPlaylistCard({ onClick }: { onClick(): void }) {
  return (
    <button type="button" className={s.card} onClick={onClick}>
      <div className={s.newCard}>
        <Plus size={40} strokeWidth={1.6} />
      </div>
      <div className={s.cardTitle}>Новый плейлист</div>
      <div className={s.cardSub}>Создать в VK</div>
    </button>
  )
}

export function PlaylistGrid({ children }: { children: ReactNode }) {
  return <div className={s.grid}>{children}</div>
}

export function EmptyState({ icon, title, text, action }: { icon?: ReactNode; title: string; text?: string; action?: ReactNode }) {
  return (
    <div className={s.state} role="status">
      <div className={s.stateIcon} aria-hidden="true">{icon ?? <Disc3 size={26} />}</div>
      <h3 className={s.stateTitle}>{title}</h3>
      {text && <p className={s.stateText}>{text}</p>}
      {action}
    </div>
  )
}

export function TrackListSkeleton({ rows = 8 }: { rows?: number }) {
  return (
    <div role="status" aria-busy="true" aria-label="Загружаем треки">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className={s.skRow} style={{ opacity: 1 - i * 0.09 }}>
          <span className={s.skeleton} style={{ width: 16, height: 12, justifySelf: 'center' }} />
          <span className={s.skeleton} style={{ width: 40, height: 40 }} />
          <span style={{ display: 'grid', gap: 6 }}>
            <span className={s.skeleton} style={{ width: `${40 + ((i * 17) % 35)}%`, height: 12 }} />
            <span className={s.skeleton} style={{ width: `${22 + ((i * 11) % 20)}%`, height: 10 }} />
          </span>
          <span className={s.skeleton} style={{ width: 36, height: 10, justifySelf: 'end' }} />
        </div>
      ))}
    </div>
  )
}

export function CardsSkeleton({ count = 6 }: { count?: number }) {
  return (
    <div className={s.track} style={{ ['--card' as string]: '176px', overflow: 'hidden' } as CSSProperties} role="status" aria-label="Загружаем подборки" aria-busy="true">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} style={{ display: 'grid', gap: 8 }}>
          <span className={s.skeleton} style={{ aspectRatio: '1', borderRadius: 12 }} />
          <span className={s.skeleton} style={{ width: '70%', height: 12 }} />
          <span className={s.skeleton} style={{ width: '45%', height: 10 }} />
        </div>
      ))}
    </div>
  )
}

// The two contour fans share two narrow crossing points, like an oscillating string.
// Shapes stay fixed: only whole SVG layers move, never the artwork or the player clock.
const mixContours = (
  <div className={s.mixContours} aria-hidden="true">
    {[0, 1].map((band) => (
      <svg key={band} viewBox="0 -12 800 234" preserveAspectRatio="none">
        {Array.from({ length: 14 }, (_, i) => {
          const u = i / 13
          const d = band
            ? `M-60,93 C78,189 132,${49 + 65*u} 229,102
                C289,${122 - 49*u} 333,${230 - 87*u} 412,116
                S518,${-23 + 92*u} 634,104 S766,${192 - 63*u} 860,87`
            : `M-60,124 C63,${155 - 74*u} 114,${35 + 84*u} 219,101
                C325,${180 - 50*u} 337,${-92 + 211*u} 436,${79 + 27*u}
                S536,${234 - 128*u} 645,106 S795,${-14 + 108*u} 860,118`
          return <path key={i} d={d} opacity={.25 + .48*(1-u)} strokeWidth={i === 0 ? 1.75 : .88} />
        })}
      </svg>
    ))}
  </div>
)

/** Visit upcoming tracks first, then previous artwork, without copying a long queue into the hero. */
function* mixCoverCandidates(q: QueueState<Track>) {
  for (let i = q.pos + 1; i < q.order.length; i++) yield q.items[q.order[i]]
  for (let i = 0; i <= q.pos && i < q.order.length; i++) yield q.items[q.order[i]]
}

export function MixHero({
  title,
  covers = [],
  feature,
  onRefresh,
  refreshing = false,
  refreshLabel = 'Обновить подборку',
}: {
  title: string
  covers?: string[]
  feature?: ScFeature & { playlist?: Playlist; subtitle?: string }
  onRefresh?: () => void
  refreshing?: boolean
  refreshLabel?: string
}) {
  const source = usePlayer((p) => p.source)
  const isPlaying = usePlayer((p) => p.isPlaying)
  const current = usePlayer((p) => p.current)
  const queue = usePlayer((p) => p.queue)
  const [busy, setBusy] = useState(false)
  const visible = useWindowVisibility((x) => x.visible)
  const nowPlaying = useUi((u) => u.nowPlaying)
  const still = useStill()
  const loading = usePlayer((p) => p.isLoading)
  const playingMix = feature
    ? source?.kind === 'list' && source.service === 'sc' && source.featureId === feature.id
    : source?.kind === 'mix' && (source.service ?? 'vk') === 'vk'
  const live = playingMix ? current : null
  const buffering = !!live && loading
  const running = !!live && (isPlaying || buffering)
  const freeze = still || !visible || nowPlaying || (!!live && !running)
  const atEnd = !!live && !!feature && !!queue && !nextTrack(queue, t => t.playable, true)
  const playlist = feature?.playlist
  const open = playlist ? () => useRouter.getState().push({
    name: 'sc-playlist', id: playlist.id, urn: playlist.urn, title: playlist.title,
  }) : undefined
  const subtitle = live ? `${live.artist} · ${live.title}` : feature?.subtitle ?? feature?.label
  // Front card first: only real track covers from what plays now / comes next, topped up from the catalog.
  const stack: string[] = []
  if (live) {
    // A current track without album metadata must still precede future, verified album covers.
    stack.push(...pickRealTrackCovers([live], 1))
    const fromQueue = queue ? pickRealTrackCovers(mixCoverCandidates(queue), 3) : []
    for (const c of fromQueue) if (stack.length < 3 && !stack.includes(c)) stack.push(c)
  }
  for (const c of covers) {
    if (stack.length >= 3) break
    if (typeof c === 'string' && c.length > 0 && !stack.includes(c)) stack.push(c)
  }
  const aura = useWallpaperMeshColors(stack[0])
  return (
    <section
      className={s.mix}
      aria-label={title.replace(/^Слушать\s+/i, '')}
      data-service={feature ? 'sc' : 'vk'}
      data-live={(running && !buffering) || undefined}
      data-paused={freeze || undefined}
      onContextMenu={playlist ? (e) => {
        e.preventDefault()
        showMenu(e, playlistMenuItems(playlist, undefined))
      } : undefined}
      data-aura={aura.kind}
      style={
        aura.kind === 'colors'
          ? ({
              ['--c1' as string]: aura.colors[0],
              ['--c2' as string]: aura.colors[1],
              ['--c3' as string]: aura.colors[2],
              ['--c4' as string]: aura.colors[3],
            } as CSSProperties)
          : undefined
      }
    >
      <div className={s.mixAura} aria-hidden="true">
        <i />
        <i />
        <i />
      </div>
      {mixContours}
      <div className={s.mixBody}>
        <h2 className={s.mixTitle}>{title.replace(/^Слушать\s+/i, '')}</h2>
        {(live || open || subtitle) && <div className={s.mixContext}>
          {buffering ? <PlaybackLoader size={15} /> : running ? <EqualizerBars playing={!freeze} height={15} color="currentColor" /> : null}
          {open && !live ? (
            <button type="button" className={s.mixLink} title={feature?.label} onClick={open}>
              <span className="truncate">{subtitle}</span><ChevronRight size={14} />
            </button>
          ) : <span className="truncate" title={subtitle}>{subtitle}</span>}
        </div>}
        <div className={s.mixActions}>
          <button
            type="button"
            className={s.mixPlay}
            aria-busy={busy || buffering || undefined}
            disabled={busy}
            title={buffering ? 'Пауза во время загрузки' : undefined}
            onClick={async () => {
              if (live) {
                usePlayer.getState().toggle()
                return
              }
              if (busy) return
              setBusy(true)
              try {
                if (feature) await playScFeature(feature)
                else await usePlayer.getState().playMix()
              } finally {
                setBusy(false)
              }
            }}
          >
            {busy ? <PlaybackLoader size={18} /> : running ? <IconPause size={18} /> : <IconPlay size={18} />}
            {busy ? 'Загрузка…' : running ? 'Пауза' : live ? 'Продолжить' : 'Слушать'}
          </button>
          {live && (
            <button type="button" className={s.mixNext} aria-label="Дальше" disabled={atEnd}
              title={atEnd ? 'Конец подборки' : 'Дальше'} onClick={() => usePlayer.getState().next(true)}>
              <IconForward size={16} /><span>Дальше</span>
            </button>
          )}
          {onRefresh && (
            <button
              type="button"
              className={s.mixNext}
              aria-label={refreshLabel}
              title={refreshLabel}
              disabled={refreshing}
              onClick={onRefresh}
            >
              <RotateCw size={16} className={refreshing ? s.mixSpin : undefined} aria-hidden="true" />
              <span>Обновить</span>
            </button>
          )}
          {playlist && (
            <IconButton className={s.mixMore} size={40} label="Ещё" onClick={(e) => showMenu(e, playlistMenuItems(playlist, undefined))}>
              <IconMore size={19} />
            </IconButton>
          )}
        </div>
      </div>
      <div className={s.mixStack}>
        <div className={s.mixVinyl} />
        {[2, 1, 0].filter((i) => !!stack[i]).map((i) => (
          <div key={i} className={s.mixCover} data-i={i}>
            <Artwork src={stack[i]} crossfade={!still} size="100%" radius={14} seed={i === 0 ? live?.key ?? feature?.label ?? stack[i] : stack[i]} style={{ aspectRatio: '1', height: 'auto' }} />
          </div>
        ))}
        {playlist && <button type="button" className={s.mixOpen} aria-label={`Открыть «${playlist.title}»`} title={playlist.title} onClick={open} />}
      </div>
    </section>
  )
}
