import { ArrowLeft, Check, ChevronRight, Copy, LogIn, LogOut, Radio, Settings, Users, X } from 'lucide-react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { create } from 'zustand'
import { useRouter } from '../app/router'
import { toast } from '../app/toast'
import { Button, IconButton, Spinner, Switch } from '../components/controls'
import { useSettings } from '../lib/settings'
import { invoke, isTauri } from '../lib/tauri'
import { usePlayer } from '../player/store'
import { useSpotify } from '../spotify/runtime'
import { isLocalTrack } from '../vk/models'
import { codeFromInvite, inviteText } from './code'
import { friendsTransport } from './friendAccess'
import { LinkedFriendsSection, LiveFriendsSection, useLinks, useVkAccount } from './FriendControls'
import { LinkFriends } from './LinkFriends'
import { PairingProgress } from './PairingProgress'
import { usePairingTask } from './pairingTask'
import { usePanelDismiss } from './usePanelDismiss'
import { MAX_LISTENERS, type ListenerState } from './protocol'
import {
  SERVICE_LABELS,
  TOGETHER_ERRORS,
  attachFriendsAccess,
  clearTogetherError,
  detachFriendsAccess,
  joinSession,
  leaveSession,
  startHosting,
  useTogether,
  type TogetherState,
} from './session'
import s from './together.module.css'

const usePanel = create<{
  open: boolean
  prefillCode: string | null
  set(open: boolean): void
  openWithCode(code: string): void
  consumePrefill(): string | null
}>((set, get) => ({
  open: false,
  prefillCode: null,
  set: (open) => set((prev) => ({ open, prefillCode: open ? prev.prefillCode : null })),
  openWithCode: (code) => set({ open: true, prefillCode: code }),
  consumePrefill: () => {
    const code = get().prefillCode
    if (code !== null) set({ prefillCode: null })
    return code
  },
}))

export function openTogetherPanel(): void {
  usePanel.getState().set(true)
}

export function openTogetherJoinWithCode(code: string): void {
  usePanel.getState().openWithCode(code)
}

/** A listener does not seek or skip: the host does. Null when the player is the person's own. */
export function useControlledBy(): string | null {
  return useTogether((t) => (t.role === 'listener' ? (t.hostName ?? 'ведущий') : null))
}

const STATE_LABEL: Record<ListenerState, string> = {
  connecting: 'подключается',
  listening: 'слушает',
  paused: 'на паузе',
  unavailable: 'трек недоступен',
}

function RoomIcon({ size = 20 }: { size?: number }) {
  return (
    <svg className={s.headphones} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 15v-2a10 10 0 0 1 20 0v2M2 15a2 2 0 0 1 2-2h1v7H4a2 2 0 0 1-2-2zM22 15a2 2 0 0 0-2-2h-1v7h1a2 2 0 0 0 2-2z" />
      <path className={s.wave} d="M9 14v4" />
      <path className={s.wave} d="M12 11v10" />
      <path className={s.wave} d="M15 13v6" />
    </svg>
  )
}

function ErrorLine({ error }: Pick<TogetherState, 'error'>) {
  return error ? <p className={s.warning} role="alert">{TOGETHER_ERRORS[error]}</p> : null
}

function Join({ room, initialCode, onBack }: { room: TogetherState; initialCode?: string | null; onBack(): void }) {
  const connecting = room.role === 'listener'
  const [code, setCode] = useState(room.code ?? initialCode ?? '')
  const [fromClipboard, setFromClipboard] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const edited = useRef(Boolean(initialCode))
  const normalized = codeFromInvite(code)
  useEffect(() => {
    if (!initialCode || connecting) return
    edited.current = true
    setCode(initialCode)
    setFromClipboard(false)
  }, [initialCode, connecting])
  useEffect(() => {
    if (connecting) return
    input.current?.focus()
    if (!isTauri() || edited.current) return
    // Native code returns just the invitation code. Never replace a manual edit with a late read.
    let cancelled = false
    invoke<string | null>('clipboard_invite_code')
      .then((raw) => {
        const found = raw && codeFromInvite(raw)
        if (!found || cancelled || edited.current) return
        setCode(found)
        setFromClipboard(true)
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [connecting])

  if (connecting) {
    return (
      <>
        <p className={s.wait} role="status"><Spinner size={16} /> Ищем комнату…</p>
        <Button onClick={leaveSession}>Отменить подключение</Button>
      </>
    )
  }
  return (
    <form className={s.join} onSubmit={(e) => {
      e.preventDefault()
      if (normalized) void joinSession(normalized)
    }}>
      <label className={s.label}>
        Код приглашения
        <input
          ref={input}
          className={s.code}
          value={code}
          placeholder="XXXX-XXXX-XXXX-XXXX"
          spellCheck={false}
          autoComplete="off"
          maxLength={256}
          aria-invalid={Boolean(code.trim() && !normalized)}
          onChange={(e) => {
            edited.current = true
            const value = e.target.value
            setCode(codeFromInvite(value) ?? value)
            setFromClipboard(false)
            if (room.error) clearTogetherError()
          }}
        />
      </label>
      <p className={s.hint} aria-live="polite">
        {fromClipboard ? 'Код вставлен из буфера обмена.' : code.trim() && !normalized
          ? 'Проверьте код. В нём 16 латинских букв и цифр.'
          : 'Можно вставить приглашение целиком.'}
      </p>
      <ErrorLine error={room.error} />
      <div className={s.actions}>
        <Button onClick={onBack}><ArrowLeft size={15} /> Назад</Button>
        <Button variant="primary" type="submit" disabled={!normalized}>Подключиться</Button>
      </div>
    </form>
  )
}

function Invite({ code }: { code: string }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const id = setTimeout(() => setCopied(false), 1800)
    return () => clearTimeout(id)
  }, [copied])
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(inviteText(code))
      setCopied(true)
    } catch {
      toast('Не удалось скопировать. Выделите код и нажмите Ctrl+C.', 'error')
    }
  }
  return (
    <div className={s.invite}>
      <p className={s.bigCode}>{code}</p>
      <Button variant="primary" onClick={copy} aria-live="polite">
        {copied ? <Check size={16} /> : <Copy size={16} />}
        {copied ? 'Скопировано' : 'Скопировать приглашение'}
      </Button>
    </div>
  )
}

