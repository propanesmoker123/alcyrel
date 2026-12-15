import { Search } from 'lucide-react'
import { useState } from 'react'
import { EmptyState } from './cards'
import { PageHeader } from './PageHeader'
import s from './SearchResults.module.css'

export function SearchHeader({ service, term }: { service: string; term: string }) {
  return <PageHeader title={term || 'Поиск'} subtitle={service} />
}

export function SearchPrompt({ text, short = false }: { text: string; short?: boolean }) {
  return (
    <EmptyState
      icon={<Search size={24} />}
      title={short ? 'Введите хотя бы два символа' : 'Что послушаем?'}
      text={text}
      action={
        <button type="button" className={s.shortcut} onClick={() => document.getElementById('global-search')?.focus()}>
          Перейти к поиску <kbd>Ctrl + F</kbd>
        </button>
      }
    />
  )
}

/** Client-side facets for results already loaded. Never keep a selection
 * from a different query, or hide the page while a group is still loading. */
export function useResultScope<T extends string>(term: string, groups: [T, string, number][]) {
  const [choice, setChoice] = useState<{ term: string; id: T } | null>(null)
  const available = groups.filter(([, , count]) => count > 0)
  const active = available.length > 1 && choice?.term === term && available.some(([id]) => id === choice.id) ? choice.id : null
  const buttons = available.length > 1 && (
    <div className={s.scopes} role="group" aria-label="Показывать результаты">
      <button type="button" aria-pressed={!active} onClick={() => setChoice(null)}>Все</button>
      {available.map(([id, title, count]) => (
        <button type="button" key={id} aria-pressed={active === id} onClick={() => setChoice({ term, id })}>
          {title} <span>{count.toLocaleString('ru-RU')}</span>
        </button>
      ))}
    </div>
  )
  return { buttons, includes: (id: T) => !active || active === id }
}
