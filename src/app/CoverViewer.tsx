import { ImageOff, Minus, Plus, X } from 'lucide-react'
import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { cycleDialogFocus } from '../components/useModalFocus'
import { isFindKey } from '../lib/panelFind'
import { maxZoom, type Size } from './coverLens'
import { useCoverLens } from './useCoverLens'
import { useArtworkSrc } from '../lib/artworkProxy'
import s from './CoverViewer.module.css'

interface CoverProps {
  src: string | null
  alt: string
  title?: string
  artist?: string
  tint?: CSSProperties
  onClose: () => void
}

function Picture({ src, alt, title, artist, tint, onClose }: CoverProps & { src: string }) {
  const panel = useRef<HTMLDivElement>(null)
  const guide = useId()
  const [dimensions, setDimensions] = useState<Size | null>(null)
  const [failed, setFailed] = useState(false)
  const view = useCoverLens(dimensions)
  const { surface, lens, gestures, frame, step, shift, reset } = view
  const enlarged = lens.scale > 1
  const zoom = Math.round(lens.scale * 100) + '%'
  const hint = failed ? 'Обложка не загрузилась. Закрыть' : enlarged ? 'Вернуть исходный масштаб' : 'Закрыть обложку'
  useLayoutEffect(() => {
    const viewer = panel.current
    if (!viewer) return
    viewer.focus({ preventScroll: true })
    // The parent sheet also traps Tab with a native listener, before React's
    // delegated handlers. Give this inner dialog first refusal at the edges.
    const sheet = viewer.closest('[data-now-playing]')
    const capture = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return
      const el = event.target instanceof Element ? event.target : null
      if (el?.closest('[role="menu"], [role="listbox"]')) return
      const modals = Array.from(document.querySelectorAll('[aria-modal="true"]'))
      if (modals.some((m) => m !== viewer && m !== sheet && !(m instanceof HTMLElement && m.inert))) return
      if ((event.ctrlKey || event.metaKey) && !event.altKey && isFindKey(event)) {
        event.preventDefault()
        event.stopImmediatePropagation()
        return
      }
      if (event.key === 'Tab') {
        cycleDialogFocus(viewer, event)
        return
      }
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (!event.repeat) onClose()
    }
    window.addEventListener('keydown', capture, true)
    return () => window.removeEventListener('keydown', capture, true)
  }, [onClose])

  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return
    if (event.ctrlKey || event.metaKey || event.altKey || !frame) return
    const amount = event.shiftKey ? 120 : 42
    switch (event.key) {
      case '=': case '+': step(1); break
      case '_': case '-': step(-1); break
      case '0': case 'Home': reset(); break
      case 'ArrowLeft': shift(amount, 0); break
      case 'ArrowRight': shift(-amount, 0); break
      case 'ArrowUp': shift(0, amount); break
      case 'ArrowDown': shift(0, -amount); break
      default: return
    }
    event.preventDefault()
    event.stopPropagation()
  }
  const imageStyle: CSSProperties = frame ? {
    width: frame.fit.width, height: frame.fit.height,
    transform: 'translate3d(calc(-50% + ' + lens.x + 'px),calc(-50% + ' + lens.y + 'px),0) scale(' + lens.scale + ')',
    borderRadius: 15 / lens.scale,
  } : { opacity: 0 }
  return (
    <div ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Обложка" aria-describedby={guide}
      className={s.viewer} data-cover-viewer="" style={tint} onKeyDown={key}>
      <span className={s.sr} id={guide}>Колесо или плюс и минус меняют масштаб. Стрелки перемещают увеличенную обложку. 0 — уместить, Esc — закрыть.</span>
      <button type="button" className={s.close} aria-label="Закрыть" data-tip="Закрыть · Esc" onClick={onClose}>
        <X size={20} aria-hidden />
      </button>
      <button ref={surface} type="button" className={s.surface} data-lens="" aria-label={hint} data-tip={hint}
        data-enlarged={enlarged || undefined} data-dragging={view.dragging || undefined}
        onClick={event => view.tap(event, onClose)} {...gestures}>
        {!failed ? <img src={src} alt={alt} referrerPolicy="no-referrer" decoding="async" draggable={false}
          data-ready={!!frame || undefined} style={imageStyle} onLoad={event => {
            const image = event.currentTarget
            if (image.naturalHeight && image.naturalWidth) {
              setDimensions({ width: image.naturalWidth, height: image.naturalHeight })
            } else setFailed(true)
          }} onError={() => setFailed(true)} />
          : <span className={s.failed} role="status"><ImageOff size={36} strokeWidth={1.4} aria-hidden />Обложка не загрузилась</span>}
      </button>
      <footer className={s.rail} style={frame ? { '--art-fit': frame.fit.width + 'px' } as CSSProperties : undefined}>
        <div className={s.caption} aria-live="polite">
          <strong dir="auto" data-tip={title || alt}>{title || alt}</strong>
          {artist && <span dir="auto" data-tip={artist}>{artist}</span>}
        </div>
        {frame && !failed && (
          <div className={s.tools} role="group" aria-label="Масштаб обложки">
            <button type="button" aria-label="Уменьшить обложку" data-tip="Уменьшить · −"
              aria-disabled={!enlarged} onClick={() => step(-1)}><Minus size={17} aria-hidden /></button>
            <button type="button" className={s.zoom} data-tip="Уместить целиком · 0"
              aria-label={'Уместить целиком. Масштаб ' + zoom} onClick={reset}>{zoom}</button>
            <button type="button" aria-label="Увеличить обложку" data-tip="Увеличить · +"
              aria-disabled={lens.scale >= maxZoom} onClick={() => step(1)}><Plus size={17} aria-hidden /></button>
          </div>
        )}
      </footer>
    </div>
  )
}

/** Keep the top window controls reachable and discard the previous transform
 * and pointer state even for a new track sharing the same cover. */
export function CoverViewer(props: CoverProps) {
  const src = useArtworkSrc(props.src)
  return src ? <Picture key={src} {...props} src={src} /> : null
}
