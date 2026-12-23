import { Check, ChevronLeft, ChevronRight, X } from 'lucide-react'
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { IconButton } from '../components/controls'
import { WaveformScrubber } from '../components/Waveform'
import { formatTime, remainingTime } from '../lib/format'
import { isFindKey } from '../lib/panelFind'
import { chapterAt, chapterMarkers, orderedChapters, parseSeekTime, type Chapter } from './timeline'
import { PassagePicker } from './PassagePicker'
import { PassageHandles } from './PassageHandles'
import type { Passage, PassageSource } from './repeatPassage'
import { usePassage } from './usePassage'
import s from './PlayerTimeline.module.css'

interface Props {
  trackKey: string | undefined
  occurrence?: number
  compact: boolean
  position: number
  duration: number
  buffered: number
  chapters?: readonly Chapter[]
  disabled: boolean
  covered?: boolean
  onSeek: (seconds: number) => void
  passage?: PassageSource
}

interface Editor {
  origin: number
  text: string
  error: boolean
}

function preview(seconds: number, fine: boolean) {
  const ticks = Math.floor(seconds * 10 + 1e-6)
  return formatTime(ticks / 10) + (fine ? ',' + (ticks % 10) : '')
}

export function PlayerTimeline({ trackKey, occurrence, compact, position, duration, buffered, chapters, disabled, covered, onSeek, passage }: Props) {
  const length = duration > 0 && Number.isFinite(duration) ? duration : 0
  const locked = !trackKey || !length || disabled
  const [drag, setDrag] = useState<number | null>(null)
  const [total, setTotal] = useState(false)
  const [editor, setEditor] = useState<Editor | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const timeButton = useRef<HTMLButtonElement>(null)
  const returnFocus = useRef(false)
  const editing = !!editor
  const elapsed = Number.isFinite(position) && position > 0 ? position : 0
  const shown = drag !== null ? drag * length : length ? Math.min(length, elapsed) : elapsed
  // Use one integer clock for both labels; flooring each side independently
  // makes a 3:12 track appear to have only 3:11 left immediately after start.
  const remaining = remainingTime(length, shown)
  const loop = usePassage({
    trackKey, occurrence, length, pausedAt: elapsed, source: locked ? undefined : passage,
    dragging: drag !== null, covered: Boolean(covered), seek: onSeek,
  })
  const [previewRange, setPreviewRange] = useState<Passage | null>(null)
  useLayoutEffect(() => { setPreviewRange(null) }, [loop.active, covered, trackKey, occurrence])
  const interval = loop.enabled && loop.active ? previewRange ?? loop.active : null
  const cues = useMemo(() => orderedChapters(chapters, length), [chapters, length])
  const active = chapterAt(cues, shown)
  const markers = useCallback((width: number) => chapterMarkers(cues, length, width), [cues, length])
  const title = active < 0 ? 'Главы · ' + cues.length
    : 'Глава ' + (active + 1) + '/' + cues.length + (cues[active].title ? ' · ' + cues[active].title : '')

  useLayoutEffect(() => {
    returnFocus.current = false
    setEditor(null)
    setDrag(null)
  }, [trackKey, occurrence, locked])
  useLayoutEffect(() => {
    if (editing) {
      input.current?.focus({ preventScroll: true })
      input.current?.select()
    } else if (returnFocus.current) timeButton.current?.focus({ preventScroll: true })
    returnFocus.current = false
  }, [editing])

  const close = (restore: boolean) => {
    returnFocus.current = restore
    setEditor(null)
  }
  const jump = (seconds: number) => {
    setDrag(null)
    if (!locked && Number.isFinite(seconds)) loop.manual(Math.max(0, Math.min(length, seconds)))
  }
  const target = editor ? parseSeekTime(editor.text, length, editor.origin) : null
  const confirm = () => {
    if (!editor || locked) return
    if (target === null) {
      setEditor({ ...editor, error: true })
      input.current?.focus({ preventScroll: true })
      input.current?.select()
      return
    }
    close(true)
    jump(target)
  }

  return (
    <>
      {cues.length > 0 && (
        <div className={s.chapters}>
          <button type="button" className={s.chapter + ' truncate'} disabled={locked || active < 0 || drag !== null}
            data-tip={active < 0 ? title : 'К началу главы: ' + title} onClick={() => jump(cues[active].startSec)}>
            {title}
          </button>
          <IconButton size={24} label="Предыдущая глава" disabled={locked || active < 1 || drag !== null}
            onClick={() => jump(cues[active - 1].startSec)}><ChevronLeft size={15} aria-hidden /></IconButton>
          <IconButton size={24} label="Следующая глава" disabled={locked || active + 1 >= cues.length || drag !== null}
            onClick={() => jump(cues[active + 1].startSec)}><ChevronRight size={15} aria-hidden /></IconButton>
        </div>
      )}
      <div className={s.wave}>
        <WaveformScrubber trackKey={trackKey} occurrence={occurrence} height={compact ? 36 : 66} label="Позиция трека"
          value={length ? shown / length : 0} buffered={length ? buffered / length : 0}
          disabled={locked} step={5 / Math.max(length, 1)}
          valueText={value => length ? formatTime(value * length) + ' из ' + formatTime(length) : 'Длительность неизвестна'}
          previewText={(value, precise) => preview(value * length, precise)} markers={markers}
          segment={interval ? [interval.from / length, interval.to / length] : undefined}
          onChange={setDrag} onCommit={value => jump(value * length)} onCancel={() => setDrag(null)}
        />
        {interval && !covered && !loop.draft && drag === null && (
          <PassageHandles duration={length} range={interval} onChange={(next, phase) => {
            setPreviewRange(phase === 'preview' ? next : null)
            // While dragging, redraw only. Seek once when the handle is released.
            if (phase === 'commit') loop.apply(next)
          }} />
        )}
      </div>
      <div className={s.times}>
        {editor ? (
          <div className={s.editor} role="group" aria-label="Перейти к моменту"
            onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) close(false) }}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing) return
              if ((e.ctrlKey || e.metaKey) && !e.altKey && isFindKey(e)) {
                e.preventDefault()
                e.stopPropagation()
                return
              }
              if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true) }
              if (e.key === 'Enter' && e.target === input.current) {
                e.preventDefault()
                e.stopPropagation()
                if (!e.repeat) confirm()
              }
            }}>
            <input ref={input} value={editor.text} aria-label="Время перехода" aria-invalid={editor.error}
              aria-description="Введите секунды, минуты и секунды через двоеточие, либо сдвиг со знаком плюс или минус."
              spellCheck={false} autoComplete="off" maxLength={18} placeholder="м:сс"
              onChange={e => setEditor({ ...editor, text: e.target.value, error: false })}
            />
            <IconButton size={24} label="Перейти" onClick={confirm}><Check size={15} aria-hidden /></IconButton>
            <IconButton size={24} label="Отменить переход" onClick={() => close(true)}><X size={15} aria-hidden /></IconButton>
            <span className={s.hint + ' truncate'} role="status" data-error={editor.error || undefined}>
              {editor.error ? 'От 0:00 до ' + formatTime(length)
                : target !== null && /^[+\-−]/.test(editor.text.trim()) ? '→ ' + formatTime(target) : '1:23, 83 или +10'}
            </span>
          </div>
        ) : (
          <>
            <button type="button" ref={timeButton} data-player-command="time" disabled={locked || drag !== null}
              aria-label={'Перейти к моменту. Сейчас ' + formatTime(shown)}
              data-tip="Перейти к моменту · 1:23, 83 или +10"
              onClick={() => setEditor({ origin: shown, text: formatTime(shown), error: false })}>
              {formatTime(shown)}
            </button>
            {loop.enabled && passage && trackKey && <PassagePicker trackKey={trackKey} model={loop} source={passage} duration={length}
              position={elapsed} dragging={drag !== null} />}
            <button type="button" disabled={!length}
              data-tip={total ? 'Показать оставшееся время' : 'Показать длительность трека'}
              aria-label={!length ? 'Длительность неизвестна' : total ? 'Длительность ' + formatTime(length) + '. Показать остаток'
                : 'Осталось ' + formatTime(remaining) + '. Показать длительность'}
              onClick={() => setTotal(value => !value)}>
              {!length ? '–:––' : total ? formatTime(length) : '−' + formatTime(remaining)}
            </button>
          </>
        )}
      </div>
    </>
  )
}
