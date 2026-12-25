import { getSessionPhases } from '../lib/sessionPhases'
import { invoke, isTauri } from '../lib/tauri'
import { readCachedLyrics, recordingKey, writeCachedLyrics } from '../lyrics/cache'
import { lyricsMatch, lyricsMatchScore, searchQueriesFor } from '../lyrics/match'
import { checkedLyrics, sameVerses } from '../lyrics/quality'
import {
  geniusLyrics,
  kugouLyrics,
  lrclibLyrics,
  lyricsOvhLyrics,
  neteaseLyrics,
  qqLyrics,
  type LyricsFetcher,
} from '../lyrics/sources'
import * as sp from '../spotify/api'
import * as vk from '../vk/api'
import { isLocalTrack, type Lyrics, type Track } from '../vk/models'
import { cleanYouTubeChannelName } from '../youtube/normalize'

export { lyricsMatch }

interface ProviderHealth {
  cleanResponses: number
  transportErrors: number
}

function trackCall<T>(p: Promise<T>, health: ProviderHealth): Promise<T | null> {
  return p.then(
    (val) => {
      health.cleanResponses++
      return val
    },
    () => {
      health.transportErrors++
      return null
    },
  )
}

function makeTrackedFetcher(health: ProviderHealth): LyricsFetcher | null {
  if (!isTauri()) return null
  return async (url: string) => {
    try {
      const res = await invoke<string>('lyrics_fetch', { url })
      health.cleanResponses++
      return res
    } catch (err) {
      health.transportErrors++
      throw err
    }
  }
}

function lyricsRank(l: Lyrics): number {
  if (l.instrumental && !l.lines.length) return 0
  if (!l.lines.length) return -1
  if (l.synced && l.lines.some((line) => Boolean(line.words?.length))) return 3
  if (l.synced) return 2
  return 1
}

function preferBetter(current: Lyrics | null, candidate: Lyrics | null): Lyrics | null {
  if (!candidate) return current
  if (!current) return candidate
  const candRank = lyricsRank(candidate)
  const curRank = lyricsRank(current)
  if (candRank > curRank) return candidate
  if (candRank === curRank && candidate.lines.length > current.lines.length && !current.synced) {
    return candidate
  }
  return current
}

function canUseVkLyrics(): boolean {
  return !isTauri() || getSessionPhases().vk !== 'none'
}

function canUseSpotifyFallbackLyrics(): boolean {
  return !isTauri() || getSessionPhases().spotify === 'signed-in'
}

function canUseSpotifyNativeLyrics(): boolean {
  return !isTauri() || getSessionPhases().spotify !== 'signed-out'
}

async function vkFallbackLyrics(t: Track, health: ProviderHealth): Promise<Lyrics | null> {
  if (!canUseVkLyrics()) return null
  const queries = searchQueriesFor(t).slice(0, 2)
  if (!queries.length) return null
  let fallback: Lyrics | null = null
  const seen = new Set<string>([t.key])

  for (const query of queries) {
    const found = await trackCall(vk.searchTracks(query), health)
    const matches = (found?.items ?? [])
      .filter((c) => c.hasLyrics && !seen.has(c.key) && lyricsMatch(t, c))
      .sort((a, b) => {
        const scoreA = (a.ownerId < 0 ? 2 : 0) + (a.album ? 1 : 0)
        const scoreB = (b.ownerId < 0 ? 2 : 0) + (b.album ? 1 : 0)
        return lyricsMatchScore(t, b) - lyricsMatchScore(t, a) || scoreB - scoreA
      })
      .slice(0, 3)

    for (const hit of matches) {
      seen.add(hit.key)
      const res = await trackCall(vk.getLyrics(hit), health)
      if (!res) continue
      const normalized: Lyrics = {
        ...res,
        source: res.source ?? 'vk',
        credits: res.credits?.trim() || 'Текст: ВКонтакте',
      }
      fallback = preferBetter(fallback, checkedLyrics(normalized, t.duration))
      if (fallback?.synced && fallback.lines.length) return fallback
    }
  }
  return fallback
}

