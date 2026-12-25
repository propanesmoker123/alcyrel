import { useLayoutEffect } from 'react'
import { Button, Spinner } from '../components/controls'
import { Avatar } from './LinkFriends'
import { cancelPairing, confirmPairing, usePairingTask, type PairingTask } from './pairingTask'
import s from './linkFriends.module.css'

export function PairingProgress({ task, hide, inPanel = false }: {
  task: PairingTask
  hide(): void
  inPanel?: boolean
}) {
  useLayoutEffect(() => {
    if (!inPanel) return
    usePairingTask.setState({ inPanel: true, reviewOpen: false })
    return () => usePairingTask.setState({ inPanel: false, reviewOpen: false })
  }, [inPanel])
  const { phase, friend } = task
  return (
    <>
      <div className={s.detail}>
        <div className={s.identity}><Avatar friend={friend} /><span>{friend.name}</span></div>
        {phase === 'waiting' && <p>{task.incoming
          ? 'Подключаемся к другу. Через несколько секунд у вас обоих появятся цифры.'
          : 'У друга есть 5 минут, чтобы открыть приглашение в Alcyrel. Можно свернуть плеер в трей. Если уведомления нет, друг может выбрать вас вручную.'}</p>}
        {(phase === 'compare' || phase === 'confirmed') && (
          <>
            <output className={s.digits}>{task.digits.slice(0, 3)} {task.digits.slice(3)}</output>
            {phase === 'compare' && <p>Сверьте все шесть цифр по звонку или в личном чате. Подтвердите совпадение на обоих устройствах в течение 2 минут. Если цифры разные, нажмите «Отмена».</p>}
          </>
        )}
        {phase !== 'compare' && (
          <div className={s.status} role="status"><Spinner size={15} />
            {phase === 'checking' ? 'Проверяем дружбу в VK…' : phase === 'waiting' ? 'Ждём друга…'
              : phase === 'confirmed' ? 'Ждём подтверждения друга…' : 'Сохраняем…'}
          </div>
        )}
      </div>
      <div className={s.buttons}>
        <Button autoFocus disabled={phase === 'saving'} onClick={cancelPairing}>Отмена</Button>
        {phase === 'compare'
          ? <Button variant="primary" onClick={() => confirmPairing(task)}>Цифры совпадают</Button>
          : <Button variant="tinted" onClick={hide}>Ждать в фоне</Button>}
      </div>
    </>
  )
}
