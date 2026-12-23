import { AnimatePresence, motion, useIsPresent } from 'motion/react'
import { Bell, Bug, ChevronDown, Lightbulb, Megaphone, MessageCircle, MessageSquareText, MonitorSmartphone, RefreshCw, Send, X } from 'lucide-react'
import { Fragment, useEffect, useId, useLayoutEffect, useState, type FormEvent, type ReactNode } from 'react'
import { Button, IconButton, Spinner, Switch } from '../components/controls'
import { ServiceImage } from '../components/Artwork'
import { useModalFocus } from '../components/useModalFocus'
import { sendFeedback, type FeedbackKind } from '../lib/feedback'
import { journalTail } from '../lib/journal'
import { compareSemver, formatNotificationDate, notificationTab, unreadByTab, useNotifications, type NotificationTab } from '../lib/notifications'
import { useWindowVisibility } from '../lib/windowVisibility'
import { useUpdates } from '../lib/updates'
import { choiceIndex } from '../lib/choiceNavigation'
import { useStill } from '../lib/useStill'
import { useScSession } from '../sc/session'
import * as vk from '../vk/api'
import { DevicesList, LinkDevice } from '../connect/DevicesPanel'
import { describeError, VkError } from '../vk/errors'
import type { Friend } from '../vk/models'
import { friendMatches, useFriends } from './friends'
import { queryClient } from './queryClient'
import s from './overlays.module.css'
import { useRouter } from './router'
import { useSheet, type SheetRequest } from './sheetStore'
import { useReleaseTheme } from './useReleaseTheme'
import { toast } from './toast'
import { addTracksToPlaylist, copyTrackLink, myPlaylistsKey } from './trackActions'
import { splitNotes } from '../lib/whatsNew'
import { AlbumJoinBody, AlbumNameForm, AlbumShareBody } from '../albums/AlbumSheets'
import { savePlaylist } from '../player/localPlaylists'
import { ShareStats } from '../pages/ShareStats'
import { useUi } from './ui'

function SaveQueueForm({ req }: { req: Extract<SheetRequest, { kind: 'save-queue' }> }) {
  const [title, setTitle] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const close = useSheet((x) => x.close)
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy || !title.trim()) return
    setBusy(true)
    setError(false)
    try {
      const { id } = await savePlaylist(title, req.tracks)
      useSheet.getState().closeIf(req)
      toast('Плейлист сохранён в «Моё»', 'added', { label: 'Открыть', run: () => {
        useUi.getState().closeNowPlaying()
        useRouter.getState().push({ name: 'saved-queues', id })
      } })
    } catch {
      if (useSheet.getState().sheet === req) {
        setError(true)
        setBusy(false)
      }
    }
  }
  return (
    <form onSubmit={submit}>
      <h2 className={s.sheetTitle}>Сохранить очередь</h2>
      <p className={s.sheetText}>Все треки сохранятся в текущем порядке в разделе «Мои плейлисты» на этом устройстве.</p>
      <label className={s.field}>
        <span className={s.fieldLabel}>Название плейлиста</span>
        <input className={s.input} value={title} maxLength={128} onChange={(e) => setTitle(e.target.value)} />
      </label>
      {error && <p className={s.error} role="alert">Не удалось сохранить плейлист. Проверьте свободное место и повторите попытку.</p>}
      <div className={s.sheetActions}>
        <Button onClick={close}>Отмена</Button>
        <Button variant="primary" type="submit" disabled={busy || !title.trim()}>{busy ? <Spinner size={16} /> : 'Сохранить'}</Button>
      </div>
    </form>
  )
}

