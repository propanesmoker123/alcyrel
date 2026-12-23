import { AudioLines, Clock3, Image, Keyboard, Pause, Play, Search, X, type LucideIcon } from 'lucide-react'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as Key } from 'react'
import { IconButton } from '../components/controls'
import { IconPassage } from '../components/Icons'
import { OPEN_PANEL_FIND } from '../components/PanelFind'
import { cycleDialogFocus } from '../components/useModalFocus'
import { choiceIndex } from '../lib/choiceNavigation'
import { isFindKey } from '../lib/panelFind'
import { useWindowVisibility } from '../lib/windowVisibility'
import { playerBinding, type PlayerAction } from './playerBindings'
import s from './PlayerGuide.module.css'

interface Props {
  playing: boolean
  lyrics: boolean
  local: boolean
  caption: string
  trackKey: string
}

interface Entry {
  name: string
  hint: string
  icon: LucideIcon | typeof IconPassage
  keys: string[]
}

const order: PlayerAction[] = ['toggle', 'time', 'passage', 'find', 'cover', 'wave']
function entry(action: PlayerAction, { playing, lyrics, caption }: Props): Entry {
  switch (action) {
    case 'toggle': return { name: playing ? 'Пауза' : 'Играть', hint: caption, icon: playing ? Pause : Play, keys: ['Alt', 'K'] }
    case 'time': return { name: 'Перейти к моменту', hint: 'Время: 1:23 или 83. Сдвиг: +10 или −5', icon: Clock3, keys: ['Alt', 'T'] }
    case 'passage': return { name: 'Повтор фрагмента', hint: 'Перетяните границы на волне или введите время', icon: IconPassage, keys: ['Alt', 'B'] }
    case 'find': return lyrics
      ? { name: 'Поиск по тексту', hint: 'Найдите слово или целую фразу', icon: Search, keys: ['Ctrl', 'F'] }
      : { name: 'Поиск по очереди', hint: 'Название, исполнитель или номер: #7', icon: Search, keys: ['Ctrl', 'F'] }
    case 'cover': return { name: 'Открыть обложку', hint: 'Приближайте колёсиком или щипком', icon: Image, keys: ['Alt', 'C'] }
    case 'wave': return { name: 'Перемотка по волне', hint: 'Стрелки: 5 секунд, с Shift — 1 секунда', icon: AudioLines, keys: ['←', '→'] }
  }
}

/** Delegate to the existing, visible control. Do not fork transport logic, seek
 * calculations or the checks that disable commands for a particular track. */
function target(sheet: HTMLElement, action: PlayerAction) {
  const selector = action === 'wave' ? '[data-player-wave] [role="slider"]' : '[data-player-command="' + action + '"]'
  const node = sheet.querySelector<HTMLElement>(selector)
  if (!node || node.closest(':disabled, [inert], [hidden], [aria-hidden="true"], [aria-disabled="true"]')) return null
  return node.getClientRects().length && getComputedStyle(node).visibility === 'visible' ? node : null
}

function activateControl(node: HTMLElement) {
  node.focus({ preventScroll: true })
  if (node instanceof HTMLInputElement) node.select()
  else if (node instanceof HTMLButtonElement) node.click()
  else if (node.dataset.playerCommand === 'find') node.dispatchEvent(new Event(OPEN_PANEL_FIND))
}

