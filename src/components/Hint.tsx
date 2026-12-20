import { useLayoutEffect, useRef, type ReactNode } from 'react'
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
      const below = area.top < height + 16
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
