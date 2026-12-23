import { ArrowRight } from 'lucide-react'
import { ExpandableSearch } from '../components/ExpandableSearch'
import { scrollWithin } from '../lib/scrollWithin'
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { findSettings, TAB_LABELS, type SettingTarget } from './settingsIndex'
import s from './Settings.module.css'

export function SettingFinder({ onPick }: { onPick: (target: SettingTarget) => void }) {
  const input = useRef<HTMLInputElement>(null)
  const current = useRef<HTMLButtonElement>(null)
  const list = useId()
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const [focused, setFocused] = useState(false)
  const hits = findSettings(query)
  const open = focused && !!query.trim()
  const change = (text: string) => {
    setIndex(0)
    setQuery(text)
  }
  const pick = (target: SettingTarget) => {
    change('')
    onPick(target)
  }
  useLayoutEffect(() => {
    if (open) scrollWithin(current.current, 'nearest', false)
  }, [open, index, query])

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (!open || e.nativeEvent.isComposing) return
    if (e.key === 'Escape') change('')
    else if (e.key === 'Enter' && hits[index]) pick(hits[index])
    else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && hits.length) {
      setIndex((index + (e.key === 'ArrowDown' ? 1 : -1) + hits.length) % hits.length)
    } else return
    e.preventDefault()
    e.stopPropagation()
  }

  return (
    <div className={s.finder} onBlur={e => {
      if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false)
    }}>
      <ExpandableSearch inputRef={input} role="combobox" label="Поиск по настройкам"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? list : undefined}
        aria-activedescendant={open && hits.length ? list + '-' + index : undefined}
        value={query}
        onFocus={() => setFocused(true)}
        onChange={change}
        onKeyDown={onKeyDown}
      />
      {open && (
        <div className={s.suggestions}>
          <div role="listbox" id={list} aria-label="Найденные настройки">
            {hits.map((hit, i) => (
              <button key={hit.tab + hit.title} type="button" role="option" aria-selected={i === index}
                id={list + '-' + i} ref={i === index ? current : undefined}
                tabIndex={-1} onMouseDown={e => e.preventDefault()} onClick={() => pick(hit)}>
                <span>{hit.title}</span>
                <small>{TAB_LABELS[hit.tab]}</small>
                <ArrowRight size={15} aria-hidden="true" />
              </button>
            ))}
          </div>
          {!hits.length && <p role="status">Не нашлось настроек. Попробуйте другое слово.</p>}
        </div>
      )}
    </div>
  )
}
