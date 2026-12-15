/** Original, entirely local artwork for the synthetic catalogue in the Windows documentation build. */
export function showcaseCover(seed: number): string {
  const themes = [
    ['#151129', '#c86775', '#ffbc82'], ['#17142a', '#72609b', '#d6badd'],
    ['#0c232c', '#35887f', '#f7d7a2'], ['#2a122b', '#c24c72', '#ffb098'],
    ['#091c39', '#527697', '#ebc8ad'], ['#172329', '#587564', '#c5d590'],
    ['#211746', '#524885', '#c1b9ed'], ['#21120f', '#ad583a', '#e4b487'],
  ]
  const [night, dawn, light] = themes[Math.abs(seed) % themes.length]
  const t = seed * 1.7
  const x = Math.round(260 + 148 * Math.sin(t))
  const y = Math.round(238 - 76 * Math.cos(t))
  const layers = Array.from({ length: 8 }, (_, k) => {
    const ridge = Array.from({ length: 131 }, (_, i) => {
      const p = t + k * 2.1 + i * 0.057
      const h = 228 + k * 39 + 45 * Math.sin(p) + 13 * Math.sin(3.9 * p) + 3 * Math.cos(18 * p) + 1.2 * Math.sin(43 * p)
      return `${i * 5},${Math.round(h)}`
    })
    return `<polygon points="0,600 ${ridge.join(' ')} 610,600" fill="${night}" opacity="${0.17 + k * 0.085}"/>`
  }).join('')
  const lines = Array.from({ length: 36 }, (_, i) =>
    `<ellipse cx="300" cy="300" rx="${72 + 5 * i}" ry="${244 - i * 2}" transform="rotate(${t * 20 + i * 2} 300 300)" stroke="${light}" fill="none" stroke-width="1.8" opacity=".66"/>`
  ).join('')
  const skyline = Array.from({ length: 33 }, (_, i) => {
    const top = Math.round(184 + 230 * Math.abs(Math.sin(i * 8.7 + t)))
    const lamps = Array.from({ length: 7 }, (_, k) => k % 3 === i % 2 ? '' :
      `<rect x="${i * 19 + 6}" y="${top + 12 + k * 18}" width="4" height="7" fill="${light}" opacity=".53"/>`).join('')
    return `<rect x="${i * 19}" y="${top}" width="20" height="480" fill="${night}"/>${lamps}`
  }).join('')
  const pulse = Array.from({ length: 27 }, (_, i) =>
    `<path d="M-40 ${218 + i * 11} C180 ${-160 + i * 21} 400 ${710 - i * 23} 640 ${110 + i * 14}" stroke="${i % 3 ? light : night}" opacity=".7" stroke-width="3" fill="none"/>`
  ).join('')
  const vinyl = `<circle cx="300" cy="300" r="244" fill="${night}"/>
    <circle cx="300" cy="300" r="185" fill="none" stroke="${dawn}" stroke-width="86" stroke-dasharray="1 5" opacity=".48"/>
    <circle cx="300" cy="300" r="82" fill="${light}"/><circle cx="300" cy="300" r="10" fill="${night}"/>`
  const poster = `<g transform="rotate(-28 300 300)"><rect x="-120" y="230" width="850" height="180" fill="${night}"/>
    <text x="300" y="390" fill="${light}" font-family="Arial" font-weight="900" font-size="189" text-anchor="middle">0${seed % 10}:24</text></g>`
  const design = [skyline, lines, vinyl, pulse, layers, poster, layers, skyline, pulse, vinyl, lines][seed % 11]
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600" viewBox="0 0 600 600">
    <defs>
      <linearGradient id="sky" x1="0" y1="0" x2=".1" y2="1">
        <stop stop-color="${night}"/><stop offset=".38" stop-color="${dawn}"/><stop offset=".64" stop-color="${light}"/><stop offset="1" stop-color="${night}"/>
      </linearGradient>
      <radialGradient id="halo"><stop stop-color="${light}" stop-opacity=".72"/><stop offset="1" stop-color="${dawn}" stop-opacity="0"/></radialGradient>
      <filter id="grain"><feTurbulence type="fractalNoise" baseFrequency=".65" numOctaves="2" stitchTiles="stitch"/></filter>
    </defs>
    <rect width="600" height="600" fill="url(#sky)"/>
    <circle cx="${x}" cy="${y}" r="235" fill="url(#halo)"/>
    <circle cx="${x}" cy="${y}" r="${seed % 2 ? 127 : 57}" fill="${light}"/>
    ${design}
    <rect width="600" height="600" filter="url(#grain)" opacity=".11"/>
  </svg>`
  return 'data:image/svg+xml;utf8,' + encodeURIComponent(svg)
}
