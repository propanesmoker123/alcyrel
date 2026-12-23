import type { KeyboardEvent } from 'react'
import appIcon from '../assets/app-icon.png'
import { useScSession } from '../sc/session'
import { useSpotifySession } from '../spotify/session'
import { useSpotifyBrowserAccount } from '../spotify/SpotifyBrowserAccount'
import { useYtSession } from '../youtube/session'
import { ServiceLogo } from '../components/ServiceLogo'
import { routeSection, useRouter } from './router'
import { SERVICES, useService } from './service'
import { useSession } from './session'
import { useUi } from './ui'
import s from './ServiceRail.module.css'

/** Use manual activation: exploring the rail shouldn't open a login or load another catalog. */
function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (event.metaKey || event.altKey || event.ctrlKey) return
  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
  const index = tabs.indexOf(event.target as HTMLButtonElement)
  if (index === -1) return
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
    : event.key === 'ArrowDown' ? (index + 1) % tabs.length
    : event.key === 'ArrowUp' ? (index + tabs.length - 1) % tabs.length : -1
  if (next < 0) return
  event.preventDefault()
  event.stopPropagation()
  tabs[next].focus()
}

/** The column of services at the window's left edge (like servers in Discord). */
export function ServiceRail() {
  const fullscreen = useUi(u => u.fullscreen)
  const current = useService((x) => x.current)
  const select = useService((x) => x.select)
  const vkPhase = useSession((x) => x.phase)
  const scPhase = useScSession((x) => x.phase)
  const spPhase = useSpotifySession((x) => x.phase)
  const spBrowserConnected = useSpotifyBrowserAccount((x) => !!x.status?.user)
  const ytPhase = useYtSession((x) => x.phase)
  const section = useRouter((r) => routeSection(r.route))
  const push = useRouter((r) => r.push)
  const mine = section === 'mine'
  return (
    <nav className={s.rail} aria-label="Сервисы">
      <div className={s.drag} data-tauri-drag-region={fullscreen ? undefined : true} />
      <div className={s.list} role="tablist" onKeyDown={moveFocus} aria-orientation="vertical" aria-label="Сервисы">
        {SERVICES.map((info) => {
          const on = !mine && info.id === current
          const out =
            (info.id === 'vk' && vkPhase === 'none') ||
            (info.id === 'sc' && scPhase === 'signed-out') ||
            (info.id === 'spotify' && spPhase === 'signed-out' && !spBrowserConnected) ||
            (info.id === 'youtube' && ytPhase === 'signed-out')
          const title = out ? `${info.name} — войти` : info.name
          return (
            <button
              key={info.id}
              type="button"
              role="tab"
              aria-selected={on}
              aria-label={title}
              tabIndex={on ? 0 : -1}
              data-tip={title}
              className={s.service}
              data-on={on || undefined}
              data-out={out || undefined}
              style={{ ['--ring' as string]: info.color }}
              onClick={() => select(info.id)}
            >
              <ServiceLogo id={info.id} size={40} tone="dark" />
            </button>
          )
        })}
        {/* Alcyrel's own albums under the services */}
        <div className={s.divider} aria-hidden="true" />
        <button
          type="button"
          role="tab"
          aria-selected={mine}
          aria-label="Alcyrel — поиск, недавние, плейлисты и статистика"
          tabIndex={mine ? 0 : -1}
          data-tip="Alcyrel — поиск, недавние, плейлисты и статистика"
          className={s.service}
          data-mine="true"
          data-on={mine || undefined}
          style={{ ['--ring' as string]: '#a855f7' }}
          onClick={() => push({ name: 'recent' })}
        >
          <img className={s.mine} src={appIcon} alt="" />
        </button>
      </div>
      <div className={s.rest} data-tauri-drag-region={fullscreen ? undefined : true} />
    </nav>
  )
}
