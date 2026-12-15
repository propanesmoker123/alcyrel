import { describe, expect, test } from 'vitest'
import { analyzeLyricsOffline, classifyWordFx } from './effects'
import { leadWordAt, meaningCoverage, motifAt, type Motif } from './meaning'
import { buildLineWords, wordProgressAt } from './timing'

const words = (line: string) => line.split(' ').map(text => ({ text }))
const images = (line: string) => {
  const row = words(line)
  return row.map((_, i) => motifAt(row, i))
}

describe('literal artwork, distinct from the general mood of the track', () => {
  test('every word in a rapid string of tear words keeps its own image, including spelling variants', () => {
    for (const text of ['cry, CRIES “Cried” crying! tears…', 'плачу слёзы слезы слеза слезами плакала', 'СЛЁЗЫ сле́зы слёзки']) {
      expect(images(text)).toEqual(words(text).map(() => 'tear'))
    }
    expect(classifyWordFx('cried')).toBe('teardrop')
    expect(classifyWordFx('cries')).toBe('teardrop')
    expect(classifyWordFx('слезать')).not.toBe('teardrop')
  })

  test('each family has an English and a Russian example', () => {
    const pairs: Partial<Record<Motif, string>> = {
      tear: 'tears слёзы', flame: 'flame огонь', heart: 'heart сердце', frost: 'frozen снег',
      ocean: 'wave море', lightning: 'thunder молния', star: 'stars свет', moon: 'moon луна',
      flight: 'wings крылья', music: 'music мелодия', time: 'clock часы', broken: 'heartbreak осколки',
      butterfly: 'butterfly бабочка', echo: 'echo эхо', flower: 'rose цветы', rain: 'rain ливень', wind: 'wind ветер',
    }
    for (const [family, line] of Object.entries(pairs)) expect(images(line)).toEqual([family, family])
  })

  test('does not pick a motif by accidental substring, product name or payment context', () => {
    for (const line of [
      'crystal outcry encryption crybaby secretary cry-2 teardowns tearaway waterfall firework firewall',
      'heartburn moonshine snowball flowershop butterflyfish sunshiney threshold overtime',
      'слезать слезаю слезли слезливость оплачу плачущийся снегирь сердцевина световой огонечек',
      'Я плачу за билет', 'плачу картой', 'плачу 500 рублей', 'Сколько плачу', 'tear apart',
      'I don’t love you', 'не горит', 'one time',
    ]) expect(images(line).filter(Boolean), line).toEqual([])
    const analysis = analyzeLyricsOffline([{ begin: 0, text: 'я плачу за билет' }])
    expect(analysis.lineFx.get(0)?.wordFx.get(1)).not.toBe('teardrop')
  })

  test('keeps provider phrase cues intact and checks neighbouring cues for payment context', () => {
    const grouped = (...parts: string[]) => {
      const line = parts.map(text => ({ text }))
      return line.map((_, i) => motifAt(line, i))
    }
    expect(grouped('I cry', 'in the dark')[0]).toBe('tear')
    expect(grouped('я плачу', 'за билет')).toEqual([undefined, undefined])
    expect(grouped('broken', 'heart')).toEqual([undefined, 'broken'])
    expect(grouped('broken heart')).toEqual(['broken'])
    expect(grouped('огонь и разбитое сердце')).toEqual(['broken'])
  })

  test('context changes the artwork, without moving it off the noun', () => {
    expect(images('разбитое сердце')).toEqual([undefined, 'broken'])
    expect(images('ледяное сердце')).toEqual([undefined, 'frost'])
    expect(images('broken heart')).toEqual([undefined, 'broken'])
    expect(images('я плачу под дождём')).toEqual([undefined, 'tear', undefined, 'rain'])
  })

  test('new scenes have distinct families in both languages', () => {
    const pairs: Partial<Record<Motif, string>> = {
      dawn: 'daybreak рассветом', orbit: 'nebula созвездиями', rainbow: 'rainbows радугой',
      forest: 'woodland берёзой', mountain: 'summit ущельем', cloud: 'overcast дымкой',
      mirror: 'mirror зеркалами', key: 'padlocks ключами', hourglass: 'quicksand пустыней',
      feather: 'nightingales соловья', comet: 'fireballs звездопадом', dream: 'daydreaming грёзами',
      footprint: 'footprints шагами', compass: 'navigation компасом', lens: 'polaroid кадром',
      ink: 'manuscript рукописи', mask: 'masquerades маскарадом', candle: 'candlelit свечами',
      railway: 'railways трамваем', wingspan: 'sailplanes планерами', umbrella: 'umbrellas зонтиком',
      lantern: 'lighthouses маяком', snowglobe: 'snowmen снеговиком',
    }
    expect(meaningCoverage().families).toBe(40)
    for (const [family, line] of Object.entries(pairs)) expect(images(line), line).toEqual([family, family])
  })

  test('longest phrases paint only their one audible anchor', () => {
    const examples: Array<[string, number, Motif]> = [
      ['от всего́ се́рдца', 2, 'heart'],
      ['wishing on a falling star', 4, 'comet'],
      ['под одним зонтом', 2, 'umbrella'],
      ['мороз по коже', 2, 'frost'],
      ['расправь крылья', 1, 'flight'],
      ['spark through a prism', 3, 'rainbow'],
      ['рыдать как из ведра', 3, 'rain'],
      ['electric clouds crack of dawn', 4, 'dawn'],
      ['падает звезда', 1, 'comet'],
      ['на вершине горы', 2, 'mountain'],
      ['песочные часы', 1, 'hourglass'],
      ['плачу за билет от всего сердца', 5, 'heart'],
      ['night and a candle in the dark', 6, 'candle'],
    ]
    for (const [row, anchor, motif] of examples) expect(images(row)[anchor], row).toBe(motif)
    expect(images('wishing on a falling star')).toEqual([undefined, undefined, undefined, undefined, 'comet'])
    expect(images('сердце разбилось')).toEqual([undefined, 'broken'])
    expect(images('broken. Heart')).toEqual([undefined, 'heart'])
    expect(images('лунная дорожка')).toEqual([undefined, 'moon'])
    expect(images('I can’t love')).toEqual([undefined, undefined, undefined])
  })

  test('disambiguates technical language, common idioms and stressed homographs', () => {
    for (const line of [
      'direct current digital tracks', 'heart attack', 'ice cream cone', 'cloud storage',
      'key points', 'turn on a light beer advert', 'time zone', 'solar panels',
      'нотный ключ', 'холодная война', 'скорость света', 'подземный ключ', 'свет в конце тоннеля',
      'час пик', 'я лечу зубы', 'заплачу за песню', 'плачу́', 'тоннель самолетикошка москвакомета',
    ]) expect(images(line).filter(Boolean), line).toEqual([])
    expect(images('я пла́чу')).toEqual([undefined, 'tear'])
    expect(images('я лечу домой')).toEqual([undefined, 'flight', undefined])
    expect(images('солнцем утром')).toEqual(['dawn', undefined])
    const coverage = meaningCoverage()
    expect(coverage).toMatchObject({ families: 40 })
    expect(coverage.russianForms).toBeGreaterThan(800)
    expect(coverage.englishForms).toBeGreaterThan(450)
    expect(coverage.russianPhrases).toBeGreaterThan(190)
    expect(coverage.englishPhrases).toBeGreaterThan(200)
  })

  test('overlapping timecodes hand the lead to the next word exactly once, including on reverse seek', () => {
    const row = buildLineWords({ begin: 0, text: 'cry fire love', words: [
      { text: 'cry', begin: 100, end: 1100 }, { text: 'fire', begin: 600, end: 800 }, { text: 'love', begin: 1200, end: 1500 },
    ] })
    expect([0, 100, 599, 600, 620, 800, 900, 1200, 1500, 900, 620, 310].map(time => leadWordAt(row, time)))
      .toEqual([-1, 0, 0, 1, 1, -1, -1, 2, -1, -1, 1, 0])
    expect(wordProgressAt(row[0]!, 900)).toBe(.8)
    expect(leadWordAt([], 0)).toBe(-1)
  })
})
