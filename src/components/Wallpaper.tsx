import { useReducedMotion } from 'motion/react'
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { useService } from '../app/service'
import { useUi } from '../app/ui'
import { artworkPalette, paletteFromSeed, parseCssRgb, toCss, type MeshPalette } from '../lib/color'
import { useSettings, type WallpaperConfig, type WallpaperPreset } from '../lib/settings'
import { wallpaperUrl } from '../lib/wallpaper'
import { useWindowVisibility } from '../lib/windowVisibility'
import { sampleBeatAt, stepBeatEnvelope } from '../lyrics/beats'
import { usePlayer } from '../player/store'
import { useWaveform } from '../player/waveformStore'
import { useSpotify } from '../spotify/runtime'
import type { ServiceId } from '../vk/models'
import s from './Wallpaper.module.css'

export const PRESETS: Record<WallpaperPreset, { name: string; colors: [string, string, string]; deep: string }> = {
  aurora: { name: 'Северное сияние', colors: ['#1fd1a5', '#5e5ce6', '#0a84ff'], deep: '#0e2954' },
  dusk: { name: 'Сумерки', colors: ['#ff375f', '#bf5af2', '#ff9f0a'], deep: '#3b1045' },
  ocean: { name: 'Глубина', colors: ['#0a84ff', '#40cbe0', '#4f46e5'], deep: '#0f2557' },
  ember: { name: 'Угли', colors: ['#ff453a', '#ff9f0a', '#a855f7'], deep: '#45121b' },
}

const SERVICE_MESH: Record<ServiceId, [string, string, string, string]> = {
  vk: ['#0077ff', '#7c3aed', '#06b6d4', '#0b1838'],
  sc: ['#ff5500', '#f59e0b', '#e11d48', '#331006'],
  spotify: ['#1ed760', '#06b6d4', '#84cc16', '#062c1d'],
  youtube: ['#ff0033', '#ec4899', '#6366f1', '#2b0610'],
}

export interface WallpaperLook {
  blur: number
  dim: number
}

function toMeshStrings([c1, c2, c3, c4]: MeshPalette): [string, string, string, string] {
  return [toCss(c1), toCss(c2), toCss(c3), toCss(c4)]
}

function presetMeshStrings(preset: WallpaperPreset): [string, string, string, string] {
  const p = PRESETS[preset]
  return [p.colors[0], p.colors[1], p.colors[2], p.deep]
}

