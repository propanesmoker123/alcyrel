const PLATFORMS = [
  { id: 'youtube', name: 'YouTube', url: 'https://www.youtube.com/' },
  { id: 'vk', name: 'VK Музыка', url: 'https://vk.ru/' },
  { id: 'spotify', name: 'Spotify', url: 'https://open.spotify.com/' },
  { id: 'sc', name: 'SoundCloud', url: 'https://soundcloud.com/' },
]

let state = {
  appOnline: false,
  sessions: {},
  alreadyConnected: [],
  pairing: null,
  selected: {},
  userTouched: {},
  outcomes: {},
  submitting: false,
  closing: false,
}

let loadSeq = 0
let lastRefreshAt = 0
let autoCloseTimer = null
let reloadAfterSubmit = false

function clearAutoCloseTimer() {
  if (autoCloseTimer !== null) {
    clearTimeout(autoCloseTimer)
    autoCloseTimer = null
  }
}

function setFeedback(text, isOk = false) {
  const el = document.getElementById('feedback')
  if (!el) return
  if (!text) {
    el.hidden = true
    el.textContent = ''
    el.className = 'feedback'
    return
  }
  el.hidden = false
  el.textContent = text
  el.className = isOk ? 'feedback ok' : 'feedback'
}

function computeInitialSelection(uiState) {
  const sel = {}
  const requested =
    uiState.pairing && Array.isArray(uiState.pairing.platforms) && uiState.pairing.platforms.length > 0
      ? new Set(uiState.pairing.platforms)
      : null
  const inApp = new Set(Array.isArray(uiState.alreadyConnected) ? uiState.alreadyConnected : [])
  const sessions = uiState.sessions || {}

  for (const p of PLATFORMS) {
    if (requested) {
      sel[p.id] = requested.has(p.id) && Boolean(sessions[p.id])
    } else {
      sel[p.id] = Boolean(sessions[p.id]) && !inApp.has(p.id)
    }
  }
  // If user explicitly asked for platforms that aren't signed in yet, still keep requested selection visible
  if (!Object.values(sel).some(Boolean) && requested) {
    for (const p of PLATFORMS) {
      sel[p.id] = requested.has(p.id)
    }
  }
  return sel
}

function render(statusUnknown = false) {
  const list = document.getElementById('list')
  const btn = document.getElementById('confirmBtn')
  const subtitle = document.getElementById('subtitle')
  if (!list || !btn) return

  if (subtitle) {
    subtitle.className = state.appOnline ? 'sub' : 'sub offline'
    if (statusUnknown) subtitle.textContent = 'Проверьте связь с плеером и нажмите «Повторить»'
    else if (!state.appOnline) subtitle.textContent = 'Запустите Alcyrel и нажмите «Повторить»'
    else subtitle.textContent = 'Выберите площадки для входа через Chrome'
  }

  list.textContent = ''
  const inApp = new Set(state.alreadyConnected || [])

  for (const p of PLATFORMS) {
    const signedIn = Boolean(state.sessions[p.id])
    const connected = inApp.has(p.id)
    const outcome = state.outcomes[p.id]
    const checked = Boolean(state.selected[p.id])

    const card = document.createElement('div')
    card.className = 'card'

    const cb = document.createElement('input')
    cb.id = `platform-${p.id}`
    cb.type = 'checkbox'
    cb.checked = checked
    cb.disabled = state.submitting || state.closing
    cb.addEventListener('change', () => {
      state.selected[p.id] = cb.checked
      state.userTouched[p.id] = true
      setFeedback('')
      // Keep the focused checkbox in place when Space toggles a service.
      updateConfirmButton(btn)
    })
    card.appendChild(cb)

    const meta = document.createElement('label')
    meta.htmlFor = cb.id
    meta.className = 'meta'

    const name = document.createElement('span')
    name.className = 'label'
    name.textContent = p.name
    meta.appendChild(name)

    const hint = document.createElement('span')
    if (statusUnknown) {
      hint.className = 'hint'
      hint.textContent = 'Статус неизвестен'
    } else if (outcome && outcome.status === 'connected') {
      hint.className = 'hint ok'
      hint.textContent = outcome.accountName ? `Подключено · ${outcome.accountName}` : 'Подключено'
    } else if (outcome && outcome.status === 'error') {
      hint.className = 'hint err'
      hint.textContent = outcome.error || 'Ошибка подключения'
    } else if (outcome && outcome.status === 'not-signed-in') {
      hint.className = 'hint missing'
      hint.textContent = 'Войдите на сайте в этом браузере'
    } else if (connected) {
      hint.className = 'hint ok'
      hint.textContent = signedIn ? 'Уже в Alcyrel · можно обновить' : 'Уже в Alcyrel'
    } else if (signedIn) {
      hint.className = 'hint found'
      hint.textContent = 'Вход в браузере найден'
    } else {
      hint.className = 'hint'
      hint.textContent = 'Нет входа'
    }
    meta.appendChild(hint)
    card.appendChild(meta)

    const icon = document.createElement('span')
    icon.className = `svcIcon svcIcon-${p.id}`
    card.appendChild(icon)

    if (!statusUnknown && !signedIn) {
      const link = document.createElement('a')
      link.className = 'siteLink'
      link.href = p.url
      link.target = '_blank'
      link.rel = 'noreferrer'
      link.textContent = 'Войти'
      const site = document.createElement('span')
      site.className = 'srOnly'
      site.textContent = ` на сайте ${p.name}`
      link.appendChild(site)
      card.appendChild(link)
    }

    list.appendChild(card)
  }

  updateConfirmButton(btn)
}

