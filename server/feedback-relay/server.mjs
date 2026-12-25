import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createSoundCloudExchange } from './soundcloud-oauth.mjs'

export const MAX_BODY_BYTES = 220 * 1024
export const MAX_MESSAGE_CHARS = 4000
export const MAX_CONTACT_CHARS = 160
export const MAX_META_CHARS = 64
export const MAX_LOG_CHARS = 140_000
export const MAX_REPLY_CHARS = 2000
const TELEGRAM_CAPTION_LIMIT = 900
const TELEGRAM_TEXT_LIMIT = 4096
const MAX_REPORTS_TRACKED = 3000
const MAX_REPLIES_PER_CLIENT = 50
const MAX_ANNOUNCEMENTS = 20
const MAX_CLIENTS = 10_000
export const MAX_SEEN_CLIENTS = 200_000
export const USER_MILESTONES = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000, 100000]
const MAX_CLIENT_META_CHARS = 32
const DAY_MS = 24 * 60 * 60 * 1000

const ALLOWED_KINDS = new Set(['bug', 'idea', 'other'])
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{16,64}$/
const CLIENT_TOKEN_RE = /^[A-Za-z0-9_-]{24,128}$/

export function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function cleanShort(val, max) {
  if (typeof val !== 'string') return ''
  return val.replace(/[\r\n\t]+/g, ' ').trim().slice(0, max)
}

export function hashToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex')
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || a.length === 0) return false
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
}

function previewText(text, max = 110) {
  const one = String(text || '').replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

export function validatePayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, status: 400, error: 'Expected JSON object' }
  }
  const kind = ALLOWED_KINDS.has(raw.kind) ? raw.kind : 'bug'
  const message = typeof raw.message === 'string' ? raw.message.trim() : ''
  if (!message) {
    return { ok: false, status: 400, error: 'Message is required' }
  }
  if (message.length > MAX_MESSAGE_CHARS) {
    return { ok: false, status: 400, error: `Message exceeds ${MAX_MESSAGE_CHARS} characters` }
  }
  const hasId = raw.clientId !== undefined && raw.clientId !== null && raw.clientId !== ''
  const hasTok = raw.clientToken !== undefined && raw.clientToken !== null && raw.clientToken !== ''
  let clientId = ''
  let clientToken = ''
  if (hasId || hasTok) {
    if (typeof raw.clientId !== 'string' || !CLIENT_ID_RE.test(raw.clientId.trim())) {
      return { ok: false, status: 400, error: 'Invalid clientId' }
    }
    if (typeof raw.clientToken !== 'string' || !CLIENT_TOKEN_RE.test(raw.clientToken.trim())) {
      return { ok: false, status: 400, error: 'Invalid clientToken' }
    }
    clientId = raw.clientId.trim()
    clientToken = raw.clientToken.trim()
  }
  const contact = cleanShort(raw.contact, MAX_CONTACT_CHARS)
  const version = cleanShort(raw.version, MAX_META_CHARS) || 'unknown'
  const platform = cleanShort(raw.platform, MAX_META_CHARS) || 'unknown'
  const arch = cleanShort(raw.arch, MAX_META_CHARS) || ''
  const log = typeof raw.log === 'string' ? raw.log.slice(-MAX_LOG_CHARS) : ''
  return {
    ok: true,
    data: { kind, message, contact, version, platform, arch, log, clientId, clientToken },
  }
}

export function formatTelegramHtml(data) {
  const badge =
    data.kind === 'idea'
      ? '💡 Идея / пожелание'
      : data.kind === 'other'
        ? '💬 Обратная связь'
        : '🐛 Ошибка (баг)'
  const env = [data.platform, data.arch].filter(Boolean).join(' ')
  const headerPlain = `${badge} · Alcyrel ${data.version} (${env})`
  const headerHtml = `<b>${badge}</b> · Alcyrel <code>${escapeHtml(data.version)}</code> (${escapeHtml(env)})`
  const metaHtml = []
  const metaPlain = []
  if (data.contact) {
    metaHtml.push(`<b>Контакт:</b> ${escapeHtml(data.contact)}`)
    metaPlain.push(`Контакт: ${data.contact}`)
  }
  if (data.clientId) {
    metaHtml.push(`<b>Устройство:</b> <code>${escapeHtml(data.clientId.slice(0, 8))}</code> · <i>Ответьте (Reply) сюда для ответа в Alcyrel</i>`)
    metaPlain.push(`Устройство: ${data.clientId.slice(0, 8)} · Ответьте (Reply) сюда для ответа в Alcyrel`)
  }
  const overheadPlain =
    headerPlain.length + 2 + (metaPlain.length ? 2 + metaPlain.join('\n').length : 0)
  const maxBodyChars = Math.max(200, TELEGRAM_TEXT_LIMIT - overheadPlain - 32)
  const rawMessage = String(data.message || '')
  const body =
    rawMessage.length > maxBodyChars
      ? `${rawMessage.slice(0, maxBodyChars - 1)}…`
      : rawMessage
  const lines = [headerHtml, '', escapeHtml(body)]
  if (metaHtml.length) {
    lines.push('', ...metaHtml)
  }
  return lines.join('\n')
}

