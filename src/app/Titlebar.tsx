import { ChevronLeft, ChevronRight, Copy, Expand, Minus, Shrink, Square, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { IconButton } from '../components/controls'
import { invoke, isNativeWindow } from '../lib/tauri'
import { usePlayer } from '../player/store'
import s from './App.module.css'
import { useChrome } from './chrome'
import { useRouter } from './router'
import { useUi } from './ui'

async function win() {
  const { getCurrentWindow } = await import('@tauri-apps/api/window')
  return getCurrentWindow()
}

/** Our borderless fullscreen is driven directly via Win32, so ask the backend instead of tao's flag. */
function queryFullscreen(): Promise<boolean> {
  if (import.meta.env.MODE === 'offline-showcase') return win().then((w) => w.isFullscreen())
  return invoke<boolean>('window_is_fullscreen').catch(() => useUi.getState().fullscreen)
}

export function WindowControls() {
  const [maximized, setMaximized] = useState(false)
  const fullscreen = useUi((u) => u.fullscreen)
  const toggleFullscreen = useUi((u) => u.toggleFullscreen)

  useEffect(() => {
    if (!isNativeWindow()) return
    let disposed = false
    let un: (() => void) | undefined
    void win()
      .then(async (w) => {
        const [isMax, isFs] = await Promise.all([w.isMaximized(), queryFullscreen()])
        if (disposed) return
        setMaximized(isMax)
        if (useUi.getState().fullscreen !== isFs) useUi.setState({ fullscreen: isFs })
        const off = await w.onResized(async () => {
          if (disposed) return
          const [nextMax, nextFs] = await Promise.all([w.isMaximized(), queryFullscreen()])
          if (disposed) return
          setMaximized(nextMax)
          const ui = useUi.getState()
          if (!ui.fullscreenPending && ui.fullscreen !== nextFs) useUi.setState({ fullscreen: nextFs })
        })
        if (disposed) off()
        else un = off
      })
      .catch(() => {})
    return () => {
      disposed = true
      un?.()
    }
  }, [])
  if (!isNativeWindow()) return <div />
  return (
    // the block spans the whole right part of the title bar: it must drag the window too (its buttons still click)
    <div className={s.windowControls} data-tauri-drag-region={fullscreen ? undefined : true}>
      <button
        type="button"
        className={s.winBtn}
        aria-label={fullscreen ? 'Выйти из полноэкранного режима' : 'На весь экран'}
        data-tip={fullscreen ? 'Выйти из полноэкранного режима (F11)' : 'На весь экран (F11)'}
        onClick={() => void toggleFullscreen()}
      >
        {fullscreen ? <Shrink size={14} strokeWidth={1.8} /> : <Expand size={14} strokeWidth={1.8} />}
      </button>
      <button
        type="button"
        className={s.winBtn}
        aria-label="Свернуть"
        onClick={async () => {
          if (useUi.getState().fullscreen) await useUi.getState().setFullscreen(false)
          const w = await win()
          await w.minimize()
        }}
      >
        <Minus size={16} strokeWidth={1.8} />
      </button>
      <button
        type="button"
        className={s.winBtn}
        aria-label={fullscreen || maximized ? 'Восстановить' : 'Развернуть'}
        onClick={async () => {
          if (useUi.getState().fullscreen) {
            await useUi.getState().setFullscreen(false)
            return
          }
          const w = await win()
          await w.toggleMaximize()
        }}
      >
        {fullscreen || maximized ? <Copy size={13} strokeWidth={1.8} style={{ transform: 'scaleX(-1)' }} /> : <Square size={13} strokeWidth={1.8} />}
      </button>
      <button type="button" className={s.winBtn} data-close aria-label="Закрыть" onClick={() => void win().then((w) => w.close())}>
        <X size={17} strokeWidth={1.8} />
      </button>
    </div>
  )
}

export function Titlebar() {
  const canBack = useRouter((r) => r.canBack)
  const canForward = useRouter((r) => r.canForward)
  const { back, forward } = useRouter.getState()
  const title = useChrome((c) => c.title)
  const scrolled = useChrome((c) => c.scrolled)
  const fullscreen = useUi(u => u.fullscreen)
  const hasCurrent = usePlayer((p) => Boolean(p.current))
  const overlay = useUi((u) => u.nowPlaying) && hasCurrent
  return (
    <header className={s.titlebar} data-scrolled={scrolled || undefined} data-overlay={overlay || undefined} data-tauri-drag-region={fullscreen ? undefined : true}>
      <div className={s.nav} data-tauri-drag-region={fullscreen ? undefined : true}>
        {!overlay && (
          <>
            <IconButton size={30} label="Назад" onClick={back} disabled={!canBack}>
              <ChevronLeft size={20} strokeWidth={2.2} />
            </IconButton>
            <IconButton size={30} label="Вперёд" onClick={forward} disabled={!canForward}>
              <ChevronRight size={20} strokeWidth={2.2} />
            </IconButton>
          </>
        )}
      </div>
      <div className={`${s.inlineTitle} truncate`} data-tauri-drag-region={fullscreen ? undefined : true}>
        {title}
      </div>
      <WindowControls />
    </header>
  )
}
