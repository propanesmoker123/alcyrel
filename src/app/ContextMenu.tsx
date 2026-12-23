import { ChevronRight } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Spinner } from '../components/controls'
import { useMenu, type MenuItem } from './menu'
import s from './overlays.module.css'

export function clampMenuPosition(x: number, y: number, width: number, height: number, vw: number, vh: number, pad = 8) {
  const left = Math.max(pad, Math.min(x, vw - width - pad))
  const top = Math.max(pad, Math.min(y, vh - height - pad))
  return { left, top }
}

function place(el: HTMLElement | null, x: number, y: number) {
  if (!el) return { left: x, top: y }
  const r = el.getBoundingClientRect()
  const width = el.offsetWidth || r.width
  const height = el.offsetHeight || r.height
  return clampMenuPosition(x, y, width, height, window.innerWidth, window.innerHeight, 8)
}

interface MenuListProps {
  items: MenuItem[]
  x: number
  y: number
  onDone: () => void
  onBack?: () => void
  focusOnOpen?: boolean
}

function MenuList({ items, x, y, onDone, onBack, focusOnOpen = true }: MenuListProps) {
  const nested = !!onBack
  const ref = useRef<HTMLDivElement>(null)
  const reduced = Boolean(useReducedMotion())
  const [pos, setPos] = useState({ left: x, top: y })
  const [sub, setSub] = useState<{ index: number; items: MenuItem[] | null; x: number; y: number; keyboard: boolean } | null>(null)

  useLayoutEffect(() => setPos(place(ref.current, x, y)), [x, y, items])

  useLayoutEffect(() => {
    const menu = ref.current
    if (!focusOnOpen || !menu) return
    const trigger = document.activeElement
    menu.querySelector<HTMLButtonElement>('button:enabled')?.focus({ preventScroll: true })
    return () => {
      if (!nested && trigger instanceof HTMLElement && menu.parentElement?.contains(document.activeElement)) {
        trigger.focus({ preventScroll: true })
      }
    }
  }, [nested, focusOnOpen])

  const openSub = (index: number, item: MenuItem, el: HTMLElement, keyboard = false) => {
    const r = el.getBoundingClientRect()
    const sx = r.right + 4 + 240 > window.innerWidth ? r.left - 244 : r.right + 4
    setSub({ index, items: null, x: sx, y: r.top - 5, keyboard })
    void item
      .submenu!()
      .then((loaded) => setSub((cur) => (cur && cur.index === index ? { ...cur, items: loaded } : cur)))
      .catch(() => setSub((cur) => (cur && cur.index === index ? null : cur)))
  }

  return (
    <>
      <motion.div
        ref={ref}
        role="menu"
        className={s.menu}
        style={pos}
        initial={reduced ? { opacity: 0 } : { opacity: 0, scale: nested ? 1 : 0.96 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={reduced ? { duration: 0.01 } : { duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
        onContextMenu={(e) => e.preventDefault()}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft' && onBack) {
            e.preventDefault()
            e.stopPropagation()
            onBack()
            return
          }
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
          const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'))
          if (!buttons.length) return
          e.preventDefault()
          e.stopPropagation()
          setSub(null)
          const index = buttons.findIndex((button) => button === document.activeElement)
          const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1
            : (index + (e.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length
          buttons[next].focus()
        }}
      >
        {items.map((item, i) =>
          item.separator ? (
            <div key={i} className={s.menuSep} />
          ) : (
            <button
              key={i}
              type="button"
              role="menuitem"
              aria-haspopup={item.submenu ? 'menu' : undefined}
              aria-expanded={item.submenu ? sub?.index === i : undefined}
              className={s.menuItem}
              disabled={item.disabled}
              data-danger={item.danger || undefined}
              data-open={sub?.index === i || undefined}
              onMouseEnter={(e) => (item.submenu ? openSub(i, item, e.currentTarget) : setSub(null))}
              onKeyDown={(e) => {
                if (e.key !== 'ArrowRight' || !item.submenu) return
                e.preventDefault()
                e.stopPropagation()
                openSub(i, item, e.currentTarget, true)
              }}
              onClick={(e) => {
                if (item.submenu) {
                  openSub(i, item, e.currentTarget, e.detail === 0)
                  return
                }
                item.onSelect?.()
                onDone()
              }}
            >
              <span className={s.menuIcon}>{item.icon}</span>
              <span className={s.menuLabel}>{item.label}</span>
              {item.shortcut && <kbd className={s.menuKey}>{item.shortcut}</kbd>}
              {item.submenu && <ChevronRight size={14} strokeWidth={2.2} />}
            </button>
          ),
        )}
      </motion.div>
      {sub &&
        (sub.items ? (
          <MenuList items={sub.items} x={sub.x} y={sub.y} onDone={onDone} focusOnOpen={sub.keyboard} onBack={() => {
            ref.current?.querySelector<HTMLButtonElement>('[data-open]')?.focus()
            setSub(null)
          }} />
        ) : (
          <div className={s.menu} style={clampMenuPosition(sub.x, sub.y, 232, 48, window.innerWidth, window.innerHeight, 8)}>
            <div className={s.menuLoading}>
              <Spinner size={16} />
            </div>
          </div>
        ))}
    </>
  )
}

export function ContextMenu() {
  const { open, x, y, items, close } = useMenu()

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'Tab') {
        e.preventDefault()
        e.stopImmediatePropagation()
        close()
      }
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('blur', close)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('blur', close)
      window.removeEventListener('resize', close)
    }
  }, [open, close])

  if (!open) return null
  return (
    <>
      {(
        <div
          className={s.menuLayer}
          onMouseDown={(e) => e.target === e.currentTarget && close()}
          onContextMenu={(e) => {
            e.preventDefault()
            close()
          }}
        >
          <MenuList items={items} x={x} y={y} onDone={close} />
        </div>
      )}
    </>
  )
}
