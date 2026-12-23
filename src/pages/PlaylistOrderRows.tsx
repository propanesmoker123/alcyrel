import { ChevronDown, ChevronUp, Disc3, GripVertical, Minus } from 'lucide-react'
import { useRef, useState, type CSSProperties, type PointerEvent } from 'react'
import { Artwork } from '../components/Artwork'
import { songCaption } from '../player/shelf'
import type { PlaylistDraft } from './usePlaylistDraft'
import s from './PlaylistEditor.module.css'

interface Gesture {
  id: number
  from: number
  x: number
  y: number
  order: number[]
  moved: boolean
}

export function PlaylistOrderRows({ draft, relocate }: { draft: PlaylistDraft; relocate: (from: number) => void }) {
  const { list, body, selected, length, order, start, end, go, apply, move, navigate } = draft
  const gesture = useRef<Gesture | null>(null)
  const suppressClick = useRef(false)
  const [preview, setPreview] = useState<{ from: number; to: number | null } | null>(null)
  function slotAt(event: PointerEvent) {
    const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-order-row]')
    if (!row || !body.current?.contains(row)) return null
    return Number(row.dataset.orderRow)
  }
  function begin(event: PointerEvent<HTMLButtonElement>, from: number) {
    if (!event.isPrimary || event.button !== 0 || gesture.current) return
    suppressClick.current = false
    gesture.current = { id: event.pointerId, from, x: event.clientX, y: event.clientY, order, moved: false }
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  function drag(event: PointerEvent<HTMLButtonElement>) {
    const held = gesture.current
    if (!held || event.pointerId !== held.id) return
    if (held.order !== order) { cancel(); return }
    if (!held.moved && Math.hypot(event.clientX - held.x, event.clientY - held.y) < 5) return
    held.moved = true
    suppressClick.current = true
    const to = slotAt(event)
    if (!preview || preview.to !== to) setPreview({ from: held.from, to })
  }
  function cancel() {
    gesture.current = null
    setPreview(null)
  }
  function drop(event: PointerEvent<HTMLButtonElement>) {
    const held = gesture.current
    if (!held || event.pointerId !== held.id) return
    cancel()
    if (!held.moved || held.order !== order) return
    const to = slotAt(event)
    if (to !== null) move(held.from, to)
    else go(held.from)
  }
  return (
    <div ref={body} className={s.rows} role="list" aria-label="Порядок треков"
      style={{ '--row-count': draft.windowRows } as CSSProperties}>
      {order.slice(start, end).map((source, offset) => {
        const index = start + offset
        const item = list.tracks[source]
        const cover = item.artworkIndex === undefined ? item.cover : list.artwork?.[item.artworkIndex]
        const photo = [cover?.s, cover?.m].find(src => typeof src === 'string' && src)
        const label = songCaption(item) || 'Без названия'
        const number = index + 1
        const tab = selected === index ? 0 : -1
        const destination = preview?.to === index && preview.from !== index
        const target = destination ? (index < preview.from ? 'before' : 'after') : undefined
        return (
          <div className={s.row} key={source} role="listitem" aria-posinset={number} aria-setsize={length}
            data-order-row={index} data-current={selected === index && (!draft.query.trim() || draft.find.selected !== null) || undefined}
            data-dragging={preview?.from === index || undefined} data-drop={target}
            onFocus={() => go(index, false)}
            onKeyDown={event => {
              if (gesture.current) {
                if (event.key === 'Escape') {
                  event.stopPropagation()
                  event.preventDefault()
                  suppressClick.current = true
                  cancel()
                  go(index)
                }
                return
              }
              if (event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return
              if (event.key === 'Delete' && !event.altKey) {
                event.preventDefault()
                if (!event.repeat) apply({ type: 'remove', from: index })
              } else if (navigate(event.key, index, event.altKey)) event.preventDefault()
            }}>
            <button type="button" className={s.grip} tabIndex={tab} disabled={length < 2}
              aria-label={'Переместить трек №' + number + ' на позицию'} data-tip="Перетащите или укажите позицию"
              onPointerDown={event => begin(event, index)} onPointerMove={drag} onPointerUp={drop}
              onPointerCancel={cancel} onLostPointerCapture={cancel} onClick={event => {
                if (!suppressClick.current || !event.detail) relocate(index)
                suppressClick.current = false
              }}>
              <GripVertical size={17} aria-hidden />
            </button>
            <button type="button" data-song-at={index} className={s.song} tabIndex={tab}
              aria-label={number + '. ' + label} data-tip={label + (length > 1 ? ' · Указать позицию' : '')}
              aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown Alt+Home Alt+End Delete"
              onClick={() => { if (length > 1) relocate(index) }}>
              <span className={s.number}>{number}</span>
              {photo ? <Artwork src={photo} seed={item.key} size={36} radius={8} />
                : <span className={s.fallback}><Disc3 size={21} strokeWidth={1.4} aria-hidden /></span>}
              <span className={s.labels}>
                <strong dir="auto">{typeof item.title === 'string' && item.title.trim() || 'Без названия'}</strong>
                <span dir="auto">{[item.artist, item.subtitle].filter(v => typeof v === 'string' && v).join(' · ') || 'Исполнитель неизвестен'}</span>
              </span>
            </button>
            <button type="button" tabIndex={tab} disabled={!index} aria-label={'Сдвинуть трек №' + number + ' выше'}
              data-tip="Выше · Alt + ↑" onClick={() => move(index, index - 1)}><ChevronUp size={17} aria-hidden /></button>
            <button type="button" tabIndex={tab} disabled={number === length} aria-label={'Сдвинуть трек №' + number + ' ниже'}
              data-tip="Ниже · Alt + ↓" onClick={() => move(index, index + 1)}><ChevronDown size={17} aria-hidden /></button>
            <button type="button" className={s.remove} tabIndex={tab} disabled={length < 2}
              aria-label={'Убрать трек №' + number + ' из плейлиста'} data-tip="Убрать из плейлиста · Delete"
              onClick={() => apply({ type: 'remove', from: index })}><Minus size={16} aria-hidden /></button>
          </div>
        )
      })}
    </div>
  )
}
