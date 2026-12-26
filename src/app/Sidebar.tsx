import { useQuery } from '@tanstack/react-query'
import { ChartNoAxesColumn } from 'lucide-react'
import { Bell, Clock3, Compass, Disc3, Download, Film, Heart, History, Home, LibraryBig, ListMusic, Plus, Rss, Search, Settings, ThumbsUp, UserRound, Users, X } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { Artwork, ServiceImage } from '../components/Artwork'
import { ActionButton, IconButton } from '../components/controls'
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
import { routeSection, sameRoute, useRouter, type Route } from './router'
import { accountFor, serviceInfo, useService } from './service'
import { useSession } from './session'
import { useSheet } from './sheetStore'
import { useReleaseTheme } from './useReleaseTheme'
import { useUi } from './ui'
import { myPlaylistsKey, playlistMenuItems } from './trackActions'
import { showMenu } from './menu'
import { useUpdates } from '../lib/updates'
import { isTauri } from '../lib/tauri'
import { toast } from './toast'
import { dismissUpdateBanner, unreadNotificationCount, useNotifications } from '../lib/notifications'
import { filterSearchHistory, useSearchHistory } from '../lib/searchHistory'
import { Spinner } from '../components/controls'
import { myTracksKey } from './library'
import { queryClient } from './queryClient'
import { scKeys } from '../sc/queries'

const ic = { size: 18, strokeWidth: 2 } as const
const newsUrl = 'https://t.me/alcyrel_news'

async function openTelegramNews() {
  if (!isTauri()) {
    window.open(newsUrl, '_blank', 'noopener,noreferrer')
    return
  }
  try {
    const { openUrl } = await import('@tauri-apps/plugin-opener')
    await openUrl(newsUrl)
  } catch {
    toast('Не удалось открыть Telegram. Канал — @alcyrel_news', 'error')
  }
}

