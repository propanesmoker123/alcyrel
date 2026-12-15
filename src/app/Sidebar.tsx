import { useQuery } from '@tanstack/react-query'
import { ArrowUpRight, ChartNoAxesColumn, Globe } from 'lucide-react'
import { Bell, MessageSquareText, Clock3, Compass, Disc3, Film, Heart, History, Home, LibraryBig, ListMusic, Plus, Rss, Search, Settings, ThumbsUp, UserRound, Users, X } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Artwork } from '../components/Artwork'
import { IconButton } from '../components/controls'
import { ServiceLogo } from '../components/ServiceLogo'
import * as sc from '../sc/api'
import { useScSession } from '../sc/session'
import * as spotify from '../spotify/api'
import { spKeys } from '../spotify/queries'
import { useSpotifySession } from '../spotify/session'
import { useSpotifyBrowserAccount } from '../spotify/SpotifyBrowserAccount'
import * as yt from '../youtube/api'
import { useYtSession } from '../youtube/session'
import * as vk from '../vk/api'
import s from './Sidebar.module.css'
import appIcon from '../assets/app-icon.png'
import { albumArt } from '../albums/model'
import { useAlbums } from '../albums/store'
import { routeSection, useRouter, type Route } from './router'
import { accountFor, serviceInfo, useService } from './service'
import { useSession } from './session'
import { useSheet } from './sheetStore'
import { myPlaylistsKey, playlistMenuItems } from './trackActions'
import { showMenu } from './menu'
import { useUpdates } from '../lib/updates'
import { dismissUpdateBanner, unreadNotificationCount, useNotifications } from '../lib/notifications'
import { Spinner } from '../components/controls'

const ic = { size: 18, strokeWidth: 2 } as const

function NavItem({ route, icon, label, compact }: { route: Route; icon: ReactNode; label: string; compact?: boolean }) {
  const active = useRouter((r) => r.route.name === route.name)
  const push = useRouter.getState().push
  return (
    <button type="button" className={s.item} aria-current={active ? 'page' : undefined} onClick={() => push(route)}
      aria-label={compact ? label : undefined} title={compact ? label : undefined}>
      <span className={s.itemIcon}>{icon}</span>
      {!compact && <span className={`${s.itemLabel} truncate`}>{label}</span>}
    </button>
  )
}

