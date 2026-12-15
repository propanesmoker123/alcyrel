import { describe, expect, test } from 'vitest'
import {
  WORD_EFFECTS,
  analyzeLyricsOffline,
  classifyWordFx,
  describeLyricsMethod,
  isStutterToken,
  phoneticRhymeKey,
  resolveParticleStyle,
  type WordFx,
} from './effects'

describe('contextual & prosodic lyrics choreography engine', () => {
  test('exposes 20 distinct semantic and prosodic kinetic archetypes', () => {
    expect(WORD_EFFECTS.length).toBe(20)
    expect(new Set(WORD_EFFECTS).size).toBe(20)
    for (const fx of [
      'impact', 'ballistic', 'tremor', 'fracture', 'glitch', 'lightning',
      'gleam', 'ember', 'frost', 'ripple', 'teardrop', 'haze', 'phantom',
      'velocity', 'heartbeat', 'intox', 'stutter', 'sustain', 'cadence', 'adlib',
    ] as const) {
      expect(WORD_EFFECTS).toContain(fx)
    }
  })

  test('classifies vivid Russian, English, and multilingual stems across all 16 semantic archetypes while ignoring everyday filler', () => {
    const vivid: [string, WordFx][] = [
      ['огонь', 'ember'],
      ['пламя', 'ember'],
      ['свеча', 'ember'],
      ['холод', 'frost'],
      ['лёд', 'frost'],
      ['айсберг', 'frost'],
      ['дождь', 'ripple'],
      ['океан', 'ripple'],
      ['шторм', 'ripple'],
      ['слёзы', 'teardrop'],
      ['плачу', 'teardrop'],
      ['капли', 'teardrop'],
      ['ливень', 'teardrop'],
      ['tears', 'teardrop'],
      ['сердце', 'heartbeat'],
      ['любовь', 'heartbeat'],
      ['поцелуй', 'heartbeat'],
      ['бриллианты', 'gleam'],
      ['деньги', 'gleam'],
      ['кэш', 'gleam'],
      ['дискошар', 'gleam'],
      ['дым', 'haze'],
      ['туман', 'haze'],
      ['тишина', 'haze'],
      ['умру', 'phantom'],
      ['смерть', 'phantom'],
      ['призрак', 'phantom'],
      ['кошмар', 'phantom'],
      ['вампир', 'phantom'],
      ['кровь', 'fracture'],
      ['шрам', 'fracture'],
      ['осколки', 'fracture'],
      ['жажды', 'fracture'],
      ['космос', 'velocity'],
      ['скорость', 'velocity'],
      ['неон', 'velocity'],
      ['спорткар', 'velocity'],
      ['глюк', 'glitch'],
      ['матрица', 'glitch'],
      ['кассета', 'glitch'],
      ['молния', 'lightning'],
      ['разряд', 'lightning'],
      ['вспышка', 'lightning'],
      ['lightning', 'lightning'],
      ['яд', 'intox'],
      ['токсик', 'intox'],
      ['овердоз', 'intox'],
      ['псих', 'tremor'],
      ['ярость', 'tremor'],
      ['паника', 'tremor'],
      ['взрыв', 'impact'],
      ['басс', 'impact'],
      ['гром', 'impact'],
      ['пули', 'ballistic'],
      ['выстрел', 'ballistic'],
      ['курок', 'ballistic'],
      ['рикошет', 'ballistic'],
      ['bullets', 'ballistic'],
      ['gunshot', 'ballistic'],
      ['psycho', 'tremor'],
      ['wock', 'intox'],
      ['blinding', 'gleam'],
      ['shattered', 'fracture'],
    ]
    for (const [word, expected] of vivid) {
      expect(classifyWordFx(word), `expected "${word}" -> ${expected}`).toBe(expected)
    }

    // Conversational filler & ambiguous everyday words must NEVER trigger random dramatic effects
    for (const neutral of [
      'want', 'need', 'might', 'see', 'look', 'watch', 'phone', 'call',
      'real', 'true', 'life', 'again', 'never', 'mind', 'hands', 'song',
      'хочу', 'нужен', 'вижу', 'смотрю', 'звони', 'телефон', 'снова', 'опять',
      'внимание', 'обмани', 'рядом', 'отпусти', 'бумаги',
    ]) {
      expect(classifyWordFx(neutral)).toBeUndefined()
    }
  })

  test('handles the real "Sing — 556Kurumi" stanza cleanly without false romantic or filler effects', () => {
    const lines = [
      { begin: 1000, text: 'Thoughts are—, thoughts are suicidal, bullets hit his vitals' },
      { begin: 4000, text: "She-she-she said I'm her idol, I read her like the Bible" },
      { begin: 7000, text: 'Twin itchy like a psycho, I know she want that title' },
      { begin: 10000, text: "That ho made some disses, but she see me movin' reckless" },
      { begin: 13000, text: "Hit him with that Smith 'N', I think he might need a med kit" },
      { begin: 16000, text: "Wock's up in my double cup, I'm sippin'" },
    ]
    const analysis = analyzeLyricsOffline(lines)

    // Line 0: "suicidal," -> tremor; "bullets" -> ballistic; "vitals" -> cadence
    const l0 = analysis.lineFx.get(0)!
    expect(l0.wordFx.get(4)).toBe('tremor') // suicidal,
    expect(l0.wordFx.get(5)).toBe('ballistic') // bullets
    expect(l0.wordFx.get(8)).toBe('cadence') // vitals

    // Line 1: "She-she-she" -> stutter; "idol," & "Bible" -> phonetic rhyme cadence
    const l1 = analysis.lineFx.get(1)!
    expect(isStutterToken('She-she-she')).toBe(true)
    expect(l1.wordFx.get(0)).toBe('stutter')
    expect(phoneticRhymeKey('idol')).toBe(phoneticRhymeKey('Bible'))
    expect(phoneticRhymeKey('Bible')).toBe(phoneticRhymeKey('title'))
    expect(l1.wordFx.get(4)).toBe('cadence') // idol,
    expect(l1.wordFx.get(10)).toBe('cadence') // Bible

    // Line 2: "psycho," -> tremor; "want" MUST stay untouched; "title" -> cadence (rhymes with Bible)
    const l2 = analysis.lineFx.get(2)!
    expect(l2.wordFx.get(4)).toBe('tremor') // psycho,
    expect(l2.wordFx.has(8)).toBe(false) // "want" is untouched!
    expect(l2.wordFx.get(10)).toBe('cadence') // title

    // Line 3 & Line 4: "see", "might", "need" stay untouched!
    const l3 = analysis.lineFx.get(3)!
    expect(l3.wordFx.has(6)).toBe(false) // "see"
    const l4 = analysis.lineFx.get(4)!
    expect(l4.wordFx.has(9)).toBe(false) // "might"
    expect(l4.wordFx.has(10)).toBe(false) // "need"

    // Line 5: "Wock's" / "double cup" -> intox; overall track mood -> energetic
    const l5 = analysis.lineFx.get(5)!
    expect([...l5.wordFx.values()]).toContain('intox')
    expect(analysis.mood).toBe('energetic')
  })

  test('shifts negated warmth into subdued haze and resolves compound idiom bigrams', () => {
    const analysis = analyzeLyricsOffline([
      { begin: 1000, text: 'Я больше не люблю и огонь не горит' },
      { begin: 3500, text: 'В груди разбитое сердце и ледяное сердце' },
      { begin: 6000, text: "I don't love when everything moves in slow motion" },
    ])

    const l0 = analysis.lineFx.get(0)!
    // "не люблю" & "не горит" shift from heartbeat/ember to subdued haze
    expect(l0.wordFx.get(3)).toBe('haze')
    expect(l0.wordFx.get(7)).toBe('haze')

    const l1 = analysis.lineFx.get(1)!
    // "разбитое сердце" -> fracture; "ледяное сердце" -> frost
    expect(l1.wordFx.get(3)).toBe('fracture')
    expect(l1.wordFx.get(6)).toBe('frost')

    const l2 = analysis.lineFx.get(2)!
    // "don't love" -> haze; "slow motion" -> haze
    expect(l2.wordFx.get(2)).toBe('haze')
    expect(l2.wordFx.get(8)).toBe('haze')
  })

  test('detects structural line modes (chorus, drop, rapid, intimate, echo) and sustained vocal notes', () => {
    const lines = [
      { begin: 500, text: '(Yeah, ooh)' },
      { begin: 6200, text: 'Врываемся в ночь!' },
      { begin: 8000, text: 'Раз два три четыре пять шесть семь восемь девять десять' },
      { begin: 9600, text: 'Тихо тает дым вдали…' },
      { begin: 13000, text: 'Свет ночных дорог зовёт меня' },
      { begin: 16000, text: 'Свет ночных дорог зовёт меня' },
    ]
    const timedWords = [
      [
        { text: '(Yeah,', begin: 500, end: 800 },
        { text: 'ooh)', begin: 800, end: 1200 },
      ],
      [
        { text: 'Врываемся', begin: 6200, end: 6600 },
        { text: 'в', begin: 6600, end: 6700 },
        { text: 'ночь!', begin: 6700, end: 7200 },
      ],
      lines[2]!.text.split(' ').map((text, idx) => ({ text, begin: 8000 + idx * 140, end: 8130 + idx * 140 })),
      [
        { text: 'Тихо', begin: 9600, end: 10000 },
        { text: 'тает', begin: 10000, end: 10400 },
        { text: 'дым', begin: 10400, end: 10900 },
        { text: 'вдали…', begin: 10900, end: 12100 }, // 1200ms sustained hold
      ],
      lines[4]!.text.split(' ').map((text, idx) => ({ text, begin: 13000 + idx * 400, end: 13380 + idx * 400 })),
      lines[5]!.text.split(' ').map((text, idx) => ({ text, begin: 16000 + idx * 400, end: 16380 + idx * 400 })),
    ]

    const analysis = analyzeLyricsOffline(lines, timedWords)

    expect(analysis.lineFx.get(0)?.mode).toBe('echo')
    expect(analysis.lineFx.get(0)?.wordFx.get(0)).toBe('adlib')
    expect(analysis.lineFx.get(0)?.wordFx.get(1)).toBe('adlib')

    expect(analysis.lineFx.get(1)?.mode).toBe('drop')
    expect(analysis.lineFx.get(2)?.mode).toBe('rapid')
    expect(analysis.lineFx.get(3)?.mode).toBe('intimate')
    expect(analysis.lineFx.get(3)?.wordFx.get(2)).toBe('haze') // дым
    expect(analysis.lineFx.get(3)?.wordFx.get(3)).toBe('sustain') // 1200ms held vocal note

    expect(analysis.lineFx.get(4)?.mode).toBe('chorus')
    expect(analysis.lineFx.get(5)?.mode).toBe('chorus')
  })

  test('rotates 4 choreography variants across repeated words and formats method info', () => {
    const analysis = analyzeLyricsOffline([
      { begin: 1000, text: 'Огонь в темноте' },
      { begin: 2000, text: 'Огонь на воде' },
      { begin: 3000, text: 'Огонь в высоте' },
      { begin: 4000, text: 'Огонь в пустоте' },
    ])
    expect(analysis.lineFx.get(0)?.wordVariant.get(0)).toBe(0)
    expect(analysis.lineFx.get(1)?.wordVariant.get(0)).toBe(1)
    expect(analysis.lineFx.get(2)?.wordVariant.get(0)).toBe(2)
    expect(analysis.lineFx.get(3)?.wordVariant.get(0)).toBe(3)

    expect(
      describeLyricsMethod(
        {
          synced: true,
          source: 'spotify',
          credits: 'Текст: Spotify',
          lines: [{ begin: 1000, text: 'один два', words: [{ begin: 1000, end: 1300, text: 'один' }] }],
        },
        true,
        false,
      ),
    ).toEqual({
      sourceLabel: 'Spotify',
      syncLabel: 'По словам',
      fxLabel: 'Кинематограф',
    })
  })

  test('varies the atmosphere across a mood, never during the same song', () => {
    const choices = ['song-1', 'song-2', 'song-3'].map(key => resolveParticleStyle('auto', 'intimate', false, key))
    expect(new Set(choices)).toEqual(new Set(['petals', 'fireflies', 'rain']))
    expect(resolveParticleStyle('auto', 'intimate', false, 'song-2')).toBe(choices[1])
    expect(resolveParticleStyle('snow', 'energetic', true, 'song-1')).toBe('snow')
  })

  test('resolves manual and auto particle styles from track mood and instrumental state', () => {
    // Manual selections always override mood
    expect(resolveParticleStyle('rain', 'energetic', false)).toBe('rain')
    expect(resolveParticleStyle('stars', 'luminous', true)).toBe('stars')
    expect(resolveParticleStyle('mist', 'energetic', false)).toBe('mist')
    expect(resolveParticleStyle('embers', 'intimate', false)).toBe('embers')
    expect(resolveParticleStyle('bokeh', 'nocturnal', false)).toBe('bokeh')

    // Auto mode adapts to instrumental flag and analyzed mood
    expect(resolveParticleStyle('auto', 'energetic', true)).toBe('mist')
    expect(resolveParticleStyle('auto', 'energetic', false)).toBe('embers')
    expect(resolveParticleStyle('auto', 'intimate', false)).toBe('rain')
    expect(resolveParticleStyle('auto', 'nocturnal', false)).toBe('stars')
    expect(resolveParticleStyle('auto', 'luminous', false)).toBe('bokeh')
    expect(resolveParticleStyle('auto', null, false)).toBe('bokeh')
  })
})