export function formatStatsHtml(stats) {
  const total = Number(stats?.total) || 0
  const active24h = Number(stats?.active24h) || 0
  const active7d = Number(stats?.active7d) || 0
  const active30d = Number(stats?.active30d) || 0
  const new24h = Number(stats?.new24h) || 0
  const new7d = Number(stats?.new7d) || 0
  const lines = [
    '<b>📊 Статистика Alcyrel</b>',
    '',
    `👥 Всего уникальных установок: <b>${total}</b>`,
    `🟢 Активных за 24 ч: <b>${active24h}</b>`,
    `📅 За 7 дней: <b>${active7d}</b> · За 30 дней: <b>${active30d}</b>`,
    `✨ Новых: <b>+${new24h}</b> за 24 ч · <b>+${new7d}</b> за 7 дн`,
  ]
  const versions = Array.isArray(stats?.versions30d) ? stats.versions30d : []
  if (versions.length > 0) {
    const formatted = versions
      .map(([ver, count]) => `<code>${escapeHtml(ver)}</code> — ${Number(count) || 0}`)
      .join(', ')
    lines.push(`📦 Версии (30 дн): ${formatted}`)
  }
  return lines.join('\n')
}

export function createRateLimiter({ max = 6, windowMs = 10 * 60 * 1000, maxKeys = 4096 } = {}) {
  const hits = new Map()
  let lastSweepAt = 0
  return function allow(ip, now = Date.now()) {
    const key = String(ip || 'unknown')
    if (hits.size >= maxKeys && now - lastSweepAt >= Math.min(60_000, windowMs)) {
      lastSweepAt = now
      for (const [k, ts] of hits) {
        if (!ts.length || now - ts[ts.length - 1] > windowMs) hits.delete(k)
      }
    }
    const existing = hits.get(key)
    const list = (existing ?? []).filter((t) => now - t < windowMs)
    if (existing !== undefined) {
      // Refresh LRU insertion order
      hits.delete(key)
    } else {
      while (hits.size >= maxKeys) {
        const oldestKey = hits.keys().next().value
        if (oldestKey === undefined) break
        hits.delete(oldestKey)
      }
    }
    if (list.length >= max) {
      hits.set(key, list)
      return false
    }
    list.push(now)
    hits.set(key, list)
    return true
  }
}

function toNullMap(src) {
  const out = Object.create(null)
  if (!src || typeof src !== 'object' || Array.isArray(src)) return out
  for (const [k, v] of Object.entries(src)) {
    if (k === '__proto__') continue
    out[k] = v
  }
  return out
}

function toSeenClientsMap(src) {
  const out = Object.create(null)
  if (!src || typeof src !== 'object' || Array.isArray(src)) return out
  for (const [k, v] of Object.entries(src)) {
    if (k === '__proto__' || !v || typeof v !== 'object' || Array.isArray(v)) continue
    const firstSeen = Number.isFinite(v.firstSeen) ? v.firstSeen : 0
    const lastSeen = Number.isFinite(v.lastSeen) ? v.lastSeen : firstSeen
    out[k] = {
      firstSeen,
      lastSeen,
      version: cleanShort(v.version, MAX_CLIENT_META_CHARS) || 'unknown',
      platform: cleanShort(v.platform, MAX_CLIENT_META_CHARS),
    }
  }
  return out
}

function toMilestonesArray(src) {
  if (!Array.isArray(src)) return []
  const set = new Set()
  for (const item of src) {
    if (Number.isInteger(item) && item > 0) set.add(item)
  }
  return [...set].sort((a, b) => a - b)
}

