import type { ParticleStyle } from '../lib/settings'
import type { Lyrics, LyricsLine } from '../vk/models'
import type { TimedWord } from './timing'

/**
 * 20 fundamentally distinct kinetic word archetypes:
 * - 16 semantic/imagery archetypes (driven by vivid contextual meaning, idiom bigrams, and negation guards)
 * - 4 prosodic/musical archetypes (driven by vocal sustain, stutters, ad-libs, and phonetic rhyme cadence)
 */
export const WORD_EFFECTS = [
  // Semantic & physical imagery archetypes (16)
  'impact',
  'ballistic',
  'tremor',
  'fracture',
  'glitch',
  'lightning',
  'gleam',
  'ember',
  'frost',
  'ripple',
  'teardrop',
  'haze',
  'phantom',
  'velocity',
  'heartbeat',
  'intox',
  // Prosodic & structural archetypes (4)
  'stutter',
  'sustain',
  'cadence',
  'adlib',
] as const

export type WordFx = (typeof WORD_EFFECTS)[number]
export type FxVariant = 0 | 1 | 2 | 3

export type LineMode = 'verse' | 'chorus' | 'drop' | 'rapid' | 'intimate' | 'echo'
export type TrackMood = 'energetic' | 'intimate' | 'nocturnal' | 'luminous'

export interface AnalyzedLine {
  mode: LineMode
  wordFx: Map<number, WordFx>
  wordVariant: Map<number, FxVariant>
  /** Subset of word indices whose arrival warrants subtle canvas micro-particles. */
  sparkWords: Set<number>
}

export interface LyricsAnalysis {
  mood: TrackMood
  lineFx: Map<number, AnalyzedLine>
}

export interface LyricsMethodInfo {
  sourceLabel: string
  syncLabel: string
  fxLabel: string
}

const SEMANTIC_SPARK_FX = new Set<WordFx>([
  'impact',
  'ballistic',
  'ember',
  'gleam',
  'frost',
  'ripple',
  'teardrop',
  'haze',
  'phantom',
  'heartbeat',
  'fracture',
  'glitch',
  'lightning',
  'velocity',
  'intox',
])

const NEGATORS = new Set([
  'no', 'not', 'never', 'without', 'none', 'neither', 'nor',
  'dont', "don't", 'doesnt', "doesn't", 'didnt', "didn't",
  'wont', "won't", 'cant', "can't", 'aint', "ain't", 'hardly',
  'не', 'нет', 'ни', 'без', 'нельзя', 'ничуть', 'отнюдь',
])

interface SemanticRule {
  fx: WordFx
  re: RegExp
  /** Higher weight wins when a line has >maxSemantic candidates so the most vivid imagery leads. */
  weight: number
}

/**
 * Curated high-imagery semantic dictionary across 16 distinct archetypes (RU / EN / ES / FR / DE).
 * Everyday conversational filler ("want", "need", "see", "look", "phone", "real", "life", "again",
 * "mind", "hands", "хочу", "нужен", "вижу", "снова", "рядом") remains strictly excluded.
 */
