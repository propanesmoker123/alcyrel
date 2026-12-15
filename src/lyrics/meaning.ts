import type { TimedWord } from './timing'
import { additions } from './meaningVocabulary'
import { phrases, suppress } from './meaningPhrases'

/** A motif must be a literal image, not an arbitrary prefix match. The broad
 * mood dictionary still handles rhythm/colour; these forms control the artwork. */
const vocabulary = {
  tear: 'cry cries cried crying cryin weep weeps wept weeping sob sobs sobbing sobbed tear tears teardrop teardrops слеза слезы слезам слезах слезами слез слезу слезой слезинка слезинки слезинкой слезою слезке слезки слезку слезка плач плачь плачу плачет плачут плачем плачешь плачете плакать плакал плакала плакали заплачу заплакал заплакала заплакали заплачет расплакался расплакалась проплакал проплакала рыдаю рыдаешь рыдает рыдали рыдал рыдала всхлипываю всхлипы сльоза сльози lágrimas lágrima llorar lloro llora larmes pleure pleurer tränen',
  flame: 'flame flames fire fires fiery blaze burning burn burns burnt burned bonfire embers ember ignite ignited огонь огня огнем огню огне пламя пламени пламенем костер костра костром пылает пылают пылаю пылай горит гори горю горишь горят гореть сгорит сгорели сгорю сгорел сгорела сжигаю пожар искра искры fuego flamme feuer',
  heart: 'heart hearts heartbeat love loves loved loving lover kiss kisses kissed kissing сердце сердца сердцу сердцем сердец сердечко любовь любви любовью люблю любишь любит любить полюбил полюбила влюблен влюблена целуй целую поцелуй поцелуи поцелуя кохаю amor amour coeur cœur herz',
  frost: 'ice icy cold colder coldest froze freezing frozen snow snowing snowfall snowflake snowflakes frost winter blizzard лед льда льдом ледяной ледяная ледяные снежинка снежинки снег снега снегом снегу зима зимой зимы зиму мороз морозы морозом холод холодно холодный холодная стужа замерзаю метель вьюга hielo neige schnee',
  rain: 'rain rains raining rainy raindrop raindrops downpour drizzle drops droplets дождь дождя дождем дожди дождей дождика дождик дождливый дожде капля капли капель капает ливень ливнем ливня ливни lluvia pluie regen',
  ocean: 'sea seas ocean oceans tide tides wave waves water river rivers oceanic море моря морем морю морей океан океана океаном прилив волна волны волне волной волнами вода воды воде водой река реке реки рекой mar mer',
  star: 'star stars starlight starry sparkle sparkles shining light lights shine glow glitter diamond diamonds sun sunshine звезда звезды звезд звездой звездам звездами звездный звездное свет света светом сияй сияние сияет блеск солнце солнца солнцем луч лучи бриллиант бриллианты estrella étoile stern',
  moon: 'moon moonlight moonlit midnight night nights nightfall луна луны луной лунный лунная лунное луну луне ночь ночи ночью ночам ночей полночь полночью месяцем luna lune mond',
  flower: 'flower flowers bloom blooms blooming blossom blossoms petals petal rose roses sakura цветок цветы цветами цветов лепестки лепесток цветет цветут расцветай весна весной роза розы розу сакура весны flor fleur blume',
  flight: 'fly flying flies flew flown wing wings feather feathers soar soaring angel angels крыло крылья крыльев крыльями перо полет полета полете лечу лети летим летаю летать летит летишь улетаю взлетай ангел ангелы',
  wind: 'wind winds breeze breezes hurricane gust storm ветер ветра ветром ветру ветры ветров ветерок буря бурей ураган шторм вихрь воздух воздуха viento vent',
  lightning: 'lightning thunder thunderbolt thunderstorm electricity electric гроза грозы грозой гром грома молния молний молнии молнией разряд электричество',
  music: 'music melody melodies rhythm jazz piano guitar violin lullaby chords chord музыка музыке музыкой музыку мелодия мелодии ноты нота ноту ритм ритма аккорд аккорды гитара гитары рояль скрипка колыбельная musique música',
  butterfly: 'butterfly butterflies moth moths бабочка бабочки бабочек мотылек мотыльки mariposa papillon',
  time: 'time clock clocks hour hours minute minutes seconds eternity время времени часы час минуту минуты минут секунда секунды секунд вечность вечности',
  echo: 'echo echoes whisper whispers whispered whispering silence silent эхо тишина тишине тишины тишиной шепот шепотом шепчу шепчи шепчет шепчешь тише',
  broken: 'heartbreak heartbroken разбито разбита разбилось разбили осколок осколки вдребезги',
} as const
export type Motif = keyof typeof vocabulary | keyof typeof additions