export function createRelayStore(stateFile = '') {
  const empty = () => ({
    updateOffset: 0,
    ownerChatId: '',
    clientTokens: Object.create(null),
    reportsByMsg: Object.create(null),
    replies: Object.create(null),
    announcements: [],
    seenClients: Object.create(null),
    milestonesNotified: [],
    evictedCount: 0,
  })

  let state = empty()
  let lastPersistErrAt = 0
  let flushPending = false
  let deferredDirty = false
  let deferredTimer = null
  let flushInFlight = Promise.resolve()

  if (stateFile) {
    try {
      if (fs.existsSync(stateFile)) {
        const loaded = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
        if (loaded && typeof loaded === 'object') {
          state = {
            ...empty(),
            updateOffset: Number.isFinite(loaded.updateOffset) ? loaded.updateOffset : 0,
            ownerChatId: typeof loaded.ownerChatId === 'string' ? loaded.ownerChatId : '',
            clientTokens: toNullMap(loaded.clientTokens),
            reportsByMsg: toNullMap(loaded.reportsByMsg),
            replies: toNullMap(loaded.replies),
            announcements: Array.isArray(loaded.announcements) ? loaded.announcements : [],
            seenClients: toSeenClientsMap(loaded.seenClients),
            milestonesNotified: toMilestonesArray(loaded.milestonesNotified),
            evictedCount: Number.isInteger(loaded.evictedCount) && loaded.evictedCount > 0 ? loaded.evictedCount : 0,
          }
        }
      }
    } catch (err) {
      console.error(`[relay-store] load error (${stateFile}): ${err?.message || err}`)
      try {
        const backup = `${stateFile}.corrupt-${Date.now()}`
        fs.copyFileSync(stateFile, backup)
        console.error(`[relay-store] backed up corrupt state to ${backup}`)
      } catch {}
    }
  }

  let seenClientsCount = Object.keys(state.seenClients).length

  async function writeSnapshotAsync(serialized) {
    const tmp = `${stateFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    try {
      const dir = path.dirname(stateFile)
      await fs.promises.mkdir(dir, { recursive: true })
      const fh = await fs.promises.open(tmp, 'w', 0o600)
      try {
        await fh.writeFile(serialized, 'utf8')
        await fh.sync()
      } finally {
        await fh.close()
      }
      await fs.promises.rename(tmp, stateFile)
    } catch (err) {
      try {
        await fs.promises.rm(tmp, { force: true })
      } catch {}
      const now = Date.now()
      if (now - lastPersistErrAt >= 30_000) {
        lastPersistErrAt = now
        console.error(`[relay-store] persist error (${stateFile}): ${err?.message || err}`)
      }
    }
  }

  function flush() {
    if (!stateFile) return
    deferredDirty = false
    if (deferredTimer) {
      clearTimeout(deferredTimer)
      deferredTimer = null
    }
    if (flushPending) return
    flushPending = true
    flushInFlight = flushInFlight.then(async () => {
      flushPending = false
      const serialized = JSON.stringify(state)
      await writeSnapshotAsync(serialized)
    })
  }

  function scheduleDeferredFlush(delayMs = 30_000) {
    if (!stateFile) return
    deferredDirty = true
    if (deferredTimer || flushPending) return
    deferredTimer = setTimeout(() => {
      deferredTimer = null
      if (deferredDirty) flush()
    }, delayMs)
    if (typeof deferredTimer.unref === 'function') deferredTimer.unref()
  }

  function touchClientLru(clientId) {
    if (!Object.hasOwn(state.clientTokens, clientId)) return
    const val = state.clientTokens[clientId]
    delete state.clientTokens[clientId]
    state.clientTokens[clientId] = val
  }

  function trimObject(obj, limit) {
    const keys = Object.keys(obj)
    const removed = keys.slice(0, Math.max(0, keys.length - limit))
    for (const key of removed) {
      delete obj[key]
    }
    return removed
  }

  function removeClientData(clientId) {
    delete state.replies[clientId]
    for (const [messageId, report] of Object.entries(state.reportsByMsg)) {
      if (report?.clientId === clientId) delete state.reportsByMsg[messageId]
    }
  }

  function evictOldestSeenClients(limit) {
    const cap = Number.isInteger(limit) && limit > 0 ? limit : MAX_SEEN_CLIENTS
    const excess = seenClientsCount - cap
    if (excess <= 0) return
    const entries = Object.entries(state.seenClients).sort(
      (a, b) => a[1].lastSeen - b[1].lastSeen || a[1].firstSeen - b[1].firstSeen,
    )
    for (let i = 0; i < excess && i < entries.length; i++) {
      delete state.seenClients[entries[i][0]]
      seenClientsCount -= 1
      state.evictedCount += 1
    }
  }

  return {
    getUpdateOffset() {
      return state.updateOffset
    },
    setUpdateOffset(nextOffset) {
      if (Number.isFinite(nextOffset) && nextOffset > state.updateOffset) {
        state.updateOffset = nextOffset
        flush()
      }
    },
    getOwnerChatId() {
      return state.ownerChatId
    },
    setOwnerChatId(cid) {
      const clean = cid ? String(cid) : ''
      // Once a numeric ownerChatId is pinned, never overwrite it from a mutable @username match.
      if (clean && !state.ownerChatId) {
        state.ownerChatId = clean
        flush()
      }
    },
    async waitForFlush() {
      if (deferredDirty) flush()
      await flushInFlight
    },
    verifyOrRegisterClient(clientId, token, maxClients = MAX_CLIENTS) {
      if (!clientId) return { ok: true, registered: false }
      const incomingHash = hashToken(token)
      const existing = Object.hasOwn(state.clientTokens, clientId) ? state.clientTokens[clientId] : undefined
      if (typeof existing === 'string' && existing) {
        const matched = safeEqualHex(existing, incomingHash)
        if (matched) touchClientLru(clientId)
        return { ok: matched, registered: true }
      }
      // A new token must never inherit reports or replies from an older registration.
      removeClientData(clientId)
      state.clientTokens[clientId] = incomingHash
      for (const evicted of trimObject(state.clientTokens, maxClients)) {
        removeClientData(evicted)
      }
      flush()
      return { ok: true, registered: true }
    },
    verifyClient(clientId, token) {
      if (!clientId || !token) return 'invalid'
      const existing = Object.hasOwn(state.clientTokens, clientId) ? state.clientTokens[clientId] : undefined
      if (typeof existing !== 'string' || !existing) return 'unknown'
      const matched = safeEqualHex(existing, hashToken(token))
      if (matched) touchClientLru(clientId)
      return matched ? 'ok' : 'mismatch'
    },
    recordReport({ reportId, clientId, kind, message, messageIds }) {
      const entry = {
        reportId,
        clientId: clientId || '',
        kind,
        preview: previewText(message),
        createdAt: Date.now(),
      }
      for (const mid of messageIds) {
        if (mid === undefined || mid === null) continue
        state.reportsByMsg[String(mid)] = entry
      }
      trimObject(state.reportsByMsg, MAX_REPORTS_TRACKED)
      flush()
    },
    findReportByMessageId(msgId) {
      const key = String(msgId)
      return Object.hasOwn(state.reportsByMsg, key) ? state.reportsByMsg[key] : null
    },
    addOrUpdateReply({ clientId, reportId, reportPreview, kind, tgMessageId, message }) {
      if (!clientId) return null
      const list = Object.hasOwn(state.replies, clientId) && Array.isArray(state.replies[clientId]) ? state.replies[clientId] : []
      const existing = tgMessageId ? list.find((r) => r.tgMessageId === String(tgMessageId)) : null
      if (existing) {
        existing.message = String(message).slice(0, MAX_REPLY_CHARS)
        existing.updatedAt = Date.now()
        flush()
        return { item: existing, updated: true }
      }
      const item = {
        id: `rep_${crypto.randomUUID()}`,
        tgMessageId: tgMessageId ? String(tgMessageId) : '',
        reportId: reportId || '',
        reportMessage: reportPreview || '',
        kind: kind || 'bug',
        message: String(message).slice(0, MAX_REPLY_CHARS),
        createdAt: Date.now(),
      }
      list.push(item)
      if (list.length > MAX_REPLIES_PER_CLIENT) {
        list.splice(0, list.length - MAX_REPLIES_PER_CLIENT)
      }
      state.replies[clientId] = list
      flush()
      return { item, updated: false }
    },
    addOrUpdateAnnouncement({ tgMessageId, title, message }) {
      const existing = tgMessageId ? state.announcements.find((a) => a.tgMessageId === String(tgMessageId)) : null
      if (existing) {
        existing.title = cleanShort(title, 120) || 'Новость Alcyrel'
        existing.message = String(message).slice(0, MAX_REPLY_CHARS)
        existing.updatedAt = Date.now()
        flush()
        return { item: existing, updated: true }
      }
      const item = {
        id: `ann_${crypto.randomUUID()}`,
        tgMessageId: tgMessageId ? String(tgMessageId) : '',
        title: cleanShort(title, 120) || 'Новость Alcyrel',
        message: String(message).slice(0, MAX_REPLY_CHARS),
        createdAt: Date.now(),
      }
      state.announcements.unshift(item)
      if (state.announcements.length > MAX_ANNOUNCEMENTS) {
        state.announcements.length = MAX_ANNOUNCEMENTS
      }
      flush()
      return { item, updated: false }
    },
    clearAnnouncements() {
      state.announcements = []
      flush()
    },
    getInbox(clientId) {
      const rawReplies = Object.hasOwn(state.replies, clientId) && Array.isArray(state.replies[clientId]) ? state.replies[clientId] : []
      const replies = rawReplies.map(({ tgMessageId: _tg, ...rest }) => rest).sort((a, b) => b.createdAt - a.createdAt)
      const announcements = state.announcements.map(({ tgMessageId: _tg, ...rest }) => rest)
      return { replies, announcements }
    },
    hasSeenClient(clientId) {
      if (!clientId || typeof clientId !== 'string') return false
      return Object.hasOwn(state.seenClients, hashToken(clientId))
    },
    recordClientSeen({
      clientId,
      version = '',
      platform = '',
      now = Date.now(),
      allowNew = true,
      maxSeenClients = MAX_SEEN_CLIENTS,
    } = {}) {
      const currentTotal = () => seenClientsCount + state.evictedCount
      if (!clientId || typeof clientId !== 'string') {
        return { isNew: false, total: currentTotal(), newMilestone: null }
      }
      const ts = Number.isFinite(now) ? now : Date.now()
      const key = hashToken(clientId)
      const cleanVersion = cleanShort(version, MAX_CLIENT_META_CHARS)
      const cleanPlatform = cleanShort(platform, MAX_CLIENT_META_CHARS)

      if (Object.hasOwn(state.seenClients, key)) {
        const entry = state.seenClients[key]
        const prevVersion = entry.version
        const prevPlatform = entry.platform
        entry.lastSeen = ts
        if (cleanVersion && cleanVersion !== 'unknown') entry.version = cleanVersion
        if (cleanPlatform && cleanPlatform !== 'unknown') entry.platform = cleanPlatform
        if (entry.version !== prevVersion || entry.platform !== prevPlatform) {
          flush()
        } else {
          scheduleDeferredFlush()
        }
        return { isNew: false, total: currentTotal(), newMilestone: null }
      }

      if (!allowNew) {
        return { isNew: false, total: currentTotal(), newMilestone: null }
      }

      state.seenClients[key] = {
        firstSeen: ts,
        lastSeen: ts,
        version: cleanVersion || 'unknown',
        platform: cleanPlatform && cleanPlatform !== 'unknown' ? cleanPlatform : '',
      }
      seenClientsCount += 1
      evictOldestSeenClients(maxSeenClients)

      const total = currentTotal()
      let newMilestone = null
      const notifiedSet = new Set(state.milestonesNotified)
      for (const m of USER_MILESTONES) {
        if (m <= total && !notifiedSet.has(m)) {
          newMilestone = m
        }
      }
      if (newMilestone !== null) {
        for (const m of USER_MILESTONES) {
          if (m <= newMilestone) notifiedSet.add(m)
        }
        state.milestonesNotified = [...notifiedSet].sort((a, b) => a - b)
      }

      flush()
      return { isNew: true, total, newMilestone }
    },
    getStats(now = Date.now()) {
      const ts = Number.isFinite(now) ? now : Date.now()
      const weekMs = 7 * DAY_MS
      const monthMs = 30 * DAY_MS
      let active24h = 0
      let active7d = 0
      let active30d = 0
      let new24h = 0
      let new7d = 0
      const versionsActive30d = new Map()
      const versionsAll = new Map()

      for (const entry of Object.values(state.seenClients)) {
        if (!entry || typeof entry !== 'object') continue
        const sinceLast = ts - entry.lastSeen
        const sinceFirst = ts - entry.firstSeen
        const ver = entry.version || 'unknown'
        versionsAll.set(ver, (versionsAll.get(ver) || 0) + 1)
        if (sinceLast <= DAY_MS) active24h += 1
        if (sinceLast <= weekMs) active7d += 1
        if (sinceLast <= monthMs) {
          active30d += 1
          versionsActive30d.set(ver, (versionsActive30d.get(ver) || 0) + 1)
        }
        if (sinceFirst <= DAY_MS) new24h += 1
        if (sinceFirst <= weekMs) new7d += 1
      }

      const versionSource = active30d > 0 ? versionsActive30d : versionsAll
      const versions30d = [...versionSource.entries()]
        .sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0]))
        .slice(0, 8)

      return {
        total: seenClientsCount + state.evictedCount,
        active24h,
        active7d,
        active30d,
        new24h,
        new7d,
        versions30d,
      }
    },
  }
}

async function telegramPost(fetchImpl, token, method, payload, isMultipart = false) {
  const url = `https://api.telegram.org/bot${token}/${method}`
  const signal = AbortSignal.timeout(15_000)
  const res = await fetchImpl(
    url,
    isMultipart
      ? { method: 'POST', body: payload, signal }
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal,
        },
  )
  const body = await res.json().catch(() => null)
  if (!res.ok || !body?.ok) {
    throw new Error(`Telegram ${method} failed (HTTP ${res.status})`)
  }
  return body.result
}

