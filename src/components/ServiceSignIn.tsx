import type { ReactNode } from 'react'
import { ServiceLogo } from './ServiceLogo'
import s from './ServiceSignIn.module.css'

const titles = { vk: 'VK Музыка', sc: 'SoundCloud', spotify: 'Spotify', youtube: 'YouTube' } as const

export function ServiceSignIn({ service, children }: { service: keyof typeof titles; children: ReactNode }) {
  return (
    <div className={s.signIn} data-service={service}>
      <div className={s.icon} aria-hidden="true">
        <ServiceLogo id={service} size={112} tone="dark" shape="circle" />
      </div>
      <h1 className={s.title}>{titles[service]}</h1>
      <div className={s.controls}>{children}</div>
    </div>
  )
}