function PlaylistForm({ req }: { req: Extract<SheetRequest, { kind: 'playlist-create' | 'playlist-edit' }> }) {
  const editing = req.kind === 'playlist-edit' ? req.playlist : null
  const [title, setTitle] = useState(editing?.title ?? '')
  const [description, setDescription] = useState(editing?.description ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const close = useSheet((x) => x.close)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    const t = title.trim()
    if (!t) {
      setError('Придумайте название')
      return
    }
    setBusy(true)
    setError('')
    try {
      if (editing) {
        await vk.editPlaylist(editing, t, description.trim())
        toast('Плейлист сохранён', 'info')
        void queryClient.invalidateQueries({ queryKey: ['playlist', editing.ownerId, editing.id] })
      } else {
        const created = await vk.createPlaylist(t, description.trim())
        const openCreated = () => useRouter.getState().push({ name: 'playlist', ownerId: created.ownerId, id: created.id, accessKey: created.accessKey })
        if (req.kind === 'playlist-create' && req.addTracks?.length) await addTracksToPlaylist(created, req.addTracks)
        else toast('Плейлист создан', 'added', useSheet.getState().sheet === req ? undefined : { label: 'Открыть', run: openCreated })
        if (useSheet.getState().sheet === req) openCreated()
      }
      void queryClient.invalidateQueries({ queryKey: myPlaylistsKey() })
      useSheet.getState().closeIf(req)
    } catch (err) {
      if (useSheet.getState().sheet === req) {
        setError(describeError(err))
        setBusy(false)
      }
    }
  }

  return (
    <form onSubmit={submit}>
      <h2 className={s.sheetTitle}>{editing ? 'Изменить плейлист' : 'Новый плейлист'}</h2>
      <p className={s.sheetText}>{editing ? 'Название и описание видны всем, кому доступен плейлист.' : 'Плейлист появится в VK и на всех ваших устройствах.'}</p>
      <label className={s.field}>
        <span className={s.fieldLabel}>Название</span>
        <input className={s.input} value={title} maxLength={128} autoFocus onChange={(e) => setTitle(e.target.value)} placeholder="Например, «Ночной город»" />
      </label>
      <label className={s.field}>
        <span className={s.fieldLabel}>Описание</span>
        <textarea className={s.textarea} value={description} maxLength={1000} onChange={(e) => setDescription(e.target.value)} placeholder="Необязательно" />
      </label>
      {error && <p className={s.error}>{error}</p>}
      <div className={s.sheetActions}>
        <Button onClick={close}>Отмена</Button>
        <Button variant="primary" type="submit" disabled={busy}>
          {busy ? <Spinner size={16} /> : editing ? 'Сохранить' : 'Создать'}
        </Button>
      </div>
    </form>
  )
}

function NotesBody({ req }: { req: Extract<SheetRequest, { kind: 'notes' }> }) {
  const close = useSheet((x) => x.close)
  return (
    <>
      <h2 className={s.sheetTitle}>{req.title}</h2>
      <ul className={s.notes}>
        {splitNotes(req.notes).map((p, i) => (
          <li key={`${i}:${p}`}>{p}</li>
        ))}
      </ul>
      <div className={s.sheetActions}>
        <Button onClick={close}>{req.action ? 'Позже' : 'Понятно'}</Button>
        {req.action && (
          <Button
            variant="primary"
            onClick={() => {
              close()
              req.action!.run()
            }}
          >
            {req.action.label}
          </Button>
        )}
      </div>
    </>
  )
}

function ConfirmBody({ req }: { req: Extract<SheetRequest, { kind: 'confirm' }> }) {
  const [busy, setBusy] = useState(false)
  const close = useSheet((x) => x.close)
  return (
    <>
      <h2 className={s.sheetTitle}>{req.title}</h2>
      <p className={s.sheetText}>{req.message}</p>
      <div className={s.sheetActions}>
        <Button onClick={close}>Отмена</Button>
        <Button
          variant={req.danger ? 'danger' : 'primary'}
          disabled={busy}
          onClick={async () => {
            setBusy(true)
            try {
              await req.onConfirm()
              // an action that opened another sheet (a new album code) keeps that one
              useSheet.getState().closeIf(req)
            } catch (e) {
              toast(describeError(e), 'error')
              if (useSheet.getState().sheet === req) setBusy(false)
            }
          }}
        >
          {busy ? <Spinner size={16} /> : req.confirmLabel}
        </Button>
      </div>
    </>
  )
}

function CaptchaBody({ req }: { req: Extract<SheetRequest, { kind: 'captcha' }> }) {
  const [key, setKey] = useState('')
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        if (key.trim()) req.resolve(key.trim())
      }}
    >
      <h2 className={s.sheetTitle}>VK просит подтвердить, что вы не робот</h2>
      <p className={s.sheetText}>Введите символы с картинки — действие выполнится сразу после этого.</p>
      <img className={s.captcha} src={req.img} alt="Код с картинки" referrerPolicy="no-referrer" />
      <input className={s.input} value={key} autoFocus onChange={(e) => setKey(e.target.value)} placeholder="Символы с картинки" />
      <div className={s.sheetActions} style={{ marginTop: 16 }}>
        <Button onClick={() => req.resolve(null)}>Отмена</Button>
        <Button variant="primary" type="submit" disabled={!key.trim()}>
          Отправить
        </Button>
      </div>
    </form>
  )
}