function NavItem({ route, icon, label, compact }: { route: Route; icon: ReactNode; label: string; compact?: boolean }) {
  const current = useRouter((r) => r.route)
  const active = current.name === route.name
  const exact = sameRoute(current, route)
  const push = useRouter.getState().push
  const onClick = () => {
    if (exact) {
      if (route.name === 'library') void queryClient.invalidateQueries({ queryKey: myTracksKey() })
      else if (route.name === 'sc-likes') {
        const me = sc.getScMeId()
        if (me > 0) void queryClient.invalidateQueries({ queryKey: scKeys.likes(me) })
      }
      return
    }
    push(route)
  }
  return (
    <button type="button" className={s.item} aria-current={active ? 'page' : undefined} onClick={onClick}
      aria-label={compact ? label : undefined} data-tip={compact ? label : undefined}>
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
  const value = rawRouteQ.startsWith('genre:') ? '' : rawRouteQ
  const ref = useRef<HTMLInputElement>(null)
  const listId = useId()
  const [focused, setFocused] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  const [highlight, setHighlight] = useState(-1)
  const historyEntries = useSearchHistory((h) => h.entries)
  const recordHistory = useSearchHistory((h) => h.record)
  const removeHistory = useSearchHistory((h) => h.remove)
  const clearHistory = useSearchHistory((h) => h.clear)
  const suggestions = useMemo(() => filterSearchHistory(historyEntries, value), [historyEntries, value])
  const historyOpen = focused && !dismissed && suggestions.length > 0

  useEffect(() => {
    setHighlight((prev) => (prev >= suggestions.length ? -1 : prev))
  }, [suggestions.length])

  useEffect(() => {
    const trimmed = value.trim()
    if (!here || trimmed.length < 2) return
    const timer = setTimeout(() => {
      recordHistory(trimmed)
    }, 1200)
    return () => clearTimeout(timer)
  }, [here, value, recordHistory])

  const unified = route.name === 'all-search' || mine
  const all = route.name === 'all-search' && !route.filter
  const searchService = unified ? undefined : service
  const scopeName = searchService && serviceInfo(searchService).name
  const activeFilterName = route.name === 'all-search' && route.filter ? serviceInfo(route.filter).name : undefined

  const update = (q: string) => {
    if (route.name === 'all-search') replace({ ...route, q })
    else if (here) replace({ name: page, q })
    else push({ name: page, q })
  }

  const applyHistory = (entry: string) => {
    recordHistory(entry)
    update(entry)
    setDismissed(true)
    setHighlight(-1)
    requestAnimationFrame(() => ref.current?.focus({ preventScroll: true }))
  }

  const searchEverywhere = () => {
    const q = ref.current?.value ?? value
    if (q.trim().length >= 2) recordHistory(q)
    const next = { name: 'all-search', q } as const
    if (route.name === 'all-search') {
      if (route.filter || route.q !== next.q) replace(next)
    } else push(next)
    setDismissed(true)
    setHighlight(-1)
    requestAnimationFrame(() => ref.current?.focus({ preventScroll: true }))
  }

  return (
    <div
      className={s.searchArea}
      data-unified={mine || undefined}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) {
          setFocused(false)
          setDismissed(false)
          setHighlight(-1)
        }
      }}
    >
      <div className={s.search}>
        <Search size={15} strokeWidth={2.2} aria-hidden />
        <input
          ref={ref}
          id="global-search"
          name="alcyrel-global-search"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          aria-label={
            scopeName
              ? `Поиск: ${scopeName}`
              : activeFilterName
                ? `Поиск на всех площадках (фильтр результатов: ${activeFilterName})`
                : 'Поиск на всех площадках'
          }
          aria-keyshortcuts="Control+f"
          aria-autocomplete="list"
          aria-expanded={historyOpen}
          aria-controls={historyOpen ? listId : undefined}
          aria-activedescendant={historyOpen && highlight >= 0 ? `${listId}-${highlight}` : undefined}
          className={s.searchInput}
          placeholder={scopeName ? `Поиск в ${searchService === 'vk' ? 'VK' : scopeName}` : 'На всех площадках'}
          value={value}
          spellCheck={false}
          onFocus={() => {
            setFocused(true)
            setDismissed(false)
            setHighlight(-1)
            if (!here) push({ name: page, q: value })
          }}
          onChange={(e) => {
            setDismissed(false)
            setHighlight(-1)
            update(e.target.value)
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key === 'Enter') {
              e.preventDefault()
              searchEverywhere()
              return
            }
            if (historyOpen) {
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                setHighlight((prev) => (prev + 1) % suggestions.length)
                return
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault()
                setHighlight((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1))
                return
              }
              if (e.key === 'Enter' && highlight >= 0 && suggestions[highlight]) {
                e.preventDefault()
                applyHistory(suggestions[highlight]!)
                return
              }
              if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                setDismissed(true)
                setHighlight(-1)
                return
              }
            }
            if (e.key === 'Enter' && value.trim().length >= 2) {
              recordHistory(value)
              setDismissed(true)
            }
            if (mine && here && (e.key === 'ArrowDown' || e.key === 'Enter')) {
              const target = (e.key === 'Enter' ? document.querySelector<HTMLElement>('#unified-search [role="row"][tabindex]:not([data-disabled])') : null)
                ?? document.querySelector<HTMLElement>('#unified-search [data-search-entry]')
              if (target) { e.preventDefault(); target.focus() }
            }
            if (e.key === 'Escape') {
              if (here && rawRouteQ) update('')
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
              setDismissed(false)
              setHighlight(-1)
              ref.current?.focus()
            }}
          >
            <X size={14} />
          </button>
        )}
        <ActionButton className={s.scope} aria-current={all ? 'page' : undefined}
          label="Искать на всех площадках" title={all ? 'Поиск на всех площадках' : 'Искать на всех площадках'}
          aria-keyshortcuts="Alt+Enter" onClick={searchEverywhere}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <rect x="2.55" y="3.1" width="8" height="8" rx="2.65" />
            <rect x="2.55" y="13.55" width="8" height="8" rx="2.65" />
            <rect x="13" y="13.55" width="8" height="8" rx="2.65" />
            <g className={s.scopeTile}>
              <rect x="13.65" y="2.45" width="7.85" height="7.85" rx="2.35" transform="rotate(27 17.575 6.375)" />
            </g>
          </svg>
        </ActionButton>

        {historyOpen && (
          <div className={s.historyMenu} onMouseDown={(e) => e.preventDefault()}>
            <div className={s.historyHead}>
              <span>Недавние</span>
              <button
                type="button"
                className={s.historyClear}
                onClick={() => {
                  clearHistory()
                  setHighlight(-1)
                  ref.current?.focus({ preventScroll: true })
                }}
              >
                Очистить
              </button>
            </div>
            <div id={listId} role="listbox" aria-label="История поиска" className={s.historyList}>
              {suggestions.map((entry, idx) => (
                <div
                  key={entry}
                  id={`${listId}-${idx}`}
                  role="option"
                  aria-selected={idx === highlight}
                  className={s.historyRow}
                  data-active={idx === highlight || undefined}
                  onMouseEnter={() => setHighlight(idx)}
                  onClick={() => applyHistory(entry)}
                >
                  <Clock3 size={13} strokeWidth={2} className={s.historyIcon} aria-hidden="true" />
                  <span className={`${s.historyText} truncate`}>{entry}</span>
                  <button
                    type="button"
                    className={s.historyRemove}
                    tabIndex={-1}
                    aria-label={`Удалить «${entry}» из истории`}
                    onClick={(e) => {
                      e.stopPropagation()
                      removeHistory(entry)
                      ref.current?.focus({ preventScroll: true })
                    }}
                  >
                    <X size={13} strokeWidth={2.2} aria-hidden="true" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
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
  if (q.isError) return (
    <div className={s.hintRow}>
      <span>Плейлисты не загрузились</span>
      <button type="button" className={s.retryInline} onClick={() => void q.refetch()}>Повторить</button>
    </div>
  )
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
  if (q.isError) return (
    <div className={s.hintRow}>
      <span>Плейлисты не загрузились</span>
      <button type="button" className={s.retryInline} onClick={() => void q.refetch()}>Повторить</button>
    </div>
  )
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
        <NavItem route={{ name: 'downloads' }} icon={<Download {...ic} />} label="Загрузки" />
        <NavItem route={{ name: 'saved-queues' }} icon={<ListMusic {...ic} />} label="Мои плейлисты" />
        <NavItem route={{ name: 'stats' }} icon={<ChartNoAxesColumn {...ic} />} label="Статистика" />
        <NavItem route={{ name: 'albums' }} icon={<Disc3 {...ic} />} label="Альбомы" />
      </div>
      <div className={s.group}>
        <div className={s.groupHead}>Мои альбомы</div>
        {albums.length === 0 && (
          <button type="button" className={s.createAlbum} aria-haspopup="dialog"
            onClick={() => useSheet.getState().open({ kind: 'album-create' })}>
            <Plus size={15} aria-hidden /> Создать альбом
          </button>
        )}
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
  const { phase, version, notes, progress, error, install, dismissed } = useUpdates()
  const isRetryableError = phase === 'error' && Boolean(version) && !dismissed
  const visible = phase === 'downloading' || (phase === 'available' && !dismissed) || isRetryableError
  const theme = useReleaseTheme(visible)
  if (!visible) return null
  return (
    <div className={s.update} {...theme}>
      <div className={s.updateText}>
        <div className={s.updateTitle} data-tip={'Alcyrel ' + version}>Alcyrel {version}</div>
        {phase === 'downloading' ? (
          <div className={s.updateSub}>Загружаем… {Math.round(progress * 100)}%</div>
        ) : isRetryableError ? (
          <div className={s.updateSub} data-tip={error}>{error || 'Ошибка загрузки'}</div>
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
      {(phase === 'available' || isRetryableError) && (
        <button type="button" className={s.dismissUpdate} onClick={() => {
          if (phase === 'available') void dismissUpdateBanner()
          else useUpdates.setState({ dismissed: true })
        }}
          aria-label={'Скрыть уведомление о версии ' + version} data-tip="Скрыть эту версию. Обновить можно в настройках">
          <X size={15} aria-hidden="true" />
        </button>
      )}
      <button type="button" className={s.updateBtn} disabled={phase === 'downloading'} onClick={() => void install()}>
        {phase === 'downloading' ? <Spinner size={14} /> : isRetryableError ? 'Повторить' : 'Обновить'}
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
  const fullscreen = useUi(u => u.fullscreen)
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
      <div className={s.brand} data-tauri-drag-region={fullscreen ? undefined : true}>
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
        <button type="button" className={s.user} data-tip="Аккаунты и настройки" onClick={() => push({ name: 'settings' })}>
          {mine ? (
            <img className={s.avatarApp} src={appIcon} alt="" />
          ) : signedIn && user?.photo ? (
            <ServiceImage className={s.avatar} src={user.photo} alt="" referrerPolicy="no-referrer" />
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
            <div className={`${s.userName} truncate`} data-tip={footerTitle}>{footerTitle}</div>
            <div className={`${s.userSub} truncate`} data-action={(!mine && signedOut) || undefined}>{footerSub}</div>
          </span>
        </button>
        <div className={s.footerActions}>
          <IconButton size={30} className={s.telegramBtn} label="Новости Alcyrel в Telegram" onClick={openTelegramNews}>
            <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M2.13 10.74C8.03 8.17 11.96 6.47 13.93 5.65C19.55 3.31 20.72 2.9 21.48 2.89C21.65 2.89 22.02 2.93 22.26 3.13C22.46 3.29 22.51 3.52 22.54 3.68C22.56 3.84 22.59 4.2 22.57 4.48C22.26 7.68 20.94 15.45 20.27 19.04C19.99 20.56 19.43 21.07 18.89 21.12C17.72 21.23 16.83 20.35 15.7 19.61C13.93 18.45 12.93 17.73 11.21 16.6C9.23 15.29 10.51 14.57 11.64 13.4C11.93 13.1 17.11 8.39 17.21 7.96C17.22 7.91 17.23 7.71 17.11 7.6C16.99 7.49 16.82 7.53 16.69 7.56C16.51 7.6 13.66 9.48 8.16 13.2C7.35 13.75 6.62 14.01 5.96 14C5.24 13.98 3.85 13.6 2.82 13.26C1.56 12.85.56 12.63.65 11.94C.69 11.58 1.18 11.18 2.13 10.74Z" />
            </svg>
          </IconButton>
          <IconButton
            size={30}
            active={onSettings}
            className={s.settingsBtn}
            label="Настройки"
            onClick={() => push({ name: 'settings' })}
          >
            <Settings size={17} strokeWidth={2} />
          </IconButton>
          <IconButton
            size={30}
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
  if (q.isError) return (
    <div className={s.hintRow}>
      <span>Плейлисты не загрузились</span>
      <button type="button" className={s.retryInline} onClick={() => void q.refetch()}>Повторить</button>
    </div>
  )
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
  if (q.isError) return (
    <div className={s.hintRow}>
      <span>Плейлисты не загрузились</span>
      <button type="button" className={s.retryInline} onClick={() => void q.refetch()}>Повторить</button>
    </div>
  )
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
