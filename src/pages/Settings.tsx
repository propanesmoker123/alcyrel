import { useQuery } from '@tanstack/react-query'
import {
  CircleHelp,
  ImagePlus,
  Info,
  Keyboard,
  MonitorSmartphone,
  Palette,
  Plus,
  Puzzle,
  RotateCcw,
  SlidersHorizontal,
  UserRound,
  X,
} from 'lucide-react'
import { useEffect, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import appIcon from '../assets/app-icon.png'
import { useRouter } from '../app/router'
import { useSession } from '../app/session'
import { useSheet } from '../app/sheetStore'
import { renameDevice, unlinkAll, unlinkHere, useDevices } from '../connect/devices'
import { onlineDevices } from '../connect/logic'
import { toast } from '../app/toast'
import { Button, IconButton, Segmented, Spinner, Switch } from '../components/controls'
import { HotkeyInput } from '../components/HotkeyInput'
import { PageHeader } from '../components/PageHeader'
import { ServiceLogo } from '../components/ServiceLogo'
import { Slider } from '../components/Slider'
import { PRESETS, PresetLayer } from '../components/Wallpaper'
import { useHotkeyStatus } from '../lib/globalHotkeys'
import { copyJournal, openJournalFolder } from '../lib/journal'
import { DEFAULT_HOTKEYS, HOTKEY_LABELS, findDuplicateHotkeys, type HotkeyAction } from '../lib/hotkeys'
import {
  ISLAND_MAX_TRANSPARENCY,
  PARTICLE_STYLES,
  PARTICLE_STYLE_META,
  WALLPAPER_PRESETS,
  useSettings,
  type ParticleStyle,
  type WallpaperConfig,
} from '../lib/settings'
import { isTauri } from '../lib/tauri'
import { deleteWallpaper, listWallpapers, pickWallpaper, wallpaperKind, wallpaperUrl } from '../lib/wallpaper'
import { useUpdates } from '../lib/updates'
import { usePlayer } from '../player/store'
import { useScSession } from '../sc/session'
import { useSpotifySession } from '../spotify/session'
import { SpotifyBrowserAccount } from '../spotify/SpotifyBrowserAccount'
import { SpotifyLoginButtons } from '../spotify/SpotifySignIn'
import { ScLoginButtons } from './sc/ScGate'
import { VkLoginButtons } from './Login'
import { serviceInfo, useService } from '../app/service'
import { IslandProgressPicker } from '../components/IslandProgressPicker'
import { useExtensionBridge } from '../onboarding/store'
import { useYtSession } from '../youtube/session'
import type { ServiceId } from '../vk/models'
import s from './Settings.module.css'

const ACCENTS = ['#ff375f', '#ff453a', '#ff9f0a', '#ffd60a', '#30d158', '#40cbe0', '#0a84ff', '#5e5ce6', '#bf5af2']

type SettingsTab = 'accounts' | 'appearance' | 'player' | 'hotkeys' | 'devices' | 'about'

const TABS: { id: SettingsTab; label: string; icon: ReactNode }[] = [
  { id: 'accounts', label: 'Аккаунты', icon: <UserRound size={15} strokeWidth={2} /> },
  { id: 'appearance', label: 'Оформление', icon: <Palette size={15} strokeWidth={2} /> },
  { id: 'player', label: 'Плеер и остров', icon: <SlidersHorizontal size={15} strokeWidth={2} /> },
  { id: 'hotkeys', label: 'Клавиши', icon: <Keyboard size={15} strokeWidth={2} /> },
  { id: 'devices', label: 'Устройства', icon: <MonitorSmartphone size={15} strokeWidth={2} /> },
  { id: 'about', label: 'О программе', icon: <Info size={15} strokeWidth={2} /> },
]

function Group({ title, children, note }: { title?: string; children: ReactNode; note?: ReactNode }) {
  return (
    <section className={s.group}>
      {title && <h2 className={s.groupTitle}>{title}</h2>}
      <div className={s.card}>{children}</div>
      {note && <p className={s.note}>{note}</p>}
    </section>
  )
}

function Row({ title, sub, stacked, children }: { title: string; sub?: ReactNode; stacked?: boolean; children?: ReactNode }) {
  return (
    <div className={stacked ? `${s.row} ${s.rowStacked}` : s.row}>
      <div className={s.rowText}>
        <div className={s.rowTitle}>{title}</div>
        {sub && <div className={s.rowSub}>{sub}</div>}
      </div>
      {children}
    </div>
  )
}

function AccountRow({ service, avatar, status, statusRole, children }: {
  service: ServiceId
  avatar?: string | null
  status: string
  statusRole?: 'status' | 'alert'
  children: ReactNode
}) {
  return (
    <div className={`${s.row} ${s.accountRow}`}>
      <div className={s.accountInfo}>
        <div className={s.accountIcon} aria-hidden="true">
          {avatar ? <img src={avatar} alt="" referrerPolicy="no-referrer" /> : <ServiceLogo id={service} size={36} tone="dark" />}
        </div>
        <div className={s.rowText}>
          <div className={s.rowTitle}>{serviceInfo(service).name}</div>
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
    <AccountRow service="vk" avatar={signedIn ? user?.photo : undefined} status={status} statusRole={error && !signedIn ? 'alert' : checking && !signedIn ? 'status' : undefined}>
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
    <AccountRow service="sc" avatar={signedIn ? me?.avatar : undefined} status={status} statusRole={sc.error && !signedIn ? 'alert' : pending && !signedIn ? 'status' : undefined}>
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
      <AccountRow service="spotify" avatar={signedIn ? user?.avatar : undefined} status={status} statusRole={sp.error && !signedIn ? 'alert' : pending && !signedIn ? 'status' : undefined}>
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
    status = 'Ожидаем подтверждение в браузере…'
  } else if (ytOutcome?.status === 'not-signed-in') {
    status = 'В браузере не выполнен вход в YouTube'
  } else if (checking) {
    status = 'Проверка подключения…'
  }

  return (
    <AccountRow
      service="youtube"
      avatar={signedIn ? user?.avatar : undefined}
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
  const { openWebStore, syncFromBrowser, cancelPairing } = useExtensionBridge.getState()
  return (
    <Row title="Alcyrel Мост" sub="Быстрый вход из браузера">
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
            Синхронизировать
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
      <button type="button" className={s.savedDelete} aria-label="Удалить эти обои" title="Удалить" onClick={onDelete}>
        <X size={12} strokeWidth={2.8} />
      </button>
    </div>
  )
}

/** Preset swatches, an "automatic" choice and any colour from the system picker. */
function ColorDots({ value, onChange, auto }: { value: string; onChange(v: string): void; auto: { value: string; label: string; background: string } }) {
  const custom = value !== auto.value && !ACCENTS.includes(value)
  return (
    <div className={s.accentDots}>
      <button type="button" className={s.accentDot} aria-pressed={value === auto.value} aria-label={auto.label} title={auto.label} style={{ background: auto.background }} onClick={() => onChange(auto.value)} />
      {ACCENTS.map((c) => (
        <button key={c} type="button" className={s.accentDot} aria-pressed={value === c} aria-label={c} style={{ background: c }} onClick={() => onChange(c)} />
      ))}
      <label className={`${s.accentDot} ${s.customDot}`} data-active={custom || undefined} title="Свой цвет" style={custom ? { background: value } : undefined}>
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
  const { phase, version, error, check, install } = useUpdates()
  const [current, setCurrent] = useState('')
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
            ? 'Загружаем обновление…'
            : phase === 'error'
              ? `Ошибка проверки: ${error ?? ''}`.slice(0, 120)
              : 'Настольный аудиоплеер'
  return (
    <div className={`${s.row} ${s.accountRow}`}>
      <div className={s.accountInfo}>
        <div className={s.accountIcon} aria-hidden="true">
          <img src={appIcon} alt="" style={{ borderRadius: 9 }} />
        </div>
        <div className={s.rowText}>
          <div className={s.rowTitle}>{current ? `Alcyrel ${current}` : 'Alcyrel'}</div>
          <div className={s.rowSub}>{status}</div>
        </div>
      </div>
      {phase === 'available' ? (
        <Button variant="primary" onClick={() => void install()}>
          Обновить
        </Button>
      ) : (
        <Button disabled={phase === 'checking' || phase === 'downloading' || !isTauri()} onClick={() => void check(true)}>
          Проверить обновления
        </Button>
      )}
    </div>
  )
}

export function SettingsPage() {
  const [tab, setTab] = useState<SettingsTab>('accounts')
  const st = useSettings()
  const devices = useDevices()
  const online = onlineDevices(devices.devices, Date.now())
  const failed = useHotkeyStatus((h) => h.failed)
  const monitors = useMonitors()
  const cover = usePlayer((p) => p.current?.cover?.s)
  const dupes = new Set(findDuplicateHotkeys(st.hotkeys))
  const wp = st.wallpaper
  const setWallpaper = (w: WallpaperConfig) => st.update({ wallpaper: w })
  const saved = useQuery({ queryKey: ['wallpapers'], queryFn: listWallpapers, staleTime: Infinity })

  const onTabKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const idx = TABS.findIndex((t) => t.id === tab)
    if (idx < 0) return
    let next = -1
    if (e.key === 'ArrowRight') next = (idx + 1) % TABS.length
    else if (e.key === 'ArrowLeft') next = (idx - 1 + TABS.length) % TABS.length
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = TABS.length - 1
    if (next >= 0) {
      e.preventDefault()
      const target = TABS[next]
      setTab(target.id)
      document.getElementById(`settings-tab-${target.id}`)?.focus()
    }
  }

  return (
    <div className={s.wrap}>
      <PageHeader title="Настройки" />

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
              aria-controls={`settings-panel-${item.id}`}
              tabIndex={active ? 0 : -1}
              className={s.navBtn}
              onClick={() => setTab(item.id)}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          )
        })}
      </div>

      <div id={`settings-panel-${tab}`} role="tabpanel" aria-labelledby={`settings-tab-${tab}`} className={s.panel}>
        {tab === 'accounts' && (
          <>
            <Group>
              <VkAccount />
              <SoundCloudAccount />
              <SpotifyAccount />
              <YouTubeAccount />
            </Group>
            <Group title="Расширение">
              <BridgeSyncRow />
            </Group>
          </>
        )}

        {tab === 'appearance' && (
          <>
            <Group title="Обои и цвета">
              <div className={s.row}>
                <div className={s.swatches}>
                  <WallpaperSwatch active={wp.kind === 'dynamic'} label="По обложке" onClick={() => setWallpaper({ kind: 'dynamic' })}>
                    {cover ? <img src={cover} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', filter: 'blur(6px) saturate(1.5)', transform: 'scale(1.3)' }} referrerPolicy="no-referrer" /> : <PresetLayer preset="dusk" />}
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
                  <Slider label="Размытие обоев" value={st.wallpaperBlur / 60} onChange={(v) => st.update({ wallpaperBlur: Math.round(v * 60) })} onCommit={(v) => st.update({ wallpaperBlur: Math.round(v * 60) })} />
                </div>
              </Row>
              <Row title="Затемнение" sub={`${Math.round(st.wallpaperDim * 100)} %`}>
                <div className={s.sliderBox}>
                  <Slider label="Затемнение обоев" value={st.wallpaperDim / 0.9} onChange={(v) => st.update({ wallpaperDim: v * 0.9 })} onCommit={(v) => st.update({ wallpaperDim: v * 0.9 })} />
                </div>
              </Row>
              <Row title="Акцентный цвет" sub={st.accent === 'auto' ? 'По обложке' : 'Вручную'}>
                <ColorDots
                  value={st.accent}
                  onChange={(accent) => st.update({ accent })}
                  auto={{ value: 'auto', label: 'Из обложки', background: 'conic-gradient(#ff375f, #ff9f0a, #30d158, #0a84ff, #bf5af2, #ff375f)' }}
                />
              </Row>
              <Row title="Цвет волны">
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

            <Group title="Тексты и анимации">
              <Row title="Живой фон в полноэкранном плеере" sub="Плавные цветные облака в ритм обложки">
                <Switch label="Живой фон в полноэкранном плеере" checked={st.lyrics.ambientBg} onChange={(v) => st.updateLyrics({ ambientBg: v })} />
              </Row>
              <Row title="Кинетические эффекты" sub="Анимация строк в ритм трека">
                <Switch label="Кинетические эффекты" checked={st.lyrics.effects} onChange={(v) => st.updateLyrics({ effects: v })} />
              </Row>
      <Row title="Фоновые частицы и свет" sub="ПКМ по значку частиц в плеере — быстрый выбор стиля">
                <Switch label="Фоновые частицы и свет" checked={st.lyrics.particles} onChange={(v) => st.updateLyrics({ particles: v })} />
              </Row>
              <Row title="Вид фоновых частиц" sub={PARTICLE_STYLE_META[st.lyrics.particleStyle].desc}>
                <select
                  className={s.select}
                  aria-label="Вид фоновых частиц"
                  value={st.lyrics.particleStyle}
                  disabled={!st.lyrics.particles}
                  onChange={(e) => st.updateLyrics({ particleStyle: e.target.value as ParticleStyle })}
                >
                  {PARTICLE_STYLES.map((style) => (
                    <option key={style} value={style}>
                      {PARTICLE_STYLE_META[style].label}
                    </option>
                  ))}
                </select>
              </Row>
              <Row title="Пословное заполнение" sub="Караоке-подсветка слов">
                <Switch label="Пословное заполнение" checked={st.lyrics.wordSync} onChange={(v) => st.updateLyrics({ wordSync: v })} />
              </Row>
            </Group>
          </>
        )}

        {tab === 'player' && (
          <>
            <Group title="Плеер">
              <Row title="Плавный переход" sub={st.crossfade > 0 ? `${st.crossfade} сек` : 'Выкл'}>
                <div className={s.sliderBox}>
                  <Slider
                    label="Плавный переход между треками"
                    value={st.crossfade / 12}
                    valueText={(v) => {
                      const sec = Math.round(v * 12)
                      return sec > 0 ? `${sec} сек` : 'Выкл'
                    }}
                    onChange={(v) => st.update({ crossfade: Math.round(v * 12) })}
                    onCommit={(v) => st.update({ crossfade: Math.round(v * 12) })}
                  />
                </div>
              </Row>
              <Row title="Закрывать в трей" sub="Музыка продолжит играть в фоне">
                <Switch label="Закрывать в трей" checked={st.closeToTray} onChange={(v) => st.update({ closeToTray: v })} />
              </Row>
              <Row title="Транслировать трек в статус VK">
                <Switch label="Транслировать трек в статус VK" checked={st.broadcastStatus} onChange={(v) => st.update({ broadcastStatus: v })} />
              </Row>
            </Group>

            <Group title="Остров">
              <Row title="Показывать остров">
                <Switch label="Показывать остров" checked={st.island.enabled} onChange={(v) => st.updateIsland({ enabled: v })} />
              </Row>
              <Row title="Раскрывать">
                <Segmented
                  id="island-expand"
                  value={st.island.expandOn}
                  onChange={(v) => st.updateIsland({ expandOn: v })}
                  options={[
                    { value: 'hover', label: 'Наведением' },
                    { value: 'click', label: 'Кликом' },
                  ]}
                />
              </Row>
              <Row title="Когда показывать">
                <select className={s.select} value={st.island.visibility} onChange={(e) => st.updateIsland({ visibility: e.target.value as 'always' | 'background' })}>
                  <option value="always">Всегда, пока есть трек</option>
                  <option value="background">Когда окно свёрнуто или в фоне</option>
                </select>
              </Row>
              <Row title="Монитор">
                <select className={s.select} value={st.island.monitor ?? ''} onChange={(e) => st.updateIsland({ monitor: e.target.value || null })}>
                  <option value="">Основной</option>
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
                    label="Прозрачность острова"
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
          </>
        )}

        {tab === 'hotkeys' && (
          <Group
            note={
              failed.length ? (
                <span className={s.warn}>Не удалось назначить: {failed.map((a) => HOTKEY_LABELS[a]).join(', ')} — сочетание занято другой программой.</span>
              ) : undefined
            }
          >
            <Row title="Глобальные горячие клавиши">
              <Switch label="Глобальные горячие клавиши" checked={st.hotkeysEnabled} onChange={(v) => st.update({ hotkeysEnabled: v })} />
            </Row>
            {(Object.keys(DEFAULT_HOTKEYS) as HotkeyAction[]).map((a) => (
              <Row key={a} title={HOTKEY_LABELS[a]}>
                <HotkeyInput
                  label={HOTKEY_LABELS[a]}
                  value={st.hotkeys[a]}
                  conflict={dupes.has(a)}
                  failed={failed.includes(a)}
                  onChange={(acc) => st.update({ hotkeys: { ...st.hotkeys, [a]: acc } })}
                />
              </Row>
            ))}
            <Row title="Стандартные сочетания">
              <Button onClick={() => st.update({ hotkeys: DEFAULT_HOTKEYS })}>
                <RotateCcw size={14} /> Сбросить
              </Button>
            </Row>
          </Group>
        )}

        {tab === 'devices' && (
          <Group>
            <Row title="Имя устройства">
              <input className={s.nameInput} defaultValue={devices.name} key={devices.name} maxLength={40} onBlur={(e) => renameDevice(e.target.value)} aria-label="Имя этого устройства" />
            </Row>
            <Row title="Синхронизация" sub={devices.code ? (online.length ? `В сети: ${online.map((d) => d.presence.name).join(', ')}` : 'Других устройств нет в сети') : 'Не настроена'}>
              <Button variant={devices.code ? 'gray' : 'primary'} onClick={() => useSheet.getState().open({ kind: 'link-device' })}>
                {devices.code ? 'Связать ещё' : 'Связать устройство'}
              </Button>
            </Row>
            {devices.code && (
              <Row title="Отвязать">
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
        )}

        {tab === 'about' && (
          <>
            <Group title="Версия">
              <AboutRow />
            </Group>
            <Group title="Поддержка и диагностика">
              <Row title="Обратная связь">
                <div className={s.rowButtons}>
                  <Button onClick={() => useSheet.getState().open({ kind: 'feedback', defaultKind: 'bug' })}>Сообщить о баге</Button>
                  <Button onClick={() => useSheet.getState().open({ kind: 'feedback', defaultKind: 'idea' })}>Предложить идею</Button>
                </div>
              </Row>
              <Row title="Журнал работы" sub="Без паролей и токенов">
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
                    Скопировать
                  </Button>
                  <Button onClick={() => void openJournalFolder().catch((e) => toast(`Не получилось открыть папку: ${String(e)}`, 'error'))}>Открыть папку</Button>
                </div>
              </Row>
            </Group>
          </>
        )}
      </div>
    </div>
  )
}