const SEMANTIC_RULES: readonly SemanticRule[] = [
  {
    fx: 'ballistic',
    weight: 4.5,
    re: /^(?:bullet[\p{L}\p{N}]*|gun(?:s|shot[\p{L}\p{N}]*|fire)?|shoot[\p{L}\p{N}]*|shot(?:s)?|trigger[\p{L}\p{N}]*|recoil|ricochet[\p{L}\p{N}]*|sniper[\p{L}\p{N}]*|rifle[\p{L}\p{N}]*|glock[\p{L}\p{N}]*|draco|choppa|uzi|ak47|ammo|caliber|crosshair[\p{L}\p{N}]*|aim(?:ing)?|headshot[\p{L}\p{N}]*|shell(?:s)?|hollow(?:s)?|mag(?:azine)?|revolver|pistol[\p{L}\p{N}]*|пул[яиюей][\p{L}\p{N}]*|выстрел[\p{L}\p{N}]*|стреля[\p{L}\p{N}]*|застрел[\p{L}\p{N}]*|пристрел[\p{L}\p{N}]*|курок|курк[\p{L}\p{N}]*|обойм[\p{L}\p{N}]*|патрон[\p{L}\p{N}]*|гильз[\p{L}\p{N}]*|рикошет[\p{L}\p{N}]*|ствол(?:ы|а|ом|ов)?|пистолет[\p{L}\p{N}]*|револьвер[\p{L}\p{N}]*|глок[\p{L}\p{N}]*|калаш[\p{L}\p{N}]*|автомат[\p{L}\p{N}]*|снайпер[\p{L}\p{N}]*|прицел[\p{L}\p{N}]*|мишен[\p{L}\p{N}]*|калибр[\p{L}\p{N}]*|дроб[ьию]|картеч[\p{L}\p{N}]*|залп[\p{L}\p{N}]*)$/u,
  },
  {
    fx: 'teardrop',
    weight: 4.3,
    re: /^(?:tear(?:s|drop[\p{L}\p{N}]*|stained)?|cry(?:ing|ied)?|wept|weep[\p{L}\p{N}]*|sob(?:s|bing|bed)?|raindrop[\p{L}\p{N}]*|droplet[\p{L}\p{N}]*|drip(?:s|ping|ped)?|dew(?:drop)?|downpour|drenched|soaked|слез[аыуеой]?[\p{L}\p{N}]*|плач(?:у|ешь|ет|ем|ут|а)?|заплак[\p{L}\p{N}]*|расплак[\p{L}\p{N}]*|рыда[\p{L}\p{N}]*|всхлип[\p{L}\p{N}]*|капл[яиеюей][\p{L}\p{N}]*|капа[\p{L}\p{N}]*|ливен[\p{L}\p{N}]*|ливн[\p{L}\p{N}]*|рос[аыуеой]|промок[\p{L}\p{N}]*|насквозь|влажн[\p{L}\p{N}]*|стека[\p{L}\p{N}]*|lagrima[\p{L}\p{N}]*|larme[\p{L}\p{N}]*)$/u,
  },
  {
    fx: 'lightning',
    weight: 4.3,
    re: /^(?:lightning|thunderbolt[\p{L}\p{N}]*|volt(?:s|age)?|watt(?:s)?|shock(?:ed|ing|wave)?|electr[\p{L}\p{N}]*|spark(?:s|ing)?|flash(?:es|ed|ing)?|strobe(?:s)?|laser(?:s)?|plasma|arc(?:s)?|surge|zap[\p{L}\p{N}]*|taser|highvoltage|молни[\p{L}\p{N}]*|разряд[\p{L}\p{N}]*|ток(?:а|ом|у|и)?|электр[\p{L}\p{N}]*|искр[аыуеой]?[\p{L}\p{N}]*|вспыш[\p{L}\p{N}]*|вспых[\p{L}\p{N}]*|стробоскоп[\p{L}\p{N}]*|лазер[\p{L}\p{N}]*|плазм[\p{L}\p{N}]*|шокер[\p{L}\p{N}]*|коротк[\p{L}\p{N}]*|напряжен[\p{L}\p{N}]*|ослепител[\p{L}\p{N}]*)$/u,
  },
  {
    fx: 'phantom',
    weight: 4.2,
    re: /^(?:ghost[\p{L}\p{N}]*|phantom[\p{L}\p{N}]*|specter|spectre|spirit(?:s)?|die(?:d|s)?|dying|death|dead(?:ly)?|corpse(?:s)?|grave(?:s|yard)?|coffin(?:s)?|tomb(?:s|stone)?|cemetery|skull(?:s)?|skeleton[\p{L}\p{N}]*|bone(?:s)?|vamp(?:ire[\p{L}\p{N}]*)?|witch[\p{L}\p{N}]*|monster(?:s)?|demon(?:s|ic)?|reaper|nightmare(?:s)?|curse(?:d|s)?|haunt[\p{L}\p{N}]*|abyss|darkness|doom(?:ed)?|funeral|morgue|kill(?:s|ed|er|ing)?|murder[\p{L}\p{N}]*|homicid[\p{L}\p{N}]*|призрак[\p{L}\p{N}]*|привидени[\p{L}\p{N}]*|фантом[\p{L}\p{N}]*|дух(?:и|ов|ам)?|умр(?:у|ешь|ет|ем|ут)|умер[\p{L}\p{N}]*|умир[\p{L}\p{N}]*|смерт[\p{L}\p{N}]*|мертв[\p{L}\p{N}]*|труп(?:ы|ов)?|могил[\p{L}\p{N}]*|гроб[\p{L}\p{N}]*|кладбищ[\p{L}\p{N}]*|склеп[\p{L}\p{N}]*|морг[\p{L}\p{N}]*|череп[\p{L}\p{N}]*|скелет[\p{L}\p{N}]*|кост[ьией][\p{L}\p{N}]*|вампир[\p{L}\p{N}]*|ведьм[\p{L}\p{N}]*|монстр[\p{L}\p{N}]*|чудовищ[\p{L}\p{N}]*|кошмар[\p{L}\p{N}]*|прокля[\p{L}\p{N}]*|казн[\p{L}\p{N}]*|похорон[\p{L}\p{N}]*|убий[\p{L}\p{N}]*|убил[\p{L}\p{N}]*|убить|убь[юешьет]|бездна|бездн[\p{L}\p{N}]*|пропаст[\p{L}\p{N}]*|потусторон[\p{L}\p{N}]*|летуч[\p{L}\p{N}]*|катакомб[\p{L}\p{N}]*|muerte|mort|tod)$/u,
  },
  {
    fx: 'glitch',
    weight: 4,
    re: /^(?:glitch(?:es|ed|ing)?|static|matrix|corrupt(?:ed)?|distort(?:ed|ion)?|cyber(?:punk)?|simulac[\p{L}\p{N}]*|pixel[\p{L}\p{N}]*|reboot|syntax|malware|error(?:s)?|virus[\p{L}\p{N}]*|signal(?:s)?|fake|hologram[\p{L}\p{N}]*|tape(?:s)?|cassette(?:s)?|vhs|screen(?:s)?|monitor(?:s)?|autotune|overdrive|noise|radio|frequenc[\p{L}\p{N}]*|cipher|hack(?:ed|er|ing)?|android|cyborg|clone(?:s)?|bug(?:s)?|lag(?:s|ging)?|offline|online|delete(?:d)?|erase(?:d)?|circuit[\p{L}\p{N}]*|binary|digital|глюк[\p{L}\p{N}]*|глитч[\p{L}\p{N}]*|сбо[йия][\p{L}\p{N}]*|матриц[\p{L}\p{N}]*|помех[\p{L}\p{N}]*|пиксел[\p{L}\p{N}]*|аномал[\p{L}\p{N}]*|ошибк[\p{L}\p{N}]*|вирус[\p{L}\p{N}]*|фейк[\p{L}\p{N}]*|сигнал[\p{L}\p{N}]*|кибер[\p{L}\p{N}]*|кассет[\p{L}\p{N}]*|пленк[\p{L}\p{N}]*|вхс|экран[\p{L}\p{N}]*|монитор[\p{L}\p{N}]*|автотюн[\p{L}\p{N}]*|перегруз[\p{L}\p{N}]*|дисторшн|шум(?:ы|а|ом)?|радио|частот[\p{L}\p{N}]*|шифр[\p{L}\p{N}]*|взлом[\p{L}\p{N}]*|нейро[\p{L}\p{N}]*|робот[\p{L}\p{N}]*|клон[\p{L}\p{N}]*|симуляц[\p{L}\p{N}]*|баг(?:и|ов)?|лаг(?:и|ает)?|завис[\p{L}\p{N}]*|перезагруз[\p{L}\p{N}]*|удал(?:ить|ен[\p{L}\p{N}]*)|стер(?:еть|ла|ли|т)|оффлайн|онлайн|цифров[\p{L}\p{N}]*)$/u,
  },
  {
    fx: 'intox',
    weight: 4,
    re: /^(?:poison[\p{L}\p{N}]*|toxic|venom[\p{L}\p{N}]*|potion[\p{L}\p{N}]*|wock[\p{L}\p{N}]*|codeine|promethazine|lean|xan[\p{L}\p{N}]*|perc[\p{L}\p{N}]*|molly|ecstasy|euphoria|nirvana|trance|hypnot[\p{L}\p{N}]*|hallucin[\p{L}\p{N}]*|acid|henny|hennessy|tequila|whiskey|vodka|champagne|wine|liquor|cognac|absinthe|martini|cocktail(?:s)?|drunk|wasted|hangover|overdos[\p{L}\p{N}]*|sippin[\p{L}\p{N}]*|trippin[\p{L}\p{N}]*|poppin[\p{L}\p{N}]*|pill(?:s)?|syrup|nicotine|cigarette(?:s)?|ashtray|blunt(?:s)?|joint(?:s)?|dizzy|intoxic[\p{L}\p{N}]*|addict[\p{L}\p{N}]*|sedat[\p{L}\p{N}]*|dope|яд(?:а|у|ом|е|овит[\p{L}\p{N}]*)?|отрав[\p{L}\p{N}]*|токсик[\p{L}\p{N}]*|токсич[\p{L}\p{N}]*|зель[еяю][\p{L}\p{N}]*|дурман[\p{L}\p{N}]*|одурман[\p{L}\p{N}]*|пьян[\p{L}\p{N}]*|опьян[\p{L}\p{N}]*|хмел[\p{L}\p{N}]*|похмел[\p{L}\p{N}]*|овердоз[\p{L}\p{N}]*|передоз[\p{L}\p{N}]*|таблетк[\p{L}\p{N}]*|капсул[\p{L}\p{N}]*|сироп[\p{L}\p{N}]*|кодеин[\p{L}\p{N}]*|ксан[\p{L}\p{N}]*|перк[\p{L}\p{N}]*|эйфори[\p{L}\p{N}]*|экстаз[\p{L}\p{N}]*|нирван[\p{L}\p{N}]*|транс(?:е|а)?|гипноз[\p{L}\p{N}]*|галлюцинац[\p{L}\p{N}]*|трип(?:у[\p{L}\p{N}]*)?|угар[\p{L}\p{N}]*|виски|текил[\p{L}\p{N}]*|водк[\p{L}\p{N}]*|шампан[\p{L}\p{N}]*|вин[оауе]|коньяк[\p{L}\p{N}]*|абсент[\p{L}\p{N}]*|мартини|коктейл[\p{L}\p{N}]*|бокал[\p{L}\p{N}]*|никотин[\p{L}\p{N}]*|сигарет[\p{L}\p{N}]*|пепельниц[\p{L}\p{N}]*|косяк[\p{L}\p{N}]*|кайф[\p{L}\p{N}]*|доз[аыуе]|зависим[\p{L}\p{N}]*|веном|veneno|toxique)$/u,
  },
  {
    fx: 'fracture',
    weight: 4,
    re: /^(?:slash[\p{L}\p{N}]*|slice[\p{L}\p{N}]*|knife|knives|scar(?:s|red)?|blood[\p{L}\p{N}]*|bleed[\p{L}\p{N}]*|wound[\p{L}\p{N}]*|stab[\p{L}\p{N}]*|razor[\p{L}\p{N}]*|katana|dagger[\p{L}\p{N}]*|blade[\p{L}\p{N}]*|sword(?:s)?|shatter[\p{L}\p{N}]*|splinter[\p{L}\p{N}]*|sever[\p{L}\p{N}]*|broken|break(?:s|ing)?|heartbreak[\p{L}\p{N}]*|crack(?:s|ed|ing)?|rip(?:s|ped|ping)?|torn|cut(?:s|ting)?|betray[\p{L}\p{N}]*|fang(?:s)?|thorn(?:s)?|claw(?:s)?|vein(?:s)?|choke[\p{L}\p{N}]*|strangl[\p{L}\p{N}]*|thirst(?:y)?|starv[\p{L}\p{N}]*|trap(?:ped)?|chain(?:s|ed)?|cage(?:d)?|нож(?:и|а|у|ом|ей)?|порез[\p{L}\p{N}]*|режет|режь|шрам[\p{L}\p{N}]*|рубец|рубц[\p{L}\p{N}]*|кров[ьию][\p{L}\p{N}]*|кровав[\p{L}\p{N}]*|кровоточ[\p{L}\p{N}]*|бритв[\p{L}\p{N}]*|ран[аыуе][\p{L}\p{N}]*|изран[\p{L}\p{N}]*|вдребезг[\p{L}\p{N}]*|осколк[\p{L}\p{N}]*|осколок|рассек[\p{L}\p{N}]*|катан[\p{L}\p{N}]*|кинжал[\p{L}\p{N}]*|лезви[\p{L}\p{N}]*|клинк[\p{L}\p{N}]*|клинок|меч(?:и|ом|а)?|разби[\p{L}\p{N}]*|сломан[\p{L}\p{N}]*|слома[\p{L}\p{N}]*|раскол[\p{L}\p{N}]*|трещин[\p{L}\p{N}]*|треск[\p{L}\p{N}]*|разорв[\p{L}\p{N}]*|рвет[\p{L}\p{N}]*|дыр[аыук][\p{L}\p{N}]*|клык[\p{L}\p{N}]*|шип(?:ы|ов|ами)|колюч[\p{L}\p{N}]*|когт[\p{L}\p{N}]*|цеп[ьией][\p{L}\p{N}]*|капкан[\p{L}\p{N}]*|клетк[аиуе]|петл[яиюе]|удуш[\p{L}\p{N}]*|задохн[\p{L}\p{N}]*|жажд[аыуеой]|голод[\p{L}\p{N}]*|вен[аыуах]|запясть[\p{L}\p{N}]*|преда[\p{L}\p{N}]*|sangre|blut)$/u,
  },
  {
    fx: 'tremor',
    weight: 4,
    re: /^(?:psycho[\p{L}\p{N}]*|crazy|insane|lunatic|unhinged|deranged|madness|maniac|panic[\p{L}\p{N}]*|rage|raging|furious|fury|wrath|hatred|hate(?:s|d)?|angry|anger|scream[\p{L}\p{N}]*|shriek[\p{L}\p{N}]*|howl[\p{L}\p{N}]*|yell[\p{L}\p{N}]*|chaos|chaotic|riot|mayhem|havoc|violent|violence|trembl[\p{L}\p{N}]*|shiver[\p{L}\p{N}]*|quake[\p{L}\p{N}]*|paranoid|paranoia|anxious|anxiety|nerve(?:s)?|nervous|agony|seizure|spasm|phobia|berserk|fear(?:s|less)?|terror|terrified|wild|reckless|suicidal|possessed|псих[\p{L}\p{N}]*|сумасшедш[\p{L}\p{N}]*|свихн[\p{L}\p{N}]*|чокнут[\p{L}\p{N}]*|безум[\p{L}\p{N}]*|маньяк[\p{L}\p{N}]*|ярост[\p{L}\p{N}]*|гнев[\p{L}\p{N}]*|злост[\p{L}\p{N}]*|ненавист[\p{L}\p{N}]*|ненавиж[\p{L}\p{N}]*|паник[\p{L}\p{N}]*|тревог[\p{L}\p{N}]*|тревож[\p{L}\p{N}]*|фоби[\p{L}\p{N}]*|нерв[\p{L}\p{N}]*|агони[\p{L}\p{N}]*|конвульс[\p{L}\p{N}]*|спазм[\p{L}\p{N}]*|ломк[аиуе]|истери[\p{L}\p{N}]*|хаос[\p{L}\p{N}]*|хаотич[\p{L}\p{N}]*|бунт[\p{L}\p{N}]*|дрож[\p{L}\p{N}]*|тряс[\p{L}\p{N}]*|крик[\p{L}\p{N}]*|крич[\p{L}\p{N}]*|ору|орет|вопл[\p{L}\p{N}]*|вой|воет|стон[\p{L}\p{N}]*|рыч[\p{L}\p{N}]*|бешен[\p{L}\p{N}]*|сорв[\p{L}\p{N}]*|страх[\p{L}\p{N}]*|ужас[\p{L}\p{N}]*|дик(?:ий|о|ая|ие)|параной[\p{L}\p{N}]*|суицид[\p{L}\p{N}]*|одержим[\p{L}\p{N}]*|бес(?:ы|ов|ами)|loco|rabia)$/u,
  },
  {
    fx: 'ember',
    weight: 4,
    re: /^(?:fire|fires|fiery|burn(?:s|ed|ing)?|flame(?:s|ing)?|blaze|blazing|inferno|ember(?:s)?|ash(?:es)?|coal(?:s)?|smolder[\p{L}\p{N}]*|torch(?:es)?|candle(?:s)?|lighter|match(?:es)?|lava|magma|volcan[\p{L}\p{N}]*|scorch[\p{L}\p{N}]*|ignite[\p{L}\p{N}]*|molten|fever|boil(?:s|ing)?|hell(?:fire)?|devil(?:s)?|satan|lucifer|arson|flare(?:s)?|crimson|scarlet|sunset|sunrise|desert|heat|hot|огонь|огн[яеюи][\p{L}\p{N}]*|огнен[\p{L}\p{N}]*|гор(?:ит|ят|ю|ишь|еть|ел[\p{L}\p{N}]*)|сгор[\p{L}\p{N}]*|догор[\p{L}\p{N}]*|пожар[\p{L}\p{N}]*|плам[яе][\p{L}\p{N}]*|пыла[\p{L}\p{N}]*|пепел|пепл[\p{L}\p{N}]*|дотла|угол[ьяей][\p{L}\p{N}]*|уголек|тле[еют][\p{L}\p{N}]*|факел[\p{L}\p{N}]*|свеч[аиуеой][\p{L}\p{N}]*|спичк[\p{L}\p{N}]*|зажигалк[\p{L}\p{N}]*|лава|магм[\p{L}\p{N}]*|вулкан[\p{L}\p{N}]*|раскал[\p{L}\p{N}]*|лихорадк[\p{L}\p{N}]*|кип(?:ит|ят|еть|яток)|пекл[оае]|ад(?:а|у|ом|е|ск[\p{L}\p{N}]*)?|дьявол[\p{L}\p{N}]*|сатан[\p{L}\p{N}]*|люцифер|демон[\p{L}\p{N}]*|жар(?:а|ко|кий|ом)?|зно[йя]|пустын[\p{L}\p{N}]*|закат[\p{L}\p{N}]*|рассвет[\p{L}\p{N}]*|багров[\p{L}\p{N}]*|жжет|испепел[\p{L}\p{N}]*|костер|костр[\p{L}\p{N}]*|fuego|flamme|feuer)$/u,
  },
  {
    fx: 'frost',
    weight: 4,
    re: /^(?:ice|icy|iceberg(?:s)?|icicle(?:s)?|cold(?:er|est)?|freez[\p{L}\p{N}]*|frozen|frost[\p{L}\p{N}]*|snow[\p{L}\p{N}]*|winter|crystal[\p{L}\p{N}]*|blizzard[\p{L}\p{N}]*|glacier[\p{L}\p{N}]*|arctic|polar|north(?:ern)?|siberia|tundra|hail|sleet|permafrost|porcelain|marble|subzero|chill[\p{L}\p{N}]*|numb(?:ness)?|лед|льд[ауеы][\p{L}\p{N}]*|льдин[\p{L}\p{N}]*|ледян[\p{L}\p{N}]*|ледене[\p{L}\p{N}]*|гололед|айсберг[\p{L}\p{N}]*|сосульк[\p{L}\p{N}]*|холод[\p{L}\p{N}]*|хлад[\p{L}\p{N}]*|зим[аыуеой][\p{L}\p{N}]*|снег[\p{L}\p{N}]*|снеж[\p{L}\p{N}]*|сугроб[\p{L}\p{N}]*|мороз[\p{L}\p{N}]*|замерз[\p{L}\p{N}]*|мерзн[\p{L}\p{N}]*|продрог[\p{L}\p{N}]*|окочене[\p{L}\p{N}]*|кристалл[\p{L}\p{N}]*|хрустал[\p{L}\p{N}]*|фарфор[\p{L}\p{N}]*|мрамор[\p{L}\p{N}]*|север[\p{L}\p{N}]*|арктик[\p{L}\p{N}]*|сибирь|полюс[\p{L}\p{N}]*|январ[\p{L}\p{N}]*|феврал[\p{L}\p{N}]*|декабр[\p{L}\p{N}]*|стуж[\p{L}\p{N}]*|ине[йя]|вьюг[\p{L}\p{N}]*|метел[\p{L}\p{N}]*|айс|остыл[\p{L}\p{N}]*|hielo|glace|kalt|schnee)$/u,
  },
  {
    fx: 'gleam',
    weight: 3.2,
    re: /^(?:cash|money|bucks?|benjamins|hundreds|commas|bank|vault|rich|wealth[\p{L}\p{N}]*|million[\p{L}\p{N}]*|billion[\p{L}\p{N}]*|racks|bands|guap|gwap|rolex|cartier|gucci|prada|balenci[\p{L}\p{N}]*|diamond[\p{L}\p{N}]*|pearl(?:s)?|ruby|sapphire|emerald|platinum|chrome|silver|steel|gold(?:en)?|shine|shining|glow[\p{L}\p{N}]*|gleam[\p{L}\p{N}]*|glitter[\p{L}\p{N}]*|glint|sparkl[\p{L}\p{N}]*|blinding|spotlight|disco|club|paparazzi|glamour|swag|flex[\p{L}\p{N}]*|star(?:s|light)?|sun(?:light)?|moon(?:light)?|angel[\p{L}\p{N}]*|heaven[\p{L}\p{N}]*|halo|divine|god(?:dess)?|crown[\p{L}\p{N}]*|throne|royal|king|queen|luxury|drip|бриллиант[\p{L}\p{N}]*|алмаз[\p{L}\p{N}]*|жемчуг[\p{L}\p{N}]*|рубин[\p{L}\p{N}]*|сапфир[\p{L}\p{N}]*|изумруд[\p{L}\p{N}]*|золот[\p{L}\p{N}]*|серебр[\p{L}\p{N}]*|платин[\p{L}\p{N}]*|хром[\p{L}\p{N}]*|сталь[\p{L}\p{N}]*|глянец|глянц[\p{L}\p{N}]*|гламур[\p{L}\p{N}]*|дискошар[\p{L}\p{N}]*|клуб(?:е|ы|ах)?|вклубе|софит[\p{L}\p{N}]*|прожектор[\p{L}\p{N}]*|к[еэ]ш|мани|бабк(?:и|ах|ам)|бабл[оауе]|деньг[\p{L}\p{N}]*|денег|лаве|купюр[\p{L}\p{N}]*|наличк[\p{L}\p{N}]*|банкнот[\p{L}\p{N}]*|доллар[\p{L}\p{N}]*|евро|пачк[аиу]|миллион[\p{L}\p{N}]*|миллиард[\p{L}\p{N}]*|лямы?|ролекс[\p{L}\p{N}]*|картье|гуччи|прада|баленси[\p{L}\p{N}]*|сваг|свэг|флекс[\p{L}\p{N}]*|дрип|люкс[\p{L}\p{N}]*|карат[\p{L}\p{N}]*|корон[аыуе][\p{L}\p{N}]*|трон(?:е|а)?|корол[\p{L}\p{N}]*|королев[\p{L}\p{N}]*|бог(?:и|а|ом)?|божеств[\p{L}\p{N}]*|свято[йяеи]|нимб|звезд[\p{L}\p{N}]*|солнц[\p{L}\p{N}]*|лун[аыуеой]|ангел[\p{L}\p{N}]*|ра[йюе]|свет(?:а|у|ом|е|ит)?|ослеп[\p{L}\p{N}]*|блик(?:и|ов|ами)?|фейерверк[\p{L}\p{N}]*|салют[\p{L}\p{N}]*|сверк[\p{L}\p{N}]*|блеск[\p{L}\p{N}]*|блест[\p{L}\p{N}]*|сия[\p{L}\p{N}]*|diamant[\p{L}\p{N}]*|dinero)$/u,
  },
  {
    fx: 'ripple',
    weight: 3.2,
    re: /^(?:rain(?:s|ed|ing|y)?|water(?:s)?|ocean[\p{L}\p{N}]*|sea(?:s)?|drown[\p{L}\p{N}]*|sink(?:ing|s)?|undertow|storm[\p{L}\p{N}]*|hurricane|typhoon|flood[\p{L}\p{N}]*|river(?:s)?|lake(?:s)?|puddle(?:s)?|stream(?:s)?|wave(?:s)?|ripple[\p{L}\p{N}]*|tide(?:s)?|current(?:s)?|deep(?:er|est)?|tsunami|glass|mirror(?:s)?|reflect[\p{L}\p{N}]*|echo(?:es|ing)?|rhythm|дожд[ьияюе][\p{L}\p{N}]*|вод[аыуеой]|океан[\p{L}\p{N}]*|мор[еяю][\p{L}\p{N}]*|морск[\p{L}\p{N}]*|тон(?:у|ешь|ет|ем|ут)|утон[\p{L}\p{N}]*|захлеб[\p{L}\p{N}]*|глубин[\p{L}\p{N}]*|омут[\p{L}\p{N}]*|дно|дна|дне|гроз[аыуеой]|шторм[\p{L}\p{N}]*|ураган[\p{L}\p{N}]*|цунами|наводнен[\p{L}\p{N}]*|волн[аыуе][\p{L}\p{N}]*|прилив[\p{L}\p{N}]*|отлив[\p{L}\p{N}]*|течени[\p{L}\p{N}]*|рек[аиуеой]|озер[оауе]|руче[йя]|луж[аиеуах]|стекл[оаеу][\p{L}\p{N}]*|зеркал[\p{L}\p{N}]*|отраж[\p{L}\p{N}]*|эхо[\p{L}\p{N}]*|ритм[\p{L}\p{N}]*|туч[аиуей]|lluvia|pluie|regen)$/u,
  },
  {
    fx: 'haze',
    weight: 3,
    re: /^(?:smoke|smoking|smoky|fog(?:gy)?|mist(?:y)?|haze|hazy|cloud(?:s|y)?|vapor|exhale|inhale|breathe|breath|shadow(?:s)?|silhouette(?:s)?|mirage|illusion(?:s)?|twilight|dusk|gloom(?:y)?|dust(?:y)?|veil|vanish[\p{L}\p{N}]*|disappear[\p{L}\p{N}]*|evaporat[\p{L}\p{N}]*|melt(?:s|ing)?|fading|faded|fade|blur(?:ry|red)?|alone|lonely|solitude|nowhere|nobody|lost|forgotten|silence|silent|quiet|whisper[\p{L}\p{N}]*|void|empty|emptiness|memory|memories|nostalgi[\p{L}\p{N}]*|forget|oblivion|insomnia|lullaby|dream(?:s|ing)?|sleep[\p{L}\p{N}]*|дым[\p{L}\p{N}]*|туман[\p{L}\p{N}]*|облак[\p{L}\p{N}]*|пелен[\p{L}\p{N}]*|вуал[\p{L}\p{N}]*|пыл[ьию]|выдох[\p{L}\p{N}]*|вдох[\p{L}\p{N}]*|дыш[\p{L}\p{N}]*|тен[ьию][\p{L}\p{N}]*|силуэт[\p{L}\p{N}]*|мираж[\p{L}\p{N}]*|иллюзи[\p{L}\p{N}]*|тьм[аыуе]|темнот[\p{L}\p{N}]*|мрак[\p{L}\p{N}]*|сумерк[\p{L}\p{N}]*|полумрак|пасмурн[\p{L}\p{N}]*|исчез[\p{L}\p{N}]*|испар[\p{L}\p{N}]*|раствор[\p{L}\p{N}]*|та(?:ет|ют|ять)|угас[\p{L}\p{N}]*|погас[\p{L}\p{N}]*|одинок[\p{L}\p{N}]*|никуда|нигде|потерян[\p{L}\p{N}]*|пропал[\p{L}\p{N}]*|забыт[\p{L}\p{N}]*|тишин[\p{L}\p{N}]*|тихо|молч[\p{L}\p{N}]*|шепот[\p{L}\p{N}]*|шепч[\p{L}\p{N}]*|пуст(?:о|ота|оты|оте|ой)|память|воспоминан[\p{L}\p{N}]*|ностальги[\p{L}\p{N}]*|забы[\p{L}\p{N}]*|забвен[\p{L}\p{N}]*|бессонниц[\p{L}\p{N}]*|мгл[аеу]|сон|сны|сн(?:ов|ам|ами|ах)|мечт[\p{L}\p{N}]*|humo|ombre|nebel)$/u,
  },
  {
    fx: 'velocity',
    weight: 3,
    re: /^(?:rush[\p{L}\p{N}]*|run(?:ning)?|fast(?:er|est)?|speed[\p{L}\p{N}]*|sprint[\p{L}\p{N}]*|drift[\p{L}\p{N}]*|drive|driving|accelerat[\p{L}\p{N}]*|throttle|pedal|engine|motor|exhaust|asphalt|freeway|highway|autobahn|lambo[\p{L}\p{N}]*|ferrari|porsche|benz|coupe|turbo|nitro|supersonic|sonic|rocket|missile|jet|plane|fly(?:ing)?|flight|takeoff|wings|skydiv[\p{L}\p{N}]*|freefall|falling|wind(?:s|y)?|breeze|vortex|cyclone|runaway|escape[\p{L}\p{N}]*|chase|space|sky|orbit[\p{L}\p{N}]*|planet[\p{L}\p{N}]*|meteor[\p{L}\p{N}]*|comet(?:s)?|supernova|portal|warp|cosmos|cosmic|galax[\p{L}\p{N}]*|univers[\p{L}\p{N}]*|weightless|levitat[\p{L}\p{N}]*|neon|night|tonight|midnight|city|street(?:s)?|skyline|скорост[\p{L}\p{N}]*|быстр[\p{L}\p{N}]*|разгон[\p{L}\p{N}]*|бег(?:у|и|им|ут)|убег[\p{L}\p{N}]*|побег|погон[\p{L}\p{N}]*|мчу[\p{L}\p{N}]*|мчит[\p{L}\p{N}]*|дрифт[\p{L}\p{N}]*|гонк[\p{L}\p{N}]*|газ(?:у|ом)?|педал[\p{L}\p{N}]*|рул[ьяем]|мотор[\p{L}\p{N}]*|движок|двигател[\p{L}\p{N}]*|выхлоп[\p{L}\p{N}]*|фар[ыах]|асфальт[\p{L}\p{N}]*|шоссе|трасс[аыуе]|мкад|спорткар[\p{L}\p{N}]*|тачк[аиуе]|ламб[\p{L}\p{N}]*|феррари|порш(?:е)?|мерин|бумер|бэх[аиу]|турбо|нитро|ракет[\p{L}\p{N}]*|самолет[\p{L}\p{N}]*|взлет[\p{L}\p{N}]*|высот[аыуе]|лечу|лет(?:ит|им|еть)|улет[\p{L}\p{N}]*|полет[\p{L}\p{N}]*|пад(?:аю|аешь|ает|ение)|свободн[\p{L}\p{N}]*|ветер|ветр[\p{L}\p{N}]*|вихр[\p{L}\p{N}]*|сквозняк|крыль[\p{L}\p{N}]*|неб[оауе]|небес[\p{L}\p{N}]*|невесом[\p{L}\p{N}]*|космос[\p{L}\p{N}]*|космич[\p{L}\p{N}]*|орбит[\p{L}\p{N}]*|планет[\p{L}\p{N}]*|метеор[\p{L}\p{N}]*|комет[\p{L}\p{N}]*|сверхнов[\p{L}\p{N}]*|портал[\p{L}\p{N}]*|галактик[\p{L}\p{N}]*|вселенн[\p{L}\p{N}]*|неон[\p{L}\p{N}]*|огни|огнях|огней|ноч[ьию]|полноч[\p{L}\p{N}]*|город[\p{L}\p{N}]*|улиц[\p{L}\p{N}]*)$/u,
  },
  {
    fx: 'heartbeat',
    weight: 3,
    re: /^(?:love(?:r|rs|d|s)?|loving|adore|heart(?:s|beat|ache)?|beating|pulse|soul(?:s|mate)?|kiss(?:es|ed|ing)?|lips|touch(?:es|ed|ing)?|embrace[\p{L}\p{N}]*|caress[\p{L}\p{N}]*|warm(?:th)?|tender[\p{L}\p{N}]*|passion[\p{L}\p{N}]*|desire|longing|yearn[\p{L}\p{N}]*|jealous[\p{L}\p{N}]*|loyal[\p{L}\p{N}]*|promise(?:s|d)?|vow(?:s)?|darling|baby|sweetheart|crush|affection|devotion|alive|hurt(?:s|ing)?|ache|pain|forever|люб(?:лю|овь|ви|овью|ишь|ит|им[\p{L}\p{N}]*)|влюблен[\p{L}\p{N}]*|обожа[\p{L}\p{N}]*|коха[\p{L}\p{N}]*|сердц[еау][\p{L}\p{N}]*|биени[\p{L}\p{N}]*|пульс[\p{L}\p{N}]*|душ[аиеуой]|поцелу[\p{L}\p{N}]*|целу[\p{L}\p{N}]*|губ(?:ы|ам|ами|ах)|прикосн[\p{L}\p{N}]*|коснут[\p{L}\p{N}]*|объяти[\p{L}\p{N}]*|обним[\p{L}\p{N}]*|тепл[оаыей][\p{L}\p{N}]*|согре[\p{L}\p{N}]*|нежн[\p{L}\p{N}]*|ласк[\p{L}\p{N}]*|страст[\p{L}\p{N}]*|желан[\p{L}\p{N}]*|ревн[\p{L}\p{N}]*|верн(?:ый|ая|ость)|обеща[\p{L}\p{N}]*|клятв[\p{L}\p{N}]*|скуча[\p{L}\p{N}]*|тоск[аиуеой]|печал[\p{L}\p{N}]*|груст[\p{L}\p{N}]*|страда[\p{L}\p{N}]*|боль(?:но|и|ью)?|жив(?:ой|ая|ые)|родн(?:ая|ой|ые)|малыш|навсегда|amor|corazon|amour|coeur|liebe|herz)$/u,
  },
  {
    fx: 'impact',
    weight: 3.1,
    re: /^(?:boom|bang|slam[\p{L}\p{N}]*|smash[\p{L}\p{N}]*|crash[\p{L}\p{N}]*|crush[\p{L}\p{N}]*|wreck[\p{L}\p{N}]*|destroy[\p{L}\p{N}]*|hit(?:s|ting)?|punch[\p{L}\p{N}]*|fist(?:s)?|knockout|explod[\p{L}\p{N}]*|explosion|detonat[\p{L}\p{N}]*|grenade(?:s)?|bomb(?:s)?|nuke|blast[\p{L}\p{N}]*|thunder[\p{L}\p{N}]*|bass|beat(?:s)?|drop|subwoofer|808(?:s)?|jump(?:ing)?|bounce|bouncing|vibe(?:s)?|dance|dancing|mosh(?:pit)?|party|loud(?:er|est)?|power(?:ful)?|force|titan[\p{L}\p{N}]*|giant|empire|legend[\p{L}\p{N}]*|victory|triumph|champion|взрыв[\p{L}\p{N}]*|взорв[\p{L}\p{N}]*|детонац[\p{L}\p{N}]*|гранат[\p{L}\p{N}]*|бомб[аыуе][\p{L}\p{N}]*|гром(?:а|ом|у)?|грохот[\p{L}\p{N}]*|раскат[\p{L}\p{N}]*|басс[\p{L}\p{N}]*|бас(?:ы|ом|а)?|сабвуфер|808|бит(?:ы|ом|а)?|дроп|кача[\p{L}\p{N}]*|слэм|мошпит|прыг[\p{L}\p{N}]*|вайб[\p{L}\p{N}]*|танц[\p{L}\p{N}]*|тус[ао][\p{L}\p{N}]*|удар[\p{L}\p{N}]*|кулак[\p{L}\p{N}]*|нокаут|круш[\p{L}\p{N}]*|разнес[\p{L}\p{N}]*|снесу|громк[\p{L}\p{N}]*|громче|мощ[ьи][\p{L}\p{N}]*|сил[аыуеой]|импери[\p{L}\p{N}]*|чемпион[\p{L}\p{N}]*|легенд[\p{L}\p{N}]*|побед[\p{L}\p{N}]*|триумф[\p{L}\p{N}]*|титан[\p{L}\p{N}]*)$/u,
  },
]