function foreground(sheet: HTMLElement, event: KeyboardEvent) {
  const el = event.target instanceof Element ? event.target : null
  if (!el || sheet.inert || !sheet.matches('[aria-modal="true"]')) return false
  if (el !== document.body && el.closest('[role="dialog"]') !== sheet) return false
  if (el.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"])')) return false
  if (sheet.querySelector('[data-scrubbing], [data-dragging]')) return false
  if (document.querySelector('[role="menu"],[role="listbox"]')) return false
  return document.querySelectorAll('[aria-modal="true"]:not([inert])').length === 1
}

export function PlayerGuide(props: Props) {
  const trigger = useRef<HTMLButtonElement>(null)
  const origin = useRef<HTMLElement | null>(null)
  const restore = useRef(false)
  const identity = useRef({ key: props.trackKey, local: props.local, lyrics: props.lyrics })
  const dialog = useRef<HTMLDialogElement>(null)
  const [choices, setChoices] = useState<PlayerAction[] | null>(null)
  const visible = useWindowVisibility(state => state.visible)
  const title = useId()
  const dismiss = () => {
    restore.current = true
    setChoices(null)
  }
  const run = useCallback((action: PlayerAction | 'guide') => {
    const sheet = trigger.current?.closest<HTMLElement>('[role="dialog"]')
    if (!sheet || sheet.inert || !visible) return
    const lookup = (key: PlayerAction) => key === 'toggle' && !props.local ? null : target(sheet, key)
    if (action === 'guide') {
      const active = document.activeElement
      origin.current = active instanceof HTMLElement && sheet.contains(active) ? active : trigger.current
      setChoices(order.filter(lookup))
      return
    }
    const node = lookup(action)
    if (dialog.current?.open) {
      dialog.current.close()
      origin.current = null
      setChoices(null)
    }
    if (node) activateControl(node)
  }, [visible, props.local])

  useLayoutEffect(() => {
    const previous = identity.current
    if (previous.key !== props.trackKey || previous.local !== props.local || previous.lyrics !== props.lyrics) {
      identity.current = { key: props.trackKey, local: props.local, lyrics: props.lyrics }
      if (choices) dismiss()
    }
    if (!choices && restore.current) {
      restore.current = false
      const prior = origin.current
      const next = prior?.isConnected && prior.getClientRects().length && !prior.matches(':disabled') ? prior : trigger.current
      next?.focus({ preventScroll: true })
      origin.current = null
    }
  }, [choices, props.trackKey, props.local, props.lyrics])

  useLayoutEffect(() => {
    const el = dialog.current
    if (!visible || !choices || !el) return
    el.showModal()
    return () => { if (el.open) el.close() }
  }, [choices, visible])

  useEffect(() => {
    const sheet = trigger.current?.closest<HTMLElement>('[role="dialog"]')
    if (!sheet || !visible) {
      origin.current = null
      setChoices(null)
      return
    }
    if (choices) return
    const onKey = (event: KeyboardEvent) => {
      const shortcut = playerBinding(event)
      if (!shortcut || !foreground(sheet, event)) return
      if (shortcut !== 'guide' && (!target(sheet, shortcut) || (shortcut === 'toggle' && !props.local))) return
      event.preventDefault()
      if (!event.repeat) run(shortcut)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [choices, run, props.local, visible])

  const key = (event: Key<HTMLDialogElement>) => {
    event.stopPropagation()
    if (event.defaultPrevented || event.nativeEvent.isComposing) return
    const binding = playerBinding(event.nativeEvent)
    if (event.key === 'Escape' || binding === 'guide') {
      event.preventDefault()
      if (!event.repeat) dismiss()
      return
    }
    const find = (event.ctrlKey || event.metaKey) && !event.altKey && isFindKey(event)
    if (find && event.shiftKey) {
      event.preventDefault()
      return
    }
    const action = find ? 'find' : binding
    if (action) {
      event.preventDefault()
      if (!event.repeat && choices?.includes(action)) run(action)
      return
    }
    if (event.key === 'Tab') {
      cycleDialogFocus(event.currentTarget, event.nativeEvent)
      return
    }
    if (event.altKey || event.shiftKey || event.ctrlKey || event.metaKey) return
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-guide-option]'))
    const current = items.findIndex(item => item === document.activeElement)
    const next = current === -1 && event.key === 'ArrowDown' ? 0
      : choiceIndex(event.key, Math.max(current, 0), items.length, true)
    if (next !== null && items[next]) {
      event.preventDefault()
      items[next].focus()
    }
  }

  return <>
    <button type="button" ref={trigger} data-player-guide className={s.trigger} aria-label="Управление плеером"
      data-tip="Управление плеером · Ctrl + /" aria-haspopup="dialog" aria-keyshortcuts="Control+/ Meta+/" aria-expanded={!!choices}
      onClick={() => run('guide')}>
      <Keyboard size={18} aria-hidden />
    </button>
    {choices && visible && <dialog ref={dialog} className={s.dialog} aria-modal="true" role="dialog" aria-labelledby={title}
      onKeyDown={key} onCancel={e => { e.preventDefault(); dismiss() }}
      onClick={e => { if (e.target === e.currentTarget) dismiss() }}>
      <div className={s.wrap}>
        <header>
          <h2 id={title}>Управление плеером</h2>
          <IconButton size={30} plain label="Закрыть подсказки" title="Закрыть · Esc"
            onClick={dismiss}><X size={17} aria-hidden /></IconButton>
        </header>
        <div className={s.grid}>
          {choices.map(action => {
            const { name, hint, icon: Icon, keys } = entry(action, props)
            return (
              <button type="button" className={s.row} key={action} data-guide-option={action}
                aria-label={name} aria-description={hint + '. ' + keys.join(' + ')} onClick={() => run(action)}>
                <span className={s.icon}><Icon size={18} aria-hidden /></span>
                <span className={s.text}><strong>{name}</strong><span dir="auto" data-tip={hint}>{hint}</span></span>
                <span className={s.keys}>{keys.map(k => <kbd key={k}>{k}</kbd>)}</span>
              </button>
            )
          })}
        </div>
        <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid rgba(255,255,255,0.08)', display: 'flex', flexWrap: 'wrap', gap: '8px 14px', fontSize: 12, color: 'var(--label-3)' }}>
          <span><kbd>Space</kbd> пауза</span>
          <span><kbd>M</kbd> звук</span>
          <span><kbd>S</kbd> перемешать</span>
          <span><kbd>R</kbd> повтор</span>
          <span><kbd>L</kbd> текст</span>
          <span><kbd>Q</kbd> очередь</span>
          <span><kbd>E</kbd> эквалайзер</span>
        </div>
      </div>
    </dialog>}
  </>
}