export async function deliverToTelegram(data, { token, chatId, fetchImpl = fetch }) {
  const html = formatTelegramHtml(data)
  if (!data.log) {
    const res = await telegramPost(fetchImpl, token, 'sendMessage', {
      chat_id: chatId,
      text: html,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    })
    return {
      messageIds: res?.message_id ? [res.message_id] : [],
      chatId: res?.chat?.id !== undefined ? String(res.chat.id) : '',
    }
  }

  const filename = `nocturne-${data.version.replace(/[^a-zA-Z0-9._-]/g, '_')}.log`
  const makeForm = (extra) => {
    const form = new FormData()
    form.set('chat_id', String(chatId))
    for (const [k, v] of Object.entries(extra)) {
      form.set(k, String(v))
    }
    form.set('document', new Blob([data.log], { type: 'text/plain; charset=utf-8' }), filename)
    return form
  }

  if (html.length <= TELEGRAM_CAPTION_LIMIT) {
    const doc = await telegramPost(
      fetchImpl,
      token,
      'sendDocument',
      makeForm({ caption: html, parse_mode: 'HTML' }),
      true,
    )
    return {
      messageIds: doc?.message_id ? [doc.message_id] : [],
      chatId: doc?.chat?.id !== undefined ? String(doc.chat.id) : '',
    }
  }

  const msg = await telegramPost(fetchImpl, token, 'sendMessage', {
    chat_id: chatId,
    text: html,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  })
  const replyParams = msg?.message_id ? { reply_parameters: JSON.stringify({ message_id: msg.message_id }) } : {}
  const doc = await telegramPost(fetchImpl, token, 'sendDocument', makeForm(replyParams), true)
  return {
    messageIds: [msg?.message_id, doc?.message_id].filter((x) => x !== undefined && x !== null),
    chatId: msg?.chat?.id !== undefined ? String(msg.chat.id) : '',
  }
}

