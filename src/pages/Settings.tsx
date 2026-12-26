import { useQuery } from '@tanstack/react-query'
import {
  ArrowDownToLine,
  Bell,
  Bug,
  Check,
  ChevronDown,
  CircleHelp,
  Copy,
  FolderOpen,
  Globe,
  ImagePlus,
  Info,
  Keyboard,
  Lightbulb,
  Link2,
  Monitor,
  MonitorSmartphone,
  Moon,
  Palette,
  Plus,
  Puzzle,
  RotateCcw,
  SlidersHorizontal,
  UserRound,
  X,
} from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { version as appVersion } from '../../package.json'
import appIcon from '../assets/app-icon.png'
import { useRouter } from '../app/router'
import { useScroller } from '../app/scroller'
import { useSession } from '../app/session'
import { useSheet } from '../app/sheetStore'
import { useReleaseTheme } from '../app/useReleaseTheme'
import { cancelPendingLink, renameDevice, unlinkAll, unlinkHere, useDevices } from '../connect/devices'
import { onlineDevices } from '../connect/logic'
import { toast } from '../app/toast'
import { Button, IconButton, Spinner, Switch } from '../components/controls'
import { HotkeyInput } from '../components/HotkeyInput'
import { ObsOverlaySettings } from '../components/ObsOverlaySettings'
import { PageHeader } from '../components/PageHeader'
import { ServiceLogo } from '../components/ServiceLogo'
import { Slider } from '../components/Slider'
import { PRESETS, usePlaybackMesh } from '../components/Wallpaper'
import { scrollWithin } from '../lib/scrollWithin'
import { useArtworkSrc } from '../lib/artworkProxy'
import { useStill } from '../lib/useStill'
import { choiceIndex } from '../lib/choiceNavigation'
import { useNotifications } from '../lib/notifications'
import { useHotkeyStatus } from '../lib/globalHotkeys'
import { copyJournal, openJournalFolder } from '../lib/journal'
import { DEFAULT_HOTKEYS, HOTKEY_LABELS, findDuplicateHotkeys, type HotkeyAction } from '../lib/hotkeys'
import {
  ISLAND_MAX_TRANSPARENCY,
  COVER_EFFECT_META,
  COVER_EFFECTS,
  KARAOKE_META,
  KARAOKE_STYLES,
  PARTICLE_STYLES,
  PARTICLE_STYLE_META,
  WALLPAPER_PRESETS,
  selectedParticleStyle,
  useSettings,
  type CoverEffect,
  type KaraokeStyle,
  type ParticleStyle,
  type WallpaperConfig,
} from '../lib/settings'
import { isTauri } from '../lib/tauri'
import { getDiscordRpcStatus } from '../lib/discordRpc'
import { getDefaultDownloadDir, revealDownload } from '../lib/downloads'
import { deleteWallpaper, listWallpapers, pickWallpaper, wallpaperKind, wallpaperUrl } from '../lib/wallpaper'
import { useUpdates } from '../lib/updates'
import { clearCatalogSnapshotsOnly, readCacheUsageBytes } from '../lib/warmCache'
import { clearAllLyricsCache } from '../lyrics/cache'
import { queryClient } from '../app/queryClient'
import { isDrmAvailable } from '../sc/normalize'
import { useSpotifyBrowserAccount } from '../spotify/SpotifyBrowserAccount'
import { usePlayer } from '../player/store'
import { parseSleepMinutes, useSleepTimer } from '../player/sleepTimer'
import { formatTime } from '../lib/format'
import { useScSession } from '../sc/session'
import { useSpotifySession } from '../spotify/session'
import { SpotifyBrowserAccount } from '../spotify/SpotifyBrowserAccount'
import { SpotifyLoginButtons } from '../spotify/SpotifySignIn'
import { ScLoginButtons } from './sc/ScGate'
import { VkLoginButtons } from './Login'
import { serviceInfo, useService } from '../app/service'
import { IslandProgressPicker } from '../components/IslandProgressPicker'
import { bridgeWaitingText, useExtensionBridge } from '../onboarding/store'
import { useYtSession } from '../youtube/session'
import type { ServiceId } from '../vk/models'
import { SettingFinder } from './SettingFinder'
import { NetworkSettings } from './NetworkSettings'
import { TAB_LABELS, type SettingsTab, type SettingTarget } from './settingsIndex'
import s from './Settings.module.css'

const ACCENTS = ['#ff375f', '#ff453a', '#ff9f0a', '#ffd60a', '#30d158', '#40cbe0', '#0a84ff', '#5e5ce6', '#bf5af2']

const COLOR_NAMES = ['Розовый', 'Красный', 'Оранжевый', 'Жёлтый', 'Зелёный', 'Бирюзовый', 'Синий', 'Индиго', 'Фиолетовый']

const TABS: { id: SettingsTab; icon: ReactNode }[] = [
  { id: 'accounts', icon: <UserRound size={15} strokeWidth={2} /> },
  { id: 'appearance', icon: <Palette size={15} strokeWidth={2} /> },
  { id: 'player', icon: <SlidersHorizontal size={15} strokeWidth={2} /> },
  { id: 'hotkeys', icon: <Keyboard size={15} strokeWidth={2} /> },
  { id: 'devices', icon: <MonitorSmartphone size={15} strokeWidth={2} /> },
  { id: 'network', icon: <Globe size={15} strokeWidth={2} /> },
  { id: 'about', icon: <Info size={15} strokeWidth={2} /> },
]

function Group({ title, children, note, actions }: { title?: string; children: ReactNode; note?: ReactNode; actions?: ReactNode }) {
  return (
    <section className={s.group}>
      {title && (
        <div className={s.groupHead}>
          <h2 className={s.groupTitle}>{title}</h2>
          {actions && <div className={s.jumps}>{actions}</div>}
        </div>
      )}
      <div className={s.card}>{children}</div>
      {note && <p className={s.note}>{note}</p>}
    </section>
  )
}

function Row({ title, sub, stacked, children }: { title: string; sub?: ReactNode; stacked?: boolean; children?: ReactNode }) {
  return (
    <div role="group" aria-label={title} tabIndex={-1} data-setting={title} className={stacked ? `${s.row} ${s.rowStacked}` : s.row}>
      <div className={s.rowText}>
        <div className={s.rowTitle}>{title}</div>
        {sub && <div className={s.rowSub}>{sub}</div>}
      </div>
      {children}
    </div>
  )
}

