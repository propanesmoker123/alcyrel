const ITEMS = [
  { id: 'youtube', label: 'YouTube', url: 'https://www.youtube.com/' },
  { id: 'vk', label: 'VK Музыка', url: 'https://vk.ru/' },
  { id: 'spotify', label: 'Spotify', url: 'https://open.spotify.com/' },
  { id: 'sc', label: 'SoundCloud', url: 'https://soundcloud.com/' },
]

let lastAppOnline = false

function render(sessions, syncActive, appOnline, alreadyConnected, loading = false, hasPairing = false) {
  lastAppOnline = Boolean(appOnline)
  const statusEl = document.getElementById('appStatus')
  const connectBtn = document.getElementById('connectBtn')
  if (statusEl) {
    statusEl.className = loading ? 'status' : `status ${appOnline ? 'online' : 'offline'}`
    if (loading) statusEl.textContent = 'Проверяем связь с плеером…'
    else if (!sessions) statusEl.textContent = 'Ошибка связи с плеером'
    else if (!appOnline) statusEl.textContent = 'Плеер не запущен'
    else statusEl.textContent = hasPairing ? 'Плеер ждёт подтверждения' : 'Плеер на связи'
  }
  if (connectBtn) {
    connectBtn.disabled = loading || !appOnline
    connectBtn.textContent = appOnline && hasPairing ? 'Подтвердить вход в Alcyrel' : 'Подключить аккаунты'
  }

  const root = document.getElementById('platforms')
  if (!root) return
  root.textContent = ''
  const inApp = new Set(Array.isArray(alreadyConnected) ? alreadyConnected : [])

  for (const item of ITEMS) {
    const row = document.createElement('div')
    row.className = 'row'

    const icon = document.createElement('span')
    icon.className = `svcIcon svcIcon-${item.id}`
    row.appendChild(icon)

    const meta = document.createElement('span')
    meta.className = 'meta'
    const name = document.createElement('span')
    name.className = 'label'
    name.textContent = item.label
    meta.appendChild(name)

    const hint = document.createElement('span')
    hint.className = 'hint'
    if (loading) {
      hint.textContent = 'Проверяем…'
    } else if (!sessions) {
      hint.textContent = 'Статус неизвестен'
    } else if (item.id === 'youtube' && syncActive) {
      hint.className = 'hint ok'
      hint.textContent = 'Автосинхронизация включена'
    } else if (inApp.has(item.id)) {
      hint.className = 'hint ok'
      hint.textContent = 'Уже в Alcyrel'
    } else if (sessions[item.id]) {
      hint.className = 'hint found'
      hint.textContent = 'Вход найден'
    } else {
      hint.textContent = 'Нет входа'
    }
    meta.appendChild(hint)
    row.appendChild(meta)

    if (!loading && sessions && !sessions[item.id]) {
      const link = document.createElement('a')
      link.className = 'siteLink'
      link.href = item.url
      link.target = '_blank'
      link.rel = 'noreferrer'
      link.textContent = 'Войти'
      const site = document.createElement('span')
      site.className = 'srOnly'
      site.textContent = ` на сайте ${item.label}`
      link.appendChild(site)
      row.appendChild(link)
    }
    root.appendChild(row)
  }
}

document.getElementById('connectBtn')?.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'ALCYREL_OPEN_PAIR_WINDOW' }, () => {
    void chrome.runtime.lastError
    window.close()
  })
})

document.getElementById('openAppBtn')?.addEventListener('click', () => {
  if (lastAppOnline) {
    chrome.runtime.sendMessage({ type: 'ALCYREL_FOCUS_APP' }, () => {
      void chrome.runtime.lastError
      window.close()
    })
  } else {
    chrome.tabs.create({ url: 'nocturne://auth/return' })
    window.close()
  }
})

render({}, false, false, [], true, false)
chrome.runtime.sendMessage({ type: 'ALCYREL_GET_UI_STATE' }, (resp) => {
  const lastErr = chrome.runtime.lastError
  if (!lastErr && resp && resp.ok) {
    render(
      resp.sessions || {},
      Boolean(resp.syncActive),
      Boolean(resp.appOnline),
      resp.alreadyConnected || [],
      false,
      Boolean(resp.pairing),
    )
  } else {
    render(null, false, false, [], false, false)
  }
})
