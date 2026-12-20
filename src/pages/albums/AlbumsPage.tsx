import { Disc3, Plus, TicketPlus } from 'lucide-react'
import { useRouter } from '../../app/router'
import { useSheet } from '../../app/sheetStore'
import { albumArt, liveEntries } from '../../albums/model'
import { useAlbums } from '../../albums/store'
import { Artwork } from '../../components/Artwork'
import { ActionButton } from '../../components/controls'
import c from '../../components/cards.module.css'
import { PageHeader } from '../../components/PageHeader'
import { pluralRu } from '../../lib/format'
import a from './albums.module.css'

/** «Альбомы»: Alcyrel's own albums, any service's tracks inside. */
export function AlbumsPage() {
  const list = useAlbums((x) => x.list)
  const docs = useAlbums((x) => x.docs)
  const push = useRouter((r) => r.push)
  const albums = list.filter((e) => !e.removedAt && docs[e.id] && !docs[e.id].meta.deletedAt)
  const open = useSheet.getState().open
  return (
    <>
      <PageHeader navigation
        title="Альбомы"
        actions={
          <>
            <ActionButton label="Добавить альбом по коду" aria-haspopup="dialog" onClick={() => open({ kind: 'album-join' })}>
              <TicketPlus size={18} aria-hidden />
            </ActionButton>
            <ActionButton primary label="Новый альбом" aria-haspopup="dialog" onClick={() => open({ kind: 'album-create' })}>
              <Plus size={19} strokeWidth={2.25} aria-hidden />
            </ActionButton>
          </>
        }
      />
      {albums.length === 0 ? (
        <button type="button" className={a.emptyCreate} aria-haspopup="dialog" onClick={() => open({ kind: 'album-create' })}>
          <span aria-hidden><Disc3 size={30} strokeWidth={1.7} /><Plus size={16} strokeWidth={2.25} /></span>
          Создать первый альбом
        </button>
      ) : (
        <div className={a.grid}>
          {albums.map((e) => {
            const doc = docs[e.id]
            const live = liveEntries(doc)
            const name = doc.meta.name || e.name
            return (
              <div key={e.id} className={c.card}>
                <button type="button" className={c.cover} onClick={() => push({ name: 'album', id: e.id })} aria-label={name}>
                  <Artwork {...albumArt(doc)} size="100%" radius={12} seed={name} style={{ aspectRatio: '1', height: 'auto' }} />
                </button>
                <button type="button" className={c.cardTitle} onClick={() => push({ name: 'album', id: e.id })}>
                  {name}
                </button>
                <div className={`${c.cardSub} truncate`}>
                  {[e.shared ? 'Общий' : null, `${live.length} ${pluralRu(live.length, 'трек', 'трека', 'треков')}`].filter(Boolean).join(' · ')}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </>
  )
}
