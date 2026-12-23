import { Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, ListOrdered, Redo2, Search, Undo2, X } from 'lucide-react'
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { PlaylistChanged, revisePlaylist, type LocalPlaylist } from '../player/localPlaylists'
import { songCaption, trackCount } from '../player/shelf'
import { PlaylistOrderRows } from './PlaylistOrderRows'
import { usePlaylistDraft, type PlaylistDraft } from './usePlaylistDraft'
import s from './PlaylistEditor.module.css'

interface EditorProps {
  list: LocalPlaylist
  onClose: (saved: boolean) => void
}

function Relocate({ draft, from, leave }: { draft: PlaylistDraft; from: number; leave: () => void }) {
  const [value, setValue] = useState(String(from + 1))
  const field = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => { field.current?.focus(); field.current?.select() }, [])
  const valid = /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= draft.length
  const to = Number(value) - 1
  const apply = () => {
    if (!valid) return
    leave()
    if (to !== from) draft.move(from, to)
  }
  return (
    <div className={s.question} role="group" aria-label="Перемещение трека">
      <strong dir="auto">{songCaption(draft.list.tracks[draft.order[from]]) || 'Без названия'}</strong>
      <div>
        <label>Позиция
          <input ref={field} inputMode="numeric" autoComplete="off" maxLength={Math.max(4, String(draft.length).length)}
            aria-invalid={!valid} value={value}
            onChange={event => setValue(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault()
                if (!event.repeat) apply()
              }
            }} />
        </label>
        <span aria-live="polite">{valid ? 'из ' + draft.length : 'От 1 до ' + draft.length}</span>
        <button type="button" onClick={leave}>Назад</button>
        <button type="button" className={s.primary} disabled={!valid || from === to} onClick={apply}>Переместить</button>
      </div>
    </div>
  )
}