/** Service search on the rail, unified search in Alcyrel. */
function SearchField() {
  const route = useRouter((r) => r.route)
  const mine = routeSection(route) === 'mine'
  const { push, replace } = useRouter.getState()
  const service = useService((x) => x.current)
  const page = mine ? 'all-search' :
    service === 'youtube'
      ? 'yt-search'
      : service === 'spotify'
        ? 'spotify-search'
        : service === 'sc'
          ? 'sc-search'
          : 'search'
  const here = route.name === page
  const rawRouteQ =
    route.name === 'all-search' || route.name === 'search' || route.name === 'sc-search' || route.name === 'spotify-search' || route.name === 'yt-search'
      ? (route.q ?? '')
      : ''
  const [value, setValue] = useState(rawRouteQ.startsWith('genre:') ? '' : rawRouteQ)
  const ref = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!here || rawRouteQ.startsWith('genre:')) setValue('')
    else if (document.activeElement !== ref.current) setValue(rawRouteQ)
  }, [here, rawRouteQ])

  const update = (q: string) => {
    setValue(q)
    if (here) replace({ name: page, q })
    else push({ name: page, q })
  }

  return (
    <div className={s.searchArea} data-unified={mine || undefined}>
      <div className={s.search}>
        <Search size={15} strokeWidth={2.2} />
        <input
          ref={ref}
          id="global-search"
          aria-label={mine ? 'Поиск на всех площадках' : `Поиск: ${serviceInfo(service).name}`}
          aria-keyshortcuts="Control+f"
          className={s.searchInput}
          placeholder={
            mine
              ? 'Трек или исполнитель'
              : service === 'youtube'
                ? 'Поиск в YouTube'
                : service === 'spotify'
                  ? 'Поиск в Spotify'
                  : service === 'sc'
                    ? 'Поиск в SoundCloud'
                    : 'Поиск в VK'
          }
          value={value}
          spellCheck={false}
          onFocus={() => !here && push({ name: page, q: value })}
          onChange={(e) => update(e.target.value)}
          onKeyDown={(e) => {
            if (mine && here && !e.nativeEvent.isComposing && (e.key === 'ArrowDown' || e.key === 'Enter')) {
              const target = (e.key === 'Enter' ? document.querySelector<HTMLElement>('#unified-search [role="row"][tabindex]:not([data-disabled])') : null)
                ?? document.querySelector<HTMLElement>('#unified-search [data-search-entry]')
              if (target) { e.preventDefault(); target.focus() }
            }
            if (e.key === 'Escape') {
              if (here && (value || rawRouteQ)) replace({ name: page, q: '' })
              setValue('')
              ref.current?.blur()
            }
          }}
        />
        {value && (
          <button
            type="button"
            className={s.clearSearch}
            aria-label="Очистить поиск"
            onClick={() => {
              update('')
              ref.current?.focus()
            }}
          >
            <X size={14} />
          </button>
        )}
      </div>
      <button type="button" className={s.allSearch} aria-current={mine && here ? 'page' : undefined} aria-label="Искать на всех площадках" title="Искать на всех площадках"
        onClick={() => {
          if (!mine || !here) push({ name: 'all-search', q: value })
          requestAnimationFrame(() => ref.current?.focus())
        }}>
        <Globe size={17} strokeWidth={1.75} aria-hidden />
        <span>Все площадки</span>
        <ArrowUpRight size={15} aria-hidden />
      </button>
    </div>
  )
}

function PlaylistLinks() {
  const vkPhase = useSession((x) => x.phase)
  const route = useRouter((r) => r.route)
  const push = useRouter((r) => r.push)
  const q = useQuery({ queryKey: myPlaylistsKey(), queryFn: () => vk.getPlaylists(vk.getMeId(), 0, 200), enabled: vkPhase === 'ready' })
  if (vkPhase !== 'ready') return null
  if (q.isLoading) return <div className={s.hint}>Загружаем…</div>
  if (q.isError) return <div className={s.hint}>Плейлисты не загрузились</div>
  const items = q.data?.items ?? []
  if (!items.length) return <div className={s.hint}>Плейлистов пока нет</div>
  return (
    <>
      {items.map((p) => {
        const active = route.name === 'playlist' && route.id === p.id && route.ownerId === p.ownerId
        return (
          <button
            key={`${p.ownerId}_${p.id}`}
            type="button"
            className={`${s.item} ${s.playlistItem}`}
            aria-current={active ? 'page' : undefined}
            onClick={() => push({ name: 'playlist', ownerId: p.ownerId, id: p.id, accessKey: p.accessKey })}
            onContextMenu={(e) => {
              e.preventDefault()
              showMenu(e, playlistMenuItems(p, undefined))
            }}
          >
            <Artwork src={p.cover} mosaic={p.covers} size={24} radius={5} seed={p.title} />
            <span className={`${s.itemLabel} truncate`}>{p.title}</span>
          </button>
        )
      })}
    </>
  )
}