/** Many friends render slowly; the search narrows the rest. */
const FRIENDS_SHOWN = 200

function SendTrackBody({ req }: { req: Extract<SheetRequest, { kind: 'send-track' }> }) {
  const friends = useFriends()
  const [query, setQuery] = useState('')
  const [sending, setSending] = useState<number | null>(null)
  const close = useSheet((x) => x.close)
  const t = req.track
  const found = (friends.data ?? []).filter((f) => friendMatches(f.name, query))

  const send = async (f: Friend) => {
    setSending(f.id)
    try {
      await vk.sendTrack(f.id, t)
      toast(`Отправлено: ${f.name}`, 'added')
      useSheet.getState().closeIf(req)
    } catch (e) {
      const err = VkError.from(e)
      // 7/15 (or an auth refusal on this one method): this VK sign-in may not send messages at all — hand over the link instead
      if (err.kind === 'auth' || (err.kind === 'vk' && (err.code === 7 || err.code === 15))) {
        await copyTrackLink(t).catch(() => {})
        toast('VK не дал отправить из Alcyrel — ссылка на трек скопирована', 'info')
        useSheet.getState().closeIf(req)
        return
      }
      toast(err.kind === 'vk' && (err.code === 900 || err.code === 902) ? `${f.name} принимает сообщения не от всех` : describeError(err), 'error')
      if (useSheet.getState().sheet === req) setSending(null)
    }
  }

  return (
    <>
      <h2 className={s.sheetTitle}>Поделиться треком</h2>
      <p className={s.sheetText}>
        «{t.title}» — {t.artist}. Выберите друга — трек придёт ему в личные сообщения VK.
      </p>
      <input className={s.input} value={query} autoFocus onChange={(e) => setQuery(e.target.value)} placeholder="Найти друга" aria-label="Найти друга" />
      <div className={s.friendList}>
        {friends.isLoading ? (
          <div className={s.friendNote}>
            <Spinner />
          </div>
        ) : friends.isError ? (
          <p className={s.friendNote}>{describeError(friends.error)}</p>
        ) : found.length === 0 ? (
          <p className={s.friendNote}>{query.trim() ? 'Никого не нашли' : 'Друзей пока нет'}</p>
        ) : (
          found.slice(0, FRIENDS_SHOWN).map((f) => (
            <button key={f.id} type="button" className={s.friendRow} disabled={sending !== null} onClick={() => void send(f)}>
              {f.photo ? <ServiceImage className={s.friendPhoto} src={f.photo} alt="" referrerPolicy="no-referrer" loading="lazy" /> : <span className={s.friendPhoto} />}
              <span className={`${s.friendName} truncate`}>{f.name}</span>
              {sending === f.id && <Spinner size={16} />}
            </button>
          ))
        )}
      </div>
      <div className={s.sheetActions}>
        <Button
          onClick={() => {
            void copyTrackLink(t).then(
              () => toast('Ссылка скопирована', 'info'),
              () => toast('Не получилось скопировать', 'error'),
            )
            close()
          }}
        >
          Скопировать ссылку
        </Button>
        <Button onClick={close}>Отмена</Button>
      </div>
    </>
  )
}

function DevicesPreview() {
  const close = useSheet((x) => x.close)
  return (
    <div className={s.devicesPreview}>
      <span className={s.panelIcon} aria-hidden="true"><MonitorSmartphone size={26} strokeWidth={1.75} /></span>
      <h2 className={s.sheetTitle}>Устройства</h2>
      <p id="devices-preview-description">Синхронизация с телефонами появится в будущих обновлениях Alcyrel.</p>
      <Button variant="primary" onClick={close}>Понятно</Button>
    </div>
  )
}