function isOwnerMessage(msg, configuredChatId, knownOwnerChatId) {
  const cid = msg?.chat?.id !== undefined ? String(msg.chat.id) : ''
  if (!cid) return false
  const expected = String(configuredChatId || '').trim()
  if (/^-?\d+$/.test(expected)) {
    return cid === expected
  }
  // Once a numeric ownerChatId has been bound, disable @username fallback so a handle takeover
  // can never hijack owner commands or overwrite ownerChatId.
  if (knownOwnerChatId) {
    return cid === String(knownOwnerChatId)
  }
  if (expected.startsWith('@')) {
    const handle = expected.slice(1).toLowerCase()
    if (msg?.chat?.username?.toLowerCase() === handle) return true
    if (msg?.from?.username?.toLowerCase() === handle && msg?.chat?.type === 'private') return true
  }
  return false
}

export async function processTelegramUpdate(update, { store, token, chatId, fetchImpl = fetch }) {
  const isEdit = Boolean((update?.edited_message || update?.edited_channel_post) && !update?.message && !update?.channel_post)
  const msg = update?.message || update?.edited_message || update?.channel_post || update?.edited_channel_post
  if (!msg || typeof msg !== 'object') return { handled: false }
  if (msg.from?.is_bot) return { handled: false }
  if (!isOwnerMessage(msg, chatId, store.getOwnerChatId())) return { handled: false }
  if (msg.chat?.id !== undefined && msg.chat?.type === 'private' && String(chatId || '').trim().startsWith('@')) {
    store.setOwnerChatId(String(msg.chat.id))
  }

  const text = String(msg.text || msg.caption || '').trim()
  if (!text) return { handled: false }
  const replyChat = msg.chat.id

  const confirm = async (notice) => {
    if (isEdit) return
    try {
      await telegramPost(fetchImpl, token, 'sendMessage', {
        chat_id: replyChat,
        text: notice,
        reply_parameters: { message_id: msg.message_id },
      })
    } catch {}
  }

  if (/^\/stats(?:@\w+)?\b/i.test(text)) {
    if (isEdit) return { handled: false }
    const html = formatStatsHtml(store.getStats())
    try {
      await telegramPost(fetchImpl, token, 'sendMessage', {
        chat_id: replyChat,
        text: html,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_parameters: { message_id: msg.message_id },
      })
    } catch {}
    return { handled: true, action: 'stats' }
  }

  if (/^\/announce_clear(?:@\w+)?\b/i.test(text) && !isEdit) {
    store.clearAnnouncements()
    await confirm('🗑 Объявления очищены.')
    return { handled: true, action: 'announce_clear' }
  }

  const annMatch = text.match(/^\/announce(?:@\w+)?(?:\s+([\s\S]+))?$/i)
  if (annMatch) {
    const body = (annMatch[1] || '').trim()
    if (!body) {
      await confirm('Использование: /announce Заголовок (первая строка)\nТекст объявления')
      return { handled: true, action: 'announce_help' }
    }
    const parts = body.split(/\r?\n/)
    const hasTitle = parts.length > 1 && parts[0].trim().length > 0 && parts[0].trim().length <= 100
    const title = hasTitle ? parts[0].trim() : 'Объявление'
    const content = hasTitle ? parts.slice(1).join('\n').trim() : body
    if (!content) {
      await confirm('⚠️ Добавьте текст объявления после заголовка.')
      return { handled: true, action: 'announce_empty' }
    }
    store.addOrUpdateAnnouncement({ tgMessageId: String(msg.message_id), title, message: content })
    await confirm(isEdit ? '✅ Объявление обновлено.' : '✅ Объявление опубликовано — появится в колокольчике Alcyrel.')
    return { handled: true, action: 'announce' }
  }

  const replyToId = msg.reply_to_message?.message_id
  if (replyToId !== undefined && replyToId !== null) {
    const report = store.findReportByMessageId(String(replyToId))
    if (!report) {
      if (msg.reply_to_message?.from?.is_bot && !isEdit) {
        await confirm('⚠️ Не найден отчёт по этому сообщению (возможно, оно не из баг-репорта или релей перезапущен без тома данных).')
      }
      return { handled: false }
    }
    if (!report.clientId) {
      await confirm('⚠️ Этот репорт отправлен со старой версии приложения без ID устройства — ответить прямо в приложение нельзя.')
      return { handled: true, action: 'legacy_report' }
    }
    if (text.length > MAX_REPLY_CHARS) {
      await confirm(`⚠️ Ответ длиннее ${MAX_REPLY_CHARS} символов — сократите текст.`)
      return { handled: true, action: 'reply_too_long' }
    }
    store.addOrUpdateReply({
      clientId: report.clientId,
      reportId: report.reportId,
      reportPreview: report.preview,
      kind: report.kind,
      tgMessageId: String(msg.message_id),
      message: text,
    })
    await confirm('✅ Ответ сохранён — пользователь увидит его в колокольчике Alcyrel.')
    return { handled: true, action: isEdit ? 'reply_updated' : 'reply_saved', clientId: report.clientId }
  }

  return { handled: false }
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0
    let settled = false
    const chunks = []
    const fail = (err) => {
      if (settled) return
      settled = true
      reject(err)
    }
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > maxBytes) {
        chunks.length = 0
        fail(Object.assign(new Error('Payload too large'), { status: 413 }))
        // Pause instead of destroying the socket immediately so jsonReply(res, 413) can flush cleanly.
        req.pause?.()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve(JSON.parse(text))
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }))
      }
    })
    req.on('close', () => {
      if (!settled && !req.complete) {
        fail(Object.assign(new Error('Request aborted'), { status: 400 }))
      }
    })
    req.on('error', () => fail(Object.assign(new Error('Read error'), { status: 400 })))
  })
}

