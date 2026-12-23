import { ChevronDown, ChevronUp, CornerDownLeft, Search, X } from 'lucide-react'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { firstAtOrAfter, isFindKey, runFind, type FindPlan } from '../lib/panelFind'
import s from './PanelFind.module.css'

export const OPEN_PANEL_FIND = 'alcyrel:open-panel-find'

export function usePanelFind(enabled: boolean, region?: RefObject<HTMLElement | null>) {
  const [query, setQuery] = useState<string | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const restoreFocus = useRef(false)
  const open = query !== null && enabled

  const show = useCallback(() => {
    if (field.current) {
      field.current.focus({ preventScroll: true })
      field.current.select()
    } else setQuery('')
  }, [])
  const close = useCallback((restore = true) => {
    restoreFocus.current = restore
    setQuery(null)
  }, [])

  useLayoutEffect(() => {
    if (!enabled) {
      restoreFocus.current = false
      setQuery(null)
      return
    }
    if (open) field.current?.focus({ preventScroll: true })
    else if (restoreFocus.current) (trigger.current ?? region?.current)?.focus({ preventScroll: true })
    restoreFocus.current = false
  }, [open, enabled, region])

  // Keep the main catalogue shortcut unchanged outside this player, and
  // let nested dialogs, menus and other text fields handle their own keys.
  useEffect(() => {
    if (!enabled) return
    const host = region?.current
    const player = (trigger.current ?? field.current ?? host)?.closest<HTMLElement>('[role="dialog"]')
    if (!player) return
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.altKey || player.inert) return
      const find = (e.ctrlKey || e.metaKey) && isFindKey(e)
      const dismiss = open && e.key === 'Escape' && !e.ctrlKey && !e.metaKey
      if (!find && !dismiss) return
      const target = e.target instanceof Element ? e.target : null
      if (!target || player.closest('[inert]')) return
      // The transport intentionally blurs buttons on mouse clicks, leaving
      // body focused. Only take over if this is the sole, foreground modal.
      if (target === document.body) {
        if (!player.matches('[aria-modal="true"]') || document.querySelector('[role="menu"],[role="listbox"]')) return
        if (document.querySelectorAll('[aria-modal="true"]:not([inert])').length !== 1) return
      } else {
        if (target.closest('[role="dialog"]') !== player || target.closest('[role="menu"],[role="listbox"]')) return
        if (target !== field.current && target.closest('input,textarea,select,[contenteditable="true"]')) return
      }
      if (find) {
        e.preventDefault()
        if (!e.shiftKey) show()
      } else {
        e.preventDefault()
        e.stopPropagation()
        close()
      }
    }
    host?.addEventListener(OPEN_PANEL_FIND, show)
    document.addEventListener('keydown', onKey)
    return () => {
      host?.removeEventListener(OPEN_PANEL_FIND, show)
      document.removeEventListener('keydown', onKey)
    }
  }, [enabled, open, show, close, region])

  return { trigger, field, open, query: open ? query : '', setQuery, show, close }
}

interface Found {
  plan: FindPlan
  hits: number[]
  cursor: number
}

export function useFindResults(plan: FindPlan | null, origin: number) {
  const [found, setFound] = useState<Found | null>(null)
  // The playing row is a starting point, not a cursor. Advancing playback
  // must not change the result the listener is about to choose.
  const start = useRef(origin)
  useLayoutEffect(() => { start.current = origin }, [origin])
  useEffect(() => {
    if (!plan) { setFound(null); return }
    const from = start.current
    return runFind(plan, hits => setFound({ plan, hits, cursor: firstAtOrAfter(hits, from) }))
  }, [plan])

  const match = found?.plan === plan ? found : null
  const advance = (delta: number) => {
    setFound(curr => {
      if (!curr || curr.plan !== plan || curr.hits.length < 2) return curr
      return { ...curr, cursor: (curr.cursor + curr.hits.length + delta) % curr.hits.length }
    })
  }
  return {
    busy: !!plan && !match,
    index: match?.cursor ?? -1,
    size: match?.hits.length ?? 0,
    selected: match?.hits[match.cursor] ?? null,
    advance,
  }
}

