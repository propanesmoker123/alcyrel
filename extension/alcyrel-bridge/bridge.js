/**
 * Связующий скрипт Alcyrel Мост.
 * Активируется ТОЛЬКО на локальной странице подтверждения http://127.0.0.1:<порт>/alcyrel-pair
 * и мгновенно завершает работу на любых других локальных адресах.
 */
;(() => {
  if (location.protocol !== 'http:' || location.hostname !== '127.0.0.1' || location.pathname !== '/alcyrel-pair') {
    return
  }
  const marker = document.querySelector('meta[name="alcyrel-pair-page"][content="1"]')
  if (!marker) return

  const port = Number(location.port)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return

  function announceReady(sessions) {
    window.postMessage(
      {
        source: 'alcyrel-bridge-ext',
        type: 'ALCYREL_EXT_READY',
        version: '1.1.0',
        sessions: sessions || {},
      },
      location.origin,
    )
  }

  chrome.runtime.sendMessage({ type: 'ALCYREL_PROBE_SESSIONS' }, (resp) => {
    if (chrome.runtime.lastError || !resp || !resp.ok) return
    announceReady(resp.sessions)
  })

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin) return
    const data = event.data
    if (!data || data.source !== 'alcyrel-pair-page') return

    if (data.type === 'ALCYREL_PAGE_PING') {
      chrome.runtime.sendMessage({ type: 'ALCYREL_PROBE_SESSIONS' }, (resp) => {
        if (chrome.runtime.lastError || !resp || !resp.ok) return
        announceReady(resp.sessions)
      })
      return
    }

    if (data.type === 'ALCYREL_PAGE_CONFIRM') {
      chrome.runtime.sendMessage(
        {
          type: 'ALCYREL_SUBMIT_PAIRING',
          port,
          token: data.token,
          platforms: data.platforms,
        },
        (resp) => {
          const fallbackErr = chrome.runtime.lastError ? chrome.runtime.lastError.message : null
          window.postMessage(
            {
              source: 'alcyrel-bridge-ext',
              type: 'ALCYREL_EXT_RESULT',
              ok: Boolean(resp && resp.ok),
              results: resp && resp.results ? resp.results : null,
              returnUrl: resp && resp.returnUrl ? resp.returnUrl : null,
              error: (resp && resp.error) || fallbackErr || null,
            },
            location.origin,
          )
        },
      )
    }
  })
})()