const BIGRAM_RULES: readonly [RegExp, RegExp, WordFx][] = [
  [/^(?:double|lean|purple|styrofoam|dirty)$/u, /^(?:cup|cups|drank|sprite|soda)$/u, 'intox'],
  [/^(?:broken|shattered|bleeding|torn|разбит[\p{L}\p{N}]*|осколк[\p{L}\p{N}]*)$/u, /^(?:heart[\p{L}\p{N}]*|soul[\p{L}\p{N}]*|сердц[\p{L}\p{N}]*|душ[\p{L}\p{N}]*)$/u, 'fracture'],
  [/^(?:tear|torn|рв[\p{L}\p{N}]*|разорв[\p{L}\p{N}]*)$/u, /^(?:apart|на\s*части|клочья)$/u, 'fracture'],
  [/^(?:cold|frozen|icy|ледян[\p{L}\p{N}]*|холодн[\p{L}\p{N}]*)$/u, /^(?:heart[\p{L}\p{N}]*|blood[\p{L}\p{N}]*|сердц[\p{L}\p{N}]*|кров[\p{L}\p{N}]*)$/u, 'frost'],
  [/^(?:slow|слоу)$/u, /^(?:mo|motion|мо)$/u, 'haze'],
  [/^(?:white|бел[\p{L}\p{N}]*)$/u, /^(?:noise|шум[\p{L}\p{N}]*)$/u, 'glitch'],
  [/^(?:black|черн[\p{L}\p{N}]*)$/u, /^(?:hole|дыр[\p{L}\p{N}]*)$/u, 'phantom'],
  [/^(?:zero|нулев[\p{L}\p{N}]*)$/u, /^(?:gravity|гравитац[\p{L}\p{N}]*)$/u, 'velocity'],
  [/^(?:heart|panic|панич[\p{L}\p{N}]*)$/u, /^(?:attack[\p{L}\p{N}]*|атак[\p{L}\p{N}]*)$/u, 'tremor'],
  [/^(?:high|full|top|на\s*полн[\p{L}\p{N}]*)$/u, /^(?:speed|throttle|скорост[\p{L}\p{N}]*)$/u, 'velocity'],
  [/^(?:shock|sound|tidal)$/u, /^(?:wave[\p{L}\p{N}]*)$/u, 'ripple'],
  [/^(?:russian|русск[\p{L}\p{N}]*)$/u, /^(?:roulette|рулетк[\p{L}\p{N}]*)$/u, 'ballistic'],
]

