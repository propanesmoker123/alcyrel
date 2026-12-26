import { HOTKEY_LABELS } from '../lib/hotkeys'
import { KARAOKE_META, PARTICLE_STYLE_META } from '../lib/settings'

export const TAB_LABELS = {
  accounts: 'Аккаунты',
  appearance: 'Оформление',
  player: 'Плеер и остров',
  hotkeys: 'Клавиши',
  devices: 'Устройства',
  network: 'Сеть и прокси',
  about: 'О программе',
}

export type SettingsTab = keyof typeof TAB_LABELS
export interface SettingTarget {
  tab: SettingsTab
  title: string
}

const normalize = (text: string) => text.toLowerCase().replaceAll('ё', 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

// Index the visible labels, not account data or current values. Conditional controls
// point at their always-present parent so finding them never toggles a preference.
function section(tab: SettingsTab, entries: Record<string, string>, group = TAB_LABELS[tab]) {
  return Object.entries(entries).map(([title, aliases]) => ({
    tab, title,
    name: normalize(title),
    terms: normalize([title, aliases, group].join(' ')),
  }))
}

const index = [
  ...section('accounts', {
    'VK Музыка': 'вк вконтакте войти выйти профиль подключение',
    SoundCloud: 'ск sc саундклауд войти выйти профиль подключение',
    Spotify: 'спотифай войти выйти подключение',
    YouTube: 'ютуб ютюб войти выйти подключение',
    'Alcyrel Мост': 'расширение синхронизация браузер chrome хром вход',
  }),
  ...section('appearance', {
    'Обои': 'фон картинка видео добавить wallpaper по обложке',
    'Размытие': 'обои обоев фон blur',
    'Затемнение': 'обои обоев фон яркость dim',
    'Акцентный цвет': 'цвета интерфейса тема accent',
    'Цвет волны': 'цвета дорожки soundcloud',
    'Комментарии на волне': 'комментарии soundcloud ск',
    'Эффект вокруг обложки': 'бит обводка кольцо визуализатор музыка волна сияние очередь',
    'Живой фон в полноэкранном плеере': 'подсветка текст обложка',
    'Кинетические эффекты': 'анимации строк текст',
    'Эффекты по смыслу': 'караоке текст анимации слов семантика слёзы плачу cry tears огонь',
    'Стиль караоке': ['текст анимации karaoke', ...Object.values(KARAOKE_META).map(x => x.label)].join(' '),
    'Пословное заполнение': 'караоке текст подсветка синхронизация слов',
    'Вид фоновых частиц': ['текст фон частицы свет эффекты выключить включить', ...Object.values(PARTICLE_STYLE_META).flatMap(x => [x.label, x.short])].join(' '),
  }),
  ...section('player', {
    'Таймер сна': 'сон sleep пауза отключить минуты',
    'Облегчённый режим': 'производительность энергосбережение экономия батарея анимации low power',
    'Выравнивание громкости': 'звук нормализация коррекция дб vk вк sc ск soundcloud spotify youtube',
    'Плавный переход': 'кроссфейд crossfade громкость звук затухание vk вк sc ск soundcloud',
    'Закрывать в трей': 'свернуть фон окно',
    'Приглашения от друзей VK': 'вк слушать вместе уведомление приглашение сопряжение трей',
    'Транслировать трек в статус VK': 'вк вконтакте показать музыку',
    'Статус в Discord': 'discord дискорд rich presence rpc активность профиль слушает слушать вместе кнопка комната вход',
    'Папка загрузок': 'скачать скачать трек загрузки mp3 m4a файл папка вк vk soundcloud ск',
  }, 'плеер'),
  ...section('player', {
    'Показывать остров': 'мини плеер миниплеер включить выключить',
    'Раскрывать': 'наведение клик',
    'Когда показывать': 'видимость свёрнуто окно фон',
    'Монитор': 'дисплей экран',
    'Положение': 'сбросить позицию',
    'Закрепить позицию': 'зафиксировать положение',
    'Прозрачность': 'прозрачность острова',
    'Индикатор прогресса': 'дорожка полоса кольцо',
    'Всплывать при смене трека': 'уведомление',
    'Скрывать в полноэкранных играх и видео': 'полный экран',
  }),
  ...section('player', {
    'Виджет для стримов (OBS)': 'obs обс стрим стримеры трансляция оверлей overlay браузер источник twitch твич youtube',
    'Ссылка для OBS': 'obs обс ссылка url browser source txt song чат бот',
    'Стиль виджета': 'obs обс остров карточка минимал оформление',
    'Режим показа': 'obs обс всегда при смене трека',
    'Скрывать на паузе': 'obs обс автоскрытие пауза',
    'Показывать площадку': 'obs обс значок vk soundcloud spotify youtube',
    'Показывать логотип Alcyrel': 'obs обс бренд эмблема',
    'Порт локального сервера': 'obs обс порт localhost 127 47312',
  }, 'остров для стримеров obs'),
  ...section('hotkeys', {
    'Глобальные горячие клавиши': 'сочетания клавиатура hotkeys',
    ...Object.fromEntries(Object.values(HOTKEY_LABELS).map(label => [label, 'горячие клавиши сочетания'])),
    'Стандартные сочетания': 'сбросить клавиши по умолчанию',
  }),
  ...section('devices', {
    'Имя устройства': 'переименовать компьютер',
    'Синхронизация': 'подключение связать отвязать устройство код',
  }),
  ...section('network', {
    'Сеть и прокси': 'как в системе свой адрес проверить через отдельный для площадок proxy socks5 socks5h http https vk вк soundcloud spotify youtube',
  }),
  ...section('about', {
    'Версия': 'проверить обновления alcyrel',
    'Кэш каталога': 'кэш хранилище очистить память снапшоты',
    'Кэш текстов песен': 'кэш хранилище очистить тексты караоке',
    'Widevine / PlayReady DRM': 'самодиагностика drm диагностика',
    'Spotify WebView': 'самодиагностика диагностика spotify спотифай webview вход плеер',
    'Alcyrel Мост (Native Messaging)': 'самодиагностика расширение мост диагностика',
    'YouTube и автосинк кук': 'самодиагностика диагностика youtube ютуб куки cookies автосинк мост',
    'Последняя ошибка обновлений': 'самодиагностика диагностика обновления ошибка updater',
    'Уведомления': 'ответы разработчика новости оповещения колокольчик',
    'Обратная связь': 'поддержка баг ошибка идея предложение написать разработчику',
    'Журнал работы': 'логи диагностика папка скопировать',
  }),
]

export function findSettings(query: string): SettingTarget[] {
  const phrase = normalize(query)
  if (!phrase) return []
  const words = phrase.split(' ')
  const rank = (name: string) => name.startsWith(phrase) ? 0 : name.includes(phrase) ? 1 : 2
  return index.filter(row => words.every(word => row.terms.includes(word)))
    .sort((a, b) => rank(a.name) - rank(b.name))
    .map(({ tab, title }) => ({ tab, title }))
}
