import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import s from './Hint.module.css'

/** Outside scrolling cards and chart containers; never cover the target
 * near a window edge or intercept its next click. */
export function Hint({ anchor, children }: { anchor: HTMLElement; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const node = box.current!
    let raf = 0
    const place = () => {
      raf = 0
      const area = anchor.getBoundingClientRect()
      const { offsetWidth: width, offsetHeight: height } = node
      const x = area.left + area.width / 2
      const left = Math.max(8, Math.min(window.innerWidth - width - 8, x - width / 2))
      let below = area.top < height + 16
      if (!below) {
        const nativeVp = document.querySelector<HTMLElement>('[data-yt-native-viewport="true"]')
        if (nativeVp) {
          const vr = nativeVp.getBoundingClientRect()
          const topY = area.top - height - 8
          const overlapsNative =
            vr.width > 10 &&
            vr.height > 10 &&
            left < vr.right &&
            left + width > vr.left &&
            topY < vr.bottom &&
            topY + height > vr.top
          if (overlapsNative && area.bottom + 8 + height <= window.innerHeight - 8) {
            below = true
          }
        }
      }
      const y = below ? area.bottom + 8 : area.top - height - 8
      const visible = anchor.isConnected && area.bottom >= 0 && area.top <= window.innerHeight && area.width > 0
      node.style.visibility = visible ? '' : 'hidden'
      node.style.left = Math.round(left) + 'px'
      node.style.top = Math.round(Math.max(8, Math.min(window.innerHeight - height - 8, y))) + 'px'
      node.style.setProperty('--pin', Math.round(Math.min(width - 13, Math.max(13, x - left))) + 'px')
      node.dataset.side = below ? 'bottom' : 'top'
    }
    place()
    // Do not write to the observed element from within a ResizeObserver
    // cycle. A fullscreen transition can resize the anchor and tip together.
    const queue = () => { if (!raf) raf = requestAnimationFrame(place) }
    const resize = new ResizeObserver(queue)
    resize.observe(node)
    resize.observe(anchor)
    window.addEventListener('resize', queue)
    document.addEventListener('scroll', queue, true)
    return () => {
      cancelAnimationFrame(raf)
      resize.disconnect()
      window.removeEventListener('resize', queue)
      document.removeEventListener('scroll', queue, true)
    }
  }, [anchor])
  return createPortal(<div ref={box} className={s.hint} role="tooltip">{children}</div>, document.body)
}

const COLD_DELAY_MS = 260
const WARM_DELAY_MS = 55
const WARM_WINDOW_MS = 500

export function readTipText(el: Element | null): string | null {
  if (!(el instanceof HTMLElement)) return null
  if (el.hasAttribute('disabled') || ('disabled' in el && Boolean((el as HTMLButtonElement).disabled))) {
    return null
  }
  if (el.getAttribute('aria-expanded') === 'true') return null
  const text = el.getAttribute('data-tip')?.trim()
  return text || null
}

function findTipTarget(node: EventTarget | null): HTMLElement | null {
  if (!(node instanceof Element)) return null
  const match = node.closest('[data-tip]')
  if (!(match instanceof HTMLElement)) return null
  return readTipText(match) ? match : null
}

/**
 * Global Alcyrel-styled tooltip renderer for all elements carrying `data-tip`.
 * Replaces browser-native OS `title` popups with a single lightweight delegated listener
 * supporting hover delay, warm handoff, keyboard `:focus-visible`, live text updates,
 * and immediate dismiss on pointer/scroll/Escape.
 */
