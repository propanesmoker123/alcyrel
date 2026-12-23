import { useEffect, type ReactNode } from 'react'
import { useChrome } from '../app/chrome'
import s from './PageHeader.module.css'

/** Navigation already identifies root pages. Keep the heading for assistive
 * technology and for the titlebar, without spending a second row on it. */
export function PageHeader({ title, subtitle, actions, navigation }: {
  title: string; subtitle?: ReactNode; actions?: ReactNode; navigation?: boolean
}) {
  const setTitle = useChrome((c) => c.setTitle)
  useEffect(() => setTitle(title), [title, setTitle])
  return (
    <div className={s.header} data-empty={navigation && !subtitle && !actions || undefined}>
      <h1 className={navigation ? s.hidden : s.title} data-tip={title}>{title}</h1>
      {subtitle && <p className={s.subtitle}>{subtitle}</p>}
      {actions && <div className={s.headerActions}>{actions}</div>}
    </div>
  )
}
