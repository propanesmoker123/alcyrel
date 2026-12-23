import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { Artwork } from '../components/Artwork'
import { resolveArtworkSrc } from './artworkProxy'
import { useNetworkProxy } from './networkProxy'

const initial = { ...useNetworkProxy.getInitialState() }
const local = (url: string) => 'http://ytstream.localhost/img?u=' + encodeURIComponent(url)
const vk = 'https://sun9-3.vkuserphoto.ru/a.jpg'
const sc = 'https://i1.sndcdn.com/art.jpg'
const spotify = 'https://i.scdn.co/image/abc'
const youtube = 'https://i.ytimg.com/vi/abc.jpg?x=1&n=песня%20%2F#test'

afterEach(() => {
  Object.assign(useNetworkProxy.getInitialState(), initial)
  useNetworkProxy.setState(initial)
})

describe('service artwork routing', () => {
  it('leaves every URL untouched in system mode, including missing images', () => {
    expect(initial.mode).toBe('system')
    expect(initial.services).toEqual({ vk: false, sc: true, spotify: true, youtube: true })
    for (const url of [vk, sc, spotify, youtube, undefined, '']) expect(resolveArtworkSrc(url)).toBe(url)
  })

  it('uses the selected service CDN, never double-encodes and follows saved changes', () => {
    useNetworkProxy.setState({ mode: 'custom' })
    expect(resolveArtworkSrc(vk)).toBe(vk)
    for (const url of [sc, spotify, youtube, 'https://YT3.GGPHT.COM/a', 'https://lh3.googleusercontent.com/a', 'https://image.spotifycdn.com/a']) {
      expect(resolveArtworkSrc(url)).toBe(local(url))
      expect(resolveArtworkSrc(local(url))).toBe(local(url))
    }
    useNetworkProxy.setState({ services: { vk: true, sc: false, spotify: false, youtube: false } })
    for (const url of [vk, 'https://sun.userapi.com/a', 'https://vk-cdn.net/a']) expect(resolveArtworkSrc(url)).toBe(local(url))
    for (const url of [sc, spotify, youtube]) expect(resolveArtworkSrc(url)).toBe(url)
  })

  it('does not send credentials, ports, unknown hosts or malformed URLs to the image endpoint', () => {
    useNetworkProxy.setState({ mode: 'custom' })
    for (const url of [
      'http://i.ytimg.com/x', 'https://i.ytimg.com:443/x', 'https://i.scdn.co:444/x',
      'https://u:p@i.ytimg.com/x', 'https://@i1.sndcdn.com/x', 'https://notytimg.com/x',
      'https://i.ytimg.com.invalid/x', 'https://127.0.0.1/x', 'https://foo.localhost/x',
      'data:image/png;base64,abc', 'blob:example', 'http://asset.localhost/a', '/asset.png', 'invalid',
    ]) expect(resolveArtworkSrc(url)).toBe(url)
  })

  it('routes primary, fallback and mosaic images on the rendered artwork', () => {
    // React's server renderer uses Zustand's initial snapshot.
    useNetworkProxy.getInitialState().mode = 'custom'
    const render = (src?: string, mosaic?: string[]) =>
      renderToStaticMarkup(createElement(Artwork, { size: 40, src, mosaic }))
    expect(render(youtube)).toContain(`src="${local(youtube)}"`)
    expect(render(undefined, [sc])).toContain(`src="${local(sc)}"`)
    const mosaic = render(undefined, [vk, sc, spotify, youtube])
    for (const url of [vk, local(sc), local(spotify), local(youtube)]) expect(mosaic).toContain(`src="${url}"`)
  })
})