function MeshStage({
  colors,
  paused,
  coverSrc,
  coverMuted = false,
  reactive = false,
}: {
  colors: [string, string, string, string]
  paused: boolean
  coverSrc?: string
  coverMuted?: boolean
  reactive?: boolean
}) {
  const pulseRef = useRef<HTMLDivElement>(null)
  const reduced = useReducedMotion()
  const playerPlaying = Boolean(usePlayer((p) => p?.isPlaying))
  const playerTrackKey = usePlayer((p) => p?.current?.key) ?? null
  const playerDuration = usePlayer((p) => p?.duration) ?? 0
  const spotifyPlaying = useSpotify((x) => x.owner && x.playing && x.track !== null)
  const live = reactive && !paused && !reduced && (playerPlaying || spotifyPlaying)

  const liveMetaRef = useRef({ playerPlaying, spotifyPlaying, playerTrackKey, playerDuration })
  liveMetaRef.current = { playerPlaying, spotifyPlaying, playerTrackKey, playerDuration }

  useEffect(() => {
    const el = pulseRef.current
    if (!el) return
    if (!live) {
      el.style.setProperty('--wp-kick', '0')
      el.style.setProperty('--wp-energy', '0')
      return
    }

    let disposed = false
    let raf = 0
    let last = performance.now()
    const env = { kick: 0, energy: 0 }
    let getPosMs: (() => number) | null = null

    void import('../player/engine')
      .then((m) => {
        if (!disposed) getPosMs = () => m.engine.getPlaybackPositionMs()
      })
      .catch(() => {})

    const tick = (now: number) => {
      if (disposed) return
      const dtMs = now - last
      // ~30fps is silky for large ambient light clouds while halving compositor updates
      if (dtMs >= 30) {
        last = now
        const { playerPlaying: pLive, spotifyPlaying: spLive, playerTrackKey: tKey, playerDuration: dur } = liveMetaRef.current
        let targetKick = 0
        let targetEnergy = 0

        if (pLive && getPosMs) {
          const wf = useWaveform.getState()
          const matched = wf.key !== null && wf.key === tKey
          const sampled = sampleBeatAt(matched ? wf.beats : null, matched ? wf.peaks : null, dur, Math.max(0, getPosMs()))
          if (sampled.energy > 0 || sampled.kick > 0) {
            targetEnergy = sampled.energy
            targetKick = sampled.kick < 0.05 ? 0 : Math.min(1, sampled.kick)
          } else {
            targetEnergy = 0.24 + 0.14 * Math.sin(now * 0.0019)
            targetKick = Math.max(0, Math.sin(now * 0.0046) * 0.22)
          }
        } else if (spLive) {
          targetEnergy = 0.26 + 0.14 * Math.sin(now * 0.0021)
          targetKick = Math.max(0, Math.sin(now * 0.0048) * 0.24)
        }

        stepBeatEnvelope(env, targetKick, targetEnergy, dtMs)
        el.style.setProperty('--wp-kick', env.kick.toFixed(3))
        el.style.setProperty('--wp-energy', env.energy.toFixed(3))
      }
      raf = requestAnimationFrame(tick)
    }

    raf = requestAnimationFrame(tick)
    return () => {
      disposed = true
      if (raf) cancelAnimationFrame(raf)
      el.style.setProperty('--wp-kick', '0')
      el.style.setProperty('--wp-energy', '0')
    }
  }, [live])

  const style = {
    ['--c1' as string]: colors[0],
    ['--c2' as string]: colors[1],
    ['--c3' as string]: colors[2],
    ['--c4' as string]: colors[3],
  } as CSSProperties

  return (
    <div ref={pulseRef} className={s.pulseWrap} style={style} data-paused={paused || undefined} aria-hidden="true">
      <div className={s.mesh}>
        <i className={s.orb1} />
        <i className={s.orb2} />
        <i className={s.orb3} />
        <i className={s.orb4} />
      </div>
      {coverSrc && (
        <div className={s.coverWash} data-muted={coverMuted || undefined}>
          <img key={`w-${coverSrc}`} src={coverSrc} alt="" referrerPolicy="no-referrer" />
        </div>
      )}
      <div className={s.kickBloom} />
    </div>
  )
}

/**
 * Shared dynamic color resolver used by both the fullscreen/app `Wallpaper` and `MixHero`
 * so hero surfaces stay 100% color-locked to the cover-derived background palette.
 */
export function useWallpaperMeshColors(fallbackCover?: string):
  | { kind: 'colors'; colors: [string, string, string, string]; coverSrc?: string; coverMuted: boolean }
  | { kind: 'glass' } {
  const wallpaper = useSettings((x) => x.wallpaper)
  const playerCover = usePlayer((p) => p?.current?.cover?.m || p?.current?.cover?.l || p?.current?.cover?.s) ?? undefined
  const spotifyCover = useSpotify((x) => (x.owner && x.track ? x.track.coverLarge || x.track.cover : undefined))
  const src = spotifyCover ?? playerCover ?? fallbackCover
  const service = useService((x) => x.current)
  const customAccent = useSettings((x) => x.accent)

  const [extracted, setExtracted] = useState<{ url: string; palette: MeshPalette | null } | null>(null)

  useEffect(() => {
    if (!src || wallpaper.kind !== 'dynamic') return
    let alive = true
    void artworkPalette(src).then((palette) => {
      if (alive) setExtracted({ url: src, palette })
    })
    return () => {
      alive = false
    }
  }, [src, wallpaper.kind])

  if (wallpaper.kind === 'preset') {
    return { kind: 'colors', colors: presetMeshStrings(wallpaper.preset), coverMuted: false }
  }
  if (wallpaper.kind !== 'dynamic') {
    return { kind: 'glass' }
  }

  const currentPalette = src && extracted?.url === src ? extracted.palette : null
  const customRgb = customAccent !== 'auto' ? parseCssRgb(customAccent) : null

  let colors: [string, string, string, string]
  if (currentPalette) {
    colors = toMeshStrings(currentPalette)
  } else if (customRgb) {
    colors = toMeshStrings(paletteFromSeed(customRgb))
  } else {
    colors = SERVICE_MESH[service] ?? SERVICE_MESH.vk
  }

  const coverMuted = Boolean(src && extracted?.url === src && currentPalette === null)
  return { kind: 'colors', colors, coverSrc: src, coverMuted }
}