async function spotifyFallbackLyrics(t: Track, health: ProviderHealth): Promise<Lyrics | null> {
  if (!canUseSpotifyFallbackLyrics()) return null
  if (typeof sp.search !== 'function' || typeof sp.getSpotifyLyrics !== 'function') return null
  const queries = searchQueriesFor(t).slice(0, 2)
  if (!queries.length) return null
  let fallback: Lyrics | null = null
  const seen = new Set<string>()

  for (const query of queries) {
    const found = await trackCall(sp.search(query), health)
    const hits = (found?.tracks ?? [])
      .filter((c) => c.spotifyId && !seen.has(c.spotifyId) && lyricsMatch(t, c))
      .sort((a, b) => lyricsMatchScore(t, b) - lyricsMatchScore(t, a)).slice(0, 2)
    for (const hit of hits) {
      if (!hit.spotifyId) continue
      seen.add(hit.spotifyId)
      const res = await trackCall(sp.getSpotifyLyrics(hit.spotifyId, hit.cover?.l ?? hit.cover?.m ?? hit.cover?.s), health)
      if (!res) continue
      const normalized: Lyrics = {
        ...res,
        source: res.source ?? 'spotify',
      }
      fallback = preferBetter(fallback, checkedLyrics(normalized, t.duration))
      if (fallback?.synced && fallback.lines.length) return fallback
    }
  }
  return fallback
}

const inflight = new Map<string, { recording: string; task: Promise<Lyrics | null> }>()
const lookupProblems = new Map<string, 'unavailable' | 'partial'>()
export function lyricsProblem(key: string) {
  return lookupProblems.get(key)
}

/** Warm lyrics for `t` in the background (idempotent and deduplicated per track key). */
export function prefetchLyrics(t: Track | null | undefined): Promise<Lyrics | null> {
  if (!t?.key || (!t.artist?.trim() && !t.title?.trim())) return Promise.resolve(null)
  return findLyrics(t)
}

export async function findLyrics(t: Track, opts?: { force?: boolean }): Promise<Lyrics | null> {
  const recording = recordingKey(t)
  const pending = inflight.get(t.key)
  if (pending?.recording === recording) return pending.task
  const cached = readCachedLyrics(t.key, t)
  const trusted = checkedLyrics(cached, t.duration)
  if (!opts?.force && cached !== undefined && (trusted || cached === null)) return trusted

  const health: ProviderHealth = { cleanResponses: 0, transportErrors: 0 }
  const task = resolveLyrics(t, health).then(result => {
    if (inflight.get(t.key)?.task !== task) return result
    lookupProblems.delete(t.key)
    if (!result && health.transportErrors) {
      lookupProblems.set(t.key, health.cleanResponses ? 'partial' : 'unavailable')
      if (lookupProblems.size > 64) lookupProblems.delete(lookupProblems.keys().next().value!)
    }
    // A refresh may time out, return only a negative response, or lose word sync.
    // Keep the last verified version rather than replacing it with a failed lookup.
    const next = trusted && (!result || lyricsRank(trusted) > lyricsRank(result)) ? trusted : result
    if (next && next !== trusted) {
      writeCachedLyrics(t.key, next, t)
    } else if (!next && health.cleanResponses > 0 && !health.transportErrors) {
      writeCachedLyrics(t.key, null, t)
    }
    return next
  }).finally(() => {
    if (inflight.get(t.key)?.task === task) inflight.delete(t.key)
  })
  inflight.set(t.key, { recording, task })
  return task
}

const YT_VIDEO_TAG_RE =
  /\s*(?:[\[(]\s*(?:official(?:\s+(?:music\s+)?video|\s+audio|\s+lyric(?:s)?(?:\s+video)?|\s+visualizer)?|официальн(?:ый|ое)\s+(?:клип|видео|аудио)|премьера(?:\s+клипа|\s+трека|\s+песни)?[^)\]]*|клип|mood\s*video|lyric(?:s)?\s*video|visualizer|4k(?:\s+uhd|\s+remaster(?:ed)?)?|hd|hq|mv|m\/v|prod\.?\s*(?:by)?[^)\]]*)\s*[\])]|\|\s*(?:official\s*(?:music\s*)?video|официальный\s+клип).*$)/gi

/** Normalizes YouTube channel suffixes (`- Topic`, `VEVO`) and video tags (`(Official Video)`, `[4K]`, `(Клип)`) for song lyrics lookup. */
export function normalizeTrackForSongLyrics(t: Track): Track {
  if (t.service !== 'youtube') return t
  const cleanedArtist = cleanYouTubeChannelName(t.artist)
  const cleanedTitle = t.title.replace(YT_VIDEO_TAG_RE, ' ').replace(/\s+/g, ' ').trim() || t.title
  if (cleanedArtist === t.artist && cleanedTitle === t.title) return t
  return { ...t, artist: cleanedArtist, title: cleanedTitle }
}