function normalizeToken(rawWord: string): string {
  return rawWord
    .toLowerCase()
    .replace(/\u0451/g, '\u0435')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
}

function stripPunctOnly(rawWord: string): string {
  return rawWord.replace(/[^\p{L}\p{N}-]+/gu, '').toLowerCase().replace(/\u0451/g, '\u0435')
}

export function classifyWordFx(rawWord: string): WordFx | undefined {
  const clean = normalizeToken(rawWord)
  if (clean.length < 2) return undefined
  for (const rule of SEMANTIC_RULES) {
    if (rule.re.test(clean)) return rule.fx
  }
  return undefined
}

function classifyWithWeight(rawWord: string): { fx: WordFx; weight: number } | undefined {
  const clean = normalizeToken(rawWord)
  if (clean.length < 2) return undefined
  for (const rule of SEMANTIC_RULES) {
    if (rule.re.test(clean)) return { fx: rule.fx, weight: rule.weight }
  }
  return undefined
}

function applyNegationShift(fx: WordFx): WordFx {
  switch (fx) {
    case 'heartbeat':
    case 'ember':
    case 'gleam':
    case 'lightning':
      // "don't love", "не горит", "без света" -> subdued vapor/ash dissolve instead of warm glow
      return 'haze'
    case 'tremor':
      // "no fear" / "не боюсь" -> grounded impact instead of anxious tremor
      return 'impact'
    default:
      return fx
  }
}

