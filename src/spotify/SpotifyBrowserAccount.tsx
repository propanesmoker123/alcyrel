import { useInfiniteQuery } from '@tanstack/react-query'
import { useEffect, useId, useState } from 'react'
import { create } from 'zustand'
import { queryClient } from '../app/queryClient'
import { useRouter } from '../app/router'
import { Button, Spinner } from '../components/controls'
import { invoke, isTauri } from '../lib/tauri'
import styles from './SpotifyBrowserAccount.module.css'

interface Status {
  available: boolean
  user: { name: string } | null
}
type StatusResponse = Status & { error?: string }

type AccountAction = 'connect' | 'cancel' | 'disconnect'
type Collection = 'tracks' | 'playlists'
type Request =
  | { kind: 'status' | AccountAction }
  | { kind: 'library'; collection: Collection; offset: number }
  | { kind: 'open'; collection: Collection; id: string }

interface LibraryPage {
  items: { id: string; name: string; description?: string }[]
  nextOffset: number | null
}

interface BrowserAccountState {
  status: Status | null
  error: string | null
  busy: AccountAction | null
  returned: boolean
  checking: boolean
  checkFailed: boolean
  libraryRevision: number
  refresh(): Promise<void>
  run(action: AccountAction): Promise<void>
}

const LIBRARY_KEY = ['spotify-browser', 'library'] as const
const CHECK_ERROR = 'Не удалось проверить подключение Spotify.'
const CONNECTION_EXPIRED = 'Вход в Spotify истёк. Подключите аккаунт снова.'
const NATIVE_ERRORS = new Set([
  CONNECTION_EXPIRED,
  'Вход через браузер отменён.',
  'В Spotify не подтверждён доступ к медиатеке.',
  'Время входа в Spotify истекло. Попробуйте снова.',
  'Не удалось открыть браузер.',
  'Spotify не дал доступ к аккаунту. Для приложения в режиме разработки добавьте этот аккаунт в список пользователей.',
  'Spotify временно ограничил запросы. Повторите позже.',
])
const PORT_BUSY_RE = /^Порт \d+ занят\. Освободите его и повторите вход в Spotify\.$/
const ACTION_ERRORS = {
  connect: 'Не удалось подключить Spotify. Повторите вход в системном браузере.',
  cancel: 'Не удалось отменить подключение. Попробуйте ещё раз.',
  disconnect: 'Не удалось отключить Spotify. Попробуйте ещё раз.',
}

function spotifyBrowser<T>(request: Request): Promise<T> {
  return invoke<T>('spotify_browser', { request })
}

function browserError(error: unknown, fallback: string) {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return NATIVE_ERRORS.has(message) || PORT_BUSY_RE.test(message) ? message : fallback
}

let actionRevision = 0
let statusRequest: Promise<void> | null = null

export const useSpotifyBrowserAccount = create<BrowserAccountState>((set, get) => ({
  status: null,
  error: null,
  busy: null,
  returned: false,
  checking: false,
  checkFailed: false,
  libraryRevision: 0,

  async refresh() {
    if (!isTauri() || get().busy) return
    if (statusRequest) return statusRequest
    const revision = actionRevision
    set({ checking: true })
    const request = spotifyBrowser<StatusResponse>({ kind: 'status' })
      .then(({ error: nativeError, ...status }) => {
        if (revision !== actionRevision) return
        const checkFailed = Boolean(nativeError)
        const error = checkFailed ? browserError(nativeError, CHECK_ERROR) : get().checkFailed ? null : get().error
        if (get().status?.user?.name !== status.user?.name) {
          queryClient.removeQueries({ queryKey: LIBRARY_KEY })
          set((s) => ({ status, error, checkFailed, libraryRevision: s.libraryRevision + 1 }))
        } else {
          set({ status, error, checkFailed })
        }
      })
      .catch(() => {
        if (revision === actionRevision) {
          set({ error: CHECK_ERROR, checkFailed: true })
        }
      })
      .finally(() => {
        statusRequest = null
        set({ checking: false })
      })
    statusRequest = request
    return request
  },

  async run(action) {
    const { busy, status } = get()
    if (!status?.available || (action === 'cancel' ? busy !== 'connect' : busy !== null)) return
    const revision = ++actionRevision
    set({ busy: action, returned: false, error: null, checkFailed: false })
    try {
      const status = await spotifyBrowser<Status>({ kind: action })
      if (revision !== actionRevision) return
      queryClient.removeQueries({ queryKey: LIBRARY_KEY })
      set((s) => ({ status, busy: null, returned: false, libraryRevision: s.libraryRevision + 1 }))
    } catch (error) {
      if (revision !== actionRevision) return
      set({ busy: null, returned: false, error: browserError(error, ACTION_ERRORS[action]) })
      if (action === 'cancel') void get().refresh()
    }
  },
}))

export function applySpotifyBrowserReturned() {
  if (useSpotifyBrowserAccount.getState().busy === 'connect') {
    useSpotifyBrowserAccount.setState({ returned: true })
  }
}