function token(raw = '') {
  return raw.normalize('NFD').toLowerCase().replace(/\u0301/g, '').normalize('NFC').replace(/ё/g, 'е')
    .replace(/[’ʼ]/g, "'").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
}

const words = new Map<string, Motif>()
for (const [family, forms] of Object.entries(vocabulary)) {
  for (const form of forms.split(' ')) words.set(token(form), family as Motif)
}
for (const [family, groups] of Object.entries(additions)) {
  for (const group of groups) {
    for (const form of group.split(' ')) words.set(token(form), family as Motif)
  }
}

// Homographs that are not reliably literal as bare words. Retained in phrases.
for (const word of ['current', 'tracks', 'trackless', 'negatives', 'negative', 'spectrum',
  'monarchs', 'swallows', 'step', 'steps', 'stepping', 'direction', 'directions', 'pine', 'bay',
  'течение', 'течением', 'теченье', 'путь', 'путем', 'пути', 'путями', 'месяце', 'месяцем']) {
  words.delete(word)
}

type Rule = { keys: string[]; anchor: number; motif?: Motif }
const rulesByFirst = new Map<string, Rule[]>()
function addRule(raw: string, motif?: Motif) {
  const parts = raw.split(' ')
  const anchor = parts.findIndex(term => term.startsWith('^'))
  const keys = parts.map(token)
  const first = keys[0]!
  const bucket = rulesByFirst.get(first) ?? []
  bucket.push({ keys, anchor, motif })
  rulesByFirst.set(first, bucket)
}
for (const rule of suppress) addRule(rule)
for (const [family, forms] of Object.entries(phrases)) {
  for (const rule of forms) addRule(rule, family as Motif)
}
for (const bucket of rulesByFirst.values()) bucket.sort((a, b) => b.keys.length - a.keys.length || Number(!b.motif) - Number(!a.motif))

const legacyOtherLanguages = new Set('сльоза сльози кохаю llorar lloro llora larmes pleure pleurer fuego flamme feuer amor amour coeur herz hielo neige schnee lluvia pluie regen mar mer estrella stern luna lune mond flor fleur blume viento vent musique mariposa papillon'.split(' '))

