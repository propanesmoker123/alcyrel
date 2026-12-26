import { Headphones, X } from 'lucide-react'
import { useCallback, useRef } from 'react'
import { useUi } from '../app/ui'
import { Button, IconButton } from '../components/controls'
import { PairingProgress } from './PairingProgress'
import { usePairingTask, type PairingTask } from './pairingTask'
import { usePanelDismiss } from './usePanelDismiss'
import s from './linkFriends.module.css'

/** Stays available across player changes, including when Spotify replaces the mini player. */
export function PairingNotice() {
  const { task, inPanel, reviewOpen } = usePairingTask()
  const nowPlaying = useUi(u => u.nowPlaying)
  if (!task || (inPanel && !nowPlaying)) return null
  if (task.phase !== 'compare' && !(reviewOpen && (task.phase === 'checking' || task.phase === 'waiting'))) return null
  return <Review task={task} expanded={reviewOpen} />
}

function Review({ task, expanded }: { task: PairingTask; expanded: boolean }) {
  const box = useRef<HTMLDivElement>(null)
  const dismiss = useCallback((restoreFocus: boolean) => {
    usePairingTask.setState({ reviewOpen: false })
    if (restoreFocus) requestAnimationFrame(() => box.current?.querySelector('button')?.focus({ preventScroll: true }))
  }, [])
  const hide = () => dismiss(true)
  usePanelDismiss(box, expanded, dismiss)

  return (
    <div ref={box} className={s.notice} role={expanded ? 'dialog' : 'status'} aria-label="Подтверждение сопряжения">
      {expanded ? (
        <>
          <div className={s.reviewHeader}>
            <Headphones size={18} />
            <strong>Подтверждение сопряжения</strong>
            <IconButton size={30} label="Свернуть" onClick={hide}><X size={16} /></IconButton>
          </div>
          <PairingProgress task={task} hide={hide} />
        </>
      ) : (
        <div className={s.prompt}>
          <Headphones size={20} aria-hidden="true" />
          <div>
            <strong className="truncate">{task.friend.name}</strong>
            <span>Код готов — подтвердите сопряжение</span>
          </div>
          <Button variant="tinted" onClick={() => usePairingTask.setState({ reviewOpen: true })}>Проверить код</Button>
        </div>
      )}
    </div>
  )
}