async function resolveLyrics(rawTrack: Track, health: ProviderHealth): Promise<Lyrics | null> {
  const t = normalizeTrackForSongLyrics(rawTrack)
  let best: Lyrics | null = null
  let instrumentalHint: Lyrics | null = null
  const fetcher = makeTrackedFetcher(health)

  if (t.service === 'spotify' && t.spotifyId && canUseSpotifyNativeLyrics()) {
    const native = checkedLyrics(await trackCall(sp.getSpotifyLyrics(t.spotifyId, t.cover?.l ?? t.cover?.m ?? t.cover?.s), health), t.duration)
    if (native) {
      best = preferBetter(best, { ...native, source: native.source ?? 'spotify' })
      if (best?.synced && best.lines.length && lyricsRank(best) >= 3) {
        return best
      }
    }
  } else if (!isLocalTrack(t) && (!t.service || t.service === 'vk') && canUseVkLyrics()) {
    if (t.hasLyrics) {
      const native = checkedLyrics(await trackCall(vk.getLyrics(t), health), t.duration)
      if (native) {
        best = preferBetter(best, {
          ...native,
          source: native.source ?? 'vk',
          credits: native.credits?.trim() || 'Текст: ВКонтакте',
        })
        if (best?.synced && best.lines.length && lyricsRank(best) >= 3) {
          return best
        }
      }
    }
    if (!best?.synced && t.releaseId) {
      const parts = t.releaseId.split('_')
      const relOwner = Number(parts[0])
      const relId = Number(parts[1])
      if (Number.isFinite(relOwner) && Number.isFinite(relId) && `${relOwner}_${relId}` !== t.key) {
        const relNative = checkedLyrics(await trackCall(
          vk.getLyrics({ ...t, ownerId: relOwner, id: relId, key: `${relOwner}_${relId}`, accessKey: parts[2] || t.accessKey }),
          health,
        ), t.duration)
        if (relNative) {
          best = preferBetter(best, {
            ...relNative,
            source: relNative.source ?? 'vk',
            credits: relNative.credits?.trim() || 'Текст: ВКонтакте',
          })
          if (best?.synced && best.lines.length && lyricsRank(best) >= 3) {
            return best
          }
        }
      }
    }
  }

  if (best?.synced && lyricsRank(best) < 3) {
    const wordTasks: Promise<Lyrics | null>[] = [
      lrclibLyrics(t, fetcher).catch(() => null),
      neteaseLyrics(t, fetcher).catch(() => null),
    ]
    if (t.service !== 'spotify') {
      wordTasks.push(spotifyFallbackLyrics(t, health).catch(() => null))
    }
    const upgraded = await Promise.all(wordTasks)
    for (const raw of upgraded) {
      const r = checkedLyrics(raw, t.duration)
      if (r && lyricsRank(r) >= 3 && best && sameVerses(best, r)) {
        best = preferBetter(best, r)
      }
    }
    if (best?.lines.length) {
      return best
    }
  }

  if (!best?.synced) {
    const transcript = best && best.lines.length >= 3 ? best : null
    const syncedTasks: Promise<Lyrics | null>[] = [
      lrclibLyrics(t, fetcher).catch(() => null),
      kugouLyrics(t, fetcher).catch(() => null),
      neteaseLyrics(t, fetcher).catch(() => null),
      qqLyrics(t, fetcher).catch(() => null),
      vkFallbackLyrics(t, health).catch(() => null),
    ]
    if (t.service !== 'spotify') {
      syncedTasks.push(spotifyFallbackLyrics(t, health).catch(() => null))
    }

    const results = await Promise.all(syncedTasks)
    for (const raw of results) {
      const r = checkedLyrics(raw, t.duration)
      if (!r || (transcript && !sameVerses(transcript, r))) continue
      if (r.instrumental && !r.lines.length) {
        instrumentalHint ??= r
        continue
      }
      best = preferBetter(best, r)
    }

    if (best?.synced && best.lines.length) {
      return best
    }
  }

  if (!best?.lines.length) {
    const fallbackTasks: Promise<Lyrics | null>[] = [
      geniusLyrics(t, fetcher).catch(() => null),
      lyricsOvhLyrics(t, fetcher).catch(() => null),
    ]
    const fallbacks = await Promise.all(fallbackTasks)
    for (const r of fallbacks) {
      best = preferBetter(best, checkedLyrics(r, t.duration))
    }
  }

  return best ?? instrumentalHint
}
