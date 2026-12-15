import { useEffect, useRef } from 'react'

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"], [contenteditable=""]'

function focusableInside(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.closest('[aria-hidden="true"], [inert], [hidden]') && el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible',
  )
}

export function cycleDialogFocus(root: HTMLElement, event: KeyboardEvent) {
  if (event.key !== 'Tab' || event.defaultPrevented) return
  const nodes = focusableInside(root)
  const active = document.activeElement
  const first = nodes[0]
  const last = nodes[nodes.length - 1]
  if (active === root || !root.contains(active) || active === (event.shiftKey ? first : last) || !first) {
    event.preventDefault()
    const target = event.shiftKey ? last : first
    ;(target ?? root).focus()
  }
}

export function useModalFocus(open: boolean, close: () => void, seq = 0) {
  const layerRef = useRef<HTMLDivElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const prevFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!open) return
    if (!prevFocusRef.current && document.activeElement instanceof HTMLElement) {
      prevFocusRef.current = document.activeElement
    }

    const parent = layerRef.current?.parentElement
    const madeInert: HTMLElement[] = []
    if (parent) {
      for (const child of Array.from(parent.children)) {
        if (child !== layerRef.current && child instanceof HTMLElement && !child.inert) {
          child.inert = true
          madeInert.push(child)
        }
      }
    }

    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        close()
        return
      }
      if (dialogRef.current) cycleDialogFocus(dialogRef.current, e)
    }

    const focusInitial = () => {
      const dlg = dialogRef.current
      if (!dlg) return
      if (document.activeElement && dlg.contains(document.activeElement)) return
      const first = focusableInside(dlg)[0]
      ;(first ?? dlg).focus()
    }
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(focusInitial) : 0
    if (!raf) focusInitial()

    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
      for (const el of madeInert) el.inert = false
    }
  }, [open, seq, close])

  useEffect(() => {
    if (open) return
    const prev = prevFocusRef.current
    prevFocusRef.current = null
    if (prev && prev.isConnected) prev.focus({ preventScroll: true })
  }, [open])

  return { layerRef, dialogRef }
}
