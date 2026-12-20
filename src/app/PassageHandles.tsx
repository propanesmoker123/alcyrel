import { useRef, type PointerEvent } from 'react'
import { movePassageEdge, passageLimit, passageTime, shortest, type Passage } from './repeatPassage'
import s from './PassageHandles.module.css'

interface Drag {
  id: number
  edge: keyof Passage
  x: number
  width: number
  range: Passage
}

interface Props {
  range: Passage
  duration: number
  onChange: (range: Passage, phase: 'preview' | 'commit' | 'cancel') => void
}

export function PassageHandles({ range, duration, onChange }: Props) {
  const drag = useRef<Drag | null>(null)
  const move = (event: PointerEvent<HTMLDivElement>, done: boolean) => {
    const start = drag.current
    if (!start || start.id !== event.pointerId) return
    const dx = event.clientX - start.x
    const target = start.range[start.edge] + dx / start.width * duration
    const next = movePassageEdge(start.range, start.edge, target, duration)
    if (done) drag.current = null
    if (done && next[start.edge] === start.range[start.edge]) onChange(start.range, 'cancel')
    else onChange(next, done ? 'commit' : 'preview')
  }

  const cancel = (id: number) => {
    const held = drag.current
    if (!held || held.id !== id) return
    drag.current = null
    onChange(held.range, 'cancel')
  }

  return (['from', 'to'] as const).map(edge => {
    const start = edge === 'from'
    const label = start ? 'Начало фрагмента на волне' : 'Конец фрагмента на волне'
    const min = start ? 0 : range.from + shortest
    const max = start ? range.to - shortest : passageLimit(duration)
    const value = range[edge]
    return <div key={edge} className={s.handle} role="slider" tabIndex={0} data-edge={edge}
      aria-label={label} aria-valuetext={passageTime(value)} aria-valuenow={value}
      aria-valuemin={Number(min.toFixed(3))} aria-valuemax={Number(max.toFixed(3))}
      data-near={duration > 0 && value < duration * .16 ? 'left' : duration > 0 && value > duration * .84 ? 'right' : undefined}
      style={{ left: (duration > 0 ? (value / duration) * 100 : 0) + '%' }}
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary || drag.current) return
        const thumb = event.currentTarget
        const width = thumb.parentElement?.getBoundingClientRect().width
        if (!width) return
        event.preventDefault()
        thumb.focus({ preventScroll: true })
        thumb.setPointerCapture(event.pointerId)
        drag.current = { id: event.pointerId, x: event.clientX, width, edge, range }
      }}
      onPointerMove={event => move(event, false)}
      onPointerUp={event => move(event, true)}
      onPointerCancel={event => cancel(event.pointerId)}
      onLostPointerCapture={event => cancel(event.pointerId)}
      onKeyDown={event => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return
        if (drag.current && event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          const { id } = drag.current
          cancel(id)
          event.currentTarget.releasePointerCapture(id)
          return
        }
        if (drag.current) return
        const step = event.shiftKey ? 1 : .1
        const target = event.key === 'Home' ? min : event.key === 'End' ? max
          : ['ArrowLeft', 'ArrowDown'].includes(event.key) ? value - step
          : ['ArrowRight', 'ArrowUp'].includes(event.key) ? value + step : null
        if (target === null) return
        event.preventDefault()
        event.stopPropagation()
        const next = movePassageEdge(range, edge, target, duration)
        if (next[edge] !== value) onChange(next, 'commit')
      }}>
      <span className={s.time} aria-hidden>{passageTime(value)}</span>
    </div>
  })
}
