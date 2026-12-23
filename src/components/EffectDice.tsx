import { Dices } from 'lucide-react'
import { useState } from 'react'
import s from './EffectDice.module.css'

export function EffectDice({ label, current, temporary, menu, still, roll }: {
  label: string
  current: string
  temporary?: boolean
  menu?: boolean
  still: boolean
  roll: () => void
}) {
  const [count, setCount] = useState(0)
  const tip = temporary ? label + ' для этого трека. Автовыбор останется включён.' : label
  return (
    <button className={s.dice} type="button" data-tip={tip} aria-label={label} role={menu ? 'menuitem' : undefined}
      onClick={() => { roll(); setCount(n => n + 1) }}>
      <Dices size={15} key={count} data-rolling={!!count && !still || undefined} aria-hidden />
      Случайно
      <span aria-live="polite" className="sr-only">{count ? current : ''}</span>
    </button>
  )
}
