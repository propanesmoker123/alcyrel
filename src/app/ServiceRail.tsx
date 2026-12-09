import appIcon from '../assets/app-icon.png'
import { useScSession } from '../sc/session'
import { useSpotifySession } from '../spotify/session'
import { useSpotifyBrowserAccount } from '../spotify/SpotifyBrowserAccount'
import { useYtSession } from '../youtube/session'
import { ServiceLogo } from '../components/ServiceLogo'
import { routeSection, useRouter } from './router'
import { SERVICES, useService } from './service'
import { useSession } from './session'
import s from './ServiceRail.module.css'

/** The column of services at the window's left edge (like servers in Discord). */
export function ServiceRail() {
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
      <div className={s.drag} data-tauri-drag-region />
      <div className={s.list} role="tablist" aria-orientation="vertical" aria-label="Сервисы">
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
              title={title}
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
          title="Alcyrel — недавние и альбомы"
          className={s.service}
          data-mine="true"
          data-on={mine || undefined}
          style={{ ['--ring' as string]: '#a855f7' }}
          onClick={() => push({ name: 'recent' })}
        >
          <img className={s.mine} src={appIcon} alt="" />
        </button>
      </div>
      <div className={s.rest} data-tauri-drag-region />
    </nav>
  )
}