function DynamicArt({ active, overrideSrc }: { active: boolean; overrideSrc?: string }) {
  const playerCover = usePlayer((p) => p?.current?.cover?.m || p?.current?.cover?.l || p?.current?.cover?.s) ?? undefined
  const spotifyCover = useSpotify((x) => (x.owner && x.track ? x.track.coverLarge || x.track.cover : undefined))
  const src = overrideSrc ?? spotifyCover ?? playerCover
  const service = useService((x) => x.current)
  const customAccent = useSettings((x) => x.accent)

  const [extracted, setExtracted] = useState<{ url: string; palette: MeshPalette | null } | null>(null)

  useEffect(() => {
    if (!src) return
    let alive = true
    void artworkPalette(src).then((palette) => {
      if (alive) setExtracted({ url: src, palette })
    })
    return () => {
      alive = false
    }
  }, [src])

  const currentPalette = src && extracted?.url === src ? extracted.palette : null
  const customRgb = customAccent !== 'auto' ? parseCssRgb(customAccent) : null

  let colors: [string, string, string, string]
  if (currentPalette) {
    colors = toMeshStrings(currentPalette)
  } else if (customRgb) {
    colors = toMeshStrings(paletteFromSeed(customRgb))
  } else {
    colors = SERVICE_MESH[service] ?? SERVICE_MESH.vk
  }

  // Grayscale/monochrome covers keep only a subtle texture shimmer while the chromatic mesh supplies color
  const coverMuted = Boolean(src && extracted?.url === src && currentPalette === null)

  return <MeshStage colors={colors} paused={!active} coverSrc={src} coverMuted={coverMuted} reactive />
}

/** Animated multi-color mesh backdrop for the fullscreen Now Playing sheet. */
export function NowPlayingBackdrop({ src, enabled = true }: { src?: string; enabled?: boolean }) {
  const visible = useWindowVisibility((state) => state.visible)
  if (!enabled) return null
  return (
    <div className={s.npLayer} data-paused={!visible || undefined} aria-hidden="true">
      <DynamicArt active={visible} overrideSrc={src} />
      <div className={s.grain} />
    </div>
  )
}

export function PresetLayer({ preset, reactive = false }: { preset: WallpaperPreset; reactive?: boolean }) {
  const visible = useWindowVisibility((state) => state.visible)
  return <MeshStage colors={presetMeshStrings(preset)} paused={!visible} reactive={reactive} />
}

/** Muted looping video that pauses while the window is hidden (saves GPU). */
function WallpaperVideo({ src, active }: { src: string; active: boolean }) {
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    const v = ref.current
    if (!v) return
    if (active) void v.play().catch(() => {})
    else v.pause()
  }, [active, src])
  return <video ref={ref} className={s.media} src={src} autoPlay={active} loop muted playsInline disablePictureInPicture />
}

export function Wallpaper({ config, look }: { config: WallpaperConfig; look: WallpaperLook }) {
  const visible = useWindowVisibility((state) => state.visible)
  const coveredByNowPlaying = useUi((u) => u.nowPlaying)
  const active = visible && !coveredByNowPlaying
  const vars = { ['--wp-blur' as string]: `${look.blur}px`, ['--wp-dim' as string]: String(look.dim) }
  return (
    <div className={s.layer} style={vars} data-paused={!active || undefined} aria-hidden="true">
      {config.kind === 'dynamic' && <DynamicArt active={active} />}
      {config.kind === 'preset' && <PresetLayer preset={config.preset} reactive={active} />}
      {config.kind === 'image' && <img className={s.media} src={wallpaperUrl(config.src)} alt="" />}
      {config.kind === 'video' && <WallpaperVideo src={wallpaperUrl(config.src)} active={active} />}
      {config.kind !== 'none' && <div className={s.grain} />}
      {config.kind !== 'none' && <div className={s.dim} />}
      <div className={s.vignette} />
    </div>
  )
}
