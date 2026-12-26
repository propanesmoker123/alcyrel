import type { QueryClient } from '@tanstack/react-query'
import { create } from 'zustand'
import { useSession } from '../app/session'
import { toast } from '../app/toast'
import { serverNow } from '../lib/serverTime'
import { getMeId } from '../vk/api'
import type { Friend } from '../vk/models'
import { verifiedFriends } from './friendAccess'
import type { Invitation } from './invitations'
import { loadLinks, saveLink } from './links'
import { startPairing, type Pairing, type PairLink } from './pairing'
import { notifyComparison } from './pairingNotification'

export type PairingTask = { me: number; friend: Friend } & (
  | { phase: 'checking' | 'saving' }
  | { phase: 'waiting'; incoming?: boolean }
  | { phase: 'compare' | 'confirmed'; digits: string }
)

/** The panel is only a view. An active handshake belongs to the signed-in account. */
export const usePairingTask = create<{ task: PairingTask | null; inPanel: boolean; reviewOpen: boolean }>(
  () => ({ task: null, inPanel: false, reviewOpen: false }),
)

interface Run { close(): void; pairing?: Pairing; dismissNotice?: () => void }
let current: Run | null = null

export function cancelPairing() {
  const active = current
  current = null
  active?.close()
  usePairingTask.setState({ task: null, inPanel: false, reviewOpen: false })
}

export function confirmPairing(task: PairingTask) {
  if (task.phase !== 'compare' || task !== usePairingTask.getState().task || !current?.pairing) return
  current.dismissNotice?.()
  current.dismissNotice = undefined
  usePairingTask.setState({ task: { ...task, phase: 'confirmed' }, reviewOpen: false })
  current.pairing.confirm()
}

export async function beginPairing(me: number, friend: Friend, client: QueryClient, invitation?: Invitation) {
  const signedIn = () => {
    const { user, phase } = useSession.getState()
    return phase === 'ready' && user?.id === me && getMeId() === me
  }
  if (current || !signedIn()) return
  const unsubscribe = useSession.subscribe(() => { if (!signedIn()) cancelPairing() })
  const run: Run = {
    close() {
      unsubscribe()
      run.dismissNotice?.()
      run.pairing?.close()
      if (typeof window !== 'undefined') window.removeEventListener('pagehide', cancelPairing)
    },
  }
  current = run
  if (typeof window !== 'undefined') window.addEventListener('pagehide', cancelPairing)
  const active = () => current === run && signedIn()
  const set = (task: PairingTask) => usePairingTask.setState({ task })
  const fail = (message: string) => {
    if (!active()) return
    cancelPairing()
    toast(message, 'error')
  }
  const save = async (link: PairLink) => {
    if (!active() || usePairingTask.getState().task?.phase !== 'confirmed') return
    set({ me, friend, phase: 'saving' })
    try {
      await saveLink(me, friend.id, link)
      await client.invalidateQueries({ queryKey: ['together-links', me] })
    } catch {
      return fail('Не удалось сохранить сопряжение с другом на этом устройстве.')
    }
    if (!active()) return
    cancelPairing()
    toast(`Связано с ${friend.name} — можно слушать вместе без кода`, 'added')
  }

  usePairingTask.setState({ task: { me, friend, phase: 'checking' }, reviewOpen: !!invitation })
  try {
    const friends = await verifiedFriends(me)
    if (!active()) return
    if (!friends.some(f => f.id === friend.id)) {
      void client.invalidateQueries({ queryKey: ['friends', me] })
      return fail('Этого пользователя больше нет в списке друзей VK.')
    }
    if (invitation) {
      const links = await loadLinks(me)
      if (!active()) return
      if (links.has(friend.id)) {
        return fail('Устройства уже связаны. Если друг переустановил Alcyrel, отвяжите старую связь и свяжитесь заново.')
      }
      if (serverNow() >= invitation.until) return fail('Срок приглашения истёк. Попросите друга отправить новое.')
    }
    set({ me, friend, phase: 'waiting', incoming: !!invitation })
    run.pairing = startPairing(me, friend.id, {
      onCompare(digits) {
        if (!active() || usePairingTask.getState().task?.phase !== 'waiting') return
        const comparison: PairingTask = { me, friend, phase: 'compare', digits }
        set(comparison)
        run.dismissNotice = notifyComparison(() => {
          if (!active() || usePairingTask.getState().task !== comparison) return false
          usePairingTask.setState({ reviewOpen: true })
          return true
        })
      },
      onLinked(link) { void save(link) },
      onError() { fail('Не удалось завершить сопряжение. Отправьте приглашение ещё раз.') },
    }, invitation)
  } catch {
    fail('Не удалось проверить дружбу в VK. Проверьте подключение.')
  }
}
