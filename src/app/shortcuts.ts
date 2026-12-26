import { useEqualizer } from '../player/equalizer'
import { usePlayer } from '../player/store'
import { toggleLibrary } from './library'
import { useRouter } from './router'
import { useSheet } from './sheetStore'
import { useUi } from './ui'
import { runCommand } from '../player/commands'
import type { PlayerCommand } from '../lib/events'
import { isFindKey } from '../lib/panelFind'
import { handleGlobalContextMenu } from './defaultContextMenu'

const command = (cmd: PlayerCommand) => runCommand(cmd, { toggleLike: () => { void toggleLibrary(usePlayer.getState().current) }, showWindow() {} })

const isTyping = (t: EventTarget | null) => {
  const el = t instanceof Element ? t : t instanceof Node ? t.parentElement : null
  if (!el) return false
  if (el instanceof HTMLElement && el.isContentEditable) return true
  return Boolean(el.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]'))
}

const isNowPlayingEl = (el: Element | null) =>
  Boolean(el && typeof (el as Element).hasAttribute === 'function' && el.hasAttribute('data-now-playing'))

const hasObstructingModal = () => {
  if (typeof document === 'undefined') return false
  if (typeof document.querySelectorAll === 'function') {
    return Array.from(document.querySelectorAll('[aria-modal="true"]')).some(
      (el) => !isNowPlayingEl(el) && !(el instanceof HTMLElement && el.inert),
    )
  }
  const found = document.querySelector?.('[aria-modal="true"]') ?? null
  return Boolean(found && !isNowPlayingEl(found))
}

const insideObstructingDialog = (el: Element | null) => {
  const dlg = el?.closest('[role="dialog"], [aria-modal="true"]') ?? null
  return Boolean(dlg && !isNowPlayingEl(dlg))
}

/** True when focus sits on an interactive widget (button, switch, tab, slider) or inside an open modal/menu. */
export const shouldIgnorePlaybackShortcut = (t: EventTarget | null) => {
  const el = t instanceof Element ? t : t instanceof Node ? t.parentElement : null
  if (!el) return false
  if (insideObstructingDialog(el) || el.closest('[role="menu"], [role="listbox"]')) return true
  return Boolean(
    el.closest(
      'button, a[href], summary, [role="button"], [role="switch"], [role="tab"], [role="checkbox"], [role="radio"], [role="slider"], [role="menuitem"]',
    ),
  )
}

/** Handle an in-window keydown event; returns true if a shortcut consumed it. */
export function handleShortcutKeydown(e: KeyboardEvent): void {
  if (e.defaultPrevented) return
  if (e.key === 'F11') {
    e.preventDefault()
    void useUi.getState().toggleFullscreen()
    return
  }
  const ctrl = e.ctrlKey || e.metaKey
  const hasOpenModal = hasObstructingModal()
  if (ctrl && !e.altKey && isFindKey(e)) {
    e.preventDefault()
    if (e.shiftKey) return
    if (useSheet.getState().sheet || hasOpenModal) return
    if (useUi.getState().nowPlaying) return
    document.getElementById('global-search')?.focus()
    return
  }
  if (ctrl && e.code === 'Comma') {
    if (useSheet.getState().sheet || hasOpenModal) return
    e.preventDefault()
    if (useUi.getState().nowPlaying) useUi.getState().closeNowPlaying?.()
    useRouter.getState().push({ name: 'settings' })
    return
  }
  if (isTyping(e.target)) return
  const targetEl = e.target instanceof Element ? e.target : null
  const inModal = hasOpenModal || insideObstructingDialog(targetEl)
  if (inModal) return
  if (e.altKey && e.key === 'ArrowLeft') {
    e.preventDefault()
    return useRouter.getState().back()
  }
  if (e.altKey && e.key === 'ArrowRight') {
    e.preventDefault()
    return useRouter.getState().forward()
  }
  const ignoreInteractive = shouldIgnorePlaybackShortcut(e.target)
  if (e.code === 'Space' && !ctrl && !e.altKey) {
    if (ignoreInteractive) return
    e.preventDefault()
    command({ type: 'toggle' })
    return
  }
  if (!ctrl && !e.altKey && !e.shiftKey) {
    if (e.code === 'KeyE') {
      if (ignoreInteractive) return
      e.preventDefault()
      useEqualizer.getState().togglePopover(null)
      return
    }
    if (e.code === 'KeyM') {
      if (ignoreInteractive) return
      e.preventDefault()
      command({ type: 'toggleMute' })
      return
    }
    if (e.code === 'KeyS') {
      if (ignoreInteractive) return
      e.preventDefault()
      command({ type: 'toggleShuffle' })
      return
    }
    if (e.code === 'KeyR') {
      if (ignoreInteractive) return
      e.preventDefault()
      command({ type: 'cycleRepeat' })
      return
    }
    if (e.code === 'KeyL') {
      if (ignoreInteractive || !usePlayer.getState().current) return
      e.preventDefault()
      useUi.getState().toggleNowPlaying?.('lyrics')
      return
    }
    if (e.code === 'KeyQ') {
      if (ignoreInteractive || !usePlayer.getState().current) return
      e.preventDefault()
      useUi.getState().toggleNowPlaying?.('queue')
      return
    }
  }
  if (ctrl && e.code === 'KeyL') {
    e.preventDefault()
    command({ type: 'toggleLike' })
    return
  }
  switch (e.key) {
    case 'ArrowRight':
      if (!ctrl && ignoreInteractive) return
      e.preventDefault()
      return command(ctrl ? { type: 'next' } : { type: 'seekBy', value: 5 })
    case 'ArrowLeft':
      if (!ctrl && ignoreInteractive) return
      e.preventDefault()
      return command(ctrl ? { type: 'prev' } : { type: 'seekBy', value: -5 })
    case 'ArrowUp':
      if (ctrl) {
        e.preventDefault()
        command({ type: 'volumeBy', value: 0.05 })
      }
      return
    case 'ArrowDown':
      if (ctrl) {
        e.preventDefault()
        command({ type: 'volumeBy', value: -0.05 })
      }
      return
  }
}

/** In-window keyboard shortcuts (global ones are registered separately). */
export function installShortcuts() {
  // Mouse clicks leave Space available for pause. Keyboard activation keeps focus.
  window.addEventListener('click', (e) => {
    const target = e.target instanceof Element ? e.target.closest('[data-transport] button') : null
    if (e.detail > 0 && target instanceof HTMLElement && document.activeElement === target) target.blur()
  })
  window.addEventListener('keydown', handleShortcutKeydown)
  window.addEventListener('contextmenu', handleGlobalContextMenu)
  window.addEventListener('mouseup', (e) => {
    if (e.button === 3) useRouter.getState().back()
    if (e.button === 4) useRouter.getState().forward()
  })
}
