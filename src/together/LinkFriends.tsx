import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, Check, Link2, Search, Unlink } from 'lucide-react'
import { useState } from 'react'
import { friendMatches, useFriends } from '../app/friends'
import { toast } from '../app/toast'
import { ServiceImage } from '../components/Artwork'
import { Button, IconButton, Spinner } from '../components/controls'
import { getMeId } from '../vk/api'
import type { Friend } from '../vk/models'
import { beginPairing } from './pairingTask'
import { forgetLink, loadLinks } from './links'
import s from './linkFriends.module.css'

export function Avatar({ friend }: { friend: Friend }) {
  return friend.photo
    ? <ServiceImage className={s.photo} src={friend.photo} alt="" referrerPolicy="no-referrer" loading="lazy" />
    : <span className={s.photo} aria-hidden="true">{Array.from(friend.name)[0]?.toUpperCase()}</span>
}

const PAGE = 8

export function LinkFriends({ me, onBack }: { me: number; onBack(): void }) {
  const friends = useFriends()
  const client = useQueryClient()
  const queryKey = ['together-links', me] as const
  const links = useQuery({ queryKey, queryFn: () => loadLinks(me), gcTime: 0, retry: false })
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(PAGE)
  const [remove, setRemove] = useState<Friend | null>(null)
  const [saving, setSaving] = useState(false)
  const forget = async (friend: Friend) => {
    if (getMeId() !== me || saving) return
    setSaving(true)
    try {
      await forgetLink(me, friend.id)
      await client.invalidateQueries({ queryKey })
      if (getMeId() === me) {
        toast('Доступ удалён', 'removed')
        onBack()
      }
    } catch {
      if (getMeId() === me) toast('Не удалось удалить доступ. Повторите попытку.', 'error')
    } finally {
      setSaving(false)
    }
  }

  if (remove) {
    return (
      <>
        <div className={s.detail}>
          <div className={s.identity}><Avatar friend={remove} /><span>{remove.name}</span></div>
          <p>Удалить доступ к совместному прослушиванию? Чтобы снова слушать вместе без кода, вам придётся заново связать устройства.</p>
        </div>
        <div className={s.buttons}>
          <Button autoFocus disabled={saving} onClick={() => setRemove(null)}>Отмена</Button>
          <Button variant="danger" disabled={saving} onClick={() => void forget(remove)}>Удалить доступ</Button>
        </div>
      </>
    )
  }

  // Keep old links removable even after unfriending or when VK is unavailable.
  const known = new Map(friends.data?.map(f => [f.id, f]))
  const linked = [...(links.data?.keys() ?? [])].map(id => known.get(id) ?? { id, name: `VK · id${id}`, canSeeAudio: false })
  const available = [...known.values()].filter(f => f.id !== me && !links.data?.has(f.id))
  const matches = [...linked, ...available].filter(f => friendMatches(f.name, query))
  return (
    <>
      <div className={s.tools}>
        <IconButton size={34} label="Назад" onClick={onBack}><ArrowLeft size={18} /></IconButton>
        <label className={s.search}>
          <Search size={16} aria-hidden="true" />
          <input autoFocus aria-label="Найти друга" placeholder="Найти друга" value={query} onChange={e => {
            setQuery(e.target.value)
            setLimit(PAGE)
          }} />
        </label>
      </div>
      <p className={s.hint}>Выберите друга, чтобы отправить приглашение в Alcyrel. Сверить цифры нужно только один раз.</p>
      {(friends.isError || links.isError) && (
        <div className={s.status} role="alert">
          {links.isError ? 'Связи не загрузились' : 'Друзья VK не загрузились'}
          <Button onClick={() => void (links.isError ? links.refetch() : friends.refetch())}>Повторить</Button>
        </div>
      )}
      {!links.isError && (links.isPending || friends.isPending ? (
        <div className={s.status} role="status"><Spinner size={16} /> Загружаем друзей…</div>
      ) : (
        <div className={s.list}>
          {matches.length === 0 && !friends.isError && <p className={s.hint}>{query.trim() ? 'Никого не нашли' : 'Друзей пока нет'}</p>}
          {matches.slice(0, limit).map(friend => {
            const paired = links.data.has(friend.id)
            return (
              <button type="button" className={s.row} key={friend.id}
                aria-label={`${paired ? 'Удалить доступ' : 'Связать устройства'} · ${friend.name}`}
                onClick={() => {
                  if (paired) return setRemove(friend)
                  void beginPairing(me, friend, client)
                  onBack()
                }}>
                <Avatar friend={friend} />
                <span className="truncate">{friend.name}</span>
                {paired
                  ? <span className={s.paired}><Check size={14} /> Связаны <Unlink size={15} /></span>
                  : <span className={s.link}><Link2 size={16} /> Связать</span>}
              </button>
            )
          })}
          {matches.length > limit && <Button onClick={() => setLimit(limit + PAGE)}>Показать ещё</Button>}
        </div>
      ))}
    </>
  )
}
