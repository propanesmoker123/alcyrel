/**
 * Alcyrel Мост v1.2.2 — защищённый помощник входа и автосинка YouTube для настольного плеера Alcyrel.
 *
 * Архитектура безопасности:
 * 1. Только Chrome Native Messaging (`com.nocturne.player`) — никаких локальных HTTP-серверов,
 *    никакого доступа к `127.0.0.1` и никаких content scripts на веб-страницах.
 * 2. Расширение НЕ имеет доступа к `accounts.google.com`, почте, паролям или `<all_urls>`.
 * 3. Передача сессий выполняется ТОЛЬКО после явного клика пользователя внутри собственных
 *    защищённых страниц расширения (`pair.html` / `popup.html`).
 * 4. При выходе из YouTube в Alcyrel фоновая синхронизация немедленно отключается.
 */

const EXT_VERSION = '1.2.2'
const NATIVE_HOST_NAME = 'com.nocturne.player'
const SYNC_STORAGE_KEY = 'alcyrel_native_sync_v2'
const LEGACY_SYNC_STORAGE_KEY = 'alcyrel_sync_v1'
const SESSION_STATE_KEY = 'alcyrel_sw_session_v1'
const HEARTBEAT_ALARM_NAME = 'alcyrel-native-heartbeat'
const LEGACY_HEARTBEAT_ALARM_NAME = 'alcyrel-sync-heartbeat'

const YT_ROTATING_COOKIES = new Set([
  '__Secure-1PSIDTS',
  '__Secure-3PSIDTS',
  'SIDCC',
  '__Secure-1PSIDCC',
  '__Secure-3PSIDCC',
  'SAPISID',
  '__Secure-1PAPISID',
  '__Secure-3PAPISID',
  'SID',
  '__Secure-1PSID',
  '__Secure-3PSID',
  'LOGIN_INFO',
])

const PLATFORM_RULES = {
  youtube: {
    urls: ['https://www.youtube.com/', 'https://music.youtube.com/'],
    domains: ['youtube.com', 'www.youtube.com', 'music.youtube.com'],
    authNames: ['SAPISID', '__Secure-3PAPISID', '__Secure-1PAPISID'],
  },
  vk: {
    urls: [
      'https://vk.ru/',
      'https://login.vk.ru/',
      'https://id.vk.ru/',
      'https://vk.com/',
      'https://login.vk.com/',
      'https://id.vk.com/',
    ],
    domains: ['vk.ru', 'login.vk.ru', 'id.vk.ru', 'vk.com', 'login.vk.com', 'id.vk.com'],
    authNames: ['remixnsid', 'remixsid', 'p'],
  },
  spotify: {
    urls: ['https://open.spotify.com/', 'https://accounts.spotify.com/', 'https://www.spotify.com/'],
    domains: ['spotify.com', 'open.spotify.com', 'accounts.spotify.com', 'www.spotify.com'],
    authNames: ['sp_dc'],
  },
  sc: {
    urls: [
      'https://soundcloud.com/',
      'https://secure.soundcloud.com/',
      'https://api-auth.soundcloud.com/',
    ],
    domains: [
      'soundcloud.com',
      'www.soundcloud.com',
      'secure.soundcloud.com',
      'api-auth.soundcloud.com',
    ],
    authNames: ['oauth_token', 'oauth_refresh_token'],
  },
}

let nativePort = null
let appOnline = false
let appAlreadyConnected = []
let pendingPair = null
let pairStateEpoch = 0
let pairWindowId = null
let pairTabId = null
let openingPairWindow = null
let pairWindowNeedsNotify = false
const activePairSubmits = new Set()
let nextReqSeq = 1
const pendingRequests = new Map()
let syncInFlight = false
let cookieDebounceTimer = null
let offlineStrikes = 0
let offlineCooldownUntil = 0
let sessionRestored = false
let sessionRestorePromise = null

function saveSwSessionState() {
  try {
    if (chrome.storage && chrome.storage.session && typeof chrome.storage.session.set === 'function') {
      return chrome.storage.session.set({
        [SESSION_STATE_KEY]: {
          pairWindowId,
          pairTabId,
          pendingPair,
          appAlreadyConnected,
          offlineStrikes,
          offlineCooldownUntil,
        },
      }).catch(() => {})
    }
  } catch {
    // ignore when chrome.storage.session is unavailable
  }
  return Promise.resolve()
}

