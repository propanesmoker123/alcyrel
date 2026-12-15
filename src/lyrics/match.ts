import type { Track } from '../vk/models'

type Song = Pick<Track, 'artist' | 'title' | 'subtitle'>
type Recording = Song & { duration: number }

// Keep version information in the comparison even when a provider needs a shorter query.
const VERSION_SIDE_RE = /^(?:remix|edit|live|acoustic|instrumental|slowed|reverb|sped|nightcore|radio|explicit|clean|demo|mix|vip|version|cover|remaster(?:ed)?|ремикс|кавер|лайв|акустик\p{L}*|акустическ\p{L}*|концерт\p{L}*|инструментал|ускоренн\p{L}*|замедленн\p{L}*|версия|демо)(?=$|[^\p{L}\p{N}])|(?:^|\s)(?:remix|mix|edit|version|ремикс|версия|remaster(?:ed)?(?:\s+\d{4})?)$/iu

export function bareTitle(title: string): string {
  return title
    .replace(/\s*[\[(]\s*(?:(?:feat(?:uring)?|ft|prod)\.?\s+[^)\]]+|explicit|official(?:\s+(?:audio|video|lyrics?|visualizer|music\s+video))?|lyric(?:s)?\s+video|официальн(?:ый|ое)\s+(?:клип|видео|аудио))\s*[\])]/gi, ' ')
    .replace(/\s+(?:feat|ft|featuring)\.?\s+[^(\[\-–—]+$/i, '')
    .replace(/\s+/g, ' ').trim()
}

export function splitUpload(artist: string, title: string): { artist: string; title: string } {
  const m = title.match(/^(.+?)\s+[-–—]\s+(.+)$/)
  if (m) {
    const left = m[1].trim()
    const right = m[2].trim()
    if (left && right && (!VERSION_SIDE_RE.test(right) || normStr(left) === normStr(artist))) {
      return { artist: left, title: right }
    }
  }
  return { artist: artist.trim(), title: title.trim() }
}

function normStr(s: string): string {
  return s.normalize('NFKC').toLowerCase()
    .replace(/ё/g, 'е').replace(/['’ʼ]/gu, '')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ').replace(/\s+/g, ' ').trim()
}

function titleKey(title: string): string {
  return normStr(bareTitle(title))
    .replace(/(?:^| )(?:акустическая версия|акустика|acoustic version)$/u, ' acoustic')
    .replace(/(?:^| )(?:ремикс|remix version)$/u, ' remix')
    .replace(/(?:^| )(?:лайв|концертная версия|live version)$/u, ' live')
    .replace(/(?:^| )(?:кавер|cover version)$/u, ' cover')
    .replace(/(?:^| )(?:инструментал|instrumental version)$/u, ' instrumental')
    .replace(/(?:^| )(?:замедленная версия|slowed version)$/u, ' slowed')
    .replace(/(?:^| )(?:ускоренная версия|sped up version)$/u, ' sped up')
    .trim()
}

function songParts(song: Song) {
  const { artist, title } = splitUpload(song.artist, song.title)
  const version = song.subtitle?.trim() ?? ''
  // A VK subtitle often holds the remix which other catalogues put in parentheses.
  if (version && VERSION_SIDE_RE.test(version) && !titleKey(title).endsWith(' ' + titleKey(version))) {
    return { artist, title: title + ' (' + version + ')' }
  }
  return { artist, title }
}

// Slash or ampersand inside a name is not necessarily a collaboration (AC/DC, R&B).
const ARTIST_SEP_RE = /[,;×]|\s+(?:x|и|[&+/]|feat\.?|ft\.?|featuring|with)\s+/gi
const SEARCH_NOISE_TAGS_RE =
  /\s*[\[(]\s*(?:slowed(?:\s*[+&]\s*reverb)?|reverb|sped\s*up|nightcore|bass\s*boost(?:ed)?|tiktok(?:\s+version)?|8d(?:\s+audio)?|(?:vk\.com|t\.me)\/\S+|prod\.?\s+by[^)\]]*|remix|edit|explicit|clean|demo|remaster(?:ed)?(?:\s+\d{4})?)[^\])]*[\])]/gi

function stripLeadingQueryPunct(s: string): string {
  return s.replace(/^[!#*~•?._\-–—\s]+/, '').replace(/\s+/g, ' ').trim()
}

function rawArtistParts(artist: string): string[] {
  return artist.split(ARTIST_SEP_RE).map(p => p.trim()).filter(Boolean)
}

function participants(song: Song) {
  const guest = song.title.match(/(?:^|[\s[(])(?:feat(?:uring)?|ft)\.?\s+([^)\]]+)/i)?.[1]
  return guest ? song.artist + ', ' + guest : song.artist
}

export function sameArtist(a: string, b: string): boolean {
  const na = normStr(a)
  const nb = normStr(b)
  if (!na || !nb) return false
  if (na === nb) return true
  const left = [...new Set(rawArtistParts(a).map(normStr).filter(Boolean))]
  const right = [...new Set(rawArtistParts(b).map(normStr).filter(Boolean))]
  if (!left.length || !right.length) return false
  // A missing guest is common. A shared guest alone must not identify the song.
  if (left.length === 1 || right.length === 1) return left[0] === right[0]
  return left.length === right.length && left.every(name => right.includes(name))
}

/** Score only compatible recordings. Unknown duration never beats an otherwise equal measured match. */
export function lyricsMatchScore(t: Recording, candidate: Recording): number {
  const known = t.duration > 0 && candidate.duration > 0
  const difference = known ? Math.abs(t.duration - candidate.duration) : 0
  const tolerance = Math.min(5, Math.max(2, Math.round(Math.min(t.duration, candidate.duration) * .03)))
  if (known && difference > tolerance) return 0
  const a = songParts(t)
  const b = songParts(candidate)
  const wantedTitle = titleKey(a.title)
  if (!wantedTitle) return 0
  const artist = participants(a)
  const score = (known ? 20 - difference * 2 : 6)
  if (wantedTitle === titleKey(b.title) && sameArtist(artist, participants(b))) {
    return score + (normStr(artist) === normStr(participants(b)) ? 4 : 0)
  }
  // Some catalogue uploads swap both fields. Require a known duration and both exact names.
  return known && wantedTitle === titleKey(b.artist) && normStr(a.artist) === normStr(b.title) ? score - 5 : 0
}

export function lyricsMatch(t: Recording, candidate: Recording): boolean {
  return lyricsMatchScore(t, candidate) > 0
}

export function searchQueryFor(t: Song): { artist: string; title: string; query: string } {
  const { artist, title } = songParts(t)
  const cleanTitle = stripLeadingQueryPunct(bareTitle(title)) || stripLeadingQueryPunct(title) || title.trim()
  const cleanArtist = stripLeadingQueryPunct(artist) || artist.trim()
  return { artist: cleanArtist, title: cleanTitle, query: (cleanArtist + ' ' + cleanTitle).trim() }
}

export function searchQueriesFor(t: Song): string[] {
  const { artist, title, query } = searchQueryFor(t)
  const out: string[] = []
  const push = (q: string) => {
    const clean = q.replace(/\s+/g, ' ').trim()
    if (clean && !out.includes(clean)) out.push(clean)
  }
  push(query)
  const noModTitle = stripLeadingQueryPunct(title.replace(SEARCH_NOISE_TAGS_RE, ' '))
  const firstArtist = rawArtistParts(artist)[0] ?? artist
  if (noModTitle && firstArtist) push(firstArtist + ' ' + noModTitle)
  if (noModTitle && noModTitle !== title) push(artist + ' ' + noModTitle)
  return out
}
