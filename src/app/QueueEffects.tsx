import { AudioLines, Check, ChevronDown, CircleSlash, Disc3, Sparkles, Stars, Waves } from 'lucide-react'
import { useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { QUEUE_EFFECTS, useSettings, type QueueEffect } from '../lib/settings'
import { chooseEffect, type Concrete } from '../lib/effectChoice'
import { EffectDice } from '../components/EffectDice'
import { queueEffectFor } from './queuePresentation'
import s from './QueueEffects.module.css'

const effects = {
  auto:   { name: 'Авто', icon: Sparkles, hint: 'У каждого трека свой эффект' },
  wave:   { name: 'Волна', icon: AudioLines, hint: 'Бегущие столбики эквалайзера' },
  vinyl:  { name: 'Винил', icon: Disc3, hint: 'Пластинка с цветной этикеткой' },
  aurora: { name: 'Сияние', icon: Waves, hint: 'Переливы света в тон обложки' },
  stars:  { name: 'Звёзды', icon: Stars, hint: 'Мерцающее созвездие' },
  off:    { name: 'Без эффектов', icon: CircleSlash, hint: 'Только статичная подсветка' },
} as const

export function QueueEffectPicker({ trackKey, still, choice, roll }: {
  trackKey: string
  still: boolean
  choice?: Concrete<QueueEffect>
  roll: (choice?: Concrete<QueueEffect>) => void
}) {
  const effect = useSettings((st) => st.queueEffect)
  const [open, setOpen] = useState(false)
  const wrap = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const id = useId()
  const active = queueEffectFor(choice ?? effect, trackKey, false)
  const resolved = still ? 'off' : active
  const Icon = effects[resolved].icon
  const label = still ? 'Анимации очереди отключены в облегчённом режиме или настройках движения' : 'Эффекты очереди'

  useLayoutEffect(() => {
    if (!open) return
    const node = wrap.current
    node?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus({ preventScroll: true })
    const outside = (e: PointerEvent) => { if (!node?.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('pointerdown', outside, true)
    return () => document.removeEventListener('pointerdown', outside, true)
  }, [open])

  const close = () => {
    setOpen(false)
    trigger.current?.focus({ preventScroll: true })
  }
  return (
    <div ref={wrap} className={s.wrap}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false) }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          e.preventDefault()
          e.stopPropagation()
          close()
          return
        }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
        e.preventDefault()
        e.stopPropagation()
        if (!open) { setOpen(true); return }
        const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]'))
        const index = items.indexOf(document.activeElement as HTMLButtonElement)
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1
          : (index + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
        items[next]?.focus()
      }}>
      <button ref={trigger} className={s.trigger} type="button" onClick={() => setOpen(!open)}
        aria-haspopup="menu" aria-label="Эффекты очереди" title={label} aria-controls={open ? id : undefined} aria-expanded={open}>
        <Icon size={15} aria-hidden />
        <span>{resolved === 'off' ? 'Выкл.' : effect === 'auto' ? 'Эффекты' : effects[effect].name}</span>
        <ChevronDown size={13} aria-hidden />
      </button>
      {open && (
        <div id={id} role="menu" aria-label="Эффекты очереди" className={s.menu}>
          <div className={s.heading}>
            Эффекты очереди
            <EffectDice label="Случайный эффект очереди" current={effects[active].name} temporary={effect === 'auto'}
              menu still={still} roll={() => {
                const next = chooseEffect(QUEUE_EFFECTS, active)
                if (!next) return
                if (effect === 'auto') roll(next)
                else useSettings.getState().update({ queueEffect: next })
              }} />
          </div>
          {still && <p className={s.notice}>Анимация приостановлена настройками движения или питания.</p>}
          {QUEUE_EFFECTS.map((value) => {
            const { name, hint, icon: Glyph } = effects[value]
            const selected = value === effect
            return (
              <button type="button" role="menuitemradio" key={value} aria-checked={selected} tabIndex={selected ? 0 : -1}
                aria-label={name} onClick={() => { roll(); useSettings.getState().update({ queueEffect: value }); close() }}>
                <Glyph size={17} aria-hidden />
                <span><strong>{name}</strong><small>{value === 'auto' && selected && !still
                  ? 'Сейчас: ' + effects[resolved].name : hint}</small></span>
                {selected && <Check size={15} strokeWidth={2.5} aria-hidden />}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

// Only the active row owns these nodes. CSS pauses the compositor animations instead of
// sampling the playback clock or audio stream on every animation frame.
const bars = [5, 9, 15, 11, 19, 24, 16, 8, 14, 21, 12, 16, 10, 7, 4]
export function QueueVisual({ effect, playing }: { effect: Exclude<QueueEffect, 'auto'>; playing: boolean }) {
  if (effect === 'off') return null
  return (
    <span aria-hidden className={s.visual} data-queue-effect={effect} data-running={playing || undefined}>
      {effect === 'wave' && bars.map((height, i) => <i key={i} style={{
        height, animationDelay: '-' + (i * 83) + 'ms', animationDuration: (510 + (i % 5) * 62) + 'ms',
      } as CSSProperties} />)}
      {effect === 'vinyl' && <i />}
      {effect === 'aurora' && <svg viewBox="0 0 110 32" width="110" height="32" fill="none" stroke="currentColor">
        {[0, 1, 2, 3].map(i => <path key={i}
          d="M0 16 Q 7 3 14 16 T28 16 T42 16 T56 16 T70 16 T84 16 T98 16 T112 16" strokeWidth={1 + i * .26}
          transform={'translate(0 ' + (16 - 16 * (1 + i * .36)) + ') scale(1 ' + (1 + i * .36) + ')'} opacity={1 - i * .2} />)}
      </svg>}
      {effect === 'stars' && <><i /><i /><i /><i /><i /></>}
    </span>
  )
}