function DevicesBody() {
  const close = useSheet((x) => x.close)
  return (
    <>
      <div className={s.sheetHead}>
        <h2 className={s.sheetTitle}>
          <span className={s.panelIcon}><MonitorSmartphone size={20} /></span>Устройства
        </h2>
        <IconButton size={32} label="Закрыть" onClick={close}><X size={18} /></IconButton>
      </div>
      <DevicesList />
      <div className={s.sheetActions}>
        <Button onClick={() => useSheet.getState().open({ kind: 'link-device' })}>Связать ещё</Button>
        <Button variant="primary" onClick={close}>Готово</Button>
      </div>
    </>
  )
}

function LinkDeviceBody({ initialCode }: { initialCode?: string }) {
  const close = useSheet((x) => x.close)
  return (
    <>
      <h2 className={s.sheetTitle}>Связать устройство</h2>
      <p className={s.sheetText}>Музыка будет переезжать между связанными устройствами, а одно станет пультом для другого.</p>
      <LinkDevice onLinked={close} initialCode={initialCode} />
      <div className={s.sheetActions}>
        <Button onClick={close}>Готово</Button>
      </div>
    </>
  )
}

function ScGoogleHelpBody() {
  const close = useSheet((x) => x.close)
  return (
    <>
      <div className={s.sheetHead}>
        <h2 className={s.sheetTitle} style={{ margin: 0 }}>Вход через аккаунт Google</h2>
        <IconButton size={28} label="Закрыть" onClick={close}>
          <X size={16} strokeWidth={2.2} />
        </IconButton>
      </div>
      <p className={s.sheetText}>
        Google блокирует свою кнопку входа в сторонних плеерах, но ваш аккаунт SoundCloud открывается напрямую по почте Gmail:
      </p>
      <ol className={s.scStepsCard}>
        <li className={s.scStepRow}>
          <span className={s.scStepBadge}>1</span>
          <span className={s.scStepText}>
            Введите свою почту <strong>@gmail.com</strong> в обычное поле email в окне входа (кнопку Google не нажимайте).
          </span>
        </li>
        <li className={s.scStepRow}>
          <span className={s.scStepBadge}>2</span>
          <span className={s.scStepText}>
            Если входите впервые и пароля нет — нажмите <strong>Forgot your password?</strong> и задайте пароль из письма в Gmail. Все лайки и плейлисты сохранятся.
          </span>
        </li>
        <li className={s.scStepRow}>
          <span className={s.scStepBadge}>3</span>
          <span className={s.scStepText}>
            Войдите с этой почтой и паролем — дальше Alcyrel запомнит сессию автоматически.
          </span>
        </li>
      </ol>
      <div className={s.sheetActions}>
        <Button onClick={close}>Закрыть</Button>
        <Button
          variant="primary"
          onClick={() => {
            close()
            void useScSession.getState().login()
          }}
        >
          Открыть окно входа
        </Button>
      </div>
    </>
  )
}

function PanelTabs<T extends string>({ id, label, value, options, onChange, disabled }: {
  id: string
  label: string
  value: T
  options: { value: T; label: string; icon?: ReactNode; count?: number }[]
  onChange(next: T): void
  disabled?: boolean
}) {
  return (
    <div className={s.panelTabs} role="tablist" aria-label={label}>
      {options.map((option, index) => (
        <button key={option.value} type="button" role="tab" id={`${id}-${option.value}`} aria-controls={id}
          disabled={disabled} tabIndex={value === option.value ? 0 : -1} aria-selected={value === option.value}
          onClick={() => onChange(option.value)}
          onKeyDown={(event) => {
            const next = choiceIndex(event.key, index, options.length)
            if (next === null) return
            event.preventDefault()
            event.stopPropagation()
            const target = options[next]
            onChange(target.value)
            document.getElementById(`${id}-${target.value}`)?.focus()
          }}>
          {option.icon}{option.label}
          {!!option.count && <span className={s.unreadBadge} aria-label={'Новых: ' + option.count}>
            {option.count}
          </span>}
        </button>
      ))}
    </div>
  )
}