function restoreSwSessionState() {
  if (sessionRestored) return Promise.resolve()
  if (sessionRestorePromise) return sessionRestorePromise
  sessionRestorePromise = (async () => {
    try {
      if (!chrome.storage || !chrome.storage.session || typeof chrome.storage.session.get !== 'function') return
      const data = await chrome.storage.session.get([SESSION_STATE_KEY])
      const saved = data && data[SESSION_STATE_KEY]
      if (!saved || typeof saved !== 'object') return
      if (pairWindowId === null && typeof saved.pairWindowId === 'number') pairWindowId = saved.pairWindowId
      if (pairTabId === null && typeof saved.pairTabId === 'number') pairTabId = saved.pairTabId
      if (pendingPair === null && saved.pendingPair && typeof saved.pendingPair === 'object') pendingPair = saved.pendingPair
      if (appAlreadyConnected.length === 0 && Array.isArray(saved.appAlreadyConnected)) appAlreadyConnected = saved.appAlreadyConnected
      if (offlineStrikes === 0 && typeof saved.offlineStrikes === 'number') offlineStrikes = saved.offlineStrikes
      if (offlineCooldownUntil === 0 && typeof saved.offlineCooldownUntil === 'number') offlineCooldownUntil = saved.offlineCooldownUntil
    } catch {
      // ignore
    } finally {
      sessionRestored = true
      sessionRestorePromise = null
    }
  })()
  return sessionRestorePromise
}

function recordAppOffline(syncEnabled) {
  sessionRestored = true
  offlineStrikes = Math.min(6, offlineStrikes + 1)
  const minutes = syncEnabled
    ? (offlineStrikes <= 1 ? 1 : 2)
    : (offlineStrikes <= 1 ? 5 : 15)
  offlineCooldownUntil = Date.now() + minutes * 60_000
  return saveSwSessionState()
}

function recordAppOnline() {
  sessionRestored = true
  offlineStrikes = 0
  offlineCooldownUntil = 0
  return saveSwSessionState()
}

function isAllowedCookieDomain(platform, rawDomain) {
  if (typeof rawDomain !== 'string') return false
  const bare = rawDomain.trim().replace(/^\.+/, '').toLowerCase()
  const rule = PLATFORM_RULES[platform]
  if (!rule) return false
  return rule.domains.includes(bare)
}

function normalizeSameSite(sameSite) {
  if (sameSite === 'strict') return 'Strict'
  if (sameSite === 'lax') return 'Lax'
  if (sameSite === 'no_restriction') return 'None'
  return undefined
}

async function collectPlatformCookies(platform) {
  const rule = PLATFORM_RULES[platform]
  if (!rule) return []
  const seen = new Map()
  for (const url of rule.urls) {
    let list = []
    try {
      list = await chrome.cookies.getAll({ url })
    } catch {
      list = []
    }
    for (const c of list) {
      if (!isAllowedCookieDomain(platform, c.domain)) continue
      const key = `${c.domain}|${c.path || '/'}|${c.name}`
      if (!seen.has(key)) {
        seen.set(key, {
          name: c.name,
          value: c.value,
          domain: c.hostOnly
            ? c.domain.replace(/^\.+/, '')
            : c.domain.startsWith('.')
              ? c.domain
              : `.${c.domain}`,
          path: c.path || '/',
          secure: Boolean(c.secure),
          httpOnly: Boolean(c.httpOnly),
          session: Boolean(c.session),
          expires: typeof c.expirationDate === 'number' ? c.expirationDate : -1,
          sameSite: normalizeSameSite(c.sameSite),
        })
      }
    }
  }
  return Array.from(seen.values())
}

const SC_MODERN_HOSTS = new Set(['secure.soundcloud.com', 'api-auth.soundcloud.com'])
const hasScModernSession = (cookies) =>
  cookies.some((c) => {
    const bare = String(c.domain || '').replace(/^\.+/, '').toLowerCase()
    return SC_MODERN_HOSTS.has(bare) && Boolean(c.value)
  })

