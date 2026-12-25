import { useQuery } from '@tanstack/react-query'
import { ChevronRight, Headphones, UserRoundPlus } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useFriends } from '../app/friends'
import { useSession } from '../app/session'
import { Button, Switch } from '../components/controls'
import { friendsTransport } from './friendAccess'
import { watchFriends, type FriendRoom } from './friendRooms'
import { loadLinks } from './links'
import type { PairLink } from './pairing'
import { joinSession, leaveSession, startHosting, useTogether } from './session'
import s from './together.module.css'

export const useVkAccount = () => useSession(state => state.phase === 'ready' ? state.user?.id ?? 0 : 0)

function useLinks(me: number) {
  return useQuery({
    queryKey: ['together-links', me],
    queryFn: () => loadLinks(me),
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
                {track ? (info.playing ? track : 'Пауза · ' + track) : 'Ждём трек VK'}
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

export function FriendAccess({ me, hosting, manage }: { me: number; hosting: boolean; manage(): void }) {
  const links = useLinks(me)
  const count = links.data?.size ?? 0
  return (
    <>
      <div className={s.room} data-hosting={hosting || undefined}>
        <label className={s.access}>
          <span>
            <span className={s.heading}>Доступ для друзей VK</span>
            <span className={s.hint}>{hosting
              ? 'Друзья видят ваш трек в Alcyrel и могут войти без кода.'
              : count ? 'Только подтверждённые друзья увидят трек и смогут войти без кода.'
                : 'Сначала подтвердите друг друга в Alcyrel. Это нужно сделать один раз.'}</span>
          </span>
          <Switch label="Доступ для друзей VK" checked={hosting} disabled={!hosting && !count}
            onChange={value => { if (value) void startHosting(friendsTransport(me)); else leaveSession() }} />
        </label>
        {!hosting && (
          <button type="button" className={s.manage} onClick={manage}>
            <UserRoundPlus size={16} />
            {count ? 'Подтверждённые друзья · ' + count : 'Выбрать друга'}
            <ChevronRight size={16} />
          </button>
        )}
        {links.isError && <p role="alert" className={s.warning}>Не удалось прочитать список подтверждений.</p>}
      </div>
      {!hosting && links.data && count > 0 && <LiveFriends me={me} links={links.data} />}
    </>
  )
}
