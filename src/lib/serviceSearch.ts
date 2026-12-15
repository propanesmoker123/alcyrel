import type { ServiceId, Track } from '../vk/models'

// Session cleanup removes queries by provider prefix, including the shortened sp- and yt-.
export const searchKeys: Record<ServiceId, string> = {
  vk: 'vk-all-search', sc: 'sc-all-search', spotify: 'sp-all-search', youtube: 'yt-all-search',
}

/** One independent query per connected service. A failed provider can be retried on its own. */
export const searchService: Record<ServiceId, (q: string) => Promise<Track[]>> = {
  vk: async (q) => (await (await import('../vk/api')).searchTracks(q)).items,
  sc: async (q) => (await (await import('../sc/api')).search(q)).tracks,
  spotify: async (q) => (await (await import('../spotify/api')).search(q)).tracks,
  youtube: async (q) => (await (await import('../youtube/api')).searchYouTube(q)).videos,
}
