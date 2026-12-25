import { Channel, invoke as tauriInvoke } from '@tauri-apps/api/core'
import { create } from 'zustand'
import { useSheet } from '../app/sheetStore'
import { toast } from '../app/toast'
import * as vk from '../vk/api'
import { describeError } from '../vk/errors'
import { describeScError } from '../sc/errors'
import { isLocalTrack, serviceOf, type Playlist, type Track } from '../vk/models'
import { useSettings } from './settings'
import { invoke, isTauri } from './tauri'

export const CANCELLED_ERROR = 'Загрузка отменена'

export type DownloadStatus = 'queued' | 'downloading' | 'done' | 'error'

export interface DownloadProgress {
  done: number
  total: number
  percent: number
}

export interface DownloadResult {
  path: string
  fileName: string
  bytes: number
  format: string
}

export interface DownloadItem {
  id: string
  trackKey: string
  artist: string
  title: string
  service: 'vk' | 'sc'
  status: DownloadStatus
  percent: number
  path?: string
  fileName?: string
  error?: string
  batchId?: string
}

export interface DownloadBatch {
  id: string
  label: string
  total: number
  done: number
  failed: number
  finished: boolean
}

export interface LocalTrackInfo {
  id: string
  path: string
  fileName: string
  artist: string
  title: string
  album?: string | null
  duration: number
  format: string
  bytes: number
  modifiedAt: number
  coverUrl?: string | null
}

interface DownloadTrackPayload {
  downloadId?: string
  service: 'vk' | 'sc'
  trackId?: number
  streamUrl?: string
  artist: string
  title: string
  subtitle?: string
  album?: string
  coverUrl?: string
  targetDir?: string
}

interface DownloadsState {
  items: DownloadItem[]
  batch: DownloadBatch | null
  trayDismissed: boolean
  localTracks: Track[]
  localLoading: boolean
  localLoaded: boolean
  localError: string | null
  downloadedStems: Record<string, string>
}

interface QueuedTask {
  id: string
  track: Track
  service: 'vk' | 'sc'
  batchId?: string
}

const MAX_CONCURRENCY = 2
const VK_URL_MAX_AGE_MS = 10 * 60_000
const MAX_HISTORY_ITEMS = 40
const BATCH_CONFIRM_THRESHOLD = 30

let seq = 0
let activeCount = 0
const pendingQueue: QueuedTask[] = []
const cancelledIds = new Set<string>()
let localRefreshInFlight: Promise<Track[]> | null = null
let localRefreshQueued = false

export const useDownloads = create<DownloadsState>(() => ({
  items: [],
  batch: null,
  trayDismissed: false,
  localTracks: [],
  localLoading: false,
  localLoaded: false,
  localError: null,
  downloadedStems: {},
}))

