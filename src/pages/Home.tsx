import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { RefreshCw, Sparkles } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useChrome } from '../app/chrome'
import { useRouter } from '../app/router'
import { useScroller } from '../app/scroller'
import { STRIP_SIZE, fullCardsRoute, fullListRoute, rememberBlock } from '../app/strips'
import { Button, Spinner } from '../components/controls'
import { Carousel, CardsSkeleton, EmptyState, MixHero, PlaylistCard, RecommendedCard, Section, TrackListSkeleton } from '../components/cards'
import { TrackGrid } from '../components/TrackList'
import { pickRealTrackCovers } from '../lib/covers'
import { usePlayer } from '../player/store'
import * as vk from '../vk/api'
import { describeError } from '../vk/errors'
import type { Block, Track } from '../vk/models'

export const catalogKey = () => ['catalog', vk.getMeId()] as const

/** A few covers from the recommendations, for the VK Mix card while nothing plays from it. */
function tasteCovers(blocks: Block[], history: Track[] = []): string[] {
  const tracks: Track[] = []
  for (const b of blocks) {
    if (b.kind === 'tracks') tracks.push(...b.tracks)
    else if (b.kind === 'recommended') {
      for (const item of b.items) tracks.push(...item.tracks)
    }
  }
  tracks.push(...history)
  return pickRealTrackCovers(tracks, 3)
}

/** Loads the rest of a paged catalog section once the reader scrolls near its end. */
export function useSectionRest(sectionId: string | undefined, nextFrom: string | undefined) {
  const [nearEnd, setNearEnd] = useState(false)
  const paged = !!sectionId && !!nextFrom
  const q = useInfiniteQuery({
    queryKey: ['section-rest', sectionId, nextFrom],
    queryFn: ({ pageParam }) => vk.getSection(sectionId!, pageParam),
    initialPageParam: nextFrom ?? '',
    getNextPageParam: (last) => last.nextFrom || undefined,
    enabled: paged && nearEnd,
    staleTime: 10 * 60_000,
  })
  const { hasNextPage, isFetching, isError, fetchNextPage } = q
  useEffect(() => {
    if (nearEnd && hasNextPage && !isFetching && !isError) void fetchNextPage()
  }, [nearEnd, hasNextPage, isFetching, isError, fetchNextPage])
  return {
    blocks: q.data?.pages.flatMap((p) => p.blocks) ?? [],
    more: paged && !isError && (!q.data || hasNextPage),
    loading: isFetching,
    setNearEnd,
  }
}

/** Invisible marker that reports when the page is scrolled close to it. */
export function NearEnd({ onChange, loading }: { onChange(near: boolean): void; loading: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const scroller = useScroller()
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const io = new IntersectionObserver(([e]) => onChange(e.isIntersecting), { root: scroller.current, rootMargin: '0px 0px 900px 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [scroller, onChange])
  return (
    <div ref={ref} style={{ display: 'grid', placeItems: 'center', minHeight: 48 }}>
      {loading && <Spinner size={20} />}
    </div>
  )
}

/** A short preview of a VK track block; the title opens the full list (see `fullListRoute`). */
function TracksBlock({ block }: { block: Extract<Block, { kind: 'tracks' }> }) {
  const target = fullListRoute(block, vk.getMeId())
  const open = target
    ? () => {
        if (target.name === 'section' && target.block) rememberBlock(block)
        useRouter.getState().push(target)
      }
    : undefined
  return (
    <Section title={block.title || 'Треки'} onOpen={open}>
      <TrackGrid tracks={block.tracks.slice(0, STRIP_SIZE)} />
    </Section>
  )
}

/** The title of a card strip opens all of it (see `fullCardsRoute`). */
function openCards(block: Extract<Block, { kind: 'recommended' | 'playlists' }>, title: string): (() => void) | undefined {
  const target = fullCardsRoute({ id: block.id, title, count: block.kind === 'recommended' ? block.items.length : block.playlists.length, more: block.more })
  if (!target) return undefined
  return () => {
    if (target.name === 'section' && target.block) rememberBlock(block)
    useRouter.getState().push(target)
  }
}

export function BlockView({ block }: { block: Block }) {
  if (block.kind === 'mix') return <MixHero title={block.title} />
  if (block.kind === 'recommended') {
    const title = block.title || 'Слушайте друг друга'
    return (
      <Section title={title} onOpen={openCards(block, title)}>
        <Carousel card={280}>
          {block.items.map((item) => (
            <RecommendedCard key={`${item.playlist.ownerId}_${item.playlist.id}`} item={item} />
          ))}
        </Carousel>
      </Section>
    )
  }
  if (block.kind === 'tracks') return <TracksBlock block={block} />
  const title = block.title || 'Плейлисты'
  return (
    <Section title={title} onOpen={openCards(block, title)}>
      <Carousel card={block.layout === 'large_slider' ? 216 : 176}>
        {block.playlists.map((p) => (
          <PlaylistCard key={`${p.ownerId}_${p.id}`} playlist={p} />
        ))}
      </Carousel>
    </Section>
  )
}

export function Home() {
  const setTitle = useChrome((c) => c.setTitle)
  useEffect(() => setTitle('Для вас'), [setTitle])
  const history = usePlayer((p) => p.history)
  const q = useQuery({ queryKey: catalogKey(), queryFn: vk.getCatalog, staleTime: 10 * 60_000 })
  const home = q.data?.[0]
  const rest = useSectionRest(home?.id, home?.nextFrom)
  const mixCovers = useMemo(() => tasteCovers(home?.blocks ?? [], history), [home, history])

  return (
    <>
      {q.isLoading && (
        <>
          <CardsSkeleton />
          <div style={{ height: 30 }} />
          <TrackListSkeleton rows={6} />
        </>
      )}
      {q.isError && (
        <EmptyState
          icon={<Sparkles size={26} />}
          title="Рекомендации не загрузились"
          text={describeError(q.error)}
          action={
            <Button variant="tinted" onClick={() => void q.refetch()}>
              <RefreshCw size={15} /> Повторить
            </Button>
          }
        />
      )}
      {q.data && !q.isError && !home?.blocks.length && !rest.blocks.length && !rest.more && !history.length && (
        <EmptyState
          icon={<Sparkles size={26} />}
          title="Рекомендаций пока нет"
          text="Загляните в обзор или найдите любимого исполнителя."
          action={<Button variant="tinted" onClick={() => useRouter.getState().push({ name: 'explore' })}>Открыть обзор</Button>}
        />
      )}
      {home?.blocks.map((b) => (b.kind === 'mix' ? <MixHero key={b.id} title={b.title} covers={mixCovers} /> : null))}
      {history.length > 0 && (
        <Section title="Недавно играло" onOpen={history.length > STRIP_SIZE ? () => useRouter.getState().push({ name: 'recent' }) : undefined}>
          <TrackGrid tracks={history.slice(0, STRIP_SIZE)} />
        </Section>
      )}
      {home?.blocks.filter((b) => b.kind !== 'mix').map((b) => <BlockView key={b.id} block={b} />)}
      {rest.blocks.map((b) => <BlockView key={b.id} block={b} />)}
      {rest.more && <NearEnd onChange={rest.setNearEnd} loading={rest.loading} />}
    </>
  )
}