function FeedbackBody({ req }: { req: Extract<SheetRequest, { kind: 'feedback' }> }) {
  const panel = useId()
  const count = useId()
  const previewId = useId()
  const initialKind = req.defaultKind ?? 'bug'
  const [kind, setKind] = useState<FeedbackKind>(initialKind)
  const [message, setMessage] = useState('')
  const [includeLog, setIncludeLog] = useState(initialKind === 'bug')
  const [logTouched, setLogTouched] = useState(false)
  const [preview, setPreview] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const close = useSheet((x) => x.close)

  const changeKind = (next: FeedbackKind) => {
    setKind(next)
    setError('')
    if (!logTouched) setIncludeLog(next === 'bug')
  }

  const togglePreview = async () => {
    if (preview !== null) {
      setPreview(null)
      return
    }
    const raw = (await journalTail().catch(() => '')) || ''
    setPreview(raw.trim() ? raw.slice(-8000) : 'Журнал пока пуст')
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    const trimmed = message.trim()
    if (!trimmed) {
      setError(kind === 'bug' ? 'Опишите, что пошло не так' : 'Напишите вашу идею или отзыв')
      return
    }
    setBusy(true)
    setError('')
    try {
      await sendFeedback({ kind, message: trimmed, includeLog })
      toast('Спасибо! Обращение отправлено разработчику', 'added')
      useSheet.getState().closeIf(req)
    } catch (err) {
      if (useSheet.getState().sheet === req) {
        setError(err instanceof Error ? err.message : String(err))
        setBusy(false)
      }
    }
  }

  return (
    <form onSubmit={submit} aria-busy={busy}>
      <div className={s.sheetHead}>
        <h2 className={s.sheetTitle}>
          <span className={s.panelIcon}><MessageSquareText size={20} /></span>Обратная связь
        </h2>
        <IconButton size={32} label="Закрыть" onClick={close}><X size={18} /></IconButton>
      </div>
      <PanelTabs<FeedbackKind> id={panel} label="Тип обращения" value={kind} onChange={changeKind} disabled={busy}
        options={[
          { value: 'bug', label: 'Ошибка', icon: <Bug size={16} /> },
          { value: 'idea', label: 'Идея / отзыв', icon: <Lightbulb size={16} /> },
        ]}
      />
      <div role="tabpanel" id={panel} aria-labelledby={`${panel}-${kind}`}>
        <div className={s.messageHeading}>
          <label htmlFor={`${panel}-message`}>{kind === 'bug' ? 'Что произошло?' : 'Ваша идея или отзыв'}</label>
          <span id={count} data-limit={message.length >= 3800 || undefined}>{message.length} / 4000</span>
        </div>
        <textarea
          id={`${panel}-message`}
          aria-describedby={count}
          aria-invalid={!!error && !message.trim()}
          readOnly={busy}
          className={s.textarea}
          value={message}
          maxLength={4000}
          autoFocus
          onChange={(e) => { setMessage(e.target.value); setError('') }}
          placeholder={kind === 'bug' ? 'Что вы делали и что случилось вместо ожидаемого результата?' : 'Чего не хватает? Что стоит сделать удобнее?'}
        />
      </div>
      <div className={s.feedbackLogRow}>
        <div className={s.feedbackLogMeta}>
          <span className={s.feedbackLogTitle}>Прикрепить журнал работы</span>
          <button type="button" className={s.feedbackPreviewBtn} onClick={() => void togglePreview()}
            aria-expanded={preview !== null} aria-controls={preview !== null ? previewId : undefined}>
            {preview !== null ? 'Скрыть журнал' : 'Посмотреть содержимое'}
            <ChevronDown size={14} aria-hidden="true" />
          </button>
        </div>
        <Switch
          label="Прикрепить журнал работы"
          checked={includeLog}
          disabled={busy}
          onChange={(v) => {
            setLogTouched(true)
            setIncludeLog(v)
          }}
        />
      </div>
      {preview !== null && <pre id={previewId} tabIndex={0} className={s.feedbackLogBox}>{preview}</pre>}
      {error && <p role="alert" className={s.error}>{error}</p>}
      <p className={s.feedbackHint}>Ответ разработчика появится в уведомлениях.</p>
      <div className={s.sheetActions}>
        <Button onClick={close}>Отмена</Button>
        <Button variant="primary" type="submit" disabled={busy || !message.trim()}>
          {busy ? <Spinner size={16} /> : <Send size={15} />}{busy ? 'Отправка…' : 'Отправить'}
        </Button>
      </div>
    </form>
  )
}

