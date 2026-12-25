import { describe, expect, it } from 'vitest'
import { HOTKEY_LABELS } from '../lib/hotkeys'
import { KARAOKE_META, PARTICLE_STYLE_META } from '../lib/settings'
import { findSettings, TAB_LABELS } from './settingsIndex'

describe('Settings search', () => {
  it('normalizes mixed case, ё, punctuation and multiple terms', () => {
    expect(findSettings('  слЕЗЫ, КАРАОКЕ! ')).toEqual([{ tab: 'appearance', title: 'Эффекты по смыслу' }])
    expect(findSettings('ОБЛЕГЧЕННЫЙ')[0].title).toBe('Облегчённый режим')
    expect(findSettings('дождь частицы')[0].title).toBe('Вид фоновых частиц')
  })
  it('handles empty and unknown terms without offering unrelated actions', () => {
    for (const text of ['', '  ', '…', 'xyz987', 'звук слёзы']) expect(findSettings(text)).toEqual([])
  })
  it('ranks actual names before synonyms and resolves Russian service names', () => {
    expect(findSettings('цвет')[0].title).toBe('Цвет волны')
    expect(findSettings('спотифай')[0]).toEqual({ tab: 'accounts', title: 'Spotify' })
    expect(findSettings('ютуб')[0]).toEqual({ tab: 'accounts', title: 'YouTube' })
    expect(findSettings('ответы разработчика')[0]).toEqual({ tab: 'about', title: 'Уведомления' })
    expect(findSettings('кроссфейд')[0]).toEqual({ tab: 'player', title: 'Плавный переход' })
  })
  it('includes the current presentation styles and every hotkey', () => {
    for (const entry of Object.values(KARAOKE_META)) {
      expect(findSettings(entry.label)).toContainEqual({ tab: 'appearance', title: 'Стиль караоке' })
    }
    for (const entry of Object.values(PARTICLE_STYLE_META)) {
      expect(findSettings(entry.label)).toContainEqual({ tab: 'appearance', title: 'Вид фоновых частиц' })
    }
    for (const title of Object.values(HOTKEY_LABELS)) expect(findSettings(title)[0]).toEqual({ tab: 'hotkeys', title })
  })
  it('indexes the restored particle names and automatic mode', () => {
    for (const name of ['дождь', 'сакура', 'шёлковый туман', 'метеорный поток', 'кольца сатурна', 'искры', 'снег']) {
      expect(findSettings(name)).toContainEqual({ tab: 'appearance', title: 'Вид фоновых частиц' })
    }
    expect(findSettings('авто под трек')).toContainEqual({ tab: 'appearance', title: 'Вид фоновых частиц' })
  })
  it('covers every section without duplicate results', () => {
    for (const [tab, label] of Object.entries(TAB_LABELS)) {
      const hits = findSettings(label).filter(x => x.tab === tab)
      expect(hits.length).toBeGreaterThan(0)
      expect(new Set(hits.map(x => x.title)).size).toBe(hits.length)
    }
  })
  it('finds the network section by service, protocol and Russian controls', () => {
    for (const q of ['сеть', 'прокси', 'proxy', 'SOCKS5', 'http', 'vk', 'soundcloud', 'spotify', 'youtube', 'свой прокси', 'youtube socks5h']) {
      expect(findSettings(q)).toContainEqual({ tab: 'network', title: 'Сеть и прокси' })
    }
  })
  it('indexes every visible self-diagnostics row in About', () => {
    expect(findSettings('WebView')).toContainEqual({ tab: 'about', title: 'Spotify WebView' })
    expect(findSettings('автосинк кук')).toContainEqual({ tab: 'about', title: 'YouTube и автосинк кук' })
    expect(findSettings('ошибка обновлений')).toContainEqual({ tab: 'about', title: 'Последняя ошибка обновлений' })
  })
  it('indexes download directory settings for VK and SoundCloud', () => {
    for (const q of ['папка загрузок', 'скачать трек', 'mp3', 'm4a']) {
      expect(findSettings(q)).toContainEqual({ tab: 'player', title: 'Папка загрузок' })
    }
  })
  it('indexes Discord Rich Presence setting', () => {
    for (const q of ['discord', 'дискорд', 'rich presence', 'rpc']) {
      expect(findSettings(q)).toContainEqual({ tab: 'player', title: 'Статус в Discord' })
    }
  })
  it('indexes OBS streamer widget settings', () => {
    for (const q of ['obs', 'обс', 'стрим', 'оверлей', 'виджет']) {
      expect(findSettings(q)).toContainEqual({ tab: 'player', title: 'Виджет для стримов (OBS)' })
    }
  })
})