function DiscordRpcRow() {
  const enabled = useSettings((x) => x.discordRpc)
  const togetherButton = useSettings((x) => x.discordRpcTogether)
  const update = useSettings((x) => x.update)
  const [status, setStatus] = useState<{ configured: boolean; connected: boolean } | null>(null)
  const desktop = isTauri()

  useEffect(() => {
    if (!desktop || !enabled) {
      setStatus(null)
      return
    }
    let alive = true
    void getDiscordRpcStatus()
      .then((res) => {
        if (alive) setStatus(res)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [desktop, enabled])

  const sub = !desktop
    ? 'Доступно в приложении для Windows'
    : !enabled
      ? 'Показывать текущий трек в профиле Discord'
      : status?.connected
        ? 'Подключено к Discord — текущий трек отображается в профиле'
        : 'Показывает текущий трек в профиле Discord, когда приложение запущено'

  return (
    <>
      <Row title="Статус в Discord" sub={sub}>
        <Switch label="Статус в Discord" checked={enabled} onChange={(v) => update({ discordRpc: v })} />
      </Row>
      {desktop && enabled && (
        <Row
          title="Кнопка «Слушать вместе» в Discord"
          sub="Пока открыта ваша комната, друзья в Discord смогут подключиться к ней в один клик"
        >
          <Switch
            label="Кнопка «Слушать вместе» в Discord"
            checked={togetherButton}
            onChange={(v) => update({ discordRpcTogether: v })}
          />
        </Row>
      )}
    </>
  )
}

function DownloadDirRow() {
  const downloadDir = useSettings((x) => x.downloadDir)
  const update = useSettings((x) => x.update)
  const [defaultDir, setDefaultDir] = useState('')
  const desktop = isTauri()

  useEffect(() => {
    if (!desktop) return
    let alive = true
    void getDefaultDownloadDir()
      .then((dir) => {
        if (alive) setDefaultDir(dir)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [desktop])

  const shownPath = downloadDir || defaultDir || 'Музыка\\Alcyrel'

  const pickDir = async () => {
    if (!desktop) return
    try {
      const { open } = await import('@tauri-apps/plugin-dialog')
      const picked = await open({
        directory: true,
        multiple: false,
        defaultPath: downloadDir || defaultDir || undefined,
      })
      if (typeof picked === 'string' && picked.trim()) {
        update({ downloadDir: picked.trim() })
      }
    } catch (e) {
      toast(`Не удалось выбрать папку: ${String(e)}`, 'error')
    }
  }

  return (
    <Row title="Папка загрузок" sub={shownPath}>
      <div className={s.rowButtons}>
        <Button disabled={!desktop} onClick={() => void pickDir()}>
          Выбрать
        </Button>
        <Button disabled={!desktop} onClick={() => void revealDownload()}>
          <FolderOpen size={15} /> Открыть
        </Button>
        {downloadDir && (
          <Button onClick={() => update({ downloadDir: '' })}>
            <RotateCcw size={14} /> Сбросить
          </Button>
        )}
      </div>
    </Row>
  )
}

function SleepTimerRow() {
  const { deadline, start, cancel } = useSleepTimer()
  const remote = usePlayer((p) => !!p.remoteName)
  const [minutes, setMinutes] = useState('30')
  const value = parseSleepMinutes(minutes)
  const valid = value !== null
  const errorId = useId()
  const invalid = !valid && !!minutes && !remote && !deadline
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!deadline) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [deadline])
  return (
    <Row title="Таймер сна" sub={invalid
      ? <span id={errorId} role="alert" className={s.timerError}>Введите от 1 до 1440 минут</span>
      : remote ? 'Доступен на устройстве воспроизведения' : 'Звук плавно стихнет за 10 секунд'}>
      {deadline ? (
        <div className={s.timer}>
          <span className={s.countdown} role="timer"><Moon size={15} />{formatTime(Math.max(0, Math.ceil((deadline - now) / 1000)))}</span>
          <Button onClick={cancel}>Отменить</Button>
        </div>
      ) : (
        <form className={s.timer} data-tip={remote ? 'Доступен на устройстве воспроизведения' : 'За 10 секунд до паузы музыка плавно затихнет'}
          onSubmit={(event) => {
            event.preventDefault()
            if (valid && !remote) start(value)
          }}>
          <div className={s.timerPresets} role="group" aria-label="Быстрый выбор времени">
            {[15, 30, 60].map(m => (
              <button key={m} type="button" disabled={remote} aria-pressed={value === m} aria-label={`${m} мин`}
                onClick={() => setMinutes(String(m))}>{m}</button>
            ))}
          </div>
          <label className={s.minutes}>
            <Moon size={15} aria-hidden="true" />
            <input aria-label="Таймер сна в минутах" inputMode="numeric" autoComplete="off" disabled={remote}
              value={minutes} aria-invalid={invalid} aria-describedby={invalid ? errorId : undefined} placeholder="30"
              onFocus={(event) => event.target.select()}
              onChange={(event) => setMinutes(event.target.value)} />
            мин
          </label>
          <Button variant="tinted" type="submit" disabled={!valid || remote}>Запустить</Button>
        </form>
      )}
    </Row>
  )
}

function AccountRow({ service, connected, avatar: original, status, statusRole, children }: {
  service: ServiceId
  connected?: boolean
  avatar?: string | null
  status: string
  statusRole?: 'status' | 'alert'
  children: ReactNode
}) {
  const name = serviceInfo(service).name
  const avatar = useArtworkSrc(original)
  const [brokenAvatar, setBrokenAvatar] = useState<string>()
  const showAvatar = avatar && avatar !== brokenAvatar
  return (
    <div role="group" aria-label={name} data-account={service} data-connected={connected || undefined} tabIndex={-1} data-setting={name} className={`${s.row} ${s.accountRow}`}>
      <div className={s.accountInfo}>
        <div className={s.accountIcon} aria-hidden="true">
          {showAvatar ? (
            <>
              <img src={avatar} alt="" referrerPolicy="no-referrer" onError={() => setBrokenAvatar(avatar)} />
              <span className={s.accountStamp}><ServiceLogo id={service} size={17} tone="dark" shape="circle" /></span>
            </>
          ) : <ServiceLogo id={service} size={38} tone="dark" />}
        </div>
        <div className={s.rowText}>
          <div className={s.accountHeading}>
            <span className={s.rowTitle}>{name}</span>
            {connected && !status.startsWith('Подключён') && <span className={s.connected}><Check size={12} strokeWidth={2.5} />Подключён</span>}
            {!connected && statusRole === 'status' && <Spinner size={14} />}
          </div>
          <div className={s.rowSub} role={statusRole}>{status}</div>
        </div>
      </div>
      <div className={s.accountActions}>{children}</div>
    </div>
  )
}

function VkAccount() {
  const { phase, user, loggingIn, browserPending, busy, error, loginGuidance, login, logout } = useSession()
  const signedIn = phase === 'ready'
  const checking = phase === 'pending' || loggingIn || browserPending
  let status = 'Не подключён'
  if (signedIn) status = user?.name || 'Подключён'
  else if (error) status = error
  else if (browserPending) status = loginGuidance ?? 'Завершите вход в браузере…'
  else if (loggingIn) status = busy ? 'Проверяем доступ…' : 'Открыто окно входа'
  else if (phase === 'pending') status = 'Проверка сессии…'

  return (
    <AccountRow service="vk" connected={signedIn} avatar={signedIn ? user?.photo : undefined} status={status} statusRole={error && !signedIn ? 'alert' : checking && !signedIn ? 'status' : undefined}>
      {signedIn ? (
        <Button variant="danger" aria-label="Выйти из VK" onClick={() => void logout()}>Выйти</Button>
      ) : loggingIn ? (
        <Button onClick={() => void login()}>К окну входа</Button>
      ) : <VkLoginButtons compact />}
    </AccountRow>
  )
}

function SoundCloudAccount() {
  const sc = useScSession()
  const signedIn = sc.phase === 'signed-in'
  const checking = sc.phase === 'checking'
  const push = useRouter((r) => r.push)
  const me = sc.user
  let status = 'Не подключён'
  if (signedIn) status = me?.name || 'Подключён'
  else if (sc.error) status = sc.error
  else if (sc.loginGuidance) status = sc.loginGuidance
  else if (sc.browserPending) status = 'Завершите вход в браузере…'
  else if (sc.signingIn) status = 'Открыто окно входа'
  else if (checking) status = 'Проверка подключения…'
  const pending = checking || sc.signingIn || sc.browserPending || Boolean(sc.loginGuidance)
  return (
    <AccountRow service="sc" connected={signedIn} avatar={signedIn ? me?.avatar : undefined} status={status} statusRole={sc.error && !signedIn ? 'alert' : pending && !signedIn ? 'status' : undefined}>
      {signedIn ? (
        <>
          {me && me.id > 0 && <Button onClick={() => push({ name: 'sc-user', id: me.id, title: me.name })}>Профиль</Button>}
          <Button variant="danger" aria-label="Выйти из SoundCloud" onClick={() => void sc.logout()}>Выйти</Button>
        </>
      ) : (
        <>
          {!sc.browserPending && (
            <IconButton
              size={30}
              label="Как войти в SoundCloud через Google"
              title="Входите через Google в первый раз?"
              onClick={() => useSheet.getState().open({ kind: 'sc-google-help' })}
            >
              <CircleHelp size={16} strokeWidth={2} />
            </IconButton>
          )}
          <ScLoginButtons compact checking={checking} />
        </>
      )}
    </AccountRow>
  )
}

function SpotifyAccount() {
  const sp = useSpotifySession()
  const user = sp.user

  if (sp.logoutFailed || sp.loggingOut) {
    return (
      <AccountRow service="spotify" status={sp.error ?? 'Завершаем сеанс…'} statusRole={sp.error ? 'alert' : 'status'}>
        <Button variant="danger" disabled={sp.loggingOut} onClick={() => void sp.logout()}>
          {sp.loggingOut ? <><Spinner size={14} /> Выходим…</> : 'Повторить'}
        </Button>
      </AccountRow>
    )
  }
  const signedIn = sp.phase === 'signed-in' && !sp.regionBlocked
  const checking = sp.phase === 'checking'
  const pending = checking || sp.loginOpen || sp.loginPending || sp.browserPending || Boolean(sp.loginGuidance)
  let status = 'Не подключён'
  if (signedIn) {
    status = [user?.name || 'Подключён', user?.country && `Регион ${user.country}`].filter(Boolean).join(' · ')
  } else if (sp.error) {
    status = sp.error
  } else if (sp.browserPending) {
    status = sp.browserReturned ? 'Проверяем аккаунт Spotify…' : (sp.loginGuidance ?? 'Завершите вход в браузере…')
  } else if (sp.loginGuidance) {
    status = sp.loginGuidance
  } else if (sp.loginOpen) {
    status = 'Открыто окно входа'
  } else if (checking || sp.loginPending) {
    status = sp.loginPending ? 'Открываем окно…' : 'Проверка подключения…'
  }
  return (
    <>
      <AccountRow service="spotify" connected={signedIn} avatar={signedIn ? user?.avatar : undefined} status={status} statusRole={sp.error && !signedIn && isTauri() ? 'alert' : pending && !signedIn ? 'status' : undefined}>
        {signedIn ? (
          <Button variant="danger" aria-label="Выйти из Spotify" onClick={() => void sp.logout()}>Выйти</Button>
        ) : <SpotifyLoginButtons compact />}
      </AccountRow>
      {!sp.loginOpen && !sp.loginPending && !sp.browserPending && <SpotifyBrowserAccount signIn={!signedIn} compact />}
    </>
  )
}

function YouTubeAccount() {
  const yt = useYtSession()
  const select = useService((x) => x.select)
  const pairing = useExtensionBridge((x) => x.pairing)
  const waitingText = useExtensionBridge(bridgeWaitingText)
  const bridgeError = useExtensionBridge((x) => x.error)
  const ytOutcome = useExtensionBridge((x) => x.outcomes.youtube)
  const signedIn = yt.phase === 'signed-in'
  const checking = yt.phase === 'checking'
  const user = yt.user
  const errText = !signedIn ? bridgeError || (ytOutcome?.status === 'error' ? ytOutcome.error : null) : null

  let status = 'Не подключён'
  if (signedIn) {
    status = [user?.name || 'Подключён', user?.handle].filter(Boolean).join(' · ')
  } else if (errText) {
    status = errText
  } else if (pairing) {
    status = waitingText
  } else if (ytOutcome?.status === 'not-signed-in') {
    status = 'В браузере не выполнен вход в YouTube'
  } else if (checking) {
    status = 'Проверка подключения…'
  }

  return (
    <AccountRow
      service="youtube"
      connected={signedIn} avatar={signedIn ? user?.avatar : undefined}
      status={status}
      statusRole={errText ? 'alert' : checking || pairing ? 'status' : undefined}
    >
      {signedIn ? (
        <>
          <Button aria-label="Открыть YouTube в Alcyrel" onClick={() => select('youtube')}>
            Открыть
          </Button>
          <Button variant="danger" aria-label="Выйти из YouTube" onClick={() => void yt.logout()}>
            Выйти
          </Button>
        </>
      ) : pairing ? (
        <Button onClick={() => void useExtensionBridge.getState().cancelPairing()}>Отменить</Button>
      ) : (
        <Button
          variant="primary"
          disabled={checking}
          onClick={() => void useExtensionBridge.getState().signInYouTube()}
        >
          Войти
        </Button>
      )}
    </AccountRow>
  )
}

function BridgeSyncRow() {
  const pairing = useExtensionBridge((x) => x.pairing)
  const waitingText = useExtensionBridge(bridgeWaitingText)
  const error = useExtensionBridge((x) => x.error)
  const { openWebStore, syncFromBrowser, cancelPairing } = useExtensionBridge.getState()
  return (
    <Row title="Alcyrel Мост" sub={error ? <span role="alert">{error}</span> : pairing
      ? <span role="status">{waitingText}</span> : 'Синхронизировать аккаунты из браузера'}>
      <div className={s.rowButtons}>
        <Button onClick={() => void openWebStore()}>
          <Puzzle size={14} /> Установить
        </Button>
        {pairing ? (
          <Button onClick={() => void cancelPairing()}>
            <Spinner size={14} /> Отменить
          </Button>
        ) : (
          <Button variant="primary" onClick={() => void syncFromBrowser()}>
            Войти через Chrome
          </Button>
        )}
      </div>
    </Row>
  )
}

function WallpaperSwatch({ active, label, onClick, children }: { active: boolean; label: string; onClick(): void; children: ReactNode }) {
  return (
    <button type="button" className={s.swatch} aria-pressed={active} aria-label={label} onClick={onClick}>
      {children}
      {active && <span className={s.swatchCheck}><Check size={13} strokeWidth={2.7} /></span>}
      <span className={s.swatchLabel}>{label}</span>
    </button>
  )
}

/** An imported wallpaper: a live thumbnail, and a cross that deletes the file. */
function SavedWallpaper({ src, active, onPick, onDelete }: { src: string; active: boolean; onPick(): void; onDelete(): void }) {
  const url = wallpaperUrl(src)
  const video = wallpaperKind(src) === 'video'
  return (
    <div className={s.saved}>
      <WallpaperSwatch active={active} label={video ? 'Видео' : 'Картинка'} onClick={onPick}>
        {video ? (
          <video className={s.thumb} src={`${url}#t=0.5`} muted preload="metadata" playsInline />
        ) : (
          <img className={s.thumb} src={url} alt="" draggable={false} />
        )}
      </WallpaperSwatch>
      <button type="button" className={s.savedDelete} aria-label="Удалить эти обои" data-tip="Удалить" onClick={onDelete}>
        <X size={12} strokeWidth={2.8} />
      </button>
    </div>
  )
}

/** A local preview of the same live mesh as the background, without a second cover decode. */
function DynamicWallpaperPreview() {
  const lowPower = useSettings((st) => st.lowPower)
  const { colors: [a, b, c, dark] } = usePlaybackMesh({ enabled: !lowPower })
  return (
    <span className={s.dynamicPreview} style={{ background: `radial-gradient(ellipse at 12% 0%, ${a}, transparent 68%),
      radial-gradient(ellipse at 100% 40%, ${b}, transparent 68%), linear-gradient(140deg, ${dark}, ${c})` }} />
  )
}

function colorName(value: string) {
  return COLOR_NAMES[ACCENTS.indexOf(value.toLowerCase())] ?? value.toUpperCase()
}

/** Preset swatches, an automatic choice and any colour from the system picker. */
function ColorDots({ value, onChange, auto }: { value: string; onChange(v: string): void; auto: { value: string; label: string; background: string } }) {
  const color = value.toLowerCase()
  const custom = color !== auto.value && !ACCENTS.includes(color)
  return (
    <div className={s.accentDots} onKeyDown={event => {
      if (!(event.target instanceof HTMLButtonElement)) return
      const choices = Array.from(event.currentTarget.querySelectorAll('button'))
      const next = choiceIndex(event.key, choices.indexOf(event.target), choices.length)
      if (next === null) return
      event.preventDefault()
      event.stopPropagation()
      choices[next]?.focus()
    }}>
      <button type="button" className={s.accentDot} aria-pressed={value === auto.value} aria-label={auto.label} data-tip={auto.label} style={{ background: auto.background }} onClick={() => onChange(auto.value)} />
      {ACCENTS.map((c, i) => (
        <button key={c} type="button" className={s.accentDot} aria-pressed={color === c} aria-label={COLOR_NAMES[i]} data-tip={`${COLOR_NAMES[i]} · ${c}`} style={{ background: c }} onClick={() => onChange(c)} />
      ))}
      <label className={`${s.accentDot} ${s.customDot}`} data-active={custom || undefined} data-tip="Свой цвет" style={custom ? { background: value } : undefined}>
        {!custom && <Plus size={14} strokeWidth={2.4} />}
        <input type="color" className={s.colorInput} aria-label="Свой цвет" value={custom ? value : '#ff375f'} onChange={(e) => onChange(e.target.value)} />
      </label>
    </div>
  )
}

function useMonitors() {
  const [list, setList] = useState<string[]>([])
  useEffect(() => {
    if (!isTauri()) return
    let alive = true
    void import('@tauri-apps/api/window')
      .then((w) => w.availableMonitors())
      .then((ms) => {
        if (alive) setList(ms.map((m) => m.name ?? '').filter(Boolean))
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])
  return list
}

function AboutRow() {
  const { phase, version, error, progress, check, install } = useUpdates()
  const theme = useReleaseTheme(phase === 'available' || phase === 'downloading')
  const [current, setCurrent] = useState(appVersion)
  useEffect(() => {
    if (!isTauri()) return
    let alive = true
    void import('@tauri-apps/api/app')
      .then((m) => m.getVersion())
      .then((v) => {
        if (alive) setCurrent(v)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])
  const status =
    phase === 'checking'
      ? 'Проверка обновлений…'
      : phase === 'none'
        ? 'Установлена актуальная версия'
        : phase === 'available'
          ? `Доступна версия ${version}`
          : phase === 'downloading'
            ? progress > 0 ? `Загрузка обновления · ${Math.round(progress * 100)}%` : 'Загружаем обновление…'
            : phase === 'error'
              ? error || 'Не удалось обновить. Повторите позже.'
              : isTauri() ? 'Музыкальный плеер для Windows' : 'Проверка обновлений доступна в приложении для Windows'
  return (
    <div role="group" aria-label="Версия" data-setting="Версия" tabIndex={-1} className={`${s.row} ${s.accountRow} ${s.versionCard}`} {...theme}>
      <div className={s.accountInfo}>
        <div className={s.accountIcon} aria-hidden="true">
          <img src={appIcon} alt="" style={{ borderRadius: 9 }} />
        </div>
        <div className={s.rowText}>
          <div className={s.rowTitle}>Alcyrel <span className={s.version}>{current}</span></div>
          <div className={s.rowSub} role={phase === 'error' ? 'alert' : 'status'}>{status}</div>
          {phase === 'downloading' && (
            <progress className={s.downloadProgress} aria-label="Загрузка обновления" max={1} value={progress || undefined} />
          )}
        </div>
      </div>
      {phase === 'available' ? (
        <Button variant="primary" onClick={() => void install()}>
          <ArrowDownToLine size={15} /> Обновить
        </Button>
      ) : phase === 'error' && Boolean(version) ? (
        <Button variant="primary" disabled={!isTauri()} onClick={() => void install()}>
          Повторить
        </Button>
      ) : (
        <Button disabled={phase === 'checking' || phase === 'downloading' || !isTauri()} onClick={() => void check(true)}>
          {phase === 'checking' ? <><Spinner size={15} /> Проверка…</>
            : phase === 'downloading' ? 'Загрузка…' : phase === 'error' ? 'Повторить' : 'Проверить обновления'}
        </Button>
      )}
    </div>
  )
}

export function SettingsPage() {
  const [tab, setTab] = useState<SettingsTab>('accounts')
  const scroller = useScroller()
  const panel = useRef<HTMLDivElement>(null)
  const [pending, setPending] = useState<SettingTarget | null>(null)
  const openTab = (next: SettingsTab) => {
    setTab(next)
    scroller.current?.scrollTo({ top: 0, behavior: 'instant' })
  }
  useLayoutEffect(() => {
    if (!pending || pending.tab !== tab || !panel.current) return
    const rows = panel.current.querySelectorAll<HTMLElement>('[data-setting]')
    const row = Array.from(rows).find(el => el.dataset.setting === pending.title)
    if (row) {
      row.focus({ preventScroll: true })
      scrollWithin(row, 'center', false)
    }
    setPending(null)
  }, [pending, tab])

  const st = useSettings()
  const part = selectedParticleStyle(st.lyrics)
  const devices = useDevices()
  const online = onlineDevices(devices.devices, Date.now())
  const failed = useHotkeyStatus((h) => h.failed)
  const monitors = useMonitors()
  const still = useStill()
  const dupes = findDuplicateHotkeys(st.hotkeys)
  const conflicts = (action: HotkeyAction) => dupes
    .filter(other => other !== action && st.hotkeys[other].toLowerCase() === st.hotkeys[action].toLowerCase())
    .map(other => HOTKEY_LABELS[other]).join(', ')
  const wp = st.wallpaper
  const setWallpaper = (w: WallpaperConfig) => st.update({ wallpaper: w })
  const saved = useQuery({ queryKey: ['wallpapers'], queryFn: listWallpapers, staleTime: Infinity })

  const onTabKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const idx = TABS.findIndex((t) => t.id === tab)
    if (idx < 0) return
    const next = choiceIndex(e.key, idx, TABS.length)
    if (next !== null) {
      e.preventDefault()
      e.stopPropagation()
      const target = TABS[next]
      openTab(target.id)
      document.getElementById(`settings-tab-${target.id}`)?.focus()
    }
  }

  return (
    <div className={s.wrap}>
      <PageHeader title="Настройки" actions={
        <SettingFinder onPick={target => { setTab(target.tab); setPending(target) }} />
      } />

      <div className={s.nav} role="tablist" aria-label="Разделы настроек" onKeyDown={onTabKeyDown}>
        {TABS.map((item) => {
          const active = tab === item.id
          return (
            <button
              key={item.id}
              id={`settings-tab-${item.id}`}
              type="button"
              role="tab"
              aria-selected={active}
              aria-controls="settings-content"
              tabIndex={active ? 0 : -1}
              className={s.navBtn}
              onClick={() => openTab(item.id)}
            >
              {item.icon}
              <span>{TAB_LABELS[item.id]}</span>
            </button>
          )
        })}
      </div>

      <div ref={panel} id="settings-content" data-page={tab} role="tabpanel" aria-labelledby={`settings-tab-${tab}`} className={s.panel}>
        {tab === 'accounts' && (
          <>
            <Group title="Музыкальные сервисы">
              <VkAccount />
              <SoundCloudAccount />
              <SpotifyAccount />
              <YouTubeAccount />
            </Group>
            <Group title="Расширение для браузера">
              <BridgeSyncRow />
            </Group>
          </>
        )}

        {tab === 'appearance' && (
          <>
            <Group title="Обои и цвета" actions={
              <>
                <button type="button" onClick={() => setPending({ tab, title: 'Стиль караоке' })}>Караоке <ChevronDown size={13} /></button>
                <button type="button" onClick={() => setPending({ tab, title: 'Вид фоновых частиц' })}>Частицы <ChevronDown size={13} /></button>
              </>
            }>
              {still && <p className={s.modeNotice} role="status">{st.lowPower
                ? 'В облегчённом режиме обои и часть эффектов скрыты. Ваш выбор сохранится.'
                : 'Windows ограничивает анимации. Настройки эффектов сохраняются.'}</p>}
              <div className={s.row} role="group" aria-label="Обои" tabIndex={-1} data-setting="Обои">
                <div className={s.swatches}>
                  <WallpaperSwatch active={wp.kind === 'dynamic'} label="По обложке" onClick={() => setWallpaper({ kind: 'dynamic' })}>
                    <DynamicWallpaperPreview />
                  </WallpaperSwatch>
                  {WALLPAPER_PRESETS.map((p) => (
                    <WallpaperSwatch key={p} active={wp.kind === 'preset' && wp.preset === p} label={PRESETS[p].name} onClick={() => setWallpaper({ kind: 'preset', preset: p })}>
                      <span style={{ position: 'absolute', inset: 0, background: `linear-gradient(135deg, ${PRESETS[p].colors.join(', ')})` }} />
                    </WallpaperSwatch>
                  ))}
                  <WallpaperSwatch active={wp.kind === 'none'} label="Без обоев" onClick={() => setWallpaper({ kind: 'none' })}>
                    <span style={{ position: 'absolute', inset: 0, background: '#000' }} />
                  </WallpaperSwatch>
                  {(saved.data ?? []).map((src) => (
                    <SavedWallpaper
                      key={src}
                      src={src}
                      active={(wp.kind === 'image' || wp.kind === 'video') && wp.src === src}
                      onPick={() => setWallpaper({ kind: wallpaperKind(src), src })}
                      onDelete={async () => {
                        try {
                          await deleteWallpaper(src)
                          if ((wp.kind === 'image' || wp.kind === 'video') && wp.src === src) setWallpaper({ kind: 'dynamic' })
                          void saved.refetch()
                        } catch (e) {
                          toast(String(e), 'error')
                        }
                      }}
                    />
                  ))}
                  <WallpaperSwatch
                    active={false}
                    label="Добавить…"
                    onClick={async () => {
                      try {
                        const picked = await pickWallpaper()
                        if (picked) setWallpaper(picked)
                        void saved.refetch()
                      } catch (e) {
                        toast(`Не получилось поставить обои: ${String(e)}`, 'error')
                      }
                    }}
                  >
                    <span style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', background: 'var(--fill-3)', color: 'var(--label-2)' }}>
                      <ImagePlus size={20} strokeWidth={1.8} />
                    </span>
                  </WallpaperSwatch>
                </div>
              </div>
              <Row title="Размытие" sub={`${Math.round(st.wallpaperBlur)} px`}>
                <div className={s.sliderBox}>
                  <Slider tone="control" label="Размытие обоев" step={1 / 60} valueText={v => Math.round(v * 60) + ' px'} value={st.wallpaperBlur / 60} onChange={(v) => st.update({ wallpaperBlur: Math.round(v * 60) })} onCommit={(v) => st.update({ wallpaperBlur: Math.round(v * 60) })} />
                </div>
              </Row>
              <Row title="Затемнение" sub={`${Math.round(st.wallpaperDim * 100)} %`}>
                <div className={s.sliderBox}>
                  <Slider tone="control" label="Затемнение обоев" step={1 / 90} valueText={v => Math.round(v * 90) + ' %'} value={st.wallpaperDim / 0.9} onChange={(v) => st.update({ wallpaperDim: v * 0.9 })} onCommit={(v) => st.update({ wallpaperDim: v * 0.9 })} />
                </div>
              </Row>
              <Row title="Акцентный цвет" sub={st.accent === 'auto' ? 'По обложке' : colorName(st.accent)}>
                <ColorDots
                  value={st.accent}
                  onChange={(accent) => st.update({ accent })}
                  auto={{ value: 'auto', label: 'Из обложки', background: 'conic-gradient(#ff375f, #ff9f0a, #30d158, #0a84ff, #bf5af2, #ff375f)' }}
                />
              </Row>
              <Row title="Цвет волны" sub={st.waveColor === 'accent' ? 'Как акцент' : colorName(st.waveColor)}>
                <ColorDots
                  value={st.waveColor}
                  onChange={(waveColor) => st.update({ waveColor })}
                  auto={{ value: 'accent', label: 'Как акцент', background: 'var(--accent)' }}
                />
              </Row>
              <Row title="Комментарии на волне" sub="SoundCloud">
                <Switch label="Комментарии на волне" checked={st.waveComments} onChange={(v) => st.update({ waveComments: v })} />
              </Row>
            </Group>

            <Group title="Обложка и фон">
              <Row title="Эффект вокруг обложки" sub={COVER_EFFECT_META[st.coverEffect].desc}>
                <select className={s.select} aria-label="Эффект вокруг обложки" value={st.coverEffect}
                  onChange={e => st.update({ coverEffect: e.target.value as CoverEffect })}>
                  {COVER_EFFECTS.map(effect => <option key={effect} value={effect}>{COVER_EFFECT_META[effect].label}</option>)}
                </select>
              </Row>
              <Row title="Живой фон в полноэкранном плеере" sub="Мягкое свечение в цветах обложки">
                <Switch label="Живой фон в полноэкранном плеере" checked={st.lyrics.ambientBg} onChange={(v) => st.updateLyrics({ ambientBg: v })} />
              </Row>
            </Group>

            <Group title="Текст и караоке">
              <Row title="Пословное заполнение" sub="Караоке-подсветка слов">
                <Switch label="Пословное заполнение" checked={st.lyrics.wordSync} onChange={(v) => st.updateLyrics({ wordSync: v })} />
              </Row>
              <Row title="Кинетические эффекты" sub="Анимация строк в ритм трека">
                <Switch label="Кинетические эффекты" checked={st.lyrics.effects} onChange={(v) => st.updateLyrics({ effects: v })} />
              </Row>
              <Row title="Эффекты по смыслу" sub="При пословном караоке: капля на слове «слёзы», язычок пламени на «огонь»">
                <Switch label="Эффекты по смыслу" checked={st.lyrics.semantic} onChange={(v) => st.updateLyrics({ semantic: v })} />
              </Row>
              <Row title="Стиль караоке" sub={st.lyrics.wordSync
                ? KARAOKE_META[st.lyrics.karaokeStyle].desc
                : 'Выбранный стиль проявится при пословном заполнении'}>
                <select className={s.select} aria-label="Стиль караоке" value={st.lyrics.karaokeStyle}
                  onChange={(e) => st.updateLyrics({ karaokeStyle: e.target.value as KaraokeStyle })}>
                  {KARAOKE_STYLES.map((style) => <option key={style} value={style}>{KARAOKE_META[style].label}</option>)}
                </select>
              </Row>
            </Group>

            <Group title="Частицы">
              <Row title="Вид фоновых частиц" sub={PARTICLE_STYLE_META[part].desc}>
                <select
                  className={s.select}
                  aria-label="Вид фоновых частиц"
                  value={part}
                  onChange={(e) => st.setParticleStyle(e.target.value as ParticleStyle)}
                >
                  {PARTICLE_STYLES.map((style) => (
                    <option key={style} value={style}>
                      {PARTICLE_STYLE_META[style].label}
                    </option>
                  ))}
                </select>
              </Row>
            </Group>
          </>
        )}

        {tab === 'player' && (
          <>
            <Group title="Воспроизведение" actions={
              <button type="button" onClick={() => setPending({ tab, title: 'Показывать остров' })}>Мини-плеер <ChevronDown size={13} /></button>
            }>
              <SleepTimerRow />
              <Row title="Облегчённый режим" sub="Отключает размытие, анимации, живой фон, предзагрузку треков и анализ аудиоволны">
                <Switch label="Облегчённый режим" checked={st.lowPower} onChange={(v) => st.update({ lowPower: v })} />
              </Row>
              <Row title="Выравнивание громкости" sub="Коррекция уровня звука для каждого сервиса">
                <Switch label="Выравнивание громкости" checked={st.normalizeVolume} onChange={(v) => st.update({ normalizeVolume: v })} />
              </Row>
              {st.normalizeVolume && (['vk', 'sc', 'spotify', 'youtube'] as const).map((id) => (
                <Row key={id} title={serviceInfo(id).name}>
                  <span className={s.readout}>{st.serviceTrim[id]} дБ</span>
                  <div className={s.sliderBox}>
                    <Slider tone="control" label={'Коррекция громкости ' + serviceInfo(id).name} value={1 + st.serviceTrim[id] / 12}
                      step={1 / 12} valueText={(v) => Math.round((v - 1) * 12) + ' дБ'}
                      onChange={(v) => st.update({ serviceTrim: { ...st.serviceTrim, [id]: Math.round((v - 1) * 12) } })}
                      onCommit={(v) => st.update({ serviceTrim: { ...st.serviceTrim, [id]: Math.round((v - 1) * 12) } })} />
                  </div>
                </Row>
              ))}
              <Row title="Плавный переход" sub="Между треками в VK и SoundCloud">
                <span className={s.readout} data-tip="VK и SoundCloud">{st.crossfade > 0 ? `${st.crossfade} с` : 'Выкл'}</span>
                <div className={s.sliderBox}>
                  <Slider
                    tone="control"
                    label="Плавный переход между треками"
                    value={st.crossfade / 12}
                    step={1 / 12}
                    valueText={(v) => {
                      const sec = Math.round(v * 12)
                      return sec > 0 ? `${sec} сек` : 'Выкл'
                    }}
                    onChange={(v) => st.update({ crossfade: Math.round(v * 12) })}
                    onCommit={(v) => st.update({ crossfade: Math.round(v * 12) })}
                  />
                </div>
              </Row>
              <Row title="Закрывать в трей" sub="Музыка продолжит играть после закрытия окна">
                <Switch label="Закрывать в трей" checked={st.closeToTray} onChange={(v) => st.update({ closeToTray: v })} />
              </Row>
              <Row title="Приглашения от друзей VK" sub="Получать приглашения слушать вместе в Alcyrel и в трее">
                <Switch label="Приглашения от друзей VK" checked={st.friendInvitations} onChange={(v) => st.update({ friendInvitations: v })} />
              </Row>
              <Row title="Транслировать трек в статус VK">
                <Switch label="Транслировать трек в статус VK" checked={st.broadcastStatus} onChange={(v) => st.update({ broadcastStatus: v })} />
              </Row>
              <DiscordRpcRow />
            </Group>

            <Group title="Загрузки" note="Скачивание аудиофайлов доступно для VK Музыки и SoundCloud">
              <DownloadDirRow />
            </Group>

            <Group title="Остров мини-плеера">
              <Row title="Показывать остров" sub={st.island.enabled
                ? 'Компактный плеер поверх других окон'
                : 'Остров выключен. Его параметры можно настроить заранее.'}>
                <Switch label="Показывать остров" checked={st.island.enabled} onChange={(v) => st.updateIsland({ enabled: v })} />
              </Row>
              <Row title="Раскрывать">
                <div className={s.expandChoice} role="radiogroup" aria-label="Раскрывать остров">
                  {(['hover', 'click'] as const).map(mode => (
                    <label key={mode}>
                      <input type="radio" name="island-expand" checked={st.island.expandOn === mode}
                        onChange={() => st.updateIsland({ expandOn: mode })} />
                      {mode === 'hover' ? 'Наведением' : 'Кликом'}
                    </label>
                  ))}
                </div>
              </Row>
              <Row title="Когда показывать">
                <select aria-label="Когда показывать остров" className={s.select} value={st.island.visibility} onChange={(e) => st.updateIsland({ visibility: e.target.value as 'always' | 'background' })}>
                  <option value="always">Всегда, пока есть трек</option>
                  <option value="background">Когда окно свёрнуто или в фоне</option>
                </select>
              </Row>
              <Row title="Монитор">
                <select aria-label="Монитор для острова" className={s.select} value={st.island.monitor ?? ''} onChange={(e) => st.updateIsland({ monitor: e.target.value || null, position: null })}>
                  <option value="">Основной</option>
                  {st.island.monitor && !monitors.includes(st.island.monitor) && (
                    <option value={st.island.monitor} disabled>Сохранённый монитор недоступен</option>
                  )}
                  {monitors.map((m, i) => (
                    <option key={m} value={m}>
                      Монитор {i + 1} ({m.replace(/^\\\\\.\\/, '')})
                    </option>
                  ))}
                </select>
              </Row>
              <Row title="Положение" sub={st.island.position ? 'Своя позиция' : 'Сверху по центру'}>
                <Button disabled={!st.island.position} onClick={() => st.updateIsland({ position: null })}>
                  Сбросить
                </Button>
              </Row>
              <Row title="Закрепить позицию">
                <Switch label="Закрепить позицию" checked={st.island.locked} onChange={(v) => st.updateIsland({ locked: v })} />
              </Row>
              <Row title="Прозрачность" sub={`${Math.round(st.island.transparency * 100)} %`}>
                <div className={s.sliderBox}>
                  <Slider
                    tone="control"
                    label="Прозрачность острова"
                    step={1 / (ISLAND_MAX_TRANSPARENCY * 100)}
                    valueText={v => Math.round(v * ISLAND_MAX_TRANSPARENCY * 100) + ' %'}
                    value={st.island.transparency / ISLAND_MAX_TRANSPARENCY}
                    onChange={(v) => st.updateIsland({ transparency: v * ISLAND_MAX_TRANSPARENCY })}
                    onCommit={(v) => st.updateIsland({ transparency: v * ISLAND_MAX_TRANSPARENCY })}
                  />
                </div>
              </Row>
              <Row title="Индикатор прогресса" stacked>
                <IslandProgressPicker value={st.island.progress} onChange={(progress) => st.updateIsland({ progress })} />
              </Row>
              <Row title="Всплывать при смене трека">
                <Switch label="Всплывать при смене трека" checked={st.island.showOnTrackChange} onChange={(v) => st.updateIsland({ showOnTrackChange: v })} />
              </Row>
              <Row title="Скрывать в полноэкранных играх и видео">
                <Switch label="Скрывать в полноэкранных играх и видео" checked={st.island.hideInFullscreen} onChange={(v) => st.updateIsland({ hideInFullscreen: v })} />
              </Row>
            </Group>

            <Group title="Остров для стримеров (OBS)">
              <ObsOverlaySettings value={st.obsOverlay} onChange={(patch) => st.updateObsOverlay(patch)} onToast={toast} />
            </Group>
          </>
        )}

        {tab === 'hotkeys' && (
          <Group title="Сочетания клавиш"
            note={
              failed.length ? (
                <span className={s.warn}>Не удалось назначить: {failed.map((a) => HOTKEY_LABELS[a]).join(', ')} — сочетание занято другой программой.</span>
              ) : undefined
            }
          >
            <Row title="Глобальные горячие клавиши" sub={st.hotkeysEnabled ? 'Работают и в свёрнутом окне' : 'Отключены. Сочетания можно изменить заранее.'}>
              <Switch label="Глобальные горячие клавиши" checked={st.hotkeysEnabled} onChange={(v) => st.update({ hotkeysEnabled: v })} />
            </Row>
            <p className={s.keyHelp}>
              Выберите действие и нажмите новые клавиши. <kbd>Esc</kbd> отменит ввод, <kbd>Backspace</kbd> очистит поле.
            </p>
            {(Object.keys(DEFAULT_HOTKEYS) as HotkeyAction[]).map((a) => (
              <Row key={a} title={HOTKEY_LABELS[a]} sub={
                dupes.includes(a) ? <span role="status" className={s.warn}>Уже назначено: {conflicts(a)}</span>
                  : failed.includes(a) ? <span role="status" className={s.warn}>Занято другой программой</span> : undefined
              }>
                <HotkeyInput
                  label={HOTKEY_LABELS[a]}
                  value={st.hotkeys[a]}
                  conflict={dupes.includes(a)}
                  failed={failed.includes(a)}
                  onChange={(acc) => st.update({ hotkeys: { ...st.hotkeys, [a]: acc } })}
                />
              </Row>
            ))}
            <Row title="Стандартные сочетания">
              <Button disabled={Object.keys(DEFAULT_HOTKEYS).every(action =>
                st.hotkeys[action as HotkeyAction] === DEFAULT_HOTKEYS[action as HotkeyAction])}
                onClick={() => useSheet.getState().open({
                  kind: 'confirm', title: 'Восстановить стандартные сочетания?',
                  message: 'Персональные сочетания будут заменены стандартными. Остальные настройки не изменятся.',
                  confirmLabel: 'Восстановить', onConfirm: () => st.update({ hotkeys: DEFAULT_HOTKEYS }),
                })}>
                <RotateCcw size={14} /> Сбросить
              </Button>
            </Row>
          </Group>
        )}

        {tab === 'devices' && (() => {
          const isPaired = Boolean(devices.code && devices.paired)
          const isPendingLink = Boolean(devices.code && !devices.paired)
          return (
          <Group title="Связанные устройства">
            <div className={s.deviceBanner}>
              <span className={s.deviceIcon} aria-hidden="true"><Monitor size={25} /></span>
              <div>
                <strong>{devices.name}</strong>
                <div className={s.deviceStatus} data-online={isPaired && online.length > 0 || undefined}>
                  {isPaired
                    ? online.length ? `В сети: ${online.length}` : 'Других устройств нет в сети'
                    : isPendingLink
                      ? 'Ожидает подключения другого устройства'
                      : 'Этот компьютер пока не связан'}
                </div>
              </div>
            </div>
            <Row title="Имя устройства" sub="Enter сохранит новое имя, Esc отменит ввод">
              <input className={s.nameInput} defaultValue={devices.name} key={devices.name} maxLength={40}
                autoComplete="off" aria-label="Имя этого устройства"
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || !['Enter', 'Escape'].includes(event.key)) return
                  event.preventDefault()
                  event.stopPropagation()
                  if (event.key === 'Escape') event.currentTarget.value = devices.name
                  event.currentTarget.blur()
                }}
                onBlur={({ currentTarget }) => {
                  const next = currentTarget.value.trim() || devices.name
                  currentTarget.value = next
                  if (next !== devices.name) renameDevice(next)
                }} />
            </Row>
            <Row title="Синхронизация" sub={isPaired && online.length
              ? online.map(d => d.presence.name).join(', ')
              : isPaired
                ? 'Связь настроена. Откройте Alcyrel на другом устройстве.'
                : isPendingLink
                  ? 'Код создан, но второе устройство ещё не подключилось. Откройте код на другом устройстве или отмените ожидание.'
                  : 'Свяжите устройства по коду или QR-коду, чтобы управлять воспроизведением.'}>
              {isPendingLink ? (
                <div className={s.rowButtons}>
                  <Button onClick={cancelPendingLink}>Отменить</Button>
                  <Button variant="primary" onClick={() => useSheet.getState().open({ kind: 'link-device' })}>
                    <Link2 size={16} />Показать код
                  </Button>
                </div>
              ) : (
                <Button variant={isPaired ? 'gray' : 'primary'} onClick={() => useSheet.getState().open({ kind: 'link-device' })}>
                  <Link2 size={16} />{isPaired ? 'Связать ещё' : 'Связать устройство'}
                </Button>
              )}
            </Row>
            {isPaired && (
              <Row title="Отвязать" sub="Сначала вы увидите, что изменится">
                <div className={s.rowButtons}>
                  <Button
                    onClick={() =>
                      useSheet.getState().open({ kind: 'confirm', title: 'Отвязать это устройство?', message: 'Оно перестанет видеть остальные ваши устройства. Альбомы на этом устройстве удалятся (на других останутся).', confirmLabel: 'Отвязать', danger: true, onConfirm: unlinkHere })
                    }
                  >
                    Это устройство
                  </Button>
                  <Button
                    variant="danger"
                    onClick={() =>
                      useSheet.getState().open({ kind: 'confirm', title: 'Отвязать все устройства?', message: 'Код сменится, и остальные устройства придётся связать заново. Коды всех альбомов тоже сменятся: друзьям из общих альбомов нужно будет дать новый код.', confirmLabel: 'Отвязать все', danger: true, onConfirm: unlinkAll })
                    }
                  >
                    Все
                  </Button>
                </div>
              </Row>
            )}
          </Group>
          )
        })()}

        {tab === 'network' && (
          <Group>
            <NetworkSettings />
          </Group>
        )}

        {tab === 'about' && (
          <>
            <Group title="Версия">
              <AboutRow />
            </Group>
            <CacheAndDiagnosticsGroups />
            <Group title="Поддержка и диагностика">
              <Row title="Уведомления" sub="Ответы разработчика и новости Alcyrel">
                <Button aria-haspopup="dialog" onClick={() => useNotifications.getState().openSheet()}>
                  <Bell size={15} /> Открыть уведомления
                </Button>
              </Row>
              <Row title="Обратная связь" sub="Расскажите, что можно улучшить">
                <div className={s.rowButtons}>
                  <Button onClick={() => useSheet.getState().open({ kind: 'feedback', defaultKind: 'bug' })}><Bug size={15} /> Сообщить об ошибке</Button>
                  <Button onClick={() => useSheet.getState().open({ kind: 'feedback', defaultKind: 'idea' })}><Lightbulb size={15} /> Предложить идею</Button>
                </div>
              </Row>
              <Row title="Журнал работы" sub="Диагностика приложения на этом компьютере">
                <div className={s.rowButtons}>
                  <Button
                    onClick={async () => {
                      try {
                        toast((await copyJournal()) ? 'Журнал скопирован' : 'Журнал пока пуст', 'info')
                      } catch (e) {
                        toast(`Не получилось скопировать: ${String(e)}`, 'error')
                      }
                    }}
                  >
                    <Copy size={15} /> Скопировать
                  </Button>
                  <Button onClick={() => void openJournalFolder().catch((e) => toast(`Не получилось открыть папку: ${String(e)}`, 'error'))}><FolderOpen size={15} /> Открыть папку</Button>
                </div>
              </Row>
            </Group>
          </>
        )}
      </div>
    </div>
  )
}

function formatBytesRu(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`
  return `${(bytes / (1024 * 1024)).toFixed(2)} МБ`
}

function CacheAndDiagnosticsGroups() {
  const [cacheUsage, setCacheUsage] = useState(() => readCacheUsageBytes())
  const spSession = useSpotifySession()
  const spBrowser = useSpotifyBrowserAccount((x) => x.status)
  const ytSession = useYtSession()
  const bridge = useExtensionBridge()
  const updates = useUpdates()
  const drmOk = isDrmAvailable()

  useEffect(() => {
    setCacheUsage(readCacheUsageBytes())
    void useExtensionBridge.getState().refreshStatus()
  }, [])

  const refreshStats = () => {
    setCacheUsage(readCacheUsageBytes())
    void bridge.refreshStatus()
  }

  const clearCatalog = () => {
    clearCatalogSnapshotsOnly()
    const notLyrics = { predicate: (q: { queryKey: readonly unknown[] }) => q.queryKey[0] !== 'lyrics' }
    queryClient.removeQueries({ ...notLyrics, type: 'inactive' })
    void queryClient.invalidateQueries({ ...notLyrics, refetchType: 'active' })
    setCacheUsage(readCacheUsageBytes())
    toast('Кэш каталога очищен', 'info')
  }

  const clearLyrics = () => {
    clearAllLyricsCache()
    queryClient.removeQueries({ predicate: (q) => q.queryKey[0] === 'lyrics' })
    setCacheUsage(readCacheUsageBytes())
    toast('Кэш текстов очищен', 'info')
  }

  const drmDiag =
    spSession.drm === true
      ? 'Widevine DRM активен (защищённые потоки доступны)'
      : spSession.drm === false
        ? 'Widevine DRM недоступен в WebView2 (проверьте компоненты Edge/Widevine)'
        : drmOk
          ? 'Поддерживается (PlayReady / Widevine доступен)'
          : 'Недоступно на этой системе'

  const spotifyDiag = spSession.regionBlocked
    ? 'Ограничен в регионе (требуется VPN)'
    : spSession.phase === 'signed-in'
      ? `Подключён (${spSession.user?.name || spBrowser?.user?.name || 'аккаунт активен'})`
      : spBrowser?.user
        ? `WebView активен (${spBrowser.user.name})`
        : 'Не подключён'

  const extVerSuffix = bridge.extensionVersion ? ` · v${bridge.extensionVersion}` : ''
  const bridgeDiag = !isTauri()
    ? 'Недоступен вне desktop-приложения'
    : bridge.extensionOnline
      ? `Расширение в сети (Native Messaging активен${extVerSuffix})`
      : bridge.extensionOutdated
        ? `Установлена устаревшая версия расширения (< 1.2${extVerSuffix})`
        : bridge.extensionDisabled
          ? `Расширение установлено, но отключено в браузере${extVerSuffix}`
          : bridge.extensionInstalled
            ? bridge.hostRegistered
              ? `Установлено${extVerSuffix} (ожидание браузера)`
              : `Установлено${extVerSuffix} (Native Host не зарегистрирован)`
            : 'Расширение не обнаружено'

  const ytDiag =
    ytSession.phase === 'signed-in'
      ? `Подключён (${ytSession.user?.name || 'аккаунт'}${bridge.extensionOnline ? ', автосинк активен' : ''})`
      : ytSession.phase === 'checking'
        ? 'Проверка сессии…'
        : 'Гостевой режим (без входа)'

  const updateDiag = updates.lastErrorDetail || updates.error || 'Ошибок нет'

  return (
    <>
      <Group title="Кэш и хранилище">
        <Row
          title="Кэш каталога"
          sub={`Снапшоты VK, SoundCloud, Spotify и YouTube: ${formatBytesRu(cacheUsage.catalogBytes)}`}
        >
          <Button onClick={clearCatalog}>Очистить</Button>
        </Row>
        <Row
          title="Кэш текстов песен"
          sub={`Сохранённые тексты и караоке: ${formatBytesRu(cacheUsage.lyricsBytes)}`}
        >
          <Button onClick={clearLyrics}>Очистить</Button>
        </Row>
      </Group>

      <Group
        title="Самодиагностика"
        actions={
          <button type="button" onClick={refreshStats}>
            Обновить
          </button>
        }
      >
        <Row title="Widevine / PlayReady DRM" sub={drmDiag} />
        <Row title="Spotify WebView" sub={spotifyDiag} />
        <Row title="Alcyrel Мост (Native Messaging)" sub={bridgeDiag} />
        <Row title="YouTube и автосинк кук" sub={ytDiag} />
        <Row title="Последняя ошибка обновлений" sub={updateDiag} />
      </Group>
    </>
  )
}
