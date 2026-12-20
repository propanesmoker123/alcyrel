import { ChevronDown } from 'lucide-react'
import { useEffect, useState, type ComponentPropsWithRef, type CSSProperties } from 'react'
import { Hint } from './Hint'
import s from './DockTool.module.css'

interface Props extends ComponentPropsWithRef<'button'> {
  label: string
  caption?: string
  hint?: string
  tint?: string
}

/** One control language for scene selection and panel layout. The text at
 * the pointer describes the command; a compact caption need not. */
export function DockTool({ label, caption, hint, tint, className, children, ref,
  onKeyDown, disabled, ...props }: Props) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const open = props['aria-expanded']
  useEffect(() => {
    if (!anchor || open) return
    const hideOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || !anchor.contains(event.target)) setAnchor(null)
    }
    document.addEventListener('pointermove', hideOutside, { passive: true })
    return () => document.removeEventListener('pointermove', hideOutside)
  }, [anchor, open])
  return <>
    <button {...props} type="button" ref={ref} className={[s.tool, className].filter(Boolean).join(' ')}
      data-caption={caption || undefined} aria-label={label} disabled={disabled}
      style={{ ...props.style, '--tool-tint': tint } as CSSProperties}
      onMouseEnter={e => setAnchor(e.currentTarget)} onMouseLeave={() => setAnchor(null)}
      onFocus={e => { if (e.currentTarget.matches(':focus-visible')) setAnchor(e.currentTarget) }}
      onBlur={() => setAnchor(null)} onPointerDown={() => setAnchor(null)}
      onKeyDown={e => { if (e.key === 'Escape') setAnchor(null); onKeyDown?.(e) }}>
      <span className={s.glyph} aria-hidden>{children}</span>
      {caption && <span className={s.caption}>{caption}</span>}
      {props['aria-haspopup'] && <ChevronDown size={10} strokeWidth={2.2} className={s.caret} aria-hidden />}
    </button>
    {anchor && !disabled && !open && <Hint anchor={anchor}>{hint ?? label}</Hint>}
  </>
}

export function DockLayoutMark({ mode }: { mode: 'mini' | 'full' | 'wide' | 'normal' }) {
  return <svg viewBox="0 0 20 20" fill="none" width="18" height="18" aria-hidden focusable="false"
    stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
    <rect x="2.1" y="3.1" width="15.8" height="13.8" rx="2.2" strokeOpacity=".7" />
    {mode === 'mini' && <>
      <rect x="9.5" y="10.4" width="5.85" height="4.25" rx=".8" fill="currentColor" stroke="none" />
      <path d="m6.3 6.8 2.7 2.65m0-2.36v2.36H6.65" />
    </>}
    {mode === 'full' && <>
      <path d="M12.1 3.2v13.6" />
      <path d="m8.6 12.35-2.9-2.9m0 2.55V9.45h2.55" />
      <path d="M13.45 6.4h2.2m-2.2 2.65h2.2m-2.2 2.65h2.2" strokeOpacity=".57" />
    </>}
    {mode === 'wide' && <>
      <path d="M12.1 3.2v13.6m-2-6.8H4.4m2.4-2.4L4.4 10l2.4 2.4" />
      <path d="M14.2 6.4h1.5m-1.5 2.65h1.5m-1.5 2.65h1.5" strokeOpacity=".57" />
    </>}
    {mode === 'normal' && <>
      <path d="M8.2 3.2v13.6m2.7-6.8h4.5M13 7.6l2.4 2.4-2.4 2.4" />
      <path d="M4.6 6.4H6m-1.4 2.65H6m-1.4 2.65H6" strokeOpacity=".57" />
    </>}
  </svg>
}
