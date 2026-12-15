import type { ReactNode } from 'react'
import type { Motif } from './meaning'
import s from './WordArt.module.css'

// Paths are shared across instances. Only the currently sung line mounts artwork.
// Motion is sampled from the word's --progress, never from a separate CSS clock.
const glint = 'M16 1Q17 10 26 12Q17 13 16 23Q15 14 6 12Q15 11 16 1Z'
const heart = 'M16 22C13 20 3 14 4 8C5 1 13 1 16 7C19 1 27 1 28 8C29 14 19 20 16 22Z'
const marks: Record<Motif, ReactNode> = {
  tear: <>
    <g className={s.drop}>
      <path d="M16 0C15.3 4 10.5 7.4 10.5 10.7a5.5 5.5 0 0 0 11 0C21.5 7.4 16.7 4 16 0Z" fill="#6ed6ff" fillOpacity=".85" stroke="#cef8ff" strokeWidth=".6"/>
      <path d="M16 3Q20.7 9 20 11.6Q18.6 16.4 13.5 14Q19.7 13 16 3" fill="#237de5"/>
      <path d="M13 11Q12.7 9.5 14.8 7.4" fill="none" stroke="white" strokeWidth="1.7"/>
      <circle cx="17.7" cy="13" r=".95" fill="white"/>
    </g>
    <g className={s.splash} fill="none" stroke="#aff0ff">
      <ellipse cx="16" cy="21.1" rx="13" ry="2.3" strokeWidth="1.1"/>
      <ellipse cx="16" cy="20.8" rx="7" ry="1.1" opacity=".7"/>
      <path d="M8 18l-2-2M23 18l2-2" strokeWidth="1.6"/>
    </g>
  </>,
  flame: <>
    <path className={s.flare} d="M16 23C6 23 4 15 9 8Q10 12 12 12Q10 5 17 0Q16 7 21 9Q22 7 21 4C32 14 23 23 16 23Z" fill="#ff863d"/>
    <path className={s.core} d="M16 22Q9 21 13 13L15 16L18 9Q25 20 16 22" fill="#ffe797"/>
    <path d="M8 5l-1-2M25 8l2-3" stroke="#ffc78c" strokeWidth="1.6"/>
  </>,
  heart: <>
    <path d={heart} className={s.halo} fill="none" stroke="#ff94bb" strokeWidth="1.15"/>
    <path d={heart} className={s.pulse} fill="#ff6898" stroke="#ffccdb"/>
    <path d="M8 9Q9 5 12.5 6.8" stroke="white" strokeWidth="1.8" fill="none"/>
  </>,
  broken: <g fill="#ff92a5" stroke="#ffcdca" strokeWidth=".85">
    <path className={s.halfLeft} d="M16 22C13 20 3 14 4 8C5 1 13 1 16 7L13 12L17 14L14 17Z"/>
    <path className={s.halfRight} d="M16 22C19 20 29 14 28 8C27 1 19 1 16 7L14 11.5L19 14L16 17Z"/>
  </g>,
  frost: <g className={s.crystal} stroke="#cbf9ff" strokeWidth="1.8">
    <path d="M16 1v22M6.5 6.5l19 11M6.5 17.5l19-11M12 3l4 4 4-4M12 21l4-4 4 4M6 11l5-2-1-5M22 20l-1-5 5-2M6 13l5 2-1 5M22 4l-1 5 5 2" fill="none"/>
    <circle cx="16" cy="12" r="2" fill="white"/>
  </g>,
  rain: <g stroke="#b6ecff" strokeWidth="2.3">
    <path className={s.rainLeft} d="M9 2L6 12"/><path className={s.rainCenter} d="M18 7L15 18"/>
    <path className={s.rainRight} d="M26 4L23 13"/>
  </g>,
  ocean: <g className={s.tide} fill="none" stroke="#88f9f1" strokeWidth="1.8">
    <path d="M1 9q4-5 8 0t8 0 8 0 8 0"/>
    <path d="M-2 15q4-5 8 0t8 0 8 0 8 0" stroke="#82b7ff"/>
  </g>,
  star: <>
    <path d={glint} className={s.crystal} fill="#fff5b6"/>
    <path d="M3 3v5M.5 5.5h5M28 15v6M25 18h6" stroke="#ffdb87" strokeWidth="1.5"/>
  </>,
  moon: <>
    <path className={s.moon} d="M18 1Q9 15 25 16A11 11 0 1 1 18 1" fill="#fef2c7"/>
    <path d="M24 2v7M21 5.5h6M29 10v4M27 12h4" stroke="#ddd9ff" strokeWidth="1.7"/>
  </>,
  flower: <g className={s.blossom}>
    {[0, 72, 144, 216, 288].map(angle => <path key={angle} transform={'rotate(' + angle + ' 16 12)'}
      d="M16 12C9 6 12 -1 16 2C20 -1 23 6 16 12" fill="#ffb4d5" stroke="#fff0ec" strokeWidth=".6"/>)}
    <circle cx="16" cy="12" r="3.1" fill="#ffe1a4"/>
  </g>,
  flight: <g fill="#d8f2ff" stroke="#f5eeff" strokeWidth=".7">
    <path className={s.wingLeft} d="M15 19Q14 8 1 4Q2 9 7 11L3 10Q6 15 11 15L7 16Q10 19 15 19Z"/>
    <path className={s.wingRight} d="M17 19Q18 8 31 4Q30 9 25 11L29 10Q26 15 21 15L25 16Q22 19 17 19Z"/>
  </g>,
  butterfly: <g>
    <path className={s.wingLeft} d="M16 14Q2 -8 2 6Q2 12 9 13C-2 20 14 27 16 14" fill="#c89aff" stroke="#ffd4fe"/>
    <path className={s.wingRight} d="M16 14Q30 -8 30 6Q30 12 23 13C34 20 18 27 16 14" fill="#fface1" stroke="#ffe1fc"/>
    <path d="M16 18V10M16 10L13 6M16 10L19 6" stroke="#fff0e8" strokeWidth="1.55"/>
  </g>,
  wind: <g fill="none" stroke="#b7f7ed" strokeWidth="1.8">
    <path className={s.trace} pathLength="1" d="M2 9H18C25 9 20 -1 16 5M7 13H26C33 13 31 5 27 7M1 17H15C21 17 18 25 14 21"/>
  </g>,
  lightning: <>
    <path d="M19 1L7 14H15L12 23L25 10H17Z" fill="#e6cbff" opacity=".6"/>
    <path className={s.trace} pathLength="1" d="M19 1L9 13H21L12 23" stroke="#fff2b2" strokeWidth="2.6" fill="none"/>
  </>,
  music: <g className={s.notes} fill="#c5afff">
    <path d="M10 18V6L26 2V14H23.6V7L12.4 10V18Z"/>
    <ellipse cx="8.3" cy="18.2" rx="4.6" ry="3.7" transform="rotate(-20 8 18)"/>
    <ellipse cx="21.7" cy="14.2" rx="4.6" ry="3.7" transform="rotate(-20 22 14)"/>
  </g>,
  time: <g fill="none" stroke="#ffe5ab" strokeWidth="1.8">
    <circle className={s.trace} pathLength="1" cx="16" cy="12" r="10"/>
    <path className={s.hand} d="M16 4V12L20 15" stroke="white"/>
  </g>,
  echo: <g fill="none" stroke="#d5d4fe" strokeWidth="1.8">
    <path className={s.halfLeft} d="M12 6Q6 12 12 18M8 3Q-1 12 8 21"/>
    <path className={s.halfRight} d="M20 6Q26 12 20 18M24 3Q33 12 24 21"/>
    <circle cx="16" cy="12" r="2" fill="white"/>
  </g>,
  dawn: <>
    <path className={s.sun} d="M7 19a9 9 0 0 1 18 0Z" fill="#ffd28a" stroke="#ffeed0" strokeWidth=".8"/>
    <path className={s.trace} pathLength="1" d="M16 2v3M5 7l2.4 2.7M27 7l-2.4 2.7M1 14l4 1M31 14l-4 1M3 20h26M9 23h14"
      fill="none" stroke="#fff0b0" strokeWidth="1.35"/>
  </>,
  orbit: <>
    <circle cx="16" cy="12" r="4.7" fill="#937dff" stroke="#ead9ff" strokeWidth="1"/>
    <g className={s.orbit}>
      <ellipse cx="16" cy="12" rx="13.7" ry="5.2" fill="none" stroke="#bce5ff" strokeWidth=".85"/>
      <circle cx="26.5" cy="9" r="2.4" fill="#ffdbaa" stroke="#fff2dc" strokeWidth=".55"/>
    </g>
    <circle cx="4.5" cy="3" r="1" fill="#efd0ff"/>
    <circle cx="28" cy="20.5" r="1.3" fill="#b8a8ff"/>
  </>,
  rainbow: <g className={s.rainbow} fill="none" strokeWidth="1.7">
    <path className={s.trace} pathLength="1" d="M4 17a12 12 0 0 1 24 0" stroke="#ff91b4"/>
    <path className={s.trace} pathLength="1" d="M7 17a9 9 0 0 1 18 0" stroke="#ffcf80"/>
    <path className={s.trace} pathLength="1" d="M10 17a6 6 0 0 1 12 0" stroke="#a0f4d4"/>
    <path className={s.trace} pathLength="1" d="M13 17a3 3 0 0 1 6 0" stroke="#c4a9fa"/>
  </g>,
  forest: <g fill="none" strokeWidth="1.2">
    <g className={s.forest}>
      <path d="M16 2l-7 9h4l-6 7h18l-6-7h4Z" fill="#26796d" stroke="#b3f2bd"/>
      <path d="M16 9v12M12 12l4 3 4-3" stroke="#d9ffbf"/>
    </g>
    <path d="M6 8l-5 8h8m17-8 5 8h-8M3 21h26" stroke="#8fc9a6" opacity=".8"/>
  </g>,
  mountain: <g className={s.mountain} strokeWidth="1.15">
    <path d="M2 19l8-12 4 6L21 2l9 17Z" fill="#735bb0" stroke="#d9caff"/>
    <path d="M17 8l4-6 4 6-3-1-2.3 2Z" fill="#e8f7ff"/>
    <path className={s.trace} pathLength="1" d="M4 19h25" stroke="#b5ceff"/>
  </g>,
  cloud: <g className={s.cloud} fill="none" strokeWidth="1.2">
    <path d="M8 14a4 4 0 0 1-.9-7.9 5 5 0 0 1 8.3-2.2 6 6 0 0 1 8.6 3.6 3.3 3.3 0 0 1 .7 6.5Z" fill="#aab8e5" stroke="#edf0ff"/>
    <path className={s.cloudDrift} d="M3 17h23M8 20h18M15 23h14" stroke="#c9d7ff"/>
  </g>,
  mirror: <g fill="none" strokeWidth="1.22">
    <ellipse className={s.mirror} cx="16" cy="10.5" rx="8" ry="9" fill="#654c9c" stroke="#f0c8ff"/>
    <path className={s.trace} pathLength="1" d="M12 8l4-4M15 14l5-5M16 20v3M13 23h6" stroke="#e3e0ff"/>
    <path d="M27 6v6m-3-3h6" stroke="#fff1f7" opacity=".85"/>
  </g>,
  key: <g className={s.key} fill="none" strokeWidth="1.6">
    <circle cx="10" cy="8" r="5.3" fill="#a76a32" stroke="#ffe0a8"/>
    <circle cx="10" cy="8" r="1.8" stroke="#ffeece"/>
    <path d="M14.2 11.7l10.7 9.7 2.9-2.8-2.7-2.6m-3.9 2 2.8-2.7" stroke="#ffcf84"/>
  </g>,
  hourglass: <g fill="none" strokeWidth="1.05">
    <path d="M9 2h14m-14 20h14M11 2c0 5 1.4 6.5 5 10-3.6 3.5-5 5-5 10m10-20c0 5-1.4 6.5-5 10 3.6 3.5 5 5 5 10" stroke="#ffe0a5"/>
    <path d="M12.6 19.7h6.8l-3.4-3.3Z" fill="#ffd281"/>
    <path className={s.sand} d="M16 10v5.7" stroke="#ffca76" strokeWidth="1.7" strokeDasharray="1 2.2"/>
  </g>,
  feather: <g className={s.feather} strokeWidth="1.15">
    <path d="M7 18C7 9 17 2 27 2c-1 8-8 15-19 17Z" fill="#c2ebed" stroke="#e6fffa"/>
    <path d="M4 22L23 6M11 16l.8-4m3.3.7 4 .2m.5-4.1 3.4.1" fill="none" stroke="#527d9d"/>
  </g>,
  comet: <g className={s.comet}>
    <path className={s.trace} pathLength="1" d="M2 20L23 8M7 22L24 11M11 12L23 5" stroke="#9bc3f7" strokeWidth="1.2"/>
    <path d="M24 2l1.5 4 4.8.7-3.5 2.8.9 4.7-3.7-2.6-3.9 2.7.9-4.7-3.5-2.9 4.8-.7Z" fill="#ffe5b1" stroke="#fff3eb" strokeWidth=".65"/>
  </g>,
  dream: <>
    <path d="M5 18h22M7 18v4m18-4v4M8 15h16l2 3H6Z" fill="#8172c3" stroke="#d7c8ff" strokeWidth="1.1"/>
    <g className={s.dream} fill="none" stroke="#ead7ff" strokeWidth="1.35">
      <path d="M9 10h4l-4 4h4M15 6h5l-5 5h5M22 1h6l-6 6h6"/>
    </g>
  </>,
  footprint: <g fill="#e4c6aa" stroke="#fff4dc" strokeWidth=".65">
    <path className={s.stepA} d="M4 15c0-3.2 1.4-5.2 4-5.2 1.7 0 3.7 1.5 3.3 4.4l-1.5 4.5c-.9 1.9-3.9 1.7-4.7.3Z"/>
    <path className={s.stepB} d="M21 8.5c-.3-3.6 1.1-5.7 3.6-5.9 2.1-.2 3.7 1.3 3.8 3.6l-.8 4.4c-.8 2.2-3.7 2.7-4.8 1.1Z"/>
    <path className={s.trace} pathLength="1" d="M2 23c8 0 20-4 28-13" fill="none" stroke="#ebbf99" strokeDasharray=".12 .16"/>
  </g>,
  compass: <g fill="none" strokeWidth="1.1">
    <circle cx="16" cy="12" r="9.6" fill="#3c6e7d" stroke="#acdcec"/>
    <path d="M16 1v4m0 14v4m-11-11h4m14 0h4" stroke="#d1f7ff"/>
    <g className={s.needle}>
      <path d="M15.8 4l-3.6 10.5 4-2.3 3.5-2.1Z" fill="#ff8993"/>
      <path d="M16.1 20l3.6-10-3.5 2.2-4 2.3Z" fill="#f9e9e7"/>
    </g>
  </g>,
  lens: <g fill="none" strokeWidth="1.1">
    <path d="M5 6h5l2-3h8l2 3h5a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z" fill="#534b86" stroke="#e2daff"/>
    <circle cx="16" cy="13" r="6" stroke="#a4dcff"/>
    <path className={s.aperture} d="M17 7l2 5m2-2-3.5 4m3.8.8-5.1.6m3 3.1-4.2-2.3m.2 3-2.5-4.8m-2.2 1.1 1.8-4.3m-2-.8 5.2-.6m-2.2-2.1 3.8 2.3" stroke="#f2e7ff"/>
    <circle cx="25" cy="9" r="1" fill="#ffd486"/>
  </g>,
  ink: <>
    <path className={s.trace} pathLength="1" d="M2 21c5-5 6.5-2 10-3s4.6-3.5 9-2 6 1.4 9-1" fill="none" stroke="#b5cdfa" strokeWidth="1.6"/>
    <g className={s.nib} strokeWidth=".9">
      <path d="M25 2l-5 .8-7.7 7.6-1.7 6.4 6.4-1.7L25 7Z" fill="#f6d5a3" stroke="#fff0db"/>
      <path d="M11 16l6-6m1.8-7.2 5.7 5.7" stroke="#89643a"/>
      <circle cx="17.9" cy="9.3" r="1.15" fill="#805b52"/>
    </g>
  </>,
  mask: <g className={s.mask} strokeWidth="1">
    <path d="M2 6c4 2 7 2 12 1l2 2 2-2c5 1 8 1 12-1l-2.2 8.2a7.5 7.5 0 0 1-11.8 2.9A7.5 7.5 0 0 1 4.2 14Z" fill="#ac7fd9" stroke="#edd6ff"/>
    <path d="M7 11q3 .1 6 2.5Q9 16 7 11Zm18 0q-3 .1-6 2.5Q23 16 25 11Z" fill="#402a6d" stroke="#e9d2ff" strokeWidth=".6"/>
    <path className={s.trace} pathLength="1" d="M2 6c-2-1-1 7 1 8m27-8c2-1 1 7-1 8" fill="none" stroke="#ffadca"/>
  </g>,
  candle: <>
    <path d="M11 13h10v8h-10Z" fill="#d9a5ef" stroke="#fff0e6" strokeWidth=".9"/>
    <path d="M11 14l2 2 2.5-1.7L18 16v3m-9 2h14m-16 2h18" stroke="#fae2e7" strokeWidth="1.05" fill="none"/>
    <path className={s.candleFlame} d="M16 2c3.4 3.7 4.2 8.7 0 8.7S12.4 5.5 16 2Z" fill="#ffb15d" stroke="#ffedd4" strokeWidth=".75"/>
  </>,
  railway: <g fill="none" strokeWidth="1.1">
    <path className={s.rail} d="M6 22L13 2m13 20L19 2M8 18h16M10 14h12M11 10h10M12 6h8" stroke="#d3b4f0"/>
    <path className={s.railShine} d="M4 22h24" stroke="#ffe2a3" strokeWidth="1.7"/>
  </g>,
  wingspan: <g className={s.paper} strokeWidth="1.15">
    <path className={s.trace} pathLength="1" d="M2 22q1-7 10-8" fill="none" stroke="#c4bfff"/>
    <path d="M5 8l24-5-8 17-5.3-5.5-3.4 2 .4-5.8Z" fill="#d0c8ff" stroke="#f9eefc"/>
    <path d="M13 11l10-5-7.2 8.6" fill="none" stroke="#a287d8"/>
  </g>,
  umbrella: <>
    <g className={s.canopy} strokeWidth="1.05">
      <path d="M2 13a14.3 14.3 0 0 1 28 0q-3.6-3-7 0-3.5-3-7 0-3.5-3-7 0-3.5-3-7 0Z" fill="#7876ce" stroke="#dfd9ff"/>
      <path d="M16 2v2m0 9v6.5a2.4 2.4 0 0 0 4.8 0m-11.8-7c.5-3.6 2.6-6.5 7-8.5m7 8.5c-.5-3.6-2.6-6.5-7-8.5" fill="none" stroke="#faf0ff"/>
    </g>
    <path className={s.drops} d="M4 3l-1 2.7M28 2l-.9 2.7M8 17l-1 2.8m17-1.4-1 3" stroke="#a8e5ff" strokeWidth="1.3"/>
  </>,
  lantern: <>
    <path d="M13 4h6m-5-2h4v2m-6 2h8l1.5 12h-11Z" fill="#bb825c" stroke="#fff0d9" strokeWidth="1.1"/>
    <path className={s.lantern} d="M14 8h4l.6 8h-5.2Z" fill="#fff2b7" stroke="#ffcf84"/>
    <path className={s.trace} pathLength="1" d="M4 8l2.8 1.6m-3.8 6 3.5-1m21.5-6-2.8 1.6m3.8 6-3.5-1M9 21h14" fill="none" stroke="#ffd17c" strokeWidth="1.2"/>
  </>,
  snowglobe: <>
    <path d="M7 18a10.3 10.3 0 1 1 18 0l1.5 4H5.5Z" fill="#6686a9" stroke="#dff7ff" strokeWidth="1.05"/>
    <path d="M6 20h20M11 7q1.3-2.7 3.5-3.6" fill="none" stroke="#e1f7ff" strokeWidth="1.05"/>
    <g className={s.globeSnow} fill="#e9fbff">
      <circle cx="9" cy="12" r="1"/><circle cx="13" cy="8" r="1.15"/><circle cx="14" cy="14" r=".8"/>
      <circle cx="20" cy="11" r="1.05"/><circle cx="23" cy="7" r=".95"/><circle cx="24" cy="15" r="1.1"/>
    </g>
  </>,
}

export function WordArt({ motif }: { motif: Motif }) {
  return (
    <svg aria-hidden="true" className={s.ink} viewBox="0 0 32 24" strokeLinecap="round" strokeLinejoin="round">
      {marks[motif]}
    </svg>
  )
}