function BrowserLibrary({ revision }: { revision: number }) {
  const [collection, setCollection] = useState<Collection>('tracks')
  const refresh = useSpotifyBrowserAccount((s) => s.refresh)
  const busy = useSpotifyBrowserAccount((s) => s.busy !== null)
  const query = useInfiniteQuery({
    queryKey: [...LIBRARY_KEY, revision, collection],
    queryFn: ({ pageParam }) => spotifyBrowser<LibraryPage>({ kind: 'library', collection, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (last, _pages, offset) =>
      last.nextOffset !== null && Number.isSafeInteger(last.nextOffset) && last.nextOffset > offset ? last.nextOffset : undefined,
    retry: false,
  })
  const error = query.isError ? browserError(query.error, '') : ''
  useEffect(() => {
    if (error !== CONNECTION_EXPIRED) return
    useSpotifyBrowserAccount.setState({ error })
    void refresh()
  }, [error, refresh])

  const loadedItems = query.data?.pages.flatMap((page) => page.items) ?? []
  const items = [...new Map(loadedItems.map((item) => [item.id, item])).values()]
  const openInPlayer = (item: { id: string; name: string }) => {
    if (collection === 'playlists') {
      useRouter.getState().push({ name: 'spotify-playlist', id: item.id, kind: 'playlist', title: item.name })
    } else {
      useRouter.getState().push({ name: 'spotify-search', uri: `spotify:track:${item.id}`, q: item.name })
    }
  }
  return (
    <div className={styles.library}>
      <div role="group" aria-label="Медиатека Spotify" className={styles.actions}>
        <Button variant={collection === 'tracks' ? 'tinted' : 'gray'} aria-pressed={collection === 'tracks'} onClick={() => setCollection('tracks')}>
          Сохранённые треки
        </Button>
        <Button variant={collection === 'playlists' ? 'tinted' : 'gray'} aria-pressed={collection === 'playlists'} onClick={() => setCollection('playlists')}>
          Плейлисты
        </Button>
      </div>
      {query.isPending && <p className={styles.loading}><Spinner size={15} /> Загружаем медиатеку…</p>}
      {query.isError && (
        <div className={styles.actions}>
          <p role="alert" className={styles.error}>
            {error || (query.isFetchNextPageError ? 'Не удалось загрузить следующую страницу Spotify.' : 'Не удалось загрузить медиатеку Spotify.')}
          </p>
          <Button disabled={query.isFetching || busy} onClick={() => void (query.isFetchNextPageError ? query.fetchNextPage() : query.refetch())}>
            Повторить
          </Button>
        </div>
      )}
      {query.isSuccess && !items.length && !query.hasNextPage && (
        <p>{collection === 'tracks' ? 'Сохранённых треков пока нет.' : 'Плейлистов пока нет.'}</p>
      )}
      {items.length > 0 && (
        <ul className={styles.items}>
          {items.map((item) => (
            <li key={item.id} className={styles.item}>
              <div className={styles.itemText}>
                <span>{item.name}</span>
                {item.description && <span className={styles.secondary}>{item.description}</span>}
              </div>
              <Button aria-label={`Открыть «${item.name}» в Alcyrel`} disabled={busy} onClick={() => openInPlayer(item)}>
                Открыть
              </Button>
            </li>
          ))}
        </ul>
      )}
      {query.hasNextPage && !query.isFetchNextPageError && (
        <div className={styles.actions}>
          <Button disabled={query.isFetching || busy} onClick={() => void query.fetchNextPage()}>
            {query.isFetchingNextPage && <Spinner size={14} />} Загрузить ещё
          </Button>
        </div>
      )}
    </div>
  )
}

export function SpotifyBrowserAccount({ signIn = false, compact = false }: { signIn?: boolean; compact?: boolean }) {
  const { status, error, busy, returned, checking, checkFailed, libraryRevision, refresh, run } = useSpotifyBrowserAccount()
  const [showLibrary, setShowLibrary] = useState(signIn && !compact)
  const headingId = useId()
  useEffect(() => { void refresh() }, [refresh])

  if (!status && signIn && isTauri()) {
    if (checkFailed) return (
      <div className={styles.panel}>
        <p role="alert">{error}</p>
        <div className={styles.actions}>
          <Button disabled={checking} onClick={() => void refresh()}>Повторить проверку</Button>
        </div>
      </div>
    )
    if (!compact) return <p role="status"><Spinner size={15} /> Проверяем подключение медиатеки Spotify…</p>
  }
  if (!status?.available) return null
  const waiting = busy === 'connect' || busy === 'cancel'

  return (
    <section className={styles.panel} aria-labelledby={headingId}>
      <h2 id={headingId}>Медиатека Spotify</h2>
      {status.user && <p>Аккаунт {status.user.name}</p>}
      {waiting && (
        <p className={styles.loading} role="status">
          <Spinner size={15} /> {returned ? 'Проверяем аккаунт Spotify…' : 'Подтвердите доступ в браузере. Alcyrel откроется автоматически.'}
        </p>
      )}
      {error && <p role="alert" className={styles.error}>{error}</p>}
      <div className={styles.actions}>
        {checkFailed && (
          <Button disabled={checking || !!busy} onClick={() => void refresh()}>Повторить проверку</Button>
        )}
        {waiting ? (
          <Button disabled={busy === 'cancel'} onClick={() => void run('cancel')}>
            {busy === 'cancel' && <Spinner size={14} />} Отменить подключение
          </Button>
        ) : status.user ? (
          <>
            <Button aria-expanded={showLibrary} disabled={!!busy} onClick={() => setShowLibrary(!showLibrary)}>
              {showLibrary ? 'Свернуть медиатеку' : 'Показать медиатеку'}
            </Button>
            <Button variant="danger" disabled={!!busy} onClick={() => void run('disconnect')}>
              {busy === 'disconnect' && <Spinner size={14} />} Отключить аккаунт в браузере
            </Button>
          </>
        ) : (
          <Button disabled={checking} onClick={() => void run('connect')}>Подключить медиатеку через браузер</Button>
        )}
      </div>
      {status.user && showLibrary && <BrowserLibrary revision={libraryRevision} />}
    </section>
  )
}