function normalizeIp(raw) {
  if (typeof raw !== 'string') return ''
  return raw.trim().replace(/^::ffff:/i, '')
}

function isLoopbackIp(ip) {
  return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost'
}

export function clientIp(req) {
  const remote = normalizeIp(req.socket?.remoteAddress)
  const trustProxyHeaders = !remote || isLoopbackIp(remote)

  if (trustProxyHeaders) {
    const xff = req.headers?.['x-forwarded-for']
    const xffRaw = Array.isArray(xff) ? xff.join(',') : xff
    if (typeof xffRaw === 'string' && xffRaw.trim()) {
      // Use the right-most hop added by the trusted reverse proxy rather than an untrusted left-most header value.
      const parts = xffRaw
        .split(',')
        .map(normalizeIp)
        .filter(Boolean)
      if (parts.length) return parts[parts.length - 1]
    }

    const real = req.headers?.['x-real-ip']
    const realIp = normalizeIp(Array.isArray(real) ? real[real.length - 1] : real)
    if (realIp) return realIp
  }

  return remote || 'unknown'
}

function normalizeRoute(rawUrl) {
  const pathOnly = (rawUrl || '/').split('?')[0]
  const trimmed = pathOnly.length > 1 ? pathOnly.replace(/\/+$/, '') : pathOnly
  if (trimmed === '/health' || trimmed === '/nocturne-feedback/health' || trimmed === '/feedback/health') {
    return '/health'
  }
  if (trimmed === '/inbox' || trimmed === '/nocturne-feedback/inbox' || trimmed === '/feedback/inbox') {
    return '/inbox'
  }
  if (trimmed === '/' || trimmed === '/nocturne-feedback' || trimmed === '/feedback') {
    return '/'
  }
  return trimmed
}

