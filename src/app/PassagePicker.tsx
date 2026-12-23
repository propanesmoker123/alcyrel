import { Check, Crosshair, X } from 'lucide-react'
import { memo, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { IconPassage } from '../components/Icons'
import { cycleDialogFocus } from '../components/useModalFocus'
import { formatTime } from '../lib/format'
import { isFindKey } from '../lib/panelFind'
import { resample } from '../player/peaks'
import { useWaveform } from '../player/waveformStore'
import { passageLimit, passagePoint, passageTime, shortest, validPassage, type Passage, type PassageSource } from './repeatPassage'
import { PassageHandles } from './PassageHandles'
import type { PassageControl } from './usePassage'
import s from './PassagePicker.module.css'

interface EditorProps {
  trackKey: string
  model: PassageControl
  source: PassageSource
  duration: number
  position: number
}

function stamp(seconds: number) {
  return passageTime(seconds).replace(/,0$/, '')
}

// Reuse the playing track's decoded peaks. Undecoded bins stay flat, and
// playback ticks move just the playhead rather than rebuilding the path.
const PassageWave = memo(function PassageWave({ trackKey, start, end }: {
  trackKey: string
  start: number
  end: number
}) {
  const gradient = useId()
  const peaks = useWaveform(w => w.key === trackKey ? w.peaks : null)
  const bars = useMemo(() => resample(peaks, 120).map((level, i) => {
    const height = 1 + Math.round(16 * Math.max(0, level))
    return 'M' + (i * 3 + 1.5) + ' ' + (22 - height) + 'v' + (height * 2)
  }).join(''), [peaks])
  return (
    <svg aria-hidden viewBox="0 0 360 44" preserveAspectRatio="none" focusable="false">
      <defs>
        <linearGradient id={gradient} x1={start} x2={end}>
          <stop stopColor="var(--passage)" />
          <stop offset="1" stopColor="var(--mist)" />
        </linearGradient>
      </defs>
      <path d={bars} />
      {start < end && <path d={bars} stroke={'url(#' + gradient + ')'}
        style={{ clipPath: 'inset(0 ' + (1 - end) * 100 + '% 0 ' + start * 100 + '%)' }} />}
    </svg>
  )
})

function PassageDialog({ trackKey, model, source, duration, position, initial }: EditorProps & { initial: Passage }) {
  const title = useId()
  const guide = useId()
  const warning = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const [a, setA] = useState(() => passageTime(initial.from))
  const [b, setB] = useState(() => passageTime(initial.to))
  const from = passagePoint(a, duration)
  const to = passagePoint(b, duration)
  const limit = passageLimit(duration)
  const valid = from !== null && to !== null && validPassage({ from, to }, duration)
  const error = from === null || to === null ? 'Введите время трека: 1:05,5 или 65,5.'
    : from + shortest > limit + 1e-8 ? 'Начало не позже ' + passageTime(limit - shortest) + '.'
      : to > limit ? 'Конец до ' + passageTime(limit) + ': оставьте полсекунды до смены трека.'
      : from >= to ? 'Конец должен быть позже начала.'
        : !valid ? 'Фрагмент должен длиться не меньше 1,5 с.' : ''
  const span = valid ? (to - from) : 0
  useLayoutEffect(() => {
    const node = dialog.current!
    node.showModal()
    const field = node.querySelector<HTMLInputElement>('input')
    field?.focus()
    field?.select()
    return () => node.close()
  }, [])
  const submit = () => {
    if (valid) model.apply({ from, to })
    else dialog.current?.querySelector<HTMLInputElement>('input[aria-invalid="true"]')?.focus()
  }
  const onKey = (event: KeyboardEvent<HTMLDialogElement>) => {
    event.stopPropagation()
    if (event.nativeEvent.isComposing || event.defaultPrevented) return
    if ((event.ctrlKey || event.metaKey) && !event.altKey && isFindKey(event)) {
      event.preventDefault()
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      if (!event.repeat) model.cancel()
    } else if (event.key === 'Tab') {
      cycleDialogFocus(event.currentTarget, event.nativeEvent)
    } else if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
      event.preventDefault()
      if (!event.repeat) submit()
    }
  }
  const point = (side: 'A' | 'B') => {
    const start = side === 'A'
    const name = start ? 'Начало' : 'Конец'
    const parsed = start ? from : to
    const text = start ? a : b
    const change = start ? setA : setB
    const limitHere = start ? Math.max(0, limit - shortest) : limit
    const capture = () => {
      const current = source.read()?.time
      if (current !== undefined && Number.isFinite(current)) change(passageTime(Math.max(0, Math.min(current, duration))))
    }
    return (
      <div className={s.point} data-side={side}>
        <label>
          <strong aria-hidden>{side}</strong>
          <span>{name}</span>
          <input type="text" aria-label={name + ' фрагмента'} value={text}
            aria-invalid={parsed === null || (start ? parsed > limitHere : !valid && from !== null)}
            aria-describedby={warning} autoComplete="off" maxLength={16} spellCheck={false}
            onChange={event => change(event.target.value)} onKeyDown={event => {
              if (parsed === null || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
              if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
              event.preventDefault()
              const step = (event.shiftKey ? 1 : 0.1) * (event.key === 'ArrowUp' ? 1 : -1)
              change(passageTime(Math.max(0, Math.min(limitHere, parsed + step))))
            }} />
        </label>
        <button type="button" className={s.capture} aria-label={name + ' в текущей позиции'}
          data-tip={'Взять ' + name.toLowerCase() + ' в текущей позиции'} onClick={capture}>
          <Crosshair size={16} aria-hidden /><span>Сейчас</span>
        </button>
      </div>
    )
  }
  return (
    <dialog role="dialog" ref={dialog} aria-modal="true" aria-labelledby={title} aria-describedby={guide}
      className={s.dialog} onKeyDown={onKey} onCancel={event => { event.preventDefault(); model.cancel() }}>
      <header className={s.header}>
        <IconPassage size={26} />
        <h2 id={title}>Повтор фрагмента</h2>
        <button type="button" aria-label="Закрыть настройку повтора" data-tip="Закрыть · Esc"
          onClick={model.cancel}><X size={18} aria-hidden /></button>
      </header>
      <p className={s.guide} id={guide}>Повтор выключится, если закрыть плеер или перемотать за границы фрагмента.</p>
      <div className={s.clocks} aria-hidden>
        <span>{formatTime(position)} <span className={s.total}>/ {formatTime(duration)}</span></span>
        <strong>{valid ? 'Фрагмент ' + stamp(span) : 'Выберите границы'}</strong>
      </div>
      <div className={s.map} role="group" aria-label="Границы фрагмента">
        <PassageWave trackKey={trackKey} start={valid ? from / duration : 0} end={valid ? to / duration : 0} />
        {valid && <span aria-hidden style={{ left: (from / duration * 100) + '%', width: (span / duration * 100) + '%' }} />}
        <i aria-hidden style={{ left: (Math.min(position / duration, 1) * 100) + '%' }} />
        <PassageHandles duration={duration} range={valid ? { from, to } : initial}
          onChange={next => { setA(passageTime(next.from)); setB(passageTime(next.to)) }} />
      </div>
      <div className={s.points}>
        {point('A')}
        {point('B')}
      </div>
      <div className={s.presets} role="group" aria-label="Длительность от начала фрагмента">
        {[5, 10, 20, 30].map(seconds => (
          <button type="button" key={seconds} data-tip={'Выбрать ' + seconds + ' с от точки A'}
            aria-pressed={valid && Math.abs(span - seconds) < 0.0001}
            disabled={from === null || from + seconds > limit + 1e-8}
            onClick={() => { if (from !== null) setB(passageTime(from + seconds)) }}>
            {seconds} с
          </button>
        ))}
      </div>
      <p id={warning} className={s.note} data-invalid={!!error || undefined} role="status" aria-atomic="true">
        {error || 'Перетяните границы на волне или введите время.'}
      </p>
      <footer className={s.foot}>
        <button type="button" onClick={model.active ? model.stop : model.cancel}>
          {model.active ? 'Выключить' : 'Отмена'}
        </button>
        <button type="button" className={s.apply} disabled={!valid} onClick={submit}>
          <Check size={17} aria-hidden />{source.playing ? 'Повторять' : 'Задать повтор'}
        </button>
      </footer>
    </dialog>
  )
}

export function PassagePicker(props: EditorProps & { dragging: boolean }) {
  const { model, dragging } = props
  const { active, draft, interrupted } = model
  const bounds = active ? stamp(active.from) + ' – ' + stamp(active.to) : ''
  const label = active ? 'Изменить повтор фрагмента: ' + bounds : 'Повтор фрагмента'
  const trigger = useRef<HTMLButtonElement>(null)
  const hadDraft = useRef(false)
  useLayoutEffect(() => {
    const hasDraft = Boolean(draft)
    if (hadDraft.current && !hasDraft) {
      const btn = trigger.current
      if (btn && btn.isConnected && !btn.disabled && !btn.closest('[inert]')) {
        btn.focus({ preventScroll: true })
      }
    }
    hadDraft.current = hasDraft
  }, [draft])
  return (
    <div className={s.group} data-active={!!active || undefined} data-interrupted={interrupted || undefined}>
      <button ref={trigger} type="button" data-player-command="passage" aria-haspopup="dialog" disabled={dragging}
        aria-expanded={!!draft} aria-label={label} data-tip={interrupted ? 'Повтор остановлен. Проверьте позицию и попробуйте снова.' : label}
        onClick={model.open}>
        <IconPassage size={18} />
      </button>
      {active && <button type="button" className={s.stop} data-tip="Выключить повтор фрагмента"
        aria-label="Выключить повтор фрагмента"
        onClick={() => { model.stop(); trigger.current?.focus({ preventScroll: true }) }}><X size={14} aria-hidden /></button>}
      <span className={s.sr} role="status">{interrupted ? 'Повтор остановлен. Проверьте позицию трека.'
        : active ? 'Включён повтор фрагмента: ' + bounds : ''}</span>
      {draft && <PassageDialog {...props} initial={draft} />}
    </div>
  )
}