/** The person's SoundCloud playlists (own and liked), once signed in. */
function ScPlaylistLinks() {
  const route = useRouter((r) => r.route)
  const push = useRouter((r) => r.push)
  const phase = useScSession((x) => x.phase)
  const me = useScSession((x) => x.user?.id ?? 0)
  const q = useQuery({ queryKey: ['sc-my-playlists', me], queryFn: sc.getMyPlaylists, enabled: phase === 'signed-in' && me > 0 })
  if (phase !== 'signed-in') return null
  if (!me) return <div className={s.hint}>Загружаем…</div>
  if (q.isLoading) return <div className={s.hint}>Загружаем…</div>
  if (q.isError) return <div className={s.hint}>Плейлисты не загрузились</div>
  const items = q.data ?? []
  if (!items.length) return <div className={s.hint}>Плейлистов пока нет</div>
  return (
    <>
      {items.map((p) => {
        const active = route.name === 'sc-playlist' && route.id === p.id && route.urn === p.urn
        return (
          <button
            key={`${p.id}_${p.urn ?? ''}`}
            type="button"
            className={`${s.item} ${s.playlistItem}`}
            aria-current={active ? 'page' : undefined}
            onClick={() => push({ name: 'sc-playlist', id: p.id, urn: p.urn, title: p.title })}
            onContextMenu={(e) => showMenu(e, playlistMenuItems(p, undefined))}
          >
            <Artwork src={p.cover} size={24} radius={5} seed={p.title} />
            <span className={`${s.itemLabel} truncate`}>{p.title}</span>
          </button>
        )
      })}
    </>
  )
}

function VkNav() {
  const vkReady = useSession((x) => x.phase === 'ready')
  return (
    <>
      <div className={s.group}>
        <NavItem route={{ name: 'home' }} icon={<Home {...ic} />} label="Для вас" />
        <NavItem route={{ name: 'explore' }} icon={<Compass {...ic} />} label="Обзор" />
      </div>
      <div className={s.group}>
        <div className={s.groupHead}>Медиатека</div>
        <NavItem route={{ name: 'library' }} icon={<LibraryBig {...ic} />} label="Моя музыка" />
        <NavItem route={{ name: 'playlists' }} icon={<ListMusic {...ic} />} label="Плейлисты" />
        <NavItem route={{ name: 'friends' }} icon={<Users {...ic} />} label="Друзья" />
      </div>
      <div className={s.group}>
        <div className={s.groupHead}>
          Мои плейлисты
          <IconButton size={22} label="Новый плейлист" disabled={!vkReady} onClick={() => useSheet.getState().open({ kind: 'playlist-create' })}>
            <Plus size={15} strokeWidth={2.4} />
          </IconButton>
        </div>
        <PlaylistLinks />
      </div>
    </>
  )
}

function ScNav() {
  return (
    <>
      <div className={`${s.group} ${s.scShortcuts}`}>
        <NavItem route={{ name: 'sc-home' }} icon={<Home {...ic} />} label="Для вас" />
        <NavItem route={{ name: 'sc-stream' }} icon={<Rss {...ic} />} label="Лента" compact />
        <NavItem route={{ name: 'sc-following' }} icon={<Users {...ic} />} label="Подписки" compact />
      </div>
      <div className={s.group}>
        <div className={s.groupHead}>Медиатека</div>
        <NavItem route={{ name: 'sc-likes' }} icon={<Heart {...ic} />} label="Лайки" />
        <NavItem route={{ name: 'sc-playlists' }} icon={<ListMusic {...ic} />} label="Плейлисты" />
      </div>
      <div className={s.group}>
        <div className={s.groupHead}>Мои плейлисты</div>
        <ScPlaylistLinks />
      </div>
    </>
  )
}