function isParentheticalToken(raw: string): boolean {
  return /^[(（\[].*?[)）\]]?[,.!?…]*$/.test(raw) || /^[([{]/.test(raw) || /[)\]}][,.!?…]*$/.test(raw)
}

/** Detects hyphenated stutters ("She-she-she", "н-н-не", "b-b-back"). */
export function isStutterToken(raw: string): boolean {
  const clean = stripPunctOnly(raw)
  if (!clean.includes('-')) return false
  const parts = clean.split('-').filter(Boolean)
  if (parts.length < 2) return false
  const first = parts[0]!
  if (first.length >= 1 && parts.slice(1).some((p) => p === first || p.startsWith(first))) {
    return true
  }
  return parts.length >= 3 && new Set(parts).size <= 2
}

/** Detects elongated sung vowels ("yeahhh", "sooo", "аааа", "ооо"). */
function hasElongatedVowels(raw: string): boolean {
  const clean = normalizeToken(raw)
  return /([aeiouyаеиоуыэюя])\1\1/i.test(clean)
}

/**
 * Extracts a compact phonetic tail key (vowel nucleus + coda class) for RU & EN rhyme pairing:
 * e.g. "idol" / "Bible" / "title" -> "il", "suicidal" / "vitals" -> "al", "ночи" / "очи" -> "очи".
 */