type Controller = ReturnType<typeof usePanelFind>

export function PanelFindButton({ finder, label }: { finder: Controller; label: string }) {
  return (
    <button ref={finder.trigger} type="button" data-player-command="find" className={s.trigger} aria-label={label}
      data-tip={label + ' · Ctrl + F'} aria-keyshortcuts="Control+f Meta+f" onClick={finder.show}>
      <Search size={16} aria-hidden />
    </button>
  )
}

interface Props {
  finder: Controller
  results: ReturnType<typeof useFindResults>
  label: string
  placeholder: string
  hint: string
  selectedName?: string
  actionLabel: string
  secondaryLabel?: string
  actionDisabled?: boolean
  activate: (next: boolean) => void
}

export function PanelFindBar({ finder, results, label, placeholder, hint, selectedName, actionLabel, secondaryLabel, actionDisabled, activate }: Props) {
  const instructions = useId()
  const { busy, index, size, advance } = results
  const hasQuery = Boolean(finder.query.trim())
  const status = busy ? 'Ищем…' : size ? (index + 1) + ' / ' + size : 'Не найдено'
  const resultLabel = busy || !size ? status : (index + 1) + ' из ' + size + (selectedName ? ': ' + selectedName : '')
  const navigate = (direction: number) => {
    advance(direction)
    finder.field.current?.focus({ preventScroll: true })
  }
  return (
    <div role="search" aria-label={label} className={s.bar}>
      <div className={s.field} data-missing={hasQuery && !busy && !size || undefined}>
        <Search size={15} aria-hidden />
        <input ref={finder.field} data-player-command="find" value={finder.query} inputMode="search" autoComplete="off" spellCheck={false}
          placeholder={placeholder} aria-label={label} aria-describedby={instructions} maxLength={128}
          onChange={e => finder.setQuery(e.target.value)}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || e.altKey || e.ctrlKey || e.metaKey) return
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'F3') {
              e.preventDefault()
              advance(e.key === 'ArrowUp' || (e.key === 'F3' && e.shiftKey) ? -1 : 1)
            } else if (e.key === 'Enter') {
              e.preventDefault()
              if (size && !e.repeat && !actionDisabled) activate(e.shiftKey)
            }
          }}
        />
        {hasQuery && <span className={s.counter} aria-hidden>{status}</span>}
      </div>
      <span className={s.sr} id={instructions}>{hint}</span>
      <span className={s.sr} role="status" aria-atomic="true">{hasQuery && resultLabel}</span>
      <button type="button" disabled={size < 2} aria-label="Предыдущее совпадение" data-tip="Предыдущее совпадение · ↑"
        onClick={() => navigate(-1)}><ChevronUp size={17} aria-hidden /></button>
      <button type="button" disabled={size < 2} aria-label="Следующее совпадение" data-tip="Следующее совпадение · ↓"
        onClick={() => navigate(1)}><ChevronDown size={17} aria-hidden /></button>
      <button type="button" className={s.go} disabled={!size || actionDisabled}
        aria-label={actionLabel} aria-keyshortcuts={secondaryLabel ? 'Enter Shift+Enter' : 'Enter'}
        data-tip={actionLabel + ' · Enter' + (secondaryLabel ? '\n' + secondaryLabel + ' · Shift + Enter' : '')}
        onClick={e => activate(e.shiftKey)}>
        <CornerDownLeft size={15} aria-hidden />
      </button>
      <button type="button" aria-label="Закрыть поиск" data-tip="Закрыть поиск · Esc"
        onClick={() => finder.close()}><X size={16} aria-hidden /></button>
    </div>
  )
}