function jsonReply(res, status, obj) {
  const payload = JSON.stringify(obj)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(payload)
}

export function createRelayHandler({
  token,
  chatId,
  fetchImpl = fetch,
  allowIp = createRateLimiter(),
  allowInboxIp = createRateLimiter({ max: 60, windowMs: 10 * 60 * 1000 }),
  allowNewClientIp = createRateLimiter({ max: 12, windowMs: DAY_MS }),
  soundCloudExchange,
  allowSoundCloudIp = createRateLimiter({ max: 30, windowMs: 5 * 60 * 1000 }),
  store = createRelayStore(),
  readBody = (req) => readJsonBody(req, MAX_BODY_BYTES),
}) {
  function notifyMilestone(milestone) {
    if (!milestone || !token) return
    const configured = String(chatId || '').trim()
    const targetChat = /^-?\d+$/.test(configured) ? configured : (store.getOwnerChatId() || configured)
    if (!targetChat) return
    void telegramPost(fetchImpl, token, 'sendMessage', {
      chat_id: targetChat,
      text: `🎉 <b>Alcyrel достиг ${milestone} уникальных пользователей!</b>\n\nНажмите /stats для подробной статистики.`,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    }).catch((err) => {
      console.error(`[stats] milestone notification error: ${err?.message || err}`)
    })
  }

  return async (req, res) => {
    const route = normalizeRoute(req.url)
    if (req.method === 'GET' && route === '/health') {
      return jsonReply(res, 200, { ok: true })
    }

    const ip = clientIp(req)
    if (req.method === 'POST' && route === '/nocturne-feedback/soundcloud/token' && soundCloudExchange) {
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return jsonReply(res, 415, { error: 'invalid' })
      }
      if (!allowSoundCloudIp(ip)) return jsonReply(res, 429, { error: 'busy' })
      let input
      try {
        input = await readJsonBody(req, 4096)
      } catch (err) {
        return jsonReply(res, err?.status || 400, { error: 'invalid' })
      }
      const { status, body } = await soundCloudExchange(input)
      return jsonReply(res, status, body)
    }

    if (req.method === 'GET' && route === '/inbox') {
      if (!allowInboxIp(ip)) {
        return jsonReply(res, 429, { ok: false, error: 'Too many requests' })
      }
      const cidRaw = req.headers?.['x-nocturne-client']
      const tokRaw = req.headers?.['x-nocturne-token']
      const clientId = typeof cidRaw === 'string' ? cidRaw.trim() : ''
      const clientToken = typeof tokRaw === 'string' ? tokRaw.trim() : ''
      if (!CLIENT_ID_RE.test(clientId) || !CLIENT_TOKEN_RE.test(clientToken)) {
        return jsonReply(res, 400, { ok: false, error: 'Invalid client credentials' })
      }
      const auth = store.verifyClient(clientId, clientToken)
      if (auth === 'mismatch') {
        return jsonReply(res, 403, { ok: false, error: 'Unauthorized client token' })
      }
      const verRaw = req.headers?.['x-nocturne-version']
      const platRaw = req.headers?.['x-nocturne-platform']
      const version = cleanShort(Array.isArray(verRaw) ? verRaw[0] : verRaw, MAX_CLIENT_META_CHARS)
      const platform = cleanShort(Array.isArray(platRaw) ? platRaw[0] : platRaw, MAX_CLIENT_META_CHARS)
      const allowNew = store.hasSeenClient(clientId) || allowNewClientIp(ip)
      const seen = store.recordClientSeen({ clientId, version, platform, allowNew })
      if (seen.newMilestone) {
        notifyMilestone(seen.newMilestone)
      }
      const inbox = store.getInbox(auth === 'ok' ? clientId : '')
      return jsonReply(res, 200, { ok: true, ...inbox })
    }

    if (req.method !== 'POST' || route !== '/') {
      return jsonReply(res, 404, { ok: false, error: 'Not found' })
    }
    if (!allowIp(ip)) {
      return jsonReply(res, 429, { ok: false, error: 'Too many requests' })
    }

    let raw
    try {
      raw = await readBody(req)
    } catch (err) {
      return jsonReply(res, err?.status || 400, { ok: false, error: err?.message || 'Bad request' })
    }

    const parsed = validatePayload(raw)
    if (!parsed.ok) {
      return jsonReply(res, parsed.status, { ok: false, error: parsed.error })
    }

    if (parsed.data.clientId) {
      const auth = store.verifyClient(parsed.data.clientId, parsed.data.clientToken)
      if (auth === 'mismatch') {
        return jsonReply(res, 403, { ok: false, error: 'Client token mismatch' })
      }
    }

    const reportId = `r_${crypto.randomUUID()}`
    try {
      const sent = await deliverToTelegram(parsed.data, { token, chatId, fetchImpl })
      if (parsed.data.clientId) {
        const reg = store.verifyOrRegisterClient(parsed.data.clientId, parsed.data.clientToken)
        if (!reg.ok) {
          return jsonReply(res, 403, { ok: false, error: 'Client token mismatch' })
        }
      }
      if (sent.chatId && String(chatId || '').trim().startsWith('@')) store.setOwnerChatId(sent.chatId)
      if (parsed.data.clientId) {
        const platformMeta = [
          parsed.data.platform && parsed.data.platform !== 'unknown' ? parsed.data.platform : '',
          parsed.data.arch || '',
        ]
          .filter(Boolean)
          .join('-')
        const seen = store.recordClientSeen({
          clientId: parsed.data.clientId,
          version: parsed.data.version,
          platform: platformMeta,
          allowNew: store.hasSeenClient(parsed.data.clientId) || allowNewClientIp(ip),
        })
        if (seen.newMilestone) {
          notifyMilestone(seen.newMilestone)
        }
      }
      if (sent.messageIds.length) {
        store.recordReport({
          reportId,
          clientId: parsed.data.clientId,
          kind: parsed.data.kind,
          message: parsed.data.message,
          messageIds: sent.messageIds,
        })
      }
      console.log(`[feedback] delivered kind=${parsed.data.kind} logBytes=${parsed.data.log.length}`)
      return jsonReply(res, 200, { ok: true, reportId })
    } catch (err) {
      console.error(`[feedback] delivery error: ${err?.message || err}`)
      return jsonReply(res, 502, { ok: false, error: 'Upstream delivery failed' })
    }
  }
}

