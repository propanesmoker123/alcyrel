import { journal } from '../lib/journal'
import { isTauri } from '../lib/tauri'
import { INVITE_MS } from './invitations'
import { COMPARE_MS } from './pairing'

/** Each banner owns a private, one-shot click channel. No name or digits leave the webview. */
export function notifyComparison(openReview: () => boolean, invitationMs?: number) {
  if (!isTauri()) return
  const expiresAt = Date.now() + (invitationMs === undefined ? COMPARE_MS : Math.min(INVITE_MS, invitationMs))
  let closed = false
  let remove: (() => void) | undefined
  const dismiss = () => {
    if (closed) return
    closed = true
    remove?.()
  }
  void import('@tauri-apps/api/core').then(async ({ Channel, invoke }) => {
    if (closed || Date.now() >= expiresAt) return
    const onClick = new Channel<void>(() => {
      if (closed || Date.now() >= expiresAt || !openReview()) return
      dismiss()
      void invoke('tray_show_main').catch(() => journal('together', 'Could not restore the player'))
    })
    const id = await invoke<string | null>('show_pairing_notification', {
      onClick, expiresAt, ...(invitationMs === undefined ? {} : { invitation: true }),
    })
    if (!id) return
    remove = () => { void invoke('clear_pairing_notification', { id }).catch(() => {}) }
    if (closed) remove()
  }).catch(() => journal('together', 'Windows notification unavailable'))
  return dismiss
}
