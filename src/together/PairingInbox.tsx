import { useQueryClient } from '@tanstack/react-query'
import { X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useSession } from '../app/session'
import { Button, IconButton } from '../components/controls'
import { serverNow } from '../lib/serverTime'
import { useSettings } from '../lib/settings'
import { isTauri } from '../lib/tauri'
import { verifiedFriends } from './friendAccess'
import { listenInvitations, type Incoming } from './invitations'
import { Avatar } from './LinkFriends'
import { loadLinks } from './links'
import { notifyComparison } from './pairingNotification'
import { beginPairing, usePairingTask } from './pairingTask'
import s from './linkFriends.module.css'

type Prompt = { invite: Incoming; accept(): boolean; decline(): void }

export function PairingInbox() {
  const me = useSession(s => s.phase === 'ready' ? s.user?.id : undefined)
  const enabled = useSettings(s => s.friendInvitations)
  return me && enabled && isTauri() ? <Inbox key={me} me={me} /> : null
}

function Inbox({ me }: { me: number }) {
  const client = useQueryClient()
  const [prompt, setPrompt] = useState<Prompt | null>(null)
  const busy = usePairingTask(s => !!s.task)
  useEffect(() => {
    let dismissBanner: (() => void) | undefined
    const available = () => {
      const { phase, user } = useSession.getState()
      return phase === 'ready' && user?.id === me && useSettings.getState().friendInvitations && !usePairingTask.getState().task
    }
    const inbox = listenInvitations(me, async () => {
      const [friends, links] = await Promise.all([verifiedFriends(me), loadLinks(me)])
      return friends.filter(friend => !links.has(friend.id))
    }, invite => {
      dismissBanner?.()
      dismissBanner = undefined
      if (!invite) return setPrompt(null)
      if (!available()) return inbox.dismiss()
      const accept = () => {
        if (!inbox.current(invite) || !available()) return false
        inbox.dismiss()
        void beginPairing(me, invite.friend, client, invite)
        return true
      }
      const decline = () => { if (inbox.current(invite)) inbox.dismiss() }
      const reveal = () => inbox.current(invite) && available()
      setPrompt({ invite, accept, decline })
      dismissBanner = notifyComparison(reveal, invite.until - serverNow())
    })
    const stop = usePairingTask.subscribe(s => { if (s.task) inbox.dismiss() })
    const stopLinks = client.getQueryCache().subscribe(event => {
      const key = event.query.queryKey
      if (key[0] === 'together-links' && key[1] === me) inbox.refreshFriends()
    })
    window.addEventListener('pagehide', inbox.close)
    return () => {
      stop()
      stopLinks()
      window.removeEventListener('pagehide', inbox.close)
      inbox.close()
    }
  }, [client, me])

  if (!prompt || busy) return null
  const { friend } = prompt.invite
  return (
    <div role="status" aria-label="Приглашение слушать вместе" className={s.notice}>
      <div className={s.prompt}>
        <Avatar friend={friend} />
        <div>
          <strong className="truncate">{friend.name}</strong>
          <span>Хочет связаться, чтобы слушать вместе без кода</span>
        </div>
        <IconButton size={30} label="Отклонить приглашение" onClick={prompt.decline}><X size={16} /></IconButton>
      </div>
      <div className={s.buttons}>
        <Button onClick={prompt.decline}>Отклонить</Button>
        <Button variant="primary" onClick={prompt.accept}>Принять</Button>
      </div>
    </div>
  )
}
