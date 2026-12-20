import { Search, X } from 'lucide-react'
import { useId, useRef, useState, type InputHTMLAttributes, type ReactNode, type RefObject } from 'react'
import { ActionButton } from './controls'
import s from './ExpandableSearch.module.css'

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'> & {
  label: string
  value: string
  onChange: (value: string) => void
  inputRef?: RefObject<HTMLInputElement | null>
  onLeave?: () => void
  status?: string
  children?: ReactNode
}

/** The input stays mounted, so Ctrl+F on a shelf can focus and reveal it. */
export function ExpandableSearch({ label, value, onChange, onLeave, inputRef, status, children,
  onKeyDown, onFocus, placeholder, ...props }: Props) {
  const field = useRef<HTMLInputElement>(null)
  const input = inputRef ?? field
  const root = useRef<HTMLDivElement>(null)
  const id = useId()
  const [editing, setEditing] = useState(false)
  const open = editing || !!value
  const close = () => {
    setEditing(false)
    if (onLeave) onLeave()
    else root.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true })
  }
  const clear = () => {
    onChange('')
    input.current?.focus({ preventScroll: true })
  }
  return (
    <div className={s.root} ref={root} data-expanded={open || undefined}
      onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setEditing(false) }}>
      <ActionButton label={label} aria-controls={id} aria-expanded={open} className={s.trigger}
        tabIndex={open ? -1 : 0} onClick={() => input.current?.focus({ preventScroll: true })}>
        <Search size={17} strokeWidth={2.1} aria-hidden />
      </ActionButton>
      <input {...props} id={id} ref={input} value={value} inputMode="search"
        spellCheck={false} autoComplete="off" placeholder={placeholder ?? label}
        aria-label={label} tabIndex={open ? 0 : -1}
        onFocus={e => { setEditing(true); onFocus?.(e) }}
        onChange={e => onChange(e.target.value)}
        onKeyDown={e => {
          onKeyDown?.(e)
          if (e.defaultPrevented || e.nativeEvent.isComposing || e.key !== 'Escape') return
          e.preventDefault()
          e.stopPropagation()
          if (value) clear()
          else close()
        }} />
      {open && <>
        {!!status && <span className={s.status} role="status">{status}</span>}
        <button type="button" className={s.clear} aria-label={value ? 'Очистить поиск' : 'Закрыть поиск'}
          onMouseDown={e => e.preventDefault()} onClick={value ? clear : close}><X size={15} aria-hidden /></button>
        {children}
      </>}
    </div>
  )
}