/** «Моё»: Alcyrel's own albums and what was heard, whichever service it came from. */
function MineNav() {
  const route = useRouter((r) => r.route)
  const push = useRouter((r) => r.push)
  const list = useAlbums((x) => x.list)
  const docs = useAlbums((x) => x.docs)
  const albums = list.filter((e) => !e.removedAt && docs[e.id] && !docs[e.id].meta.deletedAt)
  return (
    <>
      <div className={s.group + ' ' + s.mine}>
        <NavItem route={{ name: 'recent' }} icon={<History {...ic} />} label="Недавние" />
        <NavItem route={{ name: 'saved-queues' }} icon={<ListMusic {...ic} />} label="Мои плейлисты" />
        <NavItem route={{ name: 'stats' }} icon={<ChartNoAxesColumn {...ic} />} label="Статистика" />
        <NavItem route={{ name: 'albums' }} icon={<Disc3 {...ic} />} label="Альбомы" />
      </div>
      <div className={s.group}>
        <div className={s.groupHead}>Мои альбомы</div>
        {albums.length === 0 && <div className={s.hint}>Альбомов пока нет</div>}
        {albums.map((e) => (
          <button
            key={e.id}
            type="button"
            className={`${s.item} ${s.playlistItem}`}
            aria-current={route.name === 'album' && route.id === e.id ? 'page' : undefined}
            onClick={() => push({ name: 'album', id: e.id })}
          >
            <Artwork {...albumArt(docs[e.id])} size={24} radius={5} seed={docs[e.id].meta.name || e.name} />
            <span className={`${s.itemLabel} truncate`}>{docs[e.id].meta.name || e.name}</span>
          </button>
        ))}
      </div>
    </>
  )
}

function UpdateCard() {
  const { phase, version, notes, progress, install, dismissed } = useUpdates()
  if (phase !== 'downloading' && (phase !== 'available' || dismissed)) return null
  return (
    <div className={s.update}>
      <div className={s.updateText}>
        <div className={s.updateTitle} title={'Alcyrel ' + version}>Alcyrel {version}</div>
        {phase === 'downloading' ? (
          <div className={s.updateSub}>Загружаем… {Math.round(progress * 100)}%</div>
        ) : notes?.trim() ? (
          <button
            type="button"
            className={`${s.updateSub} ${s.updateNotes}`}
            onClick={() => useSheet.getState().open({ kind: 'notes', title: `Что нового в ${version}`, notes, action: { label: 'Обновить', run: () => void install() } })}
          >
            Что нового
          </button>
        ) : (
          <div className={s.updateSub}>Новая версия</div>
        )}
      </div>
      {phase === 'available' && (
        <button type="button" className={s.dismissUpdate} onClick={() => void dismissUpdateBanner()}
          aria-label={'Скрыть уведомление о версии ' + version} title="Скрыть эту версию. Обновить можно в настройках">
          <X size={15} aria-hidden="true" />
        </button>
      )}
      <button type="button" className={s.updateBtn} disabled={phase === 'downloading'} onClick={() => void install()}>
        {phase === 'downloading' ? <Spinner size={14} /> : 'Обновить'}
      </button>
    </div>
  )
}