// Count normalized unique forms after precedence and conservative exclusions.
export function meaningCoverage() {
  const ru = (form: string) => /^[а-я]+$/u.test(form) && !legacyOtherLanguages.has(form)
  const en = (form: string) => /^[a-z]+(?:'[a-z]+)?$/u.test(form) && !legacyOtherLanguages.has(form)
  const forms = Array.from(words.keys())
  const rules = Array.from(rulesByFirst.values()).flat()
  const phraseKeys = (match: (form: string) => boolean) =>
    new Set(rules.filter(r => r.motif && r.keys.every(match)).map(r => r.keys.join(' '))).size
  return {
    families: new Set([...Object.keys(vocabulary), ...Object.keys(additions)]).size,
    russianForms: forms.filter(ru).length,
    englishForms: forms.filter(en).length,
    russianPhrases: phraseKeys(ru),
    englishPhrases: phraseKeys(en),
    exclusions: new Set(rules.filter(r => !r.motif).map(r => r.keys.join(' '))).size,
  }
}

export function paymentContext(prev: string, next: string) {
  return (/^(?:за|по|картой|наличными|деньги|цену|счет|долг|кредит|налоги|аренду|рублей|тебе|вам|онлайн|\d+)$/u.test(next)
    || /^(?:картой|наличными|деньги|счет|зарплату|долг|аренду|сколько|регулярно|ежемесячно)$/u.test(prev))
}

const negation = /^(?:не|без|нет|no|not|never|don't|dont|doesn't|doesnt|won't|cant|can't)$/u
const hardStop = /[.!?…;:][»”"'’)\]]*$/u
const cryingStress = /пла\u0301чу/u
const paymentStress = /плачу\u0301/u
const fragileWord = /^(?:tear|tears|tearing)$/u
const ripAction = /^(?:apart|down|off|away|up|through|into|open)$/u
const healingObject = /^(?:врача|зуб|зубы|рану|раны|болезнь|больных|пациентов|ожог|ожоги|простуду|душу)$/u
const timeCounter = /^(?:one|two|three|every|next|this|first|last|another|each|any|some)$/u

function singleMotif(raw: string, key: string, prev: string, next: string): Motif | undefined {
  const motif = words.get(key)
  if (!motif) return
  if (key === 'плачу') {
    const stressed = raw.toLowerCase().normalize('NFD')
    if (cryingStress.test(stressed)) return 'tear'
    if (paymentStress.test(stressed) || paymentContext(prev, next)) return
  }
  if (key === 'заплачу' && /^(?:за|деньги|цену|счет|долг|кредит|штраф|налог|вам|тебе|\d+)$/u.test(next)) return
  if (fragileWord.test(key) && ripAction.test(next)) return
  if (key === 'time' && timeCounter.test(prev)) return
  if (key === 'лечу' && healingObject.test(next)) return
  if (motif === 'heart' && next === 'attack') return
  if (motif === 'flame' && next === 'не') return
  if (negation.test(prev) && (motif === 'heart' || motif === 'flame' || motif === 'star' || motif === 'dream')) return
  return motif
}

type TextLine = readonly Pick<TimedWord, 'text'>[]
// Immutable timed lines already have a stable identity. No durable cache across songs.
const lineCache = new WeakMap<TextLine, (Motif | undefined)[]>()
function motifsFor(line: TextLine): (Motif | undefined)[] {
  const cached = lineCache.get(line)
  if (cached) return cached
  // One provider cue can contain several tokens. Inspect its words for context but
  // attach at most one image to the original cue, without inventing sub-timings.
  const owners: number[] = []
  const raw: string[] = []
  for (let i = 0; i < line.length; i++) {
    for (const part of line[i].text.trim().split(/\s+/u)) {
      raw.push(part)
      owners.push(i)
    }
  }
  const keys = raw.map(token)
  const breaks = raw.map(word => hardStop.test(word))
  const result: (Motif | undefined)[] = Array.from({ length: line.length })
  for (let i = 0; i < keys.length; i++) {
    const prev = i > 0 && !breaks[i - 1] ? keys[i - 1]! : ''
    const next = !breaks[i] ? keys[i + 1] ?? '' : ''
    const key = keys[i]!
    const matched = rulesByFirst.get(key)?.find(rule =>
      rule.keys.every((term, n) => keys[i + n] === term && (!n || !breaks[i + n - 1])),
    )
    if (matched) {
      const motif = matched.motif
      if (motif && !negation.test(prev)) result[owners[i + matched.anchor]] = motif
      i += matched.keys.length - 1
    } else {
      result[owners[i]] ??= singleMotif(raw[i]!, key, prev, next)
    }
  }
  lineCache.set(line, result)
  return result
}

export function motifAt(line: TextLine, index: number): Motif | undefined {
  return motifsFor(line)[index]
}

/** A provider may time a held syllable past the next word. Never jump back to
 * that syllable when the newer word ends. Individual fill times stay intact. */
export function leadWordAt(line: readonly TimedWord[], ms: number) {
  for (let i = line.length - 1; i >= 0; i--) {
    const word = line[i]!
    if (word.begin <= ms) return ms < word.end ? i : -1
  }
  return -1
}