export function phoneticRhymeKey(raw: string): string | null {
  let w = normalizeToken(raw).replace(/['’]/g, '')
  if (w.length < 3) return null
  if (/[а-я]/i.test(w)) {
    // Normalize Russian unstressed/voiced coda pairs slightly for natural slant rhymes
    w = w
      .replace(/ться$|тся$/, 'ца')
      .replace(/ого$|его$/, 'ово')
      .replace(/жи/g, 'жы')
      .replace(/ши/g, 'шы')
    const m = w.match(/[аеиоуыэюя][^аеиоуыэюя]*[аеиоуыэюя]?[^аеиоуыэюя]*$/)
    const tail = m ? m[0] : w.slice(-3)
    return tail.length >= 2 ? `ru:${tail.slice(-4)}` : null
  }
  // English silent-e & common phonetic endings ("psycho"/"title", "idol"/"bible", "vitals"/"suicidal")
  w = w
    .replace(/s$/, '')
    .replace(/ing$/, 'in')
    .replace(/ght$/, 't')
    .replace(/([bcdfghjklmnpqrstvwxz])le$/, '$1el')
    .replace(/([aeiouy])([^aeiouy]+)e$/, '$1$2')
  // Normalize unstressed schwa-l / schwa-n endings ("idol", "bible", "title", "vital", "suicidal")
  const schwaL = w.match(/([aeiouy])[bdgkpvztc]{1,2}(?:al|el|il|ol|ul)$/)
  if (schwaL) return `en:${schwaL[1]}_l`
  const m = w.match(/[aeiouy]+[bcdfghjklmnpqrstvwxz]*$/)
  if (!m) return null
  return m[0].length >= 2 ? `en:${m[0].slice(-4)}` : null
}

function splitTokens(text: string): string[] {
  return text.trim().split(/\s+/).filter(Boolean)
}

function normalizeLineForChorus(text: string): string {
  return text
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, '')
    .replace(/[^\p{L}\p{N}\s]+/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function inferTrackMood(lines: LyricsLine[], matchHistogram: Map<WordFx, number>): TrackMood {
  const highEnergy =
    (matchHistogram.get('impact') ?? 0) +
    (matchHistogram.get('ballistic') ?? 0) +
    (matchHistogram.get('lightning') ?? 0) +
    (matchHistogram.get('tremor') ?? 0) +
    (matchHistogram.get('velocity') ?? 0) +
    (matchHistogram.get('gleam') ?? 0) +
    (matchHistogram.get('fracture') ?? 0)
  const nocturnal =
    (matchHistogram.get('haze') ?? 0) +
    (matchHistogram.get('phantom') ?? 0) +
    (matchHistogram.get('intox') ?? 0) +
    (matchHistogram.get('glitch') ?? 0)
  const intimate =
    (matchHistogram.get('heartbeat') ?? 0) +
    (matchHistogram.get('teardrop') ?? 0) +
    (matchHistogram.get('ripple') ?? 0) +
    (matchHistogram.get('frost') ?? 0)
  const luminous = (matchHistogram.get('ember') ?? 0) + (matchHistogram.get('gleam') ?? 0)

  // Check average density of words per timed bar
  let fastBars = 0
  let slowBars = 0
  for (let i = 0; i < lines.length - 1; i++) {
    const a = lines[i]!
    const b = lines[i + 1]!
    if (a.begin === undefined || b.begin === undefined || b.begin <= a.begin) continue
    const gap = b.begin - a.begin
    const wc = splitTokens(a.text).length
    if (wc >= 7 && gap < 2600) fastBars++
    else if (wc <= 5 && gap > 3600) slowBars++
  }

  if (highEnergy + fastBars * 1.5 >= Math.max(nocturnal, intimate, luminous) && highEnergy + fastBars > 1) {
    return 'energetic'
  }
  if (intimate + slowBars * 1.5 > Math.max(nocturnal, luminous) && intimate + slowBars > 1) {
    return 'intimate'
  }
  if (nocturnal > luminous && nocturnal > 0) {
    return 'nocturnal'
  }
  return luminous > 1 ? 'luminous' : 'nocturnal'
}

export function analyzeLyricsOffline(
  lines: LyricsLine[],
  timedWords?: ReadonlyArray<ReadonlyArray<TimedWord>>,
): LyricsAnalysis {
  const lineFx = new Map<number, AnalyzedLine>()
  const stemRepeatCounts = new Map<string, number>()
  const matchHistogram = new Map<WordFx, number>()

  // Pass 1: Detect repeated chorus lines across the song
  const lineCounts = new Map<string, number>()
  const lineNorms: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const norm = normalizeLineForChorus(lines[i]?.text ?? '')
    lineNorms.push(norm)
    if (norm.split(' ').filter(Boolean).length >= 3) {
      lineCounts.set(norm, (lineCounts.get(norm) ?? 0) + 1)
    }
  }

  // Pre-extract line tokens and rhyme keys at bar endings
  const allTokens: string[][] = lines.map((line, i) =>
    timedWords?.[i]?.length
      ? timedWords[i]!.map((w) => w.text)
      : line.words?.length
        ? line.words.map((w) => w.text)
        : splitTokens(line.text),
  )

  const endWordIndex: number[] = allTokens.map((toks) => {
    for (let w = toks.length - 1; w >= 0; w--) {
      if (!isParentheticalToken(toks[w]!) && normalizeToken(toks[w]!).length >= 3) return w
    }
    return -1
  })
  const endRhymeKeys: (string | null)[] = allTokens.map((toks, i) => {
    const idx = endWordIndex[i]!
    return idx >= 0 ? phoneticRhymeKey(toks[idx]!) : null
  })

  // Pass 2: Contextual semantic + prosodic per-line analysis
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const tokens = allTokens[i]!
    const timed = timedWords?.[i]
    const wordFx = new Map<number, WordFx>()
    const sparkWords = new Set<number>()

    // Track parenthetical ad-lib spans "(yeah, yeah)" across multi-word groups
    let inParens = false
    const adlibIndices = new Set<number>()
    for (let wi = 0; wi < tokens.length; wi++) {
      const raw = tokens[wi]!
      if (/^[([{（]/.test(raw)) inParens = true
      if (inParens || isParentheticalToken(raw)) adlibIndices.add(wi)
      if (/[)\]}）][,.!?…—-]*$/.test(raw)) inParens = false
    }

    // 2a. Idiom / compound bigram pass (highest contextual accuracy)
    const semanticCandidates: Array<{ wi: number; fx: WordFx; weight: number }> = []
    const claimedByBigram = new Set<number>()
    for (let wi = 0; wi < tokens.length - 1; wi++) {
      if (adlibIndices.has(wi) || adlibIndices.has(wi + 1)) continue
      const a = normalizeToken(tokens[wi]!)
      const b = normalizeToken(tokens[wi + 1]!)
      if (!a || !b) continue
      for (const [reA, reB, bFx] of BIGRAM_RULES) {
        if (reA.test(a) && reB.test(b)) {
          const prevNeg =
            (wi >= 1 && NEGATORS.has(normalizeToken(tokens[wi - 1]!))) ||
            (wi >= 2 && NEGATORS.has(normalizeToken(tokens[wi - 2]!)))
          const resolved = prevNeg ? applyNegationShift(bFx) : bFx
          semanticCandidates.push({ wi: wi + 1, fx: resolved, weight: 5 })
          claimedByBigram.add(wi)
          claimedByBigram.add(wi + 1)
          break
        }
      }
    }

    // 2b. Single-token semantic pass with negation & clause-head guards
    for (let wi = 0; wi < tokens.length; wi++) {
      if (adlibIndices.has(wi) || claimedByBigram.has(wi)) continue
      const raw = tokens[wi]!
      if (isStutterToken(raw)) continue
      const hit = classifyWithWeight(raw)
      if (!hit) continue
      const next1 = wi + 1 < tokens.length ? normalizeToken(tokens[wi + 1]!) : ''
      // In "огонь не горит" / "fire doesn't burn", let the negated predicate carry the single effect for the clause
      if (NEGATORS.has(next1) && wi + 2 < tokens.length && classifyWithWeight(tokens[wi + 2]!)) {
        continue
      }
      const prev1 = wi >= 1 ? normalizeToken(tokens[wi - 1]!) : ''
      const prev2 = wi >= 2 ? normalizeToken(tokens[wi - 2]!) : ''
      const negated = NEGATORS.has(prev1) || NEGATORS.has(next1) || (NEGATORS.has(prev2) && prev1.length <= 3)
      const resolvedFx = negated ? applyNegationShift(hit.fx) : hit.fx
      // Bonus slightly for clause/line-final words where musical emphasis naturally lands
      const posBonus = wi === tokens.length - 1 || /[,;!?—]$/.test(raw) ? 0.5 : 0
      semanticCandidates.push({ wi, fx: resolvedFx, weight: hit.weight + posBonus })
    }

    // Allow rich lines to highlight multiple imagery beats while keeping plain filler words untouched
    semanticCandidates.sort((a, b) => b.weight - a.weight || b.wi - a.wi)
    const maxSemantic = tokens.length >= 10 ? 4 : tokens.length >= 7 ? 3 : tokens.length >= 3 ? 2 : 1
    for (const cand of semanticCandidates) {
      if (wordFx.size >= maxSemantic) break
      wordFx.set(cand.wi, cand.fx)
      matchHistogram.set(cand.fx, (matchHistogram.get(cand.fx) ?? 0) + 1)
      if (SEMANTIC_SPARK_FX.has(cand.fx)) sparkWords.add(cand.wi)
    }

    // 2c. Prosodic & structural roles (ad-libs, stutters, sustained vocal holds, phonetic rhyme cadence)
    for (const wi of adlibIndices) {
      if (!wordFx.has(wi)) wordFx.set(wi, 'adlib')
    }

    for (let wi = 0; wi < tokens.length; wi++) {
      if (wordFx.has(wi)) continue
      const raw = tokens[wi]!
      if (isStutterToken(raw)) {
        wordFx.set(wi, 'stutter')
        continue
      }
      // Immediate lexical repetition ("ayy, ayy", "да, да", "thoughts are—, thoughts are")
      const clean = normalizeToken(raw)
      if (clean.length >= 2 && wi > 0 && normalizeToken(tokens[wi - 1]!) === clean) {
        wordFx.set(wi, 'stutter')
        continue
      }
      // Sustained melisma / long held vocal note (>= 720ms in timed lyrics or elongated vowels)
      const durMs = timed?.[wi] ? timed[wi]!.end - timed[wi]!.begin : 0
      if ((durMs >= 720 && clean.length >= 3) || hasElongatedVowels(raw)) {
        wordFx.set(wi, 'sustain')
      }
    }

    // 2d. Phonetic rhyme-pair & internal-rhyme cadence anchor
    const endWi = endWordIndex[i]!
    const myRhyme = endRhymeKeys[i]
    if (endWi >= 0 && !wordFx.has(endWi)) {
      const rhymesPrev = i > 0 && myRhyme !== null && endRhymeKeys[i - 1] === myRhyme
      const rhymesNext = i + 1 < lines.length && myRhyme !== null && endRhymeKeys[i + 1] === myRhyme
      // Also check internal clause-end rhyme before comma ("suicidal, ... vitals", "idol, ... Bible")
      let internalCommaWi = -1
      for (let wi = 1; wi < endWi - 1; wi++) {
        if (/[,;—]$/.test(tokens[wi]!) && !wordFx.has(wi)) {
          const rk = phoneticRhymeKey(tokens[wi]!)
          if (rk && rk === myRhyme) {
            internalCommaWi = wi
            break
          }
        }
      }
      if (rhymesPrev || rhymesNext || internalCommaWi >= 0) {
        wordFx.set(endWi, 'cadence')
        if (internalCommaWi >= 0 && !wordFx.has(internalCommaWi)) {
          wordFx.set(internalCommaWi, 'cadence')
        }
      } else if (wordFx.size === 0 && tokens.length >= 3) {
        // Ensure every active verse bar without a semantic keyword still lands with a musical phrase cadence at bar-end
        wordFx.set(endWi, 'cadence')
      }
    }

    // Assign rotating choreography variant (0..3) per repeated stem so choruses evolve organically
    const wordVariant = new Map<number, FxVariant>()
    for (const [wi, fx] of wordFx) {
      const norm = normalizeToken(tokens[wi] ?? '')
      const stemKey = `${fx}:${norm.slice(0, 5) || wi}`
      const occ = stemRepeatCounts.get(stemKey) ?? 0
      stemRepeatCounts.set(stemKey, occ + 1)
      wordVariant.set(wi, (occ % 4) as FxVariant)
    }

    // Determine line-level choreography mode
    const prevEnd =
      i > 0 ? (lines[i - 1]?.end ?? lines[i - 1]?.begin) : 0
    const gapBeforeMs =
      line.begin !== undefined && prevEnd !== undefined ? line.begin - prevEnd : 0
    const nextBegin = lines[i + 1]?.begin
    const barSpanMs =
      line.begin !== undefined && nextBegin !== undefined && nextBegin > line.begin
        ? nextBegin - line.begin
        : 0
    const avgWordMs = tokens.length > 0 && barSpanMs > 0 ? barSpanMs / tokens.length : 300

    const allAdlib = tokens.length > 0 && adlibIndices.size === tokens.length
    const isChorus = (lineCounts.get(lineNorms[i]!) ?? 0) >= 2
    const isShout = /[!]{1,3}\s*$/.test(line.text)
    const isTrailingHush = /(?:…|\.\.\.|—)\s*$/.test(line.text)

    let mode: LineMode = 'verse'
    if (allAdlib) {
      mode = 'echo'
    } else if (isShout || (line.begin !== undefined && line.begin > 3000 && gapBeforeMs >= 4800)) {
      mode = 'drop'
    } else if (tokens.length >= 8 && avgWordMs > 0 && avgWordMs < 215) {
      mode = 'rapid'
    } else if (isChorus) {
      mode = 'chorus'
    } else if (isTrailingHush || (tokens.length <= 5 && avgWordMs >= 560)) {
      mode = 'intimate'
    }

    lineFx.set(i, { mode, wordFx, wordVariant, sparkWords })
  }

  const mood = inferTrackMood(lines, matchHistogram)
  return { mood, lineFx }
}

export function describeLyricsMethod(
  lyrics: Lyrics | null | undefined,
  effectsEnabled: boolean,
  fromVk: boolean,
): LyricsMethodInfo {
  const cr = lyrics?.credits ?? ''
  let sourceLabel = 'ВКонтакте'
  if (lyrics?.source === 'ai') sourceLabel = 'Whisper AI'
  else if (lyrics?.source === 'spotify' || cr.includes('Spotify')) sourceLabel = 'Spotify'
  else if (lyrics?.source === 'netease' || cr.includes('NetEase')) sourceLabel = 'NetEase'
  else if (lyrics?.source === 'lrclib' || cr.includes('LRCLIB')) sourceLabel = 'LRCLIB'
  else if (lyrics?.source === 'kugou' || cr.includes('Kugou')) sourceLabel = 'Kugou'
  else if (lyrics?.source === 'qq' || cr.includes('QQ')) sourceLabel = 'QQ Music'
  else if (lyrics?.source === 'genius' || cr.includes('Genius')) sourceLabel = 'Genius'
  else if (lyrics?.source === 'ovh' || cr.includes('Lyrics.ovh')) sourceLabel = 'Lyrics.ovh'
  else if (cr.includes('Whisper AI')) sourceLabel = 'Whisper AI'
  else if (lyrics?.source === 'vk' || fromVk || cr.includes('ВКонтакте')) sourceLabel = 'ВКонтакте'

  const hasWords = !!lyrics?.lines.some((l) => l.words && l.words.length > 0)
  const syncLabel = hasWords ? 'По словам' : lyrics?.synced ? 'По строкам' : 'Без таймингов'
  const fxLabel = effectsEnabled ? 'Кинематограф' : 'Без эффектов'

  return { sourceLabel, syncLabel, fxLabel }
}

export type ConcreteParticleStyle = Exclude<ParticleStyle, 'auto'>

/** Maps manual `ParticleStyle` or `'auto'` + track mood/instrumental state to a concrete ambient renderer. */
export function resolveParticleStyle(
  style: ParticleStyle,
  mood?: TrackMood | null,
  instrumental?: boolean,
): ConcreteParticleStyle {
  if (style !== 'auto') return style
  if (instrumental) return 'mist'
  switch (mood) {
    case 'energetic':
      return 'embers'
    case 'intimate':
      return 'rain'
    case 'nocturnal':
      return 'stars'
    case 'luminous':
    default:
      return 'bokeh'
  }
}