export function Sidebar() {
  const vkUser = useSession((x) => x.user)
  const vkPhase = useSession((x) => x.phase)
  const scUser = useScSession((x) => x.user)
  const scPhase = useScSession((x) => x.phase)
  const spUser = useSpotifySession((x) => x.user)
  const spPhase = useSpotifySession((x) => x.phase)
  const spBrowserUser = useSpotifyBrowserAccount((x) => x.status?.user)
  const ytUser = useYtSession((x) => x.user)
  const ytPhase = useYtSession((x) => x.phase)
  const push = useRouter((r) => r.push)
  const onSettings = useRouter((r) => r.route.name === 'settings')
  const service = useService((x) => x.current)
  const mine = useRouter((r) => routeSection(r.route) === 'mine')
  const feedbackOpen = useSheet((x) => x.sheet?.kind === 'feedback')
  const notificationsOpen = useSheet((x) => x.sheet?.kind === 'notifications')
  const unreadCount = useNotifications((n) => unreadNotificationCount(n.items, n.seenIds))
  // the account of the service picked on the rail
  const svcName = serviceInfo(service).name
  const user = accountFor(service, vkUser, scUser, spUser ?? spBrowserUser, ytUser)
  const signedIn =
    (service === 'vk' && vkPhase === 'ready') ||
    (service === 'sc' && scPhase === 'signed-in') ||
    (service === 'spotify' && (spPhase === 'signed-in' || Boolean(spBrowserUser))) ||
    (service === 'youtube' && ytPhase === 'signed-in')
  const signedOut =
    (service === 'vk' && vkPhase === 'none') ||
    (service === 'sc' && scPhase === 'signed-out') ||
    (service === 'spotify' && spPhase === 'signed-out' && !spBrowserUser) ||
    (service === 'youtube' && ytPhase === 'signed-out')
  const footerTitle = mine ? 'Alcyrel' : signedIn && user?.name ? user.name : svcName
  const footerSub = mine ? 'Моё' : signedIn ? svcName : signedOut ? 'Войти' : 'Проверка…'
  return (
    <nav className={s.sidebar} aria-label="Разделы">
      <div className={s.brand} data-tauri-drag-region>
        {mine ? <img src={appIcon} alt="" /> : <ServiceLogo id={service} size={22} tone="dark" />}
        {mine ? 'Alcyrel' : svcName}
      </div>
      <SearchField />
      <div className={s.scroll}>
        {mine ? (
          <MineNav />
        ) : service === 'youtube' ? (
          <YtNav />
        ) : service === 'spotify' ? (
          <SpotifyNav />
        ) : service === 'sc' ? (
          <ScNav />
        ) : (
          <VkNav />
        )}
      </div>
      <UpdateCard />
      <div className={s.footer}>
        <button type="button" className={s.user} title="Аккаунты и настройки" data-active={onSettings || undefined} onClick={() => push({ name: 'settings' })}>
          {mine ? (
            <img className={s.avatarApp} src={appIcon} alt="" />
          ) : signedIn && user?.photo ? (
            <img className={s.avatar} src={user.photo} alt="" referrerPolicy="no-referrer" />
          ) : signedIn ? (
            <span className={s.avatarFallback} aria-hidden="true">
              <UserRound size={15} strokeWidth={2} />
            </span>
          ) : (
            <span className={s.avatarLogo} aria-hidden="true">
              <ServiceLogo id={service} size={27} tone="dark" shape="circle" />
            </span>
          )}
          <span className={s.userMeta}>
            <div className={`${s.userName} truncate`} title={footerTitle}>{footerTitle}</div>
            <div className={`${s.userSub} truncate`} data-action={(!mine && signedOut) || undefined}>{footerSub}</div>
          </span>
        </button>
        <IconButton size={29} active={onSettings} label="Настройки" onClick={() => push({ name: 'settings' })}>
          <Settings size={17} strokeWidth={2} />
        </IconButton>
        <div className={s.footerActions}>
          <IconButton
            size={29}
            aria-haspopup="dialog"
            aria-expanded={notificationsOpen}
            active={notificationsOpen}
            className={s.bellBtn}
            data-unread={unreadCount > 0 ? 'true' : undefined}
            label={unreadCount > 0 ? `Уведомления. Непрочитанных: ${unreadCount}` : 'Уведомления и обновления'}
            onClick={() => useNotifications.getState().openSheet()}
          >
            <span key={unreadCount} className={s.bellWrap} aria-hidden="true">
              <Bell size={17} strokeWidth={2} />
              {unreadCount > 0 && <span className={s.bellBadge}>{unreadCount > 9 ? '9+' : unreadCount}</span>}
            </span>
          </IconButton>
          <IconButton
            size={29}
            aria-haspopup="dialog"
            aria-expanded={feedbackOpen}
            active={feedbackOpen}
            label="Написать разработчику · Обратная связь"
            onClick={() => useSheet.getState().open({ kind: 'feedback', defaultKind: 'bug' })}
          >
            <MessageSquareText size={17} strokeWidth={2} aria-hidden="true" />
          </IconButton>
        </div>
      </div>
    </nav>
  )
}