function NotificationsBody({ initialTab = 'updates' }: { initialTab?: NotificationTab }) {
  const panel = useId()
  const items = useNotifications((n) => n.items)
  const seenIds = useNotifications(n => n.seenIds)
  const counts = unreadByTab(items, seenIds)
  const [tab, setTab] = useState<NotificationTab>(initialTab)
  const foreground = useWindowVisibility(x => x.visible)
  const present = useIsPresent()
  useEffect(() => {
    if (foreground && present) void useNotifications.getState().markTabRead(tab)
  }, [tab, items, foreground, present])
  const sentReports = useNotifications((n) => n.sentReports)
  const highlightedIds = useNotifications((n) => n.highlightedIds)
  const loading = useNotifications((n) => n.loading)
  const error = useNotifications((n) => n.error)
  const refresh = useNotifications((n) => n.refresh)
  const updater = useUpdates()
  const close = useSheet((x) => x.close)
  const openFeedback = () => useSheet.getState().open({ kind: 'feedback', defaultKind: 'bug' })

  const highlighted = new Set(highlightedIds)
  const repliedIds = new Set(
    items.filter((x): x is Extract<(typeof items)[number], { kind: 'reply' }> => x.kind === 'reply').map((x) => x.reply.reportId),
  )
  const waitingReports = sentReports.filter((r) => !repliedIds.has(r.id))
  const visible = items.filter(item => notificationTab(item) === tab)
  // Keep the new-items marker while reading. Switching away clears only
  // this tab's badge; unopened items keep their persisted unread state.
  const activeNew = visible.filter(item => highlighted.has(item.itemId) || !seenIds.includes(item.itemId)).length
  counts[tab] = activeNew

  const hasContent = visible.length > 0 || (tab === 'replies' && waitingReports.length > 0)
  return (
    <>
      <div className={s.notifHeader}>
        <h2 className={s.sheetTitle}>
          <span className={s.panelIcon}><Bell size={20} /></span>Уведомления
        </h2>
        <IconButton size={34} label="Проверить обновления и ответы" aria-disabled={loading}
          onClick={() => { if (!loading) void refresh(false) }}>
          <RefreshCw size={17} className={loading ? s.notifSpin : undefined} />
        </IconButton>
      </div>
      <PanelTabs<typeof tab> id={panel} label="Раздел уведомлений" value={tab} onChange={setTab}
        options={[
          { value: 'updates', label: 'Обновления', icon: <MessageSquareText size={16} />, count: counts.updates },
          { value: 'replies', label: 'Ответы', icon: <MessageCircle size={16} />, count: counts.replies },
        ]}
      />
      {error && hasContent && <p role="status" className={s.refreshError}>{error}</p>}
      <div key={tab} className={s.notifList} role="tabpanel" id={panel} aria-labelledby={`${panel}-${tab}`}
        aria-busy={loading} tabIndex={0}>
        {loading && !hasContent ? (
          <div className={s.notifEmpty}>
            <Spinner />
          </div>
        ) : error && !hasContent ? (
          <div className={s.notifEmpty}>
            <p role="alert" className={s.notifEmptyTitle}>{error}</p>
            <Button onClick={() => void refresh(false)}>Повторить</Button>
          </div>
        ) : !hasContent ? (
          <div className={s.notifEmpty}>
            <Bell size={22} strokeWidth={1.7} className={s.notifEmptyIcon} />
            <p className={s.notifEmptyTitle}>
              {tab === 'replies' ? 'Ответов пока нет' : 'Новых обновлений нет'}
            </p>
          </div>
        ) : (
          <>
            {visible.map((item) => {
              const isNew = highlighted.has(item.itemId)
              if (item.kind === 'reply') {
                const r = item.reply
                return (
                  <div key={item.itemId} className={s.notifItem} data-new={isNew ? 'true' : undefined}>
                    <div className={s.notifMeta}>
                      <span className={s.notifAuthor}>
                        <MessageCircle size={14} />
                        Ответ разработчика
                      </span>
                      <span className={s.notifMetaRight}>
                        {isNew && <span className={s.notifPillNew}>Новое</span>}
                        {r.createdAt > 0 && <span className={s.notifDate}>{formatNotificationDate(r.createdAt)}</span>}
                      </span>
                    </div>
                    {r.reportMessage && <div className={s.notifQuote}>Вы писали: «{r.reportMessage}»</div>}
                    <p className={s.notifBody}>{r.message}</p>
                    <div className={s.notifItemActions}>
                      <button type="button" className={s.feedbackPreviewBtn} onClick={openFeedback}>
                        Написать ещё
                      </button>
                    </div>
                  </div>
                )
              }

              if (item.kind === 'announcement') {
                const a = item.announcement
                return (
                  <div key={item.itemId} className={s.notifItem} data-new={isNew ? 'true' : undefined}>
                    <div className={s.notifMeta}>
                      <span className={s.notifAuthor}>
                        <Megaphone size={14} />
                        {a.title || 'Объявление'}
                      </span>
                      <span className={s.notifMetaRight}>
                        {isNew && <span className={s.notifPillNew}>Новое</span>}
                        {a.createdAt > 0 && <span className={s.notifDate}>{formatNotificationDate(a.createdAt)}</span>}
                      </span>
                    </div>
                    <p className={s.notifBody}>{a.message}</p>
                  </div>
                )
              }

              const rel = item.release
              const points = rel.notes ? splitNotes(rel.notes) : []
              const sameVersion = Boolean(updater.version) && compareSemver(updater.version!, rel.version) === 0
              const isRetryableError = item.isAvailable && updater.phase === 'error' && sameVersion
              const canInstall =
                item.isAvailable &&
                (updater.phase === 'available' || updater.phase === 'error') &&
                sameVersion
              const isDownloading = updater.phase === 'downloading' && sameVersion

              return (
                <div key={item.itemId} className={s.notifItem} data-new={isNew ? 'true' : undefined}>
                  <div className={s.notifMeta}>
                    <span className={s.notifAuthor}>
                      <MessageSquareText size={14} />
                      Alcyrel {rel.version}
                    </span>
                    <span className={s.notifMetaRight}>
                      {item.isAvailable && <span className={s.notifPillAvail}>Доступно</span>}
                      {item.isCurrent && !item.isAvailable && <span className={s.notifPillCurrent}>Установлено</span>}
                      {isNew && !item.isAvailable && <span className={s.notifPillNew}>Новое</span>}
                      {rel.publishedAt && <span className={s.notifDate}>{formatNotificationDate(rel.publishedAt)}</span>}
                    </span>
                  </div>
                  {points.length > 0 ? (
                    <ul className={`${s.notes} ${s.notifNotes}`}>
                      {points.map((p, idx) => (
                        <li key={idx}>{p}</li>
                      ))}
                    </ul>
                  ) : (
                    <p className={s.notifBody}>Вышла новая версия Alcyrel.</p>
                  )}
                  {(canInstall || isDownloading) && (
                    <div className={s.notifItemActions}>
                      <Button
                        variant="primary"
                        disabled={isDownloading}
                        onClick={() => {
                          void updater.install()
                          close()
                        }}
                      >
                        {isDownloading ? `Загрузка ${Math.round(updater.progress * 100)}%` : isRetryableError ? 'Повторить установку' : 'Установить обновление'}
                      </Button>
                    </div>
                  )}
                </div>
              )
            })}

            {tab === 'replies' &&
              waitingReports.map((rep) => (
                <div key={`wait:${rep.id}`} className={s.notifItem}>
                  <div className={s.notifMeta}>
                    <span className={s.notifAuthorMuted}>Отправленное обращение</span>
                    <span className={s.notifMetaRight}>
                      <span className={s.notifPillCurrent}>Ожидает ответа</span>
                      {rep.createdAt > 0 && <span className={s.notifDate}>{formatNotificationDate(rep.createdAt)}</span>}
                    </span>
                  </div>
                  <p className={s.notifBodyMuted}>«{rep.preview}»</p>
                </div>
              ))}
          </>
        )}
      </div>

      <div className={s.notifFooter}>
        <Button variant="tinted" onClick={openFeedback}>
          <MessageSquareText size={16} /> Обратная связь
        </Button>
        <Button onClick={close}>Закрыть</Button>
      </div>
    </>
  )
}