function normalizeStemPart(raw: string | undefined | null): string {
  return (raw ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function normalizeTrackStem(artist: string, title: string): string {
  const a = normalizeStemPart(artist)
  const t = normalizeStemPart(title)
  if (a && t) return `${a} - ${t}`
  return a || t
}

export function findDownloadedPath(track: Pick<Track, 'artist' | 'title'>): string | null {
  const stems = useDownloads.getState().downloadedStems
  const artist = (track.artist ?? '').trim()
  const hasRealArtist = Boolean(artist) && artist !== 'Неизвестный исполнитель'
  const fullKey = normalizeTrackStem(hasRealArtist ? artist : '', track.title)
  if (fullKey && stems[fullKey]) return stems[fullKey]
  if (!hasRealArtist) {
    const titleKey = normalizeTrackStem('', track.title)
    if (titleKey && stems[titleKey]) return stems[titleKey]
  }
  return null
}

export function isTrackDownloaded(track: Pick<Track, 'artist' | 'title'>): boolean {
  return findDownloadedPath(track) !== null
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 Б'
  if (bytes < 1024) return `${Math.round(bytes)} Б`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} КБ`
  if (bytes < 1024 * 1024 * 1024) {
    const mb = bytes / (1024 * 1024)
    return `${(mb >= 100 ? Math.round(mb) : Math.round(mb * 10) / 10).toString().replace('.', ',')} МБ`
  }
  const gb = bytes / (1024 * 1024 * 1024)
  return `${(Math.round(gb * 100) / 100).toString().replace('.', ',')} ГБ`
}

function hashLocalId(raw: string): number {
  const parsed = Number.parseInt(raw.slice(0, 12), 16)
  if (Number.isSafeInteger(parsed) && parsed > 0) return parsed
  let h = 2166136261
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0) || 1
}

function localInfoToTrack(item: LocalTrackInfo): Track {
  const coverUrl = item.coverUrl || undefined
  const artist = item.artist?.trim() || ''
  const title = item.title?.trim() || item.fileName
  return {
    id: hashLocalId(item.id),
    ownerId: 0,
    key: `local_${item.id}`,
    artist: artist || 'Неизвестный исполнитель',
    title,
    duration: Math.max(0, Math.round(item.duration || 0)),
    album: item.album ? { id: 0, ownerId: 0, title: item.album } : undefined,
    cover: coverUrl ? { s: coverUrl, m: coverUrl, l: coverUrl } : undefined,
    playable: true,
    hasLyrics: false,
    liked: false,
    explicit: false,
    artists: artist ? [{ name: artist }] : [],
    urlFetchedAt: 0,
    localPath: item.path,
    localBytes: item.bytes,
    localFormat: item.format,
  }
}

function buildDownloadedStems(tracks: Track[]): Record<string, string> {
  const map: Record<string, string> = {}
  for (const t of tracks) {
    if (!t.localPath) continue
    const artist = t.artists.length > 0 ? t.artist : ''
    const key = normalizeTrackStem(artist, t.title)
    if (key && !map[key]) map[key] = t.localPath
  }
  return map
}

export async function refreshLocalDownloads(): Promise<Track[]> {
  if (!isTauri()) {
    useDownloads.setState({
      localTracks: [],
      localLoading: false,
      localLoaded: true,
      localError: null,
      downloadedStems: {},
    })
    return []
  }

  if (localRefreshInFlight) {
    localRefreshQueued = true
    return localRefreshInFlight
  }

  const run = (async (): Promise<Track[]> => {
    useDownloads.setState({ localLoading: true, localError: null })
    const configuredDir = useSettings.getState().downloadDir.trim() || null
    try {
      const raw = await invoke<LocalTrackInfo[]>('download_list_local', { configuredDir })
      const list = Array.isArray(raw) ? raw.map(localInfoToTrack) : []
      useDownloads.setState({
        localTracks: list,
        localLoading: false,
        localLoaded: true,
        localError: null,
        downloadedStems: buildDownloadedStems(list),
      })
      return list
    } catch (err) {
      useDownloads.setState({
        localLoading: false,
        localLoaded: true,
        localError: sanitizeDownloadError(err),
      })
      return useDownloads.getState().localTracks
    }
  })()

  localRefreshInFlight = run
  try {
    return await run
  } finally {
    if (localRefreshInFlight === run) {
      localRefreshInFlight = null
      if (localRefreshQueued) {
        localRefreshQueued = false
        void refreshLocalDownloads()
      }
    }
  }
}

export async function resolveLocalStreamUrl(localPath: string): Promise<string> {
  if (!isTauri()) {
    throw new Error('Воспроизведение локальных файлов доступно в настольном приложении')
  }
  const configuredDir = useSettings.getState().downloadDir.trim() || null
  return invoke<string>('download_local_stream', { path: localPath, configuredDir })
}

async function detachDeletedLocalFromPlayer(localPath: string): Promise<void> {
  try {
    const { usePlayer } = await import('../player/store')
    const state = usePlayer.getState()
    const q = state.queue
    if (q) {
      for (let pos = q.order.length - 1; pos >= 0; pos--) {
        const idx = q.order[pos]
        const item = idx !== undefined ? q.items[idx] : undefined
        if (item?.localPath === localPath) {
          usePlayer.getState().removeFromQueue(pos)
        }
      }
    } else if (state.current?.localPath === localPath) {
      state.pause()
    }
    if (typeof usePlayer.getState().removeHistoryByLocalPath === 'function') {
      usePlayer.getState().removeHistoryByLocalPath(localPath)
    }
  } catch {
    /* ignore in headless tests where player store is not initialized */
  }
}

export async function deleteLocalDownload(localPath: string): Promise<boolean> {
  if (!isTauri()) return false
  const configuredDir = useSettings.getState().downloadDir.trim() || null
  try {
    // Pause first if this exact local file is playing or loading so Windows does not hold an open handle.
    try {
      const { usePlayer } = await import('../player/store')
      const player = usePlayer.getState()
      if (player.current?.localPath === localPath && (player.isPlaying || player.isLoading)) {
        player.pause()
      }
    } catch {
      /* ignore when player store is unavailable */
    }
    await invoke('download_delete_local', { path: localPath, configuredDir })
    await detachDeletedLocalFromPlayer(localPath)
    useDownloads.setState((s) => {
      const localTracks = s.localTracks.filter((t) => t.localPath !== localPath)
      const items = s.items.filter((i) => i.path !== localPath)
      return {
        localTracks,
        items,
        downloadedStems: buildDownloadedStems(localTracks),
      }
    })
    toast('Файл удалён', 'removed')
    return true
  } catch (err) {
    toast(sanitizeDownloadError(err), 'error')
    return false
  }
}

/** True ONLY for playable remote VK Music and SoundCloud tracks; strictly false for Spotify, YouTube, and local files. */
export function isTrackDownloadable(track: Pick<Track, 'service' | 'playable' | 'localPath'>): boolean {
  if (isLocalTrack(track)) return false
  const svc = serviceOf(track)
  return (svc === 'vk' || svc === 'sc') && Boolean(track.playable)
}

export function isTrackDownloading(trackKey: string): boolean {
  return useDownloads
    .getState()
    .items.some((i) => i.trackKey === trackKey && (i.status === 'queued' || i.status === 'downloading'))
}

export function sanitizeDownloadError(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  const cleaned = raw
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/(?:access_token|oauth_token|client_id|track_authorization|token|key)=[^\s&;]+/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return 'Не удалось скачать трек'
  return cleaned.length > 160 ? `${cleaned.slice(0, 159)}…` : cleaned
}

async function fetchFreshVkStreamUrl(track: Track): Promise<string> {
  const refreshed = await vk.getByIds([track])
  const matched = refreshed.find((t) => t.key === track.key) ?? refreshed[0]
  if (!matched?.url) {
    throw new Error('Не удалось получить ссылку на аудиофайл VK')
  }
  return matched.url
}

async function resolveVkStreamUrl(track: Track): Promise<{ url: string; fromCache: boolean }> {
  const stale = !track.url || !track.urlFetchedAt || Date.now() - track.urlFetchedAt > VK_URL_MAX_AGE_MS
  if (!stale && track.url) return { url: track.url, fromCache: true }
  return { url: await fetchFreshVkStreamUrl(track), fromCache: false }
}

async function invokeDownloadTrack(
  req: DownloadTrackPayload,
  onProgress: (p: DownloadProgress) => void,
): Promise<DownloadResult> {
  const channel = new Channel<DownloadProgress>()
  channel.onmessage = onProgress
  return tauriInvoke<DownloadResult>('download_track', { req, onProgress: channel })
}

function updateItem(id: string, patch: Partial<DownloadItem>) {
  useDownloads.setState((s) => ({
    items: s.items.map((item) => (item.id === id ? { ...item, ...patch } : item)),
  }))
}

function trimFinishedItems() {
  useDownloads.setState((s) => {
    if (s.items.length <= MAX_HISTORY_ITEMS) return s
    const active = s.items.filter((i) => i.status === 'queued' || i.status === 'downloading')
    const finished = s.items.filter((i) => i.status === 'done' || i.status === 'error')
    const keepFinished = Math.max(0, MAX_HISTORY_ITEMS - active.length)
    return { items: [...finished.slice(-keepFinished), ...active] }
  })
}

function finishBatchStep(batchId: string, ok: boolean) {
  let summary: { label: string; done: number; failed: number; total: number } | null = null
  useDownloads.setState((s) => {
    if (!s.batch || s.batch.id !== batchId) return s
    const done = s.batch.done + (ok ? 1 : 0)
    const failed = s.batch.failed + (ok ? 0 : 1)
    const finished = done + failed >= s.batch.total
    if (finished && !s.batch.finished) {
      summary = { label: s.batch.label, done, failed, total: s.batch.total }
    }
    return {
      batch: { ...s.batch, done, failed, finished },
    }
  })

  if (summary) {
    const { label, done, total } = summary
    if (done > 0) {
      const text =
        done === total
          ? `Сохранено треков: ${done} («${label}»)`
          : `Сохранено ${done} из ${total} («${label}»)`
      toast(text, 'added', { label: 'Открыть папку', run: () => void revealDownload() })
    } else {
      toast(`Не удалось скачать треки из «${label}»`, 'error')
    }
  }
}

async function runTask(task: QueuedTask) {
  const { id, track, service, batchId } = task
  if (cancelledIds.delete(id)) return
  updateItem(id, { status: 'downloading', percent: 0 })

  try {
    const vkResolved = service === 'vk' ? await resolveVkStreamUrl(track) : undefined
    if (cancelledIds.delete(id)) return

    const targetDir = useSettings.getState().downloadDir.trim() || undefined
    const coverUrl = track.cover?.l ?? track.cover?.m ?? track.cover?.s
    const buildReq = (streamUrl?: string): DownloadTrackPayload => ({
      downloadId: id,
      service,
      trackId: service === 'sc' ? track.id : undefined,
      streamUrl,
      artist: track.artist,
      title: track.title,
      subtitle: track.subtitle,
      album: track.album?.title,
      coverUrl,
      targetDir,
    })

    const onProgress = (p: DownloadProgress) => {
      if (cancelledIds.has(id)) return
      const pct = Math.max(0, Math.min(100, Math.round(p.percent)))
      updateItem(id, { percent: pct })
    }

    let res: DownloadResult
    try {
      res = await invokeDownloadTrack(buildReq(vkResolved?.url), onProgress)
    } catch (firstErr) {
      const firstMsg = sanitizeDownloadError(firstErr)
      if (cancelledIds.has(id) || firstMsg === CANCELLED_ERROR) {
        throw firstErr
      }
      if (service === 'vk' && vkResolved?.fromCache) {
        const freshUrl = await fetchFreshVkStreamUrl(track).catch(() => null)
        if (cancelledIds.has(id)) {
          throw new Error(CANCELLED_ERROR)
        }
        if (freshUrl && freshUrl !== vkResolved.url) {
          updateItem(id, { percent: 0 })
          res = await invokeDownloadTrack(buildReq(freshUrl), onProgress)
        } else {
          throw firstErr
        }
      } else {
        throw firstErr
      }
    }

    if (cancelledIds.delete(id)) {
      void refreshLocalDownloads()
      return
    }

    updateItem(id, {
      status: 'done',
      percent: 100,
      path: res.path,
      fileName: res.fileName,
    })

    void refreshLocalDownloads()

    if (batchId) {
      finishBatchStep(batchId, true)
    } else {
      toast(`Сохранено: «${track.title}»`, 'added', {
        label: 'Показать',
        run: () => void revealDownload(res.path),
      })
    }
  } catch (err) {
    const message = sanitizeDownloadError(err)
    const wasCancelled = cancelledIds.delete(id) || message === CANCELLED_ERROR
    if (wasCancelled) {
      useDownloads.setState((s) => {
        const existing = s.items.find((i) => i.id === id)
        if (!existing) return s
        const items = s.items.filter((i) => i.id !== id)
        let batch = s.batch
        if (batch && existing.batchId === batch.id) {
          const nextTotal = Math.max(batch.done + batch.failed, batch.total - 1)
          batch =
            nextTotal === 0
              ? null
              : { ...batch, total: nextTotal, finished: batch.done + batch.failed >= nextTotal }
        }
        return { items, batch }
      })
      return
    }
    updateItem(id, { status: 'error', error: message })
    if (batchId) {
      finishBatchStep(batchId, false)
    } else {
      toast(message, 'error')
    }
  } finally {
    cancelledIds.delete(id)
    trimFinishedItems()
  }
}

function pumpQueue() {
  while (activeCount < MAX_CONCURRENCY && pendingQueue.length > 0) {
    const task = pendingQueue.shift()!
    activeCount += 1
    void runTask(task).finally(() => {
      activeCount = Math.max(0, activeCount - 1)
      pumpQueue()
    })
  }
}

export function downloadTrack(track: Track): boolean {
  if (isLocalTrack(track)) return false
  const svc = serviceOf(track)
  if (svc !== 'vk' && svc !== 'sc') return false
  if (!track.playable) {
    toast('Трек недоступен для скачивания', 'error')
    return false
  }
  if (!isTauri()) {
    toast('Скачивание доступно в настольном приложении', 'info')
    return false
  }
  if (isTrackDownloading(track.key)) return false

  const id = `dl-${++seq}`
  const item: DownloadItem = {
    id,
    trackKey: track.key,
    artist: track.artist,
    title: track.title,
    service: svc,
    status: 'queued',
    percent: 0,
  }
  useDownloads.setState((s) => ({
    items: [...s.items, item],
    trayDismissed: false,
  }))
  pendingQueue.push({ id, track, service: svc })
  pumpQueue()
  return true
}

export function downloadTracks(tracks: Track[], label: string): number {
  if (!isTauri()) {
    toast('Скачивание доступно в настольном приложении', 'info')
    return 0
  }

  const activeKeys = new Set(
    useDownloads
      .getState()
      .items.filter((i) => i.status === 'queued' || i.status === 'downloading')
      .map((i) => i.trackKey),
  )
  const seen = new Set<string>()
  const eligible: Track[] = []
  for (const track of tracks) {
    if (!isTrackDownloadable(track)) continue
    if (seen.has(track.key) || activeKeys.has(track.key)) continue
    seen.add(track.key)
    eligible.push(track)
  }

  if (eligible.length === 0) {
    toast('Нет доступных треков для скачивания', 'info')
    return 0
  }

  if (eligible.length === 1) {
    return downloadTrack(eligible[0]) ? 1 : 0
  }

  const activeBatch = useDownloads.getState().batch
  const mergeActive = Boolean(activeBatch && !activeBatch.finished)
  const batchId = mergeActive ? activeBatch!.id : `batch-${++seq}`
  const cleanLabel = label || 'Плейлист'
  const newItems: DownloadItem[] = []
  for (const track of eligible) {
    const svc = serviceOf(track) as 'vk' | 'sc'
    const id = `dl-${++seq}`
    newItems.push({
      id,
      trackKey: track.key,
      artist: track.artist,
      title: track.title,
      service: svc,
      status: 'queued',
      percent: 0,
      batchId,
    })
    pendingQueue.push({ id, track, service: svc, batchId })
  }

  useDownloads.setState((s) => ({
    items: [...s.items, ...newItems],
    batch:
      mergeActive && s.batch && s.batch.id === batchId
        ? {
            ...s.batch,
            label: s.batch.label === cleanLabel ? s.batch.label : 'Очередь загрузок',
            total: s.batch.total + eligible.length,
          }
        : {
            id: batchId,
            label: cleanLabel,
            total: eligible.length,
            done: 0,
            failed: 0,
            finished: false,
          },
    trayDismissed: false,
  }))

  pumpQueue()
  return eligible.length
}

export async function downloadPlaylist(playlist: Playlist, preloadedTracks?: Track[]): Promise<number> {
  const svc = serviceOf(playlist)
  if (svc !== 'vk' && svc !== 'sc') return 0
  if (!isTauri()) {
    toast('Скачивание доступно в настольном приложении', 'info')
    return 0
  }
  try {
    let list = preloadedTracks
    if (list === undefined) {
      const { loadPlaylistTracks } = await import('../app/trackActions')
      list = await loadPlaylistTracks(playlist)
    }
    if (!list.length) {
      toast('В плейлисте нет треков', 'info')
      return 0
    }
    return downloadTracks(list, playlist.title || 'Плейлист')
  } catch (e) {
    toast(svc === 'sc' ? describeScError(e) : describeError(e), 'error')
    return 0
  }
}

export function confirmAndDownloadTracks(tracks: Track[], label: string): void {
  if (!isTauri()) {
    toast('Скачивание доступно в настольном приложении', 'info')
    return
  }

  const activeKeys = new Set(
    useDownloads
      .getState()
      .items.filter((i) => i.status === 'queued' || i.status === 'downloading')
      .map((i) => i.trackKey),
  )
  const seen = new Set<string>()
  const eligible: Track[] = []
  for (const track of tracks) {
    if (!isTrackDownloadable(track)) continue
    if (seen.has(track.key) || activeKeys.has(track.key)) continue
    seen.add(track.key)
    eligible.push(track)
  }

  if (eligible.length === 0) {
    toast('Нет доступных треков для скачивания', 'info')
    return
  }

  const cleanLabel = label || 'Плейлист'
  if (eligible.length > BATCH_CONFIRM_THRESHOLD) {
    useSheet.getState().open({
      kind: 'confirm',
      title: 'Скачать треки?',
      message: `В очередь загрузки добавится ${eligible.length} треков из «${cleanLabel}». Продолжить?`,
      confirmLabel: 'Скачать',
      onConfirm: () => {
        downloadTracks(eligible, cleanLabel)
      },
    })
    return
  }

  downloadTracks(eligible, cleanLabel)
}

export function cancelDownload(id: string): void {
  const qIdx = pendingQueue.findIndex((t) => t.id === id)
  if (qIdx !== -1) {
    const [removedTask] = pendingQueue.splice(qIdx, 1)
    useDownloads.setState((s) => {
      const items = s.items.filter((i) => i.id !== id)
      let batch = s.batch
      if (batch && removedTask.batchId === batch.id) {
        const nextTotal = Math.max(batch.done + batch.failed, batch.total - 1)
        batch =
          nextTotal === 0
            ? null
            : { ...batch, total: nextTotal, finished: batch.done + batch.failed >= nextTotal }
      }
      return { items, batch }
    })
    return
  }

  const target = useDownloads.getState().items.find((i) => i.id === id && i.status === 'downloading')
  if (!target) return

  cancelledIds.add(id)
  useDownloads.setState((s) => {
    const items = s.items.filter((i) => i.id !== id)
    let batch = s.batch
    if (batch && target.batchId === batch.id) {
      const nextTotal = Math.max(batch.done + batch.failed, batch.total - 1)
      batch =
        nextTotal === 0
          ? null
          : { ...batch, total: nextTotal, finished: batch.done + batch.failed >= nextTotal }
    }
    return { items, batch }
  })

  if (isTauri()) {
    void invoke('download_cancel', { downloadId: id }).catch(() => {})
  }
}

export function cancelAllDownloads(): void {
  const queuedIds = new Set(pendingQueue.map((t) => t.id))
  pendingQueue.length = 0

  const activeDownloading = useDownloads
    .getState()
    .items.filter((i) => i.status === 'downloading')
  for (const item of activeDownloading) {
    cancelledIds.add(item.id)
  }

  useDownloads.setState((s) => {
    const items = s.items.filter(
      (i) => !queuedIds.has(i.id) && i.status !== 'queued' && i.status !== 'downloading',
    )
    let batch = s.batch
    if (batch) {
      const completed = batch.done + batch.failed
      batch =
        completed === 0
          ? null
          : { ...batch, total: completed, finished: true }
    }
    return { items, batch }
  })

  if (isTauri()) {
    void invoke('download_cancel', { downloadId: null }).catch(() => {})
  }
}

export function cancelQueued() {
  const cancelledIds = new Set(pendingQueue.map((t) => t.id))
  const cancelledByBatch = new Map<string, number>()
  for (const t of pendingQueue) {
    if (t.batchId) {
      cancelledByBatch.set(t.batchId, (cancelledByBatch.get(t.batchId) ?? 0) + 1)
    }
  }
  pendingQueue.length = 0

  useDownloads.setState((s) => {
    const items = s.items.filter((i) => !cancelledIds.has(i.id) && i.status !== 'queued')
    let batch = s.batch
    if (batch) {
      const removed = cancelledByBatch.get(batch.id) ?? 0
      const nextTotal = Math.max(batch.done + batch.failed, batch.total - removed)
      if (nextTotal === 0) {
        batch = null
      } else {
        batch = {
          ...batch,
          total: nextTotal,
          finished: batch.done + batch.failed >= nextTotal,
        }
      }
    }
    return { items, batch }
  })
}

export function clearFinished() {
  useDownloads.setState((s) => {
    const items = s.items.filter((i) => i.status === 'queued' || i.status === 'downloading')
    const batch = s.batch && !s.batch.finished ? s.batch : null
    return { items, batch, trayDismissed: true }
  })
}

export async function getDefaultDownloadDir(): Promise<string> {
  if (!isTauri()) return ''
  return invoke<string>('download_default_dir')
}

export async function revealDownload(path?: string): Promise<void> {
  if (!isTauri()) return
  const configuredDir = useSettings.getState().downloadDir.trim() || null
  try {
    await invoke('download_reveal', {
      path: path ?? null,
      configuredDir,
    })
  } catch (err) {
    toast(sanitizeDownloadError(err), 'error')
  }
}

/** Test-only reset helper. */
export function _resetDownloadsForTest() {
  pendingQueue.length = 0
  cancelledIds.clear()
  localRefreshInFlight = null
  localRefreshQueued = false
  activeCount = 0
  seq = 0
  useDownloads.setState({
    items: [],
    batch: null,
    trayDismissed: false,
    localTracks: [],
    localLoading: false,
    localLoaded: false,
    localError: null,
    downloadedStems: {},
  })
}