function SpotifyPlaylistLinks() {
  const route = useRouter((r) => r.route)
  const push = useRouter((r) => r.push)
  const phase = useSpotifySession((x) => x.phase)
  const q = useQuery({ queryKey: spKeys.myPlaylists(), queryFn: spotify.getMyPlaylists, enabled: phase === 'signed-in' })
  if (phase !== 'signed-in') return null
  if (q.isLoading) return <div className={s.hint}>Загружаем…</div>
  if (q.isError) return <div className={s.hint}>Плейлисты не загрузились</div>
  const items = q.data ?? []
  if (!items.length) return <div className={s.hint}>Плейлистов пока нет</div>
  return (
    <>
      {items.map((p) => {
        const active = route.name === 'spotify-playlist' && route.id === p.spotifyId
        return (
          <button
            key={p.spotifyId ?? p.id}
            type="button"
            className={`${s.item} ${s.playlistItem}`}
            aria-current={active ? 'page' : undefined}
            onClick={() => push({ name: 'spotify-playlist', id: p.spotifyId!, kind: p.type, title: p.title })}
            onContextMenu={(e) => {
              e.preventDefault()
              showMenu(e, playlistMenuItems(p, undefined))
            }}
          >
            <Artwork src={p.cover} size={24} radius={5} seed={p.title} />
            <span className={`${s.itemLabel} truncate`}>{p.title}</span>
          </button>
        )
      })}
    </>
  )
}

function SpotifyNav() {
  const route = useRouter((state) => state.route)
  const push = useRouter((state) => state.push)
  const current = (page: 'home' | 'browse' | 'library' | 'liked' | 'albums' | 'artists' | 'recent') =>
    route.name === 'spotify' && !route.q && !route.link && (route.page ?? 'home') === page ? 'page' : undefined
  return (
    <>
      <div className={s.group}>
        <button type="button" className={s.item} aria-current={current('home')} onClick={() => push({ name: 'spotify', page: 'home' })}>
          <span className={s.itemIcon}><Home {...ic} /></span>
          <span className={`${s.itemLabel} truncate`}>Для вас</span>
        </button>
        <button type="button" className={s.item} aria-current={current('browse')} onClick={() => push({ name: 'spotify', page: 'browse' })}>
          <span className={s.itemIcon}><Compass {...ic} /></span>
          <span className={`${s.itemLabel} truncate`}>Обзор</span>
        </button>
      </div>
      <div className={s.group}>
        <div className={s.groupHead}>Медиатека</div>
        <button type="button" className={s.item} aria-current={current('liked')} onClick={() => push({ name: 'spotify', page: 'liked' })}>
          <span className={s.itemIcon}><Heart {...ic} /></span>
          <span className={`${s.itemLabel} truncate`}>Любимые треки</span>
        </button>
        <button type="button" className={s.item} aria-current={current('albums')} onClick={() => push({ name: 'spotify', page: 'albums' })}>
          <span className={s.itemIcon}><Disc3 {...ic} /></span>
          <span className={`${s.itemLabel} truncate`}>Альбомы</span>
        </button>
        <button type="button" className={s.item} aria-current={current('artists')} onClick={() => push({ name: 'spotify', page: 'artists' })}>
          <span className={s.itemIcon}><Users {...ic} /></span>
          <span className={`${s.itemLabel} truncate`}>Исполнители</span>
        </button>
        <button type="button" className={s.item} aria-current={current('recent')} onClick={() => push({ name: 'spotify', page: 'recent' })}>
          <span className={s.itemIcon}><Clock3 {...ic} /></span>
          <span className={`${s.itemLabel} truncate`}>Недавнее</span>
        </button>
        <button type="button" className={s.item} aria-current={current('library')} onClick={() => push({ name: 'spotify', page: 'library' })}>
          <span className={s.itemIcon}><ListMusic {...ic} /></span>
          <span className={`${s.itemLabel} truncate`}>Плейлисты</span>
        </button>
      </div>
      <div className={s.group}>
        <div className={s.groupHead}>Мои плейлисты</div>
        <SpotifyPlaylistLinks />
      </div>
    </>
  )
}

