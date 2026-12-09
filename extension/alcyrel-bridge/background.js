/**
 * Alcyrel Мост — локальный помощник входа и поддержания сессии YouTube для настольного плеера Alcyrel.
 *
 * Как устроена безопасность:
 * 1. Расширение НЕ имеет доступа к accounts.google.com, почте, паролям или <all_urls>.
 * 2. Данные передаются ТОЛЬКО на локальный адрес вашего компьютера (http://127.0.0.1:<порт>)
 *    с криптографическим токеном подтверждения и ТОЛЬКО для площадок, которые вы сами отметили.
 * 3. Никакие внешние серверы никогда не вызываются. При выходе из YouTube в Alcyrel локальный
 *    токен фоновой синхронизации немедленно отзывается и удаляется из расширения.
 */

const EXT_VERSION = '1.1.0'
const SYNC_STORAGE_KEY = 'alcyrel_sync_v1'
const SYNC_ALARM_NAME = 'alcyrel-sync-heartbeat'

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
          domain: c.hostOnly ? c.domain.replace(/^\.+/, '') : (c.domain.startsWith('.') ? c.domain : `.${c.domain}`),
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

async function probeSignedInMap() {
  const result = {}
  for (const [platform, rule] of Object.entries(PLATFORM_RULES)) {
    const cookies = await collectPlatformCookies(platform)
    result[platform] = cookies.some((c) => rule.authNames.includes(c.name) && Boolean(c.value))
  }
  return result
}

function isTrustedSender(sender) {
  if (!sender) return false
  if (sender.id !== chrome.runtime.id) return false
  if (!sender.tab) return true // вызов из popup.html самого расширения
  if (typeof sender.url !== 'string') return false
  try {
    const u = new URL(sender.url)
    return u.protocol === 'http:' && u.hostname === '127.0.0.1' && u.pathname === '/alcyrel-pair'
  } catch {
    return false
  }
}

function validPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535
}

function validToken(token) {
  return typeof token === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(token)
}

/**
 * Non-secret fingerprint of YouTube auth cookies so we only push when Chrome DBSC actually rotated
 * a token (and never store raw cookies in chrome.storage.local).
 */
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

async function loadSyncConfig() {
  try {
    const data = await chrome.storage.local.get(SYNC_STORAGE_KEY)
    const cfg = data && data[SYNC_STORAGE_KEY]
    if (!cfg || !validPort(cfg.port) || !validToken(cfg.token)) return null
    return cfg
  } catch {
    return null
  }
}

async function saveSyncConfig(cfg) {
  try {
    await chrome.storage.local.set({ [SYNC_STORAGE_KEY]: cfg })
  } catch {
    // ignore storage errors
  }
}

async function clearSyncConfig() {
  try {
    await chrome.storage.local.remove(SYNC_STORAGE_KEY)
  } catch {
    // ignore
  }
  try {
    await chrome.alarms.clear(SYNC_ALARM_NAME)
  } catch {
    // ignore
  }
}

async function ensureSyncAlarm(cfg) {
  if (!cfg || !validPort(cfg.port) || !validToken(cfg.token)) {
    try {
      await chrome.alarms.clear(SYNC_ALARM_NAME)
    } catch {
      // ignore
    }
    return
  }
  try {
    const existing = await chrome.alarms.get(SYNC_ALARM_NAME)
    if (!existing) {
      chrome.alarms.create(SYNC_ALARM_NAME, { periodInMinutes: 1 })
    }
  } catch {
    // ignore
  }
}

let syncInFlight = false
let cookieDebounceTimer = null

