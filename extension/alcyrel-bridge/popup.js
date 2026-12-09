const ITEMS = [
  { id: 'youtube', label: 'YouTube', url: 'https://www.youtube.com/' },
  { id: 'vk', label: 'VK Музыка', url: 'https://vk.ru/' },
  { id: 'spotify', label: 'Spotify', url: 'https://open.spotify.com/' },
  { id: 'sc', label: 'SoundCloud', url: 'https://soundcloud.com/' },
]

function render(sessions, syncActive) {
  const root = document.getElementById('platforms')
  if (!root) return
  root.textContent = ''
  for (const item of ITEMS) {
    const row = document.createElement('div')
    row.className = 'row'

    const name = document.createElement('span')
    name.className = 'name'
    name.textContent = item.label
    row.appendChild(name)

    if (sessions && sessions[item.id]) {
      const ok = document.createElement('span')
      ok.className = 'badge ok'
      ok.textContent = item.id === 'youtube' && syncActive ? 'Автосинк ✓' : 'Вход выполнен'
      row.appendChild(ok)
    } else {
      const link = document.createElement('a')
      link.className = 'badge'
      link.href = item.url
      link.target = '_blank'
      link.rel = 'noreferrer'
      link.textContent = 'Открыть сайт ↗'
      row.appendChild(link)
    }
    root.appendChild(row)
  }
}

render({}, false)
chrome.runtime.sendMessage({ type: 'ALCYREL_PROBE_SESSIONS' }, (resp) => {
  if (resp && resp.ok && resp.sessions) {
    render(resp.sessions, Boolean(resp.syncActive))
  }
})
