import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  USER_MILESTONES,
  clientIp,
  createRateLimiter,
  createRelayHandler,
  createRelayStore,
  escapeHtml,
  formatStatsHtml,
  formatTelegramHtml,
  hashToken,
  processTelegramUpdate,
  validatePayload,
} from './server.mjs'

describe('feedback relay server', () => {
  it('validates feedback payloads strictly and strips unsafe characters from metadata', () => {
    expect(validatePayload(null).ok).toBe(false)
    expect(validatePayload({ kind: 'bug', message: '   ' }).ok).toBe(false)
    expect(validatePayload({ kind: 'bug', message: 'hi', clientId: 'short' }).ok).toBe(false)

    const valid = validatePayload({
      kind: 'idea',
      message: 'Добавить эквалайзер <3>',
      contact: '@tester\nspam',
      version: '0.3.5',
      platform: 'windows',
      arch: 'x86_64',
      log: '2026-11-16 line 1\n',
      clientId: 'client_1234567890abcdef',
      clientToken: 'tok_1234567890abcdef1234567890',
    })
    expect(valid.ok).toBe(true)
    if (valid.ok) {
      expect(valid.data.contact).toBe('@tester spam')
      expect(formatTelegramHtml(valid.data)).toContain('&lt;3&gt;')
      expect(formatTelegramHtml(valid.data)).toContain('Ответьте (Reply) сюда')
      expect(escapeHtml('a & b < c > d')).toBe('a &amp; b &lt; c &gt; d')
    }
  })

  it('rate-limits repeated submissions per IP within the window', () => {
    const allow = createRateLimiter({ max: 2, windowMs: 60_000 })
    expect(allow('1.2.3.4', 1000)).toBe(true)
    expect(allow('1.2.3.4', 2000)).toBe(true)
    expect(allow('1.2.3.4', 3000)).toBe(false)
    expect(allow('5.6.7.8', 3000)).toBe(true)
    expect(allow('1.2.3.4', 65_000)).toBe(true)
  })

  it('delivers short bug reports with attached log via Telegram sendDocument', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { message_id: 42, chat: { id: 999 } } }),
    }))
    const handler = createRelayHandler({
      token: 'BOT_TOKEN',
      chatId: '999',
      fetchImpl: fetchMock,
      readBody: async () => ({
        kind: 'bug',
        message: 'Не входит в SoundCloud',
        version: '0.3.5',
        platform: 'windows',
        arch: 'x86_64',
        log: '2026-11-16 13:06:53 UTC [sc] popup #0 created\n',
      }),
    })

    let statusCode = 0
    let bodyText = ''
    const req = { method: 'POST', url: '/nocturne-feedback', headers: { 'x-forwarded-for': '9.8.7.6' }, socket: {} }
    const res = {
      writeHead(code) {
        statusCode = code
      },
      end(chunk) {
        bodyText = String(chunk)
      },
    }

    await handler(req, res)
    expect(statusCode).toBe(200)
    expect(JSON.parse(bodyText)).toMatchObject({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://api.telegram.org/botBOT_TOKEN/sendDocument')
    const sentForm = fetchMock.mock.calls[0]?.[1]?.body
    expect(sentForm).toBeInstanceOf(FormData)
    expect(String(sentForm.get('caption'))).not.toContain('9.8.7.6')
    expect(String(sentForm.get('caption'))).not.toContain('<b>IP:</b>')
  })

  it('extracts client IP safely from proxy headers and strips IPv4-mapped prefix', () => {
    expect(clientIp({ headers: { 'x-forwarded-for': '1.1.1.1, 95.24.10.2' }, socket: {} })).toBe('95.24.10.2')
    expect(clientIp({ headers: { 'x-real-ip': '::ffff:192.0.2.55' }, socket: {} })).toBe('192.0.2.55')
    expect(clientIp({ headers: {}, socket: { remoteAddress: '::ffff:203.0.113.9' } })).toBe('203.0.113.9')
  })

  it('stores Telegram Reply answers per clientId and enforces token authentication on /inbox', async () => {
    const store = createRelayStore()
    const clientId = 'user-device-12345678'
    const clientToken = 'secret-token-0123456789abcdef'
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { message_id: 700, chat: { id: 555123 } } }),
    }))

    const handler = createRelayHandler({
      token: 'BOT_TOKEN',
      chatId: '@propsmanxr',
      fetchImpl: fetchMock,
      store,
      readBody: async () => ({
        kind: 'bug',
        message: 'В Spotify не работает трек',
        version: '0.3.7',
        platform: 'windows',
        arch: 'x86_64',
        clientId,
        clientToken,
      }),
    })

    const runReq = async (req) => {
      let code = 0
      let body = ''
      await handler(req, {
        writeHead(c) {
          code = c
        },
        end(chunk) {
          body = String(chunk)
        },
      })
      return { code, json: JSON.parse(body) }
    }

    const postRes = await runReq({ method: 'POST', url: '/nocturne-feedback', headers: {}, socket: {} })
    expect(postRes.code).toBe(200)
    expect(postRes.json.reportId).toMatch(/^r_/)

    // Stranger cannot reply from another Telegram chat
    const spoofRes = await processTelegramUpdate(
      {
        update_id: 1,
        message: {
          message_id: 701,
          chat: { id: 999999, type: 'private', username: 'attacker' },
          from: { id: 999999, is_bot: false, username: 'attacker' },
          reply_to_message: { message_id: 700, from: { is_bot: true } },
          text: 'Взломал',
        },
      },
      { store, token: 'BOT_TOKEN', chatId: '@propsmanxr', fetchImpl: fetchMock },
    )
    expect(spoofRes.handled).toBe(false)

    // Owner replies in Telegram -> routed directly to that client's inbox
    const replyRes = await processTelegramUpdate(
      {
        update_id: 2,
        message: {
          message_id: 702,
          chat: { id: 555123, type: 'private', username: 'propsmanxr' },
          from: { id: 555123, is_bot: false, username: 'propsmanxr' },
          reply_to_message: { message_id: 700, from: { is_bot: true } },
          text: 'Исправлено в 0.3.7, проверь пожалуйста!',
        },
      },
      { store, token: 'BOT_TOKEN', chatId: '@propsmanxr', fetchImpl: fetchMock },
    )
    expect(replyRes).toMatchObject({ handled: true, action: 'reply_saved', clientId })

    // Owner also posts an announcement via /announce
    const annRes = await processTelegramUpdate(
      {
        update_id: 3,
        message: {
          message_id: 703,
          chat: { id: 555123, type: 'private', username: 'propsmanxr' },
          from: { id: 555123, is_bot: false, username: 'propsmanxr' },
          text: '/announce Важно\nВышло обновление 0.3.7',
        },
      },
      { store, token: 'BOT_TOKEN', chatId: '@propsmanxr', fetchImpl: fetchMock },
    )
    expect(annRes).toMatchObject({ handled: true, action: 'announce' })

    // Wrong client token cannot read replies for that clientId
    const badInbox = await runReq({
      method: 'GET',
      url: '/nocturne-feedback/inbox',
      headers: { 'x-nocturne-client': clientId, 'x-nocturne-token': 'wrong-token-0123456789abcdefgh' },
      socket: {},
    })
    expect(badInbox.code).toBe(403)

    // Matching device receives both its targeted reply and global announcement
    const okInbox = await runReq({
      method: 'GET',
      url: '/nocturne-feedback/inbox',
      headers: { 'x-nocturne-client': clientId, 'x-nocturne-token': clientToken },
      socket: {},
    })
    expect(okInbox.code).toBe(200)
    expect(okInbox.json.replies).toHaveLength(1)
    expect(okInbox.json.replies[0]).toMatchObject({
      reportId: postRes.json.reportId,
      reportMessage: 'В Spotify не работает трек',
      message: 'Исправлено в 0.3.7, проверь пожалуйста!',
    })
    expect(okInbox.json.announcements).toHaveLength(1)
    expect(okInbox.json.announcements[0]).toMatchObject({
      title: 'Важно',
      message: 'Вышло обновление 0.3.7',
    })
  })

  it('does not disclose replies left by an expired client registration', async () => {
    const store = createRelayStore()
    const clientId = 'expired-device-12345678'
    const clientToken = 'new-token-0123456789abcdef'
    store.recordReport({ reportId: 'previous', clientId, kind: 'bug', message: 'Prior report', messageIds: [808] })
    store.addOrUpdateReply({ clientId, reportId: 'previous', tgMessageId: 809, message: 'Private reply' })

    const handler = createRelayHandler({ store })
    const req = {
      method: 'GET',
      url: '/nocturne-feedback/inbox',
      headers: { 'x-nocturne-client': clientId, 'x-nocturne-token': clientToken },
      socket: {},
    }
    const response = { writeHead: vi.fn(), end: vi.fn() }
    await handler(req, response)
    expect(response.writeHead).toHaveBeenCalledWith(200, expect.any(Object))
    expect(JSON.parse(response.end.mock.calls[0][0])).toMatchObject({ replies: [] })

    expect(store.verifyOrRegisterClient(clientId, clientToken).ok).toBe(true)
    expect(store.getInbox(clientId).replies).toEqual([])
    expect(store.findReportByMessageId(808)).toBeNull()
  })

  it('ignores spoofed X-Real-Ip when X-Forwarded-For is set by reverse proxy and ignores forwarded headers from non-loopback peers', () => {
    expect(
      clientIp({
        headers: { 'x-real-ip': '10.0.0.1', 'x-forwarded-for': '203.0.113.1, 198.51.100.7' },
        socket: { remoteAddress: '127.0.0.1' },
      }),
    ).toBe('198.51.100.7')

    expect(
      clientIp({
        headers: { 'x-real-ip': '10.0.0.1', 'x-forwarded-for': '198.51.100.7' },
        socket: { remoteAddress: '203.0.113.42' },
      }),
    ).toBe('203.0.113.42')
  })

  it('bounds rate-limiter map size under distinct-IP floods without losing recent entries', () => {
    const allow = createRateLimiter({ max: 1, windowMs: 60_000, maxKeys: 16 })
    for (let i = 0; i < 64; i++) {
      expect(allow(`198.51.100.${i}`, 1000 + i)).toBe(true)
    }
    // Most recent IP is still rate-limited within the window
    expect(allow('198.51.100.63', 2000)).toBe(false)
    // Oldest IP was evicted due to bounded capacity
    expect(allow('198.51.100.0', 2000)).toBe(true)
  })

  it('does not register a new client when Telegram delivery fails', async () => {
    const store = createRelayStore()
    const clientId = 'failed-delivery-12345678'
    const clientToken = 'secret-token-0123456789abcdef'
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 500,
      json: async () => ({ ok: false }),
    }))
    const handler = createRelayHandler({
      token: 'BOT_TOKEN',
      chatId: '999',
      fetchImpl: fetchMock,
      store,
      readBody: async () => ({
        kind: 'bug',
        message: 'Broken upstream',
        version: '0.3.9',
        platform: 'windows',
        arch: 'x86_64',
        clientId,
        clientToken,
      }),
    })
    const res = { writeHead: vi.fn(), end: vi.fn() }
    await handler({ method: 'POST', url: '/', headers: {}, socket: { remoteAddress: '127.0.0.1' } }, res)
    expect(res.writeHead).toHaveBeenCalledWith(502, expect.any(Object))
    expect(store.verifyClient(clientId, clientToken)).toBe('unknown')
  })

  it('keeps Telegram sendMessage plain text within 4096 chars even for MAX_MESSAGE_CHARS payloads', () => {
    const longMsg = 'A'.repeat(4000)
    const html = formatTelegramHtml({
      kind: 'bug',
      message: longMsg,
      contact: '@someone_with_long_handle_1234567890',
      version: '0.3.9',
      platform: 'windows',
      arch: 'x86_64',
      ip: '203.0.113.9',
      clientId: 'client_1234567890abcdef',
    })
    const plain = html.replace(/<[^>]+>/g, '')
    expect(plain.length).toBeLessThanOrEqual(4096)
  })

  it('respects numeric TELEGRAM_CHAT_ID over stale persisted ownerChatId and accepts channel_post announcements', async () => {
    const store = createRelayStore()
    store.setOwnerChatId('111111')
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { message_id: 10 } }),
    }))

    // Old cached ownerChatId must NOT be authorized when configured chatId is a different numeric ID
    const staleRes = await processTelegramUpdate(
      {
        update_id: 10,
        message: {
          message_id: 800,
          chat: { id: 111111, type: 'private' },
          from: { id: 111111, is_bot: false },
          text: '/announce Stale\nShould be ignored',
        },
      },
      { store, token: 'BOT_TOKEN', chatId: '-100222333444', fetchImpl: fetchMock },
    )
    expect(staleRes.handled).toBe(false)

    // Channel posts from the configured numeric channel ID are handled
    const chanRes = await processTelegramUpdate(
      {
        update_id: 11,
        channel_post: {
          message_id: 801,
          chat: { id: -100222333444, type: 'channel' },
          text: '/announce Канал\nНовость из канала',
        },
      },
      { store, token: 'BOT_TOKEN', chatId: '-100222333444', fetchImpl: fetchMock },
    )
    expect(chanRes).toMatchObject({ handled: true, action: 'announce' })
  })

  it('prevents Object.prototype key collisions on clientId/msgId and sends X-Content-Type-Options: nosniff', async () => {
    const store = createRelayStore()
    const protoKey = '__defineGetter__'
    const token = 'secret-token-0123456789abcdef'
    expect(store.verifyClient(protoKey, token)).toBe('unknown')
    expect(store.findReportByMessageId('constructor')).toBeNull()
    expect(store.verifyOrRegisterClient(protoKey, token)).toEqual({ ok: true, registered: true })
    expect(store.verifyClient(protoKey, token)).toBe('ok')
    expect(store.verifyClient(protoKey, 'wrong-token-0123456789abcdef')).toBe('mismatch')

    const handler = createRelayHandler({ store })
    const res = { writeHead: vi.fn(), end: vi.fn() }
    await handler({ method: 'GET', url: '/health', headers: {}, socket: {} }, res)
    expect(res.writeHead).toHaveBeenCalledWith(
      200,
      expect.objectContaining({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' }),
    )
  })

  it('tracks seenClients as SHA-256 hashes only, updates metadata safely, and stays backward-compatible with legacy state.json', async () => {
    expect(USER_MILESTONES).toEqual([10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000, 100000])

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-stats-legacy-'))
    const stateFile = path.join(dir, 'state.json')
    try {
      // Legacy state.json without seenClients or milestonesNotified
      fs.writeFileSync(
        stateFile,
        JSON.stringify({
          updateOffset: 42,
          ownerChatId: '777',
          clientTokens: {},
          reportsByMsg: {},
          replies: {},
          announcements: [{ id: 'ann_1', title: 'Hi', message: 'Legacy', createdAt: 1000 }],
        }),
      )

      const store = createRelayStore(stateFile)
      expect(store.getUpdateOffset()).toBe(42)
      expect(store.getOwnerChatId()).toBe('777')
      expect(store.getStats(10_000)).toEqual({
        total: 0,
        active24h: 0,
        active7d: 0,
        active30d: 0,
        new24h: 0,
        new7d: 0,
        versions30d: [],
      })

      const rawClientId = 'privacy_client_1234567890'
      expect(store.hasSeenClient(rawClientId)).toBe(false)

      const first = store.recordClientSeen({
        clientId: rawClientId,
        version: '0.4.5\n\textra',
        platform: 'windows-x86_64',
        now: 1_000_000,
      })
      expect(first).toEqual({ isNew: true, total: 1, newMilestone: null })
      expect(store.hasSeenClient(rawClientId)).toBe(true)

      // Existing client updates lastSeen and non-empty sanitized version/platform (max 32 chars)
      const longVer = '0.4.6-' + 'v'.repeat(40)
      const second = store.recordClientSeen({
        clientId: rawClientId,
        version: longVer,
        platform: '',
        now: 2_000_000,
      })
      expect(second).toEqual({ isNew: false, total: 1, newMilestone: null })

      // allowNew: false ignores unknown clients
      const blocked = store.recordClientSeen({
        clientId: 'blocked_client_1234567890',
        version: '0.4.5',
        platform: 'linux',
        now: 2_000_000,
        allowNew: false,
      })
      expect(blocked).toEqual({ isNew: false, total: 1, newMilestone: null })
      expect(store.hasSeenClient('blocked_client_1234567890')).toBe(false)

      await store.waitForFlush()

      // Persisted state.json must NEVER contain raw clientId in seenClients, only its SHA-256 hash
      const persistedText = fs.readFileSync(stateFile, 'utf8')
      expect(persistedText).not.toContain(rawClientId)
      const persisted = JSON.parse(persistedText)
      const expectedHash = hashToken(rawClientId)
      expect(persisted.seenClients[expectedHash]).toEqual({
        firstSeen: 1_000_000,
        lastSeen: 2_000_000,
        version: longVer.slice(0, 32),
        platform: 'windows-x86_64',
      })
      expect(persisted.milestonesNotified).toEqual([])

      // Reloading store preserves seenClients
      const reloaded = createRelayStore(stateFile)
      expect(reloaded.hasSeenClient(rawClientId)).toBe(true)
      expect(reloaded.getStats(2_000_000).total).toBe(1)
      expect(reloaded.getStats(2_000_000).versions30d).toEqual([[longVer.slice(0, 32), 1]])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('triggers milestones once, deduplicates across restarts, and collapses jumped milestones', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-stats-milestones-'))
    const stateFile = path.join(dir, 'state.json')
    try {
      const store = createRelayStore(stateFile)
      for (let i = 1; i <= 9; i++) {
        const res = store.recordClientSeen({ clientId: `milestone_client_${String(i).padStart(6, '0')}`, now: 1000 + i })
        expect(res).toEqual({ isNew: true, total: i, newMilestone: null })
      }
      const tenth = store.recordClientSeen({ clientId: 'milestone_client_000010', now: 1010 })
      expect(tenth).toEqual({ isNew: true, total: 10, newMilestone: 10 })

      const eleventh = store.recordClientSeen({ clientId: 'milestone_client_000011', now: 1011 })
      expect(eleventh).toEqual({ isNew: true, total: 11, newMilestone: null })
      await store.waitForFlush()

      // Restart from disk: milestone 10 must not duplicate
      const reloaded = createRelayStore(stateFile)
      const twelfth = reloaded.recordClientSeen({ clientId: 'milestone_client_000012', now: 1012 })
      expect(twelfth).toEqual({ isNew: true, total: 12, newMilestone: null })

      // Jump scenario: pre-populated state with 26 clients and empty milestonesNotified
      const jumpFile = path.join(dir, 'jump-state.json')
      const seeded = {}
      for (let i = 1; i <= 26; i++) {
        seeded[hashToken(`jump_client_${String(i).padStart(6, '0')}`)] = {
          firstSeen: 1000,
          lastSeen: 1000,
          version: '0.4.5',
          platform: 'windows',
        }
      }
      fs.writeFileSync(jumpFile, JSON.stringify({ seenClients: seeded, milestonesNotified: [] }))
      const jumpStore = createRelayStore(jumpFile)
      const afterJump = jumpStore.recordClientSeen({ clientId: 'jump_client_000027', now: 2000 })
      expect(afterJump).toEqual({ isNew: true, total: 27, newMilestone: 25 })
      await jumpStore.waitForFlush()
      expect(JSON.parse(fs.readFileSync(jumpFile, 'utf8')).milestonesNotified).toEqual([10, 25])

      // Next client does not trigger 10 or 25 again
      expect(jumpStore.recordClientSeen({ clientId: 'jump_client_000028', now: 2001 }).newMilestone).toBeNull()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('evicts oldest-lastSeen entries when seenClients exceeds capacity while keeping total monotonic', () => {
    const store = createRelayStore()
    store.recordClientSeen({ clientId: 'evict_client_aaaa1111', now: 100, maxSeenClients: 3 })
    store.recordClientSeen({ clientId: 'evict_client_bbbb2222', now: 200, maxSeenClients: 3 })
    store.recordClientSeen({ clientId: 'evict_client_cccc3333', now: 300, maxSeenClients: 3 })
    // Refresh client A so client B now has the oldest lastSeen
    store.recordClientSeen({ clientId: 'evict_client_aaaa1111', now: 500, maxSeenClients: 3 })
    const fourth = store.recordClientSeen({ clientId: 'evict_client_dddd4444', now: 400, maxSeenClients: 3 })

    expect(fourth).toEqual({ isNew: true, total: 4, newMilestone: null })
    expect(store.hasSeenClient('evict_client_bbbb2222')).toBe(false)
    expect(store.hasSeenClient('evict_client_aaaa1111')).toBe(true)
    expect(store.hasSeenClient('evict_client_cccc3333')).toBe(true)
    expect(store.hasSeenClient('evict_client_dddd4444')).toBe(true)
    expect(store.getStats(500).total).toBe(4)
  })

  it('computes active/new windows, top-8 version breakdown, and formats escaped Russian stats HTML', () => {
    const store = createRelayStore()
    const HOUR = 3600 * 1000
    const DAY = 24 * HOUR
    const now = 1_800_000_000_000

    // 1 client seen 45 days ago (outside 30d window)
    store.recordClientSeen({ clientId: 'stats_old_45d_000001', version: '0.1.0', now: now - 45 * DAY })
    // 1 client first seen 10d ago, active 2h ago
    store.recordClientSeen({ clientId: 'stats_ret_10d_000002', version: '0.4.5', now: now - 10 * DAY })
    store.recordClientSeen({ clientId: 'stats_ret_10d_000002', version: '0.4.5', now: now - 2 * HOUR })
    // 1 client new 3d ago
    store.recordClientSeen({ clientId: 'stats_new_3d__000003', version: '0.4.5', now: now - 3 * DAY })
    // 1 client new 15d ago
    store.recordClientSeen({ clientId: 'stats_new_15d_000004', version: '0.4.4', now: now - 15 * DAY })
    // 8 extra distinct versions active within 24h (so 10 versions total within 30d -> capped to top 8)
    for (let i = 1; i <= 8; i++) {
      store.recordClientSeen({
        clientId: `stats_ver_top_${String(i).padStart(6, '0')}`,
        version: i === 1 ? '0.4.<script>&' : `0.3.${i}`,
        now: now - HOUR,
      })
    }

    const stats = store.getStats(now)
    expect(stats.total).toBe(12)
    expect(stats.active24h).toBe(9)
    expect(stats.active7d).toBe(10)
    expect(stats.active30d).toBe(11)
    expect(stats.new24h).toBe(8)
    expect(stats.new7d).toBe(9)
    expect(stats.versions30d).toHaveLength(8)
    expect(stats.versions30d[0]).toEqual(['0.4.5', 2])
    expect(stats.versions30d.some(([v]) => v === '0.1.0')).toBe(false)

    const html = formatStatsHtml(stats)
    expect(html).toContain('<b>📊 Статистика Alcyrel</b>')
    expect(html).toContain('👥 Всего уникальных установок: <b>12</b>')
    expect(html).toContain('🟢 Активных за 24 ч: <b>9</b>')
    expect(html).toContain('📅 За 7 дней: <b>10</b> · За 30 дней: <b>11</b>')
    expect(html).toContain('✨ Новых: <b>+8</b> за 24 ч · <b>+9</b> за 7 дн')
    expect(html).toContain('📦 Версии (30 дн):')
    expect(html).toContain('<code>0.4.5</code> — 2')
    expect(html).toContain('<code>0.4.&lt;script&gt;&amp;</code> — 1')
    expect(html).not.toContain('<script>')

    // Fallback to all clients when active30d === 0
    const allInactiveStats = store.getStats(now + 60 * DAY)
    expect(allInactiveStats.active30d).toBe(0)
    expect(allInactiveStats.versions30d.length).toBeGreaterThan(0)

    // Empty versions omits versions line
    const emptyHtml = formatStatsHtml({
      total: 0,
      active24h: 0,
      active7d: 0,
      active30d: 0,
      new24h: 0,
      new7d: 0,
      versions30d: [],
    })
    expect(emptyHtml).not.toContain('📦 Версии (30 дн):')
  })

  it('tracks clients on GET /inbox and POST /, enforces per-IP new-client quota without blocking existing clients, and fires milestone notices safely', async () => {
    const store = createRelayStore()
    const tgCalls = []
    let failMilestone = false
    const fetchMock = vi.fn(async (url, opts) => {
      const payload = typeof opts?.body === 'string' ? JSON.parse(opts.body) : null
      tgCalls.push({ url: String(url), payload })
      if (failMilestone) {
        throw new Error('Telegram unreachable')
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { message_id: 900 + tgCalls.length, chat: { id: 555 } } }),
      }
    })

    const allowNewClientIp = createRateLimiter({ max: 2, windowMs: 24 * 60 * 60 * 1000 })
    const handler = createRelayHandler({
      token: 'BOT_TOKEN',
      chatId: '555',
      fetchImpl: fetchMock,
      store,
      allowInboxIp: createRateLimiter({ max: 100, windowMs: 60_000 }),
      allowNewClientIp,
      readBody: async () => ({
        kind: 'bug',
        message: 'Test report',
        version: '0.4.5',
        platform: 'windows',
        arch: 'x86_64',
        clientId: 'post_client_0000000001',
        clientToken: 'tok_post_client_000000000000001',
      }),
    })

    const runReq = async (req) => {
      let code = 0
      let body = ''
      await handler(req, {
        writeHead(c) {
          code = c
        },
        end(chunk) {
          body = String(chunk)
        },
      })
      return { code, json: JSON.parse(body) }
    }

    // 1) POST / registers client via feedback submission (uses 1 of 2 quota for IP 1.1.1.1)
    const postRes = await runReq({
      method: 'POST',
      url: '/nocturne-feedback',
      headers: { 'x-forwarded-for': '1.1.1.1' },
      socket: { remoteAddress: '127.0.0.1' },
    })
    expect(postRes.code).toBe(200)
    expect(store.hasSeenClient('post_client_0000000001')).toBe(true)

    // 2) Wrong token on GET /inbox returns 403 and does not count or alter stats
    const badAuth = await runReq({
      method: 'GET',
      url: '/nocturne-feedback/inbox',
      headers: {
        'x-forwarded-for': '1.1.1.1',
        'x-nocturne-client': 'post_client_0000000001',
        'x-nocturne-token': 'wrong_token_000000000000000000',
        'x-nocturne-version': '9.9.9',
      },
      socket: { remoteAddress: '127.0.0.1' },
    })
    expect(badAuth.code).toBe(403)
    expect(store.getStats().versions30d).toEqual([['0.4.5', 1]])

    // 3) Second new client from same IP 1.1.1.1 via GET /inbox succeeds (uses 2 of 2 quota)
    const secondClient = await runReq({
      method: 'GET',
      url: '/nocturne-feedback/inbox',
      headers: {
        'x-forwarded-for': '1.1.1.1',
        'x-nocturne-client': 'inbox_client_000000002',
        'x-nocturne-token': 'tok_inbox_client_00000000000002',
        'x-nocturne-version': '0.4.6',
        'x-nocturne-platform': 'windows-x86_64',
      },
      socket: { remoteAddress: '127.0.0.1' },
    })
    expect(secondClient.code).toBe(200)
    expect(store.hasSeenClient('inbox_client_000000002')).toBe(true)
    expect(store.getStats().total).toBe(2)

    // 4) Third brand-new client from same IP 1.1.1.1 is NOT added to seenClients, yet /inbox still returns 200
    const spamClient = await runReq({
      method: 'GET',
      url: '/nocturne-feedback/inbox',
      headers: {
        'x-forwarded-for': '1.1.1.1',
        'x-nocturne-client': 'spam_client_0000000003',
        'x-nocturne-token': 'tok_spam_client_000000000000003',
        'x-nocturne-version': '0.4.6',
      },
      socket: { remoteAddress: '127.0.0.1' },
    })
    expect(spamClient.code).toBe(200)
    expect(store.hasSeenClient('spam_client_0000000003')).toBe(false)
    expect(store.getStats().total).toBe(2)

    // 5) Existing client from exhausted IP 1.1.1.1 STILL updates version/lastSeen freely
    const existingRefresh = await runReq({
      method: 'GET',
      url: '/nocturne-feedback/inbox',
      headers: {
        'x-forwarded-for': '1.1.1.1',
        'x-nocturne-client': 'inbox_client_000000002',
        'x-nocturne-token': 'tok_inbox_client_00000000000002',
        'x-nocturne-version': '0.4.7',
      },
      socket: { remoteAddress: '127.0.0.1' },
    })
    expect(existingRefresh.code).toBe(200)
    expect(store.getStats().versions30d).toContainEqual(['0.4.7', 1])

    // 6) Add 7 more unique clients from distinct IPs (total = 9), then 10th triggers milestone notification
    for (let i = 3; i <= 9; i++) {
      const r = await runReq({
        method: 'GET',
        url: '/nocturne-feedback/inbox',
        headers: {
          'x-forwarded-for': `2.2.2.${i}`,
          'x-nocturne-client': `unique_client_${String(i).padStart(8, '0')}`,
          'x-nocturne-token': `tok_unique_client_${String(i).padStart(16, '0')}`,
          'x-nocturne-version': '0.4.7',
        },
        socket: { remoteAddress: '127.0.0.1' },
      })
      expect(r.code).toBe(200)
    }
    const callsBeforeMilestone = tgCalls.length

    const tenth = await runReq({
      method: 'GET',
      url: '/nocturne-feedback/inbox',
      headers: {
        'x-forwarded-for': '2.2.2.10',
        'x-nocturne-client': 'unique_client_00000010',
        'x-nocturne-token': 'tok_unique_client_0000000000000010',
        'x-nocturne-version': '0.4.7',
      },
      socket: { remoteAddress: '127.0.0.1' },
    })
    expect(tenth.code).toBe(200)
    await new Promise((r) => setImmediate(r))

    expect(tgCalls.length).toBe(callsBeforeMilestone + 1)
    const milestoneCall = tgCalls[tgCalls.length - 1]
    expect(milestoneCall.url).toBe('https://api.telegram.org/botBOT_TOKEN/sendMessage')
    expect(milestoneCall.payload).toMatchObject({
      chat_id: '555',
      parse_mode: 'HTML',
    })
    expect(milestoneCall.payload.text).toContain('🎉 <b>Alcyrel достиг 10 уникальных пользователей!</b>')
    expect(milestoneCall.payload.text).toContain('/stats')

    // 7) Telegram network error during milestone notification (25th client) must NEVER fail /inbox
    for (let i = 11; i <= 24; i++) {
      store.recordClientSeen({ clientId: `seed_client_${String(i).padStart(10, '0')}` })
    }
    failMilestone = true
    const twentyFifth = await runReq({
      method: 'GET',
      url: '/nocturne-feedback/inbox',
      headers: {
        'x-forwarded-for': '2.2.2.25',
        'x-nocturne-client': 'unique_client_00000025',
        'x-nocturne-token': 'tok_unique_client_0000000000000025',
        'x-nocturne-version': '0.4.7',
      },
      socket: { remoteAddress: '127.0.0.1' },
    })
    expect(twentyFifth.code).toBe(200)
    expect(twentyFifth.json.ok).toBe(true)
    await new Promise((r) => setImmediate(r))
  })

  it('handles Telegram /stats for authorized owner only and ignores edits', async () => {
    const store = createRelayStore()
    store.recordClientSeen({ clientId: 'tg_stats_client_00000001', version: '0.4.5', platform: 'windows-x86_64' })
    const sentMessages = []
    const fetchMock = vi.fn(async (url, opts) => {
      sentMessages.push({ url: String(url), payload: JSON.parse(opts.body) })
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { message_id: 1001 } }),
      }
    })

    // Unauthorized chat is ignored
    const unauth = await processTelegramUpdate(
      {
        update_id: 20,
        message: {
          message_id: 901,
          chat: { id: 888888, type: 'private', username: 'stranger' },
          from: { id: 888888, is_bot: false, username: 'stranger' },
          text: '/stats',
        },
      },
      { store, token: 'BOT_TOKEN', chatId: '555123', fetchImpl: fetchMock },
    )
    expect(unauth).toEqual({ handled: false })
    expect(sentMessages).toHaveLength(0)

    // Edited /stats message is ignored
    const edited = await processTelegramUpdate(
      {
        update_id: 21,
        edited_message: {
          message_id: 902,
          chat: { id: 555123, type: 'private' },
          from: { id: 555123, is_bot: false },
          text: '/stats',
        },
      },
      { store, token: 'BOT_TOKEN', chatId: '555123', fetchImpl: fetchMock },
    )
    expect(edited).toEqual({ handled: false })
    expect(sentMessages).toHaveLength(0)

    // Authorized owner /stats@AlcyrelBot replies with HTML stats
    const ok = await processTelegramUpdate(
      {
        update_id: 22,
        message: {
          message_id: 903,
          chat: { id: 555123, type: 'private' },
          from: { id: 555123, is_bot: false },
          text: '/stats@AlcyrelBot',
        },
      },
      { store, token: 'BOT_TOKEN', chatId: '555123', fetchImpl: fetchMock },
    )
    expect(ok).toEqual({ handled: true, action: 'stats' })
    expect(sentMessages).toHaveLength(1)
    expect(sentMessages[0].url).toBe('https://api.telegram.org/botBOT_TOKEN/sendMessage')
    expect(sentMessages[0].payload).toMatchObject({
      chat_id: 555123,
      parse_mode: 'HTML',
      reply_parameters: { message_id: 903 },
    })
    expect(sentMessages[0].payload.text).toContain('<b>📊 Статистика Alcyrel</b>')
    expect(sentMessages[0].payload.text).toContain('👥 Всего уникальных установок: <b>1</b>')
    expect(sentMessages[0].payload.text).toContain('<code>0.4.5</code> — 1')
  })

  it('sends milestone notification via resolved ownerChatId when triggered by POST /', async () => {
    const store = createRelayStore()
    for (let i = 1; i <= 9; i++) {
      store.recordClientSeen({ clientId: `pre_post_client_${String(i).padStart(6, '0')}` })
    }
    const calls = []
    const fetchMock = vi.fn(async (url, opts) => {
      calls.push({ url: String(url), payload: typeof opts?.body === 'string' ? JSON.parse(opts.body) : null })
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { message_id: 500 + calls.length, chat: { id: 777888 } } }),
      }
    })

    const handler = createRelayHandler({
      token: 'BOT_TOKEN',
      chatId: '@owner_handle',
      fetchImpl: fetchMock,
      store,
      readBody: async () => ({
        kind: 'idea',
        message: 'Great app',
        version: '0.4.5',
        platform: 'windows',
        arch: 'x86_64',
        clientId: 'tenth_post_client_0001',
        clientToken: 'tok_tenth_post_client_000000001',
      }),
    })

    let statusCode = 0
    await handler(
      { method: 'POST', url: '/nocturne-feedback', headers: {}, socket: { remoteAddress: '127.0.0.1' } },
      {
        writeHead(c) {
          statusCode = c
        },
        end() {},
      },
    )
    await new Promise((r) => setImmediate(r))

    expect(statusCode).toBe(200)
    expect(calls).toHaveLength(2)
    expect(calls[1].url).toBe('https://api.telegram.org/botBOT_TOKEN/sendMessage')
    expect(calls[1].payload).toMatchObject({
      chat_id: '777888',
      parse_mode: 'HTML',
    })
    expect(calls[1].payload.text).toContain('🎉 <b>Alcyrel достиг 10 уникальных пользователей!</b>')
  })
})