export function PlaylistEditor({ list, onClose }: EditorProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  const title = useRef<HTMLInputElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const resume = useRef<HTMLButtonElement>(null)
  const writing = useRef(false)
  const [busy, setBusy] = useState(false)
  const [discard, setDiscard] = useState(false)
  const [from, relocate] = useState<number | null>(null)
  const [fault, setFault] = useState<'stale' | 'write' | null>(null)
  const heading = useId()
  const guide = useId()
  const draft = usePlaylistDraft(list)
  const { dirty, name, setName, state, selected, length, start, end, removed, query, setQuery, find, apply, go } = draft
  const editing = from === null && !discard
  const valid = !!name.trim() && !!length
  const canSave = !busy && dirty && valid && fault !== 'stale' && editing
  const hasQuery = Boolean(query.trim())
  const match = !hasQuery ? '' : find.busy ? 'Ищем…' : find.size ? (find.index + 1) + ' / ' + find.size : 'Не найдено'
  const note = removed ? 'Будет убрано: ' + trackCount(removed) : trackCount(length)
  useLayoutEffect(() => {
    const node = dialog.current!
    node.showModal()
    title.current?.focus()
    title.current?.select()
    return () => node.close()
  }, [])
  useLayoutEffect(() => { if (discard) resume.current?.focus() }, [discard])
  const back = () => {
    relocate(null)
    setDiscard(false)
    go(from ?? selected)
  }
  const close = () => {
    if (writing.current) return
    if (!editing) back()
    else if (dirty) setDiscard(true)
    else onClose(false)
  }
  const save = async () => {
    if (!canSave || writing.current) return
    writing.current = true
    setBusy(true)
    setFault(null)
    try {
      await revisePlaylist(list, name, state.order)
    } catch (error) {
      writing.current = false
      setBusy(false)
      setFault(error instanceof PlaylistChanged ? 'stale' : 'write')
      return
    }
    onClose(true)
  }
  const onKey = (event: KeyboardEvent<HTMLDialogElement>) => {
    event.stopPropagation()
    if (event.defaultPrevented || event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      if (event.repeat) return
      if (editing && event.target === search.current && query) setQuery('')
      else close()
      return
    }
    if (event.altKey || !(event.ctrlKey || event.metaKey)) return
    if (!editing || busy) {
      if (event.code === 'KeyF' || event.code === 'KeyS') event.preventDefault()
      return
    }
    if (event.code === 'KeyF' && !event.shiftKey) {
      event.preventDefault()
      search.current?.focus()
      search.current?.select()
    } else if (event.code === 'KeyS' && !event.shiftKey) {
      event.preventDefault()
      if (!event.repeat) void save()
    } else if (!(event.target instanceof HTMLInputElement) && (event.code === 'KeyZ' || event.code === 'KeyY')) {
      event.preventDefault()
      apply({ type: event.code === 'KeyY' || event.shiftKey ? 'redo' : 'undo' })
    }
  }
  return (
    <dialog ref={dialog} className={s.dialog} role="dialog" aria-modal="true" aria-labelledby={heading}
      aria-describedby={guide} aria-busy={busy} onKeyDown={onKey}
      onCancel={event => { event.preventDefault(); close() }}>
      <div className={s.layout}>
        <header className={s.head}>
          <div>
            <h2 id={heading}>Редактировать плейлист</h2>
            <p id={guide}>Весь плейлист на этом устройстве. Очередь не изменится.</p>
          </div>
          <button type="button" onClick={close} disabled={busy} aria-label={editing ? 'Закрыть редактор' : 'Назад к списку'}
            data-tip="Назад · Esc"><X size={18} aria-hidden /></button>
        </header>
        <div className={s.body} inert={!editing || busy}>
          <div className={s.fields}>
            <label className={s.title}>
              <span>Название</span>
              <input ref={title} type="text" value={name} onChange={event => setName(event.target.value)}
                maxLength={Math.max(list.title.length, 128)} aria-invalid={!name.trim()} required
                placeholder="Укажите название" spellCheck={false} autoComplete="off" />
            </label>
            <div className={s.tools}>
              <div role="search" aria-label="Найти трек в редакторе" className={s.search}>
                <Search size={16} aria-hidden />
                <input ref={search} type="text" placeholder="Трек, артист или #номер" aria-label="Найти трек"
                  data-tip="Найти трек · Ctrl + F" aria-keyshortcuts="Control+f Meta+f"
                  value={query} onChange={event => setQuery(event.target.value)} autoComplete="off"
                  maxLength={128} spellCheck={false} onKeyDown={event => {
                    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
                    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'F3') {
                      event.preventDefault()
                      find.advance(event.key === 'ArrowUp' || event.shiftKey ? -1 : 1)
                    } else if (event.key === 'Enter') {
                      event.preventDefault()
                      if (!event.repeat && (!hasQuery || find.selected !== null)) go(selected)
                    }
                  }} />
                {hasQuery && <span role="status" aria-atomic="true">{match}</span>}
                {query && <button type="button" data-tip="Очистить поиск" aria-label="Очистить поиск"
                  onClick={() => { setQuery(''); search.current?.focus() }}><X size={15} aria-hidden /></button>}
              </div>
              {find.size > 1 ? <>
                <button type="button" data-tip="Предыдущее совпадение · ↑" aria-label="Предыдущее совпадение"
                  onClick={() => find.advance(-1)}><ChevronUp size={17} aria-hidden /></button>
                <button type="button" data-tip="Следующее совпадение · ↓" aria-label="Следующее совпадение"
                  onClick={() => find.advance(1)}><ChevronDown size={17} aria-hidden /></button>
              </> : <>
                <button type="button" data-tip="Отменить действие · Ctrl + Z" aria-label="Отменить действие"
                  disabled={!state.past.length} onClick={() => apply({ type: 'undo' })}><Undo2 size={17} aria-hidden /></button>
                <button type="button" data-tip="Вернуть действие · Ctrl + Y" aria-label="Вернуть действие"
                  disabled={!state.future.length} onClick={() => apply({ type: 'redo' })}><Redo2 size={17} aria-hidden /></button>
              </>}
            </div>
          </div>
          <div className={s.pages}>
            <span className={s.tip}><ListOrdered size={16} aria-hidden /> Перетащите трек или нажмите на него</span>
            <span role="status">{start + 1}–{end} из {length}</span>
            <button type="button" aria-disabled={!start} aria-label="Предыдущие треки" data-tip="Предыдущие треки · Page Up"
              onClick={() => draft.page(-1)}><ChevronLeft size={17} aria-hidden /></button>
            <button type="button" aria-disabled={end === length} aria-label="Следующие треки" data-tip="Следующие треки · Page Down"
              onClick={() => draft.page(1)}><ChevronRight size={17} aria-hidden /></button>
          </div>
          <PlaylistOrderRows draft={draft} relocate={relocate} />
          <span className={s.sr} role="status" aria-atomic="true">{draft.notice}</span>
        </div>
        <footer className={s.foot}>
          {discard ? <div className={s.question}>
            <strong role="alert">Закрыть без сохранения?</strong>
            <div>
              <button type="button" ref={resume} onClick={back}>Продолжить</button>
              <button type="button" className={s.danger} onClick={() => onClose(false)}>Не сохранять</button>
            </div>
          </div> : from !== null ? <Relocate draft={draft} from={from} leave={back} /> :
            <>
              {fault && <span role="alert" className={s.problem}>{fault === 'stale'
                ? 'Подборка уже изменилась. Откройте её заново.'
                : 'Не удалось сохранить. Изменения остались в редакторе. Повторите попытку.'}</span>}
              <span role="status" data-warn={!!removed || !valid || undefined}>{valid ? note : 'Нужно название'}</span>
              <button type="button" onClick={close} disabled={busy}>Отмена</button>
              <button type="button" className={s.primary} disabled={!canSave} aria-keyshortcuts="Control+s Meta+s"
                onClick={save} data-tip="Сохранить · Ctrl + S"><Check size={16} aria-hidden />{busy ? 'Сохраняем…' : 'Сохранить'}</button>
            </>}
        </footer>
      </div>
    </dialog>
  )
}