function YtPlaylistLinks() {
  const route = useRouter((r) => r.route)
  const push = useRouter((r) => r.push)
  const phase = useYtSession((x) => x.phase)
  const user = useYtSession((x) => x.user)
  const q = useQuery({
    queryKey: ['yt-section', 'playlists', true, user?.channelId ?? ''],
    queryFn: () => yt.getSection('playlists'),
    enabled: phase === 'signed-in',
    staleTime: 2 * 60_000,
  })
  if (phase !== 'signed-in') return null
  if (q.isLoading) return <div className={s.hint}>Загружаем…</div>
  if (q.isError) return <div className={s.hint}>Плейлисты не загрузились</div>
  const items = q.data?.playlists ?? []
  if (!items.length) return <div className={s.hint}>Плейлистов пока нет</div>
  return (
    <>
      {items.map((p) => {
        const active = route.name === 'yt-playlist' && route.id === p.youtubeId
        return (
          <button
            key={p.youtubeId ?? p.id}
            type="button"
            className={`${s.item} ${s.playlistItem}`}
            aria-current={active ? 'page' : undefined}
            onClick={() => p.youtubeId && push({ name: 'yt-playlist', id: p.youtubeId, title: p.title })}
          >
            <Artwork src={p.cover} size={24} radius={5} seed={p.title} />
            <span className={`${s.itemLabel} truncate`}>{p.title}</span>
          </button>
        )
      })}
    </>
  )
}

function YtNav() {
  const route = useRouter((r) => r.route)
  const push = useRouter((r) => r.push)
  const youActive = (tab: 'channel' | 'history' | 'playlists' | 'watch-later' | 'liked' | 'your-videos') =>
    route.name === 'yt-you' && route.tab === tab ? 'page' : undefined

  return (
    <>
      <div className={s.group}>
        <button
          type="button"
          className={s.item}
          aria-current={route.name === 'yt-home' ? 'page' : undefined}
          onClick={() => push({ name: 'yt-home' })}
        >
          <span className={s.itemIcon}><Home {...ic} /></span>
          <span className={`${s.itemLabel} truncate`}>Главная</span>
        </button>
      </div>
      <div className={s.group}>
        <div className={s.groupHead}>Вы</div>
        <button type="button" className={s.item} aria-current={youActive('channel')} onClick={() => push({ name: 'yt-you', tab: 'channel' })}>
          <span className={s.itemIcon}><UserRound {...ic} /></span>
          <span className={`${s.itemLabel} truncate`}>Мой канал</span>
        </button>
        <button type="button" className={s.item} aria-current={youActive('history')} onClick={() => push({ name: 'yt-you', tab: 'history' })}>
          <span className={s.itemIcon}><History {...ic} /></span>
          <span className={`${s.itemLabel} truncate`}>История</span>
        </button>
        <button type="button" className={s.item} aria-current={youActive('playlists')} onClick={() => push({ name: 'yt-you', tab: 'playlists' })}>
          <span className={s.itemIcon}><ListMusic {...ic} /></span>
          <span className={`${s.itemLabel} truncate`}>Плейлисты</span>
        </button>
        <button type="button" className={s.item} aria-current={youActive('watch-later')} onClick={() => push({ name: 'yt-you', tab: 'watch-later' })}>
          <span className={s.itemIcon}><Clock3 {...ic} /></span>
          <span className={`${s.itemLabel} truncate`}>Смотреть позже</span>
        </button>
        <button type="button" className={s.item} aria-current={youActive('liked')} onClick={() => push({ name: 'yt-you', tab: 'liked' })}>
          <span className={s.itemIcon}><ThumbsUp {...ic} /></span>
          <span className={`${s.itemLabel} truncate`}>Понравившиеся</span>
        </button>
        <button type="button" className={s.item} aria-current={youActive('your-videos')} onClick={() => push({ name: 'yt-you', tab: 'your-videos' })}>
          <span className={s.itemIcon}><Film {...ic} /></span>
          <span className={`${s.itemLabel} truncate`}>Ваши видео</span>
        </button>
      </div>
      <div className={s.group}>
        <div className={s.groupHead}>Мои плейлисты</div>
        <YtPlaylistLinks />
      </div>
    </>
  )
}