async function probeSignedInMap() {
  const result = {}
  for (const [platform, rule] of Object.entries(PLATFORM_RULES)) {
    const cookies = await collectPlatformCookies(platform)
    const byName = cookies.some((c) => rule.authNames.includes(c.name) && Boolean(c.value))
    result[platform] = platform === 'sc' ? byName || hasScModernSession(cookies) : byName
  }
  return result
}

/**
 * Only the extension's own trusted UI pages (`popup.html` and `pair.html`) may message
 * the service worker. Web pages and external extensions are unconditionally rejected.
 */
function isTrustedExtensionUiSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false
  const expectedOrigin = new URL(chrome.runtime.getURL('popup.html')).origin
  const isUiUrl = (raw) => {
    if (typeof raw !== 'string') return false
    try {
      const u = new URL(raw)
      return u.origin === expectedOrigin && (u.pathname === '/popup.html' || u.pathname === '/pair.html')
    } catch {
      return false
    }
  }
  if (!sender.tab) {
    return !sender.url || isUiUrl(sender.url)
  }
  return isUiUrl(sender.url)
}

function hashYouTubeAuthCookies(cookies) {
  const parts = cookies
    .filter((c) => YT_ROTATING_COOKIES.has(c.name) && c.value)
    .map((c) => `${c.domain}|${c.name}=${c.value}`)
    .sort()
  if (parts.length === 0) return ''
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  const str = parts.join('\n')
  for (let i = 0; i < str.length; i += 1) {
    const ch = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ ((ch + i) & 0xff), 0x85ebca6b) >>> 0
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`
}

async function loadSyncState() {
  try {
    const data = await chrome.storage.local.get([SYNC_STORAGE_KEY, LEGACY_SYNC_STORAGE_KEY])
    if (data && data[LEGACY_SYNC_STORAGE_KEY]) {
      await chrome.storage.local.remove(LEGACY_SYNC_STORAGE_KEY).catch(() => {})
    }
    const cfg = data && data[SYNC_STORAGE_KEY]
    if (!cfg || !cfg.enabled) return null
    return { enabled: true, lastHash: typeof cfg.lastHash === 'string' ? cfg.lastHash : '' }
  } catch {
    return null
  }
}

async function saveSyncState(state) {
  try {
    await chrome.storage.local.set({ [SYNC_STORAGE_KEY]: state })
  } catch {
    // ignore storage errors
  }
}

async function clearSyncState() {
  try {
    await chrome.storage.local.remove([SYNC_STORAGE_KEY, LEGACY_SYNC_STORAGE_KEY])
  } catch {
    // ignore
  }
}

async function ensureHeartbeatAlarm() {
  try {
    if (typeof chrome.alarms.clear === 'function') {
      await chrome.alarms.clear(LEGACY_HEARTBEAT_ALARM_NAME)
    }
    const existing = await chrome.alarms.get(HEARTBEAT_ALARM_NAME)
    if (!existing) {
      chrome.alarms.create(HEARTBEAT_ALARM_NAME, { periodInMinutes: 1 })
    }
  } catch {
    // ignore
  }
}

function rejectAllPending(reason) {
  for (const [, entry] of pendingRequests.entries()) {
    clearTimeout(entry.timer)
    entry.reject(new Error(reason))
  }
  pendingRequests.clear()
}

function openOrFocusPairWindow() {
  if (openingPairWindow) {
    pairWindowNeedsNotify = true
    return openingPairWindow
  }
  pairWindowNeedsNotify = false
  openingPairWindow = (async () => {
    await restoreSwSessionState()
    const url = chrome.runtime.getURL('pair.html')
    if (pairWindowId !== null) {
      try {
        const existing = await chrome.windows.get(pairWindowId)
        const patch = { focused: true, drawAttention: true }
        if (existing && existing.state === 'minimized') {
          patch.state = 'normal'
        }
        await chrome.windows.update(pairWindowId, patch)
        chrome.runtime.sendMessage({ type: 'ALCYREL_PAIR_UPDATED', pairing: pendingPair, alreadyConnected: appAlreadyConnected }).catch(() => {})
        return
      } catch {
        pairWindowId = null
      }
    }
    if (pairTabId !== null) {
      try {
        await chrome.tabs.update(pairTabId, { active: true })
        chrome.runtime.sendMessage({ type: 'ALCYREL_PAIR_UPDATED', pairing: pendingPair, alreadyConnected: appAlreadyConnected }).catch(() => {})
        return
      } catch {
        pairTabId = null
      }
    }
    try {
      const win = await chrome.windows.create({
        url,
        type: 'popup',
        width: 448,
        height: 610,
        focused: true,
      })
      if (win && typeof win.id === 'number') {
        pairWindowId = win.id
        saveSwSessionState()
      }
    } catch {
      // Fallback to a tab if popup window creation is restricted
      try {
        const tab = await chrome.tabs.create({ url, active: true })
        if (tab && typeof tab.id === 'number') {
          pairTabId = tab.id
          saveSwSessionState()
        }
      } catch {
        // ignore
      }
    }
  })().finally(() => {
    openingPairWindow = null
    if (pairWindowNeedsNotify) {
      pairWindowNeedsNotify = false
      chrome.runtime.sendMessage({ type: 'ALCYREL_PAIR_UPDATED', pairing: pendingPair, alreadyConnected: appAlreadyConnected }).catch(() => {})
    }
  })
  return openingPairWindow
}

async function closePairWindowIfOpen() {
  await restoreSwSessionState()
  let changed = false
  if (pairWindowId !== null) {
    const id = pairWindowId
    pairWindowId = null
    changed = true
    try {
      await chrome.windows.remove(id)
    } catch {
      // already closed
    }
  }
  if (pairTabId !== null) {
    const tid = pairTabId
    pairTabId = null
    changed = true
    try {
      await chrome.tabs.remove(tid)
    } catch {
      // already closed
    }
  }
  if (changed) {
    await saveSwSessionState()
  }
}

function setPendingPair(next) {
  pendingPair = next
  pairStateEpoch += 1
  saveSwSessionState()
}

function markPairSubmitDismissed(pairId) {
  let inFlight = false
  for (const entry of activePairSubmits) {
    if (entry.pairId === pairId) {
      entry.dismissed = true
      inFlight = true
    }
  }
  return inFlight
}

function cancelPendingPairOnDismiss() {
  if (!pendingPair) return
  const pairId = typeof pendingPair.pairId === 'number' ? pendingPair.pairId : null
  setPendingPair(null)
  if (pairId === null) {
    return
  }
  if (markPairSubmitDismissed(pairId)) {
    return
  }
  if (appOnline || nativePort) {
    sendNativeRequest({ type: 'pair_cancel', pairId }, 3000).catch(() => {})
  }
}

chrome.windows.onRemoved.addListener((winId) => {
  restoreSwSessionState()
    .then(() => {
      if (winId === pairWindowId) {
        pairWindowId = null
        saveSwSessionState()
        cancelPendingPairOnDismiss()
      }
    })
    .catch(() => {})
})

if (chrome.tabs && chrome.tabs.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    restoreSwSessionState()
      .then(() => {
        if (tabId === pairTabId) {
          pairTabId = null
          saveSwSessionState()
          cancelPendingPairOnDismiss()
        }
      })
      .catch(() => {})
  })
}

function handleNativeMessage(msg) {
  if (!msg || typeof msg !== 'object') return

  if (msg.type === 'app_offline' || msg.type === 'bridge_rejected') {
    appOnline = false
    setPendingPair(null)
    rejectAllPending(msg.type === 'bridge_rejected' ? 'Проверка безопасности моста Alcyrel не пройдена.' : 'Alcyrel не запущен.')
    loadSyncState().then((cfg) => recordAppOffline(Boolean(cfg && cfg.enabled))).catch(() => recordAppOffline(false))
    if (nativePort) {
      try {
        nativePort.disconnect()
      } catch {
        // ignore
      }
      nativePort = null
    }
    return
  }

  if (msg.reqId && pendingRequests.has(msg.reqId)) {
    const entry = pendingRequests.get(msg.reqId)
    pendingRequests.delete(msg.reqId)
    clearTimeout(entry.timer)
    entry.resolve(msg)
  }

  if (msg.type === 'hello') {
    appOnline = true
    recordAppOnline()
    if (Array.isArray(msg.alreadyConnected)) {
      appAlreadyConnected = msg.alreadyConnected
    }
    if (msg.syncActive === true) {
      loadSyncState()
        .then(async (cur) => {
          if (!cur) await saveSyncState({ enabled: true, lastHash: '' })
          await pushYouTubeSync(Boolean(msg.needSync))
        })
        .catch(() => {})
    } else if (msg.syncActive === false) {
      clearSyncState()
    }
    if (msg.pairing && typeof msg.pairing === 'object') {
      setPendingPair(msg.pairing)
      openOrFocusPairWindow()
    }
    return
  }

  if (msg.type === 'open_pair') {
    appOnline = true
    recordAppOnline()
    setPendingPair({
      pairId: msg.pairId,
      platforms: Array.isArray(msg.platforms) ? msg.platforms : [],
      alreadyConnected: Array.isArray(msg.alreadyConnected) ? msg.alreadyConnected : [],
    })
    appAlreadyConnected = pendingPair.alreadyConnected
    openOrFocusPairWindow()
    return
  }

  if (msg.type === 'cancel_pair') {
    if (!pendingPair || !msg.pairId || pendingPair.pairId === msg.pairId) {
      setPendingPair(null)
      closePairWindowIfOpen()
    }
    return
  }

  if (msg.type === 'sync_revoked') {
    clearSyncState()
    return
  }

  if (msg.type === 'request_sync') {
    pushYouTubeSync(true)
  }
}

function ensureNativePort() {
  if (nativePort) return nativePort
  try {
    const port = chrome.runtime.connectNative(NATIVE_HOST_NAME)
    nativePort = port
    let receivedOfflineMsg = false
    port.onMessage.addListener((msg) => {
      if (msg && (msg.type === 'app_offline' || msg.type === 'bridge_rejected')) {
        receivedOfflineMsg = true
      }
      handleNativeMessage(msg)
    })
    port.onDisconnect.addListener(() => {
      const wasOnline = appOnline
      if (nativePort === port) {
        nativePort = null
      }
      appOnline = false
      rejectAllPending('Не удалось связаться с Alcyrel. Убедитесь, что плеер запущен.')
      if (!wasOnline && !receivedOfflineMsg) {
        loadSyncState().then((cfg) => recordAppOffline(Boolean(cfg && cfg.enabled))).catch(() => recordAppOffline(false))
      }
    })
    return port
  } catch {
    nativePort = null
    appOnline = false
    return null
  }
}

function sendNativeRequest(payload, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const port = ensureNativePort()
    if (!port) {
      reject(new Error('Не удалось связаться с Alcyrel. Убедитесь, что плеер запущен.'))
      return
    }
    const reqId = `r${Date.now()}_${nextReqSeq++}`
    const timer = setTimeout(() => {
      pendingRequests.delete(reqId)
      reject(new Error('Превышено время ожидания ответа от Alcyrel.'))
    }, timeoutMs)
    pendingRequests.set(reqId, { resolve, reject, timer })
    try {
      port.postMessage({ ...payload, reqId })
    } catch {
      clearTimeout(timer)
      pendingRequests.delete(reqId)
      reject(new Error('Канал связи с Alcyrel закрыт.'))
    }
  })
}

async function pushYouTubeSync(force) {
  if (syncInFlight) return
  const cfg = await loadSyncState()
  if (!cfg || !cfg.enabled) return
  syncInFlight = true
  try {
    const cookies = await collectPlatformCookies('youtube')
    const hasAuth = cookies.some((c) => PLATFORM_RULES.youtube.authNames.includes(c.name) && Boolean(c.value))
    if (!hasAuth) return

    const hash = hashYouTubeAuthCookies(cookies)
    if (!force && cfg.lastHash && cfg.lastHash === hash) return

    const reply = await sendNativeRequest({ type: 'sync_push', youtube: cookies }, 20000)
    if (reply && reply.revoked) {
      await clearSyncState()
      return
    }
    if (reply && reply.ok && reply.synced) {
      await saveSyncState({ enabled: true, lastHash: hash })
    }
  } catch {
    // Alcyrel is closed or unreachable — stay silent
  } finally {
    syncInFlight = false
  }
}

async function pollNativeHost() {
  await ensureHeartbeatAlarm()
  await restoreSwSessionState()
  const cfg = await loadSyncState()
  const syncEnabled = Boolean(cfg && cfg.enabled)
  // Avoid spawning Alcyrel.exe every minute while backing off after recent offline probes.
  // With YouTube sync enabled, probes back off up to 2 min (matching Alcyrel's startup wait);
  // without sync enabled, probes back off to 5-15 min so pairing still recovers automatically.
  if (!appOnline && !nativePort && Date.now() < offlineCooldownUntil) {
    return
  }
  try {
    const reply = await sendNativeRequest({ type: 'sync_status', extVersion: EXT_VERSION }, 8000)
    if (!reply || !reply.ok) return
    appOnline = true
    recordAppOnline()
    if (reply.revoked || !reply.syncActive) {
      await clearSyncState()
      return
    }
    if (!cfg) {
      await saveSyncState({ enabled: true, lastHash: '' })
    }
    await pushYouTubeSync(Boolean(reply.needSync))
  } catch {
    recordAppOffline(syncEnabled)
  }
}

chrome.cookies.onChanged.addListener((changeInfo) => {
  if (!changeInfo || changeInfo.removed || !changeInfo.cookie) return
  const c = changeInfo.cookie
  if (!YT_ROTATING_COOKIES.has(c.name) || !isAllowedCookieDomain('youtube', c.domain)) return
  if (cookieDebounceTimer !== null) {
    clearTimeout(cookieDebounceTimer)
  }
  cookieDebounceTimer = setTimeout(async () => {
    cookieDebounceTimer = null
    await restoreSwSessionState()
    const cfg = await loadSyncState()
    if (!cfg || !cfg.enabled) return
    if (!appOnline && !nativePort && Date.now() < offlineCooldownUntil) return
    await pushYouTubeSync(false)
  }, 2000)
})

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm && alarm.name === HEARTBEAT_ALARM_NAME) {
    pollNativeHost()
  }
})

chrome.runtime.onStartup.addListener(() => {
  ensureHeartbeatAlarm()
  recordAppOnline().then(() => pollNativeHost()).catch(() => {})
})

chrome.runtime.onInstalled.addListener(() => {
  ensureHeartbeatAlarm()
  recordAppOnline().then(() => pollNativeHost()).catch(() => {})
})

// Establish Native Messaging channel on service worker wakeup unless backed off from a recent offline probe.
ensureHeartbeatAlarm()
if (chrome.storage && chrome.storage.session && typeof chrome.storage.session.get === 'function') {
  restoreSwSessionState()
    .then(async () => {
      if (Date.now() < offlineCooldownUntil) return
      const cfg = await loadSyncState()
      const syncEnabled = Boolean(cfg && cfg.enabled)
      if (!syncEnabled && offlineStrikes > 0) return
      ensureNativePort()
    })
    .catch(() => {})
} else if (Date.now() >= offlineCooldownUntil) {
  ensureNativePort()
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isTrustedExtensionUiSender(sender) || !message || typeof message !== 'object') {
    sendResponse({ ok: false, error: 'Недоверенный источник запроса.' })
    return false
  }

  if (message.type === 'ALCYREL_GET_UI_STATE') {
    ;(async () => {
      await restoreSwSessionState()
      const [sessions, syncCfg] = await Promise.all([probeSignedInMap(), loadSyncState()])
      const pairEpochBefore = pairStateEpoch
      let liveState = null
      try {
        liveState = await sendNativeRequest({ type: 'get_state', extVersion: EXT_VERSION }, 5000)
        if (liveState && liveState.ok) {
          appOnline = true
          recordAppOnline()
          if (Array.isArray(liveState.alreadyConnected)) {
            appAlreadyConnected = liveState.alreadyConnected
          }
          if (pairStateEpoch === pairEpochBefore) {
            pendingPair = liveState.pairing || null
            saveSwSessionState()
          }
          if (!liveState.syncActive && syncCfg) {
            await clearSyncState()
          }
        }
      } catch {
        appOnline = false
      }
      const syncActive = liveState && liveState.ok ? Boolean(liveState.syncActive) : Boolean(syncCfg)
      sendResponse({
        ok: true,
        version: EXT_VERSION,
        appOnline,
        sessions,
        syncActive,
        pairing: pendingPair,
        alreadyConnected: appAlreadyConnected,
      })
    })().catch(() => {
      sendResponse({ ok: false, error: 'Не удалось проверить состояние Alcyrel.' })
    })
    return true
  }

  if (message.type === 'ALCYREL_OPEN_PAIR_WINDOW') {
    openOrFocusPairWindow()
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }))
    return true
  }

  if (message.type === 'ALCYREL_FOCUS_APP') {
    sendNativeRequest({ type: 'focus_app' }, 4000)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }))
    return true
  }

  if (message.type === 'ALCYREL_CANCEL_PAIRING') {
    ;(async () => {
      await restoreSwSessionState()
      const pairId =
        typeof message.pairId === 'number'
          ? message.pairId
          : pendingPair && typeof pendingPair.pairId === 'number'
            ? pendingPair.pairId
            : null
      if (pendingPair && (pairId === null ? typeof pendingPair.pairId !== 'number' : pendingPair.pairId === pairId)) {
        setPendingPair(null)
      }
      if (pairId === null || markPairSubmitDismissed(pairId)) {
        sendResponse({ ok: true })
        return
      }
      await sendNativeRequest({ type: 'pair_cancel', pairId }, 3000).catch(() => {})
      sendResponse({ ok: true })
    })().catch(() => {
      sendResponse({ ok: true })
    })
    return true
  }

  if (message.type === 'ALCYREL_SUBMIT_PAIRING') {
    const rawPlatforms = Array.isArray(message.platforms) ? message.platforms : []
    const platforms = rawPlatforms.filter((p) => Object.prototype.hasOwnProperty.call(PLATFORM_RULES, p))
    if (platforms.length === 0) {
      sendResponse({ ok: false, error: 'Выберите хотя бы одну площадку.' })
      return false
    }

    ;(async () => {
      await restoreSwSessionState()
      const pairId =
        typeof message.pairId === 'number'
          ? message.pairId
          : pendingPair && typeof pendingPair.pairId === 'number'
            ? pendingPair.pairId
            : null
      const submitToken = { pairId, dismissed: false }
      activePairSubmits.add(submitToken)
      let succeeded = false
      try {
        const payload = {}
        for (const platform of platforms) {
          payload[platform] = await collectPlatformCookies(platform)
        }
        const reply = await sendNativeRequest(
          {
            type: 'pair_submit',
            pairId,
            extVersion: EXT_VERSION,
            platforms: payload,
          },
          45000,
        )
        if (!reply || !reply.ok) {
          sendResponse({
            ok: false,
            error: (reply && reply.error) || 'Alcyrel отклонил запрос подключения.',
          })
          return
        }
        succeeded = true
        recordAppOnline()
        if (pendingPair && (pairId === null ? typeof pendingPair.pairId !== 'number' : pendingPair.pairId === pairId)) {
          setPendingPair(null)
        }
        if (reply.syncActive) {
          const ytHash = Array.isArray(payload.youtube) ? hashYouTubeAuthCookies(payload.youtube) : ''
          await saveSyncState({ enabled: true, lastHash: ytHash })
        }
        sendResponse({ ok: true, results: reply.results || [] })
      } finally {
        activePairSubmits.delete(submitToken)
        if (!succeeded && submitToken.dismissed && pairId !== null && (appOnline || nativePort)) {
          sendNativeRequest({ type: 'pair_cancel', pairId }, 3000).catch(() => {})
        }
      }
    })().catch((err) => {
      sendResponse({
        ok: false,
        error: (err && err.message) || 'Не удалось связаться с Alcyrel. Убедитесь, что плеер запущен.',
      })
    })
    return true
  }

  sendResponse({ ok: false, error: 'Неизвестная команда.' })
  return false
})
