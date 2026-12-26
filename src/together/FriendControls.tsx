import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronRight, Headphones, Unlink, UserRoundPlus } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useFriends } from '../app/friends'
import { useSession } from '../app/session'
import { toast } from '../app/toast'
import { Button } from '../components/controls'
import { getMeId } from '../vk/api'
import type { Friend } from '../vk/models'
import { friendsTransport } from './friendAccess'
import { watchFriends, type FriendRoom } from './friendRooms'
import { Avatar } from './LinkFriends'
import { forgetLink, loadLinks } from './links'
import type { PairLink } from './pairing'
import { joinSession, useTogether } from './session'
import s from './together.module.css'

export const useVkAccount = () => useSession(state => state.phase === 'ready' ? state.user?.id ?? 0 : 0)

export function useLinks(me: number) {
  return useQuery({
    queryKey: ['together-links', me],
    queryFn: () => loadLinks(me),
    enabled: me > 0,
    gcTime: 0,
    retry: false,
  })
}

function LiveFriends({ me, links, only }: { me: number; links: Map<number, PairLink>; only?: number }) {
  const { data: friends } = useFriends()
  const eligible = useMemo(() => {
    const ids = new Set(friends?.map(f => f.id))
    return new Map([...links].filter(([id]) => (!only || id === only) && ids.has(id)))
  }, [links, friends, only])
  const [rooms, setRooms] = useState(new Map<number, FriendRoom>())
  useEffect(() => {
    setRooms(new Map())
    if (eligible.size && !useTogether.getState().role) return watchFriends(eligible, setRooms)
  }, [eligible])
  const live = friends?.filter(f => eligible.has(f.id) && rooms.has(f.id))
  if (!live?.length) return null
  return (
    <section className={s.liveFriends} aria-label="Друзья слушают">
      <h4 className={s.sectionTitle}><Headphones size={16} /> Друзья слушают</h4>
      {live.map(friend => {
        const info = rooms.get(friend.id)!
        const track = [info.title, info.artist].filter(Boolean).join(' — ')
        return (
          <div className={s.friendRow} key={friend.id}>
            <div className={s.friendInfo}>
              <span className="truncate">{friend.name}</span>
              <span className={s.track} data-tip={track || undefined}>
                {track ? (info.playing ? track : 'Пауза · ' + track) : 'Трек не выбран'}
              </span>
            </div>
            <Button variant="tinted" disabled={info.full}
              aria-label={info.full ? 'Комната заполнена' : 'Подключиться · ' + friend.name}
              onClick={() => void joinSession(friendsTransport(me, { friend: friend.id, room: info.room }))}>
              {info.full ? 'Нет мест' : 'Подключиться'}
            </Button>
          </div>
        )
      })}
    </section>
  )
}

function AvailableRooms({ me, only }: { me: number; only?: number }) {
  const { data } = useLinks(me)
  return data?.size ? <LiveFriends me={me} links={data} only={only} /> : null
}

/** Entry point on the VK friends page and individual profiles. */
export function FriendStreams({ only }: { only?: number }) {
  const me = useVkAccount()
  const role = useTogether(t => t.role)
  return me && !role ? <AvailableRooms key={me} me={me} only={only} /> : null
}

/** Live VK friends currently hosting — rendered inside the main Together panel. */
export function LiveFriendsSection({ me }: { me: number }) {
  return <AvailableRooms me={me} />
}

const INLINE_LIMIT = 4

/** Explicit management of paired VK friends with 1-click inline unlinking right in the panel. */
export function LinkedFriendsSection({ me, manage }: { me: number; manage(): void }) {
  const client = useQueryClient()
  const links = useLinks(me)
  const friends = useFriends()
  const [confirmId, setConfirmId] = useState<number | null>(null)
  const [busyId, setBusyId] = useState<number | null>(null)

  const known = useMemo(() => new Map(friends.data?.map(f => [f.id, f])), [friends.data])
  const linked: Friend[] = useMemo(
    () => [...(links.data?.keys() ?? [])].map(id => known.get(id) ?? { id, name: `VK · id${id}`, canSeeAudio: false }),
    [links.data, known],
  )
  const count = linked.length

  const unlink = async (friend: Friend) => {
    if (getMeId() !== me || busyId !== null) return
    setBusyId(friend.id)
    try {
      await forgetLink(me, friend.id)
      await client.invalidateQueries({ queryKey: ['together-links', me] })
      if (getMeId() === me) {
        setConfirmId(null)
        toast('Сопряжение удалено', 'removed')
      }
    } catch {
      if (getMeId() === me) toast('Не удалось отвязать друга. Повторите попытку.', 'error')
    } finally {
      setBusyId(null)
    }
  }

  return (
    <section className={s.linkedSection} aria-label="Связанные друзья">
      <div className={s.linkedHead}>
        <h4 className={s.sectionTitle}>
          Связанные друзья
          {count > 0 && <span className={s.badge}>{count}</span>}
        </h4>
        <button type="button" className={s.addFriendBtn} onClick={manage}>
          <UserRoundPlus size={14} /> Добавить
        </button>
      </div>
      {links.isError && <p role="alert" className={s.warning}>Не удалось прочитать список связанных друзей.</p>}
      {!links.isError && count === 0 && (
        <p className={s.hint}>
          Свяжите друга VK один раз — и подключайтесь к его комнате без кода.
        </p>
      )}
      {!links.isError && count > 0 && (
        <ul className={s.linkedList}>
          {linked.slice(0, INLINE_LIMIT).map(friend => {
            const confirming = confirmId === friend.id
            const busy = busyId === friend.id
            return (
              <li key={friend.id} className={s.linkedRow}>
                <Avatar friend={friend} />
                <span className="truncate">{friend.name}</span>
                {confirming ? (
                  <div className={s.confirmGroup}>
                    <button type="button" className={s.inlineCancel} disabled={busy} onClick={() => setConfirmId(null)}>
                      Отмена
                    </button>
                    <button type="button" className={s.inlineDanger} disabled={busy} onClick={() => void unlink(friend)}>
                      Отвязать
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className={s.unlinkBtn}
                    aria-label={'Отвязать · ' + friend.name}
                    onClick={() => setConfirmId(friend.id)}
                  >
                    <Unlink size={13} /> Отвязать
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {count > INLINE_LIMIT && (
        <button type="button" className={s.manage} onClick={manage}>
          Показать всех ({count})
          <ChevronRight size={15} />
        </button>
      )}
    </section>
  )
}