async function runTelegramPolling({ token, chatId, store, fetchImpl = fetch }) {
  let backoffMs = 2000
  while (true) {
    try {
      const offset = store.getUpdateOffset()
      const url = `https://api.telegram.org/bot${token}/getUpdates?offset=${offset}&timeout=25&allowed_updates=${encodeURIComponent(JSON.stringify(['message', 'edited_message', 'channel_post', 'edited_channel_post']))}`
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(35_000) })
      const body = await res.json().catch(() => null)
      if (!res.ok || !body?.ok) {
        throw new Error(`getUpdates HTTP ${res.status}`)
      }
      backoffMs = 2000
      for (const upd of body.result ?? []) {
        await processTelegramUpdate(upd, { store, token, chatId, fetchImpl })
        if (Number.isFinite(upd?.update_id)) {
          store.setUpdateOffset(upd.update_id + 1)
        }
      }
    } catch (err) {
      console.error(`[telegram-poll] ${err?.message || err}`)
      await new Promise((r) => setTimeout(r, backoffMs))
      backoffMs = Math.min(30_000, backoffMs * 2)
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim()
  const chatId = process.env.TELEGRAM_CHAT_ID?.trim()
  if (!token || !chatId) {
    console.error('Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID environment variable')
    process.exit(1)
  }
  const host = process.env.BIND_HOST || '127.0.0.1'
  const port = Number(process.env.PORT || 8787)
  const windowMs = Number(process.env.RATE_LIMIT_WINDOW_MS || 10 * 60 * 1000)
  const max = Number(process.env.RATE_LIMIT_MAX || 6)
  const stateFile = process.env.STATE_FILE?.trim() || (process.env.DATA_DIR ? path.join(process.env.DATA_DIR, 'relay-state.json') : '/tmp/nocturne-relay-state.json')
  if (stateFile.startsWith('/tmp/')) {
    console.warn(`[relay-store] WARNING: using ephemeral path ${stateFile}; set DATA_DIR or STATE_FILE for persistence across restarts`)
  }
  const store = createRelayStore(stateFile)
  const clientId = process.env.SOUNDCLOUD_CLIENT_ID?.trim()
  const clientSecret = process.env.SOUNDCLOUD_CLIENT_SECRET?.trim()
  const redirectUri = process.env.SOUNDCLOUD_REDIRECT_URI?.trim() || undefined
  const handler = createRelayHandler({
    token,
    chatId,
    store,
    allowIp: createRateLimiter({ max, windowMs }),
    soundCloudExchange: clientId && clientSecret ? createSoundCloudExchange({ clientId, clientSecret, redirectUri }) : undefined,
  })
  const server = http.createServer((req, res) => {
    void handler(req, res).catch((err) => {
      console.error(`[feedback] unhandled handler error: ${err?.message || err}`)
      try {
        if (!res.headersSent) {
          res.writeHead(500, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          })
        }
        if (!res.writableEnded) res.end(JSON.stringify({ ok: false, error: 'Internal server error' }))
      } catch {}
    })
  })
  server.headersTimeout = 15_000
  server.requestTimeout = 30_000
  server.listen(port, host, () => {
    console.log(`Alcyrel feedback relay listening on http://${host}:${port} (state=${stateFile})`)
  })
  if (process.env.POLL_TELEGRAM !== '0') {
    void runTelegramPolling({ token, chatId, store })
  }
  let shuttingDown = false
  const shutdown = (sig) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`[feedback] received ${sig}, flushing state…`)
    server.close(() => {
      void store.waitForFlush().finally(() => process.exit(0))
    })
    setTimeout(() => {
      void store.waitForFlush().finally(() => process.exit(0))
    }, 4000).unref()
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}