function updateConfirmButton(btn) {
  const chosenCount = PLATFORMS.filter((p) => state.selected[p.id]).length
  btn.disabled = state.submitting || state.closing || (state.appOnline && chosenCount === 0)
  btn.textContent = state.closing
    ? 'Готово ✓'
    : state.submitting
      ? 'Подключаю…'
      : !state.appOnline
        ? 'Повторить'
        : chosenCount > 0
          ? `Подключить выбранные (${chosenCount})`
          : 'Выберите площадки'
}

function loadState(preserveSelection = false) {
  const seq = ++loadSeq
  chrome.runtime.sendMessage({ type: 'ALCYREL_GET_UI_STATE' }, (resp) => {
    const lastErr = chrome.runtime.lastError
    if (seq !== loadSeq) return
    if (lastErr || !resp || !resp.ok) {
      setFeedback((resp && resp.error) || 'Не удалось получить статус браузера.')
      render(!state.appOnline)
      return
    }
    const prevSessions = state.sessions || {}
    state.appOnline = Boolean(resp.appOnline)
    state.sessions = resp.sessions || {}
    state.alreadyConnected = Array.isArray(resp.alreadyConnected) ? resp.alreadyConnected : []
    state.pairing = resp.pairing || null
    if (!preserveSelection) {
      state.userTouched = {}
      state.outcomes = {}
      state.selected = computeInitialSelection(resp)
      setFeedback('')
    } else {
      let newlySignedIn = false
      for (const p of PLATFORMS) {
        if (!prevSessions[p.id] && state.sessions[p.id]) {
          newlySignedIn = true
          if (state.outcomes[p.id] && state.outcomes[p.id].status !== 'connected') {
            delete state.outcomes[p.id]
          }
          if (!state.userTouched[p.id]) {
            state.selected[p.id] = true
          }
        }
      }
      if (newlySignedIn) {
        setFeedback('')
      }
    }
    render()
  })
}

document.getElementById('confirmBtn')?.addEventListener('click', () => {
  if (state.submitting || state.closing) return
  if (!state.appOnline) {
    loadState(false)
    return
  }
  const chosen = PLATFORMS.filter((p) => state.selected[p.id]).map((p) => p.id)
  if (chosen.length === 0) return

  clearAutoCloseTimer()
  reloadAfterSubmit = false
  state.submitting = true
  state.outcomes = {}
  setFeedback('')
  render()

  chrome.runtime.sendMessage(
    {
      type: 'ALCYREL_SUBMIT_PAIRING',
      pairId: state.pairing && typeof state.pairing.pairId === 'number' ? state.pairing.pairId : null,
      platforms: chosen,
    },
    (resp) => {
      const lastErr = chrome.runtime.lastError
      state.submitting = false
      const pendingReload = reloadAfterSubmit
      reloadAfterSubmit = false
      if (lastErr || !resp || !resp.ok) {
        state.pairing = null
        setFeedback((resp && resp.error) || 'Не удалось передать сессию в Alcyrel.')
        if (pendingReload) {
          loadState(false)
        } else {
          render()
        }
        return
      }
      state.pairing = null
      const results = Array.isArray(resp.results) ? resp.results : []
      let connected = 0
      let failed = 0
      for (const r of results) {
        state.outcomes[r.platform] = r
        if (r.status === 'connected') connected += 1
        else failed += 1
      }
      if (pendingReload) {
        loadState(false)
        return
      }
      if (connected > 0 && failed === 0) {
        state.closing = true
        render()
        setFeedback(`Готово! Подключено площадок: ${connected}. Окно закроется автоматически.`, true)
        clearAutoCloseTimer()
        autoCloseTimer = setTimeout(() => {
          autoCloseTimer = null
          window.close()
        }, 1400)
      } else if (connected > 0 && failed > 0) {
        render()
        setFeedback(`Подключено: ${connected}, с ошибкой: ${failed}. Проверьте детали выше и повторите при необходимости.`)
      } else {
        render()
        setFeedback('Не найден активный вход ни на одной выбранной площадке. Войдите на сайте и повторите.')
      }
    },
  )
})

document.getElementById('cancelBtn')?.addEventListener('click', () => {
  clearAutoCloseTimer()
  const pairId = state.pairing && typeof state.pairing.pairId === 'number' ? state.pairing.pairId : null
  chrome.runtime.sendMessage({ type: 'ALCYREL_CANCEL_PAIRING', pairId }, () => {
    void chrome.runtime.lastError
    window.close()
  })
})

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'ALCYREL_PAIR_UPDATED') {
    clearAutoCloseTimer()
    state.closing = false
    if (state.submitting) {
      reloadAfterSubmit = true
    } else {
      loadState(false)
    }
  }
})

function refreshOnFocus() {
  if (state.submitting || state.closing) return
  const now = Date.now()
  if (now - lastRefreshAt < 250) return
  lastRefreshAt = now
  loadState(true)
}

window.addEventListener('focus', refreshOnFocus)
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refreshOnFocus()
})

loadState(false)
