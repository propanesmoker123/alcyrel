import { useEffect, type RefObject } from 'react'

/** Leave title-bar dragging to Tauri and keep clicks on its navigation buttons actionable. */
export function usePanelDismiss(
  box: RefObject<HTMLElement | null>,
  open: boolean,
  dismiss: (restoreFocus: boolean) => void,
) {
  useEffect(() => {
    if (!open) return
    const outside = (e: PointerEvent) => {
      if (e.button === 0 && e.target instanceof HTMLElement && e.target.matches('[data-tauri-drag-region]:not([data-tauri-drag-region="false"])')) return
      if (!box.current?.contains(e.target as Node)) dismiss(false)
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return
      e.preventDefault()
      e.stopImmediatePropagation()
      dismiss(true)
    }
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('keydown', escape, true)
    return () => {
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('keydown', escape, true)
    }
  }, [box, open, dismiss])
}