/** The dimming layer stops catching clicks as soon as it starts leaving. */
function Layer({ children, onDismiss, layerRef, reduced }: { children: ReactNode; onDismiss(): void; layerRef: React.RefObject<HTMLDivElement | null>; reduced: boolean }) {
  const present = useIsPresent()
  return (
    <motion.div
      ref={layerRef}
      className={s.sheetLayer}
      style={{ pointerEvents: present ? 'auto' : 'none' }}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={reduced ? { duration: 0.01 } : { duration: 0.16 }}
      onMouseDown={(e) => {
        if (e.target !== e.currentTarget) return
        // Keep the backdrop's default focus action from undoing focus restoration.
        e.preventDefault()
        onDismiss()
      }}
    >
      {children}
    </motion.div>
  )
}

export function Sheets() {
  const sheet = useSheet((x) => x.sheet)
  const seq = useSheet((x) => x.seq)
  const close = useSheet((x) => x.close)
  const reduced = useStill()
  const releaseTheme = useReleaseTheme(sheet?.kind === 'notes' || sheet?.kind === 'notifications')
  const baseTitleId = useId()
  const { layerRef, dialogRef } = useModalFocus(!!sheet, close, seq)
  const [titleId, setTitleId] = useState<string | undefined>(undefined)

  useLayoutEffect(() => {
    if (!sheet || !dialogRef.current) {
      setTitleId(undefined)
      return
    }
    const heading = dialogRef.current.querySelector<HTMLElement>('h2, h3')
    if (heading) {
      if (!heading.id) heading.id = baseTitleId
      setTitleId(heading.id)
    } else {
      setTitleId(undefined)
    }
  }, [sheet, seq, baseTitleId, dialogRef])

  return (
    <AnimatePresence>
      {sheet && (
        <Layer key="sheet" layerRef={layerRef} reduced={reduced} onDismiss={close}>
          <motion.div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            aria-describedby={sheet.kind === 'devices-preview' ? 'devices-preview-description' : undefined}
            {...releaseTheme}
            aria-label={titleId ? undefined : 'Диалог'}
            tabIndex={-1}
            data-panel={sheet.kind === 'feedback' || sheet.kind === 'notifications' || sheet.kind === 'devices' || sheet.kind === 'devices-preview' ? sheet.kind : undefined}
            className={sheet.kind === 'notifications' || sheet.kind === 'share-stats' ? `${s.sheet} ${s.sheetWide}` : s.sheet}
            initial={reduced ? { opacity: 0 } : { y: 16, scale: 0.98, opacity: 0 }}
            animate={reduced ? { opacity: 1 } : { y: 0, scale: 1, opacity: 1 }}
            exit={reduced ? { opacity: 0 } : { y: 8, scale: 0.99, opacity: 0 }}
            transition={reduced ? { duration: 0.01 } : { duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
          >
            {/* a new opening is a new body: a form opened again starts empty */}
            <Fragment key={seq}>
              {sheet.kind === 'share-stats' ? (
                <ShareStats report={sheet.report} palette={sheet.palette} />
              ) : sheet.kind === 'save-queue' ? (
                <SaveQueueForm req={sheet} />
              ) : sheet.kind === 'confirm' ? (
                <ConfirmBody req={sheet} />
              ) : sheet.kind === 'notes' ? (
                <NotesBody req={sheet} />
              ) : sheet.kind === 'captcha' ? (
                <CaptchaBody req={sheet} />
              ) : sheet.kind === 'send-track' ? (
                <SendTrackBody req={sheet} />
              ) : sheet.kind === 'devices' ? (
                <DevicesBody />
              ) : sheet.kind === 'devices-preview' ? (
                <DevicesPreview />
              ) : sheet.kind === 'link-device' ? (
                <LinkDeviceBody initialCode={sheet.initialCode} />
              ) : sheet.kind === 'album-create' || sheet.kind === 'album-rename' ? (
                <AlbumNameForm req={sheet} />
              ) : sheet.kind === 'album-share' ? (
                <AlbumShareBody req={sheet} />
              ) : sheet.kind === 'album-join' ? (
                <AlbumJoinBody req={sheet} initialCode={sheet.initialCode} />
              ) : sheet.kind === 'feedback' ? (
                <FeedbackBody req={sheet} />
              ) : sheet.kind === 'notifications' ? (
                <NotificationsBody initialTab={sheet.initialTab} />
              ) : sheet.kind === 'sc-google-help' ? (
                <ScGoogleHelpBody />
              ) : (
                <PlaylistForm req={sheet} />
              )}
            </Fragment>
          </motion.div>
        </Layer>
      )}
    </AnimatePresence>
  )
}
