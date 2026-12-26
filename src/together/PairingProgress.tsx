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
  const safetyCode = phase === 'compare' || phase === 'confirmed' ? task.digits.slice(0, 4) : ''
  return (
    <>
      <div className={s.detail}>
        <div className={s.identity}><Avatar friend={friend} /><span>{friend.name}</span></div>
        {phase === 'waiting' && (
          <p>{task.incoming
            ? 'Подключаемся к другу… Через пару секунд появится 4-значный код защиты.'
            : 'Приглашение отправлено. Когда друг нажмёт «Принять» в Alcyrel, у вас обоих появится 4-значный код защиты.'}</p>
        )}
        {(phase === 'compare' || phase === 'confirmed') && (
          <>
            <div className={s.digitsBox}>
              <span className={s.digitsLabel}>Код защиты от подмены</span>
              <output className={s.digits}>{safetyCode}</output>
            </div>
            {phase === 'compare' && (
              <p>Убедитесь, что у друга на экране те же 4 цифры — это защита от подмены, их никуда вводить не нужно.</p>
            )}
          </>
        )}
        {phase !== 'compare' && (
          <div className={s.status} role="status">
            <Spinner size={15} />
            {phase === 'checking'
              ? 'Проверяем дружбу в VK…'
              : phase === 'waiting'
                ? (task.incoming ? 'Подключаемся к другу…' : 'Ждём ответа друга…')
                : phase === 'confirmed'
                  ? 'Ждём, пока друг нажмёт «Подтвердить»…'
                  : 'Сохраняем…'}
          </div>
        )}
      </div>
      <div className={s.buttons}>
        <Button autoFocus disabled={phase === 'saving'} onClick={cancelPairing}>Отмена</Button>
        {phase === 'compare'
          ? <Button variant="primary" onClick={() => confirmPairing(task)}>Подтвердить</Button>
          : <Button variant="tinted" onClick={hide}>Ждать в фоне</Button>}
      </div>
    </>
  )
}
