import { ShieldCheck } from 'lucide-react'
import type { ReactNode } from 'react'
import appIcon from '../assets/app-icon.png'
import { ServiceLogo } from './ServiceLogo'
import s from './ServiceSignIn.module.css'

const titles = { vk: 'VK Музыка', sc: 'SoundCloud', spotify: 'Spotify', youtube: 'YouTube' } as const

const descriptions = {
  vk: 'Моя музыка, рекомендации и плейлисты друзей',
  sc: 'Лента артистов, лайки и персональные подборки',
  spotify: 'Любимые треки, альбомы и ваши плейлисты',
  youtube: 'Клипы, каналы и видео из «Смотреть позже»',
}

export function SignInArtwork({ service }: { service?: keyof typeof titles }) {
  return (
    <div className={s.wave} aria-hidden="true">
      {service ? (
        <div className={s.record}>
          <ServiceLogo id={service} size={72} tone="dark" shape="circle" />
        </div>
      ) : (
        <img className={s.mark} src={appIcon} width={56} height={56} alt="" />
      )}
    </div>
  )
}

export function ServiceSignIn({ service, children }: { service: keyof typeof titles; children: ReactNode }) {
  return (
    <div className={`${s.surface} ${s.signIn}`} data-service={service}>
      <SignInArtwork service={service} />
      <h1 className={s.title}>{titles[service]}</h1>
      <p className={s.description}>{descriptions[service]}</p>
      <div className={s.controls}>{children}</div>
      <p className={s.notice}>
        <ShieldCheck size={17} aria-hidden="true" />
        При входе через Chrome расширение передаёт плееру cookie выбранных площадок.
      </p>
    </div>
  )
}