async function pushYouTubeSync(cfg, force) {
  if (syncInFlight || !cfg) return
  syncInFlight = true
  try {
    const cookies = await collectPlatformCookies('youtube')
    const hasAuth = cookies.some((c) => PLATFORM_RULES.youtube.authNames.includes(c.name) && Boolean(c.value))
    if (!hasAuth) return

    const hash = hashYouTubeAuthCookies(cookies)
    if (!force && cfg.lastHash && cfg.lastHash === hash) return

    const res = await fetch(`http://127.0.0.1:${cfg.port}/alcyrel-sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Alcyrel-Sync-Token': cfg.token,
      },
      body: JSON.stringify({ youtube: cookies }),
    })
    if (res.status === 410) {
      await clearSyncConfig()
      return
    }
    if (!res.ok) return
    const data = await res.json().catch(() => null)
    if (data && data.ok && data.synced) {
      await saveSyncConfig({ ...cfg, lastHash: hash })
    }
  } catch {
    // Alcyrel is closed or unreachable — stay silent
  } finally {
    syncInFlight = false
  }
}

async function pollSyncStatus() {
  const cfg = await loadSyncConfig()
  if (!cfg) {
    await ensureSyncAlarm(null)
    return
  }
  await ensureSyncAlarm(cfg)
  try {
    const res = await fetch(`http://127.0.0.1:${cfg.port}/alcyrel-sync/status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Alcyrel-Sync-Token': cfg.token,
      },
      body: '{}',
    })
    if (res.status === 410) {
      await clearSyncConfig()
      return
    }
    if (!res.ok) return
    const data = await res.json().catch(() => null)
    if (!data || !data.ok) return
    await pushYouTubeSync(cfg, Boolean(data.needSync))
  } catch {
    // Alcyrel is not running right now
  }
}

chrome.cookies.onChanged.addListener((changeInfo) => {
  if (!changeInfo || changeInfo.removed || !changeInfo.cookie) return
  const c = changeInfo.cookie
  if (!YT_ROTATING_COOKIES.has(c.name) || !isAllowedCookieDomain('youtube', c.domain)) return
  if (cookieDebounceTimer !== null) {
    clearTimeout(cookieDebounceTimer)
  }
  cookieDebounceTimer = setTimeout(() => {
    cookieDebounceTimer = null
    loadSyncConfig().then((cfg) => {
      if (cfg) pushYouTubeSync(cfg, false)
    })
  }, 2000)
})

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm && alarm.name === SYNC_ALARM_NAME) {
    pollSyncStatus()
  }
})

chrome.runtime.onStartup.addListener(() => {
  pollSyncStatus()
})

chrome.runtime.onInstalled.addListener(() => {
  pollSyncStatus()
})

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isTrustedSender(sender) || !message || typeof message !== 'object') {
    sendResponse({ ok: false, error: 'Недоверенный источник запроса.' })
    return false
  }

  if (message.type === 'ALCYREL_PROBE_SESSIONS') {
    Promise.all([probeSignedInMap(), loadSyncConfig()])
      .then(([sessions, cfg]) =>
        sendResponse({
          ok: true,
          version: EXT_VERSION,
          sessions,
          syncActive: Boolean(cfg),
        }),
      )
      .catch(() => sendResponse({ ok: false, error: 'Не удалось проверить сессии браузера.' }))
    return true
  }

  if (message.type === 'ALCYREL_SUBMIT_PAIRING') {
    const port = Number(message.port)
    const token = message.token
    const rawPlatforms = Array.isArray(message.platforms) ? message.platforms : []
    const platforms = rawPlatforms.filter((p) => Object.prototype.hasOwnProperty.call(PLATFORM_RULES, p))

    if (!validPort(port) || !validToken(token) || platforms.length === 0) {
      sendResponse({ ok: false, error: 'Некорректные параметры локального подключения.' })
      return false
    }

    ;(async () => {
      const payload = {}
      for (const platform of platforms) {
        payload[platform] = await collectPlatformCookies(platform)
      }
      const res = await fetch(`http://127.0.0.1:${port}/alcyrel-pair/submit`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Alcyrel-Token': token,
        },
        body: JSON.stringify({ platforms: payload }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data || !data.ok) {
        sendResponse({
          ok: false,
          error: (data && data.error) || `Локальный сервер Alcyrel отклонил запрос (HTTP ${res.status}).`,
        })
        return
      }
      if (data.sync && validPort(Number(data.sync.port)) && validToken(data.sync.token)) {
        const ytHash = Array.isArray(payload.youtube) ? hashYouTubeAuthCookies(payload.youtube) : ''
        const nextCfg = {
          port: Number(data.sync.port),
          token: data.sync.token,
          platforms: Array.isArray(data.sync.platforms) ? data.sync.platforms : ['youtube'],
          lastHash: ytHash,
        }
        await saveSyncConfig(nextCfg)
        await ensureSyncAlarm(nextCfg)
      }
      sendResponse({ ok: true, results: data.results, returnUrl: data.returnUrl })
    })().catch(() => {
      sendResponse({
        ok: false,
        error: 'Не удалось связаться с Alcyrel на 127.0.0.1. Убедитесь, что плеер запущен.',
      })
    })
    return true
  }

  sendResponse({ ok: false, error: 'Неизвестная команда.' })
  return false
})