export function TooltipHost() {
  const [active, setActive] = useState<{ anchor: HTMLElement; text: string } | null>(null)
  const pendingRef = useRef<HTMLElement | null>(null)
  const activeRef = useRef<HTMLElement | null>(null)
  const timerRef = useRef<number | null>(null)
  const lastClosedAtRef = useRef<number>(-Infinity)

  useEffect(() => {
    activeRef.current = active?.anchor ?? null
  }, [active])

  useEffect(() => {
    if (typeof document === 'undefined') return

    const clearTimer = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }

    const hideNow = (markWarm = false) => {
      clearTimer()
      pendingRef.current = null
      if (activeRef.current) {
        if (markWarm) lastClosedAtRef.current = performance.now()
        activeRef.current = null
        setActive(null)
      }
    }

    const showFor = (el: HTMLElement, immediate: boolean) => {
      const text = readTipText(el)
      if (!text) {
        hideNow(false)
        return
      }
      clearTimer()
      pendingRef.current = el
      if (activeRef.current === el) {
        setActive((prev) => (prev && prev.anchor === el && prev.text === text ? prev : { anchor: el, text }))
        return
      }
      const warm = activeRef.current !== null || performance.now() - lastClosedAtRef.current <= WARM_WINDOW_MS
      const delay = immediate ? 0 : warm ? WARM_DELAY_MS : COLD_DELAY_MS
      if (delay <= 0) {
        const live = readTipText(el)
        if (live && el.isConnected) setActive({ anchor: el, text: live })
        return
      }
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        if (pendingRef.current !== el || !el.isConnected) return
        const live = readTipText(el)
        if (live) setActive({ anchor: el, text: live })
      }, delay)
    }

    const onMouseOver = (e: MouseEvent) => {
      const target = findTipTarget(e.target)
      if (!target) {
        if (pendingRef.current || activeRef.current) hideNow(true)
        return
      }
      if (pendingRef.current === target || activeRef.current === target) return
      showFor(target, false)
    }

    const onMouseOut = (e: MouseEvent) => {
      const leaving = pendingRef.current ?? activeRef.current
      if (!leaving) return
      const next = e.relatedTarget instanceof Node ? e.relatedTarget : null
      if (next && leaving.contains(next)) return
      const nextTip = findTipTarget(next)
      if (nextTip && nextTip !== leaving) {
        showFor(nextTip, false)
        return
      }
      hideNow(true)
    }

    const onFocusIn = (e: FocusEvent) => {
      const target = findTipTarget(e.target)
      if (!target) {
        hideNow(false)
        return
      }
      let focusVisible = false
      try {
        focusVisible = target.matches(':focus-visible')
      } catch {
        focusVisible = false
      }
      if (focusVisible) showFor(target, true)
    }

    const onFocusOut = (e: FocusEvent) => {
      const current = pendingRef.current ?? activeRef.current
      if (!current) return
      const next = e.relatedTarget instanceof Node ? e.relatedTarget : null
      if (next && current.contains(next)) return
      hideNow(false)
    }

    const onPointerDown = () => hideNow(false)
    const onClick = () => hideNow(false)
    const onWheel = () => hideNow(false)
    const onScroll = () => hideNow(false)
    const onBlur = () => hideNow(false)
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') hideNow(false)
    }

    document.addEventListener('mouseover', onMouseOver, true)
    document.addEventListener('mouseout', onMouseOut, true)
    document.addEventListener('focusin', onFocusIn, true)
    document.addEventListener('focusout', onFocusOut, true)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('click', onClick, true)
    document.addEventListener('wheel', onWheel, { capture: true, passive: true })
    document.addEventListener('scroll', onScroll, { capture: true, passive: true })
    document.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('blur', onBlur)
    return () => {
      clearTimer()
      document.removeEventListener('mouseover', onMouseOver, true)
      document.removeEventListener('mouseout', onMouseOut, true)
      document.removeEventListener('focusin', onFocusIn, true)
      document.removeEventListener('focusout', onFocusOut, true)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('click', onClick, true)
      document.removeEventListener('wheel', onWheel, true)
      document.removeEventListener('scroll', onScroll, true)
      document.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [])

  // Keep visible tooltip text reactive when `data-tip` or `aria-expanded` mutates live (e.g. Play -> Pause).
  useEffect(() => {
    const anchor = active?.anchor
    if (!anchor || typeof MutationObserver === 'undefined') return
    const obs = new MutationObserver(() => {
      if (!anchor.isConnected) {
        setActive(null)
        return
      }
      const next = readTipText(anchor)
      if (!next) {
        setActive(null)
      } else {
        setActive((prev) => (prev && prev.anchor === anchor && prev.text === next ? prev : { anchor, text: next }))
      }
    })
    obs.observe(anchor, { attributes: true, attributeFilter: ['data-tip', 'aria-expanded', 'disabled'] })
    return () => obs.disconnect()
  }, [active?.anchor])

  if (!active || !active.anchor.isConnected) return null
  return <Hint anchor={active.anchor}>{active.text}</Hint>
}