function MyRoom({ room, me, onJoin, manage }: { room: TogetherState; me: number; onJoin(): void; manage(): void }) {
  const { role, code, phase, offline, listeners, error, friendsOnly, friendsAccess } = room
  const hosting = role === 'host'
  const current = usePlayer((p) => p.current)
  const spotifyOwner = useSpotify((sp) => sp.owner)
  const localOnly = !spotifyOwner && !!current && isLocalTrack(current)
  const remote = usePlayer((p) => p.remoteName)
  const waiting = hosting && phase === 'connecting'
  const discordRpc = useSettings((x) => x.discordRpc)
  const discordRpcTogether = useSettings((x) => x.discordRpcTogether)
  const updateSettings = useSettings((x) => x.update)
  const desktop = isTauri()
  const discordEnabled = hosting && !friendsOnly && discordRpc && discordRpcTogether
  const full = listeners.length >= MAX_LISTENERS
  const links = useLinks(me)
  const linkedCount = links.data?.size ?? 0
  const [friendsBusy, setFriendsBusy] = useState(false)

  const discordHint = !discordEnabled
    ? 'Покажет кнопку «Слушать вместе» в вашем профиле Discord.'
    : offline
      ? 'Нет связи — кнопка в Discord появится после восстановления.'
      : full
        ? `Комната заполнена (${MAX_LISTENERS} из ${MAX_LISTENERS}) — кнопка в Discord временно скрыта.`
        : 'Кнопка «Слушать вместе» активна в вашем профиле Discord.'

  const friendsHint = friendsAccess
    ? 'Связанные друзья VK видят комнату и могут войти без кода.'
    : linkedCount > 0
      ? `Связанные друзья VK (${linkedCount}) увидят ваш трек и смогут войти в один клик.`
      : 'Связанных друзей пока нет — добавить можно после закрытия комнаты.'

  const toggleDiscordJoin = (enabled: boolean) => {
    if (enabled) {
      updateSettings({ discordRpc: true, discordRpcTogether: true })
    } else {
      updateSettings({ discordRpcTogether: false })
    }
  }

  const toggleFriendsAccess = (enabled: boolean) => {
    if (!enabled) {
      detachFriendsAccess()
      return
    }
    if (me <= 0 || friendsBusy) return
    setFriendsBusy(true)
    void attachFriendsAccess(friendsTransport(me)).finally(() => setFriendsBusy(false))
  }

  if (!hosting) {
    return (
      <>
        <div className={s.room}>
          <p className={s.heading}>Создать комнату</p>
          <p className={s.hint}>
            Одна комната для всех способов входа: по коду, из Discord или в один клик для связанных друзей VK.
          </p>
          <Button variant="primary" className={s.fullBtn} onClick={() => void startHosting()}>
            <Radio size={16} /> Создать комнату
          </Button>
        </div>
        <button type="button" className={s.joinLink} onClick={onJoin}>
          <LogIn size={19} />
          <span>Войти по коду</span>
          <ChevronRight size={17} />
        </button>
        {remote && <p className={s.warning}>При входе в комнату управление устройством «{remote}» отключится.</p>}
        <ErrorLine error={error} />
        {me > 0 && <LiveFriendsSection key={'live-' + me} me={me} />}
        {me > 0 && <LinkedFriendsSection key={'links-' + me} me={me} manage={manage} />}
      </>
    )
  }

  if (waiting) {
    return (
      <>
        <p className={s.wait} role="status"><Spinner size={16} /> Создаём комнату…</p>
        <Button onClick={leaveSession}>Отмена</Button>
      </>
    )
  }

  return (
    <>
      {friendsOnly ? (
        <div className={s.room} data-hosting="true">
          <label className={s.access}>
            <span>
              <span className={s.heading}>Друзья VK без кода</span>
              <span className={s.hint}>Связанные друзья VK видят ваш трек и могут войти без кода.</span>
            </span>
            <Switch label="Друзья VK без кода" checked onChange={(v) => { if (!v) leaveSession() }} />
          </label>
        </div>
      ) : (
        <>
          <div className={s.room} data-hosting="true">
            <div className={s.roomHead}>
              <span className={s.liveLabel}>
                <span className={s.dot} aria-hidden="true" />
                Комната активна
              </span>
              <button type="button" className={s.closeRoomBtn} onClick={leaveSession}>
                Закрыть комнату
              </button>
            </div>
            {code && <Invite key={code} code={code} />}
          </div>
          {(desktop || me > 0) && (
            <div className={s.room}>
              <p className={s.groupLabel}>Способы входа в эту комнату</p>
              {desktop && (
                <label className={s.accessRow}>
                  <span>
                    <span className={s.rowHeading}>Кнопка в Discord</span>
                    <span className={s.hint}>{discordHint}</span>
                  </span>
                  <Switch label="Кнопка в Discord" checked={discordEnabled} onChange={toggleDiscordJoin} />
                </label>
              )}
              {me > 0 && (
                <label className={s.accessRow}>
                  <span>
                    <span className={s.rowHeading}>Друзья VK без кода</span>
                    <span className={s.hint}>{friendsHint}</span>
                  </span>
                  <Switch
                    label="Друзья VK без кода"
                    checked={friendsAccess}
                    disabled={friendsBusy || (!friendsAccess && linkedCount === 0)}
                    onChange={toggleFriendsAccess}
                  />
                </label>
              )}
            </div>
          )}
        </>
      )}
      {localOnly && (
        <p className={s.warning}>
          Локальный файл с диска друзья не услышат — включите трек из VK, SoundCloud, Spotify или YouTube.
        </p>
      )}
      {offline && <p className={s.warning} role="status">Нет связи. Новые слушатели пока не смогут войти.</p>}
      <ErrorLine error={error} />
      <div className={s.count}><Users size={16} /> Слушатели <span>{listeners.length} из {MAX_LISTENERS}</span></div>
      {listeners.length > 0 && (
        <ul className={s.people}>
          {listeners.map((l) => (
            <li key={l.peer}>
              <span className={s.avatar} aria-hidden="true">{Array.from(l.name)[0]?.toUpperCase()}</span>
              <span className="truncate">{l.name}</span>
              <span className={s.state} data-state={l.state}>{STATE_LABEL[l.state]}</span>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

function Listening({ room, onClose }: { room: TogetherState; onClose(): void }) {
  const { hostName, phase, unavailable, unavailableReason, unavailableService } = room
  const needsAuth = unavailable && unavailableReason === 'needs-auth' && unavailableService
  const serviceName = unavailableService ? SERVICE_LABELS[unavailableService] : null

  return (
    <>
      <div className={s.room}>
        <p className={s.heading}>Ведущий — {hostName ?? 'подключается…'}</p>
        <p className={s.hint} role="status">
          {phase === 'reconnecting'
            ? 'Связь потеряна. Переподключаемся…'
            : needsAuth && serviceName
              ? `Ведущий слушает ${serviceName}. Подключите площадку в настройках, чтобы слышать трек.`
              : unavailable
                ? 'Этот трек недоступен. Ждём следующий.'
                : 'Ведущий выбирает треки. Пауза работает только у вас — нажмите «Играть», чтобы догнать ведущего.'}
        </p>
        {needsAuth && serviceName && (
          <Button
            variant="primary"
            className={s.fullBtn}
            onClick={() => {
              useRouter.getState().push({ name: 'settings' })
              onClose()
            }}
          >
            <Settings size={15} /> Подключить {serviceName}
          </Button>
        )}
      </div>
      <Button onClick={leaveSession}><LogOut size={16} /> Выйти из комнаты</Button>
    </>
  )
}

export function TogetherPanel({ room, onClose }: { room: TogetherState; onClose(): void }) {
  const me = useVkAccount()
  const pairing = usePairingTask(p => p.task?.me === me ? p.task : null)
  const prefillCode = usePanel((p) => p.prefillCode)
  const [initialJoinCode, setInitialJoinCode] = useState<string | null>(prefillCode)
  const [managing, setManaging] = useState<number | null>(null)
  const manage = !room.role && me > 0 && (managing === me || !!pairing)
  const [joining, setJoining] = useState(
    Boolean(prefillCode) || (!room.friendsOnly && room.role === 'listener' && room.phase === 'connecting'),
  )
  const listening = room.role === 'listener' && room.phase !== 'connecting'
  const join = !listening && (room.role === 'listener' || (joining && !room.role))
  const changeView = (next: boolean) => {
    clearTogetherError()
    if (!next) setInitialJoinCode(null)
    setJoining(next)
  }
  useEffect(() => {
    if (!prefillCode) return
    const taken = usePanel.getState().consumePrefill()
    if (!taken) return
    setInitialJoinCode(taken)
    setManaging(null)
    if (!room.role) setJoining(true)
  }, [prefillCode, room.role])
  useEffect(() => {
    if (listening) {
      setJoining(false)
      setInitialJoinCode(null)
    }
  }, [listening])
  return (
    <>
      <header className={s.header}>
        <span className={s.emblem}><RoomIcon size={25} /></span>
        <div>
          <h3 className={s.title}>{manage ? 'Связанные друзья' : join && !room.friendsOnly ? 'Войти по коду' : 'Слушать вместе'}</h3>
          <p className={s.hint}>
            {manage
              ? 'Вход в вашу комнату без кода'
              : join && !room.friendsOnly
                ? 'Код приглашения из Alcyrel'
                : <>VK, SoundCloud, Spotify и YouTube · до {MAX_LISTENERS} слушателей</>}
          </p>
        </div>
        <IconButton size={32} label="Закрыть панель" onClick={onClose}><X size={17} /></IconButton>
      </header>
      {manage && pairing ? <PairingProgress task={pairing} hide={onClose} inPanel />
        : manage ? <LinkFriends key={me} me={me} onBack={() => setManaging(null)} />
        : listening ? <Listening room={room} onClose={onClose} />
        : join ? <Join room={room} initialCode={initialJoinCode} onBack={() => changeView(false)} />
        : <MyRoom room={room} me={me} onJoin={() => changeView(true)} manage={() => { clearTogetherError(); setManaging(me) }} />}
    </>
  )
}

export function TogetherButton() {
  const { open, set } = usePanel()
  const pairing = usePairingTask(p => p.task?.phase)
  const room = useTogether()
  const { role, phase, offline } = room
  const box = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const id = useId()

  const dismiss = useCallback((restoreFocus: boolean) => {
    set(false)
    if (restoreFocus) box.current?.querySelector('button')?.focus({ preventScroll: true })
  }, [set])
  usePanelDismiss(box, open, dismiss)

  useEffect(() => {
    if (open && !panel.current?.contains(document.activeElement)) panel.current?.focus({ preventScroll: true })
  }, [open, role, phase])

  return (
    <div ref={box} className={s.anchor}>
      <IconButton className={s.trigger} size={32} label="Слушать вместе"
        title={role
          ? 'Слушать вместе · открыть комнату'
          : pairing === 'compare'
            ? 'Слушать вместе · подтвердите код с другом'
            : pairing
              ? 'Слушать вместе · ждём друга'
              : 'Слушать вместе · комната, Discord или друзья VK'}
        data-pairing={!open && !role && pairing ? pairing : undefined}
        aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
        active={open || !!role} data-live={!!role || undefined}
        data-warn={offline || phase === 'reconnecting' || undefined} onClick={() => set(!open)}>
        <RoomIcon size={18} />
      </IconButton>
      {open && (
        <div ref={panel} id={id} className={s.card} role="dialog" tabIndex={-1} aria-label="Слушать вместе">
          <TogetherPanel room={room} onClose={() => dismiss(true)} />
        </div>
      )}
    </div>
  )
}

export function TogetherBanner() {
  const { role, phase, hostName, listeners, offline } = useTogether()
  const open = usePanel((p) => p.open)
  if (open || !role) return null
  const text = phase === 'connecting' ? (role === 'host' ? 'Создаём комнату…' : 'Ищем комнату…')
    : role === 'host'
      ? `Ваша комната · ${listeners.length} из ${MAX_LISTENERS}${offline ? ' · нет связи' : ''}`
      : `Вместе с ${hostName ?? 'ведущим'}${phase === 'reconnecting' ? ' · переподключаемся…' : ''}`
  return (
    <div className={s.banner} data-warn={phase === 'reconnecting' || offline || undefined}>
      <button type="button" className={s.bannerText} onClick={openTogetherPanel}>
        <span className={s.dot} aria-hidden="true" />
        <span className="truncate">{text}</span>
      </button>
      {role === 'listener' && <button type="button" className={s.bannerAction} onClick={leaveSession}>Выйти</button>}
    </div>
  )
}
